import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { probeCliHelp, terminateProcessTree } from './detect.mjs';
import { createRunJournal, extractTextOutput, TurnInterrupted, isRunInterruptRequested, markRunInterruptRequested } from './journal.mjs';
import { isTransientTransportError, withTransportRetry } from './retry.mjs';
import { StdioDuplex } from './stdio-duplex.mjs';

function textBlocks(content) {
  if (typeof content === 'string') return { text: content, thinking: '' };
  if (!Array.isArray(content)) return { text: '', thinking: '' };
  const text = content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
  const thinking = content.filter((block) => ['thinking', 'reasoning'].includes(block?.type)).map((block) => block.thinking || block.text || '').join('\n');
  return { text, thinking };
}

function tokenMatches(expected, actual) {
  const left = Buffer.from(String(expected || ''));
  const right = Buffer.from(String(actual || ''));
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

export function supportsRpcMode(cliPath, ctx = /** @type {Record<string, any>} */ ({}), forceVariable) {
  if (forceVariable && String(ctx.env?.[forceVariable] || '').trim() === '1') return false;
  try {
    const help = probeCliHelp(cliPath, [], { cwd: ctx.cwd, env: ctx.env || process.env });
    return Boolean(help.ok && /--mode\b/.test(help.text) && /\brpc\b/i.test(help.text));
  } catch {
    return false;
  }
}

export async function runRpcTurn(options) {
  let active = options;
  try {
    return await withTransportRetry(async (attempt) => {
      if (attempt > 0) {
        const previous = active.journal;
        previous.dispose?.();
        active = {
          ...active,
          journal: createRunJournal({
            runFile: active.ctx.runFile,
            sessionId: active.ctx.sessionId,
            cli: active.runner.id,
            model: active.ctx.model,
            sandbox: active.ctx.sandbox || 'workspace-write',
            timeoutSec: active.ctx.timeoutSec ?? null,
            threadId: previous.getThreadId(),
            turnId: previous.getTurnId(),
            onIdentity: active.ctx.onIdentity,
            limits: active.ctx.limits,
            maxFreshTokens: active.ctx.maxFreshTokens,
          }),
        };
      }
      return runRpcAttempt(active);
    }, { signal: options.ctx.signal });
  } catch (error) {
    const isGuardError = error?.code === 'RUN_STALLED'
      || error?.code === 'RUN_LOOP_DETECTED'
      || error?.code === 'FRESH_TOKEN_BUDGET_EXCEEDED';
    if (!(error instanceof TurnInterrupted) && !isGuardError && !isRunInterruptRequested(active.journal.directory)) {
      active.journal.finish('failed', error.message);
    }
    throw error;
  }
}

async function runRpcAttempt({ runner, ctx, journal, args, childEnv, fork = null }) {
  const token = randomBytes(24).toString('hex');
  let commandSeq = 0;
  let promptSent = false;
  let terminal = false;
  let timedOut = false;
  let failure = null;
  let stderr = '';
  let server;
  let startupTimer;
  let turnTimer;
  let duplex;
  let pendingSteer = [];
  const seenMessages = new Map();
  let messageSeq = 0;
  let activeMessageId = null;
  let resolveTerminal;
  let rejectTerminal;
  const terminalPromise = new Promise((resolve, reject) => {
    resolveTerminal = resolve;
    rejectTerminal = reject;
  });
  terminalPromise.catch(() => {});

  const send = (type, fields = /** @type {Record<string, any>} */ ({})) => {
    const id = ++commandSeq;
    return duplex.request({ id, type, ...fields }, {
      onResponse: (event, request) => {
        if (event.type !== 'response') return false;
        if (event.success === false) request.reject(new Error(event.error?.message || event.error || `${event.command || 'RPC'} command failed.`));
        else request.resolve(event.data || {});
        return true;
      },
    });
  };

  const runnerLabel = runner?.label || 'Pi';
  const seenUnknownEvents = new Set();

  const finishTerminal = (error = null) => {
    if (terminal) return;
    terminal = true;
    if (error) rejectTerminal(error);
    else resolveTerminal();
  };

  const recordMessage = (message, fallbackId, { streaming = false } = {}) => {
    if (!message || message.role !== 'assistant') return;
    const explicitId = message.id || fallbackId;
    const id = String(explicitId || activeMessageId || `rpc-message-${++messageSeq}`);
    if (streaming && !activeMessageId) activeMessageId = id;
    const { text, thinking } = textBlocks(message.content);
    const prev = seenMessages.get(id) || { text: '', thinking: '' };
    if (thinking && thinking !== prev.thinking) journal.recordReasoning(`${id}-thinking`, thinking);
    if (text && text !== prev.text) {
      if (streaming && prev.text && text.startsWith(prev.text)) {
        journal.appendDelta(id, text.slice(prev.text.length));
      } else {
        journal.completeMessage(id, text);
      }
    }
    seenMessages.set(id, { text: text || prev.text, thinking: thinking || prev.thinking });
    if (message.usage) {
      const usage = { ...message.usage };
      if (usage.cacheRead != null || usage.cacheWrite != null) {
        usage.cache = { read: usage.cacheRead, write: usage.cacheWrite };
      }
      journal.recordUsage(usage, id);
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      failure = new Error(message.errorMessage || `${runnerLabel} request ${message.stopReason}.`);
    }
  };

  const recordTool = (event, ending = false) => {
    const id = String(event.toolCallId || event.tool_call_id || event.id || `rpc-tool-${++messageSeq}`);
    const name = String(event.toolName || event.tool_name || event.name || '');
    const input = event.args || event.input || event.arguments || {};
    const command = input.command || input.cmd || event.command;
    if (/bash|shell|command/i.test(name) || command) {
      const result = event.result ?? event.output;
      const output = extractTextOutput(result?.output ?? result?.content ?? result ?? event.content ?? '');
      const exitCode = event.exitCode ?? event.exit_code ?? result?.exitCode ?? result?.details?.execution?.exitCode
        ?? (ending ? (event.isError || event.is_error || result?.isError ? 1 : 0) : null);
      journal.recordCommand(id, command, exitCode, output);
    } else if (/edit|write|patch/i.test(name)) {
      const path = input.file_path || input.filePath || input.path || event.path;
      if (path) journal.recordFiles(id, [path]);
    }
  };

  const replyExtensionUi = (event) => {
    const method = String(event.method || '');
    if (['setStatus', 'setWidget', 'setTitle', 'setEditorText'].includes(method)) return;
    if (method === 'notify') {
      if (['error', 'warning'].includes(event.notifyType) && event.message) {
        journal.recordReasoning(`rpc-notify-${++messageSeq}`, `[${event.notifyType}] ${String(event.message).slice(0, 300)}`);
      }
      return;
    }
    if (!event.id) return;
    const summary = [method, event.title, event.message].filter(Boolean).join(': ').slice(0, 300);
    journal.recordReasoning(`rpc-ui-${String(event.id)}`, `Auto-responded to RPC UI request (${summary || 'dialog'})`);
    let response;
    if (method === 'confirm') {
      const sandbox = ctx.sandbox || 'workspace-write';
      const dangerous = /dangerous|destructive|recursive-force-remove/i.test(`${event.title || ''}\n${event.message || ''}`);
      const confirmed = sandbox === 'danger-full-access' || (sandbox === 'workspace-write' && !dangerous);
      response = { type: 'extension_ui_response', id: event.id, confirmed };
    } else {
      response = { type: 'extension_ui_response', id: event.id, cancelled: true };
    }
    try { duplex?.write(response); } catch {}
  };

  const ingest = (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'response') return;
    if (event.type === 'error') {
      finishTerminal(new Error(event.error?.message || event.message || event.error || `${runnerLabel} RPC error.`));
      return;
    }
    const sid = event.entry?.data?.sessionId || event.sessionId || event.session_id;
    if (typeof sid === 'string' && sid.trim() && sid !== fork?.id) journal.setIdentity(sid.trim());
    if (event.type === 'extension_ui_request') {
      replyExtensionUi(event);
      return;
    }
    if (event.type === 'auto_retry_end' && event.success === false) {
      failure = new Error(event.finalError || `${runnerLabel} RPC auto-retry failed.`);
      finishTerminal(failure);
      return;
    }
    if (event.type === 'message_start') {
      const msg = event.message || event;
      if (msg?.role === 'assistant') {
        activeMessageId = String(msg.id || event.messageId || event.id || `rpc-message-${++messageSeq}`);
        recordMessage(msg, activeMessageId, { streaming: true });
      }
    } else if (event.type === 'message_end') {
      const msg = event.message || event;
      if (msg?.role === 'assistant') {
        const id = msg.id || event.messageId || event.id || activeMessageId || `rpc-message-${++messageSeq}`;
        recordMessage(msg, id, { streaming: false });
        activeMessageId = null;
      }
    } else if (event.type === 'message_update') {
      const targetId = event.message?.id || event.messageId || event.id || activeMessageId || `rpc-message-${++messageSeq}`;
      if (!activeMessageId) activeMessageId = String(targetId);
      if (typeof event.delta === 'string' && event.delta) {
        const prev = seenMessages.get(activeMessageId) || { text: '', thinking: '' };
        seenMessages.set(activeMessageId, { ...prev, text: prev.text + event.delta });
        journal.appendDelta(activeMessageId, event.delta);
      }
      if (event.message) recordMessage(event.message, activeMessageId, { streaming: true });
    } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update') {
      recordTool(event);
    } else if (event.type === 'tool_execution_end') {
      recordTool(event, true);
    } else if (event.type === 'agent_end') {
      const messages = Array.isArray(event.messages) ? event.messages : event.message ? [event.message] : [];
      const assistantMessages = messages.filter((m) => m && m.role === 'assistant');
      if (seenMessages.size === 0) {
        assistantMessages.forEach((message, index) => recordMessage(message, `rpc-agent-${index}`));
      } else {
        for (const message of assistantMessages) {
          if (message.id && !seenMessages.has(String(message.id))) recordMessage(message, message.id);
          else if (message.stopReason === 'error' || message.stopReason === 'aborted') {
            failure = new Error(message.errorMessage || `${runnerLabel} request ${message.stopReason}.`);
          }
        }
      }
      finishTerminal(failure);
    } else if (event.type === 'turn_end' && (event.toolResultCount === 0 || (event.toolResultCount == null && Array.isArray(event.toolResults) && event.toolResults.length === 0))) {
      if (event.message) {
        const id = event.message.id || event.messageId || event.id || activeMessageId || (seenMessages.size ? [...seenMessages.keys()].at(-1) : undefined);
        recordMessage(event.message, id);
      }
      activeMessageId = null;
      finishTerminal(failure);
    } else if (event.type && !['agent_start', 'turn_start', 'turn_end', 'entry_appended', 'auto_retry_start', 'auto_retry_end'].includes(event.type)) {
      if (seenUnknownEvents.size < 20 && !seenUnknownEvents.has(event.type)) {
        seenUnknownEvents.add(event.type);
        journal.recordReasoning(`rpc-unknown-${event.type}`, `Unrecognized RPC event: ${event.type}`);
      }
    }
  };

  const closeServer = async () => {
    startupTimer?.();
    turnTimer?.();
    if (!server) return;
    const active = server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await active;
  };

  duplex = new StdioDuplex({
    cliPath: ctx.cliPath,
    args,
    cwd: ctx.cwd,
    env: childEnv,
    onMessage: ingest,
    onMalformedLine: (line) => journal.appendDelta('pi-rpc-raw', `${line}\n`),
    onStderr: (chunk) => { stderr += chunk; },
    onError: (error) => finishTerminal(error),
    formatExitError: ({ code, signal }) => {
      if (code != null && code !== 0 && !stderr.trim()) {
        return Object.assign(new Error('connection lost mid-reply: unexpected EOF'), { code: 'ECONNRESET' });
      }
      return new Error(stderr.trim() || `${runnerLabel} RPC exited (${signal || (code ?? 'unknown')}).`);
    },
    onClose: ({ code, signal }) => {
      if (!terminal) {
        const error = code != null && code !== 0 && !stderr.trim()
          ? Object.assign(new Error('connection lost mid-reply: unexpected EOF'), { code: 'ECONNRESET' })
          : new Error(stderr.trim() || `${runnerLabel} RPC exited (${signal || (code ?? 'unknown')}).`);
        finishTerminal(error);
      }
    },
  });
  const child = duplex.child;
  journal.setRunnerPid(child.pid);
  journal.setGuardHandler?.((err) => {
    try { send('abort').catch(() => {}); } catch {}
    duplex.rejectPending(err);
    finishTerminal(err);
  });

  try {
    server = createServer(async (req, res) => {
      const reply = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'POST' || !['/steer', '/abort'].includes(req.url)) return reply(404, { error: 'not found' });
      if (!tokenMatches(token, req.headers.authorization?.replace(/^Bearer\s+/i, ''))) return reply(401, { error: 'unauthorized' });
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) return reply(413, { error: 'request too large' });
          chunks.push(chunk);
        }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.url === '/steer') {
          if (typeof body.message !== 'string' || !body.message.trim()) return reply(400, { error: 'message is required' });
          if (promptSent) await send('steer', { message: body.message });
          else pendingSteer.push(body.message);
        } else {
          await send('abort');
        }
        reply(200, { ok: true });
      } catch (error) {
        reply(400, { error: error.message });
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const controlUrl = `http://127.0.0.1:${server.address().port}`;
    journal.setIdentity(null, null, { control_url: controlUrl, control_token: token });

    const configuredStartupSec = Number(ctx.startupTimeoutSec ?? ctx.env?.GEMPT_RPC_STARTUP_SEC);
    const defaultStartupSec = Number.isFinite(ctx.timeoutSec) && ctx.timeoutSec > 0 ? Math.min(12, ctx.timeoutSec) : 12;
    const startupTimeoutSec = Number.isFinite(configuredStartupSec) && configuredStartupSec > 0 ? configuredStartupSec : defaultStartupSec;
    startupTimer = duplex.armTimeout('startup', () => {
      const err = new Error(`${runnerLabel} RPC startup timed out.`);
      duplex.rejectPending(err);
      finishTerminal(err);
    }, startupTimeoutSec);
    const state = await send('get_state');
    startupTimer?.();
    const stateSid = state.sessionId || state.session_id;
    if (typeof stateSid === 'string' && stateSid.trim() && stateSid !== fork?.id) journal.setIdentity(stateSid.trim());
    if (fork?.id) {
      const forked = await send('fork', { entryId: fork.id });
      const forkSid = forked.sessionId || forked.session_id;
      if (typeof forkSid !== 'string' || !forkSid.trim() || forkSid.trim() === fork.id) throw new Error(`${runnerLabel} RPC did not return a fresh forked session ID.`);
      journal.setIdentity(forkSid.trim());
    }
    promptSent = true;
    send('prompt', { message: String(fork?.prompt ?? ctx.prompt ?? '') }).catch((error) => finishTerminal(error));
    for (const message of pendingSteer.splice(0)) {
      send('steer', { message }).catch((error) => finishTerminal(error));
    }
    turnTimer = duplex.armTimeout('turn', () => {
      timedOut = true;
      const err = new Error(`${runnerLabel} turn timed out after ${ctx.timeoutSec}s.`);
      send('abort').catch(() => {});
      duplex.rejectPending(err);
      finishTerminal(err);
    }, ctx.timeoutSec ?? null);
    await terminalPromise;
    const guardError = journal.getGuardError?.();
    if (guardError) throw guardError;
    if (isRunInterruptRequested(journal.directory)) throw new TurnInterrupted(`${runnerLabel} turn interrupted.`);
    if (timedOut) throw new Error(`${runnerLabel} turn timed out after ${ctx.timeoutSec}s.`);
    if (failure) throw failure;
    const text = journal.getText();
    if (!text) throw new Error(`${runnerLabel} finished without an assistant message.`);
    const result = {
      transport: 'rpc',
      appliedEffort: ctx.effort || null,
      appliedReadOnly: ctx.sandbox === 'read-only' ? runner.capabilities.readOnly : null,
      forkMode: fork ? 'native' : journal.record.fork_mode ?? null,
      runtimeCapabilities: { ...runner.capabilities },
      threadId: journal.getThreadId(),
      runnerSessionId: journal.getRunnerSessionId(),
      turnId: journal.getTurnId(),
      sandbox: ctx.sandbox || 'workspace-write',
      text,
      elapsedSec: journal.getElapsedSec(),
      commands: journal.getCommands(),
      usage: journal.getUsage(),
    };
    journal.setRuntimeMeta(result);
    journal.finish('completed');
    return { fallback: false, result };
  } catch (error) {
    const guardErr = journal.getGuardError?.();
    const effectiveError = guardErr || error;
    duplex.rejectPending(effectiveError);
    if (!promptSent && !guardErr) return { fallback: true };
    if (stderr.trim()) journal.recordStderr(stderr);
    if (effectiveError?.code === 'RUN_STALLED'
      || effectiveError?.code === 'RUN_LOOP_DETECTED'
      || effectiveError?.code === 'FRESH_TOKEN_BUDGET_EXCEEDED') {
      journal.finish('interrupted', effectiveError.message);
      throw effectiveError;
    }
    if (effectiveError instanceof TurnInterrupted || isRunInterruptRequested(journal.directory)) {
      journal.finish('interrupted', `${runnerLabel} turn interrupted.`);
      throw new TurnInterrupted(`${runnerLabel} turn interrupted.`);
    }
    if (isTransientTransportError(effectiveError)) throw effectiveError;
    journal.finish('failed', effectiveError.message);
    throw effectiveError;
  } finally {
    journal.setGuardHandler?.(null);
    startupTimer?.();
    turnTimer?.();
    await closeServer();
    journal.setIdentity(null, null, { control_url: null, control_token: null });
    await duplex.close({ graceMs: 0 });
  }
}

export async function steerRpcRun(record, message, cliId = record?.cli || 'pi') {
  const baseUrl = record?.runner_meta?.control_url;
  const token = record?.runner_meta?.control_token;
  if (!baseUrl || !token) throw Object.assign(new Error(`${cliId} run ${record?.run_id} has no live RPC control endpoint.`), { status: 409 });
  let response;
  try {
    response = await fetch(`${baseUrl}/steer`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: String(message) }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    throw Object.assign(new Error(`${cliId} steer failed.`, { cause: error }), { status: 503 });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`${cliId} steer failed (${response.status}).`), { status: 503 });
  }
  await response.body?.cancel();
  return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: cliId };
}

export async function interruptRpcRun(record, { runDir } = /** @type {Record<string, any>} */ ({}), cliId = record?.cli || 'pi') {
  if (runDir) markRunInterruptRequested(runDir);
  const baseUrl = record?.runner_meta?.control_url;
  const token = record?.runner_meta?.control_token;
  if (baseUrl && token) {
    try {
      const response = await fetch(`${baseUrl}/abort`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      });
      await response.body?.cancel();
    } catch {}
  }
  terminateProcessTree(record.runner_pid || record.pid);
  return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: cliId };
}
