import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import { buildRunningHierarchy, resolveWorkingCardTopState } from './runningGrouping'
import {
  agentLabel,
  applyReviewTabStrobe,
  cleanCardPrompt,
  compactMarkdownPreview,
  computeTitleTooltipPosition,
  esc,
  formatDayHeading,
  formatDuration,
  formatDynamicTimePrefix,
  formatExecutingToolLabel,
  formatMultiQuestionAnswer,
  formatRelativeTime,
  formatTodoDate,
  formatWorklogOrigin,
  isCliTerminalCard,
  isReviewCardActionRequired,
  isUserViewingReviewTab,
  odometerHtml,
  projectColorVar,
  renderCliSessionBadge,
  renderRetitlingTitleHtml,
  renderSimpleMarkdown,
  renderSmartTitleHtml,
  resolveCurrentCardId,
  resolveReviewStrobeLevel,
  resolveSmartTitlePrefix,
  resolveWorkingAnimationPeriodMs,
  resolveWorkingDurationTier,
  shouldShowRetitleSkeleton,
  stripLegacyTitlePrefix,
  summarizeTaskSteps,
  syncUnreadReviewState
} from './shared'

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'c-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'app',
    repo: 'app-repo',
    paneKey: 'pane-1',
    title: '测试卡',
    replyPreview: '已完成',
    updatedAt: 1_700_000_000_000,
    reviewSinceAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

describe('ui/shared helpers', () => {
  test('esc sanitizes HTML special chars against XSS', () => {
    assert.equal(esc('<script>"a"&\'b\'</script>'), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;')
  })

  test('odometerHtml renders per-digit tracks and clamps negative values to 0', () => {
    const html = odometerHtml(42, 'review')
    assert.ok(html.includes('data-odo="review"'))
    assert.ok(html.includes('data-value="42"'))
    assert.ok(html.includes('--digit:4'))
    assert.ok(html.includes('--digit:2'))
    assert.ok(odometerHtml(-5).includes('data-value="0"'))
  })

  test('renderSimpleMarkdown escapes HTML while supporting bold, inline code, and fenced blocks', () => {
    const html = renderSimpleMarkdown('**要点** `npm test`\n\n```ts\nconst x = a < b\n```')
    assert.ok(html.includes('<strong>要点</strong>'))
    assert.ok(html.includes('<code>npm test</code>'))
    assert.ok(html.includes('<pre><code>const x = a &lt; b\n</code></pre>'))
    assert.ok(!html.includes('<script'))
  })

  test('renderSimpleMarkdown formats ordered/nested lists, local file link pills without raw paths, safe http links, and recommended badges', () => {
    const sample = [
      '已完成 `analytics-pipeline` 源码调研（[调研报告](/srv/demo/workspace/reports/analytics-arch-audit-report.md)），参考 [官方文档](https://example.com/docs) 与 [恶意链接](javascript:alert(1))。',
      '',
      '核心事实：',
      '1. `acme-board` 线上已统一为 **TanStack Start** + `better-sqlite3`。',
      '   - 服务端 .env 托管 Key (recommended)',
      '   - 仅浏览器端输入 Key 转发',
      '2. RackNerd VPS 受 512M 内存约束。'
    ].join('\n')

    const html = renderSimpleMarkdown(sample)
    assert.ok(html.includes('<code>analytics-pipeline</code>'))
    assert.ok(html.includes('<code>acme-board</code>'))
    assert.ok(html.includes('<strong>TanStack Start</strong>'))
    assert.ok(html.includes('<ol class="md-ol">'))
    assert.ok(html.includes('<ul class="md-ul md-sub-ul">'))
    assert.ok(html.includes('<span class="md-rec-badge">Recommended</span>'))
    const htmlZh = renderSimpleMarkdown(sample, 'zh')
    assert.ok(htmlZh.includes('<span class="md-rec-badge">推荐</span>'))
    // Local file link renders readable label button with copy-path attribute, never dumping raw 150-char path into visible text!
    assert.ok(html.includes('class="md-file-link"'))
    assert.ok(html.includes('>调研报告</button>'))
    assert.ok(!html.includes('>[调研报告]'))
    assert.ok(html.includes('data-copy-path="/srv/demo/workspace/reports/analytics-arch-audit-report.md"'))
    // Safe external link allowed; javascript: link stripped to harmless text.
    assert.ok(html.includes('href="https://example.com/docs"'))
    assert.ok(!html.includes('javascript:alert'))
    assert.ok(html.includes('<span class="md-link-text">恶意链接</span>'))

    // Collapsed preview strips raw Markdown link targets and inline code backticks cleanly.
    const collapsed = compactMarkdownPreview(sample, 100)
    assert.ok(collapsed.includes('调研报告'))
    assert.ok(!collapsed.includes('/srv/demo/'))
    assert.ok(!collapsed.includes('[调研报告]'))
    assert.ok(!collapsed.includes('`'))
  })

  test('formatMultiQuestionAnswer combines manual selections with recommended defaults cleanly', () => {
    const questions = [
      { prompt: 'Q1', options: [{ label: '方案 A' }, { label: '方案 B' }], recommended: 0 },
      { prompt: 'Q2', options: [{ label: '暗场体系' }, { label: '暖纸风格' }], recommended: 0 },
      { prompt: 'Q3', options: [{ label: '配额模式' }, { label: '固定按钮' }], recommended: 0 }
    ]
    const answer = formatMultiQuestionAnswer(questions, new Map([[0, 1]]))
    assert.equal(answer, '1. 方案 B\n2. 暗场体系\n3. 配额模式')
  })

  test('resolveCurrentCardId requires exact session match and never guesses via workspace fallback (new blank chat safety)', () => {
    const c1 = makeCard({ id: 'chat:aaa', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 100 })
    const c2 = makeCard({ id: 'chat:bbb', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 200, isHomeChat: true })
    const c3 = makeCard({ id: 'chat:ccc', worktreeId: 'wt-2', workspace: 'ws-2', updatedAt: 300 })

    // 1. Exact session match within the focused workspace succeeds.
    assert.equal(
      resolveCurrentCardId([c1, c2, c3], {
        focusedSessionId: 'orca_session_id:aaa',
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      'chat:aaa'
    )

    // 2. Without focusedSessionId (e.g., user opened a new blank chat in wt-1 before sending a message),
    //    must return null instead of guessing Home Chat or newest review card in the same workspace.
    assert.equal(
      resolveCurrentCardId([c1, c2, c3], {
        focusedSessionId: null,
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      null
    )

    // 3. Single card in the focused workspace also must NOT be guessed when focusedSessionId is null or unmatched.
    assert.equal(
      resolveCurrentCardId([c1], {
        focusedSessionId: null,
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      null
    )
    assert.equal(
      resolveCurrentCardId([c1], {
        focusedSessionId: 'chat:brand-new-unlisted',
        focusedWorkspaceId: 'wt-1',
        focusedWorkspace: 'ws-1'
      }),
      null
    )

    // 4. Stale session id from another workspace is ignored when focusedWorkspace moved elsewhere.
    assert.equal(
      resolveCurrentCardId([c1, c2, c3], {
        focusedSessionId: 'chat:aaa',
        focusedWorkspaceId: 'wt-2',
        focusedWorkspace: 'ws-2'
      }),
      null
    )
  })

  test('formatting helpers handle relative time, duration, day headings, agent labels and project colors', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0)
    // Default English
    assert.equal(formatRelativeTime(now - 5_000, now), 'just now')
    assert.equal(formatRelativeTime(now - 180_000, now), '3m ago')
    assert.equal(formatDuration(now - 90 * 60_000, now), '1h 30m')
    assert.ok(formatDayHeading('2026-12-11', now).startsWith('Today'))
    assert.ok(formatDayHeading('2026-12-10', now).startsWith('Yesterday'))
    assert.ok(formatTodoDate(now - 60_000, now).startsWith('Today '))
    assert.ok(formatTodoDate(now - 24 * 60 * 60 * 1000, now).startsWith('Yesterday '))
    assert.match(formatTodoDate(Date.UTC(2026, 11, 5, 4, 30, 0), now), /^12\/5 \d{2}:\d{2}$/)
    assert.equal(agentLabel('antigravity'), 'Antigravity')
    assert.match(projectColorVar('board-pro'), /^var\(--c[0-5]\)$/)
    assert.equal(cleanCardPrompt('You are working inside Orca, a multi-agent IDE.'), '')
    assert.equal(cleanCardPrompt('──── From: BOT (status) ────\n检查构建结果'), '检查构建结果')

    // Dynamic frontend time prefix (en default + zh)
    assert.ok(formatDynamicTimePrefix(now - 60_000, now).startsWith('Today '))
    assert.ok(formatDynamicTimePrefix(now - 24 * 60 * 60 * 1000, now).startsWith('Yesterday '))
    assert.match(formatDynamicTimePrefix(now - 2 * 24 * 60 * 60 * 1000, now), /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/)
    assert.match(formatDynamicTimePrefix(now - 5 * 24 * 60 * 60 * 1000, now), /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/)
    assert.equal(stripLegacyTitlePrefix('1211 | 探索 | /plan你看这个'), '/plan你看这个')
    const smart = renderSmartTitleHtml('1211 | 探索 | 数据分析工作台集成', now - 60_000, { now })
    assert.ok(smart.includes('class="title-time">Today '))
    assert.ok(smart.includes('class="title-text">数据分析工作台集成</span>'))
    assert.equal(formatWorklogOrigin({ project: 'Bots', workspace: '工程助手' }), 'Bot · 工程助手')
    assert.equal(formatWorklogOrigin({ project: 'acme-board', workspace: 'feat-analytics' }), 'acme-board / feat-analytics')
    assert.equal(formatExecutingToolLabel('run_command'), 'Running · Shell')
    assert.equal(formatExecutingToolLabel('edit_file'), 'Running · Editing')
    assert.equal(formatExecutingToolLabel('read_file'), 'Running · Reading')

    // Explicit Chinese locale regression checks
    assert.equal(formatRelativeTime(now - 5_000, now, 'zh'), '刚刚')
    assert.equal(formatRelativeTime(now - 180_000, now, 'zh'), '3分钟前')
    assert.equal(formatDuration(now - 90 * 60_000, now, 'zh'), '1小时30分')
    assert.ok(formatDayHeading('2026-12-11', now, 'zh').startsWith('今天'))
    assert.ok(formatDynamicTimePrefix(now - 60_000, now, 'zh').startsWith('今天 '))
    assert.ok(formatDynamicTimePrefix(now - 2 * 24 * 60 * 60 * 1000, now, 'zh').startsWith('前天 '))
    assert.equal(formatExecutingToolLabel('run_command', 'zh'), '执行中 · 命令')
    assert.equal(formatExecutingToolLabel('edit_file', 'zh'), '执行中 · 改文件')
    assert.equal(formatExecutingToolLabel('read_file', 'zh'), '执行中 · 查代码')
  })

  test('resolveReviewStrobeLevel classifies 0 items as none, normal completed items as green-slow, action-required/interrupted items as red-fast, with red-fast priority in mixed queues', () => {
    const normalChat = makeCard({ id: 'rev-chat', kind: 'chat', rawState: 'done', needsDecision: false })
    const normalTerm = makeCard({ id: 'rev-term', kind: 'terminal', rawState: 'done', needsDecision: false })
    const workingCard = makeCard({ id: 'work-1', bucket: 'working', rawState: 'working', needsDecision: false })
    const doneCard = makeCard({ id: 'done-1', bucket: 'done', rawState: 'done', needsDecision: false })
    const snoozedBlocked = makeCard({ id: 'snz-1', bucket: 'snoozed', rawState: 'blocked', needsDecision: true })

    // 1. Empty / non-review only -> none
    assert.equal(resolveReviewStrobeLevel([]), 'none')
    assert.equal(resolveReviewStrobeLevel([workingCard, doneCard, snoozedBlocked]), 'none')

    // 2. Only normal completed cards awaiting click on "完成" -> green-slow
    assert.equal(isReviewCardActionRequired(normalChat), false)
    assert.equal(isReviewCardActionRequired(normalTerm), false)
    assert.equal(resolveReviewStrobeLevel([normalChat]), 'green-slow')
    assert.equal(resolveReviewStrobeLevel([normalChat, normalTerm]), 'green-slow')
    assert.equal(resolveReviewStrobeLevel([workingCard, normalChat, snoozedBlocked]), 'green-slow')

    // 3. All action-required sources -> red-fast
    const needsYouItem = makeCard({ id: 'item:169', kind: 'item', rawState: 'waiting', needsDecision: true })
    const waitingCard = makeCard({ id: 'wait-1', rawState: 'waiting', needsDecision: false })
    const blockedCard = makeCard({ id: 'blk-1', rawState: 'blocked', needsDecision: false })
    const decisionCard = makeCard({ id: 'dec-1', rawState: 'done', needsDecision: true })
    const pendingQuestionCard = makeCard({
      id: 'pq-1',
      rawState: 'done',
      needsDecision: false,
      pendingQuestions: [{ prompt: '选哪个方案？', options: [{ label: 'A' }, { label: 'B' }] }]
    })
    const itemQuestionCard = makeCard({
      id: 'iq-1',
      rawState: 'done',
      needsDecision: false,
      itemQuestions: [{ prompt: '是否发布？', options: [{ label: '发布' }] }]
    })

    for (const redCard of [needsYouItem, waitingCard, blockedCard, decisionCard, pendingQuestionCard, itemQuestionCard]) {
      assert.equal(isReviewCardActionRequired(redCard), true, `expected action-required for ${redCard.id}`)
      assert.equal(resolveReviewStrobeLevel([redCard]), 'red-fast', `expected red-fast for ${redCard.id}`)
      // Mixed queue: red-fast always beats green-slow regardless of order
      assert.equal(resolveReviewStrobeLevel([normalChat, redCard, normalTerm]), 'red-fast')
    }

    // 4. All abnormal interruption kinds require manual resume/confirmation -> red-fast
    for (const kind of ['quota', 'network', 'cancelled', 'failed', 'stalled'] as const) {
      const interrupted = makeCard({
        id: `int-${kind}`,
        rawState: 'done',
        needsDecision: false,
        interruption: { kind, label: `中断:${kind}` }
      })
      assert.equal(isReviewCardActionRequired(interrupted), true, `expected interruption ${kind} to require action`)
      assert.equal(resolveReviewStrobeLevel([interrupted]), 'red-fast')
      assert.equal(resolveReviewStrobeLevel([normalChat, interrupted]), 'red-fast')
    }
  })

  test('applyReviewTabStrobe toggles classes and data-strobe attribute cleanly across none, green-slow, and red-fast', () => {
    const classes = new Set<string>()
    const el = {
      classList: {
        toggle(token: string, force?: boolean): boolean {
          const next = force === undefined ? !classes.has(token) : Boolean(force)
          if (next) classes.add(token)
          else classes.delete(token)
          return next
        }
      },
      dataset: {} as Record<string, string | undefined>
    }

    applyReviewTabStrobe(el, 'green-slow')
    assert.deepEqual([...classes].sort(), ['is-unread-ready', 'is-unread-review'])
    assert.equal(el.dataset.strobe, 'green-slow')

    applyReviewTabStrobe(el, 'red-fast')
    assert.deepEqual([...classes].sort(), ['is-unread-danger', 'is-unread-review'])
    assert.equal(el.dataset.strobe, 'red-fast')

    applyReviewTabStrobe(el, 'green-slow')
    assert.deepEqual([...classes].sort(), ['is-unread-ready', 'is-unread-review'])
    assert.equal(el.dataset.strobe, 'green-slow')

    applyReviewTabStrobe(el, 'none')
    assert.deepEqual([...classes], [])
    assert.equal('strobe' in el.dataset, false)
  })

  test('syncUnreadReviewState lights up off-tab arrivals with green-slow / red-fast priority, clears on view, and re-lights on return', () => {
    const seen = new Set<string>()
    const r1 = makeCard({ id: 'rev-1', bucket: 'review', needsDecision: false })
    const r2 = makeCard({ id: 'item:99', kind: 'item', bucket: 'review', needsDecision: true })
    const r3 = makeCard({ id: 'rev-3', bucket: 'review', needsDecision: false })
    const rInterrupted = makeCard({
      id: 'rev-int',
      bucket: 'review',
      needsDecision: false,
      interruption: { kind: 'network', label: '网络中断' }
    })

    // 1. User is on `working` tab and normal completed r1 arrives -> green-slow strobe.
    const s1 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s1, { hasUnread: true, hasUnreadDanger: false, unreadCount: 1, strobeLevel: 'green-slow' })

    // 2. User switches to `review` tab -> immediately marks r1 seen and clears strobe.
    const s2 = syncUnreadReviewState([r1], seen, true)
    assert.deepEqual(s2, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0, strobeLevel: 'none' })

    // 3. User switches back to `working` with only old r1 -> stays quiet.
    const s3 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s3, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0, strobeLevel: 'none' })

    // 4. New blocking item r2 arrives while user is off-tab -> red-fast strobe.
    const s4 = syncUnreadReviewState([r1, r2], seen, false)
    assert.deepEqual(s4, { hasUnread: true, hasUnreadDanger: true, unreadCount: 1, strobeLevel: 'red-fast' })

    // 5. User views review tab (marks r1 & r2 seen), leaves, then normal r3 arrives ->
    //    because the live review queue still contains r2 (Needs you), strobe upgrades to red-fast!
    assert.equal(syncUnreadReviewState([r1, r2], seen, true).strobeLevel, 'none')
    const s5 = syncUnreadReviewState([r1, r2, r3], seen, false)
    assert.deepEqual(s5, { hasUnread: true, hasUnreadDanger: false, unreadCount: 1, strobeLevel: 'red-fast' })

    // 6. All review cards cleared -> auto extinguishes and prunes seen set.
    const s6 = syncUnreadReviewState([], seen, false)
    assert.deepEqual(s6, { hasUnread: false, hasUnreadDanger: false, unreadCount: 0, strobeLevel: 'none' })
    assert.equal(seen.size, 0)

    // 7. r1 later returns to review while user is off-tab -> green-slow strobe again.
    const s7 = syncUnreadReviewState([r1], seen, false)
    assert.deepEqual(s7, { hasUnread: true, hasUnreadDanger: false, unreadCount: 1, strobeLevel: 'green-slow' })

    // 8. Abnormal interruption arrives while user is off-tab -> red-fast strobe.
    const s8 = syncUnreadReviewState([r1, rInterrupted], seen, false)
    assert.deepEqual(s8, { hasUnread: true, hasUnreadDanger: true, unreadCount: 2, strobeLevel: 'red-fast' })
  })

  test('review strobe never auto-extinguishes across repeated polls, hidden panel, or filters; clears ONLY when visibly viewing Review tab; transitions red->green in real time', () => {
    const seen = new Set<string>()
    const rGreen = makeCard({ id: 'rev-green', bucket: 'review', needsDecision: false })
    const rRed = makeCard({ id: 'item:red', kind: 'item', bucket: 'review', needsDecision: true })

    // 1. Visibility guard: hidden panel never counts as viewing the Review tab.
    assert.equal(isUserViewingReviewTab({ activeMode: 'review', activeTab: 'review', documentHidden: true }), false)
    assert.equal(isUserViewingReviewTab({ activeMode: 'review', activeTab: 'working', documentHidden: false }), false)
    assert.equal(isUserViewingReviewTab({ activeMode: 'worklog', activeTab: 'review', documentHidden: false }), false)
    assert.equal(isUserViewingReviewTab({ activeMode: 'review', activeTab: 'review', documentHidden: false }), true)

    // 2. Hidden panel on Review tab receives red arrival -> still unread (does not consume seenReviewIds).
    const hiddenView = isUserViewingReviewTab({ activeMode: 'review', activeTab: 'review', documentHidden: true })
    assert.equal(syncUnreadReviewState([rRed, rGreen], seen, hiddenView).strobeLevel, 'red-fast')
    assert.equal(seen.size, 0)

    // 3. Repeated background polling off-tab (200 cycles) never auto-extinguishes red-fast or green-slow.
    for (let i = 0; i < 200; i += 1) {
      assert.equal(syncUnreadReviewState([rRed, rGreen], seen, false).strobeLevel, 'red-fast')
    }
    assert.equal(seen.size, 0)

    // 4. Red item resolved while user stays off-tab -> live downgrade red-fast -> green-slow and keeps flashing.
    for (let i = 0; i < 50; i += 1) {
      assert.equal(syncUnreadReviewState([rGreen], seen, false).strobeLevel, 'green-slow')
    }
    assert.equal(seen.size, 0)

    // 5. Red item loses blocking status in-place (stays in review awaiting "完成") -> also switches red -> green.
    const seenInPlace = new Set<string>()
    const blockingCard = makeCard({ id: 'c-live', bucket: 'review', needsDecision: true })
    assert.equal(syncUnreadReviewState([blockingCard], seenInPlace, false).strobeLevel, 'red-fast')
    const resolvedToReadyCard = makeCard({ id: 'c-live', bucket: 'review', needsDecision: false })
    assert.equal(syncUnreadReviewState([resolvedToReadyCard], seenInPlace, false).strobeLevel, 'green-slow')

    // 6. Opening the Review tab visibly clears strobe; leaving keeps it quiet even if transient filter hides cards.
    const visibleReview = isUserViewingReviewTab({ activeMode: 'review', activeTab: 'review', documentHidden: false })
    assert.equal(syncUnreadReviewState([rGreen], seen, visibleReview, new Set([rGreen.id])).strobeLevel, 'none')
    assert.equal(seen.has(rGreen.id), true)

    // Transient search filter hides rGreen while on working tab, but allLiveReviewIds still includes rGreen:
    // seenReviewIds must NOT be wiped, so clearing the filter does NOT re-light old seen rGreen.
    assert.equal(syncUnreadReviewState([], seen, false, new Set([rGreen.id])).strobeLevel, 'none')
    assert.equal(seen.has(rGreen.id), true)
    assert.equal(syncUnreadReviewState([rGreen], seen, false, new Set([rGreen.id])).strobeLevel, 'none')

    // 7. Only a genuinely new review arrival re-lights the strobe after leaving Review tab.
    const rNewGreen = makeCard({ id: 'rev-green-2', bucket: 'review', needsDecision: false })
    assert.equal(
      syncUnreadReviewState([rGreen, rNewGreen], seen, false, new Set([rGreen.id, rNewGreen.id])).strobeLevel,
      'green-slow'
    )
    // And if a red item arrives on top, upgrades to red-fast immediately.
    assert.equal(
      syncUnreadReviewState([rGreen, rNewGreen, rRed], seen, false, new Set([rGreen.id, rNewGreen.id, rRed.id])).strobeLevel,
      'red-fast'
    )
  })

  test('summarizeTaskSteps computes done/total, percent, currentStep, allDone, and hasFailed flags', () => {
    assert.equal(summarizeTaskSteps(undefined), null)
    assert.equal(summarizeTaskSteps([]), null)

    const inProg = summarizeTaskSteps([
      { title: '调研', status: 'done' },
      { title: '开发', status: 'in_progress' },
      { title: '验收', status: 'pending' },
      { title: '可选', status: 'skipped' }
    ])
    assert.equal(inProg?.done, 1)
    assert.equal(inProg?.total, 4)
    assert.equal(inProg?.percent, 25)
    assert.equal(inProg?.allDone, false)
    assert.equal(inProg?.hasFailed, false)
    assert.equal(inProg?.currentStep?.title, '开发')

    const completed = summarizeTaskSteps([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'done' }
    ])
    assert.equal(completed?.percent, 100)
    assert.equal(completed?.allDone, true)
    assert.equal(completed?.currentStep, null)

    const failed = summarizeTaskSteps([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'failed' }
    ])
    assert.equal(failed?.hasFailed, true)
    assert.equal(failed?.allDone, false)
    assert.equal(failed?.currentStep?.title, 'B')
  })

  test('renderRetitlingTitleHtml preserves left dynamic time prefix for normal and Home Chat titles and replaces only title text with skeleton', () => {
    const now = new Date('2026-12-12T01:40:00').getTime()
    const ts = now - 60_000
    const expectedPrefix = formatDynamicTimePrefix(ts, now)
    assert.equal(expectedPrefix, 'Today 01:39')
    assert.equal(formatDynamicTimePrefix(ts, now, 'zh'), '今天 01:39')

    const withTime = renderRetitlingTitleHtml('1211 | 探索 | 看板子任务展开优化', ts, { now })
    assert.equal(
      withTime,
      `<span class="title-time">${expectedPrefix}</span><span class="title-skeleton" role="status" aria-label="Generating title"></span>`
    )
    assert.equal(withTime.includes('看板子任务展开优化'), false)

    // Bot Home Chat placeholder titles ("主聊天" / "Home" / "Home Chat" / empty) MUST keep the exact same left time prefix
    // before, during retitling skeleton, and after AI produces a topic title (no swallowed time or horizontal jump).
    for (const placeholder of ['主聊天', 'Home', 'Home Chat', '']) {
      assert.equal(resolveSmartTitlePrefix(placeholder, ts, { now }), expectedPrefix)
      const beforeRetitle = renderSmartTitleHtml(placeholder, ts, { now })
      const duringRetitle = renderRetitlingTitleHtml(placeholder, ts, { now })
      const afterRetitle = renderSmartTitleHtml('补跑六站周报任务', ts, { now })
      assert.ok(beforeRetitle.startsWith(`<span class="title-time">${expectedPrefix}</span><span class="title-text">`))
      assert.equal(
        duringRetitle,
        `<span class="title-time">${expectedPrefix}</span><span class="title-skeleton" role="status" aria-label="Generating title"></span>`
      )
      assert.ok(afterRetitle.startsWith(`<span class="title-time">${expectedPrefix}</span><span class="title-text">`))
    }

    // Subtasks (skipTime: true) and missing/non-positive timestamps omit time prefix consistently in both states.
    const withoutTime = renderRetitlingTitleHtml('子任务标题', ts, { now, skipTime: true })
    assert.equal(withoutTime.includes('title-time'), false)
    assert.ok(withoutTime.includes('class="title-skeleton"'))
    assert.equal(renderSmartTitleHtml('子任务标题', ts, { now, skipTime: true }).includes('title-time'), false)

    const missingTs = renderRetitlingTitleHtml('普通标题', 0, { now })
    assert.equal(missingTs.includes('title-time'), false)
    assert.ok(missingTs.includes('class="title-skeleton"'))

    // CSS & panel.ts invariants: stable 18px line height, non-shrinking time prefix, inline skeleton across all 4 buckets.
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const retitlingRule = cssSrc.match(/\.card-title\.is-retitling\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(retitlingRule.includes('min-height: 18px;'), 'expected .card-title.is-retitling to preserve 18px row height')
    const timeRule = cssSrc.match(/\.title-time\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(timeRule.includes('flex-shrink: 0;'))
    assert.ok(timeRule.includes('white-space: nowrap;'))
    const skelRule = cssSrc.match(/\.title-skeleton\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(skelRule.includes('flex: 1 1 auto;'))
    assert.ok(panelSrc.includes('renderRetitlingTitleHtml(card.title, timestampMs, titleOpts)'))
    assert.ok(panelSrc.includes('function renderCardMetaTimeEl('))
    assert.ok(panelSrc.includes('renderCardMetaTimeEl(sinceMs)'))
    assert.ok(panelSrc.includes('renderCardTitleEl(card)'))
  })

  test('computeTitleTooltipPosition keeps 8px breathing gap and clamps cleanly inside 320px sidebar bounds', () => {
    const above = computeTitleTooltipPosition({
      anchorLeft: 20,
      anchorTop: 140,
      anchorBottom: 158,
      tipWidth: 260,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(above.placement, 'above')
    assert.equal(above.left, 20)
    assert.equal(above.top, 90) // 140 - 42 - 8

    // Anchor near right edge clamps to viewportWidth - tipWidth - margin (320 - 280 - 8 = 32)
    const clampedRight = computeTitleTooltipPosition({
      anchorLeft: 96,
      anchorTop: 140,
      anchorBottom: 158,
      tipWidth: 280,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(clampedRight.left, 32)

    // Anchor near top falls back below with 8px gap
    const below = computeTitleTooltipPosition({
      anchorLeft: 4,
      anchorTop: 20,
      anchorBottom: 38,
      tipWidth: 240,
      tipHeight: 42,
      viewportWidth: 320,
      viewportHeight: 680
    })
    assert.equal(below.placement, 'below')
    assert.equal(below.left, 8)
    assert.equal(below.top, 46) // 38 + 8
  })

  test('title tooltip UI invariants: zero native title conflicts on data-full-title / cards and high-contrast inverted styling without left accent bar', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. No legacy "点击切换到该窗口" native title anywhere in panel.ts
    assert.equal(panelSrc.includes('点击切换到该窗口'), false)

    // 2. Every tag carrying data-full-title must NEVER also carry a native title="..." attribute
    const fullTitleTags = panelSrc.match(/<[^>]*data-full-title=[^>]*>/g) ?? []
    assert.ok(fullTitleTags.length >= 3, 'expected card-title, archived-title, and wl-sub-title with data-full-title')
    for (const tag of fullTitleTags) {
      assert.equal(/\stitle="/.test(tag), false, `native title conflict found on tag: ${tag}`)
    }

    // 3. No card <article> container carries a native title="..." attribute
    const articleTags = panelSrc.match(/<article\b[^>]*>/g) ?? []
    assert.ok(articleTags.length >= 4)
    for (const tag of articleTags) {
      assert.equal(/\stitle="/.test(tag), false, `native title conflict found on article: ${tag}`)
    }

    // 4. CSS defines high-contrast inverted tooltip tokens for light & dark themes and clean .title-tooltip box without left accent bar
    assert.ok(cssSrc.includes('--tooltip-bg: #111827;'))
    assert.ok(cssSrc.includes('--tooltip-text: #f8fafc;'))
    assert.ok(cssSrc.includes('--tooltip-bg: #eef2f8;'))
    assert.ok(cssSrc.includes('--tooltip-text: #0f172a;'))
    const tooltipBlockMatch = cssSrc.match(/\.title-tooltip\s*\{[\s\S]*?\}/)
    assert.ok(tooltipBlockMatch, 'expected .title-tooltip CSS rule')
    const tooltipRule = tooltipBlockMatch[0]
    assert.ok(tooltipRule.includes('pointer-events: none;'))
    assert.ok(tooltipRule.includes('z-index: 9999;'))
    assert.ok(tooltipRule.includes('background: var(--tooltip-bg);'))
    assert.ok(tooltipRule.includes('color: var(--tooltip-text);'))
    assert.ok(tooltipRule.includes('padding: 7px 10px;'))
    assert.ok(tooltipRule.includes('border-radius: 8px;'))
    assert.equal(/border-left/.test(tooltipRule), false, 'tooltip must not render a left accent bar')
    assert.equal(/\.title-tooltip::before/.test(cssSrc), false, 'tooltip must not render a ::before left accent bar')
  })

  test('resolveWorkingDurationTier maps elapsed runtime across all 4 heat tier boundaries and guards invalid inputs', () => {
    const MIN = 60_000
    assert.equal(resolveWorkingDurationTier(-10_000), 'normal')
    assert.equal(resolveWorkingDurationTier(-1), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.NaN), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.POSITIVE_INFINITY), 'normal')
    assert.equal(resolveWorkingDurationTier(Number.NEGATIVE_INFINITY), 'normal')
    assert.equal(resolveWorkingDurationTier(0), 'normal')
    assert.equal(resolveWorkingDurationTier(4 * MIN + 59_000), 'normal')
    assert.equal(resolveWorkingDurationTier(5 * MIN - 1), 'normal')
    assert.equal(resolveWorkingDurationTier(5 * MIN), 'warm')
    assert.equal(resolveWorkingDurationTier(11 * MIN + 59_000), 'warm')
    assert.equal(resolveWorkingDurationTier(12 * MIN - 1), 'warm')
    assert.equal(resolveWorkingDurationTier(12 * MIN), 'warn')
    assert.equal(resolveWorkingDurationTier(24 * MIN + 59_000), 'warn')
    assert.equal(resolveWorkingDurationTier(25 * MIN - 1), 'warn')
    assert.equal(resolveWorkingDurationTier(25 * MIN), 'critical')
    assert.equal(resolveWorkingDurationTier(2 * 60 * MIN), 'critical')
  })

  test('resolveWorkingAnimationPeriodMs slows monotonically across all 4 duration tiers for both parent dot pulses and subtask sheens', () => {
    const tiers = ['normal', 'warm', 'warn', 'critical'] as const
    const parentPeriods = tiers.map((tier) => resolveWorkingAnimationPeriodMs(tier, false))
    const subtaskPeriods = tiers.map((tier) => resolveWorkingAnimationPeriodMs(tier, true))

    assert.deepEqual(parentPeriods, [1600, 2200, 2800, 3600])
    assert.deepEqual(subtaskPeriods, [5400, 8400, 12600, 19500])

    for (let i = 1; i < tiers.length; i += 1) {
      assert.ok(parentPeriods[i] > parentPeriods[i - 1], `parent dot pulse period must slow with age: ${tiers[i - 1]} -> ${tiers[i]}`)
      assert.ok(subtaskPeriods[i] > subtaskPeriods[i - 1], `subtask period must slow with age: ${tiers[i - 1]} -> ${tiers[i]}`)
    }

    // Invalid/missing tier falls back safely to normal
    assert.equal(resolveWorkingAnimationPeriodMs(undefined, false), 1600)
    assert.equal(resolveWorkingAnimationPeriodMs(null, true), 5400)
    assert.equal(resolveWorkingAnimationPeriodMs('unknown', false), 1600)
    assert.equal(resolveWorkingAnimationPeriodMs('', true), 5400)
  })

  test('Plan B running heat & subtask shimmer invariants: quiet parent dot/timer heat without orbiting marquee, subtask neutral-border sheen, zero left accent bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Unified heat tiers without thinking/executing color split or parent orbiting border marquee
    assert.equal(panelSrc.includes('phase-thinking'), false)
    assert.equal(panelSrc.includes('phase-executing'), false)
    assert.equal(panelSrc.includes('badge-thinking'), false)
    assert.equal(cssSrc.includes('phase-thinking'), false)
    assert.equal(cssSrc.includes('badge-thinking'), false)
    assert.equal(cssSrc.includes('.card.is-running-beam.is-current::before'), false)
    assert.equal(cssSrc.includes('.card:not(.is-subtask).is-running-beam::before'), false, 'Plan B removes parent orbiting border marquee')
    assert.equal(cssSrc.includes('@keyframes beam-orbit'), false, 'Plan B removes dead beam-orbit keyframes')
    assert.equal(cssSrc.includes('@property --beam-angle'), false, 'Plan B removes dead --beam-angle property')

    // 2. Panel writes initial data-duration-tier, updates dataset.durationTier in-place on live tick, and locks phase via resolveWorkingAnimationPeriodMs
    assert.ok(panelSrc.includes('data-duration-tier="${durationTier}"'))
    assert.ok(panelSrc.includes('beamCard.dataset.durationTier !== nextTier'))
    assert.ok(panelSrc.includes('beamCard.dataset.durationTier = nextTier'))
    assert.ok(panelSrc.includes('resolveWorkingAnimationPeriodMs('))
    assert.ok(panelSrc.includes('syncWorkingBeamPhase(beamCard)'))
    assert.equal(panelSrc.includes('BEAM_CRITICAL_PERIOD_MS'), false)
    assert.equal(panelSrc.includes('SUBTASK_SHEEN_CRITICAL_PERIOD_MS'), false)

    // 3. CSS defines warm / warn / critical heat tiers for light & dark themes without left accent bar
    for (const tier of ['warm', 'warn', 'critical']) {
      assert.ok(cssSrc.includes(`.card.is-running-beam[data-duration-tier='${tier}']`))
      assert.ok(cssSrc.includes(`html.dark .card.is-running-beam[data-duration-tier='${tier}']`))
    }
    const beamSection = cssSrc.slice(cssSrc.indexOf('.card.is-running-beam {'), cssSrc.indexOf('.card.compact'))
    assert.equal(/border-left/.test(beamSection), false, 'running heat styles must not add a left accent bar')

    // 4. CSS --dot-pulse-period and --sheen-period match resolveWorkingAnimationPeriodMs and increase monotonically (slower with age)
    const extractRuleBlock = (selector: string): string => {
      const idx = beamSection.indexOf(`${selector} {`)
      assert.ok(idx >= 0, `expected CSS rule for ${selector}`)
      const end = beamSection.indexOf('}', idx)
      return beamSection.slice(idx, end + 1)
    }
    const extractSecondsMs = (block: string, prop: '--dot-pulse-period' | '--sheen-period'): number => {
      const m = block.match(new RegExp(`${prop}:\\s*([0-9.]+)s;`))
      assert.ok(m, `expected ${prop} in CSS block:\n${block}`)
      return Math.round(Number(m[1]) * 1000)
    }

    const cssTierSelectors = [
      { tier: 'normal' as const, selector: '.card.is-running-beam' },
      { tier: 'warm' as const, selector: ".card.is-running-beam[data-duration-tier='warm']" },
      { tier: 'warn' as const, selector: ".card.is-running-beam[data-duration-tier='warn']" },
      { tier: 'critical' as const, selector: ".card.is-running-beam[data-duration-tier='critical']" }
    ]
    const cssDotPeriods: number[] = []
    const cssSheenPeriods: number[] = []
    for (const { tier, selector } of cssTierSelectors) {
      const block = extractRuleBlock(selector)
      const dotMs = extractSecondsMs(block, '--dot-pulse-period')
      const sheenMs = extractSecondsMs(block, '--sheen-period')
      assert.equal(dotMs, resolveWorkingAnimationPeriodMs(tier, false), `CSS --dot-pulse-period mismatch for ${tier}`)
      assert.equal(sheenMs, resolveWorkingAnimationPeriodMs(tier, true), `CSS --sheen-period mismatch for ${tier}`)
      cssDotPeriods.push(dotMs)
      cssSheenPeriods.push(sheenMs)
    }
    for (let i = 1; i < cssTierSelectors.length; i += 1) {
      assert.ok(cssDotPeriods[i] > cssDotPeriods[i - 1], 'CSS --dot-pulse-period must strictly increase across tiers')
      assert.ok(cssSheenPeriods[i] > cssSheenPeriods[i - 1], 'CSS --sheen-period must strictly increase across tiers')
    }

    // 5. All running cards (main & flat subtask) share low-opacity duration-tinted spaced shimmer sweep with quiet neutral border
    assert.ok(beamSection.includes('.card:not(.is-subtask).is-running-beam .badge-running .dot'))
    assert.ok(beamSection.includes('pulse-dot var(--dot-pulse-period'))
    assert.ok(beamSection.includes('overflow: hidden;'))
    assert.ok(beamSection.includes('.card.is-running-beam > *'))
    assert.ok(beamSection.includes('.card.is-running-beam::before'))
    assert.ok(beamSection.includes('subtask-sheen-sweep'))
    assert.ok(cssSrc.includes('@keyframes subtask-sheen-sweep'))
    // Single-band sweep + rest: inset: 0 single sheen band, sweeps completely off-card before resting outside for >= 60% of the period.
    const sheenBlockStart = beamSection.indexOf('.card.is-running-beam::before')
    const sheenBlockEnd = beamSection.indexOf('}', sheenBlockStart)
    const sheenBlock = beamSection.slice(sheenBlockStart, sheenBlockEnd + 1)
    assert.ok(/inset:\s*0;/.test(sheenBlock), 'single-band sheen should use inset: 0')
    assert.equal(/width:\s*200%;/.test(sheenBlock), false, 'single-band sheen must not use 200% conveyor strip')
    assert.equal(/left:\s*-100%;/.test(sheenBlock), false, 'single-band sheen must not offset left: -100%')
    assert.equal(/background-size:\s*50% 100%;/.test(sheenBlock), false, 'single-band sheen must not tile 50% bands')
    assert.equal(/background-repeat:\s*repeat-x;/.test(sheenBlock), false, 'single-band sheen must not repeat-x')
    assert.ok(sheenBlock.includes('110deg'), 'sheen must keep 110deg diagonal angle')
    assert.ok(
      /animation:\s*subtask-sheen-sweep\s+var\(--sheen-period\)\s+linear\s+var\(--beam-delay,\s*0ms\)\s+infinite;/.test(sheenBlock),
      'loop duration must match --sheen-period 1:1 for syncWorkingBeamPhase wall-clock phase lock'
    )
    assert.equal(sheenBlock.includes('calc(var(--sheen-period) / 2)'), false)

    const keyframesStart = cssSrc.indexOf('@keyframes subtask-sheen-sweep')
    assert.ok(keyframesStart >= 0, 'expected @keyframes subtask-sheen-sweep block')
    const keyframesEnd = cssSrc.indexOf('\n}', keyframesStart)
    assert.ok(keyframesEnd > keyframesStart, 'expected closing brace for @keyframes subtask-sheen-sweep')
    const keyframesBody = cssSrc.slice(keyframesStart, keyframesEnd + 2)
    // Quiet rest leads the cycle (0%..>=60% completely off-left with opacity: 0) so frame-0 mounts NEVER flash.
    const restMatch = keyframesBody.match(
      /0%\s*,\s*([0-9.]+)%\s*\{[\s\S]*?transform:\s*translate3d\(\s*(-?[0-9.]+)%\s*,\s*0\s*,\s*0\s*\)\s*;[\s\S]*?opacity:\s*0\s*;/
    )
    assert.ok(restMatch, 'expected rest-first keyframe stop `0%, <pct>%` off-left with opacity: 0')
    const restEndPct = Number(restMatch[1])
    const restStartTx = Number(restMatch[2])
    assert.ok(
      restEndPct >= 60 && restEndPct <= 80,
      `quiet rest lead-in should occupy ~2x pause (>= 60%) before sweep (got ${restEndPct}%)`
    )
    assert.ok(restStartTx <= -100, `start stop must be completely off the left edge (got ${restStartTx}%)`)
    const endMatch = keyframesBody.match(
      /100%\s*\{[\s\S]*?transform:\s*translate3d\(\s*(-?[0-9.]+)%\s*,\s*0\s*,\s*0\s*\)\s*;[\s\S]*?opacity:\s*0\s*;/
    )
    assert.ok(endMatch, 'expected 100% keyframe stop off-right with opacity: 0')
    const endTx = Number(endMatch[1])
    assert.ok(endTx >= 100, `sweep end must be completely off the right edge (got ${endTx}%)`)

    assert.ok(beamSection.includes('.card.is-subtask.is-running-beam:not(.is-current)'))
    assert.ok(beamSection.includes('border-color: var(--border);'))
    assert.ok(beamSection.includes('@media (prefers-reduced-motion: reduce)'))
    assert.ok(beamSection.includes('.card.is-running-beam::before,\n  .card.is-subtask.is-running-beam::before { animation: none; opacity: 0; }'))
  })

  test('unread review tab tiered borderless feathered strobe invariants: zero border/box-shadow/rect fill, green-slow 2.4s breathe vs red-fast 0.34s burst, reduced-motion fallback, panel wiring', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    const flashStart = cssSrc.indexOf('/* --- Unread Review tab:')
    const flashEnd = cssSrc.indexOf('/* --- Scrollable main list --- */')
    assert.ok(flashStart >= 0 && flashEnd > flashStart, 'expected unread review tab flash CSS section')
    const flashSection = cssSrc.slice(flashStart, flashEnd)

    // 1. Strict borderless feathered glow invariants (zero border/box-shadow/rect fill)
    assert.equal(/border-left/.test(flashSection), false, 'unread tab flash must never add a left accent bar')
    assert.equal(/border-color/.test(flashSection), false, 'unread tab flash must never highlight border-color')
    assert.equal(/background-color/.test(flashSection), false, 'unread tab flash must never paint a rectangular background-color fill')
    assert.equal(/inset\s+0\s+0\s+0/.test(flashSection), false, 'unread tab flash must never draw an inset 1px border ring')
    const boxShadowValues = Array.from(flashSection.matchAll(/box-shadow\s*:\s*([^;]+);/g), (m) => m[1].trim())
    assert.ok(boxShadowValues.length > 0, 'expected explicit box-shadow: none resets')
    assert.ok(boxShadowValues.every((v) => v === 'none'), 'unread tab flash must never add rectangular box-shadow outlines')
    assert.ok(flashSection.includes('overflow: visible;'))
    assert.ok(flashSection.includes('background: transparent;'))
    assert.ok(flashSection.includes('border: none;'))
    assert.ok(flashSection.includes('box-shadow: none;'))
    assert.ok(flashSection.includes('position: relative;'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active) > *'))
    assert.ok(flashSection.includes('z-index: 1;'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active)::before'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review.is-unread-danger:not(.active)::before'))
    assert.ok(flashSection.includes('radial-gradient(\n    ellipse 48% 48% at 50% 50%'))
    assert.ok(flashSection.includes('transparent 88%'))

    // 2. Two-tier differentiation: green-slow breathe (2.4s) vs red-fast police-strobe triple burst (0.56s)
    assert.equal(flashSection.includes('tab-flash-text-amber'), false, 'legacy amber strobe keyframes should be replaced by green-slow')
    assert.ok(flashSection.includes('@keyframes tab-flash-radial-breathe'))
    assert.ok(flashSection.includes('@keyframes tab-flash-radial-burst'))
    assert.ok(flashSection.includes('@keyframes tab-flash-text-green-light'))
    assert.ok(flashSection.includes('@keyframes tab-flash-text-green-dark'))
    assert.ok(flashSection.includes('@keyframes tab-flash-text-danger-light'))
    assert.ok(flashSection.includes('@keyframes tab-flash-text-danger-dark'))

    const greenMatch = flashSection.match(/animation:\s*tab-flash-radial-breathe\s+([0-9.]+)s\s+ease-in-out\s+infinite/)
    const redMatch = flashSection.match(/animation:\s*tab-flash-radial-burst\s+([0-9.]+)s\s+linear\s+infinite/)
    assert.ok(greenMatch && redMatch, 'expected explicit infinite periods for both green-slow and red-fast radial glows')
    const greenSec = Number(greenMatch[1])
    const redSec = Number(redMatch[1])
    assert.equal(greenSec, 2.4)
    assert.ok(redSec >= 0.5 && redSec <= 0.6, `expected red-fast police-strobe period in 0.5–0.6s, got ${redSec}s`)
    assert.equal(redSec, 0.56)
    assert.ok(greenSec >= redSec * 4, `green-slow (${greenSec}s) must be unmistakably slower than red-fast (${redSec}s)`)

    // Police-strobe triple burst keyframes: 3 distinct peak bursts + 2 inter-burst valleys + trailing dark pause.
    const burstBlock = flashSection.match(/@keyframes tab-flash-radial-burst\s*\{[\s\S]*?\n\}/)?.[0]
    assert.ok(burstBlock, 'expected @keyframes tab-flash-radial-burst block')
    const peakCount = (burstBlock.match(/opacity:\s*1;/g) || []).length
    assert.ok(peakCount >= 3, `expected at least 3 rapid flash peaks in police-strobe cycle, got ${peakCount}`)
    assert.ok(burstBlock.includes('5%, 14%'))
    assert.ok(burstBlock.includes('32%, 41%'))
    assert.ok(burstBlock.includes('57%, 66%'))
    assert.ok(burstBlock.includes('73%, 96%'), 'expected trailing dark pause after triple burst')
    assert.ok(burstBlock.includes('scale(1.24)'))
    assert.ok(burstBlock.includes('scale(1.26)'))
    assert.ok(burstBlock.includes('scale(0.46)'))

    // 3. No auto-extinguish invariants in CSS & panel.ts:
    //    - Zero finite animation-iteration-count, zero `forwards` fill mode, every active strobe animation is `infinite`.
    assert.equal(/animation-iteration-count\s*:\s*\d+/i.test(flashSection), false, 'strobe CSS must never set a finite iteration count')
    assert.equal(/\bforwards\b/.test(flashSection), false, 'strobe CSS must never fade out and freeze with forwards')
    const activeAnimSection = flashSection.slice(0, flashSection.indexOf('@media (prefers-reduced-motion: reduce)'))
    const animLines = Array.from(activeAnimSection.matchAll(/animation\s*:\s*([^;]+);/g), (m) => m[1].trim())
    assert.equal(animLines.length, 6, 'expected 6 active strobe animation rules (green/red light/dark text + green/red radial)')
    assert.ok(animLines.every((v) => /\binfinite\b/.test(v)), `every active strobe animation must be infinite: ${animLines.join(' | ')}`)

    //    - panel.ts has no timeout/interval clearing strobe or mutating seenReviewIds, and gates on isUserViewingReviewTab.
    assert.equal(/setTimeout[\s\S]{0,160}(seenReviewIds|applyReviewTabStrobe|is-unread-review)/.test(panelSrc), false)
    assert.equal(/setInterval[\s\S]{0,160}(seenReviewIds|applyReviewTabStrobe|is-unread-review)/.test(panelSrc), false)
    assert.ok(panelSrc.includes('isUserViewingReviewTab({'))
    assert.ok(panelSrc.includes('documentHidden: document.hidden'))

    assert.ok(flashSection.includes('text-shadow:'))
    assert.ok(flashSection.includes('@media (prefers-reduced-motion: reduce)'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review:not(.active)::before {\n    animation: none;'))
    assert.ok(flashSection.includes('.tab-btn.is-unread-review.is-unread-danger:not(.active)::before {\n    animation: none;'))

    // 4. Panel wires strobe classes/attributes through applyReviewTabStrobe + resolveReviewStrobeLevel (strictly on unread cards)
    assert.ok(panelSrc.includes("applyReviewTabStrobe(reviewTabBtn, hasUnread ? unread.strobeLevel : 'none')"))
    assert.ok(panelSrc.includes("resolveReviewStrobeLevel(unreadCards) === 'red-fast'"))
  })

  test('interrupted card UI invariants: resume button, warning badge, and zero left accent bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // The split Continue ▾ button markup lives in resumeSwitcher.ts; panel.ts renders it for every interrupted card.
    const switcherSrc = readFileSync(path.join(uiDir, 'resumeSwitcher.ts'), 'utf8')
    assert.ok(switcherSrc.includes('data-action="resume"'))
    assert.ok(switcherSrc.includes("'resume.buttonBusy'"))
    assert.ok(panelSrc.includes('renderSplitResume('))
    assert.ok(panelSrc.includes("'card.resume'"))
    assert.ok(panelSrc.includes('⚠ ${esc(label)}'))

    const interruptedRule = cssSrc.match(/\.card\.is-interrupted\s*\{[\s\S]*?\}/)
    assert.ok(interruptedRule, 'expected .card.is-interrupted CSS rule')
    assert.equal(/border-left/.test(interruptedRule[0]), false, 'interrupted card must not render a left accent bar')
  })

  test('native desktop user-select invariants: global UI non-selectable with targeted copyable allowlist and button lock', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Root document shell disables text selection by default (native desktop feel)
    const rootBlock = cssSrc.match(/html,\s*body\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(rootBlock, 'expected html, body CSS rule')
    assert.ok(rootBlock.includes('user-select: none;'))
    assert.ok(rootBlock.includes('-webkit-user-select: none;'))

    // 2. Images and SVGs are neither selectable nor draggable
    const mediaBlock = cssSrc.match(/img,\s*svg\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(mediaBlock, 'expected img, svg CSS rule')
    assert.ok(mediaBlock.includes('user-select: none;'))
    assert.ok(mediaBlock.includes('-webkit-user-select: none;'))
    assert.ok(mediaBlock.includes('-webkit-user-drag: none;'))

    // 3. Targeted allowlist enables text selection only on inputs & full/copyable bodies
    const allowlistMatch = cssSrc.match(/([^{}]+)\{\s*user-select:\s*text;\s*-webkit-user-select:\s*text;\s*\}/)
    assert.ok(allowlistMatch, 'expected user-select: text allowlist rule')
    const selectors = allowlistMatch[1]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    for (const required of [
      'input',
      'textarea',
      "[contenteditable='true']",
      '.preview-full',
      '.md-body',
      '.md-body *',
      '.mode-hub .worklog-item > .preview-text',
      '.tbl-title',
      '.tbl-summary',
      '.commit-chip',
      '.mermaid-code',
      'pre',
      'code'
    ]) {
      assert.ok(selectors.includes(required), `missing selector in user-select allowlist: ${required}`)
    }
    // Collapsed preview summaries must never be globally allowlisted
    assert.equal(selectors.includes('.preview-text'), false)
    assert.equal(selectors.includes('.preview-float-text'), false)
    assert.equal(selectors.includes('.card-prompt'), false)

    // 4. Interactive buttons (including inside .md-body and .preview-actions) stay non-selectable after allowlist
    const buttonLockMatch = cssSrc.match(
      /button,\s*button\s*\*,[\s\S]*?\.preview-actions\s+button[\s\S]*?\{\s*user-select:\s*none;\s*-webkit-user-select:\s*none;\s*\}/
    )
    assert.ok(buttonLockMatch, 'expected button non-selectable override rule')
    assert.ok(
      cssSrc.indexOf(buttonLockMatch[0]) > cssSrc.indexOf(allowlistMatch[0]),
      'button non-selectable rule must follow user-select: text allowlist in cascade order'
    )
  })

  test('bottom-center toast invariants: centered floating dock, semantic .toast-dot, elevated dark/light surface, damped entrance, reduced-motion fallback, zero left bars', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    const toastStart = cssSrc.indexOf('/* --- Fixed bottom-center toast dock')
    const toastEnd = cssSrc.indexOf('/* --- Sidebar Worklog & Todo mini views --- */')
    assert.ok(toastStart >= 0 && toastEnd > toastStart, 'expected bottom-center toast CSS section')
    const toastSection = cssSrc.slice(toastStart, toastEnd)

    // 1. Centered bottom dock with 0px layout shift and narrow-sidebar width guard
    const dockRule = toastSection.match(/\.toast-dock\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(dockRule, 'expected .toast-dock rule')
    assert.ok(dockRule.includes('position: fixed;'))
    assert.ok(dockRule.includes('left: 50%;'))
    assert.ok(dockRule.includes('bottom: 14px;'))
    assert.ok(dockRule.includes('transform: translateX(-50%);'))
    assert.ok(dockRule.includes('width: max-content;'))
    assert.ok(dockRule.includes('max-width: calc(100vw - 24px);'))
    assert.ok(dockRule.includes('align-items: center;'))
    assert.ok(dockRule.includes('pointer-events: none;'))
    assert.equal(dockRule.includes('right:'), false, '.toast-dock must be centered rather than pinned to right edge')

    // 2. Elevated floating surface, semantic .toast-dot colors, damped entrance, reduced-motion fallback, zero left bars
    assert.equal(/border-left/.test(toastSection), false, 'toast must never render a left accent bar')
    assert.ok(toastSection.includes('rgba(38, 44, 58, 0.95)'))
    assert.ok(toastSection.includes('backdrop-filter: blur(12px);'))
    assert.ok(toastSection.includes('.toast-dot {'))
    assert.ok(toastSection.includes('#34d399'))
    assert.ok(toastSection.includes('#60a5fa'))
    assert.ok(toastSection.includes('#fbbf24'))
    assert.ok(toastSection.includes('#fb7185'))
    assert.ok(toastSection.includes('@keyframes toast-enter-up'))
    assert.ok(toastSection.includes('190ms cubic-bezier(0.22, 1, 0.36, 1)'))
    assert.ok(toastSection.includes('translateY(8px) scale(0.96)'))
    assert.ok(toastSection.includes('@media (prefers-reduced-motion: reduce)'))

    // 3. panel.ts renders semantic .toast-dot + .toast-text while preserving action & close controls
    const renderBlock = panelSrc.match(/function renderToasts\(\): void \{[\s\S]*?\n\}/)?.[0]
    assert.ok(renderBlock, 'expected renderToasts() in panel.ts')
    assert.ok(renderBlock.includes('<span class="toast-dot" aria-hidden="true"></span>'))
    assert.ok(renderBlock.includes('<span class="toast-text">${esc(tItem.text)}</span>'))
    assert.ok(renderBlock.includes('data-toast-action='))
    assert.ok(renderBlock.includes('data-toast-close='))
  })

  test('working card subtask UI invariants: removes redundant 回上游 → button while keeping parent subtask toggle button', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1. No redundant "回上游 →" button anywhere in panel.ts
    assert.equal(panelSrc.includes('回上游 →'), false)

    // 2. renderWorkingCard keeps parent toggle-working-children button and does not render parentSessionId open buttons
    const workingCardStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingCardEnd = panelSrc.indexOf('function renderSnoozedCard(')
    assert.ok(workingCardStart >= 0 && workingCardEnd > workingCardStart, 'expected renderWorkingCard() in panel.ts')
    const workingCardSrc = panelSrc.slice(workingCardStart, workingCardEnd)

    assert.ok(workingCardSrc.includes('if (workingChildCount > 0)'))
    assert.ok(workingCardSrc.includes('data-action="toggle-working-children"'))
    assert.ok(workingCardSrc.includes('class="subtask-toggle-bar"'))
    assert.ok(workingCardSrc.includes('class="btn-nav-chip'))
    assert.equal(workingCardSrc.includes('renderCardOpenButton('), false)
    assert.equal(workingCardSrc.includes('parentSessionId'), false)
  })

  test('working card duration badge merges running & waiting-children elapsed time into a single unified pill without bare gray text', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const groupingSrc = readFileSync(path.join(uiDir, 'runningGrouping.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    const workingCardStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingCardEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workingCardSrc = panelSrc.slice(workingCardStart, workingCardEnd)

    // renderWorkingCard delegates unified top-row pill & heat-tier resolution to resolveWorkingCardTopState.
    assert.ok(workingCardSrc.includes('resolveWorkingCardTopState(card, {'))
    // Must NEVER demote elapsed duration to bare gray `.card-time` or render duplicate waiting warning badges in top row.
    assert.equal(workingCardSrc.includes('showMetaDuration'), false)
    assert.equal(workingCardSrc.includes('<span class="card-time"'), false)
    assert.equal(workingCardSrc.includes('badge-warning'), false)
    assert.equal(workingCardSrc.includes('card.badge.waitingChildren'), false)

    // Unified running badge embeds live duration inside a dedicated span so updating textContent never wipes the pulsing dot.
    assert.ok(
      groupingSrc.includes(
        '<span class="badge badge-running"${waitingAttr} title="${esc(pillTitle)}"><i class="dot"></i><span class="live-duration" data-live-since="${opts.sinceMs}"></span></span>'
      )
    )

    const timerStart = panelSrc.indexOf('function refreshLiveWorkingDurations(')
    const timerEnd = panelSrc.indexOf('function renderReviewView(')
    const timerSrc = panelSrc.slice(timerStart, timerEnd)
    assert.equal(timerSrc.includes('已运行 '), false, 'must not prepend redundant 已运行 prefix')
    assert.ok(timerSrc.includes("'card.runningElapsedTitle'"))
    assert.ok(timerSrc.includes('formatWaitingChildrenDurationTitle('))

    const badgeRule = cssSrc.match(/\.badge-running\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(badgeRule.includes('font-variant-numeric: tabular-nums;'))
  })

  test('Plan A card layout, focus-ring suppression, and tree subtask badge dedup invariants', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. Mouse-click focus ring suppressed via :focus:not(:focus-visible) and restrained 1px :focus-visible token.
    assert.ok(cssSrc.includes('--focus-ring:'))
    assert.ok(cssSrc.includes('button:focus:not(:focus-visible)'))
    assert.ok(cssSrc.includes(".tab-btn:focus:not(:focus-visible)"))
    assert.ok(cssSrc.includes('.tab-btn:focus-visible'))
    assert.ok(cssSrc.includes('.card.is-clickable:focus:not(:focus-visible)'))
    assert.ok(cssSrc.includes('outline: 1px solid var(--focus-ring);'))
    assert.equal(cssSrc.includes('box-shadow: 0 0 0 2px var(--accent-border)'), false, 'must not retain 2px thick focus rings')

    // 2. Plan A full-width 2-line title below top meta bar without left accent bars.
    assert.ok(cssSrc.includes('.card > .card-title {'))
    assert.ok(cssSrc.includes('.card > .card-title .title-text {'))
    assert.ok(cssSrc.includes('-webkit-line-clamp: 2;'))
    assert.ok(cssSrc.includes('.card-meta-main {'))
    const planACssStart = cssSrc.indexOf('/* Plan A: card-level full-width 2-line title')
    const planACssEnd = cssSrc.indexOf('.card-time {', planACssStart)
    assert.ok(planACssStart >= 0 && planACssEnd > planACssStart)
    const planACss = cssSrc.slice(planACssStart, planACssEnd)
    assert.equal(/border-left/.test(planACss), false, 'Plan A card layout must never add a left accent bar')

    // 3. All 5 review-board card renderers place top .card-meta before full-width .card-title.
    const checkMetaBeforeTitle = (fnName: string, nextFnName: string) => {
      const start = panelSrc.indexOf(`function ${fnName}(`)
      const end = panelSrc.indexOf(`function ${nextFnName}(`, start)
      assert.ok(start >= 0 && end > start, `expected ${fnName} before ${nextFnName}`)
      const body = panelSrc.slice(start, end)
      const metaIdx = body.indexOf('<div class="card-meta">')
      const titleIdx = Math.max(body.indexOf('${renderCardTitleEl(card)}'), body.indexOf('<div class="card-title'))
      assert.ok(metaIdx >= 0 && titleIdx > metaIdx, `${fnName} must place top .card-meta before full-width .card-title`)
    }
    checkMetaBeforeTitle('renderNeedsYouCard', 'renderReplyPreviewBlock')
    checkMetaBeforeTitle('renderReviewCard', 'renderWorkingCard')
    checkMetaBeforeTitle('renderWorkingCard', 'renderSnoozedCard')
    checkMetaBeforeTitle('renderSnoozedCard', 'renderDoneCard')
    checkMetaBeforeTitle('renderDoneCard', 'renderArchivedCardsList')

    // 4. Tree-indented subtasks (isSubtask) never render redundant [Subtask] / [子任务] neutral pill; only standalone subtasks may.
    const groupingSrc = readFileSync(path.join(uiDir, 'runningGrouping.ts'), 'utf8')
    assert.ok(groupingSrc.includes('const statusTagHtml = opts.isSubtask\n    ? livePhaseTag'))
    assert.ok(groupingSrc.includes('opts.isStandaloneSubtask'))
  })

  test('top-left unified card timestamp & zero-layout-shift eyebrow invariants across all card buckets', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. All 6 card renderers (NeedsYou, Review, Working incl. subtasks, Snoozed, Done, Archived) place
    //    renderCardMetaTimeEl(...) at the top-left inside .card-meta-main strictly before .card-meta-left.
    const checkTopLeftTime = (fnName: string, nextFnName: string) => {
      const start = panelSrc.indexOf(`function ${fnName}(`)
      const end = panelSrc.indexOf(`function ${nextFnName}(`, start)
      assert.ok(start >= 0 && end > start, `expected ${fnName} before ${nextFnName}`)
      const body = panelSrc.slice(start, end)
      const mainIdx = body.indexOf('<div class="card-meta-main">')
      const timeIdx = body.indexOf('${renderCardMetaTimeEl(', mainIdx)
      const leftIdx = body.indexOf('<span class="card-meta-left">', mainIdx)
      const tagsIdx = body.indexOf('<div class="card-tags">', mainIdx)
      assert.ok(
        mainIdx >= 0 && timeIdx > mainIdx && leftIdx > timeIdx && tagsIdx > leftIdx,
        `${fnName} must place top-left time before .card-meta-left inside .card-meta-main`
      )
    }
    checkTopLeftTime('renderNeedsYouCard', 'renderReplyPreviewBlock')
    checkTopLeftTime('renderReviewCard', 'renderWorkingCard')
    checkTopLeftTime('renderWorkingCard', 'renderSnoozedCard')
    checkTopLeftTime('renderSnoozedCard', 'renderDoneCard')
    checkTopLeftTime('renderDoneCard', 'renderArchivedCardsList')
    checkTopLeftTime('renderArchivedCardsList', 'syncWorkingBeamPhase')

    // 2. Working subtasks never skip the top-left timestamp.
    const workingStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workingSrc = panelSrc.slice(workingStart, workingEnd)
    assert.equal(workingSrc.includes('skipTime'), false, 'working cards and subtasks must not skip top-left time')

    // 3. Eyebrow row height is strictly locked (20px) and nowrap; inline badges are clamped to <= 18px so toggling
    //    the Current badge produces 0px height/wrap layout shift.
    const cardMetaRule = cssSrc.match(/\.card-meta\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(cardMetaRule.includes('flex-wrap: nowrap;'))
    assert.ok(cardMetaRule.includes('height: 20px;'))
    assert.ok(cardMetaRule.includes('min-height: 20px;'))
    assert.ok(cardMetaRule.includes('max-height: 20px;'))

    const archivedHeadRule = cssSrc.match(/\.archived-item-head\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(archivedHeadRule.includes('flex-wrap: nowrap;'))
    assert.ok(archivedHeadRule.includes('height: 20px;'))
    assert.ok(archivedHeadRule.includes('min-height: 20px;'))

    const timeRule = cssSrc.match(/\.card-meta-time\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(timeRule.includes('flex-shrink: 0;'))
    assert.ok(timeRule.includes('white-space: nowrap;'))
    assert.ok(timeRule.includes('font-variant-numeric: tabular-nums;'))

    const leftRule = cssSrc.match(/\.card-meta-left\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(leftRule.includes('flex: 1 1 auto;'))
    assert.ok(leftRule.includes('min-width: 0;'))
    assert.ok(leftRule.includes('overflow: hidden;'))
    assert.ok(leftRule.includes('text-overflow: ellipsis;'))
    assert.ok(leftRule.includes('white-space: nowrap;'))

    const badgeClampRule = cssSrc.match(/\.card-meta \.badge,\s*\.archived-item-head \.badge\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(badgeClampRule.includes('height: 18px;'))
    assert.ok(badgeClampRule.includes('line-height: 16px;'))
    assert.ok(badgeClampRule.includes('box-sizing: border-box;'))

    // 4. Lightweight borderless running duration display: transparent pill with muted tabular-nums text + 6px semantic dot (zero opaque color pills)
    assert.equal(cssSrc.includes('.card-time:not(.card-meta-time)'), false, 'dead bare-duration heat CSS should be removed')
    assert.equal(cssSrc.includes('--heat-time-color'), false, 'unused --heat-time-color variable should be removed')
    assert.ok(cssSrc.includes('--heat-dot:'))
    assert.ok(cssSrc.includes('--heat-text:'))
    const runningBadgeRule = cssSrc.match(/\.badge\.badge-running\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(runningBadgeRule.includes('background: transparent;'))
    assert.ok(runningBadgeRule.includes('border-color: transparent;'))
    assert.ok(runningBadgeRule.includes('font-variant-numeric: tabular-nums;'))
  })

  test('isCliTerminalCard and renderCliSessionBadge mark flat/standalone CLI cards in titles without mislabeling chat, Bot, or item cards', () => {
    const cliCard = makeCard({
      id: 'term:1',
      kind: 'terminal',
      paneKey: '057085df-1fc4-4aea-bf78-a218feb4e1ad:500ed6d2-4650-4af0-8045-a7bbca28ce6f',
      title: 'codex-runner'
    })
    const cliPaneCard = makeCard({
      id: 'chat:pty-1',
      kind: 'chat',
      paneKey: 'pty:worker-2',
      title: 'pty-worker'
    })
    const structuredChatCard = makeCard({
      id: 'chat:1',
      kind: 'chat',
      paneKey: 'structured-agent-session-b88d00b5-50e4-4a80-aa0d-a040ad7822e0:d09f75d0-9682-4b3c-a5ae-db4302800171',
      title: 'normal-chat'
    })
    const botCard = makeCard({
      id: 'chat:bot-1',
      kind: 'chat',
      isBotChat: true,
      paneKey: 'terminal:should-ignore-bot',
      title: '主聊天'
    })
    const itemCard = makeCard({
      id: 'item:42',
      kind: 'item',
      paneKey: '',
      title: 'Needs decision'
    })

    assert.equal(isCliTerminalCard(cliCard), true)
    assert.equal(isCliTerminalCard(cliPaneCard), true)
    assert.equal(isCliTerminalCard(structuredChatCard), false)
    assert.equal(isCliTerminalCard(botCard), false)
    assert.equal(isCliTerminalCard(itemCard), false)

    const zhBadge = renderCliSessionBadge(cliCard, { locale: 'zh', variant: 'card' })
    const enBadge = renderCliSessionBadge(cliCard, { locale: 'en', variant: 'card' })
    assert.ok(zhBadge.includes('class="cli-badge is-card-title"'))
    assert.ok(zhBadge.includes('title="命令行终端会话"'))
    assert.ok(zhBadge.includes('>&gt;_</span><span class="cli-badge-text">命令行</span>'))
    assert.ok(enBadge.includes('title="Command-line terminal session"'))
    assert.ok(enBadge.includes('>&gt;_</span><span class="cli-badge-text">CLI</span>'))
    assert.equal(renderCliSessionBadge(structuredChatCard, { locale: 'zh', variant: 'card' }), '')

    // In card titles (flat subtask cards & normal workspace cards), CLI badge sits at the very start of .title-text
    // so 2-line truncation never clips the badge.
    const smartCli = renderSmartTitleHtml('超长命令行工作区任务标题', 0, {
      skipTime: true,
      locale: 'zh',
      cliBadgeHtml: zhBadge
    })
    assert.ok(
      smartCli.startsWith('<span class="title-text"><span class="cli-badge is-card-title"'),
      `expected CLI badge at start of .title-text, got: ${smartCli}`
    )
    const retitlingCli = renderRetitlingTitleHtml('超长命令行工作区任务标题', 0, {
      skipTime: true,
      locale: 'zh',
      cliBadgeHtml: zhBadge
    })
    assert.ok(retitlingCli.includes('class="cli-badge is-card-title"'))
    assert.ok(retitlingCli.includes('class="title-skeleton"'))
  })

  test('renderWorkingCard displays #N itemNumber badge and running top state for active Needs-you items with child workers', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const workingCardStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingCardEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workingCardSrc = panelSrc.slice(workingCardStart, workingCardEnd)
    assert.ok(
      workingCardSrc.includes("card.itemNumber ? `<span class=\"badge badge-neutral\">#${card.itemNumber}</span>` : ''"),
      'renderWorkingCard must render #N badge for active Needs-you items'
    )

    const now = 1_800_000_050_000
    const activeItemCard = makeCard({
      id: 'item:301',
      kind: 'item',
      bucket: 'working',
      rawState: 'working',
      workingPhase: 'thinking',
      isBotChat: true,
      botName: 'AtlasBot',
      workspace: 'AtlasBot',
      itemNumber: 301,
      itemChatId: 'chat:bot-301',
      childSessionIds: ['worker-301-a'],
      title: '确认是否迁移到新网关',
      workingSinceAt: now - 25_000,
      updatedAt: now - 5_000
    })
    const childWorkerCard = makeCard({
      id: 'worker-301-a',
      kind: 'chat',
      bucket: 'working',
      rawState: 'working',
      parentSessionId: 'chat:bot-301',
      workspace: 'gateway-check',
      title: '核查发布窗口',
      workingSinceAt: now - 15_000,
      updatedAt: now - 2_000
    })

    const topState = resolveWorkingCardTopState(activeItemCard, {
      sinceMs: activeItemCard.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 1,
      runningDescendantCount: 1,
      now,
      locale: 'zh'
    })
    assert.equal(topState.isActuallyRunning, true)
    assert.equal(topState.hasRunningBeam, false, 'host item card with active child worker must suppress outer shimmer')
    assert.equal(topState.durationTier, 'normal')
    assert.ok(topState.statusTagHtml.includes('data-live-since='))

    const standaloneItemTopState = resolveWorkingCardTopState(activeItemCard, {
      sinceMs: activeItemCard.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      runningDescendantCount: 0,
      now,
      locale: 'zh'
    })
    assert.equal(standaloneItemTopState.hasRunningBeam, false, 'standalone top-level running main card must not render shimmer')
    assert.equal(standaloneItemTopState.durationTier, 'normal')
    assert.ok(standaloneItemTopState.statusTagHtml.includes('data-live-since='))

    const workingTree = {
      roots: [activeItemCard.id],
      orphanRoots: [],
      nodesById: {
        [activeItemCard.id]: {
          sessionId: activeItemCard.id,
          depth: 0,
          parentId: null,
          edgeKind: null,
          attachment: { kind: 'root' as const },
          childIds: [childWorkerCard.id],
          subtreeStats: { running: 1, blocked: 0, interrupted: 0, total: 1 },
          card: {
            cardType: 'session' as const,
            id: activeItemCard.id,
            needsDecision: false,
            hasUnackedHardHealth: false,
            session: {
              id: activeItemCard.id,
              bareId: activeItemCard.id,
              kind: 'chat' as const,
              origin: 'human' as const,
              title: activeItemCard.title,
              workspace: activeItemCard.workspace,
              agent: activeItemCard.agent,
              isBotChat: true,
              isHomeChat: false,
              isBackfilledBotChat: false,
              isSupervisedWorker: false,
              isDispatchedWorkerPrompt: false,
              hadHumanInteraction: true,
              rawState: 'working' as const,
              updatedAt: activeItemCard.updatedAt,
              replyHash: '',
              normalizedReplyHash: '',
              activeBgTaskCount: 0,
              ownActiveChildCount: 1,
              liveness: 'running_self' as const,
              health: { kind: 'ok' as const },
              attention: 'acked' as const,
              hiddenInDone: false,
              hasUnackedHardHealth: false,
              hasGenuineNewReply: false,
              workingSinceAt: activeItemCard.workingSinceAt ?? activeItemCard.updatedAt,
              reviewSinceAt: null,
              completedAt: null,
              archivedAt: null,
              snooze: null,
              linkedDecisionIds: [],
              parentEdge: null,
              childNodeIds: [childWorkerCard.id],
              subtreeStats: { running: 1, blocked: 0, interrupted: 0, total: 1 },
              depth: 0
            }
          },
          interruptedChildRefs: []
        },
        [childWorkerCard.id]: {
          sessionId: childWorkerCard.id,
          depth: 1,
          parentId: activeItemCard.id,
          edgeKind: 'orchestration_worker' as const,
          attachment: {
            kind: 'attached_child' as const,
            parentId: activeItemCard.id,
            edgeKind: 'orchestration_worker' as const
          },
          childIds: [],
          subtreeStats: { running: 0, blocked: 0, interrupted: 0, total: 0 },
          card: {
            cardType: 'session' as const,
            id: childWorkerCard.id,
            needsDecision: false,
            hasUnackedHardHealth: false,
            session: {
              id: childWorkerCard.id,
              bareId: childWorkerCard.id,
              kind: 'chat' as const,
              origin: 'worker' as const,
              title: childWorkerCard.title,
              workspace: childWorkerCard.workspace,
              agent: childWorkerCard.agent,
              isBotChat: false,
              isHomeChat: false,
              isBackfilledBotChat: false,
              isSupervisedWorker: true,
              isDispatchedWorkerPrompt: false,
              hadHumanInteraction: false,
              rawState: 'working' as const,
              updatedAt: childWorkerCard.updatedAt,
              replyHash: '',
              normalizedReplyHash: '',
              activeBgTaskCount: 0,
              ownActiveChildCount: 0,
              liveness: 'running_self' as const,
              health: { kind: 'ok' as const },
              attention: 'acked' as const,
              hiddenInDone: false,
              hasUnackedHardHealth: false,
              hasGenuineNewReply: false,
              workingSinceAt: childWorkerCard.workingSinceAt ?? childWorkerCard.updatedAt,
              reviewSinceAt: null,
              completedAt: null,
              archivedAt: null,
              snooze: null,
              linkedDecisionIds: [],
              parentEdge: null,
              childNodeIds: [],
              subtreeStats: { running: 0, blocked: 0, interrupted: 0, total: 0 },
              depth: 1
            }
          },
          interruptedChildRefs: []
        }
      },
      counts: { workingRoots: 1, workingSubtasks: 1, workingTotal: 2 }
    }
    const hierarchy = buildRunningHierarchy(workingTree, [activeItemCard, childWorkerCard], { locale: 'zh' })
    assert.equal(hierarchy.mainCount, 1)
    assert.equal(hierarchy.subtaskCount, 1)
    assert.equal(hierarchy.groups[0]?.card.id, 'item:301')
    assert.deepEqual(
      hierarchy.groups[0]?.children.map((c) => c.id),
      ['worker-301-a']
    )
  })

  test('shouldShowRetitleSkeleton only masks unreadable placeholders/legacy stamps and never blanks readable instant titles', () => {
    assert.equal(shouldShowRetitleSkeleton(''), true)
    assert.equal(shouldShowRetitleSkeleton('主聊天'), true)
    assert.equal(shouldShowRetitleSkeleton('Home'), true)
    assert.equal(shouldShowRetitleSkeleton('Home Chat'), true)
    assert.equal(shouldShowRetitleSkeleton('未命名对话'), true)
    assert.equal(shouldShowRetitleSkeleton('1211 | 探索 | 看板重构'), true)
    assert.equal(shouldShowRetitleSkeleton('/plan 检查接口'), true)
    assert.equal(shouldShowRetitleSkeleton('qoder'), true)
    assert.equal(shouldShowRetitleSkeleton('qoder-cn'), true)
    assert.equal(shouldShowRetitleSkeleton('qodercli'), true)
    assert.equal(shouldShowRetitleSkeleton('qoder 1a2b3c'), true)
    assert.equal(shouldShowRetitleSkeleton('omp'), true)

    // Readable instant activeTurn titles or polished titles must NEVER be wiped into blank skeletons.
    assert.equal(shouldShowRetitleSkeleton('现在键盘亮了，显示器还是不亮'), false)
    assert.equal(shouldShowRetitleSkeleton('newsiteradar数据来源与复刻'), false)
    assert.equal(shouldShowRetitleSkeleton('排查显示器黑屏问题'), false)

    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    assert.ok(panelSrc.includes('isCardRetitling(card.id) && shouldShowRetitleSkeleton(card.title)'))
    assert.ok(panelSrc.includes('data-action="start-rename"'))
    assert.ok(panelSrc.includes('data-rename-input='))
    assert.ok(cssSrc.includes('.card-title-edit-btn::before'))
    assert.ok(cssSrc.includes('.card-title-input'))
  })
})
