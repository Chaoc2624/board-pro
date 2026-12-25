// Board Pro state & projection bridge over the Path B pure domain SSOT (`src/domain/`).
//
// Design invariants:
// 1. Single source of truth: all liveness / health / attention / DAG derivation runs strictly in
//    `deriveBoardModel` (`src/domain/engine.ts`) and view projection strictly in `projectBoardModel`.
// 2. Zero derived persistence: user mutations write ONLY to `UserIntentLedger` (`triage-ledger-v3`)
//    and `TurnHistoryStoreV3` (`turn-history-v3`). No derived buckets, waiting flags, or sticky parents.
// 3. Zero post-hoc card swallowing & strict `turn_history` isolation: `cards` contains ONLY
//    `cardType: 'session' | 'decision'`; historical turns live exclusively in `turnHistoryCards`.

import { isSystemNoticeSession } from './batchRelay'
import {
  ackDecisionInLedger,
  ackSessionInLedger,
  archiveDecisionInLedger,
  archiveSessionInLedger,
  createEmptyCarryState,
  dedupeHistoricalTurns,
  deriveBoardModel,
  emptyLedgerV3,
  emptyTurnHistoryV3,
  forceCompleteWorkingSessionInLedger,
  hasNewReplySince,
  hashDomainText,
  isRunningLiveness,
  isSameAckedInterruptionSig,
  isSilentDomainReply,
  markSessionReadInLedger,
  mergeIntentAckCursor,
  normalizeBareSessionId,
  normalizeDomainReplyHash,
  projectBoardModel,
  reopenSessionInLedger,
  snoozeDecisionInLedger,
  snoozeSessionInLedger,
  TIMESTAMP_JITTER_MS,
  type ActiveTurnTracker,
  type BoardModel,
  type BoardProjection,
  type DecisionCard,
  type DecisionIntentRecord,
  type DeriveOptions,
  type DeriveResult,
  type EngineCarryState,
  type ExecutionTree,
  type HistoricalTurn,
  type IntentAckCursor,
  type IntentSnooze,
  type IntentWorkingDismissal,
  type RawNeedsYouItemFact,
  type RawSessionFact,
  type RawWorldSnapshot,
  type SessionCard,
  type SessionEntity,
  type SessionIntentRecord,
  type TurnHistoryCard,
  type TurnHistoryStoreV3,
  type UserIntentLedger
} from './domain/index'
import type { Locale } from './i18n/index'
import type {
  ActiveBgTaskItem,
  BoardSnapshotCounts,
  LiveSession,
  NeedsYouItem,
  NeedsYouQuestion,
  NeedsYouReplyRoute,
  RawAgentState,
  ResumeHandoffInfo,
  ReviewBucket,
  ReviewCard,
  SessionInterruption,
  SnoozeModeSetting,
  TaskStepItem,
  WorkingPhase,
  WorkspaceOption
} from './protocol'
import { normalizeQuotaInterruption } from './quotaErrors'
import { computeDoneAuthoritativeCounts } from './donePagination'
import { classifyResumeSwitch } from './resumeSwitch'
import {
  computeHomeChatTurnFingerprint,
  isVagueOpeningMessage,
  stripLeadingSystemHints,
  stripLegacyStampPrefix,
  type TitleLedgerRecord
} from './titler'

// --- Pure Hash, Text & Filter Utilities (shared across collector, worklog, command room, worker) ---

export const CARD_PROMPT_PREVIEW_MAX = 240
export const CARD_REPLY_PREVIEW_MAX = 220

export function hashText(text: string): string {
  return hashDomainText(text)
}

export function isSilentReply(text: string | null | undefined): boolean {
  return isSilentDomainReply(text)
}

export function normalizeReplyHash(text: string | null | undefined): string {
  return normalizeDomainReplyHash(text)
}

export function interruptionSignature(session: Pick<LiveSession, 'interruption' | 'updatedAt' | 'lastAssistantMessage'>): string | null {
  if (!session.interruption) return null
  const normHash = normalizeReplyHash(session.lastAssistantMessage)
  return `${session.interruption.kind}|${session.updatedAt || 0}|${normHash}`
}

export function isSameAckedInterruption(
  ackedSig?: string | null,
  currentSig?: string | null
): boolean {
  return isSameAckedInterruptionSig(ackedSig, currentSig)
}

export function mergeAckCursor(
  prev: IntentAckCursor | null | undefined,
  next: IntentAckCursor | null | undefined
): IntentAckCursor | null {
  return mergeIntentAckCursor(prev, next)
}

/**
 * Pure SSOT predicate: returns true only while a persisted `ResumeHandoffInfo` still describes
 * the source session's handed-off turn (prevents stale "handed off" badges and false
 * `already_handed_off` batch-relay exclusions once the session moves on to a new turn).
 */
export function isHandoffActiveForSession(
  session: Pick<
    SessionEntity,
    | 'liveness'
    | 'health'
    | 'updatedAt'
    | 'normalizedReplyHash'
    | 'replyHash'
    | 'turnFingerprint'
  >,
  handoff: ResumeHandoffInfo | null | undefined
): boolean {
  if (!handoff) return false

  if (session.liveness === 'running_self') return false

  const hasOriginBaseline =
    handoff.originUpdatedAt !== undefined ||
    handoff.originReplyHash !== undefined ||
    handoff.originRawReplyHash !== undefined ||
    handoff.originInterruptionSig !== undefined ||
    handoff.originTurnFingerprint !== undefined

  if (!hasOriginBaseline) {
    if (session.health.kind === 'ok' && session.updatedAt > handoff.at + TIMESTAMP_JITTER_MS) {
      return false
    }
    return true
  }

  const originFp = (handoff.originTurnFingerprint ?? '').trim()
  const currentFp = (session.turnFingerprint ?? '').trim()
  if (originFp && currentFp && currentFp !== originFp) {
    return false
  }

  const baselineTurnAt = handoff.originUpdatedAt ?? handoff.at

  if (session.health.kind !== 'ok') {
    if (handoff.originInterruptionSig) {
      if (!isSameAckedInterruptionSig(handoff.originInterruptionSig, session.health.sig)) {
        return false
      }
    } else if (session.updatedAt > baselineTurnAt + TIMESTAMP_JITTER_MS) {
      return false
    }
  } else if (handoff.originInterruptionSig && session.updatedAt > baselineTurnAt + TIMESTAMP_JITTER_MS) {
    return false
  }

  if (
    hasNewReplySince(
      session.normalizedReplyHash,
      session.replyHash,
      session.updatedAt,
      handoff.originReplyHash ?? null,
      handoff.originRawReplyHash ?? null,
      baselineTurnAt
    )
  ) {
    return false
  }

  return true
}

export function isTurnSnapshotId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith('turn:')
}

export function makeTurnSnapshotId(sessionId: string, turnFingerprint: string): string {
  return `turn:${sessionId}:${turnFingerprint}`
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

// --- LRU Preview Derivation Cache ---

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

const promptDerivedCache = new Map<string, PromptDerivedEntry>()
const replyDerivedCache = new Map<string, ReplyDerivedEntry>()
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

export function clearCardDerivedCacheForTests(): void {
  promptDerivedCache.clear()
  replyDerivedCache.clear()
  cardDerivedCacheHits = 0
  cardDerivedCacheMisses = 0
}

export function getCardDerivedCacheStats(): { hits: number; misses: number } {
  return { hits: cardDerivedCacheHits, misses: cardDerivedCacheMisses }
}

// --- Storage v3 Normalizers ---

function asFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function asNonEmptyString(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t : null
}

function normalizeAckCursorV3(raw: unknown): IntentAckCursor | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Partial<IntentAckCursor>
  const replyHash = asNonEmptyString(c.replyHash)
  const rawReplyHash = asNonEmptyString(c.rawReplyHash)
  const turnAt = asFiniteNumber(c.turnAt) ?? 0
  const promptHash = asNonEmptyString(c.promptHash)
  if (!replyHash && !rawReplyHash && turnAt <= 0 && !promptHash) return null
  return {
    replyHash,
    ...(rawReplyHash ? { rawReplyHash } : {}),
    turnAt,
    ...(promptHash ? { promptHash } : {})
  }
}

function normalizeSnoozeV3(raw: unknown): IntentSnooze | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<IntentSnooze>
  const mode = s.mode === 'until_time' ? 'until_time' : s.mode === 'until_new_reply' ? 'until_new_reply' : null
  if (!mode) return null
  const snoozedAt = asFiniteNumber(s.snoozedAt) ?? 0
  const untilAt = mode === 'until_time' ? asFiniteNumber(s.untilAt) : null
  const baselineReplyHash = asNonEmptyString(s.baselineReplyHash)
  const baselineRawReplyHash = asNonEmptyString(s.baselineRawReplyHash)
  const baselineTurnAt = asFiniteNumber(s.baselineTurnAt)
  return {
    mode,
    snoozedAt,
    untilAt,
    ...(baselineReplyHash ? { baselineReplyHash } : {}),
    ...(baselineRawReplyHash ? { baselineRawReplyHash } : {}),
    ...(baselineTurnAt !== null ? { baselineTurnAt } : {})
  }
}

function normalizeWorkingDismissalV3(raw: unknown): IntentWorkingDismissal | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Partial<IntentWorkingDismissal>
  const dismissedAt = asFiniteNumber(d.dismissedAt)
  if (dismissedAt === null || dismissedAt <= 0) return null
  const baselineUpdatedAt = asFiniteNumber(d.baselineUpdatedAt) ?? 0
  const baselineStateStartedAt = asFiniteNumber(d.baselineStateStartedAt) ?? 0
  const baselineReplyHash = asNonEmptyString(d.baselineReplyHash)
  const baselineRawReplyHash = asNonEmptyString(d.baselineRawReplyHash)
  const baselinePromptHash = asNonEmptyString(d.baselinePromptHash)
  return {
    dismissedAt,
    baselineUpdatedAt,
    baselineStateStartedAt,
    ...(baselineReplyHash ? { baselineReplyHash } : {}),
    ...(baselineRawReplyHash ? { baselineRawReplyHash } : {}),
    ...(baselinePromptHash ? { baselinePromptHash } : {})
  }
}

export function normalizeLedgerV3(raw: unknown): UserIntentLedger {
  if (!raw || typeof raw !== 'object') return emptyLedgerV3(false)
  const obj = raw as {
    version?: unknown
    bootstrapped?: unknown
    subtreeWatermarkBaselineAt?: unknown
    sessionIntents?: Record<string, unknown>
    decisionIntents?: Record<string, unknown>
  }
  if (obj.version !== 3) return emptyLedgerV3(false)
  const subtreeWatermarkBaselineAt = asFiniteNumber(obj.subtreeWatermarkBaselineAt)

  const sessionIntents: Record<string, SessionIntentRecord> = {}
  if (obj.sessionIntents && typeof obj.sessionIntents === 'object') {
    for (const [key, val] of Object.entries(obj.sessionIntents)) {
      if (!val || typeof val !== 'object') continue
      const r = val as Partial<SessionIntentRecord>
      const id = asNonEmptyString(r.id) ?? asNonEmptyString(key)
      if (!id) continue
      const customTitle = asNonEmptyString(r.customTitle)
      if (customTitle && isTidyUpBotChat(customTitle)) continue
      const ackCursor = normalizeAckCursorV3(r.ackCursor)
      const ackedAt = asFiniteNumber(r.ackedAt)
      const readCursor = normalizeAckCursorV3(r.readCursor)
      const readAt = asFiniteNumber(r.readAt)
      const ackedInterruptionSig = asNonEmptyString(r.ackedInterruptionSig)
      const readInterruptionSig = asNonEmptyString(r.readInterruptionSig)
      const snooze = normalizeSnoozeV3(r.snooze)
      const workingDismissal = normalizeWorkingDismissalV3(r.workingDismissal)
      const manualReopenAt = asFiniteNumber(r.manualReopenAt)
      const archivedAt = asFiniteNumber(r.archivedAt)
      const lastSeenAt = asFiniteNumber(r.lastSeenAt)
      sessionIntents[id] = {
        id,
        ackCursor,
        ...(ackedAt !== null && ackedAt > 0 ? { ackedAt } : {}),
        ...(readCursor ? { readCursor } : {}),
        ...(readAt !== null && readAt > 0 ? { readAt } : {}),
        ...(ackedInterruptionSig ? { ackedInterruptionSig } : {}),
        ...(readInterruptionSig ? { readInterruptionSig } : {}),
        ...(snooze ? { snooze } : {}),
        ...(workingDismissal ? { workingDismissal } : {}),
        ...(manualReopenAt !== null ? { manualReopenAt } : {}),
        ...(archivedAt !== null ? { archivedAt } : {}),
        ...(customTitle ? { customTitle } : {}),
        ...(lastSeenAt !== null && lastSeenAt > 0 ? { lastSeenAt } : {})
      }
    }
  }

  const decisionIntents: Record<string, DecisionIntentRecord> = {}
  if (obj.decisionIntents && typeof obj.decisionIntents === 'object') {
    for (const [key, val] of Object.entries(obj.decisionIntents)) {
      if (!val || typeof val !== 'object') continue
      const r = val as Partial<DecisionIntentRecord>
      const id = asNonEmptyString(r.id) ?? asNonEmptyString(key)
      if (!id) continue
      const status =
        r.status === 'snoozed' ? 'snoozed' : r.status === 'archived' ? 'archived' : 'done'
      const ackedVersion = asFiniteNumber(r.ackedVersion) ?? 0
      const snooze = status === 'snoozed' ? normalizeSnoozeV3(r.snooze) : null
      const completedAt = asFiniteNumber(r.completedAt)
      const archivedAt = asFiniteNumber(r.archivedAt)
      const updatedAt = asFiniteNumber(r.updatedAt) ?? 0
      decisionIntents[id] = {
        id,
        status,
        ackedVersion,
        ...(snooze ? { snooze } : {}),
        ...(completedAt !== null ? { completedAt } : {}),
        ...(archivedAt !== null ? { archivedAt } : {}),
        updatedAt
      }
    }
  }

  return {
    version: 3,
    bootstrapped: Boolean(obj.bootstrapped),
    ...(subtreeWatermarkBaselineAt !== null && subtreeWatermarkBaselineAt > 0
      ? { subtreeWatermarkBaselineAt }
      : {}),
    sessionIntents,
    decisionIntents
  }
}

export function normalizeTurnHistoryV3(raw: unknown): TurnHistoryStoreV3 {
  if (!raw || typeof raw !== 'object') return emptyTurnHistoryV3()
  const obj = raw as { version?: unknown; turns?: unknown }
  if (obj.version !== 3 || !Array.isArray(obj.turns)) return emptyTurnHistoryV3()
  const seen = new Set<string>()
  const turns: HistoricalTurn[] = []
  for (const item of obj.turns) {
    if (!item || typeof item !== 'object') continue
    const t = item as Partial<HistoricalTurn>
    const id = asNonEmptyString(t.id)
    const sessionId = asNonEmptyString(t.sessionId)
    if (!id || !sessionId || seen.has(id)) continue
    const title = asNonEmptyString(t.title) ?? 'Historical turn'
    const prompt = typeof t.prompt === 'string' ? t.prompt.trim() : ''
    if (isTidyUpBotChat({ title, prompt })) continue
    seen.add(id)
    turns.push({
      id,
      sessionId,
      turnFingerprint: asNonEmptyString(t.turnFingerprint) ?? '',
      title,
      prompt,
      reply: typeof t.reply === 'string' ? t.reply.trim() : '',
      replyHash: asNonEmptyString(t.replyHash) ?? '',
      completedAt: asFiniteNumber(t.completedAt) ?? 0,
      archivedAt: asFiniteNumber(t.archivedAt),
      workspace: typeof t.workspace === 'string' ? t.workspace : '',
      agent: typeof t.agent === 'string' ? t.agent : '',
      ...(asNonEmptyString(t.botName) ? { botName: asNonEmptyString(t.botName)! } : {}),
      ...(asNonEmptyString(t.repo) ? { repo: asNonEmptyString(t.repo)! } : {}),
      ...(asNonEmptyString(t.worktreeId) ? { worktreeId: asNonEmptyString(t.worktreeId)! } : {}),
      ...(t.isBotChat ? { isBotChat: true } : {})
    })
  }
  return { version: 3, turns: dedupeHistoricalTurns(turns) }
}

// --- Pure User-Intent Ledger & Turn History Mutators ---

export interface ClearNonBlockingIntentsOutcome {
  ledger: UserIntentLedger
  clearedIds: string[]
  skippedDecisionIds: string[]
  previousIntents: Record<string, SessionIntentRecord | null>
}

export function completeSessionIntent(
  ledger: UserIntentLedger,
  session: Pick<RawSessionFact, 'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'> & {
    subtreeCompletedAt?: number | null
  },
  now: number
): UserIntentLedger {
  return ackSessionInLedger(ledger, session, now)
}

export function forceCompleteWorkingSessionIntent(
  ledger: UserIntentLedger,
  session: Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'stateStartedAt' | 'interruption'
  > & {
    subtreeCompletedAt?: number | null
  },
  now: number
): UserIntentLedger {
  return forceCompleteWorkingSessionInLedger(ledger, session, now)
}

export function markSessionReadIntent(
  ledger: UserIntentLedger,
  session: Pick<RawSessionFact, 'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'> & {
    subtreeCompletedAt?: number | null
  },
  now: number
): UserIntentLedger {
  return markSessionReadInLedger(ledger, session, now)
}

export function markSessionUnreadIntent(
  ledger: UserIntentLedger,
  sessionId: string,
  now: number
): UserIntentLedger {
  return reopenSessionInLedger(ledger, sessionId, now)
}

export function snoozeSessionIntent(
  ledger: UserIntentLedger,
  session: Pick<RawSessionFact, 'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'updatedAt' | 'interruption'> & {
    subtreeCompletedAt?: number | null
  },
  mode: SnoozeModeSetting,
  now: number
): UserIntentLedger {
  const { mode: snoozeMode, untilAt } = computeSnoozeUntil(mode, now)
  return snoozeSessionInLedger(ledger, session, snoozeMode, untilAt, now)
}

export function unsnoozeSessionIntent(
  ledger: UserIntentLedger,
  sessionId: string,
  now: number
): UserIntentLedger {
  return reopenSessionInLedger(ledger, sessionId, now)
}

export function reopenSessionIntent(
  ledger: UserIntentLedger,
  sessionId: string,
  now: number
): UserIntentLedger {
  return reopenSessionInLedger(ledger, sessionId, now)
}

export function archiveSessionIntent(
  ledger: UserIntentLedger,
  session: Pick<RawSessionFact, 'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'interruption'> & {
    subtreeCompletedAt?: number | null
  },
  now: number
): UserIntentLedger {
  return archiveSessionInLedger(ledger, session, now)
}

export function unarchiveSessionIntent(
  ledger: UserIntentLedger,
  sessionId: string,
  now: number
): UserIntentLedger {
  const prev = ledger.sessionIntents[sessionId]
  if (!prev || prev.archivedAt == null) return ledger
  return {
    ...ledger,
    sessionIntents: {
      ...ledger.sessionIntents,
      [sessionId]: {
        ...prev,
        archivedAt: null,
        lastSeenAt: now
      }
    }
  }
}

export function setSessionCustomTitleIntent(
  ledger: UserIntentLedger,
  sessionId: string,
  customTitle: string,
  now: number
): UserIntentLedger {
  const clean = customTitle.replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!clean) return ledger
  const prev = ledger.sessionIntents[sessionId]
  return {
    ...ledger,
    bootstrapped: true,
    sessionIntents: {
      ...ledger.sessionIntents,
      [sessionId]: {
        ...(prev ?? { id: sessionId, ackCursor: null }),
        id: sessionId,
        customTitle: clean,
        lastSeenAt: now
      }
    }
  }
}

export function completeDecisionIntent(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  now: number
): UserIntentLedger {
  return ackDecisionInLedger(ledger, item, now)
}

export function snoozeDecisionIntent(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  mode: SnoozeModeSetting,
  now: number
): UserIntentLedger {
  const { mode: snoozeMode, untilAt } = computeSnoozeUntil(mode, now)
  return snoozeDecisionInLedger(ledger, item, snoozeMode, untilAt, now)
}

export function reopenDecisionIntent(
  ledger: UserIntentLedger,
  itemId: string
): UserIntentLedger {
  if (!ledger.decisionIntents[itemId]) return ledger
  const next = { ...ledger.decisionIntents }
  delete next[itemId]
  return {
    ...ledger,
    decisionIntents: next
  }
}

export function archiveDecisionIntent(
  ledger: UserIntentLedger,
  item: Pick<RawNeedsYouItemFact, 'id' | 'version' | 'updatedAt'>,
  now: number
): UserIntentLedger {
  return archiveDecisionInLedger(ledger, item, now)
}

export function unarchiveDecisionIntent(
  ledger: UserIntentLedger,
  itemId: string,
  now: number
): UserIntentLedger {
  const prev = ledger.decisionIntents[itemId]
  if (!prev || prev.status !== 'archived') return ledger
  return {
    ...ledger,
    decisionIntents: {
      ...ledger.decisionIntents,
      [itemId]: {
        ...prev,
        status: 'done',
        archivedAt: null,
        completedAt: prev.completedAt ?? now
      }
    }
  }
}

export function clearNonBlockingIntents(
  ledger: UserIntentLedger,
  model: BoardModel,
  targetIds: readonly string[],
  now: number
): ClearNonBlockingIntentsOutcome {
  let nextLedger = ledger
  const clearedIds: string[] = []
  const skippedDecisionIds: string[] = []
  const previousIntents: Record<string, SessionIntentRecord | null> = {}
  const targetSet = new Set(targetIds)

  for (const id of targetSet) {
    const decision = model.decisionsById[id]
    if (decision && decision.attention === 'unread') {
      skippedDecisionIds.push(id)
      continue
    }
    const session = model.sessionsById[id]
    if (!session) continue
    if (session.liveness === 'blocked_on_human') {
      skippedDecisionIds.push(id)
      continue
    }
    const isReviewable =
      session.hasUnackedHardHealth ||
      (session.liveness === 'idle' && (session.attention === 'unread' || session.attention === 'read'))
    if (!isReviewable) continue

    const prev = nextLedger.sessionIntents[id]
    previousIntents[id] = prev
      ? {
          ...prev,
          ackCursor: prev.ackCursor ? { ...prev.ackCursor } : null,
          ...(prev.readCursor ? { readCursor: { ...prev.readCursor } } : {}),
          snooze: prev.snooze ? { ...prev.snooze } : null
        }
      : null

    nextLedger = ackSessionInLedger(
      nextLedger,
      {
        id: session.id,
        reply: session.reply,
        replyHash: session.replyHash,
        normalizedReplyHash: session.normalizedReplyHash,
        prompt: session.prompt,
        updatedAt: session.updatedAt,
        subtreeCompletedAt: session.subtreeCompletedAt ?? null,
        interruption:
          session.health.kind !== 'ok'
            ? {
                kind: session.health.kind,
                sig: session.health.sig,
                hard: session.health.hard,
                detail: session.health.detail,
                label: session.health.label
              }
            : null
      },
      now
    )
    clearedIds.push(id)
  }

  return { ledger: nextLedger, clearedIds, skippedDecisionIds, previousIntents }
}

export function markNonBlockingReadIntents(
  ledger: UserIntentLedger,
  model: BoardModel,
  targetIds: readonly string[],
  now: number
): ClearNonBlockingIntentsOutcome {
  let nextLedger = ledger
  const clearedIds: string[] = []
  const skippedDecisionIds: string[] = []
  const previousIntents: Record<string, SessionIntentRecord | null> = {}
  const targetSet = new Set(targetIds)

  for (const id of targetSet) {
    const decision = model.decisionsById[id]
    if (decision && decision.attention === 'unread') {
      skippedDecisionIds.push(id)
      continue
    }
    const session = model.sessionsById[id]
    if (!session) continue
    if (session.liveness === 'blocked_on_human') {
      skippedDecisionIds.push(id)
      continue
    }
    const isUnreadReviewable =
      session.hasUnreadHardHealth || (session.liveness === 'idle' && session.attention === 'unread')
    if (!isUnreadReviewable) continue

    const prev = nextLedger.sessionIntents[id]
    previousIntents[id] = prev
      ? {
          ...prev,
          ackCursor: prev.ackCursor ? { ...prev.ackCursor } : null,
          ...(prev.readCursor ? { readCursor: { ...prev.readCursor } } : {}),
          snooze: prev.snooze ? { ...prev.snooze } : null
        }
      : null

    nextLedger = markSessionReadInLedger(
      nextLedger,
      {
        id: session.id,
        reply: session.reply,
        replyHash: session.replyHash,
        normalizedReplyHash: session.normalizedReplyHash,
        prompt: session.prompt,
        updatedAt: session.updatedAt,
        subtreeCompletedAt: session.subtreeCompletedAt ?? null,
        interruption:
          session.health.kind !== 'ok'
            ? {
                kind: session.health.kind,
                sig: session.health.sig,
                hard: session.health.hard,
                detail: session.health.detail,
                label: session.health.label
              }
            : null
      },
      now
    )
    clearedIds.push(id)
  }

  return { ledger: nextLedger, clearedIds, skippedDecisionIds, previousIntents }
}

export function undoClearIntents(
  ledger: UserIntentLedger,
  previousIntents: Record<string, SessionIntentRecord | null>
): UserIntentLedger {
  const nextSessionIntents: Record<string, SessionIntentRecord> = { ...ledger.sessionIntents }
  for (const [id, snapshot] of Object.entries(previousIntents)) {
    if (snapshot === null) {
      delete nextSessionIntents[id]
    } else {
      nextSessionIntents[id] = {
        ...snapshot,
        ackCursor: snapshot.ackCursor ? { ...snapshot.ackCursor } : null,
        ...(snapshot.readCursor ? { readCursor: { ...snapshot.readCursor } } : {}),
        snooze: snapshot.snooze ? { ...snapshot.snooze } : null
      }
    }
  }
  return {
    ...ledger,
    sessionIntents: nextSessionIntents
  }
}

export function renameHistoricalTurn(
  store: TurnHistoryStoreV3,
  turnId: string,
  newTitle: string
): { store: TurnHistoryStoreV3; found: boolean } {
  const clean = newTitle.replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!clean) return { store, found: false }
  let found = false
  const turns = store.turns.map((t) => {
    if (t.id !== turnId) return t
    found = true
    return { ...t, title: clean }
  })
  return { store: found ? { version: 3, turns } : store, found }
}

export function archiveHistoricalTurn(
  store: TurnHistoryStoreV3,
  turnId: string,
  now: number
): { store: TurnHistoryStoreV3; found: boolean } {
  let found = false
  const turns = store.turns.map((t) => {
    if (t.id !== turnId) return t
    found = true
    return { ...t, archivedAt: now }
  })
  return { store: found ? { version: 3, turns } : store, found }
}

export function unarchiveHistoricalTurn(
  store: TurnHistoryStoreV3,
  turnId: string
): { store: TurnHistoryStoreV3; found: boolean } {
  let found = false
  const turns = store.turns.map((t) => {
    if (t.id !== turnId) return t
    found = true
    return { ...t, archivedAt: null }
  })
  return { store: found ? { version: 3, turns } : store, found }
}

// --- SSOT Domain Derivation Bridge ---

export interface DeriveBoardStateResult extends DeriveResult {
  /** Sessions that newly entered review-eligible state compared to previous carry state. */
  newlyInReview: SessionEntity[]
}

export function deriveBoardState(
  world: RawWorldSnapshot,
  ledger: UserIntentLedger,
  prevCarryState: EngineCarryState = createEmptyCarryState(),
  options: DeriveOptions & { now?: number } = {}
): DeriveBoardStateResult {
  const now = options.now ?? world.capturedAt
  const prevUnreadIds = new Set(
    Object.keys(prevCarryState.unreadSinceById ?? prevCarryState.reviewSinceById)
  )
  const hadPriorBaseline =
    ledger.bootstrapped ||
    Object.keys(prevCarryState.reviewSinceById).length > 0 ||
    Object.keys(prevCarryState.workingSinceById).length > 0 ||
    Object.keys(prevCarryState.activeTurns).length > 0

  const result = deriveBoardModel(world, ledger, prevCarryState, now, options)

  const newlyInReview: SessionEntity[] = []
  if (hadPriorBaseline) {
    for (const s of result.model.sessions) {
      const inUnreadNow =
        s.liveness === 'blocked_on_human' ||
        s.hasUnreadHardHealth ||
        (s.liveness === 'idle' && s.attention === 'unread')
      if (inUnreadNow && !prevUnreadIds.has(s.id)) {
        newlyInReview.push(s)
      }
    }
  }

  return {
    ...result,
    newlyInReview
  }
}

// --- Display Title Resolution (SSOT SessionEntity + TitleLedgerRecord) ---

const LEGACY_STAMP_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/

const GENERIC_TURN_TITLE_RE =
  /^(?:home|main|default|new\s*chat|untitled|未命名对话|新对话|主对话|默认对话)$/i

function isGenericTitle(title: string | null | undefined, botName?: string): boolean {
  const t = (title || '').trim()
  if (!t) return true
  if (GENERIC_TURN_TITLE_RE.test(t)) return true
  if (botName && t.toLowerCase() === botName.trim().toLowerCase()) return true
  return isVagueOpeningMessage(t)
}

export function resolveSessionCardDisplayTitle(
  session: Pick<SessionEntity, 'title' | 'workspace' | 'isHomeChat' | 'botName' | 'turnFingerprint' | 'prompt' | 'reply' | 'meta'>,
  ledgerRec?: TitleLedgerRecord,
  activeTurn?: ActiveTurnTracker
): string {
  const nativeTitle = (session.title || '').trim()
  const cleanNative = stripLegacyStampPrefix(nativeTitle).trim() || nativeTitle
  const titlerFp = computeHomeChatTurnFingerprint({
    prompt: session.prompt,
    lastAssistantMessage: session.reply,
    existingFingerprint: ledgerRec?.turnFingerprint
  })
  const curFp = (titlerFp || activeTurn?.fingerprint || session.turnFingerprint || '').trim()
  const activeTurnTitle = (activeTurn?.title || '').trim()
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
      const nativeUnchangedFallback =
        ledgerRec.nativeSynced === false &&
        (!ledgerRec.nativeTitleAtWrite || cleanNative === ledgerRec.nativeTitleAtWrite)
      if (
        !session.isHomeChat &&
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

  // Instant 0ms fallback title from substantial prompt when native title is generic or stale across a new turn.
  const promptPreview = session.prompt ? cleanPromptPreview(session.prompt, 32) : ''
  const instantPromptTitle = promptPreview && !isGenericTitle(promptPreview, session.botName) ? promptPreview : ''
  const ledgerFpStale = Boolean(ledgerRec?.turnFingerprint && curFp && ledgerRec.turnFingerprint !== curFp)

  if (instantPromptTitle && (ledgerFpStale || isGenericTitle(cleanNative, session.botName))) {
    return instantPromptTitle
  }

  if (activeTurnTitle && !isGenericTitle(activeTurnTitle, session.botName)) {
    if (session.isHomeChat) {
      if (isGenericTitle(cleanNative, session.botName)) {
        return activeTurnTitle
      }
    } else {
      const divergedFromNative = Boolean(cleanNative && activeTurnTitle !== cleanNative)
      if (ledgerFpStale || divergedFromNative || !nativeTitle) {
        return activeTurnTitle
      }
    }
  }

  return session.title || session.workspace || '未命名对话'
}

// --- Pure Board Snapshot Projection (Zero Secondary Tree Building / Zero Card Swallowing) ---

export interface ProjectBoardSnapshotOptions {
  hiddenWorkspaces: readonly string[]
  titleLedger?: Readonly<Record<string, TitleLedgerRecord>>
  activeTurns?: Readonly<Record<string, ActiveTurnTracker>>
  itemReplyRoutes?: ReadonlyMap<string, NeedsYouReplyRoute>
  handoffs?: Readonly<Record<string, ResumeHandoffInfo>>
  locale?: Locale
}

export interface ProjectedBoardData {
  /** Polymorphic cards (`cardType: 'session' | 'decision'`), strictly NEVER containing `turn_history`. */
  cards: ReviewCard[]
  /** Interrupted chats without a Pending card of their own: subtasks shown in their parent, and same-cause members. */
  foldedFailureCards: ReviewCard[]
  archivedCards: ReviewCard[]
  /** Independent historical completed-turn array sorted by `completedAt` desc. */
  turnHistoryCards: TurnHistoryCard[]
  /** Single-source-of-truth execution tree from `projectBoardModel`. */
  workingTree: ExecutionTree
  workspaces: WorkspaceOption[]
  counts: BoardSnapshotCounts
  projection: BoardProjection
}

function filterModelByHiddenWorkspaces(
  model: BoardModel,
  hiddenWorkspaces: readonly string[]
): BoardModel {
  if (hiddenWorkspaces.length === 0) return model
  const sessions = model.sessions.filter((s) => !isWorkspaceHidden(s.workspace, hiddenWorkspaces))
  const sessionsById: Record<string, SessionEntity> = {}
  for (const s of sessions) sessionsById[s.id] = s

  const decisions = model.decisions.filter((d) => !isWorkspaceHidden(d.botName, hiddenWorkspaces))
  const decisionsById: Record<string, typeof decisions[number]> = {}
  for (const d of decisions) decisionsById[d.id] = d

  const turnHistory = model.turnHistory.filter((t) => !isWorkspaceHidden(t.workspace, hiddenWorkspaces))

  return {
    ...model,
    sessions,
    sessionsById,
    decisions,
    decisionsById,
    turnHistory
  }
}

function toRawAgentState(state: SessionEntity['rawState']): RawAgentState {
  if (state === 'working' || state === 'blocked' || state === 'waiting' || state === 'done') {
    return state
  }
  return 'done'
}

function toReviewCardFromDecision(
  card: DecisionCard,
  bucket: ReviewBucket,
  model: BoardModel,
  options: ProjectBoardSnapshotOptions
): ReviewCard {
  const d = card.decision
  const rawItem = d.raw as NeedsYouItem | undefined
  const matchedSession = d.linkedSessionId ? model.sessionsById[d.linkedSessionId] : undefined
  const matchedMeta = matchedSession?.meta
  const taskSteps = Array.isArray(matchedMeta?.taskSteps) ? (matchedMeta.taskSteps as TaskStepItem[]) : undefined
  const questions = rawItem?.questions ?? []
  const previewSource = questions[0]?.prompt || rawItem?.questionSummary || d.summary || rawItem?.context || ''
  const itemReplyRoute = options.itemReplyRoutes?.get(d.id)
  const resolvedChatId = rawItem?.chatId || d.linkedSessionId || undefined

  const mappedAttention =
    d.attention === 'unread'
      ? 'unread'
      : d.attention === 'snoozed'
        ? 'snoozed'
        : d.attention === 'archived'
          ? 'archived'
          : 'acked'

  return {
    id: d.id,
    cardType: 'decision',
    kind: 'item',
    agent: matchedSession?.agent || 'antigravity',
    rawState: 'waiting',
    bucket,
    attention: mappedAttention,
    ...(bucket === 'review' ? { reviewReadState: 'unread' as const } : {}),
    linkedSessionSummary: card.linkedSessionSummary,
    needsDecision: true,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: matchedSession?.worktreeId || `bot:${d.botName}`,
    workspace: d.botName,
    repo: 'Bots',
    paneKey: matchedSession?.paneKey || '',
    isBotChat: true,
    ...(matchedSession?.isHomeChat ? { isHomeChat: true } : {}),
    ...(taskSteps && taskSteps.length > 0 ? { taskSteps } : {}),
    botName: d.botName,
    title: d.title,
    replyPreview: compactReply(previewSource, 160),
    ...(rawItem && rawItem.number > 0 ? { itemNumber: rawItem.number } : {}),
    ...(rawItem?.uid ? { itemUid: rawItem.uid } : {}),
    ...(resolvedChatId ? { itemChatId: resolvedChatId } : {}),
    ...(rawItem?.chatTitle ? { itemChatTitle: rawItem.chatTitle } : {}),
    ...(rawItem?.context ? { itemContext: rawItem.context } : {}),
    itemQuestions: questions,
    itemVersion: d.version,
    ...(itemReplyRoute ? { itemReplyRoute } : {}),
    updatedAt: d.updatedAt,
    workingSinceAt: null,
    reviewSinceAt: bucket === 'review' ? d.updatedAt : null,
    completedAt: bucket === 'done' ? (d.completedAt ?? d.updatedAt) : null,
    ...(d.archivedAt != null ? { archivedAt: d.archivedAt } : {}),
    snooze:
      bucket === 'snoozed' && d.snooze
        ? {
            mode: d.snooze.mode,
            snoozedAt: d.snooze.snoozedAt,
            untilAt: d.snooze.untilAt
          }
        : null
  }
}

function toReviewCardFromSession(
  card: SessionCard,
  bucket: ReviewBucket,
  model: BoardModel,
  workingTree: ExecutionTree,
  sessionByBare: ReadonlyMap<string, LiveSession>,
  options: ProjectBoardSnapshotOptions
): ReviewCard {
  const s = card.session
  const meta = s.meta ?? {}
  const activeToolName = typeof meta.activeToolName === 'string' ? meta.activeToolName : undefined
  const pendingQuestions = Array.isArray(meta.pendingQuestions)
    ? (meta.pendingQuestions as NeedsYouQuestion[])
    : undefined
  const taskSteps = Array.isArray(meta.taskSteps) ? (meta.taskSteps as TaskStepItem[]) : undefined
  const delegatedReviewerName =
    bucket === 'working' && typeof meta.delegatedReviewerName === 'string'
      ? meta.delegatedReviewerName
      : undefined
  const promptMailType = typeof meta.promptMailType === 'string' ? meta.promptMailType : undefined
  const promptMailFromSessionId =
    typeof meta.promptMailFromSessionId === 'string' ? meta.promptMailFromSessionId : undefined
  const ownerBotName = typeof meta.ownerBotName === 'string' ? meta.ownerBotName : undefined

  const treeNode = bucket === 'working' ? workingTree.nodesById[s.id] : undefined
  const rawParentSessionId = typeof meta.rawParentSessionId === 'string' ? meta.rawParentSessionId : undefined
  const parentId = treeNode?.parentId ?? s.parentEdge?.parentId ?? undefined
  const parentEntity = parentId ? model.sessionsById[parentId] : undefined
  const parentIsWorking = Boolean(parentEntity && isRunningLiveness(parentEntity.liveness))
  const parentTitle = parentEntity
    ? parentEntity.botName || parentEntity.title || parentEntity.workspace
    : s.orphanParentLabel || (typeof meta.parentSessionTitle === 'string' ? meta.parentSessionTitle : undefined)

  const childSessionIds =
    treeNode && treeNode.childIds.length > 0
      ? [...treeNode.childIds]
      : s.childNodeIds.length > 0 && bucket === 'working'
        ? [...s.childNodeIds]
        : undefined

  const activeChildCount = Math.max(
    s.ownActiveChildCount,
    s.activeBgTaskCount,
    s.subtreeStats.running
  )
  const activeBgTaskLabels = Array.isArray(meta.activeBgTaskLabels)
    ? (meta.activeBgTaskLabels as string[]).filter((x) => typeof x === 'string' && x.trim().length > 0).slice(0, 4)
    : undefined
  const activeBgTasks: ActiveBgTaskItem[] | undefined = Array.isArray(meta.activeBgTasks)
    ? (meta.activeBgTasks as unknown[])
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((x): ActiveBgTaskItem | null => {
          const label = typeof x.label === 'string' ? x.label.trim() : ''
          if (!label) return null
          const startedAt =
            typeof x.startedAt === 'number' && Number.isFinite(x.startedAt) && x.startedAt > 0
              ? x.startedAt
              : undefined
          const kind = typeof x.kind === 'string' && x.kind.trim() ? x.kind.trim() : undefined
          return {
            label,
            ...(startedAt !== undefined ? { startedAt } : {}),
            ...(kind !== undefined ? { kind } : {})
          }
        })
        .filter((x): x is ActiveBgTaskItem => x !== null)
        .slice(0, 4)
    : undefined
  const waitingForExternal = s.liveness === 'waiting_external'
  const waitingForChildren = s.liveness === 'running_bg_tasks' || waitingForExternal

  const workingPhase: WorkingPhase | undefined =
    bucket === 'working'
      ? waitingForChildren && s.rawState !== 'working'
        ? 'waiting_children'
        : activeToolName
          ? 'executing'
          : 'thinking'
      : undefined

  // Show own interruption on non-running_self nodes (including stopped parents waiting on live children).
  const canShowInterruption = s.liveness !== 'running_self'
  const rawInterruption: SessionInterruption | undefined =
    canShowInterruption && s.health.kind !== 'ok'
      ? {
          kind: s.health.kind,
          label: s.health.label || s.health.kind,
          ...(s.health.detail !== undefined ? { detail: s.health.detail } : {})
        }
      : undefined
  const normalizedInterruption = rawInterruption
    ? normalizeQuotaInterruption(rawInterruption, options.locale)
    : undefined

  const isSystemNotice = isSystemNoticeSession({
    prompt: s.prompt,
    promptMailType,
    isHomeChat: s.isHomeChat
  })

  const resumeSwitchInfo =
    canShowInterruption && normalizedInterruption
      ? classifyResumeSwitch(
          {
            id: s.id,
            kind: s.kind,
            agent: s.agent,
            rawState: toRawAgentState(s.rawState),
            worktreeId: s.worktreeId ?? '',
            workspace: s.workspace,
            repo: s.repo ?? '',
            paneKey: s.paneKey ?? '',
            title: s.title,
            lastAssistantMessage: s.reply ?? '',
            updatedAt: s.updatedAt,
            isBotChat: s.isBotChat,
            botName: s.botName,
            ownerBotName,
            isSupervisedWorker: s.isSupervisedWorker,
            isDispatchedWorkerPrompt: s.isDispatchedWorkerPrompt,
            parentSessionId: s.parentEdge?.delegatedViaSessionId ?? parentId ?? rawParentSessionId,
            promptMailFromSessionId
          },
          sessionByBare
        )
      : null

  const promptDerived = getDerivedPromptPreview(s.prompt)
  const replyDerived = getDerivedReplyPreview(s.reply)
  const bare = normalizeBareSessionId(s.bareId || s.id).toLowerCase()
  const titleLedgerRec = bare ? options.titleLedger?.[bare] : undefined
  const activeTurn = options.activeTurns?.[s.id]
  const rawHandoff = bare ? options.handoffs?.[bare] : undefined
  const handoff = rawHandoff && isHandoffActiveForSession(s, rawHandoff) ? rawHandoff : undefined
  // An active handoff supersedes the old interruption on this session so working parents (with running children)
  // immediately clear stale red badges and retry buttons instead of prompting duplicate clicks.
  const effectiveHealth = handoff && s.health.kind !== 'ok' ? { kind: 'ok' as const } : s.health
  const effectiveInterruption = handoff ? undefined : normalizedInterruption

  return {
    id: s.id,
    cardType: 'session',
    kind: s.kind,
    agent: s.agent,
    rawState: toRawAgentState(s.rawState),
    bucket,
    liveness: s.liveness,
    health: effectiveHealth,
    attention: s.attention,
    ...(bucket === 'review' ? { reviewReadState: card.isReadPending ? ('read' as const) : ('unread' as const) } : {}),
    ...(s.readAt != null ? { readAt: s.readAt } : {}),
    ...(treeNode && treeNode.interruptedChildRefs.length > 0
      ? { interruptedChildRefs: treeNode.interruptedChildRefs }
      : card.interruptedChildRefs && card.interruptedChildRefs.length > 0
        ? { interruptedChildRefs: card.interruptedChildRefs }
        : {}),
    ...(card.incidentMembers && card.incidentMembers.length > 0
      ? {
          incidentMembers: card.incidentMembers.map((m) => ({
            ...m,
            title: options.titleLedger?.[normalizeBareSessionId(m.sessionId).toLowerCase()]?.title || m.title
          }))
        }
      : {}),
    ...(s.recovery && canShowInterruption && !handoff ? { recovery: s.recovery } : {}),
    needsDecision: card.needsDecision,
    activeChildCount,
    ...(s.activeBgTaskCount > 0 ? { activeBgTaskCount: s.activeBgTaskCount } : {}),
    ...(s.activeBgTaskCount > 0 && activeBgTaskLabels && activeBgTaskLabels.length > 0
      ? { activeBgTaskLabels }
      : {}),
    ...(s.activeBgTaskCount > 0 && activeBgTasks && activeBgTasks.length > 0
      ? { activeBgTasks }
      : {}),
    waitingForChildren,
    ...(waitingForExternal ? { waitingForExternal: true } : {}),
    ...(workingPhase ? { workingPhase } : {}),
    ...(bucket === 'working' && activeToolName ? { activeToolName } : {}),
    ...(card.needsDecision && pendingQuestions && pendingQuestions.length > 0
      ? { pendingQuestions }
      : {}),
    ...(taskSteps && taskSteps.length > 0 ? { taskSteps } : {}),
    ...(effectiveInterruption ? { interruption: effectiveInterruption } : {}),
    ...(resumeSwitchInfo ? { resumeSwitch: resumeSwitchInfo.support } : {}),
    ...(resumeSwitchInfo?.coordinator ? { resumeCoordinator: resumeSwitchInfo.coordinator } : {}),
    ...(handoff ? { handoff } : {}),
    ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
    ...(parentId ? { parentSessionId: parentId } : {}),
    ...(parentTitle && parentId ? { parentSessionTitle: parentTitle } : {}),
    ...(bucket !== 'working' && parentId && parentIsWorking ? { parentIsWorking: true } : {}),
    ...(bucket === 'working' && card.hasPendingDecision ? { hasPendingDecision: true } : {}),
    ...(childSessionIds ? { childSessionIds } : {}),
    worktreeId: s.worktreeId ?? '',
    workspace: s.workspace,
    repo: s.repo ?? '',
    paneKey: s.paneKey ?? '',
    ...(s.isBotChat ? { isBotChat: true } : {}),
    ...(s.isHomeChat ? { isHomeChat: true } : {}),
    ...(s.botName ? { botName: s.botName } : {}),
    ...(isSystemNotice ? { isSystemNotice: true } : {}),
    title: resolveSessionCardDisplayTitle(s, titleLedgerRec, activeTurn),
    replyPreview: replyDerived.preview,
    ...(promptDerived.preview ? { promptPreview: promptDerived.preview } : {}),
    ...(replyDerived.truncated ? { replyTruncated: true } : {}),
    ...(promptDerived.truncated ? { promptTruncated: true } : {}),
    ...(s.normalizedReplyHash ? { replyHash: s.normalizedReplyHash } : {}),
    updatedAt: s.updatedAt,
    workingSinceAt: bucket === 'working' ? s.workingSinceAt : null,
    reviewSinceAt: s.reviewSinceAt,
    completedAt: s.completedAt,
    ...(s.archivedAt != null ? { archivedAt: s.archivedAt } : {}),
    snooze:
      bucket === 'snoozed' && s.snooze
        ? {
            mode: s.snooze.mode,
            snoozedAt: s.snooze.snoozedAt,
            untilAt: s.snooze.untilAt
          }
        : null
  }
}

/** Traverses `workingTree` in deterministic parent-before-child topological order. */
function flattenWorkingTreeOrder(workingTree: ExecutionTree): SessionCard[] {
  const ordered: SessionCard[] = []
  const visited = new Set<string>()
  const visit = (id: string): void => {
    if (visited.has(id)) return
    const node = workingTree.nodesById[id]
    if (!node) return
    visited.add(id)
    ordered.push(node.card)
    for (const cid of node.childIds) {
      visit(cid)
    }
  }
  for (const rootId of workingTree.roots) {
    visit(rootId)
  }
  for (const id of Object.keys(workingTree.nodesById)) {
    visit(id)
  }
  return ordered
}

export function projectBoardSnapshotData(
  model: BoardModel,
  options: ProjectBoardSnapshotOptions
): ProjectedBoardData {
  const visibleModel = filterModelByHiddenWorkspaces(model, options.hiddenWorkspaces)
  const projection = projectBoardModel(visibleModel)

  // Minimal lookup for `classifyResumeSwitch` coordinator Bot resolution.
  const sessionByBare = new Map<string, LiveSession>()
  for (const s of visibleModel.sessions) {
    const bare = normalizeBareSessionId(s.bareId || s.id).toLowerCase()
    const ownerBotName = typeof s.meta?.ownerBotName === 'string' ? s.meta.ownerBotName : undefined
    sessionByBare.set(bare, {
      id: s.id,
      kind: s.kind,
      agent: s.agent,
      rawState: toRawAgentState(s.rawState),
      worktreeId: s.worktreeId ?? '',
      workspace: s.workspace,
      repo: s.repo ?? '',
      paneKey: s.paneKey ?? '',
      title: s.title,
      lastAssistantMessage: s.reply ?? '',
      updatedAt: s.updatedAt,
      isBotChat: s.isBotChat,
      botName: s.botName,
      ownerBotName
    })
  }

  const mapCard = (c: DecisionCard | SessionCard, bucket: ReviewBucket): ReviewCard =>
    c.cardType === 'decision'
      ? toReviewCardFromDecision(c, bucket, visibleModel, options)
      : toReviewCardFromSession(c, bucket, visibleModel, projection.workingTree, sessionByBare, options)

  const reviewCards = projection.reviewCards.map((c) => mapCard(c, 'review'))
  const workingCards = flattenWorkingTreeOrder(projection.workingTree).map((c) =>
    toReviewCardFromSession(c, 'working', visibleModel, projection.workingTree, sessionByBare, options)
  )
  const snoozedCards = projection.snoozedCards
    .map((c) => mapCard(c, 'snoozed'))
    .sort((a, b) => {
      const aUntil = a.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      const bUntil = b.snooze?.untilAt ?? Number.MAX_SAFE_INTEGER
      if (aUntil !== bUntil) return aUntil - bUntil
      const aTs = a.snooze?.snoozedAt ?? a.updatedAt
      const bTs = b.snooze?.snoozedAt ?? b.updatedAt
      if (bTs !== aTs) return bTs - aTs
      return a.id.localeCompare(b.id)
    })
  const doneCards = projection.doneCards
    .map((c) => mapCard(c, 'done'))
    .sort((a, b) => {
      const aTs = a.completedAt ?? a.updatedAt
      const bTs = b.completedAt ?? b.updatedAt
      if (bTs !== aTs) return bTs - aTs
      return a.id.localeCompare(b.id)
    })
  const archivedCards = projection.archivedCards
    .map((c) => mapCard(c, 'done'))
    .sort(
      (a, b) =>
        (b.archivedAt ?? b.completedAt ?? b.updatedAt) -
        (a.archivedAt ?? a.completedAt ?? a.updatedAt)
    )

  const cards = [...reviewCards, ...workingCards, ...snoozedCards, ...doneCards]
  const foldedIds = new Set(
    projection.reviewCards.flatMap((c) => (c.cardType === 'session' ? (c.incidentMembers ?? []) : [])).map((m) => m.sessionId)
  )
  const foldedFailureCards = visibleModel.sessions
    .filter((s) => (s.failureOwnerId || foldedIds.has(s.id)) && !isRunningLiveness(s.liveness))
    .map((s) =>
      toReviewCardFromSession(
        { cardType: 'session', id: s.id, session: s, needsDecision: false, hasUnackedHardHealth: true },
        'review',
        visibleModel,
        projection.workingTree,
        sessionByBare,
        options
      )
    )

  // Workspace summary options derived directly from projected cards (zero extra passes over raw sessions).
  const wsMap = new Map<string, WorkspaceOption>()
  const ensureWs = (name: string, repo: string): WorkspaceOption => {
    let ws = wsMap.get(name)
    if (!ws) {
      ws = {
        name,
        repo,
        reviewCount: 0,
        reviewUnreadCount: 0,
        reviewReadCount: 0,
        workingCount: 0,
        snoozedCount: 0
      }
      wsMap.set(name, ws)
    }
    return ws
  }
  for (const c of cards) {
    const ws = ensureWs(c.workspace, c.repo)
    if (c.bucket === 'review') {
      ws.reviewCount += 1
      if (c.reviewReadState === 'read') {
        ws.reviewReadCount = (ws.reviewReadCount ?? 0) + 1
      } else {
        ws.reviewUnreadCount = (ws.reviewUnreadCount ?? 0) + 1
      }
    } else if (c.bucket === 'working') ws.workingCount += 1
    else if (c.bucket === 'snoozed') ws.snoozedCount += 1
  }
  const workspaces = [...wsMap.values()].sort((a, b) => {
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount
    if (b.workingCount !== a.workingCount) return b.workingCount - a.workingCount
    if (b.snoozedCount !== a.snoozedCount) return b.snoozedCount - a.snoozedCount
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })

  // Unified authoritative counts directly from `projection.counts`:
  // `review === reviewUnread + reviewRead` (total Pending tab count), and
  // `working === workingRoots` so status bar and grouped panel header always agree.
  const doneCounts = computeDoneAuthoritativeCounts(doneCards, projection.turnHistoryCards, archivedCards)
  const counts: BoardSnapshotCounts = {
    review: projection.counts.pending,
    reviewUnread: projection.counts.unread,
    reviewRead: projection.counts.readPending,
    needsDecision: projection.counts.needsDecision,
    working: projection.counts.workingRoots,
    workingRoots: projection.counts.workingRoots,
    workingSubtasks: projection.counts.workingSubtasks,
    workingTotal: projection.counts.workingTotal,
    snoozed: projection.counts.snoozed,
    done: doneCounts.done,
    doneAll: doneCounts.all,
    turnHistory: doneCounts.turnHistory,
    archived: doneCounts.archived
  }

  return {
    cards,
    foldedFailureCards,
    archivedCards,
    turnHistoryCards: projection.turnHistoryCards,
    workingTree: projection.workingTree,
    workspaces,
    counts,
    projection
  }
}

// --- Legacy v1 (`ahang008.review-board`) One-Time Read-Only Converter to Storage v3 ---

export function migrateLegacyV1ToV3(
  legacyRaw: unknown,
  now: number,
  liveSessions: readonly LiveSession[] = []
): { ledger: UserIntentLedger; migratedCount: number } {
  const unwrap = (raw: unknown): Record<string, unknown> | null => {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    if (obj['review-store-v1'] && typeof obj['review-store-v1'] === 'object') {
      return obj['review-store-v1'] as Record<string, unknown>
    }
    return obj
  }
  const legacyStore = unwrap(legacyRaw)
  const legacyRecords =
    legacyStore && legacyStore.records && typeof legacyStore.records === 'object'
      ? (legacyStore.records as Record<string, unknown>)
      : null
  if (!legacyRecords) {
    return { ledger: emptyLedgerV3(false), migratedCount: 0 }
  }

  const liveById = new Map<string, LiveSession>()
  for (const s of liveSessions) {
    liveById.set(s.id, s)
    const bare = normalizeBareSessionId(s.id).toLowerCase()
    if (bare) liveById.set(bare, s)
  }

  const STALE_REVIEW_MS = 24 * 60 * 60 * 1000
  const RESURRECTION_LAG_MS = 10 * 60 * 1000
  const sessionIntents: Record<string, SessionIntentRecord> = {}
  let migratedCount = 0
  for (const [key, rawRec] of Object.entries(legacyRecords)) {
    if (!rawRec || typeof rawRec !== 'object') continue
    const r = rawRec as Record<string, unknown>
    const id = asNonEmptyString(r.id) ?? asNonEmptyString(key)
    if (!id) continue
    const bucket = r.bucket
    const title = asNonEmptyString(r.title)
    if (title && isTidyUpBotChat(title)) continue
    const live = liveById.get(id) ?? liveById.get(normalizeBareSessionId(id).toLowerCase())
    const liveNormHash = live ? normalizeReplyHash(live.lastAssistantMessage) : ''
    const lastUpdatedAt = asFiniteNumber(r.lastUpdatedAt) ?? 0
    const reviewSinceAt = asFiniteNumber(r.reviewSinceAt)
    const completedAt = asFiniteNumber(r.completedAt)
    const archivedAt = asFiniteNumber(r.archivedAt)
    const manualReopenAt = asFiniteNumber(r.manualReopenAt)
    const lastReplyHash = asNonEmptyString(r.lastReplyHash)
    const completedReplyHash = asNonEmptyString(r.completedReplyHash)
    const isLagResurrection =
      bucket === 'review' &&
      reviewSinceAt != null &&
      lastUpdatedAt > 0 &&
      reviewSinceAt - lastUpdatedAt > RESURRECTION_LAG_MS
    const isStaleReview =
      bucket === 'review' &&
      lastUpdatedAt > 0 &&
      now - lastUpdatedAt > STALE_REVIEW_MS &&
      !(manualReopenAt != null && now - manualReopenAt <= STALE_REVIEW_MS)
    const ackCursor =
      normalizeAckCursorV3(r.ackCursor) ??
      (bucket === 'done' || completedReplyHash || isLagResurrection || isStaleReview
        ? {
            replyHash: liveNormHash || completedReplyHash || lastReplyHash,
            turnAt: Math.max(completedAt ?? 0, lastUpdatedAt, live?.updatedAt ?? 0) || now
          }
        : null)
    const snooze = normalizeSnoozeV3(r.snooze)
    if (!ackCursor && !snooze && manualReopenAt == null && archivedAt == null) continue
    sessionIntents[id] = {
      id,
      ackCursor,
      ...(snooze ? { snooze } : {}),
      ...(manualReopenAt != null ? { manualReopenAt } : {}),
      ...(archivedAt != null ? { archivedAt } : {}),
      ...(title ? { customTitle: title.slice(0, 80) } : {}),
      lastSeenAt: asFiniteNumber(r.lastSeenAt) ?? now
    }
    migratedCount += 1
  }

  return {
    ledger: {
      version: 3,
      bootstrapped: true,
      sessionIntents,
      decisionIntents: {}
    },
    migratedCount
  }
}
