// Level-triggered, monotonic-cursor state machine for Board Pro:
// Buckets: working -> review (persistent until reply/complete/snooze) <-> snoozed -> done.
// Core invariants:
// 1. `ackCursor` is strictly monotonic and NEVER cleared on transient working/child/timeout/NO_REPLY/restart.
// 2. A `done` or `snoozed` session NEVER resurrects on unchanged reply text (timestamp/prompt jitter ignored).
// 3. `reconcileSessions` computes an exact `dirty` bit ignoring routine `lastSeenAt` heartbeats (zero idle disk writes).
// 4. Offline records stay anchored for 90 days; offline `done` records >7d compact to minimal anchors.
// 5. Persisted copy is always fitted under 200 KiB (`fitReviewStoreForStorage`); active records are never dropped.
import { isSystemNoticeSession } from './batchRelay'
import type { Locale } from './i18n/index'
import type {
  LiveSession,
  NeedsYouItem,
  NeedsYouReplyRoute,
  RawAgentState,
  ReviewBucket,
  ReviewCard,
  SnoozeModeSetting,
  WorkspaceOption
} from './protocol'
import { normalizeQuotaInterruption } from './quotaErrors'
import { classifyResumeSwitch } from './resumeSwitch'
import { JsonRecordMapSizer, measureJsonBytes, STORAGE_SAFE_BUDGET_BYTES } from './storageBudget'
import {
  computeHomeChatTurnFingerprint,
  extractOwnerPromptText,
  extractSemanticText,
  isNonOwnerPersistedTurnText,
  isNonOwnerTurnPrompt,
  isVagueOpeningMessage,
  stripLeadingSystemHints,
  stripLegacyStampPrefix,
  stripMailEnvelopeHeader,
  type TitleLedgerRecord
} from './titler'

export interface AckCursor {
  replyHash: string | null
  /** Preserves legacy unnormalized hash from v1 storage so offline migrated anchors never falsely resurrect. */
  rawReplyHash?: string | null
  turnAt: number
  promptHash?: string | null
}

export interface StoredSnooze {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
  baselineReplyHash: string | null
  baselineRawReplyHash?: string | null
  baselineTurnAt: number
}

export interface ActiveTurnMeta {
  /** Stable fingerprint of the active substantive task turn (`p:...` or `a:...`). */
  fingerprint: string
  /** Task title of this turn (reuses AI Home title or turn prompt topic). */
  title: string
  /** Compact user prompt preview of this turn. */
  promptPreview?: string
  /** Normalized reply hash once this turn produced a substantive reply. */
  replyHash: string
  /** Compact assistant reply preview of this turn. */
  replyPreview: string
  /** Epoch ms when this turn finished (or last replied). */
  completedAt: number
  /** True once this turn reached `done` with a complete non-silent reply. */
  completed: boolean
}

export interface CompletedTurnSnapshot {
  /** Deterministic id (`turn:<sessionId>:<fingerprint>`). */
  id: string
  /** Source chat session id (clicking opens this chat). */
  sessionId: string
  /** Stable turn fingerprint for strict deduplication against the live card's current turn. */
  turnFingerprint: string
  /** Task title for this historical turn. */
  title: string
  /** Compact prompt preview for this historical turn. */
  promptPreview?: string
  /** Compact last assistant reply for this historical turn. */
  replyPreview: string
  /** Normalized reply hash for this historical turn. */
  replyHash: string
  /** Epoch ms when this turn completed. */
  completedAt: number
  workspace: string
  repo: string
  worktreeId: string
  agent: string
  isBotChat?: boolean
  botName?: string
  /** Epoch ms when the user explicitly archived this snapshot card. */
  archivedAt?: number | null
}

export interface StoredSessionRecord {
  id: string
  bucket: ReviewBucket
  lastRawState: RawAgentState
  lastUpdatedAt: number
  lastReplyHash: string
  workingSinceAt?: number | null
  reviewSinceAt: number | null
  completedAt: number | null
  /** Epoch ms when the user explicitly archived this `done` session out of the main Done list; cleared on new activity. */
  archivedAt?: number | null
  /** Monotonic read/ack cursor; NEVER cleared once set. */
  ackCursor: AckCursor | null
  /** Signature of the last interruption explicitly acknowledged by the user (`markCardDone` / `snoozeCard` / initial seed). */
  ackedInterruptionSig?: string | null
  /** Active snooze policy when bucket === 'snoozed' (also preserved across transient working flickers). */
  snooze?: StoredSnooze | null
  /** Legacy compatibility mirror for inspection/tests. */
  completedTurnAt?: number | null
  completedReplyHash?: string | null
  pendingReplyAt?: number | null
  pendingBaseUpdatedAt?: number | null
  pendingBaseReplyHash?: string | null
  waitingForChildren?: boolean
  waitingChildrenBaseUpdatedAt?: number | null
  waitingChildrenBaseReplyHash?: string | null
  childrenClearedAt?: number | null
  lastPromptHash?: string | null
  lastHumanPromptAt?: number | null
  pendingHumanTurn?: boolean
  agentDelegatedPromptHash?: string | null
  manualReopenAt?: number | null
  /** Optional compact title retained on 90d offline anchors. */
  title?: string
  /** Lightweight metadata of the latest substantive turn so switching tasks preserves the prior turn snapshot. */
  activeTurn?: ActiveTurnMeta | null
  /** True once an offline >7d done record has been stripped to minimal anchor fields. */
  compacted?: boolean
  lastSeenAt: number
}

export interface StoredItemTriageSnooze {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
}

export interface StoredItemTriageRecord {
  id: string
  bucket: 'snoozed' | 'done'
  ackedVersion: number
  itemUpdatedAt: number
  completedAt?: number | null
  archivedAt?: number | null
  snooze?: StoredItemTriageSnooze | null
  lastSeenAt: number
}

export interface PersistedReviewStore {
  version: 2
  bootstrapped: boolean
  migratedFromLegacyV1?: boolean
  /** True once historical non-owner CompletedTurnSnapshot / activeTurn entries have been purged on startup. */
  nonOwnerTurnSnapshotsCleanedV1?: boolean
  records: Record<string, StoredSessionRecord>
  /** Historical completed-turn snapshots from multi-turn chats (capped and age-pruned). */
  turnSnapshots?: Record<string, CompletedTurnSnapshot>
  /** Local board triage state (snoozed / done) for Bot Needs-you decision items, keyed by item id. */
  itemTriage?: Record<string, StoredItemTriageRecord>
}

export type PersistedReviewStoreInput =
  | PersistedReviewStore
  | {
      version: 1 | 2
      bootstrapped: boolean
      migratedFromLegacyV1?: boolean
      nonOwnerTurnSnapshotsCleanedV1?: boolean
      records: Record<string, Partial<StoredSessionRecord> & { id: string }>
      turnSnapshots?: Record<string, Partial<CompletedTurnSnapshot>>
      itemTriage?: Record<string, Partial<StoredItemTriageRecord>>
    }

export interface MigrationStats {
  totalLegacyRecords: number
  reviewKept: number
  reviewCleanedM1Lag: number
  reviewCleanedM2Stale: number
  reviewCleanedM3Offline: number
  workingKept: number
  workingOfflineCleanedM4: number
  doneAnchorKeptM5: number
  protectedNeedsDecision: number
  protectedManualReopen: number
}

export interface ClearNonBlockingOutcome {
  store: PersistedReviewStore
  clearedIds: string[]
  skippedDecisionIds: string[]
  previousRecords: Record<string, StoredSessionRecord | null>
}

export const PRUNE_AFTER_MS = 90 * 24 * 60 * 60 * 1000
export const COMPACT_AFTER_MS = 7 * 24 * 60 * 60 * 1000
export const HEARTBEAT_PERSIST_INTERVAL_MS = 12 * 60 * 60 * 1000
export const STALE_INTERRUPTION_REVIEW_MS = 12 * 60 * 60 * 1000
export const DEFAULT_MIGRATION_STALE_REVIEW_MS = 24 * 60 * 60 * 1000
export const MIGRATION_RESURRECTION_LAG_MS = 10 * 60 * 1000
export const MIGRATION_OFFLINE_STALE_MS = 2 * 60 * 60 * 1000

export const TURN_SNAPSHOT_ID_PREFIX = 'turn:'
export const MAX_TURN_SNAPSHOTS = 60
export const MAX_TURN_SNAPSHOTS_PER_SESSION = 5
export const TURN_SNAPSHOT_TTL_MS = 14 * 24 * 60 * 60 * 1000
const MIN_SNAPSHOT_REPLY_CHARS = 12
const SNAPSHOT_TITLE_MAX_CHARS = 24

const QUICK_REPLY_GRACE_MS = 20_000
const CHILD_HANDOFF_GRACE_MS = 45_000
const COLD_AGENT_REPLY_WINDOW_MS = 3 * 60 * 1000
const STALE_DISCOVERY_MS = 10 * 60 * 1000
const TIMESTAMP_JITTER_MS = 5_000

export function emptyStore(): PersistedReviewStore {
  return { version: 2, bootstrapped: false, records: {} }
}

/** Deterministic lightweight FNV-1a hash (kept exported for compatibility and prompt hashing). */
export function hashText(text: string): string {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

/** Returns true when an assistant reply is empty or a silent NO_REPLY sentinel. */
export function isSilentReply(text: string | null | undefined): boolean {
  const trimmed = (text || '').trim()
  if (!trimmed) return true
  return /^NO_REPLY$/i.test(trimmed)
}

/**
 * Normalized assistant reply hash resilient to whitespace jitter and 200-char trailing ellipsis differences.
 * Returns empty string `''` for empty or `NO_REPLY` messages.
 */
export function normalizeReplyHash(text: string | null | undefined): string {
  if (isSilentReply(text)) return ''
  const normalized = (text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(?:\.\.\.|…)+$/g, '')
    .trim()
  if (!normalized || /^NO_REPLY$/i.test(normalized)) return ''
  return hashText(normalized)
}

/** Stable signature for a detected session interruption so acknowledged interruptions never resurrect until a new turn/interruption occurs. */
export function interruptionSignature(session: LiveSession): string | null {
  if (!session.interruption) return null
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  return `${session.interruption.kind}|${session.updatedAt || 0}|${normHash}`
}

/**
 * Matches an acknowledged interruption signature against the current one, treating legacy `failed|<ts>|<hash>`
 * as equivalent to upgraded `quota|<ts>|<hash>` so previously read 403 cards do not resurrect after quota matching widens.
 */
export function isSameAckedInterruption(
  ackedSig?: string | null,
  currentSig?: string | null
): boolean {
  if (!ackedSig || !currentSig) return false
  if (ackedSig === currentSig) return true
  return (
    ackedSig.startsWith('failed|') &&
    currentSig.startsWith('quota|') &&
    ackedSig.slice('failed|'.length) === currentSig.slice('quota|'.length)
  )
}

export function mergeAckCursor(
  prev: AckCursor | null | undefined,
  next: AckCursor | null | undefined
): AckCursor | null {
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

function makeAckCursorForSession(
  session: LiveSession,
  existing: AckCursor | null | undefined,
  fallbackTurnAt = 0
): AckCursor {
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const rawHash = isSilentReply(session.lastAssistantMessage) ? null : hashText(session.lastAssistantMessage)
  const promptHash = session.prompt?.trim() ? hashText(session.prompt) : null
  const turnAt = session.updatedAt > 0 ? session.updatedAt : fallbackTurnAt
  return mergeAckCursor(existing, {
    replyHash: normHash || null,
    rawReplyHash: rawHash,
    turnAt,
    promptHash
  })!
}

export function isTurnSnapshotId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(TURN_SNAPSHOT_ID_PREFIX)
}

export function makeTurnSnapshotId(sessionId: string, turnFingerprint: string): string {
  return `${TURN_SNAPSHOT_ID_PREFIX}${sessionId}:${turnFingerprint}`
}

function normalizeActiveTurn(raw: unknown): ActiveTurnMeta | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Partial<ActiveTurnMeta>
  const fingerprint = typeof t.fingerprint === 'string' ? t.fingerprint.trim() : ''
  if (!fingerprint) return null
  const title = typeof t.title === 'string' ? t.title.trim() : ''
  const promptPreview = typeof t.promptPreview === 'string' && t.promptPreview.trim() ? t.promptPreview.trim() : undefined
  const replyHash = typeof t.replyHash === 'string' ? t.replyHash.trim() : ''
  const replyPreview = typeof t.replyPreview === 'string' ? t.replyPreview.trim() : ''
  const completedAt = typeof t.completedAt === 'number' && Number.isFinite(t.completedAt) ? t.completedAt : 0
  return {
    fingerprint,
    title,
    ...(promptPreview ? { promptPreview } : {}),
    replyHash,
    replyPreview,
    completedAt,
    completed: Boolean(t.completed)
  }
}

function normalizeTurnSnapshot(raw: unknown): CompletedTurnSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<CompletedTurnSnapshot>
  const id = typeof s.id === 'string' ? s.id.trim() : ''
  const sessionId = typeof s.sessionId === 'string' ? s.sessionId.trim() : ''
  const turnFingerprint = typeof s.turnFingerprint === 'string' ? s.turnFingerprint.trim() : ''
  const replyPreview = typeof s.replyPreview === 'string' ? s.replyPreview.trim() : ''
  if (!id || !sessionId || !turnFingerprint || !replyPreview) return null
  const completedAt = typeof s.completedAt === 'number' && Number.isFinite(s.completedAt) ? s.completedAt : 0
  const archivedAt =
    typeof s.archivedAt === 'number' && Number.isFinite(s.archivedAt) && s.archivedAt > 0 ? s.archivedAt : null
  const promptPreview =
    typeof s.promptPreview === 'string' && s.promptPreview.trim() ? s.promptPreview.trim() : undefined
  const botName = typeof s.botName === 'string' && s.botName.trim() ? s.botName.trim() : undefined
  return {
    id,
    sessionId,
    turnFingerprint,
    title: (typeof s.title === 'string' ? s.title.trim() : '') || '历史回合',
    ...(promptPreview ? { promptPreview } : {}),
    replyPreview,
    replyHash: typeof s.replyHash === 'string' ? s.replyHash.trim() : normalizeReplyHash(replyPreview),
    completedAt,
    workspace: (typeof s.workspace === 'string' ? s.workspace.trim() : '') || botName || '未分组工作区',
    repo: typeof s.repo === 'string' ? s.repo : '',
    worktreeId: typeof s.worktreeId === 'string' ? s.worktreeId : '',
    agent: (typeof s.agent === 'string' && s.agent.trim()) || 'agent',
    ...(s.isBotChat ? { isBotChat: true } : {}),
    ...(botName ? { botName } : {}),
    ...(archivedAt ? { archivedAt } : {})
  }
}

export function normalizeRecord(raw: unknown): StoredSessionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<StoredSessionRecord> & {
    completedTurnAt?: number | null
    completedReplyHash?: string | null
  }
  if (typeof r.id !== 'string' || !r.id) return null
  const bucket: ReviewBucket =
    r.bucket === 'review' || r.bucket === 'working' || r.bucket === 'snoozed' || r.bucket === 'done'
      ? r.bucket
      : 'done'
  const lastRawState: RawAgentState =
    r.lastRawState === 'working' ||
    r.lastRawState === 'blocked' ||
    r.lastRawState === 'waiting' ||
    r.lastRawState === 'done'
      ? r.lastRawState
      : 'done'

  let ackCursor: AckCursor | null = null
  if (r.ackCursor && typeof r.ackCursor === 'object') {
    ackCursor = {
      replyHash: typeof r.ackCursor.replyHash === 'string' && r.ackCursor.replyHash ? r.ackCursor.replyHash : null,
      rawReplyHash:
        typeof r.ackCursor.rawReplyHash === 'string' && r.ackCursor.rawReplyHash ? r.ackCursor.rawReplyHash : null,
      turnAt: typeof r.ackCursor.turnAt === 'number' && Number.isFinite(r.ackCursor.turnAt) ? r.ackCursor.turnAt : 0,
      promptHash: typeof r.ackCursor.promptHash === 'string' ? r.ackCursor.promptHash : null
    }
  } else if (bucket === 'done' && (r.completedReplyHash || r.completedTurnAt || r.lastReplyHash)) {
    ackCursor = {
      replyHash: r.completedReplyHash || r.lastReplyHash || null,
      rawReplyHash: r.completedReplyHash || r.lastReplyHash || null,
      turnAt: Math.max(r.completedTurnAt || 0, r.lastUpdatedAt || 0),
      promptHash: r.lastPromptHash ?? null
    }
  }

  let snooze: StoredSnooze | null = null
  if (r.snooze && typeof r.snooze === 'object') {
    snooze = {
      mode: r.snooze.mode === 'until_time' ? 'until_time' : 'until_new_reply',
      snoozedAt: typeof r.snooze.snoozedAt === 'number' ? r.snooze.snoozedAt : 0,
      untilAt: typeof r.snooze.untilAt === 'number' ? r.snooze.untilAt : null,
      baselineReplyHash: typeof r.snooze.baselineReplyHash === 'string' ? r.snooze.baselineReplyHash : null,
      baselineRawReplyHash: typeof r.snooze.baselineRawReplyHash === 'string' ? r.snooze.baselineRawReplyHash : null,
      baselineTurnAt: typeof r.snooze.baselineTurnAt === 'number' ? r.snooze.baselineTurnAt : 0
    }
  }

  const activeTurn = normalizeActiveTurn(r.activeTurn)

  return {
    id: r.id,
    bucket,
    lastRawState,
    lastUpdatedAt: typeof r.lastUpdatedAt === 'number' && Number.isFinite(r.lastUpdatedAt) ? r.lastUpdatedAt : 0,
    lastReplyHash: typeof r.lastReplyHash === 'string' ? r.lastReplyHash : '',
    workingSinceAt: typeof r.workingSinceAt === 'number' && Number.isFinite(r.workingSinceAt) ? r.workingSinceAt : null,
    reviewSinceAt: typeof r.reviewSinceAt === 'number' ? r.reviewSinceAt : null,
    completedAt: typeof r.completedAt === 'number' ? r.completedAt : null,
    archivedAt:
      typeof r.archivedAt === 'number' && Number.isFinite(r.archivedAt) && r.archivedAt > 0 ? r.archivedAt : null,
    ackCursor,
    ackedInterruptionSig:
      typeof r.ackedInterruptionSig === 'string' && r.ackedInterruptionSig ? r.ackedInterruptionSig : null,
    snooze,
    completedTurnAt: ackCursor?.turnAt ?? (typeof r.completedTurnAt === 'number' ? r.completedTurnAt : null),
    completedReplyHash: ackCursor?.replyHash ?? (typeof r.completedReplyHash === 'string' ? r.completedReplyHash : null),
    pendingReplyAt: typeof r.pendingReplyAt === 'number' ? r.pendingReplyAt : null,
    pendingBaseUpdatedAt: typeof r.pendingBaseUpdatedAt === 'number' ? r.pendingBaseUpdatedAt : null,
    pendingBaseReplyHash: typeof r.pendingBaseReplyHash === 'string' ? r.pendingBaseReplyHash : null,
    waitingForChildren: Boolean(r.waitingForChildren),
    waitingChildrenBaseUpdatedAt:
      typeof r.waitingChildrenBaseUpdatedAt === 'number' ? r.waitingChildrenBaseUpdatedAt : null,
    waitingChildrenBaseReplyHash:
      typeof r.waitingChildrenBaseReplyHash === 'string' ? r.waitingChildrenBaseReplyHash : null,
    childrenClearedAt: typeof r.childrenClearedAt === 'number' ? r.childrenClearedAt : null,
    lastPromptHash: typeof r.lastPromptHash === 'string' ? r.lastPromptHash : null,
    lastHumanPromptAt:
      typeof r.lastHumanPromptAt === 'number' && Number.isFinite(r.lastHumanPromptAt) ? r.lastHumanPromptAt : null,
    pendingHumanTurn: Boolean(r.pendingHumanTurn),
    agentDelegatedPromptHash: typeof r.agentDelegatedPromptHash === 'string' ? r.agentDelegatedPromptHash : null,
    manualReopenAt: typeof r.manualReopenAt === 'number' ? r.manualReopenAt : null,
    ...(typeof r.title === 'string' && r.title ? { title: r.title } : {}),
    ...(activeTurn ? { activeTurn } : {}),
    ...(r.compacted ? { compacted: true } : {}),
    lastSeenAt: typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : 0
  }
}

const TIDY_UP_TITLE_RE = /^tidy[\s-]?up(?:\s*$|\s*[:：])/i
const TIDY_UP_PROMPT_RE = /^tidy[\s-]?up\s*[:：]/i

export interface TidyUpBotChatInput {
  title?: string | null
  activityTitle?: string | null
  prompt?: string | null
  lastAsked?: string | null
}

/** True when a Bot chat is an internal memory Tidy-up run rather than a real conversation. */
export function isTidyUpBotChat(
  titleOrInput?: string | null | TidyUpBotChatInput,
  lastAsked?: string | null,
  activityTitle?: string | null
): boolean {
  let title: string | null | undefined
  let actTitle: string | null | undefined
  let prompt: string | null | undefined
  if (titleOrInput && typeof titleOrInput === 'object') {
    title = titleOrInput.title
    actTitle = titleOrInput.activityTitle
    prompt = titleOrInput.prompt ?? titleOrInput.lastAsked
  } else {
    title = titleOrInput
    prompt = lastAsked
    actTitle = activityTitle
  }
  const t = (title || '').trim()
  if (t && TIDY_UP_TITLE_RE.test(t)) return true
  const at = (actTitle || '').trim()
  if (at && TIDY_UP_TITLE_RE.test(at)) return true
  const p = (prompt || '').trim()
  if (p && TIDY_UP_PROMPT_RE.test(p)) return true
  return false
}

function isTidyUpStoredRecord(rec: StoredSessionRecord): boolean {
  return isTidyUpBotChat({
    title: rec.title,
    prompt: rec.activeTurn?.promptPreview
  })
}

function isTidyUpTurnSnapshot(snap: CompletedTurnSnapshot): boolean {
  return isTidyUpBotChat({
    title: snap.title,
    prompt: snap.promptPreview
  })
}

export function hasRawTidyUpRecords(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  const v = raw as {
    records?: Record<string, unknown>
    turnSnapshots?: Record<string, unknown>
  }
  if (v.records && typeof v.records === 'object') {
    for (const rec of Object.values(v.records)) {
      if (!rec || typeof rec !== 'object') continue
      const r = rec as { title?: unknown; activeTurn?: { promptPreview?: unknown } | null }
      if (
        isTidyUpBotChat({
          title: typeof r.title === 'string' ? r.title : undefined,
          prompt: typeof r.activeTurn?.promptPreview === 'string' ? r.activeTurn.promptPreview : undefined
        })
      ) {
        return true
      }
    }
  }
  if (v.turnSnapshots && typeof v.turnSnapshots === 'object') {
    for (const snap of Object.values(v.turnSnapshots)) {
      if (!snap || typeof snap !== 'object') continue
      const s = snap as { title?: unknown; promptPreview?: unknown }
      if (
        isTidyUpBotChat({
          title: typeof s.title === 'string' ? s.title : undefined,
          prompt: typeof s.promptPreview === 'string' ? s.promptPreview : undefined
        })
      ) {
        return true
      }
    }
  }
  return false
}

function normalizeItemTriageRecord(raw: unknown): StoredItemTriageRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<StoredItemTriageRecord>
  if (!r.id || typeof r.id !== 'string') return null
  if (r.bucket !== 'snoozed' && r.bucket !== 'done') return null
  let snooze: StoredItemTriageSnooze | null = null
  if (r.bucket === 'snoozed' && r.snooze && typeof r.snooze === 'object') {
    snooze = {
      mode: r.snooze.mode === 'until_time' ? 'until_time' : 'until_new_reply',
      snoozedAt: typeof r.snooze.snoozedAt === 'number' && Number.isFinite(r.snooze.snoozedAt) ? r.snooze.snoozedAt : 0,
      untilAt: typeof r.snooze.untilAt === 'number' && Number.isFinite(r.snooze.untilAt) ? r.snooze.untilAt : null
    }
  }
  return {
    id: r.id,
    bucket: r.bucket,
    ackedVersion: typeof r.ackedVersion === 'number' && Number.isFinite(r.ackedVersion) ? r.ackedVersion : 0,
    itemUpdatedAt: typeof r.itemUpdatedAt === 'number' && Number.isFinite(r.itemUpdatedAt) ? r.itemUpdatedAt : 0,
    completedAt: typeof r.completedAt === 'number' && Number.isFinite(r.completedAt) ? r.completedAt : null,
    archivedAt: typeof r.archivedAt === 'number' && Number.isFinite(r.archivedAt) ? r.archivedAt : null,
    snooze,
    lastSeenAt: typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : 0
  }
}

export function normalizeStore(raw: unknown): PersistedReviewStore {
  if (!raw || typeof raw !== 'object') return emptyStore()
  const v = raw as {
    version?: number
    bootstrapped?: boolean
    migratedFromLegacyV1?: boolean
    nonOwnerTurnSnapshotsCleanedV1?: boolean
    records?: Record<string, unknown>
    turnSnapshots?: Record<string, unknown>
    itemTriage?: Record<string, unknown>
  }
  if ((v.version !== 2 && v.version !== 1) || !v.records || typeof v.records !== 'object') {
    return emptyStore()
  }
  const records: Record<string, StoredSessionRecord> = {}
  for (const [id, rec] of Object.entries(v.records)) {
    const norm = normalizeRecord(rec)
    if (norm && !isTidyUpStoredRecord(norm)) records[id] = norm
  }
  const turnSnapshots: Record<string, CompletedTurnSnapshot> = {}
  if (v.turnSnapshots && typeof v.turnSnapshots === 'object') {
    for (const [id, rawSnap] of Object.entries(v.turnSnapshots)) {
      const norm = normalizeTurnSnapshot(rawSnap)
      if (norm && !isTidyUpTurnSnapshot(norm)) turnSnapshots[norm.id || id] = norm
    }
  }
  const itemTriage: Record<string, StoredItemTriageRecord> = {}
  if (v.itemTriage && typeof v.itemTriage === 'object') {
    for (const [id, rawItem] of Object.entries(v.itemTriage)) {
      const norm = normalizeItemTriageRecord(rawItem)
      if (norm) itemTriage[norm.id || id] = norm
    }
  }
  return {
    version: 2,
    bootstrapped: Boolean(v.bootstrapped),
    ...(v.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
    ...(v.nonOwnerTurnSnapshotsCleanedV1 ? { nonOwnerTurnSnapshotsCleanedV1: true } : {}),
    records,
    ...(Object.keys(turnSnapshots).length > 0 ? { turnSnapshots } : {}),
    ...(Object.keys(itemTriage).length > 0 ? { itemTriage } : {})
  }
}

export function compactReply(text: string, maxLen = 140): string {
  const cleaned = (text || '')
    .replace(/```[\s\S]*?```/g, ' [代码段] ')
    .replace(/```[\s\S]*$/g, ' [代码段] ')
    .replace(/\[([^\]]+)\]\(<[^>\n]+>\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/<[^>]*\/[^>]*>/g, '')
    .replace(/[#>*_`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}...` : cleaned
}

const ENVELOPE_PREFIX_RE = /^[─—–━-]{2,}\s*From:/i
const ENVELOPE_SINGLE_LINE_RE = /^[─—–━-]{2,}\s*From:[^\r\n]*?[─—–━-]{2,}/i
const ENVELOPE_MULTI_LINE_RE = /^[─—–━-]{2,}\s*From:(?:[^\r\n]*\r?\n){1,3}[^\r\n]*?[─—–━-]{2,}/i
const DECORATIVE_RULE_LINE_RE = /^[─—–━=_*]{2,}$/
const ENVELOPE_META_LINE_RE =
  /^(?:From|To|ID|Message[- ]?ID|Thread|Thread[- ]?ID|Task|Task[- ]?ID|Dispatch|Dispatch[- ]?ID|Run|Run[- ]?ID|Outcome|Status|Type|Files[- ]?modified|Report[- ]?path)\s*:/i
const ENVELOPE_FOOTER_LINE_RE =
  /^(?:(?:Reply with|Respond with|Use)\s*:|orca\s+orchestration\b|\[?(?:End of message|Automated notification)\]?$)/i
const PURE_INTERNAL_STATUS_RE =
  /^(?:ok|okay|done|ack|acked|succeeded|failed|completed|finished|ping|pong|heartbeat|status|worker_done|merge_ready|handoff|no_reply|hi|hello|test|re)$/i
const INTERNAL_HANDLE_TOKEN_RE =
  /\b(?:(?:chat:)?orca_session_id:[a-f0-9-]+|structworker_[a-f0-9-]+|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+|run_[a-z0-9_-]+|task_[a-z0-9_-]+|ctx_[a-z0-9_-]+|msg_[a-z0-9_-]+|bot:[^\s()]+)\b/gi

function normalizeMailCandidate(text: string, maxLen: number, stripRePrefix = false): string {
  let candidate = (text || '').trim()
  if (!candidate) return ''
  if (stripRePrefix) {
    candidate = candidate.replace(/^(?:(?:Re|Fwd|Fw)\s*[:：]\s*)+/i, '').trim()
  }
  const cleaned = compactReply(candidate, maxLen)
  if (!cleaned) return ''
  const core = cleaned.replace(/^(?:(?:Re|Fwd|Fw)\s*[:：]\s*)+/i, '').trim()
  if (!core || PURE_INTERNAL_STATUS_RE.test(core)) return ''
  const withoutHandles = core
    .replace(INTERNAL_HANDLE_TOKEN_RE, '')
    .replace(/[\s()[\]{}<>:：,，.。;；!！?？\-_─—–━/|]+/g, '')
  if (!withoutHandles) return ''
  return cleaned
}

/**
 * Cleans user prompt text for the card's `问：` preview line.
 * Strips Orca inter-agent mail envelopes (`──── From: ... ────`, including `—`/`-` variants and multiline/truncated forms),
 * extracts meaningful body text (or readable `Subject:`), and returns `''` for pure internal mail notifications.
 */
export function cleanPromptPreview(prompt: string | null | undefined, maxLen = 100): string {
  const raw = stripLeadingSystemHints((prompt || '').trim())
  if (!raw) return ''
  if (!ENVELOPE_PREFIX_RE.test(raw)) {
    return compactReply(raw, maxLen)
  }

  let rest = raw
  let strippedAnyClosed = false
  for (let i = 0; i < 3 && ENVELOPE_PREFIX_RE.test(rest); i += 1) {
    const match = rest.match(ENVELOPE_SINGLE_LINE_RE) ?? rest.match(ENVELOPE_MULTI_LINE_RE)
    if (match) {
      strippedAnyClosed = true
      rest = rest.slice(match[0].length).trimStart()
      continue
    }
    // Truncated/unclosed envelope header: if single-line it is pure header noise; if multiline drop header line and inspect remaining lines.
    const nl = rest.indexOf('\n')
    if (nl < 0) return ''
    rest = rest.slice(nl + 1).trimStart()
    strippedAnyClosed = true
  }

  if (!strippedAnyClosed || !rest) return ''

  const lines = rest.split(/\r?\n/)
  let subjectCandidate = ''
  const bodyLines: string[] = []

  if (lines.length === 1) {
    const single = lines[0]
      .replace(/\s*[─—–━-]{2,}\s*$/, '')
      .replace(/\s*(?:Reply with|Respond with)\s*:\s*orca\s+orchestration[\s\S]*$/i, '')
      .replace(/\s+(?:ID|Message[- ]?ID|Thread|Task|Dispatch|Run|Outcome)\s*:\s*\S+/gi, '')
      .trim()
    const subjMatch = single.match(/^Subject\s*:\s*(.*)$/i)
    if (subjMatch) {
      subjectCandidate = subjMatch[1].trim()
    } else if (!ENVELOPE_META_LINE_RE.test(single) && !ENVELOPE_FOOTER_LINE_RE.test(single)) {
      bodyLines.push(single)
    }
  } else {
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (DECORATIVE_RULE_LINE_RE.test(trimmed)) continue
      const subjMatch = trimmed.match(/^Subject\s*:\s*(.*)$/i)
      if (subjMatch) {
        if (!subjectCandidate) subjectCandidate = subjMatch[1].trim()
        continue
      }
      if (ENVELOPE_META_LINE_RE.test(trimmed) || ENVELOPE_FOOTER_LINE_RE.test(trimmed)) continue
      bodyLines.push(trimmed)
    }
  }

  const bodyText = normalizeMailCandidate(bodyLines.join(' '), maxLen, false)
  if (bodyText) return bodyText
  return normalizeMailCandidate(subjectCandidate, maxLen, true)
}

/**
 * Cleans a user prompt for full expanded display: strips leading system hints and inter-agent mail envelopes,
 * but preserves natural line breaks and paragraphs up to `maxChars`.
 */
export function cleanFullPromptText(prompt: string | null | undefined, maxChars = 4000): string {
  const raw = stripLeadingSystemHints((prompt || '').trim())
  if (!raw) return ''
  let rest = raw
  if (ENVELOPE_PREFIX_RE.test(rest)) {
    let strippedAnyClosed = false
    for (let i = 0; i < 3 && ENVELOPE_PREFIX_RE.test(rest); i += 1) {
      const match = rest.match(ENVELOPE_SINGLE_LINE_RE) ?? rest.match(ENVELOPE_MULTI_LINE_RE)
      if (match) {
        strippedAnyClosed = true
        rest = rest.slice(match[0].length).trimStart()
        continue
      }
      const nl = rest.indexOf('\n')
      if (nl < 0) return ''
      rest = rest.slice(nl + 1).trimStart()
      strippedAnyClosed = true
    }
    if (!strippedAnyClosed || !rest) return ''
    const lines = rest.split(/\r?\n/)
    let subjectCandidate = ''
    const bodyLines: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] !== '') bodyLines.push('')
        continue
      }
      if (DECORATIVE_RULE_LINE_RE.test(trimmed)) continue
      const subjMatch = trimmed.match(/^Subject\s*:\s*(.*)$/i)
      if (subjMatch) {
        if (!subjectCandidate) subjectCandidate = subjMatch[1].trim()
        continue
      }
      if (ENVELOPE_META_LINE_RE.test(trimmed) || ENVELOPE_FOOTER_LINE_RE.test(trimmed)) continue
      bodyLines.push(trimmed)
    }
    const joined = bodyLines.join('\n').trim() || subjectCandidate.trim()
    if (!joined) return ''
    const core = joined.replace(/^(?:(?:Re|Fwd|Fw)\s*[:：]\s*)+/i, '').trim()
    if (!core || PURE_INTERNAL_STATUS_RE.test(core)) return ''
    rest = joined
  }
  const normalized = rest.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!normalized) return ''
  if (normalized.length > maxChars) {
    return `${normalized.slice(0, maxChars).trimEnd()}…`
  }
  return normalized
}

export const CARD_PROMPT_PREVIEW_MAX = 240
export const CARD_REPLY_PREVIEW_MAX = 220

function hasStructuredMultilineOverflow(raw: string | null | undefined): boolean {
  const s = (raw || '').trim()
  if (s.length < 40) return false
  return /```/.test(s) || /\n\s*\n/.test(s) || /^\s*(?:[-*•]|\d+[.、)])\s+/m.test(s)
}

function isTruncatedPreviewText(preview: string, raw?: string | null): boolean {
  if (!preview) return false
  if (preview.endsWith('...') || preview.endsWith('…')) return true
  if (raw && hasStructuredMultilineOverflow(raw)) return true
  return false
}

export function parseHiddenWorkspaces(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function isWorkspaceHidden(workspaceName: string, hiddenWorkspaces: readonly string[]): boolean {
  const target = workspaceName.trim().toLowerCase()
  if (!target) return false
  return hiddenWorkspaces.some((w) => w.trim().toLowerCase() === target)
}

/**
 * Strict level-triggered check for a genuinely NEW assistant reply beyond `cursor`.
 * NEVER resurrects on timestamp or prompt change alone when assistant reply text is unchanged or silent/NO_REPLY.
 */
export function hasGenuineNewReply(
  session: LiveSession,
  normReplyHash: string,
  rawReplyHash: string,
  cursor: AckCursor | null | undefined
): boolean {
  if (!normReplyHash) return false
  if (!cursor) return true
  if (cursor.replyHash && normReplyHash === cursor.replyHash) return false
  if (cursor.rawReplyHash && rawReplyHash && rawReplyHash === cursor.rawReplyHash) return false
  // Also guard if legacy raw hash was stored in `replyHash`.
  if (cursor.replyHash && rawReplyHash && rawReplyHash === cursor.replyHash) return false
  // If both timestamps exist, require turn time to strictly advance past the acknowledged turn.
  if (session.updatedAt > 0 && cursor.turnAt > 0 && session.updatedAt <= cursor.turnAt) {
    return false
  }
  return true
}

function hasReplyTextChanged(
  normReplyHash: string,
  baseReplyHash: string | null | undefined
): boolean {
  return (
    normReplyHash !== '' &&
    baseReplyHash !== null &&
    baseReplyHash !== undefined &&
    normReplyHash !== baseReplyHash
  )
}

export function computeSnoozeUntil(
  mode: SnoozeModeSetting,
  now: number
): { mode: 'until_new_reply' | 'until_time'; untilAt: number | null } {
  if (mode === '2h') {
    return { mode: 'until_time', untilAt: now + 2 * 60 * 60 * 1000 }
  }
  if (mode === 'tomorrow_9am') {
    const d = new Date(now)
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    return { mode: 'until_time', untilAt: d.getTime() }
  }
  return { mode: 'until_new_reply', untilAt: null }
}

function clearPendingFields(): Pick<
  StoredSessionRecord,
  | 'pendingReplyAt'
  | 'pendingBaseUpdatedAt'
  | 'pendingBaseReplyHash'
  | 'waitingForChildren'
  | 'waitingChildrenBaseUpdatedAt'
  | 'waitingChildrenBaseReplyHash'
  | 'childrenClearedAt'
> {
  return {
    pendingReplyAt: null,
    pendingBaseUpdatedAt: null,
    pendingBaseReplyHash: null,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null
  }
}

function compactOfflineDoneRecord(rec: StoredSessionRecord): StoredSessionRecord {
  const anchorCursor =
    rec.ackCursor ??
    ({
      replyHash: rec.completedReplyHash || rec.lastReplyHash || null,
      rawReplyHash: rec.completedReplyHash || rec.lastReplyHash || null,
      turnAt: Math.max(rec.completedTurnAt || 0, rec.lastUpdatedAt || 0),
      promptHash: null
    } satisfies AckCursor)
  return {
    id: rec.id,
    bucket: 'done',
    lastRawState: 'done',
    lastUpdatedAt: rec.lastUpdatedAt,
    lastReplyHash: anchorCursor.replyHash || rec.lastReplyHash || '',
    reviewSinceAt: null,
    completedAt: rec.completedAt ?? (rec.lastUpdatedAt > 0 ? rec.lastUpdatedAt : rec.lastSeenAt),
    ...(rec.archivedAt ? { archivedAt: rec.archivedAt } : {}),
    ...(rec.lastHumanPromptAt ? { lastHumanPromptAt: rec.lastHumanPromptAt } : {}),
    ackCursor: {
      replyHash: anchorCursor.replyHash,
      ...(anchorCursor.rawReplyHash ? { rawReplyHash: anchorCursor.rawReplyHash } : {}),
      turnAt: anchorCursor.turnAt
    },
    ...(rec.ackedInterruptionSig ? { ackedInterruptionSig: rec.ackedInterruptionSig } : {}),
    ...(rec.title ? { title: rec.title } : {}),
    compacted: true,
    lastSeenAt: rec.lastSeenAt
  }
}

function ackCursorEqual(a: AckCursor | null | undefined, b: AckCursor | null | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    (a.replyHash ?? null) === (b.replyHash ?? null) &&
    (a.rawReplyHash ?? null) === (b.rawReplyHash ?? null) &&
    (a.turnAt ?? 0) === (b.turnAt ?? 0) &&
    (a.promptHash ?? null) === (b.promptHash ?? null)
  )
}

function snoozeEqual(a: StoredSnooze | null | undefined, b: StoredSnooze | null | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.mode === b.mode &&
    a.snoozedAt === b.snoozedAt &&
    (a.untilAt ?? null) === (b.untilAt ?? null) &&
    (a.baselineReplyHash ?? null) === (b.baselineReplyHash ?? null) &&
    (a.baselineRawReplyHash ?? null) === (b.baselineRawReplyHash ?? null) &&
    a.baselineTurnAt === b.baselineTurnAt
  )
}

function activeTurnEqual(
  a: ActiveTurnMeta | null | undefined,
  b: ActiveTurnMeta | null | undefined,
  ignoreLiveTick: boolean
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  if (a.fingerprint !== b.fingerprint) return false
  if (a.completed !== b.completed) return false
  if (ignoreLiveTick) return true
  return (
    a.title === b.title &&
    (a.promptPreview ?? '') === (b.promptPreview ?? '') &&
    a.replyHash === b.replyHash &&
    a.replyPreview === b.replyPreview &&
    a.completedAt === b.completedAt
  )
}

function isRecordSemanticallyEqual(a: StoredSessionRecord, b: StoredSessionRecord): boolean {
  const bothWorking = a.bucket === 'working' && b.bucket === 'working'
  return (
    a.id === b.id &&
    a.bucket === b.bucket &&
    a.lastRawState === b.lastRawState &&
    (bothWorking || a.lastUpdatedAt === b.lastUpdatedAt) &&
    (bothWorking || a.lastReplyHash === b.lastReplyHash) &&
    (a.workingSinceAt ?? null) === (b.workingSinceAt ?? null) &&
    (a.reviewSinceAt ?? null) === (b.reviewSinceAt ?? null) &&
    (a.completedAt ?? null) === (b.completedAt ?? null) &&
    (a.archivedAt ?? null) === (b.archivedAt ?? null) &&
    ackCursorEqual(a.ackCursor, b.ackCursor) &&
    (a.ackedInterruptionSig ?? null) === (b.ackedInterruptionSig ?? null) &&
    snoozeEqual(a.snooze, b.snooze) &&
    (a.pendingReplyAt ?? null) === (b.pendingReplyAt ?? null) &&
    (a.pendingBaseUpdatedAt ?? null) === (b.pendingBaseUpdatedAt ?? null) &&
    (a.pendingBaseReplyHash ?? null) === (b.pendingBaseReplyHash ?? null) &&
    Boolean(a.waitingForChildren) === Boolean(b.waitingForChildren) &&
    (bothWorking || (a.waitingChildrenBaseUpdatedAt ?? null) === (b.waitingChildrenBaseUpdatedAt ?? null)) &&
    (bothWorking || (a.waitingChildrenBaseReplyHash ?? null) === (b.waitingChildrenBaseReplyHash ?? null)) &&
    (a.childrenClearedAt ?? null) === (b.childrenClearedAt ?? null) &&
    (a.lastPromptHash ?? null) === (b.lastPromptHash ?? null) &&
    (a.lastHumanPromptAt ?? null) === (b.lastHumanPromptAt ?? null) &&
    Boolean(a.pendingHumanTurn) === Boolean(b.pendingHumanTurn) &&
    (a.agentDelegatedPromptHash ?? null) === (b.agentDelegatedPromptHash ?? null) &&
    (a.manualReopenAt ?? null) === (b.manualReopenAt ?? null) &&
    (a.title ?? '') === (b.title ?? '') &&
    activeTurnEqual(a.activeTurn, b.activeTurn, bothWorking) &&
    Boolean(a.compacted) === Boolean(b.compacted)
  )
}

const GENERIC_TURN_TITLE_RE =
  /^(?:主聊天|Home|Home Chat|未命名对话|未分组工作区|(?:claude|codex|antigravity|opencode|cursor|qoder|qoder-cn|qodercli|qoderclicn|omp|dsh|pi|kimi|kiro|grok|minimax-code|hermes)(?:\s+[0-9a-f]{4,})?)$/i

function isGenericTurnTitle(title: string | null | undefined, botName?: string): boolean {
  const t = (title || '').trim()
  if (!t || GENERIC_TURN_TITLE_RE.test(t)) return true
  if (botName && t.toLowerCase() === botName.trim().toLowerCase()) return true
  return false
}

function isSubstantiveTurnReply(text: string | null | undefined): boolean {
  if (isSilentReply(text)) return false
  return extractSemanticText(text || '').length >= MIN_SNAPSHOT_REPLY_CHARS
}

function deriveTitleFromPrompt(prompt: string | null | undefined): string {
  const cleaned = extractSemanticText(cleanPromptPreview(prompt, 120) || prompt || '')
    .replace(/^[，,。.！!？?：:、\-\s]+/, '')
    .replace(/[，,。.！!？?：:、\-\s]+$/, '')
    .trim()
  if (!cleaned) return ''
  const firstClause = cleaned.split(/[。！？?!\n]/)[0]?.trim() || cleaned
  const chars = Array.from(firstClause)
  return chars.length <= SNAPSHOT_TITLE_MAX_CHARS
    ? firstClause
    : `${chars.slice(0, SNAPSHOT_TITLE_MAX_CHARS - 1).join('')}…`
}

function deriveTurnSnapshotTitle(
  prevTurn: ActiveTurnMeta,
  botName: string | undefined,
  existingTitles: ReadonlySet<string>
): string {
  const candidate = stripLegacyStampPrefix(prevTurn.title).trim() || prevTurn.title.trim()
  if (candidate && !isGenericTurnTitle(candidate, botName) && !existingTitles.has(candidate)) {
    return candidate
  }
  const fromPrompt = deriveTitleFromPrompt(prevTurn.promptPreview)
  if (fromPrompt && Array.from(fromPrompt).length >= 4) {
    return fromPrompt
  }
  return candidate || '历史回合'
}

function pruneTurnSnapshots(
  snapshots: Record<string, CompletedTurnSnapshot>,
  nowMs: number
): { snapshots: Record<string, CompletedTurnSnapshot>; pruned: boolean } {
  const entries = Object.values(snapshots)
  if (entries.length === 0) return { snapshots: {}, pruned: false }

  const fresh = entries.filter((s) => s.completedAt > 0 && nowMs - s.completedAt <= TURN_SNAPSHOT_TTL_MS)
  fresh.sort((a, b) => b.completedAt - a.completedAt || a.id.localeCompare(b.id))

  const perSessionCount = new Map<string, number>()
  const kept: CompletedTurnSnapshot[] = []
  for (const snap of fresh) {
    const sk = bareId(snap.sessionId)
    const count = perSessionCount.get(sk) ?? 0
    if (count >= MAX_TURN_SNAPSHOTS_PER_SESSION) continue
    perSessionCount.set(sk, count + 1)
    kept.push(snap)
    if (kept.length >= MAX_TURN_SNAPSHOTS) break
  }

  const out: Record<string, CompletedTurnSnapshot> = {}
  for (const snap of kept) out[snap.id] = snap
  const pruned = kept.length !== entries.length
  return { snapshots: out, pruned }
}

export interface NonOwnerTurnCleanupHints {
  /** Session IDs whose turns were exclusively triggered by Orca automations. */
  automationSessionIds?: Iterable<string>
  /** Raw non-owner prompts per session ID (bare or prefixed) for matching legacy stripped-envelope snapshots/activeTurns. */
  nonOwnerPromptsBySession?: Record<string, readonly string[]>
}

export interface PurgeNonOwnerSnapshotsResult {
  store: PersistedReviewStore
  removedSnapshots: CompletedTurnSnapshot[]
  clearedActiveTurnCount: number
  changed: boolean
}

function legacyTurnFingerprintFromPrompt(rawPrompt: string): string | null {
  const cleanPrompt = stripMailEnvelopeHeader(rawPrompt || '')
  if (!cleanPrompt) return null
  const keyText = cleanPrompt.slice(0, 180).toLowerCase()
  let h = 0x811c9dc5
  for (let i = 0; i < keyText.length; i += 1) {
    h ^= keyText.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `p:${keyText.length}:${(h >>> 0).toString(36)}`
}

function buildLegacyNonOwnerPromptMatcher(
  prompts: readonly string[] | undefined
): { fingerprints: Set<string>; previewPrefixes: string[] } | null {
  if (!prompts || prompts.length === 0) return null
  const fingerprints = new Set<string>()
  const previewPrefixes: string[] = []
  const addVariant = (text: string): void => {
    const t = text.trim()
    if (!t) return
    const fp = legacyTurnFingerprintFromPrompt(t)
    if (fp) fingerprints.add(fp)
    const preview = cleanPromptPreview(t, 100).toLowerCase()
    if (preview.length >= 12) {
      previewPrefixes.push(preview.slice(0, 48))
    }
    const strippedHeader = stripMailEnvelopeHeader(t)
      .replace(/^Subject\s*:\s*/i, '')
      .trim()
      .toLowerCase()
    if (strippedHeader.length >= 12) {
      previewPrefixes.push(strippedHeader.slice(0, 48))
    }
  }
  for (const raw of prompts) {
    addVariant(raw)
    const collapsed = raw.replace(/\s+/g, ' ').trim()
    if (collapsed !== raw) addVariant(collapsed)
    const stripped = stripLeadingSystemHints(raw)
    if (stripped && stripped !== raw) {
      addVariant(stripped)
      const strippedCollapsed = stripped.replace(/\s+/g, ' ').trim()
      if (strippedCollapsed !== stripped) addVariant(strippedCollapsed)
    }
  }
  return fingerprints.size > 0 || previewPrefixes.length > 0 ? { fingerprints, previewPrefixes } : null
}

function matchesLegacyNonOwnerPrompt(
  fingerprint: string | undefined,
  promptPreview: string | undefined,
  matcher: { fingerprints: Set<string>; previewPrefixes: string[] } | null
): boolean {
  if (!matcher) return false
  if (fingerprint && matcher.fingerprints.has(fingerprint)) return true
  const normPreview = (promptPreview || '').trim().toLowerCase()
  if (normPreview.length >= 12) {
    for (const prefix of matcher.previewPrefixes) {
      if (normPreview.startsWith(prefix) || prefix.startsWith(normPreview.slice(0, 48))) {
        return true
      }
    }
  }
  return false
}

export function isNonOwnerTurnSnapshot(
  snap: Pick<CompletedTurnSnapshot, 'sessionId' | 'turnFingerprint' | 'title' | 'promptPreview'>,
  automationBareIds?: ReadonlySet<string>,
  legacyPromptMatcher?: { fingerprints: Set<string>; previewPrefixes: string[] } | null
): boolean {
  if (automationBareIds && automationBareIds.has(bareId(snap.sessionId))) return true
  if (isNonOwnerPersistedTurnText(snap.promptPreview)) return true
  if (isNonOwnerPersistedTurnText(snap.title)) return true
  if (matchesLegacyNonOwnerPrompt(snap.turnFingerprint, snap.promptPreview, legacyPromptMatcher ?? null)) {
    return true
  }
  return false
}

/**
 * One-time startup purge removing historical `CompletedTurnSnapshot` cards and polluted `activeTurn` records
 * created from non-owner system/Worker/Item/Plugin/automation turns, while leaving genuine owner snapshots untouched.
 */
export function purgeNonOwnerTurnSnapshots(
  prevInput: PersistedReviewStoreInput,
  hints?: NonOwnerTurnCleanupHints
): PurgeNonOwnerSnapshotsResult {
  const prev = normalizeStore(prevInput)
  const automationBareIds = new Set<string>()
  if (hints?.automationSessionIds) {
    for (const sid of hints.automationSessionIds) {
      const b = bareId(sid)
      if (b) automationBareIds.add(b)
    }
  }
  const matcherByBare = new Map<string, { fingerprints: Set<string>; previewPrefixes: string[] } | null>()
  const getMatcher = (sessionId: string) => {
    const b = bareId(sessionId)
    if (!b || !hints?.nonOwnerPromptsBySession) return null
    if (!matcherByBare.has(b)) {
      const rawList = hints.nonOwnerPromptsBySession[b] ?? hints.nonOwnerPromptsBySession[sessionId]
      matcherByBare.set(b, buildLegacyNonOwnerPromptMatcher(rawList))
    }
    return matcherByBare.get(b) ?? null
  }

  const nextSnapshots: Record<string, CompletedTurnSnapshot> = {}
  const removedSnapshots: CompletedTurnSnapshot[] = []
  for (const [id, snap] of Object.entries(prev.turnSnapshots ?? {})) {
    if (isNonOwnerTurnSnapshot(snap, automationBareIds, getMatcher(snap.sessionId))) {
      removedSnapshots.push(snap)
    } else {
      nextSnapshots[id] = snap
    }
  }

  const nextRecords: Record<string, StoredSessionRecord> = {}
  let clearedActiveTurnCount = 0
  for (const [id, rec] of Object.entries(prev.records)) {
    const at = rec.activeTurn
    if (
      at &&
      isNonOwnerTurnSnapshot(
        { sessionId: id, turnFingerprint: at.fingerprint, title: at.title, promptPreview: at.promptPreview },
        automationBareIds,
        getMatcher(id)
      )
    ) {
      const { activeTurn: _drop, ...rest } = rec
      nextRecords[id] = rest
      clearedActiveTurnCount += 1
    } else {
      nextRecords[id] = rec
    }
  }

  const changed =
    removedSnapshots.length > 0 || clearedActiveTurnCount > 0 || !prev.nonOwnerTurnSnapshotsCleanedV1
  const store: PersistedReviewStore = {
    version: 2,
    bootstrapped: prev.bootstrapped,
    ...(prev.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
    nonOwnerTurnSnapshotsCleanedV1: true,
    records: nextRecords,
    ...(Object.keys(nextSnapshots).length > 0 ? { turnSnapshots: nextSnapshots } : {}),
    ...(prev.itemTriage && Object.keys(prev.itemTriage).length > 0 ? { itemTriage: prev.itemTriage } : {})
  }
  return { store, removedSnapshots, clearedActiveTurnCount, changed }
}

function updateActiveTurnAndCaptureSnapshot(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  normHash: string,
  nextTurnSnapshots: Record<string, CompletedTurnSnapshot>,
  now: number
): { activeTurn: ActiveTurnMeta | null; snapshotAdded: boolean } {
  // Never create multi-turn snapshots for offline backfilled Bot chats or subordinate dispatched workers.
  const isSubordinate =
    !s.isBotChat && Boolean(s.hasLiveParent || s.isDispatchedWorkerPrompt || s.isSupervisedWorker)
  if (s.isBackfilledBotChat || isSubordinate) {
    return { activeTurn: old?.activeTurn ?? null, snapshotAdded: false }
  }

  const nonOwnerMeta = {
    isAutomationRun: s.isAutomationRun,
    promptMailType: s.promptMailType,
    isDispatchedWorkerPrompt: s.isDispatchedWorkerPrompt,
    isSupervisedWorker: s.isSupervisedWorker
  }
  // Never track or snapshot non-owner turns (Worker/Item/Plugin mail, pure [Orca: ...] system hints, automation runs).
  if (isNonOwnerTurnPrompt(s.prompt, nonOwnerMeta)) {
    return {
      activeTurn: s.isAutomationRun ? null : (old?.activeTurn ?? null),
      snapshotAdded: false
    }
  }

  const ownerPrompt = extractOwnerPromptText(s.prompt, nonOwnerMeta)
  const prevTurn = old?.activeTurn ?? null
  const fp = computeHomeChatTurnFingerprint({
    prompt: ownerPrompt,
    lastAssistantMessage: s.lastAssistantMessage,
    existingFingerprint: prevTurn?.fingerprint,
    ...nonOwnerMeta
  })
  if (!fp) {
    return { activeTurn: prevTurn, snapshotAdded: false }
  }

  let snapshotAdded = false
  const switchedToNewSubstantiveTurn = Boolean(prevTurn && fp !== prevTurn.fingerprint)

  if (
    switchedToNewSubstantiveTurn &&
    prevTurn &&
    prevTurn.completed &&
    prevTurn.replyHash &&
    isSubstantiveTurnReply(prevTurn.replyPreview) &&
    !isNonOwnerPersistedTurnText(prevTurn.promptPreview) &&
    !isNonOwnerPersistedTurnText(prevTurn.title) &&
    !(old?.agentDelegatedPromptHash && !old?.pendingHumanTurn && !s.isBotChat)
  ) {
    const existingTitles = new Set<string>()
    const targetBare = bareId(s.id)
    for (const existing of Object.values(nextTurnSnapshots)) {
      if (bareId(existing.sessionId) === targetBare && existing.title) {
        existingTitles.add(existing.title)
      }
    }
    const snapId = makeTurnSnapshotId(s.id, prevTurn.fingerprint)
    const existingSnap = nextTurnSnapshots[snapId]
    const snapTitle = deriveTurnSnapshotTitle(prevTurn, s.botName, existingTitles)
    const snap: CompletedTurnSnapshot = {
      id: snapId,
      sessionId: s.id,
      turnFingerprint: prevTurn.fingerprint,
      title: snapTitle,
      ...(prevTurn.promptPreview ? { promptPreview: prevTurn.promptPreview } : {}),
      replyPreview: prevTurn.replyPreview,
      replyHash: prevTurn.replyHash,
      completedAt: prevTurn.completedAt > 0 ? prevTurn.completedAt : (old?.completedAt ?? old?.lastUpdatedAt ?? now),
      workspace: s.workspace || s.botName || '未分组工作区',
      repo: s.repo || (s.isBotChat ? 'Bots' : ''),
      worktreeId: s.worktreeId || (s.botName ? `bot:${s.botName}` : ''),
      agent: s.agent || 'agent',
      ...(s.isBotChat ? { isBotChat: true } : {}),
      ...(s.botName ? { botName: s.botName } : {}),
      ...(existingSnap?.archivedAt ? { archivedAt: existingSnap.archivedAt } : {})
    }
    if (
      !existingSnap ||
      existingSnap.replyHash !== snap.replyHash ||
      existingSnap.title !== snap.title ||
      existingSnap.completedAt !== snap.completedAt
    ) {
      nextTurnSnapshots[snapId] = snap
      snapshotAdded = true
    }
  }

  const isDoneWithReply =
    s.rawState === 'done' &&
    (s.activeChildCount ?? 0) === 0 &&
    Boolean(normHash) &&
    isSubstantiveTurnReply(s.lastAssistantMessage)
  const cleanSessionTitle = stripLegacyStampPrefix(s.title).trim() || (s.title || '').trim()
  const rawPromptPreview = cleanPromptPreview(ownerPrompt, CARD_PROMPT_PREVIEW_MAX) || undefined
  const isPromptSubstantive = Boolean(ownerPrompt && !isVagueOpeningMessage(ownerPrompt))

  if (!switchedToNewSubstantiveTurn && prevTurn) {
    let nextTitle = prevTurn.title
    const prevStoredNative = (stripLegacyStampPrefix(old?.title || '').trim() || (old?.title || '').trim())
    const nativeRenamedInSameTurn = Boolean(
      !s.isHomeChat &&
        prevStoredNative &&
        cleanSessionTitle &&
        cleanSessionTitle !== prevStoredNative &&
        !isGenericTurnTitle(cleanSessionTitle, s.botName)
    )
    if (s.isHomeChat && cleanSessionTitle && !isGenericTurnTitle(cleanSessionTitle, s.botName)) {
      nextTitle = cleanSessionTitle
    } else if (nativeRenamedInSameTurn) {
      nextTitle = cleanSessionTitle
    } else if (!nextTitle && cleanSessionTitle && !isGenericTurnTitle(cleanSessionTitle, s.botName)) {
      nextTitle = cleanSessionTitle
    } else if (!nextTitle && isPromptSubstantive) {
      nextTitle = deriveTitleFromPrompt(rawPromptPreview)
    }
    const nextPromptPreview = prevTurn.promptPreview || (isPromptSubstantive ? rawPromptPreview : undefined)
    const activeTurn: ActiveTurnMeta = {
      fingerprint: fp,
      title: nextTitle,
      ...(nextPromptPreview ? { promptPreview: nextPromptPreview } : {}),
      replyHash: isDoneWithReply ? normHash : prevTurn.replyHash,
      replyPreview: isDoneWithReply ? compactReply(s.lastAssistantMessage, CARD_REPLY_PREVIEW_MAX) : prevTurn.replyPreview,
      completedAt: isDoneWithReply ? (s.updatedAt > 0 ? s.updatedAt : now) : prevTurn.completedAt,
      completed: isDoneWithReply ? true : prevTurn.completed
    }
    return { activeTurn, snapshotAdded }
  }

  // Starting a brand-new substantive turn (or recording the first substantive turn on this session).
  let nextTitle = ''
  if (s.isHomeChat) {
    nextTitle =
      cleanSessionTitle && !isGenericTurnTitle(cleanSessionTitle, s.botName)
        ? cleanSessionTitle
        : isPromptSubstantive
          ? deriveTitleFromPrompt(rawPromptPreview)
          : ''
  } else if (!prevTurn) {
    nextTitle =
      cleanSessionTitle && !isGenericTurnTitle(cleanSessionTitle, s.botName)
        ? cleanSessionTitle
        : isPromptSubstantive
          ? deriveTitleFromPrompt(rawPromptPreview)
          : cleanSessionTitle
  } else {
    nextTitle =
      (isPromptSubstantive ? deriveTitleFromPrompt(rawPromptPreview) : '') ||
      (cleanSessionTitle && !isGenericTurnTitle(cleanSessionTitle, s.botName) ? cleanSessionTitle : '')
  }

  const activeTurn: ActiveTurnMeta = {
    fingerprint: fp,
    title: nextTitle,
    ...(isPromptSubstantive && rawPromptPreview ? { promptPreview: rawPromptPreview } : {}),
    replyHash: isDoneWithReply ? normHash : '',
    replyPreview: isDoneWithReply ? compactReply(s.lastAssistantMessage, CARD_REPLY_PREVIEW_MAX) : '',
    completedAt: isDoneWithReply ? (s.updatedAt > 0 ? s.updatedAt : now) : 0,
    completed: isDoneWithReply
  }
  return { activeTurn, snapshotAdded }
}

function isManagedSubordinateWorker(s: LiveSession): boolean {
  return !s.isBotChat && Boolean(s.hasLiveParent || s.isSupervisedWorker || s.isDispatchedWorkerPrompt)
}

function computeHumanTurnTracking(
  s: LiveSession,
  old: StoredSessionRecord | undefined,
  now: number
): {
  promptHash: string | null
  humanPromptAt: number | null
  pendingHumanTurn: boolean
  agentDelegatedPromptHash: string | null
  manualReopenAt: number | null
  promptChanged: boolean
} {
  const promptText = (s.prompt || '').trim()
  const promptHash = promptText ? hashText(promptText) : (old?.lastPromptHash ?? null)
  const promptChanged = Boolean(old?.lastPromptHash && promptHash && old.lastPromptHash !== promptHash)
  const isMailPrompt = Boolean(s.promptMailType)
  const isWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt)
  const isOpenDispatchedWorker = !s.isBotChat && Boolean(s.openDispatchId)
  const persistedDelegatedPrompt = Boolean(
    !promptChanged && old?.agentDelegatedPromptHash && promptHash && old.agentDelegatedPromptHash === promptHash
  )
  const isAgentDelegatedPrompt = Boolean(s.isAgentLaunchedDelegation) || persistedDelegatedPrompt
  let humanPromptAt = old?.lastHumanPromptAt ?? null
  let pendingHumanTurn = Boolean(old?.pendingHumanTurn && humanPromptAt !== null)
  const manualReopenAt = old?.manualReopenAt ?? null

  if (isAgentDelegatedPrompt && !promptChanged && !manualReopenAt) {
    pendingHumanTurn = false
    humanPromptAt = null
  }
  if ((isWorkerPrompt || isOpenDispatchedWorker) && !manualReopenAt) {
    pendingHumanTurn = false
    humanPromptAt = null
  }

  if (promptText && !isMailPrompt && !isWorkerPrompt && !isAgentDelegatedPrompt && !isOpenDispatchedWorker) {
    const repeatFastTurn =
      Boolean(old) &&
      old!.lastRawState === 'done' &&
      s.rawState === 'done' &&
      s.updatedAt - (old?.lastUpdatedAt ?? 0) > TIMESTAMP_JITTER_MS &&
      !isSilentReply(s.lastAssistantMessage)
    if (s.rawState === 'working') {
      const started = s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : now
      if (humanPromptAt === null || started > humanPromptAt || promptChanged) {
        humanPromptAt = started
      }
      pendingHumanTurn = true
    } else if (promptChanged || repeatFastTurn) {
      const turnTs = s.updatedAt > 0 ? s.updatedAt : now
      if (humanPromptAt === null || turnTs > humanPromptAt) {
        humanPromptAt = turnTs
      }
      pendingHumanTurn = true
    }
  }
  return {
    promptHash,
    humanPromptAt,
    pendingHumanTurn,
    agentDelegatedPromptHash: isAgentDelegatedPrompt ? promptHash : null,
    manualReopenAt,
    promptChanged
  }
}

/**
 * Determines whether a finished (`done`) turn is owned by another live Bot/coordinator
 * (so the Bot/coordinator reviews it rather than pushing a duplicate card to the user's review queue).
 */
export function isAgentReviewedTurn(
  s: LiveSession,
  lastHumanPromptAt: number | null,
  pendingHumanTurn = false,
  manualReopenAt: number | null = null,
  persistedAgentDelegatedPrompt = false
): boolean {
  const outReplyAt = s.lastOutgoingAgentReplyAt ?? 0
  const inDelegAt = s.lastIncomingDelegationAt ?? 0
  const humanAt = lastHumanPromptAt ?? 0
  const isActualBot = Boolean(s.isBotChat ?? s.botName)

  if (manualReopenAt && manualReopenAt >= Math.max(s.updatedAt, outReplyAt, inDelegAt)) {
    return false
  }

  const sentReplyThisTurn =
    outReplyAt > 0 &&
    (humanAt > 0
      ? outReplyAt >= humanAt
      : s.updatedAt > 0
        ? s.updatedAt >= outReplyAt - 5_000 && s.updatedAt - outReplyAt <= COLD_AGENT_REPLY_WINDOW_MS
        : false)

  const hasInterleavedDelegation = humanAt > 0 && inDelegAt > humanAt
  if (pendingHumanTurn && humanAt > 0) {
    if (!isActualBot && sentReplyThisTurn && !hasInterleavedDelegation) {
      return true
    }
    return false
  }

  if (
    s.hasLiveParent ||
    s.isSupervisedWorker ||
    s.isAgentLaunchedDelegation ||
    persistedAgentDelegatedPrompt ||
    s.promptMailFromRunId ||
    s.isDispatchedWorkerPrompt
  ) {
    return true
  }

  if (isActualBot) {
    return Boolean(s.lastOutgoingAgentReplyToIsBot && sentReplyThisTurn)
  }

  if (sentReplyThisTurn) return true

  const mailType = (s.promptMailType || '').toLowerCase()
  if (mailType) {
    if (mailType === 'question' || mailType === 'handoff' || mailType === 'directive' || mailType === 'dispatch') {
      if (humanAt <= Math.max(inDelegAt, outReplyAt, s.updatedAt)) {
        return true
      }
    }
    const latestUpstreamAt = Math.max(inDelegAt, outReplyAt)
    if (latestUpstreamAt > 0 && latestUpstreamAt >= humanAt) {
      return true
    }
  }

  return false
}

export interface ReconcileOptions {
  now: number
  seedExistingDoneOnFirstRun: boolean
  /** Optional active Needs-you items so sessions blocked on owner decisions are never suppressed by external waiting. */
  activeNeedsYouItems?: readonly NeedsYouItem[]
}

export interface ReconcileResult {
  store: PersistedReviewStore
  newlyInReview: LiveSession[]
  /** True ONLY when semantic state changed (ignores routine lastSeenAt heartbeats < 12h). */
  dirty: boolean
}

function shouldRestoreSnoozeOrDone(
  s: LiveSession,
  old: StoredSessionRecord,
  normHash: string,
  rawHash: string,
  now: number
): 'snoozed' | 'done' | null {
  // Check manual reopen overriding ackCursor.
  const ackTurn = old.ackCursor?.turnAt ?? 0
  const hasNewerManualReopen = Boolean(old.manualReopenAt && old.manualReopenAt > ackTurn)

  // If a valid snooze was carried across a transient working flicker and neither timed out nor received a new reply:
  if (old.snooze) {
    const snoozeExpired =
      old.snooze.mode === 'until_time' && old.snooze.untilAt != null && now >= old.snooze.untilAt
    const snoozeCursor: AckCursor = {
      replyHash: old.snooze.baselineReplyHash,
      rawReplyHash: old.snooze.baselineRawReplyHash ?? null,
      turnAt: old.snooze.baselineTurnAt
    }
    const gotNewSinceSnooze = hasGenuineNewReply(s, normHash, rawHash, snoozeCursor)
    if (!snoozeExpired && !gotNewSinceSnooze) {
      return 'snoozed'
    }
    return null
  }

  // Monotonic ackCursor invariant: if an acknowledged cursor exists and no genuinely new reply arrived,
  // converge strictly back to `done` (prevents working flickers, 45s child timeout, and NO_REPLY resurrection).
  if (old.ackCursor && !hasNewerManualReopen && !hasGenuineNewReply(s, normHash, rawHash, old.ackCursor)) {
    return 'done'
  }

  return null
}

/**
 * Computes transitive active descendant bare IDs for every session in `sessions` using both
 * `parentSessionId` and `activeChildSessionIds` edges, with full cycle protection.
 * Guarantees that even multi-level chains (`A (done) -> B (done) -> C (working)`) keep
 * every ancestor in `working` (`waitingForChildren`) until all descendants finish.
 */
export function computeActiveDescendantsByBareId(
  sessions: readonly LiveSession[]
): Map<string, Set<string>> {
  const validSessions: LiveSession[] = []
  const sessionByBareId = new Map<string, LiveSession>()
  for (const s of sessions) {
    if (!s?.id || isTidyUpBotChat(s)) continue
    const b = bareId(s.id)
    if (!b || sessionByBareId.has(b)) continue
    sessionByBareId.set(b, s)
    validSessions.push(s)
  }

  const parentsByChild = new Map<string, Set<string>>()
  const linkParent = (childBare: string, parentBare: string): void => {
    if (!childBare || !parentBare || childBare === parentBare) return
    if (!sessionByBareId.has(childBare) || !sessionByBareId.has(parentBare)) return
    let set = parentsByChild.get(childBare)
    if (!set) {
      set = new Set<string>()
      parentsByChild.set(childBare, set)
    }
    set.add(parentBare)
  }

  for (const s of validSessions) {
    const sb = bareId(s.id)
    if (s.parentSessionId) {
      linkParent(sb, bareId(s.parentSessionId))
    }
    for (const cid of s.activeChildSessionIds ?? []) {
      const cb = bareId(cid)
      if (cb) linkParent(cb, sb)
    }
  }

  const descendantsByBare = new Map<string, Set<string>>()
  for (const s of validSessions) {
    const sb = bareId(s.id)
    const isDirectlyActive =
      s.rawState === 'working' ||
      s.rawState === 'blocked' ||
      s.rawState === 'waiting' ||
      (s.activeChildCount ?? 0) > 0 ||
      Boolean(s.waitingForExternal)
    if (!isDirectlyActive) continue

    const visited = new Set<string>([sb])
    const queue = [...(parentsByChild.get(sb) ?? [])]
    while (queue.length > 0) {
      const anc = queue.shift()!
      if (visited.has(anc)) continue
      visited.add(anc)
      let desc = descendantsByBare.get(anc)
      if (!desc) {
        desc = new Set<string>()
        descendantsByBare.set(anc, desc)
      }
      desc.add(sb)
      for (const nextParent of parentsByChild.get(anc) ?? []) {
        if (!visited.has(nextParent)) queue.push(nextParent)
      }
    }
  }

  return descendantsByBare
}

export function reconcileSessions(
  prevInput: PersistedReviewStoreInput,
  sessions: readonly LiveSession[],
  options: ReconcileOptions
): ReconcileResult {
  const purgedRawTidyUp = hasRawTidyUpRecords(prevInput)
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = {}
  const nextTurnSnapshots: Record<string, CompletedTurnSnapshot> = { ...(prev.turnSnapshots ?? {}) }
  const liveIds = new Set<string>()
  const newlyInReview: LiveSession[] = []
  const isFirstRun = !prev.bootstrapped
  let dirty = purgedRawTidyUp
  const activeDescendantsByBare = computeActiveDescendantsByBareId(sessions)
  const activeNeedsYouChatBareIds = new Set<string>()
  if (options.activeNeedsYouItems && options.activeNeedsYouItems.length > 0) {
    const sessionByBare = new Map<string, LiveSession>()
    for (const s of sessions) {
      if (!s?.id || isTidyUpBotChat(s)) continue
      const b = bareId(s.id)
      if (b && !sessionByBare.has(b)) sessionByBare.set(b, s)
    }
    for (const item of options.activeNeedsYouItems) {
      if (!item?.id) continue
      const triage = prev.itemTriage?.[item.id]
      if (triage && item.version <= triage.ackedVersion) continue
      const linked = findLinkedSessionForNeedsYouItem(item, sessions, sessionByBare)
      const linkedBare = bareId(linked?.id) || bareId(item.chatId)
      if (linkedBare) activeNeedsYouChatBareIds.add(linkedBare)
    }
  }

  for (const s of sessions) {
    if (isTidyUpBotChat(s)) continue
    liveIds.add(s.id)
    const old = prev.records[s.id]
    const normHash = normalizeReplyHash(s.lastAssistantMessage)
    const rawHash = isSilentReply(s.lastAssistantMessage) ? '' : hashText(s.lastAssistantMessage)
    const activeChildren = Math.max(
      s.activeChildCount ?? 0,
      activeDescendantsByBare.get(bareId(s.id))?.size ?? 0
    )
    const { activeTurn, snapshotAdded } = updateActiveTurnAndCaptureSnapshot(
      s,
      old,
      normHash,
      nextTurnSnapshots,
      options.now
    )
    if (snapshotAdded) dirty = true
    const turnMeta = activeTurn ? { activeTurn } : {}
    const { promptHash, humanPromptAt, pendingHumanTurn, agentDelegatedPromptHash, manualReopenAt, promptChanged } =
      computeHumanTurnTracking(s, old, options.now)
    const promptMeta = {
      lastPromptHash: promptHash,
      lastHumanPromptAt: humanPromptAt,
      pendingHumanTurn,
      agentDelegatedPromptHash,
      manualReopenAt
    }
    const preservedCursor = old?.ackCursor ? { ...old.ackCursor } : null
    const preservedAckedInterruptionSig = old?.ackedInterruptionSig ?? null
    const curInterruptionSig = interruptionSignature(s)
    const hasUnackedInterruption = Boolean(
      curInterruptionSig && !isSameAckedInterruption(preservedAckedInterruptionSig, curInterruptionSig)
    )
    const preservedArchivedAt = old?.archivedAt ?? null
    const baseTitle = (s.title || '').trim() || old?.title
    let record: StoredSessionRecord

    // Rule A: Blocked / waiting ALWAYS needs human decision immediately (clears snooze & archive, preserves ackCursor).
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      const enteredReview = !old || old.bucket !== 'review'
      record = {
        id: s.id,
        bucket: 'review',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: null,
        reviewSinceAt: old?.bucket === 'review' ? (old.reviewSinceAt ?? options.now) : options.now,
        completedAt: null,
        archivedAt: null,
        ackCursor: preservedCursor,
        ackedInterruptionSig: preservedAckedInterruptionSig,
        snooze: null,
        completedTurnAt: preservedCursor?.turnAt ?? null,
        completedReplyHash: preservedCursor?.replyHash ?? null,
        ...clearPendingFields(),
        ...promptMeta,
        ...(baseTitle ? { title: baseTitle } : {}),
        ...turnMeta,
        lastSeenAt: options.now
      }
      if (enteredReview && !isFirstRun) newlyInReview.push(s)
      if (old && isRecordSemanticallyEqual(old, record)) {
        if (options.now - old.lastSeenAt < HEARTBEAT_PERSIST_INTERVAL_MS) {
          record.lastSeenAt = old.lastSeenAt
        } else {
          dirty = true
        }
      } else {
        dirty = true
      }
      nextRecords[s.id] = record
      continue
    }

    // Rule B: Actively running OR still waiting on live children / cross-Bot external wait -> ALWAYS `working`
    // High-priority blocking protection: an active (non-triaged) Needs-you decision item on this session
    // overrides external waiting so owner decision cards are never suppressed into `working`.
    // CRITICAL: NEVER clear `ackCursor` or `snooze` during transient working states!
    const hasBlockingNeedsYou = activeNeedsYouChatBareIds.has(bareId(s.id))
    const waitingOnExternal = Boolean(s.waitingForExternal) && !hasBlockingNeedsYou
    if (s.rawState === 'working' || activeChildren > 0 || waitingOnExternal) {
      const waitingOnly = s.rawState !== 'working' && (activeChildren > 0 || waitingOnExternal)
      const hasNewHumanInput =
        s.rawState === 'working' &&
        Boolean((s.prompt || '').trim()) &&
        !s.promptMailType &&
        !s.isDispatchedWorkerPrompt &&
        !agentDelegatedPromptHash &&
        (promptChanged ||
          Boolean(s.stateStartedAt && s.stateStartedAt > (preservedArchivedAt ?? 0)) ||
          !old?.lastPromptHash)
      const stableWorkingSinceAt =
        old?.bucket === 'working' && old.workingSinceAt && old.workingSinceAt > 0
          ? old.workingSinceAt
          : s.stateStartedAt && s.stateStartedAt > 0
            ? s.stateStartedAt
            : s.updatedAt > 0
              ? s.updatedAt
              : options.now
      record = {
        id: s.id,
        bucket: 'working',
        lastRawState: s.rawState,
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: stableWorkingSinceAt,
        reviewSinceAt: old?.reviewSinceAt ?? null,
        completedAt: null,
        archivedAt: hasNewHumanInput ? null : preservedArchivedAt,
        ackCursor: preservedCursor,
        ackedInterruptionSig: preservedAckedInterruptionSig,
        snooze: old?.snooze ? { ...old.snooze } : null,
        completedTurnAt: preservedCursor?.turnAt ?? null,
        completedReplyHash: preservedCursor?.replyHash ?? null,
        pendingReplyAt: null,
        pendingBaseUpdatedAt: null,
        pendingBaseReplyHash: null,
        waitingForChildren: waitingOnly,
        waitingChildrenBaseUpdatedAt: waitingOnly
          ? old?.waitingForChildren
            ? (old.waitingChildrenBaseUpdatedAt ?? s.updatedAt)
            : s.updatedAt
          : null,
        waitingChildrenBaseReplyHash: waitingOnly
          ? old?.waitingForChildren
            ? (old.waitingChildrenBaseReplyHash ?? normHash)
            : normHash
          : null,
        childrenClearedAt: null,
        ...promptMeta,
        ...(baseTitle ? { title: baseTitle } : {}),
        ...turnMeta,
        lastSeenAt: options.now
      }
      if (old && isRecordSemanticallyEqual(old, record)) {
        if (options.now - old.lastSeenAt < HEARTBEAT_PERSIST_INTERVAL_MS) {
          record.lastSeenAt = old.lastSeenAt
        } else {
          dirty = true
        }
      } else {
        dirty = true
      }
      nextRecords[s.id] = record
      continue
    }

    // Rule B2: Backfilled offline Bot chat (absent from `orca agent list`, fetched via `orca bot chats`).
    // Preserve `review` if already in `review` (or returning from `waitingForChildren` with an unreviewed turn);
    // otherwise converge cleanly to `done` without resurrecting or spamming.
    if (s.isBackfilledBotChat) {
      const wasUnreviewedBeforeWaitingChildren = Boolean(
        old?.bucket === 'working' && old.waitingForChildren && !old.ackCursor && old.reviewSinceAt != null
      )
      if (old?.bucket === 'review' || wasUnreviewedBeforeWaitingChildren) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: old.lastUpdatedAt > 0 ? old.lastUpdatedAt : s.updatedAt,
          lastReplyHash: old.lastReplyHash || normHash,
          reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
          completedAt: null,
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...clearPendingFields(),
          ...(baseTitle ? { title: baseTitle } : {}),
          ...turnMeta,
          compacted: false,
          lastSeenAt: options.now
        }
      } else {
        const isExistingDone = old?.bucket === 'done'
        const existingDoneCursor =
          old?.ackCursor ??
          (isExistingDone
            ? {
                replyHash: old.completedReplyHash || old.lastReplyHash || normHash || null,
                rawReplyHash: old.completedReplyHash || old.lastReplyHash || rawHash || null,
                turnAt: Math.max(old.completedTurnAt || 0, old.lastUpdatedAt || 0, s.updatedAt || 0),
                promptHash: old.lastPromptHash ?? null
              }
            : null)
        const cursor = existingDoneCursor ?? makeAckCursorForSession(s, preservedCursor, options.now)
        record = {
          ...(old ?? {}),
          id: s.id,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: isExistingDone && old.lastUpdatedAt > 0 ? old.lastUpdatedAt : s.updatedAt,
          lastReplyHash: isExistingDone && old.lastReplyHash ? old.lastReplyHash : normHash,
          workingSinceAt: null,
          reviewSinceAt: null,
          completedAt: isExistingDone
            ? (old.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now))
            : (s.updatedAt > 0 ? s.updatedAt : options.now),
          archivedAt: isExistingDone ? preservedArchivedAt : null,
          ackCursor: cursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          completedTurnAt: cursor.turnAt,
          completedReplyHash: cursor.replyHash,
          ...clearPendingFields(),
          lastPromptHash: isExistingDone ? (old.lastPromptHash ?? promptHash) : promptHash,
          lastHumanPromptAt: isExistingDone ? (old.lastHumanPromptAt ?? null) : null,
          pendingHumanTurn: false,
          agentDelegatedPromptHash: isExistingDone ? (old.agentDelegatedPromptHash ?? null) : null,
          manualReopenAt: isExistingDone ? (old.manualReopenAt ?? null) : null,
          ...(baseTitle ? { title: baseTitle } : {}),
          ...turnMeta,
          compacted: false,
          lastSeenAt: options.now
        }
      }
      if (old && isRecordSemanticallyEqual(old, record)) {
        if (options.now - old.lastSeenAt < HEARTBEAT_PERSIST_INTERVAL_MS) {
          record.lastSeenAt = old.lastSeenAt
        } else {
          dirty = true
        }
      } else {
        dirty = true
      }
      nextRecords[s.id] = record
      continue
    }

    // From here on: s.rawState === 'done' AND activeChildren === 0.

    // Rule C: Subordinate worker or Bot/upstream-delegated turn -> reviewed by its Bot/coordinator.
    // EXCEPTION: A hard abnormal interruption (quota/network/cancelled/failed) on a subordinate worker surfaces in
    // `review` until handled, while heuristic checklist `stalled` never overrides Rule C for managed workers.
    const isManagedWorker = isManagedSubordinateWorker(s)
    const hasHardSubordinateInterruption = Boolean(
      hasUnackedInterruption && !(isManagedWorker && s.interruption?.kind === 'stalled')
    )
    if (
      !hasHardSubordinateInterruption &&
      isAgentReviewedTurn(s, humanPromptAt, pendingHumanTurn, manualReopenAt, Boolean(agentDelegatedPromptHash))
    ) {
      const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
      record = {
        id: s.id,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: s.updatedAt,
        lastReplyHash: normHash,
        workingSinceAt: null,
        reviewSinceAt: null,
        completedAt: old?.completedAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
        archivedAt: preservedArchivedAt,
        ackCursor: cursor,
        ackedInterruptionSig: curInterruptionSig ?? preservedAckedInterruptionSig,
        snooze: null,
        completedTurnAt: cursor.turnAt,
        completedReplyHash: cursor.replyHash,
        ...clearPendingFields(),
        ...promptMeta,
        pendingHumanTurn: false,
        ...(baseTitle ? { title: baseTitle } : {}),
        lastSeenAt: options.now
      }
      nextRecords[s.id] = record
      continue
    }

    if (!old) {
      const isStaleHistoricalRediscovery =
        options.seedExistingDoneOnFirstRun && s.updatedAt > 0 && options.now - s.updatedAt > STALE_DISCOVERY_MS
      if (
        (isFirstRun && options.seedExistingDoneOnFirstRun) ||
        (!normHash && !hasUnackedInterruption) ||
        isStaleHistoricalRediscovery
      ) {
        const cursor = makeAckCursorForSession(s, null, options.now)
        record = {
          id: s.id,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          ackCursor: cursor,
          ackedInterruptionSig: curInterruptionSig,
          snooze: null,
          completedTurnAt: cursor.turnAt,
          completedReplyHash: cursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      } else {
        record = {
          id: s.id,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          ackCursor: null,
          ackedInterruptionSig: null,
          snooze: null,
          completedTurnAt: null,
          completedReplyHash: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
        if (!isFirstRun) newlyInReview.push(s)
      }
    } else if (old.bucket === 'done') {
      const effectiveCursor: AckCursor = old.ackCursor ?? {
        replyHash: old.completedReplyHash || old.lastReplyHash || null,
        rawReplyHash: old.completedReplyHash || old.lastReplyHash || null,
        turnAt: Math.max(old.completedTurnAt || 0, old.lastUpdatedAt || 0),
        promptHash: old.lastPromptHash ?? null
      }
      if (hasGenuineNewReply(s, normHash, rawHash, effectiveCursor) || hasUnackedInterruption) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          completedAt: null,
          archivedAt: null,
          ackCursor: effectiveCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          completedTurnAt: effectiveCursor.turnAt,
          completedReplyHash: effectiveCursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          compacted: false,
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          archivedAt: preservedArchivedAt,
          ackCursor: effectiveCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          compacted: false,
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'snoozed') {
      const snooze = old.snooze
      const snoozeExpired =
        Boolean(snooze && snooze.mode === 'until_time' && snooze.untilAt != null && options.now >= snooze.untilAt)
      const snoozeCursor: AckCursor | null = snooze
        ? {
            replyHash: snooze.baselineReplyHash,
            rawReplyHash: snooze.baselineRawReplyHash ?? null,
            turnAt: snooze.baselineTurnAt
          }
        : preservedCursor
      const gotNewReply = hasGenuineNewReply(s, normHash, rawHash, snoozeCursor)
      if (!snooze || snoozeExpired || gotNewReply || hasUnackedInterruption) {
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          reviewSinceAt: options.now,
          completedAt: null,
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
        newlyInReview.push(s)
      } else {
        record = {
          ...old,
          bucket: 'snoozed',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash,
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      }
    } else if (old.bucket === 'working') {
      if (old.waitingForChildren) {
        const gotFinalReply = hasReplyTextChanged(normHash, old.waitingChildrenBaseReplyHash)
        const clearedAt = old.childrenClearedAt ?? options.now
        if (gotFinalReply || hasUnackedInterruption) {
          const fallback = hasUnackedInterruption
            ? null
            : shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
          if (fallback === 'done' || fallback === 'snoozed') {
            record = {
              ...old,
              bucket: fallback,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: null,
              completedAt: fallback === 'done' ? (old.completedAt ?? options.now) : null,
              archivedAt: fallback === 'done' ? preservedArchivedAt : null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: fallback === 'snoozed' ? old.snooze ?? null : null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
          } else {
            record = {
              ...old,
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: options.now,
              completedAt: null,
              archivedAt: null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
            newlyInReview.push(s)
          }
        } else if (!hasBlockingNeedsYou && options.now - clearedAt < CHILD_HANDOFF_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'done',
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            childrenClearedAt: clearedAt,
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          // Child handoff grace expired without a new reply: respect monotonic ackCursor / snooze!
          const fallback = shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
          if (fallback === 'done' || fallback === 'snoozed' || !normHash) {
            const targetBucket: ReviewBucket = fallback ?? 'done'
            const cursor =
              targetBucket === 'done' ? makeAckCursorForSession(s, preservedCursor, options.now) : preservedCursor
            record = {
              ...old,
              bucket: targetBucket,
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: null,
              completedAt: targetBucket === 'done' ? (old.completedAt ?? options.now) : null,
              archivedAt: targetBucket === 'done' ? preservedArchivedAt : null,
              ackCursor: cursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: targetBucket === 'snoozed' ? old.snooze ?? null : null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
          } else {
            record = {
              ...old,
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: s.updatedAt,
              lastReplyHash: normHash,
              reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
              completedAt: null,
              archivedAt: null,
              ackCursor: preservedCursor,
              ackedInterruptionSig: preservedAckedInterruptionSig,
              snooze: null,
              ...clearPendingFields(),
              ...promptMeta,
              ...(baseTitle ? { title: baseTitle } : {}),
              lastSeenAt: options.now
            }
            newlyInReview.push(s)
          }
        }
      } else if (old.pendingReplyAt != null) {
        const gotNewReply = hasReplyTextChanged(normHash, old.pendingBaseReplyHash)
        const gotNewInterruption = Boolean(
          hasUnackedInterruption &&
            (s.updatedAt > (old.pendingBaseUpdatedAt ?? 0) ||
              (normHash !== '' && normHash !== (old.pendingBaseReplyHash ?? '')))
        )
        if (gotNewReply || gotNewInterruption) {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: options.now,
            completedAt: null,
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        } else if (options.now - old.pendingReplyAt < QUICK_REPLY_GRACE_MS) {
          record = {
            ...old,
            bucket: 'working',
            lastRawState: 'working',
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          // Quick-reply grace expired without a new reply: restore review quietly without duplicate notification.
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now),
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        }
      } else {
        // Real working -> done transition (zero active children):
        // Abnormally interrupted turns ALWAYS enter `review` so users can immediately click Resume.
        const fallback = hasUnackedInterruption
          ? null
          : shouldRestoreSnoozeOrDone(s, old, normHash, rawHash, options.now)
        if (fallback === 'done' || fallback === 'snoozed') {
          record = {
            ...old,
            bucket: fallback,
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: null,
            completedAt: fallback === 'done' ? (old.completedAt ?? options.now) : null,
            archivedAt: fallback === 'done' ? preservedArchivedAt : null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: fallback === 'snoozed' ? old.snooze ?? null : null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else if (!normHash && !hasUnackedInterruption) {
          // Silent / NO_REPLY completion without any non-empty message does not create a review card.
          const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
          record = {
            ...old,
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: '',
            reviewSinceAt: null,
            completedAt: old.completedAt ?? options.now,
            archivedAt: preservedArchivedAt,
            ackCursor: cursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
        } else {
          record = {
            ...old,
            bucket: 'review',
            lastRawState: 'done',
            lastUpdatedAt: s.updatedAt,
            lastReplyHash: normHash,
            reviewSinceAt: options.now,
            completedAt: null,
            archivedAt: null,
            ackCursor: preservedCursor,
            ackedInterruptionSig: preservedAckedInterruptionSig,
            snooze: null,
            ...clearPendingFields(),
            ...promptMeta,
            ...(baseTitle ? { title: baseTitle } : {}),
            lastSeenAt: options.now
          }
          newlyInReview.push(s)
        }
      }
    } else {
      // Already in `review`: stay in `review` until explicit complete, snooze, or user reply.
      // Auto-cleanup guard for stale historical records falsely pushed into `review` by v0.6.5 interruption detection:
      // when a `review` record no longer carries an interruption, is older than 12h, was never manually reopened,
      // and has `completedAt === null`, converge it back to `done` if its current reply was already acknowledged by
      // `ackCursor`, is empty/silent, or entered `review` long after the turn (>10m resurrection lag).
      const isStaleUninterruptedReview =
        !s.interruption &&
        s.updatedAt > 0 &&
        options.now - s.updatedAt > STALE_INTERRUPTION_REVIEW_MS &&
        !old.manualReopenAt &&
        old.completedAt === null
      const alreadyAckedByCursor = Boolean(old.ackCursor && !hasGenuineNewReply(s, normHash, rawHash, old.ackCursor))
      const resurrectedLongAfterTurn = Boolean(
        old.reviewSinceAt != null && s.updatedAt > 0 && old.reviewSinceAt - s.updatedAt > MIGRATION_RESURRECTION_LAG_MS
      )
      if (isStaleUninterruptedReview && (alreadyAckedByCursor || !normHash || resurrectedLongAfterTurn)) {
        const cursor = makeAckCursorForSession(s, preservedCursor, options.now)
        record = {
          ...old,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash || old.lastReplyHash,
          workingSinceAt: null,
          reviewSinceAt: null,
          completedAt: s.updatedAt > 0 ? s.updatedAt : options.now,
          archivedAt: preservedArchivedAt,
          ackCursor: cursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          completedTurnAt: cursor.turnAt,
          completedReplyHash: cursor.replyHash,
          ...clearPendingFields(),
          ...promptMeta,
          pendingHumanTurn: false,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      } else {
        const replyChanged = normHash !== '' && normHash !== old.lastReplyHash
        record = {
          ...old,
          bucket: 'review',
          lastRawState: 'done',
          lastUpdatedAt: s.updatedAt,
          lastReplyHash: normHash || old.lastReplyHash,
          reviewSinceAt: replyChanged ? options.now : (old.reviewSinceAt ?? (s.updatedAt > 0 ? s.updatedAt : options.now)),
          archivedAt: null,
          ackCursor: preservedCursor,
          ackedInterruptionSig: preservedAckedInterruptionSig,
          snooze: null,
          ...clearPendingFields(),
          ...promptMeta,
          ...(baseTitle ? { title: baseTitle } : {}),
          lastSeenAt: options.now
        }
      }
    }

    if (activeTurn) {
      record = { ...record, activeTurn }
    }

    // Preserve previous `lastSeenAt` when no semantic change occurred and heartbeat < 12h so `dirty` stays false.
    if (old && isRecordSemanticallyEqual(old, record)) {
      if (options.now - old.lastSeenAt < HEARTBEAT_PERSIST_INTERVAL_MS) {
        record.lastSeenAt = old.lastSeenAt
      } else {
        dirty = true
      }
    } else {
      dirty = true
    }

    nextRecords[s.id] = record
  }

  for (const [id, rec] of Object.entries(prev.records)) {
    if (liveIds.has(id)) continue
    if (isTidyUpStoredRecord(rec)) {
      dirty = true
      continue
    }
    const age = options.now - rec.lastSeenAt
    if (age > PRUNE_AFTER_MS) {
      dirty = true
      continue
    }
    if (rec.bucket === 'done' && age > COMPACT_AFTER_MS && !rec.compacted) {
      nextRecords[id] = compactOfflineDoneRecord(rec)
      dirty = true
    } else {
      nextRecords[id] = rec
    }
  }

  const prunedSnapRes = pruneTurnSnapshots(nextTurnSnapshots, options.now)
  if (prunedSnapRes.pruned) dirty = true

  const nextBootstrapped = prev.bootstrapped || sessions.length > 0
  if (nextBootstrapped !== prev.bootstrapped) dirty = true

  return {
    store: {
      version: 2,
      bootstrapped: nextBootstrapped,
      ...(prev.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
      ...(prev.nonOwnerTurnSnapshotsCleanedV1 ? { nonOwnerTurnSnapshotsCleanedV1: true } : {}),
      records: nextRecords,
      ...(Object.keys(prunedSnapRes.snapshots).length > 0 ? { turnSnapshots: prunedSnapRes.snapshots } : {}),
      ...(prev.itemTriage && Object.keys(prev.itemTriage).length > 0 ? { itemTriage: prev.itemTriage } : {})
    },
    newlyInReview,
    dirty
  }
}

export function snoozeNeedsYouItem(
  prevInput: PersistedReviewStore,
  item: NeedsYouItem,
  mode: SnoozeModeSetting,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const schedule = computeSnoozeUntil(mode, now)
  const nextEntry: StoredItemTriageRecord = {
    id: item.id,
    bucket: 'snoozed',
    ackedVersion: item.version,
    itemUpdatedAt: item.updatedAt,
    completedAt: null,
    archivedAt: null,
    snooze: {
      mode: schedule.mode,
      snoozedAt: now,
      untilAt: schedule.untilAt
    },
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    itemTriage: {
      ...(prev.itemTriage ?? {}),
      [item.id]: nextEntry
    }
  }
}

export function markNeedsYouItemDone(
  prevInput: PersistedReviewStore,
  item: NeedsYouItem,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const nextEntry: StoredItemTriageRecord = {
    id: item.id,
    bucket: 'done',
    ackedVersion: item.version,
    itemUpdatedAt: item.updatedAt,
    completedAt: now,
    archivedAt: null,
    snooze: null,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    itemTriage: {
      ...(prev.itemTriage ?? {}),
      [item.id]: nextEntry
    }
  }
}

export function reopenNeedsYouItem(
  prevInput: PersistedReviewStore,
  itemId: string
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  if (!prev.itemTriage || !prev.itemTriage[itemId]) return prev
  const nextTriage = { ...prev.itemTriage }
  delete nextTriage[itemId]
  return {
    ...prev,
    ...(Object.keys(nextTriage).length > 0 ? { itemTriage: nextTriage } : { itemTriage: undefined })
  }
}

export function archiveNeedsYouItem(
  prevInput: PersistedReviewStore,
  itemId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.itemTriage?.[itemId]
  if (!existing || existing.bucket !== 'done') return prev
  return {
    ...prev,
    itemTriage: {
      ...prev.itemTriage,
      [itemId]: {
        ...existing,
        archivedAt: now,
        lastSeenAt: now
      }
    }
  }
}

export function unarchiveNeedsYouItem(
  prevInput: PersistedReviewStore,
  itemId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const existing = prev.itemTriage?.[itemId]
  if (!existing || !existing.archivedAt) return prev
  return {
    ...prev,
    itemTriage: {
      ...prev.itemTriage,
      [itemId]: {
        ...existing,
        archivedAt: null,
        lastSeenAt: now
      }
    }
  }
}

const ITEM_TRIAGE_OFFLINE_TTL_MS = 14 * 24 * 60 * 60 * 1000

export function reconcileNeedsYouItems(
  prevInput: PersistedReviewStore,
  liveItems: readonly NeedsYouItem[],
  now: number
): { store: PersistedReviewStore; dirty: boolean; newlyAwakenedIds: string[] } {
  const prev = normalizeStore(prevInput)
  const triage = prev.itemTriage
  if (!triage || Object.keys(triage).length === 0) {
    return { store: prev, dirty: false, newlyAwakenedIds: [] }
  }

  const liveById = new Map<string, NeedsYouItem>()
  for (const item of liveItems) {
    if (item?.id) liveById.set(item.id, item)
  }

  let dirty = false
  const newlyAwakenedIds: string[] = []
  const nextTriage: Record<string, StoredItemTriageRecord> = {}

  for (const [id, rec] of Object.entries(triage)) {
    const live = liveById.get(id)
    if (live) {
      const versionAdvanced = live.version > rec.ackedVersion
      const snoozeExpired =
        rec.bucket === 'snoozed' &&
        rec.snooze?.mode === 'until_time' &&
        typeof rec.snooze.untilAt === 'number' &&
        rec.snooze.untilAt > 0 &&
        now >= rec.snooze.untilAt
      if (versionAdvanced || snoozeExpired) {
        dirty = true
        newlyAwakenedIds.push(id)
        continue
      }
      nextTriage[id] = rec
    } else if (now - (rec.lastSeenAt || rec.itemUpdatedAt || 0) > ITEM_TRIAGE_OFFLINE_TTL_MS) {
      dirty = true
    } else {
      nextTriage[id] = rec
    }
  }

  if (!dirty) {
    return { store: prev, dirty: false, newlyAwakenedIds }
  }

  const nextStore: PersistedReviewStore = {
    ...prev,
    ...(Object.keys(nextTriage).length > 0 ? { itemTriage: nextTriage } : { itemTriage: undefined })
  }
  return { store: nextStore, dirty: true, newlyAwakenedIds }
}

export function markCardDone(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const cursor = makeAckCursorForSession(session, existing?.ackCursor, now)
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'done',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: null,
    completedAt: now,
    archivedAt: null,
    ackCursor: cursor,
    ackedInterruptionSig: interruptionSignature(session) ?? existing?.ackedInterruptionSig ?? null,
    snooze: null,
    completedTurnAt: cursor.turnAt,
    completedReplyHash: cursor.replyHash,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: existing?.lastHumanPromptAt ?? (existing?.pendingHumanTurn ? now : null),
    pendingHumanTurn: false,
    manualReopenAt: null,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

export function snoozeCard(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  mode: SnoozeModeSetting,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const rawHash = isSilentReply(session.lastAssistantMessage) ? null : hashText(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const schedule = computeSnoozeUntil(mode, now)
  const snooze: StoredSnooze = {
    mode: schedule.mode,
    snoozedAt: now,
    untilAt: schedule.untilAt,
    baselineReplyHash: normHash || existing?.lastReplyHash || null,
    baselineRawReplyHash: rawHash,
    baselineTurnAt: Math.max(session.updatedAt || 0, existing?.lastUpdatedAt || 0)
  }
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'snoozed',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    archivedAt: null,
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: interruptionSignature(session) ?? existing?.ackedInterruptionSig ?? null,
    snooze,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    manualReopenAt: null,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

export function unsnoozeCard(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  return reopenCardToReview(prevInput, session, now)
}

export function reopenCardToReview(
  prevInput: PersistedReviewStore,
  session: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  const existing = prev.records[session.id]
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: session.id,
    bucket: 'review',
    lastRawState: session.rawState,
    lastUpdatedAt: session.updatedAt,
    lastReplyHash: normHash || existing?.lastReplyHash || '',
    workingSinceAt: null,
    reviewSinceAt: now,
    completedAt: null,
    archivedAt: null,
    // Keep monotonic ackCursor intact; `manualReopenAt > ackCursor.turnAt` authorizes review state.
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: null,
    snooze: null,
    ...clearPendingFields(),
    lastPromptHash: session.prompt?.trim() ? hashText(session.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    manualReopenAt: now,
    title: session.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [session.id]: nextRecord
    }
  }
}

/**
 * Optimistically moves a session to `working` after quick-reply while preserving
 * both the monotonic `ackCursor` and pre-reply hash so stale polls never bounce it back.
 */
export function markCardWorking(
  prevInput: PersistedReviewStore,
  originalSession: LiveSession,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const baseReplyHash = normalizeReplyHash(originalSession.lastAssistantMessage)
  const existing = prev.records[originalSession.id]
  const nextRecord: StoredSessionRecord = {
    ...(existing ?? {}),
    id: originalSession.id,
    bucket: 'working',
    lastRawState: 'working',
    lastUpdatedAt: now,
    lastReplyHash: baseReplyHash,
    workingSinceAt: now,
    reviewSinceAt: existing?.reviewSinceAt ?? null,
    completedAt: null,
    archivedAt: null,
    ackCursor: existing?.ackCursor ? { ...existing.ackCursor } : null,
    ackedInterruptionSig: null,
    snooze: null,
    pendingReplyAt: now,
    pendingBaseUpdatedAt: originalSession.updatedAt,
    pendingBaseReplyHash: baseReplyHash,
    waitingForChildren: false,
    waitingChildrenBaseUpdatedAt: null,
    waitingChildrenBaseReplyHash: null,
    childrenClearedAt: null,
    lastPromptHash: originalSession.prompt?.trim() ? hashText(originalSession.prompt) : (existing?.lastPromptHash ?? null),
    lastHumanPromptAt: now,
    pendingHumanTurn: true,
    agentDelegatedPromptHash: null,
    manualReopenAt: null,
    title: originalSession.title || existing?.title,
    compacted: false,
    lastSeenAt: now
  }
  return {
    ...prev,
    bootstrapped: true,
    records: {
      ...prev.records,
      [originalSession.id]: nextRecord
    }
  }
}

/**
 * Explicitly archives a `done` session out of the main Done list while keeping its monotonic `ackCursor`.
 * Automatically cleared when the session receives a genuine new human message or new assistant reply.
 */
export function archiveCard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const snap = prev.turnSnapshots?.[sessionId]
  if (snap) {
    if (snap.archivedAt && snap.archivedAt > 0) return prev
    return {
      ...prev,
      turnSnapshots: {
        ...prev.turnSnapshots,
        [sessionId]: {
          ...snap,
          archivedAt: now
        }
      }
    }
  }
  const existing = prev.records[sessionId]
  if (!existing || existing.bucket !== 'done') return prev
  if (existing.archivedAt && existing.archivedAt > 0) return prev
  return {
    ...prev,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        archivedAt: now,
        lastSeenAt: Math.max(existing.lastSeenAt || 0, now)
      }
    }
  }
}

/** Restores an archived `done` session or historical turn snapshot back into the main Done list. */
export function unarchiveCard(
  prevInput: PersistedReviewStore,
  sessionId: string,
  now: number
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const snap = prev.turnSnapshots?.[sessionId]
  if (snap) {
    if (!snap.archivedAt) return prev
    const { archivedAt: _drop, ...restSnap } = snap
    return {
      ...prev,
      turnSnapshots: {
        ...prev.turnSnapshots,
        [sessionId]: restSnap
      }
    }
  }
  const existing = prev.records[sessionId]
  if (!existing || !existing.archivedAt) return prev
  return {
    ...prev,
    records: {
      ...prev.records,
      [sessionId]: {
        ...existing,
        archivedAt: null,
        lastSeenAt: Math.max(existing.lastSeenAt || 0, now)
      }
    }
  }
}

/** Renames a historical completed-turn snapshot card without affecting its source session or sibling snapshots. */
export function renameTurnSnapshot(
  prevInput: PersistedReviewStore,
  snapshotId: string,
  nextTitle: string
): PersistedReviewStore {
  const clean = (nextTitle || '').trim()
  if (!clean) return normalizeStore(prevInput)
  const prev = normalizeStore(prevInput)
  const snap = prev.turnSnapshots?.[snapshotId]
  if (!snap) return prev
  if (snap.title === clean) return prev
  return {
    ...prev,
    turnSnapshots: {
      ...prev.turnSnapshots,
      [snapshotId]: {
        ...snap,
        title: clean
      }
    }
  }
}

/**
 * Batch-archives visible non-blocking `review` sessions to `done` with monotonic `ackCursor`.
 * Safety rail: ALWAYS skips `blocked` / `waiting` (needsDecision) sessions.
 */
export function clearNonBlockingCards(
  prevInput: PersistedReviewStore,
  sessions: readonly LiveSession[],
  targetSessionIds: readonly string[],
  now: number
): ClearNonBlockingOutcome {
  let store = normalizeStore(prevInput)
  const targetSet = new Set(targetSessionIds)
  const clearedIds: string[] = []
  const skippedDecisionIds: string[] = []
  const previousRecords: Record<string, StoredSessionRecord | null> = {}

  for (const s of sessions) {
    if (!targetSet.has(s.id)) continue
    const rec = store.records[s.id]
    const bucket: ReviewBucket = rec
      ? rec.bucket
      : s.rawState === 'working' || (s.activeChildCount ?? 0) > 0
        ? 'working'
        : 'review'
    if (bucket !== 'review') continue
    if (s.rawState === 'blocked' || s.rawState === 'waiting') {
      skippedDecisionIds.push(s.id)
      continue
    }
    previousRecords[s.id] = rec ? { ...rec, ackCursor: rec.ackCursor ? { ...rec.ackCursor } : null, snooze: rec.snooze ? { ...rec.snooze } : null } : null
    store = markCardDone(store, s, now)
    clearedIds.push(s.id)
  }

  return { store, clearedIds, skippedDecisionIds, previousRecords }
}

/** Losslessly restores records captured before `clearNonBlockingCards`. */
export function undoClearCards(
  prevInput: PersistedReviewStore,
  previousRecords: Record<string, StoredSessionRecord | null>
): PersistedReviewStore {
  const prev = normalizeStore(prevInput)
  const nextRecords: Record<string, StoredSessionRecord> = { ...prev.records }
  for (const [id, snapshot] of Object.entries(previousRecords)) {
    if (snapshot === null) {
      delete nextRecords[id]
    } else {
      nextRecords[id] = {
        ...snapshot,
        ackCursor: snapshot.ackCursor ? { ...snapshot.ackCursor } : null,
        snooze: snapshot.snooze ? { ...snapshot.snooze } : null
      }
    }
  }
  return {
    ...prev,
    records: nextRecords
  }
}

/**
 * One-time read-only migration from legacy `ahang008.review-board` v1 store into v2 store.
 * Implements verified migration cleaning rules:
 * - Hard protections P1 (blocked/waiting), P2 (live working/activeChildren), P3 (recent manual reopen)
 * - Cleanup M1 (resurrection lag > 10m), M2 (stale > 24h), M3 (offline stale > 2h or non-human),
 *   M4 (offline working -> done), M5 (100% preserve done anchors with monotonic ackCursor).
 */
export function migrateLegacyV1Store(
  legacyRaw: unknown,
  liveSessions: readonly LiveSession[],
  now: number,
  staleReviewMs = DEFAULT_MIGRATION_STALE_REVIEW_MS
): { store: PersistedReviewStore; stats: MigrationStats } {
  const stats: MigrationStats = {
    totalLegacyRecords: 0,
    reviewKept: 0,
    reviewCleanedM1Lag: 0,
    reviewCleanedM2Stale: 0,
    reviewCleanedM3Offline: 0,
    workingKept: 0,
    workingOfflineCleanedM4: 0,
    doneAnchorKeptM5: 0,
    protectedNeedsDecision: 0,
    protectedManualReopen: 0
  }

  const unwrap = (raw: unknown): Record<string, unknown> | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    if (obj['review-store-v1'] && typeof obj['review-store-v1'] === 'object') {
      return obj['review-store-v1'] as Record<string, unknown>
    }
    return obj
  }

  const legacyStore = unwrap(legacyRaw)
  const legacyRecordsObj =
    legacyStore && legacyStore.records && typeof legacyStore.records === 'object'
      ? (legacyStore.records as Record<string, unknown>)
      : null

  if (!legacyRecordsObj) {
    return {
      store: { version: 2, bootstrapped: false, migratedFromLegacyV1: true, records: {} },
      stats
    }
  }

  const bare = (id: string): string =>
    id.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim().toLowerCase()

  const liveById = new Map<string, LiveSession>()
  for (const s of liveSessions) {
    liveById.set(s.id, s)
    liveById.set(bare(s.id), s)
  }

  const nextRecords: Record<string, StoredSessionRecord> = {}

  for (const [key, rawRec] of Object.entries(legacyRecordsObj)) {
    const rec = normalizeRecord(rawRec)
    if (!rec) continue
    stats.totalLegacyRecords += 1
    const live = liveById.get(rec.id) ?? liveById.get(bare(rec.id))
    const isLive = Boolean(live)
    const liveUpdatedAt = live?.updatedAt ?? 0
    const effUpdatedAt = Math.max(liveUpdatedAt, rec.lastUpdatedAt || 0)
    const liveNormHash = live ? normalizeReplyHash(live.lastAssistantMessage) : ''
    const liveRawHash = live && !isSilentReply(live.lastAssistantMessage) ? hashText(live.lastAssistantMessage) : ''
    const baseCursor: AckCursor = {
      replyHash: liveNormHash || rec.completedReplyHash || rec.lastReplyHash || null,
      rawReplyHash: liveRawHash || rec.completedReplyHash || rec.lastReplyHash || null,
      turnAt: Math.max(rec.completedTurnAt || 0, effUpdatedAt),
      promptHash: (live?.prompt?.trim() ? hashText(live.prompt) : rec.lastPromptHash) ?? null
    }
    const title = live?.title || rec.title

    // P1: live blocked/waiting always stays in review.
    if (live && (live.rawState === 'blocked' || live.rawState === 'waiting')) {
      stats.protectedNeedsDecision += 1
      stats.reviewKept += 1
      nextRecords[rec.id] = {
        ...rec,
        bucket: 'review',
        lastRawState: live.rawState,
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: liveNormHash || rec.lastReplyHash,
        reviewSinceAt: rec.reviewSinceAt ?? now,
        completedAt: null,
        ackCursor: rec.ackCursor ?? null,
        snooze: null,
        ...(title ? { title } : {}),
        lastSeenAt: now
      }
      continue
    }

    // P2: live working or activeChildren / external cross-Bot wait stays working.
    if (
      rec.bucket === 'working' ||
      (live && (live.rawState === 'working' || (live.activeChildCount ?? 0) > 0 || Boolean(live.waitingForExternal)))
    ) {
      if (isLive) {
        stats.workingKept += 1
        nextRecords[rec.id] = {
          ...rec,
          bucket: 'working',
          lastRawState: live?.rawState ?? rec.lastRawState,
          lastUpdatedAt: effUpdatedAt,
          lastReplyHash: liveNormHash || rec.lastReplyHash,
          ackCursor: rec.ackCursor ?? null,
          snooze: null,
          ...(title ? { title } : {}),
          lastSeenAt: now
        }
      } else {
        // M4: offline working -> archive as done with ackCursor so reopening later never falsely triggers review.
        stats.workingOfflineCleanedM4 += 1
        const archived: StoredSessionRecord = {
          ...rec,
          bucket: 'done',
          lastRawState: 'done',
          lastUpdatedAt: effUpdatedAt,
          lastReplyHash: baseCursor.replyHash || '',
          reviewSinceAt: null,
          completedAt: effUpdatedAt > 0 ? effUpdatedAt : now,
          ackCursor: baseCursor,
          snooze: null,
          ...clearPendingFields(),
          pendingHumanTurn: false,
          ...(title ? { title } : {}),
          lastSeenAt: rec.lastSeenAt || now
        }
        nextRecords[rec.id] =
          now - archived.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(archived) : archived
      }
      continue
    }

    // M5: legacy done records 100% preserved as done anchors.
    if (rec.bucket === 'done') {
      stats.doneAnchorKeptM5 += 1
      const doneRec: StoredSessionRecord = {
        ...rec,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: baseCursor.replyHash || rec.lastReplyHash,
        reviewSinceAt: null,
        completedAt: rec.completedAt ?? (effUpdatedAt > 0 ? effUpdatedAt : now),
        ackCursor: baseCursor,
        snooze: null,
        ...clearPendingFields(),
        pendingHumanTurn: false,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      nextRecords[rec.id] =
        !isLive && now - doneRec.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(doneRec) : doneRec
      continue
    }

    // Legacy `review` record evaluation (P3 -> M1 -> M2 -> M3 -> keep).
    const recentManualReopen = rec.manualReopenAt != null && now - rec.manualReopenAt <= staleReviewMs
    if (recentManualReopen) {
      stats.protectedManualReopen += 1
      stats.reviewKept += 1
      nextRecords[rec.id] = {
        ...rec,
        bucket: 'review',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: liveNormHash || rec.lastReplyHash,
        snooze: null,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      continue
    }

    const lagMs = rec.reviewSinceAt != null && effUpdatedAt > 0 ? rec.reviewSinceAt - effUpdatedAt : 0
    const isLagResurrection = lagMs > MIGRATION_RESURRECTION_LAG_MS
    const isStaleReview = effUpdatedAt > 0 && now - effUpdatedAt > staleReviewMs
    const isOfflineZombie =
      !isLive && (now - Math.max(effUpdatedAt, rec.lastSeenAt || 0) > MIGRATION_OFFLINE_STALE_MS || !rec.pendingHumanTurn)

    if (isLagResurrection || isStaleReview || isOfflineZombie) {
      if (isLagResurrection) stats.reviewCleanedM1Lag += 1
      else if (isStaleReview) stats.reviewCleanedM2Stale += 1
      else stats.reviewCleanedM3Offline += 1

      const cleaned: StoredSessionRecord = {
        ...rec,
        bucket: 'done',
        lastRawState: 'done',
        lastUpdatedAt: effUpdatedAt,
        lastReplyHash: baseCursor.replyHash || '',
        reviewSinceAt: null,
        completedAt: effUpdatedAt > 0 ? effUpdatedAt : now,
        ackCursor: baseCursor,
        snooze: null,
        completedTurnAt: baseCursor.turnAt,
        completedReplyHash: baseCursor.replyHash,
        ...clearPendingFields(),
        pendingHumanTurn: false,
        manualReopenAt: null,
        ...(title ? { title } : {}),
        lastSeenAt: isLive ? now : rec.lastSeenAt || now
      }
      nextRecords[rec.id] =
        !isLive && now - cleaned.lastSeenAt > COMPACT_AFTER_MS ? compactOfflineDoneRecord(cleaned) : cleaned
      continue
    }

    // Recent genuine review card: keep!
    stats.reviewKept += 1
    nextRecords[key] = {
      ...rec,
      bucket: 'review',
      lastRawState: live?.rawState ?? rec.lastRawState,
      lastUpdatedAt: effUpdatedAt,
      lastReplyHash: liveNormHash || rec.lastReplyHash,
      snooze: null,
      ...(title ? { title } : {}),
      lastSeenAt: isLive ? now : rec.lastSeenAt || now
    }
  }

  return {
    store: {
      version: 2,
      bootstrapped: true,
      migratedFromLegacyV1: true,
      records: nextRecords
    },
    stats
  }
}

function bareId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

const MAX_CARD_DERIVED_CACHE = 1200

interface PromptDerivedEntry {
  preview: string
  truncated: boolean
}

interface ReplyDerivedEntry {
  preview: string
  truncated: boolean
  normHash: string
}

interface SnapReplyDerivedEntry {
  preview: string
  truncated: boolean
}

const promptDerivedCache = new Map<string, PromptDerivedEntry>()
const replyDerivedCache = new Map<string, ReplyDerivedEntry>()
const snapReplyDerivedCache = new Map<string, SnapReplyDerivedEntry>()
let cardDerivedCacheHits = 0
let cardDerivedCacheMisses = 0

function lruCacheGet<V>(cache: Map<string, V>, key: string): V | undefined {
  if (!cache.has(key)) return undefined
  const val = cache.get(key)!
  cache.delete(key)
  cache.set(key, val)
  return val
}

function lruCacheSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_CARD_DERIVED_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function getDerivedPromptPreview(prompt: string | null | undefined): PromptDerivedEntry {
  if (!prompt) return { preview: '', truncated: false }
  const cached = lruCacheGet(promptDerivedCache, prompt)
  if (cached) {
    cardDerivedCacheHits += 1
    return cached
  }
  cardDerivedCacheMisses += 1
  const preview = cleanPromptPreview(prompt, CARD_PROMPT_PREVIEW_MAX)
  const entry: PromptDerivedEntry = {
    preview,
    truncated: isTruncatedPreviewText(preview, prompt)
  }
  lruCacheSet(promptDerivedCache, prompt, entry)
  return entry
}

function getDerivedReplyPreview(reply: string | null | undefined): ReplyDerivedEntry {
  if (!reply) return { preview: '', truncated: false, normHash: '' }
  const cached = lruCacheGet(replyDerivedCache, reply)
  if (cached) {
    cardDerivedCacheHits += 1
    return cached
  }
  cardDerivedCacheMisses += 1
  const preview = compactReply(reply, CARD_REPLY_PREVIEW_MAX)
  const entry: ReplyDerivedEntry = {
    preview,
    truncated: isTruncatedPreviewText(preview, reply),
    normHash: normalizeReplyHash(reply)
  }
  lruCacheSet(replyDerivedCache, reply, entry)
  return entry
}

function getDerivedSnapReply(rawPreview: string): SnapReplyDerivedEntry {
  if (!rawPreview) return { preview: '', truncated: false }
  const cached = lruCacheGet(snapReplyDerivedCache, rawPreview)
  if (cached) {
    cardDerivedCacheHits += 1
    return cached
  }
  cardDerivedCacheMisses += 1
  const entry: SnapReplyDerivedEntry = {
    preview: compactReply(rawPreview, CARD_REPLY_PREVIEW_MAX),
    truncated: isTruncatedPreviewText(rawPreview)
  }
  lruCacheSet(snapReplyDerivedCache, rawPreview, entry)
  return entry
}

export function clearCardDerivedCacheForTests(): void {
  promptDerivedCache.clear()
  replyDerivedCache.clear()
  snapReplyDerivedCache.clear()
  cardDerivedCacheHits = 0
  cardDerivedCacheMisses = 0
}

export function getCardDerivedCacheStats(): { hits: number; misses: number } {
  return { hits: cardDerivedCacheHits, misses: cardDerivedCacheMisses }
}

export interface NeedsYouItemRuntimeResolution {
  bucket: ReviewBucket
  matchedSession?: LiveSession
  linkedChatBare: string
  runningWorkers: LiveSession[]
  childSessionIds: string[]
  isDirectlyWorking: boolean
  waitingForChildren: boolean
  workingSinceAt: number | null
}

function isSessionActivelyWorking(
  session: LiveSession,
  store: PersistedReviewStore,
  activeDescendantsByBare?: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  if (session.rawState === 'working' || (session.activeChildCount ?? 0) > 0) return true
  if ((activeDescendantsByBare?.get(bareId(session.id))?.size ?? 0) > 0) return true
  return store.records[session.id]?.bucket === 'working'
}

function findLinkedSessionForNeedsYouItem(
  item: NeedsYouItem,
  sessions: readonly LiveSession[],
  sessionByBareId: ReadonlyMap<string, LiveSession>
): LiveSession | undefined {
  const chatBare = bareId(item.chatId)
  if (chatBare) {
    const byId = sessionByBareId.get(chatBare)
    if (byId) return byId
  }
  const targetTitle = (item.chatTitle || '').trim().toLowerCase()
  if (!targetTitle) return undefined
  return sessions.find(
    (s) =>
      Boolean(s.isBotChat) &&
      s.botName === item.botName &&
      ((s.title || '').trim().toLowerCase() === targetTitle ||
        (s.activityTitle || '').trim().toLowerCase() === targetTitle)
  )
}

export function resolveNeedsYouItemRuntime(
  item: NeedsYouItem,
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  sessionByBareId: ReadonlyMap<string, LiveSession>,
  derivedChildrenByParentBare: ReadonlyMap<string, readonly LiveSession[]>,
  activeDescendantsByBare?: ReadonlyMap<string, ReadonlySet<string>>
): NeedsYouItemRuntimeResolution {
  const matchedSession = findLinkedSessionForNeedsYouItem(item, sessions, sessionByBareId)
  const linkedChatBare = bareId(matchedSession?.id) || bareId(item.chatId)

  const triage = store.itemTriage?.[item.id]
  if (triage && item.version <= triage.ackedVersion) {
    return {
      bucket: triage.bucket,
      matchedSession,
      linkedChatBare,
      runningWorkers: [],
      childSessionIds: [],
      isDirectlyWorking: false,
      waitingForChildren: false,
      workingSinceAt: null
    }
  }

  const childCandidates = new Map<string, LiveSession>()
  for (const cid of matchedSession?.activeChildSessionIds ?? []) {
    const hit = sessionByBareId.get(bareId(cid))
    if (hit && bareId(hit.id) !== linkedChatBare) {
      childCandidates.set(hit.id, hit)
    }
  }
  if (linkedChatBare) {
    for (const descBare of activeDescendantsByBare?.get(linkedChatBare) ?? []) {
      const hit = sessionByBareId.get(descBare)
      if (hit && bareId(hit.id) !== linkedChatBare) {
        childCandidates.set(hit.id, hit)
      }
    }
    for (const derived of derivedChildrenByParentBare.get(linkedChatBare) ?? []) {
      if (bareId(derived.id) !== linkedChatBare) {
        childCandidates.set(derived.id, derived)
      }
    }
  }

  const runningWorkers: LiveSession[] = []
  for (const ch of childCandidates.values()) {
    if (isSessionActivelyWorking(ch, store, activeDescendantsByBare)) {
      runningWorkers.push(ch)
    }
  }
  const childSessionIds =
    childCandidates.size > 0
      ? [...childCandidates.values()]
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .map((c) => c.id)
      : []

  const matchedRec = matchedSession ? store.records[matchedSession.id] : undefined
  const hasRunningWorkers = runningWorkers.length > 0
  // High-priority blocking protection: a Needs-you decision card must NEVER be suppressed into `working`
  // solely because its linked chat carries a cross-Bot external wait (`waitingForExternal`) while idle
  // with zero live local workers.
  const matchedOnlyWaitingExternal = Boolean(
    matchedSession &&
      matchedSession.waitingForExternal &&
      matchedSession.rawState !== 'working' &&
      (matchedSession.activeChildCount ?? 0) === 0 &&
      !hasRunningWorkers
  )
  const matchedSessionRunning =
    matchedSession && !matchedOnlyWaitingExternal
      ? isSessionActivelyWorking(matchedSession, store, activeDescendantsByBare)
      : false

  if (matchedSessionRunning || hasRunningWorkers) {
    const waitingForChildren = Boolean(
      hasRunningWorkers || (matchedSession?.activeChildCount ?? 0) > 0 || matchedRec?.waitingForChildren
    )
    const isDirectlyWorking = Boolean(
      matchedSession &&
        (matchedSession.rawState === 'working' || (matchedRec?.bucket === 'working' && !waitingForChildren))
    )
    const earliestWorkerStart = runningWorkers.reduce<number | null>((acc, w) => {
      const wRec = store.records[w.id]
      const ts =
        wRec?.workingSinceAt ??
        (w.stateStartedAt && w.stateStartedAt > 0 ? w.stateStartedAt : w.updatedAt > 0 ? w.updatedAt : null)
      if (!ts) return acc
      return acc === null ? ts : Math.min(acc, ts)
    }, null)
    const workingSinceAt =
      matchedRec?.workingSinceAt ??
      (matchedSession?.stateStartedAt && matchedSession.stateStartedAt > 0
        ? matchedSession.stateStartedAt
        : matchedSession?.rawState === 'working' && matchedSession.updatedAt > 0
          ? matchedSession.updatedAt
          : earliestWorkerStart ??
            (matchedSession?.updatedAt && matchedSession.updatedAt > 0
              ? matchedSession.updatedAt
              : item.updatedAt > 0
                ? item.updatedAt
                : null))

    return {
      bucket: 'working',
      matchedSession,
      linkedChatBare,
      runningWorkers,
      childSessionIds,
      isDirectlyWorking,
      waitingForChildren,
      workingSinceAt
    }
  }

  return {
    bucket: 'review',
    matchedSession,
    linkedChatBare,
    runningWorkers: [],
    childSessionIds: [],
    isDirectlyWorking: false,
    waitingForChildren: false,
    workingSinceAt: null
  }
}

const LEGACY_STAMP_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/

/**
 * Resolves the display title projected onto a session `ReviewCard` without mutating `LiveSession.title`
 * (so `tryClickNativeChat` tab/sidebar matching stays 100% anchored to Orca's native title):
 *  1. User manual locked title (`title-ledger-v1`, locked to current `activeTurn.fingerprint`; unlocks on new turn)
 *  2. AI polished title matching current `activeTurn.fingerprint` (still honoring native sidebar renames in same turn)
 *  3. Instant 0ms `activeTurn.title` when switched into a new concrete turn (or Home Chat waiting for AI)
 *  4. Native `s.title` -> `s.workspace` -> `'未命名对话'`
 */
export function resolveSessionCardDisplayTitle(
  s: Pick<LiveSession, 'title' | 'workspace' | 'isHomeChat' | 'botName'>,
  rec: StoredSessionRecord | undefined,
  ledgerRec?: TitleLedgerRecord
): string {
  const nativeTitle = (s.title || '').trim()
  const cleanNative = stripLegacyStampPrefix(nativeTitle).trim() || nativeTitle
  const curFp = (rec?.activeTurn?.fingerprint || '').trim()
  const activeTurnTitle = (rec?.activeTurn?.title || '').trim()
  const ledgerTitle = (ledgerRec?.title || '').trim()

  if (ledgerRec?.manual && ledgerTitle) {
    const lockedFp = (ledgerRec.manualTurnFingerprint || ledgerRec.turnFingerprint || '').trim()
    if (!lockedFp || !curFp || lockedFp === curFp) {
      return ledgerTitle
    }
  }

  if (ledgerRec && !ledgerRec.manual && ledgerTitle) {
    const ledgerFp = (ledgerRec.turnFingerprint || '').trim()
    const fpMatches = !curFp || !ledgerFp || ledgerFp === curFp
    if (fpMatches) {
      // Only treat native title as a same-turn sidebar manual rename when:
      // 1. Native title was previously synced (not a local-only fallback where native rename failed), OR
      //    native title genuinely changed away from the title observed at write time; AND
      // 2. reconcileSessions already observed `s.title` changing within this turn (`activeTurnTitle === cleanNative`).
      const nativeUnchangedFallback =
        ledgerRec.nativeSynced === false &&
        (!ledgerRec.nativeTitleAtWrite || cleanNative === ledgerRec.nativeTitleAtWrite)
      if (
        !s.isHomeChat &&
        !nativeUnchangedFallback &&
        cleanNative &&
        cleanNative !== ledgerTitle &&
        activeTurnTitle === cleanNative &&
        !LEGACY_STAMP_PREFIX_RE.test(nativeTitle)
      ) {
        return nativeTitle
      }
      return ledgerTitle
    }
  }

  if (activeTurnTitle && !isGenericTurnTitle(activeTurnTitle, s.botName)) {
    if (s.isHomeChat) {
      if (isGenericTurnTitle(cleanNative, s.botName)) {
        return activeTurnTitle
      }
    } else {
      const ledgerFpStale = Boolean(ledgerRec?.turnFingerprint && curFp && ledgerRec.turnFingerprint !== curFp)
      const divergedFromNative = Boolean(cleanNative && activeTurnTitle !== cleanNative)
      if (ledgerFpStale || divergedFromNative || !nativeTitle) {
        return activeTurnTitle
      }
    }
  }

  return s.title || s.workspace || '未命名对话'
}

export interface BuildCardsOptions {
  itemReplyRoutes?: ReadonlyMap<string, NeedsYouReplyRoute>
  locale?: Locale
}

export function buildCards(
  store: PersistedReviewStore,
  sessions: readonly LiveSession[],
  hiddenWorkspaces: readonly string[],
  needsYouItems: readonly NeedsYouItem[] = [],
  titleLedger?: Readonly<Record<string, TitleLedgerRecord>>,
  options?: BuildCardsOptions
): {
  cards: ReviewCard[]
  archivedCards: ReviewCard[]
  workspaces: WorkspaceOption[]
  counts: { review: number; needsDecision: number; working: number; snoozed: number; done: number }
} {
  const cards: ReviewCard[] = []
  const archivedCards: ReviewCard[] = []
  const wsMap = new Map<string, WorkspaceOption>()
  const sessionByBareId = new Map<string, LiveSession>()
  const derivedChildrenByParentBare = new Map<string, LiveSession[]>()
  const activeDescendantsByBare = computeActiveDescendantsByBareId(sessions)
  for (const s of sessions) {
    sessionByBareId.set(bareId(s.id), s)
  }
  for (const s of sessions) {
    if (!s.parentSessionId) continue
    const pb = bareId(s.parentSessionId)
    if (!pb || pb === bareId(s.id)) continue
    const rec = store.records[s.id]
    const sb = bareId(s.id)
    const isActiveChild =
      s.rawState === 'working' ||
      s.rawState === 'blocked' ||
      s.rawState === 'waiting' ||
      (s.activeChildCount ?? 0) > 0 ||
      (activeDescendantsByBare.get(sb)?.size ?? 0) > 0
    const isUnackedFailedChild = Boolean(s.interruption) && (!rec || rec.bucket === 'review')
    if (!isActiveChild && !isUnackedFailedChild) continue
    const list = derivedChildrenByParentBare.get(pb) ?? []
    list.push(s)
    derivedChildrenByParentBare.set(pb, list)
  }

  const activeNeedsYouChatIds = new Set<string>()
  const triagedNeedsYouBaselineByChat = new Map<string, number>()
  const workingNeedsYouChatIds = new Set<string>()
  const seenItemIds = new Set<string>()
  for (const item of needsYouItems) {
    if (!item?.id || seenItemIds.has(item.id)) continue
    if (isWorkspaceHidden(item.botName, hiddenWorkspaces)) continue
    seenItemIds.add(item.id)

    const resolved = resolveNeedsYouItemRuntime(
      item,
      store,
      sessions,
      sessionByBareId,
      derivedChildrenByParentBare,
      activeDescendantsByBare
    )
    const { matchedSession, linkedChatBare } = resolved
    const itemBucket = resolved.bucket
    const triage = store.itemTriage?.[item.id]
    if (linkedChatBare) {
      if (itemBucket === 'review' || itemBucket === 'working') {
        activeNeedsYouChatIds.add(linkedChatBare)
        if (itemBucket === 'working') {
          workingNeedsYouChatIds.add(linkedChatBare)
        }
      } else {
        const triageBaselineAt = Math.max(
          item.updatedAt || 0,
          triage?.snooze?.snoozedAt || 0,
          triage?.completedAt || 0,
          triage?.archivedAt || 0
        )
        const prevBaseline = triagedNeedsYouBaselineByChat.get(linkedChatBare) ?? 0
        triagedNeedsYouBaselineByChat.set(linkedChatBare, Math.max(prevBaseline, triageBaselineAt))
      }
    }
    const primaryQuestion = item.questions[0]?.prompt || item.questionSummary || ''
    const previewSource = primaryQuestion || item.context || ''
    const isArchivedItem = itemBucket === 'done' && Boolean(triage?.archivedAt && triage.archivedAt > 0)
    const itemIsWorking = itemBucket === 'working'
    const itemActiveChildCount = itemIsWorking
      ? Math.max(matchedSession?.activeChildCount ?? 0, resolved.runningWorkers.length)
      : 0
    const itemWorkingPhase = itemIsWorking
      ? resolved.waitingForChildren && !resolved.isDirectlyWorking
        ? ('waiting_children' as const)
        : matchedSession?.activeToolName
          ? ('executing' as const)
          : ('thinking' as const)
      : undefined
    const itemPromptDerived = itemIsWorking
      ? getDerivedPromptPreview(matchedSession?.prompt || previewSource)
      : null
    const resolvedChatId = item.chatId || matchedSession?.id
    const itemReplyRoute = options?.itemReplyRoutes?.get(item.id)

    const itemCard: ReviewCard = {
      id: item.id,
      kind: 'item',
      agent: matchedSession?.agent || resolved.runningWorkers[0]?.agent || 'antigravity',
      rawState: itemIsWorking ? (resolved.isDirectlyWorking ? 'working' : 'done') : 'waiting',
      bucket: itemBucket,
      needsDecision: true,
      activeChildCount: itemActiveChildCount,
      waitingForChildren: itemIsWorking && resolved.waitingForChildren,
      ...(itemWorkingPhase ? { workingPhase: itemWorkingPhase } : {}),
      ...(itemIsWorking && matchedSession?.activeToolName ? { activeToolName: matchedSession.activeToolName } : {}),
      ...(itemIsWorking && resolved.childSessionIds.length > 0 ? { childSessionIds: resolved.childSessionIds } : {}),
      worktreeId: matchedSession?.worktreeId || `bot:${item.botName}`,
      workspace: item.botName,
      repo: 'Bots',
      paneKey: matchedSession?.paneKey || '',
      isBotChat: true,
      ...(matchedSession?.isHomeChat ? { isHomeChat: true } : {}),
      ...(matchedSession?.taskSteps && matchedSession.taskSteps.length > 0
        ? { taskSteps: matchedSession.taskSteps }
        : {}),
      botName: item.botName,
      title: item.title,
      replyPreview: compactReply(previewSource, 160),
      ...(itemPromptDerived?.preview ? { promptPreview: itemPromptDerived.preview } : {}),
      ...(itemPromptDerived?.truncated ? { promptTruncated: true } : {}),
      ...(item.number > 0 ? { itemNumber: item.number } : {}),
      ...(item.uid ? { itemUid: item.uid } : {}),
      ...(resolvedChatId ? { itemChatId: resolvedChatId } : {}),
      ...(item.chatTitle ? { itemChatTitle: item.chatTitle } : {}),
      ...(item.context ? { itemContext: item.context } : {}),
      itemQuestions: item.questions,
      itemVersion: item.version,
      ...(itemReplyRoute ? { itemReplyRoute } : {}),
      updatedAt: item.updatedAt,
      workingSinceAt: itemIsWorking ? resolved.workingSinceAt : null,
      reviewSinceAt: itemBucket === 'review' ? item.updatedAt : null,
      completedAt: itemBucket === 'done' ? (triage?.completedAt ?? item.updatedAt) : null,
      ...(isArchivedItem ? { archivedAt: triage!.archivedAt } : {}),
      snooze:
        itemBucket === 'snoozed' && triage?.snooze
          ? {
              mode: triage.snooze.mode,
              snoozedAt: triage.snooze.snoozedAt,
              untilAt: triage.snooze.untilAt
            }
          : null
    }
    if (isArchivedItem) {
      archivedCards.push(itemCard)
    } else {
      cards.push(itemCard)
    }

    const ws = wsMap.get(item.botName) ?? {
      name: item.botName,
      repo: 'Bots',
      reviewCount: 0,
      workingCount: 0,
      snoozedCount: 0
    }
    if (itemBucket === 'review') ws.reviewCount += 1
    if (itemBucket === 'working') ws.workingCount += 1
    if (itemBucket === 'snoozed') ws.snoozedCount += 1
    wsMap.set(item.botName, ws)
  }

  const seenSessionBareIds = new Set<string>()
  for (const s of sessions) {
    if (isWorkspaceHidden(s.workspace, hiddenWorkspaces)) continue
    const sessionBare = bareId(s.id)
    if (sessionBare && seenSessionBareIds.has(sessionBare)) continue
    if (sessionBare) seenSessionBareIds.add(sessionBare)
    const rec = store.records[s.id]
    const effectiveDescBareIds = sessionBare ? activeDescendantsByBare.get(sessionBare) : undefined
    const activeChildCount = Math.max(s.activeChildCount ?? 0, effectiveDescBareIds?.size ?? 0)
    const hasExternalWait = Boolean(s.waitingForExternal) && !activeNeedsYouChatIds.has(sessionBare)
    const bucket: ReviewBucket = rec
      ? rec.bucket
      : s.rawState === 'working' || activeChildCount > 0 || hasExternalWait
        ? 'working'
        : 'review'
    if (bucket === 'review') {
      if (activeNeedsYouChatIds.has(sessionBare)) {
        continue
      }
      const triagedBaselineAt = triagedNeedsYouBaselineByChat.get(sessionBare)
      if (triagedBaselineAt !== undefined) {
        const hasNewerTurnAfterTriage =
          Boolean(rec) &&
          ((rec.lastHumanPromptAt ?? 0) > triagedBaselineAt ||
            (s.updatedAt || 0) > triagedBaselineAt ||
            (rec.manualReopenAt ?? 0) > triagedBaselineAt)
        if (!hasNewerTurnAfterTriage) {
          continue
        }
      }
    }
    if (bucket === 'working' && workingNeedsYouChatIds.has(sessionBare)) {
      continue
    }
    if (
      bucket === 'working' &&
      activeNeedsYouChatIds.has(sessionBare) &&
      !workingNeedsYouChatIds.has(sessionBare) &&
      s.rawState !== 'working' &&
      activeChildCount === 0
    ) {
      continue
    }
    // Keep `done` focused on top-level human/Bot conversations: hide completed subordinate dispatched workers
    // that were never directly taken over by a human (they still show under their parent while `working`).
    const hadHumanInteraction =
      Boolean(rec?.pendingHumanTurn) ||
      Boolean(rec?.lastHumanPromptAt && rec.lastHumanPromptAt > 0) ||
      Boolean(rec?.manualReopenAt && rec.manualReopenAt > 0)
    const isCompletedSubordinateWorker =
      bucket === 'done' &&
      !s.isBotChat &&
      !hadHumanInteraction &&
      !s.interruption &&
      Boolean(s.hasLiveParent || s.isDispatchedWorkerPrompt || s.isSupervisedWorker)
    if (isCompletedSubordinateWorker) {
      continue
    }
    const needsDecision = s.rawState === 'blocked' || s.rawState === 'waiting'
    const waitingForChildren =
      bucket === 'working' && (activeChildCount > 0 || hasExternalWait || Boolean(rec?.waitingForChildren))
    const delegatedReviewerName =
      bucket === 'working' && !rec?.pendingHumanTurn ? s.delegatedReviewerName : undefined
    const promptDerived = getDerivedPromptPreview(s.prompt)
    const replyDerived = getDerivedReplyPreview(s.lastAssistantMessage)
    const normHash = replyDerived.normHash
    const promptPreview = promptDerived.preview
    const replyPreview = replyDerived.preview
    const promptTruncated = promptDerived.truncated
    const replyTruncated = replyDerived.truncated
    const parentSess = s.parentSessionId ? sessionByBareId.get(bareId(s.parentSessionId)) : undefined
    const resolvedParentId = parentSess?.id
    const resolvedParentTitle =
      s.parentSessionTitle || (parentSess ? parentSess.botName || parentSess.title || parentSess.workspace : undefined)
    const childCandidates = new Map<string, LiveSession>()
    for (const cid of s.activeChildSessionIds ?? []) {
      const hit = sessionByBareId.get(bareId(cid))
      if (hit && bareId(hit.id) !== bareId(s.id)) childCandidates.set(hit.id, hit)
    }
    for (const descBare of effectiveDescBareIds ?? []) {
      const hit = sessionByBareId.get(descBare)
      if (hit && bareId(hit.id) !== bareId(s.id)) childCandidates.set(hit.id, hit)
    }
    for (const derived of derivedChildrenByParentBare.get(bareId(s.id)) ?? []) {
      if (bareId(derived.id) !== bareId(s.id)) childCandidates.set(derived.id, derived)
    }
    const childSessionIds =
      childCandidates.size > 0
        ? [...childCandidates.values()]
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .map((c) => c.id)
        : undefined

    const workingPhase =
      bucket === 'working'
        ? waitingForChildren && s.rawState !== 'working'
          ? ('waiting_children' as const)
          : s.activeToolName
            ? ('executing' as const)
            : ('thinking' as const)
        : undefined

    const isArchivedDone = bucket === 'done' && Boolean(rec?.archivedAt && rec.archivedAt > 0)
    // Keep own interruption & switcher info on stopped parents waiting on live children; only hide while the node itself is running or in optimistic quick-reply grace.
    const canShowInterruption = s.rawState !== 'working' && !(bucket === 'working' && rec?.pendingReplyAt != null)
    const normalizedInterruption =
      canShowInterruption && s.interruption
        ? normalizeQuotaInterruption(s.interruption, options?.locale)
        : undefined
    const isSystemNotice = isSystemNoticeSession(s)
    const resumeSwitchInfo =
      canShowInterruption && normalizedInterruption ? classifyResumeSwitch(s, sessionByBareId) : null
    const card: ReviewCard = {
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      rawState: s.rawState,
      bucket,
      needsDecision,
      activeChildCount,
      waitingForChildren,
      ...(bucket === 'working' && hasExternalWait ? { waitingForExternal: true } : {}),
      ...(workingPhase ? { workingPhase } : {}),
      ...(bucket === 'working' && s.activeToolName ? { activeToolName: s.activeToolName } : {}),
      ...(needsDecision && s.pendingQuestions && s.pendingQuestions.length > 0
        ? { pendingQuestions: s.pendingQuestions }
        : {}),
      ...(s.taskSteps && s.taskSteps.length > 0 ? { taskSteps: s.taskSteps } : {}),
      ...(normalizedInterruption ? { interruption: normalizedInterruption } : {}),
      ...(resumeSwitchInfo ? { resumeSwitch: resumeSwitchInfo.support } : {}),
      ...(resumeSwitchInfo?.coordinator ? { resumeCoordinator: resumeSwitchInfo.coordinator } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(resolvedParentId ? { parentSessionId: resolvedParentId } : {}),
      ...(resolvedParentTitle && resolvedParentId ? { parentSessionTitle: resolvedParentTitle } : {}),
      ...(childSessionIds ? { childSessionIds } : {}),
      worktreeId: s.worktreeId,
      workspace: s.workspace,
      repo: s.repo,
      paneKey: s.paneKey,
      ...(s.isBotChat ? { isBotChat: true } : {}),
      ...(s.isHomeChat ? { isHomeChat: true } : {}),
      ...(s.botName ? { botName: s.botName } : {}),
      ...(isSystemNotice ? { isSystemNotice: true } : {}),
      title: resolveSessionCardDisplayTitle(s, rec, sessionBare ? titleLedger?.[sessionBare] : undefined),
      replyPreview,
      ...(promptPreview ? { promptPreview } : {}),
      ...(replyTruncated ? { replyTruncated: true } : {}),
      ...(promptTruncated ? { promptTruncated: true } : {}),
      ...(normHash ? { replyHash: normHash } : {}),
      updatedAt: s.updatedAt,
      workingSinceAt:
        bucket === 'working'
          ? (rec?.workingSinceAt ??
              (s.stateStartedAt && s.stateStartedAt > 0 ? s.stateStartedAt : s.updatedAt > 0 ? s.updatedAt : null))
          : null,
      reviewSinceAt: rec?.reviewSinceAt ?? null,
      completedAt: rec?.completedAt ?? null,
      ...(isArchivedDone ? { archivedAt: rec!.archivedAt } : {}),
      snooze:
        bucket === 'snoozed' && rec?.snooze
          ? {
              mode: rec.snooze.mode,
              snoozedAt: rec.snooze.snoozedAt,
              untilAt: rec.snooze.untilAt
            }
          : null
    }
    if (isArchivedDone) {
      archivedCards.push(card)
    } else {
      cards.push(card)
    }

    const ws = wsMap.get(s.workspace) ?? {
      name: s.workspace,
      repo: s.repo,
      reviewCount: 0,
      workingCount: 0,
      snoozedCount: 0
    }
    if (bucket === 'review') ws.reviewCount += 1
    if (bucket === 'working') ws.workingCount += 1
    if (bucket === 'snoozed') ws.snoozedCount += 1
    wsMap.set(s.workspace, ws)
  }

  // Emit historical completed-turn snapshot cards into `done` (or `archivedCards`),
  // strictly deduplicating against the source session's currently displayed turn.
  for (const snap of Object.values(store.turnSnapshots ?? {})) {
    if (!snap?.id || !snap.replyPreview) continue
    if (isWorkspaceHidden(snap.workspace, hiddenWorkspaces)) continue
    const live = sessionByBareId.get(bareId(snap.sessionId))
    const liveRec = live ? store.records[live.id] : store.records[snap.sessionId]
    if (liveRec?.activeTurn?.fingerprint === snap.turnFingerprint) continue
    if (live) {
      const liveNormHash = normalizeReplyHash(live.lastAssistantMessage)
      if (snap.replyHash && (liveNormHash === snap.replyHash || liveRec?.lastReplyHash === snap.replyHash)) {
        continue
      }
    }

    const isArchivedSnap = Boolean(snap.archivedAt && snap.archivedAt > 0)
    const snapReplyDerived = getDerivedSnapReply(snap.replyPreview)
    const snapCard: ReviewCard = {
      id: snap.id,
      kind: 'chat',
      agent: snap.agent || live?.agent || 'agent',
      rawState: 'done',
      bucket: 'done',
      needsDecision: false,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: snap.worktreeId || live?.worktreeId || '',
      workspace: snap.workspace || live?.workspace || '未分组工作区',
      repo: snap.repo || live?.repo || '',
      paneKey: '',
      ...(snap.isBotChat || live?.isBotChat ? { isBotChat: true } : {}),
      ...(snap.botName || live?.botName ? { botName: snap.botName || live?.botName } : {}),
      isTurnSnapshot: true,
      sourceSessionId: snap.sessionId,
      title: snap.title || '历史回合',
      replyPreview: snapReplyDerived.preview,
      ...(snap.promptPreview ? { promptPreview: snap.promptPreview } : {}),
      ...(snapReplyDerived.truncated ? { replyTruncated: true } : {}),
      ...(snap.promptPreview && isTruncatedPreviewText(snap.promptPreview) ? { promptTruncated: true } : {}),
      ...(snap.replyHash ? { replyHash: snap.replyHash } : {}),
      updatedAt: snap.completedAt,
      workingSinceAt: null,
      reviewSinceAt: null,
      completedAt: snap.completedAt,
      ...(isArchivedSnap ? { archivedAt: snap.archivedAt } : {}),
      snooze: null
    }
    if (isArchivedSnap) {
      archivedCards.push(snapCard)
    } else {
      cards.push(snapCard)
    }
    if (!wsMap.has(snapCard.workspace)) {
      wsMap.set(snapCard.workspace, {
        name: snapCard.workspace,
        repo: snapCard.repo,
        reviewCount: 0,
        workingCount: 0,
        snoozedCount: 0
      })
    }
  }

  const compareWorkingStable = (a: ReviewCard, b: ReviewCard): number => {
    const aTs = a.workingSinceAt ?? a.updatedAt ?? 0
    const bTs = b.workingSinceAt ?? b.updatedAt ?? 0
    if (bTs !== aTs) return bTs - aTs
    return a.id.localeCompare(b.id)
  }

  const sortWorkingTopologically = (workingList: ReviewCard[]): ReviewCard[] => {
    if (workingList.length <= 1) return workingList
    const byBare = new Map<string, ReviewCard>()
    for (const c of workingList) {
      byBare.set(bareId(c.id), c)
      if (c.kind === 'item' && c.itemChatId) {
        const chatBare = bareId(c.itemChatId)
        if (chatBare && !byBare.has(chatBare)) {
          byBare.set(chatBare, c)
        }
      }
    }
    const childrenByParent = new Map<string, ReviewCard[]>()
    const roots: ReviewCard[] = []
    for (const c of workingList) {
      const pb = c.parentSessionId ? bareId(c.parentSessionId) : ''
      const parentCard = pb ? byBare.get(pb) : undefined
      if (parentCard && bareId(parentCard.id) !== bareId(c.id)) {
        const parentKey = bareId(parentCard.id)
        const list = childrenByParent.get(parentKey) ?? []
        list.push(c)
        childrenByParent.set(parentKey, list)
      } else {
        roots.push(c)
      }
    }
    roots.sort(compareWorkingStable)
    for (const list of childrenByParent.values()) {
      list.sort(compareWorkingStable)
    }

    const ordered: ReviewCard[] = []
    const visited = new Set<string>()
    const visit = (card: ReviewCard): void => {
      const key = bareId(card.id)
      if (visited.has(key)) return
      visited.add(key)
      ordered.push(card)
      for (const child of childrenByParent.get(key) ?? []) {
        visit(child)
      }
    }
    for (const r of roots) visit(r)
    const remaining = workingList.filter((c) => !visited.has(bareId(c.id))).sort(compareWorkingStable)
    for (const rem of remaining) visit(rem)
    return ordered
  }

  const reviewCardsSorted = cards
    .filter((c) => c.bucket === 'review')
    .sort((a, b) => {
      const aArrival = a.reviewSinceAt ?? a.updatedAt ?? 0
      const bArrival = b.reviewSinceAt ?? b.updatedAt ?? 0
      if (bArrival !== aArrival) return bArrival - aArrival
      const bUpd = b.updatedAt ?? 0
      const aUpd = a.updatedAt ?? 0
      if (bUpd !== aUpd) return bUpd - aUpd
      return a.id.localeCompare(b.id)
    })
  const workingCardsSorted = sortWorkingTopologically(cards.filter((c) => c.bucket === 'working'))
  const snoozedCardsSorted = cards
    .filter((c) => c.bucket === 'snoozed')
    .sort((a, b) => {
      const aUntil = a.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      const bUntil = b.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      if (aUntil !== bUntil) return aUntil - bUntil
      const aTs = a.snooze?.snoozedAt ?? a.updatedAt
      const bTs = b.snooze?.snoozedAt ?? b.updatedAt
      if (bTs !== aTs) return bTs - aTs
      return a.id.localeCompare(b.id)
    })
  const doneCardsSorted = cards
    .filter((c) => c.bucket === 'done')
    .sort((a, b) => {
      const aTs = a.completedAt ?? a.updatedAt
      const bTs = b.completedAt ?? b.updatedAt
      if (bTs !== aTs) return bTs - aTs
      return a.id.localeCompare(b.id)
    })

  // Keep global bucket order deterministic: review -> working -> snoozed -> done.
  const orderedCards = [
    ...reviewCardsSorted,
    ...workingCardsSorted,
    ...snoozedCardsSorted,
    ...doneCardsSorted
  ]

  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    if (b.snoozedCount !== a.snoozedCount) return b.snoozedCount - a.snoozedCount
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  const counts = { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 0 }
  for (const c of orderedCards) {
    counts[c.bucket] += 1
    if (c.bucket === 'review' && c.needsDecision) counts.needsDecision += 1
  }

  archivedCards.sort(
    (a, b) => (b.archivedAt ?? b.completedAt ?? b.updatedAt) - (a.archivedAt ?? a.completedAt ?? a.updatedAt)
  )

  return { cards: orderedCards, archivedCards, workspaces, counts }
}

// ---------------------------------------------------------------------------------------------
// Storage byte budget (v0.6.14): Orca refuses any storage value > 262,144 bytes. The review store
// grows by one full record per session ever seen, so it is fitted under the 200 KiB safe budget
// on every write. Only the PERSISTED copy is fitted; the in-memory store stays complete, so the
// reconcile `dirty` bit and zero-idle-write invariant are unaffected.
// ---------------------------------------------------------------------------------------------

/** Title length kept on cold (compacted) `done` anchors once the store is over budget. */
export const STORAGE_COLD_TITLE_MAX_CHARS = 24

export interface ReviewStoreFitReport {
  originalBytes: number
  /** Bytes after the lossless sparse encoding (tier 1). */
  sparseBytes: number
  finalBytes: number
  budgetBytes: number
  /** Cold `done` records reduced to minimal ack anchors (tier 2). */
  compactedDone: number
  /** Non-archived `done` records removed, oldest first (tier 3). */
  droppedDone: number
  /** Archived `done` records removed, oldest first (tier 4, last resort). */
  droppedArchivedDone: number
  /** Active (`review`/`working`/`snoozed`) records whose fallback title was shortened (tier 5). */
  trimmedActiveTitles: number
  /** Historical completed-turn snapshots dropped oldest-first to stay within budget. */
  droppedTurnSnapshots?: number
  withinBudget: boolean
}

function stripEmptyFields(obj: object): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === false || v === '') continue
    out[k] = v
  }
  return out
}

/**
 * Lossless sparse encoding of one record: `normalizeRecord(toSparseStoredRecord(r))` equals
 * `normalizeRecord(r)`. Drops null/false/'' fields (normalizeRecord restores them as defaults) and
 * the legacy `completedTurnAt`/`completedReplyHash` mirrors, which normalizeRecord re-derives from
 * `ackCursor` whenever one is present.
 */
export function toSparseStoredRecord(rec: StoredSessionRecord): StoredSessionRecord {
  const out = stripEmptyFields(rec)
  if (rec.ackCursor) {
    delete out.completedTurnAt
    delete out.completedReplyHash
    out.ackCursor = stripEmptyFields(rec.ackCursor)
  }
  if (rec.snooze) out.snooze = stripEmptyFields(rec.snooze)
  if (rec.activeTurn) out.activeTurn = stripEmptyFields(rec.activeTurn)
  return out as unknown as StoredSessionRecord
}

function coldOrder(a: StoredSessionRecord, b: StoredSessionRecord): number {
  return (
    (a.lastUpdatedAt || 0) - (b.lastUpdatedAt || 0) ||
    (a.lastSeenAt || 0) - (b.lastSeenAt || 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

function truncateTitle(title: string | undefined, maxChars: number): string | undefined {
  if (!title) return title
  const chars = Array.from(title)
  return chars.length <= maxChars ? title : `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/**
 * Deterministically fits the review store under `budgetBytes` (UTF-8 bytes of its JSON):
 *  1. lossless sparse encoding of every record (always applied);
 *  2. oldest-first: cold `done` records -> minimal ack anchors (ackCursor/archivedAt/title kept,
 *     so they can never resurrect on an unchanged reply) with a shortened title;
 *  3. oldest-first: drop non-archived `done` records;
 *  4. oldest-first: drop archived `done` records (last resort before giving up);
 *  5. shorten fallback titles on active records.
 * `review` / `working` / `snoozed` records (with ack cursors, snoozes and decisions) are NEVER
 * dropped. Returns a new object; the input is not mutated.
 */
export function fitReviewStoreForStorageWithReport(
  store: PersistedReviewStore,
  budgetBytes: number
): { store: PersistedReviewStore; report: ReviewStoreFitReport } {
  const originalBytes = measureJsonBytes(store)
  const sparseRecords: Record<string, StoredSessionRecord> = {}
  for (const [id, rec] of Object.entries(store.records)) sparseRecords[id] = toSparseStoredRecord(rec)

  let fittedSnapshots: Record<string, CompletedTurnSnapshot> = {}
  for (const [id, snap] of Object.entries(store.turnSnapshots ?? {})) {
    fittedSnapshots[id] = stripEmptyFields(snap) as unknown as CompletedTurnSnapshot
  }

  const fittedItemTriage: Record<string, StoredItemTriageRecord> = {}
  for (const [id, entry] of Object.entries(store.itemTriage ?? {})) {
    const out = stripEmptyFields(entry)
    if (entry.snooze) out.snooze = stripEmptyFields(entry.snooze)
    fittedItemTriage[id] = out as unknown as StoredItemTriageRecord
  }

  const wrapWith = (
    records: Record<string, StoredSessionRecord>,
    snaps: Record<string, CompletedTurnSnapshot>
  ): PersistedReviewStore => ({
    version: 2,
    bootstrapped: store.bootstrapped,
    ...(store.migratedFromLegacyV1 ? { migratedFromLegacyV1: true } : {}),
    ...(store.nonOwnerTurnSnapshotsCleanedV1 ? { nonOwnerTurnSnapshotsCleanedV1: true } : {}),
    records,
    ...(Object.keys(snaps).length > 0 ? { turnSnapshots: snaps } : {}),
    ...(Object.keys(fittedItemTriage).length > 0 ? { itemTriage: fittedItemTriage } : {})
  })

  let droppedTurnSnapshots = 0
  if (Object.keys(fittedSnapshots).length > 0 && measureJsonBytes(wrapWith(sparseRecords, fittedSnapshots)) > budgetBytes) {
    const snapOrder = Object.entries(fittedSnapshots).sort(([, a], [, b]) => {
      const aArch = a.archivedAt ? 0 : 1
      const bArch = b.archivedAt ? 0 : 1
      if (aArch !== bArch) return aArch - bArch
      return (a.completedAt || 0) - (b.completedAt || 0) || a.id.localeCompare(b.id)
    })
    const remainingSnaps: Record<string, CompletedTurnSnapshot> = { ...fittedSnapshots }
    for (const [id] of snapOrder) {
      if (measureJsonBytes(wrapWith(sparseRecords, remainingSnaps)) <= budgetBytes) break
      delete remainingSnaps[id]
      droppedTurnSnapshots += 1
    }
    fittedSnapshots = remainingSnaps
  }

  const wrap = (records: Record<string, StoredSessionRecord>): PersistedReviewStore =>
    wrapWith(records, fittedSnapshots)
  const sizer = new JsonRecordMapSizer<StoredSessionRecord>(wrap, sparseRecords)
  const sparseBytes = measureJsonBytes(wrapWith(sparseRecords, store.turnSnapshots ?? {}))
  const report: ReviewStoreFitReport = {
    originalBytes,
    sparseBytes,
    finalBytes: sizer.totalBytes,
    budgetBytes,
    compactedDone: 0,
    droppedDone: 0,
    droppedArchivedDone: 0,
    trimmedActiveTitles: 0,
    ...(droppedTurnSnapshots > 0 ? { droppedTurnSnapshots } : {}),
    withinBudget: sizer.totalBytes <= budgetBytes
  }
  const over = (): boolean => sizer.totalBytes > budgetBytes

  if (over()) {
    const coldDone = Object.entries(store.records)
      .filter(([, rec]) => rec.bucket === 'done')
      .sort(([, a], [, b]) => coldOrder(a, b))

    // Tier 2: compact cold done records to minimal anchors.
    for (const [id, rec] of coldDone) {
      if (!over()) break
      const anchor = compactOfflineDoneRecord(rec)
      const title = truncateTitle(anchor.title, STORAGE_COLD_TITLE_MAX_CHARS)
      const next = toSparseStoredRecord({ ...anchor, ...(title ? { title } : {}) })
      const before = sizer.totalBytes
      sizer.replace(id, next)
      if (sizer.totalBytes < before) report.compactedDone += 1
    }
    // Tier 3: drop non-archived done records, oldest first.
    for (const [id, rec] of coldDone) {
      if (!over()) break
      if (rec.archivedAt) continue
      sizer.remove(id)
      report.droppedDone += 1
    }
    // Tier 4: drop archived done records, oldest first.
    for (const [id, rec] of coldDone) {
      if (!over()) break
      if (!rec.archivedAt || sizer.get(id) === undefined) continue
      sizer.remove(id)
      report.droppedArchivedDone += 1
    }
    // Tier 5: shorten fallback titles on the remaining active records.
    if (over()) {
      const active = Object.entries(store.records)
        .filter(([id, rec]) => rec.bucket !== 'done' && sizer.get(id) !== undefined)
        .sort(([, a], [, b]) => coldOrder(a, b))
      for (const [id, rec] of active) {
        if (!over()) break
        const title = truncateTitle(rec.title, STORAGE_COLD_TITLE_MAX_CHARS)
        if (title === rec.title) continue
        sizer.replace(id, toSparseStoredRecord({ ...rec, ...(title ? { title } : {}) }))
        report.trimmedActiveTitles += 1
      }
    }
  }

  const fitted = sizer.build() as PersistedReviewStore
  report.finalBytes = measureJsonBytes(fitted)
  report.withinBudget = report.finalBytes <= budgetBytes
  return { store: fitted, report }
}

/** `StorageFitFn` adapter for `safeStorageSet(STORE_KEY, ...)`. */
export function fitReviewStoreForStorage(
  store: PersistedReviewStore,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): PersistedReviewStore {
  return fitReviewStoreForStorageWithReport(store, budgetBytes).store
}
