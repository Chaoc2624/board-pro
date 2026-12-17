// Deterministic replay & invariant test suite for Board Pro (replay samples S1-S5 + core invariants).
import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import { applyWorktreeHierarchy, type BotChatsMeta } from './orcaCli'
import {
  buildCards,
  clearNonBlockingCards,
  COMPACT_AFTER_MS,
  computeSnoozeUntil,
  emptyStore,
  hashText,
  markCardDone,
  migrateLegacyV1Store,
  normalizeReplyHash,
  PRUNE_AFTER_MS,
  reconcileSessions,
  snoozeCard,
  undoClearCards,
  unsnoozeCard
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

describe('triage inbox invariants & replay samples', () => {
  test('monotonic ackCursor invariant: done card NEVER resurrects on working flicker, 45s child timeout, NO_REPLY, restart, or timestamp+prompt jitter', () => {
    const t0 = 1_700_000_000_000
    const sDone = session({
      id: 's-mono',
      updatedAt: t0,
      lastAssistantMessage: '方案已经落地完成，全部测试通过。',
      prompt: '帮我落地这个方案'
    })

    // Bootstrap & mark explicitly done -> writes monotonic ackCursor.
    let store = markCardDone(emptyStore(), sDone, t0 + 1_000)
    const initialCursor = store.records['s-mono'].ackCursor
    assert.ok(initialCursor)
    assert.equal(store.records['s-mono'].bucket, 'done')

    // 1. Timestamp jumps +60s AND prompt text changes, but assistant reply text is unchanged -> MUST stay done!
    const rJitter = reconcileSessions(
      store,
      [{ ...sDone, updatedAt: t0 + 60_000, prompt: '新的提示词但尚未出新回复' }],
      { now: t0 + 61_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rJitter.store.records['s-mono'].bucket, 'done')
    assert.deepEqual(rJitter.store.records['s-mono'].ackCursor, initialCursor)

    // 2. Transient `working` flicker -> enters working transiently, MUST preserve ackCursor!
    const rWorking = reconcileSessions(
      rJitter.store,
      [{ ...sDone, rawState: 'working', updatedAt: t0 + 70_000 }],
      { now: t0 + 70_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rWorking.store.records['s-mono'].bucket, 'working')
    assert.deepEqual(rWorking.store.records['s-mono'].ackCursor, initialCursor)

    // 3. Returns to `done` with same reply text (or NO_REPLY / 200-char trailing ellipsis jitter) -> converges cleanly back to done!
    const rBackSame = reconcileSessions(
      rWorking.store,
      [{ ...sDone, rawState: 'done', updatedAt: t0 + 75_000, lastAssistantMessage: '方案已经落地完成，全部测试通过。…' }],
      { now: t0 + 75_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rBackSame.store.records['s-mono'].bucket, 'done')
    assert.equal(rBackSame.newlyInReview.length, 0)

    // 4. Child worker active -> waitingForChildren -> children clear -> 45s handoff grace expires with NO new reply -> MUST stay done!
    const rWaitChild = reconcileSessions(
      rBackSame.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 1, updatedAt: t0 + 80_000 }],
      { now: t0 + 80_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rWaitChild.store.records['s-mono'].bucket, 'working')
    assert.deepEqual(rWaitChild.store.records['s-mono'].ackCursor, initialCursor)

    const rChildClear = reconcileSessions(
      rWaitChild.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 0, updatedAt: t0 + 85_000 }],
      { now: t0 + 85_000, seedExistingDoneOnFirstRun: true }
    )
    const rAfter45s = reconcileSessions(
      rChildClear.store,
      [{ ...sDone, rawState: 'done', activeChildCount: 0, updatedAt: t0 + 140_000 }],
      { now: t0 + 140_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rAfter45s.store.records['s-mono'].bucket, 'done')
    assert.equal(rAfter45s.newlyInReview.length, 0)

    // 5. Silent NO_REPLY after working -> MUST stay done!
    const rWorkNoReply = reconcileSessions(
      rAfter45s.store,
      [{ ...sDone, rawState: 'working', updatedAt: t0 + 150_000 }],
      { now: t0 + 150_000, seedExistingDoneOnFirstRun: true }
    )
    const rNoReply = reconcileSessions(
      rWorkNoReply.store,
      [{ ...sDone, rawState: 'done', lastAssistantMessage: 'NO_REPLY', updatedAt: t0 + 160_000 }],
      { now: t0 + 160_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rNoReply.store.records['s-mono'].bucket, 'done')

    // 6. Genuine NEW assistant reply with newer timestamp -> MUST wake into review!
    const rGenuineNew = reconcileSessions(
      rNoReply.store,
      [{ ...sDone, rawState: 'done', lastAssistantMessage: '已按你的意见补充了灰度开关和监控指标。', updatedAt: t0 + 200_000 }],
      { now: t0 + 200_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rGenuineNew.store.records['s-mono'].bucket, 'review')
    assert.equal(rGenuineNew.newlyInReview.length, 1)
    assert.ok(rGenuineNew.store.records['s-mono'].ackCursor, 'ackCursor must remain preserved even in review')
  })

  test('blocked/waiting always wakes done or snoozed cards immediately as needsDecision', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-block', updatedAt: t0 })
    const doneStore = markCardDone(emptyStore(), s1, t0 + 1_000)
    const rBlocked = reconcileSessions(doneStore, [{ ...s1, rawState: 'waiting', updatedAt: t0 }], {
      now: t0 + 2_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(rBlocked.store.records['s-block'].bucket, 'review')
    const built = buildCards(rBlocked.store, [{ ...s1, rawState: 'waiting', updatedAt: t0 }], [])
    assert.equal(built.counts.needsDecision, 1)
    assert.equal(built.cards[0].needsDecision, true)
  })

  test('idle zero-write invariant: repeated unchanged polls return dirty === false', () => {
    const t0 = 1_700_000_000_000
    const live = [session({ id: 's-idle', updatedAt: t0 })]
    const first = reconcileSessions(emptyStore(), live, { now: t0 + 1_000, seedExistingDoneOnFirstRun: true })
    assert.equal(first.dirty, true)

    // 5 minutes of quiet polls: dirty MUST remain false on every poll!
    let store = first.store
    for (let min = 1; min <= 10; min += 1) {
      const res = reconcileSessions(store, live, {
        now: t0 + 1_000 + min * 60_000,
        seedExistingDoneOnFirstRun: true
      })
      assert.equal(res.dirty, false, `poll at +${min}m should be clean (dirty=false)`)
      store = res.store
    }

    // After >12h heartbeat interval, a single heartbeat persist is allowed.
    const after13h = reconcileSessions(store, live, {
      now: t0 + 13 * 60 * 60 * 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(after13h.dirty, true)
  })

  test('90-day retention and >7-day offline done compaction invariant', () => {
    const t0 = 1_700_000_000_000
    const sOld = session({ id: 's-90d', title: '历史归档任务', updatedAt: t0 })
    const store0 = markCardDone(emptyStore(), sOld, t0)

    // Offline at +8 days: compacted to lightweight anchor, ackCursor intact.
    const r8d = reconcileSessions(store0, [], { now: t0 + COMPACT_AFTER_MS + 86_400_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r8d.dirty, true)
    const compacted = r8d.store.records['s-90d']
    assert.ok(compacted)
    assert.equal(compacted.compacted, true)
    assert.equal(compacted.bucket, 'done')
    assert.equal(compacted.title, '历史归档任务')
    assert.ok(compacted.ackCursor?.replyHash)

    // Offline at +89 days: still anchored (does NOT resurrect when reopened with same reply!).
    const r89d = reconcileSessions(r8d.store, [], {
      now: t0 + PRUNE_AFTER_MS - 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.ok(r89d.store.records['s-90d'])
    const reopenSame = reconcileSessions(r89d.store, [sOld], {
      now: t0 + PRUNE_AFTER_MS - 80_000_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(reopenSame.store.records['s-90d'].bucket, 'done')

    // Offline past 90 days: pruned cleanly.
    const r91d = reconcileSessions(r8d.store, [], {
      now: t0 + PRUNE_AFTER_MS + 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r91d.store.records['s-90d'], undefined)
  })

  test('Snooze invariants: until_new_reply & until_time auto-wake, remove from review count, survive working flicker', () => {
    const t0 = 1_700_000_000_000
    const s1 = session({ id: 's-snz-reply', updatedAt: t0, lastAssistantMessage: '第一轮答复' })
    const s2 = session({ id: 's-snz-time', updatedAt: t0, lastAssistantMessage: '2小时后复查' })

    let store = snoozeCard(emptyStore(), s1, 'until_new_reply', t0 + 1_000)
    store = snoozeCard(store, s2, '2h', t0 + 1_000)

    const built = buildCards(store, [s1, s2], [])
    assert.equal(built.counts.review, 0)
    assert.equal(built.counts.snoozed, 2)

    // Working flicker on s1 with NO new reply returns to snoozed!
    const flicker = reconcileSessions(store, [{ ...s1, rawState: 'working' }, s2], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: true
    })
    const back = reconcileSessions(flicker.store, [s1, s2], {
      now: t0 + 40_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(back.store.records['s-snz-reply'].bucket, 'snoozed')
    assert.equal(back.store.records['s-snz-time'].bucket, 'snoozed')

    // 2h timer expires on s2 -> wakes into review automatically!
    const expired = reconcileSessions(back.store, [s1, s2], {
      now: t0 + 1_000 + 2 * 60 * 60 * 1000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(expired.store.records['s-snz-time'].bucket, 'review')
    assert.equal(expired.store.records['s-snz-reply'].bucket, 'snoozed')

    // Genuine new reply arrives on s1 -> wakes into review automatically!
    const newReply = reconcileSessions(
      expired.store,
      [{ ...s1, lastAssistantMessage: '第二轮全新方案已就绪。', updatedAt: t0 + 3 * 60 * 60 * 1000 }, s2],
      { now: t0 + 3 * 60 * 60 * 1000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newReply.store.records['s-snz-reply'].bucket, 'review')
    assert.equal(newReply.store.records['s-snz-reply'].snooze, null)

    // Manual unsnooze & tomorrow_9am calculation sanity.
    const tomorrow = computeSnoozeUntil('tomorrow_9am', Date.UTC(2026, 11, 11, 15, 30, 0))
    assert.equal(tomorrow.mode, 'until_time')
    assert.ok(tomorrow.untilAt && tomorrow.untilAt > Date.UTC(2026, 11, 11, 15, 30, 0))
    const manuallyWoken = unsnoozeCard(store, s1, t0 + 5_000)
    assert.equal(manuallyWoken.records['s-snz-reply'].bucket, 'review')
  })

  test('clearNonBlocking skips needsDecision cards and undoClearCards restores losslessly', () => {
    const t0 = 1_700_000_000_000
    const sDec = session({ id: 's-dec', rawState: 'waiting', updatedAt: t0 })
    const sRev1 = session({ id: 's-rev1', rawState: 'done', updatedAt: t0 })
    const sRev2 = session({ id: 's-rev2', rawState: 'done', updatedAt: t0 })
    const live = [sDec, sRev1, sRev2]

    const init = reconcileSessions(emptyStore(), live, { now: t0 + 1_000, seedExistingDoneOnFirstRun: false }).store
    assert.equal(init.records['s-dec'].bucket, 'review')
    assert.equal(init.records['s-rev1'].bucket, 'review')
    assert.equal(init.records['s-rev2'].bucket, 'review')
    const rev1SinceBefore = init.records['s-rev1'].reviewSinceAt

    const cleared = clearNonBlockingCards(init, live, ['s-dec', 's-rev1', 's-rev2'], t0 + 5_000)
    assert.deepEqual(cleared.clearedIds, ['s-rev1', 's-rev2'])
    assert.deepEqual(cleared.skippedDecisionIds, ['s-dec'])
    assert.equal(cleared.store.records['s-dec'].bucket, 'review')
    assert.equal(cleared.store.records['s-rev1'].bucket, 'done')
    assert.equal(cleared.store.records['s-rev2'].bucket, 'done')
    assert.ok(cleared.store.records['s-rev1'].ackCursor?.replyHash)

    const undone = undoClearCards(cleared.store, cleared.previousRecords)
    assert.equal(undone.records['s-rev1'].bucket, 'review')
    assert.equal(undone.records['s-rev2'].bucket, 'review')
    assert.equal(undone.records['s-rev1'].reviewSinceAt, rev1SinceBefore)
  })

  test('Replay Sample S1 & S5: multi-chat Bot resolves real titles & Home Chat without list[0] misbind, and separates Bot child worktrees', () => {
    const t0 = 1_700_000_000_000
    const oldTopicId = 'aaaa0001-0000-4000-8000-000000000001'
    const homeId = 'aaaa0001-0000-4000-8000-000000000002'
    const childWtWorkerId = 'aaaa0001-0000-4000-8000-000000000003'

    const rawSessions: LiveSession[] = [
      // Ordered with old topic chat at index 0 (exactly what broke original resolveBotHome!)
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
        // S5: Child worktree created by Bot (botHome === false, real repo)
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

    // Real topic titles & Home Chat normalization
    assert.equal(oldTopic.title, '1209｜优化｜前端路由缓存策略')
    assert.equal(oldTopic.isBotChat, true)
    assert.equal(oldTopic.isHomeChat, undefined)
    assert.equal(home.title, '主聊天')
    assert.equal(home.isBotChat, true)
    assert.equal(home.isHomeChat, true)

    // Local current-turn AI title override is preserved for Home Chat without breaking isHomeChat or child aggregation!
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

    // S1: Active child count propagates ONLY to real Home Chat (`home`), NOT to `list[0]` (`oldTopic`)!
    assert.equal(oldTopic.activeChildCount, 0)
    assert.equal(home.activeChildCount, 1)

    // S5: Child worktree worker is NOT mislabeled as a Bot Chat!
    assert.equal(worker.isBotChat, undefined)
    assert.equal(worker.botName, undefined)
    assert.equal(worker.ownerBotName, 'Nova')

    // Ambiguous multi-chat Bot with NO Home title and NO botMetaCache MUST NOT fall back to list[0]!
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

    // Providing authoritative botMetaCache resolves the exact homeChatId!
    const botMeta = new Map<string, BotChatsMeta>([
      ['Nova', { homeChatId: homeId, titlesById: new Map([[oldTopicId, '旧专题 A']]), fetchedAt: t0 }]
    ])
    const resolvedByMeta = applyWorktreeHierarchy(rawSessions, ambiguousWorktrees, [], t0, [], [], new Map(), botMeta)
    assert.equal(resolvedByMeta.find((s) => s.id === homeId)!.activeChildCount, 1)
    assert.equal(resolvedByMeta.find((s) => s.id === oldTopicId)!.activeChildCount, 0)
  })

  test('Replay Samples S2, S3, S4: legacy v1 read-only migration cleans lag-resurrected & stale cards while protecting recent review & waiting cards', () => {
    const now = Date.UTC(2026, 11, 11, 10, 4, 0)
    const H = 3600_000

    const live: LiveSession[] = [
      session({ id: 'sess-lag-1', title: '1209｜优化｜接口缓存', updatedAt: now - 48.5 * H, lastAssistantMessage: '两件事都处理完毕。' }),
      session({ id: 'sess-lag-2', title: '1208｜修复｜队列重试', updatedAt: now - 47.6 * H, lastAssistantMessage: '全部节点均已部署验证。' }),
      session({ id: 'sess-lag-3', title: '模块重命名重构', updatedAt: now - 67.4 * H, lastAssistantMessage: '已全部复审并合入主分支。' }),
      session({ id: 'sess-recent-1', title: '主聊天', updatedAt: now - 0.53 * H, lastAssistantMessage: '发布前清单检查已全部通过。' }),
      session({ id: 's-wait-old', title: '72小时前拍板卡', rawState: 'waiting', updatedAt: now - 72 * H, lastAssistantMessage: '请确认发布。' }),
      session({ id: 's-done-anchor', title: '已完成锚点', updatedAt: now - 10 * H, lastAssistantMessage: '已完成。' })
    ]

    const legacyV1 = {
      'review-store-v1': {
        version: 1,
        bootstrapped: true,
        records: {
          // S2: lag +10.42h & +9.51h -> M1
          'sess-lag-1': {
            id: 'sess-lag-1',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 48.5 * H,
            lastReplyHash: hashText('两件事都处理完毕。'),
            reviewSinceAt: now - 38.07 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now
          },
          'sess-lag-2': {
            id: 'sess-lag-2',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 47.6 * H,
            lastReplyHash: hashText('全部节点均已部署验证。'),
            reviewSinceAt: now - 38.07 * H,
            completedAt: null,
            pendingHumanTurn: true,
            lastSeenAt: now
          },
          // S3: lag +36.64h -> M1
          'sess-lag-3': {
            id: 'sess-lag-3',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 67.4 * H,
            lastReplyHash: hashText('已全部复审并合入主分支。'),
            reviewSinceAt: now - 30.73 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now
          },
          // S4: genuine recent review (0.53h, lag=0) -> KEEP
          'sess-recent-1': {
            id: 'sess-recent-1',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 0.53 * H,
            lastReplyHash: hashText('发布前清单检查已全部通过。'),
            reviewSinceAt: now - 0.53 * H,
            completedAt: null,
            pendingHumanTurn: true,
            lastSeenAt: now
          },
          // S4: 72h old waiting card -> P1 hard protect -> KEEP
          's-wait-old': {
            id: 's-wait-old',
            bucket: 'review',
            lastRawState: 'waiting',
            lastUpdatedAt: now - 72 * H,
            lastReplyHash: hashText('请确认发布。'),
            reviewSinceAt: now - 72 * H,
            completedAt: null,
            lastSeenAt: now
          },
          // Offline non-human recent review -> M3 clean
          'sess-off-1': {
            id: 'sess-off-1',
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: now - 0.53 * H,
            lastReplyHash: hashText('子任务回报'),
            reviewSinceAt: now - 0.53 * H,
            completedAt: null,
            pendingHumanTurn: false,
            lastSeenAt: now - 0.53 * H
          },
          // Offline working -> M4 clean
          'off-work-1': {
            id: 'off-work-1',
            bucket: 'working',
            lastRawState: 'working',
            lastUpdatedAt: now - 12 * H,
            lastReplyHash: '',
            reviewSinceAt: null,
            completedAt: null,
            lastSeenAt: now - 12 * H
          },
          // Legacy done anchor -> M5 preserve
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

    const { store, stats } = migrateLegacyV1Store(legacyV1, live, now)
    assert.equal(store.migratedFromLegacyV1, true)
    assert.equal(stats.reviewCleanedM1Lag, 3)
    assert.equal(stats.reviewCleanedM3Offline, 1)
    assert.equal(stats.workingOfflineCleanedM4, 1)
    assert.equal(stats.doneAnchorKeptM5, 1)
    assert.equal(stats.protectedNeedsDecision, 1)
    assert.equal(stats.reviewKept, 2)

    assert.equal(store.records['sess-lag-1'].bucket, 'done')
    assert.equal(store.records['sess-lag-2'].bucket, 'done')
    assert.equal(store.records['sess-lag-3'].bucket, 'done')
    assert.equal(store.records['sess-off-1'].bucket, 'done')
    assert.equal(store.records['off-work-1'].bucket, 'done')
    assert.equal(store.records['sess-recent-1'].bucket, 'review')
    assert.equal(store.records['s-wait-old'].bucket, 'review')
    assert.equal(store.records['s-done-anchor'].bucket, 'done')
    assert.equal(store.records['sess-lag-3'].ackCursor?.replyHash, normalizeReplyHash('已全部复审并合入主分支。'))

    // Subsequent reconcile with unchanged live sessions MUST NOT resurrect any cleaned card!
    const next = reconcileSessions(store, live, { now: now + 60_000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records['sess-lag-1'].bucket, 'done')
    assert.equal(next.store.records['sess-lag-2'].bucket, 'done')
    assert.equal(next.store.records['sess-lag-3'].bucket, 'done')
    assert.equal(next.store.records['sess-recent-1'].bucket, 'review')
    assert.equal(next.store.records['s-wait-old'].bucket, 'review')
    assert.equal(next.newlyInReview.length, 0)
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

    let store = markCardDone(emptyStore(), sDone, t0 + 1_000)
    store = snoozeCard(store, sSnoozed, 'until_new_reply', t0 + 1_000)
    const initialDoneCursor = { ...store.records[sDone.id].ackCursor! }

    // Transient external wait enters working while strictly preserving ackCursor & snooze.
    const rWait = reconcileSessions(
      store,
      [
        { ...sDone, waitingForExternal: true, updatedAt: t0 + 10_000 },
        { ...sSnoozed, waitingForExternal: true, updatedAt: t0 + 10_000 }
      ],
      { now: t0 + 10_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rWait.store.records[sDone.id].bucket, 'working')
    assert.deepEqual(rWait.store.records[sDone.id].ackCursor, initialDoneCursor)
    assert.equal(rWait.store.records[sSnoozed.id].bucket, 'working')
    assert.ok(rWait.store.records[sSnoozed.id].snooze)

    // External wait clears with NO new reply -> after 45s handoff grace, both restore done / snoozed without resurrection!
    const rClear1 = reconcileSessions(
      rWait.store,
      [
        { ...sDone, waitingForExternal: false, updatedAt: t0 + 15_000 },
        { ...sSnoozed, waitingForExternal: false, updatedAt: t0 + 15_000 }
      ],
      { now: t0 + 15_000, seedExistingDoneOnFirstRun: true }
    )
    const rAfterGrace = reconcileSessions(
      rClear1.store,
      [
        { ...sDone, waitingForExternal: false, updatedAt: t0 + 70_000 },
        { ...sSnoozed, waitingForExternal: false, updatedAt: t0 + 70_000 }
      ],
      { now: t0 + 70_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rAfterGrace.store.records[sDone.id].bucket, 'done')
    const afterGraceCursor = rAfterGrace.store.records[sDone.id].ackCursor!
    assert.equal(afterGraceCursor.replyHash, initialDoneCursor.replyHash)
    assert.ok(afterGraceCursor.turnAt >= initialDoneCursor.turnAt, 'ackCursor.turnAt must be strictly monotonic')
    assert.equal(rAfterGrace.store.records[sSnoozed.id].bucket, 'snoozed')
    assert.equal(rAfterGrace.newlyInReview.length, 0)

    // Once a genuine new reply arrives, done card wakes cleanly into review while keeping ackCursor monotonic.
    const rNewReply = reconcileSessions(
      rAfterGrace.store,
      [
        { ...sDone, waitingForExternal: false, lastAssistantMessage: '对方 Bot 已回传结果并完成最终验收。', updatedAt: t0 + 90_000 },
        { ...sSnoozed, waitingForExternal: false, updatedAt: t0 + 90_000 }
      ],
      { now: t0 + 90_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(rNewReply.store.records[sDone.id].bucket, 'review')
    assert.deepEqual(rNewReply.store.records[sDone.id].ackCursor, afterGraceCursor)
    assert.equal(rNewReply.store.records[sSnoozed.id].bucket, 'snoozed')
  })
})
