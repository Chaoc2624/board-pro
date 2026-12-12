// Shared click/keyboard open interaction guards and review-tab card action renderers.
import type { ReviewCard } from '../protocol'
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
  '[data-copy-path]',
  '[data-other-row]',
  '[data-other-input]',
  '[data-reply-input]',
  '[data-rs-card]',
  '[data-rs-search]',
  '[data-rs-slider]',
  '.btn-row',
  '.btn-grid',
  '.split-btn',
  '.rs-panel',
  '.reply-box',
  '.task-steps-box',
  '.option-list',
  '.option-choice',
  '.multi-submit-row',
  '.preview-actions',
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
}

export function renderReviewCardActionRow(
  card: Pick<ReviewCard, 'id' | 'needsDecision'>,
  opts: ReviewCardActionRowOptions
): string {
  const { isCurrent, busy, hasPendingQuestions, hasInterruption, resumeButtonHtml = '' } = opts
  const idAttr = esc(card.id)
  const disabledAttr = busy ? 'disabled' : ''

  if (hasPendingQuestions) {
    return `<div class="btn-row">
         <div class="btn-grid cols-1">
           ${renderCardOpenButton(card.id, '去对话选择回答 →', { isCurrent, busy, extraClass: 'btn-solid-danger' })}
         </div>
       </div>`
  }

  if (card.needsDecision) {
    return `<div class="btn-row">
         <div class="btn-grid cols-2">
           ${renderCardOpenButton(card.id, '去处理', { isCurrent, busy, extraClass: 'btn-solid-danger' })}
           <button class="btn" type="button" data-action="open-reply" data-id="${idAttr}" ${disabledAttr}>快速回复</button>
         </div>
       </div>`
  }

  if (hasInterruption) {
    return `<div class="btn-row">
         <div class="btn-grid cols-2">
           ${resumeButtonHtml}
           <button class="btn" type="button" data-action="complete" data-id="${idAttr}" ${disabledAttr}>✓ 完成</button>
         </div>
         <button class="icon-btn" type="button" data-action="open-reply" data-id="${idAttr}" title="回复" aria-label="回复" ${disabledAttr}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.8L3.5 14v-2.3H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /></svg>
         </button>
       </div>`
  }

  return `<div class="btn-row">
         <div class="btn-grid cols-2">
           <button class="btn btn-solid-success" type="button" data-action="complete" data-id="${idAttr}" ${disabledAttr}>✓ 完成</button>
           <button class="btn" type="button" data-action="open-reply" data-id="${idAttr}" ${disabledAttr}>回复</button>
         </div>
         <button class="icon-btn" type="button" data-action="snooze" data-id="${idAttr}" title="暂缓" aria-label="暂缓" ${disabledAttr}>
           <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4v8M10 4v8" /></svg>
         </button>
       </div>`
}

export function renderNeedsYouCardFooter(cardId: string, opts: { busy: boolean }): string {
  return `<div class="btn-row">
              <div class="btn-grid cols-1">
                <button class="btn" type="button" data-action="open-reply" data-id="${esc(cardId)}" ${opts.busy ? 'disabled' : ''}>自定义回复</button>
              </div>
            </div>`
}
