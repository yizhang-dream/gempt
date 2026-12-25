#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { installAgy } from '../core/agy-install.mjs';
import { handleBoardMcpTool } from '../core/board-mcp.mjs';
import { agyInstallPaths } from '../core/bundle-paths.mjs';
import { probeLiveConsole, resolveLiveConsoleInfo, runDoctor } from '../core/cli-doctor.mjs';
import { formatCodexHealthReport, runCodexHealthCheck } from '../core/codex-health.mjs';
import {
  createStyle, formatCliError, formatDoctorReport, formatGenericResult, formatMergeQueueResult, formatRescuePlan,
  formatRootHelp, formatRunLogs, formatRunReceipt, formatSwarmTasks, formatTimelineRow, formatUnifiedDiff,
  formatWorktreeApply, formatWorktreeDiscard, formatWorktreeList, formatWorktreePrune, resolveOutputMode, supportsColor,
} from '../core/cli-format.mjs';
import { runWatch } from '../core/cli-watch.mjs';
import { CLI_CHOICES, GEMPT_VERSION, getExecutionConfig, resolveSessionsDir } from '../core/config.mjs';
import { compactRunsDatabase } from '../core/db-compact.mjs';
import { queryEconomistAnalytics } from '../core/economist-telemetry.mjs';
import { readHostContext } from '../core/host-context.mjs';
import { readRunCached, runLiveOperation } from '../core/live-service.mjs';
import { handleTool, serveStdio } from '../core/mcp-server.mjs';
import { buildRescuePlan } from '../core/rescue.mjs';
import {
  ACTIVE_STATES, buildReplyCommand, buildWaitCommand, dispatchRun, interruptRun, listActiveRoster,
  pendingToolCalls, readRun, readWorkerContext, replyToolCall, stateEntries, steerRun,
  tryDelegateDispatch, validateExecTimeoutSec,
} from '../core/runs.mjs';
import { resolvePath } from '../core/state.mjs';
import { resolveSwarmDbPath, resolveSwarmId } from '../core/swarm-bus.mjs';
import { handleSwarmAction } from '../core/swarm-engine.mjs';
import { runSwarmMergeQueue } from '../core/swarm-merge-queue.mjs';
import { dispatchWorkflow } from '../core/workflow-runtime.mjs';
import { listAvailableFlows } from '../core/workflow-loader.mjs';
import { buildWorkflowTrace, renderTraceMarkdown } from '../core/workflow-trace.mjs';
import { claimSwarmTask, completeSwarmTask, createSwarmTasks, listSwarmTasks, updateSwarmTask } from '../core/swarm-tasks.mjs';
import { runWait, STATUS_USAGE, waitUsage } from '../core/wait.mjs';
import {
  applyShareWorktree, assertShareWorktree, diffShareWorktree, pruneAllShareWorktrees, pruneShareWorktrees,
  removeShareWorktree, syncPrunedWorktreeSessions, worktreesRoot,
} from '../core/worktrees.mjs';
import { findCodexCli } from '../magpie_plugin/lib/app-server-manager.mjs';
import {
  DEFAULT_TIERS, TIER_ORDER, VALID_FAILOVER_MODES, VALID_SANDBOXES, buildMcpSnippet,
  findMagpieCli, initSubscriptionConfig, normalizeDefaultTier, readJsonSafe, readState,
  resolveConfigPath, setDefaultSandbox, setDefaultTier, setEffortSettings,
} from '../magpie_plugin/lib/backend.mjs';

const string = { type: 'string' };
const flag = { type: 'boolean' };
const ECONOMICS_RANGES = ['1h', '6h', 'today', '24h', '7d', '30d', 'all'];
const goalOptions = { goal: string, 'goal-file': string, cwd: string, tier: string,
  family: string, session: string, host: string };
const commands = {
  doctor: { fix: flag, compact: flag, check: flag, 'reset-cooldown': flag },
  'codex-health': { account: string, force: flag, passive: flag, 'all-accounts': flag, proxy: string, 'cooldown-hours': string },
  'install-agy': { target: string, source: string, force: flag },
  run: { ...goalOptions, access: string, workspace: string, title: string, timeout: string, cli: string, cua: flag },
  rescue: { cwd: string, cli: string, model: string, tier: string, workspace: string, goal: string, timeout: string,
    'dry-run': flag, wait: flag, host: string, family: string },
  ask: { ...goalOptions, 'max-output-tokens': string, file: { ...string, multiple: true }, mode: string, model: { ...string, multiple: true }, 'blind-review': flag },
  'restart-server': { force: flag },
  version: {},
  mcp: {},
  discover: {},
  ui: { print: flag },
  logs: { tail: string, follow: { ...flag, short: 'f' } },
  watch: { interval: string, once: flag, active: flag },
  status: { 'run-id': string, 'run-ids': string, wait: flag, 'wait-all': flag,
    'heartbeat-sec': string, 'stale-sec': string },
  economics: { range: string, host: string, limit: string },
  'compact-db': { 'sessions-dir': string, 'dry-run': flag, 'no-archive': flag, 'prune-logs': flag },
  init: { 'non-interactive': flag, failover: string, sandbox: string,
    'utility-model': string, 'dry-run': flag },
  tier: {},
  sandbox: {},
  effort: { tier: string },
  steer: {},
  interrupt: {},
  'reply-tool': { failure: flag, text: string, message: string },
  'prune-worktrees': { 'max-age-hours': string, all: flag },
  worktree: { check: flag, '3way': flag, force: flag, 'max-age-hours': string, all: flag, 'require-approval': flag, 'approval-policy': string },
  'print-mcp': { installed: flag, target: string },
  board: { 'worker-context': string, swarm: string, from: string, kind: string, text: string, since: string, seqs: string, limit: string,
    'reply-to': string, channel: string, 'request-id': string, status: flag, 'no-mentions-only': flag,
    reason: string, context: string, media: { ...string, multiple: true }, 'args-json': string },
  swarm: { swarm: string, cwd: string, title: string, brief: string, 'brief-file': string, access: string, workspace: string,
    cli: string, model: string, tier: string, n: string, task: { ...string, multiple: true }, reason: string,
    'goal-title': string, 'goal-line': string, 'plan-json': string, host: string, family: string, timeout: string,
    claim: string, owner: string, create: string, complete: string, update: string, id: string, description: string,
    status: string, notes: string, 'owned-paths': string, 'depends-on': string, 'worktree-run-id': string,
    'worktree-path': string, claimable: flag, 'strict-paths': flag, 'dry-run': flag, verify: string,
    'no-3way': flag, 'no-board': flag, 'require-approval': flag, 'approval-policy': string },
  workflow: { script: string, cwd: string, description: string, prompt: string, 'args-json': string, 'wait-sec': string, wait: flag, host: string, markdown: flag, 'budget-usd': string, 'budget-tokens': string, 'soft-threshold-ratio': string },
};
const goalUsage = '[--goal TEXT|- | --goal-file PATH] [--cwd PATH] [--tier TIER] [--family FAMILY] [--session ID] [--host ID]';
const usages = {
  doctor: '[--fix] [--compact] [--check] [--reset-cooldown]',
  'codex-health': '[--passive] [--account EMAIL] [--all-accounts] [--force] [--proxy URL] [--cooldown-hours N]',
  'install-agy': '[--target PATH] [--source PATH] [--force]',
  run: `${goalUsage} [--access change|inspect] [--workspace inherit|share] [--title TITLE] [--timeout SECONDS|none|unlimited] [--cli CLI] [--cua]`,
  rescue: '[RUN_ID] [--cli CLI] [--model MODEL] [--tier TIER] [--goal TEXT] [--workspace inherit|share] [--cwd PATH] [--timeout SECONDS|none|unlimited] [--host ID] [--family FAMILY] [--dry-run] [--wait]',
  ask: `${goalUsage} [--file PATH ...] [--max-output-tokens N] [--mode consult|consensus|challenge|codereview] [--model MODEL ...] [--blind-review]`,
  mcp: '',
  discover: '',
  ui: '[--print]',
  logs: '<RUN_ID> [--tail N] [--follow|-f]',
  watch: '[--interval MS] [--once] [--active]',
  economics: '[--range 1h|6h|today|24h|7d|30d|all] [--host ID] [--limit N]',
  'compact-db': '[--sessions-dir PATH] [--dry-run] [--no-archive] [--prune-logs]',
  'restart-server': '[--force]',
  init: '[--non-interactive] [--failover MODE] [--sandbox MODE] [--utility-model MODEL] [--dry-run]',
  tier: '[TIER]',
  sandbox: '[MODE]',
  effort: '[low|medium|high|xhigh|auto] [--tier TIER]',
  steer: 'RUN_ID MESSAGE',
  interrupt: 'RUN_ID',
  'reply-tool': 'RUN_ID CALL_ID TEXT|- [--failure]\n       gempt reply-tool RUN_ID [CALL_ID] (--text | --message) TEXT|- [--failure]',
  'prune-worktrees': '[REPO_PATH] [--all] [--max-age-hours N]',
  worktree: {
    list: '[REPO_PATH] [--all]',
    diff: '<RUN_ID|PATH>',
    apply: '<RUN_ID|PATH> [--check] [--3way] [--require-approval] [--approval-policy POLICY]',
    discard: '<RUN_ID|PATH> [--force]',
    prune: '[REPO_PATH] [--all] [--max-age-hours N]',
  },
  'print-mcp': '[--installed] [--target PATH]',
  workflow: {
    run: '[FLOW_OR_PATH] [--script CODE] [--prompt TEXT] [--cwd PATH] [--args-json JSON] [--description TEXT] [--budget-usd N] [--budget-tokens N] [--wait-sec N] [--wait] [--host ID]',
    list: '[--cwd PATH]',
    trace: '<RUN_ID> [--markdown]',
  },
  board: {
    post: '[TEXT|- | --text TEXT|-] [--from NAME] [--kind KIND] [--channel NAME] [--reply-to SEQ] [--request-id ID]',
    read: '[--since SEQ] [--seqs SEQ[,SEQ...]] [--limit N] [--channel NAME] [--status]',
    roster: '',
    wait: '--since N [--no-mentions-only] [--channel NAME]',
    ask: 'QUESTION|- [--reason visual_check|clarification|decision|blocked] [--context TEXT] [--media PATH ...]',
    'publish-view': '[- | --args-json JSON|-]',
    join: '[--worker-context PATH]',
    swarm: '<status|add|kill|model|models|channel> [--args-json JSON|-]',
    task: '<list|create|claim|update|complete> [--args-json JSON|-]',
  },
  swarm: {
    title: '[TITLE | --title TITLE]',
    plan: '[--plan-json JSON] [--goal-title TITLE] [--goal-line TEXT]',
    add: 'NAME [--brief TEXT|- | --brief-file PATH] [--access change|inspect] [--workspace inherit|share]'
      + ' [--cli CLI] [--model MODEL] [--tier TIER] [--n N] [--task TEXT ...] [--family FAMILY] [--timeout SECONDS|none|unlimited]',
    status: '',
    kill: 'NAME',
    model: 'NAME [--model MODEL] [--tier TIER] [--cli CLI] [--reason TEXT]',
    tasks: '[SWARM_ID] [--claim ID --owner NAME] [--create TITLE|JSON|-] [--complete ID --owner NAME] [--status STATUS] [--owner NAME] [--claimable]',
    'merge-queue': '[SWARM_ID] [--cwd DIR] [--dry-run] [--verify CMD] [--no-3way] [--no-board]',
  },
};

function usage(command, action) {
  if (command === 'version') return 'Usage: gempt version | gempt --version | gempt -v';
  if (command === 'wait') return waitUsage('gempt wait');
  if (command === 'status') return STATUS_USAGE;
  const syntax = Object.hasOwn(usages, command) ? usages[command] : undefined;
  if (syntax === undefined) return formatRootHelp({ version: GEMPT_VERSION, color: supportsColor() });
  if (typeof syntax === 'string') return `Usage: gempt ${command}${syntax ? ` ${syntax}` : ''} [--config PATH] [--json] [--human]`;
  const actions = Object.hasOwn(syntax, action) ? [action] : Object.keys(syntax);
  const swarmFlag = ['board', 'swarm'].includes(command) ? ' [--swarm SWARM_ID]' : '';
  const shared = command === 'swarm' ? ' [--cwd PATH] [--host ID]' : '';
  return actions.map((name, i) => `${i ? '       ' : 'Usage: '}gempt ${command} ${name}${syntax[name] ? ` ${syntax[name]}` : ''}`
    + `${swarmFlag}${shared} [--config PATH] [--json] [--human]`).join('\n');
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  return text;
}
const printJson = (value) => console.log(JSON.stringify(value, null, 2));

function runGit(cwd, args, input) {
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const res = spawnSync('git', ['-C', cwd, '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8',
    env: gitEnv,
    timeout: 30_000,
    input,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res;
}

function gitTopLevel(cwd) {
  try {
    const res = runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
    return res.status === 0 && res.stdout.trim() ? resolvePath(res.stdout.trim()) : null;
  } catch {
    return null;
  }
}

function formatEconomicsSummary(report) {
  const s = report.summary || {};
  const by = s.by_action || {};
  const pct = (value) => value == null ? '—' : `${(value * 100).toFixed(1)}%`;
  const lines = [
    `GemPT Economist (${report.range}${report.host_conversation_id ? ` · host=${report.host_conversation_id}` : ''})`,
    `Decisions: ${s.total_decisions ?? 0} (continue=${by.continue ?? 0}, fork=${by.fork ?? 0}, compact=${by.compact ?? 0}, fresh=${by.fresh ?? 0})`,
    `Savings: ${s.total_est_savings_tokens ?? 0} est. tokens (avg ${pct(s.avg_savings_ratio)}) | Baseline=${s.total_baseline_cost ?? 0} -> Chosen=${s.total_chosen_cost ?? 0}`,
    `Cache Hit: ${pct(s.avg_cache_hit_ratio)} (cached=${s.total_actual_cached_tokens ?? 0}, fresh=${s.total_actual_fresh_tokens ?? 0})`,
    `Classifier: calls=${s.classifier_calls ?? 0}, fallbacks=${s.classifier_fallbacks ?? 0}`,
  ];
  for (const row of (report.recent || []).slice(0, 10)) {
    lines.push(`  - ${row.created_at} [${row.mode}] ${row.chosen_action}->${row.applied_action} model=${row.selected_model || '—'} effort=${row.selected_effort || '—'} saved=${Math.round(row.est_savings_tokens || 0)} (${pct(row.est_savings_ratio)})`);
  }
  return lines.join('\n');
}

function formatCompactionStats(stats) {
  const mb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  const lines = [
    `GemPT DB Compaction (${stats.dry_run ? 'dry-run' : 'applied'})`,
    `Database: ${stats.db_path}${stats.missing ? ' (missing)' : ''}`,
    `Rows: ${stats.rows_compacted ?? 0} / ${stats.rows_total ?? 0} compacted`,
    `Size: ${mb(stats.before_bytes ?? 0)} -> ${mb(stats.after_bytes ?? 0)} (saved ${mb(stats.saved_bytes ?? 0)}, ${stats.reduction_pct ?? 0}%)`,
  ];
  if (stats.run_logs?.pruned_files > 0) {
    lines.push(`Run logs: pruned ${stats.run_logs.pruned_files} file(s) from ${stats.run_logs.pruned_runs} terminal run(s) (freed ${mb(stats.run_logs.freed_bytes ?? 0)})`);
  }
  if ((stats.total_saved_bytes ?? 0) > (stats.saved_bytes ?? 0)) {
    lines.push(`Total reclaimed: ${mb(stats.total_saved_bytes)}`);
  }
  return lines.join('\n');
}

function choose(value, allowed, label) {
  if (value !== undefined && !allowed.includes(value)) throw new Error(`Invalid ${label} '${value}'. Choose ${allowed.join(', ')}.`);
  return value;
}

async function goalArgs(values, tiers) {
  const tier = choose(values.tier, tiers, '--tier');
  const family = choose(values.family, ['hydrogen', 'neon', 'carbon'], '--family');
  const goalFile = values['goal-file'];
  if (values.goal !== undefined && goalFile !== undefined) throw new Error('Choose --goal or --goal-file.');
  let goal = values.goal ?? '';
  if (goalFile !== undefined) {
    goal = readFileSync(resolvePath(goalFile), 'utf8');
  } else if (values.goal === '-' || (values.goal === undefined && !process.stdin.isTTY)) {
    goal = await readStdin();
  }
  goal = goal.trim();
  if (!goal) throw new Error('goal is required and must be a non-empty string.');
  return { goal, cwd: resolvePath(values.cwd ?? process.cwd()), tier, gemini_family: family,
    session_id: values.session?.trim(), host_conversation_id: values.host };
}

async function settings(options) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ask = async (label, fallback) => (await rl.question(`${label} [${fallback}] `)).trim() || fallback;
  try {
    const sandbox = choose(await ask('Default Codex sandbox', options.sandbox || 'workspace-write'), VALID_SANDBOXES, 'sandbox');
    const utilityModel = await ask('Utility model', options.utilityModel ?? options.plan.utility_model);
    return { failover: options.failover, sandbox, utilityModel };
  } finally {
    rl.close();
  }
}

function parseTimeout(value) {
  if (value === undefined) return undefined;
  if (/^(none|unlimited)$/i.test(value.trim())) return null;
  return validateExecTimeoutSec(value.trim() ? Number(value) : NaN);
}

async function readBoardJson(source) {
  const args = JSON.parse(source === '-' ? await readStdin() : source);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected a JSON object.');
  return args;
}

async function boardToolArgs(action, operand, values) {
  if (operand !== undefined && ['read', 'roster', 'wait', 'join'].includes(action)) {
    throw new Error(`Unexpected arguments for gempt board ${action}.`);
  }
  switch (action) {
    case 'post': {
      if (operand !== undefined && values.text !== undefined) throw new Error('Choose TEXT or --text.');
      let text = values.text ?? operand;
      if (text === '-' || (text === undefined && !process.stdin.isTTY)) text = await readStdin();
      return { text, kind: values.kind, channel: values.channel, request_id: values['request-id'],
        reply_to_seq: values['reply-to'] !== undefined ? Number(values['reply-to']) : undefined };
    }
    case 'read':
      return { since: values.since !== undefined ? Number(values.since) : undefined,
        seqs: values.seqs ? values.seqs.split(',').map((s) => Number(s.trim())).filter(Boolean) : undefined,
        limit: values.limit !== undefined ? Number(values.limit) : undefined, channel: values.channel, status: values.status };
    case 'roster':
    case 'join':
      return {};
    case 'wait':
      if (!values.since?.trim()) throw new Error('board wait requires --since N.');
      return { since: Number(values.since), channel: values.channel, mentions_only: !values['no-mentions-only'] };
    case 'ask':
      return { question: operand === '-' ? await readStdin() : operand,
        reason: choose(values.reason, ['visual_check', 'clarification', 'decision', 'blocked'], '--reason'),
        context: values.context, media_paths: values.media };
    case 'publish-view': {
      if (operand !== undefined && (operand !== '-' || values['args-json'] !== undefined)) throw new Error('Use --args-json JSON or stdin.');
      const source = values['args-json'] ?? operand;
      if (source === undefined && process.stdin.isTTY) throw new Error('A narrator view is required.');
      return readBoardJson(source ?? '-');
    }
    case 'swarm': {
      if (!operand) throw new Error('A swarm action is required.');
      const args = values['args-json'] === undefined ? {} : await readBoardJson(values['args-json']);
      return { ...args, action: operand };
    }
    case 'task': {
      const actionName = operand || 'list';
      const args = values['args-json'] === undefined ? {} : await readBoardJson(values['args-json']);
      return { ...args, action: actionName };
    }
  }
}

async function runBoard(action, operand, values, configPath) {
  choose(action, Object.keys(usages.board), 'board action');
  const env = process.env;
  const path = values['worker-context'] || env.GEMPT_WORKER_CONTEXT;
  const options = path ? readWorkerContext(path, { configPath: values.config && configPath }) : { configPath };
  if (path) {
    if ((values.swarm && values.swarm !== options.swarmId) || (values.from && values.from !== options.agentName)) {
      throw new Error('Worker context fixes the Swarm and actor.');
    }
  } else if (env.GEMPT_SWARM_ID && env.GEMPT_AGENT_NAME) {
    if (values.from !== undefined && values.from.trim().toLowerCase() !== env.GEMPT_AGENT_NAME.trim().toLowerCase()) {
      throw new Error('--from must match GEMPT_AGENT_NAME for a swarm worker.');
    }
    if (values.swarm !== undefined && values.swarm.trim() !== env.GEMPT_SWARM_ID.trim()) {
      throw new Error('--swarm must match GEMPT_SWARM_ID for a swarm worker.');
    }
  } else {
    const swarmId = (values.swarm || env.GEMPT_SWARM_ID)?.trim();
    if (!swarmId) options.hostConversationId = readHostContext(configPath).conversation_id;
    options.swarmId = swarmId || await resolveSwarmId({
      hostConversationId: options.hostConversationId, sessionsDir: env.GEMPT_SESSIONS_DIR });
    const from = values.from || env.GEMPT_AGENT_NAME || 'coordinator';
    // Manual post/read/roster historically run as coordinator, with a selectable sender or viewer.
    if (['post', 'read', 'roster'].includes(action)) {
      options.agentName = 'coordinator';
      options.defaultFrom = from;
    } else {
      options.agentName = from;
    }
  }
  const args = await boardToolArgs(action, operand, values);
  const response = await handleBoardMcpTool(`board_${action.replace('-', '_')}`, args, env, options);
  return JSON.parse(response.content[0].text);
}

function resolveWorktreeTarget(targetArg, sessionsDir) {
  let sourceCwd = process.cwd();
  let worktreePath;
  let runId = null, ownedPaths, hostConversationId;
  if (existsSync(targetArg)) {
    worktreePath = resolvePath(targetArg);
    try {
      const common = runGit(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (common.status === 0 && common.stdout.trim()) {
        const repoFromWt = dirname(resolvePath(common.stdout.trim()));
        if (existsSync(repoFromWt)) sourceCwd = repoFromWt;
      }
    } catch { /* fall back to cwd */ }
  } else {
    const run = readRun(targetArg, sessionsDir);
    if (!run.worktree_path) throw new Error(`Run ${targetArg} has no share worktree.`);
    worktreePath = run.worktree_path;
    runId = run.run_id;
    ownedPaths = run.owned_paths;
    hostConversationId = run.host_conversation_id;
    if (run.source_cwd) sourceCwd = run.source_cwd;
  }
  return { worktreePath, sourceCwd, runId, ownedPaths, hostConversationId };
}

function listManagedWorktrees({ repoPath, all = false, sessionsDir }) {
  const root = worktreesRoot(process.env);
  const filterRepo = !all && repoPath ? gitTopLevel(resolvePath(repoPath)) : (!all ? gitTopLevel(process.cwd()) : null);
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'branches' && e.name !== '.discarded');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const activePaths = new Set();
  try {
    for (const r of listActiveRoster({ limit: Infinity, sessionsDir, includeUnconfirmed: true })) {
      if (r.worktree_path) activePaths.add(resolvePath(r.worktree_path));
    }
  } catch { /* ignore */ }

  const runByWorktree = new Map();
  try {
    for (const entry of stateEntries(sessionsDir).slice(0, 200)) {
      try {
        const record = readRunCached(entry.id, sessionsDir, { stat: entry.stat, readonly: true });
        if (record.worktree_path) {
          const resolved = resolvePath(record.worktree_path);
          if (!runByWorktree.has(resolved)) runByWorktree.set(resolved, record);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const worktrees = [];
  for (const entry of entries) {
    const wtPath = resolvePath(join(root, entry.name));
    let sourceRepo = null;
    try {
      const common = runGit(wtPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (common.status === 0 && common.stdout.trim()) sourceRepo = dirname(resolvePath(common.stdout.trim()));
    } catch { /* broken worktree */ }
    if (filterRepo && sourceRepo && sourceRepo !== filterRepo) continue;

    let changedCount = 0;
    let untrackedCount = 0;
    try {
      const st = runGit(wtPath, ['status', '--porcelain', '--untracked-files=all']);
      if (st.status === 0) {
        for (const line of st.stdout.split(/\r?\n/).filter(Boolean)) {
          if (line.startsWith('??')) untrackedCount++;
          else changedCount++;
        }
      }
    } catch { /* ignore */ }

    const stat = statSync(wtPath, { throwIfNoEntry: false });
    const run = runByWorktree.get(wtPath) || null;
    worktrees.push({
      id: entry.name,
      path: wtPath,
      source_repo: sourceRepo,
      run_id: run?.run_id || null,
      session_id: run?.session_id || entry.name,
      state: run?.state || null,
      active: activePaths.has(wtPath),
      dirty: changedCount > 0 || untrackedCount > 0,
      changed_count: changedCount,
      untracked_count: untrackedCount,
      broken: !lstatSync(join(wtPath, '.git'), { throwIfNoEntry: false }),
      mtime_ms: stat?.mtimeMs || null,
    });
  }
  worktrees.sort((a, b) => (Number(b.active) - Number(a.active)) || ((b.mtime_ms || 0) - (a.mtime_ms || 0)));
  return { root, filter_repo: filterRepo, worktrees };
}

function discardWorktree(worktreePath, sourceCwd, { force = false, sessionsDir } = {}) {
  const resolvedWt = assertShareWorktree(sourceCwd, worktreePath);
  const busy = listActiveRoster({ limit: Infinity, sessionsDir, includeUnconfirmed: true })
    .some((r) => r.worktree_path && resolvePath(r.worktree_path) === resolvedWt);
  if (busy) throw new Error(`Cannot discard share worktree ${resolvedWt} while an active run is using it.`);

  const repoRoot = gitTopLevel(sourceCwd) || resolvePath(sourceCwd);
  if (removeShareWorktree(repoRoot, resolvedWt, process.env, { sessionsDir })) {
    return { ok: true, discarded: true, forced: false, worktree_path: resolvedWt, source_repo: repoRoot, synced_sessions: [] };
  }
  if (!force) {
    throw new Error(`Cannot discard dirty or unmerged share worktree: ${resolvedWt}`);
  }
  const removed = runGit(repoRoot, ['worktree', 'remove', '--force', resolvedWt]);
  if (removed.status !== 0) {
    throw new Error(`Failed to force-remove share worktree: ${(removed.stderr || removed.stdout).trim()}`);
  }
  const synced = syncPrunedWorktreeSessions(repoRoot, resolvedWt, sessionsDir);
  return { ok: true, discarded: true, forced: true, worktree_path: resolvedWt, source_repo: repoRoot, synced_sessions: synced };
}

function tryOpenBrowser(url) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { opened: false, reason: 'headless_ssh' };
  }
  const cmd = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { opened: true };
  } catch (error) {
    return { opened: false, reason: error.message };
  }
}

async function runLogsCommand(runId, { tail = 40, follow = false, json = false, color = supportsColor(), sessionsDir, configPath }) {
  const maxEvents = Math.min(200, Math.max(tail, 60));
  const fetchStream = () => runLiveOperation('stream', { run_id: runId, max_events: maxEvents }, { sessionsDir, configPath });
  const initial = await fetchStream();
  if (!follow) {
    if (json) printJson(initial);
    else console.log(formatRunLogs(initial, { color, tail }));
    return 0;
  }

  const st = createStyle(color);
  const seen = new Set();
  const rowKey = (row) => JSON.stringify([row.type, row.id ?? null, row.exit_code ?? null, row.status ?? null, row.text?.length ?? 0, row.output?.length ?? 0]);

  if (json) {
    console.log(JSON.stringify({ type: 'snapshot', run: initial.run, timeline: (initial.timeline || []).slice(-tail) }));
  } else {
    console.log(formatRunLogs(initial, { color, tail }));
  }
  for (const row of initial.timeline || []) seen.add(rowKey(row));
  let lastState = initial.run?.state;

  if (!ACTIVE_STATES.has(lastState)) return 0;

  let stop = false;
  const onStop = () => { stop = true; };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
  try {
    while (!stop && ACTIVE_STATES.has(lastState)) {
      await new Promise((r) => setTimeout(r, 500));
      if (stop) break;
      const next = await fetchStream();
      for (const row of next.timeline || []) {
        const key = rowKey(row);
        if (seen.has(key)) continue;
        seen.add(key);
        if (json) console.log(JSON.stringify({ type: 'event', event: row }));
        else for (const line of formatTimelineRow(row, st)) console.log(line);
      }
      if (next.run?.state !== lastState) {
        lastState = next.run?.state;
        if (json) console.log(JSON.stringify({ type: 'state', state: lastState, run_id: runId }));
        else console.log(`\n${st.bold('State changed:')} ${lastState}`);
      }
    }
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
  }
  return lastState === 'failed' || lastState === 'interrupted' ? 1 : 0;
}

async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (command === '--version' || command === '-v') command = 'version';
  if (command === 'wait') return runWait(args, { command: 'gempt wait' });
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command '${command}'.`);
  const { values, positionals, tokens } = parseArgs({ args, allowPositionals: true, tokens: command === 'board',
    options: { ...commands[command], config: string, json: flag, human: flag, help: { ...flag, short: 'h' } } });
  if (values.help) {
    console.log(usage(command, positionals[0]));
    return;
  }
  // parseArgs collects repeated --media flags. Also collect consecutive paths after each flag.
  if (command === 'board' && positionals[0] === 'ask' && values.media && positionals.length > 2) {
    values.media = [];
    positionals.length = 0;
    let readingMedia = false;
    for (const token of tokens) {
      if (token.kind === 'positional') {
        if (readingMedia && positionals.length >= 2) values.media.push(token.value);
        else positionals.push(token.value);
      } else {
        readingMedia = token.name === 'media';
        if (readingMedia) values.media.push(token.value);
      }
    }
  }
  const sizes = {
    tier: [0, 1], sandbox: [0, 1], effort: [0, 1], steer: [2], interrupt: [1], status: [0, 1],
    'reply-tool': [1, 2, 3], 'prune-worktrees': [0, 1], worktree: [1, 2],
    board: [1, 2], swarm: [1, 2], workflow: [1, 2], logs: [1], rescue: [0, 1],
  };
  if (!(sizes[command] || [0]).includes(positionals.length)) throw new Error(`Unexpected arguments for gempt ${command}.`);
  if (command === 'version') {
    console.log(GEMPT_VERSION);
    return;
  }
  const configPath = resolveConfigPath(values.config);
  const config = readJsonSafe(configPath);
  const sessionsDir = resolveSessionsDir(process.env.GEMPT_SESSIONS_DIR || config?.sessions_dir);
  const [value, second, third] = positionals;
  const target = agyInstallPaths(values.target).target;
  const mode = resolveOutputMode({ command, action: value, json: Boolean(values.json), human: Boolean(values.human) });
  const color = supportsColor();
  let result;
  switch (command) {
    case 'mcp':
      return serveStdio(process.stdin, process.stdout, { ...process.env, GEMPT_CONFIG: configPath });
    case 'doctor': {
      const report = await runDoctor({
        configPath,
        sessionsDir,
        cwd: process.cwd(),
        fix: Boolean(values.fix),
        compact: Boolean(values.compact),
        check: Boolean(values.check),
        resetCooldown: Boolean(values['reset-cooldown']),
      });
      if (mode === 'json') printJson(report);
      else console.log(formatDoctorReport(report, { color }));
      return report.ok ? 0 : 1;
    }
    case 'codex-health': {
      const report = await runCodexHealthCheck({
        configPath,
        accountFilter: values.account || '',
        force: Boolean(values.force),
        passive: Boolean(values.passive),
        allAccounts: Boolean(values['all-accounts']),
        proxyUrl: values.proxy || '',
        cooldownHours: values['cooldown-hours'] ? Number(values['cooldown-hours']) : undefined,
      });
      if (mode === 'json') printJson(report);
      else console.log(formatCodexHealthReport(report));
      return report.ok ? 0 : 1;
    }
    case 'ui': {
      const info = resolveLiveConsoleInfo({ configPath });
      const probe = await probeLiveConsole(info.url, 600);
      if (values.json) {
        printJson({ ok: true, url: info.url, port: info.port, running: probe.reachable, opened: false });
        return 0;
      }
      if (values.print) {
        console.log(info.url);
        return 0;
      }
      const st = createStyle(color);
      const opened = tryOpenBrowser(info.url);
      console.log(`${st.bold('GemPT Console:')} ${st.cyan(info.url)}  ${probe.reachable ? st.green('(listening)') : st.yellow('(not listening — start Magpie)')}`);
      if (opened.opened) {
        console.log(st.dim('Opened in default browser.'));
      } else if (opened.reason === 'headless_ssh') {
        console.log(st.dim(`Headless/SSH detected. Forward port via: ssh -L ${info.port}:127.0.0.1:${info.port} <host>`));
        console.log(st.dim('Or run `gempt watch` for a zero-dep live terminal dashboard.'));
      }
      return 0;
    }
    case 'logs': {
      const tail = values.tail !== undefined ? Number(values.tail) : 40;
      if (!Number.isSafeInteger(tail) || tail < 1 || tail > 200) throw new Error('Invalid --tail value (1..200).');
      return runLogsCommand(value, {
        tail,
        follow: Boolean(values.follow),
        json: mode === 'json',
        color,
        sessionsDir,
        configPath,
      });
    }
    case 'watch': {
      const intervalMs = values.interval !== undefined ? Number(values.interval) : 1500;
      if (!Number.isFinite(intervalMs) || intervalMs < 250) throw new Error('Invalid --interval value (ms >= 250).');
      return runWatch({
        intervalMs,
        once: Boolean(values.once),
        activeOnly: Boolean(values.active),
        json: Boolean(values.json),
        configPath,
        sessionsDir,
      });
    }
    case 'run': {
      const access = choose(values.access, ['change', 'inspect'], '--access') ?? 'change';
      const workspace = choose(values.workspace, ['inherit', 'share'], '--workspace') ?? 'inherit';
      const cliChoice = choose(values.cli, CLI_CHOICES, '--cli');
      const timeoutSec = parseTimeout(values.timeout);
      const args = await goalArgs(values, TIER_ORDER);
      const syncBudget = Number(process.env.GEMPT_GPT_RUN_SYNC_SEC);
      const waitSec = Number.isFinite(syncBudget) && syncBudget > 0 ? Math.min(syncBudget, 10) : 0;
      const runPayload = { ...args, access, workspace, title: values.title, timeout_sec: timeoutSec,
        ...(cliChoice ? { cli: cliChoice } : {}),
        ...(values.cua ? { cua: true } : {}),
        background: waitSec === 0, sandbox: access === 'inspect' ? 'read-only' : undefined, mcp: true,
        expected_report: 'Report concisely: changed files, verification commands/results, and any remaining blockers. Omit verbose raw logs.',
      };
      const runOpts = { configPath, waitSec };
      const run = (await tryDelegateDispatch(runPayload, runOpts)) ?? (await dispatchRun(runPayload, runOpts));
      const { run_id, session_id, state, worktree_path = null, cwd, tier = null, execution_timeout_sec, deadline } = run;
      const receipt = { run_id, session_id, state, work_split: run.work_split, access: run.access, worktree_path, cwd, tier, execution_timeout_sec, deadline };
      if (ACTIVE_STATES.has(state)) {
        const wait_command = buildWaitCommand(run_id);
        const pending = pendingToolCalls(run)[0];
        const payload = { ...receipt, wait_command, ...(run.pending_approval && { pending_approval: run.pending_approval }), ...(pending && {
          pending_tool_call: pending, reply_command: buildReplyCommand(run_id, pending.call_id),
        }) };
        if (mode === 'json') printJson(payload);
        else console.log(formatRunReceipt(payload, { color }));
        return 0;
      }
      const { model, reasoning_effort, verification, verify_status, verify_attempts, error, error_reason, usage: runUsage, text } = run;
      const payload = {
        ...receipt, model, reasoning_effort, verification,
        ...(verify_status ? { verify_status } : {}),
        ...(Number.isInteger(verify_attempts) && verify_attempts > 0 ? { verify_attempts } : {}),
        ...(error ? { error } : {}),
        ...(error_reason ? { error_reason } : {}),
        usage: runUsage, text,
      };
      if (mode === 'json') printJson(payload);
      else console.log(formatRunReceipt(payload, { color }));
      return Number(state !== 'finished' || verify_status === 'failed' || ['failed', 'unverified'].includes(verification?.status));
    }
    case 'rescue': {
      const cliChoice = choose(values.cli, CLI_CHOICES, '--cli');
      const tierChoice = choose(values.tier, TIER_ORDER, '--tier');
      const familyChoice = choose(values.family, ['hydrogen', 'neon', 'carbon'], '--family');
      const workspaceChoice = choose(values.workspace, ['inherit', 'share'], '--workspace');
      const timeoutSec = parseTimeout(values.timeout);
      const dryRun = Boolean(values['dry-run']);
      const plan = buildRescuePlan({
        runId: value || '',
        sessionsDir,
        cwd: values.cwd ? resolvePath(values.cwd) : process.cwd(),
        extraGoal: values.goal || '',
        cli: cliChoice,
        model: values.model || undefined,
        tier: tierChoice,
        workspace: workspaceChoice,
        timeoutSec,
        hostConversationId: values.host || undefined,
        geminiFamily: familyChoice,
        dryRun,
      });
      if (dryRun) {
        if (mode === 'json') printJson(plan);
        else console.log(formatRescuePlan(plan, { color }));
        return 0;
      }
      const runOpts = { configPath, waitSec: 0 };
      const dispatched = (await tryDelegateDispatch(plan.dispatch_payload, runOpts))
        ?? (await dispatchRun(plan.dispatch_payload, runOpts));
      const rescueRun = {
        run_id: dispatched.run_id,
        session_id: dispatched.session_id,
        state: dispatched.state,
        cwd: dispatched.cwd,
        worktree_path: dispatched.worktree_path ?? null,
        ...(ACTIVE_STATES.has(dispatched.state) ? { wait_command: buildWaitCommand(dispatched.run_id) } : {}),
      };
      const out = { ...plan, rescue_run: rescueRun };
      if (values.wait && dispatched.run_id && ACTIVE_STATES.has(dispatched.state)) {
        return runWait([dispatched.run_id, ...(mode === 'json' ? ['--json'] : [])], { command: 'gempt wait', sessionsDir });
      }
      if (mode === 'json') printJson(out);
      else console.log(formatRescuePlan(out, { color }));
      return ACTIVE_STATES.has(dispatched.state) || dispatched.state === 'finished' ? 0 : 1;
    }
    case 'ask': {
      const args = await goalArgs(values, ['chore', ...TIER_ORDER]);
      const response = await handleTool('gpt_ask', { ...args, file_paths: values.file,
        ...(values.mode ? { mode: values.mode } : {}),
        ...(values.model?.length ? { models: values.model } : {}),
        ...(values['blind-review'] ? { blind_review: true } : {}),
        max_output_tokens: values['max-output-tokens'] === undefined ? undefined : Number(values['max-output-tokens']) }, process.env, { configPath });
      console.log(response.content[0].text);
      if (response.isError) console.error(usage(command));
      return Number(Boolean(response.isError));
    }
    case 'install-agy':
      result = await installAgy({ target, source: values.source, force: values.force });
      break;
    case 'print-mcp':
      result = values.installed ? JSON.parse(readFileSync(join(target, 'mcp_config.json'), 'utf8'))
        : buildMcpSnippet({ antigravityPluginDir: target, preferInstalled: false }).config;
      break;
    case 'status': {
      if (value !== undefined && (values['run-id'] !== undefined || values['run-ids'] !== undefined)) {
        throw new Error('Use a positional RUN_ID or a run ID option.');
      }
      if (value !== undefined) values['run-id'] = value;
      if (Object.keys(values).some((key) => !['config', 'json', 'human'].includes(key))) {
        return runWait(['status', ...Object.entries(values).filter(([key]) => !['config', 'json', 'human'].includes(key))
          .flatMap(([key, entry]) => entry === true ? [`--${key}`] : [`--${key}`, entry])], {
          readOnly: true, configPath, sessionsDir: resolveSessionsDir(process.env.GEMPT_SESSIONS_DIR),
        });
      }
      result = await readState({ configPath });
      break;
    }
    case 'economics': {
      const range = choose(values.range, ECONOMICS_RANGES, '--range') ?? '7d';
      const limit = values.limit !== undefined ? Number(values.limit) : 25;
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 200) throw new Error('Invalid --limit value.');
      result = queryEconomistAnalytics(sessionsDir, {
        range,
        hostConversationId: values.host?.trim() || null,
        limit,
      });
      if (mode !== 'json') {
        console.log(formatEconomicsSummary(result));
        return;
      }
      break;
    }
    case 'compact-db': {
      const compactDir = resolveSessionsDir(values['sessions-dir'] || process.env.GEMPT_SESSIONS_DIR || config?.sessions_dir);
      result = compactRunsDatabase(compactDir, {
        dryRun: values['dry-run'] === true,
        archiveCommands: values['no-archive'] !== true,
        pruneRunLogs: values['prune-logs'] === true,
      });
      if (mode !== 'json') {
        console.log(formatCompactionStats(result));
        return;
      }
      break;
    }
    case 'restart-server': {
      const { controlResident } = await import('../magpie_plugin/lib/app-server-control.mjs');
      result = await controlResident('restart_server', { force: values.force === true }, configPath);
      if (mode === 'json') printJson(result);
      else console.log(formatGenericResult(command, result, { color }));
      return result.ok ? 0 : 1;
    }
    case 'discover': {
      const [state, codex] = await Promise.all([readState({ configPath }), findCodexCli(getExecutionConfig(config).cli_paths.codex)]);
      const magpieCli = findMagpieCli(config?.magpie?.cli_path);
      result = { ...state, config: { path: configPath, exists: !!config },
        magpie: { ...state.magpie, cli_path: magpieCli }, codex: { found: Boolean(codex), path: codex || '' } };
      break;
    }
    case 'init':
      result = await initSubscriptionConfig({ configPath,
        failover: choose(values.failover, VALID_FAILOVER_MODES, 'failover'),
        sandbox: choose(values.sandbox, VALID_SANDBOXES, 'sandbox'),
        utilityModel: values['utility-model'],
        dryRun: values['dry-run'], chooseSettings: process.stdin.isTTY && !values['non-interactive'] ? settings : undefined });
      break;
    case 'tier':
    case 'sandbox':
    case 'effort': {
      if (!config) throw new Error(`GemPT config not found: ${configPath}`);
      const defaultTier = normalizeDefaultTier(config.routing_policy?.default_tier) || 'sonnet';
      if (command === 'tier') {
        const tier = choose(value, TIER_ORDER, 'tier') || defaultTier;
        if (value) result = setDefaultTier(tier, { configPath });
        else {
          const entry = { ...DEFAULT_TIERS[tier], ...config.tiers?.[tier] };
          result = { default_tier: tier, config_path: configPath,
            resolved: { model: entry.consult_model, reasoning_effort: entry.reasoning_effort } };
        }
      } else if (command === 'sandbox') {
        result = value ? setDefaultSandbox(choose(value, VALID_SANDBOXES, 'sandbox'), { configPath })
          : { default_sandbox: config.codex?.default_sandbox || 'workspace-write', config_path: configPath };
      } else {
        const tier = choose(values.tier, TIER_ORDER, 'tier') || defaultTier;
        choose(value, ['low', 'medium', 'high', 'xhigh', 'auto'], 'effort');
        result = value ? setEffortSettings({ tier, tierEffort: value === 'auto' ? undefined : value,
          autoEffort: value === 'auto' }, { configPath })
          : { tier, default_tier: defaultTier, auto_effort: Boolean(config.routing_policy?.auto_effort),
            reasoning_effort: config.tiers?.[tier]?.reasoning_effort || DEFAULT_TIERS[tier].reasoning_effort, config_path: configPath };
      }
      break;
    }
    case 'steer':
      result = await steerRun(value, second, { configPath });
      break;
    case 'interrupt':
      result = await interruptRun(value, { configPath });
      break;
    case 'reply-tool': {
      if (values.text !== undefined && values.message !== undefined) throw new Error('Choose --text or --message.');
      const optionText = values.text ?? values.message;
      if ((optionText === undefined && third === undefined) || (optionText !== undefined && third !== undefined)) {
        throw new Error('Expected a reply body once. Use CALL_ID TEXT or [CALL_ID] --text TEXT.');
      }
      let callId = second;
      if (callId === undefined) {
        const pending = pendingToolCalls(readRun(value));
        if (pending.length !== 1) throw new Error(pending.length
          ? `Run ${value} has multiple pending tool calls (${pending.map((call) => call.call_id).join(', ')}). Specify CALL_ID.`
          : `Run ${value} has no pending waiting_gemini tool call.`);
        callId = pending[0].call_id;
      }
      const body = optionText ?? third;
      result = replyToolCall(value, callId, body === '-' ? await readStdin() : body, { success: !values.failure });
      break;
    }
    case 'worktree': {
      const action = choose(value, ['list', 'diff', 'apply', 'discard', 'prune'], 'worktree action');
      if (action === 'list') {
        result = listManagedWorktrees({ repoPath: second, all: Boolean(values.all), sessionsDir });
        if (mode !== 'json') {
          console.log(formatWorktreeList(result, { color }));
          return;
        }
        break;
      }
      if (action === 'prune') {
        if (values.all && second) throw new Error('Cannot combine --all with an explicit REPO_PATH in `gempt worktree prune`.');
        const hours = values['max-age-hours'] !== undefined ? Number(values['max-age-hours']) : 168;
        if (!Number.isFinite(hours) || hours < 0) throw new Error('Invalid --max-age-hours value.');
        result = values.all
          ? pruneAllShareWorktrees({ maxAgeMs: hours * 3600 * 1000, sessionsDir })
          : pruneShareWorktrees(resolvePath(second || process.cwd()), { maxAgeMs: hours * 3600 * 1000, sessionsDir });
        if (mode !== 'json') {
          console.log(formatWorktreePrune(result, { color }));
          return;
        }
        break;
      }
      if (!second) throw new Error(`gempt worktree ${action} requires a run ID or worktree path.`);
      if (action !== 'apply' && values.check) throw new Error('--check is only valid for gempt worktree apply.');
      if (action !== 'apply' && values['3way']) throw new Error('--3way is only valid for gempt worktree apply.');
      if (action !== 'discard' && values.force) throw new Error('--force is only valid for gempt worktree discard.');
      const { worktreePath, sourceCwd, runId, ownedPaths, hostConversationId } = resolveWorktreeTarget(second, sessionsDir);
      if (action === 'diff') {
        result = diffShareWorktree(worktreePath, sourceCwd);
        if (mode !== 'json') {
          console.log(formatUnifiedDiff(result, { color, label: `Worktree diff (${runId || worktreePath})` }));
          return;
        }
      } else if (action === 'apply') {
        result = await applyShareWorktree(worktreePath, sourceCwd, {
          source_kind: 'cli_apply', run_id: runId, sessionsDir, configPath, owned_paths: ownedPaths,
          host_conversation_id: hostConversationId, checkOnly: Boolean(values.check), threeWay: Boolean(values['3way']),
          approval_policy: values['approval-policy'], require_approval: values['require-approval'],
        });
        if (values['3way']) result.three_way ??= !result.changed;
        if (mode !== 'json') {
          console.log(formatWorktreeApply(result, { color }));
          return;
        }
      } else if (action === 'discard') {
        result = discardWorktree(worktreePath, sourceCwd, { force: Boolean(values.force), sessionsDir });
        if (mode !== 'json') {
          console.log(formatWorktreeDiscard(result, { color }));
          return;
        }
      }
      break;
    }
    case 'prune-worktrees': {
      if (values.all && value) throw new Error('Cannot combine --all with an explicit REPO_PATH in `gempt prune-worktrees`.');
      const hours = values['max-age-hours'] !== undefined ? Number(values['max-age-hours']) : 168;
      if (!Number.isFinite(hours) || hours < 0) throw new Error('Invalid --max-age-hours value.');
      result = values.all
        ? pruneAllShareWorktrees({ maxAgeMs: hours * 3600 * 1000, sessionsDir })
        : pruneShareWorktrees(resolvePath(value || process.cwd()), { maxAgeMs: hours * 3600 * 1000, sessionsDir });
      break;
    }
    case 'board':
      result = await runBoard(value, second, values, configPath);
      break;
    case 'swarm': {
      if (process.env.GEMPT_RUN_ID && process.env.GEMPT_SWARM_ID) {
        throw new Error('Worker Swarm commands use gempt board swarm with the current worker context.');
      }
      const sub = choose(value, ['title', 'plan', 'add', 'status', 'kill', 'model', 'tasks', 'merge-queue'], 'swarm action');
      const requiresName = ['add', 'kill', 'model'].includes(sub);
      const allowsPositionalSwarm = ['tasks', 'merge-queue'].includes(sub);
      if ((requiresName && !second)
        || (!requiresName && !allowsPositionalSwarm && second !== undefined && (sub !== 'title' || values.title !== undefined))
        || (allowsPositionalSwarm && second !== undefined && values.swarm !== undefined)) {
        throw new Error(`Unexpected arguments for gempt swarm ${sub}.`);
      }
      const swarmId = (allowsPositionalSwarm ? (second || values.swarm) : values.swarm) || process.env.GEMPT_SWARM_ID;
      const cwd = values.cwd ? resolvePath(values.cwd) : process.cwd();
      if (sub === 'tasks') {
        const hostConversationId = values.host || (!swarmId ? readHostContext(configPath, cwd).conversation_id : undefined);
        const resolvedSwarmId = await resolveSwarmId({ swarmId, hostConversationId, cwd, sessionsDir });
        const dbPath = resolveSwarmDbPath(sessionsDir);
        const splitCsv = (raw) => typeof raw === 'string' && raw.trim()
          ? raw.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        if (values.create !== undefined) {
          const rawCreate = values.create === '-' ? (await readStdin()).trim() : String(values.create).trim();
          let items;
          if (rawCreate.startsWith('[') || rawCreate.startsWith('{')) {
            const parsed = JSON.parse(rawCreate);
            items = Array.isArray(parsed) ? parsed : [parsed];
          } else {
            items = [{
              id: values.id,
              title: rawCreate,
              description: values.description,
              status: values.status,
              owner: values.owner,
              owned_paths: splitCsv(values['owned-paths']),
              depends_on: splitCsv(values['depends-on']),
              worktree_run_id: values['worktree-run-id'],
              worktree_path: values['worktree-path'],
              verify_cmd: values.verify,
              notes: values.notes,
            }];
          }
          result = createSwarmTasks(dbPath, resolvedSwarmId, items, { cwd });
        } else if (values.claim !== undefined) {
          if (!values.owner?.trim()) throw new Error('gempt swarm tasks --claim requires --owner NAME.');
          result = claimSwarmTask(dbPath, resolvedSwarmId, values.claim, values.owner, {
            strictPaths: Boolean(values['strict-paths']),
          });
        } else if (values.complete !== undefined) {
          result = completeSwarmTask(dbPath, resolvedSwarmId, values.complete, {
            owner: values.owner,
            status: values.status || 'review',
            worktree_run_id: values['worktree-run-id'],
            worktree_path: values['worktree-path'],
            notes: values.notes,
          });
        } else if (values.update !== undefined) {
          const patch = {};
          if (values.title !== undefined) patch.title = values.title;
          if (values.description !== undefined) patch.description = values.description;
          if (values.status !== undefined) patch.status = values.status;
          if (values.owner !== undefined) patch.owner = values.owner;
          if (values['owned-paths'] !== undefined) patch.owned_paths = splitCsv(values['owned-paths']) || [];
          if (values['depends-on'] !== undefined) patch.depends_on = splitCsv(values['depends-on']) || [];
          if (values['worktree-run-id'] !== undefined) patch.worktree_run_id = values['worktree-run-id'];
          if (values['worktree-path'] !== undefined) patch.worktree_path = values['worktree-path'];
          if (values.verify !== undefined) patch.verify_cmd = values.verify;
          if (values.notes !== undefined) patch.notes = values.notes;
          result = updateSwarmTask(dbPath, resolvedSwarmId, values.update, patch);
        } else {
          result = listSwarmTasks(dbPath, resolvedSwarmId, {
            status: values.status,
            owner: values.owner,
            claimableOnly: Boolean(values.claimable),
          });
        }
        if (mode === 'json') printJson(result);
        else console.log(formatSwarmTasks(result, { color }));
        return 0;
      } else if (sub === 'merge-queue') {
        const hostConversationId = values.host || (!swarmId ? readHostContext(configPath, cwd).conversation_id : undefined);
        const resolvedSwarmId = await resolveSwarmId({ swarmId, hostConversationId, cwd, sessionsDir });
        const dbPath = resolveSwarmDbPath(sessionsDir);
        result = await runSwarmMergeQueue({
          dbPath,
          sessionsDir,
          swarmId: resolvedSwarmId,
          cwd: values.cwd ? resolvePath(values.cwd) : undefined,
          fallbackCwd: process.cwd(),
          dryRun: Boolean(values['dry-run']),
          configPath, approval_policy: values['approval-policy'], require_approval: values['require-approval'],
          threeWay: !values['no-3way'],
          verifyCmd: values.verify || null,
          postToBoard: !values['no-board'],
        });
        if (mode === 'json') printJson(result);
        else console.log(formatMergeQueueResult(result, { color }));
        return result.ok ? 0 : 1;
      } else if (sub === 'title') {
        result = await handleSwarmAction({ action: 'title', swarm_id: swarmId, cwd, host_conversation_id: values.host,
          title: values.title ?? second }, { configPath });
      } else if (sub === 'plan') {
        const plan = values['plan-json'] ? JSON.parse(values['plan-json']) : {};
        if (values['goal-title'] || values['goal-line']) {
          plan.goal = { ...(plan.goal || {}), ...(values['goal-title'] ? { title: values['goal-title'] } : {}),
            ...(values['goal-line'] ? { line: values['goal-line'] } : {}) };
        }
        result = await handleSwarmAction({ action: 'plan', swarm_id: swarmId, cwd, host_conversation_id: values.host,
          ...plan }, { configPath });
      } else if (sub === 'add') {
        let brief = values.brief;
        if (values['brief-file']) brief = readFileSync(resolvePath(values['brief-file']), 'utf8');
        else if (brief === '-' || (brief === undefined && !process.stdin.isTTY)) {
          brief = await readStdin();
        }
        result = await handleSwarmAction({
          action: 'add',
          swarm_id: swarmId,
          cwd,
          host_conversation_id: values.host,
          gemini_family: values.family,
          name: second,
          brief,
          access: choose(values.access, ['change', 'inspect'], '--access'),
          workspace: choose(values.workspace, ['inherit', 'share'], '--workspace'),
          cli: values.cli,
          model: values.model,
          tier: values.tier,
          n: values.n !== undefined ? Number(values.n) : undefined,
          tasks: values.task?.length ? values.task : undefined,
          timeout_sec: parseTimeout(values.timeout),
        }, { configPath });
      } else if (sub === 'status') {
        result = await handleSwarmAction({ action: 'status', swarm_id: swarmId, cwd, host_conversation_id: values.host }, { configPath });
      } else if (sub === 'kill') {
        result = await handleSwarmAction({ action: 'kill', swarm_id: swarmId, name: second }, { configPath });
      } else if (sub === 'model') {
        result = await handleSwarmAction({
          action: 'model', swarm_id: swarmId, cwd, name: second,
          model: values.model, tier: values.tier, cli: values.cli, reason: values.reason,
        }, { configPath });
      }
      break;
    }
    case 'workflow': {
      const sub = value;
      if (sub === 'list') {
        if (second) throw new Error('Unexpected argument for gempt workflow list.');
        const listCwd = resolvePath(values.cwd || process.cwd());
        const flows = listAvailableFlows({ cwd: listCwd, configPath });
        result = { ok: true, cwd: listCwd, count: flows.length, flows };
        break;
      }
      if (sub === 'trace') {
        if (!second) throw new Error('gempt workflow trace requires a RUN_ID.');
        const run = readRun(second, sessionsDir, { readonly: true });
        const trace = run.result?.trace || run.trace || buildWorkflowTrace({
          workflowId: run.run_id,
          description: run.title || run.result?.description || 'workflow',
          startedAtMs: Date.parse(run.started_at || run.created_at || '') || Date.now(),
          finishedAtMs: Date.parse(run.finished_at || run.updated_at || '') || Date.now(),
          phases: run.result?.phases || run.progress?.phases || [],
          runs: run.result?.runs || run.progress?.runs || [],
          asks: run.result?.asks || run.progress?.asks || [],
          merges: run.result?.merges || run.progress?.merges || [],
          budgetSummary: run.budget_summary || run.result?.budget_summary || run.progress?.budget_summary || null,
        });
        if (values.markdown) {
          console.log(renderTraceMarkdown(trace));
          return 0;
        }
        result = trace;
        break;
      }
      if (sub !== 'run') throw new Error(`Unknown workflow subcommand '${sub}'. Expected 'run', 'list', or 'trace'.`);
      let inlineScript = values.script;
      if (inlineScript === '-' || (!inlineScript && !second && !process.stdin.isTTY)) {
        inlineScript = await readStdin();
      }
      let parsedArgs = {};
      if (values['args-json']) {
        parsedArgs = JSON.parse(values['args-json']);
        if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
          throw new Error('--args-json must be a JSON object.');
        }
      }
      if (values.prompt !== undefined) parsedArgs.prompt = values.prompt;
      const waitSec = values['wait-sec'] !== undefined ? Number(values['wait-sec']) : (values.wait ? 10 : 0);
      const budgetUsd = values['budget-usd'] !== undefined ? Number(values['budget-usd']) : undefined;
      const budgetTokens = values['budget-tokens'] !== undefined ? Number(values['budget-tokens']) : undefined;
      const softThresholdRatio = values['soft-threshold-ratio'] !== undefined ? Number(values['soft-threshold-ratio']) : undefined;
      result = await dispatchWorkflow({
        script: inlineScript || undefined,
        script_path: second || undefined,
        cwd: values.cwd || process.cwd(),
        description: values.description,
        args: parsedArgs,
        wait_sec: Number.isFinite(waitSec) ? waitSec : 0,
        host_conversation_id: values.host,
        ...(budgetUsd !== undefined ? { budget_usd: budgetUsd } : {}),
        ...(budgetTokens !== undefined ? { budget_tokens: budgetTokens } : {}),
        ...(softThresholdRatio !== undefined ? { soft_threshold_ratio: softThresholdRatio } : {}),
      }, { configPath, sessionsDir });
      if (values.wait && result.run_id && ACTIVE_STATES.has(result.state)) {
        return runWait([result.run_id], { command: 'gempt wait', sessionsDir });
      }
      break;
    }
  }
  if (result?.ok === false) {
    const err = new Error(result.error || `${command} failed.`);
    if (result.budget_summary) err.budget_summary = result.budget_summary;
    if (result.handoff_packet) err.handoff_packet = result.handoff_packet;
    if (result.handoff_packet_path) err.handoff_packet_path = result.handoff_packet_path;
    if (result.error_code) err.code = result.error_code;
    throw err;
  }
  if (mode === 'json') printJson(result);
  else console.log(formatGenericResult(command, result, { color }));
}

try {
  process.exitCode = (await main(process.argv.slice(2))) || 0;
} catch (error) {
  const [, , command, firstArgument] = process.argv;
  if (process.argv.includes('--json') && (error.receipt_id || error.budget_summary || error.handoff_packet)) {
    printJson({
      ok: false,
      error: error.message,
      ...(error.code ? { error_code: error.code } : {}),
      ...(error.receipt_id ? { receipt_id: error.receipt_id, publish_receipt: error.publish_receipt } : {}),
      ...(error.budget_summary ? { budget_summary: error.budget_summary } : {}),
      ...(error.handoff_packet ? { handoff_packet: error.handoff_packet, handoff_packet_path: error.handoff_packet_path ?? null } : {}),
    });
  }
  console.error(formatCliError(error, {
    command,
    firstArgument,
    configPath: resolveConfigPath(),
    usageFn: usage,
  }));
  process.exitCode = 1;
}
