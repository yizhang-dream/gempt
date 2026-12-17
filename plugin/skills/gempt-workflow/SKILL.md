---
name: gempt-workflow
description: Write and run dynamic programmable cross-harness workflow scripts via `gpt_swarm(action="workflow")` or `gempt workflow run`: orchestrate Codex, Claude Code, Gemini CLI, OpenCode, Pi, and Magpie models with `phase`, `log`, `harness`/`agent`, `ask`, `parallel`, `pipeline`, `handoff`, `merge`, `git`, and `trajectory`. Use when the orchestration logic itself is code (loops, ping-pong reviews, multi-harness races, conditional failover, or staged fan-out) instead of a fixed hardcoded pipeline.
---

# Dynamic Cross-Harness Workflows (`gempt-workflow`)

Instead of locking into a hardcoded collaboration template, write a short async JS script (inline `script` or `script_path`) and run it via:

- **MCP**: `gpt_swarm(action="workflow", script="...", description="...", args={...}, cwd="...", wait_sec=0..10)` (or `op="list"` to discover versioned flows, or pass a flow name via `script_path`)
- **CLI**:
  - `gempt workflow run <flow-name|script.mjs> [--prompt "..."] [--cwd <dir>] [--args-json '{"..."}'] [--wait]`
  - `gempt workflow list [--cwd <dir>]`
  - `gempt workflow trace <run_id> [--markdown]`

Top-level `await` is supported with zero imports. All primitives are injected into the script scope.
When the workflow takes longer than `wait_sec`, it returns `{ run_id, wait_command }` — wait for completion using `run_command(CommandLine=wait_command, WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)`.

## Model choice and budgets

The main conversation can pass `model="provider/id"` directly to `gpt_run`, single-model `gpt_ask` or `gpt_swarm`. Outside Autopilot, get Magpie IDs with `gpt_swarm(action="models", all=true)`. Omit `model` for the configured Gemini pairing or Magpie subscription discovery. In scripts, set `model` on each `harness` or `ask` that requires a specific model.

GemPT never downgrades model, tier or effort for cost. The soft threshold sets `budget_pressure` and emits a warning. The hard cap still blocks dispatch. An unpinned model can fail over on a 429 quota limit.

## Primitives

| Primitive | Behavior |
| :--- | :--- |
| `phase(name)` | Starts a named phase; logs and harness runs group under it in the GemPT sidecar UI. |
| `log(...args)` | Appends a structured line to `Logs:` and live UI. |
| `print(...args)` / `console.log(...)` | Writes to the workflow `Output:` section. |
| `harness(spec, opts?)` / `agent(spec, opts?)` | Defines a cross-harness worker. Accepts either an object or `'cli/model'` shorthand (e.g. `harness('codex/gpt-6.2-sol', { workspace: 'share' })`, `readonly: true` alias for `access: 'inspect'`). Lazy: nothing runs until awaited or called. |
| `ask(spec, schema?)` | Fast synchronous consult or multi-model consultation (`mode: 'consult' \| 'consensus' \| 'challenge' \| 'codereview'`, `models`, `tier`, `file_paths`, `schema`). |
| `synthesize(specs, opts)` | Runs multiple harnesses in parallel (forced read-only `access: 'inspect'`), anonymizes outputs as `Proposal A/B/...` to reduce author bias, and synthesizes a unified plan via `judge` (or `ask()`). |
| `refine(target, opts)` | Evaluator-Optimizer loop: builds a compact L0 Git change manifest, evaluates `target` via an LLM harness (preserving cross-round `session_id` + `Scope Freeze` on round > 1) or deterministic JS function, and loops fixes until `pass`, `blocked`, or `maxRounds`. |
| `parallel(items, fn?)` | Runs all items concurrently and returns results in item order. **Fail-fast**: if one fails, sibling runs in that `parallel()` scope are automatically interrupted. |
| `pipeline(items, fn)` | Runs `fn(item, index)` sequentially and returns results in item order. |
| `handoff(fromNode, opts?)` | Builds a branch-resilient `HandoffPacket` (with per-file Git blob-hash validation) to transfer work cleanly to a different CLI harness. |
| `git.diff(target?)` / `git.status(target?)` | Reads real diff/status from a harness worktree or primary repo. |
| `merge(target, { verify_cmd, three_way, keep })` | Creates a rollback-safe checkpoint, applies the worktree into `CWD`, runs optional `verify_cmd`, and rolls back automatically on verification failure. |
| `trajectory({ last, types, tools })` | Reads prior host conversation steps recorded before the workflow started. |
| `trace` | Live profiler: `trace.snapshot()`, `trace.mermaid()`, `trace.markdown()`, `trace.upsertIn(md)` (idempotent cost/timing/Mermaid execution graph). |

Globals: `args`, `prompt`, `CWD`, `cwd`, `WORKFLOW_ID`, `workflowId`, `CONVERSATION_ID`, `WORKSPACES`.

## Repo-Local Versioned Flows (`.gempt/flows/`)

Save reusable team workflows in `<repo>/.gempt/flows/<name>/flow.mjs` (or `~/.config/gempt/flows/<name>/flow.mjs`) with an `export default async function ({ harness, synthesize, refine, merge, prompt, trace }) { ... }`.
Sibling `.md` and `.txt` prompt assets can be imported directly as strings:
```js
import spec from './spec.md';
export default async function ({ harness, synthesize, refine, merge, prompt }) {
  const plan = await synthesize(['codex', 'claude'], { prompt: `${spec}\n\nTask: ${prompt}` });
  const coder = harness('codex', { workspace: 'share' });
  await coder.run(plan.synthesis);
  const verdict = await refine(coder, { evaluator: 'claude', maxRounds: 2 });
  if (verdict.passed) await merge(coder, { verify_cmd: 'npm test' });
  return verdict;
}
```
Run by name: `gempt workflow run <name> --prompt "..."` or `gpt_swarm(action="workflow", script_path="<name>", args={ prompt: "..." })`.

## Single-Use vs Stateful Multi-Turn Harnesses

- **Single-use**: `const files = await harness({ cli: 'gemini', access: 'inspect', prompt: 'List files', schema: { type: 'array', items: { type: 'string' } } });`
- **Stateful multi-turn** (keeps `session_id` and isolated `worktree` across turns):
  ```js
  const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
  await coder.run('Implement the fix');
  await coder.run('Address reviewer blockers');
  ```
- Ephemeral `'share'` worktrees are automatically cleaned up when the workflow finishes (or on `await coder.close()`), unless `coder.keep()` or `merge(coder, { keep: true })` is called.

## Structured `schema` Enforcement

Pass any JSON Schema object (or JSON string) as `schema`:
- **Codex (`app-server`)**: enforces natively via `turn/start.outputSchema`.
- **Claude Code**: enforces natively via `--json-schema` when supported by the installed CLI.
- **All other CLIs / fallback**: injects a `<gempt_result_json>` contract, validates the parsed result, and runs 1 hot-session `repair` turn on the same `session_id` if malformed.

## Patterns You Can Compose Dynamically

### 1. Dual-Harness Critique + Ping-Pong Convergence
```js
phase('Plan & Critique');
const [planA, planB] = await parallel([
  harness({ cli: 'codex', access: 'inspect', prompt: 'Draft refactor plan', schema: { type: 'string' } }),
  harness({ cli: 'claude', access: 'inspect', prompt: 'Draft refactor plan', schema: { type: 'string' } }),
]);
const plan = await ask({ goal: `Synthesize the strongest plan:\nA:\n${planA}\nB:\n${planB}` });

phase('Implement & Review Loop');
const coder = harness({ cli: 'codex', role: 'Builder', workspace: 'share' });
await coder.run(`Implement:\n${plan}`);
const reviewer = harness({ cli: 'claude', role: 'Reviewer', access: 'inspect', cwd: coder.worktree });

for (let round = 1; round <= 3; round++) {
  const verdict = await reviewer.run(`Adversarially review:\n${git.diff(coder)}`, {
    type: 'object',
    properties: { approved: { type: 'boolean' }, blockers: { type: 'array', items: { type: 'string' } } },
    required: ['approved', 'blockers'],
  });
  log(`Round ${round}: approved=${verdict.approved}, blockers=${verdict.blockers.length}`);
  if (verdict.approved) break;
  await coder.run(`Fix blockers:\n${verdict.blockers.join('\n')}`);
}
await merge(coder, { verify_cmd: 'npm test' });
```

### 2. Cross-Harness Failover Handoff
```js
const primary = harness({ cli: 'codex', workspace: 'share' });
try {
  await primary.run('Refactor auth middleware');
  await merge(primary, { verify_cmd: 'npm test' });
} catch (err) {
  log(`Primary failed (${err.message}); handing off to Claude in same worktree`);
  const backup = harness({ cli: 'claude', cwd: primary.worktree });
  await backup.run(`Take over and finish:\n${handoff(primary, { reason: err.message })}`);
  await merge(primary, { verify_cmd: 'npm test' });
}
```
