import { existsSync } from 'node:fs';
import {
  getEconomistConfig, isCodexModelId, isPairingModelId,
} from './config.mjs';
import {
  DEFAULT_MAX_PACKET_BYTES,
  createHandoffPacket,
  loadLatestHandoffPacket,
  renderHandoffPacketPrompt,
  validateHandoffPacket,
} from './handoff-packet.mjs';
import { resolveExcludedTokens } from './magpie.mjs';
import { estimateWeightedTokensUsd, modelUnitWeight } from './pricing.mjs';
import { getSharedBreaker, isAccountLevelQuotaError, modelBreakerKey, sharesSubscriptionQuotaPool } from './runners/circuit-breaker.mjs';
import { nativeSessionId, preferredRunnerForModel, runtimeCapabilities } from './runners/registry.mjs';
import { estimateSessionContextTokens, evaluateSessionLifecycle } from './runs-io.mjs';
import { normalizeUsage, cacheHitRatio } from './token-usage.mjs';
import { samePath } from './worktrees.mjs';

const BETA_OUT = 5.0;
const BASE_OUTPUT_TOKENS = 2000;
const K_BASE_FRESH = 1200;
const ACTION_TIE_ORDER = Object.freeze({ continue: 0, fork: 1, compact: 2, fresh: 3 });

export const EFFORT_MULTIPLIERS = Object.freeze({
  none: 0.70,
  minimal: 0.70,
  low: 0.70,
  medium: 1.00,
  high: 1.45,
  xhigh: 2.10,
  max: 2.10,
  ultra: 2.10,
});

function modelUnitCost(modelId) {
  return modelUnitWeight(modelId);
}

function effortMultiplier(effort) {
  const clean = String(effort || 'medium').trim().toLowerCase();
  return EFFORT_MULTIPLIERS[clean] ?? 1.00;
}

function fitBytes(text, maxBytes, fromTail = false) {
  if (typeof text !== 'string' || !text) return '';
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(fromTail ? text.slice(-maxBytes) : text.slice(0, maxBytes));
  if (fromTail) chars.reverse();
  let used = 0;
  const kept = [];
  for (const ch of chars) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > maxBytes) break;
    used += b;
    kept.push(ch);
  }
  return (fromTail ? kept.reverse() : kept).join('');
}

function stripVerboseBodies(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  let cleaned = text
    .replace(/##\s*Preloaded Files[\s\S]*?(?=\n##\s|$)/gi, '## Preloaded Files\n[masked]\n')
    .replace(/```[\s\S]*?```/g, (block) => (block.length > 220 ? '[verbose output masked]' : block));
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned;
}

function extractUserGoalText(turn) {
  if (!turn || typeof turn !== 'object') return '';
  if (typeof turn.goal === 'string' && turn.goal.trim()) return turn.goal.trim();
  if (turn.role !== 'user' || typeof turn.content !== 'string') return '';
  const goalMatch = turn.content.match(/##\s*Goal\s*\n([\s\S]*?)(?=\n##\s|$)/i);
  if (goalMatch?.[1]?.trim()) return goalMatch[1].trim();
  return stripVerboseBodies(turn.content);
}

function extractAssistantFinding(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const raw = turn.role === 'assistant'
    ? (typeof turn.content === 'string' ? turn.content : '')
    : (typeof turn.reply === 'string' ? turn.reply : (typeof turn.text === 'string' ? turn.text : ''));
  if (!raw || !raw.trim()) return '';
  return stripVerboseBodies(raw);
}

/**
 * Strip verbose stdout/stderr bodies and old tool outputs while preserving user goals,
 * touched/changed file paths, failed command exit codes + 120B tails, and last assistant finding.
 */
export function applyObservationMasking(priorTurns = [], commands = [], opts = /** @type {Record<string, any>} */ ({})) {
  const maxBytes = Number.isSafeInteger(opts?.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 4096;
  const turns = Array.isArray(priorTurns) ? priorTurns : [];
  const rawCmds = [
    ...(Array.isArray(commands) ? commands : []),
    ...turns.flatMap((t) => (Array.isArray(t?.commands) ? t.commands : [])),
  ];

  const goals = [];
  const seenGoals = new Set();
  for (const turn of turns) {
    const g = extractUserGoalText(turn);
    if (!g) continue;
    const norm = g.replace(/\s+/g, ' ').trim();
    if (norm && !seenGoals.has(norm)) {
      seenGoals.add(norm);
      goals.push(fitBytes(norm, 280));
    }
  }
  const keptGoals = goals.slice(-3);

  const fileSet = new Set();
  for (const list of [
    opts?.changedFiles,
    opts?.touchedFiles,
    ...turns.map((t) => t?.changed_files),
    ...turns.map((t) => t?.touched_files),
  ]) {
    if (!Array.isArray(list)) continue;
    for (const file of list) {
      if (typeof file !== 'string') continue;
      const clean = file.trim();
      if (clean && fileSet.size < 20) fileSet.add(clean);
    }
  }

  const failedCmds = [];
  let passedCount = 0;
  for (const cmd of rawCmds) {
    if (!cmd || typeof cmd !== 'object') continue;
    const exitCode = cmd.exit_code ?? cmd.exitCode;
    const commandStr = typeof cmd.command === 'string' ? cmd.command.trim() : '';
    if (!commandStr) continue;
    if (Number.isInteger(exitCode) && exitCode !== 0) {
      const body = String(cmd.output_tail || cmd.output_excerpt || cmd.stderr || cmd.output || cmd.stdout || '').trim();
      const tail = fitBytes(body, 120, true).replace(/\s+/g, ' ').trim();
      failedCmds.push({ command: fitBytes(commandStr, 160), exit_code: exitCode, tail });
    } else {
      passedCount += 1;
    }
  }
  const keptFailed = failedCmds.slice(-4);

  let lastAssistant = '';
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const found = extractAssistantFinding(turns[i]);
    if (found) {
      lastAssistant = found;
      break;
    }
  }
  if (!lastAssistant && typeof opts?.lastMessage === 'string' && opts.lastMessage.trim()) {
    lastAssistant = stripVerboseBodies(opts.lastMessage);
  }
  const errorNote = typeof opts?.error === 'string' && opts.error.trim()
    ? fitBytes(opts.error.trim().replace(/\s+/g, ' '), 240)
    : '';

  if (!keptGoals.length && !fileSet.size && !keptFailed.length && !lastAssistant && !errorNote && !passedCount) {
    return '';
  }

  const render = ({ goalLimit, fileLimit, failedLimit, assistantLimit }) => {
    const lines = ['## Compacted Session Carryover (Observation-Masked)'];
    if (keptGoals.length) {
      lines.push(`- Prior goal(s): ${keptGoals.slice(-goalLimit).join(' | ')}`);
    }
    if (fileSet.size) {
      const files = [...fileSet].slice(0, fileLimit);
      lines.push(`- Key files: ${files.join(', ')}`);
    }
    if (passedCount > 0) {
      lines.push(`- Passed commands: ${passedCount} (stdout/stderr masked)`);
    }
    if (keptFailed.length && failedLimit > 0) {
      lines.push('- Failed commands:');
      for (const fc of keptFailed.slice(-failedLimit)) {
        lines.push(`  - \`${fc.command}\` (exit_code=${fc.exit_code})${fc.tail ? `: ${fc.tail}` : ''}`);
      }
    }
    if (errorNote) {
      lines.push(`- Prior interruption/failure: ${errorNote}`);
    }
    if (lastAssistant && assistantLimit > 0) {
      const excerpt = fitBytes(lastAssistant, assistantLimit, true).trim();
      if (excerpt) lines.push(`- Last assistant finding: ${excerpt}`);
    }
    return lines.join('\n');
  };

  let params = { goalLimit: 3, fileLimit: 16, failedLimit: 4, assistantLimit: 1400 };
  let out = render(params);
  for (const step of [
    { assistantLimit: 700 },
    { assistantLimit: 360, fileLimit: 10 },
    { assistantLimit: 180, goalLimit: 1, failedLimit: 2 },
    { assistantLimit: 0, fileLimit: 6, failedLimit: 1 },
  ]) {
    if (Buffer.byteLength(out, 'utf8') <= maxBytes) break;
    params = { ...params, ...step };
    out = render(params);
  }
  return fitBytes(out, maxBytes);
}

function getPriorFromStore(priorsBySession, sessionId) {
  if (!sessionId || !priorsBySession) return null;
  if (priorsBySession instanceof Map) return priorsBySession.get(sessionId) || null;
  if (typeof priorsBySession === 'object') return priorsBySession[sessionId] || null;
  return null;
}

function candidateTimestampMs(run) {
  if (!run || typeof run !== 'object') return 0;
  for (const raw of [run.finished_at, run.updated_at, run.started_at, run.created_at]) {
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function extractPriorCacheHitRatio(prior, candidate) {
  const turns = Object.values(prior?.turn_details || {});
  const latestTurn = turns.at(-1);
  const rawUsage = latestTurn?.usage || candidate?.result?.usage || candidate?.progress?.token_usage || null;
  if (rawUsage && typeof rawUsage === 'object') {
    const norm = normalizeUsage(rawUsage);
    if (norm.input_tokens > 0 && norm.cached_input_tokens > 0) {
      const ratio = cacheHitRatio(norm);
      if (ratio != null && Number.isFinite(ratio)) {
        return Math.min(0.96, Math.max(0.55, ratio));
      }
    }
  }
  const direct = candidate?.result?.usage?.cache_hit_ratio ?? candidate?.progress?.cache_hit_ratio;
  if (Number.isFinite(direct) && direct > 0) {
    return Math.min(0.96, Math.max(0.55, direct));
  }
  return 0.90;
}

export function checkWarmCompatibility(prior, candidate, target, { workspace, workSplit, allowUpgrade, warmTtlMs, hardContextLimit, sessionsDir, nowMs, sharedBreaker = null }) {
  if (!prior || !candidate) return { ok: false, reason: 'missing_prior' };
  if (prior.mode && prior.mode !== 'exec') return { ok: false, reason: 'wrong_mode' };
  if (prior.session_id && candidate.session_id && prior.session_id !== candidate.session_id) return { ok: false, reason: 'session_mismatch' };
  if (prior.worktree_path || prior.workspace === 'share') return { ok: false, reason: 'worktree_isolated' };
  if (workspace === 'share') return { ok: false, reason: 'workspace_share_requires_fork' };
  if (candidate.host_conversation_id && prior.host_conversation_id !== candidate.host_conversation_id) {
    return { ok: false, reason: 'host_mismatch' };
  }
  if (prior.cwd && candidate.cwd && !samePath(prior.cwd, candidate.cwd)) return { ok: false, reason: 'cwd_mismatch' };
  if (target) {
    const priorCli = prior.cli || 'codex';
    const targetCli = target.cli || 'codex';
    const targetModel = target.execModel || target.model || null;
    if (priorCli !== targetCli) {
      return {
        ok: false,
        reason: 'cli_changed',
        handoff_eligible: true,
        from_cli: priorCli,
        to_cli: targetCli,
        from_model: prior.model || null,
        to_model: targetModel,
      };
    }
    if (prior.model && targetModel && prior.model !== targetModel) {
      return {
        ok: false,
        reason: 'model_changed',
        handoff_eligible: true,
        from_cli: priorCli,
        to_cli: targetCli,
        from_model: prior.model,
        to_model: targetModel,
      };
    }
    if (targetModel && sharedBreaker?.isOpen?.(modelBreakerKey(targetModel))) {
      return {
        ok: false,
        reason: 'quota_breaker_failover',
        handoff_eligible: true,
        from_cli: priorCli,
        to_cli: targetCli,
        from_model: prior.model || targetModel,
        to_model: targetModel,
      };
    }
    if (prior.gateway && target.gateway && prior.gateway !== target.gateway) return { ok: false, reason: 'gateway_changed' };
  }
  if (!nativeSessionId(prior)) return { ok: false, reason: 'missing_native_session' };
  if (runtimeCapabilities(prior).resume === false) return { ok: false, reason: 'resume_unsupported' };
  const finishedMs = candidateTimestampMs(candidate);
  if (!finishedMs || nowMs - finishedMs > warmTtlMs || nowMs < finishedMs) return { ok: false, reason: 'cold_ttl_expired' };
  if (workSplit === 'assist' && (prior.access === 'change' || (!target?.unrestrictedInspect
    && (prior.sandbox !== 'read-only' || target?.sandbox !== 'read-only')))) {
    return { ok: false, reason: 'assist_sandbox_restriction' };
  }
  if (!target?.unrestrictedInspect && prior.sandbox === 'workspace-write' && target?.sandbox === 'danger-full-access') {
    return { ok: false, reason: 'sandbox_escalation_disallowed' };
  }
  if (!target?.unrestrictedInspect && prior.sandbox === 'read-only' && target?.sandbox && target.sandbox !== 'read-only' && !allowUpgrade) {
    return { ok: false, reason: 'sandbox_upgrade_disallowed' };
  }
  const turns = Object.values(prior.turn_details || {});
  if (turns.length) {
    const latest = turns.at(-1);
    if ((latest?.run_id && latest.run_id !== candidate.run_id)
      || turns.some((t) => t?.host_conversation_id && t.host_conversation_id !== candidate.host_conversation_id)) {
      return { ok: false, reason: 'turn_lineage_mismatch' };
    }
  }
  const ctxTokens = estimateSessionContextTokens(prior, candidate, sessionsDir);
  if (ctxTokens != null && ctxTokens >= hardContextLimit) return { ok: false, reason: 'hard_context_limit_exceeded' };
  return { ok: true, reason: 'warm_reuse', contextTokens: ctxTokens ?? 0 };
}

export function checkForkCompatibility(prior, candidate, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs, sharedBreaker = null }) {
  if (!candidate) return { ok: false, reason: 'no_candidate' };
  const isRollback = candidate.state === 'failed' || candidate.state === 'interrupted';
  const ref = prior || candidate;
  const tsMs = candidateTimestampMs(candidate);
  const isHot = Boolean(tsMs && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
  const sameHost = !candidate.host_conversation_id || !prior?.host_conversation_id || prior.host_conversation_id === candidate.host_conversation_id;
  const sameWorkspace = !prior?.cwd || !candidate.cwd || samePath(prior.cwd, candidate.cwd);
  const validMode = !prior?.mode || prior.mode === 'exec';

  if (target) {
    const refCli = ref.cli || 'codex';
    const targetCli = target.cli || 'codex';
    const targetModel = target.execModel || target.model || null;
    if (ref.cli && target.cli && refCli !== targetCli) {
      return {
        ok: false,
        reason: 'cli_changed',
        handoff_eligible: Boolean(sameHost && sameWorkspace && validMode),
        isHot,
        from_cli: refCli,
        to_cli: targetCli,
        from_model: ref.model || null,
        to_model: targetModel,
      };
    }
    if (ref.model && targetModel && ref.model !== targetModel) {
      return {
        ok: false,
        reason: 'model_changed',
        handoff_eligible: Boolean(sameHost && sameWorkspace && validMode),
        isHot,
        from_cli: refCli,
        to_cli: targetCli,
        from_model: ref.model,
        to_model: targetModel,
      };
    }
    if (targetModel && sharedBreaker?.isOpen?.(modelBreakerKey(targetModel))) {
      return {
        ok: false,
        reason: 'quota_breaker_failover',
        handoff_eligible: Boolean(sameHost && sameWorkspace && validMode),
        isHot,
        from_cli: refCli,
        to_cli: targetCli,
        from_model: ref.model || targetModel,
        to_model: targetModel,
      };
    }
    if (prior?.gateway && target.gateway && prior.gateway !== target.gateway) return { ok: false, reason: 'gateway_changed' };
  }

  if (!isHot) return { ok: false, reason: 'cold_ttl_expired' };

  const nativeId = nativeSessionId(prior) || nativeSessionId(candidate);
  const canNativeFork = Boolean(
    nativeId
    && runtimeCapabilities({ cli: ref.cli || target?.cli || 'codex', ...prior }).fork === true,
  );
  const hasSummaryCheckpoint = Boolean(
    prior
    || candidate.progress?.partial_evidence
    || candidate.progress?.last_message
    || candidate.error
    || (Array.isArray(candidate.result?.commands) && candidate.result.commands.length),
  );

  if (!isRollback) {
    if (!prior || !canNativeFork) return { ok: false, reason: 'native_fork_unavailable' };
    if (prior.mode && prior.mode !== 'exec') return { ok: false, reason: 'wrong_mode' };
    if (candidate.host_conversation_id && prior.host_conversation_id !== candidate.host_conversation_id) {
      return { ok: false, reason: 'host_mismatch' };
    }
  } else if (!canNativeFork && !hasSummaryCheckpoint) {
    return { ok: false, reason: 'no_rollback_checkpoint' };
  }

  const ctxTokens = estimateSessionContextTokens(prior, candidate, sessionsDir) ?? 0;
  if (ctxTokens >= hardContextLimit && !isRollback) {
    return { ok: false, reason: 'hard_context_limit_exceeded' };
  }

  return {
    ok: true,
    isRollback,
    canNativeFork,
    isHot,
    contextTokens: ctxTokens,
    checkpointType: isRollback
      ? (candidate.state === 'interrupted' ? 'interrupt_rollback' : 'failure_rollback')
      : null,
  };
}

function resolveQuotaFailoverCandidate({ baseModel, baseTier, target, cfg, sharedBreaker, explicitModel }) {
  if (explicitModel || !baseModel || !sharedBreaker?.isOpen?.(modelBreakerKey(baseModel))) return null;
  const baseSnap = sharedBreaker.snapshot?.(modelBreakerKey(baseModel));
  if (baseSnap?.reason !== 'quota_limit') return null;
  const isAccountQuotaOpen = isAccountLevelQuotaError(baseSnap.lastError);
  const excluded = resolveExcludedTokens(cfg || {});
  const defaultCli = String(cfg?.execution?.default_cli || 'auto').trim().toLowerCase();
  const tierFallbacks = Array.isArray(cfg?.tiers?.[baseTier]?.fallback_models) ? cfg.tiers[baseTier].fallback_models : [];
  const targetFallbacks = Array.isArray(target?.fallbackModels) ? target.fallbackModels : [];
  const sonnetModel = String(cfg?.tiers?.sonnet?.exec_model || cfg?.tiers?.sonnet?.consult_model || '').trim();
  const rawList = [...targetFallbacks, ...tierFallbacks, sonnetModel];
  const seen = new Set([baseModel]);
  for (const item of rawList) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    if (!isPairingModelId(clean)) continue;
    if (excluded.some((tok) => clean.toLowerCase().includes(tok))) continue;
    if (isAccountQuotaOpen && sharesSubscriptionQuotaPool(baseModel, clean)) continue;
    if (sharedBreaker.isOpen(modelBreakerKey(clean))) continue;
    if (defaultCli === 'codex' && !isCodexModelId(clean)) continue;
    const toCli = preferredRunnerForModel(clean, { cfg }) || target?.cli || 'codex';
    if (defaultCli !== 'auto' && toCli !== defaultCli) continue;
    return {
      from_model: baseModel,
      to_model: clean,
      from_cli: target?.cli || preferredRunnerForModel(baseModel, { cfg }) || 'codex',
      to_cli: toCli,
      to_tier: baseTier,
      reason: 'quota_breaker_failover',
    };
  }
  return null;
}

function buildPortableHandoffRecommendation({
  reason,
  fromCli,
  toCli,
  fromModel,
  toModel,
  prior,
  candidate,
  cwd,
  sessionsDir,
}) {
  const handoffCwd = cwd || candidate?.cwd || prior?.cwd || '';
  const hasDiskCwd = Boolean(handoffCwd && existsSync(handoffCwd));
  const sessionId = candidate?.session_id || prior?.session_id || null;
  const swarmId = candidate?.swarm_id || prior?.swarm_id || null;

  let packet = null;
  let validation = null;
  if (sessionsDir && (hasDiskCwd || sessionId || swarmId)) {
    const loaded = loadLatestHandoffPacket(sessionsDir, {
      ...(hasDiskCwd ? { cwd: handoffCwd } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(swarmId ? { swarmId } : {}),
      fallbackToRepo: Boolean(hasDiskCwd),
    });
    if (loaded) {
      const checked = validateHandoffPacket(loaded, hasDiskCwd ? handoffCwd : null);
      if (checked.usable) {
        packet = loaded;
        validation = checked;
      }
    }
  }

  if (!packet && !prior && !candidate) return null;
  if (!packet) {
    const turns = Array.isArray(prior?.turns) ? prior.turns : [];
    const goals = turns.map((t) => extractUserGoalText(t)).filter(Boolean);
    const priorGoal = goals.at(-1) || String(candidate?.goal || '').trim();
    const touchedSet = new Set();
    for (const list of [
      candidate?.changed_files,
      candidate?.result?.changed_files,
      candidate?.progress?.touched_files,
      candidate?.result?.touched_files,
      ...turns.map((t) => t?.changed_files),
      ...turns.map((t) => t?.touched_files),
    ]) {
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file === 'string' && file.trim()) touchedSet.add(file.trim());
      }
    }
    const rawCmds = [
      ...(Array.isArray(candidate?.result?.commands) ? candidate.result.commands : []),
      ...(Array.isArray(candidate?.progress?.recent_commands) ? candidate.progress.recent_commands : []),
      ...turns.flatMap((t) => (Array.isArray(t?.commands) ? t.commands : [])),
    ];
    let lastAssistant = '';
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const found = extractAssistantFinding(turns[i]);
      if (found) {
        lastAssistant = found;
        break;
      }
    }
    if (!lastAssistant) {
      lastAssistant = stripVerboseBodies(String(candidate?.progress?.last_message || candidate?.result?.text || ''));
    }
    const keyDecisions = [];
    if (lastAssistant) {
      for (const line of lastAssistant.split(/\r?\n/)) {
        const clean = line.trim().replace(/^[-*•]\s*/, '');
        if (/\b(?:decision|root cause|diagnosis|finding|chose|fixed)\b\s*[:—-]/i.test(clean)) {
          keyDecisions.push(clean);
        }
        if (keyDecisions.length >= 4) break;
      }
    }
    const openRisks = [];
    if (typeof candidate?.error === 'string' && candidate.error.trim()) {
      openRisks.push(`Prior run error: ${candidate.error.trim()}`);
    }
    if (reason === 'quota_breaker_failover') {
      openRisks.push(`Quota failover from ${fromModel || fromCli} to ${toModel || toCli}; avoid repeating completed discovery.`);
    }
    if (!priorGoal && !touchedSet.size && !rawCmds.length && !lastAssistant && !openRisks.length) {
      return null;
    }
    packet = createHandoffPacket({
      ...(hasDiskCwd ? { cwd: handoffCwd } : { repo_key: handoffCwd || sessionId || 'workspace' }),
      session_id: sessionId,
      swarm_id: swarmId,
      from_cli: fromCli || prior?.cli || candidate?.cli || null,
      from_model: fromModel || prior?.model || candidate?.model || null,
      goal: priorGoal,
      touched_files: [...touchedSet],
      verified_commands: rawCmds,
      key_decisions: keyDecisions,
      open_risks: openRisks,
      summary: lastAssistant,
    }, { maxBytes: DEFAULT_MAX_PACKET_BYTES });
    validation = validateHandoffPacket(packet, hasDiskCwd ? handoffCwd : null);
  }

  const prompt = renderHandoffPacketPrompt(packet, validation, { maxBytes: DEFAULT_MAX_PACKET_BYTES });
  if (!prompt) return null;

  return {
    recommended: true,
    mode: 'portable_packet',
    reason,
    from_cli: fromCli || packet.from_cli || null,
    to_cli: toCli || null,
    from_model: fromModel || packet.from_model || null,
    to_model: toModel || null,
    source_run_id: candidate?.run_id || null,
    source_session_id: sessionId,
    packet,
    validation,
    prompt,
  };
}

// Compatibility for older callers and telemetry. Session scoring is entirely local.
export async function classifyWithUtilityModel() {
  return { enabled: false, used: false, fallback: false, model: null, latency_ms: null, hint: null };
}

export function scoreEconomistActions(input = /** @type {Record<string, any>} */ ({})) {
  const {
    goal = '',
    context = '',
    constraints = '',
    cwd = '',
    workspace = 'inherit',
    workSplit = 'balanced',
    allowUpgrade = true,
    explicitSessionId = false,
    explicitFresh = false,
    explicitTier = false,
    explicitFamily = false,
    explicitModel = false,
    fileCount = 0,
    target = null,
    candidates = [],
    priorsBySession = null,
    cfg = {},
    sessionsDir = '',
    nowMs = Date.now(),
    hasWarmCard = false,
    sharedBreaker = null,
  } = input;

  const ecoCfg = getEconomistConfig(cfg);
  const warmTtlMs = ecoCfg.warm_ttl_sec * 1000;
  const compactThreshold = ecoCfg.compact_threshold_tokens;
  const hardContextLimit = ecoCfg.hard_context_limit;
  const alphaCache = ecoCfg.cache_read_discount;

  const baseTier = String(target?.tier || (typeof explicitTier === 'string' && explicitTier)
    || cfg?.routing_policy?.default_tier || 'sonnet').trim().toLowerCase();
  const tierConfig = cfg?.tiers?.[baseTier];
  const baseModel = String(target?.execModel || target?.model || (typeof explicitModel === 'string' && explicitModel)
    || tierConfig?.exec_model || tierConfig?.consult_model || 'codex/gpt-6.2-sol').trim();
  const baseEffort = String(target?.effort || (typeof input.explicitEffort === 'string' && input.explicitEffort)
    || tierConfig?.reasoning_effort || 'medium').trim().toLowerCase();

  const cm = modelUnitCost(baseModel);
  const ee = effortMultiplier(baseEffort);
  const oEstBase = BASE_OUTPUT_TOKENS;
  const promptBytes = Buffer.byteLength(`${goal}\n${context}\n${constraints}`, 'utf8');
  const deltaNew = Math.max(1000, Math.ceil(promptBytes / 4) + (Number(fileCount) || 0) * 600);

  const sortedCandidates = [...(Array.isArray(candidates) ? candidates : [])]
    .sort((a, b) => candidateTimestampMs(b) - candidateTimestampMs(a));
  const matchingCandidates = sortedCandidates.filter((c) => {
    if (target?.cli && c?.cli && c.cli !== target.cli) return false;
    if (baseModel && c?.model && c.model !== baseModel) return false;
    const p = getPriorFromStore(priorsBySession, c?.session_id);
    if (target?.cli && p?.cli && p.cli !== target.cli) return false;
    if (baseModel && p?.model && p.model !== baseModel) return false;
    return true;
  });
  const latestCandidate = matchingCandidates[0] || sortedCandidates[0] || null;
  const latestFinished = matchingCandidates.find((c) => c?.state === 'finished')
    || sortedCandidates.find((c) => c?.state === 'finished')
    || null;
  let explicitPrior = null;
  if (explicitSessionId && !explicitFresh) {
    if (typeof explicitSessionId === 'string') {
      explicitPrior = getPriorFromStore(priorsBySession, explicitSessionId);
    }
    if (!explicitPrior && priorsBySession) {
      explicitPrior = priorsBySession instanceof Map
        ? priorsBySession.values().next().value || null
        : Object.values(priorsBySession)[0] || null;
    }
  }
  const latestPrior = (latestCandidate ? getPriorFromStore(priorsBySession, latestCandidate.session_id) : null) || explicitPrior;
  const finishedPrior = (latestFinished ? getPriorFromStore(priorsBySession, latestFinished.session_id) : null) || explicitPrior;

  const baselineDecision = evaluateSessionLifecycle({
    prior: finishedPrior,
    candidate: latestFinished,
    target,
    explicitSessionId: Boolean(explicitSessionId && !explicitFresh),
    explicitFresh: Boolean(explicitFresh),
    workspace,
    workSplit,
    allowUpgrade,
    sessionsDir,
    nowMs,
  });

  const quotaFailover = resolveQuotaFailoverCandidate({
    baseModel,
    baseTier,
    target,
    cfg,
    sharedBreaker,
    explicitModel: explicitModel || explicitFamily || explicitTier || input.explicitEffort,
  });
  // A pinned or unavailable fallback must not turn warm reuse into a quota handoff.
  const lifecycleBreaker = quotaFailover ? sharedBreaker : null;
  let crossRuntimeSignal = quotaFailover
    ? {
        reason: 'quota_breaker_failover',
        from_cli: latestPrior?.cli || latestCandidate?.cli || quotaFailover.from_cli,
        to_cli: quotaFailover.to_cli,
        from_model: latestPrior?.model || latestCandidate?.model || quotaFailover.from_model,
        to_model: quotaFailover.to_model,
        to_tier: quotaFailover.to_tier,
        prior: latestPrior,
        candidate: latestCandidate,
      }
    : null;

  // 1. Evaluate `continue`
  let continueCandidate = { action: 'continue', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'no_candidate' };
  let continueRunId = null;
  let continuePriorTokens = 0;
  if (explicitFresh) {
    continueCandidate.reason = 'explicit_fresh';
  } else if (explicitSessionId) {
    const resumePrior = latestPrior || finishedPrior || explicitPrior;
    const resumeCandidate = latestCandidate || latestFinished || null;
    const kPrior = estimateSessionContextTokens(resumePrior, resumeCandidate, sessionsDir) ?? 0;
    const tsMs = resumeCandidate
      ? candidateTimestampMs(resumeCandidate)
      : Date.parse(resumePrior?.updated_at || '');
    const isHotResume = baselineDecision.est_cache_hot || Boolean(Number.isFinite(tsMs) && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
    const hHot = isHotResume ? extractPriorCacheHitRatio(resumePrior, resumeCandidate) : 0;
    const cost = cm * ee * ((alphaCache * hHot + (1 - hHot)) * kPrior + deltaNew + BETA_OUT * oEstBase)
      + Math.max(0, kPrior - compactThreshold) * 0.25 * cm;
    continueCandidate = { action: 'continue', feasible: true, est_cost: Math.round(cost), model: baseModel, effort: baseEffort, reason: baselineDecision.reason };
    continueRunId = resumeCandidate?.run_id || Object.values(resumePrior?.turn_details || {}).at(-1)?.run_id || null;
    continuePriorTokens = kPrior;
  } else if (latestCandidate && latestCandidate.state === 'finished') {
    const compat = checkWarmCompatibility(latestPrior, latestCandidate, target, {
      workspace, workSplit, allowUpgrade, warmTtlMs, hardContextLimit, sessionsDir, nowMs, sharedBreaker: lifecycleBreaker,
    });
    if (compat.ok) {
      const hHot = extractPriorCacheHitRatio(latestPrior, latestCandidate);
      const kPrior = compat.contextTokens;
      const cost = cm * ee * ((alphaCache * hHot + (1 - hHot)) * kPrior + deltaNew + BETA_OUT * oEstBase)
        + Math.max(0, kPrior - compactThreshold) * 0.25 * cm;
      const upgraded = latestPrior?.access === 'inspect' && target?.access === 'change';
      continueCandidate = {
        action: 'continue',
        feasible: true,
        est_cost: Math.round(cost),
        model: baseModel,
        effort: baseEffort,
        reason: upgraded ? 'warm_inspect_to_change_continue' : 'warm_reuse',
      };
      continueRunId = latestCandidate.run_id;
      continuePriorTokens = kPrior;
    } else {
      continueCandidate.reason = compat.reason;
      if (!crossRuntimeSignal && compat.handoff_eligible) {
        crossRuntimeSignal = {
          reason: compat.reason,
          from_cli: compat.from_cli,
          to_cli: compat.to_cli,
          from_model: compat.from_model,
          to_model: compat.to_model || baseModel,
          to_tier: baseTier,
          prior: latestPrior,
          candidate: latestCandidate,
        };
      }
    }
  } else if (latestCandidate) {
    continueCandidate.reason = `latest_state_${latestCandidate.state || 'unknown'}`;
  }

  // 2. Evaluate `fork` (`fork-from-checkpoint`)
  let forkCandidateMeta = /** @type {Record<string, any>} */ ({ action: 'fork', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'no_checkpoint' });
  let forkRunId = null;
  let forkCheckpointType = null;
  let forkTargetCandidate = null;
  let forkTargetPrior = null;
  let forkNeedsSummaryCarryover = false;
  let forkSelectedTier = baseTier;

  if (explicitFresh) {
    forkCandidateMeta.reason = 'explicit_fresh';
  } else if (!explicitSessionId && latestCandidate) {
    let picked = latestCandidate;
    let pickedPrior = latestPrior;
    let compat = checkForkCompatibility(pickedPrior, picked, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs, sharedBreaker: lifecycleBreaker });

    // If latest failed/interrupted has no checkpoint, fall back to latest clean finished checkpoint if available
    if (!compat.ok && picked.state !== 'finished' && latestFinished) {
      const cleanCompat = checkForkCompatibility(finishedPrior, latestFinished, target, { warmTtlMs, hardContextLimit, sessionsDir, nowMs, sharedBreaker: lifecycleBreaker });
      if (cleanCompat.ok) {
        picked = latestFinished;
        pickedPrior = finishedPrior;
        compat = cleanCompat;
      }
    }

    if (compat.ok) {
      const hHot = compat.isHot ? extractPriorCacheHitRatio(pickedPrior, picked) : 0;
      const hFork = (compat.canNativeFork && compat.isHot) ? 0.85 * hHot : 0;
      const kCkpt = compat.canNativeFork
        ? compat.contextTokens
        : Math.min(compat.contextTokens > 0 ? compat.contextTokens * 0.18 : 1500, 4000);
      const pForkOverhead = 800 * cm;
      const pReexplore = (hasWarmCard ? 2000 : 6000) * cm;
      const salvageCredit = compat.isRollback ? pReexplore : 0;
      const rawCost = cm * ee * ((alphaCache * hFork + (1 - hFork)) * kCkpt + deltaNew + BETA_OUT * oEstBase)
        + pForkOverhead - salvageCredit;
      const cost = Math.max(0, Math.round(rawCost));

      forkCheckpointType = compat.checkpointType || (workspace === 'share' ? 'worktree_fork' : 'warm_fork');
      forkRunId = picked.run_id;
      forkTargetCandidate = picked;
      forkTargetPrior = pickedPrior;
      forkNeedsSummaryCarryover = !compat.canNativeFork || compat.isRollback;
      forkCandidateMeta = {
        action: 'fork',
        feasible: true,
        est_cost: cost,
        model: baseModel,
        effort: baseEffort,
        reason: forkCheckpointType,
      };
    } else {
      forkCandidateMeta.reason = compat.reason;
      if (!crossRuntimeSignal && compat.handoff_eligible) {
        crossRuntimeSignal = {
          reason: compat.reason,
          from_cli: compat.from_cli,
          to_cli: compat.to_cli,
          from_model: compat.from_model,
          to_model: compat.to_model || baseModel,
          to_tier: baseTier,
          prior: pickedPrior,
          candidate: picked,
        };
      }
    }
  }

  // 2b. Portable Cross-CLI / Cross-Model / Quota-Failover Handoff Envelope
  let portableHandoff = null;
  if (!explicitFresh && !explicitSessionId && crossRuntimeSignal) {
    portableHandoff = buildPortableHandoffRecommendation({
      reason: crossRuntimeSignal.reason,
      fromCli: crossRuntimeSignal.from_cli,
      toCli: crossRuntimeSignal.to_cli,
      fromModel: crossRuntimeSignal.from_model,
      toModel: crossRuntimeSignal.to_model,
      prior: crossRuntimeSignal.prior,
      candidate: crossRuntimeSignal.candidate,
      cwd,
      sessionsDir,
    });
    if (portableHandoff && !forkCandidateMeta.feasible) {
      const handoffModel = crossRuntimeSignal.to_model || baseModel;
      const handoffEffort = baseEffort;
      const cmTarget = modelUnitCost(handoffModel);
      const eeTarget = effortMultiplier(handoffEffort);
      const kPacket = Math.min(2000, Math.max(400, Math.ceil(Buffer.byteLength(portableHandoff.prompt, 'utf8') / 4)));
      const cost = Math.round(cmTarget * eeTarget * (kPacket + deltaNew + BETA_OUT * oEstBase) + 800 * cmTarget);
      forkCheckpointType = 'portable_handoff';
      forkRunId = portableHandoff.source_run_id;
      forkTargetCandidate = crossRuntimeSignal.candidate;
      forkTargetPrior = crossRuntimeSignal.prior;
      forkNeedsSummaryCarryover = false;
      forkSelectedTier = crossRuntimeSignal.to_tier || baseTier;
      forkCandidateMeta = {
        action: 'fork',
        feasible: true,
        est_cost: cost,
        model: handoffModel,
        effort: handoffEffort,
        reason: `portable_handoff_${portableHandoff.reason}`,
        handoff_mode: 'portable_packet',
      };
    }
  }

  // 3. Evaluate `compact` (Observation-Masking / Context Compaction)
  let compactCandidateMeta = { action: 'compact', feasible: false, est_cost: Infinity, model: baseModel, effort: baseEffort, reason: 'compact_not_needed' };
  let compactRunId = null;
  let compactTargetCandidate = null;
  let compactTargetPrior = null;
  let compactPriorTokens = 0;

  if (explicitFresh) {
    compactCandidateMeta.reason = 'explicit_fresh';
  } else if (!explicitSessionId && latestCandidate && latestPrior) {
    const kPrior = estimateSessionContextTokens(latestPrior, latestCandidate, sessionsDir) ?? 0;
    const tsMs = candidateTimestampMs(latestCandidate);
    const isHot = Boolean(tsMs && nowMs >= tsMs && nowMs - tsMs <= warmTtlMs);
    const turnCount = Array.isArray(latestPrior.turns) ? latestPrior.turns.length : Object.keys(latestPrior.turn_details || {}).length;
    const sameWorkspace = !latestPrior.cwd || !latestCandidate.cwd || samePath(latestPrior.cwd, latestCandidate.cwd);
    const sameHost = !latestCandidate.host_conversation_id || latestPrior.host_conversation_id === latestCandidate.host_conversation_id;

    const compactTrigger = (isHot ? kPrior > compactThreshold : kPrior >= compactThreshold)
      || (!isHot && kPrior >= 20_000)
      || (!continueCandidate.feasible && turnCount >= 4 && kPrior >= 30_000);
    if (sameWorkspace && sameHost && compactTrigger) {
      const kMasked = Math.min(kPrior * 0.18, 6000);
      const pCompactLoss = 1200 * cm;
      const cost = Math.round(cm * ee * (kMasked + deltaNew + BETA_OUT * oEstBase) + pCompactLoss);
      compactRunId = latestCandidate.run_id;
      compactTargetCandidate = latestCandidate;
      compactTargetPrior = latestPrior;
      compactPriorTokens = kPrior;
      compactCandidateMeta = {
        action: 'compact',
        feasible: true,
        est_cost: cost,
        model: baseModel,
        effort: baseEffort,
        reason: kPrior >= compactThreshold ? 'context_above_compact_threshold' : (!isHot ? 'cold_session_compaction' : 'multi_turn_compaction'),
      };
    }
  }

  // Compare the cost of starting over on the resolved route. Only quota can change the model.
  const warmContinueActive = continueCandidate.feasible && continuePriorTokens <= compactThreshold;
  const warmPriorTokens = warmContinueActive
    ? continuePriorTokens
    : (compactCandidateMeta.feasible ? compactPriorTokens : 0);
  const freshModel = quotaFailover?.to_model || baseModel;
  const reexplore = hasWarmCard ? 2000 : Math.max(6000, Math.round(warmPriorTokens * 0.25));
  const freshTokens = ee * (K_BASE_FRESH + deltaNew + BETA_OUT * oEstBase);
  const freshCandidateMeta = {
    action: 'fresh',
    feasible: true,
    est_cost: Math.round(modelUnitCost(freshModel) * (freshTokens + reexplore)),
    model: freshModel,
    effort: baseEffort,
    reason: quotaFailover?.reason || (explicitFresh ? 'explicit_fresh' : 'fresh_baseline'),
  };

  const candidatesList = [continueCandidate, forkCandidateMeta, compactCandidateMeta, freshCandidateMeta];
  const baselineFreshCost = Math.round(cm * (freshTokens + (hasWarmCard ? 2000 : 6000)));

  let winner;
  if (explicitFresh) {
    winner = freshCandidateMeta;
  } else if (explicitSessionId) {
    winner = continueCandidate;
  } else {
    const feasible = candidatesList.filter((c) => c.feasible);
    feasible.sort((a, b) => {
      if (a.est_cost !== b.est_cost) return a.est_cost - b.est_cost;
      return ACTION_TIE_ORDER[a.action] - ACTION_TIE_ORDER[b.action];
    });
    winner = feasible[0] || freshCandidateMeta;
  }

  let checkpointRunId = null;
  let checkpointType = null;
  let maskedCarryover = null;
  let selectedTier = baseTier;

  if (winner.action === 'continue') {
    checkpointRunId = continueRunId;
    checkpointType = 'warm_continue';
  } else if (winner.action === 'fork') {
    checkpointRunId = forkRunId;
    checkpointType = forkCheckpointType;
    selectedTier = forkSelectedTier;
    if (forkCheckpointType === 'portable_handoff' && portableHandoff?.prompt) {
      maskedCarryover = portableHandoff.prompt;
    } else if (forkNeedsSummaryCarryover) {
      const turns = Array.isArray(forkTargetPrior?.turns) ? forkTargetPrior.turns : [];
      const cmds = Array.isArray(forkTargetCandidate?.result?.commands)
        ? forkTargetCandidate.result.commands
        : (forkTargetCandidate?.progress?.recent_commands || []);
      const masked = applyObservationMasking(turns, cmds, {
        maxBytes: 4096,
        changedFiles: forkTargetCandidate?.changed_files || forkTargetCandidate?.result?.changed_files,
        touchedFiles: forkTargetCandidate?.progress?.touched_files || forkTargetCandidate?.result?.touched_files,
        lastMessage: forkTargetCandidate?.progress?.last_message || forkTargetCandidate?.result?.text,
        error: forkTargetCandidate?.error,
      });
      if (masked) maskedCarryover = masked;
    }
  } else if (winner.action === 'compact') {
    checkpointRunId = compactRunId;
    checkpointType = 'observation_masked_compact';
    const turns = Array.isArray(compactTargetPrior?.turns) ? compactTargetPrior.turns : [];
    const cmds = Array.isArray(compactTargetCandidate?.result?.commands)
      ? compactTargetCandidate.result.commands
      : (compactTargetCandidate?.progress?.recent_commands || []);
    const masked = applyObservationMasking(turns, cmds, {
      maxBytes: 4096,
      changedFiles: compactTargetCandidate?.changed_files || compactTargetCandidate?.result?.changed_files,
      touchedFiles: compactTargetCandidate?.progress?.touched_files || compactTargetCandidate?.result?.touched_files,
      lastMessage: compactTargetCandidate?.progress?.last_message || compactTargetCandidate?.result?.text,
      error: compactTargetCandidate?.error,
    });
    maskedCarryover = portableHandoff?.prompt || masked || '## Compacted Session Carryover\nPrior context exceeded threshold; starting clean thread.';
  } else {
    if (portableHandoff?.prompt) {
      maskedCarryover = portableHandoff.prompt;
    }
  }

  const handoffMode = portableHandoff ? 'portable_packet' : null;

  const estSavingsTokens = Math.max(0, baselineFreshCost - winner.est_cost);
  const estSavingsRatio = baselineFreshCost > 0
    ? Number((estSavingsTokens / baselineFreshCost).toFixed(4))
    : 0;
  const estCostUsd = estimateWeightedTokensUsd(winner.est_cost, baseModel, cfg);
  const estSavingsUsd = estimateWeightedTokensUsd(estSavingsTokens, baseModel, cfg);

  return {
    chosen_action: winner.action,
    applied_action: winner.action,
    reason: winner.reason,
    selected_model: winner.model,
    selected_effort: winner.effort,
    selected_tier: selectedTier,
    checkpoint_run_id: checkpointRunId,
    checkpoint_type: checkpointType,
    masked_carryover: maskedCarryover,
    handoff_mode: handoffMode,
    handoff_packet: portableHandoff,
    candidates: candidatesList,
    baseline_fresh_cost: baselineFreshCost,
    chosen_est_cost: winner.est_cost,
    est_savings_tokens: estSavingsTokens,
    est_savings_ratio: estSavingsRatio,
    est_cost_usd: estCostUsd,
    est_savings_usd: estSavingsUsd,
    baseline_decision: baselineDecision,
  };
}

export async function evaluateEconomist(input = /** @type {Record<string, any>} */ ({}), deps = /** @type {Record<string, any>} */ ({})) {
  const cfg = input?.cfg || {};
  const ecoCfg = getEconomistConfig(cfg);
  const mode = ecoCfg.enabled === false ? 'off' : ecoCfg.mode;
  const nowMs = Number.isFinite(deps?.nowMs) ? deps.nowMs : (Number.isFinite(input?.nowMs) ? input.nowMs : Date.now());
  const sharedBreaker = input?.sharedBreaker || (input?.sessionsDir ? getSharedBreaker(input.sessionsDir) : null);

  const classifier = await classifyWithUtilityModel();
  const scored = scoreEconomistActions({ ...input, nowMs, sharedBreaker });
  const baseAction = scored.baseline_decision?.action || 'fresh';
  const baseModel = String(input?.target?.execModel || input?.target?.model || scored.selected_model).trim();
  const baseEffort = scored.selected_effort;
  const baseTier = scored.selected_tier;

  if (mode === 'off') {
    return {
      mode: 'off',
      chosen_action: baseAction,
      applied_action: baseAction,
      reason: 'economist_disabled',
      selected_model: baseModel,
      selected_effort: baseEffort,
      selected_tier: baseTier,
      checkpoint_run_id: baseAction === 'fresh' ? null : (scored.baseline_decision?.prior_run_id || null),
      checkpoint_type: null,
      masked_carryover: null,
      handoff_mode: null,
      handoff_packet: null,
      candidates: scored.candidates,
      baseline_fresh_cost: scored.baseline_fresh_cost,
      chosen_est_cost: scored.baseline_fresh_cost,
      est_savings_tokens: 0,
      est_savings_ratio: 0,
      est_cost_usd: estimateWeightedTokensUsd(scored.baseline_fresh_cost, baseModel, cfg),
      est_savings_usd: 0,
      classifier,
    };
  }

  const isShadow = mode === 'shadow';
  const appliedAction = isShadow ? baseAction : scored.chosen_action;

  return {
    mode,
    chosen_action: scored.chosen_action,
    applied_action: appliedAction,
    reason: scored.reason,
    selected_model: isShadow ? baseModel : scored.selected_model,
    selected_effort: isShadow ? baseEffort : scored.selected_effort,
    selected_tier: isShadow ? baseTier : scored.selected_tier,
    checkpoint_run_id: scored.checkpoint_run_id,
    checkpoint_type: scored.checkpoint_type,
    masked_carryover: isShadow ? null : scored.masked_carryover,
    handoff_mode: scored.handoff_mode,
    handoff_packet: scored.handoff_packet,
    candidates: scored.candidates,
    baseline_fresh_cost: scored.baseline_fresh_cost,
    chosen_est_cost: scored.chosen_est_cost,
    est_savings_tokens: scored.est_savings_tokens,
    est_savings_ratio: scored.est_savings_ratio,
    est_cost_usd: isShadow ? estimateWeightedTokensUsd(scored.baseline_fresh_cost, baseModel, cfg) : scored.est_cost_usd,
    est_savings_usd: scored.est_savings_usd,
    classifier,
  };
}
