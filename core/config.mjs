import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isAstraModel } from '../magpie_plugin/lib/routing.mjs';
import { WORKLOAD } from './assets.mjs';
import { RUNTIME_ROOT, resolvePluginRoot } from './bundle-paths.mjs';
import { CUA_SETTING_RULES, DEFAULT_CUA, getCuaConfig, normalizeCuaConfig, normalizeCuaUrl } from './cua.mjs';
import { withLockSync } from './state.mjs';

export { DEFAULT_CUA, getCuaConfig, normalizeCuaConfig };

export const GEMPT_VERSION = readJsonSafe(join(RUNTIME_ROOT, 'package.json'))?.version
  || readJsonSafe(join(resolvePluginRoot(), 'plugin.json'))?.version || '1.0.2';
export const TIER_ORDER = ['sonnet', 'opus', 'fable'];
export const TIER_ALIASES = { lite: 'sonnet', mid: 'opus', max: 'fable' };
export const VALID_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
export const VALID_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const EFFORT_RANK = Object.freeze(Object.fromEntries(VALID_EFFORTS.map((name, idx) => [name, idx])));
export const VALID_FAILOVER_MODES = ['subscription_only', 'api_fallback'];
export const VALID_APPROVAL_POLICIES = Object.freeze(['auto', 'gate_destructive', 'strict']);
export const DEFAULT_APPROVAL_POLICY = 'auto';
export const FEATURES = Object.freeze({ api_fallback: true });
export const DEFAULT_MAGPIE_URL = 'http://127.0.0.1:3425';
export const DEFAULT_MCP_EFFORT = 'medium';
export const DEFAULT_AUTO_EFFORT = true;
export const DEFAULT_WORK_SPLIT = 'balanced';
export const DEFAULT_CONCURRENCY = 'auto';
export const UI_LANGUAGES = ['auto', 'zh', 'en'];
export const UTILITY_EFFORTS = ['', 'low', 'medium', 'high'];
export const DEFAULT_CONSULT_TIMEOUT_SEC = null;
export const DEFAULT_STALL_WARNING_SEC = 300;
export const DEFAULT_STALL_CONSECUTIVE_FAILS = 5;
export const DEFAULT_AUTO_INTERRUPT_CONSECUTIVE_FAILS = 12;

export function configuredStallLimits(limits = {}) {
  const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
  const auto = limits?.auto_interrupt_consecutive_fails;
  return {
    stallWarningSec: positive(limits?.stall_warning_sec, DEFAULT_STALL_WARNING_SEC),
    stallFails: positive(limits?.stall_consecutive_fails, DEFAULT_STALL_CONSECUTIVE_FAILS),
    autoInterruptFails: auto === null || auto === 0 ? 0 : positive(auto, DEFAULT_AUTO_INTERRUPT_CONSECUTIVE_FAILS),
  };
}

export const DEFAULT_MAX_FRESH_TOKENS_PER_RUN = 1_500_000;
export const RUNNER_IDS = Object.freeze([
  'codex', 'opencode', 'claude', 'gemini', 'pi', 'step', 'acp', 'cursor', 'kimi', 'grok', 'kilo', 'copilot', 'qoder',
]);
export const CLI_CHOICES = Object.freeze(['auto', ...RUNNER_IDS]);

export function configuredConsultTimeoutSec(limits) {
  const value = limits?.consult_timeout_sec;
  if (value === 180 && limits.consult_timeout_customized !== true) return DEFAULT_CONSULT_TIMEOUT_SEC;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CONSULT_TIMEOUT_SEC;
}

export function configuredMaxFreshTokens(limits) {
  if (!limits || !Object.hasOwn(limits, 'max_fresh_tokens_per_run')) return DEFAULT_MAX_FRESH_TOKENS_PER_RUN;
  const value = limits.max_fresh_tokens_per_run;
  if (value === null || value === 0 || value === false) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : DEFAULT_MAX_FRESH_TOKENS_PER_RUN;
}

export function getExecutionConfig(cfg) {
  const exec = cfg?.execution && typeof cfg.execution === 'object' && !Array.isArray(cfg.execution) ? cfg.execution : {};
  const rawDefault = String(exec.default_cli || 'auto').trim().toLowerCase();
  const default_cli = CLI_CHOICES.includes(rawDefault) ? rawDefault : 'auto';
  const rawPaths = exec.cli_paths && typeof exec.cli_paths === 'object' && !Array.isArray(exec.cli_paths) ? exec.cli_paths : {};
  const cli_paths = {};
  for (const id of RUNNER_IDS) {
    const val = typeof rawPaths[id] === 'string' ? rawPaths[id].trim() : '';
    if (val) cli_paths[id] = val;
  }
  const legacyCodex = typeof cfg?.codex?.cli_path === 'string' ? cfg.codex.cli_path.trim() : '';
  if (!cli_paths.codex && legacyCodex) cli_paths.codex = legacyCodex;
  return { default_cli, cli_paths };
}

export function getExecSandboxConfig(cfg, { access, sandbox } = /** @type {Record<string, any>} */ ({})) {
  const codex = cfg?.codex;
  const defaultSandbox = VALID_SANDBOXES.includes(codex?.default_sandbox) ? codex.default_sandbox : 'workspace-write';
  const unrestrictedInspect = access === 'inspect' && codex?.unrestricted_inspect === true;
  return {
    defaultSandbox,
    sandbox: access === 'inspect' ? (unrestrictedInspect ? defaultSandbox : 'read-only') : sandbox,
    unrestrictedInspect,
    networkAccess: codex?.network_access === true,
  };
}

export function effectiveIsolation(access, sandbox, readOnly) {
  if (sandbox === 'read-only') {
    if (readOnly === 'os_sandbox') return { effective_isolation: 'os_sandbox_ro' };
    return { effective_isolation: readOnly && readOnly !== 'none' ? 'tool_policy_ro' : 'unrestricted_inspect',
      isolation_warning: `Inspect uses ${readOnly || 'unknown'} runner controls without an OS read-only sandbox.` };
  }
  if (access === 'inspect') return { effective_isolation: 'unrestricted_inspect',
    isolation_warning: `unrestricted_inspect enables ${sandbox}. This inspection can write files.` };
  return { effective_isolation: sandbox === 'danger-full-access' ? 'danger_full_access' : 'workspace_write' };
}

export const hasRuntimeConfig = (cfg) => Boolean(cfg && Object.keys(cfg).some((key) => !['ui', 'profiles', 'conversation_bindings', 'scope_meta'].includes(key)));
export const getUiLanguage = (cfg) => UI_LANGUAGES.includes(cfg?.ui?.language) ? cfg.ui.language : 'auto';


export const DEFAULT_TIERS = {
  sonnet: {
    label: 'Sonnet · 日常高频',
    usage_share: '~75%',
    when_to_use: '约 75% 日常开发、UI/前端、单测与常规修改',
    consult_model: 'codex/gpt-6.2-sol',
    exec_model: '',
    reasoning_effort: 'medium',
    api_mode: 'responses',
    max_output_tokens: null,
    fallback_models: [],
  },
  opus: {
    label: 'Opus · 复杂工程',
    usage_share: '~20%',
    when_to_use: '约 20% 跨文件重构、复杂排查与架构设计（Sol @ high + 疑难 @ xhigh 升 Astra）',
    consult_model: 'codex/gpt-6.2-sol',
    exec_model: '',
    escalate_model: 'codex/gpt-6.2-astra',
    escalate_effort_threshold: 'xhigh',
    reasoning_effort: 'high',
    api_mode: 'responses',
    max_output_tokens: null,
    fallback_models: [],
  },
  fable: {
    label: 'Fable · 顶配攻坚',
    usage_share: '~5%',
    when_to_use: '约 5% 极难 Bug、核心算法/数学推导、长程架构攻坚',
    consult_model: 'codex/gpt-6.2-astra',
    exec_model: '',
    reasoning_effort: 'xhigh',
    api_mode: 'responses',
    max_output_tokens: null,
    fallback_models: [],
  },
};

export const DEFAULT_UTILITY = {
  label: 'Chore · 免费打杂/压缩/分类',
  model: 'auto/deepseek-v4.1-flash',
  reasoning_effort: 'low',
  api_mode: 'chat',
  max_output_tokens: null,
  fallback_models: [],
  use_as_classifier: false,
};

export const DEFAULT_MEDIA = {
  imageGen: '', videoGen: '', musicGen: '', vision: '', imageResolution: '', imageTimeout: 0, outputDir: '',
};

export function normalizeMedia(value) {
  const media = { ...DEFAULT_MEDIA };
  for (const field of Object.keys(media)) {
    const entry = value?.[field];
    if (settingRules.media[field](entry)) media[field] = typeof entry === 'string' ? entry.trim() : entry;
  }
  return media;
}

export const ECONOMIST_MODES = ['active', 'shadow', 'off'];

export const DEFAULT_ECONOMIST = {
  enabled: true,
  mode: 'active',
  warm_ttl_sec: 300,
  compact_threshold_tokens: 60_000,
  hard_context_limit: 120_000,
  cache_read_discount: 0.10,
  classifier_timeout_ms: 3000,
};

export function normalizeEconomistConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_ECONOMIST.enabled,
    mode: ECONOMIST_MODES.includes(rawMode) ? rawMode : DEFAULT_ECONOMIST.mode,
    warm_ttl_sec: Number.isFinite(src.warm_ttl_sec) && src.warm_ttl_sec >= 0 ? Number(src.warm_ttl_sec) : DEFAULT_ECONOMIST.warm_ttl_sec,
    compact_threshold_tokens: Number.isSafeInteger(src.compact_threshold_tokens) && src.compact_threshold_tokens > 0
      ? src.compact_threshold_tokens : DEFAULT_ECONOMIST.compact_threshold_tokens,
    hard_context_limit: Number.isSafeInteger(src.hard_context_limit) && src.hard_context_limit > 0
      ? src.hard_context_limit : DEFAULT_ECONOMIST.hard_context_limit,
    cache_read_discount: Number.isFinite(src.cache_read_discount) && src.cache_read_discount >= 0 && src.cache_read_discount <= 1
      ? Number(src.cache_read_discount) : DEFAULT_ECONOMIST.cache_read_discount,
    classifier_timeout_ms: Number.isSafeInteger(src.classifier_timeout_ms) && src.classifier_timeout_ms > 0
      ? src.classifier_timeout_ms : DEFAULT_ECONOMIST.classifier_timeout_ms,
  };
}

export function getEconomistConfig(cfg) {
  return normalizeEconomistConfig(cfg?.economist);
}

export function getWorkflowBudgetConfig(cfg) {
  const raw = cfg?.workflow && typeof cfg.workflow === 'object' && !Array.isArray(cfg.workflow) ? cfg.workflow : {};
  const parsePositive = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? num : null;
  };
  const budget_usd = parsePositive(raw.budget_usd);
  const rawTokens = parsePositive(raw.budget_tokens);
  const budget_tokens = rawTokens === null ? null : Math.trunc(rawTokens);
  const rawSoft = Number(raw.soft_threshold_ratio);
  const soft_threshold_ratio = Number.isFinite(rawSoft) && rawSoft > 0 && rawSoft < 1 ? rawSoft : 0.8;
  return { budget_usd, budget_tokens, soft_threshold_ratio };
}

export function normalizeApprovalPolicy(value) {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return VALID_APPROVAL_POLICIES.includes(clean) ? clean : null;
}

export function getApprovalPolicy(cfg) {
  return normalizeApprovalPolicy(cfg?.routing_policy?.approval_policy)
    ?? normalizeApprovalPolicy(cfg?.execution?.approval_policy)
    ?? normalizeApprovalPolicy(cfg?.approval_policy)
    ?? DEFAULT_APPROVAL_POLICY;
}

export function editApprovalPolicy(loaded, value) {
  const normalized = normalizeApprovalPolicy(value);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      error: `Invalid approval_policy. Expected one of: ${VALID_APPROVAL_POLICIES.join(', ')}.`,
    };
  }
  return {
    next: {
      ...loaded.data,
      routing_policy: {
        ...(loaded.data.routing_policy && typeof loaded.data.routing_policy === 'object' ? loaded.data.routing_policy : {}),
        approval_policy: normalized,
      },
    },
    response: {
      ok: true,
      status: 200,
      approval_policy: normalized,
      config_path: loaded.path,
    },
  };
}

export function setApprovalPolicy(value, { configPath } = /** @type {Record<string, any>} */ ({})) {
  return withConfigTransaction(configPath, (loaded) => editApprovalPolicy(loaded, value));
}

export function normalizeConfig(rawCfg) {
  const base = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg) ? rawCfg : {};
  return {
    ...base,
    approval_policy: getApprovalPolicy(base),
    media: normalizeMedia(base.media),
    utility: {
      ...DEFAULT_UTILITY,
      ...(base.utility && typeof base.utility === 'object' && !Array.isArray(base.utility) ? base.utility : {}),
    },
    economist: normalizeEconomistConfig(base.economist),
    cua: normalizeCuaConfig(base.cua),
  };
}

export function loadConfig(configPath) {
  const resolved = resolveConfigPath(configPath);
  const raw = readJsonSafe(resolved);
  return normalizeConfig(raw);
}

export function expandUser(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

const CODEX_MODEL_RE = /^codex\/[A-Za-z0-9_.-]+(?:#[A-Za-z0-9_.-]+)?$/;

export function isCodexModelId(modelId) {
  return CODEX_MODEL_RE.test(String(modelId || '').trim());
}

export function getMcpEffort(policy) {
  const effort = String(policy?.mcp_effort || '').trim().toLowerCase();
  return VALID_EFFORTS.includes(effort) && effort !== 'ultra' ? effort : DEFAULT_MCP_EFFORT;
}

export function getAutoEffort(policy) {
  if (typeof policy?.auto_effort === 'boolean') return policy.auto_effort;
  if (typeof policy?.mcp_effort === 'string' && VALID_EFFORTS.includes(policy.mcp_effort.trim().toLowerCase())) return false;
  return DEFAULT_AUTO_EFFORT;
}

export function getPairing(policy, family) {
  if (typeof family !== 'string' || !Object.hasOwn(WORKLOAD.pairings, family)) return 'default';
  return policy?.pairings?.[family] ?? WORKLOAD.pairings[family];
}

export function resolveConfigPath(explicit) {
  const raw = typeof explicit === 'string' && explicit.trim()
    ? explicit.trim()
    : (process.env.GEMPT_CONFIG || '').trim();
  if (raw) return resolve(expandUser(raw));
  return resolve(join(homedir(), '.config', 'gempt', 'config.json'));
}

export function resolveSessionsDir(explicit) {
  const raw = typeof explicit === 'string' && explicit.trim()
    ? explicit.trim()
    : (process.env.GEMPT_SESSIONS_DIR || '').trim();
  if (raw) return resolve(expandUser(raw));
  return resolve(join(homedir(), '.config', 'gempt', 'sessions'));
}

export function resolveMagpieConfigDir(explicit) {
  const raw = typeof explicit === 'string' && explicit.trim()
    ? explicit.trim()
    : (process.env.MAGPIE_CONFIG_DIR || '').trim();
  if (raw) return resolve(expandUser(raw));
  return resolve(join(homedir(), '.config', 'magpie'));
}

export function normalizeDefaultTier(value) {
  const raw = String(value || '').trim().toLowerCase();
  const mapped = TIER_ALIASES[raw] || raw;
  return TIER_ORDER.includes(mapped) ? mapped : '';
}

export function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function buildTierView(tierId, tierCfg, defaultTier, fallbackPreset) {
  const fallback = fallbackPreset || DEFAULT_TIERS[tierId];
  const merged = { ...fallback, ...(tierCfg || {}) };
  const consultModel = String(merged.consult_model || fallback.consult_model);
  const execModel = String(merged.exec_model || '').trim();
  const effectiveExec = execModel || consultModel;
  return {
    id: tierId,
    label: String(merged.label || fallback.label),
    usage_share: String(merged.usage_share || fallback.usage_share || ''),
    when_to_use: String(merged.when_to_use || fallback.when_to_use),
    consult_model: consultModel,
    exec_model: effectiveExec,
    escalate_model: String(merged.escalate_model || '').trim(),
    escalate_effort_threshold: String(merged.escalate_effort_threshold || fallback.escalate_effort_threshold || 'high').trim(),
    reasoning_effort: String(merged.reasoning_effort || fallback.reasoning_effort),
    fallback_models: Array.isArray(merged.fallback_models) ? merged.fallback_models.filter(Boolean).map(String) : [],
    active: tierId === defaultTier,
  };
}

export function readPluginOptions(magpieConfigDir) {
  const plugins = readJsonSafe(join(magpieConfigDir, 'plugins.json'));
  const list = Array.isArray(plugins?.plugins) ? plugins.plugins : [];
  const entry = list.find((item) => String(item?.spec || '').toLowerCase().includes('gempt'));
  return entry?.options;
}

export function readPluginExecOption(magpieConfigDir) {
  return String(process.env.GEMPT_MAGPIE_TOOLS_EXEC || '') === '1' || readPluginOptions(magpieConfigDir)?.exec === true;
}

export function readPluginMcpToolsOption(magpieConfigDir) {
  return String(process.env.GEMPT_MAGPIE_DISABLE_TOOLS || '') !== '1' && readPluginOptions(magpieConfigDir)?.mcpTools !== false;
}

export function hasApiSnapshot(cfg) {
  const snap = cfg?.routing_policy?.api_fallback_snapshot;
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return false;
  return TIER_ORDER.some((t) => snap[t] && typeof snap[t] === 'object' && typeof snap[t].consult_model === 'string' && snap[t].consult_model.trim());
}

export function readExistingConfigObject(configPath) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  if (!existsSync(resolvedConfigPath)) {
    return {
      ok: false,
      status: 404,
      error: '尚未启用 GemPT 配置，请在 Antigravity 中运行 /gempt。',
    };
  }
  let current;
  try {
    current = JSON.parse(readFileSync(resolvedConfigPath, 'utf-8'));
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `Failed to read gempt config: ${err.message}`,
    };
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return {
      ok: false,
      status: 500,
      error: 'Invalid gempt config: root must be a JSON object.',
    };
  }
  return { ok: true, status: 200, path: resolvedConfigPath, data: current };
}

export const DEFAULT_CONVERSATION_BINDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function pruneStaleConversationBindings(cfg, {
  maxAgeMs = DEFAULT_CONVERSATION_BINDING_MAX_AGE_MS, nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const bindings = cfg?.conversation_bindings;
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    return { next: cfg, pruned: [], remaining: 0 };
  }
  const cutoff = nowMs - maxAgeMs;
  const kept = {};
  const pruned = [];
  for (const [id, entry] of Object.entries(bindings)) {
    const rawTs = entry?.updated_at ?? entry?.recorded_at ?? entry?.bound_at ?? entry?.created_at;
    const ts = typeof rawTs === 'number' ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : Date.parse(String(rawTs || ''));
    if (Number.isFinite(ts) && ts < cutoff) {
      pruned.push(id);
      continue;
    }
    kept[id] = entry;
  }
  const next = pruned.length ? { ...cfg, conversation_bindings: kept } : cfg;
  return { next, pruned, remaining: Object.keys(kept).length };
}

export function writeConfigAtomic(resolvedConfigPath, nextObj) {
  const parentDir = dirname(resolvedConfigPath);
  mkdirSync(parentDir, { recursive: true });
  const tmpFile = join(parentDir, `.config.json.tmp.${process.pid}.${randomUUID()}`);
  try {
    // Old config files stay usable until any writer next persists them.
    if (nextObj.routing_policy && typeof nextObj.routing_policy === 'object') {
      const policy = { ...nextObj.routing_policy };
      for (const key of ['native_swarm', 'swarm_shell_model', 'swarm_shell_models', 'swarm_split']) delete policy[key];
      nextObj = { ...nextObj, routing_policy: policy };
    }
    nextObj = pruneStaleConversationBindings(nextObj).next;
    writeFileSync(tmpFile, JSON.stringify(nextObj, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    renameSync(tmpFile, resolvedConfigPath);
    return { ok: true, status: 200, path: resolvedConfigPath };
  } catch (err) {
    try { unlinkSync(tmpFile); } catch { /* ignore cleanup failure */ }
    return {
      ok: false,
      status: 500,
      error: `Failed to write gempt config: ${err.message}`,
    };
  }
}

export function withConfigTransaction(configPath, mutator, { create = false } = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveConfigPath(configPath);
  const lockPath = `${resolved}.lock`;
  try {
    return withLockSync(lockPath, () => {
      let loaded = readExistingConfigObject(resolved);
      if (create && loaded.status === 404) loaded = { ok: true, status: 200, path: resolved, data: {} };
      if (!loaded.ok) return loaded;
      const result = mutator(loaded);
      if (!result || result.ok === false || !result.next) return result;
      const written = writeConfigAtomic(loaded.path, result.next);
      if (!written.ok) return written;
      return result.response || written;
    });
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: `Failed to acquire gempt config lock: ${err.message}`,
    };
  }
}

export function setDefaultTier(tier, { configPath } = /** @type {Record<string, any>} */ ({})) {
  const normalized = normalizeDefaultTier(tier);
  if (!normalized) {
    return {
      ok: false,
      status: 400,
      error: `Invalid default tier '${String(tier ?? '')}'. Expected one of: ${TIER_ORDER.join(', ')}.`,
    };
  }

  return withConfigTransaction(configPath, (loaded) => ({
    next: {
      ...loaded.data,
      routing_policy: {
        ...(loaded.data.routing_policy && typeof loaded.data.routing_policy === 'object' ? loaded.data.routing_policy : {}),
        default_tier: normalized,
      },
    },
    response: {
      ok: true,
      status: 200,
      default_tier: normalized,
      config_path: loaded.path,
    },
  }));
}

export function setPairing(family, model, { configPath } = /** @type {Record<string, any>} */ ({})) {
  return withConfigTransaction(configPath, (loaded) => editPairing(loaded, family, model));
}

export function editPairing(loaded, family, model) {
  if (typeof family !== 'string' || !Object.hasOwn(WORKLOAD.pairings, family) ||
      !isPairingModelId(model)) {
    return { ok: false, status: 400, error: '请选择有效的 Gemini 档位和 Magpie 模型。' };
  }
  const policy = loaded.data.routing_policy;
  return { next: { ...loaded.data, routing_policy: { ...policy, pairings: { ...policy?.pairings, [family]: model } } } };
}

const SWARM_MAINTENANCE_ACTIONS = new Set(['status', 'models', 'kill']);

export function normalizeWorkSplit(value) {
  if (typeof value !== 'string') return null;
  if (Object.hasOwn(WORKLOAD.profiles, value)) return value;
  if (WORKLOAD.profile_aliases && Object.hasOwn(WORKLOAD.profile_aliases, value)) {
    return WORKLOAD.profile_aliases[value];
  }
  return null;
}

export function getWorkSplit(cfg) {
  return normalizeWorkSplit(cfg?.routing_policy?.work_split) ?? DEFAULT_WORK_SPLIT;
}

export function isWorkSplitExecEnabled(mode) {
  const normalized = normalizeWorkSplit(mode) ?? DEFAULT_WORK_SPLIT;
  return !['gemini', 'assist'].includes(normalized);
}

export function workSplitBypass(configPath, host, mode) {
  const state = typeof host === 'string' && host && readJsonSafe(hookStatePath(configPath, host));
  const active = state?.active_work_split ?? state?.routing_key?.split(':')[0];
  if (!mode || active !== mode) return false;
  return Boolean(state?.turn_key && state.fresh_bypass_turn === state.turn_key);
}

export function checkWorkSplitDispatch(mode, toolName, toolArgs = /** @type {Record<string, any>} */ ({}), { worker = false, bypass = false } = /** @type {Record<string, any>} */ ({})) {
  const normalized = normalizeWorkSplit(mode) ?? DEFAULT_WORK_SPLIT;
  const isSwarmDispatch = toolName === 'gpt_swarm'
    && !SWARM_MAINTENANCE_ACTIONS.has(String(toolArgs?.action || 'status').trim());
  if (normalized === 'gemini') {
    if (toolName === 'gpt_ask' || toolName === 'gpt_run' || isSwarmDispatch
      || (toolName === 'gpt_ctl' && ['steer', 'reply'].includes(toolArgs.action))) {
      return {
        allowed: false,
        reason: `[GemPT OFF] GemPT is turned OFF in settings (${toolName} blocked). `
          + 'Handle this task directly in Gemini without dispatching to GPT. '
          + '(Use status, board history, or interrupt for existing tasks.)',
      };
    }
    return { allowed: true };
  }
  if (normalized === 'assist') {
    const inspect = toolArgs.access === 'inspect' && (toolArgs.workspace ?? 'inherit') === 'inherit'
      && (!toolArgs.sandbox || toolArgs.sandbox === 'read-only');
    if ((toolName === 'gpt_run' && !inspect) || isSwarmDispatch) {
      return {
        allowed: false,
        reason: `[GemPT Assist] Work split is set to "assist" (${toolName} blocked). `
          + 'Use gpt_ask or one read-only gpt_run per user turn with access="inspect" and workspace="inherit".',
      };
    }
    return { allowed: true };
  }
  if (isSwarmDispatch && normalized === 'copilot' && !worker) {
    return { allowed: false, reason: '[GemPT Copilot] Delegate bounded tasks with gpt_run. Direct Swarm orchestration starts at Balanced.' };
  }
  if (WORKLOAD.profiles[normalized].orchestrator === 'gpt_lead' && !worker && !bypass && toolName === 'gpt_swarm'
    && String(toolArgs?.action || '').trim() !== 'workflow') {
    return { allowed: false, reason: '[GemPT Autopilot] Dispatch one GPT lead with gpt_run. The lead manages the Swarm.' };
  }
  if (normalized === 'autopilot' && !bypass && toolName === 'gpt_ask'
    && (toolArgs.file_paths?.length || toolArgs.max_output_tokens > 256 || toolArgs.goal?.length > 2048 || toolArgs.session_id)) {
    return { allowed: false, reason: '[GemPT Autopilot] Use a brief gpt_ask without attachments (at most 256 output tokens), or dispatch the lead.' };
  }
  return { allowed: true };
}

export function editWorkSplit(loaded, profile) {
  const normalized = normalizeWorkSplit(profile);
  if (!normalized) {
    return { ok: false, status: 400, error: '请选择有效的工作分工档位。' };
  }
  return { next: { ...loaded.data, routing_policy: { ...loaded.data.routing_policy, work_split: normalized } } };
}

const isConcurrency = (value) => typeof value === 'string' && Object.hasOwn(WORKLOAD.concurrency_profiles, value);

export function getConcurrency(cfg) {
  const value = cfg?.routing_policy?.concurrency;
  return isConcurrency(value) ? value : DEFAULT_CONCURRENCY;
}

export function getConcurrencyPolicy(cfg) {
  const id = getConcurrency(cfg);
  return { id, ...WORKLOAD.concurrency_profiles[id] };
}

export function editConcurrency({ data }, value) {
  if (!isConcurrency(value)) {
    return { ok: false, status: 400, error: `Invalid concurrency. Expected one of: ${Object.keys(WORKLOAD.concurrency_profiles).join(', ')}.` };
  }
  return { next: { ...data, routing_policy: { ...data.routing_policy, concurrency: value } } };
}

export function setConcurrency(value, { configPath } = /** @type {Record<string, any>} */ ({})) {
  return withConfigTransaction(configPath, (loaded) => editConcurrency(loaded, value));
}

// Every path here is a policy leaf. Never merge arbitrary nested configuration
// from a preset into the runtime (in particular gateway, CLI paths or sandbox).
const policyFields = [
  ['routing_policy.work_split', DEFAULT_WORK_SPLIT, value => normalizeWorkSplit(value) !== null],
  ['routing_policy.concurrency', DEFAULT_CONCURRENCY, isConcurrency],
  ['routing_policy.default_tier', 'sonnet', value => TIER_ORDER.includes(value)],
  ['routing_policy.auto_effort', DEFAULT_AUTO_EFFORT, value => typeof value === 'boolean'],
  ['routing_policy.mcp_effort', DEFAULT_MCP_EFFORT, value => VALID_EFFORTS.includes(value) && value !== 'ultra'],
  ...Object.entries(WORKLOAD.pairings).map(([family, fallback]) =>
    [`routing_policy.pairings.${family}`, fallback, value => isPairingModelId(value)]),
  ...TIER_ORDER.map(tier => [`tiers.${tier}.reasoning_effort`, DEFAULT_TIERS[tier].reasoning_effort,
    value => VALID_EFFORTS.includes(value) && value !== 'ultra']),
  ['execution.default_cli', 'auto', value => CLI_CHOICES.includes(value)],
];

const own = (object, key) => object != null && Object.hasOwn(object, key) ? object[key] : undefined;
const policyValue = (obj, path) => path.split('.').reduce(own, obj);
function setPolicyValue(obj, path, value) {
  const keys = path.split('.');
  const copy = { ...obj };
  let dest = copy;
  for (const key of keys.slice(0, -1)) dest = dest[key] = { ...dest[key] };
  dest[keys.at(-1)] = value;
  return copy;
}

export function hookStatePath(configPath, conversationId) {
  // Keep existing safe filenames. Distinguish long IDs, punctuation and case on all filesystems.
  const safe = /^[a-z0-9._-]{1,80}$/.test(conversationId) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(conversationId);
  const key = safe ? conversationId : '~' + createHash('sha256').update(conversationId).digest('hex');
  return join(dirname(configPath), 'hook-state', key + '.json');
}

export function sessionPolicyHost(args, session, fallback = null) {
  const explicit = args.host_conversation_id?.trim();
  if (explicit) return explicit;
  if (session && Object.hasOwn(session, 'policy_conversation_id')) return session.policy_conversation_id || null;
  return session?.host_conversation_id || fallback;
}

export function resolveEffectiveConfig(rawCfg, hostConversationId) {
  const binding = hostConversationId && own(rawCfg?.conversation_bindings, hostConversationId);
  const profile = binding?.profile && own(rawCfg?.profiles, binding.profile);
  let cfg = { ...rawCfg };
  const sources = {};
  let hasOverrides = false;
  for (const [path, , valid] of policyFields) {
    sources[path] = 'global';
    for (const [source, layer] of [['profile', profile], ['conversation', binding?.overrides]]) {
      if (path === 'routing_policy.work_split' && source === 'profile' && binding?.follow_global_work_split) continue;
      const value = policyValue(layer, path);
      if (!valid(value)) continue;
      cfg = setPolicyValue(cfg, path, value);
      sources[path] = source;
      if (source === 'conversation') hasOverrides = true;
    }
  }
  return { ...cfg, scope_meta: { profile: profile ? binding.profile : null, has_overrides: hasOverrides, sources } };
}

// Structured settings use the same whitelist as stored presets. Reject the
// entire patch when a section mixes global-only fields with permitted ones.
export function editPolicySection({ data }, section, patch) {
  let next = data;
  function apply(path, value) {
    const field = policyFields.find(([name]) => name === path);
    if (field) {
      if (!field[2](value)) return false;
      if (path.startsWith('tiers.')) {
        const checked = editEffortSettings({ data: next }, { tier: path.split('.')[1], tierEffort: value });
        if (!checked.next) return false;
      }
      next = setPolicyValue(next, path, value);
      return true;
    }
    if (!policyFields.some(([name]) => name.startsWith(path + '.')) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.entries(value).every(([key, entry]) => !key.includes('.') && apply(path + '.' + key, entry));
  }
  return apply(section, patch) ? { next } : { ok: false, status: 400, error: 'Invalid conversation setting in ' + section + '.' };
}

// Detached workers keep dispatch-time policy while resolving credentials and gateway settings locally.
export function withDispatchPolicy(config, policy) {
  if (!policy) return config;
  let result = config;
  for (const [path, , valid] of policyFields) {
    const value = policyValue(policy, path);
    if (valid(value)) result = setPolicyValue(result, path, value);
  }
  return result;
}

export function policySnapshot(cfg) {
  let policy = {};
  const normalized = {
    'routing_policy.work_split': getWorkSplit(cfg),
    'routing_policy.default_tier': normalizeDefaultTier(cfg?.routing_policy?.default_tier) || 'sonnet',
    'routing_policy.auto_effort': getAutoEffort(cfg?.routing_policy),
    'routing_policy.mcp_effort': getMcpEffort(cfg?.routing_policy),
    'execution.default_cli': getExecutionConfig(cfg).default_cli,
  };
  for (const [path, fallback, valid] of policyFields) {
    const value = normalized[path] ?? policyValue(cfg, path);
    policy = setPolicyValue(policy, path, valid(value) ? value : fallback);
  }
  return policy;
}

// Store only the leaves changed by the validated edit. A fresh global change
// must continue to flow to all other leaves of this conversation.
export function editConversationPolicy(data, hostId, edit) {
  if (!hostId) return { ok: false, status: 400, error: 'Conversation is not bound.' };
  const effective = resolveEffectiveConfig(data, hostId);
  const result = edit(effective);
  if (!result.next) return result;
  let bindings = { ...data.conversation_bindings };
  const prior = own(bindings, hostId);
  const preset = prior?.profile ? { profile: prior.profile,
    ...(prior.follow_global_work_split ? { follow_global_work_split: true } : {}) } : {};
  const inherited = policySnapshot(resolveEffectiveConfig({
    ...data, conversation_bindings: { [hostId]: preset },
  }, hostId));
  const edited = policySnapshot(result.next);
  let overrides = {};
  for (const [path] of policyFields) {
    const value = policyValue(edited, path);
    if (value !== policyValue(inherited, path)) overrides = setPolicyValue(overrides, path, value);
  }
  if (Object.keys(overrides).length || prior?.profile) {
    bindings = { ...bindings, [hostId]: { ...preset, overrides, updated_at: new Date().toISOString() } };
  } else delete bindings[hostId];
  return { next: { ...data, conversation_bindings: bindings }, response: result.response };
}

export function changeProfile(body, { configPath, conversationId, scope } = /** @type {Record<string, any>} */ ({})) {
  const target = scope ?? (conversationId ? 'conversation' : 'global');
  const host = target === 'conversation' ? conversationId : null;
  if (!body || !['conversation', 'global'].includes(target) || (target === 'conversation' && !host)) return { ok: false, status: 400, error: 'Invalid profile operation.' };
  return withConfigTransaction(configPath, ({ data }) => {
    const profiles = { ...data.profiles };
    let bindings = { ...data.conversation_bindings };
    const { action, id } = body;
    const label = typeof body.label === 'string' && body.label.trim();
    const profile = typeof id === 'string' && own(profiles, id);
    const invalid = error => ({ ok: false, status: 400, error });
    if (['save', 'rename'].includes(action) && (!label || label.length > 100)) return invalid('Invalid profile name.');
    if (['rename', 'delete', 'apply'].includes(action) && !profile) return invalid('Unknown profile.');
    let next = data;
    switch (action) {
      case 'save': {
        const newId = randomUUID();
        profiles[newId] = { label, ...policySnapshot(resolveEffectiveConfig(data, host)) };
        return { next: { ...data, profiles }, response: { ok: true, status: 200, id: newId } };
      }
      case 'rename':
        profiles[id] = { ...profile, label };
        break;
      case 'delete':
        delete profiles[id];
        for (const [key, binding] of Object.entries(bindings)) {
          if (binding?.profile !== id) continue;
          const { profile: removed, ...rest } = binding;
          if (Object.keys(rest.overrides || {}).length) bindings[key] = rest;
          else delete bindings[key];
        }
        break;
      case 'apply':
        if (host) {
          bindings = { ...bindings, [host]: { profile: id, updated_at: new Date().toISOString() } };
        } else {
          for (const [path, , valid] of policyFields) {
            const value = policyValue(profile, path);
            if (valid(value)) next = setPolicyValue(next, path, value);
          }
        }
        break;
      case 'reset':
        if (!host) return invalid('Conversation is not bound.');
        if (body.field != null) {
          if (body.field !== 'work_split') return invalid('Invalid profile operation.');
          const prior = own(bindings, host);
          const overrides = { ...prior?.overrides };
          const routing = { ...overrides.routing_policy };
          delete routing.work_split;
          if (Object.keys(routing).length) overrides.routing_policy = routing;
          else delete overrides.routing_policy;
          if (prior?.profile || Object.keys(overrides).length) {
            bindings[host] = { ...prior, overrides, ...(prior.profile ? { follow_global_work_split: true } : {}),
              updated_at: new Date().toISOString() };
            break;
          }
        }
        delete bindings[host];
        break;
      default: return invalid('Invalid profile operation.');
    }
    return { next: { ...next, profiles, conversation_bindings: bindings } };
  }, { create: true });
}

export function setDefaultSandbox(sandbox, { configPath } = /** @type {Record<string, any>} */ ({})) {
  return withConfigTransaction(configPath, (loaded) => editDefaultSandbox(loaded, sandbox));
}

export function editDefaultSandbox(loaded, sandbox) {
  const normalized = typeof sandbox === 'string' ? sandbox.trim() : '';
  if (!VALID_SANDBOXES.includes(normalized)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid default sandbox. Expected one of: ${VALID_SANDBOXES.join(', ')}.`,
    };
  }

  return {
    next: {
      ...loaded.data,
      codex: {
        ...(loaded.data.codex && typeof loaded.data.codex === 'object' ? loaded.data.codex : {}),
        default_sandbox: normalized,
      },
    },
    response: {
      ok: true,
      status: 200,
      default_sandbox: normalized,
      config_path: loaded.path,
    },
  };
}

export function setEffortSettings(settings = /** @type {Record<string, any>} */ ({}), { configPath } = /** @type {Record<string, any>} */ ({})) {
  return withConfigTransaction(configPath, (loaded) => editEffortSettings(loaded, settings));
}

export function editEffortSettings(loaded, { mcpEffort, tierEffort, tier, autoEffort } = /** @type {Record<string, any>} */ ({})) {
  const existingPolicy = loaded.data.routing_policy && typeof loaded.data.routing_policy === 'object'
    ? loaded.data.routing_policy
    : {};
  const invalid = validateEffortSettings({ mcpEffort, tierEffort, tier, autoEffort });
  if (invalid) return invalid;
  if (mcpEffort !== undefined || (tierEffort === undefined && tier === undefined)) {
    const policy = { ...existingPolicy };
    if (mcpEffort !== undefined) {
      const effort = mcpEffort.trim().toLowerCase();
      policy.mcp_effort = effort;
    }
    policy.auto_effort = autoEffort ?? (mcpEffort === undefined && getAutoEffort(policy));
    return {
      next: { ...loaded.data, routing_policy: policy },
      response: { ok: true, status: 200, auto_effort: policy.auto_effort, mcp_effort: getMcpEffort(policy), config_path: loaded.path },
    };
  }

  const existingTiers = loaded.data.tiers && typeof loaded.data.tiers === 'object'
    ? loaded.data.tiers
    : {};

  const targetTier = tier === undefined ? normalizeDefaultTier(existingPolicy.default_tier || 'sonnet')
    : typeof tier === 'string' && normalizeDefaultTier(tier);
  if (!targetTier) {
    return {
      ok: false,
      status: 400,
      error: `Invalid target tier '${String(tier ?? '')}'. Expected one of: ${TIER_ORDER.join(', ')}.`,
    };
  }

  let nextAutoEffort = getAutoEffort(existingPolicy);
  if (autoEffort !== undefined) nextAutoEffort = autoEffort;

  const nextTiers = { ...existingTiers };
  const targetTierCfg = { ...DEFAULT_TIERS[targetTier], ...(existingTiers[targetTier] || {}) };

  const cleanEffort = tierEffort?.trim().toLowerCase();
  if (cleanEffort) {
    const usesAstra = targetTier === 'fable'
      || isAstraModel(targetTierCfg.consult_model)
      || isAstraModel(targetTierCfg.exec_model);
    if (usesAstra && EFFORT_RANK[cleanEffort] < EFFORT_RANK.medium) {
      return {
        ok: false,
        status: 400,
        error: 'Astra 模型禁止降到 low 档思考，请保持 high / xhigh 或切换到 Sol 档。',
      };
    }
    targetTierCfg.reasoning_effort = cleanEffort;
    nextTiers[targetTier] = targetTierCfg;
    if (autoEffort === undefined) {
      nextAutoEffort = false;
    }
  }

  const next = {
    ...loaded.data,
    routing_policy: {
      ...existingPolicy,
      auto_effort: nextAutoEffort,
    },
    tiers: nextTiers,
  };

  return {
    next,
    response: {
      ok: true,
      status: 200,
      auto_effort: nextAutoEffort,
      tier: targetTier,
      reasoning_effort: String(nextTiers[targetTier]?.reasoning_effort || targetTierCfg.reasoning_effort || 'medium'),
      config_path: loaded.path,
    },
  };
}

export function validateEffortSettings({ mcpEffort, tierEffort, tier, autoEffort }) {
  let error;
  if (autoEffort !== undefined && typeof autoEffort !== 'boolean') {
    error = 'auto_effort must be a boolean.';
  } else if (mcpEffort !== undefined) {
    const effort = typeof mcpEffort === 'string' ? mcpEffort.trim().toLowerCase() : '';
    if (tierEffort !== undefined || tier !== undefined) error = 'Set either mcp_effort or tier_effort.';
    else if (!VALID_EFFORTS.includes(effort) || effort === 'ultra') error = 'Invalid mcp_effort.';
  } else if (tier !== undefined && (typeof tier !== 'string' || !normalizeDefaultTier(tier))) {
    error = 'Invalid target tier.';
  } else if (tierEffort != null) {
    const effort = typeof tierEffort === 'string' ? tierEffort.trim().toLowerCase() : null;
    if (effort === 'ultra') error = '默认档位禁止设为 ultra，仅在极端个案单次手动传参。';
    else if (effort !== '' && !VALID_EFFORTS.includes(effort)) error = 'Invalid reasoning_effort.';
  }
  if (error) return { ok: false, status: 400, error };
}

const cleanText = (value) => typeof value === 'string' && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const mediaModel = (value) => cleanText(value) && /^\S{0,256}$/u.test(value.trim());
const cleanArray = (value) => Array.isArray(value) && value.every((item) => cleanText(item) && item.trim());
export const isPairingModelId = (value) => cleanText(value) && value.length > 0 && value.trim() === value;

export function normalizeGatewayUrl(value) {
  if (!cleanText(value) || !/^https?:\/\/[^/\\\s]/i.test(value.trim()) || /[?#\\]/.test(value)) return;
  try {
    const url = new URL(value.trim());
    if (!url.username && !url.password) return url.href.replace(/\/+$/, '');
  } catch { /* Invalid URL. */ }
}

export const GATEWAY_SETTINGS = {
  base_url: { type: 'string' },
  api_key: { type: 'string' },
  api_key_env: { type: 'string', pattern: '^(?:[A-Za-z_][A-Za-z0-9_]*)?$' },
  clear_api_key: { type: 'boolean' },
};

const settingRules = {
  media: {
    imageGen: mediaModel, videoGen: mediaModel, musicGen: mediaModel, vision: mediaModel,
    imageResolution: (value) => ['', '1K', '2K', '4K'].includes(value),
    imageTimeout: (value) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483,
    outputDir: cleanText,
  },
  magpie: {
    base_url: (value) => normalizeGatewayUrl(value) !== undefined,
    api_key: (value) => cleanText(value) && /^[\x20-\x7e]*$/.test(value),
    api_key_env: (value) => cleanText(value) && /^(?:[A-Za-z_][A-Za-z0-9_]*)?$/.test(value),
    clear_api_key: (value) => typeof value === 'boolean',
  },
  routing_policy: {
    concurrency: isConcurrency,
    approval_policy: (value) => normalizeApprovalPolicy(value) !== null,
    excluded_models: cleanArray,
  },
  utility: {
    model: (value) => cleanText(value) && /^\S{1,256}$/u.test(value.trim()),
    reasoning_effort: (value) => UTILITY_EFFORTS.includes(value),
    use_as_classifier: (value) => typeof value === 'boolean',
  },
  economist: {
    enabled: (value) => typeof value === 'boolean',
    mode: (value) => typeof value === 'string' && ECONOMIST_MODES.includes(value.trim().toLowerCase()),
    warm_ttl_sec: (value) => Number.isFinite(value) && value >= 0,
    compact_threshold_tokens: (value) => Number.isSafeInteger(value) && value > 0,
    hard_context_limit: (value) => Number.isSafeInteger(value) && value > 0,
    cache_read_discount: (value) => Number.isFinite(value) && value >= 0 && value <= 1,
    classifier_timeout_ms: (value) => Number.isSafeInteger(value) && value > 0,
  },
  codex: { cli_path: cleanText, extra_args: cleanArray },
  execution: {
    default_cli: (value) => typeof value === 'string' && CLI_CHOICES.includes(value.trim().toLowerCase()),
    cli_paths: (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value))
      && Object.entries(value).every(([k, v]) => RUNNER_IDS.includes(k) && cleanText(v)),
  },
  limits: { consult_timeout_sec: (value) => value === null || (Number.isFinite(value) && value >= 0) },
  workflow: {
    budget_usd: (value) => value === null || (Number.isFinite(value) && value > 0),
    budget_tokens: (value) => value === null || (Number.isSafeInteger(value) && value > 0),
    soft_threshold_ratio: (value) => value === null || (Number.isFinite(value) && value > 0 && value < 1),
  },
  ui: { language: (value) => UI_LANGUAGES.includes(value) },
  cua: CUA_SETTING_RULES,
};

export function editAdvancedSettings({ data }, section, fields, fallbackUrl = DEFAULT_MAGPIE_URL) {
  const invalid = (name) => ({ ok: false, status: 400, error: 'Invalid ' + name + '.' });
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return invalid(section);
  const rules = settingRules[section];
  const patch = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!Object.hasOwn(rules, key) || !rules[key](value)) return invalid(section + '.' + key);
    patch[key] = Array.isArray(value) ? value.map((item) => item.trim())
      : typeof value === 'string' ? value.trim() : value;
  }
  if (section === 'limits' && Object.hasOwn(patch, 'consult_timeout_sec')) {
    patch.consult_timeout_sec ||= null;
    patch.consult_timeout_customized = true;
  }
  if (section === 'magpie') {
    if (patch.base_url !== undefined) {
      patch.base_url = normalizeGatewayUrl(patch.base_url);
      if (patch.base_url !== normalizeGatewayUrl(data.magpie?.base_url || fallbackUrl) && patch.api_key === undefined) {
        patch.api_key = '';
      }
    }
    if (patch.clear_api_key) patch.api_key = '';
    delete patch.clear_api_key;
  }
  if (section === 'execution') {
    const existingExec = getExecutionConfig(data);
    const nextExec = { ...existingExec };
    if (patch.default_cli !== undefined) nextExec.default_cli = patch.default_cli.toLowerCase();
    if (patch.cli_paths !== undefined) {
      const mergedPaths = { ...existingExec.cli_paths };
      for (const [k, v] of Object.entries(patch.cli_paths)) {
        const clean = String(v || '').trim();
        if (clean) mergedPaths[k] = clean;
        else delete mergedPaths[k];
      }
      nextExec.cli_paths = mergedPaths;
    }
    const next = { ...data, execution: nextExec };
    if (patch.cli_paths && Object.hasOwn(patch.cli_paths, 'codex')) {
      next.codex = { ...(data.codex && typeof data.codex === 'object' ? data.codex : {}), cli_path: String(patch.cli_paths.codex || '').trim() };
    }
    return { next };
  }
  if (section === 'codex' && Object.hasOwn(patch, 'cli_path')) {
    const existingExec = getExecutionConfig(data);
    const nextPaths = { ...existingExec.cli_paths };
    if (patch.cli_path) nextPaths.codex = patch.cli_path;
    else delete nextPaths.codex;
    return {
      next: {
        ...data,
        codex: { ...data.codex, ...patch },
        execution: { ...existingExec, cli_paths: nextPaths },
      },
    };
  }
  if (section === 'economist') {
    if (typeof patch.mode === 'string') patch.mode = patch.mode.toLowerCase();
    return { next: { ...data, economist: { ...normalizeEconomistConfig(data.economist), ...patch } } };
  }
  if (section === 'cua') {
    const existingCua = normalizeCuaConfig(data.cua);
    const nextCua = { ...existingCua };
    if (patch.transport !== undefined) nextCua.transport = patch.transport.toLowerCase();
    if (patch.url !== undefined) {
      const prevUrl = existingCua.url ? (normalizeCuaUrl(existingCua.url) || existingCua.url) : '';
      const nextUrl = patch.url ? normalizeCuaUrl(patch.url) : '';
      nextCua.url = nextUrl;
      if (nextUrl !== prevUrl && patch.headers === undefined) {
        nextCua.headers = {};
      }
    }
    for (const key of ['enabled', 'command', 'args', 'env', 'headers', 'startup_timeout_sec', 'tool_timeout_sec']) {
      if (Object.hasOwn(patch, key)) nextCua[key] = patch[key];
    }
    if (patch.clear_headers) nextCua.headers = {};
    return { next: { ...data, cua: normalizeCuaConfig(nextCua) } };
  }
  return { next: { ...data, [section]: { ...data[section], ...patch } } };
}

// The managed app-server owns the transport, provider, approval, and sandbox
// flags. Only standalone flags without an argument can be passed through here.
export function codexAppServerExtraArgs(args = []) {
  return Array.isArray(args) ? args.filter((arg) => ['--strict-config', '--analytics-default-enabled'].includes(arg)) : [];
}
