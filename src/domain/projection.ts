// Deterministic pure view projection (`projectBoardModel`).
//
// Zero business derivation, zero secondary tree construction, zero post-hoc entity destruction:
// - `working`: consumes `model.dag` directly, maintaining `workingRoots + workingSubtasks === workingTotal`.
// - `review`: projects all unread decisions + unread/blocked/hard-interrupted sessions; when an unread
//   session has an unread linked decision, it is visually collapsed into `DecisionCard.linkedSessionSummary`
//   without deleting the underlying `SessionEntity` (auto-reappears if the decision is snoozed/done).
// - `done` & `snoozed`: strictly sessions & decisions only (NEVER contains `HistoricalTurn`).
// - `turnHistory`: independent array enriched with live `sourceSessionLiveness` / `sourceSessionRunning`.

import {
  isRunningLiveness,
  type BoardModel,
  type BoardProjection,
  type DecisionCard,
  type DecisionEntity,
  type ExecutionTree,
  type ExecutionTreeNode,
  type InterruptedChildRef,
  type LinkedSessionSummary,
  type SessionCard,
  type SessionEntity,
  type SessionId,
  type TurnHistoryCard
} from './types'

function makeSessionCard(session: SessionEntity): SessionCard {
  return {
    cardType: 'session',
    id: session.id,
    session,
    needsDecision: session.liveness === 'blocked_on_human',
    hasUnackedHardHealth: session.hasUnackedHardHealth,
    isReadPending: session.attention === 'read'
  }
}

function makeLinkedSessionSummary(session: SessionEntity): LinkedSessionSummary {
  const replyPreview = session.reply ? session.reply.trim().slice(0, 160) : undefined
  return {
    sessionId: session.id,
    title: session.title,
    liveness: session.liveness,
    health: session.health,
    ...(replyPreview ? { replyPreview } : {}),
    updatedAt: session.updatedAt,
    hasUnackedHardHealth: session.hasUnackedHardHealth
  }
}

function sortWorkingIds(
  ids: SessionId[],
  sessionsById: Record<SessionId, SessionEntity>
): SessionId[] {
  return [...ids].sort((a, b) => {
    const sa = sessionsById[a]
    const sb = sessionsById[b]
    const wa = sa?.workingSinceAt ?? sa?.updatedAt ?? 0
    const wb = sb?.workingSinceAt ?? sb?.updatedAt ?? 0
    if (wa !== wb) return wb - wa
    return a < b ? -1 : a > b ? 1 : 0
  })
}

function sortReviewCards(
  cards: Array<DecisionCard | SessionCard>
): Array<DecisionCard | SessionCard> {
  return [...cards].sort((a, b) => {
    // Section 1 (Unread / Blocking pinned on top):
    //   0: Unread DecisionCard (Needs you)
    //   1: blocked_on_human SessionCard
    //   2: Unread hard-interrupted SessionCard
    //   3: Normal unread SessionCard
    // Section 2 (Read-pending / 已读待操作 below):
    //   4: Read hard-interrupted SessionCard (uncompleted)
    //   5: Normal read-pending SessionCard
    const rank = (c: DecisionCard | SessionCard): number => {
      if (c.cardType === 'decision') return 0
      if (c.needsDecision) return 1
      if (!c.isReadPending) {
        return c.hasUnackedHardHealth ? 2 : 3
      }
      return c.hasUnackedHardHealth ? 4 : 5
    }
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    const ta =
      a.cardType === 'decision'
        ? a.decision.updatedAt
        : a.isReadPending
          ? a.session.readAt ?? a.session.reviewSinceAt ?? a.session.updatedAt
          : a.session.reviewSinceAt ?? a.session.updatedAt
    const tb =
      b.cardType === 'decision'
        ? b.decision.updatedAt
        : b.isReadPending
          ? b.session.readAt ?? b.session.reviewSinceAt ?? b.session.updatedAt
          : b.session.reviewSinceAt ?? b.session.updatedAt
    if (ta !== tb) return tb - ta
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function sortByUpdatedDesc(
  cards: Array<DecisionCard | SessionCard>
): Array<DecisionCard | SessionCard> {
  return [...cards].sort((a, b) => {
    const ta = a.cardType === 'decision' ? a.decision.updatedAt : a.session.updatedAt
    const tb = b.cardType === 'decision' ? b.decision.updatedAt : b.session.updatedAt
    if (ta !== tb) return tb - ta
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

function collectInterruptedChildRefs(
  rootId: SessionId,
  model: BoardModel,
  workingSet: Set<SessionId>
): InterruptedChildRef[] {
  const refs: InterruptedChildRef[] = []
  const visited = new Set<SessionId>([rootId])
  const queue: Array<{ id: SessionId; relDepth: number }> = []

  for (const childId of model.dag.childIdsById[rootId] ?? []) {
    queue.push({ id: childId, relDepth: 1 })
  }

  while (queue.length > 0) {
    const { id, relDepth } = queue.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    const child = model.sessionsById[id]
    if (!child) continue
    if (!workingSet.has(id) && child.hasUnackedHardHealth) {
      refs.push({
        sessionId: child.id,
        title: child.title,
        agent: child.agent,
        ...(child.botName !== undefined ? { botName: child.botName } : {}),
        health: child.health,
        updatedAt: child.updatedAt,
        depth: relDepth
      })
    }
    // Only traverse further through children that are NOT themselves separate working parents
    // (working child nodes carry their own drawer refs).
    if (!workingSet.has(id)) {
      for (const grandChildId of model.dag.childIdsById[id] ?? []) {
        queue.push({ id: grandChildId, relDepth: relDepth + 1 })
      }
    }
  }

  refs.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
  })
  return refs
}

function buildWorkingExecutionTree(model: BoardModel): {
  workingTree: ExecutionTree
  workingCards: SessionCard[]
} {
  const workingSessions = model.sessions.filter((s) => isRunningLiveness(s.liveness))
  const workingSet = new Set<SessionId>(workingSessions.map((s) => s.id))
  const workingCards = workingSessions.map(makeSessionCard)

  const nodesById: Record<SessionId, ExecutionTreeNode> = {}
  const childIdsByParent: Record<SessionId, SessionId[]> = {}
  const roots: SessionId[] = []
  const orphanRoots: SessionId[] = []

  for (const s of workingSessions) {
    childIdsByParent[s.id] = []
  }

  for (const s of workingSessions) {
    const parentEdge = s.parentEdge
    const hasActiveWorkingParent =
      parentEdge != null && parentEdge.active && workingSet.has(parentEdge.parentId)

    if (hasActiveWorkingParent) {
      childIdsByParent[parentEdge.parentId].push(s.id)
    } else {
      roots.push(s.id)
      const isOrphan =
        (parentEdge != null && !workingSet.has(parentEdge.parentId)) ||
        Boolean(s.orphanParentLabel)
      if (isOrphan) {
        orphanRoots.push(s.id)
      }
    }
  }

  const sortedRoots = sortWorkingIds(roots, model.sessionsById)
  const sortedOrphanRoots = sortWorkingIds(orphanRoots, model.sessionsById)

  // Compute working-tree relative depth cleanly from working roots (guaranteed acyclic by `model.dag`).
  const treeDepthById: Record<SessionId, number> = {}
  const assignTreeDepth = (id: SessionId, depth: number): void => {
    treeDepthById[id] = depth
    const sortedChildren = sortWorkingIds(childIdsByParent[id] ?? [], model.sessionsById)
    childIdsByParent[id] = sortedChildren
    for (const cid of sortedChildren) {
      assignTreeDepth(cid, depth + 1)
    }
  }
  for (const rootId of sortedRoots) {
    assignTreeDepth(rootId, 0)
  }

  for (const s of workingSessions) {
    const parentEdge = s.parentEdge
    const hasActiveWorkingParent =
      parentEdge != null && parentEdge.active && workingSet.has(parentEdge.parentId)

    nodesById[s.id] = {
      sessionId: s.id,
      depth: treeDepthById[s.id] ?? 0,
      parentId: hasActiveWorkingParent ? parentEdge.parentId : null,
      edgeKind: hasActiveWorkingParent ? parentEdge.kind : null,
      childIds: childIdsByParent[s.id] ?? [],
      subtreeStats: s.subtreeStats,
      card: makeSessionCard(s),
      interruptedChildRefs: collectInterruptedChildRefs(s.id, model, workingSet)
    }
  }

  const workingTotal = workingSessions.length
  const workingRoots = sortedRoots.length
  const workingSubtasks = workingTotal - workingRoots

  workingCards.sort((a, b) => {
    const wa = a.session.workingSinceAt ?? a.session.updatedAt
    const wb = b.session.workingSinceAt ?? b.session.updatedAt
    if (wa !== wb) return wb - wa
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  return {
    workingTree: {
      roots: sortedRoots,
      orphanRoots: sortedOrphanRoots,
      nodesById,
      counts: {
        workingRoots,
        workingSubtasks,
        workingTotal
      }
    },
    workingCards
  }
}

export function projectBoardModel(model: BoardModel): BoardProjection {
  const { workingTree, workingCards } = buildWorkingExecutionTree(model)

  // Identify unread decisions grouped by linked session so unread linked sessions can be
  // visually collapsed onto the primary unread DecisionCard without deleting the SessionEntity.
  const unreadDecisionsBySession = new Map<SessionId, DecisionEntity[]>()
  for (const d of model.decisions) {
    if (d.attention !== 'unread' || !d.linkedSessionId) continue
    let list = unreadDecisionsBySession.get(d.linkedSessionId)
    if (!list) {
      list = []
      unreadDecisionsBySession.set(d.linkedSessionId, list)
    }
    list.push(d)
  }

  const reviewEligibleSessionIds = new Set<SessionId>()
  for (const s of model.sessions) {
    const isReviewEligible =
      s.liveness === 'blocked_on_human' ||
      s.hasUnackedHardHealth ||
      (s.liveness === 'idle' && (s.attention === 'unread' || s.attention === 'read'))
    if (isReviewEligible) {
      reviewEligibleSessionIds.add(s.id)
    }
  }

  const collapsedIntoDecisionSessionIds = new Set<SessionId>()
  const reviewCards: Array<DecisionCard | SessionCard> = []
  const snoozedCards: Array<DecisionCard | SessionCard> = []
  const doneCards: Array<DecisionCard | SessionCard> = []
  const archivedCards: Array<DecisionCard | SessionCard> = []

  // Project DecisionEntities independently.
  for (const d of model.decisions) {
    let linkedSessionSummary: LinkedSessionSummary | null = null
    if (d.attention === 'unread' && d.linkedSessionId) {
      const linked = model.sessionsById[d.linkedSessionId]
      const list = unreadDecisionsBySession.get(d.linkedSessionId) ?? []
      // Attach the collapsed summary to the first unread decision linked to this session
      // when that session is also unread in review.
      if (linked && reviewEligibleSessionIds.has(linked.id) && list[0]?.id === d.id) {
        linkedSessionSummary = makeLinkedSessionSummary(linked)
        collapsedIntoDecisionSessionIds.add(linked.id)
      }
    }

    const card: DecisionCard = {
      cardType: 'decision',
      id: d.id,
      decision: d,
      linkedSessionSummary
    }

    if (d.attention === 'unread') {
      reviewCards.push(card)
    } else if (d.attention === 'snoozed') {
      snoozedCards.push(card)
    } else if (d.attention === 'archived') {
      archivedCards.push(card)
    } else {
      doneCards.push(card)
    }
  }

  // Project SessionEntities into non-working tabs (working is already in workingTree/workingCards).
  for (const s of model.sessions) {
    const card = makeSessionCard(s)

    if (reviewEligibleSessionIds.has(s.id)) {
      if (!collapsedIntoDecisionSessionIds.has(s.id)) {
        reviewCards.push(card)
      }
      continue
    }

    if (isRunningLiveness(s.liveness)) {
      continue
    }

    // Idle or offline_backfill without unacked hard health:
    if (s.attention === 'snoozed') {
      snoozedCards.push(card)
    } else if (s.attention === 'archived') {
      archivedCards.push(card)
    } else if (s.attention === 'acked' && !s.hiddenInDone) {
      doneCards.push(card)
    }
  }

  const sortedReview = sortReviewCards(reviewCards)
  const sortedSnoozed = sortByUpdatedDesc(snoozedCards)
  const sortedDone = sortByUpdatedDesc(doneCards)
  const sortedArchived = sortByUpdatedDesc(archivedCards)

  // Project HistoricalTurns into a strictly separate array (NEVER mixed into `doneCards`).
  const turnHistoryCards: TurnHistoryCard[] = [...model.turnHistory]
    .sort((a, b) => {
      if (a.completedAt !== b.completedAt) return b.completedAt - a.completedAt
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .map((turn) => {
      const source = model.sessionsById[turn.sessionId] ?? null
      const sourceSessionLiveness = source ? source.liveness : null
      const sourceSessionRunning = source ? isRunningLiveness(source.liveness) : false
      return {
        cardType: 'turn_history',
        id: turn.id,
        turn,
        sourceSessionLiveness,
        sourceSessionRunning
      }
    })

  const unreadReviewCards: Array<DecisionCard | SessionCard> = []
  const readPendingCards: SessionCard[] = []
  for (const card of sortedReview) {
    if (card.cardType === 'session' && card.isReadPending) {
      readPendingCards.push(card)
    } else {
      unreadReviewCards.push(card)
    }
  }

  const needsDecision = unreadReviewCards.reduce((acc, card) => {
    if (card.cardType === 'decision') return acc + 1
    return acc + (card.needsDecision ? 1 : 0)
  }, 0)

  return {
    workingTree,
    workingCards,
    reviewCards: sortedReview,
    unreadReviewCards,
    readPendingCards,
    snoozedCards: sortedSnoozed,
    doneCards: sortedDone,
    archivedCards: sortedArchived,
    turnHistoryCards,
    counts: {
      pending: sortedReview.length,
      unread: unreadReviewCards.length,
      readPending: readPendingCards.length,
      needsDecision,
      workingTotal: workingTree.counts.workingTotal,
      workingRoots: workingTree.counts.workingRoots,
      workingSubtasks: workingTree.counts.workingSubtasks,
      snoozed: sortedSnoozed.length,
      done: sortedDone.length,
      turnHistory: turnHistoryCards.length,
      archived: sortedArchived.length
    }
  }
}
