# GemPT「跨 Harness 版原生 Workflow」1:1 源码对照设计方案

> **对照基准**：
> - **目标范式真源**：Antigravity 原生 `run_workflow` 官方规范 [run-workflow/SKILL.md](file:///home/cvgluser/.gemini/antigravity/builtin/skills/run-workflow/SKILL.md)（L1–L202）
> - **宿主底座真源**：GemPT `main`（`ae6043d`）现存 `core/*.mjs`、`magpie_plugin/lib/*.mjs`、`bin/gempt.mjs`
> - **设计原则**：不写死任何双代理/乒乓/铁三角固定套路；把控制流交给 AI 现场编写的短异步脚本，把每个节点的执行权交给任意 CLI Harness（Codex / Claude Code / Gemini CLI / OpenCode / Pi 等），并 **100% 复用 GemPT 既有运行库、级联回收、Worktree、HandoffPacket 与侧栏父子血缘 UI**。

---

## 一、1:1 源码对照矩阵（原生 `run_workflow` ↔ GemPT 现存源码）

| 原生 `run_workflow` 能力（`SKILL.md` 行号） | GemPT 现存源码直接复用点（精确路径:行号） | 源码实测缺口 / 必避陷阱 |
| :--- | :--- | :--- |
| **1. 脚本输入与同步快返**<br/>`Script` / `ScriptPath` 互斥、`Args`、`Cwd`、`Description`、`WaitMsBeforeAsync` (0–10s)（`SKILL.md:22-39`） | [core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L555-L595) `dispatchRun`（支持 `waitSec`）、[core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L290-L321) `waitForRuns`、`buildWaitCommand`、[bin/gempt.mjs](file:///home/cvgluser/workspaces/gempt/bin/gempt.mjs#L663-L704) | 尚无独立 Workflow 脚本执行器与父 Run 类型（需新增 `kind: 'workflow'` 父 Run，复用 `gempt-wait <wf_run_id>` 唤醒） |
| **2. 延迟执行 & 多轮有状态 `agent()`**<br/>`await agent(prompt, schema)` 单次（重复 await 返回缓存）；`a = agent(...); await a(p1); await a(p2)` 多轮串行保上下文；失败抛错但对象仍可用（`SKILL.md:66, 97-123`） | [core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L585-L587) `session_id` 续聊 + [core/runners/codex.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/codex.mjs#L165-L194) / [claude.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/claude.mjs#L164-L170) / [gemini.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/gemini.mjs#L163-L190) 原生 `--resume` / thread 复用 | **陷阱 ①**：[core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L692-L698) 在 `autopilot` 下强限 `activeLeadRoots === 0`；子 Run 必须带 `parent_run_id = wfRunId` 归属到 Workflow 谱系，才能在不撞 `autopilot` 单活锁的前提下合法并行派生 |
| **3. 强类型 `schema` 校验返回值**<br/>`schema` 必填（JSON Schema），返回解析后的结构化对象供代码做 `if`/`for`/`while` 控制流（`SKILL.md:82-86`） | [core/runners/codex.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/codex.mjs#L113)、[claude.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/claude.mjs#L54)、[gemini.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/gemini.mjs#L57) 均声明 `structuredOutput: true` | **陷阱 ②（实测假朋友）**：上述 `structuredOutput: true` 仅指 CLI 输出 JSONL 事件流，**三者均未透传 JSON Schema 约束！** [app-server-run.mjs](file:///home/cvgluser/workspaces/gempt/magpie_plugin/lib/app-server-run.mjs#L704) `turn/start` 缺 `outputSchema`；[claude.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/claude.mjs#L122-L145) 缺 `--json-schema`；其余 CLI 需统一尾块 JSON 契约 + 校验失败 1 轮 `repair` 纠偏 |
| **4. `workspace`: `inherit` \| `share` \| `branch`**<br/>`share`/`branch` 为临时隔离工作区，节点退出或 Workflow 结束时清理，合入靠显式动作（`SKILL.md:75-81`） | [core/worktrees.mjs](file:///home/cvgluser/workspaces/gempt/core/worktrees.mjs#L252-L917) 已完整实现 `ensureShareWorktree`、`ensureBranchWorkspace`、`diffShareWorktree`、`applyShareWorktree`、`discardShareWorktree`、`removeBranchWorkspace` | **陷阱 ③**：[core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L563-L567) 当前硬限制 `['inherit', 'share']`（漏放 `branch`），且硬禁止 `share + inspect`；Workflow 层需接通 `branch`，并维护 `ephemeralWorktrees` 列表在 `finally` 中安全回收（显式 `keep()`/`merge()` 的除外） |
| **5. `parallel()` Fail-Fast & 父退级联取消**<br/>`parallel` 任一失败取消其余并按原序返回；父会话停止则中止所有运行中子代理（`SKILL.md:67, 177-178`） | [magpie_plugin/lib/exec-worker.mjs](file:///home/cvgluser/workspaces/gempt/magpie_plugin/lib/exec-worker.mjs#L108-L123)（子 worker 每 1 秒轮询 `parent_run_id`，父终止自动 `interruptRun`）+ [core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L394-L428) `cascadeChildRuns` / `interruptRun` | **陷阱 ④**：[core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L395) 与 [L265](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L265) 的 `cascadeChildRuns` 当前检查 `if (!parent.swarm_id) return []`！必须放宽为 `if ((!parent.swarm_id && parent.kind !== 'workflow') || ...)`，同时让 `dispatchRun`（[L812](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L812)）接受显式 `parentRunId` |
| **6. `phase(name)` & `log()` & 实时 UI 卡片**<br/>按阶段分组展示日志和 Agent 卡片（`SKILL.md:64-65, 101-103`） | [core/live-service.mjs](file:///home/cvgluser/workspaces/gempt/core/live-service.mjs#L148-L209) + 侧栏已有的父子行层级（`data-run-id`/`data-parent-run-id`）与谱系 Token/成本汇总 | Workflow 父 Run 在自身 `state.json` 维护 `progress.phases: [{ name, started_at, logs, run_ids }]`，侧栏几乎零结构改动就能按 Phase 折叠展示各异构 CLI 子卡 |
| **7. `ask()` 轻量多模型咨询 / 投票**<br/>（GemPT 超越原生 `run_workflow` 的增量） | [core/consensus.mjs](file:///home/cvgluser/workspaces/gempt/core/consensus.mjs#L738) `runMultiModelConsultation` + [core/mcp-server.mjs](file:///home/cvgluser/workspaces/gempt/core/mcp-server.mjs#L26-L71) | 补 `schema` 解析支持即可在脚本里直接做低延迟异构裁判/投票 |
| **8. `handoff()` 跨 Harness 防漂移交棒**<br/>（GemPT 独有核武器） | [core/handoff-packet.mjs](file:///home/cvgluser/workspaces/gempt/core/handoff-packet.mjs#L333-L719) `createHandoffPacket` + `validateHandoffPacket` + `renderHandoffPacketPrompt` | 现有模块直接可用，包装成 `handoff(fromNode, { note })` 即可从失败或完工的 Codex 节点无缝交棒给 Claude/Gemini（含逐文件 blob-hash 防漂移） |
| **9. `trajectory()` 读取宿主历史步骤**<br/>只读拉取 workflow 启动前的上文步骤，避免重跑慢命令（`SKILL.md:69, 141-168`） | [core/live-service.mjs](file:///home/cvgluser/workspaces/gempt/core/live-service.mjs#L446-L455) `antigravityApplicationData` + `readCoordinatorActivity` + [core/host-context.mjs](file:///home/cvgluser/workspaces/gempt/core/host-context.mjs) | 已有 Antigravity 宿主路径解析，只需增加只读切片读取当前 `transcript.jsonl`（限 workflow 启动前的步骤） |
| **10. 安全与无审批门禁**<br/>Workflow 内无法弹窗问用户，需要人工审批的调用直接拒绝（`SKILL.md:137-138`） | [core/approval-gate.mjs](file:///home/cvgluser/workspaces/gempt/core/approval-gate.mjs) + [core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs#L108) `runWithinRoot` | 沿用 `GEMPT_WORKSPACE_ROOT` 越界校验，对 `approval-gate` 命中需审批动作在 Workflow 模式下显式 fail-fast 返回 `ApprovalDeniedError`（除非显式配置 `allow_interactive_ask`） |

---

## 二、整体运行时架构（零第三方依赖 Node ESM）

```mermaid
flowchart TB
    Caller["AI 主控 / 人类<br/>MCP (gpt_swarm action='workflow' 或 gpt_workflow)<br/>或 CLI (gempt workflow run script.mjs)"]
    Caller -->|"Script / ScriptPath + Args + Cwd + wait_sec"| Parent["Workflow 父 Run<br/>sessionsDir/runs/&lt;wfRunId&gt;/state.json<br/>(kind: 'workflow', progress.phases)"]
    Parent -->|"spawn 隔离 Node 子进程<br/>注入全局原语 + top-level await"| VM["core/workflow-worker.mjs<br/>phase / log / harness / ask / parallel / pipeline / handoff / merge / git / trajectory"]

    VM -->|"dispatchRun(parentRunId=wfRunId)<br/>+ outputSchema"| R1["Codex CLI (app-server)<br/>原生 turn/start.outputSchema"]
    VM -->|"dispatchRun(parentRunId=wfRunId)<br/>+ --json-schema"| R2["Claude Code<br/>--output-format stream-json"]
    VM -->|"dispatchRun(parentRunId=wfRunId)<br/>+ 尾块契约 + repair"| R3["Gemini / OpenCode / Pi / ...<br/>(其余 9 种 CLI)"]
    VM -->|"runMultiModelConsultation"| Ask["Magpie 同步多模型 ask()"]

    R1 & R2 & R3 -->|"parent_run_id 1s watchParent"| Cascade["父取消/失败 → 自动级联 interruptRun<br/>+ 回收 ephemeral worktree"]
    Parent -->|"progress.phases + lineage"| UI["GemPT 侧栏 Live UI<br/>按 Phase 分组展示异构节点"]
```

---

## 三、三层强类型 `schema` 保底设计（核心难点解）

为了保证脚本里写 `if (verdict.approved) break;` 绝对可靠，新增 `core/workflow-schema.mjs`（零依赖 JSON Schema 校验子集，覆盖 `type` / `properties` / `required` / `items` / `enum` / `minimum` / `maximum` / `additionalProperties`），执行时按 CLI 能力自动分三层：

1. **Tier 1 · Codex `app-server` 原生强约束**：
   - 在 [magpie_plugin/lib/app-server-run.mjs](file:///home/cvgluser/workspaces/gempt/magpie_plugin/lib/app-server-run.mjs#L704) 的 `turn/start` 请求体增加 `...(outputSchema ? { outputSchema } : {})`（已通过 `openai/codex-plugin-cc` `scripts/lib/codex.mjs:1141` 验证为服务端一等字段），同时对后台非流式 Workflow 节点按需启用 `optOutNotificationMethods` 降噪。
2. **Tier 2 · Claude Code 原生 `--json-schema`**：
   - 在 [core/runners/claude.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/claude.mjs#L122-L145) 用现成的 `cliSupportsFlag(cliPath, /--json-schema\b/)` 探测，支持时直接透传 `--json-schema <JSON.stringify(schema)>`。
3. **Tier 3 · 通用尾块契约 + 单次热会话 `repair` 纠偏（其余 CLI 及兜底）**：
   - 节点未支持原生 schema 时，在 prompt 末尾注入严格 `<gempt_result_json>` 尾块指令；
   - 返回后用 `validateJsonSchema(parsed, schema)` 校验；若解析或校验失败，**不重跑任务**，直接复用同一 `session_id` 发一轮极短 `repair` prompt（仅贴出 schema 报错路径，要求只输出合法 JSON），仍失败则抛出带详情的 `SchemaValidationError` 供脚本 `try/catch` 处理。

---

## 四、最小源码改动清单（高内聚、不制造上帝文件）

| 文件 | 变更类型 | 精确职责 |
| :--- | :--- | :--- |
| `core/workflow-schema.mjs` | **新增**（~180 行） | 零依赖 JSON Schema 校验器 + JSON 提取器 + Tier 3 纠偏 prompt 生成 |
| `core/workflow-runtime.mjs` | **新增**（~350 行） | Workflow 父 Run 生命周期、`phase`/`log`/`harness`/`ask`/`parallel`/`pipeline`/`handoff`/`merge`/`git`/`trajectory` 原语实现、fail-fast 取消与 ephemeral worktree 清理、可选节点级断点缓存 |
| `core/workflow-worker.mjs` | **新增**（~120 行） | 独立子进程脚本装载器（支持 inline `Script` 与 `ScriptPath`，包装为 `AsyncFunction` 支持 top-level `await`、精确错误行号映射、stdout/stderr 捕获与 `Output:`/`Logs:` 落盘） |
| [core/runs.mjs](file:///home/cvgluser/workspaces/gempt/core/runs.mjs) | **小改**（~25 行） | ① `dispatchRun` 接受显式 `parentRunId` / `workflowId` / `outputSchema` 并放行 `workspace='branch'`；② `cascadeChildRuns`（L395）与 `refreshRun`（L265）对 `kind === 'workflow'` 放行级联回收 |
| [magpie_plugin/lib/app-server-run.mjs](file:///home/cvgluser/workspaces/gempt/magpie_plugin/lib/app-server-run.mjs) | **小改**（~15 行） | `runAppServer` 接收 `outputSchema` 并在 L704 `turn/start` 透传 |
| [core/runners/codex.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/codex.mjs) & [claude.mjs](file:///home/cvgluser/workspaces/gempt/core/runners/claude.mjs) | **小改**（~15 行） | 透传 `ctx.outputSchema`（Codex 进 `runAppServer`，Claude 探测 `--json-schema`） |
| [bin/gempt.mjs](file:///home/cvgluser/workspaces/gempt/bin/gempt.mjs) + [core/tool-schemas.mjs](file:///home/cvgluser/workspaces/gempt/core/tool-schemas.mjs) + [core/mcp-server.mjs](file:///home/cvgluser/workspaces/gempt/core/mcp-server.mjs) | **小改**（~40 行） | 挂载 `gempt workflow run` CLI 与 MCP 入口（挂在 `gpt_swarm(action="workflow")` 或独立 `gpt_workflow`，二选一） |
| `plugin/skills/gempt-workflow/SKILL.md` | **新增**（~120 行） | 仿照原生 `run-workflow/SKILL.md` 的极简手册，教 AI 用这 6 个原语按需编排异构 Harness |

---

## 五、需要你拍板的 3 个关键分叉

1. **MCP 入口选择**：
   - **A（推荐，零新增顶层工具）**：挂在现有 `gpt_swarm` 下新增 `action: "workflow"`（+ CLI `gempt workflow run` + `gempt-workflow` Skill），守住 5 工具精简表面；
   - **B（直觉最对齐原生 `run_workflow`）**：新增 1 个独立顶层工具 `gpt_workflow(script, script_path, description, args, cwd, wait_sec)`。
2. **脚本内嵌原语暴露方式**：
   - **A（1:1 对齐原生 `run_workflow`）**：通过 `AsyncFunction` 注入无 import 全局原语（`phase`, `log`, `harness`, `ask`, `parallel`, `pipeline`, `handoff`, `merge`, `git`, `args`, `CWD`），AI 写 10 行就能跑，无需记 import 路径；
   - **B（标准 ESM 模块）**：写普通 `.mjs` 文件 `import { harness, parallel } from 'gempt/workflow'`（IDE 类型提示更好，但 AI 多写一行 import）。
3. **首版是否同步包含「节点级断点续跑 (`--resume-workflow`)」**？
   - 开启后：按 `(phase, nodeIndex, cli, promptHash, repoHead)` 命中已成功节点直接复用，改脚本重跑不重烧前面已成功的 Harness；或者首版先落极简 MVP（约 700 行代码 + 全套单测），第二期再叠断点续跑。
