const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function supportsColor(stream = process.stdout, env = process.env) {
  if (!env) env = {};
  if (Object.hasOwn(env, 'NO_COLOR') && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR === '0') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  if (env.TERM === 'dumb') return false;
  return Boolean(stream?.isTTY);
}

export function createStyle(enabled = supportsColor()) {
  const wrap = (open, close = '\x1b[0m') => (value) => {
    const text = String(value ?? '');
    return enabled ? `${open}${text}${close}` : text;
  };
  return {
    colorEnabled: Boolean(enabled),
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    red: wrap('\x1b[31m'),
    green: wrap('\x1b[32m'),
    yellow: wrap('\x1b[33m'),
    blue: wrap('\x1b[34m'),
    magenta: wrap('\x1b[35m'),
    cyan: wrap('\x1b[36m'),
    gray: wrap('\x1b[90m'),
    inverse: wrap('\x1b[7m'),
  };
}

export function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_RE, '');
}

export function truncateText(value, maxLen = 72) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (maxLen <= 1 || clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function padCell(value, width, align = 'left') {
  const raw = String(value ?? '');
  const visible = stripAnsi(raw).length;
  if (visible >= width) return raw;
  const pad = ' '.repeat(width - visible);
  return align === 'right' ? pad + raw : raw + pad;
}

export function formatTable(headers, rows, { style = createStyle(false), indent = '', alignments = [] } = {}) {
  const widths = headers.map((header, idx) => {
    let max = stripAnsi(header).length;
    for (const row of rows) {
      const len = stripAnsi(row[idx] ?? '').length;
      if (len > max) max = len;
    }
    return max;
  });
  const lines = [];
  if (headers.length) {
    lines.push(indent + headers.map((h, i) => style.bold(padCell(h, widths[i], alignments[i]))).join('  '));
    lines.push(indent + style.dim(widths.map((w) => '─'.repeat(w)).join('  ')));
  }
  for (const row of rows) {
    lines.push(indent + widths.map((w, i) => padCell(row[i] ?? '', w, alignments[i])).join('  '));
  }
  return lines.join('\n');
}

export function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) return `${Math.round(num)} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num < 0) return '—';
  if (num < 1) return `${Math.round(num * 1000)}ms`;
  if (num < 60) return `${num < 10 ? num.toFixed(1) : Math.round(num)}s`;
  const mins = Math.floor(num / 60);
  const secs = Math.round(num % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatRelativeTime(value, nowMs = Date.now()) {
  if (value == null) return '—';
  const ms = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(String(value));
  if (!Number.isFinite(ms)) return '—';
  const deltaSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (deltaSec < 5) return 'just now';
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function stateBadge(state, style = createStyle(false)) {
  const s = String(state || 'unknown').toLowerCase();
  if (['finished', 'ready', 'pass', 'ok', 'online', 'completed', 'merged', 'dry_run_ok'].includes(s)) return style.green(s);
  if (['running', 'working', 'queued', 'active', 'in_progress', 'claimed', 'open'].includes(s)) return style.cyan(s);
  if (['waiting_gemini', 'waiting_approval', 'waiting', 'warn', 'unauthenticated', 'degraded', 'paused', 'review', 'skipped'].includes(s)) return style.yellow(s);
  if (['failed', 'fail', 'error', 'interrupted', 'killed', 'unsupported', 'offline', 'blocked', 'conflict'].includes(s)) return style.red(s);
  return style.dim(s);
}

export function resolveOutputMode({
  command,
  action = '',
  json = false,
  human = false,
  isTTY = Boolean(process.stdout.isTTY),
} = {}) {
  if (json) return 'json';
  if (human) return 'human';
  if (command === 'print-mcp') return 'json';
  const humanFirst = command === 'doctor'
    || command === 'logs'
    || command === 'ui'
    || command === 'economics'
    || command === 'compact-db'
    || command === 'watch'
    || (command === 'worktree' && ['list', 'discard', 'prune'].includes(action));
  if (humanFirst) return 'human';
  return isTTY ? 'human' : 'json';
}

export function formatRootHelp({ version = '', color = supportsColor() } = {}) {
  const st = createStyle(color);
  const title = version ? `GemPT CLI v${version}` : 'GemPT CLI';
  const sec = (name) => `\n${st.bold(name)}`;
  const row = (cmd, desc) => `  ${st.cyan(padCell(cmd, 38))} ${desc}`;
  return [
    `Usage: gempt <doctor|run|ask|status|logs|watch|worktree|swarm|board|...> [options]`,
    `       gempt <command> --help`,
    '',
    `${st.bold(title)} — Pair Gemini with Magpie models & multi-CLI agent swarms`,
    sec('Setup & Diagnostics'),
    row('doctor [--fix] [--compact]', 'Run full health check (Node, Magpie, 11 CLIs, plugin, storage)'),
    row('init [--non-interactive]', 'Initialize GemPT config from your local Magpie gateway'),
    row('discover', 'Inspect detected Magpie gateway, Codex CLI, and config state'),
    row('install-agy [--target PATH]', 'Install or sync the Antigravity GemPT plugin and PATH shims'),
    row('ui [--print]', 'Open (or print) the live GemPT web console URL'),
    row('print-mcp [--installed]', 'Print the MCP server config snippet'),
    row('version', 'Print GemPT version (--version, -v)'),
    sec('Run & Observe'),
    row('run --goal TEXT [options]', 'Dispatch an autonomous coding or inspection run'),
    row('rescue [RUN_ID] [--cli CLI]', 'Rescue a failed/interrupted run with a validated HandoffPacket'),
    row('ask --goal TEXT [options]', 'Ask a Magpie model a quick consultation question'),
    row('status [RUN_ID] [--wait]', 'Show workspace overview or inspect/wait on a run'),
    row('wait <RUN_ID> [options]', 'Block until a run or batch finishes (or needs reply)'),
    row('logs <RUN_ID> [--tail N] [-f]', 'Show a clean timeline of run commands, files, and messages'),
    row('watch [--interval 1500]', 'Live ANSI terminal dashboard for runs, swarms, and alerts'),
    row('steer <RUN_ID> <MESSAGE>', 'Send live steering feedback to an active run'),
    row('interrupt <RUN_ID>', 'Stop an active run cleanly'),
    row('reply-tool <RUN_ID> [CALL] TEXT', 'Reply to a pending ask_gemini tool call'),
    sec('Worktrees'),
    row('worktree list [REPO] [--all]', 'List isolated share worktrees and their git status'),
    row('worktree diff <RUN_ID|PATH>', 'Show colorized unified diff for a share worktree'),
    row('worktree apply <ID> [--check|--3way]', 'Dry-run or apply share worktree changes to source repo'),
    row('worktree discard <ID> [--force]', 'Remove a share worktree cleanly'),
    row('worktree prune [REPO] [--all]', 'Prune stale clean share worktrees and git metadata'),
    row('prune-worktrees [REPO]', 'Legacy alias for worktree prune'),
    sec('Swarm & Board'),
    row('swarm <add|status|kill|model|...>', 'Manage multi-agent swarms and worker models'),
    row('swarm tasks [SWARM_ID] [options]', 'List, create, claim, or complete Swarm ledger tasks'),
    row('swarm merge-queue [SWARM_ID]', 'Run serialized DAG Refinery merge queue for review tasks'),
    row('board <post|read|wait|ask|task|...>', 'Read/post messages and claim tasks on the swarm board'),
    sec('Settings & Maintenance'),
    row('tier [TIER]', 'View or set default routing tier'),
    row('sandbox [MODE]', 'View or set default Codex sandbox mode'),
    row('effort [LEVEL] [--tier TIER]', 'View or set reasoning effort level'),
    row('economics [--range 7d]', 'Show Economist cache-savings & routing analytics'),
    row('compact-db [--dry-run] [--prune-logs]', 'Compact runs.sqlite command logs and reclaim disk space'),
    row('restart-server [--force]', 'Restart the resident Codex app-server daemon'),
    row('mcp', 'Start the GemPT MCP stdio server'),
    sec('Global Options'),
    '  --config PATH     Use an explicit GemPT config.json path',
    '  --json            Force machine-readable JSON output',
    '  --human           Force human-readable formatted output (even when piped)',
    '  -h, --help        Show help for gempt or any subcommand',
    sec('Common Workflows'),
    `  ${st.dim('$')} gempt doctor --fix`,
    `  ${st.dim('$')} gempt run --goal "Fix auth timeout" --workspace share`,
    `  ${st.dim('$')} gempt logs <run_id> --follow`,
    `  ${st.dim('$')} gempt worktree diff <run_id> && gempt worktree apply <run_id> --3way`,
    `  ${st.dim('$')} gempt watch`,
  ].join('\n');
}

export function formatDoctorReport(report, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const icon = (status) => {
    if (status === 'pass' || status === 'ready') return st.green('✓');
    if (status === 'warn' || status === 'unauthenticated') return st.yellow('!');
    if (status === 'fail' || status === 'unsupported') return st.red('✗');
    return st.dim('–');
  };
  const lines = [
    `${st.bold(`GemPT Doctor`)} ${st.dim(`v${report.version}`)} ${st.dim(`(${report.platform}, ${report.elapsed_ms}ms)`)}`,
    '',
  ];
  for (const check of report.checks || []) {
    lines.push(`${icon(check.status)} ${st.bold(check.title)}  ${st.dim(check.summary || '')}`);
    for (const detail of check.details || []) {
      lines.push(`    ${st.dim('•')} ${detail}`);
    }
    if (Array.isArray(check.runners) && check.runners.length) {
      const rows = check.runners.map((r) => [
        `${icon(r.status)} ${r.id}`,
        stateBadge(r.status, st),
        r.version || st.dim('—'),
        r.auth_note || st.dim('—'),
        truncateText(r.path || r.install_hint || '', 48),
      ]);
      lines.push(formatTable(['CLI', 'Status', 'Version', 'Auth', 'Path / Install'], rows, { style: st, indent: '    ' }));
    }
    if (check.hint) {
      lines.push(`    ${st.yellow('→')} ${check.hint}`);
    }
  }
  if (report.fixes_applied?.length) {
    lines.push('', st.bold('Auto-Fixes Applied'));
    for (const fix of report.fixes_applied) {
      lines.push(`  ${st.green('✓')} ${fix}`);
    }
  }
  if (report.manual_remediations?.length) {
    lines.push('', st.bold('Recommended Next Steps'));
    for (const item of report.manual_remediations) {
      lines.push(`  ${st.yellow('→')} ${item.title}: ${st.cyan(item.command)}`);
    }
  }
  const s = report.summary || {};
  const badge = s.fail > 0
    ? st.red(`${s.fail} failed`)
    : s.warn > 0 ? st.yellow(`${s.warn} warning(s)`) : st.green('All checks passed');
  lines.push('', `${st.bold('Summary:')} ${badge}  ${st.dim(`(pass=${s.pass ?? 0}, warn=${s.warn ?? 0}, fail=${s.fail ?? 0}, skip=${s.skip ?? 0})`)}`);
  return lines.join('\n');
}

export function formatUnifiedDiff(diffResult, { color = supportsColor(), label = '' } = {}) {
  const st = createStyle(color);
  const lines = [];
  if (label) lines.push(st.bold(label));
  const statText = String(diffResult?.stat || '').trim();
  const diffText = String(diffResult?.diff || '');
  const untracked = Array.isArray(diffResult?.untracked_files) ? diffResult.untracked_files : [];

  if (!diffText.trim() && !untracked.length) {
    lines.push(st.dim('(no changes in share worktree)'));
    return lines.join('\n');
  }
  if (statText) {
    lines.push(st.dim('Diff stat:'));
    for (const line of statText.split(/\r?\n/)) {
      lines.push(`  ${line}`);
    }
    lines.push('');
  }
  if (diffText.trim()) {
    for (const rawLine of diffText.split(/\r?\n/)) {
      if (rawLine.startsWith('diff --git ')) lines.push(st.bold(st.blue(rawLine)));
      else if (rawLine.startsWith('+++ ') || rawLine.startsWith('--- ')) lines.push(st.bold(rawLine));
      else if (rawLine.startsWith('@@')) lines.push(st.cyan(rawLine));
      else if (rawLine.startsWith('+')) lines.push(st.green(rawLine));
      else if (rawLine.startsWith('-')) lines.push(st.red(rawLine));
      else if (rawLine.startsWith('index ') || rawLine.startsWith('new file mode') || rawLine.startsWith('deleted file mode')) lines.push(st.dim(rawLine));
      else lines.push(rawLine);
    }
  }
  if (untracked.length) {
    lines.push('', st.yellow(`Untracked files (${untracked.length}):`));
    for (const file of untracked) {
      lines.push(`  ${st.yellow('?')} ${file}`);
    }
    lines.push(st.dim('  Tip: git add inside the worktree before applying, or inspect files directly.'));
  }
  return lines.join('\n');
}

export function formatWorktreeList(payload, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const items = Array.isArray(payload?.worktrees) ? payload.worktrees : [];
  const header = `${st.bold('GemPT Share Worktrees')} ${st.dim(`(${items.length} found in ${payload?.root || ''})`)}`;
  if (!items.length) {
    return `${header}\n${st.dim('  No share worktrees found.')}`;
  }
  const rows = items.map((wt) => {
    const status = wt.active
      ? st.cyan('active')
      : wt.dirty
        ? st.yellow(`dirty (${wt.changed_count}M/${wt.untracked_count}?)`)
        : st.green('clean');
    return [
      wt.run_id ? wt.run_id.slice(0, 10) : st.dim(wt.id.slice(0, 14)),
      status,
      wt.state ? stateBadge(wt.state, st) : st.dim('—'),
      formatRelativeTime(wt.mtime_ms),
      truncateText(wt.source_repo || wt.path, 48),
    ];
  });
  return [
    header,
    '',
    formatTable(['Run / ID', 'Tree', 'State', 'Updated', 'Repo / Path'], rows, { style: st, indent: '  ' }),
    '',
    st.dim('  Commands: gempt worktree diff <id> | apply <id> [--check|--3way] | discard <id> | prune'),
  ].join('\n');
}

export function formatWorktreeApply(result, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  if (!result?.changed) return `${st.dim('–')} No changes to apply.`;
  if (result.applied) {
    return `${st.green('✓')} Applied worktree changes${result.three_way ? ' (3-way merge)' : ''} to source repository.`;
  }
  return `${st.green('✓')} Dry-run check passed${result.three_way ? ' (3-way)' : ''} — worktree applies cleanly.`;
}

export function formatWorktreeDiscard(result, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const lines = [`${st.green('✓')} Discarded share worktree: ${result.worktree_path}`];
  if (result.forced) lines.push(`  ${st.yellow('!')} Forced removal of uncommitted/unmerged changes.`);
  if (result.synced_sessions?.length) {
    lines.push(`  ${st.dim(`Synced ${result.synced_sessions.length} session record(s) back to source repo.`)}`);
  }
  return lines.join('\n');
}

export function formatWorktreePrune(result, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const removed = result?.removed || [];
  const kept = result?.kept || [];
  const broken = result?.broken || [];
  const lines = [
    `${st.bold('Worktree Prune')}: removed ${st.green(removed.length)}, kept ${st.dim(kept.length)}${broken.length ? `, broken ${st.yellow(broken.length)}` : ''}, metadata ${result?.metadata_pruned ? st.green('pruned') : st.dim('unchanged')}`,
  ];
  for (const p of removed) lines.push(`  ${st.green('-')} ${p}`);
  for (const p of broken) lines.push(`  ${st.yellow('!')} ${p} (orphaned/broken git metadata; inspect and remove manually)`);
  return lines.join('\n');
}

export function formatRunLogs(streamData, { color = supportsColor(), tail = 40 } = {}) {
  const st = createStyle(color);
  const run = streamData?.run || {};
  const lines = [
    `${st.bold('Run')} ${st.cyan(run.run_id || '—')}  ${stateBadge(run.state, st)}  ${st.dim([run.cli, run.model, run.tier].filter(Boolean).join(' · '))}`,
    `${st.dim('CWD:')} ${run.cwd || '—'}${run.worktree_path ? `  ${st.dim('Worktree:')} ${run.worktree_path}` : ''}`,
    `${st.dim('Elapsed:')} ${formatDuration(run.elapsed_sec)}${run.title ? `  ${st.dim('Title:')} ${run.title}` : ''}`,
  ];
  if (run.pending_tool_call) {
    const ptc = run.pending_tool_call;
    lines.push(
      '',
      `${st.yellow('! PENDING ask_gemini')} ${st.bold(ptc.call_id)} ${st.dim(ptc.arguments?.reason || '')}`,
      `  ${ptc.arguments?.question || '(no question text)'}`,
      `  ${st.dim('Reply:')} ${st.cyan(`gempt reply-tool ${run.run_id} ${ptc.call_id} "<answer>"`)}`,
    );
  }
  if (run.error) {
    lines.push(`${st.red('Error:')} ${run.error}`);
  }

  const timeline = Array.isArray(streamData?.timeline) ? streamData.timeline : [];
  const slice = tail > 0 ? timeline.slice(-tail) : timeline;
  if (slice.length) {
    lines.push('', st.bold(`Timeline (${slice.length}/${timeline.length} events)`));
    for (const row of slice) {
      lines.push(...formatTimelineRow(row, st));
    }
  } else if (Array.isArray(streamData?.commands) && streamData.commands.length) {
    const cmds = tail > 0 ? streamData.commands.slice(-tail) : streamData.commands;
    lines.push('', st.bold(`Commands (${cmds.length}/${streamData.commands.length})`));
    for (const cmd of cmds) {
      lines.push(...formatTimelineRow({ type: 'command', ...cmd }, st));
    }
  } else if (streamData?.full_text) {
    lines.push('', st.bold('Output'), streamData.full_text.trim());
  } else {
    lines.push('', st.dim('(no events recorded yet)'));
  }

  const usage = streamData?.usage || run.usage;
  if (usage && (usage.input_tokens || usage.output_tokens)) {
    const cachePct = streamData?.cache_hit_rate != null ? ` (${(streamData.cache_hit_rate * 100).toFixed(1)}% cached)` : '';
    lines.push('', st.dim(`Tokens: in=${usage.input_tokens ?? 0}${cachePct}, out=${usage.output_tokens ?? 0}`));
  }
  return lines.join('\n');
}

export function formatTimelineRow(row, st = createStyle(false)) {
  const out = [];
  if (!row || typeof row !== 'object') return out;
  if (row.type === 'command') {
    const exit = row.exit_code == null
      ? st.cyan('running')
      : row.exit_code === 0 ? st.green('exit 0') : st.red(`exit ${row.exit_code}`);
    out.push(`  ${st.blue('$')} ${truncateText(row.command || '(command)', 100)}  [${exit}]`);
    const snippet = String(row.output || '').trim();
    if (snippet) {
      const previewLines = snippet.split(/\r?\n/).slice(-3);
      for (const l of previewLines) out.push(`    ${st.dim(truncateText(l, 110))}`);
    }
  } else if (row.type === 'files') {
    const paths = Array.isArray(row.paths) ? row.paths.slice(0, 6).join(', ') : '';
    const extra = (row.count || 0) > 6 ? ` (+${row.count - 6} more)` : '';
    out.push(`  ${st.magenta('✎')} Files (${row.count ?? 0}): ${paths}${extra}`);
  } else if (row.type === 'ask_gemini') {
    const status = stateBadge(row.status || 'pending', st);
    out.push(`  ${st.yellow('?')} ask_gemini [${status}] ${row.call_id || ''}: ${truncateText(row.arguments?.question || '', 90)}`);
  } else if (row.type === 'reasoning') {
    out.push(`  ${st.dim('⋯')} ${st.dim(truncateText(row.text || '', 110))}`);
  } else if (row.type === 'agent_message') {
    out.push(`  ${st.green('▸')} ${truncateText(row.text || '', 160)}`);
  } else {
    out.push(`  ${st.dim('•')} ${row.type || 'event'}`);
  }
  return out;
}

export function formatStatusOverview(state, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const magpieState = state?.magpie?.reachable ? st.green('reachable') : st.red('offline');
  const modelsCount = state?.magpie?.models?.length ?? 0;
  const active = Array.isArray(state?.active_runs) ? state.active_runs : [];
  const recent = Array.isArray(state?.recent_runs) ? state.recent_runs : [];
  const availableRunners = Array.isArray(state?.available_runners) ? state.available_runners : [];
  const lines = [
    `${st.bold('GemPT Status')}  ${st.dim(state?.config_path || '')}`,
    `  ${st.dim('Magpie:')}   ${magpieState}  ${state?.magpie_base_url || ''} ${st.dim(`(${modelsCount} models)`)}`,
    `  ${st.dim('Defaults:')} tier=${st.cyan(state?.default_tier || '—')}  sandbox=${state?.default_sandbox || '—'}  work_split=${state?.work_split || '—'}`,
    `  ${st.dim('Runners:')}  ${availableRunners.length ? availableRunners.join(', ') : st.yellow('none detected')}`,
    `  ${st.dim('Plugin:')}   ${state?.clients?.antigravity_installed ? st.green(`installed v${state.clients.agy_install?.installed_version}`) : st.yellow('not installed')}`,
  ];
  if (state?.runtime_stale?.stale) {
    lines.push(`  ${st.yellow('!')} Runtime stale: ${(state.runtime_stale.reasons || []).join(', ')}`);
  }
  if (active.length) {
    lines.push('', st.bold(`Active Runs (${active.length})`));
    const rows = active.map((r) => [
      st.cyan(String(r.run_id || '').slice(0, 10)),
      stateBadge(r.state, st),
      r.cli || 'codex',
      truncateText(r.title || r.goal || r.cwd || '', 50),
    ]);
    lines.push(formatTable(['Run ID', 'State', 'CLI', 'Task'], rows, { style: st, indent: '  ' }));
  } else {
    lines.push('', st.dim('  No active runs.'));
  }
  if (recent.length) {
    lines.push('', st.bold(`Recent Runs (${Math.min(recent.length, 6)})`));
    const rows = recent.slice(0, 6).map((r) => [
      st.cyan(String(r.run_id || '').slice(0, 10)),
      stateBadge(r.state, st),
      r.cli || 'codex',
      formatDuration(r.elapsed_sec),
      truncateText(r.title || r.goal || '', 44),
    ]);
    lines.push(formatTable(['Run ID', 'State', 'CLI', 'Elapsed', 'Task'], rows, { style: st, indent: '  ' }));
  }
  return lines.join('\n');
}

export function formatDiscoverOverview(discovery, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const lines = [
    `${st.bold('GemPT Discover')}`,
    `  ${st.dim('Config:')}  ${discovery?.config?.path || '—'} (${discovery?.config?.exists ? st.green('found') : st.yellow('missing — run gempt init')})`,
    `  ${st.dim('Magpie:')}  ${discovery?.magpie?.reachable ? st.green('reachable') : st.red('offline')} ${discovery?.magpie_base_url || ''} ${discovery?.magpie?.cli_path ? st.dim(`cli=${discovery.magpie.cli_path}`) : ''}`,
    `  ${st.dim('Codex:')}   ${discovery?.codex?.found ? st.green(discovery.codex.path) : st.yellow('not found')}`,
    `  ${st.dim('Runners:')} ${(discovery?.available_runners || []).join(', ') || st.yellow('none')}`,
    '',
    st.dim('  Tip: Run `gempt doctor` for full CLI auth, plugin, PATH shim, and storage checks.'),
  ];
  return lines.join('\n');
}

export function formatRunReceipt(receipt, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const lines = [
    `${st.bold('Run')} ${st.cyan(receipt.run_id || '—')}  ${stateBadge(receipt.state, st)}`,
    `  ${st.dim('Session:')} ${receipt.session_id || '—'}  ${st.dim('Access:')} ${receipt.access || '—'}  ${st.dim('Tier:')} ${receipt.tier || '—'}`,
    `  ${st.dim('CWD:')}     ${receipt.cwd || '—'}`,
  ];
  if (receipt.worktree_path) lines.push(`  ${st.dim('Worktree:')} ${receipt.worktree_path}`);
  if (receipt.model) lines.push(`  ${st.dim('Model:')}   ${receipt.model} ${receipt.reasoning_effort ? `(${receipt.reasoning_effort})` : ''}`);
  if (receipt.wait_command) lines.push(`  ${st.dim('Wait:')}    ${st.cyan(receipt.wait_command)}`);
  if (receipt.reply_command) lines.push(`  ${st.yellow('Reply:')}   ${st.cyan(receipt.reply_command)}`);
  if (receipt.verify_status && receipt.verify_status !== 'passed') {
    lines.push(`  ${st.dim('Verify:')}  ${receipt.verify_status}${receipt.verify_attempts ? ` (${receipt.verify_attempts} attempt${receipt.verify_attempts === 1 ? '' : 's'})` : ''}`);
  }
  if (receipt.error) lines.push(`  ${st.red('Error:')}   ${receipt.error}`);
  if (receipt.text) lines.push('', receipt.text.trim());
  return lines.join('\n');
}

export function formatSwarmStatus(status, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const lines = [
    `${st.bold('Swarm')} ${st.cyan(status?.swarm_id || '—')}  ${status?.title ? st.bold(status.title) : ''}  ${st.dim(`head=#${status?.head ?? 0}`)}`,
  ];
  const roster = Array.isArray(status?.roster) ? status.roster : [];
  if (roster.length) {
    lines.push('');
    const rows = roster.map((w) => [
      st.bold(w.name || '—'),
      stateBadge(w.state, st),
      w.cli || '—',
      truncateText(w.model || '—', 28),
      w.run_id ? w.run_id.slice(0, 10) : st.dim('—'),
    ]);
    lines.push(formatTable(['Worker', 'State', 'CLI', 'Model', 'Run'], rows, { style: st, indent: '  ' }));
  } else {
    lines.push(st.dim('  No workers in roster.'));
  }
  return lines.join('\n');
}

export function formatSwarmTasks(payload, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const swarmId = payload?.swarm_id || '—';
  const list = Array.isArray(payload?.tasks)
    ? payload.tasks
    : (payload?.task ? [payload.task] : []);
  const s = payload?.summary;
  const counts = s
    ? st.dim(`(total=${s.total ?? list.length}, open=${s.open ?? 0}, claimed=${s.claimed ?? 0}, review=${s.review ?? 0}, merged=${s.merged ?? 0}, blocked=${s.blocked ?? 0})`)
    : st.dim(`(${list.length} task${list.length === 1 ? '' : 's'})`);
  const lines = [`${st.bold('Swarm Tasks')} ${st.cyan(swarmId)}  ${counts}`];

  if (Array.isArray(payload?.warnings) && payload.warnings.length) {
    for (const warning of payload.warnings) {
      lines.push(`  ${st.yellow('!')} ${warning}`);
    }
  }
  if (Array.isArray(payload?.newly_unblocked) && payload.newly_unblocked.length) {
    lines.push(`  ${st.green('→')} Newly unblocked: ${payload.newly_unblocked.join(', ')}`);
  }

  if (!list.length) {
    lines.push(st.dim('  No tasks found.'));
    return lines.join('\n');
  }

  const rows = list.map((t) => {
    const ready = t.status === 'merged'
      ? st.green('done')
      : t.unblocked
        ? st.green('yes')
        : st.yellow(`blocked (${(t.blocking_dependencies || []).map((d) => d.id).join(',') || 'deps'})`);
    const deps = Array.isArray(t.depends_on) && t.depends_on.length ? t.depends_on.join(',') : st.dim('—');
    const paths = Array.isArray(t.owned_paths) && t.owned_paths.length
      ? truncateText(t.owned_paths.join(', '), 28)
      : st.dim('—');
    const conflictCount = Array.isArray(t.path_conflicts) ? t.path_conflicts.length : 0;
    const conflicts = conflictCount > 0 ? st.red(`${conflictCount} overlap`) : st.dim('—');
    return [
      st.bold(t.id || '—'),
      stateBadge(t.status, st),
      t.owner ? `@${t.owner}` : st.dim('—'),
      ready,
      truncateText(deps, 20),
      paths,
      conflicts,
      truncateText(t.title || '', 42),
    ];
  });
  lines.push(
    '',
    formatTable(['ID', 'Status', 'Owner', 'Ready', 'Depends', 'Owned Paths', 'Conflicts', 'Title'], rows, { style: st, indent: '  ' }),
  );
  return lines.join('\n');
}

export function formatMergeQueueResult(payload, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const modeLabel = payload?.dry_run ? st.yellow('dry-run') : st.cyan('apply');
  const s = payload?.summary || {};
  const statusLine = payload?.ok
    ? st.green('OK')
    : st.red(payload?.error || 'FAILED');
  const lines = [
    `${st.bold('Swarm Merge Queue')} ${st.cyan(payload?.swarm_id || '—')}  [${modeLabel}]  ${statusLine}`,
    `  ${st.dim('Repo:')}   ${payload?.cwd || '—'}  ${st.dim(`(3-way=${payload?.three_way !== false ? 'on' : 'off'})`)}`,
    `  ${st.dim('Counts:')} queued=${s.queued ?? 0}, merged=${st.green(s.merged ?? 0)}, blocked=${(s.blocked ?? 0) > 0 ? st.red(s.blocked) : st.dim(0)}, dry_run_ok=${s.dry_run_ok ?? 0}, conflicts=${(s.conflicts ?? 0) > 0 ? st.red(s.conflicts) : st.dim(0)}, skipped=${s.skipped ?? 0}`,
  ];
  if (Array.isArray(payload?.order) && payload.order.length) {
    lines.push(`  ${st.dim('Order:')}  ${payload.order.join(' → ')}`);
  }
  if (payload?.preflight) {
    const pf = payload.preflight;
    const conflictCount = pf.conflict_count ?? pf.conflict_task_ids?.length ?? 0;
    const overlapCount = pf.pairwise_overlaps?.length ?? 0;
    const cleanCount = pf.clean_count ?? 0;
    const pfSummary = conflictCount || overlapCount
      ? st.yellow(`clean=${cleanCount}, predicted_conflicts=${conflictCount}, pairwise_overlaps=${overlapCount}`)
      : st.green(`all ${cleanCount} clean (zero-side-effect merge-tree)`);
    lines.push(`  ${st.dim('Preflight:')} ${pfSummary}`);
  }

  const allItems = [...(payload?.results || []), ...(payload?.skipped || [])];
  if (!allItems.length) {
    lines.push('', st.dim('  No review tasks with worktrees to integrate.'));
    return lines.join('\n');
  }

  const rows = allItems.map((item) => {
    const verifyCell = item.verify
      ? (item.verify.ok ? st.green(`pass (${item.verify.elapsed_ms}ms)`) : st.red(`exit ${item.verify.exit_code ?? 'err'}`))
      : st.dim('—');
    const detail = item.error
      || (item.reason === 'unmet_dependency'
        ? `waiting on ${(item.blocking_dependencies || []).map((d) => `${d.id}(${d.status})`).join(', ')}`
        : item.reason === 'no_worktree'
          ? 'no worktree attached'
          : item.board_seq
            ? `board #${item.board_seq}`
            : (item.changed === false ? 'no diff' : 'clean'));
    return [
      st.bold(item.task_id || '—'),
      item.owner ? `@${item.owner}` : st.dim('—'),
      stateBadge(item.outcome, st),
      item.three_way ? '3-way' : st.dim('patch'),
      verifyCell,
      truncateText(detail, 56),
    ];
  });
  lines.push(
    '',
    formatTable(['Task', 'Owner', 'Outcome', 'Mode', 'Verify', 'Details'], rows, { style: st, indent: '  ' }),
  );
  return lines.join('\n');
}

export function formatGenericResult(command, result, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  if (result == null) return '';
  if (typeof result !== 'object') return String(result);
  if (command === 'status' && !result.run_id) return formatStatusOverview(result, { color });
  if (command === 'discover') return formatDiscoverOverview(result, { color });
  if (command === 'swarm' && result.merge_queue) return formatMergeQueueResult(result, { color });
  if (command === 'swarm' && (Array.isArray(result.tasks) || result.task)) return formatSwarmTasks(result, { color });
  if (command === 'swarm' && Array.isArray(result.roster)) return formatSwarmStatus(result, { color });
  if (command === 'prune-worktrees') return formatWorktreePrune(result, { color });
  if (command === 'install-agy') {
    const lines = [
      `${result.installed ? st.green('✓') : st.yellow('!')} Antigravity plugin installed to ${result.plugin_dir}`,
      `  ${st.dim('Shims:')} ${[...(result.shims || []), ...(result.cli_shims || [])].join(', ') || 'none'}`,
    ];
    for (const warning of result.warnings || []) lines.push(`  ${st.yellow('!')} ${warning}`);
    return lines.join('\n');
  }
  if (command === 'init') {
    return [
      `${st.green('✓')} GemPT config ${result.saved ? 'saved to' : 'previewed for'} ${result.config_path}`,
      `  ${st.dim('Tier:')} ${result.default_tier}  ${st.dim('Sandbox:')} ${result.default_sandbox}`,
    ].join('\n');
  }
  const lines = [];
  for (const [k, v] of Object.entries(result)) {
    if (v === undefined) continue;
    const formatted = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
    lines.push(`${st.dim(`${k}:`)} ${formatted}`);
  }
  return lines.join('\n');
}

const USAGE_ERROR_PATTERNS = [
  /^Unknown command\b/i,
  /^Unexpected arguments?\b/i,
  /^Invalid (?:--|tier|sandbox|effort|failover|worktree action|board action|swarm action|range|limit|max-age-hours|interval|tail)\b/i,
  /^Choose /i,
  /\brequires\b/i,
  /^Use (?:a positional|--args-json)/i,
  /^A (?:narrator view|swarm action) is required/i,
  /^Expected a (?:reply body|JSON object)/i,
  /has multiple pending tool calls/i,
  /has no pending waiting_gemini tool call/i,
  /^goal is required/i,
  /^--(?:check|3way|from|swarm|force)\b/i,
  /^board wait requires/i,
  /^Worker (?:context|Swarm)/i,
  /^Invalid run_id\b/i,
];

export function isUsageError(error) {
  if (!error) return false;
  if (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS')) return true;
  const msg = String(error.message || '');
  return USAGE_ERROR_PATTERNS.some((re) => re.test(msg));
}

export function buildErrorHint(error, { command = '', configPath = '' } = {}) {
  const msg = String(error?.message || '');
  if (/config not found/i.test(msg)) {
    return `Run \`gempt init\` to create ${configPath || 'your GemPT config'}, or run \`gempt doctor\` to diagnose setup.`;
  }
  if (/无法连接本地 Magpie|ECONNREFUSED|fetch failed|Magpie/i.test(msg)) {
    return 'Make sure Magpie is running locally, then verify connectivity with `gempt doctor`.';
  }
  if (/Run '.*' not found|Run not found/i.test(msg)) {
    return 'Check recent run IDs with `gempt status` or `gempt watch`.';
  }
  if (/conflict with the source working tree|could not be applied/i.test(msg)) {
    return 'Inspect the patch with `gempt worktree diff <id>`, or retry with `gempt worktree apply <id> --3way`.';
  }
  if (/untracked file\(s\)/i.test(msg)) {
    return 'Stage or remove untracked files inside the worktree first, or inspect with `gempt worktree diff <id>`.';
  }
  if (/has no share worktree|Worktree does not belong/i.test(msg)) {
    return 'List available share worktrees with `gempt worktree list`.';
  }
  if (/uncommitted|unmerged|cannot discard dirty/i.test(msg)) {
    return 'Review changes with `gempt worktree diff <id>`, or pass `--force` to discard anyway.';
  }
  if (/No resident Magpie Codex manager/i.test(msg)) {
    return 'Start Magpie (with the GemPT plugin active) and retry.';
  }
  if (command === 'ui') {
    return 'Start Magpie to launch the GemPT web console, or run `gempt watch` for a terminal dashboard.';
  }
  return '';
}

export function formatRescuePlan(plan, { color = supportsColor() } = {}) {
  const st = createStyle(color);
  const src = plan?.source_run || {};
  const val = plan?.validation || {};
  const pct = Math.round((Number(val.freshness_ratio) || 0) * 100);
  const lines = [
    `${st.bold('GemPT Rescue')} ${plan?.dry_run ? st.yellow('[dry-run]') : st.green('[dispatched]')}`,
    `  ${st.dim('Source run:')} ${st.cyan(src.run_id || '—')} (${stateBadge(src.state, st)}${src.cli ? `, cli=${src.cli}` : ''}${src.model ? `, model=${src.model}` : ''})`,
    `  ${st.dim('Failure:')}    ${truncateText(src.error || 'unknown', 96)}`,
    `  ${st.dim('Target cwd:')} ${plan?.target_cwd || '—'}`,
    `  ${st.dim('Handoff:')}    ${val.usable ? st.green(`usable (${pct}% fresh)`) : st.yellow(`stale (${pct}% fresh)`)}${val.drift_note ? ` — ${val.drift_note}` : ''}`,
  ];
  if (plan?.rescue_run?.run_id) {
    lines.push(`  ${st.dim('Rescue run:')} ${st.cyan(plan.rescue_run.run_id)} (${stateBadge(plan.rescue_run.state, st)})`);
    if (plan.rescue_run.wait_command) {
      lines.push(`  ${st.dim('Wait cmd:')}   ${plan.rescue_run.wait_command}`);
    }
  }
  if (plan?.dry_run && plan?.prompt) {
    lines.push('', st.dim('--- Rescue Handoff Prompt ---'), plan.prompt);
  }
  return lines.join('\n');
}

export function formatCliError(error, { command, firstArgument, configPath, usageFn, color = supportsColor(process.stderr) } = {}) {
  const st = createStyle(color);
  const message = String(error?.message || error || 'Unknown error');
  if (isUsageError(error)) {
    const usageText = typeof usageFn === 'function' ? usageFn(command, firstArgument) : '';
    return usageText ? `${message}\n${usageText}` : message;
  }
  const hint = buildErrorHint(error, { command, configPath });
  const lines = [`${st.red('Error:')} ${message}`];
  if (hint) lines.push(`${st.yellow('Hint:')} ${hint}`);
  return lines.join('\n');
}
