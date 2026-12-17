import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateEconomist } from '../core/economist.mjs';
import { loadLatestHandoffPacket } from '../core/handoff-packet.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { readRun } from '../core/runs.mjs';
import { finalizeQualityGates, finalizeQualityGatesAsync } from '../core/runs-gates.mjs';
import { compactRunReceipt } from '../core/runs-io.mjs';
import { dispatchWorkflow, executeWorkflowScript, WorkflowBudgetExhaustedError } from '../core/workflow-runtime.mjs';
import { createWorkflowBudgetTracker } from '../core/workflow-budget.mjs';
import { buildWorkflowTrace, renderTraceMarkdown } from '../core/workflow-trace.mjs';
import { computeVerifyFailureFingerprint, computeWorkspaceFingerprint } from '../core/workspace-fingerprint.mjs';

const GEMPT_BIN = fileURLToPath(new URL('../bin/gempt.mjs', import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const nodeCommand = (script) => `${quote(process.execPath)} -e ${quote(script)}`;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeFixture(t, prefix = 'gempt-p2-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  const repo = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const wtDir = join(root, 'worktrees');
  const configPath = join(root, 'config.json');
  mkdirSync(repo, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'p2@example.com');
  git(repo, 'config', 'user.name', 'Phase2 Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n', 'utf8');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split: 'balanced' } }), 'utf8');
  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    GEMPT_WORKTREES_DIR: wtDir,
  };
  return { root, repo, sessionsDir, wtDir, configPath, env };
}

test('Soft budget reservations preserve the route and still count in full against the hard cap', () => {
  const budget = createWorkflowBudgetTracker({ budget_tokens: 1000, soft_threshold_ratio: 0.8 });
  const step = { kind: 'ask', model: 'claude/opus', tier: 'opus', effort: 'high' };
  for (const estimate_tokens of [800, 150]) {
    const result = budget.reserve({ ...step, estimate_tokens });
    assert.equal(result.budget_pressure, true);
    assert.equal(result.effective_tier, step.tier);
    assert.equal(result.effective_effort, step.effort);
    assert.equal(result.downgraded, false);
    assert.equal(result.reserved_tokens, estimate_tokens);
  }
  assert.throws(() => budget.reserve({ ...step, estimate_tokens: 51 }), WorkflowBudgetExhaustedError);
});

test('Phase 2.1: soft threshold warns once and leaves unpinned and pinned dispatches unchanged', async (t) => {
  const { repo, sessionsDir, configPath, env } = makeFixture(t, 'gempt-p2-soft-');
  const dispatches = [];
  const emittedEvents = [];

  const outcome = await executeWorkflowScript({
    cwd: repo,
    sessionsDir,
    configPath,
    env,
    description: 'Soft budget warning test',
    budget_tokens: 10_000,
    soft_threshold_ratio: 0.8,
    onEvent: (ev) => emittedEvents.push(ev),
    script: `
      phase('Step 1');
      const h1 = harness({ cli: 'codex', role: 'Initial' });
      await h1.run('Large initial analysis');

      phase('Step 2 Under Pressure');
      const unpinned = harness({ cli: 'codex', role: 'UnpinnedFollowup' });
      await unpinned.run('Small unpinned followup');

      const pinned = harness({ cli: 'codex', model: 'codex/gpt-6.3-astra', tier: 'fable', effort: 'xhigh', role: 'PinnedExpert' });
      await pinned.run('Pinned expert review');
      return budget.summary();
    `,
    dispatchRunImpl: async (dispatchArgs) => {
      dispatches.push(dispatchArgs);
      if (dispatchArgs.title === 'Initial') {
        return {
          run_id: dispatchArgs.run_id,
          session_id: 'sess-init',
          cli: 'codex',
          model: 'codex/gpt-6.2-sol',
          text: 'initial done',
          usage: { input_tokens: 6500, output_tokens: 2000 }, // 8500 / 10000 = 85% >= 80%
        };
      }
      return {
        run_id: dispatchArgs.run_id,
        session_id: `sess-${dispatches.length}`,
        cli: 'codex',
        model: dispatchArgs.model || 'codex/gpt-6.2-sol',
        text: 'ok',
        usage: { input_tokens: 200, output_tokens: 100 },
      };
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(dispatches.length, 3);

  // Step 1 ran cleanly without budget pressure
  assert.equal(dispatches[0].budget_pressure, undefined);

  // Step 2 (unpinned) received only the budget warning
  assert.equal(dispatches[1].budget_pressure, true);
  assert.equal(dispatches[1].effort, undefined);
  assert.equal(dispatches[1].reasoning_effort, undefined);
  assert.equal(dispatches[1].tier, undefined);

  // Step 3 (caller-pinned) kept exact pinned model, tier, and effort + honest log
  assert.equal(dispatches[2].budget_pressure, true);
  assert.equal(dispatches[2].model, 'codex/gpt-6.3-astra');
  assert.equal(dispatches[2].tier, 'fable');
  assert.equal(dispatches[2].effort, 'xhigh');
  assert.ok(outcome.logs.some((line) => /respecting caller-pinned/i.test(line)));

  // Soft warn live event emitted once per crossing
  const warnEvents = emittedEvents.filter((e) => e.type === 'workflow_budget_warn');
  assert.equal(warnEvents.length, 1);
  assert.equal(warnEvents[0].budget_state, 'soft_warn');
  assert.equal(outcome.budget_summary.budget_state, 'soft_warn');
  assert.equal(outcome.budget_summary.known_tokens, 9100);
  assert.equal(outcome.budget_summary.reserved_tokens, 0);

  // Economist routing preserves both routes under budget pressure
  const ecoCfg = {
    economist: { enabled: true, mode: 'active' },
    tiers: {
      sonnet: { exec_model: 'codex/gpt-6.2-sol', reasoning_effort: 'medium' },
      opus: { exec_model: 'codex/gpt-6.3-astra', reasoning_effort: 'high' },
    },
  };
  const unpinnedEco = await evaluateEconomist({
    goal: 'Refactor the entire distributed architecture across 12 modules and fix race conditions',
    access: 'change',
    workspace: 'inherit',
    budgetPressure: true,
    target: { cli: 'codex', model: 'codex/gpt-6.3-astra', effort: 'high', tier: 'opus' },
    candidates: [],
    priorsBySession: new Map(),
    cfg: ecoCfg,
  });
  assert.equal(unpinnedEco.selected_model, 'codex/gpt-6.3-astra');
  assert.equal(unpinnedEco.selected_effort, 'high');
  assert.equal(unpinnedEco.selected_tier, 'opus');

  const pinnedEco = await evaluateEconomist({
    goal: 'Refactor the entire distributed architecture across 12 modules',
    access: 'change',
    workspace: 'inherit',
    budgetPressure: true,
    explicitModel: 'codex/gpt-6.3-astra',
    explicitEffort: 'xhigh',
    target: { cli: 'codex', model: 'codex/gpt-6.3-astra', effort: 'xhigh', tier: 'fable' },
    candidates: [],
    priorsBySession: new Map(),
    cfg: ecoCfg,
  });
  assert.equal(pinnedEco.selected_model, 'codex/gpt-6.3-astra');
  assert.equal(pinnedEco.selected_effort, 'xhigh');
});

test('Phase 2.2: 100% hard cap blocks dispatch, counts ask consults, auto-persists HandoffPacket, and parallel() atomic reservation prevents overshoot', async (t) => {
  const { repo, sessionsDir, configPath, env } = makeFixture(t, 'gempt-p2-hard-');
  const events = [];
  const dispatched = [];
  const consulted = [];

  // Part A: Sequential hard cap with harness (share worktree) + ask consult pushing over 100%, blocking step 3
  let caught = null;
  try {
    await executeWorkflowScript({
      cwd: repo,
      sessionsDir,
      configPath,
      env,
      description: 'Hard cap + handoff packet test',
      budget_tokens: 2000,
      onEvent: (ev) => events.push(ev),
      script: `
        phase('Build');
        const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
        await coder.run('Write partial patch');
        const advice = await ask({ goal: 'Review partial patch' });
        log('Advice:', advice);
        phase('Should Be Blocked');
        await coder.run('Never should launch');
      `,
      dispatchRunImpl: async (dispatchArgs) => {
        dispatched.push(dispatchArgs);
        writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'v1\npartial-work\n', 'utf8');
        return {
          run_id: dispatchArgs.run_id,
          session_id: 'sess-wt-cap',
          cli: 'codex',
          model: 'codex/gpt-6.2-sol',
          text: 'partial patch written',
          usage: { input_tokens: 800, output_tokens: 400 }, // 1200 tokens
        };
      },
      consultImpl: async (consultArgs) => {
        consulted.push(consultArgs);
        return {
          text: 'Looks promising',
          model: 'codex/gpt-6.2-sol',
          usage: { input_tokens: 600, output_tokens: 300 }, // +900 => 2100 >= 2000 cap!
        };
      },
    });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof WorkflowBudgetExhaustedError, 'expected WorkflowBudgetExhaustedError');
  assert.equal(caught.code, 'WORKFLOW_BUDGET_EXHAUSTED');
  assert.equal(dispatched.length, 1, 'third dispatch must be blocked before launching');
  assert.equal(consulted.length, 1, 'ask consult must run and count toward budget');
  assert.equal(caught.budget_summary.budget_state, 'exhausted');
  assert.equal(caught.budget_summary.known_tokens, 2100);
  assert.equal(caught.budget_summary.reserved_tokens, 0);

  // Verify HandoffPacket auto-generated & persisted with worktree snapshot + budget_summary + reason
  assert.ok(caught.handoff_packet);
  assert.equal(caught.handoff_packet.reason, 'workflow_budget_exhausted');
  assert.equal(caught.handoff_packet.budget_summary.budget_state, 'exhausted');
  assert.equal(caught.handoff_packet.budget_summary.known_tokens, 2100);
  assert.ok(caught.handoff_packet.touched_files.some((f) => f.path === 'app.txt'));
  assert.ok(caught.handoff_packet_path && existsSync(caught.handoff_packet_path));
  const persistedPacket = loadLatestHandoffPacket(sessionsDir, { cwd: repo });
  assert.ok(persistedPacket);
  assert.equal(persistedPacket.id, caught.handoff_packet.id);
  assert.equal(persistedPacket.reason, 'workflow_budget_exhausted');

  // Verify workflow_budget_exhausted live event fired
  assert.ok(events.some((e) => e.type === 'workflow_budget_exhausted'));

  // Part B: parallel() atomic synchronous reservation prevents fan-out racing past hard cap
  const parallelDispatches = [];
  const cancelledIds = [];
  let releaseBlocker;
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });

  await assert.rejects(
    () => executeWorkflowScript({
      cwd: repo,
      sessionsDir,
      configPath,
      env,
      description: 'Parallel atomic reservation test',
      budget_tokens: 1200, // Each default run reserves ~512 tokens => max 2 can reserve, 3rd must be blocked synchronously!
      script: `
        await parallel(['t1', 't2', 't3', 't4', 't5'], (item) =>
          harness({ cli: 'codex', prompt: 'Task ' + item })
        );
      `,
      dispatchRunImpl: async (dispatchArgs) => {
        parallelDispatches.push(dispatchArgs);
        await blocker;
        return { run_id: dispatchArgs.run_id, cli: 'codex', model: 'codex/gpt-6.2-sol', text: 'done' };
      },
      interruptRunImpl: async (runId) => {
        cancelledIds.push(runId);
        releaseBlocker?.();
        return { ok: true, run_id: runId };
      },
    }),
    (err) => {
      assert.equal(err.code, 'WORKFLOW_BUDGET_EXHAUSTED');
      assert.ok(err.budget_summary.reserved_tokens > 0, 'in-flight reservations must be accounted at block time');
      assert.ok(err.budget_summary.reserved_tokens <= 1200, 'atomic reservations must never exceed budget_tokens');
      assert.equal(err.trace.budget_summary.reserved_tokens, 0, 'in-flight sibling reservations must drain to 0 after parallel() budget exhaustion');
      assert.equal(err.trace.budget_summary.reserved_usd, 0, 'in-flight sibling USD reservations must drain to 0 after parallel() budget exhaustion');
      assert.ok(err.handoff_packet);
      return true;
    },
  );

  assert.ok(
    parallelDispatches.length >= 1 && parallelDispatches.length <= 3,
    `expected 1..3 dispatches before atomic cap block (5 items), got ${parallelDispatches.length}`,
  );
  assert.equal(cancelledIds.length, parallelDispatches.length, 'in-flight siblings should be cancelled on hard cap');

  // Part C: parallel() fail-fast cancellation drains sibling reservations to 0 before snapshotting budget_summary
  let releaseSibling;
  const siblingGate = new Promise((resolve) => { releaseSibling = resolve; });
  await assert.rejects(
    () => executeWorkflowScript({
      cwd: repo,
      sessionsDir,
      configPath,
      env,
      description: 'Parallel fail-fast drain test',
      budget_tokens: 10_000,
      budget_usd: 5,
      script: `
        await parallel(['slow', 'fail'], async (item) => {
          if (item === 'slow') return harness({ cli: 'codex', prompt: 'Slow sibling task' });
          throw new Error('sibling boom');
        });
      `,
      dispatchRunImpl: async (_dispatchArgs, dispatchOpts) => {
        if (dispatchOpts?.signal) {
          dispatchOpts.signal.addEventListener('abort', () => releaseSibling?.(), { once: true });
        }
        await siblingGate;
        throw new Error('cancelled sibling');
      },
      interruptRunImpl: async (runId) => {
        releaseSibling?.();
        return { ok: true, run_id: runId };
      },
    }),
    (err) => {
      assert.match(err.message, /sibling boom/);
      assert.equal(err.budget_summary.reserved_tokens, 0);
      assert.equal(err.budget_summary.reserved_usd, 0);
      assert.equal(err.trace.budget_summary.reserved_tokens, 0);
      assert.equal(err.trace.budget_summary.reserved_usd, 0);
      return true;
    },
  );
});

test('Phase 2.3: honest 3-bucket accounting (never folding missing/unpriced to 0) and workflow-trace completeness for ask + merge + publish_receipt', async (t) => {
  const { repo, sessionsDir, configPath, env } = makeFixture(t, 'gempt-p2-trace-');

  const outcome = await executeWorkflowScript({
    cwd: repo,
    sessionsDir,
    configPath,
    env,
    description: 'Trace completeness + honest accounting',
    script: `
      phase('Investigate & Consult');
      const known = harness({ cli: 'codex', role: 'KnownRunner', model: 'codex/gpt-6.2-sol' });
      await known.run('Analyze repo');
      const noUsage = harness({ cli: 'codex', role: 'SilentRunner' });
      await noUsage.run('Step without usage telemetry');
      await ask({ goal: 'Consult custom local model', model: 'custom/mystery-local-9b' });

      phase('Patch & Merge');
      const coder = harness({ cli: 'codex', role: 'Patcher', workspace: 'share', model: 'codex/gpt-6.2-sol' });
      await coder.run('Apply fix');
      const merged = await merge(coder, { verify_cmd: 'echo verify-pass' });
      return { receipt_id: merged.receipt_id, status: merged.publish_receipt.status };
    `,
    dispatchRunImpl: async (dispatchArgs) => {
      if (dispatchArgs.title === 'KnownRunner') {
        return {
          run_id: dispatchArgs.run_id,
          cli: 'codex',
          model: 'codex/gpt-6.2-sol',
          text: 'analysis',
          usage: { input_tokens: 1000, output_tokens: 500 },
        };
      }
      if (dispatchArgs.title === 'SilentRunner') {
        return {
          run_id: dispatchArgs.run_id,
          cli: 'codex',
          model: 'codex/gpt-6.2-sol',
          text: 'silent',
          usage: null, // missing usage!
        };
      }
      writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'v1\nfixed\n', 'utf8');
      return {
        run_id: dispatchArgs.run_id,
        cli: 'codex',
        model: 'codex/gpt-6.2-sol',
        text: 'patched',
        usage: { input_tokens: 500, output_tokens: 250 },
      };
    },
    consultImpl: async () => ({
      text: 'local advice',
      model: 'custom/mystery-local-9b',
      usage: { input_tokens: 400, output_tokens: 100 }, // usage known, pricing UNKNOWN!
    }),
  });

  assert.equal(outcome.ok, true);
  const { trace, budget_summary } = outcome;

  // Honest 3-bucket accounting checks
  assert.equal(budget_summary.usage_coverage, 'partial');
  assert.equal(budget_summary.usage_known, false);
  assert.equal(budget_summary.cost_known, false);
  assert.equal(budget_summary.unknown_usage_step_count, 2);
  assert.equal(trace.usage_coverage, 'partial');
  assert.equal(trace.usage_known, false);
  assert.equal(trace.cost_known, false);
  assert.equal(trace.unknown_usage_steps.length, 2);
  assert.ok(trace.unknown_usage_steps.some((u) => u.reason === 'missing_usage' && u.role === 'SilentRunner'));
  assert.ok(trace.unknown_usage_steps.some((u) => u.reason === 'unknown_pricing' && u.kind === 'ask'));

  // First-class ask & merge trace steps
  assert.equal(trace.asks.length, 1);
  assert.equal(trace.asks[0].kind, 'ask');
  assert.equal(trace.asks[0].usage_known, true);
  assert.equal(trace.asks[0].cost_known, false);
  assert.equal(trace.asks[0].cost_usd, null);

  assert.equal(trace.merges.length, 1);
  const mergeStep = trace.merges[0];
  assert.equal(mergeStep.kind, 'merge');
  assert.equal(mergeStep.receipt_id, outcome.result.receipt_id);
  assert.equal(mergeStep.publish_receipt.receipt_id, outcome.result.receipt_id);
  assert.equal(mergeStep.publish_receipt.status, 'verified');
  assert.match(mergeStep.publish_receipt.patch_sha256, /^[a-f0-9]{64}$/);
  assert.equal(mergeStep.publish_receipt.verify_ok, true);
  assert.equal(mergeStep.publish_receipt.authorization, 'auto');

  const md = renderTraceMarkdown(trace);
  assert.match(md, /Consult Steps \(`ask`\)/);
  assert.match(md, /Merge Steps \(`merge`\)/);
  assert.ok(md.includes(outcome.result.receipt_id), 'markdown trace must include Phase 1 receipt_id');
  assert.match(md, /partial; 2 unknown/);
  assert.match(md, /Usage Coverage.*`partial`/);
  assert.match(md, /Unknown Usage \/ Pricing Steps/);

  // All-unknown workflow must NEVER fold cost to $0.0000
  const allUnknownTrace = buildWorkflowTrace({
    workflowId: 'wf-all-unknown',
    description: 'All unknown usage',
    startedAtMs: 1000,
    finishedAtMs: 2000,
    phases: [{ name: 'Only', started_at: new Date(1000).toISOString(), runs: ['r1'] }],
    runs: [{ run_id: 'r1', cli: 'custom', model: 'custom/unknown', phase: 'Only', state: 'finished', usage: null }],
  });
  assert.equal(allUnknownTrace.usage_coverage, 'unknown');
  assert.equal(allUnknownTrace.usage_known, false);
  assert.equal(allUnknownTrace.cost_known, false);
  assert.equal(allUnknownTrace.total_cost_usd, null);
  const unknownMd = renderTraceMarkdown(allUnknownTrace);
  assert.match(unknownMd, /\*\*Est\. Cost\*\*: unknown/);
  assert.doesNotMatch(unknownMd, /\*\*Est\. Cost\*\*: \$0\.0000/);
});

test('Phase 2.4: runs-gates early-stops on repeated identical verify failure fingerprint and NEVER false-triggers when workspace, error, or git state differs', async (t) => {
  const { root, repo } = makeFixture(t, 'gempt-p2-antistall-');

  // Sanity-check volatile normalization strips timestamps, PIDs, temp paths, durations
  const fpA = computeVerifyFailureFingerprint({
    command: 'npm  test',
    cwd: repo,
    exitCode: 1,
    output: '2026-12-15T15:00:01.123Z pid=1111 FAIL /tmp/run-aaa/foo.test.js (123ms)\nAssertionError: expected 1 to equal 2',
  });
  const fpB = computeVerifyFailureFingerprint({
    command: 'npm test',
    cwd: repo,
    exitCode: 1,
    output: '2026-12-15T15:00:09.999Z pid=9999 FAIL /tmp/run-zzz/foo.test.js (842ms)\nAssertionError: expected 1 to equal 2',
  });
  assert.ok(fpA.workspace_fingerprint);
  assert.equal(fpA.fingerprint, fpB.fingerprint);

  // Positive test (sync): unchanged workspace + identical normalized failure => stops early at attempt 2 instead of burning max_verify_retries=3
  const counterFile = join(root, 'counter.txt');
  writeFileSync(counterFile, '0', 'utf8');
  let retryCalls = 0;
  const earlyRecord = {
    run_id: 'a'.repeat(32),
    session_id: 'exec-early',
    cwd: repo,
    state: 'finished',
    verify_cmd: nodeCommand(`
      const fs = require('fs');
      const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;
      fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
      console.error('2026-12-15T15:00:0' + n + 'Z pid=' + (1000 + n) + ' FAIL (' + (n * 100) + 'ms)\\nAssertionError: broken invariant');
      process.exit(1);
    `),
    max_verify_retries: 3,
    progress: {},
  };
  const stopped = finalizeQualityGates(structuredClone(earlyRecord), {
    retryTurn(cur) {
      retryCalls += 1;
      return { ...cur, state: 'finished' }; // no workspace change!
    },
  });
  assert.equal(stopped.state, 'failed');
  assert.equal(stopped.early_stop, true);
  assert.equal(stopped.early_stop_reason, 'repeated_verify_failure');
  assert.equal(stopped.verify_attempts, 2);
  assert.equal(retryCalls, 1, 'should stop after 1 repair retry instead of burning all 3');
  assert.match(stopped.verify_failure_fingerprint, /^[a-f0-9]{64}$/);
  const receipt = compactRunReceipt(stopped);
  assert.equal(receipt.early_stop, true);
  assert.equal(receipt.early_stop_reason, 'repeated_verify_failure');
  assert.equal(receipt.verify_failure_fingerprint, stopped.verify_failure_fingerprint);

  // Positive test (async): same behavior in finalizeQualityGatesAsync
  writeFileSync(counterFile, '0', 'utf8');
  let asyncRetryCalls = 0;
  const stoppedAsync = await finalizeQualityGatesAsync(structuredClone(earlyRecord), {
    async retryTurn(cur) {
      asyncRetryCalls += 1;
      return { ...cur, state: 'finished' };
    },
  });
  assert.equal(stoppedAsync.early_stop, true);
  assert.equal(stoppedAsync.early_stop_reason, 'repeated_verify_failure');
  assert.equal(stoppedAsync.verify_attempts, 2);
  assert.equal(asyncRetryCalls, 1);

  // Negative test 1: agent edits workspace between retries => MUST NOT early-stop even if verify error is identical
  writeFileSync(counterFile, '0', 'utf8');
  let editRetryCalls = 0;
  const editedResult = finalizeQualityGates(structuredClone(earlyRecord), {
    retryTurn(cur) {
      editRetryCalls += 1;
      writeFileSync(join(repo, 'app.txt'), `v1\nattempt-${editRetryCalls}\n`, 'utf8');
      return { ...cur, state: 'finished' };
    },
  });
  assert.equal(editedResult.early_stop, undefined);
  assert.equal(editRetryCalls, 3, 'must run all 3 repair retries when workspace changes');
  assert.equal(editedResult.verify_attempts, 4);

  // Negative test 2: error message meaningfully changes => MUST NOT early-stop even when workspace is unchanged
  writeFileSync(counterFile, '0', 'utf8');
  let diffErrRetries = 0;
  const changingErrRecord = {
    run_id: 'b'.repeat(32),
    session_id: 'exec-diff-err',
    cwd: repo,
    state: 'finished',
    verify_cmd: nodeCommand(`
      const fs = require('fs');
      const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;
      fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
      const msgs = ['TypeError: x is undefined', 'ReferenceError: y is not defined', 'RangeError: out of bounds', 'SyntaxError: unexpected token'];
      console.error(msgs[n - 1] || 'other');
      process.exit(1);
    `),
    max_verify_retries: 2,
    progress: {},
  };
  const diffErrResult = finalizeQualityGates(changingErrRecord, {
    retryTurn(cur) {
      diffErrRetries += 1;
      return { ...cur, state: 'finished' };
    },
  });
  assert.equal(diffErrResult.early_stop, undefined);
  assert.equal(diffErrRetries, 2, 'must not early-stop when normalized error changes');
  assert.equal(diffErrResult.verify_attempts, 3);

  // Negative test 3: non-git directory => workspace fingerprint is null => MUST NOT early-stop
  const nonGitDir = join(root, 'plain-dir');
  mkdirSync(nonGitDir, { recursive: true });
  assert.equal(computeWorkspaceFingerprint(nonGitDir), null);
  let nonGitRetries = 0;
  const nonGitResult = finalizeQualityGates({
    run_id: 'c'.repeat(32),
    session_id: 'exec-nongit',
    cwd: nonGitDir,
    state: 'finished',
    verify_cmd: nodeCommand('console.error("constant error"); process.exit(1)'),
    max_verify_retries: 2,
    progress: {},
  }, {
    retryTurn(cur) {
      nonGitRetries += 1;
      return { ...cur, state: 'finished' };
    },
  });
  assert.equal(nonGitResult.early_stop, undefined);
  assert.equal(nonGitRetries, 2);
});

test('Phase 2.5: refine() emits non-fatal refine_no_diff_streak advisory on patch-producing worktree without killing loop, and skips inspect-only handles', async (t) => {
  const { repo, sessionsDir, configPath, env } = makeFixture(t, 'gempt-p2-refine-');
  const events = [];
  let coderCalls = 0;

  const outcome = await executeWorkflowScript({
    cwd: repo,
    sessionsDir,
    configPath,
    env,
    description: 'Refine advisory streak test',
    onEvent: (ev) => events.push(ev),
    script: `
      phase('Refine Patch');
      const coder = harness({ cli: 'codex', role: 'Patcher', workspace: 'share' });
      await coder.run('Initial write');
      const refined = await refine(coder, {
        maxRounds: 3,
        evaluator: async (_h, ctx) => {
          if (ctx.round < 3) return { verdict: 'revise', summary: 'Still needs fix', feedback: 'Fix round ' + ctx.round };
          return { verdict: 'pass', summary: 'Fixed on round 3', feedback: '' };
        },
      });

      phase('Refine Inspect Only');
      const reader = harness({ cli: 'codex', role: 'Reader', access: 'inspect' });
      await reader.run('Analyze');
      const inspectRefined = await refine(reader, {
        maxRounds: 2,
        evaluator: async (_h, ctx) => ({ verdict: ctx.round === 2 ? 'pass' : 'revise', summary: 'ok', feedback: '' }),
      });

      return {
        rounds: refined.rounds,
        passed: refined.passed,
        no_diff_streak: refined.no_diff_streak,
        advisories: refined.advisories,
        inspectAdvisories: inspectRefined.advisories,
      };
    `,
    dispatchRunImpl: async (dispatchArgs) => {
      if (dispatchArgs.title === 'Patcher') {
        coderCalls += 1;
        if (coderCalls === 1) {
          writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'v1\ninitial\n', 'utf8');
        } else if (coderCalls === 2) {
          // Intentionally produce NO workspace diff between round 1 and round 2!
        } else if (coderCalls === 3) {
          // Make a real change before round 3 so loop completes cleanly!
          writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'v1\nfinal-fix\n', 'utf8');
        }
      }
      return {
        run_id: dispatchArgs.run_id,
        cli: 'codex',
        model: 'codex/gpt-6.2-sol',
        text: 'turn done',
        usage: { input_tokens: 100, output_tokens: 50 },
      };
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.rounds, 3, 'refine must NOT auto-kill the loop');
  assert.equal(outcome.result.passed, true);
  assert.equal(outcome.result.no_diff_streak, 2);
  assert.equal(outcome.result.advisories.length, 1);
  assert.equal(outcome.result.advisories[0].type, 'refine_no_diff_streak');
  assert.equal(outcome.result.advisories[0].round, 2);
  assert.equal(outcome.result.advisories[0].streak, 2);
  assert.equal(outcome.result.inspectAdvisories.length, 0, 'inspect-only handle must not trigger patch no-diff streak');

  const streakEvents = events.filter((e) => e.type === 'refine_no_diff_streak');
  assert.equal(streakEvents.length, 1);
  assert.ok(outcome.logs.some((line) => /refine_no_diff_streak/.test(line)));
});

test('Phase 2.6: MCP args passthrough, workflow-worker subprocess, and CLI --budget-usd / --budget-tokens plumbing', async (t) => {
  const { repo, sessionsDir, configPath, env } = makeFixture(t, 'gempt-p2-cli-');

  // Verify MCP tool schema preserves open workflow args object without bloating frozen schema prefix
  const swarmTool = TOOLS.find((tool) => tool.name === 'gpt_swarm');
  assert.equal(swarmTool.inputSchema.properties.args.additionalProperties, true);

  // Verify real subprocess via handleTool passes budget options cleanly through workflow args
  const mcpRes = await handleTool('gpt_swarm', {
    action: 'workflow',
    cwd: repo,
    description: 'Subprocess budget pass',
    args: {
      budget_usd: 1.5,
      budget_tokens: 50_000,
      soft_threshold_ratio: 0.75,
    },
    wait_sec: 10,
    script: `
      phase('Check');
      return budget.summary();
    `,
  }, env);
  const mcpPayload = JSON.parse(mcpRes.content[0].text);
  assert.equal(mcpPayload.ok, true);
  assert.equal(mcpPayload.budget_summary.budget_usd, 1.5);
  assert.equal(mcpPayload.budget_summary.budget_tokens, 50_000);
  assert.equal(mcpPayload.budget_summary.soft_threshold_ratio, 0.75);
  const storedRun = readRun(mcpPayload.run_id, sessionsDir, { readonly: true });
  assert.equal(storedRun.budget_summary.budget_usd, 1.5);

  // Verify CLI gempt workflow run --budget-usd --budget-tokens --wait-sec 10 --json
  const cliOut = JSON.parse(execFileSync(process.execPath, [
    GEMPT_BIN, 'workflow', 'run',
    '--script', 'phase("CLI"); return budget.summary();',
    '--cwd', repo,
    '--budget-usd', '2.25',
    '--budget-tokens', '12345',
    '--wait-sec', '10',
    '--json',
  ], { cwd: repo, env, encoding: 'utf8' }));
  assert.equal(cliOut.ok, true);
  assert.equal(cliOut.budget_summary.budget_usd, 2.25);
  assert.equal(cliOut.budget_summary.budget_tokens, 12345);

  // Verify subprocess hard-cap exhaustion persists handoff_packet + events.jsonl on run record
  const exhaustedRes = await dispatchWorkflow({
    cwd: repo,
    description: 'Subprocess exhausted cap',
    budget_tokens: 100, // too small for even 1 default harness reservation (~512)
    wait_sec: 10,
    script: `
      phase('TooExpensive');
      await harness({ cli: 'codex', prompt: 'Try to run beyond tiny cap' });
    `,
  }, { configPath, sessionsDir, env });
  assert.equal(exhaustedRes.ok, false);
  assert.equal(exhaustedRes.state, 'failed');
  assert.equal(exhaustedRes.error_code, 'WORKFLOW_BUDGET_EXHAUSTED');
  assert.equal(exhaustedRes.budget_summary.budget_state, 'exhausted');
  assert.equal(exhaustedRes.handoff_packet.reason, 'workflow_budget_exhausted');
  assert.ok(exhaustedRes.handoff_packet_path && existsSync(exhaustedRes.handoff_packet_path));

  const eventsFile = join(sessionsDir, 'runs', exhaustedRes.run_id, 'events.jsonl');
  assert.ok(existsSync(eventsFile));
  const journalLines = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(journalLines.some((ev) => ev.type === 'workflow_budget_exhausted'));
});
