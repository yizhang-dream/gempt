import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../core/tool-schemas.mjs';
import { CLI_CHOICES, VALID_EFFORTS } from '../core/config.mjs';
import { WORKLOAD } from '../core/assets.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_ENTRY = join(ROOT, 'bin', 'gempt.mjs');
const AGENT_DOC_ROOTS = [join(ROOT, 'plugin', 'rules'), join(ROOT, 'plugin', 'skills')];

function walkFiles(root) {
  const files = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) files.push(...walkFiles(path));
    else files.push(path);
  }
  return files;
}

export function listAgentDocs(root = ROOT) {
  const roots = [join(root, 'plugin', 'rules'), join(root, 'plugin', 'skills')];
  return roots.flatMap((dir) => walkFiles(dir))
    .filter((path) => path.endsWith('.md'))
    .sort();
}

export function readAgentDocs(root = ROOT) {
  return listAgentDocs(root).map((path) => ({ path, text: readFileSync(path, 'utf8') }));
}

function snippets(text) {
  return [...text.matchAll(/`([^`]*\bgempt(?:-wait)?\b[^`]*)`/g)].map((match) => match[1]);
}

function commandHelp(command, cliHelp = defaultCliHelp) {
  return cliHelp(command);
}

function defaultCliHelp(command) {
  const args = command === 'wait' ? ['wait', '--help'] : [command, '--help'];
  return execFileSync(process.execPath, [CLI_ENTRY, ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function parseCliReferences(text) {
  const references = [];
  for (const snippet of snippets(text)) {
    const tokens = snippet.replaceAll(/[()[\],]/g, ' ').split(/\s+/).filter(Boolean);
    const executable = tokens.find((token) => token === 'gempt' || token === 'gempt-wait');
    if (!executable) continue;
    const index = tokens.indexOf(executable);
    if (index > 1) continue;
    const command = executable === 'gempt-wait' ? 'wait' : tokens[index + 1];
    if (!command || (executable !== 'gempt-wait' && (command.startsWith('-') || command.startsWith('<')))) continue;
    const flags = tokens.slice(executable === 'gempt-wait' ? index + 1 : index + 2).filter((token) => token.startsWith('--'))
      .map((token) => token.split(/[=|]/, 1)[0]);
    references.push({ command, flags, snippet });
  }
  return references;
}

function parseMcpReferences(text) {
  return [...new Set(text.match(/\b(?:gpt|board)_[a-z][a-z0-9_]*\b/g) || [])];
}

function parseSwarmActions(text) {
  return [...new Set([...text.matchAll(/gpt_swarm\(action="([a-z_]+)"/g)].map((match) => match[1]))];
}

function parseWorkSplits(text) {
  const known = ['gemini', 'assist', 'copilot', 'balanced', 'delegate', 'autopilot'];
  return [...new Set(known.filter((value) => new RegExp(`\\b${value}\\b`).test(text)))];
}

function parseEfforts(text) {
  const values = new Set();
  for (const value of VALID_EFFORTS) {
    if (new RegExp(`\\b${value}\\b`).test(text)) values.add(value);
  }
  if (/\bauto(?:_effort)?\b/.test(text)) values.add('auto');
  return [...values];
}

export function collectDocContracts(documents) {
  const text = documents.map((doc) => typeof doc === 'string' ? doc : doc.text).join('\n');
  return {
    cli: parseCliReferences(text),
    mcpTools: parseMcpReferences(text),
    swarmActions: parseSwarmActions(text),
    workSplits: parseWorkSplits(text),
    efforts: parseEfforts(text),
  };
}

export function validateDocContracts(documents, {
  cliHelp = defaultCliHelp,
  tools = TOOLS,
  workSplits = Object.keys(WORKLOAD.profiles),
  efforts = [...VALID_EFFORTS, 'auto'],
} = {}) {
  const contracts = collectDocContracts(documents);
  const errors = [];
  const toolNames = new Set([...tools.map((tool) => tool.name), 'board_post', 'board_read', 'board_ask',
    'board_roster', 'board_wait', 'board_publish_view', 'board_join', 'board_swarm', 'board_task']);
  for (const name of contracts.mcpTools) {
    if (!toolNames.has(name)) errors.push(`unknown MCP tool ${name}`);
  }
  const swarm = tools.find((tool) => tool.name === 'gpt_swarm');
  const swarmEnums = new Set(swarm?.inputSchema?.properties?.action?.enum || []);
  for (const action of contracts.swarmActions) {
    if (!swarmEnums.has(action)) errors.push(`unknown gpt_swarm action ${action}`);
  }
  for (const split of contracts.workSplits) {
    if (!workSplits.includes(split)) errors.push(`unknown work split ${split}`);
  }
  for (const effort of contracts.efforts) {
    if (!efforts.includes(effort)) errors.push(`unknown effort ${effort}`);
  }
  const seen = new Set();
  for (const reference of contracts.cli) {
    const key = `${reference.command}:${reference.flags.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let help;
    try {
      help = commandHelp(reference.command, cliHelp);
    } catch (error) {
      errors.push(`unknown CLI command ${reference.command}: ${error.message}`);
      continue;
    }
    for (const flag of reference.flags) {
      if (!help.includes(flag)) errors.push(`unknown CLI flag ${flag} on ${reference.command}`);
    }
  }
  return { contracts, errors };
}

export function compareTrees(left, right, { ignore = [] } = {}) {
  const ignored = (path) => ignore.some((pattern) => typeof pattern === 'function' ? pattern(path) : path === pattern);
  const files = (root) => walkFiles(root).map((path) => relative(root, path)).filter((path) => !ignored(path)).sort();
  const leftFiles = files(left);
  const rightFiles = files(right);
  const errors = [];
  for (const path of [...new Set([...leftFiles, ...rightFiles])].sort()) {
    const leftPath = join(left, path);
    const rightPath = join(right, path);
    const leftExists = leftFiles.includes(path);
    const rightExists = rightFiles.includes(path);
    if (!leftExists || !rightExists) {
      errors.push(`missing ${leftExists ? 'right' : 'left'} file ${path}`);
      continue;
    }
    if (!readFileSync(leftPath).equals(readFileSync(rightPath))) errors.push(`content drift ${path}`);
  }
  return errors;
}

export const agentDocRoots = AGENT_DOC_ROOTS;
export const cliChoices = CLI_CHOICES;
