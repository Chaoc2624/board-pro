// Shared Done-tab pagination, full-snapshot search/filter, and authoritative count helpers.
// Used by both the Worker (`board.queryDone` + `projectBoardSnapshotData`) and Panel UI so
// deduplication, running-turn filtering, sorting, and byte-budget slicing stay 100% identical.
import { isDuplicateHistoricalTurn, isRunningLiveness } from './domain/types'
import type {
  BoardQueryDoneInput,
  BoardQueryDoneResult,
  BoardSearchCardHit,
  BoardSnapshot,
  DonePageItem,
  DoneQueryCounts,
  DoneQuerySubView,
  ReviewCard,
  TurnHistoryCard
} from './protocol'
import {
  DONE_PAGE_SAFE_BUDGET_BYTES,
  measureJsonBytes,
  slimDoneCardForWire,
  slimTurnHistoryCardForWire,
  truncateText
} from './storageBudget'
import { searchBoardCards, type SearchIndexLike } from './utteranceSearch'

export const DONE_PAGE_DEFAULT_LIMIT = 50
export const DONE_PAGE_MAX_LIMIT = 80

export const EMPTY_DONE_SEARCH_INDEX: SearchIndexLike = {
  getSessionUtterances: () => []
}

export function normalizeDoneQuerySubView(raw: unknown): DoneQuerySubView {
  if (raw === 'all' || raw === 'done' || raw === 'turn_history' || raw === 'archived') return raw
  return 'all'
}

export function isTurnHistorySourceRunning(
  card: Pick<TurnHistoryCard, 'sourceSessionRunning' | 'sourceSessionLiveness'>
): boolean {
  if (card.sourceSessionRunning) return true
  return card.sourceSessionLiveness != null && isRunningLiveness(card.sourceSessionLiveness)
}

/**
 * Idempotent deduplication for `TurnHistoryCard[]`, sorted by `completedAt` desc then `id` asc.
 */
export function dedupeTurnHistoryCardsShared(
  turnHistoryCards: readonly TurnHistoryCard[] | undefined
): TurnHistoryCard[] {
  if (!turnHistoryCards || turnHistoryCards.length === 0) return []
  const bySession = new Map<string, TurnHistoryCard[]>()
  for (const tc of turnHistoryCards) {
    if (!tc || !tc.turn || !tc.turn.sessionId) continue
    const bucket = bySession.get(tc.turn.sessionId)
    if (!bucket) {
      bySession.set(tc.turn.sessionId, [tc])
      continue
    }
    const dupIdx = bucket.findIndex((prev) => isDuplicateHistoricalTurn(prev.turn, tc.turn))
    if (dupIdx >= 0) {
      const prev = bucket[dupIdx]
      const prevScore =
        prev.turn.reply.length + prev.turn.prompt.length + prev.turn.title.length + (prev.sourceSessionRunning ? 4 : 0)
      const nextScore =
        tc.turn.reply.length + tc.turn.prompt.length + tc.turn.title.length + (tc.sourceSessionRunning ? 4 : 0)
      if (nextScore > prevScore || (nextScore === prevScore && tc.id < prev.id)) {
        bucket[dupIdx] = tc
      }
    } else {
      bucket.push(tc)
    }
  }
  const out: TurnHistoryCard[] = []
  for (const bucket of bySession.values()) {
    for (const item of bucket) out.push(item)
  }
  out.sort((a, b) => {
    if (a.turn.completedAt !== b.turn.completedAt) return b.turn.completedAt - a.turn.completedAt
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return out
}

export function filterTurnHistoryCardsShared(
  turnHistoryCards: readonly TurnHistoryCard[] | undefined,
  query: string,
  workspaceFilter: string
): TurnHistoryCard[] {
  const deduped = dedupeTurnHistoryCardsShared(turnHistoryCards).filter((tc) => tc.turn.archivedAt == null)
  if (deduped.length === 0) return []
  const wsFiltered =
    !workspaceFilter || workspaceFilter === '__all__'
      ? deduped
      : deduped.filter(
          (tc) => tc.turn.workspace === workspaceFilter || tc.turn.botName === workspaceFilter
        )
  const q = query.trim().toLowerCase()
  if (!q) return wsFiltered
  const tokens = q.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return wsFiltered
  return wsFiltered.filter((tc) => {
    const haystack = [
      tc.turn.title,
      tc.turn.prompt,
      tc.turn.reply,
      tc.turn.workspace,
      tc.turn.botName ?? '',
      tc.turn.agent
    ]
      .join('\n')
      .toLowerCase()
    return tokens.every((tok) => haystack.includes(tok))
  })
}

export type DoneUnifiedPageEntry =
  | { kind: 'done'; id: string; sortTs: number; card: ReviewCard }
  | { kind: 'turn_history'; id: string; sortTs: number; turnCard: TurnHistoryCard }

/**
 * Builds the deduplicated unified "All" list for Done (pure completed sessions + non-archived
 * non-running historical turns, descending by completion time).
 */
export function buildDoneUnifiedListShared(
  doneCards: readonly ReviewCard[],
  turnHistoryCards: readonly TurnHistoryCard[] | undefined
): DoneUnifiedPageEntry[] {
  const items: DoneUnifiedPageEntry[] = []
  const seenIds = new Set<string>()

  for (const card of doneCards) {
    if (!card || card.isTurnSnapshot || card.archivedAt != null || seenIds.has(card.id)) continue
    seenIds.add(card.id)
    items.push({
      kind: 'done',
      id: card.id,
      sortTs: card.completedAt || card.updatedAt || 0,
      card
    })
  }

  for (const turnCard of dedupeTurnHistoryCardsShared(turnHistoryCards)) {
    if (turnCard.turn.archivedAt != null || seenIds.has(turnCard.id)) continue
    if (isTurnHistorySourceRunning(turnCard)) continue
    seenIds.add(turnCard.id)
    items.push({
      kind: 'turn_history',
      id: turnCard.id,
      sortTs: turnCard.turn.completedAt || 0,
      turnCard
    })
  }

  items.sort((a, b) => {
    if (a.sortTs !== b.sortTs) return b.sortTs - a.sortTs
    if (a.kind !== b.kind) return a.kind === 'done' ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return items
}

/**
 * Computes authoritative deduplicated counts across all 4 Done sub-views from full unclipped data.
 */
export function computeDoneAuthoritativeCounts(
  cards: readonly ReviewCard[],
  turnHistoryCards: readonly TurnHistoryCard[] | undefined,
  archivedCards: readonly ReviewCard[] | undefined
): DoneQueryCounts {
  const pureDone = cards.filter((c) => c && c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null)
  const cleanArchived = (archivedCards ?? []).filter((c) => c && !c.isTurnSnapshot)
  const cleanTurns = dedupeTurnHistoryCardsShared(turnHistoryCards).filter((tc) => tc.turn.archivedAt == null)
  const unifiedAll = buildDoneUnifiedListShared(pureDone, cleanTurns)
  return {
    all: unifiedAll.length,
    done: pureDone.length,
    turnHistory: cleanTurns.length,
    archived: cleanArchived.length
  }
}

export interface QueryDonePageOptions {
  utteranceIndex?: SearchIndexLike
  resolveDisplayTitle?: (card: ReviewCard) => string
  maxPageBytes?: number
}

function slimDonePageItem(item: DonePageItem): DonePageItem {
  if (item.kind === 'turn_history') {
    return {
      ...item,
      turnCard: slimTurnHistoryCardForWire(item.turnCard)
    }
  }
  return {
    ...item,
    card: slimDoneCardForWire(item.card)
  }
}

function ultraSlimSingleItem(item: DonePageItem): DonePageItem {
  if (item.kind === 'turn_history') {
    return {
      ...item,
      turnCard: {
        ...item.turnCard,
        turn: {
          ...item.turnCard.turn,
          title: truncateText(item.turnCard.turn.title, 120),
          prompt: truncateText(item.turnCard.turn.prompt, 80),
          reply: truncateText(item.turnCard.turn.reply, 120)
        }
      }
    }
  }
  return {
    ...item,
    card: {
      ...slimDoneCardForWire(item.card),
      title: truncateText(item.card.title, 120),
      promptPreview: item.card.promptPreview ? truncateText(item.card.promptPreview, 80) : undefined,
      replyPreview: truncateText(item.card.replyPreview || '', 120)
    }
  }
}

function filterCardsByWorkspaceAndSearch(
  cards: readonly ReviewCard[],
  workspaceFilter: string,
  searchQuery: string,
  hitMap: ReadonlyMap<string, BoardSearchCardHit>
): ReviewCard[] {
  const wsFiltered =
    !workspaceFilter || workspaceFilter === '__all__'
      ? [...cards]
      : cards.filter((c) => c.workspace === workspaceFilter || c.botName === workspaceFilter)

  if (!searchQuery) return wsFiltered

  const matched: Array<{ card: ReviewCard; score: number; index: number }> = []
  for (let i = 0; i < wsFiltered.length; i += 1) {
    const card = wsFiltered[i]
    const hit = hitMap.get(card.id)
    if (!hit) continue
    matched.push({ card, score: hit.score, index: i })
  }
  matched.sort((a, b) => b.score - a.score || a.index - b.index)
  return matched.map((m) => m.card)
}

/**
 * Pure backend pagination & full-snapshot search query for the Done tab.
 * Always reads from the Worker's full unclipped snapshot, applies lossless wire slimming,
 * and enforces a strict per-page byte budget (default 180 KiB, well under Orca's 256 KiB IPC limit).
 */
export function queryDonePage(
  snapshot: BoardSnapshot,
  input: BoardQueryDoneInput,
  options: QueryDonePageOptions = {}
): BoardQueryDoneResult {
  const subView = normalizeDoneQuerySubView(input?.subView)
  const rawOffset = typeof input?.offset === 'number' && Number.isFinite(input.offset) ? Math.floor(input.offset) : 0
  const offset = Math.max(0, rawOffset)
  const rawLimit =
    typeof input?.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : DONE_PAGE_DEFAULT_LIMIT
  const limit = Math.min(DONE_PAGE_MAX_LIMIT, Math.max(1, rawLimit))
  const workspaceFilter =
    typeof input?.workspaceFilter === 'string' && input.workspaceFilter.trim()
      ? input.workspaceFilter.trim()
      : '__all__'
  const searchQuery = typeof input?.searchQuery === 'string' ? input.searchQuery.trim() : ''
  const maxPageBytes =
    typeof options.maxPageBytes === 'number' && options.maxPageBytes > 1024
      ? options.maxPageBytes
      : DONE_PAGE_SAFE_BUDGET_BYTES

  const allDoneCards = snapshot.cards.filter((c) => c && c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null)
  const allArchivedCards = (snapshot.archivedCards ?? []).filter((c) => c && !c.isTurnSnapshot)
  const allTurnHistory = dedupeTurnHistoryCardsShared(snapshot.turnHistoryCards).filter(
    (tc) => tc.turn.archivedAt == null
  )

  const globalCounts: DoneQueryCounts = {
    all: buildDoneUnifiedListShared(allDoneCards, allTurnHistory).length,
    done: allDoneCards.length,
    turnHistory: allTurnHistory.length,
    archived: allArchivedCards.length
  }

  const hitMap = new Map<string, BoardSearchCardHit>()
  if (searchQuery) {
    const hits = searchBoardCards(
      allDoneCards,
      allArchivedCards,
      options.utteranceIndex ?? EMPTY_DONE_SEARCH_INDEX,
      searchQuery,
      {
        workspaceFilter,
        includeArchived: true,
        resolveDisplayTitle: options.resolveDisplayTitle
      }
    )
    for (const hit of hits) {
      hitMap.set(hit.cardId, hit)
    }
  }

  const filteredDone = filterCardsByWorkspaceAndSearch(allDoneCards, workspaceFilter, searchQuery, hitMap)
  const filteredArchived = filterCardsByWorkspaceAndSearch(allArchivedCards, workspaceFilter, searchQuery, hitMap)
  const filteredTurns = filterTurnHistoryCardsShared(allTurnHistory, searchQuery, workspaceFilter)
  const filteredAll = buildDoneUnifiedListShared(filteredDone, filteredTurns)

  const counts: DoneQueryCounts = {
    all: filteredAll.length,
    done: filteredDone.length,
    turnHistory: filteredTurns.length,
    archived: filteredArchived.length
  }

  let sourceList: DonePageItem[]
  if (subView === 'all') {
    sourceList = filteredAll
  } else if (subView === 'done') {
    sourceList = filteredDone.map((card) => ({
      kind: 'done',
      id: card.id,
      sortTs: card.completedAt || card.updatedAt || 0,
      card
    }))
  } else if (subView === 'turn_history') {
    sourceList = filteredTurns.map((turnCard) => ({
      kind: 'turn_history',
      id: turnCard.id,
      sortTs: turnCard.turn.completedAt || 0,
      turnCard
    }))
  } else {
    sourceList = filteredArchived.map((card) => ({
      kind: 'archived',
      id: card.id,
      sortTs: card.archivedAt || card.completedAt || card.updatedAt || 0,
      card
    }))
  }

  const total = sourceList.length
  const pageItems: DonePageItem[] = sourceList.slice(offset, offset + limit).map(slimDonePageItem)

  const buildPageResult = (items: DonePageItem[]): BoardQueryDoneResult => {
    let searchHits: Record<string, BoardSearchCardHit> | undefined
    if (searchQuery && hitMap.size > 0) {
      const scopedHits: Record<string, BoardSearchCardHit> = {}
      let hasAny = false
      for (const item of items) {
        if (item.kind === 'turn_history') continue
        const hit = hitMap.get(item.id)
        if (hit) {
          scopedHits[item.id] = hit
          hasAny = true
        }
      }
      if (hasAny) searchHits = scopedHits
    }
    const nextOffset = Math.min(total, offset + items.length)
    return {
      subView,
      offset,
      limit,
      items,
      ...(searchHits ? { searchHits } : {}),
      total,
      hasMore: nextOffset < total,
      nextOffset,
      revision: snapshot.revision,
      counts,
      globalCounts
    }
  }

  let result = buildPageResult(pageItems)
  while (pageItems.length > 1 && measureJsonBytes(result) > maxPageBytes) {
    pageItems.pop()
    result = buildPageResult(pageItems)
  }

  if (pageItems.length === 1 && measureJsonBytes(result) > maxPageBytes) {
    pageItems[0] = ultraSlimSingleItem(pageItems[0])
    result = buildPageResult(pageItems)
  }

  return result
}
