import { pidAlive } from '../../magpie_plugin/lib/app-server-process.mjs';
import {
  connectAppServer, readAppServerState, readServerTurn, terminalTurn, TERMINAL_INTERRUPT_ERR, textInput, UNAVAILABLE,
} from '../../magpie_plugin/lib/app-server-client.mjs';
import { shouldDisableCodexNativeFork } from '../codex-guard.mjs';
import { readJsonSafe } from '../config.mjs';
import { detectCodexBinary } from './codex-binary.mjs';

const threadOf = (r) => r.codex_thread_id || r.thread_id || r.progress?.thread_id || r.native_session_id;
const turnOf = (r) => r.turn_id || r.progress?.turn_id;

function turnEvidence(turn) {
  const status = terminalTurn(turn) ? turn.status : (turn?.status === 'inProgress' ? 'running' : 'unknown');
  return {
    status,
    turnId: turn?.id,
    text: turn?.items?.filter((item) => item.type === 'agentMessage').map((item) => item.text).filter(Boolean).join('\n\n'),
    error: turn?.error?.message,
    usage: turn?.usage,
    completedAt: turn?.completedAt,
  };
}

async function controlTurn(record, method, message, {
  configPath, env = process.env, getState, connect = connectAppServer, confirmMs = 500, settleTurn,
} = /** @type {Record<string, any>} */ ({})) {
  const runId = record.run_id;
  const threadId = threadOf(record);
  const turnId = turnOf(record);
  const isInterrupt = method === 'turn/interrupt';
  const isUnconfirmed = Boolean(record.remote_turn_unconfirmed);
  async function confirmInterrupt(turn, note) {
    await settleTurn(turnEvidence(turn), { interruptConfirmed: true });
    return { ok: true, run_id: runId, session_id: record.session_id, thread_id: threadId ?? null,
      turn_id: turnId ?? null, cleared_unconfirmed: true, ...(note ? { note } : {}) };
  }
  if (isInterrupt && isUnconfirmed && (!threadId || !turnId)) {
    return confirmInterrupt({ id: turnId, status: 'failed', error: { message: 'Worker stopped without a remote turn identity.' } });
  }
  if (!threadId || !turnId) {
    throw Object.assign(new Error(`Run ${runId} has no active Codex turn.`), { status: 409 });
  }
  let client;
  let observedTerminal;
  let resolveTerminal;
  const onEvent = isInterrupt ? ({ method: evMethod, params: event }) => {
    if (evMethod === 'turn/completed' && event?.threadId === threadId && event.turn?.id === turnId) {
      observedTerminal = event.turn;
      resolveTerminal?.(observedTerminal);
    }
  } : undefined;
  try {
    const state = getState ? getState() : readAppServerState(configPath || record.config_path, env);
    if (state?.status !== 'running') throw new Error(UNAVAILABLE);
    client = await connect(state, onEvent);
  } catch (error) {
    throw Object.assign(new Error(error.message, { cause: error }), { status: 503 });
  }
  let note;
  try {
    const params = method === 'turn/steer'
      ? { threadId, expectedTurnId: turnId, input: textInput(message) } : { threadId, turnId };
    try {
      await client.request(method, params);
    } catch (error) {
      if (isInterrupt && !client.disconnected && TERMINAL_INTERRUPT_ERR.test(String(error?.message || ''))) {
        note = String(error.message);
      } else if (!observedTerminal) {
        throw error;
      }
    }
    if (isInterrupt && isUnconfirmed && !observedTerminal && !note && confirmMs > 0 && !client.disconnected) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => { resolveTerminal = undefined; resolve(undefined); }, confirmMs);
        resolveTerminal = () => { clearTimeout(timer); resolveTerminal = undefined; resolve(undefined); };
        client.onFailure?.(() => { clearTimeout(timer); resolveTerminal = undefined; resolve(undefined); });
      });
    }
    if (isInterrupt && (note || isUnconfirmed) && !terminalTurn(observedTerminal)) {
      try {
        const snapshot = await readServerTurn(client, threadId, turnId);
        observedTerminal ??= snapshot;
      } catch { /* Use explicit interrupt evidence. */ }
    }
  } finally {
    client.close();
  }
  if (isInterrupt && terminalTurn(observedTerminal) && (isUnconfirmed || note || !pidAlive(record.pid))) {
    return confirmInterrupt(observedTerminal, note);
  }
  if (isInterrupt && note && !observedTerminal) {
    return confirmInterrupt({ id: turnId, status: 'failed', error: { message: note } }, note);
  }
  return { ok: true, run_id: runId, session_id: record.session_id, thread_id: threadId, turn_id: turnId };
}

export const codexRunner = {
  id: 'codex',
  label: 'Codex CLI',
  binaryNames: ['codex'],
  envVars: ['CODEX_CLI_PATH', 'CODEX_BIN'],
  installHint: 'npm install -g @openai/codex',
  capabilities: Object.freeze({
    persistent: true,
    steer: true,
    askGemini: true,
    boardMcp: true,
    cuaMcp: true,
    osSandbox: true,
    resume: true,
    fork: true,
    interrupt: true,
    readOnly: 'os_sandbox',
    effort: true,
    reconcile: true,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
    const configured = String(cfg?.execution?.cli_paths?.codex || cfg?.codex?.cli_path || '').trim();
    const detection = detectCodexBinary(configured, env, opts);
    const resolvedPath = detection.cli;
    const autoDetectedPath = configured ? detectCodexBinary('', env, opts).cli : resolvedPath;
    return {
      id: this.id,
      label: this.label,
      available: Boolean(resolvedPath),
      ...(detection.error ? { error: detection.error } : {}),
      path: resolvedPath,
      configured_path: configured,
      auto_detected_path: autoDetectedPath,
      binary_names: [...this.binaryNames],
      install_hint: this.installHint,
      capabilities: { ...this.capabilities },
    };
  },

  canReconcile(record) {
    return Boolean(threadOf(record) || turnOf(record));
  },

  canControl(record, action) {
    return Boolean((action === 'interrupt' && record.remote_turn_unconfirmed) || (threadOf(record) && turnOf(record)));
  },

  async probeTurn(record, { configPath, env, getState, connect = connectAppServer } = /** @type {Record<string, any>} */ ({})) {
    const threadId = threadOf(record);
    const turnId = turnOf(record);
    if (!threadId || !turnId) return { status: 'unknown' };
    const state = getState ? getState() : readAppServerState(record.config_path || configPath, env);
    const client = await connect(state);
    try {
      return turnEvidence(await readServerTurn(client, threadId, turnId));
    } finally {
      client.close();
    }
  },

  steer(record, message, options) {
    return controlTurn(record, 'turn/steer', message, options);
  },

  interrupt(record, options) {
    return controlTurn(record, 'turn/interrupt', undefined, options);
  },

  async runTurn(ctx) {
    const { runAppServer } = await import('../../magpie_plugin/lib/app-server-run.mjs');
    let nativeFork = ctx.nativeFork;
    if (nativeFork) {
      const cfg = ctx.configPath ? (readJsonSafe(ctx.configPath) || {}) : {};
      if (shouldDisableCodexNativeFork({ cfg, env: ctx.env, model: ctx.model, cli: 'codex' })) {
        nativeFork = null;
        await ctx.onForkMode?.('summary_fallback');
      }
    }
    return runAppServer({
      configPath: ctx.configPath,
      env: ctx.env,
      runFile: ctx.runFile,
      sessionId: ctx.sessionId,
      onIdentity: ctx.onIdentity,
      prompt: ctx.prompt,
      cwd: ctx.cwd,
      model: ctx.model,
      effort: ctx.effort,
      sandbox: ctx.sandbox,
      networkAccess: ctx.networkAccess,
      requireExactSandbox: ctx.requireExactSandbox,
      approvalPolicy: ctx.approvalPolicy,
      threadId: ctx.threadId,
      nativeFork,
      useBoardMcp: ctx.useBoardMcp,
      cua: Boolean(ctx.cua),
      extraMcpServers: ctx.extraMcpServers,
      onForkMode: ctx.onForkMode,
      gatewayUrl: ctx.gatewayUrl,
      timeoutSec: ctx.timeoutSec,
      maxFreshTokens: ctx.maxFreshTokens,
      limits: ctx.limits,
      sandboxUpgraded: ctx.sandboxUpgraded,
      sessionsDir: ctx.sessionsDir,
      swarmId: ctx.swarmId,
      swarmAgent: ctx.swarmAgent,
      outputSchema: ctx.outputSchema,
    });
  },
};
