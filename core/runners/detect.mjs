import { spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';
import { getExecutablePath, resolveNodeExecutable } from '../node-executable.mjs';
import { compareProcessIdentity } from '../process-identity.mjs';

const WINDOWS_EXTS = ['.exe', '.cmd', '.ps1', '.bat'];
const STRIPPED_INHERITED_ENV = [
  'CODEX_WINDOWS_REGISTERED_CORE',
  'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID',
  'GEMPT_APP_SERVER_GATEWAY_TOKEN',
];

export function expandUserPath(rawPath, home = homedir()) {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2));
  return value;
}

export function isExecutableFile(candidate, platform = process.platform) {
  if (!candidate) return false;
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function nvmNodeBinDirs(home = homedir()) {
  const root = join(home, '.nvm', 'versions', 'node');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      .map((name) => join(root, name, 'bin'));
  } catch {
    return [];
  }
}

export function getExecutableSearchDirs(env = process.env, {
  platform = process.platform,
  home = homedir(),
  systemDirs = ['/opt/homebrew/bin', '/usr/local/bin'],
} = /** @type {Record<string, any>} */ ({})) {
  const dirs = [];
  const seen = new Set();
  const add = (dir) => {
    const clean = String(dir || '').trim();
    if (!clean) return;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(clean);
  };

  for (const dir of String(getExecutablePath(env, platform)).split(delimiter)) add(dir);

  if (platform !== 'win32') {
    for (const dir of systemDirs) add(dir);
    add(join(home, '.local', 'bin'));
    add(join(home, '.volta', 'bin'));
    add(join(home, '.npm-global', 'bin'));
    add(join(home, '.cargo', 'bin'));
    add(join(home, '.bun', 'bin'));
    add(join(home, '.fnm', 'current', 'bin'));
    for (const nvmDir of nvmNodeBinDirs(home)) add(nvmDir);
  } else {
    if (env.APPDATA) add(join(env.APPDATA, 'npm'));
    add(join(home, '.local', 'bin'));
    add(join(home, '.volta', 'bin'));
    add(join(home, '.cargo', 'bin'));
    add(join(home, '.bun', 'bin'));
  }

  return dirs;
}

function expandPlatformNames(name, platform = process.platform) {
  const clean = String(name || '').trim();
  if (!clean) return [];
  if (platform !== 'win32') return [clean];
  if (extname(clean)) return [clean];
  return WINDOWS_EXTS.map((ext) => `${clean}${ext}`);
}

export function findExecutable({
  configuredPath = '',
  envVars = [],
  binaryNames = [],
  env = process.env,
  platform = process.platform,
  home = homedir(),
  systemDirs,
  includeFallbackDirs = true,
  validateCandidate,
} = /** @type {Record<string, any>} */ ({})) {
  const dirs = includeFallbackDirs
    ? getExecutableSearchDirs(env, { platform, home, systemDirs })
    : String(getExecutablePath(env, platform)).split(delimiter).filter(Boolean);

  const checked = new Set();
  const isCandidate = (path) => {
    if (!isExecutableFile(path, platform)) return false;
    const candidate = resolve(path);
    if (checked.has(candidate)) return false;
    checked.add(candidate);
    return !validateCandidate || validateCandidate(candidate, { env, platform });
  };
  const explicitEntries = [configuredPath, ...envVars.map((key) => env[key])].filter(Boolean);
  for (const entry of explicitEntries) {
    const expanded = expandUserPath(entry, home);
    if (!expanded) continue;
    const bare = basename(expanded) === expanded;
    const directCandidates = expandPlatformNames(expanded, platform);
    for (const candidate of directCandidates) {
      if (isCandidate(candidate)) return resolve(candidate);
    }
    if (bare) {
      for (const dir of dirs) {
        for (const name of expandPlatformNames(expanded, platform)) {
          const candidate = join(dir, name);
          if (isCandidate(candidate)) return resolve(candidate);
        }
      }
    }
  }

  for (const dir of dirs) {
    for (const rawName of binaryNames) {
      for (const name of expandPlatformNames(rawName, platform)) {
        const candidate = join(dir, name);
        if (isCandidate(candidate)) return resolve(candidate);
      }
    }
  }
  return '';
}

export function isUsableCopilotExecutable(path, options) {
  try {
    if (!/copilot-shim/i.test(path) && !/copilot-shim/i.test(realpathSync(path))) return true;
    const invocation = resolveExecutableInvocation(path, options);
    const probe = spawnSync(invocation.command, invocation.buildArgs(['--version']), {
      timeout: 2000,
      encoding: 'utf8',
      windowsHide: true,
      ...invocation.options,
    });
    return probe.status === 0 && !/was not found/i.test(`${probe.stdout}\n${probe.stderr}`);
  } catch {
    return false;
  }
}

function escapeCmd(value) {
  return value.replace(/[()\[\]%!^"`<>&|;, *?\t]/g, '^$&');
}

function cmdShimArgs(shim, args) {
  const escaped = args.map((arg) => {
    if (/[\0\r\n]/.test(arg)) throw new Error('Windows batch arguments cannot contain NUL or line breaks.');
    if (/^[\w./:\\-]+$/.test(arg)) return arg;
    // Quote for Windows argv, then escape both cmd.exe and the batch file's %* expansion.
    const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
    return escapeCmd(escapeCmd(quoted));
  });
  return ['/d', '/v:off', '/s', '/c', `"${[escapeCmd(shim), ...escaped].join(' ')}"`];
}

export function resolveExecutableInvocation(cli, {
  env = process.env,
  platform = process.platform,
  npmEntryRelative = '',
} = /** @type {Record<string, any>} */ ({})) {
  if (!cli) throw new Error('Executable path is required.');
  const direct = (command, ...prefix) => ({ command, buildArgs: (args) => [...prefix, ...args], options: {} });
  if (/\.(?:mjs|cjs|js)$/i.test(cli)) {
    return direct(resolveNodeExecutable({ env, platform }), cli);
  }
  if (platform !== 'win32' || !/\.(cmd|ps1|bat)$/i.test(cli)) return direct(cli);

  const directory = dirname(cli);
  const findNode = () => {
    const candidates = [
      join(directory, 'node.exe'),
      ...String(getExecutablePath(env, platform)).split(';').filter(Boolean).map((dir) => join(dir, 'node.exe')),
    ];
    return candidates.find((c) => isExecutableFile(c, platform)) || resolveNodeExecutable({ env, platform });
  };

  if (npmEntryRelative) {
    const npmEntry = join(directory, npmEntryRelative);
    if (isExecutableFile(npmEntry, platform)) return direct(findNode(), npmEntry);
  }

  if (/\.(cmd|bat)$/i.test(cli)) {
    let shim = '';
    try { shim = readFileSync(cli, 'utf8'); } catch { /* Fall through to cmd.exe. */ }
    // Only unwrap a final invocation with a literal target. Assignments and probes
    // (for example npm's prefix lookup) do not identify the CLI being launched.
    const launch = shim.trimEnd().split(/\r?\n/).at(-1).trimStart()
      .replace(/^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & /i, '');
    const native = launch.match(/^@?"(?:%~dp0|%dp0%)[\\/]*([^"%]+\.exe)"\s+%\*$/i);
    if (native && !/^node\.exe$/i.test(basename(native[1].replaceAll('\\', '/')))) {
      const target = resolve(directory, native[1].replaceAll('\\', '/'));
      if (isExecutableFile(target, platform)) return direct(target);
    }
    const js = launch.match(/^@?(node(?:\.exe)?|"node(?:\.exe)?"|"(?:%~dp0|%dp0%)[\\/]*node\.exe"|"%_prog%")\s+"(?:%~dp0|%dp0%)[\\/]*([^"%]+\.(?:js|mjs|cjs))"\s+%\*$/i);
    if (js && (js[1].toLowerCase() !== '"%_prog%"' || /^\s*set\s+"_prog=node(?:\.exe)?"\s*$/im.test(shim))) {
      const script = resolve(directory, js[2].replaceAll('\\', '/'));
      const node = /^"%(?:~dp0|dp0%)/i.test(js[1]) ? join(directory, 'node.exe') : findNode();
      if (isExecutableFile(script, platform) && isExecutableFile(node, platform)) {
        return direct(node, script);
      }
    }
    const comspec = env.ComSpec || join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    if (isExecutableFile(comspec, platform)) {
      return {
        command: comspec,
        buildArgs: (args) => cmdShimArgs(resolve(cli), args),
        options: { windowsVerbatimArguments: true },
      };
    }
  } else {
    const ps = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (isExecutableFile(ps, platform)) {
      return direct(ps, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cli);
    }
  }
  throw new Error(`Cannot resolve Windows CLI shim (${cli}).`);
}

const cliHelpCache = new Map();

export function clearCliHelpCache() {
  cliHelpCache.clear();
}

const CLI_HELP_TRANSIENT_TTL_MS = 30_000;

export function probeCliHelp(binPath, subcommandArgs = [], opts = /** @type {Record<string, any>} */ ({})) {
  try {
    const key = JSON.stringify([binPath, subcommandArgs]);
    const timeout = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 8000;
    const cached = cliHelpCache.get(key);
    if (cached) {
      if (!cached.transient) return cached.help;
      if (Date.now() < cached.expiresAt && timeout <= cached.timeoutMs) return cached.help;
    }
    const invocation = resolveExecutableInvocation(binPath, opts);
    const result = spawnSync(invocation.command, invocation.buildArgs([...subcommandArgs, '--help']), {
      cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...invocation.options,
    });
    const transient = Boolean(result.error || result.signal);
    const help = { ok: !result.error && result.status === 0, text: [result.stdout, result.stderr].filter(Boolean).join('\n') };
    // Permanently cache deterministic probes; short-TTL transient errors/timeouts so hung CLIs don't
    // repeatedly freeze the event loop while allowing retries after recovery or with a larger timeout.
    cliHelpCache.set(key, transient
      ? { transient: true, timeoutMs: timeout, expiresAt: Date.now() + CLI_HELP_TRANSIENT_TTL_MS, help }
      : { transient: false, help });
    return help;
  } catch {
    return { ok: false, text: '' };
  }
}

export function cliSupportsFlag(binPath, flagPattern, subcommandArgs = [], opts = /** @type {Record<string, any>} */ ({})) {
  const help = probeCliHelp(binPath, subcommandArgs, opts);
  if (!help.ok) return false;
  if (flagPattern instanceof RegExp) return new RegExp(flagPattern).test(help.text);
  return typeof flagPattern === 'string' && help.text.includes(flagPattern);
}

export function buildRunnerBaseEnv({
  env = process.env,
  gatewayUrl = '',
  apiKey = '',
  swarmId = '',
  swarmAgent = '',
  sessionsDir = '',
  configPath = '',
  extra = /** @type {Record<string, any>} */ ({}),
} = /** @type {Record<string, any>} */ ({})) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (STRIPPED_INHERITED_ENV.includes(key.toUpperCase())) delete childEnv[key];
  }
  const cleanGateway = String(gatewayUrl || '').replace(/\/+$/, '');
  const token = String(apiKey || '').trim() || 'gempt-local';
  childEnv.NO_PROXY = childEnv.no_proxy = '127.0.0.1,localhost,::1';
  if (cleanGateway) {
    childEnv.GEMPT_GATEWAY_URL = cleanGateway;
    childEnv.OPENAI_BASE_URL = `${cleanGateway}/v1`;
    childEnv.OPENAI_API_KEY = token;
    childEnv.ANTHROPIC_BASE_URL = cleanGateway;
    childEnv.ANTHROPIC_AUTH_TOKEN = token;
    childEnv.ANTHROPIC_API_KEY = token;
  }
  if (swarmId) childEnv.GEMPT_SWARM_ID = String(swarmId);
  if (swarmAgent) childEnv.GEMPT_AGENT_NAME = String(swarmAgent);
  if (sessionsDir) childEnv.GEMPT_SESSIONS_DIR = String(sessionsDir);
  if (configPath) childEnv.GEMPT_CONFIG = String(configPath);
  for (const [key, value] of Object.entries(extra || {})) {
    if (value === undefined || value === null) continue;
    childEnv[key] = String(value);
  }
  return childEnv;
}

export function terminateProcessTree(pidOrChild, platform = process.platform, options = /** @type {Record<string, any>} */ ({})) {
  const pid = typeof pidOrChild === 'number' ? pidOrChild : pidOrChild?.pid;
  // On POSIX, -1 broadcasts to all signalable processes rather than selecting a group.
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (options?.expectedIdentity) {
    const cmp = (options.compareIdentity || compareProcessIdentity)(pid, options.expectedIdentity, { platform });
    if (cmp === 'mismatch') return false;
    if (cmp === 'dead') return true;
  }
  if (platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    const res = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 4000,
    });
    if (res.status === 0) return true;
  } else {
    try {
      return process.kill(-pid, 'SIGTERM');
    } catch (err) {
      if (err?.code !== 'ESRCH') return false;
      // Older runner launches may not have a dedicated process group.
    }
  }
  try {
    return process.kill(pid, 'SIGTERM');
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}
