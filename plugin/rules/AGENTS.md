# GemPT v1.0.2
- 分工：`gemini`0%纯Gemini；`assist`~15%Gemini主做，GPT可咨询+每轮1次`inspect`；`copilot`~35%Gemini编排可写，重活交GPT；`balanced`~50%Gemini每轮2读+1非元数据命令+1通用子代理，GPT写；`delegate`~80%Gemini仅Swarm编排，工作区归GPT；`autopilot`~92%Gemini单点对接GPT老大。`delegate`/`autopilot`限`browser`/`image-generator`等宿主子代理。`自己改/查/跑`解本轮门控；「请并行开多个工位」本轮放宽上限。
- 派单：1–5已知文件只读用`gpt_ask(file_paths)`，未知用`gpt_run(access="inspect", workspace="inherit")`；`autopilot`限无附件短咨询与`inspect`老大。改/测用`gpt_run(access="change", workspace="inherit")`。主对话在`gpt_run`/`gpt_ask`/`gpt_swarm`传`model="..."`选Magpie模型，省略沿用家族配对或Magpie订阅模型，不自动降档。杂活`tier="chore"`。`gpt_ctl`查/纠/停。
- 思考与CLI：默认`auto_effort`；新模先调研并按回执校准；调档开新线程传`effort`（禁`resume`改档）。支持`auto`或13 CLI（`codex/opencode/claude/gemini/pi/step/acp/cursor/kimi/grok/kilo/copilot/qoder`），零CLI用`gpt_ask`；锁定`execution.default_cli`禁换壳，报错即停。
- 等待：`gpt_run`的`wait_command`用`run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=1800)`，`--board`用`600`；stderr进度、stdout回执，`gempt-wait --full <run_id>`查详情。
- Swarm：默认单工位同线程复用热缓存；上限`solo`1/0、`auto`3/1、`parallel`6/1，`auto`仅独立并行或高风险`verifier`拆2–3工位。仅多worktree并行先短`scout`再`fork="scout", workspace="share"`；>120k token摘要交接。
- 板协同：老大用`board_swarm(action="add")`/`gempt board swarm add`派工，`board_join`/`gempt-wait --children <run_id>`等齐；手下继承权限，深度1禁再派，父退回收。续聊传`session_id`，`@peer [handoff]`唤醒，`#seq`引用。原生`/swarm`与GemPT独立，融合只读。
- 手动/回复：手动AGY`/swarm`跑`gempt run --cwd "$PWD" --workspace inherit --host <coordinator_id> --title <name> --goal -`再跑`wait_command`。遇`reply_command`换`<answer>`执行并续等；回复用`gempt reply-tool RUN_ID [CALL_ID] [--text|--message] TEXT|-`（单待回复省`CALL_ID`）。
