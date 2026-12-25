import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CUA, editAdvancedSettings, getCuaConfig, normalizeConfig, normalizeCuaConfig,
  policySnapshot, resolveEffectiveConfig,
} from '../core/config.mjs';
import {
  CUA_DEVELOPER_INSTRUCTIONS, CUA_MCP_SERVER_NAME, collectDisplayEnv, detectCuaDriverBinary,
  normalizeCuaUrl, redactCuaConfig, resolveCuaMcpServer,
} from '../core/cua.mjs';
import { runDoctor } from '../core/cli-doctor.mjs';
import { handleTool, TOOLS } from '../core/mcp-server.mjs';
import { codexRunner } from '../core/runners/codex.mjs';
import { resolveRunnerId } from '../core/runners/registry.mjs';
import { dispatchRun, saveRun } from '../core/runs.mjs';
import { runAppServer } from '../magpie_plugin/lib/app-server-run.mjs';
import { updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools.mjs';
import { serveAppServerSocket, threadFixture } from './app-server-fixture.mjs';

function makeTmpDir(t, prefix = 'gempt-cua-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return dir;
}

function makeFakeExecutable(dir, name, content = '#!/usr/bin/env sh\necho "cua-driver 0.73.7"\n') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, content, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

test('cua config defaults, normalization, validation, URL-change header scrubbing, and global-only scope', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-cfg-');
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: 'http://127.0.0.1:3425' } }));

  // Defaults
  const normalized = normalizeConfig({});
  assert.deepEqual(normalized.cua, {
    enabled: false,
    transport: 'stdio',
    command: '',
    args: ['mcp'],
    env: {},
    url: '',
    headers: {},
    startup_timeout_sec: 15,
    tool_timeout_sec: 120,
  });
  assert.equal(DEFAULT_CUA.enabled, false);
  assert.equal(getCuaConfig(null).enabled, false);

  // Normalization clamps invalid fields safely
  const messy = normalizeCuaConfig({
    enabled: true,
    transport: 'HTTP',
    url: 'https://example.internal:8765/mcp',
    headers: { Authorization: 'Bearer super-secret-token', 'Bad Header': 'ignored' },
    env: { DISPLAY: ':0', 'BAD-KEY': 'ignored' },
    args: ['mcp', '--quiet'],
    startup_timeout_sec: 20,
    tool_timeout_sec: 99999, // out of range -> default 120
  });
  assert.equal(messy.transport, 'http');
  assert.deepEqual(messy.headers, { Authorization: 'Bearer super-secret-token' });
  assert.deepEqual(messy.env, { DISPLAY: ':0' });
  assert.equal(messy.startup_timeout_sec, 20);
  assert.equal(messy.tool_timeout_sec, 120);

  // Redaction never exposes secret values
  const redacted = redactCuaConfig(messy);
  assert.deepEqual(redacted.header_keys, ['Authorization']);
  assert.deepEqual(redacted.env_keys, ['DISPLAY']);
  assert.equal(redacted.has_headers, true);
  assert.ok(!JSON.stringify(redacted).includes('super-secret-token'));

  // Validation via editAdvancedSettings
  assert.equal(editAdvancedSettings({ data: {} }, 'cua', { transport: 'ws' }).ok, false);
  assert.equal(editAdvancedSettings({ data: {} }, 'cua', { url: 'ftp://bad.example/mcp' }).ok, false);
  assert.equal(editAdvancedSettings({ data: {} }, 'cua', { url: 'http://user:pass@host/mcp' }).ok, false);
  assert.equal(editAdvancedSettings({ data: {} }, 'cua', { headers: { Authorization: 'bad\nvalue' } }).ok, false);
  assert.equal(editAdvancedSettings({ data: {} }, 'cua', { startup_timeout_sec: 0 }).ok, false);

  // URL-change scrubs existing headers unless caller explicitly provides replacement headers
  const step1 = editAdvancedSettings({ data: {} }, 'cua', {
    enabled: true,
    transport: 'http',
    url: 'http://127.0.0.1:8765/mcp',
    headers: { Authorization: 'Bearer old-secret' },
  });
  assert.ok(step1.next);
  assert.equal(step1.next.cua.headers.Authorization, 'Bearer old-secret');

  const step2 = editAdvancedSettings({ data: step1.next }, 'cua', {
    url: 'http://127.0.0.1:9999/mcp',
  });
  assert.ok(step2.next);
  assert.equal(step2.next.cua.url, 'http://127.0.0.1:9999/mcp');
  assert.deepEqual(step2.next.cua.headers, {}, 'changing cua.url must scrub prior headers');

  // clear_headers works cleanly
  const step3 = editAdvancedSettings({ data: step1.next }, 'cua', { clear_headers: true });
  assert.deepEqual(step3.next.cua.headers, {});

  // Global-only invariant: NOT in policyFields, NOT overridable per conversation or profile
  const rawWithOverride = {
    cua: { enabled: false, transport: 'stdio' },
    profiles: { p1: { label: 'P1', cua: { enabled: true } } },
    conversation_bindings: { conv1: { profile: 'p1', overrides: { cua: { enabled: true } } } },
  };
  const effective = resolveEffectiveConfig(rawWithOverride, 'conv1');
  assert.equal(effective.cua.enabled, false);
  assert.equal(Object.keys(effective.scope_meta.sources).some((k) => k.startsWith('cua')), false);
  assert.equal(Object.hasOwn(policySnapshot(effective), 'cua'), false);

  // updateSettings allows cua globally and rejects cua in conversation scope
  const convErr = await updateSettings({ cua: { enabled: true } }, { configPath, conversationId: 'conv1', scope: 'conversation' });
  assert.equal(convErr.ok, false);
  assert.equal(convErr.status, 400);

  const globOk = await updateSettings({ cua: { enabled: true, transport: 'stdio' } }, { configPath, scope: 'global' });
  assert.equal(globOk.ok, true);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).cua.enabled, true);
});

test('resolveCuaMcpServer supports stdio (auto-detect + display env) and http (custom url + headers) with redacted summary', (t) => {
  const root = makeTmpDir(t, 'gempt-cua-resolve-');
  const fakeHome = join(root, 'home');
  const localBin = join(fakeHome, '.local', 'bin');
  const cuaBin = makeFakeExecutable(localBin, 'cua-driver');

  // Disabled -> rejected
  const disabled = resolveCuaMcpServer({ cua: { enabled: false } }, { HOME: fakeHome, PATH: '' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.reason, 'disabled');

  // Stdio auto-detect from ~/.local/bin + Linux display env merge (cfg.cua.env takes precedence)
  const envLinux = {
    HOME: fakeHome,
    PATH: '/nonexistent-dir',
    DISPLAY: ':0',
    XAUTHORITY: '/run/user/1000/gdm/Xauthority',
    WAYLAND_DISPLAY: '',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  };
  assert.deepEqual(collectDisplayEnv(envLinux), {
    DISPLAY: ':0',
    XAUTHORITY: '/run/user/1000/gdm/Xauthority',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  });
  assert.equal(detectCuaDriverBinary('', envLinux, { platform: 'linux', home: fakeHome }), cuaBin);

  const stdioRes = resolveCuaMcpServer({
    cua: {
      enabled: true,
      transport: 'stdio',
      args: ['mcp'],
      env: { DISPLAY: ':99', CUA_SECRET_TOKEN: 'shh-local' },
      startup_timeout_sec: 18,
      tool_timeout_sec: 90,
    },
  }, envLinux, { platform: 'linux', home: fakeHome });
  assert.equal(stdioRes.ok, true);
  assert.equal(stdioRes.name, CUA_MCP_SERVER_NAME);
  assert.equal(stdioRes.server.command, cuaBin);
  assert.deepEqual(stdioRes.server.args, ['mcp']);
  assert.equal(stdioRes.server.env.DISPLAY, ':99');
  assert.equal(stdioRes.server.env.XAUTHORITY, '/run/user/1000/gdm/Xauthority');
  assert.equal(stdioRes.server.env.CUA_SECRET_TOKEN, 'shh-local');
  assert.equal(stdioRes.server.startup_timeout_sec, 18);
  assert.equal(stdioRes.server.tool_timeout_sec, 90);
  assert.ok(!JSON.stringify(stdioRes.summary).includes('shh-local'));
  assert.ok(stdioRes.summary.env_keys.includes('CUA_SECRET_TOKEN'));

  // Missing binary returns actionable hint
  const missing = resolveCuaMcpServer({
    cua: { enabled: true, transport: 'stdio', command: join(root, 'does-not-exist') },
  }, { HOME: fakeHome, PATH: '' }, { platform: 'linux', home: fakeHome });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_binary');
  assert.match(missing.hint, /cua-driver|cua\.command/);

  // Windows %USERPROFILE%\.local\bin\cua-driver.exe detection
  const winHome = join(root, 'win-home');
  const winBin = makeFakeExecutable(join(winHome, '.local', 'bin'), 'cua-driver.exe', 'MZ');
  assert.equal(
    detectCuaDriverBinary('', { USERPROFILE: winHome, Path: '' }, { platform: 'win32', home: winHome }),
    winBin,
  );

  // HTTP transport with custom URL + headers
  assert.equal(normalizeCuaUrl('https://cua.example.test:8443/mcp'), 'https://cua.example.test:8443/mcp');
  const httpRes = resolveCuaMcpServer({
    cua: {
      enabled: true,
      transport: 'http',
      url: 'https://cua.example.test:8443/mcp',
      headers: { Authorization: 'Bearer top-secret-http-key', 'X-Client': 'gempt' },
      startup_timeout_sec: 12,
      tool_timeout_sec: 75,
    },
  }, envLinux);
  assert.equal(httpRes.ok, true);
  assert.equal(httpRes.name, 'cua_driver');
  assert.deepEqual(httpRes.server, {
    url: 'https://cua.example.test:8443/mcp',
    http_headers: { Authorization: 'Bearer top-secret-http-key', 'X-Client': 'gempt' },
    startup_timeout_sec: 12,
    tool_timeout_sec: 75,
  });
  assert.deepEqual(httpRes.summary.header_keys, ['Authorization', 'X-Client']);
  assert.ok(!JSON.stringify(httpRes.summary).includes('top-secret-http-key'));

  // Invalid HTTP URL rejected
  const badHttp = resolveCuaMcpServer({ cua: { enabled: true, transport: 'http', url: '' } }, envLinux);
  assert.equal(badHttp.ok, false);
  assert.equal(badHttp.reason, 'invalid_url');
});

test('gpt_run schema, dispatchRun gates, zero-secret persistence, runner selection, and display env forwarding', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-dispatch-');
  const workspace = join(root, 'repo');
  const sessionsDir = join(root, 'sessions');
  const settingsDir = join(root, 'settings');
  const configPath = join(settingsDir, 'config.json');
  const fakeBin = join(root, 'bin');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(settingsDir, { recursive: true });
  const cuaBin = makeFakeExecutable(fakeBin, 'cua-driver');
  const claudeBin = makeFakeExecutable(fakeBin, 'claude', '#!/usr/bin/env sh\necho "2.0.0"\n');

  // Tool schema exposes optional boolean cua with default false
  const gptRunTool = TOOLS.find((entry) => entry.name === 'gpt_run');
  assert.ok(gptRunTool);
  assert.equal(gptRunTool.inputSchema.properties.cua?.type, 'boolean');
  assert.equal(gptRunTool.inputSchema.properties.cua?.default, false);
  assert.equal(codexRunner.capabilities.cuaMcp, true);

  // resolveRunnerId rejects non-Codex runner when cua=true and prefers codex under auto
  const envWithOnlyClaude = { PATH: fakeBin, HOME: root };
  const explicitNonCodex = resolveRunnerId({
    requested: 'claude',
    cua: true,
    cfg: { execution: { default_cli: 'auto', cli_paths: { claude: claudeBin } } },
    env: envWithOnlyClaude,
    opts: { includeFallbackDirs: false },
  });
  assert.equal(explicitNonCodex.ok, false);
  assert.equal(explicitNonCodex.cua_unsupported, true);
  assert.match(explicitNonCodex.error, /does not support CUA MCP/i);

  const autoNoCuaCapable = resolveRunnerId({
    requested: 'auto',
    model: 'claude/sonnet',
    cua: true,
    cfg: { execution: { default_cli: 'auto', cli_paths: { claude: claudeBin } } },
    env: envWithOnlyClaude,
    opts: { includeFallbackDirs: false },
  });
  assert.equal(autoNoCuaCapable.ok, false);
  assert.equal(autoNoCuaCapable.cua_unsupported, true);

  const codexFixtureSrc = fileURLToPath(new URL('./codex-cli-fixture.mjs', import.meta.url));
  const fakeCodex = join(fakeBin, 'codex.mjs');
  copyFileSync(codexFixtureSrc, fakeCodex);
  chmodSync(fakeCodex, 0o755);
  const autoPreferCodex = resolveRunnerId({
    requested: 'auto',
    model: 'claude/sonnet',
    cua: true,
    cfg: { execution: { default_cli: 'auto', cli_paths: { claude: claudeBin, codex: fakeCodex } } },
    env: envWithOnlyClaude,
    opts: { includeFallbackDirs: false },
  });
  assert.equal(autoPreferCodex.ok, true);
  assert.equal(autoPreferCodex.cli, 'codex');

  const emptyMagpieDir = join(root, 'empty-magpie');
  mkdirSync(emptyMagpieDir, { recursive: true });
  const baseEnv = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: emptyMagpieDir,
    GEMPT_DISABLE_EXEC_POOL: '1',
    DISPLAY: ':42',
    XAUTHORITY: '/tmp/test-xauth',
  };

  // 1) Disabled config -> cua=true rejected at dispatch
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: { work_split: 'copilot', default_tier: 'sonnet' },
    cua: { enabled: false },
  }));
  await assert.rejects(
    () => dispatchRun({ goal: 'Click button', cwd: workspace, access: 'change', cua: true, background: true }, {
      env: baseEnv, configPath, sessionsDir,
    }),
    /CUA is disabled/i,
  );

  // 2) Enabled config + read-only access -> rejected
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: { work_split: 'copilot', default_tier: 'sonnet' },
    cua: {
      enabled: true,
      transport: 'http',
      url: 'https://cua.example.test/mcp',
      headers: { Authorization: 'Bearer NEVER_PERSIST_THIS_SECRET' },
      env: { CUA_API_SECRET: 'NEVER_PERSIST_ENV_SECRET' },
    },
  }));
  await assert.rejects(
    () => dispatchRun({ goal: 'Inspect GUI', cwd: workspace, access: 'inspect', cua: true, background: true }, {
      env: baseEnv, configPath, sessionsDir,
    }),
    /writable access/i,
  );
  await assert.rejects(
    () => handleTool('gpt_run', { goal: 'Inspect GUI', cwd: workspace, access: 'inspect', cua: true }, baseEnv, {
      configPath, sessionsDir,
    }),
    /writable access/i,
  );

  // 3) Locked non-Codex CLI rejected when cua=true
  await assert.rejects(
    () => dispatchRun({ goal: 'Click', cwd: workspace, access: 'change', cli: 'claude', cua: true, background: true }, {
      env: baseEnv, configPath, sessionsDir,
    }),
    /does not support CUA MCP/i,
  );

  // 4) Enabled config + access=change + cua=true succeeds, persists ONLY boolean cua:true (zero secrets!), and forwards display env
  let capturedLaunchEnv = null;
  let capturedPacketPath = null;
  const fakeLauncher = async (_nodeBin, argv, opts) => {
    capturedLaunchEnv = opts.env;
    capturedPacketPath = argv[argv.indexOf('--packet') + 1];
    return { pid: process.pid, unref() {} };
  };
  const cuaRec = await dispatchRun(
    { goal: 'Open app window', cwd: workspace, access: 'change', cua: true, background: true },
    { env: baseEnv, configPath, sessionsDir, launchDetachedImpl: fakeLauncher },
  );
  assert.equal(cuaRec.cua, true);
  assert.equal(capturedLaunchEnv.DISPLAY, ':42');
  assert.equal(capturedLaunchEnv.XAUTHORITY, '/tmp/test-xauth');

  const runDir = join(sessionsDir, 'runs', cuaRec.run_id);
  const stateRaw = readFileSync(join(runDir, 'state.json'), 'utf8');
  const dispatchRaw = readFileSync(capturedPacketPath, 'utf8');
  const workerPacketRaw = readFileSync(join(runDir, 'worker-packet.json'), 'utf8');
  for (const rawText of [stateRaw, dispatchRaw, workerPacketRaw]) {
    assert.ok(!rawText.includes('NEVER_PERSIST_THIS_SECRET'), 'cua.headers secret must never be persisted in run artifacts');
    assert.ok(!rawText.includes('NEVER_PERSIST_ENV_SECRET'), 'cua.env secret must never be persisted in run artifacts');
    assert.ok(!rawText.includes('cua.example.test'), 'cua endpoint details must be resolved at worker runtime, not persisted');
  }
  const parsedPacket = JSON.parse(workerPacketRaw);
  assert.equal(parsedPacket.record.cua, true);
  assert.equal(parsedPacket.args.cua, true);

  // 5) Normal run without cua=true has ZERO cua flag even when cua.enabled=true
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: { work_split: 'copilot', default_tier: 'sonnet' },
    cua: { enabled: true, transport: 'stdio', command: cuaBin },
  }));
  const normalRec = await dispatchRun(
    { goal: 'Normal coding task', cwd: workspace, access: 'change', background: true },
    { env: baseEnv, configPath, sessionsDir, launchDetachedImpl: fakeLauncher },
  );
  assert.equal(Object.hasOwn(normalRec, 'cua'), false);
  const normalPacket = JSON.parse(readFileSync(join(sessionsDir, 'runs', normalRec.run_id, 'worker-packet.json'), 'utf8'));
  assert.equal(normalPacket.record.cua, undefined);
  assert.equal(normalPacket.args.cua, undefined);
});

test('app-server-run injects cua_driver on start/resume/fork, merges gempt_board, tracks mcpToolCall progress, and declines elicitation cleanly', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-appsrv-');
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const gatewayUrl = 'http://127.0.0.1:3425';
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: gatewayUrl } }));

  const seenRequests = [];
  const seenClientReplies = [];
  const threads = threadFixture();
  let mode = 'start_cua';

  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    serveAppServerSocket(req, socket, (msg, send) => {
      if (msg.method) {
        seenRequests.push(msg);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { userAgent: 'mock-codex/0.177.4' } });
          return;
        }
        if (msg.method === 'initialized') return;
        if (['thread/start', 'thread/resume', 'thread/fork'].includes(msg.method)) {
          try {
            send({ id: msg.id, result: threads(msg.method, msg.params) });
          } catch (err) {
            send({ id: msg.id, error: { code: -32000, message: err.message } });
          }
          return;
        }
        if (msg.method === 'turn/start') {
          const threadId = msg.params.threadId;
          const turnId = `turn-${seenRequests.length}`;
          send({ id: msg.id, result: { turn: { id: turnId } } });
          send({ method: 'turn/started', params: { threadId, turnId } });
          if (mode === 'start_cua') {
            // Emit mcpToolCall start, progress, elicitation request, and completed item
            send({
              method: 'item/started',
              params: {
                threadId,
                turnId,
                item: { id: 'mcp-1', type: 'mcpToolCall', server: 'cua_driver', tool: 'health_report', arguments: {}, status: 'inProgress' },
              },
            });
            send({
              method: 'item/mcpToolCall/progress',
              params: { threadId, turnId, itemId: 'mcp-1', message: 'checking desktop accessibility' },
            });
            send({
              id: 777,
              method: 'mcpServer/elicitation/request',
              params: {
                threadId,
                turnId,
                serverName: 'cua_driver',
                mode: 'form',
                message: 'Confirm action?',
                requestedSchema: { type: 'object', properties: {} },
              },
            });
            // Complete the turn shortly after elicitation reply arrives
            setTimeout(() => {
              send({
                method: 'item/completed',
                params: {
                  threadId,
                  turnId,
                  item: { id: 'mcp-1', type: 'mcpToolCall', server: 'cua_driver', tool: 'health_report', arguments: {}, status: 'completed', result: { content: [] }, error: null },
                },
              });
              send({
                method: 'item/completed',
                params: {
                  threadId,
                  turnId,
                  item: { id: 'msg-1', type: 'agentMessage', text: 'CUA health_report ok.' },
                },
              });
              send({
                method: 'turn/completed',
                params: {
                  threadId,
                  turnId,
                  turn: { id: turnId, status: 'completed', items: [{ id: 'msg-1', type: 'agentMessage', text: 'CUA health_report ok.' }] },
                },
              });
            }, 30);
          } else {
            send({
              method: 'item/completed',
              params: { threadId, turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'done.' } },
            });
            send({
              method: 'turn/completed',
              params: { threadId, turnId, turn: { id: turnId, status: 'completed', items: [{ id: 'msg-2', type: 'agentMessage', text: 'done.' }] } },
            });
          }
          return;
        }
        return;
      }
      // Response from client to server-initiated request (e.g. elicitation)
      seenClientReplies.push(msg);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const statePath = join(root, 'app-server.json');
  writeFileSync(statePath, JSON.stringify({
    status: 'running',
    ws_url: `ws://127.0.0.1:${port}`,
    auth_header: 'Authorization',
    auth_token: 'testtoken123',
    gateway_url: gatewayUrl,
  }));
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: statePath };

  const makeRunFile = (id) => {
    const dir = join(sessionsDir, 'runs', id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify({ run_id: id, session_id: `sess-${id.slice(0, 6)}`, state: 'running', access: 'change', cwd: root }));
    return file;
  };

  // Case 1: thread/start WITH cua_driver + mcpToolCall + elicitation
  const cuaServerSpec = { command: '/usr/bin/cua-driver', args: ['mcp'], env: { DISPLAY: ':0' }, startup_timeout_sec: 15, tool_timeout_sec: 60 };
  const run1File = makeRunFile('1'.repeat(32));
  const res1 = await runAppServer({
    configPath, env, runFile: run1File, sessionId: 'sess-cua-1', onIdentity() {},
    prompt: 'Check health', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'medium',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 15,
    sessionsDir, cua: true, extraMcpServers: { cua_driver: cuaServerSpec },
  });
  assert.equal(res1.text, 'CUA health_report ok.');

  const startReq1 = seenRequests.find((r) => r.method === 'thread/start');
  assert.ok(startReq1);
  assert.deepEqual(startReq1.params.config, { mcp_servers: { cua_driver: cuaServerSpec } });
  assert.ok(startReq1.params.developerInstructions.includes(CUA_DEVELOPER_INSTRUCTIONS));
  assert.ok(Array.isArray(startReq1.params.dynamicTools) && startReq1.params.dynamicTools.length >= 1);

  // Elicitation replied cleanly with schema-valid { action: 'decline', content: null }
  const elicitationReply = seenClientReplies.find((r) => r.id === 777);
  assert.ok(elicitationReply, 'expected reply to mcpServer/elicitation/request');
  assert.equal(elicitationReply.error, undefined);
  assert.deepEqual(elicitationReply.result, { action: 'decline', content: null });

  // Progress recorded mcpToolCall metadata
  const run1State = JSON.parse(readFileSync(run1File, 'utf8'));
  assert.deepEqual(run1State.progress.last_mcp_tool, {
    id: 'mcp-1', server: 'cua_driver', tool: 'health_report', status: 'completed',
  });

  // Case 2: thread/start WITHOUT cua has NO config.mcp_servers and NO CUA_DEVELOPER_INSTRUCTIONS
  mode = 'plain';
  seenRequests.length = 0;
  const run2File = makeRunFile('2'.repeat(32));
  await runAppServer({
    configPath, env, runFile: run2File, sessionId: 'sess-plain', onIdentity() {},
    prompt: 'Plain task', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'medium',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 15,
    sessionsDir,
  });
  const startReq2 = seenRequests.find((r) => r.method === 'thread/start');
  assert.equal(startReq2.params.config, undefined);
  assert.ok(!startReq2.params.developerInstructions.includes(CUA_DEVELOPER_INSTRUCTIONS));

  // Case 3: thread/resume merges BOTH cua_driver AND gempt_board together
  seenRequests.length = 0;
  const run3File = makeRunFile('3'.repeat(32));
  await runAppServer({
    configPath, env, runFile: run3File, sessionId: 'sess-merge-resume', onIdentity() {},
    prompt: 'Resume with both', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'medium',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 15,
    sessionsDir, threadId: res1.threadId, swarmId: 'sw-1', swarmAgent: 'worker-a',
    useBoardMcp: true, cua: true, extraMcpServers: { cua_driver: cuaServerSpec },
  });
  const resumeReq = seenRequests.find((r) => r.method === 'thread/resume');
  assert.ok(resumeReq);
  assert.deepEqual(resumeReq.params.config.mcp_servers.cua_driver, cuaServerSpec);
  assert.ok(resumeReq.params.config.mcp_servers.gempt_board?.command, 'gempt_board must be merged alongside cua_driver');

  // Case 4: thread/fork merges BOTH cua_driver AND gempt_board together
  seenRequests.length = 0;
  const run4File = makeRunFile('4'.repeat(32));
  await runAppServer({
    configPath, env, runFile: run4File, sessionId: 'sess-merge-fork', onIdentity() {},
    prompt: 'Fallback prompt', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'medium',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 15,
    sessionsDir, nativeFork: { id: res1.threadId, prompt: 'Forked with both' },
    swarmId: 'sw-1', swarmAgent: 'worker-b',
    useBoardMcp: true, cua: true, extraMcpServers: { cua_driver: cuaServerSpec },
  });
  const forkReq = seenRequests.find((r) => r.method === 'thread/fork');
  assert.ok(forkReq);
  assert.deepEqual(forkReq.params.config.mcp_servers.cua_driver, cuaServerSpec);
  assert.ok(forkReq.params.config.mcp_servers.gempt_board?.command, 'gempt_board must be merged alongside cua_driver on fork');
});

test('cli-doctor cua check skips when disabled and validates stdio/http when enabled without leaking secrets', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-doctor-');
  const home = join(root, 'home');
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const agyDir = join(root, 'agy');
  const binDir = join(root, 'bin');
  const cuaBin = makeFakeExecutable(join(home, '.local', 'bin'), 'cua-driver');
  for (const d of [home, sessionsDir, magpieDir, agyDir, binDir]) mkdirSync(d, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `/usr/bin:/bin`,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: magpieDir,
    GEMPT_AGY_PLUGIN_DIR: agyDir,
    GEMPT_BIN_DIR: binDir,
  };
  const commonDoctorOpts = {
    configPath, sessionsDir, magpieConfigDir: magpieDir, antigravityPluginDir: agyDir, agyBinDir: binDir,
    cwd: root, env, platform: 'linux', nodeVersion: '22.13.0',
    listProcesses: () => [],
    probeGatewayFn: async () => ({ reachable: true, url: 'http://127.0.0.1:3425', models: ['codex/gpt-6.2-sol'], codex_models: ['codex/gpt-6.2-sol'], codex_ready: true }),
    probeConsoleFn: async () => ({ reachable: true, status: 200 }),
    probeVersionFn: async (bin) => (bin === cuaBin ? { ok: true, version: '0.73.7' } : { ok: true, version: '1.0.0' }),
  };

  // 1) Disabled -> skip
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: 'http://127.0.0.1:3425' } }));
  const reportSkip = await runDoctor(commonDoctorOpts);
  const checkSkip = reportSkip.checks.find((c) => c.id === 'cua');
  assert.equal(checkSkip?.status, 'skip');

  // 2) Enabled stdio -> pass with version
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    cua: { enabled: true, transport: 'stdio' },
  }));
  const reportStdioPass = await runDoctor(commonDoctorOpts);
  const checkStdioPass = reportStdioPass.checks.find((c) => c.id === 'cua');
  assert.equal(checkStdioPass?.status, 'pass');
  assert.match(checkStdioPass.summary, /0\.73\.7/);

  // 3) Enabled stdio with missing command -> warn + hint
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    cua: { enabled: true, transport: 'stdio', command: join(root, 'missing-cua-driver') },
  }));
  const reportStdioWarn = await runDoctor(commonDoctorOpts);
  const checkStdioWarn = reportStdioWarn.checks.find((c) => c.id === 'cua');
  assert.equal(checkStdioWarn?.status, 'warn');
  assert.ok(checkStdioWarn.hint);

  // 4) Enabled http with headers -> pass, secret NOT leaked
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    cua: {
      enabled: true,
      transport: 'http',
      url: 'https://remote-cua.internal/mcp',
      headers: { Authorization: 'Bearer DOCTOR_MUST_NOT_LEAK' },
    },
  }));
  const reportHttpPass = await runDoctor(commonDoctorOpts);
  const checkHttpPass = reportHttpPass.checks.find((c) => c.id === 'cua');
  assert.equal(checkHttpPass?.status, 'pass');
  assert.ok(!JSON.stringify(checkHttpPass).includes('DOCTOR_MUST_NOT_LEAK'));

  // 5) Enabled http with missing/invalid URL -> warn
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    cua: { enabled: true, transport: 'http', url: '' },
  }));
  const reportHttpWarn = await runDoctor(commonDoctorOpts);
  const checkHttpWarn = reportHttpWarn.checks.find((c) => c.id === 'cua');
  assert.equal(checkHttpWarn?.status, 'warn');
  assert.ok(checkHttpWarn.hint);

  // 6) Explicit invalid transport -> warn with invalid_transport (never falls back to stdio)
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:3425' },
    cua: { enabled: true, transport: 'streamable-http', args: ['mcp', '--token=DOCTOR_ARG_SECRET'] },
  }));
  const reportBadTransport = await runDoctor(commonDoctorOpts);
  const checkBadTransport = reportBadTransport.checks.find((c) => c.id === 'cua');
  assert.equal(checkBadTransport?.status, 'warn');
  assert.equal(checkBadTransport.data.reason, 'invalid_transport');
  assert.ok(!JSON.stringify(checkBadTransport).includes('DOCTOR_ARG_SECRET'));
});

test('Fix 2 & Fix 5: explicit invalid transport is rejected deterministically and redaction strips URL secrets and raw args', (t) => {
  const root = makeTmpDir(t, 'gempt-cua-fix25-');
  const fakeHome = join(root, 'home');
  const cuaBin = makeFakeExecutable(join(fakeHome, '.local', 'bin'), 'cua-driver');

  // Fix 2: explicit unknown transport is preserved in normalizeCuaConfig and rejected before binary discovery
  const badCfg = normalizeCuaConfig({ enabled: true, transport: 'streamable-http', command: cuaBin });
  assert.equal(badCfg.transport, 'streamable-http');
  const badRes = resolveCuaMcpServer({ cua: badCfg }, { HOME: fakeHome, PATH: '' }, { platform: 'linux', home: fakeHome });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, 'invalid_transport');
  assert.match(badRes.error, /streamable-http/);

  // Absent/empty transport still defaults cleanly to stdio
  assert.equal(normalizeCuaConfig({ enabled: true }).transport, 'stdio');
  assert.equal(normalizeCuaConfig({ enabled: true, transport: '' }).transport, 'stdio');

  // Fix 5: redactCuaConfig strips query/hash, omits invalid/credentialed URLs, and hides raw args values
  const redactedQuery = redactCuaConfig({
    enabled: true,
    transport: 'http',
    url: 'https://cua.example.test:8443/mcp?api_key=QUERY_SECRET#frag_secret',
    args: ['mcp', '--secret=ARG_SECRET_VALUE'],
  });
  assert.equal(redactedQuery.url, 'https://cua.example.test:8443/mcp');
  assert.equal(redactedQuery.url_invalid, undefined);
  assert.equal(redactedQuery.args_count, 2);
  assert.equal(Object.hasOwn(redactedQuery, 'args'), false);
  assert.ok(!JSON.stringify(redactedQuery).includes('QUERY_SECRET'));
  assert.ok(!JSON.stringify(redactedQuery).includes('frag_secret'));
  assert.ok(!JSON.stringify(redactedQuery).includes('ARG_SECRET_VALUE'));

  const redactedCredUrl = redactCuaConfig({
    enabled: true,
    transport: 'http',
    url: 'https://alice:TOP_SECRET_PASS@cua.example.test/mcp',
  });
  assert.equal(redactedCredUrl.url, '');
  assert.equal(redactedCredUrl.url_invalid, true);
  assert.ok(!JSON.stringify(redactedCredUrl).includes('TOP_SECRET_PASS'));

  const httpResolved = resolveCuaMcpServer({
    cua: {
      enabled: true,
      transport: 'http',
      url: 'https://cua.example.test:8443/mcp?token=HTTP_QUERY_SECRET#hash',
    },
  }, { HOME: fakeHome });
  assert.equal(httpResolved.ok, true);
  assert.equal(httpResolved.summary.url, 'https://cua.example.test:8443/mcp');
  assert.ok(!JSON.stringify(httpResolved.summary).includes('HTTP_QUERY_SECRET'));

  const stdioResolved = resolveCuaMcpServer({
    cua: { enabled: true, transport: 'stdio', command: cuaBin, args: ['mcp', '--token=STDIO_ARG_SECRET'] },
  }, { HOME: fakeHome, PATH: '' }, { platform: 'linux', home: fakeHome });
  assert.equal(stdioResolved.ok, true);
  assert.equal(stdioResolved.summary.args_count, 2);
  assert.equal(Object.hasOwn(stdioResolved.summary, 'args'), false);
  assert.ok(!JSON.stringify(stdioResolved.summary).includes('STDIO_ARG_SECRET'));
});

test('Fix 3 & Fix 4: failed mcpToolCall triggers bounded stall interrupt, success resets counter, and finishTurn persists reconciled mcp status', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-fix34-');
  const configPath = join(root, 'settings', 'config.json');
  const sessionsDir = join(root, 'sessions');
  const gatewayUrl = 'http://127.0.0.1:3425';
  mkdirSync(join(root, 'settings'), { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: gatewayUrl } }));

  let scenario = 'stall_fail';
  let interrupts = 0;
  const threads = threadFixture();
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    serveAppServerSocket(req, socket, (msg, send) => {
      if (!msg.method) return;
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'initialized') return;
      if (msg.method === 'thread/start') return send({ id: msg.id, result: threads(msg.method, msg.params) });
      if (msg.method === 'turn/interrupt') {
        interrupts++;
        send({ id: msg.id, result: {} });
        send({ method: 'turn/completed', params: { threadId: msg.params.threadId, turnId: msg.params.turnId, turn: { id: msg.params.turnId, status: 'interrupted', items: [] } } });
        return;
      }
      if (msg.method === 'turn/start') {
        const threadId = msg.params.threadId;
        const turnId = `turn-${scenario}`;
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ method: 'turn/started', params: { threadId, turnId } });
        if (scenario === 'stall_fail') {
          for (let i = 1; i <= 3; i++) {
            send({ method: 'item/started', params: { threadId, turnId, item: { id: `f-${i}`, type: 'mcpToolCall', server: 'cua_driver', tool: 'click', arguments: {}, status: 'inProgress' } } });
            send({ method: 'item/completed', params: { threadId, turnId, item: { id: `f-${i}`, type: 'mcpToolCall', server: 'cua_driver', tool: 'click', arguments: {}, status: 'failed', error: { message: 'boom' } } } });
          }
        } else if (scenario === 'reset_on_success') {
          for (let i = 1; i <= 2; i++) {
            send({ method: 'item/completed', params: { threadId, turnId, item: { id: `r-${i}`, type: 'mcpToolCall', server: 'cua_driver', tool: 'click', arguments: {}, status: 'failed', error: { message: 'transient' } } } });
          }
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'r-ok', type: 'mcpToolCall', server: 'cua_driver', tool: 'health_report', arguments: {}, status: 'completed', result: { content: [] }, error: null } } });
          send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed', items: [{ id: 'm-ok', type: 'agentMessage', text: 'recovered' }] } } });
        } else if (scenario === 'reconcile_finish') {
          // Only item/started was observed live; terminal completed mcpToolCall arrives ONLY inside turn/completed.turn.items
          send({ method: 'item/started', params: { threadId, turnId, item: { id: 'rec-1', type: 'mcpToolCall', server: 'cua_driver', tool: 'health_report', arguments: {}, status: 'inProgress' } } });
          send({
            method: 'turn/completed',
            params: {
              threadId,
              turnId,
              turn: {
                id: turnId,
                status: 'completed',
                items: [
                  { id: 'rec-1', type: 'mcpToolCall', server: 'cua_driver', tool: 'health_report', arguments: {}, status: 'completed', result: { content: [] }, error: null },
                  { id: 'm-rec', type: 'agentMessage', text: 'reconciled ok' },
                ],
              },
            },
          });
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const statePath = join(root, 'app-server.json');
  writeFileSync(statePath, JSON.stringify({
    status: 'running', ws_url: `ws://127.0.0.1:${port}`, auth_header: 'Authorization', auth_token: 'tok', gateway_url: gatewayUrl,
  }));
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: statePath };
  const makeRunFile = (id) => {
    const dir = join(sessionsDir, 'runs', id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify({ run_id: id, session_id: `sess-${id.slice(0, 6)}`, state: 'running', access: 'change', cwd: root }));
    return file;
  };

  // Fix 3a: 3 consecutive failed mcpToolCall items trigger RUN_STALLED auto-interrupt
  scenario = 'stall_fail';
  const failRunFile = makeRunFile('5'.repeat(32));
  await assert.rejects(
    () => runAppServer({
      configPath, env, runFile: failRunFile, sessionId: 'sess-stall', onIdentity() {},
      prompt: 'click', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'low',
      sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 10,
      limits: { stall_consecutive_fails: 2, auto_interrupt_consecutive_fails: 3 },
      sessionsDir, cua: true, extraMcpServers: { cua_driver: { command: '/bin/true', args: ['mcp'] } },
    }),
    (err) => err?.code === 'RUN_STALLED',
  );
  assert.equal(interrupts, 1);
  const stalledState = JSON.parse(readFileSync(failRunFile, 'utf8'));
  assert.equal(stalledState.progress.consecutive_failed_commands, 3);
  assert.match(stalledState.progress.stall_warning, /3 consecutive failed/);

  // Fix 3b: successful mcpToolCall resets consecutive_failed_commands to 0
  scenario = 'reset_on_success';
  const resetRunFile = makeRunFile('6'.repeat(32));
  const resetRes = await runAppServer({
    configPath, env, runFile: resetRunFile, sessionId: 'sess-reset', onIdentity() {},
    prompt: 'recover', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'low',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 10,
    limits: { stall_consecutive_fails: 2, auto_interrupt_consecutive_fails: 3 },
    sessionsDir, cua: true, extraMcpServers: { cua_driver: { command: '/bin/true', args: ['mcp'] } },
  });
  assert.equal(resetRes.text, 'recovered');
  const resetState = JSON.parse(readFileSync(resetRunFile, 'utf8'));
  assert.equal(resetState.progress.consecutive_failed_commands, 0);
  assert.equal(resetState.progress.stall_warning, null);

  // Fix 4: finishTurn persists reconciled terminal mcpToolCall status from turn.items
  scenario = 'reconcile_finish';
  const recRunFile = makeRunFile('7'.repeat(32));
  const recRes = await runAppServer({
    configPath, env, runFile: recRunFile, sessionId: 'sess-rec', onIdentity() {},
    prompt: 'health', cwd: root, model: 'codex/gpt-6.2-sol', effort: 'low',
    sandbox: 'workspace-write', approvalPolicy: 'never', gatewayUrl, timeoutSec: 10,
    sessionsDir, cua: true, extraMcpServers: { cua_driver: { command: '/bin/true', args: ['mcp'] } },
  });
  assert.equal(recRes.text, 'reconciled ok');
  const recState = JSON.parse(readFileSync(recRunFile, 'utf8'));
  assert.deepEqual(recState.progress.last_mcp_tool, {
    id: 'rec-1', server: 'cua_driver', tool: 'health_report', status: 'completed',
  });
});

test('Fix 1 & Fix 6: no post-start resume replay, pre-turn missing thread still falls back, no cross-CUA resume/fork, and strict approval_policy blocks cua', async (t) => {
  const root = makeTmpDir(t, 'gempt-cua-fix16-');
  const workspace = join(root, 'repo');
  const settingsDir = join(root, 'settings');
  const sessionsDir = join(root, 'sessions');
  const fakeBin = join(root, 'bin');
  const configPath = join(settingsDir, 'config.json');
  const gatewayUrl = 'http://127.0.0.1:3425';
  for (const d of [workspace, settingsDir, sessionsDir, fakeBin]) mkdirSync(d, { recursive: true });

  const cuaBin = makeFakeExecutable(fakeBin, 'cua-driver');
  const codexFixtureSrc = fileURLToPath(new URL('./codex-cli-fixture.mjs', import.meta.url));
  const fakeCodex = join(fakeBin, 'codex.mjs');
  copyFileSync(codexFixtureSrc, fakeCodex);
  chmodSync(fakeCodex, 0o755);

  const seenMethods = [];
  let behavior = 'ok';
  const threads = threadFixture();
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    serveAppServerSocket(req, socket, (msg, send) => {
      if (!msg.method) return;
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'initialized') return;
      seenMethods.push({ method: msg.method, params: msg.params });
      if (msg.method === 'thread/resume' && behavior === 'resume_missing') {
        return send({ id: msg.id, error: { code: -32000, message: 'thread not found' } });
      }
      if (['thread/start', 'thread/resume', 'thread/fork'].includes(msg.method)) {
        return send({ id: msg.id, result: threads(msg.method, msg.params) });
      }
      if (msg.method === 'turn/start') {
        const threadId = msg.params.threadId;
        const turnId = `turn-${seenMethods.length}`;
        send({ id: msg.id, result: { turn: { id: turnId } } });
        send({ method: 'turn/started', params: { threadId, turnId } });
        if (behavior === 'post_start_session_not_found') {
          send({
            method: 'turn/completed',
            params: { threadId, turnId, turn: { id: turnId, status: 'failed', error: { message: 'Session not found' }, items: [] } },
          });
        } else {
          send({
            method: 'turn/completed',
            params: { threadId, turnId, turn: { id: turnId, status: 'completed', items: [{ id: `m-${seenMethods.length}`, type: 'agentMessage', text: 'ok' }] } },
          });
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const statePath = join(root, 'app-server.json');
  writeFileSync(statePath, JSON.stringify({
    status: 'running', ws_url: `ws://127.0.0.1:${port}`, auth_header: 'Authorization', auth_token: 'tok', gateway_url: gatewayUrl,
  }));

  const emptyMagpieDir = join(root, 'empty-magpie');
  mkdirSync(emptyMagpieDir, { recursive: true });
  const env = {
    ...process.env,
    GEMPT_CONFIG: configPath,
    GEMPT_SESSIONS_DIR: sessionsDir,
    MAGPIE_CONFIG_DIR: emptyMagpieDir,
    GEMPT_APP_SERVER_STATE: statePath,
    GEMPT_DISABLE_EXEC_POOL: '1',
    DISPLAY: ':0',
  };
  const writeCfg = (approvalPolicy = 'auto') => writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: gatewayUrl },
    codex: { cli_path: fakeCodex, default_sandbox: 'workspace-write' },
    execution: { default_cli: 'codex', cli_paths: { codex: fakeCodex } },
    routing_policy: { work_split: 'copilot', default_tier: 'sonnet', approval_policy: approvalPolicy },
    tiers: { sonnet: { consult_model: 'codex/gpt-6.2-sol', exec_model: 'codex/gpt-6.2-sol', reasoning_effort: 'low' } },
    cua: { enabled: true, transport: 'stdio', command: cuaBin },
  }));

  const makeExecRun = (id) => {
    const dir = join(sessionsDir, 'runs', id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'state.json');
    writeFileSync(file, JSON.stringify({ run_id: id, state: 'running', access: 'change', cwd: workspace }));
    return file;
  };
  const markRunTerminal = (file, state = 'finished') => {
    const cur = JSON.parse(readFileSync(file, 'utf8'));
    saveRun(file, { ...cur, state, finished_at: new Date().toISOString() }, { sessionsDir });
  };

  // Fix 6b: strict approval_policy blocks cua=true at dispatchRun AND exec.execute; gate_destructive allows it
  writeCfg('strict');
  await assert.rejects(
    () => dispatchRun({ goal: 'Click', cwd: workspace, access: 'change', cua: true, background: true }, { env, configPath, sessionsDir }),
    /approval_policy='strict'/i,
  );
  const strictTools = createExecutionTools({ configPath, sessionsDir, execRunFile: makeExecRun('8'.repeat(32)), newExecSession: 'sess-strict', options: { exec: true }, env });
  await assert.rejects(
    () => strictTools.exec.execute({ goal: 'Click', cwd: workspace, access: 'change', cua: true, run_id: '8'.repeat(32) }),
    /approval_policy='strict'/i,
  );

  // gate_destructive allows cua=true and seeds a CUA session
  writeCfg('gate_destructive');
  seenMethods.length = 0;
  behavior = 'ok';
  const seedRunFile = makeExecRun('9'.repeat(32));
  const seedTools = createExecutionTools({ configPath, sessionsDir, execRunFile: seedRunFile, newExecSession: 'sess-cua-seed', options: { exec: true }, env });
  const seedRes = await seedTools.exec.execute({ goal: 'Seed CUA turn', cwd: workspace, access: 'change', cua: true, run_id: '9'.repeat(32) });
  markRunTerminal(seedRunFile, 'finished');
  assert.equal(seedRes.session_id, 'sess-cua-seed');
  assert.equal(JSON.parse(readFileSync(join(sessionsDir, 'sess-cua-seed.json'), 'utf8')).cua, true);

  // Fix 1a: Resumed CUA turn that fails AFTER turn/started with "Session not found" must NOT replay on a fresh thread
  seenMethods.length = 0;
  behavior = 'post_start_session_not_found';
  const noReplayRunFile = makeExecRun('a'.repeat(32));
  const noReplayTools = createExecutionTools({ configPath, sessionsDir, execRunFile: noReplayRunFile, newExecSession: 'sess-unused', options: { exec: true }, env });
  await assert.rejects(
    () => noReplayTools.exec.execute({ goal: 'Click once', cwd: workspace, access: 'change', cua: true, session_id: 'sess-cua-seed', run_id: 'a'.repeat(32) }),
    /Session not found/i,
  );
  markRunTerminal(noReplayRunFile, 'failed');
  assert.deepEqual(seenMethods.map((m) => m.method), ['thread/resume', 'turn/start'], 'must NOT fall back to thread/start after turn/start ran');

  // Fix 1b: Pre-turn thread/resume "thread not found" DOES still fall back to fresh thread/start
  seenMethods.length = 0;
  behavior = 'resume_missing';
  const fallbackRunFile = makeExecRun('b'.repeat(32));
  const fallbackTools = createExecutionTools({ configPath, sessionsDir, execRunFile: fallbackRunFile, newExecSession: 'sess-unused', options: { exec: true }, env });
  const fbRes = await fallbackTools.exec.execute({ goal: 'Recover missing thread', cwd: workspace, access: 'change', cua: true, session_id: 'sess-cua-seed', run_id: 'b'.repeat(32) });
  markRunTerminal(fallbackRunFile, 'finished');
  assert.match(fbRes.text, /ok/);
  assert.deepEqual(seenMethods.map((m) => m.method), ['thread/resume', 'thread/start', 'turn/start']);

  // Fix 6a (explicit resume): Non-CUA follow-up on the CUA session_id must NOT resume the CUA thread -> forces fresh thread/start with NO cua_driver
  seenMethods.length = 0;
  behavior = 'ok';
  const crossRunFile = makeExecRun('c'.repeat(32));
  const crossTools = createExecutionTools({ configPath, sessionsDir, execRunFile: crossRunFile, newExecSession: 'sess-unused', options: { exec: true }, env });
  await crossTools.exec.execute({ goal: 'Plain coding follow-up', cwd: workspace, access: 'change', cua: false, session_id: 'sess-cua-seed', run_id: 'c'.repeat(32) });
  markRunTerminal(crossRunFile, 'finished');
  assert.deepEqual(seenMethods.map((m) => m.method), ['thread/start', 'turn/start']);
  assert.equal(seenMethods[0].params.config, undefined, 'fresh non-CUA thread must NOT attach cua_driver');
  assert.equal(JSON.parse(readFileSync(join(sessionsDir, 'sess-cua-seed.json'), 'utf8')).cua, undefined);

  // Fix 6a (native fork): Forking from a CUA source into a non-CUA run must NOT call thread/fork -> forces fresh thread/start
  seenMethods.length = 0;
  behavior = 'ok';
  const forkCrossRunFile = makeExecRun('d'.repeat(32));
  const forkCrossTools = createExecutionTools({
    configPath, sessionsDir, execRunFile: forkCrossRunFile, newExecSession: 'sess-fork-cross', options: { exec: true }, env,
    swarmFork: {
      autoWarmFork: true,
      source: { cli: 'codex', model: 'codex/gpt-6.2-sol', id: seedRes.codex_thread_id, native_session_id: seedRes.codex_thread_id, cua: true, runtime_capabilities: { fork: true } },
    },
  });
  await forkCrossTools.exec.execute({ goal: 'Non-CUA forked task', cwd: workspace, access: 'change', cua: false, run_id: 'd'.repeat(32) });
  markRunTerminal(forkCrossRunFile, 'finished');
  assert.deepEqual(seenMethods.map((m) => m.method), ['thread/start', 'turn/start']);
  assert.equal(seenMethods[0].params.config, undefined);
});
