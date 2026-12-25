// Real-sample regression suite for cross-Bot delegation subtasks (`question` & `handoff`):
// Verifies unified SSOT behavior across graph grouping, Pending inbox suppression,
// human-initiated chat preservation, orphan delegation handling, and safety escape valves.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildExecutionDAG } from '../graph'
import {
  ackSessionInLedger,
  collectedFactsToRawWorldSnapshot,
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  markSessionReadInLedger,
  projectBoardModel
} from '../index'
import { buildCollectedWorldFacts } from '../../orcaCli'
import { projectBoardSnapshotData } from '../../state'
import { buildRunningHierarchy, resolveWorkingCardTopState } from '../../ui/runningGrouping'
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
      botName: '分析助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tAsk - 30_000,
      updatedAt: tAsk + 2_000,
      reply: '已向执行助手发起只读盘点提问，等待回传。'
    })
    const childRunning = makeSession({
      id: CHILD_ID,
      title: '六个核心站只读并行盘点',
      botName: '🤖执行助手',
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
      title: 'app-alpha 只读盘点',
      workspace: 'app-alpha',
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
      botName: '🤖执行助手',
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
      reply: '已完成「只读盘点6个核心站SDK与robots/server现状」并将完整 6 站盘点报告回传给 `分析助手`（`msg_db1309881ff1`）。'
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
      title: 'Sample Clipper Chrome 插件入口与 sameAs',
      botName: '分析助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tParentDoneMs,
      updatedAt: tParentDoneMs,
      reply: '已将 sample-clipper.example 本次更新登记入账。'
    })
    const child = makeSession({
      id: CHILD_ID,
      title: '分析助手: 将已过审的 Sample Clipper Chrome 插件商店入口挂上主站',
      botName: '🤖执行助手',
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
      reply: '已完成全部开发并回传分析助手。'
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
      botName: '协调助手',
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
      botName: '分析助手',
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
      botName: '🤖执行助手',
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
      botName: '分析助手',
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
      botName: '🤖执行助手',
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
      botName: '🤖执行助手',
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
      botName: '🤖执行助手',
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
      botName: '🤖执行助手',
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
      false,
      'hard-failed cross-Bot question child is shown in its parent task, never as its own Pending card'
    )
    const parentCard = proj.reviewCards.find((c) => c.cardType === 'session' && c.id === PARENT_ID)
    assert.ok(parentCard?.cardType === 'session', 'a stopped parent comes back to Pending when its subtask fails later')
    assert.deepEqual(parentCard.interruptedChildRefs?.map((r) => r.sessionId), [CHILD_FAILED])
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
      botName: '🤖执行助手',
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
      botName: '🤖执行助手',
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
      botName: '🤖执行助手',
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

  test('Real incident (3f092a4e -> 5799875c, msg_a11ce0131e5b with early endedAt + same-thread resume & 6 running workers): matrix across Parent Waiting / Idle / Running and Child Running / Done', () => {
    const PARENT_ID = '3f092a4e-30e4-4370-a70f-2bc1055b7abf'
    const CHILD_ID = '5799875c-e878-44eb-bed9-3166bc771687'
    const PARENT_DIRECT_WORKER = '74247166-b274-4f75-8165-63d8ceb4b9a5'
    const GRANDCHILD_WORKERS = [
      '7cb3caf8-b72c-4322-ba37-29633a82c53f',
      '69a26462-97ae-495d-a456-0ea75a3d0709',
      '89fa2ed6-ec3f-4982-9f1f-711381bb6f1e',
      'a2d42020-19ef-4012-b3cf-f2770d27297e',
      '3947f075-1412-4177-9d92-ec371357e598',
      'a7a44be7-7847-4a48-82fd-2ae233b0eb77'
    ]

    const tHandoff = BASE_TS // 20:31:14 msg_a11ce0131e5b
    const tFirstStatus = tHandoff + 4 * 60_000 // 20:35:14 msg_7f4ae47fd77f (CI blocked)
    const tEarlyEndedAt = tFirstStatus + 6_000 // 20:35:20 Orca stamped bot_request_outcomes.ended_at
    const tResumeFollowup = tHandoff + 15 * 60_000 + 56_000 // 20:47:10 msg_8ecc6d05dc37 same-thread continue
    const tWorkersDispatched = tResumeFollowup + 28_000 // 20:47:38 - 20:48:08 6 isolated workers
    const tChildReply = tResumeFollowup + 86_000 // 20:48:36 msg_0d83e2904d88
    const tRunningNow = tChildReply + 20_000
    const tAllDone = tRunningNow + 10 * 60_000

    const makeGrandchildren = (running: boolean) =>
      GRANDCHILD_WORKERS.map((wid, idx) =>
        makeSession({
          id: wid,
          title: `sdk-v0123-site-${idx + 1}`,
          workspace: `site-${idx + 1}`,
          origin: 'worker',
          isSupervisedWorker: true,
          isDispatchedWorkerPrompt: true,
          hadHumanInteraction: false,
          rawState: running ? 'working' : 'done',
          stateStartedAt: tWorkersDispatched + idx * 5_000,
          updatedAt: running ? tRunningNow - 1_000 : tAllDone - 10_000
        })
      )

    const edgeWithEarlyEnd = makeCrossBotEdge({
      id: 'msg_a11ce0131e5b',
      sourceSessionId: PARENT_ID,
      targetSessionId: CHILD_ID,
      purpose: 'handoff',
      rootKey: 'send:4a5adecf-ec60-4d18-862f-f68fef455cf5',
      depth: 2,
      answersRequest: 'msg_483ac4d2d8d2',
      hasReply: true,
      repliedAt: tFirstStatus,
      endedAt: tEarlyEndedAt,
      createdAt: tHandoff,
      lastAt: tHandoff
    })

    const baseParent = makeSession({
      id: PARENT_ID,
      title: '补全网站四处缺口并完善质感复用组件',
      botName: '分析助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: true,
      rawState: 'done',
      stateStartedAt: tResumeFollowup,
      updatedAt: tChildReply + 5_000,
      reply: '执行助手已确认 v0.1.23 并并行拉起全部 6 个核心站隔离 Worker，继续等待回传。'
    })

    const childWithSixWorkers = makeSession({
      id: CHILD_ID,
      title: '六站同步升级与定点修复追踪',
      botName: '🤖执行助手',
      isBotChat: true,
      isHomeChat: false,
      origin: 'bot_topic',
      hadHumanInteraction: false,
      isNonOwnerTurn: true,
      rawState: 'done',
      stateStartedAt: tChildReply,
      updatedAt: tChildReply + 6_000,
      turnCompleted: true,
      ownActiveChildCount: 6,
      activeWorkingItemCount: 1,
      orphanParentLabel: '分析助手',
      prompt: `──── From: ORCA_SESSION_ID:${PARENT_ID.toUpperCase()} (status) ────`,
      reply: '记录 6 个隔离 Worker 派发清单至 Item 554，并向分析助手回报 6 路并行已启动。'
    })

    const orchEdgesRunning = GRANDCHILD_WORKERS.map((wid, idx) => ({
      parentId: CHILD_ID,
      childId: wid,
      dispatchId: `ctx_site_${idx + 1}`,
      active: true,
      createdAt: tWorkersDispatched + idx * 5_000
    }))

    // Case A: Parent Waiting (Item 548 waiting_external) + Child Running (6 workers, early endedAt)
    const worldParentWaiting = makeWorld({
      capturedAt: tRunningNow,
      rawSessions: [baseParent, childWithSixWorkers, ...makeGrandchildren(true)],
      orchestrationEdges: orchEdgesRunning,
      crossBotEdges: [edgeWithEarlyEnd],
      waitingExternalSessionIds: [PARENT_ID]
    })
    const ledgerAckedParent = ackSessionInLedger(createEmptyLedger(true), baseParent, tChildReply + 8_000)
    const rWait = deriveBoardModel(worldParentWaiting, ledgerAckedParent, createEmptyCarryState(), tRunningNow)
    const pWait = projectBoardModel(rWait.model)
    assertAllTwelveInvariants({
      world: worldParentWaiting,
      prevLedger: ledgerAckedParent,
      result: rWait,
      projection: pWait,
      now: tRunningNow,
      label: 'incident-parent-waiting-child-6workers'
    })

    assert.equal(rWait.model.sessionsById[PARENT_ID].liveness, 'running_bg_tasks')
    assert.equal(rWait.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(
      rWait.model.sessionsById[CHILD_ID].parentEdge?.active,
      true,
      'active dedicated cross-Bot topic MUST keep parentEdge.active=true even after earlier endedAt'
    )
    assert.deepEqual(pWait.workingTree.roots, [PARENT_ID], '5799875c MUST NOT detach as a top-level root card')
    assert.deepEqual(pWait.workingTree.orphanRoots, [], '5799875c MUST NOT become an orphan subtask root')
    assert.deepEqual(pWait.workingTree.nodesById[PARENT_ID].childIds, [CHILD_ID])
    assert.equal(pWait.workingTree.nodesById[CHILD_ID].childIds.length, 6)
    assert.equal(pWait.workingTree.counts.workingRoots, 1)
    assert.equal(pWait.workingTree.counts.workingSubtasks, 7)

    // Verify UI adapter & card top-row rendering: zero standalone `[子任务]` top-level card!
    const snapWait = projectBoardSnapshotData(rWait.model, { hiddenWorkspaces: [], locale: 'zh' })
    const hierWait = buildRunningHierarchy(snapWait.workingTree, snapWait.cards, { locale: 'zh' })
    assert.equal(hierWait.groups.length, 1)
    assert.equal(hierWait.groups[0].card.id, PARENT_ID)
    assert.equal(hierWait.groups[0].isOrphanSubtask, false)
    assert.equal(hierWait.groups[0].children.length, 7)
    const topState = resolveWorkingCardTopState(hierWait.groups[0].card, {
      sinceMs: hierWait.groups[0].card.workingSinceAt ?? tRunningNow,
      isSubtask: false,
      isStandaloneSubtask: hierWait.groups[0].isOrphanSubtask,
      workingChildCount: hierWait.groups[0].runningChildCount ?? 0,
      runningDescendantCount: hierWait.groups[0].treeHealth.activeRunningCount,
      now: tRunningNow,
      locale: 'zh'
    })
    assert.equal(
      topState.statusTagHtml.includes('>子任务<'),
      false,
      'top-level parent card MUST NOT render a standalone [子任务] badge'
    )
    assert.equal(
      topState.statusTagHtml.includes('data-waiting-children='),
      true,
      'parent card waiting on active cross-Bot subtree should render waiting-children duration pill'
    )

    // Case B: Parent Idle (NOT in waitingExternalSessionIds, already acked) + Child Running (both self-working after same-thread followup AND 6 workers)
    const edgeWithThreadResume = { ...edgeWithEarlyEnd, threadLastAt: tResumeFollowup }
    const worldParentIdleChildWorkingSelf = makeWorld({
      capturedAt: tResumeFollowup + 10_000,
      rawSessions: [
        baseParent,
        {
          ...childWithSixWorkers,
          rawState: 'working',
          ownActiveChildCount: 0,
          activeWorkingItemCount: 0,
          stateStartedAt: tResumeFollowup + 2_000,
          updatedAt: tResumeFollowup + 10_000
        }
      ],
      crossBotEdges: [edgeWithThreadResume]
    })
    const rIdleSelf = deriveBoardModel(
      worldParentIdleChildWorkingSelf,
      ledgerAckedParent,
      createEmptyCarryState(),
      tResumeFollowup + 10_000
    )
    const pIdleSelf = projectBoardModel(rIdleSelf.model)
    assertAllTwelveInvariants({
      world: worldParentIdleChildWorkingSelf,
      prevLedger: ledgerAckedParent,
      result: rIdleSelf,
      projection: pIdleSelf,
      now: tResumeFollowup + 10_000,
      label: 'incident-parent-idle-child-self-working'
    })
    assert.equal(rIdleSelf.model.sessionsById[PARENT_ID].liveness, 'running_bg_tasks')
    assert.equal(rIdleSelf.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(rIdleSelf.model.sessionsById[CHILD_ID].parentEdge?.active, true)
    assert.deepEqual(pIdleSelf.workingTree.roots, [PARENT_ID])
    assert.deepEqual(pIdleSelf.workingTree.orphanRoots, [])
    assert.deepEqual(pIdleSelf.workingTree.nodesById[PARENT_ID].childIds, [CHILD_ID])

    const worldParentIdleChildWorkers = makeWorld({
      capturedAt: tRunningNow,
      rawSessions: [baseParent, childWithSixWorkers, ...makeGrandchildren(true)],
      orchestrationEdges: orchEdgesRunning,
      crossBotEdges: [edgeWithEarlyEnd]
    })
    const rIdleWorkers = deriveBoardModel(
      worldParentIdleChildWorkers,
      ledgerAckedParent,
      createEmptyCarryState(),
      tRunningNow
    )
    const pIdleWorkers = projectBoardModel(rIdleWorkers.model)
    assertAllTwelveInvariants({
      world: worldParentIdleChildWorkers,
      prevLedger: ledgerAckedParent,
      result: rIdleWorkers,
      projection: pIdleWorkers,
      now: tRunningNow,
      label: 'incident-parent-idle-child-6workers'
    })
    assert.equal(rIdleWorkers.model.sessionsById[PARENT_ID].liveness, 'running_bg_tasks')
    assert.deepEqual(pIdleWorkers.workingTree.roots, [PARENT_ID])
    assert.deepEqual(pIdleWorkers.workingTree.orphanRoots, [])
    assert.deepEqual(pIdleWorkers.workingTree.nodesById[PARENT_ID].childIds, [CHILD_ID])

    // Case C: Parent Running (with its own direct worker 74247166) + Child Running (6 workers) — exact live snapshot state!
    const directWorker = makeSession({
      id: PARENT_DIRECT_WORKER,
      title: 'correct-board-pro-subtask',
      workspace: 'board-pro-workspace',
      origin: 'worker',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hadHumanInteraction: false,
      rawState: 'working',
      stateStartedAt: tRunningNow - 5_000,
      updatedAt: tRunningNow
    })
    const worldParentRunning = makeWorld({
      capturedAt: tRunningNow,
      rawSessions: [
        { ...baseParent, ownActiveChildCount: 1, activeWorkingItemCount: 1 },
        directWorker,
        childWithSixWorkers,
        ...makeGrandchildren(true)
      ],
      orchestrationEdges: [
        { parentId: PARENT_ID, childId: PARENT_DIRECT_WORKER, dispatchId: 'ctx_cc8b16eb2fd8', active: true, createdAt: tRunningNow - 5_000 },
        ...orchEdgesRunning
      ],
      crossBotEdges: [edgeWithEarlyEnd]
    })
    const rBothRunning = deriveBoardModel(worldParentRunning, ledgerAckedParent, createEmptyCarryState(), tRunningNow)
    const pBothRunning = projectBoardModel(rBothRunning.model)
    assertAllTwelveInvariants({
      world: worldParentRunning,
      prevLedger: ledgerAckedParent,
      result: rBothRunning,
      projection: pBothRunning,
      now: tRunningNow,
      label: 'incident-parent-running-child-running'
    })
    assert.deepEqual(pBothRunning.workingTree.roots, [PARENT_ID])
    assert.deepEqual(pBothRunning.workingTree.orphanRoots, [])
    assert.equal(pBothRunning.workingTree.nodesById[PARENT_ID].childIds.includes(PARENT_DIRECT_WORKER), true)
    assert.equal(pBothRunning.workingTree.nodesById[PARENT_ID].childIds.includes(CHILD_ID), true)
    assert.equal(pBothRunning.workingTree.counts.workingRoots, 1)
    assert.equal(pBothRunning.workingTree.counts.workingSubtasks, 8)
    assert.equal(pBothRunning.workingTree.counts.workingTotal, 9)

    // Case D: Parent Waiting/Idle + Child Done/Reported Back -> child converges to acked (no Pending pop), parent wakes into Pending!
    const worldAllDone = makeWorld({
      capturedAt: tAllDone + 2_000,
      rawSessions: [
        baseParent,
        {
          ...childWithSixWorkers,
          rawState: 'done',
          ownActiveChildCount: 0,
          activeWorkingItemCount: 0,
          latestClosedItemAt: tAllDone,
          stateStartedAt: tAllDone,
          updatedAt: tAllDone,
          turnCompleted: true,
          reply: '6 个核心站全部完成升级上线并已回传分析助手。'
        },
        ...makeGrandchildren(false)
      ],
      orchestrationEdges: orchEdgesRunning.map((e) => ({ ...e, active: false })),
      crossBotEdges: [{ ...edgeWithEarlyEnd, repliedAt: tAllDone - 1_000 }]
    })
    const rDone = deriveBoardModel(worldAllDone, rWait.ledger, rWait.carryState, tAllDone + 2_000)
    const pDone = projectBoardModel(rDone.model)
    assertAllTwelveInvariants({
      world: worldAllDone,
      prevLedger: rWait.ledger,
      prevCarry: rWait.carryState,
      result: rDone,
      projection: pDone,
      now: tAllDone + 2_000,
      label: 'incident-parent-waiting-child-done'
    })
    assert.equal(rDone.model.sessionsById[CHILD_ID].parentEdge?.parentId, PARENT_ID)
    assert.equal(rDone.model.sessionsById[CHILD_ID].parentEdge?.active, false)
    assert.equal(rDone.model.sessionsById[CHILD_ID].attention, 'acked', 'finished cross-Bot child MUST NOT pop into Pending')
    assert.equal(pDone.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_ID), false)
    assert.equal(rDone.model.sessionsById[PARENT_ID].liveness, 'idle')
    assert.equal(rDone.model.sessionsById[PARENT_ID].attention, 'unread', 'parent MUST wake into Pending once cross-Bot subtree finishes')
    assert.equal(pDone.reviewCards.some((c) => c.cardType === 'session' && c.id === PARENT_ID), true)
  })

  test('Adapter guard: live.parentSessionTitle MUST NOT populate orphanParentLabel when parent session is present in live snapshot', () => {
    const PARENT_ID = '3f092a4e-30e4-4370-a70f-2bc1055b7abf'
    const CHILD_ID = '5799875c-e878-44eb-bed9-3166bc771687'
    const OFFWINDOW_PARENT_ID = 'offwindow-parent-9999'
    const OFFWINDOW_CHILD_ID = 'offwindow-child-9999'

    const world = collectedFactsToRawWorldSnapshot(
      {
        capturedAt: BASE_TS,
        partialSnapshot: false,
        rawSessions: [
          {
            id: PARENT_ID,
            rawId: PARENT_ID,
            kind: 'chat',
            origin: 'bot_topic',
            title: '父任务',
            worktreeId: 'wt-parent',
            workspace: '分析助手',
            repo: '',
            paneKey: 'p-parent',
            agent: 'antigravity',
            botName: '分析助手',
            isBotChat: true,
            isHomeChat: false,
            isTidyUp: false,
            isBackfilledBotChat: false,
            isSupervisedWorker: false,
            isDispatchedWorkerPrompt: false,
            hadHumanInteraction: true,
            rawState: 'working',
            stateStartedAt: BASE_TS,
            updatedAt: BASE_TS,
            prompt: '',
            reply: '',
            replyHash: 'h1',
            normalizedReplyHash: 'h1',
            turnFingerprint: '',
            turnCompleted: false,
            interruption: null,
            activeBgTaskCount: 0,
            activeBgTaskLabels: [],
            ownActiveChildCount: 0
          },
          {
            id: CHILD_ID,
            rawId: CHILD_ID,
            kind: 'chat',
            origin: 'bot_topic',
            title: '在场父任务的子对话',
            worktreeId: 'wt-child',
            workspace: '🤖执行助手',
            repo: '',
            paneKey: 'p-child',
            agent: 'antigravity',
            botName: '🤖执行助手',
            isBotChat: true,
            isHomeChat: false,
            isTidyUp: false,
            isBackfilledBotChat: false,
            isSupervisedWorker: false,
            isDispatchedWorkerPrompt: false,
            hadHumanInteraction: false,
            rawState: 'working',
            stateStartedAt: BASE_TS,
            updatedAt: BASE_TS,
            prompt: '',
            reply: '',
            replyHash: 'h2',
            normalizedReplyHash: 'h2',
            turnFingerprint: '',
            turnCompleted: false,
            interruption: null,
            activeBgTaskCount: 0,
            activeBgTaskLabels: [],
            ownActiveChildCount: 0
          },
          {
            id: OFFWINDOW_CHILD_ID,
            rawId: OFFWINDOW_CHILD_ID,
            kind: 'chat',
            origin: 'worker',
            title: '父不在窗口的孤儿 Worker',
            worktreeId: 'wt-orphan',
            workspace: 'repo-x',
            repo: 'repo-x',
            paneKey: 'p-orphan',
            agent: 'antigravity',
            isBotChat: false,
            isHomeChat: false,
            isTidyUp: false,
            isBackfilledBotChat: false,
            isSupervisedWorker: true,
            isDispatchedWorkerPrompt: true,
            hadHumanInteraction: false,
            rawState: 'working',
            stateStartedAt: BASE_TS,
            updatedAt: BASE_TS,
            prompt: '',
            reply: '',
            replyHash: '',
            normalizedReplyHash: '',
            turnFingerprint: '',
            turnCompleted: false,
            interruption: null,
            activeBgTaskCount: 0,
            activeBgTaskLabels: [],
            ownActiveChildCount: 0
          }
        ],
        processEdges: [],
        orchestrationEdges: [],
        crossBotEdges: [],
        needsYouItems: [],
        waitingExternalSessionIds: []
      },
      {
        liveSessions: [
          {
            id: CHILD_ID,
            kind: 'chat',
            agent: 'antigravity',
            rawState: 'working',
            worktreeId: 'wt-1',
            workspace: '🤖执行助手',
            repo: '',
            paneKey: 'p-child',
            title: '在场父任务的子对话',
            lastAssistantMessage: '',
            updatedAt: BASE_TS,
            parentSessionId: PARENT_ID,
            parentSessionTitle: '分析助手'
          },
          {
            id: OFFWINDOW_CHILD_ID,
            kind: 'chat',
            agent: 'antigravity',
            rawState: 'working',
            worktreeId: 'wt-2',
            workspace: 'repo-x',
            repo: '',
            paneKey: 'p-orphan',
            title: '父不在窗口的孤儿 Worker',
            lastAssistantMessage: '',
            updatedAt: BASE_TS,
            parentSessionId: OFFWINDOW_PARENT_ID,
            parentSessionTitle: '已归档父对话'
          }
        ]
      }
    )

    const inWindowChild = world.rawSessions.find((s) => s.id === CHILD_ID)
    const offWindowChild = world.rawSessions.find((s) => s.id === OFFWINDOW_CHILD_ID)
    assert.equal(
      inWindowChild?.orphanParentLabel,
      undefined,
      'in-window parent MUST NOT produce orphanParentLabel fallback'
    )
    assert.equal(
      offWindowChild?.orphanParentLabel,
      '已归档父对话',
      'genuinely off-window parent SHOULD preserve orphanParentLabel fallback'
    )
  })

  test('Single-track SSOT structural guard: zero liveSessionsToRawWorldSnapshot, zero NON_OWNER_PROMPT_PREFIX_RE, and zero non-init lastCollectedFacts = null across src/', () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const walkTs = (dir: string): string[] => {
      const out: string[] = []
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name)
        const st = statSync(full)
        if (st.isDirectory()) {
          out.push(...walkTs(full))
        } else if (st.isFile() && name.endsWith('.ts') && !name.endsWith('.test.ts')) {
          out.push(full)
        }
      }
      return out
    }
    const prodFiles = walkTs(srcRoot)
    assert.ok(prodFiles.length > 10, 'must scan all production TS files')
    for (const file of prodFiles) {
      const content = readFileSync(file, 'utf8')
      const rel = file.slice(srcRoot.length + 1)
      assert.equal(
        /\bliveSessionsToRawWorldSnapshot\b/.test(content),
        false,
        `${rel}: legacy lossy liveSessionsToRawWorldSnapshot must stay permanently removed`
      )
      assert.equal(
        /\bNON_OWNER_PROMPT_PREFIX_RE\b/.test(content),
        false,
        `${rel}: duplicate NON_OWNER_PROMPT_PREFIX_RE must stay permanently removed in favor of isNonOwnerTurnPrompt`
      )
      if (rel === 'worker.ts') {
        const nullMatches = content.match(/(?<!let\s+)lastCollectedFacts\s*=\s*null/g) ?? []
        assert.deepEqual(
          nullMatches,
          [],
          'src/worker.ts must NEVER null out lastCollectedFacts on local mutations (use patchCollectedSessionFact)'
        )
      }
    }
  })

  test('Authoritative single-track pipeline (buildCollectedWorldFacts -> collectedFactsToRawWorldSnapshot): [Orca: ...] leading hint stripping, cross-Bot convergence, and off-window orphan settlement (I1-I13)', () => {
    const PARENT_ID = 'bot-parent-ordered-1111'
    const CHILD_ORDERED_ID = 'bot-child-ordered-2222'
    const CHILD_HINT_ID = 'bot-child-hint-3333'
    const CHILD_HUMAN_HINT_ID = 'bot-child-human-hint-4444'
    const CHILD_OFFWINDOW_PARENT_ID = 'bot-child-offwindow-parent-5555'
    const OFFWINDOW_PARENT_ID = 'bot-offwindow-parent-9999'

    const now = BASE_TS + 120_000
    const liveSessions = [
      {
        id: PARENT_ID,
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'bot:parent',
        workspace: '协调助手',
        repo: 'Bots',
        paneKey: 'p-parent',
        isBotChat: true,
        isHomeChat: false,
        botName: '协调助手',
        title: '父 Bot 任务',
        prompt: '帮我统筹排查',
        lastAssistantMessage: '子任务已全部完成。',
        updatedAt: now - 10_000,
        stateStartedAt: now - 10_000
      },
      {
        id: CHILD_ORDERED_ID,
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'bot:child-1',
        workspace: '研发助手',
        repo: 'Bots',
        paneKey: 'p-child-1',
        isBotChat: true,
        isHomeChat: false,
        botName: '研发助手',
        title: '子 Bot 任务（跨 Bot 委派）',
        prompt: '──── From: bot:coordbot\n请排查闪现根因',
        lastAssistantMessage: '已完成排查并回传。',
        updatedAt: now - 20_000,
        stateStartedAt: now - 20_000
      },
      {
        id: CHILD_HINT_ID,
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'bot:child-2',
        workspace: '审计助手',
        repo: 'Bots',
        paneKey: 'p-child-2',
        isBotChat: true,
        isHomeChat: false,
        botName: '审计助手',
        title: '带前导 [Orca: ...] 提示的专用子对话',
        prompt:
          '[Orca: current workspace is board-pro-workspace]\n──── From: bot:coordbot\n──── Subject: 只读排查\n请分析日志',
        lastAssistantMessage: '日志分析完毕。',
        updatedAt: now - 25_000,
        stateStartedAt: now - 25_000
      },
      {
        id: CHILD_HUMAN_HINT_ID,
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'bot:child-3',
        workspace: '审计助手',
        repo: 'Bots',
        paneKey: 'p-child-3',
        isBotChat: true,
        isHomeChat: false,
        botName: '审计助手',
        title: '带前导 [Orca: ...] 提示的人类直接追问',
        prompt: '[Orca: current branch is main]\n请顺便把主按钮改成蓝色',
        lastAssistantMessage: '已改成蓝色。',
        updatedAt: now - 15_000,
        stateStartedAt: now - 15_000
      },
      {
        id: CHILD_OFFWINDOW_PARENT_ID,
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'bot:child-4',
        workspace: '外链助手',
        repo: 'Bots',
        paneKey: 'p-child-4',
        isBotChat: true,
        isHomeChat: false,
        botName: '外链助手',
        title: '父会话滑出窗口的已完结子对话',
        prompt: '──── From: bot:archived-parent\n检查外链池',
        lastAssistantMessage: '外链池检查完成并回传。',
        updatedAt: now - 30_000,
        stateStartedAt: now - 30_000
      }
    ]

    const facts = buildCollectedWorldFacts({
      capturedAt: now,
      partialSnapshot: false,
      sessions: liveSessions,
      dockDelegations: [
        {
          source: PARENT_ID,
          target: CHILD_ORDERED_ID,
          messageId: 'msg-ordered-1',
          purpose: 'handoff',
          hasReply: true,
          repliedAt: now - 22_000,
          endedAt: now - 21_000,
          createdAt: now - 60_000,
          lastAt: now - 22_000
        },
        {
          source: PARENT_ID,
          target: CHILD_HINT_ID,
          messageId: 'msg-hint-2',
          purpose: 'question',
          hasReply: true,
          repliedAt: now - 26_000,
          endedAt: now - 26_000,
          createdAt: now - 65_000,
          lastAt: now - 26_000
        },
        {
          source: PARENT_ID,
          target: CHILD_HUMAN_HINT_ID,
          messageId: 'msg-human-3',
          purpose: 'question',
          hasReply: true,
          repliedAt: now - 28_000,
          endedAt: now - 28_000,
          createdAt: now - 70_000,
          lastAt: now - 28_000
        },
        {
          source: OFFWINDOW_PARENT_ID,
          target: CHILD_OFFWINDOW_PARENT_ID,
          messageId: 'msg-offwindow-4',
          purpose: 'handoff',
          hasReply: true,
          repliedAt: now - 32_000,
          endedAt: now - 31_000,
          createdAt: now - 80_000,
          lastAt: now - 32_000
        }
      ]
    })

    const world = collectedFactsToRawWorldSnapshot(facts, {
      liveSessions,
      capturedAt: now
    })

    // 1. Leading `[Orca: ...]` hint stripping: non-owner mail stays `hadHumanInteraction = false`; real human text stays `true`.
    const hintChildFact = world.rawSessions.find((s) => s.id === CHILD_HINT_ID)
    assert.equal(hintChildFact?.isNonOwnerTurn, true)
    assert.equal(hintChildFact?.hadHumanInteraction, false)

    const humanHintFact = world.rawSessions.find((s) => s.id === CHILD_HUMAN_HINT_ID)
    assert.equal(humanHintFact?.isNonOwnerTurn, false)
    assert.equal(humanHintFact?.hadHumanInteraction, true)

    // 2. Run full domain derivation + projection + all invariants (I1–I13).
    const prevLedger = createEmptyLedger()
    const result = deriveBoardModel(world, prevLedger, createEmptyCarryState(), now)
    const projection = projectBoardModel(result.model)
    assertAllTwelveInvariants({
      world,
      prevLedger,
      result,
      projection,
      now,
      label: 'single-track-collected-facts-pipeline'
    })

    const dag = buildExecutionDAG({
      sessions: world.rawSessions,
      processEdges: world.processEdges,
      orchestrationEdges: world.orchestrationEdges,
      crossBotEdges: world.crossBotEdges
    })

    // 3. Settled cross-Bot children ALL converge to `acked` (including off-window parent via settledOrphanDelegationIds).
    assert.equal(result.model.sessionsById[CHILD_ORDERED_ID].attention, 'acked')
    assert.equal(result.model.sessionsById[CHILD_HINT_ID].attention, 'acked')
    assert.equal(result.model.sessionsById[CHILD_OFFWINDOW_PARENT_ID].attention, 'acked')
    assert.equal(dag.settledOrphanDelegationIds.includes(CHILD_OFFWINDOW_PARENT_ID), true)

    // 4. Human-initiated turn (even with leading `[Orca: ...]` hint) MUST still surface in Pending (`unread`).
    assert.equal(result.model.sessionsById[CHILD_HUMAN_HINT_ID].attention, 'unread')
    assert.equal(
      projection.reviewCards.some((c) => c.cardType === 'session' && c.id === CHILD_HUMAN_HINT_ID),
      true
    )
    for (const suppressedId of [CHILD_ORDERED_ID, CHILD_HINT_ID, CHILD_OFFWINDOW_PARENT_ID]) {
      assert.equal(
        projection.reviewCards.some((c) => c.cardType === 'session' && c.id === suppressedId),
        false,
        `${suppressedId} must stay suppressed from Pending`
      )
    }
  })
})
