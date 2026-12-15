import { resolveHomeDir } from './bundle-paths.mjs';
import { findExecutable } from './runners/detect.mjs';

export const CUA_MCP_SERVER_NAME = 'cua_driver';
export const CUA_TRANSPORTS = Object.freeze(['stdio', 'http']);
export const DISPLAY_ENV_KEYS = Object.freeze([
  'DISPLAY',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
]);

export const DEFAULT_CUA = Object.freeze({
  enabled: false,
  transport: 'stdio',
  command: '',
  args: Object.freeze(['mcp']),
  env: Object.freeze({}),
  url: '',
  headers: Object.freeze({}),
  startup_timeout_sec: 15,
  tool_timeout_sec: 120,
});

export const CUA_DEVELOPER_INSTRUCTIONS = [
  'CUA desktop automation (cua_driver MCP) is active for this turn.',
  'Prefer get_window_state and snapshot-bound element_token targeting over raw pixel coordinates, and batch multi-step interactions via run_steps or run_script to minimize round trips.',
  'Operate in background mode by default; do not use delivery_mode="foreground" or kill_app unless the user explicitly asked for it.',
  'Save verification screenshots to disk and report their exact absolute file paths in your final response.',
].join(' ');

const cleanText = (value) => typeof value === 'string' && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

export function normalizeCuaUrl(value) {
  if (!cleanText(value)) return undefined;
  const trimmed = value.trim();
  if (!trimmed || !/^https?:\/\/[^/\\\s]/i.test(trimmed) || /[\\\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function isValidCuaEnv(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([k, v]) => ENV_KEY_RE.test(k) && cleanText(v));
}

export function isValidCuaHeaders(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([k, v]) => HEADER_NAME_RE.test(k) && cleanText(v) && PRINTABLE_ASCII_RE.test(v));
}

export function isValidCuaArgs(value) {
  return Array.isArray(value) && value.every((item) => cleanText(item) && item.trim().length > 0);
}

export const CUA_SETTING_RULES = Object.freeze({
  enabled: (value) => typeof value === 'boolean',
  transport: (value) => typeof value === 'string' && CUA_TRANSPORTS.includes(value.trim().toLowerCase()),
  command: cleanText,
  args: isValidCuaArgs,
  env: isValidCuaEnv,
  url: (value) => value === '' || normalizeCuaUrl(value) !== undefined,
  headers: isValidCuaHeaders,
  clear_headers: (value) => typeof value === 'boolean',
  startup_timeout_sec: (value) => Number.isSafeInteger(value) && value >= 1 && value <= 300,
  tool_timeout_sec: (value) => Number.isSafeInteger(value) && value >= 1 && value <= 3600,
});

function sanitizeStringMap(raw, keyRe, asciiOnly = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!keyRe.test(key) || !cleanText(value)) continue;
    if (asciiOnly && !PRINTABLE_ASCII_RE.test(value)) continue;
    out[key] = value;
  }
  return out;
}

export function normalizeCuaConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const hasExplicitTransport = src.transport !== undefined && src.transport !== null && String(src.transport).trim() !== '';
  const transport = hasExplicitTransport ? String(src.transport).trim().toLowerCase() : DEFAULT_CUA.transport;
  const command = cleanText(src.command) ? src.command.trim() : DEFAULT_CUA.command;
  const args = isValidCuaArgs(src.args) ? src.args.map((item) => item.trim()) : [...DEFAULT_CUA.args];
  const env = sanitizeStringMap(src.env, ENV_KEY_RE, false);
  const rawUrl = cleanText(src.url) ? src.url.trim() : '';
  const url = rawUrl ? (normalizeCuaUrl(rawUrl) ?? rawUrl) : '';
  const headers = sanitizeStringMap(src.headers, HEADER_NAME_RE, true);
  const startup_timeout_sec = CUA_SETTING_RULES.startup_timeout_sec(src.startup_timeout_sec)
    ? src.startup_timeout_sec
    : DEFAULT_CUA.startup_timeout_sec;
  const tool_timeout_sec = CUA_SETTING_RULES.tool_timeout_sec(src.tool_timeout_sec)
    ? src.tool_timeout_sec
    : DEFAULT_CUA.tool_timeout_sec;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CUA.enabled,
    transport,
    command,
    args,
    env,
    url,
    headers,
    startup_timeout_sec,
    tool_timeout_sec,
  };
}

export function getCuaConfig(cfg) {
  return normalizeCuaConfig(cfg?.cua);
}

export function redactCuaUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { url: '', url_invalid: false };
  const normalized = normalizeCuaUrl(rawUrl);
  if (!normalized) return { url: '', url_invalid: true };
  try {
    const parsed = new URL(normalized);
    return { url: `${parsed.origin}${parsed.pathname}`, url_invalid: false };
  } catch {
    return { url: '', url_invalid: true };
  }
}

export function redactCuaConfig(raw) {
  const cua = normalizeCuaConfig(raw);
  const envKeys = Object.keys(cua.env);
  const headerKeys = Object.keys(cua.headers);
  const { url, url_invalid } = redactCuaUrl(cua.url);
  return {
    enabled: cua.enabled,
    transport: cua.transport,
    command: cua.command,
    args_count: cua.args.length,
    env_keys: envKeys,
    url,
    ...(url_invalid ? { url_invalid: true } : {}),
    header_keys: headerKeys,
    has_headers: headerKeys.length > 0,
    startup_timeout_sec: cua.startup_timeout_sec,
    tool_timeout_sec: cua.tool_timeout_sec,
  };
}

export function collectDisplayEnv(env = process.env) {
  if (!env || typeof env !== 'object') return {};
  const out = {};
  for (const key of DISPLAY_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) {
      out[key] = val.trim();
    }
  }
  return out;
}

export function detectCuaDriverBinary(configured = '', env = process.env, {
  platform = process.platform,
  home = resolveHomeDir(env),
  includeFallbackDirs = true,
} = /** @type {Record<string, any>} */ ({})) {
  const explicit = typeof configured === 'string' ? configured.trim() : '';
  if (explicit) {
    return findExecutable({
      configuredPath: explicit,
      binaryNames: [],
      env,
      platform,
      home,
      includeFallbackDirs,
    });
  }
  return findExecutable({
    configuredPath: '',
    envVars: ['CUA_DRIVER_PATH', 'CUA_DRIVER_BIN'],
    binaryNames: ['cua-driver'],
    env,
    platform,
    home,
    includeFallbackDirs,
  });
}

export function resolveCuaMcpServer(cfg, env = process.env, opts = /** @type {Record<string, any>} */ ({})) {
  const cua = getCuaConfig(cfg);
  if (!cua.enabled) {
    return {
      ok: false,
      reason: 'disabled',
      error: 'CUA is disabled in GemPT config (cua.enabled is false).',
      hint: 'Set cua.enabled=true in ~/.config/gempt/config.json to allow opt-in cua=true runs.',
    };
  }

  if (!CUA_TRANSPORTS.includes(cua.transport)) {
    return {
      ok: false,
      reason: 'invalid_transport',
      error: `Invalid cua.transport '${cua.transport}'. Expected one of: ${CUA_TRANSPORTS.join(', ')}.`,
      hint: 'Set cua.transport to "stdio" or "http" in ~/.config/gempt/config.json.',
    };
  }

  if (cua.transport === 'http') {
    const normalizedUrl = normalizeCuaUrl(cua.url);
    if (!normalizedUrl) {
      return {
        ok: false,
        reason: 'invalid_url',
        error: 'CUA HTTP transport requires a valid http:// or https:// cua.url.',
        hint: 'Configure cua.url in ~/.config/gempt/config.json (e.g. "http://127.0.0.1:8765/mcp").',
      };
    }
    const headerEntries = Object.entries(cua.headers);
    const server = {
      url: normalizedUrl,
      ...(headerEntries.length ? { http_headers: Object.fromEntries(headerEntries) } : {}),
      startup_timeout_sec: cua.startup_timeout_sec,
      tool_timeout_sec: cua.tool_timeout_sec,
    };
    return {
      ok: true,
      name: CUA_MCP_SERVER_NAME,
      server,
      summary: {
        transport: 'http',
        url: redactCuaUrl(normalizedUrl).url,
        header_keys: headerEntries.map(([k]) => k),
        startup_timeout_sec: cua.startup_timeout_sec,
        tool_timeout_sec: cua.tool_timeout_sec,
      },
    };
  }

  const command = detectCuaDriverBinary(cua.command, env, opts);
  if (!command) {
    return {
      ok: false,
      reason: 'missing_binary',
      error: cua.command
        ? `Configured CUA command not found or not executable: ${cua.command}`
        : 'cua-driver binary was not found on PATH or in ~/.local/bin.',
      hint: 'Install cua-driver or set cua.command in ~/.config/gempt/config.json.',
    };
  }

  const platform = opts.platform ?? process.platform;
  const displayEnv = platform === 'linux' ? collectDisplayEnv(env) : {};
  const mergedEnv = { ...displayEnv, ...cua.env };
  const server = {
    command,
    args: [...cua.args],
    ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}),
    startup_timeout_sec: cua.startup_timeout_sec,
    tool_timeout_sec: cua.tool_timeout_sec,
  };
  return {
    ok: true,
    name: CUA_MCP_SERVER_NAME,
    server,
    summary: {
      transport: 'stdio',
      command,
      args_count: cua.args.length,
      env_keys: Object.keys(mergedEnv),
      startup_timeout_sec: cua.startup_timeout_sec,
      tool_timeout_sec: cua.tool_timeout_sec,
    },
  };
}

export function assertCuaDispatchAllowed({
  args,
  cfg,
  env = process.env,
  isReadOnly = false,
  approvalPolicy,
  getExecutionConfig,
  getRunner,
  runError = (message, status) => Object.assign(new Error(message), { status }),
} = /** @type {Record<string, any>} */ ({})) {
  if (args?.cua !== true) return;
  if (isReadOnly) {
    throw runError("cua=true requires writable access ('change'); it cannot be used with access='inspect' or sandbox='read-only'.", 400);
  }
  const effectiveApproval = String(
    approvalPolicy
      ?? cfg?.routing_policy?.approval_policy
      ?? cfg?.execution?.approval_policy
      ?? cfg?.approval_policy
      ?? 'auto',
  ).trim().toLowerCase();
  if (effectiveApproval === 'strict') {
    throw runError(
      "cua=true is not allowed when approval_policy='strict' because strict per-action approval cannot yet mediate CUA MCP tool calls. Use approval_policy='auto' or 'gate_destructive', or omit cua.",
      400,
    );
  }
  const cuaCheck = resolveCuaMcpServer(cfg, env);
  if (!cuaCheck.ok) {
    throw runError(cuaCheck.hint ? `${cuaCheck.error} ${cuaCheck.hint}` : cuaCheck.error, 400);
  }
  if (getExecutionConfig && getRunner) {
    const explicitCli = String(args.cli || getExecutionConfig(cfg).default_cli || 'auto').trim().toLowerCase();
    if (explicitCli !== 'auto') {
      const explicitRunner = getRunner(explicitCli);
      if (explicitRunner && !explicitRunner.capabilities?.cuaMcp) {
        throw runError(`Execution CLI '${explicitRunner.label}' (${explicitCli}) does not support CUA MCP attachment (cua=true). Use cli='codex' or omit cua.`, 400);
      }
    }
  }
  return cuaCheck;
}
