import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import {
  computeDoneAuthoritativeCounts,
  DONE_PAGE_DEFAULT_LIMIT,
  DONE_PAGE_MAX_LIMIT,
  queryDonePage
} from './donePagination'
import { STORAGE_V3_LEDGER_KEY, STORAGE_V3_TURNS_KEY, type HistoricalTurn, type UserIntentLedger } from './domain/index'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type {
  BoardQueryDoneInput,
  BoardQueryDoneResult,
  BoardSnapshot,
  LiveSession,
  ReviewCard,
  TurnHistoryCard
} from './protocol'
import { normalizeReplyHash } from './state'
import {
  DONE_PAGE_SAFE_BUDGET_BYTES,
  fitBoardViewCacheForStorage,
  measureJsonBytes,
  PANEL_MESSAGE_SAFE_BUDGET_BYTES
} from './storageBudget'
import { createUtteranceIndexStore } from './utteranceIndex'
import * as workerModule from './worker'

const DAY_MS = 24 * 3600 * 1000
// 2026-12-20 02:00:00+08:00
const BASE_TS = Date.UTC(2026, 11, 19, 18, 0, 0)

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setUtteranceFallbackPathForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
  workerModule.__setSidebarRestoreDelayForTests(null)
  workerModule.__setCatalogWarmupDelayForTests(null)
})

function makeDoneCard(idx: number, overrides: Partial<ReviewCard> = {}): ReviewCard {
  // Spread across 12-03 .. 12-20 (idx 0 is newest 12-20, idx 221 is oldest 12-03).
  const ts = BASE_TS - idx * Math.floor((17 * DAY_MS) / 222)
  const day = new Date(ts).toISOString().slice(5, 10)
  return {
    id: `chat:done-${String(idx).padStart(3, '0')}`,
    cardType: 'session',
    kind: 'chat',
    agent: idx % 2 === 0 ? 'claude' : 'codex',
    rawState: 'done',
    bucket: 'done',
    liveness: 'idle',
    health: { kind: 'ok' },
    attention: 'acked',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: `wt-${idx % 4}`,
    workspace: idx % 3 === 0 ? 'AtlasBot' : idx % 3 === 1 ? 'board-pro' : 'infra-core',
    repo: 'demo-repo',
    paneKey: `pane-${idx}`,
    title: `[${day}] Completed task #${idx}${idx === 190 ? ' — 历史关键字-量子缓存排查' : ''}`,
    promptPreview: `请处理第 ${idx} 号任务，检查日志与状态机上下文。`.repeat(3),
    replyPreview: `已完成第 ${idx} 号任务的处理与验证，所有回归测试通过。`.repeat(6),
    taskSteps: [
      { title: '分析根因', status: 'done' },
      { title: '补齐测试', status: 'done' }
    ],
    updatedAt: ts,
    reviewSinceAt: null,
    completedAt: ts,
    archivedAt: null,
    ...overrides
  }
}

function makeTurnHistoryCard(idx: number, overrides: Partial<TurnHistoryCard> = {}): TurnHistoryCard {
  const ts = BASE_TS - idx * Math.floor((17 * DAY_MS) / 200) - 30_000
  const day = new Date(ts).toISOString().slice(5, 10)
  return {
    cardType: 'turn_history',
    id: `turn:chat:multi-${idx}:fp-${idx}`,
    turn: {
      id: `turn:chat:multi-${idx}:fp-${idx}`,
      sessionId: `chat:multi-${idx}`,
      turnFingerprint: `fp-${idx}`,
      title: `[${day}] Past turn #${idx}${idx === 175 ? ' — 旧回合专属锚点-霓虹灯' : ''}`,
      prompt: `历史轮次提问 #${idx}：检查历史性能曲线`.repeat(4),
      reply: `历史轮次结论 #${idx}：确认旧回合落盘与索引无丢数`.repeat(6),
      replyHash: `h-${idx}`,
      completedAt: ts,
      archivedAt: null,
      workspace: idx % 2 === 0 ? 'AtlasBot' : 'board-pro',
      ...(idx % 2 === 0 ? { botName: 'AtlasBot', isBotChat: true } : {}),
      agent: 'antigravity'
    },
    sourceSessionLiveness: 'idle',
    sourceSessionRunning: false,
    ...overrides
  }
}

function buildLargeFullSnapshot(): BoardSnapshot {
  const doneCards = Array.from({ length: 222 }, (_, i) => makeDoneCard(i))
  const turnHistoryCards = Array.from({ length: 200 }, (_, i) =>
    makeTurnHistoryCard(i, i < 5 ? { sourceSessionRunning: true, sourceSessionLiveness: 'running_self' } : {})
  )
  const archivedCards = Array.from({ length: 18 }, (_, i) =>
    makeDoneCard(500 + i, {
      id: `chat:arch-${String(i).padStart(2, '0')}`,
      title: `Archived legacy task #${i}${i === 14 ? ' — 归档专属词-星云' : ''}`,
      archivedAt: BASE_TS - (i + 1) * DAY_MS,
      attention: 'archived'
    })
  )
  const reviewCard = makeDoneCard(999, {
    id: 'chat:review-live',
    bucket: 'review',
    attention: 'unread',
    reviewReadState: 'unread',
    completedAt: null,
    reviewSinceAt: BASE_TS
  })
  const counts = computeDoneAuthoritativeCounts([reviewCard, ...doneCards], turnHistoryCards, archivedCards)
  return {
    cards: [reviewCard, ...doneCards],
    archivedCards,
    turnHistoryCards,
    workspaces: [
      { name: 'AtlasBot', repo: 'Bots', reviewCount: 1, workingCount: 0, snoozedCount: 0 },
      { name: 'board-pro', repo: 'board-pro', reviewCount: 0, workingCount: 0, snoozedCount: 0 },
      { name: 'infra-core', repo: 'infra-core', reviewCount: 0, workingCount: 0, snoozedCount: 0 }
    ],
    focusedWorkspace: null,
    focusedSessionId: null,
    settings: {
      language: 'zh',
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: 1,
      reviewUnread: 1,
      reviewRead: 0,
      needsDecision: 0,
      working: 0,
      workingRoots: 0,
      workingSubtasks: 0,
      workingTotal: 0,
      snoozed: 0,
      done: counts.done,
      doneAll: counts.all,
      turnHistory: counts.turnHistory,
      archived: counts.archived
    },
    revision: 42,
    refreshedAt: BASE_TS,
    error: null
  }
}

describe('donePagination — pure backend pagination, full search, and byte-budget guard', () => {
  test('222 done + 200 turnHistory + 18 archived: primary wire snapshot stays <= 220 KiB with authoritative counts while queryDonePage paginates 100% cleanly', () => {
    const full = buildLargeFullSnapshot()
    assert.ok(measureJsonBytes(full) > PANEL_MESSAGE_SAFE_BUDGET_BYTES, 'full snapshot fixture must exceed 220 KiB')

    const wire = fitBoardViewCacheForStorage(full, PANEL_MESSAGE_SAFE_BUDGET_BYTES)
    assert.ok(measureJsonBytes(wire) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES, 'wire snapshot must stay <= 220 KiB')
    assert.equal(wire.archivedCards?.length, 0, 'wire snapshot drops archivedCards under budget')
    assert.equal(wire.counts.done, 222, 'wire snapshot keeps authoritative done=222')
    assert.equal(wire.counts.turnHistory, 200, 'wire snapshot keeps authoritative turnHistory=200')
    assert.equal(wire.counts.archived, 18, 'wire snapshot keeps authoritative archived=18')
    // 5 running-source turns are excluded from Done -> All
    assert.equal(wire.counts.doneAll, 222 + 195, 'wire snapshot keeps authoritative deduplicated doneAll=417')

    // Walk every single sub-view page-by-page from the full snapshot and confirm 0 duplicates and 0 omissions.
    const walkAll = (subView: BoardQueryDoneInput['subView'], limit?: number): { ids: string[]; pages: number } => {
      const ids: string[] = []
      let offset = 0
      let pages = 0
      while (true) {
        const res = queryDonePage(full, { subView, offset, ...(limit ? { limit } : {}) })
        pages += 1
        assert.ok(
          measureJsonBytes(res) <= DONE_PAGE_SAFE_BUDGET_BYTES,
          `${subView} page ${pages} must stay <= ${DONE_PAGE_SAFE_BUDGET_BYTES} bytes`
        )
        assert.ok(res.limit >= 1 && res.limit <= DONE_PAGE_MAX_LIMIT)
        for (const item of res.items) ids.push(item.id)
        if (!res.hasMore) {
          assert.equal(res.nextOffset, res.total)
          break
        }
        assert.ok(res.nextOffset > offset, 'nextOffset must advance monotonically')
        offset = res.nextOffset
      }
      assert.equal(new Set(ids).size, ids.length, `${subView} pagination must produce 0 duplicates`)
      return { ids, pages }
    }

    const doneWalk = walkAll('done')
    assert.equal(doneWalk.ids.length, 222)
    assert.equal(doneWalk.ids[0], 'chat:done-000')
    assert.equal(doneWalk.ids[221], 'chat:done-221', 'must reach oldest 12-03 record')

    const turnWalk = walkAll('turn_history')
    assert.equal(turnWalk.ids.length, 200)
    assert.equal(turnWalk.ids[199], 'turn:chat:multi-199:fp-199')

    const archivedWalk = walkAll('archived')
    assert.equal(archivedWalk.ids.length, 18, 'archived sub-view must load all 18 items even though primary snapshot dropped them')
    assert.equal(archivedWalk.ids[0], 'chat:arch-00')
    assert.equal(archivedWalk.ids[17], 'chat:arch-17')

    // Requesting limit > 80 is strictly clamped to 80
    const clamped = queryDonePage(full, { subView: 'all', offset: 0, limit: 500 })
    assert.equal(clamped.limit, DONE_PAGE_MAX_LIMIT)
    assert.equal(clamped.items.length, DONE_PAGE_MAX_LIMIT)
    assert.equal(clamped.total, 417)
    assert.equal(clamped.hasMore, true)

    const allWalk = walkAll('all', DONE_PAGE_DEFAULT_LIMIT)
    assert.equal(allWalk.ids.length, 417)
  })

  test('full-snapshot search hits deep historical done/turn/archived records and utterance matches with highlights', () => {
    const full = buildLargeFullSnapshot()
    const utteranceIdx = createUtteranceIndexStore()
    utteranceIdx.recordLivePrompt(
      'chat:done-210',
      '帮我排查 12 月初那次极光网关超时问题',
      BASE_TS - 16 * DAY_MS
    )

    // 1. Deep done title keyword (idx 190, far beyond first-packet 40-card window)
    const hitDone = queryDonePage(full, { subView: 'done', offset: 0, searchQuery: '量子缓存排查' })
    assert.equal(hitDone.total, 1)
    assert.equal(hitDone.items[0]?.id, 'chat:done-190')
    assert.equal(hitDone.counts.done, 1)
    assert.equal(hitDone.counts.all, 1)
    assert.equal(hitDone.globalCounts.done, 222)
    assert.ok(hitDone.searchHits?.['chat:done-190']?.titleHighlights?.length)

    // 2. Deep utterance match on card #210
    const hitUtterance = queryDonePage(
      full,
      { subView: 'all', offset: 0, searchQuery: '极光网关超时' },
      { utteranceIndex: utteranceIdx }
    )
    assert.equal(hitUtterance.total, 1)
    assert.equal(hitUtterance.items[0]?.id, 'chat:done-210')
    assert.equal(hitUtterance.searchHits?.['chat:done-210']?.primarySource, 'utterance')
    assert.ok(hitUtterance.searchHits?.['chat:done-210']?.bestUtterance?.text.includes('极光网关超时'))

    // 3. Deep past turn match (idx 175)
    const hitTurn = queryDonePage(full, { subView: 'turn_history', offset: 0, searchQuery: '霓虹灯' })
    assert.equal(hitTurn.total, 1)
    assert.equal(hitTurn.items[0]?.id, 'turn:chat:multi-175:fp-175')
    assert.equal(hitTurn.counts.turnHistory, 1)
    assert.equal(hitTurn.counts.all, 1)

    // 4. Deep archived card match (idx 14)
    const hitArch = queryDonePage(full, { subView: 'archived', offset: 0, searchQuery: '星云' })
    assert.equal(hitArch.total, 1)
    assert.equal(hitArch.items[0]?.id, 'chat:arch-14')
    assert.equal(hitArch.counts.archived, 1)
    assert.equal(hitArch.counts.done, 0)

    // 5. Workspace filter
    const wsFiltered = queryDonePage(full, { subView: 'done', offset: 0, limit: 80, workspaceFilter: 'infra-core' })
    assert.ok(wsFiltered.total > 0 && wsFiltered.total < 222)
    assert.ok(
      wsFiltered.items.every((it) => it.kind === 'done' && it.card.workspace === 'infra-core'),
      'workspace filter must strictly isolate matching workspace cards'
    )
  })

  test('per-page byte-budget guard shrinks oversized pages cleanly without dropping or duplicating items across nextOffset', () => {
    const hugeCards = Array.from({ length: 60 }, (_, i) =>
      makeDoneCard(i, {
        title: `超大载荷任务 #${i} — ${'测试标题内容'.repeat(30)}`,
        promptPreview: '提示词内容'.repeat(100),
        replyPreview: '回复正文内容'.repeat(200)
      })
    )
    const snap: BoardSnapshot = {
      ...buildLargeFullSnapshot(),
      cards: hugeCards,
      archivedCards: [],
      turnHistoryCards: [],
      counts: {
        ...buildLargeFullSnapshot().counts,
        review: 0,
        done: hugeCards.length,
        doneAll: hugeCards.length,
        turnHistory: 0,
        archived: 0
      }
    }

    // Use a tight 24 KiB page budget to force dynamic tail shrinking across multiple pages.
    const TIGHT_BUDGET = 24 * 1024
    const collected: string[] = []
    let offset = 0
    while (offset < hugeCards.length) {
      const page = queryDonePage(snap, { subView: 'done', offset, limit: 50 }, { maxPageBytes: TIGHT_BUDGET })
      assert.ok(measureJsonBytes(page) <= TIGHT_BUDGET, `page at offset ${offset} exceeded tight budget`)
      assert.ok(page.items.length >= 1)
      assert.ok(page.items.length < 50 || page.nextOffset === hugeCards.length)
      for (const item of page.items) collected.push(item.id)
      offset = page.nextOffset
      if (!page.hasMore) break
    }
    assert.equal(collected.length, hugeCards.length)
    assert.equal(new Set(collected).size, hugeCards.length)
  })
})

describe('worker E2E — board.queryDone RPC + 220 KiB guard across mutations on old paged cards', () => {
  test('worker serves 220+ done sessions & archived cards via board.queryDone, supports deep search, open, archive/unarchive/reopen while every IPC payload stays <= 220 KiB', async () => {
    const totalDone = 225
    const sessions: LiveSession[] = []
    const sessionIntents: UserIntentLedger['sessionIntents'] = {}

    for (let i = 0; i < totalDone; i += 1) {
      const id = `chat:w-done-${String(i).padStart(3, '0')}`
      const ts = BASE_TS - i * Math.floor((17 * DAY_MS) / totalDone)
      const reply = `Worker 历史完成会话 #${i}：${'详尽回复正文内容用于撑大单包体积触发220KiB裁剪。'.repeat(16)}`
      const title = i === 205 ? '12-04 远古深海排障任务' : `完成会话 #${i} — ${'标题上下文'.repeat(6)}`
      sessions.push({
        id,
        kind: 'chat',
        agent: i % 2 === 0 ? 'claude' : 'codex',
        rawState: 'done',
        worktreeId: `wt-${i % 3}`,
        workspace: i % 3 === 0 ? 'ws-alpha' : 'ws-beta',
        repo: 'demo-repo',
        paneKey: `pane-${i}`,
        title,
        prompt: `执行历史任务 #${i}`,
        lastAssistantMessage: reply,
        updatedAt: ts
      })
      const isArchived = i >= 215 // 10 archived sessions, 215 pure done sessions
      sessionIntents[id] = {
        id,
        ackCursor: {
          replyHash: normalizeReplyHash(reply),
          rawReplyHash: normalizeReplyHash(reply),
          turnAt: ts
        },
        lastSeenAt: ts,
        ...(isArchived ? { archivedAt: ts + 1000 } : {})
      }
    }

    const turns: HistoricalTurn[] = Array.from({ length: 120 }, (_, i) => ({
      id: `turn:chat:w-done-000:fp-${String(i).padStart(3, '0')}`,
      sessionId: 'chat:w-done-000',
      turnFingerprint: `fp-${String(i).padStart(3, '0')}`,
      title: i === 110 ? '12-05 历史旧回合深搜目标' : `历史旧回合 #${i}`,
      prompt: `历史回合提问 #${i}`.repeat(8),
      reply: `历史回合回答 #${i}`.repeat(16),
      replyHash: `th-${i}`,
      completedAt: BASE_TS - i * 3_600_000,
      archivedAt: null,
      workspace: 'ws-alpha',
      agent: 'claude'
    }))

    const focusedIds: string[] = []
    const focusedTabs: string[] = []
    const cli: OrcaCliAdapter = {
      async listSessionsWithMeta() {
        const nowMs = Date.now()
        const list = [...sessions]
        return {
          sessions: list,
          partialSnapshot: false,
          capturedAt: nowMs,
          facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
        }
      },
      async listNeedsYouItems() {
        return []
      },
      async answerNeedsYouItem() {
        return { ok: true }
      },
      async focusSession(s) {
        focusedIds.push(s.id)
        return { ok: true, message: 'focused' }
      },
      async focusBotChat(_bot, sid) {
        focusedIds.push(sid)
        return { ok: true }
      },
      async focusNativeChatTab(title) {
        focusedTabs.push(title)
        return { ok: true, via: 'tab' }
      },
      async sendReply() {
        return { ok: true }
      },
      async readLatestReply(id) {
        const hit = sessions.find((s) => s.id === id)
        return { ok: true, text: hit?.lastAssistantMessage ?? '' }
      }
    }

    workerModule.__setCliAdapterForTests(cli)
    const initialStorage: Record<string, unknown> = {
      [STORAGE_V3_LEDGER_KEY]: {
        version: 3,
        bootstrapped: true,
        sessionIntents,
        decisionIntents: {}
      } satisfies UserIntentLedger,
      [STORAGE_V3_TURNS_KEY]: {
        version: 3,
        turns
      }
    }
    const host = mockHost({
      storage: initialStorage as Record<string, JsonValue>,
      results: {
        'workspace.readContext': { workspaceId: 'wt-0', branch: '', displayName: 'ws-alpha', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'wt-0', kind: 'folder', name: 'ws-alpha', project: 'demo-repo', path: '/tmp/ws-alpha', branch: null, hostId: 'local' },
            { id: 'wt-1', kind: 'folder', name: 'ws-beta', project: 'demo-repo', path: '/tmp/ws-beta', branch: null, hostId: 'local' },
            { id: 'wt-2', kind: 'folder', name: 'ws-beta', project: 'demo-repo', path: '/tmp/ws-beta-2', branch: null, hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    try {
      // 1. Primary board.get MUST stay <= 220 KiB yet expose authoritative real totals.
      const primary = await worker.request('board.get', { refresh: true })
      assert.ok(measureJsonBytes(primary) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES, 'board.get must stay <= 220 KiB')
      assert.equal(primary.counts.done, 215, 'authoritative done count must be 215')
      assert.equal(primary.counts.archived, 10, 'authoritative archived count must be 10')
      assert.equal(primary.counts.turnHistory, 120, 'authoritative turnHistory count must be 120')
      assert.equal(primary.counts.doneAll, 335, 'authoritative doneAll count must be 335')
      assert.ok(
        primary.cards.filter((c) => c.bucket === 'done').length < 215,
        'fixture must actually trigger 220 KiB trimming on primary packet'
      )
      assert.equal(primary.archivedCards?.length, 0, 'archivedCards must be dropped on primary wire packet')

      // 2. Paginate through all 215 done sessions via board.queryDone -> reaches #205 & #214
      const pagedDoneIds: string[] = []
      let offset = 0
      while (true) {
        const page = await worker.request('board.queryDone', {
          subView: 'done',
          offset,
          limit: 50
        })
        assert.ok(measureJsonBytes(page) <= DONE_PAGE_SAFE_BUDGET_BYTES)
        for (const it of page.items) pagedDoneIds.push(it.id)
        if (!page.hasMore) break
        offset = page.nextOffset
      }
      assert.equal(pagedDoneIds.length, 215)
      assert.ok(pagedDoneIds.includes('chat:w-done-205'))
      assert.ok(pagedDoneIds.includes('chat:w-done-214'))

      // 3. Query archived sub-view directly -> recovers all 10 archived sessions!
      const archivedPage = await worker.request('board.queryDone', {
        subView: 'archived',
        offset: 0,
        limit: 50
      })
      assert.equal(archivedPage.total, 10)
      assert.equal(archivedPage.items.length, 10)
      assert.equal(archivedPage.items[0]?.id, 'chat:w-done-215')

      // 4. Full search hits deep old done card (#205) and deep old turn (#110)
      const searchDone = await worker.request('board.queryDone', {
        subView: 'all',
        offset: 0,
        searchQuery: '远古深海排障'
      })
      assert.equal(searchDone.total, 1)
      assert.equal(searchDone.items[0]?.id, 'chat:w-done-205')

      const searchTurn = await worker.request('board.queryDone', {
        subView: 'turn_history',
        offset: 0,
        searchQuery: '旧回合深搜目标'
      })
      assert.equal(searchTurn.total, 1)
      assert.equal(searchTurn.items[0]?.id, 'turn:chat:w-done-000:fp-110')

      // 5. Interactions on deep paged cards (#205 and archived #215) succeed AND returned snapshots stay <= 220 KiB!
      const openOld = await worker.request('card.open', { id: 'chat:w-done-205' })
      assert.equal(openOld.ok, true)
      assert.ok(
        focusedIds.includes('chat:w-done-205') || focusedTabs.includes('12-04 远古深海排障任务'),
        'card.open on deep paged card must focus its session or native chat tab'
      )
      if (openOld.snapshot) {
        assert.ok(measureJsonBytes(openOld.snapshot) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES)
      }

      const archiveOld = await worker.request('card.archive', { id: 'chat:w-done-205' })
      assert.equal(archiveOld.ok, true)
      assert.equal(archiveOld.snapshot?.counts.done, 214)
      assert.equal(archiveOld.snapshot?.counts.archived, 11)
      assert.ok(measureJsonBytes(archiveOld.snapshot) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES)

      const unarchiveOld = await worker.request('card.unarchive', { id: 'chat:w-done-205' })
      assert.equal(unarchiveOld.ok, true)
      assert.equal(unarchiveOld.snapshot?.counts.done, 215)
      assert.equal(unarchiveOld.snapshot?.counts.archived, 10)
      assert.ok(measureJsonBytes(unarchiveOld.snapshot) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES)

      const reopenOld = await worker.request('card.reopen', { id: 'chat:w-done-205' })
      assert.equal(reopenOld.ok, true)
      assert.equal(reopenOld.snapshot?.counts.review, 1)
      assert.equal(reopenOld.snapshot?.counts.done, 214)
      assert.ok(measureJsonBytes(reopenOld.snapshot) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES)
    } finally {
      await worker.deactivate()
    }
  })
})
