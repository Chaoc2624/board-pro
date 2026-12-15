// Concurrent-safe 0ms Optimistic UI overlay & surgical rollback for Board Pro reversible state transitions.
// Keeps lightweight actions instant while isolating per-card rollbacks so concurrent clicks never clobber each other
// and background `board.changed` pushes never flash cards back while a mutation is in flight.
import type { BoardSnapshot, ReviewCard, TodoItem, TodoPriority, TodoSnapshot, TodoStatus } from '../protocol'

export type OptimisticBoardMutation =
  | { type: 'complete'; cardId: string; at: number }
  | { type: 'reopen'; cardId: string; at: number }
  | { type: 'snooze'; cardId: string; at: number }
  | { type: 'unsnooze'; cardId: string; at: number }
  | { type: 'archive'; cardId: string; at: number }
  | { type: 'unarchive'; cardId: string; at: number }
  | { type: 'clearNonBlocking'; cardIds: readonly string[]; at: number }

export interface OptimisticBoardEntry {
  readonly opId: string
  readonly mutation: OptimisticBoardMutation
}

export interface OptimisticBoardOverlay {
  /** Records a pending optimistic mutation and returns its unique opId. */
  add(mutation: OptimisticBoardMutation): string
  /** Removes a settled (succeeded or rolled-back) optimistic mutation. */
  remove(opId: string): boolean
  /** Clears all pending optimistic mutations. */
  clear(): void
  /** Returns count of pending optimistic mutations. */
  size(): number
  /** Purely projects `base` with all pending optimistic mutations applied in order. */
  project(base: BoardSnapshot | null): BoardSnapshot | null
}

function recomputeCounts(cards: readonly ReviewCard[]): BoardSnapshot['counts'] {
  let review = 0
  let needsDecision = 0
  let working = 0
  let snoozed = 0
  let done = 0
  for (const c of cards) {
    if (c.bucket === 'review') {
      review += 1
      if (c.needsDecision) needsDecision += 1
    } else if (c.bucket === 'working') {
      working += 1
    } else if (c.bucket === 'snoozed') {
      snoozed += 1
    } else if (c.bucket === 'done') {
      done += 1
    }
  }
  return {
    review,
    needsDecision,
    working,
    snoozed,
    done
  }
}

export function applyOptimisticBoardMutation(
  snapshot: BoardSnapshot,
  mutation: OptimisticBoardMutation
): BoardSnapshot {
  let cards = snapshot.cards
  let archivedCards = snapshot.archivedCards ?? []
  let changed = false

  if (mutation.type === 'complete') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId) return c
      changed = true
      return {
        ...c,
        bucket: 'done',
        completedAt: mutation.at,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'reopen') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId) return c
      changed = true
      return {
        ...c,
        bucket: 'review',
        reviewSinceAt: mutation.at,
        completedAt: null,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'snooze') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId) return c
      changed = true
      return {
        ...c,
        bucket: 'snoozed',
        snooze: {
          mode: 'until_new_reply',
          untilAt: null,
          snoozedAt: mutation.at
        }
      }
    })
  } else if (mutation.type === 'unsnooze') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId) return c
      changed = true
      return {
        ...c,
        bucket: 'review',
        reviewSinceAt: mutation.at,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'archive') {
    const target = cards.find((c) => c.id === mutation.cardId)
    if (target) {
      changed = true
      cards = cards.filter((c) => c.id !== mutation.cardId)
      const archivedItem: ReviewCard = {
        ...target,
        bucket: 'done',
        archivedAt: mutation.at
      }
      archivedCards = [archivedItem, ...archivedCards.filter((c) => c.id !== mutation.cardId)]
    }
  } else if (mutation.type === 'unarchive') {
    const target = archivedCards.find((c) => c.id === mutation.cardId)
    if (target) {
      changed = true
      archivedCards = archivedCards.filter((c) => c.id !== mutation.cardId)
      const restored: ReviewCard = {
        ...target,
        bucket: 'done',
        archivedAt: null
      }
      cards = [restored, ...cards.filter((c) => c.id !== mutation.cardId)]
    }
  } else if (mutation.type === 'clearNonBlocking') {
    const idSet = new Set(mutation.cardIds)
    if (idSet.size > 0) {
      cards = cards.map((c) => {
        if (!idSet.has(c.id) || c.bucket !== 'review' || c.kind === 'item' || c.needsDecision) return c
        changed = true
        return {
          ...c,
          bucket: 'done',
          completedAt: mutation.at,
          snooze: undefined
        }
      })
    }
  }

  if (!changed) return snapshot

  if (mutation.type === 'reopen' || mutation.type === 'unsnooze') {
    const review = cards
      .filter((c) => c.bucket === 'review')
      .sort((a, b) => {
        const bArrival = b.reviewSinceAt ?? b.updatedAt ?? 0
        const aArrival = a.reviewSinceAt ?? a.updatedAt ?? 0
        if (bArrival !== aArrival) return bArrival - aArrival
        const bUpd = b.updatedAt ?? 0
        const aUpd = a.updatedAt ?? 0
        if (bUpd !== aUpd) return bUpd - aUpd
        return a.id.localeCompare(b.id)
      })
    const rest = cards.filter((c) => c.bucket !== 'review')
    cards = [...review, ...rest]
  }

  return {
    ...snapshot,
    cards,
    archivedCards,
    counts: recomputeCounts(cards)
  }
}

export function createOptimisticBoardOverlay(): OptimisticBoardOverlay {
  let seq = 0
  const entries: OptimisticBoardEntry[] = []

  return {
    add(mutation: OptimisticBoardMutation): string {
      const opId = `opt-board-${++seq}`
      entries.push({ opId, mutation })
      return opId
    },

    remove(opId: string): boolean {
      const idx = entries.findIndex((e) => e.opId === opId)
      if (idx === -1) return false
      entries.splice(idx, 1)
      return true
    },

    clear(): void {
      entries.length = 0
    },

    size(): number {
      return entries.length
    },

    project(base: BoardSnapshot | null): BoardSnapshot | null {
      if (!base || entries.length === 0) return base
      let current = base
      for (const entry of entries) {
        current = applyOptimisticBoardMutation(current, entry.mutation)
      }
      return current
    }
  }
}

// --- Todo Optimistic Overlay ---

export type OptimisticTodoMutation =
  | { type: 'status'; id: string; status: TodoStatus; at: number }
  | { type: 'priority'; id: string; priority: TodoPriority; at: number }
  | { type: 'delete'; id: string }

export interface OptimisticTodoOverlay {
  add(mutation: OptimisticTodoMutation): string
  remove(opId: string): boolean
  clear(): void
  size(): number
  project(base: TodoSnapshot | null): TodoSnapshot | null
}

export function applyOptimisticTodoMutation(
  snapshot: TodoSnapshot,
  mutation: OptimisticTodoMutation
): TodoSnapshot {
  let changed = false
  let items: TodoItem[] = snapshot.items

  if (mutation.type === 'delete') {
    const next = items.filter((it) => it.id !== mutation.id)
    if (next.length !== items.length) {
      changed = true
      items = next
    }
  } else if (mutation.type === 'status') {
    items = items.map((it) => {
      if (it.id !== mutation.id) return it
      changed = true
      return {
        ...it,
        status: mutation.status,
        updatedAt: mutation.at,
        completedAt: mutation.status === 'done' ? mutation.at : null
      }
    })
  } else if (mutation.type === 'priority') {
    items = items.map((it) => {
      if (it.id !== mutation.id) return it
      changed = true
      return {
        ...it,
        priority: mutation.priority,
        updatedAt: mutation.at
      }
    })
  }

  if (!changed) return snapshot
  return {
    ...snapshot,
    items
  }
}

export function createOptimisticTodoOverlay(): OptimisticTodoOverlay {
  let seq = 0
  const entries: Array<{ opId: string; mutation: OptimisticTodoMutation }> = []

  return {
    add(mutation: OptimisticTodoMutation): string {
      const opId = `opt-todo-${++seq}`
      entries.push({ opId, mutation })
      return opId
    },

    remove(opId: string): boolean {
      const idx = entries.findIndex((e) => e.opId === opId)
      if (idx === -1) return false
      entries.splice(idx, 1)
      return true
    },

    clear(): void {
      entries.length = 0
    },

    size(): number {
      return entries.length
    },

    project(base: TodoSnapshot | null): TodoSnapshot | null {
      if (!base || entries.length === 0) return base
      let current = base
      for (const entry of entries) {
        current = applyOptimisticTodoMutation(current, entry.mutation)
      }
      return current
    }
  }
}
