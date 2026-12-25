// Regression & boundary test suite for cross-Bot delegation targeting a long-lived
// multiplexed Bot Home Chat (`isHomeChat === true`) vs dedicated `--chat new` Bot topics.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  projectBoardModel
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeCrossBotEdge,
  makeSession,
  makeWorld
} from './invariantChecker'
import { projectBoardSnapshotData } from '../../state'

describe('Cross-Bot Home Chat Subtree Isolation & Exact Causal Attribution', () => {
  test('Incident reproduction (22:11 CoordBot -> WorkerBot Home Chat): never swallows pre-existing WorkerBot mainline or its 4 older SDK workers into CoordBot', () => {
    const tSoyStart = BASE_TS // 21:58 — WorkerBot Home Chat already running 13m
    const tSdkWorkersStart = BASE_TS + 3 * 60_000 // 22:01 — 4 unrelated SDK upgrade workers started 10m before handoff
    const tHandoff = BASE_TS + 13 * 60_000 // 22:11 — CoordBot sends single handoff to WorkerBot Home Chat
    const tNow = tHandoff + 31_000 // 31s into CoordBot handoff

    const COORDBOT_HOME = '8d5c28ee-ac11-48aa-b225-c0b725dee661'
    const WORKER_HOME = '0009d7e6-972d-4454-aa8f-c0df55c9d41a'
    const SDK_WORKERS = [
      'sdk0117-site-a',
      'sdk0117-site-b',
      'sdk0117-auv',
      'sdk0117-site-c'
    ]

    const coordbotHome = makeSession({
      id: COORDBOT_HOME,
      title: '协调助手 Home Chat',
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'working',
      stateStartedAt: tHandoff,
      updatedAt: tNow,
      prompt: '把 Board Pro 那个状态残留 bug 交给执行助手修一下'
    })
    const soyHome = makeSession({
      id: WORKER_HOME,
      title: '🤖执行助手 Home Chat',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'working',
      stateStartedAt: tSoyStart,
      updatedAt: tNow,
      ownActiveChildCount: SDK_WORKERS.length,
      prompt: '同步升级 6 个现役核心业务站至 Core SDK v0.1.17'
    })
    const sdkWorkers = SDK_WORKERS.map((name, idx) =>
      makeSession({
        id: `worker-${name}`,
        title: name,
        workspace: name,
        origin: 'worker',
        isSupervisedWorker: true,
        isDispatchedWorkerPrompt: true,
        hadHumanInteraction: false,
        rawState: 'working',
        stateStartedAt: tSdkWorkersStart + idx * 5_000,
        updatedAt: tNow - 2_000
      })
    )

    const handoffEdge = makeCrossBotEdge({
      id: 'msg_7e372973f3d7',
      sourceSessionId: COORDBOT_HOME,
      targetSessionId: WORKER_HOME,
      purpose: 'handoff',
      rootKey: `${COORDBOT_HOME}:orca:rk_454`,
      depth: 1,
      hasReply: false,
      repliedAt: null,
      endedAt: null,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    const world = makeWorld({
      capturedAt: tNow,
      rawSessions: [coordbotHome, soyHome, ...sdkWorkers],
      orchestrationEdges: sdkWorkers.map((w, idx) => ({
        parentId: WORKER_HOME,
        childId: w.id,
        dispatchId: `ctx_sdk_${idx}`,
        forMessageId: null,
        active: true,
        createdAt: tSdkWorkersStart + idx * 5_000
      })),
      crossBotEdges: [handoffEdge]
    })

    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tNow)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: tNow, label: '22:11-repro' })

    // 1. CoordBot MUST NOT swallow WorkerBot Home Chat or its 4 unrelated pre-existing SDK workers!
    const coordbotEntity = res.model.sessionsById[COORDBOT_HOME]
    assert.equal(coordbotEntity.parentEdge, null)
    assert.deepEqual(coordbotEntity.childNodeIds, [])
    assert.equal(coordbotEntity.subtreeStats.running, 0)
    assert.equal(proj.workingTree.nodesById[COORDBOT_HOME].childIds.length, 0)

    // 2. WorkerBot Home Chat MUST remain an independent top-level Working root with its own 4 SDK workers!
    const soyEntity = res.model.sessionsById[WORKER_HOME]
    assert.equal(soyEntity.parentEdge, null, 'WorkerBot Home Chat must NOT be swallowed under CoordBot')
    assert.equal(soyEntity.subtreeStats.running, 4)
    assert.equal(proj.workingTree.roots.includes(COORDBOT_HOME), true)
    assert.equal(proj.workingTree.roots.includes(WORKER_HOME), true)
    assert.equal(proj.workingTree.counts.workingRoots, 2)
    assert.equal(proj.workingTree.counts.workingSubtasks, 4)
    assert.equal(proj.workingTree.counts.workingTotal, 6)
    for (const w of sdkWorkers) {
      assert.equal(res.model.sessionsById[w.id].parentEdge?.parentId, WORKER_HOME)
    }
  })

  test('Shared Home Chat with BOTH pre-existing unrelated workers AND a newly spawned forMessageId-matched worker: exact causal attribution without cross-talk + accurate resumeCoordinator routing', () => {
    const tSoyStart = BASE_TS
    const tSdkStart = BASE_TS + 3 * 60_000
    const tHandoff = BASE_TS + 13 * 60_000
    const tNewWorker = tHandoff + 65_000
    const tNow = tNewWorker + 20_000

    const COORDBOT_HOME = '8d5c28ee-ac11-48aa-b225-c0b725dee661'
    const WORKER_HOME = '0009d7e6-972d-4454-aa8f-c0df55c9d41a'
    const OLD_WORKER_1 = 'worker-sdk-1'
    const OLD_WORKER_2 = 'worker-sdk-2'
    const NEW_CAUSAL_WORKER = 'worker-fix-454'

    // CoordBot sent handoff and is now `done` itself while waiting on its delegated worker.
    const coordbotHome = makeSession({
      id: COORDBOT_HOME,
      title: '协调助手 Home Chat',
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'done',
      stateStartedAt: tHandoff,
      updatedAt: tHandoff + 5_000,
      reply: '已转交执行助手排查并修复。'
    })
    const soyHome = makeSession({
      id: WORKER_HOME,
      title: '🤖执行助手 Home Chat',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'working',
      stateStartedAt: tSoyStart,
      updatedAt: tNow,
      // Native dock reports 3 active workers (2 old SDK + 1 new causal worker).
      ownActiveChildCount: 3
    })
    const oldW1 = makeSession({
      id: OLD_WORKER_1,
      title: 'sdk0117-site-a',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tSdkStart,
      updatedAt: tNow
    })
    const oldW2 = makeSession({
      id: OLD_WORKER_2,
      title: 'sdk0117-auv',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tSdkStart + 5_000,
      updatedAt: tNow
    })
    const newCausalWorker = makeSession({
      id: NEW_CAUSAL_WORKER,
      title: 'fix-relay-badge-stale',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tNewWorker,
      updatedAt: tNow
    })

    const handoffEdge = makeCrossBotEdge({
      id: 'msg_handoff_454',
      sourceSessionId: COORDBOT_HOME,
      targetSessionId: WORKER_HOME,
      purpose: 'handoff',
      rootKey: `${COORDBOT_HOME}:orca:rk_454`,
      depth: 1,
      hasReply: true,
      repliedAt: tHandoff + 15_000,
      endedAt: null,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    const world = makeWorld({
      capturedAt: tNow,
      rawSessions: [coordbotHome, soyHome, oldW1, oldW2, newCausalWorker],
      orchestrationEdges: [
        { parentId: WORKER_HOME, childId: OLD_WORKER_1, dispatchId: 'ctx_old_1', active: true, createdAt: tSdkStart },
        { parentId: WORKER_HOME, childId: OLD_WORKER_2, dispatchId: 'ctx_old_2', active: true, createdAt: tSdkStart + 5_000 },
        {
          parentId: WORKER_HOME,
          childId: NEW_CAUSAL_WORKER,
          dispatchId: 'ctx_new_454',
          forMessageId: 'msg_handoff_454',
          active: true,
          createdAt: tNewWorker
        }
      ],
      crossBotEdges: [handoffEdge]
    })

    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tNow)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: tNow, label: 'home-forMessageId-causal' })

    // CoordBot stays in Working (`running_bg_tasks`) with ONLY the exact causal worker `NEW_CAUSAL_WORKER`!
    assert.equal(res.model.sessionsById[COORDBOT_HOME].liveness, 'running_bg_tasks')
    assert.deepEqual(proj.workingTree.nodesById[COORDBOT_HOME].childIds, [NEW_CAUSAL_WORKER])
    assert.equal(res.model.sessionsById[COORDBOT_HOME].subtreeStats.running, 1)
    assert.equal(res.model.sessionsById[NEW_CAUSAL_WORKER].parentEdge?.parentId, COORDBOT_HOME)
    assert.equal(res.model.sessionsById[NEW_CAUSAL_WORKER].parentEdge?.strength, 'strong')
    assert.equal(res.model.sessionsById[NEW_CAUSAL_WORKER].parentEdge?.delegatedViaSessionId, WORKER_HOME)

    // WorkerBot Home Chat stays an independent top-level root with ONLY its 2 old SDK workers (and adjusted ownActiveChildCount = 2)!
    assert.equal(res.model.sessionsById[WORKER_HOME].parentEdge, null)
    assert.deepEqual([...proj.workingTree.nodesById[WORKER_HOME].childIds].sort(), [OLD_WORKER_1, OLD_WORKER_2].sort())
    assert.equal(res.model.sessionsById[WORKER_HOME].subtreeStats.running, 2)
    assert.equal(res.model.sessionsById[WORKER_HOME].ownActiveChildCount, 2)

    // Verify `resumeCoordinator` routing when `NEW_CAUSAL_WORKER` suffers a quota interruption:
    // MUST route coordinator handoff to its real Orca supervisor (WorkerBot Home Chat), NOT CoordBot!
    const failedCausalWorker = {
      ...newCausalWorker,
      rawState: 'done' as const,
      interruption: { kind: 'quota' as const, sig: `quota|${tNow}|q`, hard: true, label: '配额不足' }
    }
    const worldQuota = makeWorld({
      ...world,
      rawSessions: [coordbotHome, soyHome, oldW1, oldW2, failedCausalWorker],
      orchestrationEdges: [
        { parentId: WORKER_HOME, childId: OLD_WORKER_1, dispatchId: 'ctx_old_1', active: true, createdAt: tSdkStart },
        { parentId: WORKER_HOME, childId: OLD_WORKER_2, dispatchId: 'ctx_old_2', active: true, createdAt: tSdkStart + 5_000 },
        {
          parentId: WORKER_HOME,
          childId: NEW_CAUSAL_WORKER,
          dispatchId: 'ctx_new_454',
          forMessageId: 'msg_handoff_454',
          active: false,
          createdAt: tNewWorker
        }
      ]
    })
    const resQuota = deriveBoardModel(worldQuota, ledger, createEmptyCarryState(), tNow + 1_000)
    const snap = projectBoardSnapshotData(resQuota.model, { hiddenWorkspaces: [], locale: 'zh' })
    assert.equal(snap.cards.some((c) => c.id === NEW_CAUSAL_WORKER), false, 'failed worker has no card of its own')
    const failedCard = snap.foldedFailureCards.find((c) => c.id === NEW_CAUSAL_WORKER)
    assert.ok(failedCard)
    assert.equal(failedCard.resumeCoordinator, '🤖执行助手', 'quota handoff coordinator MUST stay the real supervisor WorkerBot')
  })

  test('Clean idle Home Chat accepting a single cross-Bot handoff (no pre-existing mainline/workers): attaches cleanly and severs on independent human reuse', () => {
    const tHandoff = BASE_TS + 60_000
    const tWorkerStart = tHandoff + 15_000
    const tNow = tWorkerStart + 10_000

    const COORDBOT_HOME = 'coordbot-home'
    const IDLE_WORKER_HOME = 'soy-home-clean'
    const NEW_WORKER = 'worker-clean-1'

    const coordbotHome = makeSession({
      id: COORDBOT_HOME,
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'done',
      stateStartedAt: tHandoff,
      updatedAt: tHandoff + 2_000
    })
    const soyClean = makeSession({
      id: IDLE_WORKER_HOME,
      botName: '执行助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'working',
      stateStartedAt: tHandoff + 2_000,
      updatedAt: tNow,
      isNonOwnerTurn: true
    })
    const newWorker = makeSession({
      id: NEW_WORKER,
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorkerStart,
      updatedAt: tNow
    })
    const edge = makeCrossBotEdge({
      id: 'msg_clean_ho',
      sourceSessionId: COORDBOT_HOME,
      targetSessionId: IDLE_WORKER_HOME,
      purpose: 'handoff',
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    const worldClean = makeWorld({
      capturedAt: tNow,
      rawSessions: [coordbotHome, soyClean, newWorker],
      orchestrationEdges: [{ parentId: IDLE_WORKER_HOME, childId: NEW_WORKER, active: true, createdAt: tWorkerStart }],
      crossBotEdges: [edge]
    })
    const ledger = createEmptyLedger(true)
    const r1 = deriveBoardModel(worldClean, ledger, createEmptyCarryState(), tNow)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: worldClean, prevLedger: ledger, result: r1, projection: p1, now: tNow, label: 'home-clean-attach' })

    assert.equal(r1.model.sessionsById[IDLE_WORKER_HOME].parentEdge?.parentId, COORDBOT_HOME)
    assert.equal(r1.model.sessionsById[NEW_WORKER].parentEdge?.parentId, IDLE_WORKER_HOME)
    assert.equal(r1.model.sessionsById[COORDBOT_HOME].liveness, 'running_bg_tasks')
    assert.equal(r1.model.sessionsById[COORDBOT_HOME].subtreeStats.running, 2)

    // Now owner sends a direct human turn to WorkerBot Home Chat (`isNonOwnerTurn: false`):
    // WorkerBot Home Chat immediately detaches back to top-level root!
    const soyHumanTurn = {
      ...soyClean,
      hadHumanInteraction: true,
      isNonOwnerTurn: false,
      prompt: '顺便帮我查一下线上 nginx 日志',
      stateStartedAt: tNow + 5_000,
      updatedAt: tNow + 5_000
    }
    const worldHuman = makeWorld({
      ...worldClean,
      capturedAt: tNow + 5_000,
      rawSessions: [coordbotHome, soyHumanTurn, newWorker]
    })
    const r2 = deriveBoardModel(worldHuman, r1.ledger, r1.carryState, tNow + 5_000)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: worldHuman, prevLedger: r1.ledger, prevCarry: r1.carryState, result: r2, projection: p2, now: tNow + 5_000, label: 'home-human-detach' })
    assert.equal(r2.model.sessionsById[IDLE_WORKER_HOME].parentEdge, null, 'direct human turn on Home Chat must detach cross-Bot soft edge')
    assert.equal(p2.workingTree.roots.includes(IDLE_WORKER_HOME), true)
  })

  test('Shared Home Chat targeted concurrently by two different Bots (GrowthBot + CoordBot): neither caller swallows the shared Home Chat', () => {
    const tGrowth = BASE_TS
    const tChao = BASE_TS + 13 * 60_000
    const tNow = tChao + 30_000

    const GROWTH = 'growth-chat'
    const CHAO = 'chao-home'
    const WORKER_HOME = 'soy-home'

    const growth = makeSession({ id: GROWTH, isBotChat: true, origin: 'bot_topic', rawState: 'done', updatedAt: tGrowth })
    const chao = makeSession({ id: CHAO, isBotChat: true, isHomeChat: true, origin: 'bot_home', rawState: 'working', stateStartedAt: tChao, updatedAt: tNow })
    const soyHome = makeSession({ id: WORKER_HOME, isBotChat: true, isHomeChat: true, origin: 'bot_home', rawState: 'working', stateStartedAt: tChao + 1_000, updatedAt: tNow, isNonOwnerTurn: true })

    const world = makeWorld({
      capturedAt: tNow,
      rawSessions: [growth, chao, soyHome],
      crossBotEdges: [
        makeCrossBotEdge({ id: 'msg_growth', sourceSessionId: GROWTH, targetSessionId: WORKER_HOME, purpose: 'handoff', createdAt: tGrowth, lastAt: tGrowth }),
        makeCrossBotEdge({ id: 'msg_chao', sourceSessionId: CHAO, targetSessionId: WORKER_HOME, purpose: 'handoff', createdAt: tChao, lastAt: tChao })
      ]
    })
    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tNow)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({ world, prevLedger: ledger, result: res, projection: proj, now: tNow, label: 'home-multi-caller' })

    assert.equal(res.model.sessionsById[WORKER_HOME].parentEdge, null)
    assert.equal(proj.workingTree.roots.includes(WORKER_HOME), true)
    assert.equal(proj.workingTree.roots.includes(CHAO), true)
    assert.equal(res.model.sessionsById[CHAO].subtreeStats.running, 0)
  })

  test('Dedicated `--chat new` non-home Bot topic + multi-level workers: full lifecycle attribution & v0.10.10 auto-convergence remain 100% intact', () => {
    const tHandoff = BASE_TS
    const tWorker = BASE_TS + 15_000
    const tMid = BASE_TS + 60_000
    const tDoneSec = BASE_TS + 180_000
    const tDoneMs = tDoneSec + 512

    const COORDBOT_HOME = 'coordbot-home'
    const DEDICATED_TOPIC = '84e9c295-80e1-4b49-b533-e92a607802bd'
    const WORKER_A = 'worker-dedicated-a'
    const WORKER_B = 'worker-dedicated-b'

    const coordbot = makeSession({
      id: COORDBOT_HOME,
      botName: '协调助手',
      isBotChat: true,
      isHomeChat: true,
      origin: 'bot_home',
      rawState: 'done',
      stateStartedAt: tHandoff,
      updatedAt: tHandoff + 5_000,
      reply: '已用 --chat new 交接给执行助手专项排查。'
    })
    const dedicatedTopic = makeSession({
      id: DEDICATED_TOPIC,
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tHandoff + 2_000,
      updatedAt: tMid - 5_000,
      prompt: '──── From: ORCA_SESSION_ID:COORDBOT (handoff) ──── 修复跨 Bot 串台',
      reply: '已接手并启动两个隔离 Worker。'
    })
    const workerA = makeSession({
      id: WORKER_A,
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorker,
      updatedAt: tMid
    })
    const workerB = makeSession({
      id: WORKER_B,
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tWorker + 2_000,
      updatedAt: tMid
    })

    const edgeOpen = makeCrossBotEdge({
      id: 'msg_df2d97c46568',
      sourceSessionId: COORDBOT_HOME,
      targetSessionId: DEDICATED_TOPIC,
      purpose: 'handoff',
      rootKey: `${COORDBOT_HOME}:orca:rk_455`,
      depth: 1,
      hasReply: true,
      repliedAt: tHandoff + 10_000,
      endedAt: null,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    // Phase 1: While workers are running, full 3-level tree `CoordBot -> dedicatedTopic -> [workerA, workerB]` is shown.
    const worldRunning = makeWorld({
      capturedAt: tMid,
      rawSessions: [coordbot, dedicatedTopic, workerA, workerB],
      orchestrationEdges: [
        { parentId: DEDICATED_TOPIC, childId: WORKER_A, active: true, createdAt: tWorker },
        { parentId: DEDICATED_TOPIC, childId: WORKER_B, active: true, createdAt: tWorker + 2_000 }
      ],
      crossBotEdges: [edgeOpen]
    })
    const ledger = createEmptyLedger(true)
    const r1 = deriveBoardModel(worldRunning, ledger, createEmptyCarryState(), tMid)
    const p1 = projectBoardModel(r1.model)
    assertAllTwelveInvariants({ world: worldRunning, prevLedger: ledger, result: r1, projection: p1, now: tMid, label: 'dedicated-running' })

    assert.equal(r1.model.sessionsById[COORDBOT_HOME].liveness, 'running_bg_tasks')
    assert.equal(r1.model.sessionsById[DEDICATED_TOPIC].parentEdge?.parentId, COORDBOT_HOME)
    assert.equal(r1.model.sessionsById[DEDICATED_TOPIC].parentEdge?.active, true)
    assert.equal(r1.model.sessionsById[WORKER_A].parentEdge?.parentId, DEDICATED_TOPIC)
    assert.equal(r1.model.sessionsById[WORKER_B].parentEdge?.parentId, DEDICATED_TOPIC)
    assert.equal(r1.model.sessionsById[COORDBOT_HOME].subtreeStats.running, 3)
    assert.equal(p1.workingTree.counts.workingRoots, 1)
    assert.equal(p1.workingTree.counts.workingSubtasks, 3)

    // Phase 2: Workers finish & handoff ends -> dedicated topic keeps closed parentEdge AND auto-converges to `acked` (v0.10.10)!
    const worldDone = makeWorld({
      capturedAt: tDoneMs + 5_000,
      rawSessions: [
        { ...coordbot, rawState: 'done', updatedAt: tDoneMs + 2_000, reply: '执行助手已完成修复并交付。' },
        { ...dedicatedTopic, rawState: 'done', stateStartedAt: tDoneMs, updatedAt: tDoneMs + 1, reply: '全部验证通过，已回报协调助手。' },
        { ...workerA, rawState: 'done', updatedAt: tDoneSec - 5_000 },
        { ...workerB, rawState: 'done', updatedAt: tDoneSec - 4_000 }
      ],
      orchestrationEdges: [
        { parentId: DEDICATED_TOPIC, childId: WORKER_A, active: false, createdAt: tWorker },
        { parentId: DEDICATED_TOPIC, childId: WORKER_B, active: false, createdAt: tWorker + 2_000 }
      ],
      crossBotEdges: [{ ...edgeOpen, repliedAt: tDoneSec, endedAt: tDoneSec }]
    })
    const r2 = deriveBoardModel(worldDone, r1.ledger, r1.carryState, tDoneMs + 5_000)
    const p2 = projectBoardModel(r2.model)
    assertAllTwelveInvariants({ world: worldDone, prevLedger: r1.ledger, prevCarry: r1.carryState, result: r2, projection: p2, now: tDoneMs + 5_000, label: 'dedicated-done' })

    assert.equal(r2.model.sessionsById[DEDICATED_TOPIC].parentEdge?.parentId, COORDBOT_HOME)
    assert.equal(r2.model.sessionsById[DEDICATED_TOPIC].parentEdge?.active, false)
    assert.equal(r2.model.sessionsById[DEDICATED_TOPIC].attention, 'acked', 'v0.10.10: dedicated non-home handoff child must auto-converge to acked')
    assert.equal(p2.reviewCards.some((c) => c.cardType === 'session' && c.id === DEDICATED_TOPIC), false)
    assert.equal(p2.reviewCards.some((c) => c.cardType === 'session' && c.id === COORDBOT_HOME), true)
  })
})
