---
name: gempt
description: >-
  Orchestrate GPT/Codex from Antigravity via Gemini family pairings and a free utility channel.
  Use when configuring gempt, deciding whether to delegate reasoning or coding to GPT/Codex,
  drafting structured Gemini-to-GPT task packets, steering multi-turn GPT/Codex sessions, or
  translating dense Astra/Sol outputs for the user.
---

# gempt — Gemini × GPT 协作编排手册

GemPT v1.0.2（Node `>= 22.13.0`）提供 `gpt_swarm`、`gpt_board`、`gpt_run`、`gpt_ask`、`gpt_ctl`，支持 13 种执行 CLI（`codex` / `opencode` / `claude` / `gemini` / `pi` / `step` / `acp` / `cursor` / `kimi` / `grok` / `kilo` / `copilot` / `qoder`）及 Hydrogen/Neon/Carbon 家族配对。启用本插件后 `rules/AGENTS.md` 常驻生效。

## 1. 首次配置

运行 `gempt discover` 探测网关与 CLI，`gempt init` 保存配置，`gempt status` 验证。在 Magpie **Plugins → GemPT → 概览** 调整工作分工、并发、配对、思考强度与执行权限。

## 2. 工具选择、并发与分工

- **只读 vs 写入**：Codex 模型只读审查统一用 `gpt_run(access="inspect", workspace="inherit")`（Codex OAuth 号池默认禁走 `gpt_ask`，避免一次性无工具线程浪费缓存；禁配 `workspace="share"`）；非 Codex 模型轻咨询或杂活 `tier="chore"` 用 `gpt_ask`。编辑/测试用 `gpt_run(access="change", workspace="inherit")`；多路并发改同仓加 `workspace="share"`（基于 `HEAD` 检出，不含未提交改动）。四层全权将工作区审查交单个 `inspect` 老大。
- **控制任务**：用 `gpt_ctl`（`status`/`steer`/`interrupt`/`reply`），面板见 [打开 GemPT](sidecar://gempt/gempt_live/)。

| 并发模式 | 活动上限 | `max_depth` | 派单策略 |
| :--- | :--- | :--- | :--- |
| `solo` | 1 | 0 | 单 `gpt_run` / `gpt_swarm` 工位合并读改验。 |
| `auto`（默认） | 3 | 1 | 默认单工位同线程到底复用热缓存；仅独立并行或高风险独立复核拆 2–3 工位。 |
| `parallel` | 6 | 1 | 按文件/领域分 2–4 工位（`delegate`/`balanced` 用 `gpt_swarm`，`autopilot` 由老大用 `board_swarm`）。 |

`max_depth=1` 时手下可再派 1 层助手（继承父权限，父退出时回收）；用户明示「请并行开多个工位」本轮放宽上限，下轮恢复。

### Coordinator 护栏与 Economist 缓存纪律

- **最小工位 + 证据交接**：按需扩编，任务单写清交付、约束与验收；交接仅列变更路径、验收结果、剩余风险，用 `#seq` 引用上下文。
- **缓存粘性与 Economist 路由**：同线程复用目标 96%+ 缓存命中。默认开启 `economist`（`active` / `shadow` / `off`），按缓存和上下文在 `continue`、检查点 `fork`（含失败/中断回滚）、`compact`（观察掩蔽）与新开 `fresh` 间选择。不因成本降低模型、档位或思考强度。可用 `gempt economics` 查看 ROI 与 Shadow Telemetry，用 `gempt compact-db` 压缩膨胀 `runs.sqlite`。

### 6 档工作分工

- **`gemini`（0%）**：纯 Gemini 与原生子代理；仅允许查看/中止旧 GPT 任务。
- **`assist`（~15%）**：Gemini 自由读写与命令；GPT 可咨询 + 每轮 1 次 `inspect` + `inherit`。
- **`copilot`（~35%）**：Gemini 编排并保留写入与子代理，重探索/大改/验证可交 GPT。
- **`balanced`（~50%）**：共享编排；Gemini 每轮基准 2 次定点读取、1 条非元数据命令、1 次通用子代理，GPT 写入。
- **`delegate`（~80%）**：GPT 负责探查、写入与非元数据命令，Gemini 仍可管多工位。
- **`autopilot`（~92%）**：Gemini 单点对接 1 个 GPT 老大；老大自做或用 `board_swarm(action="add")` 派工、`board_join`/`gempt-wait --children <run_id>` 等齐，Gemini 保留短咨询与验收。

`browser`/`image-generator` 始终可用；`delegate`/`autopilot` 禁用其余原生子代理。用户明示 `自己改/查/跑` 或 `skip GemPT` 时解除本轮门控。比率按未缓存输入 + 输出计算。

### 配对与思考强度

非 Autopilot 模式下可用 `gpt_swarm(action="models", all=true)` 查看模型列表。派单时在 `gpt_run`、单模型 `gpt_ask` 或 `gpt_swarm` 直接传 `model="provider/id"`。省略时沿用面板的 Gemini 家族配对或 Magpie 发现的订阅模型，遇到 429 配额限制可切换备用模型。杂活走 `/gempt-chore`（`gpt_ask(tier="chore")`）。

- **`auto_effort: true`（默认）**：仅调整思考强度，不切换模型。首轮按任务风险在 `low..xhigh` 自动定档，受 `model_effort_profiles` 约束（`step/*` 封顶 `high`，`astra` 保底 `medium`/`high`）；`resume` 锁档，禁中途加码；禁用 `ultra` 与高思考扇出。
- **首遇校准与升级**：新模型先简短调研推荐档位及高档退化边界，结合回执 `tokens_per_sec`、`reasoning_tokens` 校准并沉淀；失败/超时需调档时省略 `session_id` 新开线程传 `effort`。固定档位存 `routing_policy.mcp_effort`。

## 3. 任务单协议

在 `goal` 中提供已核实路径、符号、报错、保留接口及独立验收命令（如 `node --test ...`），并要求回报实测结果与剩余风险。好坏示例见 [task-packet-examples.md](./references/task-packet-examples.md)。

## 4. 会话 Swarm 与消息板

- **`gpt_swarm` & `gpt_board`**：`gpt_swarm` 用 `action="title"|"plan"|"add"|"status"|"model"|"kill"|"channel"` 规划多 CLI 工位，`gpt_board` 用 `action="post"|"read"|"wait"|"roster"` 读写协作板；通过 `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=600)` 执行 `gempt-wait --board <swarm_id>` 等候。锁定 `execution.default_cli` 时禁止传其他 `cli` 绕过报错。
- **角色工位**：`role="monitor"`（零 LLM 巡检停摆发 `@target [stall]`）；`role="narrator"`（只读更新 Overview 卡片）。
- **板边界与缓存前缀**：显式 Swarm 与 Autopilot 接入 `swarm.sqlite`（`codex`/`claude`/`opencode` 用原生板工具，其余用 `gempt board`）；原生 `/swarm`（`board.jsonl`）与 GemPT 独立不互醒。热分叉传 `fork="<member>"`，仅多 worktree 并行才前置短只读 `scout` 再 `fork="scout", workspace="share"`；>120k token 优先摘要交接。同批同模型把公共上下文放 `brief`；克制 `@name`、用 `#seq` 与 `channel` 分区；`gpt_ask` 保持 `file_paths` 集合稳定以复用缓存前缀。
- **手动 AGY `/swarm`**：执行 `gempt run --cwd "$PWD" --workspace inherit --host <coordinator_id> --title <name> --goal -` 后跑返回的 `wait_command`。

## 5. 内部纠偏闭环与人类汇报

1. `gpt_run` 的 `wait_command` 用 `run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)` 后台等待。遇 `reply_command` 替换 `<answer>` 执行并续等；或用 `gempt reply-tool RUN_ID [CALL_ID] [--text|--message] TEXT|-` / `gpt_ctl(action="reply")`。
2. 漏项/测试未过时带证据与 `session_id` 追问返工，单子任务内部拉扯不超过 `max_internal_rounds`（默认 3）；超限或遇架构拍板/破坏操作/渠道报错即停下汇报。
3. **汇报**：先给结论与影响 → 附实测命令/文件/结果及 `tier`/模型 → 2–5 条可操作要点，不堆砌底层细节。
