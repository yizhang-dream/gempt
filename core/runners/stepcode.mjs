import { scheduleTimeout } from '../timeout.mjs';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buildRunnerBaseEnv, cliSupportsFlag, findExecutable, isExecutableFile, resolveExecutableInvocation, terminateProcessTree } from './detect.mjs';
import { createRunJournal, extractTextOutput, getBoardMcpSpec, TurnInterrupted, isRunInterruptRequested } from './journal.mjs';
import { interruptRpcRun, runRpcTurn, steerRpcRun, supportsRpcMode } from './pi-rpc.mjs';
import { withTransportRetry } from './retry.mjs';

const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n');
}

function writeStepConfig(stepHome, spec, sandbox = 'workspace-write') {
  const configDir = join(stepHome, '.stepcode');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lines = [
    'defaultProjectTrust = "always"',
    `nonInteractiveApproval = ${JSON.stringify(sandbox === 'read-only' ? 'deny' : 'allow')}`,
    '',
  ];
  if (spec) {
    const [command, ...args] = spec.command;
    lines.push(
      '[mcp_servers.gempt_board]',
      `command = ${JSON.stringify(command)}`,
      `args = ${JSON.stringify(args)}`,
      '',
      '[mcp_servers.gempt_board.env]',
      ...Object.entries(spec.environment).map(([key, value]) => `${key} = ${JSON.stringify(String(value))}`),
      '',
    );
  }
  writeFileSync(join(configDir, 'config.toml'), lines.join('\n'), { mode: 0o600 });
}

export function resolveStepSessionStoreDir({ sessionsDir = '', previousRunDir = '' } = /** @type {Record<string, any>} */ ({})) {
  const cleanSessions = String(sessionsDir || '').trim();
  if (cleanSessions) return join(cleanSessions, 'step-home', '.stepcode', 'agent', 'sessions');
  const cleanPrev = String(previousRunDir || '').trim();
  if (cleanPrev) return join(cleanPrev, 'step-home', '.stepcode', 'agent', 'sessions');
  return '';
}

function linkSharedStepSessions(stepHome, sharedSessionsDir, platform = process.platform) {
  if (!sharedSessionsDir) return;
  mkdirSync(sharedSessionsDir, { recursive: true, mode: 0o700 });
  const agentDir = join(stepHome, '.stepcode', 'agent');
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const linkPath = join(agentDir, 'sessions');
  if (lstatSync(linkPath, { throwIfNoEntry: false })) return;
  try {
    symlinkSync(sharedSessionsDir, linkPath, platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
  }
}

function safeUserHomedir() {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}

export function buildStepChildEnv({
  env = process.env,
  stepHome,
  gatewayUrl = '',
  token = 'gempt-local',
  swarmId = '',
  swarmAgent = '',
  sessionsDir = '',
  configPath = '',
  sandbox = 'workspace-write',
  platform = process.platform,
  realHome = safeUserHomedir(),
} = /** @type {Record<string, any>} */ ({})) {
  const preset = sandbox === 'read-only' ? 'ask' : sandbox === 'danger-full-access' ? 'full-access' : 'approve-for-me';
  const extra = {
    HOME: stepHome,
    ...(platform === 'win32' ? { USERPROFILE: stepHome } : {}),
    STEP_BASE_URL: `${String(gatewayUrl).replace(/\/+$/, '')}/v1`,
    STEP_API_KEY: token,
    ...(!String(env.STEP_PERMISSION_PRESET || '').trim() ? { STEP_PERMISSION_PRESET: preset } : {}),
    STEP_NON_INTERACTIVE_APPROVAL: sandbox === 'read-only' ? 'deny' : 'allow',
  };
  for (const [key, candidate] of [
    ['GH_CONFIG_DIR', join(realHome, '.config', 'gh')],
    ['GIT_CONFIG_GLOBAL', join(realHome, '.gitconfig')],
    ['XDG_CONFIG_HOME', join(realHome, '.config')],
  ]) {
    if (!String(env[key] || '').trim() && existsSync(candidate)) extra[key] = candidate;
  }
  const realCacheHome = String(env.XDG_CACHE_HOME || '').trim() || join(realHome, '.cache');
  for (const [key, fallback] of [
    ['XDG_CACHE_HOME', realCacheHome],
    ['UV_CACHE_DIR', join(realCacheHome, 'uv')],
    ['PIP_CACHE_DIR', join(realCacheHome, 'pip')],
    ['NPM_CONFIG_CACHE', join(realHome, '.npm')],
    ['CUDA_CACHE_PATH', join(realHome, '.nv', 'ComputeCache')],
  ]) {
    if (!String(env[key] || '').trim()) extra[key] = fallback;
  }
  const realSsh = join(realHome, '.ssh');
  const stepSsh = join(stepHome, '.ssh');
  if (existsSync(realSsh) && !lstatSync(stepSsh, { throwIfNoEntry: false })) {
    try { symlinkSync(realSsh, stepSsh, 'dir'); } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return buildRunnerBaseEnv({
    env,
    gatewayUrl,
    apiKey: token,
    swarmId,
    swarmAgent,
    sessionsDir,
    configPath,
    extra,
  });
}

async function runJsonTurn(options) {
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
      return runJsonAttempt(active);
    }, { signal: active.ctx.signal });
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

async function runJsonAttempt({ runner, ctx, journal, childEnv, args, fork, boardMcp }) {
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
  journal.setGuardHandler?.(() => {
    terminateProcessTree(child);
  });
  let timedOut = false;
  let stderr = '';
  let error = '';
  let sawAssistant = false;
  let agentEnded = false;
  let seq = 0;
  const timer = scheduleTimeout(() => { timedOut = true; terminateProcessTree(child); }, ctx.timeoutSec ?? null);
  child.stderr?.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = new Promise((resolve) => rl.once('close', resolve));
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try { event = JSON.parse(trimmed); } catch { journal.appendDelta('step-raw', `${trimmed}\n`); return; }
    const sid = event.sessionId || event.session_id || event.entry?.data?.sessionId;
    if (typeof sid === 'string' && sid.trim() && sid !== fork?.id) journal.setIdentity(sid.trim());
    const message = event.message || event;
    if (event.type === 'error') error = String(event.error?.message || event.message || event.error || 'Step RPC error.');
    if (['message_start', 'message_end', 'message_update', 'turn_end'].includes(event.type) && message.role === 'assistant') {
      const text = messageText(message);
      const id = String(message.id || event.messageId || `step-message-${++seq}`);
      if (text) { sawAssistant = true; journal.completeMessage(id, text); }
      if (Array.isArray(message.content)) {
        for (const block of message.content) if (['thinking', 'reasoning'].includes(block?.type)) journal.recordReasoning(`${id}-thinking`, block.thinking || block.text || '');
      }
      if (message.usage) {
        const usage = { ...message.usage };
        if (usage.cacheRead != null || usage.cacheWrite != null) usage.cache = { read: usage.cacheRead, write: usage.cacheWrite };
        journal.recordUsage(usage, id);
      }
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const id = String(event.toolCallId || event.tool_call_id || event.id || `step-tool-${++seq}`);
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
    }
    if (event.type === 'agent_end') {
      agentEnded = true;
      if (Array.isArray(event.messages)) {
        event.messages.filter((entry) => entry?.role === 'assistant').forEach((entry, index) => {
          const text = messageText(entry);
          if (text) journal.completeMessage(String(entry.id || `step-agent-${index}`), text);
        });
      }
    }
  });
  child.stdin.on('error', () => {});
  child.stdin.end(String(fork?.prompt ?? ctx.prompt ?? ''));
  const exit = await new Promise((resolve, reject) => {
    child.once('error', (cause) => { rl.close(); reject(cause); });
    child.once('close', (code, signal) => resolve({ code, signal }));
  }).finally(() => {
    journal.setGuardHandler?.(null);
    timer?.();
  });
  await closed;
  const guardErr = journal.getGuardError?.();
  if (guardErr) {
    if (stderr.trim()) journal.recordStderr(stderr);
    journal.finish('interrupted', guardErr.message);
    throw guardErr;
  }
  if (isRunInterruptRequested(journal.directory)) {
    if (stderr.trim()) journal.recordStderr(stderr);
    journal.finish('interrupted', 'Step turn interrupted.');
    throw new TurnInterrupted('Step turn interrupted.');
  }
  if (timedOut) {
    const cause = new Error(`Step turn timed out after ${ctx.timeoutSec}s.`);
    throw cause;
  }
  if (sawAssistant && !agentEnded && !timedOut) {
    throw Object.assign(new Error('connection lost mid-reply: unexpected EOF'), { code: 'ECONNRESET' });
  }
  if (exit.code !== 0 || error) {
    const cause = new Error(error || stderr.trim() || `Step exited with code ${exit.code ?? exit.signal}`);
    throw cause;
  }
  const text = journal.getText();
  if (!text) {
    const cause = new Error('Step finished without an assistant message.');
    journal.finish('failed', cause.message);
    throw cause;
  }
  const result = {
    transport: 'cli',
    appliedEffort: ctx.effort || null,
    appliedReadOnly: ctx.sandbox === 'read-only' ? 'tool_allowlist' : null,
    forkMode: fork ? 'summary_fallback' : journal.record.fork_mode ?? null,
    runtimeCapabilities: { ...runner.capabilities, persistent: false, steer: false, fork: false, boardMcp },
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

export const stepcodeRunner = {
  id: 'step',
  label: 'Step',
  binaryNames: ['step', 'stepcode'],
  envVars: ['STEP_CLI_PATH', 'STEP_BIN', 'STEPCODE_BIN'],
  installHint: 'npm install -g @stepfun/stepcode',
  capabilities: Object.freeze({
    persistent: true,
    steer: true,
    askGemini: false,
    boardMcp: true,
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

  detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
    const configured = String(cfg?.execution?.cli_paths?.step || '').trim();
    const detection = { envVars: this.envVars, binaryNames: this.binaryNames, env, ...opts };
    let resolvedPath = findExecutable({ ...detection, configuredPath: configured });
    const autoDetectedPath = configured ? findExecutable(detection) : resolvedPath;
    if (!resolvedPath && opts.includeFallbackDirs !== false) {
      const fallback = join(opts.home || homedir(), '.stepcode', 'bin', 'step');
      if (isExecutableFile(fallback, opts.platform || process.platform)) resolvedPath = fallback;
    }
    return {
      id: this.id,
      label: this.label,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      configured_path: configured,
      auto_detected_path: autoDetectedPath || resolvedPath,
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
      limits: ctx.limits,
      maxFreshTokens: ctx.maxFreshTokens,
    });
    const cleanGateway = String(ctx.gatewayUrl || '').replace(/\/+$/, '');
    const token = String(ctx.apiKey || '').trim() || 'gempt-local';
    const boardSpec = getBoardMcpSpec({ swarmId: ctx.swarmId, swarmAgent: ctx.swarmAgent, sessionsDir: ctx.sessionsDir, configPath: ctx.configPath, env });
    const stepHome = join(journal.directory, 'step-home');
    mkdirSync(stepHome, { recursive: true, mode: 0o700 });
    writeStepConfig(stepHome, boardSpec, sandbox);
    const sharedSessionsDir = resolveStepSessionStoreDir({ sessionsDir: ctx.sessionsDir, previousRunDir: ctx.previousRunDir });
    linkSharedStepSessions(stepHome, sharedSessionsDir);
    const childEnv = buildStepChildEnv({
      env,
      stepHome,
      gatewayUrl: cleanGateway,
      token,
      swarmId: ctx.swarmId,
      swarmAgent: ctx.swarmAgent,
      sessionsDir: ctx.sessionsDir,
      configPath: ctx.configPath,
      sandbox,
    });
    const model = ctx.model ? (String(ctx.model).startsWith('step/') ? String(ctx.model) : `step/${ctx.model}`) : '';
    const level = String(ctx.effort || '').toLowerCase();
    const args = [
      '--provider', 'step',
      ...(model ? ['--model', model] : []),
      '--approval-mode', 'auto',
      '--non-interactive-approval', sandbox === 'read-only' ? 'deny' : 'allow',
      ...(sandbox === 'read-only' ? ['--tools', 'read,grep,find,ls'] : []),
      ...(EFFORT_LEVELS.includes(level) ? ['--thinking', level] : []),
      ...(sharedSessionsDir && cliSupportsFlag(ctx.cliPath, /--session-dir\b/, [], { cwd: ctx.cwd, env })
        ? ['--session-dir', sharedSessionsDir] : []),
      '--no-update-check',
      '--no-approve',
    ];
    const resumeId = ctx.nativeFork?.id ? null : ctx.runnerSessionId || null;
    if (resumeId) {
      journal.setIdentity(resumeId);
      args.push('--resume', String(resumeId));
    }
    if (supportsRpcMode(ctx.cliPath, ctx, 'GEMPT_STEP_FORCE_JSON')) {
      const rpc = await runRpcTurn({ runner: this, ctx, journal, args: ['--mode', 'rpc', ...args], childEnv, fork: ctx.nativeFork || null });
      if (!rpc.fallback) return rpc.result;
    }
    if (ctx.nativeFork) {
      journal.setRuntimeMeta({ forkMode: 'summary_fallback' });
      await ctx.onForkMode?.('summary_fallback');
    }
    const fallbackArgs = ['--mode', 'json', ...args];
    return runJsonTurn({ runner: this, ctx, journal, childEnv, args: fallbackArgs, fork: ctx.nativeFork || null, boardMcp: Boolean(boardSpec) });
  },

  steer(record, message) {
    return steerRpcRun(record, message, this.id);
  },

  interrupt(record, opts = /** @type {Record<string, any>} */ ({})) {
    return interruptRpcRun(record, opts, this.id);
  },
};
