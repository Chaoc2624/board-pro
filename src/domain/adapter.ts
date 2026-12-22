// Thin, bucket-free adapter from W2 collector facts (`CollectedWorldFacts` or mock `LiveSession[]`)
// into W1 canonical domain inputs (`RawWorldSnapshot`). Zero bucketing or hierarchy overrides.

import type {
  CollectedCrossBotEdge,
  CollectedOrchestrationEdge,
  CollectedProcessEdge,
  CollectedSessionFact,
  CollectedWorldFacts,
  EnrichedLiveSession
} from '../orcaCli'
import type { LiveSession, NeedsYouItem, SessionInterruption } from '../protocol'
import {
  hashDomainText,
  isSilentDomainReply,
  normalizeBareSessionId,
  normalizeDomainReplyHash,
  type RawCrossBotEdge,
  type RawNeedsYouItemFact,
  type RawOrchestrationEdge,
  type RawProcessEdge,
  type RawSessionFact,
  type RawSessionInterruption,
  type RawWorldSnapshot,
  type SessionOrigin
} from './types'

const NON_OWNER_PROMPT_PREFIX_RE =
  /^\s*(?:────\s*From:|Your task ID is:\s*task_|You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\.|\[Orca Automation\]|\[System Notice\])/i

const TIDY_UP_TITLE_RE = /^tidy[\s-]?up(?:\s*$|\s*[:：])/i
const TIDY_UP_PROMPT_RE = /^tidy[\s-]?up\s*[:：]/i
const VAGUE_FOLLOWUP_RE =
  /^(?:继续|好|好的|可以|行|没问题|收到|明白|了解|同意|确认|执行|做吧|开始|开始吧|改吧|修吧|按你说的来|按你说的办|ok|okay|yes|yep|sure|go|continue|lgtm|done|thx|thanks|谢谢|感谢)[!！。.~～\s]*$/i

function detectTidyUpFallback(s: Pick<LiveSession, 'title' | 'activityTitle' | 'prompt'>): boolean {
  const t = (s.title || '').trim()
  if (t && TIDY_UP_TITLE_RE.test(t)) return true
  const at = (s.activityTitle || '').trim()
  if (at && TIDY_UP_TITLE_RE.test(at)) return true
  const p = (s.prompt || '').trim()
  if (p && TIDY_UP_PROMPT_RE.test(p)) return true
  return false
}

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
  if (fact.activeBgTaskLabels.length > 0) meta.activeBgTaskLabels = fact.activeBgTaskLabels
  if (live?.delegatedReviewerName) meta.delegatedReviewerName = live.delegatedReviewerName
  if (live?.promptMailType) meta.promptMailType = live.promptMailType
  if (live?.promptMailFromSessionId) meta.promptMailFromSessionId = live.promptMailFromSessionId
  if (live?.promptMailFromRunId) meta.promptMailFromRunId = live.promptMailFromRunId
  if (live?.isAgentLaunchedDelegation) meta.isAgentLaunchedDelegation = true
  if (live?.parentSessionId) meta.rawParentSessionId = live.parentSessionId
  if (live?.parentSessionTitle) meta.parentSessionTitle = live.parentSessionTitle
  return meta
}

/**
 * Maps W2 `CollectedWorldFacts` into W1 `RawWorldSnapshot` without performing any bucketing
 * or secondary parent-child adjudication.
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

  const rawSessions: RawSessionFact[] = facts.rawSessions.map((fact) => {
    const id = fact.rawId || fact.id
    const bareId = normalizeBareSessionId(fact.id || id) || id
    const live = liveByKey.get(id) ?? liveByKey.get(bareId)
    const pendingReplyAt =
      options.pendingReplyAtById?.get(id) ?? options.pendingReplyAtById?.get(bareId) ?? null
    const isNonOwnerTurn = Boolean(
      fact.origin === 'automation' ||
        live?.isAutomationRun ||
        live?.promptMailType ||
        fact.isDispatchedWorkerPrompt ||
        (fact.prompt && NON_OWNER_PROMPT_PREFIX_RE.test(fact.prompt))
    )
    const meta = buildSessionMeta(fact, live)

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
      interruption: buildRawInterruption(fact.interruption, fact.updatedAt, fact.normalizedReplyHash),
      ...(fact.userCancelled ? { userCancelled: true } : {}),
      pendingReplyAt,
      origin: fact.origin,
      isNonOwnerTurn,
      ...(live?.parentSessionTitle ? { orphanParentLabel: live.parentSessionTitle } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {})
    }
  })

  const itemsSource = options.needsYouItems ?? facts.needsYouItems ?? []

  return {
    capturedAt: options.capturedAt ?? facts.capturedAt,
    partialSnapshot: Boolean(facts.partialSnapshot),
    rawSessions,
    processEdges: facts.processEdges.map(mapProcessEdge),
    orchestrationEdges: facts.orchestrationEdges.map(mapOrchestrationEdge),
    crossBotEdges: facts.crossBotEdges.map(mapCrossBotEdge),
    needsYouItems: itemsSource.map((item) => needsYouItemToRawFact(item, rawSessions)),
    waitingExternalSessionIds: [...facts.waitingExternalSessionIds]
  }
}

export interface LiveSessionsAdapterOptions {
  capturedAt: number
  partialSnapshot: boolean
  pendingReplyAtById?: ReadonlyMap<string, number>
  /** Optional custom Tidy-up detector (defaults to built-in exact/prefix/prompt detector). */
  isTidyUp?: (s: LiveSession) => boolean
}

/**
 * Fallback thin adapter for mock CLI adapters & unit tests that supply `LiveSession[]` directly
 * without calling `createOrcaCliAdapter().collectWorldFacts()`.
 */
export function liveSessionsToRawWorldSnapshot(
  sessions: readonly EnrichedLiveSession[],
  needsYouItems: readonly NeedsYouItem[],
  options: LiveSessionsAdapterOptions
): RawWorldSnapshot {
  const isTidyUpFn = options.isTidyUp ?? detectTidyUpFallback
  const processEdges: RawProcessEdge[] = []
  const orchestrationEdges: RawOrchestrationEdge[] = []
  const crossBotEdges: RawCrossBotEdge[] = []
  const waitingExternalSessionIds: string[] = []
  const edgeDedup = new Set<string>()
  const sessionByKey = new Map<string, EnrichedLiveSession>()

  for (const s of sessions) {
    sessionByKey.set(s.id, s)
    const bare = normalizeBareSessionId(s.id)
    if (bare) sessionByKey.set(bare, s)
  }

  const rawSessions: RawSessionFact[] = []

  for (const s of sessions) {
    const bareId = normalizeBareSessionId(s.id) || s.id
    const reply = (s.lastAssistantMessage || '').trim()
    const prompt = (s.prompt || '').trim()
    const replyHash = isSilentDomainReply(reply) ? '' : hashDomainText(reply)
    const normalizedReplyHash = normalizeDomainReplyHash(reply)
    const activeBgTaskCount =
      typeof s.activeBgTaskCount === 'number' && Number.isFinite(s.activeBgTaskCount)
        ? Math.max(0, s.activeBgTaskCount)
        : 0
    const ownActiveChildCount =
      typeof s.activeChildCount === 'number' && Number.isFinite(s.activeChildCount)
        ? Math.max(0, s.activeChildCount)
        : 0

    const isBotChat = Boolean(s.isBotChat)
    const isHomeChat = Boolean(s.isHomeChat)
    const isSupervisedWorker = Boolean(s.isSupervisedWorker)
    const isDispatchedWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt)
    const isAutomationRun = Boolean(s.isAutomationRun)
    const isNonOwnerTurn = Boolean(
      isAutomationRun ||
        s.promptMailType ||
        isDispatchedWorkerPrompt ||
        s.isAgentLaunchedDelegation ||
        (prompt && NON_OWNER_PROMPT_PREFIX_RE.test(prompt))
    )
    const hadHumanInteraction = Boolean(prompt && !isNonOwnerTurn)

    const origin: SessionOrigin = isAutomationRun
      ? 'automation'
      : isBotChat && isHomeChat
        ? 'bot_home'
        : isBotChat
          ? 'bot_topic'
          : isSupervisedWorker || isDispatchedWorkerPrompt || Boolean(s.hasLiveParent)
            ? 'worker'
            : 'human'

    const isVaguePrompt = Boolean(prompt && VAGUE_FOLLOWUP_RE.test(prompt))
    const turnFingerprint = !isNonOwnerTurn && prompt && !isVaguePrompt ? `p:${hashDomainText(prompt)}` : ''
    const turnCompleted = s.rawState === 'done' && activeBgTaskCount === 0 && ownActiveChildCount === 0
    const pendingReplyAt =
      options.pendingReplyAtById?.get(s.id) ?? options.pendingReplyAtById?.get(bareId) ?? null

    const meta: Record<string, unknown> = {}
    if (s.ownerBotName) meta.ownerBotName = s.ownerBotName
    if (s.activityTitle) meta.activityTitle = s.activityTitle
    if (s.activeToolName) meta.activeToolName = s.activeToolName
    if (s.openDispatchId) meta.openDispatchId = s.openDispatchId
    if (s.pendingQuestions?.length) meta.pendingQuestions = s.pendingQuestions
    if (s.taskSteps?.length) meta.taskSteps = s.taskSteps
    if (s.activeBgTaskLabels?.length) meta.activeBgTaskLabels = s.activeBgTaskLabels
    if (s.delegatedReviewerName) meta.delegatedReviewerName = s.delegatedReviewerName
    if (s.promptMailType) meta.promptMailType = s.promptMailType
    if (s.promptMailFromSessionId) meta.promptMailFromSessionId = s.promptMailFromSessionId
    if (s.promptMailFromRunId) meta.promptMailFromRunId = s.promptMailFromRunId
    if (s.isAgentLaunchedDelegation) meta.isAgentLaunchedDelegation = true
    if (s.parentSessionId) meta.rawParentSessionId = s.parentSessionId
    if (s.parentSessionTitle) meta.parentSessionTitle = s.parentSessionTitle

    rawSessions.push({
      id: s.id,
      bareId,
      title: s.title,
      workspace: s.workspace,
      repo: s.repo,
      worktreeId: s.worktreeId,
      paneKey: s.paneKey,
      agent: s.agent,
      ...(s.botName ? { botName: s.botName } : {}),
      isBotChat,
      isHomeChat,
      isTerminal: s.kind === 'terminal',
      isTidyUp: isTidyUpFn(s),
      isBackfilledBotChat: Boolean(s.isBackfilledBotChat),
      isSupervisedWorker,
      isDispatchedWorkerPrompt,
      hadHumanInteraction,
      rawState: s.rawState,
      ...(s.stateStartedAt != null ? { stateStartedAt: s.stateStartedAt } : {}),
      updatedAt: s.updatedAt,
      prompt,
      reply,
      replyHash,
      normalizedReplyHash,
      turnFingerprint,
      turnCompleted,
      activeBgTaskCount,
      ownActiveChildCount,
      interruption: buildRawInterruption(s.interruption, s.updatedAt, normalizedReplyHash),
      ...(s.userCancelled ? { userCancelled: true } : {}),
      pendingReplyAt,
      origin,
      isNonOwnerTurn,
      ...(s.parentSessionTitle ? { orphanParentLabel: s.parentSessionTitle } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {})
    })

    if (s.waitingForExternal) {
      waitingExternalSessionIds.push(s.id)
    }

    // Reconstruct edges from LiveSession parent/child references for mock adapters.
    const isActiveNode =
      s.rawState === 'working' ||
      s.rawState === 'blocked' ||
      s.rawState === 'waiting' ||
      ownActiveChildCount > 0 ||
      activeBgTaskCount > 0

    if (s.parentSessionId) {
      const parentBare = normalizeBareSessionId(s.parentSessionId)
      const parent = sessionByKey.get(s.parentSessionId) ?? (parentBare ? sessionByKey.get(parentBare) : undefined)
      const parentId = parent?.id ?? s.parentSessionId
      if (normalizeBareSessionId(parentId) !== bareId) {
        const key = `${normalizeBareSessionId(parentId)}->${bareId}`
        if (!edgeDedup.has(key)) {
          edgeDedup.add(key)
          if (isSupervisedWorker || isDispatchedWorkerPrompt || s.hasLiveParent || s.openDispatchId) {
            orchestrationEdges.push({
              parentId,
              childId: s.id,
              ...(s.promptMailFromRunId ? { runId: s.promptMailFromRunId } : {}),
              ...(s.openDispatchId ? { dispatchId: s.openDispatchId } : {}),
              active: isActiveNode,
              createdAt: s.stateStartedAt ?? s.updatedAt
            })
          } else if (isBotChat && parent?.isBotChat) {
            crossBotEdges.push({
              id: `cb:${key}`,
              sourceSessionId: parentId,
              targetSessionId: s.id,
              purpose: s.promptMailType === 'question' ? 'question' : 'handoff',
              rootKey: null,
              depth: null,
              answersRequest: null,
              hasReply: false,
              repliedAt: null,
              endedAt: isActiveNode ? null : s.updatedAt,
              createdAt: s.stateStartedAt ?? s.updatedAt,
              lastAt: s.updatedAt
            })
          } else {
            processEdges.push({
              parentId,
              childId: s.id,
              active: isActiveNode,
              createdAt: s.stateStartedAt ?? s.updatedAt
            })
          }
        }
      }
    }

    for (const cid of s.activeChildSessionIds ?? []) {
      const childBare = normalizeBareSessionId(cid)
      if (!childBare || childBare === bareId) continue
      const child = sessionByKey.get(cid) ?? sessionByKey.get(childBare)
      const childId = child?.id ?? cid
      const key = `${bareId}->${childBare}`
      if (edgeDedup.has(key)) continue
      edgeDedup.add(key)
      const childActive = child
        ? child.rawState === 'working' ||
          child.rawState === 'blocked' ||
          child.rawState === 'waiting' ||
          (child.activeChildCount ?? 0) > 0 ||
          (child.activeBgTaskCount ?? 0) > 0
        : true
      processEdges.push({
        parentId: s.id,
        childId,
        active: childActive,
        createdAt: child?.stateStartedAt ?? child?.updatedAt ?? s.updatedAt
      })
    }
  }

  return {
    capturedAt: options.capturedAt,
    partialSnapshot: Boolean(options.partialSnapshot),
    rawSessions,
    processEdges,
    orchestrationEdges,
    crossBotEdges,
    needsYouItems: needsYouItems.map((item) => needsYouItemToRawFact(item, rawSessions)),
    waitingExternalSessionIds
  }
}
