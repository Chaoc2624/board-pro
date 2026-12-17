// Pure Path B UI view helpers:
// - Unified authoritative tab count resolution (zero secondary working-count overrides)
// - First-frame view cache sanitization (prevents legacy `isTurnSnapshot` leaks into Done)
// - Polymorphic DecisionCard collapsed `linkedSessionSummary` renderer
// - Independent "Past Turns" (`TurnHistoryCard`) sub-view filter, subbar, and card renderer
import { isRunningLiveness } from '../domain/types'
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

export type DoneSubView = 'done' | 'turn_history' | 'archived'

export function normalizeDoneSubView(raw: unknown): DoneSubView {
  if (raw === 'turn_history' || raw === 'archived') return raw
  return 'done'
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
  const turnHistoryCards = Array.isArray(raw.turnHistoryCards) ? raw.turnHistoryCards : []

  const rawCounts = raw.counts
  const reviewCount =
    typeof rawCounts?.review === 'number'
      ? rawCounts.review
      : cleanCards.filter((c) => c.bucket === 'review').length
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
    return {
      review: board.counts.review,
      working: board.counts.working,
      snoozed: board.counts.snoozed,
      done: board.counts.done
    }
  }
  let review = 0
  let snoozed = 0
  let done = 0
  let fallbackWorking = 0
  for (const c of filteredCards) {
    if (c.bucket === 'review') review += 1
    else if (c.bucket === 'snoozed') snoozed += 1
    else if (c.bucket === 'done') done += 1
    else if (c.bucket === 'working') fallbackWorking += 1
  }
  return {
    review,
    working: filteredWorkingSummary ? filteredWorkingSummary.mainCount : fallbackWorking,
    snoozed,
    done
  }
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
 * Filters `TurnHistoryCard[]` by workspace/bot and search query without touching `done` cards.
 */
export function filterTurnHistoryCards(
  turnHistoryCards: readonly TurnHistoryCard[] | undefined,
  query: string,
  workspaceFilter: string
): TurnHistoryCard[] {
  if (!turnHistoryCards || turnHistoryCards.length === 0) return []
  const wsFiltered =
    workspaceFilter === '__all__'
      ? [...turnHistoryCards]
      : turnHistoryCards.filter(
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
 * Renders the compact 3-way sub-view bar for the "Done" tab:
 * Done (pure completed) | Past Turns (`turnHistory`) | Archived.
 * Active segment uses `cursor: default`; count badges use tabular numerals for zero width jitter.
 */
export function renderDoneSubbar(opts: {
  subView: DoneSubView
  doneCount: number
  turnHistoryCount: number
  archivedCount: number
  locale?: Locale
}): string {
  const locale = opts.locale ?? getLocale()
  const switchAria = esc(t('panel.review.doneView.aria', undefined, locale))
  const doneActive = opts.subView === 'done'
  const turnActive = opts.subView === 'turn_history'
  const archivedActive = opts.subView === 'archived'

  const doneLabel = esc(t('panel.review.doneView.done', undefined, locale))
  const turnLabel = esc(t('panel.review.doneView.turnHistory', undefined, locale))
  const archivedLabel = esc(t('panel.review.doneView.archived', undefined, locale))

  const turnTitle = esc(t('panel.review.turnHistoryToggleViewTitle', undefined, locale))
  const archivedTitle = esc(t('panel.review.archivedToggleViewTitle', undefined, locale))

  const turnMuted = !turnActive && opts.turnHistoryCount === 0 ? ' is-muted' : ''
  const archivedMuted = !archivedActive && opts.archivedCount === 0 ? ' is-muted' : ''

  return `
      <div class="subbar done-subbar">
        <div class="done-view-switch" role="tablist" aria-label="${switchAria}">
          <button class="done-view-btn${doneActive ? ' is-active' : ''}" type="button" role="tab" data-action="set-done-view" data-view="done" aria-selected="${doneActive}">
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
 * Renders a single `TurnHistoryCard` in the dedicated "Past Turns" view.
 * Whole card clicks straight through (no redundant "View" button):
 * - When `sourceSessionRunning === true` (or live liveness), highlights "Session running" badge
 *   and jumps directly to the live running source session (`turn.sessionId`).
 * - Otherwise opens the historical turn (`turn.id`) in its conversation.
 */
export function renderTurnHistoryCard(
  turnCard: TurnHistoryCard,
  opts?: {
    compact?: boolean
    searchQuery?: string
    locale?: Locale
    now?: number
  }
): string {
  const locale = opts?.locale ?? getLocale()
  const compact = Boolean(opts?.compact)
  const query = (opts?.searchQuery || '').trim()
  const now = opts?.now ?? Date.now()
  const { turn } = turnCard

  const sourceRunning = isTurnHistorySourceActive(turnCard)
  const openTargetId = sourceRunning ? turn.sessionId : turnCard.id
  const rawTitle = stripLegacyTitlePrefix(turn.title) || turn.title
  const displayTitle = localizeSentinelText(rawTitle, locale) || t('common.untitledChat', undefined, locale)
  const sourceLabel = turn.botName || localizeSentinelText(turn.workspace, locale) || turn.workspace
  const agentName = agentLabel(turn.agent, locale)
  const timeText = turn.completedAt > 0 ? formatDynamicTimePrefix(turn.completedAt, now, locale) : ''
  const timeTitle = turn.completedAt > 0 ? new Date(turn.completedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') : ''

  const openTitle = sourceRunning
    ? t('card.badge.sourceSessionRunningTitle', undefined, locale)
    : t('card.turnHistory.openTitle', { title: displayTitle }, locale)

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

  const stateBadgeHtml = sourceRunning
    ? `<span class="badge badge-running turn-source-running-badge" data-source-running="1" title="${esc(
        t('card.badge.sourceSessionRunningTitle', undefined, locale)
      )}"><i class="dot" aria-hidden="true"></i><span>${esc(
        t('card.badge.sourceSessionRunning', undefined, locale)
      )}</span></span>`
    : `<span class="badge badge-neutral">${esc(t('card.badge.pastTurn', undefined, locale))}</span>`

  const classes = ['card', 'is-clickable', 'turn-history-card']
  if (compact) classes.push('compact')
  if (sourceRunning) classes.push('is-source-running')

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
        <button class="btn btn-xs" type="button" data-action="set-done-view" data-view="done" style="margin-top:8px;">${esc(
          t('panel.review.archivedBackBtn', undefined, locale)
        )}</button>
      </div>`
}
