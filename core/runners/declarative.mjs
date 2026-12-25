import { scheduleTimeout } from '../timeout.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  buildRunnerBaseEnv,
  cliSupportsFlag,
  findExecutable,
  isUsableCopilotExecutable,
  resolveExecutableInvocation,
  terminateProcessTree,
} from './detect.mjs';
import {
  createRunJournal,
  extractTextOutput,
  TurnInterrupted,
  isRunInterruptRequested,
  markRunInterruptRequested,
} from './journal.mjs';

export const DECLARATIVE_SPECS = [
  {
    id: 'cursor',
    label: 'Cursor Agent',
    binaryNames: ['cursor-agent', 'agent'],
    envVars: ['CURSOR_CLI_PATH', 'CURSOR_AGENT_BIN'],
    installHint: 'curl https://cursor.com/install -fsS | bash',
    readOnly: 'plan_mode',
    buildArgs: ({ model, runnerSessionId, sandbox, supports }) => [
      '-p', '--output-format', 'stream-json',
      ...(supports(/--stream-partial-output\b/) ? ['--stream-partial-output'] : []),
      ...(supports(/--trust\b/) ? ['--trust'] : []),
      ...(model ? ['--model', model] : []),
      ...(runnerSessionId ? ['--resume', runnerSessionId] : []),
      ...(sandbox === 'read-only' ? ['--mode', 'ask'] : (supports(/(?:^|\s)-f,\s*--force\b|--force\b/) ? ['--force'] : [])),
    ],
    extraEnv: ({ gatewayUrl, apiKey }) => gatewayUrl
      ? { CURSOR_API_BASE_URL: `${gatewayUrl}/v1`, CURSOR_API_ENDPOINT: `${gatewayUrl}/v1`, CURSOR_API_KEY: apiKey }
      : {},
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    binaryNames: ['kimi'],
    envVars: ['KIMI_CLI_PATH', 'KIMI_BIN'],
    installHint: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    readOnly: 'plan_mode',
    effort: (level, supports) => {
      const off = ['none', 'off'].includes(level);
      const flag = off ? '--no-thinking' : '--thinking';
      return supports(off ? /--no-thinking\b(?!-)/ : /--thinking\b(?!-)/) ? [flag] : [];
    },
    buildArgs: ({ model, sandbox, runnerSessionId, supports, prompt }) => {
      const usesPromptFlag = supports(/--prompt\b/) && !supports(/--print\b/);
      if (usesPromptFlag) {
        return [
          '-p', prompt, '--output-format', 'stream-json',
          ...(model ? ['-m', model] : []),
          ...(sandbox === 'read-only' ? ['--plan'] : []),
          ...(runnerSessionId ? ['-S', runnerSessionId] : []),
        ];
      }
      return ['--print', '--output-format', 'stream-json',
        ...(model ? ['--model', model] : []), ...(sandbox === 'read-only' ? ['--plan'] : []),
        ...(runnerSessionId ? ['--session', runnerSessionId] : [])];
    },
    extraEnv: ({ gatewayUrl, apiKey }) => gatewayUrl ? { KIMI_BASE_URL: `${gatewayUrl}/v1`, KIMI_API_KEY: apiKey } : {},
  },
  {
    id: 'grok',
    label: 'Grok CLI',
    binaryNames: ['grok'],
    envVars: ['GROK_CLI_PATH', 'GROK_BIN'],
    installHint: 'npm install -g @xai-official/grok',
    readOnly: 'os_sandbox',
    fork: true,
    buildArgs: ({ model, sandbox, runnerSessionId, supports, fork, prompt }) => ['-p', prompt,
      ...(model ? ['--model', model] : []), ...(sandbox === 'read-only' ? ['--sandbox', 'read-only'] : []),
      ...(supports(/--output-format\b/) ? ['--output-format', 'streaming-json'] : []),
      ...(fork ? ['--resume', fork.id, '--fork-session'] : runnerSessionId ? ['--resume', runnerSessionId] : [])],
    extraEnv: ({ gatewayUrl, apiKey }) => gatewayUrl ? { GROK_BASE_URL: `${gatewayUrl}/v1`, XAI_API_KEY: apiKey } : {},
  },
  {
    id: 'kilo',
    label: 'Kilo Code',
    binaryNames: ['kilocode', 'kilo'],
    envVars: ['KILO_CLI_PATH', 'KILOCODE_BIN'],
    installHint: 'npm install -g @kilocode/cli',
    readOnly: 'plan_mode',
    buildArgs: ({ model, sandbox, runnerSessionId, supportsSub }) => {
      if (supportsSub('run', /--format\b/)) {
        return [
          'run', '--format', 'json',
          ...(supportsSub('run', /--pure\b/) ? ['--pure'] : []),
          ...(sandbox === 'read-only' ? ['--agent', 'plan'] : (supportsSub('run', /--auto\b/) ? ['--auto'] : [])),
          ...(model ? ['--model', `magpie/${model}`] : []),
          ...(runnerSessionId ? ['--session', runnerSessionId] : []),
        ];
      }
      return [
        ...(sandbox === 'read-only' ? ['--mode', 'ask'] : ['--auto']), '--json',
        ...(model ? ['--model', model] : []), ...(runnerSessionId ? ['--session', runnerSessionId] : []),
      ];
    },
    extraEnv: ({ gatewayUrl, apiKey, model }) => {
      if (!gatewayUrl) return {};
      const modelId = model || 'gpt-5';
      const ocConfig = JSON.stringify({
        provider: {
          magpie: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Magpie',
            options: { baseURL: `${gatewayUrl}/v1`, apiKey },
            models: { [modelId]: { name: modelId } },
          },
        },
        model: `magpie/${modelId}`,
      });
      return {
        KILOCODE_BASE_URL: `${gatewayUrl}/v1`,
        KILOCODE_API_KEY: apiKey,
        KILO_CONFIG_CONTENT: ocConfig,
        OPENCODE_CONFIG_CONTENT: ocConfig,
      };
    },
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    validateCandidate: isUsableCopilotExecutable,
    binaryNames: ['copilot'],
    envVars: ['COPILOT_CLI_PATH', 'COPILOT_BIN'],
    installHint: 'npm install -g @github/copilot',
    readOnly: 'permission_deny',
    effort: (level, supports) => supports(/--reasoning-effort\b/) ? [`--reasoning-effort=${level}`] : [],
    buildArgs: ({ model, sandbox, runnerSessionId, supports, prompt }) => [
      ...(supports(/--prompt\b/) ? ['-p', prompt] : []),
      ...(supports(/--trust-folder\b/) ? ['--trust-folder'] : []),
      ...(supports(/--no-auto-update\b/) ? ['--no-auto-update'] : []),
      ...(model ? ['--model', model] : []),
      ...(sandbox === 'read-only'
        ? ['--deny-tool=write', '--deny-tool=shell']
        : (supports(/--allow-all\b/) ? ['--allow-all'] : [])),
      ...(supports(/--output-format\b/) ? ['--output-format=json'] : []),
      ...(runnerSessionId ? [`--resume=${runnerSessionId}`] : []),
    ],
    extraEnv: ({ gatewayUrl, apiKey, model }) => gatewayUrl
      ? {
        GITHUB_COPILOT_BASE_URL: `${gatewayUrl}/v1`,
        COPILOT_API_KEY: apiKey,
        COPILOT_PROVIDER_BASE_URL: `${gatewayUrl}/v1`,
        COPILOT_PROVIDER_TYPE: 'openai',
        COPILOT_PROVIDER_API_KEY: apiKey,
        COPILOT_PROVIDER_WIRE_API: 'completions',
        ...(model ? { COPILOT_MODEL: model } : {}),
      }
      : {},
  },
  {
    id: 'qoder',
    label: 'Qoder CLI',
    binaryNames: ['qodercli', 'qoder'],
    envVars: ['QODER_CLI_PATH', 'QODER_BIN'],
    installHint: 'npm install -g @qoder-ai/qodercli',
    readOnly: 'tool_allowlist',
    effort: (level, supports) => supports(/--reasoning-effort\b/) ? ['--reasoning-effort', level] : [],
    buildArgs: ({ model, sandbox, runnerSessionId, supports }) => ['-p', '--output-format', 'stream-json',
      ...(model ? ['--model', model] : []),
      ...(sandbox === 'read-only'
        ? ['--permission-mode', 'default', '--allowed-tools', 'read,grep,find,ls']
        : sandbox === 'danger-full-access' && supports(/bypass_permissions\b/)
          ? ['--permission-mode', 'bypass_permissions']
          : supports(/accept_edits\b/)
            ? ['--permission-mode', 'accept_edits']
            : []),
      ...(runnerSessionId ? ['--resume', runnerSessionId] : [])],
    extraEnv: ({ gatewayUrl, apiKey }) => gatewayUrl ? { QODER_BASE_URL: `${gatewayUrl}/v1`, QODER_API_KEY: apiKey } : {},
  },
];

function recordTokenUsage(raw, journal, id) {
  if (!raw || typeof raw !== 'object') return;
  // Pi exposes uncached input separately from cacheRead/cacheWrite.
  if (raw.cacheRead != null || raw.cacheWrite != null) {
    raw = { ...raw, cache: { read: raw.cacheRead, write: raw.cacheWrite } };
  } else if (raw.cacheReadTokens != null || raw.cacheWriteTokens != null || raw.reasoningTokens != null) {
    // Copilot includes both cache counters in inputTokens.
    raw = { ...raw, cached_input_tokens: raw.cacheReadTokens, cache_write_tokens: raw.cacheWriteTokens,
      reasoning_tokens: raw.reasoningTokens };
  }
  journal.recordUsage(raw, id);
}

function recordPiMessage(message, index, finished, journal, state) {
  const id = `pi-msg-${index}`;
  const previous = state.piMessages[index] || {};
  const text = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
    : '';
  if (text && (text !== previous.text || (finished && !previous.finished))) {
    if (!finished && text.startsWith(previous.text || '')) {
      journal.appendDelta(id, text.slice(previous.text?.length || 0));
    } else {
      journal.completeMessage(id, text);
    }
  }
  const usage = JSON.stringify(message.usage) ?? previous.usage;
  if (usage !== previous.usage) recordTokenUsage(message.usage, journal, id);
  const thought = Array.isArray(message.content)
    ? message.content.filter((b) => b?.type === 'thinking').map((b) => b.thinking).join('\n') : '';
  if (thought && thought !== previous.thought) journal.recordReasoning(id + '-thinking', thought);
  state.piMessages[index] = { text: text || previous.text, usage, thought, finished: finished || previous.finished };
  if (finished && (message.stopReason === 'error' || message.stopReason === 'aborted')) {
    state.resultError = message.errorMessage || `Pi request ${message.stopReason}.`;
  }
}

function ingestPiEvent(ev, journal, state) {
  const { type, message } = ev;
  if (type === 'agent_end') {
    const messages = Array.isArray(ev.messages) ? ev.messages : [message];
    messages.filter((entry) => entry?.role === 'assistant').forEach((entry, index) => {
      recordPiMessage(entry, index, true, journal, state);
    });
    return true;
  }
  if (type !== 'message_update' && type !== 'message_end' && type !== 'turn_end') return false;
  if (message?.role === 'assistant') {
    recordPiMessage(message, state.piTurnIndex, type !== 'message_update', journal, state);
    if (type === 'turn_end') state.piTurnIndex++;
  }
  return true;
}

function recordToolEvent(ev, journal, state) {
  const call = ev.tool_call || {};
  const shell = call.shellToolCall || {};
  const id = ev.toolCallId || ev.tool_call_id || ev.tool_use_id || ev.call_id || ev.id || `tool-${++state.msgSeq}`;
  const name = ev.toolName || ev.tool_name || ev.name || Object.keys(call)[0] || '';
  let input = ev.arguments || ev.args || ev.parameters || ev.input || shell.args || {};
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { input = {}; }
  }
  const command = ev.command || input.command || input.cmd;
  if (command || /shell|bash|command/i.test(name)) state.shellTools.add(id);
  if (state.shellTools.has(id)) {
    const result = ev.output ?? ev.result ?? shell.result?.success;
    const output = extractTextOutput(result?.output ?? result?.content ?? result ?? ev.content ?? '');
    const exitCode = ev.exit_code ?? ev.exitCode ?? result?.exitCode ?? result?.details?.execution?.exitCode
      ?? (ev.is_error || ev.success === false || result?.isError ? 1 : ev.success ? 0 : null);
    journal.recordCommand(id, command, exitCode, output);
  } else if (/edit|write|patch/i.test(name)) {
    const path = input.file_path || input.filePath || input.path;
    if (path) journal.recordFiles(id, [path]);
  }
}

function ingestStructuredLine(envelope, journal, state) {
  if (!envelope || typeof envelope !== 'object') return;
  const ev = envelope.type === 'stream_event' && envelope.event ? envelope.event : envelope;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : ev;
  const message = data.message && typeof data.message === 'object' ? data.message : data;
  const sid = [envelope, ev, data, message].map((obj) => obj.session_id || obj.sessionId || obj.sessionID
    || obj.chat_id || obj.chatId || obj.thread_id || obj.threadId).find((id) => typeof id === 'string' && id.trim())?.trim();
  if (sid && !state.piSessionFile && sid !== state.parentId) {
    state.sessionId = sid;
    journal.setIdentity(sid);
  }
  if (state.id === 'pi' && ingestPiEvent(ev, journal, state)) return;
  const type = ev.type || data.type || '';
  const usage = data.usage ?? message.usage ?? data.stats ?? data.tokens ?? data.part?.tokens ?? data.usageMetadata
    ?? (type === 'assistant.usage' ? data : undefined);
  if (usage || message.role === 'tool') state.started = true;
  recordTokenUsage(usage, journal, data.apiCallId || (message === data ? undefined : message.id));
  if (type === 'error' || type === 'session.error' || (type === 'result' && (ev.is_error || ev.error || ev.status === 'error'))) {
    state.resultError = extractTextOutput(data.error) || extractTextOutput(data.message) || extractTextOutput(data.result) || 'CLI reported error.';
    return;
  }
  if (type === 'result') {
    const result = data.result || data.text;
    if (typeof result === 'string' && result.trim()) state.resultText = result.trim();
    return;
  }
  if (/(?:^|[._])(?:tool(?:[._]|$)|command(?:[._]|$))/.test(type) || type.startsWith('tool_execution')) {
    state.started = true;
    recordToolEvent(data, journal, state);
    return;
  }
  if (message.role === 'tool') {
    recordToolEvent(message, journal, state);
    return;
  }
  if (type === 'user' || message.role === 'user') {
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === 'tool_result') recordToolEvent(block, journal, state);
    }
    return;
  }
  const delta = data.delta;
  const thought = data.thinking || data.reasoning || data.reasoning_content || data.reasoningText || data.thought || delta?.thinking
    || (/reasoning|thinking|thought/.test(type) ? (data.deltaContent || data.content || data.text || delta) : null);
  if (typeof thought === 'string' && thought) {
    state.started = true;
    journal.recordReasoning(`reason-${++state.msgSeq}`, thought);
  }
  if (/reasoning|thinking|thought/.test(type)) return;
  const assistant = ['assistant', 'model'].includes(message.role) || ['assistant', 'assistant.message', 'assistant.message_delta',
    'message', 'text', 'text_delta', 'content_block_delta', 'content_block_start', 'delta'].includes(type)
    || (type === 'say' && data.say === 'text') || (!type && !message.role);
  if (!assistant) return;
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (call?.function) {
      state.started = true;
      recordToolEvent({ ...call.function, id: call.id }, journal, state);
    }
  }
  const streamId = data.messageId || data.message_id || message.id || `${state.id}-stream`;
  const chunk = typeof delta === 'string' ? delta : delta?.text || data.deltaContent;
  if (typeof chunk === 'string' && chunk) {
    state.started = true;
    state.streamId = streamId;
    journal.appendDelta(streamId, chunk);
    return;
  }
  const content = message.content ?? data.content_block ?? data.text ?? data.part?.text ?? (type === 'message' ? data.message : undefined);
  const blocks = Array.isArray(content) ? content : [content];
  const text = [];
  for (const block of blocks) {
    if (typeof block === 'string') text.push(block);
    else if (block?.type === 'text') text.push(block.text);
    else if (['thinking', 'reasoning', 'think'].includes(block?.type)) journal.recordReasoning(`reason-${++state.msgSeq}`, block.thinking || block.think || block.text);
    else if (block?.type === 'tool_use' || block?.type === 'tool_call') recordToolEvent(block, journal, state);
  }
  if (blocks.some(Boolean)) state.started = true;
  if (text.length) {
    const id = state.streamId || message.id || data.messageId || data.message_id || `${state.id}-msg-${++state.msgSeq}`;
    journal.completeMessage(id, text.join('\n'));
    state.streamId = null;
  }
}

export function declarativeDegradedCapabilities() {
  return ['board_mcp_unavailable', 'steer_unavailable'];
}

export function createDeclarativeRunner(spec) {
  const capabilities = Object.freeze({
    persistent: false,
    steer: false,
    askGemini: false,
    boardMcp: false,
    cuaMcp: false,
    osSandbox: spec.readOnly === 'os_sandbox',
    resume: true,
    fork: Boolean(spec.fork),
    interrupt: true,
    readOnly: spec.readOnly,
    effort: Boolean(spec.effort),
    reconcile: false,
    structuredOutput: true,
    usage: true,
  });

  return {
    id: spec.id,
    label: spec.label,
    binaryNames: [...spec.binaryNames],
    envVars: [...spec.envVars],
    installHint: spec.installHint,
    capabilities,

    detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
      const configured = String(cfg?.execution?.cli_paths?.[spec.id] || '').trim();
      const detection = {
        envVars: spec.envVars,
        binaryNames: spec.binaryNames,
        env,
        ...opts,
        validateCandidate: spec.validateCandidate,
      };
      const resolvedPath = findExecutable({ ...detection, configuredPath: configured });
      const autoDetectedPath = configured
        ? findExecutable(detection)
        : resolvedPath;
      return {
        id: spec.id,
        label: spec.label,
        available: Boolean(resolvedPath),
        path: resolvedPath,
        configured_path: configured,
        auto_detected_path: autoDetectedPath,
        binary_names: [...spec.binaryNames],
        install_hint: spec.installHint,
        capabilities: { ...capabilities },
      };
    },

    async runTurn(ctx) {
      const {
        cliPath,
        env = process.env,
        runFile,
        runDir,
        sessionId,
        onIdentity,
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

      const journal = createRunJournal({
        runFile,
        sessionId,
        cli: spec.id,
        model,
        sandbox,
        timeoutSec,
        threadId: ctx.nativeFork?.id ? null : runnerSessionId || threadId,
        onIdentity,
      });

      const invocation = resolveExecutableInvocation(cliPath, { env });
      const cleanGateway = String(gatewayUrl || '').replace(/\/+$/, '');
      const supports = (flag) => cliSupportsFlag(cliPath, flag, [], { cwd, env });
      const supportsSub = (sub, flag) => cliSupportsFlag(cliPath, flag, [sub], { cwd, env });
      const structuredOutput = !['grok', 'copilot'].includes(spec.id) || supports(/--output-format\b/);
      const canResume = structuredOutput && (spec.id !== 'kimi' || supports(/--session\b(?!-)/));
      const canFork = structuredOutput && capabilities.fork && supports(/--fork-session\b/);
      const fork = canFork && ctx.nativeFork?.id ? ctx.nativeFork : null;
      const degradedCapabilities = declarativeDegradedCapabilities();
      if (!structuredOutput) degradedCapabilities.push('structured_output_unavailable');
      if (!canResume) degradedCapabilities.push('resume_unavailable');
      if (runnerSessionId && !canResume) degradedCapabilities.push('runner_session_dropped');
      if (ctx.nativeFork?.id && !fork) degradedCapabilities.push('fork_summary_fallback');
      if (journal.record.fork_mode === 'summary_fallback' && !degradedCapabilities.includes('fork_summary_fallback')) {
        degradedCapabilities.push('fork_summary_fallback');
      }
      const level = String(ctx.effort || '').toLowerCase();
      const effortArgs = level && spec.effort ? spec.effort(level, supports) : [];
      const meta = journal.setRuntimeMeta({
        transport: 'cli', appliedEffort: effortArgs.length
          ? (spec.id === 'kimi' ? (effortArgs.includes('--thinking') ? 'on' : 'off') : level) : null,
        appliedReadOnly: sandbox === 'read-only' ? capabilities.readOnly : null,
        degraded_capabilities: degradedCapabilities,
        forkMode: journal.record.fork_mode ?? null,
        runtimeCapabilities: { ...capabilities, fork: canFork, resume: canResume, structuredOutput, usage: structuredOutput,
          effort: Boolean(spec.effort?.('high', supports).length || effortArgs.length) },
      });
      const markForkFallback = () => {
        meta.forkMode = 'summary_fallback';
        if (!degradedCapabilities.includes('fork_summary_fallback')) degradedCapabilities.push('fork_summary_fallback');
        meta.degraded_capabilities = degradedCapabilities;
        journal.setRuntimeMeta(meta);
        return ctx.onForkMode?.(meta.forkMode);
      };
      if (ctx.nativeFork?.id && !fork) await markForkFallback();
      let resumeId = !canResume || ctx.nativeFork?.id ? null : runnerSessionId;
      if (spec.id === 'pi' && !resumeId && (sessionId || sessionsDir)) {
        const dir = resolve(sessionsDir || dirname(runFile), 'pi-sessions');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const key = sessionId ? createHash('sha256').update(sessionId).digest('hex') : randomUUID();
        resumeId = join(dir, key + '.jsonl');
      }
      // Legacy Kimi --print creates the supplied --session ID on the first turn;
      // Kimi Code 2.x (-p/-S) only accepts an existing session ID for resume.
      if (spec.id === 'kimi' && canResume && !resumeId && sessionId && supports(/--print\b/)) resumeId = randomUUID();
      if (['pi', 'kimi'].includes(spec.id) && resumeId) journal.setIdentity(resumeId);
      const turnPrompt = String(fork?.prompt ?? prompt ?? '');
      const args = spec.buildArgs({ model, sandbox, runnerSessionId: resumeId, gatewayUrl: cleanGateway,
        supports, supportsSub, fork, prompt: turnPrompt });
      args.push(...effortArgs);
      const token = String(apiKey || '').trim() || 'gempt-local';
      const childEnv = buildRunnerBaseEnv({
        env,
        gatewayUrl: cleanGateway,
        apiKey: token,
        swarmId,
        swarmAgent,
        sessionsDir,
        configPath,
        extra: spec.extraEnv ? spec.extraEnv({ gatewayUrl: cleanGateway, apiKey: token, model }) : {},
      });

      let temporaryDir;
      let child;
      try {
        if (spec.id === 'pi' && cleanGateway && model) {
          const baseDir = runDir || (temporaryDir = mkdtempSync(join(tmpdir(), 'gempt-pi-')));
          const agentDir = resolve(baseDir, 'pi-agent');
          mkdirSync(agentDir, { recursive: true, mode: 0o700 });
          const gempt = {
            baseUrl: `${cleanGateway}/v1`,
            apiKey: token,
            api: 'openai-completions',
            models: [{ id: model, name: model }],
          };
          writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { gempt } }), { mode: 0o600 });
          childEnv.PI_CODING_AGENT_DIR = agentDir;
        }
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
      const parseState = { id: spec.id, msgSeq: 0, resultText: '', resultError: '', piTurnIndex: 0, piMessages: [],
        shellTools: new Set(), parentId: fork?.id, piSessionFile: spec.id === 'pi' && resumeId };
      const timer = scheduleTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
      }, timeoutSec);

      child.stderr?.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const rlClosed = new Promise((r) => rl.once('close', r));
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed;
        try { parsed = JSON.parse(trimmed); } catch {
          parseState.started = true;
          journal.appendDelta(`${spec.id}-raw`, `${trimmed}\n`);
          return;
        }
        ingestStructuredLine(parsed, journal, parseState);
      });

      child.stdin.on('error', () => {});
      // Pi consumes piped prompts only after EOF. Skip stdin when the prompt is already passed as a -p argument.
      const promptInArgs = spec.id === 'grok' || (args.includes('-p') && args[args.indexOf('-p') + 1] === turnPrompt);
      child.stdin.end(promptInArgs ? '' : turnPrompt);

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
        journal.finish('interrupted', `${spec.label} turn interrupted.`);
        throw new TurnInterrupted(`${spec.label} turn interrupted.`);
      }
      if (timedOut) {
        const msg = `${spec.label} turn timed out after ${timeoutSec}s.`;
        journal.finish('failed', msg);
        throw new Error(msg);
      }
      if (fork && !parseState.started && !parseState.resultText && exitResult.code !== null
        && (!parseState.sessionId || exitResult.code !== 0 || parseState.resultError)) {
        await markForkFallback();
        journal.dispose();
        return this.runTurn({ ...ctx, nativeFork: null, runnerSessionId: null, threadId: null });
      }
      if (fork && !parseState.sessionId) {
        const detail = 'Grok did not return a new forked session ID.';
        journal.finish('failed', detail);
        throw new Error(detail);
      }
      if (fork) {
        meta.forkMode = 'native';
        journal.setRuntimeMeta(meta);
        await ctx.onForkMode?.(meta.forkMode);
      }
      if (exitResult.code !== 0 || parseState.resultError) {
        const detail = parseState.resultError || stderr.trim()
          || `${spec.label} exited with code ${exitResult.code ?? exitResult.signal}`;
        journal.finish('failed', detail);
        throw new Error(detail);
      }

      const finalText = journal.getText() || parseState.resultText;
      if (!finalText) {
        journal.finish('failed', `${spec.label} finished without an assistant message.`);
        throw new Error(`${spec.label} finished without an assistant message.`);
      }
      if (!journal.getText() && parseState.resultText) {
        journal.completeMessage(`${spec.id}-final`, parseState.resultText);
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

    async interrupt(record, { runDir } = /** @type {Record<string, any>} */ ({})) {
      if (runDir) markRunInterruptRequested(runDir);
      terminateProcessTree(record.runner_pid || record.pid);
      return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: spec.id };
    },
  };
}

export const declarativeRunners = DECLARATIVE_SPECS.map(createDeclarativeRunner);
