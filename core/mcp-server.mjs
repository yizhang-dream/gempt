import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, resolveConfigPath, resolveSessionsDir } from '../magpie_plugin/lib/backend.mjs';
import { MCP_SYNC_CONSULT_WAIT_SEC } from '../magpie_plugin/lib/routing.mjs';
import { generateSessionId, loadSession } from '../magpie_plugin/lib/tools/session.mjs';
import { outputTokensPerSec } from './token-usage.mjs';
import { validateConsultSelection } from './consensus.mjs';
import { validateExplicitModel } from './magpie.mjs';
import { checkWorkSplitDispatch, configuredConsultTimeoutSec, GEMPT_VERSION, getWorkSplit, resolveEffectiveConfig, sessionPolicyHost, workSplitBypass } from './config.mjs';
import { formatQuotaFallbackBanner, resolveQuotaWorkSplit } from './codex-guard.mjs';
import { readDispatchContext, readHostContext } from './host-context.mjs';
import { resolveDispatchHost } from './runs-io.mjs';
import { LAUNCHER_META, LAUNCHER_PATH, LAUNCHER_TYPE, LAUNCHER_URI, SIDECAR_URI } from './mcp-app.mjs';
import { scopedRunRecords } from './live-service.mjs';
import { ACTIVE_STATES, buildWaitCommand, checkRunPolicy, compactRunReceipt, dispatchRun, interruptRun, pendingToolCalls, readRun, refreshRun, replyToolCall, runWithinRoot, steerRun, validateExecTimeoutSec } from './runs.mjs';
import { isPlainObject, lockStaleMsForBudget, parseToolArguments, resolvePath, validateSessionId, withLock, withinPath } from './state.mjs';
import { handleBoardAction, handleSwarmAction, routeBoardDeliveries } from './swarm-engine.mjs';
import { getSwarmOverview, resolveSwarmDbPath, resolveSwarmId } from './swarm-bus.mjs';
import { claimSwarmTask, completeSwarmTask, createSwarmTasks, listSwarmTasks, updateSwarmTask } from './swarm-tasks.mjs';
import { runSwarmMergeQueue } from './swarm-merge-queue.mjs';
import { dispatchWorkflow } from './workflow-runtime.mjs';
import { listAvailableFlows } from './workflow-loader.mjs';
import { startSwarmMonitor } from './swarm-monitor.mjs';
import { TOOLS } from './tool-schemas.mjs';
import { normalizeTitle } from '../magpie_plugin/lib/activity.mjs';
export { TOOLS };

const textResult = (data, extras) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...extras });
const launcherSummary = (fields) => ({ ...fields, sidecar_uri: SIDECAR_URI, created_at_ms: Date.now() });
const inFlightConsults = new Map();

function consultStatusReceipt(sid, sessionsDir) {
  const cleanId = validateSessionId(sid);
  const active = inFlightConsults.get(cleanId);
  if (active) {
    if (active.status === 'pending') {
      return {
        session_id: cleanId,
        status: 'pending',
        pending: true,
        elapsed_sec: Number(((Date.now() - active.startedAt) / 1000).toFixed(2)),
        message: 'Consult still running; retry shortly.',
      };
    }
    if (active.status === 'failed') {
      return { session_id: cleanId, status: 'failed', error: active.error };
    }
    if (active.status === 'completed' && active.result) {
      return { status: 'completed', ...active.result };
    }
  }
  const session = loadSession(sessionsDir, cleanId);
  if (!session) throw new Error(`Unknown consult session '${cleanId}'.`);
  const turns = Array.isArray(session.turns) ? session.turns : [];
  const lastAssistant = [...turns].reverse().find((entry) => entry?.role === 'assistant');
  if (!lastAssistant) {
    return { session_id: cleanId, status: 'pending', pending: true, message: 'Consult has no completed reply yet.' };
  }
  const turnCount = turns.filter((entry) => entry?.role === 'assistant').length;
  const detail = session.turn_details?.[turnCount] || {};
  const elapsedSec = Number.isFinite(detail.elapsed_sec) ? Number(detail.elapsed_sec.toFixed(2)) : undefined;
  const tps = detail.tokens_per_sec ?? detail.output_tokens_per_sec
    ?? outputTokensPerSec(detail.usage, detail.elapsed_sec);
  return {
    session_id: cleanId,
    status: 'completed',
    model: session.model || detail.served_model || detail.sent_model,
    tier: session.tier || detail.tier,
    reasoning_effort: session.reasoning_effort || detail.reasoning_effort,
    ...(elapsedSec !== undefined ? { elapsed_sec: elapsedSec } : {}),
    ...(tps != null ? { tokens_per_sec: tps } : {}),
    text: lastAssistant.content,
    warnings: detail.warnings || [],
  };
}
function runStatus(record, options, full) {
  if (!full && !ACTIVE_STATES.has(record.state)) {
    const { run_id, state, session_id, text, error, ...details } = compactRunReceipt(record, {
      title: record.title && normalizeTitle(record.title), ...(record.remote_turn_unconfirmed && { unconfirmed: true }),
    });
    return { id: run_id, st: state, sid: session_id, msg: text, err: error, ...details };
  }
  const item = { id: record.run_id, st: record.state, sid: record.session_id, title: record.title };
  if (ACTIVE_STATES.has(record.state)) item.wait = buildWaitCommand(record.run_id, options);
  if (record.remote_turn_unconfirmed) item.unconfirmed = true;
  const asks = pendingToolCalls(record).map((pending) => ({ ...pending, q: pending.arguments?.question }));
  if (asks.length) item.ask = asks[0];
  if (asks.length > 1) item.asks = asks;
  if (record.error) item.err = record.error;
  if (record.result?.text) item.msg = record.result.text;
  return item;
}

async function control(args, options) {
  if (Object.hasOwn(args, 'wait_sec')) {
    throw new Error('gpt_ctl does not support wait_sec polling; use `gempt-wait <run_id>` via background run_command.');
  }
  const requested = String(args.action || 'status').trim();
  const action = ['cancel', 'abort'].includes(requested) ? 'interrupt' : requested;
  if (action === 'restart_server') {
    const { controlResident } = await import('../magpie_plugin/lib/app-server-control.mjs');
    const result = await controlResident(action, { force: args.force === true }, options.configPath);
    return textResult(result, { isError: !result.ok });
  }
  if (!['status', 'steer', 'interrupt', 'reply'].includes(action)) throw new Error(`Invalid action: ${action}`);
  if (action === 'status' && !args.run_id && typeof args.session_id === 'string' && args.session_id.trim()) {
    return textResult(consultStatusReceipt(args.session_id.trim(), options.sessionsDir));
  }
  const runId = typeof args.run_id === 'string' && args.run_id ? args.run_id : null;
  if (!runId && action !== 'status') throw new Error(`run_id is required for action='${action}'.`);
  const record = runId && readRun(runId, options.sessionsDir);
  if (record && !runWithinRoot(record, options.root)) throw new Error('Run outside host workspace');
  if (action === 'steer') return textResult(await steerRun(runId, String(args.message || ''), options));
  if (action === 'interrupt') return textResult(await interruptRun(runId, options));
  if (action === 'reply') return textResult(replyToolCall(runId, String(args.call_id || ''), String(args.message || ''), options));
  if (record) return textResult(runStatus(await refreshRun(record, options), options, args.full === true));
  const { items, routing } = scopedRunRecords({ host_conversation_id: args.host_conversation_id,
    scope: args.scope === 'all' ? 'all' : 'session' }, options);
  const active = [], recent = [];
  for (const record of items) {
    const run = await refreshRun(record, options);
    (ACTIVE_STATES.has(run.state) ? active : recent).push({ id: run.run_id, st: run.state, t: run.title });
  }
  return textResult({ split: routing.profile, label: routing.label, concurrency: routing.concurrency, active, recent });
}

export async function handleTool(name, args, env = process.env, overrides = /** @type {Record<string, any>} */ ({}), callCtx) {
  const options = {
    configPath: resolveConfigPath(env.GEMPT_CONFIG), sessionsDir: resolveSessionsDir(env.GEMPT_SESSIONS_DIR),
    root: env.GEMPT_WORKSPACE_ROOT?.trim() ? resolvePath(env.GEMPT_WORKSPACE_ROOT.trim()) : null, env,
    magpieConfigDir: env.MAGPIE_CONFIG_DIR, ...overrides,
  };
  if (name === 'gpt_media') {
    const { generateMedia } = await import('./media.mjs');
    return textResult(await generateMedia(args, options));
  }
  if (name === 'gpt_ctl') {
    const policyHost = sessionPolicyHost(args);
    const cfg = resolveEffectiveConfig(readJsonSafe(options.configPath), policyHost);
    const policyCheck = checkWorkSplitDispatch(getWorkSplit(cfg), name, args);
    if (!policyCheck.allowed) throw new Error(policyCheck.reason);
    return control(args, options);
  }
  if (name === 'gpt_swarm') {
    const action = String(args.action || 'status').trim();
    if (action === 'workflow') {
      if (String(args.op || '').trim() === 'list') {
        const canonicalRoot = options.root ? resolvePath(options.root) : null;
        const flowCwd = canonicalRoot && (args.cwd == null || typeof args.cwd === 'string')
          ? resolvePath(resolve(canonicalRoot, args.cwd?.trim() || '.'))
          : (typeof args.cwd === 'string' && args.cwd.trim() ? resolvePath(args.cwd.trim()) : resolvePath(process.cwd()));
        if (canonicalRoot) {
          const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
          if (!withinPath(fold(flowCwd), fold(canonicalRoot))) {
            throw new Error(`Workflow cwd '${flowCwd}' is outside workspace root '${canonicalRoot}'.`);
          }
        }
        const flows = listAvailableFlows({ cwd: flowCwd, configPath: options.configPath, env });
        return textResult({ ok: true, cwd: flowCwd, count: flows.length, flows });
      }
      const data = await dispatchWorkflow(args, options);
      return textResult(data, {
        isError: data?.ok === false,
        structuredContent: launcherSummary({
          kind: 'workflow',
          action: 'workflow',
          run_id: data.run_id,
          session_id: data.session_id,
          title: data.title ?? null,
          state: data.state || 'running',
          auto_open_panel: false,
        }),
      });
    }
    if (action === 'tasks' || action === 'merge_queue') {
      const op = String(args.op || 'list').trim();
      const isReadOnlyTasks = action === 'tasks' && op === 'list';
      const swarmCwd = options.root && (args.cwd == null || typeof args.cwd === 'string')
        ? resolve(options.root, args.cwd?.trim() || '.')
        : typeof args.cwd === 'string' && args.cwd.trim() ? resolvePath(args.cwd.trim()) : undefined;
      const context = isReadOnlyTasks ? readHostContext(options.configPath, swarmCwd) : readDispatchContext(options.configPath, swarmCwd);
      const hostId = args.host_conversation_id || context.conversation_id || null;
      const swarmId = await resolveSwarmId({
        swarmId: args.swarm_id,
        hostConversationId: hostId,
        cwd: swarmCwd,
        sessionsDir: options.sessionsDir,
        workspaceRoots: options.root ? [options.root] : null,
      });
      if (!isReadOnlyTasks) {
        const persisted = await getSwarmOverview(swarmId, { sessionsDir: options.sessionsDir, messageLimit: 0 });
        const policyHost = persisted?.swarm?.host_conversation_id || hostId;
        const qs = resolveQuotaWorkSplit(resolveEffectiveConfig(readJsonSafe(options.configPath), policyHost), {
          configPath: options.configPath, magpieConfigDir: options.magpieConfigDir, env: options.env, model: args.model, cli: args.cli,
        });
        const mode = qs.effective;
        const policyCheck = checkWorkSplitDispatch(mode, name, args, {
          bypass: workSplitBypass(options.configPath, policyHost, mode),
        });
        if (!policyCheck.allowed) throw new Error(qs.autoSuspended ? formatQuotaFallbackBanner(qs) : policyCheck.reason);
      }
      const dbPath = resolveSwarmDbPath(options.sessionsDir);
      let data;
      if (action === 'tasks') {
        if (op === 'list') {
          data = listSwarmTasks(dbPath, swarmId, {
            status: args.status,
            owner: args.owner,
            claimableOnly: Boolean(args.claimable_only),
          });
        } else if (op === 'create') {
          const items = Array.isArray(args.tasks) && args.tasks.length
            ? args.tasks
            : [{
              id: args.task_id,
              title: args.title,
              description: args.brief || args.notes,
              status: args.status,
              owner: args.owner || args.name,
              owned_paths: args.owned_paths,
              depends_on: args.depends_on,
              worktree_run_id: args.worktree_run_id,
              worktree_path: args.worktree_path,
              verify_cmd: args.verify_cmd,
              notes: args.notes,
            }];
          data = createSwarmTasks(dbPath, swarmId, items, { cwd: swarmCwd });
        } else if (op === 'claim') {
          if (!args.task_id) throw new Error('`task_id` is required for gpt_swarm(action="tasks", op="claim").');
          data = claimSwarmTask(dbPath, swarmId, args.task_id, args.owner || args.name || 'coordinator');
        } else if (op === 'update') {
          if (!args.task_id) throw new Error('`task_id` is required for gpt_swarm(action="tasks", op="update").');
          const patch = {};
          for (const key of ['title', 'status', 'owner', 'owned_paths', 'depends_on',
            'worktree_run_id', 'worktree_path', 'verify_cmd', 'notes']) {
            if (Object.hasOwn(args, key) && args[key] !== undefined) patch[key] = args[key];
          }
          data = updateSwarmTask(dbPath, swarmId, args.task_id, patch);
        } else if (op === 'complete') {
          if (!args.task_id) throw new Error('`task_id` is required for gpt_swarm(action="tasks", op="complete").');
          data = completeSwarmTask(dbPath, swarmId, args.task_id, {
            owner: args.owner || args.name || 'coordinator',
            status: args.status || 'review',
            worktree_run_id: args.worktree_run_id,
            worktree_path: args.worktree_path,
            notes: args.notes,
          });
        } else {
          throw new Error(`Unsupported tasks op '${op}'. Expected list, create, claim, update, or complete.`);
        }
      } else {
        data = await runSwarmMergeQueue({
          dbPath,
          sessionsDir: options.sessionsDir,
          swarmId,
          cwd: swarmCwd,
          dryRun: Boolean(args.dry_run),
          configPath: options.configPath, approval_policy: args.approval_policy, require_approval: args.require_approval,
          threeWay: args.three_way !== false,
          verifyCmd: args.verify_cmd,
          postToBoard: true,
          env,
        });
      }
      const overview = await getSwarmOverview(swarmId, { sessionsDir: options.sessionsDir, messageLimit: 0 }).catch(() => null);
      const roster = (overview?.roster ?? []).filter(({ state, role }) => state !== 'killed' && role !== 'coordinator');
      return textResult(data, {
        isError: data?.ok === false,
        structuredContent: launcherSummary({
          kind: 'swarm', action, title: overview?.swarm.title ?? null,
          state: roster.some(({ state }) => state === 'working' || state === 'waiting_reply') ? 'working' : 'idle',
          swarm_id: swarmId, member_count: roster.length, auto_open_panel: false,
        }),
      });
    }
    const data = await handleSwarmAction(args, {
      ...options,
      agent: typeof callCtx?.agent === 'string' ? callCtx.agent : undefined,
    });
    if (action === 'models') return textResult(data);
    const overview = action === 'status' ? null
      : await getSwarmOverview(data.swarm_id, { sessionsDir: options.sessionsDir, messageLimit: 0 }).catch(() => null);
    const roster = (data.roster ?? overview?.roster ?? data.workers ?? []).filter(({ state, role }) => state !== 'killed' && role !== 'coordinator');
    return textResult(data, { structuredContent: launcherSummary({
      kind: 'swarm', action, title: data.title ?? overview?.swarm.title ?? data.goal?.title ?? null,
      state: roster.some(({ state }) => state === 'working' || state === 'waiting_reply') ? 'working' : 'idle',
      swarm_id: data.swarm_id, member_count: roster.length, auto_open_panel: action === 'add',
    }) });
  }
  if (name === 'gpt_board') {
    const board = await handleBoardAction(args, {
      ...options,
      agent: typeof callCtx?.agent === 'string' ? callCtx.agent : undefined,
    });
    return textResult(board);
  }
  if (!['gpt_run', 'gpt_ask'].includes(name)) throw new Error(`Unknown tool: ${name}`);
  if (name === 'gpt_ask') validateConsultSelection(args);
  validateExplicitModel(args.model);
  const cwd = options.root && (args.cwd == null || typeof args.cwd === 'string')
    ? resolve(options.root, args.cwd?.trim() || '.') : typeof args.cwd === 'string' ? args.cwd.trim() : args.cwd;
  const sessionId = String(args.session_id || '').trim();
  if (name === 'gpt_run') {
    const gate = checkRunPolicy({ ...args, cwd, session_id: sessionId }, options);
    if (!gate.allowed) throw new Error(gate.reason);
  }
  const goal = String(args.goal || '').trim();
  if (!goal) throw new Error('`goal` is required.');
  if (name === 'gpt_ask') {
    const prior = sessionId ? readJsonSafe(join(options.sessionsDir, `${validateSessionId(sessionId)}.json`)) : null;
    const { context, hostId, policyHost } = resolveDispatchHost(options.configPath, { ...args, cwd }, prior);
    const cfg = resolveEffectiveConfig(readJsonSafe(options.configPath), policyHost);
    validateExplicitModel(args.model, cfg);
    const qs = resolveQuotaWorkSplit(cfg, {
      configPath: options.configPath, magpieConfigDir: options.magpieConfigDir, env: options.env, model: args.model,
    });
    const mode = qs.effective;
    const policyCheck = checkWorkSplitDispatch(mode, name, args, { bypass: workSplitBypass(options.configPath, policyHost, mode) });
    if (!policyCheck.allowed) throw new Error(qs.autoSuspended ? formatQuotaFallbackBanner(qs) : policyCheck.reason);
    const family = args.gemini_family || (!policyHost || policyHost === context.conversation_id ? context.gemini_family : undefined);
    const { createExecutionTools } = await import('../magpie_plugin/lib/tools.mjs');
    const consult = createExecutionTools({ ...options,
      policyConversationId: policyHost, hostCwdBound: Boolean(context.recorded_at_ms && hostId === context.conversation_id) }).consult;
    if (!cwd && args.file_paths != null) throw new Error('cwd is required when providing file_paths.');
    const consultSessionId = sessionId || generateSessionId('consult');
    const controller = new AbortController();
    const execute = () => consult.execute({ goal, model: args.model, tier: args.tier, cwd, file_paths: args.file_paths, max_output_tokens: args.max_output_tokens,
      ...(args.effort ? { reasoning_effort: args.effort } : {}),
      ...(args.mode ? { mode: args.mode } : {}),
      ...(Array.isArray(args.models) && args.models.length ? { models: args.models } : {}),
      session_id: sessionId, gemini_family: family, mcp: true, host_conversation_id: hostId },
      { ...(callCtx || {}), consultSessionId, signal: controller.signal });
    const consultBudgetSec = configuredConsultTimeoutSec(cfg?.limits);
    const runConsult = () => (sessionId
      ? withLock(join(options.sessionsDir, `${validateSessionId(sessionId)}.node.lock`), execute,
        { staleMs: lockStaleMsForBudget(consultBudgetSec) })
      : execute());
    const configuredSync = Number(env.GEMPT_MCP_CONSULT_WAIT_SEC);
    const syncWindowSec = Number.isFinite(configuredSync) && configuredSync > 0 ? configuredSync : MCP_SYNC_CONSULT_WAIT_SEC;
    const entry = { status: 'pending', startedAt: Date.now(), controller, result: null, error: null };
    inFlightConsults.set(consultSessionId, entry);
    const background = runConsult().then((res) => {
      const payload = {
        session_id: res.session_id, model: res.served_model || res.model, tier: res.tier, reasoning_effort: res.reasoning_effort,
        ...(res.tokens_per_sec != null ? { tokens_per_sec: res.tokens_per_sec } : {}),
        text: res.text, warnings: res.warnings,
      };
      entry.status = 'completed';
      entry.result = payload;
      return payload;
    }, (err) => {
      entry.status = 'failed';
      entry.error = String(err?.message || err);
      throw err;
    });
    background.catch(() => {});
    if (consultBudgetSec != null && consultBudgetSec <= syncWindowSec) {
      try {
        return textResult(await background);
      } finally {
        inFlightConsults.delete(consultSessionId);
      }
    }
    let timer;
    const timeoutMarker = Symbol('sync_window_timeout');
    const outcome = await Promise.race([
      background,
      new Promise((resolveWait) => {
        timer = setTimeout(() => resolveWait(timeoutMarker), syncWindowSec * 1000);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    if (outcome !== timeoutMarker) {
      inFlightConsults.delete(consultSessionId);
      return textResult(outcome);
    }
    setTimeout(() => inFlightConsults.delete(consultSessionId), 10 * 60 * 1000).unref?.();
    return textResult({
      session_id: consultSessionId,
      status: 'pending',
      pending: true,
      elapsed_sec: Number(((Date.now() - entry.startedAt) / 1000).toFixed(2)),
      text: `Consult is still running in the background (exceeded ${syncWindowSec}s MCP sync window). Retrieve the completed answer with gpt_ctl(action="status", session_id="${consultSessionId}"), or dispatch gpt_run(access="inspect") for deep codebase audits.`,
      warnings: [`Exceeded ${syncWindowSec}s MCP sync window; continuing in background.`],
    });
  }
  const access = String(args.access || 'change').trim();
  if (!['inspect', 'change'].includes(access)) throw new Error(`Invalid access: ${access}`);
  if (access === 'inspect' && args.workspace === 'share') {
    throw new Error("workspace='share' is not allowed with read-only access ('inspect'); use workspace='inherit' for read-only inspection.");
  }
  const timeoutSec = validateExecTimeoutSec(args.timeout_sec);
  const syncBudget = Number(env.GEMPT_GPT_RUN_SYNC_SEC);
  if (Object.hasOwn(args, 'wait_sec') && (!Number.isFinite(args.wait_sec) || args.wait_sec < 0 || args.wait_sec > 10)) {
    throw new Error('wait_sec must be a finite number between 0 and 10.');
  }
  const waitSec = args.wait_sec ?? (Number.isFinite(syncBudget) && syncBudget > 0 ? Math.min(syncBudget, 10) : 0);
  const res = await dispatchRun({ goal, cwd, access, model: args.model, workspace: args.workspace, title: args.title, tier: args.tier,
    ...(args.cli ? { cli: args.cli } : {}),
    ...(args.effort ? { reasoning_effort: args.effort } : {}),
    ...(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    ...(args.cua === true ? { cua: true } : {}),
    verify_cmd: args.verify_cmd, max_verify_retries: args.max_verify_retries, owned_paths: args.owned_paths,
    host_conversation_id: args.host_conversation_id, gemini_family: args.gemini_family, mcp: true, session_id: sessionId,
    background: args.background ?? waitSec === 0, sandbox: access === 'inspect' ? 'read-only' : undefined,
    expected_report: 'Report concisely: changed files, verification commands/results, and any remaining blockers. Omit verbose raw logs.',
  }, { ...options, waitSec, returnRecord: true, agent: typeof callCtx?.agent === 'string' ? callCtx.agent : undefined });
  const launcherResult = (isError) => ({ isError, ...(!isError ? {
    structuredContent: launcherSummary({
      kind: 'run', action: 'start', title: res.title ?? normalizeTitle(args.title, goal, cwd),
      state: res.state, run_id: res.run_id, ...(res.gpt_lead && { swarm_id: res.swarm_id }), member_count: 1, auto_open_panel: true,
    }),
  } : {}) });
  if (ACTIVE_STATES.has(res.state)) {
    const wait = buildWaitCommand(res.run_id, options);
    if (['waiting_gemini', 'waiting_approval'].includes(res.state)) return textResult({ ...compactRunReceipt(res), wait_command: wait }, launcherResult(false));
    return textResult({ run_id: res.run_id, session_id: res.session_id, state: res.state, work_split: res.work_split, wait_command: wait,
      ...(res.gpt_lead && { swarm_id: res.swarm_id, root_run_id: res.root_run_id, actor: res.actor }),
      execution_timeout_sec: res.execution_timeout_sec, deadline: res.deadline,
      ...(res.cli ? { cli: res.cli } : {}),
      ...(res.model ? { model: res.model } : {}),
      text: `Run ${res.run_id} started. Execute \`${wait}\` via run_command(WaitMsBeforeAsync=500) for zero-poll wakeup.`,
      ...(res.worktree_path ? { worktree_path: res.worktree_path } : {}),
    }, launcherResult(false));
  }
  const receipt = compactRunReceipt(res);
  return textResult(receipt, launcherResult(res.state !== 'finished' || ['failed', 'unverified'].includes(receipt.verification?.status)));
}

const errorResponse = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, data } });

async function dispatch(request, env) {
  const { id, method, params = {} } = request;
  if (id == null || String(method).startsWith('notifications/')) return;
  const response = (result) => ({ jsonrpc: '2.0', id, result });
  try {
    switch (method) {
      case 'initialize':
        return response({ protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: { listChanged: false }, resources: {} },
          serverInfo: { name: 'gempt', version: GEMPT_VERSION } });
      case 'ping': return response({});
      case 'tools/list': return response({ tools: TOOLS });
      case 'resources/list':
        return response({ resources: [{ uri: LAUNCHER_URI, name: 'GemPT launcher', mimeType: LAUNCHER_TYPE, _meta: LAUNCHER_META }] });
      case 'resources/read':
        if (params?.uri !== LAUNCHER_URI) return errorResponse(id, -32002, 'Resource not found', { uri: params?.uri });
        return response({ contents: [{ uri: LAUNCHER_URI, mimeType: LAUNCHER_TYPE, _meta: LAUNCHER_META,
          text: await readFile(new URL(LAUNCHER_PATH, import.meta.url), 'utf8') }] });
      case 'tools/call': {
        const name = String(params?.name || '');
        const args = parseToolArguments(params?.arguments);
        try {
          return response(await handleTool(name, args, env));
        } catch (error) {
          return response({ content: [{ type: 'text', text: `Error in ${name}: ${error.message}` }], isError: true });
        }
      }
      default: return errorResponse(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    return errorResponse(id, -32603, error.message);
  }
}

export async function serveStdio(input = process.stdin, output = process.stdout, env = process.env) {
  const pending = new Set();
  const sessionsDir = resolveSessionsDir(env.GEMPT_SESSIONS_DIR);
  const stopMonitor = startSwarmMonitor({ sessionsDir, env,
    dispatchAlert: (swarmId) => routeBoardDeliveries(swarmId, { sessionsDir, env }) });
  const write = (message) => {
    if (message) output.write(`${JSON.stringify(message)}\n`);
  };
  const readline = createInterface({ input, crlfDelay: Infinity });
  readline.once('close', () => {
    stopMonitor();
    for (const entry of inFlightConsults.values()) {
      if (entry.status === 'pending') entry.controller.abort();
    }
  });
  for await (const line of readline) {
    if (!line.trim()) continue;
    let request;
    try { request = JSON.parse(line); } catch (error) {
      write(errorResponse(null, -32700, `Parse error: ${error.message}`));
      continue;
    }
    if (!isPlainObject(request)) continue;
    const task = dispatch(request, env).then(write);
    pending.add(task);
    task.finally(() => pending.delete(task));
  }
  await Promise.all(pending);
}

if (process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url))) await serveStdio();
