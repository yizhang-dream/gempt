import { existsSync } from 'node:fs';
import {
  createHandoffPacket, renderHandoffPacketPrompt, resolveRepoContext, saveHandoffPacket, validateHandoffPacket,
} from './handoff-packet.mjs';
import { readRunCached } from './live-service.mjs';
import { ACTIVE_STATES, readRun, stateEntries } from './runs.mjs';
import { resolvePath } from './state.mjs';

export const RESCUABLE_STATES = new Set(['failed', 'interrupted', 'stalled', 'error', 'timed_out', 'outcome_unknown', 'cancelled']);

function normPathKey(dir) {
  const resolved = resolvePath(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isRescuableRun(record) {
  if (!record || typeof record !== 'object') return false;
  if (RESCUABLE_STATES.has(String(record.state || '').toLowerCase())) return true;
  if (record.verify_status === 'failed') return true;
  if (record.verification?.status === 'failed') return true;
  return false;
}

function runTimestampMs(record, fallbackMs = 0) {
  const parsed = Date.parse(record.finished_at || record.updated_at || record.started_at || record.created_at || '');
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

export function findLatestRescuableRun({ sessionsDir, cwd = process.cwd(), scanLimit = 100 } = /** @type {Record<string, any>} */ ({})) {
  const repoKeyCache = new Map();
  const cachedRepoKey = (dir) => {
    if (!dir) return null;
    const key = normPathKey(dir);
    if (repoKeyCache.has(key)) return repoKeyCache.get(key);
    const ctx = resolveRepoContext(resolvePath(dir));
    const val = ctx?.repo_key || null;
    repoKeyCache.set(key, val);
    return val;
  };
  const runRepoKey = (record) => {
    for (const dir of [record.source_cwd, record.cwd, record.worktree_path].filter(Boolean)) {
      const k = cachedRepoKey(dir);
      if (k) return k;
    }
    return null;
  };

  const targetCwdKey = cwd ? normPathKey(cwd) : null;
  const targetRepoKey = cwd ? cachedRepoKey(cwd) : null;

  let bestScoped = null;
  let bestGlobal = null;
  const entries = stateEntries(sessionsDir).slice(0, scanLimit);
  for (const entry of entries) {
    let record;
    try {
      record = readRunCached(entry.id, sessionsDir, { stat: entry.stat, readonly: true });
    } catch {
      continue;
    }
    if (!isRescuableRun(record)) continue;
    const ts = runTimestampMs(record, entry.stat?.mtimeMs || 0);
    if (!bestGlobal || ts > bestGlobal.ts) bestGlobal = { record, ts };
    const matchesCwd = Boolean(targetCwdKey && [record.cwd, record.source_cwd, record.worktree_path]
      .filter(Boolean)
      .some((dir) => normPathKey(dir) === targetCwdKey));
    const matchesRepo = !matchesCwd && Boolean(targetRepoKey && runRepoKey(record) === targetRepoKey);
    if (matchesCwd || matchesRepo) {
      if (!bestScoped || ts > bestScoped.ts) bestScoped = { record, ts };
    }
  }
  return {
    run: bestScoped?.record || null,
    other_repo_latest: !bestScoped && bestGlobal ? {
      run_id: bestGlobal.record.run_id,
      state: bestGlobal.record.state,
      cwd: bestGlobal.record.source_cwd || bestGlobal.record.cwd || null,
    } : null,
  };
}

function stripPorcelainPrefix(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  // Handle git status --porcelain entries like " M path/to/file" or "R  old -> new".
  const renamed = /^[MADRCUT?!]{1,2}\s+.+?\s+->\s+(.+)$/.exec(text);
  if (renamed?.[1]) return renamed[1].trim();
  const prefixed = /^[MADRCUT?!]{1,2}\s+(.+)$/.exec(text);
  if (prefixed?.[1] && !existsSync(text)) return prefixed[1].trim();
  return text;
}

function collectTouchedFiles(record) {
  const items = [];
  const lists = [
    record.touched_files,
    record.progress?.touched_files,
    record.result?.touched_files,
    record.progress?.partial_evidence?.touched_files,
    record.changed_files,
    record.result?.changed_files,
    record.files,
    record.progress?.files,
    record.result?.files,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        const clean = stripPorcelainPrefix(item);
        if (clean) items.push(clean);
      } else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
        items.push({ ...item, path: stripPorcelainPrefix(item.path) });
      }
    }
  }
  return items;
}

function collectCommands(record) {
  const out = [];
  const lists = [
    record.commands,
    record.progress?.recent_commands,
    record.progress?.commands,
    record.progress?.partial_evidence?.recent_commands,
    record.result?.commands,
    record.result?.failed_commands,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === 'string' && entry.trim()) out.push({ cmd: entry.trim(), ok: true, summary: '' });
      else if (entry && typeof entry === 'object') out.push(entry);
    }
  }
  if (record.verification?.command) {
    out.push({
      cmd: String(record.verification.command),
      ok: record.verification.status === 'passed',
      summary: String(record.verification.summary || record.verification.error || record.verification.status || ''),
    });
  }
  return out;
}

function resolveTargetCwd(sourceRun, fallbackCwd, workspace) {
  // When --workspace share is explicitly requested, branch from source_cwd rather than nesting inside an old worktree.
  const candidates = workspace === 'share'
    ? [sourceRun.source_cwd, sourceRun.cwd, fallbackCwd, sourceRun.worktree_path]
    : [sourceRun.worktree_path, sourceRun.source_cwd, sourceRun.cwd, fallbackCwd];
  for (const dir of candidates) {
    if (dir && existsSync(resolvePath(dir))) return resolvePath(dir);
  }
  throw new Error(`No existing workspace directory found to rescue run ${sourceRun.run_id}.`);
}

export function buildRescuePlan({
  runId = '',
  sessionsDir,
  cwd = process.cwd(),
  extraGoal = '',
  cli = undefined,
  model = undefined,
  tier = undefined,
  workspace = undefined,
  timeoutSec = undefined,
  hostConversationId = undefined,
  geminiFamily = undefined,
  dryRun = false,
} = /** @type {Record<string, any>} */ ({})) {
  let sourceRun = null;
  if (runId && String(runId).trim()) {
    sourceRun = readRun(String(runId).trim(), sessionsDir, { readonly: true });
    if (ACTIVE_STATES.has(sourceRun.state)) {
      throw new Error(`Cannot rescue active run ${sourceRun.run_id} (state=${sourceRun.state}). Interrupt it first with \`gempt interrupt ${sourceRun.run_id}\`.`);
    }
  } else {
    const found = findLatestRescuableRun({ sessionsDir, cwd });
    if (!found.run) {
      const hint = found.other_repo_latest
        ? ` Latest failed run in another repo: ${found.other_repo_latest.run_id} (${found.other_repo_latest.cwd || 'unknown'}). Pass its RUN_ID explicitly to rescue it.`
        : '';
      throw new Error(`No failed or interrupted run found for ${resolvePath(cwd)}.${hint}`);
    }
    sourceRun = found.run;
  }

  const resolvedWorkspace = workspace || 'inherit';
  const targetCwd = resolveTargetCwd(sourceRun, cwd, resolvedWorkspace);

  const priorGoal = String(sourceRun.goal || sourceRun.title || '').trim();
  const failureReason = String(
    sourceRun.error || sourceRun.error_reason || sourceRun.progress?.last_error || sourceRun.verify_status || sourceRun.state || 'unknown failure',
  ).trim();
  const openRisks = [
    `Prior run ${sourceRun.run_id} ended with state=${sourceRun.state}: ${failureReason}`,
  ];
  if (sourceRun.progress?.loop_warning) {
    openRisks.push(`Loop guard warning: ${sourceRun.progress.loop_warning}`);
  }
  if (sourceRun.verify_status === 'failed' || sourceRun.verification?.status === 'failed') {
    openRisks.push(`Prior verification failed${sourceRun.verification?.command ? ` (${sourceRun.verification.command})` : ''}.`);
  }

  const priorText = String(
    sourceRun.text
    || sourceRun.result?.text
    || sourceRun.progress?.last_message
    || sourceRun.progress?.partial_evidence?.last_message
    || '',
  ).trim();

  const packet = createHandoffPacket({
    cwd: targetCwd,
    run_id: sourceRun.run_id,
    session_id: sourceRun.session_id || null,
    swarm_id: sourceRun.swarm_id || null,
    from_cli: sourceRun.cli || null,
    from_model: sourceRun.model || null,
    from_worker: sourceRun.swarm_agent || sourceRun.worker_name || null,
    host_id: sourceRun.host_conversation_id || null,
    goal: priorGoal || `Rescue run ${sourceRun.run_id}`,
    touched_files: collectTouchedFiles(sourceRun),
    verified_commands: collectCommands(sourceRun),
    open_risks: openRisks,
    summary: priorText.slice(0, 1200) || `Rescuing interrupted/failed run ${sourceRun.run_id}.`,
  });

  const validation = validateHandoffPacket(packet, targetCwd);
  const renderedPacket = renderHandoffPacketPrompt(packet, validation);

  const promptParts = [
    `Rescue task inherited from ${sourceRun.state} run \`${sourceRun.run_id}\`${sourceRun.cli ? ` (prior cli=${sourceRun.cli}${sourceRun.model ? `, model=${sourceRun.model}` : ''})` : ''}.`,
    `Failure reason: ${failureReason}`,
    'Diagnose the failure, avoid repeating the exact failing loop/step, verify the fix, and finish the goal cleanly.',
  ];
  if (extraGoal && String(extraGoal).trim()) {
    promptParts.push(`Additional rescue guidance: ${String(extraGoal).trim()}`);
  }
  if (renderedPacket) {
    promptParts.push('', renderedPacket);
  }
  const rescueGoal = promptParts.join('\n');

  let savedPacketPath = null;
  if (!dryRun && sessionsDir) {
    const saved = saveHandoffPacket(sessionsDir, packet, { cwd: targetCwd });
    savedPacketPath = saved?.path || null;
  }

  const dispatchPayload = {
    goal: rescueGoal,
    cwd: targetCwd,
    fresh: true,
    access: sourceRun.access === 'inspect' ? 'inspect' : 'change',
    workspace: resolvedWorkspace,
    title: `rescue:${sourceRun.run_id.slice(0, 12)}`,
    ...(cli ? { cli } : {}),
    ...(model ? { model } : {}),
    ...(tier ? { tier } : {}),
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    ...(hostConversationId ? { host_conversation_id: hostConversationId } : {}),
    ...(geminiFamily ? { gemini_family: geminiFamily } : {}),
    background: true,
    mcp: true,
    expected_report: 'Report concisely: root cause of prior failure, changed files, verification commands/results, and any remaining blockers.',
  };

  return {
    ok: true,
    dry_run: Boolean(dryRun),
    source_run: {
      run_id: sourceRun.run_id,
      state: sourceRun.state,
      cli: sourceRun.cli || null,
      model: sourceRun.model || null,
      error: failureReason,
      cwd: sourceRun.cwd || null,
      worktree_path: sourceRun.worktree_path || null,
    },
    target_cwd: targetCwd,
    handoff_packet_path: savedPacketPath,
    packet,
    validation,
    prompt: rescueGoal,
    dispatch_payload: dispatchPayload,
  };
}
