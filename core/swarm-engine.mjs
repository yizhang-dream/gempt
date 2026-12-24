import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isValidSessionId, resolvePath, withinPath } from './state.mjs';
import {
  DEFAULT_MAX_PACKET_BYTES,
  createHandoffPacket,
  loadLatestHandoffPacket,
  renderHandoffPacketPrompt,
  saveHandoffPacket,
  validateHandoffPacket,
} from './handoff-packet.mjs';
import { removeBranchWorkspace, removeShareWorktree } from './worktrees.mjs';
import { detectAvailableRunners, nativeSessionId, preferredRunnerForModel, runtimeCapabilities } from './runners/registry.mjs';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { sweepSwarmMonitors } from './swarm-monitor.mjs';
import { SIDECAR_URI } from './mcp-app.mjs';
import { readJsonSafe, readMagpieStatus, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { CLI_CHOICES, DEFAULT_UTILITY, TIER_ORDER, VALID_EFFORTS, buildTierView, getConcurrencyPolicy, getExecutionConfig, resolveEffectiveConfig, getWorkSplit, hookStatePath, checkWorkSplitDispatch, workSplitBypass } from './config.mjs';
import { computeCodexWorkerCeiling, formatQuotaFallbackBanner, resolveQuotaWorkSplit } from './codex-guard.mjs';
import { readDispatchContext, readHostContext } from './host-context.mjs';
import {
  ACTIVE_STATES, buildBoardWaitCommand, dispatchRun, interruptRun, readRun, replyToolCall, steerRun, validateExecTimeoutSec,
} from './runs.mjs';
import {
  addWorkerBriefs, claimWorkerWake, archiveChannel, createChannel, listChannels, subscribeChannels, parkWorker, QUOTA_ERROR,
  cleanKilledWorkspace, ensureSwarm, getBoardHead, getSwarmOverview, getWorker, killWorkerRecord, listRoster,
  listUndeliveredForWorker, markDelivered, markRead, postBoardMessage, readBoardMessages, readWorkerTurnPosts, resolveSwarmId,
  setSwarmPlan, setSwarmTitle, updateWorker, validateWorkerName,
} from './swarm-bus.mjs';

import { ALL, MAIN, ROLE_WORKER_RE, effectiveChannels, homeChannelOf, validateChannelName } from './swarm-channels.mjs';

const VALID_SWARM_ACTIONS = ['title', 'plan', 'add', 'status', 'model', 'models', 'kill', 'channel'];
const VALID_BOARD_ACTIONS = ['post', 'read', 'wait', 'roster'];
const VALID_WORKER_ROLES = ['worker', 'scout', 'narrator', 'integrator', 'verifier', 'monitor'];
const DEPENDENCY_PARK_PREFIX = 'board_deps:';
const SUCCESS_RUN_STATES = new Set(['finished', 'done', 'completed', 'succeeded']);
const FAILURE_RUN_STATES = new Set(['failed', 'interrupted', 'stopped', 'cancelled', 'canceled', 'killed', 'timed_out']);

export function defaultEffortForRole(role) {
  const normalized = String(role || '').trim().toLowerCase();
  if (['scout', 'narrator'].includes(normalized)) return 'low';
  if (normalized === 'integrator') return 'medium';
  return undefined;
}

function dependencyMeta(worker) {
  if (worker && Array.isArray(worker.depends_on)) return { depends_on: worker.depends_on };
  const raw = worker?.parked_on;
  if (typeof raw !== 'string' || !raw.startsWith(DEPENDENCY_PARK_PREFIX)) return null;
  try {
    const parsed = JSON.parse(raw.slice(DEPENDENCY_PARK_PREFIX.length));
    return parsed && Array.isArray(parsed.depends_on) ? parsed : null;
  } catch {
    return null;
  }
}

function dependenciesOf(worker) {
  return dependencyMeta(worker)?.depends_on || [];
}

function encodeDependencyMeta(meta) {
  return DEPENDENCY_PARK_PREFIX + JSON.stringify(meta);
}

function normalizeDependsOn(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error('depends_on must be an array of non-empty member names or run IDs.');
  }
  return [...new Set(value.map((item) => item.trim()))];
}

function resolveWorkerEffort(args, role) {
  const explicit = [args.reasoning_effort, args.effort].find((value) => value !== undefined && value !== null && String(value).trim());
  if (explicit === undefined) return defaultEffortForRole(role);
  const effort = String(explicit).trim().toLowerCase();
  if (!VALID_EFFORTS.includes(effort)) throw new Error(`Invalid reasoning_effort '${explicit}'.`);
  return effort;
}

function isRegularWorker(worker) {
  return !['coordinator', 'monitor', 'narrator'].includes(worker.role);
}

function resolveEngineContext(args = /** @type {Record<string, any>} */ ({}), options = /** @type {Record<string, any>} */ ({}), readContext = readHostContext) {
  const env = options.env || process.env;
  const configPath = resolveConfigPath(options.configPath || env.GEMPT_CONFIG);
  const sessionsDir = resolveSessionsDir(options.sessionsDir || env.GEMPT_SESSIONS_DIR);
  const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
  const envRoot = env.GEMPT_WORKSPACE_ROOT?.trim();
  const root = options.root || envRoot;
  const defaultCwd = root && envRoot && withinPath(resolvePath(envRoot), resolvePath(root)) ? envRoot : root;
  const cwd = rawCwd ? (root ? resolve(root, rawCwd) : rawCwd) : defaultCwd;
  const hostCtx = readContext(configPath, cwd);
  const hostConversationId = (typeof args.host_conversation_id === 'string' && args.host_conversation_id.trim())
    || hostCtx.conversation_id || null;
  const geminiFamily = args.gemini_family || (hostConversationId === hostCtx.conversation_id ? hostCtx.gemini_family : undefined);
  return {
    env,
    configPath,
    sessionsDir,
    cwd,
    workspaceRoots: options.workspaceRoots ?? (root ? [root] : null),
    envRoot,
    hostConversationId,
    geminiFamily,
    dispatchRunImpl: options.dispatchRunImpl || dispatchRun,
    steerRunImpl: options.steerRunImpl || steerRun,
    interruptRunImpl: options.interruptRunImpl || interruptRun,
    replyToolCallImpl: options.replyToolCallImpl || replyToolCall,
    readRunImpl: options.readRunImpl || readRun,
    magpieConfigDir: options.magpieConfigDir || env.MAGPIE_CONFIG_DIR,
    probeTimeoutMs: options.probeTimeoutMs,
    agent: options.agent,
  };
}

export function buildWorkerInstructions({ swarmId, workerName, brief, seq, registry = [], channels, role, forkContext, nativeParent, shardInstruction, owner = 'coordinator' } = /** @type {Record<string, any>} */ ({})) {
  const cliRead = 'CLI fallback (identity from env): `gempt board read --seqs N`, `gempt board roster`.';
  const cliWait = 'Idle: board_wait or `gempt board wait --since N` using the highest seq you actually read without gaps. Mentions wake by default; --no-mentions-only includes visible posts. End your turn on `parked: true`.';
  const reporting = [
    `Coordinate via board_post. Before finishing post @${owner} [done] <summary>. For @peer [handoff] <action>, tag only the next actor.`,
    'Read referenced previews with board_read(seqs=[...]). Fully inlined posts need no reread.',
    'Complete companion headers, tests and routine edge cases; report decisions. Reserve ask_gemini for risky/destructive decisions or unresolved requirements.',
    cliRead,
    '`gempt board post "TEXT"`; `gempt board ask "QUESTION"` parks for a reply; `gempt board swarm ACTION [--args-json JSON]` manages helpers.',
    cliWait,
  ];
  const protocol = [
    'Shared message board protocol:',
    ...reporting,
    'Start your slice now. Read before claiming unassigned work. board_read defaults to recent posts oldest first; board_roster lists teammates/states. Never poll.',
    '@name is a wakeup doorbell. Use @all for team decisions/interfaces; peers see unaddressed posts on wake. Keep [progress] short, cite #seq, skip greetings, acknowledgments and your own posts.',
    'Screenshot: /absolute/path/to/file.png | caption',
    'Use board_swarm to give each helper a scoped brief and workspace. Use board_join for receipts. Your active helpers are reclaimed when your run ends.',
    'Inherit model by default; switch for quota/user requests in the same logical session. Post before waiting; ending a turn already parks you.',
  ];
  return [
    ...(role === 'narrator' ? [
      'Narrator: observe only via board_read/board_wait. Never post or take worker tasks. Publish Overview via board_publish_view; acknowledge feedback with feedback_ack.through_seq and feedback_ack.text.',
      cliRead,
      '`gempt board swarm status`, `gempt board swarm models`; pipe {"view":{...}, "html":"..."} (html optional) to `gempt board publish-view --args-json -`.',
      cliWait,
    ] : nativeParent ? [`Everything before this turn is @${nativeParent}'s context. Do not redo its work or answer its old requests.`] : protocol),
    '',
    '## Assignment',
    brief,
    ...(owner === 'coordinator' ? [] : [`- Report your result to @${owner} [done].`]),
    ...(registry.some((r) => !r.archived) || channels?.length ? [
      `The board is split into channels, one per work area. You see #main, ${effectiveChannels(role, channels, workerName).map((c) => c === ALL ? 'all channels' : '#' + c).join(', ') || 'your own posts'}, and any post that names you.`,
      `Post your area's work in #${homeChannelOf(role, channels, registry)} by default. Use #main for results, decisions and asks of other areas. @name reaches anyone across channels. board_read with channel reads another channel. @#channel calls on its members.`,
    ] : []),
    ...(forkContext ? [forkContext] : []),
    `Worker identity: @${workerName}`,
    `Swarm: ${swarmId}`,
    `Opening brief: #${seq}`,
    ...(shardInstruction ? [shardInstruction] : []),
    ...(nativeParent && role !== 'narrator' ? ['', 'Shared message board protocol:', ...reporting] : []),
  ].join('\n');
}

export function boundForkHistory(messages, { maxPosts = 40, maxChars = 16_000, handoffPrompt = '' } = /** @type {Record<string, any>} */ ({})) {
  const handoffBlock = typeof handoffPrompt === 'string' && handoffPrompt.trim()
    ? handoffPrompt.trim().slice(0, Math.min(8192, maxChars))
    : '';
  const historyBudget = handoffBlock
    ? Math.max(0, maxChars - handoffBlock.length - (messages.length ? 2 : 0))
    : maxChars;
  if (!messages.length) return handoffBlock;
  if (historyBudget <= 0) return handoffBlock;

  const marker = '[earlier history truncated]';
  const start = Math.max(0, messages.length - maxPosts);
  const selected = [];
  let used = 0;
  let truncated = messages.length > maxPosts;
  for (let index = messages.length - 1; index >= start && selected.length < maxPosts; index--) {
    const separator = selected.length ? 1 : 0;
    const markerReserve = marker.length + 1;
    const available = historyBudget - used - separator - markerReserve;
    if (available <= 0) { truncated = true; break; }
    const full = `#${messages[index].seq} ${messages[index].text}`;
    const line = full.length > available ? full.slice(-available) : full;
    if (line !== full) truncated = true;
    selected.unshift(line);
    used += separator + line.length;
    if (line !== full) break;
  }
  const rawHistory = [truncated ? marker : '', ...selected].filter(Boolean).join('\n');
  return [handoffBlock, rawHistory].filter(Boolean).join('\n\n');
}

function extractDecisionsFromTexts(texts) {
  const out = [];
  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.trim().replace(/^[-*•]\s*/, '');
      if (/\b(?:decision|root cause|diagnosis|finding|chose|fixed|verified)\b\s*[:—-]/i.test(clean)) {
        out.push(clean);
      }
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function recordWorkerTurnHandoff({
  swarmId,
  swarmAgent,
  worker,
  runId,
  sessionId,
  outcome,
  result,
  errText,
  authored,
  lastReport,
  autoPost,
  sessionsDir,
}) {
  if (!sessionsDir || ['monitor', 'narrator'].includes(worker?.role)) return null;
  try {
    const packetCwd = worker?.worktree_path || outcome?.cwd || worker?.source_cwd || '';
    const hasDiskCwd = Boolean(packetCwd && existsSync(packetCwd));
    const touchedFiles = [];
    for (const list of [
      outcome?.changed_files,
      result?.changed_files,
      outcome?.progress?.touched_files,
      result?.touched_files,
    ]) {
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file === 'string' && file.trim() && !touchedFiles.includes(file.trim())) {
          touchedFiles.push(file.trim());
        }
      }
    }
    const rawCommands = [
      ...(Array.isArray(result?.commands) ? result.commands : []),
      ...(Array.isArray(outcome?.result?.commands) ? outcome.result.commands : []),
      ...(Array.isArray(outcome?.progress?.recent_commands) ? outcome.progress.recent_commands : []),
    ];
    if (outcome?.verify_cmd && outcome?.verify_status) {
      rawCommands.push({
        cmd: outcome.verify_cmd,
        ok: outcome.verify_status === 'passed',
        summary: `verify=${outcome.verify_status}`,
      });
    }
    const summaryText = stripSummaryHeader(
      lastReport?.text || result?.text || outcome?.progress?.last_message || autoPost?.text || errText || '',
    );
    const keyDecisions = extractDecisionsFromTexts([
      ...authored.map((m) => m.text),
      summaryText,
    ]);
    const openRisks = [];
    if (errText) openRisks.push(`Turn ended with error: ${errText}`);
    if (outcome?.verify_status && outcome.verify_status !== 'passed') {
      openRisks.push(`Verification status: ${outcome.verify_status}`);
    }
    if (!summaryText && !touchedFiles.length && !rawCommands.length && !openRisks.length && !worker?.brief) {
      return null;
    }
    return saveHandoffPacket(sessionsDir, {
      ...(hasDiskCwd ? { cwd: packetCwd } : { repo_key: worker?.source_cwd || swarmId }),
      session_id: result?.session_id || sessionId || worker?.session_id || null,
      swarm_id: swarmId,
      from_worker: swarmAgent,
      run_id: runId || worker?.run_id || null,
      from_cli: result?.cli || outcome?.cli || worker?.cli || null,
      from_model: result?.model || outcome?.model || worker?.model || null,
      goal: worker?.brief || worker?.task_summary || outcome?.goal || '',
      touched_files: touchedFiles,
      verified_commands: rawCommands,
      key_decisions: keyDecisions,
      open_risks: openRisks,
      summary: summaryText,
    }, { maxBytes: DEFAULT_MAX_PACKET_BYTES });
  } catch {
    return null;
  }
}

function buildSwarmForkHandoffPrompt({
  swarmId,
  parentName,
  parentWorker,
  session,
  memory,
  cwd,
  sessionsDir,
}) {
  const forkCwd = cwd || parentWorker?.worktree_path || parentWorker?.source_cwd || '';
  const hasDiskCwd = Boolean(forkCwd && existsSync(forkCwd));
  let packet = null;
  let validation = null;

  if (sessionsDir) {
    const queries = [
      { ...(hasDiskCwd ? { cwd: forkCwd } : {}), swarmId, fromWorker: parentName, ...(parentWorker?.session_id ? { sessionId: parentWorker.session_id } : {}) },
      { ...(hasDiskCwd ? { cwd: forkCwd } : {}), swarmId, fromWorker: parentName },
      { swarmId, fromWorker: parentName },
    ];
    for (const query of queries) {
      const candidate = loadLatestHandoffPacket(sessionsDir, query);
      if (!candidate) continue;
      const checked = validateHandoffPacket(candidate, hasDiskCwd ? forkCwd : null);
      if (checked.usable) {
        packet = candidate;
        validation = checked;
        break;
      }
    }
  }

  if (!packet) {
    const touchedFiles = [];
    for (const list of [
      session?.changed_files,
      session?.result?.changed_files,
      session?.progress?.touched_files,
      session?.result?.touched_files,
    ]) {
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file === 'string' && file.trim() && !touchedFiles.includes(file.trim())) {
          touchedFiles.push(file.trim());
        }
      }
    }
    const commands = [
      ...(Array.isArray(session?.result?.commands) ? session.result.commands : []),
      ...(Array.isArray(session?.progress?.recent_commands) ? session.progress.recent_commands : []),
    ];
    const lastReply = session?.turns?.findLast((turn) => turn.role === 'assistant')?.content || session?.result?.text || '';
    const lastBoardText = memory.at(-1)?.text || '';
    const summary = stripSummaryHeader(lastBoardText || (typeof lastReply === 'string' ? lastReply : ''));
    const goal = parentWorker?.brief || parentWorker?.task_summary || '';
    const openRisks = parentWorker?.error ? [`Parent worker error: ${parentWorker.error}`] : [];
    const keyDecisions = extractDecisionsFromTexts([...memory.map((m) => m.text), summary]);
    if (!goal && !summary && !touchedFiles.length && !commands.length && !openRisks.length) {
      return '';
    }
    packet = createHandoffPacket({
      ...(hasDiskCwd ? { cwd: forkCwd } : { repo_key: parentWorker?.source_cwd || swarmId }),
      session_id: parentWorker?.session_id || session?.session_id || null,
      swarm_id: swarmId,
      from_worker: parentName,
      from_cli: session?.cli || parentWorker?.cli || null,
      from_model: session?.model || parentWorker?.model || null,
      goal,
      touched_files: touchedFiles,
      verified_commands: commands,
      key_decisions: keyDecisions,
      open_risks: openRisks,
      summary,
    }, { maxBytes: DEFAULT_MAX_PACKET_BYTES });
    validation = validateHandoffPacket(packet, hasDiskCwd ? forkCwd : null);
  }

  return renderHandoffPacketPrompt(packet, validation, { maxBytes: DEFAULT_MAX_PACKET_BYTES });
}

async function withHeadNudge(goal, swarmId, worker, sessionsDir, delivery = /** @type {Record<string, any>} */ ({})) {
  const covered = new Set(delivery.inline), referenced = new Set(delivery.referenced);
  const recent = await readBoardMessages(swarmId, { viewer: worker.name, since: worker.last_read_seq, sessionsDir,
    advanceCursor: false, includeControl: false, limit: Infinity });
  const unread = recent.filter(msg => msg.from_agent !== worker.name);
  const firstGap = unread.findIndex(msg => !covered.has(msg.seq));
  const through = firstGap < 0 ? unread.at(-1) : unread[firstGap - 1];
  const missing = unread.filter(msg => !covered.has(msg.seq) && !referenced.has(msg.seq));
  if (missing.length) goal += `\n\n[board] Other unread posts: board_read(seqs=[${missing.slice(0, 20).map(msg => msg.seq)}]) before parking.`;
  return { goal, readThrough: through?.seq };
}

function formatBoardMessagesForWorker(messages) {
  const inline = [], referenced = [], lines = [];
  let remaining = 3000;
  for (const msg of messages) {
    const bytes = Buffer.byteLength(msg.text);
    const kind = msg.meta?.model_switch ? '' : ` (${msg.kind})`;
    const header = `[Board #${msg.seq} from @${msg.from_agent}${kind}]`;
    if (bytes <= 1500 && bytes <= remaining) {
      remaining -= bytes;
      inline.push(msg.seq);
      lines.push(`${header}\n${msg.text}`);
    } else {
      referenced.push(msg.seq);
      const prefix = Buffer.from(msg.text.slice(0, 96)).subarray(0, Math.min(96, remaining));
      const preview = new TextDecoder().decode(prefix, { stream: true });
      remaining -= Buffer.byteLength(preview);
      lines.push(`${header} Preview: ${preview}…`);
    }
  }
  if (inline.length) lines.push(`Fully inlined #${inline.join(', #')}; no board_read needed for these posts.`);
  if (referenced.length) lines.push(`Fetch full posts with board_read(seqs=[${referenced.join(',')}]).`);
  return { text: lines.join('\n\n'), inline, referenced };
}

function stripSummaryHeader(text) {
  const raw = String(text || '').trim();
  return raw.replace(/^\[mode=[^\]]+\]\s*/i, '').trim();
}

function compactRosterItem(worker) {
  return {
    name: worker.name,
    state: worker.state,
    cli: worker.cli,
    model: worker.model,
    desired_model: worker.desired_model,
    applied_model: worker.applied_model,
    tail_from_seq: worker.tail_from_seq,
    timeout_sec: worker.timeout_sec,
    conversation_id: worker.role === 'coordinator' ? worker.session_id : null,
    tier: worker.tier,
    implicit: worker.implicit,
    board_capable: worker.board_capable ?? false,
    access: worker.access,
    workspace: worker.workspace,
    worktree_path: worker.worktree_path,
    run_id: worker.run_id,
    session_id: worker.session_id,
    task_summary: worker.task_summary,
    role: worker.role,
    added_by: worker.added_by,
    parent_run_id: worker.parent_run_id,
    fork_mode: worker.fork_mode,
    channels: effectiveChannels(worker.role, worker.channels, worker.name),
    wake_mode: worker.wake_mode,
    wait_since: worker.wait_since,
    last_read_seq: worker.last_read_seq,
    quota_paused_seq: worker.quota_paused_seq,
    unread: worker.unread,
    last_post_seq: worker.last_post_seq,
    last_post_time: worker.last_post_time,
    last_seq: worker.last_seq,
    parked_on: worker.parked_on,
    error: worker.error,
    ...(dependenciesOf(worker).length ? { depends_on: dependenciesOf(worker), blocked_on_deps: worker.state === 'waiting' } : {}),
  };
}

function resolvePendingCallId(worker, sessionsDir, readRunImpl) {
  if (worker.run_id) {
    try {
      const rec = readRunImpl(worker.run_id, sessionsDir);
      if (rec?.state === 'waiting_gemini' && rec?.pending_tool_call?.call_id) {
        return rec.pending_tool_call.call_id;
      }
    } catch { /* Fall back to parked_on. */ }
  }
  if (typeof worker.parked_on === 'string' && worker.parked_on.trim()) {
    if (worker.parked_on.startsWith('board_ask:')) return null;
    return worker.parked_on.replace(/^ask_gemini:/, '').trim();
  }
  return null;
}

function workerSlots(cfg, configPath, hostConversationId, { magpieConfigDir, env, model, cli } = /** @type {Record<string, any>} */ ({})) {
  const policy = getConcurrencyPolicy(cfg);
  const state = hostConversationId && readJsonSafe(hookStatePath(configPath, hostConversationId));
  const bypass = state?.parallel_bypass;
  const parallelOverride = bypass?.active === true && (!bypass.host_turn || bypass.host_turn === state.turn_key) && typeof bypass.at === 'number' && Date.now() / 1000 - bypass.at <= 900;
  const baseMax = parallelOverride ? Infinity : policy.max_active_workers;
  const codexCeiling = parallelOverride
    ? { applied: false, maxActiveWorkers: baseMax }
    : computeCodexWorkerCeiling({ cfg, baseMaxWorkers: baseMax, magpieConfigDir, env, model, cli });
  return {
    concurrencyId: policy.id,
    maxActiveWorkers: codexCeiling.maxActiveWorkers,
    maxDepth: parallelOverride ? Math.max(1, policy.max_depth) : policy.max_depth,
    ...(codexCeiling.applied ? { codexCeiling } : {}),
  };
}

function parentOf(worker) {
  return worker.parent_run_id ? { name: worker.added_by, runId: worker.parent_run_id } : undefined;
}

async function resolveDependencyRef(ref, roster, ctx, swarmId, { strict = true } = /** @type {Record<string, any>} */ ({})) {
  const value = String(ref || '').trim();
  const worker = roster.find((item) => item.name === value) || roster.find((item) => item.run_id === value);
  if (worker) return { ref: value, worker, runId: worker.run_id || value };
  if (/^[a-f0-9]{32}$/.test(value)) {
    let record = null;
    try {
      record = ctx.readRunImpl(value, ctx.sessionsDir, { readonly: true });
    } catch (error) {
      if (error?.status !== 404) throw error;
    }
    if (record) {
      if (record.swarm_id && record.swarm_id !== swarmId) {
        throw new Error(`Dependency run '${value}' belongs to another swarm.`);
      }
      const member = record.swarm_agent ? roster.find((item) => item.name === record.swarm_agent) : null;
      return { ref: value, worker: member, runId: value, record };
    }
  }
  if (!strict) return null;
  throw new Error(`Unknown depends_on target '${value}'.`);
}

function assertNoDependencyCycle(graph, starts) {
  const visiting = new Set();
  const visited = new Set();
  const visit = (name, path) => {
    if (visiting.has(name)) throw new Error(`Dependency cycle detected: ${[...path, name].join(' -> ')}.`);
    if (visited.has(name)) return;
    visiting.add(name);
    for (const dependency of graph.get(name) || []) visit(dependency, [...path, name]);
    visiting.delete(name);
    visited.add(name);
  };
  for (const name of starts) visit(name, []);
}

async function prepareWorkerDependencies({ specs, runIds, dependsOn, roster, ctx, swarmId }) {
  const incoming = specs.map((spec, index) => ({ ...spec, run_id: runIds[index], state: dependsOn.length ? 'waiting' : 'working' }));
  const combined = [...roster, ...incoming];
  const graph = new Map(combined.map((worker) => [worker.name, new Set()]));
  for (const worker of roster) {
    for (const ref of dependenciesOf(worker)) {
      const target = await resolveDependencyRef(ref, combined, ctx, swarmId, { strict: false });
      if (target?.worker) graph.get(worker.name)?.add(target.worker.name);
    }
  }
  const resolved = incoming.map((worker) => []);
  for (const [index, worker] of incoming.entries()) {
    for (const ref of dependsOn) {
      const target = await resolveDependencyRef(ref, combined, ctx, swarmId);
      if (target.worker) graph.get(worker.name)?.add(target.worker.name);
      resolved[index].push(target);
    }
  }
  assertNoDependencyCycle(graph, incoming.map(({ name }) => name));
  return resolved;
}

async function dependencyStatus(ref, roster, ctx, swarmId) {
  const target = await resolveDependencyRef(ref, roster, ctx, swarmId, { strict: false });
  if (!target) return { state: 'failed', reason: `dependency '${ref}' was not found` };
  const worker = target.worker;
  if (worker?.state === 'killed') return { state: 'failed', reason: `dependency '${ref}' was killed` };
  if (worker && FAILURE_RUN_STATES.has(worker.state)) {
    return { state: 'failed', reason: `dependency '${ref}' ${worker.state}${worker.error ? `: ${worker.error}` : ''}` };
  }
  if (worker && ['working', 'waiting_reply'].includes(worker.state)) return { state: 'pending' };
  if (worker?.state === 'waiting' && dependenciesOf(worker).length) return { state: 'pending' };
  let record = target.record || null;
  if (!record && target.runId) {
    try {
      record = ctx.readRunImpl(target.runId, ctx.sessionsDir, { readonly: true });
    } catch (error) {
      if (error?.status !== 404) throw error;
    }
  }
  if (record) {
    const state = String(record.state || '').toLowerCase();
    if (SUCCESS_RUN_STATES.has(state)) return { state: 'completed' };
    if (FAILURE_RUN_STATES.has(state)) return { state: 'failed', reason: `dependency '${ref}' ${state}${record.error ? `: ${record.error}` : ''}` };
    if (['queued', 'running', 'waiting_gemini', 'waiting_approval', 'waiting'].includes(state)) return { state: 'pending' };
  }
  if (worker?.state === 'waiting') return { state: 'completed' };
  if (!worker && !record) return { state: 'failed', reason: `dependency run '${ref}' was not found` };
  return { state: 'pending' };
}

async function dispatchBlockedWorker({ worker, meta, swarm, registry, ctx, policyHost }) {
  if (worker.role === 'monitor') {
    return updateWorker(swarm.id, worker.name, { state: 'waiting', run_id: null, parked_on: 'board_wait', error: null },
      { sessionsDir: ctx.sessionsDir, expectedState: 'working', expectedRun: worker.run_id });
  }
  const instructions = {
    swarmId: swarm.id,
    workerName: worker.name,
    brief: worker.brief || worker.task_summary,
    seq: meta.brief_seq || worker.last_seq,
    owner: worker.added_by,
    role: worker.role,
    registry,
    channels: worker.channels,
    forkContext: meta.fork_context,
  };
  const openingWorker = await getWorker(swarm.id, worker.name, { sessionsDir: ctx.sessionsDir });
  const { goal, readThrough } = await withHeadNudge(buildWorkerInstructions(instructions), swarm.id, openingWorker, ctx.sessionsDir);
  const sourceCwd = worker.source_cwd || worker.worktree_path || swarm.cwd || ctx.cwd;
  const run = await ctx.dispatchRunImpl({
    run_id: worker.run_id,
    goal,
    cwd: sourceCwd,
    access: worker.access || 'change',
    workspace: worker.workspace === 'branch' ? 'share' : (worker.workspace || 'inherit'),
    cli: worker.cli || 'auto',
    ...(worker.model ? { model: worker.model } : {}),
    ...(worker.tier ? { tier: worker.tier } : {}),
    ...(worker.timeout_sec !== undefined ? { timeout_sec: worker.timeout_sec } : {}),
    ...(meta.effort ? { reasoning_effort: meta.effort } : {}),
    ...(meta.verify_cmd ? { verify_cmd: meta.verify_cmd } : {}),
    ...(meta.max_verify_retries !== undefined ? { max_verify_retries: meta.max_verify_retries } : {}),
    ...(Array.isArray(meta.owned_paths) && meta.owned_paths.length ? { owned_paths: meta.owned_paths } : {}),
    title: `${worker.name}: ${String(worker.task_summary || worker.brief || 'dependency work').slice(0, 48)}`,
    host_conversation_id: swarm.host_conversation_id || ctx.hostConversationId || undefined,
    gemini_family: ctx.geminiFamily,
    background: true,
    mcp: true,
    sandbox: worker.access === 'inspect' ? 'read-only' : undefined,
    swarm_id: swarm.id,
    swarm_agent: worker.name,
    expected_report: `Post your final result via board_post mentioning @${worker.added_by} with [done] prefix, listing changed files and verification results.`,
  }, {
    policyConversationId: policyHost,
    swarmParent: meta.swarm_parent || parentOf(worker),
    swarmFork: meta.fork_parent_worker ? {
      source: meta.fork_source || null,
      parentRunId: meta.fork_parent_run_id,
      parentWorker: meta.fork_parent_worker,
      prompt: meta.fork_prompt,
    } : undefined,
    configPath: ctx.configPath,
    sessionsDir: ctx.sessionsDir,
    magpieConfigDir: ctx.magpieConfigDir,
    probeTimeoutMs: ctx.probeTimeoutMs,
    agent: ctx.agent,
    env: {
      ...ctx.env,
      GEMPT_SWARM_WORKSPACE_MODE: worker.workspace === 'branch' ? 'branch' : '',
      GEMPT_SWARM_ID: swarm.id,
      GEMPT_AGENT_NAME: worker.name,
      GEMPT_SESSIONS_DIR: ctx.sessionsDir,
    },
  });
  const saved = await updateWorker(swarm.id, worker.name, {
    run_id: run.run_id,
    session_id: run.session_id || worker.session_id,
    cli: run.cli || worker.cli,
    worktree_path: run.worktree_path || null,
    source_cwd: run.source_cwd || run.cwd || sourceCwd,
    model: run.model || worker.model,
    desired_model: run.model || worker.model,
    applied_model: run.model || worker.model,
  }, { sessionsDir: ctx.sessionsDir, expectedRun: worker.run_id });
  if (readThrough) await markRead(swarm.id, worker.name, readThrough, { sessionsDir: ctx.sessionsDir });
  return saved;
}

export async function progressDependencies(swarmId, options = /** @type {Record<string, any>} */ ({})) {
  const ctx = resolveEngineContext({}, options);
  const overview = await getSwarmOverview(swarmId, { sessionsDir: ctx.sessionsDir, messageLimit: 0 });
  if (!overview) return [];
  const cfg = resolveEffectiveConfig(readJsonSafe(ctx.configPath), overview.swarm.host_conversation_id);
  const slots = workerSlots(cfg, ctx.configPath, overview.swarm.host_conversation_id || ctx.hostConversationId, { magpieConfigDir: ctx.magpieConfigDir, env: ctx.env });
  const progressed = [];
  let roster = await listRoster(swarmId, { sessionsDir: ctx.sessionsDir });
  for (let round = 0; round <= roster.length; round += 1) {
    let changed = false;
    let active = roster.filter((worker) => isRegularWorker(worker) && ['working', 'waiting_reply'].includes(worker.state)).length;
    for (const worker of roster) {
      const meta = dependencyMeta(worker);
      if (worker.state !== 'waiting' || !meta?.depends_on?.length) continue;
      const statuses = [];
      for (const ref of meta.depends_on) statuses.push(await dependencyStatus(ref, roster, ctx, swarmId));
      const failure = statuses.find(({ state }) => state === 'failed');
      if (failure) {
        const updated = await updateWorker(swarmId, worker.name, {
          state: 'failed', parked_on: null, error: `Cancelled: ${failure.reason}.`,
        }, { sessionsDir: ctx.sessionsDir, expectedState: 'waiting', expectedRun: worker.run_id });
        if (updated) {
          progressed.push(worker.name);
          changed = true;
        }
        continue;
      }
      if (!statuses.every(({ state }) => state === 'completed')) continue;
      if (isRegularWorker(worker) && active >= slots.maxActiveWorkers) continue;
      const claimed = await updateWorker(swarmId, worker.name, { state: 'working', parked_on: null, error: null },
        { sessionsDir: ctx.sessionsDir, expectedState: 'waiting', expectedRun: worker.run_id });
      if (!claimed) continue;
      if (isRegularWorker(worker)) active += 1;
      try {
        await dispatchBlockedWorker({ worker, meta, swarm: overview.swarm, registry: overview.channels, ctx,
          policyHost: overview.swarm.host_conversation_id || ctx.hostConversationId });
        progressed.push(worker.name);
      } catch (error) {
        await updateWorker(swarmId, worker.name, {
          state: 'failed', parked_on: null, error: `Dependency dispatch failed for '${worker.name}': ${String(error?.message || error)}`,
        }, { sessionsDir: ctx.sessionsDir, expectedState: 'working', expectedRun: worker.run_id });
        progressed.push(worker.name);
      }
      changed = true;
    }
    if (!changed) break;
    roster = await listRoster(swarmId, { sessionsDir: ctx.sessionsDir });
  }
  return progressed;
}

export async function routeBoardDeliveries(swarmId, options = /** @type {Record<string, any>} */ ({})) {
  const ctx = resolveEngineContext({}, options);
  await progressDependencies(swarmId, { ...options, configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env });
  const overview = await getSwarmOverview(swarmId, { sessionsDir: ctx.sessionsDir, messageLimit: 0 });
  if (!overview) return [];
  const { swarm, roster } = overview;
  const cfg = resolveEffectiveConfig(readJsonSafe(ctx.configPath), swarm.host_conversation_id);
  const mode = resolveQuotaWorkSplit(cfg, { configPath: ctx.configPath, magpieConfigDir: ctx.magpieConfigDir, env: ctx.env }).effective;
  const deliveries = [];
  const onlySeqs = Array.isArray(options.onlySeqs) && options.onlySeqs.length ? new Set(options.onlySeqs) : null;

  for (let worker of roster) {
    if (worker.implicit || worker.role === 'monitor' || worker.state === 'killed' || (worker.state === 'working' && worker.parked_on?.startsWith('board_wait'))) continue;
    if (worker.state === 'waiting' && dependenciesOf(worker).length) continue;
    const unread = (await listUndeliveredForWorker(swarmId, worker.name, { since: 0, sessionsDir: ctx.sessionsDir }))
      .filter((message) => !onlySeqs || onlySeqs.has(message.seq));
    if (!unread.length) continue;
    if (mode === 'gemini') {
      const { reason } = checkWorkSplitDispatch(mode, 'gpt_swarm', { action: 'wake' });
      deliveries.push({ worker: worker.name, mode: 'wake_skipped', seqs: unread.map(({ seq }) => seq), reason });
      continue;
    }

    let currentState = worker.state;
    let remainingUnread = unread;

    // 1. If worker is waiting for coordinator/human reply to ask_gemini, answer it directly.
    if (currentState === 'waiting_reply') {
      const replyMsgs = remainingUnread.filter((m) => m.from_agent === 'coordinator' || m.from_agent === 'human'
        || (worker.parent_run_id && m.from_agent === worker.added_by));
      if (replyMsgs.length) {
        const callId = resolvePendingCallId(worker, ctx.sessionsDir, ctx.readRunImpl);
        if (worker.run_id && callId) {
          const answer = replyMsgs.map((m) => m.text).join('\n\n');
          const seqs = replyMsgs.map((m) => m.seq);
          try {
            await ctx.replyToolCallImpl(worker.run_id, callId, answer, { sessionsDir: ctx.sessionsDir });
            await markDelivered(swarmId, seqs, worker.name, { sessionsDir: ctx.sessionsDir });
            await updateWorker(swarmId, worker.name, { state: 'working', parked_on: null, error: null }, { sessionsDir: ctx.sessionsDir });
            deliveries.push({ worker: worker.name, mode: 'reply', seqs, run_id: worker.run_id, call_id: callId });
            currentState = 'working';
            remainingUnread = remainingUnread.filter((m) => !seqs.includes(m.seq));
          } catch (err) {
            deliveries.push({ worker: worker.name, mode: 'reply_failed', seqs, error: String(err?.message || err) });
            continue;
          }
        } else if (worker.parked_on?.startsWith('board_ask:')) {
          // board_ask is non-blocking; deliver via steer if still active, or warm-wake below.
          let stillActive = false;
          if (worker.run_id) {
            try {
              const rec = ctx.readRunImpl(worker.run_id, ctx.sessionsDir);
              stillActive = Boolean(rec && ACTIVE_STATES.has(rec.state));
            } catch {
              stillActive = false;
            }
          }
          if (stillActive) {
            const resumed = await updateWorker(swarmId, worker.name, { state: 'working', parked_on: null, error: null },
              { sessionsDir: ctx.sessionsDir, expectedState: 'waiting_reply', expectedRun: worker.run_id });
            if (resumed) {
              worker = resumed;
            } else {
              worker = await getWorker(swarmId, worker.name, { sessionsDir: ctx.sessionsDir });
              // A concurrent delivery may already own the active run.
              if (worker?.state !== 'waiting' && worker?.state !== 'stopped') continue;
              remainingUnread = await listUndeliveredForWorker(swarmId, worker.name, { since: 0, sessionsDir: ctx.sessionsDir });
            }
            currentState = worker.state;
          } else {
            currentState = 'waiting';
          }
        }
      }
      if (!remainingUnread.length) continue;
    }

    // 2. If worker is currently working with an active run, try steering it.
    if (currentState === 'working' && worker.run_id) {
      const seqs = remainingUnread.map((m) => m.seq);
      const formatted = formatBoardMessagesForWorker(remainingUnread);
      try {
        let run;
        try { run = ctx.readRunImpl(worker.run_id, ctx.sessionsDir, { readonly: true }); }
        catch { /* The control endpoint will check the latest run identity. */ }
        if (run && ACTIVE_STATES.has(run.state) && !runtimeCapabilities(run).steer) {
          deliveries.push({ worker: worker.name, mode: 'deferred', seqs, run_id: worker.run_id,
            reason: 'This runner does not support mid-turn steer.' });
          continue;
        }
        const { goal, readThrough } = await withHeadNudge(formatted.text, swarmId, worker, ctx.sessionsDir, formatted);
        await ctx.steerRunImpl(worker.run_id, goal, {
          configPath: ctx.configPath,
          sessionsDir: ctx.sessionsDir,
          env: ctx.env,
        });
        await markDelivered(swarmId, seqs, worker.name, { sessionsDir: ctx.sessionsDir, readThrough });
        deliveries.push({ worker: worker.name, mode: 'steer', seqs, run_id: worker.run_id });
        continue;
      } catch (err) {
        let stillActive = false;
        try {
          const rec = ctx.readRunImpl(worker.run_id, ctx.sessionsDir);
          stillActive = Boolean(rec && ACTIVE_STATES.has(rec.state));
        } catch {
          stillActive = false;
        }
        if (stillActive) {
          deliveries.push({
            worker: worker.name,
            mode: 'deferred',
            seqs,
            run_id: worker.run_id,
            reason: String(err?.message || err),
          });
          continue;
        }
        currentState = 'waiting';
      }
    }

    // 3. If worker is waiting or stopped, warm-wake reusing its session_id & worktree.
    if (currentState === 'waiting' || currentState === 'stopped') {
      const seqs = remainingUnread.map((m) => m.seq);
      const gate = checkWorkSplitDispatch(mode, 'gpt_swarm', { action: 'wake' }, {
        worker: Boolean(worker.parent_run_id), bypass: workSplitBypass(ctx.configPath, swarm.host_conversation_id, mode),
      });
      if (!gate.allowed) {
        deliveries.push({ worker: worker.name, mode: 'wake_skipped', seqs, reason: gate.reason });
        continue;
      }
      const wakeCwd = (worker.workspace === 'branch' ? worker.source_cwd : worker.worktree_path)
        || worker.source_cwd || swarm.cwd;
      if (!wakeCwd) {
        deliveries.push({ worker: worker.name, mode: 'wake_skipped', seqs, reason: 'Worker has no recorded cwd.' });
        continue;
      }
      const desired = worker.desired_runtime;
      const runtime = desired ?? worker;
      const formatted = formatBoardMessagesForWorker(remainingUnread);
      const wakeGoal = worker.role === 'narrator' ? formatted.text : `${formatted.text}\nReply via board_post to the next actor or @${worker.added_by} [done].`;
      const prevState = currentState;
      const runId = randomUUID().replaceAll('-', '');
      let claimed;
      try {
        claimed = await claimWorkerWake(swarmId, worker, { state: 'working', parked_on: null, error: null, run_id: runId },
          { sessionsDir: ctx.sessionsDir, replacingInactiveRun: currentState !== worker.state,
            ...workerSlots(cfg, ctx.configPath, swarm.host_conversation_id, { magpieConfigDir: ctx.magpieConfigDir, env: ctx.env, model: runtime.model, cli: runtime.cli }) });
      } catch (error) {
        deliveries.push({ worker: worker.name, mode: 'wake_skipped', seqs, reason: error.message });
        continue;
      }
      if (!claimed) continue;
      try {
        const { goal, readThrough } = await withHeadNudge(wakeGoal, swarmId, worker, ctx.sessionsDir, formatted);
        const run = await ctx.dispatchRunImpl({
          run_id: runId, goal,
          cwd: wakeCwd,
          timeout_sec: worker.timeout_sec,
          access: worker.access || 'change',
          workspace: worker.worktree_path ? 'inherit' : (worker.workspace || 'inherit'),
          cli: runtime.cli || 'auto',
          ...(runtime.model ? { model: runtime.model } : {}),
          ...(runtime.tier ? { tier: runtime.tier } : {}),
          ...(worker.session_id ? { session_id: worker.session_id } : {}),
          title: `${worker.name}: board #${seqs[seqs.length - 1]}`,
          host_conversation_id: swarm.host_conversation_id || undefined,
          background: true,
          mcp: true,
          sandbox: worker.access === 'inspect' ? 'read-only' : undefined,
          swarm_id: swarmId,
          swarm_agent: worker.name,
        }, {
          swarmWake: true, swarmParent: parentOf(worker),
          configPath: ctx.configPath,
          sessionsDir: ctx.sessionsDir,
          magpieConfigDir: ctx.magpieConfigDir,
          probeTimeoutMs: ctx.probeTimeoutMs,
          agent: ctx.agent,
          env: {
            ...ctx.env,
            GEMPT_SWARM_ID: swarmId,
            GEMPT_AGENT_NAME: worker.name,
            GEMPT_SESSIONS_DIR: ctx.sessionsDir,
          },
        });
        await markDelivered(swarmId, seqs, worker.name, { sessionsDir: ctx.sessionsDir, readThrough });
        await updateWorker(swarmId, worker.name, {
          run_id: run.run_id,
          session_id: run.session_id || worker.session_id,
          worktree_path: run.worktree_path || worker.worktree_path,
          ...(desired ? { model: run.model || desired.model, cli: run.cli || desired.cli, tier: run.tier || desired.tier,
            desired_model: run.model || desired.model, applied_model: run.model || desired.model, desired_runtime: null } : {}),
        }, { sessionsDir: ctx.sessionsDir, expectedRun: runId });
        deliveries.push({
          worker: worker.name,
          mode: 'wake',
          seqs,
          run_id: run.run_id,
          session_id: run.session_id || worker.session_id,
        });
      } catch (err) {
        await updateWorker(swarmId, worker.name, {
          state: prevState, run_id: worker.run_id, parked_on: worker.parked_on,
          error: String(err?.message || err),
        }, { sessionsDir: ctx.sessionsDir, expectedRun: runId, expectedState: 'working' });
        deliveries.push({ worker: worker.name, mode: 'wake_failed', seqs, error: String(err?.message || err) });
      }
    }
  }

  return deliveries;
}

export async function onWorkerTurnFinished({
  swarmId, swarmAgent, runId, sessionId, startedAt, outcome, result, error, recovered = false,
  sessionsDir, configPath, env = process.env, dispatchRunImpl, steerRunImpl, replyToolCallImpl, readRunImpl, beforeDelivery,
} = /** @type {Record<string, any>} */ ({})) {
  if (!swarmId || !swarmAgent) return null;
  const resolvedSessions = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const worker = await getWorker(swarmId, swarmAgent, { sessionsDir: resolvedSessions });
  if (!worker) return null;
  if (worker.state === 'killed') return { skipped: true, reason: 'killed' };
  if (runId && (recovered || worker.run_id) && runId !== worker.run_id) return { skipped: true, reason: 'superseded' };

  const finishedOk = outcome?.state === 'finished';
  const nextState = finishedOk ? 'waiting' : 'stopped';
  const errText = finishedOk ? null : String(error?.message || error || outcome?.error?.message || outcome?.error || outcome?.state || 'failed');

  const implicit = outcome?.implicit_swarm_worker === true || worker.implicit;
  const posts = implicit ? [] : await readWorkerTurnPosts(swarmId, swarmAgent, {
    runId, startedAt, sessionsDir: resolvedSessions,
  });
  const authored = posts.filter((msg) => !msg.meta?.auto_summary);
  const lastReport = authored.findLast((msg) => ['message', 'summary', 'handoff', 'done'].includes(msg.kind)
    && !/\[progress\]/i.test(msg.text));
  const reported = lastReport && (lastReport.kind === 'done' || /\[done\]/i.test(lastReport.text) || lastReport.kind === 'summary'
    || (lastReport.mentions.length > 0 && (lastReport.kind === 'handoff' || /\[handoff\]/i.test(lastReport.text))));

  let autoPost = null;
  if (!implicit && !['monitor', 'narrator'].includes(worker.role) && !reported && !(finishedOk && worker.parked_on?.startsWith('board_wait'))
      && !posts.some((msg) => msg.meta?.auto_summary && (msg.kind === (finishedOk ? 'done' : 'error') || msg.kind === 'summary'))) {
    const verifyTag = outcome?.verify_status ? ` · verify=${outcome.verify_status}` : '';
    const touchedCount = Array.isArray(outcome?.progress?.touched_files) ? outcome.progress.touched_files.length : 0;
    const filesTag = touchedCount ? ` · files=${touchedCount}` : '';
    const summaryText = finishedOk
      ? `@${worker.added_by} [done]${verifyTag}${filesTag} ${stripSummaryHeader(result?.text) || 'Turn finished.'}`
      : `@${worker.added_by} [${outcome?.state || 'failed'}] ${errText}`;
    autoPost = await postBoardMessage(swarmId, {
      from: swarmAgent,
      kind: finishedOk ? 'done' : 'error',
      text: summaryText,
      requestId: runId ? 'turn-finished/' + runId + '/' + nextState : null,
      meta: {
        run_id: runId || worker.run_id,
        auto_summary: true,
        ...(outcome?.verify_status ? { verify_status: outcome.verify_status } : {}),
        ...(touchedCount ? { touched_files: touchedCount } : {}),
      },
    }, { sessionsDir: resolvedSessions, skipRateLimit: true });
  }

  const boardStats = {
    board_posts_worker: authored.length,
    board_posts_auto: posts.length - authored.length + Number(Boolean(autoPost)),
  };
  const pending = nextState === 'waiting'
    ? await listUndeliveredForWorker(swarmId, swarmAgent, { since: 0, sessionsDir: resolvedSessions })
    : [];
  await beforeDelivery?.(boardStats);
  const finished = await updateWorker(swarmId, swarmAgent, {
    state: nextState,
    ...(result?.fork_mode ? { fork_mode: result.fork_mode } : {}),
    cli: result?.cli || outcome?.cli, model: result?.model || outcome?.model, tier: result?.tier || outcome?.tier,
    applied_model: result?.model || outcome?.model || worker.applied_model,
    session_id: result?.session_id || sessionId || worker.session_id,
    parked_on: !recovered && finishedOk && worker.parked_on?.startsWith('board_wait') ? worker.parked_on : null,
    quota_paused_seq: QUOTA_ERROR.test(errText || '') ? await getBoardHead(swarmId, { sessionsDir: resolvedSessions }) : 0,
    error: errText,
  }, { sessionsDir: resolvedSessions, expectedState: worker.state, expectedRun: worker.run_id });
  if (!finished) return { skipped: true, reason: 'state changed' };

  const handoffSaved = recordWorkerTurnHandoff({
    swarmId,
    swarmAgent,
    worker: finished,
    runId,
    sessionId,
    outcome,
    result,
    errText,
    authored,
    lastReport,
    autoPost,
    sessionsDir: resolvedSessions,
  });

  await progressDependencies(swarmId, {
    sessionsDir: resolvedSessions,
    configPath,
    env,
    dispatchRunImpl,
    steerRunImpl,
    replyToolCallImpl,
    readRunImpl,
  });
  const deliveryOptions = {
    sessionsDir: resolvedSessions,
    configPath,
    env,
    dispatchRunImpl,
    steerRunImpl,
    replyToolCallImpl,
    readRunImpl,
  };
  if (finished.desired_runtime && nextState === 'waiting') {
    const runtime = finished.desired_runtime;
    try {
      await handleSwarmAction({ action: 'model', swarm_id: swarmId, name: swarmAgent, ...runtime }, deliveryOptions);
      const deliveries = !implicit && autoPost ? await routeBoardDeliveries(swarmId, deliveryOptions) : [];
      return {
        state: nextState,
        auto_post: autoPost,
        deliveries,
        ...boardStats,
        ...(handoffSaved?.packet?.id ? { handoff_packet_id: handoffSaved.packet.id } : {}),
      };
    } catch {
      // The queued selection survives a failed dispatch and can apply on a later wake.
    }
  }
  let deliveries = [];
  if (!implicit) {
    if (pending.length) {
      await updateWorker(swarmId, swarmAgent, { last_park_blocked_seq: pending.at(-1).seq }, { sessionsDir: resolvedSessions });
    }
    if (pending.length || autoPost) {
      deliveries = await routeBoardDeliveries(swarmId, {
        ...deliveryOptions,
        onlySeqs: [...pending.map(({ seq }) => seq), ...(autoPost ? [autoPost.seq] : [])],
      });
    }
  }
  return {
    state: nextState,
    auto_post: autoPost,
    deliveries,
    ...boardStats,
    ...(handoffSaved?.packet?.id ? { handoff_packet_id: handoffSaved.packet.id } : {}),
  };
}

function expandWorkerSpecs(args) {
  const baseName = String(args.name || '').trim();
  const brief = String(args.brief || '').trim();
  if (!baseName) throw new Error('`name` is required for swarm add.');
  if (!brief) throw new Error('`brief` is required for swarm add.');

  const tasks = Array.isArray(args.tasks) && args.tasks.length ? args.tasks : null;
  const count = args.n !== undefined && args.n !== null ? Number(args.n) : 1;
  if (tasks && args.n !== undefined && args.n !== null) {
    throw new Error('Specify either `tasks` or `n`, not both.');
  }
  if (!tasks && (!Number.isInteger(count) || count < 1 || count > 32)) {
    throw new Error('`n` must be an integer between 1 and 32.');
  }
  if (tasks) {
    if (tasks.length > 32) throw new Error('At most 32 sharded tasks are supported.');
    return tasks.map((slice, idx) => {
      const name = validateWorkerName(`${baseName}-${idx + 1}`);
      const cleanSlice = String(slice || '').trim();
      if (!cleanSlice) throw new Error(`Task slice #${idx + 1} must be non-empty.`);
      const shardInstruction = `Assigned slice (${idx + 1}/${tasks.length}): ${cleanSlice}`;
      return {
        name,
        fullBrief: `${brief}\n\n${shardInstruction}`,
        shardInstruction,
        taskSummary: cleanSlice.slice(0, 120),
      };
    });
  }
  if (count > 1) {
    return Array.from({ length: count }, (_, idx) => ({
      name: validateWorkerName(`${baseName}-${idx + 1}`),
      fullBrief: brief,
      shardInstruction: `(copy ${idx + 1} of ${count} in the @${baseName} group; when sharding a directory, list, or stream of @${baseName} posts without per-worker assignments, take items where 0-based index mod ${count} == ${idx} unless directed otherwise)`,
      taskSummary: brief.slice(0, 120),
    }));
  }
  return [{
    name: validateWorkerName(baseName),
    fullBrief: brief,
    taskSummary: brief.slice(0, 120),
  }];
}

function resolveActionSwarmId(swarmId, ctx, actor) {
  return resolveSwarmId({ ...ctx, swarmId, bindingCwd: !actor || actor === 'coordinator' ? ctx.cwd : undefined });
}

export async function handleSwarmAction(args = /** @type {Record<string, any>} */ ({}), options = /** @type {Record<string, any>} */ ({})) {
  const action = String(args.action || 'status').trim();
  if (!VALID_SWARM_ACTIONS.includes(action)) {
    throw new Error(`Invalid swarm action '${action}'. Choose one of: ${VALID_SWARM_ACTIONS.join(', ')}.`);
  }
  const ctx = resolveEngineContext(args, options, action === 'status' ? readHostContext : readDispatchContext);
  const swarmId = await resolveActionSwarmId(args.swarm_id, ctx, options.actor);

  const persisted = await getSwarmOverview(swarmId, { sessionsDir: ctx.sessionsDir, messageLimit: 0 });
  const policyHost = persisted?.swarm?.host_conversation_id || args.host_conversation_id?.trim() || ctx.hostConversationId;
  if (persisted?.swarm?.host_conversation_id) ctx.hostConversationId = policyHost;
  const cfg = resolveEffectiveConfig(readJsonSafe(ctx.configPath), policyHost);
  const actor = options.actor || 'coordinator';
  const qs = resolveQuotaWorkSplit(cfg, { configPath: ctx.configPath, magpieConfigDir: ctx.magpieConfigDir, env: ctx.env, model: args.model, cli: args.cli });
  const mode = qs.effective;
  const gate = checkWorkSplitDispatch(mode, 'gpt_swarm', args, {
    worker: Boolean(options.workerTurn && actor !== 'coordinator'), bypass: workSplitBypass(ctx.configPath, policyHost, mode),
  });
  if (!gate.allowed) throw new Error(qs.autoSuspended ? formatQuotaFallbackBanner(qs) : gate.reason);
  const storage = { sessionsDir: ctx.sessionsDir, workerTurn: options.workerTurn, ...(actor === 'coordinator' ? { cwd: ctx.cwd, hostConversationId: ctx.hostConversationId } : {}) };
  let parent;
  if (actor !== 'coordinator') {
    parent = await getWorker(swarmId, actor, storage);
    if (!parent || parent.state === 'killed') throw new Error('Actor must be a live swarm member.');
    if (['title', 'plan'].includes(action)) throw new Error('Only coordinator may edit the title or plan.');
    if (parent.role === 'narrator' && !['status', 'models'].includes(action)) throw new Error('Narrator is read-only.');
  }
  if (action === 'models') {
    const detected = detectAvailableRunners(cfg, ctx.env);
    const catalog = await readMagpieStatus({
      configPath: ctx.configPath,
      magpieConfigDir: ctx.magpieConfigDir,
      probeTimeoutMs: ctx.probeTimeoutMs,
    });
    const gatewayReachable = catalog.reachable;
    const liveModels = new Set(catalog.models || []);
    const unavailableModels = new Set(catalog.unavailable_models || []);
    const tiers = TIER_ORDER.map((id) => buildTierView(id, cfg.tiers?.[id], cfg.routing_policy?.default_tier || 'sonnet'));
    const models = new Map();
    const add = (id, tier, { configured = false } = /** @type {Record<string, any>} */ ({})) => {
      if (!id || typeof id !== 'string') return;
      if (gatewayReachable && unavailableModels.has(id)) return;
      if (gatewayReachable && !configured && !liveModels.has(id)) return;
      const item = models.get(id) || {
        id,
        model: id,
        cli: preferredRunnerForModel(id, { cfg, env: ctx.env, magpieConfigDir: ctx.magpieConfigDir }),
        tiers: [],
        ...(gatewayReachable ? { available: liveModels.has(id) } : {}),
      };
      if (tier && !item.tiers.includes(tier)) item.tiers.push(tier);
      models.set(id, item);
    };
    for (const tier of tiers) {
      const rawTier = cfg.tiers?.[tier.id];
      const execConfigured = Boolean(rawTier?.exec_model || rawTier?.consult_model);
      add(tier.exec_model || tier.consult_model, tier.id, { configured: execConfigured });
      if (args.all) {
        add(tier.consult_model, tier.id, { configured: Boolean(rawTier?.consult_model) });
        if (tier.escalate_model) add(tier.escalate_model, tier.id, { configured: Boolean(rawTier?.escalate_model) });
        for (const id of tier.fallback_models) {
          add(id, tier.id, { configured: Array.isArray(rawTier?.fallback_models) && rawTier.fallback_models.includes(id) });
        }
      }
    }
    if (args.all) {
      add(cfg.utility?.model || DEFAULT_UTILITY.model, 'chore', { configured: Boolean(cfg.utility?.model) });
      for (const id of catalog.models || []) add(id);
    } else if (gatewayReachable && !models.size) {
      for (const id of catalog.models || []) add(id);
    }
    const runners = args.all ? detected : detected.filter((runner) => runner.available);
    return { ok: true, swarm_id: swarmId, models: [...models.values()], runners, tiers: tiers.map(({ id }) => id),
      default_cli: getExecutionConfig(cfg).default_cli, ...(args.all ? { gateway_reachable: gatewayReachable } : {}) };
  }
  if (action === 'channel') {
    const { op, channel, topic } = args;
    let message;
    if (op === 'create') message = await createChannel(swarmId, { actor, channel, topic }, storage);
    else if (op === 'archive') message = await archiveChannel(swarmId, { actor, channel }, storage);
    else if (op === 'subscribe' || op === 'unsubscribe') {
      const targets = args.targets || (args.name ? [args.name] : [actor]);
      message = await subscribeChannels(swarmId, { actor, op, channel, targets }, storage);
    } else if (op !== 'list') throw new Error('Invalid channel operation.');
    return { ok: true, swarm_id: swarmId, channels: await listChannels(swarmId, storage), ...(message ? { message } : {}) };
  }
  if (action === 'title') {
    const swarm = await setSwarmTitle(swarmId, args.title, {
      hostConversationId: ctx.hostConversationId,
      cwd: ctx.cwd,
      sessionsDir: ctx.sessionsDir,
    });
    return { ok: true, swarm_id: swarm.id, title: swarm.title };
  }

  if (action === 'plan') {
    const { swarm, updated_tasks } = await setSwarmPlan(
      swarmId,
      { goal: args.goal, tasks: args.tasks, threads: args.threads },
      { hostConversationId: ctx.hostConversationId, cwd: ctx.cwd, sessionsDir: ctx.sessionsDir },
    );
    return {
      ok: true,
      swarm_id: swarm.id,
      goal: { title: swarm.goal_title, line: swarm.goal_line },
      threads: swarm.threads,
      updated_tasks,
    };
  }

  if (action === 'status') {
    await progressDependencies(swarmId, { ...options, configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env });
    const overview = await getSwarmOverview(swarmId, { sessionsDir: ctx.sessionsDir, messageLimit: 0, analytics: true, includeCoordinator: true });
    if (!overview) {
      return {
        ok: true,
        swarm_id: swarmId,
        title: null, open_board: '',
        goal: { title: null, line: null },
        threads: [],
        head: 0,
        roster: [], channels: [], system_attention: [],
      };
    }
    return {
      ok: true,
      swarm_id: overview.swarm.id,
      title: overview.swarm.title, open_board: SIDECAR_URI,
      goal: { title: overview.swarm.goal_title, line: overview.swarm.goal_line },
      threads: overview.swarm.threads,
      head: overview.head,
      channels: overview.channels,
      system_attention: overview.system_attention,
      roster: overview.roster.map(compactRosterItem),
    };
  }

  if (action === 'add') {
    const specs = expandWorkerSpecs(args);
    const dependsOn = normalizeDependsOn(args.depends_on);
    if (args.access !== undefined && typeof args.access !== 'string') throw new Error('Invalid access: expected a string.');
    const forkWorker = args.fork && args.fork !== 'coordinator' ? await getWorker(swarmId, args.fork, storage) : null;
    if (args.fork && args.fork !== 'coordinator' && !forkWorker) throw new Error(`Cannot fork unknown member '${args.fork}'.`);
    const isNarrator = args.role === 'narrator' || (!args.role && /^narrator(?:-\d+)?$/.test(args.name || ''));
    const access = isNarrator ? 'inspect' : (args.access?.trim() || parent?.access || forkWorker?.access || 'change');
    if (parent?.access === 'inspect' && access !== 'inspect') throw new Error('An inspect-only worker can add only inspect helpers.');
    if (!['change', 'inspect'].includes(access)) throw new Error(`Invalid access '${access}'.`);
    const workspace = String(args.workspace || 'inherit').trim();
    if (!['inherit', 'share', 'branch'].includes(workspace)) throw new Error(`Invalid workspace '${workspace}'.`);
    if (access === 'inspect' && workspace !== 'inherit') {
      throw new Error(`workspace='${workspace}' is not allowed with read-only access ('inspect'); use workspace='inherit'.`);
    }
    const timeoutSec = validateExecTimeoutSec(args.timeout_sec);
    const defaultCli = getExecutionConfig(cfg).default_cli;
    const requestedCli = String(args.cli || '').trim().toLowerCase();
    if (defaultCli !== 'auto' && requestedCli && requestedCli !== 'auto' && requestedCli !== defaultCli) {
      throw new Error(`Execution CLI is locked to '${defaultCli}' by execution.default_cli; overriding with cli='${requestedCli}' is not allowed. Stop and report CLI failures to the user instead of switching harnesses.`);
    }
    const cli = String(args.cli || forkWorker?.cli || parent?.cli || defaultCli || 'auto').trim().toLowerCase() || 'auto';
    if (!CLI_CHOICES.includes(cli)) {
      throw new Error(`Invalid cli '${args.cli}'. Expected one of: ${CLI_CHOICES.join(', ')}.`);
    }
    const inheritedModel = (forkWorker && cli === forkWorker.cli)
      ? forkWorker.model
      : (parent && cli === parent.cli ? parent.model : null);
    const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : inheritedModel || null;
    const tier = typeof args.tier === 'string' && args.tier.trim() ? args.tier.trim() : null;

    await ensureSwarm({ swarmId, ...storage });

    const registry = await listChannels(swarmId, storage);
    if (args.channels !== undefined && (!Array.isArray(args.channels) || args.channels.some((c) => typeof c !== 'string'))) {
      throw new Error('channels must be a list of active channels.');
    }
    const channels = args.channels ? [...new Set(args.channels)] : null;
    if (channels?.includes(ALL) && channels.length > 1) throw new Error('Use * by itself.');
    if (args.role && !VALID_WORKER_ROLES.includes(args.role)) throw new Error('Invalid worker role.');
    const owner = actor;
    const roleOf = (name) => args.role || (ROLE_WORKER_RE.test(name) ? name.split('-')[0] : 'worker');
    const effort = resolveWorkerEffort(args, roleOf(specs[0].name));
    if (parent && specs.some(({ name }) => ['monitor', 'narrator'].includes(roleOf(name)))) {
      throw new Error('Worker helpers must occupy regular Swarm slots.');
    }
    let forkContext;
    let forkSource;
    if (args.fork) {
      const source = forkWorker;
      let session = isValidSessionId(source?.session_id)
        ? readJsonSafe(join(ctx.sessionsDir, `${source.session_id}.json`)) : null;
      if (source?.run_id) {
        try {
          const parentRun = ctx.readRunImpl(source.run_id, ctx.sessionsDir, { readonly: true });
          if (parentRun && (!session || parentRun.session_id === session.session_id)) {
            // The current transport can lose fork capability while a session is still running.
            session = { ...session, ...parentRun,
              native_session_id: nativeSessionId(parentRun), runner_session_id: parentRun.runner_session_id,
              codex_thread_id: parentRun.codex_thread_id };
          }
        }
        catch { /* The parent may still be starting or its run may have been pruned. */ }
      }
      if (session) {
        const cli = session.cli || 'codex';
        const id = nativeSessionId(session);
        if (id && session.model) forkSource = { cli, model: session.model, id,
          native_session_id: id, runtime_capabilities: { fork: runtimeCapabilities(session).fork === true },
          ...(cli === 'codex' ? { dynamic_board_tools: session.codex_dynamic_board_tools === true } : {}) };
      }
      const recent = await readBoardMessages(swarmId, { ...storage, limit: 40 });
      const memory = recent.filter((m) => m.from_agent === args.fork || m.meta?.worker === args.fork);
      const lastReply = session?.turns?.findLast((turn) => turn.role === 'assistant')?.content || session?.result?.text;
      const fallbackReply = typeof lastReply === 'string' && lastReply.length > 16_000
        ? `${lastReply.slice(-(16_000 - 32))}\n[earlier history truncated]` : lastReply;
      const handoffPrompt = buildSwarmForkHandoffPrompt({
        swarmId,
        parentName: args.fork,
        parentWorker: source,
        session,
        memory,
        cwd: ctx.cwd || source?.worktree_path || source?.source_cwd,
        sessionsDir: ctx.sessionsDir,
      });
      const boundedHistory = boundForkHistory(memory, { handoffPrompt });
      forkContext = [
        boundedHistory,
        !handoffPrompt && (source?.brief || source?.task_summary),
        !memory.length && fallbackReply,
        `Everything before this turn is @${args.fork}'s memory. Do not redo its work or answer its old requests. Follow your own assignment.`,
      ].filter(Boolean).join('\n');
    }
    const runIds = specs.map(() => randomUUID().replaceAll('-', ''));
    const rosterBeforeAdd = await listRoster(swarmId, { sessionsDir: ctx.sessionsDir });
    await prepareWorkerDependencies({ specs, runIds, dependsOn, roster: rosterBeforeAdd, ctx, swarmId });
    const slots = workerSlots(cfg, ctx.configPath, policyHost, { magpieConfigDir: ctx.magpieConfigDir, env: ctx.env, model, cli });
    const readySeats = specs.filter((spec) => !dependsOn.length && isRegularWorker({ role: roleOf(spec.name) })).length;
    const baseDependencyMeta = dependsOn.length ? {
      depends_on: dependsOn,
      effort,
      ...(args.verify_cmd !== undefined ? { verify_cmd: args.verify_cmd } : {}),
      ...(args.max_verify_retries !== undefined ? { max_verify_retries: args.max_verify_retries } : {}),
      ...(args.owned_paths !== undefined ? { owned_paths: args.owned_paths } : {}),
      fork_context: forkContext,
      fork_source: forkSource,
      fork_parent_run_id: forkWorker?.run_id,
      fork_parent_worker: args.fork,
      swarm_parent: options.workerTurn && parent ? { name: actor, runId: options.workerTurn.runId } : undefined,
    } : null;
    const briefs = await addWorkerBriefs(swarmId, specs.map((spec, index) => ({
      channel: homeChannelOf(roleOf(spec.name), channels, registry),
      worker: { name: spec.name, run_id: runIds[index], cli, model, tier, access, workspace, source_cwd: ctx.cwd || null,
        state: baseDependencyMeta ? 'waiting' : 'working',
        timeout_sec: timeoutSec,
        fork_mode: args.fork ? 'summary_fallback' : null,
        role: roleOf(spec.name), channels, added_by: owner, parent_run_id: options.workerTurn?.runId || null,
        brief: spec.fullBrief, task_summary: spec.taskSummary,
        parked_on: baseDependencyMeta ? encodeDependencyMeta(baseDependencyMeta) : null, error: null },
    })), {
      ...storage,
      ...slots,
      readySeats,
    });
    const spawned = [];
    let lastBriefSeq = 0;
    for (const [index, spec] of specs.entries()) {
      const msg = briefs[index];
      lastBriefSeq = msg.seq;
      const instructions = { swarmId, workerName: spec.name, brief: String(args.brief).trim(), seq: msg.seq, owner,
        role: roleOf(spec.name), registry, channels, shardInstruction: spec.shardInstruction };
      try {
        if (baseDependencyMeta) {
          const forkPrompt = args.fork ? buildWorkerInstructions({ ...instructions, nativeParent: args.fork }) : undefined;
          await updateWorker(swarmId, spec.name, { parked_on: encodeDependencyMeta({ ...baseDependencyMeta, brief_seq: msg.seq, fork_prompt: forkPrompt }) },
            { ...storage, expectedState: 'waiting', expectedRun: runIds[index] });
          const saved = await getWorker(swarmId, spec.name, storage);
          spawned.push({ ...compactRosterItem(saved), brief_seq: msg.seq });
          continue;
        }
        if (instructions.role === 'monitor') {
          const saved = await updateWorker(swarmId, spec.name, { state: 'waiting', run_id: null, parked_on: 'board_wait' },
            { ...storage, expectedRun: runIds[index] });
          spawned.push({ ...compactRosterItem(saved), brief_seq: msg.seq });
          continue;
        }
        const sourceCwd = ctx.cwd || forkWorker?.worktree_path || forkWorker?.source_cwd;
        const openingWorker = await getWorker(swarmId, spec.name, storage);
        const { goal } = await withHeadNudge(buildWorkerInstructions({ ...instructions, forkContext }), swarmId, openingWorker, ctx.sessionsDir);
        const run = await ctx.dispatchRunImpl({
          run_id: runIds[index], goal,
          cwd: sourceCwd,
          access,
          workspace: workspace === 'branch' ? 'share' : workspace,
          cli,
          ...(model ? { model } : {}),
          ...(tier ? { tier } : {}),
          ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(args.verify_cmd !== undefined ? { verify_cmd: args.verify_cmd } : {}),
          ...(args.max_verify_retries !== undefined ? { max_verify_retries: args.max_verify_retries } : {}),
          ...(args.owned_paths !== undefined ? { owned_paths: args.owned_paths } : {}),
          title: `${spec.name}: ${spec.taskSummary.slice(0, 48)}`,
          host_conversation_id: ctx.hostConversationId || undefined,
          gemini_family: ctx.geminiFamily,
          background: true,
          mcp: true,
          sandbox: access === 'inspect' ? 'read-only' : undefined,
          swarm_id: swarmId,
          swarm_agent: spec.name,
          expected_report: `Post your final result via board_post mentioning @${owner} with [done] prefix, listing changed files and verification results.`,
        }, {
          policyConversationId: policyHost,
          swarmParent: options.workerTurn && parent ? { name: actor, runId: options.workerTurn.runId } : undefined,
          swarmFork: args.fork ? { source: forkSource, parentRunId: forkWorker?.run_id, parentWorker: args.fork,
            prompt: buildWorkerInstructions({ ...instructions, nativeParent: args.fork }) } : undefined,
          configPath: ctx.configPath,
          sessionsDir: ctx.sessionsDir,
          magpieConfigDir: ctx.magpieConfigDir,
          probeTimeoutMs: ctx.probeTimeoutMs,
          agent: ctx.agent,
          env: {
            ...ctx.env,
            GEMPT_SWARM_WORKSPACE_MODE: workspace === 'branch' ? 'branch' : '',
            GEMPT_SWARM_ID: swarmId,
            GEMPT_AGENT_NAME: spec.name,
            GEMPT_SESSIONS_DIR: ctx.sessionsDir,
          },
        });
        const saved = await updateWorker(swarmId, spec.name, {
          run_id: run.run_id,
          session_id: run.session_id,
          cli: run.cli || cli,
          worktree_path: run.worktree_path || null,
          source_cwd: run.source_cwd || run.cwd || ctx.cwd || forkWorker?.source_cwd || null,
          model: run.model || model, desired_model: run.model || model, applied_model: run.model || model,
        }, { sessionsDir: ctx.sessionsDir, expectedRun: runIds[index] });
        const degradedCapabilities = run.runtime_capabilities?.degraded_capabilities
          ?? run.result?.runtime_capabilities?.degraded_capabilities ?? run.result?.degraded_capabilities;
        spawned.push({ ...compactRosterItem(saved || await getWorker(swarmId, spec.name, storage)), brief_seq: msg.seq,
          ...(degradedCapabilities?.length ? { degraded_capabilities: degradedCapabilities.slice(0, 8) } : {}),
          ...(run.dirty_source_warning ? { dirty_source_warning: run.dirty_source_warning } : {}) });
      } catch (err) {
        for (const remaining of specs.slice(index)) {
          await updateWorker(swarmId, remaining.name, { state: 'stopped', error: String(err?.message || err) }, storage);
        }
        throw err;
      }
    }

    await progressDependencies(swarmId, { ...options, configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env });
    for (const [index, spec] of specs.entries()) {
      const latest = await getWorker(swarmId, spec.name, storage);
      if (latest) spawned[index] = { ...spawned[index], ...compactRosterItem(latest) };
    }
    const head = await getBoardHead(swarmId, { sessionsDir: ctx.sessionsDir });
    return {
      ok: true,
      swarm_id: swarmId,
      workers: spawned,
      head, open_board: SIDECAR_URI,
      wait_command: buildBoardWaitCommand(swarmId, { since: lastBriefSeq, env: ctx.env }),
    };
  }

  if (action === 'model') {
    const workerName = validateWorkerName(args.name || actor);
    const overview = await getSwarmOverview(swarmId, { sessionsDir: ctx.sessionsDir, messageLimit: 0 });
    const worker = overview?.roster.find((w) => w.name === workerName);
    if (!worker) throw new Error(`Worker '${workerName}' not found in swarm '${swarmId}'.`);
    if (parent && worker.name !== actor && worker.added_by !== actor) throw new Error('Cannot switch the model of another worker’s helper.');
    if (worker.state === 'killed') throw new Error(`Worker '${workerName}' has been killed and cannot switch models.`);
    if (worker.state !== 'waiting' && worker.state !== 'stopped' && worker.name !== actor) {
      throw new Error(`Worker '${workerName}' must be in 'waiting' or 'stopped' state to switch model (current: ${worker.state}).`);
    }
    const nextModel = args.model !== undefined ? (String(args.model || '').trim() || null) : worker.model;
    const nextTier = args.tier !== undefined ? (String(args.tier || '').trim() || null) : worker.tier;
    const nextCli = args.cli !== undefined ? (String(args.cli || '').trim().toLowerCase() || worker.cli) : worker.cli;
    if (nextCli && !CLI_CHOICES.includes(nextCli)) {
      throw new Error(`Invalid cli '${args.cli}'. Expected one of: ${CLI_CHOICES.join(', ')}.`);
    }
    if (worker.state === 'stopped' || (worker.name === actor && worker.state !== 'waiting')) {
      const queued = await updateWorker(swarmId, workerName, { desired_model: nextModel,
        desired_runtime: { model: nextModel, tier: nextTier, cli: nextCli } },
      { ...storage, expectedState: worker.state, expectedRun: worker.run_id });
      if (!queued) throw new Error('Worker state changed concurrently; retry model switch.');
      return { ok: true, swarm_id: swarmId, worker: compactRosterItem(queued), pending: true };
    }
    const runId = randomUUID().replaceAll('-', '');
    const claimed = await claimWorkerWake(swarmId, worker, {
      model: nextModel,
      desired_model: nextModel,
      tier: nextTier,
      cli: nextCli,
      state: 'working',
      run_id: runId,
      parked_on: null,
      error: null,
    }, { ...storage, ...workerSlots(cfg, ctx.configPath, policyHost, { magpieConfigDir: ctx.magpieConfigDir, env: ctx.env, model: nextModel, cli: nextCli }) });
    if (!claimed) {
      throw new Error(`Worker '${workerName}' state changed concurrently; retry model switch.`);
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? ` Reason: ${args.reason.trim()}.` : '';
    let notice;
    let run;
    try {
      notice = await postBoardMessage(swarmId, {
        from: actor,
        kind: 'system',
        text: `@${workerName} Switching runtime to ${nextModel || nextTier || nextCli}.${reason} Resume any unfinished work.`,
        meta: { model_switch: { model: nextModel, tier: nextTier, cli: nextCli } },
      }, { sessionsDir: ctx.sessionsDir });
      const formatted = formatBoardMessagesForWorker([notice]);
      const isCrossRuntimeSwitch = (nextCli && worker.cli && nextCli !== worker.cli)
        || (nextModel && worker.model && nextModel !== worker.model);
      const resumeCwd = (worker.workspace === 'branch' ? worker.source_cwd : worker.worktree_path)
        || worker.source_cwd || overview.swarm.cwd || ctx.cwd;
      const switchHandoffPrompt = isCrossRuntimeSwitch
        ? buildSwarmForkHandoffPrompt({
            swarmId,
            parentName: workerName,
            parentWorker: worker,
            session: isValidSessionId(worker.session_id) ? readJsonSafe(join(ctx.sessionsDir, `${worker.session_id}.json`)) : null,
            memory: [],
            cwd: resumeCwd,
            sessionsDir: ctx.sessionsDir,
          })
        : '';
      const switchBaseGoal = [switchHandoffPrompt, formatted.text].filter(Boolean).join('\n\n');
      const { goal, readThrough } = await withHeadNudge(switchBaseGoal, swarmId, worker, ctx.sessionsDir, formatted);
      await markDelivered(swarmId, [notice.seq], workerName, { sessionsDir: ctx.sessionsDir });
      run = await ctx.dispatchRunImpl({
        run_id: runId,
        goal,
        cwd: resumeCwd,
        timeout_sec: worker.timeout_sec,
        access: worker.access || 'change',
        workspace: worker.worktree_path ? 'inherit' : (worker.workspace || 'inherit'),
        cli: nextCli,
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextTier ? { tier: nextTier } : {}),
        ...(worker.session_id ? { session_id: worker.session_id } : {}),
        title: `${workerName}: model switch`,
        host_conversation_id: overview.swarm.host_conversation_id || ctx.hostConversationId || undefined,
        background: true,
        mcp: true,
        sandbox: worker.access === 'inspect' ? 'read-only' : undefined,
        swarm_id: swarmId,
        swarm_agent: workerName,
      }, {
        swarmParent: parentOf(worker),
        configPath: ctx.configPath,
        sessionsDir: ctx.sessionsDir,
        magpieConfigDir: ctx.magpieConfigDir,
        probeTimeoutMs: ctx.probeTimeoutMs,
        agent: ctx.agent,
        env: {
          ...ctx.env,
          GEMPT_SWARM_ID: swarmId,
          GEMPT_AGENT_NAME: workerName,
          GEMPT_SESSIONS_DIR: ctx.sessionsDir,
        },
      });
      if (readThrough) await markRead(swarmId, workerName, readThrough, storage);
    } catch (err) {
      await updateWorker(swarmId, workerName, {
        state: worker.state,
        run_id: worker.run_id,
        model: worker.model,
        desired_model: worker.desired_model,
        tier: worker.tier,
        cli: worker.cli,
        parked_on: worker.parked_on,
        error: String(err?.message || err),
      }, { sessionsDir: ctx.sessionsDir, expectedRun: runId, expectedState: 'working' });
      throw err;
    }
    const updated = await updateWorker(swarmId, workerName, {
      run_id: run.run_id,
      session_id: run.session_id || worker.session_id,
      worktree_path: run.worktree_path || worker.worktree_path,
      applied_model: run.model || nextModel, desired_runtime: null,
    }, { sessionsDir: ctx.sessionsDir, expectedRun: runId }) || await getWorker(swarmId, workerName, storage);
    return {
      ok: true,
      swarm_id: swarmId,
      worker: compactRosterItem(updated),
      seq: notice.seq,
      run_id: run.run_id,
    };
  }

  if (action === 'kill') {
    const workerName = validateWorkerName(args.name);
    const roster = await listRoster(swarmId, storage);
    const exact = roster.find((w) => w.name === workerName);
    const group = new RegExp('^' + workerName + '-\\d+$');
    const targets = exact ? [exact] : roster.filter((w) => w.state !== 'killed' && group.test(w.name));
    if (!targets.length) throw new Error(`Worker '${workerName}' not found in swarm '${swarmId}'.`);
    if (parent && targets.some((w) => w.added_by !== actor)) throw new Error('Cannot kill a helper added by another member.');
    let interrupted = false;
    const workers = [];
    const cleaned_workspaces = [];
    for (const worker of targets) {
      const killed = await killWorkerRecord(swarmId, worker.name, {
        ...storage, expectedState: worker.state, expectedRun: worker.run_id,
      });
      if (!killed) throw new Error(`Worker '${worker.name}' changed state concurrently; retry kill.`);
      let interruptFailed = false;
      if (worker.run_id && ['working', 'waiting_reply'].includes(worker.state)) {
        try {
          const result = await ctx.interruptRunImpl(worker.run_id, { configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env });
          interruptFailed = result?.ok === false;
          interrupted ||= !interruptFailed;
        } catch { interruptFailed = true; }
      }
      if (!interruptFailed && killed.run_id && worker.worktree_path && worker.source_cwd && ['share', 'branch'].includes(worker.workspace)) {
        try {
          const run = ctx.readRunImpl(killed.run_id, ctx.sessionsDir, { readonly: true });
          if (!pidAlive(run?.pid) && !run?.remote_turn_unconfirmed && ['finished', 'failed', 'interrupted', 'stopped'].includes(run?.state)) {
            const cleaned = await cleanKilledWorkspace(swarmId, killed, (current) => {
              const clean = current.workspace === 'branch' ? removeBranchWorkspace : removeShareWorktree;
              return clean(current.source_cwd, current.worktree_path, ctx.env, storage);
            }, storage);
            if (cleaned) {
              cleaned_workspaces.push(killed.worktree_path);
              killed.worktree_path = null;
            }
          }
        } catch { /* Keep isolation data when ownership or Git cleanliness cannot be verified. */ }
      }
      workers.push(compactRosterItem(killed));
    }
    await progressDependencies(swarmId, { ...options, configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env });
    return { ok: true, swarm_id: swarmId, worker: workers[0], workers, interrupted, cleaned_workspaces };
  }
}

export async function handleBoardAction(args = /** @type {Record<string, any>} */ ({}), options = /** @type {Record<string, any>} */ ({})) {
  const action = String(args.action || 'read').trim();
  if (!VALID_BOARD_ACTIONS.includes(action)) {
    throw new Error(`Invalid board action '${action}'. Choose one of: ${VALID_BOARD_ACTIONS.join(', ')}.`);
  }
  const ctx = resolveEngineContext(args, options);
  const swarmId = await resolveActionSwarmId(args.swarm_id, ctx, options.actor);

  if (action === 'post') {
    const from = String(args.from || options.defaultFrom || 'coordinator').trim().toLowerCase() || 'coordinator';
    const worker = !args.channel && !['coordinator', 'human'].includes(from) && await getWorker(swarmId, from, { sessionsDir: ctx.sessionsDir });
    const channel = args.channel || (worker && homeChannelOf(worker.role, worker.channels, await listChannels(swarmId, { sessionsDir: ctx.sessionsDir }))) || MAIN;
    const message = await postBoardMessage(swarmId, {
      from, channel, requestId: args.request_id,
      kind: args.kind || 'message',
      text: args.text,
      mentions: args.mentions,
      screenshots: args.screenshots,
      replyToSeq: args.reply_to_seq,
      meta: args.meta,
    }, { sessionsDir: ctx.sessionsDir,
      workerTurn: options.workerTurn,
      ...(!options.actor || options.actor === 'coordinator' ? { hostConversationId: ctx.hostConversationId, cwd: ctx.cwd } : {}) });
    const deliveryOptions = { ...options, configPath: ctx.configPath, sessionsDir: ctx.sessionsDir, env: ctx.env };
    const deliveries = await routeBoardDeliveries(swarmId, deliveryOptions);
    // A dormant monitor has no live model turn or daemon tick. An incoming
    // post still lets its persisted state wake immediately.
    await sweepSwarmMonitors({ swarmId, sessionsDir: ctx.sessionsDir, env: ctx.env,
      dispatchAlert: async (id) => { deliveries.push(...await routeBoardDeliveries(id, deliveryOptions)); } });
    return { ok: true, swarm_id: swarmId, message, head: message.seq, deliveries, ...(message.warnings ? { warnings: message.warnings } : {}) };
  }

  if ((action === 'read' && args.status) || action === 'roster') {
    const status = await handleSwarmAction({ action: 'status', swarm_id: swarmId }, options);
    return { ok: true, swarm_id: swarmId, head: status.head, roster: status.roster };
  }
  if (action === 'read') {
    const messages = await readBoardMessages(swarmId, {
      since: args.since,
      channel: args.channel,
      viewer: args.viewer || args.from || 'coordinator', workerTurn: options.workerTurn,
      seqs: args.seqs,
      limit: args.limit ?? 20,
      sessionsDir: ctx.sessionsDir,
    });
    const head = await getBoardHead(swarmId, { sessionsDir: ctx.sessionsDir });
    return { ok: true, swarm_id: swarmId, head, messages };
  }

  if (action === 'wait') {
    const head = await getBoardHead(swarmId, { sessionsDir: ctx.sessionsDir });
    if (args.since != null && (!Number.isSafeInteger(args.since) || args.since < 0 || args.since > head)) {
      throw new Error('Pass a sequence actually read, at or below the current board head.');
    }
    const since = args.since !== undefined && args.since !== null
      ? Math.max(0, Math.trunc(Number(args.since) || 0))
      : head;
    const mentionsOnly = args.mentions_only !== false;
    const channel = args.channel;
    if (channel && ![MAIN, ALL].includes(channel)) validateChannelName(channel);
    const viewer = args.viewer || args.from;
    if (viewer && !['coordinator', 'human'].includes(viewer)) {
      const storage = { sessionsDir: ctx.sessionsDir, workerTurn: options.workerTurn };
      const parked = await parkWorker(swarmId, viewer, { ...storage, since: args.since, mentionsOnly, channel });
      if (!parked) throw new Error('Unknown worker.');
      const messages = await listUndeliveredForWorker(swarmId, viewer, { ...storage, since, channel, includeDelivered: true });
      if (messages.length) {
        const seq = messages.at(-1).seq;
        await updateWorker(swarmId, viewer, { last_park_blocked_seq: seq, parked_on: null }, storage);
      }
      return { ok: true, swarm_id: swarmId, head, since, mentions_only: mentionsOnly, parked: !messages.length,
        park_blocked: !!messages.length, messages };
    }
    await updateWorker(swarmId, 'coordinator', { state: 'waiting', wake_mode: mentionsOnly ? 'mentions' : 'anything', wait_since: since },
      { sessionsDir: ctx.sessionsDir });
    const wait_command = buildBoardWaitCommand(swarmId, { since, mentionsOnly, env: ctx.env })
      + (channel ? ` --channel "${channel}"` : '');
    return { ok: true, swarm_id: swarmId, since, head, mentions_only: mentionsOnly, wait_command };
  }
}
