// Thin, bucket-free single-track adapter from authoritative W2 collector facts (`CollectedWorldFacts`)
// into W1 canonical domain inputs (`RawWorldSnapshot`). Zero bucketing, zero hierarchy overrides,
// and zero lossy `LiveSession[]` fallback paths.

import type {
  CollectedCrossBotEdge,
  CollectedOrchestrationEdge,
  CollectedProcessEdge,
  CollectedSessionFact,
  CollectedWorldFacts
} from '../orcaCli'
import type { LiveSession, NeedsYouItem, SessionInterruption } from '../protocol'
import { isNonOwnerTurnPrompt } from '../titler'
import {
  normalizeBareSessionId,
  type RawCrossBotEdge,
  type RawNeedsYouItemFact,
  type RawOrchestrationEdge,
  type RawProcessEdge,
  type RawRecoveryFact,
  type RawSessionFact,
  type RawSessionInterruption,
  type RawWorldSnapshot
} from './types'

export function buildRawInterruption(
  interruption: SessionInterruption | null | undefined,
  updatedAt: number,
  normalizedReplyHash: string
): RawSessionInterruption | null {
  if (!interruption) return null
  const sig = `${interruption.kind}|${updatedAt || 0}|${normalizedReplyHash}`
  return {
    kind: interruption.kind,
    sig,
    hard: true,
    ...(interruption.detail !== undefined ? { detail: interruption.detail } : {}),
    ...(interruption.label !== undefined ? { label: interruption.label } : {})
  }
}

export function needsYouItemToRawFact(
  item: NeedsYouItem,
  sessions?: readonly Pick<RawSessionFact, 'id' | 'isBotChat' | 'botName' | 'title' | 'meta'>[]
): RawNeedsYouItemFact {
  const firstQ = item.questions?.[0]
  const summary = firstQ?.prompt || item.questionSummary || item.context
  let chatId: string | null = item.chatId ?? null
  if (!chatId && item.chatTitle && sessions && sessions.length > 0) {
    const targetTitle = item.chatTitle.trim().toLowerCase()
    const matched = sessions.find(
      (s) =>
        s.isBotChat &&
        s.botName === item.botName &&
        (s.title.trim().toLowerCase() === targetTitle ||
          String(s.meta?.activityTitle || '').trim().toLowerCase() === targetTitle)
    )
    if (matched) chatId = matched.id
  }
  return {
    id: item.id,
    botName: item.botName,
    title: item.title,
    version: item.version,
    chatId,
    updatedAt: item.updatedAt,
    ...(summary ? { summary } : {}),
    ...(firstQ?.options && firstQ.options.length > 0 ? { options: firstQ.options } : {}),
    raw: item
  }
}

export interface CollectedFactsAdapterOptions {
  /** Authoritative active Needs-you items (overrides stale cached items inside `facts` when supplied). */
  needsYouItems?: readonly NeedsYouItem[]
  /** Optional LiveSession lookup (by raw id or bare id) to preserve UI presentation metadata (`delegatedReviewerName`, `promptMailType`, etc.). */
  liveSessions?: readonly LiveSession[]
  /** In-memory optimistic pending reply timestamps for 20s quick-reply grace. */
  pendingReplyAtById?: ReadonlyMap<string, number>
  /** Optional override for `capturedAt`. */
  capturedAt?: number
  /** Recovery state per bare session id (see `src/recovery.ts`). */
  recoveryById?: ReadonlyMap<string, RawRecoveryFact>
  /** Relay session id (bare) → the interrupted session it continues (bare). */
  relayOriginById?: ReadonlyMap<string, { originId: string; at: number }>
  failureBaselineAt?: number
}

function mapProcessEdge(e: CollectedProcessEdge): RawProcessEdge {
  return {
    parentId: e.parentSessionId,
    childId: e.childSessionId,
    active: e.active,
    ...(e.createdAt != null ? { createdAt: e.createdAt } : {})
  }
}

function mapOrchestrationEdge(e: CollectedOrchestrationEdge): RawOrchestrationEdge {
  return {
    parentId: e.parentSessionId,
    childId: e.childSessionId,
    ...(e.runId ? { runId: e.runId } : {}),
    ...(e.dispatchId ? { dispatchId: e.dispatchId } : {}),
    ...(e.forMessageId ? { forMessageId: e.forMessageId } : {}),
    active: e.active,
    ...(e.createdAt != null ? { createdAt: e.createdAt } : {})
  }
}

function mapCrossBotEdge(e: CollectedCrossBotEdge): RawCrossBotEdge {
  return {
    id: e.id,
    sourceSessionId: e.sourceSessionId,
    targetSessionId: e.targetSessionId,
    purpose: e.purpose === 'question' ? 'question' : 'handoff',
    rootKey: e.rootKey ?? null,
    depth: e.depth ?? null,
    answersRequest: e.answersRequest ?? null,
    hasReply: Boolean(e.hasReply),
    repliedAt: e.repliedAt ?? null,
    endedAt: e.endedAt ?? null,
    ...(e.threadLastAt != null ? { threadLastAt: e.threadLastAt } : {}),
    createdAt: e.createdAt ?? e.lastAt ?? 0,
    lastAt: e.lastAt ?? 0
  }
}

function buildSessionMeta(
  fact: CollectedSessionFact,
  live?: LiveSession
): Record<string, unknown> {
  const meta: Record<string, unknown> = {}
  if (fact.ownerBotName || live?.ownerBotName) meta.ownerBotName = fact.ownerBotName || live?.ownerBotName
  if (fact.activityTitle || live?.activityTitle) meta.activityTitle = fact.activityTitle || live?.activityTitle
  if (fact.activeToolName || live?.activeToolName) meta.activeToolName = fact.activeToolName || live?.activeToolName
  if (fact.openDispatchId || live?.openDispatchId) meta.openDispatchId = fact.openDispatchId || live?.openDispatchId
  if (fact.pendingQuestions?.length) meta.pendingQuestions = fact.pendingQuestions
  else if (live?.pendingQuestions?.length) meta.pendingQuestions = live.pendingQuestions
  if (fact.taskSteps?.length) meta.taskSteps = fact.taskSteps
  else if (live?.taskSteps?.length) meta.taskSteps = live.taskSteps
  if (fact.activeBgTaskCount > 0 && fact.activeBgTaskLabels.length > 0) {
    meta.activeBgTaskLabels = fact.activeBgTaskLabels
  }
  if (fact.activeBgTaskCount > 0 && fact.activeBgTasks && fact.activeBgTasks.length > 0) {
    meta.activeBgTasks = fact.activeBgTasks
  }
  if (live?.delegatedReviewerName) meta.delegatedReviewerName = live.delegatedReviewerName
  if (live?.promptMailType) meta.promptMailType = live.promptMailType
  if (live?.promptMailFromSessionId) meta.promptMailFromSessionId = live.promptMailFromSessionId
  if (live?.promptMailFromRunId) meta.promptMailFromRunId = live.promptMailFromRunId
  if (live?.isAgentLaunchedDelegation) meta.isAgentLaunchedDelegation = true
  if (live?.parentSessionId) meta.rawParentSessionId = live.parentSessionId
  if (live?.parentSessionTitle) meta.parentSessionTitle = live.parentSessionTitle
  return meta
}

/** A relay chat continues its origin's subtask, so it hangs under the same parent the origin had. */
function inheritRelayEdges(
  edges: readonly RawCrossBotEdge[],
  sessions: readonly RawSessionFact[],
  relayOriginById: CollectedFactsAdapterOptions['relayOriginById']
): RawCrossBotEdge[] {
  if (!relayOriginById || relayOriginById.size === 0) return []
  const out: RawCrossBotEdge[] = []
  for (const s of sessions) {
    const relay = relayOriginById.get(s.bareId)
    if (!relay || edges.some((e) => normalizeBareSessionId(e.targetSessionId) === s.bareId)) continue
    const origin = edges
      .filter((e) => normalizeBareSessionId(e.targetSessionId) === relay.originId)
      .sort((a, b) => b.createdAt - a.createdAt)[0]
    if (!origin) continue
    out.push({
      ...origin,
      id: `${origin.id}:relay:${s.bareId}`,
      targetSessionId: s.id,
      hasReply: false,
      repliedAt: null,
      endedAt: null,
      createdAt: relay.at,
      lastAt: relay.at
    })
  }
  return out
}

/**
 * Sole authoritative bridge from W2 `CollectedWorldFacts` into W1 `RawWorldSnapshot`.
 * Performs zero bucketing and zero secondary parent-child adjudication.
 */
export function collectedFactsToRawWorldSnapshot(
  facts: CollectedWorldFacts,
  options: CollectedFactsAdapterOptions = {}
): RawWorldSnapshot {
  const liveByKey = new Map<string, LiveSession>()
  for (const s of options.liveSessions ?? []) {
    liveByKey.set(s.id, s)
    const bare = normalizeBareSessionId(s.id)
    if (bare) liveByKey.set(bare, s)
  }

  const liveSessionIdSet = new Set<string>()
  for (const fact of facts.rawSessions) {
    if (fact.isTidyUp) continue
    const fid = fact.rawId || fact.id
    if (fid) liveSessionIdSet.add(fid)
    const bare = normalizeBareSessionId(fact.id || fid)
    if (bare) liveSessionIdSet.add(bare)
  }

  const rawSessions: RawSessionFact[] = facts.rawSessions.map((fact) => {
    const id = fact.rawId || fact.id
    const bareId = normalizeBareSessionId(fact.id || id) || id
    const live = liveByKey.get(id) ?? liveByKey.get(bareId)
    const pendingReplyAt =
      options.pendingReplyAtById?.get(id) ?? options.pendingReplyAtById?.get(bareId) ?? null
    const isNonOwnerTurn = Boolean(
      fact.origin === 'automation' ||
        live?.isAgentLaunchedDelegation ||
        isNonOwnerTurnPrompt(fact.prompt, {
          isAutomationRun: Boolean(live?.isAutomationRun),
          promptMailType: live?.promptMailType,
          isDispatchedWorkerPrompt: fact.isDispatchedWorkerPrompt
        })
    )
    const meta = buildSessionMeta(fact, live)
    const liveParentBare = live?.parentSessionId ? normalizeBareSessionId(live.parentSessionId) : ''
    const isLiveParentInSnapshot = Boolean(
      live?.parentSessionId &&
        (liveSessionIdSet.has(live.parentSessionId) || (liveParentBare && liveSessionIdSet.has(liveParentBare)))
    )
    // Only populate `orphanParentLabel` when the parent session is genuinely absent from the live snapshot;
    // in-window parents MUST be resolved strictly via the canonical execution DAG.
    const orphanParentLabel = !isLiveParentInSnapshot ? live?.parentSessionTitle : undefined

    return {
      id,
      bareId,
      title: live?.title || fact.title,
      workspace: fact.workspace,
      repo: fact.repo,
      worktreeId: fact.worktreeId,
      paneKey: fact.paneKey,
      agent: fact.agent,
      ...(fact.botName ? { botName: fact.botName } : {}),
      isBotChat: fact.isBotChat,
      isHomeChat: fact.isHomeChat,
      isTerminal: fact.kind === 'terminal',
      isTidyUp: fact.isTidyUp,
      isBackfilledBotChat: fact.isBackfilledBotChat,
      isSupervisedWorker: fact.isSupervisedWorker,
      isDispatchedWorkerPrompt: fact.isDispatchedWorkerPrompt,
      hadHumanInteraction: fact.hadHumanInteraction,
      rawState: fact.rawState,
      ...(fact.stateStartedAt != null ? { stateStartedAt: fact.stateStartedAt } : {}),
      updatedAt: fact.updatedAt,
      prompt: fact.prompt,
      reply: fact.reply,
      replyHash: fact.replyHash,
      normalizedReplyHash: fact.normalizedReplyHash,
      turnFingerprint: fact.turnFingerprint,
      turnCompleted: fact.turnCompleted,
      activeBgTaskCount: fact.activeBgTaskCount,
      ownActiveChildCount: fact.ownActiveChildCount,
      ...(fact.activeWorkingItemCount && fact.activeWorkingItemCount > 0
        ? { activeWorkingItemCount: fact.activeWorkingItemCount }
        : {}),
      ...(fact.latestClosedItemAt != null && fact.latestClosedItemAt > 0
        ? { latestClosedItemAt: fact.latestClosedItemAt }
        : {}),
      // A task that was withdrawn, reassigned or finished elsewhere has nothing left to recover.
      interruption: fact.superseded
        ? null
        : buildRawInterruption(fact.interruption, fact.updatedAt, fact.normalizedReplyHash),
      ...(!fact.superseded && fact.interruption && options.recoveryById?.has(bareId)
        ? { recovery: options.recoveryById.get(bareId)! }
        : {}),
      ...(fact.userCancelled ? { userCancelled: true } : {}),
      pendingReplyAt,
      origin: fact.origin,
      isNonOwnerTurn,
      ...(orphanParentLabel ? { orphanParentLabel } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {})
    }
  })

  const itemsSource = options.needsYouItems ?? facts.needsYouItems ?? []
  const crossBotEdges = facts.crossBotEdges.map(mapCrossBotEdge)
  crossBotEdges.push(...inheritRelayEdges(crossBotEdges, rawSessions, options.relayOriginById))
  const recoveringIds = rawSessions
    .filter((s) => s.recovery?.recovering && s.interruption && s.rawState === 'done')
    .map((s) => s.id)

  return {
    capturedAt: options.capturedAt ?? facts.capturedAt,
    partialSnapshot: Boolean(facts.partialSnapshot),
    rawSessions,
    processEdges: facts.processEdges.map(mapProcessEdge),
    orchestrationEdges: facts.orchestrationEdges.map(mapOrchestrationEdge),
    crossBotEdges,
    needsYouItems: itemsSource.map((item) => needsYouItemToRawFact(item, rawSessions)),
    waitingExternalSessionIds: [...new Set([...facts.waitingExternalSessionIds, ...recoveringIds])],
    ...(options.failureBaselineAt ? { failureBaselineAt: options.failureBaselineAt } : {})
  }
}
