import { existsSync, readFileSync } from 'node:fs'
import { assert, describe, test } from 'orca/testing'
import {
  collectedFactsToRawWorldSnapshot,
  createEmptyCarryState,
  emptyLedgerV3,
  emptyTurnHistoryV3,
  migrateV2ToV3,
  type EngineCarryState,
  type UserIntentLedger
} from './domain/index'
import {
  buildCollectedWorldFacts,
  type BuildCollectedWorldFactsInput,
  type CollectedWorldFacts
} from './orcaCli'
import { buildBatchRelayPlan } from './batchRelay'
import type { LiveSession, NeedsYouItem, NeedsYouReplyRoute, ResumeHandoffInfo } from './protocol'
import {
  archiveDecisionIntent,
  archiveHistoricalTurn,
  archiveSessionIntent,
  clearNonBlockingIntents,
  completeDecisionIntent,
  completeSessionIntent,
  deriveBoardState,
  hashText,
  isHandoffActiveForSession,
  isSameAckedInterruption,
  markNonBlockingReadIntents,
  markSessionReadIntent,
  markSessionUnreadIntent,
  normalizeLedgerV3,
  normalizeReplyHash,
  parseHiddenWorkspaces,
  projectBoardSnapshotData,
  renameHistoricalTurn,
  reopenDecisionIntent,
  reopenSessionIntent,
  resolveSessionCardDisplayTitle,
  snoozeDecisionIntent,
  unarchiveDecisionIntent,
  unarchiveHistoricalTurn,
  unarchiveSessionIntent,
  undoClearIntents
} from './state'

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'pane-1',
    title: '登录鉴权中间件重构',
    lastAssistantMessage: '方案已写完，请审查。',
    updatedAt: 1000,
    ...overrides
  }
}

function makeItem(overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    id: 'item:42',
    number: 42,
    uid: 'uid-42',
    title: '确认是否切换生产配置',
    botName: 'CoordBot',
    chatId: 'chat:bot-main',
    chatTitle: '主聊天',
    questions: [{ prompt: '是否现在切换？', options: [{ label: '切换' }, { label: '暂缓' }] }],
    updatedAt: 2000,
    version: 1,
    ...overrides
  }
}

function deriveAndProject(
  sessions: LiveSession[],
  ledger: UserIntentLedger,
  carry: EngineCarryState,
  opts: {
    now: number
    needsYouItems?: NeedsYouItem[]
    hiddenWorkspaces?: string[]
    partialSnapshot?: boolean
    pendingReplyAtById?: Map<string, number>
    seedExistingOnBootstrap?: boolean
    turnHistory?: ReturnType<typeof emptyTurnHistoryV3>['turns']
    itemReplyRoutes?: ReadonlyMap<string, NeedsYouReplyRoute>
    handoffs?: Readonly<Record<string, ResumeHandoffInfo>>
    extraFacts?: Partial<Pick<BuildCollectedWorldFactsInput, 'activeDockWorkers' | 'dockDelegations' | 'pendingBotAsks' | 'botItemChatStates'>>
  }
) {
  const facts = buildCollectedWorldFacts({
    capturedAt: opts.now,
    partialSnapshot: Boolean(opts.partialSnapshot),
    sessions,
    needsYouItems: opts.needsYouItems ?? [],
    ...opts.extraFacts
  })
  const world = collectedFactsToRawWorldSnapshot(facts, {
    needsYouItems: opts.needsYouItems ?? [],
    liveSessions: sessions,
    pendingReplyAtById: opts.pendingReplyAtById,
    capturedAt: opts.now
  })
  const derived = deriveBoardState(world, ledger, carry, {
    now: opts.now,
    turnHistory: opts.turnHistory,
    seedExistingOnBootstrap: opts.seedExistingOnBootstrap
  })
  const projected = projectBoardSnapshotData(derived.model, {
    hiddenWorkspaces: opts.hiddenWorkspaces ?? [],
    itemReplyRoutes: opts.itemReplyRoutes,
    handoffs: opts.handoffs
  })
  return { derived, projected }
}

describe('Path B SSOT state bridge, polymorphic cards & Storage v3 projection', () => {
  test('first run seeds idle sessions into done while keeping working and waiting active', () => {
    const now = 5_000
    const { derived, projected } = deriveAndProject(
      [
        session({ id: 'idle-1', rawState: 'done', updatedAt: 1000 }),
        session({ id: 'work-1', rawState: 'working', updatedAt: 2000 }),
        session({ id: 'wait-1', rawState: 'waiting', updatedAt: 3000 })
      ],
      emptyLedgerV3(false),
      createEmptyCarryState(),
      { now, seedExistingOnBootstrap: true }
    )
    assert.equal(derived.ledgerDirty, true)
    assert.equal(derived.ledger.bootstrapped, true)
    assert.equal(projected.cards.find((c) => c.id === 'idle-1')?.bucket, 'done')
    assert.equal(projected.cards.find((c) => c.id === 'work-1')?.bucket, 'working')
    assert.equal(projected.cards.find((c) => c.id === 'wait-1')?.bucket, 'review')
    assert.equal(projected.cards.find((c) => c.id === 'wait-1')?.needsDecision, true)
    assert.equal(projected.counts.review, 1)
    assert.equal(projected.counts.needsDecision, 1)
    assert.equal(projected.counts.working, 1)
    assert.equal(projected.counts.workingRoots, 1)
    assert.equal(projected.counts.workingSubtasks, 0)
    assert.equal(projected.counts.workingTotal, 1)
    assert.equal(projected.counts.done, 1)
  })

  test('working -> done enters persistent review and stays there across refreshes until completed', () => {
    let ledger = emptyLedgerV3(true)
    let carry = createEmptyCarryState()
    const sWork = session({ id: 's-flow', rawState: 'working', lastAssistantMessage: '', updatedAt: 1000 })
    const step1 = deriveAndProject([sWork], ledger, carry, { now: 1000 })
    assert.equal(step1.projected.cards.find((c) => c.id === 's-flow')?.bucket, 'working')
    carry = step1.derived.carryState

    const sDone = session({ id: 's-flow', rawState: 'done', lastAssistantMessage: '已完成方案，请审阅。', updatedAt: 2000 })
    const step2 = deriveAndProject([sDone], ledger, carry, { now: 2000 })
    assert.equal(step2.projected.cards.find((c) => c.id === 's-flow')?.bucket, 'review')
    assert.equal(step2.derived.newlyInReview.length, 1)
    carry = step2.derived.carryState

    const step3 = deriveAndProject([sDone], ledger, carry, { now: 9000 })
    assert.equal(step3.projected.cards.find((c) => c.id === 's-flow')?.bucket, 'review')
    assert.equal(step3.derived.newlyInReview.length, 0)

    ledger = completeSessionIntent(
      ledger,
      { id: sDone.id, reply: sDone.lastAssistantMessage, updatedAt: sDone.updatedAt },
      10_000
    )
    const step4 = deriveAndProject([sDone], ledger, step3.derived.carryState, { now: 10_000 })
    assert.equal(step4.projected.cards.find((c) => c.id === 's-flow')?.bucket, 'done')

    // Reopen brings card back to review without clearing monotonic ackCursor
    ledger = reopenSessionIntent(ledger, sDone.id, 11_000)
    assert.ok(ledger.sessionIntents[sDone.id].ackCursor)
    const step5 = deriveAndProject([sDone], ledger, step4.derived.carryState, { now: 11_000 })
    assert.equal(step5.projected.cards.find((c) => c.id === 's-flow')?.bucket, 'review')
  })

  test('collectedFactsToRawWorldSnapshot faithfully forwards partialSnapshot, activeBgTaskCount, and crossBotEdges metadata', () => {
    const facts: CollectedWorldFacts = {
      capturedAt: 50_000,
      partialSnapshot: true,
      rawSessions: [
        {
          id: 'bot-a',
          rawId: 'chat:bot-a',
          kind: 'chat',
          agent: 'antigravity',
          worktreeId: 'wt-a',
          workspace: 'CoordBot',
          repo: 'Bots',
          paneKey: 'pane-a',
          title: '主聊天',
          botName: 'CoordBot',
          activeBgTaskCount: 2,
          activeBgTaskLabels: ['run tests', 'build'],
          ownActiveChildCount: 0,
          isTidyUp: false,
          isHomeChat: true,
          isBotChat: true,
          isBackfilledBotChat: false,
          isSupervisedWorker: false,
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: true,
          rawState: 'done',
          stateStartedAt: 40_000,
          updatedAt: 45_000,
          prompt: '帮我协调发布',
          reply: '正在后台跑测试',
          replyHash: 'h1',
          normalizedReplyHash: 'nh1',
          turnFingerprint: 'p:fp1',
          turnCompleted: false,
          interruption: null,
          origin: 'bot_home'
        },
        {
          id: 'bot-b',
          rawId: 'chat:bot-b',
          kind: 'chat',
          agent: 'codex',
          worktreeId: 'wt-b',
          workspace: 'TraceBot',
          repo: 'Bots',
          paneKey: 'pane-b',
          title: '主聊天',
          botName: 'TraceBot',
          activeBgTaskCount: 0,
          activeBgTaskLabels: [],
          ownActiveChildCount: 0,
          isTidyUp: false,
          isHomeChat: true,
          isBotChat: true,
          isBackfilledBotChat: false,
          isSupervisedWorker: false,
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: false,
          rawState: 'done',
          stateStartedAt: null,
          updatedAt: 44_000,
          prompt: '',
          reply: '已核查完成',
          replyHash: 'h2',
          normalizedReplyHash: 'nh2',
          turnFingerprint: 'p:fp2',
          turnCompleted: true,
          interruption: null,
          origin: 'bot_home'
        }
      ],
      processEdges: [],
      orchestrationEdges: [],
      crossBotEdges: [
        {
          id: 'cb-1',
          sourceSessionId: 'bot-a',
          targetSessionId: 'bot-b',
          purpose: 'question',
          rootKey: 'root-1',
          depth: 1,
          answersRequest: 'req-0',
          hasReply: true,
          repliedAt: 44_500,
          endedAt: 44_500,
          createdAt: 41_000,
          lastAt: 44_500
        }
      ],
      needsYouItems: [makeItem({ chatId: 'chat:bot-a' })],
      waitingExternalSessionIds: ['bot-a']
    }

    const rawWorld = collectedFactsToRawWorldSnapshot(facts)
    assert.equal(rawWorld.partialSnapshot, true)
    assert.equal(rawWorld.rawSessions[0].id, 'chat:bot-a')
    assert.equal(rawWorld.rawSessions[0].activeBgTaskCount, 2)
    assert.equal(rawWorld.crossBotEdges.length, 1)
    assert.equal(rawWorld.crossBotEdges[0].rootKey, 'root-1')
    assert.equal(rawWorld.crossBotEdges[0].depth, 1)
    assert.equal(rawWorld.crossBotEdges[0].answersRequest, 'req-0')
    assert.equal(rawWorld.crossBotEdges[0].hasReply, true)
    assert.equal(rawWorld.crossBotEdges[0].repliedAt, 44_500)
    assert.equal(rawWorld.crossBotEdges[0].endedAt, 44_500)
    assert.deepEqual(rawWorld.waitingExternalSessionIds, ['bot-a'])

    // End-to-end derivation: CoordBot has activeBgTaskCount=2 -> running_bg_tasks, while its unread decision stays in review!
    const derived = deriveBoardState(rawWorld, emptyLedgerV3(true), createEmptyCarryState(), { now: 50_000 })
    const projected = projectBoardSnapshotData(derived.model, { hiddenWorkspaces: [] })
    assert.equal(projected.cards.find((c) => c.id === 'chat:bot-a')?.bucket, 'working')
    assert.equal(projected.cards.find((c) => c.id === 'chat:bot-a')?.liveness, 'running_bg_tasks')
    assert.equal(projected.cards.find((c) => c.id === 'item:42')?.bucket, 'review')
    assert.equal(projected.cards.find((c) => c.id === 'item:42')?.cardType, 'decision')
  })

  test('workingTree & unified counts strictly satisfy workingRoots + workingSubtasks === workingTotal', () => {
    const now = 20_000
    const parent = session({ id: 'coord', rawState: 'working', updatedAt: now - 3000 })
    const child1 = session({
      id: 'w1',
      rawState: 'working',
      parentSessionId: 'coord',
      isSupervisedWorker: true,
      hasLiveParent: true,
      updatedAt: now - 2000
    })
    const child2 = session({
      id: 'w2',
      rawState: 'working',
      parentSessionId: 'coord',
      isSupervisedWorker: true,
      hasLiveParent: true,
      updatedAt: now - 1000
    })
    const solo = session({ id: 'solo', rawState: 'working', updatedAt: now })

    const { projected } = deriveAndProject([parent, child1, child2, solo], emptyLedgerV3(true), createEmptyCarryState(), {
      now,
      extraFacts: {
        activeDockWorkers: [
          { sourceSessionId: 'coord', childSessionId: 'w1', dispatchId: 'ctx_w1', state: 'running', changedAt: now - 2000 },
          { sourceSessionId: 'coord', childSessionId: 'w2', dispatchId: 'ctx_w2', state: 'running', changedAt: now - 1000 }
        ]
      }
    })

    assert.equal(projected.counts.workingRoots, 2)
    assert.equal(projected.counts.workingSubtasks, 2)
    assert.equal(projected.counts.workingTotal, 4)
    assert.equal(projected.counts.working, 2, 'counts.working aligns with workingRoots')
    assert.equal(
      projected.counts.workingRoots + projected.counts.workingSubtasks,
      projected.counts.workingTotal
    )
    assert.deepEqual(projected.workingTree.roots.sort(), ['coord', 'solo'])
    assert.deepEqual(projected.workingTree.nodesById['coord'].childIds.sort(), ['w1', 'w2'])
    // Parent appears before children in projected working cards.
    const workingIds = projected.cards.filter((c) => c.bucket === 'working').map((c) => c.id)
    assert.ok(workingIds.indexOf('coord') < workingIds.indexOf('w1'))
    assert.ok(workingIds.indexOf('coord') < workingIds.indexOf('w2'))
  })

  test('hiddenWorkspaces filters both cards and workingTree counts consistently', () => {
    const now = 20_000
    const hidden = parseHiddenWorkspaces('归档项目，其他')
    const { projected } = deriveAndProject(
      [
        session({ id: 'keep-rev', workspace: '核心产品', rawState: 'done', updatedAt: 1000 }),
        session({ id: 'keep-work', workspace: '核心产品', rawState: 'working', updatedAt: 2000 }),
        session({ id: 'hide-rev', workspace: '归档项目', rawState: 'done', updatedAt: 3000 }),
        session({ id: 'hide-work', workspace: '其他', rawState: 'working', updatedAt: 4000 })
      ],
      emptyLedgerV3(true),
      createEmptyCarryState(),
      { now, hiddenWorkspaces: hidden }
    )
    assert.deepEqual(
      projected.cards.map((c) => c.id).sort(),
      ['keep-rev', 'keep-work']
    )
    assert.equal(projected.counts.review, 1)
    assert.equal(projected.counts.working, 1)
    assert.equal(projected.counts.workingRoots, 1)
    assert.equal(projected.counts.workingTotal, 1)
    assert.deepEqual(projected.workingTree.roots, ['keep-work'])
  })

  test('turnHistoryCards are strictly isolated from done cards and enriched with live sourceSessionRunning', () => {
    let ledger = emptyLedgerV3(true)
    let carry = createEmptyCarryState()
    let turns = emptyTurnHistoryV3().turns

    // Turn 1 completes
    const t1 = session({
      id: 'chat:multi',
      rawState: 'done',
      prompt: '请帮我优化数据库索引',
      lastAssistantMessage: '第一轮：已完成索引优化。',
      updatedAt: 10_000
    })
    const s1 = deriveAndProject([t1], ledger, carry, { now: 10_000, turnHistory: turns })
    carry = s1.derived.carryState
    turns = s1.derived.turnHistory

    // Turn 2 starts and runs -> Turn 1 is captured into independent `turnHistoryCards` (NEVER into `done` cards!)
    const t2 = session({
      id: 'chat:multi',
      rawState: 'working',
      prompt: '接着帮我补单元测试',
      lastAssistantMessage: '',
      updatedAt: 20_000
    })
    const s2 = deriveAndProject([t2], ledger, carry, { now: 20_000, turnHistory: turns })
    assert.equal(s2.derived.turnHistoryDirty, true)
    assert.equal(s2.projected.turnHistoryCards.length, 1)
    assert.equal(s2.projected.turnHistoryCards[0].cardType, 'turn_history')
    assert.equal(s2.projected.turnHistoryCards[0].sourceSessionRunning, true)
    assert.equal(s2.projected.turnHistoryCards[0].sourceSessionLiveness, 'running_self')
    // Strictly ZERO `isTurnSnapshot` / `turn_history` cards in `cards` or `counts.done`!
    assert.equal(s2.projected.counts.done, 0)
    assert.equal(s2.projected.counts.turnHistory, 1)
    assert.ok(s2.projected.cards.every((c) => c.cardType === 'session' || c.cardType === 'decision'))
    assert.ok(s2.projected.cards.every((c) => !c.isTurnSnapshot))

    // Rename & archive historical turn independently in TurnHistoryStoreV3
    const turnId = s2.projected.turnHistoryCards[0].id
    const renamed = renameHistoricalTurn({ version: 3, turns: s2.derived.turnHistory }, turnId, '数据库索引优化汇总')
    assert.equal(renamed.found, true)
    assert.equal(renamed.store.turns[0].title, '数据库索引优化汇总')
    const archived = archiveHistoricalTurn(renamed.store, turnId, 25_000)
    assert.equal(archived.store.turns[0].archivedAt, 25_000)
    const unarchived = unarchiveHistoricalTurn(archived.store, turnId)
    assert.equal(unarchived.store.turns[0].archivedAt, null)
  })

  test('Needs-you decision lifecycle (snooze/done/reopen/archive/unarchive) and non-destructive linkedSessionSummary collapse', () => {
    const item = makeItem({ id: 'item:99', chatId: 'chat:bot-main', version: 1, updatedAt: 5000 })
    const linked = session({
      id: 'chat:bot-main',
      isBotChat: true,
      botName: 'CoordBot',
      rawState: 'done',
      lastAssistantMessage: '我已经准备好方案，等待你拍板。',
      updatedAt: 5000
    })

    let ledger = emptyLedgerV3(true)
    const step1 = deriveAndProject([linked], ledger, createEmptyCarryState(), {
      now: 6000,
      needsYouItems: [item]
    })
    // Unread decision visually attaches unread linked session summary (avoiding duplicate review cards),
    // WITHOUT deleting or mutating the underlying SessionEntity!
    const decCard = step1.projected.cards.find((c) => c.id === 'item:99')!
    assert.equal(decCard.cardType, 'decision')
    assert.equal(decCard.bucket, 'review')
    assert.equal(decCard.linkedSessionSummary?.sessionId, 'chat:bot-main')
    assert.equal(step1.derived.model.sessionsById['chat:bot-main'].attention, 'unread')

    // Once decision is snoozed, the unread linked session automatically reappears in review (never swallowed)!
    ledger = snoozeDecisionIntent(ledger, item, 'until_new_reply', 7000)
    const step2 = deriveAndProject([linked], ledger, step1.derived.carryState, {
      now: 7000,
      needsYouItems: [item]
    })
    assert.equal(step2.projected.cards.find((c) => c.id === 'item:99')?.bucket, 'snoozed')
    assert.equal(step2.projected.cards.find((c) => c.id === 'chat:bot-main')?.bucket, 'review')

    // Mark decision done -> archive -> unarchive -> reopen
    ledger = completeDecisionIntent(ledger, item, 8000)
    ledger = archiveDecisionIntent(ledger, item, 9000)
    const step3 = deriveAndProject([linked], ledger, step2.derived.carryState, {
      now: 9000,
      needsYouItems: [item]
    })
    assert.equal(step3.projected.archivedCards.find((c) => c.id === 'item:99')?.id, 'item:99')
    assert.equal(step3.projected.counts.archived, 1)

    ledger = unarchiveDecisionIntent(ledger, item.id, 10_000)
    const step4 = deriveAndProject([linked], ledger, step3.derived.carryState, {
      now: 10_000,
      needsYouItems: [item]
    })
    assert.equal(step4.projected.cards.find((c) => c.id === 'item:99')?.bucket, 'done')

    ledger = reopenDecisionIntent(ledger, item.id)
    const step5 = deriveAndProject([linked], ledger, step4.derived.carryState, {
      now: 11_000,
      needsYouItems: [item]
    })
    assert.equal(step5.projected.cards.find((c) => c.id === 'item:99')?.bucket, 'review')
  })

  test('archiveSessionIntent / unarchiveSessionIntent & clearNonBlockingIntents + undoClearIntents', () => {
    const s1 = session({ id: 's-1', updatedAt: 1000 })
    const s2 = session({ id: 's-2', rawState: 'waiting', updatedAt: 2000 })
    const step0 = deriveAndProject([s1, s2], emptyLedgerV3(true), createEmptyCarryState(), { now: 3000 })

    const cleared = clearNonBlockingIntents(step0.derived.ledger, step0.derived.model, ['s-1', 's-2'], 4000)
    assert.deepEqual(cleared.clearedIds, ['s-1'])
    assert.deepEqual(cleared.skippedDecisionIds, ['s-2'])

    let ledger = archiveSessionIntent(
      cleared.ledger,
      { id: s1.id, reply: s1.lastAssistantMessage, updatedAt: s1.updatedAt },
      5000
    )
    const stepArch = deriveAndProject([s1, s2], ledger, step0.derived.carryState, { now: 5000 })
    assert.equal(stepArch.projected.archivedCards.find((c) => c.id === 's-1')?.id, 's-1')

    ledger = unarchiveSessionIntent(ledger, s1.id, 6000)
    const stepUnarch = deriveAndProject([s1, s2], ledger, stepArch.derived.carryState, { now: 6000 })
    assert.equal(stepUnarch.projected.cards.find((c) => c.id === 's-1')?.bucket, 'done')

    const undone = undoClearIntents(cleared.ledger, cleared.previousIntents)
    const stepUndo = deriveAndProject([s1, s2], undone, step0.derived.carryState, { now: 7000 })
    assert.equal(stepUndo.projected.cards.find((c) => c.id === 's-1')?.bucket, 'review')
  })

  test('isSameAckedInterruption prevents legacy failed-403 cards from resurrecting as quota', () => {
    assert.equal(isSameAckedInterruption('failed|1000|h1', 'quota|1000|h1'), true)
    assert.equal(isSameAckedInterruption('quota|1000|h1', 'quota|1000|h1'), true)
    assert.equal(isSameAckedInterruption('failed|1000|h1', 'quota|2000|h2'), false)
  })

  test('resolveSessionCardDisplayTitle honors manual lock, AI title, and Home Chat generic fallback', () => {
    const s = {
      title: 'Home',
      workspace: 'CoordBot',
      isHomeChat: true,
      botName: 'CoordBot',
      turnFingerprint: 'p:fp1'
    }
    assert.equal(
      resolveSessionCardDisplayTitle(s, {
        title: '人工锁定标题',
        turnCount: 1,
        updatedAt: 1000,
        settled: true,
        manual: true,
        manualTurnFingerprint: 'p:fp1'
      }),
      '人工锁定标题'
    )
    assert.equal(
      resolveSessionCardDisplayTitle(s, {
        title: 'AI 提炼标题',
        turnCount: 1,
        updatedAt: 1000,
        settled: true,
        turnFingerprint: 'p:fp1'
      }),
      'AI 提炼标题'
    )
  })

  test('read-only real storage.json v2 -> v3 migration stress check (zero mutation, zero intent loss)', () => {
    const prodPath = process.env.BOARD_PRO_STORAGE_STRESS_PATH
    if (!prodPath || !existsSync(prodPath)) return
    const raw = JSON.parse(readFileSync(prodPath, 'utf8')) as Record<string, unknown>
    const v2 = raw['triage-store-v2'] as
      | {
          records?: Record<string, Record<string, unknown>>
          itemTriage?: Record<string, Record<string, unknown>>
        }
      | undefined
    const viewCache = raw['board-view-cache-v1']
    if (!v2) return

    const res = migrateV2ToV3(v2, viewCache, { now: Date.now() })
    assert.ok(res.stats.sourceV2Bytes > 0)
    assert.ok(res.stats.ledgerBytes < res.stats.sourceV2Bytes, 'v3 ledger must be strictly leaner than v2')
    assert.equal(res.ledger.version, 3)
    assert.equal(res.turnHistory.version, 3)

    // Verify zero user intent loss: every snooze, ackCursor, archivedAt, and itemTriage is preserved!
    for (const [id, rec] of Object.entries(v2.records ?? {})) {
      const hasIntent = Boolean(
        rec.ackCursor || rec.completedReplyHash || rec.snooze || rec.manualReopenAt != null || rec.ackedInterruptionSig || rec.archivedAt != null || rec.bucket === 'done'
      )
      if (!hasIntent) continue
      const migrated = res.ledger.sessionIntents[id]
      assert.ok(migrated, `intent for ${id} must be preserved in triage-ledger-v3`)
      if (rec.snooze) assert.ok(migrated.snooze, `snooze for ${id} must be preserved`)
      if (rec.archivedAt != null) assert.equal(migrated.archivedAt, rec.archivedAt)
    }
    for (const id of Object.keys(v2.itemTriage ?? {})) {
      assert.ok(res.ledger.decisionIntents[id], `decision intent ${id} must be preserved`)
    }
  })

  test('Item #397 Pending Tab bridge: normalizeLedgerV3, markRead/markAllRead + undo, newlyInReview on read->unread, and snapshot counts/workspaces', () => {
    const s1 = session({ id: 'sess-1', title: '任务 1', lastAssistantMessage: '首轮回复 A', updatedAt: 2000 })
    const s2 = session({ id: 'sess-2', title: '任务 2', lastAssistantMessage: '首轮回复 B', updatedAt: 2100 })
    const sBlocked = session({ id: 'sess-block', title: '待批准', rawState: 'waiting', lastAssistantMessage: '请确认？', updatedAt: 2200 })

    const step0 = deriveAndProject([s1, s2, sBlocked], emptyLedgerV3(true), createEmptyCarryState(), { now: 2500 })
    assert.equal(step0.projected.counts.review, 3)
    assert.equal(step0.projected.counts.reviewUnread, 3)
    assert.equal(step0.projected.counts.reviewRead, 0)
    assert.equal(step0.projected.workspaces[0].reviewCount, 3)
    assert.equal(step0.projected.workspaces[0].reviewUnreadCount, 3)
    assert.equal(step0.projected.workspaces[0].reviewReadCount, 0)

    // 1. Mark s1 read via markSessionReadIntent -> stays in review bucket with reviewReadState='read'
    const readLedger = markSessionReadIntent(
      step0.derived.ledger,
      { id: s1.id, reply: s1.lastAssistantMessage, updatedAt: s1.updatedAt, interruption: null },
      3000
    )
    // Round-trip through normalizeLedgerV3 preserves readCursor & readAt losslessly.
    const roundTripped = normalizeLedgerV3(JSON.parse(JSON.stringify(readLedger)))
    assert.equal(roundTripped.sessionIntents['sess-1'].readAt, 3000)
    assert.ok(roundTripped.sessionIntents['sess-1'].readCursor?.replyHash)

    const step1 = deriveAndProject([s1, s2, sBlocked], roundTripped, step0.derived.carryState, { now: 3100 })
    assert.equal(step1.derived.newlyInReview.length, 0, 'unread -> read must NOT trigger newlyInReview notification')
    assert.equal(step1.projected.counts.review, 3)
    assert.equal(step1.projected.counts.reviewUnread, 2)
    assert.equal(step1.projected.counts.reviewRead, 1)
    assert.equal(step1.projected.workspaces[0].reviewUnreadCount, 2)
    assert.equal(step1.projected.workspaces[0].reviewReadCount, 1)
    const c1 = step1.projected.cards.find((c) => c.id === 'sess-1')!
    assert.equal(c1.bucket, 'review')
    assert.equal(c1.attention, 'read')
    assert.equal(c1.reviewReadState, 'read')
    assert.equal(c1.readAt, 3000)

    // 2. Batch markAllRead skips blocked card and supports lossless undoClearIntents.
    const markAll = markNonBlockingReadIntents(step1.derived.ledger, step1.derived.model, ['sess-1', 'sess-2', 'sess-block'], 3500)
    assert.deepEqual(markAll.clearedIds, ['sess-2'])
    assert.deepEqual(markAll.skippedDecisionIds, ['sess-block'])
    const step2 = deriveAndProject([s1, s2, sBlocked], markAll.ledger, step1.derived.carryState, { now: 3600 })
    assert.equal(step2.projected.counts.reviewUnread, 1)
    assert.equal(step2.projected.counts.reviewRead, 2)

    const undone = undoClearIntents(markAll.ledger, markAll.previousIntents)
    const stepUndo = deriveAndProject([s1, s2, sBlocked], undone, step2.derived.carryState, { now: 3700 })
    assert.equal(stepUndo.projected.counts.reviewUnread, 2)
    assert.equal(stepUndo.projected.counts.reviewRead, 1)

    // 3. New reply arriving on read-pending card s1 bounces it back to unread AND triggers newlyInReview!
    const s1NewReply = { ...s1, lastAssistantMessage: '第二轮全新回复！', updatedAt: 4000 }
    const step3 = deriveAndProject([s1NewReply, s2, sBlocked], stepUndo.derived.ledger, stepUndo.derived.carryState, { now: 4100 })
    assert.equal(step3.derived.newlyInReview.some((e) => e.id === 'sess-1'), true)
    assert.equal(step3.projected.counts.reviewUnread, 3)
    assert.equal(step3.projected.counts.reviewRead, 0)

    // 4. markSessionUnreadIntent moves a read card back to unread without losing readCursor.
    const readAgain = markSessionReadIntent(
      step3.derived.ledger,
      { id: s1.id, reply: s1NewReply.lastAssistantMessage, updatedAt: s1NewReply.updatedAt, interruption: null },
      4500
    )
    const unreadAgain = markSessionUnreadIntent(readAgain, s1.id, 4600)
    assert.ok(unreadAgain.sessionIntents[s1.id].readCursor)
    const step4 = deriveAndProject([s1NewReply, s2, sBlocked], unreadAgain, step3.derived.carryState, { now: 4700 })
    assert.equal(step4.projected.cards.find((c) => c.id === 'sess-1')?.reviewReadState, 'unread')
  })

  test('isHandoffActiveForSession expires stale handoff badges across new turns and unblocks batch relay', () => {
    const baseReply = '第一轮配额中断前的旧回复内容'
    const baseNormHash = normalizeReplyHash(baseReply)
    const baseRawHash = hashText(baseReply)
    const baseHandoff: ResumeHandoffInfo = {
      toAgent: 'claude',
      toAgentLabel: 'Claude',
      modelLabel: 'Opus',
      route: 'relay',
      newSessionId: 'chat:new-relay-1',
      at: 10_500,
      originUpdatedAt: 10_000,
      originReplyHash: baseNormHash,
      originRawReplyHash: baseRawHash,
      originInterruptionSig: `failed|10000|${baseNormHash}`,
      originTurnFingerprint: 'p:turn-1'
    }

    const baseEntity = {
      liveness: 'idle' as const,
      health: { kind: 'failed' as const, sig: `failed|10000|${baseNormHash}`, hard: true },
      updatedAt: 10_000,
      normalizedReplyHash: baseNormHash,
      replyHash: baseRawHash,
      turnFingerprint: 'p:turn-1'
    }

    // 1. Same handed-off turn -> remains active.
    assert.equal(isHandoffActiveForSession(baseEntity, baseHandoff), true)

    // 2. Legacy failed| -> quota| upgrade on the exact same interruption -> remains active.
    assert.equal(
      isHandoffActiveForSession(
        { ...baseEntity, health: { kind: 'quota', sig: `quota|10000|${baseNormHash}`, hard: true } },
        baseHandoff
      ),
      true
    )

    // 3. Source session re-enters running_self -> expired.
    assert.equal(
      isHandoffActiveForSession({ ...baseEntity, liveness: 'running_self' }, baseHandoff),
      false
    )

    // 4. New reply produced after handoff -> expired.
    const nextReply = '复用的 Home Chat 产生了全新正常回复'
    assert.equal(
      isHandoffActiveForSession(
        {
          ...baseEntity,
          health: { kind: 'ok' },
          updatedAt: 12_000,
          normalizedReplyHash: normalizeReplyHash(nextReply),
          replyHash: hashText(nextReply)
        },
        baseHandoff
      ),
      false
    )

    // 5. Distinct new interruption sig -> expired.
    assert.equal(
      isHandoffActiveForSession(
        {
          ...baseEntity,
          health: { kind: 'quota', sig: `quota|20000|${baseNormHash}`, hard: true },
          updatedAt: 20_000
        },
        baseHandoff
      ),
      false
    )

    // 6. turnFingerprint changed -> expired.
    assert.equal(
      isHandoffActiveForSession(
        { ...baseEntity, turnFingerprint: 'p:turn-2' },
        baseHandoff
      ),
      false
    )

    // 7. Legacy persisted record without origin baseline fields:
    const legacyHandoff: ResumeHandoffInfo = {
      toAgent: 'codex',
      toAgentLabel: 'Codex',
      route: 'relay',
      newSessionId: 'chat:legacy-relay',
      at: 10_000
    }
    // Same interruption still present -> kept.
    assert.equal(isHandoffActiveForSession(baseEntity, legacyHandoff), true)
    // Healthy within jitter window (<= at + 5000ms) -> kept.
    assert.equal(
      isHandoffActiveForSession(
        { ...baseEntity, health: { kind: 'ok' }, updatedAt: 15_000 },
        legacyHandoff
      ),
      true
    )
    // Healthy strictly after at + jitter -> gracefully expired.
    assert.equal(
      isHandoffActiveForSession(
        { ...baseEntity, health: { kind: 'ok' }, updatedAt: 15_001 },
        legacyHandoff
      ),
      false
    )
    // Running again -> expired.
    assert.equal(
      isHandoffActiveForSession({ ...baseEntity, liveness: 'running_self' }, legacyHandoff),
      false
    )

    // 8. End-to-end projection + buildBatchRelayPlan: reused session with new interruption is NOT excluded as already_handed_off.
    const firstTurnPrompt = '第一轮需要接力的任务'
    const homeOrigin = session({
      id: 'chat:home-bot-1',
      isBotChat: true,
      isHomeChat: true,
      botName: 'CoordBot',
      prompt: firstTurnPrompt,
      lastAssistantMessage: baseReply,
      updatedAt: 10_000,
      interruption: { kind: 'quota', label: '配额不足', detail: '403 quota' }
    })
    const homeHandoff: ResumeHandoffInfo = {
      ...baseHandoff,
      originTurnFingerprint: `p:${hashText(firstTurnPrompt)}`
    }
    const step0 = deriveAndProject([homeOrigin], emptyLedgerV3(true), createEmptyCarryState(), {
      now: 10_500,
      handoffs: { 'home-bot-1': homeHandoff }
    })
    assert.equal(
      step0.projected.cards.find((c) => c.id === 'chat:home-bot-1')?.handoff?.toAgent,
      'claude',
      'same handed-off turn keeps handoff badge'
    )
    assert.equal(
      step0.projected.cards.find((c) => c.id === 'chat:home-bot-1')?.interruption,
      undefined,
      'active handoff suppresses stale interruption so card never prompts duplicate retries'
    )
    assert.equal(
      buildBatchRelayPlan(step0.projected.cards).candidates.find((c) => c.cardId === 'chat:home-bot-1'),
      undefined
    )

    // Session later hits a brand-new interruption in a subsequent turn -> badge cleared and eligible for batch relay again.
    const homeNewInterruption = {
      ...homeOrigin,
      prompt: '第二轮全新的排障任务',
      lastAssistantMessage: '第二轮执行到一半又遇到新配额中断',
      updatedAt: 30_000,
      interruption: { kind: 'quota' as const, label: '配额不足', detail: '403 quota second time' }
    }
    const step1 = deriveAndProject([homeNewInterruption], step0.derived.ledger, step0.derived.carryState, {
      now: 30_500,
      handoffs: { 'home-bot-1': homeHandoff }
    })
    const cardAfterNewTurn = step1.projected.cards.find((c) => c.id === 'chat:home-bot-1')!
    assert.equal(cardAfterNewTurn.handoff, undefined, 'stale handoff must be cleared on new turn')
    const planAfterNewTurn = buildBatchRelayPlan(step1.projected.cards)
    const candAfterNewTurn = planAfterNewTurn.candidates.find((c) => c.cardId === 'chat:home-bot-1')!
    assert.equal(candAfterNewTurn.exclusionReason, undefined)
    assert.equal(candAfterNewTurn.defaultSelected, true)
  })
})
