import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_MAGPIE_URL, getExecutionConfig, getWorkSplit, readJsonSafe, resolveConfigPath, resolveMagpieConfigDir } from './config.mjs';
import { matchesMagpieConfigDir } from './magpie.mjs';
import { atomicJson } from './state.mjs';

export const DEFAULT_CODEX_GUARD = Object.freeze({
  enabled: true,
  auto_switch_work_split: true,
  native_app_server_passthrough: true,
  consult_via_app_server: true,
  block_codex_consult: true,
  require_codex_cli_for_pool: true,
  disable_native_fork_in_pool: true,
  passive_sentinel: true,
  max_concurrency_per_account: 2,
  soft_cap_5h: 78,
  soft_cap_7d: 85,
  resume_cap_5h: 70,
  resume_cap_7d: 78,
  cap_buffer_pct: 2,
  block_when_all_capped: true,
  health_cooldown_hours: 24,
});

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function parseEnvBool(rawValue) {
  const clean = String(rawValue ?? '').trim().toLowerCase();
  if (clean === '0' || clean === 'false' || clean === 'off') return false;
  if (clean === '1' || clean === 'true' || clean === 'on') return true;
  return null;
}

export function getCodexGuardConfig(cfg, env = process.env) {
  const envToggle = parseEnvBool(env?.GEMPT_CODEX_GUARD);
  const raw = cfg?.routing_policy?.codex_guard && typeof cfg.routing_policy.codex_guard === 'object'
    ? cfg.routing_policy.codex_guard
    : {};
  const enabled = envToggle === false ? false : raw.enabled !== false;
  const passthroughEnv = parseEnvBool(env?.GEMPT_CODEX_NATIVE_PASSTHROUGH);
  const nativeAppServerPassthrough = passthroughEnv !== null
    ? passthroughEnv
    : raw.native_app_server_passthrough !== false;
  const consultViaAppServerEnv = parseEnvBool(env?.GEMPT_CODEX_CONSULT_VIA_APP_SERVER);
  const consultViaAppServer = consultViaAppServerEnv !== null
    ? consultViaAppServerEnv
    : raw.consult_via_app_server !== false;
  const blockCodexConsultEnv = parseEnvBool(env?.GEMPT_CODEX_BLOCK_CONSULT);
  const blockCodexConsult = blockCodexConsultEnv !== null
    ? blockCodexConsultEnv
    : raw.block_codex_consult !== false;
  const requireCodexCliEnv = parseEnvBool(env?.GEMPT_CODEX_REQUIRE_CLI);
  const requireCodexCliForPool = requireCodexCliEnv !== null
    ? requireCodexCliEnv
    : raw.require_codex_cli_for_pool !== false;
  const disableForkEnv = parseEnvBool(env?.GEMPT_CODEX_DISABLE_NATIVE_FORK);
  const disableNativeForkInPool = disableForkEnv !== null
    ? disableForkEnv
    : raw.disable_native_fork_in_pool !== false;
  const passiveSentinelEnv = parseEnvBool(env?.GEMPT_CODEX_PASSIVE_SENTINEL);
  const passiveSentinel = passiveSentinelEnv !== null
    ? passiveSentinelEnv
    : raw.passive_sentinel !== false;
  const softCap5h = clampInt(raw.soft_cap_5h, 10, 99, DEFAULT_CODEX_GUARD.soft_cap_5h);
  const softCap7d = clampInt(raw.soft_cap_7d, 10, 99, DEFAULT_CODEX_GUARD.soft_cap_7d);
  const resumeCap5h = Math.min(softCap5h, clampInt(raw.resume_cap_5h, 0, 99, Math.max(0, softCap5h - 8)));
  const resumeCap7d = Math.min(softCap7d, clampInt(raw.resume_cap_7d, 0, 99, Math.max(0, softCap7d - 7)));
  return {
    enabled,
    autoSwitchWorkSplit: raw.auto_switch_work_split !== false,
    nativeAppServerPassthrough,
    consultViaAppServer,
    blockCodexConsult,
    requireCodexCliForPool,
    disableNativeForkInPool,
    passiveSentinel,
    maxConcurrencyPerAccount: clampInt(raw.max_concurrency_per_account, 1, 6, DEFAULT_CODEX_GUARD.max_concurrency_per_account),
    softCap5h,
    softCap7d,
    resumeCap5h,
    resumeCap7d,
    capBufferPct: clampInt(raw.cap_buffer_pct, 0, 20, DEFAULT_CODEX_GUARD.cap_buffer_pct),
    blockWhenAllCapped: raw.block_when_all_capped !== false,
    healthCooldownHours: clampInt(raw.health_cooldown_hours, 1, 168, DEFAULT_CODEX_GUARD.health_cooldown_hours),
  };
}

export function readMagpieCodexGroups(magpieConfigDir, env = process.env) {
  const dir = resolveMagpieConfigDir(magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  const result = new Map();
  if (!dir) return result;
  const providersDoc = readJsonSafe(join(dir, 'providers.json'));
  const groups = Array.isArray(providersDoc?.groups) ? providersDoc.groups : [];
  if (!groups.length) return result;
  const byId = new Map();
  for (const g of groups) {
    const id = typeof g?.id === 'string' ? g.id.trim() : '';
    if (!id) continue;
    const members = Array.isArray(g.members) ? g.members.map((m) => String(m || '').trim()).filter(Boolean) : [];
    byId.set(`group/${id}`, {
      id,
      fullId: `group/${id}`,
      members,
      routing: String(g.routing || ''),
      affinity: String(g.affinity || ''),
    });
  }
  const hasCodex = (fullId, seen = new Set()) => {
    if (seen.has(fullId)) return false;
    seen.add(fullId);
    const entry = byId.get(fullId);
    if (!entry) return false;
    for (const member of entry.members) {
      const lower = member.toLowerCase();
      if (lower.startsWith('codex/')) return true;
      if (lower.startsWith('group/') && hasCodex(member, seen)) return true;
    }
    return false;
  };
  for (const [fullId, entry] of byId) {
    if (hasCodex(fullId)) {
      result.set(fullId.toLowerCase(), { ...entry, codexBacked: true });
    }
  }
  return result;
}

export function isCodexModel(model, { magpieConfigDir, env } = /** @type {Record<string, any>} */ ({})) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim().toLowerCase();
  if (trimmed.startsWith('codex/')) return true;
  if (trimmed.startsWith('group/')) {
    const groups = readMagpieCodexGroups(magpieConfigDir, env);
    return groups.has(trimmed);
  }
  return false;
}

export function isCodexBackedModel(model, { magpieConfigDir, cfg, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim().toLowerCase();
  if (trimmed.startsWith('codex/')) return true;
  if (!trimmed.startsWith('group/')) return false;
  const resolvedBaseUrl = cfg?.magpie?.base_url || DEFAULT_MAGPIE_URL;
  const dir = resolveMagpieConfigDir(magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  if (!dir || !matchesMagpieConfigDir(resolvedBaseUrl, dir)) return false;
  return readMagpieCodexGroups(dir, env).has(trimmed);
}

export function isCodexTargetConfig(cfg, { model, cli, magpieConfigDir, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const cleanCli = typeof cli === 'string' ? cli.trim().toLowerCase() : '';
  if (cleanCli && cleanCli !== 'auto' && cleanCli !== 'codex') return false;
  const check = (value) => isCodexBackedModel(value, { magpieConfigDir, cfg, env });
  if (typeof model === 'string' && model.trim()) return check(model);
  const execCli = getExecutionConfig(cfg).default_cli;
  if (execCli !== 'auto' && execCli !== 'codex') return false;
  const pairings = cfg?.routing_policy?.pairings || {};
  if (Object.values(pairings).some((value) => check(value))) return true;
  const defaultTier = cfg?.routing_policy?.default_tier || 'sonnet';
  const tierModel = cfg?.tiers?.[defaultTier]?.exec_model || cfg?.tiers?.[defaultTier]?.consult_model;
  return check(tierModel);
}

function parseQuotaWindows(entry, nowMs = Date.now()) {
  const windows = Array.isArray(entry?.quota?.windows) ? entry.quota.windows : [];
  let used5h = null;
  let used7d = null;
  let resets5h = null;
  let resets7d = null;
  for (const w of windows) {
    const name = String(w?.name || '').toLowerCase();
    const rawUsed = Number(w?.used);
    if (!Number.isFinite(rawUsed)) continue;
    const resetIso = typeof w?.resetsAt === 'string' ? w.resetsAt : null;
    const resetMs = resetIso ? Date.parse(resetIso) : NaN;
    // If Magpie hasn't re-polled quotas.json yet after a window's reset time passed, treat it as reset.
    const effectiveUsed = (Number.isFinite(resetMs) && nowMs >= resetMs + 60_000) ? 0 : rawUsed;
    if (name.includes('5 hour') || name === '5h' || name.includes('primary')) {
      used5h = effectiveUsed;
      resets5h = resetIso;
    } else if (name.includes('7 day') || name === '7d' || name.includes('week') || name.includes('secondary')) {
      used7d = effectiveUsed;
      resets7d = resetIso;
    }
  }
  return {
    used5h,
    used7d,
    resets5h,
    resets7d,
    quotaAt: typeof entry?.at === 'string' ? entry.at : null,
  };
}

function parseAffinityMap(affinityDoc) {
  const threadAccounts = new Map();
  if (!affinityDoc || typeof affinityDoc !== 'object' || Array.isArray(affinityDoc)) return threadAccounts;
  for (const [key, value] of Object.entries(affinityDoc)) {
    if (!value || typeof value !== 'object') continue;
    const sep = key.indexOf('|');
    if (sep <= 0) continue;
    const threadId = key.slice(sep + 1).trim();
    const rawWho = String(value.who || value.rest || '').trim();
    if (!threadId || !rawWho.startsWith('codex@')) continue;
    const email = rawWho.slice('codex@'.length).trim();
    if (!email) continue;
    const atMs = Date.parse(String(value.at || '')) || 0;
    const prev = threadAccounts.get(threadId);
    if (!prev || atMs >= prev.atMs) {
      threadAccounts.set(threadId, {
        email,
        model: String(value.model || ''),
        turn: Number(value.turn) || 0,
        at: value.at || null,
        atMs,
      });
    }
  }
  return threadAccounts;
}

export function readMagpieCodexPoolState({
  magpieConfigDir,
  baseUrl,
  env = process.env,
  cfg = {},
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  const resolvedBaseUrl = baseUrl || cfg?.magpie?.base_url || DEFAULT_MAGPIE_URL;
  const dir = resolveMagpieConfigDir(magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  if (!dir || !matchesMagpieConfigDir(resolvedBaseUrl, dir)) {
    return {
      available: false,
      reason: 'remote_or_unmatched_gateway',
      magpieConfigDir: dir || null,
      guardCfg,
      totalAccounts: 0,
      accounts: [],
      activeAccounts: [],
      healthyAccounts: [],
      threadAccounts: new Map(),
    };
  }
  const loginsPath = join(dir, 'logins.json');
  if (!existsSync(loginsPath)) {
    return {
      available: false,
      reason: 'no_logins_file',
      magpieConfigDir: dir,
      guardCfg,
      totalAccounts: 0,
      accounts: [],
      activeAccounts: [],
      healthyAccounts: [],
      threadAccounts: new Map(),
    };
  }
  let loginsDoc = null;
  try {
    loginsDoc = JSON.parse(readFileSync(loginsPath, 'utf8'));
  } catch {
    loginsDoc = null;
  }
  const codexLogins = Array.isArray(loginsDoc)
    ? loginsDoc.filter((entry) => entry && typeof entry === 'object' && entry.agent === 'codex' && typeof entry.user === 'string' && entry.user.trim())
    : [];
  if (!codexLogins.length) {
    return {
      available: false,
      reason: 'no_codex_accounts',
      magpieConfigDir: dir,
      guardCfg,
      totalAccounts: 0,
      accounts: [],
      activeAccounts: [],
      healthyAccounts: [],
      threadAccounts: new Map(),
    };
  }

  const providersDoc = readJsonSafe(join(dir, 'providers.json'));
  const codexProvider = Array.isArray(providersDoc?.providers)
    ? providersDoc.providers.find((p) => p?.id === 'codex') || null
    : null;
  const accountCaps = codexProvider?.accountCaps && typeof codexProvider.accountCaps === 'object' ? codexProvider.accountCaps : {};
  const accountConcurrency = codexProvider?.accountConcurrency && typeof codexProvider.accountConcurrency === 'object' ? codexProvider.accountConcurrency : {};
  const quotasDoc = readJsonSafe(join(dir, 'quotas.json')) || {};
  const affinityDoc = readJsonSafe(join(dir, 'affinity.json')) || {};
  const threadAccounts = parseAffinityMap(affinityDoc);

  const hasExplicitOnFlag = codexLogins.some((entry) => typeof entry.on === 'boolean');
  const accounts = codexLogins.map((entry) => {
    const email = entry.user.trim();
    const offUntilMs = entry.offUntil ? Date.parse(String(entry.offUntil)) : NaN;
    const benched = Number.isFinite(offUntilMs) && offUntilMs > nowMs;
    const enabled = hasExplicitOnFlag ? entry.on === true : entry.on !== false;
    const active = Boolean(enabled && !benched && !entry.lapsed && !entry.refused);
    const quota = parseQuotaWindows(quotasDoc[`codex/${email}`], nowMs);
    const rawMagpieCap = Number(accountCaps[email]);
    const magpieCap = Number.isFinite(rawMagpieCap) && rawMagpieCap > 0 ? rawMagpieCap : null;
    const effectiveCap5h = magpieCap != null
      ? Math.min(guardCfg.softCap5h, Math.max(1, magpieCap - guardCfg.capBufferPct))
      : guardCfg.softCap5h;
    const effectiveCap7d = magpieCap != null
      ? Math.min(guardCfg.softCap7d, Math.max(1, magpieCap - guardCfg.capBufferPct))
      : guardCfg.softCap7d;
    const effectiveResume5h = Math.min(guardCfg.resumeCap5h, Math.max(0, effectiveCap5h - 5));
    const effectiveResume7d = Math.min(guardCfg.resumeCap7d, Math.max(0, effectiveCap7d - 5));
    const atSoftCap5h = quota.used5h != null && quota.used5h >= effectiveCap5h;
    const atSoftCap7d = quota.used7d != null && quota.used7d >= effectiveCap7d;
    const atSoftCap = atSoftCap5h || atSoftCap7d;
    const belowResumeThreshold = (quota.used5h == null || quota.used5h <= effectiveResume5h)
      && (quota.used7d == null || quota.used7d <= effectiveResume7d);
    const rawConc = Number(accountConcurrency[email]);
    const magpieConcurrency = Number.isFinite(rawConc) && rawConc > 0 ? Math.trunc(rawConc) : null;
    return {
      id: typeof entry.id === 'string' ? entry.id : '',
      email,
      plan: typeof entry.plan === 'string' ? entry.plan : '',
      active,
      benched,
      offUntil: entry.offUntil || null,
      used5h: quota.used5h,
      used7d: quota.used7d,
      resets5h: quota.resets5h,
      resets7d: quota.resets7d,
      quotaAt: quota.quotaAt,
      magpieCap,
      effectiveCap5h,
      effectiveCap7d,
      effectiveResume5h,
      effectiveResume7d,
      atSoftCap5h,
      atSoftCap7d,
      atSoftCap,
      healthy: active && !atSoftCap,
      readyToResume: active && belowResumeThreshold,
      magpieConcurrency,
    };
  });

  const activeAccounts = accounts.filter((a) => a.active);
  const healthyAccounts = accounts.filter((a) => a.healthy);
  return {
    available: true,
    reason: 'ok',
    magpieConfigDir: dir,
    guardCfg,
    totalAccounts: accounts.length,
    accounts,
    activeAccounts,
    healthyAccounts,
    threadAccounts,
  };
}

export function computeCodexWorkerCeiling({
  cfg = {},
  baseMaxWorkers = 3,
  magpieConfigDir,
  env = process.env,
  model,
  cli,
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  if (!guardCfg.enabled || !isCodexTargetConfig(cfg, { model, cli, magpieConfigDir, env })) {
    return { applied: false, maxActiveWorkers: baseMaxWorkers };
  }
  const pool = readMagpieCodexPoolState({ magpieConfigDir, env, cfg, nowMs });
  if (!pool.available) {
    return { applied: false, maxActiveWorkers: baseMaxWorkers };
  }
  const activeConcValues = pool.activeAccounts.map((a) => a.magpieConcurrency).filter((n) => Number.isFinite(n) && n > 0);
  const perAccount = activeConcValues.length
    ? Math.min(guardCfg.maxConcurrencyPerAccount, ...activeConcValues)
    : guardCfg.maxConcurrencyPerAccount;
  const healthyCount = pool.healthyAccounts.length;
  const poolCeiling = Math.max(1, healthyCount * perAccount);
  const effectiveMax = Number.isFinite(baseMaxWorkers)
    ? Math.min(baseMaxWorkers, poolCeiling)
    : poolCeiling;
  return {
    applied: true,
    maxActiveWorkers: effectiveMax,
    poolCeiling,
    perAccount,
    activeCount: pool.activeAccounts.length,
    healthyCount,
    allCapped: healthyCount === 0,
  };
}

export function evaluateCodexSessionResume({
  threadId,
  prior = null,
  cfg = {},
  magpieConfigDir,
  env = process.env,
  model,
  cli,
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  if (!guardCfg.enabled) {
    return { allowResume: true, applied: false, reason: 'disabled' };
  }
  const effectiveCli = String(cli || prior?.cli || 'codex').trim().toLowerCase();
  const effectiveModel = model || prior?.model;
  if (effectiveCli !== 'codex' || (effectiveModel && !isCodexBackedModel(effectiveModel, { magpieConfigDir, cfg, env }))) {
    return { allowResume: true, applied: false, reason: 'non_codex' };
  }
  const pool = readMagpieCodexPoolState({ magpieConfigDir, env, cfg, nowMs });
  if (!pool.available) {
    return { allowResume: true, applied: false, reason: pool.reason };
  }
  const bound = threadId ? pool.threadAccounts.get(String(threadId).trim()) || null : null;
  if (!bound) {
    return {
      allowResume: true,
      applied: true,
      reason: 'unbound_thread',
      account: null,
      healthyCount: pool.healthyAccounts.length,
      allCapped: pool.healthyAccounts.length === 0,
    };
  }
  const account = pool.accounts.find((a) => a.email === bound.email) || null;
  if (!account || !account.active) {
    return {
      allowResume: false,
      applied: true,
      reason: account?.benched ? 'codex_account_benched' : 'codex_account_off',
      account: bound.email,
      used5h: account?.used5h ?? null,
      used7d: account?.used7d ?? null,
      healthyCount: pool.healthyAccounts.length,
      allCapped: pool.healthyAccounts.length === 0,
    };
  }
  if (account.atSoftCap) {
    return {
      allowResume: false,
      applied: true,
      reason: 'codex_account_soft_cap',
      account: bound.email,
      used5h: account.used5h,
      used7d: account.used7d,
      cap5h: account.effectiveCap5h,
      cap7d: account.effectiveCap7d,
      healthyCount: pool.healthyAccounts.length,
      allCapped: pool.healthyAccounts.length === 0,
    };
  }
  return {
    allowResume: true,
    applied: true,
    reason: 'account_healthy',
    account: bound.email,
    used5h: account.used5h,
    used7d: account.used7d,
    healthyCount: pool.healthyAccounts.length,
    allCapped: false,
  };
}

export function buildCodexSoftCapHandoffGoal(originalGoal, prior, guardResult) {
  const goalText = String(originalGoal || '').trim();
  const lines = [
    `[Codex Guard Handoff] Started a fresh Codex thread instead of resuming session '${prior?.session_id || 'unknown'}' to avoid cross-account session failover.`,
    `Reason: ${guardResult?.reason || 'codex_account_soft_cap'} (bound account: ${guardResult?.account || 'unknown'}, 5h=${guardResult?.used5h ?? '?'}%, 7d=${guardResult?.used7d ?? '?'}%).`,
  ];
  const turns = prior?.turn_details && typeof prior.turn_details === 'object'
    ? Object.values(prior.turn_details)
    : [];
  const latestTurn = turns.at(-1) || null;
  const lastSummary = String(prior?.last_message || latestTurn?.text || latestTurn?.summary || '').trim();
  if (lastSummary) {
    lines.push(`Previous thread tail:\n${lastSummary.slice(-1500)}`);
  }
  const files = Array.isArray(prior?.touched_files) ? prior.touched_files.slice(-15) : [];
  if (files.length) {
    lines.push(`Previously touched files: ${files.join(', ')}`);
  }
  lines.push(`Current request:\n${goalText}`);
  return lines.join('\n\n');
}

export function shouldDisableCodexNativeFork({
  cfg = {},
  magpieConfigDir,
  env = process.env,
  model,
  cli,
  nowMs = Date.now(),
} = /** @type {Record<string, any>} */ ({})) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  if (!guardCfg.enabled || !guardCfg.disableNativeForkInPool) return false;
  if (!isCodexTargetConfig(cfg, { model, cli, magpieConfigDir, env })) return false;
  const pool = readMagpieCodexPoolState({ magpieConfigDir, env, cfg, nowMs });
  return Boolean(pool.available && pool.totalAccounts > 1);
}

export function assertCodexPoolAvailable({
  args, prior, target, cfg, magpieConfigDir, env, runErrorFn,
}) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  const effectiveModel = args?.model || target?.model || prior?.model;
  const effectiveCli = args?.cli || target?.cli || prior?.cli;
  if (guardCfg.enabled && guardCfg.blockWhenAllCapped && isCodexTargetConfig(cfg, { model: effectiveModel, cli: effectiveCli, magpieConfigDir, env })) {
    const pool = readMagpieCodexPoolState({ magpieConfigDir, env, cfg });
    if (pool.available && pool.healthyAccounts.length === 0) {
      const offCount = pool.totalAccounts - pool.activeAccounts.length;
      throw runErrorFn(
        `[GemPT Codex Guard] All ${pool.totalAccounts} Codex account(s) are unavailable (${offCount} benched/off, ${pool.activeAccounts.length} at or above soft cap 5h>=${guardCfg.softCap5h}% / 7d>=${guardCfg.softCap7d}%). Wait for reset or run 'gempt codex-health --passive'.`,
        429,
      );
    }
  }
}

export function applyCodexDispatchGuard({
  args, candidate, forkOnly, resume, sessionId, prior, target, cfg, magpieConfigDir, env, nativeSessionIdFn,
  runErrorFn, nextSessionIdFn, checkPoolCap = true,
}) {
  const targetCli = args.cli || target?.cli || prior?.cli || getExecutionConfig(cfg).default_cli;
  const targetModel = args.model || target?.model || prior?.model;
  const disableNativeFork = shouldDisableCodexNativeFork({ cfg, magpieConfigDir, env, model: targetModel, cli: targetCli });
  if (candidate && forkOnly && disableNativeFork) {
    return { rejectCandidate: true, disableNativeFork };
  }
  if (candidate && prior) {
    const g = evaluateCodexSessionResume({ threadId: nativeSessionIdFn(prior), prior, cfg, magpieConfigDir, env, model: targetModel, cli: targetCli });
    if (!g.allowResume) return { rejectCandidate: true, disableNativeFork };
  }
  let codexGuardHandoff = null;
  let nextResume = resume;
  let nextSessionId = sessionId;
  let effectiveGoal = args.goal;
  if (resume && !forkOnly && !candidate && prior) {
    const g = evaluateCodexSessionResume({ threadId: nativeSessionIdFn(prior), prior, cfg, magpieConfigDir, env, model: targetModel, cli: targetCli });
    if (!g.allowResume) {
      codexGuardHandoff = { ...g, prior_session_id: prior.session_id || sessionId, prior_thread_id: nativeSessionIdFn(prior) || null };
      nextResume = false;
      nextSessionId = nextSessionIdFn();
      effectiveGoal = buildCodexSoftCapHandoffGoal(args.goal, prior, g);
    }
  }
  if (checkPoolCap) {
    assertCodexPoolAvailable({ args, prior, target, cfg, magpieConfigDir, env, runErrorFn });
  }
  const handoffDecision = codexGuardHandoff
    ? { action: 'fresh', reason: `${codexGuardHandoff.reason}_handoff`, prior_session_id: codexGuardHandoff.prior_session_id, bound_account: codexGuardHandoff.account, used_5h: codexGuardHandoff.used5h, used_7d: codexGuardHandoff.used7d }
    : null;
  return { rejectCandidate: false, disableNativeFork, codexGuardHandoff, handoffDecision, resume: nextResume, sessionId: nextSessionId, effectiveGoal };
}

export function resolveQuotaSwitchStatePath(configPath, env = process.env) {
  return join(dirname(resolveConfigPath(configPath || env?.GEMPT_CONFIG)), 'codex-quota-switch.json');
}

function earliestNextResetIso(accounts, nowMs) {
  let best = Infinity;
  let bestIso = null;
  for (const a of accounts) {
    const candidates = a.active
      ? [a.atSoftCap5h ? a.resets5h : null, a.atSoftCap7d ? a.resets7d : null, a.resets5h]
      : [a.offUntil];
    for (const iso of candidates) {
      if (!iso) continue;
      const ms = Date.parse(String(iso));
      if (Number.isFinite(ms) && ms > nowMs && ms < best) {
        best = ms;
        bestIso = iso;
      }
    }
  }
  return bestIso;
}

export function resolveQuotaWorkSplit(cfg, {
  configPath,
  magpieConfigDir,
  env = process.env,
  model,
  cli,
  nowMs = Date.now(),
  persist = true,
} = /** @type {Record<string, any>} */ ({})) {
  const configured = getWorkSplit(cfg);
  const statePath = resolveQuotaSwitchStatePath(configPath, env);
  const guardCfg = getCodexGuardConfig(cfg, env);
  const base = {
    configured,
    effective: configured,
    autoSuspended: false,
    autoResumed: false,
    reason: 'configured',
    healthyCount: null,
    activeCount: null,
    totalCount: null,
    nextResetAt: null,
    statePath,
  };

  // Manual OFF ('gemini') always stays OFF; never override explicit user choice.
  if (configured === 'gemini') {
    if (persist) {
      const prev = readJsonSafe(statePath);
      if (prev?.auto_suspended) {
        try { atomicJson(statePath, { version: 1, auto_suspended: false, cleared_reason: 'manual_gemini', updated_at: new Date(nowMs).toISOString() }); } catch { /* ignore */ }
      }
    }
    return { ...base, reason: 'manual_off' };
  }

  if (!guardCfg.enabled || !guardCfg.autoSwitchWorkSplit || !isCodexTargetConfig(cfg, { model, cli, magpieConfigDir, env })) {
    return base;
  }

  const pool = readMagpieCodexPoolState({ magpieConfigDir, env, cfg, nowMs });
  if (!pool.available) return base;

  const prev = readJsonSafe(statePath) || {};
  const wasSuspended = prev.auto_suspended === true;
  const healthyCount = pool.healthyAccounts.length;
  const readyToResumeCount = pool.accounts.filter((a) => a.readyToResume).length;
  const activeCount = pool.activeAccounts.length;
  const totalCount = pool.totalAccounts;

  let nextSuspended = wasSuspended;
  let reason = 'quota_healthy';
  let autoResumed = false;

  if (healthyCount === 0) {
    nextSuspended = true;
    reason = activeCount === 0 ? 'all_codex_accounts_off_or_benched' : 'all_codex_accounts_at_soft_cap';
  } else if (wasSuspended) {
    if (readyToResumeCount > 0) {
      nextSuspended = false;
      autoResumed = true;
      reason = 'codex_quota_recovered';
    } else {
      nextSuspended = true;
      reason = 'waiting_resume_hysteresis';
    }
  }

  const nextResetAt = nextSuspended ? earliestNextResetIso(pool.accounts, nowMs) : null;
  if (persist && (nextSuspended !== wasSuspended || (nextSuspended && prev.configured_work_split !== configured))) {
    try {
      atomicJson(statePath, {
        version: 1,
        auto_suspended: nextSuspended,
        configured_work_split: configured,
        reason,
        healthy_accounts: healthyCount,
        active_accounts: activeCount,
        next_reset_at: nextResetAt,
        ...(nextSuspended ? { suspended_at: prev.suspended_at || new Date(nowMs).toISOString() } : { resumed_at: new Date(nowMs).toISOString() }),
        updated_at: new Date(nowMs).toISOString(),
      });
    } catch { /* non-fatal state cache */ }
  }

  return {
    ...base,
    effective: nextSuspended ? 'gemini' : configured,
    autoSuspended: nextSuspended,
    autoResumed,
    reason,
    healthyCount,
    activeCount,
    totalCount,
    nextResetAt,
    resumeCap5h: guardCfg.resumeCap5h,
    softCap5h: guardCfg.softCap5h,
  };
}

export function formatQuotaFallbackBanner(quotaSwitch) {
  const resetHint = quotaSwitch?.nextResetAt ? ` (next reset: ${quotaSwitch.nextResetAt})` : '';
  const target = quotaSwitch?.configured || 'balanced';
  const resumePct = quotaSwitch?.resumeCap5h ?? DEFAULT_CODEX_GUARD.resume_cap_5h;
  return `[GemPT Auto-Fallback → Gemini] Codex accounts unavailable (${quotaSwitch?.reason || 'soft_cap'}, active=${quotaSwitch?.activeCount ?? 0}, healthy=0)${resetHint}. Handle work directly in Gemini; GemPT will auto-resume '${target}' once an active account is <=${resumePct}%.`;
}

export function formatQuotaResumedBanner(quotaSwitch) {
  return `[GemPT Auto-Resumed → ${quotaSwitch?.effective || 'balanced'}] Codex quota recovered (${quotaSwitch?.healthyCount ?? 1} healthy account(s) available).`;
}

const AUDIO_UNSUPPORTED_SIGNAL_RE = /audio input is not supported by this model/i;
const FLAGSHIP_ASTRA_RE = /6\.3-astra|astra/i;

export function inspectCodexResponseDegradation({
  requestedModel = '',
  servedModel = '',
  topP = null,
  headers = null,
  errorText = '',
} = /** @type {Record<string, any>} */ ({})) {
  const signals = [];
  if (errorText && AUDIO_UNSUPPORTED_SIGNAL_RE.test(String(errorText))) {
    signals.push('audio_input_unsupported');
  }
  const targetModel = String(servedModel || requestedModel || '');
  const isAstraTarget = FLAGSHIP_ASTRA_RE.test(targetModel) || FLAGSHIP_ASTRA_RE.test(String(requestedModel || ''));
  const numericTopP = topP !== null && topP !== undefined && topP !== '' ? Number(topP) : NaN;
  if (isAstraTarget && Number.isFinite(numericTopP) && Math.abs(numericTopP - 0.98) < 1e-4) {
    signals.push('top_p_0.98');
  }

  let safetyBuffering = null;
  if (headers && typeof headers === 'object') {
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[String(k).toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v ?? '');
    }
    const hasCodexBackendHeader = Object.keys(lowerHeaders).some((k) => k.startsWith('x-codex-'));
    if ('x-codex-safety-buffering-enabled' in lowerHeaders) {
      safetyBuffering = String(lowerHeaders['x-codex-safety-buffering-enabled']).trim().toLowerCase() === 'true';
    }
    if (isAstraTarget && hasCodexBackendHeader && safetyBuffering !== true) {
      signals.push('missing_safety_buffering_header');
    }
  }

  return {
    degraded: signals.length > 0,
    verdict: signals.length > 0 ? 'degraded_luna' : 'healthy_or_unknown',
    signals,
    top_p: Number.isFinite(numericTopP) ? numericTopP : null,
    safety_buffering: safetyBuffering,
  };
}

export function auditMagpieCodexHygiene({
  magpieConfigDir,
  env = process.env,
  cfg = {},
  lookbackDays = 2,
} = /** @type {Record<string, any>} */ ({})) {
  const dir = resolveMagpieConfigDir(magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  const warnings = [];
  const checks = {
    strict_group_present: false,
    strict_group_ids: [],
    provider_routing: null,
    native_compaction: false,
    cap_careful: null,
    tray_usage_every_min: null,
    unique_proxy_count: 0,
    account_proxy_count: 0,
    duplicate_proxies: [],
    relay_sessions: [],
    relay_count: 0,
    auth_failed_accounts: [],
  };
  if (!dir) return { available: false, warnings, checks };

  const providersDoc = readJsonSafe(join(dir, 'providers.json')) || {};
  const codexProvider = Array.isArray(providersDoc.providers)
    ? providersDoc.providers.find((p) => p?.id === 'codex') || null
    : null;
  const codexGroups = readMagpieCodexGroups(dir, env);
  for (const g of codexGroups.values()) {
    if (g.affinity === 'strict') {
      checks.strict_group_present = true;
      checks.strict_group_ids.push(g.fullId);
    }
  }
  if (!checks.strict_group_present) {
    warnings.push('No Magpie routing group with stays=strict found for Codex; direct codex/* routing can silently fail over mid-turn.');
  }
  if (codexProvider) {
    checks.provider_routing = String(codexProvider.routing || 'smart');
    checks.native_compaction = codexProvider.nativeCompaction === true;
    checks.cap_careful = codexProvider.capCareful === true;
    if (!['pace-drain', 'drain', 'order'].includes(checks.provider_routing)) {
      warnings.push(`Magpie codex routing='${checks.provider_routing}' may pick near-cap accounts for new sessions; prefer 'pace-drain'.`);
    }
    if (!checks.native_compaction) {
      warnings.push('Magpie codex compaction=native is disabled; enable native compaction to match official Codex wire behavior.');
    }
    if (checks.cap_careful) {
      warnings.push('Magpie codex capCareful is on (re-polls /usage every 15s near cap); disable with --careful off when stays=strict is active.');
    }
    const perAcct = codexProvider.accountProxies && typeof codexProvider.accountProxies === 'object'
      ? codexProvider.accountProxies
      : {};
    const proxyOwners = new Map();
    for (const [email, proxyAddr] of Object.entries(perAcct)) {
      const clean = String(proxyAddr || '').trim();
      if (!clean) continue;
      checks.account_proxy_count += 1;
      const list = proxyOwners.get(clean) || [];
      list.push(email);
      proxyOwners.set(clean, list);
    }
    checks.unique_proxy_count = proxyOwners.size;
    for (const [addr, owners] of proxyOwners) {
      if (owners.length > 1) {
        checks.duplicate_proxies.push({ proxy: addr, accounts: owners });
        warnings.push(`Shared exit proxy ${addr} assigned to ${owners.length} accounts (${owners.join(', ')}).`);
      }
    }
  }

  const settingsDoc = readJsonSafe(join(dir, 'settings.json')) || {};
  const trayEvery = Number(settingsDoc.trayUsageEvery);
  checks.tray_usage_every_min = Number.isFinite(trayEvery) && trayEvery > 0 ? trayEvery : 3;
  if (checks.tray_usage_every_min < 15) {
    warnings.push(`Magpie trayUsageEvery=${checks.tray_usage_every_min}m polls all Codex accounts simultaneously too frequently; set >= 30.`);
  }

  // Scan recent uncompressed daily routing logs (zero network cost) for any cross-account session relays.
  const routingDir = join(dir, 'routing');
  if (existsSync(routingDir)) {
    try {
      const files = readdirSync(routingDir)
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .sort()
        .slice(-Math.max(1, Number(lookbackDays) || 2));
      const sessionAccounts = new Map();
      const authFailedAccounts = new Set();
      for (const file of files) {
        const text = readFileSync(join(routingDir, file), 'utf8');
        for (const line of text.split('\n')) {
          if (!line || !line.includes('"codex"')) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.provider !== 'codex') continue;
          const tries = Array.isArray(row.tries) ? row.tries : [];
          if (!tries.length) continue;
          const servedIds = [];
          for (const t of tries) {
            const tid = String(t?.id || '').trim();
            if (!tid) continue;
            if (t?.fail === 'auth' || Number(t?.status) === 401) {
              authFailedAccounts.add(tid);
            } else if (!t?.fail && ((Number(t?.status) >= 200 && Number(t?.status) < 300) || t?.status == null)) {
              // Account succeeded later in chronological log -> clear prior stale 401 flag.
              authFailedAccounts.delete(tid);
              if (!servedIds.includes(tid)) servedIds.push(tid);
            }
          }
          const sid = String(row.session || '').trim();
          if (!sid || !servedIds.length) continue;
          let rec = sessionAccounts.get(sid);
          if (!rec) {
            rec = { session: sid, accounts: [], lastWhy: null, lastAt: null };
            sessionAccounts.set(sid, rec);
          }
          for (const who of servedIds) {
            if (!rec.accounts.includes(who)) rec.accounts.push(who);
          }
          rec.lastWhy = row?.affinity?.why || rec.lastWhy;
          rec.lastAt = row.time || rec.lastAt;
        }
      }
      for (const rec of sessionAccounts.values()) {
        if (rec.accounts.length > 1) {
          checks.relay_sessions.push(rec);
        }
      }
      checks.relay_count = checks.relay_sessions.length;
      checks.auth_failed_accounts = [...authFailedAccounts].sort();
      if (checks.relay_count > 0) {
        warnings.push(`Detected ${checks.relay_count} recent cross-account relayed Codex session(s) in Magpie routing logs.`);
      }
      if (checks.auth_failed_accounts.length > 0) {
        warnings.push(`Recent 401/revoked OAuth failures seen on ${checks.auth_failed_accounts.length} account(s): ${checks.auth_failed_accounts.join(', ')}.`);
      }
    } catch { /* non-fatal routing log read */ }
  }

  return { available: true, magpieConfigDir: dir, cfgModelCodex: isCodexTargetConfig(cfg, { magpieConfigDir: dir, env }), warnings, checks };
}

export function checkCodexConsultAllowed({
  models = [],
  cfg = {},
  baseUrl = '',
  magpieConfigDir,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const guardCfg = getCodexGuardConfig(cfg, env);
  if (!guardCfg.enabled || !guardCfg.blockCodexConsult) return { allowed: true };
  const list = Array.isArray(models) ? models.filter((m) => typeof m === 'string' && m.trim()) : [];
  const blockedModel = list.find((m) => isCodexBackedModel(m, { magpieConfigDir, cfg, env }));
  if (!blockedModel) return { allowed: true };
  const explicitBlock = cfg?.routing_policy?.codex_guard?.block_codex_consult === true
    || parseEnvBool(env?.GEMPT_CODEX_BLOCK_CONSULT) === true;
  if (!explicitBlock && !readMagpieCodexPoolState({ magpieConfigDir, baseUrl, cfg, env }).available) {
    return { allowed: true };
  }
  return {
    allowed: false,
    code: 'ERR_GEMPT_CODEX_CONSULT_BLOCKED',
    model: blockedModel,
    error: `[GemPT Codex Guard] gpt_ask is disabled for Codex-backed model '${blockedModel}' `
      + '(one-shot ephemeral threads hurt prompt cache and strip Codex tools). '
      + 'Use gpt_run(access="inspect", workspace="inherit") instead, or use gpt_ask only with non-Codex models (e.g. tier="chore").',
  };
}
