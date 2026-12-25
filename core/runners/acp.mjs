import { buildRunnerBaseEnv, findExecutable, terminateProcessTree } from './detect.mjs';
import { createRunJournal, extractTextOutput, TurnInterrupted, isRunInterruptRequested, markRunInterruptRequested } from './journal.mjs';
import { StdioDuplex } from './stdio-duplex.mjs';

const liveRuns = new Map();
const DEFAULT_CAPABILITIES = Object.freeze({
  persistent: true,
  steer: false,
  askGemini: false,
  boardMcp: false,
  cuaMcp: false,
  osSandbox: false,
  resume: false,
  fork: false,
  interrupt: true,
  readOnly: 'none',
  effort: false,
  reconcile: false,
  structuredOutput: true,
  usage: true,
});

function updateText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(updateText).filter(Boolean).join('');
  if (!content || typeof content !== 'object') return '';
  if (typeof content.text === 'string') return content.text;
  return '';
}

function recordUpdate(update, journal, sessionId, state) {
  if (!update || typeof update !== 'object') return;
  if (update.sessionUpdate === 'agent_message_chunk') {
    const text = updateText(update.content);
    if (text) journal.appendDelta(`acp-${sessionId || 'message'}`, text);
    return;
  }
  if (update.sessionUpdate === 'agent_thought_chunk') {
    const text = updateText(update.content);
    if (text) journal.recordReasoning(`acp-thought-${++state.thoughtSeq}`, text);
    return;
  }
  if (update.usage) journal.recordUsage(update.usage);
  if (update.sessionUpdate === 'tool_call') {
    const id = String(update.toolCallId || `acp-tool-${++state.toolSeq}`);
    const input = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
    if (update.kind === 'execute' || input.command || input.cmd) {
      state.execTools.add(id);
      journal.recordCommand(id, input.command || input.cmd || update.title || '', null, '');
    } else if (['edit', 'delete', 'move'].includes(update.kind)) {
      const paths = Array.isArray(update.locations) ? update.locations.map((entry) => entry?.path).filter(Boolean) : [];
      if (paths.length) journal.recordFiles(id, paths);
    }
    return;
  }
  if (update.sessionUpdate === 'tool_call_update') {
    const id = String(update.toolCallId || '');
    const input = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {};
    if (id && (state.execTools.has(id) || update.kind === 'execute' || input.command || input.cmd)) {
      state.execTools.add(id);
      const exitCode = update.status === 'failed' ? 1 : update.status === 'completed' ? 0 : null;
      const out = extractTextOutput(update.rawOutput ?? update.content ?? '');
      journal.recordCommand(id, input.command || input.cmd || undefined, exitCode, out);
    }
  }
}

export function createAcpRunner(options = /** @type {Record<string, any>} */ ({})) {
  const settings = {
    id: options.id || 'acp',
    label: options.label || 'ACP',
    binaryNames: options.binaryNames || ['acp'],
    envVars: options.envVars || ['ACP_CLI_PATH', 'ACP_BIN'],
    installHint: options.installHint || 'Install an ACP-compatible coding agent and configure its executable path.',
    args: options.args || [],
    protocolVersion: options.protocolVersion ?? 1,
    clientInfo: options.clientInfo || { name: 'gempt', version: '1.0.2' },
    clientCapabilities: options.clientCapabilities || {},
    startupTimeoutSec: options.startupTimeoutSec ?? 5,
    shutdownGraceMs: options.shutdownGraceMs ?? 1000,
  };
  const capabilities = Object.freeze({ ...DEFAULT_CAPABILITIES, ...(options.capabilities || {}) });

  const runner = {
    id: settings.id,
    label: settings.label,
    binaryNames: [...settings.binaryNames],
    envVars: [...settings.envVars],
    installHint: settings.installHint,
    capabilities,

    detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
      const configured = String(cfg?.execution?.cli_paths?.[this.id] || '').trim();
      const detection = { envVars: this.envVars, binaryNames: this.binaryNames, env, ...opts };
      const resolvedPath = findExecutable({ ...detection, configuredPath: configured });
      const autoDetectedPath = configured ? findExecutable(detection) : resolvedPath;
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
      const env = ctx.env || process.env;
      const sandbox = ctx.sandbox || 'workspace-write';
      const journal = createRunJournal({
        runFile: ctx.runFile,
        sessionId: ctx.sessionId,
        cli: this.id,
        model: ctx.model,
        sandbox,
        timeoutSec: ctx.timeoutSec ?? null,
        threadId: ctx.runnerSessionId || ctx.threadId,
        onIdentity: ctx.onIdentity,
      });
      const meta = journal.setRuntimeMeta({
        transport: 'acp',
        appliedEffort: null,
        appliedReadOnly: sandbox === 'read-only' ? this.capabilities.readOnly : null,
        forkMode: journal.record.fork_mode ?? null,
        runtimeCapabilities: { ...this.capabilities },
      });
      const childEnv = buildRunnerBaseEnv({
        env,
        gatewayUrl: ctx.gatewayUrl,
        apiKey: ctx.apiKey,
        swarmId: ctx.swarmId,
        swarmAgent: ctx.swarmAgent,
        sessionsDir: ctx.sessionsDir,
        configPath: ctx.configPath,
      });
      const args = [...settings.args, ...(Array.isArray(ctx.acpArgs) ? ctx.acpArgs : [])];
      const state = { thoughtSeq: 0, toolSeq: 0, execTools: new Set() };
      let activeSessionId = null;
      let completed = false;
      let stderr = '';
      let transport;

      const handleMessage = (message) => {
        if (!message || typeof message !== 'object' || !message.method) return;
        if (message.id != null) {
          try {
            transport.write({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: `Method not found: ${message.method}` },
            });
          } catch {}
        }
        if (message.method !== 'session/update') return;
        const params = message.params && typeof message.params === 'object' ? message.params : {};
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : activeSessionId;
        if (sessionId && sessionId !== activeSessionId) {
          activeSessionId = sessionId;
          journal.setIdentity(sessionId);
          const live = liveRuns.get(journal.record.run_id);
          if (live) live.sessionId = sessionId;
        }
        recordUpdate(params.update || params, journal, sessionId, state);
      };

      try {
        transport = new StdioDuplex({
          cliPath: ctx.cliPath,
          args,
          cwd: ctx.cwd,
          env: childEnv,
          onMessage: handleMessage,
          onMalformedLine: (line) => journal.appendDelta('acp-raw', `${line}\n`),
          onStderr: (chunk) => { stderr += chunk; },
        });
        journal.setRunnerPid(transport.child.pid);
        liveRuns.set(journal.record.run_id, { transport, sessionId: null, shutdownGraceMs: settings.shutdownGraceMs });

        await transport.jsonRpcRequest('initialize', {
          protocolVersion: ctx.protocolVersion ?? settings.protocolVersion,
          clientCapabilities: ctx.clientCapabilities || settings.clientCapabilities,
          clientInfo: settings.clientInfo,
        }, { timeoutSec: settings.startupTimeoutSec, timeoutMessage: 'ACP initialization timed out.' });

        const created = await transport.jsonRpcRequest('session/new', {
          cwd: ctx.cwd || process.cwd(),
          mcpServers: Array.isArray(ctx.mcpServers) ? ctx.mcpServers : [],
        }, { timeoutSec: settings.startupTimeoutSec, timeoutMessage: 'ACP session creation timed out.' });
        activeSessionId = created?.sessionId;
        if (typeof activeSessionId !== 'string' || !activeSessionId.trim()) throw new Error('ACP session/new did not return a session ID.');
        activeSessionId = activeSessionId.trim();
        journal.setIdentity(activeSessionId);
        const live = liveRuns.get(journal.record.run_id);
        if (live) live.sessionId = activeSessionId;

        const promptResult = await transport.jsonRpcRequest('session/prompt', {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: String(ctx.prompt ?? '') }],
        }, { timeoutSec: ctx.timeoutSec ?? null, timeoutMessage: `ACP turn timed out after ${ctx.timeoutSec}s.` });
        if (isRunInterruptRequested(journal.directory)) throw new TurnInterrupted('ACP turn interrupted.');
        if (promptResult?.usage) journal.recordUsage(promptResult.usage);
        if (promptResult?.stopReason === 'cancelled') throw new Error('ACP prompt was cancelled.');
        completed = true;

        const text = journal.getText();
        if (!text) throw new Error('ACP finished without an assistant message.');
        const result = {
          ...meta,
          threadId: journal.getThreadId(),
          runnerSessionId: journal.getRunnerSessionId(),
          turnId: journal.getTurnId(),
          sandbox,
          text,
          elapsedSec: journal.getElapsedSec(),
          commands: journal.getCommands(),
          usage: journal.getUsage(),
        };
        journal.setRuntimeMeta(result);
        journal.finish('completed');
        return result;
      } catch (error) {
        const guardErr = journal.getGuardError?.();
        const effectiveError = guardErr || error;
        if (stderr.trim()) journal.recordStderr(stderr);
        if (guardErr) {
          journal.finish('interrupted', guardErr.message);
          throw guardErr;
        }
        if (effectiveError instanceof TurnInterrupted || isRunInterruptRequested(journal.directory)) {
          journal.finish('interrupted', 'ACP turn interrupted.');
          throw new TurnInterrupted('ACP turn interrupted.');
        }
        journal.finish('failed', effectiveError.message);
        throw effectiveError;
      } finally {
        if (transport) {
          if (activeSessionId && !completed) {
            try { transport.notify('session/cancel', { sessionId: activeSessionId }); } catch {}
          }
          await transport.close({ graceMs: settings.shutdownGraceMs });
        }
        liveRuns.delete(journal.record.run_id);
      }
    },

    async interrupt(record, { runDir } = /** @type {Record<string, any>} */ ({})) {
      if (runDir) markRunInterruptRequested(runDir);
      const live = liveRuns.get(record?.run_id);
      if (live) {
        if (live.sessionId) {
          try { live.transport.notify('session/cancel', { sessionId: live.sessionId }); } catch {}
        }
        await live.transport.close({ graceMs: live.shutdownGraceMs ?? 250 });
      }
      terminateProcessTree(record.runner_pid || record.pid);
      return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
    },
  };

  return runner;
}

export const acpRunner = createAcpRunner();
