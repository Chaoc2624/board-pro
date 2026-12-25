// Shared fixture builders and executable checker for all 12 mandatory domain invariants.

import assert from 'node:assert/strict'
import {
  deriveBoardModel,
  hasTargetStartedNewerTurnAfterClose,
  isCrossBotEdgeClosedForTarget,
  isDecisionCollapsedPureReplySession,
  isDedicatedCrossBotTopic,
  isRunningLiveness,
  isWorkingDismissalActive,
  normalizeBareSessionId,
  type BoardProjection,
  type DeriveResult,
  type EngineCarryState,
  type RawCrossBotEdge,
  type RawNeedsYouItemFact,
  type RawSessionFact,
  type RawWorldSnapshot,
  type UserIntentLedger
} from '../index'

export const BASE_TS = 1_797_540_000_000

export function makeSession(overrides: Partial<RawSessionFact> & { id: string }): RawSessionFact {
  const bareId = overrides.bareId ?? normalizeBareSessionId(overrides.id)
  return {
    bareId,
    title: `Session ${bareId}`,
    workspace: 'main-ws',
    agent: 'antigravity',
    isBotChat: false,
    isHomeChat: false,
    isTerminal: false,
    isTidyUp: false,
    isBackfilledBotChat: false,
    isSupervisedWorker: false,
    isDispatchedWorkerPrompt: false,
    hadHumanInteraction: true,
    rawState: 'done',
    updatedAt: BASE_TS,
    prompt: `User prompt for ${bareId}`,
    reply: `Substantive reply for ${bareId}.`,
    activeBgTaskCount: 0,
    ownActiveChildCount: 0,
    interruption: null,
    pendingReplyAt: null,
    origin: 'human',
    ...overrides
  }
}

export function makeDecision(
  overrides: Partial<RawNeedsYouItemFact> & { id: string }
): RawNeedsYouItemFact {
  return {
    botName: 'CoordBot',
    title: `Decision ${overrides.id}`,
    version: 1,
    chatId: null,
    updatedAt: BASE_TS,
    ...overrides
  }
}

export function makeCrossBotEdge(
  overrides: Partial<RawCrossBotEdge> & {
    id: string
    sourceSessionId: string
    targetSessionId: string
  }
): RawCrossBotEdge {
  return {
    purpose: 'question',
    rootKey: null,
    depth: null,
    answersRequest: null,
    hasReply: false,
    repliedAt: null,
    endedAt: null,
    createdAt: BASE_TS,
    lastAt: BASE_TS,
    ...overrides
  }
}

export function makeWorld(overrides: Partial<RawWorldSnapshot> = {}): RawWorldSnapshot {
  return {
    capturedAt: BASE_TS,
    partialSnapshot: false,
    rawSessions: [],
    processEdges: [],
    orchestrationEdges: [],
    crossBotEdges: [],
    needsYouItems: [],
    waitingExternalSessionIds: [],
    ...overrides
  }
}

export interface InvariantCheckContext {
  world: RawWorldSnapshot
  prevLedger: UserIntentLedger
  prevCarry?: EngineCarryState
  result: DeriveResult
  projection: BoardProjection
  now: number
  label?: string
}

/**
 * Verifies all 12 mandatory domain invariants on any engine transition step.
 */
export function assertAllTwelveInvariants(ctx: InvariantCheckContext): void {
  const { world, prevLedger, prevCarry, result, projection, now } = ctx
  const tag = ctx.label ? `[${ctx.label}] ` : ''
  const { model } = result

  // --- Invariant 1: Entity Conservation (Zero Silent Swallow) ---
  const expectedSessions = new Map<string, RawSessionFact>()
  for (const raw of world.rawSessions) {
    if (raw.isTidyUp) continue
    if (!expectedSessions.has(raw.id)) expectedSessions.set(raw.id, raw)
  }
  assert.equal(
    model.sessions.length,
    expectedSessions.size,
    `${tag}I1: session entity count must match non-TidyUp raw sessions`
  )
  for (const [id] of expectedSessions) {
    assert.ok(model.sessionsById[id], `${tag}I1: session ${id} missing from model`)
  }
  for (const s of model.sessions) {
    assert.equal(expectedSessions.get(s.id)?.isTidyUp, false, `${tag}I1: TidyUp session leaked`)
  }

  const expectedDecisions = new Map<string, RawNeedsYouItemFact>()
  for (const item of world.needsYouItems) {
    if (!expectedDecisions.has(item.id)) expectedDecisions.set(item.id, item)
  }
  assert.equal(
    model.decisions.length,
    expectedDecisions.size,
    `${tag}I1: decision entity count must match raw needsYouItems`
  )

  // Every session entity must be accounted for in projection (working, review, collapsed on unread decision, snoozed, done, archived, or hiddenInDone).
  const projectedWorkingIds = new Set(projection.workingCards.map((c) => c.id))
  const projectedReviewSessionIds = new Set<string>()
  const collapsedReviewSessionIds = new Set<string>()
  for (const c of projection.reviewCards) {
    if (c.cardType === 'session') projectedReviewSessionIds.add(c.id)
    else if (c.linkedSessionSummary) collapsedReviewSessionIds.add(c.linkedSessionSummary.sessionId)
  }
  const projectedSnoozedSessionIds = new Set(
    projection.snoozedCards.filter((c) => c.cardType === 'session').map((c) => c.id)
  )
  const projectedDoneSessionIds = new Set(
    projection.doneCards.filter((c) => c.cardType === 'session').map((c) => c.id)
  )
  const projectedArchivedSessionIds = new Set(
    projection.archivedCards.filter((c) => c.cardType === 'session').map((c) => c.id)
  )

  const unreadDecisionSessionIds = new Set(
    model.decisions
      .filter((d) => d.attention === 'unread' && d.linkedSessionId)
      .map((d) => d.linkedSessionId as string)
  )

  for (const s of model.sessions) {
    const accounted =
      projectedWorkingIds.has(s.id) ||
      projectedReviewSessionIds.has(s.id) ||
      collapsedReviewSessionIds.has(s.id) ||
      projectedSnoozedSessionIds.has(s.id) ||
      projectedDoneSessionIds.has(s.id) ||
      projectedArchivedSessionIds.has(s.id) ||
      (s.hiddenInDone && s.attention === 'acked')
    assert.ok(accounted, `${tag}I1: session ${s.id} was silently swallowed from projection`)
    // Running-priority invariant (Item #398) & Decision pure-reply collapse invariant (v0.10.14):
    // Any running session MUST NEVER appear in doneCards or archivedCards. When it is a pure
    // self-reply under an active unread DecisionCard, it collapses into `DecisionCard.linkedSessionSummary`
    // and MUST NOT duplicate into workingCards; otherwise it MUST appear in workingCards.
    if (isRunningLiveness(s.liveness)) {
      assert.equal(
        projectedDoneSessionIds.has(s.id),
        false,
        `${tag}I1/RunningPriority: running session ${s.id} (${s.liveness}) leaked into doneCards`
      )
      assert.equal(
        projectedArchivedSessionIds.has(s.id),
        false,
        `${tag}I1/RunningPriority: running session ${s.id} (${s.liveness}) leaked into archivedCards`
      )
      const pureDecisionReply = isDecisionCollapsedPureReplySession(s, model, unreadDecisionSessionIds)
      if (pureDecisionReply) {
        assert.equal(
          projectedWorkingIds.has(s.id),
          false,
          `${tag}I1/DecisionSingleCard: pure follow-up reply ${s.id} must not clone into workingCards`
        )
        assert.equal(
          collapsedReviewSessionIds.has(s.id),
          true,
          `${tag}I1/DecisionSingleCard: pure follow-up reply ${s.id} must surface on its unread DecisionCard`
        )
      } else {
        assert.equal(
          projectedWorkingIds.has(s.id),
          true,
          `${tag}I1/RunningPriority: non-collapsed running session ${s.id} (${s.liveness}) must stay in workingCards`
        )
      }
    }
  }

  // --- Invariant 2: Decision Dual-Track Orthogonality ---
  const reviewDecisionIds = new Set(
    projection.reviewCards.filter((c) => c.cardType === 'decision').map((c) => c.id)
  )
  for (const rawItem of expectedDecisions.values()) {
    const intent = result.ledger.decisionIntents[rawItem.id]
    const shouldBeUnread =
      !intent ||
      rawItem.version > intent.ackedVersion ||
      (intent.status === 'snoozed' &&
        intent.snooze?.mode === 'until_time' &&
        intent.snooze.untilAt != null &&
        now >= intent.snooze.untilAt)
    const entity = model.decisionsById[rawItem.id]
    if (shouldBeUnread) {
      assert.equal(entity.attention, 'unread', `${tag}I2: decision ${rawItem.id} must stay unread`)
      assert.ok(
        reviewDecisionIds.has(rawItem.id),
        `${tag}I2: unread decision ${rawItem.id} must appear in reviewCards`
      )
    }
  }

  // --- Invariant 3: Fast/Slow Non-Degradation ---
  if (world.partialSnapshot && prevCarry) {
    for (const [sid] of Object.entries(prevCarry.confirmedBgTasks)) {
      const raw = expectedSessions.get(sid)
      if (!raw || raw.isBackfilledBotChat) continue
      if (raw.rawState === 'blocked' || raw.rawState === 'waiting') continue
      const entity = model.sessionsById[sid]
      if (isWorkingDismissalActive(raw, result.ledger.sessionIntents[sid], entity.hasUnackedHardHealth)) {
        continue
      }
      assert.ok(
        entity.liveness === 'running_self' || entity.liveness === 'running_bg_tasks',
        `${tag}I3: partialSnapshot must not downgrade confirmed bg-task session ${sid} (got ${entity.liveness})`
      )
    }
  }

  // --- Invariant 4: Execution Graph Strict DAG ---
  const { dag } = model
  for (const id of dag.nodeIds) {
    const edge = dag.parentEdgeById[id]
    if (edge) {
      assert.notEqual(edge.parentId, id, `${tag}I4: self-loop on ${id}`)
      assert.ok(
        dag.childIdsById[edge.parentId]?.includes(id),
        `${tag}I4: parent ${edge.parentId} missing child ${id}`
      )
      assert.equal(
        dag.depthById[id],
        (dag.depthById[edge.parentId] ?? 0) + 1,
        `${tag}I4: depth mismatch on ${id}`
      )
    } else {
      assert.equal(dag.depthById[id], 0, `${tag}I4: root ${id} must have depth 0`)
    }
    // Walk up to ensure strict acyclicity.
    const seen = new Set<string>()
    let cur: string | null = id
    while (cur !== null) {
      assert.ok(!seen.has(cur), `${tag}I4: cycle detected involving ${cur}`)
      seen.add(cur)
      cur = dag.parentEdgeById[cur]?.parentId ?? null
    }
  }
  const incomingCount = new Map<string, number>()
  for (const edge of dag.edges) {
    incomingCount.set(edge.childId, (incomingCount.get(edge.childId) ?? 0) + 1)
  }
  for (const [cid, count] of incomingCount) {
    assert.equal(count, 1, `${tag}I4: node ${cid} has ${count} parent edges`)
  }

  // --- Invariant 5: Strong Edge Priority ---
  const canonicalByKey = new Map<string, string>()
  for (const raw of expectedSessions.values()) {
    canonicalByKey.set(raw.id, raw.id)
    canonicalByKey.set(normalizeBareSessionId(raw.bareId || raw.id), raw.id)
  }
  const resolveId = (x: string): string | null =>
    canonicalByKey.get(x) ?? canonicalByKey.get(normalizeBareSessionId(x)) ?? null

  const strongChildren = new Set<string>()
  for (const e of world.processEdges) {
    const p = resolveId(e.parentId)
    const c = resolveId(e.childId)
    if (p && c && p !== c) strongChildren.add(c)
  }
  for (const e of world.orchestrationEdges) {
    const p = resolveId(e.parentId)
    const c = resolveId(e.childId)
    if (p && c && p !== c) strongChildren.add(c)
  }
  for (const cid of strongChildren) {
    const pe = dag.parentEdgeById[cid]
    if (pe) {
      assert.equal(
        pe.strength,
        'strong',
        `${tag}I5: soft edge ${pe.kind} must not override strong edge on ${cid}`
      )
    }
  }

  // --- Invariant 6: Health Orthogonal to Liveness ---
  for (const s of model.sessions) {
    const raw = expectedSessions.get(s.id)!
    const isSub =
      !raw.isBotChat &&
      !raw.hadHumanInteraction &&
      (raw.origin === 'worker' ||
        raw.isSupervisedWorker ||
        raw.isDispatchedWorkerPrompt ||
        s.parentEdge?.strength === 'strong')
    if (raw.interruption && raw.interruption.hard && !(isSub && raw.interruption.kind === 'stalled')) {
      assert.equal(s.health.kind, raw.interruption.kind, `${tag}I6: health dropped on ${s.id}`)
      assert.equal(s.health.hard, true, `${tag}I6: hard flag dropped on ${s.id}`)
    }
  }

  // --- Invariant 7: Quota Isolation ---
  for (const s of model.sessions) {
    const raw = expectedSessions.get(s.id)!
    if (!raw.interruption) {
      assert.equal(s.health.kind, 'ok', `${tag}I7: healthy session ${s.id} got contaminated health`)
    }
  }
  for (const d of model.decisions) {
    if (d.linkedSessionId) {
      const linked = model.sessionsById[d.linkedSessionId]
      if (linked && !linked.isBackfilledBotChat && linked.health.kind === 'ok') {
        assert.equal(
          d.routeHealth,
          'direct',
          `${tag}I7: healthy linked session ${linked.id} must have direct routeHealth`
        )
      }
    }
  }

  // --- Invariant 8: HistoricalTurn Isolation ---
  for (const c of projection.doneCards) {
    assert.notEqual(
      (c as { cardType: string }).cardType,
      'turn_history',
      `${tag}I8: HistoricalTurn leaked into doneCards`
    )
  }
  for (const c of projection.snoozedCards) {
    assert.notEqual(
      (c as { cardType: string }).cardType,
      'turn_history',
      `${tag}I8: HistoricalTurn leaked into snoozedCards`
    )
  }
  for (const th of projection.turnHistoryCards) {
    const src = model.sessionsById[th.turn.sessionId]
    if (src) {
      assert.equal(
        th.sourceSessionRunning,
        isRunningLiveness(src.liveness),
        `${tag}I8: turnHistoryCard sourceSessionRunning out of sync for ${th.turn.id}`
      )
    }
  }

  // --- Invariant 9: Monotonic AckCursor & ReadCursor ---
  for (const [sid, prevRec] of Object.entries(prevLedger.sessionIntents)) {
    const nextRec = result.ledger.sessionIntents[sid]
    if (prevRec.ackCursor) {
      assert.ok(nextRec?.ackCursor, `${tag}I9: ackCursor cleared on ${sid}`)
      assert.ok(
        nextRec.ackCursor.turnAt >= prevRec.ackCursor.turnAt,
        `${tag}I9: ackCursor.turnAt regressed on ${sid}`
      )
    }
    if (prevRec.readCursor) {
      assert.ok(nextRec?.readCursor, `${tag}I9: readCursor cleared on ${sid}`)
      assert.ok(
        nextRec.readCursor.turnAt >= prevRec.readCursor.turnAt,
        `${tag}I9: readCursor.turnAt regressed on ${sid}`
      )
    }
  }

  // --- Invariant 10: Idempotence (Zero Dirty Write on Repeat) ---
  const repeat = deriveBoardModel(world, result.ledger, result.carryState, now, {
    turnHistory: result.turnHistory
  })
  assert.equal(repeat.ledgerDirty, false, `${tag}I10: repeat call set ledgerDirty=true`)
  assert.equal(repeat.turnHistoryDirty, false, `${tag}I10: repeat call set turnHistoryDirty=true`)
  assert.deepEqual(repeat.model, result.model, `${tag}I10: repeat call diverged from first model`)

  // --- Invariant 11: Single-Tree Count Consistency ---
  const { workingTree, workingCards, counts } = projection
  assert.equal(
    workingTree.counts.workingRoots + workingTree.counts.workingSubtasks,
    workingTree.counts.workingTotal,
    `${tag}I11: workingRoots + workingSubtasks !== workingTotal`
  )
  assert.equal(
    workingTree.roots.length,
    workingTree.counts.workingRoots,
    `${tag}I11: roots.length !== workingRoots`
  )
  assert.equal(
    Object.keys(workingTree.nodesById).length,
    workingTree.counts.workingTotal,
    `${tag}I11: nodesById size !== workingTotal`
  )
  assert.equal(
    workingCards.length,
    counts.workingTotal,
    `${tag}I11: workingCards.length !== counts.workingTotal`
  )
  assert.equal(counts.workingRoots, workingTree.counts.workingRoots, `${tag}I11: workingRoots mismatch`)
  assert.equal(
    counts.workingSubtasks,
    workingTree.counts.workingSubtasks,
    `${tag}I11: workingSubtasks mismatch`
  )
  assert.equal(counts.unread + counts.readPending, counts.pending, `${tag}I11: unread + readPending !== pending`)
  assert.equal(counts.pending, projection.reviewCards.length, `${tag}I11: pending !== reviewCards.length`)
  assert.equal(counts.unread, projection.unreadReviewCards.length, `${tag}I11: unread !== unreadReviewCards.length`)
  assert.equal(counts.readPending, projection.readPendingCards.length, `${tag}I11: readPending !== readPendingCards.length`)
  assert.ok(counts.needsDecision <= counts.unread, `${tag}I11: needsDecision > unread`)
  assert.equal(counts.turnHistory, projection.turnHistoryCards.length, `${tag}I11: turnHistory count mismatch`)

  // Pending stable ordering invariant (v0.10.1):
  // - Strong blockers (DecisionCard -> blocked_on_human) ALWAYS precede all non-blocking pending cards.
  // - Non-blocking pending cards (unread & read-pending mixed) stay ordered strictly by stable
  //   `reviewSinceAt ?? updatedAt` desc + id asc (NEVER split by `isReadPending` or shifted by `readAt`).
  const reviewRank = (c: (typeof projection.reviewCards)[number]): number => {
    if (c.cardType === 'decision') return 0
    if (c.needsDecision) return 1
    return 2
  }
  const reviewTs = (c: (typeof projection.reviewCards)[number]): number =>
    c.cardType === 'decision' ? c.decision.updatedAt : (c.session.reviewSinceAt ?? c.session.updatedAt)

  for (let i = 1; i < projection.reviewCards.length; i += 1) {
    const prev = projection.reviewCards[i - 1]
    const curr = projection.reviewCards[i]
    const prevRank = reviewRank(prev)
    const currRank = reviewRank(curr)
    assert.ok(
      prevRank <= currRank,
      `${tag}I11: blocker rank order violated (${prev.id} rank ${prevRank} before ${curr.id} rank ${currRank})`
    )
    if (prevRank === currRank) {
      const prevTs = reviewTs(prev)
      const currTs = reviewTs(curr)
      assert.ok(
        prevTs > currTs || (prevTs === currTs && prev.id <= curr.id),
        `${tag}I11: reviewCards stable timestamp order violated (${prev.id}@${prevTs} before ${curr.id}@${currTs})`
      )
    }
  }

  // --- Invariant 12: Closed Soft Edge Auto-Severing ---
  for (const edge of world.crossBotEdges) {
    const srcId = resolveId(edge.sourceSessionId)
    const tgtId = resolveId(edge.targetSessionId)
    if (!srcId || !tgtId) continue
    const tgtRaw = expectedSessions.get(tgtId)
    if (!tgtRaw) continue
    const closedAt = Math.max(
      edge.repliedAt ?? 0,
      edge.endedAt ?? 0,
      edge.hasReply && edge.repliedAt == null && edge.endedAt == null ? edge.lastAt : 0
    )
    const tgtHasActiveDesc = Boolean(dag.hasActiveDescendantById[tgtId])
    const isClosed = isCrossBotEdgeClosedForTarget(edge, tgtRaw, tgtHasActiveDesc)
    if (!isClosed) continue
    const startedNewTurn = hasTargetStartedNewerTurnAfterClose(edge, tgtRaw, closedAt)
    if (startedNewTurn) {
      const pe = dag.parentEdgeById[tgtId]
      if (pe && pe.kind === 'cross_bot_delegation' && pe.requestId === edge.id) {
        assert.fail(`${tag}I12: closed soft edge ${edge.id} was not severed after newer target turn`)
      }
    }
  }

  // --- Invariant 13: Single-Tree Attachment & Dedicated Cross-Bot Subtask Non-Orphaning ---
  const workingRootSet = new Set(workingTree.roots)
  const workingOrphanRootSet = new Set(workingTree.orphanRoots)
  for (const [id, node] of Object.entries(workingTree.nodesById)) {
    const att = node.attachment
    assert.ok(att, `${tag}I13: Working tree node ${id} is missing authoritative attachment verdict`)
    if (att.kind === 'attached_child') {
      assert.equal(node.parentId, att.parentId, `${tag}I13: attached_child parentId mismatch on ${id}`)
      assert.equal(node.edgeKind, att.edgeKind, `${tag}I13: attached_child edgeKind mismatch on ${id}`)
      assert.ok(
        workingTree.nodesById[att.parentId],
        `${tag}I13: attached_child ${id} references missing working parent ${att.parentId}`
      )
      assert.equal(workingRootSet.has(id), false, `${tag}I13: attached_child ${id} leaked into workingTree.roots`)
      assert.equal(
        workingOrphanRootSet.has(id),
        false,
        `${tag}I13: attached_child ${id} leaked into workingTree.orphanRoots`
      )
    } else if (att.kind === 'orphan_subtask') {
      assert.equal(node.parentId, null, `${tag}I13: orphan_subtask ${id} must have null working parentId`)
      assert.equal(workingRootSet.has(id), true, `${tag}I13: orphan_subtask ${id} missing from workingTree.roots`)
      assert.equal(
        workingOrphanRootSet.has(id),
        true,
        `${tag}I13: orphan_subtask ${id} missing from workingTree.orphanRoots`
      )
      if (att.parentId !== null) {
        assert.equal(
          Boolean(workingTree.nodesById[att.parentId]),
          false,
          `${tag}I13: orphan_subtask ${id} has live working parent ${att.parentId} — MUST attach under parent instead of floating as standalone [Subtask]`
        )
      }
    } else {
      assert.equal(node.parentId, null, `${tag}I13: root ${id} must have null parentId`)
      assert.equal(workingRootSet.has(id), true, `${tag}I13: root ${id} missing from workingTree.roots`)
      assert.equal(workingOrphanRootSet.has(id), false, `${tag}I13: root ${id} leaked into workingTree.orphanRoots`)
    }

    // Active dedicated non-home cross-Bot subtasks MUST stay attached under their live non-blocked,
    // non-dismissed, non-decision-collapsed parent — never detaching into top-level roots or orphanRoots.
    const raw = expectedSessions.get(id)
    const entity = model.sessionsById[id]
    const pe = entity?.parentEdge
    if (raw && isDedicatedCrossBotTopic(raw) && pe && pe.kind === 'cross_bot_delegation') {
      const parentRaw = expectedSessions.get(pe.parentId)
      const parentEntity = model.sessionsById[pe.parentId]
      const parentDismissed =
        parentRaw != null &&
        parentEntity != null &&
        isWorkingDismissalActive(
          parentRaw,
          result.ledger.sessionIntents[pe.parentId],
          parentEntity.hasUnackedHardHealth
        )
      const parentBlockedOrCollapsed =
        parentEntity != null &&
        (parentEntity.liveness === 'blocked_on_human' ||
          isDecisionCollapsedPureReplySession(parentEntity, model, unreadDecisionSessionIds))
      if (parentRaw && parentEntity && !parentDismissed && !parentBlockedOrCollapsed) {
        assert.equal(
          pe.active,
          true,
          `${tag}I13: active dedicated cross-Bot subtask ${id} MUST keep parentEdge.active=true under ${pe.parentId}`
        )
        assert.ok(
          workingTree.nodesById[pe.parentId],
          `${tag}I13: parent ${pe.parentId} of active dedicated cross-Bot subtask ${id} MUST stay in workingTree`
        )
        assert.equal(
          att.kind,
          'attached_child',
          `${tag}I13: active dedicated cross-Bot subtask ${id} MUST attach under ${pe.parentId} instead of detaching as ${att.kind}`
        )
        assert.equal(node.parentId, pe.parentId, `${tag}I13: ${id} must mount directly under ${pe.parentId}`)
      }
    }
  }

  // --- Invariant 14: One failure, one place ---
  // A subtask failure owned by its parent never opens its own Pending or Done card, and stays reachable on the parent.
  const reviewById = new Map(projection.reviewCards.map((c) => [c.id, c]))
  const doneIds = new Set(projection.doneCards.map((c) => c.id))
  for (const s of model.sessions) {
    if (!s.failureOwnerId) continue
    assert.ok(model.sessionsById[s.failureOwnerId], `${tag}I14: owner of ${s.id} must be in the snapshot`)
    assert.equal(reviewById.has(s.id), false, `${tag}I14: owned failure ${s.id} leaked into Pending`)
    assert.equal(doneIds.has(s.id), false, `${tag}I14: unresolved failure ${s.id} looks finished in Done`)
    const ownerNode = workingTree.nodesById[s.failureOwnerId]
    if (ownerNode && !workingTree.nodesById[s.id]) {
      assert.ok(
        ownerNode.interruptedChildRefs.some((r) => r.sessionId === s.id),
        `${tag}I14: running parent ${s.failureOwnerId} must show failed subtask ${s.id}`
      )
    }
  }
  // Same cause, one card: no two Pending cards share an incident.
  const incidentKeys = projection.reviewCards.flatMap((c) =>
    c.cardType === 'session' && c.hasUnackedHardHealth && c.session.recovery ? [c.session.recovery.incidentKey] : []
  )
  assert.equal(new Set(incidentKeys).size, incidentKeys.length, `${tag}I14: one incident must have one Pending card`)
}
