import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stagePluginBundle, validatePluginBundle } from '../core/agy-install.mjs';
import { isStaleLockFile, runDoctor } from '../core/cli-doctor.mjs';
import { pruneCodexHomeSessions, pruneCodexHomeTemps, pruneOldRunLogs } from '../core/db-compact.mjs';
import { clearCliHelpCache, probeCliHelp } from '../core/runners/detect.mjs';
import { readTokenRatio } from '../magpie_plugin/lib/token-ratio.mjs';
import {
  formatCliError, formatDoctorReport, formatRootHelp, formatUnifiedDiff,
  isUsageError, resolveOutputMode, stripAnsi, supportsColor,
} from '../core/cli-format.mjs';
import { collectWatchSnapshot, renderWatchFrame } from '../core/cli-watch.mjs';
import { GEMPT_VERSION } from '../core/config.mjs';
import { resolveNodeExecutable } from '../core/node-executable.mjs';
import { upsertRunIndex } from '../core/run-store.mjs';
import { ensureSwarm, postBoardMessage, upsertWorker } from '../core/swarm-bus.mjs';
import { ensureShareWorktree } from '../core/worktrees.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'bin', 'gempt.mjs');

function git(cwd, ...args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout;
}

function makeFixture(t, prefix = 'gempt-cli-dx-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const configPath = join(configDir, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const agyDir = join(root, 'agy-plugin');
  const binDir = join(root, 'bin');
  const worktreesDir = join(root, 'worktrees');
  const repo = join(root, 'repo');
  for (const dir of [home, configDir, sessionsDir, magpieDir, binDir, repo]) {
    mkdirSync(dir, { recursive: true });
  }
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test User');
  writeFileSync(join(repo, 'app.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial');

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: magpieDir,
    GEMPT_AGY_PLUGIN_DIR: agyDir,
    GEMPT_BIN_DIR: binDir,
    GEMPT_WORKTREES_DIR: worktreesDir,
    GEMPT_OPENCODE_POOL_DIR: join(root, 'opencode-pool'),
    NO_COLOR: '1',
  };
  return { root, home, configDir, configPath, sessionsDir, magpieDir, agyDir, binDir, worktreesDir, repo, env };
}

async function startMockServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { port, url: `http://127.0.0.1:${port}` };
}

function writeRunFixture(sessionsDir, runId, stateObj, events = []) {
  const dir = join(sessionsDir, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  const record = {
    run_id: runId,
    session_id: `sess-${runId.slice(0, 6)}`,
    state: 'finished',
    cli: 'codex',
    cwd: '/tmp/repo',
    title: 'Sample run',
    goal: 'Inspect repository',
    created_at: new Date().toISOString(),
    started_at: new Date(Date.now() - 12_000).toISOString(),
    updated_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    ...stateObj,
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(record));
  if (events.length) {
    writeFileSync(join(dir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  }
  return record;
}

test('runDoctor checks Node version, config, Magpie/panel, runner auth/version states, shims, plugin skew/collision, storage & Windows ACL', async (t) => {
  const f = makeFixture(t, 'gempt-doctor-unit-');

  // Mock Magpie gateway + live console ping server
  const mockMagpie = await startMockServer(t, (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'codex/gpt-5.4' }, { id: 'openai/gpt-5' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const mockConsole = await startMockServer(t, (req, res) => {
    res.writeHead(req.url === '/api/ping' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  // Write valid config + plugin skew + dual-install mcpTools collision
  writeFileSync(f.configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: mockMagpie.url },
    tiers: { sonnet: { consult_model: 'codex/gpt-5.4' } },
    routing_policy: { default_tier: 'sonnet' },
  }));
  mkdirSync(f.agyDir, { recursive: true });
  writeFileSync(join(f.agyDir, 'plugin.json'), JSON.stringify({ name: 'gempt', version: '0.9.0' }));
  writeFileSync(join(f.magpieDir, 'plugins.json'), JSON.stringify({
    plugins: [{ spec: 'github:Tesla-SHT/gempt', options: { mcpTools: true, port: mockConsole.port } }],
  }));

  // Fake CLI binaries in an isolated PATH:
  // - claude: present & authenticated (env) -> ready
  // - kimi: present & unauthenticated -> unauthenticated
  // - grok: present & broken version probe -> unsupported
  const fakeBin = join(f.root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const makeFakeCli = (name, script) => {
    const p = join(fakeBin, name);
    writeFileSync(p, `#!/usr/bin/env sh\n${script}\n`, { mode: 0o755 });
    chmodSync(p, 0o755);
    return p;
  };
  const claudeBin = makeFakeCli('claude', 'echo "2.1.5"');
  const kimiBin = makeFakeCli('kimi', 'echo "1.4.2"');
  const grokBin = makeFakeCli('grok', 'echo "boom" >&2; exit 2');

  // Seed storage issues: stale lock (dead PID), active lock (current PID), stale cursor (>7d), fresh cursor, orphan worktree
  const staleLock = join(f.sessionsDir, 'stale.lock');
  const liveLock = join(f.sessionsDir, 'live.lock');
  writeFileSync(staleLock, JSON.stringify({ pid: 2147483000 }));
  writeFileSync(liveLock, JSON.stringify({ pid: process.pid }));
  const cursorsDir = join(f.sessionsDir, '.fresh-cursors');
  mkdirSync(cursorsDir, { recursive: true });
  const oldCursor = join(cursorsDir, 'old-conv.json');
  const freshCursor = join(cursorsDir, 'fresh-conv.json');
  const receiptJournal = join(cursorsDir, 'run-receipts-v2.jsonl');
  writeFileSync(oldCursor, '{}');
  writeFileSync(freshCursor, '{}');
  writeFileSync(receiptJournal, '');
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  utimesSync(oldCursor, tenDaysAgo, tenDaysAgo);
  ensureShareWorktree(f.repo, 'orphan-wt', f.env);

  const testEnv = {
    ...f.env,
    PATH: `${fakeBin}:${f.binDir}:/usr/bin:/bin`,
    ANTHROPIC_API_KEY: 'sk-test-key',
    KIMI_API_KEY: '',
    MOONSHOT_API_KEY: '',
    XAI_API_KEY: '',
    GROK_API_KEY: '',
  };

  // Run doctor with simulated old Node + simulated orphaned opencode serve + mocked runner probes
  const report = await runDoctor({
    configPath: f.configPath,
    sessionsDir: f.sessionsDir,
    magpieConfigDir: f.magpieDir,
    antigravityPluginDir: f.agyDir,
    agyBinDir: f.binDir,
    cwd: f.repo,
    env: testEnv,
    nodeVersion: '20.11.0',
    platform: 'linux',
    listProcesses: () => [
      { pid: 90001, ppid: 1, rssKb: 65536, args: 'opencode serve --hostname 127.0.0.1 --port 41234' },
      { pid: 90002, ppid: 1, rssKb: 32768, args: 'opencode serve --hostname 127.0.0.1 --port 41235' },
    ],
    probeVersionFn: async (binPath) => {
      if (binPath === claudeBin) return { ok: true, version: '2.1.5' };
      if (binPath === kimiBin) return { ok: true, version: '1.4.2' };
      if (binPath === grokBin) return { ok: false, version: '', error: 'exit 2' };
      return { ok: true, version: '1.0.0' };
    },
  });

  assert.equal(report.ok, false);
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId.node_git.status, 'fail');
  assert.equal(byId.config_sessions.status, 'pass');
  assert.equal(byId.magpie_gateway.status, 'pass');
  assert.equal(byId.magpie_gateway.data.panel_url, `${mockConsole.url}/`);
  assert.equal(byId.magpie_gateway.data.panel_reachable, true);

  const runnersById = Object.fromEntries(byId.runner_clis.runners.map((r) => [r.id, r]));
  assert.equal(runnersById.claude.status, 'ready');
  assert.equal(runnersById.claude.version, '2.1.5');
  assert.equal(runnersById.kimi.status, 'unauthenticated');
  assert.equal(runnersById.grok.status, 'unsupported');
  assert.equal(runnersById.acp.status, 'missing');

  assert.equal(byId.agy_plugin_sync.status, 'warn');
  assert.equal(byId.agy_plugin_sync.data.version_skew, true);
  assert.equal(byId.agy_plugin_sync.data.dual_install_collision, true);

  assert.equal(byId.storage_hygiene.status, 'warn');
  assert.equal(byId.storage_hygiene.data.stale_locks, 1);
  assert.equal(byId.storage_hygiene.data.fresh_cursors_stale, 1);
  assert.equal(byId.storage_hygiene.data.worktrees_orphaned, 1);
  assert.equal(byId.storage_hygiene.data.opencode_orphans.count, 2);
  assert.equal(byId.storage_hygiene.data.opencode_orphans.total_rss_mb, 96);
  assert.equal(byId.windows_sandbox_acl.status, 'skip');

  // Verify NO_COLOR human report formatting contains zero ANSI escapes
  const text = formatDoctorReport(report, { color: false });
  assert.equal(text, stripAnsi(text));
  assert.match(text, /GemPT Doctor/);
  assert.match(text, /dual-install mcpTools collision/);

  // Now test --fix safe auto-remediation (must preserve liveLock, freshCursor, receiptJournal!)
  const fixed = await runDoctor({
    configPath: f.configPath,
    sessionsDir: f.sessionsDir,
    magpieConfigDir: f.magpieDir,
    antigravityPluginDir: f.agyDir,
    agyBinDir: f.binDir,
    cwd: f.repo,
    fix: true,
    env: testEnv,
    nodeVersion: '22.13.0',
    platform: 'linux',
    listProcesses: () => [],
  });
  assert.equal(existsSync(staleLock), false);
  assert.equal(existsSync(liveLock), true);
  assert.equal(existsSync(oldCursor), false);
  assert.equal(existsSync(freshCursor), true);
  assert.equal(existsSync(receiptJournal), true);
  assert.ok(fixed.fixes_applied.some((msg) => msg.includes('stale .lock')));
  assert.ok(fixed.fixes_applied.some((msg) => msg.includes('stale .fresh-cursors')));
  assert.ok(fixed.fixes_applied.some((msg) => msg.includes('Git worktree metadata')));

  // Test proactive Windows .sandbox-bin ACL check
  const sandboxDir = join(f.configDir, 'codex-home', '.sandbox-bin');
  mkdirSync(sandboxDir, { recursive: true });
  const winReport = await runDoctor({
    configPath: f.configPath,
    sessionsDir: f.sessionsDir,
    magpieConfigDir: f.magpieDir,
    antigravityPluginDir: f.agyDir,
    agyBinDir: f.binDir,
    cwd: f.repo,
    env: { ...testEnv, USERPROFILE: f.home },
    nodeVersion: '22.13.0',
    platform: 'win32',
    listProcesses: () => [],
    runIcacls: () => ({ status: 0, stdout: `${sandboxDir} BUILTIN\\Users:(DENY)(W)\n`, stderr: '' }),
  });
  const winAcl = winReport.checks.find((c) => c.id === 'windows_sandbox_acl');
  assert.equal(winAcl.status, 'warn');
  assert.match(winAcl.hint, /icacls .*\/grant "%USERNAME%:\(OI\)\(CI\)F" \/t/);
  assert.ok(winReport.manual_remediations.some((m) => m.command.includes('icacls')));
});

test('gempt doctor CLI supports --json, --fix --compact, and missing config hint', async (t) => {
  const f = makeFixture(t, 'gempt-doctor-cli-');
  // Seed a run in runs.sqlite so --compact has a DB to compact
  upsertRunIndex({
    run_id: 'a'.repeat(32),
    session_id: 's1',
    state: 'finished',
    cwd: f.repo,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    result: { text: 'ok', commands: [{ command: 'echo hi', exit_code: 0, output: 'X'.repeat(4000) }] },
  }, { sessionsDir: f.sessionsDir });

  // Without config.json, doctor should report config_sessions warn with `gempt init` hint
  const res = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--json', '--fix', '--compact'], {
    cwd: f.repo,
    env: { ...f.env, MAGPIE_ADDR: 'http://127.0.0.1:1' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  // Magpie is unreachable -> exit code 1, valid JSON output
  assert.equal(res.status, 1, res.stderr);
  const parsed = JSON.parse(res.stdout);
  const cfgCheck = parsed.checks.find((c) => c.id === 'config_sessions');
  assert.equal(cfgCheck.status, 'warn');
  assert.match(cfgCheck.hint, /gempt init/);
  assert.ok(parsed.fixes_applied.some((msg) => msg.includes('Compacted runs.sqlite')));

  // Human mode respects NO_COLOR=1
  const human = spawnSync(process.execPath, [CLI_PATH, 'doctor'], {
    cwd: f.repo,
    env: { ...f.env, MAGPIE_ADDR: 'http://127.0.0.1:1', NO_COLOR: '1' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(human.stdout, stripAnsi(human.stdout));
  assert.match(human.stdout, /GemPT Doctor/);
  assert.match(human.stdout, /gempt init/);
});

test('CLI DX: grouped --help, smart TTY/json/human modes, NO_COLOR, and contextual errors without usage wall', async (t) => {
  const f = makeFixture(t, 'gempt-dx-help-');

  const help = await execFileAsync(process.execPath, [CLI_PATH, '--help'], { env: f.env });
  assert.match(help.stdout, /^Usage: gempt </);
  assert.match(help.stdout, /Setup & Diagnostics/);
  assert.match(help.stdout, /Run & Observe/);
  assert.match(help.stdout, /Worktrees/);
  assert.match(help.stdout, /Common Workflows/);
  assert.match(help.stdout, /gempt doctor --fix/);
  assert.match(help.stdout, /gempt watch/);

  // Smart output mode resolution
  assert.equal(resolveOutputMode({ command: 'doctor', isTTY: false }), 'human');
  assert.equal(resolveOutputMode({ command: 'doctor', json: true, isTTY: true }), 'json');
  assert.equal(resolveOutputMode({ command: 'logs', isTTY: false }), 'human');
  assert.equal(resolveOutputMode({ command: 'worktree', action: 'list', isTTY: false }), 'human');
  assert.equal(resolveOutputMode({ command: 'worktree', action: 'diff', isTTY: false }), 'json');
  assert.equal(resolveOutputMode({ command: 'worktree', action: 'diff', isTTY: true }), 'human');
  assert.equal(resolveOutputMode({ command: 'worktree', action: 'diff', human: true, isTTY: false }), 'human');
  assert.equal(resolveOutputMode({ command: 'status', isTTY: false }), 'json');
  assert.equal(resolveOutputMode({ command: 'status', isTTY: true }), 'human');
  assert.equal(supportsColor({ isTTY: true }, { NO_COLOR: '1' }), false);
  assert.equal(supportsColor({ isTTY: true }, {}), true);

  // Runtime error (missing config on `gempt tier`) gives contextual Hint WITHOUT dumping full usage wall
  const missingCfg = spawnSync(process.execPath, [CLI_PATH, 'tier'], { env: f.env, encoding: 'utf8' });
  assert.equal(missingCfg.status, 1);
  assert.match(missingCfg.stderr, /Error:.*config not found/i);
  assert.match(missingCfg.stderr, /Hint:.*gempt init/);
  assert.doesNotMatch(missingCfg.stderr, /Usage: gempt tier/);

  // Usage error still prints usage
  const badFlag = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--nonexistent-flag'], { env: f.env, encoding: 'utf8' });
  assert.equal(badFlag.status, 1);
  assert.match(badFlag.stderr, /Usage: gempt doctor/);
  assert.equal(isUsageError(new Error('Unknown command foo')), true);
  assert.equal(isUsageError(new Error('GemPT config not found: /tmp/x')), false);
  assert.match(formatCliError(new Error('GemPT config not found: /tmp/x'), { configPath: '/tmp/x', color: false }), /Hint:.*gempt init/);
  assert.match(formatRootHelp({ version: GEMPT_VERSION, color: false }), /GemPT CLI/);
});

test('gempt worktree list, readable diff, apply --check/--3way, discard [--force], and prune', async (t) => {
  const f = makeFixture(t, 'gempt-wt-cli-');
  const wt = ensureShareWorktree(f.repo, 'sess-wt1', f.env);
  const runId = 'b'.repeat(32);
  writeRunFixture(f.sessionsDir, runId, {
    session_id: 'sess-wt1',
    cwd: wt.cwd,
    worktree_path: wt.worktree_root,
    source_cwd: f.repo,
    state: 'finished',
  });

  // Modify line 5 in worktree and line 1 in source repo (non-overlapping -> needs --3way if context collides or clean apply)
  writeFileSync(join(wt.worktree_root, 'app.txt'), 'line1\nline2\nline3\nline4\nline5-worker\n');

  // 1. worktree list (human & json)
  const listHuman = await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'list'], { cwd: f.repo, env: f.env });
  assert.match(listHuman.stdout, /GemPT Share Worktrees/);
  assert.match(listHuman.stdout, /bbbbbbbbbb/);
  assert.match(listHuman.stdout, /dirty/);

  const listJson = JSON.parse((await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'list', '--json'], { cwd: f.repo, env: f.env })).stdout);
  assert.equal(listJson.worktrees.length, 1);
  assert.equal(listJson.worktrees[0].run_id, runId);
  assert.equal(listJson.worktrees[0].dirty, true);

  // 2. worktree diff --human prints real unified diff (NOT JSON-escaped \n!)
  const diffHuman = await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'diff', runId, '--human'], { cwd: f.repo, env: f.env });
  assert.match(diffHuman.stdout, /\+line5-worker/);
  assert.match(diffHuman.stdout, /-line5/);
  assert.doesNotMatch(diffHuman.stdout, /\\n/);
  // Also test colorized unified diff formatter directly
  const colorDiff = formatUnifiedDiff({ diff: 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n', stat: ' a | 2 +-', untracked_files: ['u.txt'] }, { color: true });
  assert.match(colorDiff, /\x1b\[32m\+new/);
  assert.match(colorDiff, /\x1b\[31m-old/);
  assert.match(stripAnsi(colorDiff), /Untracked files \(1\)/);

  // 3. Advance main repo on line 2 (overlapping 3-line unified diff context of line 5 -> plain git apply fails, --3way merges cleanly!)
  writeFileSync(join(f.repo, 'app.txt'), 'line1\nline2-source\nline3\nline4\nline5\n');
  git(f.repo, 'add', 'app.txt');
  git(f.repo, 'commit', '-qm', 'main advance');
  const plainFail = spawnSync(process.execPath, [CLI_PATH, 'worktree', 'apply', runId, '--check'], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(plainFail.status, 1);
  assert.match(plainFail.stderr, /Hint:.*--3way/);

  const apply3Way = await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'apply', runId, '--3way', '--json'], { cwd: f.repo, env: f.env });
  const applyParsed = JSON.parse(apply3Way.stdout);
  assert.equal(applyParsed.ok, true);
  assert.equal(applyParsed.applied, true);
  assert.equal(applyParsed.three_way, true);
  assert.equal(readFileSync(join(f.repo, 'app.txt'), 'utf8'), 'line1\nline2-source\nline3\nline4\nline5-worker\n');

  // 4. worktree discard refuses dirty without --force, succeeds with --force
  const discardRefused = spawnSync(process.execPath, [CLI_PATH, 'worktree', 'discard', runId], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(discardRefused.status, 1);
  assert.match(discardRefused.stderr, /Hint:.*--force/);
  assert.equal(existsSync(wt.worktree_root), true);

  const discardForced = await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'discard', runId, '--force', '--json'], { cwd: f.repo, env: f.env });
  assert.equal(JSON.parse(discardForced.stdout).discarded, true);
  assert.equal(existsSync(wt.worktree_root), false);

  // 5. worktree prune removes clean worktrees
  const wtClean = ensureShareWorktree(f.repo, 'sess-clean', f.env);
  const pruneRes = await execFileAsync(process.execPath, [CLI_PATH, 'worktree', 'prune', f.repo, '--max-age-hours', '0', '--json'], { cwd: f.repo, env: f.env });
  assert.ok(JSON.parse(pruneRes.stdout).removed.includes(wtClean.worktree_root));
});

test('gempt logs <run_id> renders timeline, --tail, --json, and --follow until terminal state', async (t) => {
  const f = makeFixture(t, 'gempt-logs-cli-');
  const runId = 'c'.repeat(32);
  writeRunFixture(f.sessionsDir, runId, {
    state: 'finished',
    title: 'Build parser',
    result: { text: 'All tests passed.', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 120 } },
  }, [
    { method: 'item/completed', params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test', exitCode: 0, aggregatedOutput: '10 passing\n' } } },
    { method: 'item/completed', params: { item: { id: 'f-1', type: 'fileChange', changes: [{ path: 'src/parser.mjs' }] } } },
    { method: 'item/completed', params: { item: { id: 'msg-1', type: 'agentMessage', text: 'All tests passed.' } } },
  ]);

  const humanLogs = await execFileAsync(process.execPath, [CLI_PATH, 'logs', runId, '--tail', '10'], { env: f.env });
  assert.match(humanLogs.stdout, /Build parser/);
  assert.match(humanLogs.stdout, /\$ npm test/);
  assert.match(humanLogs.stdout, /exit 0/);
  assert.match(humanLogs.stdout, /src\/parser\.mjs/);
  assert.match(humanLogs.stdout, /All tests passed/);

  const jsonLogs = JSON.parse((await execFileAsync(process.execPath, [CLI_PATH, 'logs', runId, '--json'], { env: f.env })).stdout);
  assert.equal(jsonLogs.run.run_id, runId);
  assert.equal(jsonLogs.timeline.length, 3);

  // Test --follow exits when active run transitions to finished
  const liveRunId = 'd'.repeat(32);
  writeRunFixture(f.sessionsDir, liveRunId, { state: 'running', pid: process.pid, title: 'Live follow' }, [
    { method: 'item/completed', params: { item: { id: 'cmd-live-1', type: 'commandExecution', command: 'echo step1', exitCode: 0, aggregatedOutput: 'step1' } } },
  ]);
  const followChild = spawn(process.execPath, [CLI_PATH, 'logs', liveRunId, '--follow'], { env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let followOut = '';
  followChild.stdout.on('data', (chunk) => { followOut += chunk.toString('utf8'); });
  setTimeout(() => {
    writeRunFixture(f.sessionsDir, liveRunId, { state: 'finished', pid: process.pid, title: 'Live follow' }, [
      { method: 'item/completed', params: { item: { id: 'cmd-live-1', type: 'commandExecution', command: 'echo step1', exitCode: 0, aggregatedOutput: 'step1' } } },
      { method: 'item/completed', params: { item: { id: 'msg-live-2', type: 'agentMessage', text: 'Follow done!' } } },
    ]);
  }, 350);
  const code = await new Promise((resolve) => followChild.on('close', resolve));
  assert.equal(code, 0);
  assert.match(followOut, /echo step1/);
  assert.match(followOut, /Follow done!/);
  assert.match(followOut, /State changed: finished/);
});

test('gempt ui [--print|--json] and gempt watch [--once] render console URL, pending ask_gemini alerts, and swarm roster', async (t) => {
  const f = makeFixture(t, 'gempt-ui-watch-');
  const mockConsole = await startMockServer(t, (req, res) => {
    res.writeHead(req.url === '/api/ping' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  writeFileSync(join(f.magpieDir, 'plugins.json'), JSON.stringify({
    plugins: [{ spec: 'github:Tesla-SHT/gempt', options: { port: mockConsole.port } }],
  }));

  // 1. gempt ui --print & --json
  const uiPrint = await execFileAsync(process.execPath, [CLI_PATH, 'ui', '--print'], { env: f.env });
  assert.equal(uiPrint.stdout.trim(), `${mockConsole.url}/`);
  const uiJson = JSON.parse((await execFileAsync(process.execPath, [CLI_PATH, 'ui', '--json'], { env: f.env })).stdout);
  assert.equal(uiJson.ok, true);
  assert.equal(uiJson.port, mockConsole.port);
  assert.equal(uiJson.running, true);

  // 2. Seed waiting_gemini run + swarm roster for watch
  const askRunId = 'e'.repeat(32);
  writeRunFixture(f.sessionsDir, askRunId, {
    state: 'waiting_gemini',
    pid: process.pid,
    title: 'Migration check',
    pending_tool_call: {
      call_id: 'call_42',
      tool: 'ask_gemini',
      arguments: { reason: 'decision', question: 'Keep legacy SQLite index?' },
    },
  });
  await ensureSwarm({ swarmId: 'sw-watch', title: 'Overhaul Swarm', cwd: f.repo, sessionsDir: f.sessionsDir });
  await upsertWorker('sw-watch', { name: 'cli-dx', state: 'working', cli: 'codex', model: 'codex/gpt-5.4' }, { sessionsDir: f.sessionsDir });
  await postBoardMessage('sw-watch', { from_agent: 'cli-dx', text: 'Working on doctor' }, { sessionsDir: f.sessionsDir });

  const snapshot = await collectWatchSnapshot({
    configPath: f.configPath,
    sessionsDir: f.sessionsDir,
    magpieConfigDir: f.magpieDir,
    env: f.env,
  });
  assert.equal(snapshot.counts.active, 1);
  assert.equal(snapshot.counts.pending_alerts, 1);
  assert.equal(snapshot.swarms.length, 1);
  assert.equal(snapshot.swarms[0].title, 'Overhaul Swarm');
  assert.equal(snapshot.swarms[0].head, 1);
  assert.equal(snapshot.swarms[0].roster[0].name, 'cli-dx');

  const frame = renderWatchFrame(snapshot, { selectedIndex: 0, showDetail: true, activeOnly: false }, { width: 100, color: false });
  assert.match(frame, /Pending ask_gemini Alerts \(1\)/);
  assert.match(frame, /Keep legacy SQLite index\?/);
  assert.match(frame, /gempt reply-tool e{32} call_42/);
  assert.match(frame, /Overhaul Swarm/);
  assert.match(frame, /cli-dx/);
  assert.match(frame, /Selected Run/);

  const watchCli = await execFileAsync(process.execPath, [CLI_PATH, 'watch', '--once'], { env: f.env });
  assert.match(watchCli.stdout, /GemPT Watch/);
  assert.match(watchCli.stdout, /Pending ask_gemini Alerts/);
  assert.match(watchCli.stdout, /Overhaul Swarm/);
});

test('core/agy-install.mjs requires Node.js 22.13+ message and omits dead runtime/magpie_plugin/ui/http.js', async (t) => {
  const f = makeFixture(t, 'gempt-agy-fix-');
  const source = readFileSync(join(REPO_ROOT, 'core', 'agy-install.mjs'), 'utf8');
  assert.match(source, /Node\.js 22\.13\+ is required/);
  assert.doesNotMatch(source, /Node\.js 20\.11\+/);

  const staged = join(f.root, 'staged');
  stagePluginBundle(staged, { portable: true });
  assert.equal(existsSync(join(staged, 'runtime', 'magpie_plugin', 'ui', 'http.js')), false);
  await validatePluginBundle(staged, resolveNodeExecutable(), f.env, { portable: true });
});

test('hygiene maintenance: live daemon lock protection, old log & codex-home pruning, worktree prune --all, and non-poisoned help cache', async (t) => {
  const f = makeFixture(t, 'gempt-maint-hygiene-');
  const nowMs = Date.now();
  const oldDate = new Date(nowMs - 20 * 24 * 3600 * 1000);

  // 1. Live "<pid> <uuid>" daemon lock AND live "<pid>:<ts>" long-running .node.lock are NEVER stale while PID is alive
  const liveLock = join(f.configDir, 'app-server.json.lock');
  writeFileSync(liveLock, `${process.pid} 11927c39-f3c6-4986-bcd2-d46fc6fbf528`);
  utimesSync(liveLock, oldDate, oldDate);
  assert.equal(isStaleLockFile(liveLock, nowMs, { isPidAlive: () => true }), false);
  assert.equal(isStaleLockFile(liveLock, nowMs, { isPidAlive: () => false }), true);
  const liveOpLock = join(f.sessionsDir, 'exec-long.node.lock');
  writeFileSync(liveOpLock, `${process.pid}:${nowMs - 600_000}`);
  utimesSync(liveOpLock, oldDate, oldDate);
  assert.equal(isStaleLockFile(liveOpLock, nowMs, { isPidAlive: () => true }), false);
  assert.equal(isStaleLockFile(liveOpLock, nowMs, { isPidAlive: () => false }), true);

  // 2. pruneOldRunLogs cleans bulky events.jsonl/worker.stderr.log ONLY on >14d terminal runs, preserving state.json/commands.jsonl
  const oldRunDir = join(f.sessionsDir, 'runs', '1'.repeat(32));
  const recentRunDir = join(f.sessionsDir, 'runs', '2'.repeat(32));
  const activeRunDir = join(f.sessionsDir, 'runs', '3'.repeat(32));
  for (const d of [oldRunDir, recentRunDir, activeRunDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(oldRunDir, 'state.json'), JSON.stringify({ state: 'finished', finished_at: oldDate.toISOString() }));
  writeFileSync(join(oldRunDir, 'events.jsonl'), 'x'.repeat(2048));
  writeFileSync(join(oldRunDir, 'worker.stderr.log'), 'err'.repeat(200));
  writeFileSync(join(oldRunDir, 'commands.jsonl'), '{"cmd":"ok"}\n');
  writeFileSync(join(recentRunDir, 'state.json'), JSON.stringify({ state: 'finished', finished_at: new Date(nowMs - 3600_000).toISOString() }));
  writeFileSync(join(recentRunDir, 'events.jsonl'), 'keep-recent');
  writeFileSync(join(activeRunDir, 'state.json'), JSON.stringify({ state: 'running', updated_at: oldDate.toISOString() }));
  writeFileSync(join(activeRunDir, 'events.jsonl'), 'keep-active');

  const logPrune = pruneOldRunLogs(f.sessionsDir, { nowMs, dryRun: false });
  assert.equal(logPrune.pruned_runs, 1);
  assert.equal(logPrune.pruned_files, 2);
  assert.equal(existsSync(join(oldRunDir, 'events.jsonl')), false);
  assert.equal(existsSync(join(oldRunDir, 'worker.stderr.log')), false);
  assert.equal(existsSync(join(oldRunDir, 'state.json')), true);
  assert.equal(existsSync(join(oldRunDir, 'commands.jsonl')), true);
  assert.equal(existsSync(join(recentRunDir, 'events.jsonl')), true);
  assert.equal(existsSync(join(activeRunDir, 'events.jsonl')), true);

  // 3. pruneCodexHomeTemps cleans BOTH .tmp and tmp while protecting tmp/arg0-linux; pruneCodexHomeSessions cleans >14d rollout files
  const codexHome = join(f.configDir, 'codex-home');
  mkdirSync(join(codexHome, '.tmp', 'old-dot'), { recursive: true });
  mkdirSync(join(codexHome, 'tmp', 'old-plain'), { recursive: true });
  mkdirSync(join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0live'), { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '11', '01'), { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '12', '25'), { recursive: true });
  writeFileSync(join(codexHome, '.tmp', 'old-dot', 'a.txt'), '1234');
  writeFileSync(join(codexHome, 'tmp', 'old-plain', 'b.txt'), '5678');
  writeFileSync(join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0live', '.lock'), '');
  utimesSync(join(codexHome, '.tmp', 'old-dot', 'a.txt'), oldDate, oldDate);
  utimesSync(join(codexHome, '.tmp', 'old-dot'), oldDate, oldDate);
  utimesSync(join(codexHome, 'tmp', 'old-plain', 'b.txt'), oldDate, oldDate);
  utimesSync(join(codexHome, 'tmp', 'old-plain'), oldDate, oldDate);
  utimesSync(join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0live', '.lock'), oldDate, oldDate);
  utimesSync(join(codexHome, 'tmp', 'arg0-linux'), oldDate, oldDate);
  const oldRollout = join(codexHome, 'sessions', '2026', '11', '01', 'rollout-old.jsonl');
  const newRollout = join(codexHome, 'sessions', '2026', '12', '25', 'rollout-new.jsonl');
  writeFileSync(oldRollout, '{"old":1}\n');
  writeFileSync(newRollout, '{"new":1}\n');
  utimesSync(oldRollout, oldDate, oldDate);

  const tmpPrune = pruneCodexHomeTemps(codexHome, { nowMs, dryRun: false });
  assert.equal(tmpPrune.pruned, 2);
  assert.equal(existsSync(join(codexHome, 'tmp', 'arg0-linux', 'codex-arg0live', '.lock')), true);
  const sessPrune = pruneCodexHomeSessions(codexHome, { nowMs, dryRun: false });
  assert.equal(sessPrune.pruned, 1);
  assert.equal(existsSync(oldRollout), false);
  assert.equal(existsSync(newRollout), true);

  // 4. gempt worktree prune --all cleans clean worktrees across multiple repos while keeping dirty ones
  const repo2 = join(f.root, 'repo2');
  mkdirSync(repo2, { recursive: true });
  git(repo2, 'init', '-q');
  git(repo2, 'config', 'user.email', 'test@example.com');
  git(repo2, 'config', 'user.name', 'Test User');
  writeFileSync(join(repo2, 'b.txt'), 'hello\n');
  git(repo2, 'add', '.');
  git(repo2, 'commit', '-qm', 'init repo2');
  const wtClean1 = ensureShareWorktree(f.repo, 'sess-all-1', f.env);
  const wtClean2 = ensureShareWorktree(repo2, 'sess-all-2', f.env);
  const wtDirty = ensureShareWorktree(repo2, 'sess-all-dirty', f.env);
  writeFileSync(join(wtDirty.worktree_root, 'b.txt'), 'dirty\n');
  const pruneAll = JSON.parse((await execFileAsync(
    process.execPath,
    [CLI_PATH, 'worktree', 'prune', '--all', '--max-age-hours', '0', '--json'],
    { cwd: f.repo, env: f.env },
  )).stdout);
  assert.ok(pruneAll.removed.includes(wtClean1.worktree_root));
  assert.ok(pruneAll.removed.includes(wtClean2.worktree_root));
  assert.ok(pruneAll.kept.includes(wtDirty.worktree_root));

  // 5. probeCliHelp must NOT cache transient ETIMEDOUT results
  clearCliHelpCache();
  const slowCli = join(f.binDir, 'slow-help.mjs');
  const flagFile = join(f.root, 'slow-once.flag');
  writeFileSync(slowCli, [
    'import { existsSync, writeFileSync } from "node:fs";',
    `const flag = ${JSON.stringify(flagFile)};`,
    'if (!existsSync(flag)) { writeFileSync(flag, "1"); setTimeout(() => process.exit(0), 2000); }',
    'else { console.log("--mode rpc"); process.exit(0); }',
  ].join('\n'));
  const firstProbe = probeCliHelp(slowCli, [], { timeoutMs: 120, env: f.env });
  assert.equal(firstProbe.ok, false);
  const secondProbe = probeCliHelp(slowCli, [], { timeoutMs: 3000, env: f.env });
  assert.equal(secondProbe.ok, true);
  assert.match(secondProbe.text, /--mode rpc/);

  // 6. Monotonic >2MB usage.jsonl binary-search seek is exact and retains 7d cache across 7d -> 1h -> 7d switches
  const bigMagpie = join(f.root, 'big-magpie');
  const emptyBrain = join(f.root, 'empty-brain');
  mkdirSync(bigMagpie, { recursive: true });
  mkdirSync(emptyBrain, { recursive: true });
  const pad = 'p'.repeat(220);
  const lines = [];
  const oldStart = nowMs - 20 * 24 * 3600 * 1000;
  for (let i = 0; i < 8500; i += 1) {
    lines.push(JSON.stringify({ t: new Date(oldStart + i * 60_000).toISOString(), provider: 'codex', model: 'gpt-6.3-astra', in: 10, out: 5, pad }));
  }
  // 50 rows inside 7d (3 days ago) and 20 rows inside 1h (10 min ago)
  const threeDaysAgo = nowMs - 3 * 24 * 3600 * 1000;
  for (let i = 0; i < 50; i += 1) {
    lines.push(JSON.stringify({ t: new Date(threeDaysAgo + i * 1000).toISOString(), provider: 'codex', model: 'gpt-6.3-astra', in: 100, out: 20, pad }));
  }
  const tenMinAgo = nowMs - 10 * 60 * 1000;
  for (let i = 0; i < 20; i += 1) {
    lines.push(JSON.stringify({ t: new Date(tenMinAgo + i * 1000).toISOString(), provider: 'codex', model: 'gpt-6.3-astra', in: 200, out: 30, pad }));
  }
  writeFileSync(join(bigMagpie, 'usage.jsonl'), `${lines.join('\n')}\n`);
  const ratioOpts = { configPath: f.configPath, sessionsDir: f.sessionsDir, brainDir: emptyBrain, magpieConfigDir: bigMagpie, nowMs, cacheTtlMs: 0, env: f.env };
  const r7a = readTokenRatio({ ...ratioOpts, range: '7d' });
  const r1h = readTokenRatio({ ...ratioOpts, range: '1h' });
  const r7b = readTokenRatio({ ...ratioOpts, range: '7d' });
  assert.equal(r7a.sources.magpie_records, 70);
  assert.equal(r1h.sources.magpie_records, 20);
  assert.equal(r7b.sources.magpie_records, 70);
  assert.equal(r7a.sources.usage_truncated, false);
  assert.equal(r7a.gpt.fresh, 50 * 120 + 20 * 230);
});
