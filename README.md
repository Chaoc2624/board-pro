# Board Pro

[English](#english) | [简体中文](#简体中文)

![Board Pro Cover](./assets/cover.png)

---

## English

**Board Pro** is a 4-in-1 Agent Command Center plugin for [Orca](https://onorca.dev) (`chaoc2624.board-pro`), built for high-concurrency multi-agent workflows:

1. **Review Board (Right Sidebar)**
   - **Anti-bounce monotonic state machine**: persistent `ackCursor` + fencing token prevents completed or snoozed cards from falsely resurrecting on transient `working` flickers, subtask timeouts, `NO_REPLY`, or restarts.
   - **Four triage buckets**: **Review / Working / Snoozed / Done** with workspace filtering, keyword search, Compact/Standard density switch, and one-click batch clear (auto-skipping decision items) with 60-second Undo.
   - **Inline `Needs You` decisions**: answer structured Bot questions directly from the sidebar (including custom free-text replies) without switching tabs.
   - **Interrupted session model-switch resume**: resume interrupted or quota-exhausted chats by switching Agent, model, or reasoning effort from the split **Continue ▾** control.
   - **Background semantic AI titles**: extracts crisp, date-free topic titles from early conversation turns and renders relative timestamps dynamically in the UI.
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

Default shortcut: `Cmd+Alt+R` (macOS) / `Ctrl+Alt+R` (Windows/Linux) to toggle the right sidebar.

### Permissions Explained

Board Pro runs as a `trusted-worker` plugin and requests the following capabilities:

| Capability | Purpose |
| --- | --- |
| `storage:own` | Persist triage state (`triage-store-v2`), daily worklogs, todos, title ledger, and view caches strictly inside the plugin's own storage directory (guarded under Orca's 256 KiB per-key limit). |
| `settings:own` | Read and update Board Pro's own settings (density, snooze default, workspace scope, optional AI titler config). |
| `agent:read` | Observe agent session status updates (`agent.status.changed`) to keep cards and status bar badges synchronized. |
| `agent:launch` | Dispatch todo items to an agent and resume interrupted sessions with a chosen Agent/model. |
| `history:read` | Backfill past session metadata (titles, timestamps, counts—never raw conversations) for the daily worklog. |
| `workspace:read` | Read project/workspace names, branches, and focus state for filtering, office grouping, and active-card highlighting. |
| `workspace:write` | Focus target sessions/workspaces, open the full-width Hub editor (`.board-pro/BoardPro`, added to `.git/info/exclude`), and write back cleaned session titles. |
| `notifications:show` | Optional desktop notifications (disabled by default) when new items enter Review or need a decision. |

> **Local CLI & read-only data note**: To read multi-chat Bot metadata, structured `Needs You` items, and first-run read-only migration from earlier local/upstream installs (`local.triage-inbox` or `ahang008.review-board`), the worker invokes the local `orca` CLI and performs read-only lookups against Orca's local user-data directory. It never modifies other plugins' directories and collects zero telemetry.

### Seamless One-Time Migration

On first launch with an empty store, Board Pro automatically checks for existing data from `local.triage-inbox` (lossless v2 import: triage store, worklog, todos, title ledger, resume preferences, and settings) or upstream `ahang008.review-board` (v1 cleaned import) in **strictly read-only mode**—never modifying source files.

### Credits & License

Originally evolved and deeply refactored from [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board) (MIT License, Copyright © 2026 `ahang008`).

Licensed under the [MIT License](./LICENSE).

---

## 简体中文

**Board Pro** 是一款面向 [Orca](https://onorca.dev) 的四合一 Agent 指挥中心插件（插件 ID：`chaoc2624.board-pro`），专为高并发多 Agent / 多 Bot 协作场景打造：

1. **审查看板（右侧栏）**
   - **防回弹单调状态机**：持久化 `ackCursor` + Fencing Token，彻底避免已完成或已暂缓卡片在 `working` 闪断、子任务超时、`NO_REPLY` 或重启恢复时误复活。
   - **四栏高效分流**：**待审 / 进行中 / 暂缓 / 已完成**，支持工作区筛选、关键词检索、标准/紧凑密度一键切换，以及「清空非阻塞」（自动跳过需拍板项）与 60 秒无损撤销。
   - **Needs You 原地拍板**：直接在右侧栏回答 Bot 提问（含选项与「其他」自定义输入），无需跳出当前代码视图。
   - **中断换模型续跑**：额度耗尽或中断卡片提供「继续 ▾」分体按钮，支持切换 Agent、模型与推理强度后原地续跑。
   - **后台 AI 语义改标题**：自动根据前几轮对话提炼 8–18 字纯净主题并动态渲染相对时间，不写死日期前缀。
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

默认快捷键：`Cmd+Alt+R`（macOS）/ `Ctrl+Alt+R`（Windows/Linux）快速展开或收起右侧栏。

### 权限说明

Board Pro 运行在 `trusted-worker` 模式，申请的最小必要权限如下：

| 权限 | 用途说明 |
| --- | --- |
| `storage:own` | 在插件专属存储目录中持久化审查看板状态、工作日志、待办、标题台账与视图缓存（内置 200 KiB 单键安全预算守卫）。 |
| `settings:own` | 读取与保存插件自身配置项（密度、默认暂缓时长、工作区范围、AI 标题通道等）。 |
| `agent:read` | 订阅 Agent 状态变化事件（`agent.status.changed`），保持卡片与底栏计数实时同步。 |
| `agent:launch` | 从待办看板一键派单启动 Agent，或在中断卡片换模型续跑。 |
| `history:read` | 读取本机历史会话元数据（标题、时间、消息数，不读取隐私正文）用于按天日志回填。 |
| `workspace:read` | 读取工作区列表、分支与当前焦点状态，用于筛选、项目分组与当前打开卡片高亮。 |
| `workspace:write` | 跳转聚焦会话与工作区、打开全屏大看板文件（`.board-pro/BoardPro`，自动写入 `.git/info/exclude`）及回写整理后的会话标题。 |
| `notifications:show` | 可选系统桌面提醒（默认关闭），在有新回复进入待审或需拍板时提醒。 |

> **说明**：插件完全本地运行、无任何统计上报或追踪代码；仅在本机调用 `orca` CLI 读取 Bot/编排元信息，并在首次启动空存储时只读扫描历史数据目录完成一次性无损导入。

### 平滑数据迁移

首次在全新存储启动时，Board Pro 会以**严格只读**方式自动检测并导入历史数据（绝不修改源目录）：
- 优先从旧版 `local.triage-inbox` 无损导入全量 v2 数据（审查看板状态、按天日志、待办、标题台账、续跑偏好及全部设置项）；
- 若不存在，则兼容回退至上游 `ahang008.review-board` 执行 v1 清洗迁移。

### 致谢与开源协议

本项目基于开源插件 [`ahang008/orca-review-board`](https://github.com/ahang008/orca-review-board)（MIT License，Copyright © 2026 `ahang008`）进行深度重构与功能演进。

采用 [MIT License](./LICENSE) 开源。
