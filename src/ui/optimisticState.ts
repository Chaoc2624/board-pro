// Concurrent-safe 0ms Optimistic UI overlay & surgical rollback for Board Pro reversible state transitions.
// Keeps lightweight actions instant while isolating per-card rollbacks so concurrent clicks never clobber each other
// and background `board.changed` pushes never flash cards back while a mutation is in flight.
import { isRunningLiveness } from '../domain/types'
import type { BoardSnapshot, ReviewCard, TodoItem, TodoPriority, TodoSnapshot, TodoStatus } from '../protocol'

export type OptimisticBoardMutation =
  | { type: 'complete'; cardId: string; at: number }
  | { type: 'complete_working'; cardId: string; at: number }
  | { type: 'mark_read'; cardId: string; at: number }
  | { type: 'mark_unread'; cardId: string; at: number }
  | { type: 'mark_all_read'; cardIds: readonly string[]; at: number }
  | { type: 'reopen'; cardId: string; at: number }
  | { type: 'snooze'; cardId: string; at: number }
  | { type: 'unsnooze'; cardId: string; at: number }
  | { type: 'archive'; cardId: string; at: number }
  | { type: 'unarchive'; cardId: string; at: number }
  | { type: 'clearNonBlocking'; cardIds: readonly string[]; at: number }
  | { type: 'resume'; cardId: string; memberIds?: readonly string[]; at: number }
  | { type: 'relay'; cardId: string; memberIds?: readonly string[]; summary?: string; at: number }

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
  /** Returns a read-only snapshot of pending optimistic mutations (for paging caches). */
  list(): readonly OptimisticBoardEntry[]
  /** Purely projects `base` with all pending optimistic mutations applied in order. */
  project(base: BoardSnapshot | null): BoardSnapshot | null
}

function isReviewCardReadPending(c: Pick<ReviewCard, 'reviewReadState' | 'attention'>): boolean {
  return c.reviewReadState === 'read' || c.attention === 'read'
}

function recomputeCounts(
  cards: readonly ReviewCard[],
  archivedCount: number,
  baseCounts?: BoardSnapshot['counts'],
  prevCardsDone = 0,
  prevArchivedCount = 0
): BoardSnapshot['counts'] {
  let review = 0
  let reviewUnread = 0
  let reviewRead = 0
  let needsDecision = 0
  let workingTotal = 0
  let snoozed = 0
  let done = 0
  for (const c of cards) {
    if (c.bucket === 'review') {
      review += 1
      if (isReviewCardReadPending(c)) {
        reviewRead += 1
      } else {
        reviewUnread += 1
      }
      if (c.needsDecision) needsDecision += 1
    } else if (c.bucket === 'working') {
      workingTotal += 1
    } else if (c.bucket === 'snoozed') {
      snoozed += 1
    } else if (c.bucket === 'done') {
      done += 1
    }
  }
  const sameWorking = baseCounts && baseCounts.workingTotal === workingTotal
  const workingRoots = sameWorking ? baseCounts.workingRoots : workingTotal
  const workingSubtasks = sameWorking ? baseCounts.workingSubtasks : 0
  const doneDelta = done - prevCardsDone
  const archivedDelta = archivedCount - prevArchivedCount
  const preservedDone =
    typeof baseCounts?.done === 'number' && baseCounts.done > prevCardsDone
      ? Math.max(done, baseCounts.done + doneDelta)
      : done
  const preservedArchived =
    typeof baseCounts?.archived === 'number' && baseCounts.archived > prevArchivedCount
      ? Math.max(archivedCount, baseCounts.archived + archivedDelta)
      : archivedCount
  const preservedDoneAll =
    typeof baseCounts?.doneAll === 'number'
      ? Math.max(preservedDone, baseCounts.doneAll + doneDelta)
      : undefined
  return {
    review,
    reviewUnread,
    reviewRead,
    needsDecision,
    working: workingRoots,
    workingRoots,
    workingSubtasks,
    workingTotal,
    snoozed,
    done: preservedDone,
    ...(preservedDoneAll !== undefined ? { doneAll: preservedDoneAll } : {}),
    turnHistory: baseCounts?.turnHistory ?? 0,
    archived: preservedArchived
  }
}

function sortOptimisticReviewCards(cards: readonly ReviewCard[]): ReviewCard[] {
  const rank = (c: ReviewCard): number => {
    if (c.cardType === 'decision' || c.kind === 'item') return 0
    if (c.needsDecision) return 1
    return 2
  }
  return [...cards].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    const ta = a.cardType === 'decision' || a.kind === 'item' ? (a.updatedAt ?? 0) : (a.reviewSinceAt ?? a.updatedAt ?? 0)
    const tb = b.cardType === 'decision' || b.kind === 'item' ? (b.updatedAt ?? 0) : (b.reviewSinceAt ?? b.updatedAt ?? 0)
    if (tb !== ta) return tb - ta
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function materializeLinkedSessionCard(decisionCard: ReviewCard): ReviewCard | null {
  const summary = decisionCard.linkedSessionSummary
  if (!summary || !summary.sessionId) return null
  const health = summary.health
  const interruption =
    health && health.kind !== 'ok' && health.hard
      ? {
          kind: health.kind,
          label: health.label || health.kind,
          ...(health.detail ? { detail: health.detail } : {})
        }
      : undefined
  return {
    id: summary.sessionId,
    cardType: 'session',
    kind: 'chat',
    agent: decisionCard.agent,
    rawState: summary.liveness === 'blocked_on_human' ? 'blocked' : 'done',
    bucket: 'review',
    liveness: summary.liveness,
    health,
    needsDecision: summary.liveness === 'blocked_on_human',
    activeChildCount: 0,
    waitingForChildren: false,
    ...(interruption ? { interruption } : {}),
    worktreeId: decisionCard.worktreeId,
    workspace: decisionCard.workspace,
    repo: decisionCard.repo,
    paneKey: decisionCard.paneKey,
    ...(decisionCard.isBotChat ? { isBotChat: true } : {}),
    ...(decisionCard.botName ? { botName: decisionCard.botName } : {}),
    title: summary.title,
    replyPreview: summary.replyPreview ?? '',
    updatedAt: summary.updatedAt,
    reviewSinceAt: summary.updatedAt,
    completedAt: null
  }
}

function isCardRunningLike(c: ReviewCard): boolean {
  if (c.bucket === 'working') return true
  if (c.liveness && isRunningLiveness(c.liveness)) return true
  if (c.rawState === 'working') return true
  if (c.waitingForChildren || c.waitingForExternal) return true
  if ((c.activeChildCount ?? 0) > 0) return true
  if ((c.activeBgTaskCount ?? 0) > 0) return true
  return false
}

function isCardOrSubtreeRunning(c: ReviewCard, snapshot: BoardSnapshot): boolean {
  if (isCardRunningLike(c)) return true
  const treeNode = snapshot.workingTree?.nodesById?.[c.id]
  if (treeNode) {
    if (treeNode.subtreeStats.running > 0) return true
    if (isRunningLiveness(treeNode.card.session.liveness)) return true
  }
  const childIdSet = c.childSessionIds && c.childSessionIds.length > 0 ? new Set(c.childSessionIds) : null
  for (const other of snapshot.cards) {
    if (other.id === c.id) continue
    if (other.parentSessionId === c.id || (childIdSet && childIdSet.has(other.id))) {
      if (isCardRunningLike(other)) return true
    }
  }
  return false
}

export function applyOptimisticBoardMutation(
  snapshot: BoardSnapshot,
  mutation: OptimisticBoardMutation
): BoardSnapshot {
  let cards = snapshot.cards
  let archivedCards = snapshot.archivedCards ?? []
  let changed = false
  let restoredLinkedSession: ReviewCard | null = null

  if (mutation.type === 'complete') {
    const hasWorkingTwin = cards.some((c) => c.id === mutation.cardId && c.bucket === 'working')
    const nextCards: ReviewCard[] = []
    for (const c of cards) {
      if (c.id !== mutation.cardId) {
        nextCards.push(c)
        continue
      }
      // Never mutate or erase an active `working` card when user acknowledges its parallel `review` card.
      if (c.bucket === 'working') {
        nextCards.push(c)
        continue
      }
      changed = true
      if ((c.cardType === 'decision' || c.kind === 'item') && c.linkedSessionSummary) {
        restoredLinkedSession = materializeLinkedSessionCard(c)
      }
      if (hasWorkingTwin) {
        // Drop only the unread/review twin; the live working card stays intact in `working`.
        continue
      }
      if (c.cardType !== 'decision' && c.kind !== 'item' && isCardOrSubtreeRunning(c, snapshot)) {
        // Defensive guard: a session still running itself or waiting on children stays in `working`, never `done`.
        nextCards.push({
          ...c,
          bucket: 'working',
          needsDecision: false,
          interruption: undefined,
          linkedSessionSummary: null,
          snooze: undefined
        })
        continue
      }
      nextCards.push({
        ...c,
        bucket: 'done',
        attention: 'acked',
        reviewReadState: undefined,
        readAt: null,
        linkedSessionSummary: null,
        completedAt: mutation.at,
        snooze: undefined
      })
    }
    cards = nextCards
  } else if (mutation.type === 'complete_working') {
    let emittedDone = false
    const nextCards: ReviewCard[] = []
    for (const c of cards) {
      if (c.id !== mutation.cardId) {
        nextCards.push(c)
        continue
      }
      changed = true
      if (emittedDone) {
        // Deduplicate if a parallel review twin existed alongside the working card.
        continue
      }
      emittedDone = true
      nextCards.push({
        ...c,
        bucket: 'done',
        liveness: 'idle',
        attention: 'acked',
        workingPhase: undefined,
        waitingForChildren: false,
        waitingForExternal: false,
        workingSinceAt: null,
        reviewReadState: undefined,
        readAt: null,
        needsDecision: false,
        linkedSessionSummary: null,
        completedAt: mutation.at,
        snooze: undefined
      })
    }
    cards = nextCards
  } else if (mutation.type === 'mark_read') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId || c.bucket !== 'review') return c
      if (c.cardType === 'decision' || c.kind === 'item' || c.needsDecision) return c
      if (isReviewCardReadPending(c)) return c
      if (isCardOrSubtreeRunning(c, snapshot) && !c.interruption) return c
      changed = true
      return {
        ...c,
        attention: 'read' as const,
        reviewReadState: 'read' as const,
        readAt: mutation.at
      }
    })
  } else if (mutation.type === 'mark_unread') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId || c.bucket === 'working') return c
      if (c.bucket === 'review' && !isReviewCardReadPending(c)) return c
      changed = true
      const alreadyInReview = c.bucket === 'review'
      return {
        ...c,
        bucket: 'review' as const,
        attention: 'unread' as const,
        reviewReadState: 'unread' as const,
        readAt: null,
        reviewSinceAt: alreadyInReview ? (c.reviewSinceAt ?? c.updatedAt) : mutation.at,
        completedAt: null,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'mark_all_read') {
    const idSet = new Set(mutation.cardIds)
    if (idSet.size > 0) {
      cards = cards.map((c) => {
        if (
          !idSet.has(c.id) ||
          c.bucket !== 'review' ||
          c.cardType === 'decision' ||
          c.kind === 'item' ||
          c.needsDecision ||
          isReviewCardReadPending(c) ||
          (isCardOrSubtreeRunning(c, snapshot) && !c.interruption)
        ) {
          return c
        }
        changed = true
        return {
          ...c,
          attention: 'read' as const,
          reviewReadState: 'read' as const,
          readAt: mutation.at
        }
      })
    }
  } else if (mutation.type === 'reopen') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId || c.bucket === 'working') return c
      changed = true
      return {
        ...c,
        bucket: 'review',
        attention: 'unread' as const,
        reviewReadState: 'unread' as const,
        readAt: null,
        reviewSinceAt: mutation.at,
        completedAt: null,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'snooze') {
    const hasWorkingTwin = cards.some((c) => c.id === mutation.cardId && c.bucket === 'working')
    const nextCards: ReviewCard[] = []
    for (const c of cards) {
      if (c.id !== mutation.cardId || c.bucket === 'working') {
        nextCards.push(c)
        continue
      }
      changed = true
      if ((c.cardType === 'decision' || c.kind === 'item') && c.linkedSessionSummary) {
        restoredLinkedSession = materializeLinkedSessionCard(c)
      }
      if (hasWorkingTwin) {
        continue
      }
      nextCards.push({
        ...c,
        bucket: 'snoozed',
        linkedSessionSummary: null,
        snooze: {
          mode: 'until_new_reply',
          untilAt: null,
          snoozedAt: mutation.at
        }
      })
    }
    cards = nextCards
  } else if (mutation.type === 'unsnooze') {
    cards = cards.map((c) => {
      if (c.id !== mutation.cardId || c.bucket === 'working') return c
      changed = true
      return {
        ...c,
        bucket: 'review',
        attention: 'unread' as const,
        reviewReadState: 'unread' as const,
        readAt: null,
        reviewSinceAt: mutation.at,
        snooze: undefined
      }
    })
  } else if (mutation.type === 'archive') {
    const target = cards.find((c) => c.id === mutation.cardId && c.bucket !== 'working')
    if (target) {
      changed = true
      if ((target.cardType === 'decision' || target.kind === 'item') && target.linkedSessionSummary) {
        restoredLinkedSession = materializeLinkedSessionCard(target)
      }
      cards = cards.filter((c) => !(c.id === mutation.cardId && c.bucket !== 'working'))
      const archivedItem: ReviewCard = {
        ...target,
        bucket: 'done',
        linkedSessionSummary: null,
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
      cards = [restored, ...cards.filter((c) => !(c.id === mutation.cardId && c.bucket !== 'working'))]
    }
  } else if (mutation.type === 'clearNonBlocking') {
    const idSet = new Set(mutation.cardIds)
    if (idSet.size > 0) {
      const workingIdSet = new Set(cards.filter((c) => c.bucket === 'working').map((c) => c.id))
      const nextCards: ReviewCard[] = []
      for (const c of cards) {
        if (!idSet.has(c.id) || c.bucket !== 'review' || c.kind === 'item' || c.needsDecision) {
          nextCards.push(c)
          continue
        }
        changed = true
        if (workingIdSet.has(c.id)) {
          // Drop only the unread duplicate; keep the live working card untouched.
          continue
        }
        if (isCardRunningLike(c)) {
          nextCards.push({
            ...c,
            bucket: 'working',
            needsDecision: false,
            interruption: undefined,
            snooze: undefined
          })
          continue
        }
        nextCards.push({
          ...c,
          bucket: 'done',
          attention: 'acked',
          reviewReadState: undefined,
          readAt: null,
          completedAt: mutation.at,
          snooze: undefined
        })
      }
      cards = nextCards
    }
  } else if (mutation.type === 'resume') {
    const idSet = new Set([mutation.cardId, ...(mutation.memberIds ?? [])])
    const emittedWorking = new Set<string>()
    const nextCards: ReviewCard[] = []
    for (const c of cards) {
      if (!idSet.has(c.id)) {
        nextCards.push(c)
        continue
      }
      changed = true
      if (emittedWorking.has(c.id)) continue
      emittedWorking.add(c.id)
      nextCards.push({
        ...c,
        bucket: 'working',
        rawState: 'working',
        liveness: 'running_self',
        health: { kind: 'ok' },
        attention: 'acked',
        reviewReadState: undefined,
        readAt: null,
        interruption: undefined,
        recovery: c.recovery
          ? { ...c.recovery, phase: 'in_flight', recovering: true }
          : undefined,
        workingSinceAt: c.workingSinceAt || mutation.at,
        completedAt: null,
        snooze: undefined
      })
    }
    cards = nextCards
  } else if (mutation.type === 'relay') {
    const idSet = new Set([mutation.cardId, ...(mutation.memberIds ?? [])])
    const workingIdSet = new Set(cards.filter((c) => c.bucket === 'working').map((c) => c.id))
    const optimisticHandoff = {
      toAgent: 'relay',
      toAgentLabel: mutation.summary || 'Relay',
      route: 'relay' as const,
      at: mutation.at
    }
    const nextCards: ReviewCard[] = []
    for (const c of cards) {
      if (!idSet.has(c.id)) {
        nextCards.push(c)
        continue
      }
      changed = true
      if (c.bucket === 'working') {
        nextCards.push({
          ...c,
          health: { kind: 'ok' },
          interruption: undefined,
          recovery: undefined,
          handoff: c.handoff ?? optimisticHandoff
        })
        continue
      }
      if (workingIdSet.has(c.id)) {
        // Drop only the parallel review twin; the working card above keeps the calm handed-off state.
        continue
      }
      nextCards.push({
        ...c,
        bucket: 'done',
        health: { kind: 'ok' },
        attention: 'acked',
        reviewReadState: undefined,
        readAt: null,
        interruption: undefined,
        recovery: undefined,
        handoff: c.handoff ?? optimisticHandoff,
        completedAt: mutation.at,
        snooze: undefined
      })
    }
    cards = nextCards
  }

  if (!changed) return snapshot

  // When a decision card carrying a collapsed unread linked session is completed/snoozed/archived,
  // optimistically unhide the linked session in `review` (unless already present) so it is never swallowed.
  if (restoredLinkedSession && !cards.some((c) => c.id === restoredLinkedSession!.id)) {
    cards = [restoredLinkedSession, ...cards]
  }

  if (
    mutation.type === 'reopen' ||
    mutation.type === 'unsnooze' ||
    mutation.type === 'mark_read' ||
    mutation.type === 'mark_unread' ||
    mutation.type === 'mark_all_read'
  ) {
    const review = sortOptimisticReviewCards(cards.filter((c) => c.bucket === 'review'))
    const rest = cards.filter((c) => c.bucket !== 'review')
    cards = [...review, ...rest]
  }

  const prevCardsDone = snapshot.cards.reduce((acc, c) => acc + (c.bucket === 'done' ? 1 : 0), 0)
  const prevArchivedCount = snapshot.archivedCards?.length ?? 0

  return {
    ...snapshot,
    cards,
    archivedCards,
    counts: recomputeCounts(cards, archivedCards.length, snapshot.counts, prevCardsDone, prevArchivedCount)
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

    list(): readonly OptimisticBoardEntry[] {
      return entries.slice()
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
