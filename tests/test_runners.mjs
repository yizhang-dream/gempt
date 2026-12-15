import { normalizeUsage, cacheHitRatio } from '../core/token-usage.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getExecutionConfig, RUNNER_IDS } from '../core/config.mjs';
import { runSwarmOperation } from '../core/swarm-service.mjs';
import { handleTool } from '../core/mcp-server.mjs';
import { createBoardMcpConfigFile, getBoardMcpSpec } from '../core/runners/journal.mjs';
import { recordFailure, reset } from '../core/runners/circuit-breaker.mjs';
import { runLiveOperation, runSummary } from '../core/live-service.mjs';
import { turnEvidence } from '../core/run-journal.mjs';
import {
  buildRunnerBaseEnv, clearCliHelpCache, cliSupportsFlag, findExecutable, getExecutableSearchDirs,
  probeCliHelp, resolveExecutableInvocation, terminateProcessTree,
} from '../core/runners/detect.mjs';
import {
  CLI_CHOICES, detectAvailableRunners, getRunner, listRunners, preferredRunnerForModel, resolveRunnerId,
} from '../core/runners/registry.mjs';
import { dispatchRun, interruptRun, readRun, reconcileRunState, refreshRun, runDirectory, steerRun, waitForRun } from '../core/runs.mjs';
import { handleBoardAction, handleSwarmAction } from '../core/swarm-engine.mjs';
import { getRunLineage, getSwarmOverview, readBoardMessages } from '../core/swarm-bus.mjs';
import { waitForBoard } from '../core/wait.mjs';
import { readOverview, readState, updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXPECTED_13 = ['codex', 'opencode', 'claude', 'gemini', 'pi', 'step', 'acp', 'cursor', 'kimi', 'grok', 'kilo', 'copilot', 'qoder'];

function makeTmp(t, prefix = 'gempt-runners-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    const poolDir = join(dir, 'oc-pool');
    if (existsSync(poolDir)) {
      try {
        const { closeOpenCodePool } = await import('../core/runners/opencode.mjs');
        await closeOpenCodePool({ all: true, env: { ...process.env, GEMPT_OPENCODE_POOL_DIR: poolDir } });
      } catch { /* ignore */ }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function makeMockCli(dir, name, jsBody) {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8');
  if (process.platform !== 'win32') chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeFakeBin(dir, name) {
  const file = join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
  const help = name === 'codex' ? '--listen --ws-auth --ws-token-file' : 'ok';
  const script = process.platform === 'win32'
    ? '@echo off\r\nif "%~1"=="--version" (echo codex-cli 1.0) else (echo ' + help + ')\r\n'
    : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 1.0"; else echo "' + help + '"; fi\n';
  writeFileSync(file, script, 'utf8');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

test('CLI help is cached per executable and subcommand, including failed probes, until cleared', (t) => {
  const dir = makeTmp(t);
  const calls = join(dir, 'help.log');
  const cli = makeMockCli(dir, 'help', `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    console.error('--variant');
    process.exitCode = process.argv.includes('fail') ? 2 : 0;
  `);
  t.after(clearCliHelpCache);
  assert.equal(probeCliHelp(cli, ['run']).ok, true);
  assert.equal(cliSupportsFlag(cli, /--variant\b/, ['run']), true);
  assert.equal(cliSupportsFlag(cli, '--missing', ['run']), false);
  assert.equal(cliSupportsFlag(cli, '--variant', ['fail']), false);
  assert.equal(probeCliHelp(cli, ['fail']).ok, false);
  assert.equal(cliSupportsFlag(join(dir, 'missing'), '--variant'), false);
  clearCliHelpCache();
  assert.equal(cliSupportsFlag(cli, '--variant', ['run']), true);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse),
    [['run', '--help'], ['fail', '--help'], ['run', '--help']]);
});

test('each runner imports independently and exposes its inspect route and Live controls', (t) => {
  const keys = ['persistent', 'steer', 'askGemini', 'boardMcp', 'cuaMcp', 'osSandbox', 'resume', 'fork',
    'interrupt', 'readOnly', 'effort', 'reconcile', 'structuredOutput', 'usage'].sort();
  for (const module of ['opencode', 'claude', 'gemini', 'pi', 'stepcode', 'acp', 'declarative', 'codex', 'registry']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import('./core/runners/${module}.mjs')`],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  }
  for (const { id, capabilities } of listRunners()) {
    const directory = makeTmp(t);
    makeFakeBin(directory, getRunner(id).binaryNames[0]);
    const route = resolveRunnerId({ requested: id, access: 'inspect', env: { PATH: directory }, opts: { includeFallbackDirs: false } });
    assert.equal(route.cli, id);
    assert.deepEqual(Object.keys(route.info.capabilities).sort(), keys);
    assert.deepEqual(route.info.capabilities, capabilities);
    assert.equal(capabilities.fork, ['codex', 'opencode', 'claude', 'pi', 'step', 'grok'].includes(id));
    assert.equal(capabilities.effort, ['codex', 'opencode', 'claude', 'pi', 'step', 'kimi', 'copilot', 'qoder'].includes(id));
    assert.equal(capabilities.osSandbox, ['codex', 'grok'].includes(id));
    assert.equal(capabilities.askGemini, id === 'codex');
    assert.equal(capabilities.boardMcp, ['codex', 'opencode', 'claude', 'gemini', 'step'].includes(id));
    assert.equal(capabilities.cuaMcp, id === 'codex');
    const remote = ['codex', 'opencode'].includes(id);
    const steered = ['codex', 'opencode', 'pi', 'step'].includes(id);
    assert.deepEqual([capabilities.persistent, capabilities.reconcile, capabilities.steer], [id === 'acp' || steered, remote, steered]);
    assert.deepEqual([capabilities.resume, capabilities.usage, capabilities.structuredOutput], [id !== 'acp', true, true]);
    const record = { cli: id, runner_session_id: 'native', codex_thread_id: 'native', turn_id: 'turn',
      server_url: 'http://localhost', state: 'running' };
    const live = runSummary(record);
    assert.deepEqual([live.can_steer, live.can_interrupt], [steered, true]);
    const finished = runSummary({ ...record, state: 'finished' });
    assert.deepEqual([finished.can_steer, finished.can_interrupt], [false, false]);
  }
});

function checkReceipt(done, sessionsDir, { readOnly, effort, transport = 'cli' }) {
  const session = JSON.parse(readFileSync(join(sessionsDir, done.session_id + '.json')));
  for (const data of [done, done.result, session, Object.values(session.turn_details).at(-1)]) {
    assert.deepEqual([data.applied_read_only, data.applied_effort, data.transport], [readOnly, effort, transport], done.cli);
    assert.deepEqual(data.runtime_capabilities, done.runtime_capabilities);
    assert.equal(Object.keys(data.runtime_capabilities).length, 14);
  }
  const journal = join(runDirectory(done.run_id, sessionsDir), 'events.jsonl');
  assert.deepEqual(turnEvidence(journal, done.codex_thread_id, done.turn_id).usage, done.result.usage);
}

async function startMockGateway(t, models = ['codex/gpt-6.2-sol', 'claude/claude-sonnet-4', 'gemini/gemini-2.5-pro']) {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    }
    res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('runner resolution probes only eligible candidates and observes live executable changes', (t) => {
  const firstDir = makeTmp(t, 'gempt-runner-path-');
  const secondDir = makeTmp(t, 'gempt-runner-path-');
  const claude = makeFakeBin(firstDir, 'claude');
  makeFakeBin(firstDir, 'gemini');
  const otherClaude = makeFakeBin(secondDir, 'claude');
  const pathKey = process.platform === 'win32' ? 'PaTh' : 'PATH';
  const env = { [pathKey]: firstDir };
  const cfg = { execution: { default_cli: 'auto' } };
  const route = () => resolveRunnerId({ model: 'claude/sonnet', cfg, env, opts: { includeFallbackDirs: false } });
  const unusedProbe = t.mock.method(getRunner('qoder'), 'detect');

  assert.equal(route().path, claude);
  env[pathKey] = secondDir;
  assert.equal(route().path, otherClaude);
  cfg.execution.cli_paths = { claude };
  assert.equal(route().path, claude);
  rmSync(claude);
  assert.equal(route().path, otherClaude);
  env[pathKey] = firstDir;
  assert.equal(route().cli, 'gemini');
  assert.equal(route().reason, 'priority_fallback');
  makeFakeBin(firstDir, 'claude');
  assert.equal(route().path, claude);
  cfg.execution.default_cli = 'gemini';
  assert.equal(route().cli, 'gemini');
  assert.equal(unusedProbe.mock.callCount(), 0);
});

test('ACP is explicit/configured only and auto mode falls back when a runner circuit is open', (t) => {
  const dir = makeTmp(t, 'gempt-acp-routing-');
  const acp = makeFakeBin(dir, 'acp');
  const opts = { includeFallbackDirs: false };
  const env = { PATH: dir };

  const autoOnlyAcp = resolveRunnerId({ requested: 'auto', env, opts });
  assert.equal(autoOnlyAcp.ok, false);
  assert.equal(autoOnlyAcp.zero_cli, true);
  assert.equal(resolveRunnerId({ requested: 'acp', env, opts }).cli, 'acp');
  assert.equal(resolveRunnerId({ cfg: { execution: { default_cli: 'acp' } }, env, opts }).cli, 'acp');

  makeFakeBin(dir, 'codex');
  makeFakeBin(dir, 'claude');
  reset('codex');
  t.after(() => reset('codex'));
  for (let index = 0; index < 3; index++) recordFailure('codex', `failure-${index}`);
  const fallback = resolveRunnerId({ requested: 'auto', model: 'codex/gpt-test', env, opts });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.cli, 'claude');
  assert.equal(fallback.reason, 'circuit_breaker_fallback');
  assert.notEqual(fallback.path, acp);
});

test('all 13 runners register, detect cross-platform, route by model affinity, and degrade gracefully with zero CLIs', (t) => {
  assert.deepEqual([...RUNNER_IDS], EXPECTED_13);
  assert.deepEqual([...CLI_CHOICES], ['auto', ...EXPECTED_13]);
  assert.equal(listRunners().length, 13);
  for (const id of EXPECTED_13) {
    const runner = getRunner(id);
    assert.ok(runner, `runner ${id} should exist`);
    assert.ok(runner.installHint, `runner ${id} should expose installHint`);
    assert.ok(Array.isArray(runner.binaryNames) && runner.binaryNames.length > 0);
  }

  // Verify macOS GUI fallback dirs include homebrew, volta, cargo, bun, fnm, nvm.
  const fakeHome = makeTmp(t, 'gempt-home-');
  mkdirSync(join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin'), { recursive: true });
  const macDirs = getExecutableSearchDirs({ PATH: '/usr/bin' }, { platform: 'darwin', home: fakeHome });
  for (const required of [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(fakeHome, '.local', 'bin'),
    join(fakeHome, '.volta', 'bin'),
    join(fakeHome, '.npm-global', 'bin'),
    join(fakeHome, '.cargo', 'bin'),
    join(fakeHome, '.bun', 'bin'),
    join(fakeHome, '.fnm', 'current', 'bin'),
    join(fakeHome, '.nvm', 'versions', 'node', 'v22.14.0', 'bin'),
  ]) {
    assert.ok(macDirs.includes(required), `macOS fallback dirs should include ${required}`);
  }

  const winDirs = getExecutableSearchDirs({ PATH: 'C:\\Windows\\System32', APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, { platform: 'win32', home: fakeHome });
  assert.ok(winDirs.includes(join('C:\\Users\\test\\AppData\\Roaming', 'npm')));

  // Zero-CLI detection and graceful resolution error.
  const emptyBin = makeTmp(t, 'gempt-empty-bin-');
  const isolatedEnv = { PATH: emptyBin };
  const opts = { includeFallbackDirs: false };
  const zeroDetected = detectAvailableRunners({}, isolatedEnv, opts);
  assert.equal(zeroDetected.length, 13);
  assert.equal(zeroDetected.filter((r) => r.available).length, 0);

  const zeroRes = resolveRunnerId({ requested: 'auto', model: 'codex/gpt-6.2-sol', cfg: {}, env: isolatedEnv, opts });
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.zero_cli, true);
  assert.match(zeroRes.error, /gpt_ask/);
  assert.ok(zeroRes.install_hints.codex && zeroRes.install_hints.opencode);

  // Model affinity routing when subset of CLIs are installed.
  const binDir = makeTmp(t, 'gempt-bin-');
  makeFakeBin(binDir, 'codex');
  makeFakeBin(binDir, 'claude');
  makeFakeBin(binDir, 'gemini');
  makeFakeBin(binDir, 'opencode');
  const envWithFour = { PATH: binDir };

  assert.equal(preferredRunnerForModel('codex/gpt-6.2-sol'), 'codex');
  assert.equal(preferredRunnerForModel('openai/gpt-5'), 'codex');
  assert.equal(preferredRunnerForModel('claude/claude-sonnet-4'), 'claude');
  assert.equal(preferredRunnerForModel('anthropic/claude-opus-4'), 'claude');
  assert.equal(preferredRunnerForModel('gemini/gemini-2.5-pro'), 'gemini');
  assert.equal(preferredRunnerForModel('stepthesis/step-5'), 'step');
  assert.equal(preferredRunnerForModel('step/step-5'), 'step');
  assert.equal(preferredRunnerForModel('deepseek/deepseek-r1'), 'opencode');

  assert.equal(resolveRunnerId({ requested: 'auto', model: 'codex/gpt-6.2-sol', env: envWithFour, opts }).cli, 'codex');
  assert.equal(resolveRunnerId({ requested: 'auto', model: 'claude/claude-sonnet-4', env: envWithFour, opts }).cli, 'claude');
  assert.equal(resolveRunnerId({ requested: 'auto', model: 'gemini/gemini-2.5-pro', env: envWithFour, opts }).cli, 'gemini');
  assert.equal(resolveRunnerId({ requested: 'auto', model: 'moonshot/kimi-k2', env: envWithFour, opts }).cli, 'opencode');

  // Fallback to first installed when model-matched CLI is not installed.
  const onlyClaudeDir = makeTmp(t, 'gempt-only-claude-');
  makeFakeBin(onlyClaudeDir, 'claude');
  const fallbackRes = resolveRunnerId({ requested: 'auto', model: 'codex/gpt-6.2-sol', env: { PATH: onlyClaudeDir }, opts });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.cli, 'claude');
  assert.equal(fallbackRes.reason, 'priority_fallback');

  // Explicit request for uninstalled CLI returns actionable install hint.
  const missingExplicit = resolveRunnerId({ requested: 'kimi', model: 'codex/gpt-6.2-sol', env: { PATH: onlyClaudeDir }, opts });
  assert.equal(missingExplicit.ok, false);
  assert.equal(missingExplicit.not_installed, true);
  assert.match(missingExplicit.install_hint, /kimi/);

  // Cursor / Kilo / Qoder alternate binary names detected cleanly.
  const altBinDir = makeTmp(t, 'gempt-alt-bin-');
  makeFakeBin(altBinDir, 'cursor-agent');
  makeFakeBin(altBinDir, 'kilocode');
  makeFakeBin(altBinDir, 'qodercli');
  const altDetected = detectAvailableRunners({}, { PATH: altBinDir }, opts);
  const availIds = altDetected.filter((r) => r.available).map((r) => r.id).sort();
  assert.deepEqual(availIds, ['cursor', 'kilo', 'qoder']);
});

test('Windows Gemini detection skips a stale Unix shim and continues searching PATH', (t) => {
  const staleDir = makeTmp(t);
  const npmDir = makeTmp(t);
  const staleShim = join(staleDir, 'gemini');
  writeFileSync(staleShim, '#!/bin/bash\nexec node missing.js "$@"\n');
  const env = { PATH: [staleDir, npmDir].join(delimiter) };
  const opts = { platform: 'win32', includeFallbackDirs: false };
  const request = { requested: 'gemini', env, opts };

  assert.equal(resolveRunnerId(request).not_installed, true);
  const windowsShim = join(npmDir, 'gemini.cmd');
  writeFileSync(windowsShim, '@echo off\r\necho ok\r\n');
  assert.equal(resolveRunnerId(request).path, windowsShim);
  const cfg = { execution: { cli_paths: { gemini: staleShim } } };
  assert.equal(resolveRunnerId({ ...request, cfg }).path, windowsShim);
});

test('Copilot detection probes VS Code shims and continues searching after a placeholder', (t) => {
  const dir = makeTmp(t);
  const shimDir = join(dir, 'CoPiLoT-ShIm');
  const binDir = join(dir, 'bin');
  mkdirSync(shimDir);
  mkdirSync(binDir);
  const shim = makeFakeBin(shimDir, 'copilot');
  let probePath = shim;
  let probeDir = shimDir;
  if (process.platform !== 'win32') {
    probeDir = join(dir, 'links');
    mkdirSync(probeDir);
    probePath = join(probeDir, 'copilot');
    symlinkSync(shim, probePath);
  }
  const writeProbe = (status, output = '') => {
    writeFileSync(shim, process.platform === 'win32' ? [
      '@echo off', 'if not "%~1"=="--version" exit /b 9', output, `exit /b ${status}`, '',
    ].join('\r\n') : [
      '#!/bin/sh', '[ "$1" = "--version" ] || exit 9', output, `exit ${status}`, '',
    ].join('\n'));
  };
  const runner = getRunner('copilot');
  const env = { PATH: probeDir };
  const opts = { includeFallbackDirs: false };
  writeProbe(1);
  assert.equal(runner.detect({}, env, opts).available, false);
  writeProbe(0, 'echo GitHub Copilot CLI was not found >&2');
  assert.equal(runner.detect({}, env, opts).available, false);

  const realCli = makeFakeBin(binDir, 'copilot');
  const cfg = { execution: { cli_paths: { copilot: probePath } } };
  const detected = runner.detect(cfg, { PATH: [probeDir, binDir].join(delimiter) }, opts);
  assert.equal(detected.path, realCli);
  assert.equal(detected.auto_detected_path, realCli);

  writeProbe(0, 'echo Copilot 1.2.3');
  assert.equal(runner.detect({}, env, opts).path, probePath);
});

test('Windows shim resolution identifies the final JS or native CLI instead of the first executable reference', (t) => {
  const dir = makeTmp(t, 'gempt Program Files ');
  const options = { platform: 'win32' };
  const node = join(dir, 'node.exe');
  const script = join(dir, 'pnpm.cjs');
  const pnpm = join(dir, 'pnpm.cmd');
  writeFileSync(node, '');
  writeFileSync(script, '');
  writeFileSync(pnpm, [
    'SET "_prog=%dp0%\\node.exe"',
    'SET "_prog=node"',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\pnpm.cjs" %*',
    '',
  ].join('\r\n'));
  const js = resolveExecutableInvocation(pnpm, options);
  assert.equal(js.command, node);
  assert.deepEqual(js.buildArgs(['--version']), [script, '--version']);

  const bun = join(dir, 'bun.cmd');
  const exe = join(dir, 'bun.exe');
  writeFileSync(exe, '');
  writeFileSync(bun, '"%dp0%\\bun.exe" %*\r\n');
  const native = resolveExecutableInvocation(bun, options);
  assert.equal(native.command, exe);
  assert.deepEqual(native.buildArgs(['--version']), ['--version']);
});

test('Windows batch fallback executes spaced npm.cmd and .bat paths with intact arguments', {
  skip: process.platform !== 'win32',
}, (t) => {
  const dir = makeTmp(t, 'gempt Program Files & ');
  const script = join(dir, 'npm-cli.cjs');
  writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const args = ['--version', 'two words', '', 'C:\\folder with spaces\\', 'quoted "word"', 'a" & b | c < d > e (^!) %PATH%'];
  for (const file of ['npm.cmd', 'other shim.bat']) {
    const shim = join(dir, file);
    writeFileSync(shim, [
      '@echo off',
      'SET "NODE_EXE=%~dp0\\node.exe"',
      `IF NOT EXIST "%NODE_EXE%" SET "NODE_EXE=${process.execPath}"`,
      'SET "NPM_PREFIX_JS=%~dp0\\npm-prefix.js"',
      'SET "NPM_CLI_JS=%~dp0\\npm-cli.cjs"',
      '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
      '',
    ].join('\r\n'));
    const invocation = resolveExecutableInvocation(shim);
    assert.equal(invocation.options.windowsVerbatimArguments, true);
    const result = spawnSync(invocation.command, invocation.buildArgs(args), {
      ...invocation.options, encoding: 'utf8', windowsHide: true, timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
  }
});

test('runner termination stops the detached runner and its child', { timeout: 5000 }, async (t) => {
  const worker = `process.on('SIGTERM', () => { console.log('child stopped'); process.exit(0); });
    console.log(process.pid); setInterval(() => {}, 1000);`;
  const runner = spawn(process.execPath, ['-e', `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'inherit', windowsHide: true });
    setInterval(() => {}, 1000);
  `], { detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(runner, 'close');
  t.after(() => {
    if (runner.pid && runner.signalCode === null) terminateProcessTree(runner);
    else if (runner.pid && !runner.stdout.readableEnded) terminateProcessTree(runner.pid);
  });
  const lines = createInterface({ input: runner.stdout })[Symbol.asyncIterator]();
  const childPid = Number((await lines.next()).value);
  assert.ok(Number.isSafeInteger(childPid) && childPid > 1);
  assert.equal(terminateProcessTree(runner.pid), true);
  if (process.platform === 'win32') {
    await closed;
    for (const pid of [runner.pid, childPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } else {
    assert.equal((await lines.next()).value, 'child stopped');
    assert.deepEqual(await closed, [null, 'SIGTERM']);
  }
});

test('board MCP config and spec omit empty run IDs and forward the supplied run ID', (t) => {
  const options = { runDir: makeTmp(t), swarmId: 'sw-config', swarmAgent: 'analyst' };
  for (const id of ['run-1', undefined, '', '  ']) {
    const input = { ...options, env: id === undefined ? {} : { GEMPT_RUN_ID: id } };
    const config = JSON.parse(readFileSync(createBoardMcpConfigFile(input), 'utf8'));
    const environment = getBoardMcpSpec(input).environment;
    assert.deepEqual(config.mcpServers.gempt_board.env, environment);
    if (id?.trim()) assert.equal(environment.GEMPT_RUN_ID, id);
    else assert.ok(!Object.hasOwn(environment, 'GEMPT_RUN_ID'));
  }
});

test('claude adapter runs stream-json end-to-end with ANTHROPIC_BASE_URL, --permission-mode, --mcp-config, --resume, and Live journal', async (t) => {
  const dir = makeTmp(t, 'gempt-claude-');
  const cwd = join(dir, 'repo');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  const captureFile = join(dir, 'claude-invocations.jsonl');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(dir, 'cfg'), { recursive: true });
  const gatewayUrl = await startMockGateway(t);

  const mockClaude = makeMockCli(dir, 'mock-claude', `
import { appendFileSync, readFileSync } from 'node:fs';
let stdinText = '';
for await (const chunk of process.stdin) stdinText += chunk;
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--resume ID' + (process.env.MOCK_NO_FORK ? '' : ' --effort LEVEL --fork-session'));
  process.exit(0);
}
if (args.includes('--fork-session') && process.env.MOCK_BAD_PARENT) {
  console.error('No conversation found with session ID');
  process.exit(1);
}
const mcpIdx = args.indexOf('--mcp-config');
const mcpContent = mcpIdx >= 0 ? JSON.parse(readFileSync(args[mcpIdx + 1], 'utf8')) : null;
const resumeIdx = args.indexOf('--resume');
const sessionId = args.includes('--fork-session') ? 'new-child-id' : resumeIdx >= 0 ? args[resumeIdx + 1] : 'claude-sess-777';
appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  stdinLen: stdinText.length,
  stdinText,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL,
  anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN,
  swarmId: process.env.GEMPT_SWARM_ID || null,
  swarmAgent: process.env.GEMPT_AGENT_NAME || null,
  mcpContent,
}) + '\\n');
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Working... ' } } }));
console.log(JSON.stringify({
  type: 'assistant',
  message: {
    id: 'msg_1',
    content: [
      { type: 'thinking', thinking: 'Claude reasoning' },
      { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'echo claude-ok' } },
      { type: 'tool_use', id: 'tu_2', name: 'Edit', input: { file_path: 'src/app.js' } },
      { type: 'text', text: resumeIdx >= 0 ? 'Resumed turn complete.' : 'First turn complete.' },
    ],
    usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 },
  },
}));
console.log(JSON.stringify({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'claude-ok'.repeat(1000), is_error: false }] },
}));
console.log(JSON.stringify({
  type: 'result',
  session_id: sessionId,
  result: resumeIdx >= 0 ? 'Resumed turn complete.' : 'First turn complete.',
  usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 },
  is_error: false,
}));
`);

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl, api_key: 'sk-test-magpie' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 300 },
    execution: { default_cli: 'claude', cli_paths: { claude: mockClaude } },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired', pairings: { neon: 'claude/claude-sonnet-4' } },
  }));

  const poolDir = join(dir, 'oc-pool');
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_OPENCODE_POOL_DIR: poolDir };
  const { closeOpenCodePool } = await import('../core/runners/opencode.mjs');
  t.after(() => closeOpenCodePool({ all: true, env }));

  // Turn 1: inspect (read-only -> --permission-mode plan)
  const r1 = await dispatchRun({
    goal: 'Inspect repo files',
    reasoning_effort: 'high',
    cwd,
    access: 'inspect',
    sandbox: 'read-only',
    cli: 'claude',
    model: 'claude/claude-sonnet-4',
    swarm_id: 'sw-claude',
    swarm_agent: 'analyst',
    background: true,
  }, { configPath, sessionsDir, env });

  const done1 = await waitForRun(r1.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done1.state, 'finished', done1.error || 'turn 1 failed');
  assert.equal(done1.cli, 'claude');
  assert.equal(done1.result.cli, 'claude');
  assert.match(done1.result.text, /First turn complete/);
  assert.equal(done1.runner_session_id, 'claude-sess-777');
  checkReceipt(done1, sessionsDir, { readOnly: 'plan_mode', effort: 'high' });
  const claudeEvents = readFileSync(join(runDirectory(r1.run_id, sessionsDir), 'events.jsonl'), 'utf8');
  assert.match(claudeEvents, /"type":"reasoning","summary":\["Claude reasoning"\]/);
  const lineage = getRunLineage(r1.run_id, { sessionsDir });
  assert.equal(lineage.protocol, 'anthropic-messages');
  assert.equal(lineage.native_session_id, done1.runner_session_id);

  const commandEvents = readFileSync(join(sessionsDir, 'runs', r1.run_id, 'events.jsonl'), 'utf8').trim()
    .split('\n').map((line) => JSON.parse(line).params?.item).filter((item) => item?.type === 'commandExecution');
  assert.equal(commandEvents.at(-1).aggregatedOutput, 'claude-ok'.repeat(1000));

  // Verify Live stream parses Claude's journaled events.
  const liveStream = await runLiveOperation('stream', { run_id: r1.run_id }, { configPath, sessionsDir, env });
  assert.equal(liveStream.run.cli, 'claude');
  assert.ok(liveStream.commands.some((c) => c.command === 'echo claude-ok' && c.exit_code === 0));
  assert.ok(liveStream.touched_files.includes('src/app.js'));
  assert.equal(liveStream.usage.input_tokens, 160);
  assert.equal(liveStream.usage.cache_write_tokens, 10);
  assert.equal(liveStream.cache_hit_rate, 30 / 160);
  assert.equal(liveStream.usage.output_tokens, 45);

  // Turn 2: resume same session with change access (upgrade -> fresh turn) vs same sandbox resume
  const r2 = await dispatchRun({
    goal: 'Continue inspection', host_conversation_id: 'claude-solo',
    cwd,
    access: 'inspect',
    sandbox: 'read-only',
    cli: 'claude',
    model: 'claude/claude-sonnet-4',
    session_id: r1.session_id,
    background: true,
  }, { configPath, sessionsDir, env });

  const done2 = await waitForRun(r2.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done2.state, 'finished', done2.error || 'turn 2 failed');
  assert.match(done2.result.text, /Resumed turn complete/);

  const invocations = readFileSync(captureFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const fork = await dispatchRun({ goal: 'Fallback board summary', cwd, sandbox: 'read-only',
    cli: 'claude', model: done1.result.model }, { configPath, sessionsDir, env, swarmFork: {
    source: { cli: 'claude', model: done1.result.model, id: done1.runner_session_id }, prompt: 'Lean child assignment',
  } });
  assert.equal(fork.fork_mode, 'native');
  assert.equal(fork.runner_session_id, 'new-child-id');
  assert.equal(getRunLineage(fork.run_id, { sessionsDir }).cache_group_key, lineage.cache_group_key);
  const child = JSON.parse(readFileSync(captureFile, 'utf8').trim().split('\n').at(-1));
  assert.deepEqual(child.args.slice(child.args.indexOf('--resume'), child.args.indexOf('--resume') + 3),
    ['--resume', 'claude-sess-777', '--fork-session']);
  assert.equal(child.stdinText, 'Lean child assignment');
  for (const flag of ['MOCK_BAD_PARENT', 'MOCK_NO_FORK']) {
    const result = await dispatchRun({ goal: 'Fallback board summary', cwd, sandbox: 'read-only',
      cli: 'claude', model: done1.result.model }, { configPath, sessionsDir, env: { ...env, [flag]: '1' }, swarmFork: {
      source: { cli: 'claude', model: done1.result.model, id: done1.runner_session_id }, prompt: 'Lean child assignment',
    } });
    assert.equal(result.fork_mode, 'summary_fallback');
    const invocation = JSON.parse(readFileSync(captureFile, 'utf8').trim().split('\n').at(-1));
    assert.match(invocation.stdinText, /Fallback board summary/);
    assert.ok(!invocation.args.includes('--resume'));
    if (flag === 'MOCK_NO_FORK') {
      assert.equal(result.applied_effort, null);
      assert.equal(result.runtime_capabilities.effort, false);
      assert.ok(!invocation.args.includes('--effort'));
    }
  }
  assert.equal(r2.swarm_id, undefined, 'solo resume must not project implicit swarm');
  const swarmParent = await handleSwarmAction({ action: 'add', name: 'analyst-2', brief: 'Inspect the repo',
    cli: 'claude', model: 'claude/claude-sonnet-4', host_conversation_id: 'claude-solo', cwd }, { configPath, sessionsDir, env });
  const parentDone = await waitForRun(swarmParent.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(parentDone.state, 'finished', parentDone.error);
  const overview = await runSwarmOperation('overview', { swarm_id: swarmParent.swarm_id }, { sessionsDir, configPath });
  assert.ok(overview.head >= 1);
  assert.equal(overview.counts.visible, 1);
  assert.equal(overview.roster[0].session_id, parentDone.session_id);
  assert.equal(overview.roster[0].cli, 'claude');
  assert.equal(overview.roster[0].telemetry.cache_hit_ratio, 30 / 160);
  assert.equal(overview.roster[0].telemetry.usage.input_tokens, 160);
  const added = await handleSwarmAction({ action: 'add', name: 'claude-child', brief: 'Check the findings',
    host_conversation_id: 'claude-solo', fork: overview.roster[0].name }, { configPath, sessionsDir, env });
  assert.equal(added.swarm_id, swarmParent.swarm_id);
  const escalated = await waitForRun(added.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(escalated.fork_mode, 'native', escalated.error);
  const childCall = JSON.parse(readFileSync(captureFile, 'utf8').trim().split('\n').at(-1));
  assert.equal(childCall.swarmAgent, 'claude-child');
  assert.ok(childCall.mcpContent.mcpServers.gempt_board);
  assert.equal(invocations[1].mcpContent, null);
  assert.ok(!invocations[1].args.includes('--allowedTools'));
  assert.equal(invocations[1].swarmId, null);
  assert.doesNotMatch(invocations[1].stdinText, /board_post|Shared message board protocol/);
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0].anthropicBaseUrl, gatewayUrl);
  assert.equal(invocations[0].args[invocations[0].args.indexOf('--effort') + 1], 'high');
  assert.equal(invocations[0].anthropicAuthToken, 'sk-test-magpie');
  assert.ok(invocations[0].args.includes('--permission-mode') && invocations[0].args.includes('plan'));
  assert.equal(invocations[0].swarmId, 'sw-claude');
  assert.equal(invocations[0].swarmAgent, 'analyst');
  assert.ok(invocations[0].mcpContent?.mcpServers?.gempt_board?.args?.[0]?.endsWith('board-mcp.mjs'));
  assert.equal(invocations[0].mcpContent.mcpServers.gempt_board.env.GEMPT_RUN_ID, r1.run_id);
  const allowIndex = invocations[0].args.indexOf('--allowedTools');
  assert.deepEqual(invocations[0].args.slice(allowIndex, allowIndex + 2), ['--allowedTools', 'mcp__gempt_board__*']);
  assert.ok(invocations[1].args.includes('--resume') && invocations[1].args.includes('claude-sess-777'));
});

test('opencode adapter supports persistent HTTP/SSE serve (session/stream/steer/abort) and run --format json fallback', async (t) => {
  const dir = makeTmp(t, 'gempt-opencode-');
  const cwd = join(dir, 'repo');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  const logFile = join(dir, 'opencode-events.jsonl');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(dir, 'cfg'), { recursive: true });
  const gatewayUrl = await startMockGateway(t);

  const mockOpenCode = makeMockCli(dir, 'mock-opencode', `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const log = (entry) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
const sub = args[0];

if (sub === 'run') {
  if (args.includes('--help')) { console.log('--variant --agent --fork'); process.exit(0); }
  let prompt = '';
  for await (const c of process.stdin) prompt += c;
  log({ mode: 'run', args, promptLen: prompt.length, ocConfig: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}') });
  console.log(JSON.stringify({ type: 'text', sessionID: 'oc-run-sess-1', part: { id: 'p1', text: 'Fallback run succeeded.' } }));
  console.log(JSON.stringify({ type: 'reasoning', part: { id: 'r1', text: 'CLI thought' } }));
  console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input_tokens: 50, output_tokens: 20 } } }));
  process.exit(0);
}

if (sub === 'serve') {
  if (process.env.MOCK_SERVE_UNAVAILABLE === '1') process.exit(18);
  const port = Number(args[args.indexOf('--port') + 1]);
  const sseClients = new Set();
  const broadcast = (payload) => {
    const chunk = 'data: ' + JSON.stringify({ payload }) + '\\n\\n';
    for (const res of sseClients) res.write(chunk);
  };
  let aborted = false;
  let steered = false;
  let lookups = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + port);
    if (url.pathname === '/global/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ healthy: true }));
    }
    if (url.pathname === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders();
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.method === 'GET' && url.pathname === '/session/oc-srv-1') {
      log({ action: 'lookup', attempt: ++lookups });
      res.writeHead(Number(process.env.MOCK_LOOKUP_STATUS) || (lookups === 1 ? 503 : 200));
      return res.end('{}');
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      log({ mode: 'serve', action: 'create_session', body, ocConfig: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'oc-srv-1' }));
    }
    if (req.method === 'POST' && url.pathname === '/session/oc-srv-1/prompt_async') {
      steered = true;
      log({ mode: 'serve', action: 'steer', body });
      broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-srv-1', part: { id: 'p2', type: 'text' }, delta: ' Steered!' } });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'POST' && url.pathname === '/session/oc-srv-1/abort') {
      aborted = true;
      log({ mode: 'serve', action: 'abort' });
      broadcast({ type: 'session.idle', properties: { sessionID: 'oc-srv-1' } });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'POST' && url.pathname === '/session/oc-srv-1/message') {
      const text = body?.parts?.[0]?.text || '';
      log({ mode: 'serve', action: 'message', text, body });
      if (text === 'EXIT_DURING_MESSAGE') process.exit(17);
      if (['SSE_EOF', 'SSE_DONE', 'SSE_DISCONNECT', 'POST_TEXT_AFTER_EOF', 'POST_BEFORE_IDLE'].includes(text)) {
        while (!sseClients.size) await new Promise((r) => setTimeout(r, 10));
        if (text === 'POST_BEFORE_IDLE') {
          res.writeHead(204).end();
          await new Promise((r) => setTimeout(r, 20));
          broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-srv-1', part: { id: 'late', type: 'text', text: 'Late SSE reply.' } } });
          broadcast({ type: 'session.idle', properties: { sessionID: 'oc-srv-1' } });
        }
        if (text === 'POST_TEXT_AFTER_EOF') {
          broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-srv-1', part: { id: 'partial', type: 'text' }, delta: 'Incomplete SSE reply.' } });
        }
        for (const client of sseClients) {
          if (text === 'SSE_DONE') client.write('data: [DONE]\\n\\n');
          else if (text === 'SSE_DISCONNECT') client.destroy();
          else client.end();
        }
        if (text === 'POST_TEXT_AFTER_EOF') {
          await new Promise((r) => setTimeout(r, 50));
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ text: 'Complete HTTP reply.' }));
        }
        if (text !== 'POST_BEFORE_IDLE') res.writeHead(204).end();
        return;
      }
      broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-srv-1', part: { id: 'p1', type: 'text' }, delta: 'Serve streaming reply.' } });
      if (text.includes('HOLD_FOR_STEER')) {
        const deadline = Date.now() + 4000;
        while (!steered && !aborted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
      }
      if (text.includes('HOLD_FOR_ABORT')) {
        const deadline = Date.now() + 4000;
        while (!aborted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
      }
      broadcast({ type: 'message.updated', properties: { sessionID: 'oc-srv-1', info: { tokens: { input: 88, output: 33, cache: { read: 24, write: 8 } } } } });
      broadcast({ type: 'message.part.updated', properties: { sessionID: 'oc-srv-1', part: { id: 'r1', type: 'reasoning', text: 'Serve thought' } } });
      broadcast({ type: 'session.idle', properties: { sessionID: 'oc-srv-1' } });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ info: { id: 'oc-m1' }, parts: [{ type: 'text', text: steered ? 'Serve streaming reply. Steered!' : 'Serve streaming reply.' }] }));
    }
    res.writeHead(404).end();
  });
  server.listen(port, '127.0.0.1');
}
`);

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl, api_key: 'sk-oc-key' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 300 },
    execution: { default_cli: 'opencode', cli_paths: { opencode: mockOpenCode } },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired', pairings: { neon: 'deepseek/deepseek-r1' } },
  }));

  const poolDir = join(dir, 'oc-pool');
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_OPENCODE_POOL_DIR: poolDir };
  const { closeOpenCodePool } = await import('../core/runners/opencode.mjs');
  t.after(() => closeOpenCodePool({ all: true, env }));

  // 1. Serve mode + mid-turn steer
  const r1 = await dispatchRun({
    goal: 'HOLD_FOR_STEER test opencode serve',
    sandbox: 'read-only', access: 'inspect', reasoning_effort: 'high',
    cwd,
    cli: 'opencode',
    model: 'deepseek/deepseek-r1',
    swarm_id: 'sw-oc',
    swarm_agent: 'coder',
    background: true,
  }, { configPath, sessionsDir, env });

  // Wait until runner_meta.server_url is published on state.json, then steer!
  let readyToSteer = false;
  for (let i = 0; i < 80; i++) {
    const st = readRun(r1.run_id, sessionsDir);
    if (st.runner_meta?.server_url) { readyToSteer = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(readyToSteer, true, 'opencode serve should publish runner_meta.server_url');
  const steerRes = await steerRun(r1.run_id, 'Focus on edge cases', { configPath, sessionsDir, env });
  assert.equal(steerRes.ok, true);

  const done1 = await waitForRun(r1.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done1.state, 'finished', done1.error || 'opencode serve failed');
  assert.match(done1.result.text, /Serve streaming reply/);
  assert.match(done1.result.text, /Steered!/);
  checkReceipt(done1, sessionsDir, { readOnly: 'permission_deny', effort: 'high', transport: 'serve' });

  assert.equal(done1.result.usage.input_tokens, 120);
  assert.equal(done1.result.usage.cache_write_tokens, 8);
  assert.equal(done1.result.usage.cache_hit_ratio, .2);
  const priorGoal = 'Continue in the same session ' + '语'.repeat(1800) + ' 完整尾部';
  const resumed = await dispatchRun({ session_id: done1.session_id, cwd, access: 'inspect', goal: priorGoal },
    { configPath, sessionsDir, env });
  assert.equal(resumed.runner_session_id, 'oc-srv-1');
  const lineage = getRunLineage(resumed.run_id, { sessionsDir });
  assert.deepEqual([lineage.parent_run_id, lineage.protocol, lineage.native_session_id],
    [r1.run_id, 'openai-chat', 'oc-srv-1']);
  const log = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.filter((e) => e.action === 'lookup').map((e) => e.attempt), [1, 2]);
  assert.equal(log.filter((e) => e.action === 'create_session').length, 1);

  const resumeArgs = { session_id: done1.session_id, cwd, access: 'inspect', goal: 'Follow up after outage' };
  await assert.rejects(dispatchRun(resumeArgs, { configPath, sessionsDir, env: { ...env, MOCK_LOOKUP_STATUS: '503' } }),
    /preserving session oc-srv-1/);
  const outageLog = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(outageLog.slice(log.length).filter((e) => e.action === 'lookup').map((e) => e.attempt), [1, 2, 3]);
  assert.ok(!outageLog.slice(log.length).some((e) => e.action === 'create_session'));
  await dispatchRun(resumeArgs, { configPath, sessionsDir, env: { ...env, MOCK_LOOKUP_STATUS: '404' } });
  const repaired = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).slice(outageLog.length);
  assert.ok(repaired.some((e) => e.action === 'create_session'));
  assert.match(repaired.find((e) => e.action === 'message').text, /Carryover[\s\S]*Serve streaming reply/);

  await dispatchRun({ ...resumeArgs, goal: 'Another new session' }, { configPath, sessionsDir,
    env: { ...env, MOCK_LOOKUP_STATUS: '404' } });
  const replay = readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse).findLast((e) => e.action === 'message').text;
  assert.equal(replay.includes('HOLD_FOR_STEER test opencode serve'), false, 'oldest turn trimmed by slice(-4) bounded carryover');
  for (const goal of [priorGoal, resumeArgs.goal]) {
    assert.equal(replay.split(goal).length, 2, 'each kept prior goal occurs exactly once');
  }

  // 2. Serve mode + interrupt/abort
  const r2 = await dispatchRun({
    goal: 'HOLD_FOR_ABORT test opencode abort',
    cwd,
    cli: 'opencode',
    model: 'deepseek/deepseek-r1',
    background: true,
  }, { configPath, sessionsDir, env });
  let readyToAbort = false;
  for (let i = 0; i < 80; i++) {
    const st = readRun(r2.run_id, sessionsDir);
    if (st.runner_meta?.server_url) { readyToAbort = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(readyToAbort, true);
  await interruptRun(r2.run_id, { configPath, sessionsDir, env });
  const done2 = await waitForRun(r2.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done2.state, 'interrupted');

  // 3. Fallback `opencode run --format json`
  const r3 = await dispatchRun({
    goal: 'Run fallback test', host_conversation_id: 'opencode-solo',
    sandbox: 'read-only', access: 'inspect', reasoning_effort: 'high',
    cwd,
    cli: 'opencode',
    model: 'deepseek/deepseek-r1',
    background: true,
  }, { configPath, sessionsDir, env: { ...env, GEMPT_OPENCODE_FORCE_RUN: '1' } });
  const done3 = await waitForRun(r3.run_id, { sessionsDir, timeoutSec: 15 });
  assert.equal(done3.state, 'finished', done3.error || 'opencode run fallback failed');
  assert.match(done3.result.text, /Fallback run succeeded/);
  checkReceipt(done3, sessionsDir, { readOnly: 'permission_deny', effort: 'high' });
  for (const done of [done1, done3]) {
    const serve = done.transport === 'serve';
    const caps = done.runtime_capabilities;
    assert.deepEqual([caps.persistent, caps.reconcile, caps.steer, caps.interrupt], [serve, serve, serve, true]);
    assert.match(readFileSync(join(runDirectory(done.run_id, sessionsDir), 'events.jsonl'), 'utf8'),
      /"type":"reasoning","summary":\["(?:Serve|CLI) thought"\]/);
  }
  assert.equal(r3.swarm_id, undefined, 'solo opencode run must not project implicit swarm');
  const ocLineage = getRunLineage(r1.run_id, { sessionsDir });
  assert.equal(ocLineage.swarm_id, 'sw-oc');
  assert.equal(ocLineage.worker_name, 'coder');

  const events = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const firstSession = events.find((e) => e.mode === 'serve' && e.action === 'create_session');
  assert.equal(firstSession.ocConfig.permission.edit, 'deny');
  assert.ok(firstSession.body.permission.some((rule) => rule.permission === 'bash' && rule.action === 'deny'));
  for (const action of ['steer', 'message']) {
    const { body } = events.find((entry) => entry.action === action);
    assert.deepEqual([body.agent, body.variant, body.tools.edit], ['plan', 'high', false]);
  }
  const cliCall = events.find((entry) => entry.mode === 'run');
  assert.equal(cliCall.ocConfig.permission.bash, 'deny');
  assert.equal(cliCall.args[cliCall.args.indexOf('--agent') + 1], 'plan');
  assert.equal(cliCall.args[cliCall.args.indexOf('--variant') + 1], 'high');
  assert.equal(firstSession.ocConfig.mcp.gempt_board.environment.GEMPT_RUN_ID, r1.run_id);
  assert.ok(events.some((e) => e.mode === 'serve' && e.action === 'steer'));
  assert.ok(events.some((e) => e.mode === 'serve' && e.action === 'abort'));
  assert.ok(events.some((e) => e.mode === 'run' && e.args.includes('--format') && e.args.includes('json')));

  await t.test('network opt-in opens web tools and unrestricted inspect skips the plan agent', async () => {
    const originalConfig = readFileSync(configPath, 'utf8');
    const config = JSON.parse(originalConfig);
    const saveConfig = () => writeFileSync(configPath, JSON.stringify(config));
    const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse);
    Object.assign(config.codex ??= {}, { default_sandbox: 'danger-full-access', network_access: true });
    saveConfig();
    try {
      const offset = readCalls().length;
      await dispatchRun({ goal: 'Inspect with network', cwd, cli: 'opencode', access: 'inspect' }, { configPath, sessionsDir, env });
      const calls = readCalls().slice(offset);
      const { body, ocConfig } = calls.find(({ action }) => action === 'create_session');
      assert.equal(ocConfig.permission.edit, 'deny');
      assert.ok(body.permission.some(({ permission, action }) => permission === 'webfetch' && action === 'allow'));
      assert.equal(calls.find(({ action }) => action === 'message').body.tools.webfetch, true);

      config.codex.unrestricted_inspect = true;
      saveConfig();
      const full = await dispatchRun({ goal: 'Inspect with full access', cwd, cli: 'opencode', access: 'inspect' },
        { configPath, sessionsDir, env: { ...env, GEMPT_OPENCODE_FORCE_RUN: '1' } });
      assert.equal(full.sandbox, 'danger-full-access');
      assert.equal(full.effective_isolation, 'unrestricted_inspect');
      assert.match(full.isolation_warning, /can write files/);
      const cliCall = readCalls().findLast(({ mode }) => mode === 'run');
      assert.ok(!cliCall.args.includes('--agent'));
      assert.equal(cliCall.ocConfig.permission.webfetch, 'allow');
      assert.equal(cliCall.ocConfig.permission.websearch, 'allow');
      assert.equal(cliCall.ocConfig.permission.bash, 'allow');
      assert.equal(cliCall.ocConfig.permission.question, 'deny');
    } finally {
      writeFileSync(configPath, originalConfig);
    }
  });

  const runServeTurn = (prompt, extraEnv) => {
    const turnDir = makeTmp(t, 'gempt-opencode-turn-');
    const runFile = join(turnDir, 'state.json');
    writeFileSync(runFile, '{}');
    return getRunner('opencode').runTurn({
      cwd, env: { ...env, ...extraEnv }, cliPath: mockOpenCode, runFile, prompt, timeoutSec: 5,
    });
  };

  await t.test('SSE ending before idle fails turns without an HTTP reply', async () => {
    for (const prompt of ['SSE_EOF', 'SSE_DONE', 'SSE_DISCONNECT']) {
      await assert.rejects(runServeTurn(prompt), /OpenCode SSE stream (closed|disconnected) before session idle/);
    }
  });

  await t.test('serve accepts complete HTTP text after EOF and SSE idle after an empty POST response', async () => {
    assert.equal((await runServeTurn('POST_TEXT_AFTER_EOF')).text, 'Complete HTTP reply.');
    assert.equal((await runServeTurn('POST_BEFORE_IDLE')).text, 'Late SSE reply.');
  });

  await t.test('unavailable serve falls back to run --format json before sending a prompt', async () => {
    const result = await runServeTurn('Automatic fallback', { MOCK_SERVE_UNAVAILABLE: '1' });
    assert.equal(result.text, 'Fallback run succeeded.');
  });

  await t.test('local serve exit aborts the outstanding HTTP request and SSE', async (t) => {
    const originalFetch = globalThis.fetch;
    let messageSignal;
    let sseSignal;
    t.mock.method(globalThis, 'fetch', (url, opts) => {
      if (url.endsWith('/event')) sseSignal = opts.signal;
      if (!url.endsWith('/message')) return originalFetch(url, opts);
      messageSignal = opts.signal;
      // Send the request that exits the child, but model a client still waiting on HTTP.
      void originalFetch(url, opts).catch(() => {});
      return new Promise((_resolve, reject) => {
        messageSignal.addEventListener('abort', () => reject(messageSignal.reason), { once: true });
      });
    });
    await assert.rejects(runServeTurn('EXIT_DURING_MESSAGE'), /OpenCode serve exited unexpectedly \(17\)/);
    assert.match(messageSignal.reason.message, /serve exited unexpectedly/);
    assert.equal(sseSignal.reason, messageSignal.reason);
  });
});

test('OpenCode serve reconciles a lost worker response and interrupts only its own remote turn', async (t) => {
  const dir = makeTmp(t);
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  mkdirSync(dirname(configPath));
  const model = 'openai/gpt-5';
  const gateway = await startMockGateway(t, [model]);
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: gateway },
    execution: { cli_paths: { opencode: process.execPath } } }));
  let lastMessage;
  let status = 'busy';
  let history;
  let aborts = 0;
  let confirmAbort = false;
  let abortStatus = 200;
  let forkReply = 'child';
  let disconnect = true;
  const prompts = [];
  const server = createServer(async (req, res) => {
    const json = (data, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === '/session/parent/fork') return json({ id: forkReply });
    if (req.url === '/session') return json({ id: 'fresh' });
    if (req.url === '/session/status') return json(status ? { fresh: { type: status } } : {});
    if (req.method === 'POST' && req.url.endsWith('/abort')) {
      aborts++;
      if (confirmAbort) {
        status = 'idle';
        history = [{ info: { parentID: lastMessage, role: 'assistant', error: { name: 'MessageAbortedError' } } }];
      }
      return json(true, abortStatus);
    }
    if (req.method === 'GET' && req.url.endsWith('/message')) return json(history);
    if (req.method === 'POST' && req.url.endsWith('/message')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      lastMessage = body.messageID;
      prompts.push({ url: req.url, text: body.parts[0].text });
      history = [{ info: { role: 'user', id: lastMessage } }];
      if (disconnect) return req.socket.destroy();
      return json({ text: 'Fork answer' });
    }
    json({}, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const options = { configPath, sessionsDir, env: { ...process.env, GEMPT_DISABLE_IPC_DISPATCH: '1',
    OPENCODE_SERVER_URL: 'http://127.0.0.1:' + server.address().port } };
  const launch = { cli: 'opencode', model, cwd, goal: 'Summary with context' };
  const lost = async (extra = {}) => {
    const receipt = await dispatchRun({ ...launch, background: true }, { ...options, ...extra });
    for (let n = 0; n < 200; n++) {
      const record = readRun(receipt.run_id, sessionsDir);
      if (record.remote_turn_unconfirmed) return record;
      if (record.state === 'failed') assert.fail(record.error);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail('exec-worker did not persist remote_turn_unconfirmed');
  };
  const record = await lost();
  assert.equal(record.runner_meta.message_id, lastMessage);
  assert.ok(lastMessage.startsWith('msg_'));
  const expired = { ...record, source: 'fixture', deadline: 1, state: 'running', progress: { phase: 'running' } };
  delete expired.remote_turn_unconfirmed;
  assert.equal(reconcileRunState(expired).state, 'outcome_unknown');
  assert.equal(reconcileRunState({ ...expired, transport: 'cli' }).state, 'failed');
  status = null;
  history = [{ info: { role: 'assistant', parentID: lastMessage, time: { completed: Date.now() },
    tokens: { input: 5, output: 2, cache: { read: 3, write: 1 } } }, parts: [{ type: 'text', text: 'Remote answer' }] }];
  const completed = await refreshRun(record, options);
  assert.equal(completed.remote_turn_unconfirmed, undefined);
  assert.deepEqual([completed.state, completed.result.turn_id, completed.result.text], ['finished', record.turn_id, 'Remote answer']);
  assert.deepEqual(completed.result.runtime_capabilities, record.runtime_capabilities);
  assert.deepEqual([completed.result.transport, completed.result.native_session_id], ['serve', 'fresh']);
  assert.deepEqual(completed.result.usage, { input_tokens: 9, cached_input_tokens: 3, cache_write_tokens: 1,
    output_tokens: 2, total_tokens: 11, cache_hit_ratio: 3 / 9 });
  assert.equal(readRun(record.run_id, sessionsDir).state, 'finished');

  const active = await lost();
  const interrupt = () => interruptRun(active.run_id, options);
  status = 'busy';
  history = [{ info: { role: 'user', id: 'someone-elses-message' } }];
  await assert.rejects(interrupt, { status: 409 });
  assert.equal(aborts, 0);
  history = [{ info: { role: 'user', id: lastMessage } }];
  abortStatus = 503;
  await assert.rejects(interrupt, { status: 503 });
  abortStatus = 200;
  assert.equal((await interrupt()).cleared_unconfirmed, false);
  assert.equal(readRun(active.run_id, sessionsDir).remote_turn_unconfirmed, true);
  confirmAbort = true;
  assert.equal((await interrupt()).cleared_unconfirmed, true);
  const interrupted = readRun(active.run_id, sessionsDir);
  assert.deepEqual([interrupted.state, interrupted.error, interrupted.remote_turn_unconfirmed],
    ['interrupted', 'MessageAbortedError', undefined]);
  assert.equal(aborts, 3);

  const swarmFork = { source: { cli: 'opencode', model, native_session_id: 'parent' }, prompt: 'Lean child assignment' };
  const before = prompts.length;
  const late = await lost({ swarmFork });
  history = [{ info: { role: 'assistant', parentID: lastMessage, error: { data: { message: 'Server failed' } } } }];
  const failed = await refreshRun(late, options);
  assert.deepEqual([failed.state, failed.error], ['failed', 'Server failed']);
  assert.equal(prompts.length, before + 1);
  disconnect = false;
  for (const [id, mode, session] of [['child', 'native', 'child'], ['parent', 'summary_fallback', 'fresh']]) {
    forkReply = id;
    const result = await dispatchRun(launch, { ...options, swarmFork });
    assert.deepEqual([result.fork_mode, result.runner_session_id], [mode, session]);
    assert.equal(prompts.at(-1).url, '/session/' + session + '/message');
    if (mode === 'native') assert.equal(prompts.at(-1).text, swarmFork.prompt);
    else assert.match(prompts.at(-1).text, /Summary with context/);
  }
});

test('Grok and OpenCode CLI fork use a fresh identity and only replay an early rejection', async (t) => {
  const dir = makeTmp(t);
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  mkdirSync(dirname(configPath));
  const calls = join(cwd, 'calls.jsonl');
  const model = 'openai/gpt-5';
  const gateway = await startMockGateway(t, [model]);
  const cliPath = makeMockCli(cwd, 'fork-cli', `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args.includes('--help')) { console.log('--fork --fork-session --output-format'); process.exit(0); }
    let stdin = '';
    for await (const chunk of process.stdin) stdin += chunk;
    const oc = args[0] === 'run';
    const fork = args.includes(oc ? '--fork' : '--fork-session');
    const mode = process.env.MOCK_FORK;
    const prompt = oc ? stdin : args[args.indexOf('-p') + 1];
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, prompt }) + '\\n');
    const id = fork ? (mode === 'early' ? 'parent' : 'child') : 'fresh';
    console.log(JSON.stringify({ type: 'init', session_id: id }));
    if (fork && mode === 'early') { console.error('missing parent'); process.exitCode = 1; }
    else {
      console.log(JSON.stringify(oc ? { type: 'text', part: { text: 'partial answer' } } : { type: 'assistant', message: { content: 'partial answer' } }));
      if (fork && mode === 'late') { console.error('late fork failure'); process.exitCode = 1; }
    }
  `);
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: gateway }, execution: { cli_paths: { grok: cliPath, opencode: cliPath } } }));
  for (const cli of ['grok', 'opencode']) {
    for (const mode of ['success', 'early', 'late']) {
      writeFileSync(calls, '');
      const run = dispatchRun({ cwd, cli, model, goal: 'Fallback summary', access: 'inspect', reasoning_effort: 'high' }, {
        configPath, sessionsDir, env: { ...process.env, GEMPT_DISABLE_IPC_DISPATCH: '1', MOCK_FORK: mode, GEMPT_OPENCODE_FORCE_RUN: '1' },
        swarmFork: { source: { cli, model, native_session_id: 'parent' }, prompt: 'Lean assignment' },
      });
      if (mode === 'late') await assert.rejects(run, /late fork failure/);
      else {
        const result = await run;
        assert.equal(getRunLineage(result.run_id, { sessionsDir }).parent_native_session_id, 'parent');
        assert.deepEqual([result.fork_mode, result.runner_session_id, result.applied_effort],
          mode === 'success' ? ['native', 'child', null] : ['summary_fallback', 'fresh', null]);
      }
      const invocations = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(invocations.length, mode === 'early' ? 2 : 1);
      const [first, retry] = invocations;
      const flag = cli === 'grok' ? '--resume' : '--session';
      assert.deepEqual(first.args.slice(first.args.indexOf(flag), first.args.indexOf(flag) + 3),
        [flag, 'parent', cli === 'grok' ? '--fork-session' : '--fork']);
      assert.equal(first.prompt, 'Lean assignment');
      if (retry) {
        assert.ok(!retry.args.includes(flag));
        assert.match(retry.prompt, /Fallback summary/);
      }
    }
  }
});

test('Pi registers the gateway model, closes prompt stdin, and reconciles JSON message snapshots', async (t) => {
  const dir = makeTmp(t);
  const runFile = join(dir, 'state.json');
  writeFileSync(runFile, '{}');
  const cliPath = makeMockCli(dir, 'mock-pi', `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const agentDir = process.env.PI_CODING_AGENT_DIR;
const providers = JSON.parse(readFileSync(join(agentDir, 'models.json'), 'utf8')).providers;
const emit = (event) => console.log(JSON.stringify(event));
const assistant = (text, input, output) => ({
  role: 'assistant', content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text }],
  usage: { input, output },
});
const summary = assistant(JSON.stringify({ args: process.argv.slice(2), prompt, agentDir, providers }), 2, 1);
if (prompt === 'temporary') {
  emit({ type: 'message_update', message: summary });
} else {
  const user = { role: 'user', content: [{ type: 'text', text: 'do not echo' }] };
  const first = assistant('first', 4, 2);
  first.content.push({ type: 'text', text: 'second block' });
  const second = assistant('second', 6, 3);
  emit({ type: 'message_start', message: user });
  emit({ type: 'message_end', message: user });
  emit({ type: 'message_update', message: assistant('fir', 3, 1) });
  emit({ type: 'message_update', message: first });
  emit({ type: 'message_end', message: first });
  emit({ type: 'turn_end', message: first, toolResults: [] });
  emit({ type: 'turn_end', message: second, toolResults: [] });
  emit({ type: 'agent_end', messages: [user, first, second, summary] });
}
`);
  const pi = getRunner('pi');
  const model = 'codex/gpt-6.2-sol';
  const ctx = { cliPath, cwd: dir, runFile, model, gatewayUrl: 'http://localhost:3456///', apiKey: 'pi-test-token', timeoutSec: 5 };
  const result = await pi.runTurn({ ...ctx, runDir: dir, sandbox: 'read-only', prompt: 'Inspect\nREADME' });
  const [first, second, summary] = result.text.split('\n\n');
  assert.equal(first, 'first\nsecond block');
  assert.equal(second, 'second');
  const { args, prompt, agentDir, providers } = JSON.parse(summary);
  assert.equal(prompt, 'Inspect\nREADME');
  assert.equal(agentDir, join(dir, 'pi-agent'));
  assert.deepEqual(args, [
    '-p', '--mode', 'json', '--provider', 'gempt', '--model', model, '--no-session', '--tools', 'read,grep,find,ls',
  ]);
  assert.deepEqual(providers, {
    gempt: { baseUrl: 'http://localhost:3456/v1', apiKey: 'pi-test-token', api: 'openai-completions', models: [{ id: model, name: model }] },
  });
  assert.equal(result.usage.input_tokens, 12);
  assert.equal(result.usage.output_tokens, 6);

  const temporary = await pi.runTurn({ ...ctx, prompt: 'temporary', runnerSessionId: 'pi-session' });
  const invocation = JSON.parse(temporary.text);
  assert.deepEqual(invocation.args, ['-p', '--mode', 'json', '--provider', 'gempt', '--model', model, '--session', 'pi-session']);
  assert.equal(temporary.usage.input_tokens, 2);
  assert.equal(temporary.usage.output_tokens, 1);
  assert.equal(existsSync(dirname(invocation.agentDir)), false);
});

test('Gemini uses isolated gateway auth, preserves explicit homes, and requests plan mode for read-only turns', async (t) => {
  const dir = makeTmp(t);
  const runDir = join(dir, 'run');
  mkdirSync(runDir);
  const runFile = join(runDir, 'state.json');
  writeFileSync(runFile, '{}');
  const cliPath = makeMockCli(dir, 'mock-gemini-home', `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.GEMINI_CLI_HOME;
const settings = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8'));
const text = JSON.stringify({ args: process.argv.slice(2), home, settings, gateway: process.env.GOOGLE_GEMINI_BASE_URL });
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: text }));
`);
  const gemini = getRunner('gemini');
  const env = { ...process.env };
  delete env.GEMINI_CLI_HOME;
  const ctx = { cliPath, cwd: dir, runFile, env, prompt: 'Inspect', gatewayUrl: 'http://localhost:3456/', timeoutSec: 5 };
  const result = await gemini.runTurn({ ...ctx, runDir, sandbox: 'read-only' });
  const { args, home, settings, gateway } = JSON.parse(result.text);
  assert.deepEqual(args, ['-p', 'Inspect', '--output-format', 'stream-json', '--approval-mode', 'plan', '--skip-trust']);
  assert.equal(home, join(runDir, 'gemini-home'));
  assert.deepEqual(settings, { security: { auth: { selectedType: 'gemini-api-key' } } });
  assert.equal(gateway, 'http://localhost:3456');

  const explicitHome = join(dir, 'explicit-home');
  const explicitSettings = join(explicitHome, '.gemini', 'settings.json');
  mkdirSync(dirname(explicitSettings), { recursive: true });
  writeFileSync(explicitSettings, '{"custom":true}');
  const explicit = await gemini.runTurn({ ...ctx, env: { ...env, GEMINI_CLI_HOME: explicitHome }, runnerSessionId: 'gem-sess' });
  assert.deepEqual(JSON.parse(explicit.text), {
    args: ['-p', 'Inspect', '--output-format', 'stream-json', '--resume', 'gem-sess'],
    home: explicitHome, settings: { custom: true }, gateway,
  });
  const temporary = await gemini.runTurn(ctx);
  const temporaryHome = JSON.parse(temporary.text).home;
  assert.notEqual(temporaryHome, home);
  assert.equal(existsSync(dirname(temporaryHome)), false);
});

test('gemini and all 7 declarative adapters wire Magpie + Swarm env and stream into Live journal', async (t) => {
  const dir = makeTmp(t, 'gempt-decl-');
  const cwd = join(dir, 'repo');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(dir, 'cfg'), { recursive: true });
  const gatewayUrl = await startMockGateway(t);

  const targets = ['gemini', 'pi', 'cursor', 'kimi', 'grok', 'kilo', 'copilot', 'qoder'];
  const inspectFlags = {
    gemini: ['--approval-mode', 'plan', '--skip-trust'], pi: ['--tools', 'read,grep,find,ls'],
    cursor: ['--mode', 'ask'], kimi: ['--plan'], grok: ['--sandbox', 'read-only'],
    kilo: ['--mode', 'ask'], copilot: ['--deny-tool=write', '--deny-tool=shell'],
    qoder: ['--permission-mode', 'default', '--allowed-tools', 'read,grep,find,ls'],
  };
  const cliPaths = {};
  for (const id of targets) {
    cliPaths[id] = makeMockCli(dir, `mock-${id}`, `
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let stdinText = '';
for await (const c of process.stdin) stdinText += c;
const id = ${JSON.stringify(id)};
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(process.env.MOCK_OLD_CLI ? '' : '--output-format --session --fork-session --thinking --reasoning-effort');
  process.exit(0);
}
const summary = {
  cli: id,
  args,
  openaiBase: process.env.OPENAI_BASE_URL || '',
  geminiBase: process.env.GEMINI_API_BASE || '',
  swarmId: process.env.GEMPT_SWARM_ID || '',
  agent: process.env.GEMPT_AGENT_NAME || '',
  sessionsDir: process.env.GEMPT_SESSIONS_DIR || '',
};
if (id === 'gemini') {
  summary.prompt = process.argv[process.argv.indexOf('-p') + 1] || stdinText;
  summary.resume = process.argv.includes('--resume') && process.argv[process.argv.indexOf('--resume') + 1];
  const chatsDir = join(process.env.GEMINI_CLI_HOME, '.gemini', 'tmp', 'repo', 'chats');
  const chatPath = join(chatsDir, 'session-mock.jsonl');
  if (summary.resume && !existsSync(chatPath)) {
    console.error('Missing prior chat for --resume');
    process.exit(1);
  }
  if (summary.prompt.includes('temporary failure')) {
    console.log(JSON.stringify({ type: 'result', status: 'error', error: { message: 'transient error' } }));
    process.exit(1);
  }
  mkdirSync(chatsDir, { recursive: true });
  writeFileSync(chatPath, '{"sessionId":"gem-sess-1"}');
  console.log(JSON.stringify({ type: 'init', session_id: 'gem-sess-1' }));
  console.log(JSON.stringify({ type: 'thought', text: 'adapter thought' }));
  console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'GEMINI_OK:' + JSON.stringify(summary) }));
  console.log(JSON.stringify({ type: 'result', status: 'success', stats: { models: { gem: {
    tokens: { prompt: 10, input: 4, candidates: 5, cached: 6, thoughts: 1, total: 16 } } } } }));
} else if ((id === 'grok' || id === 'copilot') && process.env.MOCK_OLD_CLI) {
  console.log('PLAIN_OK:' + JSON.stringify(summary));
} else {
  const path = args[args.indexOf('--session') + 1];
  let sid = id + '-sess-1';
  if (id === 'pi') {
    summary.prior = existsSync(path) ? JSON.parse((await import('node:fs')).readFileSync(path)) : null;
    writeFileSync(path, JSON.stringify({ prompt: stdinText }));
  } else if (id === 'kimi') sid = path;
  console.log(JSON.stringify({ type: 'init', session_id: sid }));
  const text = 'JSON_OK:' + JSON.stringify(summary);
  if (id === 'pi') {
    console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant',
      content: [{ type: 'thinking', thinking: 'adapter thought' }, { type: 'text', text }],
      usage: { input: 6, cacheRead: 4, cacheWrite: 1, output: 7 } } }));
  } else if (id === 'copilot') {
    console.log(JSON.stringify({ type: 'assistant.reasoning_delta', data: { deltaContent: 'adapter thought' } }));
    console.log(JSON.stringify({ type: 'assistant.usage', data: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 4, reasoningTokens: 2 } }));
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: text } }));
  } else {
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant',
      content: [{ type: 'thinking', thinking: 'adapter thought' }, { type: 'text', text }],
      usage: { input_tokens: 11, output_tokens: 7 } } }));
  }
}
`);
  }

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl, api_key: 'sk-decl-key' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 300 },
    execution: { default_cli: 'auto', cli_paths: cliPaths },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired' },
  }));
  const poolDir = join(dir, 'oc-pool');
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_OPENCODE_POOL_DIR: poolDir };
  const { closeOpenCodePool } = await import('../core/runners/opencode.mjs');
  t.after(() => closeOpenCodePool({ all: true, env }));
  delete env.GEMINI_CLI_HOME;

  for (const id of targets) {
    const run = await dispatchRun({
      goal: `Test adapter ${id}`,
      access: 'inspect', reasoning_effort: 'high',
      cwd,
      cli: id,
      model: id === 'gemini' ? 'gemini/gemini-2.5-pro' : 'openai/gpt-5',
      swarm_id: `sw-${id}`,
      swarm_agent: `w-${id}`,
      background: true,
    }, { configPath, sessionsDir, env });
    const done = await waitForRun(run.run_id, { sessionsDir, timeoutSec: 15 });
    assert.equal(done.state, 'finished', `${id} failed: ${done.error}`);
    assert.equal(done.cli, id);
    assert.equal(done.result.cli, id);
    const lineage = getRunLineage(run.run_id, { sessionsDir });
    assert.equal(lineage.protocol, id === 'gemini' ? 'gemini' : 'cli:' + id);
    assert.equal(lineage.native_session_id, done.result.runner_session_id || null);
    assert.ok(lineage.cache_group_key.length <= 64);
    const match = done.result.text.match(/(?:GEMINI|PLAIN|JSON)_OK:(\{.*\})/);
    assert.ok(match, `${id} output missing structured payload: ${done.result.text}`);
    const payload = JSON.parse(match[1]);
    const flags = inspectFlags[id];
    assert.deepEqual(payload.args.slice(payload.args.indexOf(flags[0]), payload.args.indexOf(flags[0]) + flags.length), flags, id);
    const effort = { pi: 'high', kimi: 'on', copilot: 'high', qoder: 'high' }[id] ?? null;
    checkReceipt(done, sessionsDir, { readOnly: getRunner(id).capabilities.readOnly, effort });
    if (id === 'pi') assert.equal(payload.args[payload.args.indexOf('--thinking') + 1], 'high');
    if (id === 'kimi') assert.ok(payload.args.includes('--thinking'));
    if (id === 'copilot') assert.ok(payload.args.includes('--reasoning-effort=high'));
    if (id !== 'gemini') assert.deepEqual([done.result.usage.input_tokens, done.result.usage.output_tokens], [11, 7]);
    assert.match(readFileSync(join(runDirectory(done.run_id, sessionsDir), 'events.jsonl'), 'utf8'),
      /"type":"reasoning","summary":\["adapter thought"\]/);
    if (id !== 'gemini') {
      const next = await dispatchRun({ goal: 'Resume inspection', cwd, session_id: done.session_id, sandbox: 'read-only' },
        { configPath, sessionsDir, env });
      const resumed = JSON.parse(next.text.match(/JSON_OK:(\{.*\})/)[1]);
      if (id === 'copilot') assert.ok(resumed.args.includes('--resume=' + done.runner_session_id));
      else {
        const flag = ['pi', 'kimi', 'kilo'].includes(id) ? '--session' : '--resume';
        assert.equal(resumed.args[resumed.args.indexOf(flag) + 1], done.runner_session_id);
      }
      if (id === 'pi') {
        assert.ok(existsSync(done.runner_session_id));
        assert.match(resumed.prior.prompt, /Test adapter pi/);
      }
    }
    assert.equal(payload.cli, id);
    assert.equal(payload.openaiBase, `${gatewayUrl}/v1`);
    if (id === 'gemini') {
      assert.equal(payload.geminiBase, gatewayUrl);
      assert.ok(existsSync(join(runDirectory(run.run_id, sessionsDir), 'gemini-home', '.gemini', 'settings.json')));
      assert.equal(done.result.usage.input_tokens, 10);
      assert.equal(done.result.usage.cache_hit_ratio, .6);
      const wake = async (goal) => {
        const receipt = await dispatchRun({ cli: id, model: done.result.model, goal, cwd, access: 'inspect',
          session_id: done.session_id, background: true }, { configPath, sessionsDir, env, swarmWake: true });
        return waitForRun(receipt.run_id, { sessionsDir, timeoutSec: 15 });
      };
      assert.equal((await wake('temporary failure')).state, 'failed');
      assert.equal(JSON.parse(readFileSync(join(sessionsDir, done.session_id + '.json'))).runner_session_id, 'gem-sess-1');
      const retry = await wake('fresh board message');
      assert.equal(retry.state, 'finished', retry.error);
      const resumed = JSON.parse(retry.result.text.match(/GEMINI_OK:(\{.*\})/)[1]);
      assert.equal(resumed.prompt, 'fresh board message');
      assert.equal(resumed.resume, 'gem-sess-1');
      rmSync(join(runDirectory(retry.run_id, sessionsDir), 'gemini-home', '.gemini', 'tmp'), { recursive: true });
      const fallback = await wake('Restore saved conversation');
      assert.equal(fallback.state, 'finished', fallback.error);
      const replayed = JSON.parse(fallback.result.text.match(/GEMINI_OK:(\{.*\})/)[1]);
      assert.equal(replayed.resume, false);
      assert.match(replayed.prompt, /Carryover from the prior execution thread/);
      assert.match(replayed.prompt, /fresh board message/);
    }
    assert.equal(payload.swarmId, `sw-${id}`);
    assert.equal(payload.agent, `w-${id}`);
    assert.equal(payload.sessionsDir, sessionsDir);

    const host_conversation_id = 'single-' + id;
    const soloResult = await handleTool('gpt_run', { cwd, cli: id, goal: 'Inspect the project', host_conversation_id,
      background: true }, { ...env, MOCK_OLD_CLI: '1' }, { configPath, sessionsDir });
    const receipt = JSON.parse(soloResult.content[0].text);
    assert.ok(receipt.wait_command.includes(receipt.run_id));
    const solo = await waitForRun(receipt.run_id, { sessionsDir, timeoutSec: 15 });
    assert.equal(solo.state, 'finished', solo.error);
    assert.equal(solo.applied_effort, id === 'pi' ? 'medium' : null);
    if (['grok', 'copilot'].includes(id)) {
      assert.equal(solo.runtime_capabilities.structuredOutput, false);
      assert.equal(solo.runtime_capabilities.usage, false);
    }
    assert.equal(solo.swarm_id, undefined, 'solo gpt_run must not project implicit swarm');
    assert.equal(solo.implicit_swarm_worker, undefined);
    const invocation = JSON.parse(solo.result.text.match(/(?:GEMINI|PLAIN|JSON)_OK:(\{.*\})/)[1]);
    assert.equal(invocation.swarmId, '');
    assert.equal(invocation.agent, '');
    if (id === 'gemini') {
      assert.doesNotMatch(invocation.prompt, /board_post|Shared message board protocol/);
      const parentSwarm = await handleSwarmAction({ action: 'add', name: 'gem-parent', cli: 'gemini',
        brief: 'Inspect the project', host_conversation_id, cwd }, { configPath, sessionsDir, env });
      const gemParent = await waitForRun(parentSwarm.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
      assert.equal(gemParent.state, 'finished', gemParent.error);
      const added = await handleSwarmAction({ action: 'add', fork: 'gem-parent', name: 'child',
        brief: 'Check the previous answer', host_conversation_id, cwd }, { configPath, sessionsDir, env });
      assert.equal(added.swarm_id, parentSwarm.swarm_id);
      const child = await waitForRun(added.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
      assert.equal(child.fork_mode, 'summary_fallback', child.error);
      const forked = JSON.parse(child.result.text.match(/GEMINI_OK:(\{.*\})/)[1]);
      assert.match(forked.prompt, /GEMINI_OK:/);
      assert.equal(forked.agent, 'child');
      const { getWorker } = await import('../core/swarm-bus.mjs');
      const settleDeadline = Date.now() + 15_000;
      let parentAfterChild;
      while (Date.now() < settleDeadline) {
        const childWorker = await getWorker(parentSwarm.swarm_id, 'child', { sessionsDir });
        parentAfterChild = await getWorker(parentSwarm.swarm_id, 'gem-parent', { sessionsDir });
        if (parentAfterChild?.run_id && existsSync(join(sessionsDir, 'runs', parentAfterChild.run_id, 'state.json'))) {
          await waitForRun(parentAfterChild.run_id, { sessionsDir, timeoutSec: 15 });
        }
        if (childWorker?.state !== 'working' && parentAfterChild?.state !== 'working') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      parentAfterChild = await getWorker(parentSwarm.swarm_id, 'gem-parent', { sessionsDir });
      const branch = await handleSwarmAction({ action: 'add', cli: 'pi', model: gemParent.model,
        fork: 'gem-parent', name: 'cross-cli', brief: 'Verify the answer', host_conversation_id, cwd }, { configPath, sessionsDir, env });
      const done = await waitForRun(branch.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
      assert.equal(done.state, 'finished', done.error);
      const cross = getRunLineage(done.run_id, { sessionsDir });
      assert.deepEqual([cross.parent_run_id, cross.root_run_id, cross.parent_native_session_id, cross.parent_worker, cross.fork_mode],
        [parentAfterChild.run_id, gemParent.run_id, gemParent.runner_session_id, 'gem-parent', 'summary_fallback']);
      assert.notEqual(cross.cache_group_key, getRunLineage(gemParent.run_id, { sessionsDir }).cache_group_key);
    }
  }
});

test('Swarm end-to-end with non-Codex Claude worker posts to SQLite board via board-mcp and wakes gempt-wait --board', async (t) => {
  const dir = makeTmp(t, 'gempt-swarm-claude-');
  const cwd = join(dir, 'repo');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'cfg', 'config.json');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(dir, 'cfg'), { recursive: true });
  const gatewayUrl = await startMockGateway(t);

  // Mock Claude worker that actually launches the board-mcp server referenced in --mcp-config
  // and invokes board_post over JSON-RPC stdio!
  const mockClaudeSwarm = makeMockCli(dir, 'mock-claude-swarm', `
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
for await (const _ of process.stdin) { /* drain prompt */ }
const args = process.argv.slice(2);
const mcpIdx = args.indexOf('--mcp-config');
if (mcpIdx < 0) { console.error('Missing --mcp-config'); process.exit(2); }
const mcpCfg = JSON.parse(readFileSync(args[mcpIdx + 1], 'utf8'));
const srv = mcpCfg.mcpServers.gempt_board;
const reqs = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
  {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'board_post', arguments: { text: '@coordinator [done] Claude worker completed via board-mcp!' } },
  },
].map((r) => JSON.stringify(r)).join('\\n') + '\\n';
const out = execFileSync(srv.command, srv.args, {
  input: reqs,
  env: { ...process.env, ...srv.env },
  encoding: 'utf8',
  windowsHide: true,
});
const lines = out.trim().split('\\n').map((l) => JSON.parse(l));
const postRes = lines.find((l) => l.id === 2);
if (!postRes?.result || postRes.result.isError) {
  console.error('board_post failed:', out);
  process.exit(3);
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-swarm-sess-1' }));
console.log(JSON.stringify({
  type: 'result',
  session_id: 'claude-swarm-sess-1',
  result: 'Posted completion to board via board-mcp.',
  is_error: false,
}));
`);

  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl, api_key: 'sk-swarm-test' },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 300 },
    execution: { default_cli: 'claude', cli_paths: { claude: mockClaudeSwarm } },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired' },
  }));
  const poolDir = join(dir, 'oc-pool');
  const env = { ...process.env, GEMPT_CONFIG: configPath, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_DISABLE_IPC_DISPATCH: '1', GEMPT_OPENCODE_POOL_DIR: poolDir };
  const { closeOpenCodePool } = await import('../core/runners/opencode.mjs');
  t.after(() => closeOpenCodePool({ all: true, env }));

  const swarmId = 'sw-claude-e2e';
  const added = await handleSwarmAction({
    action: 'add',
    swarm_id: swarmId,
    cwd,
    name: 'designer',
    cli: 'claude',
    model: 'claude/claude-sonnet-4',
    brief: 'Audit UI spacing and report via board_post.',
  }, { configPath, sessionsDir, env });

  assert.equal(added.ok, true);
  assert.equal(added.workers[0].cli, 'claude');

  // Wait on board for @coordinator wakeup!
  const wake = await waitForBoard(swarmId, {
    since: added.workers[0].brief_seq,
    mentionsOnly: true,
    timeoutSec: 15,
    sessionsDir,
  });
  assert.ok(!wake.timed_out);
  assert.ok(wake.messages.some((m) => m.from_agent === 'designer' && m.text.includes('Claude worker completed via board-mcp!')));

  // Wait for worker turn to finish and confirm no duplicate auto-summary was posted.
  await waitForRun(added.workers[0].run_id, { sessionsDir, timeoutSec: 15 });
  for (let i = 0; i < 40; i++) {
    const ov = await getSwarmOverview(swarmId, { sessionsDir });
    if (ov.roster[0].state === 'waiting') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const overview = await getSwarmOverview(swarmId, { sessionsDir });
  assert.equal(overview.roster[0].state, 'waiting');
  assert.equal(overview.roster[0].cli, 'claude');
  const msgs = await readBoardMessages(swarmId, { sessionsDir, limit: 20 });
  assert.equal(msgs.filter((m) => m.from_agent === 'designer').length, 1);
});

test('backend exposes runners, execution config, zero-CLI readiness, without retired Swarm settings', async (t) => {
  const dir = makeTmp(t, 'gempt-backend-runners-');
  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  const magpieConfigDir = join(dir, 'magpie');
  const emptyBin = join(dir, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const gatewayUrl = await startMockGateway(t);
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl },
    codex: { default_sandbox: 'workspace-write', timeout_sec: 3600 },
    routing_policy: { default_tier: 'sonnet', failover_mode: 'paired' },
  }));

  const env = { ...process.env, PATH: emptyBin };
  const st0 = await readState({ configPath, sessionsDir, magpieConfigDir, env });
  for (const key of ['native_swarm', 'swarm_shell_model', 'swarm_shell_models', 'swarm_split']) assert.ok(!Object.hasOwn(st0, key));
  assert.equal(st0.execution.default_cli, 'auto');
  assert.equal(st0.runners.length, 13);

  // Update execution.default_cli and execution.cli_paths via settings API.
  const upd1 = await updateSettings({ default_cli: 'opencode' }, { configPath });
  assert.equal(upd1.ok, true);
  assert.equal(getExecutionConfig(JSON.parse(readFileSync(configPath, 'utf8'))).default_cli, 'opencode');

  const upd2 = await updateSettings({
    execution: { default_cli: 'claude', cli_paths: { claude: process.execPath, codex: process.execPath } },
  }, { configPath });
  assert.equal(upd2.ok, true);
  const disk = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(disk.execution.default_cli, 'claude');
  assert.equal(disk.execution.cli_paths.claude, process.execPath);
  assert.equal(disk.codex.cli_path, process.execPath, 'codex.cli_path stays synced with execution.cli_paths.codex');

  const ov = await readOverview({ configPath, sessionsDir, magpieConfigDir, env });
  assert.equal(ov.execution.default_cli, 'claude');
  assert.equal(ov.runners.find((r) => r.id === 'claude').available, true);
  assert.equal(ov.has_any_runner, true);

  // Reject invalid default_cli cleanly.
  const bad = await updateSettings({ default_cli: 'not-a-cli' }, { configPath });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);

  // Verify HTTP API /api/overview and /api/settings expose execution & runners.
  const apiRes = await dispatchPageApi({
    method: 'GET',
    url: new URL('/api/overview', 'http://localhost'),
    rawPath: '/api/overview',
    readBody: async () => ({}),
  }, { configPath, sessionsDir, magpieConfigDir, env });
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.body.execution.default_cli, 'claude');
  assert.equal(apiRes.body.runners.length, 13);
});

test('cache input and writes normalize once across owner-specific token counters', () => {
  const models = { a: { tokens: { prompt: 30, input: 5, cached: 25, candidates: 4, thoughts: 3, total: 40 } },
    b: { tokens: { input: 7, cached: 3, candidates: 2, thoughts: 1 } }, empty: {} };
  assert.deepEqual(normalizeUsage({ models }), { input_tokens: 40, cached_input_tokens: 28,
    output_tokens: 6, reasoning_tokens: 4, total_tokens: 53 });
  assert.equal(normalizeUsage({ models, input_tokens: 0, output_tokens: 1 }).input_tokens, 0);
  assert.equal(normalizeUsage({ models, input: 12 }).input_tokens, 40);
  for (const [raw, written] of [
    [{ input_tokens: 100, input_tokens_details: { cached_tokens: 40 } }, undefined],
    [{ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } }, undefined],
    [{ inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 5 }, 5],
    [{ input_tokens: 55, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 }, 5],
    [{ input: 55, cache: { read: 40, write: 5 } }, 5],
    [{ promptTokenCount: 100, cachedContentTokenCount: 40 }, undefined],
    [{ input_tokens: 100, cached: 40 }, undefined],
  ]) {
    const usage = normalizeUsage(raw);
    assert.equal(usage.input_tokens, 100);
    assert.equal(usage.cache_write_tokens, written);
    assert.equal(cacheHitRatio(usage), .4);
    assert.deepEqual(normalizeUsage(usage), usage);
  }
});
