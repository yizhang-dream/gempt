import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { hookStatePath } from '../core/config.mjs';
import { readHostFreshRatio } from '../core/host-fresh.mjs';
import { dispatchRun } from '../core/runs.mjs';

const host = 'ratio-test';

async function fixture(t, profile) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-ratio-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const configPath = join(root, 'settings', 'config.json');
  mkdirSync(dirname(configPath));
  const sessionsDir = join(root, 'sessions');
  const magpieConfigDir = join(root, 'magpie');
  mkdirSync(magpieConfigDir, { recursive: true });
  const transcriptPath = join(cwd, 'transcript.jsonl');
  const health = join(cwd, 'health.json');
  writeFileSync(health, JSON.stringify({ status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1' }));
  const env = { GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, MAGPIE_CONFIG_DIR: magpieConfigDir, GEMPT_WORKSPACE_ROOT: cwd, GEMPT_APP_SERVER_STATE: health };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
  const { handle } = await import(`../plugin/work_split_hook.mjs?fixture=${encodeURIComponent(cwd)}`);
  const mode = work_split => writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split } }));
  mode(profile);
  const tokens = (gpt, gemini) => writeFileSync(transcriptPath, [['gpt', gpt], ['gemini', gemini]]
    .map(([model, input_tokens]) => JSON.stringify({ type: 'PLANNER_RESPONSE', model, input_tokens })).join('\n'));
  const event = (turnId, fields) => handle({ conversationId: host, role: 'host', cwd, workspacePaths: [cwd], transcriptPath, turnId, ...fields });
  const tool = async (turn, name, args = {}, fields = {}) => (await event(turn, { toolCall: { name, args }, ...fields })).decision;
  const ratio = profile => readHostFreshRatio(host, { sessionsDir, configPath, profile });
  return { cwd, sessionsDir, configPath, mode, tokens, event, tool, ratio };
}

test('first bind retains receipts, and only effective mode transitions start new epochs', async t => {
  const fix = await fixture(t, 'assist');
  fix.tokens(2000, 18000);
  const invoke = () => fix.event(1, { hookEventName: 'PreInvocation' });
  assert.doesNotMatch(JSON.stringify(await invoke()), /fresh share|on_target|%/);
  assert.equal(fix.ratio('assist').combined_fresh, 20000);
  fix.mode('gemini_first');
  await invoke();
  assert.equal(fix.ratio('assist').actual_gpt_share, 10);
  fix.mode('balanced');
  await invoke();
  assert.equal(fix.ratio('balanced').combined_fresh, 0);
  fix.tokens(12000, 28000);
  assert.deepEqual(await invoke(), {});
  assert.equal(fix.ratio('balanced').actual_gpt_share, 50);
  fix.mode('gemini');
  await invoke();
  fix.tokens(12000, 40000);
  fix.mode('assist');
  await invoke();
  assert.equal(fix.ratio('assist').combined_fresh, 0);
});

test('a stored legacy work split starts an epoch on transition at session start', async t => {
  const fix = await fixture(t, 'assist');
  const path = hookStatePath(fix.configPath, host);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ routing_key: 'balanced:auto:scoped' }));
  fix.tokens(10000, 10000);
  await fix.event(1, { hookEventName: 'SessionStart' });
  assert.equal(fix.ratio('assist').combined_fresh, 0);
  fix.tokens(13000, 27000);
  assert.equal(fix.ratio('assist').actual_gpt_share, 15);
  assert.equal(fix.ratio('gemini_first').actual_gpt_share, 15);
});

test('balanced reads and commands keep the profile budget at all ratios, with warmup and bypass', async t => {
  const fix = await fixture(t, 'balanced');
  const reads = 2, commands = 1;
  for (const gpt of [0, 6999, 7000, 8999, 9000, 11000, 11001]) {
    const total = gpt ? 20000 : 19999;
    fix.tokens(gpt, total - gpt);
    for (let index = 0; index <= reads; index++) {
      assert.equal(await fix.tool(gpt, 'read_file', { path: 'source.js' }), index < reads ? 'allow' : 'deny');
    }
    for (let index = 0; index <= commands; index++) {
      assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'npm test' }), index < commands ? 'allow' : 'deny');
    }
    assert.equal(await fix.tool(gpt, 'gpt_run', { access: 'change' }), 'allow');
    assert.equal(await fix.tool(gpt, 'read_file', { path: 'source.js' }, { lastUserInput: 'skip GemPT' }), 'allow');
  }
});

test('under-target balanced reads can retry a byte denial with a targeted range', async t => {
  const fix = await fixture(t, 'balanced');
  fix.tokens(8000, 12000);
  const path = 'source.js';
  writeFileSync(join(fix.cwd, path), Buffer.alloc(26000));
  assert.equal(await fix.tool(1, 'read_file', { path }), 'allow');
  const result = await fix.event(1, { toolCall: { name: 'read_file', args: { path } } });
  assert.equal(result.decision, 'deny');
  assert.match(result.reason, /32768.*gpt_ask\(file_paths\).*gpt_run/);
  assert.equal(await fix.tool(1, 'read_file', { path, offset: 0, limit: 15 }), 'allow');
  assert.equal(await fix.tool(1, 'read_file', { path, offset: 15, limit: 1 }), 'deny');
  assert.equal(await fix.tool(1, 'gpt_ask', { file_paths: [path] }), 'allow');
  assert.equal(await fix.tool(1, 'gpt_run', { access: 'inspect' }), 'allow');
});

test('balanced byte budget resets each turn and preserves reads strictly below 4 KiB', async t => {
  const fix = await fixture(t, 'balanced');
  fix.tokens(10000, 10000);
  const path = 'source.js';
  writeFileSync(join(fix.cwd, path), Buffer.alloc(32 * 1024));
  for (const turn of [1, 2]) {
    assert.equal(await fix.tool(turn, 'view_file', { AbsolutePath: path }), 'allow');
    assert.equal(await fix.tool(turn, 'read_file', { path, start_byte: 0, end_byte: 4095 }), 'deny');
    assert.equal(await fix.tool(turn, 'read_file', { path, byte_offset: 0, byte_limit: 4095 }), 'allow');
    assert.equal(await fix.tool(turn, 'read_file', { path, StartLine: 1, EndLine: 1 }), 'deny');
  }
});

test('over-target balanced reads reserve the standard byte budget atomically', async t => {
  const fix = await fixture(t, 'balanced');
  const path = 'source.js';
  writeFileSync(join(fix.cwd, path), Buffer.alloc(25 * 1024));
  fix.tokens(12000, 8000);
  const results = await Promise.all([fix.tool(1, 'Read', { file_path: path }), fix.tool(1, 'Read', { file_path: path })]);
  assert.deepEqual(results.sort(), ['allow', 'deny']);
  assert.equal(await fix.tool(1, 'read_file', { path, byte_offset: 2048, byte_limit: 25 * 1024 }), 'deny');
  assert.equal(await fix.tool(1, 'read_file', { path, byte_offset: 2048, byte_limit: 7 * 1024 }), 'allow');
  assert.equal(await fix.tool(1, 'read_file', { path, offset: 0, limit: 64 }), 'deny');
});

test('assist keeps its inspect allowance and permits repeated consults at every ratio', async t => {
  const fix = await fixture(t, 'assist');
  const inspect = { access: 'inspect', workspace: 'inherit' };
  for (const gpt of [4000, 4001, 5000, 5001]) {
    fix.tokens(gpt, 20000 - gpt);
    assert.equal(await fix.tool(gpt, 'gpt_run', inspect), 'allow');
    assert.equal(await fix.tool(gpt, 'gpt_run', inspect), 'deny');
    assert.equal(await fix.tool(gpt, 'gpt_ask'), 'allow');
    assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'gempt ask --goal review' }), 'allow');
    assert.equal(await fix.tool(gpt, 'run_command', { CommandLine: 'gempt ask --tier=chore --goal summarize' }), 'allow');
    assert.equal(await fix.tool(gpt, 'gpt_ctl', { action: 'status' }), 'allow');
  }
  const path = hookStatePath(fix.configPath, host);
  const state = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...state, assist_dispatch: { turn: state.turn_key, run_ids: ['reserved'] } }));
  await assert.rejects(dispatchRun({ ...inspect, cwd: fix.cwd, host_conversation_id: host,
    goal: 'inspect parser', background: true }, { ...fix, legacyNative: true }), /Only one inspect run/);
  assert.equal(await fix.tool(5001, 'gpt_run', inspect, { lastUserInput: 'skip GemPT' }), 'deny');
  assert.equal(await fix.tool(5001, 'gpt_ask'), 'allow');
  const decisions = await Promise.all([fix.tool(5002, 'gpt_ask'), fix.tool(5002, 'gpt_ask')]);
  assert.deepEqual(decisions, ['allow', 'allow']);
});
