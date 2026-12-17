import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_ECONOMIST,
  DEFAULT_UTILITY,
  editAdvancedSettings,
  getEconomistConfig,
  loadConfig,
  normalizeConfig,
} from '../core/config.mjs';
import {
  applyObservationMasking,
  classifyWithUtilityModel,
  evaluateEconomist,
  scoreEconomistActions,
} from '../core/economist.mjs';
import {
  ensureEconomistTelemetrySchema,
  queryEconomistAnalytics,
  recordEconomistDecision,
  updateEconomistActualUsage,
} from '../core/economist-telemetry.mjs';
import { openDatabaseSync } from '../core/sqlite.mjs';
import { CircuitBreaker, modelBreakerKey } from '../core/runners/circuit-breaker.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools/execution-tools.mjs';
import { dispatchRun } from '../core/runs.mjs';
import { saveRun } from '../core/runs-io.mjs';
import { saveSession } from '../magpie_plugin/lib/tools/session.mjs';

function makeTempDir(t, prefix = 'gempt-econ-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return dir;
}

function makeBaseCfg(overrides = {}) {
  return {
    version: 1,
    routing_policy: {
      default_tier: 'opus',
      work_split: 'balanced',
      excluded_models: [],
    },
    tiers: {
      sonnet: {
        consult_model: 'codex/gpt-6.2-sol',
        exec_model: 'codex/gpt-6.2-sol',
        reasoning_effort: 'medium',
        fallback_models: [],
      },
      opus: {
        consult_model: 'codex/gpt-6.2-astra',
        exec_model: 'codex/gpt-6.2-astra',
        reasoning_effort: 'medium',
        fallback_models: [],
      },
      fable: {
        consult_model: 'codex/gpt-6.2-astra',
        exec_model: 'codex/gpt-6.2-astra',
        reasoning_effort: 'xhigh',
        fallback_models: [],
      },
    },
    utility: {
      ...DEFAULT_UTILITY,
      model: 'westlake-a/deepseek-flash',
      use_as_classifier: false,
    },
    economist: {
      ...DEFAULT_ECONOMIST,
    },
    ...overrides,
  };
}

function makeSessionAndRun({
  runId = 'a'.repeat(32),
  sessionId = 'exec-sess-1',
  hostId = 'conv-1',
  cwd = '/tmp/econ-repo',
  state = 'finished',
  cli = 'codex',
  model = 'codex/gpt-6.2-astra',
  access = 'change',
  sandbox = 'workspace-write',
  contextTokens = 25_000,
  cacheHitRatio = 0.94,
  finishedAtMs,
  canFork = true,
  canResume = true,
  turns = null,
  error = null,
  commands = null,
} = {}) {
  const inputTokens = 100_000;
  const cachedTokens = Math.round(inputTokens * cacheHitRatio);
  const finishedIso = new Date(finishedAtMs).toISOString();
  const session = {
    mode: 'exec',
    session_id: sessionId,
    host_conversation_id: hostId,
    cwd,
    cli,
    model,
    gateway: 'http://127.0.0.1:3425',
    access,
    sandbox,
    native_session_id: `thread-${runId.slice(0, 8)}`,
    codex_thread_id: `thread-${runId.slice(0, 8)}`,
    runtime_capabilities: { resume: canResume, fork: canFork },
    turns: turns || [
      { role: 'user', content: '## Goal\nFix parser edge case in lexer' },
      { role: 'assistant', content: 'Fixed lexer token boundary and verified unit tests.' },
    ],
    turn_details: {
      1: {
        run_id: runId,
        host_conversation_id: hostId,
        context_tokens: contextTokens,
        usage: {
          input_tokens: inputTokens,
          cached_input_tokens: cachedTokens,
          output_tokens: 2000,
          total_tokens: inputTokens + 2000,
        },
      },
    },
  };
  const run = {
    run_id: runId,
    session_id: sessionId,
    host_conversation_id: hostId,
    cwd,
    state,
    cli,
    model,
    finished_at: finishedIso,
    updated_at: finishedIso,
    created_at: new Date(finishedAtMs - 10_000).toISOString(),
    native_session_id: session.native_session_id,
    codex_thread_id: session.codex_thread_id,
    ...(error ? { error } : {}),
    ...(commands ? { result: { commands } } : {}),
  };
  return { session, run };
}

test('config defaults, backward compatibility, validation, and example template', (t) => {
  assert.equal(DEFAULT_UTILITY.use_as_classifier, false);
  assert.deepEqual(DEFAULT_ECONOMIST, {
    enabled: true,
    mode: 'active',
    warm_ttl_sec: 300,
    compact_threshold_tokens: 60_000,
    hard_context_limit: 120_000,
    cache_read_discount: 0.10,
    classifier_timeout_ms: 3000,
  });

  // Backward compatibility when economist is absent from legacy config files
  const legacy = { version: 1, utility: { model: 'auto/deepseek-v4.1-flash' } };
  assert.deepEqual(getEconomistConfig(legacy), DEFAULT_ECONOMIST);
  const normalized = normalizeConfig(legacy);
  assert.deepEqual(normalized.economist, DEFAULT_ECONOMIST);
  assert.equal(normalized.utility.use_as_classifier, false);

  const dir = makeTempDir(t);
  const cfgPath = join(dir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify(legacy));
  const loaded = loadConfig(cfgPath);
  assert.deepEqual(loaded.economist, DEFAULT_ECONOMIST);
  assert.equal(loaded.utility.use_as_classifier, false);

  // Validation via editAdvancedSettings
  const okUtil = editAdvancedSettings({ data: legacy }, 'utility', { use_as_classifier: true });
  assert.equal(okUtil.next.utility.use_as_classifier, true);
  const badUtil = editAdvancedSettings({ data: legacy }, 'utility', { use_as_classifier: 'yes' });
  assert.equal(badUtil.ok, false);

  const okEcon = editAdvancedSettings({ data: legacy }, 'economist', {
    mode: 'shadow',
    warm_ttl_sec: 180,
    compact_threshold_tokens: 50_000,
    hard_context_limit: 100_000,
  });
  assert.equal(okEcon.next.economist.mode, 'shadow');
  assert.equal(okEcon.next.economist.warm_ttl_sec, 180);
  assert.equal(editAdvancedSettings({ data: legacy }, 'economist', { mode: 'invalid' }).ok, false);
  assert.equal(editAdvancedSettings({ data: legacy }, 'economist', { warm_ttl_sec: -1 }).ok, false);
  assert.equal(editAdvancedSettings({ data: legacy }, 'economist', { compact_threshold_tokens: 0 }).ok, false);

  // Example config template matches defaults
  const templatePath = new URL('../templates/gempt.config.example.json', import.meta.url);
  const example = JSON.parse(readFileSync(templatePath, 'utf8'));
  assert.equal(example.utility.use_as_classifier, undefined);
  assert.equal(example.economist.enabled, true);
  assert.equal(example.economist.mode, 'active');
  assert.equal(example.economist.warm_ttl_sec, 300);
});

test('applyObservationMasking strips verbose stdout and preserves goals, files, failures, and last finding within maxBytes', () => {
  const hugeNoise = 'NOISE_LINE '.repeat(600);
  const turns = [
    {
      role: 'user',
      content: `## Goal\nImplement cache-aware session economist\n\n## Preloaded Files\n\`\`\`text\n${hugeNoise}\n\`\`\``,
      touched_files: ['core/economist.mjs'],
    },
    {
      role: 'assistant',
      content: `Running checks:\n\`\`\`bash\n${hugeNoise}\n\`\`\`\nFinding: need to guard rollback checkpoints in core/runs.mjs.`,
    },
  ];
  const commands = [
    { command: 'cat big.log', exit_code: 0, output: hugeNoise },
    { command: 'node --test tests/test_economist.mjs', exit_code: 1, output: `prefix noise ${'x'.repeat(300)} FAIL: expected fork got fresh` },
  ];

  const masked = applyObservationMasking(turns, commands, {
    maxBytes: 4096,
    changedFiles: ['core/config.mjs'],
    touchedFiles: ['core/economist.mjs', 'core/economist-telemetry.mjs'],
  });
  assert.ok(Buffer.byteLength(masked, 'utf8') <= 4096);
  assert.match(masked, /Implement cache-aware session economist/);
  assert.match(masked, /core\/config\.mjs/);
  assert.match(masked, /core\/economist\.mjs/);
  assert.match(masked, /exit_code=1/);
  assert.match(masked, /FAIL: expected fork got fresh/);
  assert.match(masked, /need to guard rollback checkpoints/);
  assert.equal(masked.includes('NOISE_LINE NOISE_LINE NOISE_LINE'), false);

  // Tight UTF-8 byte cap with multi-byte CJK characters
  const cjkMasked = applyObservationMasking([
    { role: 'user', content: '## Goal\n' + '中文测试目标'.repeat(100) },
    { role: 'assistant', content: '中文结论'.repeat(100) },
  ], [], { maxBytes: 256 });
  assert.ok(Buffer.byteLength(cjkMasked, 'utf8') <= 256);
});

test('Economist cost equation selects continue, fork (including failure/interrupt rollback), compact, and fresh on the resolved route', async () => {
  const nowMs = 1_700_000_000_000;
  const cfg = makeBaseCfg();
  const target = {
    cli: 'codex',
    model: 'codex/gpt-6.2-astra',
    execModel: 'codex/gpt-6.2-astra',
    gateway: 'http://127.0.0.1:3425',
    sandbox: 'workspace-write',
    access: 'change',
    tier: 'opus',
    effort: 'medium',
    fallbackModels: [],
    unrestrictedInspect: false,
  };

  // 1. Warm continue beats fresh when cache is hot and context is moderate (25k)
  const warm = makeSessionAndRun({ finishedAtMs: nowMs - 60_000, contextTokens: 25_000, cacheHitRatio: 0.94 });
  const resContinue = await evaluateEconomist({
    goal: 'Add unit tests for the lexer edge case',
    access: 'change',
    workspace: 'inherit',
    workSplit: 'balanced',
    allowUpgrade: true,
    target,
    candidates: [warm.run],
    priorsBySession: new Map([[warm.session.session_id, warm.session]]),
    cfg,
    nowMs,
  });
  assert.equal(resContinue.chosen_action, 'continue');
  assert.equal(resContinue.applied_action, 'continue');
  assert.equal(resContinue.checkpoint_run_id, warm.run.run_id);
  assert.equal(resContinue.checkpoint_type, 'warm_continue');
  assert.ok(resContinue.est_savings_tokens > 0);

  // 2a. Worktree share auto-forks from warm checkpoint
  const resWorktreeFork = await evaluateEconomist({
    goal: 'Implement isolated worktree patch',
    access: 'change',
    workspace: 'share',
    workSplit: 'balanced',
    target,
    candidates: [makeSessionAndRun({ finishedAtMs: nowMs - 30_000, contextTokens: 15_000, cacheHitRatio: 0.94 }).run],
    priorsBySession: new Map([[warm.session.session_id, {
      ...warm.session,
      turn_details: { 1: { ...warm.session.turn_details[1], context_tokens: 15_000 } },
    }]]),
    cfg,
    nowMs,
  });
  assert.equal(resWorktreeFork.chosen_action, 'fork');
  assert.equal(resWorktreeFork.checkpoint_type, 'worktree_fork');

  // 2b. Failure rollback checkpoint beats fresh on warm failed run
  const failed = makeSessionAndRun({
    runId: 'b'.repeat(32),
    sessionId: 'exec-failed-1',
    state: 'failed',
    finishedAtMs: nowMs - 45_000,
    contextTokens: 22_000,
    error: 'budget_guard: exceeded turn token limit',
    commands: [{ command: 'npm test', exit_code: 1, output: 'AssertionError in parser' }],
  });
  const resFailureRollback = await evaluateEconomist({
    goal: 'Resume from failure checkpoint and finish the fix',
    access: 'change',
    workspace: 'inherit',
    target,
    candidates: [failed.run],
    priorsBySession: new Map([[failed.session.session_id, failed.session]]),
    cfg,
    nowMs,
  });
  assert.equal(resFailureRollback.chosen_action, 'fork');
  assert.equal(resFailureRollback.applied_action, 'fork');
  assert.equal(resFailureRollback.checkpoint_run_id, failed.run.run_id);
  assert.equal(resFailureRollback.checkpoint_type, 'failure_rollback');
  assert.ok(resFailureRollback.masked_carryover);

  // 2c. Interrupt rollback with summary fallback when native fork is unsupported
  const interrupted = makeSessionAndRun({
    runId: 'c'.repeat(32),
    sessionId: 'exec-int-1',
    state: 'interrupted',
    finishedAtMs: nowMs - 45_000,
    contextTokens: 28_000,
    canFork: false,
    error: 'RUN_STALLED: worker stopped emitting output',
  });
  const resInterruptRollback = await evaluateEconomist({
    goal: 'Continue after stall interruption',
    access: 'change',
    workspace: 'inherit',
    target,
    candidates: [interrupted.run],
    priorsBySession: new Map([[interrupted.session.session_id, interrupted.session]]),
    cfg,
    nowMs,
  });
  assert.equal(resInterruptRollback.chosen_action, 'fork');
  assert.equal(resInterruptRollback.checkpoint_run_id, interrupted.run.run_id);
  assert.equal(resInterruptRollback.checkpoint_type, 'interrupt_rollback');
  assert.match(resInterruptRollback.masked_carryover, /RUN_STALLED/);

  // 3. Compact selected when context >= compact_threshold_tokens (80k)
  const bloated = makeSessionAndRun({
    runId: 'd'.repeat(32),
    sessionId: 'exec-bloated-1',
    finishedAtMs: nowMs - 30_000,
    contextTokens: 80_000,
    commands: [{ command: 'cat huge.txt', exit_code: 0, output: 'x'.repeat(5000) }],
  });
  const resCompact = await evaluateEconomist({
    goal: 'Implement complex concurrency lock refactor across modules',
    access: 'change',
    workspace: 'inherit',
    target,
    candidates: [bloated.run],
    priorsBySession: new Map([[bloated.session.session_id, bloated.session]]),
    cfg,
    nowMs,
  });
  assert.equal(resCompact.chosen_action, 'compact');
  assert.equal(resCompact.applied_action, 'compact');
  assert.equal(resCompact.checkpoint_type, 'observation_masked_compact');
  assert.ok(resCompact.masked_carryover);
  assert.ok(Buffer.byteLength(resCompact.masked_carryover, 'utf8') <= 4096);

  // A cheap fallback, a trivial inspection and soft pressure must never change the route.
  for (const budgetPressure of [false, true]) {
    const fresh = await evaluateEconomist({
      goal: 'Check simple README typo',
      access: 'inspect',
      target: { ...target, effort: 'xhigh', fallbackModels: ['codex/gpt-6.2-sol'] },
      cfg,
      nowMs,
      budgetPressure,
    });
    assert.equal(fresh.chosen_action, 'fresh');
    assert.equal(fresh.selected_model, target.model);
    assert.equal(fresh.selected_effort, 'xhigh');
    assert.equal(fresh.selected_tier, target.tier);
    assert.equal(fresh.est_savings_tokens, 0);
  }

  // Respects sharedBreaker open circuit on Sol
  const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 60_000, now: () => nowMs });
  breaker.recordQuotaLimit(modelBreakerKey('codex/gpt-6.2-sol'), '429 rate limit');
  const resBreaker = await evaluateEconomist({
    goal: 'Simple typo check',
    access: 'inspect',
    target: { ...target, effort: 'high' },
    candidates: [],
    priorsBySession: new Map(),
    cfg,
    nowMs,
    sharedBreaker: breaker,
  });
  assert.equal(resBreaker.selected_model, 'codex/gpt-6.2-astra');
  assert.equal(resBreaker.selected_effort, 'high');

  // Respects explicitModel / explicitEffort pins
  const resPinned = await evaluateEconomist({
    goal: 'Simple typo check',
    access: 'inspect',
    explicitModel: true,
    explicitEffort: true,
    target: { ...target, effort: 'high' },
    candidates: [],
    priorsBySession: new Map(),
    cfg,
    nowMs,
  });
  assert.equal(resPinned.selected_model, 'codex/gpt-6.2-astra');
  assert.equal(resPinned.selected_effort, 'high');
});

test('Economist respects off/opt-out and shadow modes', async () => {
  const nowMs = Date.now();
  const bloated = makeSessionAndRun({ finishedAtMs: nowMs - 30_000, contextTokens: 80_000 });
  const target = {
    cli: 'codex',
    model: 'codex/gpt-6.2-astra',
    execModel: 'codex/gpt-6.2-astra',
    gateway: 'http://127.0.0.1:3425',
    sandbox: 'workspace-write',
    access: 'change',
    tier: 'opus',
    effort: 'medium',
  };

  // Mode: off / enabled: false -> baseline evaluateSessionLifecycle (continue at 80k < 120k)
  const resOff = await evaluateEconomist({
    goal: 'Continue work',
    access: 'change',
    workspace: 'inherit',
    target,
    candidates: [bloated.run],
    priorsBySession: new Map([[bloated.session.session_id, bloated.session]]),
    cfg: makeBaseCfg({ economist: { ...DEFAULT_ECONOMIST, enabled: false } }),
    nowMs,
  });
  assert.equal(resOff.mode, 'off');
  assert.equal(resOff.applied_action, 'continue');
  assert.equal(resOff.chosen_action, 'continue');
  assert.equal(resOff.reason, 'economist_disabled');

  // Mode: shadow -> recommends compact (chosen_action) while applying baseline continue (applied_action)
  const resShadow = await evaluateEconomist({
    goal: 'Continue work',
    access: 'change',
    workspace: 'inherit',
    target,
    candidates: [bloated.run],
    priorsBySession: new Map([[bloated.session.session_id, bloated.session]]),
    cfg: makeBaseCfg({ economist: { ...DEFAULT_ECONOMIST, mode: 'shadow' } }),
    nowMs,
  });
  assert.equal(resShadow.mode, 'shadow');
  assert.equal(resShadow.chosen_action, 'compact');
  assert.equal(resShadow.applied_action, 'continue');
  assert.equal(resShadow.masked_carryover, null);
  assert.equal(resShadow.selected_model, 'codex/gpt-6.2-astra');
});

test('legacy use_as_classifier never invokes a utility model or the gateway', async (t) => {
  const baseInput = {
    goal: 'Check config schema',
    access: 'inspect',
    workspace: 'inherit',
    target: { cli: 'codex', model: 'codex/gpt-6.2-astra', effort: 'high', tier: 'opus' },
    candidates: [],
    priorsBySession: new Map(),
  };

  // Default disabled: classifier never invoked
  let calls = 0;
  const resDefault = await evaluateEconomist(
    { ...baseInput, cfg: makeBaseCfg() },
    { classifierImpl: async () => { calls += 1; return { complexity: 'low', route_hint: 'fresh' }; } },
  );
  assert.equal(calls, 0);
  assert.equal(resDefault.classifier.enabled, false);
  assert.equal(resDefault.classifier.used, false);

  const server = createServer((_req, res) => {
    calls += 1;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const cfgEnabled = makeBaseCfg({
    magpie: { base_url: `http://127.0.0.1:${port}`, api_key: 'local-test' },
    utility: { model: 'westlake-a/deepseek-flash', api_mode: 'chat', reasoning_effort: 'low', use_as_classifier: true },
  });
  const resMockedHttp = await evaluateEconomist({ ...baseInput, cfg: cfgEnabled });
  const disabled = { enabled: false, used: false, fallback: false, model: null, latency_ms: null, hint: null };
  assert.deepEqual(resMockedHttp.classifier, disabled);
  assert.deepEqual(await classifyWithUtilityModel({ cfg: cfgEnabled }, { classifierImpl: () => calls++ }), disabled);
  assert.equal(calls, 0);
});

test('economist-telemetry records decisions, updates actual usage, queries analytics, and no-ops safely when disabled', (t) => {
  const sessionsDir = makeTempDir(t, 'gempt-econ-tel-');
  const nowMs = Date.now();
  const run1 = '1'.repeat(32);
  const run2 = '2'.repeat(32);

  // Idempotent schema creation
  const db = openDatabaseSync(join(sessionsDir, 'runs.sqlite'));
  try {
    assert.equal(ensureEconomistTelemetrySchema(db), true);
    assert.equal(ensureEconomistTelemetrySchema(db), true);
  } finally {
    db.close();
  }

  const r1 = recordEconomistDecision(sessionsDir, {
    run_id: run1,
    session_id: 'exec-1',
    host_conversation_id: 'host-a',
    created_at: new Date(nowMs - 60_000).toISOString(),
    mode: 'active',
    chosen_action: 'continue',
    applied_action: 'continue',
    reason: 'warm_reuse',
    requested_model: 'codex/gpt-6.2-astra',
    selected_model: 'codex/gpt-6.2-astra',
    requested_effort: 'medium',
    selected_effort: 'medium',
    baseline_fresh_cost: 20_000,
    chosen_est_cost: 12_000,
    est_savings_tokens: 8_000,
    est_savings_ratio: 0.4,
    classifier: { used: false, fallback: false, model: null, latency_ms: null },
    candidates: [{ action: 'continue', feasible: true, est_cost: 12_000 }],
  });
  assert.equal(r1.ok, true);

  const r2 = recordEconomistDecision(sessionsDir, {
    run_id: run2,
    session_id: 'exec-2',
    host_conversation_id: 'host-b',
    created_at: new Date(nowMs - 30_000).toISOString(),
    mode: 'shadow',
    chosen_action: 'compact',
    applied_action: 'continue',
    reason: 'context_above_compact_threshold',
    requested_model: 'codex/gpt-6.2-astra',
    selected_model: 'codex/gpt-6.2-astra',
    baseline_fresh_cost: 25_000,
    chosen_est_cost: 15_000,
    est_savings_tokens: 10_000,
    est_savings_ratio: 0.4,
    classifier: { used: true, fallback: false, model: 'westlake-a/deepseek-flash', latency_ms: 42 },
  });
  assert.equal(r2.ok, true);

  // Backfill actual usage
  const upd = updateEconomistActualUsage(sessionsDir, run1, {
    input_tokens: 50_000,
    cached_input_tokens: 45_000,
    output_tokens: 1_500,
  });
  assert.equal(upd.ok, true);

  // Non-existent run_id no-ops safely returning null
  assert.equal(updateEconomistActualUsage(sessionsDir, 'f'.repeat(32), { input_tokens: 100 }), null);

  const all = queryEconomistAnalytics(sessionsDir, { range: '7d', nowMs });
  assert.equal(all.summary.total_decisions, 2);
  assert.equal(all.summary.by_action.continue, 2);
  assert.equal(all.summary.by_mode.active, 1);
  assert.equal(all.summary.by_mode.shadow, 1);
  assert.equal(all.summary.total_est_savings_tokens, 18_000);
  assert.equal(all.summary.total_actual_cached_tokens, 45_000);
  assert.equal(all.summary.total_actual_fresh_tokens, 6_500);
  assert.equal(all.summary.avg_cache_hit_ratio, 0.9);
  assert.equal(all.summary.classifier_calls, 1);
  assert.equal(all.recent.length, 2);

  const hostOnly = queryEconomistAnalytics(sessionsDir, { range: '7d', hostConversationId: 'host-b', nowMs });
  assert.equal(hostOnly.summary.total_decisions, 1);
  assert.equal(hostOnly.recent[0].run_id, run2);

  // Disabled SQLite index no-ops safely
  const prevDisable = process.env.GEMPT_DISABLE_RUN_INDEX;
  process.env.GEMPT_DISABLE_RUN_INDEX = '1';
  t.after(() => {
    if (prevDisable === undefined) delete process.env.GEMPT_DISABLE_RUN_INDEX;
    else process.env.GEMPT_DISABLE_RUN_INDEX = prevDisable;
  });
  assert.equal(recordEconomistDecision(sessionsDir, { run_id: '3'.repeat(32) }), null);
  assert.equal(updateEconomistActualUsage(sessionsDir, run1, { input_tokens: 10 }), null);
  const empty = queryEconomistAnalytics(sessionsDir, { range: '7d', nowMs });
  assert.equal(empty.summary.total_decisions, 0);
  assert.deepEqual(empty.recent, []);
});

test('execution-tools injects masked_carryover on compact/fallback fork, routes active model/effort, and creates no swarm.sqlite on solo run', async (t) => {
  const root = makeTempDir(t, 'gempt-econ-exec-');
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const fakeClaude = join(root, 'claude');
  const capturedArgsFile = join(root, 'captured-prompt.txt');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) {
  console.log('--effort --output-format --input-format --include-partial-messages');
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  let content = line;
  try { content = JSON.parse(line)?.message?.content || line; } catch {}
  writeFileSync(${JSON.stringify(capturedArgsFile)}, String(content));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: 'done',
    is_error: false,
    session_id: 'claude-sess-1',
    usage: { input_tokens: 100, cache_read_input_tokens: 60, output_tokens: 20 },
  }));
  rl.close();
  process.exit(0);
}
`, { mode: 0o755 });

  const cfgWithClaude = makeBaseCfg({
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    tiers: {
      sonnet: { consult_model: 'claude/sonnet', exec_model: 'claude/sonnet', reasoning_effort: 'medium' },
      opus: { consult_model: 'claude/opus', exec_model: 'claude/opus', reasoning_effort: 'high' },
    },
  });
  writeFileSync(configPath, JSON.stringify(cfgWithClaude));

  // 1. Compact action injects masked_carryover and preserves resolveGptTarget tier/model/effort
  const runId = 'e'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  const runFile = join(runDir, 'state.json');
  mkdirSync(runDir, { recursive: true });
  saveRun(runFile, { run_id: runId, session_id: 'exec-compact-1', state: 'running', cwd, source: 'magpie_exec' }, { sessionsDir, index: false });

  const tools = createExecutionTools({
    configPath,
    sessionsDir,
    options: { exec: true },
    execRunFile: runFile,
    newExecSession: 'exec-compact-1',
    economistDecision: {
      mode: 'active',
      chosen_action: 'compact',
      applied_action: 'compact',
      reason: 'context_above_compact_threshold',
      selected_model: 'claude/sonnet',
      selected_effort: 'low',
      selected_tier: 'sonnet',
      masked_carryover: '## Compacted Session Carryover\n- Key files: src/parser.mjs\n- Last assistant finding: guard token EOF',
    },
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir },
  });

  const out = await tools.exec.execute({
    goal: 'Finish EOF parser guard',
    cwd,
    cli: 'claude',
    run_id: runId,
    host_conversation_id: 'conv-solo',
  });

  const sentPrompt = readFileSync(capturedArgsFile, 'utf8');
  assert.match(sentPrompt, /Compacted Session Carryover/);
  assert.match(sentPrompt, /guard token EOF/);
  assert.equal(out.model, 'claude/opus');
  assert.equal(out.reasoning_effort, 'high');
  assert.equal(out.tier, 'opus');
  assert.equal(out.effective_route.source, 'auto_effort');
  assert.equal(existsSync(join(sessionsDir, 'swarm.sqlite')), false);

  // 1b. Ignore all three overrides in a pre-upgrade worker packet.
  const runIdFresh = 'd'.repeat(32);
  const runDirFresh = join(sessionsDir, 'runs', runIdFresh);
  const runFileFresh = join(runDirFresh, 'state.json');
  mkdirSync(runDirFresh, { recursive: true });
  saveRun(runFileFresh, { run_id: runIdFresh, session_id: 'exec-fresh-1', state: 'running', cwd, source: 'magpie_exec' }, { sessionsDir, index: false });

  const toolsFresh = createExecutionTools({
    configPath,
    sessionsDir,
    options: { exec: true },
    execRunFile: runFileFresh,
    newExecSession: 'exec-fresh-1',
    economistDecision: {
      mode: 'active',
      chosen_action: 'fresh',
      applied_action: 'fresh',
      reason: 'fresh_cheaper_model_and_effort',
      selected_model: 'claude/sonnet',
      selected_effort: 'low',
      selected_tier: 'sonnet',
    },
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir },
  });

  const outFresh = await toolsFresh.exec.execute({
    goal: 'Diagnose a distributed architecture deadlock',
    cwd,
    cli: 'claude',
    access: 'inspect',
    run_id: runIdFresh,
    host_conversation_id: 'conv-solo',
  });
  assert.equal(outFresh.model, 'claude/opus');
  assert.equal(outFresh.reasoning_effort, 'high');
  assert.equal(outFresh.tier, 'opus');
  assert.equal(outFresh.effective_route.source, 'auto_effort');
  assert.equal(existsSync(join(sessionsDir, 'swarm.sqlite')), false);

  // 2. Summary-fallback fork injects masked_carryover when !nativeFork, and respects pinned model/effort
  const runId2 = 'f'.repeat(32);
  const runDir2 = join(sessionsDir, 'runs', runId2);
  const runFile2 = join(runDir2, 'state.json');
  mkdirSync(runDir2, { recursive: true });
  saveRun(runFile2, { run_id: runId2, session_id: 'exec-fork-fallback', state: 'running', cwd, source: 'magpie_exec' }, { sessionsDir, index: false });

  const toolsFork = createExecutionTools({
    configPath,
    sessionsDir,
    options: { exec: true },
    execRunFile: runFile2,
    newExecSession: 'exec-fork-fallback',
    economistDecision: {
      mode: 'active',
      chosen_action: 'fork',
      applied_action: 'fork',
      checkpoint_type: 'failure_rollback',
      selected_model: 'claude/sonnet',
      selected_effort: 'low',
      selected_tier: 'sonnet',
      masked_carryover: '## Compacted Session Carryover\n- Prior interruption/failure: budget_guard',
    },
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir },
  });

  const outPinned = await toolsFork.exec.execute({
    goal: 'Recover from failure rollback',
    cwd,
    cli: 'claude',
    model: 'claude/opus',
    reasoning_effort: 'high',
    run_id: runId2,
    host_conversation_id: 'conv-solo',
  });

  const sentForkPrompt = readFileSync(capturedArgsFile, 'utf8');
  assert.match(sentForkPrompt, /budget_guard/);
  assert.equal(outPinned.model, 'claude/opus');
  assert.equal(outPinned.reasoning_effort, 'high');
  assert.equal(outPinned.effective_route.source, 'explicit_model');
  assert.equal(existsSync(join(sessionsDir, 'swarm.sqlite')), false);
});

test('warm 8k/45k/60k sessions without cached_input_tokens prefer continue, and explicit gemini_family pins pairing', async (t) => {
  const nowMs = Date.now();
  const cfg = makeBaseCfg({
    routing_policy: {
      default_tier: 'sonnet',
      work_split: 'balanced',
      mcp_effort: 'xhigh',
      pairings: { hydrogen: 'claude/opus' },
    },
  });
  const solTarget = {
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    execModel: 'codex/gpt-6.2-sol',
    gateway: 'http://127.0.0.1:3425',
    sandbox: 'workspace-write',
    access: 'change',
    tier: 'sonnet',
    effort: 'medium',
    fallbackModels: [],
  };

  for (const tokens of [8_000, 45_000, 60_000]) {
    const { session, run } = makeSessionAndRun({
      runId: '9'.repeat(32),
      sessionId: `exec-warm-${tokens}`,
      model: 'codex/gpt-6.2-sol',
      contextTokens: tokens,
      cacheHitRatio: 0, // simulate initial cold turn or unreported cached_input_tokens
      finishedAtMs: nowMs - 30_000,
    });
    const decision = await evaluateEconomist({
      goal: 'Hold this turn as lead',
      access: 'inspect',
      workspace: 'inherit',
      workSplit: 'balanced',
      allowUpgrade: true,
      target: solTarget,
      candidates: [run],
      priorsBySession: new Map([[session.session_id, session]]),
      cfg,
      nowMs,
    });
    assert.equal(decision.chosen_action, 'continue', `expected continue for ${tokens} tokens, got ${decision.chosen_action}`);
    assert.equal(decision.applied_action, 'continue');
  }

  // explicitFamily prevents Economist from downgrading paired model/effort
  const familyDecision = await evaluateEconomist({
    goal: 'Check simple README typo',
    access: 'inspect',
    explicitFamily: 'hydrogen',
    target: {
      cli: 'codex',
      model: 'custom-provider/worker-v2',
      execModel: 'custom-provider/worker-v2',
      tier: 'paired:hydrogen',
      effort: 'xhigh',
    },
    candidates: [],
    priorsBySession: new Map(),
    cfg,
    nowMs,
  });
  assert.equal(familyDecision.selected_model, 'custom-provider/worker-v2');
  assert.equal(familyDecision.selected_effort, 'xhigh');

  // execution-tools also treats args.gemini_family as callerPinned
  const root = makeTempDir(t, 'gempt-econ-family-');
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const fakeClaude = join(root, 'claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv.includes('--help')) { console.log('--effort --output-format --input-format --include-partial-messages'); process.exit(0); }
const rl = createInterface({ input: process.stdin });
for await (const _line of rl) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', is_error: false, session_id: 'c1' }));
  rl.close(); process.exit(0);
}
`, { mode: 0o755 });
  writeFileSync(configPath, JSON.stringify({
    ...cfg,
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
  }));
  const runId = '7'.repeat(32);
  const runDir = join(sessionsDir, 'runs', runId);
  const runFile = join(runDir, 'state.json');
  mkdirSync(runDir, { recursive: true });
  saveRun(runFile, { run_id: runId, session_id: 'exec-family-pin', state: 'running', cwd, source: 'magpie_exec' }, { sessionsDir, index: false });

  const tools = createExecutionTools({
    configPath,
    sessionsDir,
    options: { exec: true },
    execRunFile: runFile,
    newExecSession: 'exec-family-pin',
    economistDecision: {
      mode: 'active',
      chosen_action: 'fresh',
      applied_action: 'fresh',
      reason: 'fresh_cheaper_model_and_effort',
      selected_model: 'claude/sonnet',
      selected_effort: 'low',
      selected_tier: 'sonnet',
    },
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir },
  });
  const out = await tools.exec.execute({
    goal: 'Inspect paired family',
    cwd,
    cli: 'claude',
    gemini_family: 'hydrogen',
    access: 'inspect',
    run_id: runId,
  });
  assert.equal(out.model, 'claude/opus');
  assert.equal(out.tier, 'paired:hydrogen');
  assert.equal(out.reasoning_effort, 'xhigh');
});

test('explicit session_id consumes priorsBySession when candidates is empty and handles target=null safely', async () => {
  const nowMs = Date.now();
  const { session } = makeSessionAndRun({
    runId: '5'.repeat(32),
    sessionId: 'exec-explicit-prior',
    contextTokens: 35_000,
    cacheHitRatio: 0.92,
    finishedAtMs: nowMs - 30_000,
  });
  session.updated_at = new Date(nowMs - 30_000).toISOString();

  const decision = await evaluateEconomist({
    goal: 'Resume explicit session',
    explicitSessionId: session.session_id,
    target: { cli: 'codex', model: 'codex/gpt-6.2-astra', effort: 'medium', tier: 'opus' },
    candidates: [],
    priorsBySession: new Map([[session.session_id, session]]),
    cfg: makeBaseCfg(),
    nowMs,
  });
  assert.equal(decision.chosen_action, 'continue');
  assert.equal(decision.applied_action, 'continue');
  assert.equal(decision.checkpoint_run_id, '5'.repeat(32));
  assert.ok(decision.chosen_est_cost > 0);
  assert.ok(decision.est_savings_tokens > 0);

  // target=null falls back cleanly without throwing
  const nullTargetRes = await evaluateEconomist({
    goal: 'Check status',
    access: 'inspect',
    target: null,
    candidates: [],
    priorsBySession: new Map(),
    cfg: makeBaseCfg(),
    nowMs,
  });
  assert.equal(nullTargetRes.chosen_action, 'fresh');
  assert.equal(nullTargetRes.applied_action, 'fresh');
  assert.ok(Number.isFinite(nullTargetRes.chosen_est_cost));
});

test('dispatchRun end-to-end executes Economist decisions for compact, continue, fork, fresh, and target=null fallback', async (t) => {
  const root = makeTempDir(t, 'gempt-econ-e2e-');
  const cwd = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const fakeClaude = join(root, 'claude');
  writeFileSync(fakeClaude, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const cfg = makeBaseCfg({
    execution: { default_cli: 'claude', cli_paths: { claude: fakeClaude } },
    routing_policy: { default_tier: 'opus', work_split: 'balanced', excluded_models: [] },
    tiers: {
      sonnet: { consult_model: 'claude/sonnet-flash', exec_model: 'claude/sonnet-flash', reasoning_effort: 'medium', fallback_models: [] },
      opus: { consult_model: 'claude/opus', exec_model: 'claude/opus', reasoning_effort: 'high', fallback_models: [] },
    },
  });
  writeFileSync(configPath, JSON.stringify(cfg));

  const packets = [];
  const launchDetachedImpl = async (_exe, args) => {
    const packetArg = args[args.indexOf('--packet') + 1];
    packets.push(JSON.parse(readFileSync(packetArg, 'utf8')));
    return { pid: process.pid, unref() {} };
  };
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_EXEC_POOL: '1' };
  const baseOpts = { configPath, sessionsDir, env, launchDetachedImpl, returnRecord: true };

  // 1. Fresh (no prior candidates) on inspect task keeps Opus and its auto effort
  const freshRun = await dispatchRun({
    goal: 'Check simple README typo',
    cwd,
    access: 'inspect',
    cli: 'claude',
    host_conversation_id: 'host-fresh',
    background: true,
  }, baseOpts);
  assert.equal(freshRun.economist_decision.applied_action, 'fresh');
  assert.equal(freshRun.economist_decision.selected_model, 'claude/opus');
  assert.equal(freshRun.economist_decision.selected_effort, 'low');
  assert.equal(packets.at(-1).host.economistDecision.applied_action, 'fresh');

  // 2. Continue on warm 25k finished run
  const nowMs = Date.now();
  const warm = makeSessionAndRun({
    runId: 'a'.repeat(32),
    sessionId: 'exec-e2e-warm',
    hostId: 'host-continue',
    cwd,
    cli: 'claude',
    model: 'claude/opus',
    contextTokens: 25_000,
    finishedAtMs: nowMs - 20_000,
  });
  warm.run.source = 'magpie_exec';
  const warmDir = join(sessionsDir, 'runs', warm.run.run_id);
  mkdirSync(warmDir, { recursive: true });
  saveSession(sessionsDir, warm.session);
  saveRun(join(warmDir, 'state.json'), warm.run, { sessionsDir });

  const contRun = await dispatchRun({
    goal: 'Continue implementing feature',
    cwd,
    access: 'change',
    cli: 'claude',
    host_conversation_id: 'host-continue',
    background: true,
  }, baseOpts);
  assert.equal(contRun.economist_decision.applied_action, 'continue');
  assert.equal(contRun.session_id, warm.session.session_id);
  assert.equal(packets.at(-1).args.session_id, warm.session.session_id);

  // 3. Compact on bloated 80k warm run -> allocates new session_id + masked_carryover
  const bloated = makeSessionAndRun({
    runId: 'b'.repeat(32),
    sessionId: 'exec-e2e-bloated',
    hostId: 'host-compact',
    cwd,
    cli: 'claude',
    model: 'claude/opus',
    contextTokens: 80_000,
    finishedAtMs: nowMs - 20_000,
  });
  bloated.run.source = 'magpie_exec';
  const bloatedDir = join(sessionsDir, 'runs', bloated.run.run_id);
  mkdirSync(bloatedDir, { recursive: true });
  saveSession(sessionsDir, bloated.session);
  saveRun(join(bloatedDir, 'state.json'), bloated.run, { sessionsDir });

  const compactRun = await dispatchRun({
    goal: 'Refactor lock scheduler',
    cwd,
    access: 'change',
    cli: 'claude',
    host_conversation_id: 'host-compact',
    background: true,
  }, baseOpts);
  assert.equal(compactRun.economist_decision.applied_action, 'compact');
  assert.notEqual(compactRun.session_id, bloated.session.session_id);
  assert.ok(compactRun.economist_decision.masked_carryover);
  assert.equal(packets.at(-1).args.session_id, undefined);
  assert.ok(packets.at(-1).host.economistDecision.masked_carryover);

  // 4. Fork (failure_rollback) on warm failed run
  const failed = makeSessionAndRun({
    runId: 'c'.repeat(32),
    sessionId: 'exec-e2e-failed',
    hostId: 'host-fork',
    cwd,
    cli: 'claude',
    model: 'claude/opus',
    state: 'failed',
    contextTokens: 20_000,
    finishedAtMs: nowMs - 20_000,
    error: 'budget_guard: exceeded turn token limit',
  });
  failed.run.source = 'magpie_exec';
  const failedDir = join(sessionsDir, 'runs', failed.run.run_id);
  mkdirSync(failedDir, { recursive: true });
  saveSession(sessionsDir, failed.session);
  saveRun(join(failedDir, 'state.json'), failed.run, { sessionsDir });

  const forkRun = await dispatchRun({
    goal: 'Recover from failure checkpoint',
    cwd,
    access: 'change',
    cli: 'claude',
    host_conversation_id: 'host-fork',
    background: true,
  }, baseOpts);
  assert.equal(forkRun.economist_decision.applied_action, 'fork');
  assert.equal(forkRun.economist_decision.checkpoint_type, 'failure_rollback');
  assert.equal(forkRun.economist_decision.checkpoint_run_id, failed.run.run_id);
  assert.ok(packets.at(-1).host.swarmFork || packets.at(-1).host.economistDecision.masked_carryover);

  // 5. target === null fallback in dispatchRun (when configured CLI is unavailable so warmExecTarget returns null)
  const badCliCfgPath = join(configDir, 'bad-cli-config.json');
  writeFileSync(badCliCfgPath, JSON.stringify({
    ...cfg,
    execution: { default_cli: 'claude', cli_paths: { claude: join(root, 'missing-claude') } },
  }));
  const fallbackRun = await dispatchRun({
    goal: 'Handle missing target gracefully',
    cwd,
    access: 'inspect',
    host_conversation_id: 'host-null-target',
    background: true,
  }, { ...baseOpts, configPath: badCliCfgPath, env: { ...env, GEMPT_CONFIG: badCliCfgPath } });
  assert.equal(fallbackRun.economist_decision.applied_action, 'fresh');

  // Verify shadow telemetry recorded all 5 dispatches
  const analytics = queryEconomistAnalytics(sessionsDir, { range: '7d' });
  assert.equal(analytics.summary.total_decisions, 5);
});
