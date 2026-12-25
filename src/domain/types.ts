// Canonical pure-domain types and shared contracts for Board Pro (Path B SSOT).

export type SessionId = string
export type DecisionId = string
export type TurnSnapshotId = string

export type RawSessionState = 'working' | 'blocked' | 'waiting' | 'done' | 'unknown'

export type SessionOrigin = 'human' | 'bot_home' | 'bot_topic' | 'worker' | 'automation'

export type HealthKind = 'quota' | 'network' | 'failed' | 'cancelled' | 'stalled'

export interface RawSessionInterruption {
  kind: HealthKind
  sig: string
  hard: boolean
  detail?: string
  label?: string
}

/** Recovery state of an interrupted session, decided by `src/recovery.ts` and carried through as a plain fact. */
export interface RawRecoveryFact {
  /** Failures sharing one cause (same exhausted quota window / same outage) share this key. */
  incidentKey: string
  phase: 'waiting_native' | 'scheduled' | 'in_flight' | 'waiting_reset' | 'needs_owner'
  /** True while recovery still handles it on its own: the session counts as running, not as pending. */
  recovering: boolean
  attempt: number
  maxAttempts: number
  nextAt?: number
  ownerReason?: string
  /** When the owner was asked about this incident (once per incident). */
  attentionAt?: number
  /** The owner already saw this incident, so later members join it without a new red dot. */
  incidentRead?: boolean
}

/** One card stands for every pending session interrupted by the same cause. */
export interface IncidentMemberRef {
  sessionId: SessionId
  title: string
  botName?: string
}

export interface RawSessionFact {
  id: SessionId
  bareId: string
  title: string
  workspace: string
  workspacePath?: string
  repo?: string
  worktreeId?: string
  paneKey?: string
  agent: string
  botName?: string
  isBotChat: boolean
  isHomeChat: boolean
  isTerminal: boolean
  isTidyUp: boolean
  isBackfilledBotChat: boolean
  isSupervisedWorker: boolean
  isDispatchedWorkerPrompt: boolean
  hadHumanInteraction: boolean
  rawState: RawSessionState
  stateStartedAt?: number
  updatedAt: number
  prompt?: string
  reply?: string
  replyHash?: string
  normalizedReplyHash?: string
  turnFingerprint?: string
  turnCompleted?: boolean
  activeBgTaskCount: number
  ownActiveChildCount: number
  /** Active `status = 'working'` (In progress) Bot items owned by this session from `bot-items.sqlite`. */
  activeWorkingItemCount?: number
  /** Latest `status = 'done'` Bot item close timestamp (ms) owned by this session from `bot-items.sqlite`. */
  latestClosedItemAt?: number | null
  interruption?: RawSessionInterruption | null
  recovery?: RawRecoveryFact | null
  /** True when the latest turn ended via explicit user stop/cancellation (Scheme A: goes to Done, not Unread). */
  userCancelled?: boolean
  pendingReplyAt?: number | null
  origin: SessionOrigin
  /** Explicit collector flag when the current turn was triggered by a system/non-owner message. */
  isNonOwnerTurn?: boolean
  /** Fallback display label when this session's parent is no longer in the live snapshot. */
  orphanParentLabel?: string
  meta?: Record<string, unknown>
}

export interface RawProcessEdge {
  parentId: SessionId
  childId: SessionId
  active: boolean
  createdAt?: number
}

export interface RawOrchestrationEdge {
  parentId: SessionId
  childId: SessionId
  runId?: string
  dispatchId?: string
  /** Optional originating cross-Bot message ID (`dispatch_contexts.for_message_id`) proving causal ownership. */
  forMessageId?: string | null
  active: boolean
  createdAt?: number
}

export type CrossBotDelegationPurpose = 'handoff' | 'question'

export interface RawCrossBotEdge {
  id: string
  sourceSessionId: SessionId
  targetSessionId: SessionId
  purpose: CrossBotDelegationPurpose
  rootKey: string | null
  depth: number | null
  answersRequest: string | null
  hasReply: boolean
  repliedAt: number | null
  endedAt: number | null
  /** Epoch ms of the latest `messages.created_at` in the same cross-Bot thread (`thread_id = id OR reply_to = id`). */
  threadLastAt?: number | null
  createdAt: number
  lastAt: number
}

export interface RawNeedsYouOption {
  label: string
  detail?: string
}

export interface RawNeedsYouItemFact {
  id: DecisionId
  botName: string
  title: string
  version: number
  chatId: string | null
  updatedAt: number
  summary?: string
  options?: RawNeedsYouOption[]
  raw?: unknown
}

export interface RawWorldSnapshot {
  capturedAt: number
  /** True on Fast Track polls that did not refresh slow child-process / worktree facts. */
  partialSnapshot: boolean
  rawSessions: RawSessionFact[]
  processEdges: RawProcessEdge[]
  orchestrationEdges: RawOrchestrationEdge[]
  crossBotEdges: RawCrossBotEdge[]
  needsYouItems: RawNeedsYouItemFact[]
  waitingExternalSessionIds: SessionId[]
  /** Subtask failures at or before this instant are history and never bring their parent back to Pending. */
  failureBaselineAt?: number
}

// --- Orthogonal First-Class Entities ---

export type SessionLiveness =
  | 'running_self'
  | 'running_bg_tasks'
  | 'waiting_external'
  | 'blocked_on_human'
  | 'idle'
  | 'offline_backfill'

export type SessionHealth =
  | { kind: 'ok' }
  | {
      kind: HealthKind
      sig: string
      hard: boolean
      detail?: string
      label?: string
    }

export type SessionAttention = 'unread' | 'read' | 'snoozed' | 'acked' | 'archived'

export type DecisionAttention = 'unread' | 'snoozed' | 'done' | 'archived'

export type DecisionRouteHealth = 'direct' | 'reroute_needed' | 'relay_needed'

export type ExecutionEdgeKind = 'process_child' | 'orchestration_worker' | 'cross_bot_delegation'

export interface ExecutionEdge {
  parentId: SessionId
  childId: SessionId
  kind: ExecutionEdgeKind
  strength: 'strong' | 'soft'
  active: boolean
  createdAt: number
  purpose?: CrossBotDelegationPurpose
  rootKey?: string | null
  depth?: number | null
  requestId?: string
  forMessageId?: string | null
  /** Original intermediate Home Chat coordinator when an orchestration worker was causally attributed to a cross-Bot requester via `forMessageId`. */
  delegatedViaSessionId?: SessionId
}

export interface SubtreeStats {
  running: number
  blocked: number
  interrupted: number
  total: number
}

export interface IntentAckCursor {
  replyHash: string | null
  rawReplyHash?: string | null
  turnAt: number
  promptHash?: string | null
}

export interface IntentSnooze {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
  baselineReplyHash?: string | null
  baselineRawReplyHash?: string | null
  baselineTurnAt?: number
}

export interface IntentWorkingDismissal {
  dismissedAt: number
  baselineUpdatedAt: number
  baselineStateStartedAt: number
  baselineReplyHash?: string | null
  baselineRawReplyHash?: string | null
  baselinePromptHash?: string | null
}

export interface SessionEntity {
  id: SessionId
  bareId: string
  kind: 'chat' | 'terminal'
  origin: SessionOrigin
  title: string
  workspace: string
  workspacePath?: string
  repo?: string
  worktreeId?: string
  paneKey?: string
  agent: string
  botName?: string
  isBotChat: boolean
  isHomeChat: boolean
  isBackfilledBotChat: boolean
  isSupervisedWorker: boolean
  isDispatchedWorkerPrompt: boolean
  hadHumanInteraction: boolean
  rawState: RawSessionState
  stateStartedAt?: number
  updatedAt: number
  prompt?: string
  reply?: string
  replyHash: string
  normalizedReplyHash: string
  turnFingerprint?: string
  turnCompleted?: boolean
  activeBgTaskCount: number
  ownActiveChildCount: number
  activeWorkingItemCount?: number
  pendingReplyAt?: number | null
  orphanParentLabel?: string
  meta?: Record<string, unknown>
  // Three orthogonal axes
  liveness: SessionLiveness
  health: SessionHealth
  attention: SessionAttention
  /** True when the latest turn ended via explicit user stop/cancellation (Scheme A). */
  userCancelled?: boolean
  // Derived flags & stable timestamps
  hiddenInDone: boolean
  hasUnackedHardHealth: boolean
  recovery?: RawRecoveryFact
  /** Set when this session's hard failure is shown inside its parent task instead of as its own Pending card. */
  failureOwnerId?: SessionId
  /** True when the session has a hard interruption that has neither been acked nor marked read (always populated by `deriveBoardModel`). */
  hasUnreadHardHealth?: boolean
  hasGenuineNewReply: boolean
  workingSinceAt: number | null
  reviewSinceAt: number | null
  /** Wall-clock timestamp when the user explicitly marked this pending turn as read (only non-null when `attention === 'read'`). */
  readAt?: number | null
  completedAt: number | null
  archivedAt: number | null
  /** Latest settled cross-Bot subtree completion/callback timestamp (ms) rolled up onto this parent. */
  subtreeCompletedAt?: number | null
  snooze: IntentSnooze | null
  // Graph & decision references (never swallowed)
  linkedDecisionIds: DecisionId[]
  parentEdge: ExecutionEdge | null
  childNodeIds: SessionId[]
  subtreeStats: SubtreeStats
  depth: number
}

export interface DecisionEntity {
  id: DecisionId
  botName: string
  title: string
  version: number
  linkedSessionId: SessionId | null
  updatedAt: number
  summary?: string
  options?: RawNeedsYouOption[]
  attention: DecisionAttention
  routeHealth: DecisionRouteHealth
  snooze: IntentSnooze | null
  completedAt: number | null
  archivedAt: number | null
  raw?: unknown
}

export interface HistoricalTurn {
  id: TurnSnapshotId
  sessionId: SessionId
  turnFingerprint: string
  title: string
  prompt: string
  reply: string
  replyHash: string
  completedAt: number
  archivedAt: number | null
  workspace: string
  agent: string
  botName?: string
  repo?: string
  worktreeId?: string
  isBotChat?: boolean
}

// --- Storage v3: Pure User Intent Ledger & Separate Turn History ---

export interface SessionIntentRecord {
  id: SessionId
  ackCursor: IntentAckCursor | null
  /** Monotonic wall-clock timestamp of the latest explicit Complete/Archive action (never touched by Mark Read/Snooze/Reopen). */
  ackedAt?: number | null
  /** Monotonic read cursor: clears unread state while keeping the card in Pending (`read`). Never cleared once set. */
  readCursor?: IntentAckCursor | null
  /** Wall-clock timestamp of the latest explicit mark-read action (resolves precedence against manual reopen & expired snooze). */
  readAt?: number | null
  ackedInterruptionSig?: string | null
  /** Interruption signature acknowledged as read without completing (`ackedInterruptionSig`). */
  readInterruptionSig?: string | null
  snooze?: IntentSnooze | null
  /** Explicit user dismissal of a stuck/unwanted working card; auto-invalidates on any newer turn/reply/start. */
  workingDismissal?: IntentWorkingDismissal | null
  manualReopenAt?: number | null
  archivedAt?: number | null
  customTitle?: string
  lastSeenAt?: number
}

export interface DecisionIntentRecord {
  id: DecisionId
  status: 'snoozed' | 'done' | 'archived'
  ackedVersion: number
  snooze?: IntentSnooze | null
  completedAt?: number | null
  archivedAt?: number | null
  updatedAt: number
}

export interface UserIntentLedger {
  version: 3
  bootstrapped: boolean
  /**
   * Monotonic wall-clock epoch (ms) when this ledger was aligned to cross-Bot subtree
   * completion watermark tracking. Pre-upgrade legacy `ackCursor` records (`ackedAt == null`)
   * never resurrect from historical completions at or before this baseline; only completions
   * strictly after this baseline (and after any explicit `ackedAt`) wake a completed parent.
   */
  subtreeWatermarkBaselineAt?: number | null
  sessionIntents: Record<SessionId, SessionIntentRecord>
  decisionIntents: Record<DecisionId, DecisionIntentRecord>
}

export interface TurnHistoryStoreV3 {
  version: 3
  turns: HistoricalTurn[]
}

// --- In-Memory Engine Carry State (Never Persisted) ---

export interface ConfirmedBgTaskCarry {
  ownActiveChildCount: number
  activeBgTaskCount: number
  activeWorkingItemCount?: number
  hadActiveDescendant: boolean
  confirmedAt: number
}

export interface ActiveTurnTracker {
  fingerprint: string
  title: string
  prompt: string
  reply: string
  replyHash: string
  normalizedReplyHash: string
  completedAt: number
  completed: boolean
  origin: SessionOrigin
  isNonOwnerTurn: boolean
}

export interface EngineCarryState {
  confirmedBgTasks: Record<SessionId, ConfirmedBgTaskCarry>
  workingSinceById: Record<SessionId, number>
  reviewSinceById: Record<SessionId, number>
  unreadSinceById?: Record<SessionId, number>
  activeTurns: Record<SessionId, ActiveTurnTracker>
  turnHistory: HistoricalTurn[]
}

// --- Execution DAG & Derived Board Model ---

export interface ExecutionDAG {
  nodeIds: SessionId[]
  roots: SessionId[]
  edges: ExecutionEdge[]
  parentEdgeById: Record<SessionId, ExecutionEdge | null>
  childIdsById: Record<SessionId, SessionId[]>
  depthById: Record<SessionId, number>
  hasActiveDescendantById: Record<SessionId, boolean>
  subtreeStatsById: Record<SessionId, SubtreeStats>
  /** Dedicated non-home Bot topics whose cross-Bot `question`/`handoff` already settled while their caller left the live window. */
  settledOrphanDelegationIds: SessionId[]
}

export interface BoardModel {
  capturedAt: number
  partialSnapshot: boolean
  sessions: SessionEntity[]
  sessionsById: Record<SessionId, SessionEntity>
  decisions: DecisionEntity[]
  decisionsById: Record<DecisionId, DecisionEntity>
  dag: ExecutionDAG
  turnHistory: HistoricalTurn[]
}

export interface DeriveOptions {
  /** Existing persisted turn history to merge newly captured turns into. */
  turnHistory?: readonly HistoricalTurn[]
  /** Maximum number of historical turns retained (default 200). */
  maxTurnHistory?: number
  /** When true on an unbootstrapped ledger, seeds idle sessions as acked on first run. */
  seedExistingOnBootstrap?: boolean
}

export interface DeriveResult {
  model: BoardModel
  ledger: UserIntentLedger
  ledgerDirty: boolean
  turnHistory: HistoricalTurn[]
  turnHistoryDirty: boolean
  newlyCapturedTurns: HistoricalTurn[]
  carryState: EngineCarryState
}

// --- Polymorphic Cards & Deterministic UI Projection ---

export interface LinkedSessionSummary {
  sessionId: SessionId
  title: string
  liveness: SessionLiveness
  health: SessionHealth
  replyPreview?: string
  /** Latest prompt excerpt shown when a linked pure-reply session is actively responding inside a DecisionCard. */
  promptPreview?: string
  /** Epoch ms when the linked session entered its live reply turn (powers the subtle breathing timer). */
  workingSinceAt?: number | null
  updatedAt: number
  hasUnackedHardHealth: boolean
}

export interface InterruptedChildRef {
  sessionId: SessionId
  title: string
  agent: string
  botName?: string
  health: SessionHealth
  updatedAt: number
  depth: number
}

export interface SessionCard {
  cardType: 'session'
  id: SessionId
  session: SessionEntity
  /** True when the session card is shown in review as a human-decision blocker. */
  needsDecision: boolean
  /** True when the session has an unacknowledged hard interruption. */
  hasUnackedHardHealth: boolean
  /** Other pending sessions stopped by the same cause; this card stands for all of them. */
  incidentMembers?: IncidentMemberRef[]
  /** Failed subtasks shown inside this pending parent card. */
  interruptedChildRefs?: InterruptedChildRef[]
  /** True when the session is in the read-pending section of `review` (`attention === 'read'`; always populated by `projectBoardModel`). */
  isReadPending?: boolean
  /** True when this running session also owns at least one active unread `DecisionEntity` (Scenario 2 concurrency badge). */
  hasPendingDecision?: boolean
}

export interface DecisionCard {
  cardType: 'decision'
  id: DecisionId
  decision: DecisionEntity
  /**
   * Read-only collapsed summary of an unread linked session so the UI avoids visual
   * duplication without deleting or suppressing the underlying `SessionEntity`.
   */
  linkedSessionSummary: LinkedSessionSummary | null
}

export interface TurnHistoryCard {
  cardType: 'turn_history'
  id: TurnSnapshotId
  turn: HistoricalTurn
  sourceSessionLiveness: SessionLiveness | null
  sourceSessionRunning: boolean
}

export type BoardCard = SessionCard | DecisionCard | TurnHistoryCard

export type WorkingTreeAttachment =
  | { kind: 'root' }
  | { kind: 'attached_child'; parentId: SessionId; edgeKind: ExecutionEdgeKind }
  | {
      kind: 'orphan_subtask'
      reason: 'parent_off_window' | 'parent_not_working'
      parentId: SessionId | null
      parentLabel?: string
    }

export interface ExecutionTreeNode {
  sessionId: SessionId
  depth: number
  parentId: SessionId | null
  edgeKind: ExecutionEdgeKind | null
  /** Authoritative single-source attachment verdict; forbids standalone `[Subtask]` roots when an active parent is present. */
  attachment: WorkingTreeAttachment
  childIds: SessionId[]
  subtreeStats: SubtreeStats
  card: SessionCard
  /** Read-only references to hard-interrupted descendants residing in `review`. */
  interruptedChildRefs: InterruptedChildRef[]
}

export interface ExecutionTree {
  roots: SessionId[]
  orphanRoots: SessionId[]
  nodesById: Record<SessionId, ExecutionTreeNode>
  counts: {
    workingRoots: number
    workingSubtasks: number
    workingTotal: number
  }
}

export interface UnifiedCounts {
  /** Total cards in the Pending (`review`) tab (`unread + readPending === reviewCards.length`). */
  pending: number
  /** Unread cards pinned at the top of Pending (decisions + blocked_on_human + unread sessions). */
  unread: number
  /** Read-but-still-pending cards shown below the unread section (`attention === 'read'`). */
  readPending: number
  needsDecision: number
  workingTotal: number
  workingRoots: number
  workingSubtasks: number
  snoozed: number
  done: number
  turnHistory: number
  archived: number
}

export interface BoardProjection {
  workingTree: ExecutionTree
  workingCards: SessionCard[]
  reviewCards: Array<DecisionCard | SessionCard>
  unreadReviewCards: Array<DecisionCard | SessionCard>
  readPendingCards: SessionCard[]
  snoozedCards: Array<DecisionCard | SessionCard>
  doneCards: Array<DecisionCard | SessionCard>
  archivedCards: Array<DecisionCard | SessionCard>
  turnHistoryCards: TurnHistoryCard[]
  counts: UnifiedCounts
}

/** Strips common Orca session handle prefixes so cross-source IDs always match canonically. */
export function normalizeBareSessionId(rawId: string | null | undefined): string {
  if (!rawId) return ''
  let s = rawId.trim()
  if (!s) return ''
  const prefixes = ['orca_session_id:', 'session:', 'chat:', 'agent:']
  for (const prefix of prefixes) {
    if (s.toLowerCase().startsWith(prefix)) {
      s = s.slice(prefix.length).trim()
    }
  }
  return s
}

/** Deterministic lightweight FNV-1a hash used for reply/prompt/turn fingerprints. */
export function hashDomainText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

export function isSilentDomainReply(text: string | null | undefined): boolean {
  const trimmed = (text || '').trim()
  if (!trimmed) return true
  return /^NO_REPLY$/i.test(trimmed)
}

/** Whitespace- and trailing-ellipsis-normalized hash resilient to preview truncation jitter. */
export function normalizeDomainReplyHash(text: string | null | undefined): string {
  if (isSilentDomainReply(text)) return ''
  const normalized = (text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:\.\.\.|…)+$/g, '')
    .trim()
  if (!normalized || /^NO_REPLY$/i.test(normalized)) return ''
  return hashDomainText(normalized)
}

export function isRunningLiveness(liveness: SessionLiveness): boolean {
  return (
    liveness === 'running_self' ||
    liveness === 'running_bg_tasks' ||
    liveness === 'waiting_external'
  )
}

const TURN_DEDUPE_WINDOW_MS = 5_000

function normalizeTurnTextKey(text: string | null | undefined, maxChars = 120): string {
  return (text || '').replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

/**
 * Returns true when two `HistoricalTurn` records represent the exact same completed turn
 * (e.g. dual fingerprint drift `a:160:...` vs `p:3:...` across collector/adapter paths).
 */
export function isDuplicateHistoricalTurn(a: HistoricalTurn, b: HistoricalTurn): boolean {
  if (a.id === b.id) return true
  if (!a.sessionId || a.sessionId !== b.sessionId) return false

  const sameReplyHash = Boolean(a.replyHash && b.replyHash && a.replyHash === b.replyHash)
  const samePrompt = normalizeTurnTextKey(a.prompt, 120) === normalizeTurnTextKey(b.prompt, 120)
  const sameReply = normalizeTurnTextKey(a.reply, 120) === normalizeTurnTextKey(b.reply, 120)

  if (a.completedAt > 0 && a.completedAt === b.completedAt) {
    if (sameReplyHash || (samePrompt && sameReply)) return true
  }
  if (sameReplyHash && samePrompt && Math.abs(a.completedAt - b.completedAt) <= TURN_DEDUPE_WINDOW_MS) {
    return true
  }
  return false
}

function chooseCanonicalHistoricalTurn(a: HistoricalTurn, b: HistoricalTurn): HistoricalTurn {
  const archivedAt = a.archivedAt ?? b.archivedAt ?? null
  const scoreA = a.reply.length + a.prompt.length + a.title.length + (a.replyHash ? 8 : 0)
  const scoreB = b.reply.length + b.prompt.length + b.title.length + (b.replyHash ? 8 : 0)
  const winner =
    scoreA !== scoreB
      ? scoreA > scoreB
        ? a
        : b
      : a.completedAt !== b.completedAt
        ? a.completedAt > b.completedAt
          ? a
          : b
        : a.id <= b.id
          ? a
          : b
  return winner.archivedAt === archivedAt ? { ...winner } : { ...winner, archivedAt }
}

/**
 * Deterministically deduplicates `HistoricalTurn[]` by exact id and semantic turn identity
 * while preserving genuine distinct turns, sorted by `completedAt` desc then `id` asc.
 */
export function dedupeHistoricalTurns(turns: readonly HistoricalTurn[]): HistoricalTurn[] {
  if (turns.length <= 1) {
    return turns.map((t) => ({ ...t }))
  }
  const bySession = new Map<string, HistoricalTurn[]>()
  for (const raw of turns) {
    const bucket = bySession.get(raw.sessionId)
    if (!bucket) {
      bySession.set(raw.sessionId, [{ ...raw }])
      continue
    }
    const dupIdx = bucket.findIndex((prev) => isDuplicateHistoricalTurn(prev, raw))
    if (dupIdx >= 0) {
      bucket[dupIdx] = chooseCanonicalHistoricalTurn(bucket[dupIdx], raw)
    } else {
      bucket.push({ ...raw })
    }
  }
  const deduped: HistoricalTurn[] = []
  for (const bucket of bySession.values()) {
    for (const item of bucket) deduped.push(item)
  }
  deduped.sort((a, b) => {
    if (a.completedAt !== b.completedAt) return b.completedAt - a.completedAt
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  return deduped
}
