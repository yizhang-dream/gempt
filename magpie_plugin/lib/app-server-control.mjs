import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pidAlive } from './app-server-process.mjs';
import { readJsonSafe, resolveConfigPath } from '../../core/config.mjs';

// Only the resident plugin owns its app-server. CLI/MCP workers reach that owner through its loopback IPC.
export async function controlResident(action, payload, configPath) {
  const config = resolveConfigPath(configPath);
  const dir = dirname(config);
  let files;
  try { files = readdirSync(dir, { withFileTypes: true }); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    files = [];
  }
  for (const file of files) {
    if (!file.isFile() || !/^page-server-\d+\.ipc$/.test(file.name)) continue;
    const ipc = readJsonSafe(join(dir, file.name));
    if (ipc?.service !== 'gempt-magpie-plugin' || ipc.config_path !== config || !pidAlive(ipc.pid) || !ipc.token ||
        !Number.isInteger(ipc.port) || ipc.port <= 0 || ipc.port > 65535) continue;
    let response;
    try {
      response = await fetch('http://127.0.0.1:' + ipc.port + '/api/internal/' + action, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'content-type': 'application/json', 'x-gempt-ipc-token': ipc.token }, body: JSON.stringify(payload),
      });
    } catch (err) {
      if (err.cause?.code === 'ECONNREFUSED') continue;
      throw err;
    }
    const data = await response.json();
    if (response.status === 503 && data.unmanaged) continue;
    return { ...data, status: response.status };
  }
  return { ok: false, status: 503, error: 'No resident Magpie Codex manager for ' + config };
}
