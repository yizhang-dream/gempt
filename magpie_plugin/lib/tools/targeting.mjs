import { readAppServerState } from '../app-server-client.mjs';
import {
  DEFAULT_MAGPIE_URL, DEFAULT_TIERS, DEFAULT_UTILITY, WORKLOAD, EFFORT_RANK, TIER_ORDER,
  defaultGatewayFromEnv, normalizeDefaultTier, probeMagpie, readJsonSafe,
  resolveConfigPath, resolveExcludedTokens, resolveMagpieApiKey, resolveMagpieConfigDir,
} from '../backend.mjs';
import { DEFAULT_EXEC_TIMEOUT_SEC, classifyTaskEffort, resolveModelEffortProfile } from '../routing.mjs';
import { getRunner, resolveRunnerId } from '../../../core/runners/registry.mjs';
import {
  getAutoEffort, getExecSandboxConfig, getMcpEffort, getPairing, hasRuntimeConfig,
  isPairingModelId, resolveEffectiveConfig,
} from '../../../core/config.mjs';
import { pickDelegatePlan, validateExplicitModel } from '../../../core/magpie.mjs';
import { CONSULT_TIERS, VALID_EFFORTS_SET } from './constants.mjs';
import { isLoopbackUrl } from './gateway.mjs';

export async function resolveRuntimeConfig({ configPath, magpieConfigDir, hostConversationId, tierForProbe, allowUtilityOnly = false, probeTimeoutMs = 2000, env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const resolvedMagpieDir = resolveMagpieConfigDir(magpieConfigDir);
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
      magpieConfigDir: resolvedMagpieDir,
      baseUrl,
      apiKey,
      cfg: resolveEffectiveConfig(rawCfg, hostConversationId),
    };
  }

  const excluded = resolveExcludedTokens({});
  const probe = await probeMagpie(baseUrl, apiKey, probeTimeoutMs, excluded, { magpieConfigDir: resolvedMagpieDir });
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
    magpieConfigDir: resolvedMagpieDir,
    baseUrl,
    apiKey,
    probe,
    cfg: resolveEffectiveConfig({
      ...rawCfg,
      version: 1,
      magpie: { base_url: baseUrl },
      codex: { default_sandbox: 'workspace-write', timeout_sec: DEFAULT_EXEC_TIMEOUT_SEC },
      routing_policy: { default_tier: 'sonnet', failover_mode: 'paired' },
      tiers: synthTiers,
      utility: { ...DEFAULT_UTILITY, model: utilityModel },
      limits: {},
    }, hostConversationId),
  };
}


async function pairedModel(runtime, args, session, probeTimeoutMs, resumedModel) {
  const pairedTier = /^(paired(?::[a-z]+)?|mcp)$/.test(session?.tier || '');
  if (session && !session.paired_model && !(pairedTier && resumedModel)) return null;
  if (!resumedModel && (args.tier || args.escalate === true)) return null;
  const { cfg } = runtime;
  const family = Object.hasOwn(WORKLOAD.pairings, args.gemini_family) ? args.gemini_family : '';
  if (!session && !args.mcp && !family) return null;
  const tier = session
    ? (pairedTier ? session.tier : 'paired')
    : (family ? `paired:${family}` : 'mcp');
  let model = resumedModel || session?.paired_model || getPairing(cfg.routing_policy, family);
  const excluded = resolveExcludedTokens(cfg);
  if (!model || model === 'default' || model === 'auto') {
    const probe = runtime.probe ?? await probeMagpie(runtime.baseUrl, runtime.apiKey, probeTimeoutMs, excluded, { magpieConfigDir: runtime.magpieConfigDir });
    model = pickDelegatePlan(probe)?.tiers.sonnet.consult_model;
    if (!model) throw new Error('Select a Magpie delegate in GemPT.');
  }
  if (!isPairingModelId(model)) throw new Error('Invalid paired Magpie model ID.');
  if (excluded.some(token => model.toLowerCase().includes(token))) {
    throw new Error('The paired Magpie model is excluded. Change the pairing in GemPT.');
  }
  const seenFallbacks = new Set([model]);
  const fallbackModels = [];
  const defaultTierId = normalizeDefaultTier(cfg.routing_policy?.default_tier) || 'sonnet';
  const rawFallbacks = [
    ...(Array.isArray(cfg.routing_policy?.fallback_models) ? cfg.routing_policy.fallback_models : []),
    ...(Array.isArray(cfg.tiers?.[defaultTierId]?.fallback_models) ? cfg.tiers[defaultTierId].fallback_models : []),
  ];
  for (const item of rawFallbacks) {
    const fb = String(item || '').trim();
    if (!fb || seenFallbacks.has(fb) || !isPairingModelId(fb)) continue;
    if (excluded.some(token => fb.toLowerCase().includes(token))) continue;
    seenFallbacks.add(fb);
    fallbackModels.push(fb);
  }
  return { model, execModel: model, tier, failoverMode: 'paired', fallbackModels };
}

const API_BILLED_FALLBACK_PREFIXES = new Set(['openai', 'openrouter', 'azure', 'bedrock', 'vertex']);

function isSubscriptionCompatibleFallback(primaryModel, fallbackModel) {
  const fb = String(fallbackModel || '').trim();
  if (!fb || !isPairingModelId(fb)) return false;
  const primaryPrefix = String(primaryModel || '').trim().split('/')[0].toLowerCase();
  const fbPrefix = fb.split('/')[0].toLowerCase();
  if (fbPrefix === primaryPrefix && !API_BILLED_FALLBACK_PREFIXES.has(fbPrefix)) return true;
  if (API_BILLED_FALLBACK_PREFIXES.has(fbPrefix)) return false;
  return true;
}

function resolveTierTarget(cfg, requestedTier, { allowChore, escalate, effortOverride, resumedModel } = /** @type {Record<string, any>} */ ({})) {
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
      model: resumedModel || String(util.model || DEFAULT_UTILITY.model),
      execModel: resumedModel || String(util.model || DEFAULT_UTILITY.model),
      effort: effortOverride || String(util.reasoning_effort ?? 'low'),
      apiMode: String(util.api_mode || 'chat'),
      maxOutputTokens: util.max_output_tokens ?? null,
      fallbackModels: Array.isArray(util.fallback_models) ? util.fallback_models.filter(Boolean).map(String) : [],
      escalated: false,
    };
  }

  const tierCfg = { ...DEFAULT_TIERS[effectiveTier], ...(cfg?.tiers?.[effectiveTier] || {}) };
  let model = resumedModel || String(tierCfg.consult_model || DEFAULT_TIERS[effectiveTier].consult_model).trim();
  let effort = String(effortOverride || tierCfg.reasoning_effort || 'medium').trim();
  const thresh = String(tierCfg.escalate_effort_threshold || DEFAULT_TIERS[effectiveTier].escalate_effort_threshold || 'high').trim();
  const threshRank = EFFORT_RANK[thresh] ?? 4;
  if (escalate && !effortOverride && (EFFORT_RANK[effort] ?? 3) < threshRank) {
    effort = thresh;
  }

  let escalated = false;
  if (!resumedModel && (escalate || raw === 'fable') && tierCfg.escalate_model && !model.startsWith('auto/')) {
    model = String(tierCfg.escalate_model).trim();
    escalated = true;
  }

  if (!isPairingModelId(model)) {
    throw new Error(`Unsupported target model '${model}' for tier '${effectiveTier}'.`);
  }

  const excluded = resolveExcludedTokens(cfg);
  const seenFallbacks = new Set([model]);
  const fallbackModels = [];
  const rawFallbacks = [
    ...(Array.isArray(tierCfg.fallback_models) ? tierCfg.fallback_models : []),
    ...(Array.isArray(policy.fallback_models) ? policy.fallback_models : []),
  ];
  for (const item of rawFallbacks) {
    const fb = String(item || '').trim();
    if (!fb || seenFallbacks.has(fb) || !isPairingModelId(fb)) continue;
    if (excluded.some((token) => fb.toLowerCase().includes(token))) continue;
    if (failoverMode !== 'api_fallback' && !isSubscriptionCompatibleFallback(model, fb)) continue;
    seenFallbacks.add(fb);
    fallbackModels.push(fb);
  }

  return {
    tier: effectiveTier,
    failoverMode,
    model,
    execModel: resumedModel || escalated ? model : (String(tierCfg.exec_model || '').trim() || model),
    effort,
    apiMode: String(tierCfg.api_mode || 'responses'),
    maxOutputTokens: tierCfg.max_output_tokens ?? null,
    fallbackModels,
    escalated,
  };
}

export async function resolveGptTarget(runtime, args, priorSession, { allowChore = false, probeTimeoutMs } = /** @type {Record<string, any>} */ ({})) {
  const { cfg } = runtime;
  const explicitEffort = args.reasoning_effort || '';
  if (explicitEffort && !VALID_EFFORTS_SET.has(explicitEffort)) {
    throw new Error(`Invalid reasoning_effort '${explicitEffort}'.`);
  }
  // Multi-model consults persist a comma-separated display label, not a routing ID.
  const resumedModel = args.model === undefined && isPairingModelId(priorSession?.model) && !priorSession.model.includes(',')
    ? priorSession.model : '';
  const explicitModel = resumedModel && priorSession.tier === 'explicit' ? resumedModel : args.model;
  validateExplicitModel(explicitModel, cfg);
  if (explicitModel) {
    const effort = explicitEffort || String(priorSession?.reasoning_effort || '').trim() || getMcpEffort(cfg.routing_policy);
    const profile = resolveModelEffortProfile(explicitModel, cfg.routing_policy?.model_effort_profiles);
    const minEffort = profile?.min && EFFORT_RANK[effort] < EFFORT_RANK[profile.min] ? profile.min : effort;
    const effectiveRoute = {
      model: explicitModel,
      effort: minEffort,
      tier: 'explicit',
      source: 'explicit_model',
    };
    return {
      resolved: {
        model: explicitModel,
        execModel: explicitModel,
        tier: effectiveRoute.tier,
        failoverMode: 'paired',
        fallbackModels: [],
        effort: minEffort,
        apiMode: 'responses',
        maxOutputTokens: null,
        escalated: false,
      },
      autoEffortInfo: null,
      paired: explicitModel,
      effectiveRoute,
    };
  }
  if (resumedModel && resolveExcludedTokens(cfg).some(token => resumedModel.toLowerCase().includes(token))) {
    throw new Error('The session model is excluded by the routing policy.');
  }
  const paired = await pairedModel(runtime, args, priorSession, probeTimeoutMs, resumedModel);
  const policy = cfg.routing_policy;
  const escalate = !resumedModel && args.escalate === true;
  const effortOverride = explicitEffort || String(priorSession?.reasoning_effort || '').trim();
  let resolved;
  if (!paired) {
    const tier = resumedModel ? priorSession.tier : args.tier || priorSession?.tier;
    resolved = resolveTierTarget(cfg, tier, { allowChore, escalate, effortOverride, resumedModel });
  } else {
    const profile = resolveModelEffortProfile(paired.model, policy?.model_effort_profiles);
    // When auto_effort is active and caller did not pin effort, avoid silently defaulting paired calls to mcp_effort='xhigh'.
    const fallbackEffort = getAutoEffort(policy) ? (profile?.default || 'medium') : getMcpEffort(policy);
    const effort = effortOverride || fallbackEffort;
    const clampedEffort = profile?.min && EFFORT_RANK[effort] < EFFORT_RANK[profile.min] ? profile.min : effort;
    resolved = {
      ...paired,
      effort: clampedEffort,
      apiMode: 'responses',
      maxOutputTokens: null,
      escalated: false,
    };
  }
  let autoEffortInfo = null;
  if (getAutoEffort(policy) && !explicitEffort && !priorSession && resolved.tier !== 'chore') {
    autoEffortInfo = classifyTaskEffort({
      tier: resolved.tier, tierDefaultEffort: resolved.effort, modelId: resolved.model, escalate,
      goal: args.goal, context: args.context, constraints: args.constraints, access: args.access,
      fileCount: Array.isArray(args.file_paths) ? args.file_paths.length : 0,
      modelProfiles: policy?.model_effort_profiles,
    });
    // Effort scoring cannot change the resolved model, tier or fallback list.
    resolved.effort = autoEffortInfo.effort;
  }
  const routeSource = explicitEffort
    ? 'explicit_effort'
    : (autoEffortInfo
      ? 'auto_effort'
      : ((cfg?.scope_meta?.has_overrides || cfg?.scope_meta?.profile)
        ? 'conversation_binding'
        : (paired ? 'pairing' : 'tier_default')));
  const effectiveRoute = {
    model: resolved.execModel || resolved.model,
    effort: resolved.effort,
    tier: resolved.tier,
    source: routeSource,
  };
  return { resolved, autoEffortInfo, paired: paired?.model || '', effectiveRoute };
}

export function execRunner(requested, model, access, sandbox, cfg, configPath, env, { cua = false, magpieConfigDir } = /** @type {Record<string, any>} */ ({})) {
  const runner = resolveRunnerId({ requested, model, access, sandbox, cua, cfg, env, opts: magpieConfigDir ? { magpieConfigDir } : {} });
  if (!runner.ok && ['auto', 'codex'].includes(requested || cfg.execution?.default_cli || 'auto')) {
    try {
      if (readAppServerState(configPath, env)?.ws_url) {
        return { ok: true, cli: 'codex', runner: getRunner('codex'), path: '', reason: 'running_app_server' };
      }
    } catch { /* No running app-server. */ }
  }
  return runner;
}

export async function warmExecTarget(args, options) {
  const runtime = await resolveRuntimeConfig(options);
  const { resolved } = await resolveGptTarget(runtime, args, options.priorSession, { ...options, allowChore: args.access === 'inspect' });
  const model = resolved.execModel || resolved.model;
  const settings = getExecSandboxConfig(runtime.cfg, args);
  const sandbox = settings.sandbox || settings.defaultSandbox;
  const cua = args.cua === true;
  const runner = execRunner(String(args.cli || '').trim().toLowerCase(), model, args.access, sandbox,
    runtime.cfg, options.configPath, options.env, { cua, magpieConfigDir: runtime.magpieConfigDir });
  return runner.ok ? {
    cli: runner.cli, model, execModel: model, tier: resolved.tier, effort: resolved.effort,
    fallbackModels: Array.isArray(resolved.fallbackModels) ? resolved.fallbackModels : [],
    gateway: runtime.baseUrl, sandbox,
    ...(cua ? { cua: true } : {}),
    access: args.access === 'inspect' || sandbox === 'read-only' ? 'inspect' : 'change',
    unrestrictedInspect: settings.unrestrictedInspect,
  } : null;
}
