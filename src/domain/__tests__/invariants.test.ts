// Comprehensive tests for all 12 mandatory domain invariants + 04:54:38 CoordBot 3-hop incident regression.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ackDecisionInLedger,
  ackSessionInLedger,
  buildExecutionDAG,
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  fitLedgerV3ToBudget,
  forceCompleteWorkingSessionInLedger,
  markSessionReadInLedger,
  projectBoardModel,
  reopenSessionInLedger,
  snoozeDecisionInLedger,
  snoozeSessionInLedger
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeCrossBotEdge,
  makeDecision,
  makeSession,
  makeWorld
} from './invariantChecker'

describe('Domain Engine — 12 Mandatory Invariants & 04:54:38 Incident Regression', () => {
  test('INCIDENT REGRESSION (04:54:38 CoordBot 3-hop cross-Bot callback + historical turn): CoordBot MUST be top-level working root, Trace Bot & Growth Teacher MUST stay idle', () => {
    const t0356 = BASE_TS
    const t0358 = BASE_TS + 2 * 60_000
    const t0424 = BASE_TS + 28 * 60_000
    const t0426 = BASE_TS + 30 * 60_000
    const t0427 = BASE_TS + 31 * 60_000
    const t0430 = BASE_TS + 34 * 60_000
    const t0447 = BASE_TS + 51 * 60_000
    const t0452 = BASE_TS + 56 * 60_000
    const t0454 = BASE_TS + 58 * 60_000

    const COORDBOT = '11111111-1111-4111-8111-111111111111'
    const TRACE_BOT = '22222222-2222-4222-8222-222222222222'
    const GROWTH_BOT = '33333333-3333-4333-8333-333333333333'
    const ROOT_KEY = 'rk_incident_045438'

    const crossBotEdges = [
      // Depth 1: CoordBot -> Trace Bot (handoff at 03:56)
      makeCrossBotEdge({
        id: 'msg_5c3c8eaac96c',
        sourceSessionId: COORDBOT,
        targetSessionId: TRACE_BOT,
        purpose: 'handoff',
        rootKey: ROOT_KEY,
        depth: 1,
        answersRequest: null,
        hasReply: false,
        repliedAt: null,
        endedAt: null,
        createdAt: t0356,
        lastAt: t0356
      }),
      // Depth 1: CoordBot -> Growth Teacher (handoff at 03:56)
      makeCrossBotEdge({
        id: 'msg_eacf7b790369',
        sourceSessionId: COORDBOT,
        targetSessionId: GROWTH_BOT,
        purpose: 'handoff',
        rootKey: ROOT_KEY,
        depth: 1,
        answersRequest: null,
        hasReply: false,
        repliedAt: null,
        endedAt: null,
        createdAt: t0356 + 3,
        lastAt: t0356 + 3
      }),
      // Depth 2: Trace Bot -> Growth Teacher (question answering depth 1 at 03:58)
      makeCrossBotEdge({
        id: 'msg_b8cb1a54017d',
        sourceSessionId: TRACE_BOT,
        targetSessionId: GROWTH_BOT,
        purpose: 'question',
        rootKey: ROOT_KEY,
        depth: 2,
        answersRequest: 'msg_5c3c8eaac96c',
        hasReply: false,
        repliedAt: null,
        endedAt: null,
        createdAt: t0358,
        lastAt: t0358
      }),
      // Depth 3: Growth Teacher -> CoordBot (3-hop reverse callback answering depth 2 at 04:26, replied at 04:27, NO endedAt!)
      makeCrossBotEdge({
        id: 'msg_88be6a616d49',
        sourceSessionId: GROWTH_BOT,
        targetSessionId: COORDBOT,
        purpose: 'question',
        rootKey: ROOT_KEY,
        depth: 3,
        answersRequest: 'msg_b8cb1a54017d',
        hasReply: true,
        repliedAt: t0427,
        endedAt: null,
        createdAt: t0426,
        lastAt: t0426
      })
    ]

    // Step A (04:47): All three finished; CoordBot just completed the 04:47 "外网访问" turn.
    const coordbot0447 = makeSession({
      id: COORDBOT,
      title: 'Orca 远程桌面链接外网访问',
      botName: 'AtlasBot',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: t0447,
      prompt: '这个能外网访问吗？这个远程桌面链接',
      reply: '现在这条 10.0.0.10:6080 不能外网访问，需要配置反向代理或隧道。',
      turnFingerprint: 'p:17:1s62rna',
      turnCompleted: true
    })
    const trace0424 = makeSession({
      id: TRACE_BOT,
      title: 'Trace Bot',
      botName: 'Trace Bot',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: t0424,
      reply: 'Trace 诊断已汇报完毕。'
    })
    const growth0430 = makeSession({
      id: GROWTH_BOT,
      title: 'docs-kit 跨平台迁移与部署准备',
      botName: 'GrowthBot',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'done',
      updatedAt: t0430,
      reply: 'docs-kit 迁移方案已确认完毕。'
    })

    let ledger = createEmptyLedger(true)
    ledger = ackSessionInLedger(ledger, coordbot0447, t0447 + 1_000)
    ledger = ackSessionInLedger(ledger, trace0424, t0424 + 1_000)
    ledger = ackSessionInLedger(ledger, growth0430, t0430 + 1_000)

    const world0447 = makeWorld({
      capturedAt: t0447 + 2_000,
      rawSessions: [coordbot0447, trace0424, growth0430],
      crossBotEdges
    })
    const step1 = deriveBoardModel(world0447, ledger, createEmptyCarryState(), t0447 + 2_000)
    const proj1 = projectBoardModel(step1.model)
    assertAllTwelveInvariants({
      world: world0447,
      prevLedger: ledger,
      result: step1,
      projection: proj1,
      now: t0447 + 2_000,
      label: '04:47 baseline'
    })

    // Step B (04:54:38): Owner sent new turn at 04:52:28; CoordBot is actively working with 1 background command.
    const coordbot0454 = makeSession({
      id: COORDBOT,
      title: '远程桌面分辨率修复',
      botName: 'AtlasBot',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'working',
      stateStartedAt: t0452,
      updatedAt: t0454,
      prompt: '你看我这个远程桌面打开的，底部都看不到了，分辨率不对',
      reply: '找到原因了：我正在后台把它缩回并设为自动跟随浏览器尺寸最大化。',
      turnFingerprint: 'p:22:resfix',
      turnCompleted: false,
      activeBgTaskCount: 1
    })

    const world0454 = makeWorld({
      capturedAt: t0454,
      rawSessions: [coordbot0454, trace0424, growth0430],
      crossBotEdges
    })
    const step2 = deriveBoardModel(world0454, step1.ledger, step1.carryState, t0454, {
      turnHistory: step1.turnHistory
    })
    const proj2 = projectBoardModel(step2.model)
    assertAllTwelveInvariants({
      world: world0454,
      prevLedger: step1.ledger,
      prevCarry: step1.carryState,
      result: step2,
      projection: proj2,
      now: t0454,
      label: '04:54:38 incident'
    })

    // Core assertions for the real-world incident:
    const coordbotEntity = step2.model.sessionsById[COORDBOT]
    const traceEntity = step2.model.sessionsById[TRACE_BOT]
    const growthEntity = step2.model.sessionsById[GROWTH_BOT]

    assert.equal(coordbotEntity.parentEdge, null, 'CoordBot MUST be a top-level root (parentEdge === null)')
    assert.equal(coordbotEntity.depth, 0)
    assert.equal(coordbotEntity.liveness, 'running_self')

    assert.equal(traceEntity.liveness, 'idle', 'Trace Bot MUST NOT be pulled back into working')
    assert.equal(growthEntity.liveness, 'idle', 'Growth Teacher MUST NOT be pulled back into working')

    assert.equal(proj2.counts.workingRoots, 1)
    assert.equal(proj2.counts.workingSubtasks, 0)
    assert.equal(proj2.counts.workingTotal, 1)
    assert.deepEqual(proj2.workingTree.roots, [COORDBOT])

    // 04:47 historical turn is isolated in `turnHistoryCards`, NEVER mixed into `doneCards`,
    // and dynamically flags `sourceSessionRunning === true`.
    assert.equal(proj2.turnHistoryCards.length, 1)
    assert.equal(proj2.turnHistoryCards[0].turn.turnFingerprint, 'p:17:1s62rna')
    assert.equal(proj2.turnHistoryCards[0].sourceSessionRunning, true)
    assert.equal(proj2.turnHistoryCards[0].sourceSessionLiveness, 'running_self')
    assert.equal(
      proj2.doneCards.some((c) => c.id.startsWith('turn:')),
      false,
      'Historical turns must NEVER appear inside doneCards'
    )
  })

  test('I1 (Entity Conservation) & Tidy-up single-point filter: never silently swallows sessions or decisions', () => {
    const sNormal = makeSession({ id: 's-1', rawState: 'done' })
    const sTidy = makeSession({ id: 's-tidy', isTidyUp: true })
    const d1 = makeDecision({ id: 'item:1', chatId: 's-1', version: 1 })
    const world = makeWorld({
      rawSessions: [sNormal, sTidy],
      needsYouItems: [d1]
    })
    const res = deriveBoardModel(world, createEmptyLedger(true), undefined, BASE_TS)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: createEmptyLedger(true), result: res, projection: proj, now: BASE_TS })

    assert.equal(res.model.sessionsById['s-tidy'], undefined)
    assert.ok(res.model.sessionsById['s-1'], 'SessionEntity s-1 must be preserved even when collapsed onto DecisionCard')
    // Visually collapsed onto DecisionCard while decision is unread:
    assert.equal(proj.reviewCards.length, 1)
    assert.equal(proj.reviewCards[0].cardType, 'decision')
    if (proj.reviewCards[0].cardType === 'decision') {
      assert.equal(proj.reviewCards[0].linkedSessionSummary?.sessionId, 's-1')
    }

    // Once Decision is snoozed or done, Session s-1 MUST immediately reappear in reviewCards!
    const ledgerAfterSnooze = snoozeDecisionInLedger(res.ledger, d1, 'until_new_reply', null, BASE_TS + 1_000)
    const res2 = deriveBoardModel(world, ledgerAfterSnooze, res.carryState, BASE_TS + 1_000)
    const proj2 = projectBoardModel(res2.model)
    assertAllTwelveInvariants({
      world,
      prevLedger: ledgerAfterSnooze,
      prevCarry: res.carryState,
      result: res2,
      projection: proj2,
      now: BASE_TS + 1_000
    })
    assert.equal(proj2.reviewCards.length, 1)
    assert.equal(proj2.reviewCards[0].cardType, 'session')
    assert.equal(proj2.reviewCards[0].id, 's-1')
  })

  test('I2 (Decision Dual-Track Orthogonality): unread decision stays unread even while linked session & subtasks run', () => {
    const parent = makeSession({ id: 'bot-parent', rawState: 'done', isBotChat: true })
    const worker = makeSession({ id: 'worker-1', rawState: 'working', origin: 'worker', isSupervisedWorker: true, hadHumanInteraction: false })
    const decision = makeDecision({ id: 'item:99', chatId: 'bot-parent', version: 2 })
    const world = makeWorld({
      rawSessions: [parent, worker],
      orchestrationEdges: [{ parentId: 'bot-parent', childId: 'worker-1', active: true }],
      needsYouItems: [decision]
    })

    // Previous version 1 was acked -> version 2 MUST wake decision to unread!
    const ledger = ackDecisionInLedger(createEmptyLedger(true), { ...decision, version: 1 }, BASE_TS - 1_000)
    const res = deriveBoardModel(world, ledger, undefined, BASE_TS)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: BASE_TS })

    assert.equal(res.model.sessionsById['bot-parent'].liveness, 'running_bg_tasks')
    assert.equal(res.model.decisionsById['item:99'].attention, 'unread')
    assert.equal(proj.counts.workingTotal, 2)
    assert.equal(proj.counts.workingRoots, 1)
    assert.equal(proj.counts.workingSubtasks, 1)
    assert.ok(proj.reviewCards.some((c) => c.cardType === 'decision' && c.id === 'item:99'))
  })

  test('I3 (Fast/Slow Non-Degradation): partialSnapshot never downgrades confirmed running_bg_tasks to idle', () => {
    const slowWorld = makeWorld({
      capturedAt: BASE_TS,
      partialSnapshot: false,
      rawSessions: [makeSession({ id: 'bg-host', rawState: 'done', activeBgTaskCount: 1 })]
    })
    const ledger = ackSessionInLedger(createEmptyLedger(true), slowWorld.rawSessions[0], BASE_TS - 10_000)
    const slowRes = deriveBoardModel(slowWorld, ledger, createEmptyCarryState(), BASE_TS)
    assert.equal(slowRes.model.sessionsById['bg-host'].liveness, 'running_bg_tasks')

    // Fast Track poll omits `activeBgTaskCount` (reports 0) with `partialSnapshot: true`:
    const fastWorld = makeWorld({
      capturedAt: BASE_TS + 2_000,
      partialSnapshot: true,
      rawSessions: [makeSession({ id: 'bg-host', rawState: 'done', activeBgTaskCount: 0 })]
    })
    const fastRes = deriveBoardModel(fastWorld, slowRes.ledger, slowRes.carryState, BASE_TS + 2_000)
    const fastProj = projectBoardModel(fastRes.model)
    assertAllTwelveInvariants({
      world: fastWorld,
      prevLedger: slowRes.ledger,
      prevCarry: slowRes.carryState,
      result: fastRes,
      projection: fastProj,
      now: BASE_TS + 2_000
    })
    assert.equal(fastRes.model.sessionsById['bg-host'].liveness, 'running_bg_tasks')

    // Next Slow Track confirms bg task actually finished -> cleanly transitions to idle:
    const slowDoneWorld = makeWorld({
      capturedAt: BASE_TS + 5_000,
      partialSnapshot: false,
      rawSessions: [makeSession({ id: 'bg-host', rawState: 'done', activeBgTaskCount: 0 })]
    })
    const slowDoneRes = deriveBoardModel(slowDoneWorld, fastRes.ledger, fastRes.carryState, BASE_TS + 5_000)
    assert.equal(slowDoneRes.model.sessionsById['bg-host'].liveness, 'idle')
  })

  test('I4 (Strict DAG) & I5 (Strong Edge Priority): breaks 2-cycles, 3-cycles, N-hop callbacks, and never lets soft edge override strong edge', () => {
    const a = makeSession({ id: 'A', rawState: 'working' })
    const b = makeSession({ id: 'B', rawState: 'working' })
    const c = makeSession({ id: 'C', rawState: 'working' })
    const d = makeSession({ id: 'D', rawState: 'working' })

    // 1. Deliberate 3-cycle A->B->C->A on strong process edges MUST break into a strict acyclic DAG.
    const cyclicWorld = makeWorld({
      rawSessions: [a, b, c],
      processEdges: [
        { parentId: 'A', childId: 'B', active: true, createdAt: BASE_TS },
        { parentId: 'B', childId: 'C', active: true, createdAt: BASE_TS + 1 },
        { parentId: 'C', childId: 'A', active: true, createdAt: BASE_TS + 2 }
      ]
    })
    const cyclicRes = deriveBoardModel(cyclicWorld, createEmptyLedger(true), undefined, BASE_TS)
    const cyclicProj = projectBoardModel(cyclicRes.model)
    assertAllTwelveInvariants({
      world: cyclicWorld,
      prevLedger: createEmptyLedger(true),
      result: cyclicRes,
      projection: cyclicProj,
      now: BASE_TS,
      label: '3-cycle strong edges'
    })
    assert.equal(cyclicRes.model.dag.edges.length, 2, '3-cycle must drop exactly 1 edge to form a 2-edge tree')
    assert.equal(cyclicRes.model.dag.roots.length, 1)

    // 2. Strong edge A->B MUST beat newer soft edge D->B, and 4-hop callback D->A MUST be rejected.
    const dag = buildExecutionDAG({
      sessions: [a, b, c, d],
      processEdges: [{ parentId: 'A', childId: 'B', active: true, createdAt: BASE_TS }],
      orchestrationEdges: [],
      crossBotEdges: [
        makeCrossBotEdge({
          id: 'soft-hijack',
          sourceSessionId: 'D',
          targetSessionId: 'B',
          lastAt: BASE_TS + 99_000
        }),
        makeCrossBotEdge({
          id: 'hop1',
          sourceSessionId: 'A',
          targetSessionId: 'B',
          rootKey: 'rk4',
          depth: 1,
          createdAt: BASE_TS
        }),
        makeCrossBotEdge({
          id: 'hop2',
          sourceSessionId: 'B',
          targetSessionId: 'C',
          rootKey: 'rk4',
          depth: 2,
          answersRequest: 'hop1',
          createdAt: BASE_TS + 10
        }),
        makeCrossBotEdge({
          id: 'hop3',
          sourceSessionId: 'C',
          targetSessionId: 'D',
          rootKey: 'rk4',
          depth: 3,
          answersRequest: 'hop2',
          createdAt: BASE_TS + 20
        }),
        makeCrossBotEdge({
          id: 'hop4-callback',
          sourceSessionId: 'D',
          targetSessionId: 'A',
          rootKey: 'rk4',
          depth: 4,
          answersRequest: 'hop3',
          createdAt: BASE_TS + 30,
          lastAt: BASE_TS + 30
        })
      ]
    })

    // B keeps strong parent A (never hijacked by D's soft edge).
    assert.equal(dag.parentEdgeById['B']?.parentId, 'A')
    assert.equal(dag.parentEdgeById['B']?.strength, 'strong')
    // 4-hop callback D->A is filtered out so A stays root.
    assert.equal(dag.parentEdgeById['A'], null)
    assert.equal(dag.parentEdgeById['C']?.parentId, 'B')
    assert.equal(dag.parentEdgeById['D']?.parentId, 'C')
  })

  test('I6 (Health Orthogonal to Liveness) & I7 (Quota Isolation): 403 parent with running child keeps hard health without contaminating sibling sessions', () => {
    const parent403 = makeSession({
      id: 'parent-403',
      agent: 'antigravity',
      rawState: 'done',
      interruption: { kind: 'quota', sig: 'quota|100|h1', hard: true, detail: '403 quota exhausted' }
    })
    const childRunning = makeSession({
      id: 'child-ok',
      agent: 'antigravity',
      rawState: 'working',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false
    })
    const healthyPeer = makeSession({
      id: 'peer-healthy',
      agent: 'antigravity',
      rawState: 'done',
      reply: 'Healthy sibling session'
    })
    const peerDecision = makeDecision({ id: 'item:peer', chatId: 'peer-healthy', version: 1 })
    const parentDecision = makeDecision({ id: 'item:parent', chatId: 'parent-403', version: 1 })

    const world = makeWorld({
      rawSessions: [parent403, childRunning, healthyPeer],
      orchestrationEdges: [{ parentId: 'parent-403', childId: 'child-ok', active: true }],
      needsYouItems: [peerDecision, parentDecision]
    })
    const res = deriveBoardModel(world, createEmptyLedger(true), undefined, BASE_TS)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: createEmptyLedger(true), result: res, projection: proj, now: BASE_TS })

    // Parent keeps BOTH running_bg_tasks AND hard quota health!
    assert.equal(res.model.sessionsById['parent-403'].liveness, 'running_bg_tasks')
    assert.equal(res.model.sessionsById['parent-403'].health.kind, 'quota')
    assert.equal(res.model.sessionsById['parent-403'].hasUnackedHardHealth, true)
    assert.equal(res.model.decisionsById['item:parent'].routeHealth, 'reroute_needed')

    // Sibling on the SAME agent is completely isolated & direct!
    assert.equal(res.model.sessionsById['peer-healthy'].health.kind, 'ok')
    assert.equal(res.model.decisionsById['item:peer'].routeHealth, 'direct')
  })

  test('I8 (HistoricalTurn Isolation): worker/automation/non-owner turns never enter turnHistory; owner turns never enter doneCards', () => {
    const ownerChat = makeSession({
      id: 'owner-chat',
      rawState: 'done',
      prompt: '第一轮主人任务',
      reply: '第一轮完成结果。',
      turnFingerprint: 'p:turn1',
      turnCompleted: true,
      updatedAt: BASE_TS
    })
    const worker = makeSession({
      id: 'w-1',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false,
      rawState: 'done',
      prompt: 'Your task ID is: task_abc',
      reply: 'Worker turn 1.',
      turnFingerprint: 'p:w1',
      turnCompleted: true,
      updatedAt: BASE_TS
    })
    const autoChat = makeSession({
      id: 'auto-1',
      origin: 'automation',
      rawState: 'done',
      prompt: '[Orca Automation] nightly sync',
      reply: 'Synced.',
      turnFingerprint: 'p:a1',
      turnCompleted: true,
      updatedAt: BASE_TS
    })

    const w1 = makeWorld({ capturedAt: BASE_TS, rawSessions: [ownerChat, worker, autoChat] })
    const r1 = deriveBoardModel(w1, createEmptyLedger(true), createEmptyCarryState(), BASE_TS)

    // Rollover to turn 2 on all three sessions:
    const w2 = makeWorld({
      capturedAt: BASE_TS + 10_000,
      rawSessions: [
        { ...ownerChat, rawState: 'working', prompt: '第二轮主人任务', turnFingerprint: 'p:turn2', turnCompleted: false, updatedAt: BASE_TS + 10_000 },
        { ...worker, rawState: 'working', prompt: 'Your task ID is: task_def', turnFingerprint: 'p:w2', turnCompleted: false, updatedAt: BASE_TS + 10_000 },
        { ...autoChat, rawState: 'working', prompt: '[Orca Automation] morning sync', turnFingerprint: 'p:a2', turnCompleted: false, updatedAt: BASE_TS + 10_000 }
      ]
    })
    const r2 = deriveBoardModel(w2, r1.ledger, r1.carryState, BASE_TS + 10_000, { turnHistory: r1.turnHistory })
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: w2, prevLedger: r1.ledger, prevCarry: r1.carryState, result: r2, projection: p2, now: BASE_TS + 10_000 })

    assert.equal(r2.turnHistory.length, 1)
    assert.equal(r2.turnHistory[0].sessionId, 'owner-chat')
    assert.equal(p2.turnHistoryCards[0].sourceSessionRunning, true)
    assert.equal(p2.doneCards.length, 0)
  })

  test('I9 (Monotonic AckCursor) & I10 (Idempotence): working flicker, ellipsis jitter, NO_REPLY, and reopen never clear ackCursor', () => {
    const s1 = makeSession({
      id: 's-mono',
      rawState: 'done',
      reply: '实现已完成并验证。',
      updatedAt: BASE_TS
    })
    let ledger = ackSessionInLedger(createEmptyLedger(true), s1, BASE_TS + 1_000)
    const origCursor = ledger.sessionIntents['s-mono'].ackCursor!

    // Working flicker -> done with trailing ellipsis & timestamp +30s -> stays acked.
    const wWork = makeWorld({ capturedAt: BASE_TS + 20_000, rawSessions: [{ ...s1, rawState: 'working', updatedAt: BASE_TS + 20_000 }] })
    const rWork = deriveBoardModel(wWork, ledger, createEmptyCarryState(), BASE_TS + 20_000)
    assert.deepEqual(rWork.ledger.sessionIntents['s-mono'].ackCursor, origCursor)

    const wJitter = makeWorld({
      capturedAt: BASE_TS + 30_000,
      rawSessions: [{ ...s1, rawState: 'done', reply: '实现已完成并验证。…', updatedAt: BASE_TS + 30_000 }]
    })
    const rJitter = deriveBoardModel(wJitter, rWork.ledger, rWork.carryState, BASE_TS + 30_000)
    assert.equal(rJitter.model.sessionsById['s-mono'].attention, 'acked')

    // Silent NO_REPLY stays acked.
    const wNoReply = makeWorld({
      capturedAt: BASE_TS + 40_000,
      rawSessions: [{ ...s1, rawState: 'done', reply: 'NO_REPLY', updatedAt: BASE_TS + 40_000 }]
    })
    const rNoReply = deriveBoardModel(wNoReply, rJitter.ledger, rJitter.carryState, BASE_TS + 40_000)
    assert.equal(rNoReply.model.sessionsById['s-mono'].attention, 'acked')

    // Manual reopen wakes unread WITHOUT clearing ackCursor!
    ledger = reopenSessionInLedger(rNoReply.ledger, 's-mono', BASE_TS + 50_000)
    assert.deepEqual(ledger.sessionIntents['s-mono'].ackCursor, origCursor)
    const rReopen = deriveBoardModel(wJitter, ledger, rNoReply.carryState, BASE_TS + 50_000)
    assert.equal(rReopen.model.sessionsById['s-mono'].attention, 'unread')

    // Snooze survives working flicker and wakes on expiry.
    ledger = snoozeSessionInLedger(ledger, s1, 'until_time', BASE_TS + 100_000, BASE_TS + 55_000)
    const rSnoozed = deriveBoardModel(wJitter, ledger, rReopen.carryState, BASE_TS + 60_000)
    assert.equal(rSnoozed.model.sessionsById['s-mono'].attention, 'snoozed')
    const rExpired = deriveBoardModel(wJitter, ledger, rSnoozed.carryState, BASE_TS + 100_000)
    assert.equal(rExpired.model.sessionsById['s-mono'].attention, 'unread')
    assertAllTwelveInvariants({
      world: wJitter,
      prevLedger: ledger,
      prevCarry: rSnoozed.carryState,
      result: rExpired,
      projection: projectBoardModel(rExpired.model),
      now: BASE_TS + 100_000
    })
  })

  test('I11 (Single-Tree Count Consistency) & interruptedChildRefs read-only drawer reference', () => {
    const root = makeSession({ id: 'root', rawState: 'working' })
    const activeChild = makeSession({ id: 'child-run', rawState: 'working', origin: 'worker', isSupervisedWorker: true, hadHumanInteraction: false })
    const failedChild = makeSession({
      id: 'child-fail',
      rawState: 'done',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false,
      interruption: { kind: 'failed', sig: 'failed|100|x', hard: true, detail: 'Crash' }
    })

    const world = makeWorld({
      rawSessions: [root, activeChild, failedChild],
      orchestrationEdges: [
        { parentId: 'root', childId: 'child-run', active: true },
        { parentId: 'root', childId: 'child-fail', active: true }
      ]
    })
    const res = deriveBoardModel(world, createEmptyLedger(true), undefined, BASE_TS)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: createEmptyLedger(true), result: res, projection: proj, now: BASE_TS })

    // Only root + child-run are in workingTree; child-fail is shown on root and nowhere else.
    assert.equal(proj.counts.workingRoots, 1)
    assert.equal(proj.counts.workingSubtasks, 1)
    assert.equal(proj.counts.workingTotal, 2)
    assert.equal(proj.workingTree.nodesById['root'].interruptedChildRefs.length, 1)
    assert.equal(proj.workingTree.nodesById['root'].interruptedChildRefs[0].sessionId, 'child-fail')
    assert.equal(proj.reviewCards.some((c) => c.id === 'child-fail'), false)
  })

  test('I12 (Closed Soft Edge Auto-Severing): closed cross-Bot edge severs once target opens newer human turn', () => {
    const botA = makeSession({ id: 'bot-a', isBotChat: true, origin: 'bot_topic', rawState: 'done', updatedAt: BASE_TS })
    const botB = makeSession({
      id: 'bot-b',
      isBotChat: true,
      origin: 'bot_topic',
      rawState: 'working',
      stateStartedAt: BASE_TS + 60_000,
      updatedAt: BASE_TS + 65_000
    })
    const closedEdge = makeCrossBotEdge({
      id: 'req-closed',
      sourceSessionId: 'bot-a',
      targetSessionId: 'bot-b',
      hasReply: true,
      repliedAt: BASE_TS + 10_000,
      endedAt: BASE_TS + 10_000,
      createdAt: BASE_TS,
      lastAt: BASE_TS + 10_000
    })

    const world = makeWorld({
      capturedAt: BASE_TS + 65_000,
      rawSessions: [botA, botB],
      crossBotEdges: [closedEdge]
    })
    const ledger = ackSessionInLedger(createEmptyLedger(true), botA, BASE_TS + 11_000)
    const res = deriveBoardModel(world, ledger, undefined, BASE_TS + 65_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: BASE_TS + 65_000 })

    assert.equal(res.model.sessionsById['bot-b'].parentEdge, null)
    assert.equal(res.model.sessionsById['bot-a'].liveness, 'idle')
    assert.equal(proj.counts.workingRoots, 1)
    assert.equal(proj.counts.workingTotal, 1)
  })

  test('I8/I10 (Turn Deduplication & Fingerprint-Drift Guard): identical completed turn across p:/a: fingerprint drift never duplicates', () => {
    const turnCompletedAt = BASE_TS + 1_000
    const s1FpPrompt = makeSession({
      id: 'chat:drift-1',
      rawState: 'done',
      prompt: '继续',
      reply: '已完成本轮分析并输出最终方案。',
      turnFingerprint: 'p:2:abc123',
      turnCompleted: true,
      updatedAt: turnCompletedAt
    })
    const ledger = ackSessionInLedger(createEmptyLedger(true), s1FpPrompt, turnCompletedAt + 100)
    const w1 = makeWorld({ capturedAt: turnCompletedAt + 200, rawSessions: [s1FpPrompt] })
    const r1 = deriveBoardModel(w1, ledger, createEmptyCarryState(), turnCompletedAt + 200)

    // Same completed turn observed through another path with assistant-based fingerprint (`a:160:...`):
    // MUST NOT treat as a rollover or emit a duplicate HistoricalTurn.
    const s1FpAssistant = { ...s1FpPrompt, turnFingerprint: 'a:160:xyz789' }
    const w2 = makeWorld({ capturedAt: turnCompletedAt + 500, rawSessions: [s1FpAssistant] })
    const r2 = deriveBoardModel(w2, r1.ledger, r1.carryState, turnCompletedAt + 500, { turnHistory: r1.turnHistory })
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: w2, prevLedger: r1.ledger, prevCarry: r1.carryState, result: r2, projection: p2, now: turnCompletedAt + 500 })
    assert.equal(r2.turnHistory.length, 0, 'fingerprint drift on same completed turn must not create a historical turn')
    assert.equal(r2.turnHistoryDirty, false)

    // Genuine second turn rollover captures exactly one historical turn.
    const s1Turn2 = makeSession({
      id: 'chat:drift-1',
      rawState: 'working',
      prompt: '下一步开始实现并补单测',
      reply: '',
      turnFingerprint: 'p:12:turn2',
      turnCompleted: false,
      updatedAt: turnCompletedAt + 20_000
    })
    const w3 = makeWorld({ capturedAt: turnCompletedAt + 20_000, rawSessions: [s1Turn2] })
    const r3 = deriveBoardModel(w3, r2.ledger, r2.carryState, turnCompletedAt + 20_000, { turnHistory: r2.turnHistory })
    const p3 = projectBoardModel(r3.model)
    assertAllTwelveInvariants({ world: w3, prevLedger: r2.ledger, prevCarry: r2.carryState, result: r3, projection: p3, now: turnCompletedAt + 20_000 })
    assert.equal(r3.turnHistory.length, 1)
    assert.equal(r3.turnHistory[0].completedAt, turnCompletedAt)

    // Even if a duplicate historical turn with another fingerprint for the same (sessionId, completedAt, replyHash)
    // is passed alongside a genuinely different turn, semantic dedupe collapses only the duplicate.
    const dupTurn = {
      ...r3.turnHistory[0],
      id: 'turn:chat:drift-1:p:2:abc123',
      turnFingerprint: 'p:2:abc123'
    }
    const distinctTurn = {
      ...r3.turnHistory[0],
      id: 'turn:chat:drift-1:p:99:older',
      turnFingerprint: 'p:99:older',
      prompt: '更早一轮提问',
      reply: '更早一轮回复内容',
      replyHash: '10:olderhash',
      completedAt: turnCompletedAt - 60_000
    }
    const r4 = deriveBoardModel(w3, r3.ledger, r3.carryState, turnCompletedAt + 25_000, {
      turnHistory: [r3.turnHistory[0], distinctTurn]
    })
    assert.equal(r4.turnHistory.length, 2)
    assert.equal(r4.turnHistoryDirty, false)
    // Feeding duplicate addition on rollover with identical replyHash + completedAt stays deduplicated.
    const w5 = makeWorld({
      capturedAt: turnCompletedAt + 30_000,
      rawSessions: [{ ...s1FpPrompt, turnFingerprint: 'p:2:other', rawState: 'working', turnCompleted: false, updatedAt: turnCompletedAt + 30_000 }]
    })
    const r5 = deriveBoardModel(
      w5,
      r3.ledger,
      {
        ...r3.carryState,
        activeTurns: {
          'chat:drift-1': {
            fingerprint: dupTurn.turnFingerprint,
            title: dupTurn.title,
            prompt: dupTurn.prompt,
            reply: dupTurn.reply,
            replyHash: dupTurn.replyHash,
            normalizedReplyHash: dupTurn.replyHash,
            completedAt: dupTurn.completedAt,
            completed: true,
            origin: 'human',
            isNonOwnerTurn: false
          }
        }
      },
      turnCompletedAt + 30_000,
      { turnHistory: [r3.turnHistory[0], distinctTurn] }
    )
    assert.equal(r5.turnHistory.length, 2, 'semantic duplicate turn must not be appended')
    assert.equal(r5.turnHistoryDirty, false)
  })

  test('Scheme A: manual stop (userCancelled) goes straight to Done without Unread, while passive interruption stays Unread', () => {
    const manualStopped = makeSession({
      id: 'chat:manual-stop',
      rawState: 'done',
      reply: '半截已输出内容，随后被用户手动停止。',
      userCancelled: true,
      interruption: null,
      updatedAt: BASE_TS + 1_000
    })
    const passiveCrashed = makeSession({
      id: 'chat:passive-crash',
      rawState: 'done',
      reply: '执行中发生异常中断',
      userCancelled: false,
      interruption: { kind: 'failed', sig: 'failed|1000|crash', hard: true, detail: 'providerExited' },
      updatedAt: BASE_TS + 1_000
    })

    const world = makeWorld({
      capturedAt: BASE_TS + 1_000,
      rawSessions: [manualStopped, passiveCrashed]
    })
    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, undefined, BASE_TS + 1_000)
    const proj = projectBoardModel(res.model)

    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: BASE_TS + 1_000, label: 'scheme-a' })

    assert.equal(res.model.sessionsById['chat:manual-stop'].attention, 'acked')
    assert.equal(proj.reviewCards.some((c) => c.id === 'chat:manual-stop'), false)
    assert.equal(proj.doneCards.some((c) => c.id === 'chat:manual-stop'), true)

    assert.equal(res.model.sessionsById['chat:passive-crash'].attention, 'unread')
    assert.equal(proj.reviewCards.some((c) => c.id === 'chat:passive-crash'), true)
  })

  test('Acking unread alert on a session whose subtree is still running keeps it in Working (never Done)', () => {
    const parent = makeSession({
      id: 'chat:parent-live',
      rawState: 'done',
      ownActiveChildCount: 1,
      reply: '父会话遭遇配额限制，但子任务仍在运行。',
      interruption: { kind: 'quota', sig: 'quota|2000|p1', hard: true, detail: '403 quota' },
      updatedAt: BASE_TS + 2_000
    })
    const child = makeSession({
      id: 'chat:child-live',
      rawState: 'working',
      origin: 'worker',
      hadHumanInteraction: false,
      isSupervisedWorker: true,
      reply: '',
      updatedAt: BASE_TS + 2_000
    })
    const world = makeWorld({
      capturedAt: BASE_TS + 2_000,
      rawSessions: [parent, child],
      orchestrationEdges: [{ parentId: 'chat:parent-live', childId: 'chat:child-live', active: true }]
    })

    const ledger0 = createEmptyLedger(true)
    const before = deriveBoardModel(world, ledger0, undefined, BASE_TS + 2_000)
    const projBefore = projectBoardModel(before.model)
    assert.equal(projBefore.counts.unread, 1)
    assert.equal(projBefore.counts.workingTotal, 2)

    const ledger1 = ackSessionInLedger(before.ledger, parent, BASE_TS + 2_100)
    const after = deriveBoardModel(world, ledger1, before.carryState, BASE_TS + 2_100)
    const projAfter = projectBoardModel(after.model)

    assertAllTwelveInvariants({ world, prevLedger: ledger1, prevCarry: before.carryState, result: after, projection: projAfter, now: BASE_TS + 2_100, label: 'ack-live-parent' })

    assert.equal(projAfter.counts.unread, 0)
    assert.equal(projAfter.counts.workingTotal, 2)
    assert.equal(projAfter.workingCards.some((c) => c.id === 'chat:parent-live'), true)
    assert.equal(projAfter.doneCards.some((c) => c.id === 'chat:parent-live'), false)
  })

  test('Inline reply pendingReplyAt 20s grace survives prompt updatedAt bump while old reply hash is unchanged, then transitions to Unread on genuine new reply', () => {
    const replyAt = BASE_TS + 5_000
    const prevSession = makeSession({
      id: 'chat:reply-race',
      rawState: 'done',
      reply: '上一轮旧回复',
      updatedAt: BASE_TS + 1_000
    })
    const ackedLedger = ackSessionInLedger(createEmptyLedger(true), prevSession, replyAt)

    // Poll arrives 800ms after user sent reply: Orca updated `updatedAt` > `pendingReplyAt` for the user prompt,
    // rawState hasn't flipped to 'working' yet, and reply text is still the previous turn's reply.
    const duringGraceWorld = makeWorld({
      capturedAt: replyAt + 800,
      rawSessions: [
        makeSession({
          id: 'chat:reply-race',
          rawState: 'done',
          reply: '上一轮旧回复',
          updatedAt: replyAt + 200,
          pendingReplyAt: replyAt
        })
      ]
    })
    const rGrace = deriveBoardModel(duringGraceWorld, ackedLedger, undefined, replyAt + 800)
    const pGrace = projectBoardModel(rGrace.model)
    assertAllTwelveInvariants({ world: duringGraceWorld, prevLedger: ackedLedger, result: rGrace, projection: pGrace, now: replyAt + 800, label: 'reply-grace' })
    assert.equal(rGrace.model.sessionsById['chat:reply-race'].liveness, 'running_self')
    assert.equal(pGrace.counts.workingTotal, 1)
    assert.equal(pGrace.counts.unread, 0)

    // Genuine new assistant reply arrives 3s later -> immediately exits grace into Unread.
    const repliedWorld = makeWorld({
      capturedAt: replyAt + 3_000,
      rawSessions: [
        makeSession({
          id: 'chat:reply-race',
          rawState: 'done',
          reply: '这一轮的全新助手回复！',
          updatedAt: replyAt + 2_900,
          pendingReplyAt: replyAt
        })
      ]
    })
    const rDone = deriveBoardModel(repliedWorld, rGrace.ledger, rGrace.carryState, replyAt + 3_000)
    const pDone = projectBoardModel(rDone.model)
    assertAllTwelveInvariants({ world: repliedWorld, prevLedger: rGrace.ledger, prevCarry: rGrace.carryState, result: rDone, projection: pDone, now: replyAt + 3_000, label: 'reply-done' })
    assert.equal(rDone.model.sessionsById['chat:reply-race'].liveness, 'idle')
    assert.equal(pDone.counts.workingTotal, 0)
    assert.equal(pDone.counts.unread, 1)
  })

  test('Item #397 Pending Tab SSOT: markRead decouples read-pending from Done, preserves blocking priority, auto-returns to Unread on new reply, and orders sections deterministically', () => {
    const sNormal = makeSession({
      id: 'chat:normal',
      rawState: 'done',
      reply: '第一版方案已整理好，请确认。',
      updatedAt: BASE_TS + 1_000
    })
    const sHard = makeSession({
      id: 'chat:hard',
      rawState: 'done',
      reply: '触发配额限制中断',
      interruption: { kind: 'quota', sig: 'quota|1000|h1', hard: true, detail: '403 quota' },
      updatedAt: BASE_TS + 1_100
    })
    const sBlocked = makeSession({
      id: 'chat:blocked',
      rawState: 'waiting',
      reply: '需要你批准部署命令',
      updatedAt: BASE_TS + 1_200
    })
    const dNeedsYou = makeDecision({
      id: 'item:397',
      title: '确认是否合并分支',
      version: 1,
      updatedAt: BASE_TS + 1_300
    })

    const w0 = makeWorld({
      capturedAt: BASE_TS + 2_000,
      rawSessions: [sNormal, sHard, sBlocked],
      needsYouItems: [dNeedsYou]
    })

    // 1. Initial state: all 4 are in Pending, strong blockers pinned on top, non-blocking cards merged by stable timestamp desc.
    let ledger = createEmptyLedger(true)
    const r0 = deriveBoardModel(w0, ledger, createEmptyCarryState(), BASE_TS + 2_000)
    const p0 = projectBoardModel(r0.model)
    assertAllTwelveInvariants({ world: w0, prevLedger: ledger, result: r0, projection: p0, now: BASE_TS + 2_000, label: '397-init' })
    assert.equal(p0.counts.pending, 4)
    assert.equal(p0.counts.unread, 4)
    assert.equal(p0.counts.readPending, 0)
    assert.equal(p0.counts.needsDecision, 2)
    assert.deepEqual(
      p0.reviewCards.map((c) => c.id),
      ['item:397', 'chat:blocked', 'chat:hard', 'chat:normal']
    )

    // 2. Marking normal & hard-interrupted cards as read keeps their EXACT index in reviewCards (0-index jump),
    //    never splits unread vs read into separate sections, and NEVER moves them into Done.
    //    Even attempting markRead on blocked_on_human keeps it pinned in unread.
    ledger = markSessionReadInLedger(r0.ledger, sNormal, BASE_TS + 3_000)
    ledger = markSessionReadInLedger(ledger, sHard, BASE_TS + 3_100)
    ledger = markSessionReadInLedger(ledger, sBlocked, BASE_TS + 3_200)
    const r1 = deriveBoardModel(w0, ledger, r0.carryState, BASE_TS + 3_500)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: w0, prevLedger: ledger, prevCarry: r0.carryState, result: r1, projection: p1, now: BASE_TS + 3_500, label: '397-read' })

    assert.equal(r1.model.sessionsById['chat:normal'].attention, 'read')
    assert.equal(r1.model.sessionsById['chat:hard'].attention, 'read')
    assert.equal(r1.model.sessionsById['chat:hard'].hasUnackedHardHealth, true)
    assert.equal(r1.model.sessionsById['chat:hard'].hasUnreadHardHealth, false)
    assert.equal(r1.model.sessionsById['chat:blocked'].attention, 'unread', 'blocked_on_human MUST stay pinned in unread')
    assert.equal(r1.model.decisionsById['item:397'].attention, 'unread', 'DecisionEntity MUST stay pinned in unread')

    assert.equal(p1.counts.pending, 4)
    assert.equal(p1.counts.unread, 2)
    assert.equal(p1.counts.readPending, 2)
    assert.equal(p1.counts.done, 0)
    // Order is strictly identical to p0 (zero jump on markRead):
    assert.deepEqual(
      p1.reviewCards.map((c) => c.id),
      ['item:397', 'chat:blocked', 'chat:hard', 'chat:normal']
    )
    assert.deepEqual(
      p1.unreadReviewCards.map((c) => c.id),
      ['item:397', 'chat:blocked']
    )
    assert.deepEqual(
      p1.readPendingCards.map((c) => c.id),
      ['chat:hard', 'chat:normal']
    )

    // 3. Ellipsis jitter & NO_REPLY on read-pending card MUST NOT resurrect it to unread.
    const wJitter = makeWorld({
      capturedAt: BASE_TS + 4_000,
      rawSessions: [
        { ...sNormal, reply: '第一版方案已整理好，请确认。…', updatedAt: BASE_TS + 4_000 },
        sHard,
        sBlocked
      ],
      needsYouItems: [dNeedsYou]
    })
    const rJitter = deriveBoardModel(wJitter, r1.ledger, r1.carryState, BASE_TS + 4_000)
    assert.equal(rJitter.model.sessionsById['chat:normal'].attention, 'read')

    // 4. Genuine new reply on read-pending card automatically bounces back to unread AND rises to top of non-blocking tier!
    const wNewReply = makeWorld({
      capturedAt: BASE_TS + 5_000,
      rawSessions: [
        { ...sNormal, reply: '补充了第二版性能压测数据，请复查。', updatedAt: BASE_TS + 5_000 },
        sHard,
        sBlocked
      ],
      needsYouItems: [dNeedsYou]
    })
    const rNewReply = deriveBoardModel(wNewReply, rJitter.ledger, rJitter.carryState, BASE_TS + 5_000)
    const pNewReply = projectBoardModel(rNewReply.model)
    assertAllTwelveInvariants({ world: wNewReply, prevLedger: rJitter.ledger, prevCarry: rJitter.carryState, result: rNewReply, projection: pNewReply, now: BASE_TS + 5_000, label: '397-new-reply' })
    assert.equal(rNewReply.model.sessionsById['chat:normal'].attention, 'unread')
    assert.equal(pNewReply.counts.unread, 3)
    assert.equal(pNewReply.counts.readPending, 1)
    assert.deepEqual(
      pNewReply.reviewCards.map((c) => c.id),
      ['item:397', 'chat:blocked', 'chat:normal', 'chat:hard'],
      'genuine new reply refreshes reviewSinceAt and floats above older non-blocking cards'
    )

    // 5. Explicit markUnread (reopenSessionInLedger) on read-pending hard-interrupted card bounces it back to unread
    //    WITHOUT moving its position index or clearing readCursor, and explicit ackSessionInLedger finally moves it into Done!
    const reopenedLedger = reopenSessionInLedger(rNewReply.ledger, 'chat:hard', BASE_TS + 6_000)
    assert.ok(reopenedLedger.sessionIntents['chat:hard'].readCursor, 'reopen MUST preserve monotonic readCursor')
    const rReopened = deriveBoardModel(wNewReply, reopenedLedger, rNewReply.carryState, BASE_TS + 6_000)
    const pReopened = projectBoardModel(rReopened.model)
    assert.equal(rReopened.model.sessionsById['chat:hard'].attention, 'unread')
    assert.deepEqual(
      pReopened.reviewCards.map((c) => c.id),
      pNewReply.reviewCards.map((c) => c.id),
      'markUnread MUST keep exact card order with 0 index shift'
    )

    const ackedLedger = ackSessionInLedger(rReopened.ledger, sHard, BASE_TS + 7_000)
    const rAcked = deriveBoardModel(wNewReply, ackedLedger, rReopened.carryState, BASE_TS + 7_000)
    const pAcked = projectBoardModel(rAcked.model)
    assertAllTwelveInvariants({ world: wNewReply, prevLedger: ackedLedger, prevCarry: rReopened.carryState, result: rAcked, projection: pAcked, now: BASE_TS + 7_000, label: '397-acked' })
    assert.equal(rAcked.model.sessionsById['chat:hard'].attention, 'acked')
    assert.equal(pAcked.doneCards.some((c) => c.id === 'chat:hard'), true)
    assert.equal(pAcked.reviewCards.some((c) => c.id === 'chat:hard'), false)

    // 6. Snoozing a read-pending card with `until_time` wakes into UNREAD on expiry (never silently drops back to read).
    const readNormalAgain = markSessionReadInLedger(ackedLedger, wNewReply.rawSessions[0], BASE_TS + 7_500)
    const snoozedNormal = snoozeSessionInLedger(
      readNormalAgain,
      wNewReply.rawSessions[0],
      'until_time',
      BASE_TS + 10_000,
      BASE_TS + 8_000
    )
    const rSnoozed = deriveBoardModel(wNewReply, snoozedNormal, rAcked.carryState, BASE_TS + 9_000)
    assert.equal(rSnoozed.model.sessionsById['chat:normal'].attention, 'snoozed')
    const rWoken = deriveBoardModel(wNewReply, snoozedNormal, rSnoozed.carryState, BASE_TS + 10_000)
    assert.equal(rWoken.model.sessionsById['chat:normal'].attention, 'unread')
  })

  test('v0.10.1 Pending order stability: markSessionReadInLedger and markUnread preserve exact index for every non-blocking card (0-jump invariant)', () => {
    const d0 = makeDecision({ id: 'item:pin', title: '审批发布', version: 1, updatedAt: BASE_TS + 1_000 })
    const sBlocked = makeSession({ id: 'chat:blocked', rawState: 'waiting', reply: '等待批准', updatedAt: BASE_TS + 1_200 })
    const sTop = makeSession({ id: 'chat:newest', rawState: 'done', reply: '最新未读回复', updatedAt: BASE_TS + 5_000 })
    const sMidHard = makeSession({
      id: 'chat:mid-hard',
      rawState: 'done',
      reply: '配额不足',
      interruption: { kind: 'quota', sig: 'quota|5000|m1', hard: true, detail: '403' },
      updatedAt: BASE_TS + 4_000
    })
    const sMidNormal = makeSession({ id: 'chat:mid-normal', rawState: 'done', reply: '中间未读回复', updatedAt: BASE_TS + 3_000 })
    const sOldest = makeSession({ id: 'chat:oldest', rawState: 'done', reply: '更早的未读回复', updatedAt: BASE_TS + 2_000 })

    const world = makeWorld({
      capturedAt: BASE_TS + 6_000,
      rawSessions: [sOldest, sMidNormal, sMidHard, sTop, sBlocked],
      needsYouItems: [d0]
    })

    const r0 = deriveBoardModel(world, createEmptyLedger(true), createEmptyCarryState(), BASE_TS + 6_000)
    const p0 = projectBoardModel(r0.model)
    const expectedOrder = ['item:pin', 'chat:blocked', 'chat:newest', 'chat:mid-hard', 'chat:mid-normal', 'chat:oldest']
    assert.deepEqual(p0.reviewCards.map((c) => c.id), expectedOrder)

    // Click/markRead top non-blocking card (`chat:newest`) at much later timestamp -> index stays 2 (0 jump!).
    const ledgerAfterTopRead = markSessionReadInLedger(r0.ledger, sTop, BASE_TS + 60_000)
    const r1 = deriveBoardModel(world, ledgerAfterTopRead, r0.carryState, BASE_TS + 60_000)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world, prevLedger: ledgerAfterTopRead, prevCarry: r0.carryState, result: r1, projection: p1, now: BASE_TS + 60_000, label: 'stable-top-read' })
    assert.deepEqual(p1.reviewCards.map((c) => c.id), expectedOrder)
    assert.equal(p1.counts.pending, p1.counts.unread + p1.counts.readPending)
    assert.equal(p1.counts.readPending, 1)
    assert.deepEqual(p1.readPendingCards.map((c) => c.id), ['chat:newest'])
    assert.deepEqual(p1.unreadReviewCards.map((c) => c.id), ['item:pin', 'chat:blocked', 'chat:mid-hard', 'chat:mid-normal', 'chat:oldest'])

    // Mark oldest card read at even later timestamp (BASE_TS + 120_000) -> readAt MUST NOT reorder it above newer cards!
    const ledgerAfterOldRead = markSessionReadInLedger(r1.ledger, sOldest, BASE_TS + 120_000)
    const r2 = deriveBoardModel(world, ledgerAfterOldRead, r1.carryState, BASE_TS + 120_000)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world, prevLedger: ledgerAfterOldRead, prevCarry: r1.carryState, result: r2, projection: p2, now: BASE_TS + 120_000, label: 'stable-old-read' })
    assert.deepEqual(p2.reviewCards.map((c) => c.id), expectedOrder)
    assert.deepEqual(p2.readPendingCards.map((c) => c.id), ['chat:newest', 'chat:oldest'])

    // Mark mid hard-interrupted card read -> still stays at index 3!
    const ledgerAfterHardRead = markSessionReadInLedger(r2.ledger, sMidHard, BASE_TS + 180_000)
    const r3 = deriveBoardModel(world, ledgerAfterHardRead, r2.carryState, BASE_TS + 180_000)
    const p3 = projectBoardModel(r3.model)
    assert.deepEqual(p3.reviewCards.map((c) => c.id), expectedOrder)

    // Toggle chat:oldest back to unread (`markUnread`) -> still stays at index 5!
    const ledgerAfterMarkUnread = reopenSessionInLedger(r3.ledger, 'chat:oldest', BASE_TS + 240_000)
    const r4 = deriveBoardModel(world, ledgerAfterMarkUnread, r3.carryState, BASE_TS + 240_000)
    const p4 = projectBoardModel(r4.model)
    assert.deepEqual(p4.reviewCards.map((c) => c.id), expectedOrder)
    assert.equal(p4.counts.unread, 4)
    assert.equal(p4.counts.readPending, 2)
  })

  test('Item #398 Root Cause 3: Slow Track running_self with activeBgTaskCount/ownActiveChildCount records confirmedBgTasks so Fast Track working->done stays running_bg_tasks and never leaks into Done', () => {
    const sDiaSlow = makeSession({
      id: '2a98d053',
      rawState: 'working',
      reply: '正在后台下载安装包…',
      activeBgTaskCount: 1,
      ownActiveChildCount: 1,
      updatedAt: BASE_TS + 1_000
    })
    const slowWorld = makeWorld({
      capturedAt: BASE_TS + 1_000,
      partialSnapshot: false,
      rawSessions: [sDiaSlow]
    })
    const ledger0 = createEmptyLedger(true)
    const rSlow = deriveBoardModel(slowWorld, ledger0, createEmptyCarryState(), BASE_TS + 1_000)
    const pSlow = projectBoardModel(rSlow.model)
    assertAllTwelveInvariants({ world: slowWorld, prevLedger: ledger0, result: rSlow, projection: pSlow, now: BASE_TS + 1_000, label: '398-slow' })
    assert.equal(rSlow.model.sessionsById['2a98d053'].liveness, 'running_self')
    assert.ok(rSlow.carryState.confirmedBgTasks['2a98d053'], 'Slow Track MUST save confirmedBgTasks even while liveness is running_self')

    // Fast Track poll drops rawState to 'done' and omits slow bg/child counts:
    const fastWorld = makeWorld({
      capturedAt: BASE_TS + 3_000,
      partialSnapshot: true,
      rawSessions: [
        makeSession({
          id: '2a98d053',
          rawState: 'done',
          reply: '后台命令继续运行中',
          activeBgTaskCount: 0,
          ownActiveChildCount: 0,
          updatedAt: BASE_TS + 3_000
        })
      ]
    })
    const rFast = deriveBoardModel(fastWorld, rSlow.ledger, rSlow.carryState, BASE_TS + 3_000)
    const pFast = projectBoardModel(rFast.model)
    assertAllTwelveInvariants({ world: fastWorld, prevLedger: rSlow.ledger, prevCarry: rSlow.carryState, result: rFast, projection: pFast, now: BASE_TS + 3_000, label: '398-fast' })
    assert.equal(rFast.model.sessionsById['2a98d053'].liveness, 'running_bg_tasks', 'Fast Track must transition smoothly to running_bg_tasks instead of idle')
    assert.equal(pFast.workingCards.some((c) => c.id === '2a98d053'), true)

    // Even after ackSessionInLedger (clicking Done/Read), running_bg_tasks MUST remain in Working and NEVER enter Done!
    const acked = ackSessionInLedger(rFast.ledger, fastWorld.rawSessions[0], BASE_TS + 3_500)
    const rAck = deriveBoardModel(fastWorld, acked, rFast.carryState, BASE_TS + 3_500)
    const pAck = projectBoardModel(rAck.model)
    assertAllTwelveInvariants({ world: fastWorld, prevLedger: acked, prevCarry: rFast.carryState, result: rAck, projection: pAck, now: BASE_TS + 3_500, label: '398-ack' })
    assert.equal(pAck.workingCards.some((c) => c.id === '2a98d053'), true)
    assert.equal(pAck.doneCards.some((c) => c.id === '2a98d053'), false)
  })

  test('Item #405: multi-hop & single-hop cross-Bot handoff with acceptance status reply keeps parent in Working until all delegated workers finish, never leaks into Pending/Done, and severs cleanly on endedAt or human takeover', () => {
    const tHandoff = BASE_TS
    const tWorkerStart = BASE_TS + 141_000
    const tAckReply = BASE_TS + 170_000
    const tParentReply = BASE_TS + 177_000
    const tWorker2DoneCallback = BASE_TS + 216_000
    const tMid = BASE_TS + 250_000
    const tFinal = BASE_TS + 600_000

    const PARENT_BOT = 'aaaaaaaa-1111-4111-8111-111111111111'
    const DELEGATE_BOT = 'bbbbbbbb-2222-4222-8222-222222222222'
    const WORKER1 = 'cccccccc-3333-4333-8333-333333333333'
    const OLD_PARENT = 'dddddddd-4444-4444-8444-444444444444'
    const REUSED_BOT = 'eeeeeeee-5555-4555-8555-555555555555'
    const REUSED_WORKER = 'ffffffff-6666-4666-8666-666666666666'

    const parentBot = makeSession({
      id: PARENT_BOT,
      title: 'Migrate legacy skills and trim summaries',
      isBotChat: true,
      botName: 'AtlasBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      updatedAt: tParentReply,
      reply: '1. Local cleanup done; 2. Delegated core migration to RelayBot.'
    })
    const delegateBot = makeSession({
      id: DELEGATE_BOT,
      title: 'AtlasBot: Core migration task',
      isBotChat: true,
      botName: 'RelayBot',
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tWorker2DoneCallback,
      updatedAt: tWorker2DoneCallback,
      reply: '',
      prompt: '──── From: STRUCTWORKER_0001 (worker_done) ──── Subject: Worker 2 finished'
    })
    const worker1 = makeSession({
      id: WORKER1,
      title: 'Worker 1: Implement core audit module',
      isBotChat: false,
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorkerStart,
      updatedAt: tMid,
      reply: 'Phase A complete, continuing implementation…'
    })

    // Negative control: endedAt != null AND human took over target later.
    const oldParent = makeSession({
      id: OLD_PARENT,
      title: 'Earlier finished parent topic',
      isBotChat: true,
      botName: 'AtlasBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      updatedAt: tHandoff - 120_000,
      reply: 'Previous topic completed.'
    })
    const reusedBot = makeSession({
      id: REUSED_BOT,
      title: 'Independent follow-up topic',
      isBotChat: true,
      botName: 'RelayBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tMid - 10_000,
      updatedAt: tMid - 5_000,
      prompt: 'Please also enlarge the clear button hitbox',
      reply: 'Dispatched worker for the follow-up.'
    })
    const reusedWorker = makeSession({
      id: REUSED_WORKER,
      title: 'Worker for reused bot',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tMid - 4_000,
      updatedAt: tMid
    })

    const activeHandoffEdge = makeCrossBotEdge({
      id: 'msg_handoff_active_1',
      sourceSessionId: PARENT_BOT,
      targetSessionId: DELEGATE_BOT,
      purpose: 'handoff',
      rootKey: `${PARENT_BOT}:orca:rk1`,
      depth: 1,
      hasReply: true,
      repliedAt: tAckReply,
      endedAt: null,
      createdAt: tHandoff,
      lastAt: tHandoff
    })
    const endedHandoffEdge = makeCrossBotEdge({
      id: 'msg_handoff_ended_0',
      sourceSessionId: OLD_PARENT,
      targetSessionId: REUSED_BOT,
      purpose: 'handoff',
      rootKey: `${OLD_PARENT}:orca:rk0`,
      depth: 1,
      hasReply: true,
      repliedAt: tHandoff - 60_000,
      endedAt: tHandoff - 52_000,
      createdAt: tHandoff - 180_000,
      lastAt: tHandoff - 180_000
    })

    const worldActive = makeWorld({
      capturedAt: tMid,
      rawSessions: [parentBot, delegateBot, worker1, oldParent, reusedBot, reusedWorker],
      processEdges: [
        { parentId: DELEGATE_BOT, childId: WORKER1, active: true, createdAt: tWorkerStart },
        { parentId: REUSED_BOT, childId: REUSED_WORKER, active: true, createdAt: tMid - 4_000 }
      ],
      crossBotEdges: [activeHandoffEdge, endedHandoffEdge]
    })

    let ledger = ackSessionInLedger(createEmptyLedger(true), oldParent, tHandoff - 100_000)

    // 1. Multi-hop active handoff: parentBot MUST stay in Working (never Pending), nesting delegateBot -> Worker1.
    //    Meanwhile OLD_PARENT MUST stay idle (Done), completely severed from REUSED_BOT!
    const r1 = deriveBoardModel(worldActive, ledger, createEmptyCarryState(), tMid)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: worldActive, prevLedger: ledger, result: r1, projection: p1, now: tMid, label: '405-multihop' })

    assert.equal(r1.model.sessionsById[PARENT_BOT].liveness, 'running_bg_tasks')
    assert.equal(r1.model.sessionsById[DELEGATE_BOT].parentEdge?.parentId, PARENT_BOT)
    assert.equal(r1.model.sessionsById[WORKER1].parentEdge?.parentId, DELEGATE_BOT)
    assert.equal(p1.workingCards.some((c) => c.id === PARENT_BOT), true)
    assert.equal(p1.reviewCards.some((c) => c.id === PARENT_BOT), false, 'parentBot must NOT leak into Pending while delegated worker runs')
    assert.equal(r1.model.sessionsById[REUSED_BOT].parentEdge, null, 'ended + human-reused handoff must stay severed')
    assert.equal(r1.model.sessionsById[OLD_PARENT].liveness, 'idle', 'old finished handoff parent must NOT be revived')

    // 2. Even if user clicks Done (`ackSessionInLedger`) on parentBot while Worker1 runs, it stays in Working (NEVER Done).
    const ackedParent = ackSessionInLedger(r1.ledger, parentBot, tMid + 1_000)
    const r2 = deriveBoardModel(worldActive, ackedParent, r1.carryState, tMid + 1_000)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: worldActive, prevLedger: ackedParent, prevCarry: r1.carryState, result: r2, projection: p2, now: tMid + 1_000, label: '405-ack-while-running' })
    assert.equal(p2.workingCards.some((c) => c.id === PARENT_BOT), true)
    assert.equal(p2.doneCards.some((c) => c.id === PARENT_BOT), false)

    // 3. Single-hop active handoff (delegateBot itself working after acceptance reply, no worker yet) also keeps parentBot in Working.
    const worldSingleHop = makeWorld({
      capturedAt: tMid + 2_000,
      rawSessions: [parentBot, { ...delegateBot, rawState: 'working', updatedAt: tMid + 2_000 }],
      crossBotEdges: [activeHandoffEdge]
    })
    const r3 = deriveBoardModel(worldSingleHop, r2.ledger, r2.carryState, tMid + 2_000)
    const p3 = projectBoardModel(r3.model)
    assertAllTwelveInvariants({ world: worldSingleHop, prevLedger: r2.ledger, prevCarry: r2.carryState, result: r3, projection: p3, now: tMid + 2_000, label: '405-singlehop' })
    assert.equal(r3.model.sessionsById[PARENT_BOT].liveness, 'running_bg_tasks')
    assert.equal(p3.workingCards.some((c) => c.id === PARENT_BOT), true)

    // 4. Once all delegated workers & delegateBot finish and parentBot receives final completion reply,
    //    parentBot transitions cleanly back to Pending (`reviewCards`) as Unread!
    const parentDone = makeSession({
      ...parentBot,
      rawState: 'done',
      updatedAt: tFinal,
      reply: 'RelayBot finished the delegated migration and merged to main.'
    })
    const delegateDone = makeSession({
      ...delegateBot,
      rawState: 'done',
      updatedAt: tFinal - 2_000,
      reply: 'All verified and merged to main.'
    })
    const worker1Done = makeSession({
      ...worker1,
      rawState: 'done',
      updatedAt: tFinal - 5_000
    })
    const worldFinished = makeWorld({
      capturedAt: tFinal,
      rawSessions: [parentDone, delegateDone, worker1Done],
      processEdges: [{ parentId: DELEGATE_BOT, childId: WORKER1, active: false, createdAt: tWorkerStart }],
      crossBotEdges: [activeHandoffEdge]
    })
    const r4 = deriveBoardModel(worldFinished, r3.ledger, r3.carryState, tFinal)
    const p4 = projectBoardModel(r4.model)
    assertAllTwelveInvariants({ world: worldFinished, prevLedger: r3.ledger, prevCarry: r3.carryState, result: r4, projection: p4, now: tFinal, label: '405-finished-return' })
    assert.equal(r4.model.sessionsById[PARENT_BOT].liveness, 'idle')
    assert.equal(r4.model.sessionsById[PARENT_BOT].attention, 'unread')
    assert.equal(p4.workingCards.some((c) => c.id === PARENT_BOT), false)
    assert.equal(p4.reviewCards.some((c) => c.id === PARENT_BOT), true, 'parentBot must return to Pending once all delegated work completes and final reply arrives')
  })

  test('Regression (Case B1 & B2 / 7a72604f <-> 6bf953fe): completed dedicated handoff child stays linked under parent across ms/sec done-timestamp drift and never pops into Pending unless Needs-you / blocked / hard-interrupted / human-taken-over', () => {
    const tHandoff = BASE_TS
    const tReplySec = BASE_TS + 562_000 // SQLite second-truncated replied_at
    const tEndedSec = BASE_TS + 568_000 // SQLite second-truncated ended_at
    const tDoneMs = tEndedSec + 446 // Orca ms done stateStartedAt 446ms after ended_at!
    const tNow = tDoneMs + 30_000

    const PARENT_ID = '7a72604f-1676-40c8-b71f-4a0c2512031e'
    const CHILD_ID = '6bf953fe-291d-4df6-9531-4de9904d1b8e'
    const GRANDCHILD_BOT_ID = '6bf953fe-291d-4df6-9531-4de9904d2222'
    const TOP_LEVEL_BOT_ID = '11111111-1111-4111-8111-111111111111'
    const HUMAN_TAKEOVER_CHILD_ID = '22222222-2222-4222-8222-222222222222'

    const parentBot = makeSession({
      id: PARENT_ID,
      title: '示例站点配置邮箱转发与告警通知',
      isBotChat: true,
      botName: 'GrowthBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'working',
      stateStartedAt: tReplySec + 988,
      updatedAt: tNow - 5_000,
      reply: '继续配置 Cloudflare Email Sending...'
    })
    const handoffChild = makeSession({
      id: CHILD_ID,
      title: '启动 Worker 接单施工并回复分析助手',
      isBotChat: true,
      botName: 'WorkerBot',
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs + 1,
      prompt: '──── From: STRUCTWORKER_28D72D7C (worker_done) ──── done',
      reply: '已核验一致并向分析助手回报结果。'
    })
    const multiHopChild = makeSession({
      id: GRANDCHILD_BOT_ID,
      title: '二级 handoff 子任务',
      isBotChat: true,
      botName: 'AuditBot',
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs + 6_096,
      updatedAt: tDoneMs + 6_096,
      prompt: '──── From: ORCA_SESSION_ID:6BF953FE (handoff) ──── 复检线上',
      reply: '线上复检全部通过，已回报上级。'
    })
    const topLevelBot = makeSession({
      id: TOP_LEVEL_BOT_ID,
      title: '主人直聊顶层主任务',
      isBotChat: true,
      botName: 'GrowthBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      updatedAt: tNow - 10_000,
      reply: '顶层主任务已完成，请审阅。'
    })
    const humanTakeoverChild = makeSession({
      id: HUMAN_TAKEOVER_CHILD_ID,
      title: '主人亲自追问接管的子任务',
      isBotChat: true,
      botName: 'WorkerBot',
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tDoneMs + 5_000,
      updatedAt: tDoneMs + 5_000,
      prompt: '顺便再帮我改一下按钮样式',
      reply: '按钮样式也改好了。'
    })

    const edge1 = makeCrossBotEdge({
      id: 'msg_f6435c10b1ec',
      sourceSessionId: PARENT_ID,
      targetSessionId: CHILD_ID,
      purpose: 'handoff',
      rootKey: `${PARENT_ID}:orca:rk1`,
      depth: 1,
      hasReply: true,
      repliedAt: tReplySec,
      endedAt: tEndedSec,
      createdAt: tHandoff,
      lastAt: tHandoff
    })
    const edge2 = makeCrossBotEdge({
      id: 'msg_hop2',
      sourceSessionId: CHILD_ID,
      targetSessionId: GRANDCHILD_BOT_ID,
      purpose: 'handoff',
      rootKey: `${PARENT_ID}:orca:rk1`,
      depth: 2,
      hasReply: true,
      repliedAt: tReplySec,
      endedAt: tEndedSec,
      createdAt: tHandoff + 10_000,
      lastAt: tHandoff + 10_000
    })
    const edgeHumanTakeover = makeCrossBotEdge({
      id: 'msg_takeover',
      sourceSessionId: PARENT_ID,
      targetSessionId: HUMAN_TAKEOVER_CHILD_ID,
      purpose: 'handoff',
      rootKey: `${PARENT_ID}:orca:rk2`,
      depth: 1,
      hasReply: true,
      repliedAt: tReplySec,
      endedAt: tEndedSec,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    // Even if user previously opened `handoffChild` (leaving a readCursor without ackCursor),
    // it MUST still stay attached to parent AND MUST NOT appear in Pending (`reviewCards`)!
    let ledger = createEmptyLedger(true)
    ledger = markSessionReadInLedger(ledger, handoffChild, tDoneMs + 3_000)

    const world1 = makeWorld({
      capturedAt: tNow,
      rawSessions: [parentBot, handoffChild, multiHopChild, topLevelBot, humanTakeoverChild],
      crossBotEdges: [edge1, edge2, edgeHumanTakeover]
    })
    const r1 = deriveBoardModel(world1, ledger, createEmptyCarryState(), tNow)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: world1, prevLedger: ledger, result: r1, projection: p1, now: tNow, label: 'caseB-normal-done' })

    // B1: Dedicated handoff children (1-hop & 2-hop) stay linked under parent despite done-state ms timestamp > endedAt.
    assert.equal(r1.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(r1.model.sessionsById[CHILD_ID].parentEdge?.active, false)
    assert.equal(r1.model.sessionsById[PARENT_ID].childNodeIds.includes(CHILD_ID), true)
    assert.equal(r1.model.sessionsById[GRANDCHILD_BOT_ID].parentEdge?.parentId, CHILD_ID)

    // B2: Dedicated handoff children do NOT pop into Pending (`reviewCards`) after normal completion.
    assert.equal(p1.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_ID), false, '1-hop handoff child must not pop into Pending')
    assert.equal(p1.reviewCards.some((c) => c.cardType === 'session' && c.id === GRANDCHILD_BOT_ID), false, '2-hop handoff child must not pop into Pending')
    assert.equal(r1.model.sessionsById[CHILD_ID].attention, 'acked')
    assert.equal(r1.model.sessionsById[GRANDCHILD_BOT_ID].attention, 'acked')

    // Positive controls: top-level owner Bot chat AND human-taken-over child MUST still land in Pending (`reviewCards`)!
    assert.equal(p1.reviewCards.some((c) => c.cardType === 'session' && c.id === TOP_LEVEL_BOT_ID), true, 'top-level Bot task must stay in Pending')
    assert.equal(r1.model.sessionsById[HUMAN_TAKEOVER_CHILD_ID].parentEdge, null, 'human takeover after endedAt must sever old edge')
    assert.equal(p1.reviewCards.some((c) => c.cardType === 'session' && c.id === HUMAN_TAKEOVER_CHILD_ID), true, 'human-taken-over chat must appear in Pending')

    // Exception 1: When the handoff child raises a `Needs you` decision item, the DecisionCard MUST appear in Pending!
    const decisionOnChild = makeDecision({
      id: 'item:999',
      botName: 'WorkerBot',
      chatId: CHILD_ID,
      title: '需要拍板：确认生产配置变更',
      version: 1,
      updatedAt: tNow + 1_000
    })
    const worldWithDecision = makeWorld({
      ...world1,
      capturedAt: tNow + 1_000,
      needsYouItems: [decisionOnChild]
    })
    const r2 = deriveBoardModel(worldWithDecision, r1.ledger, r1.carryState, tNow + 1_000)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: worldWithDecision, prevLedger: r1.ledger, prevCarry: r1.carryState, result: r2, projection: p2, now: tNow + 1_000, label: 'caseB-needs-you' })
    assert.equal(p2.reviewCards.some((c) => c.cardType === 'decision' && c.id === 'item:999'), true, 'Needs-you DecisionCard from handoff child MUST appear in Pending')

    // Exception 2: When the handoff child suffers an unacked hard interruption (e.g., failed/quota),
    // it surfaces in the parent's `interruptedChildRefs` only.
    const failedChild = {
      ...handoffChild,
      interruption: { kind: 'failed' as const, sig: `failed|${tDoneMs + 1}|err`, hard: true, label: '执行失败' }
    }
    const worldWithFailure = makeWorld({
      capturedAt: tNow + 2_000,
      rawSessions: [parentBot, failedChild],
      crossBotEdges: [edge1]
    })
    const r3 = deriveBoardModel(worldWithFailure, createEmptyLedger(true), createEmptyCarryState(), tNow + 2_000)
    const p3 = projectBoardModel(r3.model)
    assertAllTwelveInvariants({ world: worldWithFailure, prevLedger: createEmptyLedger(true), result: r3, projection: p3, now: tNow + 2_000, label: 'caseB-hard-fail' })
    assert.equal(r3.model.sessionsById[CHILD_ID].failureOwnerId, PARENT_ID)
    assert.equal(p3.workingTree.nodesById[PARENT_ID].interruptedChildRefs.some((ref) => ref.sessionId === CHILD_ID), true)
    assert.equal(p3.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_ID), false)

    // Safety guard: Closed handoff edge (`active: false`) MUST NEVER revive a finished parent if child later restarts `working`,
    // and restarting `working` after `endedAt` severs the old closed edge cleanly!
    const parentDone = { ...parentBot, rawState: 'done' as const, updatedAt: tNow + 3_000 }
    const childRestarted = { ...handoffChild, rawState: 'working' as const, stateStartedAt: tNow + 3_000, updatedAt: tNow + 3_000 }
    const worldRestart = makeWorld({
      capturedAt: tNow + 3_000,
      rawSessions: [parentDone, childRestarted],
      crossBotEdges: [edge1]
    })
    const r4 = deriveBoardModel(worldRestart, createEmptyLedger(true), createEmptyCarryState(), tNow + 3_000)
    const p4 = projectBoardModel(r4.model)
    assertAllTwelveInvariants({ world: worldRestart, prevLedger: createEmptyLedger(true), result: r4, projection: p4, now: tNow + 3_000, label: 'caseB-child-restarted' })
    assert.equal(r4.model.sessionsById[CHILD_ID].parentEdge, null, 'restarting working after endedAt must sever old closed edge')
    assert.equal(r4.model.sessionsById[PARENT_ID].liveness, 'idle', 'finished parent must never be revived by closed edge')
  })

  test('v0.10.14 Inactive orchestration edges preserve static parent-child lineage for interrupted batch handoff trees without reviving Working', () => {
    const coord = makeSession({
      id: 'coord-quota',
      isBotChat: true,
      isHomeChat: true,
      botName: 'OpsBot',
      rawState: 'done',
      interruption: { kind: 'quota', sig: 'quota|1|c', hard: true, label: '配额不足' }
    })
    const w1 = makeSession({
      id: 'worker-quota-1',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false,
      rawState: 'done',
      interruption: { kind: 'quota', sig: 'quota|1|w1', hard: true, label: '配额不足' }
    })
    const w2 = makeSession({
      id: 'worker-quota-2',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false,
      rawState: 'done',
      interruption: { kind: 'quota', sig: 'quota|1|w2', hard: true, label: '配额不足' }
    })

    const world = makeWorld({
      rawSessions: [coord, w1, w2],
      orchestrationEdges: [
        { parentId: 'coord-quota', childId: 'worker-quota-1', active: false },
        { parentId: 'coord-quota', childId: 'worker-quota-2', active: false }
      ]
    })
    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), BASE_TS)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: BASE_TS, label: 'inactive-orch-lineage' })

    // Static parentEdge is preserved with `active: false` so batch handoff can group the full interrupted tree:
    assert.equal(res.model.sessionsById['worker-quota-1'].parentEdge?.parentId, 'coord-quota')
    assert.equal(res.model.sessionsById['worker-quota-1'].parentEdge?.active, false)
    assert.equal(res.model.sessionsById['worker-quota-2'].parentEdge?.parentId, 'coord-quota')
    // Zero false Working revival:
    assert.equal(res.model.sessionsById['coord-quota'].liveness, 'idle')
    assert.equal(proj.counts.workingTotal, 0)
    assert.equal(proj.counts.pending, 1)
    const coordCard = proj.reviewCards[0]
    assert.ok(coordCard.cardType === 'session')
    assert.deepEqual(coordCard.interruptedChildRefs?.map((r) => r.sessionId).sort(), ['worker-quota-1', 'worker-quota-2'])
  })

  test('v0.10.14 DecisionCard pure follow-up reply single-card collapse + snooze & subtask escape hatches', () => {
    const sessReplying = makeSession({
      id: 'chat:dec-bot',
      isBotChat: true,
      botName: 'OpsBot',
      rawState: 'working',
      prompt: '/in-your-own-words 解释一下方案 B',
      stateStartedAt: BASE_TS - 25_000,
      updatedAt: BASE_TS
    })
    const decision = makeDecision({
      id: 'item:441',
      botName: 'OpsBot',
      chatId: 'chat:dec-bot',
      title: '确认上线方案',
      version: 1,
      updatedAt: BASE_TS - 60_000
    })

    // Scenario 1: Active unread decision + pure self-reply -> folds onto DecisionCard, zero duplicate in Working!
    const worldPure = makeWorld({
      rawSessions: [sessReplying],
      needsYouItems: [decision]
    })
    const ledger = createEmptyLedger(true)
    const resPure = deriveBoardModel(worldPure, ledger, createEmptyCarryState(), BASE_TS)
    const projPure = projectBoardModel(resPure.model)
    assertAllTwelveInvariants({ world: worldPure, prevLedger: ledger, result: resPure, projection: projPure, now: BASE_TS, label: 'dec-pure-reply' })

    assert.equal(projPure.counts.workingTotal, 0, 'pure follow-up reply must not clone in Working')
    assert.equal(projPure.workingCards.length, 0)
    assert.equal(projPure.reviewCards.length, 1)
    const decCard = projPure.reviewCards[0]
    assert.equal(decCard.cardType, 'decision')
    if (decCard.cardType === 'decision') {
      assert.equal(decCard.linkedSessionSummary?.sessionId, 'chat:dec-bot')
      assert.equal(decCard.linkedSessionSummary?.liveness, 'running_self')
      assert.equal(decCard.linkedSessionSummary?.workingSinceAt, BASE_TS - 25_000)
      assert.ok(decCard.linkedSessionSummary?.promptPreview?.includes('/in-your-own-words'))
    }

    // Escape hatch A: Snoozing the decision immediately restores the running session to Working!
    const snoozedLedger = snoozeDecisionInLedger(resPure.ledger, decision, 'until_new_reply', null, BASE_TS + 1_000)
    const resSnoozed = deriveBoardModel(worldPure, snoozedLedger, resPure.carryState, BASE_TS + 1_000)
    const projSnoozed = projectBoardModel(resSnoozed.model)
    assertAllTwelveInvariants({ world: worldPure, prevLedger: snoozedLedger, prevCarry: resPure.carryState, result: resSnoozed, projection: projSnoozed, now: BASE_TS + 1_000, label: 'dec-snoozed-escape' })
    assert.equal(projSnoozed.counts.workingTotal, 1)
    assert.equal(projSnoozed.workingCards[0].id, 'chat:dec-bot')

    // Escape hatch B (Scenario 2): Real active child worker keeps parent in Working with `hasPendingDecision: true`!
    const subWorker = makeSession({
      id: 'chat:sub-w',
      origin: 'worker',
      isSupervisedWorker: true,
      hadHumanInteraction: false,
      rawState: 'working'
    })
    const worldSubtasks = makeWorld({
      rawSessions: [sessReplying, subWorker],
      orchestrationEdges: [{ parentId: 'chat:dec-bot', childId: 'chat:sub-w', active: true }],
      needsYouItems: [decision]
    })
    const resSub = deriveBoardModel(worldSubtasks, ledger, createEmptyCarryState(), BASE_TS + 2_000)
    const projSub = projectBoardModel(resSub.model)
    assertAllTwelveInvariants({ world: worldSubtasks, prevLedger: ledger, result: resSub, projection: projSub, now: BASE_TS + 2_000, label: 'dec-with-subtasks' })
    assert.equal(projSub.counts.workingTotal, 2)
    assert.equal(projSub.workingCards.find((c) => c.id === 'chat:dec-bot')?.hasPendingDecision, true)
    assert.equal(projSub.reviewCards.some((c) => c.cardType === 'decision' && c.id === 'item:441'), true)
  })

  test('Working card subtle force-complete (`workingDismissal`): moves stuck waiting_external / working-item / running_self into Done without bouncing across slow & fast polls, preserves budget round-trip, and auto-wakes on new reply / new turn / post-dismissal subtree completion / reopen', () => {
    const t0 = BASE_TS
    const stuckWait = makeSession({
      id: 'sess-stuck-wait',
      rawState: 'done',
      prompt: '还是没通吗',
      reply: '巡检任务已不在自动化列表里，接下来怎么处理？',
      updatedAt: t0
    })
    const stuckWorkItem = makeSession({
      id: 'sess-stuck-item',
      rawState: 'done',
      activeWorkingItemCount: 1,
      prompt: '跟进旧项目',
      reply: '阶段一已交付。',
      updatedAt: t0
    })
    const stuckSelf = makeSession({
      id: 'sess-stuck-self',
      rawState: 'working',
      stateStartedAt: t0 - 45 * 60_000,
      prompt: '长跑卡死命令',
      reply: '',
      updatedAt: t0
    })

    const w0 = makeWorld({
      capturedAt: t0 + 10_000,
      rawSessions: [stuckWait, stuckWorkItem, stuckSelf],
      waitingExternalSessionIds: ['sess-stuck-wait']
    })
    const r0 = deriveBoardModel(w0, createEmptyLedger(true), createEmptyCarryState(), t0 + 10_000)
    const p0 = projectBoardModel(r0.model)
    assertAllTwelveInvariants({ world: w0, prevLedger: createEmptyLedger(true), result: r0, projection: p0, now: t0 + 10_000, label: 'wd-initial' })
    assert.equal(p0.counts.workingTotal, 3)

    // Dismiss all three stuck working cards at tDismiss.
    const tDismiss = t0 + 20_000
    let ledger = forceCompleteWorkingSessionInLedger(r0.ledger, stuckWait, tDismiss)
    ledger = forceCompleteWorkingSessionInLedger(ledger, stuckWorkItem, tDismiss)
    ledger = forceCompleteWorkingSessionInLedger(ledger, stuckSelf, tDismiss)

    // Verify storage budget fitter preserves active workingDismissal records.
    const fitted = fitLedgerV3ToBudget(ledger)
    assert.ok(fitted.sessionIntents['sess-stuck-wait']?.workingDismissal)
    assert.ok(fitted.sessionIntents['sess-stuck-item']?.workingDismissal)
    assert.ok(fitted.sessionIntents['sess-stuck-self']?.workingDismissal)

    // Fast Track partialSnapshot right after dismiss (even with old carryState containing confirmedBgTasks):
    // MUST stay cleanly in Done with ZERO bounce back to Working!
    const wFast = makeWorld({
      capturedAt: tDismiss + 2_000,
      partialSnapshot: true,
      rawSessions: [stuckWait, stuckWorkItem, stuckSelf],
      waitingExternalSessionIds: ['sess-stuck-wait']
    })
    const rFast = deriveBoardModel(wFast, fitted, r0.carryState, tDismiss + 2_000)
    const pFast = projectBoardModel(rFast.model)
    assertAllTwelveInvariants({ world: wFast, prevLedger: fitted, prevCarry: r0.carryState, result: rFast, projection: pFast, now: tDismiss + 2_000, label: 'wd-fast-no-bounce' })
    assert.equal(pFast.counts.workingTotal, 0)
    assert.equal(pFast.doneCards.length, 3)

    // Slow Track refresh later: still zero bounce!
    const wSlow = makeWorld({
      capturedAt: tDismiss + 60_000,
      partialSnapshot: false,
      rawSessions: [stuckWait, stuckWorkItem, stuckSelf],
      waitingExternalSessionIds: ['sess-stuck-wait']
    })
    const rSlow = deriveBoardModel(wSlow, rFast.ledger, rFast.carryState, tDismiss + 60_000)
    const pSlow = projectBoardModel(rSlow.model)
    assertAllTwelveInvariants({ world: wSlow, prevLedger: rFast.ledger, prevCarry: rFast.carryState, result: rSlow, projection: pSlow, now: tDismiss + 60_000, label: 'wd-slow-no-bounce' })
    assert.equal(pSlow.counts.workingTotal, 0)
    assert.equal(pSlow.doneCards.length, 3)

    // Auto-wake 1: `sess-stuck-self` finishes with a brand-new reply -> wakes straight into Pending (unread)!
    const tWake = tDismiss + 120_000
    const wWakeReply = makeWorld({
      capturedAt: tWake,
      rawSessions: [
        stuckWait,
        stuckWorkItem,
        { ...stuckSelf, rawState: 'done', reply: '后台任务最终执行完成并输出报告。', updatedAt: tWake }
      ],
      waitingExternalSessionIds: ['sess-stuck-wait']
    })
    const rWakeReply = deriveBoardModel(wWakeReply, rSlow.ledger, rSlow.carryState, tWake)
    const pWakeReply = projectBoardModel(rWakeReply.model)
    assertAllTwelveInvariants({ world: wWakeReply, prevLedger: rSlow.ledger, prevCarry: rSlow.carryState, result: rWakeReply, projection: pWakeReply, now: tWake, label: 'wd-wake-reply' })
    assert.equal(pWakeReply.reviewCards.some((c) => c.id === 'sess-stuck-self'), true)
    assert.equal(pWakeReply.doneCards.some((c) => c.id === 'sess-stuck-wait'), true)

    // Auto-wake 2: `sess-stuck-item` starts a brand-new turn (`stateStartedAt > dismissedAt`) -> wakes back into Working!
    const tNewTurn = tWake + 10_000
    const wNewTurn = makeWorld({
      capturedAt: tNewTurn,
      rawSessions: [
        stuckWait,
        { ...stuckWorkItem, rawState: 'working', stateStartedAt: tNewTurn, prompt: '继续推进阶段二', updatedAt: tNewTurn }
      ],
      waitingExternalSessionIds: ['sess-stuck-wait']
    })
    const rNewTurn = deriveBoardModel(wNewTurn, rWakeReply.ledger, rWakeReply.carryState, tNewTurn)
    const pNewTurn = projectBoardModel(rNewTurn.model)
    assertAllTwelveInvariants({ world: wNewTurn, prevLedger: rWakeReply.ledger, prevCarry: rWakeReply.carryState, result: rNewTurn, projection: pNewTurn, now: tNewTurn, label: 'wd-wake-new-turn' })
    assert.equal(pNewTurn.workingCards.some((c) => c.id === 'sess-stuck-item'), true)

    // Auto-wake 3: Manual Reopen from Done clears `workingDismissal` -> restores live state cleanly!
    const reopenedLedger = reopenSessionInLedger(rNewTurn.ledger, 'sess-stuck-wait', tNewTurn + 5_000)
    assert.equal(reopenedLedger.sessionIntents['sess-stuck-wait']?.workingDismissal, null)
    const rReopen = deriveBoardModel(wNewTurn, reopenedLedger, rNewTurn.carryState, tNewTurn + 5_000)
    const pReopen = projectBoardModel(rReopen.model)
    assertAllTwelveInvariants({ world: wNewTurn, prevLedger: reopenedLedger, prevCarry: rNewTurn.carryState, result: rReopen, projection: pReopen, now: tNewTurn + 5_000, label: 'wd-reopen' })
    assert.equal(pReopen.workingCards.some((c) => c.id === 'sess-stuck-wait'), true)
  })
})
