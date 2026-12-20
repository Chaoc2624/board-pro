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
  isClosed: boolean
  closedAt: number
}

const PRIORITY_PROCESS_ACTIVE = 100
const PRIORITY_PROCESS_INACTIVE = 90
const PRIORITY_ORCHESTRATION_ACTIVE = 80
const PRIORITY_ORCHESTRATION_INACTIVE = 75
const PRIORITY_CROSS_BOT_OPEN = 50
const PRIORITY_CROSS_BOT_CLOSED = 10

function isClosedCrossBotForTarget(
  edge: RawCrossBotEdge,
  target: RawSessionFact | undefined
): boolean {
  // 1. Explicit lifecycle end (`bot_request_outcomes.ended_at`) always closes the delegation.
  if (edge.endedAt != null) return true
  // 2. Questions close as soon as any answer/reply arrives.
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
 * Important: for a dedicated non-home `handoff` Bot topic (`!isHomeChat && !hadHumanInteraction && origin === 'bot_topic'`),
 * entering `rawState === 'done'` right after replying stamps `stateStartedAt` (ms) slightly after SQLite's
 * second-truncated `endedAt`/`repliedAt`. That `done` transition is the SAME delegated task finishing, NOT
 * a new independent topic — preserve the closed (`active: false`) parent edge unless target starts working
 * again or is taken over by a human.
 */
function hasTargetStartedNewerTurnAfterClose(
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
  const isDedicatedHandoffDone =
    edge.purpose === 'handoff' &&
    !target.isHomeChat &&
    !target.hadHumanInteraction &&
    target.origin === 'bot_topic' &&
    target.rawState === 'done'
  if (isDedicatedHandoffDone) return false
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
    session.activeBgTaskCount > 0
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
      running += (childIsRunning ? 1 : 0) + childSub.running
      blocked += (childAct.isSelfBlocked ? 1 : 0) + childSub.blocked
      interrupted += (childAct.isSelfHardInterrupted ? 1 : 0) + childSub.interrupted

      // Critical invariant: closed soft edges (`active === false`) NEVER revive ancestors.
      if (childEdge?.active && childIsRunning) {
        hasActiveDescendant = true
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

  const candidates: CandidateEdge[] = []

  // Tier 1: Strong process edges (`worktree ps` parentPaneKey / childOf / ps.children).
  for (const e of input.processEdges) {
    const parentId = resolveId(e.parentId)
    const childId = resolveId(e.childId)
    if (!parentId || !childId || parentId === childId) continue
    candidates.push({
      parentId,
      childId,
      kind: 'process_child',
      strength: 'strong',
      active: Boolean(e.active),
      createdAt: e.createdAt ?? 0,
      lastAt: e.createdAt ?? 0,
      priority: e.active ? PRIORITY_PROCESS_ACTIVE : PRIORITY_PROCESS_INACTIVE
    })
  }

  // Tier 2: Strong orchestration worker edges (`worker-list` dispatch -> run coordinator).
  // Inactive edges (`active: false`) preserve static parent-child lineage for interrupted batch handoff trees
  // without ever propagating liveness upward (`computeSubtreeStats` & `buildWorkingExecutionTree` strictly gate on `edge.active`).
  for (const e of input.orchestrationEdges) {
    const parentId = resolveId(e.parentId)
    const childId = resolveId(e.childId)
    if (!parentId || !childId || parentId === childId) continue
    const active = Boolean(e.active)
    candidates.push({
      parentId,
      childId,
      kind: 'orchestration_worker',
      strength: 'strong',
      active,
      createdAt: e.createdAt ?? 0,
      lastAt: e.createdAt ?? 0,
      priority: active ? PRIORITY_ORCHESTRATION_ACTIVE : PRIORITY_ORCHESTRATION_INACTIVE
    })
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
    const isClosed = isClosedCrossBotForTarget(raw, sessionById.get(targetId))
    const resolved: ResolvedCrossBotEdge = {
      raw,
      sourceId,
      targetId,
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

  // Filter live cross-Bot edges: drop reverse callbacks & severed closed edges.
  const validCrossBot: ResolvedCrossBotEdge[] = []
  for (const edge of allResolvedCrossBot) {
    if (!sessionById.has(edge.sourceId) || !sessionById.has(edge.targetId)) continue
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
    if (edge.isClosed) {
      const targetSession = sessionById.get(edge.targetId)!
      if (hasTargetStartedNewerTurnAfterClose(edge.raw, targetSession, edge.closedAt)) {
        // Sever completely: closed delegation is superseded by target's newer turn.
        continue
      }
    }
    validCrossBot.push(edge)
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
  for (const edge of validCrossBot) {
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
      priority: edge.isClosed ? PRIORITY_CROSS_BOT_CLOSED : PRIORITY_CROSS_BOT_OPEN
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
      ...(c.requestId !== undefined ? { requestId: c.requestId } : {})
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

  const activityById: Record<SessionId, GraphNodeActivity> = {}
  for (const s of input.sessions) {
    if (!sessionById.has(s.id)) continue
    activityById[s.id] = input.nodeActivityById?.[s.id] ?? defaultNodeActivity(s)
  }

  const { hasActiveDescendantById, subtreeStatsById } = computeSubtreeStats(
    { nodeIds, roots, parentEdgeById, childIdsById },
    activityById
  )

  return {
    nodeIds,
    roots,
    edges: acceptedEdges,
    parentEdgeById,
    childIdsById,
    depthById,
    hasActiveDescendantById,
    subtreeStatsById
  }
}
