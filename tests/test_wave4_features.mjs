import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildClaimMap, runMultiModelConsultation, synthesizeConsensus } from '../core/consensus.mjs';
import { reapDeadLocalRuns } from '../core/reaper.mjs';
import { buildRescuePlan } from '../core/rescue.mjs';
import { isInterruptedError } from '../core/run-pipeline.mjs';
import { createRunJournal } from '../core/runners/journal.mjs';
import { saveRun } from '../core/runs.mjs';
import { ensureSwarm, readBoardMessages, resolveSwarmDbPath, upsertWorker } from '../core/swarm-bus.mjs';
import { runSwarmMergeQueue } from '../core/swarm-merge-queue.mjs';
import { createSwarmTasks, updateSwarmTask } from '../core/swarm-tasks.mjs';
import { runWorktreeSetupHooks } from '../core/worktree-hooks.mjs';
import {
  discardShareWorktree, ensureShareWorktree, parseClassicMergeTreeConflicts, parseWriteTreeConflicts,
  predictWorktreeMergeConflicts, sweepDiscardedWorktrees,
} from '../core/worktrees.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'bin', 'gempt.mjs');

function makeTempDir(t, prefix = 'gempt-wave4-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Wave4 Test',
    GIT_AUTHOR_EMAIL: 'wave4@gempt.local',
    GIT_COMMITTER_NAME: 'Wave4 Test',
    GIT_COMMITTER_EMAIL: 'wave4@gempt.local',
  };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  git('init', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(join(dir, 'clean.txt'), 'alpha\n');
  git('add', 'shared.txt', 'clean.txt');
  git('commit', '-m', 'init');
  return git;
}

test('Feature 1: predictWorktreeMergeConflicts detects clean vs conflicting worktrees with zero repo mutation', async (t) => {
  const root = makeTempDir(t, 'gempt-w4-mergetree-');
  const repo = join(root, 'repo');
  const wtRoot = join(root, 'worktrees');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const env = { ...process.env, GEMPT_WORKTREES_DIR: wtRoot, GEMPT_SESSIONS_DIR: sessionsDir };
  const git = initGitRepo(repo);

  const wtClean = ensureShareWorktree(repo, 'sess-clean', env);
  const wtConflict = ensureShareWorktree(repo, 'sess-conflict', env);

  // Advance main on shared.txt so wtConflict collides on line 2.
  writeFileSync(join(repo, 'shared.txt'), 'line1\nMAIN_CHANGE\nline3\n');
  git('add', 'shared.txt');
  git('commit', '-m', 'main edits shared.txt');

  // Edit clean.txt in wtClean (no conflict) and shared.txt in wtConflict (conflict).
  writeFileSync(join(wtClean.worktree_root, 'clean.txt'), 'alpha\nbeta\n');
  writeFileSync(join(wtConflict.worktree_root, 'shared.txt'), 'line1\nWORKER_CHANGE\nline3\n');

  const statusBefore = git('status', '--porcelain');
  const cleanPred = predictWorktreeMergeConflicts(wtClean.worktree_root, repo, { env });
  const conflictPred = predictWorktreeMergeConflicts(wtConflict.worktree_root, repo, { env });
  const statusAfter = git('status', '--porcelain');

  assert.equal(statusBefore, '', 'source repo starts clean');
  assert.equal(statusAfter, '', 'predictWorktreeMergeConflicts must not mutate source repo');
  assert.equal(cleanPred.ok, true);
  assert.equal(cleanPred.has_conflicts, false);
  assert.equal(cleanPred.changed, true);
  assert.deepEqual(cleanPred.conflicts, []);
  assert.ok(cleanPred.touched_files.includes('clean.txt'));

  assert.equal(conflictPred.ok, false);
  assert.equal(conflictPred.has_conflicts, true);
  assert.ok(conflictPred.conflicts.includes('shared.txt'), `expected shared.txt conflict, got ${JSON.stringify(conflictPred)}`);

  // Refinery merge queue should reorder clean task ahead of conflicted task while preserving DAG.
  const dbPath = resolveSwarmDbPath(sessionsDir);
  const swarmId = 'sw-preflight';
  await ensureSwarm({ swarmId, title: 'Preflight Test', cwd: repo, sessionsDir });
  const created = createSwarmTasks(dbPath, swarmId, [
    { id: 'T1', title: 'Conflicted first in queue', worktree_path: wtConflict.worktree_root, owner: 'w1' },
    { id: 'T2', title: 'Clean second in queue', worktree_path: wtClean.worktree_root, owner: 'w2' },
  ]);
  assert.equal(created.tasks.length, 2);
  updateSwarmTask(dbPath, swarmId, 'T1', { status: 'review', worktree_path: wtConflict.worktree_root });
  updateSwarmTask(dbPath, swarmId, 'T2', { status: 'review', worktree_path: wtClean.worktree_root });

  const mq = await runSwarmMergeQueue({
    dbPath,
    sessionsDir,
    swarmId,
    cwd: repo,
    dryRun: true,
    postToBoard: false,
    env,
  });
  assert.ok(mq.preflight, 'merge queue returns preflight report');
  assert.equal(mq.preflight.clean_count, 1);
  assert.equal(mq.preflight.conflict_count, 1);
  assert.deepEqual(mq.preflight.conflict_task_ids, ['T1']);
  assert.equal(mq.order[0], 'T2', 'clean task T2 must be scheduled before conflicted task T1');
  assert.equal(mq.order[1], 'T1');
});

test('Feature 2: dual-side .gitignore secret guard, .worktreeinclude, symlink guard, and O(1) .discarded sweep', (t) => {
  const root = makeTempDir(t, 'gempt-w4-hooks-');
  const repo = join(root, 'repo');
  const wtRoot = join(root, 'worktrees');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const env = { ...process.env, GEMPT_WORKTREES_DIR: wtRoot, GEMPT_SESSIONS_DIR: sessionsDir };
  const git = initGitRepo(repo);

  // Add .gitignore ignoring .env.local (ignored in both) and .secret.src (only ignored in source via .git/info/exclude).
  writeFileSync(join(repo, '.gitignore'), '.env.local\n');
  writeFileSync(join(repo, '.worktreeinclude'), '.env.local\ntracked-non-ignored.txt\noutside-link.txt\n');
  writeFileSync(join(repo, 'tracked-non-ignored.txt'), 'not ignored anywhere\n');
  git('add', '.gitignore', '.worktreeinclude', 'tracked-non-ignored.txt');
  git('commit', '-m', 'add gitignore and worktreeinclude');

  // Create source-only secret + outside file symlink escape.
  writeFileSync(join(repo, '.env.local'), 'SECRET=safe-dual-ignored\n');
  const outsideFile = join(root, 'outside-secret.txt');
  writeFileSync(outsideFile, 'TOP_SECRET\n');
  symlinkSync(outsideFile, join(repo, 'outside-link.txt'));

  // Create worktree without running hooks automatically so we can inspect hook result directly.
  const wt = ensureShareWorktree(repo, 'sess-hooks', { ...env, GEMPT_WORKTREE_HOOKS: '0' });
  const hookRes = runWorktreeSetupHooks(repo, wt.worktree_root, 'sess-hooks', { env });

  assert.equal(existsSync(join(wt.worktree_root, '.env.local')), true, 'dual-ignored .env.local should be copied');
  assert.equal(existsSync(join(wt.worktree_root, 'outside-link.txt')), false, 'symlink escape must be blocked');
  assert.ok(hookRes.copied_files.includes('.env.local'));
  assert.ok(
    hookRes.blocked_files.some((b) => b.path === 'tracked-non-ignored.txt' && /not_ignored/i.test(b.reason)),
    `expected unignored file blocked in .worktreeinclude, got ${JSON.stringify(hookRes.blocked_files)}`,
  );
  assert.ok(
    hookRes.blocked_files.some((b) => b.path === 'outside-link.txt' && /escapes|symlink/i.test(b.reason)),
    `expected symlink escape blocked, got ${JSON.stringify(hookRes.blocked_files)}`,
  );

  // O(1) fast discard moves to .discarded/ and sweepDiscardedWorktrees cleans it deterministically.
  const discarded = discardShareWorktree(wt.worktree_root, repo, { fast: true, runHooks: false, sessionsDir, env });
  assert.equal(discarded.ok, true);
  assert.equal(discarded.discarded, true);
  assert.equal(existsSync(wt.worktree_root), false, 'worktree path removed immediately');
  assert.ok(discarded.staged_discard_path && discarded.staged_discard_path.includes('.discarded'));
  const swept = sweepDiscardedWorktrees(env);
  assert.equal(swept.errors, 0);
});

test('Feature 3A: reaper mass-kill circuit breaker trips when >=5 and >50% local runs look dead, and normal reap posts [worker_died]', async (t) => {
  const root = makeTempDir(t, 'gempt-w4-reaper-');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const nowIso = new Date().toISOString();

  // Case 1: 6 dead runs out of 6 local -> breaker trips, 0 reaped!
  for (let i = 0; i < 6; i++) {
    const id = `${i}`.repeat(32);
    saveRun(join(sessionsDir, 'runs', id, 'state.json'), {
      run_id: id,
      session_id: `sess-${i}`,
      state: 'running',
      pid: 999900 + i,
      started_at: nowIso,
      updated_at: nowIso,
      cwd: root,
    }, { sessionsDir });
  }
  const tripped = await reapDeadLocalRuns({
    sessionsDir,
    isAlive: () => false,
    nowMs: Date.now() + 60_000,
    reapOpenCode: false,
  });
  assert.equal(tripped.mass_kill_breaker_tripped, true, 'mass-kill breaker must trip on 6/6 dead');
  assert.equal(tripped.reaped.length, 0, 'no runs reaped when breaker trips');
  assert.equal(tripped.mass_kill_skipped, 6);

  // Case 2: 1 dead swarm worker out of 2 runs -> reaps normally and posts synthetic [worker_died] alert to Board!
  const sessions2 = join(root, 'sessions2');
  mkdirSync(sessions2, { recursive: true });
  const swarmId = 'sw-died';
  const crashedId = 'a'.repeat(32);
  const aliveId = 'b'.repeat(32);
  await ensureSwarm({ swarmId, title: 'Died Alert Test', cwd: root, sessionsDir: sessions2 });
  await upsertWorker(swarmId, { name: 'lead', role: 'worker', state: 'waiting' }, { sessionsDir: sessions2 });
  await upsertWorker(swarmId, { name: 'coder-1', role: 'worker', state: 'working', added_by: 'lead', run_id: crashedId }, { sessionsDir: sessions2 });

  saveRun(join(sessions2, 'runs', crashedId, 'state.json'), {
    run_id: crashedId,
    session_id: 'sess-crashed',
    swarm_id: swarmId,
    swarm_agent: 'coder-1',
    state: 'running',
    pid: 999991,
    started_at: nowIso,
    updated_at: nowIso,
    cwd: root,
  }, { sessionsDir: sessions2 });
  saveRun(join(sessions2, 'runs', aliveId, 'state.json'), {
    run_id: aliveId,
    session_id: 'sess-alive',
    state: 'running',
    pid: process.pid,
    started_at: nowIso,
    updated_at: nowIso,
    cwd: root,
  }, { sessionsDir: sessions2 });

  const reaped = await reapDeadLocalRuns({
    sessionsDir: sessions2,
    isAlive: (pid) => pid === process.pid,
    nowMs: Date.now() + 60_000,
    reapOpenCode: false,
  });
  assert.equal(Boolean(reaped.mass_kill_breaker_tripped), false);
  assert.equal(reaped.reaped.length, 1);
  assert.equal(reaped.reaped[0].run_id, crashedId);

  const messages = await readBoardMessages(swarmId, { since: 0, limit: 20, sessionsDir: sessions2 });
  const diedMsg = messages.find((m) => m.kind === 'alert' && /\[worker_died\]/.test(m.text));
  assert.ok(diedMsg, `expected synthetic [worker_died] alert on board, got ${JSON.stringify(messages)}`);
  assert.match(diedMsg.text, /@lead/);
  assert.match(diedMsg.text, /Worker coder-1/);
  assert.doesNotMatch(diedMsg.text, /@coder-1/, 'must not self-mention dead worker');
});

test('Feature 3B: journal tool-loop detector warns on repeat threshold, resets on file edit, and trips RUN_LOOP_DETECTED', (t) => {
  const root = makeTempDir(t, 'gempt-w4-loop-');
  const runFile = join(root, 'run-loop.json');
  saveRun(runFile, { run_id: 'run-loop', session_id: 'sess-loop', state: 'running', started_at: new Date().toISOString() });

  let guardTriggered = null;
  const journal = createRunJournal({
    runFile,
    sessionId: 'sess-loop',
    cli: 'codex',
    model: 'test-model',
    limits: { loop_warn_repeats: 3, loop_interrupt_repeats: 5 },
  });
  journal.setGuardHandler((err) => { guardTriggered = err; });

  // 3 identical failing commands -> warning, not interrupted yet.
  journal.recordCommand('cmd-1', 'npm test', 1, 'failed 1');
  journal.recordCommand('cmd-2', 'npm test', 1, 'failed 2');
  journal.recordCommand('cmd-3', 'npm test', 1, 'failed 3');
  assert.equal(guardTriggered, null);

  // Editing a file resets consecutive repeat counter!
  journal.recordFiles('edit-1', ['src/fix.mjs']);
  journal.recordCommand('cmd-4', 'npm test', 1, 'failed 4');
  journal.recordCommand('cmd-5', 'npm test', 1, 'failed 5');
  assert.equal(guardTriggered, null, 'file edit must reset identical-command loop streak');

  // Now repeat 3 more times (total 5 consecutive since reset) -> trips RUN_LOOP_DETECTED.
  journal.recordCommand('cmd-6', 'npm test', 1, 'failed 6');
  journal.recordCommand('cmd-7', 'npm test', 1, 'failed 7');
  journal.recordCommand('cmd-8', 'npm test', 1, 'failed 8');
  assert.ok(guardTriggered, 'loop guard must trigger at interrupt threshold');
  assert.equal(guardTriggered.code, 'RUN_LOOP_DETECTED');
  assert.equal(isInterruptedError(guardTriggered), true, 'RUN_LOOP_DETECTED must be treated as healthy guard interruption');
  assert.equal(journal.getGuardError()?.code, 'RUN_LOOP_DETECTED');
});

test('Feature 4A: consensus Claim Map classifies KEEP/CHALLENGE/SHIFT/EXPLORE and supports blind review labels', async () => {
  const res = await runMultiModelConsultation({
    mode: 'consensus',
    goal: 'Should we switch session persistence to WAL SQLite?',
    messages: [{ role: 'user', content: 'Evaluate WAL SQLite' }],
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
    blindReview: true,
    caller: async ({ model }) => {
      if (model === 'codex/gpt-6.2-sol') {
        return {
          text: [
            'Stance: support',
            'Confidence: high (90%)',
            'Key Points:',
            '- WAL mode enables concurrent readers without blocking writers.',
            '- Atomic commit markers simplify crash recovery.',
            'Risks / Trade-offs:',
            '- Avoid shared network NFS drives for WAL shm files.',
            'Recommendation: Enable SQLite WAL mode with busy_timeout=5000.',
          ].join('\n'),
          servedModel: model,
        };
      }
      if (model === 'claude/sonnet') {
        return {
          text: [
            'Stance: support',
            'Confidence: high (85%)',
            'Key Points:',
            '- WAL mode allows concurrent readers without blocking single writers.',
            '- Periodic passive checkpoints bound WAL file growth.',
            'Recommendation: Enable WAL mode and schedule passive checkpoints.',
          ].join('\n'),
          servedModel: model,
        };
      }
      return {
        text: [
          'Stance: oppose',
          'Confidence: medium (65%)',
          'Key Points:',
          '- WAL mode requires extra shm sidecar files on local filesystems.',
          'Risks / Trade-offs:',
          '- Shared network NFS drives can corrupt WAL shm files.',
          'Recommendation: Keep rollback journal mode for portable network folders.',
        ].join('\n'),
        servedModel: model,
      };
    },
  });

  const syn = res.synthesis;
  assert.equal(syn.blind_review, true);
  assert.deepEqual(Object.keys(syn.proposal_labels), ['Proposal A', 'Proposal B', 'Proposal C']);
  assert.ok(Array.isArray(syn.claim_map) && syn.claim_map.length >= 3);
  const tags = new Set(syn.claim_map.map((c) => c.tag));
  assert.ok(tags.has('keep'), `expected KEEP claim, got ${JSON.stringify(syn.claim_map)}`);
  assert.ok(tags.has('challenge'), `expected CHALLENGE claim, got ${JSON.stringify(syn.claim_map)}`);
  assert.ok(tags.has('shift'), `expected SHIFT claim, got ${JSON.stringify(syn.claim_map)}`);
  assert.ok(tags.has('explore'), `expected EXPLORE claim, got ${JSON.stringify(syn.claim_map)}`);

  // Blind review markdown should show Proposal A/B/C in Claim Map and hide real identities inside the reveal key.
  assert.match(syn.markdown, /### Claim Map/);
  assert.match(syn.markdown, /Proposal A/);
  assert.match(syn.markdown, /<details><summary>Blind Review Identity Key<\/summary>/);
  const beforeReveal = syn.markdown.split('<details><summary>Blind Review Identity Key</summary>')[0];
  assert.doesNotMatch(beforeReveal, /codex\/gpt-6\.2-sol/);
  assert.doesNotMatch(beforeReveal, /claude\/sonnet/);
});

test('Feature 4B: gempt rescue auto-selects latest failed run and builds validated HandoffPacket (--dry-run)', (t) => {
  const root = makeTempDir(t, 'gempt-w4-rescue-');
  const repo = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(magpieDir, { recursive: true });
  initGitRepo(repo);

  // Create one finished run (newer) and one failed run (older) in this repo.
  const failedRunId = 'c'.repeat(32);
  const okRunId = 'd'.repeat(32);
  saveRun(join(sessionsDir, 'runs', failedRunId, 'state.json'), {
    run_id: failedRunId,
    session_id: 'sess-f1',
    state: 'failed',
    cli: 'codex',
    model: 'gpt-5.4',
    cwd: repo,
    goal: 'Fix retry backoff calculation in shared.txt',
    error: 'Loop detected: repeated npm test 8 times',
    changed_files: ['shared.txt'],
    commands: [{ cmd: 'npm test', exit_code: 1, output_tail: 'AssertionError: expected 5' }],
    started_at: '2026-12-25T10:00:00.000Z',
    finished_at: '2026-12-25T10:02:00.000Z',
  }, { sessionsDir });
  saveRun(join(sessionsDir, 'runs', okRunId, 'state.json'), {
    run_id: okRunId,
    session_id: 'sess-ok2',
    state: 'finished',
    cli: 'codex',
    cwd: repo,
    goal: 'Unrelated succeeded run',
    started_at: '2026-12-25T11:00:00.000Z',
    finished_at: '2026-12-25T11:01:00.000Z',
  }, { sessionsDir });

  // Direct API check.
  const plan = buildRescuePlan({
    sessionsDir,
    cwd: repo,
    cli: 'claude',
    extraGoal: 'Check off-by-one bug first.',
    dryRun: true,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.source_run.run_id, failedRunId);
  assert.equal(plan.dispatch_payload.cli, 'claude');
  assert.equal(plan.validation.usable, true);
  assert.match(plan.prompt, /Portable Cross-CLI Handoff Packet/);
  assert.match(plan.prompt, /Check off-by-one bug first/);
  assert.match(plan.prompt, /shared\.txt.*\[FRESH\]/);

  // Real CLI invocation with --dry-run --json.
  const env = {
    ...process.env,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: magpieDir,
  };
  const stdout = execFileSync(process.execPath, [
    CLI_PATH, 'rescue', '--cwd', repo, '--cli', 'gemini', '--dry-run', '--json',
  ], { encoding: 'utf8', env });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.source_run.run_id, failedRunId);
  assert.equal(parsed.dispatch_payload.cli, 'gemini');
  assert.ok(parsed.packet?.touched_files?.some((f) => f.path === 'shared.txt'));

  // Empty sessionsDir -> clean error message.
  const emptySessions = join(root, 'empty-sessions');
  mkdirSync(emptySessions, { recursive: true });
  assert.throws(
    () => buildRescuePlan({ sessionsDir: emptySessions, cwd: repo, dryRun: true }),
    /No failed or interrupted run found/,
  );
});

test('Phase 2 hardening: classic delete/binary merge-tree, nested/intermediate symlinks, 2-sweep breaker, real journal rescue & blind codereview', async (t) => {
  // 1. Classic merge-tree parser handles delete/modify, binary, added-in-both, and clears currentFile after clean blocks.
  const classicSample = [
    'removed in local',
    '  base   100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa deleted-file.txt',
    '  their  100644 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb deleted-file.txt',
    'changed in both',
    '  base   100644 1111111111111111111111111111111111111111 image.png',
    '  our    100644 2222222222222222222222222222222222222222 image.png',
    '  their  100644 3333333333333333333333333333333333333333 image.png',
    'Binary files a/image.png and b/image.png differ',
    'added in both',
    '  our    100644 4444444444444444444444444444444444444444 both.txt',
    '  their  100644 5555555555555555555555555555555555555555 both.txt',
    'merged',
    '  result 100644 6666666666666666666666666666666666666666 docs.md',
    '+<<<<<<< literal conflict marker in docs',
  ].join('\n');
  assert.deepEqual(parseClassicMergeTreeConflicts(classicSample), ['both.txt', 'deleted-file.txt', 'image.png']);
  assert.deepEqual(
    parseWriteTreeConflicts('deadbeef\n100644 aaa 1\tfoo.mjs\n100644 bbb 2\tfoo.mjs\nCONFLICT (content): Merge conflict in bar.mjs\n'),
    ['bar.mjs', 'foo.mjs'],
  );

  // 2. Intermediate dir symlink, nested dir symlink, and trailing-slash gitignored directory (.cache/).
  const root = makeTempDir(t, 'gempt-w4-p2-');
  const repo = join(root, 'repo');
  const wtRoot = join(root, 'worktrees');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const env = { ...process.env, GEMPT_WORKTREES_DIR: wtRoot, GEMPT_SESSIONS_DIR: sessionsDir };
  const git = initGitRepo(repo);

  const outsideDir = join(root, 'outside-dir');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'passwd'), 'root:x:0:0\n');
  symlinkSync(outsideDir, join(repo, 'escape-dir'));

  mkdirSync(join(repo, '.cache'), { recursive: true });
  writeFileSync(join(repo, '.cache', 'ok.bin'), 'cached\n');
  symlinkSync(join(outsideDir, 'passwd'), join(repo, '.cache', 'nested-escape'));

  writeFileSync(join(repo, '.gitignore'), '.cache/\nescape-dir/\n');
  writeFileSync(join(repo, '.worktreeinclude'), 'escape-dir/passwd\n.cache\n');
  git('add', '.gitignore', '.worktreeinclude');
  git('commit', '-m', 'add cache and escape-dir');

  const wt = ensureShareWorktree(repo, 'sess-p2-hooks', { ...env, GEMPT_WORKTREE_HOOKS: '0' });
  const hookRes = runWorktreeSetupHooks(repo, wt.worktree_root, 'sess-p2-hooks', { env });
  assert.equal(existsSync(join(wt.worktree_root, 'escape-dir', 'passwd')), false, 'intermediate dir symlink must be blocked');
  assert.equal(existsSync(join(wt.worktree_root, '.cache', 'ok.bin')), true, 'dual-ignored .cache/ dir should copy valid files');
  assert.equal(existsSync(join(wt.worktree_root, '.cache', 'nested-escape')), false, 'nested symlink inside copied dir must be blocked');
  assert.ok(hookRes.blocked_files.some((b) => b.path === 'escape-dir/passwd' && b.reason === 'symlink_escape'));
  assert.ok(hookRes.blocked_files.some((b) => b.reason === 'nested_symlink_escape'));

  // 3. Reaper 2-sweep mass-kill confirmation unblocks recovery after confirm window.
  const sessBreaker = join(root, 'sess-breaker');
  mkdirSync(sessBreaker, { recursive: true });
  const t0 = Date.now();
  for (let i = 0; i < 6; i++) {
    const id = `e${i}`.repeat(16);
    saveRun(join(sessBreaker, 'runs', id, 'state.json'), {
      run_id: id, session_id: `sb-${i}`, state: 'running', pid: 998800 + i,
      started_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString(), cwd: root,
    }, { sessionsDir: sessBreaker });
  }
  const s1 = await reapDeadLocalRuns({ sessionsDir: sessBreaker, isAlive: () => false, nowMs: t0 + 5000, massKillConfirmMs: 15_000, reapOpenCode: false });
  assert.equal(s1.mass_kill_breaker_tripped, true);
  assert.equal(s1.reaped.length, 0);
  const s2 = await reapDeadLocalRuns({ sessionsDir: sessBreaker, isAlive: () => false, nowMs: t0 + 25_000, massKillConfirmMs: 15_000, reapOpenCode: false });
  assert.equal(s2.mass_kill_confirmed, true);
  assert.equal(s2.reaped.length, 6);

  // 4. Journal null limits preserve defaults & interleaved cmdId updates do not double-count.
  const loopFile = join(root, 'run-interleaved.json');
  saveRun(loopFile, { run_id: 'f'.repeat(32), session_id: 's-il', state: 'running', started_at: new Date().toISOString() });
  let loopErr = null;
  const j = createRunJournal({
    runFile: loopFile, sessionId: 's-il', cli: 'claude', model: 'm',
    limits: { loop_warn_repeats: null, loop_interrupt_repeats: null },
  });
  j.setGuardHandler((e) => { loopErr = e; });
  // 2 interleaved commands updated twice each must count as 2 (NOT 4), below default 8.
  j.recordCommand('c1', 'npm test', null, '');
  j.recordCommand('c2', 'npm test', null, '');
  j.recordCommand('c1', 'npm test', 1, 'err');
  j.recordCommand('c2', 'npm test', 1, 'err');
  assert.equal(loopErr, null);

  // 5. Blind codereview leaks zero model names before reveal key (including Corroborated By and failed models).
  const cr = await runMultiModelConsultation({
    mode: 'codereview',
    goal: 'Audit auth.mjs',
    messages: [{ role: 'user', content: 'Review auth.mjs' }],
    models: ['codex/gpt-6.2-sol', 'claude/sonnet', 'gemini/gemini-2.5-pro'],
    blindReview: true,
    caller: async ({ model }) => {
      if (model === 'gemini/gemini-2.5-pro') throw new Error('timeout');
      return {
        text: 'Stance: oppose\nConfidence: high\n- [CRITICAL] [SECURITY] auth.mjs:42 Unsanitized SQL query\nRecommendation: Parameterize query.',
        servedModel: model,
      };
    },
  });
  const beforeKey = cr.synthesis.markdown.split('<details><summary>Blind Review Identity Key</summary>')[0];
  assert.doesNotMatch(beforeKey, /codex\/gpt-6\.2-sol|claude\/sonnet|gemini\/gemini-2\.5-pro/);
  assert.match(cr.synthesis.markdown, /<details><summary>Blind Review Identity Key<\/summary>/);

  // 6. gempt rescue reads real journal fields (touched_files, progress.recent_commands, progress.last_message), sets fresh=true, rejects active runs.
  const realId = '9'.repeat(32);
  const activeId = '8'.repeat(32);
  saveRun(join(sessionsDir, 'runs', realId, 'state.json'), {
    run_id: realId, session_id: 's-real', state: 'interrupted', cli: 'codex', cwd: repo,
    goal: 'Refactor parser', error: 'RUN_LOOP_DETECTED',
    progress: {
      touched_files: [' M shared.txt'],
      recent_commands: [{ command: 'npm test', exit_code: 1, output: 'fail line' }],
      last_message: 'Stuck on parser edge case in shared.txt',
    },
    started_at: '2026-12-25T12:00:00.000Z', finished_at: '2026-12-25T12:01:00.000Z',
  }, { sessionsDir });
  saveRun(join(sessionsDir, 'runs', activeId, 'state.json'), {
    run_id: activeId, session_id: 's-act', state: 'running', pid: process.pid, cwd: repo,
    started_at: new Date().toISOString(),
  }, { sessionsDir });
  const rescuePlan = buildRescuePlan({ runId: realId, sessionsDir, cwd: repo, dryRun: true });
  assert.equal(rescuePlan.dispatch_payload.fresh, true);
  assert.ok(rescuePlan.packet.touched_files.some((f) => f.path === 'shared.txt'));
  assert.ok(rescuePlan.packet.verified_commands.some((c) => c.cmd === 'npm test' && c.ok === false));
  assert.match(rescuePlan.packet.summary, /Stuck on parser edge case/);
  assert.throws(() => buildRescuePlan({ runId: activeId, sessionsDir, cwd: repo, dryRun: true }), /Cannot rescue active run/);
});
