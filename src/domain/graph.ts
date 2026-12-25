// Single deterministic acyclic execution graph builder (`buildExecutionDAG`).
//
// Design invariants:
// - Edge priority: process_child (strong) > active orchestration_worker (strong) > open cross_bot_delegation (soft).
// - N-hop reverse callbacks along `answersRequest` or shallower `rootKey`/`depth` ancestors are NEVER treated as parent edges.
// - Closed cross-Bot edges (`endedAt != null`, answered `question`, or replied `handoff` superseded by
//   Bot Home Chat / human / automation reuse) never propagate liveness upward and sever on newer target turns.
// - Un-ended `handoff` edges (`endedAt == null`) to a dedicated non-home Bot topic (`!hadHumanInteraction`)
//   stay active across initial acceptance `status` replies and child `worker_done` callbacks while subtasks run.
// - Each node receives at most one parent edge; incremental reachability guarantees zero cycles.

import {
  normalizeBareSessionId,
  type CrossBotDelegationPurpose,
  type ExecutionDAG,
  type ExecutionEdge,
  type RawCrossBotEdge,
  type RawOrchestrationEdge,
  type RawProcessEdge,
  type RawSessionFact,
  type SessionId,
  type SubtreeStats
} from './types'

export interface GraphNodeActivity {
  isSelfRunning: boolean
  isSelfBlocked: boolean
  isSelfHardInterrupted: boolean
}

export interface BuildExecutionDAGInput {
  sessions: readonly RawSessionFact[]
  processEdges: readonly RawProcessEdge[]
  orchestrationEdges: readonly RawOrchestrationEdge[]
  crossBotEdges: readonly RawCrossBotEdge[]
  /** Optional override for node activity (e.g. Fast Track non-degradation carry). */
  nodeActivityById?: Record<SessionId, GraphNodeActivity>
}

interface CandidateEdge extends ExecutionEdge {
  priority: number
  lastAt: number
}

interface ResolvedCrossBotEdge {
  raw: RawCrossBotEdge
  sourceId: SessionId
  targetId: SessionId
  rawEnded: boolean
  isClosed: boolean
  closedAt: number
}

const PRIORITY_PROCESS_ACTIVE = 100
const PRIORITY_PROCESS_INACTIVE = 90
const PRIORITY_ORCHESTRATION_ACTIVE = 80
const PRIORITY_ORCHESTRATION_INACTIVE = 75
const PRIORITY_CROSS_BOT_OPEN = 50
const PRIORITY_CROSS_BOT_REOPENED = 45
const PRIORITY_CROSS_BOT_CLOSED = 10
/** Tolerance for SQLite second-truncated timestamps vs millisecond session timestamps when checking Home Chat causality. */
const CROSS_BOT_HOME_TIME_SKEW_MS = 2_000

interface StrongChildFact {
  childId: SessionId
  active: boolean
  createdAt: number
  forMessageId: string | null
}

/** Single source of truth for cross-Bot delegation purposes (`handoff` | `question`). */
export function isCrossBotDelegationPurpose(
  purpose: string | null | undefined
): purpose is CrossBotDelegationPurpose {
  const normalized = (purpose || '').trim().toLowerCase()
  return normalized === 'handoff' || normalized === 'question'
}

/**
 * Single source of truth identifying a dedicated non-home Bot topic with no direct human turn.
 * Shared across DAG retention, orphan settlement, Pending suppression, and subtree completion rollup.
 */
export function isDedicatedCrossBotTopic(
  session: Pick<RawSessionFact, 'isBotChat' | 'isHomeChat' | 'hadHumanInteraction' | 'origin'> | undefined
): boolean {
  return Boolean(
    session &&
      session.isBotChat &&
      !session.isHomeChat &&
      !session.hadHumanInteraction &&
      session.origin === 'bot_topic'
  )
}

/**
 * Single source of truth: a dedicated non-home cross-Bot (`question` or `handoff`) child topic
 * that finished normally (`rawState === 'done'`) without human takeover.
 */
export function isDedicatedCrossBotSubtaskDone(
  edge: Pick<RawCrossBotEdge, 'purpose'>,
  target:
    | Pick<RawSessionFact, 'isBotChat' | 'isHomeChat' | 'hadHumanInteraction' | 'origin' | 'rawState'>
    | undefined
): boolean {
  return Boolean(
    isCrossBotDelegationPurpose(edge.purpose) &&
      isDedicatedCrossBotTopic(target) &&
      target!.rawState === 'done'
  )
}

/**
 * Single source of truth for whether a cross-Bot edge is still open for propagating off-window
 * worker/item liveness upward (`handoff` until `endedAt`; `question` until answered or `endedAt`).
 */
export function isCrossBotEdgeOpenForPropagation(edge: {
  purpose?: string | null
  endedAt?: number | null
  hasReply?: boolean
  repliedAt?: number | null
}): boolean {
  const p = (edge.purpose || '').trim().toLowerCase()
  if (p !== 'handoff' && p !== 'question') return false
  if (edge.endedAt != null && edge.endedAt > 0) return false
  if (p === 'question' && (edge.hasReply || (edge.repliedAt != null && edge.repliedAt > 0))) {
    return false
  }
  return true
}

/**
 * Returns true when `orchestration.db` recorded same-thread traffic (`thread_id = id` or `reply_to = id`)
 * strictly after an earlier `bot_request_outcomes.ended_at` (e.g. parent followed up in the same thread
 * after an initial blocker/status reply without creating a brand-new `bot_requests` row).
 */
export function hasPostEndCrossBotThreadActivity(
  edge: Pick<RawCrossBotEdge, 'endedAt' | 'threadLastAt' | 'repliedAt' | 'lastAt'>
): boolean {
  if (edge.endedAt == null || edge.endedAt <= 0) return false
  const latestThreadTs = Math.max(edge.threadLastAt ?? 0, edge.repliedAt ?? 0, edge.lastAt || 0)
  return latestThreadTs > edge.endedAt
}

/**
 * Single source of truth: a dedicated non-home cross-Bot topic (`!isHomeChat && !hadHumanInteraction`)
 * that is still actively executing its delegated work — either:
 * 1) actively supervising workers / background tasks / an `In progress` Bot item / active descendants, OR
 * 2) actively running (`rawState === 'working'` / self running) following same-thread continuation strictly
 *    after an earlier `bot_request_outcomes.ended_at`.
 *
 * Conversely, an isolated `rawState === 'working'` restart after `endedAt` with zero post-end thread
 * activity and zero supervised workers/items is NOT treated as active continuation (preserving the
 * closed-edge severing guard against stale parent resurrection).
 */
export function isDedicatedCrossBotTargetActive(
  edge: Pick<RawCrossBotEdge, 'purpose' | 'endedAt' | 'threadLastAt' | 'repliedAt' | 'lastAt'>,
  target: RawSessionFact | undefined,
  targetActivity?: GraphNodeActivity,
  hasActiveDescendantSubtree = false
): boolean {
  if (!isCrossBotDelegationPurpose(edge.purpose) || !isDedicatedCrossBotTopic(target)) return false
  const t = target!
  const hasSupervisedExecution =
    hasActiveDescendantSubtree ||
    t.ownActiveChildCount > 0 ||
    t.activeBgTaskCount > 0 ||
    (t.activeWorkingItemCount ?? 0) > 0
  if (hasSupervisedExecution) return true
  if (hasPostEndCrossBotThreadActivity(edge)) {
    return targetActivity ? targetActivity.isSelfRunning : defaultNodeActivity(t).isSelfRunning
  }
  return false
}

export function isCrossBotEdgeClosedForTarget(
  edge: RawCrossBotEdge,
  target: RawSessionFact | undefined,
  targetHasActiveDescendant = false,
  targetActivity?: GraphNodeActivity
): boolean {
  // 0. Dedicated non-home cross-Bot topics still actively executing supervised workers/items
  //    or continuing in the same thread after an earlier `endedAt` remain open (`active: true`).
  if (isDedicatedCrossBotTargetActive(edge, target, targetActivity, targetHasActiveDescendant)) {
    return false
  }
  // 1. Explicit lifecycle end (`bot_request_outcomes.ended_at`) closes non-active or reused delegations.
  if (edge.endedAt != null) return true
  // 2. Questions close as soon as any answer/reply arrives (`bot_request_outcomes.ended_at` stays NULL for questions).
  if (edge.purpose === 'question') {
    return Boolean(edge.hasReply || edge.repliedAt != null)
  }
  // 3. Handoffs without `endedAt`: an initial `status` reply ("已接手并启动隔离 Worker...") marks
  //    `hasReply = true` while the receiving dedicated Bot topic continues supervising running workers.
  //    Close only once the target has been independently reused (Bot Home Chat, human takeover, or automation).
  if (!edge.hasReply && edge.repliedAt == null) return false
  if (!target) return true
  const replyTs = closedTimestamp(edge)
  const turnStart = target.stateStartedAt ?? 0
  if (target.isHomeChat) {
    if (replyTs <= 0) return true
    if (turnStart > replyTs) return true
    if (target.updatedAt > replyTs && (target.hadHumanInteraction || target.rawState === 'working')) {
      return true
    }
    return false
  }
  if (target.origin === 'human' || target.origin === 'automation' || target.hadHumanInteraction) {
    if (replyTs <= 0) return true
    if (Math.max(turnStart, target.updatedAt) > replyTs) return true
  }
  return false
}

function closedTimestamp(edge: RawCrossBotEdge): number {
  const candidates = [edge.repliedAt ?? 0, edge.endedAt ?? 0]
  if (edge.hasReply && candidates[0] === 0 && candidates[1] === 0) {
    candidates.push(edge.lastAt || edge.createdAt || 0)
  }
  return Math.max(0, ...candidates)
}

/**
 * Determines whether a closed cross-Bot edge has been superseded by a newer independent turn on `target`.
 * Once superseded, the edge is severed completely so a 12h magic window can never hijack new topics.
 *
 * Important: for a dedicated non-home cross-Bot (`question` or `handoff`) topic (`isDedicatedCrossBotTopic`),
 * entering `rawState === 'done'` right after replying stamps `stateStartedAt` (ms) after SQLite's
 * second-truncated `repliedAt`/`endedAt` (e.g. closing summary 0.4s-15s after `reply_to`). That `done`
 * transition is the SAME delegated task finishing, NOT a new independent topic — preserve the closed
 * (`active: false`) parent edge unless target starts working again or is taken over by a human.
 */
export function hasTargetStartedNewerTurnAfterClose(
  edge: RawCrossBotEdge,
  target: RawSessionFact,
  closedAt: number
): boolean {
  if (closedAt <= 0) {
    return target.origin === 'human' || target.rawState === 'working'
  }
  const turnStart = target.stateStartedAt ?? 0
  if (target.origin === 'human' && Math.max(turnStart, target.updatedAt) > closedAt) return true
  if (target.hadHumanInteraction && Math.max(turnStart, target.updatedAt) > closedAt) return true
  if (target.rawState === 'working' && Math.max(turnStart, target.updatedAt) > closedAt) return true
  if (isDedicatedCrossBotSubtaskDone(edge, target)) return false
  if (turnStart > closedAt) return true
  return false
}

/**
 * Checks whether `edge` is a reverse callback along a 2-hop, 3-hop, or N-hop cross-Bot chain.
 * Uses both `answersRequest` ancestor traversal and `rootKey`/`depth` causality.
 */
function isReverseCrossBotCallback(
  edge: ResolvedCrossBotEdge,
  reqById: Map<string, ResolvedCrossBotEdge>,
  minSourceDepthByRootAndSession: Map<string, number>,
  rootEdgesByKey: Map<string, ResolvedCrossBotEdge[]>
): boolean {
  const targetId = edge.targetId
  const sourceId = edge.sourceId

  // 1. Walk the `answersRequest` chain to arbitrary depth (catches 2-hop, 3-hop, N-hop callbacks).
  if (edge.raw.answersRequest) {
    const visited = new Set<string>([edge.raw.id])
    let cursorId: string | null = edge.raw.answersRequest
    while (cursorId && !visited.has(cursorId)) {
      visited.add(cursorId)
      const answered = reqById.get(cursorId)
      if (!answered) break
      if (answered.sourceId === targetId) {
        return true
      }
      cursorId = answered.raw.answersRequest
    }
  }

  // 2. Same `rootKey` causal depth check: pointing back to a node that initiated at a shallower depth.
  const rootKey = edge.raw.rootKey
  if (rootKey) {
    const targetMinDepth = minSourceDepthByRootAndSession.get(`${rootKey}\0${targetId}`)
    const edgeDepth = edge.raw.depth
    if (targetMinDepth !== undefined) {
      if (edgeDepth != null && targetMinDepth < edgeDepth) {
        return true
      }
      const sourceMinDepth = minSourceDepthByRootAndSession.get(`${rootKey}\0${sourceId}`)
      if (sourceMinDepth !== undefined && targetMinDepth < sourceMinDepth) {
        return true
      }
    }

    // Even when `depth` is missing, if an earlier request in the same `rootKey` chain originated
    // from `targetId` (and leads to `sourceId`), pointing back to `targetId` is a callback.
    const sameRoot = rootEdgesByKey.get(rootKey)
    if (sameRoot && sameRoot.length > 1) {
      const ancestorsOfSource = new Set<SessionId>()
      const queue: SessionId[] = [sourceId]
      while (queue.length > 0) {
        const cur = queue.shift()!
        for (const r of sameRoot) {
          if (r.raw.id === edge.raw.id) continue
          if (r.targetId !== cur) continue
          // Only consider strictly shallower or earlier edges as causal upstream.
          const isUpstream =
            edgeDepth != null && r.raw.depth != null
              ? r.raw.depth < edgeDepth
              : r.raw.createdAt < edge.raw.createdAt ||
                (r.raw.createdAt === edge.raw.createdAt && r.raw.id < edge.raw.id)
          if (!isUpstream) continue
          if (r.sourceId === targetId) return true
          if (!ancestorsOfSource.has(r.sourceId)) {
            ancestorsOfSource.add(r.sourceId)
            queue.push(r.sourceId)
          }
        }
      }
    }
  }

  return false
}

function wouldCreateCycle(
  parentId: SessionId,
  childId: SessionId,
  parentEdgeById: Record<SessionId, ExecutionEdge | null>
): boolean {
  if (parentId === childId) return true
  const visited = new Set<SessionId>([childId])
  let cursor: SessionId | null = parentId
  while (cursor !== null) {
    if (visited.has(cursor)) return true
    visited.add(cursor)
    cursor = parentEdgeById[cursor]?.parentId ?? null
  }
  return false
}

function defaultNodeActivity(session: RawSessionFact): GraphNodeActivity {
  const isSelfRunning =
    session.rawState === 'working' ||
    session.ownActiveChildCount > 0 ||
    session.activeBgTaskCount > 0 ||
    (session.activeWorkingItemCount ?? 0) > 0
  const isSelfBlocked = session.rawState === 'blocked' || session.rawState === 'waiting'
  const isSelfHardInterrupted = Boolean(session.interruption && session.interruption.hard)
  return { isSelfRunning, isSelfBlocked, isSelfHardInterrupted }
}

/**
 * Recomputes subtree statistics and active-descendant propagation in a single O(V) post-order pass.
 * Only edges with `active === true` propagate descendant running liveness upward.
 */
export function computeSubtreeStats(
  dag: Pick<ExecutionDAG, 'nodeIds' | 'roots' | 'parentEdgeById' | 'childIdsById'>,
  activityById: Record<SessionId, GraphNodeActivity>
): {
  hasActiveDescendantById: Record<SessionId, boolean>
  subtreeStatsById: Record<SessionId, SubtreeStats>
} {
  const hasActiveDescendantById: Record<SessionId, boolean> = {}
  const subtreeStatsById: Record<SessionId, SubtreeStats> = {}
  const visited = new Set<SessionId>()

  const visit = (nodeId: SessionId): void => {
    if (visited.has(nodeId)) return
    visited.add(nodeId)

    let hasActiveDescendant = false
    let running = 0
    let blocked = 0
    let interrupted = 0
    let total = 0

    const children = dag.childIdsById[nodeId] ?? []
    for (const childId of children) {
      visit(childId)
      const childEdge = dag.parentEdgeById[childId]
      const childAct = activityById[childId] ?? {
        isSelfRunning: false,
        isSelfBlocked: false,
        isSelfHardInterrupted: false
      }
      const childSub = subtreeStatsById[childId] ?? {
        running: 0,
        blocked: 0,
        interrupted: 0,
        total: 0
      }
      const childActiveSubtree = Boolean(hasActiveDescendantById[childId])
      const childIsRunning = childAct.isSelfRunning || childActiveSubtree

      total += 1 + childSub.total
      blocked += (childAct.isSelfBlocked ? 1 : 0) + childSub.blocked
      interrupted += (childAct.isSelfHardInterrupted ? 1 : 0) + childSub.interrupted

      // Critical invariant: closed soft edges (`active === false`) NEVER revive ancestors
      // and NEVER inflate ancestor `subtreeStats.running` for unmounted children.
      if (childEdge?.active) {
        running += (childIsRunning ? 1 : 0) + childSub.running
        if (childIsRunning) {
          hasActiveDescendant = true
        }
      }
    }

    hasActiveDescendantById[nodeId] = hasActiveDescendant
    subtreeStatsById[nodeId] = { running, blocked, interrupted, total }
  }

  for (const rootId of dag.roots) {
    visit(rootId)
  }
  for (const nodeId of dag.nodeIds) {
    visit(nodeId)
  }

  return { hasActiveDescendantById, subtreeStatsById }
}

export function buildExecutionDAG(input: BuildExecutionDAGInput): ExecutionDAG {
  const sessionById = new Map<SessionId, RawSessionFact>()
  const canonicalByKey = new Map<string, SessionId>()
  const nodeIds: SessionId[] = []

  for (const s of input.sessions) {
    if (sessionById.has(s.id)) continue
    sessionById.set(s.id, s)
    nodeIds.push(s.id)
    canonicalByKey.set(s.id, s.id)
    const bare = normalizeBareSessionId(s.bareId || s.id)
    if (bare) canonicalByKey.set(bare, s.id)
    const bareFromId = normalizeBareSessionId(s.id)
    if (bareFromId) canonicalByKey.set(bareFromId, s.id)
  }

  const resolveId = (rawId: string | null | undefined): SessionId | null => {
    if (!rawId) return null
    const direct = canonicalByKey.get(rawId)
    if (direct) return direct
    const bare = normalizeBareSessionId(rawId)
    return bare ? canonicalByKey.get(bare) ?? null : null
  }

  const activityById: Record<SessionId, GraphNodeActivity> = {}
  for (const s of input.sessions) {
    if (!sessionById.has(s.id)) continue
    activityById[s.id] = input.nodeActivityById?.[s.id] ?? defaultNodeActivity(s)
  }

  // Pre-resolve Tier 1 (process) & Tier 2 (orchestration) strong edges so Home Chat cross-Bot guards
  // can inspect existing unrelated active children before accepting any cross-Bot soft edge.
  interface ResolvedProcessEdge {
    parentId: SessionId
    childId: SessionId
    active: boolean
    createdAt: number
  }
  interface ResolvedOrchestrationEdge {
    parentId: SessionId
    childId: SessionId
    active: boolean
    createdAt: number
    forMessageId: string | null
  }

  const resolvedProcessEdges: ResolvedProcessEdge[] = []
  const resolvedOrchEdges: ResolvedOrchestrationEdge[] = []
  const strongChildrenByParent = new Map<SessionId, StrongChildFact[]>()
  const recordStrongChild = (parentId: SessionId, fact: StrongChildFact): void => {
    let list = strongChildrenByParent.get(parentId)
    if (!list) {
      list = []
      strongChildrenByParent.set(parentId, list)
    }
    list.push(fact)
  }

  for (const e of input.processEdges) {
    const parentId = resolveId(e.parentId)
    const childId = resolveId(e.childId)
    if (!parentId || !childId || parentId === childId) continue
    const active = Boolean(e.active)
    const createdAt = e.createdAt ?? 0
    resolvedProcessEdges.push({ parentId, childId, active, createdAt })
    recordStrongChild(parentId, { childId, active, createdAt, forMessageId: null })
  }

  for (const e of input.orchestrationEdges) {
    const parentId = resolveId(e.parentId)
    const childId = resolveId(e.childId)
    if (!parentId || !childId || parentId === childId) continue
    const active = Boolean(e.active)
    const createdAt = e.createdAt ?? 0
    const forMessageId = typeof e.forMessageId === 'string' && e.forMessageId.trim() ? e.forMessageId.trim() : null
    resolvedOrchEdges.push({ parentId, childId, active, createdAt, forMessageId })
    recordStrongChild(parentId, { childId, active, createdAt, forMessageId })
  }

  // Pre-compute strong-subtree descendant liveness (Tier 1 process + Tier 2 orchestration active edges)
  // separately from self-running so dedicated non-home cross-Bot topics supervising active workers
  // (e.g. rawState='done' with 6 running orchestration workers) are distinguished from an unrelated
  // isolated `rawState='working'` restart after `endedAt`.
  const hasActiveDescendantPreById: Record<SessionId, boolean> = {}
  const activeSubtreeById: Record<SessionId, boolean> = {}
  for (const id of nodeIds) {
    hasActiveDescendantPreById[id] = false
    activeSubtreeById[id] = Boolean(activityById[id]?.isSelfRunning)
  }
  let strongProgressed = true
  let strongPasses = 0
  while (strongProgressed && strongPasses <= nodeIds.length) {
    strongProgressed = false
    strongPasses += 1
    for (const [parentId, children] of strongChildrenByParent.entries()) {
      for (const ch of children) {
        if (ch.active && activeSubtreeById[ch.childId]) {
          if (!hasActiveDescendantPreById[parentId]) {
            hasActiveDescendantPreById[parentId] = true
            strongProgressed = true
          }
          if (!activeSubtreeById[parentId]) {
            activeSubtreeById[parentId] = true
            strongProgressed = true
          }
        }
      }
    }
  }

  // Tier 3: Cross-Bot delegation soft edges (strict N-hop reverse-callback filtering + lifecycle severing).
  // Index ALL cross-Bot edges first (even if an intermediate hop is offline) so N-hop `answersRequest`
  // chains and `rootKey`/`depth` causality remain intact.
  const allResolvedCrossBot: ResolvedCrossBotEdge[] = []
  const reqById = new Map<string, ResolvedCrossBotEdge>()
  const minSourceDepthByRootAndSession = new Map<string, number>()
  const rootEdgesByKey = new Map<string, ResolvedCrossBotEdge[]>()

  for (const raw of input.crossBotEdges) {
    const sourceId = resolveId(raw.sourceSessionId) ?? normalizeBareSessionId(raw.sourceSessionId)
    const targetId = resolveId(raw.targetSessionId) ?? normalizeBareSessionId(raw.targetSessionId)
    if (!sourceId || !targetId || sourceId === targetId) continue
    const targetSession = sessionById.get(targetId)
    const rawEnded = Boolean(
      raw.endedAt != null || (raw.purpose === 'question' && (raw.hasReply || raw.repliedAt != null))
    )
    const isClosed = isCrossBotEdgeClosedForTarget(
      raw,
      targetSession,
      Boolean(hasActiveDescendantPreById[targetId]),
      activityById[targetId]
    )
    const resolved: ResolvedCrossBotEdge = {
      raw,
      sourceId,
      targetId,
      rawEnded,
      isClosed,
      closedAt: isClosed ? closedTimestamp(raw) : 0
    }
    allResolvedCrossBot.push(resolved)
    if (raw.id) reqById.set(raw.id, resolved)
    if (raw.rootKey) {
      let list = rootEdgesByKey.get(raw.rootKey)
      if (!list) {
        list = []
        rootEdgesByKey.set(raw.rootKey, list)
      }
      list.push(resolved)
      if (raw.depth != null) {
        const key = `${raw.rootKey}\0${sourceId}`
        const prev = minSourceDepthByRootAndSession.get(key)
        if (prev === undefined || raw.depth < prev) {
          minSourceDepthByRootAndSession.set(key, raw.depth)
        }
      }
    }
  }

  // Multi-hop dedicated cross-Bot chain fixed point (e.g. A -> B -> C where B & C are dedicated
  // non-home topics and C is actively running): propagate liveness up through open non-reverse edges
  // so B's active descendant also keeps A -> B open even if A -> B had an earlier `endedAt`.
  let crossBotProgressed = true
  let crossBotPasses = 0
  while (crossBotProgressed && crossBotPasses <= nodeIds.length) {
    crossBotProgressed = false
    crossBotPasses += 1
    for (const edge of allResolvedCrossBot) {
      if (edge.isClosed) continue
      if (!sessionById.has(edge.sourceId) || !sessionById.has(edge.targetId)) continue
      if (!activeSubtreeById[edge.targetId]) continue
      if (
        isReverseCrossBotCallback(
          edge,
          reqById,
          minSourceDepthByRootAndSession,
          rootEdgesByKey
        )
      ) {
        continue
      }
      if (!hasActiveDescendantPreById[edge.sourceId]) {
        hasActiveDescendantPreById[edge.sourceId] = true
        crossBotProgressed = true
      }
      if (!activeSubtreeById[edge.sourceId]) {
        activeSubtreeById[edge.sourceId] = true
        crossBotProgressed = true
      }
    }
    if (crossBotProgressed) {
      for (const edge of allResolvedCrossBot) {
        if (!edge.isClosed) continue
        const targetSession = sessionById.get(edge.targetId)
        if (!isDedicatedCrossBotTopic(targetSession) || !hasActiveDescendantPreById[edge.targetId]) continue
        const nextClosed = isCrossBotEdgeClosedForTarget(
          edge.raw,
          targetSession,
          true,
          activityById[edge.targetId]
        )
        if (!nextClosed) {
          edge.isClosed = false
          edge.closedAt = 0
        }
      }
    }
  }

  // Filter live cross-Bot edges: drop reverse callbacks & severed closed edges.
  // Also track dedicated non-home cross-Bot targets whose delegation already settled/replied
  // while their caller left the live window so they stay converged instead of resurrecting into Pending.
  const validCrossBot: ResolvedCrossBotEdge[] = []
  const openCrossBotSourcesByTarget = new Map<SessionId, Set<SessionId>>()
  const causalDelegationByTargetAndMsgId = new Map<string, ResolvedCrossBotEdge>()
  const settledOrphanCandidateIds = new Set<SessionId>()

  for (const edge of allResolvedCrossBot) {
    if (!sessionById.has(edge.targetId)) continue
    if (
      isReverseCrossBotCallback(
        edge,
        reqById,
        minSourceDepthByRootAndSession,
        rootEdgesByKey
      )
    ) {
      continue
    }
    if (!sessionById.has(edge.sourceId)) {
      const targetSession = sessionById.get(edge.targetId)!
      if (
        edge.isClosed &&
        isDedicatedCrossBotSubtaskDone(edge.raw, targetSession) &&
        !hasTargetStartedNewerTurnAfterClose(edge.raw, targetSession, edge.closedAt)
      ) {
        settledOrphanCandidateIds.add(edge.targetId)
      }
      continue
    }
    // Track un-ended cross-Bot requests by `(targetId, messageId)` before closed-reuse severing so
    // an orchestration worker explicitly stamped with `forMessageId === edge.raw.id` remains attributable
    // even if a shared Home Chat moved on to another turn after sending an initial acceptance reply.
    const canCarryExactForMessageId =
      edge.raw.id &&
      edge.raw.endedAt == null &&
      (edge.raw.purpose === 'handoff' || (!edge.raw.hasReply && edge.raw.repliedAt == null))
    if (canCarryExactForMessageId) {
      const k = `${edge.targetId}\0${edge.raw.id}`
      if (!causalDelegationByTargetAndMsgId.has(k)) {
        causalDelegationByTargetAndMsgId.set(k, edge)
      }
    }
    if (edge.isClosed) {
      const targetSession = sessionById.get(edge.targetId)!
      if (hasTargetStartedNewerTurnAfterClose(edge.raw, targetSession, edge.closedAt)) {
        // Sever completely: closed delegation is superseded by target's newer turn.
        continue
      }
    } else {
      let sources = openCrossBotSourcesByTarget.get(edge.targetId)
      if (!sources) {
        sources = new Set<SessionId>()
        openCrossBotSourcesByTarget.set(edge.targetId, sources)
      }
      sources.add(edge.sourceId)
    }
    validCrossBot.push(edge)
  }

  /**
   * Guards against swallowing a long-lived multiplexed Bot Home Chat (`isHomeChat === true`) and its
   * unrelated pre-existing workers into a caller's subtask tree. Dedicated `--chat new` non-home topics
   * (`!target.isHomeChat`) are NEVER blocked here so full-lifecycle delegation & v0.10.10 convergence stay intact.
   */
  const canAttachHomeChatTarget = (
    edge: ResolvedCrossBotEdge,
    targetSession: RawSessionFact
  ): boolean => {
    if (!targetSession.isHomeChat) return true
    const edgeCreatedAt = edge.raw.createdAt || edge.raw.lastAt || 0

    // 1. Multiple concurrent open cross-Bot callers targeting the same shared Home Chat:
    //    cannot exclusively swallow the Home Chat under one caller.
    const openSources = openCrossBotSourcesByTarget.get(edge.targetId)
    if (openSources && openSources.size > 1) return false

    // 2. Target Home Chat has any active strong child that predates this cross-Bot edge (or is explicitly
    //    stamped for a different message): swallowing the Home Chat would pull unrelated old workers into caller.
    const strongChildren = strongChildrenByParent.get(edge.targetId) ?? []
    let activeStrongChildCount = 0
    for (const ch of strongChildren) {
      const chAct = activityById[ch.childId]
      const chActive = ch.active || Boolean(chAct?.isSelfRunning || chAct?.isSelfBlocked)
      if (!chActive) continue
      activeStrongChildCount += 1
      if (ch.forMessageId) {
        if (ch.forMessageId !== edge.raw.id) return false
        continue
      }
      const chSess = sessionById.get(ch.childId)
      const childCreatedAt = ch.createdAt > 0 ? ch.createdAt : (chSess?.stateStartedAt ?? 0)
      if (
        edgeCreatedAt > 0 &&
        childCreatedAt > 0 &&
        childCreatedAt < edgeCreatedAt - CROSS_BOT_HOME_TIME_SKEW_MS
      ) {
        return false
      }
    }

    // 3. Target Home Chat itself was already running/blocked on an independent earlier mainline turn
    //    before this cross-Bot message arrived.
    const targetStart = targetSession.stateStartedAt ?? 0
    const targetSelfActive =
      targetSession.rawState === 'working' ||
      targetSession.rawState === 'blocked' ||
      targetSession.rawState === 'waiting'
    if (
      targetSelfActive &&
      edgeCreatedAt > 0 &&
      targetStart > 0 &&
      targetStart < edgeCreatedAt - CROSS_BOT_HOME_TIME_SKEW_MS
    ) {
      return false
    }

    // 4. Target Home Chat is actively working on an explicit direct human owner turn.
    if (
      targetSession.rawState === 'working' &&
      targetSession.hadHumanInteraction &&
      targetSession.isNonOwnerTurn === false
    ) {
      return false
    }

    // 5. Target Home Chat carries off-window / unaccounted background tasks that predate this edge.
    const unaccountedBg =
      Math.max(0, targetSession.ownActiveChildCount - activeStrongChildCount) +
      targetSession.activeBgTaskCount
    if (unaccountedBg > 0 && edgeCreatedAt > 0) {
      const targetLastTouch = Math.max(targetStart, targetSession.updatedAt || 0)
      if (
        (targetStart > 0 && targetStart < edgeCreatedAt - CROSS_BOT_HOME_TIME_SKEW_MS) ||
        (targetLastTouch > 0 && targetLastTouch < edgeCreatedAt - CROSS_BOT_HOME_TIME_SKEW_MS)
      ) {
        return false
      }
    }

    return true
  }

  const attachableCrossBot: ResolvedCrossBotEdge[] = []
  const blockedHomeTargets = new Set<SessionId>()
  for (const edge of validCrossBot) {
    const targetSession = sessionById.get(edge.targetId)!
    if (targetSession.isHomeChat && !canAttachHomeChatTarget(edge, targetSession)) {
      blockedHomeTargets.add(edge.targetId)
      continue
    }
    attachableCrossBot.push(edge)
  }
  // Also mark Home Chat targets that have an un-ended exact `forMessageId` edge already closed/severed on target reuse
  // (e.g. Home Chat replied status and then moved on to a human turn while its `forMessageId` worker is still running).
  for (const edge of causalDelegationByTargetAndMsgId.values()) {
    const targetSession = sessionById.get(edge.targetId)
    if (targetSession?.isHomeChat && !attachableCrossBot.some((a) => a.targetId === edge.targetId && a.sourceId === edge.sourceId)) {
      blockedHomeTargets.add(edge.targetId)
    }
  }

  const candidates: CandidateEdge[] = []

  // Tier 1: Strong process edges (`worktree ps` parentPaneKey / childOf / ps.children).
  for (const e of resolvedProcessEdges) {
    candidates.push({
      parentId: e.parentId,
      childId: e.childId,
      kind: 'process_child',
      strength: 'strong',
      active: e.active,
      createdAt: e.createdAt,
      lastAt: e.createdAt,
      priority: e.active ? PRIORITY_PROCESS_ACTIVE : PRIORITY_PROCESS_INACTIVE
    })
  }

  // Tier 2: Strong orchestration worker edges (`worker-list` dispatch -> run coordinator).
  // Inactive edges (`active: false`) preserve static parent-child lineage for interrupted batch handoff trees
  // without ever propagating liveness upward (`computeSubtreeStats` & `buildWorkingExecutionTree` strictly gate on `edge.active`).
  // When a shared Home Chat cannot be swallowed as a whole (`blockedHomeTargets`), any worker it spawned
  // explicitly stamped with `forMessageId` matching an un-ended cross-Bot request is causally attributed
  // directly to the requester while preserving `delegatedViaSessionId` for coordinator handoff routing.
  for (const e of resolvedOrchEdges) {
    const basePriority = e.active ? PRIORITY_ORCHESTRATION_ACTIVE : PRIORITY_ORCHESTRATION_INACTIVE
    let addedCausalOverride = false
    if (e.forMessageId && blockedHomeTargets.has(e.parentId)) {
      const matched = causalDelegationByTargetAndMsgId.get(`${e.parentId}\0${e.forMessageId}`)
      if (matched && matched.sourceId !== e.childId && sessionById.has(matched.sourceId)) {
        candidates.push({
          parentId: matched.sourceId,
          childId: e.childId,
          kind: 'orchestration_worker',
          strength: 'strong',
          active: e.active,
          createdAt: e.createdAt,
          lastAt: e.createdAt,
          forMessageId: e.forMessageId,
          requestId: matched.raw.id,
          delegatedViaSessionId: e.parentId,
          priority: basePriority + 1
        })
        addedCausalOverride = true
      }
    }
    candidates.push({
      parentId: e.parentId,
      childId: e.childId,
      kind: 'orchestration_worker',
      strength: 'strong',
      active: e.active,
      createdAt: e.createdAt,
      lastAt: e.createdAt,
      ...(e.forMessageId ? { forMessageId: e.forMessageId } : {}),
      priority: addedCausalOverride ? basePriority : basePriority
    })
  }

  // Deduplicate directed pairs (A -> B): keep open over closed, shallower depth, then latest `lastAt`.
  const bestByPair = new Map<string, ResolvedCrossBotEdge>()
  const isBetterCrossBot = (a: ResolvedCrossBotEdge, b: ResolvedCrossBotEdge): boolean => {
    if (a.isClosed !== b.isClosed) return !a.isClosed
    const aDepth = a.raw.depth ?? Number.MAX_SAFE_INTEGER
    const bDepth = b.raw.depth ?? Number.MAX_SAFE_INTEGER
    if (aDepth !== bDepth) return aDepth < bDepth
    if (a.raw.lastAt !== b.raw.lastAt) return a.raw.lastAt > b.raw.lastAt
    if (a.raw.createdAt !== b.raw.createdAt) return a.raw.createdAt > b.raw.createdAt
    return a.raw.id < b.raw.id
  }
  for (const edge of attachableCrossBot) {
    const pairKey = `${edge.sourceId}\0${edge.targetId}`
    const prev = bestByPair.get(pairKey)
    if (!prev || isBetterCrossBot(edge, prev)) {
      bestByPair.set(pairKey, edge)
    }
  }

  // Break direct mutual pairs (A -> B and B -> A) deterministically:
  // open beats closed; shallower depth beats deeper; fallback to strictly newer `lastAt`.
  for (const [pairKey, edge] of bestByPair) {
    const reverse = bestByPair.get(`${edge.targetId}\0${edge.sourceId}`)
    if (reverse) {
      const edgeWins =
        edge.isClosed !== reverse.isClosed
          ? !edge.isClosed
          : edge.raw.depth != null &&
              reverse.raw.depth != null &&
              edge.raw.depth !== reverse.raw.depth
            ? edge.raw.depth < reverse.raw.depth
            : edge.raw.lastAt !== reverse.raw.lastAt
              ? edge.raw.lastAt > reverse.raw.lastAt
              : edge.sourceId < reverse.sourceId
      if (!edgeWins) continue
    }
    void pairKey
    candidates.push({
      parentId: edge.sourceId,
      childId: edge.targetId,
      kind: 'cross_bot_delegation',
      strength: 'soft',
      active: !edge.isClosed,
      createdAt: edge.raw.createdAt,
      lastAt: edge.raw.lastAt,
      purpose: edge.raw.purpose,
      rootKey: edge.raw.rootKey,
      depth: edge.raw.depth,
      requestId: edge.raw.id,
      priority: edge.isClosed
        ? PRIORITY_CROSS_BOT_CLOSED
        : edge.rawEnded
          ? PRIORITY_CROSS_BOT_REOPENED
          : PRIORITY_CROSS_BOT_OPEN
    })
  }

  // Sort candidates deterministically by priority desc, shallower depth asc, recency desc, ids asc.
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority
    const aDepth = a.depth ?? Number.MAX_SAFE_INTEGER
    const bDepth = b.depth ?? Number.MAX_SAFE_INTEGER
    if (aDepth !== bDepth) return aDepth - bDepth
    if (a.lastAt !== b.lastAt) return b.lastAt - a.lastAt
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    if (a.parentId !== b.parentId) return a.parentId < b.parentId ? -1 : 1
    return a.childId < b.childId ? -1 : a.childId > b.childId ? 1 : 0
  })

  // Greedily assign at most one parentEdge per child while preserving strict acyclicity.
  const parentEdgeById: Record<SessionId, ExecutionEdge | null> = {}
  const childIdsById: Record<SessionId, SessionId[]> = {}
  for (const id of nodeIds) {
    parentEdgeById[id] = null
    childIdsById[id] = []
  }

  const acceptedEdges: ExecutionEdge[] = []
  for (const c of candidates) {
    if (parentEdgeById[c.childId] !== null) continue
    if (wouldCreateCycle(c.parentId, c.childId, parentEdgeById)) continue
    const edge: ExecutionEdge = {
      parentId: c.parentId,
      childId: c.childId,
      kind: c.kind,
      strength: c.strength,
      active: c.active,
      createdAt: c.createdAt,
      ...(c.purpose !== undefined ? { purpose: c.purpose } : {}),
      ...(c.rootKey !== undefined ? { rootKey: c.rootKey } : {}),
      ...(c.depth !== undefined ? { depth: c.depth } : {}),
      ...(c.requestId !== undefined ? { requestId: c.requestId } : {}),
      ...(c.forMessageId !== undefined ? { forMessageId: c.forMessageId } : {}),
      ...(c.delegatedViaSessionId !== undefined ? { delegatedViaSessionId: c.delegatedViaSessionId } : {})
    }
    parentEdgeById[c.childId] = edge
    childIdsById[c.parentId].push(c.childId)
    acceptedEdges.push(edge)
  }

  // Deterministic ordering of child lists and roots.
  for (const id of nodeIds) {
    childIdsById[id].sort((a, b) => {
      const sa = sessionById.get(a)!
      const sb = sessionById.get(b)!
      if (sa.updatedAt !== sb.updatedAt) return sb.updatedAt - sa.updatedAt
      return a < b ? -1 : a > b ? 1 : 0
    })
  }

  const roots = nodeIds.filter((id) => parentEdgeById[id] === null)

  // Compute depths top-down from roots.
  const depthById: Record<SessionId, number> = {}
  const assignDepth = (id: SessionId, depth: number): void => {
    depthById[id] = depth
    for (const childId of childIdsById[id]) {
      assignDepth(childId, depth + 1)
    }
  }
  for (const rootId of roots) {
    assignDepth(rootId, 0)
  }

  const { hasActiveDescendantById, subtreeStatsById } = computeSubtreeStats(
    { nodeIds, roots, parentEdgeById, childIdsById },
    activityById
  )
  const settledOrphanDelegationIds = [...settledOrphanCandidateIds]
    .filter((id) => parentEdgeById[id] === null)
    .sort()

  return {
    nodeIds,
    roots,
    edges: acceptedEdges,
    parentEdgeById,
    childIdsById,
    depthById,
    hasActiveDescendantById,
    subtreeStatsById,
    settledOrphanDelegationIds
  }
}

export interface SubtreeCompletionInput {
  sessions: readonly RawSessionFact[]
  crossBotEdges: readonly RawCrossBotEdge[]
  dag: Pick<ExecutionDAG, 'nodeIds' | 'roots' | 'parentEdgeById' | 'childIdsById' | 'hasActiveDescendantById'>
  isSessionRunningById: Record<SessionId, boolean>
}

/**
 * Pure SSOT calculation of the latest settled cross-Bot subtree completion/callback watermark
 * (epoch ms) for each parent session.
 *
 * Key guarantees:
 * 1. Reverse callbacks (N-hop `answersRequest` / shallower `rootKey`/`depth`) NEVER produce watermarks.
 * 2. Active/running child subtrees NEVER emit premature completion watermarks (Rule 1 locks parent in Working).
 * 3. Shared Bot Home Chats (`isHomeChat === true`) and reused/human-taken-over targets NEVER leak their
 *    own `updatedAt` or `latestClosedItemAt` onto old parents — only edge-specific `endedAt`/`repliedAt` count.
 * 4. Dedicated non-home delegated Bot topics (`!isHomeChat && !hadHumanInteraction && origin === 'bot_topic'`)
 *    contribute their exact ms completion timestamps (`endedAt`, `repliedAt`, `latestClosedItemAt`, `updatedAt`)
 *    and propagate bottom-up across multi-hop dedicated subtrees.
 */
export function computeSubtreeCompletionWatermarkById(
  input: SubtreeCompletionInput
): Record<SessionId, number> {
  const sessionById = new Map<SessionId, RawSessionFact>()
  const canonicalByKey = new Map<string, SessionId>()
  for (const s of input.sessions) {
    if (sessionById.has(s.id)) continue
    sessionById.set(s.id, s)
    canonicalByKey.set(s.id, s.id)
    const bare = normalizeBareSessionId(s.bareId || s.id)
    if (bare) canonicalByKey.set(bare, s.id)
    const bareFromId = normalizeBareSessionId(s.id)
    if (bareFromId) canonicalByKey.set(bareFromId, s.id)
  }
  const resolveId = (rawId: string | null | undefined): SessionId | null => {
    if (!rawId) return null
    const direct = canonicalByKey.get(rawId)
    if (direct) return direct
    const bare = normalizeBareSessionId(rawId)
    return bare ? canonicalByKey.get(bare) ?? null : null
  }

  const allResolved: ResolvedCrossBotEdge[] = []
  const reqById = new Map<string, ResolvedCrossBotEdge>()
  const minSourceDepthByRootAndSession = new Map<string, number>()
  const rootEdgesByKey = new Map<string, ResolvedCrossBotEdge[]>()

  for (const raw of input.crossBotEdges) {
    const sourceId = resolveId(raw.sourceSessionId) ?? normalizeBareSessionId(raw.sourceSessionId)
    const targetId = resolveId(raw.targetSessionId) ?? normalizeBareSessionId(raw.targetSessionId)
    if (!sourceId || !targetId || sourceId === targetId) continue
    const targetSession = sessionById.get(targetId)
    const targetHasActiveDesc = Boolean(targetSession && input.dag.hasActiveDescendantById[targetId])
    const isClosed = isCrossBotEdgeClosedForTarget(raw, targetSession, targetHasActiveDesc)
    const resolved: ResolvedCrossBotEdge = {
      raw,
      sourceId,
      targetId,
      rawEnded: Boolean(
        raw.endedAt != null || (raw.purpose === 'question' && (raw.hasReply || raw.repliedAt != null))
      ),
      isClosed,
      closedAt: isClosed ? closedTimestamp(raw) : 0
    }
    allResolved.push(resolved)
    if (raw.id) reqById.set(raw.id, resolved)
    if (raw.rootKey) {
      let list = rootEdgesByKey.get(raw.rootKey)
      if (!list) {
        list = []
        rootEdgesByKey.set(raw.rootKey, list)
      }
      list.push(resolved)
      if (raw.depth != null) {
        const key = `${raw.rootKey}\0${sourceId}`
        const prev = minSourceDepthByRootAndSession.get(key)
        if (prev === undefined || raw.depth < prev) {
          minSourceDepthByRootAndSession.set(key, raw.depth)
        }
      }
    }
  }

  const watermarkById: Record<SessionId, number> = {}
  const bump = (sid: SessionId, ts: number): void => {
    if (ts > 0 && ts > (watermarkById[sid] ?? 0)) {
      watermarkById[sid] = ts
    }
  }

  for (const edge of allResolved) {
    if (!sessionById.has(edge.sourceId)) continue
    if (
      isReverseCrossBotCallback(
        edge,
        reqById,
        minSourceDepthByRootAndSession,
        rootEdgesByKey
      )
    ) {
      continue
    }
    const target = sessionById.get(edge.targetId)
    const targetActive = Boolean(
      target &&
        (input.isSessionRunningById[edge.targetId] || input.dag.hasActiveDescendantById[edge.targetId])
    )
    if (targetActive) continue

    const endedAt = edge.raw.endedAt && edge.raw.endedAt > 0 ? edge.raw.endedAt : 0
    const repliedAt =
      edge.raw.hasReply && edge.raw.repliedAt && edge.raw.repliedAt > 0 ? edge.raw.repliedAt : 0

    const parentEdge = target ? input.dag.parentEdgeById[edge.targetId] : null
    const isDedicatedAttachedChild = Boolean(
      target &&
        isDedicatedCrossBotTopic(target) &&
        !target.isBackfilledBotChat &&
        parentEdge?.parentId === edge.sourceId &&
        parentEdge.kind === 'cross_bot_delegation' &&
        target.rawState === 'done'
    )

    if (isDedicatedAttachedChild && target) {
      const edgeCreatedAt = edge.raw.createdAt || edge.raw.lastAt || 0
      const floor = edgeCreatedAt > 0 ? edgeCreatedAt - CROSS_BOT_HOME_TIME_SKEW_MS : 0
      const closedItemAt =
        target.latestClosedItemAt && target.latestClosedItemAt > 0 && target.latestClosedItemAt >= floor
          ? target.latestClosedItemAt
          : 0
      const hasSettlementSignal =
        endedAt > 0 || repliedAt > 0 || closedItemAt > 0 || target.turnCompleted === true
      const targetDoneAt =
        hasSettlementSignal && target.updatedAt > 0 && target.updatedAt >= floor ? target.updatedAt : 0
      bump(edge.sourceId, Math.max(endedAt, repliedAt, closedItemAt, targetDoneAt))
    } else {
      // Shared Home Chat, reused/severed target, or off-window child: ONLY edge-specific timestamps apply.
      bump(edge.sourceId, Math.max(endedAt, repliedAt))
    }
  }

  // Bottom-up propagation across multi-hop idle dedicated non-home subtrees (`A -> B -> C`).
  const visited = new Set<SessionId>()
  const propagate = (nodeId: SessionId): void => {
    if (visited.has(nodeId)) return
    visited.add(nodeId)
    for (const childId of input.dag.childIdsById[nodeId] ?? []) {
      propagate(childId)
      const child = sessionById.get(childId)
      const pe = input.dag.parentEdgeById[childId]
      if (
        child &&
        pe?.kind === 'cross_bot_delegation' &&
        !child.isHomeChat &&
        !child.hadHumanInteraction &&
        !child.isBackfilledBotChat &&
        !input.isSessionRunningById[childId] &&
        !input.dag.hasActiveDescendantById[childId]
      ) {
        bump(nodeId, watermarkById[childId] ?? 0)
      }
    }
  }
  for (const rootId of input.dag.roots) propagate(rootId)
  for (const nodeId of input.dag.nodeIds) propagate(nodeId)

  return watermarkById
}
