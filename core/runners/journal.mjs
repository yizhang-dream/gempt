import { configuredStallLimits } from '../config.mjs';
import { deadlineForTimeout } from '../timeout.mjs';
import { cacheHitRatio, normalizeUsage, outputTokensPerSec } from '../token-usage.mjs';
import { canonicalizeTouchedPath } from '../touched-paths.mjs';
import { terminateProcessTree } from './detect.mjs';

export function extractTextOutput(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) {
    return value.map((entry) => extractTextOutput(entry)).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output === 'string') return value.output;
    if (value.content !== undefined) {
      const inner = extractTextOutput(value.content);
      if (inner) return inner;
    }
    if (typeof value.stdout === 'string' || typeof value.stderr === 'string') {
      return [value.stdout, value.stderr].filter((part) => typeof part === 'string' && part).join('\n');
    }
    if (typeof value.message === 'string') return value.message;
    if (value.error !== undefined) {
      const inner = extractTextOutput(value.error);
      if (inner) return inner;
    }
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNodeExecutable } from '../node-executable.mjs';
import { saveRun } from '../run-journal.mjs';

export class TurnInterrupted extends Error {}

const BOARD_MCP_PATH = fileURLToPath(new URL('../board-mcp.mjs', import.meta.url));

export function interruptMarkerPath(runDir) {
  return join(runDir, 'interrupt.flag');
}

export function markRunInterruptRequested(runDir) {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(interruptMarkerPath(runDir), `${new Date().toISOString()}\n`, 'utf8');
}

export function isRunInterruptRequested(runDir) {
  return existsSync(interruptMarkerPath(runDir));
}

export function createBoardMcpConfigFile({ runDir, ...options } = /** @type {Record<string, any>} */ ({})) {
  const spec = getBoardMcpSpec(options);
  if (!spec) return '';
  mkdirSync(runDir, { recursive: true });
  const mcpPath = join(runDir, 'board-mcp.json');
  const [command, ...args] = spec.command;
  const payload = {
    mcpServers: { gempt_board: { command, args, env: spec.environment } },
  };
  writeFileSync(mcpPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return mcpPath;
}

export function getBoardMcpSpec({ swarmId, swarmAgent, sessionsDir, configPath, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  if (!swarmId || !swarmAgent) return null;
  const nodeBin = resolveNodeExecutable({ env });
  return {
    type: 'local',
    command: [nodeBin, BOARD_MCP_PATH],
    environment: {
      GEMPT_SWARM_ID: String(swarmId),
      GEMPT_AGENT_NAME: String(swarmAgent),
      ...(env.GEMPT_RUN_ID?.trim() ? { GEMPT_RUN_ID: env.GEMPT_RUN_ID } : {}),
      ...(sessionsDir ? { GEMPT_SESSIONS_DIR: String(sessionsDir) } : {}),
      ...(configPath ? { GEMPT_CONFIG: String(configPath) } : {}),
    },
    enabled: true,
  };
}

export function createRunJournal({
  runFile,
  sessionId,
  cli,
  model,
  sandbox,
  timeoutSec,
  threadId = null,
  turnId = null,
  onIdentity,
  limits = undefined,
  maxFreshTokens = undefined,
  onGuard = undefined,
}) {
  const startMs = Date.now();
  const directory = dirname(runFile);
  const eventsPath = join(directory, 'events.jsonl');
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  const resolvedTurnId = turnId || `${cli}-turn-${randomUUID().slice(0, 8)}`;
  const resolvedThreadId = threadId || `${cli}-${randomUUID().slice(0, 12)}`;

  record.cli = cli;
  record.model = model;
  record.sandbox = sandbox;
  record.execution_timeout_sec = timeoutSec || null;
  record.deadline = deadlineForTimeout(timeoutSec, startMs);
  record.codex_thread_id = resolvedThreadId;
  record.runner_session_id = threadId || null;
  // resolvedThreadId can be a local journal correlation ID until the CLI reports its session.
  record.native_session_id = threadId || null;
  record.turn_id = resolvedTurnId;

  const resolvedLimits = limits ?? record.limits;
  const { stallWarningSec, stallFails, autoInterruptFails } = configuredStallLimits(resolvedLimits);
  const autoInterruptIdleSec = Number(resolvedLimits?.auto_interrupt_idle_sec);
  const parseRepeatLimit = (raw, fallback) => (raw != null && raw !== '' && Number.isFinite(Number(raw))
    ? Math.max(0, Math.trunc(Number(raw))) : fallback);
  const loopWarnRepeats = parseRepeatLimit(resolvedLimits?.loop_warn_repeats, 5);
  const loopInterruptRepeats = parseRepeatLimit(resolvedLimits?.loop_interrupt_repeats, 8);
  const resolvedMaxFreshTokens = maxFreshTokens ?? record.max_fresh_tokens;

  const progress = {
    phase: 'running',
    cli,
    thread_id: resolvedThreadId,
    turn_id: resolvedTurnId,
    last_message: '',
    recent_commands: [],
    touched_files: [],
    token_usage: {},
    consecutive_failed_commands: 0,
    consecutive_identical_commands: 0,
    last_progress_at: new Date(startMs).toISOString(),
    stall_warning: null,
    stall_warning_since: null,
    loop_warning: null,
  };

  const messages = new Map();
  const commands = new Map();
  const touched = new Set();
  let lastCommandSig = '';
  const countedCommandIds = new Set();
  let usage = {};
  let lastWrite = 0;
  let lastProgress = startMs;
  let lastProgressMessageId;
  let lastProgressMessage = '';
  let guardHandler = typeof onGuard === 'function' ? onGuard : null;
  let guardError = null;
  let finished = false;
  let idleTimer = null;

  const dispose = () => {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  };

  const save = (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 350) return;
    lastWrite = now;
    progress.updated_at = new Date(now).toISOString();
    saveRun(runFile, { ...record, session_id: sessionId, progress });
  };

  const updateStallWarning = () => {
    const count = progress.consecutive_failed_commands;
    const loopCount = progress.consecutive_identical_commands;
    const previous = progress.stall_warning;
    progress.loop_warning = loopWarnRepeats > 0 && loopCount >= loopWarnRepeats
      ? `Repeated identical command ${loopCount}x: ${lastCommandSig.slice(0, 120)}`
      : null;
    progress.stall_warning = stallFails > 0 && count >= stallFails
      ? `${count} consecutive failed commands`
      : progress.loop_warning
        ? progress.loop_warning
        : stallWarningSec > 0 && Date.now() - lastProgress >= stallWarningSec * 1000
          ? `No progress for at least ${stallWarningSec}s`
          : null;
    if (progress.stall_warning && !previous) {
      progress.stall_warning_since = new Date().toISOString();
    } else if (!progress.stall_warning && previous) {
      progress.stall_warning_since = null;
    }
    return previous !== progress.stall_warning;
  };

  const markProgress = () => {
    lastProgress = Date.now();
    progress.last_progress_at = new Date(lastProgress).toISOString();
  };

  const observeMessage = (id, text) => {
    if (!text || (id === lastProgressMessageId && text.length - lastProgressMessage.length < 32)) return;
    if (text === lastProgressMessage || text.trim().length < 32) return;
    lastProgressMessageId = id;
    lastProgressMessage = text;
    markProgress();
    updateStallWarning();
  };

  const triggerGuard = (err) => {
    if (guardError || finished) return;
    guardError = err;
    dispose();
    save(true);
    if (guardHandler) {
      try { guardHandler(err); } catch { /* Best effort guard notification. */ }
    } else if (record.runner_pid) {
      terminateProcessTree(record.runner_pid);
    }
  };

  const watchIntervalMs = stallWarningSec > 0
    ? Math.min(Math.max(50, Math.floor((stallWarningSec * 1000) / 4)), 15_000)
    : (Number.isFinite(autoInterruptIdleSec) && autoInterruptIdleSec > 0
      ? Math.min(Math.max(50, Math.floor((autoInterruptIdleSec * 1000) / 4)), 15_000)
      : 0);
  if (watchIntervalMs > 0) {
    idleTimer = setInterval(() => {
      if (finished || guardError) {
        dispose();
        return;
      }
      if (updateStallWarning()) save(true);
      if (Number.isFinite(autoInterruptIdleSec) && autoInterruptIdleSec > 0
          && Date.now() - lastProgress >= autoInterruptIdleSec * 1000) {
        triggerGuard(Object.assign(
          new Error(`Run stalled with no progress for at least ${autoInterruptIdleSec}s.`),
          { code: 'RUN_STALLED' },
        ));
      }
    }, watchIntervalMs);
    idleTimer.unref?.();
  }

  const emit = (method, params = /** @type {Record<string, any>} */ ({}), fields = /** @type {Record<string, any>} */ ({})) => {
    const line = JSON.stringify({
      method,
      params: {
        threadId: progress.thread_id,
        turnId: progress.turn_id,
        ...params,
      },
      ...fields,
    });
    appendFileSync(eventsPath, `${line}\n`, 'utf8');
  };

  const setIdentity = (nextThreadId, nextTurnId = progress.turn_id, runnerMeta) => {
    let changed = false;
    if (nextThreadId && nextThreadId !== record.runner_session_id) {
      record.codex_thread_id = progress.thread_id = String(nextThreadId);
      record.runner_session_id = String(nextThreadId);
      record.native_session_id = record.runner_session_id;
      changed = true;
    }
    if (nextTurnId && nextTurnId !== record.turn_id) {
      record.turn_id = progress.turn_id = String(nextTurnId);
      changed = true;
    }
    if (runnerMeta && typeof runnerMeta === 'object') {
      record.runner_meta = { ...(record.runner_meta || {}), ...runnerMeta };
      changed = true;
    }
    if (changed) {
      save(true);
      onIdentity?.(record.codex_thread_id, record.turn_id, record.sandbox, record.runner_session_id);
    }
  };

  const setRuntimeMeta = (meta = /** @type {Record<string, any>} */ ({})) => {
    for (const [key, field] of Object.entries({
      transport: 'transport', appliedEffort: 'applied_effort', appliedReadOnly: 'applied_read_only',
      forkMode: 'fork_mode', runtimeCapabilities: 'runtime_capabilities',
    })) {
      if (meta[key] !== undefined) record[field] = meta[key];
    }
    save(true);
    return meta;
  };

  const setRunnerPid = (pid) => {
    if (!Number.isSafeInteger(pid) || pid < 1) return;
    record.runner_pid = pid;
    save(true);
  };

  const appendDelta = (itemId, delta) => {
    if (typeof delta !== 'string' || !delta) return;
    const id = String(itemId || 'msg-1');
    const next = (messages.get(id) || '') + delta;
    messages.set(id, next);
    progress.last_message = next;
    observeMessage(id, next);
    emit('item/agentMessage/delta', { itemId: id, delta });
    save(false);
  };

  const completeMessage = (itemId, text) => {
    const clean = typeof text === 'string' ? text : '';
    if (!clean) return;
    const id = String(itemId || `msg-${messages.size + 1}`);
    messages.set(id, clean);
    progress.last_message = clean;
    observeMessage(id, clean);
    emit('item/completed', { item: { id, type: 'agentMessage', text: clean } });
    save(true);
  };

  const recordReasoning = (itemId, summaryText) => {
    const clean = String(summaryText || '').trim();
    if (!clean) return;
    const id = String(itemId || `reason-${Date.now()}`);
    emit('item/completed', { item: { id, type: 'reasoning', summary: [clean] } });
  };

  const recordCommand = (id, command, exitCode = null, output = '') => {
    const cmdId = String(id || `cmd-${commands.size + 1}`);
    const prev = commands.get(cmdId) || { command: '', exit_code: null, output: '' };
    const prevExitCode = prev.exit_code;
    const textOutput = extractTextOutput(output);
    const next = {
      command: String(command || prev.command || ''),
      exit_code: Number.isInteger(exitCode) ? exitCode : prev.exit_code,
      output: textOutput || prev.output || '',
    };
    commands.set(cmdId, next);
    const cmdSig = next.command.trim().replace(/\s+/g, ' ').slice(0, 300);
    if (cmdSig && !countedCommandIds.has(cmdId)) {
      countedCommandIds.add(cmdId);
      if (cmdSig === lastCommandSig) {
        progress.consecutive_identical_commands += 1;
      } else {
        lastCommandSig = cmdSig;
        progress.consecutive_identical_commands = 1;
      }
      updateStallWarning();
    }
    if (Number.isInteger(next.exit_code) && !Number.isInteger(prevExitCode)) {
      if (next.exit_code === 0) {
        if (progress.consecutive_failed_commands) markProgress();
        progress.consecutive_failed_commands = 0;
      } else {
        progress.consecutive_failed_commands += 1;
      }
      updateStallWarning();
    }
    progress.recent_commands = [...commands.values()].slice(-5);
    progress.command_count = commands.size;
    progress.failed_command_count = [...commands.values()].filter((c) => Number.isInteger(c.exit_code) && c.exit_code !== 0).length;
    emit('item/completed', {
      item: {
        id: cmdId,
        type: 'commandExecution',
        command: next.command,
        exitCode: next.exit_code,
        aggregatedOutput: next.output,
      },
    });
    save(true);
    if (autoInterruptFails > 0 && progress.consecutive_failed_commands >= autoInterruptFails && !guardError && !finished) {
      triggerGuard(Object.assign(
        new Error(`Run stalled after ${progress.consecutive_failed_commands} consecutive failed commands.`),
        { code: 'RUN_STALLED' },
      ));
    } else if (loopInterruptRepeats > 0 && progress.consecutive_identical_commands >= loopInterruptRepeats && !guardError && !finished) {
      triggerGuard(Object.assign(
        new Error(`Run interrupted by tool-loop detector after repeating identical command ${progress.consecutive_identical_commands}x: ${cmdSig.slice(0, 120)}`),
        { code: 'RUN_LOOP_DETECTED' },
      ));
    }
  };

  const recordStderr = (text) => {
    const clean = String(text || '').trim();
    if (!clean) return;
    const tail = clean.length > 4096 ? clean.slice(-4096) : clean;
    progress.stderr_tail = tail;
    emit('item/completed', { item: { id: `runner-stderr-${Date.now()}`, type: 'reasoning', summary: [`[stderr] ${tail}`] } });
    save(true);
  };

  const recordFiles = (id, paths) => {
    const fileCwd = record.worktree_path || record.cwd || null;
    const clean = (Array.isArray(paths) ? paths : [paths])
      .map((p) => canonicalizeTouchedPath(String(p || ''), { cwd: fileCwd }))
      .filter(Boolean);
    if (!clean.length) return;
    for (const p of clean) touched.add(p);
    progress.touched_files = [...touched].slice(-200);
    record.touched_files = [...touched];
    progress.consecutive_failed_commands = 0;
    progress.consecutive_identical_commands = 0;
    lastCommandSig = '';
    markProgress();
    updateStallWarning();
    emit('item/completed', {
      item: {
        id: String(id || `files-${Date.now()}`),
        type: 'fileChange',
        changes: clean.map((p) => ({ path: p })),
      },
    });
    save(true);
  };

  const messageUsage = new Map();
  const recordUsage = (raw, messageId) => {
    if (!raw || typeof raw !== 'object') return;
    const normalized = normalizeUsage(raw);
    if (!Object.keys(normalized).length) return;
    if (messageId) {
      messageUsage.set(messageId, normalized);
      usage = {};
      for (const tokens of messageUsage.values()) {
        for (const [key, count] of Object.entries(tokens)) usage[key] = (usage[key] ?? 0) + count;
      }
    } else {
      usage = { ...usage, ...normalized };
    }
    usage.cache_hit_ratio = cacheHitRatio(usage);
    const tps = outputTokensPerSec(usage, (Date.now() - startMs) / 1000);
    if (tps != null) usage.output_tokens_per_sec = tps;
    progress.token_usage = usage;
    emit('thread/tokenUsage/updated', {
      tokenUsage: {
        last: {
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          cachedInputTokens: usage.cached_input_tokens,
          cacheWriteInputTokens: usage.cache_write_tokens,
          totalTokens: usage.total_tokens,
          reasoningOutputTokens: usage.reasoning_tokens,
        },
      },
    }, { runUsage: usage });
    save(false);
    const freshIn = Math.max(0, (usage.input_tokens || 0) - (usage.cached_input_tokens || 0));
    if (!finished && !guardError && Number.isFinite(resolvedMaxFreshTokens) && resolvedMaxFreshTokens > 0 && freshIn >= resolvedMaxFreshTokens) {
      record.budget_guard = {
        triggered: true,
        limit_fresh_tokens: resolvedMaxFreshTokens,
        observed_fresh_tokens: freshIn,
        triggered_at: new Date().toISOString(),
      };
      triggerGuard(Object.assign(
        new Error(`Run exceeded fresh-token budget (${freshIn} >= ${resolvedMaxFreshTokens}); interrupted cleanly to protect quota. Resume or fork from this checkpoint if more work is needed.`),
        { code: 'FRESH_TOKEN_BUDGET_EXCEEDED', budget_guard: record.budget_guard },
      ));
    }
  };

  const finish = (status = 'completed', errorMessage = '') => {
    finished = true;
    dispose();
    progress.phase = status;
    emit('turn/completed', {
      turn: {
        id: progress.turn_id,
        status,
        ...(errorMessage ? { error: { message: errorMessage } } : {}),
      },
    });
    save(true);
  };

  save(true);
  emit('turn/started', {});
  onIdentity?.(record.codex_thread_id, record.turn_id, record.sandbox, record.runner_session_id);

  return {
    directory,
    record,
    progress,
    setIdentity,
    setRuntimeMeta,
    setRunnerPid,
    setGuardHandler: (fn) => { guardHandler = typeof fn === 'function' ? fn : null; },
    getGuardError: () => guardError,
    dispose,
    appendDelta,
    completeMessage,
    recordReasoning,
    recordCommand,
    recordStderr,
    recordFiles,
    recordUsage,
    finish,
    save,
    getThreadId: () => record.codex_thread_id,
    getRunnerSessionId: () => record.runner_session_id,
    getTurnId: () => record.turn_id,
    getText: () => [...messages.values()].map((v) => v.trim()).filter(Boolean).join('\n\n'),
    getCommands: () => [...commands.values()],
    getUsage: () => usage,
    getElapsedSec: () => (Date.now() - startMs) / 1000,
  };
}
