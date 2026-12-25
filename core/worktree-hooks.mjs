import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { resolvePath, withinPath } from './state.mjs';

export const MAX_HOOK_OUTPUT_BYTES = 8192;
const DEFAULT_HOOK_TIMEOUT_MS = 120_000;
const MAX_HOOK_TIMEOUT_MS = 600_000;

function boundOutput(value, limit = MAX_HOOK_OUTPUT_BYTES) {
  if (typeof value !== 'string' || !value) return '';
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= limit) return value;
  const marker = `\n...[truncated ${bytes.length - limit} bytes]...\n`;
  const reserve = Buffer.byteLength(marker);
  const tailBudget = Math.max(64, limit - reserve);
  let start = bytes.length - tailBudget;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return marker + bytes.subarray(start).toString('utf8');
}

function normalizeCommandList(raw) {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
}

function normalizeStringList(raw) {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
}

function normalizeEnvMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || typeof key !== 'string') continue;
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}

function parseJsonStrict(path, label) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (error) {
    throw new Error(`Failed to read ${label} (${path}): ${error.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) {
    throw new Error(`Invalid JSON in ${label} (${path}): ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${label} (${path}).`);
  }
  return parsed;
}

/**
 * Deterministic positive port offset per worktree session (range 10..999).
 */
export function computePortOffset(sessionId, { base = 10, span = 990 } = /** @type {Record<string, any>} */ ({})) {
  const digest = createHash('sha256').update(String(sessionId || 'default')).digest();
  const value = digest.readUInt32BE(0);
  const safeSpan = Number.isInteger(span) && span > 0 ? span : 990;
  const safeBase = Number.isInteger(base) && base >= 0 ? base : 10;
  return safeBase + (value % safeSpan);
}

function readWorktreeIncludeList(repo) {
  const includePath = join(repo, '.worktreeinclude');
  if (!existsSync(includePath)) return [];
  try {
    return readFileSync(includePath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
  } catch {
    return [];
  }
}

function isGitIgnored(repoDir, relPath, env = process.env, { isDir = false } = {}) {
  const cleanEnv = Object.fromEntries(Object.entries(env || {}).filter(([key]) => !/^GIT_/i.test(key)));
  const probe = isDir ? `${relPath.replace(/\/+$/, '')}/` : relPath;
  const res = spawnSync('git', ['-C', repoDir, 'check-ignore', '-q', '--', probe], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return !res.error && res.status === 0;
}

function withinRealRoot(candidate, root) {
  if (!candidate || !root) return false;
  if (process.platform === 'win32') {
    return withinPath(candidate.toLowerCase(), root.toLowerCase());
  }
  return withinPath(candidate, root);
}

function deepestExistingRealpath(targetPath) {
  let cur = targetPath;
  while (cur) {
    if (lstatSync(cur, { throwIfNoEntry: false })) {
      try { return realpathSync(cur); } catch { return null; }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Discover repo worktree bootstrap hooks in precedence order:
 * 1. `.gempt/worktree.json`
 * 2. `.cursor/worktrees.json`
 * 3. `.paradev/setup.local.sh`
 * 4. `.worktreeinclude` (strict dual-side gitignored file inclusion)
 */
export function discoverWorktreeHooks(sourceRepo) {
  if (!sourceRepo || typeof sourceRepo !== 'string') return null;
  const repo = resolvePath(sourceRepo);
  const worktreeInclude = readWorktreeIncludeList(repo);

  const gemptPath = join(repo, '.gempt', 'worktree.json');
  if (existsSync(gemptPath)) {
    const cfg = parseJsonStrict(gemptPath, '.gempt/worktree.json');
    const timeoutMs = Number.isFinite(Number(cfg.timeout_ms)) && Number(cfg.timeout_ms) > 0
      ? Math.min(MAX_HOOK_TIMEOUT_MS, Math.max(1000, Math.floor(Number(cfg.timeout_ms))))
      : DEFAULT_HOOK_TIMEOUT_MS;
    return {
      source: 'gempt',
      config_path: gemptPath,
      setup: normalizeCommandList(cfg.setup),
      teardown: normalizeCommandList(cfg.teardown),
      copy_files: normalizeStringList(cfg.copy_files),
      include_files: worktreeInclude,
      allow_unignored_copy: cfg.allow_unignored_copy === true,
      env: normalizeEnvMap(cfg.env),
      timeout_ms: timeoutMs,
    };
  }

  const cursorPath = join(repo, '.cursor', 'worktrees.json');
  if (existsSync(cursorPath)) {
    const cfg = parseJsonStrict(cursorPath, '.cursor/worktrees.json');
    const platformKey = process.platform === 'win32' ? 'setup-worktree-windows' : 'setup-worktree-unix';
    const setupRaw = cfg[platformKey] ?? cfg['setup-worktree'] ?? cfg.setup;
    const teardownRaw = cfg['teardown-worktree'] ?? cfg.teardown;
    return {
      source: 'cursor',
      config_path: cursorPath,
      setup: normalizeCommandList(setupRaw),
      teardown: normalizeCommandList(teardownRaw),
      copy_files: normalizeStringList(cfg.copy_files),
      include_files: worktreeInclude,
      allow_unignored_copy: cfg.allow_unignored_copy === true,
      env: normalizeEnvMap(cfg.env),
      timeout_ms: DEFAULT_HOOK_TIMEOUT_MS,
    };
  }

  const paradevPath = join(repo, '.paradev', 'setup.local.sh');
  if (existsSync(paradevPath)) {
    const quote = (value) => process.platform === 'win32'
      ? `"${value.replaceAll('"', '\\"')}"`
      : `'${value.replaceAll("'", "'\\''")}'`;
    return {
      source: 'paradev',
      config_path: paradevPath,
      setup: [`sh ${quote(paradevPath)}`],
      teardown: [],
      copy_files: [],
      include_files: worktreeInclude,
      allow_unignored_copy: false,
      env: {},
      timeout_ms: DEFAULT_HOOK_TIMEOUT_MS,
    };
  }

  if (worktreeInclude.length) {
    return {
      source: 'worktreeinclude',
      config_path: join(repo, '.worktreeinclude'),
      setup: [],
      teardown: [],
      copy_files: [],
      include_files: worktreeInclude,
      allow_unignored_copy: false,
      env: {},
      timeout_ms: DEFAULT_HOOK_TIMEOUT_MS,
    };
  }

  return null;
}

function buildHookEnv(baseEnv, configEnv, { sourceRepo, worktreeRoot, sessionId, portOffset }) {
  return {
    ...baseEnv,
    ...configEnv,
    GEMPT_WORKTREE_PATH: worktreeRoot,
    GEMPT_SOURCE_REPO: sourceRepo,
    GEMPT_WORKTREE_SESSION: String(sessionId || ''),
    GEMPT_PORT_OFFSET: String(portOffset),
    ROOT_WORKTREE_PATH: sourceRepo,
    PARADEV_ROOT_PATH: sourceRepo,
    SUPERSET_ROOT_PATH: sourceRepo,
  };
}

function copyBootstrapFiles(sourceRepo, worktreeRoot, copyFiles, {
  includeFiles = [],
  allowUnignoredCopy = false,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const copied = [];
  const missing = [];
  const blocked = [];
  const seen = new Set();
  const resolvedSource = resolvePath(sourceRepo);
  const resolvedTarget = resolvePath(worktreeRoot);
  let realSourceRoot = resolvedSource;
  let realTargetRoot = resolvedTarget;
  try { realSourceRoot = realpathSync(resolvedSource); } catch { /* fallback */ }
  try { realTargetRoot = realpathSync(resolvedTarget); } catch { /* fallback */ }

  // Merge copy_files and .worktreeinclude; if a path appears in .worktreeinclude it ALWAYS keeps strictDualIgnore.
  const planByPath = new Map();
  for (const rel of (Array.isArray(copyFiles) ? copyFiles : [])) {
    const cleaned = String(rel || '').replaceAll('\\', '/').replace(/^\.\//, '');
    if (!cleaned || isAbsolute(cleaned) || cleaned.split('/').includes('..')) {
      throw new Error(`Invalid worktree copy_files path (must be relative inside repository): ${rel}`);
    }
    planByPath.set(cleaned, { cleaned, strictDualIgnore: false });
  }
  for (const rel of (Array.isArray(includeFiles) ? includeFiles : [])) {
    const cleaned = String(rel || '').replaceAll('\\', '/').replace(/^\/+/, '').replace(/^\.\//, '');
    if (!cleaned || cleaned.split('/').includes('..')) {
      blocked.push({ path: String(rel || ''), reason: 'invalid_path' });
      continue;
    }
    const prev = planByPath.get(cleaned);
    planByPath.set(cleaned, { cleaned, strictDualIgnore: true, fromCopy: Boolean(prev) });
  }

  for (const { cleaned, strictDualIgnore } of planByPath.values()) {
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    const src = resolve(resolvedSource, cleaned);
    const dst = resolve(resolvedTarget, cleaned);
    if (!withinPath(src, resolvedSource) || !withinPath(dst, resolvedTarget)) {
      if (strictDualIgnore) {
        blocked.push({ path: cleaned, reason: 'path_escape' });
        continue;
      }
      throw new Error(`Worktree copy_files path escapes repository boundary: ${cleaned}`);
    }
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (!stat) {
      missing.push(cleaned);
      continue;
    }
    // Symlink-escape guard: always resolve full realpath (catches both leaf and intermediate directory symlinks).
    let realSrc = '';
    try { realSrc = realpathSync(src); } catch { realSrc = ''; }
    if (!realSrc || !withinRealRoot(realSrc, realSourceRoot)) {
      blocked.push({ path: cleaned, reason: 'symlink_escape' });
      continue;
    }
    const realDstAncestor = deepestExistingRealpath(dst);
    if (!realDstAncestor || !withinRealRoot(realDstAncestor, realTargetRoot)) {
      blocked.push({ path: cleaned, reason: 'target_symlink_escape' });
      continue;
    }
    const resolvedStat = lstatSync(realSrc, { throwIfNoEntry: false });
    const isDir = Boolean(resolvedStat?.isDirectory());
    // Dual-side .gitignore secret guard:
    // - `.worktreeinclude` entries ALWAYS require gitignore in BOTH source and target worktree.
    // - `copy_files` entries that are gitignored in source must ALSO be gitignored in target unless allowUnignoredCopy.
    if (strictDualIgnore || !allowUnignoredCopy) {
      const ignoredInSource = isGitIgnored(resolvedSource, cleaned, env, { isDir });
      const ignoredInTarget = isGitIgnored(resolvedTarget, cleaned, env, { isDir });
      if (strictDualIgnore && (!ignoredInSource || !ignoredInTarget)) {
        blocked.push({ path: cleaned, reason: !ignoredInSource ? 'not_ignored_in_source' : 'not_ignored_in_target' });
        continue;
      }
      if (!strictDualIgnore && ignoredInSource && !ignoredInTarget) {
        blocked.push({ path: cleaned, reason: 'not_ignored_in_target' });
        continue;
      }
    }
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, {
      recursive: true,
      force: true,
      filter: (itemSrc) => {
        try {
          const realItem = realpathSync(itemSrc);
          if (!withinRealRoot(realItem, realSourceRoot)) {
            blocked.push({ path: `${cleaned}/${basename(itemSrc)}`, reason: 'nested_symlink_escape' });
            return false;
          }
          return true;
        } catch {
          blocked.push({ path: `${cleaned}/${basename(itemSrc)}`, reason: 'nested_symlink_escape' });
          return false;
        }
      },
    });
    copied.push(cleaned);
  }
  return { copied, missing, blocked };
}

function runHookCommands(commands, { cwd, env, timeoutMs }) {
  const steps = [];
  for (const command of commands) {
    const started = Date.now();
    const res = spawnSync(command, {
      cwd,
      env,
      shell: true,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const combined = `${res.stdout || ''}${res.stderr || ''}${res.error ? `\n${res.error.message}` : ''}`;
    const step = {
      command,
      exit_code: res.status,
      signal: res.signal || null,
      ok: !res.error && res.status === 0,
      duration_ms: Date.now() - started,
      output: boundOutput(combined),
    };
    steps.push(step);
    if (!step.ok) {
      return { ok: false, steps, failed_step: step };
    }
  }
  return { ok: true, steps, failed_step: null };
}

export function runWorktreeSetupHooks(sourceRepo, worktreeRoot, sessionId, { env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const portOffset = computePortOffset(sessionId);
  if (['1', 'true', 'yes'].includes(String(env.GEMPT_SKIP_WORKTREE_HOOKS ?? '').trim().toLowerCase())) {
    return { ok: true, skipped: true, source: null, config_path: null, port_offset: portOffset, copied_files: [], missing_files: [], blocked_files: [], steps: [], failed_step: null, error: null };
  }
  const config = discoverWorktreeHooks(sourceRepo);
  if (!config) {
    return { ok: true, skipped: false, source: null, config_path: null, port_offset: portOffset, copied_files: [], missing_files: [], blocked_files: [], steps: [], failed_step: null, error: null };
  }
  const { copied, missing, blocked } = copyBootstrapFiles(sourceRepo, worktreeRoot, config.copy_files, {
    includeFiles: config.include_files || [],
    allowUnignoredCopy: config.allow_unignored_copy === true,
    env,
  });
  const hookEnv = buildHookEnv(env, config.env, {
    sourceRepo: resolvePath(sourceRepo),
    worktreeRoot: resolvePath(worktreeRoot),
    sessionId,
    portOffset,
  });
  const ran = runHookCommands(config.setup, {
    cwd: resolvePath(worktreeRoot),
    env: hookEnv,
    timeoutMs: config.timeout_ms,
  });
  return {
    ok: ran.ok,
    skipped: false,
    source: config.source,
    config_path: config.config_path,
    port_offset: portOffset,
    copied_files: copied,
    missing_files: missing,
    blocked_files: blocked,
    steps: ran.steps,
    failed_step: ran.failed_step || null,
    error: ran.failed_step
      ? `Worktree setup hook failed (${config.source}): ${ran.failed_step.command} (exit ${ran.failed_step.exit_code ?? ran.failed_step.signal ?? 'error'})${ran.failed_step.output ? `\n${ran.failed_step.output}` : ''}`
      : null,
  };
}

export function runWorktreeTeardownHooks(sourceRepo, worktreeRoot, sessionId, { env = process.env } = /** @type {Record<string, any>} */ ({})) {
  const portOffset = computePortOffset(sessionId);
  if (['1', 'true', 'yes'].includes(String(env.GEMPT_SKIP_WORKTREE_HOOKS ?? '').trim().toLowerCase())) {
    return { ok: true, skipped: true, source: null, config_path: null, port_offset: portOffset, steps: [], failed_step: null, error: null };
  }
  let config;
  try {
    config = discoverWorktreeHooks(sourceRepo);
  } catch (error) {
    return { ok: false, skipped: false, source: null, config_path: null, port_offset: portOffset, steps: [], failed_step: null, error: error.message };
  }
  if (!config || !config.teardown.length) {
    return { ok: true, skipped: false, source: config?.source ?? null, config_path: config?.config_path ?? null, port_offset: portOffset, steps: [], failed_step: null, error: null };
  }
  const hookEnv = buildHookEnv(env, config.env, {
    sourceRepo: resolvePath(sourceRepo),
    worktreeRoot: resolvePath(worktreeRoot),
    sessionId,
    portOffset,
  });
  const ran = runHookCommands(config.teardown, {
    cwd: resolvePath(worktreeRoot),
    env: hookEnv,
    timeoutMs: config.timeout_ms,
  });
  return {
    ok: ran.ok,
    skipped: false,
    source: config.source,
    config_path: config.config_path,
    port_offset: portOffset,
    steps: ran.steps,
    failed_step: ran.failed_step || null,
    error: ran.failed_step ? `Worktree teardown hook failed (${config.source}): ${ran.failed_step.command}` : null,
  };
}
