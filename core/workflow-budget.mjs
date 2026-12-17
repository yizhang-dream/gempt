import { randomUUID } from 'node:crypto';
import { createHandoffPacket, saveHandoffPacket } from './handoff-packet.mjs';
import { estimateUsageCostUsd, resolveModelPricing, roundUsd } from './pricing.mjs';
import { normalizeUsage } from './token-usage.mjs';

export const DEFAULT_SOFT_THRESHOLD_RATIO = 0.8;
const MIN_SOFT_THRESHOLD_RATIO = 0.0001;
const MAX_SOFT_THRESHOLD_RATIO = 0.9999;

export class WorkflowBudgetExhaustedError extends Error {
  constructor(message, {
    budget_summary = null,
    handoff_packet = null,
    handoff_packet_path = null,
    blocked_step = null,
  } = /** @type {Record<string, any>} */ ({})) {
    super(message || 'Workflow budget exhausted.');
    this.name = 'WorkflowBudgetExhaustedError';
    this.code = 'WORKFLOW_BUDGET_EXHAUSTED';
    this.budget_summary = budget_summary;
    this.handoff_packet = handoff_packet;
    this.handoff_packet_path = handoff_packet_path;
    this.blocked_step = blocked_step;
  }
}

function parsePositiveBudget(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid ${fieldName}: expected a finite number > 0.`);
  }
  return num;
}

export function clampSoftThresholdRatio(raw, fallback = DEFAULT_SOFT_THRESHOLD_RATIO) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error('Invalid soft_threshold_ratio: expected a finite number in (0, 1).');
  }
  return Math.min(MAX_SOFT_THRESHOLD_RATIO, Math.max(MIN_SOFT_THRESHOLD_RATIO, num));
}

export function normalizeWorkflowBudgetOptions(input = /** @type {Record<string, any>} */ ({}), configDefaults = /** @type {Record<string, any>} */ ({})) {
  const nested = input?.budget && typeof input.budget === 'object' && !Array.isArray(input.budget)
    ? input.budget
    : {};
  const nestedArgs = input?.args && typeof input.args === 'object' && !Array.isArray(input.args)
    ? input.args
    : {};
  const nestedArgsBudget = nestedArgs.budget && typeof nestedArgs.budget === 'object' && !Array.isArray(nestedArgs.budget)
    ? nestedArgs.budget
    : {};
  const rawUsd = input?.budget_usd ?? nested.budget_usd ?? nested.usd
    ?? nestedArgs.budget_usd ?? nestedArgsBudget.budget_usd ?? nestedArgsBudget.usd
    ?? configDefaults?.budget_usd;
  const rawTokens = input?.budget_tokens ?? nested.budget_tokens ?? nested.tokens
    ?? nestedArgs.budget_tokens ?? nestedArgsBudget.budget_tokens ?? nestedArgsBudget.tokens
    ?? configDefaults?.budget_tokens;
  const rawSoft = input?.soft_threshold_ratio ?? nested.soft_threshold_ratio
    ?? nestedArgs.soft_threshold_ratio ?? nestedArgsBudget.soft_threshold_ratio
    ?? configDefaults?.soft_threshold_ratio;
  const budget_usd = parsePositiveBudget(rawUsd, 'budget_usd');
  const rawTokensVal = parsePositiveBudget(rawTokens, 'budget_tokens');
  const budget_tokens = rawTokensVal === null ? null : Math.trunc(rawTokensVal);
  if (budget_tokens !== null && budget_tokens <= 0) {
    throw new Error('Invalid budget_tokens: expected a finite number > 0.');
  }
  const soft_threshold_ratio = clampSoftThresholdRatio(rawSoft, DEFAULT_SOFT_THRESHOLD_RATIO);
  return { budget_usd, budget_tokens, soft_threshold_ratio };
}

/**
 * Assess real token usage & pricing honestly.
 * Never silently folds missing usage or unknown/fallback model pricing into $0.00 / 0.
 */
export function assessStepUsageAndCost({
  usage = null,
  model = null,
  cli = null,
  cost_usd = undefined,
  pricingConfig = null,
} = /** @type {Record<string, any>} */ ({})) {
  const normalized = usage && typeof usage === 'object' && !Array.isArray(usage)
    ? normalizeUsage(usage)
    : null;
  const hasInput = Boolean(normalized && Number.isSafeInteger(normalized.input_tokens));
  const hasOutput = Boolean(normalized && Number.isSafeInteger(normalized.output_tokens));
  const hasTotal = Boolean(normalized && Number.isSafeInteger(normalized.total_tokens));
  const usage_known = Boolean(hasInput || hasOutput || hasTotal);

  const input_tokens = hasInput ? normalized.input_tokens : 0;
  const cached_input_tokens = usage_known ? Math.min(input_tokens, normalized?.cached_input_tokens ?? 0) : 0;
  const fresh_input_tokens = usage_known ? Math.max(0, input_tokens - cached_input_tokens) : 0;
  const output_tokens = hasOutput ? normalized.output_tokens : 0;
  const total_tokens = usage_known
    ? ((hasInput || hasOutput) ? (input_tokens + output_tokens) : normalized.total_tokens)
    : null;

  const explicitCostValid = typeof cost_usd === 'number' && Number.isFinite(cost_usd) && cost_usd >= 0;
  const modelId = typeof model === 'string' ? model.trim() : '';

  let cost_known = false;
  let settled_usd = null;
  let unknown_reason = null;

  if (!usage_known) {
    if (explicitCostValid && cost_usd > 0) {
      cost_known = true;
      settled_usd = roundUsd(cost_usd);
    }
    unknown_reason = 'missing_usage';
  } else if (explicitCostValid) {
    cost_known = true;
    settled_usd = roundUsd(cost_usd);
  } else if (modelId) {
    const pricing = resolveModelPricing(modelId, pricingConfig);
    if (pricing.source !== 'fallback') {
      cost_known = true;
      const usageForPrice = (hasInput || hasOutput)
        ? normalized
        : { input_tokens: total_tokens ?? 0, output_tokens: 0 };
      settled_usd = roundUsd(estimateUsageCostUsd(usageForPrice, modelId, pricingConfig));
    } else {
      unknown_reason = 'unknown_pricing';
    }
  } else {
    unknown_reason = 'unknown_pricing';
  }

  return {
    usage_known,
    cost_known,
    unknown_reason,
    normalized_usage: usage_known ? normalized : null,
    fresh_input_tokens,
    cached_input_tokens,
    output_tokens,
    total_tokens,
    cost_usd: settled_usd,
    model: modelId || null,
    cli: typeof cli === 'string' && cli.trim() ? cli.trim() : null,
  };
}

function inferModelForReservation({ model, tier, cli }) {
  if (typeof model === 'string' && model.trim()) return model.trim();
  const cleanTier = String(tier || '').trim().toLowerCase();
  if (cleanTier === 'chore') return 'auto/deepseek-v4.1-flash';
  if (cleanTier === 'fable') return 'codex/gpt-6.2-astra';
  if (cleanTier === 'opus' || cleanTier === 'sonnet') return 'codex/gpt-6.2-sol';
  const cleanCli = String(cli || '').trim().toLowerCase();
  if (cleanCli === 'claude') return 'claude/sonnet';
  if (cleanCli === 'gemini') return 'gemini/gemini-2.5-pro';
  return 'codex/gpt-6.2-sol';
}

export function estimateDispatchReservation({
  kind = 'run',
  prompt = '',
  model = null,
  cli = null,
  tier = null,
  effort = null,
  pricingConfig = null,
  estimateTokens = null,
  estimateUsd = null,
} = /** @type {Record<string, any>} */ ({})) {
  const promptBytes = Buffer.byteLength(String(prompt || ''), 'utf8');
  const promptTokens = Math.max(1, Math.ceil(promptBytes / 4));
  const cleanEffort = String(effort || 'medium').trim().toLowerCase();
  const cleanTier = String(tier || '').trim().toLowerCase();

  let estInput;
  let estOutput;
  if (kind === 'ask') {
    estInput = Math.max(64, promptTokens);
    estOutput = (cleanTier === 'chore' || cleanEffort === 'low' || cleanEffort === 'minimal') ? 128 : 256;
  } else {
    estInput = Math.max(128, promptTokens);
    if (cleanEffort === 'none' || cleanEffort === 'minimal' || cleanEffort === 'low') estOutput = 128;
    else if (cleanEffort === 'high' || cleanEffort === 'xhigh' || cleanEffort === 'max' || cleanEffort === 'ultra') estOutput = 768;
    else estOutput = 384;
  }

  const rawTokens = Number.isFinite(Number(estimateTokens)) && Number(estimateTokens) > 0
    ? Math.trunc(Number(estimateTokens))
    : (estInput + estOutput);

  const modelForPrice = inferModelForReservation({ model, tier, cli });
  const rawUsd = Number.isFinite(Number(estimateUsd)) && Number(estimateUsd) >= 0
    ? roundUsd(Number(estimateUsd))
    : roundUsd(estimateUsageCostUsd({ input_tokens: estInput, cached_input_tokens: 0, output_tokens: estOutput }, modelForPrice, pricingConfig));

  return {
    est_tokens: rawTokens,
    est_usd: rawUsd,
    model_for_estimate: modelForPrice,
  };
}

function computeUsageCoverage({ totalLlmSteps, knownUsageSteps, knownCostSteps, unknownStepsCount }) {
  if (totalLlmSteps === 0 || unknownStepsCount === 0) return 'complete';
  if (knownUsageSteps === 0 && knownCostSteps === 0) return 'unknown';
  return 'partial';
}

export function createWorkflowBudgetTracker({
  workflowId = '',
  description = '',
  cwd = process.cwd(),
  sessionsDir = null,
  hostConversationId = null,
  budget_usd = null,
  budget_tokens = null,
  soft_threshold_ratio = DEFAULT_SOFT_THRESHOLD_RATIO,
  pricingConfig = null,
  getStateSnapshot = null,
  onEvent = null,
  onLog = null,
} = /** @type {Record<string, any>} */ ({})) {
  const configured = budget_usd !== null || budget_tokens !== null;
  let knownTokens = 0;
  let knownUsd = 0;
  let totalLlmSteps = 0;
  let knownUsageSteps = 0;
  let knownCostSteps = 0;
  const unknownUsageSteps = [];
  const activeReservations = new Map(); // reservationId -> { est_tokens, est_usd, step }
  let budgetState = 'ok'; // 'ok' | 'soft_warn' | 'exhausted'
  let warnedSoft = false;
  let emittedExhausted = false;

  function reservedTotals() {
    let tokens = 0;
    let usd = 0;
    for (const r of activeReservations.values()) {
      tokens += r.est_tokens;
      usd += r.est_usd;
    }
    return { reserved_tokens: tokens, reserved_usd: roundUsd(usd) };
  }

  function exceedsHardCap(committedTokens, committedUsd) {
    const reasons = [];
    if (budget_tokens !== null && committedTokens >= budget_tokens) {
      reasons.push(`tokens ${committedTokens}/${budget_tokens}`);
    }
    if (budget_usd !== null && committedUsd >= budget_usd) {
      reasons.push(`usd $${committedUsd.toFixed(4)}/$${budget_usd.toFixed(4)}`);
    }
    return reasons;
  }

  function wouldExceedHardCap(nextTokens, nextUsd) {
    const reasons = [];
    if (budget_tokens !== null && nextTokens > budget_tokens) {
      reasons.push(`projected tokens ${nextTokens} > cap ${budget_tokens}`);
    }
    if (budget_usd !== null && nextUsd > budget_usd) {
      reasons.push(`projected usd $${nextUsd.toFixed(4)} > cap $${budget_usd.toFixed(4)}`);
    }
    return reasons;
  }

  function reachesSoftThreshold(committedTokens, committedUsd) {
    if (!configured) return false;
    const tokenSoft = budget_tokens !== null && committedTokens >= budget_tokens * soft_threshold_ratio;
    const usdSoft = budget_usd !== null && committedUsd >= budget_usd * soft_threshold_ratio;
    return tokenSoft || usdSoft;
  }

  function summary() {
    const { reserved_tokens, reserved_usd } = reservedTotals();
    const committed_tokens = knownTokens + reserved_tokens;
    const committed_usd = roundUsd(knownUsd + reserved_usd);
    const usage_coverage = computeUsageCoverage({
      totalLlmSteps,
      knownUsageSteps,
      knownCostSteps,
      unknownStepsCount: unknownUsageSteps.length,
    });
    const missingUsageCount = unknownUsageSteps.filter((s) => s.reason === 'missing_usage').length;
    return {
      configured,
      budget_usd,
      budget_tokens,
      soft_threshold_ratio,
      budget_state: budgetState,
      budget_pressure: budgetState === 'soft_warn' || budgetState === 'exhausted',
      known_tokens: knownTokens,
      known_usd: roundUsd(knownUsd),
      reserved_tokens,
      reserved_usd,
      committed_tokens,
      committed_usd,
      remaining_tokens: budget_tokens !== null ? Math.max(0, budget_tokens - committed_tokens) : null,
      remaining_usd: budget_usd !== null ? roundUsd(Math.max(0, budget_usd - committed_usd)) : null,
      usage_known: missingUsageCount === 0,
      cost_known: unknownUsageSteps.length === 0,
      usage_coverage,
      unknown_usage_steps: unknownUsageSteps.map((s) => ({ ...s })),
      unknown_usage_step_count: unknownUsageSteps.length,
      total_llm_steps: totalLlmSteps,
      known_usage_steps: knownUsageSteps,
      known_cost_steps: knownCostSteps,
    };
  }

  function markSoftWarn(triggerStep = null) {
    if (budgetState === 'ok') budgetState = 'soft_warn';
    if (!warnedSoft) {
      warnedSoft = true;
      const snap = summary();
      onLog?.(`[budget] soft_warn (>= ${Math.round(soft_threshold_ratio * 100)}%): known_tokens=${snap.known_tokens}, reserved_tokens=${snap.reserved_tokens}, known_usd=$${snap.known_usd.toFixed(4)}, reserved_usd=$${snap.reserved_usd.toFixed(4)}`);
      onEvent?.('workflow_budget_warn', {
        budget_state: 'soft_warn',
        soft_threshold_ratio,
        budget_summary: snap,
        ...(triggerStep ? { step: triggerStep } : {}),
      });
    }
  }

  function buildExhaustedHandoff(blockedStep, reasons) {
    const snap = summary();
    const wfState = typeof getStateSnapshot === 'function' ? getStateSnapshot() : {};
    const snapshotCwd = wfState?.snapshot_cwd || cwd;
    const completedPhases = Array.isArray(wfState?.phases)
      ? wfState.phases.map((p) => `${p.name} (${(p.runs || []).length} run(s))`)
      : [];
    const completedSteps = Array.isArray(wfState?.completed_steps)
      ? wfState.completed_steps
      : [];
    const keyDecisions = [
      ...completedPhases.slice(-6).map((p) => `Phase: ${p}`),
      ...completedSteps.slice(-6).map((s) => `Completed ${s.kind || 'step'} [${s.state || 'finished'}]: ${s.title || s.role || s.step_id}`),
    ];
    const openRisks = [
      'reason: workflow_budget_exhausted',
      `Blocked dispatch (${blockedStep.kind}): ${blockedStep.title || blockedStep.role || blockedStep.step_id} (${reasons.join('; ')})`,
      ...(snap.unknown_usage_step_count > 0
        ? [`${snap.unknown_usage_step_count} step(s) had unknown usage/pricing (usage_coverage=${snap.usage_coverage})`]
        : []),
    ];
    const summaryText = [
      `Workflow stopped at dispatch boundary due to workflow_budget_exhausted (${reasons.join('; ')}).`,
      `Completed ${completedSteps.length} step(s) across ${completedPhases.length} phase(s).`,
      `Known spend: ${snap.known_tokens} tokens / $${snap.known_usd.toFixed(4)} (coverage=${snap.usage_coverage}).`,
    ].join(' ');

    const packet = createHandoffPacket({
      cwd: snapshotCwd,
      goal: description || `Resume workflow ${workflowId}`,
      summary: summaryText,
      key_decisions: keyDecisions,
      open_risks: openRisks,
      from_cli: 'workflow',
      from_worker: blockedStep.role || null,
      host_id: hostConversationId || null,
      run_id: workflowId || null,
      ...(typeof wfState?.diff_stat === 'string' && wfState.diff_stat ? { diff_stat: wfState.diff_stat } : {}),
      ...(Array.isArray(wfState?.touched_files) && wfState.touched_files.length ? { touched_files: wfState.touched_files } : {}),
    });

    // Attach structured budget/workflow resume context while preserving valid handoff schema.
    const compactBudget = {
      budget_state: snap.budget_state,
      budget_usd: snap.budget_usd,
      budget_tokens: snap.budget_tokens,
      soft_threshold_ratio: snap.soft_threshold_ratio,
      known_tokens: snap.known_tokens,
      known_usd: snap.known_usd,
      reserved_tokens: snap.reserved_tokens,
      reserved_usd: snap.reserved_usd,
      usage_coverage: snap.usage_coverage,
      unknown_usage_step_count: snap.unknown_usage_step_count,
    };
    const enrichedPacket = {
      ...packet,
      reason: 'workflow_budget_exhausted',
      workflow_id: workflowId || null,
      completed_phases: completedPhases.slice(-10),
      completed_steps_count: completedSteps.length,
      blocked_step: {
        step_id: blockedStep.step_id || null,
        kind: blockedStep.kind || 'run',
        phase: blockedStep.phase || 'main',
        title: blockedStep.title || null,
      },
      budget_summary: compactBudget,
    };

    const saved = sessionsDir
      ? saveHandoffPacket(sessionsDir, enrichedPacket, { cwd: snapshotCwd })
      : null;

    return {
      packet: saved?.packet || enrichedPacket,
      path: saved?.path || null,
    };
  }

  function applyBudgetPressure(stepSpec) {
    const pinnedModel = Boolean(stepSpec.pinned_model);
    const pinnedTier = Boolean(stepSpec.pinned_tier);
    const pinnedEffort = Boolean(stepSpec.pinned_effort);

    const pinnedRespected = pinnedModel || pinnedTier || pinnedEffort;
    if (pinnedRespected) {
      const pinnedBits = [
        pinnedModel ? `model=${stepSpec.model}` : null,
        pinnedTier ? `tier=${stepSpec.tier}` : null,
        pinnedEffort ? `effort=${stepSpec.effort}` : null,
      ].filter(Boolean).join(', ');
      onLog?.(`[budget] soft_warn: respecting caller-pinned ${pinnedBits} despite budget pressure (${stepSpec.title || stepSpec.kind}).`);
    }

    return {
      budget_pressure: true,
      effective_tier: stepSpec.tier ?? undefined,
      effective_effort: stepSpec.effort ?? undefined,
      downgraded: false,
      pinned_respected: pinnedRespected,
    };
  }

  /**
   * Synchronously check budget and atomically reserve estimated cost before dispatching.
   * Must be called with NO prior `await` between check and reservation so `parallel(...)`
   * fan-outs cannot race past the hard cap.
   */
  function reserve(stepSpec = /** @type {Record<string, any>} */ ({})) {
    const reservationId = `res-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const stepDesc = {
      step_id: stepSpec.step_id || reservationId,
      kind: stepSpec.kind || 'run',
      phase: stepSpec.phase || 'main',
      cli: stepSpec.cli || null,
      model: stepSpec.model || null,
      tier: stepSpec.tier || null,
      effort: stepSpec.effort || null,
      role: stepSpec.role || null,
      title: stepSpec.title || stepSpec.role || stepSpec.kind || 'step',
    };

    if (!configured) {
      activeReservations.set(reservationId, { est_tokens: 0, est_usd: 0, step: stepDesc });
      return {
        reservation_id: reservationId,
        budget_pressure: false,
        effective_tier: stepSpec.tier ?? undefined,
        effective_effort: stepSpec.effort ?? undefined,
        downgraded: false,
        pinned_respected: false,
        reserved_tokens: 0,
        reserved_usd: 0,
      };
    }

    const { reserved_tokens, reserved_usd } = reservedTotals();
    const committedTokens = knownTokens + reserved_tokens;
    const committedUsd = roundUsd(knownUsd + reserved_usd);

    const alreadyExhausted = exceedsHardCap(committedTokens, committedUsd);
    if (budgetState === 'exhausted' || alreadyExhausted.length) {
      budgetState = 'exhausted';
      const reasons = alreadyExhausted.length ? alreadyExhausted : ['budget already exhausted'];
      const handoff = buildExhaustedHandoff(stepDesc, reasons);
      const snap = summary();
      if (!emittedExhausted) {
        emittedExhausted = true;
        onLog?.(`[budget] exhausted: refused ${stepDesc.kind} '${stepDesc.title}' (${reasons.join('; ')})`);
        onEvent?.('workflow_budget_exhausted', {
          budget_state: 'exhausted',
          reasons,
          blocked_step: stepDesc,
          budget_summary: snap,
          handoff_packet_id: handoff.packet?.id || null,
          handoff_packet_path: handoff.path,
        });
      }
      throw new WorkflowBudgetExhaustedError(
        `Workflow budget exhausted before dispatching ${stepDesc.kind} '${stepDesc.title}': ${reasons.join('; ')}.`,
        {
          budget_summary: snap,
          handoff_packet: handoff.packet,
          handoff_packet_path: handoff.path,
          blocked_step: stepDesc,
        },
      );
    }

    let pressure = {
      budget_pressure: false,
      effective_tier: stepSpec.tier ?? undefined,
      effective_effort: stepSpec.effort ?? undefined,
      downgraded: false,
      pinned_respected: false,
    };

    if (budgetState === 'soft_warn' || reachesSoftThreshold(committedTokens, committedUsd)) {
      markSoftWarn(stepDesc);
      pressure = applyBudgetPressure(stepSpec);
    }

    const est = estimateDispatchReservation({
      kind: stepDesc.kind,
      prompt: stepSpec.prompt,
      model: stepSpec.model,
      cli: stepSpec.cli,
      tier: pressure.effective_tier,
      effort: pressure.effective_effort,
      pricingConfig,
      estimateTokens: stepSpec.estimate_tokens,
      estimateUsd: stepSpec.estimate_usd,
    });

    const nextTokens = committedTokens + est.est_tokens;
    const nextUsd = roundUsd(committedUsd + est.est_usd);
    const projectedExceeded = wouldExceedHardCap(nextTokens, nextUsd);

    if (projectedExceeded.length) {
      budgetState = 'exhausted';
      const handoff = buildExhaustedHandoff(stepDesc, projectedExceeded);
      const snap = summary();
      if (!emittedExhausted) {
        emittedExhausted = true;
        onLog?.(`[budget] exhausted: refused ${stepDesc.kind} '${stepDesc.title}' (${projectedExceeded.join('; ')})`);
        onEvent?.('workflow_budget_exhausted', {
          budget_state: 'exhausted',
          reasons: projectedExceeded,
          blocked_step: stepDesc,
          budget_summary: snap,
          handoff_packet_id: handoff.packet?.id || null,
          handoff_packet_path: handoff.path,
        });
      }
      throw new WorkflowBudgetExhaustedError(
        `Workflow budget exhausted; reservation for ${stepDesc.kind} '${stepDesc.title}' would exceed cap (${projectedExceeded.join('; ')}).`,
        {
          budget_summary: snap,
          handoff_packet: handoff.packet,
          handoff_packet_path: handoff.path,
          blocked_step: stepDesc,
        },
      );
    }

    // If this reservation pushes committed spend into [soft_threshold, hard_cap), activate soft_warn pressure.
    if (!pressure.budget_pressure && reachesSoftThreshold(nextTokens, nextUsd)) {
      markSoftWarn(stepDesc);
      pressure = applyBudgetPressure(stepSpec);
    }

    activeReservations.set(reservationId, {
      est_tokens: est.est_tokens,
      est_usd: est.est_usd,
      step: stepDesc,
    });

    return {
      reservation_id: reservationId,
      budget_pressure: pressure.budget_pressure,
      effective_tier: pressure.effective_tier,
      effective_effort: pressure.effective_effort,
      downgraded: pressure.downgraded,
      pinned_respected: pressure.pinned_respected,
      reserved_tokens: est.est_tokens,
      reserved_usd: est.est_usd,
    };
  }

  function settle(reservationId, outcome = /** @type {Record<string, any>} */ ({})) {
    const active = activeReservations.get(reservationId);
    if (active) activeReservations.delete(reservationId);
    const stepMeta = active?.step || {};
    const assessed = assessStepUsageAndCost({
      usage: outcome.usage,
      model: outcome.model ?? stepMeta.model,
      cli: outcome.cli ?? stepMeta.cli,
      cost_usd: outcome.cost_usd,
      pricingConfig,
    });

    totalLlmSteps += 1;
    if (assessed.usage_known) {
      knownUsageSteps += 1;
      knownTokens += assessed.total_tokens ?? 0;
    }
    if (assessed.cost_known) {
      knownCostSteps += 1;
      knownUsd = roundUsd(knownUsd + (assessed.cost_usd ?? 0));
    }
    if (!assessed.usage_known || !assessed.cost_known) {
      unknownUsageSteps.push({
        step_id: outcome.step_id || stepMeta.step_id || reservationId,
        kind: outcome.kind || stepMeta.kind || 'run',
        phase: outcome.phase || stepMeta.phase || 'main',
        cli: assessed.cli || stepMeta.cli || null,
        model: assessed.model || stepMeta.model || null,
        role: outcome.role ?? stepMeta.role ?? null,
        title: outcome.title ?? stepMeta.title ?? null,
        usage_known: assessed.usage_known,
        cost_known: assessed.cost_known,
        reason: assessed.unknown_reason || (!assessed.usage_known ? 'missing_usage' : 'unknown_pricing'),
      });
    }

    if (configured) {
      const { reserved_tokens, reserved_usd } = reservedTotals();
      const committedTokens = knownTokens + reserved_tokens;
      const committedUsd = roundUsd(knownUsd + reserved_usd);
      if (exceedsHardCap(committedTokens, committedUsd).length) {
        budgetState = 'exhausted';
      } else if (reachesSoftThreshold(committedTokens, committedUsd)) {
        markSoftWarn({
          step_id: outcome.step_id || stepMeta.step_id || reservationId,
          kind: outcome.kind || stepMeta.kind || 'run',
          phase: outcome.phase || stepMeta.phase || 'main',
          title: outcome.title || stepMeta.title || null,
        });
      }
    }

    return assessed;
  }

  function release(reservationId) {
    activeReservations.delete(reservationId);
  }

  return {
    configured,
    budget_usd,
    budget_tokens,
    soft_threshold_ratio,
    reserve,
    settle,
    release,
    summary,
  };
}
