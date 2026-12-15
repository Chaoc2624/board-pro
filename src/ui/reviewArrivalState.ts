import type { BoardSnapshot } from '../protocol'

export interface ReviewArrivalTracker {
  syncBoard(board: BoardSnapshot | null, now?: number): void
  isNewReview(cardId: string): boolean
  getArrivalKey(cardId: string): string | null
  consumeDrawAnimation(cardId: string): boolean
  markInteracted(cardId: string): boolean
  reset(): void
}

export function createReviewArrivalTracker(): ReviewArrivalTracker {
  const unreadByCardId = new Map<string, number>()
  const dismissedKeys = new Set<string>()
  const drawnKeys = new Set<string>()
  let baselineEstablished = false
  let prevReviewIds = new Set<string>()

  const makeKey = (cardId: string, arrivedAt: number): string => `${cardId}:${arrivedAt}`

  return {
    syncBoard(board: BoardSnapshot | null, now = Date.now()): void {
      if (!board) return
      const currentReviewMap = new Map<string, number>()
      for (const c of board.cards) {
        if (c.bucket === 'review') {
          currentReviewMap.set(c.id, c.reviewSinceAt ?? c.updatedAt ?? now)
        }
      }

      for (const id of [...unreadByCardId.keys()]) {
        if (!currentReviewMap.has(id)) {
          unreadByCardId.delete(id)
        }
      }

      const serverReviewIds = new Set(board.recentArrivals?.reviewIds ?? [])
      const serverArrivedAt = board.recentArrivals?.reviewArrivedAt ?? {}
      for (const id of serverReviewIds) {
        if (!currentReviewMap.has(id)) continue
        const arrivedAt =
          typeof serverArrivedAt[id] === 'number' && serverArrivedAt[id] > 0
            ? serverArrivedAt[id]
            : (unreadByCardId.get(id) ?? currentReviewMap.get(id) ?? now)
        const key = makeKey(id, arrivedAt)
        if (!dismissedKeys.has(key)) {
          unreadByCardId.set(id, arrivedAt)
        }
      }

      if (baselineEstablished) {
        for (const [id, fallbackTs] of currentReviewMap.entries()) {
          if (prevReviewIds.has(id) || unreadByCardId.has(id)) continue
          const arrivedAt =
            typeof serverArrivedAt[id] === 'number' && serverArrivedAt[id] > 0
              ? serverArrivedAt[id]
              : fallbackTs > 0
                ? fallbackTs
                : now
          const key = makeKey(id, arrivedAt)
          if (!dismissedKeys.has(key)) {
            unreadByCardId.set(id, arrivedAt)
          }
        }
      } else {
        baselineEstablished = true
      }

      prevReviewIds = new Set(currentReviewMap.keys())
    },

    isNewReview(cardId: string): boolean {
      const arrivedAt = unreadByCardId.get(cardId)
      if (arrivedAt === undefined) return false
      return !dismissedKeys.has(makeKey(cardId, arrivedAt))
    },

    getArrivalKey(cardId: string): string | null {
      const arrivedAt = unreadByCardId.get(cardId)
      if (arrivedAt === undefined) return null
      const key = makeKey(cardId, arrivedAt)
      return dismissedKeys.has(key) ? null : key
    },

    consumeDrawAnimation(cardId: string): boolean {
      const key = this.getArrivalKey(cardId)
      if (!key || drawnKeys.has(key)) return false
      drawnKeys.add(key)
      return true
    },

    markInteracted(cardId: string): boolean {
      const arrivedAt = unreadByCardId.get(cardId)
      if (arrivedAt === undefined) return false
      const key = makeKey(cardId, arrivedAt)
      unreadByCardId.delete(cardId)
      dismissedKeys.add(key)
      return true
    },

    reset(): void {
      unreadByCardId.clear()
      dismissedKeys.clear()
      drawnKeys.clear()
      baselineEstablished = false
      prevReviewIds = new Set<string>()
    }
  }
}

export function renderNewReviewBadge3d(): string {
  return '<span class="card-new-badge-3d" data-new-badge="1" aria-hidden="true"><span class="card-new-badge-3d-text">NEW</span></span>'
}

export function renderCardDrawSheenLayer(): string {
  return '<span class="card-draw-sheen" aria-hidden="true"></span>'
}

export const WINDOW_INACTIVE_CLASS = 'is-window-inactive'

export interface WindowActivityDocumentLike {
  hidden: boolean
  hasFocus?: () => boolean
  documentElement: {
    classList: {
      toggle(token: string, force?: boolean): boolean | void
    }
  }
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface WindowActivityWindowLike {
  addEventListener(type: 'blur' | 'focus', listener: () => void): void
  removeEventListener(type: 'blur' | 'focus', listener: () => void): void
}

export function isWindowActivityPaused(doc: Pick<WindowActivityDocumentLike, 'hidden' | 'hasFocus'>): boolean {
  if (doc.hidden) return true
  if (typeof doc.hasFocus === 'function') return !doc.hasFocus()
  return false
}

export function bindWindowActivityClass(
  doc: WindowActivityDocumentLike,
  win: WindowActivityWindowLike,
  className = WINDOW_INACTIVE_CLASS
): () => void {
  const sync = (): void => {
    doc.documentElement.classList.toggle(className, isWindowActivityPaused(doc))
  }
  const onBlur = (): void => {
    doc.documentElement.classList.toggle(className, true)
  }
  sync()
  doc.addEventListener('visibilitychange', sync)
  win.addEventListener('blur', onBlur)
  win.addEventListener('focus', sync)
  return () => {
    doc.removeEventListener('visibilitychange', sync)
    win.removeEventListener('blur', onBlur)
    win.removeEventListener('focus', sync)
  }
}
