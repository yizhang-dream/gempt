import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { dirname, join } from 'node:path';
import tls from 'node:tls';
import { readJsonSafe, resolveConfigPath, resolveMagpieConfigDir } from './config.mjs';
import {
  auditMagpieCodexHygiene,
  getCodexGuardConfig,
  inspectCodexResponseDegradation,
  readMagpieCodexPoolState,
} from './codex-guard.mjs';
import { atomicJson } from './state.mjs';

const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
const DEFAULT_PROBE_MODEL = 'gpt-6.3-astra';
const DEFAULT_COOLDOWN_HOURS = 24;
const PROBE_PROMPTS = [
  ['Briefly describe what you hear in this audio clip in 10 words.', 'Describe this audio clip.'],
  ['Identify the sound in this short clip in one short sentence.', 'What sound is in this clip?'],
  ['State concisely what plays in this brief audio sample.', 'Summarize what you hear in the audio.'],
  ['Give a brief plain description of the attached audio clip.', 'What does this audio clip contain?'],
];

export function buildProbeToneWavBase64({
  durationSec = 0.25 + Math.random() * 0.16,
  sampleRate = 16000,
  freqHz = Math.round(380 + Math.random() * 240),
  amplitude = Math.round(9000 + Math.random() * 5000),
} = {}) {
  const numSamples = Math.max(160, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf.toString('base64');
}

function decodeJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return {};
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

export function resolveHealthStatePath(configPath, env = process.env) {
  const resolvedCfg = resolveConfigPath(configPath || env?.GEMPT_CONFIG);
  return join(dirname(resolvedCfg), 'codex-health-state.json');
}

export function checkCooldownGate(cachedEntry, { cooldownHours = DEFAULT_COOLDOWN_HOURS, force = false, nowMs = Date.now() } = {}) {
  if (force || !cachedEntry?.last_checked_at) {
    return { allowed: true, remainingMs: 0, nextAllowedAt: null };
  }
  const lastMs = Date.parse(String(cachedEntry.last_checked_at));
  const windowMs = Math.max(1, Number(cooldownHours) || DEFAULT_COOLDOWN_HOURS) * 3600_000;
  if (!Number.isFinite(lastMs)) return { allowed: true, remainingMs: 0, nextAllowedAt: null };
  const elapsedMs = nowMs - lastMs;
  if (elapsedMs >= windowMs || elapsedMs < 0) {
    return { allowed: true, remainingMs: 0, nextAllowedAt: null };
  }
  return {
    allowed: false,
    remainingMs: windowMs - elapsedMs,
    nextAllowedAt: new Date(lastMs + windowMs).toISOString(),
  };
}

function resolveSavedProxyAddress(choice, savedProxies) {
  const raw = String(choice || '').trim();
  if (!raw || raw === 'direct' || raw === 'off' || raw === 'none') return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const hit = savedProxies.get(raw);
  return hit && /^https?:\/\//i.test(hit) ? hit : '';
}

function readMagpieAccountProxies(magpieConfigDir) {
  const map = new Map();
  if (!magpieConfigDir) return map;
  const savedProxies = new Map();
  const settingsDoc = readJsonSafe(join(magpieConfigDir, 'settings.json')) || {};
  if (Array.isArray(settingsDoc.proxies)) {
    for (const p of settingsDoc.proxies) {
      if (p?.id && p?.url) savedProxies.set(String(p.id), String(p.url));
      if (p?.id && p?.address) savedProxies.set(String(p.id), String(p.address));
    }
  }
  const proxiesDoc = readJsonSafe(join(magpieConfigDir, 'proxies.json'));
  if (Array.isArray(proxiesDoc)) {
    for (const p of proxiesDoc) {
      if (p?.id && (p?.url || p?.address)) savedProxies.set(String(p.id), String(p.url || p.address));
    }
  } else if (proxiesDoc && typeof proxiesDoc === 'object') {
    for (const [k, v] of Object.entries(proxiesDoc)) {
      if (typeof v === 'string' && v.trim()) savedProxies.set(k, v.trim());
      else if (v && typeof v === 'object' && (v.url || v.address)) savedProxies.set(k, String(v.url || v.address));
    }
  }

  const providersDoc = readJsonSafe(join(magpieConfigDir, 'providers.json'));
  const codexProvider = Array.isArray(providersDoc?.providers)
    ? providersDoc.providers.find((p) => p?.id === 'codex') || null
    : null;
  const providerDefault = resolveSavedProxyAddress(codexProvider?.proxy || settingsDoc.proxy, savedProxies);
  const perAcct = codexProvider?.accountProxies || codexProvider?.accountProxy || {};
  if (perAcct && typeof perAcct === 'object') {
    for (const [email, choice] of Object.entries(perAcct)) {
      const addr = resolveSavedProxyAddress(choice, savedProxies);
      if (addr) map.set(email, addr);
    }
  }
  if (providerDefault) map.set('__default__', providerDefault);
  return map;
}

function postJsonViaProxy(targetUrl, { headers, body, proxyUrl, timeoutMs = 30_000 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      fn(val);
    };
    const target = new URL(targetUrl);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = {
      ...headers,
      'Content-Type': 'application/json',
      'Content-Length': String(payload.length),
    };
    let activeReq = null;
    let activeConnect = null;
    let activeSock = null;
    const hardTimer = setTimeout(() => {
      try { activeReq?.destroy(); } catch { /* ignore */ }
      try { activeConnect?.destroy(); } catch { /* ignore */ }
      try { activeSock?.destroy(); } catch { /* ignore */ }
      finish(rejectPromise, new Error('probe_hard_timeout'));
    }, timeoutMs + 5_000);

    const sendOverTls = (socket) => {
      activeSock = socket;
      const req = https.request({
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: 'POST',
        headers: reqHeaders,
        timeout: timeoutMs,
        ...(socket ? { createConnection: () => socket } : {}),
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (err) => finish(rejectPromise, err));
        res.on('end', () => {
          finish(resolvePromise, {
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('close', () => {
          if (!res.complete) finish(rejectPromise, new Error('response_closed_early'));
        });
      });
      activeReq = req;
      req.on('timeout', () => { req.destroy(); finish(rejectPromise, new Error('probe_timeout')); });
      req.on('error', (err) => finish(rejectPromise, err));
      req.on('close', () => {
        if (!settled) finish(rejectPromise, new Error('request_closed_without_response'));
      });
      req.write(payload);
      req.end();
    };

    if (!proxyUrl) {
      sendOverTls(null);
      return;
    }
    const proxy = new URL(proxyUrl);
    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      timeout: timeoutMs,
    });
    activeConnect = connectReq;
    connectReq.on('connect', (res, sock) => {
      activeSock = sock;
      if (res.statusCode !== 200) {
        sock.destroy();
        finish(rejectPromise, new Error(`proxy_connect_${res.statusCode}`));
        return;
      }
      const tlsSock = tls.connect({ socket: sock, servername: target.hostname });
      activeSock = tlsSock;
      tlsSock.on('error', (err) => finish(rejectPromise, err));
      tlsSock.on('close', () => {
        if (!settled) finish(rejectPromise, new Error('tls_closed_early'));
      });
      sendOverTls(tlsSock);
    });
    connectReq.on('timeout', () => { connectReq.destroy(); finish(rejectPromise, new Error('proxy_timeout')); });
    connectReq.on('error', (err) => finish(rejectPromise, err));
    connectReq.on('close', () => {
      if (!settled && !activeReq) finish(rejectPromise, new Error('proxy_closed_before_connect'));
    });
    connectReq.end();
  });
}

function parseSseText(text) {
  const out = [];
  const models = new Set();
  let topP = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const d = JSON.parse(line.slice(5).trim());
      if (d?.response?.model) models.add(d.response.model);
      if (d?.response?.top_p !== undefined && d?.response?.top_p !== null) {
        const parsedTopP = Number(d.response.top_p);
        if (Number.isFinite(parsedTopP)) topP = parsedTopP;
      }
      if (d?.type === 'response.output_text.delta' && d?.delta) out.push(d.delta);
    } catch { /* ignore */ }
  }
  return { models: [...models], topP, reply: out.join('').slice(0, 120) };
}

function extractErrorMessage(text) {
  try {
    const parsed = JSON.parse(text);
    return String(parsed?.error?.message || parsed?.detail || parsed?.message || text).slice(0, 200);
  } catch {
    return String(text || '').slice(0, 200);
  }
}

export async function runCodexHealthCheck({
  configPath,
  magpieConfigDir,
  env = process.env,
  accountFilter = '',
  force = false,
  passive = false,
  allAccounts = false,
  cooldownHours,
  proxyUrl = '',
  model = DEFAULT_PROBE_MODEL,
  nowMs = Date.now(),
  probeTransportImpl = postJsonViaProxy,
} = /** @type {Record<string, any>} */ ({})) {
  const resolvedCfgPath = resolveConfigPath(configPath || env?.GEMPT_CONFIG);
  const cfg = readJsonSafe(resolvedCfgPath) || {};
  const guardCfg = getCodexGuardConfig(cfg, env);
  const effectiveCooldownHours = Number.isFinite(Number(cooldownHours)) && Number(cooldownHours) > 0
    ? Number(cooldownHours)
    : guardCfg.healthCooldownHours;
  const resolvedMagpieDir = resolveMagpieConfigDir(magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  const pool = readMagpieCodexPoolState({ magpieConfigDir: resolvedMagpieDir, env, cfg, nowMs });
  const statePath = resolveHealthStatePath(resolvedCfgPath, env);
  const prevState = readJsonSafe(statePath) || { version: 1, accounts: {} };
  const stateAccounts = prevState.accounts && typeof prevState.accounts === 'object' ? { ...prevState.accounts } : {};

  if (!pool.available) {
    return {
      ok: false,
      error: `No local Magpie Codex accounts found (${pool.reason}).`,
      cooldown_hours: effectiveCooldownHours,
      state_path: statePath,
      results: [],
    };
  }

  const filterLower = String(accountFilter || '').trim().toLowerCase();
  const targets = pool.accounts.filter((acct) => !filterLower || acct.email.toLowerCase().includes(filterLower));

  if (passive) {
    const hygiene = auditMagpieCodexHygiene({ magpieConfigDir: resolvedMagpieDir, env, cfg });
    const results = targets.map((acct) => {
      const cached = stateAccounts[acct.email] || null;
      return {
        email: acct.email,
        active_in_magpie: acct.active,
        used_5h: acct.used5h,
        used_7d: acct.used7d,
        skipped: true,
        skip_reason: 'passive_mode',
        verdict: cached?.verdict || 'unprobed',
        http_status: cached?.http_status ?? null,
        top_p: cached?.top_p ?? null,
        safety_buffering: cached?.safety_buffering ?? null,
        signals: Array.isArray(cached?.signals) ? cached.signals : [],
        last_checked_at: cached?.last_checked_at || null,
        error: cached?.error || null,
      };
    });
    return {
      ok: true,
      mode: 'passive',
      checked_at: new Date(nowMs).toISOString(),
      model,
      cooldown_hours: effectiveCooldownHours,
      forced: false,
      state_path: statePath,
      hygiene,
      summary: {
        total: results.length,
        probed: 0,
        skipped_cooldown: results.length,
        healthy_astra: results.filter((r) => r.verdict === 'healthy_astra').length,
        degraded_luna: results.filter((r) => r.verdict === 'degraded_luna').length,
        hygiene_warnings: hygiene.warnings.length,
        recent_relays: hygiene.checks.relay_count,
      },
      recommended_pool_command: null,
      results,
    };
  }

  if (targets.length > 1 && !filterLower && !allAccounts) {
    return {
      ok: false,
      error: `Refusing unguarded full-pool audio probe across ${targets.length} accounts (anti-fingerprint guard). Pass --account <email> for a single-account spot check, --passive for zero-probe hygiene/sentinel audit, or --all-accounts to explicitly probe every account.`,
      cooldown_hours: effectiveCooldownHours,
      state_path: statePath,
      results: [],
    };
  }

  let loginsDoc = [];
  try {
    const raw = JSON.parse(readFileSync(join(resolvedMagpieDir, 'logins.json'), 'utf8'));
    if (Array.isArray(raw)) loginsDoc = raw;
  } catch { /* handled below */ }

  const loginByEmail = new Map();
  for (const entry of loginsDoc) {
    if (entry?.agent === 'codex' && typeof entry?.user === 'string' && entry.user.trim()) {
      loginByEmail.set(entry.user.trim(), entry);
    }
  }
  const accountProxies = readMagpieAccountProxies(resolvedMagpieDir);
  const fallbackProxy = String(proxyUrl || env?.HTTPS_PROXY || env?.https_proxy || accountProxies.get('__default__') || 'http://127.0.0.1:7899').trim();
  const results = [];

  for (let idx = 0; idx < targets.length; idx += 1) {
    const acct = targets[idx];
    const cached = stateAccounts[acct.email] || null;
    const gate = checkCooldownGate(cached, { cooldownHours: effectiveCooldownHours, force, nowMs });
    if (!gate.allowed) {
      results.push({
        email: acct.email,
        active_in_magpie: acct.active,
        used_5h: acct.used5h,
        used_7d: acct.used7d,
        skipped: true,
        skip_reason: 'cooldown_active',
        next_allowed_at: gate.nextAllowedAt,
        verdict: cached?.verdict || 'unknown',
        http_status: cached?.http_status ?? null,
        top_p: cached?.top_p ?? null,
        safety_buffering: cached?.safety_buffering ?? null,
        signals: Array.isArray(cached?.signals) ? cached.signals : [],
        last_checked_at: cached?.last_checked_at || null,
        error: cached?.error || null,
      });
      continue;
    }

    const loginEntry = loginByEmail.get(acct.email);
    const accessToken = loginEntry?.auth?.tokens?.access_token;
    const jwt = decodeJwtPayload(accessToken);
    const chatgptAccountId = jwt?.['https://api.openai.com/auth']?.chatgpt_account_id;
    const effectiveProxy = String(
      proxyUrl
      || (loginEntry?.proxy && /^https?:\/\//i.test(loginEntry.proxy) ? loginEntry.proxy : '')
      || accountProxies.get(acct.email)
      || fallbackProxy,
    ).trim();

    if (!accessToken || !chatgptAccountId) {
      results.push({
        email: acct.email,
        active_in_magpie: acct.active,
        skipped: false,
        verdict: 'missing_auth',
        http_status: null,
        proxy: effectiveProxy || 'direct',
        error: 'Missing OAuth token metadata in local logins.json.',
      });
      continue;
    }

    const wavB64 = buildProbeToneWavBase64();
    const [instructions, userText] = PROBE_PROMPTS[(idx + Math.floor(Math.random() * PROBE_PROMPTS.length)) % PROBE_PROMPTS.length];
    const payload = {
      model,
      store: false,
      stream: true,
      instructions,
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: userText },
          { type: 'input_audio', audio_url: `data:audio/wav;base64,${wavB64}` },
        ],
      }],
    };

    try {
      const res = await probeTransportImpl(CODEX_RESPONSES_URL, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'ChatGPT-Account-Id': chatgptAccountId,
        },
        body: payload,
        proxyUrl: effectiveProxy,
      });
      const used5h = res.headers?.['x-codex-primary-used-percent'] != null
        ? Number(res.headers['x-codex-primary-used-percent'])
        : acct.used5h;
      const used7d = res.headers?.['x-codex-secondary-used-percent'] != null
        ? Number(res.headers['x-codex-secondary-used-percent'])
        : acct.used7d;
      let verdict = 'error';
      let error = null;
      let reply = '';
      let sse = { models: [], topP: null, reply: '' };
      if (res.status === 200) {
        sse = parseSseText(res.text);
        reply = sse.reply;
      } else if (res.status === 429) {
        verdict = 'rate_limited';
        error = extractErrorMessage(res.text);
      } else {
        error = extractErrorMessage(res.text);
      }
      const deg = inspectCodexResponseDegradation({
        requestedModel: model,
        servedModel: sse.models[0] || model,
        topP: sse.topP,
        headers: res.headers,
        errorText: error || '',
      });
      if (res.status === 200) {
        verdict = deg.degraded ? 'degraded_luna' : 'healthy_astra';
        if (deg.degraded) error = `Passive degradation signal(s): ${deg.signals.join(', ')}`;
      } else if (res.status !== 429) {
        verdict = deg.degraded ? 'degraded_luna' : 'http_error';
      }
      const checkedAt = new Date(nowMs).toISOString();
      const entry = {
        email: acct.email,
        active_in_magpie: acct.active,
        used_5h: Number.isFinite(used5h) ? used5h : null,
        used_7d: Number.isFinite(used7d) ? used7d : null,
        skipped: false,
        verdict,
        http_status: res.status,
        top_p: deg.top_p,
        safety_buffering: deg.safety_buffering,
        signals: deg.signals,
        proxy: effectiveProxy || 'direct',
        cf_ray: res.headers?.['cf-ray'] || null,
        reply: reply || null,
        error,
        last_checked_at: checkedAt,
      };
      stateAccounts[acct.email] = {
        last_checked_at: checkedAt,
        verdict,
        http_status: res.status,
        used_5h: entry.used_5h,
        used_7d: entry.used_7d,
        top_p: deg.top_p,
        safety_buffering: deg.safety_buffering,
        signals: deg.signals,
        error,
      };
      results.push(entry);
    } catch (err) {
      results.push({
        email: acct.email,
        active_in_magpie: acct.active,
        used_5h: acct.used5h,
        used_7d: acct.used7d,
        skipped: false,
        verdict: 'network_error',
        http_status: null,
        proxy: effectiveProxy || 'direct',
        error: String(err?.message || err),
      });
    }
  }

  atomicJson(statePath, { version: 1, updated_at: new Date(nowMs).toISOString(), accounts: stateAccounts });

  const healthyEmails = results.filter((r) => r.verdict === 'healthy_astra').map((r) => r.email);
  const degradedEmails = results.filter((r) => r.verdict === 'degraded_luna').map((r) => r.email);
  const recommendedPoolCmd = healthyEmails.length
    ? `magpie provider pool codex --accounts ${healthyEmails.join(',')} --for 48h --cap 80 --stop on --careful off`
    : null;

  return {
    ok: true,
    mode: 'active',
    checked_at: new Date(nowMs).toISOString(),
    model,
    cooldown_hours: effectiveCooldownHours,
    forced: Boolean(force),
    state_path: statePath,
    summary: {
      total: results.length,
      probed: results.filter((r) => !r.skipped).length,
      skipped_cooldown: results.filter((r) => r.skipped).length,
      healthy_astra: healthyEmails.length,
      degraded_luna: degradedEmails.length,
    },
    recommended_pool_command: recommendedPoolCmd,
    results,
  };
}

export function formatCodexHealthReport(report) {
  if (!report.ok) return `Codex health check failed: ${report.error}`;
  const isPassive = report.mode === 'passive';
  const lines = [
    isPassive
      ? `Codex Passive Hygiene & Sentinel Audit (model=${report.model}, zero network probes)`
      : `Codex Health Check (model=${report.model}, cooldown=${report.cooldown_hours}h${report.forced ? ', --force' : ''})`,
    `Summary: total=${report.summary.total}, probed=${report.summary.probed}, cooldown_skipped=${report.summary.skipped_cooldown}, healthy=${report.summary.healthy_astra}, degraded=${report.summary.degraded_luna}${isPassive ? `, warnings=${report.summary.hygiene_warnings}, recent_relays=${report.summary.recent_relays}` : ''}`,
    '',
  ];
  if (isPassive && report.hygiene?.available) {
    const c = report.hygiene.checks;
    lines.push(
      `Gateway Hygiene: strict_groups=[${c.strict_group_ids.join(', ') || 'NONE'}] | routing=${c.provider_routing} | nativeCompaction=${c.native_compaction} | capCareful=${c.cap_careful} | trayUsageEvery=${c.tray_usage_every_min}m | proxies=${c.unique_proxy_count}/${c.account_proxy_count} unique | recent_relays=${c.relay_count}`,
    );
    for (const w of report.hygiene.warnings) {
      lines.push(`  [WARN] ${w}`);
    }
    if (c.relay_sessions.length) {
      for (const rel of c.relay_sessions.slice(0, 5)) {
        lines.push(`  [RELAY] session=${rel.session.slice(0, 24)} accounts=${rel.accounts.join(' -> ')} why=${rel.lastWhy || '?'}`);
      }
    }
    if (Array.isArray(c.auth_failed_accounts) && c.auth_failed_accounts.length) {
      lines.push(`  [AUTH] revoked/401 accounts: ${c.auth_failed_accounts.join(', ')}`);
    }
    lines.push('');
  }
  for (const r of report.results) {
    const sigNote = Array.isArray(r.signals) && r.signals.length ? ` signals=[${r.signals.join(',')}]` : '';
    const tag = r.skipped
      ? (isPassive ? `STATE(${r.verdict}${r.last_checked_at ? `, at=${r.last_checked_at}` : ''})` : `CACHED(${r.verdict}, next=${r.next_allowed_at})`)
      : `${r.verdict} (HTTP ${r.http_status ?? 'err'})`;
    const quota = `5h=${r.used_5h ?? '?'}% 7d=${r.used_7d ?? '?'}%`;
    lines.push(`- ${r.email} | pool=${r.active_in_magpie ? 'on' : 'off'} | ${quota} | ${tag}${sigNote}${r.error ? ` | ${r.error}` : ''}`);
  }
  if (report.recommended_pool_command) {
    lines.push('', `Suggested Magpie pool command:\n  ${report.recommended_pool_command}`);
  }
  return lines.join('\n');
}
