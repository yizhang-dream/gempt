import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boundForkHistory } from '../core/swarm-engine.mjs';
import { createDeclarativeRunner, declarativeDegradedCapabilities, DECLARATIVE_SPECS } from '../core/runners/declarative.mjs';
import { applyShareWorktree, diffShareWorktree, ensureShareWorktree } from '../core/worktrees.mjs';

const cli = fileURLToPath(new URL('../bin/gempt.mjs', import.meta.url));

function git(cwd, ...args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-remediation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@example.com');
  git(source, 'config', 'user.name', 'Test');
  writeFileSync(join(source, 'tracked.txt'), 'base\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'base');
  const env = { ...process.env, GEMPT_WORKTREES_DIR: join(root, 'worktrees') };
  return { root, source, env };
}

test('fork history is bounded by post count and characters', () => {
  const posts = Array.from({ length: 45 }, (_, index) => ({ seq: index + 1, text: `post-${index + 1}` }));
  const history = boundForkHistory(posts);
  assert.ok(history.length <= 16_000);
  assert.equal(history.split('\n').filter((line) => /^#\d+/.test(line)).length, 40);
  assert.match(history, /^\[earlier history truncated\]/);
  assert.match(history, /#45 post-45/);
  assert.doesNotMatch(history, /#5 post-5/);
});

test('oversized fork posts retain their newest text with a truncation marker', () => {
  const history = boundForkHistory([{ seq: 7, text: 'old '.repeat(5000) + 'newest' }]);
  assert.ok(history.length <= 16_000);
  assert.match(history, /^\[earlier history truncated\]/);
  assert.match(history, /newest$/);
});

test('share worktree reports dirty source on creation and reuse', (t) => {
  const { source, env } = fixture(t);
  writeFileSync(join(source, 'tracked.txt'), 'dirty\n');
  writeFileSync(join(source, 'new.txt'), 'new\n');
  const created = ensureShareWorktree(source, 'test-session', env);
  assert.match(created.dirty_source_warning, /^2 dirty source file/);
  assert.match(created.dirty_source_warning, /committed HEAD without uncommitted edits/);
  assert.equal(readFileSync(join(created.worktree_root, 'tracked.txt'), 'utf8'), 'base\n');
  const reused = ensureShareWorktree(source, 'test-session', env);
  assert.equal(reused.dirty_source_warning, created.dirty_source_warning);
  git(source, 'restore', 'tracked.txt');
  rmSync(join(source, 'new.txt'));
  assert.equal(ensureShareWorktree(source, 'test-session', env).dirty_source_warning, undefined);
});

test('share worktree diff/apply checks then applies tracked changes', (t) => {
  const { source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'worker\n');
  writeFileSync(join(worktree, 'untracked.txt'), 'new\n');
  const preview = diffShareWorktree(worktree, source, env);
  assert.match(preview.diff, /-base\n\+worker/);
  assert.deepEqual(preview.untracked_files, ['untracked.txt']);
  assert.throws(() => applyShareWorktree(worktree, source, { env }), /untracked file/);
  rmSync(join(worktree, 'untracked.txt'));
  assert.deepEqual(applyShareWorktree(worktree, source, { checkOnly: true, env }), {
    ok: true, checked: true, applied: false, changed: true,
  });
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'base\n');
  assert.deepEqual(applyShareWorktree(worktree, source, { env }), {
    ok: true, checked: true, applied: true, changed: true,
  });
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'worker\n');
});

test('share worktree apply rejects conflicts without changing source', (t) => {
  const { source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'worker\n');
  writeFileSync(join(source, 'tracked.txt'), 'conflict\n');
  assert.throws(() => applyShareWorktree(worktree, source, { checkOnly: true, env }), /conflict with the source working tree/);
  assert.equal(readFileSync(join(source, 'tracked.txt'), 'utf8'), 'conflict\n');
});

test('declarative capability metadata names unavailable controls', () => {
  const runner = createDeclarativeRunner(DECLARATIVE_SPECS.find((spec) => spec.id === 'qoder'));
  assert.deepEqual(declarativeDegradedCapabilities(), ['board_mcp_unavailable', 'steer_unavailable']);
  assert.deepEqual(Object.keys(runner.capabilities).sort(), [
    'askGemini', 'boardMcp', 'cuaMcp', 'effort', 'fork', 'interrupt', 'osSandbox', 'persistent', 'readOnly', 'reconcile', 'resume', 'steer', 'structuredOutput', 'usage',
  ]);
});

test('worktree CLI exposes diff/apply and status accepts config', (t) => {
  const { root, source, env } = fixture(t);
  const worktree = ensureShareWorktree(source, 'test-session', env).worktree_root;
  writeFileSync(join(worktree, 'tracked.txt'), 'cli\n');
  const help = spawnSync(process.execPath, [cli, 'worktree', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /worktree diff <RUN_ID\|PATH>/);
  assert.match(help.stdout, /worktree apply <RUN_ID\|PATH> \[--check\]/);
  const diff = spawnSync(process.execPath, [cli, 'worktree', 'diff', worktree], { cwd: source, env, encoding: 'utf8' });
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(JSON.parse(diff.stdout).diff, /\+cli/);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, '{}\n');
  const status = spawnSync(process.execPath, [cli, 'status', '--config', configPath, '--run-id', 'missing'], { env, encoding: 'utf8' });
  assert.equal(status.status, 1);
  assert.doesNotMatch(status.stderr, /Unknown option|Unexpected argument/);
  assert.match(status.stderr, /Invalid run_id|Run not found/);
});
