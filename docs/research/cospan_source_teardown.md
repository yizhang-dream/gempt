# `keli-wen/cospan`（v0.2.4）源码级深度拆解与 GemPT 1:1 架构对比

> **实证基准**：全量精读 `keli-wen/cospan`（`61bb9ac`, `v0.2.4`, 2026-12-13 发布；纯 Node ESM、零运行时依赖、`src/` + `dsh/` + `web/` + `bin/` 共 ~29.9k LOC），所有机制与缺陷均附精确源码行号，并与 GemPT 当前 `main`（`e391a71`，含刚落地的 `workflow-runtime.mjs`）做 1:1 架构对照。

---

## 一、定位一句话总结

在迄今调研的 45+ 个同类项目中，**`cospan` 是与 GemPT 生态位最接近、思想最同频、同时也最形成互补镜像的直接同行**：
- **Cospan 的核心主张**：以完整的 **`Model × Harness`**（原生模型 + 官方客户端工具链）为最小编排原子，**零反代、零第三方网关**，一套零依赖仓库同时打包成 **5 个宿主的原生插件**（Antigravity / Codex / Claude Code / DeepSeek Harness / Grok Build），通过「后台异步委派（`send`/`wait`/`observe`/`continue`）+ 代码即工作流（`cospan-flow`）」实现五端对称互调。
- **与 GemPT 的互补镜像关系**：
  - **GemPT 明显强于 Cospan 的硬底座**：真正的 Git Worktree 隔离 + Checkpoint/Refinery 合入、真正的 OS 沙箱只读约束（Codex `read-only`）、`codex app-server` 持久 RPC（支持 `turn/steer` 与原生 `outputSchema`）、双侧 Prompt Cache 复用、6 档真实 Token 份额闭环与熔断器、SQLite Board `@mention` 实时协作、Blob-Hash `HandoffPacket`、11 种 CLI Runner；
  - **Cospan 明显强于 GemPT 的产品与 DX 设计**：**5 端对称原生分发**（不止单向调人，五家谁都能当宿主）、**`cospan-flow` 的 4 个高阶原语 + 随仓 `.cospan/flows/` + `.md` 直接 `import` + 静态流图预演 + Mermaid Trace 画像**、**极硬核的跨平台 OS 坑位防护**（PID-reuse 校验、Windows Job Object 单命令 `--wait` 配方、macOS Keychain 启动串行门、隐藏侧栏 0 轮询）。

---

## 二、Cospan 六大子系统源码精拆

### 1. 「1 Repo → 5 Hosts」对称分发与反膨胀纪律
- **强制零依赖分层 DAG**（`package.json:5-13,93-106`, `eslint.config.mjs:29-98`）：用 `import-x/no-restricted-paths` 锁死 `targets/observation → drivers → jobs → flow → hosts → cli/mcp/sidecar`，且规定 `src/mcp/*` 只能 import `node:*` 与同目录文件（`eslint.config.mjs:82-88`），以便 Codex 安装器直接整目录拷贝 `src/mcp/` 零依赖运行。
- **因宿主制宜的接入通道（不迷信一刀切 MCP）**：
  - **Antigravity (`agy`)**（`src/hosts/install/installer.mjs:75-153`）：**刻意不用 MCP，改走原生 CLI (`run_command`)** 以吃满 Antigravity 原生后台任务唤醒，同时安装 `sidecars/cospan_board/sidecar.json` 提供侧栏；
  - **Codex (`codex`)**（`installer.mjs:253-388`）：生成本地 marketplace + 硬编码 `process.execPath` 的 `run-mcp.sh` 防止 GUI 宿主丢失 nvm/fnm PATH；
  - **Claude Code / Grok**：直接复用仓库根 `skills/` + bundled stdio MCP（`src/mcp/cospan-mcp.mjs:137-184` 支持 JSONL 与 `Content-Length:` 双帧率，prompt 经 stdin 透传防命令行长度截断）；
  - **DeepSeek Harness (`dsh`)**（`dsh/index.mjs:49-144,336-378`）：通过原生 Cordis 插件直接注册 tools/skills/commands 与右侧栏 React 面板，跳过 stdio MCP 并自动从 session header 注入 `cwd`/`sessionId`。
- **npm/npx 只读防护**（`src/runtime/targets/package-bin.mjs:9-11`, `installer.mjs:332,414-420`, `scripts/verify-package.mjs:78-96`）：识别 `_npx` 临时缓存并拒绝持久化安装，测试期用 `chmod -R a-w` 实测绝不回写 `node_modules`。

### 2. 异步委派与渐进披露协议（`send` / `wait` / `observe` / `continue`）
- **仓库外轨迹存储**（`src/runtime/targets/config.mjs:132-143`, `src/runtime/jobs/worker-shared.mjs:12-20`）：落盘在 `~/.cospan/trajectories/<slug>-<sha256_16>/`，每任务 6 文件（`.spec.json` / `.events.jsonl` / `.progress.json` / `.result.md` / `.result.md.status.json` 终态哨兵 / `.log`），保持仓库 100% 干净。
- **8 KiB 硬上限活动快照**（`src/runtime/observation.mjs:3,61-100,161-241`）：`observe` 与批量 `WaitAll` 超时摘要严格不超过 `8192 bytes`（按 `recent_activities` → `latest_text` → 顶层字段 → 最小兜底分级裁切），且永不打印/消费 `result.md`。
- **统一语义退出码**（`src/runtime/jobs/contract.mjs:9-16`）：`0=done`、`2=running`（非报错，续等）、`3=error`、`4=canceled`、`5=attention`（超时但已拿到可续接 `conversation_id`，或 flow 返回 `blocked`）。
- **极硬核的跨平台进程与 OS 坑位防护**：
  - **防 PID 复用误杀**（`src/runtime/jobs/process-tree.mjs:65-94,178-231,311-363`, `linux-proc.mjs:9-33`）：Linux 读 `/proc/<pid>/stat` 第 22 字段 `starttime`（`ticks:<BigInt>`），Windows 读 CIM/WMIC `CreationDate`（100ns `BigInt`），`stopExecution()` 发信号前逐一核对 `compareProcessIdentity === 'match'`；
  - **Windows Job Object 单命令 `--wait` 配方**（`templates.mjs:151-172`, `dispatch.mjs:33-39`）：规避 Antigravity 在 Windows 结束 `run_command` 时关闭 Job Object 杀 detached 子进程的问题，自动切单命令 `send --wait` + `timeout + 30s` 宽限期；
  - **macOS Keychain 启动串行门**（`src/runtime/jobs/startup-gate.mjs:33-37,177-209`）：串行化并发 `agy` 启动直到 `init` 事件（最长 10s），防止并发 token 刷新冲毁 Keychain 掉登；
  - **`.cancel` 哨兵 + `owner_pid` 孤儿自毁**（`worker-shared.mjs:122-166`）：worker 每 100ms 查 `.cancel`，每 1s 查父 flow `owner_pid`/`owner_identity` 存活，父进程意外死亡则子任务自动自毁；
  - **离线零 Token CLI 契约巡检**（`src/runtime/drivers/contract-check.mjs:9-194`）：`cospan doctor --check` 对 5 家 CLI 跑 `--help` 核验必需 flag。

### 3. `cospan-flow` 架构与 4 原语设计
`cospan-flow` 执行的是**随仓库进 Git 的纯 `.mjs` 脚本**（`<repo>/.cospan/flows/<name>/flow.mjs`），在独立 detached `_flow_worker` 进程中跑，通过 `AsyncLocalStorage` 隐式透传执行上下文（`src/runtime/flow/runtime.mjs:30-63`），并用 `node:module` `register()` data-URL Loader Hook 实现 `'cospan/flow'` 映射以及**直接 `import prompt from './spec.md'` 加载同目录 `.md/.txt` 文件**（`src/runtime/flow/loader.mjs:16-57`）。

| 原语（`src/runtime/flow/primitives.mjs`） | 源码核心机制 |
| :--- | :--- |
| **`agent(spec, opts)`** (`L86-117`) | 冻结的无状态 `Model × Harness` 预设，支持 `schema`（零依赖校验器 + `<cospan-json>` 契约 + 失败自动 1 轮热会话修复，`runtime.mjs:217-238`）。`.run()` 返回可续接 `Session`（`.continue()`、`.touches(globs)`、`.diff`、`.turnDiff`）。 |
| **`synthesize(prompt, opts)`** (`L153-195`) | 强制 `readonly: true` 并行独立分析（`Promise.allSettled` + 共享 `AbortController` fail-fast），再按匿名 `Proposal A/B/...` 喂给 `synthesizer` 仲裁。 |
| **`orchestrate(prompt, opts)`** (`L292-346`) | 把 `workers` 名册写成 `.roster.json`，经粘滞环境 `COSPAN_FLOW_ROSTER` 注入 `lead`，由 `lead` 自主调 `cospan flow spawn <worker>` 动态并发派发 0..N 个子任务并 `wait`。 |
| **`refine(session, opts)`** (`L417-625`) | Evaluator-Optimizer 闭环：支持 LLM `agent` 或纯 JS 函数；对 LLM evaluator 强制 `readonly` + `REFINE_VERDICT_SCHEMA`（`pass\|revise\|blocked`），**不塞全量 diff 而只喂轻量 L0 Git 清单**（`baseHead` + 4KiB `status` + 4KiB `diff --stat` + 4KiB 摘要），且**评审者跨轮通过 `evalState.turn.continue()` 复用自身会话**！ |

此外还有两处极漂亮的工程品味：
- **本仓狗粮流里的工程纪律**（`.cospan/flows/dev-backend/flow.mjs:1-104`）：`scopeTightener` 先做 `skip | tighten` 快速判断（简单任务零废话跳过）→ `dev` → 非阻塞 `simplify (<=1)` → 带 **Scope Freeze（`round > 0` 只验旧 blocker 与修复行、不剥次要洋葱）** 的 `review (<=2)` → `deliver` + 不可吞掉的 `blocked (exit 5)` 人工签字门。
- **静态流图预演 + PR Mermaid 报告**：`src/runtime/flow/board-graph.mjs:68-434` 用零 AST 依赖词法扫描静态解析 `flow.mjs`，侧栏在运行第 1 步就能画出**尚未执行的预测拓扑**；结束时自动追加阶段耗时瓶颈表，并提供 `trace.upsertIn(prBody)` 按 HTML 注释锚点幂等写入 PR 描述（`trace-render.mjs:12-18,341-347`）。

### 4. 统一双端侧边栏（Antigravity Sidecar + DSH React Tab）
- 共用同一份零框架前端 `web/{cospan-board.js, cospan-flow-view.js, cospan-board.css}`，内建 keyed vDOM patcher 保证轮询不丢焦点/滚动位置（`web/cospan-flow-view.js:5-133`）；
- 联合 `document.visibilitychange` + `IntersectionObserver`，**面板隐藏/折叠时轮询数直接降为 0**（`web/cospan-board.js:3192-3208,3489-3511`）。

---

## 三、源码实锤的 8 处 Cospan 真实局限与 Bug（GemPT 切勿照抄）

| # | 类型 | 源码位置 | 真实问题 |
| :-: | :--- | :--- | :--- |
| 1 | **高危安全语义缺口** | `config.mjs:34`, `codex.mjs:151-169`, `dsh.mjs:139-144`, `claude.mjs:18-21` | 默认 `permissions: 'unrestricted'` 下，`codex` 无条件传 `--dangerously-bypass-approvals-and-sandbox`、`dsh` 恒传 `danger-full-access`，**完全忽略 `readonly: true`**（仅靠 prompt 软约束 + 事后 warning）；`claude` 仍留无审批 `Bash`。 |
| 2 | **真实 Bug** | `src/runtime/flow/primitives.mjs:555-558`, `runtime.mjs:338-343` | `buildRefineResult` 写了 `return { ...finalSession, ... }`，JS 对象展开同步触发了 `diff`/`turnDiff` 懒加载 getter（立刻跑两次 `git diff` `spawnSync`）并冻结为旧静态字符串。 |
| 3 | **真实 Bug** | `src/runtime/jobs/store.mjs:207-226`, `contract.mjs:4` | `MAX_RETAINED_JOBS = 50` 清理旧任务时未豁免“仍在运行中的父 flow 所属子 job”，大型 `orchestrate` flow 超过 50 步会丢失早期子步骤与产物。 |
| 4 | **竞态 Bug** | `store.mjs:254-260`, `repo-family.mjs:72-95` | `registerRepoTrajectory` 在 `withStateLock` 外无锁读-改-写 `repo-index/<hash>.json`，同仓双新 worktree 并发首次运行会互相覆盖。 |
| 5 | **硬底座缺口** | `primitives.mjs:31-49`, `git-delta.mjs:102-129` | **无运行时 Worktree 隔离、无文件锁、无 Checkpoint/Merge 回滚**；`orchestrate.isolation` 只是 prompt 建议；同目录并发写入会互相污染全仓 `touchedFiles` 和 `diff`。 |
| 6 | **成本与并发缺口** | `worker.mjs:191`, `runtime.mjs:372-386`, `trace-render.mjs:119-137` | 无 Token/费用预算控制、无全局并发信号量、**Flow Trace 未聚合 `usage` / `total_cost_usd`**，也没有比例分工策略。 |
| 7 | **协议不对称** | `src/mcp/tools.mjs:114-145`, `src/cli/args.mjs:24-49` | MCP `cospan_continue` 缺 `readonly`/`raw` 参数；CLI 只有 `--readonly` 没有 `--writable`，只读会话无法续接升权为可写。 |
| 8 | **实时性与 Schema 局限** | `lifecycle.mjs:80`, `schema.mjs:9-31` | 等待全靠 `80ms`/`200ms` 轮询重读 `state.json`，无持久 RPC 或 Board 实时 `@mention`；JSON Schema 校验器遇 `anyOf`/`oneOf`/`allOf`/`$defs` 直接抛错，且不走原生 `outputSchema`/`--json-schema`。 |

---

## 四、GemPT vs Cospan 1:1 能力对标 & 最值得吸收的 6 项演化

| 能力维度 | **GemPT（当前 `main`）** | **Cospan（`v0.2.4`）** | 胜出与融合方向 |
| :--- | :--- | :--- | :--- |
| **执行底座（Worktree / Checkpoint / Merge / OS 只读沙箱 / 持久 RPC / 缓存 / 成本配额）** | **全面领先**（隔离 Worktree、Checkpoint 回滚、Refinery 队列、`app-server` 持久通道+`steer`+原生 `outputSchema`、双侧 Cache Key、6 档份额闭环、SQLite Board） | 较薄（纯无头 CLI 子进程、无 Worktree 隔离、无预算、默认 unrestricted 忽略 readonly） | **守住 GemPT 硬底座，绝不退化** |
| **多宿主对称分发** | 仅 Antigravity + Magpie（单向主控 11 CLI） | **5 端对称原生插件**（AGY / Codex / Claude / DSH / Grok + npm CLI） | 借鉴 Cospan 的“零依赖自包含 MCP + 多端 manifest”拓展宿主覆盖 |
| **Workflow 编排体验** | 刚落地底层 6 原语（`harness`/`ask`/`parallel`/`pipeline`/`handoff`/`merge`），强在真实隔离与原生 Schema | **极佳的高阶组合原语 + 仓库级沉淀**（`synthesize`/`orchestrate`/`refine` + `.cospan/flows/` + `.md` import + L0 清单 + 评审者续聊 + 静态预演图 + Trace Mermaid） | **最值得立刻吸收！** 把 Cospan 的高阶层薄封到 GemPT 硬底座之上 |
| **OS 稳定性与前端细节** | Linux `/proc` 僵尸检测已做；缺 PID `starttime` 校验、缺离线 `--help` 契约巡检、缺侧栏隐藏零轮询 | PID-reuse BigInt 校验、Windows Job Object `--wait`、macOS Keychain `startupGate`、离线 `doctor --check`、隐藏 0 轮询 | **高性价比快赢加固，直接搬进 `core/`** |

### 建议优先吸收到 GemPT 的 6 个具体改造点
1. **在 `core/workflow-runtime.mjs` 上叠加 2 个极薄高阶原语（不写死用法，按需调用）**：
   - **`refine(handle, { evaluator, criteria, maxRounds = 2, stage })`**：默认喂 **L0 Git 变更清单**（`baseHead` + `git status` + `diff --stat`），**评审者跨轮保持 `session_id` 续聊**，自带 `Scope Freeze` 提示与 `{ passed, blocked, feedback }` 结果（注意用 `Object.create` / 显式属性，避开 Cospan `{ ...session }` 破坏 getter 的坑！）；
   - **`synthesize(prompt, { harnesses, judge, stage })`**：在隔离 `access: 'inspect'` 下并行盲审（匿名 `Proposal A/B/...`）再交 `judge` 综合。
2. **支持仓库级持久化流 `<repo>/.gempt/flows/<name>/flow.mjs` + `.md` 直 import Loader**：
   - 让团队高频跨 Harness 流随项目进 Git，AI 既能临时写 inline `script`，也能复用或修改项目里沉淀的 `flow.mjs`；同时在 `workflow-worker.mjs` 里记录**每阶段耗时 + Token/USD 成本聚合**与 **Mermaid Trace 渲染**（直接超越 Cospan 缺失成本聚合的短板）。
3. **补强 PID-Reuse 防护与离线 `gempt doctor --check`**：
   - 在 `core/reaper.mjs` / `core/runners/detect.mjs` 记录进程启动时间指纹（Linux `/proc/<pid>/stat` 第 22 字段 / Windows CIM `CreationDate`），发 kill 前先核身份；
   - 给 `core/cli-doctor.mjs` 加 `--check` 离线零 Token 校验所有已装 CLI 的必需 flag。
4. **侧栏隐藏零轮询（`visibilitychange + IntersectionObserver`）**：
   - 加到 `mcp_app/` / `magpie_plugin/ui/`，侧栏收起或后台时请求数归零。
5. **给 `scripts/lint-check.mjs` 加分层 import DAG 守卫**：
   - 借鉴 Cospan `eslint.config.mjs:29-98`，防止未来 `core/` 反向依赖或循环依赖腐化。
6. **中长期选项——多宿主对称插件包**：
   - 若希望 GemPT 不只服务 Antigravity 用户，而是能在 Claude Code / Codex / DSH 里反向调度 Gemini/其他 CLI，可参考 Cospan 在仓库根并行维护 `.claude-plugin` / `.codex-plugin` / `dsh/` 清单与自包含 MCP 入口。
