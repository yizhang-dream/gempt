import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { scheduleTimeout } from '../../core/timeout.mjs';
import { normalizeUsage } from '../../core/token-usage.mjs';
import {
  approvalReply,
  connectAppServer,
  PROVIDER,
  readAppServerState,
  SANDBOX_TYPES,
  textInput,
} from './app-server-client.mjs';
import { pidAlive } from './app-server-process.mjs';

const CONSULT_APP_SERVER_GUARD = 'This is a read-only consultation turn. Answer directly from the provided prompt and context. Do not modify files, do not run shell commands, and do not invoke tools unless strictly necessary to answer.';

export function formatConsultPrompt(messages = []) {
  const list = Array.isArray(messages)
    ? messages.filter((entry) => entry && typeof entry.content === 'string' && entry.content.trim())
    : [];
  if (!list.length) return '';
  if (list.every((entry) => entry.role === 'user')) {
    return list.map((entry) => entry.content.trim()).join('\n\n');
  }
  return list
    .map((entry) => {
      const label = entry.role === 'assistant' ? 'Assistant' : entry.role === 'system' ? 'System' : 'User';
      return `### ${label}\n${entry.content.trim()}`;
    })
    .join('\n\n');
}

export function probeConsultAppServer({
  configPath,
  baseUrl = '',
  env = process.env,
  readState = readAppServerState,
  isPidAlive = pidAlive,
} = /** @type {Record<string, any>} */ ({})) {
  try {
    const state = readState(configPath, env, { newTurn: true });
    if (state?.pid != null && !isPidAlive(state.pid)) {
      return { ready: false, state: null, reason: 'Codex app-server PID is not alive.' };
    }
    const wantGateway = String(baseUrl || '').replace(/\/+$/, '');
    const stateGateway = String(state?.gateway_url || '').replace(/\/+$/, '');
    if (wantGateway && stateGateway && stateGateway !== wantGateway) {
      return { ready: false, state: null, reason: 'Codex app-server gateway URL does not match GemPT config.' };
    }
    return { ready: true, state, reason: null };
  } catch (err) {
    return { ready: false, state: null, reason: String(err?.message || err) };
  }
}

export async function callCodexAppServerConsult({
  state: initialState = null,
  configPath,
  env = process.env,
  baseUrl = '',
  model,
  messages,
  reasoningEffort = '',
  instructions = '',
  maxOutputTokens = null,
  cwd = '',
  timeoutSec = null,
  signal = null,
  connect = connectAppServer,
  readState = readAppServerState,
} = /** @type {Record<string, any>} */ ({})) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Request aborted.'), { name: 'AbortError' });
  }
  const state = initialState || readState(configPath, env, { newTurn: true });
  const wantGateway = String(baseUrl || '').replace(/\/+$/, '');
  const stateGateway = String(state?.gateway_url || '').replace(/\/+$/, '');
  if (wantGateway && stateGateway && stateGateway !== wantGateway) {
    throw new Error('共享 codex app-server 的 Magpie 网关与 GemPT 配置不一致。');
  }
  const prompt = formatConsultPrompt(messages);
  if (!prompt) {
    throw new Error('Empty consult prompt.');
  }

  const maxTokensNote = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0
    ? `Keep the response concise (within roughly ${maxOutputTokens} output tokens).`
    : '';
  const developerInstructions = [
    String(instructions || '').trim(),
    CONSULT_APP_SERVER_GUARD,
    maxTokensNote,
  ].filter(Boolean).join('\n\n');

  const effectiveCwd = resolve(cwd || state.codex_home || tmpdir());
  const messagesMap = new Map();
  let usage = {};
  let activeThreadId = null;
  let activeTurnId = null;
  let acceptTurn = false;
  let terminal = null;
  let settled = false;
  let client = null;
  let cancelTimeout;
  let onAbort;

  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((res, rej) => {
    resolveCompletion = res;
    rejectCompletion = rej;
  });
  completion.catch(() => {});

  const finishError = (err) => {
    if (settled) return;
    settled = true;
    rejectCompletion(err);
  };
  const finishTurn = (turn) => {
    if (settled) return;
    settled = true;
    resolveCompletion(turn);
  };

  const interruptBestEffort = () => {
    if (!client || client.disconnected || !activeThreadId || !activeTurnId || terminal) return;
    void client.request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 2000).catch(() => {});
  };

  const onEvent = ({ method, params = /** @type {Record<string, any>} */ ({}), id }) => {
    if (method === 'thread/started') return;
    const eventThread = params.threadId ?? params.conversationId;
    if (activeThreadId && eventThread && eventThread !== activeThreadId) {
      if (id !== undefined) client?.reject(id);
      return;
    }
    const related = Boolean(activeThreadId && eventThread === activeThreadId);
    const eventTurn = params.turnId ?? params.turn?.id;
    const sameTurn = !eventTurn || !activeTurnId || eventTurn === activeTurnId;

    if (id !== undefined) {
      if (!acceptTurn || !related || !sameTurn || terminal) {
        client?.reject(id);
      } else if (method === 'item/tool/call') {
        client?.reply(id, {
          success: false,
          contentItems: [{ type: 'inputText', text: 'Tools are disabled during read-only consultation.' }],
        });
      } else if (method === 'mcpServer/elicitation/request') {
        client?.reply(id, { action: 'decline', content: null });
      } else {
        const approval = approvalReply(method, params, 'read-only');
        if (approval) client?.reply(id, approval);
        else client?.reject(id);
      }
      return;
    }

    if (!acceptTurn || !related || !sameTurn) return;

    if (method === 'turn/started') {
      if (eventTurn) activeTurnId = eventTurn;
    } else if (method === 'item/agentMessage/delta') {
      const prev = messagesMap.get(params.itemId) || '';
      messagesMap.set(params.itemId, prev + String(params.delta || ''));
    } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
      if (typeof params.item.text === 'string') {
        messagesMap.set(params.item.id, params.item.text);
      }
    } else if (method === 'thread/tokenUsage/updated') {
      const total = normalizeUsage(params.tokenUsage?.total);
      const last = normalizeUsage(params.tokenUsage?.last);
      usage = Object.keys(total).length ? total : last;
    } else if (method === 'turn/completed') {
      terminal = params.turn;
      if (eventTurn && !activeTurnId) activeTurnId = eventTurn;
      finishTurn(params.turn);
    }
  };

  if (timeoutSec > 0) {
    cancelTimeout = scheduleTimeout(() => {
      interruptBestEffort();
      finishError(new Error(`Codex consult timed out after ${timeoutSec}s.`));
    }, timeoutSec);
  }
  if (signal) {
    onAbort = () => {
      interruptBestEffort();
      if (!activeTurnId) client?.close();
      finishError(Object.assign(new Error('Request aborted.'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const rpcTimeoutMs = timeoutSec > 0 ? Math.max(1000, Math.min(15_000, Math.round(timeoutSec * 1000))) : 15_000;
    client = await connect(state, onEvent, { timeoutMs: Math.min(5000, rpcTimeoutMs) });
    client.onFailure((err) => finishError(err));
    if (signal?.aborted) throw Object.assign(new Error('Request aborted.'), { name: 'AbortError' });

    const started = await Promise.race([
      client.request('thread/start', {
        cwd: effectiveCwd,
        model,
        modelProvider: PROVIDER,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        developerInstructions,
        ephemeral: true,
        allowProviderModelFallback: false,
      }, rpcTimeoutMs),
      completion.then(() => { throw new Error('Codex consult terminated before thread/start completed.'); }),
    ]);

    if (!started?.thread?.id || started.modelProvider !== PROVIDER || started.sandbox?.type !== SANDBOX_TYPES['read-only']) {
      throw new Error('Codex app-server did not confirm a read-only consultation thread on the Magpie provider.');
    }
    activeThreadId = started.thread.id;
    acceptTurn = true;

    const turnParams = {
      threadId: activeThreadId,
      input: textInput(prompt),
      model,
      cwd: effectiveCwd,
      approvalPolicy: 'never',
      sandboxPolicy: { type: SANDBOX_TYPES['read-only'] },
    };
    if (reasoningEffort && reasoningEffort !== 'none') {
      turnParams.effort = reasoningEffort;
    }
    const ack = client.request('turn/start', turnParams, rpcTimeoutMs).then((res) => {
      if (res?.turn?.id && !activeTurnId) activeTurnId = res.turn.id;
    });
    ack.catch((err) => {
      if (!terminal) finishError(err);
    });

    const turn = await completion;
    for (const entry of turn?.items || []) {
      if (entry?.type === 'agentMessage' && typeof entry.text === 'string') {
        messagesMap.set(entry.id || `turn-item-${messagesMap.size}`, entry.text);
      }
    }
    if (turn?.status === 'interrupted') {
      throw Object.assign(new Error('Codex consult turn interrupted.'), { name: 'AbortError' });
    }
    if (turn?.status !== 'completed') {
      throw new Error(turn?.error?.message || `Codex consult turn ${turn?.status || 'failed'}.`);
    }
    const text = [...messagesMap.values()].map((value) => value.trim()).filter(Boolean).join('\n\n');
    if (!text) {
      throw new Error(`Empty output from '${model}' on codex app-server consult.`);
    }
    return {
      text,
      warning: null,
      servedModel: String(started.model || model),
      usage,
      responseId: `${activeThreadId}:${activeTurnId || turn.id || ''}`,
      transport: 'app-server',
      threadId: activeThreadId,
    };
  } finally {
    cancelTimeout?.();
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    client?.close();
  }
}
