// Regression & replay tests for cross-Bot parent-child subtree state roll-up:
// - Breakpoint A: Active subtree (running child, active In-progress Bot item, waiting_external child,
//   or running grandchild workers at any depth) MUST unconditionally lock parent in Working.
// - Breakpoint B: Subtree completion/callback rolls up a completion watermark onto parent so that
//   even when parent replies `NO_REPLY` (no new visible text), parent pops back into Pending (unread)
//   until the owner explicitly marks read / completes AFTER that subtree completion.
// - Anti-resurrection: Historical completed parents, shared Home Chat reuse, and SQLite sec/ms skew
//   MUST NEVER false-trigger old cards back into Pending.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ackSessionInLedger,
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  fitLedgerV3ToBudget,
  markSessionReadInLedger,
  projectBoardModel,
  snoozeSessionInLedger,
  type RawSessionFact,
  type SessionIntentRecord,
  type UserIntentLedger
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeCrossBotEdge,
  makeSession,
  makeWorld
} from './invariantChecker'
import { normalizeLedgerV3, projectBoardSnapshotData } from '../../state'

describe('Cross-Bot Subtree Roll-up (Active Locking & Completion Watermark)', () => {
  test('Breakpoint A: parent idle (even previously completed) stays locked in Working when cross-Bot child holds waiting_external or active In-progress Bot item', () => {
    const t0 = BASE_TS
    const tMid = t0 + 60_000
    const PARENT = 'parent-coordbot'
    const CHILD = 'child-soy-topic'

    const parent = makeSession({
      id: PARENT,
      title: '父任务',
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      rawState: 'done',
      stateStartedAt: t0,
      updatedAt: t0 + 5_000,
      reply: '已通过独立新会话移交 🤖执行助手。'
    })
    const childWaitingExternal = makeSession({
      id: CHILD,
      title: '协调助手: 独立子任务',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: t0 + 10_000,
      updatedAt: t0 + 20_000,
      prompt: '──── From: ORCA_SESSION_ID:parent-coordbot (handoff) ──── 落地改造',
      reply: ''
    })
    const handoffEdge = makeCrossBotEdge({
      id: 'msg_handoff_wait',
      sourceSessionId: PARENT,
      targetSessionId: CHILD,
      purpose: 'handoff',
      rootKey: `${PARENT}:orca:rk1`,
      depth: 1,
      hasReply: true,
      repliedAt: t0 + 15_000,
      endedAt: null,
      createdAt: t0,
      lastAt: t0
    })

    // User clicked Done on parent right after dispatch.
    const ledger = ackSessionInLedger(createEmptyLedger(true), parent, t0 + 8_000)

    // Case A-1: Child is in `waiting_external` (e.g., waiting Bot item) while itself `rawState: 'done'`.
    const worldWait = makeWorld({
      capturedAt: tMid,
      rawSessions: [parent, childWaitingExternal],
      crossBotEdges: [handoffEdge],
      waitingExternalSessionIds: [CHILD]
    })
    const rWait = deriveBoardModel(worldWait, ledger, createEmptyCarryState(), tMid)
    const pWait = projectBoardModel(rWait.model)
    assertAllTwelveInvariants({ world: worldWait, prevLedger: ledger, result: rWait, projection: pWait, now: tMid, label: 'A-waiting-external' })

    assert.equal(rWait.model.sessionsById[CHILD].liveness, 'waiting_external')
    assert.equal(rWait.model.sessionsById[PARENT].liveness, 'running_bg_tasks', 'parent MUST lock into Working when mounted child is waiting_external')
    assert.equal(pWait.workingCards.some((c) => c.id === PARENT), true)
    assert.equal(pWait.doneCards.some((c) => c.id === PARENT), false)
    assert.equal(pWait.workingTree.nodesById[PARENT].childIds.includes(CHILD), true)
    assert.ok(rWait.model.sessionsById[PARENT].subtreeStats.running >= 1)

    // Case A-2: Child itself `rawState: 'done'` with 0 running workers yet, but holds an active `In progress` (`status='working'`) Bot item!
    const childWithWorkingItem: RawSessionFact = {
      ...childWaitingExternal,
      activeWorkingItemCount: 1
    }
    const worldItem = makeWorld({
      capturedAt: tMid + 5_000,
      rawSessions: [parent, childWithWorkingItem],
      crossBotEdges: [handoffEdge]
    })
    const rItem = deriveBoardModel(worldItem, ledger, createEmptyCarryState(), tMid + 5_000)
    const pItem = projectBoardModel(rItem.model)
    assertAllTwelveInvariants({ world: worldItem, prevLedger: ledger, result: rItem, projection: pItem, now: tMid + 5_000, label: 'A-working-item' })

    assert.equal(rItem.model.sessionsById[CHILD].liveness, 'running_bg_tasks', 'child holding active In-progress Bot item must stay running')
    assert.equal(rItem.model.sessionsById[PARENT].liveness, 'running_bg_tasks', 'parent MUST lock into Working when child holds active In-progress Bot item')
    assert.equal(pItem.workingCards.some((c) => c.id === PARENT), true)
    assert.equal(pItem.doneCards.some((c) => c.id === PARENT), false)
    assert.equal(pItem.workingTree.nodesById[PARENT].childIds.includes(CHILD), true)
  })

  test('Full production incident replay (4fc68db8 -> 1b2a03f3 -> 2 grandchild workers): locked in Working throughout execution & gaps, pops back to Pending (unread) on NO_REPLY completion, Mark Read keeps in Pending, Complete settles permanently', () => {
    const COORDBOT = '4fc68db8-a672-4c86-9ae8-a60c7572f41c'
    const WORKER_CHILD = '1b2a03f3-9711-41c5-9e38-064d3c47c3f1'
    const GC_SEOKIT = '867f985d-99c1-45ad-9d15-6fc87735dcf3'
    const GC_MONO = '419a3917-a9eb-428c-acde-31438c8db69e'

    const tDispatch = Date.parse('2026-12-20T18:59:17Z') // 02:59:17
    const tParentDone = Date.parse('2026-12-20T18:59:29.248Z') // 02:59:29
    const tOwnerPreAck = Date.parse('2026-12-20T18:59:40.000Z') // 02:59:40 (owner completed dispatch card early)
    const tWorkersStart = Date.parse('2026-12-20T19:01:48Z') // 03:01:48
    const tAcceptReplySec = Date.parse('2026-12-20T19:02:07Z') // 03:02:07 (msg_9128bfe01312)
    const tParentNoReply1 = Date.parse('2026-12-20T19:02:17.097Z') // 03:02:17 (CoordBot replied NO_REPLY)
    const tGap = Date.parse('2026-12-20T19:16:30.000Z') // 03:16:30 (between workers; Item #464 still working)
    const tItemClosedMs = Date.parse('2026-12-20T19:18:09.633Z') // 03:18:09.633 (Item #464 -> done)
    const tFinalReplySec = Date.parse('2026-12-20T19:18:09Z') // 03:18:09 (msg_36545dfd4ea7)
    const tEndedSec = Date.parse('2026-12-20T19:18:15Z') // 03:18:15 (bot_request_outcomes.ended_at)
    const tChildDoneMs = Date.parse('2026-12-20T19:18:15.407Z') // 03:18:15.407
    const tParentNoReply2 = Date.parse('2026-12-20T19:18:27.163Z') // 03:18:27.163 (CoordBot replied NO_REPLY!)

    const dispatchReplyText = '已通过独立新会话移交 🤖执行助手，完成后会回报。'

    const coordbotInitial = makeSession({
      id: COORDBOT,
      title: '接续 Codex 双仓效率优化',
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tDispatch,
      updatedAt: tParentDone,
      prompt: '全量一次到位',
      reply: dispatchReplyText
    })

    // Owner previously clicked Done on CoordBot right after dispatch.
    let ledger = ackSessionInLedger(createEmptyLedger(true), coordbotInitial, tOwnerPreAck)
    let carry = createEmptyCarryState()

    // Phase 1 (03:02:20): Soy child accepted (`msg_9128bfe01312`), is now `done` itself, holds Item #464 (`working`),
    // and supervises 2 running grandchild workers; CoordBot received `msg_9128` and replied `NO_REPLY` (reply unchanged).
    const coordbotAt0302: RawSessionFact = {
      ...coordbotInitial,
      rawState: 'done',
      updatedAt: tParentNoReply1,
      reply: dispatchReplyText // unchanged visible reply after NO_REPLY
    }
    const soyAt0302: RawSessionFact = makeSession({
      id: WORKER_CHILD,
      title: '协调助手: 接续 Codex (01a29483)：双仓 Agent 接手效率优化',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tAcceptReplySec + 4_000,
      updatedAt: tAcceptReplySec + 4_755,
      prompt: '──── From: ORCA_SESSION_ID:4FC68DB8 (handoff) ──── 双仓优化',
      reply: '',
      ownActiveChildCount: 2,
      activeWorkingItemCount: 1
    })
    const gc1Running = makeSession({
      id: GC_SEOKIT,
      title: 'docs-kit worker',
      workspace: 'docs-kit',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorkersStart,
      updatedAt: tParentNoReply1
    })
    const gc2Running = makeSession({
      id: GC_MONO,
      title: 'core-monorepo worker',
      workspace: 'core-monorepo',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorkersStart + 4_000,
      updatedAt: tParentNoReply1
    })
    const edgeRunning = makeCrossBotEdge({
      id: 'msg_69f6e8734aea',
      sourceSessionId: COORDBOT,
      targetSessionId: WORKER_CHILD,
      purpose: 'handoff',
      rootKey: `${COORDBOT}:orca:rk_464`,
      depth: 1,
      hasReply: true,
      repliedAt: tAcceptReplySec,
      endedAt: null,
      createdAt: tDispatch,
      lastAt: tDispatch
    })
    const worldPhase1 = makeWorld({
      capturedAt: tParentNoReply1 + 2_000,
      rawSessions: [coordbotAt0302, soyAt0302, gc1Running, gc2Running],
      orchestrationEdges: [
        { parentId: WORKER_CHILD, childId: GC_SEOKIT, dispatchId: 'ctx_5e74904a0ad0', active: true, createdAt: tWorkersStart },
        { parentId: WORKER_CHILD, childId: GC_MONO, dispatchId: 'ctx_f2915e01c90d', active: true, createdAt: tWorkersStart + 4_000 }
      ],
      crossBotEdges: [edgeRunning]
    })

    const r1 = deriveBoardModel(worldPhase1, ledger, carry, tParentNoReply1 + 2_000)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: worldPhase1, prevLedger: ledger, result: r1, projection: p1, now: tParentNoReply1 + 2_000, label: 'repro-phase1-running' })

    // Breakpoint A verification: CoordBot MUST be locked in Working, NOT Done, NOT prematurely Pending!
    assert.equal(r1.model.sessionsById[COORDBOT].liveness, 'running_bg_tasks')
    assert.equal(p1.workingCards.some((c) => c.id === COORDBOT), true)
    assert.equal(p1.doneCards.some((c) => c.id === COORDBOT), false)
    assert.equal(p1.reviewCards.some((c) => c.id === COORDBOT), false, 'must NOT prematurely pop to Pending on acceptance status reply while running')
    assert.equal(r1.model.sessionsById[COORDBOT].subtreeStats.running, 3)
    assert.deepEqual(p1.workingTree.nodesById[COORDBOT].childIds, [WORKER_CHILD])
    assert.equal(p1.workingTree.nodesById[WORKER_CHILD].childIds.length, 2)
    // Snapshot projection shows active child count & child IDs for expand view.
    const snap1 = projectBoardSnapshotData(r1.model, { hiddenWorkspaces: [] })
    const parentCard1 = snap1.cards.find((c) => c.id === COORDBOT)!
    assert.equal(parentCard1.bucket, 'working')
    assert.equal(parentCard1.activeChildCount, 3)
    assert.deepEqual(parentCard1.childSessionIds, [WORKER_CHILD])

    ledger = r1.ledger
    carry = r1.carryState

    // Phase 2 (03:16:30): Both initial workers finished, WorkerBot is transiently `done` before spawning follow-up worker,
    // ONLY Item #464 (`activeWorkingItemCount: 1`) is still open -> CoordBot MUST STAY locked in Working!
    const worldPhase2 = makeWorld({
      capturedAt: tGap,
      rawSessions: [
        coordbotAt0302,
        { ...soyAt0302, ownActiveChildCount: 0, activeWorkingItemCount: 1, updatedAt: tGap - 5_000 },
        { ...gc1Running, rawState: 'done', updatedAt: tGap - 29_000 },
        { ...gc2Running, rawState: 'done', updatedAt: tGap - 500_000 }
      ],
      orchestrationEdges: [
        { parentId: WORKER_CHILD, childId: GC_SEOKIT, dispatchId: 'ctx_5e74904a0ad0', active: false, createdAt: tWorkersStart },
        { parentId: WORKER_CHILD, childId: GC_MONO, dispatchId: 'ctx_f2915e01c90d', active: false, createdAt: tWorkersStart + 4_000 }
      ],
      crossBotEdges: [edgeRunning]
    })
    const r2 = deriveBoardModel(worldPhase2, ledger, carry, tGap)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: worldPhase2, prevLedger: ledger, prevCarry: carry, result: r2, projection: p2, now: tGap, label: 'repro-phase2-gap' })
    assert.equal(r2.model.sessionsById[COORDBOT].liveness, 'running_bg_tasks', 'parent must stay Working during worker gap while child Item #464 is In progress')
    assert.equal(p2.workingCards.some((c) => c.id === COORDBOT), true)
    assert.equal(p2.doneCards.some((c) => c.id === COORDBOT), false)

    ledger = r2.ledger
    carry = r2.carryState

    // Phase 3 (03:18:30): Everything finished! Item #464 closed -> done (`tItemClosedMs`), `msg_36545dfd4ea7` delivered
    // (`repliedAt = tFinalReplySec`, `endedAt = tEndedSec`), WorkerBot finished (`tChildDoneMs`), and CoordBot replied `NO_REPLY`
    // (same old `dispatchReplyText`, NO new visible assistant text!).
    const coordbotAt0318: RawSessionFact = {
      ...coordbotAt0302,
      rawState: 'done',
      updatedAt: tParentNoReply2,
      reply: dispatchReplyText // EXACT same replyHash as pre-acked dispatch turn!
    }
    const soyDone: RawSessionFact = {
      ...soyAt0302,
      rawState: 'done',
      ownActiveChildCount: 0,
      activeWorkingItemCount: 0,
      latestClosedItemAt: tItemClosedMs,
      stateStartedAt: tChildDoneMs,
      updatedAt: tChildDoneMs,
      turnCompleted: true
    }
    const edgeEnded = {
      ...edgeRunning,
      hasReply: true,
      repliedAt: tFinalReplySec,
      endedAt: tEndedSec
    }
    const worldPhase3 = makeWorld({
      capturedAt: tParentNoReply2 + 3_000,
      rawSessions: [
        coordbotAt0318,
        soyDone,
        { ...gc1Running, rawState: 'done', updatedAt: tItemClosedMs - 30_000 },
        { ...gc2Running, rawState: 'done', updatedAt: tItemClosedMs - 500_000 }
      ],
      orchestrationEdges: [
        { parentId: WORKER_CHILD, childId: GC_SEOKIT, dispatchId: 'ctx_5e74904a0ad0', active: false, createdAt: tWorkersStart },
        { parentId: WORKER_CHILD, childId: GC_MONO, dispatchId: 'ctx_f2915e01c90d', active: false, createdAt: tWorkersStart + 4_000 }
      ],
      crossBotEdges: [edgeEnded]
    })

    const r3 = deriveBoardModel(worldPhase3, ledger, carry, tParentNoReply2 + 3_000)
    const p3 = projectBoardModel(r3.model)
    assertAllTwelveInvariants({ world: worldPhase3, prevLedger: ledger, prevCarry: carry, result: r3, projection: p3, now: tParentNoReply2 + 3_000, label: 'repro-phase3-completed-noreply' })

    // Breakpoint B verification:
    // 1. CoordBot MUST pop back into Pending (`reviewCards`) with Unread red dot (`attention === 'unread'`)!
    assert.equal(r3.model.sessionsById[COORDBOT].liveness, 'idle')
    assert.equal(r3.model.sessionsById[COORDBOT].attention, 'unread', 'parent MUST pop to Pending (unread) after delegated subtree finishes even on NO_REPLY')
    assert.equal(p3.unreadReviewCards.some((c) => c.id === COORDBOT), true)
    assert.equal(p3.doneCards.some((c) => c.id === COORDBOT), false)
    // 2. Dedicated non-home child WorkerBot stays folded/acked (v0.10.10) and NEVER pops a duplicate Pending card!
    assert.equal(r3.model.sessionsById[WORKER_CHILD].parentEdge?.parentId, COORDBOT)
    assert.equal(r3.model.sessionsById[WORKER_CHILD].attention, 'acked')
    assert.equal(p3.reviewCards.some((c) => c.id === WORKER_CHILD), false)

    // Phase 4 (03:19:00): Owner clicks Mark Read -> red dot clears (`read`), card STAYS in Pending!
    const tMarkRead = tParentNoReply2 + 33_000
    const coordbotEntity3 = r3.model.sessionsById[COORDBOT]
    const ledgerAfterRead = markSessionReadInLedger(
      r3.ledger,
      {
        id: COORDBOT,
        reply: coordbotEntity3.reply,
        replyHash: coordbotEntity3.replyHash,
        normalizedReplyHash: coordbotEntity3.normalizedReplyHash,
        prompt: coordbotEntity3.prompt,
        updatedAt: coordbotEntity3.updatedAt,
        subtreeCompletedAt: coordbotEntity3.subtreeCompletedAt
      },
      tMarkRead
    )
    const r4 = deriveBoardModel(worldPhase3, ledgerAfterRead, r3.carryState, tMarkRead)
    const p4 = projectBoardModel(r4.model)
    assertAllTwelveInvariants({ world: worldPhase3, prevLedger: ledgerAfterRead, prevCarry: r3.carryState, result: r4, projection: p4, now: tMarkRead, label: 'repro-phase4-mark-read' })
    assert.equal(r4.model.sessionsById[COORDBOT].attention, 'read', 'Mark Read must clear red dot while keeping parent in Pending')
    assert.equal(p4.readPendingCards.some((c) => c.id === COORDBOT), true)
    assert.equal(p4.unreadReviewCards.some((c) => c.id === COORDBOT), false)
    assert.equal(p4.doneCards.some((c) => c.id === COORDBOT), false)

    // Phase 5 (03:20:00): Owner explicitly clicks Complete -> moves to Done and NEVER resurrects on refresh/restart!
    const tComplete = tMarkRead + 60_000
    const ledgerAfterDone = ackSessionInLedger(
      r4.ledger,
      {
        id: COORDBOT,
        reply: coordbotEntity3.reply,
        replyHash: coordbotEntity3.replyHash,
        normalizedReplyHash: coordbotEntity3.normalizedReplyHash,
        prompt: coordbotEntity3.prompt,
        updatedAt: coordbotEntity3.updatedAt,
        subtreeCompletedAt: coordbotEntity3.subtreeCompletedAt
      },
      tComplete
    )
    const r5 = deriveBoardModel(worldPhase3, ledgerAfterDone, r4.carryState, tComplete)
    const p5 = projectBoardModel(r5.model)
    assertAllTwelveInvariants({ world: worldPhase3, prevLedger: ledgerAfterDone, prevCarry: r4.carryState, result: r5, projection: p5, now: tComplete, label: 'repro-phase5-complete' })
    assert.equal(r5.model.sessionsById[COORDBOT].attention, 'acked')
    assert.equal(p5.doneCards.some((c) => c.id === COORDBOT), true)
    assert.equal(p5.reviewCards.some((c) => c.id === COORDBOT), false)

    // Simulate plugin restart (fresh empty carryState) + later poll -> must stay Done permanently!
    const rRestart = deriveBoardModel(worldPhase3, ledgerAfterDone, createEmptyCarryState(), tComplete + 300_000)
    const pRestart = projectBoardModel(rRestart.model)
    assert.equal(rRestart.model.sessionsById[COORDBOT].attention, 'acked')
    assert.equal(pRestart.doneCards.some((c) => c.id === COORDBOT), true)
    assert.equal(pRestart.reviewCards.some((c) => c.id === COORDBOT), false)
  })

  test('Breakpoint B (silent parent): parent with empty/NO_REPLY lastAssistantMessage still pops to Pending (unread) when delegated subtree finishes', () => {
    const t0 = BASE_TS
    const tDone = t0 + 120_000
    const PARENT = 'silent-parent'
    const CHILD = 'silent-child'

    const parent = makeSession({
      id: PARENT,
      botName: '协调助手',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: tDone + 2_000,
      reply: 'NO_REPLY'
    })
    const child = makeSession({
      id: CHILD,
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDone,
      updatedAt: tDone,
      turnCompleted: true,
      reply: ''
    })
    const edge = makeCrossBotEdge({
      id: 'msg_silent_done',
      sourceSessionId: PARENT,
      targetSessionId: CHILD,
      purpose: 'handoff',
      hasReply: true,
      repliedAt: tDone - 1_000,
      endedAt: tDone,
      createdAt: t0,
      lastAt: t0
    })

    const world = makeWorld({
      capturedAt: tDone + 5_000,
      rawSessions: [parent, child],
      crossBotEdges: [edge]
    })
    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tDone + 5_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: tDone + 5_000, label: 'B-silent-parent' })

    assert.equal(res.model.sessionsById[PARENT].attention, 'unread')
    assert.equal(proj.unreadReviewCards.some((c) => c.id === PARENT), true)
    assert.equal(proj.reviewCards.some((c) => c.id === CHILD), false)
  })

  test('Anti-resurrection boundary: historical completed parents (shared Home Chat reuse, legacy storage without ackedAt, snoozed parents, and SQLite sec/ms alignment) NEVER false-trigger back into Pending', () => {
    const tOldHandoff = BASE_TS - 4 * 60 * 60_000
    const tOldEndSec = BASE_TS - 3 * 60 * 60_000
    const tOldParentUpd = tOldEndSec - 28_000 // mirrors real b2e49540: parent.updatedAt 28s before ended_at
    const tOldOwnerDone = tOldEndSec + 7 * 60 * 60_000 // owner clicked Done hours later (`lastSeenAt` in legacy storage)
    const tHomeReuseNow = tOldOwnerDone + 600_000 // shared Home Chat handled unrelated newer chats!

    const OLD_PARENT_HOME_DELEGATE = 'f9920db2-a48e-4caa-b4f0-c8631fb26da2'
    const OLD_PARENT_LEGACY_GAP = 'b2e49540-8848-4d09-8914-1433049d21f6'
    const SNOOZED_PARENT = '8d5c28ee-ac11-48aa-b225-c0b725dee661'
    const SHARED_HOME_CHAT = '0009d7e6-972d-4454-aa8f-c0df55c9d41a'
    const OLD_DEDICATED_CHILD = '84e9c295-80e1-4b49-b533-e92a607802bd'

    const oldParent1 = makeSession({
      id: OLD_PARENT_HOME_DELEGATE,
      botName: '协调助手',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: tOldEndSec + 22_000,
      reply: '旧任务 1 已交付。'
    })
    const oldParent2 = makeSession({
      id: OLD_PARENT_LEGACY_GAP,
      botName: '协调助手',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: tOldParentUpd,
      reply: '旧任务 2 已交付。'
    })
    const snoozedParent = makeSession({
      id: SNOOZED_PARENT,
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'done',
      updatedAt: tOldEndSec + 50_000,
      reply: '暂缓中的旧巡检。'
    })
    const sharedHome = makeSession({
      id: SHARED_HOME_CHAT,
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'done',
      updatedAt: tHomeReuseNow,
      latestClosedItemAt: tHomeReuseNow - 1_000,
      reply: '刚处理完另一个完全无关的对话。'
    })
    const oldDedicatedChild = makeSession({
      id: OLD_DEDICATED_CHILD,
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tOldEndSec + 767,
      updatedAt: tOldEndSec + 767,
      reply: '旧子任务已完成。'
    })

    // Construct legacy v3 ledger (WITHOUT new `ackedAt` field, mirroring pre-upgrade storage.json!).
    const legacyIntent1: SessionIntentRecord = {
      id: OLD_PARENT_HOME_DELEGATE,
      ackCursor: { replyHash: 'old1', rawReplyHash: 'old1', turnAt: tOldEndSec + 22_000 },
      readCursor: { replyHash: 'old1', rawReplyHash: 'old1', turnAt: tOldEndSec + 22_000 },
      readAt: tOldEndSec + 42_000,
      lastSeenAt: tOldEndSec + 42_000
    }
    const legacyIntent2: SessionIntentRecord = {
      id: OLD_PARENT_LEGACY_GAP,
      ackCursor: { replyHash: 'old2', rawReplyHash: 'old2', turnAt: tOldParentUpd },
      readCursor: { replyHash: 'old2', rawReplyHash: 'old2', turnAt: tOldParentUpd },
      readAt: tOldOwnerDone,
      lastSeenAt: tOldOwnerDone
    }
    // Properly match reply hashes on oldParent1 & oldParent2 as stored in production ledger.
    let ledger: UserIntentLedger = {
      version: 3,
      bootstrapped: true,
      sessionIntents: {
        [OLD_PARENT_HOME_DELEGATE]: {
          ...legacyIntent1,
          ackCursor: { ...legacyIntent1.ackCursor!, replyHash: null, rawReplyHash: null }
        },
        [OLD_PARENT_LEGACY_GAP]: {
          ...legacyIntent2,
          ackCursor: { ...legacyIntent2.ackCursor!, replyHash: null, rawReplyHash: null }
        }
      },
      decisionIntents: {}
    }
    // Use real hashes for oldParent1/2 while keeping legacy shape (no `ackedAt`, `lastSeenAt` preserved).
    const ack1 = ackSessionInLedger(createEmptyLedger(true), oldParent1, tOldEndSec + 42_000).sessionIntents[OLD_PARENT_HOME_DELEGATE]
    const ack2 = ackSessionInLedger(createEmptyLedger(true), oldParent2, tOldOwnerDone).sessionIntents[OLD_PARENT_LEGACY_GAP]
    const { ackedAt: _drop1, ...legacyAck1 } = ack1 as SessionIntentRecord & { ackedAt?: number | null }
    const { ackedAt: _drop2, ...legacyAck2 } = ack2 as SessionIntentRecord & { ackedAt?: number | null }
    ledger = {
      version: 3,
      bootstrapped: true,
      sessionIntents: {
        [OLD_PARENT_HOME_DELEGATE]: { ...legacyAck1, readAt: tOldEndSec + 42_000, lastSeenAt: tOldEndSec + 42_000 },
        [OLD_PARENT_LEGACY_GAP]: { ...legacyAck2, readAt: tOldOwnerDone, lastSeenAt: tOldOwnerDone }
      },
      decisionIntents: {}
    }
    ledger = snoozeSessionInLedger(ledger, snoozedParent, 'until_new_reply', null, tOldEndSec + 60_000)
    ledger = ackSessionInLedger(ledger, sharedHome, tHomeReuseNow + 1_000)

    const world = makeWorld({
      capturedAt: tHomeReuseNow + 5_000,
      rawSessions: [oldParent1, oldParent2, snoozedParent, sharedHome, oldDedicatedChild],
      crossBotEdges: [
        makeCrossBotEdge({
          id: 'msg_old_1',
          sourceSessionId: OLD_PARENT_HOME_DELEGATE,
          targetSessionId: SHARED_HOME_CHAT,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tOldEndSec,
          endedAt: null,
          createdAt: tOldHandoff,
          lastAt: tOldHandoff
        }),
        makeCrossBotEdge({
          id: 'msg_old_2',
          sourceSessionId: OLD_PARENT_LEGACY_GAP,
          targetSessionId: SHARED_HOME_CHAT,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tOldEndSec - 10_000,
          endedAt: tOldEndSec,
          createdAt: tOldHandoff,
          lastAt: tOldHandoff
        }),
        makeCrossBotEdge({
          id: 'msg_old_3',
          sourceSessionId: SNOOZED_PARENT,
          targetSessionId: OLD_DEDICATED_CHILD,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tOldEndSec - 11_000,
          endedAt: tOldEndSec,
          createdAt: tOldHandoff,
          lastAt: tOldHandoff
        })
      ]
    })

    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tHomeReuseNow + 5_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: tHomeReuseNow + 5_000, label: 'anti-resurrection' })

    assert.equal(res.model.sessionsById[OLD_PARENT_HOME_DELEGATE].attention, 'acked', 'shared Home Chat later reuse must NEVER resurrect old completed parent')
    assert.equal(res.model.sessionsById[OLD_PARENT_LEGACY_GAP].attention, 'acked', 'legacy completed parent (lastSeenAt > endedAt) must NEVER resurrect')
    assert.equal(res.model.sessionsById[SNOOZED_PARENT].attention, 'snoozed', 'snoozed parent with older child completion must stay snoozed')
    assert.equal(proj.reviewCards.length, 0, 'zero historical cards may resurrect into Pending')

    // Now simulate a BRAND NEW delegated child finishing on the snoozed parent AFTER snooze -> MUST wake into Pending (unread)!
    const tNewWake = tHomeReuseNow + 60_000
    const newChild = makeSession({
      id: 'new-dedicated-child',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tNewWake,
      updatedAt: tNewWake,
      turnCompleted: true,
      reply: ''
    })
    const worldWake = makeWorld({
      ...world,
      capturedAt: tNewWake + 2_000,
      rawSessions: [...world.rawSessions, newChild],
      crossBotEdges: [
        ...world.crossBotEdges,
        makeCrossBotEdge({
          id: 'msg_new_wake',
          sourceSessionId: SNOOZED_PARENT,
          targetSessionId: newChild.id,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tNewWake - 500,
          endedAt: tNewWake,
          createdAt: tNewWake - 30_000,
          lastAt: tNewWake - 30_000
        })
      ]
    })
    const rWake = deriveBoardModel(worldWake, res.ledger, res.carryState, tNewWake + 2_000)
    const pWake = projectBoardModel(rWake.model)
    assertAllTwelveInvariants({ world: worldWake, prevLedger: res.ledger, prevCarry: res.carryState, result: rWake, projection: pWake, now: tNewWake + 2_000, label: 'snooze-wake-on-new-subtree-done' })
    assert.equal(rWake.model.sessionsById[SNOOZED_PARENT].attention, 'unread', 'brand new subtree completion MUST wake snoozed parent into Pending')
    assert.equal(pWake.unreadReviewCards.some((c) => c.id === SNOOZED_PARENT), true)
  })

  test('Zero-resurrect baseline alignment (no 24h magic window): pre-upgrade legacy done parents from 5m, 1h, 6h, and 3d ago ALL stay Done on upgrade, while a subsequent NEW child completion (even on NO_REPLY) wakes parent to Pending -> Mark Read -> permanent Done', () => {
    const tUpgrade = BASE_TS + 72 * 60 * 60_000
    const agesMs = [
      { id: 'legacy-done-5m', ackAgo: 10 * 60_000, childDoneAgo: 5 * 60_000 },
      { id: 'legacy-done-1h', ackAgo: 75 * 60_000, childDoneAgo: 60 * 60_000 },
      { id: 'legacy-done-6h', ackAgo: 6 * 60 * 60_000 + 15_000, childDoneAgo: 6 * 60 * 60_000 },
      { id: 'legacy-done-3d', ackAgo: 72 * 60 * 60_000 + 60_000, childDoneAgo: 71 * 60 * 60_000 }
    ]

    const legacyParents: RawSessionFact[] = []
    const legacyEdges = []
    const legacyIntents: Record<string, SessionIntentRecord> = {}

    for (const row of agesMs) {
      const ackAt = tUpgrade - row.ackAgo
      const childDoneAt = tUpgrade - row.childDoneAgo
      const parent = makeSession({
        id: row.id,
        botName: '协调助手',
        isBotChat: true,
        origin: 'bot_topic',
        rawState: 'done',
        updatedAt: childDoneAt + 5_000,
        reply: `旧版已移交并完结 (${row.id})。`
      })
      legacyParents.push(parent)
      // Simulate pre-v0.10.19 legacy ledger entry: `ackCursor` exists from before child finished, NO `ackedAt`,
      // and even simulate a later `readCursor` (like real `8d5c28ee`) so legacy `lastSeenAt` fallback wouldn't match!
      const baseAck = ackSessionInLedger(
        createEmptyLedger(true),
        { ...parent, updatedAt: ackAt - 5_000 },
        ackAt
      ).sessionIntents[row.id]
      const { ackedAt: _omit, ...withoutAckedAt } = baseAck as SessionIntentRecord & { ackedAt?: number | null }
      legacyIntents[row.id] = {
        ...withoutAckedAt,
        readCursor: { ...withoutAckedAt.ackCursor!, turnAt: ackAt + 1_000 },
        readAt: ackAt + 2_000,
        lastSeenAt: ackAt + 2_000
      }
      legacyEdges.push(
        makeCrossBotEdge({
          id: `msg_${row.id}`,
          sourceSessionId: row.id,
          targetSessionId: `child_${row.id}`,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: childDoneAt - 2_000,
          endedAt: childDoneAt,
          createdAt: ackAt - 30_000,
          lastAt: ackAt - 30_000
        })
      )
    }

    // Legacy v3 ledger WITHOUT `subtreeWatermarkBaselineAt` and WITHOUT `ackedAt`.
    const legacyLedger: UserIntentLedger = {
      version: 3,
      bootstrapped: true,
      sessionIntents: legacyIntents,
      decisionIntents: {}
    }

    const worldUpgrade = makeWorld({
      capturedAt: tUpgrade,
      rawSessions: legacyParents,
      crossBotEdges: legacyEdges
    })

    // Step 1: First derivation after upgrade aligns `subtreeWatermarkBaselineAt` once and resurrects ZERO cards!
    const rUpgrade = deriveBoardModel(worldUpgrade, legacyLedger, createEmptyCarryState(), tUpgrade)
    const pUpgrade = projectBoardModel(rUpgrade.model)
    assertAllTwelveInvariants({ world: worldUpgrade, prevLedger: legacyLedger, result: rUpgrade, projection: pUpgrade, now: tUpgrade, label: 'upgrade-zero-resurrect' })

    assert.equal(rUpgrade.ledgerDirty, true, 'first upgrade pass must persist one-time subtreeWatermarkBaselineAt')
    assert.equal(rUpgrade.ledger.subtreeWatermarkBaselineAt, tUpgrade)
    for (const row of agesMs) {
      assert.equal(
        rUpgrade.model.sessionsById[row.id].attention,
        'acked',
        `${row.id} completed before upgrade MUST stay Done (never resurrect into Pending)`
      )
      assert.equal(pUpgrade.reviewCards.some((c) => c.id === row.id), false)
      // Verify legacy ackCursor was NOT destroyed or mutated.
      assert.deepEqual(rUpgrade.ledger.sessionIntents[row.id].ackCursor, legacyIntents[row.id].ackCursor)
    }
    assert.equal(pUpgrade.reviewCards.length, 0, 'ZERO pre-upgrade completed cards (5m/1h/6h/3d) may flood Pending')

    // Step 2: Later (even on a previously legacy-acked card `legacy-done-5m`), a BRAND NEW cross-Bot subtask runs & finishes
    // AFTER `tUpgrade`, and parent replies only `NO_REPLY` (reply unchanged) -> MUST wake parent into Pending (unread)!
    const tNewDispatch = tUpgrade + 5 * 60_000
    const tNewDone = tUpgrade + 15 * 60_000
    const NEW_CHILD = 'new-post-upgrade-child'
    const wokenParentId = 'legacy-done-5m'

    const worldNewRunning = makeWorld({
      capturedAt: tNewDispatch + 30_000,
      rawSessions: [
        ...legacyParents,
        makeSession({
          id: NEW_CHILD,
          botName: '🤖执行助手',
          isBotChat: true,
          isHomeChat: false,
          origin: 'bot_topic',
          hadHumanInteraction: false,
          rawState: 'working',
          stateStartedAt: tNewDispatch,
          updatedAt: tNewDispatch + 30_000,
          prompt: `──── From: ORCA_SESSION_ID:${wokenParentId} (handoff) ──── 升级后新派单`,
          reply: ''
        })
      ],
      crossBotEdges: [
        ...legacyEdges,
        makeCrossBotEdge({
          id: 'msg_new_post_upgrade',
          sourceSessionId: wokenParentId,
          targetSessionId: NEW_CHILD,
          purpose: 'handoff',
          hasReply: false,
          repliedAt: null,
          endedAt: null,
          createdAt: tNewDispatch,
          lastAt: tNewDispatch
        })
      ]
    })
    const rNewRun = deriveBoardModel(worldNewRunning, rUpgrade.ledger, rUpgrade.carryState, tNewDispatch + 30_000)
    assert.equal(rNewRun.model.sessionsById[wokenParentId].liveness, 'running_bg_tasks', 'parent must lock in Working while new post-upgrade child runs')

    const worldNewDone = makeWorld({
      capturedAt: tNewDone + 5_000,
      rawSessions: [
        ...legacyParents.map((p) => (p.id === wokenParentId ? { ...p, updatedAt: tNewDone + 2_000 } : p)),
        makeSession({
          id: NEW_CHILD,
          botName: '🤖执行助手',
          isBotChat: true,
          isHomeChat: false,
          origin: 'bot_topic',
          hadHumanInteraction: false,
          rawState: 'done',
          stateStartedAt: tNewDone,
          updatedAt: tNewDone,
          turnCompleted: true,
          prompt: `──── From: ORCA_SESSION_ID:${wokenParentId} (handoff) ──── 升级后新派单`,
          reply: ''
        })
      ],
      crossBotEdges: [
        ...legacyEdges,
        makeCrossBotEdge({
          id: 'msg_new_post_upgrade',
          sourceSessionId: wokenParentId,
          targetSessionId: NEW_CHILD,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tNewDone - 1_000,
          endedAt: tNewDone,
          createdAt: tNewDispatch,
          lastAt: tNewDispatch
        })
      ]
    })

    const rNewDone = deriveBoardModel(worldNewDone, rNewRun.ledger, rNewRun.carryState, tNewDone + 5_000)
    const pNewDone = projectBoardModel(rNewDone.model)
    assertAllTwelveInvariants({ world: worldNewDone, prevLedger: rNewRun.ledger, prevCarry: rNewRun.carryState, result: rNewDone, projection: pNewDone, now: tNewDone + 5_000, label: 'post-upgrade-new-done-wakes' })

    assert.equal(rNewDone.model.sessionsById[wokenParentId].attention, 'unread', 'brand new post-upgrade child completion MUST wake legacy parent into Pending (unread) even on NO_REPLY')
    assert.equal(pNewDone.unreadReviewCards.some((c) => c.id === wokenParentId), true)
    assert.equal(pNewDone.reviewCards.some((c) => c.id === NEW_CHILD), false, 'dedicated non-home child must not duplicate in Pending')
    // All other legacy cards remain untouched in Done!
    for (const other of ['legacy-done-1h', 'legacy-done-6h', 'legacy-done-3d']) {
      assert.equal(rNewDone.model.sessionsById[other].attention, 'acked')
    }

    // Step 3: Mark Read -> clears red dot while staying in Pending; Complete -> permanently Done!
    const wokenEntity = rNewDone.model.sessionsById[wokenParentId]
    const ledgerRead = markSessionReadInLedger(
      rNewDone.ledger,
      {
        id: wokenParentId,
        reply: wokenEntity.reply,
        replyHash: wokenEntity.replyHash,
        normalizedReplyHash: wokenEntity.normalizedReplyHash,
        prompt: wokenEntity.prompt,
        updatedAt: wokenEntity.updatedAt,
        subtreeCompletedAt: wokenEntity.subtreeCompletedAt
      },
      tNewDone + 10_000
    )
    const rRead = deriveBoardModel(worldNewDone, ledgerRead, rNewDone.carryState, tNewDone + 10_000)
    assert.equal(rRead.model.sessionsById[wokenParentId].attention, 'read')

    const ledgerDone = ackSessionInLedger(
      rRead.ledger,
      {
        id: wokenParentId,
        reply: wokenEntity.reply,
        replyHash: wokenEntity.replyHash,
        normalizedReplyHash: wokenEntity.normalizedReplyHash,
        prompt: wokenEntity.prompt,
        updatedAt: wokenEntity.updatedAt,
        subtreeCompletedAt: wokenEntity.subtreeCompletedAt
      },
      tNewDone + 20_000
    )
    const rDone = deriveBoardModel(worldNewDone, ledgerDone, createEmptyCarryState(), tNewDone + 60_000)
    assert.equal(rDone.model.sessionsById[wokenParentId].attention, 'acked')
  })

  test('Upgrade while child is still running + storage round-trip: running legacy parent wakes when child finishes after upgrade, and normalizeLedgerV3/fitLedgerV3ToBudget preserve subtreeWatermarkBaselineAt & ackedAt', () => {
    const tDispatch = BASE_TS
    const tPreAck = tDispatch + 10_000
    const tUpgrade = tDispatch + 60_000
    const tChildFinish = tUpgrade + 120_000
    const PARENT = 'legacy-running-parent'
    const CHILD = 'legacy-running-child'

    const parent = makeSession({
      id: PARENT,
      botName: '协调助手',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: tDispatch + 5_000,
      reply: '已移交执行助手执行。'
    })
    const baseAck = ackSessionInLedger(createEmptyLedger(true), parent, tPreAck).sessionIntents[PARENT]
    const { ackedAt: _omit, ...legacyIntent } = baseAck as SessionIntentRecord & { ackedAt?: number | null }
    const legacyLedger: UserIntentLedger = {
      version: 3,
      bootstrapped: true,
      sessionIntents: { [PARENT]: legacyIntent },
      decisionIntents: {}
    }

    const childRunning = makeSession({
      id: CHILD,
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tDispatch + 2_000,
      updatedAt: tUpgrade,
      prompt: `──── From: ORCA_SESSION_ID:${PARENT} (handoff) ──── 升级期间持续运行`,
      reply: ''
    })
    const openEdge = makeCrossBotEdge({
      id: 'msg_running_across_upgrade',
      sourceSessionId: PARENT,
      targetSessionId: CHILD,
      purpose: 'handoff',
      hasReply: false,
      repliedAt: null,
      endedAt: null,
      createdAt: tDispatch,
      lastAt: tDispatch
    })

    // At upgrade time, child is still running -> parent stays locked in Working, baseline stamped at tUpgrade.
    const worldUpgrade = makeWorld({
      capturedAt: tUpgrade,
      rawSessions: [parent, childRunning],
      crossBotEdges: [openEdge]
    })
    const rUp = deriveBoardModel(worldUpgrade, legacyLedger, createEmptyCarryState(), tUpgrade)
    assert.equal(rUp.model.sessionsById[PARENT].liveness, 'running_bg_tasks')
    assert.equal(rUp.ledger.subtreeWatermarkBaselineAt, tUpgrade)

    // Verify storage round-trip preserves `subtreeWatermarkBaselineAt`.
    const fitted = fitLedgerV3ToBudget(rUp.ledger)
    const normalized = normalizeLedgerV3(JSON.parse(JSON.stringify(fitted)))
    assert.equal(normalized.subtreeWatermarkBaselineAt, tUpgrade)

    // Child finishes AFTER upgrade while parent only replies NO_REPLY -> parent MUST wake into Pending (unread)!
    const worldFinished = makeWorld({
      capturedAt: tChildFinish + 5_000,
      rawSessions: [
        { ...parent, updatedAt: tChildFinish + 2_000 },
        { ...childRunning, rawState: 'done', stateStartedAt: tChildFinish, updatedAt: tChildFinish, turnCompleted: true }
      ],
      crossBotEdges: [{ ...openEdge, hasReply: true, repliedAt: tChildFinish - 1_000, endedAt: tChildFinish }]
    })
    const rFin = deriveBoardModel(worldFinished, normalized, rUp.carryState, tChildFinish + 5_000)
    const pFin = projectBoardModel(rFin.model)
    assertAllTwelveInvariants({ world: worldFinished, prevLedger: normalized, prevCarry: rUp.carryState, result: rFin, projection: pFin, now: tChildFinish + 5_000, label: 'running-across-upgrade-done' })
    assert.equal(rFin.model.sessionsById[PARENT].attention, 'unread')
    assert.equal(pFin.unreadReviewCards.some((c) => c.id === PARENT), true)
    assert.equal(pFin.reviewCards.some((c) => c.id === CHILD), false)
  })
})
