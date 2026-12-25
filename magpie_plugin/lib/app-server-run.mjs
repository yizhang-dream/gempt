import { controlResident } from './app-server-control.mjs';
import { commandAclMonitor } from './codex-diagnostics.mjs';
import { deadlineForTimeout, scheduleTimeout } from '../../core/timeout.mjs';
import { getBoardMcpSpec, TurnInterrupted } from '../../core/runners/journal.mjs';
import { cacheHitRatio, codexRequestContextTokens, normalizeUsage, outputTokensPerSec } from '../../core/token-usage.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join, resolve } from 'node:path';
import {
  approvalReply, ASK_GEMINI, connectAppServer, DEVELOPER_INSTRUCTIONS, PROVIDER,
  readAppServerState, readServerTurn, terminalTurn, SANDBOX_TYPES, SWARM_DEVELOPER_INSTRUCTIONS, TERMINAL_INTERRUPT_ERR, textInput,
} from './app-server-client.mjs';
import { runCancelRequested, saveRun, toolReplyPath } from '../../core/runs.mjs';
import { updateRunState } from '../../core/runs-io.mjs';
import { canonicalizeTouchedPath } from '../../core/worktrees.mjs';
import { configuredStallLimits, effectiveIsolation, getApprovalPolicy, readJsonSafe, resolveConfigPath } from '../../core/config.mjs';
import { CUA_DEVELOPER_INSTRUCTIONS } from '../../core/cua.mjs';
import { evaluateApproval, pendingApprovalRecord, readApprovalAllowlist, readApprovalDecision } from '../../core/approval-gate.mjs';
import { parseStructuredDiff } from './worktree-api.mjs';

export { TurnInterrupted };

const MAX_LIVE_DIFF_BYTES = 64 * 1024;
const MAX_LIVE_DIFF_FILES = 200;

function boundUtf8(text, maxBytes = MAX_LIVE_DIFF_BYTES) {
  if (typeof text !== 'string' || !text) return { text: '', truncated: false };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // Back off from any UTF-8 continuation bytes so we never slice mid-character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function parsePlainUnifiedFiles(diffText) {
  const files = [];
  let current = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('--- ')) {
      if (current) files.push(current);
      const oldPath = line.slice(4).trim().replace(/^a\//, '').replace(/\t.*$/, '');
      current = { path: oldPath === '/dev/null' ? '' : oldPath, status: oldPath === '/dev/null' ? 'added' : 'modified', added: 0, removed: 0 };
    } else if (line.startsWith('+++ ') && current) {
      const newPath = line.slice(4).trim().replace(/^b\//, '').replace(/\t.*$/, '');
      if (newPath === '/dev/null') current.status = 'deleted';
      else if (newPath) current.path = newPath;
    } else if (current) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) current.added += 1;
      else if (line.startsWith('-') && !line.startsWith('--- ')) current.removed += 1;
    }
  }
  if (current) files.push(current);
  return files.filter((entry) => entry.path);
}

/**
 * Parse a `turn/diff/updated` payload into a bounded `progress.live_diff` snapshot
 * capped to 64 KB raw preview and 200 file entries.
 */
export function parseLiveDiffSnapshot(params = /** @type {Record<string, any>} */ ({}), { maxBytes = MAX_LIVE_DIFF_BYTES, now = Date.now() } = /** @type {Record<string, any>} */ ({})) {
  const rawDiff = typeof params?.diff === 'string'
    ? params.diff
    : (typeof params?.patch === 'string' ? params.patch : '');
  let files = [];
  if (rawDiff.trim()) {
    const structured = parseStructuredDiff(rawDiff, { maxPatchBytes: 4096 });
    if (structured.length) {
      files = structured.slice(0, MAX_LIVE_DIFF_FILES).map((entry) => ({
        path: entry.path,
        status: entry.status || 'modified',
        added: Number(entry.added) || 0,
        removed: Number(entry.removed) || 0,
      }));
    } else {
      files = parsePlainUnifiedFiles(rawDiff).slice(0, MAX_LIVE_DIFF_FILES);
    }
  } else if (Array.isArray(params?.files)) {
    files = params.files
      .filter((entry) => entry && typeof entry.path === 'string' && entry.path.trim())
      .slice(0, MAX_LIVE_DIFF_FILES)
      .map((entry) => ({
        path: entry.path.trim(),
        status: typeof entry.status === 'string' && entry.status ? entry.status : 'modified',
        added: Number.isFinite(Number(entry.added)) ? Math.max(0, Math.trunc(Number(entry.added))) : 0,
        removed: Number.isFinite(Number(entry.removed)) ? Math.max(0, Math.trunc(Number(entry.removed))) : 0,
      }));
  }

  const bounded = boundUtf8(rawDiff, maxBytes);
  const total_added = files.reduce((sum, entry) => sum + entry.added, 0);
  const total_removed = files.reduce((sum, entry) => sum + entry.removed, 0);

  return {
    updated_at: new Date(now).toISOString(),
    files,
    raw_preview: bounded.text,
    truncated: bounded.truncated,
    total_added,
    total_removed,
  };
}

export async function runAppServer({ configPath, env, runFile, sessionId, onIdentity, prompt, cwd, model,
  effort, sandbox, networkAccess, requireExactSandbox, approvalPolicy, threadId, gatewayUrl, timeoutSec, maxFreshTokens = undefined, limits = undefined, sandboxUpgraded, interruptConfirmMs = 3000, platform = process.platform,
  sessionsDir, swarmId, swarmAgent, nativeFork, onForkMode, useBoardMcp, cua = false, extraMcpServers = null, outputSchema = null }) {
  const isSwarm = Boolean(swarmId && swarmAgent);
  const board = isSwarm ? await import('../../core/board-mcp.mjs') : null;
  const swarmTools = board?.BOARD_TOOLS.filter((tool) => tool.name !== 'board_ask').map((t) => ({ type: 'function', ...t })) || [];
  const isBoardTool = (name) => swarmTools.some((t) => t.name === name);
  const swarmHooks = [];
  const trackSwarmHook = (promise) => {
    const tracked = Promise.resolve(promise).catch(() => {});
    swarmHooks.push(tracked);
    tracked.finally(() => {
      const idx = swarmHooks.indexOf(tracked);
      if (idx >= 0) swarmHooks.splice(idx, 1);
    });
  };
  const start = Date.now();
  let deadline = deadlineForTimeout(timeoutSec, start);
  let pausedAt = null;
  let pausedMs = 0;
  let observeTurn;
  const observedTurn = new Promise((resolve) => { observeTurn = resolve; });
  const remaining = () => deadline === null ? Infinity : Math.max(1, Math.round(deadline * 1000 - (pausedAt ?? Date.now())));
  const directory = dirname(runFile);
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  const cacheSwarmId = swarmId || record.swarm_id;
  async function registerCache(threadId, parentThreadId, resume) {
    if (!state.proxy_port || !(parentThreadId || resume || cacheSwarmId)) return;
    const port = state.proxy_port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Codex proxy port.');
    const ipc = readJsonSafe(join(dirname(resolveConfigPath(configPath)), `page-server-${port}.ipc`));
    if (!ipc?.token || ipc.port !== port) throw new Error('Codex proxy registration unavailable.');
    const response = await fetch(`http://127.0.0.1:${port}/api/internal/cache-key`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(5000, remaining())),
      headers: { 'content-type': 'application/json', 'x-gempt-ipc-token': ipc.token },
      body: JSON.stringify({ threadId, parentThreadId, resume, runId: record.run_id, swarmId: cacheSwarmId, model }),
    });
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`Codex proxy registration failed (HTTP ${response.status}).`);
  }
  record.cli = 'codex';
  record.transport = 'app-server';
  record.applied_effort = null;
  record.applied_read_only = null;
  record.fork_mode ??= null;
  record.runtime_capabilities = { steer: true, interrupt: true, reconcile: true, fork: true };
  record.native_session_id = null;
  record.execution_timeout_sec = timeoutSec || null;
  record.deadline = deadline;
  let state = readAppServerState(configPath, env);
  if (state.managed_ipc) {
    const admission = await controlResident('admit', { run_id: record.run_id }, configPath);
    if (!admission.ok) {
      if (admission.diagnostic) throw Object.assign(new Error(admission.error), admission.diagnostic, { details: admission.diagnostic });
      throw Object.assign(new Error(admission.error), { status: admission.status });
    }
  }
  state = readAppServerState(configPath, env, { newTurn: true });
  const checkAcl = commandAclMonitor(state, platform);
  let aclError;
  let aclInterrupt;
  let guardError;
  let guardInterrupt;
  if (state.gateway_url?.replace(/\/+$/, '') !== gatewayUrl) {
    throw new Error('共享 codex app-server 的 Magpie 网关与 GemPT 配置不一致。');
  }
  const messages = new Map();
  const commands = new Map();
  const completedMcpCalls = new Set();
  const touched = new Set();
  const tools = new Map();
  const pendingApprovals = new Map();
  let usage = {};
  let usageBaseline;
  let boardToolErrors = 0;
  let lastWrite = 0;
  let usageFlush;
  let client;
  let acceptTurn = false;
  let turnStarted = false;
  let observedTurnId;
  let terminal;
  let confirmResolve;
  let complete;
  let fail;
  let completion = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  // The socket can close while a thread/turn RPC is still awaiting its response.
  completion.catch(() => {});
  const progress = { phase: 'connecting', thread_id: threadId || null, turn_id: null, last_message: '',
    recent_commands: [], touched_files: [], token_usage: {}, consecutive_failed_commands: 0,
    consecutive_identical_commands: 0, last_progress_at: new Date().toISOString(), stall_warning: null, loop_warning: null };
  const { stallWarningSec, stallFails, autoInterruptFails } = configuredStallLimits(limits);
  const parseRepeatLimit = (raw, fallback) => (raw != null && raw !== '' && Number.isFinite(Number(raw))
    ? Math.max(0, Math.trunc(Number(raw))) : fallback);
  const loopWarnRepeats = parseRepeatLimit(limits?.loop_warn_repeats, 5);
  const loopInterruptRepeats = parseRepeatLimit(limits?.loop_interrupt_repeats, 8);
  const countedLoopCmdIds = new Set();
  let lastLoopCmdSig = '';
  let lastProgress = Date.now();
  let lastMessage = '';
  let lastMessageId;
  function updateStallWarning() {
    const count = progress.consecutive_failed_commands;
    const loopCount = progress.consecutive_identical_commands;
    const previous = progress.stall_warning;
    progress.loop_warning = loopWarnRepeats > 0 && loopCount >= loopWarnRepeats
      ? `Repeated identical command ${loopCount}x: ${lastLoopCmdSig.slice(0, 120)}`
      : null;
    progress.stall_warning = count >= stallFails ? `${count} consecutive failed commands`
      : progress.loop_warning ? progress.loop_warning
      : Date.now() - lastProgress >= stallWarningSec * 1000 ? `No progress for at least ${stallWarningSec}s` : null;
    return previous !== progress.stall_warning;
  }
  function markProgress() {
    lastProgress = Date.now();
    progress.last_progress_at = new Date(lastProgress).toISOString();
  }
  function observeMessage(id, text) {
    if (!text || (id === lastMessageId && text.length - lastMessage.length < 32)) return;
    if (text === lastMessage || text.trim().length < 32) return;
    lastMessageId = id;
    lastMessage = text;
    markProgress();
    updateStallWarning();
  }
  function observeItem(entry) {
    if (entry.type === 'fileChange') {
      progress.consecutive_failed_commands = 0;
      progress.consecutive_identical_commands = 0;
      lastLoopCmdSig = '';
      markProgress();
    } else if (entry.type === 'agentMessage') {
      observeMessage(entry.id, entry.text);
    } else if (entry.type === 'mcpToolCall') {
      const callKey = entry.id || null;
      if (!callKey || !completedMcpCalls.has(callKey)) {
        if (callKey) completedMcpCalls.add(callKey);
        const failed = entry.status === 'failed' || Boolean(entry.error);
        if (failed) {
          progress.consecutive_failed_commands++;
        } else if (entry.status === 'completed') {
          progress.consecutive_failed_commands = 0;
          markProgress();
        }
      }
    } else if (entry.type === 'commandExecution') {
      const cmdSig = String(entry.command || commands.get(entry.id)?.command || '').trim().replace(/\s+/g, ' ').slice(0, 300);
      if (cmdSig && entry.id && !countedLoopCmdIds.has(entry.id)) {
        countedLoopCmdIds.add(entry.id);
        if (cmdSig === lastLoopCmdSig) progress.consecutive_identical_commands += 1;
        else { lastLoopCmdSig = cmdSig; progress.consecutive_identical_commands = 1; }
      }
      if (Number.isInteger(entry.exitCode) && !Number.isInteger(commands.get(entry.id)?.exit_code)) {
        if (entry.exitCode === 0) {
          if (progress.consecutive_failed_commands) markProgress();
          progress.consecutive_failed_commands = 0;
        } else progress.consecutive_failed_commands++;
      }
    }
    updateStallWarning();
    const count = progress.consecutive_failed_commands;
    const loopCount = progress.consecutive_identical_commands;
    const turnId = progress.turn_id || observedTurnId;
    if (autoInterruptFails > 0 && count >= autoInterruptFails && turnId && !terminal && !guardError && !aclError) {
      guardError = Object.assign(new Error(`Run stalled after ${count} consecutive failed commands.`), { code: 'RUN_STALLED' });
      guardInterrupt = interruptAndConfirm(client, { threadId: progress.thread_id, turnId });
      fail(guardError);
    } else if (loopInterruptRepeats > 0 && loopCount >= loopInterruptRepeats && turnId && !terminal && !guardError && !aclError) {
      guardError = Object.assign(new Error(`Run interrupted by tool-loop detector after repeating identical command ${loopCount}x: ${lastLoopCmdSig.slice(0, 120)}`), { code: 'RUN_LOOP_DETECTED' });
      guardInterrupt = interruptAndConfirm(client, { threadId: progress.thread_id, turnId });
      fail(guardError);
    }
  }
  let poll;
  let cancelTimeout;
  const armTimeout = () => {
    cancelTimeout?.();
    cancelTimeout = undefined;
    if (deadline === null || pausedAt !== null || terminal) return;
    cancelTimeout = scheduleTimeout(() => fail(new Error(`Codex turn timed out after ${timeoutSec}s.`)), remaining() / 1000);
  };
  const finishPause = () => {
    if (pausedAt === null) return;
    const deltaMs = Math.max(0, Date.now() - pausedAt);
    pausedAt = null;
    pausedMs += deltaMs;
    lastProgress += deltaMs;
    if (deadline !== null) deadline += deltaMs / 1000;
    record.waiting_since = null;
    record.waiting_gemini_sec = Math.round((pausedMs / 1000) * 1000) / 1000;
    record.deadline = deadline;
  };
  const notifyTerminal = (turn) => {
    terminal = turn;
    confirmResolve?.(turn);
  };
  const waitForTerminal = (ms, socketClient) => {
    if (terminal || ms <= 0) return Promise.resolve(terminal);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        confirmResolve = undefined;
        resolve(terminal);
      };
      const timer = setTimeout(done, ms);
      confirmResolve = done;
      socketClient?.onFailure?.(done);
    });
  };
  async function interruptAndConfirm(connection, params) {
    if (!connection || connection.disconnected) return false;
    try {
      await connection.request('turn/interrupt', params);
      if (!terminal) await waitForTerminal(interruptConfirmMs, connection);
    } catch (error) {
      const inactive = !connection.disconnected && error.rpcError && TERMINAL_INTERRUPT_ERR.test(error.message);
      if (inactive) {
        try {
          const ended = await readServerTurn(connection, params.threadId, params.turnId);
          if (terminalTurn(ended)) notifyTerminal(ended);
        } catch { /* A missing snapshot does not confirm a terminal status. */ }
      }
      return Boolean(inactive);
    }
    return false;
  }

  const save = (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 500) return false;
    clearTimeout(usageFlush);
    usageFlush = undefined;
    lastWrite = now;
    progress.updated_at = new Date(now).toISOString();
    const next = { ...record, session_id: sessionId, progress };
    if (record.pending_approval || record.approval_history) {
      updateRunState(runFile, (latest) => {
        if (next.pending_approval && latest.last_approval_decision?.id === next.pending_approval.id) return latest;
        return { ...latest, ...next };
      });
    } else saveRun(runFile, next);
    return true;
  };
  const identity = (id, turnId = progress.turn_id) => {
    if (id === record.native_session_id && turnId === progress.turn_id) return;
    record.native_session_id = record.codex_thread_id = progress.thread_id = id;
    record.turn_id = progress.turn_id = turnId;
    if (turnId) record.applied_effort = effort ?? null;
    save(true);
    onIdentity(id, turnId, record.sandbox);
  };
  const pendingChanged = () => {
    const pending = tools.values().next().value;
    const pendingApproval = pendingApprovals.values().next().value;
    const isPaused = Boolean(pending || pendingApproval);
    if (isPaused && pausedAt === null) {
      pausedAt = Date.now();
      cancelTimeout?.();
      cancelTimeout = undefined;
      record.waiting_since = new Date(pausedAt).toISOString();
    } else if (!isPaused && pausedAt !== null) {
      finishPause();
      armTimeout();
    }
    record.pending_tool_call = pending || null;
    record.pending_approval = pendingApproval || null;
    if (tools.size > 1) record.pending_tool_calls = [...tools.values()];
    else delete record.pending_tool_calls;
    progress.phase = record.state = pendingApproval ? 'waiting_approval' : pending ? 'waiting_gemini' : 'running';
    save(true);
  };
  const item = (entry) => {
    if (entry.type === 'agentMessage') {
      messages.set(entry.id, entry.text);
      progress.last_message = entry.text;
    } else if (entry.type === 'commandExecution') {
      commands.set(entry.id, { command: entry.command, exit_code: entry.exitCode ?? null,
        output: entry.aggregatedOutput || '' });
      progress.recent_commands = [...commands.values()].slice(-5);
      progress.command_count = commands.size;
      progress.failed_command_count = [...commands.values()].filter((c) => Number.isInteger(c.exit_code) && c.exit_code !== 0).length;
    } else if (entry.type === 'fileChange') {
      for (const change of entry.changes) {
        const canonical = canonicalizeTouchedPath(change.path, { cwd });
        if (canonical) touched.add(canonical);
      }
      progress.touched_files = [...touched].slice(-200);
      if (touched.size) record.touched_files = [...touched];
    } else if (entry.type === 'mcpToolCall') {
      const label = [entry.server, entry.tool].filter(Boolean).join('.');
      if (label) {
        progress.last_mcp_tool = {
          id: entry.id || null,
          server: entry.server || null,
          tool: entry.tool || null,
          status: entry.status || null,
        };
      }
    }
  };

  const onEvent = ({ method, params = /** @type {Record<string, any>} */ ({}), id, ...extra }) => {
    if (method === 'turn/diff/updated' && id === undefined) {
      const diffThread = params.threadId ?? params.conversationId;
      const diffTurn = params.turnId ?? params.turn?.id;
      const threadMatches = !progress.thread_id || !diffThread || diffThread === progress.thread_id;
      const turnMatches = !diffTurn || !progress.turn_id || diffTurn === progress.turn_id;
      if (acceptTurn && threadMatches && turnMatches) {
        const snapshot = parseLiveDiffSnapshot(params);
        if (snapshot.files.length || snapshot.raw_preview) {
          snapshot.files = snapshot.files.map((entry) => ({
            ...entry,
            path: canonicalizeTouchedPath(entry.path, { cwd }) || entry.path,
          }));
          progress.live_diff = snapshot;
          for (const entry of snapshot.files) {
            const canonical = canonicalizeTouchedPath(entry.path, { cwd });
            if (canonical) touched.add(canonical);
          }
          progress.touched_files = [...touched].slice(-200);
          if (touched.size) record.touched_files = [...touched];
          markProgress();
          updateStallWarning();
          save();
        }
      }
      return;
    }
    // Shared codex app-server broadcasts thread/started to all clients. Never overwrite
    // progress.thread_id from broadcasts — bind strictly from thread/start|resume RPC response.
    if (method === 'thread/started') {
      if (!progress.thread_id || params.thread?.id !== progress.thread_id) return;
      appendFileSync(join(directory, 'events.jsonl'), JSON.stringify({ method, params, id, ...extra }) + '\n');
      return;
    }
    const eventThread = params.threadId ?? params.conversationId;
    if (progress.thread_id && eventThread && eventThread !== progress.thread_id) {
      if (id !== undefined) client.reject(id);
      return;
    }
    const related = eventThread === progress.thread_id;
    const eventTurn = params.turnId ?? params.turn?.id;
    const sameTurn = !eventTurn || !progress.turn_id || eventTurn === progress.turn_id;
    if (acceptTurn && related && sameTurn && eventTurn) {
      if (method === 'turn/started' || method === 'turn/completed'
          || (id !== undefined && method === 'item/tool/call'
            && (params.tool === 'ask_gemini' || isBoardTool(params.tool)))) {
        observedTurnId = eventTurn;
        observeTurn(eventTurn);
      }
      if (method === 'turn/completed') notifyTerminal(params.turn);
    }
    if (acceptTurn && related && sameTurn && method === 'thread/tokenUsage/updated') {
      const last = normalizeUsage(params.tokenUsage.last);
      const total = normalizeUsage(params.tokenUsage.total);
      progress.context_tokens = codexRequestContextTokens(last);
      if (Object.keys(total).length) {
        // Codex totals are thread-wide. Exclude history already charged to a parent or earlier turn.
        usageBaseline ??= Object.fromEntries(Object.entries(total).map(([key, value]) =>
          [key, threadId || record.fork_mode === 'native' ? Math.max(0, value - (last[key] ?? 0)) : 0]));
        usage = Object.fromEntries(Object.entries(total).map(([key, value]) => [key, Math.max(0, value - (usageBaseline[key] ?? 0))]));
      } else {
        for (const [key, value] of Object.entries(last)) usage[key] = (usage[key] ?? 0) + value;
      }
      usage.cache_hit_ratio = cacheHitRatio(usage);
      extra.runUsage = usage;
      const freshIn = Math.max(0, (usage.input_tokens || 0) - (usage.cached_input_tokens || 0));
      if (!terminal && !guardError && Number.isFinite(maxFreshTokens) && maxFreshTokens > 0 && freshIn >= maxFreshTokens) {
        const activeTurnId = eventTurn || progress.turn_id || observedTurnId;
        record.budget_guard = {
          triggered: true,
          limit_fresh_tokens: maxFreshTokens,
          observed_fresh_tokens: freshIn,
          triggered_at: new Date().toISOString(),
        };
        guardError = Object.assign(
          new Error(`Run exceeded fresh-token budget (${freshIn} >= ${maxFreshTokens}); interrupted cleanly to protect quota. Resume or fork from this checkpoint if more work is needed.`),
          { code: 'FRESH_TOKEN_BUDGET_EXCEEDED', budget_guard: record.budget_guard },
        );
        save(true);
        if (eventThread && activeTurnId) {
          guardInterrupt = interruptAndConfirm(client, { threadId: eventThread, turnId: activeTurnId });
        }
        fail(guardError);
      }
    }
    appendFileSync(join(directory, 'events.jsonl'), JSON.stringify({ method, params, id, ...extra }) + '\n');
    if (id !== undefined) {
      if (!acceptTurn || !related || !sameTurn || terminal) {
        client.reject(id);
      } else if (method === 'item/tool/call') {
        if (params.tool === 'ask_gemini' && /^[A-Za-z0-9_-]{1,200}$/.test(params.callId)) {
          identity(params.threadId, params.turnId);
          tools.set(id, { call_id: params.callId, tool: 'ask_gemini',
            arguments: params.arguments, requested_at: new Date().toISOString() });
          pendingChanged();
          if (isSwarm) {
            trackSwarmHook((async () => {
              const { getWorker, postBoardMessage } = await import('../../core/swarm-bus.mjs');
              const owner = record.parent_run_id ? (await getWorker(swarmId, swarmAgent, { sessionsDir }))?.added_by : null;
              const q = String(params.arguments?.question || '').trim() || 'Needs coordinator input.';
              const ctxLine = params.arguments?.context ? `\n\nContext: ${String(params.arguments.context).trim()}` : '';
              const mediaLines = Array.isArray(params.arguments?.media_paths)
                ? params.arguments.media_paths.filter(Boolean).map((p) => `\nScreenshot: ${p} | ask_gemini attachment`).join('')
                : '';
              await postBoardMessage(swarmId, {
                from: swarmAgent,
                kind: 'question',
                text: `@${owner || 'coordinator'} ${q}${ctxLine}${mediaLines}`,
                meta: {
                  call_id: params.callId,
                  run_id: record.run_id,
                  reason: params.arguments?.reason || 'clarification',
                },
              }, { sessionsDir, workerTurn: { name: swarmAgent, runId: record.run_id }, parkForReply: true });
            })());
          }
        } else if (isBoardTool(params.tool)) {
          identity(params.threadId, params.turnId);
          trackSwarmHook((async () => {
            try {
              const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
              const result = await board.handleBoardMcpTool(params.tool, toolArgs, env, {
                swarmId, agentName: swarmAgent, sessionsDir, configPath, runId: record.run_id,
              });
              const payload = JSON.parse(result.content[0].text);
              if (params.tool === 'board_post') {
                payload.seq = payload.message.seq;
                payload.mentions = payload.message.mentions;
              }
              if (!client.disconnected) {
                client.reply(id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(payload) }] });
              }
            } catch (toolErr) {
              boardToolErrors += 1;
              if (!client.disconnected) {
                client.reply(id, { success: false, contentItems: [{ type: 'inputText', text: String(toolErr?.message || toolErr) }] });
              }
            }
          })());
        } else client.reply(id, { success: false, contentItems: [{ type: 'inputText', text: 'Unsupported tool.' }] });
      } else if (method === 'mcpServer/elicitation/request') {
        markProgress();
        client.reply(id, { action: 'decline', content: null });
      } else {
        const cfg = readJsonSafe(resolveConfigPath(configPath));
        const gatePolicy = getApprovalPolicy(cfg);
        const isApprovalMethod = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval';
        if (isApprovalMethod && gatePolicy !== 'auto') {
          const isCmd = method === 'item/commandExecution/requestApproval';
          const paths = [params.path, ...(Array.isArray(params.changes)
            ? params.changes.flatMap((change) => [change?.path, change?.move_path])
            : Object.keys(params.changes || {}))].filter((path) => typeof path === 'string');
          const command = params.command ?? params.parsedCmd ?? '';
          const operation = {
            kind: isCmd ? 'command' : 'file_write',
            command: isCmd ? command : '',
            path: paths[0] || '',
            paths,
            ownedPaths: record.owned_paths,
            cwd: params.cwd || cwd, sessionId,
            additionalPermissions: params.additionalPermissions,
            networkApprovalContext: params.networkApprovalContext,
            reason: params.reason,
          };
          const allowlist = readApprovalAllowlist({ sessionsDir, sessionId, cwd: operation.cwd });
          const evaluation = evaluateApproval({ policy: gatePolicy, operation, allowlist });
          if (evaluation.action === 'require_approval') {
            identity(params.threadId || progress.thread_id, params.turnId || progress.turn_id);
            pendingApprovals.set(id, pendingApprovalRecord(operation, evaluation.classification));
            pendingChanged();
            return;
          }
        }
        const approval = approvalReply(method, params, sandbox);
        if (approval) client.reply(id, approval);
        else client.reject(id);
      }
      return;
    }
    if (!acceptTurn || !related || !sameTurn) return;
    if (!terminal && !aclError && eventTurn && eventTurn === (progress.turn_id || observedTurnId)) {
      if (method === 'item/commandExecution/outputDelta') {
        aclError = checkAcl(params.itemId, params.delta, false, eventThread, eventTurn);
      } else if (method === 'item/completed' && params.item?.type === 'commandExecution') {
        aclError = checkAcl(params.item.id, params.item.aggregatedOutput, true, eventThread, eventTurn);
      }
      if (aclError) {
        aclInterrupt = interruptAndConfirm(client, { threadId: eventThread, turnId: eventTurn });
        fail(aclError);
      }
    }
    switch (method) {
      case 'turn/started':
        if (pausedAt === null) progress.phase = 'running';
        identity(params.threadId, eventTurn);
        break;
      case 'turn/completed':
        finishPause();
        cancelTimeout?.();
        cancelTimeout = undefined;
        identity(params.threadId, eventTurn);
        tools.clear();
        pendingApprovals.clear();
        record.state = 'running';
        record.pending_tool_call = null;
        record.pending_approval = null;
        delete record.pending_tool_calls;
        progress.phase = terminal.status;
        save(true);
        complete(terminal);
        break;
      case 'serverRequest/resolved':
        if (tools.delete(params.requestId) || pendingApprovals.delete(params.requestId)) pendingChanged();
        break;
      case 'item/started':
      case 'item/completed':
        if (method === 'item/started' && params.item?.type === 'mcpToolCall') {
          if (progress.consecutive_failed_commands === 0) markProgress();
          updateStallWarning();
        } else if (method === 'item/completed') observeItem(params.item);
        item(params.item);
        save(true);
        break;
      case 'item/mcpToolCall/progress':
        markProgress();
        updateStallWarning();
        save();
        break;
      case 'item/agentMessage/delta': {
        const text = (messages.get(params.itemId) || '') + params.delta;
        messages.set(params.itemId, text);
        progress.last_message = text;
        observeMessage(params.itemId, text);
        save();
        break;
      }
      case 'thread/tokenUsage/updated': {
        const startMs = Date.parse(record.started_at || '') || Date.now();
        const activeElapsedSec = Math.max(0, (Date.now() - startMs - pausedMs - (pausedAt === null ? 0 : Date.now() - pausedAt)) / 1000);
        const tps = outputTokensPerSec(usage, activeElapsedSec);
        progress.token_usage = tps != null ? { ...usage, output_tokens_per_sec: tps } : usage;
        if (!save() && !usageFlush) usageFlush = setTimeout(() => save(true), 500 - (Date.now() - lastWrite));
        break;
      }
    }
  };

  function finishTurn(turn) {
    const beforeMcp = JSON.stringify(progress.last_mcp_tool ?? null);
    const beforeTouched = touched.size;
    const beforeCommands = commands.size;
    let replayedProgressItem = false;
    for (const entry of turn.items || []) {
      item(entry);
      if (entry?.type === 'mcpToolCall' || entry?.type === 'commandExecution' || entry?.type === 'fileChange') {
        replayedProgressItem = true;
      }
    }
    if (replayedProgressItem || JSON.stringify(progress.last_mcp_tool ?? null) !== beforeMcp
        || touched.size !== beforeTouched || commands.size !== beforeCommands) {
      save(true);
    }
    if (turn.status === 'interrupted') throw new TurnInterrupted('Codex turn interrupted.');
    if (turn.status !== 'completed') throw new Error(turn.error?.message || `Codex turn ${turn.status}.`);
    const text = [...messages.values()].map((value) => value.trim()).filter(Boolean).join('\n\n');
    if (!text) throw new Error('Codex finished without an assistant message.');
    return { forkMode: record.fork_mode, threadId: progress.thread_id, turnId: progress.turn_id, sandbox: record.sandbox,
      nativeSessionId: record.native_session_id, transport: record.transport, appliedEffort: record.applied_effort,
      appliedReadOnly: record.applied_read_only, runtimeCapabilities: record.runtime_capabilities,
      boardToolMode: record.board_tool_mode, boardToolErrors,
      text, elapsedSec: (Date.now() - start) / 1000, commands: [...commands.values()],
      ...(touched.size ? { touched_files: [...touched] } : {}), usage,
      contextTokens: progress.context_tokens };
  }

  save(true);
  try {
    client = await connectAppServer(state, onEvent);
    client.onFailure(fail);
    const extraServers = extraMcpServers && typeof extraMcpServers === 'object' && !Array.isArray(extraMcpServers)
      ? Object.fromEntries(Object.entries(extraMcpServers).filter(([k, v]) => typeof k === 'string' && k && v && typeof v === 'object'))
      : null;
    const startMcpServers = extraServers && Object.keys(extraServers).length ? extraServers : null;
    const cuaActive = Boolean(cua || startMcpServers?.cua_driver);
    const developerInstructions = [
      DEVELOPER_INSTRUCTIONS,
      isSwarm ? SWARM_DEVELOPER_INSTRUCTIONS : '',
      cuaActive ? CUA_DEVELOPER_INSTRUCTIONS : '',
    ].filter(Boolean).join('\n');
    const dynamicTools = isSwarm ? [ASK_GEMINI, ...swarmTools] : [ASK_GEMINI];
    const common = { cwd, model, modelProvider: PROVIDER, sandbox, approvalPolicy, developerInstructions };
    // Fork and resume inherit dynamic tools. A child of a solo thread needs its own board MCP identity.
    const spec = useBoardMcp && getBoardMcpSpec({ swarmId, swarmAgent, sessionsDir, configPath, env });
    const inheritedMcpServers = {
      ...(startMcpServers || {}),
      ...(spec ? { gempt_board: { command: spec.command[0], args: spec.command.slice(1), env: spec.environment } } : {}),
    };
    const withMcpServers = (base, servers) => (servers && Object.keys(servers).length
      ? { ...base, config: { ...(base.config || {}), mcp_servers: servers } }
      : base);
    const startParams = withMcpServers(common, startMcpServers);
    const inherited = withMcpServers(common, inheritedMcpServers);
    const sandboxTypes = Object.values(SANDBOX_TYPES);
    const fold = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    function confirmedSandbox(thread) {
      const actual = sandboxTypes.indexOf(thread.sandbox?.type);
      const requested = sandboxTypes.indexOf(SANDBOX_TYPES[sandbox]);
      if (!thread.cwd || fold(thread.cwd) !== fold(cwd) || actual < 0 || actual > requested
          || ((requireExactSandbox || sandboxUpgraded) && actual !== requested) || thread.modelProvider !== PROVIDER) {
        throw new Error('Codex app-server did not confirm the requested workspace, sandbox and Magpie provider.');
      }
      return actual;
    }
    let thread;
    let usedFreshStart = false;
    if (nativeFork) {
      try {
        // Dynamic tools are persisted with the parent. ThreadForkParams does not accept dynamicTools.
        thread = await client.request('thread/fork', { ...inherited, threadId: nativeFork.id, excludeTurns: true }, deadline === null ? undefined : remaining());
        if (!thread?.thread?.id || thread.thread.id === nativeFork.id) throw new Error('Missing child thread identity.');
        confirmedSandbox(thread);
        if (thread.model && thread.model !== model) throw new Error('Fork model mismatch.');
        record.fork_mode = 'native';
        prompt = nativeFork.prompt;
      } catch (err) {
        if (err.details?.code) throw err;
        record.fork_mode = 'summary_fallback';
        thread = null;
      }
    }
    if (nativeFork) await onForkMode?.(record.fork_mode);
    if (!thread) {
      if (threadId) {
        try {
          thread = await client.request('thread/resume', { ...inherited, threadId, excludeTurns: true }, deadline === null ? undefined : remaining());
        } catch (resumeErr) {
          if (resumeErr && typeof resumeErr === 'object'
              && /no session found|session not found|thread not found/i.test(String(resumeErr.message || resumeErr))) {
            resumeErr.resumeThreadMissing = true;
          }
          throw resumeErr;
        }
      } else {
        usedFreshStart = true;
        thread = await client.request('thread/start', { ...startParams, dynamicTools, allowProviderModelFallback: false }, deadline === null ? undefined : remaining());
      }
    }
    if (threadId && thread.thread.id !== threadId) throw new Error('Codex returned a different thread on resume.');
    const actual = confirmedSandbox(thread);
    const parentThreadId = nativeFork && record.fork_mode === 'native' ? nativeFork.id : null;
    await registerCache(thread.thread.id, parentThreadId, Boolean(threadId));
    record.sandbox = Object.keys(SANDBOX_TYPES)[actual];
    record.applied_read_only = record.sandbox === 'read-only' ? 'os_sandbox' : null;
    Object.assign(record, effectiveIsolation(record.access, record.sandbox, record.applied_read_only));
    record.model = model;
    record.board_tool_mode = !isSwarm ? 'none' : (usedFreshStart ? 'dynamic' : (spec ? 'mcp' : 'dynamic'));
    record.board_capable = record.board_tool_mode !== 'none';
    if (sandboxUpgraded) record.sandbox_upgraded = true;
    identity(thread.thread.id);

    if (isSwarm && runCancelRequested(runFile)) throw new TurnInterrupted('Run cancelled.');
    acceptTurn = true;
    let cancellationRequested = false;
    poll = setInterval(() => {
      if (client.disconnected) return;
      if (progress.turn_id && !terminal && pausedAt === null && updateStallWarning()) save(true);
      if (isSwarm && progress.turn_id && !terminal && !cancellationRequested && runCancelRequested(runFile)) {
        cancellationRequested = true;
        const params = { threadId: progress.thread_id, turnId: progress.turn_id };
        void interruptAndConfirm(client, params).finally(() => {
          if (!terminal) cancellationRequested = false;
        });
      }
      for (const [id, pending] of pendingApprovals) {
        const decided = readApprovalDecision(directory, pending.id);
        if (!decided) continue;
        const settled = updateRunState(runFile, (latest) => latest);
        record.approval_history = settled.approval_history;
        record.last_approval_decision = settled.last_approval_decision;
        client.reply(id, { decision: decided.decision === 'deny' ? 'decline' : 'accept' });
        pendingApprovals.delete(id);
        pendingChanged();
      }
      for (const [id, pending] of tools) try {
        const reply = JSON.parse(readFileSync(toolReplyPath(directory, pending.call_id), 'utf8'));
        if (typeof reply.answer !== 'string' || typeof reply.success !== 'boolean') throw new Error('Invalid ask_gemini reply.');
        client.reply(id, { success: reply.success, contentItems: [{ type: 'inputText', text: reply.answer }] });
        tools.delete(id);
        pendingChanged();
        if (isSwarm && !tools.size) {
          trackSwarmHook((async () => {
            const { updateWorker } = await import('../../core/swarm-bus.mjs');
            await updateWorker(swarmId, swarmAgent, { state: 'working', parked_on: null },
              { sessionsDir, expectedState: 'waiting_reply', expectedRun: record.run_id });
          })());
        }
      } catch (err) {
        if (!['ENOENT', 'EPERM', 'EBUSY'].includes(err.code)) {
          fail(err);
          return;
        }
      }
    }, 100);
    armTimeout();
    // A matching turn event proves start even when the RPC acknowledgement is delayed.
    // The short RPC timer can only fail startup before that proof arrives.
    const sandboxPolicy = { type: SANDBOX_TYPES[sandbox] };
    if (networkAccess && (sandbox === 'workspace-write' || sandbox === 'read-only')) sandboxPolicy.networkAccess = true;
    turnStarted = true;
    const acknowledgement = client.request('turn/start', { threadId: progress.thread_id, input: textInput(prompt), model, effort,
      cwd, approvalPolicy, sandboxPolicy, ...(outputSchema && typeof outputSchema === 'object' ? { outputSchema } : {}) }, 15_000).then(({ turn }) => turn.id);
    try {
      const startedTurnId = await Promise.race([observedTurn, acknowledgement, completion.then((turn) => turn.id)]);
      identity(progress.thread_id, startedTurnId);
      return finishTurn(await completion);
    } catch (err) {
      if (aclError || guardError || terminal || !client.disconnected || !progress.turn_id) throw err;
    }

    // A plugin reload may briefly unpublish the endpoint. Rejoin the original
    // thread, including notifications that arrived between read and resume.
    let recoveryError;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(Math.min(remaining(), 250 * attempt));
      try {
        const latest = readAppServerState(configPath, env);
        if (latest.gateway_url?.replace(/\/+$/, '') !== gatewayUrl) throw new Error('Codex gateway changed.');
        completion = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
        completion.catch(() => {});
        client = await connectAppServer(latest, onEvent);
        client.onFailure(fail);
        let turn = await readServerTurn(client, progress.thread_id, progress.turn_id);
        if (!turn) throw new Error('Codex could not identify the disconnected turn.');
        if (!terminalTurn(turn)) {
          tools.clear();
          pendingChanged();
          const resumed = await client.request('thread/resume', { ...inherited, threadId: progress.thread_id });
          if (resumed.thread?.id !== progress.thread_id) throw new Error('Codex returned a different thread on rejoin.');
          confirmedSandbox(resumed);
          await registerCache(progress.thread_id, null, true);
          turn = resumed.thread.turns?.find((entry) => entry.id === progress.turn_id);
          if (!terminalTurn(turn)) turn = await completion;
        }
        notifyTerminal(turn);
        return finishTurn(turn);
      } catch (err) {
        if (aclError || guardError || err.details?.code || terminal || (client && !client.disconnected && deadline !== null && Date.now() / 1000 >= deadline && pausedAt === null)) throw err;
        recoveryError = err;
        client?.close();
      }
    }
    throw Object.assign(recoveryError, { transportLost: true });
  } catch (err) {
    if ((turnStarted || progress.turn_id || observedTurnId) && err && typeof err === 'object') {
      err.turnStarted = true;
    }
    clearInterval(poll);
    cancelTimeout?.();
    cancelTimeout = undefined;
    if (err.code?.startsWith('CODEX_CONFIG_')) {
      record.diagnostic = err.details;
      save(true);
      if (state.instance_id) await controlResident('quarantine', {
        instance_id: state.instance_id, message: err.cause?.message || err.message,
      }, configPath).catch(() => {});
      throw err;
    }
    const turnId = progress.turn_id ?? observedTurnId;
    // After acceptTurn, turn/start is the only outstanding RPC that can reject this try block.
    if (acceptTurn && err.rpcError && !turnId) throw err;
    let noActiveTurn = false;
    if (aclInterrupt) await aclInterrupt;
    else if (guardInterrupt) noActiveTurn = await guardInterrupt;
    else if (!terminal && turnId && !err.transportLost) {
      noActiveTurn = await interruptAndConfirm(client, { threadId: progress.thread_id, turnId });
    }
    if (guardError) {
      if (guardError.code === 'RUN_STALLED' && !terminal && !noActiveTurn) guardError.remoteTurnUnconfirmed = true;
      save(true);
      throw guardError;
    }
    if (aclError) {
      const confirmed = terminalTurn(terminal);
      aclError.interrupt_confirmed = aclError.details.interrupt_confirmed = confirmed;
      aclError.remoteTurnUnconfirmed = !confirmed;
      record.diagnostic = aclError.details;
      save(true);
      throw aclError;
    }
    if (terminal?.status === 'completed') return finishTurn(terminal);
    if (acceptTurn && !terminal && !noActiveTurn) {
      throw Object.assign(new Error(`Remote Codex turn may still be running (no terminal status confirmed). ${err.message}`,
        { cause: err }), { remoteTurnUnconfirmed: true });
    }
    throw err;
  } finally {
    clearInterval(poll);
    clearTimeout(usageFlush);
    cancelTimeout?.();
    client?.close();
    if (swarmHooks.length) await Promise.allSettled([...swarmHooks]);
  }
}
