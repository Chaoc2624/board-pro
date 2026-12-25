// Deterministic replay & invariant test suite for Board Pro (Path B SSOT + replay samples S1-S5).
import { assert, describe, test } from 'orca/testing'
import {
  collectedFactsToRawWorldSnapshot,
  createEmptyCarryState,
  emptyLedgerV3,
  type EngineCarryState,
  type UserIntentLedger
} from './domain/index'
import {
  applyWorktreeHierarchy,
  buildCollectedWorldFacts,
  type BotChatsMeta,
  type BuildCollectedWorldFactsInput
} from './orcaCli'
import type { LiveSession } from './protocol'
import {
  clearNonBlockingIntents,
  completeSessionIntent,
  computeSnoozeUntil,
  deriveBoardState,
  hashText,
  migrateLegacyV1ToV3,
  projectBoardSnapshotData,
  snoozeSessionIntent,
  undoClearIntents,
  unsnoozeSessionIntent
} from './state'

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '核心工程',
    repo: 'app-repo',
    paneKey: 'pane-1',
    title: '示例任务对话',
    lastAssistantMessage: '已完成初版实现，请审查。',
    updatedAt: 1_700_000_000_000,
    activeChildCount: 0,
    hasLiveParent: false,
    ...overrides
  }
}

function stepBoard(
  sessions: LiveSession[],
  ledger: UserIntentLedger,
  carry: EngineCarryState,
  now: number,
  seedExistingOnBootstrap = true,
  extraFacts?: Partial<Pick<BuildCollectedWorldFactsInput, 'activeDockWorkers' | 'pendingBotAsks' | 'dockDelegations' | 'botItemChatStates'>>
) {
  const facts = buildCollectedWorldFacts({
    capturedAt: now,
    partialSnapshot: false,
    sessions,
    ...extraFacts
  })
  const world = collectedFactsToRawWorldSnapshot(facts, {
    liveSessions: sessions,
    capturedAt: now
  })
  const derived = deriveBoardState(world, ledger, carry, {
    now,
    seedExistingOnBootstrap
  })
  const projected = projectBoardSnapshotData(derived.model, { hiddenWorkspaces: [] })
  return { derived, projected }
}

describe('triage inbox invariants & replay samples (Path B SSOT)', () => {
  test('monotonic ackCursor invariant: done card NEVER resurrects on working flicker, child wait, NO_REPLY, or timestamp+prompt jitter', () => {
    const t0 = 1_700_000_000_000
    const sDone = session({
      id: 's-mono',
      updatedAt: t0,
      lastAssistantMessage: '方案已经落地完成，全部测试通过。',
      prompt: '帮我落地这个方案'
    })

    // Mark explicitly done -> writes monotonic ackCursor to Storage v3 ledger.
    let ledger = completeSessionIntent(
      emptyLedgerV3(true),
      { id: sDone.id, reply: sDone.lastAssistantMessage, prompt: sDone.prompt, updatedAt: sDone.updatedAt },
      t0 + 1_000
    )
    const initialCursor = ledger.sessionIntents['s-mono'].ackCursor
    assert.ok(initialCursor)

    let carry = createEmptyCarryState()

    // 1. Timestamp jumps +60s AND prompt text changes, but assistant reply text is unchanged -> MUST stay done!
    const rJitter = stepBoard(
      [{ ...sDone, updatedAt: t0 + 60_000, prompt: '新的提示词但尚未出新回复' }],
      ledger,
      carry,
      t0 + 61_000
    )
    assert.equal(rJitter.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'done')
    assert.deepEqual(rJitter.derived.ledger.sessionIntents['s-mono'].ackCursor, initialCursor)
    carry = rJitter.derived.carryState

    // 2. Transient `working` flicker -> enters working transiently, MUST preserve ackCursor!
    const rWorking = stepBoard([{ ...sDone, rawState: 'working', updatedAt: t0 + 70_000 }], ledger, carry, t0 + 70_000)
    assert.equal(rWorking.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'working')
    assert.deepEqual(rWorking.derived.ledger.sessionIntents['s-mono'].ackCursor, initialCursor)
    carry = rWorking.derived.carryState

    // 3. Returns to `done` with same reply text (trailing ellipsis jitter) -> converges cleanly back to done!
    const rBackSame = stepBoard(
      [{ ...sDone, rawState: 'done', updatedAt: t0 + 75_000, lastAssistantMessage: '方案已经落地完成，全部测试通过。…' }],
      ledger,
      carry,
      t0 + 75_000
    )
    assert.equal(rBackSame.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'done')
    assert.equal(rBackSame.derived.newlyInReview.length, 0)
    carry = rBackSame.derived.carryState

    // 4. Child worker active -> running_bg_tasks -> children clear with NO new reply -> MUST return to done!
    const rWaitChild = stepBoard(
      [{ ...sDone, rawState: 'done', updatedAt: t0 + 80_000 }],
      ledger,
      carry,
      t0 + 80_000,
      true,
      {
        activeDockWorkers: [
          {
            sourceSessionId: sDone.id,
            childSessionId: 'child-w-1',
            dispatchId: 'ctx_mono_1',
            state: 'running',
            changedAt: t0 + 80_000
          }
        ]
      }
    )
    assert.equal(rWaitChild.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'working')
    assert.deepEqual(rWaitChild.derived.ledger.sessionIntents['s-mono'].ackCursor, initialCursor)
    carry = rWaitChild.derived.carryState

    const rChildClear = stepBoard(
      [{ ...sDone, rawState: 'done', updatedAt: t0 + 140_000 }],
      ledger,
      carry,
      t0 + 140_000
    )
    assert.equal(rChildClear.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'done')
    assert.equal(rChildClear.derived.newlyInReview.length, 0)
    carry = rChildClear.derived.carryState

    // 5. Silent NO_REPLY after working -> MUST stay done!
    const rWorkNoReply = stepBoard(
      [{ ...sDone, rawState: 'working', updatedAt: t0 + 150_000 }],
      ledger,
      carry,
      t0 + 150_000
    )
    carry = rWorkNoReply.derived.carryState
    const rNoReply = stepBoard(
      [{ ...sDone, rawState: 'done', lastAssistantMessage: 'NO_REPLY', updatedAt: t0 + 160_000 }],
      ledger,
      carry,
      t0 + 160_000
    )
    assert.equal(rNoReply.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'done')
    carry = rNoReply.derived.carryState

    // 6. Genuine NEW assistant reply with newer timestamp -> MUST wake into review!
    const rGenuineNew = stepBoard(
      [{ ...sDone, rawState: 'done', lastAssistantMessage: '已按你的意见补充了灰度开关和监控指标。', updatedAt: t0 + 200_000 }],
      ledger,
      carry,
      t0 + 200_000
    )
    assert.equal(rGenuineNew.projected.cards.find((c) => c.id === 's-mono')?.bucket, 'review')
    assert.equal(rGenuineNew.derived.newlyInReview.length, 1)
    assert.ok(rGenuineNew.derived.ledger.sessionIntents['s-mono'].ackCursor, 'ackCursor remains preserved')
  })

  test('blocked/waiting always wakes done or snoozed cards immediately as needsDecision', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-block', updatedAt: t0 })
    const ledger = completeSessionIntent(
      emptyLedgerV3(true),
      { id: s1.id, reply: s1.lastAssistantMessage, updatedAt: s1.updatedAt },
      t0 + 1_000
    )
    const { projected } = stepBoard([{ ...s1, rawState: 'waiting', updatedAt: t0 }], ledger, createEmptyCarryState(), t0 + 2_000)
    assert.equal(projected.counts.needsDecision, 1)
    assert.equal(projected.cards[0].bucket, 'review')
    assert.equal(projected.cards[0].needsDecision, true)
  })

  test('idle zero-write invariant: repeated unchanged polls return ledgerDirty === false and turnHistoryDirty === false', () => {
    const t0 = 1_700_000_000_000
    const live = [session({ id: 's-idle', updatedAt: t0 })]
    const first = stepBoard(live, emptyLedgerV3(false), createEmptyCarryState(), t0 + 1_000, true)
    assert.equal(first.derived.ledgerDirty, true)

    let ledger = first.derived.ledger
    let carry = first.derived.carryState
    for (let min = 1; min <= 15; min += 1) {
      const res = stepBoard(live, ledger, carry, t0 + 1_000 + min * 60_000, true)
      assert.equal(res.derived.ledgerDirty, false, `poll at +${min}m must have ledgerDirty=false`)
      assert.equal(res.derived.turnHistoryDirty, false, `poll at +${min}m must have turnHistoryDirty=false`)
      ledger = res.derived.ledger
      carry = res.derived.carryState
    }
  })

  test('Snooze invariants: until_new_reply & until_time auto-wake, remove from review count, survive working flicker', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-snz-reply', updatedAt: t0, lastAssistantMessage: '第一轮答复' })
    const s2 = session({ id: 's-snz-time', updatedAt: t0, lastAssistantMessage: '2小时后复查' })

    let ledger = snoozeSessionIntent(
      emptyLedgerV3(true),
      { id: s1.id, reply: s1.lastAssistantMessage, updatedAt: s1.updatedAt },
      'until_new_reply',
      t0 + 1_000
    )
    ledger = snoozeSessionIntent(
      ledger,
      { id: s2.id, reply: s2.lastAssistantMessage, updatedAt: s2.updatedAt },
      '2h',
      t0 + 1_000
    )

    let carry = createEmptyCarryState()
    const initial = stepBoard([s1, s2], ledger, carry, t0 + 2_000)
    assert.equal(initial.projected.counts.review, 0)
    assert.equal(initial.projected.counts.snoozed, 2)
    carry = initial.derived.carryState

    // Working flicker on s1 with NO new reply returns to snoozed!
    const flicker = stepBoard([{ ...s1, rawState: 'working' }, s2], ledger, carry, t0 + 30_000)
    carry = flicker.derived.carryState
    const back = stepBoard([s1, s2], ledger, carry, t0 + 40_000)
    assert.equal(back.projected.cards.find((c) => c.id === 's-snz-reply')?.bucket, 'snoozed')
    assert.equal(back.projected.cards.find((c) => c.id === 's-snz-time')?.bucket, 'snoozed')
    carry = back.derived.carryState

    // 2h timer expires on s2 -> wakes into review automatically!
    const expired = stepBoard([s1, s2], ledger, carry, t0 + 1_000 + 2 * 60 * 60 * 1000)
    assert.equal(expired.projected.cards.find((c) => c.id === 's-snz-time')?.bucket, 'review')
    assert.equal(expired.projected.cards.find((c) => c.id === 's-snz-reply')?.bucket, 'snoozed')
    carry = expired.derived.carryState

    // Genuine new reply arrives on s1 -> wakes into review automatically!
    const newReply = stepBoard(
      [{ ...s1, lastAssistantMessage: '第二轮全新方案已就绪。', updatedAt: t0 + 3 * 60 * 60 * 1000 }, s2],
      ledger,
      carry,
      t0 + 3 * 60 * 60 * 1000
    )
    assert.equal(newReply.projected.cards.find((c) => c.id === 's-snz-reply')?.bucket, 'review')

    // Manual unsnooze & tomorrow_9am calculation sanity.
    const tomorrow = computeSnoozeUntil('tomorrow_9am', Date.UTC(2026, 11, 11, 15, 30, 0))
    assert.equal(tomorrow.mode, 'until_time')
    assert.ok(tomorrow.untilAt && tomorrow.untilAt > Date.UTC(2026, 11, 11, 15, 30, 0))
    const manuallyWoken = unsnoozeSessionIntent(ledger, s1.id, t0 + 5_000)
    const afterManual = stepBoard([s1, s2], manuallyWoken, createEmptyCarryState(), t0 + 5_000)
    assert.equal(afterManual.projected.cards.find((c) => c.id === 's-snz-reply')?.bucket, 'review')
  })

  test('clearNonBlockingIntents skips needsDecision cards and undoClearIntents restores losslessly', () => {
    const t0 = 1_700_000_000_000
    const sDec = session({ id: 's-dec', rawState: 'waiting', updatedAt: t0 })
    const sRev1 = session({ id: 's-rev1', rawState: 'done', updatedAt: t0 })
    const sRev2 = session({ id: 's-rev2', rawState: 'done', updatedAt: t0 })
    const live = [sDec, sRev1, sRev2]

    const init = stepBoard(live, emptyLedgerV3(true), createEmptyCarryState(), t0 + 1_000, false)
    assert.equal(init.projected.counts.review, 3)

    const cleared = clearNonBlockingIntents(init.derived.ledger, init.derived.model, ['s-dec', 's-rev1', 's-rev2'], t0 + 5_000)
    assert.deepEqual(cleared.clearedIds, ['s-rev1', 's-rev2'])
    assert.deepEqual(cleared.skippedDecisionIds, ['s-dec'])

    const afterClear = stepBoard(live, cleared.ledger, init.derived.carryState, t0 + 5_000, false)
    assert.equal(afterClear.projected.cards.find((c) => c.id === 's-dec')?.bucket, 'review')
    assert.equal(afterClear.projected.cards.find((c) => c.id === 's-rev1')?.bucket, 'done')
    assert.equal(afterClear.projected.cards.find((c) => c.id === 's-rev2')?.bucket, 'done')
    assert.ok(cleared.ledger.sessionIntents['s-rev1'].ackCursor?.replyHash)

    const undoneLedger = undoClearIntents(cleared.ledger, cleared.previousIntents)
    const afterUndo = stepBoard(live, undoneLedger, afterClear.derived.carryState, t0 + 6_000, false)
    assert.equal(afterUndo.projected.cards.find((c) => c.id === 's-rev1')?.bucket, 'review')
    assert.equal(afterUndo.projected.cards.find((c) => c.id === 's-rev2')?.bucket, 'review')
  })

  test('Replay Sample S1 & S5: multi-chat Bot resolves real titles & Home Chat without list[0] misbind, and separates Bot child worktrees', () => {
    const t0 = 1_700_000_000_000
    const oldTopicId = 'aaaa0001-0000-4000-8000-000000000001'
    const homeId = 'aaaa0001-0000-4000-8000-000000000002'
    const childWtWorkerId = 'aaaa0001-0000-4000-8000-000000000003'

    const rawSessions: LiveSession[] = [
      session({ id: oldTopicId, workspace: 'Nova', repo: '', title: 'Nova', paneKey: 'p-old', updatedAt: t0 - 48 * 3600_000 }),
      session({ id: homeId, workspace: 'Nova', repo: '', title: 'Nova', paneKey: 'p-home', updatedAt: t0 }),
      session({
        id: childWtWorkerId,
        workspace: 'feat-board-refactor',
        repo: 'acme-board',
        title: '核心重构任务',
        paneKey: 'p-worker',
        rawState: 'working',
        updatedAt: t0
      })
    ]

    const worktrees = [
      {
        repo: 'Bots',
        bot: 'Nova',
        botHome: true,
        displayName: 'Nova',
        agents: [
          { orcaSessionId: oldTopicId, paneKey: 'p-old', state: 'done', activity: { title: '1209｜优化｜前端路由缓存策略' } },
          { orcaSessionId: homeId, paneKey: 'p-home', state: 'done', activity: { title: 'Home' } }
        ]
      },
      {
        repo: 'acme-board',
        bot: 'Nova',
        botHome: false,
        displayName: 'feat-board-refactor',
        agents: [
          {
            orcaSessionId: childWtWorkerId,
            paneKey: 'p-worker',
            state: 'working',
            prompt: '──── From: BOT:Nova (bot:Nova) (handoff) ──── 执行重构',
            activity: { title: '核心重构任务' }
          }
        ]
      }
    ]

    const enriched = applyWorktreeHierarchy(rawSessions, worktrees, [], t0)
    const oldTopic = enriched.find((s) => s.id === oldTopicId)!
    const home = enriched.find((s) => s.id === homeId)!
    const worker = enriched.find((s) => s.id === childWtWorkerId)!

    assert.equal(oldTopic.title, '1209｜优化｜前端路由缓存策略')
    assert.equal(oldTopic.isBotChat, true)
    assert.equal(oldTopic.isHomeChat, undefined)
    assert.equal(home.title, '主聊天')
    assert.equal(home.isBotChat, true)
    assert.equal(home.isHomeChat, true)

    const enrichedWithHomeOverride = applyWorktreeHierarchy(
      rawSessions,
      worktrees,
      [],
      t0,
      [],
      [],
      new Map(),
      new Map(),
      new Map([[homeId, '每日服务健康度与构建巡检']])
    )
    const homeWithOverride = enrichedWithHomeOverride.find((s) => s.id === homeId)!
    assert.equal(homeWithOverride.isHomeChat, true)
    assert.equal(homeWithOverride.title, '每日服务健康度与构建巡检')
    assert.equal(homeWithOverride.activeChildCount, 1)

    assert.equal(oldTopic.activeChildCount, 0)
    assert.equal(home.activeChildCount, 1)
    assert.equal(worker.isBotChat, undefined)
    assert.equal(worker.botName, undefined)
    assert.equal(worker.ownerBotName, 'Nova')

    const ambiguousWorktrees = [
      {
        repo: 'Bots',
        bot: 'Nova',
        botHome: true,
        displayName: 'Nova',
        agents: [
          { orcaSessionId: oldTopicId, paneKey: 'p-old', state: 'done', activity: { title: '旧专题 A' } },
          { orcaSessionId: homeId, paneKey: 'p-home', state: 'done', activity: { title: '旧专题 B' } }
        ]
      },
      worktrees[1]
    ]
    const ambiguousRes = applyWorktreeHierarchy(rawSessions, ambiguousWorktrees, [], t0)
    assert.equal(ambiguousRes.find((s) => s.id === oldTopicId)!.activeChildCount, 0)
    assert.equal(ambiguousRes.find((s) => s.id === homeId)!.activeChildCount, 0)

    const botMeta = new Map<string, BotChatsMeta>([
      ['Nova', { homeChatId: homeId, titlesById: new Map([[oldTopicId, '旧专题 A']]), fetchedAt: t0 }]
    ])
    const resolvedByMeta = applyWorktreeHierarchy(rawSessions, ambiguousWorktrees, [], t0, [], [], new Map(), botMeta)
    assert.equal(resolvedByMeta.find((s) => s.id === homeId)!.activeChildCount, 1)
    assert.equal(resolvedByMeta.find((s) => s.id === oldTopicId)!.activeChildCount, 0)
  })

  test('legacy v1 read-only migration converts done anchors to Storage v3 ledger without resurrecting completed cards', () => {
    const now = Date.UTC(2026, 11, 11, 10, 4, 0)
    const H = 3600_000

    const live: LiveSession[] = [
      session({ id: 's-wait-old', title: '72小时前拍板卡', rawState: 'waiting', updatedAt: now - 72 * H, lastAssistantMessage: '请确认发布。' }),
      session({ id: 's-done-anchor', title: '已完成锚点', updatedAt: now - 10 * H, lastAssistantMessage: '已完成。' })
    ]

    const legacyV1 = {
      'review-store-v1': {
        version: 1,
        bootstrapped: true,
        records: {
          'off-work-1': {
            id: 'off-work-1',
            bucket: 'working',
            lastRawState: 'working',
            lastUpdatedAt: now - 12 * H,
            lastReplyHash: '',
            lastSeenAt: now - 12 * H
          },
          's-done-anchor': {
            id: 's-done-anchor',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: now - 10 * H,
            lastReplyHash: hashText('已完成。'),
            completedAt: now - 9 * H,
            completedTurnAt: now - 10 * H,
            completedReplyHash: hashText('已完成。'),
            lastSeenAt: now
          }
        }
      }
    }

    const { ledger, migratedCount } = migrateLegacyV1ToV3(legacyV1, now)
    assert.equal(migratedCount, 1)
    assert.equal(ledger.sessionIntents['off-work-1'], undefined, 'dead offline working record must not be imported')
    assert.ok(ledger.sessionIntents['s-done-anchor']?.ackCursor)

    const { projected } = stepBoard(live, ledger, createEmptyCarryState(), now + 60_000)
    assert.equal(projected.cards.find((c) => c.id === 's-done-anchor')?.bucket, 'done')
    assert.equal(projected.cards.find((c) => c.id === 's-wait-old')?.bucket, 'review')
    assert.equal(projected.cards.find((c) => c.id === 's-wait-old')?.needsDecision, true)
  })

  test('waitingForExternal preserves monotonic ackCursor and never resurrects done or snoozed cards when clearing without a new reply', () => {
    const t0 = 1_797_482_000_000
    const sDone = session({
      id: 'chat:bot-done-ext',
      isBotChat: true,
      botName: 'GrowthBot',
      rawState: 'done',
      lastAssistantMessage: '上一轮任务已经全部验收完成。',
      updatedAt: t0
    })
    const sSnoozed = session({
      id: 'chat:bot-snooze-ext',
      isBotChat: true,
      botName: 'GrowthBot',
      rawState: 'done',
      lastAssistantMessage: '这是一条已暂缓的汇报。',
      updatedAt: t0
    })

    let ledger = completeSessionIntent(
      emptyLedgerV3(true),
      { id: sDone.id, reply: sDone.lastAssistantMessage, updatedAt: sDone.updatedAt },
      t0 + 1_000
    )
    ledger = snoozeSessionIntent(
      ledger,
      { id: sSnoozed.id, reply: sSnoozed.lastAssistantMessage, updatedAt: sSnoozed.updatedAt },
      'until_new_reply',
      t0 + 1_000
    )
    const initialDoneCursor = { ...ledger.sessionIntents[sDone.id].ackCursor! }
    let carry = createEmptyCarryState()

    // Transient external wait enters working while strictly preserving ackCursor & snooze.
    const rWait = stepBoard(
      [
        { ...sDone, updatedAt: t0 + 10_000 },
        { ...sSnoozed, updatedAt: t0 + 10_000 }
      ],
      ledger,
      carry,
      t0 + 10_000,
      true,
      {
        pendingBotAsks: [
          { fromHandle: sDone.id, toHandle: 'peer-bot-1', createdAt: t0 + 10_000, messageId: 'msg-ext-1', purpose: 'question' },
          { fromHandle: sSnoozed.id, toHandle: 'peer-bot-2', createdAt: t0 + 10_000, messageId: 'msg-ext-2', purpose: 'question' }
        ]
      }
    )
    assert.equal(rWait.projected.cards.find((c) => c.id === sDone.id)?.bucket, 'working')
    assert.deepEqual(rWait.derived.ledger.sessionIntents[sDone.id].ackCursor, initialDoneCursor)
    assert.equal(rWait.projected.cards.find((c) => c.id === sSnoozed.id)?.bucket, 'working')
    assert.ok(rWait.derived.ledger.sessionIntents[sSnoozed.id].snooze)
    carry = rWait.derived.carryState

    // External wait clears with NO new reply -> restores done / snoozed cleanly without resurrection!
    const rClear = stepBoard(
      [
        { ...sDone, waitingForExternal: false, updatedAt: t0 + 70_000 },
        { ...sSnoozed, waitingForExternal: false, updatedAt: t0 + 70_000 }
      ],
      ledger,
      carry,
      t0 + 70_000
    )
    assert.equal(rClear.projected.cards.find((c) => c.id === sDone.id)?.bucket, 'done')
    assert.equal(rClear.projected.cards.find((c) => c.id === sSnoozed.id)?.bucket, 'snoozed')
    assert.equal(rClear.derived.newlyInReview.length, 0)
    carry = rClear.derived.carryState

    // Once a genuine new reply arrives, done card wakes cleanly into review while keeping ackCursor monotonic.
    const rNewReply = stepBoard(
      [
        { ...sDone, waitingForExternal: false, lastAssistantMessage: '对方 Bot 已回传结果并完成最终验收。', updatedAt: t0 + 90_000 },
        { ...sSnoozed, waitingForExternal: false, updatedAt: t0 + 90_000 }
      ],
      ledger,
      carry,
      t0 + 90_000
    )
    assert.equal(rNewReply.projected.cards.find((c) => c.id === sDone.id)?.bucket, 'review')
    assert.deepEqual(rNewReply.derived.ledger.sessionIntents[sDone.id].ackCursor, initialDoneCursor)
    assert.equal(rNewReply.projected.cards.find((c) => c.id === sSnoozed.id)?.bucket, 'snoozed')
  })
})
