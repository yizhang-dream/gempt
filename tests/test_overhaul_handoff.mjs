import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_MAX_PACKET_BYTES,
  HANDOFF_PACKET_VERSION,
  RETENTION_CAP_PER_REPO,
  computeGitBlobHash,
  createHandoffPacket,
  isValidHandoffPacket,
  listHandoffPackets,
  loadLatestHandoffPacket,
  renderHandoffPacketPrompt,
  resolveRepoContext,
  saveHandoffPacket,
  validateHandoffPacket,
} from '../core/handoff-packet.mjs';
import {
  WARM_CONTEXT_MAX_BYTES,
  readWarmContext,
  readWarmHandoffContext,
  readWarmHandoffPacket,
  saveWarmContext,
} from '../core/warm-context.mjs';
import {
  checkForkCompatibility,
  checkWarmCompatibility,
  evaluateEconomist,
  scoreEconomistActions,
} from '../core/economist.mjs';
import { CircuitBreaker, modelBreakerKey } from '../core/runners/circuit-breaker.mjs';
import {
  boundForkHistory,
  handleBoardAction,
  handleSwarmAction,
  onWorkerTurnFinished,
} from '../core/swarm-engine.mjs';
import { DEFAULT_ECONOMIST } from '../core/config.mjs';

function makeTempDir(t, prefix = 'gempt-handoff-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'initial commit');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitAll(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '--allow-empty', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function makeEconomistCfg(overrides = {}) {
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
        consult_model: 'codex/gpt-6.3-astra',
        exec_model: 'codex/gpt-6.3-astra',
        reasoning_effort: 'medium',
        fallback_models: ['codex/gpt-6.2-sol'],
      },
    },
    economist: {
      ...DEFAULT_ECONOMIST,
    },
    ...overrides,
  };
}

test('HandoffPacket schema, git blob hashing, worktree shared repo_key, and UTF-8 size cap', (t) => {
  const root = makeTempDir(t);
  const repoDir = join(root, 'repo');
  const head = initGitRepo(repoDir, {
    'src/alpha.mjs': 'export const alpha = 1;\n',
    'src/beta.mjs': 'export const beta = 2;\n',
  });
  writeFileSync(join(repoDir, 'src/beta.mjs'), 'export const beta = 20;\n');

  const packet = createHandoffPacket({
    cwd: repoDir,
    session_id: 'sess-1',
    swarm_id: 'swarm-1',
    from_cli: 'claude',
    from_model: 'claude/sonnet',
    goal: 'Scout parser and fix beta export',
    touched_files: ['src/alpha.mjs', 'src/beta.mjs'],
    verified_commands: [{ cmd: 'node --test tests/beta.mjs', ok: true, summary: '4/4 passed' }],
    key_decisions: ['Keep alpha immutable; bump beta to 20'],
    open_risks: ['Need downstream integration test'],
    summary: 'Root cause: beta constant was stale.',
  });

  assert.equal(isValidHandoffPacket(packet), true);
  assert.equal(packet.version, HANDOFF_PACKET_VERSION);
  assert.equal(packet.base_commit, head);
  assert.equal(packet.from_cli, 'claude');
  assert.equal(packet.from_model, 'claude/sonnet');
  assert.equal(packet.touched_files.length, 2);

  // Blob hash must match `git hash-object` exactly
  const expectedAlphaHash = git(repoDir, 'hash-object', 'src/alpha.mjs');
  const expectedBetaHash = git(repoDir, 'hash-object', 'src/beta.mjs');
  assert.equal(computeGitBlobHash(join(repoDir, 'src/alpha.mjs')), expectedAlphaHash);
  const alphaEntry = packet.touched_files.find((f) => f.path === 'src/alpha.mjs');
  const betaEntry = packet.touched_files.find((f) => f.path === 'src/beta.mjs');
  assert.equal(alphaEntry.blob_hash, expectedAlphaHash);
  assert.equal(betaEntry.blob_hash, expectedBetaHash);
  assert.equal(betaEntry.status, 'modified');
  assert.match(packet.diff_stat, /src\/beta\.mjs/);

  // Git worktree resolves to the exact same repo_key as main repo via --git-common-dir
  const wtDir = join(root, 'repo-wt');
  git(repoDir, 'worktree', 'add', '--detach', wtDir, 'HEAD');
  t.after(() => {
    try { git(repoDir, 'worktree', 'remove', '--force', wtDir); } catch { /* cleanup */ }
  });
  assert.equal(resolveRepoContext(wtDir).repo_key, resolveRepoContext(repoDir).repo_key);

  // Schema validator rejects broken versions and missing fields
  assert.equal(isValidHandoffPacket({ ...packet, version: 2 }), false);
  assert.equal(isValidHandoffPacket({ ...packet, touched_files: 'bad' }), false);
  assert.equal(isValidHandoffPacket(null), false);

  // Bounded UTF-8 byte enforcement with multi-byte CJK/emoji payloads
  const hugePacket = createHandoffPacket({
    cwd: repoDir,
    goal: '中文目标📌 '.repeat(400),
    touched_files: Array.from({ length: 30 }, (_, i) => ({
      path: `src/file-${i}-中文.mjs`,
      blob_hash: 'a'.repeat(40),
      status: 'modified',
    })),
    verified_commands: Array.from({ length: 20 }, (_, i) => ({
      cmd: `node --test suite-${i}.mjs`,
      ok: i % 2 === 0,
      summary: '日志输出 '.repeat(80),
    })),
    key_decisions: Array.from({ length: 12 }, (_, i) => `决定 #${i}: ${'方案细节'.repeat(40)}`),
    open_risks: Array.from({ length: 12 }, (_, i) => `风险 #${i}: ${'边界条件'.repeat(40)}`),
    summary: '总结内容📌'.repeat(1200),
  }, { maxBytes: DEFAULT_MAX_PACKET_BYTES });

  assert.equal(isValidHandoffPacket(hugePacket), true);
  assert.ok(Buffer.byteLength(JSON.stringify(hugePacket), 'utf8') <= DEFAULT_MAX_PACKET_BYTES);

  const tightPacket = createHandoffPacket({
    cwd: repoDir,
    goal: 'Tight cap test '.repeat(50),
    summary: 'Long summary '.repeat(200),
  }, { maxBytes: 1024 });
  assert.equal(isValidHandoffPacket(tightPacket), true);
  assert.ok(Buffer.byteLength(JSON.stringify(tightPacket), 'utf8') <= 1024);
});

test('validateHandoffPacket stays usable after HEAD moves and annotates fresh vs stale vs deleted files', (t) => {
  const root = makeTempDir(t);
  const repoDir = join(root, 'repo');
  const head1 = initGitRepo(repoDir, {
    'alpha.mjs': 'export const a = 1;\n',
    'beta.mjs': 'export const b = 2;\n',
    'gamma.mjs': 'export const c = 3;\n',
  });

  const packet = createHandoffPacket({
    cwd: repoDir,
    from_cli: 'claude',
    from_model: 'claude/sonnet',
    goal: 'Audit alpha, beta, gamma modules',
    touched_files: ['alpha.mjs', 'beta.mjs', 'gamma.mjs'],
    verified_commands: [{ cmd: 'node --test', ok: true, summary: '3 passed' }],
    key_decisions: ['Keep alpha API stable'],
    summary: 'Audited all 3 modules.',
  });

  // 1. Unrelated HEAD advance: all tracked files remain fresh & packet remains 100% usable
  writeFileSync(join(repoDir, 'unrelated.txt'), 'new commit\n');
  const head2 = commitAll(repoDir, 'unrelated commit');
  assert.notEqual(head2, head1);

  const vAfterUnrelated = validateHandoffPacket(packet, repoDir);
  assert.equal(vAfterUnrelated.usable, true);
  assert.equal(vAfterUnrelated.head_moved, true);
  assert.equal(vAfterUnrelated.freshness_ratio, 1);
  assert.deepEqual(vAfterUnrelated.fresh_files, ['alpha.mjs', 'beta.mjs', 'gamma.mjs']);
  assert.deepEqual(vAfterUnrelated.stale_files, []);
  assert.match(vAfterUnrelated.drift_note, /HEAD moved/);
  assert.match(vAfterUnrelated.drift_note, /still match their blob hashes/);

  // 2. Partial drift: modify beta.mjs and delete gamma.mjs, advance HEAD again
  writeFileSync(join(repoDir, 'beta.mjs'), 'export const b = 999;\n');
  rmSync(join(repoDir, 'gamma.mjs'));
  commitAll(repoDir, 'modify beta and delete gamma');

  const vPartial = validateHandoffPacket(packet, repoDir);
  assert.equal(vPartial.usable, true);
  assert.equal(vPartial.head_moved, true);
  assert.equal(vPartial.freshness_ratio, Number((1 / 3).toFixed(4)));
  assert.deepEqual(vPartial.fresh_files, ['alpha.mjs']);
  assert.deepEqual(vPartial.stale_files, ['beta.mjs', 'gamma.mjs']);
  assert.deepEqual(vPartial.deleted_files, ['gamma.mjs']);
  assert.match(vPartial.drift_note, /1\/3 files still fresh/);
  assert.match(vPartial.drift_note, /1 modified \(beta\.mjs\)/);
  assert.match(vPartial.drift_note, /1 deleted \(gamma\.mjs\)/);

  const rendered = renderHandoffPacketPrompt(packet, vPartial);
  assert.match(rendered, /## Portable Cross-CLI Handoff Packet/);
  assert.match(rendered, /`alpha\.mjs` .* \[FRESH\]/);
  assert.match(rendered, /`beta\.mjs` .* \[STALE/);
  assert.match(rendered, /`gamma\.mjs` .* \[DELETED/);
  assert.match(rendered, /re-read any \[STALE\] file/i);

  // 3. Total drift: modify alpha.mjs too -> 0% fresh -> unusable
  writeFileSync(join(repoDir, 'alpha.mjs'), 'export const a = 42;\n');
  const vTotalDrift = validateHandoffPacket(packet, repoDir);
  assert.equal(vTotalDrift.usable, false);
  assert.equal(vTotalDrift.freshness_ratio, 0);
  assert.deepEqual(vTotalDrift.fresh_files, []);
  assert.equal(vTotalDrift.stale_files.length, 3);
});

test('Artifact store enforces 20-per-repo retention cap and isolates repos/sessions/swarms', (t) => {
  const root = makeTempDir(t);
  const sessionsDir = join(root, 'sessions');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  mkdirSync(sessionsDir, { recursive: true });
  initGitRepo(repoA, { 'a.txt': 'a\n' });
  initGitRepo(repoB, { 'b.txt': 'b\n' });

  const baseMs = Date.parse('2026-12-13T10:00:00Z');
  for (let i = 1; i <= 25; i += 1) {
    saveHandoffPacket(sessionsDir, {
      cwd: repoA,
      id: `pkt-a-${String(i).padStart(2, '0')}`,
      session_id: i % 2 === 0 ? 'sess-even' : 'sess-odd',
      swarm_id: 'swarm-alpha',
      from_cli: 'codex',
      from_model: 'codex/gpt-6.3-astra',
      goal: `Task #${i}`,
      created_at: new Date(baseMs + i * 1000).toISOString(),
      touched_files: ['a.txt'],
      summary: `Summary #${i}`,
    });
  }
  for (let i = 1; i <= 2; i += 1) {
    saveHandoffPacket(sessionsDir, {
      cwd: repoB,
      id: `pkt-b-${i}`,
      session_id: 'sess-b',
      goal: `Repo B #${i}`,
      created_at: new Date(baseMs + i * 1000).toISOString(),
      touched_files: ['b.txt'],
      summary: `Repo B summary #${i}`,
    });
  }

  const keyA = resolveRepoContext(repoA).repo_key;
  const keyB = resolveRepoContext(repoB).repo_key;
  const filesA = readdirSync(join(sessionsDir, 'handoffs', keyA)).filter((f) => f.endsWith('.json'));
  const filesB = readdirSync(join(sessionsDir, 'handoffs', keyB)).filter((f) => f.endsWith('.json'));

  assert.equal(filesA.length, RETENTION_CAP_PER_REPO, 'repo A must enforce retention cap of 20 packets');
  assert.equal(filesB.length, 2, 'repo B must remain isolated');

  const latestA = loadLatestHandoffPacket(sessionsDir, { cwd: repoA });
  assert.equal(latestA.id, 'pkt-a-25');
  assert.equal(loadLatestHandoffPacket(sessionsDir), null);
  assert.equal(loadLatestHandoffPacket({ sessionsDir, cwd: '  ', fallbackToRepo: true }), null);
  assert.equal(loadLatestHandoffPacket(sessionsDir, { cwd: join(repoA, 'missing') }), null);
  assert.equal(loadLatestHandoffPacket(sessionsDir, { cwd: repoA, repoKey: keyB }), null);
  assert.equal(loadLatestHandoffPacket(sessionsDir, { sessionId: 'unknown', fallbackToRepo: true }), null);
  assert.equal(loadLatestHandoffPacket(sessionsDir, { swarmId: 'unknown', fallbackToRepo: true }), null);
  assert.equal(loadLatestHandoffPacket(sessionsDir, { sessionId: 'sess-b' }).id, 'pkt-b-2');

  const latestEven = loadLatestHandoffPacket(sessionsDir, { cwd: repoA, sessionId: 'sess-even' });
  assert.equal(latestEven.id, 'pkt-a-24');

  const allA = listHandoffPackets(sessionsDir, { cwd: repoA });
  assert.equal(allA.length, 20);
  assert.equal(allA.at(-1).id, 'pkt-a-06', 'oldest 5 packets must have been pruned');

  // Corrupt newest file is ignored cleanly
  writeFileSync(join(sessionsDir, 'handoffs', keyA, '999999999999999-corrupt.json'), '{broken');
  assert.equal(loadLatestHandoffPacket(sessionsDir, { cwd: repoA }).id, 'pkt-a-25');
});

test('warm-context bridges to HandoffPacket with raised cap and survives harmless HEAD moves', (t) => {
  const root = makeTempDir(t);
  const repoDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  initGitRepo(repoDir, {
    'core.mjs': 'export const ok = true;\n',
    'helper.mjs': 'export const h = 1;\n',
  });

  const longFinding = `Root cause: ${'Detailed architectural diagnosis of cache invalidation. '.repeat(40)}`;
  const scope = {
    hostId: 'host-handoff',
    cwd: repoDir,
    sessionsDir,
    sessionId: 'exec-warm-1',
    cli: 'claude',
    model: 'claude/sonnet',
  };
  saveWarmContext(scope, {
    goal: 'Diagnose cache invalidation',
    text: longFinding,
    lastMessage: longFinding,
    paths: ['core.mjs', 'helper.mjs'],
    commands: [{ command: 'node --test tests/cache.mjs', exit_code: 0 }],
    keyDecisions: ['Validate per-file blob hashes instead of HEAD string'],
  });

  // Persisted HandoffPacket holds richer context than the old 1.5 KB cap
  const handoffData = readWarmHandoffPacket(scope);
  assert.ok(handoffData?.packet);
  assert.ok(WARM_CONTEXT_MAX_BYTES >= 6144 && WARM_CONTEXT_MAX_BYTES <= 8192);
  assert.ok(Buffer.byteLength(handoffData.packet.summary, 'utf8') > 500, 'HandoffPacket must preserve rich summary beyond old 440B cap');

  // Advance HEAD with an unrelated commit
  writeFileSync(join(repoDir, 'changelog.md'), 'release notes\n');
  commitAll(repoDir, 'unrelated changelog');

  // Legacy strict call without drift opt-in or sessionId keeps backward-compatible strict behavior
  assert.equal(readWarmContext({ hostId: 'host-handoff', cwd: repoDir, sessionsDir }), '');

  // Branch-resilient readWarmContext / readWarmHandoffContext survives harmless HEAD moves!
  const resilientByOpt = readWarmContext({ hostId: 'host-handoff', cwd: repoDir, sessionsDir }, { allowHeadDrift: true });
  assert.match(resilientByOpt, /Portable Cross-CLI Handoff Packet/);
  assert.match(resilientByOpt, /core\.mjs.*\[FRESH\]/);
  assert.match(resilientByOpt, /HEAD moved/);

  const resilientBySession = readWarmContext(scope);
  assert.match(resilientBySession, /Validate per-file blob hashes/);

  const helperCtx = readWarmHandoffContext(scope);
  assert.match(helperCtx, /helper\.mjs.*\[FRESH\]/);

  // Modify one file while leaving the other fresh -> still usable with explicit drift annotation
  writeFileSync(join(repoDir, 'helper.mjs'), 'export const h = 2;\n');
  const partialData = readWarmHandoffPacket(scope);
  assert.equal(partialData.validation.usable, true);
  assert.deepEqual(partialData.validation.fresh_files, ['core.mjs']);
  assert.deepEqual(partialData.validation.stale_files, ['helper.mjs']);
  assert.match(partialData.prompt, /helper\.mjs.*\[STALE/);
});

test('Economist recommends portable_packet handoff on cross-CLI chains, cross-model switches, and quota-breaker failover', async (t) => {
  const root = makeTempDir(t);
  const repoDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  initGitRepo(repoDir, {
    'parser.mjs': 'export function parse() { return 1; }\n',
    'lexer.mjs': 'export function lex() { return []; }\n',
  });

  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const finishedIso = new Date(nowMs - 45_000).toISOString();
  const cfg = makeEconomistCfg();

  // 1. Cross-CLI chain: claude scout -> codex change
  const claudeRun = {
    run_id: '1'.repeat(32),
    session_id: 'exec-claude-scout',
    host_conversation_id: 'conv-chain',
    cwd: repoDir,
    state: 'finished',
    cli: 'claude',
    model: 'claude/sonnet',
    finished_at: finishedIso,
    updated_at: finishedIso,
    changed_files: ['parser.mjs'],
    result: {
      text: 'Root cause: parser.mjs misses trailing newline.',
      commands: [{ command: 'node --test tests/parser.mjs', exit_code: 1, output: 'FAIL trailing newline' }],
    },
  };
  const claudePrior = {
    mode: 'exec',
    session_id: 'exec-claude-scout',
    host_conversation_id: 'conv-chain',
    cwd: repoDir,
    cli: 'claude',
    model: 'claude/sonnet',
    native_session_id: 'claude-native-1',
    runtime_capabilities: { resume: true, fork: true },
    turns: [
      { role: 'user', content: '## Goal\nScout parser trailing newline bug', touched_files: ['parser.mjs', 'lexer.mjs'] },
      { role: 'assistant', content: 'Root cause: parser.mjs misses trailing newline.' },
    ],
    turn_details: { 1: { run_id: claudeRun.run_id, host_conversation_id: 'conv-chain', context_tokens: 18_000 } },
  };
  const codexTarget = {
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    execModel: 'codex/gpt-6.3-astra',
    sandbox: 'workspace-write',
    access: 'change',
    tier: 'opus',
    effort: 'medium',
    fallbackModels: ['codex/gpt-6.2-sol'],
  };

  // Compatibility helpers surface cli_changed with handoff_eligible=true
  const warmCompat = checkWarmCompatibility(claudePrior, claudeRun, codexTarget, {
    workspace: 'inherit', workSplit: 'balanced', allowUpgrade: true, warmTtlMs: 300_000, hardContextLimit: 120_000, sessionsDir, nowMs,
  });
  assert.equal(warmCompat.ok, false);
  assert.equal(warmCompat.reason, 'cli_changed');
  assert.equal(warmCompat.handoff_eligible, true);

  const forkCompat = checkForkCompatibility(claudePrior, claudeRun, codexTarget, {
    warmTtlMs: 300_000, hardContextLimit: 120_000, sessionsDir, nowMs,
  });
  assert.equal(forkCompat.ok, false);
  assert.equal(forkCompat.reason, 'cli_changed');
  assert.equal(forkCompat.handoff_eligible, true);

  const chainStep1 = await evaluateEconomist({
    goal: 'Fix parser trailing newline bug in parser.mjs',
    cwd: repoDir,
    access: 'change',
    workspace: 'inherit',
    target: codexTarget,
    candidates: [claudeRun],
    priorsBySession: new Map([[claudePrior.session_id, claudePrior]]),
    cfg,
    sessionsDir,
    nowMs,
  });

  assert.equal(chainStep1.chosen_action, 'fork');
  assert.equal(chainStep1.applied_action, 'fork');
  assert.equal(chainStep1.checkpoint_type, 'portable_handoff');
  assert.equal(chainStep1.handoff_mode, 'portable_packet');
  assert.equal(chainStep1.handoff_packet.reason, 'cli_changed');
  assert.equal(chainStep1.handoff_packet.from_cli, 'claude');
  assert.equal(chainStep1.handoff_packet.to_cli, 'codex');
  assert.ok(chainStep1.masked_carryover);
  assert.match(chainStep1.masked_carryover, /Portable Cross-CLI Handoff Packet/);
  assert.match(chainStep1.masked_carryover, /parser\.mjs.*\[FRESH\]/);
  assert.ok(chainStep1.est_savings_tokens > 0);

  // 2. Cross-CLI chain step 2: codex change -> gemini verifier with persisted HandoffPacket + HEAD move
  saveHandoffPacket(sessionsDir, {
    cwd: repoDir,
    session_id: 'exec-codex-change',
    from_cli: 'codex',
    from_model: 'codex/gpt-6.3-astra',
    goal: 'Fix parser trailing newline bug',
    touched_files: ['parser.mjs', 'lexer.mjs'],
    verified_commands: [{ cmd: 'node --test tests/parser.mjs', ok: true, summary: 'all green' }],
    key_decisions: ['Normalized EOF newline handling in parser.mjs'],
    summary: 'Implemented parser fix and verified unit tests.',
  });
  writeFileSync(join(repoDir, 'lexer.mjs'), 'export function lex() { return ["tok"]; }\n');
  commitAll(repoDir, 'update lexer after codex change');

  const codexRun = {
    run_id: '2'.repeat(32),
    session_id: 'exec-codex-change',
    host_conversation_id: 'conv-chain',
    cwd: repoDir,
    state: 'finished',
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    finished_at: finishedIso,
  };
  const codexPrior = {
    mode: 'exec',
    session_id: 'exec-codex-change',
    host_conversation_id: 'conv-chain',
    cwd: repoDir,
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    native_session_id: 'codex-thr-2',
    runtime_capabilities: { resume: true, fork: true },
    turn_details: { 1: { run_id: codexRun.run_id, host_conversation_id: 'conv-chain', context_tokens: 24_000 } },
  };
  const geminiTarget = {
    cli: 'gemini',
    model: 'gemini/gemini-2.5-pro',
    execModel: 'gemini/gemini-2.5-pro',
    sandbox: 'read-only',
    access: 'inspect',
    tier: 'opus',
    effort: 'medium',
    fallbackModels: [],
  };
  const chainStep2 = await evaluateEconomist({
    goal: 'Verify parser fix and review regressions',
    cwd: repoDir,
    access: 'inspect',
    explicitModel: true,
    target: geminiTarget,
    candidates: [codexRun],
    priorsBySession: new Map([[codexPrior.session_id, codexPrior]]),
    cfg,
    sessionsDir,
    nowMs,
  });
  assert.equal(chainStep2.handoff_mode, 'portable_packet');
  assert.equal(chainStep2.handoff_packet.from_cli, 'codex');
  assert.equal(chainStep2.handoff_packet.to_cli, 'gemini');
  assert.equal(chainStep2.handoff_packet.validation.head_moved, true);
  assert.deepEqual(chainStep2.handoff_packet.validation.fresh_files, ['parser.mjs']);
  assert.deepEqual(chainStep2.handoff_packet.validation.stale_files, ['lexer.mjs']);
  assert.match(chainStep2.masked_carryover, /parser\.mjs.*\[FRESH\]/);
  assert.match(chainStep2.masked_carryover, /lexer\.mjs.*\[STALE/);

  // 3. Cross-model switch: codex/gpt-6.3-astra -> codex/gpt-6.2-sol
  const solTarget = {
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    execModel: 'codex/gpt-6.2-sol',
    sandbox: 'workspace-write',
    access: 'change',
    tier: 'sonnet',
    effort: 'medium',
    fallbackModels: [],
  };
  const modelSwitchRes = scoreEconomistActions({
    goal: 'Continue implementing remaining edge cases',
    cwd: repoDir,
    access: 'change',
    target: solTarget,
    candidates: [codexRun],
    priorsBySession: new Map([[codexPrior.session_id, codexPrior]]),
    cfg,
    sessionsDir,
    nowMs,
  });
  assert.equal(modelSwitchRes.handoff_mode, 'portable_packet');
  assert.equal(modelSwitchRes.handoff_packet.reason, 'model_changed');
  assert.equal(modelSwitchRes.handoff_packet.from_model, 'codex/gpt-6.3-astra');
  assert.equal(modelSwitchRes.handoff_packet.to_model, 'codex/gpt-6.2-sol');
  assert.ok(modelSwitchRes.masked_carryover);

  // 4. Quota-breaker failover: codex/gpt-6.3-astra open -> fails over to codex/gpt-6.2-sol WITH portable packet
  const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 120_000, now: () => nowMs });
  breaker.recordQuotaLimit(modelBreakerKey('codex/gpt-6.3-astra'), "You've hit your usage limit.");
  const failoverRes = await evaluateEconomist({
    goal: 'Finish complex concurrency refactor across parser and lexer',
    cwd: repoDir,
    access: 'change',
    target: codexTarget,
    candidates: [codexRun],
    priorsBySession: new Map([[codexPrior.session_id, codexPrior]]),
    cfg,
    sessionsDir,
    sharedBreaker: breaker,
    nowMs,
  });
  assert.equal(failoverRes.selected_model, 'codex/gpt-6.2-sol');
  assert.equal(failoverRes.handoff_mode, 'portable_packet');
  assert.equal(failoverRes.handoff_packet.reason, 'quota_breaker_failover');
  assert.equal(failoverRes.handoff_packet.from_model, 'codex/gpt-6.3-astra');
  assert.equal(failoverRes.handoff_packet.to_model, 'codex/gpt-6.2-sol');
  assert.equal(failoverRes.chosen_action, 'fork');
  assert.equal(failoverRes.checkpoint_type, 'portable_handoff');
  assert.match(failoverRes.masked_carryover, /Portable Cross-CLI Handoff Packet/);

  // 5. explicitFresh=true skips portable handoff cleanly
  const freshOnly = await evaluateEconomist({
    goal: 'Start completely fresh',
    cwd: repoDir,
    explicitFresh: true,
    target: codexTarget,
    candidates: [claudeRun],
    priorsBySession: new Map([[claudePrior.session_id, claudePrior]]),
    cfg,
    sessionsDir,
    nowMs,
  });
  assert.equal(freshOnly.chosen_action, 'fresh');
  assert.equal(freshOnly.handoff_mode, null);
  assert.equal(freshOnly.handoff_packet, null);
});

test('Swarm records HandoffPacket on turn finish and injects it ahead of raw board history on cross-CLI fork & model switch', async (t) => {
  const root = makeTempDir(t);
  const repoDir = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  initGitRepo(repoDir, {
    'engine.mjs': 'export const v = 1;\n',
    'util.mjs': 'export const u = 1;\n',
  });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    execution: { default_cli: 'auto' },
    routing_policy: { work_split: 'balanced', default_tier: 'sonnet' },
  }));

  // 1. boundForkHistory places structured handoffPrompt AHEAD OF truncated raw board history
  const handoffHeader = '## Portable Cross-CLI Handoff Packet\n- Source: cli=claude | model=claude/sonnet\n- Fresh: engine.mjs';
  const noisyPosts = Array.from({ length: 10 }, (_, idx) => ({
    seq: idx + 1,
    text: `noisy-post-${idx + 1} ` + 'x'.repeat(250),
  }));
  const combined = boundForkHistory(noisyPosts, { maxChars: 1000, handoffPrompt: handoffHeader });
  assert.ok(combined.startsWith(handoffHeader), 'handoffPrompt must appear ahead of raw board history');
  assert.ok(combined.includes('[earlier history truncated]'));
  assert.ok(combined.length <= 1000);

  // 2. Spawn claude scout worker and finish its turn -> persists HandoffPacket
  const magpieConfigDir = join(root, 'magpie');
  mkdirSync(magpieConfigDir, { recursive: true });
  const dispatches = [];
  const engineOpts = {
    configPath,
    sessionsDir,
    magpieConfigDir,
    root: repoDir,
    env: { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, MAGPIE_CONFIG_DIR: magpieConfigDir },
    dispatchRunImpl: async (args, opts) => {
      dispatches.push({ args, opts });
      return {
        run_id: args.run_id,
        session_id: args.session_id || `sess-${args.swarm_agent}`,
        cli: args.cli === 'auto' ? 'codex' : args.cli,
        model: args.model || (args.cli === 'claude' ? 'claude/sonnet' : 'codex/gpt-6.3-astra'),
        cwd: args.cwd,
        source_cwd: args.cwd,
      };
    },
    readRunImpl: () => null,
  };

  const swarmId = 'swarm-cross-cli-handoff';
  const addedScout = await handleSwarmAction({
    action: 'add',
    swarm_id: swarmId,
    name: 'scout-claude',
    cli: 'claude',
    model: 'claude/sonnet',
    access: 'inspect',
    brief: 'Inspect engine.mjs and util.mjs for race conditions',
    cwd: repoDir,
  }, engineOpts);
  const scoutWorker = addedScout.workers[0];

  // Scout posts several progress updates on board
  await handleBoardAction({
    action: 'post',
    swarm_id: swarmId,
    from: 'scout-claude',
    text: 'Decision: guard queue drain in engine.mjs before retry.',
  }, engineOpts);

  const fin = await onWorkerTurnFinished({
    swarmId,
    swarmAgent: 'scout-claude',
    runId: scoutWorker.run_id,
    sessionId: scoutWorker.session_id,
    startedAt: new Date(Date.now() - 2000).toISOString(),
    outcome: {
      state: 'finished',
      cwd: repoDir,
      cli: 'claude',
      model: 'claude/sonnet',
      verify_cmd: 'node --test tests/engine.mjs',
      verify_status: 'passed',
      progress: { touched_files: ['engine.mjs', 'util.mjs'] },
    },
    result: {
      text: 'Root cause: engine.mjs drops lock on retry. util.mjs is clean.',
      commands: [{ command: 'node --test tests/engine.mjs', exit_code: 0, output: '2 passed' }],
    },
    ...engineOpts,
  });
  assert.ok(fin.handoff_packet_id, 'onWorkerTurnFinished must persist a HandoffPacket');

  const stored = loadLatestHandoffPacket(sessionsDir, { cwd: repoDir, swarmId, fromWorker: 'scout-claude' });
  assert.ok(stored);
  assert.equal(stored.id, fin.handoff_packet_id);
  assert.equal(stored.from_cli, 'claude');
  assert.equal(stored.touched_files.length, 2);

  // 3. Advance HEAD and modify util.mjs while leaving engine.mjs fresh, then cross-CLI fork to codex!
  writeFileSync(join(repoDir, 'util.mjs'), 'export const u = 99;\n');
  commitAll(repoDir, 'modify util.mjs after scout');

  await handleSwarmAction({
    action: 'add',
    swarm_id: swarmId,
    name: 'builder-codex',
    fork: 'scout-claude',
    cli: 'codex',
    model: 'codex/gpt-6.3-astra',
    access: 'change',
    brief: 'Apply the engine.mjs fix identified by @scout-claude',
    cwd: repoDir,
  }, engineOpts);

  const builderLaunch = dispatches.find((d) => d.args.swarm_agent === 'builder-codex');
  assert.ok(builderLaunch);
  const handoffIdx = builderLaunch.args.goal.indexOf('## Portable Cross-CLI Handoff Packet');
  const rawBoardIdx = builderLaunch.args.goal.indexOf('Decision: guard queue drain');
  assert.ok(handoffIdx >= 0, 'cross-CLI fork must inject Portable Cross-CLI Handoff Packet');
  assert.ok(rawBoardIdx > handoffIdx, 'structured HandoffPacket must be injected ahead of raw board history');
  assert.match(builderLaunch.args.goal, /`engine\.mjs` .* \[FRESH\]/);
  assert.match(builderLaunch.args.goal, /`util\.mjs` .* \[STALE/);
  assert.match(builderLaunch.args.goal, /Everything before this turn is @scout-claude's memory/);

  // 4. Cross-CLI runtime switch via action='model' also injects the worker's HandoffPacket
  await handleSwarmAction({
    action: 'model',
    swarm_id: swarmId,
    name: 'scout-claude',
    cli: 'gemini',
    model: 'gemini/gemini-2.5-pro',
    reason: 'Cross-CLI verifier handoff',
  }, engineOpts);

  const switchLaunch = dispatches.at(-1);
  assert.equal(switchLaunch.args.cli, 'gemini');
  assert.match(switchLaunch.args.goal, /## Portable Cross-CLI Handoff Packet/);
  assert.match(switchLaunch.args.goal, /`engine\.mjs` .* \[FRESH\]/);
  assert.match(switchLaunch.args.goal, /Switching runtime to gemini\/gemini-2\.5-pro/);
});
