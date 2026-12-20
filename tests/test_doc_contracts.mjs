import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAgyPlugin } from '../scripts/build-agy-plugin.mjs';
import {
  compareTrees, readAgentDocs, validateDocContracts,
} from '../scripts/doc-contract.mjs';

test('agent-facing docs reference live CLI, MCP, work-split and effort contracts', () => {
  const result = validateDocContracts(readAgentDocs());
  assert.deepEqual(result.errors, []);
  assert.ok(result.contracts.cli.length > 0);
  assert.ok(result.contracts.mcpTools.includes('gpt_run'));
  assert.ok(result.contracts.workSplits.includes('autopilot'));
});

test('doc contract guard rejects a removed CLI flag and MCP tool', () => {
  const docs = [{ text: '`gempt workflow run --removed-flag` gpt_removed_tool' }];
  const result = validateDocContracts(docs, {
    cliHelp: () => 'Usage: gempt workflow run --prompt TEXT',
    tools: [{ name: 'gpt_swarm', inputSchema: { properties: { action: { enum: ['status'] } } } }],
  });
  assert.ok(result.errors.some((error) => error.includes('unknown CLI flag --removed-flag')));
  assert.ok(result.errors.some((error) => error.includes('unknown MCP tool gpt_removed_tool')));
});

test('doc contract parser keeps valid generated wait flags and allows unrelated prose', () => {
  const docs = [{ text: 'Unrelated text with `--not-a-cli-flag` is ignored. `gempt-wait --children <run_id>`.' }];
  const result = validateDocContracts(docs, { cliHelp: () => 'Usage: gempt-wait --children RUN_ID' });
  assert.deepEqual(result.errors, []);
});

test('portable plugin builds are byte-for-byte synchronized', async () => {
  const root = mkdtempSync('/dev/shm/gempt-doc-contract-');
  const first = join(root, 'first');
  const second = join(root, 'second');
  try {
    await buildAgyPlugin({ outDir: first });
    await buildAgyPlugin({ outDir: second });
    assert.deepEqual(compareTrees(first, second), []);

    writeFileSync(join(second, 'rules', 'AGENTS.md'), `${readFileSync(join(second, 'rules', 'AGENTS.md'), 'utf8')}\nsynthetic drift\n`);
    assert.ok(compareTrees(first, second).some((error) => error.includes('rules/AGENTS.md')));

    cpSync(join(first, 'rules', 'AGENTS.md'), join(second, 'rules', 'AGENTS.md'));
    writeFileSync(join(second, 'runtime', 'package.json'), '{}\n');
    assert.deepEqual(compareTrees(first, second, { ignore: ['runtime/package.json'] }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
