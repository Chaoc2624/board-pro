// Storage v3 persistence, lossless v2 -> v3 migration, >200 KiB slimming,
// viewCache turnSnapshots rescue, dead working cleanup, and idempotence tests.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  fitLedgerV3ToBudget,
  fitTurnHistoryV3ToBudget,
  MAX_TURN_HISTORY_V3,
  measureUtf8JsonBytes,
  migrateV2ToV3,
  STORAGE_V3_LEDGER_BUDGET_BYTES,
  STORAGE_V3_LEDGER_KEY,
  STORAGE_V3_TURNS_BUDGET_BYTES,
  STORAGE_V3_TURNS_KEY
} from '../index'
import { BASE_TS } from './invariantChecker'

const FORBIDDEN_DERIVED_KEYS = [
  'bucket',
  'waitingForChildren',
  'waitingChildrenBaseUpdatedAt',
  'waitingChildrenBaseReplyHash',
  'childrenClearedAt',
  'pendingReplyAt',
  'pendingBaseUpdatedAt',
  'pendingBaseReplyHash',
  'workingSinceAt',
  'reviewSinceAt',
  'lastRawState',
  'lastUpdatedAt',
  'lastReplyHash',
  'activeTurn',
  'turnSnapshots'
]

describe('Storage v3 — Lossless v2 -> v3 Migration & Independent Key Budgets', () => {
  test('key constants are properly separated and lossless migration preserves all user intents without derived bloat', () => {
    assert.equal(STORAGE_V3_LEDGER_KEY, 'triage-ledger-v3')
    assert.equal(STORAGE_V3_TURNS_KEY, 'turn-history-v3')

    const v2Store = {
      version: 2,
      bootstrapped: true,
      records: {
        'sess-acked': {
          id: 'sess-acked',
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: BASE_TS,
          lastReplyHash: '12:abc',
          workingSinceAt: BASE_TS - 5_000,
          reviewSinceAt: BASE_TS - 2_000,
          completedAt: BASE_TS,
          archivedAt: BASE_TS + 1_000,
          ackCursor: { replyHash: '12:abc', rawReplyHash: '12:raw', turnAt: BASE_TS, promptHash: '5:p1' },
          ackedInterruptionSig: 'quota|100|12:abc',
          manualReopenAt: null,
          waitingForChildren: true,
          childrenClearedAt: BASE_TS - 500,
          title: '自定义标题任务',
          lastSeenAt: BASE_TS + 2_000
        },
        'sess-snoozed': {
          id: 'sess-snoozed',
          bucket: 'snoozed',
          lastRawState: 'done',
          lastUpdatedAt: BASE_TS,
          lastReplyHash: '10:snz',
          reviewSinceAt: BASE_TS - 1_000,
          completedAt: null,
          ackCursor: { replyHash: '10:old', turnAt: BASE_TS - 10_000 },
          snooze: {
            mode: 'until_time',
            snoozedAt: BASE_TS,
            untilAt: BASE_TS + 7_200_000,
            baselineReplyHash: '10:snz',
            baselineTurnAt: BASE_TS
          },
          lastSeenAt: BASE_TS
        },
        'sess-reopened': {
          id: 'sess-reopened',
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: BASE_TS,
          lastReplyHash: '8:reo',
          reviewSinceAt: BASE_TS,
          completedAt: null,
          ackCursor: { replyHash: '8:reo', turnAt: BASE_TS - 5_000 },
          manualReopenAt: BASE_TS + 100,
          lastSeenAt: BASE_TS + 100
        },
        // Dead offline working record with NO user intent -> MUST be dropped!
        'sess-dead-working': {
          id: 'sess-dead-working',
          bucket: 'working',
          lastRawState: 'working',
          lastUpdatedAt: BASE_TS - 86_400_000 * 5,
          lastReplyHash: '',
          workingSinceAt: BASE_TS - 86_400_000 * 5,
          reviewSinceAt: null,
          completedAt: null,
          ackCursor: null,
          waitingForChildren: true,
          childrenClearedAt: BASE_TS - 86_400_000 * 5,
          title: 'Dead zombie working task',
          lastSeenAt: BASE_TS - 86_400_000 * 5
        },
        // Working record that DOES hold a prior monotonic ackCursor -> keep ONLY user intent, strip derived working fields!
        'sess-working-with-cursor': {
          id: 'sess-working-with-cursor',
          bucket: 'working',
          lastRawState: 'working',
          lastUpdatedAt: BASE_TS,
          lastReplyHash: '9:prev',
          workingSinceAt: BASE_TS,
          reviewSinceAt: null,
          completedAt: null,
          ackCursor: { replyHash: '9:prev', turnAt: BASE_TS - 1_000 },
          waitingForChildren: true,
          lastSeenAt: BASE_TS
        }
      },
      itemTriage: {
        'item:42': {
          id: 'item:42',
          bucket: 'snoozed',
          ackedVersion: 3,
          itemUpdatedAt: BASE_TS,
          snooze: { mode: 'until_new_reply', snoozedAt: BASE_TS, untilAt: null },
          lastSeenAt: BASE_TS
        },
        'item:43': {
          id: 'item:43',
          bucket: 'done',
          ackedVersion: 1,
          itemUpdatedAt: BASE_TS,
          completedAt: BASE_TS + 50,
          archivedAt: BASE_TS + 100,
          lastSeenAt: BASE_TS + 100
        }
      },
      turnSnapshots: {
        'turn:sess-acked:p:17:1s62rna': {
          id: 'turn:sess-acked:p:17:1s62rna',
          sessionId: 'sess-acked',
          turnFingerprint: 'p:17:1s62rna',
          title: 'Orca 远程桌面链接外网访问',
          promptPreview: '这个能外网访问吗？',
          replyPreview: '目前仅局域网可达，需要配置隧道。',
          replyHash: '18:xyz',
          completedAt: BASE_TS - 300_000,
          workspace: 'Bots',
          repo: 'Bots',
          worktreeId: 'wt-bot',
          agent: 'antigravity',
          isBotChat: true,
          botName: 'AtlasBot'
        }
      }
    }

    const originalV2Snapshot = JSON.stringify(v2Store)
    const { ledger, turnHistory, stats } = migrateV2ToV3(v2Store)

    // Source v2 store MUST NOT be mutated or deleted!
    assert.equal(JSON.stringify(v2Store), originalV2Snapshot)

    // Verify all user intents migrated losslessly:
    assert.equal(ledger.version, 3)
    assert.equal(ledger.bootstrapped, true)
    assert.equal(stats.droppedDeadWorkingRecords, 1)
    assert.equal(ledger.sessionIntents['sess-dead-working'], undefined)

    const acked = ledger.sessionIntents['sess-acked']
    assert.ok(acked)
    assert.equal(acked.ackCursor?.replyHash, '12:abc')
    assert.equal(acked.ackCursor?.rawReplyHash, '12:raw')
    assert.equal(acked.ackedInterruptionSig, 'quota|100|12:abc')
    assert.equal(acked.archivedAt, BASE_TS + 1_000)
    assert.equal(acked.customTitle, '自定义标题任务')

    const snoozed = ledger.sessionIntents['sess-snoozed']
    assert.equal(snoozed.snooze?.mode, 'until_time')
    assert.equal(snoozed.snooze?.untilAt, BASE_TS + 7_200_000)

    const reopened = ledger.sessionIntents['sess-reopened']
    assert.equal(reopened.manualReopenAt, BASE_TS + 100)
    assert.equal(reopened.ackCursor?.replyHash, '8:reo')

    const workingWithCursor = ledger.sessionIntents['sess-working-with-cursor']
    assert.equal(workingWithCursor.ackCursor?.replyHash, '9:prev')

    // Strictly verify ZERO derived keys leaked into any v3 session intent:
    for (const intent of Object.values(ledger.sessionIntents)) {
      const keys = Object.keys(intent)
      for (const forbidden of FORBIDDEN_DERIVED_KEYS) {
        assert.equal(keys.includes(forbidden), false, `Forbidden derived key "${forbidden}" leaked into v3 ledger`)
      }
    }

    // Verify decision intents:
    assert.equal(ledger.decisionIntents['item:42'].status, 'snoozed')
    assert.equal(ledger.decisionIntents['item:42'].ackedVersion, 3)
    assert.equal(ledger.decisionIntents['item:43'].status, 'archived')

    // Verify historical turns moved to separate store:
    assert.equal(turnHistory.version, 3)
    assert.equal(turnHistory.turns.length, 1)
    assert.equal(turnHistory.turns[0].id, 'turn:sess-acked:p:17:1s62rna')
    assert.equal(turnHistory.turns[0].botName, 'AtlasBot')
    assert.equal(stats.migratedTurnsFromStore, 1)
    assert.equal(stats.rescuedTurnsFromViewCache, 0)
  })

  test('rescues wiped turnSnapshots from board-view-cache-v1 when v2 exceeded 200 KiB budget', () => {
    // Simulate real-world 04:54:38 symptom: triage-store-v2 > 200 KiB had its `turnSnapshots` wiped empty,
    // while `board-view-cache-v1` still carries 9 `isTurnSnapshot: true` cards.
    const bloatedRecords: Record<string, unknown> = {}
    for (let i = 0; i < 240; i += 1) {
      const id = `sess-old-${String(i).padStart(3, '0')}`
      bloatedRecords[id] = {
        id,
        bucket: i < 20 ? 'working' : 'done',
        lastRawState: i < 20 ? 'working' : 'done',
        lastUpdatedAt: BASE_TS - i * 60_000,
        lastReplyHash: i < 20 ? '' : `20:hash${i}`,
        workingSinceAt: BASE_TS - i * 60_000,
        reviewSinceAt: BASE_TS - i * 60_000,
        completedAt: i < 20 ? null : BASE_TS - i * 60_000,
        ackCursor: i < 20 ? null : { replyHash: `20:hash${i}`, turnAt: BASE_TS - i * 60_000 },
        waitingForChildren: true,
        waitingChildrenBaseUpdatedAt: BASE_TS - i * 60_000,
        waitingChildrenBaseReplyHash: 'old-hash-padding-text',
        childrenClearedAt: BASE_TS - i * 60_000,
        pendingReplyAt: BASE_TS - i * 60_000,
        pendingBaseUpdatedAt: BASE_TS - i * 60_000,
        pendingBaseReplyHash: 'pending-base-padding-text',
        activeTurn: {
          fingerprint: `p:fp:${i}`,
          title: `历史会话标题第 ${i} 号`,
          promptPreview: '这是一段很长的用户提问正文预览用来模拟真实超过 200 KiB 的 v2 磁盘体积膨胀问题。'.repeat(2),
          replyPreview: '这是一段很长的助手回复正文预览用来模拟真实超过 200 KiB 的 v2 磁盘体积膨胀问题。'.repeat(3),
          replyHash: `20:hash${i}`,
          completedAt: BASE_TS - i * 60_000,
          completed: true
        },
        lastSeenAt: BASE_TS - i * 60_000
      }
    }

    const v2Store = {
      version: 2,
      bootstrapped: true,
      records: bloatedRecords,
      turnSnapshots: {} // Wiped empty by v2's 200 KiB budget fitter!
    }

    const viewCache = {
      cards: Array.from({ length: 9 }, (_, idx) => ({
        id: `turn:11111111-1111-4111-8111-111111111111:p:17:fp${idx}`,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'done',
        isTurnSnapshot: true,
        sourceSessionId: '11111111-1111-4111-8111-111111111111',
        title: `旧回合卡片 #${idx}`,
        promptPreview: `提问 #${idx}`,
        replyPreview: `答复内容 #${idx}`,
        replyHash: `12:r${idx}`,
        updatedAt: BASE_TS - idx * 120_000,
        completedAt: BASE_TS - idx * 120_000,
        workspace: 'Bots',
        repo: 'Bots',
        worktreeId: 'wt-atlas',
        isBotChat: true,
        botName: 'AtlasBot'
      }))
    }

    const v2Bytes = measureUtf8JsonBytes(v2Store)
    assert.ok(v2Bytes > 200 * 1024, `Fixture must exceed 200 KiB to reproduce bloat (got ${v2Bytes})`)

    const res = migrateV2ToV3(v2Store, viewCache)

    // Massive slimming: >200 KiB v2 store drops drastically below ledger budget!
    assert.ok(
      res.stats.ledgerBytes < STORAGE_V3_LEDGER_BUDGET_BYTES,
      `v3 ledger should be well under 180 KiB (got ${res.stats.ledgerBytes})`
    )
    assert.ok(
      res.stats.ledgerBytes < v2Bytes * 0.35,
      `Expected >65% size reduction (${v2Bytes} -> ${res.stats.ledgerBytes})`
    )

    // All 20 dead working records dropped, all 220 real user intents preserved:
    assert.equal(res.stats.droppedDeadWorkingRecords, 20)
    assert.equal(res.stats.migratedSessionIntents, 220)

    // All 9 wiped turnSnapshots rescued cleanly from board-view-cache-v1:
    assert.equal(res.stats.migratedTurnsFromStore, 0)
    assert.equal(res.stats.rescuedTurnsFromViewCache, 9)
    assert.equal(res.turnHistory.turns.length, 9)
    assert.equal(res.turnHistory.turns[0].sessionId, '11111111-1111-4111-8111-111111111111')
    assert.equal(res.turnHistory.turns[0].turnFingerprint, 'p:17:fp0')

    // Strict idempotence on repeated migration:
    const resAgain = migrateV2ToV3(v2Store, viewCache)
    assert.deepEqual(resAgain, res)
  })

  test('independent byte-budget fitters enforce separate budgets without cross-key eviction', () => {
    const turns = Array.from({ length: MAX_TURN_HISTORY_V3 + 40 }, (_, i) => ({
      id: `turn:s1:p:${i}`,
      sessionId: 's1',
      turnFingerprint: `p:${i}`,
      title: `Turn #${i}`,
      prompt: `Prompt payload ${'x'.repeat(500)} #${i}`,
      reply: `Reply payload ${'y'.repeat(600)} #${i}`,
      replyHash: `h:${i}`,
      completedAt: BASE_TS + i * 1_000,
      archivedAt: null,
      workspace: 'main',
      agent: 'antigravity'
    }))

    const fittedTurns = fitTurnHistoryV3ToBudget({ version: 3, turns }, 32 * 1024)
    assert.ok(measureUtf8JsonBytes(fittedTurns) <= 32 * 1024)
    assert.ok(fittedTurns.turns.length > 0)
    // FIFO: newest turns kept first.
    assert.equal(fittedTurns.turns[0].id, `turn:s1:p:${MAX_TURN_HISTORY_V3 + 39}`)

    // Ledger fitter preserves snoozed, reopened, and active read-pending intents while trimming oldest pure-acked anchors:
    const sessionIntents: Record<
      string,
      {
        id: string
        ackCursor: { replyHash: string; turnAt: number } | null
        readCursor?: { replyHash: string; turnAt: number } | null
        readAt?: number
        readInterruptionSig?: string
        snooze?: { mode: 'until_new_reply'; snoozedAt: number; untilAt: null }
        manualReopenAt?: number
        customTitle?: string
      }
    > = {}
    for (let i = 0; i < 120; i += 1) {
      const id = `s-${String(i).padStart(3, '0')}`
      sessionIntents[id] = {
        id,
        ackCursor: { replyHash: `h:${i}`, turnAt: BASE_TS + i * 1_000 },
        customTitle: `Title ${'A'.repeat(60)} ${i}`
      }
    }
    sessionIntents['s-000'].snooze = { mode: 'until_new_reply', snoozedAt: BASE_TS, untilAt: null }
    sessionIntents['s-001'].manualReopenAt = BASE_TS + 500
    sessionIntents['s-002'] = {
      id: 's-002',
      ackCursor: null,
      readCursor: { replyHash: 'h:read-active', turnAt: BASE_TS + 2_000 },
      readAt: BASE_TS + 2_500,
      readInterruptionSig: 'quota|2000|h:read-active'
    }

    const fittedLedger = fitLedgerV3ToBudget(
      { version: 3, bootstrapped: true, sessionIntents, decisionIntents: {} },
      8 * 1024
    )
    assert.ok(measureUtf8JsonBytes(fittedLedger) <= 8 * 1024)
    assert.ok(fittedLedger.sessionIntents['s-000'], 'Snoozed intent must be preserved under tight budget')
    assert.ok(fittedLedger.sessionIntents['s-001'], 'Manual reopen intent must be preserved under tight budget')
    assert.ok(fittedLedger.sessionIntents['s-002'], 'Active read-pending intent must be preserved under tight budget')
    assert.equal(fittedLedger.sessionIntents['s-002'].readCursor?.replyHash, 'h:read-active')
    assert.equal(fittedLedger.sessionIntents['s-002'].readAt, BASE_TS + 2_500)
    assert.equal(fittedLedger.sessionIntents['s-002'].readInterruptionSig, 'quota|2000|h:read-active')
    assert.ok(STORAGE_V3_TURNS_BUDGET_BYTES > 0)
  })
})
