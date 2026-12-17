// Shared click/keyboard open interaction guards and review-tab card action renderers.
import type { ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { renderCardOpenButton } from './currentOpenGuard'
import { esc } from './shared'

export const CARD_CLICK_DRAG_THRESHOLD_PX = 5

/**
 * Interactive descendants inside a clickable card whose clicks must never trigger `card.open`.
 * Note: `<article data-card-open="..." role="button">` itself is excluded via `:not([data-card-open])`.
 */
export const CARD_OPEN_INTERACTIVE_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  'label',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[data-action]',
  '[data-quote-btn]',
  '[data-copy-path]',
  '[data-other-row]',
  '[data-other-input]',
  '[data-reply-input]',
  '[data-rename-input]',
  '[data-card-rename-wrap]',
  '[data-rs-card]',
  '[data-rs-search]',
  '[data-rs-slider]',
  '[data-subtask-drawer]',
  '[data-subtask-row]',
  '.btn-row',
  '.btn-grid',
  '.btn-nav-chip',
  '.btn-nav-chip-hit',
  '.card-head-actions',
  '.card-title-edit-btn',
  '.card-title-input',
  '.card-quote-btn',
  '.subtask-drawer',
  '.subtask-tree-row',
  '.subtask-steps-hit',
  '.subtask-steps-btn',
  '.subtask-quote-btn',
  '.subtask-quote-box',
  '.subtask-actions',
  '.subtask-resume-split',
  '.subtask-resume-btn',
  '.subtask-resume-caret',
  '.subtask-detail-actions',
  '.subtask-switcher-wrap',
  '.card-footer-actions',
  '.needs-you-footer-row',
  '.needs-you-composer-triage',
  '.needs-you-triage-btn',
  '.decision-linked-session',
  '.decision-linked-open-btn',
  '.split-btn',
  '.rs-panel',
  '.reply-box',
  '.task-steps-box',
  '.option-list',
  '.option-choice',
  '.multi-submit-row',
  '.preview-actions',
  '.inline-expand-tail',
  '.inline-expand-btn',
  '.inline-collapse-row',
  '[role="button"]:not([data-card-open])',
  '[role="radio"]',
  '[role="checkbox"]',
  '[role="option"]',
  '[role="slider"]'
].join(', ')

export interface ClosestCapableElement {
  closest(selector: string): unknown
  dataset?: Record<string, string | undefined>
}

interface NodeLikeWithParent {
  parentElement?: ClosestCapableElement | null
}

function asClosestElement(target: unknown): ClosestCapableElement | null {
  if (!target || typeof target !== 'object') return null
  if (typeof (target as ClosestCapableElement).closest === 'function') {
    return target as ClosestCapableElement
  }
  const parent = (target as NodeLikeWithParent).parentElement
  if (parent && typeof parent.closest === 'function') {
    return parent
  }
  return null
}

export function canRenameCardTitle(card: Pick<ReviewCard, 'kind'>): boolean {
  return card.kind !== 'item'
}

/**
 * Returns true when a review-bucket card is genuinely blocking on owner decision/approval
 * (Bot `Needs you` item or blocked/waiting/question session) and should be pinned above normal unread replies.
 */
export function isBlockingReviewCard(card: Pick<ReviewCard, 'kind' | 'needsDecision'>): boolean {
  return card.kind === 'item' || Boolean(card.needsDecision)
}

/**
 * Stably partitions unread/review cards so blocking decision cards stay pinned ahead of
 * non-blocking unread replies while preserving arrival order inside each tier.
 */
export function prioritizeBlockingReviewCards<T extends Pick<ReviewCard, 'kind' | 'needsDecision'>>(
  cards: readonly T[]
): T[] {
  const blocking: T[] = []
  const nonBlocking: T[] = []
  for (const card of cards) {
    if (isBlockingReviewCard(card)) blocking.push(card)
    else nonBlocking.push(card)
  }
  return blocking.length === 0 || nonBlocking.length === 0 ? [...cards] : [...blocking, ...nonBlocking]
}

export function isCardOpenInteractiveTarget(target: unknown): boolean {
  const el = asClosestElement(target)
  if (!el) return false
  return Boolean(el.closest(CARD_OPEN_INTERACTIVE_SELECTOR))
}

export function hasNonEmptySelection(selection: { toString(): string } | string | null | undefined): boolean {
  if (!selection) return false
  const text = typeof selection === 'string' ? selection : selection.toString()
  return text.length > 0
}

export interface CardPointerDownInput {
  button: number
  clientX: number
  clientY: number
  target: unknown
}

export interface CardPointerMoveInput {
  clientX: number
  clientY: number
}

export interface CardClickCheckInput {
  clientX: number
  clientY: number
  target: unknown
  selection?: { toString(): string } | string | null
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export interface CardPointerGestureTracker {
  onPointerDown(ev: CardPointerDownInput): void
  onPointerMove(ev: CardPointerMoveInput): void
  onPointerCancel(): void
  shouldOpenOnClick(ev: CardClickCheckInput): boolean
}

export function createCardPointerGestureTracker(
  thresholdPx = CARD_CLICK_DRAG_THRESHOLD_PX
): CardPointerGestureTracker {
  let down: {
    startX: number
    startY: number
    dragged: boolean
    startedInInteractive: boolean
  } | null = null

  const exceedsThreshold = (x1: number, y1: number, x2: number, y2: number): boolean =>
    Math.hypot(x2 - x1, y2 - y1) >= thresholdPx

  return {
    onPointerDown(ev) {
      if (ev.button !== 0) {
        down = null
        return
      }
      down = {
        startX: ev.clientX,
        startY: ev.clientY,
        dragged: false,
        startedInInteractive: isCardOpenInteractiveTarget(ev.target)
      }
    },

    onPointerMove(ev) {
      if (!down || down.dragged) return
      if (exceedsThreshold(down.startX, down.startY, ev.clientX, ev.clientY)) {
        down.dragged = true
      }
    },

    onPointerCancel() {
      down = null
    },

    shouldOpenOnClick(ev) {
      const prev = down
      down = null
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return false
      if (isCardOpenInteractiveTarget(ev.target)) return false
      if (hasNonEmptySelection(ev.selection)) return false
      if (prev) {
        if (prev.startedInInteractive) return false
        if (prev.dragged) return false
        if (exceedsThreshold(prev.startX, prev.startY, ev.clientX, ev.clientY)) return false
      }
      return true
    }
  }
}

export interface CardKeydownInput {
  key: string
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  target: unknown
}

/**
 * Keyboard open only triggers when focus is directly on the clickable card itself (`data-card-open`),
 * never when Enter/Space bubbles from buttons, inputs, or links inside the card.
 */
export function resolveCardOpenIdOnKeydown(ev: CardKeydownInput): string | null {
  if (ev.key !== 'Enter' && ev.key !== ' ') return null
  if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return null
  const el = ev.target as ClosestCapableElement | null
  const openId = el?.dataset?.cardOpen
  return openId || null
}

export interface ReviewCardActionRowOptions {
  isCurrent: boolean
  busy: boolean
  hasPendingQuestions: boolean
  hasInterruption: boolean
  resumeButtonHtml?: string
  /** 「切换额度并继续」 — rendered right after「继续」on quota-failed cards. */
  quotaSwitchHtml?: string
  locale?: Locale
}

export function renderReviewCardActionRow(
  card: Pick<ReviewCard, 'id' | 'needsDecision'>,
  opts: ReviewCardActionRowOptions
): string {
  const { isCurrent, busy, hasPendingQuestions, hasInterruption, resumeButtonHtml = '', quotaSwitchHtml = '' } = opts
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(card.id)
  const disabledAttr = busy ? 'disabled' : ''

  if (hasPendingQuestions) {
    return `<div class="btn-row">
         <div class="btn-grid cols-1">
           ${renderCardOpenButton(card.id, t('card.action.openToAnswer', undefined, locale), { isCurrent, busy, extraClass: 'btn-solid-danger' })}
         </div>
       </div>`
  }

  if (card.needsDecision) {
    return `<div class="btn-row">
         <div class="btn-grid cols-2">
           ${renderCardOpenButton(card.id, t('card.action.handle', undefined, locale), { isCurrent, busy, extraClass: 'btn-solid-danger' })}
           <button class="btn" type="button" data-action="open-reply" data-id="${idAttr}" ${disabledAttr}>${esc(t('card.action.quickReply', undefined, locale))}</button>
         </div>
       </div>`
  }

  if (hasInterruption) {
    const replyLbl = esc(t('card.action.reply', undefined, locale))
    const readLbl = esc(t(quotaSwitchHtml ? 'card.action.completeShort' : 'card.action.complete', undefined, locale))
    const readTitle = esc(t('card.action.completeTitle', undefined, locale))
    return `<div class="btn-row">
         <div class="btn-grid ${quotaSwitchHtml ? 'cols-quota' : 'cols-2'}">
           ${resumeButtonHtml}${quotaSwitchHtml}
           <button class="btn btn-mark-read" type="button" data-action="complete" data-id="${idAttr}" title="${readTitle}" aria-label="${readTitle}" ${disabledAttr}>${readLbl}</button>
         </div>
         <button class="icon-btn" type="button" data-action="open-reply" data-id="${idAttr}" title="${replyLbl}" aria-label="${replyLbl}" ${disabledAttr}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.8L3.5 14v-2.3H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /></svg>
         </button>
       </div>`
  }

  const snoozeLbl = esc(t('card.action.snooze', undefined, locale))
  const readLbl = esc(t('card.action.complete', undefined, locale))
  const readTitle = esc(t('card.action.completeTitle', undefined, locale))
  return `<div class="btn-row">
         <div class="btn-grid cols-2">
           <button class="btn btn-solid-success btn-mark-read" type="button" data-action="complete" data-id="${idAttr}" title="${readTitle}" aria-label="${readTitle}" ${disabledAttr}>${readLbl}</button>
           <button class="btn" type="button" data-action="open-reply" data-id="${idAttr}" ${disabledAttr}>${esc(t('card.action.reply', undefined, locale))}</button>
         </div>
         <button class="icon-btn" type="button" data-action="snooze" data-id="${idAttr}" title="${snoozeLbl}" aria-label="${snoozeLbl}" ${disabledAttr}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg>
         </button>
       </div>`
}

function renderNeedsYouTriageButtons(cardId: string, opts: { busy: boolean; locale: Locale }): string {
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy ? 'disabled' : ''
  const snoozeLbl = esc(t('card.action.snooze', undefined, opts.locale))
  const doneLbl = esc(t('card.action.markDoneShort', undefined, opts.locale))
  return `<button class="btn btn-ghost needs-you-triage-btn" type="button" data-action="snooze" data-id="${idAttr}" title="${snoozeLbl}" aria-label="${snoozeLbl}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg><span>${snoozeLbl}</span></button><button class="btn btn-ghost needs-you-triage-btn" type="button" data-action="complete" data-id="${idAttr}" title="${doneLbl}" aria-label="${doneLbl}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" /></svg><span>${doneLbl}</span></button>`
}

export function renderNeedsYouCardFooter(cardId: string, opts: { busy: boolean; locale?: Locale }): string {
  const locale = opts.locale ?? getLocale()
  const disabledAttr = opts.busy ? 'disabled' : ''
  return `<div class="btn-row needs-you-footer-row">
              <div class="btn-grid cols-1">
                <button class="btn needs-you-custom-btn" type="button" data-action="open-reply" data-id="${esc(cardId)}" ${disabledAttr}>${esc(t('card.action.customReply', undefined, locale))}</button>
              </div>
              <div class="needs-you-triage-group">${renderNeedsYouTriageButtons(cardId, { busy: opts.busy, locale })}</div>
            </div>`
}

export function renderNeedsYouComposerTriageRow(cardId: string, opts: { busy: boolean; locale?: Locale }): string {
  const locale = opts.locale ?? getLocale()
  return `<div class="needs-you-composer-triage">${renderNeedsYouTriageButtons(cardId, { busy: opts.busy, locale })}</div>`
}

export function renderDoneReopenIconButton(cardId: string, opts: { busy: boolean; locale?: Locale }): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy ? 'disabled' : ''
  const reopenLbl = esc(t('card.action.reopen', undefined, locale))
  return `<button class="icon-btn card-head-icon-btn card-reopen-btn" type="button" data-action="reopen" data-id="${idAttr}" title="${reopenLbl}" aria-label="${reopenLbl}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.4 3.4 2.4 6.4l3 3M2.8 6.4h6.4a3.2 3.2 0 1 1 0 6.4H6.8" /></svg></button>`
}

export function renderDoneArchiveIconButton(cardId: string, opts: { busy: boolean; locale?: Locale }): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy ? 'disabled' : ''
  const archiveLbl = esc(t('card.action.archive', undefined, locale))
  return `<button class="icon-btn card-head-icon-btn card-archive-btn" type="button" data-action="archive" data-id="${idAttr}" title="${archiveLbl}" aria-label="${archiveLbl}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 3.5h11.6v2.6H2.2zM3.4 6.1v6.2a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V6.1M6.4 8.9h3.2" /></svg></button>`
}

export function renderDoneHeaderActions(
  card: Pick<ReviewCard, 'id' | 'isTurnSnapshot'>,
  opts: { busy: boolean; locale?: Locale }
): string {
  const reopenHtml = card.isTurnSnapshot ? '' : renderDoneReopenIconButton(card.id, opts)
  const archiveHtml = renderDoneArchiveIconButton(card.id, opts)
  return `<div class="card-head-actions">${reopenHtml}${archiveHtml}</div>`
}

export interface DoneCardFooterOptions {
  busy: boolean
  resumeButtonHtml?: string
}

export function renderDoneCardFooter(
  card: Pick<ReviewCard, 'id' | 'isTurnSnapshot' | 'interruption'>,
  opts: DoneCardFooterOptions
): string {
  if (card.isTurnSnapshot || !card.interruption || !opts.resumeButtonHtml) return ''
  return `<div class="card-footer-compact"><div class="card-footer-actions">${opts.resumeButtonHtml}</div></div>`
}

export function renderSnoozedCardActionRow(card: Pick<ReviewCard, 'id'>, opts: { busy: boolean; locale?: Locale }): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(card.id)
  const disabledAttr = opts.busy ? 'disabled' : ''
  return `<div class="btn-row">
        <div class="btn-grid cols-2">
          <button class="btn" type="button" data-action="unsnooze" data-id="${idAttr}" ${disabledAttr}>${esc(t('card.action.unsnooze', undefined, locale))}</button>
          <button class="btn" type="button" data-action="complete" data-id="${idAttr}" ${disabledAttr}>${esc(t('card.action.markDone', undefined, locale))}</button>
        </div>
      </div>`
}

export type CardQuoteButtonState = 'idle' | 'quoting' | 'inserted' | 'copied'

export interface CardQuoteButtonOptions {
  state?: CardQuoteButtonState
  busy?: boolean
  locale?: Locale
}

/**
 * Renders the secondary inline Quote action button in a card's top-right eyebrow tags.
 * Strictly locked to 20px height to guarantee 0px vertical layout shift across idle/quoting/inserted/copied states.
 */
export function renderCardQuoteButton(cardId: string, opts: CardQuoteButtonOptions = {}): string {
  const locale = opts.locale ?? getLocale()
  const state = opts.state ?? 'idle'
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy || state === 'quoting' ? 'disabled' : ''
  const quoteLabel = t('card.action.quote', undefined, locale)
  const quoteTitle = t('card.action.quoteTitle', undefined, locale)

  const classes = ['card-quote-btn']
  if (state === 'quoting') classes.push('is-quoting')
  else if (state === 'inserted') classes.push('is-quoted')
  else if (state === 'copied') classes.push('is-copied')

  if (state === 'quoting') {
    const quotingText = t('card.action.quoting', undefined, locale)
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quotingText)}" aria-label="${esc(quotingText)}" aria-busy="true" ${disabledAttr}><svg class="quote-spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" class="quote-spin-track" /><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" class="quote-spin-arc" /></svg><span>${esc(quotingText)}</span></button>`
  }

  if (state === 'inserted' || state === 'copied') {
    const feedbackText =
      state === 'inserted'
        ? t('card.action.quoted', undefined, locale)
        : t('card.action.quoteCopied', undefined, locale)
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(feedbackText)}" aria-label="${esc(feedbackText)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" /></svg><span>${esc(feedbackText)}</span></button>`
  }

  return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quoteTitle)}" aria-label="${esc(quoteLabel)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.8h3.4v3.8H3.2V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9M9.4 7.8h3.4v3.8H9.4V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9" /></svg><span>${esc(quoteLabel)}</span></button>`
}
