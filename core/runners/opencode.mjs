import { scheduleTimeout } from '../timeout.mjs';
import { normalizeUsage, cacheHitRatio } from '../token-usage.mjs';
import { resolveNodeExecutable } from '../node-executable.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  buildRunnerBaseEnv,
  cliSupportsFlag,
  findExecutable,
  resolveExecutableInvocation,
  terminateProcessTree,
} from './detect.mjs';
import {
  createRunJournal,
  extractTextOutput,
  TurnInterrupted,
  getBoardMcpSpec,
  isRunInterruptRequested,
  markRunInterruptRequested,
} from './journal.mjs';

const nativeFetch = globalThis.fetch;

export function requestOpenCode(url, options = /** @type {Record<string, any>} */ ({})) {
  if (globalThis.fetch !== nativeFetch || !/^https?:\/\//i.test(String(url))) return globalThis.fetch(url, options);
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(target, {
      method: options.method || 'GET',
      headers: options.headers,
      signal: options.signal,
      timeout: 0,
    }, (response) => {
      const result = {
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        statusText: response.statusMessage || '',
        url: target.href,
        headers: {
          get(name) {
            const value = response.headers[String(name).toLowerCase()];
            return Array.isArray(value) ? value.join(', ') : value ?? null;
          },
        },
        body: response,
        async text() {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          return Buffer.concat(chunks).toString('utf8');
        },
        async json() {
          return JSON.parse(await this.text());
        },
        cancel() { response.destroy(); },
      };
      Object.assign(response, { cancel: result.cancel });
      resolve(result);
    });
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const port = /** @type {import('node:net').AddressInfo} */ (srv.address()).port;
      srv.close(() => resolvePort(port));
    });
  });
}

function isLocalPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const inspectPermissions = Object.freeze({
  '*': 'deny', edit: 'deny', bash: 'deny', write: 'deny', patch: 'deny', webfetch: 'deny', websearch: 'deny',
  external_directory: 'deny', task: 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
  todowrite: 'allow', skill: { '*': 'deny' }, question: 'deny',
});
const workspacePermissions = Object.freeze({
  '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
  edit: 'allow', write: 'allow', patch: 'allow', bash: 'allow', task: 'allow',
  external_directory: 'deny', webfetch: 'deny', websearch: 'deny', todowrite: 'allow', skill: { '*': 'deny' },
  question: 'deny', doom_loop: 'ask', lsp: 'deny',
});
const fullPermissions = Object.freeze({
  ...workspacePermissions, '*': 'allow', external_directory: 'allow', webfetch: 'allow', websearch: 'allow',
  lsp: 'allow',
});

export function permissionsForTurn(sandbox, networkAccess) {
  const base = sandbox === 'read-only' ? inspectPermissions : sandbox === 'danger-full-access' ? fullPermissions : workspacePermissions;
  if (!networkAccess) return base;
  return Object.fromEntries(Object.entries(base).map(([name, action]) => [name, ['webfetch', 'websearch'].includes(name) ? 'allow' : action]));
}

export function permissionRules(permissions) {
  const rules = [];
  for (const [permission, value] of Object.entries(permissions)) {
    if (typeof value === 'string') {
      rules.push({ permission, pattern: '*', action: value });
    } else if (value && typeof value === 'object') {
      for (const [pattern, action] of Object.entries(value)) {
        if (typeof action === 'string') rules.push({ permission, pattern, action });
      }
    }
  }
  return rules;
}

export function v2PermissionRules(permissions) {
  const rules = [];
  for (const [action, value] of Object.entries(permissions)) {
    if (typeof value === 'string') {
      rules.push({ action, resource: '*', effect: value });
    } else if (value && typeof value === 'object') {
      for (const [resource, effect] of Object.entries(value)) {
        if (typeof effect === 'string') rules.push({ action, resource, effect });
      }
    }
  }
  return rules;
}

export function decideOpenCodePermission(request, sandbox = 'workspace-write', networkAccess = false) {
  const permissions = permissionsForTurn(sandbox, networkAccess);
  const candidates = [String(request?.permission || ''), String(request?.tool?.callID || '')];
  for (const permission of candidates) {
    const raw = permissions[permission];
    const action = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? raw['*'] : undefined);
    if (typeof action === 'string') {
      if (action === 'allow') return { reply: 'once', reason: permission + ' allowed by turn policy' };
      if (action === 'deny') return { reply: 'reject', reason: permission + ' denied by turn policy' };
    }
  }
  return { reply: 'reject', reason: String(request?.permission || request?.tool?.callID || 'unknown tool') + ' requires unsupported interactive approval in headless mode' };
}

function permissionDescription(request) {
  const patterns = Array.isArray(request?.patterns) ? request.patterns.filter(Boolean).join(', ') : '';
  const command = request?.metadata?.command || request?.metadata?.input?.command || request?.tool?.callID;
  return [request?.permission || 'unknown', patterns, command].filter(Boolean).join(' ');
}

function openCodePoolDir(env) {
  const override = String(env?.GEMPT_OPENCODE_POOL_DIR || '').trim();
  return override || join(env?.XDG_CACHE_HOME || join(env?.HOME || env?.USERPROFILE || homedir(), '.cache'), 'gempt', 'opencode-servers');
}

function poolIdleMs(env) {
  const configured = Number(env?.GEMPT_OPENCODE_POOL_IDLE_MS);
  return Number.isFinite(configured) && configured > 0 ? Math.max(1000, configured) : 300_000;
}

function poolWatchdogPath(env) {
  return join(openCodePoolDir(env), '.watchdog.json');
}

function poolPath(fingerprint, env) {
  return join(openCodePoolDir(env), createHash('sha256').update(fingerprint).digest('hex') + '.json');
}

function poolEnabled(env) {
  return String(env?.GEMPT_OPENCODE_POOL || '1').trim() !== '0' && !String(env?.OPENCODE_SERVER_URL || '').trim();
}

function readPoolRecord(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function writePoolRecord(path, record) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.' + process.pid + '.' + randomBytes(4).toString('hex');
  try {
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
}

function removePoolRecord(path) {
  try { unlinkSync(path); } catch {}
}

function activeLeasePids(entry, excludePid = null) {
  const raw = Array.isArray(entry?.lease_pids) ? entry.lease_pids : [];
  const unique = new Set();
  for (const value of raw) {
    const pid = Number(value);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === excludePid) continue;
    if (isLocalPidAlive(pid)) unique.add(pid);
  }
  return [...unique];
}

function forceKillPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (process.platform === 'win32') {
    terminateProcessTree(pid);
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

async function terminatePoolPidAsync(pid, graceMs = 600) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  terminateProcessTree(pid);
  if (!isLocalPidAlive(pid)) return;
  const deadline = Date.now() + Math.max(50, graceMs);
  while (isLocalPidAlive(pid) && Date.now() < deadline) {
    await sleep(40);
  }
  if (isLocalPidAlive(pid)) {
    forceKillPid(pid);
    const killDeadline = Date.now() + 200;
    while (isLocalPidAlive(pid) && Date.now() < killDeadline) {
      await sleep(25);
    }
  }
}

function stopPoolServer(entry, path, child) {
  const pid = child?.pid || entry?.pid;
  if (child) terminateProcessTree(child);
  else if (pid) terminateProcessTree(pid);
  if (path && readPoolRecord(path)?.pid === entry?.pid) removePoolRecord(path);
}

const OPENCODE_POOL_WATCHDOG_SCRIPT = `
const { readdirSync, readFileSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const poolDir = process.argv[1];
const defaultIdleMs = Math.max(1000, Number(process.argv[2]) || 300000);
const checkMs = Math.min(Math.max(250, Number(process.argv[3]) || 15000), 15000);
const watchdogFile = join(poolDir, '.watchdog.json');
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}
function killTree(pid, sig) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync(join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 4000 });
    } catch {}
    return;
  }
  try { process.kill(-pid, sig); } catch {}
  try { process.kill(pid, sig); } catch {}
}
function exitClean() {
  try {
    const rec = JSON.parse(readFileSync(watchdogFile, 'utf8'));
    if (rec && rec.pid === process.pid) unlinkSync(watchdogFile);
  } catch {}
  process.exit(0);
}
const pendingKills = new Set();
function sweep() {
  let names;
  try { names = readdirSync(poolDir); } catch {
    if (pendingKills.size === 0) exitClean();
    return;
  }
  let live = 0;
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith('.json') || name === '.watchdog.json') continue;
    const file = join(poolDir, name);
    let entry;
    try { entry = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!entry || !entry.pid || !alive(entry.pid)) {
      try { unlinkSync(file); } catch {}
      continue;
    }
    if (pendingKills.has(entry.pid)) continue;
    const leases = Array.isArray(entry.lease_pids) ? entry.lease_pids.filter((p) => alive(Number(p))) : [];
    const ttl = Math.max(1000, Number(entry.idle_ttl_ms) || defaultIdleMs);
    if (leases.length === 0 && now - Number(entry.last_used_at || 0) >= ttl) {
      const targetPid = entry.pid;
      pendingKills.add(targetPid);
      killTree(targetPid, 'SIGTERM');
      setTimeout(() => {
        if (alive(targetPid)) killTree(targetPid, 'SIGKILL');
        try {
          const cur = JSON.parse(readFileSync(file, 'utf8'));
          if (cur && cur.pid === targetPid) unlinkSync(file);
        } catch {}
        pendingKills.delete(targetPid);
        if (pendingKills.size === 0) sweep();
      }, 500);
      continue;
    }
    live += 1;
  }
  if (live === 0 && pendingKills.size === 0) exitClean();
}
setInterval(sweep, checkMs);
`;

function ensurePoolWatchdog(env) {
  if (String(env?.GEMPT_OPENCODE_POOL_WATCHDOG || '1').trim() === '0') return;
  const directory = openCodePoolDir(env);
  const wdFile = poolWatchdogPath(env);
  const existing = readPoolRecord(wdFile);
  if (existing?.pid && isLocalPidAlive(existing.pid)) return;
  const idleMs = poolIdleMs(env);
  const checkMs = Math.min(Math.max(250, Math.floor(idleMs / 2)), 15_000);
  try {
    mkdirSync(directory, { recursive: true });
    const nodeBin = resolveNodeExecutable({ env });
    const wd = spawn(nodeBin, ['-e', OPENCODE_POOL_WATCHDOG_SCRIPT, directory, String(idleMs), String(checkMs)], {
      cwd: directory,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });
    if (wd.pid) {
      writePoolRecord(wdFile, { pid: wd.pid, started_at: Date.now(), idle_ttl_ms: idleMs });
    }
    wd.unref();
  } catch { /* Best effort watchdog; reaper.mjs still reaps expired servers. */ }
}

async function detectOpenCodeApiVersion(baseUrl, headers, signal) {
  // Check OpenCode v2 first via /openapi.json or /api/session (must be JSON, never HTML SPA fallback).
  for (const path of ['/api/session', '/openapi.json']) {
    try {
      const response = await fetch(baseUrl + path, { headers, signal });
      const ct = String(response.headers.get('content-type') || '');
      if (response.ok && ct.includes('json')) {
        const body = await response.json().catch(() => null);
        if (path === '/openapi.json' && body?.openapi && /opencode/i.test(String(body?.info?.title || ''))) return 'v2';
        if (path === '/api/session' && body && Array.isArray(body.data)) return 'v2';
      } else {
        await response.body?.cancel();
      }
    } catch { /* try next */ }
  }
  // Check OpenCode v1 endpoints (must be JSON, never HTML SPA fallback).
  for (const path of ['/global/health', '/health', '/session']) {
    try {
      const response = await fetch(baseUrl + path, { headers, signal });
      const ct = String(response.headers.get('content-type') || '');
      if (response.ok && (ct.includes('json') || !ct.includes('html'))) {
        if (path === '/global/health') {
          const body = await response.json().catch(() => null);
          if (body?.healthy === true) return 'v1';
        } else {
          await response.body?.cancel();
          return 'v1';
        }
      } else {
        await response.body?.cancel();
      }
    } catch { /* try next */ }
  }
  return null;
}

async function healthyOpenCode(baseUrl, headers, signal, expectedVersion = null) {
  if (expectedVersion === 'v2') {
    try {
      const response = await fetch(baseUrl + '/api/session', { headers, signal });
      const ct = String(response.headers.get('content-type') || '');
      await response.body?.cancel();
      return response.ok && ct.includes('json');
    } catch { return false; }
  }
  if (expectedVersion === 'v1') {
    try {
      const response = await fetch(baseUrl + '/global/health', { headers, signal });
      const ct = String(response.headers.get('content-type') || '');
      if (!response.ok || !ct.includes('json')) { await response.body?.cancel(); return false; }
      const body = await response.json();
      return body?.healthy === true;
    } catch { return false; }
  }
  return Boolean(await detectOpenCodeApiVersion(baseUrl, headers, signal));
}

const livePoolChildren = new Map();

function poolEnvSignature(env = {}) {
  const relevant = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (
      key === 'HOME'
      || key === 'USERPROFILE'
      || key.startsWith('XDG_')
      || key.startsWith('OPENCODE_')
      || key.startsWith('MOCK_')
      || /^(?:HTTP|HTTPS|NO)_PROXY$/i.test(key)
    ) {
      relevant[key] = String(value);
    }
  }
  return Object.keys(relevant).sort().map((key) => [key, relevant[key]]);
}

async function acquireOpenCodeServer({ cliPath, cwd, childEnv, configContent }) {
  void reapOpenCodePool(childEnv).catch(() => {});
  const fingerprint = createHash('sha256').update(JSON.stringify({
    binary: resolve(cliPath),
    cwd: resolve(cwd),
    config: JSON.parse(configContent),
    env: poolEnvSignature(childEnv),
  })).digest('hex');
  const path = poolPath(fingerprint, childEnv);
  const reuse = async () => {
    const entry = readPoolRecord(path);
    if (!entry || entry.fingerprint !== fingerprint || !entry.base_url || !entry.pid) return null;
    if (!isLocalPidAlive(entry.pid)) { removePoolRecord(path); return null; }
    const headers = entry.password ? { authorization: 'Basic ' + Buffer.from('opencode:' + entry.password).toString('base64') } : {};
    const apiVersion = entry.api_version || await detectOpenCodeApiVersion(entry.base_url, headers, AbortSignal.timeout(1000));
    if (!apiVersion || !await healthyOpenCode(entry.base_url, headers, AbortSignal.timeout(1000), apiVersion)) {
      stopPoolServer(entry, path);
      return null;
    }
    const acquired = { ...entry, api_version: apiVersion, fingerprint, headers, child: livePoolChildren.get(entry.pid) || null };
    const idleMs = poolIdleMs(childEnv);
    acquired.last_used_at = Date.now();
    const leases = [...new Set([...activeLeasePids(entry), process.pid])];
    writePoolRecord(path, { ...entry, api_version: apiVersion, last_used_at: acquired.last_used_at, idle_ttl_ms: idleMs, lease_pids: leases, version: 3 });
    ensurePoolWatchdog(childEnv);
    return acquired;
  };
  const reused = await reuse();
  if (reused) {
    return {
      ...reused,
      reused: true,
      invalidate() {
        const current = readPoolRecord(path);
        if (current?.pid === reused.pid) removePoolRecord(path);
      },
      release() {
        const current = readPoolRecord(path);
        if (current?.pid === reused.pid) {
          writePoolRecord(path, { ...current, last_used_at: Date.now(), lease_pids: activeLeasePids(current, process.pid) });
        }
      },
    };
  }

  const port = await pickFreePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const password = String(childEnv.OPENCODE_SERVER_PASSWORD || '').trim() || randomBytes(18).toString('base64url');
  const serveEnv = { ...childEnv, OPENCODE_SERVER_PASSWORD: password };
  const invocation = resolveExecutableInvocation(cliPath, { env: serveEnv });
  const serveArgs = ['serve', '--hostname', '127.0.0.1', '--port', String(port)];
  if (String(childEnv.GEMPT_OPENCODE_LOAD_PLUGINS || '0').trim() !== '1'
      && cliSupportsFlag(cliPath, /--pure\b/, ['serve'], { cwd, env: childEnv })) {
    serveArgs.push('--pure');
  }
  const child = spawn(invocation.command, invocation.buildArgs(serveArgs), {
    cwd, env: serveEnv, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'ignore'], ...invocation.options,
  });
  const idleMs = poolIdleMs(childEnv);
  const entry = {
    fingerprint,
    pid: child.pid,
    owner_pid: process.pid,
    base_url: baseUrl,
    password,
    api_version: null,
    last_used_at: Date.now(),
    idle_ttl_ms: idleMs,
    lease_pids: [process.pid],
    version: 3,
  };
  livePoolChildren.set(child.pid, child);
  child.once('exit', () => {
    livePoolChildren.delete(child.pid);
    const current = readPoolRecord(path);
    if (current?.pid === child.pid) removePoolRecord(path);
  });
  writePoolRecord(path, entry);
  const headers = { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
  const startupMs = Number(childEnv.GEMPT_OPENCODE_STARTUP_MS) || 12000;
  const apiVersion = await waitForOpenCodeServer(baseUrl, child, startupMs, headers);
  if (!apiVersion) {
    livePoolChildren.delete(child.pid);
    stopPoolServer(entry, path, child);
    return null;
  }
  child.unref();
  entry.api_version = apiVersion;
  writePoolRecord(path, entry);
  ensurePoolWatchdog(childEnv);
  const acquired = { ...entry, fingerprint, headers, child };
  return {
    ...acquired,
    reused: false,
    invalidate() {
      const current = readPoolRecord(path);
      if (current?.pid === acquired.pid) removePoolRecord(path);
    },
    release() {
      const current = readPoolRecord(path);
      if (current?.pid === acquired.pid) {
        writePoolRecord(path, { ...current, last_used_at: Date.now(), lease_pids: activeLeasePids(current, process.pid) });
      }
    },
  };
}

export async function reapOpenCodePool(env = process.env, { nowMs = Date.now(), force = false } = /** @type {Record<string, any>} */ ({})) {
  const result = { scanned: 0, reaped: 0, removed_stale: 0 };
  const directory = openCodePoolDir(env);
  let names;
  try { names = readdirSync(directory); } catch { return result; }
  const defaultIdleMs = poolIdleMs(env);
  let remainingLive = 0;
  for (const name of names) {
    if (!name.endsWith('.json') || name === '.watchdog.json') continue;
    result.scanned += 1;
    const path = join(directory, name);
    const entry = readPoolRecord(path);
    if (!entry?.pid) {
      removePoolRecord(path);
      result.removed_stale += 1;
      continue;
    }
    if (!isLocalPidAlive(entry.pid)) {
      removePoolRecord(path);
      result.removed_stale += 1;
      continue;
    }
    const leases = activeLeasePids(entry);
    const ttlMs = Math.max(1000, Number(entry.idle_ttl_ms) || defaultIdleMs);
    const idleMs = nowMs - Number(entry.last_used_at || 0);
    if (force || (leases.length === 0 && idleMs >= ttlMs)) {
      await terminatePoolPidAsync(entry.pid);
      if (readPoolRecord(path)?.pid === entry.pid) removePoolRecord(path);
      result.reaped += 1;
    } else {
      remainingLive += 1;
    }
  }
  if (remainingLive === 0) {
    const wdFile = poolWatchdogPath(env);
    const wd = readPoolRecord(wdFile);
    if (wd?.pid && isLocalPidAlive(wd.pid)) await terminatePoolPidAsync(wd.pid, 300);
    removePoolRecord(wdFile);
  }
  return result;
}

const reaperTimers = new Set();
function schedulePoolReaper(env) {
  if (reaperTimers.size) return;
  const timer = setInterval(() => { void reapOpenCodePool(env).catch(() => {}); }, Math.max(1000, Number(env.GEMPT_OPENCODE_POOL_REAPER_MS) || 30000));
  timer.unref();
  reaperTimers.add(timer);
  if (reaperTimers.size === 1) process.once('exit', () => { for (const entry of reaperTimers) clearInterval(entry); });
}

export async function closeOpenCodePool({ all = false, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const directory = openCodePoolDir(env);
  const killedPids = new Set();
  let names = [];
  try { names = await (await import('node:fs/promises')).readdir(directory); } catch {}
  let remainingLive = 0;
  for (const name of names) {
    if (!name.endsWith('.json') || name === '.watchdog.json') continue;
    const path = join(directory, name);
    const entry = readPoolRecord(path);
    if (!entry?.pid) { removePoolRecord(path); continue; }
    if (!all && entry.owner_pid !== process.pid) {
      if (isLocalPidAlive(entry.pid)) remainingLive += 1;
      continue;
    }
    killedPids.add(entry.pid);
    await terminatePoolPidAsync(entry.pid);
    if (readPoolRecord(path)?.pid === entry.pid) removePoolRecord(path);
  }
  if (all) {
    for (const [pid] of [...livePoolChildren.entries()]) {
      if (killedPids.has(pid)) continue;
      await terminatePoolPidAsync(pid);
      livePoolChildren.delete(pid);
    }
  }
  if (all || remainingLive === 0) {
    const wdFile = poolWatchdogPath(env);
    const wd = readPoolRecord(wdFile);
    if (wd?.pid && isLocalPidAlive(wd.pid)) await terminatePoolPidAsync(wd.pid, 300);
    removePoolRecord(wdFile);
  }
}

export async function openCodePoolDiagnostics(env = process.env) {
  const directory = openCodePoolDir(env);
  let entries = [];
  try {
    entries = readdirSync(directory)
      .filter((name) => name.endsWith('.json') && name !== '.watchdog.json')
      .map((name) => readPoolRecord(join(directory, name)))
      .filter(Boolean);
  } catch {}
  return entries;
}

export function inspectMessageOptions(networkAccess) {
  const permissions = permissionsForTurn('read-only', networkAccess);
  return { agent: 'plan', tools: Object.fromEntries(Object.entries(permissions).map(([name, action]) => [name, action === 'allow'])) };
}

export function buildOpenCodeConfigContent({ gatewayUrl, apiKey, model, swarmId, swarmAgent, sessionsDir, configPath, env, sandbox, networkAccess }) {
  const cleanGateway = String(gatewayUrl || '').replace(/\/+$/, '');
  const config = {};
  config.permission = permissionsForTurn(sandbox, networkAccess);
  if (cleanGateway) {
    const modelId = model || 'codex/gpt-6.2-sol';
    config.provider = {
      magpie: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Magpie',
        options: {
          baseURL: `${cleanGateway}/v1`,
          apiKey: apiKey || 'gempt-local',
        },
        models: {
          [modelId]: { name: modelId },
        },
      },
    };
    config.model = `magpie/${modelId}`;
  }
  const boardMcp = getBoardMcpSpec({ swarmId, swarmAgent, sessionsDir, configPath, env });
  if (boardMcp) {
    config.mcp = { gempt_board: boardMcp };
  }
  return JSON.stringify(config);
}

function extractPartsText(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && (p.type === 'text' || (!p.type && typeof p.text === 'string')))
    .map((p) => String(p.text || ''))
    .join('\n')
    .trim();
}

async function waitForOpenCodeServer(baseUrl, child, startupMs = 12000, headers = {}) {
  const deadline = Date.now() + startupMs;
  let exited = false;
  const onExit = () => { exited = true; };
  child.once('exit', onExit);
  child.once('error', onExit);
  try {
    while (!exited && Date.now() < deadline) {
      const version = await detectOpenCodeApiVersion(baseUrl, headers, AbortSignal.timeout(800));
      if (version && !exited) return version;
      await sleep(80);
    }
    return null;
  } finally {
    child.off('exit', onExit);
    child.off('error', onExit);
  }
}

async function consumeOpenCodeSse({ baseUrl, sessionId, journal, signal, onIdle, onError, headers = {}, onPermission, sandbox, networkAccess = false, apiVersion = 'v1' }) {
  const endpoints = apiVersion === 'v2' ? ['/api/event', '/event'] : ['/event', '/global/event'];
  let res = null;
  for (const ep of endpoints) {
    try {
      const candidate = await requestOpenCode(`${baseUrl}${ep}`, {
        headers: { ...headers, Accept: 'text/event-stream' },
        signal,
      });
      if (candidate.ok && candidate.body) {
        res = candidate;
        break;
      }
      await candidate.body?.cancel();
    } catch { /* try next endpoint */ }
  }
  if (!res?.body) return;

  const decoder = new TextDecoder();
  let buffer = '';
  let msgSeq = 0;

  const handlePayload = (raw) => {
    let ev;
    try { ev = JSON.parse(raw); } catch { return; }
    const payload = ev?.payload && typeof ev.payload === 'object' ? ev.payload : ev;
    const type = String(payload?.type || '');
    const props = (payload?.properties && typeof payload.properties === 'object')
      ? payload.properties
      : (payload?.data && typeof payload.data === 'object' ? payload.data : payload);
    const evSid = props?.sessionID || props?.sessionId || props?.part?.sessionID || props?.info?.sessionID;
    if (sessionId && evSid && evSid !== sessionId) return;

    // OpenCode v2.x SSE events
    if (type === 'session.text.delta') {
      const itemId = `${props.assistantMessageID || 'oc2-msg'}:${props.ordinal ?? 0}`;
      if (typeof props.delta === 'string' && props.delta) journal.appendDelta(itemId, props.delta);
      return;
    }
    if (type === 'session.text.ended') {
      const itemId = `${props.assistantMessageID || 'oc2-msg'}:${props.ordinal ?? 0}`;
      if (typeof props.text === 'string' && props.text) journal.completeMessage(itemId, props.text);
      return;
    }
    if (type === 'session.reasoning.delta' || type === 'session.reasoning.ended') {
      const itemId = `reason-${props.assistantMessageID || ++msgSeq}:${props.ordinal ?? 0}`;
      const text = props.text || props.delta || '';
      if (text) journal.recordReasoning(itemId, text);
      return;
    }
    if (type === 'session.tool.started' || type === 'session.tool.updated' || type === 'session.tool.completed' || type === 'session.tool.failed') {
      const toolId = String(props.callID || props.toolCallID || props.id || `oc2-tool-${++msgSeq}`);
      const name = String(props.tool || props.name || '');
      const input = props.input && typeof props.input === 'object' ? props.input : {};
      if (/bash|shell|command/i.test(name)) {
        journal.recordCommand(
          toolId,
          String(input.command || props.title || ''),
          type === 'session.tool.completed' ? 0 : (type === 'session.tool.failed' ? 1 : null),
          extractTextOutput(props.output ?? props.error ?? ''),
        );
      } else if (/edit|write|patch/i.test(name)) {
        const file = input.filePath || input.file_path || input.path;
        if (file) journal.recordFiles(toolId, [file]);
      }
      return;
    }
    if (type === 'session.usage.updated' && props?.tokens) {
      journal.recordUsage(props.tokens, props.assistantMessageID || 'oc2-usage');
      return;
    }
    if (type === 'session.execution.succeeded') {
      onIdle?.();
      return;
    }
    if (type === 'session.execution.interrupted' || type === 'session.execution.cancelled') {
      onError?.(new TurnInterrupted(String(props?.reason || props?.message || 'OpenCode turn interrupted.')));
      return;
    }
    if (type === 'session.execution.failed' || type === 'session.execution.error') {
      const detail = String(props?.error?.data?.message || props?.error?.message || props?.message || props?.error?.name || 'OpenCode session failed.');
      onError?.(props?.error?.name === 'MessageAbortedError' ? new TurnInterrupted(detail) : new Error(detail));
      return;
    }
    if (type === 'form.created') {
      const form = props?.form && typeof props.form === 'object' ? props.form : props;
      const formId = form?.id || props?.formID;
      if (formId) {
        journal.recordReasoning('form-' + formId, 'Interactive form rejected (headless)');
        void Promise.resolve(onPermission?.({ id: formId, sessionID: evSid || sessionId }, { reply: 'reject', reason: 'interactive forms are disabled in headless mode', form: true })).catch((error) => onError?.(error));
      }
      return;
    }

    if (type === 'message.part.updated' && props?.part) {
      const part = props.part;
      const partId = String(part.id || `oc-part-${++msgSeq}`);
      if (part.type === 'text') {
        if (typeof props.delta === 'string' && props.delta) {
          journal.appendDelta(partId, props.delta);
        } else if (typeof part.text === 'string' && part.text) {
          journal.completeMessage(partId, part.text);
        }
      } else if (part.type === 'reasoning' && typeof part.text === 'string') {
        journal.recordReasoning(partId, part.text);
      } else if (part.type === 'tool') {
        const name = String(part.tool || '');
        const state = part.state || {};
        if (/bash|shell|command/i.test(name)) {
          journal.recordCommand(
            partId,
            String(state.input?.command || state.title || ''),
            state.status === 'completed' ? 0 : (state.status === 'error' ? 1 : null),
            extractTextOutput(state.output ?? ''),
          );
        } else if (/edit|write|patch/i.test(name)) {
          const file = state.input?.filePath || state.input?.path;
          if (file) journal.recordFiles(partId, [file]);
        }
      }
    } else if (type === 'message.updated' && props?.info) {
      if (props.info.tokens) journal.recordUsage(props.info.tokens, props.info.id);
    } else if (type === 'session.idle' || (type === 'session.status' && props?.status?.type === 'idle')) {
      onIdle?.();
    } else if (type === 'permission.asked' || type === 'permission.v2.asked') {
      const request = props?.request && typeof props.request === 'object' ? props.request : props;
      if (request?.id) {
        const decision = decideOpenCodePermission(request, sandbox, networkAccess);
        journal.recordReasoning('permission-' + request.id, 'Permission ' + decision.reply + ': ' + permissionDescription(request) + ' (' + decision.reason + ')');
        void Promise.resolve(onPermission?.(request, decision)).catch((error) => onError?.(error));
      }
    } else if (type === 'permission.replied' || type === 'permission.v2.replied') {
      if (props?.requestID || props?.permissionID) journal.recordReasoning('permission-replied', 'Permission ' + (props.requestID || props.permissionID) + ': ' + (props.reply || props.decision || 'replied'));
    } else if (type === 'question.asked' || type === 'question.v2.asked') {
      const request = props?.request && typeof props.request === 'object' ? props.request : props;
      if (request?.id) {
        const questions = Array.isArray(request.questions) ? request.questions.map((q) => q.question).filter(Boolean).join('; ') : 'assistant question';
        journal.recordReasoning('question-' + request.id, 'Question rejected (headless): ' + questions);
        void Promise.resolve(onPermission?.(request, { reply: 'reject', reason: 'interactive questions are disabled in headless mode', question: true })).catch((error) => onError?.(error));
      }
    } else if (type === 'session.error') {
      const detail = String(props?.error?.data?.message || props?.error?.message || props?.error?.name || 'OpenCode session error.');
      onError?.(props?.error?.name === 'MessageAbortedError' ? new TurnInterrupted(detail) : new Error(detail));
    }
  };

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        if (data) handlePayload(data);
      }
    }
  }
}

async function runViaServe({ cliPath, ctx, journal, childEnv, configContent }) {
  const externalUrl = String(ctx.env?.OPENCODE_SERVER_URL || '').trim().replace(/\/+$/, '');
  let baseUrl = externalUrl;
  let serverChild = null;
  let pooledServer = null;
  const password = String(childEnv.OPENCODE_SERVER_PASSWORD || '').trim();
  const headers = password ? { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') } : {};

  let apiVersion = 'v1';
  if (baseUrl) {
    apiVersion = (await detectOpenCodeApiVersion(baseUrl, headers, AbortSignal.timeout(2000))) || 'v1';
  }
  if (!baseUrl) {
    if (poolEnabled(childEnv)) {
      pooledServer = await acquireOpenCodeServer({ cliPath, cwd: ctx.cwd, childEnv, configContent });
      if (pooledServer) {
        baseUrl = pooledServer.base_url;
        apiVersion = pooledServer.api_version || 'v1';
        Object.assign(headers, pooledServer.headers);
      }
    }
    if (!baseUrl) {
      const port = await pickFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      const localPassword = password || randomBytes(18).toString('base64url');
      const serveEnv = { ...childEnv, OPENCODE_SERVER_PASSWORD: localPassword };
      headers.authorization = 'Basic ' + Buffer.from('opencode:' + localPassword).toString('base64');
      const invocation = resolveExecutableInvocation(cliPath, { env: serveEnv });
      const args = ['serve', '--hostname', '127.0.0.1', '--port', String(port)];
      if (String(childEnv.GEMPT_OPENCODE_LOAD_PLUGINS || '0').trim() !== '1'
          && cliSupportsFlag(cliPath, /--pure\b/, ['serve'], { cwd: ctx.cwd, env: childEnv })) {
        args.push('--pure');
      }
      serverChild = spawn(invocation.command, invocation.buildArgs(args), {
        cwd: ctx.cwd,
        env: serveEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
        ...invocation.options,
      });
      serverChild.stderr?.resume();
      journal.setRunnerPid(serverChild.pid);
      const detected = await waitForOpenCodeServer(baseUrl, serverChild, Number(childEnv.GEMPT_OPENCODE_STARTUP_MS) || 12000, headers);
      if (!detected) {
        terminateProcessTree(serverChild);
        return { fallback: true };
      }
      apiVersion = detected;
    }
  }
  const apiPrefix = apiVersion === 'v2' ? '/api' : '';


  const abortController = new AbortController();
  let activeSessionId = '';
  journal.setGuardHandler?.((err) => {
    if (activeSessionId && baseUrl) {
      const abortUrl = apiVersion === 'v2'
        ? `${baseUrl}/api/session/${encodeURIComponent(activeSessionId)}/interrupt`
        : `${baseUrl}/session/${encodeURIComponent(activeSessionId)}/abort`;
      void requestOpenCode(abortUrl, { method: 'POST', headers, signal: AbortSignal.timeout(2000) })
        .then((res) => res?.body?.cancel?.())
        .catch(() => {});
    }
    abortController.abort(err);
  });
  const timeoutTimer = scheduleTimeout(() => {
    abortController.abort(new Error(`OpenCode turn timed out after ${ctx.timeoutSec}s.`));
  }, ctx.timeoutSec);
  const onServerExit = (code, signal) => {
    pooledServer?.invalidate?.();
    abortController.abort(
      new Error(`OpenCode serve exited unexpectedly (${(signal || code) ?? 'unknown'}).`),
    );
  };
  const watchedChild = serverChild || pooledServer?.child || null;
  let pooledPidWatch = null;
  if (watchedChild) {
    watchedChild.once('exit', onServerExit);
    if (watchedChild.exitCode !== null || watchedChild.signalCode !== null) {
      onServerExit(watchedChild.exitCode, watchedChild.signalCode);
    }
  } else if (pooledServer?.pid) {
    pooledPidWatch = setInterval(() => {
      if (!isLocalPidAlive(pooledServer.pid)) {
        clearInterval(pooledPidWatch);
        pooledPidWatch = null;
        onServerExit(null, 'exited');
      }
    }, 250);
    pooledPidWatch.unref();
  }

  let messageInFlight = false;
  try {
    const inspect = ctx.sandbox === 'read-only';
    const agent = inspect ? { agent: 'plan' } : {};
    const meta = journal.setRuntimeMeta({
      transport: 'serve', serverPoolReused: Boolean(pooledServer?.reused), serverPoolPid: pooledServer?.pid || null, appliedEffort: ctx.effort || null,
      appliedReadOnly: inspect ? 'permission_deny' : null, forkMode: journal.record.fork_mode ?? null,
      runtimeCapabilities: { ...opencodeRunner.capabilities },
    });
    let ocSessionId = ctx.nativeFork?.id ? '' : ctx.runnerSessionId || '';
    let prompt = ctx.prompt;
    if (ctx.nativeFork?.id) {
      const parent = ctx.nativeFork.id;
      const childId = await requestOpenCode(`${baseUrl}${apiPrefix}/session/${encodeURIComponent(parent)}/fork`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}',
        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(5000)]),
      }).then(async (res) => {
        if (res.ok) {
          const parsed = await res.json();
          return parsed?.data?.id || parsed?.id;
        }
        await res.body?.cancel();
      }).catch(() => null);
      abortController.signal.throwIfAborted();
      if (isRunInterruptRequested(journal.directory)) throw new TurnInterrupted('OpenCode turn interrupted.');
      if (typeof childId === 'string' && childId.trim() && childId.trim() !== parent) {
        ocSessionId = childId.trim();
        prompt = ctx.nativeFork.prompt ?? prompt;
      }
      meta.forkMode = ocSessionId ? 'native' : 'summary_fallback';
      journal.setRuntimeMeta(meta);
      await ctx.onForkMode?.(meta.forkMode);
    } else if (ocSessionId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const check = await requestOpenCode(`${baseUrl}${apiPrefix}/session/${encodeURIComponent(ocSessionId)}`, {
          headers,
          signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(2000)]),
        }).catch(() => null);
        await check?.body?.cancel();
        if (check?.ok) break;
        if (check?.status === 404) {
          ocSessionId = '';
          prompt = ctx.onSessionMissing?.() ?? prompt;
          break;
        }
        abortController.signal.throwIfAborted();
        if (attempt === 2 || (check && check.status < 500 && ![408, 429].includes(check.status))) {
          throw new Error(`OpenCode session lookup failed (${check?.status ?? 'network error'}); preserving session ${ocSessionId}.`);
        }
        await sleep(100 * (attempt + 1));
      }
    }
    if (!ocSessionId) {
      const turnPerms = permissionsForTurn(ctx.sandbox, ctx.networkAccess);
      const createBody = apiVersion === 'v2'
        ? {
          title: ctx.sessionId || 'gempt-opencode',
          ...agent,
          ...(ctx.model ? { model: { providerID: 'magpie', id: ctx.model, ...(ctx.effort ? { variant: ctx.effort } : {}) } } : {}),
          permissions: v2PermissionRules(turnPerms),
        }
        : {
          title: ctx.sessionId || 'gempt-opencode',
          ...agent,
          permission: permissionRules(turnPerms),
        };
      const createRes = await requestOpenCode(`${baseUrl}${apiPrefix}/session`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(createBody),
        signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(5000)]),
      });
      if (!createRes.ok) {
        const body = await createRes.text().catch(() => '');
        throw new Error(`OpenCode POST ${apiPrefix}/session failed (${createRes.status}): ${body}`);
      }
      const created = await createRes.json();
      const id = created?.data?.id || created?.id || created?.session?.id;
      ocSessionId = typeof id === 'string' ? id.trim() : '';
      if (!ocSessionId || ocSessionId === ctx.nativeFork?.id) throw new Error('OpenCode /session did not return a fresh session id.');
    }

    journal.record.server_url = baseUrl;
    activeSessionId = ocSessionId;
    // OpenCode sorts native IDs by a six-byte timestamp/sequence prefix.
    const prefix = BigInt.asUintN(48, BigInt(Date.now()) << 12n).toString(16).padStart(12, '0');
    const messageId = 'msg_' + prefix + randomBytes(7).toString('hex');
    journal.setIdentity(ocSessionId, undefined, {
      server_url: baseUrl,
      api_version: apiVersion,
      session_id: ocSessionId,
      message_id: messageId,
      message_started_at: Date.now(),
      ...(pooledServer ? { pooled_server: true, server_pool_pid: pooledServer.pid } : {}),
      ...(headers.authorization ? { auth_header: headers.authorization } : {}),
      ...(ctx.networkAccess && { network_access: true }),
    });

    let resolveIdle;
    let rejectStream;
    let settled = false;
    const idlePromise = new Promise((resIdle, rejIdle) => {
      resolveIdle = () => { if (!settled) { settled = true; resIdle(undefined); } };
      rejectStream = (err) => { if (!settled) { settled = true; rejIdle(err); } };
    });
    idlePromise.catch(() => {});

    const onAbort = () => rejectStream(abortController.signal.reason instanceof Error
      ? abortController.signal.reason
      : new Error('OpenCode turn aborted.'));
    if (abortController.signal.aborted) onAbort();
    else abortController.signal.addEventListener('abort', onAbort, { once: true });

    const streamClosed = consumeOpenCodeSse({
      baseUrl,
      sessionId: ocSessionId,
      journal,
      signal: abortController.signal,
      headers,
      sandbox: ctx.sandbox,
      networkAccess: Boolean(ctx.networkAccess),
      apiVersion,
      onIdle: resolveIdle,
      onError: rejectStream,
      onPermission: async (request, decision) => {
        const requestId = encodeURIComponent(request.id);
        const sidEnc = encodeURIComponent(request.sessionID || ocSessionId);
        const endpoints = decision.form
          ? [
            ['DELETE', `/api/session/${sidEnc}/form/${requestId}`, undefined],
          ]
          : decision.question
            ? [
              ['POST', '/question/' + requestId + '/reject', {}],
              ['POST', '/permission/' + requestId, { reply: 'reject', message: decision.reason }],
            ]
            : apiVersion === 'v2'
              ? [
                ['POST', `/api/session/${sidEnc}/permission/${requestId}/reply`, { decision: decision.reply, ...(decision.reply === 'reject' ? { message: decision.reason } : {}) }],
              ]
              : [
                ['POST', '/permission/' + requestId, { reply: decision.reply, ...(decision.reply === 'reject' ? { message: decision.reason } : {}) }],
                ['POST', '/session/' + sidEnc + '/permissions/' + requestId, { response: decision.reply }],
              ];
        let lastError;
        for (const [method, endpoint, payload] of endpoints) {
          try {
            const response = await requestOpenCode(baseUrl + endpoint, {
              method, headers: { ...headers, ...(payload !== undefined ? { 'content-type': 'application/json' } : {}) },
              ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
              signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(5000)]),
            });
            await response.body?.cancel();
            if (response.ok) return;
            lastError = new Error('OpenCode permission reply failed (' + response.status + ').');
            if (response.status < 500 && response.status !== 404) break;
          } catch (error) { lastError = error; }
        }
        throw lastError || new Error('OpenCode permission reply failed.');
      },
    }).then(
      () => new Error('OpenCode SSE stream closed before session idle.'),
      (cause) => new Error('OpenCode SSE stream disconnected before session idle.', { cause }),
    );

    try {
      const promptEndpoint = apiVersion === 'v2'
        ? `${baseUrl}/api/session/${encodeURIComponent(ocSessionId)}/prompt`
        : `${baseUrl}/session/${encodeURIComponent(ocSessionId)}/message`;
      const messagePayload = apiVersion === 'v2'
        ? {
          id: messageId,
          text: String(prompt || ''),
          delivery: 'steer',
        }
        : {
          messageID: messageId,
          ...(inspect ? inspectMessageOptions(ctx.networkAccess) : {}),
          ...(ctx.effort ? { variant: ctx.effort } : {}),
          parts: [{ type: 'text', text: String(prompt || '') }],
          ...(ctx.model ? { model: { providerID: 'magpie', modelID: ctx.model } } : {}),
        };
      messageInFlight = true;
      const msgRes = await requestOpenCode(promptEndpoint, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(messagePayload),
        signal: abortController.signal,
      });
      if (!msgRes.ok) {
        if (msgRes.status < 500) messageInFlight = false;
        const errBody = await msgRes.text().catch(() => '');
        throw new Error(`OpenCode POST ${promptEndpoint.replace(baseUrl, '')} failed (${msgRes.status}): ${errBody}`);
      }

      let responseText = '';
      const ct = String(msgRes.headers.get('content-type') || '');
      if (apiVersion === 'v1' && ct.includes('application/json')) {
        const data = await msgRes.json().catch(() => null);
        if (data?.info?.error) {
          messageInFlight = false;
          const { name, message, data: detail } = data.info.error;
          const reason = detail?.message || message || name || 'OpenCode session failed.';
          throw name === 'MessageAbortedError' ? new TurnInterrupted(reason) : new Error(reason);
        }
        if (data?.info?.tokens) journal.recordUsage(data.info.tokens, data.info.id);
        if (data?.usage) journal.recordUsage(data.usage);
        responseText = extractPartsText(data?.parts) || String(data?.text || '');
        if (responseText && !journal.getText()) {
          journal.completeMessage(data?.info?.id || 'oc-reply', responseText);
        }
      } else {
        await msgRes.body?.cancel();
      }

      // A complete HTTP reply can finish the turn even if SSE has already closed.
      const streamError = await Promise.race(responseText
        ? [idlePromise, streamClosed, sleep(50)]
        : [idlePromise, streamClosed]);
      abortController.signal.throwIfAborted();
      if (streamError && !responseText) throw streamError;
      messageInFlight = false;
      abortController.abort();
      await streamClosed;

      if (isRunInterruptRequested(journal.directory)) {
        throw new TurnInterrupted('OpenCode turn interrupted.');
      }

      if (apiVersion === 'v2' && !journal.getText()) {
        const listRes = await requestOpenCode(`${baseUrl}/api/session/${encodeURIComponent(ocSessionId)}/message`, {
          headers, signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (listRes?.ok) {
          const listData = await listRes.json().catch(() => null);
          const assistantMsg = (Array.isArray(listData?.data) ? listData.data : []).find((m) => m?.type === 'assistant');
          const fetched = extractPartsText(assistantMsg?.content);
          if (fetched) {
            responseText = fetched;
            journal.completeMessage(assistantMsg.id || 'oc2-reply', fetched);
          }
        } else {
          await listRes?.body?.cancel();
        }
      }

      const finalText = responseText || journal.getText();
      if (!finalText) {
        throw new Error('OpenCode finished without an assistant message.');
      }
      journal.finish('completed');
      return {
        fallback: false,
        result: {
          ...meta,
          threadId: journal.getThreadId(),
          runnerSessionId: ocSessionId,
          turnId: journal.getTurnId(),
          sandbox: ctx.sandbox,
          text: finalText,
          elapsedSec: journal.getElapsedSec(),
          commands: journal.getCommands(),
          usage: journal.getUsage(),
        },
      };
    } finally {
      abortController.signal.removeEventListener('abort', onAbort);
    }
  } catch (err) {
    const guardErr = journal.getGuardError?.();
    if (guardErr) {
      journal.finish('interrupted', guardErr.message);
      throw guardErr;
    }
    if (err instanceof TurnInterrupted || isRunInterruptRequested(journal.directory)) {
      journal.finish('interrupted', 'OpenCode turn interrupted.');
      throw new TurnInterrupted('OpenCode turn interrupted.');
    }
    // A disconnected client cannot establish that an independently owned server stopped.
    if (externalUrl && messageInFlight) {
      throw Object.assign(err, { remoteTurnUnconfirmed: true });
    }
    if (abortController.signal.aborted && abortController.signal.reason instanceof Error) {
      journal.finish('failed', abortController.signal.reason.message);
      throw abortController.signal.reason;
    }
    journal.finish('failed', String(err?.message || err));
    throw err;
  } finally {
    journal.setGuardHandler?.(null);
    timeoutTimer?.();
    if (pooledPidWatch) clearInterval(pooledPidWatch);
    watchedChild?.off('exit', onServerExit);
    abortController.abort();
    if (serverChild) terminateProcessTree(serverChild);
    pooledServer?.release();
  }
}

async function runViaCliFallback({ cliPath, ctx, journal, childEnv }) {
  const invocation = resolveExecutableInvocation(cliPath, { env: ctx.env });
  const args = ['run', '--format', 'json'];
  const supports = (flag) => cliSupportsFlag(cliPath, flag, ['run'], { env: ctx.env, cwd: ctx.cwd });
  if (supports(/--standalone\b/)) args.push('--standalone');
  if (String(ctx.env?.GEMPT_OPENCODE_LOAD_PLUGINS || '0').trim() !== '1' && supports(/--pure\b/)) args.push('--pure');
  const canFork = supports(/--fork\b(?!-)/);
  const fork = canFork && ctx.nativeFork?.id ? ctx.nativeFork : null;
  const canSetEffort = supports(/--variant\b/);
  const appliedEffort = canSetEffort && ctx.effort || null;
  const meta = journal.setRuntimeMeta({
    transport: 'cli', appliedEffort, appliedReadOnly: ctx.sandbox === 'read-only' ? 'permission_deny' : null,
    forkMode: journal.record.fork_mode ?? null,
    runtimeCapabilities: { ...opencodeRunner.capabilities, persistent: false,
      steer: false, reconcile: false, effort: canSetEffort, fork: canFork },
  });
  if (ctx.sandbox === 'read-only' && supports(/--agent\b/)) args.push('--agent', 'plan');
  if (appliedEffort) args.push('--variant', appliedEffort);
  if (ctx.model) args.push('--model', `magpie/${ctx.model}`);
  if (fork) args.push('--session', fork.id, '--fork');
  else if (ctx.nativeFork?.id) {
    meta.forkMode = 'summary_fallback';
    journal.setRuntimeMeta(meta);
    await ctx.onForkMode?.(meta.forkMode);
  } else if (ctx.runnerSessionId) args.push('--session', String(ctx.runnerSessionId));

  const child = spawn(invocation.command, invocation.buildArgs(args), {
    cwd: ctx.cwd,
    env: childEnv,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...invocation.options,
  });
  journal.setRunnerPid(child.pid);
  journal.setGuardHandler?.(() => {
    terminateProcessTree(child);
  });

  let timedOut = false;
  let stderr = '';
  let structuredError = '';
  let msgSeq = 0;
  let started = false;
  let childSessionId;
  const timer = scheduleTimeout(() => {
    timedOut = true;
    terminateProcessTree(child);
  }, ctx.timeoutSec);

  child.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const rlClosed = new Promise((r) => rl.once('close', r));
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const ev = JSON.parse(trimmed);
      const sid = ev.sessionID || ev.session_id || ev.part?.sessionID;
      if (typeof sid === 'string' && sid.trim() && sid.trim() !== fork?.id) {
        childSessionId = sid.trim();
        journal.setIdentity(childSessionId);
      }
      if (ev.type === 'error') {
        const error = ev.error && typeof ev.error === 'object' ? ev.error : {};
        const detail = String(error.data?.message || error.message || ev.message || error.name || ev.data?.message || 'OpenCode structured error.');
        structuredError = [error.name, detail].filter(Boolean).filter((value, index, list) => list.indexOf(value) === index).join(': ');
        journal.appendDelta('oc-run-error', structuredError + '\n');
      }
      if (ev.type && !['error', 'system', 'init', 'session'].includes(ev.type)) started = true;
      if (ev.delta || ev.text) started = true;
      if (ev.type === 'text' && typeof ev.part?.text === 'string') {
        journal.completeMessage(ev.part.id || `oc-run-${++msgSeq}`, ev.part.text);
      } else if (ev.type === 'reasoning' && ev.part?.text) {
        journal.recordReasoning(ev.part.id || `oc-reason-${++msgSeq}`, ev.part.text);
      } else if (ev.type === 'step_finish' && ev.part?.tokens) {
        journal.recordUsage(ev.part.tokens, ev.part.id);
      } else if (typeof ev.text === 'string' && ev.text) {
        journal.completeMessage(`oc-run-${++msgSeq}`, ev.text);
      } else if (typeof ev.delta === 'string' && ev.delta) {
        journal.appendDelta('oc-run-stream', ev.delta);
      }
    } catch {
      started = true;
      journal.appendDelta('oc-run-raw', `${trimmed}\n`);
    }
  });

  child.stdin.on('error', () => {});
  child.stdin.end(String(fork?.prompt ?? ctx.prompt ?? ''));

  const exitResult = await new Promise((resolveExit, rejectExit) => {
    child.once('error', (err) => {
      rl.close();
      rejectExit(err);
    });
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  }).finally(() => {
    journal.setGuardHandler?.(null);
    timer?.();
  });
  await rlClosed;

  const guardErr = journal.getGuardError?.();
  if (guardErr) {
    journal.finish('interrupted', guardErr.message);
    throw guardErr;
  }
  if (isRunInterruptRequested(journal.directory)) {
    journal.finish('interrupted', 'OpenCode turn interrupted.');
    throw new TurnInterrupted('OpenCode turn interrupted.');
  }
  if (timedOut) {
    const msg = `OpenCode turn timed out after ${ctx.timeoutSec}s.`;
    journal.finish('failed', msg);
    throw new Error(msg);
  }
  if (fork && !started && exitResult.code !== null && (!childSessionId || exitResult.code !== 0)) {
    meta.forkMode = 'summary_fallback';
    journal.setRuntimeMeta(meta);
    await ctx.onForkMode?.(meta.forkMode);
    journal.dispose();
    return opencodeRunner.runTurn({ ...ctx, runnerSessionId: null, threadId: null, nativeFork: null,
      env: { ...(ctx.env ?? process.env), GEMPT_OPENCODE_FORCE_RUN: '1' } });
  }
  if (fork && !childSessionId) {
    const detail = 'OpenCode did not return a new forked session ID.';
    journal.finish('failed', detail);
    throw new Error(detail);
  }
  if (fork) {
    meta.forkMode = 'native';
    journal.setRuntimeMeta(meta);
    await ctx.onForkMode?.(meta.forkMode);
  }
  if (exitResult.code !== 0) {
    const detail = structuredError || stderr.trim() || `OpenCode exited with code ${exitResult.code ?? exitResult.signal}`;
    journal.finish('failed', detail);
    throw new Error(detail);
  }
  const finalText = journal.getText();
  if (!finalText) {
    journal.finish('failed', 'OpenCode finished without an assistant message.');
    throw new Error('OpenCode finished without an assistant message.');
  }
  journal.finish('completed');
  return {
    ...meta,
    threadId: journal.getThreadId(),
    runnerSessionId: journal.getRunnerSessionId(),
    turnId: journal.getTurnId(),
    sandbox: ctx.sandbox,
    text: finalText,
    elapsedSec: journal.getElapsedSec(),
    commands: journal.getCommands(),
    usage: journal.getUsage(),
  };
}

export const opencodeRunner = {
  id: 'opencode',
  label: 'OpenCode',
  binaryNames: ['opencode'],
  envVars: ['OPENCODE_CLI_PATH', 'OPENCODE_BIN'],
  installHint: 'npm install -g @opencode/cli',
  capabilities: Object.freeze({
    persistent: true,
    steer: true,
    askGemini: false,
    boardMcp: true,
    cuaMcp: false,
    osSandbox: false,
    resume: true,
    fork: true,
    interrupt: true,
    readOnly: 'permission_deny',
    effort: true,
    reconcile: true,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
    const configured = String(cfg?.execution?.cli_paths?.opencode || '').trim();
    const resolvedPath = findExecutable({
      configuredPath: configured,
      envVars: this.envVars,
      binaryNames: this.binaryNames,
      env,
      ...opts,
    });
    const autoDetectedPath = configured
      ? findExecutable({ envVars: this.envVars, binaryNames: this.binaryNames, env, ...opts })
      : resolvedPath;
    return {
      id: this.id,
      label: this.label,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      configured_path: configured,
      auto_detected_path: autoDetectedPath,
      binary_names: [...this.binaryNames],
      install_hint: this.installHint,
      capabilities: { ...this.capabilities },
    };
  },

  async runTurn(ctx) {
    const journal = createRunJournal({
      runFile: ctx.runFile,
      sessionId: ctx.sessionId,
      cli: this.id,
      model: ctx.model,
      sandbox: ctx.sandbox || 'workspace-write',
      timeoutSec: ctx.timeoutSec ?? null,
      threadId: ctx.nativeFork?.id ? null : ctx.runnerSessionId || ctx.threadId,
      onIdentity: ctx.onIdentity,
      limits: ctx.limits,
      maxFreshTokens: ctx.maxFreshTokens,
    });

    const configContent = buildOpenCodeConfigContent({
      sandbox: ctx.sandbox,
      networkAccess: ctx.networkAccess,
      gatewayUrl: ctx.gatewayUrl,
      apiKey: ctx.apiKey,
      model: ctx.model,
      swarmId: ctx.swarmId,
      swarmAgent: ctx.swarmAgent,
      sessionsDir: ctx.sessionsDir,
      configPath: ctx.configPath,
      env: ctx.env,
    });
    const childEnv = buildRunnerBaseEnv({
      env: ctx.env,
      gatewayUrl: ctx.gatewayUrl,
      apiKey: ctx.apiKey,
      swarmId: ctx.swarmId,
      swarmAgent: ctx.swarmAgent,
      sessionsDir: ctx.sessionsDir,
      configPath: ctx.configPath,
      extra: {
        OPENCODE_CONFIG_CONTENT: configContent,
      },
    });

    const preferRunOnly = String(ctx.env?.GEMPT_OPENCODE_FORCE_RUN || '').trim() === '1';
    if (!preferRunOnly) {
      schedulePoolReaper(childEnv);
      const served = await runViaServe({ cliPath: ctx.cliPath, ctx, journal, childEnv, configContent });
      if (!served.fallback) return served.result;
    }
    return runViaCliFallback({ cliPath: ctx.cliPath, ctx, journal, childEnv });
  },

  canReconcile(record) {
    return (record?.transport ?? 'serve') === 'serve' && Boolean(
      (record.server_url || record.runner_meta?.server_url) && (record.runner_session_id || record.runner_meta?.session_id));
  },

  async probeTurn(record, opts = /** @type {Record<string, any>} */ ({})) {
    if (!this.canReconcile(record)) return null;
    const baseUrl = record.server_url || record.runner_meta.server_url;
    const sessionId = record.runner_session_id || record.runner_meta.session_id;
    const turnId = record.turn_id || record.progress?.turn_id;
    const signal = AbortSignal.timeout(3000);
    const authHeaders = record.runner_meta?.auth_header ? { authorization: record.runner_meta.auth_header } : {};
    const get = (path) => (opts.fetch || fetch)(baseUrl.replace(/\/+$/, '') + path, { headers: authHeaders, signal });
    try {
      const statusResponse = await get('/session/status');
      if (!statusResponse.ok) {
        await statusResponse.body?.cancel();
        return { status: 'unknown' };
      }
      const status = (await statusResponse.json())?.[sessionId];
      const type = status?.type || status;
      const busy = ['busy', 'running', 'retry'].includes(type);
      // OpenCode omits idle sessions from its status map. Only the last message can settle this turn.
      const messages = await get(`/session/${encodeURIComponent(sessionId)}/message`);
      if (!messages.ok) {
        await messages.body?.cancel();
        return { status: 'unknown' };
      }
      const history = await messages.json();
      const last = Array.isArray(history) && history.at(-1);
      const info = last?.info ?? last;
      const messageId = record.runner_meta?.message_id;
      if (messageId) {
        const parent = info?.role === 'user' ? info.id : info?.parentID;
        if (parent !== messageId) return { status: 'unknown' };
        if (busy) return { status: 'running', turnId };
      } else {
        // Legacy sessions have only a timestamp. Never abort a busy session on that basis.
        const start = record.runner_meta?.message_started_at;
        if (busy || !Number.isFinite(start) || !Number.isFinite(info?.time?.created)
            || info.time.created < start) return { status: 'unknown' };
      }
      if (['failed', 'error'].includes(type)) return { status: 'failed', turnId,
        error: status.error?.message || status.message || 'OpenCode session failed.' };
      if ((type && !['idle', 'completed'].includes(type)) || info?.role !== 'assistant') return { status: 'unknown' };
      if (info.error) {
        const error = String(info.error.data?.message || info.error.message || info.error.name || info.error);
        return { status: info.error.name === 'MessageAbortedError' ? 'interrupted' : 'failed', turnId, error };
      }
      const text = extractPartsText(last.parts) || last.text;
      if (!text || (info.time && !info.time.completed)) return { status: 'unknown' };
      const usage = normalizeUsage(info.tokens || last.usage || {});
      if (Object.keys(usage).length) usage.cache_hit_ratio = cacheHitRatio(usage);
      return { status: 'completed', turnId, text, ...(Object.keys(usage).length ? { usage } : {}) };
    } catch {
      return null;
    }
  },

  async steer(record, message) {
    const serverUrl = record?.server_url || record?.runner_meta?.server_url;
    const ocSessionId = record?.runner_session_id || record?.runner_meta?.session_id;
    const apiVersion = record?.runner_meta?.api_version || 'v1';
    if (!serverUrl || !ocSessionId) {
      throw Object.assign(new Error(`OpenCode run ${record?.run_id} has no live HTTP session to steer.`), { status: 409 });
    }
    const endpoints = apiVersion === 'v2'
      ? [{ url: `${serverUrl}/api/session/${encodeURIComponent(ocSessionId)}/prompt`, payload: { text: String(message), delivery: 'steer' } }]
      : [
        {
          url: `${serverUrl}/session/${encodeURIComponent(ocSessionId)}/prompt_async`,
          payload: {
            ...(record.applied_read_only === 'permission_deny' ? inspectMessageOptions(record.runner_meta?.network_access) : {}),
            ...(record.applied_effort ? { variant: record.applied_effort } : {}),
            parts: [{ type: 'text', text: String(message) }],
          },
        },
        {
          url: `${serverUrl}/session/${encodeURIComponent(ocSessionId)}/message`,
          payload: {
            ...(record.applied_read_only === 'permission_deny' ? inspectMessageOptions(record.runner_meta?.network_access) : {}),
            ...(record.applied_effort ? { variant: record.applied_effort } : {}),
            parts: [{ type: 'text', text: String(message) }],
          },
        },
      ];
    let lastErr;
    for (const { url, payload } of endpoints) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(record.runner_meta?.auth_header ? { authorization: record.runner_meta.auth_header } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          await res.body?.cancel();
          return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
        }
        lastErr = new Error(`OpenCode steer failed (${res.status})`);
        await res.body?.cancel();
      } catch (err) {
        lastErr = err;
      }
    }
    throw Object.assign(lastErr || new Error('OpenCode steer failed.'), { status: 503 });
  },

  async interrupt(record, { runDir, settleTurn } = /** @type {Record<string, any>} */ ({})) {
    const unconfirmed = Boolean(record.remote_turn_unconfirmed);
    const serverUrl = record?.server_url || record?.runner_meta?.server_url;
    const ocSessionId = record?.runner_session_id || record?.runner_meta?.session_id;
    const pooled = Boolean(record?.runner_meta?.pooled_server);
    const external = Boolean(serverUrl && !record.runner_pid && !pooled);
    const authHeaders = record?.runner_meta?.auth_header ? { authorization: record.runner_meta.auth_header } : {};
    if (!unconfirmed && !external && runDir) markRunInterruptRequested(runDir);
    const receipt = { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
    const settleTerminal = async (evidence) => {
      if (!['completed', 'failed', 'interrupted'].includes(evidence?.status)) return false;
      const settled = await settleTurn?.(evidence, { interruptConfirmed: true });
      return Boolean(settled && !settled.remote_turn_unconfirmed);
    };
    if (unconfirmed) {
      const evidence = await this.probeTurn(record);
      if (await settleTerminal(evidence)) return { ...receipt, cleared_unconfirmed: Boolean(settleTurn) };
      if (!evidence && !external && record.runner_pid && !isLocalPidAlive(record.runner_pid)) {
        await settleTerminal({
          status: 'interrupted',
          turnId: record.turn_id || record.progress?.turn_id,
          error: 'Local OpenCode server exited before confirming turn completion.',
        });
        return { ...receipt, cleared_unconfirmed: Boolean(settleTurn), local_process_exited: true };
      }
      if (evidence?.status !== 'running') {
        throw Object.assign(new Error('Cannot confirm the remote OpenCode turn is running.'), { status: 409 });
      }
    }
    if (serverUrl && ocSessionId) {
      const apiVersion = record?.runner_meta?.api_version || 'v1';
      const abortUrl = apiVersion === 'v2'
        ? `${serverUrl}/api/session/${encodeURIComponent(ocSessionId)}/interrupt`
        : `${serverUrl}/session/${encodeURIComponent(ocSessionId)}/abort`;
      try {
        const res = await fetch(abortUrl, {
          method: 'POST',
          headers: authHeaders,
          signal: AbortSignal.timeout(3000),
        });
        await res.body?.cancel();
        if (!res.ok && (external || unconfirmed)) throw new Error(`OpenCode abort failed (${res.status}).`);
        if (external && !unconfirmed && runDir) markRunInterruptRequested(runDir);
      } catch (err) {
        if (external || unconfirmed) throw Object.assign(new Error('Remote OpenCode abort failed.', { cause: err }), { status: 503 });
      }
    }
    if (unconfirmed) {
      const terminal = await settleTerminal(await this.probeTurn(record));
      return { ...receipt, cleared_unconfirmed: terminal && Boolean(settleTurn) };
    }
    if (!pooled && (record.runner_pid || !serverUrl)) terminateProcessTree(record.runner_pid || record.pid);
    return receipt;
  },
};
