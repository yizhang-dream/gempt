/**
 * Gemini vs. GPT token-ratio telemetry for the MCP server and Magpie control panel.
 */
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { isMainThread, workerData } from 'node:worker_threads';
import { createBackgroundWorker, serveBackgroundWorker } from './background-worker.mjs';
import { extname, join, resolve } from 'node:path';
import { classifyRatioModel, freshShares, freshTarget, readHostFreshRatio } from '../../core/host-fresh.mjs';
import { readJsonSafe, resolveSessionsDir } from '../../core/config.mjs';
import { listRecentConversationIds, listUnindexedRunIds, runStoreEnabled, syncRunIndexWithDisk } from '../../core/run-store.mjs';
export { readHostFreshRatio } from '../../core/host-fresh.mjs';

export const RATIO_RANGES = Object.freeze(['1h', '6h', 'today', '24h', '7d']);
const ROLLING_HOURS = { '1h': 1, '6h': 6, '24h': 24, '7d': 168 };
const HOUR_MS = 3_600_000;
export const OUTPUT_WEIGHT = 5;
export const MAX_USAGE_TAIL_BYTES = 16 * 1024 * 1024;
const USAGE_READ_CHUNK_BYTES = 256 * 1024;
const MAX_USAGE_LINE_BYTES = 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 15_000;
const MAX_MEM_CACHE_ENTRIES = 32;

const SWARM_COORD_TOOLS = new Set(['read_board', 'swarm_wait', 'post_message', 'swarm', 'schedule', 'manage_task']);
const VISION_TOOLS = new Set(['generate_image', 'browser_subagent']);
const GEMPT_TOOLS = new Set([
  'gempt_gempt', 'gpt_swarm', 'gpt_board', 'gpt_run', 'gpt_ask', 'gpt_ctl', 'gempt_run', 'gempt_ask', 'gempt_ctl', 'gempt-worker',
]);
const GEMPT_COMMAND = /(?:^|[;&|]\s*)(?:&\s+)?(?:"[^"\r\n]*[/\\]|'[^'\r\n]*[/\\]|[^\s"';&|]*[/\\]|["'])?(?:gempt-wait(?:\.cmd)?["']?|gempt(?:\.cmd)?["']?\s+(?:run|ask|steer|reply-tool))(?=\s|[;&|]|$)/i;
const MEDIA_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg', '.mp4', '.mov', '.webm', '.wav', '.mp3', '.pdf']);

const _memCache = new Map();
const files = new Map();
const ledgers = new Map();

function readCachedFile(path, stat, parse, variant = '') {
  const signature = [stat.dev, stat.ino, stat.mtimeMs, stat.size, stat.ctimeMs, stat.mtimeNs ?? '', stat.ctimeNs ?? '',
    variant, TOKEN_RATIO_CACHE_FINGERPRINT].join(':');
  const saved = files.get(path);
  if (saved?.signature === signature) {
    files.delete(path);
    files.set(path, saved);
    return saved.value;
  }
  const value = parse();
  if (value !== null) {
    files.delete(path);
    if (files.size >= 256) files.delete(files.keys().next().value);
    files.set(path, { signature, value });
  }
  return value;
}

function isUnderTmp(p) {
  if (!p) return false;
  try {
    const abs = resolve(String(p)).toLowerCase();
    const tmp = resolve(tmpdir()).toLowerCase();
    return abs === tmp || abs.startsWith(tmp + '\\') || abs.startsWith(tmp + '/');
  } catch {
    return false;
  }
}

export function resolveAgyBrainDir({ brainDir, configPath, magpieConfigDir, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  if (brainDir !== undefined) {
    const raw = String(brainDir || '').trim();
    return raw ? resolve(raw) : '';
  }
  const envVal = String(env.GEMPT_AGY_BRAIN_DIR || '').trim();
  if (envVal) return resolve(envVal);
  for (const probe of [configPath, magpieConfigDir, env.GEMPT_CONFIG, env.GEMPT_SESSIONS_DIR, env.MAGPIE_CONFIG_DIR]) {
    if (isUnderTmp(probe)) return '';
  }
  return resolve(join(homedir(), '.gemini', 'antigravity', 'brain'));
}

export function resolveMagpieDir({ magpieConfigDir, configPath, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  if (magpieConfigDir !== undefined) {
    const raw = String(magpieConfigDir || '').trim();
    return raw ? resolve(raw) : '';
  }
  const envVal = String(env.MAGPIE_CONFIG_DIR || '').trim();
  if (envVal) return resolve(envVal);
  for (const probe of [configPath, env.GEMPT_CONFIG, env.GEMPT_SESSIONS_DIR]) {
    if (isUnderTmp(probe)) return '';
  }
  return resolve(join(homedir(), '.config', 'magpie'));
}

function emptyBucket() {
  return { in: 0, out: 0, cache_read: 0, fresh: 0, work: 0, total: 0 };
}

function addTokens(bucket, inp, out, cacheRead) {
  const i = Math.max(0, Math.trunc(Number(inp) || 0));
  const o = Math.max(0, Math.trunc(Number(out) || 0));
  const c = Math.max(0, Math.trunc(Number(cacheRead) || 0));
  bucket.in += i;
  bucket.out += o;
  bucket.cache_read += c;
  bucket.fresh += i + o;
  bucket.work += i + OUTPUT_WEIGHT * o;
  bucket.total += i + o + c;
}

function mergeBucket(dst, src) {
  for (const key of Object.keys(dst)) {
    dst[key] += Number(src[key] || 0);
  }
}

function classifyToolCall(name, args) {
  if (!name) return 'other';
  if (SWARM_COORD_TOOLS.has(name)) return 'swarm';
  if (VISION_TOOLS.has(name)) return 'vision';
  if (name === 'read_file' || name === 'view_file') {
    const raw = String(args.Path || args.AbsolutePath || '').trim().replace(/^"|"$/g, '').toLowerCase();
    if (raw && MEDIA_EXTS.has(extname(raw.replace(/\\/g, '/')))) return 'vision';
  }
  return 'work';
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return Math.abs(ms) <= 8.64e15 ? ms : null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function isGemptToolCall(name, args) {
  const unquote = (value) => typeof value === 'string' ? value.replace(/^"(.*)"$/, '$1') : '';
  return GEMPT_TOOLS.has(name.split('__').at(-1))
    || (name === 'call_mcp_tool' && (unquote(args.ServerName) === 'gempt_gempt' || GEMPT_TOOLS.has(unquote(args.ToolName))))
    || (name === 'invoke_subagent' && args.TypeName === 'gempt-worker')
    || (name === 'run_command' && GEMPT_COMMAND.test(String(args.CommandLine || '').trim()));
}

function readTranscriptFile(filePath) {
  let text;
  try { text = readFileSync(filePath, 'utf-8'); } catch { return null; }
  const rows = [];
  let swarmParent;
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('PLANNER_RESPONSE') && !(swarmParent === undefined && line.includes('SYSTEM_MESSAGE'))) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (swarmParent === undefined) {
      if (obj.type === 'SYSTEM_MESSAGE') {
        const notice = typeof obj.content === 'string'
          ? obj.content.split(/\r?\n/).find((part) => part.includes('[swarm] new board message')) : '';
        swarmParent = notice?.match(/\bsender=([a-z0-9._-]+)(?=\s|$)/i)?.[1] || null;
      } else if (obj.type === 'PLANNER_RESPONSE') {
        swarmParent = null;
      }
    }
    if (obj.type !== 'PLANNER_RESPONSE') continue;
    const ts = parseTimestampMs(obj.created_at);
    if (ts === null) continue;
    let mask = 0;
    for (const tc of (Array.isArray(obj.tool_calls) ? obj.tool_calls : [])) {
      const name = String(tc?.name || tc?.tool_name || '').trim();
      const args = tc?.args || tc?.arguments || {};
      if (isGemptToolCall(name, args)) mask |= 1;
      const cat = classifyToolCall(name, args);
      if (cat === 'work') mask |= 2;
      else if (cat === 'swarm' || cat === 'vision') mask |= 4;
    }
    rows.push([ts, mask, classifyRatioModel(obj.model) === 'gpt', obj.input_tokens, obj.output_tokens, obj.cache_read_tokens]);
  }
  return { rows, swarmParent };
}

function scanTranscriptFile(filePath, stat, cutoffMs, nowMs) {
  // Small transcripts can be overwritten within one filesystem clock tick.
  const file = stat.size < 4096n ? readTranscriptFile(filePath)
    : readCachedFile(filePath, stat, () => readTranscriptFile(filePath), 'transcript');
  if (!file) return null;
  const gemini = emptyBucket();
  const gpt = emptyBucket();
  let flags = 0;
  for (const [ts, mask, isGpt, input, output, cache] of file.rows) {
    if (ts < cutoffMs || ts > nowMs) continue;
    flags |= mask;
    addTokens(isGpt ? gpt : gemini, input, output, cache);
  }
  return { gemini, gpt, swarmParent: file.swarmParent, gemptActive: Boolean(flags & 1),
    excluded: !(flags & 2) && Boolean(flags & 4) };
}

function listDirectories(dir) {
  if (!dir) return [];
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

function collectRunConversation(path, cutoffMs, nowMs, conversations) {
  let stat;
  try {
    stat = statSync(path, { bigint: true });
    if (Number(stat.mtimeMs) < cutoffMs) return;
  } catch {
    return;
  }
  const mtimeMs = Number(stat.mtimeMs);
  const parse = () => {
    const run = readJsonSafe(path);
    if (typeof run?.host_conversation_id !== 'string' || !run.host_conversation_id) return null;
    const timestamps = [run.created_at, run.started_at, run.finished_at, run.updated_at, run.progress?.updated_at]
      .map(parseTimestampMs).filter((time) => time !== null);
    return { id: run.host_conversation_id, timestamps: timestamps.length ? timestamps : [Math.trunc(mtimeMs)] };
  };
  const summary = stat.size < 4096n ? parse() : readCachedFile(path, stat, parse, 'run-conversation');
  if (summary && summary.timestamps.some((time) => time >= cutoffMs && time <= nowMs)) conversations.add(summary.id);
}

function recentRunConversations(sessionsDir, cutoffMs, nowMs) {
  const runsDir = join(sessionsDir, 'runs');
  if (!statSync(runsDir, { throwIfNoEntry: false })?.isDirectory()) return new Set();
  if (runStoreEnabled() && syncRunIndexWithDisk(sessionsDir, { checkExisting: true })) {
    const ids = listRecentConversationIds({
      sessionsDir,
      sinceIso: new Date(cutoffMs).toISOString(),
      untilIso: new Date(nowMs).toISOString(),
    });
    if (Array.isArray(ids)) {
      const conversations = new Set(ids);
      for (const id of listUnindexedRunIds(sessionsDir)) {
        collectRunConversation(join(runsDir, id, 'state.json'), cutoffMs, nowMs, conversations);
      }
      return conversations;
    }
  }
  const conversations = new Set();
  for (const entry of listDirectories(runsDir)) {
    collectRunConversation(join(runsDir, entry.name, 'state.json'), cutoffMs, nowMs, conversations);
  }
  return conversations;
}

function scanAgyBrain(brainDir, sessionsDir, cutoffMs, nowMs, gemini, gpt) {
  const entries = listDirectories(brainDir);
  const activeHosts = entries.length ? recentRunConversations(sessionsDir, cutoffMs, nowMs) : new Set();
  const unmarkedGemini = emptyBucket();
  const unmarkedGpt = emptyBucket();
  let hasGemptActivity = false;
  let filesScanned = 0;
  let excludedSessions = 0;
  let unmarkedSessions = 0;
  const swarmWorkers = [];
  const collect = (usage, active, linkedWorker = false) => {
    hasGemptActivity ||= active;
    if (usage.excluded && !linkedWorker) {
      excludedSessions += 1;
    } else if (active) {
      mergeBucket(gemini, usage.gemini);
      mergeBucket(gpt, usage.gpt);
    } else {
      unmarkedSessions += 1;
      mergeBucket(unmarkedGemini, usage.gemini);
      mergeBucket(unmarkedGpt, usage.gpt);
    }
  };
  for (const entry of entries) {
    const transcript = join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = statSync(transcript, { bigint: true });
    } catch {
      continue;
    }
    if (Number(st.mtimeMs) < cutoffMs) continue;
    filesScanned += 1;
    const usage = scanTranscriptFile(transcript, st, cutoffMs, nowMs);
    if (!usage) continue;
    if (usage.gemptActive) activeHosts.add(entry.name);
    if (usage.swarmParent && usage.swarmParent !== entry.name) {
      swarmWorkers.push({ id: entry.name, usage });
    } else {
      collect(usage, activeHosts.has(entry.name));
    }
  }
  for (const { id, usage } of swarmWorkers) {
    const linkedWorker = activeHosts.has(usage.swarmParent);
    collect(usage, linkedWorker || activeHosts.has(id), linkedWorker);
  }
  if (!hasGemptActivity) {
    mergeBucket(gemini, unmarkedGemini);
    mergeBucket(gpt, unmarkedGpt);
  }
  return {
    filesScanned, excludedSessions,
    skippedNonGemptSessions: hasGemptActivity ? unmarkedSessions : 0,
    scope: hasGemptActivity ? 'gempt_active_sessions' : 'all_sessions',
  };
}

function parseUsageRow(line, since) {
  let obj;
  try { obj = JSON.parse(line.toString('utf8')); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const ts = parseTimestampMs(obj.t ?? obj.created_at ?? obj.timestamp ?? obj.ts);
  if (ts === null || ts < since) return null;
  const family = classifyRatioModel(obj.served || obj.served_model || obj.model || obj.req, obj.provider);
  const cached = obj.cache_read ?? obj.cached_input_tokens ?? obj.cache_read_tokens ?? 0;
  const fresh = obj.in ?? Math.max(0, (obj.input_tokens ?? 0) - cached);
  return [ts, family, fresh, obj.out ?? obj.output_tokens, cached];
}

const TOKEN_RATIO_CACHE_FINGERPRINT = createHash('sha256')
  .update([parseTimestampMs, classifyToolCall, isGemptToolCall, readTranscriptFile, parseUsageRow].map(fn => fn.toString()).join('\n'))
  .digest('hex').slice(0, 20);

function precedingBytes(fd, offset, maxBytes = 4096) {
  const bytes = Buffer.alloc(Math.min(offset, maxBytes));
  const count = readSync(fd, bytes, 0, bytes.length, offset - bytes.length);
  return bytes.subarray(0, count);
}

function sampleUsageTimestampAt(fd, pos, size) {
  const probeSize = Math.min(65536, Math.max(0, size - pos));
  if (probeSize <= 0) return null;
  const buf = Buffer.alloc(probeSize);
  const count = readSync(fd, buf, 0, probeSize, pos);
  if (count <= 0) return null;
  const text = buf.subarray(0, count).toString('utf8');
  const lines = text.split('\n');
  const startIdx = pos > 0 ? 1 : 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw[0] !== '{') continue;
    try {
      const obj = JSON.parse(raw);
      const ts = parseTimestampMs(obj?.t ?? obj?.created_at ?? obj?.timestamp ?? obj?.ts);
      if (ts !== null) return ts;
    } catch { /* try next line */ }
  }
  return null;
}

function seekMonotonicUsageStart(fd, size, targetMs) {
  const MIN_SEEK_BYTES = 2 * 1024 * 1024;
  if (size < MIN_SEEK_BYTES) return 0;
  const firstTs = sampleUsageTimestampAt(fd, 0, size);
  const tailPos = Math.max(0, size - 65536);
  const lastTs = sampleUsageTimestampAt(fd, tailPos, size);
  // Fall back to byte 0 if timestamps are missing or non-monotonic.
  if (firstTs === null || lastTs === null || lastTs < firstTs) return 0;
  const safeTarget = targetMs - HOUR_MS; // 1h slack for minor out-of-order concurrent completions
  if (firstTs >= safeTarget) return 0;
  let lo = 0;
  let hi = size;
  let prevLoTs = firstTs;
  for (let step = 0; step < 18 && hi - lo > 131072; step += 1) {
    const mid = Math.floor((lo + hi) / 2);
    const midTs = sampleUsageTimestampAt(fd, mid, size);
    if (midTs === null || midTs < prevLoTs || midTs > lastTs + HOUR_MS) return 0;
    if (midTs < safeTarget) {
      lo = mid;
      prevLoTs = midTs;
    } else {
      hi = mid;
    }
  }
  return Math.max(0, lo - 262144);
}

function readUsageRows(usageFile, cutoffMs, nowMs, byteLimit) {
  let fd;
  try {
    fd = openSync(usageFile, 'r');
    const { dev, ino, size: fileSize, mtimeNs, ctimeNs } = fstatSync(fd, { bigint: true });
    const size = Number(fileSize);
    const dayMs = 24 * HOUR_MS;
    const since = Math.floor(cutoffMs / dayMs) * dayMs;
    const boundedStart = Math.max(0, size - byteLimit);
    let ledger = ledgers.get(usageFile);
    const reuseLedger = ledger
      && ledger.fingerprint === TOKEN_RATIO_CACHE_FINGERPRINT
      && ledger.dev === dev && ledger.ino === ino
      && ledger.offset <= size
      && ledger.boundedStart === boundedStart
      && ledger.since <= cutoffMs
      && (ledger.offset < size || (ledger.mtimeNs === mtimeNs && ledger.ctimeNs === ctimeNs))
      && ledger.anchor.equals(precedingBytes(fd, ledger.offset));
    if (!reuseLedger) {
      const seekStart = boundedStart === 0 ? seekMonotonicUsageStart(fd, size, since) : boundedStart;
      ledger = { dev, ino, start: seekStart, boundedStart, offset: seekStart, since, rows: [], carry: Buffer.alloc(0),
        fingerprint: TOKEN_RATIO_CACHE_FINGERPRINT,
        skip: seekStart > 0 && precedingBytes(fd, seekStart, 1)[0] !== 10 };
    } else {
      // Preserve up to 7 days of cached rows when switching to narrower windows (e.g. 7d -> 1h -> 7d)
      // so warm multi-window toggles never trigger a full disk re-scan.
      const retainSince = Math.min(since, Math.floor((nowMs - 7 * dayMs) / dayMs) * dayMs);
      if (ledger.since < retainSince) {
        ledger.rows = ledger.rows.filter(([ts]) => ts >= retainSince);
        ledger.since = retainSince;
      }
    }
    if (ledger.offset === size && ledger.mtimeNs === mtimeNs && ledger.ctimeNs === ctimeNs) {
      ledgers.delete(usageFile);
      ledgers.set(usageFile, ledger);
      return ledger;
    }
    const chunk = Buffer.alloc(Math.min(USAGE_READ_CHUNK_BYTES, size - ledger.offset));
    while (ledger.offset < size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - ledger.offset), ledger.offset);
      if (!count) throw new Error('Ledger changed while reading');
      const slice = chunk.subarray(0, count);
      let lineStart = 0;
      for (let nl; (nl = slice.indexOf(10, lineStart)) >= 0; lineStart = nl + 1) {
        if (!ledger.skip && ledger.carry.length + nl - lineStart <= MAX_USAGE_LINE_BYTES) {
          const part = slice.subarray(lineStart, nl);
          const row = parseUsageRow(ledger.carry.length ? Buffer.concat([ledger.carry, part]) : part, ledger.since);
          if (row) ledger.rows.push(row);
        }
        ledger.carry = Buffer.alloc(0);
        ledger.skip = false;
      }
      const rest = slice.subarray(lineStart);
      ledger.skip ||= ledger.carry.length + rest.length > MAX_USAGE_LINE_BYTES;
      if (!ledger.skip && rest.length) ledger.carry = Buffer.concat([ledger.carry, rest]);
      ledger.offset += count;
    }
    ledger.pending = !ledger.skip && ledger.carry.length ? parseUsageRow(ledger.carry, ledger.since) : null;
    Object.assign(ledger, { mtimeNs, ctimeNs, anchor: precedingBytes(fd, ledger.offset) });
    ledgers.delete(usageFile);
    if (ledgers.size >= 4) ledgers.delete(ledgers.keys().next().value);
    ledgers.set(usageFile, ledger);
    return ledger;
  } catch {
    ledgers.delete(usageFile);
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function scanMagpieUsage(magpieDir, cutoffMs, nowMs, gemini, gpt, other, maxTailBytes) {
  const empty = { matched: 0, truncated: false };
  if (!magpieDir) return empty;
  const usageFile = join(magpieDir, 'usage.jsonl');
  const tailLimit = Number.isFinite(maxTailBytes) && maxTailBytes > 0 ? Math.trunc(maxTailBytes) : Infinity;
  const ledger = readUsageRows(usageFile, cutoffMs, nowMs, tailLimit);
  if (!ledger) return empty;
  let matched = 0;
  const buckets = { gemini, gpt, other };
  const collect = ([ts, cls, input, output, cache]) => {
    if (ts < cutoffMs || ts > nowMs) return;
    addTokens(buckets[cls], input, output, cache);
    matched++;
  };
  ledger.rows.forEach(collect);
  if (ledger.pending) collect(ledger.pending);
  return { matched, truncated: (ledger.boundedStart ?? ledger.start) > 0 };
}

export function readTokenRatio({
  windowHours,
  range = windowHours === undefined ? '24h' : 'custom',
  configPath,
  sessionsDir,
  brainDir,
  magpieConfigDir,
  maxUsageTailBytes,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  nowMs,
  requestTime,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const now = Number.isFinite(nowMs) ? nowMs : (requestTime ?? Date.now());
  const customHours = Number(windowHours);
  const selectedRange = RATIO_RANGES.includes(range) ? range
    : Number.isFinite(customHours) && customHours > 0 ? 'custom' : '24h';
  const hours = selectedRange === 'custom' ? Math.max(1, customHours) : ROLLING_HOURS[selectedRange];
  const localNow = new Date(now);
  const midnight = selectedRange === 'today'
    ? new Date(localNow.getFullYear(), localNow.getMonth(), localNow.getDate()).getTime() : null;
  const cutoffMs = midnight ?? now - hours * HOUR_MS;
  const resolvedBrain = resolveAgyBrainDir({ brainDir, configPath, magpieConfigDir, env });
  const resolvedMagpie = resolveMagpieDir({ magpieConfigDir, configPath, env });
  const resolvedSessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const cacheKey = JSON.stringify([TOKEN_RATIO_CACHE_FINGERPRINT, selectedRange, midnight ?? hours,
    resolvedBrain, resolvedMagpie, resolvedSessions, maxUsageTailBytes]);

  if (cacheTtlMs > 0 && !Number.isFinite(nowMs)) {
    const hit = _memCache.get(cacheKey);
    if (hit && now >= hit.ts && (now - hit.ts) <= cacheTtlMs) {
      _memCache.delete(cacheKey);
      _memCache.set(cacheKey, hit);
      return hit.snapshot;
    }
  }

  const gemini = emptyBucket();
  const gpt = emptyBucket();
  const other = emptyBucket();

  const { filesScanned: agyFiles, excludedSessions, skippedNonGemptSessions, scope } =
    scanAgyBrain(resolvedBrain, resolvedSessions, cutoffMs, now, gemini, gpt);
  const { matched: magpieRecords, truncated: usageTruncated } =
    scanMagpieUsage(resolvedMagpie, cutoffMs, now, gemini, gpt, other, maxUsageTailBytes);

  const combinedWork = gemini.work + gpt.work;
  const combinedTotal = gemini.total + gpt.total;
  const actualGptWorkShare = combinedWork > 0 ? Math.round((gpt.work / combinedWork) * 1000) / 10 : null;
  const actualGptTotalShare = combinedTotal > 0 ? Math.round((gpt.total / combinedTotal) * 1000) / 10 : null;

  const snapshot = {
    range: selectedRange,
    window_hours: (now - cutoffMs) / HOUR_MS,
    window_start_ms: cutoffMs,
    computed_at_ms: now,
    ...freshShares(gpt.fresh, gemini.fresh),
    scope,
    truncated: usageTruncated,
    gemini,
    gpt,
    other,
    gemini_tokens: gemini.total,
    gpt_tokens: gpt.total,
    combined_work: combinedWork,
    combined_total: combinedTotal,
    actual_gpt_work_share: actualGptWorkShare,
    actual_gpt_total_share: actualGptTotalShare,
    sources: {
      agy_files: agyFiles, excluded_sessions: excludedSessions,
      skipped_non_gempt_sessions: skippedNonGemptSessions, magpie_records: magpieRecords,
      usage_truncated: usageTruncated,
    },
    computed_at: new Date(now).toISOString(),
  };

  if (cacheTtlMs > 0 && !Number.isFinite(nowMs)) {
    _memCache.delete(cacheKey);
    if (_memCache.size >= MAX_MEM_CACHE_ENTRIES) _memCache.delete(_memCache.keys().next().value);
    _memCache.set(cacheKey, { ts: now, snapshot });
  }
  return snapshot;
}

export function resolveBudget(profile, options = /** @type {Record<string, any>} */ ({})) {
  const snapshot = readTokenRatio(options);
  const globalView = {
    ...freshTarget(profile, snapshot),
    metric: snapshot.metric,
    range: snapshot.range,
    scope: snapshot.scope,
    truncated: snapshot.truncated,
    actual_gpt_share: snapshot.actual_gpt_share,
    actual_gemini_share: snapshot.actual_gemini_share,
    actual_gpt_fresh_share: snapshot.actual_gpt_fresh_share,
    actual_gpt_work_share: snapshot.actual_gpt_work_share,
    actual_gpt_total_share: snapshot.actual_gpt_total_share,
    gpt_fresh_tokens: snapshot.gpt_fresh_tokens,
    gemini_fresh_tokens: snapshot.gemini_fresh_tokens,
    combined_fresh: snapshot.combined_fresh,
    gemini_work_tokens: snapshot.gemini.work,
    gpt_work_tokens: snapshot.gpt.work,
    gemini_tokens: snapshot.gemini_tokens,
    gpt_tokens: snapshot.gpt_tokens,
    combined_work: snapshot.combined_work,
    combined_total: snapshot.combined_total,
    skipped_non_gempt_sessions: snapshot.sources.skipped_non_gempt_sessions,
    window_hours: snapshot.window_hours,
    window_start_ms: snapshot.window_start_ms,
    computed_at_ms: snapshot.computed_at_ms,
  };
  const conversationScoped = options.scope === 'conversation' || (!options.scope && Boolean(options.conversationId));
  const session = conversationScoped && options.conversationId ? readHostFreshRatio(options.conversationId, {
    profile: options.sessionProfile ?? profile, sessionsDir: options.sessionsDir || options.env?.GEMPT_SESSIONS_DIR,
    configPath: options.configPath, brainDir: options.brainDir ?? options.env?.GEMPT_AGY_BRAIN_DIR,
    transcriptPath: options.transcriptPath, sinceMs: snapshot.window_start_ms, range: snapshot.range, nowMs: snapshot.computed_at_ms,
  }) : null;
  const primary = conversationScoped && session
    ? { ...session, range: snapshot.range, window_hours: snapshot.window_hours,
      window_start_ms: snapshot.window_start_ms, computed_at_ms: snapshot.computed_at_ms }
    : globalView;
  return { ...globalView, session, primary };
}


// The idle worker retains its per-file and window caches between requests.
const budgetWorker = createBackgroundWorker(new URL(import.meta.url), 'gempt-token-ratio');

export function resolveBudgetAsync(profile, options) {
  return budgetWorker(profile, { ...options, requestTime: Date.now() });
}

if (!isMainThread && workerData === 'gempt-token-ratio') serveBackgroundWorker(resolveBudget);
