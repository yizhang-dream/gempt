import { scheduleTimeout } from '../timeout.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildRunnerBaseEnv, cliSupportsFlag, findExecutable, resolveExecutableInvocation, terminateProcessTree } from './detect.mjs';
import { createRunJournal, extractTextOutput, TurnInterrupted, isRunInterruptRequested } from './journal.mjs';
import { interruptRpcRun, runRpcTurn, steerRpcRun, supportsRpcMode } from './pi-rpc.mjs';

const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function recordUsage(raw, journal, id) {
  if (!raw || typeof raw !== 'object') return;
  if (raw.cacheRead != null || raw.cacheWrite != null) raw = { ...raw, cache: { read: raw.cacheRead, write: raw.cacheWrite } };
  journal.recordUsage(raw, id);
}

function recordMessage(message, index, finished, journal, state) {
  const id = `pi-msg-${index}`;
  const previous = state.messages[index] || {};
  const text = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
  if (text && (text !== previous.text || (finished && !previous.finished))) {
    if (!finished && text.startsWith(previous.text || '')) journal.appendDelta(id, text.slice(previous.text?.length || 0));
    else journal.completeMessage(id, text);
  }
  const usage = JSON.stringify(message.usage) ?? previous.usage;
  if (usage !== previous.usage) recordUsage(message.usage, journal, id);
  const thought = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'thinking').map((block) => block.thinking).join('\n') : '';
  if (thought && thought !== previous.thought) journal.recordReasoning(`${id}-thinking`, thought);
  state.messages[index] = { text: text || previous.text, usage, thought, finished: finished || previous.finished };
  if (finished && ['error', 'aborted'].includes(message.stopReason)) state.error = message.errorMessage || `Pi request ${message.stopReason}.`;
}

function ingestLegacy(event, journal, state) {
  if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
    const id = String(event.toolCallId || event.tool_call_id || event.id || `pi-tool-${++state.toolSeq}`);
    const name = String(event.toolName || event.tool_name || event.name || '');
    const input = event.args || event.input || event.arguments || {};
    const command = input.command || input.cmd || event.command;
    if (/bash|shell|command/i.test(name) || command) {
      const result = event.result ?? event.output;
      const output = extractTextOutput(result?.output ?? result?.content ?? result ?? event.content ?? '');
      const ending = event.type === 'tool_execution_end';
      const exitCode = event.exitCode ?? event.exit_code ?? result?.exitCode ?? result?.details?.execution?.exitCode
        ?? (ending ? (event.isError || event.is_error || result?.isError ? 1 : 0) : null);
      journal.recordCommand(id, command, exitCode, output);
    } else if (/edit|write|patch/i.test(name)) {
      const path = input.file_path || input.filePath || input.path || event.path;
      if (path) journal.recordFiles(id, [path]);
    }
    return;
  }
  if (event.type === 'agent_end') {
    const messages = Array.isArray(event.messages) ? event.messages : [event.message];
    messages.filter((message) => message?.role === 'assistant').forEach((message, index) => recordMessage(message, index, true, journal, state));
    return;
  }
  if (!['message_update', 'message_end', 'turn_end'].includes(event.type)) return;
  if (event.message?.role === 'assistant') {
    recordMessage(event.message, state.turnIndex, event.type !== 'message_update', journal, state);
    if (event.type === 'turn_end') state.turnIndex++;
  }
}

async function runJsonTurn({ runner, ctx, journal, childEnv, args, resumeId, fork }) {
  const invocation = resolveExecutableInvocation(ctx.cliPath, { env: ctx.env || process.env });
  const child = spawn(invocation.command, invocation.buildArgs(args), {
    cwd: ctx.cwd,
    env: childEnv,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...invocation.options,
  });
  journal.setRunnerPid(child.pid);
  let timedOut = false;
  let stderr = '';
  const state = { turnIndex: 0, toolSeq: 0, messages: [], error: '', sessionFile: resumeId };
  const timer = scheduleTimeout(() => {
    timedOut = true;
    terminateProcessTree(child);
  }, ctx.timeoutSec ?? null);
  child.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = new Promise((resolve) => rl.once('close', resolve));
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try { event = JSON.parse(trimmed); } catch {
      journal.appendDelta('pi-raw', `${trimmed}\n`);
      return;
    }
    const sid = event.session_id || event.sessionId;
    if (typeof sid === 'string' && sid.trim() && !state.sessionFile) journal.setIdentity(sid.trim());
    ingestLegacy(event, journal, state);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(String(ctx.prompt ?? ''));
  const exit = await new Promise((resolve, reject) => {
    child.once('error', (error) => { rl.close(); reject(error); });
    child.once('close', (code, signal) => resolve({ code, signal }));
  }).finally(() => timer?.());
  await closed;
  if (isRunInterruptRequested(journal.directory)) {
    if (stderr.trim()) journal.recordStderr(stderr);
    journal.finish('interrupted', 'Pi turn interrupted.');
    throw new TurnInterrupted('Pi turn interrupted.');
  }
  if (timedOut) {
    const error = new Error(`Pi turn timed out after ${ctx.timeoutSec}s.`);
    journal.finish('failed', error.message);
    throw error;
  }
  if (exit.code !== 0 || state.error) {
    const error = new Error(state.error || stderr.trim() || `Pi exited with code ${exit.code ?? exit.signal}`);
    journal.finish('failed', error.message);
    throw error;
  }
  const text = journal.getText();
  if (!text) {
    const error = new Error('Pi finished without an assistant message.');
    journal.finish('failed', error.message);
    throw error;
  }
  const result = {
    transport: 'cli',
    appliedEffort: ctx.effort || null,
    appliedReadOnly: ctx.sandbox === 'read-only' ? runner.capabilities.readOnly : null,
    forkMode: fork ? 'summary_fallback' : journal.record.fork_mode ?? null,
    runtimeCapabilities: { ...runner.capabilities, persistent: false, steer: false, resume: true, fork: false },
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
  return result;
}

export const piRunner = {
  id: 'pi',
  label: 'Pi',
  binaryNames: ['pi'],
  envVars: ['PI_CLI_PATH', 'PI_BIN'],
  installHint: 'npm install -g @mariozechner/pi-coding-agent',
  capabilities: Object.freeze({
    persistent: true,
    steer: true,
    askGemini: false,
    boardMcp: false,
    cuaMcp: false,
    osSandbox: false,
    resume: true,
    fork: true,
    interrupt: true,
    readOnly: 'tool_allowlist',
    effort: true,
    reconcile: false,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = {}, env = process.env, opts = {}) {
    const configured = String(cfg?.execution?.cli_paths?.pi || '').trim();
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
      threadId: ctx.nativeFork?.id ? null : ctx.runnerSessionId || ctx.threadId,
      onIdentity: ctx.onIdentity,
    });
    const cleanGateway = String(ctx.gatewayUrl || '').replace(/\/+$/, '');
    const token = String(ctx.apiKey || '').trim() || 'gempt-local';
    const supports = (flag) => cliSupportsFlag(ctx.cliPath, flag, [], { cwd: ctx.cwd, env });
    const level = String(ctx.effort || '').toLowerCase();
    const effortArgs = EFFORT_LEVELS.includes(level) && supports(/--thinking\b/) ? ['--thinking', level] : [];
    let temporaryDir;
    let agentDir;
    let resumeId = ctx.nativeFork?.id ? null : ctx.runnerSessionId || null;
    if (!ctx.nativeFork && !resumeId && (ctx.sessionId || ctx.sessionsDir)) {
      const dir = join(ctx.sessionsDir || dirname(ctx.runFile), 'pi-sessions');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const key = ctx.sessionId ? createHash('sha256').update(ctx.sessionId).digest('hex') : randomUUID();
      resumeId = join(dir, `${key}.jsonl`);
    }
    if (resumeId) journal.setIdentity(resumeId);
    const childEnv = buildRunnerBaseEnv({
      env,
      gatewayUrl: cleanGateway,
      apiKey: token,
      swarmId: ctx.swarmId,
      swarmAgent: ctx.swarmAgent,
      sessionsDir: ctx.sessionsDir,
      configPath: ctx.configPath,
    });
    try {
      if (cleanGateway && ctx.model) {
        const baseDir = ctx.runDir || (temporaryDir = mkdtempSync(join(tmpdir(), 'gempt-pi-')));
        agentDir = join(baseDir, 'pi-agent');
        mkdirSync(agentDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { gempt: {
          baseUrl: `${cleanGateway}/v1`, apiKey: token, api: 'openai-completions', models: [{ id: ctx.model, name: ctx.model }],
        } } }), { mode: 0o600 });
        childEnv.PI_CODING_AGENT_DIR = agentDir;
      }
      const baseArgs = [
        ...(cleanGateway && ctx.model ? ['--provider', 'gempt'] : []),
        ...(ctx.model ? ['--model', ctx.model] : []),
        ...(sandbox === 'read-only' ? ['--tools', 'read,grep,find,ls'] : []),
        ...effortArgs,
      ];
      if (supportsRpcMode(ctx.cliPath, ctx, 'GEMPT_PI_FORCE_JSON')) {
        const args = ['--mode', 'rpc', ...baseArgs];
        if (!ctx.nativeFork && resumeId) args.push('--session', String(resumeId));
        const rpc = await runRpcTurn({ runner: this, ctx, journal, args, childEnv, fork: ctx.nativeFork || null });
        if (!rpc.fallback) return rpc.result;
      }
      if (ctx.nativeFork) {
        journal.setRuntimeMeta({ forkMode: 'summary_fallback' });
        await ctx.onForkMode?.('summary_fallback');
      }
      const args = ['-p', '--mode', 'json',
        ...(cleanGateway && ctx.model ? ['--provider', 'gempt'] : []),
        ...(ctx.model ? ['--model', ctx.model] : []),
        ...(resumeId && !ctx.nativeFork ? ['--session', String(resumeId)] : ['--no-session']),
        ...(sandbox === 'read-only' ? ['--tools', 'read,grep,find,ls'] : []),
        ...effortArgs];
      return await runJsonTurn({ runner: this, ctx, journal, childEnv, args, resumeId, fork: ctx.nativeFork || null });
    } finally {
      if (temporaryDir) rmSync(temporaryDir, { recursive: true, force: true });
    }
  },

  steer(record, message) {
    return steerRpcRun(record, message, this.id);
  },

  interrupt(record, opts = {}) {
    return interruptRpcRun(record, opts, this.id);
  },
};
