import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ExecutionTree, ReviewCard, TurnHistoryCard } from '../protocol'
import { applyOptimisticBoardMutation } from './optimisticState'
import {
  DEFAULT_DONE_SUB_VIEW,
  DEFAULT_PENDING_SUB_VIEW,
  buildDoneUnifiedList,
  dedupeTurnHistoryCards,
  filterPendingCardsBySubView,
  filterTurnHistoryCards,
  formatDoneTabTooltip,
  isTurnHistorySourceActive,
  normalizeDoneSubView,
  normalizePendingSubView,
  normalizePersistedDoneSubView,
  renderDecisionLinkedSessionBlock,
  renderDoneSubbar,
  renderPendingSubViewEmptyState,
  renderPendingSubbar,
  renderTurnHistoryCard,
  renderTurnHistoryEmptyState,
  resolvePanelTabCounts,
  resolvePendingSubViewFallback,
  sanitizeCachedBoardSnapshot
} from './polymorphicViews'
import {
  buildRunningHierarchy,
  formatWorkingTabTooltip,
  isCardHardInterrupted,
  resolveCardInterruption,
  resolveRunningNodeHealth
} from './runningGrouping'

const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli)\.[a-zA-Z0-9_.]+\b/

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:s-1',
    cardType: 'session',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'board-pro',
    repo: 'orca-review-board',
    paneKey: 'pane-1',
    title: 'Sample Session',
    replyPreview: 'Latest reply preview',
    updatedAt: 1_797_500_000_000,
    reviewSinceAt: 1_797_500_000_000,
    completedAt: null,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    cards: [],
    archivedCards: [],
    turnHistoryCards: [],
    workspaces: [],
    focusedWorkspace: null,
    focusedSessionId: null,
    settings: {
      language: 'zh',
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: 0,
      needsDecision: 0,
      working: 0,
      workingRoots: 0,
      workingSubtasks: 0,
      workingTotal: 0,
      snoozed: 0,
      done: 0,
      turnHistory: 0,
      archived: 0
    },
    revision: 1,
    refreshedAt: 1_797_500_000_000,
    error: null,
    ...overrides
  }
}

describe('Path B Wave 2B UI — 统一计数口径、多态决策卡、硬异常透出与历史旧回合独立视图', () => {
  test('1. 全局「进行中」计数 100% 对齐：未筛选直取 snapshot.counts（working === workingRoots），副标/tooltip 标注子任务数', () => {
    const snap = makeSnapshot({
      cards: [
        makeCard({ id: 'chat:r1', bucket: 'review' }),
        makeCard({ id: 'chat:w1', bucket: 'working', rawState: 'working' }),
        makeCard({ id: 'chat:w1-sub1', bucket: 'working', rawState: 'working' }),
        makeCard({ id: 'chat:w1-sub2', bucket: 'working', rawState: 'working' }),
        makeCard({ id: 'chat:w2', bucket: 'working', rawState: 'working' }),
        makeCard({ id: 'chat:d1', bucket: 'done' })
      ],
      counts: {
        review: 1,
        needsDecision: 0,
        working: 2,
        workingRoots: 2,
        workingSubtasks: 2,
        workingTotal: 4,
        snoozed: 0,
        done: 1,
        turnHistory: 3,
        archived: 1
      }
    })

    // Unfiltered: strictly consumes authoritative `snapshot.counts`, matching bottom status bar 100%.
    const unfilteredCounts = resolvePanelTabCounts(snap, snap.cards, null, false)
    assert.equal(unfilteredCounts.working, snap.counts.working)
    assert.equal(unfilteredCounts.working, snap.counts.workingRoots)
    assert.equal(unfilteredCounts.working, 2, 'must NEVER show flat workingTotal=4 when workingRoots=2')
    assert.equal(unfilteredCounts.done, 1, 'done count NEVER includes turnHistory=3')

    // Tooltip cleanly communicates subtasks when workingSubtasks > 0 in both zh & en.
    const zhTip = formatWorkingTabTooltip(snap.counts, 'zh')
    const enTip = formatWorkingTabTooltip(snap.counts, 'en')
    assert.equal(zhTip, '进行中：2 个主任务（含 2 个子任务）')
    assert.equal(enTip, 'Running: 2 main (+2 subtasks)')
    assert.equal(RAW_KEY_PATTERN.test(zhTip), false)
    assert.equal(RAW_KEY_PATTERN.test(enTip), false)
    assert.equal(formatWorkingTabTooltip({ working: 2, workingRoots: 2, workingSubtasks: 0 }, 'zh'), '')

    // Filtered: reflects filtered working tree root count cleanly.
    const filteredCounts = resolvePanelTabCounts(snap, [snap.cards[1]], { mainCount: 1 }, true)
    assert.equal(filteredCounts.working, 1)
    assert.equal(filteredCounts.review, 0)
  })

  test('2. 多态 DecisionCard.linkedSessionSummary 渲染紧凑附注块与直达入口，且乐观完成/暂缓/归档不吞关联会话卡', () => {
    const decisionCard = makeCard({
      id: 'item:99',
      cardType: 'decision',
      kind: 'item',
      bucket: 'review',
      needsDecision: true,
      isBotChat: true,
      botName: 'AtlasBot',
      workspace: 'AtlasBot',
      title: '确认是否发布 v0.9',
      linkedSessionSummary: {
        sessionId: 'chat:bot-atlas-1',
        title: 'AtlasBot 主对话',
        liveness: 'idle',
        health: { kind: 'quota', sig: 'q1', hard: true, label: '配额不足', detail: 'Quota exhausted' },
        replyPreview: '构建已完成，但后续验证步骤命中配额上限，请确认是否切模型续跑。',
        updatedAt: 1_797_500_000_000,
        hasUnackedHardHealth: true
      }
    })

    for (const locale of ['zh', 'en'] as const) {
      const html = renderDecisionLinkedSessionBlock(decisionCard.linkedSessionSummary, { locale })
      assert.ok(html.includes('decision-linked-session is-alert'))
      assert.ok(html.includes('data-linked-session="chat:bot-atlas-1"'))
      assert.ok(html.includes('data-action="open"'))
      assert.ok(html.includes('data-id="chat:bot-atlas-1"'))
      assert.ok(html.includes('构建已完成'))
      assert.ok(html.includes('⚠'))
      assert.equal(RAW_KEY_PATTERN.test(html), false, `${locale} linked session block leaked raw key`)
    }
    assert.equal(renderDecisionLinkedSessionBlock(null), '')

    // Optimistic complete / snooze / archive on DecisionCard with linkedSessionSummary must unhide the linked session in `review`.
    const snap = makeSnapshot({
      cards: [decisionCard],
      counts: {
        review: 1,
        needsDecision: 1,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 0,
        turnHistory: 0,
        archived: 0
      }
    })

    const afterComplete = applyOptimisticBoardMutation(snap, { type: 'complete', cardId: 'item:99', at: 1_797_500_100_000 })
    const movedDecision = afterComplete.cards.find((c) => c.id === 'item:99')
    const unhiddenSession = afterComplete.cards.find((c) => c.id === 'chat:bot-atlas-1')
    assert.equal(movedDecision?.bucket, 'done')
    assert.equal(movedDecision?.linkedSessionSummary, null)
    assert.ok(unhiddenSession, 'linked session MUST reappear in review when decision is completed optimistically')
    assert.equal(unhiddenSession.cardType, 'session')
    assert.equal(unhiddenSession.bucket, 'review')
    assert.equal(afterComplete.counts.review, 1)
    assert.equal(afterComplete.counts.done, 1)

    const afterSnooze = applyOptimisticBoardMutation(snap, { type: 'snooze', cardId: 'item:99', at: 1_797_500_200_000 })
    assert.equal(afterSnooze.cards.find((c) => c.id === 'item:99')?.bucket, 'snoozed')
    assert.equal(afterSnooze.cards.find((c) => c.id === 'chat:bot-atlas-1')?.bucket, 'review')

    // Never duplicates if linked session already exists in cards (e.g. currently running in working).
    const snapWithExistingSession = makeSnapshot({
      cards: [decisionCard, makeCard({ id: 'chat:bot-atlas-1', bucket: 'working', rawState: 'working' })],
      counts: { ...snap.counts, working: 1, workingRoots: 1, workingTotal: 1 }
    })
    const afterCompleteExisting = applyOptimisticBoardMutation(snapWithExistingSession, {
      type: 'complete',
      cardId: 'item:99',
      at: 1_797_500_300_000
    })
    assert.equal(
      afterCompleteExisting.cards.filter((c) => c.id === 'chat:bot-atlas-1').length,
      1,
      'must not duplicate already-present linked session'
    )
  })

  test('3. working 节点正交健康轴（health.hard === true）显式透出异常红标与接力信息，不被活跃子任务遮盖', () => {
    const hardInterruptedWorkingRoot = makeCard({
      id: 'chat:working-hard-root',
      bucket: 'working',
      rawState: 'working',
      liveness: 'running_bg_tasks',
      health: { kind: 'quota', sig: 'q-hard', hard: true, label: '配额不足', detail: '403 quota exhausted' },
      interruption: undefined
    })
    assert.equal(isCardHardInterrupted(hardInterruptedWorkingRoot), true)
    assert.equal(resolveRunningNodeHealth(hardInterruptedWorkingRoot), 'interrupted')
    const resolved = resolveCardInterruption(hardInterruptedWorkingRoot, 'zh')
    assert.ok(resolved)
    assert.equal(resolved.kind, 'quota')
    assert.equal(resolved.detail, '403 quota exhausted')

    const softWarningWorking = makeCard({
      id: 'chat:working-soft',
      bucket: 'working',
      rawState: 'working',
      liveness: 'running_self',
      health: { kind: 'stalled', sig: 's-soft', hard: false, detail: 'transient stall' }
    })
    assert.equal(isCardHardInterrupted(softWarningWorking), false)
    assert.equal(resolveRunningNodeHealth(softWarningWorking), 'running')
    assert.equal(resolveCardInterruption(softWarningWorking, 'zh'), null)
  })

  test('4. 纯消费 ExecutionTree 绝不因脏 parentSessionId/childSessionIds 二次建树，并保留 interruptedChildRefs 真实桶', () => {
    const rootCard = makeCard({
      id: 'chat:root',
      bucket: 'working',
      rawState: 'done',
      liveness: 'running_bg_tasks',
      // Deliberately polluted parentSessionId pointing to a cycle: pure adapter MUST ignore it!
      parentSessionId: 'chat:child',
      title: 'Root Task'
    })
    const childCard = makeCard({
      id: 'chat:child',
      bucket: 'working',
      rawState: 'working',
      liveness: 'running_self',
      // Deliberately missing parentSessionId: pure adapter MUST still place under root from ExecutionTree!
      parentSessionId: undefined,
      title: 'Child Worker'
    })
    const reviewFailedRefCard = makeCard({
      id: 'chat:failed-ref',
      bucket: 'review',
      rawState: 'done',
      liveness: 'idle',
      health: { kind: 'network', sig: 'net-1', hard: true, detail: 'Connection reset' },
      interruption: { kind: 'network', label: '网络中断', detail: 'Connection reset' },
      title: 'Failed Child Worker'
    })

    const tree: ExecutionTree = {
      roots: ['chat:root'],
      orphanRoots: [],
      nodesById: {
        'chat:root': {
          sessionId: 'chat:root',
          depth: 0,
          parentId: null,
          edgeKind: null,
          attachment: { kind: 'root' },
          childIds: ['chat:child'],
          subtreeStats: { running: 1, blocked: 0, interrupted: 1, total: 2 },
          card: {
            cardType: 'session',
            id: 'chat:root',
            needsDecision: false,
            hasUnackedHardHealth: false,
            session: {
              id: 'chat:root',
              bareId: 'chat:root',
              kind: 'chat',
              origin: 'human',
              title: 'Root Task',
              workspace: 'board-pro',
              agent: 'antigravity',
              isBotChat: false,
              isHomeChat: false,
              isBackfilledBotChat: false,
              isSupervisedWorker: false,
              isDispatchedWorkerPrompt: false,
              hadHumanInteraction: true,
              rawState: 'done',
              updatedAt: 1_797_500_000_000,
              replyHash: '',
              normalizedReplyHash: '',
              activeBgTaskCount: 1,
              ownActiveChildCount: 1,
              liveness: 'running_bg_tasks',
              health: { kind: 'ok' },
              attention: 'acked',
              hiddenInDone: false,
              hasUnackedHardHealth: false,
              hasGenuineNewReply: false,
              workingSinceAt: 1_797_500_000_000,
              reviewSinceAt: null,
              completedAt: null,
              archivedAt: null,
              snooze: null,
              linkedDecisionIds: [],
              parentEdge: null,
              childNodeIds: ['chat:child'],
              subtreeStats: { running: 1, blocked: 0, interrupted: 1, total: 2 },
              depth: 0
            }
          },
          interruptedChildRefs: [
            {
              sessionId: 'chat:failed-ref',
              title: 'Failed Child Worker',
              agent: 'antigravity',
              health: { kind: 'network', sig: 'net-1', hard: true, detail: 'Connection reset' },
              updatedAt: 1_797_500_000_000,
              depth: 1
            }
          ]
        },
        'chat:child': {
          sessionId: 'chat:child',
          depth: 1,
          parentId: 'chat:root',
          edgeKind: 'orchestration_worker',
          attachment: { kind: 'attached_child', parentId: 'chat:root', edgeKind: 'orchestration_worker' },
          childIds: [],
          subtreeStats: { running: 0, blocked: 0, interrupted: 0, total: 0 },
          card: {
            cardType: 'session',
            id: 'chat:child',
            needsDecision: false,
            hasUnackedHardHealth: false,
            session: {
              id: 'chat:child',
              bareId: 'chat:child',
              kind: 'chat',
              origin: 'worker',
              title: 'Child Worker',
              workspace: 'board-pro',
              agent: 'antigravity',
              isBotChat: false,
              isHomeChat: false,
              isBackfilledBotChat: false,
              isSupervisedWorker: true,
              isDispatchedWorkerPrompt: false,
              hadHumanInteraction: false,
              rawState: 'working',
              updatedAt: 1_797_500_000_000,
              replyHash: '',
              normalizedReplyHash: '',
              activeBgTaskCount: 0,
              ownActiveChildCount: 0,
              liveness: 'running_self',
              health: { kind: 'ok' },
              attention: 'acked',
              hiddenInDone: false,
              hasUnackedHardHealth: false,
              hasGenuineNewReply: false,
              workingSinceAt: 1_797_500_000_000,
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

    const summary = buildRunningHierarchy(tree, [rootCard, childCard, reviewFailedRefCard], { locale: 'zh' })
    assert.equal(summary.mainCount, 1)
    assert.equal(summary.subtaskCount, 1)
    assert.equal(summary.totalCount, 2)
    assert.equal(summary.mainCount + summary.subtaskCount, summary.totalCount)
    assert.equal(summary.failedSubtaskCount, 1)
    assert.deepEqual(
      summary.groups[0].children.map((c) => c.id),
      ['chat:failed-ref', 'chat:child']
    )
    assert.equal(summary.groups[0].children[0].bucket, 'review', 'interruptedChildRef MUST keep its real review bucket')
  })

  test('5. 「历史旧回合」独立视图：彻底移出已完成主列表、源会话进行中徽标直达源会话、支持搜索筛选与首帧缓存净化', () => {
    const runningTurn: TurnHistoryCard = {
      cardType: 'turn_history',
      id: 'turn:chat:live-1:fp1',
      turn: {
        id: 'turn:chat:live-1:fp1',
        sessionId: 'chat:live-1',
        turnFingerprint: 'fp1',
        title: '第一轮：拆分领域模型',
        prompt: '先梳理状态机不变量',
        reply: '已完成 12 条不变量规格与单测矩阵。',
        replyHash: 'h1',
        completedAt: 1_797_495_000_000,
        archivedAt: null,
        workspace: 'AtlasBot',
        agent: 'antigravity',
        botName: 'AtlasBot',
        isBotChat: true
      },
      sourceSessionLiveness: 'running_bg_tasks',
      sourceSessionRunning: true
    }

    const idleTurn: TurnHistoryCard = {
      cardType: 'turn_history',
      id: 'turn:chat:idle-2:fp2',
      turn: {
        id: 'turn:chat:idle-2:fp2',
        sessionId: 'chat:idle-2',
        turnFingerprint: 'fp2',
        title: '早期排查日志缓存',
        prompt: '检查 storage 体积上限',
        reply: '确认控制在 120KB 以内。',
        replyHash: 'h2',
        completedAt: 1_797_490_000_000,
        archivedAt: null,
        workspace: 'board-pro',
        agent: 'codex'
      },
      sourceSessionLiveness: 'idle',
      sourceSessionRunning: false
    }

    assert.equal(isTurnHistorySourceActive(runningTurn), true)
    assert.equal(isTurnHistorySourceActive(idleTurn), false)
    assert.equal(DEFAULT_DONE_SUB_VIEW, 'all')
    assert.equal(normalizeDoneSubView('all'), 'all')
    assert.equal(normalizeDoneSubView('done'), 'done')
    assert.equal(normalizeDoneSubView('turn_history'), 'turn_history')
    assert.equal(normalizeDoneSubView('archived'), 'archived')
    assert.equal(normalizeDoneSubView('completed'), 'all')
    assert.equal(normalizeDoneSubView('invalid'), 'all')
    assert.equal(normalizePersistedDoneSubView('done'), 'all', 'legacy persisted default "done" upgrades to "all"')
    assert.equal(normalizePersistedDoneSubView('completed'), 'all', 'legacy persisted "completed" upgrades to "all"')
    assert.equal(normalizePersistedDoneSubView({ version: 2, view: 'done' }), 'done')
    assert.equal(normalizePersistedDoneSubView({ version: 2, view: 'archived' }), 'archived')

    for (const locale of ['zh', 'en'] as const) {
      const subbarHtml = renderDoneSubbar({
        subView: 'turn_history',
        doneCount: 3,
        turnHistoryCount: 2,
        archivedCount: 1,
        locale
      })
      const idxAll = subbarHtml.indexOf('data-view="all"')
      const idxDone = subbarHtml.indexOf('data-view="done"')
      const idxTurn = subbarHtml.indexOf('data-view="turn_history"')
      const idxArch = subbarHtml.indexOf('data-view="archived"')
      assert.ok(idxAll >= 0 && idxAll < idxDone && idxDone < idxTurn && idxTurn < idxArch, '4 sub-views must appear in All -> Done -> Past Turns -> Archived order')
      assert.ok(subbarHtml.includes('data-action="set-done-view" data-view="all" aria-selected="false"'))
      assert.ok(subbarHtml.includes('>5<'), 'All count badge must equal doneCount(3) + turnHistoryCount(2) = 5')
      assert.ok(subbarHtml.includes('data-action="set-done-view" data-view="done" aria-selected="false"'))
      assert.ok(subbarHtml.includes('data-action="set-done-view" data-view="turn_history" aria-selected="true"'))
      assert.ok(subbarHtml.includes('data-action="set-done-view" data-view="archived" aria-selected="false"'))
      assert.equal(RAW_KEY_PATTERN.test(subbarHtml), false)

      const runningHtml = renderTurnHistoryCard(runningTurn, { locale, now: 1_797_500_000_000 })
      assert.ok(runningHtml.includes('is-source-running'))
      assert.ok(runningHtml.includes('data-source-running="1"'))
      assert.ok(
        runningHtml.includes('data-card-open="turn:chat:live-1:fp1"'),
        'clicking a historical turn card body MUST always locate that historical turn even when source session is running'
      )
      assert.ok(
        runningHtml.includes('data-action="open" data-id="chat:live-1"'),
        'running source badge MUST provide a dedicated button to jump directly to the live running session'
      )
      assert.ok(runningHtml.includes('turn-history-bot-badge'))
      // Item #398 Root Cause 1: must keep visible Past badge AND secondary Go to Running pill
      assert.ok(runningHtml.includes(locale === 'zh' ? '>旧回合<' : '>Past<'))
      assert.ok(runningHtml.includes(locale === 'zh' ? '前往进行中 ↗' : 'Go to Running ↗'))
      assert.equal(runningHtml.includes('>查看<'), false, 'must NOT add redundant View button')
      assert.equal(RAW_KEY_PATTERN.test(runningHtml), false)

      const idleHtml = renderTurnHistoryCard(idleTurn, { locale, now: 1_797_500_000_000, isCurrent: true })
      assert.equal(idleHtml.includes('is-source-running'), false)
      assert.ok(idleHtml.includes('is-current'), 'active historical turn card must carry is-current highlight class')
      assert.ok(
        idleHtml.includes('data-card-open="turn:chat:idle-2:fp2"'),
        'idle past turn card clicks through to the historical turn id'
      )
      assert.equal(RAW_KEY_PATTERN.test(idleHtml), false)

      const emptyHtml = renderTurnHistoryEmptyState(locale)
      assert.ok(emptyHtml.includes('data-action="set-done-view" data-view="all"'))
      assert.equal(RAW_KEY_PATTERN.test(emptyHtml), false)
    }

    // Unified "All" list merges pure Done cards + deduplicated non-archived Past Turns by timestamp desc,
    // strictly excluding archived sessions, archived turns, and legacy `isTurnSnapshot` cards.
    const doneNewest = makeCard({ id: 'chat:done-new', bucket: 'done', completedAt: 1_797_498_000_000, updatedAt: 1_797_498_000_000 })
    const doneOlder = makeCard({ id: 'chat:done-old', bucket: 'done', completedAt: 1_797_492_000_000, updatedAt: 1_797_492_000_000 })
    const archivedDone = makeCard({ id: 'chat:done-arch', bucket: 'done', completedAt: 1_797_499_000_000, archivedAt: 1_797_499_500_000 })
    const duplicateRunningTurn: TurnHistoryCard = {
      ...runningTurn,
      id: 'turn:chat:live-1:p:3:altfp',
      turn: { ...runningTurn.turn, id: 'turn:chat:live-1:p:3:altfp', turnFingerprint: 'p:3:altfp' }
    }
    const archivedTurn: TurnHistoryCard = {
      ...idleTurn,
      id: 'turn:chat:arch-turn:fp3',
      turn: { ...idleTurn.turn, id: 'turn:chat:arch-turn:fp3', completedAt: 1_797_499_900_000, archivedAt: 1_797_499_999_000 }
    }

    const unified = buildDoneUnifiedList(
      [doneOlder, doneNewest, archivedDone],
      [idleTurn, runningTurn, duplicateRunningTurn, archivedTurn]
    )
    assert.deepEqual(
      unified.map((item) => item.id),
      ['chat:done-new', 'chat:done-old', 'turn:chat:idle-2:fp2'],
      'All view must interleave done + non-archived idle past turns (filtering out running-source turns per Item #398)'
    )
    assert.deepEqual(
      unified.map((item) => item.kind),
      ['done', 'done', 'turn_history']
    )
    assert.equal(dedupeTurnHistoryCards([runningTurn, duplicateRunningTurn, idleTurn]).length, 2)

    // Top Done tab always preserves authoritative backend total even when 220KiB IPC guard trims tail done cards
    // (backend pagination loads remaining pages seamlessly on scroll).
    const ipcTrimmedSnap = makeSnapshot({
      cards: [doneNewest, doneOlder],
      turnHistoryCards: [runningTurn, duplicateRunningTurn],
      counts: {
        review: 0,
        needsDecision: 0,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 188,
        doneAll: 188,
        turnHistory: 117,
        archived: 12
      }
    })
    const trimmedTabCounts = resolvePanelTabCounts(ipcTrimmedSnap, ipcTrimmedSnap.cards, null, false)
    assert.equal(trimmedTabCounts.done, 188, 'top Done tab restores authoritative total even when IPC budget trims tail')
    assert.equal(formatDoneTabTooltip(ipcTrimmedSnap, false, 'zh'), '')
    assert.equal(formatDoneTabTooltip(ipcTrimmedSnap, false, 'en'), '')
    assert.equal(formatDoneTabTooltip(ipcTrimmedSnap, true, 'zh'), '')

    // Search & workspace filtering on TurnHistoryCard[] (also dedupes & excludes archived turns)
    assert.deepEqual(
      filterTurnHistoryCards([runningTurn, duplicateRunningTurn, idleTurn, archivedTurn], 'storage', '__all__').map((t) => t.id),
      ['turn:chat:idle-2:fp2']
    )
    assert.deepEqual(
      filterTurnHistoryCards([runningTurn, duplicateRunningTurn, idleTurn, archivedTurn], '', 'AtlasBot').map((t) => t.id),
      ['turn:chat:live-1:fp1']
    )

    // First-frame cache sanitization strips legacy `isTurnSnapshot: true` cards so they NEVER leak into `done`.
    const legacyPollutedCache = makeSnapshot({
      cards: [
        makeCard({ id: 'chat:done-real', bucket: 'done', title: 'Real Done Session' }),
        makeCard({ id: 'turn:legacy:1', bucket: 'done', isTurnSnapshot: true, title: 'Legacy Turn Leak' })
      ],
      archivedCards: [
        makeCard({ id: 'chat:arch-1', bucket: 'done', archivedAt: 1_797_400_000_000 }),
        makeCard({ id: 'turn:legacy:arch', bucket: 'done', isTurnSnapshot: true, archivedAt: 1_797_400_000_000 })
      ],
      turnHistoryCards: [runningTurn, idleTurn],
      counts: {
        review: 0,
        needsDecision: 0,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 2,
        turnHistory: 0,
        archived: 2
      }
    })
    const sanitized = sanitizeCachedBoardSnapshot(legacyPollutedCache)!
    assert.deepEqual(
      sanitized.cards.map((c) => c.id),
      ['chat:done-real']
    )
    assert.deepEqual(
      sanitized.archivedCards?.map((c) => c.id),
      ['chat:arch-1']
    )
    assert.equal(sanitized.counts.done, 1)
    assert.equal(sanitized.counts.turnHistory, 2)
    assert.equal(sanitized.counts.archived, 1)
  })

  test('6. CSS 交互细节门禁：已激活切换按钮与静态附注区禁用 cursor: pointer，计数徽章等宽防抖动', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const css = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    const doneSwitchRule = css.match(/\.done-view-switch\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(doneSwitchRule.includes('overflow-x: auto;'), '4-way done subbar must safely avoid wrapping/overflow on narrow sidebars')

    const doneActiveRule = css.match(/\.done-view-btn\.is-active\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(doneActiveRule.includes('cursor: default;'), 'active done sub-view button must use cursor: default')

    const linkedStaticRule = css.match(/\.decision-linked-session\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(linkedStaticRule.includes('cursor: default;'), 'static linked-session container must not use cursor: pointer')

    const tabActiveRule = css.match(/\.tab-btn\.active\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(tabActiveRule.includes('cursor: default;'))

    const runningViewActiveRule = css.match(/\.running-view-btn\.is-active\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(runningViewActiveRule.includes('cursor: default;'))

    const numRule = css.match(/\.subbar-toggle-num\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(numRule.includes('font-variant-numeric: tabular-nums;'))

    // v0.10.1 / v0.10.2 Pending subbar, Snoozed toggle pill, 3-tab HTML & NEW badge CSS invariants
    const panelHtml = readFileSync(path.join(uiDir, 'panel.html'), 'utf8')
    const topTabAttrs = [...panelHtml.matchAll(/class="tab-btn[^"]*"[^>]*data-tab="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(topTabAttrs, ['review', 'working', 'done'], 'top tab bar must have exactly 3 tabs (no snoozed tab)')
    assert.equal(panelHtml.includes('odo-snoozed'), false)

    const pendingSubbarRule = css.match(/\.subbar\.done-subbar\.pending-subbar\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(pendingSubbarRule.includes('flex-wrap: nowrap;'))
    assert.ok(pendingSubbarRule.includes('justify-content: space-between;'))
    assert.ok(css.includes('.pending-mark-all-read-btn {'))
    assert.ok(css.includes('.pending-snoozed-btn {'))
    assert.ok(css.includes('.pending-subbar-right {'))
    const newBadgeRule = css.match(/\.card-unread-new-badge\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(newBadgeRule.includes('height: 18px;'))
    assert.equal(css.includes('border-left: 3px'), false, 'must never add thick left card bars')
  })

  test('7. v0.10.1 / v0.10.2 待处理子栏（左 全部/未读/已读 + 右 全部已读 & ⏸ 暂缓独立视图）计数隔离、过滤与平滑切回不白屏', () => {
    assert.equal(DEFAULT_PENDING_SUB_VIEW, 'all')
    assert.equal(normalizePendingSubView('all'), 'all')
    assert.equal(normalizePendingSubView('unread'), 'unread')
    assert.equal(normalizePendingSubView('read'), 'read')
    assert.equal(normalizePendingSubView('snoozed'), 'snoozed')
    assert.equal(normalizePendingSubView('invalid'), 'all')

    const cards = [
      makeCard({ id: 'item:1', cardType: 'decision', kind: 'item', bucket: 'review', needsDecision: true, attention: 'unread', reviewReadState: 'unread' }),
      makeCard({ id: 'chat:u1', bucket: 'review', attention: 'unread', reviewReadState: 'unread' }),
      makeCard({ id: 'chat:r1', bucket: 'review', attention: 'read', reviewReadState: 'read' }),
      makeCard({ id: 'chat:u2', bucket: 'review', attention: 'unread', reviewReadState: 'unread' }),
      makeCard({ id: 'chat:s1', bucket: 'snoozed', attention: 'unread', reviewReadState: 'unread' })
    ]

    assert.deepEqual(
      filterPendingCardsBySubView(cards, 'all').map((c) => c.id),
      ['item:1', 'chat:u1', 'chat:r1', 'chat:u2'],
      'default All view keeps exact mixed order and NEVER mixes snoozed cards'
    )
    assert.deepEqual(
      filterPendingCardsBySubView(cards, 'unread').map((c) => c.id),
      ['item:1', 'chat:u1', 'chat:u2'],
      'Unread view NEVER mixes snoozed cards'
    )
    assert.deepEqual(
      filterPendingCardsBySubView(cards, 'read').map((c) => c.id),
      ['chat:r1'],
      'Read view NEVER mixes snoozed cards'
    )
    assert.deepEqual(
      filterPendingCardsBySubView(cards, 'snoozed').map((c) => c.id),
      ['chat:s1'],
      'Snoozed sub-view isolates snoozed cards cleanly'
    )

    // Snoozed sub-view NEVER auto-bounces back to All even when empty
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'snoozed', prevVisibleCount: 1, unreadCount: 2, readCount: 1 }),
      'snoozed',
      'clearing last snoozed card while viewing snoozed stays in snoozed sub-view'
    )

    // Smooth fallback ONLY when active sub-filter drops live >0 -> 0 while other half is non-empty:
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'unread', prevVisibleCount: 1, unreadCount: 0, readCount: 2 }),
      'all',
      'clearing last unread while read-pending remains smoothly falls back to All'
    )
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'unread', prevVisibleCount: null, unreadCount: 0, readCount: 2 }),
      'unread',
      'manually clicking into empty Unread sub-filter must NOT bounce away'
    )
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'unread', prevVisibleCount: 0, unreadCount: 0, readCount: 2 }),
      'unread',
      'staying in empty Unread sub-filter must NOT bounce away'
    )
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'read', prevVisibleCount: 1, unreadCount: 2, readCount: 0 }),
      'all',
      'clearing last read-pending while unread remains smoothly falls back to All'
    )
    assert.equal(
      resolvePendingSubViewFallback({ subView: 'read', prevVisibleCount: null, unreadCount: 2, readCount: 0 }),
      'read',
      'manually clicking into empty Read sub-filter must NOT bounce away'
    )

    for (const locale of ['zh', 'en'] as const) {
      const htmlWithMarkAll = renderPendingSubbar({
        subView: 'all',
        totalCount: 4,
        unreadCount: 3,
        readCount: 1,
        snoozedCount: 3,
        markableUnreadCount: 2,
        locale
      })
      const idxAll = htmlWithMarkAll.indexOf('data-view="all"')
      const idxUnread = htmlWithMarkAll.indexOf('data-view="unread"')
      const idxRead = htmlWithMarkAll.indexOf('data-view="read"')
      const idxMarkAll = htmlWithMarkAll.indexOf('data-action="mark-all-read"')
      const idxSnoozed = htmlWithMarkAll.indexOf('data-action="toggle-pending-snoozed"')
      assert.ok(idxAll >= 0 && idxAll < idxUnread && idxUnread < idxRead && idxRead < idxMarkAll && idxMarkAll < idxSnoozed)
      assert.ok(htmlWithMarkAll.includes('data-action="set-pending-view" data-view="all" aria-selected="true"'))
      assert.ok(htmlWithMarkAll.includes('data-action="toggle-pending-snoozed" data-view="snoozed" aria-pressed="false"'))
      assert.ok(htmlWithMarkAll.includes(locale === 'zh' ? '已读待操作' : 'Read pending'))
      assert.ok(htmlWithMarkAll.includes(locale === 'zh' ? '暂缓' : 'Snoozed'))
      assert.equal(RAW_KEY_PATTERN.test(htmlWithMarkAll), false)

      const htmlSnoozedActive = renderPendingSubbar({
        subView: 'snoozed',
        totalCount: 4,
        unreadCount: 3,
        readCount: 1,
        snoozedCount: 3,
        markableUnreadCount: 2,
        locale
      })
      assert.ok(htmlSnoozedActive.includes('data-action="set-pending-view" data-view="all" aria-selected="false"'))
      assert.ok(htmlSnoozedActive.includes('data-action="set-pending-view" data-view="unread" aria-selected="false"'))
      assert.ok(htmlSnoozedActive.includes('data-action="set-pending-view" data-view="read" aria-selected="false"'))
      assert.ok(htmlSnoozedActive.includes('class="pending-snoozed-btn is-active"'))
      assert.ok(htmlSnoozedActive.includes('aria-pressed="true"'))
      assert.equal(htmlSnoozedActive.includes('data-action="mark-all-read"'), false, 'Mark all read must hide inside Snoozed sub-view')
      assert.equal(RAW_KEY_PATTERN.test(htmlSnoozedActive), false)

      const htmlWithoutMarkAll = renderPendingSubbar({
        subView: 'all',
        totalCount: 2,
        unreadCount: 1,
        readCount: 1,
        snoozedCount: 0,
        markableUnreadCount: 0,
        locale
      })
      assert.equal(htmlWithoutMarkAll.includes('data-action="mark-all-read"'), false)
      assert.ok(htmlWithoutMarkAll.includes('class="pending-snoozed-btn is-muted"'))

      for (const emptyView of ['unread', 'read', 'snoozed'] as const) {
        const emptyHtml = renderPendingSubViewEmptyState(emptyView, locale)
        assert.ok(emptyHtml.includes('data-action="set-pending-view" data-view="all"'))
        assert.equal(RAW_KEY_PATTERN.test(emptyHtml), false)
      }

      // Sticky batch-handoff pill shows in active pending views and hides in snoozed view.
      const htmlWithBatch = renderPendingSubbar({
        subView: 'all',
        totalCount: 4,
        unreadCount: 3,
        readCount: 1,
        batchActionHtml: '<button data-action="batch-relay-open">Batch (2)</button>',
        locale
      })
      assert.ok(htmlWithBatch.includes('pending-batch-bar is-sticky'))
      assert.ok(htmlWithBatch.includes('data-action="batch-relay-open"'))
      const htmlSnoozedBatch = renderPendingSubbar({
        subView: 'snoozed',
        totalCount: 4,
        unreadCount: 3,
        readCount: 1,
        batchActionHtml: '<button data-action="batch-relay-open">Batch (2)</button>',
        locale
      })
      assert.equal(htmlSnoozedBatch.includes('data-action="batch-relay-open"'), false)
    }
  })

  test('10. v0.10.14 DecisionCard linked pure follow-up reply renders live breathing indicator and prompt preview in en & zh', () => {
    const now = 1_797_540_030_000
    for (const locale of ['en', 'zh'] as const) {
      const html = renderDecisionLinkedSessionBlock(
        {
          sessionId: 'chat:dec-live',
          title: '发版确认',
          liveness: 'running_self',
          health: { kind: 'ok' },
          promptPreview: '/in-your-own-words 解释一下差异',
          workingSinceAt: now - 27_000,
          updatedAt: now,
          hasUnackedHardHealth: false
        },
        { locale, now }
      )
      assert.ok(html.includes('decision-linked-session is-replying'))
      assert.ok(html.includes('data-linked-replying="1"'))
      assert.ok(html.includes('decision-linked-dot is-replying'))
      assert.ok(html.includes(`data-live-since="${now - 27_000}"`))
      assert.ok(html.includes('/in-your-own-words'))
      assert.ok(html.includes(locale === 'zh' ? '回复中' : 'Replying'))
      assert.equal(RAW_KEY_PATTERN.test(html), false)
    }
  })
})
