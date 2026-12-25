import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { compactCommandsForPersistence } from './command-output.mjs';
import { resolveSessionsDir } from './config.mjs';
import { pruneFreshCursors } from './host-fresh.mjs';
import { closeRunStoreCache, openRunStoreSync, resolveRunDbPath } from './run-store.mjs';
import { changedFiles } from './runs-io.mjs';
import { openDatabaseSync } from './sqlite.mjs';
import { atomicJson } from './state.mjs';

const TERMINAL_STATES = new Set(['finished', 'failed', 'interrupted', 'cancelled', 'outcome_unknown', 'stopped']);
const BATCH_SIZE = 50;
const DEFAULT_CURSOR_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_LOCK_STALE_MS = 5 * 60 * 1000;
const DEFAULT_STEP_HOME_MIN_AGE_MS = 24 * 3600 * 1000;
const STEP_HOME_CACHE_DIRS = [
  '.cache',
  '.npm',
  '.nv',
  '.pnpm-store',
  '.yarn',
  'tmp',
  '.rustup',
  '.steppage-mcp',
  join('.local', 'share', 'uv'),
  join('.local', 'lib'),
  join('.stepcode', 'cache'),
];

const TEST_TEMP_PREFIXES = [
  'gempt-node-', 'gempt-history-', 'gempt-remediation-', 'gempt-decl-',
  'gempt-settings-', 'gempt-stale-', 'gempt-magpie-autoapi-', 'gempt-split-http-',
  'gempt-wf-', 'gempt-claude-', 'gempt-opencode-', 'gempt-oc-', 'gempt-app-server-',
  'gempt-sse-', 'gempt-codex-compat-', 'gempt-compat-project-', 'gempt-profiles-',
  'gempt-w2-', 'gempt-econ-',
];

function dbBytes(dbPath) {
  const main = statSync(dbPath, { throwIfNoEntry: false })?.size || 0;
  const wal = statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size || 0;
  return main + wal;
}

function previewEntry(entry, limit, archived) {
  if (!entry || typeof entry !== 'object') return entry;
  if (typeof entry.output !== 'string' || Buffer.byteLength(entry.output) <= limit) return entry;
  const bytes = Buffer.from(entry.output);
  const markerReserve = archived ? 72 : 52;
  const half = Math.max(16, Math.floor((limit - markerReserve) / 2));
  let head = half;
  let tail = bytes.length - half;
  while (head > 0 && (bytes[head] & 0xc0) === 0x80) head--;
  while (tail < bytes.length && (bytes[tail] & 0xc0) === 0x80) tail++;
  if (tail <= head) return entry;
  const marker = `\n...[truncated ${tail - head} bytes${archived ? '; see commands.jsonl' : ''}]...\n`;
  return {
    ...entry,
    output_bytes: entry.output_bytes ?? bytes.length,
    output: bytes.toString('utf8', 0, head) + marker + bytes.toString('utf8', tail),
  };
}

function compactRecord(record, runDir, { dryRun, archiveCommands }) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const result = record.result;
  const archivePath = join(runDir, 'commands.jsonl');
  const cmds = result?.commands;
  if (Array.isArray(cmds)) {
    const oversized = cmds.length > 50 || cmds.some((e) => typeof e?.output === 'string' && Buffer.byteLength(e.output) > 2048);
    if (oversized) {
      if (!dryRun && archiveCommands && existsSync(runDir) && !existsSync(archivePath)) {
        compactCommandsForPersistence(record, runDir);
      } else {
        const archivedFlag = existsSync(archivePath);
        const recent = cmds.slice(-50);
        const failures = cmds.filter((e) => Number.isInteger(e?.exit_code) && e.exit_code !== 0);
        result.command_count ??= cmds.length;
        result.failed_command_count ??= failures.length;
        if (failures.length) {
          result.failed_commands ??= failures.map(({ command, exit_code, output }) => ({
            command,
            exit_code,
            output_tail: typeof output === 'string' ? output.slice(-240) : undefined,
          }));
        }
        result.commands = recent.map((entry) => previewEntry(entry, 2048, archivedFlag));
      }
    } else if (result.command_count == null) {
      result.command_count = cmds.length;
    }
  }

  if (TERMINAL_STATES.has(record.state) && record.progress && typeof record.progress === 'object') {
    const prog = record.progress;
    if (Array.isArray(prog.recent_commands)) {
      prog.command_count ??= prog.recent_commands.length;
      prog.recent_commands = prog.recent_commands
        .slice(-5)
        .map((entry) => previewEntry(entry, 512, false));
    }
    if (typeof prog.last_message === 'string' && typeof result?.text === 'string') {
      if (result.text === prog.last_message || result.text.endsWith(prog.last_message)) {
        delete prog.last_message;
      }
    }
  }

  if (record.before !== undefined || record.after !== undefined) {
    const files = changedFiles(record);
    if (Array.isArray(files) && files.length) record.changed_files = files;
    delete record.before;
    delete record.after;
  }
  return true;
}

function compactCommandArray(container) {
  if (!container || typeof container !== 'object' || !Array.isArray(container.commands)) return false;
  const cmds = container.commands;
  const oversized = cmds.length > 50 || cmds.some((e) => typeof e?.output === 'string' && Buffer.byteLength(e.output) > 2048);
  if (!oversized) return false;
  const failures = cmds.filter((e) => Number.isInteger(e?.exit_code) && e.exit_code !== 0);
  container.command_count ??= cmds.length;
  container.failed_command_count ??= failures.length;
  if (failures.length) {
    container.failed_commands ??= failures.map(({ command, exit_code, output }) => ({
      command,
      exit_code,
      output_tail: typeof output === 'string' ? output.slice(-240) : undefined,
    }));
  }
  container.commands = cmds.slice(-50).map((entry) => previewEntry(entry, 2048, false));
  return true;
}

export function compactSessionFiles(sessionsDir, { dryRun = false } = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const summary = { scanned: 0, compacted: 0, saved_bytes: 0 };
  let entries;
  try { entries = readdirSync(resolved, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const filePath = join(resolved, entry.name);
    let raw;
    try { raw = readFileSync(filePath, 'utf8'); } catch { continue; }
    let session;
    try { session = JSON.parse(raw); } catch { continue; }
    if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
    summary.scanned++;

    let modified = false;
    if (compactCommandArray(session)) modified = true;
    if (session.turn_details && typeof session.turn_details === 'object' && !Array.isArray(session.turn_details)) {
      for (const detail of Object.values(session.turn_details)) {
        if (compactCommandArray(detail)) modified = true;
      }
    }
    if (Array.isArray(session.turns)) {
      for (const turn of session.turns) {
        if (compactCommandArray(turn)) modified = true;
      }
    }
    if (!modified) continue;
    const beforeBytes = Buffer.byteLength(raw);
    const nextJson = JSON.stringify(session) + '\n';
    const afterBytes = Buffer.byteLength(nextJson);
    if (afterBytes >= beforeBytes) continue;
    summary.compacted++;
    summary.saved_bytes += beforeBytes - afterBytes;
    if (!dryRun) atomicJson(filePath, session);
  }
  return summary;
}

export function parseLockOwner(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return { pid: null, kind: 'empty' };
    if (/^\d+$/.test(raw)) return { pid: Number(raw), kind: 'pid' };
    // Daemon ownership lock format: "<pid> <uuid>" (e.g. app-server.json.lock)
    const daemonMatch = /^([1-9]\d*)\s+\S+/.exec(raw);
    if (daemonMatch) return { pid: Number(daemonMatch[1]), kind: 'daemon' };
    // Operation lock format: "<pid>:<timestamp>" (e.g. state.mjs withLock)
    const colonMatch = /^([1-9]\d*):(\d+)$/.exec(raw);
    if (colonMatch) return { pid: Number(colonMatch[1]), kind: 'op', createdMs: Number(colonMatch[2]) };
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, kind: 'json' } : { pid: null, kind: 'unknown' };
  } catch {
    return { pid: null, kind: 'unknown' };
  }
}

export function isStaleLockFile(lockPath, nowMs = Date.now(), {
  staleMs = DEFAULT_LOCK_STALE_MS,
  isPidAlive = pidAlive,
  stat = null,
} = /** @type {Record<string, any>} */ ({})) {
  const st = stat || statSync(lockPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  const owner = parseLockOwner(lockPath);
  if (owner.pid) {
    if (owner.pid > 0x7fffffff) return true;
    // Passive maintenance tools must NEVER delete a lock whose owning process is still alive
    // (long-running exec-worker/consult turns hold .node.lock and app-server holds app-server.json.lock).
    return !isPidAlive(owner.pid);
  }
  return (nowMs - st.mtimeMs) > staleMs;
}

export function pruneStaleLocks(sessionsDir, {
  staleMs = DEFAULT_LOCK_STALE_MS,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const summary = { scanned: 0, removed: 0, freed_bytes: 0 };
  const dirs = [resolved, join(resolved, '.fresh-cursors')];
  const runsDir = join(resolved, 'runs');
  try {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(runsDir, entry.name));
    }
  } catch { /* runs dir may not exist */ }

  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
      const fullPath = join(dir, entry.name);
      const stat = statSync(fullPath, { throwIfNoEntry: false });
      if (!stat) continue;
      summary.scanned++;
      if (!isStaleLockFile(fullPath, nowMs, { staleMs, stat })) continue;
      summary.removed++;
      summary.freed_bytes += stat.size;
      if (!dryRun) {
        try { unlinkSync(fullPath); } catch { /* ignore concurrent removal */ }
      }
    }
  }
  return summary;
}

export function directoryBytes(target) {
  let total = 0;
  let stat;
  try { stat = lstatSync(target); } catch { return 0; }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let entries;
  try { entries = readdirSync(target, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    total += directoryBytes(join(target, entry.name));
  }
  return total;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function pruneStepHomeCaches(sessionsDir, {
  minAgeMs = DEFAULT_STEP_HOME_MIN_AGE_MS,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const runsDir = join(resolved, 'runs');
  const summary = { scanned: 0, pruned: 0, skipped_active_or_recent: 0, freed_bytes: 0 };
  let entries;
  try { entries = readdirSync(runsDir, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = join(runsDir, entry.name);
    const stepHome = join(runDir, 'step-home');
    if (!existsSync(stepHome)) continue;
    summary.scanned++;
    const stateFile = join(runDir, 'state.json');
    const stateStat = statSync(stateFile, { throwIfNoEntry: false });
    let record = null;
    if (stateStat) {
      try { record = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { record = null; }
    }
    if (!record || !TERMINAL_STATES.has(record.state)) {
      summary.skipped_active_or_recent++;
      continue;
    }
    const runTs = parseTimestampMs(record.finished_at)
      ?? parseTimestampMs(record.updated_at)
      ?? parseTimestampMs(record.progress?.updated_at)
      ?? stateStat?.mtimeMs
      ?? nowMs;
    if ((nowMs - runTs) < minAgeMs) {
      summary.skipped_active_or_recent++;
      continue;
    }
    let freedForRun = 0;
    for (const relCache of STEP_HOME_CACHE_DIRS) {
      const cachePath = join(stepHome, relCache);
      if (!existsSync(cachePath)) continue;
      const bytes = directoryBytes(cachePath);
      freedForRun += bytes;
      if (!dryRun) {
        try { rmSync(cachePath, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    if (freedForRun > 0) {
      summary.pruned++;
      summary.freed_bytes += freedForRun;
    }
  }
  return summary;
}

export function pruneHookStateFiles(configDir, {
  maxAgeMs = 14 * 24 * 3600 * 1000,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const dir = join(configDir, 'hook-state');
  const summary = { scanned: 0, pruned: 0, freed_bytes: 0 };
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    summary.scanned++;
    const full = join(dir, entry.name);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st || (nowMs - st.mtimeMs) < maxAgeMs) continue;
    summary.pruned++;
    summary.freed_bytes += st.size;
    if (!dryRun) {
      try { unlinkSync(full); } catch { /* ignore */ }
    }
  }
  return summary;
}

function latestTreeMtimeMs(target, maxDepth = 4) {
  let st;
  try { st = lstatSync(target); } catch { return 0; }
  let latest = st.mtimeMs;
  if (st.isSymbolicLink() || !st.isDirectory() || maxDepth <= 0) return latest;
  let entries;
  try { entries = readdirSync(target, { withFileTypes: true }); } catch { return latest; }
  for (const entry of entries) {
    const childLatest = latestTreeMtimeMs(join(target, entry.name), maxDepth - 1);
    if (childLatest > latest) latest = childLatest;
  }
  return latest;
}

const PROTECTED_CODEX_TMP_RE = /^(?:arg0(?:[-_].*)?|plugins)$|\.lock$/i;

export function pruneCodexHomeTemps(codexHomeDir, {
  minAgeMs = 7 * 24 * 3600 * 1000,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const summary = { scanned: 0, pruned: 0, freed_bytes: 0 };
  for (const sub of ['.tmp', 'tmp']) {
    const tmpDir = join(codexHomeDir, sub);
    const dirStat = lstatSync(tmpDir, { throwIfNoEntry: false });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    let entries;
    try { entries = readdirSync(tmpDir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      // Never delete active Codex app-server runtime dirs (e.g. tmp/arg0-linux holding apply_patch/.lock)
      if (PROTECTED_CODEX_TMP_RE.test(entry.name)) continue;
      summary.scanned++;
      const full = join(tmpDir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      const latestMs = st.isDirectory() ? latestTreeMtimeMs(full) : st.mtimeMs;
      if ((nowMs - latestMs) < minAgeMs) continue;
      const bytes = directoryBytes(full);
      summary.pruned++;
      summary.freed_bytes += bytes;
      if (!dryRun) {
        try { rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }
  return summary;
}

const PRUNABLE_RUN_LOG_FILES = ['events.jsonl', 'worker.stderr.log'];

export function pruneOldRunLogs(sessionsDir, {
  maxAgeMs = 14 * 24 * 3600 * 1000,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const runsDir = join(resolved, 'runs');
  const summary = { scanned: 0, pruned_runs: 0, pruned_files: 0, skipped_active_or_recent: 0, freed_bytes: 0 };
  let entries;
  try { entries = readdirSync(runsDir, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const runDir = join(runsDir, entry.name);
    const stateFile = join(runDir, 'state.json');
    const stateStat = statSync(stateFile, { throwIfNoEntry: false });
    if (!stateStat) continue;
    let record = null;
    try { record = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { record = null; }
    summary.scanned++;
    if (!record || !TERMINAL_STATES.has(record.state)) {
      summary.skipped_active_or_recent++;
      continue;
    }
    const runTs = parseTimestampMs(record.finished_at)
      ?? parseTimestampMs(record.updated_at)
      ?? parseTimestampMs(record.progress?.updated_at)
      ?? stateStat.mtimeMs;
    if ((nowMs - runTs) < maxAgeMs) {
      summary.skipped_active_or_recent++;
      continue;
    }
    let freedForRun = 0;
    let removedFiles = 0;
    for (const fileName of PRUNABLE_RUN_LOG_FILES) {
      const full = join(runDir, fileName);
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      freedForRun += st.size;
      removedFiles++;
      if (!dryRun) {
        try { unlinkSync(full); } catch { /* ignore */ }
      }
    }
    if (removedFiles > 0) {
      summary.pruned_runs++;
      summary.pruned_files += removedFiles;
      summary.freed_bytes += freedForRun;
    }
  }
  return summary;
}

export function pruneCodexHomeSessions(codexHomeDir, {
  maxAgeMs = 14 * 24 * 3600 * 1000,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const sessionsRoot = join(codexHomeDir, 'sessions');
  const summary = { scanned: 0, pruned: 0, freed_bytes: 0 };
  const rootStat = lstatSync(sessionsRoot, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return summary;
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        if (!dryRun) {
          // Atomic rmdir only succeeds if empty (never races with concurrent Codex rollout creation).
          try { rmdirSync(full); } catch { /* non-empty or already removed */ }
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      summary.scanned++;
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || (nowMs - st.mtimeMs) < maxAgeMs) continue;
      summary.pruned++;
      summary.freed_bytes += st.size;
      if (!dryRun) {
        try { unlinkSync(full); } catch { /* ignore */ }
      }
    }
  };
  walk(sessionsRoot);
  return summary;
}

const EXCLUDED_TEMP_DIRS = new Set(['gempt-opencode-pool']);

export function pruneStaleTempDirs({
  tempRoot = tmpdir(),
  minAgeMs = 24 * 3600 * 1000,
  nowMs = Date.now(),
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  const summary = { scanned: 0, matched: 0, pruned: 0, freed_bytes: 0 };
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let entries;
  try { entries = readdirSync(tempRoot, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    if (!entry.isDirectory() || EXCLUDED_TEMP_DIRS.has(entry.name)) continue;
    if (!TEST_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const full = join(tempRoot, entry.name);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (myUid !== null && typeof st.uid === 'number' && st.uid !== myUid) continue;
    summary.matched++;
    summary.scanned++;
    if ((nowMs - st.mtimeMs) < minAgeMs) continue;
    const bytes = directoryBytes(full);
    summary.pruned++;
    summary.freed_bytes += bytes;
    if (!dryRun) {
      try { rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  return summary;
}

export function compactRunsDatabase(sessionsDir, {
  dryRun = false,
  archiveCommands = true,
  pruneSessions = true,
  pruneCursors = true,
  pruneLocks = true,
  pruneStepHome = true,
  pruneRunLogs = false,
  runLogsMaxAgeMs = 14 * 24 * 3600 * 1000,
  cursorMaxAgeMs = DEFAULT_CURSOR_MAX_AGE_MS,
  lockStaleMs = DEFAULT_LOCK_STALE_MS,
  stepHomeMinAgeMs = DEFAULT_STEP_HOME_MIN_AGE_MS,
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const dbPath = resolveRunDbPath(resolved);
  const dbMissing = !existsSync(dbPath);

  let rowsTotal = 0;
  let rowsCompacted = 0;
  let beforeBytes = 0;
  let afterBytes = 0;
  let savedBytes = 0;
  let reductionPct = 0;

  if (!dbMissing) {
    closeRunStoreCache(resolved);
    beforeBytes = dbBytes(dbPath);
    const db = dryRun
      ? openDatabaseSync(dbPath)
      : openRunStoreSync(resolved, { backfill: false });

    let estimatedSavedBytes = 0;
    try {
      let lastRowId = 0;
      while (true) {
        const batch = db.all(
          'SELECT rowid, run_id, state_json FROM runs WHERE rowid > ? ORDER BY rowid ASC LIMIT ?',
          lastRowId,
          BATCH_SIZE,
        );
        if (!batch.length) break;
        lastRowId = batch.at(-1).rowid;
        rowsTotal += batch.length;

        const updates = [];
        for (const row of batch) {
          let record;
          try { record = JSON.parse(row.state_json); } catch { continue; }
          const runDir = join(resolved, 'runs', row.run_id);
          compactRecord(record, runDir, { dryRun, archiveCommands });
          const nextJson = JSON.stringify(record);
          if (nextJson !== row.state_json && Buffer.byteLength(nextJson) <= Buffer.byteLength(row.state_json)) {
            rowsCompacted++;
            estimatedSavedBytes += Math.max(0, Buffer.byteLength(row.state_json) - Buffer.byteLength(nextJson));
            updates.push([nextJson, row.run_id]);
          }
        }
        if (!dryRun && updates.length) {
          db.transaction(() => {
            for (const [nextJson, runId] of updates) {
              db.run('UPDATE runs SET state_json = ? WHERE run_id = ?', nextJson, runId);
            }
          });
        }
      }

      if (!dryRun) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
      closeRunStoreCache(resolved);
    }

    afterBytes = dryRun ? Math.max(0, beforeBytes - estimatedSavedBytes) : dbBytes(dbPath);
    savedBytes = Math.max(0, beforeBytes - afterBytes);
    reductionPct = beforeBytes > 0 ? Number(((savedBytes / beforeBytes) * 100).toFixed(2)) : 0;
  }

  const sessions = pruneSessions ? compactSessionFiles(resolved, { dryRun }) : { scanned: 0, compacted: 0, saved_bytes: 0 };
  const freshCursors = pruneCursors
    ? pruneFreshCursors(resolved, { maxAgeMs: cursorMaxAgeMs, nowMs, dryRun })
    : { dir: join(resolved, '.fresh-cursors'), scanned: 0, removed: 0, freed_bytes: 0, dry_run: Boolean(dryRun) };
  const locks = pruneLocks
    ? pruneStaleLocks(resolved, { staleMs: lockStaleMs, nowMs, dryRun })
    : { scanned: 0, removed: 0, freed_bytes: 0 };
  const stepHome = pruneStepHome
    ? pruneStepHomeCaches(resolved, { minAgeMs: stepHomeMinAgeMs, nowMs, dryRun })
    : { scanned: 0, pruned: 0, skipped_active_or_recent: 0, freed_bytes: 0 };
  const runLogs = pruneRunLogs
    ? pruneOldRunLogs(resolved, { maxAgeMs: runLogsMaxAgeMs, nowMs, dryRun })
    : { scanned: 0, pruned_runs: 0, pruned_files: 0, skipped_active_or_recent: 0, freed_bytes: 0 };

  const totalSavedBytes = savedBytes + sessions.saved_bytes + freshCursors.freed_bytes + locks.freed_bytes + stepHome.freed_bytes + runLogs.freed_bytes;
  return {
    ok: true,
    db_path: dbPath,
    ...(dbMissing ? { missing: true } : {}),
    dry_run: Boolean(dryRun),
    rows_total: rowsTotal,
    rows_compacted: rowsCompacted,
    before_bytes: beforeBytes,
    after_bytes: afterBytes,
    saved_bytes: savedBytes,
    reduction_pct: reductionPct,
    sessions,
    fresh_cursors: freshCursors,
    locks,
    step_home: stepHome,
    run_logs: runLogs,
    total_saved_bytes: totalSavedBytes,
  };
}
