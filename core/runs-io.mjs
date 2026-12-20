import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { resolveConfigPath, resolveSessionsDir, readJsonSafe } from '../magpie_plugin/lib/backend.mjs';
import { checkWorkSplitDispatch, getWorkSplit, resolveEffectiveConfig, sessionPolicyHost, workSplitBypass } from './config.mjs';
import { formatQuotaFallbackBanner, resolveQuotaWorkSplit } from './codex-guard.mjs';
import { readDispatchContext } from './host-context.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import { visitJournal, saveRun as saveRunJson, turnEvidence } from './run-journal.mjs';
import { getRunner, nativeSessionId, runtimeCapabilities } from './runners/registry.mjs';
import {
  indexedRunEntriesCurrent, listIndexedRunEntries, listRecentHostRuns,
  readIndexedRunEntry, runStoreEnabled, syncRunIndexWithDisk, upsertRunIndex,
} from './run-store.mjs';
import { isValidSessionId, resolvePath, validateSessionId, withLockSync } from './state.mjs';
import { normalizeUsage, cacheHitRatio, outputTokensPerSec } from './token-usage.mjs';
import { canonicalizeTouchedPath, dedupeTouchedPaths, recordInWorkspace, recordSourceCwd, samePath } from './worktrees.mjs';

export const ACTIVE_STATES = new Set(['queued', 'running', 'waiting_gemini', 'waiting_approval']);
export const TERMINAL_STATES = new Set(['finished', 'failed', 'interrupted', 'cancelled', 'canceled', 'stopped', 'timed_out']);
export const UNCONFIRMED_HOLD_MS = 30 * 60 * 1000;

export function normalizeTerminalRecord(record, { finishedAt } = /** @type {Record<string, any>} */ ({})) {
  if (!record || typeof record !== 'object' || !TERMINAL_STATES.has(record.state)) return record;
  record.finished_at ||= finishedAt || new Date().toISOString();
  record.waiting_since = null;
  record.pending_tool_call = null;
  record.pending_approval = null;
  delete record.pending_tool_calls;
  if (!record.remote_turn_unconfirmed || record.state === 'finished') {
    delete record.remote_turn_unconfirmed;
    delete record.unconfirmed_at;
  }
  if (record.verify_status === 'running' || record.verify_status === 'retrying') {
    record.verify_status = ['interrupted', 'cancelled', 'canceled'].includes(record.state) ? 'cancelled' : 'failed';
  }
  if (record.progress && typeof record.progress === 'object') {
    record.progress = { ...record.progress, phase: record.state, updated_at: record.finished_at };
  }
  if (record.state === 'finished') {
    delete record.worker_pid_exited;
    delete record.error;
    delete record.error_reason;
    delete record.failure_stage;
    delete record.repair_error;
  }
  return record;
}

export function enforceRecoveredQualityGates(record, hasGatesFn) {
  if (!record || record.state !== 'finished' || (record.quality_gates_complete === true && !record.internal_repair_attempt
      && !['failed', 'cancelled'].includes(record.verify_status)) || !hasGatesFn?.(record)) {
    return record;
  }
  record.state = 'failed';
  record.error_reason = 'verify_incomplete';
  record.failure_stage = 'quality_gates';
  record.error = 'Worker exited before required quality gates (verify_cmd/owned_paths) completed.';
  if (record.verify_cmd) record.verify_status = 'failed';
  return normalizeTerminalRecord(record);
}
const RECEIPT_BYTES = 6144;
const waitPath = fileURLToPath(new URL('./wait.mjs', import.meta.url));
const runError = (message, status, cause) => Object.assign(new Error(message, { cause }), { status });
const threadOf = (r) => r.codex_thread_id || r.thread_id || r.progress?.thread_id;
const turnOf = (r) => r.turn_id || r.progress?.turn_id;
const cliOf = (r) => String(r.cli || 'codex').trim().toLowerCase() || 'codex';
const serverOf = (r) => r.server_url || r.runner_meta?.server_url;

export function runDirectory(runId, sessionsDir) {
  if (typeof runId !== 'string' || !/^[a-f0-9]{32}$/.test(runId)) {
    throw runError('Invalid run_id: expected 32 lowercase hexadecimal characters.', 400);
  }
  return join(resolveSessionsDir(sessionsDir), 'runs', runId);
}

export function saveRun(file, record, { sessionsDir, index = true } = /** @type {Record<string, any>} */ ({})) {
  const result = saveRunJson(file, record);
  if (index) {
    try {
      upsertRunIndex(record, { sessionsDir: sessionsDir ?? dirname(dirname(dirname(file))),
        stat: statSync(file, { throwIfNoEntry: false }) });
    } catch { /* state.json remains authoritative when the optional index is unavailable. */ }
  }
  return result;
}

export function updateRunState(file, mutator, options = /** @type {Record<string, any>} */ ({})) {
  return withLockSync(join(dirname(file), 'state.lock'), () => {
    const latest = JSON.parse(readFileSync(file, 'utf8'));
    const next = mutator(latest);
    const record = next && typeof next === 'object' ? next : latest;
    saveRun(file, record, options);
    return record;
  }, { attempts: 600, delayMs: 10 });
}

export function fileVersion(stat) {
  return stat && `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function loadState(path, runId, allowLegacyId) {
  const retry = new Int32Array(new SharedArrayBuffer(4));
  let data;
  for (let attempt = 0; ; attempt++) {
    try {
      data = JSON.parse(readFileSync(path, 'utf8'));
      break;
    } catch (error) {
      if (error.code === 'ENOENT') throw runError(`Run '${runId}' not found.`, 404, error);
      if (attempt === 4 || !(error instanceof SyntaxError || ['EPERM', 'EACCES', 'EBUSY'].includes(error.code))) throw error;
      Atomics.wait(retry, 0, 0, 20);
    }
  }
  const storedId = data?.run_id || (allowLegacyId ? runId : undefined);
  if (storedId !== runId || typeof data?.state !== 'string') throw new Error('Run state does not match the requested ID.');
  if (allowLegacyId && !data.run_id) data.run_id = runId;
  return data;
}

const runDirectories = new Map();

export function stateEntries(sessionsDir, { fresh = false } = /** @type {Record<string, any>} */ ({})) {
  try {
    if (syncRunIndexWithDisk(sessionsDir)) {
      const indexed = listIndexedRunEntries({ sessionsDir, includeState: false });
      if (indexed && indexedRunEntriesCurrent(sessionsDir, indexed)) return indexed.map(({ id, stat, mtime }) => ({ id, stat, mtime }));
    }
  } catch { /* Fall back to the legacy directory scan. */ }
  const parent = join(resolveSessionsDir(sessionsDir), 'runs');
  const parentStat = statSync(parent, { throwIfNoEntry: false });
  if (!parentStat?.isDirectory()) {
    runDirectories.delete(parent);
    return [];
  }
  const version = `${fileVersion(parentStat)}:${parentStat.nlink}`;
  const checkedAt = performance.now();
  let index = runDirectories.get(parent);
  if (fresh || index?.version !== version || checkedAt - index.checkedAt >= 1000) {
    const ids = readdirSync(parent, { withFileTypes: true })
      .filter((dir) => dir.isDirectory() && /^[a-f0-9]{32}$/.test(dir.name))
      .map((dir) => dir.name);
    index = { version, checkedAt, ids, signature: null, entries: [] };
    if (!runDirectories.has(parent) && runDirectories.size >= 32) {
      runDirectories.delete(runDirectories.keys().next().value);
    }
    runDirectories.set(parent, index);
  }
  const files = index.ids.map((id) => statSync(join(parent, id, 'state.json'), { throwIfNoEntry: false }));
  const signature = files.map(fileVersion).join('|');
  if (signature !== index.signature) {
    index.signature = signature;
    index.entries = index.ids.flatMap((id, i) => files[i]?.isFile()
      ? [{ id, mtime: files[i].mtimeMs, stat: files[i] }] : [])
      .sort((left, right) => right.mtime - left.mtime);
  }
  return index.entries;
}

export function indexedRunEntry(runId, sessionsDir) {
  try { return readIndexedRunEntry(runId, { sessionsDir }); } catch { return null; }
}

export function isRecentUnconfirmedRun(record, nowMs = Date.now(), modifiedAtMs = null) {
  if (!record?.remote_turn_unconfirmed || ACTIVE_STATES.has(record.state)) return false;
  const deadlineMs = Number.isFinite(record.deadline) ? record.deadline * 1000 : NaN;
  if (Number.isFinite(deadlineMs) && nowMs <= deadlineMs) return true;
  const ts = [record.unconfirmed_at, record.finished_at, record.progress?.updated_at, record.started_at, record.created_at]
    .map((v) => (typeof v === 'string' ? Date.parse(v) : (typeof v === 'number' ? v * (v < 1e12 ? 1000 : 1) : NaN)))
    .find(Number.isFinite) ?? (Number.isFinite(modifiedAtMs) ? modifiedAtMs : deadlineMs);
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts <= UNCONFIRMED_HOLD_MS;
}

export function isRunOccupying(record, nowMs = Date.now(), modifiedAtMs = null) {
  return Boolean(record) && (ACTIVE_STATES.has(record.state) || isRecentUnconfirmedRun(record, nowMs, modifiedAtMs));
}

export function controlReason(record, runner, action) {
  const canReachTurn = ['running', 'waiting_gemini', 'waiting_approval'].includes(record.state)
    || (action === 'interrupt' && record.remote_turn_unconfirmed);
  if (!canReachTurn) return 'inactive';
  if (typeof runner?.[action] !== 'function' || runner.capabilities?.[action] === false || record.runtime_capabilities?.[action] === false) {
    return 'unsupported';
  }
  if (runner.canControl?.(record, action) === false) return 'missing_identity';
  if (action === 'steer' && runner.id === 'opencode' && (!serverOf(record) || !nativeSessionId(record))) {
    return 'missing_identity';
  }
  return null;
}

export function runnerCanControl(record, action) {
  return controlReason(record, getRunner(cliOf(record)), action) === null;
}

export function runRuntimeSummary(record) {
  const result = record.result || {};
  const cli = record.cli || result.cli || 'codex';
  const runtime = {
    ...result, ...record, cli,
    runtime_capabilities: record.runtime_capabilities ?? result.runtime_capabilities,
  };
  const runner = getRunner(cli);
  const steerReason = controlReason(runtime, runner, 'steer');
  const interruptReason = controlReason(runtime, runner, 'interrupt');
  const stringField = (value, max) => typeof value === 'string' ? value.slice(0, max) || null : null;
  return {
    cli: stringField(cli, 32), can_control: !steerReason, can_steer: !steerReason,
    can_interrupt: !interruptReason || Boolean(record.actor && ACTIVE_STATES.has(record.state)),
    ...(record.root_run_id ? { root_run_id: record.root_run_id, parent_run_id: record.parent_run_id, actor: record.actor, depth: record.depth } : {}),
    control_reason: record.state === 'queued' ? 'waiting_for_turn' : (steerReason && interruptReason),
    native_session_id: stringField(nativeSessionId(runtime), 512),
    codex_thread_id: stringField(runtime.codex_thread_id, 512),
    transport: stringField(runtime.transport, 64),
    requested_effort: stringField(runtime.requested_effort, 32),
    requested_sandbox: stringField(runtime.requested_sandbox, 32),
    applied_effort: stringField(runtime.applied_effort, 32),
    applied_read_only: stringField(runtime.applied_read_only, 32),
    runtime_capabilities: runtimeCapabilities(runtime),
  };
}

export function runBoardTelemetry(record) {
  const implicit = record?.implicit_swarm_worker === true;
  const explicit = Boolean(!implicit && record?.swarm_id && record?.swarm_agent);
  const rawMode = record?.board_tool_mode ?? record?.result?.board_tool_mode;
  const board_tool_mode = !explicit ? 'none'
    : (['dynamic', 'mcp', 'cli', 'none'].includes(rawMode) ? rawMode : 'none');
  const board_capable = explicit && board_tool_mode !== 'none';
  const workerPosts = record?.board_posts_worker ?? record?.result?.board_posts_worker;
  const autoPosts = record?.board_posts_auto ?? record?.result?.board_posts_auto;
  const toolErrors = record?.board_tool_errors ?? record?.result?.board_tool_errors;
  return {
    board_tool_mode,
    board_capable,
    ...(Number.isInteger(workerPosts) ? { board_posts_worker: workerPosts } : {}),
    ...(Number.isInteger(autoPosts) ? { board_posts_auto: autoPosts } : {}),
    ...(Number.isInteger(toolErrors) && toolErrors > 0 ? { board_tool_errors: toolErrors } : {}),
  };
}

function fitString(text, bytes, tail = false) {
  if (typeof text !== 'string') return undefined;
  if (bytes <= 0) return '';
  if (text.length <= bytes && Buffer.byteLength(JSON.stringify(text)) - 2 <= bytes) return text;
  const chars = Array.from(tail ? text.slice(-bytes) : text.slice(0, bytes));
  if (tail) chars.reverse();
  let count = 0;
  for (const char of chars) {
    bytes -= Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes < 0 || /^[\uD800-\uDBFF]$/u.test(char)) break;
    count++;
  }
  const kept = chars.slice(0, count);
  return (tail ? kept.reverse() : kept).join('');
}

function recoverPartialEvidence(record, sessionsDir) {
  const existing = record.progress?.partial_evidence;
  if (existing && Buffer.byteLength(JSON.stringify(existing)) <= 2048) return existing;
  const commands = [], messages = [];
  let fd;
  try {
    fd = openSync(join(runDirectory(record.run_id, sessionsDir), 'events.jsonl'), 'r');
    visitJournal(fd, fstatSync(fd).size, 0, ({ method, params }) => {
      if (method === 'item/completed' && params?.item?.type === 'commandExecution'
          && ['completed', 'failed'].includes(params.item.status)) {
        commands.push({ command: fitString(params.item.command, 160),
          ...(Number.isInteger(params.item.exitCode) ? { exit_code: params.item.exitCode } : {}),
          output_excerpt: fitString(params.item.aggregatedOutput || params.item.output, 300, true) });
      }
      if (method === 'item/completed' && params?.item?.type === 'agentMessage' && params.item.text?.trim()) {
        messages.push(params.item.text);
      }
    });
  } catch (error) {
    if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const evidence = {};
  const lastMessage = messages.at(-1) || (typeof record.progress?.last_message === 'string' ? record.progress.last_message : '');
  if (lastMessage) evidence.last_message = fitString(lastMessage, 300);
  const touched = dedupeTouchedPaths(
    record.touched_files || record.progress?.touched_files || record.result?.touched_files || [],
    { cwd: record.worktree_path || record.cwd },
  ).slice(0, 8);
  if (touched.length) evidence.touched_files = touched.map(file => fitString(file, 120));
  if (commands.length) evidence.recent_commands = commands.slice(-5);
  while (Object.keys(evidence).length && Buffer.byteLength(JSON.stringify(evidence)) > 2048) {
    const withOutput = evidence.recent_commands?.filter(command => command.output_excerpt);
    const longest = withOutput?.sort((left, right) => right.output_excerpt.length - left.output_excerpt.length)[0];
    if (longest) {
      longest.output_excerpt = fitString(longest.output_excerpt, Math.max(0, Math.floor(longest.output_excerpt.length / 2)), true);
      if (!longest.output_excerpt) delete longest.output_excerpt;
    } else if (evidence.last_message) {
      evidence.last_message = fitString(evidence.last_message, Math.max(0, Math.floor(evidence.last_message.length / 2)));
      if (!evidence.last_message) delete evidence.last_message;
    } else if (evidence.recent_commands?.length > 1) {
      evidence.recent_commands.shift();
    } else if (evidence.touched_files?.length > 1) {
      evidence.touched_files.pop();
    } else {
      delete evidence.recent_commands;
      delete evidence.touched_files;
      delete evidence.last_message;
    }
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

export function attachPartialEvidence(record, sessionsDir) {
  if (!['failed', 'outcome_unknown'].includes(record.state)) return;
  const evidence = recoverPartialEvidence(record, sessionsDir);
  if (!evidence) return;
  record.progress = { ...record.progress, partial_evidence: evidence };
}

export function changedFiles(record) {
  const status = record.after?.status?.trim();
  return status && status !== record.before?.status?.trim()
    ? status.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : record.changed_files;
}

function failedCommands(commands) {
  return commands.filter(entry => Number.isInteger(entry?.exit_code) && entry.exit_code !== 0)
    .slice(0, 3).map(entry => ({ command: fitString(entry.command, 160), exit_code: entry.exit_code,
      output_tail: fitString(entry.output_tail || entry.output, 240, true) }));
}

export function sessionHoldRemainingSec(record, nowMs = Date.now()) {
  if (record.deadline != null && Number.isFinite(record.deadline)) {
    return Math.max(0, Math.ceil(record.deadline - nowMs / 1000));
  }
  const ts = [record.unconfirmed_at, record.finished_at, record.progress?.updated_at, record.started_at, record.created_at]
    .map(value => typeof value === 'string' ? Date.parse(value) : (typeof value === 'number' ? value * (value < 1e12 ? 1000 : 1) : NaN))
    .find(Number.isFinite);
  return Number.isFinite(ts)
    ? Math.max(0, Math.ceil((UNCONFIRMED_HOLD_MS - (nowMs - ts)) / 1000))
    : Math.ceil(UNCONFIRMED_HOLD_MS / 1000);
}

export function compactRunReceipt(record, stall) {
  const result = record.result || {}, progress = record.progress || {};
  const receipt = { ...stall };
  if (['failed', 'outcome_unknown'].includes(record.state)) {
    const evidence = progress.partial_evidence || recoverPartialEvidence(record, resolveSessionsDir());
    if (evidence && Object.keys(evidence).length) receipt.partial_evidence = evidence;
  }
  if (record.state === 'outcome_unknown' && record.remote_turn_unconfirmed) {
    receipt.session_hold_remaining_sec = sessionHoldRemainingSec(record);
    receipt.unlock_hint = `gpt_ctl(action="interrupt", run_id="${record.run_id}")`;
  }
  for (const key of ['run_id', 'session_id', 'state', 'cli', 'model', 'tier', 'sandbox', 'cwd', 'worktree_path',
    'effective_isolation', 'isolation_warning', 'elapsed_sec', 'created_at', 'finished_at', 'waiting_since']) {
    const value = record[key] ?? result[key];
    if (value != null && value !== '' && !(key === 'waiting_since' && receipt.finished_at)) {
      receipt[key] = typeof value === 'string' ? fitString(value, 384) : value;
    }
  }
  receipt.full_command = `gempt-wait --full ${record.run_id}`;
  const effectiveCwd = record.worktree_path || record.cwd || null;
  const paths = new Set();
  for (const [key, files] of [['changed_files', changedFiles(record) ?? result.changed_files],
    ['touched_files', [record.touched_files, progress.touched_files, result.touched_files].filter(Array.isArray).flat()]]) {
    for (const file of files || []) {
      if (typeof file !== 'string' || !file) continue;
      const rawPath = key === 'changed_files' ? file.replace(/^[MADRCUT?!]{1,2} +/, '') : file;
      const canonical = canonicalizeTouchedPath(rawPath, { cwd: effectiveCwd }) || rawPath;
      if (paths.has(canonical)) continue;
      paths.add(canonical);
      const display = key === 'changed_files' ? file : canonical;
      if (paths.size <= 12) (receipt[key] ??= []).push(fitString(display, 120));
    }
  }
  if (paths.size) receipt.files_total = paths.size;
  const commands = Array.isArray(result.commands) ? result.commands : progress.recent_commands || [];
  receipt.command_count = result.command_count ?? (Array.isArray(result.commands) ? commands.length : progress.command_count ?? commands.length);
  const failures = failedCommands(Array.isArray(result.failed_commands) ? result.failed_commands : commands);
  if (failures.length) receipt.failed_commands = failures;
  const failedCount = result.failed_command_count ?? progress.failed_command_count;
  if (Number.isInteger(failedCount) && failedCount > failures.length) receipt.failed_command_count = failedCount;
  if (record.verify_status) receipt.verify_status = fitString(String(record.verify_status), 32);
  if (Number.isInteger(record.verify_attempts) && record.verify_attempts > 0) receipt.verify_attempts = record.verify_attempts;
  if (record.early_stop === true) receipt.early_stop = true;
  if (record.early_stop_reason) receipt.early_stop_reason = fitString(String(record.early_stop_reason), 64);
  if (record.verify_failure_fingerprint) receipt.verify_failure_fingerprint = fitString(String(record.verify_failure_fingerprint), 64);
  if (record.error_reason) receipt.error_reason = fitString(String(record.error_reason), 64);
  if (record.failure_stage) receipt.failure_stage = fitString(String(record.failure_stage), 64);
  const budgetSummary = record.budget_summary || result.budget_summary;
  if (budgetSummary && typeof budgetSummary === 'object') receipt.budget_summary = budgetSummary;
  if (record.handoff_packet && typeof record.handoff_packet === 'object') {
    receipt.handoff_packet_id = fitString(String(record.handoff_packet.id || ''), 64);
    if (record.handoff_packet_path) receipt.handoff_packet_path = fitString(String(record.handoff_packet_path), 384);
  }
  const hostVerification = record.verification && typeof record.verification === 'object' ? record.verification : null;
  const verification = hostVerification || result.verification;
  if (verification) {
    const checks = failedCommands(verification.checks || []).map(check => {
      const duplicate = failures.some(entry => entry.command === check.command && entry.exit_code === check.exit_code && entry.output_tail === check.output_tail);
      return duplicate ? { command: check.command, exit_code: check.exit_code } : check;
    });
    const outputTail = typeof verification.output === 'string' && verification.output.trim()
      ? fitString(verification.output.trim(), 300, true) : undefined;
    receipt.verification = { status: fitString(verification.status, 64),
      ...(verification.command ? { command: fitString(String(verification.command), 200) } : {}),
      ...(verification.exit_code !== undefined ? { exit_code: verification.exit_code } : {}),
      ...(verification.signal ? { signal: fitString(String(verification.signal), 32) } : {}),
      ...(verification.summary ?? (typeof verification === 'string' ? verification : undefined)
        ? { summary: fitString(verification.summary ?? (typeof verification === 'string' ? verification : undefined), 300) } : {}),
      ...(outputTail && verification.status !== 'passed' ? { output_tail: outputTail } : {}),
      ...(checks.length ? { checks } : {}) };
  }
  const rawUsage = result.usage ?? progress.token_usage;
  if (rawUsage) {
    const usage = normalizeUsage(rawUsage);
    if (Object.keys(usage).length) {
      const elapsedForTps = Number.isFinite(receipt.elapsed_sec) ? receipt.elapsed_sec
        : (record.started_at ? Math.max(0, (Date.now() - Date.parse(record.started_at)) / 1000) : null);
      const tps = outputTokensPerSec(usage, elapsedForTps)
        ?? (Number.isFinite(rawUsage.output_tokens_per_sec) ? rawUsage.output_tokens_per_sec : null);
      receipt.usage = {
        ...usage,
        cache_hit_ratio: cacheHitRatio(usage) ?? (Number.isFinite(rawUsage.cache_hit_ratio) ? rawUsage.cache_hit_ratio : undefined),
        ...(tps != null ? { output_tokens_per_sec: tps } : {}),
      };
      if (tps != null) receipt.tokens_per_sec = tps;
    }
  }
  const warnings = result.warnings ?? record.warnings;
  if (warnings?.length) receipt.warnings = (Array.isArray(warnings) ? warnings : [warnings]).slice(0, 3).map(w => fitString(String(w), 120));
  if (progress.stderr_tail && ['failed', 'interrupted', 'outcome_unknown'].includes(record.state)) {
    const tail = fitString(String(progress.stderr_tail), 400);
    if (receipt.partial_evidence && typeof receipt.partial_evidence === 'object') {
      receipt.partial_evidence = { ...receipt.partial_evidence, stderr_tail: tail };
    } else if (tail) {
      receipt.warnings = [...(receipt.warnings || []), `stderr: ${tail}`].slice(-3);
    }
  }
  if (record.error) receipt.error = fitString(String(record.error), 400);
  if (record.state === 'waiting_approval' && record.pending_approval) {
    const { id, kind, summary } = record.pending_approval;
    receipt.pending_approval = { id: fitString(id, 128), kind: fitString(kind, 64), summary: fitString(summary, 240) };
  }
  if (record.state === 'waiting_gemini') Object.assign(receipt, {
    pending_tool_call: record.pending_tool_call ?? pendingToolCalls(record)[0], ...replyFields(record),
  });
  const text = result.text || progress.last_message || '';
  receipt.text = '';
  const size = () => Buffer.byteLength(JSON.stringify(receipt));
  if (text.length <= RECEIPT_BYTES && size() + Buffer.byteLength(JSON.stringify(text)) - 2 <= RECEIPT_BYTES) {
    receipt.text = text;
    return receipt;
  }
  receipt.truncated = true;
  for (const key of ['touched_files', 'changed_files', 'warnings']) {
    if (size() <= RECEIPT_BYTES) break;
    delete receipt[key];
  }
  if (size() > RECEIPT_BYTES && receipt.verification) delete receipt.verification.checks;
  if (size() > RECEIPT_BYTES) delete receipt.failed_commands;
  receipt.text = fitString(text, RECEIPT_BYTES - size());
  return receipt;
}

export function toolReplyPath(directory, callId) {
  if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(callId)) throw new Error('Invalid tool call_id.');
  return join(directory, 'tool_replies', `${callId}.json`);
}

export function pendingToolCalls(record) {
  if (record?.state !== 'waiting_gemini') return [];
  const calls = Array.isArray(record.pending_tool_calls) ? record.pending_tool_calls : [record.pending_tool_call];
  return calls
    .filter((call) => typeof call?.call_id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(call.call_id));
}

export function buildReplyCommand(runId, callId) {
  runDirectory(runId);
  toolReplyPath('', callId);
  return `gempt reply-tool ${runId} ${callId} "<answer>"`;
}

export function replyFields(record) {
  const replies = pendingToolCalls(record).map(({ call_id }) => ({
    call_id: call_id, reply_command: buildReplyCommand(record.run_id, call_id),
  }));
  return replies.length ? { reply_command: replies[0].reply_command,
    ...(replies.length > 1 ? { reply_commands: replies } : {}) } : {};
}

export function normalizeRunIds(runIds) {
  const ids = [...new Set((typeof runIds === 'string' ? runIds.split(',') : runIds)
    .filter((id) => typeof id === 'string').map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) throw new Error('At least one run_id is required.');
  for (const id of ids) runDirectory(id);
  return ids;
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function formatWaitInvocation(args, env = process.env) {
  const shims = process.platform === 'win32' ? ['gempt-wait.cmd', 'gempt-wait.exe', 'gempt-wait'] : ['gempt-wait'];
  const onPath = (env.PATH || env.Path || '').split(delimiter).filter(Boolean).some((dir) =>
    shims.some((shim) => executable(join(dir, shim))));
  if (onPath && !['1', 'true', 'yes'].includes(env.GEMPT_DISABLE_WAIT_SHIM?.trim())) return `gempt-wait ${args}`;
  const nodeBin = resolveNodeExecutable({ env });
  if (process.platform === 'win32') {
    const shell = String(env.GEMPT_SHELL || '').trim().toLowerCase();
    if (shell === 'cmd') {
      const q = (text) => `"${text.replaceAll('"', '""')}"`;
      return `${q(nodeBin)} ${q(waitPath)} ${args}`;
    }
    const q = (text) => `'${text.replaceAll("'", "''")}'`;
    return `& ${q(nodeBin)} ${q(waitPath)} ${args}`;
  }
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  return `${quote(nodeBin)} ${quote(waitPath)} ${args}`;
}

export function buildWaitCommand(runIds, { waitAll = false, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const ids = normalizeRunIds(Array.isArray(runIds) ? runIds : String(runIds));
  const args = `--compact ${waitAll ? '--all ' : ''}${ids.join(',')}`;
  return formatWaitInvocation(args, env);
}

export function buildBoardWaitCommand(swarmId, { since = 0, mentionsOnly = true, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const cleanId = String(swarmId || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(cleanId)) {
    throw new Error(`Invalid swarm_id '${swarmId}'.`);
  }
  const parts = ['--compact', '--board', cleanId];
  const after = Math.max(0, Math.trunc(Number(since) || 0));
  if (after > 0) parts.push('--since', String(after));
  if (mentionsOnly === false) parts.push('--all-messages');
  return formatWaitInvocation(parts.join(' '), env);
}

export function nextPollDelay(previousMs, changed) {
  return changed || !previousMs ? 150 : Math.min(previousMs * 2, 600);
}

export const WARM_SESSION_TTL_MS = 5 * 60_000;
export const WARM_SESSION_CONTEXT_LIMIT = 120_000;
export const COLD_RESUME_CONTEXT_WARNING_TOKENS = 60_000;

export function journalEvidence(record, directory) {
  const turnId = turnOf(record);
  return turnId ? turnEvidence(join(directory, 'events.jsonl'), threadOf(record), turnId) : {};
}

export function rootRunTotals(records) {
  const totalByRoot = new Map();
  const roots = new Set(records.filter((run) => run.gpt_lead || run.parent_run_id).map((run) => run.root_run_id));
  for (const run of records) {
    if (!run.root_run_id || !roots.has(run.root_run_id)) continue;
    const group = totalByRoot.get(run.root_run_id) || { fresh_tokens: 0, turns: 0, helpers: new Map() };
    const usage = normalizeUsage([run.result?.usage, run.progress?.token_usage, run.usage]
      .find((value) => value && Object.keys(value).length));
    group.fresh_tokens += Math.max(0, (usage.input_tokens || 0) - (usage.cached_input_tokens || 0)) + (usage.output_tokens || 0);
    group.turns++;
    if (run.parent_run_id) {
      const key = run.swarm_agent || run.run_id;
      const prior = group.helpers.get(key);
      if (!prior || String(prior.created_at) < String(run.created_at)) group.helpers.set(key, run);
    }
    totalByRoot.set(run.root_run_id, group);
  }
  return new Map([...totalByRoot].map(([id, { fresh_tokens, turns, helpers }]) => {
    const latest = [...helpers.values()];
    return [id, { fresh_tokens, turns, helpers: helpers.size,
      active: latest.filter((run) => ACTIVE_STATES.has(run.state)).length,
      failed: latest.filter((run) => ['failed', 'interrupted', 'outcome_unknown'].includes(run.state)).length }];
  }));
}

export function runWithinRoot(record, root) {
  return !root || recordInWorkspace(record, [resolvePath(root)]);
}

function dispatchHostContext(config, sourceCwd, requestedCwd) {
  const source = readDispatchContext(config, sourceCwd);
  if (samePath(sourceCwd, requestedCwd)) return source;
  const requested = readDispatchContext(config, requestedCwd);
  return requested.recorded_at_ms || !source.conversation_id ? requested : source;
}

export function resolveDispatchHost(configPath, args, prior) {
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() || prior?.cwd;
  const sourceCwd = recordSourceCwd({ cwd, source_cwd: prior?.source_cwd }) || cwd;
  const context = cwd ? dispatchHostContext(configPath, sourceCwd, cwd) : {};
  const hostId = args.host_conversation_id?.trim() || prior?.host_conversation_id || context.conversation_id || null;
  const policyHost = sessionPolicyHost(args, prior, context.recorded_at_ms ? context.conversation_id : null);
  return { context, hostId, policyHost, sourceCwd };
}

export function checkRunPolicy(args, { configPath, sessionsDir, magpieConfigDir, env }) {
  const prior = args.session_id ? readJsonSafe(join(sessionsDir, `${validateSessionId(args.session_id)}.json`)) : null;
  const { policyHost } = resolveDispatchHost(configPath, args, prior);
  const cfg = resolveEffectiveConfig(readJsonSafe(configPath), policyHost);
  const qs = resolveQuotaWorkSplit(cfg, { configPath, magpieConfigDir, env, model: args?.model, cli: args?.cli });
  const mode = qs.effective;
  const check = checkWorkSplitDispatch(mode, 'gpt_run', args, {
    bypass: workSplitBypass(configPath, policyHost, mode),
  });
  return !check.allowed && qs.autoSuspended ? { allowed: false, reason: formatQuotaFallbackBanner(qs) } : check;
}

export function estimateSessionContextTokens(session, run, sessionsDir) {
  const turns = Object.values(session?.turn_details || {});
  const latest = turns.at(-1);
  const recorded = latest?.context_tokens ?? run?.progress?.context_tokens;
  if (Number.isSafeInteger(recorded) && recorded > 0) return recorded;
  if (run?.transport === 'app-server' && run?.run_id && sessionsDir) {
    try {
      const evTokens = journalEvidence(run, runDirectory(run.run_id, sessionsDir)).contextTokens;
      if (Number.isSafeInteger(evTokens) && evTokens > 0) return evTokens;
    } catch { /* fall through */ }
  }
  const latestUsage = normalizeUsage(latest?.usage || run?.result?.usage || run?.progress?.token_usage || {});
  if ((latestUsage.cached_input_tokens || 0) > 0 && Number.isFinite(latestUsage.input_tokens)) {
    return Math.max(0, latestUsage.input_tokens - latestUsage.cached_input_tokens) + (latestUsage.output_tokens || 0);
  }
  if (turns.length) {
    let tokens = 0;
    for (const turn of turns) {
      tokens += normalizeUsage(turn.usage || {}).total_tokens ?? Infinity;
      if (tokens >= WARM_SESSION_CONTEXT_LIMIT) return tokens;
    }
    return tokens;
  }
  return Number.isFinite(latestUsage.total_tokens) && latestUsage.total_tokens > 0 ? latestUsage.total_tokens : null;
}

export function canReuseSession(session, run, target, workSplit, allowUpgrade, sessionsDir, opts = /** @type {Record<string, any>} */ ({})) {
  const ttlMs = Number.isFinite(opts?.ttlMs) ? opts.ttlMs : WARM_SESSION_TTL_MS;
  const contextLimit = Number.isFinite(opts?.contextLimit) ? opts.contextLimit : WARM_SESSION_CONTEXT_LIMIT;
  if (!session || !run || !target || session.mode !== 'exec' || session.session_id !== run.session_id || session.worktree_path
      || session.workspace === 'share' || session.host_conversation_id !== run.host_conversation_id
      || !session.cwd || !samePath(session.cwd, run.cwd) || !nativeSessionId(session) || !runtimeCapabilities(session).resume
      || session.cli !== target.cli || session.model !== target.model || session.gateway !== target.gateway
      || Boolean(run.cua) !== Boolean(target.cua)
      || Date.now() - Date.parse(run.finished_at) > ttlMs) return false;
  if (workSplit === 'assist' && (session.access === 'change' || (!target.unrestrictedInspect
      && (session.sandbox !== 'read-only' || target.sandbox !== 'read-only')))) return false;
  if (!target.unrestrictedInspect && session.sandbox === 'workspace-write' && target.sandbox === 'danger-full-access') return false;
  if (!target.unrestrictedInspect && session.sandbox === 'read-only' && target.sandbox !== 'read-only' && !allowUpgrade) return false;
  const turns = Object.values(session.turn_details || {});
  const latest = turns.at(-1);
  if (latest?.run_id !== run.run_id || turns.some(turn => turn?.host_conversation_id !== run.host_conversation_id)) return false;
  const contextTokens = estimateSessionContextTokens(session, run, sessionsDir);
  if (contextTokens != null) return contextTokens < contextLimit;
  return true;
}

export function canAutoForkSession(session, run, target, sessionsDir, nowMsOrOpts = Date.now(), maybeOpts = /** @type {Record<string, any>} */ ({})) {
  const nowMs = typeof nowMsOrOpts === 'number' ? nowMsOrOpts : Date.now();
  const opts = (typeof nowMsOrOpts === 'object' && nowMsOrOpts) ? nowMsOrOpts : (maybeOpts || {});
  const ttlMs = Number.isFinite(opts?.ttlMs) ? opts.ttlMs : WARM_SESSION_TTL_MS;
  const contextLimit = Number.isFinite(opts?.contextLimit) ? opts.contextLimit : WARM_SESSION_CONTEXT_LIMIT;
  const allowRollbackFork = Boolean(opts?.allowRollbackFork);
  if (!session || !run || !target || session.mode !== 'exec' || session.session_id !== run.session_id
      || session.host_conversation_id !== run.host_conversation_id
      || !nativeSessionId(session) || runtimeCapabilities(session).fork !== true
      || Boolean(run.cua) !== Boolean(target.cua)
      || session.cli !== target.cli || session.model !== target.model || session.gateway !== target.gateway) return false;
  const finishedMs = Date.parse(run.finished_at || (allowRollbackFork ? run.updated_at : '') || '');
  if (!Number.isFinite(finishedMs) || nowMs - finishedMs > ttlMs || nowMs < finishedMs) return false;
  const contextTokens = estimateSessionContextTokens(session, run, sessionsDir);
  return contextTokens == null || contextTokens < contextLimit;
}

export function evaluateSessionLifecycle({
  prior = null,
  candidate = null,
  target = null,
  explicitSessionId = false,
  explicitFresh = false,
  workspace = 'inherit',
  workSplit = 'balanced',
  allowUpgrade = true,
  sessionsDir = '',
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const finishedMs = Date.parse(candidate?.finished_at || prior?.updated_at || '');
  const gapSec = Number.isFinite(finishedMs) ? Math.max(0, Math.round((nowMs - finishedMs) / 1000)) : null;
  const estCacheHot = gapSec !== null && gapSec * 1000 <= WARM_SESSION_TTL_MS;
  const priorContext = prior ? estimateSessionContextTokens(prior, candidate, sessionsDir) : null;
  const base = {
    gap_sec: gapSec,
    prior_run_id: candidate?.run_id || null,
    prior_session_id: prior?.session_id || candidate?.session_id || null,
    prior_context_tokens: priorContext,
    est_cache_hot: estCacheHot,
    cold_resume_warning: false,
  };
  if (explicitSessionId) {
    const coldWarning = Boolean(!estCacheHot && priorContext != null && priorContext >= COLD_RESUME_CONTEXT_WARNING_TOKENS);
    return {
      ...base,
      action: 'continue',
      reason: coldWarning ? 'explicit_resume_cold_ttl' : 'explicit_resume',
      cold_resume_warning: coldWarning,
    };
  }
  if (explicitFresh) return { ...base, action: 'fresh', reason: 'explicit_fresh' };
  if (!candidate || !prior) return { ...base, action: 'fresh', reason: 'no_recent_session' };
  if (!estCacheHot) return { ...base, action: 'fresh', reason: 'cold_ttl_expired' };
  if (target && (prior.cli !== target.cli || prior.model !== target.model)) {
    return { ...base, action: 'fresh', reason: 'model_or_cli_changed' };
  }
  if (priorContext != null && priorContext >= WARM_SESSION_CONTEXT_LIMIT) {
    return { ...base, action: 'fresh', reason: 'context_limit_exceeded' };
  }
  if (workspace === 'inherit' && target && canReuseSession(prior, candidate, target, workSplit, allowUpgrade, sessionsDir)) {
    const upgraded = prior.access === 'inspect' && target.access === 'change';
    return {
      ...base,
      action: 'continue',
      reason: upgraded ? 'warm_inspect_to_change_continue' : 'warm_reuse',
    };
  }
  if (target && canAutoForkSession(prior, candidate, target, sessionsDir, nowMs)) {
    const upgraded = prior.access === 'inspect' && target.access === 'change';
    return {
      ...base,
      action: 'fork',
      reason: workspace === 'share'
        ? 'warm_worktree_auto_fork'
        : (upgraded ? 'warm_inspect_to_change_fork' : 'warm_auto_fork'),
    };
  }
  return { ...base, action: 'fresh', reason: 'session_incompatible' };
}

export function buildAutoWarmFork(prior, candidate) {
  const forkId = nativeSessionId(prior);
  if (!forkId) return null;
  return {
    autoWarmFork: true,
    source: {
      cli: prior.cli || 'codex',
      model: prior.model,
      id: forkId,
      native_session_id: forkId,
      runtime_capabilities: { fork: true },
      ...(prior.cua === true || candidate?.cua === true ? { cua: true } : {}),
      ...(prior.cli === 'codex' ? { dynamic_board_tools: prior.codex_dynamic_board_tools === true } : {}),
    },
    parentRunId: candidate.run_id,
    parentWorker: null,
    prompt: null,
  };
}

export function resolveRunSessionDecision({
  prior, candidate, candidates, target, explicitSessionId, explicitFresh, workspace, workSplit, allowUpgrade, sessionsDir, forkOnly, autoWarmFork,
}) {
  const lifecycleCandidate = candidate || (candidates?.[0] || null);
  const lifecyclePrior = prior || (lifecycleCandidate ? readJsonSafe(join(sessionsDir, `${lifecycleCandidate.session_id}.json`)) : null);
  const decision = evaluateSessionLifecycle({
    prior: lifecyclePrior, candidate: lifecycleCandidate, target, explicitSessionId, explicitFresh,
    workspace, workSplit, allowUpgrade, sessionsDir,
  });
  if (!candidate && !explicitSessionId && decision.action !== 'fresh') return { ...decision, action: 'fresh', reason: 'session_incompatible' };
  if (forkOnly && autoWarmFork) return { ...decision, action: 'fork' };
  if (candidate && !forkOnly) return { ...decision, action: 'continue' };
  return decision;
}

export function recentExecRuns(sessions, hostId, cwd, readRunFn, {
  states = ['finished'],
  ttlMs = WARM_SESSION_TTL_MS,
  nowMs = Date.now(),
  limit = 40,
} = /** @type {Record<string, any>} */ ({})) {
  const runsDir = join(resolveSessionsDir(sessions), 'runs');
  if (!statSync(runsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const allowedStates = new Set(states);
  const latest = new Map();
  const cutoff = nowMs - ttlMs;
  const collect = (run) => {
    if (!run || !isValidSessionId(run.session_id) || run.host_conversation_id !== hostId || !run.cwd || !samePath(run.cwd, cwd)) return;
    const prior = latest.get(run.session_id);
    if (!prior || Date.parse(run.created_at) > Date.parse(prior.created_at)) latest.set(run.session_id, run);
  };
  let indexed = null;
  if (runStoreEnabled() && syncRunIndexWithDisk(sessions)) {
    indexed = listRecentHostRuns({
      sessionsDir: sessions,
      hostConversationId: hostId,
      states: [...allowedStates],
      sinceIso: new Date(cutoff).toISOString(),
      limit,
    });
  }
  if (Array.isArray(indexed)) {
    for (const run of indexed) collect(run);
  } else {
    for (const { id, stat } of stateEntries(sessions)) {
      if (stat?.mtimeMs < cutoff) continue;
      let run;
      try { run = readRunFn(id, sessions, { stat, readonly: true }); } catch { continue; }
      collect(run);
    }
  }
  return [...latest.values()].filter((run) => {
    if (run.source !== 'magpie_exec' || !allowedStates.has(run.state)) return false;
    if (run.remote_turn_unconfirmed || run.worktree_path) return false;
    if ((run.swarm_id || run.swarm_agent) && !run.implicit_swarm_worker) return false;
    const ts = Date.parse(run.finished_at || run.updated_at || '');
    return Number.isFinite(ts) && ts >= cutoff && ts <= nowMs;
  }).sort((left, right) =>
    Date.parse(right.finished_at || right.updated_at || right.created_at || '0')
    - Date.parse(left.finished_at || left.updated_at || left.created_at || '0'));
}

export function warmAttemptPlan(candidates, target, workspace, cliOfFn, economistDecision = null) {
  if (economistDecision?.mode === 'active') {
    const ckpt = economistDecision.checkpoint_run_id
      ? candidates.find((c) => c.run_id === economistDecision.checkpoint_run_id) || null : null;
    if (economistDecision.applied_action === 'continue' && ckpt) return [{ run: ckpt, forkOnly: false }, { run: null, forkOnly: false }];
    if (economistDecision.applied_action === 'fork' && ckpt) return [{ run: ckpt, forkOnly: true }, { run: null, forkOnly: false }];
    return [{ run: null, forkOnly: false }];
  }
  const matching = target ? candidates.filter(run => cliOfFn(run) === target.cli && run.model === target.model) : [];
  return [
    ...(workspace === 'inherit' ? matching.map(run => ({ run, forkOnly: false })) : []),
    ...matching.map(run => ({ run, forkOnly: true })),
    { run: null, forkOnly: false },
  ];
}

export async function tryDelegateDispatch(args, {
  env = process.env, configPath = args?.config_path, sessionsDir, magpieConfigDir, agent, waitSec = args?.wait_sec,
} = /** @type {Record<string, any>} */ ({})) {
  if (String(env?.GEMPT_DISABLE_IPC_DISPATCH || '').trim() === '1') return null;
  const resolvedConfig = resolveConfigPath(configPath || env?.GEMPT_CONFIG);
  const configDir = dirname(resolvedConfig);
  if (!existsSync(configDir)) return null;
  let candidates = [];
  try {
    candidates = readdirSync(configDir)
      .filter((name) => /^page-server-\d+\.ipc$/.test(name))
      .map((name) => {
        const full = join(configDir, name);
        const st = statSync(full, { throwIfNoEntry: false });
        return { full, mtimeMs: st?.mtimeMs || 0 };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return null;
  }
  const timeoutMs = Math.max(5000, ((Number(waitSec) || 0) + 15) * 1000);
  const resolvedSessions = sessionsDir || env?.GEMPT_SESSIONS_DIR
    ? resolveSessionsDir(sessionsDir || env?.GEMPT_SESSIONS_DIR) : undefined;
  for (const { full } of candidates) {
    const rec = readJsonSafe(full);
    if (!rec || rec.service !== 'gempt-magpie-plugin'
        || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535
        || typeof rec.token !== 'string' || !rec.token
        || !pidAlive(rec.pid)) {
      continue;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${rec.port}/api/internal/dispatch`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gempt-ipc-token': rec.token,
        },
        body: JSON.stringify({
          args,
          options: {
            configPath: resolvedConfig,
            ...(resolvedSessions ? { sessionsDir: resolvedSessions } : {}),
            ...(magpieConfigDir ? { magpieConfigDir } : {}),
            ...(agent ? { agent } : {}),
            ...(waitSec !== undefined ? { waitSec } : {}),
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const payload = await response.json();
        if (payload?.ok && payload.run) return payload.run;
        continue;
      }
      if ([400, 409, 422].includes(response.status)) {
        let message = `Resident dispatch failed with HTTP ${response.status}`;
        try {
          const errBody = await response.json();
          if (errBody?.error) message = String(errBody.error);
        } catch { /* ignore */ }
        throw runError(message, response.status);
      }
    } catch (error) {
      if (error?.status && [400, 409, 422].includes(error.status)) throw error;
    }
  }
  return null;
}

export function applyTerminal(record, turn, evidence = /** @type {Record<string, any>} */ ({})) {
  delete record.remote_turn_unconfirmed;
  delete record.worker_pid_exited;
  record.state = turn.status === 'completed' ? 'finished' : turn.status;
  record.finished_at = Number.isFinite(turn.completedAt) ? new Date(turn.completedAt * 1000).toISOString()
    : record.finished_at || new Date().toISOString();
  record.progress = { ...record.progress, phase: record.state, updated_at: record.finished_at };
  if (record.transport === 'app-server' && evidence.contextTokens !== undefined) {
    record.progress.context_tokens = evidence.contextTokens;
  }
  if (record.state === 'finished') {
    const text = turn.items?.filter((item) => item.type === 'agentMessage').map((item) => item.text).filter(Boolean).join('\n\n')
      || turn.text || evidence.text || record.result?.text || record.progress.last_message || '';
    record.result = { cli: record.cli || 'codex', model: record.model, ...record.result,
      transport: record.transport ?? record.result?.transport,
      applied_effort: record.applied_effort ?? record.result?.applied_effort ?? null,
      applied_read_only: record.applied_read_only ?? record.result?.applied_read_only ?? null,
      runtime_capabilities: runtimeCapabilities(record), native_session_id: nativeSessionId(record),
      runner_session_id: record.runner_session_id, session_id: record.session_id, codex_thread_id: threadOf(record), turn_id: turn.id,
      text, usage: evidence.usage ?? turn.usage ?? record.result?.usage ?? record.progress.token_usage ?? {} };
  } else {
    const turnError = typeof turn.error === 'string' ? turn.error : turn.error?.message;
    record.error = turnError || record.error || (record.cli || 'Codex') + ' turn ' + turn.status + '.';
  }
  return normalizeTerminalRecord(record, { finishedAt: record.finished_at });
}

export function validateDispatchInputs(args, { env = process.env, workflowParent = null, validateExecTimeoutSec, runError }) {
  if (typeof args.goal !== 'string' || !args.goal.trim()) throw new Error('goal is required and must be a non-empty string.');
  if (!args.swarm_id && !workflowParent && env.GEMPT_RUN_ID && env.GEMPT_SWARM_ID) {
    throw new Error('Use gempt board swarm add to dispatch a helper from a worker.');
  }
  const workspace = args.workspace || 'inherit';
  if (!['inherit', 'share'].includes(workspace)) throw new Error(`Invalid workspace: ${workspace}`);
  const isReadOnly = args.access === 'inspect' || args.sandbox === 'read-only';
  if (workspace === 'share' && isReadOnly) {
    throw runError("workspace='share' is not allowed with read-only access ('inspect'); use workspace='inherit' for read-only inspection.", 400);
  }
  if (args.cua !== undefined && typeof args.cua !== 'boolean') {
    throw runError('cua must be a boolean.', 400);
  }
  if (args.cua === true && isReadOnly) {
    throw runError("cua=true requires writable access ('change'); it cannot be used with access='inspect' or sandbox='read-only'.", 400);
  }
  if (args.output_schema !== undefined && args.output_schema !== null && (typeof args.output_schema !== 'object' || Array.isArray(args.output_schema))) {
    throw runError('output_schema must be a JSON Schema object.', 400);
  }
  const timeoutSec = validateExecTimeoutSec(args.timeout_sec);
  if (args.verify_cmd !== undefined && (typeof args.verify_cmd !== 'string' || !args.verify_cmd.trim())) {
    throw runError('verify_cmd must be a non-empty string.', 400);
  }
  if (args.max_verify_retries !== undefined && (!Number.isInteger(args.max_verify_retries) || args.max_verify_retries < 0 || args.max_verify_retries > 10)) {
    throw runError('max_verify_retries must be an integer between 0 and 10.', 400);
  }
  if (args.owned_paths !== undefined && (!Array.isArray(args.owned_paths) || args.owned_paths.some((path) => typeof path !== 'string' || !path.trim()))) {
    throw runError('owned_paths must be an array of non-empty path patterns.', 400);
  }
  return { workspace, isReadOnly, timeoutSec };
}

export function normalizeCompletedRunFields(record, usage) {
  if (usage && typeof usage === 'object') {
    record.usage = {
      ...usage,
      input_tokens: Number(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? 0) || 0,
      cached_input_tokens: Number(usage.cached_input_tokens ?? usage.cachedInputTokens ?? usage.cache_read_input_tokens ?? 0) || 0,
      output_tokens: Number(usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? 0) || 0,
    };
  }
  if (!record.workspace) record.workspace = record.worktree_path ? 'share' : 'inherit';
  if (!Number.isFinite(record.duration_ms)) {
    const startMs = Date.parse(record.started_at || record.created_at || '');
    const endMs = Date.parse(record.finished_at || '');
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) record.duration_ms = endMs - startMs;
  }
}
