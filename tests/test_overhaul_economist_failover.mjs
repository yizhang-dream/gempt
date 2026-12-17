import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
  CircuitBreaker,
  DEFAULT_QUOTA_COOLDOWN_MS,
  MAX_QUOTA_COOLDOWN_MS,
  MIN_QUOTA_COOLDOWN_MS,
  getSharedBreaker,
  modelBreakerKey,
  parseQuotaCooldownMs,
} from '../core/runners/circuit-breaker.mjs';
import {
  queryEconomistAnalytics,
  recordEconomistDecision,
  syncEconomistExecution,
  updateEconomistActualUsage,
} from '../core/economist-telemetry.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { evaluateEconomist } from '../core/economist.mjs';
import { saveHandoffPacket } from '../core/handoff-packet.mjs';
import {
  DEFAULT_FALLBACK_PRICE,
  estimateUsageCostUsd,
  resolveModelPricing,
} from '../core/pricing.mjs';
import { dispatchRun, readRun, refreshRun, saveCompletedRun, saveRun } from '../core/runs.mjs';
import { UNCONFIRMED_HOLD_MS, compactRunReceipt, sessionHoldRemainingSec } from '../core/runs-io.mjs';
import { finalizeQualityGates } from '../core/runs-gates.mjs';
import { updateHostContext } from '../core/host-context.mjs';
import { withLock, withLockSync } from '../core/state.mjs';
import { ensureSwarm, listRoster, upsertWorker } from '../core/swarm-bus.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools/execution-tools.mjs';
import { resolveGptTarget } from '../magpie_plugin/lib/tools/targeting.mjs';

const execFileAsync = promisify(execFile);
const HOOK_PATH = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));
const BREAKER_URL = pathToFileURL(fileURLToPath(new URL('../core/runners/circuit-breaker.mjs', import.meta.url))).href;

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 25 }));
  return dir;
}

function writeFakeClaude(path, { captureFile = null } = {}) {
  writeFileSync(path, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) {
  console.log('--effort --output-format --input-format --include-partial-messages');
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
for await (const _line of rl) {
  if (${JSON.stringify(captureFile)}) writeFileSync(${JSON.stringify(captureFile)}, _line);
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: 'ok',
    is_error: false,
    session_id: 'claude-sess-1',
    usage: { input_tokens: 4000, cache_read_input_tokens: 0, output_tokens: 500 },
  }));
  rl.close();
  process.exit(0);
}
`, { mode: 0o755 });
}

test('MCP model overrides reach the worker, run receipt, session and single-model consult', async (t) => {
  for (const name of ['gpt_run', 'gpt_ask']) {
    assert.equal(TOOLS.find(tool => tool.name === name).inputSchema.properties.model.type, 'string');
  }
  const root = makeTempDir(t, 'gempt-direct-model-');
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config', 'config.json');
  mkdirSync(join(root, 'config'));
  const fakeClaude = join(root, 'claude');
  writeFakeClaude(fakeClaude);
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body.model);
    res.setHeader('Content-Type', 'application/json');
    const served = body.model === 'group/alias' ? 'claude/sonnet' : body.model;
    res.end(JSON.stringify({ id: 'direct', model: served, output_text: 'ok' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  writeFileSync(configPath, JSON.stringify({
    magpie: { base_url: `http://127.0.0.1:${server.address().port}`, api_key: 'mock' },
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    routing_policy: { work_split: 'balanced', pairings: { neon: 'claude/sonnet' } },
  }));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_EXEC_POOL: '1' };
  const model = 'claude/opus';
  const args = { goal: 'Check README', gemini_family: 'neon', cwd, model };
  const breaker = getSharedBreaker(sessionsDir);
  breaker.recordQuotaLimit(modelBreakerKey(model), '429 rate limit');
  const ask = await handleTool('gpt_ask', { ...args, tier: 'chore' }, env);
  const answer = JSON.parse(ask.content[0].text);
  assert.deepEqual(requests, [model]);
  assert.equal(answer.model, model);
  assert.equal(answer.tier, 'explicit');
  const session = id => JSON.parse(readFileSync(join(sessionsDir, id + '.json'), 'utf8'));
  assert.equal(session(answer.session_id).model, model);
  breaker.recordQuotaLimit(modelBreakerKey(model), '429 rate limit');
  await handleTool('gpt_ask', { goal: 'Continue', session_id: answer.session_id }, env);
  await handleTool('gpt_ask', { goal: 'Change model', session_id: answer.session_id, model: 'claude/next' }, env);
  assert.deepEqual(requests, [model, model, 'claude/next']);
  const alias = JSON.parse((await handleTool('gpt_ask', { ...args, model: 'group/alias' }, env)).content[0].text);
  assert.equal(alias.model, 'claude/sonnet');
  assert.match(alias.warnings.join(' '), /group\/alias.*claude\/sonnet/);
  assert.equal(session(alias.session_id).model, 'group/alias');

  let packet;
  const launchDetachedImpl = async (_exe, argv) => {
    packet = JSON.parse(readFileSync(argv[argv.indexOf('--packet') + 1], 'utf8'));
    return { pid: process.pid, unref() {} };
  };
  const run = await handleTool('gpt_run', { ...args, gemini_family: undefined, access: 'inspect', cli: 'claude', wait_sec: 0 }, env, { launchDetachedImpl });
  const receipt = JSON.parse(run.content[0].text);
  assert.equal(receipt.model, model);
  assert.equal(packet.args.model, model);
  assert.equal(packet.record.tier, 'explicit');
  assert.equal(packet.host.callerPinned, true);
  assert.equal(packet.record.economist_decision.selected_model, model);
  assert.equal(readRun(receipt.run_id, sessionsDir).model, model);
  getSharedBreaker(sessionsDir).recordQuotaLimit(modelBreakerKey(model), '429 rate limit');
  const tools = createExecutionTools({ ...packet.host, env, execRunFile: packet.file, newExecSession: receipt.session_id });
  const result = await tools.exec.execute({ ...packet.args, run_id: receipt.run_id });
  assert.equal(result.model, model);
  assert.equal(result.effective_route.source, 'explicit_model');
  assert.equal(session(receipt.session_id).model, model);
  assert.equal(compactRunReceipt(readRun(receipt.run_id, sessionsDir)).model, model);
});

test('Explicit model validation rejects invalid, excluded and conflicting selections before dispatch', async (t) => {
  const root = makeTempDir(t, 'gempt-model-validation-');
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(join(root, 'config'));
  const configPath = join(root, 'config', 'config.json');
  const cfg = { routing_policy: { work_split: 'balanced', excluded_models: ['BLOCKED'] } };
  writeFileSync(configPath, JSON.stringify(cfg));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_EXEC_POOL: '1' };
  let launches = 0;
  const options = { configPath, sessionsDir, env, launchDetachedImpl: () => { launches++; throw new Error('Unexpected launch'); } };
  const tools = createExecutionTools({ ...options, options: { exec: true } });
  const ask = args => handleTool('gpt_ask', args, env);
  const run = args => handleTool('gpt_run', args, env, options);
  const dispatch = args => dispatchRun(args, options);
  const target = args => resolveGptTarget({ cfg }, args, null);
  const args = { goal: 'Validate selection', cwd, access: 'inspect', background: true };
  for (const model of [null, 42, {}, '', '   ', 'missing-provider', '/id', 'vendor/', 'vendor/a b', 'vendor/a\nb', 'vendor/a\0', 'vendor/blocked-v2']) {
    const expected = model === 'vendor/blocked-v2' ? /excluded/i : /invalid model/i;
    for (const call of [run, dispatch, ask, tools.consult.execute, tools.exec.execute, target]) {
      await assert.rejects(call({ ...args, model }), expected);
    }
  }
  for (const call of [ask, tools.consult.execute]) {
    for (const models of [[], ['vendor/other']]) {
      await assert.rejects(call({ ...args, model: 'vendor/pin', models }), /model or models/i);
    }
    for (const mode of ['consensus', 'codereview', 'challenge']) {
      await assert.rejects(call({ ...args, model: 'vendor/pin', mode }), /models: .*mode: "consult"/);
    }
  }
  assert.equal(launches, 0);
  assert.equal(existsSync(join(sessionsDir, 'runs')), false);
});

test('429 failover in a new workspace never carries another repository into the worker prompt', async (t) => {
  const root = makeTempDir(t, 'gempt-handoff-isolation-');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(join(root, 'config'));
  const configPath = join(root, 'config', 'config.json');
  const repoA = join(root, 'repo-a');
  const cwd = join(root, 'repo-b');
  mkdirSync(repoA);
  mkdirSync(cwd);
  const captureFile = join(root, 'prompt');
  const fakeClaude = join(root, 'claude');
  writeFakeClaude(fakeClaude, { captureFile });
  const cfg = {
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    routing_policy: { default_tier: 'opus', work_split: 'balanced' },
    tiers: { opus: { consult_model: 'claude/opus', exec_model: 'claude/opus', fallback_models: ['claude/sonnet'] } },
    economist: { enabled: true, mode: 'active' },
  };
  writeFileSync(configPath, JSON.stringify(cfg));
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_EXEC_POOL: '1' };
  assert.ok(saveHandoffPacket(sessionsDir, { cwd: repoA, goal: 'PRIVATE_REPO_A', summary: 'PRIVATE_REPO_A' }));
  getSharedBreaker(sessionsDir).recordQuotaLimit(modelBreakerKey('claude/opus'), '429 rate limit');
  const unscoped = await evaluateEconomist({ cfg, sessionsDir, goal: 'No workspace', target: { model: 'claude/opus', tier: 'opus' } });
  assert.equal(unscoped.reason, 'quota_breaker_failover');
  assert.equal(unscoped.handoff_packet, null);
  let packet;
  const launchDetachedImpl = async (_exe, argv) => {
    packet = JSON.parse(readFileSync(argv[argv.indexOf('--packet') + 1], 'utf8'));
    return { pid: process.pid, unref() {} };
  };
  const dispatch = () => dispatchRun({
    goal: 'Review repo B', cwd, access: 'inspect', cli: 'claude', background: true,
  }, { configPath, sessionsDir, env, launchDetachedImpl, returnRecord: true });
  const run = await dispatch();
  assert.equal(run.economist_decision.reason, 'quota_breaker_failover');
  assert.equal(run.economist_decision.handoff_packet, null);
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE_REPO_A/);
  const worker = createExecutionTools({ ...packet.host, env, execRunFile: packet.file, newExecSession: run.session_id });
  const out = await worker.exec.execute({ ...packet.args, run_id: run.run_id });
  assert.equal(out.model, 'claude/sonnet');
  const prompt = readFileSync(captureFile, 'utf8');
  assert.match(prompt, /Review repo B/);
  assert.doesNotMatch(prompt, /PRIVATE_REPO_A|Portable Cross-CLI Handoff Packet/);

  // A matching packet must still be discoverable without a prior run candidate.
  assert.ok(saveHandoffPacket(sessionsDir, { cwd, goal: 'LOCAL_REPO_B', summary: 'LOCAL_REPO_B' }));
  const local = await dispatch();
  assert.match(local.economist_decision.handoff_packet.prompt, /LOCAL_REPO_B/);
});

test('Ambient pairing stays intact and explicit family pins are recorded without phantom savings', async (t) => {
  const root = makeTempDir(t, 'gempt-overhaul-econ-');
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const fakeClaude = join(root, 'claude');
  writeFakeClaude(fakeClaude);

  const cfg = {
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    codex: { default_sandbox: 'workspace-write' },
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    routing_policy: {
      default_tier: 'opus',
      work_split: 'balanced',
      failover_mode: 'subscription_only',
      auto_effort: true,
      pairings: { neon: 'claude/opus' },
      excluded_models: [],
    },
    tiers: {
      sonnet: { consult_model: 'claude/sonnet-flash', exec_model: 'claude/sonnet-flash', reasoning_effort: 'medium', fallback_models: [] },
      opus: { consult_model: 'claude/opus', exec_model: 'claude/opus', reasoning_effort: 'high', fallback_models: ['claude/sonnet-flash'] },
    },
    economist: { enabled: true, mode: 'active' },
  };
  writeFileSync(configPath, JSON.stringify(cfg));

  // Populate ambient host-context.json with gemini_family = 'neon' (real Antigravity environment)
  await updateHostContext('conv-agy-neon', [cwd], { geminiFamily: 'neon', configPath });

  const packets = [];
  const launchDetachedImpl = async (_exe, args) => {
    const packetArg = args[args.indexOf('--packet') + 1];
    packets.push(JSON.parse(readFileSync(packetArg, 'utf8')));
    return { pid: process.pid, unref() {} };
  };
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_EXEC_POOL: '1' };

  // Ambient family selects the configured model without setting the explicit pin flag.
  const dispatched = await dispatchRun({
    goal: 'Check simple README typo',
    cwd,
    access: 'inspect',
    cli: 'claude',
    host_conversation_id: 'conv-agy-neon',
    background: true,
  }, { configPath, sessionsDir, env, launchDetachedImpl, returnRecord: true });

  const packet = packets.at(-1);
  assert.equal(packet.args.gemini_family, 'neon', 'ambient gemini_family still resolves baseline pairing');
  assert.equal(packet.host.callerPinned, false, 'ambient gemini_family must NOT set callerPinned');
  assert.equal(packet.args.caller_pinned, false);
  assert.equal(dispatched.economist_decision.selected_model, 'claude/opus');
  assert.equal(dispatched.economist_decision.selected_effort, 'low');

  // Execute the dispatched packet via execution-tools just like exec-worker.mjs does
  const tools = createExecutionTools({
    ...packet.host,
    env,
    execRunFile: packet.file,
    newExecSession: packet.record.session_id,
  });
  const execOut = await tools.exec.execute({ ...packet.args, run_id: packet.record.run_id });
  assert.equal(execOut.model, 'claude/opus');
  assert.equal(execOut.reasoning_effort, 'low');
  assert.equal(execOut.effective_route.source, 'auto_effort');

  const analytics = queryEconomistAnalytics(sessionsDir, { range: '7d' });
  const row1 = analytics.recent.find((r) => r.run_id === dispatched.run_id);
  assert.equal(row1.selected_model, 'claude/opus');
  assert.equal(row1.selected_effort, 'low');
  assert.equal(row1.est_savings_tokens, 0);
  assert.equal(row1.est_savings_usd, 0);

  // Explicit family sets the pin flag even if it matches the ambient family.
  const pinnedRun = await dispatchRun({
    goal: 'Check simple README typo',
    cwd,
    access: 'inspect',
    cli: 'claude',
    gemini_family: 'neon',
    host_conversation_id: 'conv-agy-neon',
    background: true,
  }, { configPath, sessionsDir, env, launchDetachedImpl, returnRecord: true });
  const pinnedPacket = packets.at(-1);
  assert.equal(pinnedPacket.host.callerPinned, true);
  assert.equal(pinnedRun.economist_decision.selected_model, 'claude/opus');
  assert.equal(pinnedRun.economist_decision.est_savings_tokens, 0);

  // 3. Phantom savings guard: if Economist wanted downgrade, but downgraded model is in breaker cooldown
  // so worker executes baseline, telemetry MUST be synced to true executed model & 0 phantom savings
  const blockedRunId = '1'.repeat(32);
  const blockedDir = join(sessionsDir, 'runs', blockedRunId);
  const blockedFile = join(blockedDir, 'state.json');
  mkdirSync(blockedDir, { recursive: true });
  saveRun(blockedFile, { run_id: blockedRunId, session_id: 'exec-blocked', state: 'running', cwd, source: 'magpie_exec' }, { sessionsDir, index: false });

  recordEconomistDecision(sessionsDir, {
    run_id: blockedRunId,
    session_id: 'exec-blocked',
    host_conversation_id: 'conv-agy-neon',
    mode: 'active',
    chosen_action: 'fresh',
    applied_action: 'fresh',
    reason: 'fresh_cheaper_model_and_effort',
    requested_model: 'claude/opus',
    selected_model: 'claude/sonnet-flash',
    requested_effort: 'high',
    selected_effort: 'low',
    baseline_fresh_cost: 20_000,
    chosen_est_cost: 4_000,
    est_savings_tokens: 16_000,
    est_savings_ratio: 0.8,
  });

  // Trip circuit breaker on claude/sonnet-flash so execution-tools cannot use the downgraded model
  getSharedBreaker(sessionsDir).recordQuotaLimit(modelBreakerKey('claude/sonnet-flash'), '429 rate limit');

  const blockedTools = createExecutionTools({
    configPath,
    sessionsDir,
    options: { exec: true },
    execRunFile: blockedFile,
    newExecSession: 'exec-blocked',
    callerPinned: false,
    economistDecision: {
      mode: 'active',
      chosen_action: 'fresh',
      applied_action: 'fresh',
      reason: 'fresh_cheaper_model_and_effort',
      selected_model: 'claude/sonnet-flash',
      selected_effort: 'high',
      selected_tier: 'sonnet',
      caller_pinned: false,
    },
    env,
  });
  const blockedOut = await blockedTools.exec.execute({
    goal: 'Check simple README typo',
    cwd,
    cli: 'claude',
    gemini_family: 'neon',
    access: 'inspect',
    run_id: blockedRunId,
  });
  assert.equal(blockedOut.model, 'claude/opus', 'breaker-blocked downgrade must fall back to baseline model');
  const syncedAnalytics = queryEconomistAnalytics(sessionsDir, { range: '7d' });
  const syncedRow = syncedAnalytics.recent.find((r) => r.run_id === blockedRunId);
  assert.equal(syncedRow.selected_model, 'claude/opus', 'telemetry must record TRUE executed model');
  assert.equal(syncedRow.selected_effort, blockedOut.reasoning_effort, 'telemetry must record TRUE executed effort');
  assert.equal(syncedRow.est_savings_tokens, 0, 'phantom savings must be zeroed when baseline executed');
  assert.equal(syncedRow.est_savings_ratio, 0);
  assert.equal(syncedRow.est_savings_usd, 0);

  // A live 429 is the exception. Use the fallback model but keep the resolved tier and effort.
  const breaker = getSharedBreaker(sessionsDir);
  breaker.recordSuccess(modelBreakerKey('claude/sonnet-flash'));
  breaker.recordQuotaLimit(modelBreakerKey('claude/opus'), '429 rate limit');
  const quotaRun = await dispatchRun({
    goal: 'Debug a distributed architecture deadlock',
    cwd, access: 'inspect', cli: 'claude', fresh: true,
    host_conversation_id: 'conv-agy-neon', background: true,
  }, { configPath, sessionsDir, env, launchDetachedImpl, returnRecord: true });
  const quotaPacket = packets.at(-1);
  assert.equal(quotaRun.economist_decision.reason, 'quota_breaker_failover');
  const quotaWorker = createExecutionTools({
    ...quotaPacket.host, env, execRunFile: quotaPacket.file, newExecSession: quotaRun.session_id,
  });
  const quotaOut = await quotaWorker.exec.execute({ ...quotaPacket.args, run_id: quotaRun.run_id });
  assert.equal(quotaOut.model, 'claude/sonnet-flash');
  assert.equal(quotaOut.effective_route.source, 'quota_failover');
  assert.equal(quotaOut.tier, 'paired:neon');
  assert.equal(quotaOut.reasoning_effort, 'high');
});

test('P0 #4: work_split_hook scoped guidance omits gemini_family injection hint', (t) => {
  const root = makeTempDir(t, 'gempt-overhaul-hook-');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    routing_policy: { work_split: 'balanced' },
    conversation_bindings: {
      'conv-scoped-1': { overrides: { routing_policy: { work_split: 'delegate' } } },
    },
  }));
  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: join(root, 'sessions'),
    MAGPIE_CONFIG_DIR: join(root, 'magpie'),
    GEMPT_WORKSPACE_ROOT: cwd,
    GEMPT_WORKER_CONTEXT: '',
    GEMPT_RUN_ID: '',
    GEMPT_AGENT_NAME: '',
    GEMPT_SWARM_ID: '',
  };
  const out = JSON.parse(execFileSync(process.execPath, [HOOK_PATH], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
    input: JSON.stringify({
      hookEventName: 'SessionStart',
      conversationId: 'conv-scoped-1',
      modelName: 'gemini-3-neon',
      cwd,
      workspacePaths: [cwd],
    }),
  }));
  const banner = out.injectSteps[0].systemMessage.systemMessage;
  assert.match(banner, /Include host_conversation_id="conv-scoped-1"/);
  assert.doesNotMatch(banner, /gemini_family=/, 'scoped banner must NOT tell host to inject gemini_family');
});

test('P0 #3 + P2 #9: readRun reconciles dead local swarm run to stopped in swarm.sqlite without running blocking spawnSync quality gates', async (t) => {
  const root = makeTempDir(t, 'gempt-overhaul-readrun-');
  const sessionsDir = join(root, 'sessions');
  const cwd = join(root, 'repo');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const swarmId = 'swarm-dead-reconcile';
  const runId = '2'.repeat(32);
  await ensureSwarm({ swarmId, sessionsDir, hostConversationId: 'host-dead', cwd });
  await upsertWorker(swarmId, {
    name: 'worker-dead',
    run_id: runId,
    session_id: 'exec-dead-1',
    state: 'working',
    added_by: 'coordinator',
  }, { sessionsDir });

  // Spawn a process and wait for it to exit so we have a guaranteed-dead PID
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(exited.status, 0);

  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const verifyMarker = join(root, 'verify-ran.txt');
  const stateFile = join(runDir, 'state.json');

  // Case A: dead local swarm run -> readRun must mark failed AND sync swarm.sqlite roster out of 'working'
  saveRun(stateFile, {
    source: 'magpie_exec',
    run_id: runId,
    session_id: 'exec-dead-1',
    cwd,
    cli: 'step',
    model: 'codex/gpt-6.3-astra',
    state: 'running',
    pid: exited.pid,
    swarm_id: swarmId,
    swarm_agent: 'worker-dead',
    created_at: new Date(Date.now() - 10_000).toISOString(),
    started_at: new Date(Date.now() - 9_000).toISOString(),
    verify_cmd: `${process.execPath} -e "require('fs').writeFileSync(${JSON.stringify(verifyMarker)}, 'ran')"`,
  }, { sessionsDir });

  const reconciled = readRun(runId, sessionsDir);
  assert.equal(reconciled.state, 'failed');
  await refreshRun(reconciled, { sessionsDir });

  const roster = await listRoster(swarmId, { sessionsDir });
  const member = roster.find((w) => w.name === 'worker-dead');
  assert.equal(member.state, 'stopped', 'dead run reconciliation via readRun must sync swarm.sqlite out of working');

  // Case B: dead local run whose progress.phase is 'completed' + verify_cmd -> readRun must NEVER run spawnSync verification!
  const runId2 = '3'.repeat(32);
  const runDir2 = join(sessionsDir, 'runs', runId2);
  mkdirSync(runDir2, { recursive: true });
  saveRun(join(runDir2, 'state.json'), {
    source: 'magpie_exec',
    run_id: runId2,
    session_id: 'exec-dead-2',
    cwd,
    cli: 'step',
    state: 'running',
    pid: exited.pid,
    progress: { phase: 'completed', last_message: 'done' },
    created_at: new Date(Date.now() - 10_000).toISOString(),
    started_at: new Date(Date.now() - 9_000).toISOString(),
    verify_cmd: `${process.execPath} -e "require('fs').writeFileSync(${JSON.stringify(verifyMarker)}, 'ran')"`,
  }, { sessionsDir });

  const rec2 = readRun(runId2, sessionsDir);
  assert.equal(rec2.state, 'failed');
  assert.equal(rec2.error_reason, 'verify_incomplete');
  assert.equal(rec2.verify_status, 'failed');
  assert.equal(existsSync(verifyMarker), false, 'readRun must NEVER invoke blocking spawnSync verification');
});

test('Default tier and Gemini pairing survive high effort and only explicit escalation selects another model', async () => {
  const cfg = {
    routing_policy: { default_tier: 'opus', auto_effort: true, pairings: { neon: 'vendor/paired' } },
    tiers: {
      opus: { consult_model: 'vendor/ask', exec_model: 'vendor/run', escalate_model: 'vendor/expert', escalate_effort_threshold: 'high' },
      fable: { consult_model: 'vendor/fable', exec_model: 'vendor/fable' },
    },
  };
  const goal = 'Debug concurrency and distributed architecture';
  const probe = { codex_models: ['codex/gpt-6.2-sol', 'codex/gpt-6.2-astra'] };
  const target = async args => (await resolveGptTarget({ cfg, probe }, { goal, ...args }, null)).resolved;
  for (const args of [{ tier: 'opus' }, { reasoning_effort: 'xhigh' }]) {
    const route = await target(args);
    assert.equal(route.model, 'vendor/ask');
    assert.equal(route.execModel, 'vendor/run');
    assert.equal(route.effort, 'xhigh');
    assert.equal(route.escalated, false);
  }
  for (const pairing of [undefined, 'default', 'auto']) {
    cfg.routing_policy.pairings.carbon = pairing;
    const route = await target({ gemini_family: 'carbon' });
    assert.equal(route.model, 'codex/gpt-6.2-sol');
    assert.equal(route.execModel, route.model);
  }
  assert.equal((await target({ mcp: true })).model, 'codex/gpt-6.2-sol');
  assert.equal((await target({ mcp: true, gemini_family: 'neon' })).execModel, 'vendor/paired');
  assert.equal((await target({ tier: 'opus', escalate: true })).model, 'vendor/expert');
  assert.equal((await target({ tier: 'fable' })).model, 'vendor/fable');
  assert.equal((await target({ model: 'vendor/custom', escalate: true })).model, 'vendor/custom');
  const prior = { tier: 'opus', model: 'vendor/expert', reasoning_effort: 'xhigh' };
  const resume = await resolveGptTarget({ cfg }, { goal: 'Continue' }, prior);
  assert.equal(resume.resolved.model, prior.model);
  assert.equal(resume.resolved.execModel, prior.model);
  assert.equal(resume.effectiveRoute.model, prior.model);
});

test('P1 #5: targeting allows subscription-compatible fallback_models in subscription_only mode and gates paid API fallbacks to api_fallback', async () => {
  const makeRuntime = (failover_mode) => ({
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: '',
    cfg: {
      routing_policy: { default_tier: 'fable', failover_mode, auto_effort: false },
      tiers: {
        fable: {
          consult_model: 'codex/gpt-6.3-astra',
          exec_model: 'codex/gpt-6.3-astra',
          reasoning_effort: 'xhigh',
          fallback_models: ['codex/gpt-6.2-sol', 'openai/gpt-6-astra', 'claude/sonnet'],
        },
      },
    },
  });

  const subRes = await resolveGptTarget(makeRuntime('subscription_only'), { tier: 'fable', goal: 'Solve task' }, null);
  assert.deepEqual(
    subRes.resolved.fallbackModels,
    ['codex/gpt-6.2-sol', 'claude/sonnet'],
    'subscription_only must retain subscription-compatible fallbacks and exclude paid openai/* API fallbacks',
  );

  const apiRes = await resolveGptTarget(makeRuntime('api_fallback'), { tier: 'fable', goal: 'Solve task' }, null);
  assert.deepEqual(
    apiRes.resolved.fallbackModels,
    ['codex/gpt-6.2-sol', 'openai/gpt-6-astra', 'claude/sonnet'],
    'api_fallback must include both subscription and API fallbacks',
  );
});

test('P1 #5: CircuitBreaker parses Retry-After / reset timestamps / "try again at" with safe bounds, and locks+merges concurrent multi-process writes', async (t) => {
  const baseNow = new Date(2026, 11, 13, 21, 16, 0, 0).getTime(); // 9:16 PM local time

  // "try again at 10:46 PM" -> 90 minutes = 5,400,000 ms
  assert.equal(
    parseQuotaCooldownMs("You've hit your usage limit. Please try again at 10:46 PM.", { nowMs: baseNow }),
    90 * 60_000,
  );
  // Time already passed today ("try again at 8:16 PM" when it's 9:16 PM) -> rolls over to +23h
  assert.equal(
    parseQuotaCooldownMs('Rate limit reached. Try again at 8:16 PM.', { nowMs: baseNow }),
    23 * 3_600_000,
  );
  // Relative duration ("try again in 2h 15m")
  assert.equal(
    parseQuotaCooldownMs('Quota limit reached, try again in 2h 15m', { nowMs: baseNow }),
    (2 * 60 + 15) * 60_000,
  );
  // HTTP Retry-After header (seconds)
  assert.equal(
    parseQuotaCooldownMs(Object.assign(new Error('429'), { status: 429, headers: { 'Retry-After': '180' } }), { nowMs: baseNow }),
    180_000,
  );
  // ISO-8601 reset timestamp
  const utcNow = Date.parse('2026-12-13T20:00:00Z');
  assert.equal(
    parseQuotaCooldownMs('Usage limit exceeded, resets at 2026-12-13T21:30:00Z', { nowMs: utcNow }),
    90 * 60_000,
  );
  // Safe bounds: floor (MIN) and ceiling (MAX)
  assert.equal(
    parseQuotaCooldownMs('Too many requests, retry in 1s', { nowMs: baseNow }),
    MIN_QUOTA_COOLDOWN_MS,
  );
  assert.equal(
    parseQuotaCooldownMs('Try again at 2099-01-01T00:00:00Z', { nowMs: utcNow }),
    MAX_QUOTA_COOLDOWN_MS,
  );
  // Fallback default when no reset hint is present
  assert.equal(
    parseQuotaCooldownMs("You've hit your usage limit.", { nowMs: baseNow }),
    DEFAULT_QUOTA_COOLDOWN_MS,
  );

  // CircuitBreaker.recordQuotaLimit uses parsed cooldown automatically when cooldownMs is omitted
  const dir = makeTempDir(t, 'gempt-overhaul-cb-');
  const stateFile = join(dir, 'circuit-breaker.json');
  const cb = new CircuitBreaker({ now: () => baseNow, stateFile });
  cb.recordQuotaLimit(modelBreakerKey('codex/gpt-6.3-astra'), "You've hit your usage limit. Try again at 10:46 PM.");
  assert.equal(cb.remainingCooldownMs(modelBreakerKey('codex/gpt-6.3-astra')), 90 * 60_000);

  // Concurrent multi-process writes must not clobber each other
  const parallelDir = makeTempDir(t, 'gempt-overhaul-cb-par-');
  const workerCount = 6;
  await Promise.all(Array.from({ length: workerCount }, (_, idx) => {
    const script = `
      import { getSharedBreaker, modelBreakerKey } from ${JSON.stringify(BREAKER_URL)};
      const b = getSharedBreaker(${JSON.stringify(parallelDir)});
      b.recordQuotaLimit(modelBreakerKey('codex/model-${idx}'), 'Usage limit: try again in ${10 + idx}m');
    `;
    return execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  }));
  const merged = JSON.parse(readFileSync(join(parallelDir, 'circuit-breaker.json'), 'utf8'));
  for (let idx = 0; idx < workerCount; idx += 1) {
    const key = modelBreakerKey(`codex/model-${idx}`);
    assert.equal(merged.entries[key]?.state, 'open', `concurrent entry ${key} must survive lock+merge`);
    assert.equal(merged.entries[key]?.cooldownMs, (10 + idx) * 60_000);
  }
});

test('P1 #5: saveCompletedRun updates shared circuit-breaker.json and gpt_ask checks/records sharedBreaker', async (t) => {
  const root = makeTempDir(t, 'gempt-overhaul-ask-cb-');
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });

  // 1. saveCompletedRun passes sessionsDir and model to recordRunOutcome
  const runId = '4'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const runFile = join(runDir, 'state.json');
  saveCompletedRun(runFile, {
    run_id: runId,
    session_id: 'exec-cb-1',
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    state: 'failed',
    error: "You've hit your usage limit. Try again in 20 minutes.",
  }, sessionsDir);
  const shared = getSharedBreaker(sessionsDir);
  const astraKey = modelBreakerKey('codex/gpt-6.3-astra');
  assert.equal(shared.isOpen(astraKey), true, 'saveCompletedRun must trip shared circuit breaker on quota error');
  assert.equal(shared.snapshot(astraKey).cooldownMs, 20 * 60_000);

  // 2. gpt_ask checks & records sharedBreaker
  const requestedModels = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      requestedModels.push(parsed.model);
      if (parsed.model === 'codex/gpt-6.3-astra') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
        res.end(JSON.stringify({ error: { message: 'Usage limit exceeded. Try again in 2m.' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_1',
        model: parsed.model,
        output_text: `ok:${parsed.model}`,
        usage: { input_tokens: 100, output_tokens: 20 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  const askSessionsDir = join(root, 'ask-sessions');
  mkdirSync(askSessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: `http://127.0.0.1:${port}` },
    routing_policy: { default_tier: 'fable', failover_mode: 'subscription_only', auto_effort: false },
    tiers: {
      fable: {
        consult_model: 'codex/gpt-6.3-astra',
        exec_model: 'codex/gpt-6.3-astra',
        reasoning_effort: 'medium',
        fallback_models: ['codex/gpt-6.2-sol'],
      },
    },
  }));

  const tools = createExecutionTools({ configPath, sessionsDir: askSessionsDir });

  // First consult hits 429 on astra -> trips sharedBreaker -> fails over to codex/gpt-6.2-sol (in subscription_only mode!)
  const first = await tools.consult.execute({ goal: 'Quick question', tier: 'fable' });
  assert.equal(first.model, 'codex/gpt-6.2-sol');
  assert.deepEqual(first.attempted_models, ['codex/gpt-6.3-astra', 'codex/gpt-6.2-sol']);
  assert.equal(getSharedBreaker(askSessionsDir).isOpen(astraKey), true);

  // Second consult MUST skip astra immediately without sending another HTTP request to it
  requestedModels.length = 0;
  const second = await tools.consult.execute({ goal: 'Second question', tier: 'fable' });
  assert.equal(second.model, 'codex/gpt-6.2-sol');
  assert.deepEqual(requestedModels, ['codex/gpt-6.2-sol'], 'gpt_ask must skip model already in sharedBreaker cooldown');
  requestedModels.length = 0;
  await assert.rejects(tools.consult.execute({ goal: 'Pinned', model: 'codex/gpt-6.3-astra' }), /429|usage limit/i);
  assert.deepEqual(requestedModels, ['codex/gpt-6.3-astra']);

  // If fallback is also tripped, gpt_ask fails fast with cooldown error without calling gateway
  getSharedBreaker(askSessionsDir).recordQuotaLimit(modelBreakerKey('codex/gpt-6.2-sol'), '429 rate limit');
  requestedModels.length = 0;
  await assert.rejects(
    tools.consult.execute({ goal: 'Third question', tier: 'fable' }),
    /shared quota cooldown/i,
  );
  assert.deepEqual(requestedModels, []);
});

test('P2 #9: quality-gate repair preserves session_id, staleLock enforces staleMs age reclamation, and sessionHoldRemainingSec returns seconds', async (t) => {
  // 1. Quality-gate verification repair preserves session_id on real exec-worker resume
  const root = makeTempDir(t, 'gempt-overhaul-p2-');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const cwd = join(root, 'repo');
  const configPath = join(configDir, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const markerFile = join(cwd, 'pass-once');
  const capturedArgvFile = join(root, 'claude-repair-argv.json');
  const fakeClaude = join(root, 'claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) {
  console.log('--effort --output-format --input-format --include-partial-messages --resume');
  process.exit(0);
}
writeFileSync(${JSON.stringify(capturedArgvFile)}, JSON.stringify(process.argv));
writeFileSync(${JSON.stringify(markerFile)}, 'fixed');
const rl = createInterface({ input: process.stdin });
for await (const _line of rl) {
  console.log(JSON.stringify({
    type: 'result', subtype: 'success', result: 'fixed', is_error: false, session_id: 'claude-warm-thread-99',
  }));
  rl.close();
  process.exit(0);
}
`, { mode: 0o755 });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    codex: { default_sandbox: 'workspace-write' },
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    routing_policy: { default_tier: 'sonnet', work_split: 'balanced' },
    tiers: { sonnet: { consult_model: 'claude/sonnet', exec_model: 'claude/sonnet', reasoning_effort: 'medium' } },
  }));

  // Seed existing warm session for exec-warm-thread-99
  writeFileSync(join(sessionsDir, 'exec-warm-thread-99.json'), JSON.stringify({
    session_id: 'exec-warm-thread-99',
    mode: 'exec',
    cli: 'claude',
    model: 'claude/sonnet',
    tier: 'sonnet',
    sandbox: 'workspace-write',
    cwd,
    gateway: 'http://127.0.0.1:3425',
    native_session_id: 'claude-warm-thread-99',
    runner_session_id: 'claude-warm-thread-99',
    runtime_capabilities: { resume: true },
    turns: [{ role: 'user', content: 'initial goal' }, { role: 'assistant', content: 'first try' }],
    turn_details: { 1: { run_id: '6'.repeat(32) } },
  }));

  const runId = '6'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
  const stateFile = join(runDir, 'state.json');
  const packetFile = join(runDir, 'worker-packet.json');
  const record = {
    run_id: runId,
    session_id: 'exec-warm-thread-99',
    cwd,
    state: 'finished',
    verify_cmd: `${process.execPath} -e "process.exit(require('fs').existsSync('pass-once') ? 0 : 1)"`,
    max_verify_retries: 1,
  };
  writeFileSync(stateFile, JSON.stringify(record));
  writeFileSync(packetFile, JSON.stringify({
    file: stateFile,
    record,
    args: { goal: 'initial goal', cwd, cli: 'claude' },
    host: { configPath, sessionsDir, options: { exec: true } },
  }));

  const repaired = finalizeQualityGates(record, {
    file: stateFile,
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir },
  });
  assert.equal(repaired.state, 'finished');
  assert.equal(repaired.verify_status, 'passed');
  const repairArgv = JSON.parse(readFileSync(capturedArgvFile, 'utf8'));
  assert.ok(repairArgv.includes('--resume'), 'repair retry must resume warm session instead of starting cold');
  assert.ok(repairArgv.includes('claude-warm-thread-99'), 'repair retry must pass prior native session ID');

  // 2. staleLock enforces staleMs age reclamation even when PID is alive
  const lockPath = join(root, 'hung.lock');
  writeFileSync(lockPath, `${process.pid}:${Date.now() - 10_000}\n`);
  let ranSync = false;
  withLockSync(lockPath, () => { ranSync = true; }, { attempts: 3, delayMs: 5, staleMs: 5_000 });
  assert.equal(ranSync, true, 'withLockSync must reclaim live-PID lock older than staleMs');

  writeFileSync(lockPath, `${process.pid}:${Date.now() - 10_000}\n`);
  let ranAsync = false;
  await withLock(lockPath, async () => { ranAsync = true; }, { attempts: 3, delayMs: 5, staleMs: 5_000 });
  assert.equal(ranAsync, true, 'withLock must reclaim live-PID lock older than staleMs');

  // Fresh live-PID lock within staleMs is NOT stolen
  writeFileSync(lockPath, `${process.pid}:${Date.now()}\n`);
  await assert.rejects(
    withLock(lockPath, async () => {}, { attempts: 2, delayMs: 5, staleMs: 60_000 }),
    { code: 'EEXIST' },
  );
  rmSync(lockPath, { force: true });

  // 3. sessionHoldRemainingSec returns seconds (not 1000x milliseconds!)
  const nowMs = Date.parse('2026-12-13T12:10:00Z');
  const unconfirmedAt = new Date(nowMs - 10 * 60 * 1000).toISOString(); // 10 minutes ago
  const remaining = sessionHoldRemainingSec({ unconfirmed_at: unconfirmedAt }, nowMs);
  assert.equal(remaining, Math.ceil((UNCONFIRMED_HOLD_MS - 10 * 60 * 1000) / 1000));
  assert.equal(remaining, 1200, '20 minutes remaining must be 1200s, not 1,200,000s');

  const receipt = compactRunReceipt({
    run_id: runId,
    state: 'outcome_unknown',
    remote_turn_unconfirmed: true,
    unconfirmed_at: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.ok(receipt.session_hold_remaining_sec > 1700 && receipt.session_hold_remaining_sec <= 1800);
});

test('Competitor Gap #8: configurable USD pricing table & economist-telemetry est_cost_usd / est_savings_usd', async (t) => {
  // Default pricing lookup & fallback
  assert.equal(resolveModelPricing('codex/gpt-6.3-astra').input, 5.0);
  assert.equal(resolveModelPricing('codex/gpt-6.2-sol').input, 2.0);
  assert.equal(resolveModelPricing('unknown/custom-model').input, DEFAULT_FALLBACK_PRICE.input);

  // Config override lookup
  const customCfg = {
    pricing: {
      models: {
        'codex/gpt-6.3-astra': { input: 10.0, cached_input: 1.0, output: 40.0 },
        'my-vendor/*': { input: 4.0, output: 16.0 },
      },
    },
  };
  const astraOverride = resolveModelPricing('codex/gpt-6.3-astra', customCfg);
  assert.equal(astraOverride.input, 10.0);
  assert.equal(astraOverride.cached_input, 1.0);
  assert.equal(astraOverride.source, 'override');

  const wildcardOverride = resolveModelPricing('my-vendor/fast-v1', customCfg);
  assert.equal(wildcardOverride.input, 4.0);
  assert.equal(wildcardOverride.cached_input, 0.4); // default 10% of input

  // Actual token usage cost math: 10k fresh + 90k cached + 2k output on astra ($5 / $0.5 / $20)
  const usd = estimateUsageCostUsd(
    { input_tokens: 100_000, cached_input_tokens: 90_000, output_tokens: 2_000 },
    'codex/gpt-6.3-astra',
  );
  // 10k * 5/1M ($0.05) + 90k * 0.5/1M ($0.045) + 2k * 20/1M ($0.04) = $0.135
  assert.equal(usd, 0.135);

  // Telemetry summary + recent rows expose est_cost_usd & est_savings_usd alongside existing token metrics
  const root = makeTempDir(t, 'gempt-overhaul-usd-');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const createdAt = new Date(nowMs - 60_000).toISOString();

  // Row 1: actual usage with 90% cache hit on astra
  recordEconomistDecision(sessionsDir, {
    run_id: 'a'.repeat(32),
    session_id: 's1',
    created_at: createdAt,
    mode: 'active',
    chosen_action: 'continue',
    applied_action: 'continue',
    requested_model: 'codex/gpt-6.3-astra',
    selected_model: 'codex/gpt-6.3-astra',
    requested_effort: 'medium',
    selected_effort: 'medium',
    baseline_fresh_cost: 100_000,
    chosen_est_cost: 20_000,
    est_savings_tokens: 80_000,
    est_savings_ratio: 0.8,
  });
  updateEconomistActualUsage(sessionsDir, 'a'.repeat(32), {
    input_tokens: 100_000,
    cached_input_tokens: 90_000,
    output_tokens: 2_000,
  });

  // Row 2: estimated-only model downgrade (astra -> sol)
  recordEconomistDecision(sessionsDir, {
    run_id: 'b'.repeat(32),
    session_id: 's2',
    created_at: createdAt,
    mode: 'active',
    chosen_action: 'fresh',
    applied_action: 'fresh',
    requested_model: 'codex/gpt-6.3-astra',
    selected_model: 'codex/gpt-6.2-sol',
    requested_effort: 'high',
    selected_effort: 'low',
    baseline_fresh_cost: 20_000,
    chosen_est_cost: 6_000,
    est_savings_tokens: 14_000,
    est_savings_ratio: 0.7,
  });

  const analytics = queryEconomistAnalytics(sessionsDir, { range: '7d', nowMs });
  // Backward-compatible token fields remain intact
  assert.equal(analytics.summary.total_decisions, 2);
  assert.equal(analytics.summary.total_est_savings_tokens, 94_000);
  // Real USD fields exposed on summary and recent
  // Row 1: actual=$0.135, baseline=$0.54, savings=$0.405
  // Row 2: chosen=6000*$5/1M=$0.03, savings=14000*$5/1M=$0.07
  assert.equal(analytics.summary.est_cost_usd, 0.165);
  assert.equal(analytics.summary.est_savings_usd, 0.475);
  assert.equal(analytics.summary.total_baseline_cost_usd, 0.64);
  assert.equal(analytics.recent.find((r) => r.run_id === 'a'.repeat(32)).est_savings_usd, 0.405);
  assert.equal(analytics.recent.find((r) => r.run_id === 'b'.repeat(32)).est_savings_usd, 0.07);

  // Config override doubles astra prices -> USD summary doubles cleanly
  const analyticsOverride = queryEconomistAnalytics(sessionsDir, { range: '7d', nowMs, cfg: customCfg });
  assert.equal(analyticsOverride.summary.est_cost_usd, 0.33);
  assert.equal(analyticsOverride.summary.est_savings_usd, 0.95);

  // evaluateEconomist also surfaces est_cost_usd / est_savings_usd
  const decision = await evaluateEconomist({
    goal: 'Check simple README typo',
    access: 'inspect',
    target: { cli: 'codex', model: 'codex/gpt-6.3-astra', effort: 'high', tier: 'opus' },
    candidates: [],
    priorsBySession: new Map(),
    cfg: {
      tiers: { sonnet: { exec_model: 'codex/gpt-6.2-sol', consult_model: 'codex/gpt-6.2-sol' } },
      economist: { enabled: true, mode: 'active' },
    },
    nowMs,
  });
  assert.ok(decision.est_cost_usd > 0);
  assert.equal(decision.est_savings_usd, 0);
});
