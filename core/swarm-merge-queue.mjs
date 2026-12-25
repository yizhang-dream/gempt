import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { createWorkspaceCheckpoint, rollbackWorkspaceCheckpoint } from './checkpoints.mjs';
import { readRun } from './runs.mjs';
import { resolvePath } from './state.mjs';
import { openSwarmDbAtPath, postBoardMessage, resolveSwarmDbPath, validateSwarmId } from './swarm-bus.mjs';
import { completeSwarmTask, listSwarmTasks, resolveTaskDbPath, topologicalSortTasks } from './swarm-tasks.mjs';
import { applyShareWorktree, predictWorktreeMergeConflicts } from './worktrees.mjs';

const MAX_FAILURE_DETAIL_CHARS = 600;

function trimDetail(text, maxChars = MAX_FAILURE_DETAIL_CHARS) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean || clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function runVerifyCommand(cwd, cmd, { env = process.env, timeoutMs = 120_000 } = /** @type {Record<string, any>} */ ({})) {
  const startedAt = Date.now();
  const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', cmd] : ['-lc', cmd];
  const res = spawnSync(shellBin, shellArgs, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const elapsedMs = Date.now() - startedAt;
  const stdout = String(res.stdout || '').trim();
  const stderr = String(res.stderr || '').trim();
  const timedOut = Boolean(res.error && /** @type {any} */ (res.error).code === 'ETIMEDOUT');
  const exitCode = res.status;
  const ok = !res.error && exitCode === 0;
  const outputTail = trimDetail([stderr, stdout].filter(Boolean).join('\n'), 400);
  const errorMessage = ok
    ? null
    : timedOut
      ? `verify_cmd timed out after ${timeoutMs}ms`
      : res.error
        ? `verify_cmd error: ${res.error.message}`
        : `verify_cmd exited with code ${exitCode}${outputTail ? `: ${outputTail}` : ''}`;

  return {
    ok,
    cmd,
    exit_code: exitCode,
    timed_out: timedOut,
    elapsed_ms: elapsedMs,
    stdout: trimDetail(stdout, 1000),
    stderr: trimDetail(stderr, 1000),
    output_tail: [stdout, stderr].filter(Boolean).join('\n').slice(-4000),
    error: errorMessage,
  };
}

function resolveTaskWorktreePath(task, sessionsDir) {
  if (typeof task.worktree_path === 'string' && task.worktree_path.trim()) {
    return resolvePath(task.worktree_path.trim());
  }
  if (typeof task.worktree_run_id === 'string' && task.worktree_run_id.trim() && sessionsDir) {
    try {
      const record = readRun(task.worktree_run_id.trim(), sessionsDir, { readonly: true });
      if (typeof record?.worktree_path === 'string' && record.worktree_path.trim()) {
        return resolvePath(record.worktree_path.trim());
      }
    } catch {
      return null;
    }
  }
  return null;
}

function reorderCleanFirstWithinDag(orderedTasks, conflictTaskIds) {
  if (!conflictTaskIds.size || orderedTasks.length <= 1) return orderedTasks;
  const byId = new Map(orderedTasks.map((t) => [t.id, t]));
  const inDegree = new Map();
  const dependents = new Map();
  for (const t of orderedTasks) {
    inDegree.set(t.id, 0);
    dependents.set(t.id, []);
  }
  for (const t of orderedTasks) {
    for (const dep of t.depends_on || []) {
      if (!byId.has(dep)) continue;
      inDegree.set(t.id, (inDegree.get(t.id) || 0) + 1);
      dependents.get(dep).push(t.id);
    }
  }
  const idxMap = new Map(orderedTasks.map((t, i) => [t.id, i]));
  const ready = orderedTasks.filter((t) => inDegree.get(t.id) === 0);
  const out = [];
  while (ready.length) {
    // Prefer conflict-free tasks before conflicted ones while preserving topological order & stability.
    ready.sort((a, b) => {
      const ca = conflictTaskIds.has(a.id) ? 1 : 0;
      const cb = conflictTaskIds.has(b.id) ? 1 : 0;
      if (ca !== cb) return ca - cb;
      return (idxMap.get(a.id) ?? 0) - (idxMap.get(b.id) ?? 0);
    });
    const next = ready.shift();
    out.push(next);
    for (const depId of dependents.get(next.id) || []) {
      const deg = (inDegree.get(depId) || 1) - 1;
      inDegree.set(depId, deg);
      if (deg === 0) ready.push(byId.get(depId));
    }
  }
  return out.length === orderedTasks.length ? out : orderedTasks;
}

function buildPreflightReport(orderedTasks, targetCwd, resolvedSessionsDir, { env, includeUntracked }) {
  const tasks = [];
  const conflictTaskIds = new Set();
  const fileOwners = new Map();
  for (const task of orderedTasks) {
    const wtPath = resolveTaskWorktreePath(task, resolvedSessionsDir);
    if (!wtPath || !existsSync(wtPath)) {
      tasks.push({ task_id: task.id, has_conflicts: false, conflicts: [], touched_files: [], skipped: 'missing_worktree' });
      continue;
    }
    try {
      const pred = predictWorktreeMergeConflicts(wtPath, targetCwd, { env, includeUntracked });
      if (pred.has_conflicts) conflictTaskIds.add(task.id);
      for (const file of pred.touched_files || []) {
        if (!fileOwners.has(file)) fileOwners.set(file, []);
        fileOwners.get(file).push(task.id);
      }
      tasks.push({
        task_id: task.id,
        has_conflicts: pred.has_conflicts,
        conflicts: pred.conflicts,
        touched_files: pred.touched_files,
        mode: pred.mode,
      });
    } catch (err) {
      tasks.push({ task_id: task.id, has_conflicts: false, conflicts: [], touched_files: [], error: trimDetail(err?.message || String(err), 200) });
    }
  }
  const pairwiseOverlaps = [];
  for (const [file, owners] of fileOwners) {
    if (owners.length > 1) pairwiseOverlaps.push({ file, task_ids: owners });
  }
  return {
    clean_count: tasks.filter((t) => !t.has_conflicts && !t.skipped && !t.error).length,
    conflict_count: conflictTaskIds.size,
    conflict_task_ids: [...conflictTaskIds],
    pairwise_overlaps: pairwiseOverlaps,
    tasks,
  };
}

export async function runSwarmMergeQueue({
  dbPath,
  sessionsDir,
  swarmId,
  cwd,
  fallbackCwd = null,
  taskIds = null,
  dryRun = false,
  threeWay = true,
  includeUntracked = true,
  verifyCmd = null,
  verifyTimeoutMs = 120_000,
  postToBoard = true,
  actor = 'integrator',
  configPath, approval_policy, require_approval, owned_paths,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const resolvedDbPath = resolveTaskDbPath(dbPath || resolveSwarmDbPath(sessionsDir));
  const resolvedSessionsDir = sessionsDir || (resolvedDbPath !== ':memory:' ? dirname(resolvePath(resolvedDbPath)) : null);
  const db = openSwarmDbAtPath(resolvedDbPath);

  try {
    const swarmRow = db.get('SELECT * FROM swarms WHERE id = ?', id);
    const targetCwdRaw = (typeof cwd === 'string' && cwd.trim())
      || swarmRow?.cwd
      || (typeof fallbackCwd === 'string' && fallbackCwd.trim())
      || null;
    if (!targetCwdRaw) {
      throw new Error(`Merge queue requires a target repository cwd for swarm '${id}'.`);
    }
    const targetCwd = resolvePath(targetCwdRaw);

    const { tasks: allTasks } = listSwarmTasks(resolvedDbPath, id, { db });
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const statusById = new Map(allTasks.map((t) => [t.id, t.status]));

    let selected;
    if (Array.isArray(taskIds) && taskIds.length) {
      selected = [];
      for (const rawId of taskIds) {
        const cleanId = String(rawId || '').trim();
        const task = byId.get(cleanId);
        if (!task) throw new Error(`Task '${cleanId}' not found in swarm '${id}'.`);
        selected.push(task);
      }
    } else {
      selected = allTasks.filter((t) => t.status === 'review');
    }

    const candidates = [];
    const skipped = [];
    for (const task of selected) {
      if (!task.worktree_path && !task.worktree_run_id) {
        skipped.push({
          task_id: task.id,
          title: task.title,
          owner: task.owner,
          outcome: 'skipped',
          reason: 'no_worktree',
        });
      } else {
        candidates.push(task);
      }
    }

    const topoOrdered = topologicalSortTasks(candidates);
    const preflight = buildPreflightReport(topoOrdered, targetCwd, resolvedSessionsDir, { env, includeUntracked });
    const ordered = reorderCleanFirstWithinDag(topoOrdered, new Set(preflight.conflict_task_ids));
    const results = [];
    const dryRunPassedIds = new Set();

    let mergedCount = 0;
    let blockedCount = 0;
    let dryRunOkCount = 0;
    let conflictCount = 0;
    let aborted = false;
    let abortReason = null;

    for (const task of ordered) {
      const unmetDeps = (task.depends_on || []).filter((depId) => {
        const st = statusById.get(depId);
        if (st === 'merged') return false;
        if (dryRun && dryRunPassedIds.has(depId)) return false;
        return true;
      });

      if (unmetDeps.length) {
        const blocking = unmetDeps.map((depId) => ({
          id: depId,
          status: statusById.get(depId) || 'missing',
        }));
        skipped.push({
          task_id: task.id,
          title: task.title,
          owner: task.owner,
          outcome: 'skipped',
          reason: 'unmet_dependency',
          blocking_dependencies: blocking,
        });
        continue;
      }

      const wtPath = resolveTaskWorktreePath(task, resolvedSessionsDir);
      if (!wtPath || !existsSync(wtPath)) {
        const detail = `Worktree path not found for task '${task.id}' (worktree_path=${task.worktree_path || 'null'}, worktree_run_id=${task.worktree_run_id || 'null'}).`;
        if (dryRun) {
          conflictCount += 1;
          results.push({
            task_id: task.id,
            title: task.title,
            owner: task.owner,
            worktree_path: wtPath,
            outcome: 'conflict',
            failure_stage: 'worktree',
            error: detail,
          });
          continue;
        }
        completeSwarmTask(resolvedDbPath, id, task.id, {
          owner: task.owner || actor,
          status: 'blocked',
          worktree_run_id: task.worktree_run_id,
          worktree_path: wtPath || task.worktree_path,
          notes: detail,
        }, { db, force: true });
        statusById.set(task.id, 'blocked');
        let boardSeq = null;
        if (postToBoard) {
          const mention = task.owner ? `@${task.owner}` : '@coordinator';
          const msg = await postBoardMessage(id, {
            from: actor,
            kind: 'message',
            text: `${mention} [rebase] Task ${task.id} failed merge/verify: ${detail}`,
            meta: { merge_queue: true, task_id: task.id, stage: 'worktree' },
          }, { db, skipRateLimit: true });
          boardSeq = msg.seq;
        }
        blockedCount += 1;
        results.push({
          task_id: task.id,
          title: task.title,
          owner: task.owner,
          worktree_path: wtPath,
          outcome: 'blocked',
          failure_stage: 'worktree',
          error: detail,
          rolled_back: false,
          board_seq: boardSeq,
        });
        continue;
      }

      if (dryRun) {
        try {
          const checkRes = applyShareWorktree(wtPath, targetCwd, {
            checkOnly: true,
            threeWay,
            includeUntracked,
            env,
          });
          dryRunPassedIds.add(task.id);
          dryRunOkCount += 1;
          results.push({
            task_id: task.id,
            title: task.title,
            owner: task.owner,
            worktree_path: wtPath,
            outcome: 'dry_run_ok',
            changed: Boolean(checkRes.changed),
            three_way: Boolean('three_way' in checkRes && checkRes.three_way),
          });
        } catch (err) {
          conflictCount += 1;
          results.push({
            task_id: task.id,
            title: task.title,
            owner: task.owner,
            worktree_path: wtPath,
            outcome: 'conflict',
            failure_stage: 'merge',
            error: trimDetail(err?.message || String(err)),
          });
        }
        continue;
      }

      const effectiveVerifyCmd = (typeof task.verify_cmd === 'string' && task.verify_cmd.trim())
        || (typeof verifyCmd === 'string' && verifyCmd.trim())
        || null;

      let failureStage = 'merge';
      let applyRes = null;
      let verifyResult = null;

      try {
        applyRes = await applyShareWorktree(wtPath, targetCwd, {
          threeWay, includeUntracked, env, sessionsDir: resolvedSessionsDir, configPath,
          source_kind: 'swarm_queue', swarm_id: id, run_id: task.worktree_run_id,
          approval_policy, require_approval, owned_paths: task.owned_paths?.length ? task.owned_paths : owned_paths,
          host_conversation_id: swarmRow?.host_conversation_id, verify_cmd: effectiveVerifyCmd,
          checkpoint: () => createWorkspaceCheckpoint(targetCwd, { env, captureIndex: true }),
          verify: (cmd) => runVerifyCommand(targetCwd, cmd, { env, timeoutMs: verifyTimeoutMs }),
          rollback: (checkpoint) => rollbackWorkspaceCheckpoint(targetCwd, checkpoint.oid, { env, indexOid: checkpoint.index_oid }),
        });
        verifyResult = applyRes.verify;

        const usedThreeWay = Boolean(applyRes && 'three_way' in applyRes && applyRes.three_way);
        const mergeNoteParts = [
          applyRes?.changed ? `applied${usedThreeWay ? ' (3-way)' : ''}` : 'no diff changes',
          verifyResult ? `verify ok (${verifyResult.elapsed_ms}ms)` : null,
        ].filter(Boolean);

        completeSwarmTask(resolvedDbPath, id, task.id, {
          owner: task.owner || actor,
          status: 'merged',
          worktree_run_id: task.worktree_run_id,
          worktree_path: wtPath,
          notes: `Merged via merge-queue: ${mergeNoteParts.join('; ')}`,
        }, { db, force: true });
        statusById.set(task.id, 'merged');

        let boardSeq = null;
        if (postToBoard) {
          const msg = await postBoardMessage(id, {
            from: actor,
            kind: 'summary',
            text: `[merged] #${task.id} ${task.title} (${mergeNoteParts.join(', ')})`,
            meta: { merge_queue: true, task_id: task.id, checkpoint_oid: applyRes.checkpoint_oid },
          }, { db, skipRateLimit: true });
          boardSeq = msg.seq;
        }

        mergedCount += 1;
        results.push({
          task_id: task.id,
          title: task.title,
          owner: task.owner,
          worktree_path: wtPath,
          outcome: 'merged',
          checkpoint_oid: applyRes.checkpoint_oid,
          receipt_id: applyRes.receipt_id, publish_receipt: applyRes.publish_receipt,
          changed: Boolean(applyRes?.changed),
          three_way: usedThreeWay,
          verify: verifyResult,
          board_seq: boardSeq,
        });
      } catch (err) {
        if (applyRes) throw Object.assign(err, { receipt_id: applyRes.receipt_id, publish_receipt: applyRes.publish_receipt });
        if (err.verify) { failureStage = 'verify'; verifyResult = err.verify; }
        const failureDetail = trimDetail(err?.message || String(err));

        completeSwarmTask(resolvedDbPath, id, task.id, {
          owner: task.owner || actor,
          status: 'blocked',
          worktree_run_id: task.worktree_run_id,
          worktree_path: wtPath,
          notes: `Failed ${failureStage}: ${failureDetail}`,
        }, { db, force: true });
        statusById.set(task.id, 'blocked');

        let boardSeq = null;
        if (postToBoard) {
          const mention = task.owner ? `@${task.owner}` : '@coordinator';
          const msg = await postBoardMessage(id, {
            from: actor,
            kind: 'message',
            text: `${mention} [rebase] Task ${task.id} failed merge/verify: ${failureDetail}`,
            meta: {
              merge_queue: true,
              task_id: task.id,
              stage: failureStage,
              checkpoint_oid: err.checkpoint_oid,
              rolled_back: Boolean(err.rollback_confirmed),
            },
          }, { db, skipRateLimit: true });
          boardSeq = msg.seq;
        }

        blockedCount += 1;
        const rollbackConfirmed = err?.rollback_confirmed ?? err?.publish_receipt?.rollback_confirmed ?? null;
        const rollbackError = err?.rollback_error ?? err?.publish_receipt?.rollback_error ?? null;
        const rollbackFailed = rollbackConfirmed === false || err?.publish_receipt?.status === 'rollback_failed';
        results.push({
          task_id: task.id,
          title: task.title,
          owner: task.owner,
          worktree_path: wtPath,
          outcome: 'blocked',
          failure_stage: failureStage,
          error: failureDetail,
          checkpoint_oid: err.checkpoint_oid,
          receipt_id: err.receipt_id, publish_receipt: err.publish_receipt,
          rolled_back: Boolean(err.rollback_confirmed),
          rollback_confirmed: rollbackConfirmed,
          rollback_error: rollbackError,
          verify: verifyResult,
          board_seq: boardSeq,
        });
        if (rollbackFailed) {
          aborted = true;
          abortReason = 'rollback_failed';
          break;
        }
      }
    }

    const ok = !aborted && blockedCount === 0 && conflictCount === 0;
    return {
      ok,
      merge_queue: true,
      swarm_id: id,
      cwd: targetCwd,
      dry_run: Boolean(dryRun),
      three_way: Boolean(threeWay),
      verify_cmd: verifyCmd || null,
      order: ordered.map((t) => t.id),
      preflight,
      aborted,
      abort_reason: abortReason,
      summary: {
        queued: ordered.length,
        merged: mergedCount,
        blocked: blockedCount,
        dry_run_ok: dryRunOkCount,
        conflicts: conflictCount,
        skipped: skipped.length,
      },
      results,
      skipped,
      ...(!ok ? {
        error: aborted
          ? `Merge queue aborted (${abortReason}) after task '${results.at(-1)?.task_id || 'unknown'}' left target workspace unverified/dirty.`
          : dryRun
            ? `Merge queue dry-run detected ${conflictCount} conflict(s).`
            : `Merge queue blocked ${blockedCount} task(s). See individual publish receipts.`,
      } : {}),
    };
  } finally {
    db.close();
  }
}
