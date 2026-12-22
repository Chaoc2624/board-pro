// Shared click/keyboard open interaction guards and review-tab card action renderers.
import type { ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { renderCardOpenButton } from './currentOpenGuard'
import { esc } from './shared'
import { buildFieldErrorId, renderInlineFieldError } from './uxBaseline'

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
  '[data-working-done-btn]',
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
  '.subtask-toggle-bar',
  '.card-head-actions',
  '.card-title-edit-btn',
  '.card-title-input',
  '.card-quote-btn',
  '.card-working-done-btn',
  '.card-mark-unread-btn',
  '.pending-subbar',
  '.pending-subbar-right',
  '.pending-mark-all-read-btn',
  '.pending-snoozed-btn',
  '.pending-batch-bar',
  '.subtask-drawer',
  '.subtask-tree-row',
  '.subtask-children-hit',
  '.subtask-children-btn',
  '.subtask-steps-toggle',
  '.subtask-steps-hit',
  '.subtask-steps-btn',
  '.subtask-quote-btn',
  '.subtask-quote-box',
  '.subtask-actions',
  '.subtask-resume-actions',
  '.subtask-resume-btn',
  '.subtask-switch-btn',
  '.subtask-detail-actions',
  '.subtask-switcher-wrap',
  '.card-footer-actions',
  '.btn-quota-switch',
  '.needs-you-footer-row',
  '.needs-you-composer-triage',
  '.needs-you-triage-btn',
  '.decision-linked-session',
  '.decision-linked-open-btn',
  '.rs-panel',
  '.reply-box',
  '.reply-footer',
  '.reply-direct-bar',
  '.reply-submit-wrap',
  '.reply-snooze-btn',
  '.task-steps-toggle',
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

/**
 * Interactive descendants inside a clickable subtask block (`[data-subtask-open]`) whose clicks
 * must never trigger whole-subtask-block navigation.
 */
export const SUBTASK_OPEN_INTERACTIVE_SELECTOR = [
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
  '[data-working-done-btn]',
  '[data-copy-path]',
  '[data-rs-card]',
  '[data-rs-search]',
  '[data-rs-slider]',
  '.subtask-children-hit',
  '.subtask-children-btn',
  '.task-steps-toggle',
  '.subtask-steps-toggle',
  '.subtask-steps-hit',
  '.subtask-steps-btn',
  '.subtask-quote-btn',
  '.subtask-quote-box',
  '.subtask-actions',
  '.subtask-resume-actions',
  '.subtask-resume-btn',
  '.subtask-switch-btn',
  '.subtask-detail-actions',
  '.subtask-switcher-wrap',
  '[role="button"]:not([data-subtask-open]):not([data-card-open])',
  '[role="radio"]',
  '[role="checkbox"]',
  '[role="option"]',
  '[role="slider"]'
].join(', ')

export interface ClosestCapableElement {
  closest(selector: string): unknown
  matches?(selector: string): boolean
  parentElement?: ClosestCapableElement | null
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

export function findClosestSubtaskOpenEl(target: unknown): ClosestCapableElement | null {
  const el = asClosestElement(target)
  if (!el) return null
  const found = el.closest('[data-subtask-open]')
  return found && typeof found === 'object' ? (found as ClosestCapableElement) : null
}

/**
 * Returns true when `target` lies inside an independent interactive control strictly within
 * `boundaryEl` (defaults to the nearest `[data-subtask-open]` ancestor). Never leaks out to
 * outer `[data-card-open]` or ancestor `[data-subtask-open]` containers.
 */
export function isSubtaskOpenInteractiveTarget(
  target: unknown,
  boundaryEl?: ClosestCapableElement | null
): boolean {
  const el = asClosestElement(target)
  if (!el) return false
  const boundary = boundaryEl === undefined ? findClosestSubtaskOpenEl(el) : boundaryEl
  if (boundary && el === boundary) return false

  if (boundary && typeof el.matches === 'function') {
    let cur: ClosestCapableElement | null = el
    while (cur && cur !== boundary) {
      if (cur.matches?.(SUBTASK_OPEN_INTERACTIVE_SELECTOR)) return true
      cur = cur.parentElement ?? null
    }
    return false
  }

  const hit = el.closest(SUBTASK_OPEN_INTERACTIVE_SELECTOR)
  if (!hit || typeof hit !== 'object') return false
  const hitEl = hit as ClosestCapableElement
  if (boundary) {
    if (hitEl === boundary) return false
    const hitBoundary = typeof hitEl.closest === 'function' ? hitEl.closest('[data-subtask-open]') : null
    if (hitBoundary && hitBoundary !== boundary) return false
  }
  return true
}

export function hasNonEmptySelection(selection: { toString(): string } | string | null | undefined): boolean {
  if (!selection) return false
  const text = typeof selection === 'string' ? selection : selection.toString()
  return text.trim().length > 0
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

export interface ResolvedClickOpenTarget {
  kind: 'subtask' | 'card'
  id: string
}

export interface CardPointerGestureTracker {
  onPointerDown(ev: CardPointerDownInput): void
  onPointerMove(ev: CardPointerMoveInput): void
  onPointerCancel(): void
  shouldOpenOnClick(ev: CardClickCheckInput): boolean
  shouldOpenSubtaskOnClick(ev: CardClickCheckInput): string | null
  resolveOpenTargetOnClick(ev: CardClickCheckInput): ResolvedClickOpenTarget | null
}

export function createCardPointerGestureTracker(
  thresholdPx = CARD_CLICK_DRAG_THRESHOLD_PX
): CardPointerGestureTracker {
  let down: {
    startX: number
    startY: number
    dragged: boolean
    startedInInteractive: boolean
    startedSubtaskEl: ClosestCapableElement | null
    startedInSubtaskInteractive: boolean
  } | null = null

  const exceedsThreshold = (x1: number, y1: number, x2: number, y2: number): boolean =>
    Math.hypot(x2 - x1, y2 - y1) >= thresholdPx

  const evaluateSubtaskClick = (
    ev: CardClickCheckInput,
    prev: typeof down
  ): string | null => {
    const subtaskEl = findClosestSubtaskOpenEl(ev.target)
    const openId = (subtaskEl?.dataset?.subtaskOpen || '').trim()
    if (!subtaskEl || !openId) return null
    if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return null
    if (isSubtaskOpenInteractiveTarget(ev.target, subtaskEl)) return null
    if (hasNonEmptySelection(ev.selection)) return null
    if (prev) {
      if (prev.startedInSubtaskInteractive) return null
      if (prev.startedSubtaskEl && prev.startedSubtaskEl !== subtaskEl) return null
      if (prev.dragged) return null
      if (exceedsThreshold(prev.startX, prev.startY, ev.clientX, ev.clientY)) return null
    }
    return openId
  }

  const evaluateCardClick = (
    ev: CardClickCheckInput,
    prev: typeof down
  ): boolean => {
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

  return {
    onPointerDown(ev) {
      if (ev.button !== 0) {
        down = null
        return
      }
      const startedSubtaskEl = findClosestSubtaskOpenEl(ev.target)
      down = {
        startX: ev.clientX,
        startY: ev.clientY,
        dragged: false,
        startedInInteractive: isCardOpenInteractiveTarget(ev.target),
        startedSubtaskEl,
        startedInSubtaskInteractive: startedSubtaskEl
          ? isSubtaskOpenInteractiveTarget(ev.target, startedSubtaskEl)
          : false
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
      return evaluateCardClick(ev, prev)
    },

    shouldOpenSubtaskOnClick(ev) {
      const prev = down
      down = null
      return evaluateSubtaskClick(ev, prev)
    },

    resolveOpenTargetOnClick(ev) {
      const prev = down
      down = null
      if (findClosestSubtaskOpenEl(ev.target)) {
        const subtaskId = evaluateSubtaskClick(ev, prev)
        return subtaskId ? { kind: 'subtask', id: subtaskId } : null
      }
      if (!evaluateCardClick(ev, prev)) return null
      const el = asClosestElement(ev.target)
      const cardEl = el?.closest('[data-card-open]') as ClosestCapableElement | null
      const cardId = (cardEl?.dataset?.cardOpen || '').trim()
      return cardId ? { kind: 'card', id: cardId } : null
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

/**
 * Keyboard open only triggers when focus is directly on a clickable subtask block (`[data-subtask-open]`),
 * never when Enter/Space bubbles from inner buttons, links, or inputs.
 */
export function resolveSubtaskOpenIdOnKeydown(ev: CardKeydownInput): string | null {
  if (ev.key !== 'Enter' && ev.key !== ' ') return null
  if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return null
  const el = ev.target as ClosestCapableElement | null
  const openId = (el?.dataset?.subtaskOpen || '').trim()
  return openId || null
}

export interface DirectReplyComposerOptions {
  draft?: string
  busy?: boolean
  fieldError?: string
  /** Retained for caller compatibility; unread and read-pending share the exact same 2-CTA footer for 0px shift. */
  isReadPending?: boolean
  locale?: Locale
}

export function hasNonEmptyReplyDraft(draft: string | null | undefined): boolean {
  return Boolean(draft && draft.trim().length > 0)
}

export function renderDirectReplyComposer(cardId: string, opts: DirectReplyComposerOptions = {}): string {
  const locale = opts.locale ?? getLocale()
  const draft = opts.draft ?? ''
  const busy = Boolean(opts.busy)
  const fieldErr = opts.fieldError ?? ''
  const hasText = hasNonEmptyReplyDraft(draft)
  const submitDisabled = busy || !hasText
  const idAttr = esc(cardId)
  const disabledAttr = busy ? 'disabled' : ''
  const errId = buildFieldErrorId('reply', cardId)
  const invalidAttrs = fieldErr ? ` aria-invalid="true" aria-describedby="${esc(errId)}"` : ''
  const placeholder = t('card.replyPlaceholder', undefined, locale)
  const shortcutText = t('card.replyShortcut', undefined, locale)
  const shortcutAttr = esc(shortcutText)
  const snoozeLbl = esc(t('card.action.snooze', undefined, locale))
  const submitLabel = busy ? t('card.replySending', undefined, locale) : t('card.replySend', undefined, locale)

  // Both unread and read-pending cards share the unified 2-CTA row (✓ Done + Send) + right Snooze icon
  // so opening an unread card transitions read state in place with strictly 0px layout shift.
  const doneLbl = esc(t('card.action.complete', undefined, locale))
  const doneTitle = esc(t('card.action.completeTitle', undefined, locale))
  const doneBtnClass = hasText
    ? 'btn btn-mark-read reply-read-btn is-secondary'
    : 'btn btn-solid-success btn-mark-read reply-read-btn'
  const leftButtonsHtml = `<button class="${doneBtnClass}" type="button" data-action="complete" data-id="${idAttr}" data-reply-read="${idAttr}" title="${doneTitle}" aria-label="${doneTitle}" ${disabledAttr}>${doneLbl}</button>`
  return `<div class="reply-box reply-box-direct">
      <textarea
        class="textarea-input reply-direct-input${fieldErr ? ' is-field-invalid' : ''}"
        rows="2"
        data-reply-input="${idAttr}"
        data-reply-direct="1"
        placeholder="${esc(placeholder)}"
        title="${shortcutAttr}"${invalidAttrs}
        ${disabledAttr}
      >${esc(draft)}</textarea>
      ${renderInlineFieldError(errId, fieldErr)}
      <div class="reply-direct-bar">
        ${leftButtonsHtml}
        <span class="reply-submit-wrap" data-hover-tooltip="${shortcutAttr}" title="${shortcutAttr}">
          <button class="btn btn-solid-accent reply-submit-btn" type="button" data-action="submit-reply" data-id="${idAttr}" data-reply-submit="${idAttr}" title="${shortcutAttr}" ${submitDisabled ? 'disabled' : ''}>${esc(submitLabel)}</button>
        </span>
        <button class="icon-btn reply-snooze-btn" type="button" data-action="snooze" data-id="${idAttr}" data-hover-tooltip="${snoozeLbl}" title="${snoozeLbl}" aria-label="${snoozeLbl}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg></button>
      </div>
    </div>`
}

export function renderMarkUnreadIconButton(
  cardId: string,
  opts: { busy?: boolean; locale?: Locale } = {}
): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy ? 'disabled' : ''
  const label = t('card.action.markUnread', undefined, locale)
  const title = t('card.action.markUnreadTitle', undefined, locale)
  return `<button class="icon-btn card-head-icon-btn card-mark-unread-btn" type="button" data-action="mark-unread" data-id="${idAttr}" data-hover-tooltip="${esc(label)}" title="${esc(title)}" aria-label="${esc(label)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3.25H3a1.25 1.25 0 0 0-1.25 1.25v7A1.25 1.25 0 0 0 3 12.75h10a1.25 1.25 0 0 0 1.25-1.25V7.25" /><path d="M2.1 4.4 8 8.35l2.5-1.7" /><circle class="mail-unread-dot" cx="12.75" cy="3.75" r="2.15" /></svg></button>`
}

export interface ReviewCardActionRowOptions {
  isCurrent: boolean
  busy: boolean
  hasPendingQuestions: boolean
  hasInterruption: boolean
  isReadPending?: boolean
  resumeButtonHtml?: string
  /** 「切换额度并继续」 — rendered right after「继续」on quota-failed cards. */
  quotaSwitchHtml?: string
  replyDraft?: string
  replyFieldError?: string
  locale?: Locale
}

export function renderReviewCardActionRow(
  card: Pick<ReviewCard, 'id' | 'needsDecision'>,
  opts: ReviewCardActionRowOptions
): string {
  const {
    isCurrent,
    busy,
    hasPendingQuestions,
    hasInterruption,
    isReadPending = false,
    resumeButtonHtml = '',
    quotaSwitchHtml = ''
  } = opts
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
    const doneLbl = esc(t(quotaSwitchHtml ? 'card.action.completeShort' : 'card.action.complete', undefined, locale))
    const doneTitle = esc(t('card.action.completeTitle', undefined, locale))
    return `<div class="btn-row">
         <div class="btn-grid ${quotaSwitchHtml ? 'cols-quota' : 'cols-2'}">
           ${resumeButtonHtml}${quotaSwitchHtml}
           <button class="btn btn-mark-read" type="button" data-action="complete" data-id="${idAttr}" title="${doneTitle}" aria-label="${doneTitle}" ${disabledAttr}>${doneLbl}</button>
         </div>
         <button class="icon-btn" type="button" data-action="open-reply" data-id="${idAttr}" title="${replyLbl}" aria-label="${replyLbl}" ${disabledAttr}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.8L3.5 14v-2.3H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /></svg>
         </button>
       </div>`
  }

  return renderDirectReplyComposer(card.id, {
    draft: opts.replyDraft,
    busy,
    fieldError: opts.replyFieldError,
    isReadPending,
    locale
  })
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
  /** 「切换额度并继续 / 切换模型并继续」— opens the searchable model picker modal directly. */
  quotaSwitchHtml?: string
}

export function renderDoneCardFooter(
  card: Pick<ReviewCard, 'id' | 'isTurnSnapshot' | 'interruption'>,
  opts: DoneCardFooterOptions
): string {
  if (card.isTurnSnapshot || !card.interruption || !opts.resumeButtonHtml) return ''
  return `<div class="card-footer-compact"><div class="card-footer-actions">${opts.resumeButtonHtml}${opts.quotaSwitchHtml || ''}</div></div>`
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
 * Renders the ghost icon-only Quote action button in a card's top-right eyebrow tags.
 * Stays ultra-quiet until card hover/focus/active and locks to 20px height for 0px vertical layout shift.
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
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quotingText)}" aria-label="${esc(quotingText)}" aria-busy="true" ${disabledAttr}><svg class="quote-spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" class="quote-spin-track" /><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" class="quote-spin-arc" /></svg></button>`
  }

  if (state === 'inserted' || state === 'copied') {
    const feedbackText =
      state === 'inserted'
        ? t('card.action.quoted', undefined, locale)
        : t('card.action.quoteCopied', undefined, locale)
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(feedbackText)}" aria-label="${esc(feedbackText)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" /></svg></button>`
  }

  return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quoteTitle)}" aria-label="${esc(quoteLabel)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.8h3.4v3.8H3.2V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9M9.4 7.8h3.4v3.8H9.4V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9" /></svg></button>`
}

export const WORKING_DONE_CONFIRM_MS = 3_000
export const WORKING_DONE_DIRECT_AGE_MS = 30 * 60 * 1000

export interface WorkingDoneConfirmContext {
  /** Active running child subtask count (excluding failed/interrupted subtasks). */
  runningChildCount?: number
  /** True when the working card itself is hard-interrupted. */
  isSelfInterrupted?: boolean
  /** Wall-clock timestamp for deterministic duration evaluation. */
  now?: number
}

/**
 * Returns true when clicking the subtle Working Done icon requires a 3-second in-place second click:
 * - Genuinely running self (`rawState === 'working'` and elapsed < 30m) without hard interruption, OR
 * - Has active running child subtasks (`runningChildCount > 0`).
 * Waiting-only (`waiting_external` / idle bg-wait), self-interrupted, or stuck >= 30m cards complete in 1 click.
 */
export function shouldConfirmWorkingDone(
  card: Partial<
    Pick<
      ReviewCard,
      'rawState' | 'workingPhase' | 'waitingForChildren' | 'waitingForExternal' | 'workingSinceAt' | 'updatedAt'
    >
  >,
  ctx: WorkingDoneConfirmContext = {}
): boolean {
  if (ctx.isSelfInterrupted) return false
  if ((ctx.runningChildCount ?? 0) > 0) return true
  const isWaitingOnly =
    card.workingPhase === 'waiting_children' ||
    Boolean(card.waitingForExternal) ||
    (Boolean(card.waitingForChildren) && card.rawState !== 'working')
  if (isWaitingOnly) return false
  if (card.rawState !== 'working') return false
  const now = ctx.now ?? Date.now()
  const sinceMs = card.workingSinceAt || card.updatedAt || 0
  if (sinceMs > 0 && now - sinceMs >= WORKING_DONE_DIRECT_AGE_MS) return false
  return true
}

export interface WorkingCardDoneButtonOptions {
  confirming?: boolean
  needsConfirm?: boolean
  busy?: boolean
  locale?: Locale
}

/**
 * Renders the ultra-quiet ghost Done icon button in a Working card's top-right `.card-tags`.
 * Invisible at rest (`opacity: 0; pointer-events: none`), reveals on card hover/focus, and supports
 * an in-place 3s amber confirmation state for genuinely active tasks with zero layout shift.
 */
export function renderWorkingCardDoneButton(
  cardId: string,
  opts: WorkingCardDoneButtonOptions = {}
): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(cardId)
  const confirming = Boolean(opts.confirming)
  const needsConfirm = Boolean(opts.needsConfirm)
  const disabledAttr = opts.busy ? 'disabled' : ''
  const classes = ['card-working-done-btn']
  if (confirming) classes.push('is-confirming')
  const label = confirming
    ? t('card.action.completeWorkingConfirm', undefined, locale)
    : t('card.action.completeWorking', undefined, locale)
  const title = confirming
    ? t('card.action.completeWorkingConfirmTitle', undefined, locale)
    : t('card.action.completeWorkingTitle', undefined, locale)
  return `<button class="${classes.join(' ')}" type="button" data-action="complete-working" data-working-done-btn="1" data-id="${idAttr}" data-needs-confirm="${needsConfirm ? '1' : '0'}" data-confirm-armed="${confirming ? '1' : '0'}" title="${esc(title)}" aria-label="${esc(label)}" ${disabledAttr}><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" /><path d="M5.6 8.2 7.3 9.9 10.6 6.4" /></svg></button>`
}
