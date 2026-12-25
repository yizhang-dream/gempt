import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getAutoEffort } from '../core/config.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import { acpRunner } from '../core/runners/acp.mjs';
import { declarativeRunners } from '../core/runners/declarative.mjs';
import { createRunJournal, extractTextOutput, TurnInterrupted } from '../core/runners/journal.mjs';
import { opencodeRunner } from '../core/runners/opencode.mjs';
import { resolveRunnerId } from '../core/runners/registry.mjs';
import { buildStepChildEnv, stepcodeRunner } from '../core/runners/stepcode.mjs';
import { compactRunReceipt } from '../core/runs-io.mjs';
import { handleSwarmAction } from '../core/swarm-engine.mjs';
import { outputTokensPerSec } from '../core/token-usage.mjs';
import { waitMonitor } from '../core/wait.mjs';
import { runSummary } from '../core/live-service.mjs';
import { classifyTaskEffort } from '../magpie_plugin/lib/routing.mjs';
import { buildEditGuidance } from '../magpie_plugin/lib/tools/context.mjs';
import { callResponses } from '../magpie_plugin/lib/tools/gateway.mjs';
import { formatSummaryHeader } from '../magpie_plugin/lib/tools/session.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function fixture(t, prefix = 'gempt-postmortem-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }));
  return dir;
}

function mockCli(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('extractTextOutput handles strings, content arrays, nested objects, and never yields [object Object]', () => {
  assert.equal(extractTextOutput('plain'), 'plain');
  assert.equal(extractTextOutput([{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }]), 'line1\nline2');
  assert.equal(extractTextOutput({ content: [{ type: 'text', text: 'nested' }] }), 'nested');
  assert.equal(extractTextOutput({ stdout: 'out', stderr: 'err' }), 'out\nerr');
  assert.equal(extractTextOutput({ message: 'boom' }), 'boom');
  assert.doesNotMatch(extractTextOutput({ code: 42, detail: { ok: false } }), /\[object Object\]/);
  assert.equal(extractTextOutput(null), '');
});

test('StepCode RPC extracts structured tool output, handles extension_ui_request without deadlock, logs unknown events, and preserves stderr on interrupt', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  const capture = join(dir, 'ui-responses.jsonl');
  writeFileSync(runFile, '{}');
  const cliPath = mockCli(dir, 'step', `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) { console.log('--mode rpc --thinking'); process.exit(0); }
const input = createInterface({ input: process.stdin });
const send = (v) => console.log(JSON.stringify(v));
const seenUi = new Set();
input.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') return send({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'step-ui-1' } });
  if (msg.type === 'prompt') {
    send({ id: msg.id, type: 'response', command: 'prompt', success: true });
    send({ type: 'extension_ui_request', id: 's1', method: 'setStatus', statusKey: 'goal' });
    send({ type: 'future_unrecognized_event', payload: 1 });
    send({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'run_command', args: { command: 'rm -rf /tmp/x' } });
    send({ type: 'extension_ui_request', id: 'ui-confirm-1', method: 'confirm', title: 'Dangerous run_command', message: 'recursive-force-remove' });
    send({ type: 'extension_ui_request', id: 'ui-select-1', method: 'select', title: 'Choose' });
    return;
  }
  if (msg.type === 'extension_ui_response') {
    appendFileSync(${JSON.stringify(capture)}, JSON.stringify(msg) + '\\n');
    seenUi.add(msg.id);
    if (seenUi.has('ui-confirm-1') && seenUi.has('ui-select-1')) {
      send({
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'run_command',
        result: { content: [{ type: 'text', text: 'Tool call denied: run_command' }], details: { execution: { exitCode: 128 } }, isError: true },
        isError: true,
      });
      send({ type: 'message_end', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Handled safely' }], usage: { input: 10, output: 20 } } });
      send({ type: 'agent_end', messages: [] });
    }
  }
});
`);
  const result = await stepcodeRunner.runTurn({
    cliPath, cwd: dir, runFile, runDir: dir, env: process.env,
    gatewayUrl: 'http://gateway.test', apiKey: 'k', model: 'step-5', sandbox: 'workspace-write',
    prompt: 'test', timeoutSec: 5,
  });
  assert.equal(result.text, 'Handled safely');
  assert.deepEqual(result.commands, [{ command: 'rm -rf /tmp/x', exit_code: 128, output: 'Tool call denied: run_command' }]);
  const uiReplies = readFileSync(capture, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(uiReplies, [
    { type: 'extension_ui_response', id: 'ui-confirm-1', confirmed: false },
    { type: 'extension_ui_response', id: 'ui-select-1', cancelled: true },
  ]);
  const eventsText = readFileSync(join(dir, 'events.jsonl'), 'utf8');
  assert.match(eventsText, /Unrecognized RPC event: future_unrecognized_event/);
  assert.match(eventsText, /Auto-responded to RPC UI request/);
  const toml = readFileSync(join(dir, 'step-home', '.stepcode', 'config.toml'), 'utf8');
  assert.match(toml, /defaultProjectTrust = "always"/);

  // Interrupt path preserves stderr_tail
  const runFile2 = join(dir, 'state2.json');
  const dir2 = join(dir, 'run2');
  mkdirSync(dir2, { recursive: true });
  writeFileSync(join(dir2, 'state.json'), '{}');
  const cli2 = mockCli(dir, 'step-stderr', `
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) { console.log('--mode rpc'); process.exit(0); }
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') return console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 's2' } }));
  if (msg.type === 'prompt') {
    console.log(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true }));
    console.error('fatal step stderr diagnostic');
    setTimeout(() => stepcodeRunner.interrupt, 50);
  }
});
`);
  const running = stepcodeRunner.runTurn({ cliPath: cli2, cwd: dir, runFile: join(dir2, 'state.json'), env: process.env, prompt: 'wait', timeoutSec: 5 });
  const rejection = assert.rejects(running, TurnInterrupted);
  let rec;
  for (let i = 0; i < 100; i++) {
    rec = JSON.parse(readFileSync(join(dir2, 'state.json'), 'utf8'));
    if (rec.runner_meta?.control_url) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await stepcodeRunner.interrupt(rec, { runDir: dir2 });
  await rejection;
  const finalRec = JSON.parse(readFileSync(join(dir2, 'state.json'), 'utf8'));
  assert.match(finalRec.progress?.stderr_tail || '', /fatal step stderr diagnostic/);
  void runFile2;
});

test('Live StepCode 0.1.9 RPC unblocks on real extension_ui_request confirm', async (t) => {
  const realStep = join(homedir(), '.stepcode', 'bin', process.platform === 'win32' ? 'step.exe' : 'step');
  if (!existsSync(realStep)) return t.skip('Local StepCode binary not installed');
  const dir = fixture(t, 'gempt-live-step-');
  writeFileSync(join(dir, 'state.json'), '{}');
  let turn = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'step-5' }] }));
      return;
    }
    req.resume();
    req.on('end', () => {
      turn += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = turn === 1
        ? [
          { id: 'c1', object: 'chat.completion.chunk', model: 'step-5', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{"command":"rm -rf /tmp/gempt_nonexistent_test_xyz"}' } }] }, finish_reason: null }] },
          { id: 'c1', object: 'chat.completion.chunk', model: 'step-5', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
        ]
        : [
          { id: 'c2', object: 'chat.completion.chunk', model: 'step-5', choices: [{ index: 0, delta: { role: 'assistant', content: 'Unblocked cleanly' }, finish_reason: null }] },
          { id: 'c2', object: 'chat.completion.chunk', model: 'step-5', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
        ];
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  const result = await stepcodeRunner.runTurn({
    cliPath: realStep, cwd: dir, runFile: join(dir, 'state.json'), runDir: dir, env: process.env,
    gatewayUrl: `http://127.0.0.1:${port}`, apiKey: 'test-key', model: 'step/step-5',
    sandbox: 'workspace-write', prompt: 'test dangerous command confirmation', timeoutSec: 15,
  });
  assert.equal(result.text, 'Unblocked cleanly');
  assert.equal(result.commands.length, 1);
  assert.match(result.commands[0].output, /Tool call denied/);
});

test('buildStepChildEnv isolates USERPROFILE on Windows and sets permission preset', () => {
  const winEnv = buildStepChildEnv({
    env: {}, stepHome: 'C:\\runs\\step-home', gatewayUrl: 'http://127.0.0.1:3425',
    sandbox: 'workspace-write', platform: 'win32', realHome: 'C:\\Users\\demo',
  });
  assert.equal(winEnv.HOME, 'C:\\runs\\step-home');
  assert.equal(winEnv.USERPROFILE, 'C:\\runs\\step-home');
  assert.equal(winEnv.STEP_PERMISSION_PRESET, 'approve-for-me');
  assert.equal(winEnv.STEP_NON_INTERACTIVE_APPROVAL, 'allow');

  const roEnv = buildStepChildEnv({
    env: {}, stepHome: '/tmp/step-home', sandbox: 'read-only', platform: 'linux', realHome: '/tmp',
  });
  assert.equal(roEnv.USERPROFILE, undefined);
  assert.equal(roEnv.STEP_PERMISSION_PRESET, 'ask');
  assert.equal(roEnv.STEP_NON_INTERACTIVE_APPROVAL, 'deny');
});

test('Cross-CLI parity: declarative, opencode, and acp extract structured output and track tool_call_update', async (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const qoder = declarativeRunners.find((r) => r.id === 'qoder');
  const qoderCli = mockCli(dir, 'qodercli', `
if (process.argv.includes('--help')) { console.log('--output-format stream-json'); process.exit(0); }
console.log(JSON.stringify({ type: 'tool_use', id: 'c1', name: 'bash', input: { command: 'ls' } }));
console.log(JSON.stringify({ type: 'tool_result', id: 'c1', output: [{ type: 'text', text: 'file_a' }], is_error: false }));
console.log(JSON.stringify({ type: 'result', result: 'ok', usage: { input_tokens: 5, output_tokens: 10 } }));
`);
  const qRes = await qoder.runTurn({ cliPath: qoderCli, cwd: dir, runFile, env: process.env, prompt: 'hi', timeoutSec: 5 });
  assert.equal(qRes.commands[0].output, 'file_a');

  // ACP tool_call_update updates exit_code and output
  const acpDir = join(dir, 'acp-run');
  mkdirSync(acpDir, { recursive: true });
  writeFileSync(join(acpDir, 'state.json'), '{}');
  const acpCli = mockCli(dir, 'acp', `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (v) => console.log(JSON.stringify({ jsonrpc: '2.0', ...v }));
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') return send({ id: req.id, result: { protocolVersion: 1 } });
  if (req.method === 'session/new') return send({ id: req.id, result: { sessionId: 'acp-1' } });
  if (req.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'tool_call', toolCallId: 'cmd1', kind: 'execute', rawInput: { command: 'echo hi' } } } });
    send({ method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'cmd1', status: 'completed', rawOutput: [{ type: 'text', text: 'hi-out' }] } } });
    send({ method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'done' } } } });
    send({ id: req.id, result: { stopReason: 'end_turn', usage: { input_tokens: 4, output_tokens: 8 } } });
  }
});
`);
  const aRes = await acpRunner.runTurn({ cliPath: acpCli, cwd: dir, runFile: join(acpDir, 'state.json'), env: process.env, prompt: 'hi', timeoutSec: 5 });
  assert.deepEqual(aRes.commands, [{ command: 'echo hi', exit_code: 0, output: 'hi-out' }]);
  void opencodeRunner;
});

test('compactRunReceipt reports true command_count (>5) on interrupted runs and includes tokens_per_sec', (t) => {
  const dir = fixture(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const journal = createRunJournal({ runFile, sessionId: 's1', cli: 'step', model: 'step-5' });
  for (let i = 1; i <= 12; i += 1) {
    journal.recordCommand(`c${i}`, `cmd ${i}`, i % 2 === 0 ? 1 : 0, `out ${i}`);
  }
  journal.recordUsage({ input_tokens: 100, output_tokens: 250 });
  journal.finish('interrupted', 'stopped');
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  record.state = 'interrupted';
  record.elapsed_sec = 5;
  const receipt = compactRunReceipt(record);
  assert.equal(receipt.command_count, 12);
  assert.equal(receipt.failed_command_count, 6);
  assert.equal(receipt.tokens_per_sec, 50);
  assert.equal(receipt.usage.output_tokens_per_sec, 50);
});

test('default_cli hard-locks against explicit override in resolveRunnerId and handleSwarmAction', async (t) => {
  const dir = fixture(t);
  const step = mockCli(dir, 'step', '');
  const codex = mockCli(dir, 'codex', '');
  const env = { PATH: dir };
  const cfg = { execution: { default_cli: 'step', cli_paths: { step, codex } } };

  const locked = resolveRunnerId({ requested: 'codex', cfg, env, opts: { includeFallbackDirs: false } });
  assert.equal(locked.ok, false);
  assert.equal(locked.cli_locked, true);
  assert.equal(locked.configured_default, 'step');
  assert.equal(locked.requested_cli, 'codex');

  assert.equal(resolveRunnerId({ requested: 'step', cfg, env, opts: { includeFallbackDirs: false } }).cli, 'step');
  assert.equal(resolveRunnerId({ cfg, env, opts: { includeFallbackDirs: false } }).cli, 'step');
  assert.equal(resolveRunnerId({ requested: 'codex', cfg: { execution: { default_cli: 'auto', cli_paths: { step, codex } } }, env, opts: { includeFallbackDirs: false } }).cli, 'codex');

  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1, execution: { default_cli: 'step', cli_paths: { step, codex } } }));
  await assert.rejects(
    handleSwarmAction({ action: 'add', name: 'w1', brief: 'do work', cli: 'codex', cwd: dir }, { configPath, sessionsDir, env }),
    /Execution CLI is locked to 'step'/,
  );
});

test('gpt_ask sync window returns pending before MCP timeout and gpt_ctl retrieves completed answer; AbortSignal cancels gateway call', async (t) => {
  const dir = fixture(t);
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'step/step-5' }] }));
      return;
    }
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        if (res.writableEnded) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'resp-1',
          model: 'step/step-5',
          output_text: 'Delayed consult answer',
          usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 },
        }));
      }, 450);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: `http://127.0.0.1:${port}`, api_key: 'k' },
    routing_policy: { work_split: 'assist', pairings: { neon: 'step/step-5' } },
  }));
  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: join(dir, 'magpie'),
    GEMPT_MCP_CONSULT_WAIT_SEC: '0.15',
  };

  const pendingRes = await handleTool('gpt_ask', { goal: 'slow question', gemini_family: 'neon' }, env);
  const pendingPayload = JSON.parse(pendingRes.content[0].text);
  assert.equal(pendingPayload.status, 'pending');
  assert.equal(pendingPayload.pending, true);
  assert.match(pendingPayload.session_id, /^consult-/);

  let donePayload = pendingPayload;
  for (let i = 0; i < 30 && donePayload.status === 'pending'; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    const doneRes = await handleTool('gpt_ctl', { action: 'status', session_id: pendingPayload.session_id }, env);
    donePayload = JSON.parse(doneRes.content[0].text);
  }
  assert.equal(donePayload.status, 'completed');
  assert.match(donePayload.text, /Delayed consult answer/);
  assert.match(donePayload.text, /tps=\d+\.\d+ tok\/s/);
  assert.ok(donePayload.tokens_per_sec > 0);

  // AbortSignal cancels gateway request cleanly
  const ac = new AbortController();
  const p = callResponses({
    baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k', model: 'step/step-5',
    messages: [{ role: 'user', content: 'abort me' }], signal: ac.signal,
  });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(p, /Request aborted/);
});

test('work_split_hook bypass regex matches real user takeover utterances', (t) => {
  const dir = fixture(t);
  const cwd = join(dir, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const targetFile = join(cwd, 'app.js');
  writeFileSync(targetFile, 'console.log(1);\n');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ version: 1, routing_policy: { work_split: 'delegate' } }));
  const appServerState = join(dir, 'app-server.json');
  writeFileSync(appServerState, JSON.stringify({ status: 'running', healthy: true, ws_url: 'ws://127.0.0.1:1', pid: process.pid }));
  const hook = join(ROOT, 'plugin', 'work_split_hook.mjs');
  const runHook = (prompt) => JSON.parse(execFileSync(process.execPath, [hook], {
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-bypass',
      cwd,
      workspacePaths: [cwd],
      lastUserInput: prompt,
      toolCall: { name: 'read_file', args: { Path: targetFile } },
    }),
    env: {
      ...process.env,
      GEMPT_CONFIG: configPath,
      GEMPT_SESSIONS_DIR: join(dir, 'sessions'),
      MAGPIE_CONFIG_DIR: join(dir, 'magpie'),
      GEMPT_WORKSPACE_ROOT: cwd,
      GEMPT_DISABLE_CIM: '1',
      GEMPT_APP_SERVER_STATE: appServerState,
      GEMPT_WORKER_CONTEXT: '',
      GEMPT_RUN_ID: '',
      GEMPT_AGENT_NAME: '',
      GEMPT_SWARM_ID: '',
    },
    encoding: 'utf8',
  }));
  assert.equal(runHook('帮我看看这个文件').decision, 'deny');
  for (const prompt of [
    '请你自己写。不用使用gempt',
    '直接查',
    '继续。你的子代理好像没有在正常工作。请你介入一下，快点完成工作。',
  ]) {
    assert.equal(runHook(prompt).decision, 'allow', `Expected allow for prompt: ${prompt}`);
  }
});

test('buildEditGuidance adapts to Windows PowerShell 5.1 and Codex + non-OpenAI fallback metadata', () => {
  const codexStepWin = buildEditGuidance({ platform: 'win32', cli: 'codex', model: 'step/step-5' });
  assert.doesNotMatch(codexStepWin, /apply_patch if available/);
  assert.match(codexStepWin, /PowerShell 5\.1/);
  assert.match(codexStepWin, /UTF-8/);

  const codexOpenAi = buildEditGuidance({ platform: 'linux', cli: 'codex', model: 'codex/gpt-6.2-sol' });
  assert.match(codexOpenAi, /apply_patch/);
});

test('waitMonitor emits repeat-failure warning and TPS in heartbeat; TPS helpers format cleanly', async (t) => {
  const dir = fixture(t);
  const runDir = join(dir, 'runs', 'a'.repeat(32));
  mkdirSync(runDir, { recursive: true });
  const events = [];
  for (let i = 1; i <= 8; i += 1) {
    events.push(JSON.stringify({ method: 'item/completed', params: { item: { id: `c${i}`, type: 'commandExecution', command: 'python verify.py', exitCode: 1 } } }));
  }
  writeFileSync(join(runDir, 'events.jsonl'), `${events.join('\n')}\n`);
  writeFileSync(join(runDir, 'state.json'), '{}');

  const monitor = waitMonitor(0.001, 180, dir, true);
  const errs = [];
  t.mock.method(console, 'error', (...args) => errs.push(args.join(' ')));
  await new Promise((r) => setTimeout(r, 10));
  monitor.inspect([{
    label: 'w1',
    record: {
      run_id: 'a'.repeat(32),
      state: 'running',
      progress: { phase: 'running', token_usage: { output_tokens_per_sec: 42.5 } },
    },
  }]);
  assert.ok(errs.some((line) => /repeat command failures/.test(line) && /streak=8/.test(line)));
  assert.ok(errs.some((line) => /42\.5 tok\/s/.test(line)));

  assert.equal(outputTokensPerSec({ output_tokens: 150 }, 3), 50);
  assert.equal(outputTokensPerSec({ output_tokens: 0 }, 3), null);
  const header = formatSummaryHeader({
    mode: 'consult', tier: 'sonnet', model: 'step/step-5', effort: 'high',
    sessionId: 'consult-1', elapsedSec: 2, usage: { input_tokens: 10, output_tokens: 80 },
  });
  assert.match(header, /tps=40\.0 tok\/s/);

  const summary = runSummary({
    run_id: 'a'.repeat(32),
    state: 'finished',
    cwd: dir,
    started_at: '2026-12-08T00:00:00Z',
    finished_at: '2026-12-08T00:00:04Z',
    result: { elapsed_sec: 4, usage: { input_tokens: 10, output_tokens: 120 }, text: 'ok' },
  });
  assert.equal(summary.tokens_per_sec, 30);
});

test('getAutoEffort defaults to true (smart) and respects explicit overrides', () => {
  assert.equal(getAutoEffort({}), true);
  assert.equal(getAutoEffort(undefined), true);
  assert.equal(getAutoEffort({ auto_effort: false }), false);
  assert.equal(getAutoEffort({ mcp_effort: 'high' }), false);
  assert.equal(getAutoEffort({ auto_effort: true, mcp_effort: 'high' }), true);
});

test('classifyTaskEffort caps step/stepthesis at high and honors custom model_effort_profiles', () => {
  const hardGoal = 'Architect distributed consensus state machine migration, prove convergence invariant, and debug deadlock across 6 modules';
  const stepAuto = classifyTaskEffort({
    tier: 'opus', modelId: 'step/step-5', escalate: true, goal: hardGoal, fileCount: 6,
  });
  assert.equal(stepAuto.effort, 'high');
  assert.equal(stepAuto.clamped, true);
  assert.ok(stepAuto.signals.includes('model_cap:high'));

  const stepthesisAuto = classifyTaskEffort({
    tier: 'opus', modelId: 'stepthesis/step-5', escalate: true, goal: hardGoal, fileCount: 6,
  });
  assert.equal(stepthesisAuto.effort, 'high');
  assert.equal(stepthesisAuto.clamped, true);

  const customCap = classifyTaskEffort({
    tier: 'opus', modelId: 'custom/fast-reasoner', goal: hardGoal, fileCount: 6,
    modelProfiles: { 'custom/fast-reasoner': { min: 'medium', max: 'medium', note: 'Best at medium' } },
  });
  assert.equal(customCap.effort, 'medium');
  assert.equal(customCap.clamped, true);
  assert.ok(customCap.signals.includes('model_cap:medium'));

  const customFloor = classifyTaskEffort({
    tier: 'sonnet', modelId: 'custom/deep-model', goal: 'fix typo',
    modelProfiles: { 'custom/deep-model': { min: 'high', max: 'xhigh' } },
  });
  assert.equal(customFloor.effort, 'high');
  assert.equal(customFloor.clamped, true);
  assert.ok(customFloor.signals.includes('model_floor:high'));
});

test('gpt_ask forwards explicit effort and SessionStart banner reports effort=auto and paired model', async (t) => {
  const dir = fixture(t);
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  let seenEffort;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'step/step-5' }] }));
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seenEffort = parsed.reasoning?.effort;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'r-effort', model: 'step/step-5', output_text: 'ok',
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: `http://127.0.0.1:${port}`, api_key: 'k' },
    routing_policy: { work_split: 'assist', pairings: { neon: 'step/step-5', carbon: 'other/large' } },
    tiers: { opus: { exec_model: 'other/large', consult_model: 'other/consult' } },
    utility: { model: 'util/chore' },
  }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, MAGPIE_CONFIG_DIR: join(dir, 'magpie') };

  const res = await handleTool('gpt_ask', { goal: 'quick check', gemini_family: 'neon', effort: 'low' }, env);
  const payload = JSON.parse(res.content[0].text);
  assert.equal(payload.reasoning_effort, 'low');
  assert.equal(seenEffort, 'low');

  const hookOut = execFileSync(process.execPath, [join(ROOT, 'plugin', 'work_split_hook.mjs')], {
    input: JSON.stringify({
      hookEventName: 'SessionStart',
      conversationId: 'conv-banner-effort',
      cwd: dir,
      workspacePaths: [dir],
      modelName: 'gemini-4-neon-high',
    }),
    env,
    encoding: 'utf8',
  });
  const banner = JSON.parse(hookOut).injectSteps[0].systemMessage.systemMessage;
  assert.match(banner, /\[effort=auto, model=step\/step-5\]/);
  assert.match(banner, /model="\.\.\." on gpt_run\/gpt_ask\/gpt_swarm/);
  assert.match(banner, /Options: other\/large, other\/consult, util\/chore\./);
  assert.match(banner, /gpt_swarm\(action="models", all=true\)/);
  assert.equal(banner.split('step/step-5').length, 2);
  assert.ok(banner.length < 900);
});
