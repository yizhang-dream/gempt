import { once } from 'node:events';
import { launchDetached, pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeTitle, readJsonSafe, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { checkWorkSplitDispatch, getEconomistConfig, getWorkSplit, getExecutionConfig, getExecSandboxConfig, getMcpEffort, hasRuntimeConfig, hookStatePath, policySnapshot, resolveEffectiveConfig, VALID_SANDBOXES, workSplitBypass } from './config.mjs';
import { assertCuaDispatchAllowed, collectDisplayEnv } from './cua.mjs';
import { turnFreshControlAsync, turnQuotas } from './host-fresh.mjs';
import { deadlineForTimeout } from './timeout.mjs';
import { resolveExecTimeoutSec, validateExecTimeoutSec } from '../magpie_plugin/lib/routing.mjs';
import { resolveNodeExecutable } from './node-executable.mjs';
import { atomicJson, isValidSessionId, resolvePath, validateSessionId, withLock, withLockSync, withinPath } from './state.mjs';
import { assertShareWorktree, ensureShareWorktree, ownedPathSettings, recordSourceCwd, samePath } from './worktrees.mjs';
import { getRunner, nativeSessionId, runtimeCapabilities } from './runners/registry.mjs';
import { recordRunOutcome } from './run-pipeline.mjs';
import { terminateProcessTree } from './runners/detect.mjs';
import { getWorker, retireChildWorkers, setSwarmTitle, upsertWorker, upsertRunLineage } from './swarm-bus.mjs';
import { finalizeQualityGates, hasQualityGates, removeVerificationPacket } from './runs-gates.mjs';
import { acquirePooledWorker } from './exec-pool.mjs';
import { evaluateEconomist } from './economist.mjs';
import { validateExplicitModel } from './magpie.mjs'; import { applyCodexDispatchGuard, assertCodexPoolAvailable, formatQuotaFallbackBanner, resolveQuotaWorkSplit } from './codex-guard.mjs';
import { recordEconomistDecision, updateEconomistActualUsage } from './economist-telemetry.mjs';
import {
  ACTIVE_STATES, WARM_SESSION_TTL_MS, applyTerminal, attachPartialEvidence, buildAutoWarmFork, buildBoardWaitCommand, buildReplyCommand,
  buildWaitCommand, canAutoForkSession, canReuseSession, changedFiles, checkRunPolicy, compactRunReceipt, controlReason,
  enforceRecoveredQualityGates, resolveDispatchHost, fileVersion, indexedRunEntry, isRecentUnconfirmedRun, isRunOccupying, journalEvidence,
  loadState, nextPollDelay, normalizeCompletedRunFields, normalizeRunIds, normalizeTerminalRecord, pendingToolCalls, recentExecRuns, replyFields, resolveRunSessionDecision, rootRunTotals,
  runBoardTelemetry, runDirectory, runRuntimeSummary, runWithinRoot, runnerCanControl, saveRun, stateEntries, toolReplyPath,
  updateRunState, validateDispatchInputs, warmAttemptPlan,
} from './runs-io.mjs';
import { listActiveRunRecords, listIndexedRuns, removeRunIndex, runStoreEnabled, syncRunIndexWithDisk, upsertRunIndex } from './run-store.mjs';

const threadOf = (r) => r.codex_thread_id || r.thread_id || r.progress?.thread_id;
const turnOf = (r) => r.turn_id || r.progress?.turn_id;
const cliOf = (r) => String(r.cli || 'codex').trim().toLowerCase() || 'codex';
const serverOf = (r) => r.server_url || r.runner_meta?.server_url;
const terminalTurn = (turn) => ['completed', 'failed', 'interrupted'].includes(turn?.status);
export { EXEC_TIMEOUT_MIN_SEC, EXEC_TIMEOUT_MAX_SEC, validateExecTimeoutSec } from '../magpie_plugin/lib/routing.mjs';
export {
  ACTIVE_STATES, UNCONFIRMED_HOLD_MS, buildBoardWaitCommand, buildReplyCommand, buildWaitCommand,
  changedFiles, checkRunPolicy, compactRunReceipt, controlReason, isRecentUnconfirmedRun, isRunOccupying,
  nextPollDelay, pendingToolCalls, replyFields, rootRunTotals, runBoardTelemetry, runDirectory,
  runRuntimeSummary, runWithinRoot, runnerCanControl, saveRun, stateEntries, toolReplyPath, tryDelegateDispatch,
} from './runs-io.mjs';
export { finalizeQualityGates, runVerificationCommand } from './runs-gates.mjs';
const STARTUP_GRACE_MS = 60_000;
const pending = (state) => state === 'queued' || state === 'running';
const workerPath = fileURLToPath(new URL('../magpie_plugin/lib/exec-worker.mjs', import.meta.url));
const now = () => Date.now() / 1000;
const runError = (message, status, cause) => Object.assign(new Error(message, { cause }), { status });

async function releaseInspectReservation(path, id) {
  await withLock(`${path}.node.lock`, () => {
    const state = readJsonSafe(path);
    if (state?.assist_dispatch?.run_ids?.includes(id)) {
      state.assist_dispatch.run_ids = state.assist_dispatch.run_ids.filter(runId => runId !== id);
      atomicJson(path, state);
    }
  });
}

export function runnerCanReconcile(record) {
  const runner = getRunner(cliOf(record));
  if (!runner?.capabilities.reconcile || record.runtime_capabilities?.reconcile === false) return false;
  return runner.canReconcile?.(record)
    ?? Boolean(record.runner_session_id && (runner.id !== 'opencode' || serverOf(record)));
}

// Commit final identity before exposing a terminal receipt to waiters or recovery readers.
export function saveCompletedRun(file, record, sessionsDir, { runQualityGates = true } = /** @type {Record<string, any>} */ ({})) {
  const resolvedSessions = sessionsDir ?? dirname(dirname(dirname(file)));
  try {
    if (runQualityGates && record.state === 'finished' && hasQualityGates(record) && record.quality_gates_complete !== true) {
      Object.assign(record, finalizeQualityGates(record, { file }));
    }
  } finally {
    if (!record.internal_repair_attempt) removeVerificationPacket(file);
  }
  normalizeTerminalRecord(record);
  const result = record.result;
  const cli = result?.cli || record.cli || (threadOf(record) ? 'codex' : undefined);
  const model = result?.model || record.model || '';
  if (['finished', 'failed', 'interrupted'].includes(record.state) && record.kind !== 'workflow') {
    const qualityFailure = ['verify_failed', 'owned_paths_violation'].includes(record.error_reason);
    recordRunOutcome(cli, {
      runId: record.run_id, turnId: turnOf(record), model, sessionsDir: resolvedSessions,
      error: record.state === 'failed' && !qualityFailure ? record.error || new Error('Runner turn failed.') : null,
      interrupted: record.state === 'interrupted',
    });
  }
  if (record.swarm_id || record.fork_mode || record.parent_run_id) {
    upsertRunLineage({ run_id: record.run_id, session_id: record.session_id, swarm_id: record.swarm_id,
      worker_name: record.swarm_agent, cli, model: model || undefined,
      native_session_id: nativeSessionId({ ...record, ...result }),
      fork_mode: result?.fork_mode || record.fork_mode, source_cwd: record.source_cwd || record.cwd,
      worktree_path: record.worktree_path }, { sessionsDir });
  }
  const usage = result?.usage ?? record.progress?.token_usage;
  normalizeCompletedRunFields(record, usage);
  if (usage) {
    const executedEffort = result?.applied_effort || result?.reasoning_effort || record.applied_effort || record.effective_effort || record.effort || null;
    updateEconomistActualUsage(resolvedSessions, record.run_id, usage, { executedModel: model || null, executedEffort });
  }
  saveRun(file, record);
}

export function readRun(runId, sessionsDir, { stat, readonly = false, allowLegacyId = false } = /** @type {Record<string, any>} */ ({})) {
  const path = join(runDirectory(runId, sessionsDir), 'state.json');
  const indexed = indexedRunEntry(runId, sessionsDir);
  stat ??= statSync(path, { throwIfNoEntry: false });
  if (!stat) {
    removeRunIndex(runId, { sessionsDir });
    return loadState(path, runId, allowLegacyId);
  }
  const indexedCurrent = indexed && fileVersion(stat) === fileVersion(indexed.stat);
  const data = indexedCurrent ? indexed.record : loadState(path, runId, allowLegacyId);
  if (!indexedCurrent) {
    try { upsertRunIndex(data, { sessionsDir, stat }); } catch { /* state.json remains authoritative. */ }
  }
  // Reconcile time and worker liveness even when the file has not changed.
  let record = readonly ? { ...data } : structuredClone(data);
  reconcileRunState(record, () => stat?.mtimeMs, true);
  const changed = record.state !== data.state || record.remote_turn_unconfirmed !== data.remote_turn_unconfirmed;
  let reconciledTerminal = null;
  if (changed && !(ACTIVE_STATES.has(data.state) && pidAlive(data.pid))) {
    // Once the process is dead its final atomic rename is visible; serialize recovery readers.
    record = withLockSync(join(dirname(path), 'reconcile.lock'), () => {
      const fresh = loadState(path, runId, allowLegacyId);
      const before = fresh.state;
      const wasUnconfirmed = fresh.remote_turn_unconfirmed;
      reconcileRunState(fresh, () => statSync(path).mtimeMs, true);
      if (fresh.state !== before || fresh.remote_turn_unconfirmed !== wasUnconfirmed) {
        const evidence = journalEvidence(fresh, dirname(path));
        if (terminalTurn(evidence.terminal)) applyTerminal(fresh, evidence.terminal, evidence);
        enforceRecoveredQualityGates(fresh, hasQualityGates);
        attachPartialEvidence(fresh, sessionsDir);
        saveCompletedRun(path, fresh, sessionsDir, { runQualityGates: false });
        if (fresh.state !== 'outcome_unknown' && !ACTIVE_STATES.has(fresh.state) && fresh.swarm_id && fresh.swarm_agent) {
          reconciledTerminal = fresh;
        }
      }
      return fresh;
    });
    if (reconciledTerminal) scheduleRecoveredNotification(reconciledTerminal, sessionsDir);
  }
  const source = recordSourceCwd(record);
  if (source) record.source_cwd = source;
  attachPartialEvidence(record, sessionsDir);
  record.title = normalizeTitle(record.title, record.goal, source || record.cwd);
  return record;
}

export function reconcileRunState(record, modifiedAt, deferToWorker = false) {
  if ((record.remote_turn_unconfirmed || record.state === 'outcome_unknown') && !runnerCanReconcile(record)) {
    delete record.remote_turn_unconfirmed;
    record.state = 'failed';
    record.error ||= (record.cli || 'Codex') + ' worker exited without saving its result.';
    normalizeTerminalRecord(record);
  }
  if (!ACTIVE_STATES.has(record.state)) return record;
  const hasPid = Number.isInteger(record.pid) && record.pid > 0;
  const created = record.state === 'queued' && (!hasPid || record.source === 'magpie_exec')
    ? Date.parse(record.queued_at || record.created_at) : null;
  if (created !== null && Date.now() - (Number.isFinite(created) ? created : modifiedAt?.() ?? Infinity) >= STARTUP_GRACE_MS) {
    return normalizeTerminalRecord(Object.assign(record, { state: 'failed', error: 'Execution worker startup timed out after 60s.' }));
  }
  const expired = !['waiting_gemini', 'waiting_approval'].includes(record.state) && now() > (record.deadline ?? Infinity);
  const managed = record.source === 'magpie_exec' && hasPid;
  const deadPid = managed && !pidAlive(record.pid);
  // Give a live worker time to interrupt and save at its deadline. A hung
  // process can still time out to readers, but retains ownership of its file.
  if (managed && !deadPid && expired && deferToWorker && now() <= record.deadline + 10) return record;
  if (!expired && !deadPid) return record;
  const phase = record.progress?.phase;
  const turnId = turnOf(record);
  record.pending_tool_call = null;
  delete record.pending_tool_calls;
  if (['completed', 'interrupted', 'failed'].includes(phase)) {
    applyTerminal(record, { id: turnId, status: phase, error: { message: record.error } });
    return enforceRecoveredQualityGates(record, hasQualityGates);
  }
  if (deadPid && record.state === 'running') record.worker_pid_exited = true;
  const cli = cliOf(record);
  const label = cli === 'codex' ? 'Codex' : cli;
  if (runnerCanReconcile(record)) {
    record.state = 'outcome_unknown';
    // A bound Codex thread alone cannot distinguish this turn from one on resume.
    if (turnId || cli !== 'codex') {
      record.remote_turn_unconfirmed = true;
      // A read cannot extend the hold. Cap a copied file's mtime at the expired deadline.
      const deadlineMs = expired ? record.deadline * 1000 : Infinity;
      const fileTime = Math.min(modifiedAt?.() ?? Infinity, deadlineMs);
      record.unconfirmed_at ??= record.progress?.updated_at ?? (Number.isFinite(fileTime)
        ? new Date(fileTime).toISOString() : record.started_at ?? record.created_at);
      record.error ||= `Remote ${label} turn may still be running (worker stopped reporting).`;
    }
    return record;
  }
  record.state = 'failed';
  if (cli === 'codex' && phase === 'connecting' && !threadOf(record) && !turnId) {
    record.error ||= deadPid ? 'Worker process exited before connecting to Codex app-server (phase: connecting).'
      : 'Worker timed out connecting to Codex app-server.';
  } else if (cli === 'codex' && deadPid && !threadOf(record) && !turnId && !phase) {
    record.error ||= 'Worker process exited before starting a turn.';
  } else {
    record.error ||= label + (deadPid ? ' worker exited without saving its result.' : ' worker timed out.');
  }
  return normalizeTerminalRecord(record);
}

const pendingRecoveries = new Map();

function scheduleRecoveredNotification(record, sessionsDir) {
  if (!record?.swarm_id || !record?.swarm_agent || pendingRecoveries.has(record.run_id)) return;
  if (!existsSync(join(resolveSessionsDir(sessionsDir), 'swarm.sqlite'))) return;
  const task = notifyRecovered(record, { sessionsDir }).catch(() => {}).finally(() => pendingRecoveries.delete(record.run_id));
  pendingRecoveries.set(record.run_id, task);
}

async function notifyRecovered(record, options) {
  if (!record.swarm_id || !record.swarm_agent) return;
  const { onWorkerTurnFinished } = await import('./swarm-engine.mjs');
  const file = join(runDirectory(record.run_id, options.sessionsDir), 'state.json');
  await onWorkerTurnFinished({ ...options, swarmId: record.swarm_id, swarmAgent: record.swarm_agent,
    runId: record.run_id, sessionId: record.session_id, startedAt: record.started_at,
    outcome: record, result: record.result, error: record.error, recovered: true,
    beforeDelivery(boardStats) {
      if (!existsSync(file)) return;
      updateRunState(file, (latest) => ({ ...latest, ...boardStats, ...(latest.result ? { result: { ...latest.result, ...boardStats } } : {}) }),
        { sessionsDir: options.sessionsDir });
    } });
}

async function settleTurn(record, turn, options, evidence) {
  const directory = runDirectory(record.run_id, options.sessionsDir);
  const path = join(directory, 'state.json');
  const expectedTurnId = turnOf(record);
  const updated = withLockSync(join(directory, 'reconcile.lock'), () => {
    const fresh = loadState(path, record.run_id, true);
    if ((!fresh.remote_turn_unconfirmed && !ACTIVE_STATES.has(fresh.state)) ||
        (expectedTurnId && turn.turnId && expectedTurnId !== turn.turnId) ||
        turnOf(fresh) !== expectedTurnId || cliOf(fresh) !== cliOf(record) ||
        threadOf(fresh) !== threadOf(record) || nativeSessionId(fresh) !== nativeSessionId(record) ||
        fresh.runner_session_id !== record.runner_session_id || serverOf(fresh) !== serverOf(record) ||
        fresh.runner_meta?.session_id !== record.runner_meta?.session_id ||
        (!options.interruptConfirmed && !runnerCanReconcile(fresh))) return null;
    evidence ??= journalEvidence(fresh, directory);
    const outcome = { ...turn, id: turn.turnId ?? expectedTurnId };
    applyTerminal(fresh, terminalTurn(evidence.terminal) ? { ...outcome, ...evidence.terminal } : outcome, evidence);
    enforceRecoveredQualityGates(fresh, hasQualityGates);
    if (options.interruptConfirmed) fresh.interrupt_confirmed_at = new Date().toISOString();
    saveCompletedRun(path, fresh, options.sessionsDir, { runQualityGates: false });
    return fresh;
  });
  if (updated) await notifyRecovered(updated, options);
  return readRun(record.run_id, options.sessionsDir, { allowLegacyId: true });
}

const pendingProbes = new Map();
const retryAfter = new Map();

export async function refreshRun(record, options = /** @type {Record<string, any>} */ ({})) {
  if (pendingRecoveries.has(record.run_id)) await pendingRecoveries.get(record.run_id);
  if (!ACTIVE_STATES.has(record.state) && (record.swarm_id || record.kind === 'workflow') && !record.parent_run_id && !record.implicit_swarm_worker) {
    await cascadeChildRuns(record, options);
  }
  if (!record.remote_turn_unconfirmed || !runnerCanReconcile(record)) return record;
  const runner = getRunner(cliOf(record));
  const directory = runDirectory(record.run_id, options.sessionsDir);
  if (pendingProbes.has(directory)) return pendingProbes.get(directory);
  if (Date.now() < (retryAfter.get(directory) || 0)) return record;
  const probe = async () => {
    const evidence = journalEvidence(record, directory);
    if (terminalTurn(evidence.terminal)) return settleTurn(record, evidence.terminal, options, evidence);
    let turn;
    try {
      turn = await runner.probeTurn?.(record, { ...options, runDir: directory });
    } catch { /* An unavailable runner cannot confirm this turn. */ }
    if (terminalTurn(turn)) return settleTurn(record, turn, options);
    if (retryAfter.size >= 512) retryAfter.delete(retryAfter.keys().next().value);
    retryAfter.set(directory, Date.now() + 2000);
    return readRun(record.run_id, options.sessionsDir, { allowLegacyId: true });
  };
  pendingProbes.set(directory, probe());
  try { return await pendingProbes.get(directory); }
  finally { pendingProbes.delete(directory); }
}

export async function waitForRuns(runIds, {
  waitAll = false, timeoutSec, sessionsDir, env, configPath, pollInterval, pollIntervalMs, shouldReturn,
  heartbeatSec, staleSec,
} = /** @type {Record<string, any>} */ ({})) {
  const ids = normalizeRunIds(runIds);
  if (timeoutSec != null && !Number.isFinite(timeoutSec) && timeoutSec !== Infinity) throw new Error('Invalid wait timeout.');
  const deadline = timeoutSec == null ? Infinity : performance.now() + timeoutSec * 1000;
  const fixedMs = pollIntervalMs ?? (pollInterval === undefined ? undefined : pollInterval * 1000);
  const monitorMs = Math.min(heartbeatSec || Infinity, staleSec || Infinity) * 1000;
  let delayMs = fixedMs;
  let previousActivity;
  while (true) {
    const runs = Object.fromEntries(await Promise.all(ids.map(async (id) =>
      [id, await refreshRun(readRun(id, sessionsDir), { sessionsDir, env, configPath })])));
    const active = ids.filter((id) => pending(runs[id].state));
    const ready = ids.filter((id) => !pending(runs[id].state));
    const remaining = deadline - performance.now();
    const snapshot = { ready, active, runs };
    if (shouldReturn?.(snapshot) || (waitAll ? !active.length : ready.length) || remaining <= 0) return snapshot;
    if (fixedMs === undefined) {
      const activity = JSON.stringify(ids.map(id => {
        const journal = statSync(join(runDirectory(id, sessionsDir), 'events.jsonl'), { throwIfNoEntry: false });
        return [runs[id].state, runs[id].progress?.phase, journal?.ino, journal?.size];
      }));
      delayMs = nextPollDelay(delayMs, activity !== previousActivity);
      previousActivity = activity;
    }
    await sleep(Math.min(delayMs, monitorMs, deadline - performance.now()));
  }
}

export async function waitForRun(runId, opts) {
  runDirectory(runId, opts?.sessionsDir);
  return (await waitForRuns([runId], opts)).runs[runId];
}

async function controlRun(runId, action, message, options = /** @type {Record<string, any>} */ ({})) {
  const record = readRun(runId, options.sessionsDir);
  const cli = cliOf(record);
  const runner = getRunner(cli);
  const reason = controlReason(record, runner, action);
  const isInterrupt = action === 'interrupt';
  if (reason === 'unsupported') {
    throw runError(isInterrupt ? `Runner '${cli}' does not support interrupt.`
      : `CLI '${cli}' does not support mid-turn steer; message will be delivered on the next turn.`, 409);
  }
  if (reason === 'missing_identity' && runner.id === 'opencode') {
    throw runError(`OpenCode run ${runId} has no live HTTP session to steer.`, 409);
  }
  if (reason) throw runError(`Run ${runId} has no active ${cli === 'codex' ? 'Codex' : cli} turn.`, 409);

  const controlOptions = {
    ...options,
    env: options.env ?? process.env,
    runDir: runDirectory(runId, options.sessionsDir),
    settleTurn(turn, receipt = /** @type {Record<string, any>} */ ({})) {
      return settleTurn(record, turn, { ...options, ...receipt });
    },
  };
  return isInterrupt ? runner.interrupt(record, controlOptions) : runner.steer(record, message, controlOptions);
}

export async function steerRun(runId, message, opts) {
  if (typeof message !== 'string' || !message.trim()) throw new Error('Steering message must be non-empty.');
  return controlRun(runId, 'steer', message, opts);
}

export function runCancelRequested(runFile) {
  return existsSync(join(dirname(runFile), 'cancel.json'));
}

async function cancelBoundRun(record, options) {
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const file = join(runDirectory(record.run_id, sessionsDir), 'state.json');
  let cancelledBeforeLaunch = false;
  const latest = await withLock(join(sessionsDir, `${record.session_id}.dispatch.lock`), () => {
    const run = readRun(record.run_id, sessionsDir);
    if (!isRunOccupying(run)) return run;
    atomicJson(join(dirname(file), 'cancel.json'), {});
    if (run.state === 'queued') {
      normalizeTerminalRecord(Object.assign(run, { state: 'interrupted', error: 'Run cancelled before launch.' }));
      saveCompletedRun(file, run, sessionsDir);
      cancelledBeforeLaunch = true;
    }
    return run;
  });
  if (cancelledBeforeLaunch) await notifyRecovered(latest, { ...options, sessionsDir });
  if (!isRunOccupying(latest)) return { ok: true, run_id: latest.run_id, state: latest.state };
  if (latest.kind === 'workflow') {
    if (pidAlive(latest.pid)) terminateProcessTree(latest.pid, process.platform, { expectedIdentity: latest.pid_identity });
    return { ok: true, run_id: latest.run_id, state: 'cancelling' };
  }
  const runtime = getRunner(cliOf(latest));
  if (runtime && !controlReason(latest, runtime, 'interrupt')) {
    try { return await controlRun(latest.run_id, 'interrupt', undefined, options); }
    catch (error) {
      if (cliOf(latest) === 'codex') return { ok: true, run_id: latest.run_id, state: 'cancelling', warning: error.message };
    }
  }
  if (['codex', 'auto'].includes(cliOf(latest))) return { ok: true, run_id: latest.run_id, state: 'cancelling' };
  for (const pid of new Set([latest.runner_pid, latest.pid])) {
    if (pidAlive(pid)) terminateProcessTree(pid, process.platform, pid === latest.pid ? { expectedIdentity: latest.pid_identity } : {});
  }
  return { ok: true, run_id: latest.run_id, state: 'cancelling' };
}

export async function cascadeChildRuns(parent, options = /** @type {Record<string, any>} */ ({})) {
  if ((!parent.swarm_id && parent.kind !== 'workflow') || parent.parent_run_id || parent.implicit_swarm_worker) return [];
  const sessionsDir = resolveSessionsDir(options.sessionsDir);
  const children = await withLock(parentClaimPath(false, { runId: parent.run_id }, sessionsDir), async () => {
    if (parent.swarm_id) await retireChildWorkers(parent.swarm_id, parent.run_id, { sessionsDir });
    return childRuns(parent.run_id, sessionsDir).filter((run) => isRunOccupying(run));
  }, { attempts: 120, delayMs: 25 });
  return Promise.all(children.map((run) => cancelBoundRun(run, { ...options, sessionsDir }).catch((error) => ({
    ok: false, run_id: run.run_id, error: error.message,
  }))));
}

export async function reapOrphanedChildren(options = /** @type {Record<string, any>} */ ({})) {
  const { sessionsDir } = options;
  const parents = new Set(scanRuns(sessionsDir, (run) => run.parent_run_id && isRunOccupying(run)).map((run) => run.parent_run_id));
  for (const id of parents) {
    let parent;
    try { parent = readRun(id, sessionsDir); }
    catch (error) { if (error.status === 404) continue; throw error; }
    if (!ACTIVE_STATES.has(parent.state) || runCancelRequested(join(runDirectory(id, sessionsDir), 'state.json'))) {
      await cascadeChildRuns(parent, options);
    }
  }
}

export async function interruptRun(runId, options = /** @type {Record<string, any>} */ ({})) {
  const record = readRun(runId, options.sessionsDir);
  if ((!record.swarm_id || record.implicit_swarm_worker) && !record.parent_run_id && record.kind !== 'workflow') {
    return controlRun(runId, 'interrupt', undefined, options);
  }
  const primary = await cancelBoundRun(record, options);
  const children = await cascadeChildRuns(record, options);
  return { ...primary, ...(children.length ? { children } : {}) };
}

export function replyToolCall(runId, callId, answer, { success = true, sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const path = toolReplyPath(runDirectory(runId, sessionsDir), callId);
  if (typeof answer !== 'string' || typeof success !== 'boolean') {
    throw new Error('Tool reply requires a text answer and boolean success.');
  }
  return withLockSync(join(runDirectory(runId, sessionsDir), 'reply.lock'), () => {
    const record = readRun(runId, sessionsDir);
    const pendingCall = record.pending_tool_call ?? pendingToolCalls(record)[0];
    const waitingCall = Array.isArray(record.pending_tool_calls)
      ? pendingToolCalls(record).find((call) => call.call_id === callId) : pendingCall;
    if (record.state !== 'waiting_gemini' || waitingCall?.call_id !== callId
        || !pendingToolCalls(record).some((call) => call.call_id === callId)) {
      throw Object.assign(new Error(`Run ${runId} is not waiting for tool call ${callId}.`), { status: 409, conflict: true });
    }
    try {
      atomicJson(path, { answer, success }, { exclusive: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = JSON.parse(readFileSync(path, 'utf8'));
      if (prior.answer !== answer || prior.success !== success || Object.keys(prior).length !== 2) {
        throw Object.assign(new Error('A different reply was already submitted for this tool call.'), { status: 409, conflict: true });
      }
    }
    return { ok: true, run_id: runId, session_id: record.session_id, call_id: callId };
  });
}

function scanRuns(sessionsDir, predicate, fresh = false) {
  let indexed;
  try { indexed = listIndexedRuns({ sessionsDir }); } catch { /* Use the legacy scan below. */ }
  if (indexed) return indexed.flatMap((data) => {
    try {
      const run = { ...data };
      const mtimeMs = Date.parse(data.progress?.updated_at || data.updated_at || data.finished_at
        || data.started_at || data.created_at);
      reconcileRunState(run, () => mtimeMs, true);
      if ((run.state !== data.state || run.remote_turn_unconfirmed !== data.remote_turn_unconfirmed)
          && !(ACTIVE_STATES.has(data.state) && pidAlive(data.pid))) {
        return [readRun(data.run_id, sessionsDir, { readonly: true })].filter((record) => predicate(record, { mtimeMs }));
      }
      return predicate(run, { mtimeMs }) ? [run] : [];
    } catch { return []; }
  });
  return stateEntries(sessionsDir, { fresh }).flatMap(({ id, stat }) => {
    try {
      const run = readRun(id, sessionsDir, { stat, readonly: true });
      return predicate(run, stat) ? [run] : [];
    } catch { return []; }
  });
}

export function activeLeadRoots(host, sessionsDir) {
  return scanRuns(sessionsDir, (run, stat) => !run.parent_run_id
    && (run.host_conversation_id || null) === (host || null) && isRunOccupying(run, Date.now(), stat.mtimeMs), true);
}

export function childRuns(parentRunId, sessionsDir) {
  return scanRuns(sessionsDir, (run) => run.parent_run_id === parentRunId, true);
}

const workerKey = (file) => createHash('sha256').update(basename(file)).digest('hex');

export function readWorkerContext(path, { configPath } = /** @type {Record<string, any>} */ ({})) {
  const file = resolvePath(path);
  const directory = dirname(file);
  const runId = basename(directory);
  const sessionsDir = dirname(dirname(directory));
  if (!samePath(directory, runDirectory(runId, sessionsDir)) || !/^worker-[a-f0-9-]{36}\.json$/.test(basename(file))
      || !existsSync(file) || readJsonSafe(join(directory, 'worker-key.json'))?.key !== workerKey(file)) {
    throw new Error('Invalid worker context. Use the context file issued for this run.');
  }
  const run = readRun(runId, sessionsDir);
  if (!ACTIVE_STATES.has(run.state) || runCancelRequested(join(directory, 'state.json')) || !run.swarm_id || !run.swarm_agent || run.implicit_swarm_worker) {
    throw new Error('Worker context is no longer active.');
  }
  if (configPath && !samePath(configPath, run.config_path)) throw new Error('Worker context is bound to a different config.');
  return { swarmId: run.swarm_id, agentName: run.swarm_agent, runId, configPath: run.config_path, sessionsDir,
    hostConversationId: run.host_conversation_id };
}

function parentClaimPath(lead, parent, sessionsDir) {
  if (parent) return join(runDirectory(parent.runId, sessionsDir), 'children.lock');
  return lead ? join(sessionsDir, 'autopilot.dispatch.lock') : null;
}

function createWorkerContext(directory) {
  const file = join(directory, `worker-${randomUUID()}.json`);
  atomicJson(file, {});
  atomicJson(join(directory, 'worker-key.json'), { key: workerKey(file) });
  return file;
}

export function rootRunTotalsFor(sessionsDir, predicate = /** @type {(run: Record<string, any>) => boolean} */ (() => true)) {
  return rootRunTotals(scanRuns(sessionsDir, (run) => run.root_run_id && predicate(run)));
}

export function listActiveRoster({ limit = 20, root, hostConversationId, sessionId, sessionsDir, includeUnconfirmed = true } = /** @type {Record<string, any>} */ ({})) {
  const roster = [];
  if (!statSync(join(resolveSessionsDir(sessionsDir), 'runs'), { throwIfNoEntry: false })?.isDirectory()) return roster;
  const workspace = root && resolvePath(root);
  const foldSession = (id) => process.platform === 'win32' ? id?.toLowerCase() : id;
  const sessionKey = foldSession(sessionId);
  const nowMs = Date.now();
  const indexed = runStoreEnabled() && syncRunIndexWithDisk(sessionsDir)
    ? listActiveRunRecords({ sessionsDir, includeUnconfirmed }) : null;
  const entries = indexed
    ? indexed.map((r) => ({ id: r.run_id, mtime: Date.parse(r.progress?.updated_at || r.updated_at || r.started_at || r.created_at), stat: null }))
    : stateEntries(sessionsDir);
  for (const { id, mtime, stat } of entries) {
    if (roster.length >= limit) break;
    let record;
    try { record = readRun(id, sessionsDir, { stat, readonly: true }); } catch { continue; }
    const active = includeUnconfirmed ? isRunOccupying(record, nowMs, mtime) : ACTIVE_STATES.has(record.state);
    if (!active || !runWithinRoot(record, workspace)
        || (hostConversationId && record.host_conversation_id !== hostConversationId)
        || (sessionKey && (typeof record.session_id !== 'string' || foldSession(record.session_id) !== sessionKey))) continue;
    const { run_id, session_id, title, state, model, cwd, worktree_path, source_cwd, host_conversation_id, progress, pending_tool_call,
      remote_turn_unconfirmed } = record;
    roster.push({ run_id, session_id, title, state, model: model ?? null, cwd, worktree_path: worktree_path ?? null,
      source_cwd: source_cwd ?? null, host_conversation_id: host_conversation_id ?? null, phase: progress?.phase ?? null,
      last_message: (progress?.last_message || '').slice(-240), pending_tool_call: pending_tool_call ?? null,
      remote_turn_unconfirmed: Boolean(remote_turn_unconfirmed) });
  }
  return roster;
}

export async function dispatchRun(args, {
  env = process.env, configPath = args.config_path, sessionsDir, magpieConfigDir, agent,
  probeTimeoutMs, waitSec = args.wait_sec, legacyNative = false, returnRecord = false, swarmFork, swarmWake, swarmParent, workflowParent = null, policyConversationId,
  launchDetachedImpl = launchDetached,
} = /** @type {Record<string, any>} */ ({})) {
  const config = resolveConfigPath(configPath || env.GEMPT_CONFIG);
  validateExplicitModel(args.model, args.model !== undefined ? readJsonSafe(config) : undefined);
  if (args.model !== undefined) args = { ...args, tier: 'explicit' };
  const validated = validateDispatchInputs(args, { env, workflowParent, validateExecTimeoutSec, runError });
  const { workspace, timeoutSec } = validated;
  let { isReadOnly } = validated;
  const sessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const { normalizeWorkspaceCwd, warmExecTarget } = await import('../magpie_plugin/lib/tools.mjs');
  const managedWorkflowWorktree = workflowParent?.worktreePath && workflowParent?.sourceCwd
    ? resolvePath(workflowParent.worktreePath) : null;
  const requestedCwd = normalizeWorkspaceCwd(managedWorkflowWorktree ? workflowParent.sourceCwd : args.cwd, { configPath: config, magpieConfigDir, env });
  if (managedWorkflowWorktree) assertShareWorktree(requestedCwd, managedWorkflowWorktree, env);
  const id = args.run_id || randomUUID().replaceAll('-', '');
  const directory = runDirectory(id, sessions);
  const file = join(directory, 'state.json');
  const initialSessionId = args.session_id ? validateSessionId(args.session_id) : `exec-${randomUUID()}`;
  let sessionId = initialSessionId;
  let resume = Boolean(args.session_id);
  let hostContext, hostId, policyHost;
  let dispatchPolicy;
  let inspectReservation;
  let workerContext;
  let sandboxCeiling;
  const deadline = waitSec == null ? Infinity : performance.now() + waitSec * 1000;
  mkdirSync(join(sessions, 'runs'), { recursive: true });
  try {
    mkdirSync(directory);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!legacyNative) throw new Error(`Run ${id} already exists; query its status.`);
    for (let attempt = 0; ; attempt++) {
      try {
        const record = readRun(id, sessions);
        const originalCwd = record.worktree_path ? record.source_cwd || record.cwd : record.cwd;
        if (record.source !== 'magpie_exec' || originalCwd !== requestedCwd) {
          throw new Error('run_id belongs to a different workspace.');
        }
        return record;
      } catch (err) {
        if (err.cause?.code !== 'ENOENT' || attempt === 10) throw err;
        await sleep(50);
      }
    }
  }
  const callerPinned = [args.model, args.gemini_family, args.tier, args.reasoning_effort]
    .some(value => typeof value === 'string' && value.trim());
  let cwd = managedWorkflowWorktree || requestedCwd, sourceCwd = requestedCwd, worktreePath = managedWorkflowWorktree, record, autoWarmFork = null, economistDecision = null, codexGuardHandoff = null, effectiveGoal = args.goal;
  try {
    if (args.session_id) {
      const [prior] = listActiveRoster({ limit: 1, sessionId, sessionsDir: sessions });
      if (prior?.remote_turn_unconfirmed) await refreshRun(readRun(prior.run_id, sessions), { sessionsDir: sessions, configPath: config, env });
    }
    let target, candidates = [], sessionDecision = null;
    const isSwarmOrExplicit = Boolean(args.swarm_id || args.swarm_agent || swarmWake || swarmFork || workflowParent || (env.GEMPT_SWARM_ID && env.GEMPT_AGENT_NAME));
    if (!isSwarmOrExplicit) {
      const rawCfg = readJsonSafe(config);
      const prior = resume && readJsonSafe(join(sessions, `${sessionId}.json`));
      const binding = resolveDispatchHost(config, { ...args, cwd: requestedCwd }, prior);
      ({ sourceCwd, context: hostContext, hostId } = binding);
      const policyPre = policyConversationId === undefined ? binding.policyHost : policyConversationId;
      policyHost = policyPre;
      const preCfg = resolveEffectiveConfig(rawCfg, policyPre);
      const econCfg = preCfg?.economist || {};
      const econEnabled = econCfg.enabled !== false && econCfg.mode !== 'off';
      if (!resume && !args.fresh && hostId) {
        const ttlMs = econEnabled ? Math.max(WARM_SESSION_TTL_MS, (econCfg.warm_ttl_sec ?? 300) * 1000, 3_600_000) : WARM_SESSION_TTL_MS;
        candidates = recentExecRuns(sessions, hostId, cwd, readRun, { states: econEnabled ? ['finished', 'failed', 'interrupted'] : ['finished'], ttlMs }).filter((run) => Boolean(run.cua) === Boolean(args.cua === true));
      }
      if (candidates.length || (econEnabled && hasRuntimeConfig(rawCfg))) {
        const family = args.gemini_family || (!policyPre || hostContext.conversation_id === policyPre ? hostContext.gemini_family : undefined);
        target = await warmExecTarget({ ...args, gemini_family: family }, {
          configPath: config, hostConversationId: policyPre, priorSession: prior, magpieConfigDir, probeTimeoutMs, env,
        }).catch(() => null);
        if (target) {
          const tName = args.tier || preCfg?.routing_policy?.default_tier || 'sonnet';
          const tCfg = preCfg?.tiers?.[tName] || {};
          target.tier ??= tName;
          target.effort ??= args.reasoning_effort || tCfg.reasoning_effort || getMcpEffort(preCfg?.routing_policy);
          target.fallbackModels ??= Array.isArray(tCfg.fallback_models) ? tCfg.fallback_models : [];
        }
      }
      if (econEnabled) {
        const priorsBySession = new Map();
        for (const sid of [...new Set([resume ? sessionId : null, ...candidates.map((c) => c.session_id)].filter(Boolean))].slice(0, 5)) {
          const p = readJsonSafe(join(sessions, `${sid}.json`)); if (p) priorsBySession.set(sid, p);
        }
        economistDecision = await evaluateEconomist({
          goal: args.goal, context: args.context, constraints: args.constraints,
          access: isReadOnly ? 'inspect' : 'change', workspace, workSplit: resolveQuotaWorkSplit(preCfg, { configPath: config, magpieConfigDir, env, model: args.model, cli: args.cli, persist: false }).effective,
          allowUpgrade: !legacyNative, explicitSessionId: resume, explicitFresh: Boolean(args.fresh),
          explicitTier: args.tier || undefined, explicitModel: args.model || undefined,
          explicitFamily: args.gemini_family || undefined, explicitEffort: args.reasoning_effort || undefined,
          fileCount: Array.isArray(args.file_paths) ? args.file_paths.length : 0,
          cwd, target, candidates, priorsBySession, cfg: preCfg, sessionsDir: sessions,
        });
        if (economistDecision) economistDecision.caller_pinned = callerPinned;
      }
    }
    const claim = (candidate, { forkOnly = false } = {}) => withLock(join(sessions, `${sessionId}.dispatch.lock`), async () => {
      const prior = (resume || forkOnly) && candidate
        ? readJsonSafe(join(sessions, `${candidate.session_id}.json`))
        : (resume && readJsonSafe(join(sessions, `${sessionId}.json`)));
      const raw = readJsonSafe(config);
      if (!hostContext || args.session_id) {
        const binding = resolveDispatchHost(config, { ...args, cwd: requestedCwd }, prior);
        ({ sourceCwd, context: hostContext, hostId } = binding);
        policyHost = policyConversationId === undefined ? binding.policyHost : policyConversationId;
      }
      const cfg = resolveEffectiveConfig(raw, policyHost);
      validateExplicitModel(args.model, cfg);
      const quotaSwitch = resolveQuotaWorkSplit(cfg, { configPath: config, magpieConfigDir, env, model: args.model || prior?.model, cli: args.cli || prior?.cli });
      const workSplit = quotaSwitch.effective;
      const hostRoot = !args.swarm_id && !swarmWake && !swarmFork && !workflowParent;
      const lead = hostRoot && workSplit === 'autopilot';
      const bypass = workSplitBypass(config, policyHost, workSplit);
      const persist = async () => {
        if (lead && !bypass && activeLeadRoots(hostId, sessions).length) {
          throw runError('[GemPT Autopilot] One active GPT lead per conversation. Use the current lead or wait for its receipt.', 409);
        }
        let parent;
        if (workflowParent?.runId) {
          parent = readRun(workflowParent.runId, sessions);
          if (!ACTIVE_STATES.has(parent.state) || runCancelRequested(join(runDirectory(parent.run_id, sessions), 'state.json'))) throw runError(`Workflow parent run '${workflowParent.runId}' is no longer active.`, 409);
          hostId ||= parent.host_conversation_id;
        }
        if (swarmParent) {
          parent = readRun(swarmParent.runId, sessions);
          const member = await getWorker(args.swarm_id, args.swarm_agent, { sessionsDir: sessions });
          if (!ACTIVE_STATES.has(parent.state) || runCancelRequested(join(runDirectory(parent.run_id, sessions), 'state.json')) || parent.swarm_id !== args.swarm_id || parent.swarm_agent !== swarmParent.name
              || member?.run_id !== id || member.state !== 'working' || member.added_by !== parent.swarm_agent
              || parent.depth > 0) throw runError('Helper reservation has no current parent turn.', 409);
          if (parent.access === 'inspect' && !isReadOnly) throw runError('An inspect-only worker can add only inspect helpers.', 403);
          const ownWorktree = member.worktree_path && args.session_id && member.session_id === args.session_id
            && withinPath(requestedCwd, member.worktree_path);
          if (!ownWorktree && !withinPath(requestedCwd, parent.worktree_path || parent.cwd)) {
            throw runError('Helper workspace must stay within the parent workspace.', 403);
          }
          hostId = parent.host_conversation_id;
          const sandbox = VALID_SANDBOXES.includes(parent.sandbox) ? parent.sandbox : 'read-only';
          sandboxCeiling = { sandbox, networkAccess: parent.network_access === true };
          isReadOnly ||= sandbox === 'read-only';
        }
        const ecoCfg = economistDecision?.mode === 'active' ? getEconomistConfig(cfg) : null;
        const ecoOpts = ecoCfg ? { ttlMs: ecoCfg.warm_ttl_sec * 1000, contextLimit: ecoCfg.hard_context_limit, allowRollbackFork: ['failure_rollback', 'interrupt_rollback'].includes(economistDecision?.checkpoint_type) } : undefined;
        const cg = applyCodexDispatchGuard({ args, candidate, forkOnly, resume, sessionId, prior, target, cfg, magpieConfigDir, env, nativeSessionIdFn: nativeSessionId, runErrorFn: runError, nextSessionIdFn: () => `exec-${randomUUID()}`, checkPoolCap: false });
        if (cg.rejectCandidate) return false;
        if (candidate && !forkOnly && (workspace !== 'inherit' || !canReuseSession(prior, candidate, target, workSplit, !legacyNative, sessions, ecoOpts))) return false;
        if (candidate && forkOnly && (!canAutoForkSession(prior, candidate, target, sessions, Date.now(), ecoOpts) || !(autoWarmFork = buildAutoWarmFork(prior, candidate)))) return false;
        if (resume && !forkOnly) {
          const [busy] = listActiveRoster({ limit: 1, sessionId, sessionsDir: sessions, includeUnconfirmed: true });
          if (busy) {
            if (candidate) return false;
            throw runError(busy.remote_turn_unconfirmed
              ? `Session '${sessionId}' has an unconfirmed remote turn (${busy.run_id}); run gpt_ctl(action='interrupt', run_id='${busy.run_id}') to confirm/clear it, or omit session_id to start a new thread.`
              : `Session '${sessionId}' already has an active run (${busy.run_id}); wait for it to finish, steer it, or omit session_id to start a new thread.`, 409);
          }
        }
        ({ codexGuardHandoff, resume, sessionId, effectiveGoal } = cg);
        sessionDecision = cg.handoffDecision || resolveRunSessionDecision({
          prior: (forkOnly || candidate || args.session_id) ? prior : null, candidate, candidates, target,
          explicitSessionId: Boolean(args.session_id), explicitFresh: Boolean(args.fresh),
          workspace, workSplit, allowUpgrade: !legacyNative, sessionsDir: sessions, forkOnly, autoWarmFork,
        });
        const resumePrior = (forkOnly || codexGuardHandoff) ? null : prior;
        if (hasRuntimeConfig(raw)) dispatchPolicy = policySnapshot(cfg);
        assertCuaDispatchAllowed({ args, cfg, env, isReadOnly, getExecutionConfig, getRunner, runError });
        const gate = hostRoot ? checkWorkSplitDispatch(workSplit, 'gpt_run', args, { bypass })
          : checkWorkSplitDispatch(workSplit, 'gpt_swarm', { action: 'add' }, { worker: Boolean(parent), bypass });
        if (!gate.allowed) throw quotaSwitch.autoSuspended ? runError(formatQuotaFallbackBanner(quotaSwitch), 429) : new Error(gate.reason);
        const { unrestrictedInspect } = getExecSandboxConfig(cfg, args);
        if (workSplit === 'assist' && resumePrior && (resumePrior.worktree_path || resumePrior.workspace === 'share'
            || resumePrior.access === 'change' || (!unrestrictedInspect && resumePrior.sandbox !== 'read-only'))) {
          throw runError('[GemPT Assist] Resume requires a read-only session in the inherited workspace. Omit session_id to start a new inspection.', 400);
        }
        if (workSplit === 'assist') {
          if (!hostId) throw runError('[GemPT Assist] Supply host_conversation_id to count this inspection against the user turn.', 400);
          const statePath = hookStatePath(config, hostId);
          await withLock(`${statePath}.node.lock`, async () => {
            const state = readJsonSafe(statePath) || {};
            const turn = state.turn_key || 'initial';
            const runIds = state.assist_dispatch?.turn === turn ? state.assist_dispatch.run_ids || [] : [];
            const control = await turnFreshControlAsync(hostId, state, { sessionsDir: sessions, profile: workSplit });
            const limit = turnQuotas(control, bypass && state.fresh_bypass_turn === turn).inspect_runs;
            if (limit === 0) {
              atomicJson(statePath, state);
              throw runError('[GemPT Assist] GPT fresh share exceeds 20%. Use a focused gpt_ask or inspect locally this turn.', 409);
            }
            if (runIds.length >= limit) throw runError('[GemPT Assist] Only one inspect run is available per user turn.', 409);
            assertCodexPoolAvailable({ args, prior, target, cfg, magpieConfigDir, env, runErrorFn: runError });
            atomicJson(statePath, { ...state, assist_dispatch: { turn, run_ids: [...runIds, id] } });
            inspectReservation = statePath;
          });
        } else assertCodexPoolAvailable({ args, prior, target, cfg, magpieConfigDir, env, runErrorFn: runError });
        if (resumePrior?.worktree_path && statSync(resumePrior.worktree_path, { throwIfNoEntry: false })?.isDirectory()) {
          sourceCwd = resolvePath(resumePrior.source_cwd || requestedCwd);
          cwd = resolvePath(resumePrior.cwd || resumePrior.worktree_path);
          worktreePath = resolvePath(resumePrior.worktree_path);
          if ((!samePath(requestedCwd, sourceCwd) && !samePath(requestedCwd, cwd)) || !withinPath(cwd, worktreePath)) {
            throw new Error(`Exec resume must stay in the original workspace '${sourceCwd}'.`);
          }
        } else if (workspace === 'share' && !worktreePath) {
          ({ cwd, worktree_root: worktreePath } = ensureShareWorktree(cwd, sessionId, env));
        }
        const executionTimeout = resolveExecTimeoutSec({ codex: cfg?.codex, timeoutSec, effort: getMcpEffort(cfg?.routing_policy) });
        const effectiveFork = swarmFork || autoWarmFork;
        if (economistDecision?.mode === 'active' && !candidate && !args.session_id
            && (economistDecision.applied_action === 'continue' || (economistDecision.applied_action === 'fork' && !economistDecision.masked_carryover))) {
          economistDecision = { ...economistDecision, fallback_from: economistDecision.applied_action,
            applied_action: 'fresh', reason: `${economistDecision.reason || economistDecision.applied_action}_fallback_fresh` };
        }
        record = {
          source: 'magpie_exec', run_id: id, cwd, state: 'queued', created_at: new Date().toISOString(),
          work_split: workSplit, access: isReadOnly ? 'inspect' : 'change',
          workspace: worktreePath ? 'share' : workspace,
          worktree_path: worktreePath, source_cwd: worktreePath || sourceCwd !== cwd ? sourceCwd : null, goal: effectiveGoal,
          title: normalizeTitle(args.title, args.goal, sourceCwd), tier: args.tier, agent,
          host_conversation_id: hostId, policy_conversation_id: policyHost, session_id: sessionId, config_path: config, progress: null,
          ...(hostContext.recorded_at_ms && hostId === hostContext.conversation_id ? { host_cwd_bound: true } : {}),
          ...(sessionDecision ? { session_decision: sessionDecision } : {}), ...(codexGuardHandoff ? { codex_guard_handoff: codexGuardHandoff } : {}),
          ...(economistDecision ? { economist_decision: economistDecision } : {}),
          verification: args.verification, execution_timeout_sec: executionTimeout, deadline: deadlineForTimeout(executionTimeout),
          ...(args.verify_cmd ?? resumePrior?.verify_cmd ? { verify_cmd: args.verify_cmd ?? resumePrior?.verify_cmd } : {}),
          ...ownedPathSettings(args, resumePrior, worktreePath || cwd, env),
          max_verify_retries: args.max_verify_retries ?? resumePrior?.max_verify_retries ?? 1,
          verify_attempts: 0,
          ...(args.swarm_id ? { swarm_id: String(args.swarm_id) } : {}),
          ...(args.swarm_agent ? { swarm_agent: String(args.swarm_agent) } : {}),
          ...(effectiveFork ? { fork_mode: 'summary_fallback' } : {}),
          ...(args.cli ? { cli: String(args.cli) } : {}), ...(args.model ? { model: String(args.model) } : {}), ...(args.cua === true ? { cua: true } : {}),
        };
        if (lead) {
          record.swarm_id = `lead-${id}`;
          record.swarm_agent = 'lead';
          record.gpt_lead = true;
        }
        if (record.swarm_id) {
          record.parent_run_id = parent?.run_id ?? null;
          record.root_run_id = parent?.root_run_id || parent?.run_id || id;
          record.actor = record.swarm_agent;
          record.depth = parent ? 1 : 0;
          workerContext = createWorkerContext(directory);
        } else if (workflowParent?.runId) {
          Object.assign(record, { parent_run_id: parent?.run_id ?? workflowParent.runId, root_run_id: parent?.root_run_id || parent?.run_id || workflowParent.runId, workflow_id: workflowParent.workflowId || workflowParent.runId, depth: 1 });
        }
        if (record.swarm_id || record.workflow_id || effectiveFork || resume) {
          upsertRunLineage({ run_id: id, session_id: resumePrior?.session_id || sessionId, swarm_id: record.swarm_id,
            worker_name: record.swarm_agent, root_run_id: record.root_run_id, parent_run_id: record.parent_run_id || effectiveFork?.parentRunId,
            parent_worker: parent?.swarm_agent || effectiveFork?.parentWorker, parent_native_session_id: effectiveFork?.source?.native_session_id || effectiveFork?.source?.id,
            parent_cli: effectiveFork?.source?.cli,
            cli: args.cli || resumePrior?.cli || getExecutionConfig(cfg).default_cli,
            model: args.model || resumePrior?.model, worktree_path: worktreePath, source_cwd: sourceCwd,
            created_at: record.created_at, fork_mode: record.fork_mode }, { sessionsDir: sessions, rootTurn: lead });
        }
        if (lead) {
          await setSwarmTitle(record.swarm_id, record.title, { sessionsDir: sessions, hostConversationId: hostId, cwd: sourceCwd });
          await upsertWorker(record.swarm_id, {
            timeout_sec: timeoutSec, name: record.swarm_agent, run_id: id, session_id: sessionId, state: 'working',
            role: 'lead', added_by: 'coordinator',
            cli: args.cli || resumePrior?.cli || getExecutionConfig(cfg).default_cli,
            model: args.model || resumePrior?.model || null, tier: args.tier || resumePrior?.tier || null,
            access: isReadOnly ? 'inspect' : 'change', workspace: worktreePath ? 'share' : workspace,
            worktree_path: worktreePath, source_cwd: sourceCwd, brief: args.goal, task_summary: args.goal.slice(0, 120),
            error: null, parked_on: null,
          }, { sessionsDir: sessions, hostConversationId: hostId, cwd: sourceCwd });
        }
        saveRun(file, record);
        return true;
      };
      const reservation = parentClaimPath(lead, swarmParent || workflowParent, sessions);
      return reservation ? withLock(reservation, persist, { attempts: 120, delayMs: 25 }) : persist();
    }, candidate && !args.session_id ? { attempts: 8, delayMs: 25 } : { attempts: 80, delayMs: 25 });
    for (const { run: candidate, forkOnly } of warmAttemptPlan(candidates, target, workspace, cliOf, economistDecision)) {
      autoWarmFork = null;
      resume = Boolean((!forkOnly && candidate) || args.session_id);
      sessionId = (!forkOnly && candidate?.session_id) ? candidate.session_id : initialSessionId;
      try { if (await claim(candidate, { forkOnly })) break; }
      catch (err) { if (candidate && !args.session_id && /lock/i.test(String(err?.message || ''))) continue; throw err; }
    }
    if (economistDecision && economistDecision.mode !== 'off') {
      recordEconomistDecision(sessions, {
        run_id: id, session_id: record.session_id, host_conversation_id: hostId,
        created_at: record.created_at, requested_model: args.model || target?.model || null,
        requested_effort: args.reasoning_effort || target?.effort || null, ...economistDecision,
      });
    }
  } catch (error) {
    if (inspectReservation) await releaseInspectReservation(inspectReservation, id);
    if (record?.swarm_id && existsSync(file)) {
      saveRun(file, normalizeTerminalRecord({ ...record, state: 'failed', error: error.message }));
    }
    try { rmdirSync(directory); } catch { /* The claim may already contain state. */ }
    removeRunIndex(id, { sessionsDir: sessions });
    throw error;
  }
  const host = { configPath: config, sessionsDir: sessions, magpieConfigDir, options: { exec: true }, callerPinned,
    probeTimeoutMs, swarmFork: swarmFork || autoWarmFork, swarmWake, dispatchPolicy, policyConversationId: policyHost, allowSandboxUpgrade: !legacyNative, worktreePath, sourceCwd, sandboxCeiling, workerContext,
    gptLead: record.gpt_lead, ...(economistDecision ? { economistDecision } : {}),
    ...(record.swarm_id ? { swarmId: record.swarm_id, swarmAgent: record.swarm_agent } : {}) };
  const request = { ...args, goal: effectiveGoal, cwd, access: record.access, session_id: resume ? sessionId : undefined, caller_pinned: callerPinned,
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    host_conversation_id: hostId, gemini_family: args.gemini_family || (!policyHost || hostContext.conversation_id === policyHost ? hostContext.gemini_family : undefined) };
  const launchEnv = { ...env, ...(args.cua === true ? collectDisplayEnv(env) : {}) };
  if (host.swarmId) {
    launchEnv.GEMPT_SWARM_ID = host.swarmId;
    launchEnv.GEMPT_AGENT_NAME = host.swarmAgent;
    launchEnv.GEMPT_WORKER_CONTEXT = workerContext;
    launchEnv.GEMPT_RUN_ID = id;
    launchEnv.GEMPT_CONFIG = config;
    launchEnv.GEMPT_SESSIONS_DIR = sessions;
  } else for (const k of ['GEMPT_SWARM_ID', 'GEMPT_AGENT_NAME', 'GEMPT_RUN_ID', 'GEMPT_WORKER_CONTEXT']) delete launchEnv[k];
  const packetPath = join(directory, 'dispatch.json');
  try {
    const packet = { file, record, args: request, host, agent };
    atomicJson(packetPath, packet);
    atomicJson(join(directory, 'worker-packet.json'), packet);
    const pooled = launchDetachedImpl === launchDetached ? await acquirePooledWorker(packet, launchEnv) : null;
    let childPid = pooled?.pid;
    if (pooled) rmSync(packetPath, { force: true });
    else {
      const child = await launchDetachedImpl(resolveNodeExecutable({ env }), [workerPath, '--packet', packetPath], {
        cwd: process.cwd(), env: launchEnv, windowsHide: true, detached: true, stdio: 'ignore',
      });
      if (!child.pid) await once(child, 'spawn');
      child.unref?.();
      childPid = child.pid;
    }
    record.pid = childPid;
    // The worker may already have published a newer state while CIM returned its PID.
    await withLock(join(sessions, sessionId + '.dispatch.lock'), () => {
      const latest = readJsonSafe(file);
      if (latest?.state === 'queued') saveRun(file, { ...latest, pid: childPid });
      else if (latest) record = latest;
    }, { attempts: 80, delayMs: 25 });
  } catch (error) {
    if (record.pid) throw error;
    if (inspectReservation) await releaseInspectReservation(inspectReservation, id);
    rmSync(packetPath, { force: true });
    removeVerificationPacket(file);
    const failed = normalizeTerminalRecord({ ...record, state: 'failed', error: error.message });
    saveRun(file, failed);
    if (record.swarm_id) await notifyRecovered(failed, { sessionsDir: sessions });
    throw error;
  }
  if (args.background === true) return record;
  const result = await waitForRun(id, { sessionsDir: sessions, timeoutSec: Math.max(0, deadline - performance.now()) / 1000 });
  if (returnRecord || legacyNative || ACTIVE_STATES.has(result.state) || result.state === 'interrupted') return result;
  if (result.state !== 'finished' || !result.result) throw new Error(`${id}: ${result.error || result.state}`);
  return { ...result.result, run_id: id, state: 'finished', access: result.access, work_split: result.work_split,
    ...(result.verify_status ? { verify_status: result.verify_status, verify_attempts: result.verify_attempts, verification: result.verification ?? result.result.verification } : {}),
    execution_timeout_sec: result.execution_timeout_sec, deadline: result.deadline };
}
