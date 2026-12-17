import http from 'node:http';
import https from 'node:https';
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import {
  DEFAULT_MAGPIE_URL, DEFAULT_TIERS, DEFAULT_UTILITY, expandUser,
  isPairingModelId, normalizeGatewayUrl, normalizeMedia, readJsonSafe, resolveMagpieConfigDir,
} from './config.mjs';

const MODEL_UNAVAILABLE_ERR_RE = /model_not_found|model_not_in_accessible_catalog|not supported when using|does not exist|no longer supported|model[^.\n]*not available|unknown model/i;
const USAGE_TAIL_BYTES = 256 * 1024;

function parseHostPort(rawUrl) {
  let raw = String(rawUrl || '').trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  try {
    const parsed = new URL(raw);
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const host = (rawHost === '127.0.0.1' || rawHost === 'localhost' || rawHost === '::1') ? 'loopback' : rawHost;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return { host, port };
  } catch {
    return null;
  }
}

export function isLocalGatewayUrl(rawUrl) {
  return parseHostPort(rawUrl)?.host === 'loopback';
}

export function matchesMagpieConfigDir(baseUrl, magpieConfigDir) {
  if (!magpieConfigDir || !isLocalGatewayUrl(baseUrl)) return false;
  const target = parseHostPort(baseUrl);
  if (!target) return false;
  const gw = readJsonSafe(join(magpieConfigDir, 'gateway.json'));
  if (!gw?.addr) return true;
  const local = parseHostPort(gw.addr);
  return Boolean(local && local.host === target.host && local.port === target.port);
}

export function magpieCatalogFingerprint(magpieConfigDir, baseUrl = DEFAULT_MAGPIE_URL) {
  if (!matchesMagpieConfigDir(baseUrl, magpieConfigDir)) return '';
  return ['gateway.json', 'providers.json', 'settings.json', 'logins.json', 'usage.jsonl'].map((name) => {
    try {
      const st = statSync(join(magpieConfigDir, name));
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '-';
    }
  }).join('|');
}

function readTailText(filePath, maxBytes = USAGE_TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const size = fstatSync(fd).size;
    if (!size) return '';
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readMagpieLocalAvailability(magpieConfigDir) {
  const noModelsProviders = new Set();
  const delistedModels = new Set();
  const keyedProviders = new Set();
  const groups = new Map();
  const deadProviders = new Set();
  const latestActiveByProvider = new Map();
  const unavailableModels = new Set();
  const mediaIds = new Set();

  if (!magpieConfigDir) {
    return { noModelsProviders, delistedModels, deadProviders, unavailableModels, groups, mediaIds };
  }

  const providersDoc = readJsonSafe(join(magpieConfigDir, 'providers.json'));
  if (Array.isArray(providersDoc?.providers)) {
    for (const provider of providersDoc.providers) {
      const pid = typeof provider?.id === 'string' ? provider.id.trim() : '';
      if (!pid) continue;
      if (provider.noModels === true) noModelsProviders.add(pid);
      if (Array.isArray(provider.models)) {
        for (const model of provider.models) {
          if (typeof model !== 'string' || !/^\S{1,256}$/.test(model)) continue;
          if (['image', 'music', 'video'].includes(classifyModelModality(model))) {
            mediaIds.add(model.startsWith(`${pid}/`) ? model : `${pid}/${model}`);
          }
        }
      }
      if (typeof provider.key === 'string' && provider.key.trim()) keyedProviders.add(pid);
      if (Array.isArray(provider.delisted)) {
        for (const model of provider.delisted) {
          const mid = String(model || '').trim();
          if (mid) delistedModels.add(mid.includes('/') ? mid : `${pid}/${mid}`);
        }
      }
    }
  }
  if (Array.isArray(providersDoc?.groups)) {
    for (const group of providersDoc.groups) {
      const gid = typeof group?.id === 'string' ? group.id.trim() : '';
      if (!gid) continue;
      const members = Array.isArray(group.members)
        ? group.members.map((m) => String(m || '').trim()).filter(Boolean)
        : [];
      groups.set(`group/${gid}`, members);
    }
  }

  try {
    const loginsRaw = JSON.parse(readFileSync(join(magpieConfigDir, 'logins.json'), 'utf8'));
    if (Array.isArray(loginsRaw)) {
      const loginState = new Map();
      for (const entry of loginsRaw) {
        const agent = typeof entry?.agent === 'string' ? entry.agent.trim() : '';
        if (!agent) continue;
        const pid = agent.startsWith('plugin:') ? agent.slice(7) : agent;
        if (!pid) continue;
        const state = loginState.get(pid) || { hasActive: false, latestActiveAt: 0 };
        const active = entry.on !== false && !entry.lapsed && !entry.refused;
        if (active) {
          state.hasActive = true;
          for (const field of [entry.renewed, entry.seen]) {
            const ts = Date.parse(String(field || ''));
            if (Number.isFinite(ts) && ts > state.latestActiveAt) state.latestActiveAt = ts;
          }
        }
        loginState.set(pid, state);
      }
      for (const [pid, state] of loginState) {
        if (!state.hasActive && !keyedProviders.has(pid)) deadProviders.add(pid);
        if (state.latestActiveAt > 0) latestActiveByProvider.set(pid, state.latestActiveAt);
      }
    }
  } catch {
    // logins.json may not exist or be unreadable.
  }

  const tail = readTailText(join(magpieConfigDir, 'usage.jsonl'));
  if (tail) {
    const latestOutcome = new Map();
    const record = (key, ok, ts, provider) => {
      if (!key) return;
      const prev = latestOutcome.get(key);
      if (!prev || ts >= prev.ts) latestOutcome.set(key, { ok, ts, provider });
    };
    for (const line of tail.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try { entry = JSON.parse(trimmed); } catch { continue; }
      const ts = Date.parse(String(entry?.t || ''));
      if (!Number.isFinite(ts)) continue;
      const status = Number(entry?.status);
      const isOk = status >= 200 && status < 300;
      const isPermanentFail = (status === 400 || status === 404) && MODEL_UNAVAILABLE_ERR_RE.test(String(entry?.err || ''));
      if (!isOk && !isPermanentFail) continue;
      const reqId = typeof entry?.req === 'string' ? entry.req.trim() : '';
      const prov = typeof entry?.provider === 'string' ? entry.provider.trim() : '';
      const rawModel = typeof entry?.model === 'string' ? entry.model.trim() : '';
      const backendId = prov && rawModel ? (rawModel.includes('/') ? rawModel : `${prov}/${rawModel}`) : '';
      record(reqId, isOk, ts, prov);
      if (backendId && backendId !== reqId) record(backendId, isOk, ts, prov);
    }
    for (const [modelId, outcome] of latestOutcome) {
      if (outcome.ok) continue;
      const pid = modelId.includes('/') ? modelId.split('/')[0] : '';
      const providers = new Set([pid, outcome.provider].filter(Boolean));
      if (pid === 'group' && groups.has(modelId)) {
        for (const member of groups.get(modelId)) {
          if (member.includes('/')) providers.add(member.split('/')[0]);
        }
      }
      let activeAt = 0;
      for (const p of providers) {
        const t = latestActiveByProvider.get(p) || 0;
        if (t > activeAt) activeAt = t;
      }
      if (outcome.ts > activeAt) unavailableModels.add(modelId);
    }
  }

  return { noModelsProviders, delistedModels, deadProviders, unavailableModels, groups, mediaIds };
}

export function defaultGatewayFromEnv() {
  let raw = String(process.env.MAGPIE_ADDR || process.env.MAGPIE_GATEWAY || '').trim();
  if (!raw) return DEFAULT_MAGPIE_URL;
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  return normalizeGatewayUrl(raw) || DEFAULT_MAGPIE_URL;
}

function discoverLocalMagpieClientKey() {
  const candidates = [
    join(homedir(), '.zcode', 'v2', 'config.json'),
    join(homedir(), '.zcode', 'cli', 'config.json'),
  ];
  for (const candidate of candidates) {
    const data = readJsonSafe(candidate);
    const key = data?.provider?.magpie?.options?.apiKey;
    if (typeof key === 'string' && key.trim()) return key.trim();
  }
  return '';
}

export function resolveMagpieApiKey(cfg, targetUrl = '', { allowLocalFallback = true } = {}) {
  const magpieCfg = cfg?.magpie || {};
  const endpoint = String(magpieCfg.base_url || DEFAULT_MAGPIE_URL).replace(/\/+$/, '');
  const cleanTarget = String(targetUrl || '').replace(/\/+$/, '');
  if (cleanTarget && cleanTarget !== endpoint) {
    return '';
  }
  const trusted = String(process.env.GEMPT_TRUSTED_GATEWAY || DEFAULT_MAGPIE_URL).replace(/\/+$/, '');
  if (endpoint !== trusted) {
    return String(magpieCfg.api_key || '').trim();
  }
  const envName = String(magpieCfg.api_key_env ?? 'GEMPT_MAGPIE_API_KEY').trim();
  if (envName) {
    const envVal = String(process.env[envName] || '').trim();
    if (envVal) return envVal;
  }
  const cfgVal = String(magpieCfg.api_key || '').trim();
  if (cfgVal) return cfgVal;
  if (endpoint !== DEFAULT_MAGPIE_URL || !allowLocalFallback) return '';
  return discoverLocalMagpieClientKey() || 'magpie';
}

export function validateExplicitModel(model, cfg = undefined) {
  if (model === undefined) return;
  if (!isPairingModelId(model) || !/^[^\s/,]+(?:\/[^\s/,]+)+$/u.test(model)) {
    throw new Error('Invalid model. Expected a non-empty provider/id string without whitespace or control characters.');
  }
  if (resolveExcludedTokens(cfg).some(token => model.toLowerCase().includes(token))) {
    throw new Error('The requested model is excluded by the routing policy.');
  }
}

export function resolveExcludedTokens(cfg) {
  const tokens = new Set();
  for (const part of String(process.env.GEMPT_EXCLUDED_MODELS || '').split(',')) {
    const t = part.trim().toLowerCase();
    if (t) tokens.add(t);
  }
  const cfgList = cfg?.routing_policy?.excluded_models;
  if (Array.isArray(cfgList)) {
    for (const item of cfgList) {
      const t = String(item || '').trim().toLowerCase();
      if (t) tokens.add(t);
    }
  }
  return [...tokens];
}

function isExcludedModel(id, excludedTokens) {
  const lower = String(id || '').toLowerCase();
  return excludedTokens.some((tok) => lower.includes(tok));
}

function blockedLocally(id, availability) {
  const provider = id.split('/')[0];
  return availability && (availability.noModelsProviders.has(provider) || availability.deadProviders.has(provider)
    || availability.delistedModels.has(id) || availability.unavailableModels.has(id));
}

export function classifyModelModality(modelId) {
  const id = String(modelId || '').trim().toLowerCase().split('/').pop();
  if (/(?:^|[-_.])(?:embed(?:ding)?s?|rerank(?:er)?)(?:[-_.]|$)/.test(id)) return 'embedding';
  if (/(?:^|[-_.])(?:whisper|stt|transcribe|speech-to-text)(?:[-_.]|$)/.test(id)) return 'audio_stt';
  if (/(?:^|[-_.])(?:tts|text-to-speech)(?:[-_.]|$)/.test(id)) return 'audio_tts';
  if (/^(?:veo|sora|seedance|grok-imagine-video|happywan|wan-)/.test(id)) return 'video';
  if (/^(?:lyria|music|suno)/.test(id)) return 'music';
  if (/^(?:(?:gemini-)?nano-banana|gpt-image|imagen|seedream|grok-imagine-image)|-image(?:$|-preview\b)/.test(id)) return 'image';
  return 'text';
}

const preferredMedia = { image: 'gemini-app/nano-banana-3', music: 'gemini-app/lyria-3.5', video: 'gemini-app/veo-3' };

export function resolveMediaSettings(config, probe) {
  const media = normalizeMedia(config?.media);
  const inherited = normalizeMedia(probe?.media_settings);
  for (const [modality, preferred] of Object.entries(preferredMedia)) {
    const field = `${modality}Gen`;
    const ids = probe?.media_models?.[modality] || [];
    media[field] ||= inherited[field] || (ids.includes(preferred) ? preferred : ids[0]) || '';
  }
  media.vision ||= inherited.vision || probe?.gemini_models?.[0] || '';
  media.imageResolution ||= inherited.imageResolution;
  media.imageTimeout ||= inherited.imageTimeout;
  return media;
}

function isGptOrCodexModel(item) {
  const mid = String(item?.id || '').toLowerCase();
  const owned = String(item?.owned_by || '').toLowerCase();
  if (owned === 'codex' || owned === 'openai') return true;
  if (mid.startsWith('codex/') || mid.startsWith('openai/')) return true;
  return mid.includes('gpt');
}

function isUtilityCandidate(item, excludedTokens) {
  const mid = String(item?.id || '').toLowerCase();
  if (!mid || isExcludedModel(mid, excludedTokens) || isGptOrCodexModel(item)) return false;
  if (mid.includes('gemini')) return false;
  return ['deepseek', '-flash', '-free', 'glm-5.3-flash', 'qwen3.8-flash'].some((tok) => mid.includes(tok));
}

function utilityRankScore(modelId) {
  const mid = String(modelId || '').toLowerCase();
  let score = 0;
  if (mid === 'auto/deepseek-v4.1-flash') score += 650;
  else if ((mid.startsWith('workbuddy/') || mid.startsWith('workbuddy-ai/')) && mid.includes('deepseek')) score += 600;
  else if (mid.includes('deepseek') && mid.includes('free')) score += 520;
  else if (mid.includes('deepseek-v4.1-flash') || mid.includes('deepseek-flash')) score += 480;
  else if (mid.includes('deepseek')) score += 360;
  if (mid.includes('flash')) score += 120;
  if (mid.includes('free')) score += 40;
  return score;
}

function scoreModel(modelId, patterns) {
  const lower = String(modelId || '').toLowerCase();
  let score = 0;
  for (const [token, weight] of patterns) {
    if (lower.includes(token)) score += weight;
  }
  const match = lower.match(/gpt-(\d+(?:\.\d+)?)/);
  if (match) {
    const parsed = Number.parseFloat(match[1]);
    if (Number.isFinite(parsed)) score += Math.trunc(parsed * 10);
  }
  return score;
}

function pickBest(candidates, patterns) {
  if (!candidates.length) return '';
  const ranked = [...candidates].sort((a, b) => {
    const diff = scoreModel(b, patterns) - scoreModel(a, patterns);
    if (diff !== 0) return diff;
    return b.localeCompare(a);
  });
  return ranked[0];
}

export function dedupe(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const s = String(item || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function pickDefaultSubscriptionModel(probe) {
  return pickBest(probe?.codex_models || [], [['6.2-sol', 300], ['sol', 240], ['terra', 140], ['luna', 100]]);
}

export function pickSubscriptionPlan(probe) {
  const codexIds = Array.isArray(probe?.codex_models) ? probe.codex_models : [];
  const utilityIds = Array.isArray(probe?.utility_candidates) ? probe.utility_candidates : [];
  return pickTierPlan(codexIds, utilityIds);
}

export function pickDelegatePlan(probe) {
  const subscription = pickSubscriptionPlan(probe);
  if (subscription) return subscription;
  const available = (probe.models || []).filter(id => isPairingModelId(id)
    && classifyModelModality(id) === 'text');
  const preferred = available.filter(id => /(?:^|[/-])gpt(?:[/-]|$)/i.test(id));
  const models = preferred.length ? preferred : available;
  return pickTierPlan(models, probe.utility_candidates?.length ? probe.utility_candidates : models);
}

export function pickTierPlan(models, utilityIds) {
  if (!models.length) return null;
  const sonnetModel = pickDefaultSubscriptionModel({ codex_models: models });
  const fableModel = pickBest(models, [['6.2-astra', 320], ['astra', 260], ['pro', 180], ['sol', 100]]);
  const utilityModel = utilityIds[0] || DEFAULT_UTILITY.model;

  return {
    tiers: {
      sonnet: {
        ...DEFAULT_TIERS.sonnet,
        consult_model: sonnetModel,
        exec_model: sonnetModel,
        reasoning_effort: 'medium',
        fallback_models: [],
      },
      opus: {
        ...DEFAULT_TIERS.opus,
        consult_model: sonnetModel,
        exec_model: sonnetModel,
        escalate_model: fableModel,
        escalate_effort_threshold: 'xhigh',
        reasoning_effort: 'high',
        fallback_models: [],
      },
      fable: {
        ...DEFAULT_TIERS.fable,
        consult_model: fableModel,
        exec_model: fableModel,
        reasoning_effort: 'xhigh',
        fallback_models: [],
      },
    },
    utility_model: utilityModel,
  };
}

function emptyProbeResult(url, error) {
  return {
    reachable: false,
    url,
    total_models: 0,
    models: [],
    text_models: [],
    media_models: { image: [], music: [], video: [] },
    unavailable_models: [],
    codex_models: [],
    openai_models: [],
    gemini_models: [],
    codex_ready: false,
    utility_candidates: [],
    error,
  };
}

export function probeMagpie(baseUrl = DEFAULT_MAGPIE_URL, apiKey = '', timeoutMs = 2000, excludedTokens = [], options = {}) {
  const cleanedUrl = String(baseUrl || DEFAULT_MAGPIE_URL).replace(/\/+$/, '');
  const magpieConfigDir = resolveMagpieConfigDir(options?.magpieConfigDir);
  const local = matchesMagpieConfigDir(cleanedUrl, magpieConfigDir);
  const settings = local ? readJsonSafe(join(magpieConfigDir, 'settings.json')) : null;
  const { outputDir, ...mediaSettings } = normalizeMedia(settings);
  const availability = local ? readMagpieLocalAvailability(magpieConfigDir) : null;
  const mediaModels = { image: [], music: [], video: [] };
  const allowed = id => id && !(apiKey && (id === apiKey || (apiKey.length >= 8 && id.includes(apiKey)))) && !isExcludedModel(id, excludedTokens);
  for (const id of availability?.mediaIds || []) {
    if (allowed(id) && !blockedLocally(id, availability)) mediaModels[classifyModelModality(id)].push(id);
  }
  const mediaFields = { media_models: mediaModels, media_settings: mediaSettings };
  const failure = (error) => ({ ...emptyProbeResult(cleanedUrl, error), ...mediaFields });
  let parsed;
  try {
    parsed = new URL(`${cleanedUrl.replace(/\/v1$/, '')}/v1/models`);
  } catch (err) {
    return Promise.resolve(failure(err.message));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.resolve(failure(`Unsupported scheme: ${parsed.protocol}`));
  }

  const client = parsed.protocol === 'https:' ? https : http;
  const headers = { Accept: 'application/json' };
  if (apiKey && !/^[\x20-\x7e]+$/.test(apiKey)) return Promise.resolve(failure('Invalid gateway credential.'));
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolveProbe({ ...result, ...mediaFields });
    };

    const req = client.request(
      parsed,
      { method: 'GET', headers },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          finish(emptyProbeResult(cleanedUrl, `HTTP ${res.statusCode} redirect rejected`));
          return;
        }
        const chunks = [];
        let totalBytes = 0;
        const maxBytes = 1024 * 1024;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes <= maxBytes) chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish(emptyProbeResult(cleanedUrl, `HTTP ${res.statusCode}`));
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            if (totalBytes > maxBytes || !Array.isArray(body?.data)) throw new Error('Invalid model catalog');
            const models = body.data;
            const candidates = [];
            for (const item of models) {
              const id = typeof item?.id === 'string' ? item.id : '';
              if (!allowed(id)) continue;
              candidates.push({ item, id });
            }

            const survivingIds = new Set();
            const unavailableSet = new Set();
            const groupCandidates = [];
            for (const { id } of candidates) {
              if (id.startsWith('group/')) {
                groupCandidates.push(id);
                continue;
              }
              if (blockedLocally(id, availability)) unavailableSet.add(id);
              else survivingIds.add(id);
            }

            if (groupCandidates.length) {
              let pending = groupCandidates.filter((id) => {
                if (availability?.unavailableModels.has(id)) {
                  unavailableSet.add(id);
                  return false;
                }
                return true;
              });
              let progressed = true;
              while (pending.length && progressed) {
                progressed = false;
                const nextPending = [];
                for (const id of pending) {
                  const members = availability?.groups.get(id);
                  if (!members || !members.length || members.some((m) => survivingIds.has(m))) {
                    survivingIds.add(id);
                    progressed = true;
                  } else {
                    nextPending.push(id);
                  }
                }
                pending = nextPending;
              }
              for (const id of pending) unavailableSet.add(id);
            }

            const visibleIds = [];
            const textModels = [];
            const codexSet = new Set();
            const openaiSet = new Set();
            const geminiSet = new Set();
            const utilSet = new Set();
            for (const { item, id } of candidates) {
              if (!survivingIds.has(id)) continue;
              const owned = String(item?.owned_by || '').toLowerCase();
              const label = String(item?.magpie_label || '').toLowerCase();
              const isGroup = id.startsWith('group/') || id.startsWith('auto/') || label.includes('routing group');
              visibleIds.push(id);
              const modality = classifyModelModality(id);
              if (modality !== 'text') {
                if (mediaModels[modality] && !mediaModels[modality].includes(id)) mediaModels[modality].push(id);
                continue;
              }
              textModels.push(id);
              if (id.toLowerCase().includes('gemini')) geminiSet.add(id);
              if (isGroup) {
                if (isUtilityCandidate(item, excludedTokens)) utilSet.add(id);
              } else if (id.startsWith('codex/')) {
                codexSet.add(id);
              } else if (owned === 'openai' || id.startsWith('openai/')) {
                openaiSet.add(id);
              } else if (isUtilityCandidate(item, excludedTokens)) {
                utilSet.add(id);
              }
            }
            const codexModels = [...codexSet];
            const openaiModels = [...openaiSet];
            const geminiModels = [...geminiSet];
            const utilityCandidates = [...utilSet].sort((a, b) => {
              const diff = utilityRankScore(b) - utilityRankScore(a);
              if (diff !== 0) return diff;
              return b.localeCompare(a);
            });
            finish({
              reachable: true,
              url: cleanedUrl,
              total_models: visibleIds.length,
              models: visibleIds,
              text_models: textModels,
              unavailable_models: [...unavailableSet],
              codex_models: codexModels,
              openai_models: openaiModels,
              gemini_models: geminiModels,
              codex_ready: codexModels.length > 0,
              utility_candidates: utilityCandidates,
              error: '',
            });
          } catch {
            finish(emptyProbeResult(cleanedUrl, 'Invalid gateway model response.'));
          }
        });
      },
    );

    const deadline = setTimeout(() => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('error', (err) => {
      finish(emptyProbeResult(cleanedUrl, err.message));
    });
    req.end();
  });
}

export function buildMagpieCliEnv() {
  const env = { ...process.env };
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[key];
  }
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.no_proxy = '127.0.0.1,localhost,::1';
  return env;
}

function executablePathDirs() {
  return String(process.env.PATH || '').split(delimiter).filter(Boolean);
}

function findExecutable(candidates) {
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return resolve(candidate);
      }
    } catch {
      // The candidate may be missing or inaccessible.
    }
  }
  return '';
}

export function findMagpieCli(configuredPath = '') {
  const candidates = [];
  const dirs = executablePathDirs();
  for (const override of [configuredPath, process.env.MAGPIE_BIN]) {
    const raw = String(override || '').trim();
    if (raw) {
      candidates.push(expandUser(raw));
      if (basename(raw) === raw) candidates.push(...dirs.map((dir) => join(dir, raw)));
    }
  }

  const windows = process.platform === 'win32';
  const names = windows ? ['magpie.com', 'magpie.exe', 'magpie.cmd', 'magpie'] : ['magpie'];
  if (windows) {
    if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'Programs', 'magpie'));
    for (const variable of ['ProgramFiles', 'ProgramFiles(x86)']) {
      if (process.env[variable]) dirs.push(join(process.env[variable], 'magpie'));
    }
  } else {
    dirs.push(join(homedir(), '.local', 'bin'), join(homedir(), '.local', 'opt', 'magpie'), '/opt/homebrew/bin', '/usr/local/bin');
    if (process.platform === 'darwin') {
      dirs.push('/Applications/Magpie.app/Contents/MacOS', '/Applications/magpie.app/Contents/MacOS');
    }
  }
  return findExecutable([...candidates, ...dirs.flatMap((dir) => names.map((name) => join(dir, name)))]);
}

export function findApiBackup(subModel, openaiModels) {
  if (!Array.isArray(openaiModels) || !openaiModels.length) return '';
  const bare = String(subModel || '').split('/').pop().toLowerCase();
  for (const oid of openaiModels) {
    if (String(oid || '').split('/').pop().toLowerCase() === bare) return oid;
  }
  if (bare.includes('astra')) return pickBest(openaiModels, [['astra', 220], ['sol', 120]]);
  if (bare.includes('sol')) return pickBest(openaiModels, [['sol', 220], ['terra', 120]]);
  return pickBest(openaiModels, [['terra', 200], ['mini', 150], ['sol', 100]]);
}
