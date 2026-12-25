import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyCodexDispatchGuard,
  auditMagpieCodexHygiene,
  buildCodexSoftCapHandoffGoal,
  checkCodexConsultAllowed,
  computeCodexWorkerCeiling,
  evaluateCodexSessionResume,
  getCodexGuardConfig,
  inspectCodexResponseDegradation,
  isCodexBackedModel,
  readMagpieCodexPoolState,
  resolveQuotaWorkSplit,
  shouldDisableCodexNativeFork,
} from '../core/codex-guard.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCooldownGate, runCodexHealthCheck } from '../core/codex-health.mjs';
import { preferredRunnerForModel, resolveRunnerId } from '../core/runners/registry.mjs';
import { callResponses } from '../magpie_plugin/lib/tools/gateway.mjs';
import { CODEX_CLIENT_NAME, connectAppServer, resolveCodexClientInfo } from '../magpie_plugin/lib/app-server-client.mjs';
import { createAppServerManager } from '../magpie_plugin/lib/app-server-manager.mjs';
import { createExecutionTools } from '../magpie_plugin/lib/tools.mjs';
import { serveAppServerSocket, threadFixture } from './app-server-fixture.mjs';

function makeMagpieFixture(t, { logins, providers, quotas = {}, affinity = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-codex-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const magpieDir = join(dir, 'magpie');
  const gemptDir = join(dir, 'gempt');
  mkdirSync(magpieDir, { recursive: true });
  mkdirSync(gemptDir, { recursive: true });
  writeFileSync(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:3425' }));
  writeFileSync(join(magpieDir, 'logins.json'), JSON.stringify(logins, null, 2));
  writeFileSync(join(magpieDir, 'providers.json'), JSON.stringify(providers, null, 2));
  writeFileSync(join(magpieDir, 'quotas.json'), JSON.stringify(quotas, null, 2));
  writeFileSync(join(magpieDir, 'affinity.json'), JSON.stringify(affinity, null, 2));
  const cfgPath = join(gemptDir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: {
      default_tier: 'sonnet',
      concurrency: 'parallel',
      pairings: { neon: 'codex/gpt-6.3-astra' },
      codex_guard: { enabled: true, max_concurrency_per_account: 2, soft_cap_5h: 78, soft_cap_7d: 85, cap_buffer_pct: 2 },
    },
  }));
  return { dir, magpieDir, gemptDir, cfgPath };
}

function fakeJwt(accountId) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('readMagpieCodexPoolState separates active/healthy vs benched and soft-capped accounts', (t) => {
  const nowMs = Date.parse('2026-12-21T00:00:00Z');
  const { magpieDir } = makeMagpieFixture(t, {
    logins: [
      { id: 'a1', agent: 'codex', user: 'healthy@example.com', plan: 'plus', on: true },
      { id: 'a2', agent: 'codex', user: 'capped@example.com', plan: 'plus', on: true },
      { id: 'a3', agent: 'codex', user: 'benched@example.com', plan: 'plus', offUntil: '2026-12-23T00:00:00Z' },
    ],
    providers: {
      providers: [{
        id: 'codex',
        accountCaps: { 'healthy@example.com': 80, 'capped@example.com': 80, 'benched@example.com': 80 },
        accountConcurrency: { 'healthy@example.com': 2, 'capped@example.com': 2 },
      }],
    },
    quotas: {
      'codex/healthy@example.com': { quota: { windows: [{ name: '5 hours', used: 20 }, { name: '7 days', used: 10 }] } },
      'codex/capped@example.com': { quota: { windows: [{ name: '5 hours', used: 78 }, { name: '7 days', used: 15 }] } },
    },
    affinity: {
      'codex/gpt-6.3-astra|thread-1': { who: 'codex@healthy@example.com', model: 'gpt-6.3-astra', at: '2026-12-20T23:55:00Z' },
      'codex/gpt-6.3-astra|thread-2': { who: 'codex@capped@example.com', model: 'gpt-6.3-astra', at: '2026-12-20T23:55:00Z' },
      'codex/gpt-6.3-astra|thread-3': { who: 'codex@benched@example.com', model: 'gpt-6.3-astra', at: '2026-12-20T23:55:00Z' },
    },
  });

  const cfg = { routing_policy: { pairings: { neon: 'codex/gpt-6.3-astra' } } };
  const state = readMagpieCodexPoolState({ magpieConfigDir: magpieDir, cfg, nowMs });
  assert.equal(state.available, true);
  assert.equal(state.totalAccounts, 3);
  assert.equal(state.activeAccounts.length, 2);
  assert.equal(state.healthyAccounts.length, 1);
  assert.equal(state.healthyAccounts[0].email, 'healthy@example.com');

  const ceiling = computeCodexWorkerCeiling({ cfg, baseMaxWorkers: 6, magpieConfigDir: magpieDir, nowMs });
  assert.equal(ceiling.applied, true);
  assert.equal(ceiling.maxActiveWorkers, 2);

  const nonCodex = computeCodexWorkerCeiling({ cfg, baseMaxWorkers: 6, magpieConfigDir: magpieDir, model: 'westlake-a/deepseek-flash', nowMs });
  assert.equal(nonCodex.applied, false);
  assert.equal(nonCodex.maxActiveWorkers, 6);

  const r1 = evaluateCodexSessionResume({ threadId: 'thread-1', cfg, magpieConfigDir: magpieDir, nowMs });
  assert.equal(r1.allowResume, true);
  assert.equal(r1.account, 'healthy@example.com');

  const r2 = evaluateCodexSessionResume({ threadId: 'thread-2', cfg, magpieConfigDir: magpieDir, nowMs });
  assert.equal(r2.allowResume, false);
  assert.equal(r2.reason, 'codex_account_soft_cap');

  const r3 = evaluateCodexSessionResume({ threadId: 'thread-3', cfg, magpieConfigDir: magpieDir, nowMs });
  assert.equal(r3.allowResume, false);
  assert.equal(r3.reason, 'codex_account_benched');

  const handoff = buildCodexSoftCapHandoffGoal('Fix tests', { session_id: 'exec-old', last_message: 'Checked A', touched_files: ['a.mjs'] }, r2);
  assert.match(handoff, /Codex Guard Handoff/);
  assert.match(handoff, /capped@example\.com/);
  assert.match(handoff, /Fix tests/);
});

test('runCodexHealthCheck enforces 24h cooldown and never writes tokens to state file', async (t) => {
  const t0 = Date.parse('2026-12-21T00:00:00Z');
  const secretToken = fakeJwt('acct-uuid-1');
  const { magpieDir, cfgPath } = makeMagpieFixture(t, {
    logins: [
      { id: 'a1', agent: 'codex', user: 'good@example.com', plan: 'plus', on: true, auth: { tokens: { access_token: secretToken } } },
      { id: 'a2', agent: 'codex', user: 'bad@example.com', plan: 'plus', on: false, auth: { tokens: { access_token: secretToken } } },
    ],
    providers: { providers: [{ id: 'codex' }] },
  });

  let calls = 0;
  const mockTransport = async (_url, req) => {
    calls += 1;
    assert.ok(req.headers.Authorization.startsWith('Bearer '));
    if (calls % 2 === 1) {
      return {
        status: 200,
        headers: {
          'x-codex-primary-used-percent': '5',
          'x-codex-secondary-used-percent': '2',
          'x-codex-safety-buffering-enabled': 'true',
        },
        text: 'data: {"type":"response.created","response":{"model":"gpt-6.3-astra","top_p":1.0}}\ndata: {"type":"response.output_text.delta","delta":"A beep."}\n',
      };
    }
    return { status: 400, headers: { 'x-codex-primary-used-percent': '10', 'x-codex-secondary-used-percent': '30' }, text: JSON.stringify({ error: { message: 'Audio input is not supported by this model.' } }) };
  };

  // Unguarded multi-account full-pool probe must be refused unless --account or --all-accounts is supplied
  const refused = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0, probeTransportImpl: mockTransport });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /anti-fingerprint guard/);
  assert.equal(calls, 0);

  const first = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, allAccounts: true, nowMs: t0, probeTransportImpl: mockTransport });
  assert.equal(first.ok, true);
  assert.equal(calls, 2);
  assert.equal(first.summary.healthy_astra, 1);
  assert.equal(first.summary.degraded_luna, 1);
  assert.match(first.recommended_pool_command, /good@example\.com/);
  assert.match(first.recommended_pool_command, /--careful off/);

  // 1 hour later: must be skipped by 24h cooldown with zero network calls
  const second = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, allAccounts: true, nowMs: t0 + 3600_000, probeTransportImpl: mockTransport });
  assert.equal(calls, 2);
  assert.equal(second.summary.probed, 0);
  assert.equal(second.summary.skipped_cooldown, 2);

  // Explicit --force overrides cooldown
  const third = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, allAccounts: true, nowMs: t0 + 3600_000, force: true, probeTransportImpl: mockTransport });
  assert.equal(calls, 4);
  assert.equal(third.summary.probed, 2);

  // Cooldown gate expires after 24h
  assert.equal(checkCooldownGate({ last_checked_at: new Date(t0).toISOString() }, { cooldownHours: 24, nowMs: t0 + 24 * 3600_000 + 1 }).allowed, true);

  // State file contains zero tokens
  const rawState = readFileSync(first.state_path, 'utf8');
  assert.equal(rawState.includes(secretToken), false);
});

test('resolveQuotaWorkSplit auto-switches to gemini when capped, holds hysteresis, and auto-resumes on recovery or resetsAt', (t) => {
  const t0 = Date.parse('2026-12-21T00:00:00Z');
  const resetIso = '2026-12-21T02:00:00Z';
  const { magpieDir, cfgPath } = makeMagpieFixture(t, {
    logins: [
      { id: 'a1', agent: 'codex', user: 'acct1@example.com', plan: 'plus', on: true },
      { id: 'a2', agent: 'codex', user: 'acct2@example.com', plan: 'plus', offUntil: '2026-12-23T00:00:00Z' },
    ],
    providers: { providers: [{ id: 'codex', accountCaps: { 'acct1@example.com': 80 } }] },
    quotas: {
      'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 79, resetsAt: resetIso }, { name: '7 days', used: 20 }] } },
    },
  });
  const cfg = {
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: {
      work_split: 'balanced',
      pairings: { neon: 'codex/gpt-6.3-astra' },
      codex_guard: { enabled: true, auto_switch_work_split: true, soft_cap_5h: 78, resume_cap_5h: 70 },
    },
  };

  // 1. All active accounts at >= 78%: auto-switches to 'gemini'
  const s1 = resolveQuotaWorkSplit(cfg, { configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0 });
  assert.equal(s1.effective, 'gemini');
  assert.equal(s1.autoSuspended, true);
  assert.equal(s1.configured, 'balanced');
  assert.equal(s1.nextResetAt, resetIso);

  // Explicit non-Codex model is NOT suspended
  const nonCodex = resolveQuotaWorkSplit(cfg, { configPath: cfgPath, magpieConfigDir: magpieDir, model: 'westlake-a/deepseek-flash', nowMs: t0 });
  assert.equal(nonCodex.effective, 'balanced');
  assert.equal(nonCodex.autoSuspended, false);

  // 2. Drops to 74% (between 70% resume and 78% cap): hysteresis keeps it in 'gemini' to prevent flapping
  writeFileSync(join(magpieDir, 'quotas.json'), JSON.stringify({
    'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 74, resetsAt: resetIso }, { name: '7 days', used: 20 }] } },
  }));
  const s2 = resolveQuotaWorkSplit(cfg, { configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0 + 60_000 });
  assert.equal(s2.effective, 'gemini');
  assert.equal(s2.autoSuspended, true);
  assert.equal(s2.reason, 'waiting_resume_hysteresis');

  // 3. Even if quotas.json is stale (still 79%), once resetsAt + 60s passes, auto-resumes back to 'balanced'!
  writeFileSync(join(magpieDir, 'quotas.json'), JSON.stringify({
    'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 79, resetsAt: resetIso }, { name: '7 days', used: 20 }] } },
  }));
  const s3 = resolveQuotaWorkSplit(cfg, { configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: Date.parse(resetIso) + 90_000 });
  assert.equal(s3.effective, 'balanced');
  assert.equal(s3.autoSuspended, false);
  assert.equal(s3.autoResumed, true);

  // 4. Manual work_split='gemini' NEVER auto-resumes even when quota is 0%
  const manualOffCfg = { ...cfg, routing_policy: { ...cfg.routing_policy, work_split: 'gemini' } };
  const s4 = resolveQuotaWorkSplit(manualOffCfg, { configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: Date.parse(resetIso) + 120_000 });
  assert.equal(s4.effective, 'gemini');
  assert.equal(s4.autoSuspended, false);
  assert.equal(s4.reason, 'manual_off');
});

test('work_split_hook lifts Gemini gates on Codex quota exhaustion and auto-resumes balanced when quota returns', (t) => {
  const hookScript = fileURLToPath(new URL('../plugin/work_split_hook.mjs', import.meta.url));
  const { dir, magpieDir, cfgPath } = makeMagpieFixture(t, {
    logins: [{ id: 'a1', agent: 'codex', user: 'acct1@example.com', plan: 'plus', on: true }],
    providers: { providers: [{ id: 'codex', accountCaps: { 'acct1@example.com': 80 } }] },
    quotas: {
      'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 80, resetsAt: '2099-01-01T00:00:00Z' }, { name: '7 days', used: 10 }] } },
    },
  });
  writeFileSync(cfgPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: {
      work_split: 'balanced',
      concurrency: 'auto',
      pairings: { neon: 'codex/gpt-6.3-astra' },
      codex_guard: { enabled: true, auto_switch_work_split: true, soft_cap_5h: 78, resume_cap_5h: 70 },
    },
  }));
  const env = { ...process.env, GEMPT_CONFIG: cfgPath, MAGPIE_CONFIG_DIR: magpieDir, GEMPT_SESSIONS_DIR: join(dir, 'sessions') };
  const runHook = (payload) => {
    const res = spawnSync(process.execPath, [hookScript], { input: JSON.stringify(payload), env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  // Exhausted -> PreInvocation announces Auto-Fallback and PreToolUse allows direct source edits
  const inv1 = runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-auto-1', lastUserInput: 'edit app.js', workspacePaths: [dir] });
  assert.match(JSON.stringify(inv1), /Auto-Fallback → Gemini/);
  const tool1 = runHook({ hookEventName: 'PreToolUse', conversationId: 'conv-auto-1', workspacePaths: [dir], toolCall: { name: 'edit_file', args: { Path: join(dir, 'app.js'), Target: 'a', Replacement: 'b' } } });
  assert.equal(tool1.decision, 'allow');

  // Quota recovers to 0% -> PreInvocation announces Auto-Resumed and PreToolUse enforces balanced write gate again
  writeFileSync(join(magpieDir, 'quotas.json'), JSON.stringify({
    'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 0, resetsAt: '2099-01-01T00:00:00Z' }, { name: '7 days', used: 10 }] } },
  }));
  const inv2 = runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-auto-1', lastUserInput: 'edit app.js again', workspacePaths: [dir] });
  assert.match(JSON.stringify(inv2), /Auto-Resumed → balanced/);
  const tool2 = runHook({ hookEventName: 'PreToolUse', conversationId: 'conv-auto-1', workspacePaths: [dir], toolCall: { name: 'edit_file', args: { Path: join(dir, 'app.js'), Target: 'a', Replacement: 'b' } } });
  assert.equal(tool2.decision, 'deny');
  assert.match(tool2.reason, /Balanced Write Gate/);
});

test('Route A: app-server-client uses official codex_vscode clientInfo and app-server-manager defaults to native passthrough', async (t) => {
  assert.deepEqual(resolveCodexClientInfo({ codex_version: 'codex-cli 0.177.4' }), { name: CODEX_CLIENT_NAME, version: '0.177.4' });
  assert.equal(resolveCodexClientInfo({}).name, 'codex_vscode');
  assert.equal(getCodexGuardConfig({}).nativeAppServerPassthrough, true);
  assert.equal(getCodexGuardConfig({}).consultViaAppServer, true);

  const dir = mkdtempSync(join(tmpdir(), 'gempt-route-a-mgr-'));
  const codexFixture = fileURLToPath(new URL('./codex-cli-fixture.mjs', import.meta.url));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'app-server.json');
  writeFileSync(configPath, JSON.stringify({
    codex: { cli_path: codexFixture },
    magpie: { base_url: 'http://127.0.0.1:3425', api_key: 'magpie-live-key' },
  }));

  const captured = [];
  const manager = createAppServerManager({
    configPath,
    sessionsDir: join(dir, 'sessions'),
    proxyBaseUrl: 'http://127.0.0.1:3498/v1/codex-proxy',
    proxyToken: 'proxy-only-token',
    env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath },
    connect: async () => ({ close() {} }),
    terminateProcess() {},
    spawnProcess(_bin, args, opts) {
      captured.push({ args: [...args], token: opts.env.GEMPT_APP_SERVER_GATEWAY_TOKEN });
      return Object.assign(new EventEmitter(), { pid: process.pid, stderr: new EventEmitter() });
    },
  });
  t.after(async () => {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const status = await manager.ensureRunning();
  assert.equal(status.running, true, status.error);
  assert.equal(captured.length, 1);
  assert.ok(captured[0].args.includes('model_providers.gempt_gateway.base_url="http://127.0.0.1:3425/v1"'));
  assert.equal(captured[0].args.includes('model_providers.gempt_gateway.supports_websockets=false'), false);
  assert.equal(captured[0].token, 'magpie-live-key');
  const persisted = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(persisted.native_passthrough, true);
  assert.equal(persisted.managed_ipc, true);
  assert.equal(persisted.proxy_port, undefined);
});

test('Route A: gpt_ask routes codex/* through codex app-server with zero bare HTTP calls, keeps non-Codex on HTTP, and fails closed if OAuth pool is active without app-server', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-route-a-consult-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const magpieDir = join(dir, 'magpie');
  const gemptDir = join(dir, 'gempt');
  const sessionsDir = join(dir, 'sessions');
  const repoDir = join(dir, 'workspace');
  mkdirSync(magpieDir, { recursive: true });
  mkdirSync(gemptDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const httpRequests = [];
  const rpcPackets = [];
  const openThread = threadFixture();
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      httpRequests.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/chat/completions') {
        res.end(JSON.stringify({
          id: 'chat-non-codex',
          model: body.model,
          choices: [{ finish_reason: 'stop', message: { content: 'non-codex-http-reply' } }],
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        }));
      } else {
        res.end(JSON.stringify({
          id: 'resp-should-not-happen',
          status: 'completed',
          model: body.model,
          output_text: 'bare-http-leak',
        }));
      }
    });
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    serveAppServerSocket(req, socket, (packet, send) => {
      rpcPackets.push(packet);
      const { id, method, params } = packet;
      if (method === 'initialized') return;
      if (method === 'initialize') {
        send({ id, result: { userAgent: `${params.clientInfo.name}/${params.clientInfo.version}` } });
        return;
      }
      if (method === 'thread/start') {
        send({ id, result: openThread(method, params) });
        return;
      }
      if (method === 'turn/start') {
        const threadId = params.threadId;
        const turnId = 'turn-consult-1';
        send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
        send({ method: 'turn/started', params: { threadId, turnId, turn: { id: turnId, status: 'inProgress' } } });
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: { inputTokens: 15, outputTokens: 7 } } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'native-app-server-consult-answer' } });
        send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } });
        return;
      }
      send({ id, result: {} });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  writeFileSync(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: `127.0.0.1:${port}` }));
  writeFileSync(join(magpieDir, 'logins.json'), JSON.stringify([
    { id: 'a1', agent: 'codex', user: 'live@example.com', plan: 'plus', on: true },
  ]));
  writeFileSync(join(magpieDir, 'providers.json'), JSON.stringify({
    providers: [{ id: 'codex' }],
    groups: [{ id: 'codex-astra-strict', members: ['codex/gpt-6.3-astra'], routing: 'pace-drain', affinity: 'strict' }],
  }));

  const cfgPath = join(gemptDir, 'config.json');
  const writeConsultCfg = (guardExtra = {}) => writeFileSync(cfgPath, JSON.stringify({
    magpie: { base_url: baseUrl },
    routing_policy: { default_tier: 'sonnet', work_split: 'balanced', auto_effort: false, codex_guard: guardExtra },
    tiers: { sonnet: { consult_model: 'codex/gpt-6.3-astra', reasoning_effort: 'high' } },
    utility: { model: 'westlake-a/deepseek-v4.1-flash', api_mode: 'chat', reasoning_effort: 'low' },
  }));
  writeConsultCfg();

  const statePath = join(gemptDir, 'app-server.json');
  writeFileSync(statePath, JSON.stringify({
    status: 'running',
    ws_url: `ws://127.0.0.1:${port}`,
    auth_header: 'Authorization',
    auth_token: 'consult-token',
    gateway_url: baseUrl,
    codex_version: 'codex-cli 0.177.4',
    codex_home: gemptDir,
  }));

  const env = { ...process.env, GEMPT_CONFIG: cfgPath, GEMPT_APP_SERVER_STATE: statePath, MAGPIE_CONFIG_DIR: magpieDir };
  const tools = createExecutionTools({ configPath: cfgPath, sessionsDir, magpieConfigDir: magpieDir, env });

  // 0. Plan A default (block_codex_consult=true): block Codex gpt_ask (single + group/codex-* + multi-model) with zero traffic
  assert.equal(getCodexGuardConfig({}).blockCodexConsult, true);
  assert.equal(getCodexGuardConfig({}).requireCodexCliForPool, true);
  await assert.rejects(
    () => tools.consult.execute({ goal: 'Blocked default codex consult', cwd: repoDir }),
    (err) => err?.code === 'ERR_GEMPT_CODEX_CONSULT_BLOCKED' && /gpt_run\(access="inspect"/.test(err.message),
  );
  await assert.rejects(
    () => tools.consult.execute({ goal: 'Blocked strict group review', cwd: repoDir, mode: 'codereview', models: ['group/codex-astra-strict'] }),
    (err) => err?.code === 'ERR_GEMPT_CODEX_CONSULT_BLOCKED' && /group\/codex-astra-strict/.test(err.message),
  );
  assert.equal(httpRequests.length, 0);
  assert.equal(rpcPackets.length, 0);

  // 0b. Non-Codex model (tier="chore") STILL works under default Plan A
  const choreReplyDefault = await tools.consult.execute({ goal: 'Summarize log under Plan A', tier: 'chore' });
  assert.equal(choreReplyDefault.transport, undefined);
  assert.match(choreReplyDefault.text, /non-codex-http-reply/);
  assert.equal(httpRequests.length, 1);
  assert.equal(httpRequests[0].path, '/v1/chat/completions');

  // 1. Direct connectAppServer sends official clientInfo
  const probeClient = await connectAppServer(JSON.parse(readFileSync(statePath, 'utf8')));
  probeClient.close();
  const initPacket = rpcPackets.find((p) => p.method === 'initialize');
  assert.deepEqual(initPacket.params.clientInfo, { name: 'codex_vscode', version: '0.177.4' });

  // 2. Explicit opt-out (block_codex_consult=false) still routes codex/* through app-server with ZERO bare HTTP calls
  writeConsultCfg({ block_codex_consult: false });
  const codexReply = await tools.consult.execute({ goal: 'Check architecture', cwd: repoDir });
  assert.equal(codexReply.transport, 'app-server');
  assert.match(codexReply.text, /native-app-server-consult-answer/);
  assert.equal(httpRequests.length, 1);
  const startPacket = rpcPackets.find((p) => p.method === 'thread/start');
  assert.equal(startPacket.params.sandbox, 'read-only');
  assert.equal(startPacket.params.ephemeral, true);
  assert.equal(startPacket.params.approvalPolicy, 'never');
  assert.equal(startPacket.params.model, 'codex/gpt-6.3-astra');
  const turnPacket = rpcPackets.find((p) => p.method === 'turn/start');
  assert.equal(turnPacket.params.effort, 'high');

  // 3. Fail-closed when app-server is stopped while Codex OAuth pool is active: ZERO HTTP leaks
  writeFileSync(statePath, JSON.stringify({ status: 'stopped', ws_url: null, gateway_url: baseUrl }));
  await assert.rejects(
    () => tools.consult.execute({ goal: 'Must not leak bare HTTP', cwd: repoDir }),
    /\[GemPT Codex Guard\] Refusing bare HTTP \/v1\/responses call/,
  );
  assert.equal(httpRequests.length, 1);
});

test('Anti-relay hardening: strict Codex group recognition, native fork blocking in multi-account pool, and passive degradation sentinel', async (t) => {
  const nowMs = Date.parse('2026-12-23T06:00:00Z');
  const { magpieDir, cfgPath } = makeMagpieFixture(t, {
    logins: [
      { id: 'a1', agent: 'codex', user: 'acct1@example.com', plan: 'plus', on: true },
      { id: 'a2', agent: 'codex', user: 'acct2@example.com', plan: 'plus', on: true },
    ],
    providers: {
      providers: [{
        id: 'codex',
        routing: 'pace-drain',
        nativeCompaction: true,
        capCareful: false,
        accountCaps: { 'acct1@example.com': 80, 'acct2@example.com': 80 },
        accountConcurrency: { 'acct1@example.com': 2, 'acct2@example.com': 2 },
        accountProxies: { 'acct1@example.com': 'http://127.0.0.1:17901', 'acct2@example.com': 'http://127.0.0.1:17902' },
      }],
      groups: [{
        id: 'codex-astra-strict',
        members: ['codex/gpt-6.3-astra'],
        routing: 'pace-drain',
        affinity: 'strict',
      }],
    },
    quotas: {
      'codex/acct1@example.com': { quota: { windows: [{ name: '5 hours', used: 10 }, { name: '7 days', used: 10 }] } },
      'codex/acct2@example.com': { quota: { windows: [{ name: '5 hours', used: 79 }, { name: '7 days', used: 10 }] } },
    },
    affinity: {
      'group/codex-astra-strict|thread-strict-1': { who: 'codex@acct2@example.com', model: 'gpt-6.3-astra', at: '2026-12-23T05:55:00Z' },
    },
  });
  writeFileSync(join(magpieDir, 'settings.json'), JSON.stringify({ trayUsageEvery: 30 }));
  mkdirSync(join(magpieDir, 'routing'), { recursive: true });
  writeFileSync(join(magpieDir, 'routing', '2026-12-23.jsonl'), [
    JSON.stringify({ provider: 'codex', session: 'sess-relayed-1', time: '2026-12-23T01:45:00+08:00', tries: [{ id: 'codex@acct1@example.com', status: 200 }], affinity: { why: 'first' } }),
    JSON.stringify({ provider: 'codex', session: 'sess-relayed-1', time: '2026-12-23T01:46:00+08:00', tries: [{ id: 'codex@acct2@example.com', status: 200 }], affinity: { why: 'gone' } }),
  ].join('\n') + '\n');

  const cfg = {
    magpie: { base_url: 'http://127.0.0.1:3425' },
    routing_policy: { pairings: { neon: 'group/codex-astra-strict' } },
  };

  assert.equal(isCodexBackedModel('group/codex-astra-strict', { magpieConfigDir: magpieDir, cfg }), true);
  assert.equal(isCodexBackedModel('group/nonexistent', { magpieConfigDir: magpieDir, cfg }), false);

  const ceiling = computeCodexWorkerCeiling({ cfg, baseMaxWorkers: 6, magpieConfigDir: magpieDir, model: 'group/codex-astra-strict', nowMs });
  assert.equal(ceiling.applied, true);
  assert.equal(ceiling.maxActiveWorkers, 2);

  const resumeStrict = evaluateCodexSessionResume({
    threadId: 'thread-strict-1',
    cfg,
    magpieConfigDir: magpieDir,
    model: 'group/codex-astra-strict',
    nowMs,
  });
  assert.equal(resumeStrict.allowResume, false);
  assert.equal(resumeStrict.reason, 'codex_account_soft_cap');
  assert.equal(resumeStrict.account, 'acct2@example.com');

  assert.equal(shouldDisableCodexNativeFork({ cfg, magpieConfigDir: magpieDir, model: 'group/codex-astra-strict', nowMs }), true);
  const forkGuard = applyCodexDispatchGuard({
    args: { goal: 'Continue', model: 'group/codex-astra-strict' },
    candidate: { session_id: 'exec-1' },
    forkOnly: true,
    resume: false,
    sessionId: 'exec-2',
    prior: { session_id: 'exec-1', codex_thread_id: 'thread-ok' },
    target: { model: 'group/codex-astra-strict', cli: 'codex' },
    cfg,
    magpieConfigDir: magpieDir,
    env: process.env,
    nativeSessionIdFn: (p) => p?.codex_thread_id || null,
    runErrorFn: (msg) => new Error(msg),
    nextSessionIdFn: () => 'exec-next',
  });
  assert.equal(forkGuard.rejectCandidate, true);
  assert.equal(forkGuard.disableNativeFork, true);

  const cleanDeg = inspectCodexResponseDegradation({
    requestedModel: 'codex/gpt-6.3-astra',
    servedModel: 'gpt-6.3-astra',
    topP: 1.0,
    headers: { 'x-codex-primary-used-percent': '12', 'x-codex-safety-buffering-enabled': 'true' },
  });
  assert.equal(cleanDeg.degraded, false);

  const topPDeg = inspectCodexResponseDegradation({
    requestedModel: 'group/codex-astra-strict',
    servedModel: 'gpt-6.3-astra',
    topP: 0.98,
    headers: { 'x-codex-primary-used-percent': '12' },
  });
  assert.equal(topPDeg.degraded, true);
  assert.deepEqual(topPDeg.signals, ['top_p_0.98', 'missing_safety_buffering_header']);

  const hygiene = auditMagpieCodexHygiene({ magpieConfigDir: magpieDir, cfg });
  assert.equal(hygiene.available, true);
  assert.equal(hygiene.checks.strict_group_present, true);
  assert.equal(hygiene.checks.relay_count, 1);
  assert.equal(hygiene.checks.tray_usage_every_min, 30);

  let probeCalled = 0;
  const passiveReport = await runCodexHealthCheck({
    configPath: cfgPath,
    magpieConfigDir: magpieDir,
    passive: true,
    nowMs,
    probeTransportImpl: async () => { probeCalled += 1; throw new Error('must not probe'); },
  });
  assert.equal(passiveReport.ok, true);
  assert.equal(passiveReport.mode, 'passive');
  assert.equal(probeCalled, 0);
  assert.equal(passiveReport.summary.recent_relays, 1);

  const mockServer = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-codex-primary-used-percent': '15',
    });
    res.end(JSON.stringify({
      id: 'resp-deg-1',
      status: 'completed',
      model: 'gpt-6.3-astra',
      top_p: 0.98,
      output_text: 'silent downgrade reply',
    }));
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => mockServer.close(resolve)); });
  const resp = await callResponses({
    baseUrl: `http://127.0.0.1:${mockServer.address().port}`,
    apiKey: 'test',
    model: 'codex/gpt-6.3-astra',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.match(resp.warning, /Codex Passive Sentinel/);
  assert.equal(resp.degradation?.degraded, true);
  assert.ok(resp.degradation?.signals.includes('top_p_0.98'));
});

test('Codex group runner affinity: group/codex-* routes to codex CLI (never opencode) and refuses non-Codex CLI while OAuth pool is active', (t) => {
  const { magpieDir } = makeMagpieFixture(t, {
    logins: [{ id: 'a1', agent: 'codex', user: 'acct1@example.com', plan: 'plus', on: true }],
    providers: {
      providers: [{ id: 'codex' }],
      groups: [
        { id: 'codex-astra-strict', members: ['codex/gpt-6.3-astra'], routing: 'pace-drain', affinity: 'strict' },
        { id: 'westlake-ds', members: ['westlake-a/deepseek-flash'], routing: 'order' },
      ],
    },
  });
  const cfg = { magpie: { base_url: 'http://127.0.0.1:3425' }, execution: { default_cli: 'auto' } };
  const binBoth = mkdtempSync(join(tmpdir(), 'gempt-codex-group-both-'));
  const binOnlyOpencode = mkdtempSync(join(tmpdir(), 'gempt-codex-group-oc-'));
  t.after(() => {
    rmSync(binBoth, { recursive: true, force: true });
    rmSync(binOnlyOpencode, { recursive: true, force: true });
  });
  const makeBin = (dir, name) => {
    const p = join(dir, name);
    const body = name === 'codex'
      ? '#!/bin/sh\necho "codex-cli 0.177.4 --listen --ws-auth --ws-token-file"\nexit 0\n'
      : '#!/bin/sh\necho "opencode serve run --format json"\nexit 0\n';
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };
  makeBin(binBoth, 'codex');
  makeBin(binBoth, 'opencode');
  makeBin(binOnlyOpencode, 'opencode');

  // 1. Strict Codex group resolves affinity directly to codex (not opencode)
  assert.equal(preferredRunnerForModel('group/codex-astra-strict', { cfg, magpieConfigDir: magpieDir }), 'codex');
  assert.equal(preferredRunnerForModel('group/westlake-ds', { cfg, magpieConfigDir: magpieDir }), 'opencode');

  const autoRoute = resolveRunnerId({
    requested: 'auto',
    model: 'group/codex-astra-strict',
    cfg,
    env: { PATH: binBoth, MAGPIE_CONFIG_DIR: magpieDir },
    opts: { magpieConfigDir: magpieDir, includeFallbackDirs: false },
  });
  assert.equal(autoRoute.ok, true);
  assert.equal(autoRoute.cli, 'codex');
  assert.equal(autoRoute.reason, 'model_affinity');

  // 2. Explicit cli='opencode' on Codex-backed group is hard-blocked while OAuth pool is active
  const explicitBlocked = resolveRunnerId({
    requested: 'opencode',
    model: 'group/codex-astra-strict',
    cfg,
    env: { PATH: binBoth, MAGPIE_CONFIG_DIR: magpieDir },
    opts: { magpieConfigDir: magpieDir, includeFallbackDirs: false },
  });
  assert.equal(explicitBlocked.ok, false);
  assert.equal(explicitBlocked.codex_cli_required, true);
  assert.match(explicitBlocked.error, /Refusing non-Codex CLI 'opencode'/);

  // 3. Auto fallback to opencode when codex is missing is hard-blocked while OAuth pool is active
  const fallbackBlocked = resolveRunnerId({
    requested: 'auto',
    model: 'group/codex-astra-strict',
    cfg,
    env: { PATH: binOnlyOpencode, MAGPIE_CONFIG_DIR: magpieDir },
    opts: { magpieConfigDir: magpieDir, includeFallbackDirs: false },
  });
  assert.equal(fallbackBlocked.ok, false);
  assert.equal(fallbackBlocked.codex_cli_required, true);
  assert.match(fallbackBlocked.error, /Refusing non-Codex fallback CLI 'opencode'/);

  // 4. Non-Codex group still routes cleanly to opencode
  const nonCodexRoute = resolveRunnerId({
    requested: 'auto',
    model: 'group/westlake-ds',
    cfg,
    env: { PATH: binOnlyOpencode, MAGPIE_CONFIG_DIR: magpieDir },
    opts: { magpieConfigDir: magpieDir, includeFallbackDirs: false },
  });
  assert.equal(nonCodexRoute.ok, true);
  assert.equal(nonCodexRoute.cli, 'opencode');

  // 5. Direct helper checkCodexConsultAllowed blocks both codex/* and group/codex-* while allowing non-Codex
  assert.equal(checkCodexConsultAllowed({ models: ['group/codex-astra-strict'], cfg, magpieConfigDir: magpieDir }).allowed, false);
  assert.equal(checkCodexConsultAllowed({ models: ['group/westlake-ds'], cfg, magpieConfigDir: magpieDir }).allowed, true);
});

test('auditMagpieCodexHygiene ignores failed 401 auth retries when counting relays and reports auth_failed_accounts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-codex-relay-401-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const magpieDir = join(dir, 'magpie');
  mkdirSync(join(magpieDir, 'routing'), { recursive: true });
  writeFileSync(join(magpieDir, 'providers.json'), JSON.stringify({
    providers: [{ id: 'codex', routing: 'pace-drain', nativeCompaction: true, capCareful: false, accountProxies: { 'a@x.test': 'http://127.0.0.1:8001' } }],
    groups: [{ id: 'codex-astra-strict', members: ['codex/gpt-6.3-astra'], affinity: 'strict' }],
  }));
  writeFileSync(join(magpieDir, 'settings.json'), JSON.stringify({ trayUsageEvery: 30 }));
  writeFileSync(join(magpieDir, 'routing', '2026-12-25.jsonl'), [
    // Turn 1: acct-revoked fails locally with 401 auth error, acct-live succeeds with 200 -> NOT a relay!
    JSON.stringify({
      provider: 'codex',
      session: 'sess-no-relay',
      time: '2026-12-25T02:00:00Z',
      affinity: { why: 'first' },
      tries: [
        { id: 'codex@revoked@example.com', status: 401, fail: 'auth' },
        { id: 'codex@live@example.com', status: 200 },
      ],
    }),
    // Turn 2: acct-live continues serving the same session with 200 -> still 1 serving account
    JSON.stringify({
      provider: 'codex',
      session: 'sess-no-relay',
      time: '2026-12-25T02:01:00Z',
      affinity: { why: 'strict' },
      tries: [
        { id: 'codex@live@example.com', status: 200 },
      ],
    }),
    // Account that had 401 earlier but later recovered with 200 -> cleared from auth_failed_accounts
    JSON.stringify({
      provider: 'codex',
      session: '',
      time: '2026-12-25T02:01:30Z',
      tries: [{ id: 'codex@recovered@example.com', status: 401, fail: 'auth' }],
    }),
    JSON.stringify({
      provider: 'codex',
      session: 'sess-recovered',
      time: '2026-12-25T02:01:45Z',
      tries: [{ id: 'codex@recovered@example.com', status: 200 }],
    }),
    // Real relay: two distinct accounts both served 200 on the same session
    JSON.stringify({
      provider: 'codex',
      session: 'sess-real-relay',
      time: '2026-12-25T02:02:00Z',
      affinity: { why: 'first' },
      tries: [{ id: 'codex@acct1@example.com', status: 200 }],
    }),
    JSON.stringify({
      provider: 'codex',
      session: 'sess-real-relay',
      time: '2026-12-25T02:03:00Z',
      affinity: { why: 'failover' },
      tries: [{ id: 'codex@acct2@example.com', status: 200 }],
    }),
  ].join('\n'));

  const hygiene = auditMagpieCodexHygiene({ magpieConfigDir: magpieDir, cfg: {} });
  assert.equal(hygiene.checks.relay_count, 1);
  assert.equal(hygiene.checks.relay_sessions[0].session, 'sess-real-relay');
  assert.deepEqual(hygiene.checks.auth_failed_accounts, ['codex@revoked@example.com']);
  assert.ok(hygiene.warnings.some((w) => /401\/revoked OAuth/i.test(w)));
});
