import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findExecutable, isExecutableFile, resolveExecutableInvocation } from './detect.mjs';

const metadata = new Map();
const triples = { linux: 'unknown-linux-musl', win32: 'pc-windows-msvc', darwin: 'apple-darwin' };

export function resolveCodexInvocation(cli, env = process.env, platform = process.platform) {
  const options = { env, platform };
  if (platform === 'win32' && /\.(?:cmd|ps1|bat)$/i.test(cli)) {
    // A neighboring npm package alone does not identify the target of a Desktop or custom shim.
    const shim = readFileSync(cli, 'utf8').replaceAll('\\', '/');
    if (shim.includes('node_modules/@openai/codex/bin/codex.js')) {
      options.npmEntryRelative = join('node_modules', '@openai', 'codex', 'bin', 'codex.js');
    }
  }
  return resolveExecutableInvocation(cli, options);
}

export function codexBinary(cli, env = process.env, platform = process.platform, arch = process.arch) {
  const path = realpathSync(cli);
  const invocation = resolveCodexInvocation(path, env, platform);
  const entry = invocation.buildArgs([]).find((arg) => /[/\\]codex\.js$/i.test(arg));
  if (entry) {
    const root = dirname(dirname(realpathSync(entry)));
    let pkg;
    try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (pkg?.name === '@openai/codex') {
      const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-' + triples[platform];
      const dependency = '@openai/codex-' + platform + '-' + arch;
      let packageRoot = root;
      try { packageRoot = dirname(createRequire(entry).resolve(dependency + '/package.json')); } catch { /* Older bundled vendor layout. */ }
      for (const subdir of ['bin', 'codex']) {
        const bin = join(packageRoot, 'vendor', triple, subdir, platform === 'win32' ? 'codex.exe' : 'codex');
        if (isExecutableFile(bin, platform)) return realpathSync(bin);
      }
      throw new Error('Missing native Codex executable for ' + triple + ' in ' + packageRoot);
    }
  }
  // Fingerprint the script for a JS-based CLI; node itself is only its interpreter.
  const target = invocation.buildArgs([]).find((arg) => /\.(mjs|cjs|js)$/i.test(arg));
  if (target) return realpathSync(target);
  return invocation.buildArgs([]).length ? path : realpathSync(invocation.command);
}

function inspectCli(cli, options) {
  const { env, platform } = options;
  const bin = codexBinary(cli, env, platform);
  const stat = statSync(bin);
  const cached = metadata.get(bin);
  if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const launch = resolveCodexInvocation(bin, env, platform);
  const home = mkdtempSync(join(tmpdir(), 'gempt-codex-probe-'));
  try {
    const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CODEX_|OPENAI_|GEMPT_APP_SERVER_GATEWAY_TOKEN$|(?:GEMPT_)?MAGPIE_API_KEY$)/i.test(key)));
    const run = (args) => spawnSync(launch.command, launch.buildArgs(args), {
      env: { ...clean, CODEX_HOME: home, CODEX_SQLITE_HOME: home }, cwd: home, encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024, windowsHide: true, ...launch.options,
    });
    const help = run(['app-server', '--help']);
    const flags = ['--listen', '--ws-auth', '--ws-token-file'];
    const supported = help.status === 0 && flags.every((flag) => new RegExp('(?:^|\\s)' + flag + '(?=[\\s=,]|$)').test(help.stdout));
    let version = '';
    let error = '';
    if (supported) {
      const result = run(['--version']);
      version = result.stdout?.trim() || '';
      if (result.status !== 0 || !/^(?:(?:codex|codex-cli)\s+)?v?\d+\.\d+/i.test(version)) error = 'Codex --version failed';
    } else {
      error = 'Codex app-server must support ' + flags.join(', ');
    }
    const result = { path: bin, mtimeMs: stat.mtimeMs, size: stat.size, version, error };
    metadata.set(bin, result);
    return result;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export function detectCodexBinary(configured = '', env = process.env, options = {}) {
  let info;
  let reason = '';
  const explicit = configured || env.CODEX_CLI_PATH || env.CODEX_BIN || '';
  const path = findExecutable({ ...options, env, configuredPath: explicit, binaryNames: explicit ? [] : ['codex'],
    validateCandidate(candidate) {
      try {
        info = inspectCli(candidate, { env, platform: options.platform || process.platform });
        reason = info.error;
        return !reason;
      } catch (err) { reason = err.message; return false; }
    } });
  return path ? { cli: path, ...info } : { cli: '', error: explicit
    ? 'Configured Codex CLI ' + explicit + ': ' + (reason || 'executable not found') : reason };
}
