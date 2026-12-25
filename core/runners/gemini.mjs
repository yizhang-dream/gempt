import { scheduleTimeout } from '../timeout.mjs';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  buildRunnerBaseEnv,
  findExecutable,
  resolveExecutableInvocation,
  terminateProcessTree,
} from './detect.mjs';
import {
  createRunJournal,
  getBoardMcpSpec,
  TurnInterrupted,
  isRunInterruptRequested,
  markRunInterruptRequested,
} from './journal.mjs';

function copyGeminiChats(previousRunDir, settingsDir) {
  if (!previousRunDir) return false;
  const previousSettings = join(previousRunDir, 'gemini-home', '.gemini');
  const previousTmp = join(previousSettings, 'tmp');
  if (!existsSync(previousTmp)) return false;
  const registry = join(previousSettings, 'projects.json');
  if (existsSync(registry)) copyFileSync(registry, join(settingsDir, 'projects.json'));
  let restored = false;
  for (const project of readdirSync(previousTmp, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const chats = join(previousTmp, project.name, 'chats');
    if (!existsSync(chats)) continue;
    cpSync(chats, join(settingsDir, 'tmp', project.name, 'chats'), { recursive: true });
    restored = true;
  }
  return restored;
}

export const geminiRunner = {
  id: 'gemini',
  label: 'Gemini CLI',
  binaryNames: ['gemini'],
  envVars: ['GEMINI_CLI_PATH', 'GEMINI_BIN'],
  installHint: 'npm install -g @google/gemini-cli',
  capabilities: Object.freeze({
    persistent: false,
    steer: false,
    askGemini: false,
    boardMcp: true,
    cuaMcp: false,
    osSandbox: false,
    resume: true,
    fork: false,
    interrupt: true,
    readOnly: 'plan_mode',
    effort: false,
    reconcile: false,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = {}, env = process.env, opts = {}) {
    const configured = String(cfg?.execution?.cli_paths?.gemini || '').trim();
    const resolvedPath = findExecutable({
      configuredPath: configured,
      envVars: this.envVars,
      binaryNames: this.binaryNames,
      env,
      ...opts,
    });
    const autoDetectedPath = configured
      ? findExecutable({ envVars: this.envVars, binaryNames: this.binaryNames, env, ...opts })
      : resolvedPath;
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
    const {
      cliPath,
      env = process.env,
      runFile,
      runDir,
      previousRunDir,
      sessionId,
      onIdentity,
      onSessionMissing,
      prompt,
      cwd,
      model,
      sandbox = 'workspace-write',
      threadId,
      runnerSessionId,
      gatewayUrl,
      apiKey,
      timeoutSec = null,
      sessionsDir,
      configPath,
      swarmId,
      swarmAgent,
    } = ctx;

    const invocation = resolveExecutableInvocation(cliPath, {
      env,
      npmEntryRelative: 'node_modules/@google/gemini-cli/dist/index.js',
    });
    const cleanGateway = String(gatewayUrl || '').replace(/\/+$/, '');
    const token = String(apiKey || '').trim() || 'gempt-local';
    const childEnv = buildRunnerBaseEnv({
      env,
      gatewayUrl: cleanGateway,
      apiKey: token,
      swarmId,
      swarmAgent,
      sessionsDir,
      configPath,
      extra: {
        ...(env.GEMINI_CLI_TRUST_WORKSPACE === undefined ? { GEMINI_CLI_TRUST_WORKSPACE: 'true' } : {}),
        ...(cleanGateway ? {
          GEMINI_API_BASE: cleanGateway,
          GOOGLE_GEMINI_BASE_URL: cleanGateway,
          GEMINI_API_KEY: token,
        } : {}),
      },
    });

    let temporaryDir;
    let child;
    let journal;
    let meta;
    let stdinPrompt;
    try {
      const boardMcp = getBoardMcpSpec({ swarmId, swarmAgent, sessionsDir, configPath, env });
      let resume = runnerSessionId;
      let turnPrompt = prompt;
      if (cleanGateway || boardMcp) {
        if (!childEnv.GEMINI_CLI_HOME) {
          const baseDir = runDir || (temporaryDir = mkdtempSync(join(tmpdir(), 'gempt-gemini-')));
          childEnv.GEMINI_CLI_HOME = resolve(baseDir, 'gemini-home');
        }
        const settingsDir = join(resolve(childEnv.GEMINI_CLI_HOME), '.gemini');
        const settingsPath = join(settingsDir, 'settings.json');
        const existingSettings = existsSync(settingsPath);
        mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
        const settings = existingSettings ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
        if (cleanGateway && !existingSettings) settings.security = { auth: { selectedType: 'gemini-api-key' } };
        if (boardMcp) {
          const [command, ...args] = boardMcp.command;
          settings.mcpServers = {
            ...(settings.mcpServers || {}),
            gempt_board: { command, args, env: boardMcp.environment, trust: true },
          };
        }
        writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 });
        // Gemini stores native chats inside its CLI home. Older GemPT turns can replay their saved transcript.
        if (resume && !copyGeminiChats(previousRunDir, settingsDir) && onSessionMissing) {
          resume = undefined;
          turnPrompt = onSessionMissing();
        }
      }

      journal = createRunJournal({
        runFile,
        sessionId,
        cli: this.id,
        model,
        sandbox,
        timeoutSec,
        threadId: resume || (!runnerSessionId ? threadId : undefined),
        onIdentity,
      });
      const promptText = String(turnPrompt || '');
      meta = journal.setRuntimeMeta({
        transport: 'cli', appliedEffort: null, appliedReadOnly: sandbox === 'read-only' ? 'plan_mode' : null,
        forkMode: journal.record.fork_mode ?? null,
        runtimeCapabilities: { ...this.capabilities },
      });
      const useInlinePrompt = promptText.length <= 4000 && !invocation.options.windowsVerbatimArguments;
      stdinPrompt = useInlinePrompt ? '' : promptText;
      const args = ['-p', useInlinePrompt ? promptText : '', '--output-format', 'stream-json'];
      if (model) args.push('--model', model);
      if (resume) args.push('--resume', String(resume));
      if (sandbox === 'read-only') args.push('--approval-mode', 'plan', '--skip-trust');

      child = spawn(invocation.command, invocation.buildArgs(args), {
        cwd,
        env: childEnv,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        ...invocation.options,
      });
    } catch (error) {
      if (temporaryDir) rmSync(temporaryDir, { recursive: true, force: true });
      throw error;
    }
    journal.setRunnerPid(child.pid);

    let timedOut = false;
    let stderr = '';
    let resultText = '';
    let resultError = '';
    let msgCounter = 0;
    let reasoning = '';
    const toolNames = new Map();

    const timer = scheduleTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, timeoutSec);

    child.stderr?.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });

    const handleEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      const sid = ev.session_id || ev.sessionId;
      if (typeof sid === 'string' && sid.trim()) {
        journal.setIdentity(sid.trim());
      }
      const isThought = ['thought', 'thinking', 'reasoning'].includes(ev.type)
        || ev.thought === true || ev.thinking === true;
      const thought = isThought ? (ev.text || ev.content || ev.delta || ev.thought || ev.thinking || ev.reasoning)
        : (ev.thought || ev.thinking || ev.reasoning);
      const thoughtText = typeof thought === 'string' ? thought : thought?.text;
      if (thoughtText) {
        reasoning += thoughtText;
        journal.recordReasoning('gemini-reasoning', reasoning);
      }
      if (isThought) return;
      if (ev.type === 'message' && (ev.role === 'assistant' || ev.role === 'model' || !ev.role)) {
        const chunk = typeof ev.content === 'string' ? ev.content : (typeof ev.text === 'string' ? ev.text : '');
        if (chunk) {
          if (ev.delta) journal.appendDelta('gemini-msg', chunk);
          else journal.completeMessage(`gemini-msg-${++msgCounter}`, chunk);
        }
        return;
      }
      if (ev.type === 'tool_use') {
        const toolId = String(ev.tool_id || ev.id || `tool-${++msgCounter}`);
        const name = String(ev.tool_name || ev.name || '');
        toolNames.set(toolId, name);
        const params = ev.parameters || ev.input || {};
        if (/shell|bash|command/i.test(name)) {
          journal.recordCommand(toolId, String(params.command || params.cmd || ''), null, '');
        } else if (/write|edit|replace/i.test(name)) {
          const file = params.file_path || params.path;
          if (file) journal.recordFiles(toolId, [file]);
        }
        return;
      }
      if (ev.type === 'tool_result') {
        const toolId = String(ev.tool_id || ev.id || '');
        if (toolId && /shell|bash|command/i.test(toolNames.get(toolId) || '')) {
          const out = typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output || '');
          journal.recordCommand(toolId, undefined, ev.status === 'error' ? 1 : 0, out);
        }
        return;
      }
      if (ev.type === 'result') {
        if (ev.stats || ev.usage) journal.recordUsage({ ...ev.usage, ...ev.stats });
        if (typeof ev.response === 'string' && ev.response.trim()) resultText = ev.response.trim();
        else if (typeof ev.result === 'string' && ev.result.trim()) resultText = ev.result.trim();
        if (ev.status === 'error' || ev.error) {
          resultError = String(ev.error?.message || ev.error || 'Gemini CLI reported error.');
        }
      }
    };

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const rlClosed = new Promise((r) => rl.once('close', r));
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        handleEvent(JSON.parse(trimmed));
      } catch {
        journal.appendDelta('gemini-raw', `${trimmed}\n`);
      }
    });

    child.stdin.on('error', () => {});
    child.stdin.end(stdinPrompt);

    const exitResult = await new Promise((resolveExit, rejectExit) => {
      child.once('error', (err) => {
        rl.close();
        rejectExit(err);
      });
      child.once('close', (code, signal) => resolveExit({ code, signal }));
    }).finally(() => {
      timer?.();
      if (temporaryDir) rmSync(temporaryDir, { recursive: true, force: true });
    });
    await rlClosed;

    const guardErr = journal.getGuardError?.();
    if (guardErr) {
      if (stderr.trim()) journal.recordStderr(stderr);
      journal.finish('interrupted', guardErr.message);
      throw guardErr;
    }
    if (isRunInterruptRequested(journal.directory)) {
      if (stderr.trim()) journal.recordStderr(stderr);
      journal.finish('interrupted', 'Gemini turn interrupted.');
      throw new TurnInterrupted('Gemini turn interrupted.');
    }
    if (timedOut) {
      const msg = `Gemini turn timed out after ${timeoutSec}s.`;
      journal.finish('failed', msg);
      throw new Error(msg);
    }
    if (exitResult.code !== 0 || resultError) {
      const detail = resultError || stderr.trim() || `Gemini exited with code ${exitResult.code ?? exitResult.signal}`;
      journal.finish('failed', detail);
      throw new Error(detail);
    }

    const finalText = journal.getText() || resultText;
    if (!finalText) {
      journal.finish('failed', 'Gemini finished without an assistant message.');
      throw new Error('Gemini finished without an assistant message.');
    }
    if (!journal.getText() && resultText) {
      journal.completeMessage('gemini-final', resultText);
    }
    journal.finish('completed');

    return {
      ...meta,
      threadId: journal.getThreadId(),
      runnerSessionId: journal.getRunnerSessionId(),
      turnId: journal.getTurnId(),
      sandbox,
      text: finalText,
      elapsedSec: journal.getElapsedSec(),
      commands: journal.getCommands(),
      usage: journal.getUsage(),
    };
  },

  async interrupt(record, { runDir }) {
    if (runDir) markRunInterruptRequested(runDir);
    terminateProcessTree(record.runner_pid || record.pid);
    return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
  },
};
