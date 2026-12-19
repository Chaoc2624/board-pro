// Card Exit Transition controller for Board Pro (Emil Design Engineering craft):
// - Smoothly fades, nudges, and collapses removed cards (180-220ms ease-out) so sibling cards glide up seamlessly.
// - Strictly gated to same-view card removals (never fires on tab switch, mode switch, search, workspace filter, or initial load).
// - Virtual-scroll friendly: animates only currently mounted & viewport-visible cards, capped per batch.
// - Cooperates with Optimistic UI: non-blocking (`pointer-events: none`), supports rapid multi-click, and cancels cleanly on rollback.

export const CARD_EXIT_DURATION_MS = 200
export const CARD_EXIT_REDUCED_DURATION_MS = 100
export const CARD_EXIT_STAGGER_STEP_MS = 25
export const CARD_EXIT_MAX_STAGGER_MS = 120
export const CARD_EXIT_MAX_ANIMATED = 8
export const CARD_EXIT_CLEANUP_BUFFER_MS = 40
export const CARD_EXIT_VIEWPORT_MARGIN_PX = 40

export interface CardExitContext {
  mode: string
  tab: string
  searchQuery: string
  workspaceFilter: string
  showingArchived: boolean
  pendingSubView?: string
  doneSubView?: string
  runningViewMode: string
  hasBoard: boolean
}

/**
 * Pure gate deciding whether removed cards between `prev` and `next` snapshots should play exit animations.
 * Returns false for any navigation/filter/initial-load transition so high-frequency switching stays 0ms instant.
 */
export function shouldAnimateCardExit(
  prev: CardExitContext | null,
  next: CardExitContext
): boolean {
  if (!prev) return false
  if (!prev.hasBoard || !next.hasBoard) return false
  if (prev.mode !== next.mode) return false
  if (prev.tab !== next.tab) return false
  if (prev.searchQuery !== next.searchQuery) return false
  if (prev.workspaceFilter !== next.workspaceFilter) return false
  if (prev.showingArchived !== next.showingArchived) return false
  if ((prev.pendingSubView ?? '') !== (next.pendingSubView ?? '')) return false
  if ((prev.doneSubView ?? '') !== (next.doneSubView ?? '')) return false
  if (prev.runningViewMode !== next.runningViewMode) return false
  return true
}

export function computeExitStaggerMs(index: number): number {
  if (index <= 0) return 0
  return Math.min(CARD_EXIT_MAX_STAGGER_MS, index * CARD_EXIT_STAGGER_STEP_MS)
}

export function resolveCardExitDurationMs(reducedMotion: boolean): number {
  return reducedMotion ? CARD_EXIT_REDUCED_DURATION_MS : CARD_EXIT_DURATION_MS
}

export interface ExitRectLike {
  top: number
  bottom: number
  height: number
}

export interface ExitStyleLike {
  boxSizing: string
  height: string
  overflow: string
  pointerEvents: string
  transitionDelay: string
}

export interface ExitElementLike {
  parentElement: { removeChild(child: any): unknown } | null
  dataset: Record<string, string | undefined>
  style: ExitStyleLike
  classList: {
    add(...tokens: string[]): void
    remove(...tokens: string[]): void
    contains(token: string): boolean
  }
  offsetHeight?: number
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  contains?: (node: any) => boolean
  blur?: () => void
  getBoundingClientRect?: () => ExitRectLike
}

export interface ExitContainerLike {
  removeChild(child: any): unknown
  getBoundingClientRect?: () => ExitRectLike
}

export interface CardExitTimerAdapter {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(id: ReturnType<typeof setTimeout>): void
}

export interface CardExitControllerOptions {
  maxAnimated?: number
  cleanupBufferMs?: number
  isReducedMotion?: () => boolean
  timers?: CardExitTimerAdapter
}

export interface RemovedCardCandidate {
  cardId: string
  el: ExitElementLike
  /** Normalized conversation/session key so an exiting card never coexists with a live card of the same session. */
  sessionKey?: string
}

/**
 * Pure guard ensuring an element only animates out when BOTH its cardId AND its conversation/session key
 * have genuinely left the current view. Prevents in-place updates, duplicate DOM nodes, or item<->session
 * ID handovers from ever spawning a 240ms exiting ghost alongside the live card.
 */
export function shouldElementAnimateExit(
  rowCardId: string | null | undefined,
  rowSessionKey: string | null | undefined,
  nextCardIds: ReadonlySet<string>,
  nextSessionKeys?: ReadonlySet<string> | null
): boolean {
  const cleanCardId = (rowCardId || '').trim()
  if (!cleanCardId) return false
  if (nextCardIds.has(cleanCardId)) return false
  const cleanSessionKey = (rowSessionKey || '').trim()
  if (cleanSessionKey && nextSessionKeys && nextSessionKeys.has(cleanSessionKey)) {
    return false
  }
  return true
}

export interface AnimateRemovedCardsResult {
  animatedCount: number
  skippedCount: number
}

export interface CardExitController {
  animateRemovedCards(
    container: ExitContainerLike,
    removed: readonly RemovedCardCandidate[],
    opts?: { onAllDone?: () => void; viewport?: ExitContainerLike }
  ): AnimateRemovedCardsResult
  cancelCard(cardId: string): boolean
  cancelSession(sessionKey: string): boolean
  cancelAll(): void
  isExiting(cardId: string): boolean
  isExitingSession(sessionKey: string): boolean
  isExitingElement(el: unknown): boolean
  activeCount(): number
}

function defaultReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function removeElementSafely(el: ExitElementLike, fallbackContainer?: ExitContainerLike): void {
  if (el.parentElement && typeof el.parentElement.removeChild === 'function') {
    el.parentElement.removeChild(el)
    return
  }
  if (fallbackContainer && typeof fallbackContainer.removeChild === 'function') {
    try {
      fallbackContainer.removeChild(el)
    } catch {
      // Already detached.
    }
  }
}

export function measureElementHeight(el: ExitElementLike): number {
  const rectH = el.getBoundingClientRect?.().height
  if (typeof rectH === 'number' && Number.isFinite(rectH) && rectH > 0) {
    return Math.round(rectH)
  }
  if (typeof el.offsetHeight === 'number' && Number.isFinite(el.offsetHeight) && el.offsetHeight > 0) {
    return Math.round(el.offsetHeight)
  }
  return 0
}

export function isElementVisibleInContainer(
  el: ExitElementLike,
  container: ExitContainerLike,
  marginPx = CARD_EXIT_VIEWPORT_MARGIN_PX
): boolean {
  const containerRect = container.getBoundingClientRect?.()
  const elRect = el.getBoundingClientRect?.()
  if (!containerRect || !elRect || containerRect.height <= 0 || elRect.height <= 0) {
    return true
  }
  return elRect.bottom >= containerRect.top - marginPx && elRect.top <= containerRect.bottom + marginPx
}

interface ActiveExitEntry {
  cardId: string
  sessionKey?: string
  el: ExitElementLike
  container: ExitContainerLike
  timer: ReturnType<typeof setTimeout>
  batchId: number
}

export function createCardExitController(options: CardExitControllerOptions = {}): CardExitController {
  const maxAnimated = options.maxAnimated ?? CARD_EXIT_MAX_ANIMATED
  const cleanupBufferMs = options.cleanupBufferMs ?? CARD_EXIT_CLEANUP_BUFFER_MS
  const checkReducedMotion = options.isReducedMotion ?? defaultReducedMotion
  const timers: CardExitTimerAdapter = options.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id)
  }

  const activeByCardId = new Map<string, ActiveExitEntry>()
  const activeBySessionKey = new Map<string, Set<ActiveExitEntry>>()
  const activeElements = new Set<ExitElementLike>()
  const batchCallbacks = new Map<number, { remaining: number; onAllDone: () => void }>()
  let batchSeq = 0

  const settleBatch = (batchId: number, invokeCallback: boolean): void => {
    const batch = batchCallbacks.get(batchId)
    if (!batch) return
    batch.remaining -= 1
    if (batch.remaining <= 0) {
      batchCallbacks.delete(batchId)
      if (invokeCallback) batch.onAllDone()
    }
  }

  const detachEntry = (entry: ActiveExitEntry, invokeCallback: boolean): void => {
    timers.clearTimeout(entry.timer)
    if (activeByCardId.get(entry.cardId) === entry) {
      activeByCardId.delete(entry.cardId)
    }
    if (entry.sessionKey) {
      const bucket = activeBySessionKey.get(entry.sessionKey)
      if (bucket) {
        bucket.delete(entry)
        if (bucket.size === 0) activeBySessionKey.delete(entry.sessionKey)
      }
    }
    activeElements.delete(entry.el)
    removeElementSafely(entry.el, entry.container)
    settleBatch(entry.batchId, invokeCallback)
  }

  return {
    animateRemovedCards(
      container: ExitContainerLike,
      removed: readonly RemovedCardCandidate[],
      opts?: { onAllDone?: () => void; viewport?: ExitContainerLike }
    ): AnimateRemovedCardsResult {
      if (removed.length === 0) {
        return { animatedCount: 0, skippedCount: 0 }
      }

      const reduced = checkReducedMotion()
      const durationMs = resolveCardExitDurationMs(reduced)
      const viewportContainer = opts?.viewport ?? container
      const eligible: Array<{ cardId: string; sessionKey?: string; el: ExitElementLike; height: number }> = []
      const immediateRemove: ExitElementLike[] = []

      for (const item of removed) {
        if (activeElements.has(item.el)) continue
        const measuredHeight = measureElementHeight(item.el)
        if (
          measuredHeight <= 0 ||
          eligible.length >= maxAnimated ||
          !isElementVisibleInContainer(item.el, viewportContainer)
        ) {
          immediateRemove.push(item.el)
          continue
        }
        const cleanSessionKey = (item.sessionKey || '').trim() || undefined
        eligible.push({ cardId: item.cardId, sessionKey: cleanSessionKey, el: item.el, height: measuredHeight })
      }

      for (const el of immediateRemove) {
        removeElementSafely(el, container)
      }

      if (eligible.length === 0) {
        return { animatedCount: 0, skippedCount: immediateRemove.length }
      }

      const batchId = ++batchSeq
      if (opts?.onAllDone) {
        batchCallbacks.set(batchId, { remaining: eligible.length, onAllDone: opts.onAllDone })
      }

      eligible.forEach(({ cardId, sessionKey, el, height }, idx) => {
        // Cancel any previous ghost for the same cardId or sessionKey before registering the new exit.
        const prev = activeByCardId.get(cardId)
        if (prev && prev.el !== el) {
          detachEntry(prev, false)
        }
        if (sessionKey) {
          const prevSessionEntries = activeBySessionKey.get(sessionKey)
          if (prevSessionEntries) {
            for (const other of [...prevSessionEntries]) {
              if (other.el !== el) detachEntry(other, false)
            }
          }
        }

        const staggerMs = reduced ? 0 : computeExitStaggerMs(idx)

        // Release focus from the exiting card or any descendant button BEFORE applying `inert` / `aria-hidden`
        // so Chromium never warns "Blocked aria-hidden on an element because its descendant retained focus".
        try {
          const active = typeof document !== 'undefined' ? (document.activeElement as { blur?: () => void } | null) : null
          if (active && (active === (el as unknown) || (typeof el.contains === 'function' && el.contains(active)))) {
            active.blur?.()
          }
        } catch {
          // Ignore focus queries in non-DOM environments.
        }

        // Detach active-card identity so queries / reconciliation never mistake an exiting ghost for a live card.
        delete el.dataset.cardId
        delete el.dataset.sessionKey
        el.removeAttribute('data-card-id')
        el.removeAttribute('data-session-key')
        el.setAttribute('data-exiting-card-id', cardId)
        if (sessionKey) {
          el.setAttribute('data-exiting-session-key', sessionKey)
        }
        el.setAttribute('data-card-exiting', '1')
        el.setAttribute('inert', '')
        el.setAttribute('aria-hidden', 'true')

        // Lock exact measured height before collapsing so flex-column siblings glide upward with zero jump.
        el.style.boxSizing = 'border-box'
        el.style.height = `${height}px`
        el.style.overflow = 'hidden'
        el.style.pointerEvents = 'none'
        el.style.transitionDelay = staggerMs > 0 ? `${staggerMs}ms` : ''

        // Force style flush so the browser transitions cleanly from measured height -> 0.
        void el.offsetHeight
        el.classList.add('is-card-exiting')

        const totalWaitMs = durationMs + staggerMs + cleanupBufferMs
        const entry: ActiveExitEntry = {
          cardId,
          sessionKey,
          el,
          container,
          batchId,
          timer: timers.setTimeout(() => {
            detachEntry(entry, true)
          }, totalWaitMs)
        }
        activeByCardId.set(cardId, entry)
        if (sessionKey) {
          let bucket = activeBySessionKey.get(sessionKey)
          if (!bucket) {
            bucket = new Set()
            activeBySessionKey.set(sessionKey, bucket)
          }
          bucket.add(entry)
        }
        activeElements.add(el)
      })

      return {
        animatedCount: eligible.length,
        skippedCount: immediateRemove.length
      }
    },

    cancelCard(cardId: string): boolean {
      const entry = activeByCardId.get(cardId)
      if (!entry) return false
      detachEntry(entry, false)
      return true
    },

    cancelSession(sessionKey: string): boolean {
      const clean = (sessionKey || '').trim()
      if (!clean) return false
      const bucket = activeBySessionKey.get(clean)
      if (!bucket || bucket.size === 0) return false
      for (const entry of [...bucket]) {
        detachEntry(entry, false)
      }
      return true
    },

    cancelAll(): void {
      batchCallbacks.clear()
      const entries = [...activeByCardId.values()]
      activeByCardId.clear()
      activeBySessionKey.clear()
      activeElements.clear()
      for (const entry of entries) {
        timers.clearTimeout(entry.timer)
        removeElementSafely(entry.el, entry.container)
      }
    },

    isExiting(cardId: string): boolean {
      return activeByCardId.has(cardId)
    },

    isExitingSession(sessionKey: string): boolean {
      const clean = (sessionKey || '').trim()
      return Boolean(clean && (activeBySessionKey.get(clean)?.size ?? 0) > 0)
    },

    isExitingElement(el: unknown): boolean {
      return activeElements.has(el as ExitElementLike)
    },

    activeCount(): number {
      return activeByCardId.size
    }
  }
}
