import { execFile, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

export function configFileSuffix(configPath) {
  const path = process.platform === 'win32' ? configPath.toLowerCase() : configPath;
  return basename(path) === 'config.json' ? '' : '-' + createHash('sha256').update(path).digest('hex').slice(0, 12);
}

export function codexEnvironment(configPath, env, apiKeyEnv) {
  const parent = Object.fromEntries(Object.entries(env).map(([key, value]) => [key.toUpperCase(), value]));
  const override = parent.GEMPT_CODEX_HOME?.trim();
  if (override && !isAbsolute(override)) throw new Error('GEMPT_CODEX_HOME requires an absolute path.');
  const mode = override ? 'explicit' : (parent.GEMPT_CODEX_HOME_MODE || 'isolated');
  if (!['isolated', 'explicit', 'inherit'].includes(mode) || (!override && mode === 'explicit')) throw new Error('Invalid GEMPT_CODEX_HOME_MODE.');
  const home = resolve(override || (mode === 'inherit' ? parent.CODEX_HOME || join(homedir(), '.codex') : join(dirname(configPath), 'codex-home' + configFileSuffix(configPath))));
  const childEnv = { ...env };
  const removed = ['CODEX_WINDOWS_REGISTERED_CORE', 'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY', 'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID', 'GEMPT_APP_SERVER_GATEWAY_TOKEN', 'CODEX_HOME', 'CODEX_SQLITE_HOME',
    'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMPT_MAGPIE_API_KEY', 'MAGPIE_API_KEY', 'NO_PROXY'];
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.trim()) removed.push(apiKeyEnv.trim().toUpperCase());
  for (const key of Object.keys(childEnv)) if (removed.includes(key.toUpperCase())) delete childEnv[key];
  childEnv.CODEX_HOME = home;
  childEnv.CODEX_SQLITE_HOME = home;
  const bypass = new Set(['127.0.0.1', 'localhost', '::1', ...(parent.NO_PROXY || '').split(',').map((host) => host.trim()).filter(Boolean)]);
  childEnv.NO_PROXY = childEnv.no_proxy = [...bypass].join(',');
  return { codex_home: home, codex_home_mode: mode, childEnv };
}

const execFileAsync = promisify(execFile);
const system32 = join(process.env.SystemRoot || 'C:/Windows', 'System32');
const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-Command', script];

function quoteWindowsArg(value) {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

export async function launchDetached(bin, args, options) {
  if (process.platform !== 'win32' || options.env?.GEMPT_DISABLE_CIM === '1') return spawn(bin, args, options);
  try {
    const launch = execFileAsync(powershell, psArgs(`
      $ErrorActionPreference = 'Stop'
      [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
      $inputPacket = [Console]::In.ReadToEnd() | ConvertFrom-Json
      $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
        ShowWindow = [uint16]0
        CreateFlags = [uint32]0x01000000
        EnvironmentVariables = [string[]]$inputPacket.environment
      }
      $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = [string]$inputPacket.commandLine
        CurrentDirectory = [string]$inputPacket.cwd
        ProcessStartupInformation = $startup
      }
      if ($result.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($result.ReturnValue)." }
      [Console]::WriteLine($result.ProcessId)
    `), { windowsHide: true, timeout: 10000 });
    launch.child.stdin.on('error', () => {});
    launch.child.stdin.end(JSON.stringify({
      commandLine: [quoteWindowsArg(bin), ...(options.windowsVerbatimArguments ? args : args.map(quoteWindowsArg))].join(' '),
      cwd: options.cwd,
      environment: Object.entries(options.env).filter(([, value]) => value != null).map(([key, value]) => `${key}=${value}`),
    }));
    const pid = Number((await launch).stdout.trim());
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Windows did not return a process ID.');
    return { pid, detachedOutOfJob: true };
  } catch {
    // Fallback if WMI/CIM is disabled in a locked-down Windows environment.
    return spawn(bin, args, options);
  }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

export async function matchesAppServerProcess(pid, marker) {
  if (!pidAlive(pid) || typeof marker !== 'string' || !/^[^/\\]+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.token$/i.test(marker)) return false;
  if (process.platform === 'linux') {
    try {
      const argv = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
      if (argv[0]) {
        const i = argv.indexOf('--ws-token-file');
        return i >= 0 && basename(argv[i + 1] || '') === marker;
      }
    } catch { /* Fall back to ps if /proc is unavailable. */ }
  }
  try {
    const { stdout } = process.platform === 'win32'
      ? await execFileAsync(powershell, psArgs(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`),
        { windowsHide: true, timeout: 3000 })
      : await execFileAsync('ps', ['-ww', '-p', String(pid), '-o', 'args='], { timeout: 3000 });
    // Windows CIM quotes each argument, including --ws-token-file.
    const arg = /(?:^|\s)"?--ws-token-file"?\s+(?:"([^"]+)"|(\S+))/.exec(stdout);
    return Boolean(arg && basename(arg[1] || arg[2]) === marker);
  } catch {
    return false;
  }
}

export function terminateAppServer(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  if (child.kill && !child.spawnfile) {
    child.kill();
    return;
  }
  if (child.pid === process.pid) return;
  if (process.platform === 'win32') {
    const result = spawnSync(join(system32, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 3000 });
    if (result.status === 0 || !pidAlive(child.pid)) return;
    throw new Error(`Could not terminate Codex app-server (PID ${child.pid}).`);
  }
  if (child.kill) child.kill();
  else {
    try { process.kill(child.pid, 'SIGTERM'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
  }
}

export async function waitForProcessExit(pid, { timeoutMs = 3000, pollMs = 50, forceKillAfterMs = 0, verifyBeforeKill } = {}) {
  if (!pidAlive(pid)) return true;
  if (pid === process.pid) return false;
  const start = Date.now();
  const deadline = start + Math.max(0, timeoutMs);
  let forced = false;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    if (!forced && forceKillAfterMs > 0 && process.platform !== 'win32' && Date.now() - start >= forceKillAfterMs) {
      forced = true;
      if (!verifyBeforeKill || !await verifyBeforeKill()) return !pidAlive(pid);
      try { process.kill(pid, 'SIGKILL'); } catch (err) { if (err.code === 'ESRCH') return true; }
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  return !pidAlive(pid);
}
