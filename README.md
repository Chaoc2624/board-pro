# Board Pro

[English](#english) | [简体中文](#简体中文)

![Board Pro Cover](./assets/cover.png)

---

## English

**Board Pro** is a 4-in-1 Agent Command Center plugin for [Orca](https://onorca.dev) (`chaoc2624.board-pro`), built for high-concurrency multi-agent workflows:

1. **Review Board (Right Sidebar)**
   - **Pure-function SSOT engine & Storage v3**: deterministic 3-axis domain model (`Liveness × Health × Attention`), single canonical execution DAG (blocking N-hop cross-Bot parent/child inversions and stale window hijacks), and lossless Storage v3 separation (`triage-ledger-v3` + `turn-history-v3` with read-only v2 backup).
   - **Four triage buckets & dedicated Past Turns view**: **Unread / Working / Snoozed / Done** with unified root-based working counts (`working === workingRoots`), polymorphic Decision/Session/TurnHistory cards, workspace filtering, keyword search, Compact/Standard density switch, dedicated **Past Turns** sub-view isolated from Done, and one-click batch clear (auto-skipping decision items) with 60-second Undo.
   - **Inline `Needs You` decisions & single-card pure-reply folding**: answer structured Bot questions directly from the sidebar (including custom free-text replies) without switching tabs. Active `Needs You` decision cards stay pinned in **Pending**; when you ask a quick follow-up question in the linked chat (pure self-reply with zero background subtasks), it folds smoothly into the decision card with a subtle live breathing timer instead of cloning a duplicate card in **Working** (while real concurrent subtasks still remain in **Working** with a subtle `Decision pending` badge, and snoozing the decision immediately restores the chat to **Working**). When the originating chat is genuinely interrupted or all quota buckets are exhausted, Board Pro blocks blind sends to the dead chat, labels the action button explicitly (**Confirm & Reroute** / **Confirm & Start Relay**), annotates the original card with a handoff note, and shows a direct jump toast to the target chat—while healthy multi-bucket sessions (such as Antigravity with active Gemini quota) are never falsely hijacked by stale historical quota cards.
   - **Interrupted session model-switch & anti-stampede batch handoff**: resume any interrupted pending chat (`quota`, `failed`, `network`, `cancelled`, `stalled`, including `403 + pricingUrl` quota errors and Bot chats) via a unified Continue button + dedicated **Switch quota & continue / Switch model & continue** button that opens a top-level searchable Agent/model/effort modal (0px card/list height shift) backed by global catalog caching, disk hydration (`resume-catalog-cache-v1`), and SWR instant open. When `>= 2` interrupted cards accumulate, a sticky **Batch continue (N)** / **Batch handoff (N)** pill appears in Pending (and a matching single-tree shortcut appears inside running parent drawers with `>= 2` failed subtasks): it automatically defaults to **Continue as-is** when no quota exhaustion is present (e.g. network/stalled/cancelled interruptions) and **Switch model** whenever any card hits a quota limit (with a one-line reason note and full respect for manual mode toggles), reuses the same searchable picker in a collapsed 36px target bar, groups candidates by execution tree with anti-stampede `root_takeover` (injecting interrupted descendant checklists into the coordinator relay prompt and auto-converging covered child cards & optional system failure notices out of Pending), streams per-item progress, and supports one-click retry for failed items.
   - **Multi-level running task tree & health visibility**: aggregates nested Bot → Worker hierarchies up to 4 levels with clear indentation trunks, compact `Bot`/`Worker` role badges, distinct Running / Waiting / Interrupted states, parent-card tree health summaries (highlighting degraded trees with a subtle alert edge), and direct one-click model-switch rescue on interrupted intermediate Bot nodes.
   - **AI semantic titles (on by default, one switch to turn off)**: new conversations are retitled automatically (and `retitle-active` retitles on demand) using that conversation's own Agent and model; extracts crisp, date-free topic titles from early conversation turns and renders relative timestamps dynamically in the UI.
2. **Command Room (Full-Width Hub)**
   - Live **Bot Topology Overview** showing each Bot, its supervised child workers, active progress, and pending decisions.
   - **Project Office Map** grouping active and idle workspaces by repository.
3. **Daily Worklog & AI Summary**
   - Automatically records completed reviews, decisions, and todos alongside backfilled session history and Git commits.
   - View **Today / 7-day / 30-day** deliverable tables, task statecharts, Markdown exports, and agent-generated summaries.
4. **Todo Dispatch Kanban**
   - 4-column board (**Todo / Doing / Review / Done**) with priority tags and one-click agent dispatch into any Orca workspace.

### Screenshots

| Review Board (Sidebar) | Command Room (Hub) |
| --- | --- |
| ![Review Board](./assets/screenshots/01-review-board.png) | ![Command Room](./assets/screenshots/02-command-room.png) |

| Daily Worklog & AI Summary | Todo Dispatch Kanban |
| --- | --- |
| ![Worklog & AI Summary](./assets/screenshots/03-worklog-summary.png) | ![Todo Dispatch Kanban](./assets/screenshots/04-todo-kanban.png) |

### Installation

```bash
orca plugin install Chaoc2624/board-pro
```

Or search for **Board Pro** in **Orca → Settings → Plugins**.

Toggle the right sidebar anytime by clicking **Board Pro** in the status bar or running **Board Pro: Toggle Right Sidebar** from the Command Palette (no default keybinding is registered, avoiding shortcut conflicts with other plugins).

### Permissions, Local Data & External Tool Disclosure

Board Pro runs as a `trusted-worker` plugin and requests the following capabilities:

| Capability | Purpose |
| --- | --- |
| `storage:own` | Persist triage state (`triage-store-v2`), daily worklogs, todos, title ledger, view caches, and non-sensitive model catalog cache (`resume-catalog-cache-v1`) strictly inside the plugin's own storage directory (guarded under Orca's 256 KiB per-key limit). |
| `settings:own` | Read and update Board Pro's own settings (density, snooze default, workspace scope, optional AI titler config). |
| `agent:read` | Observe agent session status updates (`agent.status.changed`) to keep cards and status bar badges synchronized. |
| `agent:launch` | Dispatch todo items to an agent and resume interrupted sessions with a chosen Agent/model. |
| `history:read` | Backfill past session metadata (titles, timestamps, counts—never raw conversations) for the daily worklog. |
| `workspace:read` | Read project/workspace names, branches, and focus state for filtering, office grouping, and active-card highlighting. |
| `workspace:write` | Focus target sessions/workspaces, open the full-width Hub editor (`.board-pro/BoardPro`, added to `.git/info/exclude`, strictly user-triggered), and write back cleaned session titles when AI titling is enabled or manually triggered. |
| `notifications:show` | Optional desktop notifications (disabled by default) when new items enter Review or need a decision. |

In addition to Orca Host APIs, Board Pro performs the following local data lookups, UI automation, CLI calls, and optional external requests—**collecting zero telemetry**:

1. **Read-only local SQLite queries (`python3` + `sqlite3` with `?mode=ro`)**
   - Until public Orca Host APIs expose these fields, the worker spawns `python3` to run strictly read-only (`?mode=ro`, parameterized `?` bindings) queries against Orca's local `agent-session-domain.db` (`journal_items` and `journal_chat_state` tables) to read:
     - unresolved `kind='question'` elicitation prompts (`Needs You` pending questions);
     - latest task step tool calls, turn anchors/outcomes, and owner prompt positions (for live progress steps and multi-turn snapshot cards);
     - non-owner system/automation prompt classification (used to keep automated/system turns out of owner turn-snapshot cards and clean up legacy misclassified snapshot cards on startup).
   - It also runs strictly read-only (`?mode=ro`, parameterized `?` bindings) queries against Orca's local `orchestration.db` (`worker_dock_delegations`, `messages`, `bot_requests`, `bot_request_outcomes`, `open_bot_requests`, `runs`) to detect active cross-Bot handoff/question parent/child links for multi-level subtask grouping.
2. **UI automation via `orca computer` (user-triggered only; may prompt for macOS Accessibility permission)**
   - **Chat tab focusing**: when you click a chat card, Board Pro runs `orca computer get-app-state` and `orca computer click` targeting `com.stablyai.orca` to focus the corresponding native Orca chat tab or sidebar row (until a public Host API exists).
   - **In-chat turn locator (macOS-only)**: when you click a historical turn-snapshot card, Board Pro runs `orca computer` (`list-windows`, `get-app-state`, `click`, `hotkey`, `set-value`, `paste-text`, `type-text`, `press-key`) against the Orca window to open Orca's native "Find in chat" bar (`Cmd+F`), verify Accessibility focus is inside the Find-in-chat input before entering text, and step to the matching turn. Both flows run strictly on user clicks (never in background polls).
3. **Local `orca` CLI orchestration & session commands**
   - **Read/sync**: `orca agent list`, `orca worktree ps`, `orca bot list`, `orca bot chats` (including 14-day unclosed offline Bot chat backfill), `orca bot item list` / `show`, `orca orchestration inbox` / `worker-list` / `run-list`, `orca terminal list`, and `orca agent read` (for on-demand reply previews, historical turn lookup, delegated-launch detection, or AI title context when enabled/triggered).
   - **User-triggered actions**: `orca bot chats open`, `orca worktree activate`, `orca terminal switch` (focus/open sessions); `orca agent send` and `orca orchestration send` (inline reply, Needs You decision handoff, resume, and model-switch coordinator handoff); `orca agent installed`, `orca account list`, `orca bot set` (only when you pick a model switch on a Bot main chat), `orca account select` (only when you click **Switch quota & continue** and pick another account of the same provider), `orca agent models`, and `orca agent launch` (loading model/quota choices and launching relay chats on model-switch resume or Todo dispatch; coordinator handoffs may ask the coordinator Bot to run `orca orchestration worker-start` / `worker-stop`); `orca chat rename` and `orca terminal rename` (only when AI titling is enabled or manually triggered).
4. **Workspace `git log` inspection**
   - Runs read-only `git -C <repoPath> log` inside local workspace repositories to correlate recent Git commits with Daily Worklog entries.
5. **AI auto-titling (on by default; an explicit off is always respected)**
   - `autoTitleEnabled` defaults to **`true`**. If you switch it off in Settings, no background LLM requests or automatic tab renames run; the manual `retitle-active` command still works.
   - With the default `titleProvider = auto` and a blank `titleModel`, the title is generated by **the same Agent and model the titled conversation itself uses** (read from Orca's local session record; Claude / Codex via their lightweight one-shot CLIs with the conversation's own account home, Antigravity via `agy -p` with that model — its throw-away conversation is deleted right after). If the conversation's Agent/model is unknown, unsupported (e.g. omp / dsh), or unavailable (quota, missing CLI, timeout), Board Pro silently degrades to the previous default chain. Choosing a specific `titleProvider` or filling `titleModel` always overrides following.
   - Otherwise (or when degrading), Board Pro either:
     - spawns your local `claude` CLI (locked down with `--tools ""`, `--disable-slash-commands`, `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`, `--no-session-persistence`, `cwd: os.tmpdir()`, prompt via stdin) or local `codex exec` CLI (`--skip-git-repo-check`, `--sandbox read-only`, `--ephemeral`, `cwd: os.tmpdir()`, prompt via stdin `-`), using your own CLI quota/billing; or
     - sends short conversation excerpts (1–3 user/assistant snippets) to the user-configured `titleApiBaseUrl` (OpenAI-compatible `/chat/completions` API) authenticated with your locally stored `titleApiKey`.
6. **One-time read-only legacy store migration**
   - On first launch with an empty store, performs a strictly read-only scan of earlier plugin data directories (`local.triage-inbox` or `ahang008.review-board`) under Orca's local `plugins-data` folder; never writes to or alters source directories.

### Seamless One-Time Migration

On first launch with an empty store, Board Pro automatically checks for existing data from `local.triage-inbox` (lossless v2 import: triage store, worklog, todos, title ledger, resume preferences, and settings) or upstream `ahang008.review-board` (v1 cleaned import) in **strictly read-only mode**—never modifying source files.

### Credits & License

Originally evolved and deeply refactored from [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board) (MIT License, Copyright © 2026 `ahang008`).

Licensed under the [MIT License](./LICENSE).

---

## 简体中文

**Board Pro** 是一款面向 [Orca](https://onorca.dev) 的四合一 Agent 指挥中心插件（插件 ID：`chaoc2624.board-pro`），专为高并发多 Agent / 多 Bot 协作场景打造：

1. **审查看板（右侧栏）**
   - **纯函数单一真相源引擎与 Storage v3 隔离**：确定性三正交轴领域模型（`Liveness × Health × Attention`）、单一无环执行图 DAG（根治跨 Bot N 跳回调父子反转与过期窗口劫持），以及无损迁移的 Storage v3 持久化隔离（`triage-ledger-v3` + `turn-history-v3`，原 v2 只读备份不破坏）。
   - **四栏分流、统一计数与历史旧回合独立视图**：**未读 / 进行中 / 暂缓 / 已完成** 全面统一按根任务计数（`working === workingRoots`，状态栏/看板/指挥室零偏差），支持多态决策/会话/历史旧回合卡片、工作区筛选、关键词检索、标准/紧凑密度切换、独立的「历史旧回合」子视图（彻底不混入已完成主列表），以及「清空非阻塞」（自动跳过需拍板项）与 60 秒无损撤销。
   - **Needs You 原地拍板、纯追问单卡合一与防撞死会话**：直接在右侧栏回答 Bot 提问（含选项与「其他」自定义输入），无需跳出当前代码视图；活跃且未暂缓的 `Needs You` 拍板卡始终稳定留在**待处理**——当你在关联对话发出纯追问且无后台子任务时，运行态自动融合进该待决策卡并呈现柔和「回复中」呼吸计时，绝不在「进行中」克隆分身（若真有并发子任务或后台命令则留在「进行中」并附低饱和度「含待决策」徽标，暂缓决策后也会立即恢复进「进行中」）；仅当原会话真实中断或全桶额度耗尽时拦截盲发，明确区分「确认拍板并转投 / 确认拍板并新开接力」。
   - **全量中断换模型独立浮层与防踩踏批量交接**：覆盖全部 5 类待处理异常（配额不足 / 执行失败 / 网络中断 / 已取消 / 已停滞，含 `403 + pricingUrl` 与 Bot 会话），单卡底部提供纯粹的「▶ 继续」+「⇄ 切换额度并继续 / 切换模型并继续」按钮，后者直开可搜索独立选模型浮层（自动聚焦、0px 卡片位移）；当存在 ≥2 张异常中断卡时，待处理吸顶区条件浮现自适应的「批量继续 (N)」/「批量交接 (N)」入口（进行中父卡含 ≥2 个失败子任务时抽屉顶部亦同步提供单树自适应入口）：按实际中断原因自动选定默认模式（零配额不足默认「原模型继续」、含任意配额不足默认「换模型交接」，附一行极简原因说明并严格保留手动切换），同一窄栏抽屉支持双模式切换（折叠目标条 + 复用可搜索模型选择器）、按编排树分组与顶层协调器接管防踩踏（自动向接力提示词注入中断子任务清单并联动收敛旧子卡与系统失败通知）、实时逐项进度条与失败项一键重试。
   - **多层进行中任务树健康可视化**：支持最多 4 层嵌套 Bot → Worker 任务树缩进与树干线、紧凑 `Bot` / `Worker` 角色微标、运行中 / 等下级 / 自身异常三态区分、父卡左缘温和告警边与树级健康汇总，并允许在异常中间层 Bot 节点直接一键换模型救援。
   - **AI 语义改标题（默认开启，设置里一键可关）**：新对话会自动改标题（也可通过命令面板手动执行 `retitle-active`），默认使用该对话自身的 Agent 与模型，根据前几轮对话提炼 8–18 字纯净主题并动态渲染相对时间，不写死日期前缀。
2. **指挥室（全屏大看板）**
   - **Bot 拓扑总览**：实时展示每个 Bot 及其子 Worker 的执行状态、进度与待拍板队列。
   - **项目办公室视图**：按代码仓库聚合展示在岗与空闲工作区。
3. **按天工作日志与 AI 总结**
   - 自动记录已完成会话、拍板决策与待办闭环，结合历史会话回填与 Git Commit 关联。
   - 支持 **今日 / 近 7 天 / 近 30 天** 成果表格、任务流转 Statechart、一键导出 Markdown 与 Agent 深度周报。
4. **待办派单看板**
   - **待处理 / 执行中 / 待确认 / 已完成** 四列看板，支持优先级标记并一键指定工作区与 Agent 发车执行。

### 安装方式

```bash
orca plugin install Chaoc2624/board-pro
```

或在 Orca 客户端内打开 **设置 → 插件（Settings → Plugins）** 搜索 **Board Pro** 安装。

点击底部状态栏的 **Board Pro** 图标，或在命令面板中执行 **Board Pro: Toggle Right Sidebar** 即可展开或收起右侧栏（默认不注册全局快捷键，避免与其他插件冲突）。

### 权限、本地数据与外部调用说明

Board Pro 运行在 `trusted-worker` 模式，申请的最小必要权限如下：

| 权限 | 用途说明 |
| --- | --- |
| `storage:own` | 在插件专属存储目录中持久化审查看板状态、工作日志、待办、标题台账、视图缓存与非敏感模型目录缓存（`resume-catalog-cache-v1`，内置 200 KiB 单键安全预算守卫）。 |
| `settings:own` | 读取与保存插件自身配置项（密度、默认暂缓时长、工作区范围、可选 AI 标题通道等）。 |
| `agent:read` | 订阅 Agent 状态变化事件（`agent.status.changed`），保持卡片与底栏计数实时同步。 |
| `agent:launch` | 从待办看板一键派单启动 Agent，或在中断卡片换模型续跑。 |
| `history:read` | 读取本机历史会话元数据（标题、时间、消息数，不读取隐私正文）用于按天日志回填。 |
| `workspace:read` | 读取工作区列表、分支与当前焦点状态，用于筛选、项目分组与当前打开卡片高亮。 |
| `workspace:write` | 跳转聚焦会话与工作区、按用户点击打开全屏大看板文件（`.board-pro/BoardPro`，自动写入 `.git/info/exclude`），以及在用户开启或手动触发 AI 改标题时回写会话标题。 |
| `notifications:show` | 可选系统桌面提醒（默认关闭），在有新回复进入待审或需拍板时提醒。 |

除上述 Host API 外，插件完全本地运行、**零统计上报与追踪**，并明确披露以下全部本地数据读取、界面自动化与外部调用行为：

1. **只读查询 Orca 本地 SQLite 数据库（`python3` + `sqlite3`，严格 `?mode=ro`）**
   - 在 Orca 提供公开 Host API 之前，Worker 会调用本机 `python3` 以只读模式（`?mode=ro`、全参数化 `?` 绑定）查询 Orca 本地用户数据目录中的 `agent-session-domain.db`（`journal_items` / `journal_chat_state` 表），用于：
     - 读取未解决的 `kind='question'` 提问内容（待答 `Needs You` 问题）；
     - 读取任务步骤调用记录、回合锚点与结果、以及真实用户提问位置（用于进度步骤与多回合快照分流）；
     - 识别非主人触发的系统/定时自动化回合（用于将系统通知回合排除在旧回合快照卡外，并在启动时清理历史误收的脏卡）。
   - 同时以严格只读模式（`?mode=ro`、全参数化 `?` 绑定）查询 Orca 本地 `orchestration.db`（`worker_dock_delegations`、`messages`、`bot_requests`、`bot_request_outcomes`、`open_bot_requests`、`runs` 表），用于识别跨 Bot Handoff / Question 的父子归属关系并完成多层嵌套子任务归组。
2. **`orca computer` 界面自动化（仅用户点击触发，可能触发 macOS 辅助功能权限提示）**
   - **点击卡片聚焦聊天标签**：用户点击普通聊天卡片时，调用 `orca computer get-app-state` 与 `orca computer click` 作用于 `com.stablyai.orca` 窗口以聚焦目标原生聊天标签或侧栏项（待公开 Host API 提供后迁移）。
   - **旧回合快照卡对话内查找定位（仅 macOS）**：用户点击历史旧回合快照卡时，调用 `orca computer`（`list-windows`、`get-app-state`、`click`、`hotkey`、`set-value`、`paste-text`、`type-text`、`press-key`）作用于 Orca 窗口，自动呼出原生「在聊天中查找」（`Cmd+F`）、输入前严格校验辅助功能焦点位于查找输入框内，再步进高亮匹配的历史回合。上述操作均仅在用户主动点击时触发，绝不在后台轮询执行。
3. **本机 `orca` CLI 编排与会话操作**
   - **状态同步与只读读取**：`orca agent list`、`orca worktree ps`、`orca bot list`、`orca bot chats`（含近 14 天未关闭离线 Bot 聊天补回）、`orca bot item list` / `show`、`orca orchestration inbox` / `worker-list` / `run-list`、`orca terminal list`，以及 `orca agent read`（用于按需展开回复全文、旧回合定位、委派启动识别，及开启/触发 AI 标题时提取上下文）。
   - **用户主动触发动作**：`orca bot chats open`、`orca worktree activate`、`orca terminal switch`（聚焦或打开目标会话/终端）；`orca agent send` 与 `orca orchestration send`（原地回复、Needs You 拍板回传、继续执行，以及换模型续跑给协调者 Bot 发送交接指令）；`orca agent installed`、`orca account list`、`orca bot set`（仅在 Bot 主会话上选择换模型时调用）、`orca account select`（仅在点击「切换额度并继续」并选择同厂商另一账号时调用）、`orca agent models` 与 `orca agent launch`（读取模型与额度列表、换模型续跑或待办派单新开会话；交接消息可能通知协调者 Bot 调用 `orca orchestration worker-start` / `worker-stop`）；`orca chat rename` 与 `orca terminal rename`（仅在用户开启 AI 自动标题或手动触发 `retitle-active` 时写回标题）。
4. **工作区 `git log` 提交关联**
   - 在本机工作区仓库目录执行只读 `git -C <repoPath> log`，用于将近期 Git 提交关联到按天工作日志。
5. **可选 AI 自动标题（默认关闭，需用户主动开启）**
   - `autoTitleEnabled` 默认值为 **`false`**。未经用户在设置中显式开启（或手动执行 `retitle-active`），插件不会在后台调用大模型，也不会自动重命名任何标签。
   - 用户开启或手动触发后，插件将按配置二选一执行：
     - 调用本机 `claude` CLI（已加固：`--tools ""` 禁用内置工具、`--disable-slash-commands` 禁用斜杠命令/技能、`--strict-mcp-config --mcp-config '{"mcpServers":{}}'` 禁用所有 MCP、`--no-session-persistence`、`cwd: os.tmpdir()`、提示词走 stdin）或本机 `codex exec` CLI（`--skip-git-repo-check`、`--sandbox read-only`、`--ephemeral`、`cwd: os.tmpdir()`、提示词通过 `-` 走 stdin），消耗用户自身的 CLI 额度；或
     - 将少量对话摘录（1–3 条问答片段）发送至用户自行配置的 `titleApiBaseUrl`（OpenAI 兼容 `/chat/completions` 接口，使用仅保存在本机插件设置中的 `titleApiKey`）。
6. **首次启动一次性只读历史迁移**
   - 首次在空存储启动时，以严格只读方式扫描 Orca 本地 `plugins-data` 目录下的旧插件存储（`local.triage-inbox` 或 `ahang008.review-board`）完成一次性导入，绝不写入或修改源目录。

### 平滑数据迁移

首次在全新存储启动时，Board Pro 会以**严格只读**方式自动检测并导入历史数据（绝不修改源目录）：
- 优先从旧版 `local.triage-inbox` 无损导入全量 v2 数据（审查看板状态、按天日志、待办、标题台账、续跑偏好及全部设置项）；
- 若不存在，则兼容回退至上游 `ahang008.review-board` 执行 v1 清洗迁移。

### 致谢与开源协议

本项目基于开源插件 [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board)（MIT License，Copyright © 2026 `ahang008`）进行深度重构与功能演进。

采用 [MIT License](./LICENSE) 开源。
