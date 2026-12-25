import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { publishWorktree } from './publish-receipt.mjs';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { rm as rmAsync } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { listActiveRoster } from './runs.mjs';
import { resolveSessionsDir } from './config.mjs';
import { atomicJson, resolvePath, validateSessionId, withLockSync, withinPath } from './state.mjs';
import { computePortOffset, runWorktreeSetupHooks, runWorktreeTeardownHooks } from './worktree-hooks.mjs';
import { dedupeTouchedPaths } from './touched-paths.mjs';
export { canonicalizeTouchedPath, dedupeTouchedPaths } from './touched-paths.mjs';

const WORKTREE_META_FILE = 'gempt-meta.json';
const OID_RE = /^[0-9a-f]{7,64}$/i;

const sameOrWithin = (candidate, root) => {
  const fold = (p) => process.platform === 'win32' ? p.toLowerCase() : p;
  return withinPath(fold(candidate), fold(root));
};

export const samePath = (a, b) => relative(a, b) === '';

export function resolveExternalWorktreeSourceCwd(cwd) {
  try {
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    const resolvedCwd = resolvePath(cwd);
    if (!statSync(resolvedCwd).isDirectory()) return null;
    for (let root = resolvedCwd; ; root = dirname(root)) {
      const marker = join(root, '.git');
      const entry = lstatSync(marker, { throwIfNoEntry: false });
      if (entry) {
        if (!entry.isFile()) return null;
        const match = /^gitdir: ([^\r\n]+)$/.exec(readFileSync(marker, 'utf8').trimEnd());
        if (!match) return null;
        const gitDir = resolvePath(resolve(root, match[1]));
        const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trimEnd();
        if (!common) return null;
        const commonDir = resolvePath(resolve(gitDir, common));
        const adminRoot = join(commonDir, 'worktrees');
        if (!sameOrWithin(gitDir, adminRoot) || !relative(adminRoot, gitDir)
            || relative(join(dirname(commonDir), '.git'), commonDir) || !statSync(commonDir).isDirectory()) return null;
        // A copied .git file must not grant its directory access to someone else's workspace.
        const backlink = readFileSync(join(gitDir, 'gitdir'), 'utf8').trimEnd();
        if (!backlink || relative(resolvePath(resolve(gitDir, backlink)), marker)) return null;
        const mainRoot = dirname(commonDir);
        if (!statSync(mainRoot).isDirectory()) return null;
        // Keep the logical subdirectory even when it only exists on the linked branch.
        const mapped = resolvePath(join(mainRoot, relative(root, resolvedCwd)));
        return sameOrWithin(mapped, mainRoot) && relative(mapped, resolvedCwd) ? mapped : null;
      }
      if (dirname(root) === root) return null;
    }
  } catch {
    return null;
  }
}

const externalSources = new Map();

export function recordSourceCwd({ cwd, source_cwd }) {
  if (typeof source_cwd === 'string' && source_cwd.trim()) return source_cwd;
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  const key = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
  const now = performance.now();
  const hit = externalSources.get(key);
  if (hit && now < hit.expires) return hit.source;
  const source = resolveExternalWorktreeSourceCwd(cwd);
  externalSources.delete(key);
  if (externalSources.size >= 512) externalSources.delete(externalSources.keys().next().value);
  externalSources.set(key, { source, expires: now + 5000 });
  return source;
}

function inWorkspace(cwd, roots) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
  if (!roots) return true;
  const path = resolvePath(cwd);
  return roots.some((root) => sameOrWithin(path, root));
}

export function recordInWorkspace(record, roots) {
  return inWorkspace(record.cwd, roots) || inWorkspace(recordSourceCwd(record), roots);
}

export function workspaceFileRoots(record, roots, env = process.env) {
  const cwd = inWorkspace(record.cwd, null) ? resolvePath(record.cwd) : null;
  if (!roots) {
    if (!cwd) return [];
    const source = recordSourceCwd(record);
    return inWorkspace(source, null) ? [cwd, resolvePath(source)] : [cwd];
  }
  const allowed = [...roots];
  // Visibility may use persisted or cached metadata. External file links need current Git ownership.
  if (record.worktree_path) {
    if (!inWorkspace(record.worktree_path, null) || !inWorkspace(record.source_cwd, roots)) return allowed;
    const tree = resolvePath(record.worktree_path);
    const managed = worktreesRoot(env);
    if ((sameOrWithin(tree, managed) && !samePath(tree, managed))
        || inWorkspace(resolveExternalWorktreeSourceCwd(tree), roots)) allowed.push(tree);
    // The tree already covers its cwd and must never grant access to a sibling cwd.
  } else if (cwd && !inWorkspace(cwd, roots) && inWorkspace(resolveExternalWorktreeSourceCwd(cwd), roots)) {
    allowed.push(cwd);
  }
  return allowed;
}

function realUserHomedir() {
  try {
    const infoHome = userInfo().homedir;
    if (typeof infoHome === 'string' && infoHome.trim()) return infoHome;
  } catch { /* Fallback when userInfo() is unavailable (e.g. minimal container). */ }
  return homedir();
}

export function worktreesRoot(env = process.env) {
  const override = env.GEMPT_WORKTREES_DIR?.trim();
  const base = process.platform === 'win32' ? env.LOCALAPPDATA || tmpdir() : join(realUserHomedir(), '.cache');
  return resolvePath(override || join(base, 'gempt-worktrees'));
}

function git(cwd, args, env = process.env, timeout = 30_000, input = undefined, extraGitEnv = null) {
  const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)));
  const gitEnv = extraGitEnv ? { ...cleanEnv, ...extraGitEnv } : cleanEnv;
  const result = spawnSync('git', ['-C', cwd, '--no-optional-locks', '-c', 'core.fsmonitor=false',
    '-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, ...args], {
    encoding: 'utf8', env: gitEnv, timeout, input, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function gitPath(cwd, flag, env) {
  const result = git(cwd, ['rev-parse', '--path-format=absolute', flag], env);
  return result.status === 0 && result.stdout.trim() ? resolvePath(result.stdout.trim()) : null;
}

function worktreeMetaPath(worktreeRoot, env) {
  const gitDir = gitPath(worktreeRoot, '--git-dir', env);
  return gitDir ? join(gitDir, WORKTREE_META_FILE) : null;
}

export function readWorktreeMeta(worktreeRoot, env = process.env) {
  const metaPath = worktreeMetaPath(worktreeRoot, env);
  if (!metaPath) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeWorktreeMeta(worktreeRoot, meta, env = process.env) {
  const metaPath = worktreeMetaPath(worktreeRoot, env);
  if (!metaPath) return;
  try { atomicJson(metaPath, meta); } catch { /* Non-fatal if git admin dir is read-only. */ }
}

function resolveWorktreeBaseOid(worktreeRoot, sourceCwd, env, explicitBaseOid = null) {
  if (typeof explicitBaseOid === 'string' && OID_RE.test(explicitBaseOid.trim())) {
    const verify = git(worktreeRoot, ['rev-parse', '--verify', `${explicitBaseOid.trim()}^{commit}`], env);
    if (verify.status === 0 && verify.stdout.trim()) return verify.stdout.trim();
  }
  const meta = readWorktreeMeta(worktreeRoot, env);
  if (typeof meta?.base_oid === 'string' && OID_RE.test(meta.base_oid)) {
    const verify = git(worktreeRoot, ['rev-parse', '--verify', `${meta.base_oid}^{commit}`], env);
    if (verify.status === 0 && verify.stdout.trim()) return verify.stdout.trim();
  }
  if (sourceCwd) {
    const sourceHead = git(sourceCwd, ['rev-parse', '--verify', 'HEAD'], env);
    if (sourceHead.status === 0 && sourceHead.stdout.trim()) {
      const mergeBase = git(worktreeRoot, ['merge-base', 'HEAD', sourceHead.stdout.trim()], env);
      if (mergeBase.status === 0 && mergeBase.stdout.trim()) return mergeBase.stdout.trim();
    }
  }
  const head = git(worktreeRoot, ['rev-parse', '--verify', 'HEAD'], env);
  if (head.status !== 0 || !head.stdout.trim()) {
    throw new Error(`Failed to resolve share worktree base revision: ${(head.stderr || head.stdout).trim()}`);
  }
  return head.stdout.trim();
}

function normalizeSelectedFiles(files) {
  if (!Array.isArray(files) || !files.length) return null;
  const normalized = [];
  const seen = new Set();
  for (const raw of files) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!cleaned || isAbsolute(cleaned) || cleaned.split('/').includes('..')) {
      throw new Error(`Invalid relative file path in worktree selection: ${raw}`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      normalized.push(cleaned);
    }
  }
  return normalized.length ? normalized : null;
}

function listUntrackedPaths(root, env) {
  const status = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env);
  if (status.status !== 0) throw new Error(`Failed to inspect share worktree: ${(status.stderr || status.stdout).trim()}`);
  const untracked = [];
  const entries = status.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code.includes('R') || code.includes('C')) i++;
    if (code === '??' && file) untracked.push(file);
  }
  return untracked;
}

export function diffUntrackedFiles(worktreeRoot, untrackedFiles, env = process.env) {
  if (!Array.isArray(untrackedFiles) || !untrackedFiles.length) return '';
  const emptyTreeRes = git(worktreeRoot, ['hash-object', '-t', 'tree', '--stdin'], env, 10_000, '');
  if (emptyTreeRes.status !== 0 || !emptyTreeRes.stdout.trim()) {
    throw new Error(`Failed to compute empty Git tree OID: ${(emptyTreeRes.stderr || emptyTreeRes.stdout).trim()}`);
  }
  const emptyTree = emptyTreeRes.stdout.trim();
  const tempIndex = join(tmpdir(), `gempt-wt-untracked-${randomUUID()}`);
  const extraGitEnv = { GIT_INDEX_FILE: tempIndex };
  try {
    const add = git(worktreeRoot, ['add', '-f', '--', ...untrackedFiles], env, 30_000, undefined, extraGitEnv);
    if (add.status !== 0) {
      throw new Error(`Failed to stage untracked file(s) for diff: ${(add.stderr || add.stdout).trim()}`);
    }
    const diff = git(worktreeRoot, ['diff', '--binary', '--cached', emptyTree, '--', ...untrackedFiles], env, 30_000, undefined, extraGitEnv);
    if (diff.status !== 0) {
      throw new Error(`Failed to diff untracked file(s): ${(diff.stderr || diff.stdout).trim()}`);
    }
    return diff.stdout;
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

export function assertShareWorktree(sourceCwd, path, env = process.env) {
  const root = worktreesRoot(env);
  const target = resolvePath(path);
  const sourceCommon = gitPath(sourceCwd, '--git-common-dir', env);
  const gitDir = gitPath(target, '--git-dir', env);
  if (target === root || !withinPath(target, root) || !sourceCommon || !gitDir
      || gitDir === join(sourceCommon, 'worktrees') || !withinPath(gitDir, join(sourceCommon, 'worktrees'))
      || gitPath(target, '--git-common-dir', env) !== sourceCommon
      || gitPath(target, '--show-toplevel', env) !== target) {
    throw new Error(`Worktree does not belong to the requested Git repository: ${path}`);
  }
  return target;
}

export function ensureShareWorktree(cwd, sessionId, env = process.env) {
  // The run dispatcher has a single isolated-workspace allocation path.
  // Swarm marks an independent clone here while keeping normal resumable
  // worktree metadata in run and session records.
  if (env.GEMPT_SWARM_WORKSPACE_MODE === 'branch') return ensureBranchWorkspace(cwd, sessionId, env);
  const sid = validateSessionId(sessionId);
  const sourceCwd = resolvePath(cwd);
  if (!statSync(sourceCwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`\`cwd\` does not exist or is not a directory: ${sourceCwd}`);
  }
  const repoRoot = gitPath(sourceCwd, '--show-toplevel', env);
  if (!repoRoot) throw new Error(`workspace='share' requires a Git repository: ${sourceCwd}`);
  const root = worktreesRoot(env);
  mkdirSync(root, { recursive: true });
  const worktreeRoot = join(root, sid);
  const existing = lstatSync(worktreeRoot, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('Invalid worktree target path.');
  let baseOid = null;
  let hookSummary = null;
  if (!existing) {
    const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD'], env);
    if (head.status !== 0 || !head.stdout.trim()) {
      throw new Error(`Failed to resolve source repository HEAD: ${(head.stderr || head.stdout).trim()}`);
    }
    baseOid = head.stdout.trim();
    const add = git(repoRoot, ['worktree', 'add', '--detach', worktreeRoot, baseOid], env, 60_000);
    if (add.status !== 0) throw new Error(`Failed to create isolated git worktree: ${(add.stderr || add.stdout).trim()}`);
    try {
      assertShareWorktree(repoRoot, worktreeRoot, env);
      const portOffset = computePortOffset(sid);
      const hookResult = runWorktreeSetupHooks(repoRoot, worktreeRoot, sid, { env });
      if (!hookResult.ok) {
        throw new Error(hookResult.error || 'Worktree setup hook failed.');
      }
      if (hookResult.source) hookSummary = hookResult;
      writeWorktreeMeta(worktreeRoot, {
        base_oid: baseOid,
        session_id: sid,
        source_repo: repoRoot,
        port_offset: portOffset,
        created_at: new Date().toISOString(),
        ...(hookSummary ? { hooks: hookSummary } : {}),
      }, env);
    } catch (error) {
      // Never leave partial broken worktree state silently on bootstrap failure.
      try { git(repoRoot, ['worktree', 'remove', '--force', worktreeRoot], env, 30_000); } catch { /* ignore */ }
      try { rmSync(worktreeRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      pruneWorktreeMetadata(repoRoot, env);
      throw error;
    }
  } else {
    assertShareWorktree(repoRoot, worktreeRoot, env);
    const meta = readWorktreeMeta(worktreeRoot, env);
    if (typeof meta?.base_oid === 'string' && OID_RE.test(meta.base_oid)) {
      baseOid = meta.base_oid;
      hookSummary = meta.hooks || null;
    } else {
      baseOid = resolveWorktreeBaseOid(worktreeRoot, repoRoot, env);
      writeWorktreeMeta(worktreeRoot, {
        base_oid: baseOid,
        session_id: sid,
        source_repo: repoRoot,
        port_offset: computePortOffset(sid),
        created_at: new Date().toISOString(),
      }, env);
    }
  }
  const sourceStatus = git(repoRoot, ['status', '--porcelain', '--untracked-files=all'], env);
  if (sourceStatus.status !== 0) throw new Error(`Failed to inspect source Git status: ${(sourceStatus.stderr || sourceStatus.stdout).trim()}`);
  const dirtyCount = sourceStatus.stdout.split(/\r?\n/).filter(Boolean).length;
  const subdir = withinPath(sourceCwd, repoRoot) ? relative(repoRoot, sourceCwd) : '';
  const worktreeCwd = resolvePath(join(worktreeRoot, subdir));
  return {
    worktree_root: worktreeRoot,
    worktree_base_oid: baseOid,
    cwd: withinPath(worktreeCwd, worktreeRoot) && statSync(worktreeCwd, { throwIfNoEntry: false })?.isDirectory() ? worktreeCwd : worktreeRoot,
    source_repo: repoRoot,
    source_cwd: sourceCwd,
    ...(hookSummary ? { hooks: hookSummary } : {}),
    ...(dirtyCount ? { dirty_source_warning: `${dirtyCount} dirty source file(s); share checks out committed HEAD without uncommitted edits.` } : {}),
  };
}

function shareWorktreeRoot(worktreePath, sourceCwd, env) {
  const source = resolvePath(sourceCwd);
  const root = gitPath(worktreePath, '--show-toplevel', env);
  if (!root) throw new Error(`Share worktree is not a Git repository: ${worktreePath}`);
  return assertShareWorktree(source, root, env);
}

function ownedPathMatches(file, pattern) {
  let value = file.replaceAll('\\', '/').replace(/^\.\//, '');
  let rule = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rule || rule === '.') return false;
  if (rule.includes('*') || rule.includes('?') || rule.includes('[')) {
    let expression = '';
    for (let index = 0; index < rule.length; index++) {
      const char = rule[index];
      if (char === '*' && rule[index + 1] === '*') {
        index++;
        if (rule[index + 1] === '/') { expression += '(?:.*/)?'; index++; }
        else expression += '.*';
      } else if (char === '*') expression += '[^/]*';
      else if (char === '?') expression += '[^/]';
      else expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    try { return new RegExp(`^${expression}(?:/.*)?$`).test(value); } catch { return false; }
  }
  return value === rule || value.startsWith(`${rule}/`);
}

function dirtyPaths(root, env) {
  const untracked = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env);
  if (untracked.status !== 0) throw new Error(`Failed to inspect worktree status: ${(untracked.stderr || untracked.stdout).trim()}`);
  const files = new Set();
  const entries = untracked.stdout.split('\0').filter(Boolean);
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const status = entry.slice(0, 2), file = entry.slice(3);
    let origFile = null;
    if (status.includes('R') || status.includes('C')) {
      origFile = entries[index + 1] || null;
      index++;
    }
    if (status !== '!!') {
      if (file) files.add(file);
      if (origFile && status.includes('R')) files.add(origFile);
    }
  }
  return files;
}

function dirtyFingerprint(root, file) {
  const stat = lstatSync(join(root, file), { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : 'missing';
}

export function captureDirtyBaseline(cwd, env = process.env) {
  const root = gitPath(cwd, '--show-toplevel', env);
  if (!root) throw new Error(`Owned-path check requires a Git worktree: ${cwd}`);
  return Object.fromEntries([...dirtyPaths(root, env)].map((file) => [file, dirtyFingerprint(root, file)]));
}

export function ownedPathSettings(args, prior, cwd, env) {
  const paths = args.owned_paths ?? prior?.owned_paths;
  const baseRef = args.owned_base_ref ?? prior?.owned_base_ref;
  return {
    ...(paths ? { owned_paths: paths } : {}),
    ...(baseRef ? { owned_base_ref: baseRef } : {}),
    ...(paths?.length ? { owned_paths_baseline: captureDirtyBaseline(cwd, env) } : {}),
  };
}

export function checkOwnedPaths(worktreeDir, ownedPaths, baseRefOrOptions, env = process.env, extraOptions = /** @type {Record<string, any>} */ ({})) {
  let baseRef = baseRefOrOptions;
  let resolvedEnv = env;
  let options = extraOptions || {};
  if (baseRefOrOptions && typeof baseRefOrOptions === 'object' && !Array.isArray(baseRefOrOptions)) {
    options = baseRefOrOptions;
    baseRef = options.baseRef;
    resolvedEnv = options.env ?? process.env;
  }
  const { baseline = null, workspaceMode, touchedFiles } = options;
  const patterns = Array.isArray(ownedPaths) ? ownedPaths.filter((path) => typeof path === 'string' && path.trim()) : [];
  if (!patterns.length) return { ok: true, violations: [] };
  const root = gitPath(worktreeDir, '--show-toplevel', resolvedEnv);
  if (!root) throw new Error(`Owned-path check requires a Git worktree: ${worktreeDir}`);
  if (workspaceMode === 'inherit' && Array.isArray(touchedFiles)) {
    const scopedFiles = new Set(dedupeTouchedPaths(touchedFiles, { cwd: worktreeDir, repoRoot: root }));
    const violations = [...scopedFiles]
      .filter((file) => !patterns.some((pattern) => ownedPathMatches(file, pattern)))
      .sort();
    return { ok: violations.length === 0, violations, scope: 'touched_files' };
  }
  const changed = git(root, ['diff', '--no-renames', '--name-only', '-z', ...(baseRef ? [baseRef] : []), '--'], resolvedEnv);
  if (changed.status !== 0) throw new Error(`Failed to inspect changed paths: ${(changed.stderr || changed.stdout).trim()}`);
  const files = dirtyPaths(root, resolvedEnv);
  for (const file of changed.stdout.split('\0')) if (file) files.add(file);
  if (baseline) {
    for (const file of files) {
      if (Object.hasOwn(baseline, file) && baseline[file] === dirtyFingerprint(root, file)) files.delete(file);
    }
    for (const file of Object.keys(baseline)) {
      if (!files.has(file) && baseline[file] !== dirtyFingerprint(root, file)) files.add(file);
    }
  }
  const violations = [...files].filter((file) => !patterns.some((pattern) => ownedPathMatches(file, pattern))).sort();
  return { ok: violations.length === 0, violations };
}

export function diffShareWorktree(worktreePath, sourceCwd, envOrOptions = process.env, extraOptions = /** @type {Record<string, any>} */ ({})) {
  let env = envOrOptions || process.env;
  let options = extraOptions || {};
  if (extraOptions && Object.keys(extraOptions).length === 0 && envOrOptions && typeof envOrOptions === 'object'
      && ('files' in envOrOptions || 'includeUntrackedPatch' in envOrOptions || 'baseOid' in envOrOptions || 'env' in envOrOptions)
      && !('PATH' in envOrOptions) && !('Path' in envOrOptions)) {
    options = envOrOptions;
    env = options.env || process.env;
  }
  const root = shareWorktreeRoot(worktreePath, sourceCwd, env);
  const baseOid = resolveWorktreeBaseOid(root, sourceCwd, env, options.baseOid);
  const selectedFiles = normalizeSelectedFiles(options.files);
  const pathArgs = selectedFiles ? ['--', ...selectedFiles] : ['--'];
  const diff = git(root, ['diff', '--binary', ...(options.publish ? ['--no-renames', '--no-ext-diff', '--no-textconv'] : []), baseOid, ...pathArgs], env);
  if (diff.status !== 0) throw new Error(`Failed to diff share worktree: ${(diff.stderr || diff.stdout).trim()}`);
  const stat = git(root, ['diff', '--stat', baseOid, ...pathArgs], env);
  if (stat.status !== 0) throw new Error(`Failed to stat share worktree: ${(stat.stderr || stat.stdout).trim()}`);
  const allUntracked = listUntrackedPaths(root, env);
  const selectedSet = selectedFiles ? new Set(selectedFiles) : null;
  const untrackedFiles = selectedSet ? allUntracked.filter((file) => selectedSet.has(file)) : allUntracked;
  const headRes = git(root, ['rev-parse', '--verify', 'HEAD'], env);
  const headOid = headRes.status === 0 ? headRes.stdout.trim() : baseOid;
  const aheadRes = git(root, ['rev-list', '--count', `${baseOid}..HEAD`], env);
  const commitsAhead = aheadRes.status === 0 ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;
  const untrackedDiff = options.includeUntrackedPatch && untrackedFiles.length
    ? diffUntrackedFiles(root, untrackedFiles, env)
    : undefined;
  return {
    diff: diff.stdout,
    stat: stat.stdout,
    untracked_files: untrackedFiles,
    base_oid: baseOid,
    head_oid: headOid,
    commits_ahead: commitsAhead,
    ...(untrackedDiff !== undefined ? { untracked_diff: untrackedDiff } : {}),
  };
}

export function exportShareWorktreeAsBranch(worktreePath, branchName, {
  sourceCwd = null,
  baseOid = null,
  includeUntracked = true,
  force = false,
  snapshot = null,
  checkOnly = false,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  if (typeof branchName !== 'string' || !branchName.trim()) {
    throw new Error('Branch name is required to export a share worktree.');
  }
  const cleanBranch = branchName.trim();
  const resolvedSource = sourceCwd
    ? resolvePath(sourceCwd)
    : (resolveExternalWorktreeSourceCwd(worktreePath) || dirname(worktreeCommonDir(worktreePath, env) || ''));
  if (!resolvedSource) {
    throw new Error(`Unable to determine source repository for worktree: ${worktreePath}`);
  }
  const root = shareWorktreeRoot(worktreePath, resolvedSource, env);
  const source = gitPath(resolvedSource, '--show-toplevel', env);
  if (!source) throw new Error(`Share worktree source is not a Git repository: ${resolvedSource}`);

  const refCheck = git(source, ['check-ref-format', '--branch', cleanBranch], env);
  if (refCheck.status !== 0) {
    throw new Error(`Invalid Git branch name: ${cleanBranch}`);
  }
  const existingBranch = git(source, ['show-ref', '--verify', '--quiet', `refs/heads/${cleanBranch}`], env);
  if (existingBranch.status === 0 && !force) {
    throw new Error(`Branch '${cleanBranch}' already exists in source repository.`);
  }

  const resolvedBase = resolveWorktreeBaseOid(root, source, env, baseOid);
  const headRes = git(root, ['rev-parse', '--verify', 'HEAD'], env);
  if (headRes.status !== 0 || !headRes.stdout.trim()) {
    throw new Error(`Failed to resolve worktree HEAD: ${(headRes.stderr || headRes.stdout).trim()}`);
  }
  const headOid = snapshot?.head_oid || headRes.stdout.trim();
  const status = git(root, ['status', '--porcelain=v1', '-z', ...(includeUntracked ? ['--untracked-files=all'] : ['--untracked-files=no'])], env);
  if (status.status !== 0) {
    throw new Error(`Failed to inspect worktree status: ${(status.stderr || status.stdout).trim()}`);
  }
  const hasWorkingChanges = snapshot ? snapshot.dirty : status.stdout.length > 0;
  if (!hasWorkingChanges && headOid === resolvedBase) {
    return {
      ok: true,
      checked: true,
      applied: false,
      changed: false,
      branch: cleanBranch,
      base_oid: resolvedBase,
      commit_oid: headOid,
      source_repo: source,
      worktree: root,
    };
  }
  if (checkOnly) {
    return {
      ok: true,
      checked: true,
      applied: false,
      changed: true,
      branch: cleanBranch,
      base_oid: resolvedBase,
      commit_oid: headOid,
      source_repo: source,
      worktree: root,
    };
  }

  let targetOid = headOid;
  if (hasWorkingChanges) {
    const tempIndex = join(tmpdir(), `gempt-wt-export-${randomUUID()}`);
    const extraGitEnv = { GIT_INDEX_FILE: tempIndex };
    try {
      const readTree = git(root, ['read-tree', snapshot ? resolvedBase : headOid], env, 30_000, undefined, extraGitEnv);
      if (readTree.status !== 0) {
        throw new Error(`Failed to read worktree HEAD tree: ${(readTree.stderr || readTree.stdout).trim()}`);
      }
      const add = snapshot
        ? (snapshot.patchText ? git(root, ['apply', '--cached', '-'], env, 30_000, snapshot.patchText, extraGitEnv) : readTree)
        : git(root, ['add', includeUntracked ? '-A' : '-u'], env, 30_000, undefined, extraGitEnv);
      if (add.status !== 0) {
        throw new Error(`Failed to stage worktree changes for branch export: ${(add.stderr || add.stdout).trim()}`);
      }
      const treeRes = git(root, ['write-tree'], env, 30_000, undefined, extraGitEnv);
      if (treeRes.status !== 0 || !treeRes.stdout.trim()) {
        throw new Error(`Failed to write worktree export tree: ${(treeRes.stderr || treeRes.stdout).trim()}`);
      }
      const commitRes = git(root, [
        '-c', 'user.name=GemPT',
        '-c', 'user.email=worktree@gempt.local',
        '-c', 'commit.gpgsign=false',
        'commit-tree', treeRes.stdout.trim(),
        '-p', headOid,
        '-m', `GemPT worktree export (${basename(root)})`,
      ], env);
      if (commitRes.status !== 0 || !commitRes.stdout.trim()) {
        throw new Error(`Failed to create worktree export commit: ${(commitRes.stderr || commitRes.stdout).trim()}`);
      }
      targetOid = commitRes.stdout.trim();
    } finally {
      rmSync(tempIndex, { force: true });
    }
  }

  const branchArgs = force ? ['branch', '-f', cleanBranch, targetOid] : ['branch', cleanBranch, targetOid];
  const created = git(source, branchArgs, env);
  if (created.status !== 0) {
    throw new Error(`Failed to create branch '${cleanBranch}': ${(created.stderr || created.stdout).trim()}`);
  }
  return {
    ok: true,
    checked: true,
    applied: true,
    changed: true,
    branch: cleanBranch,
    base_oid: resolvedBase,
    commit_oid: targetOid,
    source_repo: source,
    worktree: root,
  };
}

export function applyShareWorktree(worktreePath, sourceCwd, options = /** @type {Record<string, any>} */ ({})) {
  const { checkOnly = false, includeUntracked = false, threeWay = false, files, exportBranch,
    baseOid, forceBranch = false, env = process.env } = options;
  const root = shareWorktreeRoot(worktreePath, sourceCwd, env);
  const source = gitPath(sourceCwd, '--show-toplevel', env);
  if (!source) throw new Error(`Share worktree source is not a Git repository: ${sourceCwd}`);
  const branch = typeof exportBranch === 'string' && exportBranch.trim();
  const selectedFiles = branch ? null : normalizeSelectedFiles(files);
  const head = () => {
    const current = git(source, ['rev-parse', '--verify', 'HEAD'], env);
    if (current.status !== 0) throw new Error('Cannot resolve publish target HEAD.');
    return current.stdout.trim();
  };
  const prepare = () => {
    const preview = diffShareWorktree(root, source, env, { files: selectedFiles, baseOid, publish: true });
    const untracked = preview.untracked_files;
    if (untracked.length && !includeUntracked && !branch) {
      throw new Error(`Cannot apply share worktree with ${untracked.length} untracked file(s); add them to Git first: ${untracked.slice(0, 5).join(', ')}`);
    }
    const patchText = preview.diff + (includeUntracked ? diffUntrackedFiles(root, untracked, env) : '');
    const stats = patchText ? git(source, ['apply', '--numstat', '-z', '-'], env, 30_000, patchText) : null;
    if (stats && stats.status !== 0) throw new Error(`Cannot enumerate publish patch: ${stats.stderr}`);
    const paths = (stats?.stdout || '').split('\0').filter(Boolean).map((line) => line.split('\t').slice(2).join('\t'));
    const dirty = branch && (includeUntracked && untracked.length || git(root, ['diff', '--quiet', 'HEAD'], env).status !== 0);
    return { patchText, source, files: [...new Set(paths)].sort(), dirty, base_oid: preview.base_oid, head_oid: preview.head_oid,
      hash: createHash('sha256').update(patchText).digest('hex'), destructive: /^(deleted file mode |old mode |@@ -\d+(?:,\d+)? \+0,0 @@)/m.test(patchText) };
  };
  const apply = (snapshot) => branch ? exportShareWorktreeAsBranch(root, branch, {
    sourceCwd, baseOid: snapshot.base_oid, includeUntracked, force: forceBranch, checkOnly, env, snapshot,
  }) : applyPatch(source, snapshot.patchText, { checkOnly, threeWay, selectedFiles, env });
  return publishWorktree(root, resolvePath(sourceCwd), options, prepare, apply, head);
}

function applyPatch(source, patchText, { checkOnly, threeWay, selectedFiles, env }) {
  if (!patchText.trim()) return { ok: true, checked: true, applied: false, changed: false };
  const checked = git(source, ['apply', '--check', '-'], env, 30_000, patchText);
  if (checked.status === 0) {
    if (!checkOnly) {
      const applied = git(source, ['apply', '-'], env, 30_000, patchText);
      if (applied.status !== 0) {
        throw new Error(`Share worktree changes could not be applied; resolve source conflicts and retry. ${(applied.stderr || applied.stdout).trim()}`);
      }
    }
    return {
      ok: true,
      checked: true,
      applied: !checkOnly,
      changed: true,
      ...(selectedFiles ? { files: selectedFiles } : {}),
    };
  }

  if (!threeWay) {
    throw new Error(`Share worktree changes conflict with the source working tree; no changes applied. ${(checked.stderr || checked.stdout).trim()}`);
  }

  const temporary = { GIT_INDEX_FILE: join(tmpdir(), `gempt-merge-${randomUUID()}`) };
  let mergedPatch;
  try {
    const head = git(source, ['rev-parse', '--verify', 'HEAD'], env);
    if (head.status === 0) {
      const seeded = git(source, ['read-tree', 'HEAD'], env, 30_000, undefined, temporary);
      if (seeded.status !== 0) throw new Error(seeded.stderr);
    } else {
      const original = git(source, ['write-tree'], env);
      if (original.status !== 0) throw new Error(original.stderr);
      const seeded = git(source, ['read-tree', original.stdout.trim()], env, 30_000, undefined, temporary);
      if (seeded.status !== 0) throw new Error(seeded.stderr);
    }
    const updated = git(source, ['add', '-u'], env, 30_000, undefined, temporary);
    if (updated.status !== 0) throw new Error(updated.stderr);
    const baseTreeRes = git(source, ['write-tree'], env, 30_000, undefined, temporary);
    if (baseTreeRes.status !== 0) throw new Error(baseTreeRes.stderr);
    const baseTree = baseTreeRes.stdout.trim();
    const merged = git(source, ['apply', '--cached', '--3way', '-'], env, 30_000, patchText, temporary);
    if (merged.status !== 0) throw new Error(merged.stderr || merged.stdout);
    const delta = git(source, ['diff', '--binary', '--cached', '--no-renames', baseTree], env, 30_000, undefined, temporary);
    if (delta.status !== 0) throw new Error(delta.stderr);
    mergedPatch = delta.stdout;
  } catch (error) {
    if (checkOnly) {
      throw new Error(`Share worktree changes conflict with the source working tree even with 3-way merge; no changes applied. ${error.message}`);
    }
    throw Object.assign(new Error(`Share worktree 3-way merge reported conflicts. ${error.message}`), {
      conflict_cleaned: true, cleanup_error: null,
    });
  } finally {
    try {
      rmSync(temporary.GIT_INDEX_FILE, { force: true });
      rmSync(`${temporary.GIT_INDEX_FILE}.lock`, { force: true });
    } catch (error) {
      throw Object.assign(new Error(`3-way merge index cleanup failed: ${error.message}`), {
        conflict_cleaned: false, cleanup_error: error.message,
      });
    }
  }
  if (mergedPatch) {
    const applyArgs = checkOnly ? ['apply', '--check', '-'] : ['apply', '-'];
    const applied = git(source, applyArgs, env, 30_000, mergedPatch);
    if (applied.status !== 0) {
      if (checkOnly) {
        throw new Error(`Share worktree changes conflict with the source working tree even with 3-way merge; no changes applied. ${(applied.stderr || applied.stdout).trim()}`);
      }
      throw Object.assign(new Error(`3-way merge conflict: ${applied.stderr || applied.stdout}`), {
        conflict_cleaned: true, cleanup_error: null,
      });
    }
  }
  return {
    ok: true,
    checked: true,
    applied: !checkOnly,
    changed: true,
    three_way: true,
    ...(selectedFiles ? { files: selectedFiles } : {}),
  };
}

export function syncPrunedWorktreeSessions(sourceRepo, worktreeRoot, sessionsDir) {
  const updated = [];
  if (!sessionsDir) return updated;
  const repoRoot = resolvePath(sourceRepo);
  const target = resolvePath(worktreeRoot);
  let entries;
  try {
    entries = readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return updated;
    throw error;
  }
  const nowIso = new Date().toISOString();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = join(sessionsDir, entry.name);
    let session;
    try {
      session = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!session || typeof session !== 'object' || Array.isArray(session)) continue;
    const wtPath = typeof session.worktree_path === 'string' && session.worktree_path.trim()
      ? resolvePath(session.worktree_path) : '';
    const cwdPath = typeof session.cwd === 'string' && session.cwd.trim()
      ? resolvePath(session.cwd) : '';
    const refsWorktree = (wtPath && sameOrWithin(wtPath, target)) || (cwdPath && sameOrWithin(cwdPath, target));
    if (!refsWorktree) continue;
    let fallbackCwd = repoRoot;
    if (typeof session.source_cwd === 'string' && session.source_cwd.trim()) {
      const src = resolvePath(session.source_cwd);
      if (sameOrWithin(src, repoRoot) && statSync(src, { throwIfNoEntry: false })?.isDirectory()) {
        fallbackCwd = src;
      }
    } else if (cwdPath && sameOrWithin(cwdPath, target)) {
      const subdir = relative(target, cwdPath);
      const mapped = resolvePath(join(repoRoot, subdir));
      if (sameOrWithin(mapped, repoRoot) && statSync(mapped, { throwIfNoEntry: false })?.isDirectory()) {
        fallbackCwd = mapped;
      }
    }
    atomicJson(file, {
      ...session,
      cwd: fallbackCwd,
      worktree_path: null,
      worktree_pruned_at: nowIso,
      pruned_worktree_path: session.worktree_path || target,
      updated_at: nowIso,
    });
    updated.push(session.session_id || entry.name.slice(0, -5));
  }
  return updated;
}

export function removeShareWorktree(sourceRepo, worktreeRoot, env = process.env, { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  if (!lstatSync(worktreeRoot, { throwIfNoEntry: false })?.isDirectory()) return false;
  const target = resolvePath(worktreeRoot);
  if (target === root || !withinPath(target, root)) return false;
  assertShareWorktree(sourceRepo, target, env);
  const source = resolvePath(sourceRepo);
  const status = git(target, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], env);
  const head = git(target, ['rev-parse', 'HEAD'], env);
  if (status.status !== 0 || status.stdout || head.status !== 0
      || git(source, ['merge-base', '--is-ancestor', head.stdout.trim(), 'HEAD'], env).status !== 0) return false;
  const repoRoot = gitPath(source, '--show-toplevel', env) || source;
  runWorktreeTeardownHooks(repoRoot, target, basename(target), { env });
  const removed = git(source, ['worktree', 'remove', target], env).status === 0;
  if (removed) {
    syncPrunedWorktreeSessions(repoRoot, target, sessionsDir ?? resolveSessionsDir(env.GEMPT_SESSIONS_DIR));
  }
  return removed;
}

export function parseClassicMergeTreeConflicts(stdout) {
  const conflicts = new Set();
  const lines = String(stdout || '').split(/\r?\n/);
  let currentFile = null;
  let headerKind = '';
  let ourOid = '';
  let theirOid = '';
  let inConflictHeader = false;
  for (const line of lines) {
    const headerMatch = /^(changed in both|added in both|removed in local|removed in remote)\b/.exec(line);
    if (headerMatch) {
      inConflictHeader = true;
      headerKind = headerMatch[1];
      currentFile = null;
      ourOid = '';
      theirOid = '';
      continue;
    }
    if (inConflictHeader) {
      const stageMatch = /^\s+(base|our|their)\s+\d+\s+([0-9a-f]+)\s+(.+)$/.exec(line);
      if (stageMatch) {
        const [, side, oid, path] = stageMatch;
        currentFile = path.trim();
        if (side === 'our') ourOid = oid;
        if (side === 'their') theirOid = oid;
        // Delete/modify conflicts never emit <<<<<<< markers in classic merge-tree.
        if (headerKind === 'removed in local' || headerKind === 'removed in remote') {
          conflicts.add(currentFile);
        } else if (headerKind === 'added in both' && ourOid && theirOid && ourOid !== theirOid) {
          conflicts.add(currentFile);
        }
        continue;
      }
      if (/^Binary files\b.*\bdiffer$/.test(line) && currentFile) {
        conflicts.add(currentFile);
        continue;
      }
    }
    if (inConflictHeader && currentFile && (line.startsWith('+<<<<<<<') || line.startsWith('<<<<<<<'))) {
      conflicts.add(currentFile);
      continue;
    }
    if (line && !line.startsWith(' ') && !line.startsWith('+') && !line.startsWith('-') && !line.startsWith('@')) {
      inConflictHeader = false;
      headerKind = '';
      currentFile = null;
      ourOid = '';
      theirOid = '';
    }
  }
  return [...conflicts].sort();
}

export function parseWriteTreeConflicts(stdout) {
  const conflicts = new Set();
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const stageMatch = /^\d+\s+[0-9a-f]+\s+[123]\t(.+)$/.exec(line);
    if (stageMatch?.[1]) {
      conflicts.add(stageMatch[1].trim());
      continue;
    }
    const msgMatch = /^CONFLICT\s*\([^)]*\):.*?\bin\s+(.+)$/.exec(line);
    if (msgMatch?.[1]) conflicts.add(msgMatch[1].trim());
  }
  return [...conflicts].sort();
}

function snapshotTreeWithTempIndex(repoDir, { includeUntracked = true, env = process.env } = {}) {
  const tempIndex = join(tmpdir(), `gempt-predict-idx-${randomUUID()}`);
  const extraEnv = { GIT_INDEX_FILE: tempIndex };
  try {
    // Seed from existing index if present so staged newly-added files survive when includeUntracked=false.
    const realGitDir = gitPath(repoDir, '--git-dir', env);
    const realIndex = realGitDir ? join(realGitDir, 'index') : '';
    if (realIndex && lstatSync(realIndex, { throwIfNoEntry: false })?.isFile()) {
      copyFileSync(realIndex, tempIndex);
    } else {
      const readRes = git(repoDir, ['read-tree', 'HEAD'], env, 30_000, undefined, extraEnv);
      if (readRes.status !== 0) throw new Error(`read-tree failed: ${(readRes.stderr || readRes.stdout).trim()}`);
    }
    const addArgs = includeUntracked ? ['add', '-A'] : ['add', '-u'];
    const addRes = git(repoDir, addArgs, env, 30_000, undefined, extraEnv);
    if (addRes.status !== 0) throw new Error(`virtual index add failed: ${(addRes.stderr || addRes.stdout).trim()}`);
    const wtRes = git(repoDir, ['write-tree'], env, 30_000, undefined, extraEnv);
    if (wtRes.status !== 0 || !wtRes.stdout.trim()) throw new Error(`write-tree failed: ${(wtRes.stderr || wtRes.stdout).trim()}`);
    return wtRes.stdout.trim();
  } finally {
    rmSync(tempIndex, { force: true });
    rmSync(`${tempIndex}.lock`, { force: true });
  }
}

/**
 * Zero-side-effect three-way merge conflict predictor using `git merge-tree` and a temporary
 * `GIT_INDEX_FILE` virtual tree snapshot. Supports both Git >=2.40 (`--write-tree --merge-base`)
 * and Git <2.40 (classic 3-arg `git merge-tree <base> <ours> <theirs>`) without mutating working trees.
 */
export function predictWorktreeMergeConflicts(worktreePath, sourceCwd, {
  env = process.env,
  includeUntracked = true,
} = /** @type {Record<string, any>} */ ({})) {
  const target = shareWorktreeRoot(worktreePath, sourceCwd, env);
  const resolvedSource = gitPath(resolvePath(sourceCwd), '--show-toplevel', env) || resolvePath(sourceCwd);
  const baseRef = resolveWorktreeBaseOid(target, resolvedSource, env);
  const baseTreeRes = git(resolvedSource, ['rev-parse', '--verify', `${baseRef}^{tree}`], env);
  const oursHeadRes = git(resolvedSource, ['rev-parse', '--verify', 'HEAD'], env);
  const oursTreeRes = git(resolvedSource, ['rev-parse', '--verify', 'HEAD^{tree}'], env);
  if (baseTreeRes.status !== 0 || oursHeadRes.status !== 0 || oursTreeRes.status !== 0) {
    throw new Error('Failed to resolve Git base/HEAD trees for conflict prediction.');
  }
  const baseTree = baseTreeRes.stdout.trim();
  const oursHead = oursHeadRes.stdout.trim();
  let oursTree = oursTreeRes.stdout.trim();
  // Account for uncommitted edits in sourceCwd so preflight matches applyShareWorktree's live working tree.
  const sourceDirty = dirtyPaths(resolvedSource, env);
  if (sourceDirty.size > 0) {
    oursTree = snapshotTreeWithTempIndex(resolvedSource, { includeUntracked: false, env });
  }

  const theirsTree = snapshotTreeWithTempIndex(target, { includeUntracked, env });
  let touchedFiles = [];
  const namesRes = git(resolvedSource, ['diff-tree', '-r', '--name-only', '-z', '--no-commit-id', baseTree, theirsTree], env);
  if (namesRes.status === 0 && namesRes.stdout) {
    touchedFiles = namesRes.stdout.split('\0').filter(Boolean);
  }

  if (theirsTree === baseTree) {
    return { ok: true, has_conflicts: false, conflicts: [], touched_files: touchedFiles, base_ref: baseRef, theirs_tree: theirsTree, mode: 'noop', changed: false };
  }

  const oursArg = sourceDirty.size > 0 ? oursTree : oursHead;
  const modern = git(resolvedSource, ['merge-tree', '--write-tree', `--merge-base=${baseRef}`, oursArg, theirsTree], env, 30_000);
  const modernUnsupported = modern.status !== 0 && modern.status !== 1
    && /unknown option|usage:\s*git merge-tree\s+<base-tree>/i.test(`${modern.stderr || ''}\n${modern.stdout || ''}`);
  if (!modernUnsupported && (modern.status === 0 || modern.status === 1)) {
    const conflicts = modern.status === 0 ? [] : parseWriteTreeConflicts(modern.stdout);
    const hasConflicts = modern.status === 1 || conflicts.length > 0;
    if (hasConflicts && !conflicts.length) conflicts.push('<merge-tree conflict>');
    return {
      ok: !hasConflicts,
      has_conflicts: hasConflicts,
      conflicts,
      touched_files: touchedFiles,
      base_ref: baseRef,
      theirs_tree: theirsTree,
      mode: 'write-tree',
      changed: true,
    };
  }

  const classic = git(resolvedSource, ['merge-tree', baseTree, oursTree, theirsTree], env, 30_000);
  if (classic.status !== 0 && !classic.stdout) {
    throw new Error(`git merge-tree failed: ${(classic.stderr || '').trim()}`);
  }
  const conflicts = parseClassicMergeTreeConflicts(classic.stdout);
  return {
    ok: conflicts.length === 0,
    has_conflicts: conflicts.length > 0,
    conflicts,
    touched_files: touchedFiles,
    base_ref: baseRef,
    theirs_tree: theirsTree,
    mode: 'classic',
    changed: true,
  };
}

export function discardShareWorktree(worktreePath, sourceCwd, {
  runHooks = true,
  allowActive = false,
  fast = false,
  sessionsDir,
  env = process.env,
} = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  if (!lstatSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: true, discarded: false, missing: true, worktree: resolvePath(worktreePath), updated_sessions: [] };
  }
  const target = resolvePath(worktreePath);
  if (target === root || !withinPath(target, root)) {
    throw new Error(`Refusing to discard path outside managed worktrees root: ${worktreePath}`);
  }
  const resolvedSource = resolvePath(sourceCwd);
  assertShareWorktree(resolvedSource, target, env);
  const repoRoot = gitPath(resolvedSource, '--show-toplevel', env) || resolvedSource;
  const resolvedSessionsDir = sessionsDir ?? resolveSessionsDir(env.GEMPT_SESSIONS_DIR);

  if (!allowActive) {
    const active = listActiveRoster({ limit: Infinity, sessionsDir: resolvedSessionsDir, includeUnconfirmed: true })
      .find(({ worktree_path: path, cwd: runCwd }) =>
        (path && sameOrWithin(resolvePath(path), target)) || (runCwd && sameOrWithin(resolvePath(runCwd), target)));
    if (active) {
      throw Object.assign(
        new Error(`Cannot discard share worktree while run '${active.run_id}' is active (${active.state}).`),
        { code: 'worktree_active', status: 409 },
      );
    }
  }

  const teardown = runHooks ? runWorktreeTeardownHooks(repoRoot, target, basename(target), { env }) : null;
  let removed = false;
  let discardedPath = null;
  if (fast) {
    // O(1) same-filesystem rename into <worktreesRoot>/.discarded/ so large repos return immediately.
    const discardedRoot = join(root, '.discarded');
    const stDiscarded = lstatSync(discardedRoot, { throwIfNoEntry: false });
    if (!stDiscarded || (!stDiscarded.isSymbolicLink() && stDiscarded.isDirectory())) {
      mkdirSync(discardedRoot, { recursive: true });
      const stagedPath = join(discardedRoot, `${basename(target)}-${Date.now()}-${randomUUID().slice(0, 6)}`);
      try {
        renameSync(target, stagedPath);
        discardedPath = stagedPath;
        pruneWorktreeMetadata(repoRoot, env);
        removed = !lstatSync(target, { throwIfNoEntry: false });
        // Non-blocking async cleanup so server event loops never stall; stranded entries are swept by prune/doctor.
        const timer = setTimeout(() => {
          rmAsync(stagedPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(() => {});
        }, 10);
        timer.unref?.();
      } catch { /* fall through to standard removal */ }
    }
  }
  if (!removed) {
    removed = git(repoRoot, ['worktree', 'remove', '--force', target], env, 60_000).status === 0;
    if (!removed && lstatSync(target, { throwIfNoEntry: false })) {
      rmSync(target, { recursive: true, force: true });
      pruneWorktreeMetadata(repoRoot, env);
      removed = !lstatSync(target, { throwIfNoEntry: false });
    } else if (removed) {
      pruneWorktreeMetadata(repoRoot, env);
    }
  }
  const updatedSessions = removed ? syncPrunedWorktreeSessions(repoRoot, target, resolvedSessionsDir) : [];
  return {
    ok: removed,
    discarded: removed,
    worktree: target,
    source_repo: repoRoot,
    updated_sessions: updatedSessions,
    ...(discardedPath ? { staged_discard_path: discardedPath } : {}),
    ...(teardown?.source ? { teardown } : {}),
  };
}

export function sweepDiscardedWorktrees(env = process.env, { maxAgeMs = 0, nowMs = Date.now(), dryRun = false } = /** @type {Record<string, any>} */ ({})) {
  const discardedRoot = join(worktreesRoot(env), '.discarded');
  const summary = { scanned: 0, removed: 0, errors: 0 };
  const stRoot = lstatSync(discardedRoot, { throwIfNoEntry: false });
  if (!stRoot || stRoot.isSymbolicLink() || !stRoot.isDirectory()) return summary;
  let entries;
  try { entries = readdirSync(discardedRoot, { withFileTypes: true }); } catch { return summary; }
  for (const entry of entries) {
    const full = join(discardedRoot, entry.name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    summary.scanned++;
    if (maxAgeMs > 0 && (nowMs - st.mtimeMs) < maxAgeMs) continue;
    if (dryRun) {
      summary.removed++;
      continue;
    }
    try {
      rmSync(full, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      summary.removed++;
    } catch {
      summary.errors++;
    }
  }
  return summary;
}

export function pruneWorktreeMetadata(cwd, env = process.env) {
  try { return git(cwd, ['worktree', 'prune', '--expire=now'], env).status === 0; }
  catch { return false; }
}

export function worktreeCommonDir(cwd, env = process.env) {
  return gitPath(cwd, '--git-common-dir', env);
}

export function pruneShareWorktrees(sourceRepo, { activePaths = new Set(), maxAgeMs = 7 * 24 * 3600 * 1000, env = process.env,
  sessionsDir = resolveSessionsDir(env.GEMPT_SESSIONS_DIR) } = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  const repoRoot = gitPath(resolvePath(sourceRepo), '--show-toplevel', env);
  if (!repoRoot) return { removed: [], kept: [], metadata_pruned: false };
  const active = new Set([...activePaths].filter(Boolean).map((p) => resolvePath(p)));
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  const removed = [];
  const kept = [];
  const nowMs = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'branches' || entry.name === '.discarded') continue;
    const candidate = resolvePath(join(root, entry.name));
    try {
      assertShareWorktree(repoRoot, candidate, env);
    } catch {
      continue;
    }
    const stat = statSync(candidate, { throwIfNoEntry: false });
    if (active.has(candidate) || (maxAgeMs > 0 && stat && nowMs - stat.mtimeMs < maxAgeMs)) {
      kept.push(candidate);
      continue;
    }
    const pruned = withLockSync(join(sessionsDir, `${entry.name}.dispatch.lock`), () => {
      const busy = listActiveRoster({ limit: Infinity, sessionsDir, includeUnconfirmed: true }).some(({ worktree_path: path, cwd: runCwd }) =>
        (path && sameOrWithin(resolvePath(path), candidate)) || (runCwd && sameOrWithin(resolvePath(runCwd), candidate)));
      return !busy && removeShareWorktree(repoRoot, candidate, env, { sessionsDir });
    }, { staleMs: 120_000 });
    if (pruned) removed.push(candidate);
    else kept.push(candidate);
  }
  return { removed, kept, metadata_pruned: pruneWorktreeMetadata(repoRoot, env) };
}

export function pruneAllShareWorktrees({
  activePaths = new Set(),
  maxAgeMs = 7 * 24 * 3600 * 1000,
  env = process.env,
  sessionsDir = resolveSessionsDir(env.GEMPT_SESSIONS_DIR),
} = /** @type {Record<string, any>} */ ({})) {
  const root = worktreesRoot(env);
  const active = new Set([...activePaths].filter(Boolean).map((p) => resolvePath(p)));
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  const byRepo = new Map();
  const broken = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'branches' || entry.name === '.discarded') continue;
    const candidate = resolvePath(join(root, entry.name));
    let repoRoot = null;
    try {
      const common = gitPath(candidate, '--git-common-dir', env);
      if (common && basename(common) === '.git') {
        const parent = resolvePath(dirname(common));
        if (statSync(parent, { throwIfNoEntry: false })?.isDirectory()) repoRoot = parent;
      } else if (common) {
        // Bare repos and submodule gitdirs: only accept if the common dir itself is a valid repo.
        const isBare = git(common, ['rev-parse', '--is-bare-repository'], env);
        if (isBare.status === 0 && isBare.stdout.trim() === 'true') {
          repoRoot = resolvePath(common);
        }
      }
    } catch { /* fall through to broken */ }
    if (!repoRoot) {
      broken.push(candidate);
      continue;
    }
    if (!byRepo.has(repoRoot)) byRepo.set(repoRoot, []);
    byRepo.get(repoRoot).push({ name: entry.name, path: candidate });
  }
  const removed = [];
  const kept = [];
  let metadataPruned = false;
  const nowMs = Date.now();
  for (const [repo, candidates] of byRepo) {
    for (const { name, path: candidate } of candidates) {
      try { assertShareWorktree(repo, candidate, env); } catch { broken.push(candidate); continue; }
      const stat = statSync(candidate, { throwIfNoEntry: false });
      if (active.has(candidate) || (maxAgeMs > 0 && stat && nowMs - stat.mtimeMs < maxAgeMs)) {
        kept.push(candidate);
        continue;
      }
      const pruned = withLockSync(join(sessionsDir, `${name}.dispatch.lock`), () => {
        const busy = listActiveRoster({ limit: Infinity, sessionsDir, includeUnconfirmed: true }).some(({ worktree_path: wtPath, cwd: runCwd }) =>
          (wtPath && sameOrWithin(resolvePath(wtPath), candidate)) || (runCwd && sameOrWithin(resolvePath(runCwd), candidate)));
        return !busy && removeShareWorktree(repo, candidate, env, { sessionsDir });
      }, { staleMs: 120_000 });
      if (pruned) removed.push(candidate);
      else kept.push(candidate);
    }
    if (pruneWorktreeMetadata(repo, env)) metadataPruned = true;
  }
  const discardedSwept = sweepDiscardedWorktrees(env, { maxAgeMs });
  return { removed, kept, broken, repos: [...byRepo.keys()], metadata_pruned: metadataPruned, discarded_swept: discardedSwept.removed };
}

export { pruneShareWorktrees as pruneWorktrees };

export function ensureBranchWorkspace(cwd, sessionId, env = process.env) {
  const sid = validateSessionId(sessionId);
  const sourceCwd = resolvePath(cwd);
  const repo = gitPath(sourceCwd, '--show-toplevel', env);
  if (!repo) throw new Error(`workspace='branch' requires a Git repository: ${sourceCwd}`);
  const root = join(worktreesRoot(env), 'branches');
  mkdirSync(root, { recursive: true });
  if (resolvePath(root) !== root) throw new Error('Invalid branch workspace root.');
  const target = join(root, sid);
  mkdirSync(target);
  try {
    const cloned = git(repo, ['clone', '--no-local', '--no-checkout', '--', repo, target], env, 60_000);
    if (cloned.status !== 0) throw new Error(`Failed to clone isolated git repository: ${cloned.stderr.trim()}`);
    const head = git(repo, ['rev-parse', 'HEAD'], env);
    const checkout = head.status === 0 && git(target, ['checkout', '--detach', head.stdout.trim()], env);
    if (!checkout || checkout.status !== 0) throw new Error('Failed to check out the source Git revision.');
    const subdirectory = resolvePath(join(target, relative(repo, sourceCwd)));
    return { worktree_root: target, cwd: withinPath(subdirectory, target) &&
      statSync(subdirectory, { throwIfNoEntry: false })?.isDirectory() ? subdirectory : target, source_cwd: sourceCwd };
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

// A detached checkout can look clean even when a stash, another ref, or a
// recently detached commit is the only remaining copy of someone's work.
function cloneHistoryPreserved(source, target, env) {
  const stash = git(target, ['stash', 'list'], env);
  if (stash.status !== 0 || stash.stdout) return false;
  const refs = git(target, ['for-each-ref', '--format=%(objectname) %(objecttype)'], env);
  const reflog = git(target, ['reflog', 'show', '--all', '--format=%H'], env);
  const sourceRefs = git(source, ['for-each-ref', '--format=%(objectname)'], env);
  if ([refs, reflog, sourceRefs].some((result) => result.status !== 0)) return false;
  const known = new Set(sourceRefs.stdout.trim().split(/\s+/));
  const commits = new Set(reflog.stdout.trim().split(/\s+/).filter(Boolean));
  for (const ref of refs.stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [oid, type] = ref.split(' ');
    if (known.has(oid)) continue;
    if (type !== 'commit') return false;
    commits.add(oid);
  }
  for (const oid of commits) {
    if (known.has(oid)) continue;
    if (git(source, ['merge-base', '--is-ancestor', oid, 'HEAD'], env).status === 0) continue;
    const containing = git(source, ['for-each-ref', '--count=1', '--format=%(refname)', '--contains', oid], env);
    if (containing.status !== 0 || !containing.stdout.trim()) return false;
  }
  return true;
}

export function removeBranchWorkspace(sourceCwd, workspace, env = process.env, { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const root = join(worktreesRoot(env), 'branches');
  const target = resolvePath(workspace);
  const source = gitPath(sourceCwd, '--show-toplevel', env);
  if (!source || dirname(target) !== root || target !== workspace || gitPath(target, '--show-toplevel', env) !== target) return false;
  const origin = git(target, ['remote', 'get-url', 'origin'], env);
  const status = git(target, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'], env);
  const head = git(target, ['rev-parse', 'HEAD'], env);
  if (origin.status !== 0 || !isAbsolute(origin.stdout.trim()) || !samePath(resolvePath(origin.stdout.trim()), source) || status.status !== 0 || status.stdout || head.status !== 0 ||
      git(source, ['merge-base', '--is-ancestor', head.stdout.trim(), 'HEAD'], env).status !== 0 || !cloneHistoryPreserved(source, target, env)) return false;
  rmSync(target, { recursive: true });
  syncPrunedWorktreeSessions(source, target, sessionsDir ?? resolveSessionsDir(env.GEMPT_SESSIONS_DIR));
  return true;
}
