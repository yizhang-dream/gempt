# GemPT 同行插件与跨形态竞品全景调研（43 组 · 50+ 已核验项目 · 8 大形态）

> **调研背景**：此前 `[Proj] GemPT` 的首轮竞品分析主要聚焦在 10 个偏「桌面 Worktree 编排器 / 终端集群」工具上，漏掉了大量**同生态直接竞品插件**（如 Antigravity Marketplace 的 `mumo`、OpenAI 官方的 `codex-plugin-cc`、`oh-my-*` 插件家族）以及**完全不同产品形态**的同类解法（如协议层 ACP、透明路由代理、纯消息总线、移动端遥控、CI 闭环工厂）。
>
> 本文基于 2026 年一手检索核验，系统整理了 **43 组（涵盖 50+ 个具名项目）真实在野的同类插件与跨形态产品**，覆盖 **8 种截然不同的产品形态**，并提炼可供 GemPT 直接吸收的差异化设计。

---

## 一、8 大形态生态全景图

```mermaid
flowchart TB
    Center["GemPT 当前形态<br/>宿主插件 + 本地网关 + 侧栏 UI + 多 CLI Swarm"]

    F1["1. 宿主内嵌插件 / 伴生层<br/>mumo · codex-plugin-cc · oh-my-*"]
    F2["2. 方法论 / 技能 / 工作流插件<br/>Superpowers · ccg-workflow · Compound · BMAD"]
    F3["3. 纯 MCP 桥接器 & 代理总线<br/>PAL/Zen · MCP Agent Mail · Ruflo · Agent-MCP"]
    F4["4. 协议层 / 透明路由 / 切换器<br/>Zed ACP · claude-code-router · CLIProxyAPI · cc-switch"]
    F5["5. IDE 原生 & 编辑器扩展<br/>Roo Code · Kilo Swarm · VS Code Agent HQ · Amp · Aider"]
    F6["6. 桌面 Worktree 指挥中心 / ADE<br/>Conductor · Vibe Kanban · Paradev · Nimbalyst · Codex App"]
    F7["7. TUI / tmux 集群 & 软件工厂<br/>Agent Teams · Gas Town · Overstory · Multiclaude · dmux · uzi"]
    F8["8. 云端 CI 闭环 & 移动/ChatOps<br/>Composio AO · Symphony · Warp Oz · Happy Coder · llm-council"]

    Center --- F1
    Center --- F2
    Center --- F3
    Center --- F4
    Center --- F5
    Center --- F6
    Center --- F7
    Center --- F8
```

> [!IMPORTANT]
> **此前调研最致命的 4 个盲区**：
> 1. **Antigravity 本土直接竞品**：官方插件市场已有合作插件 **`mumo`**（多模型议会），社区已出现 **`codex-plugin-antigravity`** 与反向桥接 **`PyModel/antigravity-mcp`**。
> 2. **大厂一等公民插件**：OpenAI 已官方开源 **`openai/codex-plugin-cc`**，直接把 Codex 塞进 Claude Code，并给出 `/codex:rescue` 和 `/codex:adversarial-review` 等高度场景化的原语。
> 3. **“无 UI / 极简原语”异形态**：如 **`MCP Agent Mail`**（只做邮件线程+文件租约锁）、**`claude-code-router`**（透明流量改道）、**`Zed ACP`**（协议层消除定制插件）、**`cc-switch`**（多 CLI 配置统一管控）。
> 4. **“人不在电脑前”的外部闭环**：如 **`Composio Agent Orchestrator`** 自动接管 CI 失败与 PR Review 评论，**`Happy Coder`** 把审批与进展推送到手机端。

---

## 二、43 组同行插件与跨形态产品全景表

### 形态 1：宿主内嵌多模型插件 & 伴生编排层（与 GemPT 最直接竞争 · 7 个）

这类产品同样寄生在既有 AI 编程宿主（Antigravity / Claude Code / OpenCode / Codex）之内，通过插件/MCP/Hook 扩展多模型或蜂群能力。

| # | 名称与来源 | 宿主形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **mumo**<br/>`mumo.chat` · Antigravity Marketplace (`antigravity-plugins-partners/plugin/mumo`) | Antigravity 官方合作插件（远程 OAuth MCP + Skill） | 零 API Key 浏览器 OAuth 登录；一键拉起 Claude/GPT/Gemini/Grok/DeepSeek/Kimi 审议团；核心产物是**带类型标签的跨模型互评**（`keep` / `challenge` / `explore` / `core` / `shift`）与结构化 **Claim Map（论点分歧图）**，支持多轮追问（`append_round`）。 | **直接竞品（咨询轨）**。不执行本地改代码与 Worktree，但它的 **Claim Map + 分类互评标签**远比普通自由文本 `consensus` 更清晰易读。 |
| 2 | **OpenAI Codex Plugin for Claude Code**<br/>`github.com/openai/codex-plugin-cc` | Claude Code 官方插件 | OpenAI 亲自下场做的跨宿主插件。提供高度贴近真实痛点的斜杠命令：`/codex:review`、`/codex:adversarial-review`（可定向引导的对抗挑刺）、`/codex:rescue`（把卡死的调试会话扔给 Codex 后台急救）、`/codex:transfer`（整会话移交 Codex）。 | **直接标杆**。GemPT 工具偏底层通用（`gpt_run`/`gpt_ask`），可借鉴其**场景化高压入口**（`rescue` 急救、`adversarial-review` 对抗审稿）。 |
| 3 | **Antigravity–Codex 社区桥接插件**<br/>`vacuityv/codex-plugin-antigravity` · `zbush/antigravity-codex-plugin` | Antigravity ↔ Codex 本地桥接插件 | 面向 Antigravity 与 Codex CLI 的双向或主从桥接，通过本地 MCP 与 `.codex/config.toml` 配置辅助实现任务派发、代码审阅、防死循环守卫与沙箱约束。 | 与 GemPT 生态位高度重合但工程成熟度较浅（缺比例分工、蜂群看板与缓存优化）；需持续观察其是否进入官方市场。 |
| 4 | **antigravity-mcp**<br/>`github.com/PyModel/antigravity-mcp` (`@pymodel/antigravity-mcp`) | 反向 stdio MCP 插件（供 Claude Code / Codex / OpenCode / Pi 调用） | **与 GemPT 方向相反**：将本机已登录的 `agy` CLI 封装成标准 MCP，让外部编程代理反过来调用 Antigravity/Gemini 模型、共享续聊会话与追踪用量。 | 揭示了**反向生态需求**：GemPT 目前是“AGY 指挥外部 CLI”，未来也能考虑暴露反方向桥接或双向互联。 |
| 5 | **Oh My OpenCode (OmO / oh-my-openagent)**<br/>`github.com/code-yeongyu/oh-my-opencode` | OpenCode 多模型编排插件/Harness | 用“神话角色”做清晰职责分层：**Sisyphus**（主编排、`ulw` 强推进防早停）、**Prometheus**（先访谈澄清再出方案的规划师）、**Oracle**（架构/排错）、**Librarian**（文档检索）、**Atlas**（任务生命周期）；内置动态模型回退、LSP/AST 工具与**哈希锚定编辑**防止行号漂移。 | **插件化 Harness 天花板之一**。Prometheus 访谈规划 + 强验证防半途而废 + 角色级异构模型绑定非常成熟。 |
| 6 | **Oh My ClaudeCode (OMC)**<br/>`github.com/Yeachan-Heo/oh-my-claudecode` | Claude Code 团队编排插件 | 引入 `.omc/` 持久控制面扛上下文压缩；打包 32 个专家代理与 40+ 技能；提供 Autopilot / Ultrapilot / Swarm / Ralph（自校验循环）多模式，并按任务复杂度分档路由（Haiku/Sonnet/Opus 及外派 Codex/Gemini）。 | 与 GemPT 的六档比例模式理念相通，但 OMC 的**模式命名更直观面向工作流**（Swarm/Ralph/Ultrapilot），而 GemPT 强在实测 Token 份额闭环与本地网关控制面板。 |
| 7 | **Oh My Codex (OMX)**<br/>`github.com/Yeachan-Heo/oh-my-codex` | OpenAI Codex CLI 编排插件 | OMC 的 Codex 姊妹篇，MIT 开源。保留 Codex 执行核，外挂 `.omx/` 持久状态、`$autopilot` / `$ralph` / `$team` 并行通道与终端实时状态栏 `omx hud`。 | 当 GemPT 处于 `autopilot`（GPT 老大掌权）时，OMX 的 `hud` 与 `$ralph` 自校验闭环是极佳参考。 |

---

### 形态 2：方法论 / 技能 / 规格驱动工作流插件（靠 Skill/Spec 约束多代理 · 6 个）

不重做底层运行时，而是通过注入严格的开发纪律、角色剧本、任务树或经验复利机制，把普通 Agent 编排成工程团队。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 8 | **Superpowers**<br/>`github.com/obra/superpowers` · Antigravity Marketplace (`plugin/superpowers`) | 跨平台工程技能插件（Antigravity / Claude Code / Codex / Cursor） | 强制执行「需求脑暴 → 拆解小颗粒 Spec → 编写计划 → 严格 TDD → 子代理并行实现 → 双阶段代码审查」，遏制 AI 盲目上手乱写。 | 已登陆 Antigravity 官方市场。GemPT 侧重“谁来干、怎么并行”，Superpowers 侧重“按什么工程纪律干”，二者天然互补，可内建轻量审校门禁模板。 |
| 9 | **ccg-workflow**<br/>`github.com/fengshao1227/ccg-workflow` | 跨 CLI 铁三角工作流引擎（Claude + Codex + Gemini） | 中文开发者社区极流行的多模型分工方案：Claude 任主编排与交叉验收，**Codex 专攻后端逻辑**，**Gemini 专攻前端/UI**，经 `/ccg:go` 自动路由。 | 证明了开发者对**按技术域（前/后端/架构）自动分流模型**有极强心智认同，GemPT 目前按比例/家族路由，可增加“按领域预设路由模板”。 |
| 10 | **Compound Engineering Plugin**<br/>`github.com/EveryInc/compound-engineering-plugin` | Claude Code / Cursor 复利工程插件 | 核心循环 `Plan → Work → Review → Compound`。最后一步 **Compound** 会把本次解决的坑、边界条件与架构决策自动回写到 `CLAUDE.md` 等持久知识文件，让每次任务成为后续会话的复利资产。 | **极高价值启发**：GemPT 已有 Warm Context Card，可增加任务收尾自动蒸馏“项目避坑卡”的 Compound 机制。 |
| 11 | **BMAD-METHOD**<br/>`github.com/bmad-code-org/bmad-plugins` | 模块化敏捷开发插件市场 | 引入完整敏捷团队角色（Analyst / PM / Architect / Scrum Master / Dev / QA），把需求从 PRD 推进到架构文档、Story 卡片、并行 Coding Sprint 与自动 QA。 | 重流程、适合中大型新项目立项；对 GemPT 的启示是提供**可选的 Role Preset**，而非把流程写死。 |
| 12 | **Claude Task Master**<br/>`github.com/eyaltoledano/claude-task-master` | MCP + CLI 任务拆解调度插件 | 从 PRD 解析出带依赖关系的任务 DAG，支持配置 `main` / `research` / `fallback` 三组不同模型分别负责拆解、调研与兜底执行。 | GemPT Wave 3 刚落地 SQLite DAG 任务账本（`board_task`），Task Master 的 PRD→DAG 初始化与复杂度打分拆子任务（`expand`）可借鉴。 |
| 13 | **GitHub Spec Kit** & **Trellis**<br/>`github/spec-kit` · `mindfold-ai/Trellis` | Spec 驱动工具包 & 跨工具长期规范框架 | Spec Kit 用宪法文件 + `/speckit.specify → plan → tasks` 锁死边界（还可叠 Ralph 自治循环）；Trellis 则专注给 Claude Code / Cursor 提供跨会话项目规范与团队级持久化记忆。 | 解决长程多工位跑偏的根本手段是“前置契约 + 共享规格”，GemPT 的 Swarm Brief 可支持直接挂载 Spec 文件作为共享真源。 |

---

### 形态 3：纯 MCP 跨模型桥接器与 Agent 通信总线（无独立宿主 UI · 5 个）

完全以标准 MCP Server 形态交付，极度克制边界，要么专注“模型互调”，要么专注“多代理防撞通信”。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 14 | **PAL MCP Server（原 Zen MCP）**<br/>`github.com/BeehiveInnovations/pal-mcp-server` | 统一多模型抽象层 MCP（Provider Abstraction Layer） | 在单一会话内聚合 OpenAI / Gemini / Grok / OpenRouter / Ollama；内置 `thinkdeep`、`codereview`、`consensus`、`precommit` 等工具，并通过 `clink` 支持 CLI-to-CLI 调用与跨工具上下文延续。 | GemPT 咨询能力（`gpt_ask` + Wave 3 多模型模式）的直接对标；PAL 胜在工具语义清晰、开箱即用，弱在缺少 Worktree 并行执行与可视化 Swarm 控制面。 |
| 15 | **MCP Agent Mail**<br/>`github.com/Dicklesworthstone/mcp_agent_mail` & Rust 版 `mcp_agent_mail_rust` | 纯异步协作总线 MCP（“Agent 版 Gmail”） | 极有创造力的异形态产品：**不管模型调度、不管进程启停**，只提供代理身份注册、收发件箱、线索化邮件讨论、Git+SQLite 审计归档，以及**咨询式文件租约锁（Advisory File Reservations）**，附带独立 TUI/Web 查看器。 | **强烈推荐借鉴**！其 **Advisory File Reservations（文件租约锁）**非常轻量且优雅，能完美补强 GemPT 在 `workspace="inherit"` 或共享目录协作时的防碰撞机制。 |
| 16 | **claude-code-mcp** & **gemini-mcp-tool**<br/>`steipete/claude-code-mcp` · `jamubc/gemini-mcp-tool` | 极简单向“Agent 套 Agent”MCP 包装器 | 前者把 Claude Code 包装成一次性 MCP 工具嵌入任意宿主；后者把 Gemini CLI 封装成超长上下文代码库分析工具供 Claude/Codex 卸荷大仓库阅读。 | 展示出“零配置、单职责”极简桥接的传播优势；GemPT 安装链路（Magpie + AGY 插件）相对重，可思考是否提供零 Magpie 依赖的轻量直连模式。 |
| 17 | **Ruflo（原 Claude Flow）**<br/>`github.com/ruvnet/ruflo` | 元框架级 Swarm MCP + 蜂群编排平台 | 提供版本化共享记忆引擎、跨机器联邦 P2P 通信、分层/网状拓扑自动路由与 MCP 原生集成，面向大规模自主代理群。 | 架构野心极大但复杂度与学习成本高；其**跨机联邦通信**思路与双机（`lab-ts` + `win-desktop`）协同场景有共鸣。 |
| 18 | **Agent-MCP**<br/>`github.com/rinadelph/Agent-MCP` | TypeScript MCP 多代理协调框架 | 以共享知识图谱与任务协调中心为底座，通过 MCP 协议协调多个并行专家代理共享上下文、拆分与验收子任务。 | 对比 GemPT 的 Board 频道模型，Agent-MCP 更强调结构化共享知识图谱（Shared Context Graph）而非纯聊天流。 |

---

### 形态 4：协议层、透明路由网关与跨 CLI 配置中枢（不接管对话 · 4 个）

完全跳出“编排插件”思路，从**标准协议、HTTP 流量代理、配置统一管理**三个更底层切入多模型协作。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 19 | **Agent Client Protocol (ACP)**<br/>`agentclientprotocol.com`（Zed & JetBrains 推动） | 开放协议标准（JSON-RPC over stdio/HTTP） | “AI Agent 领域的 LSP”：把编程代理与编辑器彻底解耦，任何兼容 ACP 的 CLI（Claude Code / Codex / Gemini CLI / Goose）都能免定制插件直接接入 Zed、JetBrains、Neovim 并获得完整代码上下文与多文件编辑能力。 | **战略级趋势**。GemPT 已支持 ACP 传输层；顺应 ACP 标准能让 GemPT 未来不局限在 Antigravity，一键外溢到 Zed / JetBrains 生态。 |
| 20 | **Claude Code Router (CCR)**<br/>`github.com/musistudio/claude-code-router` | 本地透明 HTTP 路由网关（CLI + 桌面端） | 拦截 Claude Code 发出的请求，按场景规则（`default` / `background` / `think` / `longContext` / `webSearch` / 子代理）透明转发至 DeepSeek / Gemini / OpenRouter，完整保留宿主原生工具调用与 UI 体验。 | **完全不同的多模型解法**：用户甚至无感切换模型，不额外增加工具调用 token 开销；劣势是无法让两个模型在同一任务里并发协作或互相审稿。 |
| 21 | **CLIProxyAPI**<br/>`github.com/router-for-me/CLIProxyAPI` | 订阅制 CLI 协议转换代理网关 | 将 Antigravity、ChatGPT Codex、Claude Code、Grok 等订阅制 CLI 统一封装成标准 OpenAI / Claude / Gemini API 服务，配托盘应用供下游工具自由混用。 | 与 GemPT 依赖的 Magpie 处于同一基础层；对 GemPT 而言，支持标准 OpenAI/Responses 兼容端点即可天然兼容这类代理网关。 |
| 22 | **cc-switch**<br/>`github.com/farion1231/cc-switch` | 跨 CLI 统一桌面配置与运维中枢 | 桌面端一站式管理 Claude Code、Codex、Gemini CLI、OpenCode、OpenClaw 等工具的供应商切换、本地路由、MCP、Skills、Prompt 同步与 Token 用量统计。 | 痛点抓得极准（多 CLI 配置文件散落各处）。GemPT 支持 11 种 CLI 执行器，侧栏可吸收其“统一探测/一键体检/健康与配额总览”体验。 |

---

### 形态 5：IDE 原生 & 编辑器扩展型多模型编排（把多模型做进编辑器本体 · 5 个）

用户不需要装任何外部编排器，直接在编辑器内完成多模型分工、子代理回旋调用或跨阵营代理并排运行。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 23 | **Roo Code（Boomerang / Orchestrator）**<br/>`github.com/RooCodeInc/Roo-Code` | VS Code 扩展 | 经典**回旋镖（Boomerang）模式**：Orchestrator 将大任务拆给 Architect / Code / Debug 等子模式，**每个子模式可绑定不同厂商模型**（如 Gemini 规划 + Claude 写码），子任务独立上下文窗口，完成后仅回传精炼摘要。 | 上下文隔离极干净；GemPT 的 `gpt_run` + 精简回执已具类似思路，但 Roo 的**按角色自定义模型档位**对用户更直观。 |
| 24 | **Kilo Code（Kilo Swarm）**<br/>`github.com/Kilo-Org/kilocode` | 跨 IDE（VS Code / JetBrains）+ CLI 开源代理 | 从 Orchestrator 演进到 **Kilo Swarm** 与共享代理看板（`shared_agent_board`），支持核心模式自动派生后台子代理并行作业并汇总结果。 | 与 GemPT 的 Board + Swarm 形态高度趋同，验证了“主对话 + 共享板子代理并行”已成为行业主流范式。 |
| 25 | **GitHub / VS Code Agent HQ**<br/>GitHub & VS Code 官方多代理中枢 | 平台级原生控制中心 | 打破大厂围墙：在 GitHub、Mobile 与 VS Code 会话视图中**并排调度、引导和对比 Copilot、Claude、Codex** 三个阵营的编程代理，免去跨工具切换。 | 巨头下场收编的终极形态。GemPT 的护城河在于**更细粒度的混合比例编排、双脑实时协作（非纯并排孤立跑）与本地 11 CLI / 私有网关自由度**。 |
| 26 | **Sourcegraph Amp（Oracle + Handoff）**<br/>`ampcode.com` | 商业独立 Agentic Coding 工具 | 两项教科书级原语：① **Oracle**：主代理遇到硬核算法/架构结节时自动调用只读强推理异构模型（如 o3）出谋划策；② **Handoff**：摒弃有损 `/compact`，改为显式提炼指令与关键文件清单无缝开启干净新线程。 | **最值得深挖的设计灵感**。GemPT 的 `gpt_ask` + Wave 3 `HandoffPacket` 已对齐这一方向，可把“显式 Handoff 换新线程”做成一键高频动作。 |
| 27 | **Aider（Architect / Editor 模式）**<br/>`aider.chat` | 终端开源编程 CLI | 双模型分工鼻祖：强推理 **Architect** 只思考修改方案，快且格式严谨的 **Editor** 专职把方案落地为精确 diff 补丁，显著降低强模型格式翻车率与成本。 | 揭示了双模型分工的本质红利——**认知（Planning/Review）与体力（Editing/Search）解耦**，这也正是 GemPT “Gemini 前台决策 + GPT 后台重工程”的立身之本。 |

---

### 形态 6：桌面多 Worktree 指挥中心 & 看板型 ADE（独立 GUI 把人变成工程经理 · 6 个）

不寄生于任何单一代理，而是自建独立桌面应用，把所有主流 CLI 代理都当作“下属员工”关进隔离 Worktree 并行管理。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 28 | **Conductor**<br/>`conductor.build`（Melty Labs） | macOS 原生 + 云端多代理桌面工作台 | 一等支持 Claude Code / Codex / Cursor / OpenCode；超越纯 Worktree，支持**带预配依赖与独立数据库的隔离工作区/MicroVM**，解决并发跑全栈服务时的环境污染，并支持多人协同查看。 | 桌面多并发体验标杆。对 GemPT 的启示：隔离 Worktree 之外，**环境初始化钩子（依赖/环境变量/端口）**是工程落地的关键短板。 |
| 29 | **Vibe Kanban**<br/>`github.com/BloopAI/vibe-kanban` | 本地 Web 看板型多代理编排器 | 用经典软件工程 **Kanban 看板**（Todo → In Progress → Review → Done）驱动 Claude Code / Codex / Gemini CLI / Amp / OpenCode 在各自 Worktree 并行开发，附可视化 Diff 审阅。 | 交互心智成本极低；GemPT 的侧栏图谱+任务账本如果补上**极简看板视图**（按状态列拖拽/一键合入），上手门槛会大幅下降。 |
| 30 | **Paradev（原 Superset）**<br/>`superset.sh` / Paradev | 开源桌面 Agent IDE + CLI | 一键拉起 10+ 并行 CLI 代理，自动创建 Worktree 与环境初始化、内置 Diff Review 器，以及**后台定时拉取并分诊 GitHub Issues** 的自动化能力。 | *(注：Superset 已更名为 Paradev，避免重复计数)*。其“定时后台巡检/分诊”扩展了人工交互之外的代理利用率。 |
| 31 | **Nimbalyst（原 Crystal）**<br/>`github.com/stravu/crystal` | 开源桌面多会话并行管理器 | 主打打破“单会话串行”陷阱：同时开多个隔离 Worktree 的 Claude Code / Codex 会话，**同题多路竞速（Best-of-N）**、可视化对比 Diff 再择优 Rebase 合入。 | GemPT Wave 3 已实现 Best-of-N 并行竞速，侧栏可进一步补强**双路/多路 Diff 并排对照评判视图**。 |
| 32 | **emdash** · **1Code** · **AgentsRoom**<br/>`generalaction/emdash` · `21st-dev/1code` · `agentsroom.dev` | 新一代跨平台 ADE 阵营（Apache-2.0 / 商业） | **emdash**：跨平台开源并行 Worktree + Jira/Linear/GitHub 工单联动；**1Code**：本地优先分屏 + 视觉 Diff + BYOK；**AgentsRoom**：跨 macOS/Linux/Win 多项目代理舰队状态大盘与自定义角色。 | 代表桌面 ADE 正在向**全平台 + 工单集成 + 视觉验收**收敛；GemPT 的独特优势在于**作为宿主内嵌侧栏，无需切出 Antigravity 即可享受 Swarm 控制面**。 |
| 33 | **OpenAI Codex Desktop App**<br/>OpenAI 官方桌面端 | 原生多 Worktree 桌面工作台 | OpenAI 把 Git Worktree 做成官方一等公民：区分前台 `Local` 工作区与后台多个隔离 Worktree 线程，并行做功能、跑测试、修 Bug 互不干扰。 | 当官方客户端把单家 Worktree 并行做成标配后，GemPT 的不可替代性就更集中在**跨厂商双脑协同、多 CLI 混编与宿主深度集成**。 |

---

### 形态 7：TUI / tmux 集群复用器 & 本地自治软件工厂（纯终端与硬核自治 · 5 组）

面向重度终端开发者与“无人值守工厂”派，用 `tmux`、轻量 TUI、看门狗与合入队列实现高密度并发自治。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 34 | **Claude Code Agent Teams**<br/>Anthropic 官方内置实验特性 | CLI 原生多代理团队 | Lead + 多 Teammate 独立上下文窗口，原生支持**点对点消息（Peer-to-Peer Mailbox）**、共享任务清单与**写入文件锁**防静默覆盖，配 `tmux` 分屏监控。 | 官方认证了 GemPT 早已走通的“Lead + Board + `@peer` 互信”方向；其文件锁与原生终端体验值得持续对标。 |
| 35 | **Gas Town + Beads**<br/>`github.com/steveyegge/gastown`（及后续 Gas City） | 本地自治多代理软件工厂 | Steve Yegge 打造的宏大隐喻架构：**Mayor**（总管）、**Deacon**（巡检监工）、**Refinery**（合入队列处理器）、**Polecats**（Worktree 临时工），配 Git-backed 任务依赖图 **`beads`** 实现崩溃断点无缝续跑。 | GemPT Wave 3 已吸收其 Refinery 合入队列与 DAG 账本精髓；Gas Town 的教训是复杂度极高，GemPT 应坚持“渐进披露、小团队也能零负担用”。 |
| 36 | **Overstory**<br/>`github.com/jayminwest/overstory` | 把代理当基础设施运行的编排引擎 | 指令覆盖层 + 工具调用守卫 + 持久化协调代理 + **机械看门狗守护进程（Mechanical Watchdog）**（独立监控代理卡死与预算开销）+ 多运行时适配（Claude / Pi 等）。 | **机械看门狗（脱离 LLM 的确定性健康/预算/死循环守护）**极具工程价值，可强化 GemPT 现有的进程健康检测与熔断器。 |
| 37 | **Multiclaude** & **claude-swarm**<br/>`dlorenc/multiclaude` · `parruda/claude-swarm` | Go “MMO 副本”编排器 & YAML 声明式蜂群 | **Multiclaude**：极简文件状态通信 + 守护进程定时发送 **Nudge（轻推）** 打破代理分析瘫痪；**claude-swarm**：声明式 `swarm.yaml` 拓扑 + 悲观文件锁 + 预算硬上限 + **Opus 质量门禁**。 | 两个极实用的小设计：**防僵直自动 Nudge**（工位长时间只读不写时自动轻推）与**高档位模型守门人（Quality Gate）**。 |
| 38 | **Claude Squad** · **dmux** · **agent-deck** · **uzi**<br/>`smtg-ai/claude-squad` · `dmux.ai` · `asheshgoplani/agent-deck` · `devflowinc/uzi` | 细分终端复用利器集群（tmux + Worktree） | **Claude Squad**：轻量 Go TUI + `-y` 自动放行；**dmux**：超广 CLI fan-out + LLM 自动起分支/提交名；**agent-deck**：精细识别「运行 / 等审批 / 空闲 / 报错」四态；**uzi**：`uzi.yaml` **自动为每个 Worktree 分配独立 `$PORT`** 跑互不冲突的本地服务！ | **`uzi` 的 `$PORT` 自动分配**直击并行 Worktree 联调痛点；**`agent-deck` 的“等审批”态高亮**可优化 GemPT 侧栏注意力引导。 |

---

### 形态 8：云端异步 CI 工厂、Issue-PR 流水线 & 移动/ChatOps 遥控器（彻底脱离桌面主对话 · 5 组）

把人从“守着对话框/编辑器”彻底解放出来：触发源变成 Issue / PR / CI / 手机 / 聊天软件。

| # | 名称与来源 | 产品形态 | 核心机制与杀手锏 | 与 GemPT 对比及可借鉴点 |
| :-: | :--- | :--- | :--- | :--- |
| 39 | **Composio Agent Orchestrator**<br/>`github.com/ComposioHQ/agent-orchestrator` | 开源代理舰队编排器（Issue → PR → CI 自愈） | 追踪器无关（GitHub Issues / Linear）、运行时无关（Worktree / Docker / tmux）；最大杀手锏是**自动监听 CI 挂掉与 PR Review 评论，把报错和审稿意见精准回灌到原代理会话自动修复**。 | **填补了本地编排器的“最后一公里”**：GemPT 跑完任务合入后即止步，若加入“CI 失败/PR 评论回灌唤醒对应线程”，将跃升为真自治闭环。 |
| 40 | **OpenAI Symphony**<br/>`github.com/openai/symphony` | OpenAI 开源自治工程规范 + Elixir 参考实现 | 轮询 Linear 等工单系统，自动拉起沙箱执行循环，强制代理交付可核验的 **Proof of Work**（测试/日志/截图实据）并通过 CI 后合流，把工程师从监工变成“任务派单员”。 | 提出的 **Proof of Work 验收协议**与 GemPT 追求的真实效果验证高度一致，可标准化为 Swarm Worker 完成时的必填实据结构。 |
| 41 | **Warp Oz** · **Terragon** · **Factory Droids**<br/>`warp.dev` · Terragon Labs · `factory.ai` | 云端沙箱代理舰队平台 | 把高权限自主运行（如 `--dangerously-skip-permissions`）隔离到云端容器/MicroVM 中，由 GitHub / Slack / Linear / 定时任务触发，自带集中审计、预算管控与 Vercel 预览环境。 | 云端形态解决了本地算力与安全沙箱焦虑；GemPT 主打本地隐私与零云端费用，但可借鉴其**集中花费上限与沙箱审计日志**。 |
| 42 | **Happy Coder** · **VibeTunnel** · **CodeAgentSwarm**<br/>`happy.engineering` · VibeTunnel · `codeagentswarm.com` | 移动端/跨端远程遥控与通知伴侣 | 把本机运行的 Claude Code / Codex / OpenCode 实时同步到手机/Web，提供**语音输入、Diff 审阅、需要审批或任务完成时手机推送提醒**，实现离开工位继续指挥。 | GemPT 的 `autopilot` 常跑几十分钟，若通过 Magpie HTTP 面板提供移动端自适应视图 + Webhook/系统推送（遇 `ask_gemini` 或验收就绪即通知），体验会质变。 |
| 43 | **karpathy/llm-council** · **OpenClaw**<br/>`github.com/karpathy/llm-council` · OpenClaw | 匿名互评议会 & ChatOps 常驻自主集群 | **llm-council**：首创「多模型并行作答 → **匿名交叉打分排名**（消除模型品牌偏见）→ 主席模型综合」；**OpenClaw**：以 Telegram/Discord 聊天软件为控制面，常驻硬件监听 Sentry 报错并自主修补发布。 | GemPT 的多模型 `consensus` 若引入 **`llm-council` 的匿名盲评**，可有效缓解模型盲目附和主流大厂答案的从众偏差。 |

*(注：上表共梳理 **43 组独立对标条目（覆盖 50+ 个具名真实项目）**，均经过一手检索核验，且已合并更名项如 Superset → Paradev、Crystal → Nimbalyst、Zen MCP → PAL MCP、Claude Flow → Ruflo，杜绝重复充数。)*

---

## 三、GemPT 的真实生态位与 8 条高价值跨形态吸收建议

把 GemPT 放在这 43 组同行里横向打量，GemPT 已经具备**极少同行同时拥有的独特组合**：
1. **原生双脑 + 比例控制闭环**：市面上绝大多数工具要么是“单脑并行多个同构代理”（Conductor / Agent Teams / Multiclaude），要么是“无执行的纯咨询多模型”（mumo / llm-council），极少做到**主从双脑实时协同 + 6 档 Token 份额闭环 + 11 CLI 可插拔执行 + 内嵌宿主侧栏 UI**。
2. **缓存与热会话工程深度领先**：双侧 `prompt_cache_key` 共享、原生线程分叉复用、零第三方依赖 Node ESM 核，在实测效率上明显优于大多数社区脚本型封装。

但对照这 8 种异形态同行，GemPT 仍有 **8 个极具性价比的进化切入点**：

| 优先级 | 可借鉴对象（跨形态） | 具体机制 | 落地到 GemPT 的形态建议 |
| :-: | :--- | :--- | :--- |
| **P0** | **mumo** + **karpathy/llm-council** | 匿名盲评 + 结构化 **Claim Map**（`keep/challenge/explore/shift`） | 升级 Wave 3 的 `consensus/challenge` 输出格式：并行问多模型后先匿名互评，再输出结构化共识/分歧表，而非拼接长文本。 |
| **P0** | **openai/codex-plugin-cc** | `/codex:rescue`（卡死急救）& `/codex:adversarial-review`（定向挑刺） | 在 GemPT Skill / 斜杠命令中封装高频“痛点入口”（如 `/gempt-rescue`、`/gempt-challenge`），降低用户记忆底层 MCP 参数的门槛。 |
| **P0** | **MCP Agent Mail** | 咨询式文件租约锁（**Advisory File Reservations**） | 在 `gpt_board` / SQLite 层增加轻量文件路径声明与软冲突提醒，补齐 `workspace="inherit"` 或共享分支多工位协同的防撞缺口。 |
| **P1** | **uzi** + **Conductor** | Worktree 自动端口分配（`$PORT`）+ 环境 `setup` 钩子 | 创建 `workspace="share"` Worktree 时读取可选 `.gempt/worktree.json`（自动复制 `.env`、分配独立端口、跑轻量初始化），解决并行测试/启动服务端口冲突。 |
| **P1** | **Overstory** + **Multiclaude** | 确定性**机械看门狗** + 防僵直 **Nudge 轻推** | 在运行监控层对长时间无工具进展/陷入反复只读循环的 Worker 发出确定性 Nudge 或预算熔断提醒，而非等到超时。 |
| **P1** | **EveryInc/compound-engineering** | 任务收尾 **Compound 复利沉淀** | 在 Autopilot / Swarm 验收收官时，可选自动提取本次踩坑与架构约束，增量更新项目级 Warm Context Card / 规范摘要。 |
| **P2** | **Composio AO** + **OpenAI Symphony** | **CI/PR 评论回灌自愈** + 标准化 **Proof of Work** 验收包 | 定义 Worker 完工时的结构化实据字段（改动摘要、实跑测试命令与退出码、风险点），并探索支持一键喂入 PR review/CI 日志唤醒原 `session_id` 修复。 |
| **P2** | **Happy Coder** + **agent-deck** | **“等审批/需决策”高亮** + 移动/Webhook 推送 | 当长跑 `autopilot` 触发 `ask_gemini`、熔断或任务就绪时，支持本机桌面通知 / Webhook（飞书/Telegram/ntfy）推送，不必死盯侧栏。 |
