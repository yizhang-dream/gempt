# GemPT v1.0.2

> **Dual-Engine Orchestration for Antigravity × GPT & 11 Pluggable Execution CLIs**
>
> Keep Gemini in the foreground for architecture discussions and visual verification while delegating heavy engineering work to GPT/Codex and 11 execution CLIs — complete with isolated Git worktrees, native thread-fork context reuse, 6-tier proportional work splitting, four-layer Autopilot orchestration, and a unified Swarm / Hive workbench.

[中文文档](./README.md) · [Antigravity Plugin README](./plugin/README.md) · [Releases](https://github.com/Tesla-SHT/gempt/releases) · [Third-Party Licenses](./THIRD_PARTY_LICENSES.txt)

[![Watch GemPT Promo Video (01:46 · 1080p30)](./docs/promo_cover.jpg)](https://github.com/Tesla-SHT/gempt/releases/download/v0.11.1/gempt_v0110_lumin_1080p30.mp4)

> Click the cover above to watch / download the promo video ([gempt_v0110_lumin_1080p30.mp4](https://github.com/Tesla-SHT/gempt/releases/download/v0.11.1/gempt_v0110_lumin_1080p30.mp4) · 1080p30).

GemPT enables Gemini to consult any delegate model available in Magpie (`gpt_ask`), delegate repository inspection and coding tasks through the Codex execution service (`gpt_run`), and observe or steer runs in real time in the **GemPT** side pane (`gpt_ctl`), routed through your local [Magpie](https://github.com/yetone/magpie) gateway.

Runtime code uses only Node.js built-in modules (`>= 22.13.0`). The GemPT panel ships prebuilt with full third-party license notices in [THIRD_PARTY_LICENSES.txt](./THIRD_PARTY_LICENSES.txt).

## v1.0.2 Highlights

- **Six-tier proportional work split & four-layer Autopilot.** From `gemini` to `autopilot`, work is allocated by GPT’s fresh-token share. `Human → Gemini → GPT Lead → GPT Workers` coordinate through `board_join`, child waits, and lineage usage aggregation, with parent-child hierarchy in the sidebar.
- **Core architecture & storage overhaul.** SQLite indexed run storage and concurrency fixes; Evolution Round adds verification gates, `owned_paths`, DAG orchestration, ACP / stdio-duplex, a circuit breaker, dead-run reclamation, fresh-cache v2, and a refactored Overview.
- **R1–R8 performance & cache improvements.** Dual-side prompt-cache key sharing, hot-session reuse, runner probe short-circuiting and capability caching, and zero-pollution dynamic metadata.
- **Pluggable CLIs & bidirectional control.** Pi / Step runners, Claude duplex steering, Gemini Board MCP, session routing policies and named presets, plus managed Codex Desktop/CLI instance isolation.

## Prerequisites

- **Node.js `>= 22.13.0`**
- **Magpie `>= 0.1.1340`** ([yetone/magpie](https://github.com/yetone/magpie) / [usemagpie.ai](https://usemagpie.ai)), connected to at least one chat model. GPT is recommended. Set the gateway address in GemPT if using a custom endpoint.
- **Magpie-side GemPT plugin `1.0.2`**: hosts the `Plugins → GemPT` control page and manages the shared Codex `app-server` (installing Codex CLI alone cannot replace it).
- **Codex CLI** (`npm install -g @openai/codex`, tested with `0.164.0`): required for `gpt_run` repository execution (optional if you only use `gpt_ask`).
- **Git**: required when using `workspace="share"` for isolated worktrees.

## Quick Start (From Scratch)

### 1. Install the Magpie Plugin

Search for **GemPT** directly in the Magpie Plugin Marketplace, or install from the CLI:

```bash
# Recommended: install from the GitHub release tag
magpie plugin add github:Tesla-SHT/gempt#v1.0.2
```

> **Note:** `gempt` is not yet published on the npm registry; do not run bare `magpie plugin add gempt` yet (it returns 404).

Open **Plugins → GemPT** in Magpie and click **Enable model pairing** (or run `gempt init`).

### 2. Install the Antigravity Plugin

In **Plugins → GemPT → Overview → Client connections**, expand **Enable Antigravity integration**. Review the two destinations and confirm. A sandboxed frame offers a standalone console link you can open or copy. Open a new Antigravity session after installation. Magpie-only users can skip this step.

Installation targets the account running Magpie. For a custom layout, set `GEMPT_AGY_PLUGIN_DIR` (the full GemPT plugin directory) and optionally `GEMPT_BIN_DIR` (the command directory) in Magpie's environment, then restart Magpie. Gateway configuration is independent. If Antigravity is on another machine, run the command below there and configure a reachable gateway.

```bash
# Recommended: one-command install from the GitHub release tag
npx --yes github:Tesla-SHT/gempt#v1.0.2 install-agy
```

> **Note:** Since `gempt` is not yet published on the npm registry, use the GitHub tag above or install from a local checkout (bare `npx --yes gempt@1.0.2 install-agy` is not yet active).

From a local checkout:
- **Linux / macOS**: `bash install.sh`
- **Windows PowerShell**: `powershell -ExecutionPolicy Bypass -File .\install.ps1`
- **Build a portable Marketplace bundle**: `npm run build:agy-plugin` (outputs self-contained `dist/agy-plugin/`, supports `--out <dir>`, using `${PLUGIN_ROOT}` and relative hook paths)

If `~/bin` is not on your `PATH`, add it to invoke bare `gempt-wait`, or execute the exact `wait_command` returned by `gpt_run` (which includes a fully-quoted fallback).

> **Note:** When the Antigravity plugin is enabled, `rules/AGENTS.md` stays active for conversations. Disable the plugin in Customizations to turn it off.

### 3. Verify First Run

```bash
gempt discover
gempt init --non-interactive
```

Then verify in Antigravity:
1. Consultation: `gpt_ask(goal="Reply with OK")`
2. Read-only delegation: `gpt_run(goal="Summarize repository layout", cwd="/path/to/repo", access="inspect")`, then execute the returned `wait_command` via `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)`.

## MCP Tools

| Antigravity stdio (`gempt_gempt`) | Magpie HTTP | Purpose |
| --- | --- | --- |
| `gpt_run` | `gempt_run` | Async Codex execution. Use `access="inspect"` (read-only) or `access="change"` (edits/tests). For parallel edits on the same Git repo, pass `access="change"` + `workspace="share"` (checked out from committed `HEAD`; disallowed with `access="inspect"`). |
| `gpt_ask` | `gempt_ask` | Synchronous consultation with optional `cwd`, `file_paths`, and `session_id`. Use `tier="chore"` for utility tasks such as summarization. |
| `gpt_ctl` | `gempt_ctl` | `status`, `steer`, `interrupt`, or `reply` to `ask_gemini`. Terminal single-run status returns a compact receipt. Set `full: true` for the full `msg`. Open [GemPT](sidecar://gempt/gempt_live/) in Antigravity to switch between Live, Overview (including settings), Requests, and Sessions. |

The main conversation can pass a Magpie `provider/id` such as `model="codex/gpt-6.2-sol"` to `gpt_run`, `gpt_ask`, or `gpt_swarm`. Outside Autopilot, list IDs with `gpt_swarm(action="models", all=true)`. On `gpt_ask`, use `model` alone for a single consult. For consensus, challenge, or code review, pass a `models` array or omit both selection fields.

New MCP calls use the configured Gemini family pairing. The default pairing discovers the Magpie subscription model. Pass `gemini_family` when you know it or `tier` to select a configured tier. An explicit `model` takes precedence over both and reports tier `explicit`. Resuming a single-model session keeps its model unless you supply a new `model`.

Economist manages cache reuse, checkpoint rollback, compaction and handoff. It never downgrades model, tier or effort to save money. `auto_effort` adjusts reasoning effort only. Soft budget limits warn and hard limits block dispatch. A 429 quota limit can trigger failover when `model` is omitted.

The **中 / EN** control switches the interface immediately. Use **Overview → Connection & Advanced Settings** to follow the browser language, configure a local or remote Magpie gateway, test an unsaved connection, set model and Codex options, or reset defaults. The reset keeps the current gateway by default. A remote gateway can use a saved API key. To read its key from an environment variable, set `GEMPT_TRUSTED_GATEWAY` to the gateway's base URL in the GemPT process environment.

## Control Panel

- **Native Swarm kernel and Workbench.** Assign workers with `gpt_swarm` and exchange messages by channel with `gpt_board`. Single tasks automatically appear in the conversation’s workbench. Manage channels on the Board, inspect the Hive in Graph, or export the Mentions replay as a GIF. Manual AGY `/swarm` workers use the same work split.
- **MCP orchestration for Antigravity.** In **Plugins → GemPT**, pair Hydrogen, Neon, and Carbon with any model listed by the Magpie gateway (including custom Magpie group IDs you manage yourself; repository runs require Responses and tool support) or let Magpie discover the subscription model. The panel also controls reasoning effort, execution permissions, and Swarm, and shows actual token share. Use `/gempt` for orchestration and `/gempt-chore` for utility consultations.
- **Work split.** Work split uses GPT’s share of fresh tokens (uncached input and output). `gemini` (0%) stays in Gemini. `assist` (~15%) adds consultation and one read-only inspection per turn. `copilot` (~35%) lets both sides edit with Gemini coordinating. `balanced` (~50%) shares orchestration and delegates workspace writes. `delegate` (~80%) gives GPT execution while Gemini retains Swarm orchestration. `autopilot` (~92%) lets Gemini dispatch one GPT lead, which can delegate, join and verify helpers. Worker depth, active seats, sandbox ceilings and host conversation attribution apply across new launches and Board wakes.
- **Concurrency.** The independent `routing_policy.concurrency` setting controls the active GPT worker cap and helper depth (`max_depth`). `solo` allows 1 active worker and depth 0. `auto` (the default) allows 3 active workers and depth 1. Use 0–1 for localized work and 2–3 for parallelizable or high-risk work. `parallel` allows 6 active workers and depth 1. Proactively assign 2–4 workers when the work can proceed independently. An explicit request such as “use parallel workers” lifts the configured active worker cap for that turn and permits one level of helpers in `solo`.
- **Delegation by scope.** Use synchronous `gpt_ask(file_paths)` for review of 1–5 known files, and `gpt_run` or one Swarm worker for a localized change. For multi-worker assignments, use one-to-many `gpt_swarm` and assign workers by file or domain. Workers hand off directly via `@peer [handoff]` on `gpt_board`.

## Security & Permissions

- Magpie HTTP MCP defaults to `exec: false` (read-only `inspect`, `ask`, and `ctl`). Enable `exec: true` explicitly to allow HTTP clients to write.
- Antigravity stdio `gpt_run` defaults to `access="change"` under the configured Codex sandbox (default `workspace-write`). Set `GEMPT_WORKSPACE_ROOT` to restrict allowed directories.
- `workspace="share"` is blocked for `access="inspect"`, disables target repository Git hooks during `git worktree add`, checks out committed `HEAD` (uncommitted edits stay in the source tree), and verifies worktree ownership. Reclaim clean merged worktrees safely with `gempt prune-worktrees <repo>`.
- The GemPT panel defaults to `scope="session"` and does not leak other conversations' runs when unbound (pass `scope="all"` explicitly to list all workspace runs).

## Upgrade & Uninstall

- **Upgrade**: update **GemPT** in the Magpie Plugin Marketplace (or re-run `magpie plugin add github:Tesla-SHT/gempt#<tag>`) and run `npx --yes github:Tesla-SHT/gempt#<tag> install-agy`.
- **Uninstall**: remove `gempt` from Magpie Plugins, uninstall `gempt` from Antigravity Customizations (or delete `~/.gemini/config/plugins/gempt`), remove `~/bin/gempt-wait*`, and optionally delete `~/.config/gempt/`.

## Development & Verification

```sh
npm test
npm run build:agy-plugin
npm pack --dry-run
```
