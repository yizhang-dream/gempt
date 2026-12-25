import { isInterruptedError } from '../../core/run-pipeline.mjs';
import { createWorkspaceCheckpoint, diffWorkspaceCheckpoint } from '../../core/checkpoints.mjs';
import { captureProcessIdentity } from '../../core/process-identity.mjs';
import { createExecutionTools } from './tools.mjs';
import { ACTIVE_STATES, cascadeChildRuns, interruptRun, readRun, runDirectory, runCancelRequested, runnerCanReconcile, saveCompletedRun, saveRun } from '../../core/runs.mjs';
import { normalizeTerminalRecord } from '../../core/runs-io.mjs';
import { buildRepairFeedback, finalizeQualityGatesAsync, hasQualityGates } from '../../core/runs-gates.mjs';
import { listActiveRunRecords } from '../../core/run-store.mjs';
import { canonicalizeTouchedPath, dedupeTouchedPaths, samePath } from '../../core/worktrees.mjs';
import { TurnInterrupted } from './app-server-run.mjs';
import { closeSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockStaleMsForBudget, withLock } from '../../core/state.mjs';

export function captureTurnCheckpoint(cwd, env = process.env) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, skipped: true };
  try {
    const checkpoint = createWorkspaceCheckpoint(cwd, { env });
    if (checkpoint?.ok && checkpoint.oid) {
      return {
        ok: true,
        oid: checkpoint.oid,
        tree_oid: checkpoint.tree_oid,
        created_at: checkpoint.created_at,
      };
    }
    return { ok: false, skipped: true };
  } catch (error) {
    // Fail-open when cwd is not a Git repository or checkpointing is unavailable.
    return { ok: false, skipped: true, reason: String(error?.message || error) };
  }
}

function hasConcurrentChangeSibling(record, targetCwd, sessionsDir) {
  if (!targetCwd || record.worktree_path || record.workspace === 'share') return false;
  try {
    const active = listActiveRunRecords({ sessionsDir, includeUnconfirmed: false }) || [];
    return active.some((other) => other && other.run_id !== record.run_id
      && ACTIVE_STATES.has(other.state)
      && other.access !== 'inspect'
      && other.sandbox !== 'read-only'
      && !other.worktree_path
      && samePath(other.cwd, targetCwd));
  } catch {
    return false;
  }
}

function reconcileChangedFiles(latest, record, args, host, result = null) {
  const targetCwd = args?.cwd || latest.worktree_path || record.worktree_path || latest.cwd || record.cwd;
  const effectiveAccess = args?.access || latest.access || record.access;
  const effectiveSandbox = args?.sandbox || latest.sandbox || record.sandbox;
  const toolFiles = dedupeTouchedPaths([
    ...(Array.isArray(latest.touched_files) ? latest.touched_files : []),
    ...(Array.isArray(latest.progress?.touched_files) ? latest.progress.touched_files : []),
    ...(Array.isArray(result?.touched_files) ? result.touched_files : []),
    ...(Array.isArray(latest.result?.touched_files) ? latest.result.touched_files : []),
  ], { cwd: targetCwd });

  let reconciledPaths = toolFiles;
  let liveDiffFiles = Array.isArray(latest.progress?.live_diff?.files)
    ? latest.progress.live_diff.files
      .filter((entry) => entry && typeof entry.path === 'string' && entry.path)
      .map((entry) => ({ ...entry, path: canonicalizeTouchedPath(entry.path, { cwd: targetCwd }) || entry.path }))
    : [];

  const checkpointOid = latest.turn_checkpoint_oid || record.turn_checkpoint_oid;
  if (checkpointOid && targetCwd && effectiveAccess === 'change' && effectiveSandbox !== 'read-only') {
    try {
      const cpDiff = diffWorkspaceCheckpoint(targetCwd, checkpointOid, { env: process.env, includePatch: false });
      if (cpDiff?.ok && Array.isArray(cpDiff.files) && cpDiff.files.length) {
        const siblingActive = hasConcurrentChangeSibling(record, targetCwd, host.sessionsDir);
        const byPath = new Map(liveDiffFiles.map((entry) => [entry.path, entry]));
        const cpPaths = [];
        for (const entry of cpDiff.files) {
          const path = canonicalizeTouchedPath(join(cpDiff.repo_root, entry.path), { cwd: targetCwd });
          if (path) {
            cpPaths.push(path);
            if (!byPath.has(path)) {
              byPath.set(path, {
                path,
                status: entry.status || 'modified',
                added: Number.isFinite(entry.added) ? entry.added : 0,
                removed: Number.isFinite(entry.removed) ? entry.removed : 0,
              });
            }
          }
          if (entry.old_path) {
            const oldPath = canonicalizeTouchedPath(join(cpDiff.repo_root, entry.old_path), { cwd: targetCwd });
            if (oldPath) cpPaths.push(oldPath);
          }
        }
        if (!siblingActive) {
          liveDiffFiles = [...byPath.values()];
          reconciledPaths = dedupeTouchedPaths([...toolFiles, ...cpPaths], { cwd: targetCwd });
        }
      }
    } catch { /* Fail-open when Git checkpoint diff is unavailable. */ }
  }

  if (reconciledPaths.length) {
    latest.touched_files = reconciledPaths;
    latest.progress = { ...(latest.progress || {}), touched_files: reconciledPaths.slice(-200) };
    if (result && typeof result === 'object') result.touched_files = reconciledPaths;
  }
  if (liveDiffFiles.length) {
    const existingDiff = latest.progress?.live_diff || {};
    latest.progress = {
      ...(latest.progress || {}),
      live_diff: {
        ...existingDiff,
        updated_at: new Date().toISOString(),
        files: liveDiffFiles,
        total_added: liveDiffFiles.reduce((sum, entry) => sum + (Number(entry.added) || 0), 0),
        total_removed: liveDiffFiles.reduce((sum, entry) => sum + (Number(entry.removed) || 0), 0),
      },
    };
  }
  return latest;
}

let diagnosticFd;
let packet;
let outcome;
let saved = false;

function terminalRecord(latest, outcome) {
  const board = outcome?.result ? {
    ...(outcome.result.board_tool_mode ? { board_tool_mode: outcome.result.board_tool_mode } : {}),
    ...(typeof outcome.result.board_capable === 'boolean' ? { board_capable: outcome.result.board_capable } : {}),
    ...(Number.isInteger(outcome.result.board_tool_errors) && outcome.result.board_tool_errors > 0
      ? { board_tool_errors: outcome.result.board_tool_errors } : {}),
  } : {};
  const finished = { ...latest, ...outcome, ...board, pending_tool_call: null, pending_approval: null, waiting_since: null, finished_at: new Date().toISOString() };
  if (outcome.state === 'finished') delete finished.error;
  if (!outcome.remote_turn_unconfirmed) {
    delete finished.remote_turn_unconfirmed;
    delete finished.unconfirmed_at;
  }
  if (finished.progress) finished.progress = { ...finished.progress, phase: outcome.state, updated_at: finished.finished_at };
  return normalizeTerminalRecord(finished, { finishedAt: finished.finished_at });
}

function diagnose(message) {
  try { writeSync(diagnosticFd ?? 2, message + '\n'); } catch { /* Still attempt to persist the state if stderr fails. */ }
}

function fatal(error, origin) {
  diagnose(`exec-worker ${origin}: ${error?.stack || error}`);
  if (packet?.file && !saved) {
    try {
      let latest = packet.record;
      try { latest = readRun(latest.run_id, packet.host.sessionsDir); }
      catch (readError) { diagnose(`Failed to read latest run: ${readError.message}`); }
      const failed = { state: 'failed', error: String(error?.message || error) };
      const unknown = outcome ? outcome.remote_turn_unconfirmed
        : (latest.turn_id || latest.progress?.turn_id) && !['interrupted', 'failed', 'completed'].includes(latest.progress?.phase);
      if (unknown && runnerCanReconcile(latest)) {
        failed.remote_turn_unconfirmed = true;
        failed.unconfirmed_at = outcome?.unconfirmed_at || latest.unconfirmed_at || new Date().toISOString();
      }
      saveCompletedRun(packet.file, terminalRecord({ ...latest, progress: latest.progress || {} }, failed), packet.host.sessionsDir);
    } catch (saveError) {
      diagnose(`Failed to persist worker failure: ${saveError.stack || saveError}`);
    }
  }
  process.exit(1);
}

function syncProcessEnv(nextEnv) {
  if (!nextEnv || typeof nextEnv !== 'object') return;
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(nextEnv, key)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(nextEnv)) {
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = String(value);
  }
}

function registerExitCleanup(file) {
  process.once('exit', (code) => {
    if (diagnosticFd !== undefined) {
      try { closeSync(diagnosticFd); } catch { /* ignore */ }
    }
    if (code !== 0 || !file) return;
    const log = join(dirname(file), 'worker.stderr.log');
    try {
      if (statSync(log, { throwIfNoEntry: false })?.size === 0) unlinkSync(log);
    } catch { /* Best-effort cleanup on exit. */ }
  });
}

async function runWorkerPacket(activePacket) {
  const { file, record, args, host, agent } = activePacket;
  diagnosticFd ??= openSync(join(dirname(file), 'worker.stderr.log'), 'a', 0o600);
  registerExitCleanup(file);
  const running = { ...record, state: 'running', pid: process.pid, pid_identity: captureProcessIdentity(process.pid), started_at: new Date().toISOString() };
  let watchParent;
  if (record.parent_run_id) {
    const parentFile = join(runDirectory(record.parent_run_id, host.sessionsDir), 'state.json');
    let reclaiming = false;
    watchParent = setInterval(async () => {
      if (reclaiming) return;
      let parent;
      try { parent = readRun(record.parent_run_id, host.sessionsDir); }
      catch (error) { if (error.status !== 404) return; }
      if (parent && ACTIVE_STATES.has(parent.state) && !runCancelRequested(parentFile)) return;
      reclaiming = true;
      try { await interruptRun(record.run_id, host); }
      catch (error) { diagnose(`Parent watchdog failed to interrupt helper: ${error.message}`); }
      finally { reclaiming = false; }
    }, 1000);
    watchParent.unref();
  }
  const isSwarm = Boolean(record.swarm_id || host.swarmId);
  const isInternalRepair = record.internal_repair_attempt === true;
  let tools = null;
  try {
    const started = await withLock(join(host.sessionsDir, `${record.session_id}.dispatch.lock`), () => {
      if (readRun(record.run_id, host.sessionsDir).state !== 'queued') return false;
      saveRun(file, running);
      return true;
    }, { attempts: 80, delayMs: 25 });
    if (started) {
      if (runCancelRequested(file)) throw new TurnInterrupted();
      const effectiveAccess = args?.access || record.access;
      const effectiveSandbox = args?.sandbox || record.sandbox;
      if (effectiveAccess === 'change' && effectiveSandbox !== 'read-only' && !record.turn_checkpoint_oid) {
        const checkpointCwd = args?.cwd || record.worktree_path || record.cwd;
        const cp = captureTurnCheckpoint(checkpointCwd, process.env);
        if (cp.ok && cp.oid) {
          running.turn_checkpoint_oid = cp.oid;
          running.turn_checkpoint_at = cp.created_at;
          saveRun(file, { ...readRun(record.run_id, host.sessionsDir), turn_checkpoint_oid: cp.oid, turn_checkpoint_at: cp.created_at });
        }
      }
      tools = createExecutionTools({
        ...host,
        env: process.env,
        projection: isSwarm && record.implicit_swarm_worker ? record : null,
        execRunFile: file,
        newExecSession: record.session_id,
      });
      const result = await withLock(join(host.sessionsDir, `${record.session_id}.node.lock`),
        () => tools.exec.execute({ ...args, run_id: record.run_id }, { agent }),
        { attempts: 240, delayMs: 25, staleMs: lockStaleMsForBudget(record.execution_timeout_sec) });
      outcome = { state: 'finished', result };
    }
  } catch (err) {
    const interrupted = isInterruptedError(err);
    if (!interrupted || err?.stderr || err?.detail) diagnose(`exec-worker: ${err?.stack || err}`);
    outcome = { state: interrupted ? 'interrupted' : 'failed', error: String(err?.message || err),
      ...(err?.code === 'RUN_STALLED' || err?.code === 'RUN_LOOP_DETECTED' ? { code: err.code } : {}),
      ...(err?.budget_guard ? { budget_guard: err.budget_guard } : {}),
      ...(err?.remoteTurnUnconfirmed ? { remote_turn_unconfirmed: true, unconfirmed_at: new Date().toISOString() } : {}) };
  } finally { clearInterval(watchParent); }

  if (outcome) {
    const latest = readRun(record.run_id, host.sessionsDir);
    reconcileChangedFiles(latest, record, args, host, outcome.result);
    if (isInternalRepair && outcome.state === 'finished') {
      saveRun(file, {
        ...latest, state: 'running', pid: process.ppid, pid_identity: captureProcessIdentity(process.ppid),
        result: outcome.result, finished_at: null, deadline: Date.now() / 1000 + 120, verify_status: 'running',
        progress: { ...latest.progress, phase: 'verifying', updated_at: new Date().toISOString() },
      });
      saved = true;
      return;
    }
    let finished;
    if (outcome.state === 'finished' && !isInternalRepair && tools && hasQualityGates(latest) && latest.quality_gates_complete !== true) {
      const candidate = { ...latest, result: outcome.result };
      const gated = await finalizeQualityGatesAsync(candidate, {
        env: process.env,
        file,
        onProgress(cur, phase) {
          saveRun(file, {
            ...cur,
            state: 'running',
            finished_at: null,
            deadline: phase === 'verifying' ? Date.now() / 1000 + 120 : null,
            progress: { ...(cur.progress || {}), phase, updated_at: new Date().toISOString() },
          });
        },
        async retryTurn(cur, _runFile, failure) {
          if (runCancelRequested(file)) throw new TurnInterrupted('Run cancelled.');
          const repairGoal = `${args.goal}\n\n${buildRepairFeedback(failure)}`;
          const repairSession = cur.session_id || cur.result?.session_id || record.session_id;
          try {
            const repairResult = await withLock(join(host.sessionsDir, `${repairSession}.node.lock`),
              () => tools.exec.execute({ ...args, session_id: repairSession, goal: repairGoal, run_id: record.run_id }, { agent }),
              { attempts: 240, delayMs: 25, staleMs: lockStaleMsForBudget(record.execution_timeout_sec) });
            const afterRepair = readRun(record.run_id, host.sessionsDir);
            reconcileChangedFiles(afterRepair, record, args, host, repairResult);
            return { ...afterRepair, result: repairResult };
          } catch (error) {
            const afterRepair = readRun(record.run_id, host.sessionsDir);
            reconcileChangedFiles(afterRepair, record, args, host);
            throw Object.assign(error, { childRecord: afterRepair });
          }
        },
      });
      finished = terminalRecord(gated, { ...gated, result: gated.result ?? outcome.result });
      saveCompletedRun(file, finished, host.sessionsDir, { runQualityGates: false });
    } else {
      finished = terminalRecord(latest, outcome);
      if (isInternalRepair) finished.quality_gates_complete = true;
      saveCompletedRun(file, finished, host.sessionsDir, { runQualityGates: !isInternalRepair });
    }
    saved = true;
    if (!isInternalRepair) {
      try { await cascadeChildRuns(finished, host); }
      catch (error) { diagnose(`Failed to reclaim helpers: ${error.message}`); }
      if (isSwarm) {
        try {
          const { onWorkerTurnFinished } = await import('../../core/swarm-engine.mjs');
          await onWorkerTurnFinished({
            swarmId: record.swarm_id || host.swarmId,
            swarmAgent: record.swarm_agent || host.swarmAgent,
            runId: record.run_id,
            sessionId: finished.result?.session_id || record.session_id,
            startedAt: running.started_at,
            outcome: finished,
            result: finished.result,
            error: finished.error,
            sessionsDir: host.sessionsDir,
            configPath: host.configPath,
            env: process.env,
            beforeDelivery(boardStats) {
              Object.assign(finished, boardStats);
              if (finished.result) Object.assign(finished.result, boardStats);
              saveRun(file, finished);
            },
          });
        } catch (error) { diagnose(`Failed to sync completed run: ${error.message}`); }
      }
    }
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isDirectEntry()) {
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', (reason) => fatal(reason, 'unhandledRejection'));
  if (process.argv.includes('--pool-worker')) {
    let jobStarted = false;
    const idleTtlMs = Math.max(1000, Number(process.env.GEMPT_EXEC_POOL_IDLE_TTL_MS) || 120_000);
    const idleTimer = setTimeout(() => {
      if (!jobStarted) process.exit(0);
    }, idleTtlMs);
    process.on('disconnect', () => {
      if (!jobStarted) process.exit(0);
    });
    const runMsg = await new Promise((resolveRun) => {
      const onMessage = (msg) => {
        if (msg?.type === 'run' && msg.packet && !jobStarted) {
          jobStarted = true;
          clearTimeout(idleTimer);
          process.off('message', onMessage);
          resolveRun(msg);
        }
      };
      process.on('message', onMessage);
      process.send?.({ type: 'ready', pid: process.pid });
    });
    syncProcessEnv(runMsg.env || {});
    packet = runMsg.packet;
    process.send?.({ type: 'accepted', pid: process.pid });
    await runWorkerPacket(packet);
    process.exit(process.exitCode ?? 0);
  } else {
    const packetPath = process.argv[2] === '--packet' && process.argv[3];
    if (packetPath) {
      diagnosticFd = openSync(join(dirname(packetPath), 'worker.stderr.log'), 'a', 0o600);
      packet = JSON.parse(readFileSync(packetPath, 'utf8'));
      unlinkSync(packetPath);
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      packet = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    await runWorkerPacket(packet);
  }
}
