// Panel-side Done-tab pagination cache, seamless first-packet + paged merge, real-time push
// reconciliation, optimistic mutation projection, and lookup across paged historical items.
import {
  buildDoneUnifiedListShared,
  computeDoneAuthoritativeCounts,
  dedupeTurnHistoryCardsShared,
  DONE_PAGE_DEFAULT_LIMIT,
  filterTurnHistoryCardsShared,
  isTurnHistorySourceRunning
} from '../donePagination'
import { getLocale, t, type Locale } from '../i18n/index'
import type {
  BoardQueryDoneResult,
  BoardSearchCardHit,
  BoardSnapshot,
  DonePageItem,
  DoneQueryCounts,
  ReviewCard,
  TurnHistoryCard
} from '../protocol'
import type { OptimisticBoardMutation } from './optimisticState'
import type { DoneSubView } from './polymorphicViews'
import { esc } from './shared'

export const DONE_INFINITE_SCROLL_THRESHOLD_PX = 320

export interface DoneScopePageCache {
  readonly scopeKey: string
  readonly subView: DoneSubView
  readonly workspaceFilter: string
  readonly searchQuery: string
  items: DonePageItem[]
  searchHits: Map<string, BoardSearchCardHit>
  total: number | null
  hasMore: boolean
  nextOffset: number
  fetchedFromServer: boolean
  loadedPages: number
  loading: boolean
  error: string | null
  revision: number
  stale: boolean
}

export interface DoneDisplayView {
  scopeKey: string
  subView: DoneSubView
  isFiltered: boolean
  items: DonePageItem[]
  total: number
  hasMore: boolean
  loading: boolean
  error: string | null
  loadedPages: number
  fetchedFromServer: boolean
  nextRequestOffset: number
  /** True when the sub-view has 0 visible items locally yet authoritative total > 0 (e.g. clipped `archived`), or filtered view has not queried backend yet. */
  needsImmediateFetch: boolean
  /** True when a filtered scope already showed results but board revision advanced and needs a quiet background refresh. */
  needsBackgroundRevalidate: boolean
  searchHits: Map<string, BoardSearchCardHit>
}

export function buildDoneFilterKey(workspaceFilter: string, searchQuery: string): string {
  return `${workspaceFilter || '__all__'}\0${searchQuery.trim()}`
}

export function buildDoneScopeKey(subView: DoneSubView, workspaceFilter: string, searchQuery: string): string {
  return `${subView}\0${buildDoneFilterKey(workspaceFilter, searchQuery)}`
}

function getCardSortTs(card: ReviewCard, archived: boolean): number {
  if (archived) return card.archivedAt || card.completedAt || card.updatedAt || 0
  return card.completedAt || card.updatedAt || 0
}

function sortDoneItems(items: DonePageItem[], subView: DoneSubView): DonePageItem[] {
  const out = items.slice()
  if (subView === 'all') {
    out.sort((a, b) => {
      if (a.sortTs !== b.sortTs) return b.sortTs - a.sortTs
      if (a.kind !== b.kind) return a.kind === 'done' ? -1 : 1
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
  } else if (subView === 'turn_history') {
    out.sort((a, b) => {
      if (a.sortTs !== b.sortTs) return b.sortTs - a.sortTs
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
  } else {
    out.sort((a, b) => {
      if (a.sortTs !== b.sortTs) return b.sortTs - a.sortTs
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
  }
  return out
}

/**
 * Computes the largest gap-free prefix length in the first-packet snapshot for an unfiltered
 * Done sub-view so the very first `board.queryDone` request never skips items across misaligned
 * `done` (~40) vs `turnHistory` (~88) IPC truncation cutoffs.
 */
export function computeUnfilteredContiguousOffset(board: BoardSnapshot, subView: DoneSubView): number {
  const pureDone = board.cards.filter((c) => c && c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null)
  const cleanArchived = (board.archivedCards ?? []).filter((c) => c && !c.isTurnSnapshot)
  const cleanTurns = dedupeTurnHistoryCardsShared(board.turnHistoryCards).filter((tc) => tc.turn.archivedAt == null)

  if (subView === 'done') return pureDone.length
  if (subView === 'turn_history') return cleanTurns.length
  if (subView === 'archived') return cleanArchived.length

  // subView === 'all':
  const rawTurnsLen = Array.isArray(board.turnHistoryCards) ? board.turnHistoryCards.length : 0
  const droppedRawTurns = Math.max(0, rawTurnsLen - cleanTurns.length)
  const effectiveTurnTotal = Math.max(cleanTurns.length, board.counts.turnHistory - droppedRawTurns)
  const doneTruncated = board.counts.done > pureDone.length
  const turnTruncated = effectiveTurnTotal > cleanTurns.length
  const unified = buildDoneUnifiedListShared(pureDone, cleanTurns)
  if (!doneTruncated && !turnTruncated) return unified.length

  if (doneTruncated && pureDone.length === 0) return 0
  if (turnTruncated && cleanTurns.length === 0) return 0

  let cutoffTs = 0
  if (doneTruncated && pureDone.length > 0) {
    const tailDone = pureDone[pureDone.length - 1]
    cutoffTs = Math.max(cutoffTs, tailDone.completedAt || tailDone.updatedAt || 0)
  }
  if (turnTruncated && cleanTurns.length > 0) {
    const idleTurns = cleanTurns.filter((tc) => !isTurnHistorySourceRunning(tc))
    if (idleTurns.length === 0) return 0
    const tailTurn = idleTurns[idleTurns.length - 1]
    cutoffTs = Math.max(cutoffTs, tailTurn.turn.completedAt || 0)
  }

  let prefix = 0
  for (const entry of unified) {
    if (entry.sortTs > cutoffTs) prefix += 1
    else break
  }
  return prefix
}

function applyOptimisticToDoneItems(
  items: readonly DonePageItem[],
  subView: DoneSubView,
  mutations: readonly OptimisticBoardMutation[]
): DonePageItem[] {
  if (mutations.length === 0 || items.length === 0) return items.slice()
  const removedFromDone = new Set<string>()
  const removedFromArchived = new Set<string>()
  for (const m of mutations) {
    if (m.type === 'reopen' || m.type === 'archive' || m.type === 'mark_unread') {
      removedFromDone.add(m.cardId)
    } else if (m.type === 'unarchive') {
      removedFromArchived.add(m.cardId)
    }
  }
  if (subView === 'archived') {
    if (removedFromArchived.size === 0) return items.slice()
    return items.filter((it) => !removedFromArchived.has(it.id))
  }
  if (removedFromDone.size === 0) return items.slice()
  return items.filter((it) => !removedFromDone.has(it.id))
}

export class DonePaginationStore {
  private readonly pages = new Map<string, DoneScopePageCache>()
  private readonly filteredCountsByKey = new Map<string, DoneQueryCounts>()
  private globalCounts: DoneQueryCounts | null = null
  private lastBoardRevision: number | null = null
  private lastBoardCounts: DoneQueryCounts | null = null

  private ensurePage(subView: DoneSubView, workspaceFilter: string, searchQuery: string): DoneScopePageCache {
    const trimmed = searchQuery.trim()
    const ws = workspaceFilter || '__all__'
    const key = buildDoneScopeKey(subView, ws, trimmed)
    let page = this.pages.get(key)
    if (!page) {
      page = {
        scopeKey: key,
        subView,
        workspaceFilter: ws,
        searchQuery: trimmed,
        items: [],
        searchHits: new Map(),
        total: null,
        hasMore: false,
        nextOffset: 0,
        fetchedFromServer: false,
        loadedPages: 0,
        loading: false,
        error: null,
        revision: this.lastBoardRevision ?? 0,
        stale: false
      }
      this.pages.set(key, page)
    }
    return page
  }

  resetAll(): void {
    this.pages.clear()
    this.filteredCountsByKey.clear()
    this.globalCounts = null
    this.lastBoardRevision = null
    this.lastBoardCounts = null
  }

  getPage(subView: DoneSubView, workspaceFilter: string, searchQuery: string): DoneScopePageCache | undefined {
    return this.pages.get(buildDoneScopeKey(subView, workspaceFilter, searchQuery))
  }

  getFilteredCounts(workspaceFilter: string, searchQuery: string): DoneQueryCounts | null {
    return this.filteredCountsByKey.get(buildDoneFilterKey(workspaceFilter, searchQuery)) ?? null
  }

  getGlobalCounts(): DoneQueryCounts | null {
    return this.globalCounts
  }

  markLoading(subView: DoneSubView, workspaceFilter: string, searchQuery: string, loading: boolean): void {
    const page = this.ensurePage(subView, workspaceFilter, searchQuery)
    page.loading = loading
    if (loading) page.error = null
  }

  markError(subView: DoneSubView, workspaceFilter: string, searchQuery: string, message: string): void {
    const page = this.ensurePage(subView, workspaceFilter, searchQuery)
    page.loading = false
    page.error = message
  }

  /**
   * Merges a `board.queryDone` response into the scope cache.
   * When `opts.replace === true` (e.g. offset === 0 refresh or filtered revalidation), replaces existing
   * scope items cleanly without duplicates; otherwise appends newly loaded tail pages smoothly.
   */
  applyPageResponse(
    workspaceFilter: string,
    searchQuery: string,
    res: BoardQueryDoneResult,
    opts?: { replace?: boolean }
  ): DoneScopePageCache {
    const ws = workspaceFilter || '__all__'
    const q = searchQuery.trim()
    if (!res || !Array.isArray(res.items) || !res.counts || !res.globalCounts) {
      const fallback = this.ensurePage(res?.subView ?? 'all', ws, q)
      fallback.loading = false
      fallback.error = 'invalid pagination response'
      return fallback
    }
    const page = this.ensurePage(res.subView, ws, q)

    this.globalCounts = { ...res.globalCounts }
    if (ws !== '__all__' || q.length > 0) {
      this.filteredCountsByKey.set(buildDoneFilterKey(ws, q), { ...res.counts })
    }

    const replace = Boolean(opts?.replace) || (res.offset === 0 && !page.fetchedFromServer)
    if (replace) {
      const seen = new Set<string>()
      const nextItems: DonePageItem[] = []
      for (const item of res.items) {
        if (!item || seen.has(item.id)) continue
        seen.add(item.id)
        nextItems.push(item)
      }
      page.items = nextItems
      page.searchHits = new Map(Object.entries(res.searchHits ?? {}))
      page.loadedPages = 1
    } else {
      const byId = new Map<string, DonePageItem>()
      const order: string[] = []
      for (const existing of page.items) {
        byId.set(existing.id, existing)
        order.push(existing.id)
      }
      for (const incoming of res.items) {
        if (!incoming) continue
        if (!byId.has(incoming.id)) {
          order.push(incoming.id)
        }
        byId.set(incoming.id, incoming)
      }
      page.items = order.map((id) => byId.get(id)!).filter(Boolean)
      if (res.searchHits) {
        for (const [id, hit] of Object.entries(res.searchHits)) {
          page.searchHits.set(id, hit)
        }
      }
      page.loadedPages += 1
    }

    page.total = res.total
    page.hasMore = res.hasMore
    page.nextOffset = res.nextOffset
    page.fetchedFromServer = true
    page.loading = false
    page.error = null
    page.revision = res.revision
    page.stale = false
    return page
  }

  /**
   * Immediately updates cached pagination pages after a confirmed user mutation (`reopen` / `archive` /
   * `unarchive` / `complete`) so removed cards vanish cleanly without resetting scroll position.
   */
  applyLocalMutationEffect(type: 'reopen' | 'archive' | 'unarchive' | 'complete', cardId: string): void {
    if (!cardId) return
    for (const page of this.pages.values()) {
      const before = page.items.length
      if (type === 'reopen' || type === 'archive') {
        if (page.subView === 'archived') continue
        page.items = page.items.filter((it) => it.id !== cardId)
      } else if (type === 'unarchive') {
        if (page.subView !== 'archived') continue
        page.items = page.items.filter((it) => it.id !== cardId)
      } else {
        continue
      }
      const removed = before - page.items.length
      if (removed > 0) {
        page.nextOffset = Math.max(0, page.nextOffset - removed)
        if (page.total !== null) {
          page.total = Math.max(page.items.length, page.total - removed)
          page.hasMore = page.nextOffset < page.total
        }
      }
    }
  }

  /**
   * Smoothly reconciles cached pages against an incoming `board.changed` / `board.get` snapshot
   * without resetting the user back to page 1 or losing scroll position.
   */
  reconcileWithBoardSnapshot(board: BoardSnapshot | null): void {
    if (!board) {
      this.resetAll()
      return
    }

    const nonDoneIds = new Set<string>()
    const freshDoneById = new Map<string, ReviewCard>()
    for (const c of board.cards) {
      if (!c) continue
      if (c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null) {
        freshDoneById.set(c.id, c)
      } else {
        nonDoneIds.add(c.id)
      }
    }
    const freshArchivedById = new Map<string, ReviewCard>()
    for (const c of board.archivedCards ?? []) {
      if (c && !c.isTurnSnapshot) freshArchivedById.set(c.id, c)
    }
    const freshTurnById = new Map<string, TurnHistoryCard>()
    for (const tc of dedupeTurnHistoryCardsShared(board.turnHistoryCards)) {
      if (tc.turn.archivedAt == null) freshTurnById.set(tc.id, tc)
    }

    const localCounts = computeDoneAuthoritativeCounts(board.cards, board.turnHistoryCards, board.archivedCards)
    const rawTurnsLen = Array.isArray(board.turnHistoryCards) ? board.turnHistoryCards.length : 0
    const droppedRawTurns = Math.max(0, rawTurnsLen - localCounts.turnHistory)
    const nextBoardCounts: DoneQueryCounts = {
      all:
        typeof board.counts.doneAll === 'number'
          ? Math.max(localCounts.all, board.counts.doneAll)
          : Math.max(localCounts.all, board.counts.done),
      done: Math.max(localCounts.done, board.counts.done),
      turnHistory: Math.max(localCounts.turnHistory, board.counts.turnHistory - droppedRawTurns),
      archived: Math.max(localCounts.archived, board.counts.archived)
    }

    const prevBoardCounts = this.lastBoardCounts
    const revisionChanged = this.lastBoardRevision !== null && board.revision !== this.lastBoardRevision
    this.lastBoardRevision = board.revision
    this.lastBoardCounts = nextBoardCounts
    this.globalCounts = nextBoardCounts

    for (const page of this.pages.values()) {
      const isFiltered = page.workspaceFilter !== '__all__' || page.searchQuery.length > 0
      const updatedItems: DonePageItem[] = []
      let removedCount = 0

      for (const item of page.items) {
        if (item.kind === 'done') {
          if (nonDoneIds.has(item.id) || freshArchivedById.has(item.id)) {
            removedCount += 1
            continue
          }
          const fresh = freshDoneById.get(item.id)
          if (fresh) {
            updatedItems.push({
              kind: 'done',
              id: fresh.id,
              sortTs: getCardSortTs(fresh, false),
              card: fresh
            })
          } else {
            updatedItems.push(item)
          }
        } else if (item.kind === 'archived') {
          if (freshDoneById.has(item.id) || nonDoneIds.has(item.id)) {
            removedCount += 1
            continue
          }
          const fresh = freshArchivedById.get(item.id)
          if (fresh) {
            updatedItems.push({
              kind: 'archived',
              id: fresh.id,
              sortTs: getCardSortTs(fresh, true),
              card: fresh
            })
          } else {
            updatedItems.push(item)
          }
        } else {
          const fresh = freshTurnById.get(item.id)
          if (fresh) {
            if (page.subView === 'all' && isTurnHistorySourceRunning(fresh)) {
              removedCount += 1
              continue
            }
            updatedItems.push({
              kind: 'turn_history',
              id: fresh.id,
              sortTs: fresh.turn.completedAt || 0,
              turnCard: fresh
            })
          } else {
            updatedItems.push(item)
          }
        }
      }
      page.items = updatedItems

      if (!isFiltered && page.fetchedFromServer) {
        const key = page.subView === 'all' ? 'all' : page.subView === 'done' ? 'done' : page.subView === 'turn_history' ? 'turnHistory' : 'archived'
        const prevTotal = prevBoardCounts ? prevBoardCounts[key] : (page.total ?? nextBoardCounts[key])
        const nextTotal = nextBoardCounts[key]
        const delta = nextTotal - prevTotal
        if (delta !== 0) {
          page.nextOffset = Math.max(0, Math.min(nextTotal, page.nextOffset + delta))
        } else if (removedCount > 0) {
          page.nextOffset = Math.max(0, page.nextOffset - removedCount)
        }
        page.total = nextTotal
        page.hasMore = page.nextOffset < nextTotal
        page.revision = board.revision
        if (page.subView === 'archived' && delta > 0) {
          page.stale = true
        }
      } else if (isFiltered && page.fetchedFromServer && revisionChanged) {
        page.stale = true
      }
    }

    if (revisionChanged) {
      this.filteredCountsByKey.clear()
    }
  }

  /**
   * Finds a ReviewCard across `board.cards`, `board.archivedCards`, and all paginated caches.
   */
  findCardById(board: BoardSnapshot | null, cardId: string): ReviewCard | undefined {
    if (!cardId) return undefined
    const inCards = board?.cards.find((c) => c.id === cardId)
    if (inCards) return inCards
    const inArchived = board?.archivedCards?.find((c) => c.id === cardId)
    if (inArchived) return inArchived
    for (const page of this.pages.values()) {
      for (const item of page.items) {
        if (item.kind !== 'turn_history' && item.id === cardId) {
          return item.card
        }
      }
    }
    return undefined
  }

  /**
   * Finds a TurnHistoryCard across `board.turnHistoryCards` and all paginated caches.
   */
  findTurnHistoryById(board: BoardSnapshot | null, turnId: string): TurnHistoryCard | undefined {
    if (!turnId) return undefined
    const inBoard = board?.turnHistoryCards?.find((tc) => tc.id === turnId)
    if (inBoard) return inBoard
    for (const page of this.pages.values()) {
      for (const item of page.items) {
        if (item.kind === 'turn_history' && item.id === turnId) {
          return item.turnCard
        }
      }
    }
    return undefined
  }

  /**
   * Resolves the authoritative 4 counts shown in the Done sub-bar (`All | Done | Past Turns | Archived`).
   */
  resolveSubbarCounts(
    board: BoardSnapshot,
    opts: {
      workspaceFilter: string
      searchQuery: string
      localFilteredDone: readonly ReviewCard[]
      localFilteredTurns: readonly TurnHistoryCard[]
      localFilteredArchived: readonly ReviewCard[]
    }
  ): DoneQueryCounts {
    const isFiltered = opts.workspaceFilter !== '__all__' || opts.searchQuery.trim().length > 0
    if (isFiltered) {
      const serverFiltered = this.getFilteredCounts(opts.workspaceFilter, opts.searchQuery)
      if (serverFiltered) return serverFiltered
      const localAll = buildDoneUnifiedListShared(opts.localFilteredDone, opts.localFilteredTurns)
      return {
        all: localAll.length,
        done: opts.localFilteredDone.length,
        turnHistory: opts.localFilteredTurns.length,
        archived: opts.localFilteredArchived.length
      }
    }

    const localCounts = computeDoneAuthoritativeCounts(board.cards, board.turnHistoryCards, board.archivedCards)
    const rawTurnsLen = Array.isArray(board.turnHistoryCards) ? board.turnHistoryCards.length : 0
    const droppedRawTurns = Math.max(0, rawTurnsLen - localCounts.turnHistory)
    const done = Math.max(localCounts.done, board.counts.done)
    const turnHistory = Math.max(localCounts.turnHistory, board.counts.turnHistory - droppedRawTurns)
    const archived = Math.max(localCounts.archived, board.counts.archived)
    const all =
      typeof board.counts.doneAll === 'number'
        ? Math.max(localCounts.all, board.counts.doneAll)
        : this.globalCounts
          ? Math.max(localCounts.all, this.globalCounts.all)
          : Math.max(localCounts.all, done)
    return { all, done, turnHistory, archived }
  }

  /**
   * Builds the effective list + pagination state for the active Done sub-view.
   */
  resolveDisplayView(
    board: BoardSnapshot,
    opts: {
      subView: DoneSubView
      workspaceFilter: string
      searchQuery: string
      localFilteredDone: readonly ReviewCard[]
      localFilteredTurns: readonly TurnHistoryCard[]
      localFilteredArchived: readonly ReviewCard[]
      pendingMutations: readonly OptimisticBoardMutation[]
      activeSearchHitsById?: ReadonlyMap<string, BoardSearchCardHit>
    }
  ): DoneDisplayView {
    const ws = opts.workspaceFilter || '__all__'
    const q = opts.searchQuery.trim()
    const isFiltered = ws !== '__all__' || q.length > 0
    const scopeKey = buildDoneScopeKey(opts.subView, ws, q)
    const page = this.pages.get(scopeKey)

    if (isFiltered) {
      if (page?.fetchedFromServer) {
        const items = applyOptimisticToDoneItems(page.items, opts.subView, opts.pendingMutations)
        const total = page.total ?? items.length
        const searchHits = new Map<string, BoardSearchCardHit>(opts.activeSearchHitsById ?? [])
        for (const [id, hit] of page.searchHits.entries()) {
          searchHits.set(id, hit)
        }
        return {
          scopeKey,
          subView: opts.subView,
          isFiltered: true,
          items,
          total,
          hasMore: page.hasMore,
          loading: page.loading,
          error: page.error,
          loadedPages: page.loadedPages,
          fetchedFromServer: true,
          nextRequestOffset: page.nextOffset,
          needsImmediateFetch: false,
          needsBackgroundRevalidate: page.stale && !page.loading && !page.error,
          searchHits
        }
      }

      // Instant local preview while debounced backend full search is pending/in-flight.
      let localItems: DonePageItem[]
      if (opts.subView === 'all') {
        localItems = buildDoneUnifiedListShared(opts.localFilteredDone, opts.localFilteredTurns)
      } else if (opts.subView === 'done') {
        localItems = opts.localFilteredDone.map((card) => ({
          kind: 'done',
          id: card.id,
          sortTs: getCardSortTs(card, false),
          card
        }))
      } else if (opts.subView === 'turn_history') {
        localItems = opts.localFilteredTurns.map((turnCard) => ({
          kind: 'turn_history',
          id: turnCard.id,
          sortTs: turnCard.turn.completedAt || 0,
          turnCard
        }))
      } else {
        localItems = opts.localFilteredArchived.map((card) => ({
          kind: 'archived',
          id: card.id,
          sortTs: getCardSortTs(card, true),
          card
        }))
      }
      const filteredLocal = applyOptimisticToDoneItems(localItems, opts.subView, opts.pendingMutations)
      return {
        scopeKey,
        subView: opts.subView,
        isFiltered: true,
        items: filteredLocal,
        total: filteredLocal.length,
        hasMore: false,
        loading: Boolean(page?.loading),
        error: page?.error ?? null,
        loadedPages: 0,
        fetchedFromServer: false,
        nextRequestOffset: 0,
        needsImmediateFetch: !page?.loading && !page?.error,
        needsBackgroundRevalidate: false,
        searchHits: new Map(opts.activeSearchHitsById ?? [])
      }
    }

    // Unfiltered mode: merge first-packet items with any loaded tail pages from server.
    const counts = this.resolveSubbarCounts(board, opts)
    const authoritativeTotal =
      opts.subView === 'all'
        ? counts.all
        : opts.subView === 'done'
          ? counts.done
          : opts.subView === 'turn_history'
            ? counts.turnHistory
            : counts.archived

    let firstPacketItems: DonePageItem[]
    if (opts.subView === 'all') {
      firstPacketItems = buildDoneUnifiedListShared(opts.localFilteredDone, opts.localFilteredTurns)
    } else if (opts.subView === 'done') {
      firstPacketItems = opts.localFilteredDone.map((card) => ({
        kind: 'done',
        id: card.id,
        sortTs: getCardSortTs(card, false),
        card
      }))
    } else if (opts.subView === 'turn_history') {
      firstPacketItems = opts.localFilteredTurns.map((turnCard) => ({
        kind: 'turn_history',
        id: turnCard.id,
        sortTs: turnCard.turn.completedAt || 0,
        turnCard
      }))
    } else {
      firstPacketItems = opts.localFilteredArchived.map((card) => ({
        kind: 'archived',
        id: card.id,
        sortTs: getCardSortTs(card, true),
        card
      }))
    }

    const byId = new Map<string, DonePageItem>()
    // Put server-paged items first, then overwrite with freshest first-packet items for any overlapping IDs.
    if (page?.items.length) {
      for (const item of page.items) {
        byId.set(item.id, item)
      }
    }
    for (const item of firstPacketItems) {
      byId.set(item.id, item)
    }

    const merged = sortDoneItems([...byId.values()], opts.subView)
    const visible = applyOptimisticToDoneItems(merged, opts.subView, opts.pendingMutations)

    const fetchedFromServer = Boolean(page?.fetchedFromServer)
    const nextRequestOffset = fetchedFromServer
      ? page!.nextOffset
      : computeUnfilteredContiguousOffset(board, opts.subView)
    const effectiveTotal = Math.max(visible.length, authoritativeTotal)
    const hasMore = fetchedFromServer
      ? page!.hasMore && nextRequestOffset < effectiveTotal
      : nextRequestOffset < effectiveTotal || visible.length < effectiveTotal

    const needsImmediateFetch =
      !page?.loading &&
      !page?.error &&
      hasMore &&
      (visible.length === 0 || (opts.subView === 'archived' && !fetchedFromServer && effectiveTotal > 0))

    return {
      scopeKey,
      subView: opts.subView,
      isFiltered: false,
      items: visible,
      total: effectiveTotal,
      hasMore,
      loading: Boolean(page?.loading),
      error: page?.error ?? null,
      loadedPages: page?.loadedPages ?? 0,
      fetchedFromServer,
      nextRequestOffset,
      needsImmediateFetch,
      needsBackgroundRevalidate: Boolean(page?.stale && !page.loading && !page.error),
      searchHits: new Map(opts.activeSearchHitsById ?? [])
    }
  }
}

export function createDonePaginationStore(): DonePaginationStore {
  return new DonePaginationStore()
}

export function shouldTriggerDoneInfiniteScroll(metrics: {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  thresholdPx?: number
}): boolean {
  const threshold = metrics.thresholdPx ?? DONE_INFINITE_SCROLL_THRESHOLD_PX
  const scrollHeight = Math.max(0, Number.isFinite(metrics.scrollHeight) ? metrics.scrollHeight : 0)
  const clientHeight = Math.max(0, Number.isFinite(metrics.clientHeight) ? metrics.clientHeight : 0)
  const scrollTop = Math.max(0, Number.isFinite(metrics.scrollTop) ? metrics.scrollTop : 0)
  if (scrollHeight === 0 || clientHeight === 0) return false
  const distanceToBottom = scrollHeight - (scrollTop + clientHeight)
  return distanceToBottom <= threshold
}

/**
 * Renders the restrained, fixed-height bottom pagination footer inside `#review-list`
 * (compatible with both non-virtualized lists and `.vlist-tail` inside virtualized lists; never toasts).
 */
export function renderDonePaginationFooter(
  view: Pick<DoneDisplayView, 'items' | 'total' | 'hasMore' | 'loading' | 'error' | 'loadedPages'>,
  locale: Locale = getLocale()
): string {
  if (view.loading) {
    return `<div class="done-page-footer is-loading" data-done-footer="loading" aria-live="polite"><span class="done-page-spinner" aria-hidden="true"></span><span>${esc(
      t('panel.review.donePagination.loading', undefined, locale)
    )}</span></div>`
  }

  if (view.error) {
    return `<div class="done-page-footer is-error" data-done-footer="error"><button class="btn btn-xs btn-ghost done-load-more-btn" type="button" data-action="load-more-done">${esc(
      t('panel.review.donePagination.retry', undefined, locale)
    )}</button></div>`
  }

  if (view.hasMore) {
    const remaining = Math.max(1, view.total - view.items.length)
    return `<div class="done-page-footer is-more" data-done-footer="more"><button class="btn btn-xs btn-ghost done-load-more-btn" type="button" data-action="load-more-done">${esc(
      t('panel.review.loadMoreDone', { remaining }, locale)
    )}</button></div>`
  }

  if (view.total > 0 && (view.loadedPages > 0 || view.total > DONE_PAGE_DEFAULT_LIMIT / 2)) {
    return `<div class="done-page-footer is-complete" data-done-footer="complete"><span>${esc(
      t('panel.review.donePagination.allLoaded', { total: view.total }, locale)
    )}</span></div>`
  }

  return ''
}
