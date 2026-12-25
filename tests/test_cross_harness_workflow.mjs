import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkWorkSplitDispatch } from '../core/config.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { interruptRun, readRun } from '../core/runs.mjs';
import { dispatchWorkflow, executeWorkflowScript } from '../core/workflow-runtime.mjs';
import {
  buildSchemaPromptInstruction,
  extractJsonForSchema,
  parseAndValidateSchemaOutput,
  SchemaValidationError,
  validateJsonSchema,
} from '../core/workflow-schema.mjs';

function makeTempDir(prefix = 'gempt-wf-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@gempt.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'GemPT Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'app.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('workflow-schema: validates JSON Schema and extracts tagged/fenced/balanced/plain payloads', () => {
  const objSchema = {
    type: 'object',
    properties: {
      approved: { type: 'boolean' },
      blockers: { type: 'array', items: { type: 'string' } },
      score: { type: 'integer', minimum: 0, maximum: 10 },
    },
    required: ['approved', 'blockers'],
    additionalProperties: false,
  };

  assert.equal(validateJsonSchema({ approved: true, blockers: [], score: 9 }, objSchema).valid, true);
  const bad = validateJsonSchema({ approved: 'yes', blockers: [123], extra: 1 }, objSchema);
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 3);

  const tagged = 'Thinking...\n<gempt_result_json>{"approved":false,"blockers":["fix race"]}</gempt_result_json>';
  assert.deepEqual(parseAndValidateSchemaOutput(tagged, objSchema), { approved: false, blockers: ['fix race'] });

  const fenced = 'Here is my verdict:\n```json\n{"approved": true, "blockers": []}\n```';
  assert.deepEqual(parseAndValidateSchemaOutput(fenced, objSchema), { approved: true, blockers: [] });

  // Regression: trailing citation [1] or outer prose braces must not defeat a valid payload.
  const withCitation = 'Verdict: {"approved": true, "blockers": []} [1]';
  assert.deepEqual(parseAndValidateSchemaOutput(withCitation, objSchema), { approved: true, blockers: [] });
  const nestedInProse = '{note: {"approved": false, "blockers": ["nested"]}}';
  assert.deepEqual(parseAndValidateSchemaOutput(nestedInProse, objSchema), { approved: false, blockers: ['nested'] });

  // Plain-string enum & unknown type rejection
  assert.equal(parseAndValidateSchemaOutput('yes', { type: 'string', enum: ['yes', 'no'] }), 'yes');
  assert.equal(validateJsonSchema('anything', { type: 'not_a_real_type' }).valid, false);

  assert.equal(parseAndValidateSchemaOutput('Plain free-form summary', { type: 'string' }), 'Plain free-form summary');
  assert.equal(extractJsonForSchema('prefix {"a":1} suffix {"a":2}', { type: 'object' }).value.a, 2);

  assert.throws(() => parseAndValidateSchemaOutput('no json here', objSchema), SchemaValidationError);
  assert.match(buildSchemaPromptInstruction(objSchema, { nativeEnforced: false }), /<gempt_result_json>/);
  assert.doesNotMatch(buildSchemaPromptInstruction(objSchema, { nativeEnforced: true }), /<gempt_result_json>/);
});

test('workflow-runtime: executes dynamic dual-harness ping-pong loop with native output_schema and multi-turn session reuse', async () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    const dispatches = [];
    let reviewRound = 0;

    const script = `
      phase('Plan & Critique');
      const [planA, planB] = await parallel([
        harness({ cli: 'codex', access: 'inspect', prompt: 'Plan A', schema: { type: 'string' } }),
        harness({ cli: 'claude', access: 'inspect', prompt: 'Plan B', schema: { type: 'string' } }),
      ]);
      const mergedPlan = await ask({ goal: 'Merge: ' + planA + ' + ' + planB });
      log('Merged plan:', mergedPlan);

      phase('Ping-Pong');
      const coder = harness({ cli: 'codex', role: 'Builder' });
      const reviewer = harness({ cli: 'claude', role: 'Reviewer', access: 'inspect' });
      await coder.run('Implement ' + mergedPlan);
      let finalVerdict = null;
      for (let i = 0; i < 3; i++) {
        finalVerdict = await reviewer.run('Review round ' + (i + 1), {
          type: 'object',
          properties: { approved: { type: 'boolean' }, blockers: { type: 'array', items: { type: 'string' } } },
          required: ['approved', 'blockers'],
        });
        if (finalVerdict.approved) break;
        await coder.run('Fix: ' + finalVerdict.blockers.join(', '));
      }
      print('DONE');
      return { approved: finalVerdict.approved, coderTurns: coder.turnCount, coderSession: coder.sessionId };
    `;

    const res = await executeWorkflowScript({
      script,
      cwd: dir,
      description: 'Dual-harness ping-pong',
      dispatchRunImpl: async (dispatchArgs) => {
        dispatches.push(dispatchArgs);
        if (dispatchArgs.cli === 'claude' && dispatchArgs.goal.startsWith('Review round')) {
          reviewRound += 1;
          const payload = reviewRound === 1
            ? { approved: false, blockers: ['handle edge case'] }
            : { approved: true, blockers: [] };
          return {
            run_id: dispatchArgs.run_id,
            session_id: dispatchArgs.session_id,
            cli: 'claude',
            text: JSON.stringify(payload),
          };
        }
        return {
          run_id: dispatchArgs.run_id,
          session_id: dispatchArgs.session_id || `exec-${dispatchArgs.run_id.slice(0, 8)}`,
          cli: dispatchArgs.cli || 'codex',
          text: `ok:${dispatchArgs.cli}:${dispatchArgs.goal.slice(0, 20)}`,
        };
      },
      consultImpl: async (consultArgs) => ({ text: `SYNTH(${consultArgs.goal.slice(0, 12)})` }),
    });

    assert.equal(res.ok, true);
    assert.equal(res.output, 'DONE');
    assert.equal(res.result.approved, true);
    assert.equal(res.result.coderTurns, 2);
    assert.equal(res.phases.length, 2);
    assert.equal(res.phases[0].name, 'Plan & Critique');
    assert.equal(res.phases[1].name, 'Ping-Pong');

    // Verify native output_schema passed for object schema on claude, omitted for string schema on codex/claude.
    const reviewCalls = dispatches.filter((d) => d.cli === 'claude' && d.goal.startsWith('Review round'));
    assert.equal(reviewCalls.length, 2);
    assert.equal(reviewCalls[0].output_schema?.type, 'object');
    const planCalls = dispatches.filter((d) => d.goal.startsWith('Plan '));
    assert.equal(planCalls.length, 2);
    assert.equal(planCalls[0].output_schema, undefined);

    // Verify Turn 1 omits session_id (no fabricated wf-* resume) and Turn 2 reuses returned exec-* session_id.
    const coderCalls = dispatches.filter((d) => d.title === 'Builder');
    assert.equal(coderCalls.length, 2);
    assert.equal(coderCalls[0].session_id, undefined);
    assert.match(coderCalls[1].session_id, /^exec-/);
    assert.equal(res.result.coderSession, coderCalls[1].session_id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workflow-runtime: Tier 3 schema fallback automatically runs 1-turn hot-session repair on malformed non-native CLI output', async () => {
  const dir = makeTempDir();
  try {
    const calls = [];
    const res = await executeWorkflowScript({
      script: `
        return await harness({
          cli: 'codex',
          access: 'inspect',
          prompt: 'Return module count',
          schema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] },
        });
      `,
      cwd: dir,
      dispatchRunImpl: async (dispatchArgs) => {
        calls.push(dispatchArgs);
        if (calls.length === 1) {
          return { run_id: dispatchArgs.run_id, session_id: 'exec-repair-1', cli: 'codex', text: 'There are 7 modules.' };
        }
        return {
          run_id: dispatchArgs.run_id,
          session_id: dispatchArgs.session_id,
          cli: 'codex',
          text: '<gempt_result_json>{"count": 7}</gempt_result_json>',
        };
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.result, { count: 7 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].session_id, undefined);
    assert.equal(calls[0].output_schema?.type, 'object');
    assert.equal(calls[1].session_id, 'exec-repair-1'); // hot-session repair adopts Turn 1 session_id
    assert.equal(calls[1].output_schema, undefined); // repair clears native output_schema so tags do not conflict
    assert.equal(calls[1].access, 'inspect');
    assert.match(calls[1].goal, /did not match the required JSON Schema/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workflow-runtime: parallel() enforces fail-fast cancellation of sibling runs and reports accurate script line numbers', async () => {
  const dir = makeTempDir();
  try {
    const interrupted = [];
    let releaseSlow;
    const slowWait = new Promise((resolve) => { releaseSlow = resolve; });

    await assert.rejects(
      () => executeWorkflowScript({
        script: `
          const items = ['fast-fail', 'slow-sibling'];
          await parallel(items, (item) => harness({ cli: 'codex', prompt: item, schema: { type: 'string' } }));
        `,
        cwd: dir,
        dispatchRunImpl: async (dispatchArgs) => {
          if (dispatchArgs.goal.startsWith('fast-fail')) {
            await new Promise((r) => setTimeout(r, 20));
            throw new Error('boom from branch 1');
          }
          await slowWait;
          return { run_id: dispatchArgs.run_id, session_id: dispatchArgs.session_id, cli: 'codex', text: 'slow' };
        },
        interruptRunImpl: async (runId) => {
          interrupted.push(runId);
          releaseSlow?.();
          return { ok: true, run_id: runId };
        },
      }),
      /line \d+:\d+: boom from branch 1/,
    );

    assert.equal(interrupted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workflow-runtime: real Git share worktree isolation, git.diff, handoff(), merge() with verify rollback, and ephemeral cleanup', async () => {
  const repoDir = makeTempDir('gempt-wf-repo-');
  const sessionsDir = makeTempDir('gempt-wf-sess-');
  const wtRoot = makeTempDir('gempt-wf-wt-');
  const env = { ...process.env, GEMPT_WORKTREES_DIR: wtRoot };

  try {
    initGitRepo(repoDir);
    let capturedWorktree = null;
    let handoffPrompt = '';

    // 1. Successful merge + automatic cleanup of ephemeral worktree
    const okRes = await executeWorkflowScript({
      script: `
        const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
        await coder.run('Write change');
        const diff = git.diff(coder);
        const pkt = handoff(coder, { next_steps: ['verify change'], reason: 'reviewer_takeover' });
        const merged = await merge(coder, { verify_cmd: 'test -f app.txt' });
        return {
          worktree: coder.worktree,
          diffHasV2: diff.text.includes('v2'),
          handoffPrompt: String(pkt),
          handoffPacket: pkt.packet,
          mergedOk: merged.ok,
        };
      `,
      cwd: repoDir,
      root: repoDir,
      sessionsDir,
      env,
      dispatchRunImpl: async (dispatchArgs, dispatchOpts) => {
        capturedWorktree = dispatchArgs.cwd;
        assert.equal(dispatchOpts.workflowParent.worktreePath, dispatchArgs.cwd);
        assert.equal(dispatchOpts.workflowParent.sourceCwd, repoDir);
        writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'v1\nv2\n', 'utf8');
        return { run_id: dispatchArgs.run_id, session_id: 'exec-wt-1', cli: 'codex', model: 'gpt-5', text: 'updated app.txt' };
      },
    });

    assert.equal(okRes.result.diffHasV2, true);
    assert.equal(okRes.result.mergedOk, true);
    assert.equal(okRes.result.handoffPacket.from_cli, 'codex');
    assert.equal(okRes.result.handoffPacket.from_worker, 'Builder');
    assert.equal(okRes.result.handoffPacket.session_id, 'exec-wt-1');
    assert.ok(okRes.result.handoffPacket.key_decisions.some((d) => d.includes('verify change')));
    assert.ok(okRes.result.handoffPacket.open_risks.some((r) => r.includes('reviewer_takeover')));
    handoffPrompt = okRes.result.handoffPrompt;
    assert.match(handoffPrompt, /updated app\.txt/);
    assert.equal(readFileSync(join(repoDir, 'app.txt'), 'utf8'), 'v1\nv2\n');
    // Ephemeral worktree cleaned up automatically on workflow end!
    assert.equal(existsSync(capturedWorktree), false);

    // Commit part 1 result so part 2 starts from a clean HEAD before testing verify_cmd rollback.
    execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'part1'], { cwd: repoDir, stdio: 'ignore' });

    // 2. Failed verify_cmd rolls back primary repo cleanly
    await assert.rejects(
      () => executeWorkflowScript({
        script: `
          const coder = harness({ cli: 'codex', workspace: 'share' });
          await coder.run('Break app');
          await merge(coder, { verify_cmd: 'exit 1' });
        `,
        cwd: repoDir,
        sessionsDir,
        env,
        dispatchRunImpl: async (dispatchArgs) => {
          writeFileSync(join(dispatchArgs.cwd, 'app.txt'), 'BROKEN\n', 'utf8');
          return { run_id: dispatchArgs.run_id, session_id: dispatchArgs.session_id, cli: 'codex', text: 'broke it' };
        },
      }),
      /Merge verification failed and was rolled back/,
    );
    assert.equal(readFileSync(join(repoDir, 'app.txt'), 'utf8'), 'v1\nv2\n');

    // 3. Circular / BigInt return values sanitize cleanly without crashing workflow completion
    const circularRes = await executeWorkflowScript({
      script: `
        const obj = { count: 42n };
        obj.self = obj;
        return obj;
      `,
      cwd: repoDir,
      sessionsDir,
      env,
    });
    assert.equal(circularRes.ok, true);
    assert.deepEqual(circularRes.result, { count: '42', self: '[Circular]' });
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
    rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('dispatchWorkflow + workflow-worker subprocess + gpt_swarm(action="workflow") MCP + work-split policy', async () => {
  const dir = makeTempDir('gempt-wf-e2e-');
  const sessionsDir = makeTempDir('gempt-wf-e2e-sess-');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ routing_policy: { work_split: 'balanced' } }), 'utf8');

  try {
    // Verify schema exposure without adding extra top-level MCP tool
    assert.equal(TOOLS.length, 6);
    const swarmTool = TOOLS.find((t) => t.name === 'gpt_swarm');
    assert.ok(swarmTool.inputSchema.properties.action.enum.includes('workflow'));

    // Policy matrix
    assert.equal(checkWorkSplitDispatch('gemini', 'gpt_swarm', { action: 'workflow' }).allowed, false);
    assert.equal(checkWorkSplitDispatch('assist', 'gpt_swarm', { action: 'workflow' }).allowed, false);
    assert.equal(checkWorkSplitDispatch('copilot', 'gpt_swarm', { action: 'workflow' }).allowed, false);
    assert.equal(checkWorkSplitDispatch('balanced', 'gpt_swarm', { action: 'workflow' }).allowed, true);
    assert.equal(checkWorkSplitDispatch('delegate', 'gpt_swarm', { action: 'workflow' }).allowed, true);
    assert.equal(checkWorkSplitDispatch('autopilot', 'gpt_swarm', { action: 'workflow' }).allowed, true);

    // Real subprocess execution through MCP handleTool with fast sync wait_sec
    const mcpRes = await handleTool('gpt_swarm', {
      action: 'workflow',
      cwd: dir,
      description: 'Subprocess smoke workflow',
      args: { nums: [2, 3, 4] },
      wait_sec: 10,
      script: `
        phase('Compute');
        const doubled = await pipeline(args.nums, async (n) => n * 2);
        log('Doubled:', doubled.join(','));
        print('SUM=' + doubled.reduce((a, b) => a + b, 0));
        return doubled;
      `,
    }, { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir });

    const payload = JSON.parse(mcpRes.content[0].text);
    assert.equal(payload.ok, true);
    assert.equal(payload.state, 'finished');
    assert.equal(payload.output, 'SUM=18');
    assert.deepEqual(payload.value, [4, 6, 8]);
    assert.equal(payload.phases[0].name, 'Compute');

    const persisted = readRun(payload.run_id, sessionsDir, { readonly: true });
    assert.equal(persisted.kind, 'workflow');
    assert.equal(persisted.state, 'finished');

    // Background launch + interruptRun cancellation test
    const bg = await dispatchWorkflow({
      cwd: dir,
      description: 'Long sleep workflow to cancel',
      wait_sec: 0,
      script: `
        phase('Wait');
        await new Promise((r) => setTimeout(r, 30000));
      `,
    }, { configPath, sessionsDir, env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir } });

    assert.equal(bg.ok, true);
    assert.ok(bg.wait_command);
    // Give worker a moment to transition to running
    await new Promise((r) => setTimeout(r, 250));
    const cancelled = await interruptRun(bg.run_id, { configPath, sessionsDir });
    assert.equal(cancelled.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
