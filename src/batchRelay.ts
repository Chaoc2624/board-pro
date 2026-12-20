// Pure domain planner for「批量交接 / 换模型接力」and system-notice classification.
//
// Anti-stampede tree semantics (v0.10.14):
// - When an interrupted coordinator and its interrupted descendants sit in the same pending batch,
//   select the top-level interrupted ancestor (`root_takeover`) by default and cover its descendants
//   (`covered_by_ancestor`) so we launch 1 clean coordinator takeover (with descendant state injected)
//   instead of spawning competing orphan relay sessions that trigger duplicate worker dispatches.
// - When a worker's parent is actively running (`parentIsWorking === true`), keep the interrupted
//   leaf worker selected (`leaf_handoff`) grouped under its running parent so it flows natively
//   through coordinator `handoff` (`worker-start --retry-of`).
// - Standalone interrupted chats / Bot chats default to selected (`standalone`).
import type {
  BatchRelayCandidate,
  BatchRelayExclusionReason,
  BatchRelayMode,
  BatchRelayPlan,
  BatchRelayTopologyRole,
  BatchRelayTreeGroup,
  InterruptionKind,
  LiveSession,
  ReviewCard
} from './protocol'
import { isQuotaFailure } from './quotaErrors'

export type BatchRelayDefaultModeReason = 'has_quota' | 'all_network' | 'no_quota_temp' | 'empty'

export interface BatchRelayDefaultModeDecision {
  mode: BatchRelayMode
  reason: BatchRelayDefaultModeReason
}

export type BatchRelayModeCandidateLike = Pick<BatchRelayCandidate, 'interruptionKind'> & {
  interruptionDetail?: string
  defaultSelected?: boolean
  exclusionReason?: BatchRelayExclusionReason
}

function candidateIsQuota(candidate: BatchRelayModeCandidateLike): boolean {
  if (candidate.interruptionKind === 'quota') return true
  if (candidate.interruptionDetail) {
    return isQuotaFailure({ kind: candidate.interruptionKind, detail: candidate.interruptionDetail })
  }
  return false
}

/**
 * Infers the most sensible default batch mode from the active interrupted candidates:
 * - Inspects default-selected candidates first; falls back to all non-notice candidates, then all candidates.
 * - Any `quota` failure -> `{ mode: 'relay', reason: 'has_quota' }` (original model has no quota left).
 * - Zero `quota` and all `network` -> `{ mode: 'resume', reason: 'all_network' }`.
 * - Zero `quota` with temporary/other interruptions (`stalled`/`cancelled`/`failed`/mixed) ->
 *   `{ mode: 'resume', reason: 'no_quota_temp' }` (continuing in place preserves context & saves cost).
 * - Empty candidate set -> `{ mode: 'relay', reason: 'empty' }`.
 */
export function inferDefaultBatchMode(
  planOrCandidates: BatchRelayPlan | readonly BatchRelayModeCandidateLike[]
): BatchRelayDefaultModeDecision {
  let target: readonly BatchRelayModeCandidateLike[]
  if (Array.isArray(planOrCandidates)) {
    const selected = planOrCandidates.filter(
      (c) => c.defaultSelected !== false && c.exclusionReason !== 'system_notice'
    )
    if (selected.length > 0) {
      target = selected
    } else {
      const nonNotice = planOrCandidates.filter((c) => c.exclusionReason !== 'system_notice')
      target = nonNotice.length > 0 ? nonNotice : planOrCandidates
    }
  } else {
    const plan = planOrCandidates as BatchRelayPlan
    const selectedIds = new Set(plan.defaultSelectedIds)
    const selected =
      selectedIds.size > 0
        ? plan.candidates.filter((c) => selectedIds.has(c.cardId))
        : []
    if (selected.length > 0) {
      target = selected
    } else {
      const nonNotice = plan.candidates.filter((c) => c.exclusionReason !== 'system_notice')
      target = nonNotice.length > 0 ? nonNotice : plan.candidates
    }
  }

  if (target.length === 0) {
    return { mode: 'relay', reason: 'empty' }
  }
  if (target.some(candidateIsQuota)) {
    return { mode: 'relay', reason: 'has_quota' }
  }
  if (target.every((c) => c.interruptionKind === 'network')) {
    return { mode: 'resume', reason: 'all_network' }
  }
  return { mode: 'resume', reason: 'no_quota_temp' }
}

const SIDE_CHAT_FAILED_SUBJECT_RE = /^Subject:\s*Side chat failed:/im
const SIDE_CHAT_FAILED_ANY_RE = /\bSide chat failed:/i

function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeName(name: string | null | undefined): string {
  return (name || '').trim().toLowerCase()
}

/**
 * Identifies Orca system status notifications (such as `Side chat failed:` mail delivered to a Bot Home chat)
 * from raw `LiveSession` fields before `cleanPromptPreview` strips the `Subject:` line.
 */
export function isSystemNoticeSession(
  session: Pick<LiveSession, 'prompt' | 'promptMailType' | 'isHomeChat'>
): boolean {
  const rawPrompt = session.prompt || ''
  if (!rawPrompt) return false
  if (session.promptMailType === 'status' && SIDE_CHAT_FAILED_SUBJECT_RE.test(rawPrompt)) {
    return true
  }
  return Boolean(session.isHomeChat && SIDE_CHAT_FAILED_ANY_RE.test(rawPrompt))
}

const ELIGIBLE_INTERRUPTION_KINDS = new Set<string>(['quota', 'failed', 'network', 'cancelled', 'stalled'])

/** Batch relay covers all 5 abnormal interruption kinds (plus legacy detail matching quota patterns). */
export function isBatchRelayEligibleInterruption(
  interruption: { kind?: string; detail?: string | null } | null | undefined
): boolean {
  if (!interruption) return false
  if (isQuotaFailure(interruption)) return true
  return typeof interruption.kind === 'string' && ELIGIBLE_INTERRUPTION_KINDS.has(interruption.kind)
}

function cardRole(card: ReviewCard): 'worker' | 'bot_chat' | 'chat' {
  if (card.resumeSwitch === 'worker') return 'worker'
  if (card.resumeSwitch === 'native' || card.isBotChat) return 'bot_chat'
  return 'chat'
}

function effectiveInterruptionKind(card: ReviewCard): InterruptionKind {
  if (isQuotaFailure(card.interruption)) return 'quota'
  return card.interruption?.kind ?? 'failed'
}

function canReach(
  fromId: string,
  targetId: string,
  childrenByParent: ReadonlyMap<string, Set<string>>
): boolean {
  if (fromId === targetId) return true
  const visited = new Set<string>([fromId])
  const stack = [fromId]
  while (stack.length > 0) {
    const cur = stack.pop()!
    const next = childrenByParent.get(cur)
    if (!next) continue
    for (const childId of next) {
      if (childId === targetId) return true
      if (!visited.has(childId)) {
        visited.add(childId)
        stack.push(childId)
      }
    }
  }
  return false
}

function addAcyclicEdge(
  parentId: string,
  childId: string,
  childrenByParent: Map<string, Set<string>>,
  primaryParentByChild: Map<string, string>
): boolean {
  if (parentId === childId) return false
  const existing = childrenByParent.get(parentId)
  if (existing?.has(childId)) {
    if (!primaryParentByChild.has(childId)) primaryParentByChild.set(childId, parentId)
    return true
  }
  // Reject back-edges so mutually referencing sessions never form a cycle that hides every candidate.
  if (canReach(childId, parentId, childrenByParent)) return false
  const set = existing ?? new Set<string>()
  set.add(childId)
  childrenByParent.set(parentId, set)
  if (!primaryParentByChild.has(childId)) primaryParentByChild.set(childId, parentId)
  return true
}

function collectOrderedDescendants(
  startId: string,
  childrenByParent: ReadonlyMap<string, Set<string>>,
  targetIds: ReadonlySet<string>
): string[] {
  const ordered: string[] = []
  const visited = new Set<string>([startId])
  const visit = (nodeId: string): void => {
    const children = childrenByParent.get(nodeId)
    if (!children) return
    for (const childId of children) {
      if (visited.has(childId)) continue
      visited.add(childId)
      if (targetIds.has(childId)) ordered.push(childId)
      visit(childId)
    }
  }
  visit(startId)
  return ordered
}

export interface BuildBatchRelayPlanOptions {
  /** Optional running parent session ID to scope candidates strictly to that parent's failed subtree. */
  scopeParentId?: string | null
  /** Optional explicit candidate card IDs (e.g. from Working tree's `interruptedChildRefs`) to scope to. */
  scopeCardIds?: ReadonlySet<string> | null
}

/**
 * Builds the batch-handoff selection plan from current pending review cards:
 * - Filters to `bucket === 'review'` non-item, non-decision cards with any abnormal interruption.
 * - Excludes already handed-off cards and `isSystemNotice` status cards by default (`systemNoticeIds`
 *   are surfaced separately for optional one-click dismissal without launching sessions).
 * - Builds an acyclic execution lineage graph from `parentSessionId`, `childSessionIds`, and Bot
 *   `resumeCoordinator` fallback.
 * - Applies anti-stampede tree takeover:
 *   - Interrupted ancestor + interrupted descendants → select top-level ancestor (`root_takeover`),
 *     cover descendants (`covered_by_ancestor`).
 *   - Running parent (`parentIsWorking === true`) + interrupted workers → select leaf workers
 *     (`leaf_handoff`) grouped under their running parent for native `--retry-of` handoff.
 *   - Standalone interrupted cards → select directly (`standalone`).
 */
export function buildBatchRelayPlan(
  cards: readonly ReviewCard[],
  opts: BuildBatchRelayPlanOptions = {}
): BatchRelayPlan {
  const allEligible = cards.filter(
    (card) =>
      card.bucket === 'review' &&
      card.kind !== 'item' &&
      !card.needsDecision &&
      isBatchRelayEligibleInterruption(card.interruption)
  )

  const scopeBare = bareSessionId(opts.scopeParentId)
  const scopeIds = opts.scopeCardIds && opts.scopeCardIds.size > 0 ? opts.scopeCardIds : null
  const eligible =
    scopeBare || scopeIds
      ? allEligible.filter((card) => {
          if (scopeIds && scopeIds.has(card.id)) return true
          if (scopeBare && bareSessionId(card.parentSessionId) === scopeBare) return true
          return false
        })
      : allEligible

  const byBareId = new Map<string, ReviewCard>()
  const cardById = new Map<string, ReviewCard>()
  const roleById = new Map<string, 'worker' | 'bot_chat' | 'chat'>()
  const preExclusionById = new Map<string, BatchRelayExclusionReason>()
  const systemNoticeIds: string[] = []

  for (const card of eligible) {
    cardById.set(card.id, card)
    const bare = bareSessionId(card.id)
    if (bare && !byBareId.has(bare)) byBareId.set(bare, card)
    roleById.set(card.id, cardRole(card))
    if (card.handoff) {
      preExclusionById.set(card.id, 'already_handed_off')
    } else if (card.isSystemNotice === true) {
      preExclusionById.set(card.id, 'system_notice')
      systemNoticeIds.push(card.id)
    }
  }

  const childrenByParent = new Map<string, Set<string>>()
  const primaryParentByChild = new Map<string, string>()

  for (const card of eligible) {
    const parentBare = bareSessionId(card.parentSessionId)
    if (!parentBare) continue
    const parent = byBareId.get(parentBare)
    if (parent && parent.id !== card.id) {
      addAcyclicEdge(parent.id, card.id, childrenByParent, primaryParentByChild)
    }
  }

  for (const card of eligible) {
    for (const childId of card.childSessionIds ?? []) {
      const child = byBareId.get(bareSessionId(childId))
      if (child && child.id !== card.id) {
        addAcyclicEdge(card.id, child.id, childrenByParent, primaryParentByChild)
      }
    }
  }

  for (const card of eligible) {
    if (roleById.get(card.id) !== 'worker') continue
    if (primaryParentByChild.has(card.id)) continue
    const coord = normalizeName(card.resumeCoordinator)
    if (!coord) continue
    const matchingBots = eligible.filter(
      (other) =>
        other.id !== card.id &&
        roleById.get(other.id) === 'bot_chat' &&
        normalizeName(other.botName || other.workspace) === coord
    )
    if (matchingBots.length === 0) continue
    matchingBots.sort((a, b) => {
      const aPre = preExclusionById.has(a.id) ? 1 : 0
      const bPre = preExclusionById.has(b.id) ? 1 : 0
      if (aPre !== bPre) return aPre - bPre
      const aHome = a.isHomeChat ? 0 : 1
      const bHome = b.isHomeChat ? 0 : 1
      if (aHome !== bHome) return aHome - bHome
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })
    addAcyclicEdge(matchingBots[0].id, card.id, childrenByParent, primaryParentByChild)
  }

  const activeIds = new Set<string>(eligible.filter((c) => !preExclusionById.has(c.id)).map((c) => c.id))

  // Find each active node's highest active interrupted ancestor within the candidate graph.
  const topActiveAncestorById = new Map<string, string>()
  for (const id of activeIds) {
    let cur = primaryParentByChild.get(id)
    let highest: string | undefined
    const seen = new Set<string>([id])
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      if (activeIds.has(cur)) highest = cur
      cur = primaryParentByChild.get(cur)
    }
    if (highest) topActiveAncestorById.set(id, highest)
  }

  // Top-level active roots that cover >= 1 active interrupted descendant become `root_takeover`.
  const coveredDescendantsByRoot = new Map<string, string[]>()
  const coveredByAncestor = new Map<string, string>()
  for (const card of eligible) {
    if (!activeIds.has(card.id)) continue
    if (topActiveAncestorById.has(card.id)) continue
    const descendants = collectOrderedDescendants(card.id, childrenByParent, activeIds)
    if (descendants.length > 0) {
      coveredDescendantsByRoot.set(card.id, descendants)
      for (const descId of descendants) {
        coveredByAncestor.set(descId, card.id)
      }
    }
  }

  const candidates: BatchRelayCandidate[] = []
  const defaultSelectedIds: string[] = []
  let coveredDescendantCount = 0

  for (const card of eligible) {
    const role = roleById.get(card.id) ?? 'chat'
    const parentCardId = primaryParentByChild.get(card.id)
    const preExclusion = preExclusionById.get(card.id)
    const rootDescendants = coveredDescendantsByRoot.get(card.id)
    const coveringAncestorId = coveredByAncestor.get(card.id)

    let defaultSelected = true
    let exclusionReason: BatchRelayExclusionReason | undefined = preExclusion
    let coveredWorkerCount: number | undefined
    let coveredDescendantIds: string[] | undefined
    let coveredByAncestorId: string | undefined
    let topologyRole: BatchRelayTopologyRole = 'standalone'
    const isWorkingParentLeaf = Boolean(!parentCardId && card.parentIsWorking && card.parentSessionId)

    if (preExclusion) {
      defaultSelected = false
    } else if (rootDescendants && rootDescendants.length > 0) {
      defaultSelected = true
      topologyRole = 'root_takeover'
      coveredWorkerCount = rootDescendants.length
      coveredDescendantIds = rootDescendants
    } else if (coveringAncestorId) {
      defaultSelected = false
      exclusionReason = 'covered_by_ancestor'
      coveredByAncestorId = coveringAncestorId
      topologyRole = role === 'worker' ? 'leaf_handoff' : 'standalone'
      coveredDescendantCount += 1
    } else if (isWorkingParentLeaf) {
      defaultSelected = true
      topologyRole = 'leaf_handoff'
    } else {
      defaultSelected = true
      topologyRole = 'standalone'
    }

    if (defaultSelected) {
      defaultSelectedIds.push(card.id)
    }

    candidates.push({
      cardId: card.id,
      title: card.title,
      workspace: card.workspace,
      agent: card.agent,
      interruptionKind: effectiveInterruptionKind(card),
      ...(card.interruption?.detail ? { interruptionDetail: card.interruption.detail } : {}),
      ...(card.worktreeId ? { worktreeId: card.worktreeId } : {}),
      role,
      topologyRole,
      defaultSelected,
      ...(exclusionReason ? { exclusionReason } : {}),
      ...(coveredWorkerCount !== undefined ? { coveredWorkerCount } : {}),
      ...(coveredDescendantIds ? { coveredDescendantIds } : {}),
      ...(coveredByAncestorId ? { coveredByAncestorId } : {}),
      ...(parentCardId ? { parentCardId } : {}),
      ...(isWorkingParentLeaf
        ? {
            parentIsWorking: true,
            workingParentId: card.parentSessionId,
            workingParentTitle: card.parentSessionTitle || card.resumeCoordinator || card.workspace
          }
        : {})
    })
  }

  // Build structured visual tree groups for narrow-sidebar rendering:
  // 1) `takeover_tree` (interrupted root + its covered descendants in DFS order)
  // 2) `working_parent_group` (interrupted leaves aggregated by their live running parent)
  // 3) `standalone` (individual non-notice cards)
  const trees: BatchRelayTreeGroup[] = []
  const groupedIds = new Set<string>()
  const workingGroupByKey = new Map<string, BatchRelayTreeGroup>()

  for (const c of candidates) {
    if (c.exclusionReason === 'system_notice') continue
    if (groupedIds.has(c.cardId)) continue

    if (c.topologyRole === 'root_takeover' && c.coveredDescendantIds && c.coveredDescendantIds.length > 0) {
      const members = [c.cardId, ...c.coveredDescendantIds]
      for (const m of members) groupedIds.add(m)
      trees.push({
        id: `takeover:${c.cardId}`,
        kind: 'takeover_tree',
        rootId: c.cardId,
        rootTitle: c.title || c.workspace,
        parentIsWorking: false,
        memberCardIds: members
      })
      continue
    }

    if (c.coveredByAncestorId) {
      // Wait for its root_takeover group; if root appears later, claim now so order stays deterministic.
      const rootCand = candidates.find((x) => x.cardId === c.coveredByAncestorId)
      if (rootCand && rootCand.coveredDescendantIds && !groupedIds.has(rootCand.cardId)) {
        const members = [rootCand.cardId, ...rootCand.coveredDescendantIds]
        for (const m of members) groupedIds.add(m)
        trees.push({
          id: `takeover:${rootCand.cardId}`,
          kind: 'takeover_tree',
          rootId: rootCand.cardId,
          rootTitle: rootCand.title || rootCand.workspace,
          parentIsWorking: false,
          memberCardIds: members
        })
      }
      continue
    }

    if (c.parentIsWorking && c.workingParentId) {
      const key = bareSessionId(c.workingParentId) || c.workingParentId
      let group = workingGroupByKey.get(key)
      if (!group) {
        group = {
          id: `working:${key}`,
          kind: 'working_parent_group',
          rootId: c.workingParentId,
          rootTitle: c.workingParentTitle || c.workspace,
          parentIsWorking: true,
          memberCardIds: []
        }
        workingGroupByKey.set(key, group)
        trees.push(group)
      }
      group.memberCardIds.push(c.cardId)
      groupedIds.add(c.cardId)
      continue
    }

    groupedIds.add(c.cardId)
    trees.push({
      id: `standalone:${c.cardId}`,
      kind: 'standalone',
      rootId: c.cardId,
      rootTitle: c.title || c.workspace,
      parentIsWorking: false,
      memberCardIds: [c.cardId]
    })
  }

  return {
    candidates,
    defaultSelectedIds,
    skippedSystemNoticeCount: systemNoticeIds.length,
    dedupedCoordinatorCount: 0,
    coveredDescendantCount,
    systemNoticeIds,
    trees
  }
}
