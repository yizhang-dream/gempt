import { tr } from '../i18n.js';

const ACTION_ORDER = ['continue', 'fork', 'compact', 'fresh'];
const ACTION_LABELS = {
  continue: '续跑 (continue)',
  fork: '分叉 (fork)',
  compact: '压缩 (compact)',
  fresh: '新开 (fresh)',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function fmtTokens(ctx, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  if (typeof ctx.formatCompactTokens === 'function') return ctx.formatCompactTokens(num);
  return String(Math.round(num));
}

function fmtCount(ctx, value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  if (typeof ctx.number === 'function') return ctx.number(num);
  return String(num);
}

function fmtPct(ctx, ratio) {
  if (ratio == null || !Number.isFinite(Number(ratio))) return '—';
  if (typeof ctx.cacheRateText === 'function') return ctx.cacheRateText(Number(ratio));
  return `${(Number(ratio) * 100).toFixed(1)}%`;
}

export function fmtUsd(ctx, value) {
  if (value == null || value === '') return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  if (typeof ctx?.shortCost === 'function') return ctx.shortCost(num);
  if (num === 0) return '$0.00';
  if (Math.abs(num) >= 0.01) return `$${num.toFixed(2)}`;
  if (Math.abs(num) >= 0.0001) return `$${num.toFixed(4)}`;
  return num > 0 ? '<$0.0001' : `-$${Math.abs(num).toFixed(4)}`;
}

function effectiveMode(state, report) {
  const econ = report?.economist || state?.economist;
  if (econ?.enabled === false || econ?.mode === 'off') return 'off';
  if (econ?.mode === 'shadow') return 'shadow';
  return 'active';
}

export function renderEconomistTelemetry(ctx, report, state) {
  const $ = ctx.$;
  const card = $('economist-card');
  const body = $('economist-body');
  if (!card || !body) return;

  const mode = effectiveMode(state, report);
  const badge = $('economist-mode-badge');
  if (badge) {
    badge.textContent = mode === 'active'
      ? tr('主动路由 · active')
      : mode === 'shadow'
        ? tr('影子观测 · shadow')
        : tr('已关闭 · off');
    badge.dataset.tone = mode === 'active' ? 'ok' : mode === 'shadow' ? 'warn' : 'neutral';
  }

  const summary = report?.summary || {};
  const total = Number(summary.total_decisions || 0);
  const byAction = summary.by_action || {};
  const kpiGrid = el('div', 'economist-kpis');
  const estCostUsd = summary.est_cost_usd;
  const estSavingsUsd = summary.est_savings_usd;
  const baselineCostUsd = summary.total_baseline_cost_usd;
  const hasUsd = estCostUsd != null || estSavingsUsd != null || baselineCostUsd != null;
  const kpis = [
    [tr('路由决策数'), fmtCount(ctx, total), mode === 'shadow' ? tr('影子模式未改写执行') : tr('含 Active 与 Shadow 记录'), ''],
    [tr('估算节省 Token'), fmtTokens(ctx, summary.total_est_savings_tokens || 0), tr('平均节省率 {0}', fmtPct(ctx, summary.avg_savings_ratio || 0)), ''],
    [tr('实际缓存命中率'), fmtPct(ctx, summary.avg_cache_hit_ratio), tr('缓存 {0} · 未缓存 {1}', fmtTokens(ctx, summary.total_actual_cached_tokens || 0), fmtTokens(ctx, summary.total_actual_fresh_tokens || 0)), ''],
    [
      tr('估算节省 (USD)'),
      hasUsd ? fmtUsd(ctx, estSavingsUsd ?? 0) : '—',
      hasUsd ? tr('实耗 {0} / 基线 {1}', fmtUsd(ctx, estCostUsd ?? 0), fmtUsd(ctx, baselineCostUsd ?? 0)) : tr('选中成本 / 全新基线成本'),
      hasUsd && Number(estSavingsUsd) > 0 ? 'is-savings' : '',
    ],
    [tr('加权成本对比'), `${fmtTokens(ctx, summary.total_chosen_cost || 0)} / ${fmtTokens(ctx, summary.total_baseline_cost || 0)}`, tr('选中成本 / 全新基线成本'), ''],
  ];
  for (const [label, value, sub, valueMod] of kpis) {
    const tile = el('div', 'economist-kpi');
    tile.append(
      el('span', 'economist-kpi-label', label),
      el('strong', valueMod ? `economist-kpi-value ${valueMod}` : 'economist-kpi-value', value),
      el('span', 'economist-kpi-sub', sub),
    );
    kpiGrid.append(tile);
  }

  const metaRow = el('div', 'economist-meta-row');
  metaRow.append(el('span', 'control-hint', tr('主对话选模型，Economist 复用缓存、回滚或压缩会话。未指定模型时，遇到配额限制可切换备用模型。')));

  const actionsBar = el('div', 'economist-actions-grid');
  for (const action of ACTION_ORDER) {
    const count = Number(byAction[action] || 0);
    const share = total > 0 ? `${Math.round((count / total) * 100)}%` : '0%';
    const chip = el('div', 'economist-action-chip');
    chip.dataset.action = action;
    chip.append(
      el('span', 'economist-action-name', tr(ACTION_LABELS[action])),
      el('strong', 'economist-action-count', `${fmtCount(ctx, count)} (${share})`),
    );
    actionsBar.append(chip);
  }

  const listWrap = el('div', 'economist-recent-wrap');
  const listHead = el('div', 'economist-recent-head');
  listHead.append(
    el('span', 'section-eyebrow', tr('近期路由决策')),
    el('span', 'section-meta', total > 0 ? tr('显示最近 {0} 条', Math.min(8, (report?.recent || []).length)) : '—'),
  );
  const list = el('ul', 'recent-list economist-recent-list');
  const recent = Array.isArray(report?.recent) ? report.recent.slice(0, 8) : [];
  if (!recent.length) {
    list.append(el('li', 'recent-empty', tr('暂无 Economist 路由遥测记录。')));
  } else {
    for (const row of recent) {
      const li = el('li', 'recent-row economist-recent-row');
      if (row.reason) li.title = String(row.reason);
      const left = el('span', 'recent-left');
      const dot = el('span', 'recent-dot');
      dot.dataset.tone = row.applied_action === 'fresh' ? 'neutral' : 'ok';
      dot.setAttribute('aria-hidden', 'true');
      const actionText = row.chosen_action === row.applied_action
        ? String(row.applied_action || 'fresh')
        : `${row.chosen_action} → ${row.applied_action}`;
      const routeParts = [
        actionText,
        row.mode && row.mode !== 'active' ? `[${row.mode}]` : '',
        row.selected_model || '',
        row.selected_effort || '',
      ].filter(Boolean);
      left.append(dot, el('span', 'recent-text', routeParts.join(' · ')));
      const rightParts = [
        row.est_cost_usd != null ? tr('耗 {0}', fmtUsd(ctx, row.est_cost_usd)) : '',
        row.est_savings_usd != null && Number(row.est_savings_usd) > 0 ? tr('省 {0}', fmtUsd(ctx, row.est_savings_usd)) : '',
        tr('省 {0} ({1})', fmtTokens(ctx, row.est_savings_tokens || 0), fmtPct(ctx, row.est_savings_ratio || 0)),
        row.actual_cache_hit_ratio != null ? tr('命中 {0}', fmtPct(ctx, row.actual_cache_hit_ratio)) : '',
      ].filter(Boolean);
      li.append(left, el('span', 'recent-meta', rightParts.join(' · ')));
      list.append(li);
    }
  }
  listWrap.append(listHead, list);

  body.replaceChildren(kpiGrid, metaRow, actionsBar, listWrap);
}

export function createEconomicsPanel(ctx) {
  let range = '7d';
  let latestReport = null;
  let fetchController = null;
  let lastFetchKey = '';
  let bound = false;

  function syncRangeButtons() {
    const group = ctx.$('economist-ranges');
    if (!group) return;
    for (const btn of group.querySelectorAll('button[data-econ-range]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.econRange === range));
    }
  }

  function bindControls() {
    if (bound) return;
    const group = ctx.$('economist-ranges');
    if (!group) return;
    bound = true;
    group.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('button[data-econ-range]') : null;
      const nextRange = btn?.dataset?.econRange;
      if (!nextRange || nextRange === range) return;
      range = nextRange;
      syncRangeButtons();
      void refreshEconomics(ctx.latestState, { force: true });
    });
  }

  async function refreshEconomics(state, { force = false } = {}) {
    bindControls();
    syncRangeButtons();
    if (!ctx.transport?.getEconomics) {
      if (state?.economics) renderEconomistTelemetry(ctx, state.economics, state);
      return;
    }
    const scope = ctx.selection?.value;
    const key = `${range}|${scope || ''}|${state?.checked_at || ''}`;
    if (!force && key === lastFetchKey && latestReport) {
      renderEconomistTelemetry(ctx, latestReport, state);
      return;
    }
    lastFetchKey = key;
    fetchController?.abort();
    const controller = fetchController = new AbortController();
    try {
      const report = await ctx.transport.getEconomics(range, { scope, signal: controller.signal }, 15);
      if (controller.signal.aborted) return;
      latestReport = report;
      renderEconomistTelemetry(ctx, report, state || ctx.latestState);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (latestReport) renderEconomistTelemetry(ctx, latestReport, state || ctx.latestState);
      else if (state?.economics) renderEconomistTelemetry(ctx, state.economics, state);
    } finally {
      if (fetchController === controller) fetchController = null;
    }
  }

  function render(state) {
    bindControls();
    syncRangeButtons();
    const initial = (latestReport && latestReport.range === range) ? latestReport : (range === '7d' ? state?.economics : latestReport);
    renderEconomistTelemetry(ctx, initial || state?.economics || null, state);
    if (ctx.transport?.getEconomics) {
      void refreshEconomics(state);
    }
  }

  return { render, refreshEconomics };
}
