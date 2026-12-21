import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readActiveRuns } from './activity.mjs';
import { defaultGatewayFromEnv, resolveMagpieApiKey } from '../../core/magpie.mjs';
import { appServerStatePath, connectAppServer } from './app-server-client.mjs';
import { codexEnvironment, launchDetached, matchesAppServerProcess, pidAlive, terminateAppServer, waitForProcessExit } from './app-server-process.mjs';
import { codexAppServerExtraArgs, readJsonSafe, resolveConfigPath } from '../../core/config.mjs';
import { getCodexGuardConfig } from '../../core/codex-guard.mjs';
import { detectCodexBinary, resolveCodexInvocation } from '../../core/runners/codex-binary.mjs';
import { configDiagnostic } from './codex-diagnostics.mjs';
import { interruptRun as interruptCoreRun } from '../../core/runs.mjs';

export { resolveCodexInvocation };
export function findCodexCli(configuredPath = '', env = process.env, options = /** @type {Record<string, any>} */ ({})) {
  return detectCodexBinary(configuredPath, env, options).cli;
}

function freePort(port) {
  return new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(port, '127.0.0.1', () => {
      const picked = /** @type {import('node:net').AddressInfo} */ (listener.address()).port;
      listener.close(() => resolve(picked));
    });
  });
}

function atomicState(path, record) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function resolveProxyTarget(raw) {
  const url = String(raw?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
  const key = resolveMagpieApiKey({ magpie: { ...raw?.magpie, base_url: url } });
  return { url, key };
}

function quarantineMatches(record, identity) {
  return record.codex_bin_path === identity.codex_bin_path && record.codex_bin_mtime_ms === identity.codex_bin_mtime_ms
    && record.codex_home === identity.codex_home;
}

function instanceSignature(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (typeof rec.instance_id === 'string' && rec.instance_id) return rec.instance_id;
  if (!rec.pid && !rec.auth_token && !rec.started_at) return null;
  return `${rec.pid ?? ''}:${rec.auth_token ?? ''}:${rec.started_at ?? ''}`;
}

export function createAppServerManager({
  configPath, sessionsDir, env = process.env, port = Number(env.GEMPT_APP_SERVER_PORT || 0),
  observeOnly = false,
  proxyBaseUrl, proxyToken, onProxyTarget,
  spawnProcess = spawn, connect = connectAppServer, startupMs = 8000,
  backoffMs = [250, 500, 1000, 2000, 4000, 8000],
  healthIntervalMs = 30_000, quarantineMs = 60_000,
  restartTimeoutMs = Math.max(startupMs, 5000),
  verifyProcess = matchesAppServerProcess,
  terminateProcess = terminateAppServer,
  waitForExit = waitForProcessExit,
  isPidAlive = pidAlive,
} = /** @type {Record<string, any>} */ ({})) {
  const config = resolveConfigPath(configPath);
  const stateFile = appServerStatePath(config, env);
  const lockFile = `${stateFile}.lock`;
  let tokenFile;
  const owner = `${process.pid} ${randomUUID()}`;
  let ownsLock = false;
  let child;
  let connection;
  let starting;
  let checking;
  let evicting;
  let badState;
  let restarting;
  let restart;
  let healthTimer;
  let stopped = false;
  let failures = 0;
  let startedAt = 0;
  let error = null;
  let gatewayUrl = null;
  let lastProbeAt = 0;
  let probeHealthy = null;
  let probeTargetSig = null;
  let degradedReason = null;

  const alive = (pid) => isPidAlive(pid);
  const terminate = (target) => {
    try { terminateProcess(target); } catch { /* Best effort. */ }
  };

  const activeCodexRuns = () => readActiveRuns(sessionsDir).filter((run) => run.cli === 'codex' && run.state !== 'queued');

  function clearHealthTimer() {
    if (healthTimer) {
      clearTimeout(healthTimer);
      healthTimer = undefined;
    }
  }

  function scheduleHealthCheck() {
    if (stopped || healthTimer || !ownsLock || !connection || !(healthIntervalMs > 0)) return;
    healthTimer = setTimeout(() => {
      healthTimer = undefined;
      if (!stopped) void ensureRunning({ probe: true });
    }, healthIntervalMs);
    healthTimer.unref?.();
  }

  function publishHealth(healthy, reason = null) {
    probeHealthy = healthy;
    probeTargetSig = instanceSignature(connection);
    degradedReason = healthy ? null : (reason || 'Codex app-server unresponsive.');
    error = healthy ? null : degradedReason;
    if (ownsLock && connection) {
      const nextErr = healthy ? null : degradedReason;
      if (connection.healthy !== healthy || (connection.error ?? null) !== nextErr) {
        connection = { ...connection, healthy, error: nextErr };
        try { atomicState(stateFile, connection); } catch { /* Best effort. */ }
      }
    }
  }

  function claim() {
    mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(lockFile, owner, { flag: 'wx', mode: 0o600 });
        ownsLock = true;
        return true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let current;
        try { current = readFileSync(lockFile, 'utf8'); } catch (err) {
          if (err.code === 'ENOENT') continue;
          throw err;
        }
        if (!current || alive(Number(current.split(' ')[0]))) return false;
        // Multiple hosts may race during reload. A separate exclusive claim
        // elects one stale-lock cleaner and is released as soon as it exits.
        const recovery = `${lockFile}.recover`;
        let claimedRecovery = false;
        for (let rAttempt = 0; rAttempt < 2; rAttempt++) {
          try {
            writeFileSync(recovery, owner, { flag: 'wx', mode: 0o600 });
            claimedRecovery = true;
            break;
          } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            try {
              const recContent = readFileSync(recovery, 'utf8');
              const recPid = Number(recContent.split(' ')[0]);
              // An empty/incomplete claim may still be getting written.
              if (Number.isInteger(recPid) && recPid > 0) {
                if (alive(recPid)) return false;
              } else if (Date.now() - statSync(recovery).mtimeMs <= 5000) return false;
              if (readFileSync(recovery, 'utf8') !== recContent) continue;
            } catch (readErr) {
              if (readErr.code === 'ENOENT') continue;
              return false;
            }
            try { unlinkSync(recovery); } catch (uErr) { if (uErr.code !== 'ENOENT') return false; }
          }
        }
        if (!claimedRecovery) return false;
        try {
          if (readFileSync(lockFile, 'utf8') === current) unlinkSync(lockFile);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        } finally {
          try { unlinkSync(recovery); } catch {}
        }
      }
    }
    return false;
  }

  function getStatus() {
    const shared = connection || badState || (!ownsLock && readJsonSafe(stateFile));
    const processAlive = Boolean(shared?.status === 'running' && alive(shared.pid));
    const sig = instanceSignature(shared);
    const localUnhealthy = probeHealthy === false && (!probeTargetSig || probeTargetSig === sig);
    const degraded = processAlive && (localUnhealthy || shared?.healthy === false);
    const healthy = processAlive && !degraded;
    const running = healthy;
    const statusError = degraded
      ? ((localUnhealthy ? degradedReason : null) || shared?.error || error || 'Codex app-server unresponsive.')
      : (running ? null : error || shared?.error || null);
    return {
      running,
      ...(shared?.draining ? { draining: true } : {}),
      ...(shared?.status === 'quarantine' ? { quarantine: true, diagnostic: shared.diagnostic } : {}),
      healthy,
      degraded,
      ws_url: processAlive ? shared.ws_url : null,
      pid: processAlive ? shared.pid : null,
      gateway_url: (processAlive ? shared.gateway_url : gatewayUrl) || null,
      error: statusError,
    };
  }

  function retry() {
    if (stopped || restart) return;
    const delay = Math.max((badState?.retry_at || 0) - Date.now(), backoffMs[Math.min(failures++, backoffMs.length - 1)] ?? 8000);
    restart = setTimeout(() => {
      restart = undefined;
      void ensureRunning();
    }, delay);
    restart.unref?.();
  }

  function clearPublished(status) {
    if (!ownsLock) return;
    const current = connection || readJsonSafe(stateFile);
    atomicState(stateFile, { ws_url: null, auth_token: null, auth_header: 'Authorization', pid: null,
      port: current?.port ?? null, gateway_url: gatewayUrl, started_at: current?.started_at ?? null,
      instance_id: null, healthy: false, error, status });
    connection = undefined;
    probeHealthy = null;
    probeTargetSig = null;
    degradedReason = null;
  }

  function currentGatewayConfig() {
    const raw = readJsonSafe(config) || {};
    const { url, key } = resolveProxyTarget(raw);
    const guardCfg = getCodexGuardConfig(raw, env);
    const useProxy = Boolean(proxyBaseUrl) && !guardCfg.nativeAppServerPassthrough;
    const effectiveBaseUrl = useProxy ? proxyBaseUrl : `${url}/v1`;
    const effectiveGatewayToken = useProxy ? (proxyToken || key) : key;
    const cliPath = raw.execution?.cli_paths?.codex || raw.codex?.cli_path;
    const extraArgs = codexAppServerExtraArgs(raw.codex?.extra_args);
    const { childEnv, ...home } = codexEnvironment(config, env, raw.magpie?.api_key_env);
    const binary = detectCodexBinary(cliPath, childEnv);
    const identity = { codex_bin_path: binary.path, codex_bin_mtime_ms: binary.mtimeMs, codex_bin_size: binary.size,
      codex_version: binary.version, ...home };
    const proxy = Object.entries(childEnv).filter(([name]) => /^(?:http|https|all|no)_proxy$/i.test(name)).sort();
    const hash = createHash('sha256').update(JSON.stringify([
      3, identity, extraArgs, url, key,
      useProxy ? proxyBaseUrl : null,
      useProxy ? proxyToken : null,
      useProxy,
      proxy,
    ])).digest('hex');
    onProxyTarget?.({ url, key });
    return { binary, identity, childEnv, url, key, extraArgs, hash, useProxy, effectiveBaseUrl, effectiveGatewayToken };
  }

  async function probeConnection(target, timeoutMs = 800) {
    try {
      const probe = await connect(target, undefined, { timeoutMs });
      probe.close();
      lastProbeAt = Date.now();
      return true;
    } catch (err) {
      const fatal = configDiagnostic(err, target);
      if (fatal) throw fatal;
      lastProbeAt = Date.now();
      return false;
    }
  }

  async function start(admittingRun) {
    const { binary, identity, childEnv, url, key: gatewayKey, extraArgs, hash: cfgHash, useProxy, effectiveBaseUrl, effectiveGatewayToken } = currentGatewayConfig();
    gatewayUrl = url;
    if (!ownsLock && !claim()) {
      // Another plugin host owns the app-server, including during its restart.
      retry();
      return;
    }
    const stale = readJsonSafe(stateFile);
    if (stale?.status === 'quarantine' && quarantineMatches(stale, identity) && Date.now() < stale.retry_at) {
      badState = stale;
      error = stale.error;
      retry();
      return;
    }
    if (stale?.status === 'quarantine') await retire(stale);
    badState = null;
    if (stale?.status === 'running' && alive(stale.pid)) {
      const verified = stale.process_marker && await verifyProcess(stale.pid, stale.process_marker);
      const configMatches = verified && stale.config_hash === cfgHash;
      let staleHealthy;
      try { staleHealthy = verified && await probeConnection(stale, 1500); } catch (err) {
        await evict(stale, err);
        return;
      }
      if (configMatches && staleHealthy) {
        connection = { ...stale, healthy: true, error: null };
        publishHealth(true, null);
        scheduleHealthCheck();
        return;
      }
      if (activeCodexRuns().some((run) => run.run_id !== admittingRun)) {
        connection = { ...stale, config_hash: verified ? stale.config_hash : null, draining: !configMatches };
        atomicState(stateFile, connection);
        if (!staleHealthy) {
          publishHealth(false, 'Codex app-server unresponsive; waiting for active runs to finish before restarting.');
        } else {
          publishHealth(true, null);
        }
        scheduleHealthCheck();
        return;
      }
      await retire(stale);
      clearPublished('stopped');
    }
    const cli = binary.path;
    if (!cli) {
      error = binary.error || '未找到 Codex CLI，共享 app-server 未启动。gempt_ask 仍可使用。';
      await cleanup();
      return;
    }
    const maxBindAttempts = port === 0 ? 3 : 1;
    let lastStartupError;
    let captureWindowsExit = false;
    for (let bindAttempt = 0; bindAttempt < maxBindAttempts; bindAttempt++) {
      const picked = await freePort(port);
      if (stopped) return;
      const wsUrl = `ws://127.0.0.1:${picked}`;
      const token = randomBytes(32).toString('base64url');
      const instanceId = randomUUID();
      tokenFile = stateFile + '.' + instanceId + '.token';
      writeFileSync(tokenFile, token, { mode: 0o600, flag: 'wx' });
      mkdirSync(identity.codex_home, { recursive: true, mode: 0o700 });
      const launch = resolveCodexInvocation(cli, childEnv);
      const args = ['app-server', ...extraArgs, '--listen', wsUrl, '--ws-auth', 'capability-token', '--ws-token-file', tokenFile,
        '-c', 'model_providers.gempt_gateway.name="Magpie"',
        '-c', 'model_providers.gempt_gateway.base_url=' + JSON.stringify(effectiveBaseUrl),
        '-c', 'model_providers.gempt_gateway.wire_api="responses"', '-c', 'model_provider="gempt_gateway"'];
      if (useProxy) {
        args.push('-c', 'model_providers.gempt_gateway.supports_websockets=false');
      }
      if (effectiveGatewayToken) {
        childEnv.GEMPT_APP_SERVER_GATEWAY_TOKEN = effectiveGatewayToken;
        args.push('-c', 'model_providers.gempt_gateway.env_key="GEMPT_APP_SERVER_GATEWAY_TOKEN"');
      }
      const spawnOpts = { cwd: identity.codex_home, env: childEnv, windowsHide: true, detached: true,
        stdio: ['ignore', 'ignore', 'pipe'], ...launch.options };
      const argv = launch.buildArgs(args);
      const launchProcess = spawnProcess === spawn && !captureWindowsExit ? launchDetached : spawnProcess;
      const spawned = child = await launchProcess(launch.command, argv, spawnOpts);
      spawned.unref?.();
      startedAt = Date.now();

      const next = {
        ws_url: wsUrl,
        auth_token: token,
        auth_header: 'Authorization',
        pid: spawned.pid,
        port: picked,
        gateway_url: gatewayUrl,
        ...(useProxy && proxyBaseUrl ? { proxy_port: Number(new URL(proxyBaseUrl).port) } : {}),
        managed_ipc: Boolean(proxyBaseUrl),
        native_passthrough: !useProxy,
        ...identity,
        config_hash: cfgHash,
        process_marker: basename(tokenFile),
        instance_id: instanceId,
        started_at: new Date(startedAt).toISOString(),
        healthy: true,
        error: null,
        status: 'running',
      };
      let stderr = '';
      let startupError;
      let configFailureTimer;
      spawned.stderr?.on('data', (chunk) => {
        stderr = (stderr + String(chunk)).slice(-8192);
        for (const secret of [token, proxyToken, gatewayKey, effectiveGatewayToken]) if (secret) stderr = stderr.replaceAll(secret, '[redacted]');
        const fatal = configDiagnostic(stderr, next);
        if (!fatal || child !== spawned) return;
        clearTimeout(configFailureTimer);
        if (fatal.code === 'CODEX_CONFIG_SCHEMA_MISMATCH') void evict(next, fatal);
        else {
          // The schema cause may arrive in the following stderr chunk.
          configFailureTimer = setTimeout(() => { if (child === spawned) void evict(next, fatal); }, 50);
          configFailureTimer.unref?.();
        }
      });
      const exit = (message) => {
        clearTimeout(configFailureTimer);
        if (child !== spawned) return;
        child = undefined;
        clearHealthTimer();
        try { if (existsSync(tokenFile)) unlinkSync(tokenFile); } catch { /* Retried on stop. */ }
        if (stopped) return;
        if (Date.now() - startedAt > 30000) failures = 0;
        for (const secret of [token, proxyToken, gatewayKey, effectiveGatewayToken]) {
          if (secret) message = message.replaceAll(secret, '[redacted]');
        }
        startupError = error = message;
        const fatal = configDiagnostic(message, next);
        if (fatal) { void evict(next, fatal); return; }
        try { clearPublished('stopped'); } catch { connection = undefined; }
        retry();
      };
      spawned.once?.('error', (err) => exit(err.message));
      spawned.once?.('exit', (code, signal) => exit(`Codex app-server exited (${signal || code}): ${stderr.trim()}`));

      while (!stopped && child === spawned && Date.now() - startedAt < startupMs) {
        if (!spawned.once && !alive(spawned.pid)) {
          startupError = 'Codex app-server exited during startup.';
          break;
        }
        let ready;
        try { ready = await probeConnection(next, 450); } catch (err) {
          await evict(next, err);
          return;
        }
        if (ready) {
          if (!stopped && child === spawned) {
            atomicState(stateFile, next);
            connection = next;
            probeHealthy = true;
            probeTargetSig = instanceSignature(next);
            degradedReason = null;
            error = null;
            try { if (existsSync(tokenFile)) unlinkSync(tokenFile); } catch {}
            scheduleHealthCheck();
          }
          return;
        }
        await sleep(60);
      }
      if (badState) return;
      await retire(next, spawned);
      if (stopped) return;
      child = undefined;
      try { if (existsSync(tokenFile)) unlinkSync(tokenFile); } catch {}
      lastStartupError = startupError || 'Codex app-server startup timed out.';
      const bindCollision = /EADDRINUSE|address already in use|10048/i.test(lastStartupError);
      // CIM returns only a PID. After an early exit retry once with observable stderr.
      if (spawned.detachedOutOfJob && !captureWindowsExit && !alive(spawned.pid)) {
        captureWindowsExit = true;
        bindAttempt--;
        continue;
      }
      if (bindAttempt + 1 < maxBindAttempts && bindCollision) {
        clearTimeout(restart);
        restart = undefined;
        continue;
      }
      throw new Error(lastStartupError);
    }
  }

  // A live ChildProcess handle identifies our own child. A PID recovered from disk or
  // returned by Windows CIM must prove it still owns the token-file argument before every signal.
  async function retire(record, handle) {
    if (!record?.pid || !alive(record.pid)) return;
    const owned = handle?.kill && handle.pid === record.pid && handle.exitCode == null && handle.signalCode == null;
    const verify = () => Boolean(record.process_marker) && verifyProcess(record.pid, record.process_marker);
    if (!owned && (!await verify() || !await verify())) return;
    terminate(owned ? handle : { pid: record.pid });
    if (record.pid !== process.pid && alive(record.pid)) {
      const gone = await waitForExit(record.pid, { timeoutMs: 2400, forceKillAfterMs: 1200, verifyBeforeKill: verify });
      if (!gone && await verify()) throw new Error('Verified Codex app-server is still running (PID ' + record.pid + ').');
    }
  }

  function evict(target, diagnostic) {
    if (evicting) return evicting;
    if (!ownsLock || stopped || (connection && connection.instance_id !== target.instance_id)) return Promise.resolve();
    const handle = child;
    child = undefined;
    connection = undefined;
    clearHealthTimer();
    error = diagnostic.message;
    badState = { ...target, status: 'quarantine', healthy: false, auth_token: null, ws_url: null,
      retry_at: Date.now() + quarantineMs, diagnostic: diagnostic.details, error };
    atomicState(stateFile, badState);
    try { unlinkSync(tokenFile); } catch { /* Already consumed or removed. */ }
    clearTimeout(restart);
    restart = undefined;
    evicting = retire(target, handle).catch((err) => {
      badState.error = error = diagnostic.message + '\n' + err.message;
      atomicState(stateFile, badState);
    }).finally(() => { evicting = undefined; retry(); });
    return evicting;
  }

  async function quarantine(id, message) {
    const target = connection;
    if (!target || !ownsLock || !id || target.instance_id !== id) {
      return { ok: false, status: 409, error: 'Codex instance changed.' };
    }
    const diagnostic = configDiagnostic(message, target);
    if (!diagnostic) return { ok: false, status: 400, error: 'Invalid configuration failure.' };
    await evict(target, diagnostic);
    return { ok: true, status: 200 };
  }

  function ensureRunning(options = /** @type {Record<string, any>} */ ({})) {
    if (!checking) checking = checkRunning(options).catch((err) => {
      error = err.message;
      if (connection) publishHealth(false, error);
      scheduleHealthCheck();
      return getStatus();
    }).finally(() => { checking = undefined; });
    return checking;
  }

  async function checkRunning({ probe = false, admittingRun } = /** @type {Record<string, any>} */ ({})) {
    await evicting;
    if (stopped) return getStatus();
    if (ownsLock && connection && alive(connection.pid)) {
      const { hash: wantHash } = currentGatewayConfig();
      const configChanged = connection.config_hash !== wantHash;
      const shouldProbe = probe || (healthIntervalMs > 0 && Date.now() - lastProbeAt > healthIntervalMs);
      let healthy = probeHealthy !== false;
      if (shouldProbe) {
        const target = connection;
        try { healthy = await probeConnection(target, 800); } catch (err) {
          await evict(target, err);
          return getStatus();
        }
        if (connection !== target || stopped) return getStatus();
      }
      if (!healthy || configChanged) {
        if (activeCodexRuns().some((run) => run.run_id !== admittingRun)) {
          if (configChanged && !connection.draining) {
            connection = { ...connection, draining: true };
            atomicState(stateFile, connection);
          }
          if (!healthy) {
            publishHealth(false, 'Codex app-server unresponsive; waiting for active runs to finish before restarting.');
          } else {
            publishHealth(true, null);
          }
          scheduleHealthCheck();
          return getStatus();
        }
        if (!healthy) error = 'Codex app-server unresponsive; restarting automatically.';
        await cleanup();
        clearTimeout(restart);
        restart = undefined;
      } else {
        if (connection.draining) {
          connection = { ...connection, draining: false };
          atomicState(stateFile, connection);
        }
        if (shouldProbe) publishHealth(true, null);
        scheduleHealthCheck();
        return getStatus();
      }
    }
    if (restart && !probe && (!badState || quarantineMatches(badState, currentGatewayConfig().identity))) return getStatus();
    if (restart) {
      clearTimeout(restart);
      restart = undefined;
    }
    if (!observeOnly && !starting) {
      starting = start(admittingRun).catch((err) => {
        error = err.message;
        if (child?.kill) terminate(child);
        child = undefined;
        if (existsSync(tokenFile)) { try { unlinkSync(tokenFile); } catch {} }
        retry();
      }).finally(() => { starting = undefined; });
    }
    await starting;
    if (!ownsLock && probe) {
      const shared = readJsonSafe(stateFile);
      if (shared?.status === 'running' && alive(shared.pid)) {
        const ok = await probeConnection(shared, 800);
        probeHealthy = ok;
        probeTargetSig = instanceSignature(shared);
        degradedReason = ok ? null : 'Codex app-server health probe failed.';
        error = ok ? null : degradedReason;
      }
    }
    return getStatus();
  }

  async function restartService({ force = false } = /** @type {Record<string, any>} */ ({})) {
    if (stopped) return { ok: false, status: 503, error: 'Codex app-server manager is stopped.' };
    await checking;
    await evicting;
    const prev = connection || readJsonSafe(stateFile);
    const prevSig = instanceSignature(prev);
    const prevPid = prev?.status === 'running' ? prev.pid : null;
    const external = !ownsLock && prev?.status === 'running' && alive(prev.pid);
    const lockOwner = () => {
      try { return readFileSync(lockFile, 'utf8'); } catch { return ''; }
    };
    const ownerBefore = observeOnly ? lockOwner() : '';
    const marker = prev?.process_marker;
    const verified = external && marker && await verifyProcess(prev.pid, marker);
    if (observeOnly && (!verified || !alive(Number(ownerBefore.split(' ')[0])) || ownerBefore !== lockOwner()
      || prevSig !== instanceSignature(readJsonSafe(stateFile)))) {
      return { ok: false, status: 409, error: 'No verified Codex app-server with a live manager to restart.' };
    }
    const active = force === true ? [] : activeCodexRuns();
    if (active.length) {
      return {
        ok: false,
        status: 409,
        active_runs: active.length,
        error: `当前有 ${active.length} 个正在运行的 Codex 任务，请等待完成或确认强制重启。`,
      };
    }
    clearHealthTimer();
    clearTimeout(restart);
    restart = undefined;
    failures = 0;

    if (ownsLock) {
      if (badState) {
        await retire(badState);
        badState = null;
      }
      await cleanup();
      const status = await ensureRunning({ probe: true });
      if (!status.running) {
        return { ok: false, status: 500, error: status.error || 'Codex app-server 重启失败。', app_server: status };
      }
      return { ok: true, status: 200, app_server: status };
    }

    if (external) {
      if (!verified) {
        return {
          ok: false,
          status: 409,
          error: '无法验证运行中的 Codex app-server 进程归属，拒绝终止未知进程。',
          app_server: getStatus(),
        };
      }
      if (!await verifyProcess(prevPid, marker)) return { ok: false, status: 409, error: 'Codex process identity changed.' };
      terminate({ pid: prevPid });
    }

    const deadline = Date.now() + restartTimeoutMs;
    let oldExited = !prevPid || !alive(prevPid);
    let forcedKillSent = false;
    const forceKillAt = Date.now() + Math.min(1500, Math.floor(restartTimeoutMs / 2));

    while (!stopped && Date.now() < deadline) {
      if (!oldExited && prevPid) {
        if (!alive(prevPid)) {
          oldExited = true;
        } else if (!observeOnly && external && !forcedKillSent && prevPid !== process.pid
            && Date.now() >= forceKillAt && process.platform !== 'win32') {
          forcedKillSent = true;
          try { if (await verifyProcess(prevPid, marker)) process.kill(prevPid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }

      const current = readJsonSafe(stateFile);
      const currentSig = instanceSignature(current);
      const isNewInstance = Boolean(
        current?.status === 'running'
        && alive(current.pid)
        && (!prevSig || currentSig !== prevSig || (prevPid && current.pid !== prevPid)),
      );
      if (isNewInstance && await probeConnection(current, 800)) {
        probeHealthy = true;
        probeTargetSig = currentSig;
        degradedReason = null;
        error = null;
        const status = getStatus();
        if (status.running) return { ok: true, status: 200, app_server: status };
      }

      if (oldExited && !isNewInstance) {
        const status = await ensureRunning({ probe: true });
        if (ownsLock && status.running) {
          return { ok: true, status: 200, app_server: status };
        }
      }

      await sleep(60);
    }

    const finalStatus = await ensureRunning({ probe: true });
    const finalCurrent = connection || readJsonSafe(stateFile);
    const finalSig = instanceSignature(finalCurrent);
    const replaced = Boolean(
      finalStatus.running
      && (!prevSig || finalSig !== prevSig || (prevPid && finalCurrent?.pid !== prevPid)),
    );
    if (!replaced) {
      return {
        ok: false,
        status: 500,
        error: finalStatus.error || 'Codex app-server 重启超时，未检测到旧进程退出或新实例生效。',
        app_server: finalStatus,
      };
    }
    return { ok: true, status: 200, app_server: finalStatus };
  }

  function interruptRun(runId, sessionsDir) {
    return interruptCoreRun(runId, { sessionsDir, connect, getState: () => connection || readJsonSafe(stateFile) });
  }

  async function cleanup({ preserveActive = false } = /** @type {Record<string, any>} */ ({})) {
    clearHealthTimer();
    if (!ownsLock) return;
    if (preserveActive && connection?.status === 'running' && alive(connection.pid)) {
      let hasActive = false;
      try { hasActive = activeCodexRuns().length > 0; } catch { /* Best effort. */ }
      if (hasActive || child?.detachedOutOfJob) {
        // Let the reloaded plugin host adopt the live app-server without dropping active turns.
        if (existsSync(tokenFile)) { try { unlinkSync(tokenFile); } catch {} }
        try { if (readFileSync(lockFile, 'utf8') === owner) unlinkSync(lockFile); } catch {}
        ownsLock = false;
        return;
      }
    }
    const prev = connection;
    const handle = child;
    child = undefined;
    if (prev) await retire(prev, handle);
    else if (handle?.kill) terminate(handle);
    if (!badState) clearPublished('stopped');
    if (existsSync(tokenFile)) { try { unlinkSync(tokenFile); } catch {} }
    try { if (readFileSync(lockFile, 'utf8') === owner) unlinkSync(lockFile); } catch {}
    ownsLock = false;
  }

  const atExit = () => { stopped = true; try { cleanup({ preserveActive: true }); } catch { /* Process is exiting. */ } };
  process.once('exit', atExit);
  return { getStatus, ensureRunning, quarantine, restart(options) {
    if (!restarting) restarting = restartService(options).finally(() => { restarting = undefined; });
    return restarting;
  }, interruptRun, async stop() {
    stopped = true;
    clearHealthTimer();
    clearTimeout(restart);
    await checking;
    await evicting;
    process.off('exit', atExit);
    await cleanup();
  } };
}
