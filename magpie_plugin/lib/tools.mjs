import { scheduleTimeout } from '../../core/timeout.mjs';
/**
 * Zero-dependency native Magpie tool definitions for GemPT.
 *
 * Exposes `run`, `ask`, and `ctl` (registered by Magpie as
 * `gempt_run`, `gempt_ask`, `gempt_ctl` at
 * `http://127.0.0.1:3425/mcp/magpie/tools/gempt`).
 *
 * Safety defaults follow `@magpie-community/tools-layerfs`:
 * - Writable `gempt_run` requires plugin option `exec: true` (or env override).
 * - Gateway HTTP requests talk directly via node:http/https (bypassing proxies) and refuse 3xx redirects.
 * - Workspace paths reject sensitive roots (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/{magpie,gempt}, ~, /)
 *   and file attachments enforce realpath containment + secret-file filtering.
 */
import { readNativeRun, startNativeRun, waitForNativeRun } from './native-runs.mjs';
import { readAppServerState } from './app-server-client.mjs';
import { findCodexCli } from './app-server-manager.mjs';
import { TurnInterrupted } from './app-server-run.mjs';
import { detectAvailableRunners, getRunner, nativeSessionId, resolveRunnerId } from '../../core/runners/registry.mjs';
import { listActiveRoster, runDirectory, saveRun } from '../../core/runs.mjs';
import { upsertRunLineage } from '../../core/swarm-bus.mjs';
import { validateSessionId } from '../../core/state.mjs';
import { foldCase, isSameOrInside, normalizeWorkspaceCwd, realOrResolve } from '../../core/workspace-cwd.mjs';
import { TOOLS, outputTokensSchema, timeoutSchema } from '../../core/tool-schemas.mjs';
import { configuredConsultTimeoutSec, CLI_CHOICES, codexAppServerExtraArgs, getMcpEffort, getPairing, hasRuntimeConfig, isPairingModelId } from '../../core/config.mjs';
import { pickDelegatePlan } from '../../core/magpie.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, openSync, readFileSync, readSync, rmSync, statSync, closeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import {
  DEFAULT_MAGPIE_URL,
  DEFAULT_TIERS,
  DEFAULT_UTILITY,
  WORKLOAD,
  EFFORT_RANK,
  TIER_ORDER,
  VALID_EFFORTS,
  VALID_SANDBOXES,
  defaultGatewayFromEnv,
  expandUser,
  explicitTitle,
  normalizeDefaultTier,
  normalizeTitle,
  pickSubscriptionPlan,
  probeMagpie,
  readJsonSafe,
  readState,
  resolveConfigPath,
  resolveExcludedTokens,
  resolveMagpieApiKey,
  resolveMagpieConfigDir,
  resolveSessionsDir,
  sessionGoal,
  writeConfigAtomic,
} from './backend.mjs';
import {
  buildEscalationSuggestion,
  classifyTaskEffort,
  DEFAULT_EXEC_TIMEOUT_SEC, effortTimeoutFloor, resolveExecTimeoutSec,
  isAstraModel,
} from './routing.mjs';

export { normalizeWorkspaceCwd };

const CONSULT_TIERS = ['chore', ...TIER_ORDER];
const VALID_EFFORTS_SET = new Set(VALID_EFFORTS);
const VALID_API_MODES = new Set(['responses', 'chat']);
const SANDBOX_RANK = Object.freeze({ 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 });
const MAX_GATEWAY_RESPONSE_BYTES = 128 * 1024 * 1024;
const EXEC_STRIP_ENV = [
  'CODEX_WINDOWS_REGISTERED_CORE',
  'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
];

const CONSULT_SYSTEM_PROMPT = [
  'You are a specialist GPT reasoning collaborator working behind Gemini (the human-facing orchestrator).',
  'Produce dense, precise, verifiable technical analysis rather than conversational filler.',
  'Cite exact file paths, line numbers, invariants, failure modes, and concrete verification steps.',
  'If provided evidence is insufficient to prove a claim, state the exact missing evidence explicitly.',
].join('\n');

const EXEC_SYSTEM_HEADER = [
  'You are executing a task delegated by Gemini (the human-facing orchestrator).',
  'Follow the scope and hard constraints strictly, verify your changes by running the requested checks,',
  'and conclude with a concise engineering report: changed files, exact commands run and results, and remaining risks.',
].join('\n');

export function isExecEnabled(options = {}, env = process.env) {
  return options?.exec === true || String(env?.GEMPT_MAGPIE_TOOLS_EXEC || '') === '1';
}

function callingAgent(callCtx) {
  const raw = callCtx?.agent;
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 40) : '';
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function isSecretPath(relPath) {
  const parts = String(relPath || '').split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === '.git' || lower === '.ssh' || lower === '.aws' || lower === '.gnupg') return true;
    if (lower === '.env' || lower.startsWith('.env.')) return true;
    if (lower === 'id_rsa' || lower === 'id_ed25519' || lower === 'id_ecdsa') return true;
    if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  }
  return false;
}

function readContextFiles(filePaths, cwd, limits = {}) {
  const byteLimit = (value) => Number.isFinite(value) && value > 0 ? Math.floor(value) : Infinity;
  const maxFileBytes = byteLimit(limits.max_context_file_bytes);
  const maxTotalBytes = byteLimit(limits.max_total_context_bytes);
  const list = Array.isArray(filePaths) ? filePaths : [];
  const blocks = [];
  const warnings = [];
  if (!list.length) return { blocks, warnings };
  if (!cwd) {
    throw new Error('cwd is required when file_paths are provided.');
  }

  const base = realOrResolve(cwd);
  let totalUsed = 0;

  for (const rawItem of list) {
    const rawStr = String(rawItem || '').trim();
    if (!rawStr) continue;
    const expanded = expandUser(rawStr);
    const candidate = isAbsolute(expanded) ? expanded : join(base, expanded);
    const resolvedFile = realOrResolve(candidate);

    if (!isSameOrInside(resolvedFile, base)) {
      throw new Error(`Context file is outside workspace: ${rawStr}`);
    }
    const rel = relative(base, resolvedFile);
    if (isSecretPath(rel) || isSecretPath(basename(resolvedFile))) {
      throw new Error(`Refused secret-shaped file path: ${rawStr}`);
    }
    if (!existsSync(resolvedFile)) {
      warnings.push(`Skipped missing file: ${rawStr}`);
      continue;
    }
    let st;
    try {
      st = statSync(resolvedFile);
    } catch (err) {
      warnings.push(`Failed to stat ${resolvedFile}: ${err.message}`);
      continue;
    }
    if (!st.isFile()) {
      warnings.push(`Skipped non-file path: ${rawStr}`);
      continue;
    }

    const remaining = maxTotalBytes - totalUsed;
    if (remaining <= 0) {
      warnings.push(`Total context budget (${maxTotalBytes} bytes) reached; skipped ${resolvedFile}`);
      continue;
    }

    const limit = Math.min(maxFileBytes, remaining);
    let buf;
    let fd;
    try {
      if (st.size <= limit) {
        buf = readFileSync(resolvedFile);
      } else {
        fd = openSync(resolvedFile, 'r');
        buf = Buffer.alloc(limit + 1);
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(fd, buf, offset, buf.length - offset, null);
          if (!n) break;
          offset += n;
        }
        buf = buf.subarray(0, offset);
      }
    } catch (err) {
      warnings.push(`Failed to read ${resolvedFile}: ${err.message}`);
      continue;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }

    if (buf.includes(0)) {
      warnings.push(`Skipped binary file: ${resolvedFile}`);
      continue;
    }

    const truncated = buf.length > limit;
    let sliceLen = Math.min(buf.length, limit);
    while (truncated && sliceLen > 0 && (buf[sliceLen] & 0xc0) === 0x80) sliceLen--;
    const sliced = buf.subarray(0, sliceLen);
    totalUsed += sliceLen;
    const text = sliced.toString('utf-8');
    const lines = text.split(/\r?\n/);
    let numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join('\n');
    if (truncated) {
      const warning = `truncated at ${sliceLen} bytes of ${Math.max(st.size, buf.length)} total bytes`;
      numbered += `\n... [${warning}]`;
      warnings.push(`${resolvedFile}: ${warning}`);
    }
    blocks.push({ path: resolvedFile, content: numbered });
  }

  return { blocks, warnings };
}

function buildConsultMessages({ goal, context = '', fileBlocks = [], constraints = '', expectedOutput = '' }, firstTurn) {
  const sections = [`## Goal\n${String(goal || '').trim()}`];
  if (String(context || '').trim()) sections.push(`## Context\n${String(context).trim()}`);
  if (String(constraints || '').trim()) sections.push(`## Hard Constraints\n${String(constraints).trim()}`);
  if (String(expectedOutput || '').trim()) {
    sections.push(`## Expected Output\n${String(expectedOutput).trim()}`);
  } else {
    sections.push(
      '## Expected Output\n1. Direct conclusion / recommendation\n2. Key reasoning, edge cases, and failure modes\n3. Concrete verification steps or exact next actions',
    );
  }
  const messages = [];
  if (fileBlocks.length) {
    const rendered = fileBlocks.map((blk) => `### File: ${blk.path}\n\`\`\`text\n${blk.content}\n\`\`\``);
    const files = `## Referenced Files\n${rendered.join('\n\n')}`;
    if (firstTurn) messages.push({ role: 'user', content: files });
    else sections.unshift(files);
  }
  return [...messages, { role: 'user', content: sections.join('\n\n') }];
}

function buildExecPrompt({
  goal,
  context = '',
  fileBlocks = [],
  constraints = '',
  verification = '',
  expectedReport = '',
  isResume = false,
}) {
  const sections = [];
  if (!isResume) sections.push(EXEC_SYSTEM_HEADER);
  sections.push(`## Goal\n${String(goal || '').trim()}`);
  if (String(context || '').trim()) sections.push(`## Context\n${String(context).trim()}`);
  if (String(constraints || '').trim()) sections.push(`## Hard Constraints\n${String(constraints).trim()}`);
  if (fileBlocks.length) {
    const rendered = fileBlocks.map((blk) => `### File: ${blk.path}\n\`\`\`text\n${blk.content}\n\`\`\``);
    sections.push(`## Preloaded Files\n${rendered.join('\n\n')}`);
  }
  if (String(verification || '').trim()) sections.push(`## Required Verification\n${String(verification).trim()}`);
  if (String(expectedReport || '').trim()) {
    sections.push(`## Required Report\n${String(expectedReport).trim()}`);
  } else {
    sections.push(
      '## Required Report\nSummarize: (1) modified/created files, (2) exact commands run and observed pass/fail results, (3) any open risks or unverified gaps.',
    );
  }
  return sections.join('\n\n');
}

function postGatewayJson(url, { apiKey = '', payload = {}, timeoutSec = null } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    return Promise.reject(new Error(`Invalid gateway URL '${url}': ${err.message}`));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported URL scheme: ${parsed.protocol}`));
  }
  const client = parsed.protocol === 'https:' ? https : http;
  const bodyStr = JSON.stringify(payload);
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf-8')),
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  return new Promise((resolveReq, rejectReq) => {
    let cancelIdleTimer;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      cancelIdleTimer?.();
      if (err) rejectReq(err);
      else resolveReq(val);
    };

    const req = client.request(parsed, { method: 'POST', headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        finish(Object.assign(new Error(`Magpie HTTP ${res.statusCode} redirect rejected at ${url}`), { statusCode: res.statusCode }));
        return;
      }
      const tooLarge = () => {
        const error = Object.assign(new Error(`Magpie response exceeds ${MAX_GATEWAY_RESPONSE_BYTES} bytes at ${url}`),
          { code: 'ERR_GEMPT_RESPONSE_TOO_LARGE' });
        finish(error);
        res.destroy(error);
      };
      res.on('error', (err) => finish(err));
      if (Number(res.headers['content-length']) > MAX_GATEWAY_RESPONSE_BYTES) return tooLarge();
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_GATEWAY_RESPONSE_BYTES) return tooLarge();
        chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish(Object.assign(new Error(`Magpie HTTP ${res.statusCode} at ${url}: ${raw}`), { statusCode: res.statusCode }));
          return;
        }
        try {
          const data = JSON.parse(raw);
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            finish(new Error(`Unexpected JSON payload from ${url}`));
            return;
          }
          finish(null, data);
        } catch (err) {
          finish(new Error(`Magpie returned non-JSON from ${url}: ${err.message}`));
        }
      });
    });

    if (timeoutSec > 0) {
      const timedOut = () => req.destroy(new Error(`Magpie request timed out after ${timeoutSec}s at ${url}`));
      // Track socket inactivity in safe timer segments, including budgets longer than 24.85 days.
      const reset = () => {
        cancelIdleTimer?.();
        if (!settled) cancelIdleTimer = scheduleTimeout(timedOut, timeoutSec);
      };
      req.on('socket', (socket) => {
        reset();
        socket.on('data', reset);
        req.once('close', () => socket.off('data', reset));
      });
      req.on('drain', reset);
      req.on('finish', reset);
    }
    req.on('error', (err) => finish(err));
    req.write(bodyStr);
    req.end();
  });
}

function extractResponsesText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string' && item.text.trim()) chunks.push(item.text.trim());
    for (const block of Array.isArray(item.content) ? item.content : []) {
      if (!block || typeof block !== 'object') continue;
      if ((block.type === 'output_text' || block.type === 'text' || block.type === undefined) && typeof block.text === 'string' && block.text.trim()) {
        chunks.push(block.text.trim());
      }
    }
  }
  return chunks.join('\n\n').trim();
}

function extractChatText(data) {
  const choices = Array.isArray(data?.choices) ? data.choices : [];
  if (!choices.length || typeof choices[0] !== 'object') return '';
  const content = choices[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((item) => item && typeof item === 'object' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n')
      .trim();
  }
  return '';
}

async function callResponses({ cacheKey, baseUrl, apiKey, model, messages, reasoningEffort = '', instructions = '', maxOutputTokens = null, timeoutSec = null }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/responses`;
  const payload = { model, input: messages };
  if (maxOutputTokens != null) payload.max_output_tokens = maxOutputTokens;
  if (String(instructions || '').trim()) payload.instructions = String(instructions).trim();
  if (reasoningEffort && reasoningEffort !== 'none') payload.reasoning = { effort: reasoningEffort };

  let data;
  try {
    data = await postGatewayJson(url, { apiKey, timeoutSec,
      payload: cacheKey ? { ...payload, prompt_cache_key: cacheKey } : payload });
  } catch (err) {
    if (!cacheKey || ![400, 422].includes(err.statusCode) || !/prompt_cache_key/i.test(err.message)) throw err;
    data = await postGatewayJson(url, { apiKey, payload, timeoutSec });
  }
  if (data.error) {
    throw new Error(`Model error from ${model}: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error)}`);
  }
  const text = extractResponsesText(data);
  const usage = data.usage || {};
  const warning = data.status === 'incomplete'
    ? `Model output incomplete (${data.incomplete_details?.reason || 'upstream output limit'}).` : null;
  if (!text && !warning) {
    const rTokens = usage?.output_tokens_details?.reasoning_tokens;
    throw new Error(`Empty output from '${model}' on /v1/responses (status=${data.status}, reasoning_tokens=${rTokens ?? '-'}). Try increasing max_output_tokens.`);
  }
  return {
    text,
    warning,
    servedModel: String(data.model || model),
    usage,
    responseId: data.id || '',
  };
}

async function callChat({ baseUrl, apiKey, model, messages, reasoningEffort = '', instructions = '', maxOutputTokens = null, timeoutSec = null }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
  const fullMessages = String(instructions || '').trim()
    ? [{ role: 'system', content: String(instructions).trim() }, ...messages]
    : [...messages];
  const payload = { model, messages: fullMessages };
  if (maxOutputTokens != null) payload.max_tokens = maxOutputTokens;
  if (reasoningEffort && reasoningEffort !== 'none') payload.reasoning_effort = reasoningEffort;

  let data;
  try {
    data = await postGatewayJson(url, { apiKey, payload, timeoutSec });
  } catch (err) {
    const roleError = /\b(?:user|roles?|messages?)\b/i.test(err.message)
      && /\b(?:alternat(?:e|ing|ion)|consecutive|in a row|back.to.back)\b/i.test(err.message);
    if (!roleError || ![400, 422].includes(err.statusCode) || messages[0]?.role !== 'user' || messages[1]?.role !== 'user') throw err;
    const end = messages.findIndex((message) => message.role !== 'user');
    const count = end < 0 ? messages.length : end;
    const merged = { role: 'user', content: messages.slice(0, count).map((m) => m.content).join('\n\n') };
    const retry = [...fullMessages.slice(0, fullMessages.length - messages.length), merged, ...messages.slice(count)];
    data = await postGatewayJson(url, { apiKey, payload: { ...payload, messages: retry }, timeoutSec });
  }
  if (data.error) {
    throw new Error(`Model error from ${model}: ${typeof data.error === 'string' ? data.error : JSON.stringify(data.error)}`);
  }
  const text = extractChatText(data);
  const usage = data.usage || {};
  const warning = data.choices?.[0]?.finish_reason === 'length'
    ? 'Model output reached the upstream token limit (finish_reason=length).' : null;
  if (!text && !warning) {
    const rTokens = usage?.completion_tokens_details?.reasoning_tokens;
    throw new Error(`Empty output from '${model}' on /v1/chat/completions (reasoning_tokens=${rTokens ?? '-'}). Try increasing max_output_tokens.`);
  }
  return {
    text,
    warning,
    servedModel: String(data.model || model),
    usage,
    responseId: data.id || '',
  };
}

function nowIso() {
  return new Date().toISOString();
}

function generateSessionId(mode) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${mode}-${stamp}-${randomBytes(4).toString('hex')}`;
}

function sessionPath(sessionsDir, sessionId) {
  return join(sessionsDir, `${validateSessionId(sessionId)}.json`);
}

function loadSession(sessionsDir, sessionId) {
  const file = sessionPath(sessionsDir, sessionId);
  if (!existsSync(file)) return null;
  return readJsonSafe(file);
}

function saveSession(sessionsDir, record) {
  const file = sessionPath(sessionsDir, record.session_id);
  const stamped = {
    ...record,
    created_at: record.created_at || nowIso(),
    updated_at: nowIso(),
  };
  const written = writeConfigAtomic(file, stamped);
  if (!written.ok) throw new Error(written.error);
  return file;
}

function formatSummaryHeader({ mode, tier, model, effort, sessionId, elapsedSec, usage, extra = {} }) {
  const parts = [
    `mode=${mode}`,
    `tier=${tier}`,
    `model=${model}`,
    `effort=${effort || 'default'}`,
    `session_id=${sessionId}`,
    `elapsed=${elapsedSec.toFixed(2)}s`,
  ];
  const tokIn = usage?.input_tokens ?? usage?.prompt_tokens;
  const tokOut = usage?.output_tokens ?? usage?.completion_tokens;
  if (tokIn !== undefined || tokOut !== undefined) {
    parts.push(`tokens=in:${tokIn || 0}/out:${tokOut || 0}`);
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') parts.push(`${k}=${v}`);
  }
  return `[${parts.join(' | ')}]`;
}

async function resolveRuntimeConfig({ configPath, tierForProbe, allowUtilityOnly = false, probeTimeoutMs = 2000, env = process.env } = {}) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const rawCfg = readJsonSafe(resolvedConfigPath);
  const baseUrl = String(rawCfg?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
  const trusted = String(env?.GEMPT_TRUSTED_GATEWAY || DEFAULT_MAGPIE_URL).replace(/\/+$/, '');
  const apiKey = rawCfg
    ? resolveMagpieApiKey({ magpie: { ...rawCfg.magpie, base_url: baseUrl } }, baseUrl)
    : (baseUrl === trusted || isLoopbackUrl(baseUrl) ? resolveMagpieApiKey({ magpie: { base_url: baseUrl } }) : '');

  if (hasRuntimeConfig(rawCfg)) {
    return {
      configured: true,
      configSource: 'config',
      configPath: resolvedConfigPath,
      baseUrl,
      apiKey,
      cfg: rawCfg,
    };
  }

  const excluded = resolveExcludedTokens({});
  const probe = await probeMagpie(baseUrl, apiKey, probeTimeoutMs, excluded);
  if (!probe.reachable) {
    throw new Error(`Cannot reach local Magpie gateway at ${baseUrl}: ${probe.error || 'offline'}`);
  }
  const subPlan = pickDelegatePlan(probe);
  const wantUtility = allowUtilityOnly && String(tierForProbe || '').trim().toLowerCase() === 'chore';
  if (!subPlan && (!wantUtility || !(probe.utility_candidates || []).length)) {
    throw new Error('请在 Magpie 接入可用于对话的模型后刷新。');
  }

  const synthTiers = subPlan ? subPlan.tiers : DEFAULT_TIERS;
  const utilityModel = probe.utility_candidates?.[0] || subPlan?.utility_model || DEFAULT_UTILITY.model;
  return {
    configured: false,
    configSource: probe.codex_ready ? 'auto_subscription' : 'auto_magpie',
    configPath: resolvedConfigPath,
    baseUrl,
    apiKey,
    probe,
    cfg: {
      version: 1,
      magpie: { base_url: baseUrl },
      codex: { default_sandbox: 'workspace-write', timeout_sec: DEFAULT_EXEC_TIMEOUT_SEC },
      routing_policy: { default_tier: 'sonnet', failover_mode: 'paired' },
      tiers: synthTiers,
      utility: { ...DEFAULT_UTILITY, model: utilityModel },
      limits: {},
    },
  };
}

function shouldRetryFallback(err) {
  if (err?.code === 'ERR_GEMPT_RESPONSE_TOO_LARGE') return false;
  const code = err?.statusCode;
  if (code === 429) return true;
  if (Number.isFinite(code) && code >= 500) return true;
  if (code !== undefined) return false;
  return !/redirect rejected/i.test(String(err?.message || ''));
}

async function pairedModel(runtime, args, session, probeTimeoutMs) {
  if (args.tier || (session && !session.paired_model)) return null;
  const { cfg } = runtime;
  const family = Object.hasOwn(WORKLOAD.pairings, args.gemini_family) ? args.gemini_family : '';
  if (!session && !args.mcp && !family) return null;
  const tier = session
    ? (/^(paired(?::[a-z]+)?|mcp)$/.test(session.tier || '') ? session.tier : 'paired')
    : (family ? `paired:${family}` : 'mcp');
  let model = session?.paired_model || getPairing(cfg.routing_policy, family);
  const excluded = resolveExcludedTokens(cfg);
  if (model === 'default') {
    const probe = runtime.probe ?? await probeMagpie(runtime.baseUrl, runtime.apiKey, probeTimeoutMs, excluded);
    model = pickDelegatePlan(probe)?.tiers.sonnet.consult_model;
    if (!model) throw new Error('Select a Magpie delegate in GemPT.');
  }
  if (!isPairingModelId(model)) throw new Error('Invalid paired Magpie model ID.');
  if (excluded.some(token => model.toLowerCase().includes(token))) {
    throw new Error('The paired Magpie model is excluded. Change the pairing in GemPT.');
  }
  return { model, tier, failoverMode: 'paired', fallbackModels: [] };
}

function resolveTierTarget(cfg, requestedTier, { allowChore, escalate, effortOverride } = {}) {
  const policy = cfg?.routing_policy || {};
  const failoverMode = String(policy.failover_mode || 'subscription_only').trim() || 'subscription_only';
  const raw = String(requestedTier || '').trim().toLowerCase();
  const effectiveTier = raw ? (raw === 'chore' ? 'chore' : normalizeDefaultTier(raw)) : (normalizeDefaultTier(policy.default_tier) || 'sonnet');

  const valid = allowChore ? CONSULT_TIERS : TIER_ORDER;
  if (!effectiveTier || !valid.includes(effectiveTier)) {
    throw new Error(`Invalid tier '${String(requestedTier || '')}'. Expected one of: ${valid.join(', ')}.`);
  }

  if (effectiveTier === 'chore') {
    const util = cfg?.utility || DEFAULT_UTILITY;
    return {
      tier: 'chore',
      failoverMode,
      model: String(util.model || DEFAULT_UTILITY.model),
      effort: effortOverride || String(util.reasoning_effort ?? 'low'),
      apiMode: String(util.api_mode || 'chat'),
      maxOutputTokens: util.max_output_tokens ?? null,
      fallbackModels: Array.isArray(util.fallback_models) ? util.fallback_models.filter(Boolean).map(String) : [],
      escalated: false,
    };
  }

  const tierCfg = { ...DEFAULT_TIERS[effectiveTier], ...(cfg?.tiers?.[effectiveTier] || {}) };
  let model = String(tierCfg.consult_model || DEFAULT_TIERS[effectiveTier].consult_model).trim();
  let effort = String(effortOverride || tierCfg.reasoning_effort || 'medium').trim();
  const thresh = String(tierCfg.escalate_effort_threshold || DEFAULT_TIERS[effectiveTier].escalate_effort_threshold || 'high').trim();
  const threshRank = EFFORT_RANK[thresh] ?? 4;
  if (escalate && !effortOverride && (EFFORT_RANK[effort] ?? 3) < threshRank) {
    effort = thresh;
  }

  let escalated = false;
  const meetsThreshold = (EFFORT_RANK[effort] ?? 3) >= threshRank;
  if ((escalate || meetsThreshold) && tierCfg.escalate_model && !model.startsWith('auto/')) {
    model = String(tierCfg.escalate_model).trim();
    escalated = true;
  }

  if (!isPairingModelId(model)) {
    throw new Error(`Unsupported target model '${model}' for tier '${effectiveTier}'.`);
  }

  const seenFallbacks = new Set([model]);
  const fallbackModels = [];
  if (failoverMode === 'api_fallback' && Array.isArray(tierCfg.fallback_models)) {
    for (const item of tierCfg.fallback_models) {
      const fb = String(item || '').trim();
      if (!fb || seenFallbacks.has(fb)) continue;
      seenFallbacks.add(fb);
      fallbackModels.push(fb);
    }
  }

  return {
    tier: effectiveTier,
    failoverMode,
    model,
    execModel: escalated ? model : (String(tierCfg.exec_model || '').trim() || model),
    effort,
    apiMode: String(tierCfg.api_mode || 'responses'),
    maxOutputTokens: tierCfg.max_output_tokens ?? null,
    fallbackModels,
    escalated,
  };
}

async function resolveGptTarget(runtime, args, priorSession, { allowChore = false, probeTimeoutMs } = {}) {
  const { cfg } = runtime;
  const explicitEffort = args.reasoning_effort || '';
  if (explicitEffort && !VALID_EFFORTS_SET.has(explicitEffort)) {
    throw new Error(`Invalid reasoning_effort '${explicitEffort}'.`);
  }
  const explicitModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : '';
  if (explicitModel) {
    if (!isPairingModelId(explicitModel)) {
      throw new Error(`Invalid explicit model ID '${explicitModel}'.`);
    }
    const effort = explicitEffort || String(priorSession?.reasoning_effort || '').trim() || getMcpEffort(cfg.routing_policy);
    const hasAstraFloor = isAstraModel(explicitModel);
    return {
      resolved: {
        model: explicitModel,
        execModel: explicitModel,
        tier: args.tier || priorSession?.tier || 'paired',
        failoverMode: 'paired',
        fallbackModels: [],
        effort: hasAstraFloor && EFFORT_RANK[effort] < EFFORT_RANK.medium ? 'medium' : effort,
        apiMode: 'responses',
        maxOutputTokens: null,
        escalated: false,
      },
      autoEffortInfo: null,
      paired: explicitModel,
    };
  }
  const paired = await pairedModel(runtime, args, priorSession, probeTimeoutMs);
  const policy = cfg.routing_policy;
  const escalate = Boolean(args.escalate);
  const resolveTarget = (effortOverride) => {
    if (!paired) return resolveTierTarget(cfg, args.tier || priorSession?.tier, { allowChore, escalate, effortOverride });
    const effort = effortOverride || getMcpEffort(policy);
    const hasAstraFloor = isAstraModel(paired.model);
    return {
      ...paired,
      effort: hasAstraFloor && EFFORT_RANK[effort] < EFFORT_RANK.medium ? 'medium' : effort,
      apiMode: 'responses',
      maxOutputTokens: null,
      escalated: false,
    };
  };
  let resolved = resolveTarget(explicitEffort || String(priorSession?.reasoning_effort || '').trim());
  let autoEffortInfo = null;
  if (policy?.auto_effort && !explicitEffort && !priorSession && resolved.tier !== 'chore') {
    autoEffortInfo = classifyTaskEffort({
      tier: resolved.tier, tierDefaultEffort: resolved.effort, modelId: resolved.model, escalate,
      goal: args.goal, context: args.context, constraints: args.constraints,
      fileCount: Array.isArray(args.file_paths) ? args.file_paths.length : 0,
    });
    resolved = resolveTarget(autoEffortInfo.effort);
  }
  return { resolved, autoEffortInfo, paired: paired?.model || '' };
}

export function createGemptTools({ options = {}, env = process.env, ...host } = {}) {
  return Object.fromEntries(TOOLS.filter(({ name }) => name.startsWith('gpt_')).map((tool) => {
    const { name, description, inputSchema } = tool;
    const key = name.slice(4);
    return [key, {
      description,
      args: inputSchema,
      async execute(args = {}, callCtx) {
        if (key === 'run' && args.access === 'inspect' && args.workspace === 'share') {
          throw new Error("workspace='share' is not allowed with read-only access ('inspect'); use workspace='inherit' for read-only inspection.");
        }
        if (key === 'run' && args.access !== 'inspect' && !isExecEnabled(options, env)) {
          throw new Error('Writable gempt_run is disabled. Enable the GemPT plugin option `exec: true`.');
        }
        if (key === 'swarm' && args.action === 'add' && args.access !== 'inspect' && !isExecEnabled(options, env)) {
          throw new Error('Writable gempt_swarm add is disabled. Enable the GemPT plugin option `exec: true`.');
        }
        const overrides = { ...host, configPath: resolveConfigPath(host.configPath || env.GEMPT_CONFIG),
          sessionsDir: resolveSessionsDir(host.sessionsDir || env.GEMPT_SESSIONS_DIR) };
        const { handleTool } = await import('../../core/mcp-server.mjs');
        const result = await handleTool(name, args, env, overrides, callCtx);
        const receipt = JSON.parse(result.content[0].text);
        return result.isError ? { ...receipt, isError: true } : receipt;
      },
    }];
  }));
}

export function createExecutionTools({
  configPath,
  sessionsDir,
  magpieConfigDir,
  antigravityPluginDir,
  codexCliPath,
  options = {},
  execRunFile,
  newExecSession,
  projection,
  allowSandboxUpgrade,
  worktreePath,
  sourceCwd,
  swarmId,
  swarmAgent,
  swarmFork,
  swarmWake,
  hostCwdBound,
  env = process.env,
  probeTimeoutMs = 2000,
} = {}) {
  const resolvedMagpieDir = resolveMagpieConfigDir(magpieConfigDir);
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir);

  const tools = {
    discover: {
      description:
        'Scan the Magpie gateway for available models, execution CLI readiness, and active GemPT config.',
      args: {
        type: 'object',
        properties: {
          magpie_url: { type: 'string', description: 'Optional local Magpie gateway URL override.' },
        },
      },
      async execute(args = {}) {
        const rawCfg = readJsonSafe(resolveConfigPath(configPath));
        const baseUrl = String(args?.magpie_url || rawCfg?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
        const apiKey = rawCfg
          ? resolveMagpieApiKey({ magpie: { ...rawCfg.magpie, base_url: baseUrl } }, baseUrl)
          : (isLoopbackUrl(baseUrl) ? resolveMagpieApiKey({ magpie: { base_url: baseUrl } }) : '');
        const probe = await probeMagpie(baseUrl, apiKey, probeTimeoutMs, resolveExcludedTokens(rawCfg || {}));
        const subPlan = pickSubscriptionPlan(probe);
        const codexPath = findCodexCli(codexCliPath || rawCfg?.codex?.cli_path || '', env);
        const runners = detectAvailableRunners(rawCfg || {}, env);
        return {
          configured: Boolean(rawCfg),
          config_path: resolveConfigPath(configPath),
          failover_mode: String(rawCfg?.routing_policy?.failover_mode || 'subscription_only'),
          api_fallback_available: (probe.openai_models || []).length > 0,
          exec_enabled: isExecEnabled(options, env),
          magpie: {
            reachable: probe.reachable,
            url: probe.url,
            total_models: probe.total_models,
            models: probe.models,
            codex_models: probe.codex_models,
            openai_models: probe.openai_models || [],
            gemini_models: probe.gemini_models,
            utility_candidates: probe.utility_candidates,
            error: probe.error,
          },
          codex_cli: {
            found: Boolean(codexPath),
            path: codexPath,
          },
          runners,
          recommended_subscription_plan: subPlan,
        };
      },
    },

    status: {
      description: 'Show redacted GemPT configuration, connected Magpie clients, tool readiness, and recent sessions/runs.',
      args: {
        type: 'object',
        properties: {
          run_id: { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'Retrieve the state and final result of an existing native Codex job.' },
          wait_sec: { type: 'number', minimum: 0, maximum: 20, description: 'Wait up to 20 seconds for a terminal result when polling a run.' },
          session_limit: { type: 'number', description: 'Max recent items to return (1-20, default 6).' },
        },
      },
      async execute(args = {}) {
        if (args.run_id !== undefined) {
          const record = readNativeRun(resolvedSessionsDir, args.run_id);
          normalizeWorkspaceCwd(record.cwd, { configPath, magpieConfigDir: resolvedMagpieDir, env });
          return waitForNativeRun(resolvedSessionsDir, args.run_id, args.wait_sec || 0, { configPath, env });
        }
        const execEnabled = isExecEnabled(options, env);
        const state = await readState({
          configPath,
          sessionsDir: resolvedSessionsDir,
          magpieConfigDir: resolvedMagpieDir,
          antigravityPluginDir,
          execEnabled,
          probeTimeoutMs,
        });
        const limit = Number.isFinite(Number(args?.session_limit)) ? Math.max(1, Math.min(20, Number(args.session_limit))) : 6;
        return {
          ...state,
          recent_sessions: (state.recent_sessions || []).slice(0, limit),
          recent_runs: (state.recent_runs || []).slice(0, limit),
        };
      },
    },

    consult: {
      description:
        'Consult GPT via local Magpie. Use gemini_family for the Antigravity pairing, or tier="chore" for fast log summarization and cleanup. On failure retry in a fresh thread without session_id.',
      args: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Clear statement of what the collaborator should solve, critique, summarize, or decide.' },
          gemini_family: WORKLOAD.schema.properties.gemini_family,
          tier: { type: 'string', enum: CONSULT_TIERS, description: 'Target tier (chore, sonnet, opus, fable). Omit for the current Gemini pairing or configured default tier.' },
          escalate: { type: 'boolean', description: 'For opus tier: escalate from Sol to Astra and bump reasoning effort.' },
          context: { type: 'string', description: 'Verified facts, observations, error messages, and current state.' },
          file_paths: { type: 'array', items: { type: 'string' }, description: 'Optional workspace files to attach (requires cwd).' },
          cwd: { type: 'string', description: 'Workspace directory used to contain relative/validated file_paths.' },
          constraints: { type: 'string', description: 'Hard constraints, invariants, or non-goals.' },
          expected_output: { type: 'string', description: 'Required response structure.' },
          session_id: { type: 'string', description: 'Optional consult session_id to continue prior dialogue.' },
          reasoning_effort: { type: 'string', enum: [...VALID_EFFORTS_SET] },
          max_output_tokens: outputTokensSchema,
          api_mode: { type: 'string', enum: ['responses', 'chat'] },
        },
        required: ['goal'],
      },
      async execute(args = {}, callCtx = {}) {
        const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';
        if (!goal) throw new Error('goal is required and must be a non-empty string.');

        let priorSession = null;
        if (args?.session_id) {
          priorSession = loadSession(resolvedSessionsDir, args.session_id);
          if (!priorSession) throw new Error(`Unknown consult session '${args.session_id}'.`);
          if (priorSession.mode && priorSession.mode !== 'consult') {
            throw new Error(`Session '${args.session_id}' is mode='${priorSession.mode}', not 'consult'.`);
          }
        }

        const runtime = await resolveRuntimeConfig({
          configPath,
          tierForProbe: args?.tier ?? priorSession?.tier,
          allowUtilityOnly: true,
          probeTimeoutMs,
          env,
        });
        const { resolved, autoEffortInfo, paired } = await resolveGptTarget(runtime, args, priorSession, {
          allowChore: true, probeTimeoutMs,
        });

        const fileList = Array.isArray(args?.file_paths) ? args.file_paths : [];
        const effort = resolved.effort;
        const apiMode = args?.api_mode
          ? (VALID_API_MODES.has(args.api_mode) ? args.api_mode : (() => { throw new Error(`Invalid api_mode '${args.api_mode}'.`); })())
          : resolved.apiMode;
        const maxTokens = args.max_output_tokens === undefined ? resolved.maxOutputTokens : args.max_output_tokens;
        if (maxTokens != null && !(Number.isInteger(maxTokens) && maxTokens > 0)) {
          throw new Error('Invalid max_output_tokens: expected null or a positive integer.');
        }

        let validatedCwd = '';
        if (args?.cwd || fileList.length) {
          validatedCwd = normalizeWorkspaceCwd(args?.cwd || priorSession?.cwd || '', {
            configPath,
            magpieConfigDir: resolvedMagpieDir,
            env,
          });
        }

        const limits = runtime.cfg?.limits || {};
        const { blocks, warnings } = readContextFiles([...fileList].sort(), validatedCwd, limits);

        const priorTurns = Array.isArray(priorSession?.turns) ? priorSession.turns : [];
        blocks.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        const newMessages = buildConsultMessages({
          goal,
          context: args?.context || '',
          fileBlocks: blocks,
          constraints: args?.constraints || '',
          expectedOutput: args?.expected_output || '',
        }, !priorTurns.length);
        const messages = [...priorTurns, ...newMessages];
        const configuredTimeout = configuredConsultTimeoutSec(limits);
        const timeoutSec = configuredTimeout === null || limits.consult_timeout_customized === true ? configuredTimeout
          : Math.max(configuredTimeout, effortTimeoutFloor(effort, { mode: 'consult' }));
        const caller = apiMode === 'chat' ? callChat : callResponses;
        const sessionId = priorSession?.session_id || generateSessionId('consult');
        const keyParts = blocks.length ? [validatedCwd, ...blocks.map((block) => block.path)] : sessionId;
        const cacheKey = priorSession?.prompt_cache_key || createHash('sha256').update(JSON.stringify(keyParts)).digest('hex');
        const candidates = [resolved.model, ...(resolved.fallbackModels || [])];
        const attemptedModels = [];
        const t0 = Date.now();
        let reply = null;
        let usedModel = resolved.model;
        let lastErr = null;
        for (let idx = 0; idx < candidates.length; idx += 1) {
          const cand = candidates[idx];
          attemptedModels.push(cand);
          try {
            reply = await caller({
              cacheKey,
              baseUrl: runtime.baseUrl,
              apiKey: runtime.apiKey,
              model: cand,
              messages,
              reasoningEffort: effort,
              instructions: resolved.tier === 'chore' ? 'Be concise, faithful to exact facts, and omit conversational filler.' : CONSULT_SYSTEM_PROMPT,
              maxOutputTokens: maxTokens,
              timeoutSec,
            });
            usedModel = cand;
            break;
          } catch (err) {
            lastErr = err;
            if (idx + 1 >= candidates.length || !shouldRetryFallback(err)) {
              const hint = buildEscalationSuggestion({
                mode: 'consult',
                tier: resolved.tier,
                effort,
                errorMessage: String(err?.message || err),
              });
              throw new Error(hint ? `${err.message} | ${hint}` : err.message);
            }
          }
        }
        if (!reply) throw lastErr || new Error('All consult candidates failed.');
        if (reply.warning) warnings.push(reply.warning);
        const elapsedSec = (Date.now() - t0) / 1000;

        const agent = callingAgent(callCtx) || priorSession?.agent || '';
        const turn = priorTurns.filter((message) => message.role === 'assistant').length + 1;
        const cwd = validatedCwd || priorSession?.cwd || '';
        const title = normalizeTitle(args.title, goal, cwd);
        const hostId = args.host_conversation_id || priorSession?.host_conversation_id || null;
        saveSession(resolvedSessionsDir, {
          ...(priorSession || {}),
          title: explicitTitle(args.title) || (priorSession ? normalizeTitle(priorSession.title, sessionGoal(priorSession), cwd) : title),
          host_conversation_id: hostId,
          host_cwd_bound: (hostCwdBound || (hostId === priorSession?.host_conversation_id
            && cwd === priorSession?.cwd && priorSession?.host_cwd_bound)) || undefined,
          paired_model: paired,
          session_id: sessionId,
          mode: 'consult',
          prompt_cache_key: cacheKey,
          tier: resolved.tier,
          model: reply.servedModel || usedModel,
          reasoning_effort: effort,
          cwd,
          agent,
          turns: [...messages, { role: 'assistant', content: reply.text }],
          turn_details: {
            ...priorSession?.turn_details,
            [turn]: {
              goal, title, host_conversation_id: hostId, timestamp: nowIso(), cwd, agent,
              tier: resolved.tier, served_model: reply.servedModel || usedModel,
              requested_model: resolved.model, sent_model: usedModel, reasoning_effort: effort,
              warnings, attempted_models: attemptedModels, elapsed_sec: elapsedSec, usage: reply.usage, response_id: reply.responseId,
            },
          },
        });

        const summary = formatSummaryHeader({
          mode: 'consult',
          tier: resolved.tier,
          model: reply.servedModel || usedModel,
          effort,
          sessionId,
          elapsedSec,
          usage: reply.usage,
          extra: {
            escalated: resolved.escalated ? 'yes' : '',
            auto_effort: autoEffortInfo ? `${autoEffortInfo.effort}(score=${autoEffortInfo.score})` : '',
          },
        });
        return {
          summary,
          text: `${summary}\n\n${reply.text}`,
          session_id: sessionId,
          tier: resolved.tier,
          model: usedModel,
          attempted_models: attemptedModels,
          served_model: reply.servedModel,
          reasoning_effort: effort,
          escalated: resolved.escalated,
          auto_effort: autoEffortInfo,
          elapsed_sec: Number(elapsedSec.toFixed(2)),
          usage: reply.usage,
          warnings,
          agent,
          config_source: runtime.configSource,
        };
      },
    },

    exec: {
      description:
        'Delegate an autonomous coding, refactoring, or verification task to the Magpie-managed Codex app-server inside cwd. Tiers: sonnet (~75%, Sol@medium), opus (~20%, Sol@high; escalate=true -> Astra@xhigh), fable (~5%, Astra@xhigh). Disabled by default until plugin option `exec: true` (or GEMPT_MAGPIE_TOOLS_EXEC=1) is enabled.',
      args: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Exact engineering task and scope for Codex to implement/verify.' },
          title: WORKLOAD.schema.properties.title,
          host_conversation_id: WORKLOAD.schema.properties.host_conversation_id,
          cwd: { type: 'string', description: 'Target workspace directory (cannot be /, ~, ~/.ssh, ~/.aws, ~/.gnupg, ~/.config/magpie, ~/.config/gempt).' },
          gemini_family: WORKLOAD.schema.properties.gemini_family,
          tier: { type: 'string', enum: TIER_ORDER, description: 'Target tier (sonnet, opus, fable). Omit for the current Gemini pairing or configured default tier.' },
          escalate: { type: 'boolean', description: 'For opus tier: escalate from Sol to Astra and bump reasoning effort.' },
          context: { type: 'string', description: 'Verified files, symbols, design choices, and current state.' },
          file_paths: { type: 'array', items: { type: 'string' }, description: 'Optional key workspace files to preload.' },
          constraints: { type: 'string', description: 'Hard constraints or files that must NOT change.' },
          verification: { type: 'string', description: 'Exact tests/commands Codex should run to verify completion.' },
          expected_report: { type: 'string', description: 'Structure for Codex final report.' },
          session_id: { type: 'string', description: 'Optional exec session_id to resume.' },
          cli: { type: 'string', enum: [...CLI_CHOICES], description: "Optional execution CLI backend ('auto' or specific CLI)." },
          sandbox: { type: 'string', enum: VALID_SANDBOXES },
          reasoning_effort: { type: 'string', enum: [...VALID_EFFORTS_SET] },
          background: { type: 'boolean', description: 'Return a run_id immediately. Use gempt-wait to await completion or gempt_ctl for a status snapshot.' },
          run_id: { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'Optional caller-generated ID; repeat delivery of the same job will not start another worker.' },
          timeout_sec: timeoutSchema,
        },
        required: ['goal', 'cwd'],
      },
      async execute(args = {}, callCtx = {}) {
        if (!isExecEnabled(options, env)) {
          throw new Error(
            'Writable gempt_run is disabled by default because Magpie plugin tools can be called by any client holding a gateway key. '
              + 'To enable it, set plugin option `"exec": true` (`magpie plugin options gempt \'{"exec":true}\'`) or `GEMPT_MAGPIE_TOOLS_EXEC=1`.',
          );
        }

        const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';
        if (!goal) throw new Error('goal is required and must be a non-empty string.');

        if (!execRunFile) {
          return startNativeRun({
            args, agent: callingAgent(callCtx), env,
            host: { configPath: resolveConfigPath(configPath), sessionsDir: resolvedSessionsDir,
              magpieConfigDir: resolvedMagpieDir, options: { exec: true }, probeTimeoutMs },
          });
        }

        const runtime = await resolveRuntimeConfig({
          configPath,
          tierForProbe: args?.tier,
          allowUtilityOnly: false,
          probeTimeoutMs,
          env,
        });

        if (worktreePath) normalizeWorkspaceCwd(sourceCwd, { configPath, magpieConfigDir: resolvedMagpieDir, env });
        const workdir = normalizeWorkspaceCwd(args?.cwd, {
          configPath,
          magpieConfigDir: resolvedMagpieDir,
          env: worktreePath ? {} : env,
        });

        const hostDefaultSandbox = VALID_SANDBOXES.includes(runtime.cfg?.codex?.default_sandbox)
          ? runtime.cfg.codex.default_sandbox
          : 'workspace-write';

        let priorSession = null;
        if (args?.session_id) {
          const busy = listActiveRoster({ limit: 5, sessionId: args.session_id, sessionsDir: resolvedSessionsDir, includeUnconfirmed: true })
            .find((item) => item.run_id !== args.run_id);
          if (busy) {
            const detail = busy.remote_turn_unconfirmed
              ? `Session '${args.session_id}' has an unconfirmed remote turn (${busy.run_id}); run gpt_ctl(action='interrupt', run_id='${busy.run_id}') to confirm/clear it, or omit session_id to start a new thread.`
              : `Session '${args.session_id}' already has an active run (${busy.run_id}); wait for it to finish, steer it, or omit session_id to start a new thread.`;
            throw Object.assign(new Error(detail), { status: 409 });
          }
          priorSession = loadSession(resolvedSessionsDir, args.session_id);
          if (!priorSession) throw new Error(`Unknown exec session '${args.session_id}'.`);
          if (priorSession.mode && priorSession.mode !== 'exec') {
            throw new Error(`Session '${args.session_id}' is mode='${priorSession.mode}', not 'exec'.`);
          }
          const priorCwd = priorSession.cwd ? foldCase(realOrResolve(priorSession.cwd)) : '';
          const priorSourceCwd = priorSession.source_cwd ? foldCase(realOrResolve(priorSession.source_cwd)) : '';
          const targetCwd = foldCase(workdir);
          const resumedFromPrunedWorktree = Boolean(worktreePath && sourceCwd && (
            priorCwd === foldCase(realOrResolve(sourceCwd)) || priorSourceCwd === foldCase(realOrResolve(sourceCwd))
          ));
          if (!priorCwd || (priorCwd !== targetCwd && !resumedFromPrunedWorktree)) {
            throw new Error(`Exec resume must stay in the original workspace '${priorSession.cwd || '-'}'.`);
          }
          if (!priorSession.sandbox || !VALID_SANDBOXES.includes(priorSession.sandbox)) {
            throw new Error(`Exec session '${args.session_id}' is missing a valid recorded sandbox.`);
          }
          if ((!priorSession.cli || priorSession.cli === 'codex') && !nativeSessionId(priorSession)) {
            throw new Error(`Exec session '${args.session_id}' is missing codex_thread_id.`);
          }
          if (priorSession.gateway && String(priorSession.gateway).replace(/\/+$/, '') !== runtime.baseUrl) {
            throw new Error(`Exec session '${args.session_id}' is bound to gateway '${priorSession.gateway}'.`);
          }
        }

        const sandbox = args.access === 'inspect' ? 'read-only' : args.sandbox;
        const requestedSandbox = sandbox || hostDefaultSandbox;
        const sandboxUpgraded = Boolean(allowSandboxUpgrade && priorSession?.sandbox === 'read-only'
          && ['workspace-write', 'danger-full-access'].includes(requestedSandbox));
        const ceiling = priorSession && !sandboxUpgraded && SANDBOX_RANK[priorSession.sandbox] < SANDBOX_RANK[hostDefaultSandbox]
          ? priorSession.sandbox : hostDefaultSandbox;
        let effectiveSandbox = ceiling;
        if (sandbox) {
          const reqSbx = String(sandbox).trim();
          if (!VALID_SANDBOXES.includes(reqSbx)) {
            throw new Error(`Invalid sandbox '${reqSbx}'. Expected one of: ${VALID_SANDBOXES.join(', ')}.`);
          }
          if (SANDBOX_RANK[reqSbx] > SANDBOX_RANK[ceiling]) {
            throw new Error(`Requested sandbox '${reqSbx}' cannot increase ceiling '${ceiling}'.`);
          }
          effectiveSandbox = reqSbx;
        }

        const { resolved, autoEffortInfo, paired } = await resolveGptTarget(runtime, args, priorSession, { probeTimeoutMs });

        const targetModel = resolved.execModel || resolved.model;
        if (!isPairingModelId(targetModel)) {
          throw new Error(`Unsupported exec model '${targetModel}' for tier '${resolved.tier}'.`);
        }

        const requestedCli = String(args.cli || priorSession?.cli || '').trim().toLowerCase();
        const cfgForDetect = codexCliPath
          ? {
              ...runtime.cfg,
              codex: { ...(runtime.cfg?.codex || {}), cli_path: codexCliPath },
              execution: {
                ...(runtime.cfg?.execution || {}),
                cli_paths: { ...(runtime.cfg?.execution?.cli_paths || {}), codex: codexCliPath },
              },
            }
          : runtime.cfg;
        let resolvedRunner = resolveRunnerId({
          requested: requestedCli,
          model: targetModel,
          access: args.access,
          sandbox: effectiveSandbox,
          cfg: cfgForDetect,
          env,
        });
        if (!resolvedRunner.ok && (!requestedCli || requestedCli === 'auto' || requestedCli === 'codex')) {
          try {
            const appState = readAppServerState(configPath, env);
            if (appState?.status === 'running' && appState?.ws_url) {
              resolvedRunner = {
                ok: true,
                cli: 'codex',
                runner: getRunner('codex'),
                path: '',
                reason: 'running_app_server',
              };
            }
          } catch { /* No running app-server; fall through to structured zero-CLI error. */ }
        }
        if (!resolvedRunner.ok) {
          throw new Error(resolvedRunner.error);
        }
        const resolvedCli = resolvedRunner.cli;
        const runner = resolvedRunner.runner;

        const effort = resolved.effort;

        const limits = runtime.cfg?.limits || {};
        const { blocks, warnings } = readContextFiles(args?.file_paths, workdir, limits);

        const priorTurns = Array.isArray(priorSession?.turns) ? priorSession.turns : [];
        const sameCli = priorSession && (priorSession.cli || 'codex') === resolvedCli;
        const resumeId = nativeSessionId(priorSession);
        const canResumeRunner = Boolean(sameCli && !sandboxUpgraded && runner.capabilities.resume
          && priorSession.runtime_capabilities?.resume !== false && resumeId);
        const previousRunId = resolvedCli === 'gemini' && canResumeRunner
          ? Object.values(priorSession.turn_details || {}).at(-1)?.run_id : undefined;
        const promptFields = { goal, context: args.context, fileBlocks: blocks, constraints: args.constraints,
          verification: args.verification, expectedReport: args.expected_report };
        let turnContent;
        function promptForTurn(resume) {
          // Persist each turn's own input. Replaying a prompt that already contains the
          // transcript would duplicate the entire history on every session fallback.
          turnContent = resume && swarmWake ? goal : buildExecPrompt({ ...promptFields, isResume: resume });
          if (resume || !priorTurns.length) return turnContent;
          const history = priorTurns.flatMap((entry) => {
            if (typeof entry?.content === 'string') return [`${entry.role || 'Prior turn'}: ${entry.content}`];
            return [entry?.goal, entry?.reply ?? entry?.text].filter((text) => typeof text === 'string');
          });
          const heading = sandboxUpgraded ? 'Carryover from the prior read-only Codex thread (for context):'
            : 'Carryover from the prior execution thread (for context):';
          return buildExecPrompt({ ...promptFields, context: [[heading, ...history].join('\n'), args.context]
            .filter(Boolean).join('\n\n') });
        }
        const prompt = promptForTurn(canResumeRunner);

        const timeoutSec = resolveExecTimeoutSec({ codex: runtime.cfg?.codex, timeoutSec: args.timeout_sec, effort });

        if (resolvedCli === 'codex') {
          const extraArgs = runtime.cfg?.codex?.extra_args;
          if (extraArgs?.length && codexAppServerExtraArgs(extraArgs).length !== extraArgs.length) {
            throw new Error('Unrestricted Codex extra_args conflict with gateway and sandbox enforcement.');
          }
        }
        const sessionId = priorSession?.session_id || newExecSession;
        const agent = callingAgent(callCtx) || priorSession?.agent || '';
        const title = normalizeTitle(args.title, goal, workdir);
        const hostId = args.host_conversation_id || priorSession?.host_conversation_id || null;
        const boardId = args.swarm_id || swarmId || env?.GEMPT_SWARM_ID || null;
        const boardAgent = args.swarm_agent || swarmAgent || env?.GEMPT_AGENT_NAME || null;
        const explicitWorker = Boolean(boardId && boardAgent);
        const priorHasDynamicBoardTools = Boolean(canResumeRunner && priorSession?.codex_dynamic_board_tools === true);
        const forkSourceHasDynamicBoardTools = Boolean(swarmFork?.source?.dynamic_board_tools === true);
        const session = {
          ...(priorSession || {}),
          ...(resolvedCli === 'codex' ? { codex_dynamic_board_tools:
            canResumeRunner ? priorHasDynamicBoardTools : explicitWorker } : {}),
          title: explicitTitle(args.title) || (priorSession ? normalizeTitle(priorSession.title, sessionGoal(priorSession), workdir) : title),
          host_conversation_id: hostId,
          paired_model: paired, session_id: sessionId, mode: 'exec', cli: resolvedCli, tier: resolved.tier, model: targetModel,
          reasoning_effort: effort, cwd: workdir, sandbox: effectiveSandbox, gateway: runtime.baseUrl, agent,
          ...(worktreePath ? { worktree_path: worktreePath, source_cwd: sourceCwd, worktree_pruned_at: null, pruned_worktree_path: null } : {}),
          ...(sandboxUpgraded ? { sandbox_upgraded: true } : {}),
        };
        if (projection) {
          const { updateWorker } = await import('../../core/swarm-bus.mjs');
          await updateWorker(projection.swarm_id, projection.swarm_agent, {
            cli: resolvedCli, model: targetModel, tier: resolved.tier, access: effectiveSandbox === 'read-only' ? 'inspect' : 'change',
          }, { sessionsDir: resolvedSessionsDir, expectedRun: args.run_id });
        }
        const source = swarmFork?.source;
        const recordIdentity = (patch) => upsertRunLineage({ run_id: args.run_id, session_id: sessionId,
          cli: resolvedCli, model: targetModel, ...patch }, { sessionsDir: resolvedSessionsDir });
        recordIdentity({});
        const parentId = source?.native_session_id || source?.id;
        const nativeFork = runner.capabilities.fork && !priorSession && source?.cli === resolvedCli
          && source.model === targetModel && source.runtime_capabilities?.fork !== false
          && typeof parentId === 'string' && parentId.trim()
          ? { id: parentId, prompt: swarmFork.prompt } : null;
        const requestedSettings = { requested_effort: args.reasoning_effort || effort || null, requested_sandbox: requestedSandbox };
        saveRun(execRunFile, { ...JSON.parse(readFileSync(execRunFile, 'utf8')), ...requestedSettings, cli: resolvedCli });
        let res;
        try {
          res = await runner.runTurn({
            nativeFork,
            useBoardMcp: Boolean(resolvedCli === 'codex' && explicitWorker && (nativeFork
              ? !forkSourceHasDynamicBoardTools : (canResumeRunner && !priorHasDynamicBoardTools))),
            onSessionMissing: () => promptForTurn(false),
            async onForkMode(mode) {
              recordIdentity({ fork_mode: mode });
              if (resolvedCli === 'codex') session.codex_dynamic_board_tools = mode === 'native'
                ? (explicitWorker && forkSourceHasDynamicBoardTools) : explicitWorker;
              if (!swarmId || !swarmAgent) return;
              const { updateWorker } = await import('../../core/swarm-bus.mjs');
              await updateWorker(swarmId, swarmAgent, { fork_mode: mode }, { sessionsDir: resolvedSessionsDir, expectedRun: args.run_id });
            },
            cliPath: resolvedRunner.path,
            configPath,
            env,
            runFile: execRunFile,
            runDir: dirname(execRunFile),
            previousRunDir: /^[a-f0-9]{32}$/.test(previousRunId) ? runDirectory(previousRunId, resolvedSessionsDir) : undefined,
            sessionId,
            prompt,
            cwd: workdir,
            model: targetModel,
            effort,
            sandbox: effectiveSandbox,
            threadId: canResumeRunner ? resumeId : undefined,
            runnerSessionId: canResumeRunner ? resumeId : undefined,
            sandboxUpgraded,
            gatewayUrl: runtime.baseUrl,
            apiKey: runtime.apiKey,
            approvalPolicy: effectiveSandbox === 'danger-full-access' ? runtime.cfg?.codex?.approval_policy || 'never' : 'never',
            timeoutSec,
            sessionsDir: resolvedSessionsDir,
            swarmId: boardId,
            swarmAgent: boardAgent,
            onIdentity(threadId, turnId, observedSandbox, runnerSid) {
              session.native_session_id = runnerSid || (resolvedCli === 'codex' ? threadId : null);
              recordIdentity({ native_session_id: session.native_session_id });
              session.cli = resolvedCli;
              session.codex_thread_id = threadId;
              session.runner_session_id = runnerSid || null;
              session.turn_id = turnId;
              session.sandbox = observedSandbox;
              saveSession(resolvedSessionsDir, session);
            },
          });
        } catch (err) {
          if (!priorSession && !session.codex_thread_id) {
            try { rmSync(sessionPath(resolvedSessionsDir, sessionId), { force: true }); } catch { /* Best effort. */ }
          }
          if (err instanceof TurnInterrupted || err?.remoteTurnUnconfirmed || err?.details?.code?.startsWith('CODEX_')) throw err;
          const msg = String(err?.message || err);
          const hint = buildEscalationSuggestion({
            mode: 'exec',
            tier: resolved.tier,
            effort,
            timedOut: msg.toLowerCase().includes('timed out'),
            errorMessage: msg,
          });
          throw new Error(hint && !msg.includes(hint) ? `${msg} | ${hint}` : msg);
        }

        const turn = priorTurns.filter((entry) => !entry.role || entry.role === 'user').length + 1;
        const timestamp = nowIso();
        const record = JSON.parse(readFileSync(execRunFile, 'utf8'));
        const runtimeMeta = {
          ...requestedSettings,
          transport: res.transport ?? record.transport ?? null,
          applied_effort: res.appliedEffort !== undefined ? res.appliedEffort : record.applied_effort ?? null,
          applied_read_only: res.appliedReadOnly !== undefined ? res.appliedReadOnly : record.applied_read_only ?? null,
          runtime_capabilities: { ...runner.capabilities, ...record.runtime_capabilities, ...res.runtimeCapabilities },
          native_session_id: res.nativeSessionId || res.runnerSessionId || nativeSessionId(record),
        };
        saveRun(execRunFile, { ...record, ...runtimeMeta });
        const boardToolMode = !explicitWorker ? 'none'
          : (res.boardToolMode || (resolvedCli === 'codex'
            ? (session.codex_dynamic_board_tools ? 'dynamic' : 'mcp')
            : (runner.capabilities.boardMcp ? 'mcp' : 'cli')));
        const boardCapable = boardToolMode !== 'none';
        const boardTelemetry = {
          board_tool_mode: boardToolMode,
          board_capable: boardCapable,
          ...(Number.isInteger(res.boardToolErrors) && res.boardToolErrors > 0 ? { board_tool_errors: res.boardToolErrors } : {}),
        };
        saveSession(resolvedSessionsDir, {
          ...session,
          ...boardTelemetry,
          ...runtimeMeta,
          cli: resolvedCli,
          sandbox: res.sandbox,
          codex_thread_id: res.threadId,
          ...(res.runnerSessionId ? { runner_session_id: res.runnerSessionId } : {}),
          turn_id: res.turnId,
          turns: [...priorTurns, { role: 'user', content: res.forkMode === 'native' ? nativeFork.prompt : turnContent }, { role: 'assistant', content: res.text }],
          turn_details: {
            ...priorSession?.turn_details,
            [turn]: {
              goal, title, host_conversation_id: hostId, timestamp, cwd: workdir, agent, cli: resolvedCli, tier: resolved.tier, model: targetModel,
              reasoning_effort: effort, codex_thread_id: res.threadId, run_id: args.run_id, ...boardTelemetry, ...runtimeMeta,
              elapsed_sec: res.elapsedSec, usage: res.usage, verification: args.verification, commands: res.commands,
            },
          },
        });

        const summary = formatSummaryHeader({
          mode: 'exec',
          tier: resolved.tier,
          model: targetModel,
          effort: runtimeMeta.applied_effort || (effort ? 'not_applied' : 'default'),
          sessionId,
          elapsedSec: res.elapsedSec,
          usage: res.usage,
          extra: {
            ...(resolvedCli !== 'codex' ? { cli: resolvedCli } : {}),
            requested_effort: requestedSettings.requested_effort,
            applied_effort: runtimeMeta.applied_effort ?? 'none',
            applied_read_only: runtimeMeta.applied_read_only ?? 'none',
            transport: runtimeMeta.transport,
            sandbox: res.sandbox,
            codex_thread: res.threadId,
            escalated: resolved.escalated ? 'yes' : '',
            auto_effort: autoEffortInfo ? `${autoEffortInfo.effort}(score=${autoEffortInfo.score})` : '',
          },
        });
        return {
          summary,
          ...runtimeMeta,
          ...boardTelemetry,
          ...(swarmFork ? { fork_mode: res.forkMode || 'summary_fallback' } : {}),
          text: `${summary}\n\n${res.text}`,
          session_id: sessionId,
          cli: resolvedCli,
          title,
          host_conversation_id: hostId,
          turns: turn,
          timestamp,
          codex_thread_id: res.threadId,
          ...(res.runnerSessionId ? { runner_session_id: res.runnerSessionId } : {}),
          turn_id: res.turnId,
          tier: resolved.tier,
          model: targetModel,
          reasoning_effort: effort,
          escalated: resolved.escalated,
          auto_effort: autoEffortInfo,
          sandbox: res.sandbox,
          ...(worktreePath ? { worktree_path: worktreePath, source_cwd: sourceCwd } : {}),
          ...(sandboxUpgraded ? { sandbox_upgraded: true } : {}),
          cwd: workdir,
          elapsed_sec: Number(res.elapsedSec.toFixed(2)),
          commands: res.commands,
          usage: res.usage,
          warnings,
          agent,
        };
      },
    },
  };
  return tools;
}
