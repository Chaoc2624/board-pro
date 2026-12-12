import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ReviewCard, WorklogEntry } from './protocol'
import {
  fitReviewStoreForStorage,
  fitReviewStoreForStorageWithReport,
  normalizeStore,
  toSparseStoredRecord,
  type PersistedReviewStore,
  type StoredSessionRecord
} from './state'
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

/** Full-fidelity record shaped exactly like the real 0.6.13 `triage-store-v2` records. */
function realRecord(i: number, bucket: StoredSessionRecord['bucket'], extra: Partial<StoredSessionRecord> = {}): StoredSessionRecord {
  const updatedAt = T0 + i * 60_000
  return {
    id: `b084f1b1-6514-4263-98ab-${String(i).padStart(12, '0')}`,
    bucket,
    lastRawState: bucket === 'working' ? 'working' : 'done',
    lastUpdatedAt: updatedAt,
    lastReplyHash: `200:r${i.toString(36)}`,
    workingSinceAt: bucket === 'working' ? updatedAt : null,
    reviewSinceAt: bucket === 'review' ? updatedAt : null,
    completedAt: bucket === 'done' ? updatedAt : null,
    archivedAt: null,
    ackCursor: {
      replyHash: `200:r${i.toString(36)}`,
      rawReplyHash: `200:r${i.toString(36)}`,
      turnAt: updatedAt,
      promptHash: `200:p${i.toString(36)}`
    },
    ackedInterruptionSig: null,
    snooze:
      bucket === 'snoozed'
        ? {
            mode: 'until_new_reply',
            snoozedAt: updatedAt,
            untilAt: null,
            baselineReplyHash: `200:r${i.toString(36)}`,
            baselineRawReplyHash: null,
            baselineTurnAt: updatedAt
          }
        : null,
    completedTurnAt: updatedAt,
    completedReplyHash: `200:r${i.toString(36)}`,
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    lastPromptHash: `200:p${i.toString(36)}`,
    lastHumanPromptAt: null,
    pendingHumanTurn: false,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    title: `你是一个只读架构调研 Worker（第 ${i} 号），为高级工程师撰写代码库摸底报告，用于后续把「爆款」能力迁移到新项目...`,
    lastSeenAt: updatedAt + 1000,
    ...extra
  }
}

/** > 300 KiB store: 420 done (every 10th archived) + review/working/snoozed active records. */
function bigStore(): PersistedReviewStore {
  const records: Record<string, StoredSessionRecord> = {}
  let i = 0
  for (; i < 420; i += 1) {
    const rec = realRecord(i, 'done', i % 10 === 0 ? { archivedAt: T0 + i * 60_000 + 5 } : {})
    records[rec.id] = rec
  }
  for (const bucket of ['review', 'review', 'review', 'working', 'working', 'snoozed'] as const) {
    const rec = realRecord(i, bucket, bucket === 'review' ? { pendingHumanTurn: true, lastHumanPromptAt: T0 } : {})
    records[rec.id] = rec
    i += 1
  }
  return { version: 2, bootstrapped: true, records }
}

describe('storage byte budget guard (v0.6.14 fix for `value exceeds 262144 bytes`)', () => {
  test('measures exact UTF-8 bytes of the JSON encoding, including multi-byte CJK and emoji', () => {
    assert.equal(measureJsonBytes('中文'), 8) // `"中文"`: 2 quotes + 2 × 3 bytes
    assert.equal(measureJsonBytes('😀'), 6) // 2 quotes + one 4-byte code point
    assert.equal(measureJsonBytes({ a: 'é' }), 10) // `{"a":"é"}`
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

  test('sparse encoding is lossless under normalizeStore and roughly halves real records', () => {
    const store = bigStore()
    const sparse: PersistedReviewStore = {
      ...store,
      records: Object.fromEntries(Object.entries(store.records).map(([id, r]) => [id, toSparseStoredRecord(r)]))
    }
    assert.deepEqual(normalizeStore(sparse), normalizeStore(store))
    assert.ok(measureJsonBytes(sparse) < measureJsonBytes(store) * 0.6)
  })

  test('fits a > 300 KiB real-shaped store under 200 KiB, protecting every active record and archive mark', () => {
    const store = bigStore()
    const frozen = JSON.stringify(store)
    const original = measureJsonBytes(store)
    assert.ok(original > 300 * KIB, `fixture must exceed 300 KiB, got ${original}`)

    const { store: fitted, report } = fitReviewStoreForStorageWithReport(store, STORAGE_SAFE_BUDGET_BYTES)
    assert.equal(JSON.stringify(store), frozen, 'input must not be mutated')
    assert.equal(report.originalBytes, original)
    assert.equal(report.finalBytes, measureJsonBytes(fitted))
    assert.ok(report.finalBytes <= STORAGE_SAFE_BUDGET_BYTES, `final ${report.finalBytes}`)
    assert.ok(report.withinBudget)

    const before = normalizeStore(store)
    const after = normalizeStore(fitted)
    for (const [id, rec] of Object.entries(before.records)) {
      if (rec.bucket !== 'done') assert.deepEqual(after.records[id], rec, `active record ${id} must be kept byte-for-byte`)
    }
    // Retained done records keep their ack anchor (no resurrection) and their archive mark.
    for (const [id, rec] of Object.entries(after.records)) {
      if (rec.bucket !== 'done') continue
      assert.ok(rec.ackCursor?.replyHash, `done ${id} keeps ackCursor`)
      assert.equal(rec.archivedAt ?? null, before.records[id].archivedAt ?? null)
    }
    assert.equal(after.bootstrapped, true)
    // Deterministic: same input -> identical output.
    assert.equal(JSON.stringify(fitReviewStoreForStorage(store)), JSON.stringify(fitted))
  })

  test('drops only the OLDEST non-archived done records, after compaction, and only as much as needed', () => {
    const store = bigStore()
    const { store: fitted, report } = fitReviewStoreForStorageWithReport(store, 60 * KIB)
    assert.ok(report.finalBytes <= 60 * KIB)
    assert.ok(report.compactedDone > 0)
    assert.ok(report.droppedDone > 0)
    assert.equal(report.droppedArchivedDone, 0, 'archived done records outlive plain done records')
    const keptDone = Object.values(store.records).filter((r) => r.bucket === 'done' && fitted.records[r.id])
    const droppedDone = Object.values(store.records).filter((r) => r.bucket === 'done' && !fitted.records[r.id])
    assert.ok(droppedDone.every((r) => !r.archivedAt))
    const newestDropped = Math.max(...droppedDone.map((r) => r.lastUpdatedAt))
    const oldestKeptPlain = Math.min(...keptDone.filter((r) => !r.archivedAt).map((r) => r.lastUpdatedAt))
    assert.ok(newestDropped < oldestKeptPlain, 'eviction must be oldest-first')
    // One more record kept would have fit under the budget? No: the loop stops as soon as it fits.
    assert.ok(report.finalBytes > 60 * KIB - 2 * KIB, 'trimming must stop right after reaching the budget')
  })

  test('a store that fits after lossless encoding takes no lossy tier', () => {
    const store = bigStore()
    const { report } = fitReviewStoreForStorageWithReport(store, 250 * KIB)
    assert.ok(report.sparseBytes <= 250 * KIB)
    assert.equal(report.compactedDone + report.droppedDone + report.droppedArchivedDone + report.trimmedActiveTitles, 0)
  })

  test('active-only oversize store never drops review/working/snoozed records (titles are shortened instead)', () => {
    const records: Record<string, StoredSessionRecord> = {}
    for (let i = 0; i < 30; i += 1) {
      const rec = realRecord(i, i % 3 === 0 ? 'review' : i % 3 === 1 ? 'working' : 'snoozed', {
        title: '超长标题'.repeat(400)
      })
      records[rec.id] = rec
    }
    const store: PersistedReviewStore = { version: 2, bootstrapped: true, records }
    const { store: fitted, report } = fitReviewStoreForStorageWithReport(store, 20 * KIB)
    assert.equal(Object.keys(fitted.records).length, 30)
    assert.ok(report.trimmedActiveTitles > 0)
    assert.ok(report.finalBytes <= 20 * KIB)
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
    // Small stores are returned untouched (same reference => zero cost).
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

  test('view cache fit drops archivedCards, then done cards from the end, keeping review cards', () => {
    const card = (i: number, bucket: ReviewCard['bucket']): ReviewCard =>
      ({ id: `c${i}`, bucket, title: '卡片', replyPreview: '回复预览'.repeat(300) }) as unknown as ReviewCard
    const cards = [card(0, 'review'), card(1, 'review'), ...Array.from({ length: 60 }, (_, i) => card(i + 2, 'done'))]
    const snap = { cards, archivedCards: cards.slice(2, 20), counts: {} } as unknown as BoardSnapshot
    const fitted = fitBoardViewCacheForStorage(snap, 60 * KIB)
    assert.ok(measureJsonBytes(fitted) <= 60 * KIB)
    assert.deepEqual(fitted.archivedCards, [])
    assert.equal(fitted.cards[0].id, 'c0')
    assert.equal(fitted.cards[1].id, 'c1')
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

  test('fits an oversized review store before writing, so the host limit is never hit', async () => {
    const storage = makeStorage((bytes) => (bytes > STORAGE_HARD_LIMIT_BYTES ? 'value exceeds 262144 bytes' : null))
    const warns: string[] = []
    const res = await safeStorageSet(storage, 'triage-store-v2', bigStore(), {
      fit: fitReviewStoreForStorage,
      warn: (m) => warns.push(m)
    })
    assert.equal(res.ok, true)
    assert.equal(res.retried, false)
    assert.ok(res.originalBytes > 300 * KIB)
    assert.ok(res.writtenBytes <= STORAGE_SAFE_BUDGET_BYTES)
    assert.equal(storage.writes.length, 1)
    // Routine fits repeat on every write (the in-memory store stays complete): log once per key only.
    const again = await safeStorageSet(storage, 'triage-store-v2', bigStore(), {
      fit: fitReviewStoreForStorage,
      warn: (m) => warns.push(m)
    })
    assert.equal(again.ok, true)
    assert.equal(warns.filter((w) => w.includes('triage-store-v2: fitted')).length, 1)
  })

  test('a `value exceeds 262144 bytes` rejection triggers one aggressive retry that succeeds', async () => {
    // Simulate a host that measures more strictly than we do: anything above 150 KiB is refused.
    const storage = makeStorage((bytes) => (bytes > 150 * KIB ? 'value exceeds 262144 bytes' : null))
    const warns: string[] = []
    const res = await safeStorageSet(storage, 'triage-store-v2', bigStore(), {
      fit: fitReviewStoreForStorage,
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
})
