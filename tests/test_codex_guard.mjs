import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildCodexSoftCapHandoffGoal,
  computeCodexWorkerCeiling,
  evaluateCodexSessionResume,
  readMagpieCodexPoolState,
  resolveQuotaWorkSplit,
} from '../core/codex-guard.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCooldownGate, runCodexHealthCheck } from '../core/codex-health.mjs';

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
    if (calls === 1) {
      return { status: 200, headers: { 'x-codex-primary-used-percent': '5', 'x-codex-secondary-used-percent': '2' }, text: 'data: {"type":"response.output_text.delta","delta":"A beep."}\n' };
    }
    return { status: 400, headers: { 'x-codex-primary-used-percent': '10', 'x-codex-secondary-used-percent': '30' }, text: JSON.stringify({ error: { message: 'Audio input is not supported by this model.' } }) };
  };

  const first = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0, probeTransportImpl: mockTransport });
  assert.equal(first.ok, true);
  assert.equal(calls, 2);
  assert.equal(first.summary.healthy_astra, 1);
  assert.equal(first.summary.degraded_luna, 1);
  assert.match(first.recommended_pool_command, /good@example\.com/);

  // 1 hour later: must be skipped by 24h cooldown with zero network calls
  const second = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0 + 3600_000, probeTransportImpl: mockTransport });
  assert.equal(calls, 2);
  assert.equal(second.summary.probed, 0);
  assert.equal(second.summary.skipped_cooldown, 2);

  // Explicit --force overrides cooldown
  const third = await runCodexHealthCheck({ configPath: cfgPath, magpieConfigDir: magpieDir, nowMs: t0 + 3600_000, force: true, probeTransportImpl: mockTransport });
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
