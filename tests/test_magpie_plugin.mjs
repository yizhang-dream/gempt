import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { resolvePath } from '../core/state.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createGzip, gzipSync, constants as zlibConstants } from 'node:zlib';
import {
  buildMcpSnippet, findMagpieCli, initSubscriptionConfig, listDispatchActivity, normalizeTitle, readActiveRuns,
  readOverview, readState, setDefaultSandbox, setDefaultTier, updateSettings,
} from '../magpie_plugin/lib/backend.mjs';
import { createAppServerManager, resolveCodexInvocation } from '../magpie_plugin/lib/app-server-manager.mjs';
import { createThreadCacheKeys } from '../magpie_plugin/lib/codex-proxy.mjs';
import { buildEscalationSuggestion } from '../magpie_plugin/lib/routing.mjs';
import { startServer } from '../magpie_plugin/lib/server.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';
import { createExecutionTools, createGemptTools } from '../magpie_plugin/lib/tools.mjs';
import { TOOLS } from '../core/mcp-server.mjs';
import { waitForRun } from '../core/runs.mjs';
import { getRunLineage, upsertRunLineage } from '../core/swarm-bus.mjs';

const codexFixture = fileURLToPath(new URL('./codex-cli-fixture.mjs', import.meta.url));
const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('remote turn lookup requires matching thread history or confirmed inactivity', async () => {
  const { readServerTurn } = await import('../magpie_plugin/lib/app-server-client.mjs');
  const lookup = (thread) => readServerTurn({ async request(method, params) {
    assert.equal(method, 'thread/read');
    assert.deepEqual(params, { threadId: 'th', includeTurns: true });
    return { thread };
  } }, 'th', 'tu');
  const terminal = { id: 'tu', status: 'interrupted' };
  assert.deepEqual(await lookup({ id: 'th', turns: [terminal] }), terminal);
  assert.equal(await lookup({ id: 'another', turns: [terminal] }), null);
  assert.equal(await lookup({ id: 'th', turns: [], status: { type: 'active' } }), null);
  assert.equal((await lookup({ id: 'th', turns: [], status: { type: 'idle' } })).status, 'failed');
});

test('thread cache keys expire after inactivity and evict least recently used mappings', () => {
  let time = 0;
  const keys = createThreadCacheKeys({ limit: 2, ttl: 10, now: () => time });
  const add = (threadId) => keys.register({ threadId, parentThreadId: 'root' });
  add('a');
  add('b');
  time = 9;
  assert.equal(keys.lookup('a').rootThreadId, 'root');
  add('c');
  assert.equal(keys.lookup('b'), undefined);
  time = 11;
  assert.equal(keys.lookup('a').cacheKey, 'root');
  time = 21;
  assert.equal(keys.lookup('a'), undefined);
  keys.register({ threadId: 'legacy-fork', parentThreadId: 'unrecorded-parent', model: 'm', swarmId: 's' });
  assert.equal(keys.lookup('legacy-fork', 'other'), undefined);
  assert.equal(keys.lookup('legacy-fork', 'm').cacheKey, 'unrecorded-parent');
});

test('Codex proxy preserves SSE across a quiet gateway with compression advertised', { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-sse-'));
  const events = ['data: first\n\n', 'event: response.completed\ndata: last\n\n'];
  const seen = new Map();
  let svc;
  const gateway = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.set(req.url, { body: Buffer.concat(chunks).toString(), encoding: req.headers['accept-encoding'] });
    const firstByteDelayed = req.url.endsWith('?first-byte');
    if (firstByteDelayed) await sleep(16_000);
    if (res.destroyed) return;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    const gzip = req.headers['accept-encoding']?.includes('gzip') && createGzip({ flush: zlibConstants.Z_SYNC_FLUSH });
    if (gzip) {
      res.setHeader('content-encoding', 'gzip');
      gzip.pipe(res);
    }
    const stream = gzip || res;
    stream.write(events[0]);
    if (!firstByteDelayed) await sleep(16_000);
    stream.end(events[1]);
  });
  t.after(async () => {
    await svc?.close();
    await new Promise((done) => {
      gateway.close(done);
      gateway.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: 'http://127.0.0.1:' + gateway.address().port, api_key: 'upstream-test' } }));
  svc = await startServer({ port: 0, configPath, sessionsDir: join(root, 'sessions'), manageAppServer: false });
  const token = readFileSync(join(root, 'codex-proxy.token'), 'utf8').trim();
  const body = '{"model":"test","stream":true}';
  const results = await Promise.all(['?first-byte', '?between-events'].map(async (suffix) => {
    const started = performance.now();
    const response = await fetch(`http://127.0.0.1:${svc.port}/v1/codex-proxy/responses${suffix}`, {
      method: 'POST', body, signal: AbortSignal.timeout(25_000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'accept-encoding': 'gzip, zstd',
        'session-id': 'test', 'thread-id': 'test' },
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    const firstAt = performance.now();
    assert.equal(first.done, false);
    const chunks = [first.value];
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) chunks.push(chunk.value);
    assert.equal(Buffer.concat(chunks).toString(), events.join(''));
    const idle = suffix === '?first-byte' ? firstAt - started : performance.now() - firstAt;
    assert.ok(idle > 15_000, `expected >15s without SSE data for ${suffix}, saw ${Math.round(idle)}ms`);
    return { suffix, headers: response.headers };
  }));
  for (const { suffix, headers } of results) {
    assert.deepEqual(seen.get('/v1/responses' + suffix), { body, encoding: 'identity' });
    assert.equal(headers.get('content-encoding'), null);
    assert.equal(headers.get('x-accel-buffering'), 'no');
    assert.match(headers.get('cache-control'), /\bno-cache\b/);
  }
});

test('resident Codex proxy authenticates IPC and bearer separately and streams mapped responses', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-proxy-'));
  const seen = [];
  let finishStream;
  let upstreamClosed;
  const gateway = http.createServer(async (req, res) => {
    if (req.url.endsWith('?large')) {
      const hash = createHash('sha256');
      for await (const chunk of req) hash.update(chunk);
      return res.end(hash.digest('hex'));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url.endsWith('?error')) {
      res.writeHead(429, { 'retry-after': '3' });
      return res.end('rate limited');
    }
    // A gateway that negotiates gzip can finish HTTP framing with an incomplete gzip member.
    if (req.url.endsWith('?truncated-gzip') && req.headers['accept-encoding']?.includes('gzip')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      return res.end(gzipSync('data: first\n\ndata: last\n\n').subarray(0, 14));
    }
    if (req.url.endsWith('?cancel')) upstreamClosed = once(res, 'close').then(() => res.writableEnded);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'from-magpie' });
    res.write('data: first\n\n');
    if (req.url.endsWith('?stream')) await new Promise((resolve) => { finishStream = resolve; });
    if (req.url.endsWith('?broken')) {
      finishStream = () => res.destroy();
      return;
    }
    if (req.url.endsWith('?cancel')) return;
    res.end('data: last\n\n');
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, JSON.stringify({ codex: { cli_path: codexFixture },
    routing_policy: { codex_guard: { native_app_server_passthrough: false } },
    magpie: { base_url: 'http://127.0.0.1:' + gateway.address().port, api_key: 'upstream-test' } }));
  let bearer;
  const appChild = Object.assign(new EventEmitter(), { pid: process.pid, stderr: new EventEmitter() });
  const svc = await startServer({ port: 0, configPath, sessionsDir: join(root, 'sessions'), manageAppServer: true,
    appServerOptions: { env: { ...process.env, GEMPT_APP_SERVER_STATE: join(root, 'state.json') },
      connect: async () => ({ close() {} }), terminateProcess() {},
      spawnProcess(_bin, _args, opts) {
        bearer = opts.env.GEMPT_APP_SERVER_GATEWAY_TOKEN;
        return appChild;
      } } });
  t.after(async () => {
    finishStream?.();
    await svc.close();
    await new Promise((resolve) => {
      gateway.close(resolve);
      gateway.closeAllConnections();
    });
    rmSync(root, { recursive: true, force: true });
  });
  assert.ok((await svc.appServer.ensureRunning()).running);
  const base = 'http://127.0.0.1:' + svc.port;
  const ipc = JSON.parse(readFileSync(join(root, `page-server-${svc.port}.ipc`))).token;
  const register = (data, token = ipc) => fetch(base + '/api/internal/cache-key', { method: 'POST',
    headers: { 'x-gempt-ipc-token': token }, body: JSON.stringify(data) });
  const post = (body, headers = {}, suffix = '', token = bearer) => fetch(base + '/v1/codex-proxy/responses' + suffix,
    { method: 'POST', body, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      signal: AbortSignal.timeout(5000) });
  assert.notEqual(bearer, 'upstream-test');
  assert.equal((await register({}, bearer)).status, 401);
  assert.equal((await register({})).status, 400);
  assert.equal((await post('{}', {}, '', ipc)).status, 401);
  assert.equal(seen.length, 0);
  for (const registration of [
    { threadId: 'parent', parentThreadId: 'grandparent' }, { threadId: 'child', parentThreadId: 'parent' },
    ...[['a', 's', 'm'], ['b', 's', 'm'], ['c', 's', 'x'], ['d', 'z', 'm']].map(([threadId, swarmId, model]) => ({ threadId, swarmId, model })),
    { threadId: 'fork-b', parentThreadId: 'b' },
  ]) assert.equal((await register(registration)).status, 200);
  const fields = { instructions: 'stay', tools: [{ name: 'x' }], input: [{ role: 'user', content: 'child' }] };
  const child = JSON.stringify({ prompt_cache_key: 'child', ...fields });
  const live = await post(child, { session_id: 'child' }, '?stream');
  assert.equal(live.headers.get('x-request-id'), 'from-magpie');
  assert.equal(live.headers.get('content-type'), 'text/event-stream');
  const reader = live.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
  finishStream();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: last\n\n');
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(JSON.parse(seen.at(-1).body), { ...fields, prompt_cache_key: 'grandparent' });
  assert.equal(seen.at(-1).headers.session_id, 'grandparent');
  assert.equal(seen.at(-1).headers.authorization, 'Bearer upstream-test');
  assert.equal(seen.at(-1).path, '/v1/responses?stream');
  const shared = [];
  for (const id of ['a', 'b', 'fork-b', 'c', 'd']) {
    const headers = id === 'b' ? {} : { 'session-id': id, 'thread-id': id };
    await (await post(JSON.stringify({ prompt_cache_key: id }), headers)).text();
    const key = JSON.parse(seen.at(-1).body).prompt_cache_key;
    assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
    if (id !== 'b') {
      assert.equal(seen.at(-1).headers['session-id'], key);
      assert.equal(seen.at(-1).headers['thread-id'], id);
    }
    shared.push(key);
  }
  assert.equal(new Set(shared.slice(0, 3)).size, 1);
  assert.equal(new Set(shared).size, 3);
  const aliasBody = JSON.stringify({ model: 'm', prompt_cache_key: 'a' });
  await (await fetch(base + '/v1/cache-proxy/responses', { method: 'POST', body: aliasBody,
    headers: { authorization: 'Bearer ' + bearer, session_id: 'a' } })).text();
  assert.equal(JSON.parse(seen.at(-1).body).prompt_cache_key, shared[0]);
  const wrongModel = JSON.stringify({ model: 'incompatible', prompt_cache_key: 'a' });
  await (await post(wrongModel, { session_id: 'a' })).text();
  assert.equal(seen.at(-1).body, wrongModel);
  assert.equal(seen.at(-1).headers.session_id, 'a');
  const digest = createHash('sha256');
  async function* largeBody() {
    const chunk = Buffer.alloc(1024 * 1024, 'x');
    for (let i = 0; i < 65; i++) {
      digest.update(chunk);
      yield chunk;
    }
    digest.update('tail');
    yield 'tail';
  }
  const large = await fetch(base + '/v1/cache-proxy/responses?large', { method: 'POST', body: largeBody(),
    duplex: 'half', headers: { authorization: 'Bearer ' + bearer }, signal: AbortSignal.timeout(10000) });
  assert.equal(await large.text(), digest.digest('hex'));
  await (await post('{}', { conversation_id: 'child' })).text();
  assert.deepEqual(JSON.parse(seen.at(-1).body), { prompt_cache_key: 'grandparent' });
  const solo = '{ "prompt_cache_key" : "solo" }';
  const failure = await post(solo, { session_id: 'solo' }, '?error');
  assert.equal(failure.status, 429);
  assert.equal(failure.headers.get('retry-after'), '3');
  assert.equal(await failure.text(), 'rate limited');
  assert.equal(seen.at(-1).body, solo);
  assert.equal(seen.at(-1).headers.session_id, 'solo');
  const textItem = (role, text) => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
  async function cold(id, { cwd = '/workspace', sandbox = 'read-only', mode = 'solo', tools = [],
    model = 'm', previousResponse, history = [], requestKind = 'turn', mappedKey } = {}) {
    const metadata = JSON.stringify({ session_id: id, thread_id: id, request_kind: requestKind, window_number: 0, sandbox_mode: sandbox });
    const body = { model, store: false, instructions: 'base', tools, prompt_cache_key: id,
      previous_response_id: previousResponse, client_metadata: { session_id: id, thread_id: id },
      input: [textItem('developer', mode), textItem('developer', '<permissions instructions>\napproval never'),
        textItem('user', '<environment_context>\n  <cwd>' + cwd + '</cwd>\n  <permission_profile type="managed"/>\n</environment_context>'),
        ...history, textItem('user', 'task for ' + id)] };
    body.input.forEach((item, index) => { item.id = id + '-msg-' + index; });
    const headers = { 'session-id': id, 'thread-id': id, 'x-codex-window-id': id + ':0',
      'x-codex-turn-metadata': metadata, originator: 'gempt' };
    await (await post(JSON.stringify(body), headers)).text();
    const received = seen.at(-1);
    const parsed = JSON.parse(received.body);
    assert.deepEqual(parsed, { ...JSON.parse(JSON.stringify(body)), prompt_cache_key: parsed.prompt_cache_key });
    assert.equal(received.headers['session-id'], mappedKey ?? id);
    for (const name of ['thread-id', 'x-codex-window-id', 'x-codex-turn-metadata']) assert.equal(received.headers[name], headers[name]);
    return parsed.prompt_cache_key;
  }
  const coldKey = await cold('cold-a');
  assert.match(coldKey, /^[a-f0-9]{64}$/);
  assert.equal(await cold('cold-b'), coldKey);
  for (const [id, overrides] of Object.entries({ cwd: { cwd: '/elsewhere' }, sandbox: { sandbox: 'workspace-write' },
    mode: { mode: 'swarm' }, tools: { tools: [{ name: 'new-tool' }] }, model: { model: 'other' } })) {
    assert.notEqual(await cold('cold-' + id, overrides), coldKey);
  }
  for (const [id, overrides] of Object.entries({ continuation: { previousResponse: 'resp_1' },
    history: { history: [textItem('assistant', 'prior')] }, compact: { requestKind: 'compact' } })) {
    assert.equal(await cold('cold-' + id, overrides), 'cold-' + id);
  }
  assert.equal((await register({ threadId: 'cold-b', model: 'm', resume: true })).status, 200);
  assert.equal(await cold('cold-b'), 'cold-b');
  assert.equal(await cold('a', { mappedKey: shared[0] }), shared[0]);
  for (const [path, cli, auth] of [['/messages', 'claude', { 'x-api-key': 'anthropic-test' }],
    ['/models/demo:generateContent', 'gemini', { 'x-goog-api-key': 'gemini-test' }],
    ['/responses', 'pi', {}]]) {
    upsertRunLineage({ run_id: cli, cli, native_session_id: cli, model: 'm', swarm_id: 's' },
      { sessionsDir: join(root, 'sessions') });
    const body = JSON.stringify({ prompt_cache_key: cli, cache_control: { type: 'ephemeral' } });
    const reply = await fetch(base + '/v1/cache-proxy' + path, { method: 'POST', body,
      headers: { 'x-gempt-proxy-token': bearer, authorization: 'Bearer native-auth', session_id: cli, ...auth } });
    assert.equal(reply.status, 200);
    const received = seen.at(-1);
    assert.equal(received.body, body);
    assert.equal(received.headers.session_id, cli);
    assert.equal(received.headers.authorization, 'Bearer native-auth');
    assert.equal(received.headers['x-gempt-proxy-token'], undefined);
    for (const [name, value] of Object.entries(auth)) assert.equal(received.headers[name], value);
  }
  const precise = '{"prompt_cache_key":"child","tools":[{"maximum":9007199254740993}]}';
  await (await post(precise, { conversation_id: 'unregistered-header' })).text();
  assert.equal(seen.at(-1).body, precise.replace('"child"', '"grandparent"'));
  const uncompressed = await post(solo, { 'accept-encoding': 'gzip, zstd' }, '?truncated-gzip');
  assert.equal(await uncompressed.text(), 'data: first\n\ndata: last\n\n');
  const cancelled = (await post(solo, {}, '?cancel')).body.getReader();
  assert.equal(Buffer.from((await cancelled.read()).value).toString(), 'data: first\n\n');
  await cancelled.cancel();
  const cancelDeadline = AbortSignal.timeout(2000);
  assert.equal(await Promise.race([upstreamClosed,
    once(cancelDeadline, 'abort').then(() => assert.fail('cancel did not close the upstream'))]), false);
  const broken = await post(solo, {}, '?broken');
  const brokenReader = broken.body.getReader();
  assert.equal(Buffer.from((await brokenReader.read()).value).toString(), 'data: first\n\n');
  finishStream();
  await assert.rejects(brokenReader.read());
  appChild.stderr.emit('data', 'credentials: ' + bearer + ' upstream-test');
  appChild.emit('exit', 1);
  assert.equal(svc.appServer.getStatus().error, 'Codex app-server exited (1): credentials: [redacted] [redacted]');
  assert.equal(JSON.parse(readFileSync(join(root, 'state.json'))).error, svc.appServer.getStatus().error);
});

for (const active of [false, true]) {
  const scenario = active ? 'preserves an active run across a gateway key change' : 'adopts a healthy matching instance';
  test('same-port proxy reload ' + scenario, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gempt-reload-'));
    const configPath = join(dir, 'config.json');
    const sessionsDir = join(dir, 'sessions');
    const statePath = join(dir, 'app-server.json');
    const seen = [];
    const upstream = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({ path: req.url, authorization: req.headers.authorization, body });
      res.end('upstream ready');
    });
    let page;
    let host;
    t.after(async () => {
      await host?.terminate();
      await page?.close();
      await new Promise((done) => upstream.close(done));
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise((ready) => upstream.listen(0, '127.0.0.1', ready));
    const configure = (key) => writeFileSync(configPath, JSON.stringify({ codex: { cli_path: codexFixture },
      routing_policy: { codex_guard: { native_app_server_passthrough: false } },
      magpie: { base_url: 'http://127.0.0.1:' + upstream.address().port, api_key: key } }));
    configure('initial-key');
    if (active) {
      const run_id = 'a'.repeat(32);
      const runDir = join(sessionsDir, 'runs', run_id);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'state.json'), JSON.stringify({ run_id, state: 'running', pid: process.pid, cwd: dir }));
    }
    // Exiting a separate host exercises the manager's reload hook. Explicit close() is a service shutdown.
    const hostSource = `
      import { parentPort, workerData } from 'node:worker_threads';
      import { startServer } from ${JSON.stringify(new URL('../magpie_plugin/lib/server.mjs', import.meta.url).href)};
      const { active, configPath, sessionsDir, statePath } = workerData;
      let childConfig;
      const page = await startServer({ port: 0, configPath, sessionsDir, manageAppServer: true,
        appServerOptions: { env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath },
          connect: async () => ({ close() {} }),
          spawnProcess(bin, args, opts) {
            const prefix = 'model_providers.gempt_gateway.base_url=';
            childConfig = { token: opts.env.GEMPT_APP_SERVER_GATEWAY_TOKEN,
              base: JSON.parse(args.find(arg => arg.startsWith(prefix)).slice(prefix.length)) };
            return { pid: process.pid, detachedOutOfJob: !active };
          }, terminateProcess() { throw new Error('unexpected termination'); } } });
      const status = await page.appServer.ensureRunning();
      const { createThreadCacheKeys } = await import(${JSON.stringify(new URL('../magpie_plugin/lib/codex-proxy.mjs', import.meta.url).href)});
      createThreadCacheKeys({ sessionsDir }).register({ threadId: 'before-reload', swarmId: 'scope', model: 'm' });
      parentPort.postMessage({ ...childConfig, port: page.port, status });
      process.exit(0);
    `;
    host = new Worker(new URL('data:text/javascript,' + encodeURIComponent(hostSource)), {
      workerData: { active, configPath, sessionsDir, statePath },
    });
    const [[initial], [exitCode]] = await Promise.all([once(host, 'message'), once(host, 'exit')]);
    assert.equal(exitCode, 0);
    assert.equal(initial.status.running, true);
    assert.equal(initial.base, 'http://127.0.0.1:' + initial.port + '/v1/codex-proxy');
    const token = initial.token;
    assert.match(token, /^[A-Za-z0-9_-]{32,128}$/);
    assert.equal(readFileSync(join(dir, 'codex-proxy.token'), 'utf8').trim(), token);
    const state = () => JSON.parse(readFileSync(statePath));
    const before = state();
    assert.equal(before.pid, initial.status.pid);
    assert.ok(before.config_hash);
    assert.equal(JSON.stringify(before).includes(token), false);
    const gatewayKey = active ? 'rotated-key' : 'initial-key';
    configure(gatewayKey);
    const post = (bearer, id = 'before-reload') => fetch(initial.base + '/responses', { method: 'POST', body: JSON.stringify({ prompt_cache_key: id }),
      headers: bearer ? { authorization: 'Bearer ' + bearer } : {}, signal: AbortSignal.timeout(5000) });
    const opts = { port: initial.port, configPath, sessionsDir };
    // A host serving only HTTP must know the upstream before any manager callback.
    page = await startServer({ ...opts, manageAppServer: false });
    assert.equal((await post(token)).status, 200);
    await page.close();
    let spawns = 0;
    let probes = 0;
    page = await startServer({ ...opts, manageAppServer: true, appServerOptions: {
      env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath }, healthIntervalMs: 0,
      verifyProcess: async (pid, marker) => pid === before.pid && marker === before.process_marker,
      connect: async (target) => { assert.equal(target.instance_id, before.instance_id); probes++; return { close() {} }; },
      spawnProcess() { spawns++; throw new Error('unexpected replacement'); }, terminateProcess() {},
    } });
    const status = await page.appServer.ensureRunning();
    assert.equal(status.running, true);
    assert.equal(status.pid, before.pid);
    assert.ok(probes > 0);
    assert.equal(spawns, 0);
    assert.equal(state().instance_id, before.instance_id);
    assert.equal(state().config_hash, before.config_hash);
    assert.equal(state().pid, before.pid);
    for (const bearer of [null, 'wrong-token']) {
      const denied = await post(bearer);
      assert.equal(denied.status, 401);
      assert.deepEqual(await denied.json(), { error: 'invalid proxy token' });
    }
    const ok = await post(token);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'upstream ready');
    const keys = createThreadCacheKeys({ sessionsDir });
    const original = keys.lookup('before-reload').cacheKey;
    for (const data of [{ threadId: 'after-reload', parentThreadId: 'before-reload', model: 'm' },
      { threadId: 'after-reload', resume: true, swarmId: 'another-swarm', model: 'm' }]) keys.register(data);
    await (await post(token, 'after-reload')).text();
    assert.equal(getRunLineage('codex-thread:after-reload', { sessionsDir }).cache_group_key, original);
    const expected = { path: '/v1/responses', authorization: 'Bearer ' + gatewayKey, body: JSON.stringify({ prompt_cache_key: original }) };
    assert.deepEqual(seen.filter((r) => r.path === expected.path), [expected, expected, expected]);
    const long = 'x'.repeat(512);
    keys.register({ threadId: 'legacy-child', parentThreadId: long });
    assert.ok(keys.lookup('legacy-child').cacheKey.length <= 64);
    const { text: html } = await rawHttpGet({ port: page.port, path: '/' });
    const headers = { 'x-gempt-key': html.match(/name="gempt-key" content="([^"]+)"/)[1] };
    for (const path of ['/api/overview', '/api/summary']) {
      const response = await rawHttpGet({ port: page.port, path, headers });
      assert.equal(response.status, 200);
      assert.equal(response.text.includes(token), false);
    }
    assert.equal(JSON.stringify([status, state()]).includes(token), false);
  });
}

test('short titles prefer the explicit value and clean historical goals', () => {
  for (const [title, goal, cwd, expected] of [
    ['  侧栏\n绑定　与命名 ', 'ignored', 'C:\\work\\gempt', '侧栏 绑定 与命名'],
    [null, 'You are executing a task delegated by Gemini.\nRead carefully.\n\n# Goal\n'
      + '- 用户反馈：请在工作区 C:/work/gempt 中修复侧栏绑定。跟进测试。', 'C:\\work\\gempt', 'gempt · 修复侧栏绑定'],
    [' ', '请在你当前分配的隔离工作区中请先修复命名', '/code/gempt/', 'gempt · 修复命名'],
    [null, '```text\nnot the task\n```\n# 请帮我整理 `session.json`。', '', '整理 session.json'],
    [null, '1. "C:/My Projects/gempt": clean titles. Verify tests.', '/code/gempt', 'gempt · clean titles'],
    [null, '`/code/gempt` 修复会话列表', 'C:\\kit\\gempt', 'gempt · 修复会话列表'],
    ['🧪'.repeat(49), 'ignored', '', '🧪'.repeat(47) + '…'],
    [null, '标题'.repeat(50), '/code/gempt', 'gempt · ' + '标题'.repeat(12).slice(0, 23) + '…'],
    [null, '', '', 'GPT 任务'],
  ]) assert.equal(normalizeTitle(title, goal, cwd), expected);
});

test('npm pack dry run includes the MIT license and Live bundle and excludes local state and dependencies', async () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'));
  assert.ok(manifest.files.includes('LICENSE'));
  assert.equal(manifest.magpie.options.mcpTools, true);
  assert.match(readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf-8'), /^MIT License\r?\n\r?\nCopyright \(c\) 2026 GemPT Contributors/);
  const npmCli = process.env.npm_execpath || (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : '');
  const { stdout } = await execFileAsync(npmCli ? process.execPath : 'npm', [
    ...(npmCli ? [npmCli] : []), 'pack', '--dry-run', '--json', '--ignore-scripts',
  ], { cwd: REPO_ROOT, timeout: 30_000, windowsHide: true });
  const [{ files, version }] = JSON.parse(stdout);
  assert.equal(version, '1.0.2');
  const paths = files.map((file) => file.path);
  assert.deepEqual(paths.filter((path) => /^plugin\/skills\/[^/]+\/SKILL\.md$/.test(path)).sort(),
    ['plugin/skills/gempt-chore/SKILL.md', 'plugin/skills/gempt-workflow/SKILL.md', 'plugin/skills/gempt/SKILL.md']);
  for (const path of ['LICENSE', 'THIRD_PARTY_LICENSES.txt', 'README.en.md', 'plugin/README.md', 'plugin/assets/logo.svg', 'scripts/build-agy-plugin.mjs', 'plugin/hooks.json', 'magpie_plugin/lib/backend.mjs',
    'bin/gempt.mjs', 'plugin/work_split_hook.mjs', 'core/agy-install.mjs', 'core/mcp-server.mjs',
    'core/host-context.mjs', 'core/wait.mjs', 'core/assets/workload.json',
    'core/assets/http-ui/index.html', 'core/assets/http-ui/styles.css', 'core/assets/http-ui/app.js',
    'plugin/sidecars/gempt_live/sidecar.json', 'plugin/sidecars/gempt_live/main.mjs']) {
    assert.ok(paths.includes(path), path);
  }
  const roots = /^(?:LICENSE(?:\.md)?$|THIRD_PARTY_LICENSES\.txt$|README(?:\.en)?\.md$|install\.(?:sh|ps1)$|package\.json$|(?:bin|core|magpie_plugin|mcp_app|plugin|scripts|templates)\/)/;
  const localFiles = /(?:^|\/)(?:\.[^/]+|node_modules|__pycache__|sessions|runs|host-context(?:[.-][^/]*)?|state\.json|config\.json|request\.json|package-lock\.json)(?:\/|$)|\.(?:py|pyc|log|jsonl|tgz)$/i;
  assert.deepEqual(paths.filter((path) => !roots.test(path) || (path !== 'core/host-context.mjs' && localFiles.test(path))), []);
  assert.equal(manifest.dependencies, undefined);
  assert.ok(!paths.some((path) => /(?:^|\/)node_modules(?:\/|$)/.test(path)));
  assert.ok(!existsSync(join(REPO_ROOT, 'mcp_app', 'node_modules')));
});

test('Magpie launcher retains an explicit conversation across proxy and loopback redirects', async () => {
  const script = readFileSync(join(REPO_ROOT, 'magpie_plugin/page/boot.js'), 'utf8');
  for (const service of [undefined, 'https://magpie.invalid/service/gempt/?prefix=1']) {
    let target;
    await runInNewContext(script, { window: { magpie: { service } }, URLSearchParams,
      document: { documentElement: {}, getElementById: () => null }, setTimeout: () => 0,
      location: { search: '?conversationId=a%2Fb&token=private', hostname: 'localhost', replace: url => { target = new URL(url); } } });
    assert.equal(target.searchParams.get('conversationId'), 'a/b');
    assert.equal(target.searchParams.has('token'), false);
    if (service) assert.equal(target.searchParams.get('prefix'), '1');
  }
});

test('shared Console HTTP adapter preserves relative HTTP paths and authentication', async () => {
  const { createHttpTransport } = await import('../magpie_plugin/ui/http.js');
  const html = readFileSync(join(REPO_ROOT, 'magpie_plugin', 'ui', 'index.html'), 'utf-8');
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css">/);
  assert.doesNotMatch(html, /<script/);
  const query = { q: 'a/b', offset: 0, limit: 25 };
  const settings = { work_split: 'balanced', codex_timeout_sec: 1800 };
  for (const base of ['http://127.0.0.1:3498/', 'https://magpie.invalid/service/gempt/']) {
    let request;
    const transport = createHttpTransport('test-key', async (path, options) => {
      request = [new URL(path, base).href, options];
      return new Response(JSON.stringify({ ok: true, items: [] }));
    });
    assert.equal((await transport.listActivity('requests', query)).items.length, 0);
    assert.equal(request[0], `${base}api/requests?q=a%2Fb&offset=0&limit=25`);
    assert.equal(request[1].headers['x-gempt-key'], 'test-key');
    await transport.saveSettings(settings);
    assert.equal(request[0], `${base}api/settings`);
    assert.deepEqual(JSON.parse(request[1].body), settings);
    await transport.runAction('tier', { tier: 'opus' });
    assert.equal(request[0], `${base}api/tier`);
    assert.deepEqual(JSON.parse(request[1].body), { tier: 'opus' });
    await transport.runAction('interrupt_run', { run_id: 'a'.repeat(32) });
    assert.equal(request[0], `${base}api/runs/${'a'.repeat(32)}/interrupt`);
  }
  const wrongPage = createHttpTransport('test-key', async () => new Response('<!doctype html>'));
  await assert.rejects(wrongPage.saveSettings(settings), /设置响应格式无效/);
  await assert.rejects(wrongPage.runAction('tier', { tier: 'opus' }), /设置响应格式无效/);
});

test('built HTTP UI uses the full shared Console markup and scoped styles', () => {
  const html = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/index.html'), 'utf-8').replaceAll('\r\n', '\n');
  const css = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/styles.css'), 'utf-8').replaceAll('\r\n', '\n');
  const resource = readFileSync(join(REPO_ROOT, 'core/assets/http-ui/index.html'), 'utf-8');
  const builtCss = readFileSync(join(REPO_ROOT, 'core/assets/http-ui/styles.css'), 'utf-8');
  const fragment = html.split('<!-- CONSOLE START -->')[1].split('<!-- CONSOLE END -->')[0].trim();
  assert.ok(resource.includes(fragment.replace('class="console-host"', 'class="console-host" hidden')));
  assert.ok(builtCss.includes(css));
  assert.match(css, /@scope \(\.console-host\)/);
  assert.match(css, /--gp-bg: var\(--bg\)/);
  assert.match(builtCss, /--color-background-primary/);
  assert.match(css, /@container \(max-width: 450px\)/);
  assert.doesNotMatch(resource, /<meta\s+http-equiv=["']Content-Security-Policy["']/i);
  assert.match(resource, /<link rel="stylesheet" href="\.\/styles\.css">/);
  assert.match(resource, /<script defer src="\.\/app\.js"><\/script>/);
  assert.deepEqual([...resource.matchAll(/id="tab-(live|overview|requests|sessions)"/g)].map((match) => match[1]),
    ['live', 'overview', 'requests', 'sessions']);
  assert.equal((resource.match(/id="refresh-btn"/g) || []).length, 1);
  assert.deepEqual([...resource.matchAll(/<dialog id="([^"]+)"/g)].map((match) => match[1]),
    ['swarm-frame-dialog', 'console-copy-dialog']);
  assert.equal((resource.match(/id="toast"/g) || []).length, 1);
});

test('shared Console preferences survive blocked storage in an opaque iframe', async (t) => {
  const { consolePreference } = await import('../magpie_plugin/ui/app.js');
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('opaque'); } });
  t.after(() => prior ? Object.defineProperty(globalThis, 'localStorage', prior) : delete globalThis.localStorage);
  assert.equal(consolePreference('test-opaque'), null);
  consolePreference('test-opaque', '7d');
  assert.equal(consolePreference('test-opaque'), '7d');
});

test('UI token-ratio card offers all ranges, shows observation states and has no dispatch nags', () => {
  const html = readFileSync(join(REPO_ROOT, 'magpie_plugin', 'ui', 'index.html'), 'utf-8');
  const script = readFileSync(join(REPO_ROOT, 'magpie_plugin', 'ui', 'app.js'), 'utf-8');
  assert.deepEqual([...html.matchAll(/data-ratio-range="([^"]+)" aria-pressed="([^"]+)">([^<]+)/g)].map((match) => match.slice(1)), [
    ['1h', 'false', '1小时内'], ['6h', 'false', '6小时内'], ['today', 'false', '今天'],
    ['24h', 'true', '24小时'], ['7d', 'false', '7天'],
  ]);
  assert.doesNotMatch(html + script, /放宽派单|强力放宽|低于目标|已回落 Gemini|仅派专研|当前接单|自动放宽|RATIO_ADJ_META|effective_kinds/);
  const renderSource = script.match(/  function renderTokenRatio\([\s\S]+?\r?\n  }/)?.[0];
  const constants = ['RATIO_RANGE_TITLES', 'RATIO_STATUS'].map((name) =>
    script.match(new RegExp(`  const ${name} = \\{[\\s\\S]+?\\r?\\n  \\};`))?.[0]);
  assert.ok(renderSource && constants.every(Boolean));
  const card = {};
  const title = {};
  const badge = { dataset: {} };
  const tick = { style: {} };
  const meta = {};
  const elements = {
    'token-ratio-card': card, 'token-ratio-title': title, 'token-ratio-badge': badge,
    'token-ratio-target-tick': tick, 'token-ratio-meta': meta,
    'token-ratio-rolling': {}, 'token-ratio-gpt-bar': { style: {} },
  };
  const renderTokenRatio = runInNewContext(`${constants.join('\n')}\n${renderSource}\nrenderTokenRatio`, {
    $: (id) => elements[id],
    latestRatio: undefined,
    tr: (str, ...args) => args.length ? str.replace(/\{(\d+)\}/g, (_, i) => args[i]) : str,
  });
  for (const [range, titleText, status, badgeText] of [
    ['1h', '1 小时内未缓存 Token 占比', 'off', '已关闭'],
    ['6h', '6 小时内未缓存 Token 占比', 'no_data', '暂无数据'],
    ['today', '今天未缓存 Token 占比', 'warming_up', '样本积累中'],
    ['24h', '近 24h 未缓存 Token 占比', 'under_target', '偏低'],
    ['7d', '近 7 天未缓存 Token 占比', 'on_target', '达标'],
    ['7d', '近 7 天未缓存 Token 占比', 'over_target', '偏高'],
  ]) {
    renderTokenRatio({ range, target_gpt_share: 50, status, combined_fresh: 30_000, actual_gpt_share: 48, actual_gpt_total_share: 66.7 });
    assert.equal(card.hidden, false);
    assert.equal(title.textContent, '全局 · ' + titleText);
    assert.equal(elements['token-ratio-rolling'].hidden, true);
    assert.equal(badge.textContent, badgeText);
    assert.equal(tick.hidden, false);
    assert.equal(tick.style.left, '50%');
    assert.equal(meta.textContent, '目标 50%');
    assert.match(meta.title, /未缓存输入 \+ 输出/);
  }
  renderTokenRatio({ range: '24h', actual_gpt_share: 90, session: { combined_fresh: 20_000, actual_gpt_share: 10,
    status: 'on_target', target_gpt_share: 15 } });
  assert.equal(title.textContent, '当前会话未缓存 Token 占比');
  assert.equal(elements['token-ratio-gpt-bar'].style.width, '10%');
  assert.equal(elements['token-ratio-rolling'].hidden, false);
  assert.match(elements['token-ratio-rolling'].textContent, /全局.*24h.*90\.0%/);
  renderTokenRatio({ range: '24h', actual_gpt_share: 90, session: { combined_fresh: 0, status: 'no_data' } });
  assert.equal(elements['token-ratio-gpt-bar'].style.width, '0%');
  assert.equal(badge.textContent, '暂无数据');
});

test('UI shows a single MCP configuration and offers exactly two Antigravity shortcuts', () => {
  const html = readFileSync(join(REPO_ROOT, 'magpie_plugin', 'ui', 'index.html'), 'utf-8');
  const script = readFileSync(join(REPO_ROOT, 'magpie_plugin', 'ui', 'app.js'), 'utf-8');
  assert.doesNotMatch(html, /name="view_mode"/);
  assert.match(html, /<section id="work-controls"[^>]*aria-labelledby="work-label">/);
  const slashStrip = html.match(/<div id="strip-agy-slash"[\s\S]+?<\/div>/)?.[0];
  assert.ok(slashStrip);
  assert.deepEqual([...slashStrip.matchAll(/data-copy="([^"]+)"/g)].map((match) => match[1].trim()), ['/gempt', '/gempt-chore']);
  assert.match(html, /id="active-slash-btn"[^>]*data-copy="\/gempt\s*"/);
  assert.doesNotMatch(html + script, /\/gempt-(?:sonnet|opus|fable)\b/);

  const renderSource = script.match(/  function renderState\([\s\S]+?\r?\n  }/)?.[0];
  assert.ok(renderSource);
  const shortcutStrip = {};
  const renderedRoutes = [];
  const noop = () => {};
  const renderState = runInNewContext(`let latestState, onState, locateWork;\nconst pendingSettings = new Set();\n${renderSource}\nrenderState`, {
    $: (id) => id === 'strip-agy-slash' ? shortcutStrip : null,
    root: { querySelectorAll: () => [] },
    renderSetupBanner: noop,
    renderControls: noop,
    advanced: { render: noop },
    renderReadiness: noop,
    renderActiveRoute: (state) => renderedRoutes.push(state),
    renderActivity: noop,
    syncHasFallbackClasses: noop,
    markUiReady: noop,
  });
  for (const installed of [false, true]) {
    const state = { clients: { antigravity_installed: installed } };
    renderState(state);
    assert.equal(shortcutStrip.hidden, !installed);
    assert.equal(renderedRoutes.at(-1), state);
  }
});

function startMockMagpie(modelsData, { onRequest } = {}) {
  const payloadData = modelsData ?? [
    { id: 'codex/gpt-6.2-sol', owned_by: 'codex' },
    { id: 'codex/gpt-6.2-astra', owned_by: 'codex' },
    { id: 'openai/gpt-6.1-sol', owned_by: 'openai' },
    { id: 'openai/gpt-6-astra', owned_by: 'openai' },
    { id: 'agy-cli/gemini-4-hydrogen', owned_by: 'agy-cli' },
    { id: 'agy-cli/gemini-4-neon', owned_by: 'agy-cli' },
    { id: 'agy-cli/gemini-4-argon', owned_by: 'agy-cli' },
    { id: 'auto/deepseek-v4.1-flash', owned_by: 'magpie', magpie_label: 'DeepSeek · routing group' },
    { id: 'group/custom-worker', owned_by: 'magpie' },
    { id: 'group/custom-consult', owned_by: 'magpie' },
    { id: 'opencode-go/gemini-4-argon', owned_by: 'opencode-go' },
  ];

  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: payloadData }));
      return;
    }
    if (req.method === 'POST' && (req.url === '/v1/responses' || req.url === '/v1/chat/completions')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        requests.push({ path: req.url, headers: req.headers, body });
        if (onRequest) {
          const custom = onRequest(req.url, body, requests.length);
          if (custom) {
            res.writeHead(custom.status || 200, { 'Content-Type': 'application/json', ...custom.headers });
            res.end(JSON.stringify(custom.json));
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/v1/chat/completions') {
          res.end(JSON.stringify({
            id: 'chatcmpl-mock',
            model: body.model,
            choices: [{ finish_reason: 'stop', message: { content: `mock-chat:${body.model}` } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }));
        } else {
          res.end(JSON.stringify({
            id: 'resp-mock',
            status: 'completed',
            model: body.model,
            output_text: `mock-responses:${body.model}`,
            usage: { input_tokens: 12, output_tokens: 6 },
          }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((resolveClose) => server.close(resolveClose)),
      });
    });
  });
}

function rawHttpGet({ port, path, headers = {} }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf-8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

const MOCK_THREAD = '01900000-0000-7000-8000-000000000001';

async function startMockAppServer({ port = 0, token = 'fixture-capability' } = {}) {
  const packets = [];
  const turns = new Map();
  const sockets = new Set();
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const frame = (op, data) => {
      const prefix = data.length < 126 ? Buffer.from([0x80 | op, data.length]) : Buffer.from([0x80 | op, 126, data.length >> 8, data.length & 255]);
      socket.write(Buffer.concat([prefix, data]));
    };
    const send = (data) => frame(1, Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...data })));
    const notify = (method, params) => send({ method, params });
    let currentTurn;
    const processPacket = (message) => {
      packets.push(message);
      const { id, method, params } = message;
      if (method === 'initialize') {
        assert.equal(params.capabilities.experimentalApi, true);
        send({ id, result: { userAgent: 'mock' } });
      } else if (method === 'thread/start' || method === 'thread/resume') {
        if (method === 'thread/start') {
          if (params.dynamicTools) assert.equal(params.dynamicTools[0].name, 'ask_gemini');
          notify('thread/started', { thread: { id: MOCK_THREAD } });
        } else {
          assert.equal(params.threadId, MOCK_THREAD);
          assert.equal(params.dynamicTools, undefined);
        }
        send({ id, result: { thread: { id: MOCK_THREAD }, cwd: params.cwd, modelProvider: params.modelProvider,
          sandbox: { type: { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[params.sandbox] } } });
      } else if (method === 'turn/start') {
        const threadId = params.threadId;
        const turnId = currentTurn = `turn-${packets.length}`;
        const emit = (method, data) => notify(method, { threadId, turnId, ...data });
        const finish = (status) => {
          if (status === 'completed') emit('item/completed', { item: { id: 'answer', type: 'agentMessage', text: 'mock codex final report' } });
          emit('turn/completed', { turn: { id: turnId, status } });
          turns.delete(turnId);
        };
        turns.set(turnId, finish);
        emit('turn/started', { turn: { id: turnId, status: 'inProgress' } });
        emit('item/agentMessage/delta', { itemId: 'answer', delta: 'live drafting' });
        emit('item/completed', { item: { id: 'cmd', type: 'commandExecution', command: 'echo ok', exitCode: 0, aggregatedOutput: 'ok' } });
        send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
        if (params.input[0].text.includes('Ask Gemini')) {
          send({ id: 'tool-rpc', method: 'item/tool/call', params: { threadId, turnId, tool: 'ask_gemini',
            callId: 'call_native', arguments: { reason: 'decision', question: 'Continue?' } } });
        } else if (!params.input[0].text.includes('Hold turn')) finish('completed');
      } else if (method === 'turn/interrupt') {
        turns.get(params.turnId)?.('interrupted');
        send({ id, result: {} });
      } else if (id === 'tool-rpc') {
        turns.get(currentTurn)?.('completed');
      }
    };
    let received = head;
    const parse = (data) => {
      received = Buffer.concat([received, data]);
      while (received.length >= 2) {
        const opcode = received[0] & 15;
        assert.equal(received[1] & 128, 128);
        let length = received[1] & 127;
        let offset = 2;
        if (length === 126) {
          if (received.length < 4) return;
          length = received.readUInt16BE(2);
          offset = 4;
        }
        const end = offset + 4 + length;
        if (received.length < end) return;
        const mask = received.subarray(offset, offset + 4);
        const bytes = received.subarray(offset + 4, end);
        for (let i = 0; i < length; i++) bytes[i] ^= mask[i % 4];
        received = received.subarray(end);
        if (opcode === 1) processPacket(JSON.parse(bytes));
        else if (opcode === 8) { frame(8, bytes); socket.end(); }
      }
    };
    socket.on('data', parse);
    if (head.length) parse(Buffer.alloc(0));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { packets, url: `ws://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }) };
}

async function eventually(probe, timeout = 4000) {
  const end = Date.now() + timeout;
  let result;
  do {
    result = await probe();
    if (result) return result;
    await sleep(20);
  } while (Date.now() < end);
  assert.fail('timed out waiting for observed state');
}

test('package.json Magpie manifest fields and single plugin factory export exist', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8'));
  assert.equal(pkg.name, 'gempt');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.exports['.'], './magpie_plugin/index.mjs');
  for (const item of [pkg.main.slice(2), 'core/assets/**/*', 'plugin/rules/AGENTS.md', 'install.sh', 'install.ps1', 'README.md']) {
    assert.ok(pkg.files.includes(item), `files missing ${item}`);
  }
  assert.ok(existsSync(join(REPO_ROOT, pkg.main)));
  assert.ok(!pkg.files.includes('plugin/agents/*.md'));
  assert.ok(!existsSync(join(REPO_ROOT, 'plugin/agents/gempt-worker.md')));
  assert.equal(pkg.magpie.name, 'GemPT');
  assert.equal(pkg.magpie.page.service.port, 3498);
  assert.equal(pkg.magpie.options.port, 3498);
  assert.equal(pkg.magpie.options.exec, false);
  assert.ok(existsSync(join(REPO_ROOT, pkg.magpie.page.file)));
  assert.ok(existsSync(join(REPO_ROOT, pkg.magpie.page.icon)));
  assert.ok(Array.isArray(pkg.magpie.permissions));

  const launcherHtml = readFileSync(join(REPO_ROOT, pkg.magpie.page.file), 'utf-8');
  assert.match(launcherHtml, /_magpie\/bridge\.js/);
  assert.match(launcherHtml, /boot\.js/);

  const pluginUrl = pathToFileURL(join(REPO_ROOT, 'magpie_plugin', 'index.mjs')).href;
  const mod = await import(pluginUrl);
  assert.deepEqual(Object.keys(mod), ['GemptPlugin']);
  assert.equal(typeof mod.GemptPlugin, 'function');

  const probeScript = `
    import { GemptPlugin } from ${JSON.stringify(pluginUrl)};
    const out = await GemptPlugin({}, { port: 0 });
    console.log(JSON.stringify(Object.keys(out.tool).sort()));
    process.exit(0);
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
    timeout: 10000,
    windowsHide: true,
  });
  assert.deepEqual(JSON.parse(stdout.trim()), ['ask', 'board', 'ctl', 'media', 'run', 'swarm']);
});

test('token-ratio scopes Antigravity usage to conversations with recent GemPT activity', async (t) => {
  const { readTokenRatio } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ratio-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brainDir = join(dir, 'brain');
  const sessionsDir = join(dir, 'custom-sessions');
  const magpieConfigDir = join(dir, 'magpie');
  const recent = new Date().toISOString();
  const old = new Date(Date.now() - 48 * 3600_000).toISOString();
  const saveTranscript = (id, inputTokens, toolCalls = []) => {
    const logDir = join(brainDir, id, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE', created_at: recent, model: 'gemini-4-neon-high',
      input_tokens: inputTokens, output_tokens: 1_000, tool_calls: toolCalls,
    }) + '\n');
  };
  saveTranscript('unrelated', 985_000);
  mkdirSync(magpieConfigDir);
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), JSON.stringify({
    t: recent, provider: 'codex', in: 10_000, out: 2_000,
  }) + '\n');
  const read = () => readTokenRatio({ brainDir, sessionsDir, magpieConfigDir, cacheTtlMs: 0 });
  const assertScoped = () => {
    const snapshot = read();
    assert.equal(snapshot.scope, 'gempt_active_sessions');
    assert.equal(snapshot.sources.agy_files, 2);
    assert.equal(snapshot.sources.skipped_non_gempt_sessions, 1);
    assert.equal(snapshot.gemini.work, 10_000);
    assert.equal(snapshot.gpt.work, 20_000);
    assert.equal(snapshot.actual_gpt_share, 66.7);
    assert.equal(snapshot.actual_gpt_work_share, 66.7);
  };
  for (const call of [
    { name: 'gpt_run' },
    { name: 'call_mcp_tool', args: { ServerName: 'gempt_gempt', ToolName: 'gpt_run' } },
    { name: 'call_mcp_tool', args: { ServerName: '"gempt_gempt"', ToolName: '"gpt_run"' } },
    { name: 'invoke_subagent', args: { TypeName: 'gempt-worker' } },
    ...['gempt run --goal -', 'gempt ask --goal -', 'gempt-wait 123', 'gempt steer 123 update',
      'gempt reply-tool 123 ask_1 reply', 'cat brief.txt | gempt run --goal -',
      "'/path with space/bin/gempt-wait' 123", '"C:\\path with space\\gempt.cmd" run --goal x']
      .map((CommandLine) => ({ name: 'run_command', args: { CommandLine } })),
  ]) {
    saveTranscript('active', 5_000, [call]);
    assertScoped();
  }
  saveTranscript('active', 5_000);
  const runDir = join(sessionsDir, 'runs', 'a'.repeat(32));
  mkdirSync(runDir, { recursive: true });
  const saveRun = (createdAt) => writeFileSync(join(runDir, 'state.json'), JSON.stringify({
    host_conversation_id: 'active', created_at: createdAt,
  }));
  saveRun(old);
  const fallback = read();
  assert.equal(fallback.scope, 'all_sessions');
  assert.equal(fallback.sources.skipped_non_gempt_sessions, 0);
  assert.equal(fallback.actual_gpt_share, 1.2);
  saveRun(recent);
  assertScoped();
});

test('token-ratio includes native Swarm workers by the opening board message from an active coordinator', async (t) => {
  const { readTokenRatio } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ratio-swarm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brainDir = join(dir, 'brain');
  const sessionsDir = join(dir, 'sessions');
  const nowMs = Date.now();
  const recent = new Date(nowMs - 30_000).toISOString();
  const old = new Date(nowMs - 48 * 3600_000).toISOString();
  const notice = (sender) => ({
    type: 'SYSTEM_MESSAGE', created_at: old,
    content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T00:00:00Z sender=' + sender
      + ' priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #2\n</SYSTEM_MESSAGE>',
  });
  const planner = (toolCalls, created_at = recent) => ({
    type: 'PLANNER_RESPONSE', created_at, model: 'gemini-4-neon-high', input_tokens: 100, output_tokens: 10,
    tool_calls: toolCalls,
  });
  const saveTranscript = (id, ...records) => {
    const logs = join(brainDir, id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  };
  const native = planner([{ name: 'read_board' }, { name: 'post_message' }]);
  const shell = (CommandLine) => planner([{ name: 'run_command', args: { CommandLine } }]);
  saveTranscript('a-linked-worker', notice('z-coordinator'), native);
  saveTranscript('b-fake-opening', shell('echo "gempt run --goal x"'), notice('z-coordinator'));
  saveTranscript('c-inactive-parent', notice('inactive'), shell('git status'));
  saveTranscript('z-coordinator', shell('gempt run --goal x'));
  const read = () => readTokenRatio({ brainDir, sessionsDir, magpieConfigDir: '', nowMs });
  const both = read();
  assert.equal(both.scope, 'gempt_active_sessions');
  assert.equal(both.gemini.work, 300);
  assert.equal(both.sources.excluded_sessions, 0);
  assert.equal(both.sources.skipped_non_gempt_sessions, 2);

  saveTranscript('z-coordinator', { ...shell('gempt run --goal x'), created_at: old });
  const other = read();
  assert.equal(other.scope, 'all_sessions');
  assert.equal(other.sources.excluded_sessions, 1);
  const runDir = join(sessionsDir, 'runs', 'a'.repeat(32));
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'state.json'), JSON.stringify({ host_conversation_id: 'z-coordinator', created_at: recent }));
  const byRun = read();
  assert.equal(byRun.scope, 'gempt_active_sessions');
  assert.equal(byRun.gemini.work, 150);
  assert.equal(byRun.sources.skipped_non_gempt_sessions, 2);
});

test('backend discovery uses overrides, PATH and installed MCP configuration', () => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-paths-'));
  const keys = ['PATH', 'MAGPIE_BIN', 'PYTHON_BIN'];
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    const bin = join(root, 'bin');
    const win = process.platform === 'win32';
    const python = join(bin, win ? 'python.exe' : 'python3');
    const magpie = join(bin, win ? 'magpie.com' : 'magpie');
    const override = join(root, 'custom-magpie');
    mkdirSync(bin);
    for (const path of [python, magpie, override]) {
      writeFileSync(path, '');
      chmodSync(path, 0o755);
    }
    process.env.PATH = [bin, before.PATH].filter(Boolean).join(delimiter);
    process.env.MAGPIE_BIN = override;
    process.env.PYTHON_BIN = python;
    assert.equal(findMagpieCli(magpie), magpie);
    assert.equal(findMagpieCli(), override);
    assert.equal(buildMcpSnippet({ antigravityPluginDir: root }).config.mcpServers.gempt.command, process.execPath);
    delete process.env.MAGPIE_BIN;
    delete process.env.PYTHON_BIN;
    assert.equal(findMagpieCli(), magpie);
    assert.deepEqual(buildMcpSnippet({ antigravityPluginDir: root }).config.mcpServers.gempt,
      { command: process.execPath, args: [join(REPO_ROOT, 'core', 'mcp-server.mjs')] });

    const runtime = join(root, 'runtime', 'gempt');
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, 'mcp_server.py'), '');
    const config = { mcpServers: { gempt: { command: 'installed-python', args: ['-m', 'gempt.mcp_server'] } } };
    writeFileSync(join(root, 'mcp_config.json'), JSON.stringify(config));
    assert.deepEqual(buildMcpSnippet({ antigravityPluginDir: root }).config, config);
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('installed MCP snippets redact unlisted env values without modifying the config file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-mcp-redaction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime', 'gempt');
  const path = join(root, 'mcp_config.json');
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, 'mcp_server.py'), '');
  const safe = { PYTHONPATH: '/runtime', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
    LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', GEMPT_CONFIG: '/config/gempt.json' };
  const installed = JSON.stringify({ mcpServers: {
    gempt: { command: 'python', env: { ...safe, OPENAI_API_KEY: 'test-secret-one' } },
    other: { command: 'node', env: { CUSTOM_TOKEN: 'test-secret-two' } },
  } });
  writeFileSync(path, installed);
  const snippet = buildMcpSnippet({ antigravityPluginDir: root });
  assert.deepEqual(snippet.config.mcpServers.gempt.env, { ...safe, OPENAI_API_KEY: '[REDACTED]' });
  assert.deepEqual(snippet.config.mcpServers.other.env, { CUSTOM_TOKEN: '[REDACTED]' });
  assert.deepEqual(JSON.parse(snippet.json), snippet.config);
  assert.doesNotMatch(snippet.json, /test-secret-/);
  assert.equal(readFileSync(path, 'utf-8'), installed);
});

test('backend readState exposes multi-client state, gateway models, MCP snippet, and api_fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-magpie-backend-'));
  const magpie = await startMockMagpie();
  try {
    const cfgPath = join(dir, 'config.json');
    const sessDir = join(dir, 'sessions');
    const magpieDir = join(dir, 'magpie-cfg');
    const agyDir = join(dir, 'agy-plugin');
    mkdirSync(join(sessDir, 'runs', 'a'.repeat(32)), { recursive: true });
    mkdirSync(magpieDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        magpie: { base_url: magpie.url, api_key: 'sk-super-secret-value' },
        codex: { default_sandbox: 'workspace-write' },
        routing_policy: {
          default_tier: 'opus',
          failover_mode: 'api_fallback',
          excluded_models: ['gemini-4-argon'],
        },
        tiers: {
          sonnet: { consult_model: 'codex/gpt-6.2-sol', fallback_models: ['openai/gpt-6.1-sol'], reasoning_effort: 'medium' },
          opus: { consult_model: 'codex/gpt-6.2-sol', escalate_model: 'codex/gpt-6.2-astra', escalate_effort_threshold: 'xhigh', fallback_models: ['openai/gpt-6.1-sol'], reasoning_effort: 'high' },
          fable: { consult_model: 'codex/gpt-6.2-astra', fallback_models: ['openai/gpt-6-astra'], reasoning_effort: 'xhigh' },
        },
        utility: { model: 'auto/deepseek-v4.1-flash' },
      }),
      'utf-8',
    );

    writeFileSync(join(magpieDir, 'applied.json'), JSON.stringify({ zcode: {}, claude: {}, codex: {} }), 'utf-8');
    writeFileSync(
      join(magpieDir, 'library.json'),
      JSON.stringify({
        mcp: [{ name: 'gempt', url: 'http://127.0.0.1:3425/mcp/magpie/tools/gempt', plugin: 'gempt', agents: ['zcode', 'claude'] }],
      }),
      'utf-8',
    );
    writeFileSync(
      join(magpieDir, 'plugin-tools.json'),
      JSON.stringify({ gempt: ['run', 'ask', 'ctl'] }),
      'utf-8',
    );
    writeFileSync(
      join(sessDir, 'consult-20261119-demo.json'),
      JSON.stringify({
        session_id: 'consult-20261119-demo',
        mode: 'consult',
        tier: 'opus',
        model: 'codex/gpt-6.2-sol',
        cwd: join(dir, 'repo'),
        turns: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
      }),
      'utf-8',
    );

    writeFileSync(
      join(sessDir, 'runs', 'a'.repeat(32), 'state.json'),
      JSON.stringify({
        run_id: 'a'.repeat(32),
        state: 'finished',
        cwd: join(dir, 'repo'),
        result: { tier: 'sonnet', model: 'codex/gpt-6.2-sol', verification: { status: 'passed' } },
      }),
      'utf-8',
    );

    const state = await readState({
      configPath: cfgPath,
      sessionsDir: sessDir,
      magpieConfigDir: magpieDir,
      antigravityPluginDir: agyDir,
      probeTimeoutMs: 2000,
    });
    assert.equal(state.configured, true);
    assert.equal(state.features.api_fallback, true);
    assert.equal(state.subscription.connected, true);
    assert.equal(state.api_fallback.available, true);
    assert.equal(state.api_fallback.openai_count, 2);
    assert.equal(state.clients.antigravity_installed, false);
    assert.equal(state.clients.magpie_mcp_registered, true);
    assert.equal(state.clients.native_tools_registered, true);
    assert.deepEqual(state.clients.native_tools_agents, ['ZCode', 'Claude Code']);
    assert.deepEqual(state.clients.native_tools_list, ['gempt_run', 'gempt_ask', 'gempt_ctl']);
    assert.deepEqual(state.clients.external_clients, ['ZCode', 'Claude Code', 'Codex CLI']);
    assert.equal(state.tools.enabled, true);
    assert.equal(state.tools.exec_enabled, false);
    assert.match(state.rules_snippet, /gpt_run/);
    assert.match(state.rules_snippet, /gpt_ask/);
    assert.match(state.rules_snippet, /gpt_ctl/);
    assert.ok(state.rules_snippet.trim().split(/\r?\n/).length <= 8);

    assert.equal(state.mcp_snippet.config.mcpServers.gempt.args[0], join(REPO_ROOT, 'core', 'mcp-server.mjs'));
    assert.equal(state.default_tier, 'opus');
    assert.equal(state.failover_mode, 'api_fallback');
    assert.equal(state.magpie.reachable, true);
    assert.equal(state.magpie.total_models, 9);
    assert.ok(state.magpie.models.includes('group/custom-worker'));
    assert.equal(state.recent_sessions.length, 1);
    assert.equal(state.recent_runs.length, 1);
    assert.equal(JSON.stringify(state).includes('sk-super-secret-value'), false);

    assert.equal(setDefaultTier('chore', { configPath: cfgPath }).status, 400);
    assert.equal(setDefaultTier('sonnet', { configPath: join(dir, 'missing.json') }).status, 404);
    assert.equal(setDefaultSandbox('invalid', { configPath: cfgPath }).status, 400);

    const tierOk = setDefaultTier('fable', { configPath: cfgPath });
    assert.equal(tierOk.ok, true);
    const sbxOk = setDefaultSandbox('danger-full-access', { configPath: cfgPath });
    assert.equal(sbxOk.ok, true);

    const saved = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    assert.equal(saved.routing_policy.default_tier, 'fable');
    assert.equal(saved.codex.default_sandbox, 'danger-full-access');
    assert.equal(saved.magpie.api_key, 'sk-super-secret-value');
  } finally {
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('page server preserves custom tier model IDs through failover and forwards them in MCP consultations', async () => {
  const dir = resolvePath(mkdtempSync(join(tmpdir(), 'gempt-magpie-srv-')));
  const magpie = await startMockMagpie();
  const cfgPath = join(dir, 'config.json');
  const magpieDir = join(dir, 'magpie-cfg');
  mkdirSync(magpieDir, { recursive: true });

  const initialConfig = {
    version: 1,
    magpie: { base_url: magpie.url, api_key: 'sk-keep-me' },
    codex: { default_sandbox: 'danger-full-access' },
    routing_policy: {
      default_tier: 'opus',
      failover_mode: 'api_fallback',
      excluded_models: ['gemini-4-argon'],
    },
    tiers: {
      sonnet: {
        consult_model: 'group/custom-consult',
        exec_model: 'group/custom-worker',
        reasoning_effort: 'medium',
        api_mode: 'responses',
        fallback_models: ['openai/gpt-6.1-sol'],
      },
      opus: {
        consult_model: 'group/custom-consult',
        exec_model: 'group/custom-worker',
        escalate_model: 'codex/gpt-6.2-astra',
        escalate_effort_threshold: 'high',
        reasoning_effort: 'medium',
        api_mode: 'responses',
        fallback_models: ['openai/gpt-6.1-sol'],
      },
      fable: {
        consult_model: 'codex/gpt-6.2-astra',
        exec_model: 'codex/gpt-6.2-astra',
        reasoning_effort: 'high',
        api_mode: 'responses',
        fallback_models: ['openai/gpt-6-astra'],
      },
    },
    utility: { model: 'auto/deepseek-v4.1-flash', api_mode: 'chat' },
  };
  writeFileSync(cfgPath, JSON.stringify(initialConfig, null, 2), 'utf-8');

  const svc = await startServer({
    port: 0,
    configPath: cfgPath,
    sessionsDir: join(dir, 'sessions'),
    magpieConfigDir: magpieDir,
    antigravityPluginDir: join(dir, 'missing-agy'),
    agyBinDir: join(dir, 'bin'),
    mcpToolsEnabled: false,
  });
  const origin = `http://127.0.0.1:${svc.port}`;

  try {
    const opaque = { Origin: 'null' };
    const pingRes = await fetch(`${origin}/api/ping`, { headers: opaque });
    assert.equal(pingRes.status, 200);
    assert.equal(pingRes.headers.get('access-control-allow-origin'), null);

    const badHost = await rawHttpGet({ port: svc.port, path: '/api/ping', headers: { Host: 'evil.example:3498' } });
    assert.equal(badHost.status, 403);
    const badOrigin = await rawHttpGet({ port: svc.port, path: '/api/ping', headers: { Origin: 'http://evil.example' } });
    assert.equal(badOrigin.status, 403);
    const badFetchMode = await fetch(`${origin}/`, { headers: { 'sec-fetch-mode': 'cors' } });
    assert.equal(badFetchMode.status, 403);
    for (const path of ['/api/state', '/api/requests']) {
      const unauth = await fetch(`${origin}${path}`, { headers: opaque });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.headers.get('access-control-allow-origin'), null);
    }
    for (const path of ['/app.js']) {
      const publicModule = await fetch(`${origin}${path}`, { headers: opaque });
      assert.equal(publicModule.status, 200);
      assert.equal(publicModule.headers.get('access-control-allow-origin'), 'null');
      assert.doesNotMatch(await publicModule.text(), /<meta name="gempt-key"/);
    }
    const preflight = await fetch(`${origin}/api/state`, { method: 'OPTIONS', headers: opaque });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');

    const pageRes = await rawHttpGet({ port: svc.port, path: '/', headers: { 'sec-fetch-mode': 'navigate' } });
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.text, /<meta name="color-scheme" content="light dark">/);
    assert.match(pageRes.text, /id="effort-control-group"/);
    const key = pageRes.text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
    const installUrl = `${origin}/api/install-agy`;
    assert.equal((await fetch(installUrl, { method: 'POST' })).status, 401);
    assert.equal((await fetch(installUrl, { method: 'POST', headers: { ...opaque, 'x-gempt-key': key } })).status, 403);
    const installation = await fetch(installUrl, { method: 'POST', headers: { origin, 'x-gempt-key': key } });
    assert.equal(installation.status, 200);
    const installed = await installation.json();
    assert.equal(installed.plugin_dir, join(dir, 'missing-agy'));
    assert.equal(installed.mcp_config.mcpServers.gempt.command, process.execPath);
    assert.ok(existsSync(join(dir, 'bin', 'gempt-wait.mjs')));
    const disabledStateRes = await fetch(`${origin}/api/state`, { headers: { ...opaque, 'x-gempt-key': key } });
    assert.equal(disabledStateRes.status, 200);
    assert.equal(disabledStateRes.headers.get('access-control-allow-origin'), 'null');
    assert.equal((await disabledStateRes.json()).tools.enabled, false);
    writeFileSync(join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'github:Tesla-SHT/gempt', options: { mcpTools: false } }],
    }));
    const directState = await readState({ configPath: cfgPath, sessionsDir: join(dir, 'sessions'),
      magpieConfigDir: magpieDir, antigravityPluginDir: join(dir, 'missing-agy') });
    assert.equal(directState.tools.enabled, false);

    // Switch api_fallback -> subscription_only
    const toSubRes = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ failover_mode: 'subscription_only', default_sandbox: 'workspace-write' }),
    });
    assert.equal(toSubRes.status, 200);
    const toSubJson = await toSubRes.json();
    assert.equal(toSubJson.failover_mode, 'subscription_only');
    assert.equal(toSubJson.default_sandbox, 'workspace-write');

    const subCfg = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    assert.equal(subCfg.routing_policy.failover_mode, 'subscription_only');
    assert.equal(subCfg.codex.default_sandbox, 'workspace-write');
    assert.equal(subCfg.tiers.sonnet.consult_model, 'codex/gpt-6.2-sol');
    assert.equal(subCfg.tiers.opus.consult_model, 'codex/gpt-6.2-sol');
    assert.equal(subCfg.tiers.opus.escalate_model, 'codex/gpt-6.2-astra');
    assert.equal(subCfg.tiers.fable.consult_model, 'codex/gpt-6.2-astra');
    assert.deepEqual(subCfg.tiers.opus.fallback_models, []);
    assert.ok(subCfg.routing_policy.api_fallback_snapshot);

    const { ask } = createGemptTools({ configPath: cfgPath, sessionsDir: join(dir, 'sessions') });
    await ask.execute({ goal: 'Check the active subscription tier.', tier: 'fable' });
    assert.equal(magpie.requests.at(-1).body.model, 'codex/gpt-6.2-astra');

    // Restore subscription_only -> api_fallback losslessly
    const toApiRes = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ failover_mode: 'api_fallback' }),
    });
    assert.equal(toApiRes.status, 200);

    const restored = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    assert.equal(restored.routing_policy.failover_mode, 'api_fallback');
    assert.equal(restored.routing_policy.api_fallback_snapshot, undefined);
    assert.equal(restored.tiers.opus.consult_model, 'group/custom-consult');
    assert.equal(restored.tiers.opus.exec_model, 'group/custom-worker');
    assert.deepEqual(restored.tiers.opus.fallback_models, ['openai/gpt-6.1-sol']);
    assert.equal(restored.magpie.api_key, 'sk-keep-me');
    await ask.execute({ goal: 'Check the custom consult model.', tier: 'sonnet' });
    assert.equal(magpie.requests.at(-1).body.model, 'group/custom-consult');

    const postAutoOn = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ auto_effort: true }),
    });
    assert.equal(postAutoOn.status, 200);
    assert.equal((await postAutoOn.json()).auto_effort, true);

    const postEffortSet = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ auto_effort: false, tier_effort: 'xhigh', tier: 'opus' }),
    });
    assert.equal(postEffortSet.status, 200);
    const effSetJson = await postEffortSet.json();
    assert.equal(effSetJson.auto_effort, false);
    assert.equal(effSetJson.reasoning_effort, 'xhigh');

    const mcpEffort = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ mcp_effort: 'high' }),
    });
    assert.equal(mcpEffort.status, 200);
    assert.equal((await mcpEffort.json()).mcp_effort, 'high');
    const defaultPairing = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ pairing: { family: 'hydrogen', model: 'default' } }),
    });
    assert.equal(defaultPairing.status, 200);
    const pairedReceipt = await ask.execute({ goal: 'Check the default subscription model.', gemini_family: 'hydrogen' });
    assert.equal(pairedReceipt.tier, 'paired:hydrogen');
    assert.equal(pairedReceipt.reasoning_effort, 'high');
    assert.equal(magpie.requests.at(-1).body.model, 'codex/gpt-6.2-sol');
    assert.equal(magpie.requests.at(-1).body.reasoning.effort, 'high');

    const postUltraRejected = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ tier_effort: 'ultra', tier: 'opus' }),
    });
    assert.equal(postUltraRejected.status, 400);

    const postAstraLowRejected = await fetch(`${origin}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
      body: JSON.stringify({ tier_effort: 'low', tier: 'fable' }),
    });
    assert.equal(postAstraLowRejected.status, 400);

    for (const field of ['work_split', 'swarm_split']) {
      const response = await fetch(`${origin}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key },
        body: JSON.stringify({ [field]: 'gemini_first' }),
      });
      assert.equal(response.status, field === 'work_split' ? 200 : 400);
    }
    const stateRes = await fetch(`${origin}/api/state`, {
      headers: { 'x-gempt-key': key },
    });
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.work_split, 'assist');
    assert.equal(stateJson.swarm_split, undefined);
    assert.deepEqual(Object.keys(stateJson.work_profiles), ['gemini', 'assist', 'copilot', 'balanced', 'delegate', 'autopilot']);
    assert.equal(stateJson.auto_effort, false);
    assert.equal(stateJson.mcp_effort, 'high');
    assert.equal(stateJson.pairings.hydrogen, 'default');
    assert.equal(stateJson.mcp_default_model, 'codex/gpt-6.2-sol');
    assert.equal(stateJson.tiers.find((t) => t.id === 'opus').reasoning_effort, 'xhigh');
  } finally {
    await svc.close();
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fresh subscription_only auto-discovers openai/* backup when switching to api_fallback, or rejects when absent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-magpie-autoapi-'));
  const prevMagpieAddr = process.env.MAGPIE_ADDR;

  // Case 1: With openai/* present -> init then toggle to api_fallback populates fallbacks.
  const magpieWithApi = await startMockMagpie();
  const cfgPath1 = join(dir, 'cfg-with-api.json');
  process.env.MAGPIE_ADDR = magpieWithApi.url;
  const svc1 = await startServer({ port: 0, configPath: cfgPath1, sessionsDir: join(dir, 'sess1') });

  // Case 2: Without openai/* -> switching to api_fallback returns 400.
  const magpieSubOnly = await startMockMagpie([{ id: 'codex/gpt-6.2-sol', owned_by: 'codex' }, { id: 'codex/gpt-6.2-astra', owned_by: 'codex' }]);
  const cfgPath2 = join(dir, 'cfg-sub-only.json');
  writeFileSync(
    cfgPath2,
    JSON.stringify({
      version: 1,
      magpie: { base_url: magpieSubOnly.url },
      routing_policy: { default_tier: 'sonnet', failover_mode: 'subscription_only' },
      tiers: {
        sonnet: { consult_model: 'codex/gpt-6.2-sol', exec_model: 'codex/gpt-6.2-sol' },
        opus: { consult_model: 'codex/gpt-6.2-sol', exec_model: 'codex/gpt-6.2-sol', escalate_model: 'codex/gpt-6.2-astra' },
        fable: { consult_model: 'codex/gpt-6.2-astra', exec_model: 'codex/gpt-6.2-astra' },
      },
    }),
    'utf-8',
  );
  const svc2 = await startServer({ port: 0, configPath: cfgPath2, sessionsDir: join(dir, 'sess2') });

  try {
    const key1 = (await rawHttpGet({ port: svc1.port, path: '/', headers: { 'sec-fetch-mode': 'navigate' } }))
      .text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
    const initRes = await fetch(`http://127.0.0.1:${svc1.port}/api/init`, {
      method: 'POST',
      headers: { Origin: 'null', 'x-gempt-key': key1 },
    });
    assert.equal(initRes.status, 200);

    const enableApi = await fetch(`http://127.0.0.1:${svc1.port}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key1 },
      body: JSON.stringify({ failover_mode: 'api_fallback' }),
    });
    assert.equal(enableApi.status, 200);
    const updated1 = JSON.parse(readFileSync(cfgPath1, 'utf-8'));
    assert.equal(updated1.routing_policy.failover_mode, 'api_fallback');
    assert.deepEqual(updated1.tiers.sonnet.fallback_models, ['openai/gpt-6.1-sol']);
    assert.deepEqual(updated1.tiers.fable.fallback_models, ['openai/gpt-6-astra']);

    const key2 = (await rawHttpGet({ port: svc2.port, path: '/', headers: { 'sec-fetch-mode': 'navigate' } }))
      .text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
    const rejectApi = await fetch(`http://127.0.0.1:${svc2.port}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null', 'x-gempt-key': key2 },
      body: JSON.stringify({ failover_mode: 'api_fallback' }),
    });
    assert.equal(rejectApi.status, 400);
  } finally {
    if (prevMagpieAddr === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = prevMagpieAddr;
    await svc1.close();
    await svc2.close();
    await magpieWithApi.close();
    await magpieSubOnly.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Magpie state and settings round-trip concurrency independently of work split and effort', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-concurrency-settings-'));
  const magpie = await startMockMagpie([{ id: 'codex/gpt-6.2-sol', owned_by: 'codex' }]);
  t.after(async () => {
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const configPath = join(dir, 'config.json');
  const options = { configPath, sessionsDir: join(dir, 'sessions'), magpieConfigDir: dir };
  const routingPolicy = {
    work_split: 'gemini',
    mcp_effort: 'high',
    auto_effort: true,
    pairings: { hydrogen: 'codex/gpt-6.2-sol' },
    excluded_models: ['other/model'],
  };
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: magpie.url }, routing_policy: routingPolicy }));

  const state = await readState(options);
  const overview = await readOverview(options);
  assert.equal(state.concurrency, 'auto');
  assert.equal(overview.concurrency, 'auto');
  assert.deepEqual(Object.keys(state.concurrency_profiles), ['solo', 'auto', 'parallel']);
  assert.deepEqual(overview.concurrency_profiles, state.concurrency_profiles);

  const savedPolicy = () => JSON.parse(readFileSync(configPath, 'utf8')).routing_policy;
  for (const concurrency of ['solo', 'auto', 'parallel']) {
    assert.equal((await updateSettings({ concurrency }, options)).ok, true);
    assert.deepEqual(savedPolicy(), { ...routingPolicy, concurrency });
    assert.equal((await readOverview(options)).concurrency, concurrency);
  }
  assert.equal((await readState(options)).concurrency, 'parallel');

  assert.equal((await updateSettings({ routing_policy: { concurrency: 'solo' } }, options)).ok, true);
  assert.deepEqual(savedPolicy(), { ...routingPolicy, concurrency: 'solo' });
  const before = readFileSync(configPath, 'utf8');
  for (const concurrency of ['bogus', ' parallel ', 3, null]) {
    const flat = await updateSettings({ work_split: 'balanced', concurrency }, options);
    const nested = await updateSettings({ routing_policy: { concurrency } }, options);
    assert.equal(flat.status, 400);
    assert.equal(nested.status, 400);
    assert.equal(readFileSync(configPath, 'utf8'), before);
  }
});

test('Magpie subscription bootstrap defaults and preserves concurrency', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-concurrency-bootstrap-'));
  const magpie = await startMockMagpie([{ id: 'codex/gpt-6.2-sol', owned_by: 'codex' }]);
  t.after(async () => {
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, routing_policy, expected, expectedSplit] of [
    ['default', { work_split: 'balanced' }, 'auto', 'balanced'],
    ['existing', { work_split: 'gpt', concurrency: 'parallel' }, 'parallel', 'delegate'],
  ]) {
    const configPath = join(dir, `${name}.json`);
    writeFileSync(configPath, JSON.stringify({ magpie: { base_url: magpie.url }, routing_policy }));
    const result = await initSubscriptionConfig({ configPath });
    assert.equal(result.ok, true, result.error);
    const saved = JSON.parse(readFileSync(configPath, 'utf8')).routing_policy;
    assert.equal(saved.concurrency, expected);
    assert.equal(saved.work_split, expectedSplit);
  }
});

test('settings batch validates atomically and failover preserves changes made during the gateway probe', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-settings-'));
  const configPath = join(dir, 'config.json');
  let probeStarted, releaseProbe;
  const probing = new Promise((resolve) => { probeStarted = resolve; });
  const allowProbe = new Promise((resolve) => { releaseProbe = resolve; });
  let requests = 0;
  const magpie = http.createServer(async (_req, res) => {
    requests++;
    probeStarted();
    await allowProbe;
    res.end(JSON.stringify({ data: [{ id: 'codex/gpt-6.2-sol' }, { id: 'openai/gpt-6.1-sol' }] }));
  });
  await new Promise((resolve) => magpie.listen(0, '127.0.0.1', resolve));
  const original = JSON.stringify({ magpie: { base_url: `http://127.0.0.1:${magpie.address().port}` },
    codex: { default_sandbox: 'workspace-write' }, routing_policy: { failover_mode: 'subscription_only' } });
  writeFileSync(configPath, original);
  const svc = await startServer({ port: 0, configPath, sessionsDir: join(dir, 'sessions'), probeTimeoutMs: 5000 });
  t.after(async () => {
    releaseProbe();
    await svc.close();
    await new Promise((resolve) => magpie.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const key = (await rawHttpGet({ port: svc.port, path: '/' })).text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
  const post = (body) => fetch(`http://127.0.0.1:${svc.port}/api/settings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-gempt-key': key }, body: JSON.stringify(body),
  });
  for (const invalid of [{ failover_mode: 'wrong' }, { mcp_effort: 'ultra' }, { auto_effort: 'true' },
    { pairing: { family: 'bogus', model: 'default' } }, { work_split: 'invalid' },
    { tier: 'fable', tier_effort: 'low' }, { unknown: 1 }]) {
    assert.equal((await post({ default_sandbox: 'read-only', ...invalid })).status, 400);
    assert.equal(readFileSync(configPath, 'utf8'), original);
  }
  assert.equal((await post({ default_sandbox: ['read-only'], work_split: 'balanced' })).status, 400);
  assert.equal((await post({ failover_mode: 'api_fallback', mcp_effort: 'ultra' })).status, 400);
  assert.equal(requests, 0);

  const toggle = post({ failover_mode: 'api_fallback', default_sandbox: 'read-only', mcp_effort: 'high' });
  try {
    await Promise.race([probing, toggle.then((response) => assert.fail(`Failover returned ${response.status} before probing`))]);
    assert.equal(readFileSync(configPath, 'utf8'), original);
    assert.equal((await post({ pairing: { family: 'hydrogen', model: 'group/custom-worker' }, work_split: 'balanced' })).status, 200);
  } finally {
    releaseProbe();
  }
  assert.equal((await toggle).status, 200);
  const saved = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(saved.codex.default_sandbox, 'read-only');
  assert.equal(saved.routing_policy.mcp_effort, 'high');
  assert.equal(saved.routing_policy.failover_mode, 'api_fallback');
  assert.equal(saved.routing_policy.pairings.hydrogen, 'group/custom-worker');
  assert.equal(saved.routing_policy.work_split, 'balanced');
});

test('authenticated iframe routing settings persist while Codex app-server fails to start', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-routing-settings-'));
  const configPath = join(dir, 'config.json');
  const magpieConfigDir = join(dir, 'magpie');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(configPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:1' },
    codex: { cli_path: codexFixture },
    routing_policy: { default_tier: 'sonnet', mcp_effort: 'xhigh', pairings: { hydrogen: 'codex/gpt-6.2-astra' } },
  }));
  const error = "ENOEXEC: unknown error, posix_spawn '/fixture/codex'";
  const svc = await startServer({
    port: 0, configPath, magpieConfigDir, sessionsDir: join(dir, 'sessions'), manageAppServer: true,
    appServerOptions: {
      env: { ...process.env, GEMPT_APP_SERVER_STATE: join(dir, 'app-server.json') },
      spawnProcess() { throw Object.assign(new Error(error), { code: 'ENOEXEC' }); },
      backoffMs: [],
    },
  });
  try {
    await svc.appServer.ensureRunning();
    assert.equal(svc.appServer.getStatus().error, error);
    const origin = `http://127.0.0.1:${svc.port}`;
    const page = await rawHttpGet({ port: svc.port, path: '/' });
    assert.equal(page.status, 200);
    const key = page.text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
    const headers = { Origin: 'null', 'Content-Type': 'application/json', 'x-gempt-key': key };
    const post = (route, body, requestHeaders = headers) => fetch(origin + '/api/' + route, {
      method: 'POST', headers: requestHeaders, body: JSON.stringify(body),
    });
    for (const [route, body] of [
      ['settings', { auto_effort: false, mcp_effort: 'high', pairing: { family: 'hydrogen', model: 'default' } }],
      ['tier', { tier: 'opus' }],
    ]) {
      assert.equal((await post(route, body, { ...headers, 'x-gempt-key': 'wrong' })).status, 401);
      assert.equal((await post(route, body, { ...headers, Origin: 'https://example.invalid' })).status, 403);
      const response = await post(route, body);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), 'null');
      assert.equal((await response.json()).ok, true);
    }
    for (const route of ['live/steer', 'live/interrupt', 'live/reply', 'swarm/post', 'swarm/action', 'swarm/feedback',
      'app-server/restart', `runs/${'a'.repeat(32)}/interrupt`, 'install-agy']) {
      const unauthorized = await post(route, {}, { Origin: 'null', 'Content-Type': 'application/json' });
      assert.equal(unauthorized.status, 401, route);
      const opaque = await post(route, { settingsKey: key, sidecarWriteAuthorized: true });
      assert.equal(opaque.status, 403, route);
      assert.deepEqual(await opaque.json(), { error: 'invalid origin' }, route);
      assert.equal((await post(route, {}, { ...headers, Origin: 'https://example.invalid' })).status, 403, route);
    }
    const { configured, app_server, default_tier, mcp_effort, auto_effort, pairings, tiers } =
      await (await fetch(origin + '/api/overview', { headers })).json();
    assert.equal(configured, true);
    assert.equal(app_server.running, false);
    assert.equal(app_server.healthy, false);
    assert.equal(app_server.error, error);
    assert.equal(default_tier, 'opus');
    assert.equal(tiers.find(({ active }) => active).id, 'opus');
    assert.equal(mcp_effort, 'high');
    assert.equal(auto_effort, false);
    assert.equal(pairings.hydrogen, 'default');
  } finally {
    await svc.close();
  }
});

test('history API paginates GemPT dispatches, correlates exec receipts and returns full transcripts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-activity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionsDir = join(dir, 'sessions');
  const magpieConfigDir = join(dir, 'magpie');
  mkdirSync(sessionsDir);
  mkdirSync(magpieConfigDir);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: 'http://127.0.0.1:1' } }));
  const saveSession = (id, session) => writeFileSync(join(sessionsDir, `${id}.json`), JSON.stringify({ session_id: id, ...session }));
  const saveRun = (id, run) => {
    const runDir = join(sessionsDir, 'runs', id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'state.json'), JSON.stringify({ run_id: id, ...run }));
  };
  const alpha = join(dir, 'project alpha');
  const beta = join(dir, '项目 beta');
  const stamp = (day) => `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`;
  const consult = 'consult-dispatch';
  const exec = 'exec-dispatch';
  const linked = 'a'.repeat(32);
  const legacyNative = 'b'.repeat(32);
  const runOnly = 'c'.repeat(32);
  const failed = 'd'.repeat(32);
  const expired = 'e'.repeat(32);
  const queued = 'f'.repeat(32);
  const running = '1'.repeat(32);
  const resumed = '2'.repeat(32);
  const saving = '3'.repeat(32);
  const rawReply = '<img src=x> second reply';
  saveSession(consult, {
    mode: 'consult', cwd: alpha, tier: 'opus', model: 'codex/beta',
    created_at: stamp(1), updated_at: stamp(7),
    turns: [
      { role: 'user', content: '## Goal\nfirst goal\n\n## Context\nfull context' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'followup' },
      { role: 'assistant', content: rawReply },
    ],
    turn_details: {
      1: { tier: 'sonnet', model: 'codex/alpha', reasoning_effort: 'medium', timestamp: stamp(1),
        elapsed_sec: 1.5, usage: { prompt_tokens: 40, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 8 } } },
      2: { reasoning_effort: 'high', timestamp: stamp(7), attempted_models: ['codex/alpha', 'codex/beta'],
        elapsed_sec: 3, usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } },
    },
  });
  saveSession('consult-legacy', {
    updated_at: '2026-11-08T18:00:00+0800',
    turns: [{ role: 'user', content: 'historic question' }, { role: 'assistant', content: 'historic answer' }],
  });
  const command = { command: 'node --test', exit_code: 0, output: 'PASS' };
  saveSession(exec, {
    mode: 'exec', cwd: beta, title: '  解析器\n检查 ', tier: 'opus', model: 'codex/exec', updated_at: stamp(10),
    turns: [
      { goal: 'check parser', timestamp: stamp(2), elapsed_sec: 12, usage: { input_tokens: 120, output_tokens: 30 }, reply_preview: 'full exec' },
      { role: 'user', content: '## Goal\ncontinue work\n\n## Required Verification\nnode --check app.js' },
      { role: 'assistant', content: 'native response' },
      { goal: 'pending receipt', reply: 'already saved', timestamp: stamp(10), run_id: saving },
    ],
  });
  saveRun(linked, { state: 'finished', cwd: beta, finished_at: stamp(2), result: {
    session_id: exec, turns: 1, model: 'codex/exec', tier: 'sonnet', reasoning_effort: 'high',
    usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 30 }, elapsed_sec: 12,
    text: 'full exec response', verification: { requested: 'node --test', status: 'passed', checks: [command], commands: [command] },
  } });
  saveRun(legacyNative, { state: 'finished', cwd: beta, finished_at: stamp(9), result: {
    session_id: exec, elapsed_sec: 8, usage: { input_tokens: 50, output_tokens: 25 },
    text: '[mode=exec | tier=opus]\n\nnative response',
  } });
  saveRun(saving, { state: 'running', cwd: beta, created_at: stamp(10), title: ' 短任务名 ', goal: 'pending receipt' });
  saveRun(resumed, { state: 'failed', session_id: exec, cwd: beta, finished_at: stamp(11), goal: 'failed followup', error: 'worker stopped' });
  saveRun(runOnly, { state: 'finished', cwd: alpha, finished_at: stamp(12),
    result: { session_id: 'exec-orphan', turns: 3, text: 'receipt only', tier: 'fable' } });
  saveRun(failed, { state: 'failed', cwd: alpha, finished_at: stamp(13), goal: 'standalone failure', error: 'failed to start' });
  saveRun(expired, { state: 'running', deadline: 1, created_at: stamp(14), codex_thread_id: 'expired-thread', turn_id: 'expired-turn' });
  saveRun(queued, { state: 'queued', pid: process.pid, created_at: stamp(15) });
  saveRun(running, { state: 'running', started_at: stamp(16) });
  for (let i = 1; i <= 7; i += 1) {
    saveSession(`consult-filler-${i}`, {
      created_at: stamp(i), updated_at: stamp(i), turns: [{ goal: `filler ${i}`, reply: 'ok' }],
    });
  }
  saveSession('unrelated', { turns: [{ goal: 'not a dispatch' }] });
  saveSession('consult-invalid', { mode: 'exec', turns: [{ goal: 'invalid mode' }] });
  writeFileSync(join(sessionsDir, 'exec-broken.json'), '{');
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), JSON.stringify({
    req: 'group/custom-consult', served: 'codex/unrelated-model', status: 200, t: stamp(18), session: consult,
  }) + '\n');

  const svc = await startServer({ port: 0, configPath, sessionsDir, magpieConfigDir,
    antigravityPluginDir: join(dir, 'agy'), probeTimeoutMs: 50 });
  t.after(() => svc.close());
  const page = await rawHttpGet({ port: svc.port, path: '/' });
  const key = page.text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
  const headers = { 'x-gempt-key': key, Origin: 'null' };
  const get = (path, extra = {}) => rawHttpGet({ port: svc.port, path, headers: { ...headers, ...extra } });
  const json = async (path) => {
    const res = await get(path);
    assert.equal(res.status, 200, res.text);
    return JSON.parse(res.text);
  };
  const query = (path, options) => json(`${path}?${new URLSearchParams(options)}`);

  const all = await json('/api/requests?limit=100');
  assert.equal(all.total, 19);
  assert.equal(all.items.length, all.total);
  assert.deepEqual(all.items.slice(0, 3).map((r) => r.status), ['running', 'queued', 'outcome_unknown']);
  assert.equal(all.summary.total_tokens, 300);
  assert.equal(all.summary.failed, 2);
  assert.equal(all.summary.retried, 1);
  assert.deepEqual(all.facets.mode, [{ value: 'consult', count: 10 }, { value: 'exec', count: 9 }]);
  assert.equal(new Set(all.items.map((r) => r.id)).size, all.total);
  for (const id of [linked, legacyNative, saving]) {
    assert.equal(all.items.filter((r) => r.run_id === id).length, 1);
  }
  assert.equal(all.items.find((r) => r.run_id === saving).status, 'succeeded');
  assert.ok(all.items.every((r) => r.reply === undefined && r.prompt === undefined));
  const page2 = await json('/api/requests?limit=2&offset=2');
  assert.equal(page2.total, all.total);
  assert.deepEqual(page2.summary, all.summary);
  assert.deepEqual(page2.items, all.items.slice(2, 4));
  assert.deepEqual((await json('/api/requests?limit=0')).items, all.items.slice(0, 1));
  assert.equal((await json('/api/requests?limit=900&offset=500')).limit, 100);
  assert.equal((await json('/api/requests?offset=500')).items.length, 0);

  const filtered = await query('/api/requests', { search: 'CHECK PARSER', mode: 'exec', tier: 'sonnet',
    status: 'succeeded', workspace: beta });
  assert.deepEqual(filtered.items.map((r) => r.id), [`${exec}:1`]);
  assert.deepEqual(filtered.facets.workspace, [{ value: beta, count: 1 }]);
  assert.equal(filtered.summary.cache_read_tokens, 30);
  assert.equal((await json('/api/requests?status=retried')).total, 1);
  assert.equal((await json('/api/requests?q=unrelated-model')).total, 0);
  assert.equal((await json('/api/sessions?q=unrelated-model')).total, 0);
  const legacy = await json('/api/requests/consult-legacy%3A1');
  assert.equal(legacy.timestamp, stamp(8));
  assert.equal(legacy.elapsed_sec, null);
  assert.equal(legacy.usage.total_tokens, null);

  const detail = await json(`/api/requests/${encodeURIComponent(`${exec}:1`)}`);
  assert.equal(detail.title, '项目 beta · check parser');
  assert.equal(detail.reply, 'full exec response');
  assert.equal(detail.reply_is_preview, false);
  assert.equal(detail.run_id, linked);
  assert.equal(detail.elapsed_sec, 12);
  assert.equal(detail.usage.cache_hit_rate, .25);
  assert.deepEqual(detail.verification.checks, [command]);
  assert.deepEqual(detail.commands, [command]);
  const standalone = await json(`/api/requests/run-${failed}`);
  assert.equal(standalone.status, 'failed');
  assert.equal(standalone.goal, 'standalone failure');
  assert.equal(standalone.error, 'failed to start');

  const sessions = await json('/api/sessions?limit=2&offset=1');
  assert.equal(sessions.total, 11);
  assert.equal(sessions.summary.requests, 15);
  assert.equal(sessions.items.length, 2);
  assert.ok(sessions.items.every((row) => !('turns' in row)));
  const narrowed = await query('/api/sessions', { q: 'SECOND REPLY', mode: 'consult', tier: 'sonnet',
    model: 'codex/alpha', workspace: alpha });
  assert.deepEqual(narrowed.items.map((row) => row.id), [consult]);
  assert.equal(narrowed.items[0].title, 'project alpha · first goal');
  assert.equal(narrowed.items[0].turn_count, 2);
  assert.equal(narrowed.items[0].usage.total_tokens, 75);

  const transcript = await json(`/api/sessions/${consult}`);
  assert.equal(transcript.turns[0].prompt, '## Goal\nfirst goal\n\n## Context\nfull context');
  assert.equal(transcript.turns[1].reply, rawReply);
  assert.deepEqual(transcript.turns.map((row) => row.elapsed_sec), [1.5, 3]);
  assert.deepEqual(transcript.runs, []);
  const execSession = await json(`/api/sessions/${exec}`);
  assert.equal(execSession.title, '解析器 检查');
  assert.equal(readActiveRuns(sessionsDir).find((run) => run.run_id === saving).title, '短任务名');
  assert.equal(execSession.turn_count, 4);
  assert.deepEqual(execSession.turns.map((row) => [row.turn, row.run_id, row.status]), [
    [1, linked, 'succeeded'], [2, legacyNative, 'succeeded'], [3, saving, 'succeeded'], [null, resumed, 'failed'],
  ]);
  assert.equal(execSession.turns[1].verification.requested, 'node --check app.js');
  assert.equal(execSession.turns[1].reply, 'native response');
  assert.deepEqual(new Set(execSession.runs.map((row) => row.run_id)), new Set([linked, legacyNative, saving, resumed]));
  assert.equal((await json('/api/sessions/exec-orphan')).turns[0].run_id, runOnly);

  const state = await json('/api/state');
  assert.deepEqual(state.activity_totals, { requests: 19, sessions: 11, runs: 9 });
  assert.equal(state.recent_runs.length, 6);
  assert.ok(state.recent_sessions.length <= 6);
});

async function activityFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-history-parity-'));
  const sessionsDir = join(dir, 'sessions');
  const magpieConfigDir = join(dir, 'magpie');
  const configPath = join(dir, 'config.json');
  const usageFile = join(magpieConfigDir, 'usage.jsonl');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  mkdirSync(magpieConfigDir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file, data) => writeFileSync(file, JSON.stringify(data));
  const putLines = (file, rows) => writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return {
    usageFile,
    session: (id, data) => put(join(sessionsDir, `${id}.json`), { session_id: id, ...data }),
    run: (id, data, events) => {
      const directory = join(sessionsDir, 'runs', id);
      mkdirSync(directory);
      put(join(directory, 'state.json'), { run_id: id, ...data });
      const journal = join(directory, 'events.jsonl');
      putLines(journal, events);
      return journal;
    },
    ledger: (rows) => putLines(usageFile, rows),
    start: async (base_url = 'http://127.0.0.1:1') => {
      put(configPath, { magpie: { base_url } });
      const svc = await startServer({ port: 0, configPath, sessionsDir, magpieConfigDir });
      t.after(() => svc.close());
      const page = await rawHttpGet({ port: svc.port, path: '/' });
      const headers = { 'x-gempt-key': page.text.match(/<meta name="gempt-key" content="([^"]+)">/)[1], Origin: 'null' };
      const get = (path) => rawHttpGet({ port: svc.port, path, headers });
      const json = async (path) => {
        const res = await get(path);
        assert.equal(res.status, 200, res.text);
        return JSON.parse(res.text);
      };
      return { get, json, query: (kind, params) => json(`/api/${kind}?${new URLSearchParams(params)}`) };
    },
  };
}

test('gateway calls enrich GemPT turns one-to-many, isolate routes and reuse a growing ledger', async (t) => {
  const f = await activityFixture(t);
  const stamp = (second) => new Date(Date.UTC(2026, 9, 15, 12, 0, second)).toISOString();
  const model = 'group/custom-worker';
  const thread = 'codex-thread-test';
  f.session('exec-gateway', { mode: 'exec', model, codex_thread_id: thread, turns: [
    { goal: 'first turn', timestamp: stamp(20), elapsed_sec: 10 },
    { goal: 'second turn', timestamp: stamp(40), elapsed_sec: 10 },
  ] });
  f.session('consult-gateway', { mode: 'consult', model, turns: [
    { goal: 'primary consult', timestamp: stamp(50), elapsed_sec: 5, response_id: 'resp-consult' },
    { goal: 'legacy consult', timestamp: stamp(57), elapsed_sec: 4, usage: { input_tokens: 120, output_tokens: 12 } },
  ] });
  const base = { agent: 'gempt', req: model, model: 'sent-actual', served: 'served-actual',
    provider: 'codex', providerAccount: 'one', ep: '/v1/responses', status: 200 };
  const row = (route_id, time, extra) => ({ ...base, route_id, t: stamp(time), ...extra });
  const first = row(1001, 13, { session: thread, native_session: thread, in: 80, out: 15, reasoning: 5,
    cache_read: 20, cache_write: 4, ttft_ms: 100, ms: 1100, cost: 0.125 });
  const second = row(1002, 19, { native_session: thread, providerAccount: 'two', in: 60, out: 40,
    cache_read: 40, cache_write: 6, ttft_ms: 200, first_text_ms: 400, ms: 2400 });
  f.ledger([first, second,
    row(1003, 31, { session_id: thread, cache_write: 0, cost_usd: .5, tokens_per_sec: 9 }),
    row(1004, 13, { session: 'other-thread', cost: 44 }),
    row(1005, 17, { session: thread, req: 'group/unrelated-worker', cost: 44 }),
    row(1006, 43, { session: thread, cost: 44 }),
    row(1007, 17, { session: thread, agent: 'codex', ep: '/backend-api/codex/responses', cost: 44 }),
    row(1008, 48, { status: 429, cost: .01 }),
    row(1009, 49, { response_id: 'resp-consult', agent: 'http', cost: .1 }),
    row(1010, 49, { response_id: 'other-response', cost: 44 }),
    row(1011, 55, { agent: 'Python-urllib', response_id: 'old-consult', in: 100, cache_read: 20, out: 12, cost: .2 }),
    row(1012, 55, { agent: 'Python-urllib', response_id: 'unrelated-consult', in: 100, cache_read: 20, out: 22, cost: 44 }),
    row(1014, 34, { ws: true, cost: 0 }),
    row(1015, 34, { ws: true, req: 'codex/wrong-model', cost: 44 }),
  ]);
  let nativeCalls = 0;
  const magpie = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/v1/magpie/usage/requests' || url.searchParams.get('agent') !== 'gempt') {
      res.writeHead(404).end();
      return;
    }
    nativeCalls++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ total: 2, rows: [{ ...second, t: stamp(18), cost: 44 }, { ...second, cost: .375, priced: true }] }));
  });
  await new Promise((resolve) => magpie.listen(0, '127.0.0.1', resolve));
  t.after(() => magpie.close());
  const { json, query } = await f.start(`http://127.0.0.1:${magpie.address().port}`);
  const listing = await json('/api/requests');
  assert.equal(listing.total, 4);
  assert.equal(listing.summary.cost_usd, 1.31);
  assert.ok(listing.items.every((row) => !('gateway_requests' in row)));
  const r = listing.items.find((row) => row.id === 'exec-gateway:1');
  assert.deepEqual([r.requested_model, r.provider, r.account, r.sent_model, r.usage.cache_write_tokens, r.cost_usd, r.ttft_ms],
    [model, 'codex', 'one / two', 'sent-actual', 10, .5, 100]);
  assert.equal(r.provider_accounts, 'codex · one / codex · two');
  assert.ok(Math.abs(r.usage.cache_hit_rate - 60 / 210) < 1e-10);
  assert.equal(r.tokens_per_sec, 50 / 3);
  assert.equal(r.gateway_request_count, 2);

  const detail = await json('/api/requests/exec-gateway%3A1');
  assert.deepEqual(detail.gateway_requests.map((call) => [call.route_id, call.timestamp, call.status_code,
    call.duration_ms, call.output_tokens, call.cost_usd, call.tokens_per_sec]), [
    [1001, stamp(13), 200, 1100, 15, .125, 10],
    [1002, stamp(19), 200, 2400, 40, .375, 20],
  ]);
  const session = await json('/api/sessions/exec-gateway');
  assert.equal(session.cost_usd, 1);
  assert.deepEqual(session.turns.map((turn) => turn.gateway_requests.map((call) => call.route_id)), [[1001, 1002], [1003, 1014]]);
  assert.equal(session.gateway_requests.length, 4);
  const consult = await json('/api/sessions/consult-gateway');
  assert.deepEqual(consult.turns.map((turn) => turn.gateway_requests.map((call) => call.route_id)), [[1008, 1009], [1011]]);
  const scoped = await query('sessions', { from: stamp(15), to: stamp(25) });
  assert.deepEqual(scoped.items.map(({ id, turn_count }) => [id, turn_count]), [['exec-gateway', 1]]);
  assert.equal(scoped.summary.cost_usd, .5);
  assert.equal(scoped.summary.cache_hit_rate, 60 / 210);
  assert.equal(nativeCalls, 1);

  const appended = JSON.stringify(row(1013, 18, { session: thread, cost: .25 }));
  appendFileSync(f.usageFile, appended.slice(0, 20));
  assert.equal((await json('/api/requests/exec-gateway%3A1')).gateway_requests.length, 2);
  appendFileSync(f.usageFile, appended.slice(20) + '\n');
  assert.equal((await json('/api/requests/exec-gateway%3A1')).cost_usd, .75);
  f.ledger([first]);
  assert.equal((await json('/api/sessions/exec-gateway')).cost_usd, .125);
});

test('request and session time presets and explicit bounds scope KPIs and CSV exports all filtered rows safely', async (t) => {
  const f = await activityFixture(t);
  const now = Date.now();
  const hour = 3_600_000;
  const midnight = new Date().setHours(0, 0, 0, 0);
  const combined = '=SUM(1,2),"quoted"\nsecond line';
  const dates = [new Date(midnight).toISOString(), ...[25, 6 * 24, 10 * 24, 35 * 24].map((ago) => new Date(now - ago * hour).toISOString())];
  dates.forEach((timestamp, index) => f.session(`consult-date-${index}`, {
    mode: 'consult', turns: [{ timestamp, title: index === 0 ? '＝2+2' : `test-${index}`,
      goal: index === 0 ? combined : 'filtered export', agent: index === 0 ? '\tplain' : 'CLI',
      cost_usd: index + 1, usage: { input_tokens: 100, cached_input_tokens: 25 } }],
  }));
  const { get, query } = await f.start();
  for (const kind of ['requests', 'sessions']) {
    for (const [range, count, cost] of [['today', 1, 1], ['24h', 1, 1], ['7d', 3, 6], ['30d', 4, 10], ['all', 5, 15]]) {
      const data = await query(kind, { range, limit: 1 });
      assert.equal(data.total, count, range);
      assert.equal(data.summary.cost_usd, cost, range);
      assert.equal(data.summary.cache_hit_rate, .25, range);
    }
    const exact = await query(kind, { from: dates[2], to: dates[2] });
    assert.equal(exact.total, 1);
    assert.equal(exact.summary.cost_usd, 3);
    for (const invalid of ['range=yesterday', 'from=invalid', `from=${encodeURIComponent(dates[0])}&to=${encodeURIComponent(dates[4])}`]) {
      assert.equal((await get(`/api/${kind}?${invalid}`)).status, 400);
    }
  }
  const filtered = await get('/api/requests?format=csv&range=7d&limit=1&offset=70');
  assert.equal(filtered.status, 200);
  assert.match(filtered.headers['content-type'], /^text\/csv\b/);
  assert.equal(filtered.text.charCodeAt(0), 0xFEFF);
  assert.match(filtered.text, /"'＝2\+2"/);
  assert.ok(filtered.text.includes(`"'=SUM(1,2),""quoted""\nsecond line","consult","'\tplain"`));
  const ids = [...filtered.text.matchAll(/"consult-date-\d:1"/g)].map(([id]) => id);
  assert.deepEqual(ids, ['"consult-date-0:1"', '"consult-date-1:1"', '"consult-date-2:1"']);
  const searched = await get('/api/requests?format=csv&range=7d&q=quoted');
  assert.doesNotMatch(searched.text, /consult-date-[1-4]/);
  assert.match(searched.text, /consult-date-0/);
});

test('activity details fold raw app-server events into a bounded turn timeline', async (t) => {
  const f = await activityFixture(t);
  const id = '9'.repeat(32);
  const stamp = '2026-11-04T10:00:00Z';
  const threadId = 'trace-thread';
  const turnId = 'trace-turn';
  f.session('exec-trace', { mode: 'exec', turns: [{ timestamp: stamp, run_id: id, goal: 'trace goal' }] });
  const event = (method, fields, extra) => ({ method, params: { threadId, turnId, ...fields }, ...extra });
  const item = (entry) => event('item/completed', { item: entry });
  const journal = f.run(id, { session_id: 'exec-trace', state: 'finished', codex_thread_id: threadId,
    turn_id: turnId, finished_at: stamp }, [
    { method: 'noise', text: 'A'.repeat(800 * 1024) },
    event('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'Plan ' }),
    event('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'tests' }),
    item({ type: 'reasoning', id: 'r', summary: ['Plan tests'], content: ['private reasoning'] }),
    item({ type: 'agentMessage', id: 'mid', text: 'tests running', phase: 'commentary' }),
    event('item/started', { item: { type: 'commandExecution', id: 'c', command: 'node --test' } }),
    event('item/commandExecution/outputDelta', { itemId: 'c', delta: 'partial' }),
    item({ type: 'commandExecution', id: 'c', exitCode: 2, aggregatedOutput: 'test output' }),
    item({ type: 'fileChange', id: 'f', changes: [{ path: 'lib/trace.js', diff: 'large diff' }] }),
    event('item/tool/call', { tool: 'ask_gemini', callId: 'ask', arguments: { question: 'Verify UI', reason: 'visual_check' } }, { id: 99 }),
    event('serverRequest/resolved', { requestId: 99 }),
    event('item/agentMessage/delta', { itemId: 'false', turnId: 'some-other-turn', delta: 'unrelated event' }),
    event('item/agentMessage/delta', { itemId: 'last', delta: 'done fragment' }),
    item({ type: 'agentMessage', id: 'last', text: 'completed reply' }),
  ]);
  appendFileSync(journal, '{"method": incomplete');
  const { json } = await f.start();
  const detail = await json('/api/requests/exec-trace%3A1');
  assert.equal(detail.timeline_truncated, true);
  assert.deepEqual(detail.timeline.map(({ type }) => type), ['reasoning', 'agent_message', 'command', 'files', 'ask_gemini', 'agent_message']);
  const [reasoning, message, command, files, ask, final] = detail.timeline;
  assert.deepEqual(reasoning, { type: 'reasoning', id: 'r:0', text: 'Plan tests' });
  assert.equal(message.phase, 'commentary');
  assert.equal(message.text, 'tests running');
  assert.deepEqual(command, { type: 'command', id: 'c', command: 'node --test', exit_code: 2, output: 'test output' });
  assert.deepEqual(files.paths, ['lib/trace.js']);
  assert.equal(ask.status, 'resolved');
  assert.equal(ask.arguments.question, 'Verify UI');
  assert.equal(final.phase, 'final_answer');
  assert.equal(final.text, 'completed reply');
  assert.deepEqual((await json('/api/sessions/exec-trace')).turns[0].timeline, detail.timeline);
});

test('history routes enforce loopback host, origin, authorization and opaque detail IDs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-history-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const svc = await startServer({ port: 0, sessionsDir: dir });
  t.after(() => svc.close());
  const page = await rawHttpGet({ port: svc.port, path: '/' });
  const key = page.text.match(/<meta name="gempt-key" content="([^"]+)">/)[1];
  const get = (path, extra = {}) => rawHttpGet({ port: svc.port, path, headers: { 'x-gempt-key': key, ...extra } });
  for (const [route, valid] of [['requests', 'consult-missing%3A1'], ['sessions', 'exec-missing']]) {
    const base = `/api/${route}`;
    assert.equal((await get(base, { 'x-gempt-key': 'incorrect' })).status, 401);
    assert.equal((await get(`${base}/${valid}`, { Host: 'example.test' })).status, 403);
    assert.equal((await get(`${base}/${valid}`, { Origin: 'https://example.test' })).status, 403);
    assert.equal((await get(`${base}/${valid}`)).status, 404);
    for (const malformed of ['', '..', '%2e%2e', '../state', 'exec-ok%2Fstate', 'exec-ok%5Cstate', '%00', '%ZZ', 'exec-a..b']) {
      assert.equal((await get(`${base}/${malformed}`)).status, 400, `${route}: ${malformed}`);
    }
    const empty = JSON.parse((await get(base)).text);
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.items, []);
  }
});

test('native Magpie tools: discover, status, consult (zero-config + resume + security), and exec (default-off + sandbox + resume)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-tools-test-'));
  const magpie = await startMockMagpie();
  const cfgDir = join(dir, 'gempt-cfg');
  const cfgPath = join(cfgDir, 'config.json');
  const sessDir = join(dir, 'sessions');
  const magpieDir = join(dir, 'magpie-cfg');
  const repoDir = join(dir, 'workspace');
  const outsideDir = join(dir, 'outside');
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(magpieDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(repoDir, 'app.py'), 'def solve():\n    return 42\n', 'utf-8');
  writeFileSync(join(repoDir, '.env'), 'SECRET_TOKEN=nope\n', 'utf-8');
  writeFileSync(join(repoDir, 'private.pem'), 'PRIVATE KEY\n', 'utf-8');
  writeFileSync(join(outsideDir, 'secret.txt'), 'outside\n', 'utf-8');

  const app = await startMockAppServer();
  const appState = join(dir, 'app-server-connection.json');
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: appState, GEMPT_CODEX_CONSULT_VIA_APP_SERVER: '0', CODEX_CLI_PATH: codexFixture };
  writeFileSync(appState, JSON.stringify({ ws_url: app.url, status: 'running', auth_token: 'fixture-capability',
    auth_header: 'Authorization', gateway_url: magpie.url }));

  const prevMagpieAddr = process.env.MAGPIE_ADDR;
  const prevProxy = process.env.HTTP_PROXY;
  process.env.MAGPIE_ADDR = magpie.url;
  process.env.HTTP_PROXY = 'http://127.0.0.1:9999';

  try {
    const defaultTools = createExecutionTools({
      configPath: cfgPath,
      sessionsDir: sessDir,
      magpieConfigDir: magpieDir,
      antigravityPluginDir: join(dir, 'missing-agy'),
      env,
      options: { exec: false },
    });

    const disc = await defaultTools.discover.execute({});
    assert.equal(disc.configured, false);
    assert.equal(disc.exec_enabled, false);
    assert.equal(disc.magpie.reachable, true);
    assert.ok(disc.magpie.codex_models.includes('codex/gpt-6.2-sol'));
    assert.equal(disc.codex_cli.found, true);

    const st = await defaultTools.status.execute({ session_limit: 3 });
    assert.equal(st.tools.enabled, true);
    assert.equal(st.tools.exec_enabled, false);

    // Zero-config consult with subscription auto-plan + file attachment + agent attribution
    const c1 = await defaultTools.consult.execute(
      {
        goal: 'Review solve function',
        tier: 'opus',
        escalate: true,
        cwd: repoDir,
        file_paths: ['app.py'],
      },
      { agent: 'zcode' },
    );
    assert.equal(c1.config_source, 'auto_subscription');
    assert.equal(c1.model, 'codex/gpt-6.2-astra');
    assert.equal(c1.reasoning_effort, 'xhigh');
    assert.equal(c1.agent, 'zcode');
    assert.match(magpie.requests[0].body.input[0].content, /1: def solve\(\):/);
    assert.deepEqual(magpie.requests[0].body.input.map((m) => m.role), ['user', 'user']);
    assert.match(magpie.requests[0].body.input[0].content, /^## Referenced Files[\s\S]*return 42/);
    assert.doesNotMatch(magpie.requests[0].body.input[0].content, /## Goal/);
    assert.match(magpie.requests[0].body.input[1].content, /^## Goal\nReview solve function/);
    assert.match(magpie.requests[0].body.prompt_cache_key, /^[a-f0-9]{64}$/);
    assert.equal(magpie.requests[0].body.reasoning.effort, 'xhigh');

    // Consult multi-turn resume & chore routing
    const c2 = await defaultTools.consult.execute({ goal: 'Follow up question', session_id: c1.session_id }, { agent: 'claude' });
    assert.equal(c2.session_id, c1.session_id);
    assert.equal(c2.model, 'codex/gpt-6.2-astra');
    assert.equal(magpie.requests[1].body.model, c1.model);
    assert.equal(magpie.requests[1].body.input.length, 4);
    assert.deepEqual(magpie.requests[1].body.input.slice(0, 2), magpie.requests[0].body.input);
    assert.equal(magpie.requests[1].body.prompt_cache_key, magpie.requests[0].body.prompt_cache_key);
    const consultHistory = JSON.parse(readFileSync(join(sessDir, `${c1.session_id}.json`), 'utf8'));
    assert.equal(consultHistory.turn_details[1].agent, 'zcode');
    assert.ok(consultHistory.turn_details[1].response_id);
    assert.equal(consultHistory.turn_details[2].goal, 'Follow up question');
    assert.deepEqual(consultHistory.turn_details[2].usage, c2.usage);

    const cChore = await defaultTools.consult.execute({ goal: 'Summarize logs', tier: 'chore' }, { agent: 'zcode' });
    assert.equal(cChore.model, 'auto/deepseek-v4.1-flash');
    assert.equal(magpie.requests[2].path, '/v1/chat/completions');

    // Security rejections on consult
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'Read env', cwd: repoDir, file_paths: ['.env'] }),
      /secret-shaped/i,
    );
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'Read pem', cwd: repoDir, file_paths: ['private.pem'] }),
      /secret-shaped/i,
    );
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'Escape', cwd: repoDir, file_paths: ['../outside/secret.txt'] }),
      /outside workspace/i,
    );
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'Home root', cwd: homedir(), file_paths: ['app.py'] }),
      /blocked workspace/i,
    );
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'Magpie dir', cwd: magpieDir, file_paths: ['x'] }),
      /sensitive directory/i,
    );
    await assert.rejects(
      () => defaultTools.consult.execute({ goal: 'GemPT cfg dir', cwd: cfgDir, file_paths: ['x'] }),
      /sensitive directory/i,
    );

    // exec must fail cleanly when default-disabled
    await assert.rejects(
      () => defaultTools.exec.execute({ goal: 'Edit', cwd: repoDir }),
      /disabled by default/i,
    );

    // Enable exec via plugin option and configure host default_sandbox='workspace-write'
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        magpie: { base_url: magpie.url },
        codex: { default_sandbox: 'workspace-write' },
        // This fixture provides only a mock Codex server. Auto selection would
        // send unprefixed models to any opencode installed on the host.
        execution: { default_cli: 'codex', cli_paths: { codex: codexFixture } },
        routing_policy: { default_tier: 'opus', failover_mode: 'subscription_only', auto_effort: true },
        tiers: {
          sonnet: { consult_model: 'codex/gpt-6.2-sol', exec_model: 'codex/gpt-6.2-sol', reasoning_effort: 'medium' },
          opus: { consult_model: 'codex/gpt-6.2-sol', exec_model: 'codex/gpt-6.2-sol', escalate_model: 'codex/gpt-6.2-astra', escalate_effort_threshold: 'xhigh', reasoning_effort: 'high' },
          fable: { consult_model: 'codex/gpt-6.2-astra', exec_model: 'codex/gpt-6.2-astra', reasoning_effort: 'xhigh' },
        },
        utility: { model: 'auto/deepseek-v4.1-flash', api_mode: 'chat' },
      }),
      'utf-8',
    );

    const enabledTools = createExecutionTools({
      configPath: cfgPath,
      sessionsDir: sessDir,
      magpieConfigDir: magpieDir,
      antigravityPluginDir: join(dir, 'missing-agy'),
      options: { exec: true }, env,
    });


    assert.equal(enabledTools.dispatch, undefined);
    const consult = enabledTools.consult.execute;
    const config = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const hydrogenTask = { goal: 'Design a form', gemini_family: 'hydrogen' };
    const initial = await consult({ ...hydrogenTask, title: '  表单\n设计 ', host_conversation_id: 'consult-host' });
    assert.equal(initial.tier, 'paired:hydrogen');
    assert.equal(initial.auto_effort?.effort, initial.reasoning_effort);
    const titledConsult = JSON.parse(readFileSync(join(sessDir, `${initial.session_id}.json`), 'utf8'));
    assert.equal(titledConsult.title, '表单 设计');
    assert.equal(titledConsult.host_conversation_id, 'consult-host');
    assert.equal(magpie.requests.at(-1).body.model, 'codex/gpt-6.2-sol');
    config.routing_policy.pairings = { hydrogen: 'custom-provider/worker-v2', carbon: 'codex/gpt-6.2-astra' };
    writeFileSync(cfgPath, JSON.stringify(config));
    await enabledTools.consult.execute({ goal: 'Continue', session_id: initial.session_id });
    assert.equal(magpie.requests.at(-1).body.model, 'codex/gpt-6.2-sol');
    await consult(hydrogenTask);
    assert.equal(magpie.requests.at(-1).body.model, 'custom-provider/worker-v2');
    const explicitFable = await consult({ ...hydrogenTask, tier: 'fable' });
    assert.equal(explicitFable.tier, 'fable');
    assert.equal(magpie.requests.at(-1).body.model, 'codex/gpt-6.2-astra');
    const astra = await consult({ goal: 'Return a short answer', gemini_family: 'carbon', reasoning_effort: 'low' });
    assert.equal(astra.tier, 'paired:carbon');
    assert.equal(astra.reasoning_effort, 'medium');
    assert.equal(magpie.requests.at(-1).body.reasoning.effort, 'medium');

    // Reject widening sandbox above config host ceiling
    await assert.rejects(
      () => enabledTools.exec.execute({ goal: 'Widen', cwd: repoDir, sandbox: 'danger-full-access' }),
      /cannot increase/i,
    );

    // Tighten sandbox to read-only and verify mock codex invocation + thread resume
    const e1 = await enabledTools.exec.execute(
      { goal: 'Inspect repo', cwd: repoDir, sandbox: 'read-only', title: '  核对\n工作区 ', host_conversation_id: 'exec-host' },
      { agent: 'opencode' },
    );
    assert.equal(e1.sandbox, 'read-only');
    assert.equal(e1.codex_thread_id, '01900000-0000-7000-8000-000000000001');
    assert.equal(e1.agent, 'opencode');
    assert.match(e1.summary, /codex_thread=01900000-0000-7000-8000-000000000001/);

    // Cannot widen sandbox or switch workspace on resume
    await assert.rejects(
      () => enabledTools.exec.execute({ goal: 'Widen resume', cwd: repoDir, session_id: e1.session_id, sandbox: 'workspace-write' }),
      /cannot increase/i,
    );
    await assert.rejects(
      () => enabledTools.exec.execute({ goal: 'Move cwd', cwd: outsideDir, session_id: e1.session_id }),
      /original workspace/i,
    );

    const e2 = await enabledTools.exec.execute(
      { goal: 'Continue in same repo', cwd: repoDir, session_id: e1.session_id },
      { agent: 'opencode' },
    );
    const execHistory = JSON.parse(readFileSync(join(sessDir, `${e2.session_id}.json`), 'utf8'));
    assert.equal(execHistory.title, '核对 工作区');
    assert.equal(execHistory.host_conversation_id, 'exec-host');
    const resumedState = JSON.parse(readFileSync(join(sessDir, 'runs', e2.run_id, 'state.json'), 'utf8'));
    assert.equal(resumedState.title, 'workspace · Continue in same re…');
    assert.equal(resumedState.host_conversation_id, 'exec-host');
    assert.equal(execHistory.turn_details[2].run_id, e2.run_id);
    assert.deepEqual(execHistory.turn_details[2].commands, e2.commands);
    assert.equal(e2.session_id, e1.session_id);

    const codexCalls = app.packets.filter((p) => p.method === 'turn/start');
    assert.equal(codexCalls.length, 2);
    assert.match(codexCalls[0].params.input[0].text, /## Goal\nInspect repo/);
    assert.equal(codexCalls[0].params.sandboxPolicy.type, 'readOnly');
    assert.equal(app.packets.find((p) => p.method === 'thread/resume').params.threadId, MOCK_THREAD);
    assert.equal(codexCalls[1].params.threadId, MOCK_THREAD);

    // A receipt survives a new tool instance and repeat delivery never launches a second worker.
    const job = { goal: 'Edit one file', cwd: repoDir, run_id: '3'.repeat(32), background: true };
    const first = await enabledTools.exec.execute(job);
    assert.equal(first.run_id, job.run_id);
    const reconnected = createExecutionTools({ sessionsDir: sessDir, configPath: cfgPath, options: { exec: true }, env });
    const finished = await reconnected.status.execute({ run_id: job.run_id, wait_sec: 5 });
    assert.equal(finished.state, 'finished', finished.error);
    assert.equal(finished.result.sandbox, 'workspace-write');
    const replay = await reconnected.exec.execute(job);
    assert.equal(replay.session_id, finished.result.session_id);
    assert.equal(app.packets.filter((p) => p.method === 'turn/start').length, codexCalls.length + 1);
    await assert.rejects(reconnected.exec.execute({ ...job, cwd: outsideDir }), /different workspace/);
    await assert.rejects(reconnected.status.execute({ run_id: '../wrong' }), /Invalid run_id/);

    config.routing_policy.mcp_effort = 'xhigh';
    config.routing_policy.auto_effort = false;
    writeFileSync(cfgPath, JSON.stringify(config));
    const pairedExec = await enabledTools.exec.execute({ ...hydrogenTask, sandbox: 'read-only', cwd: repoDir });
    assert.equal(pairedExec.model, 'custom-provider/worker-v2');
    assert.equal(pairedExec.tier, 'paired:hydrogen');
    assert.equal(pairedExec.reasoning_effort, 'xhigh');
    assert.equal(app.packets.findLast((p) => p.method === 'turn/start').params.model, 'custom-provider/worker-v2');
    assert.equal(app.packets.findLast((p) => p.method === 'turn/start').params.effort, 'xhigh');
    config.routing_policy.auto_effort = true;
    writeFileSync(cfgPath, JSON.stringify(config));

    const waiting = await enabledTools.exec.execute({ goal: 'Ask Gemini', cwd: repoDir });
    assert.equal(waiting.state, 'waiting_gemini');
    assert.equal(waiting.progress.last_message, 'live drafting');
    assert.equal(waiting.pending_tool_call.call_id, 'call_native');
    const runDirectory = join(sessDir, 'runs', waiting.run_id);
    assert.match(readFileSync(join(runDirectory, 'events.jsonl'), 'utf8'), /item\/tool\/call/);
    mkdirSync(join(runDirectory, 'tool_replies'));
    writeFileSync(join(runDirectory, 'tool_replies', 'call_native.json'), JSON.stringify({ answer: 'Proceed', success: true }));
    const done = await eventually(async () => {
      const state = await enabledTools.status.execute({ run_id: waiting.run_id });
      return state.state === 'finished' && state;
    });
    assert.equal(done.session_id, waiting.session_id);
    assert.equal(done.turn_id, waiting.progress.turn_id);
    assert.deepEqual(app.packets.find((p) => p.id === 'tool-rpc' && p.result).result,
      { success: true, contentItems: [{ type: 'inputText', text: 'Proceed' }] });

    // Auto effort stays on the configured Opus model, including on resume
    const autoHard = await enabledTools.consult.execute({
      goal: 'Diagnose deadlock and race condition in distributed scheduler state machine',
      tier: 'opus',
    });
    assert.equal(autoHard.model, 'codex/gpt-6.2-sol');
    assert.equal(autoHard.reasoning_effort, 'xhigh');
    assert.equal(autoHard.escalated, false);
    assert.equal(autoHard.auto_effort?.effort, 'xhigh');

    const autoResume = await enabledTools.consult.execute({
      goal: 'Summarize root cause',
      session_id: autoHard.session_id,
    });
    assert.equal(autoResume.model, 'codex/gpt-6.2-sol');
    assert.equal(autoResume.reasoning_effort, 'xhigh');
    assert.equal(autoResume.auto_effort, null);

    const host = { configPath: cfgPath, sessionsDir: sessDir, magpieConfigDir: magpieDir,
      env: { ...env, GEMPT_MAGPIE_TOOLS_EXEC: '0', GEMPT_GPT_RUN_SYNC_SEC: '0' } };
    const unified = createGemptTools(host);
    assert.deepEqual([unified.run.args.properties.wait_sec.minimum, unified.run.args.properties.wait_sec.maximum], [0, 10]);
    await assert.rejects(unified.run.execute({ goal: 'Inspect', access: 'inspect', wait_sec: 11 }), /wait_sec/);
    assert.deepEqual(Object.keys(unified).sort(), ['ask', 'board', 'ctl', 'media', 'run', 'swarm']);
    for (const { name, inputSchema } of TOOLS) {
      assert.deepEqual(unified[name.slice(4)].args, inputSchema);
    }
    for (const access of [undefined, 'change']) {
      await assert.rejects(unified.run.execute({ access, goal: 'Edit', cwd: repoDir }), /disabled/);
    }
    config.tiers.sonnet.exec_model = 'group/custom-worker';
    writeFileSync(cfgPath, JSON.stringify(config));
    const inspection = await unified.run.execute({ access: 'inspect', goal: 'Inspect the project', cwd: repoDir, tier: 'sonnet' });
    assert.ok(inspection.wait_command);
    const inspected = await waitForRun(inspection.run_id, { sessionsDir: sessDir, timeoutSec: 5 });
    assert.equal(inspected.state, 'finished', inspected.error);
    assert.equal(inspected.sandbox, 'read-only');
    assert.equal(app.packets.findLast((p) => p.method === 'turn/start').params.model, 'group/custom-worker');
    const ask = await unified.ask.execute({ goal: 'Review the project', cwd: repoDir, tier: 'sonnet' });
    assert.ok(ask.text && ask.session_id);
    const status = await unified.ctl.execute({ action: 'status', run_id: inspection.run_id });
    assert.equal(status.st, 'finished');
    const writable = createGemptTools({ ...host, options: { exec: true } });
    const change = await writable.run.execute({ access: 'change', goal: 'Normal change', cwd: repoDir });
    assert.equal((await waitForRun(change.run_id, { sessionsDir: sessDir, timeoutSec: 5 })).state, 'finished');
  } finally {
    if (prevMagpieAddr === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = prevMagpieAddr;
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    await app.close();
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('native tool.consult fails over to openai/* backup on HTTP 429 when failover_mode is api_fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-tools-fallback-'));
  const magpie = await startMockMagpie(undefined, {
    onRequest: (_path, body) => {
      if (body.model === 'codex/gpt-6.2-sol') {
        return { status: 429, json: { error: { message: 'subscription rate limited' } } };
      }
      return null;
    },
  });

  const cfgDir = join(dir, 'gempt-cfg');
  const cfgPath = join(cfgDir, 'config.json');
  const sessDir = join(dir, 'sessions');
  const magpieDir = join(dir, 'magpie-cfg');
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(magpieDir, { recursive: true });

  writeFileSync(
    cfgPath,
    JSON.stringify({
      version: 1,
      magpie: { base_url: magpie.url },
      codex: { default_sandbox: 'workspace-write' },
      routing_policy: { default_tier: 'sonnet', failover_mode: 'api_fallback' },
      tiers: {
        sonnet: {
          consult_model: 'codex/gpt-6.2-sol',
          exec_model: 'codex/gpt-6.2-sol',
          reasoning_effort: 'medium',
          fallback_models: ['openai/gpt-6.1-sol'],
        },
        opus: {
          consult_model: 'codex/gpt-6.2-sol',
          escalate_model: 'codex/gpt-6.2-astra',
          fallback_models: ['openai/gpt-6.1-sol'],
        },
        fable: {
          consult_model: 'codex/gpt-6.2-astra',
          fallback_models: ['openai/gpt-6-astra'],
        },
      },
      utility: { model: 'auto/deepseek-v4.1-flash', api_mode: 'chat' },
    }),
    'utf-8',
  );

  try {
    const tools = createExecutionTools({
      configPath: cfgPath,
      sessionsDir: sessDir,
      magpieConfigDir: magpieDir,
      antigravityPluginDir: join(dir, 'missing-agy'),
    });
    const disc = await tools.discover.execute({});
    assert.equal(disc.failover_mode, 'api_fallback');
    assert.equal(disc.api_fallback_available, true);
    assert.ok(disc.magpie.openai_models.includes('openai/gpt-6.1-sol'));

    const res = await tools.consult.execute({ goal: 'Test 429 failover', tier: 'sonnet' }, { agent: 'claude' });
    assert.deepEqual(res.attempted_models, ['codex/gpt-6.2-sol', 'openai/gpt-6.1-sol']);
    assert.equal(res.model, 'openai/gpt-6.1-sol');
    assert.equal(res.served_model, 'openai/gpt-6.1-sol');
    assert.equal(res.agent, 'claude');
    assert.match(res.text, /mock-responses:openai\/gpt-6\.1-sol/);
  } finally {
    await magpie.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared app-server manager reports missing Codex CLI without scheduling retries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-no-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const managerUrl = pathToFileURL(join(REPO_ROOT, 'magpie_plugin', 'lib', 'app-server-manager.mjs')).href;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { createAppServerManager } from ${JSON.stringify(managerUrl)};
    let scheduled = 0;
    const backoffMs = [10];
    Object.defineProperty(backoffMs, '0', { get() { scheduled++; return 10; } });
    const manager = createAppServerManager({
      configPath: ${JSON.stringify(join(dir, 'config.json'))},
      env: { GEMPT_APP_SERVER_STATE: ${JSON.stringify(join(dir, 'state.json'))} },
      backoffMs,
      spawnProcess: () => assert.fail('Codex CLI should not be spawned'),
    });
    try {
      const state = await manager.ensureRunning();
      assert.equal(state.running, false);
      assert.match(state.error, /未找到 Codex CLI.*gempt_ask/);
      await sleep(50);
      assert.deepEqual(manager.getStatus(), state);
      assert.equal(scheduled, 0);
    } finally {
      await manager.stop();
    }
  `], { timeout: 10_000, windowsHide: true, env: { ...process.env, HOME: dir, USERPROFILE: dir } });
});

test('shared app-server manager launches once, authenticates, restarts and serves live run controls', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-app-server-'));
  const configDir = join(dir, 'cfg');
  mkdirSync(configDir);
  const configPath = join(configDir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  const statePath = join(dir, 'explicit-state.json');
  const gateway = await startMockMagpie();
  writeFileSync(configPath, JSON.stringify({ codex: { cli_path: codexFixture },
    magpie: { base_url: gateway.url } }));
  const children = [];
  const savedNoProxy = process.env.NO_PROXY;
  const savedLowerNoProxy = process.env.no_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  t.after(() => {
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
    if (savedLowerNoProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = savedLowerNoProxy;
  });
  const env = { ...process.env, GEMPT_APP_SERVER_STATE: statePath,
    CODEX_SESSION_ID: 'desktop-test', CODEX_WINDOWS_REGISTERED_CORE: 'desktop-test' };
  const choices = { configPath, env, backoffMs: [20, 40], spawnProcess(bin, args, opts) {
    assert.equal(bin, process.execPath);
    assert.equal(args.shift(), codexFixture);
    assert.deepEqual(args.slice(0, 2), ['app-server', '--listen']);
    assert.ok(args.includes('capability-token'));
    assert.ok(args.includes('model_providers.gempt_gateway.base_url=' + JSON.stringify(gateway.url + '/v1')));
    assert.equal(args.includes('model_providers.gempt_gateway.supports_websockets=false'), false);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.env.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.equal(opts.env.CODEX_SESSION_ID, undefined);
    assert.equal(opts.env.CODEX_WINDOWS_REGISTERED_CORE, undefined);
    const child = new EventEmitter();
    child.pid = process.pid;
    const token = readFileSync(args[args.indexOf('--ws-token-file') + 1], 'utf8');
    child.app = startMockAppServer({ token, port: Number(new URL(args[2]).port) });
    child.crash = async (code) => {
      await (await child.app).close();
      child.exitCode = code;
      child.emit('exit', code);
    };
    child.kill = () => { void child.crash(0); };
    children.push(child);
    return child;
  } };
  const svc = await startServer({ configPath, sessionsDir, port: 0, manageAppServer: true, appServerOptions: choices });
  const follower = createAppServerManager(choices);
  t.after(async () => {
    await follower.stop();
    await svc.close();
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = await svc.appServer.ensureRunning();
  assert.equal(first.running, true, first.error);
  assert.equal((await follower.ensureRunning()).ws_url, first.ws_url);
  assert.equal(children.length, 1);
  const firstState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(firstState.auth_header, 'Authorization');
  assert.equal(firstState.status, 'running');
  assert.ok(firstState.auth_token);
  await children[0].crash(17);
  const second = await eventually(() => children.length === 2 && svc.appServer.getStatus().running && svc.appServer.getStatus());
  const secondState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.notEqual(secondState.auth_token, firstState.auth_token);

  const origin = `http://127.0.0.1:${svc.port}`;
  const key = (await rawHttpGet({ port: svc.port, path: '/' })).text.match(/name="gempt-key" content="([^"]+)"/)[1];
  const headers = { 'x-gempt-key': key };
  const readApi = async (path) => (await fetch(origin + path, { headers })).json();
  const repo = join(dir, 'workspace');
  mkdirSync(repo);
  const tools = createExecutionTools({ configPath, sessionsDir, options: { exec: true }, env });
  const receipt = await tools.exec.execute({ goal: 'Ask Gemini', cwd: repo, background: true });
  const runId = receipt.run_id;
  await eventually(async () => (await tools.status.execute({ run_id: runId })).state === 'waiting_gemini');
  const state = await readApi('/api/state');
  assert.deepEqual(state.app_server, second);
  assert.equal(state.app_server.auth_token, undefined);
  assert.deepEqual(state.active_runs.map((run) => [run.run_id, run.state]), [[runId, 'waiting_gemini']]);
  assert.equal(state.active_runs[0].pending_tool_call.arguments.question, 'Continue?');
  const request = (await readApi('/api/requests')).items.find((row) => row.run_id === runId);
  assert.equal(request.state, 'waiting_gemini');
  assert.equal((await readApi('/api/requests/' + encodeURIComponent(request.id))).progress.last_message, 'live drafting');
  const session = (await readApi('/api/sessions')).items.find((row) => row.session_id === receipt.session_id);
  assert.equal(session.pending_tool_call.tool, 'ask_gemini');
  assert.equal((await readApi('/api/sessions/' + session.id)).state, 'waiting_gemini');

  const path = `/api/runs/${runId}/interrupt`;
  assert.equal((await fetch(origin + path, { method: 'POST' })).status, 401);
  assert.equal((await fetch(origin + path, { method: 'POST', headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(origin + path, { method: 'POST', headers: { ...headers, origin: 'null' } })).status, 403);
  assert.equal((await fetch(origin + '/api/runs/%2e%2e%2fstate/interrupt', { method: 'POST', headers })).status, 400);
  assert.equal((await fetch(origin + '/api/runs/' + 'a'.repeat(32) + '/interrupt', { method: 'POST', headers })).status, 404);
  const interrupted = await fetch(origin + path, { method: 'POST', headers: { ...headers, origin } });
  assert.equal(interrupted.status, 200);
  assert.equal((await interrupted.json()).thread_id, MOCK_THREAD);
  const finished = await eventually(async () => {
    const state = await tools.status.execute({ run_id: runId });
    return state.state === 'interrupted' && state;
  });
  assert.equal(finished.session_id, receipt.session_id);
  assert.equal(finished.codex_thread_id, MOCK_THREAD);
  assert.equal(finished.pending_tool_call, null);
  const interrupt = (await children[1].app).packets.find((p) => p.method === 'turn/interrupt');
  assert.deepEqual(interrupt.params, { threadId: MOCK_THREAD, turnId: finished.turn_id });
  assert.equal((await readApi('/api/sessions/' + session.id)).state, 'interrupted');
  assert.deepEqual((await readApi('/api/state')).active_runs, []);
  await follower.stop();
  await svc.close();
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).status, 'stopped');
});

test('requests and sessions analytics return buckets, breakdowns, speed board, 53w heatmap, hour matrix, shapes and top tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-analytics-'));
  try {
    const sessDir = join(dir, 'sessions');
    const magpieDir = join(dir, 'magpie');
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(magpieDir, { recursive: true });
    const now = new Date();
    const todayIso = now.toISOString();
    const yesterdayIso = new Date(now.getTime() - 26 * 3600 * 1000).toISOString();
    const sessionFile = join(sessDir, 'exec-20261121-analytics1.json');
    writeFileSync(sessionFile, JSON.stringify({
      session_id: 'exec-20261121-analytics1',
      mode: 'exec',
      cwd: 'C:\\work\\gempt',
      model: 'codex/gpt-6.2-sol',
      tier: 'sonnet',
      created_at: yesterdayIso,
      updated_at: todayIso,
      turns: [{ role: 'user', content: 'Analyze repo' }, { role: 'assistant', content: 'Done' }],
      turn_details: {
        1: {
          goal: 'Analyze repo',
          timestamp: todayIso,
          model: 'codex/gpt-6.2-sol',
          provider: 'codex',
          tier: 'sonnet',
          status: 'succeeded',
          elapsed_sec: 120,
          ttft_ms: 4200,
          tokens_per_sec: 64,
          cost_usd: 0.42,
          usage: { input_tokens: 10000, output_tokens: 800, cached_input_tokens: 8000, total_tokens: 10800 },
          commands: [
            '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'git status\'',
            '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command \'$x=Get-Content a.txt\'',
            '"C:\\Program Files\\Python312\\python.exe" -V',
          ],
        },
      },
    }), 'utf8');

    const reqAll = await listDispatchActivity('requests', new URLSearchParams({ range: 'all' }), sessDir, magpieDir);
    assert.equal(reqAll.total, 1);
    assert.equal(reqAll.summary.avg_speed, 64);
    assert.equal(reqAll.summary.avg_ttft_ms, 4200);
    assert.equal(reqAll.analytics.breakdowns.model[0].name, 'codex/gpt-6.2-sol');
    assert.equal(reqAll.analytics.speed_board.model[0].avg_speed, 64);
    assert.ok(reqAll.analytics.heatmap_53w.days.length >= 365);
    assert.ok(reqAll.facets.provider.some((f) => f.value === 'codex'));

    const reqToday = await listDispatchActivity('requests', new URLSearchParams({ range: 'today' }), sessDir, magpieDir);
    assert.equal(reqToday.analytics.bucket_kind, 'hour');
    assert.equal(reqToday.analytics.buckets.length, 24);

    const sess90 = await listDispatchActivity('sessions', new URLSearchParams({ range: '90d' }), sessDir, magpieDir);
    assert.equal(sess90.total, 1);
    assert.equal(sess90.summary.top_project, 'gempt');
    assert.equal(sess90.analytics.projects[0].name, 'gempt');
    assert.equal(sess90.analytics.models[0].name, 'codex/gpt-6.2-sol');
    assert.equal(sess90.analytics.hour_matrix.matrix.length, 7);
    assert.equal(sess90.analytics.top_sessions.by_cost[0].id, 'exec-20261121-analytics1');
    assert.equal(sess90.analytics.shapes.total_sessions, 1);
    const toolNames = sess90.analytics.top_tools.items.map((i) => i.name).sort();
    assert.deepEqual(toolNames, ['get-content', 'git', 'python']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('token-ratio makes fresh tokens primary and retains weighted work and cache-inclusive shares', async () => {
  const { readTokenRatio, resolveBudget } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ratio-'));
  try {
    const brainDir = join(dir, 'brain');
    const logDir = join(brainDir, 'conv-a', '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const recentIso = new Date(Date.now() - 3600_000).toISOString();
    writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: recentIso,
      model: 'gemini-4-neon-high',
      input_tokens: 900_000,
      output_tokens: 100_000,
      cache_read_tokens: 8_000_000,
    }) + '\n', 'utf8');

    const magpieDir = join(dir, 'magpie');
    mkdirSync(magpieDir, { recursive: true });
    writeFileSync(join(magpieDir, 'usage.jsonl'), JSON.stringify({
      t: recentIso,
      provider: 'codex',
      model: 'gpt-6.2-sol',
      req: 'codex/gpt-6.2-sol',
      in: 100_000,
      out: 10_000,
      cache_read: 890_000,
    }) + '\n', 'utf8');

    const snap = readTokenRatio({ brainDir, magpieConfigDir: magpieDir, sessionsDir: join(dir, 'sessions'), cacheTtlMs: 0 });
    assert.equal(snap.scope, 'all_sessions');
    assert.equal(snap.sources.skipped_non_gempt_sessions, 0);
    assert.equal(snap.gemini.total, 9_000_000);
    assert.equal(snap.gpt.total, 1_000_000);
    assert.equal(snap.actual_gpt_share, 9.9);
    assert.equal(snap.actual_gemini_share, 90.1);
    assert.equal(snap.actual_gpt_work_share, 9.7);
    assert.equal(snap.actual_gpt_total_share, 10.0);

    const options = { brainDir, magpieConfigDir: magpieDir, sessionsDir: join(dir, 'sessions'), cacheTtlMs: 0 };
    for (const [profile, normalized] of Object.entries({ gemini: 'gemini', gemini_first: 'assist', assist: 'assist', balanced: 'balanced', gpt: 'delegate', gpt_first: 'delegate', delegate: 'delegate' })) {
      const ratio = resolveBudget(profile, options);
      assert.equal(ratio.profile, normalized);
      assert.equal(ratio.target_gpt_share, { gemini: 0, assist: 15, balanced: 50, delegate: 80 }[normalized]);
      assert.deepEqual(ratio.target_band, { gemini: [0, 0], assist: [10, 20], balanced: [45, 55], delegate: [75, 85] }[normalized]);
      assert.equal(ratio.status, normalized === 'gemini' ? 'off' : 'under_target');
      assert.equal(ratio.metric, 'uncached_fresh_in_plus_out');
      assert.equal(ratio.actual_gpt_share, 9.9);
      assert.equal(ratio.actual_gpt_work_share, 9.7);
      assert.deepEqual([ratio.gpt_fresh_tokens, ratio.gemini_fresh_tokens, ratio.combined_fresh], [110_000, 1_000_000, 1_110_000]);
      assert.deepEqual([ratio.gpt_tokens, ratio.gemini_tokens, ratio.combined_total], [1_000_000, 9_000_000, 10_000_000]);
      assert.equal(ratio.actual_gpt_fresh_share, 9.9);
      assert.equal(ratio.actual_gpt_total_share, 10);
      assert.equal(ratio.scope, 'all_sessions');
      assert.equal(ratio.skipped_non_gempt_sessions, 0);
      for (const legacy of ['adjustment', 'effective_kinds', 'base_kinds', 'delta']) assert.equal(legacy in ratio, false);
    }
    assert.equal(resolveBudget('balanced', { brainDir: '', magpieConfigDir: '' }).status, 'no_data');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('authenticated Magpie Live shares run snapshots, turn controls, replies and exact activity links', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-live-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  const id = 'f'.repeat(32);
  const sessionId = 'exec-live-link';
  const runPath = join(sessionsDir, 'runs', id);
  const statePath = join(runPath, 'state.json');
  const timestamp = new Date().toISOString();
  const actions = [];
  mkdirSync(runPath, { recursive: true });
  writeFileSync(join(dir, 'app-server.json'), JSON.stringify({
    status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1:1',
  }));
  const record = {
    run_id: id, session_id: sessionId, cwd: dir, title: 'Live HTTP', state: 'waiting_gemini',
    source: 'magpie_exec', pid: process.pid, codex_thread_id: 'thread-1', turn_id: 'turn-1', created_at: timestamp,
    started_at: timestamp, pending_tool_call: { tool: 'ask_gemini', call_id: 'question', arguments: { question: 'Proceed?' } },
    progress: { phase: 'waiting_gemini' },
  };
  writeFileSync(statePath, JSON.stringify(record));
  writeFileSync(join(sessionsDir, sessionId + '.json'), JSON.stringify({
    session_id: sessionId, title: record.title, cwd: dir, mode: 'exec', turns: [],
  }));
  writeFileSync(join(runPath, 'events.jsonl'), JSON.stringify({ method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'message-1', delta: 'Live output' } }) + '\n');
  const service = await startServer({
    port: 0, sessionsDir, configPath, magpieConfigDir: dir,
    appServerOptions: {
      env: { ...process.env, GEMPT_APP_SERVER_STATE: join(dir, 'app-server.json') },
      connect: async () => ({ close() {}, request: async (method, args) => { actions.push([method, args]); } }),
    },
  });
  t.after(() => service.close());
  const base = `http://127.0.0.1:${service.port}`;
  const { text: page } = await rawHttpGet({ port: Number(new URL(base).port), path: '/' });
  const headers = { 'x-gempt-key': page.match(/name="gempt-key" content="([^"]+)"/)[1] };
  const read = async (path) => {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const write = (operation, body, origin = base) => fetch(`${base}/api/live/${operation}`, {
    method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(base + '/api/live/runs')).status, 401);
  assert.equal((await write('steer', { run_id: id, message: 'go' }, 'null')).status, 403);
  assert.equal((await write('steer', { run_id: id, message: 'go' }, 'https://foreign.test')).status, 403);
  assert.equal((await fetch(base + '/api/live/stream?run_id=invalid', { headers })).status, 400);
  assert.equal((await fetch(base + '/api/live/runs?limit=5000', { headers })).status, 400);
  const list = await read(`/api/live/runs?session_id=${sessionId}`);
  assert.equal(list.runs[0].run_id, id);
  assert.equal('stream' in list, false);
  const stream = await read(`/api/live/stream?run_id=${id}`);
  assert.equal(stream.full_text, 'Live output');
  assert.equal(stream.run.pending_tool_call.arguments.question, 'Proceed?');
  assert.equal((await read(`/api/requests?run_id=${id}&session_id=${sessionId}`)).items[0].run_id, id);
  assert.equal((await read(`/api/sessions?session_id=${sessionId}`)).items[0].live_run_id, id);
  assert.equal((await write('steer', { run_id: id, message: 'continue' })).status, 200);
  assert.equal((await write('interrupt', { run_id: id })).status, 200);
  assert.deepEqual(actions.map(([method]) => method), ['turn/steer', 'turn/interrupt']);
  assert.equal(actions[0][1].expectedTurnId, 'turn-1');
  assert.equal((await write('reply', { run_id: id, call_id: 'question', message: 'yes' })).status, 200);
  assert.equal(JSON.parse(readFileSync(join(runPath, 'tool_replies', 'question.json'))).answer, 'yes');
  const legacyId = 'e'.repeat(32);
  const legacyPath = join(sessionsDir, 'runs', legacyId);
  mkdirSync(legacyPath, { recursive: true });
  writeFileSync(join(legacyPath, 'state.json'), JSON.stringify({ ...record, run_id: undefined }));
  assert.equal((await read('/api/active-runs')).active_runs.some((run) => run.run_id === legacyId), true);
});

test('Magpie serves split gzip assets with conditional caching and a private HTML key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-split-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { port, close } = await startServer({ port: 0, configPath: join(dir, 'config.json'),
    sessionsDir: join(dir, 'sessions'), magpieConfigDir: dir });
  t.after(close);
  const base = `http://127.0.0.1:${port}`;
  const get = (path, headers = {}) => fetch(base + path, { headers });
  const html = await rawHttpGet({ port, path: '/', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(html.status, 200);
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.equal(html.headers.etag, undefined);
  assert.equal(html.headers['content-encoding'], 'gzip');
  const { text: markup, headers } = await rawHttpGet({ port, path: '/' });
  assert.match(markup, /name="gempt-key"/);
  const nonce = markup.match(/<script nonce="([A-Za-z0-9_-]+)" defer src="\.\/app\.js"><\/script>/)?.[1];
  assert.ok(nonce);
  assert.ok(headers['content-security-policy'].includes(`'nonce-${nonce}'`));
  assert.match(headers['content-security-policy'], /frame-src about:/);
  assert.doesNotMatch(markup, /<meta\s+http-equiv=["']Content-Security-Policy["']/i);
  assert.match(markup, /<link rel="stylesheet" href="\.\/styles.css">/);
  for (const path of ['/app.js', '/styles.css']) {
    const zipped = await get(path, { 'accept-encoding': 'br, gzip;q=0.8', origin: 'null' });
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.match(zipped.headers.get('vary'), /Accept-Encoding/);
    const plain = await get(path, { 'accept-encoding': 'gzip;q=0' });
    assert.equal(plain.headers.get('content-encoding'), null);
    const data = await zipped.text();
    assert.equal(await plain.text(), data);
    assert.doesNotMatch(data, /@modelcontextprotocol|Invalid Zod|@cfworker/);
    const etag = zipped.headers.get('etag');
    assert.ok(etag);
    assert.equal((await get(path, { 'if-none-match': etag })).status, 304);
  }
});

test('boot prewarms token ratio and overview, coalesces refreshes and reflects ledger writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-prewarm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(sessionsDir);
  const postMessage = Worker.prototype.postMessage;
  const posted = [];
  t.mock.method(Worker.prototype, 'postMessage', function (message, ...rest) {
    if (message.args?.[0] === sessionsDir || message.args?.[1]?.sessionsDir === sessionsDir) posted.push(message.args);
    return postMessage.call(this, message, ...rest);
  });
  const { port, close } = await startServer({ port: 0, configPath: join(dir, 'config.json'), sessionsDir, magpieConfigDir: dir });
  t.after(close);
  await eventually(() => posted.some(([scope]) => scope === sessionsDir)
    && posted.some(([, options]) => options?.range === '24h'));

  const { readOverviewActivity } = await import('../magpie_plugin/lib/activity.mjs');
  const first = readOverviewActivity(sessionsDir, dir);
  assert.strictEqual(first, readOverviewActivity(sessionsDir, dir));
  assert.equal((await first).activityTotals.requests, 0);
  writeFileSync(join(sessionsDir, 'consult-fresh.json'), JSON.stringify({
    mode: 'consult', updated_at: new Date().toISOString(), turns: [{ goal: 'fresh', reply: 'yes' }],
  }));
  const { text: page } = await rawHttpGet({ port, path: '/' });
  const headers = { 'x-gempt-key': page.match(/name="gempt-key" content="([^"]+)"/)[1] };
  const [overview, summary] = await Promise.all([rawHttpGet({ port, path: '/api/overview', headers }),
    rawHttpGet({ port, path: '/api/summary', headers })]);
  assert.equal(JSON.parse(overview.text).activity_totals.requests, 1);
  assert.equal(JSON.parse(summary.text).magpie.reachable, null);
});

test('Overview reports weighted weekly prompt cache hits and bypassed turns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-weekly-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(sessionsDir);
  const { port, close } = await startServer({ port: 0, configPath: join(dir, 'config.json'), sessionsDir, magpieConfigDir: dir });
  t.after(close);
  const page = await rawHttpGet({ port, path: '/' });
  const headers = { 'x-gempt-key': page.text.match(/name="gempt-key" content="([^"]+)"/)[1] };
  const weekly = async () => JSON.parse((await rawHttpGet({ port, path: '/api/overview', headers })).text).activity_7d;
  assert.deepEqual(await weekly(), { cache_hit_rate: null, bypass_count: 0 });

  const now = Date.now() - 1000;
  const old = now - 8 * 86400000;
  const receipt = (name, at, usage) => writeFileSync(join(sessionsDir, 'consult-' + name + '.json'), JSON.stringify({
    mode: 'consult', turns: [{ timestamp: new Date(at).toISOString(), response_id: name, goal: name, usage }],
  }));
  receipt('old', old, { input_tokens: 999, cached_input_tokens: 999 });
  receipt('unknown', now, { input_tokens: 1000 });
  receipt('cold', now, { input_tokens: 100, cached_input_tokens: 0 });
  assert.deepEqual(await weekly(), { cache_hit_rate: 0, bypass_count: 0 });
  receipt('warm', now, { input_tokens: 300, cached_input_tokens: 200 });
  receipt('gateway', now, {});
  writeFileSync(join(dir, 'usage.jsonl'), [
    { t: now, response_id: 'warm', in: 100, cache_read: 200 },
    { t: now, response_id: 'gateway', in: 50, cache_read: 50 },
  ].map(row => JSON.stringify(row)).join('\n'));
  mkdirSync(join(dir, 'hook-state'));
  writeFileSync(join(dir, 'hook-state', 'active.json'), JSON.stringify({
    bypass_count: 3, bypass_turns: { expired: old / 1000, recent: now / 1000, again: now / 1000 },
  }));
  writeFileSync(join(dir, 'hook-state', 'legacy.json'), '{}');
  assert.deepEqual(await weekly(), { cache_hit_rate: 0.5, bypass_count: 2 });
  writeFileSync(join(dir, 'usage.jsonl'), JSON.stringify({
    t: now, model: 'gpt', input_tokens: 100, cached_input_tokens: 80, output_tokens: 10,
  }));
  const { readTokenRatio } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const ratio = readTokenRatio({ magpieConfigDir: dir, brainDir: '', sessionsDir, range: '7d', nowMs: now });
  assert.equal(ratio.gpt.work, 70);
  assert.equal(ratio.gpt.total, 110);
});

test('summary and overview avoid a stalled gateway, and the separate probe coalesces and caches failures', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-summary-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  let probes = 0;
  const gateway = http.createServer(() => { probes++; });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => { gateway.closeAllConnections(); return new Promise((resolve) => gateway.close(resolve)); });
  writeFileSync(configPath, JSON.stringify({ magpie: { base_url: `http://127.0.0.1:${gateway.address().port}` },
    routing_policy: { work_split: 'gpt_first' } }));
  const svc = await startServer({ port: 0, configPath, sessionsDir: join(dir, 'sessions'), magpieConfigDir: dir });
  t.after(() => svc.close());
  const base = `http://127.0.0.1:${svc.port}`;
  const { text: page } = await rawHttpGet({ port: Number(new URL(base).port), path: '/' });
  const headers = { 'x-gempt-key': page.match(/name="gempt-key" content="([^"]+)"/)[1] };
  const read = (path) => fetch(base + '/api/' + path, { headers }).then((res) => res.json());
  const summary = await read('summary');
  assert.equal(summary.routing.profile, 'delegate');
  assert.equal(summary.routing.label, '执行托管');
  assert.equal(summary.magpie.reachable, null);
  assert.equal('token_ratio' in await read('overview'), false);
  assert.deepEqual(Object.keys(await read('active-runs')).sort(), ['active_runs', 'app_server']);
  assert.equal(probes, 0);
  const pending = Promise.all([read('magpie-status'), read('magpie-status')]);
  await eventually(() => probes === 1);
  assert.equal((await read('summary')).magpie.reachable, null);
  const [first, second] = await pending;
  assert.equal(first.reachable, false);
  assert.equal(first.error, 'Timeout after 600ms');
  assert.deepEqual(first, second);
  assert.deepEqual(await read('magpie-status'), first);
  assert.equal(probes, 1);
  assert.equal((await read('summary')).magpie.reachable, false);
  assert.equal((await read('token-ratio?range=7d')).range, '7d');
});

test('token-ratio and /api/state apply five timestamp windows and roll today over at local midnight', async (t) => {
  const { RATIO_RANGES, readTokenRatio, resolveBudget } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ratio-ranges-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brainDir = join(dir, 'brain');
  const logDir = join(brainDir, 'active', '.system_generated', 'logs');
  const magpieConfigDir = join(dir, 'magpie');
  const sessionsDir = join(dir, 'sessions');
  const configPath = join(dir, 'config.json');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(magpieConfigDir);
  const hour = 3_600_000;
  const midnight = new Date(2026, 0, 15).getTime();
  const noon = midnight + 12 * hour;
  let now = noon;
  t.mock.method(Date, 'now', () => now);
  const timestamps = [
    noon - hour / 2, noon - hour, noon - 2 * hour, noon - 6 * hour, midnight, midnight - 1,
    noon - 24 * hour, noon - 60 * hour, noon - 168 * hour, noon - 168 * hour - 1, noon + 1,
  ].map((time) => new Date(time).toISOString());
  const jsonl = (records) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  writeFileSync(join(logDir, 'transcript.jsonl'), jsonl(timestamps.map((created_at) => ({
    type: 'PLANNER_RESPONSE', created_at, model: 'gemini-4-neon-high',
    input_tokens: 4_000, tool_calls: [{ name: 'gpt_run' }],
  }))));
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), jsonl(timestamps.map((time, index) => ({
    t: time, provider: 'codex', in: (index + 1) * 1_000,
  }))));
  const magpie = await startMockMagpie();
  t.after(() => magpie.close());
  writeFileSync(configPath, JSON.stringify({ version: 2, magpie: { base_url: magpie.url }, routing_policy: { work_split: 'balanced' } }));
  const previousBrain = process.env.GEMPT_AGY_BRAIN_DIR;
  process.env.GEMPT_AGY_BRAIN_DIR = brainDir;
  t.after(() => {
    if (previousBrain === undefined) delete process.env.GEMPT_AGY_BRAIN_DIR;
    else process.env.GEMPT_AGY_BRAIN_DIR = previousBrain;
  });
  const svc = await startServer({ port: 0, configPath, sessionsDir, magpieConfigDir });
  t.after(() => svc.close());
  const page = await rawHttpGet({ port: svc.port, path: '/' });
  const headers = { 'x-gempt-key': page.text.match(/name="gempt-key" content="([^"]+)"/)[1] };
  const get = (query = '') => rawHttpGet({ port: svc.port, path: `/api/state${query}`, headers });
  const options = { brainDir, magpieConfigDir, sessionsDir };
  const expected = [
    ['1h', 1, 3_000, 8_000], ['6h', 6, 10_000, 16_000], ['today', 12, 15_000, 20_000],
    ['24h', 24, 28_000, 28_000], ['7d', 168, 45_000, 36_000],
  ];
  assert.deepEqual(RATIO_RANGES, expected.map(([range]) => range));
  for (const [range, hours, gpt, gemini] of expected) {
    const snapshot = readTokenRatio({ ...options, range, nowMs: noon });
    assert.equal(snapshot.range, range);
    assert.equal(snapshot.window_hours, hours);
    assert.equal(snapshot.gpt.work, gpt);
    assert.equal(snapshot.gemini.work, gemini);
    const response = await get(`?ratio_range=${range}`);
    assert.equal(response.status, 200);
    const ratio = JSON.parse(response.text).token_ratio;
    assert.equal(ratio.range, range);
    assert.equal(ratio.window_hours, hours);
    assert.equal(ratio.gpt_work_tokens, gpt);
    assert.equal(ratio.gemini_work_tokens, gemini);
    assert.equal(ratio.combined_work, gpt + gemini);
    assert.equal(ratio.combined_total, gpt + gemini);
    assert.equal(ratio.actual_gpt_share, Math.round(gpt / (gpt + gemini) * 1_000) / 10);
    assert.equal(ratio.status, { '1h': 'warming_up', '6h': 'under_target', today: 'under_target', '24h': 'on_target', '7d': 'over_target' }[range]);
    assert.equal(ratio.scope, 'gempt_active_sessions');
  }
  assert.equal(JSON.parse((await get()).text).token_ratio.range, '24h');
  for (const invalid of ['2h', '', 'TODAY', 'custom']) {
    const response = await get(`?ratio_range=${invalid}`);
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.text).error, 'invalid ratio_range');
  }
  const custom = resolveBudget('balanced', { ...options, windowHours: 2, nowMs: noon });
  assert.equal(custom.range, 'custom');
  assert.equal(custom.window_hours, 2);
  assert.equal(custom.gpt_work_tokens, 6_000);
  assert.equal(readTokenRatio({ ...options, range: '1h', windowHours: 2 }).gpt.work, 3_000);
  now = midnight - 1;
  assert.equal(readTokenRatio({ ...options, range: 'today' }).gpt.work, 13_000);
  now = midnight;
  assert.equal(readTokenRatio({ ...options, range: 'today' }).gpt.work, 5_000);
});

test('mcpTools false disables duplicate Magpie GemPT tool registration', async () => {
  const pluginUrl = pathToFileURL(join(REPO_ROOT, 'magpie_plugin', 'index.mjs')).href;
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module', '-e',
    `import { GemptPlugin } from ${JSON.stringify(pluginUrl)};
     const out = await GemptPlugin({}, { port: 0, mcpTools: false });
     console.log(JSON.stringify(out));
     process.exit(0);`,
  ], { timeout: 10_000, windowsHide: true });
  assert.deepEqual(JSON.parse(stdout.trim()), {});
});

test('Magpie marketplace check shape and inspect+share guard hold', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '1.0.2');
  assert.ok(pkg.keywords.includes('magpie-plugin'));
  assert.ok(pkg.files.includes('THIRD_PARTY_LICENSES.txt'));
  assert.ok(pkg.magpie?.summary?.en && pkg.magpie?.summary?.zh);
  const tools = createGemptTools({ options: { exec: false } });
  for (const [name, tool] of Object.entries(tools)) {
    assert.match(name, /^[A-Za-z0-9_-]{1,48}$/);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(typeof tool.args, 'object');
  }
  await assert.rejects(
    tools.run.execute({ goal: 'read', cwd: REPO_ROOT, access: 'inspect', workspace: 'share' }),
    /workspace='share' is not allowed with read-only access/,
  );
});

test('Windows Codex shim resolution supports non-npm shims and server probe rejects spoofed ping', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-shim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const customCmd = join(dir, 'codex.cmd');
  const comspec = join(dir, 'cmd.exe');
  writeFileSync(customCmd, '@echo off\r\necho fake\r\n');
  writeFileSync(comspec, '');
  const resolved = resolveCodexInvocation(customCmd, { ComSpec: comspec }, 'win32');
  assert.equal(resolved.command, comspec);
  assert.equal(resolved.options.windowsVerbatimArguments, true);
  assert.deepEqual(resolved.buildArgs(['--help']).slice(0, 4), ['/d', '/v:off', '/s', '/c']);

  const spoof = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'gempt-magpie-plugin', build: 'fake', port: 0, instance_id: 'forged' }));
  });
  await new Promise((ok) => spoof.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => spoof.close(ok)));
  const spoofPort = spoof.address().port;
  await assert.rejects(
    startServer({ port: spoofPort, configPath: join(dir, 'config.json'), manageAppServer: false }),
    /in use by another program/,
  );
});

test('transport disconnects yield recovery hint and app-server self-heals on wedge, config drift, and restart API', async (t) => {
  const hint = buildEscalationSuggestion({ mode: 'exec', tier: 'fable', effort: 'xhigh', errorMessage: 'read ECONNRESET' });
  assert.match(hint, /transport disconnected/i);
  assert.doesNotMatch(hint, /Already at xhigh\/fable/);

  const dir = mkdtempSync(join(tmpdir(), 'gempt-selfheal-'));
  const managers = [];
  t.after(async () => {
    for (const m of managers) await m.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  const fakeCli = join(dir, 'codex.mjs');
  writeFileSync(fakeCli, readFileSync(codexFixture));
  if (process.platform !== 'win32') chmodSync(fakeCli, 0o755);
  writeFileSync(configPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:3425' },
    codex: { cli_path: fakeCli },
  }));

  let spawnCount = 0;
  let healthy = true;
  const fakeSpawn = (_bin, args) => {
    const { magpie } = JSON.parse(readFileSync(configPath));
    assert.ok(args.includes('model_providers.gempt_gateway.base_url=' + JSON.stringify(magpie.base_url + '/v1')));
    spawnCount++;
    const child = new EventEmitter();
    child.pid = process.pid;
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    };
    return child;
  };
  const fakeConnect = async () => {
    if (!healthy) throw new Error('wedged');
    return { close() {}, request: async () => ({}) };
  };

  const mgr = createAppServerManager({
    configPath,
    sessionsDir,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: join(dir, 'app-server.json') },
    port: 0,
    spawnProcess: fakeSpawn,
    connect: fakeConnect,
    startupMs: 2000,
    backoffMs: [20],
  });
  managers.push(mgr);

  const first = await mgr.ensureRunning();
  assert.equal(first.running, true);
  assert.equal(spawnCount, 1);

  // 1. Config change (gateway_url) triggers automatic restart when idle
  writeFileSync(configPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:3426' },
    codex: { cli_path: fakeCli },
  }));
  const afterConfig = await mgr.ensureRunning();
  assert.equal(afterConfig.running, true);
  assert.equal(afterConfig.gateway_url, 'http://127.0.0.1:3426');
  assert.equal(spawnCount, 2);

  // 2. Wedged process (alive PID, failing WS probe) triggers automatic restart on probe
  healthy = false;
  let probeCalls = 0;
  const mgr2 = createAppServerManager({
    configPath,
    sessionsDir,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: join(dir, 'app-server-2.json') },
    port: 0,
    spawnProcess: fakeSpawn,
    connect: async () => {
      probeCalls++;
      if (probeCalls === 2) throw new Error('wedged');
      return { close() {}, request: async () => ({}) };
    },
    startupMs: 2000,
    backoffMs: [20],
  });
  managers.push(mgr2);
  await mgr2.ensureRunning();
  const spawnsBeforeProbe = spawnCount;
  const healed = await mgr2.ensureRunning({ probe: true });
  assert.equal(healed.running, true);
  assert.equal(spawnCount, spawnsBeforeProbe + 1);

  // 3. Manual restart returns 409 when active runs exist unless force: true
  const runId = 'a'.repeat(32);
  mkdirSync(join(sessionsDir, 'runs', runId), { recursive: true });
  writeFileSync(join(sessionsDir, 'runs', runId, 'state.json'), JSON.stringify({
    run_id: runId, source: 'magpie_exec', state: 'running', pid: process.pid,
    deadline: Date.now() / 1000 + 600, cwd: dir, goal: 'busy',
  }));
  const spawnsBeforeActiveProbe = spawnCount;
  const refreshed = await mgr.ensureRunning({ probe: true });
  assert.equal(refreshed.running, false);
  assert.equal(refreshed.healthy, false);
  assert.equal(refreshed.degraded, true);
  assert.match(refreshed.error || '', /unresponsive/i);
  assert.equal(spawnCount, spawnsBeforeActiveProbe);
  const blocked = await mgr.restart({ force: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 409);
  healthy = true;
  const forced = await mgr.restart({ force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.status, 200);
  assert.equal(forced.app_server.running, true);
  assert.equal(forced.app_server.healthy, true);
  assert.equal(forced.app_server.degraded, false);
});

test('GemptPlugin hot-reload disposes prior HTTP server, cleans stale identity files and enforces GET / boundaries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-hotreload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  writeFileSync(configPath, JSON.stringify({ version: 1 }));

  // Pick a free ephemeral port and plant a stale identity file with a dead PID.
  const probeSrv = http.createServer();
  await new Promise((ok) => probeSrv.listen(0, '127.0.0.1', ok));
  const targetPort = probeSrv.address().port;
  await new Promise((ok) => probeSrv.close(ok));
  const deadPid = 999_999;
  const staleIdFile = join(dir, `page-server-${targetPort}.json`);
  const staleOtherFile = join(dir, 'page-server-65432.json');
  writeFileSync(staleIdFile, JSON.stringify({
    service: 'gempt-magpie-plugin', instance_id: 'dead-inst', pid: deadPid, port: targetPort, build: 'old',
  }));
  writeFileSync(staleOtherFile, JSON.stringify({
    service: 'gempt-magpie-plugin', instance_id: 'dead-other', pid: deadPid, port: 65432, build: 'old',
  }));

  const { GemptPlugin } = await import('../magpie_plugin/index.mjs');
  const controller = new AbortController();
  const first = await GemptPlugin({ signal: controller.signal }, {
    port: targetPort, configPath, sessionsDir, mcpTools: false, manageAppServer: false,
  });
  assert.equal(typeof first.dispose, 'function');
  const ping1 = await eventually(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${targetPort}/api/ping`);
      return res.ok ? await res.json() : null;
    } catch { return null; }
  });
  assert.equal(ping1.service, 'gempt-magpie-plugin');
  assert.equal(existsSync(staleOtherFile), false);
  const idRec1 = JSON.parse(readFileSync(staleIdFile, 'utf8'));
  assert.equal(idRec1.instance_id, ping1.instance_id);
  assert.equal(idRec1.pid, process.pid);

  // Verify GET / security boundaries (allow navigate/nested-navigate/opaque Origin navigation; block cors/foreign Origin/path tricks).
  const rootRes = await rawHttpGet({ port: targetPort, path: '/', headers: { 'sec-fetch-mode': 'navigate' } });
  assert.equal(rootRes.status, 200);
  const csp = rootRes.headers['content-security-policy'] || '';
  assert.match(csp, new RegExp(`script-src 'self' [^;]*http://127\\.0\\.0\\.1:${targetPort}`));
  assert.match(csp, new RegExp(`connect-src 'self' [^;]*http://127\\.0\\.0\\.1:${targetPort}`));
  assert.match(csp, new RegExp(`style-src 'self' [^;]*http://127\\.0\\.0\\.1:${targetPort}[^;]* 'unsafe-inline'`));
  assert.ok(!/<meta\s+http-equiv=["']Content-Security-Policy["']/i.test(rootRes.body));
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { 'sec-fetch-mode': 'nested-navigate' } })).status, 200);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/' })).status, 200);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { Host: `[::1]:${targetPort}` } })).status, 200);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { Origin: `http://127.0.0.1:${targetPort}` } })).status, 200);
  const opaqueNav = await rawHttpGet({ port: targetPort, path: '/', headers: { Origin: 'null' } });
  assert.equal(opaqueNav.status, 200);
  assert.equal(opaqueNav.headers['access-control-allow-origin'], undefined);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { Origin: 'null', 'sec-fetch-mode': 'cors' } })).status, 403);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/', headers: { 'sec-fetch-mode': 'cors' } })).status, 403);
  assert.equal((await rawHttpGet({ port: targetPort, path: '/./index.html', headers: { 'sec-fetch-mode': 'cors' } })).status, 403);

  // Hot-reload in the same process should gracefully close old server and bind a fresh instance on the same port.
  const second = await GemptPlugin({}, {
    port: targetPort, configPath, sessionsDir, mcpTools: false, manageAppServer: false,
  });
  const ping2 = await eventually(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${targetPort}/api/ping`);
      if (!res.ok) return null;
      const body = await res.json();
      return body.instance_id !== ping1.instance_id ? body : null;
    } catch { return null; }
  });
  assert.notEqual(ping2.instance_id, ping1.instance_id);

  // Disposing releases the port and removes the identity file.
  await second.dispose();
  assert.equal(existsSync(staleIdFile), false);
  await assert.rejects(() => fetch(`http://127.0.0.1:${targetPort}/api/ping`));

  // AbortSignal hook also disposes cleanly.
  const abortCtrl = new AbortController();
  const third = await GemptPlugin({ signal: abortCtrl.signal }, {
    port: targetPort, configPath, sessionsDir, mcpTools: false, manageAppServer: false,
  });
  await eventually(async () => {
    try { return (await fetch(`http://127.0.0.1:${targetPort}/api/ping`)).ok; } catch { return false; }
  });
  abortCtrl.abort();
  await eventually(() => !existsSync(staleIdFile));
  await third.dispose();
});

test('app-server manager runs periodic health probes for Linux children and closes non-lock-holder restart race', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-app-health-'));
  const managers = [];
  t.after(async () => {
    for (const m of managers) await m.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const configPath = join(dir, 'config.json');
  const sessionsDir = join(dir, 'sessions');
  const statePath = join(dir, 'app-server.json');
  mkdirSync(join(sessionsDir, 'runs'), { recursive: true });
  const fakeCli = join(dir, 'codex.mjs');
  writeFileSync(fakeCli, readFileSync(codexFixture));
  if (process.platform !== 'win32') chmodSync(fakeCli, 0o755);
  writeFileSync(configPath, JSON.stringify({
    magpie: { base_url: 'http://127.0.0.1:3425' },
    codex: { cli_path: fakeCli },
  }));

  // 1. Periodic health probe heals a wedged Linux-style child (with .once) automatically when idle.
  let spawns = 0;
  let wedgedPid = null;
  const fakePids = new Set();
  const spawnLinuxChild = () => {
    spawns++;
    const child = new EventEmitter();
    child.pid = 700000 + spawns;
    fakePids.add(child.pid);
    child.stderr = new EventEmitter();
    child.kill = () => {
      fakePids.delete(child.pid);
      child.exitCode = 0;
      child.emit('exit', 0, null);
    };
    return child;
  };
  const ownerMgr = createAppServerManager({
    configPath,
    sessionsDir,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath },
    port: 0,
    spawnProcess: spawnLinuxChild,
    connect: async (target) => {
      if (target.pid === wedgedPid) throw new Error('wedged');
      return { close() {}, request: async () => ({}) };
    },
    isPidAlive: (pid) => pid === process.pid || fakePids.has(pid),
    terminateProcess: (target) => {
      if (target?.kill) target.kill();
      else if (target?.pid) fakePids.delete(target.pid);
    },
    waitForExit: async (pid) => !fakePids.has(pid),
    startupMs: 2000,
    backoffMs: [20],
    healthIntervalMs: 60,
  });
  managers.push(ownerMgr);

  const initial = await ownerMgr.ensureRunning();
  assert.equal(initial.running, true);
  assert.equal(initial.healthy, true);
  assert.equal(initial.degraded, false);
  const firstPid = initial.pid;

  // Wedge the running child; periodic health timer should detect and replace it automatically.
  wedgedPid = firstPid;
  const healed = await eventually(() => {
    const st = ownerMgr.getStatus();
    return st.running && st.pid !== firstPid ? st : null;
  }, 3000);
  assert.equal(healed.healthy, true);
  assert.equal(healed.degraded, false);
  assert.notEqual(healed.pid, firstPid);

  // 2. Non-lock-holder restart must NOT report false success when old PID does not exit/replace.
  const stubbornFollower = createAppServerManager({
    configPath,
    sessionsDir,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath },
    port: 0,
    spawnProcess: spawnLinuxChild,
    connect: async () => ({ close() {}, request: async () => ({}) }),
    isPidAlive: (pid) => pid === process.pid || fakePids.has(pid),
    verifyProcess: async () => true,
    terminateProcess: () => { /* Simulate stubborn process ignoring SIGTERM */ },
    startupMs: 300,
    restartTimeoutMs: 250,
    backoffMs: [20],
    healthIntervalMs: 0,
  });
  managers.push(stubbornFollower);
  const failedRestart = await stubbornFollower.restart();
  assert.equal(failedRestart.ok, false);
  assert.equal(failedRestart.status, 500);
  assert.match(failedRestart.error, /重启超时/);

  // 3. The Console observer verifies the child and waits for the owner to replace it.
  const oldPid = ownerMgr.getStatus().pid;
  const delayedFollower = createAppServerManager({
    observeOnly: true,
    configPath,
    sessionsDir,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: statePath },
    port: 0,
    spawnProcess: () => assert.fail('Console observer must leave app-server ownership with Magpie.'),
    connect: async (target) => {
      if (!fakePids.has(target.pid)) throw new Error('gone');
      return { close() {}, request: async () => ({}) };
    },
    isPidAlive: (pid) => pid === process.pid || fakePids.has(pid),
    verifyProcess: async (pid, marker) => pid === oldPid && marker.endsWith('.token'),
    terminateProcess: (target) => {
      setTimeout(() => {
        fakePids.delete(target.pid);
        // Trigger ownerMgr to notice dead child and spawn replacement.
        void ownerMgr.ensureRunning({ probe: true });
      }, 120);
    },
    startupMs: 2000,
    restartTimeoutMs: 3000,
    backoffMs: [20],
    healthIntervalMs: 0,
  });
  managers.push(delayedFollower);
  const restartFromSidecar = (sidecarWriteAuthorized) => dispatchPageApi({
    method: 'POST', url: new URL('http://localhost/api/app-server/restart'),
    opaqueOrigin: true, sidecarWriteAuthorized, readBody: () => ({}),
  }, { sidecarJson: true, appServer: delayedFollower });
  assert.equal((await restartFromSidecar(false)).status, 403);
  assert.equal(ownerMgr.getStatus().pid, oldPid);
  const { status, body: restarted } = await restartFromSidecar(true);
  assert.equal(status, 200, restarted.error);
  assert.equal(restarted.ok, true, restarted.error);
  assert.equal(restarted.status, 200);
  assert.equal(restarted.app_server.running, true);
  assert.equal(restarted.app_server.healthy, true);
  assert.notEqual(restarted.app_server.pid, oldPid);
  await delayedFollower.stop();
  assert.equal(ownerMgr.getStatus().pid, restarted.app_server.pid);
});

test('activity endpoints unify run reconciliation, cache ledger with write invalidation, and align session_id with core/state', async (t) => {
  const { getActivityCacheStats, invalidateActivityCache } = await import('../magpie_plugin/lib/activity.mjs');
  const f = await activityFixture(t);
  const dir = dirname(f.usageFile);
  const sessionsDir = join(dirname(dir), 'sessions');
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 120_000).toISOString();
  const timedOutQueued = '4'.repeat(32);
  const deadWorkerRun = '5'.repeat(32);
  const customSessionId = 'feature-auth.v1';

  // Custom valid session_id (matches core/state.mjs) with explicit mode.
  f.session(customSessionId, {
    mode: 'exec',
    cwd: dir,
    model: 'codex/gpt-6.2-sol',
    updated_at: nowIso,
    turns: [{ goal: 'Custom session task', timestamp: nowIso, reply: 'done' }],
  });
  // Queued run > 60s without PID -> must reconcile to 'failed' everywhere.
  f.run(timedOutQueued, {
    source: 'magpie_exec', state: 'queued', created_at: oldIso, cwd: dir, goal: 'stuck queue',
  }, []);
  // Running run with dead PID and active turn_id -> must reconcile to 'outcome_unknown' + remote_turn_unconfirmed everywhere.
  f.run(deadWorkerRun, {
    source: 'magpie_exec', cli: 'codex', transport: 'app-server', state: 'running', pid: 999_999,
    codex_thread_id: 'thr-dead', turn_id: 'turn-dead',
    session_id: customSessionId, created_at: nowIso, deadline: Date.now() / 1000 + 600, cwd: dir, goal: 'dead worker',
  }, []);

  const { get, json } = await f.start();
  invalidateActivityCache(sessionsDir);

  const state = await json('/api/state');
  const requests = await json('/api/requests?limit=100');
  const sessions = await json('/api/sessions?limit=100');

  // Unified state across /api/state, /api/requests, and /api/sessions.
  assert.equal(state.active_runs.some((r) => r.run_id === timedOutQueued), false);
  const activeDead = state.active_runs.find((r) => r.run_id === deadWorkerRun);
  assert.ok(activeDead, 'recent remote_turn_unconfirmed run remains occupying active_runs');
  assert.equal(activeDead.state, 'outcome_unknown');
  assert.equal(activeDead.remote_turn_unconfirmed, true);

  const recentQueued = state.recent_runs.find((r) => r.run_id === timedOutQueued);
  assert.equal(recentQueued.state, 'failed');
  const recentDead = state.recent_runs.find((r) => r.run_id === deadWorkerRun);
  assert.equal(recentDead.state, 'outcome_unknown');

  const reqQueued = requests.items.find((r) => r.run_id === timedOutQueued);
  assert.equal(reqQueued.status, 'failed');
  const reqDead = requests.items.find((r) => r.run_id === deadWorkerRun);
  assert.equal(reqDead.status, 'outcome_unknown');
  assert.equal(reqDead.remote_turn_unconfirmed, true);

  // Custom valid session_id is visible in /api/sessions and /api/sessions/:id.
  const customSess = sessions.items.find((s) => s.id === customSessionId);
  assert.ok(customSess);
  assert.equal(customSess.state, 'outcome_unknown');
  const customDetail = await json(`/api/sessions/${encodeURIComponent(customSessionId)}`);
  assert.equal(customDetail.session_id, customSessionId);
  assert.equal(customDetail.turns.length, 2);

  // Invalid core/state.mjs session IDs are rejected with 400.
  for (const bad of ['con', 'nul', 'exec-trail.', '.hidden']) {
    assert.equal((await get(`/api/sessions/${encodeURIComponent(bad)}`)).status, 400, bad);
  }

  // Activity cache hits on unchanged consecutive reads and invalidates immediately on write.
  const before = getActivityCacheStats();
  await json('/api/requests');
  await json('/api/sessions');
  const afterHits = getActivityCacheStats();
  assert.equal(afterHits.enrichedHits, before.enrichedHits + 2);
  assert.equal(afterHits.enrichedMisses, before.enrichedMisses);

  f.session('consult-cache-new', {
    mode: 'consult', cwd: dir, updated_at: new Date().toISOString(),
    turns: [{ goal: 'invalidate cache', timestamp: new Date().toISOString(), reply: 'fresh' }],
  });
  const afterWrite = await json('/api/sessions');
  const afterMiss = getActivityCacheStats();
  assert.equal(afterMiss.enrichedMisses, afterHits.enrichedMisses + 1);
  assert.ok(afterWrite.items.some((s) => s.id === 'consult-cache-new'));
});

test('token-ratio skips unparseable timestamps and flags truncated usage.jsonl metadata', async (t) => {
  const { readTokenRatio, resolveBudget } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ratio-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const brainDir = join(dir, 'brain');
  const logDir = join(brainDir, 'conv-edge', '.system_generated', 'logs');
  const magpieConfigDir = join(dir, 'magpie');
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(logDir, { recursive: true });
  mkdirSync(magpieConfigDir, { recursive: true });

  const nowMs = Date.UTC(2026, 10, 20, 12, 0, 0);
  const validTs = new Date(nowMs - 30 * 60_000).toISOString();

  // Transcript has one valid record + two invalid/missing timestamp records that must be skipped.
  writeFileSync(join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: validTs, model: 'gemini-4-neon', input_tokens: 10_000, output_tokens: 1_000 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', input_tokens: 999_000, output_tokens: 100_000 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: 'not-a-timestamp', model: 'gemini-4-neon', input_tokens: 888_000, output_tokens: 50_000 }),
  ].join('\n') + '\n');

  // Usage ledger has valid + missing/bad timestamps.
  const usageRows = [
    JSON.stringify({ t: validTs, provider: 'codex', model: 'gpt-6.2-sol', in: 5_000, out: 500 }),
    JSON.stringify({ provider: 'codex', model: 'gpt-6.2-sol', in: 500_000, out: 50_000 }),
    JSON.stringify({ t: 'invalid-date', provider: 'codex', model: 'gpt-6.2-sol', in: 400_000, out: 40_000 }),
  ];
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), usageRows.join('\n') + '\n');

  const full = readTokenRatio({ brainDir, magpieConfigDir, sessionsDir, range: '1h', nowMs, cacheTtlMs: 0 });
  assert.equal(full.gemini.in, 10_000);
  assert.equal(full.gemini.out, 1_000);
  assert.equal(full.gpt.in, 5_000);
  assert.equal(full.gpt.out, 500);
  assert.equal(full.truncated, false);
  assert.equal(full.sources.usage_truncated, false);
  assert.equal(full.sources.magpie_records, 1);

  // Exceeding the tail byte cap sets truncated metadata without breaking parsing of the tail.
  const paddedLines = [];
  for (let i = 0; i < 40; i += 1) {
    paddedLines.push(JSON.stringify({
      t: new Date(nowMs - 40 * 60_000).toISOString(),
      provider: 'codex', model: 'gpt-6.2-sol', in: 1_000, out: 0, pad: 'x'.repeat(80),
    }));
  }
  paddedLines.push(JSON.stringify({ t: validTs, provider: 'codex', model: 'gpt-6.2-sol', in: 7_000, out: 0 }));
  writeFileSync(join(magpieConfigDir, 'usage.jsonl'), paddedLines.join('\n') + '\n');

  const truncSnap = readTokenRatio({
    brainDir, magpieConfigDir, sessionsDir, range: '1h', nowMs, cacheTtlMs: 0, maxUsageTailBytes: 512,
  });
  assert.equal(truncSnap.truncated, true);
  assert.equal(truncSnap.sources.usage_truncated, true);
  assert.ok(truncSnap.gpt.in >= 7_000 && truncSnap.gpt.in < 47_000);

  const budget = resolveBudget('balanced', {
    brainDir, magpieConfigDir, sessionsDir, range: '1h', nowMs, cacheTtlMs: 0, maxUsageTailBytes: 512,
  });
  assert.equal(budget.truncated, true);
});

test('token-ratio cold scans large ledgers and advances across partial, out-of-order, rotated and rewritten records', async (t) => {
  const { readTokenRatio } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'usage.jsonl');
  const nowMs = Date.now();
  const row = (tokens, t = nowMs) => JSON.stringify({ t, model: 'gpt', in: tokens });
  const options = { brainDir: '', sessionsDir: dir, magpieConfigDir: dir, range: '1h', nowMs };
  const check = (tokens, records) => {
    const snapshot = readTokenRatio(options);
    assert.deepEqual([snapshot.gpt_fresh_tokens, snapshot.sources.magpie_records, snapshot.truncated], [tokens, records, false]);
  };
  writeFileSync(file, row(1) + '\n');
  const old = nowMs - 30 * 86400_000;
  const oldLine = JSON.stringify({ t: old, model: 'gpt', in: 700, pad: 'x'.repeat(256 * 1024) }) + '\n';
  for (let index = 0; index < 92; index++) appendFileSync(file, oldLine);
  appendFileSync(file, row(2, nowMs - 10_000));
  check(3, 2);
  appendFileSync(file, '\n' + row(4, nowMs - 30_000).slice(0, -2));
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const readSync = fs.readSync;
  let bytesRead = 0;
  const reader = t.mock.method(fs, 'readSync', (...args) => {
    const count = readSync(...args);
    bytesRead += count;
    return count;
  });
  syncBuiltinESMExports();
  try {
    check(3, 2);
    assert.ok(bytesRead > 0 && bytesRead < 16_384, `Incremental read consumed ${bytesRead} bytes`);
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
  appendFileSync(file, '4}\n' + row(8, nowMs - 40_000));
  check(15, 4);
  appendFileSync(file, '\n' + row(1_000, old));
  check(15, 4);
  assert.equal(readTokenRatio({ ...options, range: 'custom', windowHours: 24 * 31 }).sources.magpie_records, 97);
  renameSync(file, file + '.1');
  writeFileSync(file, row(32));
  check(32, 1);
  writeFileSync(file, row(1));
  check(1, 1);
  writeFileSync(file, row(64) + '\n' + row(128));
  check(192, 2);
});

test('token-ratio status uses exact uncached shares, inclusive bands and a 20k fresh sample', async (t) => {
  const { resolveBudget } = await import('../magpie_plugin/lib/token-ratio.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'gempt-bands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.now();
  const options = { brainDir: '', sessionsDir: dir, magpieConfigDir: dir, nowMs };
  const status = (mode, gpt, total = 20_000) => {
    writeFileSync(join(dir, 'usage.jsonl'), [{ model: 'gpt', out: gpt }, { model: 'gemini', out: total - gpt }]
      .map(row => JSON.stringify({ t: nowMs, in: 0, cache_read: 100_000, ...row })).join('\n'));
    return resolveBudget(mode, options).status;
  };
  assert.equal(status('gemini', 9_000), 'off');
  assert.equal(status('assist', 0, 0), 'no_data');
  assert.equal(status('assist', 10_000, 19_999), 'warming_up');
  for (const [mode, low, high] of [['assist', 2_000, 4_000], ['balanced', 9_000, 11_000], ['delegate', 15_000, 17_000], ['copilot', 5_000, 8_000], ['autopilot', 18_000, 20_000]]) {
    assert.equal(status(mode, low - 1), 'under_target');
    assert.equal(status(mode, low), 'on_target');
    assert.equal(status(mode, high), 'on_target');
    if (high < 20_000) assert.equal(status(mode, high + 1), 'over_target');
  }
});

test('host fresh ratio survives same-inode truncation and regrowth between reads', async t => {
  const { readHostFreshRatio } = await import('../core/host-fresh.mjs');
  const root = mkdtempSync(join(tmpdir(), 'gempt-regrow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const transcriptPath = join(root, 'transcript.jsonl');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir);
  const row = input_tokens => JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini', input_tokens }) + '\n';
  const fresh = () => readHostFreshRatio('one', { transcriptPath, sessionsDir }).gemini_fresh_tokens;
  writeFileSync(transcriptPath, row(1000));
  assert.equal(fresh(), 1000);
  writeFileSync(transcriptPath, row(9000) + row(2000));
  assert.equal(fresh(), 11000);
});

test('host fresh cursor reads only boundaries and appended rows, and rejects rewritten history', async t => {
  const { readHostFreshRatio } = await import('../core/host-fresh.mjs');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const sessionsDir = mkdtempSync(join(tmpdir(), 'gempt-host-cursor-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const transcriptPath = join(sessionsDir, 'transcript.jsonl');
  const row = value => JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini', input_tokens: value }) + '\n';
  const rows = Array(40).fill(row(100));
  const fresh = () => readHostFreshRatio('host', { sessionsDir, transcriptPath }).gemini_fresh_tokens;
  writeFileSync(transcriptPath, rows.join(''));
  assert.equal(fresh(), 4000);
  readHostFreshRatio('other', { sessionsDir, brainDir: '' });
  const { ino } = fs.statSync(transcriptPath);
  const original = fs.readSync;
  let bytes = 0;
  const reader = t.mock.method(fs, 'readSync', (...args) => {
    const count = original(...args);
    if (fs.fstatSync(args[0]).ino === ino) bytes += count;
    return count;
  });
  syncBuiltinESMExports();
  try {
    rows.push(row(200));
    appendFileSync(transcriptPath, rows.at(-1));
    assert.equal(fresh(), 4200);
    assert.equal(bytes, 512 + Buffer.byteLength(rows.at(-1)));
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
  rows[20] = row(300);
  writeFileSync(transcriptPath, rows.join(''));
  utimesSync(transcriptPath, 1000, 1000);
  assert.equal(fresh(), 4400);
  for (const rewriteHead of [true, false]) {
    const index = rewriteHead ? 0 : rows.length - 1;
    rows[index] = row(900);
    rows.push(row(200));
    writeFileSync(transcriptPath, rows.join(''));
    assert.equal(fresh(), rows.reduce((sum, line) => sum + JSON.parse(line).input_tokens, 0));
  }
  appendFileSync(transcriptPath, row(123).trimEnd());
  const withPartial = fresh();
  appendFileSync(transcriptPath, '\n');
  assert.equal(fresh(), withPartial);
});

test('run and consult receipts refresh after progress, continuation, truncation and replacement', async t => {
  const { readHostFreshRatio, withRunReceipts } = await import('../core/host-fresh.mjs');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const sessionsDir = mkdtempSync(join(tmpdir(), 'gempt-host-receipts-'));
  t.after(() => rmSync(sessionsDir, { recursive: true, force: true }));
  const run = join(sessionsDir, 'runs', 'first', 'state.json');
  const consult = join(sessionsDir, 'consult-first.json');
  mkdirSync(dirname(run), { recursive: true });
  const record = input_tokens => ({ host_conversation_id: 'host', model: 'gpt', usage: { input_tokens } });
  const runData = count => JSON.stringify({ state: 'finished', ...record(count), result: { usage: { input_tokens: count } } });
  const consultData = count => JSON.stringify({ mode: 'consult', turn_details: { 1: record(count) } });
  const fresh = () => readHostFreshRatio('host', { sessionsDir, brainDir: '' }).gpt_fresh_tokens;
  writeFileSync(run, JSON.stringify({ state: 'running', ...record(100), progress: { last_message: 'large'.repeat(70_000) } }));
  writeFileSync(consult, consultData(200));
  utimesSync(run, 1000, 1000);
  assert.equal(fresh(), 300);
  readHostFreshRatio('other', { sessionsDir, brainDir: '' });
  const reader = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    assert.equal(fresh(), 300);
    const cachedRun = withRunReceipts(sessionsDir, (files, read) => read(files[0]));
    assert.equal(cachedRun.state, 'running');
    assert.ok(reader.mock.calls.every(call => ![run, consult].includes(call.arguments[0])));
  } finally {
    reader.mock.restore();
    syncBuiltinESMExports();
  }
  writeFileSync(run, JSON.stringify({ state: 'running', ...record(150) }));
  assert.equal(fresh(), 350);
  writeFileSync(run, runData(400));
  assert.equal(fresh(), 600);
  writeFileSync(consult, JSON.stringify({ mode: 'consult', turn_details: { 1: record(200), 2: record(500) } }));
  assert.equal(fresh(), 1100);
  writeFileSync(run, '');
  assert.equal(fresh(), 700);
  writeFileSync(consult, '');
  assert.equal(fresh(), 0);
  writeFileSync(run + '.new', runData(400));
  utimesSync(run + '.new', 1000, 1000);
  renameSync(run + '.new', run);
  assert.equal(fresh(), 400);
  writeFileSync(consult, consultData(900));
  utimesSync(consult, 1000, 1000);
  assert.equal(fresh(), 1300);
  rmSync(run);
  assert.equal(fresh(), 900);
});

test('token-ratio host feedback uses only the host transcript and linked run and consult receipts', async (t) => {
  const { readHostFreshRatio } = await import('../core/host-fresh.mjs');
  const root = mkdtempSync(join(tmpdir(), 'gempt-host-fresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brainDir = join(root, 'brain');
  const sessionsDir = join(root, 'sessions');
  const transcript = (id, input) => {
    const path = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini', input_tokens: input, output_tokens: 1_000, cache_read_tokens: 50_000 }));
    return path;
  };
  const ours = transcript('ours', 16_000);
  const theirs = transcript('theirs', 999_000);
  const usage = { input_tokens: 10_000, cached_input_tokens: 8_500, output_tokens: 500 };
  const run = (id, host, model) => {
    const path = join(sessionsDir, 'runs', id, 'state.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ host_conversation_id: host, model, cli: 'codex', result: { usage }, progress: { token_usage: usage } }));
  };
  run('one', 'ours', 'gpt-6');
  run('two', 'theirs', 'gpt-6');
  run('three', 'ours', 'deepseek');
  writeFileSync(join(sessionsDir, 'exec-one.json'), JSON.stringify({ mode: 'exec', host_conversation_id: 'ours', model: 'gpt', turns: [{ usage }] }));
  const consult = (host, model) => ({ host_conversation_id: host, served_model: model, usage: {
    prompt_tokens: 9_000, prompt_tokens_details: { cached_tokens: 8_500 }, completion_tokens: 500 } });
  writeFileSync(join(sessionsDir, 'consult-mixed.json'), JSON.stringify({ mode: 'consult', host_conversation_id: 'theirs', turn_details: {
    1: consult('ours', 'gpt-6'), 2: consult('theirs', 'gpt-6'), 3: consult('ours', 'deepseek'), 4: consult(null, 'gpt-6'),
    5: { served_model: 'gpt', usage },
  } }));
  writeFileSync(join(sessionsDir, 'consult-legacy.json'), JSON.stringify({ mode: 'consult', model: 'gpt', host_conversation_id: 'archived',
    turns: [{ usage }, { usage }], turn_details: { 2: { served_model: 'deepseek' } } }));
  writeFileSync(join(root, 'usage.jsonl'), JSON.stringify({ model: 'gpt', in: 999_000, t: Date.now() }));
  const options = { brainDir, sessionsDir, magpieConfigDir: root, profile: 'assist' };
  const ratio = readHostFreshRatio('ours', options);
  assert.deepEqual([ratio.combined_fresh, ratio.gpt_fresh_tokens, ratio.gemini_fresh_tokens, ratio.actual_gpt_share], [23_000, 6_000, 17_000, 26.1]);
  assert.deepEqual([ratio.scope, ratio.status, ratio.target_gpt_share, ratio.target_band], ['host_conversation', 'over_target', 15, [10, 20]]);
  assert.deepEqual(readHostFreshRatio('ours', { ...options, brainDir: '', transcriptPath: ours }), ratio);
  assert.equal(readHostFreshRatio('ours', { ...options, transcriptPath: theirs }).gemini_fresh_tokens, 0);
  assert.equal(readHostFreshRatio('unknown', options).status, 'no_data');
  assert.equal(readHostFreshRatio('theirs', options).gpt_fresh_tokens, 3_000);
  assert.equal(readHostFreshRatio('archived', options).gpt_fresh_tokens, 4_000);
  assert.equal(readHostFreshRatio('../ours', options).status, 'no_data');
});

test('advanced HTTP settings validate, protect credentials, probe drafts and reset defaults', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-advanced-settings-'));
  const configPath = join(dir, 'config.json');
  const secret = 'fixture-only-gateway-secret-1234';
  const envName = 'GEMPT_TEST_ADVANCED_KEY';
  const requests = [];
  const gateway = http.createServer((req, res) => {
    const authorization = req.headers.authorization;
    requests.push([req.url, authorization]);
    res.end(JSON.stringify({ data: [{ id: 'external/custom-v1' },
      ...(authorization?.endsWith(secret) ? [{ id: secret }] : [])] }));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const gatewayUrl = 'http://127.0.0.1:' + gateway.address().port;
  const trustedBefore = process.env.GEMPT_TRUSTED_GATEWAY;
  process.env.GEMPT_TRUSTED_GATEWAY = gatewayUrl + '/trusted';
  process.env[envName] = secret;
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: gatewayUrl } }));
  const svc = await startServer({ port: 0, configPath, sessionsDir: join(dir, 'sessions'), magpieConfigDir: dir });
  t.after(async () => {
    if (trustedBefore === undefined) delete process.env.GEMPT_TRUSTED_GATEWAY;
    else process.env.GEMPT_TRUSTED_GATEWAY = trustedBefore;
    delete process.env[envName];
    await svc.close();
    await new Promise((resolve) => gateway.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const auth = (await rawHttpGet({ port: svc.port, path: '/' })).text.match(/name="gempt-key" content="([^"]+)"/)[1];
  const call = async (path, body) => {
    const response = await fetch('http://127.0.0.1:' + svc.port + '/api/' + path, {
      headers: { Origin: 'null', 'x-gempt-key': auth, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return [response.status, await response.json()];
  };
  const saved = {
    magpie: { base_url: ' ' + gatewayUrl + '/// ', api_key: secret, api_key_env: envName },
    routing_policy: { excluded_models: [' unused-provider  '] },
    utility: { model: 'external/custom-v1', reasoning_effort: '' },
    codex: { cli_path: codexFixture, extra_args: ['--strict-config'] },
    limits: { consult_timeout_sec: 15 },
    ui: { language: 'en' },
  };
  assert.equal((await call('settings', saved))[0], 200);
  const config = () => JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(config().magpie.base_url, gatewayUrl);
  assert.equal(config().magpie.api_key, secret);
  for (const endpoint of ['overview', 'state']) {
    const [status, data] = await call(endpoint);
    assert.equal(status, 200);
    assert.equal(data.magpie_api_key_configured, true);
    assert.equal(data.magpie_api_key_hint, '••••1234');
    assert.equal(data.magpie_api_key_env, envName);
    assert.equal(data.magpie_base_url, gatewayUrl);
    assert.equal(Object.hasOwn(data, 'swarm_shell_model'), false);
    assert.deepEqual(data.excluded_models, ['unused-provider']);
    assert.equal(data.utility.model, saved.utility.model);
    assert.equal(data.utility.reasoning_effort, '');
    assert.equal(data.codex_cli_path, codexFixture);
    assert.equal(data.codex_cli_available, true);
    assert.equal(data.codex_cli_resolved_path, codexFixture);
    assert.deepEqual(data.codex_extra_args, ['--strict-config']);
    assert.equal(data.consult_timeout_sec, 15);
    assert.equal(data.ui.language, 'en');
    assert.ok(!JSON.stringify(data).includes(secret));
  }
  assert.equal((await call('summary'))[1].ui.language, 'en');
  const [probeStatus, probe] = await call('probe-gateway', {});
  assert.equal(probeStatus, 200);
  assert.equal(probe.reachable, true);
  assert.ok(Number.isInteger(probe.latency_ms) && probe.latency_ms >= 0);
  assert.deepEqual(probe.models, ['external/custom-v1']);
  assert.deepEqual(requests.at(-1), ['/v1/models', 'Bearer ' + secret]);

  assert.equal((await call('probe-gateway', { base_url: gatewayUrl + '/draft', api_key: 'draft-token' }))[1].reachable, true);
  assert.deepEqual(requests.at(-1), ['/draft/v1/models', 'Bearer draft-token']);
  await call('probe-gateway', { base_url: gatewayUrl + '/draft' });
  assert.deepEqual(requests.at(-1), ['/draft/v1/models', undefined]);
  await call('probe-gateway', { base_url: gatewayUrl + '/trusted', api_key_env: envName });
  assert.deepEqual(requests.at(-1), ['/trusted/v1/models', 'Bearer ' + secret]);
  assert.equal(config().magpie.base_url, gatewayUrl);

  const prev = config();
  for (const invalid of [
    { swarm_shell_model: 'bad model' }, { swarm_shell_model: 'x\n' }, { swarm_shell_model: 'x'.repeat(129) },
    { magpie: { base_url: 'ftp://example.com' } }, { magpie: { base_url: 'https://user:secret@example.com' } },
    { magpie: { api_key_env: 'bad-env' } }, { magpie: { api_key: 'invalid\nkey' } },
    { utility: { model: '' } }, { utility: { reasoning_effort: 'ultra' } },
    { routing_policy: { excluded_models: ['\t'] } }, { codex: { extra_args: ['bad\narg'] } },
    { codex: { cli_path: 'bin\0codex' } }, { limits: { consult_timeout_sec: -1 } },
    { limits: { consult_timeout_sec: '1800' } }, { ui: { language: 'fr' } },
  ]) {
    assert.equal((await call('settings', { default_sandbox: 'read-only', ...invalid }))[0], 400);
    assert.deepEqual(config(), prev);
  }
  assert.equal((await call('probe-gateway', { base_url: 'not-a-url' }))[0], 400);
  assert.equal((await call('settings', { magpie: { api_key: '' } }))[0], 200);
  assert.equal((await call('overview'))[1].magpie_api_key_configured, false);
  await call('settings', { magpie: { api_key: secret } });
  await call('settings', { magpie: { clear_api_key: true } });
  assert.equal(config().magpie.api_key, '');
  await call('settings', { magpie: { api_key: secret } });
  assert.equal((await call('reset-settings', { keep_gateway: 'false' }))[0], 400);
  assert.equal((await call('reset-settings', {}))[1].keep_gateway, true);
  assert.deepEqual(config().magpie, { cli_path: '', ...prev.magpie });
  assert.equal(config().ui.language, 'auto');
  assert.equal(config().limits.consult_timeout_sec, null);
  assert.equal((await call('reset-settings', { keep_gateway: false }))[0], 200);
  assert.equal(config().magpie.base_url, 'http://127.0.0.1:3425');
  assert.equal(config().magpie.api_key, '');
});

test('independent consultations over the same files share a prefix and retry a rejected cache key once', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-prefix-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let chatError;
  const magpie = await startMockMagpie(undefined, { onRequest: (_url, body) => body.prompt_cache_key
    ? { status: 422, json: { error: 'Unrecognized field: prompt_cache_key' } }
    : body.messages?.[2]?.role === 'user' ? chatError : null });
  t.after(() => magpie.close());
  const configPath = join(root, 'config', 'config.json');
  mkdirSync(dirname(configPath));
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: magpie.url },
    tiers: { sonnet: { consult_model: 'codex/gpt-6.2-sol' } } }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  for (const name of ['a.txt', 'b.txt']) writeFileSync(join(workspace, name), name);
  const tools = createExecutionTools({ configPath, sessionsDir: join(root, 'sessions') });
  for (const [goal, paths] of [['first', ['b.txt', 'a.txt']], ['second', ['a.txt', 'b.txt']]]) {
    await tools.consult.execute({ goal, cwd: workspace, file_paths: paths, context: goal, expected_output: goal });
  }
  const bodies = magpie.requests.map((r) => r.body);
  assert.equal(bodies.length, 4);
  assert.ok(bodies[0].prompt_cache_key);
  assert.equal(bodies[0].prompt_cache_key, bodies[2].prompt_cache_key);
  assert.deepEqual(bodies[0].input[0], bodies[2].input[0]);
  assert.match(bodies[0].input[0].content, /a\.txt[\s\S]*b\.txt/);
  for (const index of [0, 2]) {
    const { prompt_cache_key, ...rest } = bodies[index];
    assert.deepEqual(bodies[index + 1], rest);
  }
  const chat = { goal: 'chat', cwd: workspace, file_paths: ['b.txt', 'a.txt'], api_mode: 'chat' };
  for (const status of [400, 422]) {
    chatError = { status, json: { error: 'Conversation roles must alternate user/assistant.' } };
    const session = await tools.consult.execute(chat);
    const [first, retry] = magpie.requests.slice(-2).map((r) => r.body.messages);
    assert.deepEqual(first.map((m) => m.role), ['system', 'user', 'user']);
    assert.deepEqual(first[1], bodies[0].input[0]);
    assert.deepEqual(retry, [first[0], { role: 'user', content: first[1].content + '\n\n' + first[2].content }]);
    await tools.consult.execute({ goal: 'again', session_id: session.session_id, api_mode: 'chat' });
    assert.deepEqual(magpie.requests.at(-2).body.messages.slice(0, 3), first);
    assert.deepEqual(magpie.requests.at(-1).body.messages.slice(2), magpie.requests.at(-2).body.messages.slice(3));
  }
  chatError = { status: 400, json: { error: 'Invalid model parameter' } };
  const before = magpie.requests.length;
  await assert.rejects(tools.consult.execute(chat), /Invalid model parameter/);
  assert.equal(magpie.requests.length, before + 1);
});


test('recovery lock held by a live PID survives an old mtime', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-recover-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'app.json'), lock = state + '.lock', recovery = lock + '.recover';
  writeFileSync(lock, '2147483647 stale-manager');
  const owner = process.pid + ' recovering';
  writeFileSync(recovery, owner);
  utimesSync(recovery, 1, 1);
  const mgr = createAppServerManager({ configPath: join(root, 'config.json'), sessionsDir: root,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: state }, isPidAlive: (pid) => pid === process.pid });
  t.after(() => mgr.stop());
  await mgr.ensureRunning();
  assert.equal(readFileSync(recovery, 'utf8'), owner);
  assert.equal(readFileSync(lock, 'utf8'), '2147483647 stale-manager');
});

test('public ask guards total attachment bytes in assist and over-target conversations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-ask-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gateway = await startMockMagpie();
  t.after(() => gateway.close());
  const cwd = join(root, 'repo'), configPath = join(root, 'config', 'config.json'), sessionsDir = join(root, 'sessions');
  mkdirSync(cwd);
  mkdirSync(dirname(configPath));
  const ask = createGemptTools({ configPath, sessionsDir }).ask;
  const setMode = (work_split, max_total_context_bytes) => writeFileSync(configPath, JSON.stringify({ version: 1,
    magpie: { base_url: gateway.url }, tiers: { sonnet: { consult_model: 'codex/gpt-6.2-sol' } },
    routing_policy: { work_split }, limits: { max_total_context_bytes } }));
  const first = 'a'.repeat(12 * 1024), second = 'b'.repeat(20 * 1024);
  writeFileSync(join(cwd, 'first'), first);
  writeFileSync(join(cwd, 'second'), second);
  const question = host_conversation_id => ask.execute({ goal: 'Review', cwd, tier: 'sonnet', host_conversation_id,
    file_paths: ['first', 'second'] });
  async function checkBudget(host, secondBytes = second.length) {
    const { warnings } = await question(host);
    const input = gateway.requests.at(-1).body.input[0].content;
    assert.ok(input.includes(first));
    assert.ok(input.includes(second.slice(0, secondBytes)));
    if (secondBytes < second.length) {
      assert.ok(!input.includes(second.slice(0, secondBytes + 1)));
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].endsWith(`second: truncated at ${secondBytes} bytes of ${second.length} total bytes`));
    } else assert.deepEqual(warnings, []);
  }
  setMode('assist');
  await checkBudget('assist-host', 4 * 1024);
  setMode('assist', 40 * 1024);
  await checkBudget('assist-host');
  writeFileSync(join(sessionsDir, 'consult-seed.json'), JSON.stringify({ mode: 'consult', turn_details: {
    1: { host_conversation_id: 'heavy-host', served_model: 'codex/gpt-6.2-sol', usage: { input_tokens: 25000 } },
  } }));
  setMode('balanced');
  await checkBudget('heavy-host', 12 * 1024);
  await checkBudget('other-host');
  const { hookStatePath } = await import('../core/config.mjs');
  const { turnFreshControl } = await import('../core/host-fresh.mjs');
  const transcriptPath = join(cwd, 'transcript.jsonl');
  const receipt = (model, input_tokens) => JSON.stringify({ type: 'PLANNER_RESPONSE', model, input_tokens }) + '\n';
  writeFileSync(transcriptPath, receipt('gemini-pro', 100000));
  const state = { routing_key: 'assist:auto:scoped', transcript_path: transcriptPath };
  turnFreshControl('switch-host', state, { sessionsDir, profile: 'balanced' });
  const statePath = hookStatePath(configPath, 'switch-host');
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
  await checkBudget('switch-host');
  appendFileSync(transcriptPath, receipt('codex/gpt-6.2-sol', 25000));
  await checkBudget('switch-host', 12 * 1024);
  setMode('delegate');
  await checkBudget('heavy-host');
});

test('public ask preserves large responses, complete files and native output budgets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-ask-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const long = 'a'.repeat(8 * 1024 * 1024) + '🦋 end';
  let reply = { output_text: long };
  let headers;
  const gateway = await startMockMagpie(undefined, { onRequest: () => ({ json: reply, headers }) });
  t.after(() => gateway.close());
  const configPath = join(root, 'config', 'config.json'), cwd = join(root, 'repo');
  mkdirSync(dirname(configPath));
  mkdirSync(cwd);
  const cfg = { version: 1, magpie: { base_url: gateway.url }, tiers: { sonnet: { consult_model: 'codex/gpt-6.2-sol' } } };
  const save = () => writeFileSync(configPath, JSON.stringify(cfg));
  save();
  const ask = createGemptTools({ configPath, sessionsDir: join(root, 'sessions') }).ask;
  const content = 'é'.repeat(220000) + ' full file';
  writeFileSync(join(cwd, 'input.txt'), content);
  const question = { cwd, goal: 'Review file', tier: 'sonnet', file_paths: ['input.txt'] };
  const received = await ask.execute(question);
  assert.ok(received.text.endsWith(long));
  assert.deepEqual(received.warnings, []);
  assert.equal(Object.hasOwn(gateway.requests.at(-1).body, 'max_output_tokens'), false);
  assert.ok(gateway.requests.at(-1).body.input[0].content.includes(content));
  cfg.limits = { max_context_file_bytes: 5 };
  save();
  reply = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'partial' };
  const partial = await ask.execute({ ...question, max_output_tokens: 7 });
  assert.equal(gateway.requests.at(-1).body.max_output_tokens, 7);
  assert.match(gateway.requests.at(-1).body.input[0].content, /1: éé\n/);
  assert.ok(partial.warnings.some((w) => /truncated at 4 bytes/.test(w)));
  assert.ok(partial.warnings.some((w) => /incomplete.*max_output_tokens/.test(w)));
  reply = { choices: [{ finish_reason: 'length', message: { content: 'chat partial' } }] };
  for (const max of [null, 250000]) {
    const chat = await ask.execute({ goal: 'chat', tier: 'chore', max_output_tokens: max });
    const body = gateway.requests.at(-1).body;
    assert.equal(body.max_tokens, max ?? undefined);
    assert.ok(chat.warnings.some((w) => /token limit.*length/.test(w)));
  }
  await assert.rejects(ask.execute({ ...question, max_output_tokens: 0 }), /Invalid max_output_tokens/);
  headers = { 'content-length': 128 * 1024 * 1024 + 1 };
  await assert.rejects(ask.execute(question), /response exceeds 134217728 bytes/);
});

test('probeMagpie and readMagpieStatus filter unavailable local Magpie models and invalidate on catalog changes', async (t) => {
  const { probeMagpie } = await import('../core/magpie.mjs');
  const { readMagpieStatus } = await import('../magpie_plugin/lib/backend.mjs');
  const root = mkdtempSync(join(tmpdir(), 'gempt-magpie-avail-'));
  const magpieDir = join(root, 'magpie');
  const configPath = join(root, 'config.json');
  mkdirSync(magpieDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const served = [
    'codex/gpt-6.2-sol',
    'codex/gpt-6.2-astra',
    'codex/gpt-5.6-luna',
    'antigravity/gemini-4-hydrogen',
    'opendesign/design-v1',
    'expired-oauth/model-a',
    'westlake-a/deepseek-flash',
    'group/gempt-harness-sonnet',
    'group/gempt-harness-fable',
    'group/westlake-ds',
  ];
  const gateway = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: served.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  t.after(() => gateway.close());
  const port = gateway.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  writeFileSync(configPath, JSON.stringify({ version: 1, magpie: { base_url: baseUrl } }));

  writeFileSync(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: `127.0.0.1:${port}` }));
  writeFileSync(join(magpieDir, 'providers.json'), JSON.stringify({
    providers: [
      { id: 'opendesign', noModels: true },
      { id: 'antigravity', delisted: ['gemini-4-hydrogen'] },
      { id: 'codex', models: ['gpt-5.6-luna'] },
      { id: 'westlake-a', key: 'sk-test', models: ['deepseek-flash'] },
    ],
    groups: [
      { id: 'gempt-harness-sonnet', members: ['codex/gpt-6.2-sol'] },
      { id: 'gempt-harness-fable', members: ['codex/gpt-6.2-astra'] },
      { id: 'westlake-ds', members: ['westlake-a/deepseek-flash'] },
    ],
  }));
  writeFileSync(join(magpieDir, 'logins.json'), JSON.stringify([
    { agent: 'codex', user: 'revoked@example.com', on: true, lapsed: 'sign-in was revoked' },
    { agent: 'codex', user: 'free@example.com', on: true, renewed: '2026-12-03T10:00:00Z' },
    { agent: 'plugin:expired-oauth', user: 'old@example.com', on: true, lapsed: 'expired' },
  ]));
  writeFileSync(join(magpieDir, 'usage.jsonl'), [
    JSON.stringify({ t: '2026-12-03T12:00:00Z', provider: 'codex', model: 'gpt-6.2-sol', req: 'codex/gpt-6.2-sol', status: 400, err: "Codex: The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account." }),
    JSON.stringify({ t: '2026-12-03T12:01:00Z', provider: 'codex', model: 'gpt-6.2-astra', req: 'group/gempt-harness-fable', status: 400, err: "Codex: The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account." }),
    JSON.stringify({ t: '2026-12-03T12:02:00Z', provider: 'codex', model: 'gpt-5.6-luna', req: 'codex/gpt-5.6-luna', status: 429, err: 'rate limit exceeded' }),
    JSON.stringify({ t: '2026-12-03T12:03:00Z', provider: 'codex', model: 'gpt-5.6-luna', req: 'codex/gpt-5.6-luna', status: 200 }),
  ].join('\n') + '\n');

  const filtered = await readMagpieStatus({ configPath, magpieConfigDir: magpieDir, probeTimeoutMs: 2000 });
  assert.equal(filtered.reachable, true);
  assert.deepEqual(filtered.models, ['codex/gpt-5.6-luna', 'westlake-a/deepseek-flash', 'group/westlake-ds']);
  assert.ok(filtered.unavailable_models.includes('codex/gpt-6.2-sol'));
  assert.ok(filtered.unavailable_models.includes('codex/gpt-6.2-astra'));
  assert.ok(filtered.unavailable_models.includes('group/gempt-harness-sonnet'));
  assert.ok(filtered.unavailable_models.includes('group/gempt-harness-fable'));
  assert.ok(filtered.unavailable_models.includes('antigravity/gemini-4-hydrogen'));
  assert.ok(filtered.unavailable_models.includes('opendesign/design-v1'));
  assert.ok(filtered.unavailable_models.includes('expired-oauth/model-a'));

  // Re-signing in with a newer active login timestamp automatically clears the old 400 block and invalidates probeCache.
  writeFileSync(join(magpieDir, 'logins.json'), JSON.stringify([
    { agent: 'codex', user: 'pro@example.com', on: true, seen: '2026-12-03T13:00:00Z' },
    { agent: 'plugin:expired-oauth', user: 'old@example.com', on: true, lapsed: 'expired' },
  ]));
  const recovered = await readMagpieStatus({ configPath, magpieConfigDir: magpieDir, probeTimeoutMs: 2000 });
  assert.ok(recovered.models.includes('codex/gpt-6.2-sol'));
  assert.ok(recovered.models.includes('codex/gpt-6.2-astra'));
  assert.ok(recovered.models.includes('group/gempt-harness-sonnet'));
  assert.ok(recovered.models.includes('group/gempt-harness-fable'));

  // Mismatched gateway.json port never cross-contaminates another local gateway.
  writeFileSync(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:3425' }));
  const unmatched = await probeMagpie(baseUrl, '', 2000, [], { magpieConfigDir: magpieDir });
  assert.equal(unmatched.models.length, served.length);
  assert.deepEqual(unmatched.unavailable_models, []);
});
