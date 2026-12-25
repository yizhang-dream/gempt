import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hookStatePath, readJsonSafe, resolveSessionsDir } from './config.mjs';
import { listActiveRunRecords, listRecentSourceCwds, runStoreEnabled, syncRunIndexWithDisk } from './run-store.mjs';
import { getRunner } from './runners/registry.mjs';
import { reapOpenCodePool } from './runners/opencode.mjs';
import { ACTIVE_STATES, normalizeTerminalRecord, saveRun } from './runs-io.mjs';
import { compareProcessIdentity } from './process-identity.mjs';
import { atomicJson, withLockSync } from './state.mjs';

const REAP_ERROR = 'reaped_dead_local_process';

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    return true;
  }
}

function timestampMs(value) {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}

function heartbeatMs(record, stat) {
  return [record.state === 'queued' ? record.queued_at : null, record.progress?.updated_at, record.updated_at, record.heartbeat_at,
    record.last_heartbeat_at, record.started_at, record.created_at, stat?.mtimeMs]
    .map(timestampMs).find(Number.isFinite);
}

export function isRemoteRun(record, options = /** @type {Record<string, any>} */ ({})) {
  const source = String(record.source || '').toLowerCase();
  const transport = String(record.transport || '').toLowerCase();
  if (Boolean(record.remote_turn_unconfirmed || record.remote === true || record.ssh === true
    || record.remote_host || record.ssh_host || record.runner_meta?.remote === true || record.runner_meta?.ssh === true
    || ['remote', 'ssh'].includes(source) || ['remote', 'ssh'].includes(transport))) {
    return true;
  }
  const cli = String(record.cli || '').trim().toLowerCase();
  if (!cli) return false;
  const runner = getRunner(cli);
  if (!runner?.capabilities?.reconcile || record.runtime_capabilities?.reconcile === false) return false;
  const checkAlive = options.isAlive || isPidAlive;
  if (cli === 'opencode') {
    if (!runner.canReconcile?.(record)) return false;
    const localServerPid = record.runner_meta?.server_pool_pid || record.runner_pid;
    if (Number.isSafeInteger(localServerPid) && localServerPid > 0) return checkAlive(localServerPid);
    return true;
  }
  if (cli === 'codex') {
    if (transport !== 'app-server') return false;
    const turnId = record.turn_id || record.progress?.turn_id;
    const threadId = record.codex_thread_id || record.thread_id || record.progress?.thread_id || record.native_session_id;
    return Boolean(threadId && turnId);
  }
  return Boolean(runner.canReconcile?.(record));
}

function deadReason(record, stat, options) {
  if (record.pid !== undefined && record.pid !== null) {
    if (!options.isAlive(record.pid)) return 'pid_exited';
    if (record.pid_identity && (options.compareIdentity || options.isAlive === isPidAlive)) {
      const compare = options.compareIdentity || compareProcessIdentity;
      const cmp = compare(record.pid, record.pid_identity);
      if (cmp === 'mismatch') return 'pid_reused';
      if (cmp === 'dead') return 'pid_exited';
    }
    return null;
  }
  if (!Number.isFinite(options.maxHeartbeatAgeMs)) return null;
  const heartbeat = heartbeatMs(record, stat);
  return Number.isFinite(heartbeat) && options.nowMs - heartbeat >= options.maxHeartbeatAgeMs ? 'heartbeat_timeout' : null;
}

function releaseInspectReservation(record, sessionsDir) {
  if (record.work_split !== 'assist' || !record.host_conversation_id || !record.config_path) return;
  const path = hookStatePath(record.config_path, record.host_conversation_id);
  withLockSync(path + '.node.lock', () => {
    const state = readJsonSafe(path);
    const runIds = state?.assist_dispatch?.run_ids;
    if (!Array.isArray(runIds) || !runIds.includes(record.run_id)) return;
    state.assist_dispatch.run_ids = runIds.filter((id) => id !== record.run_id);
    atomicJson(path, state);
  });
}

async function releaseWorkerStatus(record, options) {
  releaseInspectReservation(record, options.sessionsDir);
  if (record.kind === 'workflow') {
    const { cascadeChildRuns } = await import('./runs.mjs');
    await cascadeChildRuns(record, options).catch(() => {});
    return;
  }
  if (!record.swarm_id || !record.swarm_agent) return;
  const { onWorkerTurnFinished, routeBoardDeliveries } = await import('./swarm-engine.mjs');
  const file = join(options.sessionsDir, 'runs', record.run_id, 'state.json');
  const turnRes = await onWorkerTurnFinished({
    swarmId: record.swarm_id, swarmAgent: record.swarm_agent, runId: record.run_id,
    sessionId: record.session_id, startedAt: record.started_at, outcome: record,
    result: record.result, error: record.error || REAP_ERROR, recovered: true,
    sessionsDir: options.sessionsDir, configPath: record.config_path || options.configPath, env: options.env,
    beforeDelivery(boardStats) {
      if (!record.run_id) return;
      const latest = readJsonSafe(file);
      if (latest) saveRun(file, { ...latest, ...boardStats }, { sessionsDir: options.sessionsDir });
    },
  });
  // Synthetic [worker_died] alert so a waiting lead/coordinator wakes immediately instead of hanging.
  // Skip killed/superseded workers and implicit solo wrappers.
  if (!turnRes || turnRes.skipped || record.implicit_swarm_worker) return;
  try {
    const { getWorker, postBoardMessage } = await import('./swarm-bus.mjs');
    const member = await getWorker(record.swarm_id, record.swarm_agent, { sessionsDir: options.sessionsDir });
    const notifyTarget = member?.added_by && member.added_by !== record.swarm_agent ? member.added_by : 'coordinator';
    const alert = await postBoardMessage(record.swarm_id, {
      from: 'reaper',
      kind: 'alert',
      requestId: `worker-died/${record.run_id}`,
      text: `@${notifyTarget} [worker_died] Worker ${record.swarm_agent} (run ${record.run_id}) died unexpectedly (${record.reap_reason || REAP_ERROR}).`,
      meta: {
        synthetic: true,
        event: 'worker_died',
        run_id: record.run_id,
        agent: record.swarm_agent,
        reap_reason: record.reap_reason || REAP_ERROR,
      },
    }, { sessionsDir: options.sessionsDir, skipRateLimit: true });
    if (alert?.seq && notifyTarget !== 'coordinator') {
      await routeBoardDeliveries(record.swarm_id, {
        onlySeqs: [alert.seq],
        sessionsDir: options.sessionsDir,
        configPath: record.config_path || options.configPath,
        env: options.env,
      }).catch(() => {});
    }
  } catch { /* best-effort board alert */ }
}

async function sweepOrphanedWorkingRoster({ sessionsDir, configPath, env }) {
  try {
    const { openSwarmDb, resolveSwarmDbPath } = await import('./swarm-bus.mjs');
    const dbPath = resolveSwarmDbPath(sessionsDir);
    if (!existsSync(dbPath)) return 0;
    const db = await openSwarmDb(sessionsDir);
    let workingRows = [];
    try {
      workingRows = db.all(
        "SELECT swarm_id, name, run_id, session_id, updated_at FROM roster WHERE state = 'working' AND name != 'coordinator' AND run_id IS NOT NULL",
      );
    } finally {
      db.close();
    }
    if (!workingRows.length) return 0;
    const { onWorkerTurnFinished } = await import('./swarm-engine.mjs');
    let reconciled = 0;
    for (const row of workingRows) {
      const file = join(sessionsDir, 'runs', row.run_id, 'state.json');
      const runRecord = readJsonSafe(file);
      if (runRecord && (ACTIVE_STATES.has(runRecord.state) || runRecord.remote_turn_unconfirmed)) continue;
      const outcome = runRecord || {
        run_id: row.run_id,
        session_id: row.session_id,
        state: 'failed',
        error: REAP_ERROR,
      };
      await onWorkerTurnFinished({
        swarmId: row.swarm_id,
        swarmAgent: row.name,
        runId: row.run_id,
        sessionId: outcome.session_id || row.session_id,
        startedAt: outcome.started_at || row.updated_at,
        outcome,
        result: outcome.result,
        error: outcome.error || REAP_ERROR,
        recovered: true,
        sessionsDir,
        configPath: outcome.config_path || configPath,
        env,
      });
      reconciled += 1;
    }
    return reconciled;
  } catch {
    return 0;
  }
}

const lastSweep = new Map();
const lastRosterSweep = new Map();
const sweepInterval = 3_600_000;

async function sweepStaleWaitingRoster({ sessionsDir, nowMs }) {
  const prev = lastRosterSweep.get(sessionsDir);
  if (prev != null && nowMs - prev < sweepInterval) return 0;
  lastRosterSweep.set(sessionsDir, nowMs);
  try {
    const { reapStaleWaitingRoster } = await import('./swarm-bus.mjs');
    const res = await reapStaleWaitingRoster({ sessionsDir, nowMs });
    return res?.count || 0;
  } catch {
    return 0;
  }
}

async function sweepWorktreeMetadata(sources, { sessionsDir, nowMs, env }) {
  if (!sources.size) return;
  const { pruneWorktreeMetadata, worktreeCommonDir } = await import('./worktrees.mjs');
  for (const [path, at] of lastSweep) if (nowMs - at >= sweepInterval) lastSweep.delete(path);
  const seen = new Set();
  for (const cwd of sources) {
    try {
      if (lastSweep.has(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) continue;
      lastSweep.set(cwd, nowMs);
      const repo = worktreeCommonDir(cwd, env);
      if (!repo || seen.has(repo)) continue;
      seen.add(repo);
      const key = createHash('sha256').update(repo).digest('hex');
      const stamp = join(sessionsDir, '.worktree-prune', `${key}.json`);
      const previous = readJsonSafe(stamp)?.at;
      if (nowMs - previous < sweepInterval) {
        lastSweep.set(cwd, previous);
        continue;
      }
      atomicJson(stamp, { at: nowMs });
      pruneWorktreeMetadata(cwd, env);
    } catch {}
  }
}

export async function reapDeadLocalRuns(options = /** @type {Record<string, any>} */ ({})) {
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxHeartbeatAgeMs = options.maxHeartbeatAgeMs;
  if (maxHeartbeatAgeMs !== undefined && (!Number.isFinite(maxHeartbeatAgeMs) || maxHeartbeatAgeMs < 0)) {
    throw new TypeError('maxHeartbeatAgeMs must be a non-negative finite number.');
  }
  const settings = { sessionsDir, nowMs, maxHeartbeatAgeMs, isAlive: options.isAlive || isPidAlive,
    compareIdentity: options.compareIdentity, configPath: options.configPath, env: options.env || process.env };
  const result = { scanned: 0, reaped: [], dead_local_runs: [], skipped_remote: 0, errors: [] };
  const maybeReapOpenCode = async () => {
    if (options.reapOpenCode === false) return;
    try {
      const oc = await reapOpenCodePool(settings.env, { nowMs: settings.nowMs });
      if (oc.reaped > 0) result.opencode_servers_reaped = oc.reaped;
    } catch { /* Best effort OpenCode pool cleanup. */ }
  };
  const runsDir = join(sessionsDir, 'runs');
  if (!statSync(runsDir, { throwIfNoEntry: false })) {
    await maybeReapOpenCode();
    return result;
  }
  const sources = new Set();
  const pendingDead = [];
  let localProbed = 0;
  const probeCandidate = (runId) => {
    const directory = join(runsDir, runId);
    const file = join(directory, 'state.json');
    try {
      const stat = statSync(file);
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof record.source_cwd === 'string' && record.source_cwd) sources.add(record.source_cwd);
      if (!ACTIVE_STATES.has(record.state)) return;
      result.scanned++;
      if (!settings.includeRemote && isRemoteRun(record, settings)) {
        result.skipped_remote++;
        return;
      }
      localProbed++;
      const reason = deadReason(record, stat, settings);
      if (reason) pendingDead.push({ runId, directory, file });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      result.errors.push({ run_id: runId, error: error.message });
    }
  };

  if (runStoreEnabled() && syncRunIndexWithDisk(sessionsDir)) {
    for (const cwd of listRecentSourceCwds({ sessionsDir, limit: 64 }) || []) sources.add(cwd);
    for (const record of listActiveRunRecords({ sessionsDir }) || []) {
      if (!/^[a-f0-9]{32}$/.test(record?.run_id || '')) continue;
      probeCandidate(record.run_id);
    }
  } else {
    let entries;
    try { entries = readdirSync(runsDir, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return result;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
      probeCandidate(entry.name);
    }
  }

  // Mass-false-kill circuit breaker with 2-sweep confirmation:
  // If >=5 local runs AND >50% of probed local runs simultaneously appear dead in a single sweep
  // (e.g. host freeze / transient /proc glitch), hold off on sweep 1 and persist a confirmation marker.
  // If the same runs are still dead after massKillConfirmMs (default 20s) on a subsequent sweep (e.g.
  // real host reboot/crash), confirm and reap them so recovery is never permanently wedged.
  const massKillEnabled = options.massKillBreaker !== false;
  const massKillMinDead = Number.isFinite(Number(options.massKillMinDead)) && Number(options.massKillMinDead) > 0
    ? Math.trunc(Number(options.massKillMinDead)) : 5;
  const massKillRatio = Number.isFinite(Number(options.massKillRatio)) && Number(options.massKillRatio) > 0
    ? Number(options.massKillRatio) : 0.5;
  const massKillConfirmMs = Number.isFinite(Number(options.massKillConfirmMs)) && Number(options.massKillConfirmMs) >= 0
    ? Number(options.massKillConfirmMs) : 20_000;
  const breakerFile = join(sessionsDir, '.reaper-breaker.json');
  const rawMassKill = massKillEnabled && pendingDead.length >= massKillMinDead && pendingDead.length > localProbed * massKillRatio;
  let breakerTripped = false;
  if (rawMassKill) {
    const deadIds = pendingDead.map((d) => d.runId).sort();
    const prev = readJsonSafe(breakerFile);
    const prevSet = new Set(Array.isArray(prev?.run_ids) ? prev.run_ids : []);
    const overlap = deadIds.filter((id) => prevSet.has(id)).length;
    const confirmed = prev && Number.isFinite(prev.first_seen_ms)
      && (nowMs - prev.first_seen_ms) >= massKillConfirmMs
      && overlap >= Math.ceil(deadIds.length * 0.5);
    if (confirmed) {
      result.mass_kill_confirmed = true;
      try { rmSync(breakerFile, { force: true }); } catch { /* ignore */ }
    } else {
      breakerTripped = true;
      result.mass_kill_breaker_tripped = true;
      result.mass_kill_skipped = pendingDead.length;
      if (!prev || overlap < Math.ceil(deadIds.length * 0.5)) {
        try { atomicJson(breakerFile, { first_seen_ms: nowMs, run_ids: deadIds }); } catch { /* ignore */ }
      }
    }
  } else {
    try { rmSync(breakerFile, { force: true }); } catch { /* ignore */ }
  }
  if (!breakerTripped) {
    for (const { runId, directory, file } of pendingDead) {
      try {
        const reaped = withLockSync(join(directory, 'reconcile.lock'), () => {
          const latest = JSON.parse(readFileSync(file, 'utf8'));
          // Completed/terminal states are strictly absorbing: never overwrite a finished run.
          if (!ACTIVE_STATES.has(latest.state)) return null;
          if (!settings.includeRemote && isRemoteRun(latest, settings)) return null;
          const latestStat = statSync(file);
          const reason = deadReason(latest, latestStat, settings);
          if (!reason) return null;
          const finishedAt = new Date(nowMs).toISOString();
          const failed = normalizeTerminalRecord({
            ...latest, state: 'failed', error: latest.error || REAP_ERROR, reap_reason: reason, finished_at: finishedAt, reaped_at: finishedAt,
            progress: { ...latest.progress, phase: 'failed', updated_at: finishedAt },
          }, { finishedAt });
          saveRun(file, failed, { sessionsDir });
          return failed;
        });
        if (reaped) result.reaped.push(reaped);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        result.errors.push({ run_id: runId, error: error.message });
      }
    }
  }
  for (const reaped of result.reaped) {
    try {
      await releaseWorkerStatus(reaped, settings);
    } catch (error) {
      result.errors.push({ run_id: reaped.run_id, error: error.message });
    }
  }
  await sweepWorktreeMetadata(sources, settings);
  const orphanedWorkingReaped = await sweepOrphanedWorkingRoster(settings);
  if (orphanedWorkingReaped > 0) result.orphaned_working_reaped = orphanedWorkingReaped;
  const staleWaitingReaped = await sweepStaleWaitingRoster(settings);
  if (staleWaitingReaped > 0) result.stale_waiting_reaped = staleWaitingReaped;
  await maybeReapOpenCode();
  result.dead_local_runs = result.reaped.map(({ run_id, state, error, finished_at }) =>
    ({ run_id, state, error, finished_at }));
  return result;
}
