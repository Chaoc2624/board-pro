import { assert, describe, test } from 'orca/testing'
import { computeDoneAuthoritativeCounts, queryDonePage } from '../donePagination'
import type { BoardSnapshot, ReviewCard, TurnHistoryCard } from '../protocol'
import {
  computeUnfilteredContiguousOffset,
  createDonePaginationStore,
  renderDonePaginationFooter,
  shouldTriggerDoneInfiniteScroll
} from './donePaginationState'
import { applyOptimisticBoardMutation } from './optimisticState'

const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli)\.[a-zA-Z0-9_.]+\b/

const T0 = Date.UTC(2026, 11, 19, 18, 0, 0)
const HOUR = 3_600_000

function makeCard(id: string, ts: number, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id,
    cardType: 'session',
    kind: 'chat',
    agent: 'claude',
    rawState: 'done',
    bucket: 'done',
    attention: 'acked',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'board-pro',
    repo: 'board-pro',
    paneKey: `pane-${id}`,
    title: `Title ${id}`,
    replyPreview: `Reply ${id}`,
    updatedAt: ts,
    reviewSinceAt: null,
    completedAt: ts,
    archivedAt: null,
    ...overrides
  }
}

function makeTurn(id: string, ts: number, overrides: Partial<TurnHistoryCard> = {}): TurnHistoryCard {
  return {
    cardType: 'turn_history',
    id,
    turn: {
      id,
      sessionId: `chat:src-${id}`,
      turnFingerprint: `fp-${id}`,
      title: `Turn ${id}`,
      prompt: `Prompt ${id}`,
      reply: `Reply ${id}`,
      replyHash: `h-${id}`,
      completedAt: ts,
      archivedAt: null,
      workspace: 'board-pro',
      agent: 'codex'
    },
    sourceSessionLiveness: 'idle',
    sourceSessionRunning: false,
    ...overrides
  }
}

function makeBoard(opts: {
  doneCards: ReviewCard[]
  turns: TurnHistoryCard[]
  archivedCards?: ReviewCard[]
  countsOverride?: Partial<BoardSnapshot['counts']>
  revision?: number
}): BoardSnapshot {
  const archived = opts.archivedCards ?? []
  const c = computeDoneAuthoritativeCounts(opts.doneCards, opts.turns, archived)
  return {
    cards: opts.doneCards,
    archivedCards: archived,
    turnHistoryCards: opts.turns,
    workspaces: [{ name: 'board-pro', repo: 'board-pro', reviewCount: 0, workingCount: 0, snoozedCount: 0 }],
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
      review: 0,
      reviewUnread: 0,
      reviewRead: 0,
      needsDecision: 0,
      working: 0,
      workingRoots: 0,
      workingSubtasks: 0,
      workingTotal: 0,
      snoozed: 0,
      done: c.done,
      doneAll: c.all,
      turnHistory: c.turnHistory,
      archived: c.archived,
      ...opts.countsOverride
    },
    revision: opts.revision ?? 1,
    refreshedAt: T0,
    error: null
  }
}

describe('donePaginationState — contiguous merge, push reconciliation, lookup & optimistic counts', () => {
  test('contiguous prefix offset prevents interleaved timeline gaps between clipped done (40) and clipped turns (88)', () => {
    // Full dataset: 100 done cards interleaved with 100 turn cards over 200 hours.
    const fullDone = Array.from({ length: 100 }, (_, i) => makeCard(`d-${i}`, T0 - i * 2 * HOUR))
    const fullTurns = Array.from({ length: 100 }, (_, i) => makeTurn(`turn:s:${i}`, T0 - (i * 2 + 1) * HOUR))
    const fullBoard = makeBoard({ doneCards: fullDone, turns: fullTurns })

    // Simulated 220 KiB primary wire packet: only 40 done cards (down to T0 - 78h) but 88 turns (down to T0 - 175h).
    const clippedBoard = makeBoard({
      doneCards: fullDone.slice(0, 40),
      turns: fullTurns.slice(0, 88),
      countsOverride: { done: 100, turnHistory: 100, doneAll: 200, archived: 0 }
    })

    const store = createDonePaginationStore()
    store.reconcileWithBoardSnapshot(clippedBoard)

    // First-packet contiguous prefix for 'all' must stop strictly above d-39 (cutoff = T0 - 78h),
    // so requesting from that offset fills d-40..d-64 that sit chronologically between turn 39 and turn 87!
    const prefix = computeUnfilteredContiguousOffset(clippedBoard, 'all')
    assert.ok(prefix > 0 && prefix <= 80, `expected contiguous prefix <= 80, got ${prefix}`)

    // Walk remaining pages using store's nextRequestOffset until hasMore === false.
    let guard = 0
    while (guard < 10) {
      guard += 1
      const view = store.resolveDisplayView(clippedBoard, {
        subView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        localFilteredDone: clippedBoard.cards,
        localFilteredTurns: clippedBoard.turnHistoryCards ?? [],
        localFilteredArchived: [],
        pendingMutations: []
      })
      if (!view.hasMore) break
      const page = queryDonePage(fullBoard, { subView: 'all', offset: view.nextRequestOffset, limit: 50 })
      store.applyPageResponse('__all__', '', page)
    }

    const finalView = store.resolveDisplayView(clippedBoard, {
      subView: 'all',
      workspaceFilter: '__all__',
      searchQuery: '',
      localFilteredDone: clippedBoard.cards,
      localFilteredTurns: clippedBoard.turnHistoryCards ?? [],
      localFilteredArchived: [],
      pendingMutations: []
    })
    assert.equal(finalView.items.length, 200, 'all 200 interleaved done + turn items must be present with zero gaps')
    assert.equal(new Set(finalView.items.map((x) => x.id)).size, 200, 'zero duplicate items')
    assert.equal(finalView.hasMore, false)
    // Verify chronological ordering strictly preserved
    for (let i = 1; i < finalView.items.length; i += 1) {
      assert.ok(finalView.items[i - 1].sortTs >= finalView.items[i].sortTs)
    }
  })

  test('board.changed push reconciles cleanly: preserves loaded pages, strips reopened ghost cards, updates titles, and advances nextOffset', () => {
    const fullDone = Array.from({ length: 120 }, (_, i) => makeCard(`d-${i}`, T0 - i * HOUR))
    const fullBoard = makeBoard({ doneCards: fullDone, turns: [], revision: 1 })
    const clippedV1 = makeBoard({
      doneCards: fullDone.slice(0, 40),
      turns: [],
      countsOverride: { done: 120, doneAll: 120, turnHistory: 0, archived: 0 },
      revision: 1
    })

    const store = createDonePaginationStore()
    store.reconcileWithBoardSnapshot(clippedV1)

    // User loads page 2 (items 40..89)
    const p2 = queryDonePage(fullBoard, { subView: 'done', offset: 40, limit: 50 })
    store.applyPageResponse('__all__', '', p2)
    assert.equal(store.findCardById(clippedV1, 'd-75')?.id, 'd-75', 'findCardById must locate paged card d-75')

    // Now a background `board.changed` arrives (revision 2):
    // - 1 brand new done card `d-new` arrives at top
    // - `d-75` (from page 2) was reopened into `review`!
    // - `d-10` title was updated
    const reopenedCard = makeCard('d-75', T0 + 1000, { bucket: 'review', attention: 'unread', completedAt: null })
    const newDone = makeCard('d-new', T0 + 2000)
    const updatedD10 = makeCard('d-10', T0 - 10 * HOUR, { title: 'Updated Title d-10' })
    const clippedV2 = makeBoard({
      doneCards: [reopenedCard, newDone, ...fullDone.slice(0, 10), updatedD10, ...fullDone.slice(11, 39)],
      turns: [],
      countsOverride: { review: 1, done: 120, doneAll: 120, turnHistory: 0, archived: 0 },
      revision: 2
    })
    store.reconcileWithBoardSnapshot(clippedV2)

    const viewAfterPush = store.resolveDisplayView(clippedV2, {
      subView: 'done',
      workspaceFilter: '__all__',
      searchQuery: '',
      localFilteredDone: clippedV2.cards.filter((c) => c.bucket === 'done'),
      localFilteredTurns: [],
      localFilteredArchived: [],
      pendingMutations: []
    })
    assert.ok(viewAfterPush.items.some((x) => x.id === 'd-new'), 'new head done card appears seamlessly')
    assert.ok(viewAfterPush.items.some((x) => x.id === 'd-88'), 'already-loaded page 2 cards survive push without bouncing to page 1')
    assert.equal(viewAfterPush.items.some((x) => x.id === 'd-75'), false, 'reopened card d-75 must not linger as a ghost in Done')
    const d10 = viewAfterPush.items.find((x) => x.id === 'd-10')
    assert.equal(d10?.kind === 'done' ? d10.card.title : '', 'Updated Title d-10')
  })

  test('optimistic complete/archive/reopen preserves authoritative counts (222 -> 223/221) instead of collapsing to clipped 40', () => {
    const clippedDone = Array.from({ length: 40 }, (_, i) => makeCard(`d-${i}`, T0 - i * HOUR))
    const reviewCard = makeCard('r-1', T0 + HOUR, { bucket: 'review', attention: 'unread', completedAt: null })
    const clipped = makeBoard({
      doneCards: [reviewCard, ...clippedDone],
      turns: [],
      countsOverride: { review: 1, reviewUnread: 1, done: 222, doneAll: 340, turnHistory: 118, archived: 15 }
    })

    const afterComplete = applyOptimisticBoardMutation(clipped, { type: 'complete', cardId: 'r-1', at: T0 + 2 * HOUR })
    assert.equal(afterComplete.counts.done, 223, 'done count increments from authoritative 222 -> 223')
    assert.equal(afterComplete.counts.doneAll, 341, 'doneAll increments from authoritative 340 -> 341')
    assert.equal(afterComplete.counts.archived, 15, 'archived count stays authoritative 15 (never collapses to 0)')

    const afterArchive = applyOptimisticBoardMutation(clipped, { type: 'archive', cardId: 'd-0', at: T0 + 2 * HOUR })
    assert.equal(afterArchive.counts.done, 221, 'archiving decrements authoritative 222 -> 221')
    assert.equal(afterArchive.counts.archived, 16, 'archiving increments authoritative 15 -> 16')
    assert.equal(afterArchive.counts.doneAll, 339)

    const afterReopen = applyOptimisticBoardMutation(clipped, { type: 'reopen', cardId: 'd-0', at: T0 + 2 * HOUR })
    assert.equal(afterReopen.counts.done, 221)
    assert.equal(afterReopen.counts.review, 2)
  })

  test('infinite scroll threshold + footer renderer across all 4 states and locales (0 raw i18n keys)', () => {
    assert.equal(
      shouldTriggerDoneInfiniteScroll({ scrollTop: 100, clientHeight: 500, scrollHeight: 1000 }),
      false
    )
    assert.equal(
      shouldTriggerDoneInfiniteScroll({ scrollTop: 200, clientHeight: 500, scrollHeight: 1000 }),
      true,
      '300px <= 320px triggers auto load'
    )

    for (const locale of ['zh', 'en'] as const) {
      const loadingHtml = renderDonePaginationFooter(
        { items: [], total: 222, hasMore: true, loading: true, error: null, loadedPages: 0 },
        locale
      )
      assert.ok(loadingHtml.includes('data-done-footer="loading"'))
      assert.equal(RAW_KEY_PATTERN.test(loadingHtml), false)

      const moreHtml = renderDonePaginationFooter(
        { items: Array(40).fill(null) as never[], total: 222, hasMore: true, loading: false, error: null, loadedPages: 0 },
        locale
      )
      assert.ok(moreHtml.includes('data-action="load-more-done"'))
      assert.ok(moreHtml.includes('182'))
      assert.equal(RAW_KEY_PATTERN.test(moreHtml), false)

      const errHtml = renderDonePaginationFooter(
        { items: Array(40).fill(null) as never[], total: 222, hasMore: true, loading: false, error: 'timeout', loadedPages: 0 },
        locale
      )
      assert.ok(errHtml.includes('data-done-footer="error"'))
      assert.ok(errHtml.includes('data-action="load-more-done"'))
      assert.equal(RAW_KEY_PATTERN.test(errHtml), false)

      const completeHtml = renderDonePaginationFooter(
        { items: Array(222).fill(null) as never[], total: 222, hasMore: false, loading: false, error: null, loadedPages: 4 },
        locale
      )
      assert.ok(completeHtml.includes('data-done-footer="complete"'))
      assert.ok(completeHtml.includes('222'))
      assert.equal(RAW_KEY_PATTERN.test(completeHtml), false)
    }
  })
})
