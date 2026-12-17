import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { atomicJson, resolvePath, withinPath } from './state.mjs';

export const HANDOFF_PACKET_VERSION = 1;
export const DEFAULT_MAX_PACKET_BYTES = 7168;
export const MAX_PACKET_BYTES = 8192;
export const MIN_PACKET_BYTES = 512;
export const RETENTION_CAP_PER_REPO = 20;

const MAX_INLINE_HASH_BYTES = 2 * 1024 * 1024;
const GIT_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SAFE_REPO_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function fitUtf8Bytes(text, maxBytes, fromTail = false) {
  if (typeof text !== 'string' || !text || maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(fromTail ? text.slice(-maxBytes) : text.slice(0, maxBytes));
  if (fromTail) chars.reverse();
  let used = 0;
  const kept = [];
  for (const ch of chars) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    kept.push(ch);
  }
  return (fromTail ? kept.reverse() : kept).join('');
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') + 1;
}

function runGit(cwd, args, timeout = 1500) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      windowsHide: true,
    }).trimEnd();
  } catch {
    return null;
  }
}

export function resolveRepoContext(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  let realCwd;
  try {
    realCwd = realpathSync(cwd);
    if (!statSync(realCwd).isDirectory()) return null;
  } catch {
    return null;
  }

  const rawTop = runGit(realCwd, ['rev-parse', '--show-toplevel']);
  let repoRoot = null;
  if (rawTop) {
    try {
      repoRoot = realpathSync(rawTop);
    } catch {
      repoRoot = resolve(rawTop);
    }
  }
  const rawHead = repoRoot ? runGit(realCwd, ['rev-parse', 'HEAD']) : null;
  const head = rawHead && GIT_HASH_RE.test(rawHead) ? rawHead : null;

  let keyAnchor = repoRoot || realCwd;
  if (repoRoot) {
    const commonDir = runGit(realCwd, ['rev-parse', '--git-common-dir']);
    if (commonDir) {
      const resolvedCommon = resolve(realCwd, commonDir);
      try {
        keyAnchor = realpathSync(resolvedCommon);
      } catch {
        keyAnchor = resolvedCommon;
      }
    }
  }

  return {
    cwd: realCwd,
    root: repoRoot || realCwd,
    gitRoot: repoRoot,
    head,
    repo_key: sha256(keyAnchor).slice(0, 24),
  };
}

export function computeGitBlobHash(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size <= MAX_INLINE_HASH_BYTES) {
      const buf = readFileSync(filePath);
      return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
    }
    const hashed = runGit(resolve(filePath, '..'), ['hash-object', '--', filePath], 2500);
    return hashed && GIT_HASH_RE.test(hashed) ? hashed : null;
  } catch {
    return null;
  }
}

function collectGitStatusMap(cwd) {
  const statusMap = new Map();
  const raw = runGit(cwd, ['status', '--porcelain=v1', '-uall']);
  if (!raw) return statusMap;
  for (const line of raw.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    let filePath = line.slice(3).trim();
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').at(-1).trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      try { filePath = JSON.parse(filePath); } catch { /* keep raw */ }
    }
    const norm = filePath.replaceAll('\\', '/');
    let status = 'modified';
    if (code.includes('D')) status = 'deleted';
    else if (code === '??' || code.includes('A')) status = 'added';
    else if (code.includes('R')) status = 'renamed';
    statusMap.set(norm, status);
  }
  return statusMap;
}

function collectDiffStat(cwd, maxBytes = 900) {
  const raw = runGit(cwd, ['diff', '--stat', 'HEAD']) ?? runGit(cwd, ['diff', '--stat']);
  if (!raw || !raw.trim()) return '';
  return fitUtf8Bytes(raw.trim(), maxBytes);
}

function normalizeRelPath(rawPath, repoCtx) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (!repoCtx) {
    const clean = trimmed.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || clean.split('/').includes('..')) return null;
    return { rel: clean, abs: null };
  }
  const abs = resolve(repoCtx.cwd, trimmed);
  if (!withinPath(abs, repoCtx.root)) return null;
  let realAbs = abs;
  if (existsSync(abs)) {
    try {
      realAbs = realpathSync(abs);
      if (!withinPath(realAbs, repoCtx.root)) return null;
    } catch {
      return null;
    }
  }
  const rel = relative(repoCtx.root, realAbs).split(sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('..')) return null;
  return { rel, abs: realAbs };
}

function normalizeTouchedFiles(rawFiles, repoCtx, statusMap) {
  const byPath = new Map();
  const entries = Array.isArray(rawFiles) ? rawFiles : [];

  for (const item of entries) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const norm = normalizeRelPath(rawPath, repoCtx);
    if (!norm) continue;
    const explicitHash = typeof item === 'object' && typeof item?.blob_hash === 'string' && item.blob_hash.trim()
      ? item.blob_hash.trim()
      : null;
    const explicitStatus = typeof item === 'object' && typeof item?.status === 'string' && item.status.trim()
      ? item.status.trim().toLowerCase()
      : null;
    const diskHash = norm.abs ? computeGitBlobHash(norm.abs) : null;
    const existsOnDisk = norm.abs ? existsSync(norm.abs) : true;
    const gitStatus = statusMap.get(norm.rel) || null;
    const status = explicitStatus || gitStatus || (existsOnDisk ? 'read' : 'deleted');
    const blobHash = explicitHash || diskHash || null;
    byPath.set(norm.rel, { path: norm.rel, blob_hash: blobHash, status });
  }

  // Include dirty workspace files discovered from git status if not already recorded.
  if (repoCtx) {
    for (const [rel, gitStatus] of statusMap.entries()) {
      if (byPath.size >= 40) break;
      if (byPath.has(rel)) continue;
      const norm = normalizeRelPath(rel, repoCtx);
      if (!norm) continue;
      const diskHash = norm.abs ? computeGitBlobHash(norm.abs) : null;
      byPath.set(norm.rel, { path: norm.rel, blob_hash: diskHash, status: gitStatus });
    }
  }

  // Prioritize mutated files ahead of read-only files so truncation keeps edits first.
  const rank = (status) => (['modified', 'added', 'deleted', 'renamed'].includes(status) ? 0 : 1);
  return [...byPath.values()].sort((a, b) => rank(a.status) - rank(b.status));
}

function normalizeVerifiedCommands(rawCommands) {
  if (!Array.isArray(rawCommands)) return [];
  const out = [];
  for (const entry of rawCommands) {
    if (!entry || typeof entry !== 'object') continue;
    const cmdRaw = typeof entry.cmd === 'string'
      ? entry.cmd
      : (typeof entry.command === 'string' ? entry.command : '');
    const cmd = fitUtf8Bytes(cmdRaw.replace(/\s+/g, ' ').trim(), 180);
    if (!cmd) continue;
    const exitCode = entry.exit_code ?? entry.exitCode ?? entry.exit;
    const ok = typeof entry.ok === 'boolean'
      ? entry.ok
      : (Number.isInteger(exitCode) ? exitCode === 0 : true);
    const rawSummary = typeof entry.summary === 'string'
      ? entry.summary
      : (typeof entry.output_tail === 'string'
        ? entry.output_tail
        : (typeof entry.output === 'string' ? entry.output : ''));
    const summary = fitUtf8Bytes(
      rawSummary.replace(/\s+/g, ' ').trim() || (Number.isInteger(exitCode) ? `exit ${exitCode}` : (ok ? 'passed' : 'failed')),
      180,
      true,
    );
    out.push({ cmd, ok, summary });
  }
  return out.slice(-10);
}

function normalizeStringList(rawList, maxItems = 10, maxItemBytes = 240) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const clean = fitUtf8Bytes(item.replace(/\s+/g, ' ').trim(), maxItemBytes);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeRepoKey(rawKey, repoCtx) {
  if (typeof rawKey === 'string' && SAFE_REPO_KEY_RE.test(rawKey.trim())) return rawKey.trim();
  if (typeof rawKey === 'string' && rawKey.trim()) return sha256(rawKey.trim()).slice(0, 24);
  if (repoCtx?.repo_key) return repoCtx.repo_key;
  return 'default-repo';
}

function enforcePacketBudget(packet, maxBytes) {
  const budget = Math.max(MIN_PACKET_BYTES, Math.min(MAX_PACKET_BYTES, Number(maxBytes) || DEFAULT_MAX_PACKET_BYTES));
  if (jsonBytes(packet) <= budget) return packet;

  // Step 1: trim diff_stat and summary smoothly.
  for (const [diffCap, sumCap] of [[500, 1200], [260, 700], [120, 380], [0, 220]]) {
    if (jsonBytes(packet) <= budget) return packet;
    packet.diff_stat = fitUtf8Bytes(packet.diff_stat, diffCap);
    packet.summary = fitUtf8Bytes(packet.summary, sumCap);
  }

  // Step 2: trim lists from lowest-signal tail while keeping modified files & key decisions.
  while (jsonBytes(packet) > budget && packet.verified_commands.length > 2) {
    packet.verified_commands.shift();
  }
  while (jsonBytes(packet) > budget && packet.open_risks.length > 2) {
    packet.open_risks.pop();
  }
  while (jsonBytes(packet) > budget && packet.key_decisions.length > 2) {
    packet.key_decisions.pop();
  }
  while (jsonBytes(packet) > budget && packet.touched_files.length > 1) {
    packet.touched_files.pop();
  }

  // Step 3: tighten remaining string fields if budget is very small (e.g. unit test tight cap).
  if (jsonBytes(packet) > budget) {
    packet.verified_commands = packet.verified_commands.map((c) => ({
      cmd: fitUtf8Bytes(c.cmd, 64),
      ok: c.ok,
      summary: fitUtf8Bytes(c.summary, 48),
    }));
    packet.key_decisions = packet.key_decisions.map((d) => fitUtf8Bytes(d, 96));
    packet.open_risks = packet.open_risks.map((r) => fitUtf8Bytes(r, 96));
    packet.goal = fitUtf8Bytes(packet.goal, 220);
    packet.summary = fitUtf8Bytes(packet.summary, 160);
  }
  while (jsonBytes(packet) > budget && packet.verified_commands.length > 0) packet.verified_commands.pop();
  while (jsonBytes(packet) > budget && packet.open_risks.length > 0) packet.open_risks.pop();
  while (jsonBytes(packet) > budget && packet.key_decisions.length > 0) packet.key_decisions.pop();
  while (jsonBytes(packet) > budget && packet.touched_files.length > 0) packet.touched_files.pop();
  if (jsonBytes(packet) > budget) {
    packet.summary = '';
    packet.diff_stat = '';
    const overhead = jsonBytes({ ...packet, goal: '' });
    packet.goal = fitUtf8Bytes(packet.goal, Math.max(0, budget - overhead));
  }
  return packet;
}

export function isValidHandoffPacket(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
  if (packet.version !== HANDOFF_PACKET_VERSION) return false;
  if (typeof packet.id !== 'string' || !packet.id.trim()) return false;
  if (typeof packet.repo_key !== 'string' || !packet.repo_key.trim()) return false;
  if (typeof packet.goal !== 'string') return false;
  if (typeof packet.created_at !== 'string' || !packet.created_at.trim()) return false;
  if (packet.base_commit !== null && typeof packet.base_commit !== 'string') return false;
  if (typeof packet.diff_stat !== 'string') return false;
  if (typeof packet.summary !== 'string') return false;
  if (!Array.isArray(packet.touched_files)) return false;
  for (const entry of packet.touched_files) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path.trim()) return false;
    if (entry.blob_hash !== null && typeof entry.blob_hash !== 'string') return false;
    if (typeof entry.status !== 'string') return false;
  }
  if (!Array.isArray(packet.verified_commands)) return false;
  for (const cmd of packet.verified_commands) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.cmd !== 'string' || typeof cmd.ok !== 'boolean' || typeof cmd.summary !== 'string') {
      return false;
    }
  }
  if (!Array.isArray(packet.key_decisions) || packet.key_decisions.some((d) => typeof d !== 'string')) return false;
  if (!Array.isArray(packet.open_risks) || packet.open_risks.some((r) => typeof r !== 'string')) return false;
  return true;
}

export function createHandoffPacket(input = /** @type {Record<string, any>} */ ({}), opts = /** @type {Record<string, any>} */ ({})) {
  const cwd = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : null;
  const repoCtx = cwd ? resolveRepoContext(cwd) : null;
  const statusMap = repoCtx?.gitRoot && opts.skipGitStatus !== true ? collectGitStatusMap(repoCtx.cwd) : new Map();

  const touchedFiles = normalizeTouchedFiles(input.touched_files || input.touchedFiles || input.files || [], repoCtx, statusMap);
  const diffStat = typeof input.diff_stat === 'string'
    ? fitUtf8Bytes(input.diff_stat.trim(), 900)
    : (repoCtx?.gitRoot && opts.skipDiffStat !== true ? collectDiffStat(repoCtx.cwd, 900) : '');

  const verifiedCommands = normalizeVerifiedCommands(input.verified_commands || input.verifiedCommands || input.commands || []);
  const keyDecisions = normalizeStringList(input.key_decisions || input.keyDecisions || [], 10, 260);
  const openRisks = normalizeStringList(input.open_risks || input.openRisks || [], 10, 260);
  const goal = fitUtf8Bytes(String(input.goal || '').trim(), 600);
  const summary = fitUtf8Bytes(String(input.summary || '').trim(), 1800);

  const createdAt = typeof input.created_at === 'string' && input.created_at.trim()
    ? input.created_at.trim()
    : new Date().toISOString();
  const baseCommit = input.base_commit !== undefined
    ? (typeof input.base_commit === 'string' && input.base_commit.trim() ? input.base_commit.trim() : null)
    : (repoCtx?.head || null);

  const packet = {
    version: HANDOFF_PACKET_VERSION,
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : randomUUID().replaceAll('-', '').slice(0, 16),
    repo_key: sanitizeRepoKey(input.repo_key || input.repoKey, repoCtx),
    session_id: typeof (input.session_id ?? input.sessionId) === 'string' && String(input.session_id ?? input.sessionId).trim()
      ? String(input.session_id ?? input.sessionId).trim()
      : null,
    swarm_id: typeof (input.swarm_id ?? input.swarmId) === 'string' && String(input.swarm_id ?? input.swarmId).trim()
      ? String(input.swarm_id ?? input.swarmId).trim()
      : null,
    from_cli: typeof (input.from_cli ?? input.fromCli ?? input.cli) === 'string' && String(input.from_cli ?? input.fromCli ?? input.cli).trim()
      ? String(input.from_cli ?? input.fromCli ?? input.cli).trim()
      : null,
    from_model: typeof (input.from_model ?? input.fromModel ?? input.model) === 'string' && String(input.from_model ?? input.fromModel ?? input.model).trim()
      ? String(input.from_model ?? input.fromModel ?? input.model).trim()
      : null,
    ...(typeof (input.from_worker ?? input.fromWorker) === 'string' && String(input.from_worker ?? input.fromWorker).trim()
      ? { from_worker: String(input.from_worker ?? input.fromWorker).trim() } : {}),
    ...(typeof (input.host_id ?? input.hostId) === 'string' && String(input.host_id ?? input.hostId).trim()
      ? { host_id: String(input.host_id ?? input.hostId).trim() } : {}),
    ...(typeof (input.run_id ?? input.runId) === 'string' && String(input.run_id ?? input.runId).trim()
      ? { run_id: String(input.run_id ?? input.runId).trim() } : {}),
    goal,
    base_commit: baseCommit,
    created_at: createdAt,
    touched_files: touchedFiles,
    diff_stat: diffStat,
    verified_commands: verifiedCommands,
    key_decisions: keyDecisions,
    open_risks: openRisks,
    summary,
  };

  return enforcePacketBudget(packet, opts.maxBytes ?? input.maxBytes ?? DEFAULT_MAX_PACKET_BYTES);
}

export function validateHandoffPacket(packet, cwd) {
  if (!isValidHandoffPacket(packet)) {
    return {
      usable: false,
      freshness_ratio: 0,
      fresh_files: [],
      stale_files: [],
      deleted_files: [],
      file_statuses: [],
      head_moved: false,
      current_commit: null,
      drift_note: 'Invalid or corrupted handoff packet schema.',
    };
  }

  const repoCtx = cwd ? resolveRepoContext(cwd) : null;
  const currentHead = repoCtx?.head || null;
  const headMoved = Boolean(packet.base_commit && currentHead && packet.base_commit !== currentHead);
  const freshFiles = [];
  const staleFiles = [];
  const deletedFiles = [];
  const fileStatuses = [];

  for (const entry of packet.touched_files) {
    const cleanRel = entry.path.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!repoCtx) {
      // Without a live workspace directory, treat recorded files as unverified/fresh if hash exists.
      freshFiles.push(cleanRel);
      fileStatuses.push({
        path: cleanRel,
        state: 'fresh',
        status: entry.status,
        expected_hash: entry.blob_hash,
        actual_hash: entry.blob_hash,
      });
      continue;
    }

    const abs = resolve(repoCtx.root, cleanRel);
    if (!withinPath(abs, repoCtx.root)) {
      staleFiles.push(cleanRel);
      fileStatuses.push({
        path: cleanRel,
        state: 'stale',
        status: entry.status,
        expected_hash: entry.blob_hash,
        actual_hash: null,
      });
      continue;
    }

    if (!existsSync(abs)) {
      if (entry.status === 'deleted' && !entry.blob_hash) {
        freshFiles.push(cleanRel);
        fileStatuses.push({
          path: cleanRel,
          state: 'fresh',
          status: entry.status,
          expected_hash: null,
          actual_hash: null,
        });
      } else {
        deletedFiles.push(cleanRel);
        staleFiles.push(cleanRel);
        fileStatuses.push({
          path: cleanRel,
          state: 'deleted',
          status: entry.status,
          expected_hash: entry.blob_hash,
          actual_hash: null,
        });
      }
      continue;
    }

    let realAbs = abs;
    try {
      realAbs = realpathSync(abs);
      if (!withinPath(realAbs, repoCtx.root)) {
        staleFiles.push(cleanRel);
        fileStatuses.push({
          path: cleanRel,
          state: 'stale',
          status: entry.status,
          expected_hash: entry.blob_hash,
          actual_hash: null,
        });
        continue;
      }
    } catch {
      staleFiles.push(cleanRel);
      fileStatuses.push({
        path: cleanRel,
        state: 'stale',
        status: entry.status,
        expected_hash: entry.blob_hash,
        actual_hash: null,
      });
      continue;
    }

    const currentHash = computeGitBlobHash(realAbs);
    const isFresh = Boolean(entry.blob_hash && currentHash && entry.blob_hash === currentHash);
    if (isFresh) {
      freshFiles.push(cleanRel);
      fileStatuses.push({
        path: cleanRel,
        state: 'fresh',
        status: entry.status,
        expected_hash: entry.blob_hash,
        actual_hash: currentHash,
      });
    } else {
      staleFiles.push(cleanRel);
      fileStatuses.push({
        path: cleanRel,
        state: 'stale',
        status: entry.status,
        expected_hash: entry.blob_hash,
        actual_hash: currentHash,
      });
    }
  }

  const total = packet.touched_files.length;
  const freshnessRatio = total === 0 ? 1 : Number((freshFiles.length / total).toFixed(4));
  const hasNarrative = Boolean(
    packet.goal
    || packet.summary
    || packet.key_decisions.length
    || packet.open_risks.length
    || packet.verified_commands.length,
  );
  const usable = total === 0 ? hasNarrative : freshFiles.length > 0;

  const noteParts = [];
  if (headMoved) {
    noteParts.push(`HEAD moved ${packet.base_commit.slice(0, 8)} -> ${currentHead.slice(0, 8)}`);
  }
  if (total > 0 && staleFiles.length > 0) {
    const modifiedOnly = staleFiles.filter((p) => !deletedFiles.includes(p));
    const details = [];
    if (modifiedOnly.length) details.push(`${modifiedOnly.length} modified (${modifiedOnly.slice(0, 4).join(', ')})`);
    if (deletedFiles.length) details.push(`${deletedFiles.length} deleted (${deletedFiles.slice(0, 4).join(', ')})`);
    noteParts.push(`${freshFiles.length}/${total} files still fresh; ${details.join(', ')} — re-read drifted files before editing`);
  } else if (headMoved && total > 0) {
    noteParts.push(`all ${total} tracked files still match their blob hashes`);
  }

  return {
    usable,
    freshness_ratio: freshnessRatio,
    fresh_files: freshFiles,
    stale_files: staleFiles,
    deleted_files: deletedFiles,
    file_statuses: fileStatuses,
    head_moved: headMoved,
    current_commit: currentHead,
    drift_note: noteParts.join('; '),
  };
}

function handoffsRootDir(sessionsDir) {
  if (typeof sessionsDir !== 'string' || !sessionsDir.trim()) return null;
  return join(resolvePath(sessionsDir), 'handoffs');
}

function pruneRepoHandoffs(repoDir, retentionCap = RETENTION_CAP_PER_REPO) {
  const cap = Number.isInteger(retentionCap) && retentionCap > 0 ? retentionCap : RETENTION_CAP_PER_REPO;
  let entries;
  try {
    entries = readdirSync(repoDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort(); // lexicographical ascending: oldest timestamp prefix first
  } catch {
    return 0;
  }
  if (entries.length <= cap) return 0;
  const toDelete = entries.slice(0, entries.length - cap);
  let removed = 0;
  for (const name of toDelete) {
    try {
      unlinkSync(join(repoDir, name));
      removed += 1;
    } catch { /* ignore race */ }
  }
  return removed;
}

export function saveHandoffPacket(sessionsDirOrArg, packetInput, opts = /** @type {Record<string, any>} */ ({})) {
  let sessionsDir = sessionsDirOrArg;
  let rawPacket = packetInput;
  let options = opts;
  if (sessionsDirOrArg && typeof sessionsDirOrArg === 'object' && !Array.isArray(sessionsDirOrArg)) {
    sessionsDir = sessionsDirOrArg.sessionsDir;
    rawPacket = sessionsDirOrArg.packet || sessionsDirOrArg;
    options = packetInput && typeof packetInput === 'object' ? packetInput : sessionsDirOrArg;
  }
  const baseDir = handoffsRootDir(sessionsDir);
  if (!baseDir) return null;

  const cwd = typeof (rawPacket?.cwd ?? options?.cwd) === 'string' ? (rawPacket?.cwd ?? options?.cwd) : null;
  const repoCtx = cwd ? resolveRepoContext(cwd) : null;
  if (repoCtx?.gitRoot && (withinPath(resolvePath(sessionsDir), repoCtx.gitRoot) || withinPath(baseDir, repoCtx.gitRoot))) {
    return null;
  }

  const packet = isValidHandoffPacket(rawPacket) && !options.rebuild
    ? enforcePacketBudget({ ...rawPacket }, options.maxBytes ?? DEFAULT_MAX_PACKET_BYTES)
    : createHandoffPacket({ ...rawPacket, ...(cwd ? { cwd } : {}) }, options);

  const repoDir = join(baseDir, sanitizeRepoKey(packet.repo_key, repoCtx));
  try {
    if (existsSync(baseDir) && !lstatSync(baseDir).isDirectory()) return null;
    mkdirSync(repoDir, { recursive: true });
  } catch {
    return null;
  }

  const parsedTs = Date.parse(packet.created_at);
  const tsPrefix = String(Number.isFinite(parsedTs) ? parsedTs : Date.now()).padStart(15, '0');
  const safeId = String(packet.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || randomUUID().replaceAll('-', '').slice(0, 16);
  const filePath = join(repoDir, `${tsPrefix}-${safeId}.json`);
  atomicJson(filePath, packet);
  const pruned = pruneRepoHandoffs(repoDir, options.retentionCap ?? RETENTION_CAP_PER_REPO);
  return { path: filePath, packet, pruned };
}

function readPacketFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size > MAX_PACKET_BYTES + 256) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return isValidHandoffPacket(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listHandoffPackets(sessionsDirOrArg, filter = /** @type {Record<string, any>} */ ({})) {
  let sessionsDir = sessionsDirOrArg;
  let query = filter;
  if (sessionsDirOrArg && typeof sessionsDirOrArg === 'object' && !Array.isArray(sessionsDirOrArg)) {
    sessionsDir = sessionsDirOrArg.sessionsDir;
    query = sessionsDirOrArg;
  }
  const baseDir = handoffsRootDir(sessionsDir);
  if (!baseDir || !existsSync(baseDir)) return [];

  const cwd = typeof query?.cwd === 'string' && query.cwd.trim() ? query.cwd.trim() : null;
  const repoCtx = cwd ? resolveRepoContext(cwd) : null;
  const explicitRepoKey = typeof (query?.repoKey ?? query?.repo_key) === 'string' && String(query.repoKey ?? query.repo_key).trim()
    ? sanitizeRepoKey(query.repoKey ?? query.repo_key, repoCtx)
    : null;
  // An invalid workspace must never turn a scoped lookup into a global scan.
  if (query?.cwd != null && !repoCtx) return [];
  if (repoCtx && explicitRepoKey && explicitRepoKey !== repoCtx.repo_key) return [];
  const targetRepoKey = explicitRepoKey || repoCtx?.repo_key || null;

  const candidateDirs = [];
  if (targetRepoKey) {
    const dir = join(baseDir, targetRepoKey);
    if (existsSync(dir)) candidateDirs.push(dir);
  } else {
    try {
      for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
        if (entry.isDirectory()) candidateDirs.push(join(baseDir, entry.name));
      }
    } catch {
      return [];
    }
  }

  const packets = [];
  for (const dir of candidateDirs) {
    let files;
    try {
      files = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort()
        .reverse(); // newest first
    } catch {
      continue;
    }
    for (const name of files) {
      const pkt = readPacketFile(join(dir, name));
      if (!pkt) continue;
      if (query?.sessionId && pkt.session_id !== query.sessionId) continue;
      if (query?.session_id && pkt.session_id !== query.session_id) continue;
      if (query?.swarmId && pkt.swarm_id !== query.swarmId) continue;
      if (query?.swarm_id && pkt.swarm_id !== query.swarm_id) continue;
      if (query?.fromWorker && pkt.from_worker !== query.fromWorker) continue;
      if (query?.from_worker && pkt.from_worker !== query.from_worker) continue;
      if (query?.hostId && pkt.host_id !== query.hostId) continue;
      if (query?.host_id && pkt.host_id !== query.host_id) continue;
      if (query?.fromCli && pkt.from_cli !== query.fromCli) continue;
      if (query?.from_cli && pkt.from_cli !== query.from_cli) continue;
      packets.push(pkt);
    }
  }

  packets.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return packets;
}

export function loadLatestHandoffPacket(sessionsDirOrArg, filter = /** @type {Record<string, any>} */ ({})) {
  let sessionsDir = sessionsDirOrArg;
  let query = filter;
  if (sessionsDirOrArg && typeof sessionsDirOrArg === 'object' && !Array.isArray(sessionsDirOrArg)) {
    sessionsDir = sessionsDirOrArg.sessionsDir;
    query = sessionsDirOrArg;
  }
  const hasId = value => typeof value === 'string' && value.trim().length > 0;
  const repoScoped = hasId(query?.cwd) || hasId(query?.repoKey ?? query?.repo_key);
  if (!repoScoped && ![query?.sessionId, query?.session_id, query?.swarmId, query?.swarm_id].some(hasId)) return null;
  const matches = listHandoffPackets(sessionsDir, query);
  if (matches.length) return matches[0];

  // Optional repo-wide fallback when session/swarm specific query had no exact hit.
  if (query?.fallbackToRepo && repoScoped) {
    const repoMatches = listHandoffPackets(sessionsDir, {
      cwd: query.cwd,
      repoKey: query.repoKey || query.repo_key,
      ...(query.hostId ? { hostId: query.hostId } : {}),
      ...(query.host_id ? { host_id: query.host_id } : {}),
    });
    return repoMatches[0] || null;
  }
  return null;
}

export function renderHandoffPacketPrompt(packet, validation = null, opts = /** @type {Record<string, any>} */ ({})) {
  if (!isValidHandoffPacket(packet)) return '';
  const maxBytes = Number.isSafeInteger(opts?.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_PACKET_BYTES;
  const lines = ['## Portable Cross-CLI Handoff Packet'];

  const sourceMeta = [
    packet.from_cli ? `cli=${packet.from_cli}` : null,
    packet.from_model ? `model=${packet.from_model}` : null,
    packet.from_worker ? `worker=@${packet.from_worker}` : null,
    packet.base_commit ? `base_commit=${packet.base_commit.slice(0, 12)}` : null,
    packet.created_at ? `created_at=${packet.created_at}` : null,
  ].filter(Boolean);
  if (sourceMeta.length) lines.push(`- Source: ${sourceMeta.join(' | ')}`);
  if (packet.goal) lines.push(`- Prior goal: ${packet.goal}`);

  if (validation && typeof validation === 'object') {
    const pct = Math.round((Number(validation.freshness_ratio) || 0) * 100);
    const statusLabel = validation.usable ? `usable (${pct}% fresh)` : `stale (${pct}% fresh)`;
    lines.push(`- State validation: ${statusLabel}${validation.drift_note ? ` — ${validation.drift_note}` : ''}`);
  }

  if (packet.touched_files.length) {
    const stateByPath = new Map();
    if (Array.isArray(validation?.file_statuses)) {
      for (const fs of validation.file_statuses) stateByPath.set(fs.path, fs.state);
    } else if (validation) {
      for (const p of validation.fresh_files || []) stateByPath.set(p, 'fresh');
      for (const p of validation.stale_files || []) stateByPath.set(p, 'stale');
      for (const p of validation.deleted_files || []) stateByPath.set(p, 'deleted');
    }
    lines.push('### Touched Files');
    for (const file of packet.touched_files) {
      const state = stateByPath.get(file.path) || null;
      let tag = '';
      if (state === 'fresh') tag = ' [FRESH]';
      else if (state === 'deleted') tag = ' [DELETED — no longer exists on disk; do not reference prior lines]';
      else if (state === 'stale') tag = ' [STALE — changed since handoff; re-read before editing]';
      lines.push(`- \`${file.path}\` (${file.status})${tag}`);
    }
  }

  if (packet.diff_stat) {
    lines.push('### Diff Stat', '```text', packet.diff_stat, '```');
  }

  if (packet.verified_commands.length) {
    lines.push('### Verified Commands');
    for (const cmd of packet.verified_commands) {
      lines.push(`- [${cmd.ok ? 'PASS' : 'FAIL'}] \`${cmd.cmd}\`${cmd.summary ? ` — ${cmd.summary}` : ''}`);
    }
  }

  if (packet.key_decisions.length) {
    lines.push('### Key Decisions');
    for (const decision of packet.key_decisions) lines.push(`- ${decision}`);
  }

  if (packet.open_risks.length) {
    lines.push('### Open Risks');
    for (const risk of packet.open_risks) lines.push(`- ${risk}`);
  }

  if (packet.summary) {
    lines.push('### Summary', packet.summary);
  }

  if (validation?.stale_files?.length || validation?.deleted_files?.length) {
    lines.push('Trust [FRESH] file facts directly; re-read any [STALE] file and ignore [DELETED] lines before editing.');
  } else {
    lines.push('All listed [FRESH] files still match their prior blob hashes. Continue directly without repeating discovery.');
  }

  return fitUtf8Bytes(lines.join('\n'), maxBytes);
}
