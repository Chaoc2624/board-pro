// Single pure-function state engine (`deriveBoardModel`) + monotonic intent ledger mutators.
//
// Core properties:
// 1. Single-point Tidy-up filtering (no 5-place scattered checks).
// 2. Fast/Slow non-degradation: `partialSnapshot === true` never downgrades confirmed `running_bg_tasks`.
// 3. Orthogonal 3-axis session state: `liveness × health × attention`.
// 4. Independent `DecisionEntity` lifecycle (never suppressed by session/subtask liveness).
// 5. Monotonic `ackCursor`: never cleared; unchanged reply never resurrects across flickers/restarts.
// 6. Strict idempotence: repeated calls on identical inputs produce deep-equal output and `ledgerDirty === false`.

import {
  buildExecutionDAG,
  computeSubtreeCompletionWatermarkById,
  computeSubtreeStats,
  isCrossBotDelegationPurpose,
  isDedicatedCrossBotTopic,
  type GraphNodeActivity
} from './graph'
import {
  dedupeHistoricalTurns,
  hashDomainText,
  isDuplicateHistoricalTurn,
  isRunningLiveness,
  isSilentDomainReply,
  normalizeBareSessionId,
  normalizeDomainReplyHash,
  type ActiveTurnTracker,
  type BoardModel,
  type ConfirmedBgTaskCarry,
  type DecisionAttention,
  type DecisionEntity,
  type DecisionIntentRecord,
  type DecisionRouteHealth,
  type DeriveOptions,
  type DeriveResult,
  type EngineCarryState,
  type ExecutionEdge,
  type HistoricalTurn,
  type IntentAckCursor,
  type IntentSnooze,
  type IntentWorkingDismissal,
  type RawNeedsYouItemFact,
  type RawSessionFact,
  type RawWorldSnapshot,
  type SessionAttention,
  type SessionEntity,
  type SessionHealth,
  type SessionId,
  type SessionIntentRecord,
  type SessionLiveness,
  type UserIntentLedger
} from './types'

export const DEFAULT_MAX_TURN_HISTORY = 200
export const QUICK_REPLY_GRACE_MS = 20_000
export const TIMESTAMP_JITTER_MS = 5_000

const NON_OWNER_PROMPT_RE =
  /^\s*(?:────\s*From:|Your task ID is:\s*task_|You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\.|\[Orca Automation\]|\[System Notice\])/i

export function createEmptyLedger(bootstrapped = true): UserIntentLedger {
  return {
    version: 3,
    bootstrapped,
    sessionIntents: {},
    decisionIntents: {}
  }
}

export function createEmptyCarryState(): EngineCarryState {
  return {
    confirmedBgTasks: {},
    workingSinceById: {},
    reviewSinceById: {},
    unreadSinceById: {},
    activeTurns: {},
    turnHistory: []
  }
}

/**
 * Matches acknowledged interruption signature, treating legacy `failed|<ts>|<hash>` as
 * equivalent to upgraded `quota|<ts>|<hash>` so read 403 cards never resurrect.
 */
export function isSameAckedInterruptionSig(
  ackedSig: string | null | undefined,
  currentSig: string | null | undefined
): boolean {
  if (!ackedSig || !currentSig) return false
  if (ackedSig === currentSig) return true
  return (
    ackedSig.startsWith('failed|') &&
    currentSig.startsWith('quota|') &&
    ackedSig.slice('failed|'.length) === currentSig.slice('quota|'.length)
  )
}

export function mergeIntentAckCursor(
  prev: IntentAckCursor | null | undefined,
  next: IntentAckCursor | null | undefined
): IntentAckCursor | null {
  if (!next) return prev ? { ...prev } : null
  if (!prev) return { ...next }
  const turnAt = Math.max(prev.turnAt || 0, next.turnAt || 0)
  if ((next.turnAt || 0) >= (prev.turnAt || 0)) {
    return {
      replyHash: next.replyHash || prev.replyHash || null,
      rawReplyHash: next.rawReplyHash || prev.rawReplyHash || null,
      turnAt,
      promptHash: next.promptHash ?? prev.promptHash ?? null
    }
  }
  return {
    replyHash: prev.replyHash || next.replyHash || null,
    rawReplyHash: prev.rawReplyHash || next.rawReplyHash || null,
    turnAt,
    promptHash: prev.promptHash ?? next.promptHash ?? null
  }
}

function resolveReplyHashes(raw: RawSessionFact): {
  normalizedReplyHash: string
  replyHash: string
} {
  const normalizedReplyHash =
    raw.normalizedReplyHash !== undefined
      ? raw.normalizedReplyHash.trim()
      : normalizeDomainReplyHash(raw.reply)
  const replyHash =
    raw.replyHash !== undefined
      ? raw.replyHash.trim()
      : isSilentDomainReply(raw.reply)
        ? ''
        : hashDomainText(raw.reply ?? '')
  return { normalizedReplyHash, replyHash }
}

export function hasNewReplySince(
  normalizedReplyHash: string,
  replyHash: string,
  updatedAt: number,
  baselineReplyHash: string | null | undefined,
  baselineRawReplyHash: string | null | undefined,
  baselineTurnAt: number
): boolean {
  if (!normalizedReplyHash) return false
  if (baselineReplyHash && normalizedReplyHash === baselineReplyHash) return false
  if (baselineRawReplyHash && replyHash && replyHash === baselineRawReplyHash) return false
  if (updatedAt + TIMESTAMP_JITTER_MS < baselineTurnAt) return false
  if (!baselineReplyHash && !baselineRawReplyHash) {
    return updatedAt > baselineTurnAt
  }
  return updatedAt >= baselineTurnAt || baselineTurnAt <= 0
}

/**
 * Pure SSOT predicate determining whether a user's explicit working-card dismissal is still active.
 * Suppresses stuck/unwanted working liveness to `idle` until any genuinely NEW activity occurs
 * strictly after the recorded watermark (new turn start, newer reply, new prompt, post-dismissal
 * subtree completion, human blocker, new hard interruption, or manual reopen).
 */
export function isWorkingDismissalActive(
  raw: Pick<
    RawSessionFact,
    'rawState' | 'updatedAt' | 'stateStartedAt' | 'prompt' | 'reply' | 'replyHash' | 'normalizedReplyHash'
  >,
  intent: SessionIntentRecord | undefined,
  hasUnackedHardHealth = false,
  subtreeCompletedAt = 0
): boolean {
  const d = intent?.workingDismissal
  if (!d) return false
  if (raw.rawState === 'blocked' || raw.rawState === 'waiting') return false
  if (hasUnackedHardHealth) return false
  if (intent?.manualReopenAt != null && intent.manualReopenAt > d.dismissedAt) return false
  const updatedAt = raw.updatedAt || 0
  if (updatedAt > d.baselineUpdatedAt + TIMESTAMP_JITTER_MS) return false
  if (updatedAt > d.dismissedAt + TIMESTAMP_JITTER_MS) return false
  const startedAt = raw.stateStartedAt ?? 0
  if (startedAt > Math.max(d.baselineStateStartedAt, d.dismissedAt)) return false
  if (subtreeCompletedAt > d.dismissedAt) return false
  const { normalizedReplyHash, replyHash } = resolveReplyHashes(raw as RawSessionFact)
  if (
    hasNewReplySince(
      normalizedReplyHash,
      replyHash,
      updatedAt,
      d.baselineReplyHash ?? null,
      d.baselineRawReplyHash ?? null,
      d.baselineUpdatedAt
    )
  ) {
    return false
  }
  const currentPromptHash = raw.prompt?.trim() ? hashDomainText(raw.prompt) : null
  if (currentPromptHash && currentPromptHash !== (d.baselinePromptHash ?? null)) {
    return false
  }
  return true
}

/**
 * Resolves the authoritative monotonic completion timestamp for a session's `SessionIntentRecord`.
 * For pre-upgrade legacy records (`ackedAt == null`), honors the ledger-level
 * `subtreeWatermarkBaselineAt` (and legacy `lastSeenAt` when no newer read/snooze/reopen happened)
 * so historical completions from 5m, 1h, 6h, or days before upgrade NEVER resurrect already-done cards.
 */
export function resolveEffectiveAckedAt(
  intent: SessionIntentRecord | undefined,
  ledgerBaselineAt?: number | null
): number {
  if (!intent?.ackCursor) return 0
  let effective = Math.max(intent.ackCursor.turnAt || 0, intent.ackedAt || 0)
  if (intent.ackedAt == null) {
    if (ledgerBaselineAt != null && ledgerBaselineAt > effective) {
      effective = ledgerBaselineAt
    }
    if (
      intent.snooze == null &&
      intent.manualReopenAt == null &&
      intent.lastSeenAt != null &&
      intent.lastSeenAt > effective
    ) {
      const readMatchesOrOlder =
        intent.readAt == null ||
        (intent.readCursor != null &&
          intent.readCursor.turnAt <= intent.ackCursor.turnAt &&
          intent.readAt === intent.lastSeenAt)
      if (readMatchesOrOlder) {
        effective = intent.lastSeenAt
      }
    }
  }
  return effective
}

/** Resolves the authoritative monotonic read timestamp (completion implies read). */
export function resolveEffectiveReadAt(
  intent: SessionIntentRecord | undefined,
  ledgerBaselineAt?: number | null
): number {
  const ackedAt = resolveEffectiveAckedAt(intent, ledgerBaselineAt)
  const readCursorAt = intent?.readCursor?.turnAt ?? 0
  const readAt = intent?.readAt ?? 0
  return Math.max(ackedAt, readCursorAt, readAt)
}

function isNonOwnerPromptText(prompt: string | undefined): boolean {
  if (!prompt) return false
  return NON_OWNER_PROMPT_RE.test(prompt)
}

function computeTurnFingerprint(raw: RawSessionFact): string {
  if (raw.turnFingerprint && raw.turnFingerprint.trim()) {
    return raw.turnFingerprint.trim()
  }
  const prompt = (raw.prompt ?? '').trim()
  if (prompt) {
    return `p:${hashDomainText(prompt)}`
  }
  return ''
}

function isManagedSubordinateSession(
  raw: RawSessionFact,
  hasStrongParent: boolean
): boolean {
  if (raw.isBotChat || raw.hadHumanInteraction) return false
  return (
    raw.origin === 'worker' ||
    raw.isSupervisedWorker ||
    raw.isDispatchedWorkerPrompt ||
    hasStrongParent
  )
}

/**
 * Dedicated non-home Bot topic spawned via cross-Bot `question` or `handoff` without direct owner messages.
 * Its normal completion rolls back into its parent task instead of popping an independent Pending review card
 * (while Needs-you DecisionEntities, `blocked_on_human`, unacked hard interruptions, human takeover,
 * and unreplied orphans whose parent vanished still surface in Pending).
 */
function isDelegatedBotSubtaskSession(
  raw: RawSessionFact,
  parentEdge: ExecutionEdge | null,
  isSettledOrphanDelegation: boolean
): boolean {
  if (!isDedicatedCrossBotTopic(raw)) return false
  if (parentEdge && parentEdge.kind === 'cross_bot_delegation') {
    return isCrossBotDelegationPurpose(parentEdge.purpose)
  }
  return isSettledOrphanDelegation
}

function evaluateSessionHealth(
  raw: RawSessionFact,
  isManagedSubordinate: boolean
): SessionHealth {
  const intr = raw.interruption
  if (!intr) return { kind: 'ok' }
  // Managed subordinate workers should not break silent auto-ack on heuristic `stalled`.
  const hard = Boolean(intr.hard) && !(isManagedSubordinate && intr.kind === 'stalled')
  return {
    kind: intr.kind,
    sig: intr.sig,
    hard,
    ...(intr.detail !== undefined ? { detail: intr.detail } : {}),
    ...(intr.label !== undefined ? { label: intr.label } : {})
  }
}

function evaluateDecisionAttention(
  item: RawNeedsYouItemFact,
  intent: DecisionIntentRecord | undefined,
  now: number
): DecisionAttention {
  if (!intent) return 'unread'
  if (item.version > intent.ackedVersion) return 'unread'
  if (intent.status === 'snoozed') {
    if (
      intent.snooze?.mode === 'until_time' &&
      intent.snooze.untilAt != null &&
      now >= intent.snooze.untilAt
    ) {
      return 'unread'
    }
    return 'snoozed'
  }
  if (intent.status === 'archived') return 'archived'
  return 'done'
}

function isEligibleForHistoricalTurn(raw: RawSessionFact, isManagedSubordinate: boolean): boolean {
  if (raw.isTidyUp) return false
  if (raw.isBackfilledBotChat) return false
  if (raw.isTerminal) return false
  if (raw.origin === 'worker' || raw.origin === 'automation') return false
  if (isManagedSubordinate) return false
  if (raw.isNonOwnerTurn) return false
  if (isNonOwnerPromptText(raw.prompt)) return false
  return true
}

function cloneHistoricalTurn(t: HistoricalTurn): HistoricalTurn {
  return { ...t }
}

function mergeTurnHistoryList(
  existing: readonly HistoricalTurn[],
  additions: readonly HistoricalTurn[],
  maxTurns: number
): { turns: HistoricalTurn[]; changed: boolean } {
  if (additions.length === 0) {
    const sorted = existing.map(cloneHistoricalTurn)
    return { turns: sorted, changed: false }
  }
  const byId = new Map<string, HistoricalTurn>()
  const existingList: HistoricalTurn[] = []
  for (const t of existing) {
    const cloned = cloneHistoricalTurn(t)
    byId.set(t.id, cloned)
    existingList.push(cloned)
  }
  let changed = false
  for (const t of additions) {
    if (byId.has(t.id)) continue
    if (existingList.some((prev) => isDuplicateHistoricalTurn(prev, t))) continue
    const cloned = cloneHistoricalTurn(t)
    byId.set(t.id, cloned)
    existingList.push(cloned)
    changed = true
  }
  if (!changed) {
    return { turns: existing.map(cloneHistoricalTurn), changed: false }
  }
  const merged = dedupeHistoricalTurns(existingList)
  return {
    turns: merged.slice(0, Math.max(1, maxTurns)),
    changed: true
  }
}

export function deriveBoardModel(
  world: RawWorldSnapshot,
  ledger: UserIntentLedger,
  prevState?: EngineCarryState,
  now: number = world.capturedAt,
  options: DeriveOptions = {}
): DeriveResult {
  const maxTurnHistory = options.maxTurnHistory ?? DEFAULT_MAX_TURN_HISTORY

  // Single-point Tidy-up filtering + canonical ID index.
  const filteredSessions: RawSessionFact[] = []
  const rawById = new Map<SessionId, RawSessionFact>()
  const canonicalByKey = new Map<string, SessionId>()

  for (const raw of world.rawSessions) {
    if (raw.isTidyUp) continue
    if (rawById.has(raw.id)) continue
    filteredSessions.push(raw)
    rawById.set(raw.id, raw)
    canonicalByKey.set(raw.id, raw.id)
    const bare = normalizeBareSessionId(raw.bareId || raw.id)
    if (bare) canonicalByKey.set(bare, raw.id)
    const bareFromId = normalizeBareSessionId(raw.id)
    if (bareFromId) canonicalByKey.set(bareFromId, raw.id)
  }

  const resolveSessionId = (rawId: string | null | undefined): SessionId | null => {
    if (!rawId) return null
    const direct = canonicalByKey.get(rawId)
    if (direct) return direct
    const bare = normalizeBareSessionId(rawId)
    return bare ? canonicalByKey.get(bare) ?? null : null
  }

  // Optional one-time bootstrap seeding (only mutates ledger when explicitly unbootstrapped).
  let nextLedger = ledger
  let ledgerDirty = false
  if (!ledger.bootstrapped && options.seedExistingOnBootstrap) {
    const seededIntents: Record<SessionId, SessionIntentRecord> = { ...ledger.sessionIntents }
    for (const raw of filteredSessions) {
      if (seededIntents[raw.id]) continue
      if (raw.rawState === 'done' || raw.rawState === 'unknown' || raw.isBackfilledBotChat) {
        const { normalizedReplyHash, replyHash } = resolveReplyHashes(raw)
        seededIntents[raw.id] = {
          id: raw.id,
          ackCursor: {
            replyHash: normalizedReplyHash || null,
            rawReplyHash: replyHash || null,
            turnAt: raw.updatedAt || now
          },
          ackedAt: Math.max(now, raw.updatedAt || 0),
          ...(raw.interruption?.hard ? { ackedInterruptionSig: raw.interruption.sig } : {}),
          lastSeenAt: now
        }
      }
    }
    nextLedger = {
      version: 3,
      bootstrapped: true,
      subtreeWatermarkBaselineAt: now,
      sessionIntents: seededIntents,
      decisionIntents: { ...ledger.decisionIntents }
    }
    ledgerDirty = true
  }

  // Resolve waiting-external session IDs and unread DecisionEntity sessions BEFORE building
  // the execution DAG so child `waiting_external` & active `In progress` Bot items propagate
  // upward to lock ancestor cards in Working (Breakpoint A).
  const waitingExternalSet = new Set<SessionId>()
  for (const rawWaitId of world.waitingExternalSessionIds) {
    const resolved = resolveSessionId(rawWaitId)
    if (resolved) waitingExternalSet.add(resolved)
  }

  const preUnreadDecisionSessionIds = new Set<SessionId>()
  for (const item of world.needsYouItems) {
    const linkedSessionId = item.chatId ? resolveSessionId(item.chatId) : null
    if (!linkedSessionId) continue
    const intent = nextLedger.decisionIntents[item.id]
    if (evaluateDecisionAttention(item, intent, now) === 'unread') {
      preUnreadDecisionSessionIds.add(linkedSessionId)
    }
  }

  // Preliminary per-session health (strictly isolated per session; zero cross-session quota contagion)
  // and Fast-Track non-degradation carry calculation.
  const effectiveBgById: Record<
    SessionId,
    { ownChild: number; bgTask: number; workingItems: number; carryDescendant: boolean }
  > = {}
  const preliminaryActivityById: Record<SessionId, GraphNodeActivity> = {}

  for (const raw of filteredSessions) {
    const preIntent = nextLedger.sessionIntents[raw.id]
    const preHasUnackedHardHealth = Boolean(
      raw.interruption &&
        raw.interruption.hard &&
        !isSameAckedInterruptionSig(preIntent?.ackedInterruptionSig, raw.interruption.sig)
    )
    const preDismissed = isWorkingDismissalActive(raw, preIntent, preHasUnackedHardHealth)
    const prevCarry = prevState?.confirmedBgTasks[raw.id]
    const preserveFastBg =
      !preDismissed &&
      world.partialSnapshot &&
      !raw.isBackfilledBotChat &&
      raw.rawState !== 'blocked' &&
      raw.rawState !== 'waiting' &&
      prevCarry != null

    const rawWorkingItems =
      typeof raw.activeWorkingItemCount === 'number' && Number.isFinite(raw.activeWorkingItemCount)
        ? Math.max(0, raw.activeWorkingItemCount)
        : 0
    const ownChild = preserveFastBg
      ? Math.max(raw.ownActiveChildCount, prevCarry.ownActiveChildCount)
      : raw.ownActiveChildCount
    const bgTask = preserveFastBg
      ? Math.max(raw.activeBgTaskCount, prevCarry.activeBgTaskCount)
      : raw.activeBgTaskCount
    const workingItems = preserveFastBg
      ? Math.max(rawWorkingItems, prevCarry.activeWorkingItemCount ?? 0)
      : rawWorkingItems
    const carryDescendant = preserveFastBg ? prevCarry.hadActiveDescendant : false

    effectiveBgById[raw.id] = { ownChild, bgTask, workingItems, carryDescendant }

    const { normalizedReplyHash, replyHash } = resolveReplyHashes(raw)
    const preAckCursor = preIntent?.ackCursor ?? null
    const preHasGenuineNewReply = preAckCursor
      ? hasNewReplySince(
          normalizedReplyHash,
          replyHash,
          raw.updatedAt,
          preAckCursor.replyHash,
          preAckCursor.rawReplyHash ?? null,
          preAckCursor.turnAt
        )
      : Boolean(normalizedReplyHash)
    const hasPendingReply =
      !preDismissed &&
      raw.pendingReplyAt != null &&
      now - raw.pendingReplyAt < QUICK_REPLY_GRACE_MS &&
      !(raw.interruption && raw.interruption.hard) &&
      !preHasGenuineNewReply

    const isBlocked = raw.rawState === 'blocked' || raw.rawState === 'waiting'
    const isWaitingExternal =
      !preDismissed &&
      !isBlocked &&
      !raw.isBackfilledBotChat &&
      waitingExternalSet.has(raw.id) &&
      !preUnreadDecisionSessionIds.has(raw.id)

    preliminaryActivityById[raw.id] = {
      isSelfRunning:
        !preDismissed &&
        (raw.rawState === 'working' ||
          hasPendingReply ||
          (!isBlocked && (ownChild > 0 || bgTask > 0 || workingItems > 0 || carryDescendant || isWaitingExternal))),
      isSelfBlocked: isBlocked,
      isSelfHardInterrupted: Boolean(raw.interruption && raw.interruption.hard)
    }
  }

  // Build the single canonical execution DAG.
  const initialDag = buildExecutionDAG({
    sessions: filteredSessions,
    processEdges: world.processEdges,
    orchestrationEdges: world.orchestrationEdges,
    crossBotEdges: world.crossBotEdges,
    nodeActivityById: preliminaryActivityById
  })

  // Evaluate authoritative health per session (now that strong parent edges are known).
  const healthById: Record<SessionId, SessionHealth> = {}
  const managedSubordinateById: Record<SessionId, boolean> = {}
  for (const raw of filteredSessions) {
    const parentEdge = initialDag.parentEdgeById[raw.id] ?? null
    const isSub = isManagedSubordinateSession(raw, parentEdge?.strength === 'strong')
    managedSubordinateById[raw.id] = isSub
    healthById[raw.id] = evaluateSessionHealth(raw, isSub)
  }

  // Independently evaluate all DecisionEntities (Needs-you items).
  // Completely decoupled from session/subtask liveness.
  const decisions: DecisionEntity[] = []
  const decisionsById: Record<string, DecisionEntity> = {}
  const unreadDecisionSessionIds = new Set<SessionId>()
  const linkedDecisionIdsBySession = new Map<SessionId, string[]>()

  for (const item of world.needsYouItems) {
    if (decisionsById[item.id]) continue
    const linkedSessionId = item.chatId ? resolveSessionId(item.chatId) : null
    const intent = nextLedger.decisionIntents[item.id]
    const attention = evaluateDecisionAttention(item, intent, now)

    let routeHealth: DecisionRouteHealth = 'relay_needed'
    if (linkedSessionId) {
      const linkedRaw = rawById.get(linkedSessionId)
      const linkedHealth = healthById[linkedSessionId]
      if (!linkedRaw || linkedRaw.isBackfilledBotChat) {
        routeHealth = 'relay_needed'
      } else if (
        linkedHealth &&
        linkedHealth.kind !== 'ok' &&
        linkedHealth.hard &&
        (linkedHealth.kind === 'quota' || linkedHealth.kind === 'failed')
      ) {
        // Strictly per-session health check — zero cross-session quota contagion.
        routeHealth = 'reroute_needed'
      } else {
        routeHealth = 'direct'
      }
    }

    const decision: DecisionEntity = {
      id: item.id,
      botName: item.botName,
      title: item.title,
      version: item.version,
      linkedSessionId,
      updatedAt: item.updatedAt,
      ...(item.summary !== undefined ? { summary: item.summary } : {}),
      ...(item.options !== undefined ? { options: item.options } : {}),
      attention,
      routeHealth,
      snooze: attention === 'snoozed' ? (intent?.snooze ?? null) : null,
      completedAt: attention === 'done' || attention === 'archived' ? (intent?.completedAt ?? null) : null,
      archivedAt: attention === 'archived' ? (intent?.archivedAt ?? null) : null,
      ...(item.raw !== undefined ? { raw: item.raw } : {})
    }

    decisions.push(decision)
    decisionsById[decision.id] = decision

    if (linkedSessionId) {
      let ids = linkedDecisionIdsBySession.get(linkedSessionId)
      if (!ids) {
        ids = []
        linkedDecisionIdsBySession.set(linkedSessionId, ids)
      }
      ids.push(decision.id)
      if (attention === 'unread') {
        unreadDecisionSessionIds.add(linkedSessionId)
      }
    }
  }

  // Evaluate orthogonal 3-axis SessionEntity + capture HistoricalTurns.
  const nextConfirmedBgTasks: Record<SessionId, ConfirmedBgTaskCarry> = {}
  const nextWorkingSinceById: Record<SessionId, number> = {}
  const nextReviewSinceById: Record<SessionId, number> = {}
  const nextUnreadSinceById: Record<SessionId, number> = {}
  const nextActiveTurns: Record<SessionId, ActiveTurnTracker> = {}
  const newlyCapturedTurns: HistoricalTurn[] = []

  const sessions: SessionEntity[] = []
  const sessionsById: Record<SessionId, SessionEntity> = {}

  // Count active orchestration workers that were causally attributed outward from a shared Home Chat
  // to their cross-Bot requester via `forMessageId` so the Home Chat does not double-count them in `ownActiveChildCount`.
  const delegatedOutActiveChildCountById = new Map<SessionId, number>()
  for (const edge of initialDag.edges) {
    if (edge.active && edge.delegatedViaSessionId) {
      delegatedOutActiveChildCountById.set(
        edge.delegatedViaSessionId,
        (delegatedOutActiveChildCountById.get(edge.delegatedViaSessionId) ?? 0) + 1
      )
    }
  }

  // Pass 1: Evaluate Axis 1 (Liveness) across all sessions so we know every node's live running state
  // before computing settled cross-Bot subtree completion watermarks (Breakpoint B).
  interface PreSessionEval {
    raw: RawSessionFact
    intent: SessionIntentRecord | undefined
    parentEdge: ExecutionEdge | null
    childNodeIds: SessionId[]
    depth: number
    health: SessionHealth
    isSubordinate: boolean
    isDelegatedBotSubtask: boolean
    normalizedReplyHash: string
    replyHash: string
    effBg: { ownChild: number; bgTask: number; workingItems: number; carryDescendant: boolean }
    effectiveOwnChild: number
    rawOwnChild: number
    rawWorkingItems: number
    hasActiveDescendant: boolean
    hasUnackedHardHealth: boolean
    hasUnreadHardHealth: boolean
    ackCursor: IntentAckCursor | null
    hasGenuineNewReply: boolean
    readCursor: IntentAckCursor | null
    hasNewReplySinceRead: boolean
    liveness: SessionLiveness
  }

  const preEvals: PreSessionEval[] = []
  const isSessionRunningById: Record<SessionId, boolean> = {}
  const settledOrphanDelegationSet = new Set<SessionId>(initialDag.settledOrphanDelegationIds)

  for (const raw of filteredSessions) {
    const id = raw.id
    const intent = nextLedger.sessionIntents[id]
    const parentEdge = initialDag.parentEdgeById[id] ?? null
    const childNodeIds = initialDag.childIdsById[id] ?? []
    const depth = initialDag.depthById[id] ?? 0
    const health = healthById[id]
    const isSubordinate = managedSubordinateById[id]
    const isDelegatedBotSubtask = isDelegatedBotSubtaskSession(
      raw,
      parentEdge,
      settledOrphanDelegationSet.has(id)
    )
    const { normalizedReplyHash, replyHash } = resolveReplyHashes(raw)
    const effBg = effectiveBgById[id]
    const delegatedOutCount = delegatedOutActiveChildCountById.get(id) ?? 0
    const effectiveOwnChild = Math.max(0, effBg.ownChild - delegatedOutCount)
    const rawOwnChild = Math.max(0, raw.ownActiveChildCount - delegatedOutCount)
    const rawWorkingItems =
      typeof raw.activeWorkingItemCount === 'number' && Number.isFinite(raw.activeWorkingItemCount)
        ? Math.max(0, raw.activeWorkingItemCount)
        : 0
    const hasActiveDescendant = Boolean(initialDag.hasActiveDescendantById[id])

    const hardHealthSig = health.kind !== 'ok' && health.hard ? health.sig : null
    const hasUnackedHardHealth =
      hardHealthSig !== null && !isSameAckedInterruptionSig(intent?.ackedInterruptionSig, hardHealthSig)
    const hasUnreadHardHealth =
      hasUnackedHardHealth && !isSameAckedInterruptionSig(intent?.readInterruptionSig, hardHealthSig)

    const ackCursor = intent?.ackCursor ?? null
    const hasGenuineNewReply = ackCursor
      ? hasNewReplySince(
          normalizedReplyHash,
          replyHash,
          raw.updatedAt,
          ackCursor.replyHash,
          ackCursor.rawReplyHash ?? null,
          ackCursor.turnAt
        )
      : Boolean(normalizedReplyHash)

    const readCursor = intent?.readCursor ?? null
    const hasNewReplySinceRead = readCursor
      ? hasNewReplySince(
          normalizedReplyHash,
          replyHash,
          raw.updatedAt,
          readCursor.replyHash,
          readCursor.rawReplyHash ?? null,
          readCursor.turnAt
        )
      : Boolean(normalizedReplyHash)

    const hasPendingReply =
      raw.pendingReplyAt != null &&
      now - raw.pendingReplyAt < QUICK_REPLY_GRACE_MS &&
      !hasUnackedHardHealth &&
      !hasGenuineNewReply

    const workingDismissalActive = isWorkingDismissalActive(raw, intent, hasUnackedHardHealth)

    // Axis 1: Liveness (strictly derived from live facts + DAG, with explicit watermarked user working-dismissal override).
    let liveness: SessionLiveness
    if (workingDismissalActive) {
      liveness = raw.isBackfilledBotChat ? 'offline_backfill' : 'idle'
    } else if (raw.rawState === 'working' || hasPendingReply) {
      liveness = 'running_self'
    } else if (raw.rawState === 'blocked' || raw.rawState === 'waiting') {
      liveness = 'blocked_on_human'
    } else if (
      effectiveOwnChild > 0 ||
      effBg.bgTask > 0 ||
      effBg.workingItems > 0 ||
      hasActiveDescendant ||
      effBg.carryDescendant
    ) {
      liveness = 'running_bg_tasks'
    } else if (waitingExternalSet.has(id) && !unreadDecisionSessionIds.has(id)) {
      liveness = 'waiting_external'
    } else if (raw.isBackfilledBotChat) {
      liveness = 'offline_backfill'
    } else {
      liveness = 'idle'
    }

    isSessionRunningById[id] = isRunningLiveness(liveness)
    preEvals.push({
      raw,
      intent,
      parentEdge,
      childNodeIds,
      depth,
      health,
      isSubordinate,
      isDelegatedBotSubtask,
      normalizedReplyHash,
      replyHash,
      effBg,
      effectiveOwnChild,
      rawOwnChild,
      rawWorkingItems,
      hasActiveDescendant,
      hasUnackedHardHealth,
      hasUnreadHardHealth,
      ackCursor,
      hasGenuineNewReply,
      readCursor,
      hasNewReplySinceRead,
      liveness
    })
  }

  // Compute settled cross-Bot subtree completion watermarks once all node liveness values are known.
  const subtreeCompletedAtById = computeSubtreeCompletionWatermarkById({
    sessions: filteredSessions,
    crossBotEdges: world.crossBotEdges,
    dag: initialDag,
    isSessionRunningById
  })

  // One-time monotonic baseline alignment for upgraded pre-watermark v3 ledgers:
  // Any legacy completed record (`ackCursor != null && ackedAt == null`) was already Done before
  // subtree completion watermark tracking existed. Stamp a single ledger-level baseline (>= now
  // and >= every idle legacy card's historical watermark) without mutating any historical `ackCursor`
  // so ZERO pre-upgrade completed cards (whether 5m, 1h, 6h, or days old) resurface on upgrade,
  // while any NEW subtree completion strictly after the baseline still wakes the parent into Pending.
  if (nextLedger.bootstrapped && nextLedger.subtreeWatermarkBaselineAt == null) {
    let hasLegacyUnbaselinedAck = false
    let baselineAt = now
    for (const [sid, rec] of Object.entries(nextLedger.sessionIntents)) {
      if (rec.ackCursor != null && rec.ackedAt == null) {
        hasLegacyUnbaselinedAck = true
        if (!isSessionRunningById[sid]) {
          const wm = subtreeCompletedAtById[sid] ?? 0
          if (wm > baselineAt) baselineAt = wm
        }
      }
    }
    if (hasLegacyUnbaselinedAck) {
      nextLedger = {
        ...nextLedger,
        subtreeWatermarkBaselineAt: baselineAt
      }
      ledgerDirty = true
    }
  }
  const ledgerSubtreeBaselineAt = nextLedger.subtreeWatermarkBaselineAt ?? null

  // A subtask's hard failure belongs to its parent task: it never opens a Pending card of its own while that
  // parent is in the snapshot. Human takeover and missing parents keep the standalone card.
  const failureOwnerById: Record<SessionId, SessionId> = {}
  const evalById = new Map(preEvals.map((ev) => [ev.raw.id, ev]))
  for (const ev of preEvals) {
    if (!ev.hasUnackedHardHealth || ev.liveness === 'blocked_on_human' || ev.raw.hadHumanInteraction) continue
    if (!ev.isSubordinate && !ev.isDelegatedBotSubtask) continue
    const parentId = ev.parentEdge?.parentId
    if (parentId && parentId !== ev.raw.id && evalById.has(parentId)) failureOwnerById[ev.raw.id] = parentId
  }
  // When a subtask failure needs the owner, its topmost parent task comes back to Pending (same watermark semantics
  // as a subtree completion: read clears the dot, complete closes it, and nothing older than the ack resurfaces).
  const childFailureAttentionAtById: Record<SessionId, number> = {}
  for (const childId of Object.keys(failureOwnerById)) {
    const child = evalById.get(childId)!
    if (child.raw.recovery?.recovering) continue
    const chain = new Set<SessionId>([childId])
    let topId = failureOwnerById[childId]
    for (;;) {
      if (chain.has(topId)) break
      chain.add(topId)
      const node = evalById.get(topId)
      const up = node?.parentEdge?.parentId
      if (!node || !(node.isSubordinate || node.isDelegatedBotSubtask) || !up || !evalById.has(up)) break
      topId = up
    }
    const top = evalById.get(topId)
    if (!top) continue
    const failedAt = child.raw.updatedAt || 0
    const at = child.raw.recovery
      ? (child.raw.recovery.attentionAt ?? 0)
      : failedAt > (world.failureBaselineAt ?? 0) && (top.raw.updatedAt || 0) < failedAt
        ? failedAt
        : 0
    if (at > (childFailureAttentionAtById[topId] ?? 0)) childFailureAttentionAtById[topId] = at
  }

  // Pass 2: Evaluate Axis 3 (Attention), stable timestamps, carry memory, and HistoricalTurn capture.
  for (const ev of preEvals) {
    const {
      raw,
      intent,
      parentEdge,
      childNodeIds,
      depth,
      health,
      isSubordinate,
      isDelegatedBotSubtask,
      normalizedReplyHash,
      replyHash,
      effBg,
      effectiveOwnChild,
      rawOwnChild,
      rawWorkingItems,
      hasActiveDescendant,
      ackCursor,
      hasGenuineNewReply,
      readCursor,
      hasNewReplySinceRead,
      liveness
    } = ev
    const id = raw.id
    // Failures handled automatically or shown inside the parent task never ask for attention on their own card.
    const failureOwnerId = failureOwnerById[id]
    const isFailureSilenced = Boolean(failureOwnerId || raw.recovery?.recovering)
    const hasUnackedHardHealth = ev.hasUnackedHardHealth && !isFailureSilenced
    const hasUnreadHardHealth = hasUnackedHardHealth && ev.hasUnreadHardHealth && !raw.recovery?.incidentRead

    // Update Fast/Slow non-degradation carry memory.
    // Record confirmed bg/child/working-item tasks even when `liveness === 'running_self'` so a subsequent
    // Fast Track `rawState: 'working' -> 'done'` transition smoothly hands over to `running_bg_tasks`
    // instead of dropping to `idle` and leaking into Done (Item #398 Root Cause 3).
    const hasConfirmedBgOrChild =
      rawOwnChild > 0 || raw.activeBgTaskCount > 0 || rawWorkingItems > 0 || hasActiveDescendant
    if (!world.partialSnapshot) {
      if (liveness === 'running_bg_tasks' || (liveness === 'running_self' && hasConfirmedBgOrChild)) {
        nextConfirmedBgTasks[id] = {
          ownActiveChildCount: rawOwnChild,
          activeBgTaskCount: raw.activeBgTaskCount,
          ...(rawWorkingItems > 0 ? { activeWorkingItemCount: rawWorkingItems } : {}),
          hadActiveDescendant: hasActiveDescendant,
          confirmedAt: now
        }
      }
    } else if (prevState?.confirmedBgTasks[id]) {
      // Preserve Slow Track confirmation across Fast Track polls until next Slow Track confirms.
      if (liveness === 'running_bg_tasks' || liveness === 'running_self') {
        nextConfirmedBgTasks[id] = { ...prevState.confirmedBgTasks[id] }
      }
    }

    // Subtree completion watermark roll-up (Breakpoint B):
    // When a mounted cross-Bot subtree completes/reports back — even if parent only replied `NO_REPLY`
    // without advancing visible `normalizedReplyHash` — push parent back into Pending (unread) until
    // the owner explicitly marks read / completes AFTER `subtreeCompletedAt`.
    const subtreeCompletedAt = Math.max(subtreeCompletedAtById[id] ?? 0, childFailureAttentionAtById[id] ?? 0)
    const effectiveAckedAt = resolveEffectiveAckedAt(intent, ledgerSubtreeBaselineAt)
    const effectiveReadAt = resolveEffectiveReadAt(intent, ledgerSubtreeBaselineAt)
    const hasUnackedSubtreeCompletion =
      subtreeCompletedAt > 0 &&
      !isSubordinate &&
      !isDelegatedBotSubtask &&
      (ackCursor == null || subtreeCompletedAt > effectiveAckedAt)
    const hasUnreadSubtreeCompletion =
      hasUnackedSubtreeCompletion &&
      (readCursor == null && intent?.readAt == null && ackCursor == null
        ? true
        : subtreeCompletedAt > effectiveReadAt)

    // Axis 3: Attention (deterministic pure function of UserIntentLedger + turnKey + subtreeCompletedAt).
    const manualReopenActive =
      intent?.manualReopenAt != null && intent.manualReopenAt > (ackCursor?.turnAt ?? 0)

    const snooze = intent?.snooze ?? null
    const snoozeExpired =
      snooze != null && snooze.mode === 'until_time' && snooze.untilAt != null && now >= snooze.untilAt
    const snoozeBaselineAt = snooze ? Math.max(snooze.baselineTurnAt ?? 0, snooze.snoozedAt) : 0
    const hasSubtreeCompletionSinceSnooze =
      snooze != null && hasUnackedSubtreeCompletion && subtreeCompletedAt > snoozeBaselineAt
    const snoozeStillValid =
      snooze != null &&
      liveness !== 'blocked_on_human' &&
      !hasUnackedHardHealth &&
      !snoozeExpired &&
      !hasSubtreeCompletionSinceSnooze &&
      !hasNewReplySince(
        normalizedReplyHash,
        replyHash,
        raw.updatedAt,
        snooze.baselineReplyHash ?? null,
        snooze.baselineRawReplyHash ?? null,
        snooze.baselineTurnAt ?? snooze.snoozedAt
      ) &&
      !(manualReopenActive && (intent?.manualReopenAt ?? 0) > snooze.snoozedAt)

    const readAfterReopen =
      !manualReopenActive || (intent?.readAt != null && intent.readAt >= (intent.manualReopenAt ?? 0))
    const readAfterSnoozeExpiry =
      !snoozeExpired || (intent?.readAt != null && intent.readAt >= (snooze?.untilAt ?? 0))
    const readCoversCurrentTurn =
      readCursor != null &&
      liveness !== 'blocked_on_human' &&
      !hasUnreadHardHealth &&
      !hasNewReplySinceRead &&
      !hasUnreadSubtreeCompletion &&
      readAfterReopen &&
      readAfterSnoozeExpiry

    const ackCoversCurrentTurn =
      ackCursor != null &&
      liveness !== 'blocked_on_human' &&
      !hasUnackedHardHealth &&
      !hasGenuineNewReply &&
      !hasUnackedSubtreeCompletion &&
      !manualReopenActive

    // Scheme A: explicit user stop/cancellation is already known to the user — goes straight to Done (acked),
    // never creating a red-dot Unread card (even if partial assistant text was streamed before Stop).
    const isManualCancelled = Boolean(raw.userCancelled) || (health.kind === 'cancelled' && !health.hard)

    let attention: SessionAttention
    let hiddenInDone = false

    if (liveness === 'blocked_on_human') {
      // Strong human-decision blocker: always stays pinned in unread until answered/approved.
      attention = 'unread'
    } else if (failureOwnerId) {
      // Shown inside the parent task, whatever this card's own read / reopen / snooze state was.
      attention = 'acked'
    } else if (hasUnackedHardHealth) {
      // Uncompleted hard interruption: stays in Pending, moving unread -> read once explicitly viewed/marked read.
      attention = hasUnreadHardHealth ? 'unread' : 'read'
    } else if (snoozeStillValid) {
      attention = 'snoozed'
    } else if (manualReopenActive) {
      attention = readCoversCurrentTurn ? 'read' : 'unread'
    } else if (ackCoversCurrentTurn) {
      attention = intent?.archivedAt != null ? 'archived' : 'acked'
    } else if (isManualCancelled && !hasUnackedSubtreeCompletion) {
      attention = intent?.archivedAt != null ? 'archived' : 'acked'
    } else if (liveness === 'offline_backfill') {
      attention = intent?.archivedAt != null ? 'archived' : 'acked'
    } else if (isSubordinate) {
      attention = 'acked'
      hiddenInDone = true
    } else if (isDelegatedBotSubtask) {
      attention = intent?.archivedAt != null ? 'archived' : 'acked'
    } else if (!normalizedReplyHash && !hasUnackedSubtreeCompletion) {
      attention = 'acked'
    } else if (readCoversCurrentTurn) {
      attention = 'read'
    } else {
      attention = 'unread'
    }

    // An unresolved subtask failure is visible in its parent, so it must not look finished in Done.
    if (failureOwnerId) hiddenInDone = true

    // Stable in-memory display timestamps.
    let workingSinceAt: number | null = null
    if (isRunningLiveness(liveness)) {
      workingSinceAt =
        prevState?.workingSinceById[id] ?? raw.stateStartedAt ?? raw.updatedAt ?? now
      nextWorkingSinceById[id] = workingSinceAt
    }

    const effectiveArrivalAt = Math.max(raw.updatedAt || 0, subtreeCompletedAt)
    let reviewSinceAt: number | null = null
    const inUnreadReview =
      liveness === 'blocked_on_human' ||
      hasUnreadHardHealth ||
      (liveness === 'idle' && attention === 'unread')
    const inReviewLike =
      inUnreadReview ||
      hasUnackedHardHealth ||
      (liveness === 'idle' && attention === 'read')
    if (inReviewLike) {
      const prevReviewSince = prevState?.reviewSinceById[id]
      const returnedUnreadWithNewTurn =
        inUnreadReview &&
        prevReviewSince != null &&
        prevState?.unreadSinceById?.[id] == null &&
        (hasNewReplySinceRead || hasUnreadHardHealth || hasUnreadSubtreeCompletion) &&
        effectiveArrivalAt > prevReviewSince
      reviewSinceAt = returnedUnreadWithNewTurn
        ? effectiveArrivalAt
        : (prevReviewSince ?? (effectiveArrivalAt > 0 ? effectiveArrivalAt : now))
      nextReviewSinceById[id] = reviewSinceAt
    }
    if (inUnreadReview) {
      nextUnreadSinceById[id] =
        prevState?.unreadSinceById?.[id] ?? (effectiveArrivalAt > 0 ? effectiveArrivalAt : now)
    }

    const readAt =
      attention === 'read' ? (intent?.readAt ?? readCursor?.turnAt ?? raw.updatedAt ?? null) : null

    const completedAt =
      attention === 'acked' || attention === 'archived'
        ? Math.max(ackCursor?.turnAt ?? 0, intent?.ackedAt ?? 0) || raw.updatedAt || null
        : null

    const title = intent?.customTitle?.trim() || raw.title

    const entity: SessionEntity = {
      id,
      bareId: normalizeBareSessionId(raw.bareId || id) || id,
      kind: raw.isTerminal ? 'terminal' : 'chat',
      origin: raw.origin,
      title,
      workspace: raw.workspace,
      ...(raw.workspacePath !== undefined ? { workspacePath: raw.workspacePath } : {}),
      ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
      ...(raw.worktreeId !== undefined ? { worktreeId: raw.worktreeId } : {}),
      ...(raw.paneKey !== undefined ? { paneKey: raw.paneKey } : {}),
      agent: raw.agent,
      ...(raw.botName !== undefined ? { botName: raw.botName } : {}),
      isBotChat: raw.isBotChat,
      isHomeChat: raw.isHomeChat,
      isBackfilledBotChat: raw.isBackfilledBotChat,
      isSupervisedWorker: raw.isSupervisedWorker,
      isDispatchedWorkerPrompt: raw.isDispatchedWorkerPrompt,
      hadHumanInteraction: raw.hadHumanInteraction,
      rawState: raw.rawState,
      ...(raw.stateStartedAt !== undefined ? { stateStartedAt: raw.stateStartedAt } : {}),
      updatedAt: raw.updatedAt,
      ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
      ...(raw.reply !== undefined ? { reply: raw.reply } : {}),
      replyHash,
      normalizedReplyHash,
      ...(raw.turnFingerprint !== undefined ? { turnFingerprint: raw.turnFingerprint } : {}),
      ...(raw.turnCompleted !== undefined ? { turnCompleted: raw.turnCompleted } : {}),
      activeBgTaskCount: effBg.bgTask,
      ownActiveChildCount: effectiveOwnChild,
      ...(effBg.workingItems > 0 ? { activeWorkingItemCount: effBg.workingItems } : {}),
      ...(raw.pendingReplyAt !== undefined ? { pendingReplyAt: raw.pendingReplyAt } : {}),
      ...(raw.orphanParentLabel !== undefined ? { orphanParentLabel: raw.orphanParentLabel } : {}),
      ...(raw.meta !== undefined ? { meta: raw.meta } : {}),
      liveness,
      health,
      attention,
      ...(isManualCancelled ? { userCancelled: true } : {}),
      hiddenInDone,
      hasUnackedHardHealth,
      hasUnreadHardHealth,
      ...(raw.recovery && ev.hasUnackedHardHealth ? { recovery: raw.recovery } : {}),
      ...(failureOwnerId ? { failureOwnerId } : {}),
      hasGenuineNewReply,
      workingSinceAt,
      reviewSinceAt,
      readAt,
      completedAt,
      archivedAt: attention === 'archived' ? (intent?.archivedAt ?? null) : null,
      ...(subtreeCompletedAt > 0 ? { subtreeCompletedAt } : {}),
      snooze: attention === 'snoozed' ? snooze : null,
      linkedDecisionIds: linkedDecisionIdsBySession.get(id) ?? [],
      parentEdge,
      childNodeIds,
      subtreeStats: { running: 0, blocked: 0, interrupted: 0, total: 0 },
      depth
    }

    sessions.push(entity)
    sessionsById[id] = entity

    // Independent HistoricalTurn capture on human multi-turn rollover.
    const eligible = isEligibleForHistoricalTurn(raw, isSubordinate)
    const currFp = computeTurnFingerprint(raw)
    const prevTurn = prevState?.activeTurns[id]

    if (eligible && currFp) {
      // Guard against false rollover when the exact same completed turn switches fingerprint
      // representation (e.g. `p:3:...` -> `a:160:...` across vague-prompt or collector/adapter paths).
      const isSameCompletedSnapshot = Boolean(
        prevTurn &&
          prevTurn.completed &&
          prevTurn.completedAt > 0 &&
          raw.updatedAt === prevTurn.completedAt &&
          normalizedReplyHash !== '' &&
          normalizedReplyHash === prevTurn.normalizedReplyHash
      )
      if (
        prevTurn &&
        prevTurn.fingerprint !== currFp &&
        !isSameCompletedSnapshot &&
        prevTurn.completed &&
        !prevTurn.isNonOwnerTurn &&
        prevTurn.normalizedReplyHash !== ''
      ) {
        newlyCapturedTurns.push({
          id: `turn:${id}:${prevTurn.fingerprint}`,
          sessionId: id,
          turnFingerprint: prevTurn.fingerprint,
          title: prevTurn.title || title,
          prompt: prevTurn.prompt,
          reply: prevTurn.reply,
          replyHash: prevTurn.normalizedReplyHash,
          completedAt: prevTurn.completedAt,
          archivedAt: null,
          workspace: raw.workspace,
          agent: raw.agent,
          ...(raw.botName !== undefined ? { botName: raw.botName } : {}),
          ...(raw.repo !== undefined ? { repo: raw.repo } : {}),
          ...(raw.worktreeId !== undefined ? { worktreeId: raw.worktreeId } : {}),
          ...(raw.isBotChat ? { isBotChat: true } : {})
        })
      }

      const isCompletedNow =
        raw.turnCompleted === true ||
        (raw.rawState === 'done' && !isRunningLiveness(liveness) && normalizedReplyHash !== '')

      nextActiveTurns[id] = {
        fingerprint: currFp,
        title,
        prompt: (raw.prompt ?? '').trim(),
        reply: (raw.reply ?? '').trim(),
        replyHash,
        normalizedReplyHash,
        completedAt: isCompletedNow
          ? raw.updatedAt || now
          : prevTurn?.fingerprint === currFp || isSameCompletedSnapshot
            ? prevTurn!.completedAt
            : 0,
        completed:
          isCompletedNow ||
          ((prevTurn?.fingerprint === currFp || isSameCompletedSnapshot) &&
            Boolean(prevTurn?.completed) &&
            normalizedReplyHash !== ''),
        origin: raw.origin,
        isNonOwnerTurn: false
      }
    } else if (prevTurn) {
      // Preserve last valid owner turn tracker across transient non-owner/system turns without emitting dirty snapshots.
      nextActiveTurns[id] = { ...prevTurn }
    }
  }

  // Final O(V) post-order subtree stats pass over final evaluated axes.
  const finalActivityById: Record<SessionId, GraphNodeActivity> = {}
  for (const s of sessions) {
    finalActivityById[s.id] = {
      isSelfRunning: isRunningLiveness(s.liveness),
      isSelfBlocked: s.liveness === 'blocked_on_human',
      isSelfHardInterrupted: s.health.kind !== 'ok' && s.health.hard
    }
  }
  const finalSubtree = computeSubtreeStats(initialDag, finalActivityById)
  const finalDag = {
    ...initialDag,
    hasActiveDescendantById: finalSubtree.hasActiveDescendantById,
    subtreeStatsById: finalSubtree.subtreeStatsById
  }
  for (const s of sessions) {
    s.subtreeStats = finalSubtree.subtreeStatsById[s.id] ?? {
      running: 0,
      blocked: 0,
      interrupted: 0,
      total: 0
    }
  }

  // Merge turn history immutably.
  const baseTurns = options.turnHistory ?? prevState?.turnHistory ?? []
  const mergedTurns = mergeTurnHistoryList(baseTurns, newlyCapturedTurns, maxTurnHistory)

  const carryState: EngineCarryState = {
    confirmedBgTasks: nextConfirmedBgTasks,
    workingSinceById: nextWorkingSinceById,
    reviewSinceById: nextReviewSinceById,
    unreadSinceById: nextUnreadSinceById,
    activeTurns: nextActiveTurns,
    turnHistory: mergedTurns.turns
  }

  const model: BoardModel = {
    capturedAt: world.capturedAt,
    partialSnapshot: world.partialSnapshot,
    sessions,
    sessionsById,
    decisions,
    decisionsById,
    dag: finalDag,
    turnHistory: mergedTurns.turns
  }

  return {
    model,
    ledger: nextLedger,
    ledgerDirty,
    turnHistory: mergedTurns.turns,
    turnHistoryDirty: mergedTurns.changed,
    newlyCapturedTurns,
    carryState
  }
}

// --- Pure User-Intent Ledger Mutators (Never clear monotonic `ackCursor`) ---

export function ackSessionInLedger(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'
  > & { subtreeCompletedAt?: number | null },
  now: number
): UserIntentLedger {
  const prev = ledger.sessionIntents[session.id]
  const { normalizedReplyHash, replyHash } = resolveReplyHashes(session as RawSessionFact)
  const promptHash = session.prompt?.trim() ? hashDomainText(session.prompt) : null
  const effectiveTurnAt =
    Math.max(
      session.updatedAt > 0 ? session.updatedAt : 0,
      session.subtreeCompletedAt && session.subtreeCompletedAt > 0 ? session.subtreeCompletedAt : 0
    ) || now
  const cursorPatch: IntentAckCursor = {
    replyHash: normalizedReplyHash || null,
    rawReplyHash: replyHash || null,
    turnAt: effectiveTurnAt,
    promptHash
  }
  const nextCursor = mergeIntentAckCursor(prev?.ackCursor, cursorPatch)!
  const nextReadCursor = mergeIntentAckCursor(prev?.readCursor, nextCursor)
  const nextAckedAt = Math.max(prev?.ackedAt ?? 0, now, nextCursor.turnAt)
  const nextRecord: SessionIntentRecord = {
    ...(prev ?? { id: session.id, ackCursor: null }),
    id: session.id,
    ackCursor: nextCursor,
    ackedAt: nextAckedAt,
    ...(nextReadCursor ? { readCursor: nextReadCursor } : {}),
    ...(prev?.readAt != null ? { readAt: Math.max(prev.readAt, now, nextCursor.turnAt) } : {}),
    ...(session.interruption?.hard
      ? {
          ackedInterruptionSig: session.interruption.sig,
          readInterruptionSig: session.interruption.sig
        }
      : prev?.ackedInterruptionSig
        ? { ackedInterruptionSig: prev.ackedInterruptionSig }
        : {}),
    snooze: null,
    manualReopenAt: null,
    lastSeenAt: now
  }
  return {
    ...ledger,
    bootstrapped: true,
    sessionIntents: {
      ...ledger.sessionIntents,
      [session.id]: nextRecord
    }
  }
}

/**
 * Explicitly dismisses a stuck or unwanted working session into Done (`acked`) with a monotonic
 * activity watermark (`workingDismissal`). Survives refreshes without bouncing back to Working,
 * and automatically yields if a genuinely new turn/reply/start/subtree-completion/blocker arrives.
 */
export function forceCompleteWorkingSessionInLedger(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'stateStartedAt' | 'interruption'
  > & { subtreeCompletedAt?: number | null },
  now: number
): UserIntentLedger {
  const acked = ackSessionInLedger(ledger, session, now)
  const prev = acked.sessionIntents[session.id]
  const { normalizedReplyHash, replyHash } = resolveReplyHashes(session as RawSessionFact)
  const promptHash = session.prompt?.trim() ? hashDomainText(session.prompt) : null
  const baselineUpdatedAt = session.updatedAt > 0 ? session.updatedAt : 0
  const baselineStateStartedAt =
    typeof session.stateStartedAt === 'number' && Number.isFinite(session.stateStartedAt)
      ? session.stateStartedAt
      : 0
  const workingDismissal: IntentWorkingDismissal = {
    dismissedAt: Math.max(now, baselineUpdatedAt, baselineStateStartedAt),
    baselineUpdatedAt,
    baselineStateStartedAt,
    baselineReplyHash: normalizedReplyHash || null,
    baselineRawReplyHash: replyHash || null,
    baselinePromptHash: promptHash
  }
  return {
    ...acked,
    sessionIntents: {
      ...acked.sessionIntents,
      [session.id]: {
        ...prev,
        workingDismissal
      }
    }
  }
}

/**
 * Marks a session's current reply / hard interruption as read without completing it (`ackCursor` stays intact).
 * Moves an unread Pending card into the `read` (已读待操作) section without touching Done/Snoozed/Archived states.
 */
export function markSessionReadInLedger(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'
  > & { subtreeCompletedAt?: number | null },
  now: number
): UserIntentLedger {
  const prev = ledger.sessionIntents[session.id]
  const { normalizedReplyHash, replyHash } = resolveReplyHashes(session as RawSessionFact)
  const promptHash = session.prompt?.trim() ? hashDomainText(session.prompt) : null
  const effectiveTurnAt =
    Math.max(
      session.updatedAt > 0 ? session.updatedAt : 0,
      session.subtreeCompletedAt && session.subtreeCompletedAt > 0 ? session.subtreeCompletedAt : 0
    ) || now
  const nextReadCursor = mergeIntentAckCursor(prev?.readCursor, {
    replyHash: normalizedReplyHash || null,
    rawReplyHash: replyHash || null,
    turnAt: effectiveTurnAt,
    promptHash
  })!
  const nextReadAt = Math.max(now, prev?.readAt ?? 0, prev?.manualReopenAt ?? 0, nextReadCursor.turnAt)
  const nextRecord: SessionIntentRecord = {
    ...(prev ?? { id: session.id, ackCursor: null }),
    id: session.id,
    ackCursor: prev?.ackCursor ?? null,
    readCursor: nextReadCursor,
    readAt: nextReadAt,
    ...(session.interruption?.hard
      ? { readInterruptionSig: session.interruption.sig }
      : prev?.readInterruptionSig
        ? { readInterruptionSig: prev.readInterruptionSig }
        : {}),
    lastSeenAt: now
  }
  return {
    ...ledger,
    bootstrapped: true,
    sessionIntents: {
      ...ledger.sessionIntents,
      [session.id]: nextRecord
    }
  }
}

export function snoozeSessionInLedger(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'updatedAt' | 'interruption'
  > & { subtreeCompletedAt?: number | null },
  mode: 'until_new_reply' | 'until_time',
  untilAt: number | null,
  now: number
): UserIntentLedger {
  const prev = ledger.sessionIntents[session.id]
  const { normalizedReplyHash, replyHash } = resolveReplyHashes(session as RawSessionFact)
  const effectiveTurnAt =
    Math.max(
      session.updatedAt > 0 ? session.updatedAt : 0,
      session.subtreeCompletedAt && session.subtreeCompletedAt > 0 ? session.subtreeCompletedAt : 0
    ) || now
  const snooze: IntentSnooze = {
    mode,
    snoozedAt: now,
    untilAt: mode === 'until_time' ? untilAt : null,
    baselineReplyHash: normalizedReplyHash || null,
    baselineRawReplyHash: replyHash || null,
    baselineTurnAt: effectiveTurnAt
  }
  const nextRecord: SessionIntentRecord = {
    ...(prev ?? { id: session.id, ackCursor: null }),
    id: session.id,
    ackCursor: prev?.ackCursor ?? null,
    ...(session.interruption?.hard
      ? { ackedInterruptionSig: session.interruption.sig }
      : prev?.ackedInterruptionSig
        ? { ackedInterruptionSig: prev.ackedInterruptionSig }
        : {}),
    snooze,
    workingDismissal: null,
    archivedAt: null,
    lastSeenAt: now
  }
  return {
    ...ledger,
    bootstrapped: true,
    sessionIntents: {
      ...ledger.sessionIntents,
      [session.id]: nextRecord
    }
  }
}

export function reopenSessionInLedger(
  ledger: UserIntentLedger,
  sessionId: SessionId,
  now: number
): UserIntentLedger {
  const prev = ledger.sessionIntents[sessionId]
  const minReopenAt = Math.max(now, (prev?.ackCursor?.turnAt ?? 0) + 1, (prev?.readAt ?? 0) + 1)
  const nextRecord: SessionIntentRecord = {
    ...(prev ?? { id: sessionId, ackCursor: null }),
    id: sessionId,
    // Monotonic invariant: NEVER clear `ackCursor` or `readCursor` on manual reopen!
    ackCursor: prev?.ackCursor ?? null,
    ...(prev?.readCursor ? { readCursor: prev.readCursor } : {}),
    readInterruptionSig: null,
    snooze: null,
    workingDismissal: null,
    archivedAt: null,
    manualReopenAt: minReopenAt,
    lastSeenAt: now
  }
  return {
    ...ledger,
    bootstrapped: true,
    sessionIntents: {
      ...ledger.sessionIntents,
      [sessionId]: nextRecord
    }
  }
}

export function archiveSessionInLedger(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'
  > & { subtreeCompletedAt?: number | null },
  now: number
): UserIntentLedger {
  const acked = ackSessionInLedger(ledger, session, now)
  const prev = acked.sessionIntents[session.id]
  return {
    ...acked,
    sessionIntents: {
      ...acked.sessionIntents,
      [session.id]: {
        ...prev,
        archivedAt: now
      }
    }
  }
}

export function ackDecisionInLedger(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  now: number
): UserIntentLedger {
  return {
    ...ledger,
    bootstrapped: true,
    decisionIntents: {
      ...ledger.decisionIntents,
      [item.id]: {
        id: item.id,
        status: 'done',
        ackedVersion: item.version,
        snooze: null,
        completedAt: now,
        archivedAt: null,
        updatedAt: item.updatedAt || now
      }
    }
  }
}

export function snoozeDecisionInLedger(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  mode: 'until_new_reply' | 'until_time',
  untilAt: number | null,
  now: number
): UserIntentLedger {
  return {
    ...ledger,
    bootstrapped: true,
    decisionIntents: {
      ...ledger.decisionIntents,
      [item.id]: {
        id: item.id,
        status: 'snoozed',
        ackedVersion: item.version,
        snooze: {
          mode,
          snoozedAt: now,
          untilAt: mode === 'until_time' ? untilAt : null
        },
        completedAt: null,
        archivedAt: null,
        updatedAt: item.updatedAt || now
      }
    }
  }
}

export function archiveDecisionInLedger(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  now: number
): UserIntentLedger {
  return {
    ...ledger,
    bootstrapped: true,
    decisionIntents: {
      ...ledger.decisionIntents,
      [item.id]: {
        id: item.id,
        status: 'archived',
        ackedVersion: item.version,
        snooze: null,
        completedAt: now,
        archivedAt: now,
        updatedAt: item.updatedAt || now
      }
    }
  }
}
