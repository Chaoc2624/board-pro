import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import {
  AI_SUMMARY_PROMPT_MAX_CHARS,
  buildAiSummaryAgentPrompt,
  buildWorklogSnapshot,
  buildWorklogSummary,
  emptyWorklogStore,
  formatLocalDate,
  mergeHistorySessions,
  normalizeWorklogStore,
  recordDecisionToWorklog,
  recordSessionToWorklog,
  recordTodoDoneToWorklog,
  renderWorklogMarkdown,
  writeAiSummaryContextFile,
  type WorkspaceMeta
} from './worklog'

describe('daily worklog engine', () => {
  test('merges live/completed sessions and history backfill without overwriting rich summaries', () => {
    const now = new Date(2026, 11, 11, 18, 30, 0).getTime()
    const yesterday = new Date(2026, 11, 10, 14, 0, 0).getTime()
    const todayStr = formatLocalDate(now)
    const yestStr = formatLocalDate(yesterday)

    const liveSess: LiveSession = {
      id: 'sess-a1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'board-workspace',
      repo: 'board-pro',
      paneKey: 'p1',
      title: '完成按天工作日志模块',
      lastAssistantMessage: '已实现按天聚合与 Markdown 日报导出，全部单测通过。',
      updatedAt: now
    }

    const r1 = recordSessionToWorklog(
      emptyWorklogStore(),
      liveSess,
      'completed',
      now,
      [{ sha: 'a1b2c3d', subject: 'feat: 新增按天工作日志引擎', at: now }],
      'main'
    )
    assert.equal(r1.changed, true)

    const wsMap = new Map<string, WorkspaceMeta>([
      ['wt-1', { id: 'wt-1', name: 'board-workspace', project: 'board-pro', branch: 'main' }],
      ['wt-2', { id: 'wt-2', name: 'web-app', project: 'web-app', branch: 'feat/ui' }]
    ])

    const r2 = mergeHistorySessions(
      r1.store,
      [
        {
          sessionId: 'sess-a1',
          agent: 'antigravity',
          title: '泛化的历史标题',
          workspaceId: 'wt-1',
          branch: 'main',
          createdAt: now - 3600_000,
          updatedAt: now,
          messageCount: 18,
          totalTokens: 12000,
          running: false
        },
        {
          sessionId: 'sess-y1',
          agent: 'codex',
          title: '昨天修复登录重定向循环',
          workspaceId: 'wt-2',
          branch: 'feat/ui',
          createdAt: yesterday - 1800_000,
          updatedAt: yesterday,
          messageCount: 9,
          totalTokens: 5400,
          running: false
        }
      ],
      wsMap,
      now,
      7
    )

    assert.equal(r2.changed, true)
    const snap = buildWorklogSnapshot(r2.store, now, 7)
    assert.equal(snap.days.length, 7)
    assert.equal(snap.days[0].date, todayStr)
    assert.equal(snap.days[0].count, 1)
    assert.equal(snap.days[1].date, yestStr)
    assert.equal(snap.days[1].count, 1)

    // Completed summary & title stay preserved while history metadata (`messageCount`, `totalTokens`) enriches it.
    const todayEntry = snap.entries.find((e) => e.sessionId === 'sess-a1')!
    assert.equal(todayEntry.title, '完成按天工作日志模块')
    assert.ok(todayEntry.summary.includes('已实现按天聚合'))
    assert.equal(todayEntry.messageCount, 18)
    assert.equal(todayEntry.totalTokens, 12000)
    assert.equal(todayEntry.commits?.[0].sha, 'a1b2c3d')

    // Roundtrip normalization keeps entries intact.
    const restored = normalizeWorklogStore(JSON.parse(JSON.stringify(r2.store)))
    assert.equal(Object.keys(restored.entries).length, 2)
  })

  test('records Needs you decisions and completed todos and renders clean Markdown digest', () => {
    const now = new Date(2026, 11, 11, 20, 15, 0).getTime()
    const item: NeedsYouItem = {
      id: 'item:150',
      number: 150,
      uid: 'uid-150',
      title: '确认 v0.5.0 发布策略',
      botName: '工程助手',
      chatId: 'chat-bot-1',
      questions: [{ prompt: '立即发布？', options: [{ label: '发布' }], recommended: 0 }],
      updatedAt: now,
      version: 2
    }

    const r1 = recordDecisionToWorklog(emptyWorklogStore(), item, '立即发布', now)
    const r2 = recordTodoDoneToWorklog(
      r1.store,
      {
        id: 'todo-1',
        title: '补齐 60fps 数字滚轮动效',
        notes: '支持待审与进行中平滑滚动',
        project: 'board-pro',
        workspaceName: 'board-workspace',
        linkedAgent: 'antigravity'
      },
      now + 1000
    )

    const snap = buildWorklogSnapshot(r2.store, now + 1000, 7)
    assert.equal(snap.entries.length, 2)
    const md = renderWorklogMarkdown(snap.entries, { date: formatLocalDate(now), now })
    assert.ok(md.includes('确认 v0.5.0 发布策略'))
    assert.ok(md.includes('Replied: 立即发布'))
    assert.ok(md.includes('补齐 60fps 数字滚轮动效'))
    const mdZh = renderWorklogMarkdown(snap.entries, { date: formatLocalDate(now), now, locale: 'zh' })
    assert.ok(mdZh.includes('# 工作日志'))
  })

  test('filters system noise and nests ephemeral subtask/worker entries under their parent card', () => {
    const now = new Date(2026, 11, 11, 22, 0, 0).getTime()
    const botParent: LiveSession = {
      id: 'chat-bot-main',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-bot',
      workspace: '工程助手',
      repo: 'Bots',
      paneKey: 'p-bot',
      isBotChat: true,
      botName: '工程助手',
      title: '1211｜优化｜board-pro 审查看板升级',
      lastAssistantMessage: '已完成 v0.2.3 单排按钮优化并重装。',
      updatedAt: now
    }

    const r1 = recordSessionToWorklog(emptyWorklogStore(), botParent, 'live', now)
    const r2 = mergeHistorySessions(
      r1.store,
      [
        {
          sessionId: 'sub-codex-1',
          agent: 'codex',
          title: '任务：board-pro v0.2.3 卡片按钮回归清爽单排',
          workspaceId: null,
          branch: 'feat/single-row-cards',
          createdAt: now - 30 * 60_000,
          updatedAt: now - 15 * 60_000,
          messageCount: 6,
          totalTokens: 18000,
          running: false
        },
        {
          sessionId: 'sub-preamble-2',
          agent: 'antigravity',
          title: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
          workspaceId: null,
          branch: null,
          createdAt: now - 40 * 60_000,
          updatedAt: now - 25 * 60_000,
          messageCount: 4,
          totalTokens: 9000,
          running: false
        },
        {
          sessionId: 'noise-tidy',
          agent: 'omp',
          title: 'Tidy-up',
          workspaceId: null,
          branch: null,
          createdAt: now - 50 * 60_000,
          updatedAt: now - 50 * 60_000,
          messageCount: 1,
          totalTokens: 300,
          running: false
        },
        {
          sessionId: 'noise-claude',
          agent: 'claude',
          title: 'Claude ea760181',
          workspaceId: null,
          branch: 'HEAD',
          createdAt: now - 55 * 60_000,
          updatedAt: now - 55 * 60_000,
          messageCount: 1,
          totalTokens: 1000,
          running: false
        }
      ],
      new Map(),
      now,
      7
    )

    const snap = buildWorklogSnapshot(r2.store, now, 7)
    // Only the top-level Bot card remains on the main timeline; noise is filtered and both subtasks nest under it.
    assert.equal(snap.entries.length, 1)
    assert.equal(snap.entries[0].sessionId, 'chat-bot-main')
    assert.equal(snap.entries[0].children?.length, 2)
    assert.ok(snap.entries[0].children!.some((c) => c.sessionId === 'sub-codex-1'))
    assert.ok(snap.entries[0].children!.some((c) => c.title.startsWith('Dispatched subtask')))
    assert.ok(!snap.projects.includes('未分组项目'))
    assert.ok(!snap.projects.includes('Ungrouped'))

    // Strict JSON compatibility: no explicit `undefined` values anywhere in snapshot.
    const assertNoUndefined = (val: unknown): void => {
      assert.notEqual(val, undefined)
      if (Array.isArray(val)) val.forEach(assertNoUndefined)
      else if (val && typeof val === 'object') Object.values(val).forEach(assertNoUndefined)
    }
    assertNoUndefined(snap)

    const md = renderWorklogMarkdown(Object.values(r2.store.entries), { date: formatLocalDate(now), now })
    assert.ok(md.includes('Subtask: 任务：board-pro v0.2.3'))
    const mdZh = renderWorklogMarkdown(Object.values(r2.store.entries), { date: formatLocalDate(now), now, locale: 'zh' })
    assert.ok(mdZh.includes('子任务：任务：board-pro v0.2.3'))
  })

  test('buildWorklogSummary generates multi-range statechart, project table, and strict JSON output', () => {
    const now = new Date(2026, 11, 11, 23, 0, 0).getTime()
    const within24h = now - 6 * 3_600_000
    const threeDaysAgo = now - 3 * 24 * 3_600_000

    const sToday: LiveSession = {
      id: 'sess-today',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'board-workspace',
      repo: 'board-pro',
      paneKey: 'p1',
      title: '完成日志 AI 总结与 Statechart',
      lastAssistantMessage: '已完成多维度总结表格和状态流转图。',
      updatedAt: within24h
    }
    const sOld: LiveSession = {
      id: 'sess-3d',
      kind: 'chat',
      agent: 'codex',
      rawState: 'done',
      worktreeId: 'wt-2',
      workspace: 'web',
      repo: 'web-app',
      paneKey: 'p2',
      title: '三天前性能优化',
      lastAssistantMessage: '首屏耗时降低 40%。',
      updatedAt: threeDaysAgo
    }

    let store = recordSessionToWorklog(emptyWorklogStore(), sToday, 'completed', now, [
      { sha: 'abc1234', subject: 'feat: statechart summary', at: within24h }
    ]).store
    store = recordSessionToWorklog(store, sOld, 'completed', now).store

    const entries = Object.values(store.entries)
    const rep24h = buildWorklogSummary(entries, { range: '24h', now })
    assert.equal(rep24h.totals.entries, 1)
    assert.equal(rep24h.totals.commits, 1)
    assert.equal(rep24h.statechart.nodes.length, 4)
    assert.ok(rep24h.statechart.mermaid.includes('stateDiagram-v2'))
    assert.ok(rep24h.markdown.includes('| Project | Status | Item |'))
    const rep24hZh = buildWorklogSummary(entries, { range: '24h', now, locale: 'zh' })
    assert.ok(rep24hZh.markdown.includes('| 项目 | 状态 | 核心事项 |'))

    const rep7d = buildWorklogSummary(entries, { range: '7d', now })
    assert.equal(rep7d.totals.entries, 2)
    assert.equal(rep7d.byProject.length, 2)

    const repDate = buildWorklogSummary(entries, { range: 'date', date: formatLocalDate(threeDaysAgo), now })
    assert.equal(repDate.totals.entries, 1)
    assert.equal(repDate.rows[0].project, 'web-app')

    const assertNoUndefined = (val: unknown): void => {
      assert.notEqual(val, undefined)
      if (Array.isArray(val)) val.forEach(assertNoUndefined)
      else if (val && typeof val === 'object') Object.values(val).forEach(assertNoUndefined)
    }
    assertNoUndefined(rep24h)
    assertNoUndefined(rep7d)
    assertNoUndefined(repDate)
  })

  test('AI summary persists complete >50KB context (>220 tasks + subtasks), enforces <=3800 prompt length guard, and prunes stale files without deleting current/unrelated files', () => {
    const now = new Date(2026, 11, 23, 7, 15, 0).getTime()
    const todayStr = formatLocalDate(now)
    const store = emptyWorklogStore()

    // Seed 220 main tasks + 80 collaborative subtasks so raw Markdown exceeds 50 KB.
    for (let i = 1; i <= 220; i += 1) {
      const id = `sess-bulk-${String(i).padStart(3, '0')}`
      store.entries[id] = {
        id,
        sessionId: id,
        date: todayStr,
        at: now - i * 15_000,
        kind: 'session',
        source: 'completed',
        project: `project-${(i % 8) + 1}`,
        workspace: `ws-${(i % 8) + 1}`,
        agent: i % 3 === 0 ? 'codex' : i % 2 === 0 ? 'claude' : 'antigravity',
        title: `批量回归任务 #${i}：深度排查并落地上线修复方案`,
        summary: `任务 #${i} 完整交付摘要：已完成核心模块重构、边界回归单测、真机验证与指标复核，覆盖多项目上下文与跨 Bot 协同全链路，确保零数据截断丢失（标记 BULK_MARKER_${i}）。`
      }
      if (i <= 80) {
        const subId = `sub-${String(i).padStart(3, '0')}`
        store.entries[subId] = {
          id: subId,
          sessionId: subId,
          date: todayStr,
          at: now - i * 15_000 + 2_000,
          kind: 'session',
          source: 'completed',
          project: `project-${(i % 8) + 1}`,
          workspace: `ws-${(i % 8) + 1}`,
          agent: 'codex',
          title: `任务：协同子任务 #${i}`,
          summary: `协同子任务 #${i} 已完成回传。`,
          isSubtask: true,
          parentSessionId: id,
          messageCount: 6,
          totalTokens: 12000
        }
      }
    }

    const entries = Object.values(store.entries)
    const reportToday = buildWorklogSummary(entries, { range: 'today', now, locale: 'zh' })
    assert.equal(reportToday.totals.entries, 220)
    assert.equal(reportToday.totals.subtasks, 80)
    assert.ok(Buffer.byteLength(reportToday.markdown, 'utf8') > 50 * 1024, 'raw markdown must exceed 50 KB')

    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-summary-ctx-'))
    try {
      // Seed stale context files + one unrelated file to verify safe rolling cleanup (by count & by maxAgeMs).
      const unrelatedPath = path.join(tmpDir, 'keep-unrelated.txt')
      writeFileSync(unrelatedPath, 'do not delete', 'utf8')

      for (let k = 1; k <= 4; k += 1) {
        const p = path.join(tmpDir, `worklog-summary-today-2026-12-23T0${k}-00-00-000Z-r00${k}.md`)
        writeFileSync(p, `old-${k}`, 'utf8')
      }

      // 1. Count-based rolling cleanup (`maxFiles: 3` keeps 2 newest old files + current file = 3 total).
      const persisted = writeAiSummaryContextFile({
        dir: tmpDir,
        report: reportToday,
        locale: 'zh',
        now: Date.now(),
        maxFiles: 3,
        maxAgeMs: 7 * 24 * 60 * 60 * 1000
      })

      assert.ok(existsSync(persisted.filePath), 'current context file must exist on disk')
      assert.ok(persisted.bytes > 50 * 1024, 'persisted context file must retain full >50 KB payload without truncation')
      assert.equal(persisted.prunedCount, 2, 'must prune 2 excess files to keep at most maxFiles=3')
      assert.equal(existsSync(unrelatedPath), true, 'unrelated file must never be deleted')
      const remainingContextFiles = readdirSync(tmpDir).filter((n) => n.startsWith('worklog-summary-'))
      assert.equal(remainingContextFiles.length, 3, 'total retained summary context files must equal maxFiles')

      // 2. Age-based expiration cleanup (simulate 10 days later -> prunes all previous files while keeping newly written current file).
      const futureNow = Date.now() + 10 * 24 * 60 * 60 * 1000
      const persistedAfterExpiry = writeAiSummaryContextFile({
        dir: tmpDir,
        report: reportToday,
        locale: 'zh',
        now: futureNow,
        maxFiles: 20,
        maxAgeMs: 7 * 24 * 60 * 60 * 1000
      })
      assert.equal(persistedAfterExpiry.prunedCount, 3, 'all 3 expired files older than maxAgeMs must be pruned')
      assert.equal(existsSync(persistedAfterExpiry.filePath), true, 'current file must never be deleted by expiration cleanup')
      assert.equal(existsSync(unrelatedPath), true, 'unrelated file must remain untouched after expiration cleanup')
      assert.equal(
        readdirSync(tmpDir).filter((n) => n.startsWith('worklog-summary-')).length,
        1,
        'only the newly written current file should remain after expiration sweep'
      )

      const diskText = readFileSync(persistedAfterExpiry.filePath, 'utf8')
      assert.ok(diskText.includes('BULK_MARKER_1'), 'first task must be preserved untruncated on disk')
      assert.ok(diskText.includes('BULK_MARKER_220'), 'last task (#220) must be preserved untruncated on disk')
      assert.ok(diskText.includes('stateDiagram-v2'), 'statechart must be preserved on disk')
      assert.ok(diskText.includes('subtasks=80'), 'subtask total must be preserved on disk')

      // Check compact file-based prompts across locales & ranges.
      for (const locale of ['zh', 'en'] as const) {
        for (const range of ['today', '24h', '3d', '7d'] as const) {
          const rep = buildWorklogSummary(entries, { range, now, locale })
          const prompt = buildAiSummaryAgentPrompt(rep, locale, { contextFilePath: persistedAfterExpiry.filePath })
          assert.ok(
            prompt.length <= AI_SUMMARY_PROMPT_MAX_CHARS,
            `prompt (${locale}/${range}) length ${prompt.length} must be <= ${AI_SUMMARY_PROMPT_MAX_CHARS}`
          )
          assert.ok(prompt.length < 4096, 'prompt must stay strictly below Orca 4096-char limit')
          assert.ok(prompt.includes(persistedAfterExpiry.filePath), 'prompt must carry exact absolute contextFilePath')
        }
      }

      // Extreme oversized rangeLabel (6000 chars) MUST still respect <=3800 guard without corrupting file path.
      const extremeReport = { ...reportToday, rangeLabel: '超长自定义时间段描述_'.repeat(600) }
      const guardedPrompt = buildAiSummaryAgentPrompt(extremeReport, 'zh', { contextFilePath: persistedAfterExpiry.filePath })
      assert.ok(guardedPrompt.length <= AI_SUMMARY_PROMPT_MAX_CHARS)
      assert.ok(guardedPrompt.includes(persistedAfterExpiry.filePath), 'hard length guard must NEVER corrupt contextFilePath')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
