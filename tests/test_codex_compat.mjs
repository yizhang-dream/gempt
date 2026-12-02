import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { handleTool } from '../core/mcp-server.mjs';
import { codexBinary, detectCodexBinary } from '../core/runners/codex-binary.mjs';
import { appServerStatePath, readAppServerState } from '../magpie_plugin/lib/app-server-client.mjs';
import { createAppServerManager } from '../magpie_plugin/lib/app-server-manager.mjs';
import { codexEnvironment } from '../magpie_plugin/lib/app-server-process.mjs';
import { runAppServer } from '../magpie_plugin/lib/app-server-run.mjs';
import { commandAclMonitor, configDiagnostic } from '../magpie_plugin/lib/codex-diagnostics.mjs';
import { buildEscalationSuggestion } from '../magpie_plugin/lib/routing.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';
import { serveAppServerSocket, threadFixture } from './app-server-fixture.mjs';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('./codex-cli-fixture.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/gempt.mjs', import.meta.url));
const schemaError = "failed to load configuration: unknown variant 'default'";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-codex-compat-'));
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const executable = join(root, 'codex.mjs');
  copyFileSync(fixture, executable);
  chmodSync(executable, 0o755);
  const gatewayUrl = 'http://127.0.0.1:3425';
  writeFileSync(configPath, JSON.stringify({ codex: { cli_path: executable }, magpie: { base_url: gatewayUrl } }));
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: join(root, 'daemon.json') };
  delete env.GEMPT_CODEX_HOME;
  delete env.GEMPT_CODEX_HOME_MODE;
  const state = () => JSON.parse(readFileSync(env.GEMPT_APP_SERVER_STATE));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, configPath, sessionsDir, executable, gatewayUrl, env, state };
}

function busyRun(f) {
  const dir = join(f.sessionsDir, 'runs', 'a'.repeat(32));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ run_id: 'a'.repeat(32), state: 'running', pid: process.pid, cwd: f.root }));
  return () => rmSync(dir, { recursive: true });
}

test('private, explicit and inherited homes produce independent child environments', (t) => {
  const f = setup(t);
  const original = { cOdEx_HoMe: join(f.root, 'desktop'), CodeX_Sqlite_HoMe: f.root, OpEnAi_bAsE_Url: 'bad',
    openai_API_KEY: 'desktop', codex_api_key: 'desktop', cOdex_thread_id: 'parent', PATH: 'path', SystemRoot: 'windows',
    HTTPS_PROXY: 'proxy', My_GATEWAY_CREDENTIAL: 'secret', GEMPT_MAGPIE_API_KEY: 'secret', GEMPT_APP_SERVER_GATEWAY_TOKEN: 'parent' };
  const isolated = codexEnvironment(f.configPath, original, 'my_gateway_credential');
  assert.equal(isolated.codex_home, join(f.root, 'codex-home'));
  assert.equal(isolated.childEnv.CODEX_SQLITE_HOME, isolated.codex_home);
  assert.deepEqual(Object.keys(isolated.childEnv).sort(), ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'HTTPS_PROXY', 'NO_PROXY', 'PATH', 'SystemRoot', 'no_proxy'].sort());
  assert.equal(original.openai_API_KEY, 'desktop');
  const second = codexEnvironment(join(f.root, 'second.json'), original);
  assert.match(second.codex_home, /codex-home-[0-9a-f]{12}$/);
  assert.notEqual(appServerStatePath(f.configPath, {}), appServerStatePath(join(f.root, 'second.json'), {}));
  const optOut = { ...original, GEMPT_CODEX_HOME_MODE: 'inherit' };
  assert.equal(codexEnvironment(f.configPath, optOut).codex_home, original.cOdEx_HoMe);
  const custom = join(f.root, 'custom');
  assert.equal(codexEnvironment(f.configPath, { ...optOut, GEMPT_CODEX_HOME: custom }).codex_home, custom);
  assert.throws(() => codexEnvironment(f.configPath, { GEMPT_CODEX_HOME: './relative' }), /absolute/);
});

test('Windows npm shim identifies the native package even when the shim does not change', (t) => {
  const f = setup(t);
  const shim = join(f.root, 'codex.cmd');
  writeFileSync(shim, '@echo off\r\nnode "%~dp0/node_modules/@openai/codex/bin/codex.js" %*');
  const pkg = join(f.root, 'node_modules', '@openai', 'codex');
  const platform = join(dirname(pkg), 'codex-win32-x64');
  const vendor = join(platform, 'vendor', 'x86_64-pc-windows-msvc', 'bin');
  mkdirSync(vendor, { recursive: true });
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  writeFileSync(join(pkg, 'bin', 'codex.js'), '');
  writeFileSync(join(pkg, 'package.json'), '{"name":"@openai/codex"}');
  writeFileSync(join(platform, 'package.json'), '{}');
  const native = join(vendor, 'codex.exe');
  writeFileSync(native, 'original');
  assert.equal(codexBinary(shim, process.env, 'win32', 'x64'), realpathSync(native));
  const ps1 = join(f.root, 'codex.ps1');
  writeFileSync(ps1, '& node "$basedir/node_modules/@openai/codex/bin/codex.js" $args');
  assert.equal(codexBinary(ps1, process.env, 'win32', 'x64'), realpathSync(native));
  const unrelated = join(f.root, 'desktop.exe');
  writeFileSync(unrelated, 'different executable');
  writeFileSync(shim, '@"%~dp0/desktop.exe" %*');
  assert.equal(codexBinary(shim, process.env, 'win32', 'x64'), realpathSync(unrelated));
  assert.match(detectCodexBinary(join(f.root, 'nope'), f.env).error, /nope.*not found/);
  assert.equal(detectCodexBinary(process.execPath, f.env).cli, '');
  assert.match(detectCodexBinary(process.execPath, f.env).error, /--ws-token-file/);
});

function fakeChild() {
  const child = new EventEmitter();
  child.pid = process.pid;
  child.stderr = new EventEmitter();
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0); };
  return child;
}

test('daemon upgrades its binary or home while idle and drains before replacing busy instances', async (t) => {
  const f = setup(t);
  const starts = [];
  const manager = createAppServerManager({ ...f, healthIntervalMs: 0, connect: async () => ({ close() {} }),
    spawnProcess(bin, args, opts) { starts.push(opts); return fakeChild(); } });
  try {
    await manager.ensureRunning();
    const first = f.state();
    assert.equal(first.codex_bin_path, realpathSync(f.executable));
    assert.equal(first.codex_bin_size, statSync(f.executable).size);
    assert.equal(first.codex_bin_mtime_ms, statSync(f.executable).mtimeMs);
    assert.equal(first.codex_version, 'codex-cli 0.0.0-fixture');
    assert.equal(first.codex_home_mode, 'isolated');
    assert.equal(starts[0].cwd, first.codex_home);
    if (process.platform !== 'win32') assert.equal(statSync(first.codex_home).mode & 0o777, 0o700);
    utimesSync(f.executable, new Date(), new Date(first.codex_bin_mtime_ms + 3000));
    await manager.ensureRunning();
    assert.equal(starts.length, 2);
    const second = f.state();
    assert.notEqual(first.instance_id, second.instance_id);
    const finish = busyRun(f);
    f.env.GEMPT_CODEX_HOME = join(f.root, 'custom');
    assert.equal((await manager.ensureRunning()).draining, true);
    assert.equal(starts.length, 2);
    assert.throws(() => readAppServerState(f.configPath, f.env, { newTurn: true }), /draining/);
    assert.equal(readAppServerState(f.configPath, f.env).instance_id, second.instance_id);
    finish();
    await manager.ensureRunning();
    assert.equal(starts.length, 3);
    assert.equal(f.state().codex_home, f.env.GEMPT_CODEX_HOME);
  } finally { await manager.stop(); }
});

test('unmarked pre-existing PID cannot be terminated or escalated during replacement', async (t) => {
  const f = setup(t);
  const foreign = 777777;
  writeFileSync(f.env.GEMPT_APP_SERVER_STATE, JSON.stringify({ pid: foreign, status: 'running' }));
  const terminated = [];
  const manager = createAppServerManager({ ...f, healthIntervalMs: 0, connect: async () => ({ close() {} }),
    isPidAlive: () => true, spawnProcess: fakeChild, terminateProcess: (child) => terminated.push(child.pid),
    verifyProcess: () => assert.fail('unknown PID has no marker'), waitForExit: () => assert.fail('no forced exit') });
  try { assert.ok((await manager.ensureRunning()).running); }
  finally { await manager.stop(); }
  assert.ok(!terminated.includes(foreign));
});

for (const fatalAt of ['probe', 'stderr']) test('quarantine persists across manager reload after ' + fatalAt, async (t) => {
  const f = setup(t);
  let launches = 0;
  let last;
  const options = { ...f, healthIntervalMs: 0, quarantineMs: 120000,
    connect: async () => { if (fatalAt === 'probe') throw new Error(schemaError); return { close() {} }; },
    spawnProcess() { launches++; return last = fakeChild(); } };
  const first = createAppServerManager(options);
  try {
    await first.ensureRunning();
    if (fatalAt === 'stderr') {
      last.stderr.emit('data', 'failed to load configuration: ');
      last.stderr.emit('data', "unknown variant 'default'");
    }
    await first.ensureRunning({ probe: true });
    assert.equal(f.state().status, 'quarantine');
    assert.equal(f.state().diagnostic.code, 'CODEX_CONFIG_SCHEMA_MISMATCH');
    assert.match(f.state().error, /gempt restart-server/);
    assert.equal(last.exitCode, 0);
  } finally { await first.stop(); }
  const reloaded = createAppServerManager(options);
  try {
    const cfg = JSON.parse(readFileSync(f.configPath));
    cfg.magpie.base_url = 'http://127.0.0.1:3411';
    writeFileSync(f.configPath, JSON.stringify(cfg));
    assert.equal((await reloaded.ensureRunning({ probe: true })).running, false);
    assert.equal(launches, 1);
    utimesSync(f.executable, new Date(), new Date(statSync(f.executable).mtimeMs + 5000));
    await reloaded.ensureRunning();
    assert.equal(launches, 2);
  } finally { await reloaded.stop(); }
});

test('resident restart returns busy to CLI and MCP and accepts explicit force', async (t) => {
  const f = setup(t);
  const service = await startServer({ ...f, port: 0, manageAppServer: true,
    appServerOptions: { env: f.env, healthIntervalMs: 0, connect: async () => ({ close() {} }), spawnProcess: fakeChild } });
  try {
    assert.ok((await service.appServer.ensureRunning()).running);
    const before = f.state().instance_id;
    busyRun(f);
    const response = await handleTool('gpt_ctl', { action: 'restart_server' }, f.env, f);
    assert.equal(JSON.parse(response.content[0].text).status, 409);
    await assert.rejects(exec(process.execPath, [cli, 'restart-server', '--config', f.configPath], { env: f.env }),
      (err) => JSON.parse(err.stdout).status === 409);
    assert.equal(f.state().instance_id, before);
    const forced = await exec(process.execPath, [cli, 'restart-server', '--force', '--config', f.configPath], { env: f.env });
    assert.equal(JSON.parse(forced.stdout).ok, true);
    assert.notEqual(f.state().instance_id, before);
  } finally { await service.close(); }
});

test('ACL repair uses the actual home, and config diagnostics retain upgrade instructions', () => {
  const detect = commandAclMonitor({ codex_home: 'D:\\private\\codex', codex_home_mode: 'explicit' });
  assert.equal(detect('one', 'helper_sandbox_lock_failed', true, 'th', 'tu'), null);
  const error = detect('two', 'lock sandbox bin dir D:\\private\\codex\\.sandbox-bin failed', true, 'th', 'tu');
  assert.equal(error.path, 'D:\\private\\codex\\.sandbox-bin');
  assert.ok(error.repair_command.includes('"' + error.path + '"'));
  const legacy = commandAclMonitor({});
  legacy('1', 'SetNamedSecurityInfoW failed: 5', true, 't', 'u');
  assert.match(legacy('2', 'helper_sandbox_lock_failed', true, 't', 'u').repair_command, /%USERPROFILE%\\\.codex\\\.sandbox-bin/);
  const diag = configDiagnostic(schemaError, { codex_home: 'home', codex_version: 'old', codex_bin_path: 'real-cli' }, 'win32');
  assert.match(diag.message, /real-cli \(old\)/);
  assert.match(diag.message, /where.exe codex.*npm install -g @openai\/codex@latest.*--version.*gempt restart-server/);
  assert.equal(buildEscalationSuggestion({ errorMessage: diag.message }), '');
});

async function rpcFixture(handler, { deferListen = false } = {}) {
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    serveAppServerSocket(req, socket, (packet, send) => {
      if (packet.method === 'initialize') send({ id: packet.id, result: {} });
      else if (packet.id != null) handler(packet, send);
    });
  });
  const listen = (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  if (!deferListen) await listen(0);
  return { listen, get port() { return server.address()?.port; }, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  } };
}

for (const outcome of ['normal', 'interrupt-confirmed', 'interrupt-unconfirmed']) {
  test('streamed command ACL accounting over WebSocket: ' + outcome, async (t) => {
    const f = setup(t);
    const thread = threadFixture();
    const scope = { threadId: 'thread-1', turnId: 'turn-1' };
    let interrupts = 0;
    const rpc = await rpcFixture(({ id, method, params }, send) => {
      const emit = (method, payload) => send({ method, params: { ...scope, ...payload } });
      const delta = (itemId, delta, scopeOverride = {}) => emit('item/commandExecution/outputDelta', { itemId, delta, ...scopeOverride });
      const command = (id, output) => emit('item/completed', { item: { id, type: 'commandExecution', aggregatedOutput: output } });
      if (method === 'thread/start') return send({ id, result: thread(method, params) });
      if (method === 'turn/interrupt') {
        assert.deepEqual(params, scope);
        interrupts++;
        send({ id, result: {} });
        if (outcome === 'interrupt-confirmed') emit('turn/completed', { turn: { id: scope.turnId, status: 'interrupted' } });
        return;
      }
      assert.equal(method, 'turn/start');
      send({ id, result: { turn: { id: scope.turnId } } });
      emit('turn/started', { turn: { id: scope.turnId } });
      delta('first', 'helper_sandbox_');
      delta('first', 'lock_failed');
      command('first', 'helper_sandbox_lock_failed');
      command('first', 'helper_sandbox_lock_failed');
      emit('item/agentMessage/delta', { itemId: 'assistant', delta: 'helper_sandbox_lock_failed' });
      delta('foreign-turn', 'helper_sandbox_lock_failed', { turnId: 'another-turn' });
      delta('foreign-thread', 'helper_sandbox_lock_failed', { threadId: 'another-thread' });
      command('healthy', 'ok');
      command('another-failure', 'lock sandbox bin dir C:\\codex\\.sandbox-bin failed');
      if (outcome === 'normal') {
        emit('turn/completed', { turn: { id: scope.turnId, status: 'completed', items: [{ id: 'assistant', type: 'agentMessage', text: 'done' }] } });
      } else {
        delta('last', 'SetNamedSecurity');
        delta('last', 'InfoW: failed: 5');
        command('last', 'SetNamedSecurityInfoW: failed: 5');
      }
    });
    const home = 'D:\\GemPT\\codex-home';
    writeFileSync(f.env.GEMPT_APP_SERVER_STATE, JSON.stringify({ status: 'running', auth_token: 'fixture',
      auth_header: 'Authorization', ws_url: 'ws://127.0.0.1:' + rpc.port, gateway_url: f.gatewayUrl, codex_home: home }));
    const runFile = join(f.root, 'run.json');
    writeFileSync(runFile, '{}');
    try {
      const result = runAppServer({ ...f, runFile, sessionId: 'fixture', onIdentity() {}, prompt: 'helper_sandbox_lock_failed',
        cwd: f.root, model: 'm', effort: 'low', sandbox: 'read-only', approvalPolicy: 'never', timeoutSec: 4, interruptConfirmMs: 75 });
      if (outcome === 'normal') {
        assert.equal((await result).text, 'done');
        assert.equal(interrupts, 0);
      } else {
        await assert.rejects(result, (error) => {
          const confirmed = outcome === 'interrupt-confirmed';
          assert.deepEqual(error.details, { code: 'CODEX_WINDOWS_SANDBOX_ACL_LOCKED', thread_id: scope.threadId,
            turn_id: scope.turnId, codex_home: home, path: home + '\\.sandbox-bin',
            repair_command: 'icacls "' + home + '\\.sandbox-bin" /grant "%USERNAME%:(OI)(CI)F" /t', interrupt_confirmed: confirmed });
          assert.equal(error.remoteTurnUnconfirmed, !confirmed);
          assert.deepEqual(JSON.parse(readFileSync(runFile)).diagnostic, error.details);
          return true;
        });
        assert.equal(interrupts, 1);
      }
    } finally { await rpc.close(); }
  });
}

test('first thread RPC quarantines the resident and preserves actionable errors through the execution tool', async (t) => {
  const f = setup(t);
  let failedRpc = 0;
  const rpc = await rpcFixture(({ method, id }, send) => {
    assert.equal(method, 'thread/start');
    failedRpc++;
    send({ id, error: { code: -32000, message: schemaError } });
  }, { deferListen: true });
  let launches = 0;
  const service = await startServer({ ...f, port: 0, manageAppServer: true,
    appServerOptions: { env: f.env, healthIntervalMs: 0, async spawnProcess(_bin, args) {
      launches++;
      await rpc.listen(Number(new URL(args[args.indexOf('--listen') + 1]).port));
      return fakeChild();
    } } });
  try {
    assert.ok((await service.appServer.ensureRunning()).running);
    const id = 'b'.repeat(32);
    const runDir = join(f.sessionsDir, 'runs', id);
    const cwd = mkdtempSync(join(tmpdir(), 'gempt-compat-project-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(runDir, { recursive: true });
    const execRunFile = join(runDir, 'state.json');
    writeFileSync(execRunFile, JSON.stringify({ run_id: id }));
    const tools = createExecutionTools({ ...f, execRunFile, options: { exec: true }, env: { ...f.env, GEMPT_WORKSPACE_ROOT: cwd } });
    await assert.rejects(tools.exec.execute({ goal: 'inspect', cwd, model: 'codex/gpt-6.2-sol', cli: 'codex', run_id: id }), (err) => {
      assert.equal(err.code, 'CODEX_CONFIG_SCHEMA_MISMATCH', err.stack);
      assert.equal(err.details.codex_bin_path, realpathSync(f.executable));
      assert.equal(err.details.codex_home, join(f.root, 'codex-home'));
      assert.match(err.message, /npm install -g @openai\/codex@latest/);
      assert.doesNotMatch(err.message, /fresh thread/i);
      return true;
    });
    assert.equal(failedRpc, 1);
    assert.equal(f.state().status, 'quarantine');
    assert.equal((await service.appServer.ensureRunning({ probe: true })).running, false);
    assert.equal(launches, 1);
  } finally { await service.close(); await rpc.close(); }
});

test('PATH skips an incompatible alias and revalidates the native npm target behind a stable symlink',
  { skip: process.platform === 'win32' }, async (t) => {
    const f = setup(t);
    const aliasDir = join(f.root, 'desktop');
    const cliDir = join(f.root, 'cli');
    const pkg = join(f.root, 'node_modules', '@openai', 'codex');
    const triple = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') +
      (process.platform === 'darwin' ? '-apple-darwin' : '-unknown-linux-musl');
    const vendor = join(pkg, 'vendor', triple, 'bin');
    for (const dir of [aliasDir, cliDir, vendor, join(pkg, 'bin')]) mkdirSync(dir, { recursive: true });
    const native = join(vendor, 'codex');
    // Use /bin/sh so the capability check works with this two-directory PATH.
    writeFileSync(native, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 1.0"; else echo "--listen --ws-auth --ws-token-file"; fi\n');
    chmodSync(native, 0o755);
    const alias = join(aliasDir, 'codex');
    writeFileSync(alias, '#!/bin/sh\necho "Desktop --listen --ws-auth --ws-token-file-other"\n');
    chmodSync(alias, 0o755);
    const entry = join(pkg, 'bin', 'codex.js');
    copyFileSync(fixture, entry);
    chmodSync(entry, 0o755);
    writeFileSync(join(pkg, 'package.json'), '{"name":"@openai/codex"}');
    const shim = join(cliDir, 'codex');
    symlinkSync(entry, shim);
    const shimMtime = statSync(shim).mtimeMs;
    const env = { ...f.env, PATH: [aliasDir, cliDir].join(delimiter), CODEX_CLI_PATH: '', CODEX_BIN: '' };
    assert.equal(detectCodexBinary('', env, { includeFallbackDirs: false }).path, realpathSync(native));
    writeFileSync(f.configPath, JSON.stringify({ execution: { cli_paths: { codex: shim } } }));
    const manager = createAppServerManager({ ...f, env, healthIntervalMs: 0, connect: async () => ({ close() {} }), spawnProcess: fakeChild });
    try {
      assert.ok((await manager.ensureRunning()).running);
      const before = f.state();
      writeFileSync(native, readFileSync(native, 'utf8').replace('1.0', '2.0'));
      utimesSync(native, new Date(), new Date(before.codex_bin_mtime_ms + 3000));
      assert.ok((await manager.ensureRunning()).running);
      assert.equal(statSync(shim).mtimeMs, shimMtime);
      assert.equal(f.state().codex_bin_size, before.codex_bin_size);
      assert.equal(f.state().codex_version, 'codex-cli 2.0');
      assert.notEqual(f.state().instance_id, before.instance_id);
    } finally { await manager.stop(); }
  });
