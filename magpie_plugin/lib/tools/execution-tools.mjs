import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { readNativeRun, startNativeRun, waitForNativeRun } from '../native-runs.mjs';
import { findCodexCli } from '../app-server-manager.mjs';
import { callCodexAppServerConsult, probeConsultAppServer } from '../app-server-consult.mjs';
import { TurnInterrupted } from '../app-server-run.mjs';
import { detectAvailableRunners, nativeSessionId } from '../../../core/runners/registry.mjs';
import { listActiveRoster, runCancelRequested, runDirectory, saveRun } from '../../../core/runs.mjs';
import { resolveDispatchHost } from '../../../core/runs-io.mjs';
import { readHostFreshRatio } from '../../../core/host-fresh.mjs';
import { readWarmContext, saveWarmContext } from '../../../core/warm-context.mjs';
import { upsertRunLineage } from '../../../core/swarm-bus.mjs';
import { foldCase, normalizeWorkspaceCwd, realOrResolve } from '../../../core/workspace-cwd.mjs';
import { modelSchema, outputTokensSchema, timeoutSchema } from '../../../core/tool-schemas.mjs';
import { executeRunPipeline, isInterruptedError } from '../../../core/run-pipeline.mjs';
import { getSharedBreaker, isAccountLevelQuotaError, isQuotaLimitError, modelBreakerKey, sharesSubscriptionQuotaPool } from '../../../core/runners/circuit-breaker.mjs';
import {
  VALID_CONSULT_MODES, validateConsultSelection, runMultiModelConsultation, selectConsultationModels,
} from '../../../core/consensus.mjs';
import { validateExplicitModel } from '../../../core/magpie.mjs';
import { syncEconomistExecution } from '../../../core/economist-telemetry.mjs';
import {
  CLI_CHOICES, codexAppServerExtraArgs, configuredConsultTimeoutSec, configuredMaxFreshTokens, effectiveIsolation, getApprovalPolicy, getExecSandboxConfig,
  getWorkSplit, sessionPolicyHost, withDispatchPolicy, checkWorkSplitDispatch,
  isPairingModelId, workSplitBypass,
} from '../../../core/config.mjs';
import { assertCuaDispatchAllowed } from '../../../core/cua.mjs';
import { checkCodexConsultAllowed, getCodexGuardConfig, isCodexBackedModel, readMagpieCodexPoolState } from '../../../core/codex-guard.mjs';
import {
  TIER_ORDER, VALID_SANDBOXES, WORKLOAD, defaultGatewayFromEnv, explicitTitle, normalizeTitle,
  pickSubscriptionPlan, probeMagpie, readJsonSafe, readState, resolveConfigPath,
  resolveExcludedTokens, resolveMagpieApiKey, resolveMagpieConfigDir, resolveSessionsDir,
  sessionGoal,
} from '../backend.mjs';
import { buildEscalationSuggestion, effortTimeoutFloor, resolveExecTimeoutSec } from '../routing.mjs';
import {
  CONSULT_SYSTEM_PROMPT, CONSULT_TIERS, EXEC_STRIP_ENV, SANDBOX_RANK,
  VALID_API_MODES, VALID_EFFORTS_SET,
} from './constants.mjs';
import { outputTokensPerSec } from '../../../core/token-usage.mjs';
import { buildConsultMessages, buildEditGuidance, buildExecPrompt, readContextFiles } from './context.mjs';
import { callChat, callResponses, isLoopbackUrl, shouldRetryFallback } from './gateway.mjs';
import { callingAgent, emptyReasoningBudgetWarning, isExecEnabled, selectExecSandbox } from './registration.mjs';
import { formatSummaryHeader, generateSessionId, loadSession, nowIso, saveSession, sessionPath } from './session.mjs';
import { execRunner, resolveGptTarget, resolveRuntimeConfig } from './targeting.mjs';

export function createExecutionTools({
  configPath,
  sessionsDir,
  magpieConfigDir,
  antigravityPluginDir,
  codexCliPath,
  options = /** @type {Record<string, any>} */ ({}),
  execRunFile,
  newExecSession,
  projection,
  sandboxCeiling,
  workerContext,
  gptLead,
  allowSandboxUpgrade,
  worktreePath,
  sourceCwd,
  swarmId,
  swarmAgent,
  swarmFork,
  swarmWake,
  hostCwdBound,
  policyConversationId, dispatchPolicy,
  economistDecision,
  callerPinned: callerPinnedOpt,
  env = process.env,
  probeTimeoutMs = 2000,
} = /** @type {Record<string, any>} */ ({})) {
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
      async execute(args = /** @type {Record<string, any>} */ ({})) {
        const rawCfg = readJsonSafe(resolveConfigPath(configPath));
        const baseUrl = String(args?.magpie_url || rawCfg?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
        const apiKey = rawCfg
          ? resolveMagpieApiKey({ magpie: { ...rawCfg.magpie, base_url: baseUrl } }, baseUrl)
          : (isLoopbackUrl(baseUrl) ? resolveMagpieApiKey({ magpie: { base_url: baseUrl } }) : '');
        const probe = await probeMagpie(baseUrl, apiKey, probeTimeoutMs, resolveExcludedTokens(rawCfg || {}), { magpieConfigDir: resolvedMagpieDir });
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
            unavailable_models: probe.unavailable_models || [],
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
      async execute(args = /** @type {Record<string, any>} */ ({})) {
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
          host_conversation_id: WORKLOAD.schema.properties.host_conversation_id,
          goal: { type: 'string', description: 'Clear statement of what the collaborator should solve, critique, summarize, or decide.' },
          gemini_family: WORKLOAD.schema.properties.gemini_family,
          model: modelSchema,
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
          mode: {
            type: 'string',
            enum: [...VALID_CONSULT_MODES],
            description: 'Consultation mode: consult (default single-model), consensus (parallel multi-model synthesis), challenge (adversarial devil\'s advocate), codereview (structured multi-model code audit).',
          },
          models: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional explicit model list for consensus, challenge, or codereview modes (2-4 heterogeneous models recommended for consensus).',
          },
        },
        required: ['goal'],
      },
      async execute(args = /** @type {Record<string, any>} */ ({}), callCtx = /** @type {Record<string, any>} */ ({})) {
        const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';
        if (!goal) throw new Error('goal is required and must be a non-empty string.');
        const consultMode = validateConsultSelection(args);
        validateExplicitModel(args.model);
        const explicitModels = Array.isArray(args?.models)
          ? args.models.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
          : [];

        let priorSession = null;
        if (args?.session_id) {
          priorSession = loadSession(resolvedSessionsDir, args.session_id);
          if (!priorSession) throw new Error(`Unknown consult session '${args.session_id}'.`);
          if (priorSession.mode && priorSession.mode !== 'consult') {
            throw new Error(`Session '${args.session_id}' is mode='${priorSession.mode}', not 'consult'.`);
          }
        }

        const binding = resolveDispatchHost(configPath, args, priorSession);
        const policyHost = policyConversationId === undefined ? binding.policyHost : policyConversationId;
        const hostId = binding.hostId;
        const runtime = await resolveRuntimeConfig({
          configPath, magpieConfigDir: resolvedMagpieDir, hostConversationId: policyHost,
          tierForProbe: args?.tier ?? priorSession?.tier,
          allowUtilityOnly: true,
          probeTimeoutMs,
          env,
        });
        const workSplit = getWorkSplit(runtime.cfg);
        const bypass = workSplitBypass(runtime.configPath, policyHost, workSplit);
        const gate = checkWorkSplitDispatch(workSplit, 'gpt_ask', args, { bypass });
        if (!gate.allowed) throw new Error(gate.reason);
        const { resolved, autoEffortInfo, paired } = await resolveGptTarget(runtime, args, priorSession, {
          allowChore: true, probeTimeoutMs,
        });

        const fileList = Array.isArray(args?.file_paths) ? args.file_paths : [];
        const effort = resolved.effort;
        const apiMode = args?.api_mode
          ? (VALID_API_MODES.has(args.api_mode) ? args.api_mode : (() => { throw new Error(`Invalid api_mode '${args.api_mode}'.`); })())
          : resolved.apiMode;
        const configuredMax = args.max_output_tokens === undefined ? resolved.maxOutputTokens : args.max_output_tokens;
        const maxTokens = workSplit === 'autopilot' && !bypass ? Math.min(configuredMax ?? 256, 256) : configuredMax;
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

        const limits = { ...runtime.cfg?.limits };
        if (fileList.length && limits.max_total_context_bytes == null && ['assist', 'copilot', 'balanced'].includes(workSplit)) {
          const guardAttachments = workSplit === 'assist' || (hostId && readHostFreshRatio(hostId, {
            sessionsDir: resolvedSessionsDir, brainDir: env.GEMPT_AGY_BRAIN_DIR, configPath: runtime.configPath, profile: workSplit,
          }).status === 'over_target');
          if (guardAttachments) limits.max_total_context_bytes = (workSplit === 'assist' ? 16 : 24) * 1024;
        }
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
        const sessionId = priorSession?.session_id || callCtx?.consultSessionId || generateSessionId('consult');
        const keyParts = blocks.length ? [validatedCwd, ...blocks.map((block) => block.path)] : sessionId;
        const cacheKey = priorSession?.prompt_cache_key || createHash('sha256').update(JSON.stringify(keyParts)).digest('hex');
        const sharedBreaker = getSharedBreaker(resolvedSessionsDir);
        const baseInstructions = resolved.tier === 'chore'
          ? 'Be concise, faithful to exact facts, and omit conversational filler.'
          : CONSULT_SYSTEM_PROMPT;
        const guardCfg = getCodexGuardConfig(runtime.cfg, env);
        const enforceCodexConsultGuard = (candidateModels) => {
          const check = checkCodexConsultAllowed({
            models: candidateModels,
            cfg: runtime.cfg,
            baseUrl: runtime.baseUrl,
            magpieConfigDir: resolvedMagpieDir,
            env,
          });
          if (!check.allowed) {
            throw Object.assign(new Error(check.error), { code: check.code });
          }
        };
        const callConsultCandidate = async ({ model: targetModel, messages: callMessages, instructions: callInstructions, cacheKey: callCacheKey, signal: callSignal }) => {
          enforceCodexConsultGuard([targetModel]);
          if (isCodexBackedModel(targetModel, { magpieConfigDir: resolvedMagpieDir, cfg: runtime.cfg, env }) && guardCfg.consultViaAppServer) {
            const availability = probeConsultAppServer({
              configPath: runtime.configPath,
              baseUrl: runtime.baseUrl,
              env,
            });
            if (availability.ready) {
              return callCodexAppServerConsult({
                state: availability.state,
                baseUrl: runtime.baseUrl,
                model: targetModel,
                messages: callMessages,
                reasoningEffort: effort,
                instructions: callInstructions,
                maxOutputTokens: maxTokens,
                cwd: validatedCwd || priorSession?.cwd || '',
                timeoutSec,
                signal: callSignal,
              });
            }
            if (guardCfg.enabled && readMagpieCodexPoolState({
              magpieConfigDir: resolvedMagpieDir,
              baseUrl: runtime.baseUrl,
              env,
              cfg: runtime.cfg,
            }).available) {
              throw Object.assign(
                new Error(
                  `[GemPT Codex Guard] Refusing bare HTTP /v1/responses call for '${targetModel}' while Codex OAuth pool is active and shared codex app-server is unavailable (${availability.reason}). `
                  + 'Start or restart the Magpie GemPT plugin so codex app-server is running, or disable routing_policy.codex_guard.consult_via_app_server.',
                ),
                { code: 'ERR_GEMPT_CODEX_APP_SERVER_REQUIRED' },
              );
            }
          }
          return caller({
            cacheKey: callCacheKey,
            baseUrl: runtime.baseUrl,
            apiKey: runtime.apiKey,
            model: targetModel,
            messages: callMessages,
            reasoningEffort: effort,
            instructions: callInstructions,
            maxOutputTokens: maxTokens,
            timeoutSec,
            signal: callSignal,
          });
        };

        if (consultMode !== 'consult' || explicitModels.length > 0) {
          let selected;
          if (explicitModels.length > 0) {
            selected = selectConsultationModels({ mode: consultMode, explicitModels });
          } else if (consultMode === 'challenge') {
            const rawPool = [resolved.model, ...(resolved.fallbackModels || [])].filter(Boolean);
            const firstHealthy = rawPool.find((cand) => !sharedBreaker.isOpen(modelBreakerKey(cand)));
            selected = { models: [firstHealthy || rawPool[0]].filter(Boolean), warnings: [] };
          } else {
            selected = selectConsultationModels({
              mode: consultMode,
              primaryModel: resolved.model,
              fallbackModels: resolved.fallbackModels || [],
              availableModels: runtime.probe?.models || [],
            });
          }

          enforceCodexConsultGuard(selected.models);
          const t0 = Date.now();
          const multiResult = await runMultiModelConsultation({
            mode: consultMode,
            goal,
            messages,
            models: selected.models,
            baseInstructions,
            tier: resolved.tier,
            breaker: sharedBreaker,
            pricingConfig: runtime.cfg,
            blindReview: Boolean(args.blind_review),
            signal: callCtx?.signal || null,
            caller: ({ model, messages: modeMessages, instructions: modeInstructions, signal }) => callConsultCandidate({
              cacheKey: createHash('sha256').update(JSON.stringify([cacheKey, model])).digest('hex'),
              model,
              messages: modeMessages,
              instructions: modeInstructions,
              signal,
            }),
          });

          const combinedWarnings = [...new Set([...warnings, ...(selected.warnings || []), ...(multiResult.warnings || [])])];
          const elapsedSec = (Date.now() - t0) / 1000;
          const tps = outputTokensPerSec(multiResult.usage, elapsedSec);
          const adjustedTokens = maxTokens !== configuredMax ? {
            requested_max_output_tokens: configuredMax, effective_max_output_tokens: maxTokens,
          } : {};
          const adjustedTimeout = timeoutSec !== configuredTimeout ? {
            requested_timeout_sec: configuredTimeout, effective_timeout_sec: timeoutSec,
          } : {};
          const agent = callingAgent(callCtx) || priorSession?.agent || '';
          const turn = priorTurns.filter((message) => message.role === 'assistant').length + 1;
          const cwd = validatedCwd || priorSession?.cwd || '';
          const title = normalizeTitle(args.title, goal, cwd);
          const primaryServed = multiResult.succeeded_models[0] || resolved.model;
          const servedLabel = multiResult.succeeded_models.join(',') || primaryServed;

          saveSession(resolvedSessionsDir, {
            ...(priorSession || {}),
            title: explicitTitle(args.title) || (priorSession ? normalizeTitle(priorSession.title, sessionGoal(priorSession), cwd) : title),
            host_conversation_id: hostId, policy_conversation_id: policyHost,
            host_cwd_bound: (hostCwdBound || (hostId === priorSession?.host_conversation_id
              && cwd === priorSession?.cwd && priorSession?.host_cwd_bound)) || undefined,
            paired_model: paired,
            session_id: sessionId,
            mode: 'consult',
            consult_mode: consultMode,
            prompt_cache_key: cacheKey,
            work_split: workSplit, access: 'inspect',
            tier: resolved.tier,
            model: servedLabel,
            reasoning_effort: effort,
            cwd,
            agent,
            turns: [...messages, { role: 'assistant', content: multiResult.text }],
            turn_details: {
              ...priorSession?.turn_details,
              [turn]: {
                goal, title, host_conversation_id: hostId, timestamp: nowIso(), cwd, agent,
                work_split: workSplit, access: 'inspect',
                consult_mode: consultMode,
                tier: resolved.tier, served_model: servedLabel,
                requested_model: resolved.model, sent_model: primaryServed,
                models: multiResult.models,
                reasoning_effort: effort,
                ...adjustedTokens, ...adjustedTimeout,
                warnings: combinedWarnings,
                attempted_models: multiResult.attempted_models,
                succeeded_models: multiResult.succeeded_models,
                failed_models: multiResult.failed_models,
                skipped_models: multiResult.skipped,
                degraded: multiResult.degraded,
                cost_usd: multiResult.cost_usd,
                elapsed_sec: elapsedSec,
                ...(tps != null ? { output_tokens_per_sec: tps, tokens_per_sec: tps } : {}),
                usage: multiResult.usage,
              },
            },
          });

          const summary = formatSummaryHeader({
            mode: consultMode,
            tier: resolved.tier,
            model: args.blind_review ? 'blind-review' : servedLabel,
            effort,
            sessionId,
            elapsedSec,
            usage: multiResult.usage,
            extra: {
              escalated: resolved.escalated ? 'yes' : '',
              auto_effort: autoEffortInfo ? `${autoEffortInfo.effort}(score=${autoEffortInfo.score})` : '',
              agreement: multiResult.synthesis.agreement_level,
              blind: args.blind_review ? 'yes' : '',
              degraded: multiResult.degraded ? 'yes' : '',
            },
          });
          return {
            summary,
            text: `${summary}\n\n${multiResult.text}`,
            session_id: sessionId,
            mode: consultMode,
            tier: resolved.tier,
            model: primaryServed,
            models: multiResult.models,
            attempted_models: multiResult.attempted_models,
            succeeded_models: multiResult.succeeded_models,
            failed_models: multiResult.failed_models,
            skipped_models: multiResult.skipped,
            served_model: servedLabel,
            reasoning_effort: effort,
            ...adjustedTokens, ...adjustedTimeout,
            escalated: resolved.escalated,
            auto_effort: autoEffortInfo,
            elapsed_sec: Number(elapsedSec.toFixed(2)),
            ...(tps != null ? { tokens_per_sec: tps } : {}),
            usage: multiResult.usage,
            cost_usd: multiResult.cost_usd,
            degraded: multiResult.degraded,
            degradation_notice: multiResult.degradation_notice,
            responses: multiResult.responses,
            synthesis: multiResult.synthesis,
            warnings: combinedWarnings,
            agent,
            config_source: runtime.configSource,
          };
        }

        const rawCandidates = [resolved.model, ...(resolved.fallbackModels || [])].filter(Boolean);
        enforceCodexConsultGuard([resolved.model]);
        const primaryModel = rawCandidates[0] || resolved.model;
        const pinnedModel = resolved.tier === 'explicit';
        const primarySnap = !pinnedModel && sharedBreaker.isOpen(modelBreakerKey(primaryModel))
          ? sharedBreaker.snapshot?.(modelBreakerKey(primaryModel))
          : null;
        const primaryAccountQuotaOpen = Boolean(primarySnap?.reason === 'quota_limit' && isAccountLevelQuotaError(primarySnap?.lastError));
        const candidates = [];
        const skippedCooldown = [];
        for (const cand of rawCandidates) {
          if (!pinnedModel && sharedBreaker.isOpen(modelBreakerKey(cand))) {
            skippedCooldown.push(cand);
            continue;
          }
          if (primaryAccountQuotaOpen && cand !== primaryModel && sharesSubscriptionQuotaPool(primaryModel, cand)) {
            skippedCooldown.push(cand);
            continue;
          }
          candidates.push(cand);
        }
        if (!candidates.length && rawCandidates.length) {
          const primary = rawCandidates[0];
          const remainSec = Math.max(1, Math.ceil(sharedBreaker.remainingCooldownMs(modelBreakerKey(primary)) / 1000));
          const snap = sharedBreaker.snapshot(modelBreakerKey(primary));
          throw new Error(`Model '${primary}' is in shared quota cooldown (${remainSec}s remaining${snap.lastError ? `: ${snap.lastError}` : ''}). Add/switch accounts in Magpie, run \`gempt doctor --reset-cooldown\`, or configure a non-Codex fallback_model.`);
        }
        const attemptedModels = [];
        const t0 = Date.now();
        let reply = null;
        let usedModel = candidates[0] || resolved.model;
        let lastErr = null;
        for (let idx = 0; idx < candidates.length; idx += 1) {
          const cand = candidates[idx];
          attemptedModels.push(cand);
          try {
            reply = await callConsultCandidate({
              cacheKey,
              model: cand,
              messages,
              instructions: baseInstructions,
              signal: callCtx?.signal || null,
            });
            usedModel = cand;
            const mKey = modelBreakerKey(cand);
            if (sharedBreaker.getState(mKey) !== 'closed') sharedBreaker.recordSuccess(mKey);
            break;
          } catch (err) {
            lastErr = err;
            if (isQuotaLimitError(err)) {
              sharedBreaker.recordQuotaLimit(modelBreakerKey(cand), err);
            }
            const accountQuotaHit = isAccountLevelQuotaError(err);
            let nextIdx = idx + 1;
            if (accountQuotaHit) {
              while (nextIdx < candidates.length && sharesSubscriptionQuotaPool(cand, candidates[nextIdx])) {
                nextIdx += 1;
              }
            }
            if (nextIdx >= candidates.length || !shouldRetryFallback(err)) {
              const hint = buildEscalationSuggestion({
                mode: 'consult',
                tier: resolved.tier,
                effort,
                errorMessage: err,
              });
              throw new Error(hint ? `${err.message} | ${hint}` : err.message);
            }
            idx = nextIdx - 1;
          }
        }
        if (!reply) throw lastErr || new Error('All consult candidates failed.');
        if (pinnedModel && reply.servedModel && reply.servedModel !== usedModel) {
          warnings.push(`Requested model '${usedModel}', but Magpie reported '${reply.servedModel}'.`);
        }
        if (reply.warning) warnings.push(reply.warning);
        const reasoningBudgetWarning = emptyReasoningBudgetWarning(reply, effort, maxTokens);
        if (reasoningBudgetWarning) warnings.push(reasoningBudgetWarning);
        const elapsedSec = (Date.now() - t0) / 1000;
        const tps = outputTokensPerSec(reply.usage, elapsedSec);
        const adjustedTokens = maxTokens !== configuredMax ? {
          requested_max_output_tokens: configuredMax, effective_max_output_tokens: maxTokens,
        } : {};
        const adjustedTimeout = timeoutSec !== configuredTimeout ? {
          requested_timeout_sec: configuredTimeout, effective_timeout_sec: timeoutSec,
        } : {};

        const agent = callingAgent(callCtx) || priorSession?.agent || '';
        const turn = priorTurns.filter((message) => message.role === 'assistant').length + 1;
        const cwd = validatedCwd || priorSession?.cwd || '';
        const title = normalizeTitle(args.title, goal, cwd);
        saveSession(resolvedSessionsDir, {
          ...(priorSession || {}),
          title: explicitTitle(args.title) || (priorSession ? normalizeTitle(priorSession.title, sessionGoal(priorSession), cwd) : title),
          host_conversation_id: hostId, policy_conversation_id: policyHost,
          host_cwd_bound: (hostCwdBound || (hostId === priorSession?.host_conversation_id
            && cwd === priorSession?.cwd && priorSession?.host_cwd_bound)) || undefined,
          paired_model: paired,
          session_id: sessionId,
          mode: 'consult',
          prompt_cache_key: cacheKey,
          work_split: workSplit, access: 'inspect',
          tier: resolved.tier,
          model: pinnedModel ? usedModel : reply.servedModel || usedModel,
          reasoning_effort: effort,
          cwd,
          agent,
          turns: [...messages, { role: 'assistant', content: reply.text }],
          turn_details: {
            ...priorSession?.turn_details,
            [turn]: {
              goal, title, host_conversation_id: hostId, timestamp: nowIso(), cwd, agent,
              work_split: workSplit, access: 'inspect',
              tier: resolved.tier, served_model: reply.servedModel || usedModel,
              requested_model: resolved.model, sent_model: usedModel, reasoning_effort: effort,
              ...adjustedTokens, ...adjustedTimeout, ...(reasoningBudgetWarning ? { empty_due_to_reasoning_budget: true } : {}),
              warnings, attempted_models: attemptedModels, elapsed_sec: elapsedSec,
              ...(tps != null ? { output_tokens_per_sec: tps, tokens_per_sec: tps } : {}),
              usage: reply.usage, response_id: reply.responseId,
              ...(reply.transport ? { transport: reply.transport } : {}),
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
          ...adjustedTokens, ...adjustedTimeout, ...(reasoningBudgetWarning ? { empty_due_to_reasoning_budget: true } : {}),
          escalated: resolved.escalated,
          auto_effort: autoEffortInfo,
          elapsed_sec: Number(elapsedSec.toFixed(2)),
          ...(tps != null ? { tokens_per_sec: tps } : {}),
          usage: reply.usage,
          ...(reply.transport ? { transport: reply.transport } : {}),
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
          model: modelSchema,
          tier: { type: 'string', enum: TIER_ORDER, description: 'Target tier (sonnet, opus, fable). Omit for the current Gemini pairing or configured default tier.' },
          escalate: { type: 'boolean', description: 'For opus tier: escalate from Sol to Astra and bump reasoning effort.' },
          context: { type: 'string', description: 'Verified files, symbols, design choices, and current state.' },
          file_paths: { type: 'array', items: { type: 'string' }, description: 'Optional key workspace files to preload.' },
          constraints: { type: 'string', description: 'Hard constraints or files that must NOT change.' },
          verification: { type: 'string', description: 'Exact tests/commands Codex should run to verify completion.' },
          expected_report: { type: 'string', description: 'Structure for Codex final report.' },
          session_id: { type: 'string', description: 'Optional exec session_id to resume.' },
          cli: { type: 'string', enum: [...CLI_CHOICES], description: "Execution CLI backend ('auto' or specific CLI). Rejected when execution.default_cli is locked to a specific CLI." },
          sandbox: { type: 'string', enum: VALID_SANDBOXES },
          reasoning_effort: { type: 'string', enum: [...VALID_EFFORTS_SET] },
          background: { type: 'boolean', description: 'Return a run_id immediately. Use gempt-wait to await completion or gempt_ctl for a status snapshot.' },
          cua: { type: 'boolean', default: false, description: 'Attach opt-in cua-driver MCP for GUI automation (requires cua.enabled in config and access="change").' },
          access: { type: 'string', enum: ['inspect', 'change'] },
          workspace: { type: 'string', enum: ['inherit', 'share'] },
          run_id: { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'Optional caller-generated ID; repeat delivery of the same job will not start another worker.' },
          timeout_sec: timeoutSchema,
        },
        required: ['goal', 'cwd'],
      },
      async execute(args = /** @type {Record<string, any>} */ ({}), callCtx = /** @type {Record<string, any>} */ ({})) {
        if (!isExecEnabled(options, env)) {
          throw new Error(
            'Writable gempt_run is disabled by default because Magpie plugin tools can be called by any client holding a gateway key. '
              + 'To enable it, set plugin option `"exec": true` (`magpie plugin options gempt \'{"exec":true}\'`) or `GEMPT_MAGPIE_TOOLS_EXEC=1`.',
          );
        }

        const goal = typeof args?.goal === 'string' ? args.goal.trim() : '';
        if (!goal) throw new Error('goal is required and must be a non-empty string.');

        validateExplicitModel(args.model);
        if (!execRunFile) {
          return startNativeRun({
            args, agent: callingAgent(callCtx), env,
            host: { configPath: resolveConfigPath(configPath), sessionsDir: resolvedSessionsDir,
              magpieConfigDir: resolvedMagpieDir, options: { exec: true }, probeTimeoutMs },
          });
        }

        if (worktreePath) normalizeWorkspaceCwd(sourceCwd, { configPath, magpieConfigDir: resolvedMagpieDir, env });
        const workdir = normalizeWorkspaceCwd(args?.cwd, {
          configPath,
          magpieConfigDir: resolvedMagpieDir,
          env: worktreePath ? {} : env,
        });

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
        }

        const policyHost = policyConversationId === undefined ? sessionPolicyHost(args, priorSession) : policyConversationId;
        const runtime = await resolveRuntimeConfig({
          configPath, magpieConfigDir: resolvedMagpieDir, hostConversationId: policyHost,
          tierForProbe: args?.tier,
          allowUtilityOnly: false,
          probeTimeoutMs,
          env,
        });

        runtime.cfg = withDispatchPolicy(runtime.cfg, dispatchPolicy);
        const sandboxConfig = getExecSandboxConfig(runtime.cfg, args);
        const hostDefaultSandbox = sandboxConfig.defaultSandbox;
        const { unrestrictedInspect, sandbox } = selectExecSandbox({ access: args.access, sandboxConfig, sandboxCeiling });
        const networkAccess = sandboxConfig.networkAccess && (!sandboxCeiling || sandboxCeiling.networkAccess);

        if (priorSession?.gateway && String(priorSession.gateway).replace(/\/+$/, '') !== runtime.baseUrl) {
          throw new Error(`Exec session '${args.session_id}' is bound to gateway '${priorSession.gateway}'.`);
        }

        const requestedSandbox = args.sandbox || sandbox || hostDefaultSandbox;
        const sandboxUpgraded = Boolean(priorSession && SANDBOX_RANK[priorSession.sandbox] < SANDBOX_RANK[requestedSandbox]
          && (unrestrictedInspect || (allowSandboxUpgrade && priorSession.sandbox === 'read-only')));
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
        if (sandboxCeiling && SANDBOX_RANK[effectiveSandbox] > SANDBOX_RANK[sandboxCeiling.sandbox]) {
          effectiveSandbox = sandboxCeiling.sandbox;
        }

        const cuaEnabledForRun = args.cua === true;
        const cuaSpec = cuaEnabledForRun
          ? assertCuaDispatchAllowed({
              args: { ...args, cua: true },
              cfg: runtime.cfg,
              env,
              isReadOnly: args.access === 'inspect' || effectiveSandbox === 'read-only',
              approvalPolicy: getApprovalPolicy(runtime.cfg),
            })
          : null;

        const allowChoreExec = args.access === 'inspect' || effectiveSandbox === 'read-only';
        const { resolved, autoEffortInfo, paired, effectiveRoute: baseEffectiveRoute } = await resolveGptTarget(
          runtime, args, priorSession, { allowChore: allowChoreExec, probeTimeoutMs },
        );

        let targetModel = resolved.execModel || resolved.model;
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

        const sharedBreaker = getSharedBreaker(resolvedSessionsDir);
        const rawEconomistDecision = economistDecision
          ?? (execRunFile ? readJsonSafe(execRunFile)?.economist_decision : null)
          ?? null;
        const effectiveTier = resolved.tier;
        const effort = resolved.effort;
        let quotaFailover = null;
        if (resolved.tier !== 'explicit' && sharedBreaker.isOpen(modelBreakerKey(targetModel))) {
          const targetSnap = sharedBreaker.snapshot?.(modelBreakerKey(targetModel));
          const isAccountQuotaOpen = Boolean(targetSnap?.reason === 'quota_limit' && isAccountLevelQuotaError(targetSnap?.lastError));
          const excluded = resolveExcludedTokens(runtime.cfg);
          // Recheck live quota before using a recommendation from a queued or older worker packet.
          const pinned = callerPinnedOpt ?? args.caller_pinned ?? rawEconomistDecision?.caller_pinned
            ?? Boolean(args.gemini_family || args.tier || args.reasoning_effort);
          const recommended = !pinned && rawEconomistDecision?.mode === 'active'
            && (rawEconomistDecision.reason === 'quota_breaker_failover'
              || rawEconomistDecision.handoff_packet?.reason === 'quota_breaker_failover')
            ? rawEconomistDecision.selected_model : null;
          const pool = targetSnap?.reason === 'quota_limit' ? [recommended, ...resolved.fallbackModels] : [];
          const fallbacks = pool.filter((fb) => {
            const clean = String(fb || '').trim();
            return clean && clean !== targetModel && isPairingModelId(clean)
              && !excluded.some((tok) => clean.toLowerCase().includes(tok))
              && !(isAccountQuotaOpen && sharesSubscriptionQuotaPool(targetModel, clean))
              && !sharedBreaker.isOpen(modelBreakerKey(clean));
          });
          let chosen = null;
          for (const fb of fallbacks) {
            const probe = execRunner(requestedCli, fb, args.access, effectiveSandbox, cfgForDetect, configPath, env, { cua: cuaEnabledForRun, magpieConfigDir: resolvedMagpieDir });
            if (probe.ok) {
              chosen = { model: fb, runner: probe };
              break;
            }
          }
          if (!chosen) {
            const remainSec = Math.max(1, Math.ceil(sharedBreaker.remainingCooldownMs(modelBreakerKey(targetModel)) / 1000));
            const snap = targetSnap || sharedBreaker.snapshot(modelBreakerKey(targetModel));
            const probeRunner = execRunner(requestedCli, targetModel, args.access, effectiveSandbox, cfgForDetect, configPath, env, { cua: cuaEnabledForRun, magpieConfigDir: resolvedMagpieDir });
            if (execRunFile) {
              try {
                const existing = readJsonSafe(execRunFile) || {};
                saveRun(execRunFile, {
                  ...existing,
                  cli: probeRunner.ok ? probeRunner.cli : (requestedCli || 'codex'),
                  tier: effectiveTier,
                  model: targetModel,
                  effort,
                  requested_effort: args.reasoning_effort || effort || null,
                  effective_effort: effort,
                });
              } catch { /* best-effort metadata attribution before throwing */ }
            }
            throw new Error(`Model '${targetModel}' is in shared quota cooldown (${remainSec}s remaining${snap.lastError ? `: ${snap.lastError}` : ''}). Add/switch accounts in Magpie, run \`gempt doctor --reset-cooldown\`, or configure a non-Codex fallback_model.`);
          }
          quotaFailover = { from: targetModel, to: chosen.model, reason: 'quota_cooldown' };
          targetModel = chosen.model;
        }

        const resolvedRunner = execRunner(requestedCli, targetModel, args.access, effectiveSandbox, cfgForDetect, configPath, env, { cua: cuaEnabledForRun, magpieConfigDir: resolvedMagpieDir });
        if (!resolvedRunner.ok) {
          throw new Error(resolvedRunner.error);
        }
        const resolvedCli = resolvedRunner.cli;
        const runner = resolvedRunner.runner;
        if (cuaEnabledForRun && !runner.capabilities?.cuaMcp) {
          throw new Error(`Execution CLI '${runner.label || resolvedCli}' (${resolvedCli}) does not support CUA MCP attachment (cua=true). Use cli='codex' or omit cua.`);
        }

        const limits = runtime.cfg?.limits || {};
        const maxFreshTokens = configuredMaxFreshTokens(limits);
        const { blocks, warnings } = readContextFiles(args?.file_paths, workdir, limits);

        const priorTurns = Array.isArray(priorSession?.turns) ? priorSession.turns : [];
        const sameCli = priorSession && (priorSession.cli || 'codex') === resolvedCli;
        const resumeId = nativeSessionId(priorSession);
        const boardId = args.swarm_id || swarmId || env?.GEMPT_SWARM_ID || null;
        const boardAgent = args.swarm_agent || swarmAgent || env?.GEMPT_AGENT_NAME || null;
        const explicitWorker = Boolean(boardId && boardAgent);
        const priorHasDynamicBoardTools = priorSession?.codex_dynamic_board_tools === true;
        const compatibleBoardTools = resolvedCli !== 'codex' || (gptLead ? priorHasDynamicBoardTools
          : explicitWorker || !priorHasDynamicBoardTools);
        const priorLastTurn = Object.values(priorSession?.turn_details || {}).at(-1);
        const priorHasCua = Boolean(priorSession?.cua === true || priorLastTurn?.cua === true);
        const compatibleCua = priorHasCua === cuaEnabledForRun;
        const canResumeRunner = Boolean(sameCli && (!sandboxUpgraded || resolvedCli === 'codex') && runner.capabilities.resume
          && compatibleBoardTools && compatibleCua && priorSession.runtime_capabilities?.resume !== false && resumeId);
        const previousRunId = resolvedCli === 'gemini' && canResumeRunner
          ? Object.values(priorSession.turn_details || {}).at(-1)?.run_id : undefined;
        const hostId = args.host_conversation_id || priorSession?.host_conversation_id || null;
        const warmScope = { hostId, cwd: workdir, sessionsDir: resolvedSessionsDir };
        const promptFields = { goal, context: args.context, fileBlocks: blocks, constraints: args.constraints,
          verification: args.verification, expectedReport: args.expected_report, writable: effectiveSandbox !== 'read-only',
          cli: resolvedCli, model: targetModel };
        const workerPath = process.platform === 'win32' ? workerContext?.replaceAll('\\', '/') : workerContext;
        const workerBrief = [gptLead && 'You are the GPT lead. Handle small or tightly coupled work yourself. For independent work use board_swarm(action="add") to dispatch helpers within the active-worker limit. Use board_join to collect receipts, verify the combined result, and report to Gemini.',
          workerPath && `CLI fallback: use gempt board swarm add --args-json with a JSON object containing name and brief, or gempt board join. Pass --worker-context "${workerPath}". The context is valid for this turn.`].filter(Boolean).join('\n');
        const withWorkerContext = (prompt) => [prompt, workerBrief].filter(Boolean).join('\n\n');
        let turnContent;
        let nativeFork = null;
        function promptForTurn(resume) {
          // Persist each turn's own input. Replaying a prompt that already contains the
          // transcript would duplicate the entire history on every session fallback.
          turnContent = resume && swarmWake
            ? [goal, promptFields.writable && buildEditGuidance({ cli: resolvedCli, model: targetModel })].filter(Boolean).join('\n\n')
            : buildExecPrompt({ ...promptFields, isResume: resume });
          if (resume) return withWorkerContext(turnContent);
          const card = readWarmContext(warmScope);
          const maskedCarryover = typeof rawEconomistDecision?.masked_carryover === 'string'
            ? rawEconomistDecision.masked_carryover.trim()
            : '';
          const useMaskedCarryover = Boolean(
            maskedCarryover
            && (rawEconomistDecision?.applied_action === 'compact'
              || (rawEconomistDecision?.applied_action === 'fork' && !nativeFork)),
          );
          if (useMaskedCarryover) {
            return withWorkerContext(buildExecPrompt({
              ...promptFields,
              context: [maskedCarryover, card, args.context].filter(Boolean).join('\n\n'),
            }));
          }
          if (!priorTurns.length) return withWorkerContext([turnContent, card].filter(Boolean).join('\n\n'));
          const history = priorTurns.slice(-4).flatMap((entry) => {
            if (typeof entry?.content === 'string') return [`${entry.role || 'Prior turn'}: ${entry.content}`];
            return [entry?.goal, entry?.reply ?? entry?.text].filter((text) => typeof text === 'string');
          }).join('\n').slice(-12_000);
          const heading = sandboxUpgraded && priorSession.sandbox === 'read-only'
            ? 'Carryover from the prior read-only Codex thread (for context):'
            : 'Carryover from the prior execution thread (for context):';
          return withWorkerContext(buildExecPrompt({ ...promptFields, context: [heading + '\n' + history, card, args.context]
            .filter(Boolean).join('\n\n') }));
        }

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
        const forkSourceHasDynamicBoardTools = Boolean(swarmFork?.source?.dynamic_board_tools === true);
        const access = args.access === 'inspect' || effectiveSandbox === 'read-only' ? 'inspect' : 'change';
        const isolation = effectiveIsolation(access, effectiveSandbox, runner.capabilities.readOnly);
        const session = {
          ...(priorSession || {}),
          ...(resolvedCli === 'codex' ? { codex_dynamic_board_tools:
            canResumeRunner ? priorHasDynamicBoardTools : explicitWorker } : {}),
          title: explicitTitle(args.title) || (priorSession ? normalizeTitle(priorSession.title, sessionGoal(priorSession), workdir) : title),
          host_conversation_id: hostId, policy_conversation_id: policyHost,
          paired_model: paired ? targetModel : '', session_id: sessionId, mode: 'exec', cli: resolvedCli, tier: effectiveTier, model: targetModel,
          work_split: getWorkSplit(runtime.cfg), access,
          reasoning_effort: effort, cwd: workdir, sandbox: effectiveSandbox, gateway: runtime.baseUrl, agent,
          ...(worktreePath ? { worktree_path: worktreePath, source_cwd: sourceCwd, worktree_pruned_at: null, pruned_worktree_path: null } : {}),
          ...(sandboxUpgraded ? { sandbox_upgraded: true } : {}),
        };
        if (cuaEnabledForRun) session.cua = true;
        else delete session.cua;
        if (projection) {
          const { updateWorker } = await import('../../../core/swarm-bus.mjs');
          await updateWorker(projection.swarm_id, projection.swarm_agent, {
            cli: resolvedCli, model: targetModel, tier: effectiveTier, access,
          }, { sessionsDir: resolvedSessionsDir, expectedRun: args.run_id });
        }
        const source = swarmFork?.source;
        const shouldRecordLineage = Boolean(boardId || swarmFork || priorSession);
        const recordIdentity = (patch) => {
          if (!shouldRecordLineage) return;
          upsertRunLineage({ run_id: args.run_id, session_id: sessionId,
            cli: resolvedCli, model: targetModel, ...patch }, { sessionsDir: resolvedSessionsDir });
        };
        recordIdentity({});
        const parentId = source?.native_session_id || source?.id;
        const nativeForkPrompt = swarmFork?.autoWarmFork && !swarmFork.prompt
          ? buildExecPrompt({ ...promptFields, isResume: true })
          : swarmFork?.prompt;
        const forkSourceHasCua = Boolean(source?.cua === true);
        nativeFork = runner.capabilities.fork && !priorSession && source?.cli === resolvedCli
          && source.model === targetModel && source.runtime_capabilities?.fork !== false
          && forkSourceHasCua === cuaEnabledForRun
          && typeof parentId === 'string' && parentId.trim()
          ? { id: parentId, prompt: nativeForkPrompt } : null;
        const effectiveRoute = quotaFailover
          ? { ...baseEffectiveRoute, model: targetModel, source: 'quota_failover' }
          : baseEffectiveRoute;
        const requestedSettings = { ...isolation, requested_effort: args.reasoning_effort || effort || null, requested_sandbox: requestedSandbox,
          effective_sandbox: effectiveSandbox, effective_effort: effort, effective_route: effectiveRoute,
          ...(quotaFailover ? { quota_failover: quotaFailover } : {}),
          ...(args.access === 'inspect' ? { unrestricted_inspect: unrestrictedInspect === true } : {}) };
        saveRun(execRunFile, { ...JSON.parse(readFileSync(execRunFile, 'utf8')), ...requestedSettings, cli: resolvedCli,
          tier: effectiveTier, model: targetModel, effort, sandbox: effectiveSandbox, network_access: networkAccess });
        if (rawEconomistDecision && rawEconomistDecision.mode !== 'off' && args.run_id) {
          syncEconomistExecution(resolvedSessionsDir, args.run_id, {
            executedModel: targetModel,
            executedEffort: effort,
            requestedModel: baseEffectiveRoute?.model || resolved.execModel || resolved.model,
            requestedEffort: baseEffectiveRoute?.effort || resolved.effort,
            quotaFailover,
          });
        }
        if (runCancelRequested(execRunFile)) throw new TurnInterrupted('Run cancelled.');
        let fellBack = false;
        let turnIdentityObserved = false;
        function freshPrompt() {
          if (runCancelRequested(execRunFile)) throw new TurnInterrupted('Run cancelled.');
          fellBack = true;
          if (resolvedCli === 'codex') session.codex_dynamic_board_tools = explicitWorker;
          saveRun(execRunFile, { ...JSON.parse(readFileSync(execRunFile, 'utf8')), resume_fallback_fresh: true });
          return promptForTurn(false);
        }
        function runTurn(resume, prompt) {
          return runner.runTurn({
            nativeFork: nativeFork && { ...nativeFork, prompt: withWorkerContext(nativeFork.prompt) },
            useBoardMcp: Boolean(resolvedCli === 'codex' && explicitWorker && (nativeFork
              ? !forkSourceHasDynamicBoardTools : (resume && !priorHasDynamicBoardTools))),
            cua: cuaEnabledForRun,
            ...(cuaSpec ? { extraMcpServers: { [cuaSpec.name]: cuaSpec.server } } : {}),
            onSessionMissing: resume ? freshPrompt : undefined,
            async onForkMode(mode) {
              recordIdentity({ fork_mode: mode });
              if (resolvedCli === 'codex') session.codex_dynamic_board_tools = mode === 'native'
                ? (explicitWorker && forkSourceHasDynamicBoardTools) : explicitWorker;
              if (!swarmId || !swarmAgent) return;
              const { updateWorker } = await import('../../../core/swarm-bus.mjs');
              await updateWorker(swarmId, swarmAgent, { fork_mode: mode }, { sessionsDir: resolvedSessionsDir, expectedRun: args.run_id });
            },
            cliPath: resolvedRunner.path,
            configPath,
            env,
            runFile: execRunFile,
            runDir: dirname(execRunFile),
            previousRunDir: resume && /^[a-f0-9]{32}$/.test(previousRunId) ? runDirectory(previousRunId, resolvedSessionsDir) : undefined,
            sessionId,
            prompt,
            cwd: workdir,
            model: targetModel,
            effort,
            sandbox: effectiveSandbox,
            networkAccess,
            requireExactSandbox: unrestrictedInspect || sandboxUpgraded,
            threadId: resume ? resumeId : undefined,
            runnerSessionId: resume ? resumeId : undefined,
            sandboxUpgraded,
            gatewayUrl: runtime.baseUrl,
            apiKey: runtime.apiKey,
            approvalPolicy: effectiveSandbox === 'danger-full-access' ? runtime.cfg?.codex?.approval_policy || 'never' : 'never',
            timeoutSec,
            maxFreshTokens, limits,
            sessionsDir: resolvedSessionsDir,
            swarmId: boardId,
            swarmAgent: boardAgent,
            outputSchema: args.output_schema && typeof args.output_schema === 'object' ? args.output_schema : undefined,
            onIdentity(threadId, turnId, observedSandbox, runnerSid) {
              if (turnId) turnIdentityObserved = true;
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
        }
        let res;
        try {
          res = await executeRunPipeline(resolvedCli, async () => {
            try {
              return await runTurn(canResumeRunner, promptForTurn(canResumeRunner));
            } catch (error) {
              const isPreTurnResumeMissing = !error?.turnStarted && !turnIdentityObserved && (
                error?.resumeThreadMissing === true
                || /no session found|session not found|thread not found/i.test(error?.message || error)
              );
              if (!canResumeRunner || fellBack || error instanceof TurnInterrupted || error?.remoteTurnUnconfirmed
                || !isPreTurnResumeMissing) throw error;
              return runTurn(false, freshPrompt());
            }
          }, { runId: args.run_id, turnId: () => session.turn_id, model: targetModel, sessionsDir: resolvedSessionsDir });
        } catch (err) {
          if (!priorSession && !session.codex_thread_id) {
            try { rmSync(sessionPath(resolvedSessionsDir, sessionId), { force: true }); } catch { /* Best effort. */ }
          }
          if (isInterruptedError(err) || err?.remoteTurnUnconfirmed || err?.details?.code?.startsWith('CODEX_')) throw err;
          const msg = String(err?.message || err);
          const hint = buildEscalationSuggestion({
            mode: 'exec',
            tier: effectiveTier,
            effort,
            timedOut: msg.toLowerCase().includes('timed out'),
            errorMessage: err,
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
          effective_effort: res.appliedEffort !== undefined ? res.appliedEffort : record.applied_effort ?? effort,
          applied_read_only: res.appliedReadOnly !== undefined ? res.appliedReadOnly
            : record.applied_read_only ?? (effectiveSandbox === 'read-only' ? 'access_inspect' : null),
          runtime_capabilities: { ...runner.capabilities, ...record.runtime_capabilities, ...res.runtimeCapabilities },
          native_session_id: res.nativeSessionId || res.runnerSessionId || nativeSessionId(record),
        };
        const appliedIsolation = effectiveIsolation(access, res.sandbox || effectiveSandbox, runtimeMeta.applied_read_only);
        Object.assign(runtimeMeta, appliedIsolation);
        if (appliedIsolation.isolation_warning) warnings.push(appliedIsolation.isolation_warning);
        saveRun(execRunFile, { ...record, ...runtimeMeta });
        const boardToolMode = !explicitWorker ? 'none'
          : (res.boardToolMode || (resolvedCli === 'codex'
            ? (session.codex_dynamic_board_tools ? 'dynamic' : 'mcp')
            : (runner.capabilities.boardMcp ? 'mcp' : 'cli')));
        const boardCapable = boardToolMode !== 'none';
        const execTps = outputTokensPerSec(res.usage, res.elapsedSec);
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
              goal, title, host_conversation_id: hostId, timestamp, cwd: workdir, agent, cli: resolvedCli, tier: effectiveTier, model: targetModel,
              work_split: session.work_split, access: session.access,
              ...(cuaEnabledForRun ? { cua: true } : {}),
              reasoning_effort: effort, codex_thread_id: res.threadId, run_id: args.run_id, ...boardTelemetry, ...runtimeMeta,
              context_tokens: res.contextTokens,
              elapsed_sec: res.elapsedSec,
              ...(execTps != null ? { output_tokens_per_sec: execTps, tokens_per_sec: execTps } : {}),
              usage: res.usage, verification: args.verification, commands: res.commands,
            },
          },
        });

        saveWarmContext(warmScope, { text: res.text, lastMessage: record.progress?.last_message, commands: res.commands,
          journalFile: join(dirname(execRunFile), 'events.jsonl'), threadId: res.threadId, turnId: res.turnId,
          paths: [...blocks.map(block => block.path), ...(record.progress?.touched_files || [])] });

        const summary = formatSummaryHeader({
          mode: 'exec',
          tier: effectiveTier,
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
            route: record.session_decision ? `${record.session_decision.action}(${record.session_decision.reason})` : '',
            effective: `${targetModel}@${runtimeMeta.applied_effort || effort}(${effectiveRoute.source})`,
            cold_resume: record.session_decision?.cold_resume_warning ? 'warn' : '',
            resume_fallback: fellBack ? 'fresh' : '',
            quota_failover: quotaFailover ? `${quotaFailover.from}->${quotaFailover.to}` : '',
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
          host_conversation_id: hostId, policy_conversation_id: policyHost,
          turns: turn,
          timestamp,
          codex_thread_id: res.threadId,
          ...(res.runnerSessionId ? { runner_session_id: res.runnerSessionId } : {}),
          turn_id: res.turnId,
          tier: effectiveTier,
          model: targetModel,
          reasoning_effort: effort,
          effective_route: effectiveRoute,
          escalated: resolved.escalated,
          auto_effort: autoEffortInfo,
          sandbox: res.sandbox,
          ...appliedIsolation,
          ...(worktreePath ? { worktree_path: worktreePath, source_cwd: sourceCwd } : {}),
          ...(sandboxUpgraded ? { sandbox_upgraded: true } : {}),
          cwd: workdir,
          elapsed_sec: Number(res.elapsedSec.toFixed(2)),
          ...(execTps != null ? { tokens_per_sec: execTps } : {}),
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
