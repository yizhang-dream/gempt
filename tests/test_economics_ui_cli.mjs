import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { recordEconomistDecision, updateEconomistActualUsage } from '../core/economist-telemetry.mjs';
import { listIndexedRunEntries, readIndexedRun, upsertRunIndex } from '../core/run-store.mjs';
import { readEconomics, readState, updateSettings } from '../magpie_plugin/lib/backend.mjs';
import { dispatchPageApi } from '../magpie_plugin/lib/page-api.mjs';
import { mountAdvancedSettings } from '../magpie_plugin/ui/advanced-settings.js';
import { createHttpTransport } from '../magpie_plugin/ui/http.js';
import { renderEconomistTelemetry } from '../magpie_plugin/ui/modules/console-economics.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'bin', 'gempt.mjs');

function makeTempFixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const sessionsDir = join(root, 'sessions');
  const magpieDir = join(root, 'magpie');
  const configPath = join(root, 'config.json');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(magpieDir, { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    magpie: { base_url: 'http://127.0.0.1:1' },
    routing_policy: { work_split: 'balanced' },
  }));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return { root, sessionsDir, magpieDir, configPath };
}

function seedTelemetry(sessionsDir) {
  recordEconomistDecision(sessionsDir, {
    run_id: '1'.repeat(32),
    session_id: 'exec-s1',
    host_conversation_id: 'conv-a',
    mode: 'active',
    chosen_action: 'continue',
    applied_action: 'continue',
    reason: 'warm cache sticky',
    requested_model: 'codex/gpt-6.2-sol',
    selected_model: 'codex/gpt-6.2-sol',
    requested_effort: 'medium',
    selected_effort: 'medium',
    baseline_fresh_cost: 24000,
    chosen_est_cost: 9000,
    est_savings_tokens: 15000,
    est_savings_ratio: 0.625,
    classifier: { used: true, fallback: false, model: 'westlake-a/deepseek-flash', latency_ms: 42 },
  });
  updateEconomistActualUsage(sessionsDir, '1'.repeat(32), {
    input_tokens: 20000,
    cached_input_tokens: 18000,
    output_tokens: 500,
  });

  recordEconomistDecision(sessionsDir, {
    run_id: '2'.repeat(32),
    session_id: 'exec-s2',
    host_conversation_id: 'conv-b',
    mode: 'shadow',
    chosen_action: 'compact',
    applied_action: 'fresh',
    reason: 'shadow observation',
    requested_model: 'codex/gpt-6.2-sol',
    selected_model: 'codex/gpt-6.2-sol',
    requested_effort: 'high',
    selected_effort: 'medium',
    baseline_fresh_cost: 20000,
    chosen_est_cost: 12000,
    est_savings_tokens: 8000,
    est_savings_ratio: 0.4,
    classifier: { used: false, fallback: true, model: 'westlake-a/deepseek-flash', latency_ms: 150 },
  });
}

function makeMockElement(tagName = 'div', id = '') {
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    className: '',
    textContent: '',
    title: '',
    value: '',
    placeholder: '',
    checked: false,
    disabled: false,
    hidden: false,
    dataset: {},
    style: {},
    options: [],
    attributes: {},
    children: [],
    setAttribute(name, val) { this.attributes[name] = String(val); },
    getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        this.children.push(typeof n === 'string' ? { nodeType: 3, textContent: n } : n);
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
    },
    querySelectorAll() { return []; },
    reportValidity() { return true; },
    matches(selector) {
      if (selector.includes('input') && this.tagName === 'INPUT') return true;
      if (selector.includes('select') && this.tagName === 'SELECT') return true;
      if (selector.includes('textarea') && this.tagName === 'TEXTAREA') return true;
      return false;
    },
    focus() {},
  };
  return el;
}

test('gempt economics CLI prints JSON and formatted text summaries', async (t) => {
  const { sessionsDir, configPath } = makeTempFixture(t, 'gempt-econ-cli-');
  seedTelemetry(sessionsDir);
  const env = { ...process.env, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_CONFIG: configPath };

  const jsonRun = await execFileAsync(process.execPath, [CLI_PATH, 'economics', '--range', '7d', '--json'], { env });
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.range, '7d');
  assert.equal(parsed.summary.total_decisions, 2);
  assert.equal(parsed.summary.by_action.continue, 1);
  assert.equal(parsed.summary.by_action.fresh, 1);
  assert.equal(parsed.summary.total_est_savings_tokens, 23000);
  assert.equal(parsed.summary.classifier_calls, 2);
  assert.equal(parsed.summary.classifier_fallbacks, 1);
  assert.equal(parsed.recent.length, 2);

  const textRun = await execFileAsync(process.execPath, [CLI_PATH, 'economics', '--range', '7d', '--host', 'conv-a'], { env });
  assert.match(textRun.stdout, /GemPT Economist \(7d · host=conv-a\)/);
  assert.match(textRun.stdout, /Decisions: 1 \(continue=1, fork=0, compact=0, fresh=0\)/);
  assert.match(textRun.stdout, /Savings: 15000 est\. tokens/);
  assert.match(textRun.stdout, /Cache Hit: 90\.0%/);
});

test('gempt compact-db CLI compacts bloated runs.sqlite in dry-run and live modes', async (t) => {
  const { sessionsDir, configPath } = makeTempFixture(t, 'gempt-compact-cli-');
  const env = { ...process.env, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_CONFIG: configPath };
  const bigOutput = 'X'.repeat(5000);

  for (let i = 1; i <= 4; i++) {
    const runId = String(i).repeat(32);
    const commands = Array.from({ length: 65 }, (_, idx) => ({
      command: `cmd-${idx}`,
      exit_code: idx === 5 ? 1 : 0,
      output: `${bigOutput}-${idx}`,
    }));
    const record = {
      run_id: runId,
      session_id: `sess-${i}`,
      host_conversation_id: 'conv-compact',
      state: 'finished',
      cwd: '/tmp/repo',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      before: { status: 'src/a.js\n'.repeat(100) },
      after: { status: 'src/a.js\nsrc/b.js' },
      progress: {
        last_message: 'Final build green.',
        recent_commands: commands.slice(0, 12),
      },
      result: {
        text: 'Done.\nFinal build green.',
        commands,
      },
    };
    upsertRunIndex(record, { sessionsDir });
  }

  const dryRun = await execFileAsync(process.execPath, [
    CLI_PATH, 'compact-db', '--sessions-dir', sessionsDir, '--dry-run', '--json',
  ], { env });
  const dryStats = JSON.parse(dryRun.stdout);
  assert.equal(dryStats.ok, true);
  assert.equal(dryStats.dry_run, true);
  assert.equal(dryStats.rows_total, 4);
  assert.equal(dryStats.rows_compacted, 4);
  assert.ok(dryStats.saved_bytes > 0);
  assert.equal(readIndexedRun('1'.repeat(32), { sessionsDir }).result.commands.length, 65);

  const liveRun = await execFileAsync(process.execPath, [
    CLI_PATH, 'compact-db', '--sessions-dir', sessionsDir, '--no-archive', '--json',
  ], { env });
  const liveStats = JSON.parse(liveRun.stdout);
  assert.equal(liveStats.ok, true);
  assert.equal(liveStats.dry_run, false);
  assert.equal(liveStats.rows_compacted, 4);
  assert.ok(liveStats.after_bytes < liveStats.before_bytes);
  assert.ok(liveStats.reduction_pct > 50);
  assert.equal(existsSync(join(sessionsDir, 'runs', '1'.repeat(32), 'commands.jsonl')), false);

  const compacted = readIndexedRun('1'.repeat(32), { sessionsDir });
  assert.equal(compacted.result.command_count, 65);
  assert.equal(compacted.result.failed_command_count, 1);
  assert.equal(compacted.result.commands.length, 50);
  assert.equal(compacted.progress.command_count, 12);
  assert.equal(compacted.progress.recent_commands.length, 5);
  assert.equal(compacted.progress.last_message, undefined);
  assert.deepEqual(compacted.changed_files, ['src/a.js', 'src/b.js']);
  assert.equal(listIndexedRunEntries({ sessionsDir }).length, 4);
});

test('page-api GET /api/economics and backend settings accept legacy classifier settings but report it disabled', async (t) => {
  const { sessionsDir, magpieDir, configPath } = makeTempFixture(t, 'gempt-econ-api-');
  seedTelemetry(sessionsDir);

  const opts = {
    configPath,
    sessionsDir,
    magpieConfigDir: magpieDir,
    antigravityPluginDir: join(magpieDir, 'missing-agy'),
    probeTimeoutMs: 200,
    env: { ...process.env, GEMPT_SESSIONS_DIR: sessionsDir, GEMPT_CONFIG: configPath },
  };

  const initialState = await readState(opts);
  assert.equal(initialState.utility.use_as_classifier, false);
  assert.equal(initialState.economist.enabled, true);
  assert.equal(initialState.economist.mode, 'active');
  assert.equal(initialState.economics.summary.total_decisions, 2);

  const globalRes = await dispatchPageApi({
    method: 'GET',
    url: new URL('http://127.0.0.1/api/economics?range=7d&scope=global&limit=10'),
    readBody: async () => ({}),
  }, opts);
  assert.equal(globalRes.status, 200);
  assert.equal(globalRes.body.summary.total_decisions, 2);
  assert.equal(globalRes.body.settings_scope, 'global');

  const convRes = await dispatchPageApi({
    method: 'GET',
    url: new URL('http://127.0.0.1/api/economics?range=7d&scope=conversation&conversationId=conv-a'),
    readBody: async () => ({}),
  }, opts);
  assert.equal(convRes.status, 200);
  assert.equal(convRes.body.summary.total_decisions, 1);
  assert.equal(convRes.body.host_conversation_id, 'conv-a');

  const badRange = await dispatchPageApi({
    method: 'GET',
    url: new URL('http://127.0.0.1/api/economics?range=bogus'),
    readBody: async () => ({}),
  }, opts);
  assert.equal(badRange.status, 400);

  const updated = await updateSettings({
    economist: { mode: 'shadow', enabled: true },
    utility: { use_as_classifier: true },
  }, { configPath, magpieConfigDir: magpieDir, scope: 'global' });
  assert.equal(updated.ok, true);

  const invalid = await updateSettings({
    economist: { mode: 'bogus' },
  }, { configPath, magpieConfigDir: magpieDir, scope: 'global' });
  assert.equal(invalid.status, 400);

  const nextState = await readState(opts);
  assert.equal(nextState.economist.mode, 'shadow');
  assert.equal(nextState.utility.use_as_classifier, true);
  assert.equal(readEconomics(opts).classifier_enabled, false);

  let fetchedUrl;
  const http = createHttpTransport('key-1', async (path) => {
    fetchedUrl = path;
    return new Response(JSON.stringify({ ok: true, summary: { total_decisions: 1 } }));
  }, () => 'conv-a');
  await http.getEconomics('24h', { scope: 'conversation' }, 10);
  assert.equal(fetchedUrl, './api/economics?range=24h&limit=10&scope=conversation&conversationId=conv-a');
});

test('console-economics.js renders telemetry with zero innerHTML and advanced-settings only exposes economist mode', async (t) => {
  const econSource = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/modules/console-economics.js'), 'utf8');
  const advSource = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/advanced-settings.js'), 'utf8');
  assert.doesNotMatch(econSource, /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/);
  assert.doesNotMatch(advSource, /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/);

  const markup = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/index.html'), 'utf8');
  assert.doesNotMatch(markup + advSource + econSource, /utility-use-classifier|use_as_classifier|classifier_enabled/);
  const prevDoc = globalThis.document;
  t.after(() => { globalThis.document = prevDoc; });
  globalThis.document = {
    createElement: (tag) => makeMockElement(tag),
  };

  const dom = {
    'economist-card': makeMockElement('article', 'economist-card'),
    'economist-body': makeMockElement('div', 'economist-body'),
    'economist-mode-badge': makeMockElement('span', 'economist-mode-badge'),
  };
  const ctx = {
    $: (id) => dom[id] || null,
    number: (v) => String(v),
    formatCompactTokens: (v) => `${Math.round(v / 1000)}k`,
    cacheRateText: (v) => `${(v * 100).toFixed(1)}%`,
  };
  const report = {
    range: '7d',
    economist: { enabled: true, mode: 'shadow' },
    classifier_enabled: true,
    summary: {
      total_decisions: 3,
      by_action: { continue: 2, fork: 1, compact: 0, fresh: 0 },
      total_baseline_cost: 60000,
      total_chosen_cost: 24000,
      total_est_savings_tokens: 36000,
      avg_savings_ratio: 0.6,
      avg_cache_hit_ratio: 0.91,
      total_actual_cached_tokens: 45000,
      total_actual_fresh_tokens: 5000,
      classifier_calls: 2,
      classifier_fallbacks: 0,
    },
    recent: [
      {
        run_id: 'a'.repeat(32),
        mode: 'shadow',
        chosen_action: 'continue',
        applied_action: 'fresh',
        selected_model: 'codex/gpt-6.2-sol',
        selected_effort: 'medium',
        est_savings_tokens: 12000,
        est_savings_ratio: 0.5,
        actual_cache_hit_ratio: 0.91,
        reason: 'shadow test',
      },
    ],
  };
  renderEconomistTelemetry(ctx, report, { economist: { enabled: true, mode: 'shadow' }, utility: { use_as_classifier: true } });
  assert.equal(dom['economist-mode-badge'].textContent, 'Shadow · shadow');
  assert.equal(dom['economist-mode-badge'].dataset.tone, 'warn');
  assert.equal(dom['economist-body'].children.length, 4);
  const kpiTexts = dom['economist-body'].children[0].children.map((tile) => tile.children.map((c) => c.textContent).join('|'));
  assert.ok(kpiTexts.some((txt) => txt.includes('3')));
  assert.ok(kpiTexts.some((txt) => txt.includes('36k')));
  assert.ok(kpiTexts.some((txt) => txt.includes('91.0%')));

  const advIds = [
    'advanced-form', 'language-auto', 'advanced-reset', 'advanced-save', 'gateway-test',
    'gateway-clear', 'reset-apply', 'advanced-init', 'gateway-result', 'gateway-key',
    'gateway-url', 'gateway-key-env', 'utility-model', 'utility-effort',
    'economist-mode', 'excluded-models', 'codex-cli-path', 'codex-timeout', 'consult-timeout',
    'codex-extra-args', 'advanced-config-path', 'codex-cli-status', 'gateway-models', 'runner-cli-list',
    'reset-confirm', 'reset-keep-gateway', 'reset-cancel',
  ];
  const advDom = Object.fromEntries(advIds.map((id) => {
    const tag = id === 'advanced-form' ? 'form'
      : id === 'economist-mode' || id === 'utility-effort' ? 'select'
        : id === 'excluded-models' || id === 'codex-extra-args' ? 'textarea'
          : 'input';
    return [id, makeMockElement(tag, id)];
  }));
  const savedPayloads = [];
  const adv = mountAdvancedSettings((id) => advDom[id], {
    transport: {
      settingsReadOnly: false,
      saveSettings: async (payload) => { savedPayloads.push(payload); return { ok: true }; },
      runAction: async () => ({ ok: true }),
    },
    showToast() {},
    refresh: async () => {},
  });
  adv.render({
    magpie_base_url: 'http://127.0.0.1:3425',
    magpie: { url: 'http://127.0.0.1:3425', models: [] },
    utility: { model: 'auto/deepseek-v4.1-flash', reasoning_effort: 'low', use_as_classifier: false },
    economist: { enabled: true, mode: 'active' },
  });
  assert.equal(advDom['economist-mode'].value, 'active');

  advDom['economist-mode'].value = 'shadow';
  advDom['advanced-form'].dispatchEvent({ type: 'change', target: advDom['economist-mode'] });
  assert.equal(advDom['advanced-save'].disabled, false);

  advDom['advanced-form'].dispatchEvent({ type: 'submit', preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(savedPayloads, [{
    economist: { mode: 'shadow', enabled: true },
    scope: 'global',
  }]);
});
