import { assert, describe, test } from 'orca/testing'
import {
  fitLedgerV3ToBudget,
  fitTurnHistoryV3ToBudget,
  STORAGE_V3_LEDGER_KEY,
  type HistoricalTurn,
  type SessionIntentRecord,
  type TurnHistoryStoreV3,
  type UserIntentLedger
} from './domain/index'
import type { BoardSnapshot, ReviewCard, TurnHistoryCard, WorklogEntry } from './protocol'
import { normalizeLedgerV3 } from './state'
import {
  fitBoardViewCacheForStorage,
  JsonRecordMapSizer,
  measureJsonBytes,
  safeStorageSet,
  STORAGE_AGGRESSIVE_BUDGET_BYTES,
  STORAGE_HARD_LIMIT_BYTES,
  STORAGE_SAFE_BUDGET_BYTES,
  truncateText,
  utf8ByteLength
} from './storageBudget'
import { fitTitleLedgerForStorage, type PersistedTitleLedger } from './titler'
import { fitWorklogStoreForStorage, type PersistedWorklogStore } from './worklog'

const T0 = 1_797_000_000_000
const KIB = 1024

function makeLedgerIntent(i: number, extra: Partial<SessionIntentRecord> = {}): SessionIntentRecord {
  const updatedAt = T0 + i * 60_000
  return {
    id: `b084f1b1-6514-4263-98ab-${String(i).padStart(12, '0')}`,
    ackCursor: {
      replyHash: `200:r${i.toString(36)}`,
      rawReplyHash: `200:r${i.toString(36)}`,
      turnAt: updatedAt,
      promptHash: `200:p${i.toString(36)}`
    },
    customTitle: `只读架构调研任务 #${i} — ${'长标题内容'.repeat(20)}`,
    lastSeenAt: updatedAt + 1000,
    ...extra
  }
}

/** > 300 KiB Storage v3 ledger: 650 acked intents (every 10th archived) + snoozed & reopened intents. */
function bigLedgerV3(): UserIntentLedger {
  const sessionIntents: Record<string, SessionIntentRecord> = {}
  let i = 0
  for (; i < 650; i += 1) {
    const rec = makeLedgerIntent(i, i % 10 === 0 ? { archivedAt: T0 + i * 60_000 + 5 } : {})
    sessionIntents[rec.id] = rec
  }
  const snoozed = makeLedgerIntent(i++, {
    snooze: {
      mode: 'until_new_reply',
      snoozedAt: T0 + 999_000,
      untilAt: null,
      baselineReplyHash: '200:rsnooze',
      baselineTurnAt: T0 + 999_000
    }
  })
  sessionIntents[snoozed.id] = snoozed
  const reopened = makeLedgerIntent(i++, {
    manualReopenAt: T0 + 999_500
  })
  sessionIntents[reopened.id] = reopened
  return {
    version: 3,
    bootstrapped: true,
    sessionIntents,
    decisionIntents: {
      'item:77': {
        id: 'item:77',
        status: 'snoozed',
        ackedVersion: 2,
        snooze: { mode: 'until_new_reply', snoozedAt: T0 + 10_000, untilAt: null },
        updatedAt: T0 + 10_000
      }
    }
  }
}

describe('storage byte budget guard (Storage v3 + safeStorageSet)', () => {
  test('measures exact UTF-8 bytes of the JSON encoding, including multi-byte CJK and emoji', () => {
    assert.equal(measureJsonBytes('中文'), 8)
    assert.equal(measureJsonBytes('😀'), 6)
    assert.equal(measureJsonBytes({ a: 'é' }), 10)
    assert.equal(measureJsonBytes(undefined), 4)
    const sample = { title: '待审闪光灯分级 ✅ Board Pro', n: 1, list: ['审查', 'done'] }
    const json = JSON.stringify(sample)
    assert.equal(measureJsonBytes(sample), new TextEncoder().encode(json).length)
    assert.equal(utf8ByteLength(json), new TextEncoder().encode(json).length)
    assert.ok(measureJsonBytes(sample) > json.length, 'CJK must count more bytes than UTF-16 length')
  })

  test('truncateText cuts by code point and never splits a surrogate pair', () => {
    assert.equal(truncateText('短标题', 10), '短标题')
    assert.equal(truncateText('一二三四五六七八', 5), '一二三四…')
    assert.equal(truncateText('😀😀😀😀', 3), '😀😀…')
    assert.equal(truncateText('abc', 0), '')
  })

  test('fitLedgerV3ToBudget fits > 300 KiB ledger under 180 KiB while protecting snoozed, reopened, archived, and decision intents', () => {
    const ledger = bigLedgerV3()
    const frozen = JSON.stringify(ledger)
    const original = measureJsonBytes(ledger)
    assert.ok(original > 300 * KIB, `fixture must exceed 300 KiB, got ${original}`)

    const fitted = fitLedgerV3ToBudget(ledger, 180 * KIB)
    assert.equal(JSON.stringify(ledger), frozen, 'input must not be mutated')
    assert.ok(measureJsonBytes(fitted) <= 180 * KIB)

    const normalized = normalizeLedgerV3(fitted)
    assert.equal(normalized.bootstrapped, true)
    assert.ok(normalized.decisionIntents['item:77'], 'decision intents must be preserved')
    for (const [id, rec] of Object.entries(ledger.sessionIntents)) {
      if (rec.snooze || rec.manualReopenAt != null) {
        assert.ok(normalized.sessionIntents[id], `active intent ${id} must never be dropped`)
        assert.deepEqual(normalized.sessionIntents[id].snooze ?? null, rec.snooze ?? null)
        assert.equal(normalized.sessionIntents[id].manualReopenAt ?? null, rec.manualReopenAt ?? null)
      }
    }
    // Deterministic: same input -> identical output.
    assert.equal(JSON.stringify(fitLedgerV3ToBudget(ledger, 180 * KIB)), JSON.stringify(fitted))
  })

  test('fitTurnHistoryV3ToBudget trims long bodies then drops oldest turns FIFO without touching ledger', () => {
    const turns: HistoricalTurn[] = Array.from({ length: 180 }, (_, i) => ({
      id: `turn:s-${i}:fp-${i}`,
      sessionId: `s-${i}`,
      turnFingerprint: `fp-${i}`,
      title: `历史回合 #${i}`,
      prompt: '历史提问内容'.repeat(80),
      reply: '历史回复正文'.repeat(100),
      replyHash: `h-${i}`,
      completedAt: T0 + i * 1000,
      archivedAt: null,
      workspace: 'board-pro',
      agent: 'antigravity'
    }))
    const store: TurnHistoryStoreV3 = { version: 3, turns }
    assert.ok(measureJsonBytes(store) > 250 * KIB)
    const fitted = fitTurnHistoryV3ToBudget(store, 60 * KIB, 200)
    assert.ok(measureJsonBytes(fitted) <= 60 * KIB)
    assert.ok(fitted.turns.length > 0)
    // Newest turn must be retained first.
    assert.equal(fitted.turns[0].id, 'turn:s-179:fp-179')
  })

  test('JsonRecordMapSizer tracks exact bytes through replace/remove', () => {
    const recs: Record<string, { t: string; n: number }> = {}
    for (let i = 0; i < 50; i += 1) recs[`id-${i}`] = { t: '中文标题'.repeat(i % 7), n: i }
    const sizer = new JsonRecordMapSizer((records) => ({ version: 1, records }), recs)
    for (let i = 0; i < 50; i += 3) sizer.replace(`id-${i}`, { t: 'x', n: i })
    for (let i = 0; i < 50; i += 2) sizer.remove(`id-${i}`)
    assert.equal(sizer.totalBytes, measureJsonBytes(sizer.build()))
    for (let i = 0; i < 50; i += 1) sizer.remove(`id-${i}`)
    assert.equal(sizer.size, 0)
    assert.equal(sizer.totalBytes, measureJsonBytes(sizer.build()))
  })

  test('worklog fit: > 300 KiB -> <= 200 KiB, keeps newest entries intact', () => {
    const entries: Record<string, WorklogEntry> = {}
    for (let i = 0; i < 600; i += 1) {
      const id = `wl:2026-12-${String((i % 28) + 1).padStart(2, '0')}:s:${i}`
      entries[id] = {
        id,
        date: '2026-12-12',
        at: T0 + i * 1000,
        project: 'Bots',
        workspace: 'Echo',
        workspaceId: 'folder:cccc0001-0000-4000-8000-000000000001',
        agent: 'claude',
        sessionId: `707e7bc4-2e85-455b-8214-${i}`,
        title: '对 Uppcoder 官方 API 的只读摸底',
        summary: '已完成对 Uppcoder 官方 API 的只读摸底（目前未改动任何本机文件、知识库或远端配置）。'.repeat(4),
        kind: 'session',
        source: 'live'
      }
    }
    const store: PersistedWorklogStore = { version: 1, entries }
    assert.ok(measureJsonBytes(store) > 300 * KIB)
    const fitted = fitWorklogStoreForStorage(store)
    assert.ok(measureJsonBytes(fitted) <= STORAGE_SAFE_BUDGET_BYTES)
    const newest = Object.values(entries).sort((a, b) => b.at - a.at)[0]
    assert.deepEqual(fitted.entries[newest.id], newest)
    const small: PersistedWorklogStore = { version: 1, entries: { [newest.id]: newest } }
    assert.equal(fitWorklogStoreForStorage(small), small)
  })

  test('title ledger fit drops least recently updated titles first', () => {
    const records: PersistedTitleLedger['records'] = {}
    for (let i = 0; i < 400; i += 1) {
      records[`s-${i}`] = { title: '标题'.repeat(60), turnCount: 2, updatedAt: T0 + i, settled: true }
    }
    const ledger: PersistedTitleLedger = { version: 1, records }
    const fitted = fitTitleLedgerForStorage(ledger, 40 * KIB)
    assert.ok(measureJsonBytes(fitted) <= 40 * KIB)
    assert.ok(fitted.records['s-399'])
    assert.equal(fitted.records['s-0'], undefined)
  })

  test('view cache fit drops archivedCards, then turnHistoryCards, then done cards, keeping review cards', () => {
    const card = (i: number, bucket: ReviewCard['bucket']): ReviewCard =>
      ({ id: `c${i}`, bucket, title: '卡片', replyPreview: '回复预览'.repeat(300) }) as unknown as ReviewCard
    const turnCard = (i: number): TurnHistoryCard => ({
      cardType: 'turn_history',
      id: `turn:c${i}:fp`,
      turn: {
        id: `turn:c${i}:fp`,
        sessionId: `c${i}`,
        turnFingerprint: 'fp',
        title: '旧回合',
        prompt: '问'.repeat(200),
        reply: '答'.repeat(300),
        replyHash: 'h',
        completedAt: T0 + i,
        archivedAt: null,
        workspace: 'ws',
        agent: 'claude'
      },
      sourceSessionLiveness: 'idle',
      sourceSessionRunning: false
    })
    const cards = [card(0, 'review'), card(1, 'review'), ...Array.from({ length: 60 }, (_, i) => card(i + 2, 'done'))]
    const turnHistoryCards = Array.from({ length: 30 }, (_, i) => turnCard(i))
    const snap = { cards, archivedCards: cards.slice(2, 20), turnHistoryCards, counts: {} } as unknown as BoardSnapshot
    const fitted = fitBoardViewCacheForStorage(snap, 60 * KIB)
    assert.ok(measureJsonBytes(fitted) <= 60 * KIB)
    assert.deepEqual(fitted.archivedCards, [])
    assert.equal(fitted.cards[0].id, 'c0')
    assert.equal(fitted.cards[1].id, 'c1')
  })

  test('view cache & panel wire fit keeps recent turnHistoryCards alongside done cards under 220 KiB', () => {
    const card = (i: number, bucket: ReviewCard['bucket']): ReviewCard =>
      ({
        id: `c${i}`,
        bucket,
        title: `卡片 ${i}`,
        replyPreview: '回复预览内容'.repeat(40),
        promptPreview: '提问内容'.repeat(20),
        ...(bucket === 'done' ? { taskSteps: [{ title: '步骤1', status: 'done' as const }] } : {})
      }) as unknown as ReviewCard
    const turnCard = (i: number): TurnHistoryCard => ({
      cardType: 'turn_history',
      id: `turn:c${i}:fp`,
      turn: {
        id: `turn:c${i}:fp`,
        sessionId: `c${i}`,
        turnFingerprint: 'fp',
        title: `旧回合 ${i}`,
        prompt: '问'.repeat(260),
        reply: '答'.repeat(400),
        replyHash: 'h',
        completedAt: T0 + i,
        archivedAt: null,
        workspace: 'ws',
        agent: 'claude'
      },
      sourceSessionLiveness: 'idle',
      sourceSessionRunning: false
    })
    const cards = [
      ...Array.from({ length: 20 }, (_, i) => card(i, 'review')),
      ...Array.from({ length: 180 }, (_, i) => card(100 + i, 'done'))
    ]
    const turnHistoryCards = Array.from({ length: 90 }, (_, i) => turnCard(i))
    const snap = {
      cards,
      archivedCards: cards.slice(20, 40),
      turnHistoryCards,
      counts: {
        review: 20,
        needsDecision: 0,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 180,
        turnHistory: 90,
        archived: 20
      }
    } as unknown as BoardSnapshot
    assert.ok(measureJsonBytes(snap) > 256 * KIB)
    const fitted = fitBoardViewCacheForStorage(snap, 200 * KIB)
    assert.ok(measureJsonBytes(fitted) <= 200 * KIB)
    assert.equal(fitted.cards.filter((c) => c.bucket === 'review').length, 20)
    assert.ok(fitted.cards.filter((c) => c.bucket === 'done').length >= 40)
    assert.ok((fitted.turnHistoryCards?.length ?? 0) >= 30, 'turnHistoryCards must not be starved to 0')
    assert.equal(fitted.counts.done, 180)
    assert.equal(fitted.counts.turnHistory, 90)
  })

  test('strips activeBgTasks from done cards and caps activeBgTasks count/label length on working cards when slimming for wire', () => {
    const longCmd = `bun test ${'x'.repeat(200)}`
    const workingCard = {
      id: 'w-bg',
      bucket: 'working',
      title: 'Working with bg cmds',
      promptPreview: 'p',
      replyPreview: 'r'.repeat(400),
      activeBgTaskCount: 6,
      activeBgTaskLabels: Array.from({ length: 6 }, (_, i) => `${longCmd}-${i}`),
      activeBgTasks: Array.from({ length: 6 }, (_, i) => ({
        label: `${longCmd}-${i}`,
        startedAt: T0 + i * 1000,
        kind: 'command'
      })),
      updatedAt: T0
    } as unknown as ReviewCard
    const doneCard = {
      id: 'd-bg',
      bucket: 'done',
      title: 'Done with stale bg cmds',
      promptPreview: 'p',
      replyPreview: 'r'.repeat(400),
      activeBgTaskCount: 1,
      activeBgTaskLabels: ['stale'],
      activeBgTasks: [{ label: 'stale', startedAt: T0 }],
      updatedAt: T0
    } as unknown as ReviewCard

    const snap = {
      cards: [workingCard, doneCard],
      archivedCards: [],
      counts: {
        review: 0,
        needsDecision: 0,
        working: 1,
        workingRoots: 1,
        workingSubtasks: 0,
        workingTotal: 1,
        snoozed: 0,
        done: 1,
        turnHistory: 0,
        archived: 0
      }
    } as unknown as BoardSnapshot

    // Force wire slimming by passing a tight budget below raw size
    const fitted = fitBoardViewCacheForStorage(snap, measureJsonBytes(snap) - 10)
    const fittedWorking = fitted.cards.find((c) => c.id === 'w-bg')
    const fittedDone = fitted.cards.find((c) => c.id === 'd-bg')
    assert.ok(fittedWorking)
    assert.equal(fittedWorking?.activeBgTasks?.length, 4)
    assert.ok((fittedWorking?.activeBgTasks?.[0]?.label.length ?? 0) <= 100)
    assert.equal(fittedDone?.activeBgTasks, undefined)
    assert.equal(fittedDone?.activeBgTaskLabels, undefined)
    assert.equal(fittedDone?.activeBgTaskCount, undefined)
  })
})

describe('safeStorageSet never throws', () => {
  function makeStorage(failWhen: (bytes: number, call: number) => string | null) {
    const writes: { key: string; bytes: number }[] = []
    let calls = 0
    return {
      writes,
      get calls() {
        return calls
      },
      async set(key: string, value: unknown): Promise<void> {
        calls += 1
        const bytes = measureJsonBytes(value)
        const failure = failWhen(bytes, calls)
        if (failure) throw new Error(failure)
        writes.push({ key, bytes })
      }
    }
  }

  test('fits an oversized Storage v3 ledger before writing, so the host limit is never hit', async () => {
    const storage = makeStorage((bytes) => (bytes > STORAGE_HARD_LIMIT_BYTES ? 'value exceeds 262144 bytes' : null))
    const warns: string[] = []
    const res = await safeStorageSet(storage, STORAGE_V3_LEDGER_KEY, bigLedgerV3(), {
      fit: fitLedgerV3ToBudget,
      warn: (m) => warns.push(m)
    })
    assert.equal(res.ok, true)
    assert.equal(res.retried, false)
    assert.ok(res.originalBytes > 300 * KIB)
    assert.ok(res.writtenBytes <= STORAGE_SAFE_BUDGET_BYTES)
    assert.equal(storage.writes.length, 1)
    const again = await safeStorageSet(storage, STORAGE_V3_LEDGER_KEY, bigLedgerV3(), {
      fit: fitLedgerV3ToBudget,
      warn: (m) => warns.push(m)
    })
    assert.equal(again.ok, true)
    assert.equal(warns.filter((w) => w.includes(`${STORAGE_V3_LEDGER_KEY}: fitted`)).length, 1)
  })

  test('a `value exceeds 262144 bytes` rejection triggers one aggressive retry that succeeds', async () => {
    const storage = makeStorage((bytes) => (bytes > 150 * KIB ? 'value exceeds 262144 bytes' : null))
    const warns: string[] = []
    const res = await safeStorageSet(storage, STORAGE_V3_LEDGER_KEY, bigLedgerV3(), {
      fit: fitLedgerV3ToBudget,
      warn: (m) => warns.push(m)
    })
    assert.equal(res.ok, true)
    assert.equal(res.retried, true)
    assert.ok(res.writtenBytes <= STORAGE_AGGRESSIVE_BUDGET_BYTES)
    assert.equal(storage.calls, 2)
    assert.ok(warns.some((w) => w.includes('aggressive retry')))
  })

  test('a host that always rejects resolves ok:false with a warning instead of throwing', async () => {
    const storage = makeStorage(() => 'value exceeds 262144 bytes')
    const warns: string[] = []
    const res = await safeStorageSet(storage, 'title-ledger-v1', { version: 1, records: {} }, { warn: (m) => warns.push(m) })
    assert.equal(res.ok, false)
    assert.equal(storage.calls, 2, 'exactly one retry')
    assert.ok(warns.some((w) => w.includes('write dropped')))
  })

  test('without a fit function, a value above the hard limit is never sent to the host', async () => {
    const storage = makeStorage(() => null)
    const warns: string[] = []
    const res = await safeStorageSet(storage, 'todo-store-v1', { blob: 'x'.repeat(STORAGE_HARD_LIMIT_BYTES) }, {
      warn: (m) => warns.push(m)
    })
    assert.equal(res.ok, false)
    assert.equal(res.skipped, true)
    assert.equal(storage.calls, 0)
    assert.equal(warns.length, 1)
  })

  test('a throwing fit function or unserializable value is contained', async () => {
    const storage = makeStorage(() => null)
    const warns: string[] = []
    const ok = await safeStorageSet(storage, 'k', { a: 1 }, {
      fit: () => {
        throw new Error('boom')
      },
      warn: (m) => warns.push(m)
    })
    assert.equal(ok.ok, true)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const bad = await safeStorageSet(storage, 'k', cyclic, { warn: (m) => warns.push(m) })
    assert.equal(bad.ok, false)
    assert.equal(bad.skipped, true)
  })

  test('Item #397 snapshot with unread + read-pending cards stays well below 220 KiB IPC guard and preserves all pending cards & counts', () => {
    const makePendingCard = (i: number, read: boolean): ReviewCard =>
      ({
        id: `pending-${i}`,
        cardType: 'session',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        bucket: 'review',
        liveness: 'idle',
        health: { kind: 'ok' },
        attention: read ? 'read' : 'unread',
        reviewReadState: read ? 'read' : 'unread',
        readAt: read ? T0 + i : null,
        needsDecision: false,
        activeChildCount: 0,
        waitingForChildren: false,
        worktreeId: 'wt-1',
        workspace: 'ws-1',
        repo: 'repo-1',
        paneKey: 'pane-1',
        title: `待处理任务 #${i}`,
        replyPreview: '回复摘要内容。'.repeat(20),
        updatedAt: T0 + i,
        reviewSinceAt: T0 + i,
        completedAt: null
      }) as ReviewCard

    const pendingCards = [
      ...Array.from({ length: 15 }, (_, i) => makePendingCard(i, false)),
      ...Array.from({ length: 15 }, (_, i) => makePendingCard(i + 15, true))
    ]
    const doneCards = Array.from({ length: 120 }, (_, i) => ({
      ...makePendingCard(i + 100, false),
      id: `done-${i}`,
      bucket: 'done' as const,
      attention: 'acked' as const,
      reviewReadState: undefined,
      readAt: null,
      replyPreview: '已完成摘要'.repeat(30),
      completedAt: T0 - i * 1000
    }))

    const snap = {
      cards: [...pendingCards, ...doneCards],
      archivedCards: doneCards.slice(0, 20),
      turnHistoryCards: [],
      workspaces: [{ name: 'ws-1', repo: 'repo-1', reviewCount: 30, reviewUnreadCount: 15, reviewReadCount: 15, workingCount: 0, snoozedCount: 0 }],
      focusedWorkspace: null,
      settings: {
        workspaceScope: 'all',
        defaultDensity: 'compact',
        defaultSnoozeMode: 'until_new_reply',
        showLastReply: true,
        notifyOnReviewReady: true,
        hiddenWorkspaces: []
      },
      counts: {
        review: 30,
        reviewUnread: 15,
        reviewRead: 15,
        needsDecision: 0,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 120,
        turnHistory: 0,
        archived: 20
      },
      revision: 1,
      refreshedAt: T0,
      error: null
    } as unknown as BoardSnapshot

    const fitted = fitBoardViewCacheForStorage(snap, 220 * KIB)
    const bytes = measureJsonBytes(fitted)
    assert.ok(bytes <= 220 * KIB, `fitted IPC snapshot must stay <= 220 KiB (got ${bytes} bytes)`)
    const survivingPending = fitted.cards.filter((c) => c.bucket === 'review')
    assert.equal(survivingPending.length, 30, 'all unread and read-pending cards must survive wire fit')
    assert.equal(fitted.counts.review, 30)
    assert.equal(fitted.counts.reviewUnread, 15)
    assert.equal(fitted.counts.reviewRead, 15)
  })
})
