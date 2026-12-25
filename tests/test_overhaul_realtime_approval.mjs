import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  addApprovalAllowlistEntry,
  classifyOperation,
  createPendingApproval,
  evaluateApproval,
  readApprovalAllowlist,
  readApprovalDecision,
  resolvePendingApproval,
} from '../core/approval-gate.mjs';
import {
  DEFAULT_APPROVAL_POLICY,
  VALID_APPROVAL_POLICIES,
  editAdvancedSettings,
  editApprovalPolicy,
  getApprovalPolicy,
  normalizeConfig,
  resolveEffectiveConfig,
  setApprovalPolicy,
} from '../core/config.mjs';
import { createSseHub } from '../core/live-events.mjs';
import { runLiveOperation, runSummary } from '../core/live-service.mjs';
import { closeRunStoreCache } from '../core/run-store.mjs';
import { readRun, runDirectory, saveRun } from '../core/runs.mjs';
import { ensureSwarm, getWorker, postBoardMessage, setSwarmTitle } from '../core/swarm-bus.mjs';
import { runSwarmOperation } from '../core/swarm-service.mjs';
import { ensureShareWorktree } from '../core/worktrees.mjs';
import { parseLiveDiffSnapshot, runAppServer } from '../magpie_plugin/lib/app-server-run.mjs';
import { captureTurnCheckpoint } from '../magpie_plugin/lib/exec-worker.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';
import { MAX_LARGE_POST_BYTES, maxPostBytesForPath, startServer } from '../magpie_plugin/lib/server.mjs';

function makeTmp(t, prefix = 'gempt-w2-ra-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    closeRunStoreCache(dir);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

function git(cwd, ...args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
}

function initGitRepo(t, prefix = 'gempt-w2-git-') {
  const root = makeTmp(t, prefix);
  const source = join(root, 'repo');
  mkdirSync(source, { recursive: true });
  git(source, 'init', '-q');
  git(source, 'config', 'user.email', 'test@example.com');
  git(source, 'config', 'user.name', 'Test');
  git(source, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(source, 'alpha.txt'), 'line-1\nline-2\n');
  writeFileSync(join(source, 'beta.txt'), 'beta-base\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'initial');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const env = {
    ...process.env,
    GEMPT_WORKTREES_DIR: join(root, 'worktrees'),
    GEMPT_SESSIONS_DIR: sessionsDir,
  };
  return { root, source, sessionsDir, env };
}

async function fetchPageKey(port) {
  const { status, text } = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
  assert.equal(status, 200);
  const match = /<meta name="gempt-key" content="([^"]+)">/.exec(text);
  assert.ok(match?.[1], 'expected gempt-key meta tag');
  return match[1];
}

function parseSseFrames(buffer) {
  const events = [];
  const blocks = buffer.split('\n\n');
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    const comments = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) comments.push(line.slice(1).trim());
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length) {
      events.push({ event, data: JSON.parse(dataLines.join('\n')) });
    } else if (comments.length) {
      events.push({ comment: comments.join('\n') });
    }
  }
  return events;
}

async function waitForSseEvent(reader, predicate, timeoutMs = 4000) {
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const next = await Promise.race([
      reader.read(),
      sleep(remaining).then(() => ({ timeout: true })),
    ]);
    if (next.timeout) break;
    if (next.done) break;
    buf += decoder.decode(next.value, { stream: true });
    const events = parseSseFrames(buf);
    const found = events.find(predicate);
    if (found) return found;
  }
  throw new Error(`Timed out waiting for SSE event. Received buffer:\n${buf}`);
}

function createFakeWsServer(t, onJsonRpc) {
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    const sendText = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      socket.write(Buffer.concat([header, payload]));
    };
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 2) {
        const opcode = rx[0] & 0x0f;
        const masked = (rx[1] & 0x80) !== 0;
        let len = rx[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rx.length < 4) return;
          len = rx.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rx.length < 10) return;
          len = Number(rx.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (rx.length < offset + maskLen + len) return;
        const mask = masked ? rx.subarray(offset, offset + 4) : null;
        const data = Buffer.from(rx.subarray(offset + maskLen, offset + maskLen + len));
        if (mask) {
          for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        }
        rx = rx.subarray(offset + maskLen + len);
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode === 1) {
          const msg = JSON.parse(data.toString('utf8'));
          onJsonRpc(msg, sendText);
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((done) => {
      server.close(done);
      server.closeAllConnections?.();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port }));
  });
}

test('SSE hub streams live and swarm events, sends keepalive pings, and tears down cleanly on server.close()', async (t) => {
  const root = makeTmp(t);
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  const magpieConfigDir = join(root, 'magpie');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(magpieConfigDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1 }));

  const svc = await startServer({
    port: 0,
    configPath,
    sessionsDir,
    magpieConfigDir,
    manageAppServer: false,
    reaperIntervalMs: 0,
    sseOptions: { pollMs: 40, debounceMs: 10, keepaliveMs: 120 },
  });
  t.after(async () => { await svc.close(); });

  const key = await fetchPageKey(svc.port);

  // Auth & method guards on SSE endpoints
  const unauth = await fetch(`http://127.0.0.1:${svc.port}/api/live/events`);
  assert.equal(unauth.status, 401);
  const badMethod = await fetch(`http://127.0.0.1:${svc.port}/api/live/events`, {
    method: 'POST',
    headers: { 'x-gempt-key': key },
  });
  assert.equal(badMethod.status, 405);

  const runId = 'a'.repeat(32);
  const runDir = runDirectory(runId, sessionsDir);
  mkdirSync(runDir, { recursive: true });
  const stateFile = join(runDir, 'state.json');

  // Connect live SSE via query ?key= (browser EventSource pattern) watching run_id
  const liveCtrl = new AbortController();
  const liveRes = await fetch(
    `http://127.0.0.1:${svc.port}/api/live/events?key=${encodeURIComponent(key)}&run_id=${runId}`,
    { signal: liveCtrl.signal },
  );
  assert.equal(liveRes.status, 200);
  assert.match(liveRes.headers.get('content-type') || '', /text\/event-stream/i);
  assert.match(liveRes.headers.get('cache-control') || '', /no-cache/i);
  const liveReader = liveRes.body.getReader();

  // Wait for initial connected comment or keepalive ping
  const connected = await waitForSseEvent(liveReader, (e) => e.comment === 'connected' || e.comment === 'ping');
  assert.ok(connected.comment);

  // Mutate run state -> should emit event: live with kind "runs"
  saveRun(stateFile, {
    run_id: runId,
    session_id: 'exec-sse-1',
    state: 'running',
    cwd: root,
    goal: 'test sse',
    created_at: new Date().toISOString(),
  }, { sessionsDir });

  const runsEvt = await waitForSseEvent(liveReader, (e) => e.event === 'live' && e.data?.kind === 'runs');
  assert.equal(runsEvt.event, 'live');
  assert.equal(typeof runsEvt.data.seq, 'number');
  assert.equal(typeof runsEvt.data.ts, 'number');

  // Append to events.jsonl -> should emit event: live with kind "stream"
  appendFileSync(join(runDir, 'events.jsonl'), JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'hi' } }) + '\n');
  const streamEvt = await waitForSseEvent(liveReader, (e) => e.event === 'live' && e.data?.kind === 'stream');
  assert.equal(streamEvt.data.kind, 'stream');

  // Connect swarm SSE via x-gempt-key header
  const swarmCtrl = new AbortController();
  const swarmRes = await fetch(`http://127.0.0.1:${svc.port}/api/swarm/events?swarm_id=sw-sse`, {
    headers: { 'x-gempt-key': key },
    signal: swarmCtrl.signal,
  });
  assert.equal(swarmRes.status, 200);
  const swarmReader = swarmRes.body.getReader();
  await waitForSseEvent(swarmReader, (e) => e.comment === 'connected' || e.comment === 'ping');

  await ensureSwarm({ swarmId: 'sw-sse', cwd: root, sessionsDir });
  await postBoardMessage('sw-sse', { from: 'coordinator', kind: 'message', text: 'hello sse' }, { sessionsDir });

  const swarmEvt = await waitForSseEvent(swarmReader, (e) => e.event === 'swarm');
  assert.equal(swarmEvt.event, 'swarm');
  assert.equal(swarmEvt.data.swarm_id, 'sw-sse');
  assert.equal(typeof swarmEvt.data.seq, 'number');

  // Verify keepalive ping arrives
  const pingEvt = await waitForSseEvent(swarmReader, (e) => e.comment === 'ping');
  assert.equal(pingEvt.comment, 'ping');

  // Verify server.close() destroys open SSE connections immediately without hanging!
  assert.ok(svc.sseHub.clientCount >= 2);
  const closeStart = performance.now();
  await svc.close();
  const closeElapsed = performance.now() - closeStart;
  assert.equal(svc.sseHub.clientCount, 0);
  assert.ok(closeElapsed < 2000, `server.close() should finish quickly with open SSE sockets, took ${closeElapsed}ms`);

  // Clean up client readers
  liveCtrl.abort();
  swarmCtrl.abort();
  await liveReader.cancel().catch(() => {});
  await swarmReader.cancel().catch(() => {});
});

test('createSseHub direct unit check handles notifyLive/notifySwarm and close()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gempt-sse-unit-'));
  try {
    const hub = createSseHub({ sessionsDir: dir, pollMs: 0, keepaliveMs: 0, debounceMs: 0 });
    const req = new EventEmitter();
    const chunks = [];
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      write(chunk) { chunks.push(String(chunk)); },
      end() { this.writableEnded = true; },
      destroy() { this.destroyed = true; },
    });
    hub.handleRequest(req, res, { channel: 'live', url: new URL('http://127.0.0.1/api/live/events') });
    assert.equal(hub.clientCount, 1);
    hub.notifyLive('runs');
    assert.ok(chunks.some((c) => c.includes('event: live') && c.includes('"kind":"runs"')));
    hub.close();
    assert.equal(hub.clientCount, 0);
    assert.equal(res.writableEnded, true);
    assert.equal(res.destroyed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLiveDiffSnapshot parses unified diffs and caps raw_preview at 64 KB safely', () => {
  const sampleDiff = [
    'diff --git a/src/a.js b/src/a.js',
    'index 111..222 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,3 @@',
    ' line1',
    '-old',
    '+new1',
    '+new2',
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1,2 @@',
    '+export const x = 1;',
    '+export const y = 2;',
  ].join('\n');

  const snap = parseLiveDiffSnapshot({ diff: sampleDiff });
  assert.equal(snap.truncated, false);
  assert.equal(snap.files.length, 2);
  assert.deepEqual(snap.files[0], { path: 'src/a.js', status: 'modified', added: 2, removed: 1 });
  assert.deepEqual(snap.files[1], { path: 'src/new.js', status: 'added', added: 2, removed: 0 });
  assert.equal(snap.total_added, 4);
  assert.equal(snap.total_removed, 1);

  // Oversized UTF-8 diff gets capped cleanly at 64 KB without invalid UTF-8 replacement chars
  const bigDiff = 'diff --git a/big.txt b/big.txt\n--- a/big.txt\n+++ b/big.txt\n@@ -0,0 +1 @@\n+' + '汉'.repeat(30_000);
  const capped = parseLiveDiffSnapshot({ diff: bigDiff });
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.raw_preview, 'utf8') <= 64 * 1024);
  assert.equal(capped.raw_preview.includes('\uFFFD'), false);
});

test('runAppServer captures turn/diff/updated into progress.live_diff without bloating events.jsonl', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  const runId = 'b'.repeat(32);
  const runDir = runDirectory(runId, sessionsDir);
  mkdirSync(runDir, { recursive: true });
  const runFile = join(runDir, 'state.json');
  writeFileSync(configPath, JSON.stringify({ version: 1 }));
  writeFileSync(runFile, JSON.stringify({
    run_id: runId,
    session_id: 'exec-live-diff',
    state: 'running',
    cwd: root,
    goal: 'capture live diff',
    started_at: new Date().toISOString(),
  }));

  const gatewayUrl = 'http://127.0.0.1:3425';
  const authToken = 'test_token_12345';
  const { port } = await createFakeWsServer(t, (msg, send) => {
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { serverInfo: { name: 'mock' } } });
    } else if (msg.method === 'thread/start') {
      send({
        id: msg.id,
        result: {
          thread: { id: 'th-1' },
          cwd: root,
          sandbox: { type: 'workspaceWrite' },
          modelProvider: 'gempt_gateway',
          model: 'codex/test',
        },
      });
    } else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'tu-1' } } });
      send({ method: 'turn/started', params: { threadId: 'th-1', turnId: 'tu-1' } });
      send({
        method: 'turn/diff/updated',
        params: {
          threadId: 'th-1',
          turnId: 'tu-1',
          diff: 'diff --git a/demo.js b/demo.js\n--- a/demo.js\n+++ b/demo.js\n@@ -1 +1,2 @@\n-old\n+new\n+added\n',
        },
      });
      send({
        method: 'item/completed',
        params: { threadId: 'th-1', turnId: 'tu-1', item: { id: 'm1', type: 'agentMessage', text: 'Done updating demo.js' } },
      });
      send({
        method: 'turn/completed',
        params: { threadId: 'th-1', turnId: 'tu-1', turn: { id: 'tu-1', status: 'completed', items: [] } },
      });
    }
  });

  const appStateFile = join(root, 'app-server.json');
  writeFileSync(appStateFile, JSON.stringify({
    status: 'running',
    ws_url: `ws://127.0.0.1:${port}`,
    auth_header: 'authorization',
    auth_token: authToken,
    gateway_url: gatewayUrl,
  }));

  const env = { ...process.env, GEMPT_APP_SERVER_STATE: appStateFile };
  const result = await runAppServer({
    configPath,
    env,
    runFile,
    sessionId: 'exec-live-diff',
    onIdentity: () => {},
    prompt: 'edit demo.js',
    cwd: root,
    model: 'codex/test',
    effort: 'medium',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
    gatewayUrl,
    timeoutSec: 30,
    sessionsDir,
  });

  assert.equal(result.text, 'Done updating demo.js');
  const persisted = JSON.parse(readFileSync(runFile, 'utf8'));
  assert.ok(persisted.progress?.live_diff, 'progress.live_diff must be persisted');
  assert.equal(persisted.progress.live_diff.files.length, 1);
  assert.deepEqual(persisted.progress.live_diff.files[0], { path: 'demo.js', status: 'modified', added: 2, removed: 1 });
  assert.ok(persisted.progress.live_diff.raw_preview.includes('+added'));
  assert.ok(persisted.progress.touched_files.includes('demo.js'));

  const journalRaw = readFileSync(join(runDir, 'events.jsonl'), 'utf8');
  assert.equal(journalRaw.includes('turn/diff/updated'), false, 'raw turn/diff/updated must not bloat events.jsonl');

  const summary = runSummary(persisted);
  assert.equal(summary.progress.live_diff.files[0].path, 'demo.js');
  assert.ok(summary.progress.live_diff.raw_preview.includes('+added'));
});

test('captureTurnCheckpoint, GET /api/live/checkpoint-diff, and POST /api/live/rollback work end-to-end', async (t) => {
  const { root, source, sessionsDir, env } = initGitRepo(t);
  const nonGitDir = join(root, 'not-a-repo');
  mkdirSync(nonGitDir, { recursive: true });

  // Fail-open on non-git directory
  const skipped = captureTurnCheckpoint(nonGitDir, env);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, true);

  // Capture real checkpoint before edits
  const cp = captureTurnCheckpoint(source, env);
  assert.equal(cp.ok, true);
  assert.match(cp.oid, /^[0-9a-f]{40}$/);

  const runId = 'c'.repeat(32);
  const runDir = runDirectory(runId, sessionsDir);
  mkdirSync(runDir, { recursive: true });
  saveRun(join(runDir, 'state.json'), {
    run_id: runId,
    session_id: 'exec-cp-1',
    state: 'finished',
    access: 'change',
    cwd: source,
    goal: 'edit tracked file',
    turn_checkpoint_oid: cp.oid,
    created_at: new Date().toISOString(),
  }, { sessionsDir });

  // Mutate workspace after checkpoint
  writeFileSync(join(source, 'alpha.txt'), 'line-1\nMUTATED\n');
  writeFileSync(join(source, 'created.txt'), 'brand new file\n');

  const diffReply = await dispatchPageApi({
    method: 'GET',
    url: new URL(`http://127.0.0.1:3498/api/live/checkpoint-diff?run_id=${runId}`),
    readBody: async () => ({}),
    opaqueOrigin: false,
  }, { sessionsDir, env, root: source });
  assert.equal(diffReply.status, 200);
  assert.equal(diffReply.body.ok, true);
  assert.equal(diffReply.body.checkpoint_oid, cp.oid);
  assert.equal(diffReply.body.changed, true);
  assert.ok(diffReply.body.diff.includes('MUTATED'));
  assert.ok(diffReply.body.files.some((f) => f.path === 'alpha.txt'));
  assert.ok(diffReply.body.files.some((f) => f.path === 'created.txt'));

  // Rollback via API
  const rbReply = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/live/rollback'),
    readBody: async () => ({ run_id: runId }),
    opaqueOrigin: false,
  }, { sessionsDir, env, root: source });
  assert.equal(rbReply.status, 200);
  assert.equal(rbReply.body.ok, true);
  assert.equal(rbReply.body.rolled_back_to, cp.oid);
  assert.equal(readFileSync(join(source, 'alpha.txt'), 'utf8'), 'line-1\nline-2\n');
  assert.equal(existsSync(join(source, 'created.txt')), false);

  const afterRecord = readRun(runId, sessionsDir);
  assert.equal(afterRecord.rolled_back_to, cp.oid);
});

test('approval_policy config option and approval-gate classify, gate, approve_once, allow_pattern, and deny', async (t) => {
  const root = makeTmp(t);
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1, routing_policy: {} }));

  // Default backward-compatible policy is "auto"
  assert.deepEqual([...VALID_APPROVAL_POLICIES], ['auto', 'gate_destructive', 'strict']);
  assert.equal(DEFAULT_APPROVAL_POLICY, 'auto');
  assert.equal(getApprovalPolicy({}), 'auto');
  assert.equal(normalizeConfig({}).approval_policy, 'auto');

  const setRes = setApprovalPolicy('gate_destructive', { configPath });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.approval_policy, 'gate_destructive');
  const stored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(getApprovalPolicy(stored), 'gate_destructive');
  assert.equal(normalizeConfig(stored).approval_policy, 'gate_destructive');
  assert.equal(editApprovalPolicy({ data: stored, path: configPath }, 'bogus').ok, false);
  assert.equal(editAdvancedSettings({ data: stored }, 'routing_policy', { approval_policy: 'strict' }).next.routing_policy.approval_policy, 'strict');
  assert.equal(getApprovalPolicy(resolveEffectiveConfig(stored, null)), 'gate_destructive');

  // Classification coverage
  assert.equal(classifyOperation({ kind: 'command', command: 'rm -rf /tmp/foo' }).destructive, true);
  assert.equal(classifyOperation({ kind: 'command', command: 'git push --force origin main' }).destructive, true);
  assert.equal(classifyOperation({ kind: 'command', command: 'git reset --hard HEAD~2' }).destructive, true);
  assert.equal(classifyOperation({ kind: 'command', command: 'psql -c "DROP TABLE users;"' }).destructive, true);
  assert.equal(classifyOperation({
    kind: 'file_write',
    path: 'other/secret.env',
    ownedPaths: ['src/**'],
    cwd: root,
  }).outOfScope, true);
  assert.equal(classifyOperation({
    kind: 'command',
    command: 'curl https://example.com',
    networkApprovalContext: { host: 'example.com' },
  }).escalation, true);

  // Policy evaluation: auto vs gate_destructive vs strict
  const rmOp = { kind: 'command', command: 'rm -rf build/' };
  const safeTestOp = { kind: 'command', command: 'npm test' };
  const readOp = { kind: 'read', path: 'README.md' };
  assert.equal(evaluateApproval({ policy: 'auto', operation: rmOp }).action, 'allow');
  assert.equal(evaluateApproval({ policy: 'gate_destructive', operation: rmOp }).action, 'require_approval');
  assert.equal(evaluateApproval({ policy: 'gate_destructive', operation: safeTestOp }).action, 'allow');
  assert.equal(evaluateApproval({ policy: 'strict', operation: safeTestOp }).action, 'require_approval');
  assert.equal(evaluateApproval({ policy: 'strict', operation: readOp }).action, 'allow');

  // Pending approval lifecycle + POST /api/live/approve (approve_once, allow_pattern, deny)
  const runId = 'd'.repeat(32);
  const runDir = runDirectory(runId, sessionsDir);
  mkdirSync(runDir, { recursive: true });
  saveRun(join(runDir, 'state.json'), {
    run_id: runId,
    session_id: 'exec-apr-1',
    state: 'running',
    cwd: root,
    goal: 'clean build',
    created_at: new Date().toISOString(),
  }, { sessionsDir });

  // 1) approve_once
  const p1 = createPendingApproval(runId, rmOp, { sessionsDir });
  assert.equal(readRun(runId, sessionsDir).state, 'waiting_approval');
  const liveSnap = await runLiveOperation('runs', { scope: 'all' }, { sessionsDir, configPath, root });
  const runItem = liveSnap.runs.find((r) => r.run_id === runId);
  assert.equal(runItem.state, 'waiting_approval');
  assert.equal(runItem.pending_approval.id, p1.id);
  assert.equal(runItem.pending_approval.command, 'rm -rf build/');

  const resOnce = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/live/approve'),
    readBody: async () => ({ run_id: runId, approval_id: p1.id, decision: 'approve_once' }),
    opaqueOrigin: false,
  }, { sessionsDir, configPath, root });
  assert.equal(resOnce.status, 200);
  assert.equal(resOnce.body.decision, 'approve_once');
  assert.equal(readApprovalDecision(runDir, p1.id)?.decision, 'approve_once');
  assert.equal(readRun(runId, sessionsDir).pending_approval, null);
  assert.equal(readRun(runId, sessionsDir).state, 'running');

  // 2) allow_pattern does NOT persist destructive/high-risk rules, but persists safe strict-mode commands
  const p2 = createPendingApproval(runId, { kind: 'command', command: 'git reset --hard HEAD' }, { sessionsDir });
  const resAllow = resolvePendingApproval(runId, {
    approval_id: p2.id,
    decision: 'allow_pattern',
    pattern: 'git reset --hard *',
  }, { sessionsDir });
  assert.equal(resAllow.ok, true);
  assert.equal(resAllow.allowlist_entry, undefined);
  const destructiveAllowlist = readApprovalAllowlist({ sessionsDir, sessionId: 'exec-apr-1', cwd: root });
  assert.equal(destructiveAllowlist.some((entry) => entry.pattern === 'git reset --hard *'), false);
  assert.equal(
    evaluateApproval({ policy: 'gate_destructive', operation: { kind: 'command', command: 'git reset --hard origin/main' }, allowlist: destructiveAllowlist }).action,
    'require_approval',
  );

  const p2Safe = createPendingApproval(runId, { kind: 'command', command: 'npm test', cwd: root }, { sessionsDir });
  const resAllowSafe = resolvePendingApproval(runId, {
    approval_id: p2Safe.id,
    decision: 'allow_pattern',
    pattern: 'npm test',
  }, { sessionsDir });
  assert.equal(resAllowSafe.ok, true);
  assert.ok(resAllowSafe.allowlist_entry);
  const safeAllowlist = readApprovalAllowlist({ sessionsDir, sessionId: 'exec-apr-1', cwd: root });
  assert.ok(safeAllowlist.some((entry) => entry.pattern === 'npm test'));
  assert.equal(
    evaluateApproval({ policy: 'strict', operation: { kind: 'command', command: 'npm test', cwd: root, sessionId: 'exec-apr-1' }, allowlist: safeAllowlist }).action,
    'allow',
  );

  // 3) deny with feedback
  const p3 = createPendingApproval(runId, { kind: 'command', command: 'git push --force' }, { sessionsDir });
  const resDeny = resolvePendingApproval(runId, {
    approval_id: p3.id,
    decision: 'deny',
    feedback: 'Never force-push to main; open a PR branch instead.',
  }, { sessionsDir });
  assert.equal(resDeny.decision, 'deny');
  assert.equal(resDeny.feedback, 'Never force-push to main; open a PR branch instead.');
  assert.equal(readApprovalDecision(runDir, p3.id)?.feedback, 'Never force-push to main; open a PR branch instead.');

  // Direct allowlist addition helper
  const direct = addApprovalAllowlistEntry({ sessionsDir, cwd: root, pattern: 'src/**', scope: 'workspace' });
  assert.equal(direct.pattern, 'src/**');
});

test('POST body limit allows 256 KB on mid-run/swarm/worktree routes while preserving 8 KB cap on generic routes', async (t) => {
  assert.equal(maxPostBytesForPath('/api/live/reply'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/live/steer'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/live/approve'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/live/retry'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/swarm/post'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/swarm/add'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/worktree/apply'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/worktree/discard'), MAX_LARGE_POST_BYTES);
  assert.equal(maxPostBytesForPath('/api/settings'), 8192);

  const root = makeTmp(t);
  const configPath = join(root, 'config.json');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1 }));
  await ensureSwarm({ swarmId: 'sw-big-post', cwd: root, sessionsDir });

  const svc = await startServer({
    port: 0,
    configPath,
    sessionsDir,
    manageAppServer: false,
    reaperIntervalMs: 0,
  });
  t.after(async () => { await svc.close(); });
  const key = await fetchPageKey(svc.port);

  // 48 KB post to /api/swarm/post succeeds (would have been 413 under old 8 KB cap!)
  const largeText = 'log-line-'.repeat(5500); // ~49.5 KB
  const bigOk = await fetch(`http://127.0.0.1:${svc.port}/api/swarm/post`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gempt-key': key },
    body: JSON.stringify({ swarm_id: 'sw-big-post', text: largeText }),
  });
  assert.equal(bigOk.status, 200);
  const posted = await bigOk.json();
  assert.equal(posted.ok, true);

  // Generic /api/settings still rejects >8 KB with 413
  const genericTooBig = await fetch(`http://127.0.0.1:${svc.port}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gempt-key': key },
    body: JSON.stringify({ padding: 'x'.repeat(10_000) }),
  });
  assert.equal(genericTooBig.status, 413);

  // >256 KB on /api/swarm/post still rejected with 413
  const overCap = await fetch(`http://127.0.0.1:${svc.port}/api/swarm/post`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gempt-key': key },
    body: JSON.stringify({ swarm_id: 'sw-big-post', text: 'z'.repeat(270_000) }),
  });
  assert.equal(overCap.status, 413);
});

test('POST /api/live/retry re-launches failed/interrupted runs with overrides and rejects active/finished runs', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  const magpieConfigDir = join(root, 'magpie');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(magpieConfigDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({ version: 1 }));

  const failedId = 'e'.repeat(32);
  const failedDir = runDirectory(failedId, sessionsDir);
  mkdirSync(failedDir, { recursive: true });
  saveRun(join(failedDir, 'state.json'), {
    run_id: failedId,
    session_id: 'exec-retry-orig',
    state: 'failed',
    access: 'change',
    cwd: root,
    source_cwd: root,
    worktree_path: join(root, 'wt-old'),
    goal: 'Fix the race condition in worker startup',
    title: 'Fix race',
    model: 'codex/gpt-6.2-sol',
    tier: 'sonnet',
    verify_cmd: 'npm test',
    owned_paths: ['core/**'],
    execution_timeout_sec: 300,
    error: 'boom',
    created_at: new Date().toISOString(),
  }, { sessionsDir });

  const capturedCalls = [];
  const dispatchRunImpl = async (args) => {
    capturedCalls.push(args);
    return {
      run_id: 'f'.repeat(32),
      session_id: 'exec-retry-new',
      state: 'queued',
      cwd: args.cwd,
      goal: args.goal,
      model: args.model,
      tier: args.tier,
      created_at: new Date().toISOString(),
    };
  };

  const retryReply = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/live/retry'),
    readBody: async () => ({
      run_id: failedId,
      model: 'codex/gpt-6.2-astra',
      tier: 'opus',
      reasoning_effort: 'high',
    }),
    opaqueOrigin: false,
  }, { sessionsDir, configPath, magpieConfigDir, root, dispatchRunImpl });

  assert.equal(retryReply.status, 200);
  assert.equal(retryReply.body.ok, true);
  assert.equal(retryReply.body.retried_from, failedId);
  assert.equal(retryReply.body.run_id, 'f'.repeat(32));
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].goal, 'Fix the race condition in worker startup');
  assert.equal(capturedCalls[0].cwd, root);
  assert.equal(capturedCalls[0].workspace, 'share');
  assert.equal(capturedCalls[0].access, 'change');
  assert.equal(capturedCalls[0].model, 'codex/gpt-6.2-astra');
  assert.equal(capturedCalls[0].tier, 'opus');
  assert.equal(capturedCalls[0].reasoning_effort, 'high');
  assert.equal(capturedCalls[0].verify_cmd, 'npm test');
  assert.deepEqual(capturedCalls[0].owned_paths, ['core/**']);

  // Finished run cannot be retried
  const doneId = '1'.repeat(32);
  mkdirSync(runDirectory(doneId, sessionsDir), { recursive: true });
  saveRun(join(runDirectory(doneId, sessionsDir), 'state.json'), {
    run_id: doneId,
    session_id: 'exec-done',
    state: 'finished',
    cwd: root,
    goal: 'already done',
    created_at: new Date().toISOString(),
  }, { sessionsDir });
  await assert.rejects(
    () => runLiveOperation('retry', { run_id: doneId }, { sessionsDir, configPath, root, dispatchRunImpl }),
    (err) => err.status === 409,
  );
});

test('Worktree API routes wire /api/worktree/diff, /api/worktree/apply options, and /api/worktree/discard', async (t) => {
  const { root, source, sessionsDir, env } = initGitRepo(t);
  const wt = ensureShareWorktree(source, 'exec-wt-api', env);
  const runId = '2'.repeat(32);
  mkdirSync(runDirectory(runId, sessionsDir), { recursive: true });
  saveRun(join(runDirectory(runId, sessionsDir), 'state.json'), {
    run_id: runId,
    session_id: 'exec-wt-api',
    state: 'finished',
    access: 'change',
    cwd: wt.cwd,
    worktree_path: wt.worktree_root,
    source_cwd: source,
    worktree_base_oid: wt.base_oid,
    goal: 'update alpha and beta',
    created_at: new Date().toISOString(),
  }, { sessionsDir });

  writeFileSync(join(wt.cwd, 'alpha.txt'), 'line-1\nline-2\nalpha-changed\n');
  writeFileSync(join(wt.cwd, 'beta.txt'), 'beta-changed\n');

  // 1) GET /api/worktree/diff via worktree_path
  const diffRes = await dispatchPageApi({
    method: 'GET',
    url: new URL(`http://127.0.0.1:3498/api/worktree/diff?worktree_path=${encodeURIComponent(wt.worktree_root)}`),
    readBody: async () => ({}),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(diffRes.status, 200);
  assert.equal(diffRes.body.ok, true);
  assert.equal(diffRes.body.run_id, runId);
  assert.ok(Array.isArray(diffRes.body.file_diffs));
  assert.equal(diffRes.body.file_diffs.length, 2);

  // 2) workspaceScope enforcement rejects out-of-scope apply
  const otherDir = join(root, 'unrelated-scope');
  mkdirSync(otherDir, { recursive: true });
  const scopedReject = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/worktree/apply'),
    readBody: async () => ({ run_id: runId, check: true, workspaceScope: [otherDir] }),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(scopedReject.status, 403);
  assert.equal(scopedReject.body.code, 'workspace_out_of_scope');

  // 3) Dry-run check + selective files + threeWay passthrough
  const checkRes = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/worktree/apply'),
    readBody: async () => ({ run_id: runId, check: true, files: ['alpha.txt'], threeWay: true, workspaceScope: [source] }),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.body.ok, true);
  assert.equal(checkRes.body.checked, true);
  assert.equal(checkRes.body.applied, false);
  // Source repo unchanged on dry-run check
  assert.equal(readFileSync(join(source, 'alpha.txt'), 'utf8'), 'line-1\nline-2\n');

  // 4) Export branch passthrough
  const branchRes = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/worktree/apply'),
    readBody: async () => ({ run_id: runId, exportBranch: 'gempt/test-export', files: ['alpha.txt'] }),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(branchRes.status, 200);
  assert.equal(branchRes.body.ok, true);
  assert.equal(branchRes.body.branch, 'gempt/test-export');

  // 5) Selective apply of alpha.txt only
  const applyRes = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/worktree/apply'),
    readBody: async () => ({ run_id: runId, files: ['alpha.txt'], threeWay: true }),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.body.ok, true);
  assert.match(readFileSync(join(source, 'alpha.txt'), 'utf8'), /alpha-changed/);
  assert.equal(readFileSync(join(source, 'beta.txt'), 'utf8'), 'beta-base\n');

  // 6) Discard worktree by worktree_path
  const discardRes = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/worktree/discard'),
    readBody: async () => ({ worktree_path: wt.worktree_root, force: true }),
    opaqueOrigin: false,
  }, { sessionsDir, env });
  assert.equal(discardRes.status, 200);
  assert.equal(discardRes.body.ok, true);
  assert.equal(existsSync(wt.worktree_root), false);
});

test('POST /api/swarm/add spawns a worker into an existing swarm and GET /api/models returns model catalog shape', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  const magpieConfigDir = join(root, 'magpie');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(magpieConfigDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    routing_policy: { work_split: 'balanced' },
    execution: { default_cli: 'auto' },
  }));

  await setSwarmTitle('sw-add-api', 'Add Worker Test', { cwd: root, sessionsDir });

  const dispatched = [];
  const dispatchRunImpl = async (args) => {
    dispatched.push(args);
    return {
      run_id: args.run_id,
      session_id: 'exec-sw-worker-1',
      cli: args.cli || 'codex',
      model: args.model || 'codex/gpt-6.2-sol',
      cwd: args.cwd,
      source_cwd: args.cwd,
      worktree_path: null,
      state: 'queued',
    };
  };

  const addRes = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/swarm/add'),
    readBody: async () => ({
      swarm_id: 'sw-add-api',
      name: 'ui-helper',
      brief: 'Audit the CSS variables and report contrast gaps.',
      role: 'scout',
      model: 'codex/gpt-6.2-sol',
      workspace: 'inherit',
    }),
    opaqueOrigin: false,
  }, { sessionsDir, configPath, magpieConfigDir, root, dispatchRunImpl });

  assert.equal(addRes.status, 200);
  assert.equal(addRes.body.ok, true);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].swarm_agent, 'ui-helper');
  assert.equal(dispatched[0].model, 'codex/gpt-6.2-sol');

  const worker = await getWorker('sw-add-api', 'ui-helper', { sessionsDir });
  assert.ok(worker);
  assert.equal(worker.role, 'scout');
  assert.equal(worker.model, 'codex/gpt-6.2-sol');

  // Reject invalid swarm add payloads
  await assert.rejects(
    () => runSwarmOperation('add', { swarm_id: 'sw-add-api', name: 'ui-helper', brief: '   ' }, { sessionsDir, configPath, root, dispatchRunImpl }),
    (err) => err.status === 400,
  );

  // GET /api/models returns clean structured catalog even when gateway is unreachable
  const modelsRes = await dispatchPageApi({
    method: 'GET',
    url: new URL('http://127.0.0.1:3498/api/models'),
    readBody: async () => ({}),
    opaqueOrigin: false,
  }, { sessionsDir, configPath, probeTimeoutMs: 100 });
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.body.ok, true);
  assert.ok(Array.isArray(modelsRes.body.models));
});

test('runAppServer pauses in waiting_approval under gate_destructive policy and resumes after POST /api/live/approve', async (t) => {
  const root = makeTmp(t);
  const sessionsDir = join(root, 'sessions');
  const configPath = join(root, 'config.json');
  const runId = '3'.repeat(32);
  const runDir = runDirectory(runId, sessionsDir);
  mkdirSync(runDir, { recursive: true });
  const runFile = join(runDir, 'state.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    routing_policy: { approval_policy: 'gate_destructive' },
  }));
  writeFileSync(runFile, JSON.stringify({
    run_id: runId,
    session_id: 'exec-gate-live',
    state: 'running',
    cwd: root,
    goal: 'test interactive approval gate',
    started_at: new Date().toISOString(),
  }));

  const gatewayUrl = 'http://127.0.0.1:3425';
  const authToken = 'gate_token_12345';
  const approvalDecisions = [];
  const { port } = await createFakeWsServer(t, (msg, send) => {
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { serverInfo: { name: 'mock' } } });
    } else if (msg.method === 'thread/start') {
      send({
        id: msg.id,
        result: {
          thread: { id: 'th-apr' },
          cwd: root,
          sandbox: { type: 'workspaceWrite' },
          modelProvider: 'gempt_gateway',
          model: 'codex/test',
        },
      });
    } else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'tu-apr' } } });
      send({ method: 'turn/started', params: { threadId: 'th-apr', turnId: 'tu-apr' } });
      send({
        id: 77,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'th-apr', turnId: 'tu-apr', command: 'rm -rf dist/' },
      });
    } else if (msg.id === 77 && msg.result) {
      approvalDecisions.push(msg.result);
      send({
        method: 'item/completed',
        params: { threadId: 'th-apr', turnId: 'tu-apr', item: { id: 'm-apr', type: 'agentMessage', text: 'Completed after approval.' } },
      });
      send({
        method: 'turn/completed',
        params: { threadId: 'th-apr', turnId: 'tu-apr', turn: { id: 'tu-apr', status: 'completed', items: [] } },
      });
    }
  });

  const appStateFile = join(root, 'app-server.json');
  writeFileSync(appStateFile, JSON.stringify({
    status: 'running',
    ws_url: `ws://127.0.0.1:${port}`,
    auth_header: 'authorization',
    auth_token: authToken,
    gateway_url: gatewayUrl,
  }));

  const runPromise = runAppServer({
    configPath,
    env: { ...process.env, GEMPT_APP_SERVER_STATE: appStateFile },
    runFile,
    sessionId: 'exec-gate-live',
    onIdentity: () => {},
    prompt: 'clean dist',
    cwd: root,
    model: 'codex/test',
    effort: 'medium',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    gatewayUrl,
    timeoutSec: 30,
    sessionsDir,
  });

  // Poll until state transitions to waiting_approval
  let pending;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const state = JSON.parse(readFileSync(runFile, 'utf8'));
    if (state.state === 'waiting_approval' && state.pending_approval) {
      pending = state.pending_approval;
      break;
    }
    await sleep(25);
  }
  assert.ok(pending, 'run should enter waiting_approval for destructive rm -rf');
  assert.equal(pending.command, 'rm -rf dist/');
  assert.equal(pending.risk, 'critical');

  const approved = await dispatchPageApi({
    method: 'POST',
    url: new URL('http://127.0.0.1:3498/api/live/approve'),
    readBody: async () => ({ run_id: runId, approval_id: pending.id, decision: 'approve_once' }),
    opaqueOrigin: false,
  }, { sessionsDir, configPath, root });
  assert.equal(approved.status, 200);

  const finished = await runPromise;
  assert.equal(finished.text, 'Completed after approval.');
  assert.deepEqual(approvalDecisions, [{ decision: 'accept' }]);
});
