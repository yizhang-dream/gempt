import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  buildRunnerBaseEnv,
  cliSupportsFlag,
  findExecutable,
  terminateProcessTree,
} from './detect.mjs';
import {
  createBoardMcpConfigFile,
  createRunJournal,
  TurnInterrupted,
  isRunInterruptRequested,
  markRunInterruptRequested,
} from './journal.mjs';
import { StdioDuplex } from './stdio-duplex.mjs';

const liveControls = new Map();

function closeClaudeControl(control) {
  if (!control) return;
  liveControls.delete(control.runId);
  if (control.stdin && !control.stdin.destroyed) control.stdin.end();
  if (control.server?.listening) control.server.close();
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => String(b.text || ''))
    .join('');
}

export const claudeRunner = {
  id: 'claude',
  label: 'Claude Code',
  binaryNames: ['claude'],
  envVars: ['CLAUDE_CLI_PATH', 'CLAUDE_BIN'],
  installHint: 'npm install -g @anthropic-ai/claude-code',
  capabilities: Object.freeze({
    persistent: false,
    steer: false,
    askGemini: false,
    boardMcp: true,
    cuaMcp: false,
    osSandbox: false,
    resume: true,
    fork: true,
    interrupt: true,
    readOnly: 'plan_mode',
    effort: true,
    reconcile: false,
    structuredOutput: true,
    usage: true,
  }),

  detect(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
    const configured = String(cfg?.execution?.cli_paths?.claude || '').trim();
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
      sessionId,
      onIdentity,
      prompt,
      cwd,
      model,
      sandbox = 'workspace-write',
      threadId,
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
      cli: this.id,
      model,
      sandbox,
      timeoutSec,
      threadId: ctx.nativeFork ? null : threadId,
      onIdentity,
    });

    const supports = (flag) => cliSupportsFlag(cliPath, flag, [], { cwd, env });
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const permissionMode = sandbox === 'read-only'
      ? 'plan'
      : (sandbox === 'danger-full-access' && !isRoot && supports(/bypassPermissions\b/))
        ? 'bypassPermissions'
        : 'acceptEdits';
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', permissionMode,
    ];
    if (model) args.push('--model', model);
    const level = String(ctx.effort || '').toLowerCase();
    const partialMessages = supports(/--include-partial-messages\b/);
    if (partialMessages) args.push('--include-partial-messages');
    const permissionPromptsNone = supports(/--permission-prompts\b/);
    if (permissionPromptsNone) args.push('--permission-prompts', 'none');
    const excludeDynamicPrompt = supports(/--exclude-dynamic-system-prompt-sections\b/);
    if (excludeDynamicPrompt) args.push('--exclude-dynamic-system-prompt-sections');
    const forwardSubagentText = supports(/--forward-subagent-text\b/);
    if (forwardSubagentText) args.push('--forward-subagent-text');
    if (supports(/--no-chrome\b/)) args.push('--no-chrome');
    const strictMcp = String(env.GEMPT_CLAUDE_INHERIT_MCP || '0').trim() !== '1' && supports(/--strict-mcp-config\b/);
    const canSetEffort = supports(/--effort\b/);
    const appliedEffort = canSetEffort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(level) ? level : null;
    if (appliedEffort) args.push('--effort', appliedEffort);
    const nativeJsonSchema = Boolean(ctx.outputSchema && typeof ctx.outputSchema === 'object' && supports(/--json-schema\b/));
    if (nativeJsonSchema) args.push('--json-schema', JSON.stringify(ctx.outputSchema));
    const canFork = supports(/--resume\b/) && supports(/--fork-session\b/);
    const duplex = supports(/--input-format\b/) && env.GEMPT_CLAUDE_FORCE_ONESHOT !== '1';
    if (duplex) args.push('--input-format', 'stream-json');
    const fork = canFork && ctx.nativeFork;
    const meta = journal.setRuntimeMeta({
      transport: 'cli', appliedEffort, appliedReadOnly: sandbox === 'read-only' ? 'plan_mode' : null,
      forkMode: journal.record.fork_mode ?? null,
      runtimeCapabilities: {
        ...this.capabilities, persistent: duplex, steer: duplex, effort: canSetEffort, fork: canFork,
        ...(partialMessages ? { partialMessages: true } : {}),
        ...(strictMcp ? { strictMcp: true } : {}),
        ...(permissionPromptsNone ? { permissionPromptsNone: true } : {}),
        ...(excludeDynamicPrompt ? { excludeDynamicSystemPrompt: true } : {}),
        ...(forwardSubagentText ? { forwardSubagentText: true } : {}),
        ...(nativeJsonSchema ? { nativeJsonSchema: true } : {}),
      },
    });
    if (ctx.nativeFork && !fork) {
      meta.forkMode = 'summary_fallback';
      journal.setRuntimeMeta(meta);
      await ctx.onForkMode?.('summary_fallback');
    }
    if (fork) {
      args.push('--resume', fork.id, '--fork-session');
    } else if (!ctx.nativeFork && threadId && !String(threadId).startsWith('claude-')) {
      args.push('--resume', String(threadId));
    } else if (!ctx.nativeFork && ctx.runnerSessionId) {
      args.push('--resume', String(ctx.runnerSessionId));
    }

    const mcpConfigPath = createBoardMcpConfigFile({
      runDir: journal.directory,
      swarmId,
      swarmAgent,
      sessionsDir,
      configPath,
      env,
    });
    if (strictMcp) {
      args.push('--strict-mcp-config', '--mcp-config', mcpConfigPath || '{"mcpServers":{}}');
      if (mcpConfigPath) args.push('--allowedTools', 'mcp__gempt_board__*');
    } else if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath, '--allowedTools', 'mcp__gempt_board__*');
    }

    const childEnv = buildRunnerBaseEnv({
      env,
      gatewayUrl,
      apiKey,
      swarmId,
      swarmAgent,
      sessionsDir,
      configPath,
      extra: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    });

    let control;
    let controlToken;
    let controlUrl;
    if (duplex) {
      controlToken = randomBytes(24).toString('hex');
      control = { runId: journal.record.run_id, server: null, stdin: null };
      control.server = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/steer') {
          res.writeHead(404).end();
          return;
        }
        if (req.headers.authorization !== `Bearer ${controlToken}`) {
          res.writeHead(401).end();
          return;
        }
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          try {
            const { message } = JSON.parse(body || '{}');
            if (typeof message !== 'string' || !message.trim() || !control.stdin || control.stdin.destroyed) {
              res.writeHead(400).end();
              return;
            }
            control.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: message } })}\n`);
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          } catch {
            res.writeHead(400).end();
          }
        });
      });
      await new Promise((resolve, reject) => {
        control.server.once('error', reject);
        control.server.listen(0, '127.0.0.1', resolve);
      });
      controlUrl = `http://127.0.0.1:${control.server.address().port}`;
      liveControls.set(control.runId, control);
    }

    let timedOut = false;
    let stderr = '';
    let resultText = '';
    let resultIsError = false;
    let assistantStarted = false;
    let forkRecorded;
    let msgCounter = 0;
    let transport;
    let timer;
    const toolNames = new Map();
    let activeStreamMessageId = null;
    let activeStreamHadText = false;
    let fallbackMessageSequence = 0;

    const handleEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (typeof ev.session_id === 'string' && ev.session_id.trim()) {
        const id = ev.session_id.trim();
        if (fork && id !== fork.id && journal.record.fork_mode !== 'native') {
          meta.forkMode = 'native';
          journal.setRuntimeMeta(meta);
          forkRecorded = ctx.onForkMode?.('native');
          forkRecorded?.catch(() => {});
        }
        if (id !== fork?.id) journal.setIdentity(id);
      }
      if (ev.type === 'assistant' || ev.type === 'stream_event' || ev.type === 'user') assistantStarted = true;
      if (ev.type === 'stream_event' && ev.event?.type === 'message_start') {
        const startedId = ev.event.message?.id || ev.message?.id;
        activeStreamMessageId = startedId ? String(startedId) : `claude-stream-${++fallbackMessageSequence}`;
        activeStreamHadText = false;
        return;
      }
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_start') {
        const block = ev.event.content_block;
        if (block?.type === 'tool_use') {
          const toolId = String(block.id || `tool-${++msgCounter}`);
          toolNames.set(toolId, String(block.name || ''));
        }
        return;
      }
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
        const delta = ev.event.delta;
        const explicitId = ev.event.message?.id || ev.message?.id;
        if (explicitId) activeStreamMessageId = String(explicitId);
        if (!activeStreamMessageId) activeStreamMessageId = `claude-stream-${++fallbackMessageSequence}`;
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          activeStreamHadText = true;
          journal.appendDelta(activeStreamMessageId, delta.text);
        } else if (delta?.type === 'thinking_delta') {
          journal.recordReasoning(`reason-${activeStreamMessageId}`, delta.thinking || '');
        } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
          // Keep heartbeat fresh during long tool input streaming without polluting assistant text.
          journal.save(false);
        }
        return;
      }
      if (ev.type === 'assistant' && ev.message) {
        const content = Array.isArray(ev.message.content) ? ev.message.content : [];
        const textParts = [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            journal.recordReasoning(`reason-${++msgCounter}`, block.thinking);
          } else if (block.type === 'tool_use') {
            const toolId = String(block.id || `tool-${++msgCounter}`);
            const name = String(block.name || '');
            toolNames.set(toolId, name);
            const input = block.input && typeof block.input === 'object' ? block.input : {};
            if (name === 'Bash' || name === 'bash' || name === 'run_command') {
              journal.recordCommand(toolId, String(input.command || input.cmd || ''), null, '');
            } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)) {
              const target = input.file_path || input.path || input.notebook_path;
              if (target) journal.recordFiles(toolId, [target]);
            }
          }
        }
        const joined = textParts.join('\n').trim();
        if (joined) {
          const messageId = activeStreamHadText && activeStreamMessageId
            ? activeStreamMessageId
            : String(ev.message.id || `claude-msg-${++msgCounter}`);
          journal.completeMessage(messageId, joined);
        }
        activeStreamMessageId = null;
        activeStreamHadText = false;
        if (ev.message.usage) journal.recordUsage(ev.message.usage, ev.message.id);
        return;
      }
      if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block?.type === 'tool_result' && block.tool_use_id) {
            const name = toolNames.get(block.tool_use_id);
            if (name === 'Bash' || name === 'bash' || name === 'run_command') {
              const outText = extractTextBlocks(block.content);
              journal.recordCommand(block.tool_use_id, undefined, block.is_error ? 1 : 0, outText);
            }
          }
        }
        return;
      }
      if (ev.type === 'result') {
        if (ev.usage) journal.recordUsage(ev.usage);
        if (ev.structured_output !== undefined && ev.structured_output !== null) {
          resultText = typeof ev.structured_output === 'string'
            ? ev.structured_output.trim()
            : JSON.stringify(ev.structured_output);
        } else if (typeof ev.result === 'string' && ev.result.trim()) {
          resultText = ev.result.trim();
        }
        if (ev.is_error) resultIsError = true;
        if (duplex && control.stdin && !control.stdin.destroyed) control.stdin.end();
      }
    };

    transport = new StdioDuplex({
      cliPath,
      args,
      cwd,
      env: childEnv,
      npmEntryRelative: 'node_modules/@anthropic-ai/claude-code/cli.js',
      onMessage: handleEvent,
      onMalformedLine: (line) => journal.appendDelta('claude-raw', `${line}\n`),
      onStderr: (chunk) => { stderr += chunk; },
    });
    journal.setRunnerPid(transport.child.pid);
    if (control) {
      control.stdin = transport.stdin;
      journal.setIdentity(journal.getThreadId(), undefined, { control_url: controlUrl, control_token: controlToken });
    }
    timer = transport.armTimeout('turn', () => {
      timedOut = true;
      transport.terminate();
    }, timeoutSec);

    if (duplex) {
      transport.write({ type: 'user', message: { role: 'user', content: String(fork?.prompt ?? prompt) } });
    } else {
      transport.end(String(fork?.prompt ?? prompt));
    }

    const exitResult = await transport.waitForExit().finally(async () => {
      timer?.();
      closeClaudeControl(control);
      await transport.close({ graceMs: 0 });
    });
    await forkRecorded;

    const guardErr = journal.getGuardError?.();
    if (guardErr) {
      if (stderr.trim()) journal.recordStderr(stderr);
      journal.finish('interrupted', guardErr.message);
      throw guardErr;
    }
    if (isRunInterruptRequested(journal.directory)) {
      if (stderr.trim()) journal.recordStderr(stderr);
      journal.finish('interrupted', 'Claude turn interrupted.');
      throw new TurnInterrupted('Claude turn interrupted.');
    }
    if (timedOut) {
      const msg = `Claude turn timed out after ${timeoutSec}s.`;
      journal.finish('failed', msg);
      throw new Error(msg);
    }
    if (exitResult.code !== 0 || resultIsError) {
      const detail = resultText || stderr.trim() || `Claude exited with code ${exitResult.code ?? exitResult.signal}`;
      if (fork && !assistantStarted && exitResult.code !== null) {
        journal.setRuntimeMeta({ forkMode: 'summary_fallback' });
        await ctx.onForkMode?.('summary_fallback');
        journal.dispose();
        return this.runTurn({ ...ctx, nativeFork: null, threadId: null, runnerSessionId: null });
      }
      journal.finish('failed', detail);
      throw new Error(detail);
    }

    if (fork && !journal.getRunnerSessionId()) {
      const msg = 'Claude did not return a new forked session ID.';
      journal.finish('failed', msg);
      throw new Error(msg);
    }
    const finalText = (nativeJsonSchema && resultText) ? resultText : (journal.getText() || resultText);
    if (!finalText) {
      journal.finish('failed', 'Claude finished without an assistant message.');
      throw new Error('Claude finished without an assistant message.');
    }
    if ((!journal.getText() || nativeJsonSchema) && resultText) {
      journal.completeMessage('claude-final', resultText);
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

  async steer(record, message) {
    const meta = record?.runner_meta || {};
    if (!meta.control_url || !meta.control_token) {
      throw Object.assign(new Error(`Claude run ${record?.run_id} has no live duplex control channel.`), { status: 409 });
    }
    const response = await fetch(`${meta.control_url}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${meta.control_token}` },
      body: JSON.stringify({ message: String(message) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`Claude steer failed (${response.status}).`), { status: response.status === 401 ? 409 : 503 });
    }
    await response.body?.cancel();
    return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
  },

  async interrupt(record, { runDir } = /** @type {Record<string, any>} */ ({})) {
    closeClaudeControl(liveControls.get(record?.run_id));
    if (runDir) markRunInterruptRequested(runDir);
    terminateProcessTree(record.runner_pid || record.pid);
    return { ok: true, run_id: record.run_id, session_id: record.session_id, cli: this.id };
  },
};
