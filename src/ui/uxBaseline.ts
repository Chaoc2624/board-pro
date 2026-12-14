// Reusable Frontend UX Baseline primitives for Board Pro:
// - Layout-matched CSS shimmer Skeleton Screens (with reduced-motion fallback & ARIA status)
// - Inline field validation (specific actionable messages, aria-invalid, aria-describedby, role="alert")
// - Ref-counted Scroll Lock with lossless scrollTop restoration
// - Instant subsequent tooltip delay resolver (Emil Kowalski tooltip cadence)
import { getLocale, t, type Locale } from '../i18n/index'
import { esc } from './shared'

export const MAX_REPLY_TEXT_LENGTH = 12_000
export const MAX_TODO_TITLE_LENGTH = 200

// --- 1. Skeleton Screen Renderers ---

export function renderReviewListSkeleton(count = 3, opts?: { compact?: boolean; locale?: Locale }): string {
  const locale = opts?.locale ?? getLocale()
  const compact = Boolean(opts?.compact)
  const label = esc(t('panel.review.syncing', undefined, locale))
  const cards = Array.from({ length: Math.max(1, count) }, (_, i) => {
    const titleWidth = i % 2 === 0 ? '82%' : '68%'
    const line2Width = i % 2 === 0 ? '74%' : '58%'
    return `
      <div class="ux-skel-card${compact ? ' is-compact' : ''}" aria-hidden="true">
        <div class="ux-skel-row ux-skel-between">
          <span class="ux-skel-bar" style="width:46%;height:11px;"></span>
          <span class="ux-skel-pill" style="width:48px;height:18px;"></span>
        </div>
        <span class="ux-skel-bar" style="width:${titleWidth};height:14px;"></span>
        ${
          compact
            ? ''
            : `<div class="ux-skel-box">
                 <span class="ux-skel-bar" style="width:94%;height:11px;"></span>
                 <span class="ux-skel-bar" style="width:${line2Width};height:11px;"></span>
               </div>`
        }
        <div class="ux-skel-actions">
          <span class="ux-skel-btn"></span>
          <span class="ux-skel-btn"></span>
          <span class="ux-skel-icon-btn"></span>
        </div>
      </div>`
  }).join('')

  return `<div class="ux-skel-stack" role="status" aria-busy="true" aria-label="${label}">${cards}</div>`
}

export function renderCardDetailSkeleton(collapseBtnHtml: string, locale: Locale = getLocale()): string {
  const label = esc(t('card.replyLoading', undefined, locale))
  return `<div class="preview-loading-row ux-detail-skeleton" role="status" aria-busy="true" aria-label="${label}">
    <div class="ux-detail-skeleton-lines" aria-hidden="true">
      <span class="ux-skel-bar" style="width:96%;height:11px;"></span>
      <span class="ux-skel-bar" style="width:88%;height:11px;"></span>
      <span class="ux-skel-bar" style="width:64%;height:11px;"></span>
    </div>
    ${collapseBtnHtml}
  </div>`
}

export function renderWorklogListSkeleton(count = 3, locale: Locale = getLocale()): string {
  const label = esc(t('panel.worklog.loading', undefined, locale))
  const rows = Array.from({ length: Math.max(1, count) }, (_, i) => {
    const titleW = i % 2 === 0 ? '78%' : '62%'
    return `
      <div class="ux-skel-card is-compact" aria-hidden="true">
        <div class="ux-skel-row ux-skel-between">
          <span class="ux-skel-pill" style="width:84px;height:16px;"></span>
          <span class="ux-skel-pill" style="width:44px;height:16px;"></span>
        </div>
        <span class="ux-skel-bar" style="width:${titleW};height:13px;"></span>
        <span class="ux-skel-bar" style="width:90%;height:11px;"></span>
      </div>`
  }).join('')
  return `<div class="ux-skel-stack" role="status" aria-busy="true" aria-label="${label}">${rows}</div>`
}

export function renderTodoListSkeleton(count = 3, locale: Locale = getLocale()): string {
  const label = esc(t('panel.todo.loading', undefined, locale))
  const rows = Array.from({ length: Math.max(1, count) }, (_, i) => {
    const titleW = i % 2 === 0 ? '72%' : '84%'
    return `
      <div class="ux-skel-card is-compact" aria-hidden="true">
        <div class="ux-skel-row ux-skel-between">
          <span class="ux-skel-bar" style="width:${titleW};height:13px;"></span>
          <span class="ux-skel-pill" style="width:42px;height:16px;"></span>
        </div>
        <span class="ux-skel-bar" style="width:48%;height:11px;"></span>
        <div class="ux-skel-actions">
          <span class="ux-skel-btn" style="height:23px;"></span>
          <span class="ux-skel-btn" style="height:23px;"></span>
          <span class="ux-skel-icon-btn" style="height:23px;"></span>
        </div>
      </div>`
  }).join('')
  return `<div class="ux-skel-stack" role="status" aria-busy="true" aria-label="${label}">${rows}</div>`
}

export function renderHubSectionSkeleton(
  kind: 'room' | 'worklog' | 'summary' | 'todos',
  locale: Locale = getLocale(),
  extra?: { range?: string }
): string {
  const labelMap: Record<'room' | 'worklog' | 'summary' | 'todos', string> = {
    room: t('hub.room.connecting', undefined, locale),
    worklog: t('hub.worklog.loading', undefined, locale),
    summary: t('hub.summary.loading', { range: extra?.range || '' }, locale),
    todos: t('hub.todo.loading', undefined, locale)
  }
  const label = esc(labelMap[kind])

  if (kind === 'todos') {
    const cols = Array.from({ length: 4 }, () => `
      <div class="ux-skel-kanban-col" aria-hidden="true">
        <div class="ux-skel-row ux-skel-between">
          <span class="ux-skel-bar" style="width:68px;height:13px;"></span>
          <span class="ux-skel-pill" style="width:26px;height:18px;"></span>
        </div>
        <div class="ux-skel-card is-compact">
          <span class="ux-skel-bar" style="width:82%;height:13px;"></span>
          <span class="ux-skel-bar" style="width:54%;height:11px;"></span>
        </div>
        <div class="ux-skel-card is-compact">
          <span class="ux-skel-bar" style="width:68%;height:13px;"></span>
          <span class="ux-skel-bar" style="width:48%;height:11px;"></span>
        </div>
      </div>`).join('')
    return `<div class="ux-skel-kanban" role="status" aria-busy="true" aria-label="${label}">${cols}</div>`
  }

  if (kind === 'summary') {
    const kpis = Array.from({ length: 4 }, () => `
      <div class="ux-skel-kpi" aria-hidden="true">
        <span class="ux-skel-bar" style="width:52%;height:11px;"></span>
        <span class="ux-skel-bar" style="width:38%;height:22px;"></span>
        <span class="ux-skel-bar" style="width:74%;height:11px;"></span>
      </div>`).join('')
    return `
      <div class="ux-skel-hub" role="status" aria-busy="true" aria-label="${label}">
        <div class="ux-skel-kpi-grid">${kpis}</div>
        <div class="ux-skel-card" aria-hidden="true">
          <span class="ux-skel-bar" style="width:32%;height:14px;"></span>
          <span class="ux-skel-bar" style="width:94%;height:12px;"></span>
          <span class="ux-skel-bar" style="width:86%;height:12px;"></span>
          <span class="ux-skel-bar" style="width:78%;height:12px;"></span>
        </div>
      </div>`
  }

  const gridCards = Array.from({ length: 3 }, (_, i) => `
    <div class="ux-skel-card" aria-hidden="true">
      <div class="ux-skel-row ux-skel-between">
        <span class="ux-skel-pill" style="width:96px;height:18px;"></span>
        <span class="ux-skel-pill" style="width:56px;height:18px;"></span>
      </div>
      <span class="ux-skel-bar" style="width:${i % 2 === 0 ? '68%' : '56%'};height:15px;"></span>
      <span class="ux-skel-bar" style="width:92%;height:12px;"></span>
      <span class="ux-skel-bar" style="width:72%;height:12px;"></span>
    </div>`).join('')
  return `<div class="ux-skel-hub" role="status" aria-busy="true" aria-label="${label}">${gridCards}</div>`
}

// --- 2. Inline Validation Primitives ---

export type FieldValidationResult =
  | { ok: true; value: string }
  | { ok: false; code: 'empty' | 'too_long' | 'missing_selection'; message: string }

export function validateReplyText(
  raw: string,
  kind: 'reply' | 'decision',
  locale: Locale = getLocale()
): FieldValidationResult {
  const value = (raw || '').trim()
  if (!value) {
    return {
      ok: false,
      code: 'empty',
      message: t(kind === 'decision' ? 'validation.decisionEmpty' : 'validation.replyEmpty', undefined, locale)
    }
  }
  if (value.length > MAX_REPLY_TEXT_LENGTH) {
    return {
      ok: false,
      code: 'too_long',
      message: t('validation.textTooLong', { max: MAX_REPLY_TEXT_LENGTH }, locale)
    }
  }
  return { ok: true, value }
}

export function validateTodoTitle(raw: string, locale: Locale = getLocale()): FieldValidationResult {
  const value = (raw || '').trim()
  if (!value) {
    return {
      ok: false,
      code: 'empty',
      message: t('validation.todoTitleEmpty', undefined, locale)
    }
  }
  if (value.length > MAX_TODO_TITLE_LENGTH) {
    return {
      ok: false,
      code: 'too_long',
      message: t('validation.todoTitleTooLong', { max: MAX_TODO_TITLE_LENGTH }, locale)
    }
  }
  return { ok: true, value }
}

export function validateTodoWorkspace(workspaceId: string | null | undefined, locale: Locale = getLocale()): FieldValidationResult {
  const value = (workspaceId || '').trim()
  if (!value) {
    return {
      ok: false,
      code: 'missing_selection',
      message: t('validation.selectWorkspace', undefined, locale)
    }
  }
  return { ok: true, value }
}

export function buildFieldErrorId(scope: string, key: string): string {
  const safe = `${scope}-${key}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  return `err-${safe}`
}

export function renderInlineFieldError(errorId: string, message: string | null | undefined): string {
  const clean = (message || '').trim()
  if (!clean) return ''
  return `<div id="${esc(errorId)}" class="inline-field-error" role="alert">${esc(clean)}</div>`
}

// --- 3. Ref-Counted Scroll Lock (Scroll Chaining Protection helper) ---

export interface ScrollableContainerLike {
  scrollTop: number
  style: {
    overflowY?: string
  }
}

export interface ScrollLockController {
  lock(container: ScrollableContainerLike): void
  unlock(container: ScrollableContainerLike): void
  isLocked(container: ScrollableContainerLike): boolean
  getDepth(container: ScrollableContainerLike): number
}

/**
 * Ref-counted scroll lock for overlays/modals: locks a scroll container on first lock,
 * captures its `scrollTop` + previous `overflowY`, and losslessly restores both on final unlock.
 */
export function createScrollLock(): ScrollLockController {
  const state = new WeakMap<
    ScrollableContainerLike,
    { depth: number; savedScrollTop: number; prevOverflowY: string }
  >()

  return {
    lock(container: ScrollableContainerLike): void {
      const existing = state.get(container)
      if (existing) {
        existing.depth += 1
        return
      }
      const savedScrollTop = container.scrollTop
      const prevOverflowY = container.style.overflowY ?? ''
      state.set(container, { depth: 1, savedScrollTop, prevOverflowY })
      container.style.overflowY = 'hidden'
    },

    unlock(container: ScrollableContainerLike): void {
      const existing = state.get(container)
      if (!existing) return
      existing.depth -= 1
      if (existing.depth > 0) return
      state.delete(container)
      container.style.overflowY = existing.prevOverflowY
      container.scrollTop = existing.savedScrollTop
    },

    isLocked(container: ScrollableContainerLike): boolean {
      return (state.get(container)?.depth ?? 0) > 0
    },

    getDepth(container: ScrollableContainerLike): number {
      return state.get(container)?.depth ?? 0
    }
  }
}

// --- 4. Tooltip Instant-Handoff Cadence (Emil Design Engineering) ---

export const TOOLTIP_INITIAL_DELAY_MS = 200
export const TOOLTIP_INSTANT_WINDOW_MS = 300

/**
 * Skips initial tooltip delay when the user moves directly to an adjacent tooltip target
 * while another tooltip was open or closed within `instantWindowMs`.
 */
export function resolveTooltipOpenDelayMs(
  isCurrentlyVisible: boolean,
  lastHiddenAtMs: number,
  nowMs: number,
  initialDelayMs = TOOLTIP_INITIAL_DELAY_MS,
  instantWindowMs = TOOLTIP_INSTANT_WINDOW_MS
): number {
  if (isCurrentlyVisible) return 0
  if (lastHiddenAtMs > 0 && nowMs - lastHiddenAtMs <= instantWindowMs) return 0
  return initialDelayMs
}
