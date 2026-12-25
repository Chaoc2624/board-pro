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
  type TurnHistoryCard,
  type WorkingTreeAttachment
} from './types'

function makeSessionCard(
  session: SessionEntity,
  unreadDecisionSessionIds?: ReadonlySet<SessionId>
): SessionCard {
  const hasPendingDecision = Boolean(unreadDecisionSessionIds?.has(session.id))
  return {
    cardType: 'session',
    id: session.id,
    session,
    needsDecision: session.liveness === 'blocked_on_human',
    hasUnackedHardHealth: session.hasUnackedHardHealth,
    isReadPending: session.attention === 'read',
    ...(hasPendingDecision ? { hasPendingDecision: true } : {})
  }
}

function makeLinkedSessionSummary(session: SessionEntity): LinkedSessionSummary {
  const replyPreview = session.reply ? session.reply.trim().slice(0, 160) : undefined
  const promptPreview = session.prompt ? session.prompt.replace(/\s+/g, ' ').trim().slice(0, 120) : undefined
  return {
    sessionId: session.id,
    title: session.title,
    liveness: session.liveness,
    health: session.health,
    ...(replyPreview ? { replyPreview } : {}),
    ...(promptPreview ? { promptPreview } : {}),
    ...(session.workingSinceAt != null ? { workingSinceAt: session.workingSinceAt } : {}),
    updatedAt: session.updatedAt,
    hasUnackedHardHealth: session.hasUnackedHardHealth
  }
}

/**
 * First-principles single-card collapse predicate for active (non-snoozed) DecisionCards:
 * Returns true ONLY when a session is owned by an unread DecisionCard in `review` AND is in a pure
 * self-reply turn (`running_self`) with zero active descendants, zero background commands/children,
 * and no active running parent. Such pure follow-up replies fold smoothly into the DecisionCard's
 * live breathing state instead of cloning a duplicate card in the Working tab.
 */
export function isDecisionCollapsedPureReplySession(
  session: SessionEntity,
  model: BoardModel,
  unreadDecisionSessionIds: ReadonlySet<SessionId>
): boolean {
  if (!unreadDecisionSessionIds.has(session.id)) return false
  if (session.liveness !== 'running_self') return false
  if (model.dag.hasActiveDescendantById[session.id]) return false
  if (session.activeBgTaskCount > 0 || session.ownActiveChildCount > 0 || session.subtreeStats.running > 0) {
    return false
  }
  const parentEdge = session.parentEdge
  if (parentEdge?.active) {
    const parent = model.sessionsById[parentEdge.parentId]
    if (parent && isRunningLiveness(parent.liveness)) return false
  }
  return true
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
    // Stable Pending ordering (v0.10.1):
    //   0: Unread DecisionCard (Needs you) — strong blocker pinned on top
    //   1: blocked_on_human SessionCard — strong blocker pinned on top
    //   2: All non-blocking pending cards (unread replies, read-pending, unread/read hard-interrupted)
    //      merged into ONE stable tier ordered strictly by arrival/reply timestamp (`reviewSinceAt || updatedAt`),
    //      NEVER splitting by `isReadPending` or sorting by `readAt` so clicking/marking read causes 0px / 0-index jump.
    const rank = (c: DecisionCard | SessionCard): number => {
      if (c.cardType === 'decision') return 0
      if (c.needsDecision) return 1
      return 2
    }
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    const ta =
      a.cardType === 'decision'
        ? a.decision.updatedAt
        : (a.session.reviewSinceAt ?? a.session.updatedAt)
    const tb =
      b.cardType === 'decision'
        ? b.decision.updatedAt
        : (b.session.reviewSinceAt ?? b.session.updatedAt)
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
    if (!workingSet.has(id) && (child.hasUnackedHardHealth || child.failureOwnerId)) {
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

function buildWorkingExecutionTree(
  model: BoardModel,
  unreadDecisionSessionIds: ReadonlySet<SessionId>,
  collapsedPureReplyIds: ReadonlySet<SessionId>
): {
  workingTree: ExecutionTree
  workingCards: SessionCard[]
} {
  const workingSessions = model.sessions.filter(
    (s) => isRunningLiveness(s.liveness) && !collapsedPureReplyIds.has(s.id)
  )
  const workingSet = new Set<SessionId>(workingSessions.map((s) => s.id))
  const workingCards = workingSessions.map((s) => makeSessionCard(s, unreadDecisionSessionIds))

  const nodesById: Record<SessionId, ExecutionTreeNode> = {}
  const childIdsByParent: Record<SessionId, SessionId[]> = {}
  const attachmentById: Record<SessionId, WorkingTreeAttachment> = {}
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
      attachmentById[s.id] = {
        kind: 'attached_child',
        parentId: parentEdge.parentId,
        edgeKind: parentEdge.kind
      }
    } else {
      roots.push(s.id)
      if (parentEdge != null && parentEdge.active && !workingSet.has(parentEdge.parentId)) {
        const parentEntity = model.sessionsById[parentEdge.parentId]
        const parentLabel = parentEntity
          ? parentEntity.botName || parentEntity.title || parentEntity.workspace
          : s.orphanParentLabel
        attachmentById[s.id] = {
          kind: 'orphan_subtask',
          reason: 'parent_not_working',
          parentId: parentEdge.parentId,
          ...(parentLabel ? { parentLabel } : {})
        }
        orphanRoots.push(s.id)
      } else if (parentEdge == null && Boolean(s.orphanParentLabel)) {
        attachmentById[s.id] = {
          kind: 'orphan_subtask',
          reason: 'parent_off_window',
          parentId: null,
          ...(s.orphanParentLabel ? { parentLabel: s.orphanParentLabel } : {})
        }
        orphanRoots.push(s.id)
      } else {
        attachmentById[s.id] = { kind: 'root' }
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
    const attachment = attachmentById[s.id] ?? { kind: 'root' as const }
    const attachedParentId = attachment.kind === 'attached_child' ? attachment.parentId : null
    const attachedEdgeKind = attachment.kind === 'attached_child' ? attachment.edgeKind : null

    nodesById[s.id] = {
      sessionId: s.id,
      depth: treeDepthById[s.id] ?? 0,
      parentId: attachedParentId,
      edgeKind: attachedEdgeKind,
      attachment,
      childIds: childIdsByParent[s.id] ?? [],
      subtreeStats: s.subtreeStats,
      card: makeSessionCard(s, unreadDecisionSessionIds),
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

/**
 * One cause, one card: pending sessions stopped by the same incident collapse onto the earliest failure.
 * The others stay reachable through `incidentMembers`; nothing is dropped.
 */
function collapseSameCauseCards(cards: Array<DecisionCard | SessionCard>): Array<DecisionCard | SessionCard> {
  const byIncident = new Map<string, SessionCard[]>()
  for (const card of cards) {
    if (card.cardType !== 'session' || card.needsDecision || !card.hasUnackedHardHealth) continue
    const key = card.session.recovery?.incidentKey
    if (!key) continue
    const list = byIncident.get(key)
    if (list) list.push(card)
    else byIncident.set(key, [card])
  }
  const folded = new Set<SessionId>()
  for (const list of byIncident.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => a.session.updatedAt - b.session.updatedAt || (a.id < b.id ? -1 : 1))
    const [lead, ...rest] = list
    lead.incidentMembers = rest.map((c) => ({
      sessionId: c.id,
      title: c.session.title,
      ...(c.session.botName ? { botName: c.session.botName } : {})
    }))
    // Seen once is seen: a later member of the same incident must not light the dot again.
    if (list.some((c) => c.isReadPending)) lead.isReadPending = true
    for (const c of rest) folded.add(c.id)
  }
  return folded.size > 0 ? cards.filter((c) => c.cardType !== 'session' || !folded.has(c.id)) : cards
}

export function projectBoardModel(model: BoardModel): BoardProjection {
  // Identify unread decisions grouped by linked session first so:
  // 1) pure follow-up replies (`running_self` with zero subtasks/bg tasks) fold into their unread DecisionCard
  //    instead of spawning a duplicate clone in the Working tab;
  // 2) review-eligible unread sessions linked to an unread DecisionCard also collapse losslessly onto it;
  // 3) running sessions with real concurrent subtasks/bg tasks stay in Working with `hasPendingDecision: true`.
  const unreadDecisionsBySession = new Map<SessionId, DecisionEntity[]>()
  const unreadDecisionSessionIds = new Set<SessionId>()
  for (const d of model.decisions) {
    if (d.attention !== 'unread' || !d.linkedSessionId) continue
    unreadDecisionSessionIds.add(d.linkedSessionId)
    let list = unreadDecisionsBySession.get(d.linkedSessionId)
    if (!list) {
      list = []
      unreadDecisionsBySession.set(d.linkedSessionId, list)
    }
    list.push(d)
  }

  const collapsedPureReplyIds = new Set<SessionId>()
  for (const s of model.sessions) {
    if (isDecisionCollapsedPureReplySession(s, model, unreadDecisionSessionIds)) {
      collapsedPureReplyIds.add(s.id)
    }
  }

  const { workingTree, workingCards } = buildWorkingExecutionTree(
    model,
    unreadDecisionSessionIds,
    collapsedPureReplyIds
  )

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
      // when that session is either review-eligible or a pure follow-up reply collapsed from Working.
      if (
        linked &&
        list[0]?.id === d.id &&
        (reviewEligibleSessionIds.has(linked.id) || collapsedPureReplyIds.has(linked.id))
      ) {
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
    const card = makeSessionCard(s, unreadDecisionSessionIds)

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

  // Pending parents show their own failed subtasks; running parents already do through the working tree.
  const workingIds = new Set<SessionId>(Object.keys(workingTree.nodesById))
  const failureOwnerIds = new Set(model.sessions.map((s) => s.failureOwnerId).filter(Boolean))
  for (const card of reviewCards) {
    if (card.cardType !== 'session' || !failureOwnerIds.has(card.id) || workingIds.has(card.id)) continue
    const refs = collectInterruptedChildRefs(card.id, model, workingIds).filter(
      (ref) => model.sessionsById[ref.sessionId]?.failureOwnerId
    )
    if (refs.length > 0) card.interruptedChildRefs = refs
  }

  const sortedReview = sortReviewCards(collapseSameCauseCards(reviewCards))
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
