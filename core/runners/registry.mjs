import { acpRunner } from './acp.mjs';
import { claudeRunner } from './claude.mjs';
import { isOpen } from './circuit-breaker.mjs';
import { codexRunner } from './codex.mjs';
import { getCodexGuardConfig, isCodexBackedModel, readMagpieCodexPoolState } from '../codex-guard.mjs';
import { declarativeRunners } from './declarative.mjs';
import { geminiRunner } from './gemini.mjs';
import { opencodeRunner } from './opencode.mjs';
import { piRunner } from './pi.mjs';
import { stepcodeRunner } from './stepcode.mjs';

const ALL_RUNNERS = [
  codexRunner,
  opencodeRunner,
  claudeRunner,
  geminiRunner,
  piRunner,
  stepcodeRunner,
  acpRunner,
  ...declarativeRunners,
];

const RUNNER_MAP = new Map(ALL_RUNNERS.map((runner) => [runner.id, runner]));

export const RUNNER_IDS = Object.freeze(ALL_RUNNERS.map((runner) => runner.id));
export const CLI_CHOICES = Object.freeze(['auto', ...RUNNER_IDS]);

export function getRunner(id) {
  const key = String(id || '').trim().toLowerCase();
  return RUNNER_MAP.get(key) || null;
}

export function runtimeCapabilities(record = /** @type {Record<string, any>} */ ({})) {
  const runner = getRunner(record?.cli || 'codex');
  if (!runner) return {};
  return { ...runner.capabilities, ...record.runtime_capabilities };
}

export function nativeSessionId(record) {
  return record?.native_session_id || record?.runner_session_id
    || (String(record?.cli || 'codex').trim().toLowerCase() === 'codex'
      && (record?.codex_thread_id || record?.thread_id || record?.progress?.thread_id))
    || null;
}

export function listRunners() {
  return ALL_RUNNERS.map((runner) => ({
    id: runner.id,
    label: runner.label,
    binary_names: [...runner.binaryNames],
    install_hint: runner.installHint,
    capabilities: { ...runner.capabilities },
  }));
}

export function detectAvailableRunners(cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
  return ALL_RUNNERS.map((runner) => detectRunner(runner, cfg, env, opts));
}

function detectRunner(runner, cfg, env, opts) {
  const info = runner.detect(cfg, env, opts);
  return { ...info, capabilities: { ...runner.capabilities, ...info.capabilities } };
}

function modelAffinity(model, opts = /** @type {Record<string, any>} */ ({})) {
  const id = String(model || '').trim().toLowerCase();
  if (id.startsWith('codex/') || id.startsWith('openai/')) return 'codex';
  if (id.startsWith('group/') && isCodexBackedModel(model, opts)) return 'codex';
  if (id.startsWith('claude/') || id.startsWith('anthropic/')) return 'claude';
  if (id.startsWith('gemini/') || id.startsWith('google/')) return 'gemini';
  if (id.startsWith('stepthesis/') || id.startsWith('step/')) return 'step';
  return null;
}

export function preferredRunnerForModel(model, opts = /** @type {Record<string, any>} */ ({})) {
  return modelAffinity(model, opts) || (String(model || '').trim() ? 'opencode' : 'codex');
}

export function buildZeroCliError(detected = []) {
  const hints = (detected.length ? detected : listRunners())
    .slice(0, 4)
    .map((r) => `${r.id}: ${r.install_hint}`)
    .join(' | ');
  return {
    ok: false,
    cli: null,
    zero_cli: true,
    error: `未检测到任何已安装的执行 CLI（支持 ${RUNNER_IDS.join(' / ')}）。`
      + `咨询（gpt_ask）仍可正常使用。如需自主执行代码或启动 Swarm，请安装任一受支持 CLI（例如：${hints}）。`,
    install_hints: Object.fromEntries(ALL_RUNNERS.map((r) => [r.id, r.installHint])),
  };
}

export function resolveRunnerId({ requested = '', model = '', access, sandbox, cua = false, cfg = /** @type {Record<string, any>} */ ({}), env = process.env, opts = {} } = /** @type {Record<string, any>} */ ({})) {
  const rawRequested = String(requested || '').trim().toLowerCase();
  const configuredDefault = String(cfg?.execution?.default_cli || 'auto').trim().toLowerCase() || 'auto';
  if (configuredDefault !== 'auto' && rawRequested && rawRequested !== 'auto' && rawRequested !== configuredDefault && opts.allowCliOverride !== true) {
    return {
      ok: false,
      cli: null,
      cli_locked: true,
      configured_default: configuredDefault,
      requested_cli: rawRequested,
      error: `Execution CLI is locked to '${configuredDefault}' by execution.default_cli; overriding with cli='${rawRequested}' is not allowed. Stop and report CLI failures to the user instead of switching harnesses.`,
    };
  }
  const target = rawRequested || configuredDefault || 'auto';

  const affinityOpts = { cfg, env, magpieConfigDir: opts?.magpieConfigDir };
  const guardCfg = getCodexGuardConfig(cfg, env);
  const hasPoolContext = Boolean(cfg?.magpie?.base_url || opts?.magpieConfigDir || env?.MAGPIE_CONFIG_DIR);
  const requireCodexCli = Boolean(
    hasPoolContext
    && guardCfg.enabled
    && guardCfg.requireCodexCliForPool
    && isCodexBackedModel(model, affinityOpts)
    && readMagpieCodexPoolState({ magpieConfigDir: opts?.magpieConfigDir, baseUrl: cfg?.magpie?.base_url, cfg, env }).available,
  );

  if (target !== 'auto') {
    if (requireCodexCli && target !== 'codex') {
      return {
        ok: false,
        cli: null,
        codex_cli_required: true,
        error: `[GemPT Codex Guard] Refusing non-Codex CLI '${target}' for Codex-backed model '${model}' while Codex OAuth pool is active. Use cli='codex' (native codex app-server) or switch to a non-Codex model.`,
      };
    }
    const runner = getRunner(target);
    if (!runner) {
      return {
        ok: false,
        cli: null,
        error: `Invalid execution CLI '${target}'. Expected one of: ${CLI_CHOICES.join(', ')}.`,
      };
    }
    const info = detectRunner(runner, cfg, env, opts);
    if (!info.available) {
      return {
        ok: false,
        cli: target,
        runner,
        not_installed: true,
        install_hint: runner.installHint,
        error: info.error || `Execution CLI '${runner.label}' (${target}) is not installed. Install with: ${runner.installHint}`,
      };
    }
    if (cua && !info.capabilities?.cuaMcp) {
      return {
        ok: false,
        cli: target,
        runner,
        cua_unsupported: true,
        error: `Execution CLI '${runner.label}' (${target}) does not support CUA MCP attachment (cua=true). Use cli='codex' or omit cua.`,
      };
    }
    return {
      ok: true,
      cli: target,
      runner,
      path: info.path,
      reason: rawRequested ? 'explicit' : 'configured_default',
      info,
    };
  }

  const preferred = getRunner(preferredRunnerForModel(model, affinityOpts));
  const pinnedAffinity = Boolean(modelAffinity(model, affinityOpts));
  const inspect = access === 'inspect' || sandbox === 'read-only';
  const candidates = [preferred, ...ALL_RUNNERS.filter(runner => runner !== preferred && runner.id !== 'acp')];
  let first;
  let selected;
  let skippedOpen = false;
  let skippedCuaUnsupported = false;
  for (const runner of candidates) {
    const info = detectRunner(runner, cfg, env, opts);
    if (!info.available) continue;
    if (cua && !info.capabilities?.cuaMcp) {
      skippedCuaUnsupported = true;
      continue;
    }
    first ??= info;
    if (isOpen(runner.id)) {
      skippedOpen = true;
      continue;
    }
    if (inspect && info.capabilities.readOnly === 'none' && !(runner === preferred && pinnedAffinity)) continue;
    selected = info;
    break;
  }
  if (!first) {
    if (cua && skippedCuaUnsupported) {
      return {
        ok: false,
        cli: null,
        cua_unsupported: true,
        error: 'No installed execution CLI supports CUA MCP attachment (cua=true). Install Codex CLI (`npm install -g @openai/codex`) or omit cua.',
      };
    }
    return buildZeroCliError();
  }
  if (!selected && skippedOpen) {
    return {
      ok: false,
      cli: null,
      circuit_breaker_open: true,
      error: 'No eligible execution CLI is available while circuit breakers are open. Retry after the breaker cooldown.',
    };
  }
  selected ??= first;
  if (requireCodexCli && selected.id !== 'codex') {
    return {
      ok: false,
      cli: null,
      codex_cli_required: true,
      circuit_breaker_open: skippedOpen,
      error: `[GemPT Codex Guard] Refusing non-Codex fallback CLI '${selected.id}' for Codex-backed model '${model}' while Codex OAuth pool is active. Wait for codex CLI / app-server recovery instead of falling back to '${selected.id}'.`,
    };
  }
  const reason = selected !== first
    ? skippedOpen ? 'circuit_breaker_fallback' : 'read_only_fallback'
    : selected.id === preferred.id ? 'model_affinity' : 'priority_fallback';
  return {
    ok: true,
    cli: selected.id,
    runner: getRunner(selected.id),
    path: selected.path,
    reason,
    info: selected,
  };
}
