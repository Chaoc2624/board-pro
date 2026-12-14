// Pure & lightweight scroll-anchor preservation and pointer-focus jump guard for Board Pro lists.
// Solves two root causes of list jumping:
// 1. Clicking a `tabindex="0"` card near the viewport edge causes Chromium to auto-scroll the container on focus.
// 2. Background polls inserting new cards above the viewport (or changing card heights) shift the card the user is reading.

export const SCROLL_TOP_PIN_THRESHOLD_PX = 8
export const POINTER_FOCUS_GUARD_WINDOW_MS = 180

export interface CardRectLike {
  cardId: string
  top: number
  bottom: number
}

export interface CapturedScrollAnchor {
  mode: 'top' | 'card'
  scrollTop: number
  prevIds: string[]
  cardId?: string
  offsetFromTop?: number
}

export interface ScrollAnchorResult {
  scrollDelta: number
  newAboveCount: number
  anchorSurvived: boolean
}

/**
 * Captures the user's current visual reading anchor before a DOM patch.
 * - Near top (`scrollTop <= 8`): stays in `'top'` mode so newly arrived top items remain visible.
 * - Scrolled down (`scrollTop > 8`): locks onto the first card whose bottom extends into the viewport.
 */
export function captureScrollAnchorFromRects(
  scrollTop: number,
  containerTop: number,
  cards: readonly CardRectLike[]
): CapturedScrollAnchor {
  const safeTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
  const prevIds = cards.map((c) => c.cardId)
  if (safeTop <= SCROLL_TOP_PIN_THRESHOLD_PX || cards.length === 0) {
    return { mode: 'top', scrollTop: safeTop, prevIds }
  }

  for (const c of cards) {
    if (c.bottom > containerTop + 4) {
      return {
        mode: 'card',
        scrollTop: safeTop,
        prevIds,
        cardId: c.cardId,
        offsetFromTop: c.top - containerTop
      }
    }
  }

  const last = cards[cards.length - 1]
  return {
    mode: 'card',
    scrollTop: safeTop,
    prevIds,
    cardId: last.cardId,
    offsetFromTop: last.top - containerTop
  }
}

/**
 * Computes exact `scrollTop` compensation after a DOM patch so the anchored card stays at the exact same pixel offset,
 * and counts how many genuinely new cards were inserted strictly above the anchor.
 */
export function computeScrollAnchorResult(
  anchor: CapturedScrollAnchor,
  nextCardIds: readonly string[],
  nextAnchorTop: number | null,
  containerTop: number
): ScrollAnchorResult {
  if (anchor.mode !== 'card' || !anchor.cardId || anchor.offsetFromTop === undefined) {
    return { scrollDelta: 0, newAboveCount: 0, anchorSurvived: false }
  }

  const anchorIdx = nextCardIds.indexOf(anchor.cardId)
  if (anchorIdx < 0 || nextAnchorTop === null || !Number.isFinite(nextAnchorTop)) {
    return { scrollDelta: 0, newAboveCount: 0, anchorSurvived: false }
  }

  const prevSet = new Set(anchor.prevIds)
  let newAboveCount = 0
  for (let i = 0; i < anchorIdx; i += 1) {
    if (!prevSet.has(nextCardIds[i])) {
      newAboveCount += 1
    }
  }

  const newOffsetFromTop = nextAnchorTop - containerTop
  const rawDelta = newOffsetFromTop - anchor.offsetFromTop
  const scrollDelta = Math.abs(rawDelta) >= 1 ? Math.round(rawDelta) : 0
  return { scrollDelta, newAboveCount, anchorSurvived: true }
}

/**
 * Computes scroll compensation for virtualized lists when new items are inserted or heights shift above
 * an already-scrolled viewport using the engine's offset table.
 */
export function computeVirtualTopInsertDelta(
  prevIds: readonly string[],
  nextIds: readonly string[],
  anchorCardId: string | null,
  prevAnchorOffsetPx: number,
  nextAnchorOffsetPx: number | null
): { scrollDelta: number; newAboveCount: number } {
  if (!anchorCardId || nextAnchorOffsetPx === null) {
    return { scrollDelta: 0, newAboveCount: 0 }
  }
  const nextIdx = nextIds.indexOf(anchorCardId)
  if (nextIdx < 0) {
    return { scrollDelta: 0, newAboveCount: 0 }
  }
  const prevSet = new Set(prevIds)
  let newAboveCount = 0
  for (let i = 0; i < nextIdx; i += 1) {
    if (!prevSet.has(nextIds[i])) newAboveCount += 1
  }
  const rawDelta = nextAnchorOffsetPx - prevAnchorOffsetPx
  return {
    scrollDelta: Math.abs(rawDelta) >= 1 ? Math.round(rawDelta) : 0,
    newAboveCount
  }
}

export interface PointerFocusGuardTargetLike {
  tagName?: string
  closest?: (selector: string) => unknown
}

export interface PointerFocusScrollGuard {
  arm(scrollTop: number, target: PointerFocusGuardTargetLike | null, now?: number): void
  getRestoreScrollTop(focusedEl: PointerFocusGuardTargetLike | null, now?: number): number | null
  disarm(): void
  isArmed(now?: number): boolean
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/**
 * Prevents Chromium's automatic `scrollIntoView` when a user clicks a `tabindex="0"` card near the viewport edge.
 * Keyboard navigation (Tab / arrows) and form inputs are never intercepted.
 */
export function createPointerFocusScrollGuard(
  windowMs: number = POINTER_FOCUS_GUARD_WINDOW_MS
): PointerFocusScrollGuard {
  let armed: { scrollTop: number; at: number } | null = null

  return {
    arm(scrollTop: number, target: PointerFocusGuardTargetLike | null, now = Date.now()): void {
      const tag = (target?.tagName || '').toUpperCase()
      if (EDITABLE_TAGS.has(tag)) {
        armed = null
        return
      }
      // Only arm when pointer presses inside a clickable card/subtask (never intercept native scrollbar dragging).
      const insideCard = Boolean(target?.closest?.('[data-card-open],[data-subtask-open]'))
      if (!insideCard) {
        armed = null
        return
      }
      armed = { scrollTop: Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0), at: now }
    },
    getRestoreScrollTop(focusedEl: PointerFocusGuardTargetLike | null, now = Date.now()): number | null {
      if (!armed) return null
      if (now - armed.at > windowMs) {
        armed = null
        return null
      }
      const tag = (focusedEl?.tagName || '').toUpperCase()
      if (EDITABLE_TAGS.has(tag)) {
        armed = null
        return null
      }
      const isCardContainer = Boolean(focusedEl?.closest?.('[data-card-open],[data-subtask-open]'))
      if (!isCardContainer) return null
      return armed.scrollTop
    },
    disarm(): void {
      armed = null
    },
    isArmed(now = Date.now()): boolean {
      if (!armed) return false
      if (now - armed.at > windowMs) {
        armed = null
        return false
      }
      return true
    }
  }
}
