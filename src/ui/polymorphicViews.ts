// Pure Path B UI view helpers:
// - Unified authoritative tab count resolution (zero secondary working-count overrides)
// - First-frame view cache sanitization (prevents legacy `isTurnSnapshot` leaks into Done)
// - Polymorphic DecisionCard collapsed `linkedSessionSummary` renderer
// - Independent "Past Turns" (`TurnHistoryCard`) sub-view filter, subbar, and card renderer
import { isDuplicateHistoricalTurn, isRunningLiveness } from '../domain/types'
import type {
  BoardSnapshot,
  LinkedSessionSummary,
  ReviewBucket,
  ReviewCard,
  TurnHistoryCard
} from '../protocol'
import { getLocale, interruptionLabel, localizeSentinelText, t, type Locale } from '../i18n/index'
import { renderHighlightedPlainText, renderHighlightedTitleText } from './panelSearch'
import type { RunningHierarchySummary } from './runningGrouping'
import {
  agentLabel,
  cleanCardPrompt,
  compactSnippet,
  esc,
  formatDynamicTimePrefix,
  stripLegacyTitlePrefix
} from './shared'

export type PendingSubView = 'all' | 'unread' | 'read' | 'snoozed'
export const DEFAULT_PENDING_SUB_VIEW: PendingSubView = 'all'

export function normalizePendingSubView(raw: unknown): PendingSubView {
  if (raw === 'all' || raw === 'unread' || raw === 'read' || raw === 'snoozed') return raw
  return DEFAULT_PENDING_SUB_VIEW
}

export function isPendingCardRead(card: Pick<ReviewCard, 'reviewReadState' | 'attention'>): boolean {
  return card.reviewReadState === 'read' || card.attention === 'read'
}

export function filterPendingCardsBySubView<
  T extends Pick<ReviewCard, 'reviewReadState' | 'attention'> & Partial<Pick<ReviewCard, 'bucket'>>
>(cards: readonly T[], subView: PendingSubView): T[] {
  if (subView === 'snoozed') return cards.filter((c) => c.bucket === 'snoozed')
  const active = cards.filter((c) => c.bucket !== 'snoozed')
  if (subView === 'all') return active
  if (subView === 'unread') return active.filter((c) => !isPendingCardRead(c))
  return active.filter((c) => isPendingCardRead(c))
}

/**
 * Smoothly falls back to `'all'` ONLY when the user's active Pending sub-filter (`'unread'` or `'read'`)
 * drops live from `> 0` to `0` while the remaining Pending items are non-empty, preventing a blank screen.
 * Manually clicking into an already-empty sub-filter (`prevVisibleCount === null || prevVisibleCount === 0`)
 * or viewing the independent `'snoozed'` sub-view NEVER bounces away.
 */
export function resolvePendingSubViewFallback(opts: {
  subView: PendingSubView
  prevVisibleCount: number | null
  unreadCount: number
  readCount: number
}): PendingSubView {
  if (opts.subView === 'snoozed') return 'snoozed'
  if (opts.subView === 'unread') {
    if (opts.prevVisibleCount !== null && opts.prevVisibleCount > 0 && opts.unreadCount === 0 && opts.readCount > 0) {
      return 'all'
    }
    return 'unread'
  }
  if (opts.subView === 'read') {
    if (opts.prevVisibleCount !== null && opts.prevVisibleCount > 0 && opts.readCount === 0 && opts.unreadCount > 0) {
      return 'all'
    }
    return 'read'
  }
  return 'all'
}

export type DoneSubView = 'all' | 'done' | 'turn_history' | 'archived'
export const DEFAULT_DONE_SUB_VIEW: DoneSubView = 'all'

export type DoneUnifiedListItem =
  | { kind: 'done'; id: string; sortTs: number; card: ReviewCard }
  | { kind: 'turn_history'; id: string; sortTs: number; turnCard: TurnHistoryCard }

export function normalizeDoneSubView(raw: unknown): DoneSubView {
  if (raw === 'all' || raw === 'done' || raw === 'turn_history' || raw === 'archived') return raw
  return DEFAULT_DONE_SUB_VIEW
}

/**
 * Normalizes a persisted Done sub-view preference while upgrading legacy default strings
 * (`'done'` / `'completed'` stored before the 4-way All sub-filter existed) to `'all'`.
 */
export function normalizePersistedDoneSubView(raw: unknown): DoneSubView {
  if (raw && typeof raw === 'object' && (raw as { version?: unknown }).version === 2) {
    return normalizeDoneSubView((raw as { view?: unknown }).view)
  }
  if (raw === 'turn_history' || raw === 'archived') return raw
  return DEFAULT_DONE_SUB_VIEW
}

/**
 * Idempotent view-layer deduplication for `TurnHistoryCard[]` (guards cached/wire snapshots
 * against legacy duplicate turn records with identical session/timestamp/reply).
 */
export function dedupeTurnHistoryCards(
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

/**
 * Builds the unified "All" presentation list for the Done tab by merging completed sessions
 * and non-archived historical turns in descending completion time order (strictly view-layer;
 * never mutates or mixes `triage-ledger-v3` and `turn-history-v3`).
 */
export function buildDoneUnifiedList(
  doneCards: readonly ReviewCard[],
  turnHistoryCards: readonly TurnHistoryCard[]
): DoneUnifiedListItem[] {
  const items: DoneUnifiedListItem[] = []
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

  for (const turnCard of dedupeTurnHistoryCards(turnHistoryCards)) {
    if (turnCard.turn.archivedAt != null || seenIds.has(turnCard.id)) continue
    // Item #398 Root Cause 1: exclude historical turns whose source session is currently active/running
    // from the default "Done -> All" feed so they never mislead users into thinking an active task was completed.
    // Users can still inspect them in the dedicated "Past Turns" (`turn_history`) sub-view.
    if (isTurnHistorySourceActive(turnCard)) continue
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
 * Sanitizes a persisted `board-view-cache-v1` snapshot during first-frame hydration so:
 * - Legacy `isTurnSnapshot: true` cards NEVER leak into `cards` (especially `done`) or `archivedCards`.
 * - `turnHistoryCards` is always normalized as an array.
 * - `counts` stays strictly consistent with Path B unified counts (`working === workingRoots`).
 */
export function sanitizeCachedBoardSnapshot(
  raw: BoardSnapshot | null | undefined
): BoardSnapshot | null {
  if (!raw || !Array.isArray(raw.cards)) return null
  const cleanCards = raw.cards.filter((c) => c && !c.isTurnSnapshot)
  const cleanArchived = Array.isArray(raw.archivedCards)
    ? raw.archivedCards.filter((c) => c && !c.isTurnSnapshot)
    : []
  const turnHistoryCards = dedupeTurnHistoryCards(
    Array.isArray(raw.turnHistoryCards) ? raw.turnHistoryCards : []
  )

  const rawCounts = raw.counts
  const reviewCards = cleanCards.filter((c) => c.bucket === 'review')
  const reviewCount = typeof rawCounts?.review === 'number' ? rawCounts.review : reviewCards.length
  const fallbackReadCount = reviewCards.filter(
    (c) => c.reviewReadState === 'read' || c.attention === 'read'
  ).length
  const reviewReadCount =
    typeof rawCounts?.reviewRead === 'number' ? rawCounts.reviewRead : fallbackReadCount
  const reviewUnreadCount =
    typeof rawCounts?.reviewUnread === 'number'
      ? rawCounts.reviewUnread
      : Math.max(0, reviewCount - reviewReadCount)
  const needsDecisionCount =
    typeof rawCounts?.needsDecision === 'number'
      ? rawCounts.needsDecision
      : cleanCards.filter((c) => c.bucket === 'review' && (c.needsDecision || c.kind === 'item')).length
  const snoozedCount =
    typeof rawCounts?.snoozed === 'number'
      ? rawCounts.snoozed
      : cleanCards.filter((c) => c.bucket === 'snoozed').length
  const doneCount = cleanCards.filter((c) => c.bucket === 'done').length

  const treeCounts = raw.workingTree?.counts
  const fallbackWorkingTotal = cleanCards.filter((c) => c.bucket === 'working').length
  const workingRoots =
    typeof treeCounts?.workingRoots === 'number'
      ? treeCounts.workingRoots
      : typeof rawCounts?.workingRoots === 'number'
        ? rawCounts.workingRoots
        : typeof rawCounts?.working === 'number'
          ? rawCounts.working
          : fallbackWorkingTotal
  const workingTotal =
    typeof treeCounts?.workingTotal === 'number'
      ? treeCounts.workingTotal
      : typeof rawCounts?.workingTotal === 'number'
        ? rawCounts.workingTotal
        : Math.max(workingRoots, fallbackWorkingTotal)
  const workingSubtasks =
    typeof treeCounts?.workingSubtasks === 'number'
      ? treeCounts.workingSubtasks
      : typeof rawCounts?.workingSubtasks === 'number'
        ? rawCounts.workingSubtasks
        : Math.max(0, workingTotal - workingRoots)

  return {
    ...raw,
    cards: cleanCards,
    archivedCards: cleanArchived,
    turnHistoryCards,
    counts: {
      review: reviewCount,
      reviewUnread: reviewUnreadCount,
      reviewRead: reviewReadCount,
      needsDecision: needsDecisionCount,
      working: workingRoots,
      workingRoots,
      workingSubtasks,
      workingTotal,
      snoozed: snoozedCount,
      done: doneCount,
      turnHistory: turnHistoryCards.length,
      archived: cleanArchived.length
    }
  }
}

/**
 * Resolves the 4 Review-Board tab odometer numbers from a single authoritative source:
 * - Unfiltered view: consumes `board.counts` verbatim (`counts.working === counts.workingRoots`),
 *   guaranteeing 100% parity with the bottom status bar and Hub topbar.
 * - Filtered view (search query or workspace filter active): reflects visible filtered matches
 *   for each bucket (`working` uses the filtered `ExecutionTree` root count).
 */
export function resolvePanelTabCounts(
  board: BoardSnapshot | null,
  filteredCards: readonly ReviewCard[],
  filteredWorkingSummary: Pick<RunningHierarchySummary, 'mainCount'> | null,
  isFiltered: boolean
): Record<ReviewBucket, number> {
  if (!board) {
    return { review: 0, working: 0, snoozed: 0, done: 0 }
  }
  if (!isFiltered) {
    const loadedDone = board.cards.reduce(
      (acc, c) => acc + (c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null ? 1 : 0),
      0
    )
    // Keep top Done tab aligned with the Done sub-bar when IPC 220KiB budget trims tail done cards.
    const effectiveDone = loadedDone > 0 && loadedDone < board.counts.done ? loadedDone : board.counts.done
    return {
      review: board.counts.review,
      working: board.counts.working,
      snoozed: board.counts.snoozed,
      done: effectiveDone
    }
  }
  let review = 0
  let snoozed = 0
  let done = 0
  let fallbackWorking = 0
  for (const c of filteredCards) {
    if (c.bucket === 'review') review += 1
    else if (c.bucket === 'snoozed') snoozed += 1
    else if (c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null) done += 1
    else if (c.bucket === 'working') fallbackWorking += 1
  }
  return {
    review,
    working: filteredWorkingSummary ? filteredWorkingSummary.mainCount : fallbackWorking,
    snoozed,
    done
  }
}

export function formatDoneTabTooltip(
  board: BoardSnapshot | null,
  isFiltered: boolean,
  locale: Locale = getLocale()
): string {
  if (!board || isFiltered) return ''
  const loadedDone = board.cards.reduce(
    (acc, c) => acc + (c.bucket === 'done' && !c.isTurnSnapshot && c.archivedAt == null ? 1 : 0),
    0
  )
  if (loadedDone > 0 && loadedDone < board.counts.done) {
    return t('panel.tab.doneTooltipTruncated', { total: board.counts.done, loaded: loadedDone }, locale)
  }
  return ''
}

/**
 * Renders the compact read-only attached summary block inside a `DecisionCard` when its
 * linked session also has an unread reply or hard interruption (lossless Path B collapse).
 */
export function renderDecisionLinkedSessionBlock(
  summary: LinkedSessionSummary | null | undefined,
  opts?: { locale?: Locale; busy?: boolean }
): string {
  if (!summary || !summary.sessionId) return ''
  const locale = opts?.locale ?? getLocale()
  const label = t('card.linkedSession.label', undefined, locale)
  const cleanTitle = localizeSentinelText(stripLegacyTitlePrefix(summary.title) || summary.title, locale) || summary.title
  const openBtnLabel = t('card.linkedSession.open', undefined, locale)
  const openBtnTitle = t('card.linkedSession.openTitle', { title: cleanTitle }, locale)
  const disabledAttr = opts?.busy ? ' disabled' : ''

  const healthBadgeHtml =
    summary.hasUnackedHardHealth && summary.health && summary.health.kind !== 'ok'
      ? `<span class="badge badge-danger decision-linked-alert">⚠ ${esc(
          interruptionLabel(summary.health.kind, locale) || summary.health.label || summary.health.kind
        )}</span>`
      : ''

  const previewText = (summary.replyPreview || '').replace(/\s+/g, ' ').trim()
  const bodyText = previewText ? compactSnippet(previewText, 120) : compactSnippet(cleanTitle, 80)

  return `
    <div class="decision-linked-session${summary.hasUnackedHardHealth ? ' is-alert' : ''}" data-linked-session="${esc(summary.sessionId)}">
      <div class="decision-linked-head">
        <span class="decision-linked-label">
          <i class="decision-linked-dot" aria-hidden="true"></i>
          <span>${esc(label)}</span>
          ${healthBadgeHtml}
        </span>
        <button
          class="decision-linked-open-btn"
          type="button"
          data-action="open"
          data-id="${esc(summary.sessionId)}"
          title="${esc(openBtnTitle)}"
          aria-label="${esc(openBtnTitle)}"${disabledAttr}
        >${esc(openBtnLabel)} →</button>
      </div>
      <div class="decision-linked-preview" title="${esc(previewText || cleanTitle)}">${esc(bodyText)}</div>
    </div>`
}

/**
 * True when a `TurnHistoryCard`'s underlying source session is currently live/running/waiting.
 */
export function isTurnHistorySourceActive(card: Pick<TurnHistoryCard, 'sourceSessionRunning' | 'sourceSessionLiveness'>): boolean {
  if (card.sourceSessionRunning) return true
  return card.sourceSessionLiveness != null && isRunningLiveness(card.sourceSessionLiveness)
}

/**
 * Filters non-archived `TurnHistoryCard[]` (deduplicated) by workspace/bot and search query
 * without touching `done` cards.
 */
export function filterTurnHistoryCards(
  turnHistoryCards: readonly TurnHistoryCard[] | undefined,
  query: string,
  workspaceFilter: string
): TurnHistoryCard[] {
  const deduped = dedupeTurnHistoryCards(turnHistoryCards).filter((tc) => tc.turn.archivedAt == null)
  if (deduped.length === 0) return []
  const wsFiltered =
    workspaceFilter === '__all__'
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

/**
 * Renders the compact Pending (`待处理`) sub-bar:
 * - Left: 3-way segmented filter (`All | Unread | Read`) covering active Pending items ONLY (never mixes Snoozed).
 * - Right (flush with card right edge): optional lightweight `Mark all read` button (hidden in Snoozed view)
 *   followed by the independent `⏸ Snoozed S` toggle pill anchored to the far right.
 * Calibrated to stay strictly single-row with zero wrap/overflow at 320px in both ZH and EN.
 */
export function renderPendingSubbar(opts: {
  subView: PendingSubView
  totalCount: number
  unreadCount: number
  readCount: number
  snoozedCount?: number
  snoozedPulse?: boolean
  markableUnreadCount?: number
  locale?: Locale
}): string {
  const locale = opts.locale ?? getLocale()
  const switchAria = esc(t('panel.review.pendingView.aria', undefined, locale))
  const allActive = opts.subView === 'all'
  const unreadActive = opts.subView === 'unread'
  const readActive = opts.subView === 'read'
  const snoozedActive = opts.subView === 'snoozed'
  const snoozedCount = Math.max(0, opts.snoozedCount ?? 0)

  const allLabel = esc(t('panel.review.pendingView.all', undefined, locale))
  const unreadLabel = esc(t('panel.review.pendingView.unread', undefined, locale))
  const readLabel = esc(t('panel.review.pendingView.read', undefined, locale))
  const snoozedLabel = esc(t('panel.review.pendingView.snoozed', undefined, locale))

  const allTitle = esc(t('panel.review.pendingView.allTitle', undefined, locale))
  const unreadTitle = esc(t('panel.review.pendingView.unreadTitle', undefined, locale))
  const readTitle = esc(t('panel.review.pendingView.readTitle', undefined, locale))
  const snoozedTitle = esc(
    t(snoozedActive ? 'panel.review.pendingView.snoozedBackTitle' : 'panel.review.pendingView.snoozedTitle', undefined, locale)
  )

  const unreadMuted = !unreadActive && opts.unreadCount === 0 ? ' is-muted' : ''
  const readMuted = !readActive && opts.readCount === 0 ? ' is-muted' : ''
  const snoozedMuted = !snoozedActive && snoozedCount === 0 ? ' is-muted' : ''
  const snoozedPulseCls = opts.snoozedPulse ? ' is-snooze-pulse' : ''

  const markable = opts.markableUnreadCount ?? opts.unreadCount
  const markAllReadTitle = esc(t('panel.review.section.markAllReadTitle', undefined, locale))
  const markAllReadBtn =
    !snoozedActive && opts.unreadCount > 0 && markable > 0
      ? `<button class="pending-mark-all-read-btn" type="button" data-action="mark-all-read" title="${markAllReadTitle}" aria-label="${markAllReadTitle}">${esc(t('panel.review.section.markAllRead', undefined, locale))}</button>`
      : ''

  return `
      <div class="subbar done-subbar pending-subbar" data-pending-subbar="1">
        <div class="done-view-switch pending-view-switch" role="tablist" aria-label="${switchAria}">
          <button class="done-view-btn${allActive ? ' is-active' : ''}" type="button" role="tab" data-action="set-pending-view" data-view="all" aria-selected="${allActive}" title="${allTitle}">
            <span>${allLabel}</span><span class="subbar-toggle-num">${opts.totalCount}</span>
          </button>
          <button class="done-view-btn${unreadActive ? ' is-active' : ''}${unreadMuted}" type="button" role="tab" data-action="set-pending-view" data-view="unread" aria-selected="${unreadActive}" title="${unreadTitle}">
            <span>${unreadLabel}</span><span class="subbar-toggle-num">${opts.unreadCount}</span>
          </button>
          <button class="done-view-btn${readActive ? ' is-active' : ''}${readMuted}" type="button" role="tab" data-action="set-pending-view" data-view="read" aria-selected="${readActive}" title="${readTitle}">
            <span>${readLabel}</span><span class="subbar-toggle-num">${opts.readCount}</span>
          </button>
        </div>
        <div class="pending-subbar-right">
          ${markAllReadBtn}
          <button class="pending-snoozed-btn${snoozedActive ? ' is-active' : ''}${snoozedMuted}${snoozedPulseCls}" type="button" data-action="toggle-pending-snoozed" data-view="snoozed" aria-pressed="${snoozedActive}" title="${snoozedTitle}" aria-label="${snoozedTitle}">
            <svg class="pending-snoozed-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.75 3.75v8.5M10.25 3.75v8.5" /></svg>
            <span>${snoozedLabel}</span><span class="subbar-toggle-num">${snoozedCount}</span>
          </button>
        </div>
      </div>`
}

export function renderPendingSubViewEmptyState(
  subView: Exclude<PendingSubView, 'all'>,
  locale: Locale = getLocale()
): string {
  const titleKey =
    subView === 'snoozed'
      ? 'panel.review.empty.snoozed.title'
      : subView === 'unread'
        ? 'panel.review.empty.pendingUnread.title'
        : 'panel.review.empty.pendingRead.title'
  const descKey =
    subView === 'snoozed'
      ? 'panel.review.empty.snoozed.desc'
      : subView === 'unread'
        ? 'panel.review.empty.pendingUnread.desc'
        : 'panel.review.empty.pendingRead.desc'
  return `
      <div class="empty-state">
        <div class="empty-title">${esc(t(titleKey, undefined, locale))}</div>
        <div class="empty-desc">${esc(t(descKey, undefined, locale))}</div>
        <button class="btn btn-xs" type="button" data-action="set-pending-view" data-view="all" style="margin-top:8px;">${esc(
          t('panel.review.pendingView.backAll', undefined, locale)
        )}</button>
      </div>`
}

/**
 * Renders the compact 4-way sub-view bar for the "Done" tab:
 * All (Done + Past Turns, excluding Archived) | Done | Past Turns (`turnHistory`) | Archived.
 * Active segment uses `cursor: default`; count badges use tabular numerals for zero width jitter.
 */
export function renderDoneSubbar(opts: {
  subView: DoneSubView
  allCount?: number
  doneCount: number
  turnHistoryCount: number
  archivedCount: number
  locale?: Locale
}): string {
  const locale = opts.locale ?? getLocale()
  const switchAria = esc(t('panel.review.doneView.aria', undefined, locale))
  const allCount = opts.allCount ?? opts.doneCount + opts.turnHistoryCount
  const allActive = opts.subView === 'all'
  const doneActive = opts.subView === 'done'
  const turnActive = opts.subView === 'turn_history'
  const archivedActive = opts.subView === 'archived'

  const allLabel = esc(t('panel.review.doneView.all', undefined, locale))
  const doneLabel = esc(t('panel.review.doneView.done', undefined, locale))
  const turnLabel = esc(t('panel.review.doneView.turnHistory', undefined, locale))
  const archivedLabel = esc(t('panel.review.doneView.archived', undefined, locale))

  const allTitle = esc(t('panel.review.doneAllToggleViewTitle', undefined, locale))
  const doneTitle = esc(t('panel.review.doneOnlyToggleViewTitle', undefined, locale))
  const turnTitle = esc(t('panel.review.turnHistoryToggleViewTitle', undefined, locale))
  const archivedTitle = esc(t('panel.review.archivedToggleViewTitle', undefined, locale))

  const doneMuted = !doneActive && opts.doneCount === 0 ? ' is-muted' : ''
  const turnMuted = !turnActive && opts.turnHistoryCount === 0 ? ' is-muted' : ''
  const archivedMuted = !archivedActive && opts.archivedCount === 0 ? ' is-muted' : ''

  return `
      <div class="subbar done-subbar">
        <div class="done-view-switch" role="tablist" aria-label="${switchAria}">
          <button class="done-view-btn${allActive ? ' is-active' : ''}" type="button" role="tab" data-action="set-done-view" data-view="all" aria-selected="${allActive}" title="${allTitle}">
            <span>${allLabel}</span><span class="subbar-toggle-num">${allCount}</span>
          </button>
          <button class="done-view-btn${doneActive ? ' is-active' : ''}${doneMuted}" type="button" role="tab" data-action="set-done-view" data-view="done" aria-selected="${doneActive}" title="${doneTitle}">
            <span>${doneLabel}</span><span class="subbar-toggle-num">${opts.doneCount}</span>
          </button>
          <button class="done-view-btn${turnActive ? ' is-active' : ''}${turnMuted}" type="button" role="tab" data-action="set-done-view" data-view="turn_history" aria-selected="${turnActive}" title="${turnTitle}">
            <span>${turnLabel}</span><span class="subbar-toggle-num">${opts.turnHistoryCount}</span>
          </button>
          <button class="done-view-btn${archivedActive ? ' is-active' : ''}${archivedMuted}" type="button" role="tab" data-action="set-done-view" data-view="archived" aria-selected="${archivedActive}" title="${archivedTitle}">
            <span>${archivedLabel}</span><span class="subbar-toggle-num">${opts.archivedCount}</span>
          </button>
        </div>
      </div>`
}

/**
 * Renders a single `TurnHistoryCard` in the dedicated "Past Turns" / unified "All" view.
 * Whole card clicks always locate that specific historical turn (`turnCard.id`) in its conversation.
 * When `sourceSessionRunning === true`, renders an interactive "Session running" badge button
 * (`data-action="open" data-id="<turn.sessionId>"`) to jump straight to the live bottom when desired.
 */
export function renderTurnHistoryCard(
  turnCard: TurnHistoryCard,
  opts?: {
    compact?: boolean
    searchQuery?: string
    locale?: Locale
    now?: number
    isCurrent?: boolean
  }
): string {
  const locale = opts?.locale ?? getLocale()
  const compact = Boolean(opts?.compact)
  const isCurrent = Boolean(opts?.isCurrent)
  const query = (opts?.searchQuery || '').trim()
  const now = opts?.now ?? Date.now()
  const { turn } = turnCard

  const sourceRunning = isTurnHistorySourceActive(turnCard)
  const openTargetId = turnCard.id
  const rawTitle = stripLegacyTitlePrefix(turn.title) || turn.title
  const displayTitle = localizeSentinelText(rawTitle, locale) || t('common.untitledChat', undefined, locale)
  const sourceLabel = turn.botName || localizeSentinelText(turn.workspace, locale) || turn.workspace
  const agentName = agentLabel(turn.agent, locale)
  const timeText = turn.completedAt > 0 ? formatDynamicTimePrefix(turn.completedAt, now, locale) : ''
  const timeTitle = turn.completedAt > 0 ? new Date(turn.completedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') : ''

  const openTitle = t('card.turnHistory.openTitle', { title: displayTitle }, locale)

  const titleHtml = renderHighlightedTitleText(displayTitle, query, null)
  const promptText = cleanCardPrompt(turn.prompt)
  const replyText = (turn.reply || '').replace(/\s+/g, ' ').trim()

  const promptHtml =
    !compact && promptText
      ? `<div class="card-prompt is-single-line"><span class="card-prompt-prefix">${esc(
          t('card.promptPrefix', undefined, locale)
        )}</span>${renderHighlightedPlainText(compactSnippet(promptText, 96), query)}</div>`
      : ''

  const replyHtml = replyText
    ? `<div class="preview-box"><div class="preview-text ${compact ? 'clamp-1' : 'clamp-2'}">${renderHighlightedPlainText(
        compactSnippet(replyText, compact ? 110 : 200),
        query
      )}</div></div>`
    : ''

  const botBadgeHtml = turn.isBotChat
    ? `<span class="badge badge-neutral turn-history-bot-badge">${esc(t('card.turnHistory.botBadge', undefined, locale))}</span>`
    : ''

  // Item #398 Root Cause 1: always keep the visible "Past turn" (`旧回合`) badge even when
  // the source session is currently running, adding a secondary jump pill beside it instead of replacing it.
  const pastTurnBadgeHtml = `<span class="badge badge-neutral">${esc(t('card.badge.pastTurn', undefined, locale))}</span>`
  const stateBadgeHtml = sourceRunning
    ? `${pastTurnBadgeHtml}<button class="badge badge-neutral turn-source-running-badge" type="button" data-action="open" data-id="${esc(
        turn.sessionId
      )}" data-source-running="1" title="${esc(
        t('card.badge.sourceSessionRunningTitle', undefined, locale)
      )}" aria-label="${esc(
        t('card.badge.sourceSessionRunningTitle', undefined, locale)
      )}"><span>${esc(
        t('card.badge.goToRunning', undefined, locale)
      )}</span></button>`
    : pastTurnBadgeHtml

  const classes = ['card', 'is-clickable', 'turn-history-card']
  if (compact) classes.push('compact')
  if (sourceRunning) classes.push('is-source-running')
  if (isCurrent) classes.push('is-current')

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(turnCard.id)}" data-turn-history-id="${esc(turnCard.id)}" data-source-session-id="${esc(turn.sessionId)}" data-card-open="${esc(openTargetId)}" role="button" tabindex="0" title="${esc(openTitle)}" aria-label="${esc(openTitle)}">
      <div class="card-meta">
        <div class="card-meta-main">
          ${timeText ? `<span class="card-meta-time" data-time-ts="${turn.completedAt}" title="${esc(timeTitle)}">${esc(timeText)}</span>` : ''}
          <span class="card-meta-left">${esc(sourceLabel)} · ${esc(agentName)}</span>
        </div>
        <div class="card-tags">
          ${botBadgeHtml}
          ${stateBadgeHtml}
        </div>
      </div>
      <div class="card-title" data-full-title="${esc(displayTitle)}" aria-label="${esc(displayTitle)}"><span class="title-text">${titleHtml}</span></div>
      ${promptHtml}
      ${replyHtml}
    </article>`
}

export function renderTurnHistoryEmptyState(locale: Locale = getLocale()): string {
  return `
      <div class="empty-state">
        <div class="empty-title">${esc(t('panel.review.turnHistoryEmptyTitle', undefined, locale))}</div>
        <div class="empty-desc">${esc(t('panel.review.turnHistoryEmptyDesc', undefined, locale))}</div>
        <button class="btn btn-xs" type="button" data-action="set-done-view" data-view="all" style="margin-top:8px;">${esc(
          t('panel.review.doneAllBackBtn', undefined, locale)
        )}</button>
      </div>`
}
