// Pure domain planner for「批量换模型继续」and system-notice classification.
import type {
  BatchRelayCandidate,
  BatchRelayExclusionReason,
  BatchRelayPlan,
  InterruptionKind,
  LiveSession,
  ReviewCard
} from './protocol'
import { isQuotaFailure } from './quotaErrors'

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

function collectDescendantMatches(
  startId: string,
  childrenByParent: ReadonlyMap<string, Set<string>>,
  targetIds: ReadonlySet<string>
): Set<string> {
  const hits = new Set<string>()
  const visited = new Set<string>([startId])
  const stack = [...(childrenByParent.get(startId) ?? [])]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (visited.has(cur)) continue
    visited.add(cur)
    if (targetIds.has(cur)) hits.add(cur)
    const next = childrenByParent.get(cur)
    if (next) {
      for (const childId of next) {
        if (!visited.has(childId)) stack.push(childId)
      }
    }
  }
  return hits
}

/**
 * Builds the batch-relay selection plan from current review cards:
 * - Filters to unread (`bucket === 'review'`) non-item, non-decision cards with any abnormal interruption.
 * - Excludes already handed-off cards and `isSystemNotice` status cards by default.
 * - Deduplicates interrupted coordinator cards whenever one or more active leaf worker cards under them are present.
 */
export function buildBatchRelayPlan(cards: readonly ReviewCard[]): BatchRelayPlan {
  const eligible = cards.filter(
    (card) =>
      card.bucket === 'review' &&
      card.kind !== 'item' &&
      !card.needsDecision &&
      isBatchRelayEligibleInterruption(card.interruption)
  )

  const byBareId = new Map<string, ReviewCard>()
  const roleById = new Map<string, 'worker' | 'bot_chat' | 'chat'>()
  const preExclusionById = new Map<string, BatchRelayExclusionReason>()

  for (const card of eligible) {
    const bare = bareSessionId(card.id)
    if (bare && !byBareId.has(bare)) byBareId.set(bare, card)
    roleById.set(card.id, cardRole(card))
    if (card.handoff) {
      preExclusionById.set(card.id, 'already_handed_off')
    } else if (card.isSystemNotice === true) {
      preExclusionById.set(card.id, 'system_notice')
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

  const activeWorkerIds = new Set<string>(
    eligible.filter((c) => roleById.get(c.id) === 'worker' && !preExclusionById.has(c.id)).map((c) => c.id)
  )

  // Only leaf active workers (those with no active worker descendants) count as execution leaves so multi-level
  // chains keep the actual execution layer selected and deduplicate every interrupted ancestor above it.
  const leafWorkerIds = new Set<string>()
  for (const workerId of activeWorkerIds) {
    const subWorkers = collectDescendantMatches(workerId, childrenByParent, activeWorkerIds)
    if (subWorkers.size === 0) {
      leafWorkerIds.add(workerId)
    }
  }

  const candidates: BatchRelayCandidate[] = []
  const defaultSelectedIds: string[] = []
  let skippedSystemNoticeCount = 0
  let dedupedCoordinatorCount = 0

  for (const card of eligible) {
    const role = roleById.get(card.id) ?? 'chat'
    const parentCardId = primaryParentByChild.get(card.id)
    const preExclusion = preExclusionById.get(card.id)

    let defaultSelected = true
    let exclusionReason: BatchRelayExclusionReason | undefined = preExclusion
    let coveredWorkerCount: number | undefined

    if (preExclusion) {
      defaultSelected = false
      if (preExclusion === 'system_notice') skippedSystemNoticeCount += 1
    } else {
      const coveredLeaves = collectDescendantMatches(card.id, childrenByParent, leafWorkerIds)
      if (coveredLeaves.size > 0) {
        defaultSelected = false
        exclusionReason = 'covered_by_workers'
        coveredWorkerCount = coveredLeaves.size
        dedupedCoordinatorCount += 1
      }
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
      role,
      defaultSelected,
      ...(exclusionReason ? { exclusionReason } : {}),
      ...(coveredWorkerCount !== undefined ? { coveredWorkerCount } : {}),
      ...(parentCardId ? { parentCardId } : {})
    })
  }

  return {
    candidates,
    defaultSelectedIds,
    skippedSystemNoticeCount,
    dedupedCoordinatorCount
  }
}
