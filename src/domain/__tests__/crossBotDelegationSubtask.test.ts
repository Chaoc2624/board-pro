// Real-sample regression suite for cross-Bot delegation subtasks (`question` & `handoff`):
// Verifies unified SSOT behavior across graph grouping, Pending inbox suppression,
// human-initiated chat preservation, orphan delegation handling, and safety escape valves.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ackSessionInLedger,
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  markSessionReadInLedger,
  projectBoardModel
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeCrossBotEdge,
  makeDecision,
  makeSession,
  makeWorld
} from './invariantChecker'

describe('Cross-Bot Delegation Subtasks (`question` & `handoff`) — Real-Sample Regression', () => {
  test('Sample 1 (b5284147 -> 0b893ab7, cross-Bot question): groups under parent while running, stays linked & suppressed from Pending after reply + ms/s done drift (even with readCursor)', () => {
    const PARENT_ID = 'b5284147-2451-4913-8f38-17ec104f37cb'
    const CHILD_ID = '0b893ab7-cdd5-4d21-a4b5-c2b5175965ff'
    const WORKER_1 = '885be4b0-2597-4970-8aa7-e5956e47853a'
    const WORKER_2 = '85ae6535-a418-47b3-b579-62af390dac01'

    const tAsk = BASE_TS // 19:56:40
    const tRunMid = tAsk + 5 * 60_000
    const tReplySec = tAsk + 18 * 60_000 + 38_000 // 20:15:18 (msg_db1309881ff1, SQLite sec)
    const tChildDoneMs = tReplySec + 10_437 // 20:15:28.437 (done stateStartedAt 10.4s after reply_to!)
    const tParentFollowup = tChildDoneMs + 30_000

    // Phase 1: While `0b893ab7` and its 2 read-only audit workers are running,
    // `b5284147 -> 0b893ab7 -> [WORKER_1, WORKER_2]` MUST group as one 3-level Working tree.
    const parentWaiting = makeSession({
      id: PARENT_ID,
      title: '学习推文经验改造6站llms.txt并沉淀SOP',
      botName: '增长老师',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tAsk - 30_000,
      updatedAt: tAsk + 2_000,
      reply: '已向美国大豆包发起只读盘点提问，等待回传。'
    })
    const childRunning = makeSession({
      id: CHILD_ID,
      title: '六个核心站只读并行盘点',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      isNonOwnerTurn: true,
      rawState: 'done',
      stateStartedAt: tAsk + 5_000,
      updatedAt: tRunMid - 2_000,
      ownActiveChildCount: 2,
      prompt: `──── From: ORCA_SESSION_ID:${PARENT_ID.toUpperCase()} (question) ──── 只读盘点6个核心站SDK与robots/server现状`,
      reply: '正在并行盘点 6 个核心站。'
    })
    const w1Running = makeSession({
      id: WORKER_1,
      title: 'audiotomidipro 只读盘点',
      workspace: 'audiotomidipro',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tAsk + 20_000,
      updatedAt: tRunMid
    })
    const w2Running = makeSession({
      id: WORKER_2,
      title: 'auv 只读盘点',
      workspace: 'auv',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tAsk + 25_000,
      updatedAt: tRunMid
    })
    const edgeOpen = makeCrossBotEdge({
      id: 'msg_15e5af6ad6bf',
      sourceSessionId: PARENT_ID,
      targetSessionId: CHILD_ID,
      purpose: 'question',
      rootKey: `${PARENT_ID}:orca:rk_llms`,
      depth: 1,
      hasReply: false,
      repliedAt: null,
      endedAt: null,
      createdAt: tAsk,
      lastAt: tAsk
    })

    const worldRunning = makeWorld({
      capturedAt: tRunMid,
      rawSessions: [parentWaiting, childRunning, w1Running, w2Running],
      orchestrationEdges: [
        { parentId: CHILD_ID, childId: WORKER_1, active: true, createdAt: tAsk + 20_000 },
        { parentId: CHILD_ID, childId: WORKER_2, active: true, createdAt: tAsk + 25_000 }
      ],
      crossBotEdges: [edgeOpen]
    })

    let ledger = ackSessionInLedger(createEmptyLedger(true), parentWaiting, tAsk + 5_000)
    const rRun = deriveBoardModel(worldRunning, ledger, createEmptyCarryState(), tRunMid)
    const pRun = projectBoardModel(rRun.model)
    assertAllTwelveInvariants({
      world: worldRunning,
      prevLedger: ledger,
      result: rRun,
      projection: pRun,
      now: tRunMid,
      label: 'question-running'
    })

    assert.equal(rRun.model.sessionsById[PARENT_ID].liveness, 'running_bg_tasks')
    assert.equal(rRun.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(rRun.model.sessionsById[CHILD_ID].parentEdge?.purpose, 'question')
    assert.equal(rRun.model.sessionsById[CHILD_ID].parentEdge?.active, true)
    assert.deepEqual(pRun.workingTree.roots, [PARENT_ID])
    assert.deepEqual(pRun.workingTree.nodesById[PARENT_ID].childIds, [CHILD_ID])
    assert.equal(pRun.workingTree.nodesById[CHILD_ID].childIds.length, 2)
    assert.equal(pRun.workingTree.counts.workingRoots, 1)
    assert.equal(pRun.workingTree.counts.workingSubtasks, 3)

    // Phase 2: `0b893ab7` sends `msg_db1309881ff1` (`reply_to = msg_15e5af6ad6bf`) at `tReplySec`,
    // then finishes its closing summary 10.437s later (`stateStartedAt = tChildDoneMs`), with `endedAt = null`
    // (real Orca `bot_request_outcomes` leaves `ended_at = NULL` for `question`).
    // Also simulate owner having clicked `0b893ab7` once (leaving `readCursor` with `ackCursor: null`).
    const childDone = makeSession({
      id: CHILD_ID,
      title: '六个核心站只读并行盘点',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      isNonOwnerTurn: true,
      rawState: 'done',
      stateStartedAt: tChildDoneMs,
      updatedAt: tChildDoneMs,
      turnCompleted: true,
      ownActiveChildCount: 0,
      prompt: `──── From: STRUCTWORKER_DA734F96 (worker_done) ──── auv 只读盘点完成`,
      reply: '已完成「只读盘点6个核心站SDK与robots/server现状」并将完整 6 站盘点报告回传给 `增长老师`（`msg_db1309881ff1`）。'
    })
    const parentFinished = makeSession({
      ...parentWaiting,
      rawState: 'done',
      stateStartedAt: tParentFollowup,
      updatedAt: tParentFollowup,
      reply: '已汇总 6 个核心站盘点结论并记录至 MEMORY.md，等待下一步确认。'
    })
    const edgeReplied = makeCrossBotEdge({
      ...edgeOpen,
      hasReply: true,
      repliedAt: tReplySec,
      endedAt: null
    })

    ledger = markSessionReadInLedger(rRun.ledger, childDone, tChildDoneMs + 4_000)

    const worldDone = makeWorld({
      capturedAt: tParentFollowup + 5_000,
      rawSessions: [
        parentFinished,
        childDone,
        { ...w1Running, rawState: 'done', updatedAt: tReplySec - 30_000 },
        { ...w2Running, rawState: 'done', updatedAt: tReplySec - 20_000 }
      ],
      orchestrationEdges: [
        { parentId: CHILD_ID, childId: WORKER_1, active: false, createdAt: tAsk + 20_000 },
        { parentId: CHILD_ID, childId: WORKER_2, active: false, createdAt: tAsk + 25_000 }
      ],
      crossBotEdges: [edgeReplied]
    })

    const rDone = deriveBoardModel(worldDone, ledger, rRun.carryState, tParentFollowup + 5_000)
    const pDone = projectBoardModel(rDone.model)
    assertAllTwelveInvariants({
      world: worldDone,
      prevLedger: ledger,
      prevCarry: rRun.carryState,
      result: rDone,
      projection: pDone,
      now: tParentFollowup + 5_000,
      label: 'question-done'
    })

    // 1. Static parent-child grouping is preserved under `b5284147` (`active: false`).
    assert.equal(
      rDone.model.sessionsById[CHILD_ID].parentEdge?.parentId,
      PARENT_ID,
      'answered cross-Bot question child MUST stay linked under parent despite stateStartedAt > repliedAt'
    )
    assert.equal(rDone.model.sessionsById[CHILD_ID].parentEdge?.purpose, 'question')
    assert.equal(rDone.model.sessionsById[CHILD_ID].parentEdge?.active, false)
    assert.equal(rDone.model.sessionsById[PARENT_ID].childNodeIds.includes(CHILD_ID), true)

    // 2. Child MUST NOT appear in Pending (`reviewCards`); parent receives unified review rollup.
    assert.equal(
      rDone.model.sessionsById[CHILD_ID].attention,
      'acked',
      'answered cross-Bot question child MUST converge to acked'
    )
    assert.equal(
      pDone.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_ID),
      false,
      '0b893ab7 MUST NOT pop into Pending review inbox'
    )
    assert.equal(
      pDone.reviewCards.some((c) => c.cardType === 'session' && c.id === PARENT_ID),
      true,
      'upstream parent b5284147 MUST surface in Pending for unified owner review'
    )
  })

  test('Sample 2 (738563ce -> 8f439c67, cross-Bot handoff): stays grouped under parent and suppressed from Pending after reply & completion', () => {
    const PARENT_ID = '738563ce-14be-498a-9db0-b64bd9f99207'
    const CHILD_ID = '8f439c67-c55c-4695-8b65-e68f08af1270'

    const tHandoff = BASE_TS
    const tReplySec = tHandoff + 648_000
    const tEndedSec = tHandoff + 669_000
    const tChildDoneMs = tEndedSec + 726
    const tParentDoneMs = tEndedSec + 64_874

    const parent = makeSession({
      id: PARENT_ID,
      title: 'Frame Extractor Chrome 插件入口与 sameAs',
      botName: '增长老师',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tParentDoneMs,
      updatedAt: tParentDoneMs,
      reply: '已将 frame-extractor.app 本次更新登记入账。'
    })
    const child = makeSession({
      id: CHILD_ID,
      title: '增长老师: 将已过审的 Frame Extractor Chrome 插件商店入口挂上主站',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      isNonOwnerTurn: true,
      rawState: 'done',
      stateStartedAt: tChildDoneMs,
      updatedAt: tChildDoneMs,
      turnCompleted: true,
      prompt: `──── From: ORCA_SESSION_ID:${PARENT_ID.toUpperCase()} (handoff) ──── 挂载插件商店入口`,
      reply: '已完成全部开发并回传增长老师。'
    })
    const edge = makeCrossBotEdge({
      id: 'msg_75692ef73785',
      sourceSessionId: PARENT_ID,
      targetSessionId: CHILD_ID,
      purpose: 'handoff',
      rootKey: `${PARENT_ID}:orca:rk_frame`,
      depth: 1,
      hasReply: true,
      repliedAt: tReplySec,
      endedAt: tEndedSec,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    const world = makeWorld({
      capturedAt: tParentDoneMs + 5_000,
      rawSessions: [parent, child],
      crossBotEdges: [edge]
    })
    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tParentDoneMs + 5_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({
      world,
      prevLedger: ledger,
      result: res,
      projection: proj,
      now: tParentDoneMs + 5_000,
      label: 'handoff-8f439c67'
    })

    assert.equal(res.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(res.model.sessionsById[CHILD_ID].parentEdge?.purpose, 'handoff')
    assert.equal(res.model.sessionsById[CHILD_ID].parentEdge?.active, false)
    assert.equal(res.model.sessionsById[CHILD_ID].attention, 'acked')
    assert.equal(proj.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_ID), false)
    assert.equal(proj.reviewCards.some((c) => c.cardType === 'session' && c.id === PARENT_ID), true)
  })

  test('Sample 3 (owner-initiated chat 822d0500 & human-taken-over child): NEVER suppressed — both enter Pending normally', () => {
    const OWNER_CHAT = '822d0500-ddcf-419b-8906-b1187205c925'
    const PARENT_ID = 'b5284147-2451-4913-8f38-17ec104f37cb'
    const TAKEN_OVER_CHILD = '0b893ab7-human-followup'

    const t0 = BASE_TS
    const tReplySec = t0 + 120_000
    const tHumanFollowup = tReplySec + 30_000

    const ownerChat = makeSession({
      id: OWNER_CHAT,
      title: 'X 链接资源怎么用',
      botName: '潮宝',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: t0 + 10_000,
      updatedAt: t0 + 15_000,
      prompt: 'https://x.com/example 这个我能用吗？怎么用啊？',
      reply: '这个工具可以直接用，步骤如下...'
    })
    const parent = makeSession({
      id: PARENT_ID,
      botName: '增长老师',
      isBotChat: true,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      updatedAt: tReplySec + 5_000,
      reply: '已收到盘点。'
    })
    const takenOverChild = makeSession({
      id: TAKEN_OVER_CHILD,
      title: '主人亲自追问的跨 Bot 问答',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tHumanFollowup,
      updatedAt: tHumanFollowup + 2_000,
      prompt: '顺便帮我把第 3 个站也检查一下',
      reply: '第 3 个站也检查完了。'
    })

    const world = makeWorld({
      capturedAt: tHumanFollowup + 5_000,
      rawSessions: [ownerChat, parent, takenOverChild],
      crossBotEdges: [
        makeCrossBotEdge({
          id: 'msg_q_takeover',
          sourceSessionId: PARENT_ID,
          targetSessionId: TAKEN_OVER_CHILD,
          purpose: 'question',
          hasReply: true,
          repliedAt: tReplySec,
          endedAt: null,
          createdAt: t0,
          lastAt: t0
        })
      ]
    })

    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tHumanFollowup + 5_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({
      world,
      prevLedger: ledger,
      result: res,
      projection: proj,
      now: tHumanFollowup + 5_000,
      label: 'owner-chats-preserved'
    })

    assert.equal(res.model.sessionsById[OWNER_CHAT].parentEdge, null)
    assert.equal(res.model.sessionsById[OWNER_CHAT].attention, 'unread')
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === OWNER_CHAT),
      true,
      'owner-initiated Bot chat MUST enter Pending'
    )
    assert.equal(
      res.model.sessionsById[TAKEN_OVER_CHILD].parentEdge,
      null,
      'human takeover after reply MUST sever old cross-Bot question edge'
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === TAKEN_OVER_CHILD),
      true,
      'human-taken-over cross-Bot question chat MUST enter Pending'
    )
  })

  test('Escape valves on cross-Bot question child: Needs-you decision, blocked_on_human, and hard error (even with stopped parent) ALL surface in Pending', () => {
    const PARENT_ID = 'b5284147-2451-4913-8f38-17ec104f37cb'
    const CHILD_NEEDS_YOU = '0b893ab7-needs-you'
    const CHILD_BLOCKED = '0b893ab7-blocked'
    const CHILD_FAILED = '0b893ab7-failed'

    const t0 = BASE_TS
    const tReplySec = t0 + 60_000
    const tDoneMs = tReplySec + 4_000

    const parentStopped = makeSession({
      id: PARENT_ID,
      botName: '增长老师',
      isBotChat: true,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      updatedAt: tReplySec + 1_000,
      reply: '已暂停等待。'
    })
    const childNeedsYou = makeSession({
      id: CHILD_NEEDS_YOU,
      title: '需要主人拍板的跨 Bot 调研',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      reply: '已生成决策卡片等待确认。'
    })
    const childBlocked = makeSession({
      id: CHILD_BLOCKED,
      title: '等待主人批准命令的跨 Bot 问答',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'blocked',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      reply: '需要批准执行生产只读脚本。'
    })
    const childFailed = makeSession({
      id: CHILD_FAILED,
      title: '报错中断无人接管的跨 Bot 问答',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      interruption: {
        kind: 'failed',
        sig: `failed|${tDoneMs}|err`,
        hard: true,
        label: '执行失败'
      },
      reply: '盘点中途报错中止。'
    })

    const decision = makeDecision({
      id: 'item:5001',
      botName: '🇺🇸美国大豆包',
      chatId: CHILD_NEEDS_YOU,
      title: '请拍板：是否跳过已下线站点',
      version: 1,
      updatedAt: tDoneMs + 500
    })

    const world = makeWorld({
      capturedAt: tDoneMs + 2_000,
      rawSessions: [parentStopped, childNeedsYou, childBlocked, childFailed],
      crossBotEdges: [
        makeCrossBotEdge({
          id: 'msg_q_ny',
          sourceSessionId: PARENT_ID,
          targetSessionId: CHILD_NEEDS_YOU,
          purpose: 'question',
          hasReply: true,
          repliedAt: tReplySec,
          createdAt: t0,
          lastAt: t0
        }),
        makeCrossBotEdge({
          id: 'msg_q_blk',
          sourceSessionId: PARENT_ID,
          targetSessionId: CHILD_BLOCKED,
          purpose: 'question',
          hasReply: false,
          repliedAt: null,
          createdAt: t0,
          lastAt: t0
        }),
        makeCrossBotEdge({
          id: 'msg_q_fail',
          sourceSessionId: PARENT_ID,
          targetSessionId: CHILD_FAILED,
          purpose: 'question',
          hasReply: true,
          repliedAt: tReplySec,
          createdAt: t0,
          lastAt: t0
        })
      ],
      needsYouItems: [decision]
    })

    const ledger = ackSessionInLedger(createEmptyLedger(true), parentStopped, tReplySec + 2_000)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tDoneMs + 2_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({
      world,
      prevLedger: ledger,
      result: res,
      projection: proj,
      now: tDoneMs + 2_000,
      label: 'question-escape-valves'
    })

    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'decision' && c.id === 'item:5001'),
      true,
      'Needs-you DecisionCard on cross-Bot question child MUST appear in Pending'
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_BLOCKED),
      true,
      'blocked_on_human cross-Bot question child MUST appear in Pending'
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_FAILED),
      true,
      'hard-failed cross-Bot question child MUST appear in Pending even when parent stopped'
    )
  })

  test('Orphan cross-Bot child when upstream parent left live snapshot: settled/replied child stays suppressed, while unreplied orphan remains visible in Pending', () => {
    const MISSING_PARENT = 'offwindow-parent-0001'
    const SETTLED_Q_ORPHAN = 'orphan-question-replied'
    const SETTLED_H_ORPHAN = 'orphan-handoff-ended'
    const UNREPLIED_ORPHAN = 'orphan-question-unreplied'

    const t0 = BASE_TS
    const tReplySec = t0 + 90_000
    const tDoneMs = tReplySec + 8_000

    const settledQ = makeSession({
      id: SETTLED_Q_ORPHAN,
      title: '已回传但父会话已归档的跨 Bot 问答',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      reply: '已回传给上游。'
    })
    const settledH = makeSession({
      id: SETTLED_H_ORPHAN,
      title: '已结单但父会话已归档的跨 Bot 移交',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      reply: '已结单回传。'
    })
    const unrepliedOrphan = makeSession({
      id: UNREPLIED_ORPHAN,
      title: '未回传且父会话已消失的跨 Bot 问答',
      botName: '🇺🇸美国大豆包',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      rawState: 'done',
      stateStartedAt: tDoneMs,
      updatedAt: tDoneMs,
      reply: '未能回传上游，结果暂存于此。'
    })

    const world = makeWorld({
      capturedAt: tDoneMs + 5_000,
      rawSessions: [settledQ, settledH, unrepliedOrphan],
      crossBotEdges: [
        makeCrossBotEdge({
          id: 'msg_orphan_q',
          sourceSessionId: MISSING_PARENT,
          targetSessionId: SETTLED_Q_ORPHAN,
          purpose: 'question',
          hasReply: true,
          repliedAt: tReplySec,
          endedAt: null,
          createdAt: t0,
          lastAt: t0
        }),
        makeCrossBotEdge({
          id: 'msg_orphan_h',
          sourceSessionId: MISSING_PARENT,
          targetSessionId: SETTLED_H_ORPHAN,
          purpose: 'handoff',
          hasReply: true,
          repliedAt: tReplySec,
          endedAt: tReplySec + 1_000,
          createdAt: t0,
          lastAt: t0
        }),
        makeCrossBotEdge({
          id: 'msg_orphan_unreplied',
          sourceSessionId: MISSING_PARENT,
          targetSessionId: UNREPLIED_ORPHAN,
          purpose: 'question',
          hasReply: false,
          repliedAt: null,
          endedAt: null,
          createdAt: t0,
          lastAt: t0
        })
      ]
    })

    const ledger = createEmptyLedger(true)
    const res = deriveBoardModel(world, ledger, createEmptyCarryState(), tDoneMs + 5_000)
    const proj = projectBoardModel(res.model)
    assertAllTwelveInvariants({
      world,
      prevLedger: ledger,
      result: res,
      projection: proj,
      now: tDoneMs + 5_000,
      label: 'orphan-delegations'
    })

    assert.equal(
      res.model.sessionsById[SETTLED_Q_ORPHAN].attention,
      'acked',
      'settled cross-Bot question orphan MUST NOT resurrect into Pending when parent leaves live window'
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === SETTLED_Q_ORPHAN),
      false
    )
    assert.equal(
      res.model.sessionsById[SETTLED_H_ORPHAN].attention,
      'acked',
      'settled cross-Bot handoff orphan MUST NOT resurrect into Pending when parent leaves live window'
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === SETTLED_H_ORPHAN),
      false
    )
    assert.equal(
      proj.reviewCards.some((c) => c.cardType === 'session' && c.id === UNREPLIED_ORPHAN),
      true,
      'unreplied orphan whose parent disappeared MUST remain visible in Pending as safety fallback'
    )
  })
})
