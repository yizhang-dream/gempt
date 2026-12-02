import { win32 } from 'node:path';

export function configDiagnostic(error, state = {}, platform = process.platform) {
  if (error?.code?.startsWith?.('CODEX_CONFIG_')) return error;
  const text = String(error?.message || error);
  if (!/failed to load configuration/i.test(text)) return null;
  const schema = /unknown variant/i.test(text);
  const find = platform === 'win32' ? 'where.exe codex' : 'which codex';
  const code = schema ? 'CODEX_CONFIG_SCHEMA_MISMATCH' : 'CODEX_CONFIG_LOAD_FAILED';
  const details = { code, codex_home: state.codex_home, codex_bin_path: state.codex_bin_path, codex_version: state.codex_version };
  const remedy = schema ? 'Run ' + find + ', upgrade the CLI with npm install -g @openai/codex@latest, verify the selected executable with --version, then run gempt restart-server.'
    : 'Check the configuration in this Codex home, then run gempt restart-server.';
  return Object.assign(new Error([code, text, 'CLI ' + (details.codex_bin_path || '?') + ' (' + (details.codex_version || '?') + ')',
    'CODEX_HOME ' + (details.codex_home || '?'), remedy].join('\n'), { cause: error }), details, { details });
}

const aclFailure = /helper_sandbox_lock_failed|SetNamedSecurityInfoW[\s\S]{0,512}?failed:\s*5\b|lock sandbox bin dir[\s\S]{0,512}?\.sandbox-bin[\s\S]{0,512}?failed/i;

export function commandAclMonitor(state) {
  const matched = new Set();
  const finished = new Set();
  const tails = new Map();
  let consecutive = 0;
  return (id, output, completed, threadId, turnId) => {
    if (!id || finished.has(id)) return null;
    const chunk = String(output || '');
    const text = (tails.get(id) || '') + chunk;
    tails.set(id, text.slice(-1024));
    const hit = !matched.has(id) && aclFailure.test(text);
    if (hit) { matched.add(id); consecutive++; }
    if (completed) {
      if (!matched.has(id)) consecutive = 0;
      finished.add(id);
      tails.delete(id);
    }
    if (!hit || consecutive < 2) return null;
    const home = state.codex_home;
    const path = home ? win32.join(home, '.sandbox-bin') : '%USERPROFILE%\\.codex\\.sandbox-bin';
    const target = !home || (state.codex_home_mode === 'inherit' &&
      path.toLowerCase() === win32.join(process.env.USERPROFILE || '', '.codex', '.sandbox-bin').toLowerCase())
      ? '%USERPROFILE%\\.codex\\.sandbox-bin' : path;
    const details = { code: 'CODEX_WINDOWS_SANDBOX_ACL_LOCKED', thread_id: threadId, turn_id: turnId,
      codex_home: home, path, repair_command: 'icacls "' + target + '" /grant "%USERNAME%:(OI)(CI)F" /t', interrupt_confirmed: false };
    return Object.assign(new Error(details.code + ': consecutive Codex sandbox ACL failures. Repair with ' + details.repair_command),
      details, { details });
  };
}
