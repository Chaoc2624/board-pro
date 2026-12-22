// Storage v3 persistence schema, independent byte-budget fitters, and lossless v2 -> v3 migrator.
//
// Key design principles:
// - `STORAGE_V3_LEDGER_KEY` stores ONLY `UserIntentLedger` (no derived `bucket`, `waitingForChildren`,
//   `childrenClearedAt`, dead offline `working` records, or bulky `turnSnapshots` bodies).
// - `STORAGE_V3_TURNS_KEY` stores `TurnHistoryStoreV3` under its own independent key & byte budget
//   so historical turns can NEVER evict user intent or get wiped by ledger budget pressure.
// - `migrateV2ToV3` is pure, lossless, idempotent, NEVER mutates or deletes v2 data, and rescues
//   `isTurnSnapshot: true` cards from `board-view-cache-v1` when v2's 200 KiB fitter wiped `turnSnapshots`.

import {
  dedupeHistoricalTurns,
  hashDomainText,
  type DecisionIntentRecord,
  type HistoricalTurn,
  type IntentAckCursor,
  type IntentSnooze,
  type SessionIntentRecord,
  type TurnHistoryStoreV3,
  type UserIntentLedger
} from './types'

export const STORAGE_V3_LEDGER_KEY = 'triage-ledger-v3'
export const STORAGE_V3_TURNS_KEY = 'turn-history-v3'

export const MAX_TURN_HISTORY_V3 = 200
export const STORAGE_V3_LEDGER_BUDGET_BYTES = 180 * 1024
export const STORAGE_V3_TURNS_BUDGET_BYTES = 180 * 1024

const TURN_PREFIX = 'turn:'
const MAX_CUSTOM_TITLE_CHARS = 80
const COMPACT_TITLE_CHARS = 32
const MAX_TURN_TEXT_CHARS = 800

export interface MigrationV2ToV3Stats {
  sourceV2Bytes: number
  ledgerBytes: number
  turnHistoryBytes: number
  migratedSessionIntents: number
  migratedDecisionIntents: number
  migratedTurnsFromStore: number
  rescuedTurnsFromViewCache: number
  droppedDeadWorkingRecords: number
  droppedEphemeralRecords: number
}

export interface MigrateV2ToV3Options {
  now?: number
  maxTurns?: number
}

export interface MigrateV2ToV3Result {
  ledger: UserIntentLedger
  turnHistory: TurnHistoryStoreV3
  stats: MigrationV2ToV3Stats
}

interface LegacyAckCursorLike {
  replyHash?: unknown
  rawReplyHash?: unknown
  turnAt?: unknown
  promptHash?: unknown
}

interface LegacySnoozeLike {
  mode?: unknown
  snoozedAt?: unknown
  untilAt?: unknown
  baselineReplyHash?: unknown
  baselineRawReplyHash?: unknown
  baselineTurnAt?: unknown
}

interface LegacyRecordLike {
  id?: unknown
  bucket?: unknown
  lastUpdatedAt?: unknown
  lastReplyHash?: unknown
  completedAt?: unknown
  archivedAt?: unknown
  ackCursor?: unknown
  ackedInterruptionSig?: unknown
  snooze?: unknown
  completedTurnAt?: unknown
  completedReplyHash?: unknown
  manualReopenAt?: unknown
  title?: unknown
  lastSeenAt?: unknown
}

interface LegacyItemTriageLike {
  id?: unknown
  bucket?: unknown
  ackedVersion?: unknown
  itemUpdatedAt?: unknown
  completedAt?: unknown
  archivedAt?: unknown
  snooze?: unknown
  lastSeenAt?: unknown
}

interface LegacyTurnSnapshotLike {
  id?: unknown
  sessionId?: unknown
  turnFingerprint?: unknown
  title?: unknown
  promptPreview?: unknown
  replyPreview?: unknown
  replyHash?: unknown
  completedAt?: unknown
  archivedAt?: unknown
  workspace?: unknown
  repo?: unknown
  worktreeId?: unknown
  agent?: unknown
  isBotChat?: unknown
  botName?: unknown
}

interface LegacyReviewCardLike {
  id?: unknown
  isTurnSnapshot?: unknown
  sourceSessionId?: unknown
  title?: unknown
  promptPreview?: unknown
  replyPreview?: unknown
  replyHash?: unknown
  updatedAt?: unknown
  completedAt?: unknown
  archivedAt?: unknown
  workspace?: unknown
  repo?: unknown
  worktreeId?: unknown
  agent?: unknown
  isBotChat?: unknown
  botName?: unknown
}

export function emptyLedgerV3(bootstrapped = false): UserIntentLedger {
  return {
    version: 3,
    bootstrapped,
    sessionIntents: {},
    decisionIntents: {}
  }
}

export function emptyTurnHistoryV3(): TurnHistoryStoreV3 {
  return {
    version: 3,
    turns: []
  }
}

export function measureUtf8JsonBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? 'null'
  return new TextEncoder().encode(json).length
}

function asFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function asNonEmptyString(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  return trimmed ? trimmed : null
}

function truncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

function normalizeAckCursor(raw: unknown): IntentAckCursor | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as LegacyAckCursorLike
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

function normalizeSnooze(raw: unknown): IntentSnooze | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as LegacySnoozeLike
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

function parseTurnIdParts(turnId: string): { sessionId: string; fingerprint: string } | null {
  if (!turnId.startsWith(TURN_PREFIX)) return null
  const rest = turnId.slice(TURN_PREFIX.length)
  // Typical format: `turn:<sessionId>:p:<len>:<hash>` or `turn:<sessionId>:<fp>`
  const idxP = rest.indexOf(':p:')
  if (idxP > 0) {
    return { sessionId: rest.slice(0, idxP), fingerprint: rest.slice(idxP + 1) }
  }
  const idxA = rest.indexOf(':a:')
  if (idxA > 0) {
    return { sessionId: rest.slice(0, idxA), fingerprint: rest.slice(idxA + 1) }
  }
  const firstColon = rest.indexOf(':')
  if (firstColon <= 0) return null
  return { sessionId: rest.slice(0, firstColon), fingerprint: rest.slice(firstColon + 1) }
}

function sparseSessionIntent(rec: SessionIntentRecord): SessionIntentRecord {
  const out: SessionIntentRecord = {
    id: rec.id,
    ackCursor: rec.ackCursor ? { ...rec.ackCursor } : null
  }
  if (rec.ackedAt != null && rec.ackedAt > 0) out.ackedAt = rec.ackedAt
  if (rec.readCursor) out.readCursor = { ...rec.readCursor }
  if (rec.readAt != null && rec.readAt > 0) out.readAt = rec.readAt
  if (rec.ackedInterruptionSig) out.ackedInterruptionSig = rec.ackedInterruptionSig
  if (rec.readInterruptionSig) out.readInterruptionSig = rec.readInterruptionSig
  if (rec.snooze) out.snooze = { ...rec.snooze }
  if (rec.workingDismissal) out.workingDismissal = { ...rec.workingDismissal }
  if (rec.manualReopenAt != null) out.manualReopenAt = rec.manualReopenAt
  if (rec.archivedAt != null) out.archivedAt = rec.archivedAt
  if (rec.customTitle) out.customTitle = rec.customTitle
  if (rec.lastSeenAt != null && rec.lastSeenAt > 0) out.lastSeenAt = rec.lastSeenAt
  return out
}

function sparseDecisionIntent(rec: DecisionIntentRecord): DecisionIntentRecord {
  const out: DecisionIntentRecord = {
    id: rec.id,
    status: rec.status,
    ackedVersion: rec.ackedVersion,
    updatedAt: rec.updatedAt
  }
  if (rec.snooze) out.snooze = { ...rec.snooze }
  if (rec.completedAt != null) out.completedAt = rec.completedAt
  if (rec.archivedAt != null) out.archivedAt = rec.archivedAt
  return out
}

function extractViewCacheCards(viewCache: unknown): LegacyReviewCardLike[] {
  if (!viewCache) return []
  if (Array.isArray(viewCache)) {
    return viewCache.filter((c): c is LegacyReviewCardLike => Boolean(c && typeof c === 'object'))
  }
  if (typeof viewCache === 'object') {
    const obj = viewCache as { cards?: unknown; archivedCards?: unknown }
    const out: LegacyReviewCardLike[] = []
    if (Array.isArray(obj.cards)) {
      for (const c of obj.cards) {
        if (c && typeof c === 'object') out.push(c as LegacyReviewCardLike)
      }
    }
    if (Array.isArray(obj.archivedCards)) {
      for (const c of obj.archivedCards) {
        if (c && typeof c === 'object') out.push(c as LegacyReviewCardLike)
      }
    }
    return out
  }
  return []
}

function normalizeHistoricalTurnFromSnapshot(
  keyId: string,
  raw: LegacyTurnSnapshotLike
): HistoricalTurn | null {
  const id = asNonEmptyString(raw.id) ?? asNonEmptyString(keyId)
  if (!id) return null
  const parsed = parseTurnIdParts(id)
  const sessionId = asNonEmptyString(raw.sessionId) ?? parsed?.sessionId ?? null
  if (!sessionId) return null
  const prompt = typeof raw.promptPreview === 'string' ? raw.promptPreview.trim() : ''
  const reply = typeof raw.replyPreview === 'string' ? raw.replyPreview.trim() : ''
  const title = asNonEmptyString(raw.title) ?? (prompt ? truncateChars(prompt, 48) : 'Historical turn')
  const turnFingerprint =
    asNonEmptyString(raw.turnFingerprint) ??
    parsed?.fingerprint ??
    `p:${hashDomainText(prompt || title || reply)}`
  const replyHash = asNonEmptyString(raw.replyHash) ?? (reply ? hashDomainText(reply) : '')
  const completedAt = asFiniteNumber(raw.completedAt) ?? 0
  const archivedAt = asFiniteNumber(raw.archivedAt)
  const workspace = asNonEmptyString(raw.workspace) ?? ''
  const agent = asNonEmptyString(raw.agent) ?? ''
  const botName = asNonEmptyString(raw.botName)
  const repo = asNonEmptyString(raw.repo)
  const worktreeId = asNonEmptyString(raw.worktreeId)

  return {
    id,
    sessionId,
    turnFingerprint,
    title: truncateChars(title, MAX_CUSTOM_TITLE_CHARS),
    prompt: truncateChars(prompt, MAX_TURN_TEXT_CHARS),
    reply: truncateChars(reply, MAX_TURN_TEXT_CHARS),
    replyHash,
    completedAt,
    archivedAt,
    workspace,
    agent,
    ...(botName ? { botName } : {}),
    ...(repo ? { repo } : {}),
    ...(worktreeId ? { worktreeId } : {}),
    ...(raw.isBotChat ? { isBotChat: true } : {})
  }
}

function normalizeHistoricalTurnFromViewCard(card: LegacyReviewCardLike): HistoricalTurn | null {
  if (!card.isTurnSnapshot) return null
  const id = asNonEmptyString(card.id)
  if (!id) return null
  const parsed = parseTurnIdParts(id)
  const sessionId = asNonEmptyString(card.sourceSessionId) ?? parsed?.sessionId ?? null
  if (!sessionId) return null
  const prompt = typeof card.promptPreview === 'string' ? card.promptPreview.trim() : ''
  const reply = typeof card.replyPreview === 'string' ? card.replyPreview.trim() : ''
  const title = asNonEmptyString(card.title) ?? (prompt ? truncateChars(prompt, 48) : 'Historical turn')
  const turnFingerprint =
    parsed?.fingerprint ?? `p:${hashDomainText(prompt || title || reply)}`
  const replyHash = asNonEmptyString(card.replyHash) ?? (reply ? hashDomainText(reply) : '')
  const completedAt = asFiniteNumber(card.completedAt) ?? asFiniteNumber(card.updatedAt) ?? 0
  const archivedAt = asFiniteNumber(card.archivedAt)
  const workspace = asNonEmptyString(card.workspace) ?? ''
  const agent = asNonEmptyString(card.agent) ?? ''
  const botName = asNonEmptyString(card.botName)
  const repo = asNonEmptyString(card.repo)
  const worktreeId = asNonEmptyString(card.worktreeId)

  return {
    id,
    sessionId,
    turnFingerprint,
    title: truncateChars(title, MAX_CUSTOM_TITLE_CHARS),
    prompt: truncateChars(prompt, MAX_TURN_TEXT_CHARS),
    reply: truncateChars(reply, MAX_TURN_TEXT_CHARS),
    replyHash,
    completedAt,
    archivedAt,
    workspace,
    agent,
    ...(botName ? { botName } : {}),
    ...(repo ? { repo } : {}),
    ...(worktreeId ? { worktreeId } : {}),
    ...(card.isBotChat ? { isBotChat: true } : {})
  }
}

/**
 * Pure, lossless, idempotent migration from `triage-store-v2` (+ optional `board-view-cache-v1`)
 * into the separated Storage v3 keys (`triage-ledger-v3` and `turn-history-v3`).
 *
 * Does NOT mutate or delete the source v2 store or view cache.
 */
export function migrateV2ToV3(
  v2Store: unknown,
  viewCache?: unknown,
  options: MigrateV2ToV3Options = {}
): MigrateV2ToV3Result {
  const maxTurns = options.maxTurns ?? MAX_TURN_HISTORY_V3
  const sourceV2Bytes = v2Store ? measureUtf8JsonBytes(v2Store) : 0

  const sessionIntents: Record<string, SessionIntentRecord> = {}
  const decisionIntents: Record<string, DecisionIntentRecord> = {}
  const turnsById = new Map<string, HistoricalTurn>()

  let bootstrapped = false
  let droppedDeadWorkingRecords = 0
  let droppedEphemeralRecords = 0
  let migratedTurnsFromStore = 0
  let rescuedTurnsFromViewCache = 0

  if (v2Store && typeof v2Store === 'object') {
    const store = v2Store as {
      bootstrapped?: unknown
      records?: Record<string, unknown>
      itemTriage?: Record<string, unknown>
      turnSnapshots?: Record<string, unknown>
    }
    bootstrapped = Boolean(store.bootstrapped)

    // 1. Migrate session intents (dropping derived buckets, waiting flags, and dead `working` records).
    if (store.records && typeof store.records === 'object') {
      const sortedRecordKeys = Object.keys(store.records).sort()
      for (const key of sortedRecordKeys) {
        const rawVal = store.records[key]
        if (!rawVal || typeof rawVal !== 'object') continue
        const rec = rawVal as LegacyRecordLike
        const id = asNonEmptyString(rec.id) ?? asNonEmptyString(key)
        if (!id) continue

        let ackCursor = normalizeAckCursor(rec.ackCursor)
        if (!ackCursor) {
          const legacyHash = asNonEmptyString(rec.completedReplyHash)
          const legacyTurnAt = asFiniteNumber(rec.completedTurnAt)
          if (legacyHash || (legacyTurnAt != null && legacyTurnAt > 0)) {
            ackCursor = {
              replyHash: legacyHash,
              turnAt: legacyTurnAt ?? asFiniteNumber(rec.completedAt) ?? asFiniteNumber(rec.lastUpdatedAt) ?? 0
            }
          } else if (rec.bucket === 'done') {
            // Preserve legacy done records without explicit ackCursor so they never falsely resurrect.
            const fallbackHash = asNonEmptyString(rec.lastReplyHash)
            const fallbackTurnAt =
              asFiniteNumber(rec.completedAt) ?? asFiniteNumber(rec.lastUpdatedAt) ?? asFiniteNumber(rec.lastSeenAt) ?? 0
            if (fallbackHash || fallbackTurnAt > 0) {
              ackCursor = {
                replyHash: fallbackHash,
                turnAt: fallbackTurnAt
              }
            }
          }
        }

        const snooze = normalizeSnooze(rec.snooze)
        const manualReopenAt = asFiniteNumber(rec.manualReopenAt)
        const ackedInterruptionSig = asNonEmptyString(rec.ackedInterruptionSig)
        const archivedAt = asFiniteNumber(rec.archivedAt)
        const rawTitle = asNonEmptyString(rec.title)
        const customTitle = rawTitle ? truncateChars(rawTitle, MAX_CUSTOM_TITLE_CHARS) : null
        const lastSeenAt = asFiniteNumber(rec.lastSeenAt)

        const hasSubstantiveUserIntent = Boolean(
          ackCursor ||
            snooze ||
            manualReopenAt !== null ||
            ackedInterruptionSig ||
            archivedAt !== null
        )

        if (rec.bucket === 'working' && !hasSubstantiveUserIntent) {
          droppedDeadWorkingRecords += 1
          continue
        }

        if (!hasSubstantiveUserIntent) {
          droppedEphemeralRecords += 1
          continue
        }

        sessionIntents[id] = sparseSessionIntent({
          id,
          ackCursor,
          ...(ackedInterruptionSig ? { ackedInterruptionSig } : {}),
          ...(snooze ? { snooze } : {}),
          ...(manualReopenAt !== null ? { manualReopenAt } : {}),
          ...(archivedAt !== null ? { archivedAt } : {}),
          ...(customTitle ? { customTitle } : {}),
          ...(lastSeenAt !== null && lastSeenAt > 0 ? { lastSeenAt } : {})
        })
      }
    }

    // 2. Migrate Needs-you decision intents.
    if (store.itemTriage && typeof store.itemTriage === 'object') {
      const sortedItemKeys = Object.keys(store.itemTriage).sort()
      for (const key of sortedItemKeys) {
        const rawVal = store.itemTriage[key]
        if (!rawVal || typeof rawVal !== 'object') continue
        const entry = rawVal as LegacyItemTriageLike
        const id = asNonEmptyString(entry.id) ?? asNonEmptyString(key)
        if (!id) continue

        const archivedAt = asFiniteNumber(entry.archivedAt)
        const snooze = normalizeSnooze(entry.snooze)
        const status: DecisionIntentRecord['status'] =
          archivedAt !== null
            ? 'archived'
            : entry.bucket === 'snoozed'
              ? 'snoozed'
              : 'done'
        const ackedVersion = asFiniteNumber(entry.ackedVersion) ?? 0
        const completedAt = asFiniteNumber(entry.completedAt)
        const updatedAt =
          asFiniteNumber(entry.itemUpdatedAt) ?? asFiniteNumber(entry.lastSeenAt) ?? options.now ?? 0

        decisionIntents[id] = sparseDecisionIntent({
          id,
          status,
          ackedVersion,
          ...(status === 'snoozed' && snooze ? { snooze } : {}),
          ...(completedAt !== null ? { completedAt } : {}),
          ...(archivedAt !== null ? { archivedAt } : {}),
          updatedAt
        })
      }
    }

    // 3. Migrate turnSnapshots from v2 store into separate `turn-history-v3`.
    if (store.turnSnapshots && typeof store.turnSnapshots === 'object') {
      const sortedTurnKeys = Object.keys(store.turnSnapshots).sort()
      for (const key of sortedTurnKeys) {
        const rawVal = store.turnSnapshots[key]
        if (!rawVal || typeof rawVal !== 'object') continue
        const turn = normalizeHistoricalTurnFromSnapshot(key, rawVal as LegacyTurnSnapshotLike)
        if (!turn) continue
        if (!turnsById.has(turn.id)) {
          turnsById.set(turn.id, turn)
          migratedTurnsFromStore += 1
        }
      }
    }
  }

  // 4. Rescue historical turns from `board-view-cache-v1` when v2's 200 KiB budget fitter wiped `turnSnapshots`.
  for (const card of extractViewCacheCards(viewCache)) {
    const turn = normalizeHistoricalTurnFromViewCard(card)
    if (!turn) continue
    if (!turnsById.has(turn.id)) {
      turnsById.set(turn.id, turn)
      rescuedTurnsFromViewCache += 1
    }
  }

  const sortedTurns = dedupeHistoricalTurns(Array.from(turnsById.values())).slice(0, Math.max(1, maxTurns))

  const ledger: UserIntentLedger = {
    version: 3,
    bootstrapped,
    ...(bootstrapped && typeof options.now === 'number' && Number.isFinite(options.now) && options.now > 0
      ? { subtreeWatermarkBaselineAt: options.now }
      : {}),
    sessionIntents,
    decisionIntents
  }
  const turnHistory: TurnHistoryStoreV3 = {
    version: 3,
    turns: sortedTurns
  }

  return {
    ledger,
    turnHistory,
    stats: {
      sourceV2Bytes,
      ledgerBytes: measureUtf8JsonBytes(ledger),
      turnHistoryBytes: measureUtf8JsonBytes(turnHistory),
      migratedSessionIntents: Object.keys(sessionIntents).length,
      migratedDecisionIntents: Object.keys(decisionIntents).length,
      migratedTurnsFromStore,
      rescuedTurnsFromViewCache,
      droppedDeadWorkingRecords,
      droppedEphemeralRecords
    }
  }
}

/**
 * Pure byte-budget fitter for `triage-ledger-v3`.
 * Preserves active snoozes, manual reopens, archived markers, and decision intents first.
 */
export function fitLedgerV3ToBudget(
  ledger: UserIntentLedger,
  budgetBytes: number = STORAGE_V3_LEDGER_BUDGET_BYTES
): UserIntentLedger {
  const sessionIntents: Record<string, SessionIntentRecord> = {}
  for (const id of Object.keys(ledger.sessionIntents).sort()) {
    sessionIntents[id] = sparseSessionIntent(ledger.sessionIntents[id])
  }
  const decisionIntents: Record<string, DecisionIntentRecord> = {}
  for (const id of Object.keys(ledger.decisionIntents).sort()) {
    decisionIntents[id] = sparseDecisionIntent(ledger.decisionIntents[id])
  }

  const build = (): UserIntentLedger => ({
    version: 3,
    bootstrapped: ledger.bootstrapped,
    ...(ledger.subtreeWatermarkBaselineAt != null && ledger.subtreeWatermarkBaselineAt > 0
      ? { subtreeWatermarkBaselineAt: ledger.subtreeWatermarkBaselineAt }
      : {}),
    sessionIntents,
    decisionIntents
  })

  if (measureUtf8JsonBytes(build()) <= budgetBytes) return build()

  // Pass 1: shorten custom titles on cold records.
  const idsByAge = Object.keys(sessionIntents).sort((a, b) => {
    const ra = sessionIntents[a]
    const rb = sessionIntents[b]
    const ta = Math.max(ra.ackCursor?.turnAt ?? 0, ra.ackedAt ?? 0, ra.lastSeenAt ?? 0)
    const tb = Math.max(rb.ackCursor?.turnAt ?? 0, rb.ackedAt ?? 0, rb.lastSeenAt ?? 0)
    if (ta !== tb) return ta - tb
    return a < b ? -1 : a > b ? 1 : 0
  })

  for (const id of idsByAge) {
    if (measureUtf8JsonBytes(build()) <= budgetBytes) return build()
    const rec = sessionIntents[id]
    if (rec.customTitle) {
      const shorter = truncateChars(rec.customTitle, COMPACT_TITLE_CHARS)
      if (shorter !== rec.customTitle) {
        sessionIntents[id] = { ...rec, customTitle: shorter }
      }
    }
  }

  const hasActiveReadPending = (rec: SessionIntentRecord): boolean => {
    if (!rec.readCursor && !rec.readInterruptionSig) return false
    if (!rec.ackCursor) return true
    if (rec.readInterruptionSig && rec.readInterruptionSig !== rec.ackedInterruptionSig) return true
    if (rec.readCursor) {
      if (rec.readCursor.turnAt > rec.ackCursor.turnAt) return true
      if (rec.readCursor.replyHash && rec.readCursor.replyHash !== rec.ackCursor.replyHash) return true
    }
    return false
  }

  // Pass 2: drop oldest pure-acked anchors (preserving snoozed / working-dismissed / reopened / active read-pending / archived intents).
  for (const id of idsByAge) {
    if (measureUtf8JsonBytes(build()) <= budgetBytes) return build()
    const rec = sessionIntents[id]
    if (
      rec.snooze ||
      rec.workingDismissal ||
      rec.manualReopenAt != null ||
      rec.archivedAt != null ||
      hasActiveReadPending(rec)
    )
      continue
    delete sessionIntents[id]
  }

  // Pass 3: last resort, drop oldest archived anchors (still keeping active snoozes / working-dismissals / reopens / read-pending).
  for (const id of idsByAge) {
    if (measureUtf8JsonBytes(build()) <= budgetBytes) return build()
    const rec = sessionIntents[id]
    if (rec.snooze || rec.workingDismissal || rec.manualReopenAt != null || hasActiveReadPending(rec)) continue
    delete sessionIntents[id]
  }

  return build()
}

/**
 * Pure byte-budget fitter for `turn-history-v3` (independent of ledger budget).
 * Truncates long bodies first, then drops oldest turns FIFO.
 */
export function fitTurnHistoryV3ToBudget(
  store: TurnHistoryStoreV3,
  budgetBytes: number = STORAGE_V3_TURNS_BUDGET_BYTES,
  maxTurns: number = MAX_TURN_HISTORY_V3
): TurnHistoryStoreV3 {
  let turns = dedupeHistoricalTurns(store.turns).slice(0, Math.max(1, maxTurns))

  const build = (list: HistoricalTurn[]): TurnHistoryStoreV3 => ({ version: 3, turns: list })
  if (measureUtf8JsonBytes(build(turns)) <= budgetBytes) return build(turns)

  // Pass 1: tighten prompt/reply preview lengths.
  turns = turns.map((t) => ({
    ...t,
    prompt: truncateChars(t.prompt, 160),
    reply: truncateChars(t.reply, 240)
  }))
  if (measureUtf8JsonBytes(build(turns)) <= budgetBytes) return build(turns)

  // Pass 2: FIFO drop oldest turns until within budget.
  while (turns.length > 0 && measureUtf8JsonBytes(build(turns)) > budgetBytes) {
    turns.pop()
  }
  return build(turns)
}
