# 5 大异形态同行开源项目源码级深度拆解与 GemPT 1:1 差异改造报告

> **实证基准**：本报告全部结论均来自 2026-12-14 拉取的 5 个真实开源仓库源码精读（零二手博客转述、零凭记忆脑补），所有核心机制与实锤缺陷均标注精确相对路径与行号，并直接对照 GemPT 当前 `main`（`ae6043d`）的 `core/*.mjs` 源码进行 1:1 差异定位。

---

## 一、5 个目标的真实体量与一手事实校正

通读源码后，有 **4 项足以推翻外网评测/README 认知的一手事实校正**：

| 项目（形态） | 检出基准 | 真实技术栈与体量 | 外网认知 vs 源码一手真相校正 |
| :--- | :--- | :--- | :--- |
| **1. `openai/codex-plugin-cc`**<br/>形态 1：大厂官方跨宿主插件 | `db52e28` (`v1.0.6`) | 零运行时依赖 Node ESM，源码 ~4.8k LOC（+3.7k 测试） | **不用 MCP，也不用 `codex exec`**：全走 `codex app-server` JSON-RPC 2.0 + 共享 Unix Socket/Named Pipe Broker + Claude Code `` !`...` `` 宏与 Hooks。Stop Gate 源码存在会污染 `/codex:rescue --resume` 且无 `stop_hook_active` 循环保护的真实 Bug。 |
| **2. `code-yeongyu/oh-my-opencode`**<br/>形态 1/2：多模型 Harness 插件天花板 | `2811fc72` (`v5.1.110`) | 675k LOC TS + 171k LOC Rust（46 packages + 26 crates）；`omo-opencode` 117k LOC | **严重膨胀 + 双套 Failover 默认全关**：仓库并存两套镜像桌面自动化栈（~158k Rust LOC）；`model_fallback` 与 `runtime_fallback` 互斥且**默认都为 `false`**，开箱并无运行时自动切模；`ralph-loop` 已被 `goal` 取代但旧代码未删。 |
| **3. `Dicklesworthstone/mcp_agent_mail`**<br/>形态 3：纯 MCP 异步协作总线 | `564ec94` (`v0.3.5`) | Python FastMCP + SQLite(WAL/FTS5) + 全局 Git 归档；`app.py` 单文件 **14,932 LOC** | 49 个 MCP 工具膨胀到必须外挂 `tool_filter` 裁剪；全局单 Git 仓却配分项目 `.commit.lock` 引发锁粒度错配；`serve-stdio` 下**全部后台巡检协程均不启动**（只挂在 FastAPI HTTP lifespan）；非包含型相交 Glob（如 `src/*.py` vs `src/api*`）存在冲突漏报。 |
| **4. `ComposioHQ/agent-orchestrator`**<br/>形态 8：Issue→PR→CI 自愈舰队 | `5bd0e1c` (PR #10984) | **已全面重写为 Go 六边形架构守护进程** + Electron + RN（44 TUI Agents + 25 ChatDrivers + 22 Reviewers） | **重大校正**：外网仍普遍称其为 TypeScript 8-Slot 动态插件框架，实际 `HEAD` 已彻底重写为编译期静态注册的 Go Ports & Adapters 引擎，并已接入 `HarnessAgy`（Antigravity）；但 `session_manager/manager.go` 膨胀至 **9,533 LOC**，核心 `lifecycle/manager.go` 泄漏大量厂商特判。 |
| **5. `jayminwest/overstory`**<br/>形态 7：机械看门狗 + 自治软件工厂 | `ff38f3f` | Bun + TypeScript + `bun:sqlite`(WAL) + tmux/headless + `mulch`/`canopy` | 宣称支持 11 个 Runtime，实测仅 `claude` 与 `sapling` 为 `stable`，**7/11 个 Adapter 完全忽略 `_hooks`**（角色护栏形同虚设），`opencode.detectReady` 甚至仍是恒返 `loading` 的 stub；存在白名单前缀串接绕过（`git status && rm -rf`）与 `decision_gate` 永久免死 Bug；无 USD/Token 熔断。 |

---

## 二、五大项目源码级核心拆解

### 1. `openai/codex-plugin-cc`：原生协议极致压榨与零依赖短平快

#### 核心架构链路
```mermaid
flowchart LR
    CC["Claude Code<br/>commands / subagent / hooks"] -->|"Bash(node) / ! macro"| CLI["codex-companion.mjs<br/>10 子命令 + state.json"]
    CLI -->|"默认懒启动 Unix Sock/Pipe"| Broker["app-server-broker.mjs<br/>Single-flight 共享代理"]
    CLI -->|"-32001 忙碌或 transfer 回退"| Direct["直连 spawn codex app-server"]
    Broker --> AppSrv["codex app-server<br/>JSON-RPC 2.0 over JSONL"]
    Direct --> AppSrv
```

#### 最值得复刻的 4 个底层源码原语
1. **协议级高频 Delta 退订降噪**（`scripts/lib/app-server.mjs:33-42`）：
   - 在 `initialize` 握手中通过 `DEFAULT_CAPABILITIES.optOutNotificationMethods` 显式退订 `item/agentMessage/delta`、`item/reasoning/summaryTextDelta`、`item/reasoning/summaryPartAdded`、`item/reasoning/textDelta` 四类高频流式事件，只消费 item/turn 级终态通知，大幅压低 IPC 序列化与日志 I/O。
2. **零 OOM 自适应 Diff 上下文分流**（`scripts/lib/git.mjs:7-9, 40-67, 225-347`）：
   - `measureGitOutputBytes` 用 `maxBuffer: maxBytes + 1` 执行 `git diff --binary --no-ext-diff --submodule=diff`，遇 `ENOBUFS` 立即判定超限而不把大 diff 读入内存。
   - 小改动（`<= 2` 文件且 `<= 256 KB`，单未跟踪文本文件 `<= 24 KB` 且不含 NUL 字节）走 **Inline 模式**直接注入全量 diff；大改动自动切 **Self-collect 模式**仅给 `status` + `shortstat` + 文件清单，指示 Codex 自行用只读 git 命令按需探索。
3. **直调服务端原生原语，拒绝文本正则脆弱解析**：
   - `/codex:review` 调原生 `review/start`（`delivery: "inline"`, `target: uncommittedChanges | baseBranch`，`scripts/lib/codex.mjs:1002-1056`）；
   - `/codex:adversarial-review` 将 `schemas/review-output.schema.json` 直接传入 `turn/start` 的 **`outputSchema`** 字段（`scripts/lib/codex.mjs:1141`），服务端约束 JSON 输出；
   - `/codex:transfer` 调原生 **`externalAgentConfig/import`** 直接把 `~/.claude/projects/*.jsonl`（经 `realpathSync` 锁死目录边界，`lib/claude-session-transfer.mjs:7-44`）导入 Codex 线程，零 LLM 摘要损耗。
4. **Early-Notification Buffering + 250ms 推断完结兜底**（`scripts/lib/codex.mjs:373-394, 563-600`）：
   - 发 `turn/start` 前先挂监听器缓冲早到事件，拿到 `turn.id` 后按 `belongsToTurn` 回放防竞态丢事件；
   - 追踪 Codex 内部 Collab Subagent 线程，防子代理消息覆写主 `lastAgentMessage`（`line 428`）；当主线程已收到 `phase === "final_answer"` 且所有子协作归零却丢了 `turn/completed` 时，250ms 防抖后自动推断完结（`scheduleInferredCompletion`），防止永久挂死。

#### 源码实锤缺陷（避坑）
- **Stop Gate 污染续聊且可死锁**（`scripts/stop-review-gate-hook.mjs:19, 105, 142-176`、`codex-companion.mjs:306-316`）：Stop Gate 复用 `task` 落盘 `jobClass: "task"`，`rescue --resume` 未过滤它导致错续审稿线程；未检查 `input.stop_hook_active` 且无最大拦截次数，fail-closed 下可卡死退出回路。
- **先 spawn 后写盘竞态**（`scripts/codex-companion.mjs:688-698`）：`spawnDetachedTaskWorker` 在 `writeJobFile`/`upsertJob` 之前执行，子进程抢先读盘报 `No stored job found` 静默死掉，或父进程后写盘把 `running` 覆写回 `queued`。
- **POSIX 漏杀进程 + 跨会话互杀 Broker + 无锁状态写**：`lib/process.mjs:100-117` 在 `kill(-pid)` 报 `ESRCH` 时直接跳过 `kill(pid)`；`broker.json` 按 workspace 而非 session 存储，A 会话 `SessionEnd` 会杀掉 B 会话正在用的 broker；`state.mjs:92-122` 全程无锁无原子 rename。

---

### 2. `code-yeongyu/oh-my-opencode`：极端实战韧性与过度膨胀的双面教材

#### 最值得复刻的 5 个底层源码原语
1. **统一异步续跑闸门 `prompt-async-gate`**（`packages/omo-opencode/src/shared/prompt-async-gate.ts`）：
   - 所有自动续跑/唤醒来源（Atlas、Todo、Goal、RuntimeFallback、BackgroundManager）必须经过单一会话级 reservation + `defer` 排队，彻底消除多个 `session.idle` hook 同时轰炸同一会话的竞态。
2. **后台子代理防爆炸四件套**（`packages/omo-opencode/src/features/background-agent/`）：
   - **递归树硬边界**（`subagent-spawn-limits.ts:4-80`）：`maxDepth = 3`（带环检测、解析失败即 fail-closed 拒派）+ `maxLiveDescendantsPerRoot = 24`（`reserve → commit/rollback` 原子预占）；
   - **分级信号量队列**（`concurrency.ts:16-188`）：按 `provider/model → provider → default(5)` 优先级走 FIFO Promise 信号量，支持精准 `cancelWaiter(model, taskId)`；
   - **Push Notice / Pull Payload + 游标增量读**（`manager.ts:2912-3045`, `create-background-output.ts:93-228`）：通知父会话只发极简 `<system-reminder>`，仅当 `allComplete || isTaskFailure` 才强制父代理立即回复，并由 `ParentWakeNotifier` 避让用户刚发消息的 `2s` 窗口；拉取结果走 `consumeNewMessages` 游标；
   - **禁 `sleep` 盲等守卫**（`src/plugin/tool-execute-before.ts:34-41, 82-88`）：有活跃子任务时直接拒绝纯 `sleep` bash 调用，逼模型交出控制权等待唤醒。
3. **工具调用循环熔断 + 实质进展刹车**：
   - `loop-detector.ts:21-93`：同一工具名 + 规范化排序参数连续重复 **`20` 次**或总调用达 `4000` 次立即强停；
   - `atlas/tool-progress.ts:3-8, 66-73`：仅成功的 `bash`/`edit`/`write` 计为实质进展，连续 **`3` 轮**续跑无实质进展自动标为 `stalled` 停止注入。
4. **压缩后退化监测（Degradation Monitor）+ 协议自愈**：
   - `preemptive-compaction-trigger.ts:8-101`（`>= 78%` 触发预压缩）+ `preemptive-compaction-degradation-monitor.ts:6-207`：紧盯压缩后 5 轮输出，连续 3 轮出现「无文本尾巴（no-text tail）」即自动二次恢复压缩；
   - `tool-pair-validator` 清理截断孤儿 `tool_use` + `ensureUserTurnAfterAssistantTail()` 修补 Anthropic 拒绝 assistant prefill 的 400 错误（`messages-transform.ts:205-220`）。
5. **Hashline 内容寻址编辑**（`packages/hashline-core/src/{hash-computation,edit-operations}.ts`）：
   - 以 `LINE#xxHash32`（空行/纯符号行用行号做 seed）标记行锚点，编辑时全量预校验哈希+区间重叠，再**自底向上**执行批量替换，失配即抛 `HashlineMismatchError` 阻断静默偏移误改。

#### 源码实锤缺陷（避坑）
- **单仓灾难级膨胀**：46 packages + 26 Rust crates，且镜像维护两套几乎重复的桌面控制栈（`omo-computer-*` 58k Rust LOC 与 `senpi-desktop-*` 100k Rust LOC）；`BackgroundManager` 单文件 3,626 LOC 且重复内联了同目录 `spawner.ts` 的逻辑。
- **双轨 Failover 互斥且默认全关**：`model_fallback` 与 `runtime_fallback` 均默认 `false`；开启 `runtime_fallback` 后只认手配 `fallback_models`，反而屏蔽内置 `AGENT_MODEL_REQUIREMENTS` 链。
- **脆弱宿主耦合**：`sisyphus-runtime-prompt-reconciler.ts:85-91` 靠精确子串替换修改 `output.system`；`src/mcp/lsp.ts:25-48` 在 MCP 启动路径里用 23 行 `node -e` 现场跑 `npm install && npm run build`；54–62 个 hooks 组合复杂度失控，且 `tool-output-truncator.ts:8-21` 漏配了 `background_output`。

---

### 3. `Dicklesworthstone/mcp_agent_mail`：纯协作总线的并发加固与离线守卫

#### 最值得复刻的 4 个底层源码原语
1. **四信号陈旧租约判定（避免误抢活人文件锁）**（`src/mcp_agent_mail/app.py:4261-4271, 1341-1414`）：
   - 强释未过期租约前必须同时满足 4 项陈旧信号：(1) `agent_inactive`（>1800s 无活动）；(2) 无近期发信/已读/ACK（>900s）；(3) 匹配文件无近期文件系统 mtime（带 `recent_after` 早停避扫 `node_modules`）；(4) 无近期 Git 提交——用单条 **`git rev-list --max-count=1 -- :(glob)<rel>`** 替代逐文件 fork（曾修复单次检查 fork 56,000 次 git 的 `#240` 事故）。
2. **离线优先 Chain-Runner Git Hook 守卫**（`src/mcp_agent_mail/guard.py:44-233, 268-473`）：
   - 不依赖 MCP Server 在线，直接读本地归档 JSON 判冲突；
   - 备份原 hook 为 `<hook>.orig`，通过 `hooks.d/<hook>/*` 链式执行并专门兼容 **Husky v9 stub**（`#264`）、Windows 非 POSIX shebang（`#262`）与 `core.hooksPath`；
   - 用 `git diff --cached --name-status -M -z` **同时捕获 rename 的新旧两条路径**，防借重命名绕过锁。
3. **SQLite WAL 竞态根治：`BEGIN IMMEDIATE` + 条件原子 `RETURNING`**（`db.py:642-690`、`app.py:5188-5230`）：
   - 所有租约检查与写操作统一包在 `BEGIN IMMEDIATE` 中强制获取 RESERVED 写锁并刷新 WAL 读快照，根治“读到旧快照导致幻影冲突或双发租约”；
   - `mark_read` / `acknowledge` 用单条 `UPDATE ... WHERE <field> IS NULL RETURNING <field>` 实现无竞态幂等首次时间戳。
4. **窗口级持久身份 `WindowIdentity`**（`models.py:166-186`, `app.py:3454-3470`）：
   - 绑定环境变量 `MCP_AGENT_MAIL_WINDOW_ID`（UUID），让同一终端/tmux 窗格跨会话重启自动复用同一 Agent 身份与租约归属。

#### 源码实锤缺陷（避坑）
- **单文件巨石与工具爆炸**：`app.py` 高达 14,932 行（`build_mcp_server()` 单个闭包横跨 9,600 行），暴露 49 工具 + 29 资源，不得不额外加 `tool_filter` 砍上下文。
- **相交 Glob 冲突漏报**：`_patterns_overlap()`（`app.py:4551-4563`）用 `a_spec.match_file(b_norm) or b_spec.match_file(a_norm)` 互测字面模式串，对 **`src/*.py` 与 `src/api*`**（共同覆盖 `src/api_auth.py`）返回 `False` 漏报；且服务端区分大小写而 Git hook 遵循 `core.ignorecase`。
- **锁粒度错配与 Stdio 缺维护协程**：所有项目共用一个 `.git` 却按 `projects/<slug>/.commit.lock` 加锁导致高频撞 `.git/index.lock`；所有过期清理/ACK 升级/自动退休后台任务全挂在 FastAPI HTTP lifespan 中，`serve-stdio` 模式下完全不运行；`install_precommit_guard` 缺少身份鉴权。

---

### 4. `ComposioHQ/agent-orchestrator`：Go 六边形工业级工程细节宝库

#### 核心架构分层
```mermaid
flowchart TB
    subgraph Observe["Observe 读侧（只上报 Fact）"]
        O1["reaper 5s<br/>+ 批量误杀熔断"]
        O2["scm 30s/2m<br/>双层 ETag + 退避"]
        O3["activity 30s<br/>Quiet 5m + Transcript"]
    end
    subgraph Core["单写者核心"]
        LM["lifecycle.Manager<br/>5 持久化态 → 15 派生态<br/>Generation Fencing + toolFlight"]
        RX["reactions.go<br/>CI / Review / Conflict<br/>先发后落盘去重"]
        SG["sessionguard.Guard<br/>InputLease + 4 策略门卫"]
    end
    subgraph Ports["正交三合约 Adapters"]
        P1["ports.Agent (44 TUI)<br/>ptyhost-v1 / tmux / conpty"]
        P2["ports.ChatDriver (25)<br/>ao-chat-host + ACP / AppServer"]
        P3["ports.Reviewer (22)<br/>独立评审槽"]
    end
    Observe --> LM --> RX --> SG --> Ports
```

#### 最值得复刻的 7 个底层源码原语
1. **O(1) `.discarded` 异步 Worktree 删除**（`adapters/workspace/gitworktree/discard.go:29-160`）：
   - 解决含 60k+ 文件（`node_modules`/`target/`）时 `git worktree remove` 阻塞超时：先同盘 `os.Rename` 到 `<managedRoot>/.discarded/`，再检 dirty（若脏或失败则 `undiscard` 原样移回！），立即返回释放调用方，后台 goroutine 异步 unlink，daemon 重启时 `sweepDiscarded()` 扫除遗留。Windows 遇 `ERROR_SHARING_VIOLATION` 退避重试 18 次（`50ms→500ms`, 总 7.25s，`remove.go:41-130`）。
2. **Reaper 大规模误杀熔断器**（`observe/reaper/reaper.go:33-36, 228-242`）：
   - 单轮巡检若同时判定 `dead >= 5 && dead > 0.5 * probed`，直接把所有 `ProbeDead` 降级为 `ProbeFailed` 拒绝误杀，完美规避宿主机瞬时卡顿/容器守护重启导致的整群团灭。
3. **状态最小化 + 世代围栏 + 晚到信号防倒流**（`lifecycle/manager.go:406-450, 606-640, 1036-1048, 1360-1700`）：
   - DB 只存 `5` 态 `Activity.State` + `IsTerminated`，UI `15` 态全由 `contract.DeriveStatus()` 纯函数派生；
   - `LaunchID`/`ControllerGeneration` 世代围栏 + `pendingLaunches` channel 屏障防启动抢跑 + 晚到信号围栏（#6686，时间戳早于 `LastActivityAt` 不把 `idle` 翻回 `active`）+ 丢弃 `CLAUDE_CODE_ENTRYPOINT ∈ {sdk-cli, sdk-ts, sdk-py}` 非交互子进程噪音；
   - **`waiting_input` vs `blocked` 严格分离 + `toolFlight`（按 `tool_use_id`）**：`sessionguard.Guard` 严禁普通 Nudge 写入 `NeedsInput()`，紧急 Nudge 也只对声明 `BlockedActivitySignaler` 的 CLI 放行 `waiting_input`（Codex 权限弹窗映射为 `waiting_input`，故严格禁写防误点确认）。
4. **双端 `.gitignore` 校验的 `.worktreeinclude` 复制**（`session_manager/worktree_include.go:27-222`）：
   - 复制未跟踪本地文件（如 `.env`）前，要求该文件**同时被源仓和目标 Worktree 双方 `.gitignore` 忽略**（防止切到旧基线分支缺 ignore 规则导致密钥被 `git add -A` 误提交），用 `os.OpenRoot` 防软链逃逸 + 硬链接原子发布。
5. **Codex 0.136+ Linked Worktree Hook 注入实操经验**（`adapters/agent/codex/hooks.go:19-129`）：
   - 发现 Codex 0.136+ 在 linked worktree 下不读 worktree 内 `.codex/hooks.json`，改为通过启动参数 **`-c hooks.<Event>=[...]`** 注入会话级 hooks（含 Windows PowerShell `& "path"` 处理）。
6. **Issue→PR→CI 自愈 Reaction 引擎（先发后落盘 + 二次实查）**（`lifecycle/reactions.go:206-468, 1022-1074, 1293-1308`）：
   - 4 类独立 Reaction（CI 失败忽略 cancelled、Review 逐条独立 Key 且 `withoutPRAuthorReplies` 过滤自回复、Changes Requested、Merge Conflict 跳过被 open 父 PR 阻塞的子 Stack PR）；
   - 发送 Review 评论前调 `dropResolvedThreads`（10s 超时）二次实查防陈旧快照扰动；
   - 持久化去重严格遵守**先发送 → 再更新内存 → 再写盘**（宁可极端崩溃重复 1 次，绝不先写盘后崩溃永久漏发）。
7. **跨 Daemon 重启存活的托管层 `ao-chat-host`**（`adapters/chatdriver/persistenthost/host.go:1-180`）：
   - 将 ACP / App-Server stdio 子进程剥离到独立宿主进程，支持 30 分钟断联保活、32 MiB 缓冲与 `InitializeResult`/in-flight prompt 重放，新 daemon 重启无缝接管。

#### 源码实锤缺陷（避坑）
- **上帝文件与粗粒度全局锁**：`session_manager/manager.go` 9,533 LOC；`lifecycle/manager.go:679-1247` 持单一全局 `m.mu` 跨越 SQLite I/O 与 3 次重试循环，手工散落十余处 `m.mu.Unlock()`。
- **六边形边界失守**：`lifecycle/manager.go` 硬编码了大量 `HarnessClaudeCode` / `HarnessCodex` / `HarnessAgy` / `HarnessKimi` / `HarnessOpenCode` / `Cursor` 分支。
- **重试耗尽静默断链**：`reviewMaxNudge = 3` 用尽后仅返回 `sendOnceAccounted, nil`，**未发人工升级通知**；`ApplyTrackerFacts` 去重仅放内存重启即丢失。

---

### 5. `jayminwest/overstory`：CAS 状态机、4 级看门狗与零副作用冲突预测

#### 最值得复刻的 5 个底层源码原语
1. **SQL 原子 CAS 状态机 + ZFC（Zero Failure Crash）原则**（`src/sessions/store.ts:43-51, 484-501`, `src/watchdog/health.ts:234-390`）：
   - `UPDATE sessions SET state = $target WHERE agent_name = $name AND state IN (...)` 将 `completed` 设为**绝对吸收态**，彻底消除晚到 watchdog tick 把已完工 worker 覆写为 `zombie` 的竞态；
   - ZFC 原则区分「PID 死 + 近期活跃 = 真崩溃僵尸」vs「PID 死 + 超过 `staleMs` = 漏发退出信号的自然完工」；且遇 **ZFC 冲突（PID 仍活但 DB 记为 `zombie`）返回 `action: "investigate"`，绝不自动强杀**。
2. **4 级递进 Watchdog + Tier 1 AI Triage + 合成死信**（`src/watchdog/daemon.ts:563-617, 1052-1257`, `src/watchdog/triage.ts:42-205`）：
   - 卡死后按 `nudgeIntervalMs`（60s）逐级升温：`L0 warn` → `L1 force nudge` → `L2 Tier 1 AI Triage`（抽最新日志尾 50 行，30s 内分类 `retry | terminate | extend`，降级默认 `extend`，每 tick 上限 3 次防失控）→ `L3 terminate`；
   - Worker 僵尸化/异常终止时，**强制向 `parentAgent` 合成高优 `worker_died` 邮件**，根治父 Lead 永久死等 `worker_done` 的僵局。
3. **基于 `git merge-tree` 的零副作用冲突预测 + `hasContentfulCanonical` 守卫**（`src/merge/predict.ts:85-249`, `src/merge/resolver.ts:189-204, 501-650`）：
   - 合入前跑 `git merge-tree --write-tree --merge-base=<base> <ours> <theirs>`，不碰工作区、不改 HEAD 即可预判冲突文件集；
   - Tier 2 自动解冲突内置 `hasContentfulCanonical()`：**只要 HEAD 侧含非空白代码，严禁静默 keep-incoming**，必须升级人工或 AI 解决；结合历史记录若某层级在重叠文件连续失败 ≥2 次且 0 成功则自动跳过。
4. **Lead 完工真实性物理校验**（`src/agents/hooks-deployer.ts:364-448`）：
   - 拦截 Lead 关单动作，校验 `git merge-base --is-ancestor HEAD <target>` 与 `merge_ready >= worker_done`，不轻信口头完成汇报。
5. **双层 Turn Lock + 失败不标已读**（`src/agents/turn-lock.ts:90-208`, `src/agents/headless-mail-injector.ts:155-165`）：
   - 进程内 Promise 链 + 跨进程 SQLite `BEGIN IMMEDIATE` 租约防止同一 agent 被并发唤醒重叠执行；仅在 `runTurn` `exitCode === 0` 后才把邮件标已读，崩溃自动重试。

#### 源码实锤缺陷（避坑）
- **Shell 正则护栏可轻易绕过**：`hooks-deployer.ts:263-265` 白名单前缀匹配令 `git status && rm -rf src/` 直接 `exit 0` 放行；路径检查未 `realpath` 允许 `..` 穿越；贪婪 `sed` 解析 JSON 遇 `\"` 截断逃逸。
- **多处 Dead-Wired Config 与逻辑漏洞**：`maxEscalationLevel` / `rpcTimeoutMs` / `triageTimeoutMs` 解析校验了却未传给 `startDaemon()`；`merge.ts` 漏传 `config` 导致 Tier 3/4 永远回退 `claude`；`decision_gate` 检查未看已读/时间导致历史发过一次就永久免疫看门狗；`looksLikeProse()` 把含代码块的 Markdown 误杀为 LLM 废话；`checkpoint`/`handoff` 生产调用次数为 0。

---

## 三、对照 GemPT 现有 `core/` 的 1:1 精确差异矩阵

在提出改造建议前，先如实核对 GemPT `core/` **已经领先或已落地**的部分（避免重复造轮子）：
- ✅ **临时索引零侵入快照**：`core/checkpoints.mjs:81,161` & `core/worktrees.mjs:564-572` 已实现 `GIT_INDEX_FILE` + `git write-tree` + `commit-tree`；
- ✅ **Worktree Hooks 与确定性端口偏移**：`core/worktree-hooks.mjs:68-120` 已支持 `computePortOffset()` 及 `.gempt/worktree.json` / `.cursor/worktrees.json` / `.paradev/setup.local.sh`；
- ✅ **Codex `turn/steer` 与 `merge-base --is-ancestor` 安全清理**：`core/runners/codex.mjs:59,158`、`core/worktrees.mjs:756,910,926` 均已落地；
- ✅ **SQLite DAG 任务账本 + Refinery 合入队列 + Best-of-N 竞速 + Blob-Hash HandoffPacket + 异构多模型 Consult/Consensus/Challenge**：Wave 3 均已入库并通过测试。

在此基线上，对照 5 个项目源码识别出 **12 个真正存在实操收益的源码级缺口**：

| # | 缺口领域 | 对标来源（含行号） | GemPT 当前 `core/` 实态 | 精确改造价值 |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Worktree 同步删除卡顿** | `agent-orchestrator` `discard.go:29-160` | `core/worktrees.mjs` 同步删目录，大仓 `node_modules` 易拖慢 MCP/UI | 改为同盘 `rename` 到 `.discarded/` → 检 dirty（脏则 `undiscard`）→ 后台异步删除 + 启动清扫 |
| **2** | **Reaper 批量误杀防线** | `agent-orchestrator` `reaper.go:33-36, 228-242` | `core/reaper.mjs` 逐条判 `isPidAlive` 无群体异常熔断 | 增加 `dead >= 5 && dead > 0.5 * probed` 熔断降级，防主机卡顿/WSL 抖动误杀整群 |
| **3** | **存活但僵死/死循环 Worker 无中层守护** | `oh-my-opencode` `loop-detector.ts:21-93` + `overstory` `daemon.ts:563-617, 1052-1257` | `reaper.mjs` 只管死 PID，`swarm-monitor.mjs` 只管 Board 静默；**对活 PID 反复调同一工具死循环的 Worker 盲区** | 补齐：连续 N 次同工具同参循环熔断 + 分级看门狗（`warn → steer nudge → 尾日志摘要诊断 → terminate`）+ 强杀时向父 Lead 合成 `[worker_died]` Board 消息防父死等 |
| **4** | **SQL 吸收态 CAS 与 ZFC 冲突保护** | `overstory` `store.ts:484-501`, `health.ts:234-390` | `core/reaper.mjs` / `runs-io.mjs` 存在晚到收割与正常完结竞态风险 | 明确 `completed` 为吸收态（CAS 拒覆盖），遇「PID 活但状态异常」标记排查而不自动强杀 |
| **5** | **Codex `app-server` 协议红利未吃透** | `codex-plugin-cc` `app-server.mjs:33-42`, `codex.mjs:373-394, 1141` | `core/runners/codex.mjs` 未启用 `optOutNotificationMethods`、未透传 `outputSchema`、缺 250ms 多子代理丢 `turn/completed` 推断完结兜底 | 非流式/后台模式退订 4 类高频 delta 降 I/O；结构化 `consensus`/`codereview` 走服务端 `outputSchema`；补 250ms 推断完结防挂死 |
| **6** | **Refinery 合入前零副作用冲突预测** | `overstory` `predict.ts:85-249`, `resolver.ts:189-204` | `core/swarm-merge-queue.mjs` 直接进入 checkpoint + `applyShareWorktree` | 合入队列预检阶段引入 `git merge-tree --write-tree --merge-base=...` 干跑冲突矩阵，提前排序或阻断高冲突分支，降低反复 rollback 成本 |
| **7** | **自适应 Diff 预算防 OOM** | `codex-plugin-cc` `git.mjs:40-67, 225-347` | `codereview`/`challenge` 缺统一的 `maxBuffer+1` 零 OOM 阈值分流 | 为 `codereview` / `challenge` 增加小改动 `inline-diff`（≤2 文件且 ≤256KB）与大改动 `self-collect` 自动切换 |
| **8** | **动态文件租约锁 + 4 信号陈旧判定** | `mcp_agent_mail` `app.py:4261-4271`, `guard.py:268-473` | `core/approval-gate.mjs` 仅支持静态 `owned_paths`；多工位 `inherit` 协作缺动态租约与重命名双路径防撞 | 在 `swarm-bus.mjs` SQLite 中扩展带 TTL 的轻量 `file_leases` 表（用 `BEGIN IMMEDIATE` 原子检冲突，修补非包含型相交 Glob）；强释前核验四信号（含单次 `git rev-list --max-count=1 -- :(glob)`） |
| **9** | **`.worktreeinclude` 双端 `.gitignore` 防泄密** | `agent-orchestrator` `worktree_include.go:27-222` | `core/worktree-hooks.mjs` 的 `copy_files` 未校验目标分支 `.gitignore` | 复制本地未跟踪配置/密钥文件前，强制跑双端 `git check-ignore`，避免旧基线分支误把 `.env` 纳入 `git add -A` |
| **10** | **Codex 0.136+ Linked Worktree Hook 注入** | `agent-orchestrator` `codex/hooks.go:19-129` | 依赖 worktree 内配置在 Codex 0.136+ linked worktree 下可能失效 | 针对 Codex 0.136+ 的 `workspace="share"` 场景改用 `-c hooks.<Event>=...` 会话参数透传 |
| **11** | **高命中场景入口 & 匿名盲评 Consensus** | `codex-plugin-cc` `commands/{rescue,adversarial-review}.md` + `mumo`/`llm-council` | `core/consensus.mjs` 已有 `consensus`/`challenge`/`codereview`，但缺盲评交叉打分、Claim Map 与 `/gempt-rescue` 一键急救入口 | 升级 `consensus.mjs` 输出结构化 Claim Map（可选盲评轮）；封装 `/gempt-rescue`（打包当前 `HandoffPacket` 一键移交 Codex/异构 CLI 急救） |
| **12** | **PR / CI 自动回灌闭环（可选外延）** | `agent-orchestrator` `reactions.go:206-468, 1293-1308` | GemPT 当前闭环止步于本地 Worktree 合入，无远程 CI/PR 评论回灌 | 作为独立可选能力 `gempt watch-pr`：先发后落盘去重 + `withoutPRAuthorReplies` + 发送前二次查 resolved 状态，把 CI 报错/Review 评论唤醒原 `session_id` 修复 |

---

## 四、5 条全行业血泪反模式（GemPT 严禁踩坑）

1. **严禁养出上帝文件与镜像膨胀**：`mcp_agent_mail`（`app.py` 14,932 行）、`agent-orchestrator`（`manager.go` 9,533 行）、`oh-my-opencode`（675k TS + 171k Rust 双套镜像栈）无一例外都在中后期陷入维护泥潭。GemPT 保持“零第三方依赖 + 职责单一小模块”是核心竞争力，绝不为堆功能破坏模块边界。
2. **严禁把厂商怪癖泄漏进编排内核**：`agent-orchestrator` 的 `lifecycle/manager.go` 塞满 `if HarnessX` 分支，`overstory` 扩张到 11 个 Adapter 却有 7 个静默丢弃 hooks。GemPT 对 11 个 CLI Runner 必须坚持**显式能力声明表（`capabilities`）驱动逻辑**，缺失能力就显式降级或拒绝，严禁静默假装支持。
3. **严禁使用 Shell 前缀白名单 + 正则/sed 做安全护栏**：`overstory` 的 `git status && rm -rf` 绕过与 `..` 路径穿越证明，所有权限/路径边界必须在 Node 内做结构化参数解析 + `realpathSync` 校验（GemPT 的 `approval-gate.mjs` 路线正确，继续收紧即可）。
4. **严禁出现「配置了却默认关 / 校验了却没接线」的假功能**：`oh-my-opencode` 双套 failover 默认全关、`overstory` 3 个 watchdog 超时配置未传给 daemon、`codex-plugin-cc` 遗留死常量 `STOP_REVIEW_TASK_MARKER`。GemPT 每加一个机制必须配端到端状态流转单测验证接线生效。
5. **严禁膨胀顶层 MCP 工具数量**：`mcp_agent_mail` 49 工具把宿主上下文撑爆后被迫打裁剪补丁。GemPT 应死守现有精简 MCP 表面（`gpt_run` / `gpt_ask` / `gpt_ctl` / `gpt_swarm` / `gpt_board`），把新增场景原语下沉为 `mode`/`action` 参数或按需加载的 Skill。

---

## 五、可直接立项的 GemPT Wave 4 改造候选清单

| 档位 | 改造包 | 精准落点文件 | 验收标准（实测可验证） |
| :-: | :--- | :--- | :--- |
| **S（快赢 · 低风险）** | **1. O(1) `.discarded` 异步删 Worktree + 双端 `.gitignore` 复制校验** | `core/worktrees.mjs`、`core/worktree-hooks.mjs` | 含万级文件 Worktree 清理返回耗时 <50ms；脏 Worktree 自动 `undiscard` 回滚；未在目标分支 ignore 的 `.env` 被拦截不复制 |
| **S（快赢 · 低风险）** | **2. Reaper 群体误杀熔断 + `completed` 吸收态 CAS** | `core/reaper.mjs`、`core/run-store.mjs`、`core/swarm-bus.mjs` | 模拟 6/8 存活探针同时瞬时失败时触发熔断降级为 `ProbeFailed`、0 误杀；已 `completed` run 拒绝被晚到 reaper 覆写为 `failed` |
| **S（快赢 · 低风险）** | **3. Codex `app-server` 高频 Delta 退订 + `outputSchema` + 250ms 推断完结兜底** | `core/runners/codex.mjs`、`core/consensus.mjs` | 后台静默任务 IPC 事件数显著下降；`codereview`/`consensus` JSON 畸形率降至 0；模拟丢 `turn/completed` 时 250ms 内正常收敛不超时 |
| **M（核心防僵死）** | **4. 活进程死循环熔断 + 4 级递进看门狗 + 合成 `[worker_died]`** | `core/swarm-monitor.mjs`、`core/runs.mjs`、`core/reaper.mjs` | 连续 N 次同工具同参重复触发自动中断；卡死 Worker 经历 `warn → steer → log-triage → terminate` 后自动向父 Lead 发 `[worker_died]` 解除死等 |
| **M（核心防冲突）** | **5. `git merge-tree` 零副作用预检 + 轻量动态文件租约（含 4 信号陈旧判定）** | `core/swarm-merge-queue.mjs`、`core/swarm-bus.mjs`、`core/approval-gate.mjs` | 合入前 0 磁盘副作用输出冲突矩阵；同目录并发写入前 `BEGIN IMMEDIATE` 原子校验租约（覆盖相交 Glob 与 rename 双路径） |
| **L（场景跃升）** | **6. 场景化 `/gempt-rescue` + Claim Map 盲评共识 + 可选 `gempt watch-pr`** | `core/consensus.mjs`、`plugin/skills/`、新增 `core/pr-reactions.mjs` | `/gempt-rescue` 一键打包 `HandoffPacket` 移交急救；`consensus` 输出结构化 `Claim Map`；`watch-pr` 实测先发后落盘去重且忽略自身回复 |
