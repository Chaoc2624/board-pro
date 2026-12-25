// Background semantic AI title generator for Board Pro.
// Generates pure topic titles (8-18 chars, NO dates, NO rigid "探索/优化" prefixes) from the first 1-3 turns,
// then writes them back via `orca chat rename` / `orca terminal rename`. Time prefixes stay strictly dynamic in UI.
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TitleProviderSetting } from './protocol'
import { JsonRecordMapSizer, STORAGE_SAFE_BUDGET_BYTES } from './storageBudget'

export interface TitleLedgerRecord {
  title: string
  turnCount: number
  updatedAt: number
  /** If true, the title was synthesized after enough clear context (no need to re-title unless turnFingerprint changes or forced). */
  settled: boolean
  /** Stable fingerprint of the active task turn (for Home Chats and multi-turn regular chats); changing it invalidates the cached title. */
  turnFingerprint?: string
  /** True when the user explicitly renamed this card/session via Board Pro inline rename. */
  manual?: boolean
  /** Turn fingerprint locked by a manual rename; AI never overwrites while the active turn matches, and unlocks on a new concrete turn. */
  manualTurnFingerprint?: string
  /** False when native `orca chat/terminal rename` was unavailable/failed so the title lives in local `title-ledger-v1`. */
  nativeSynced?: boolean
  /** Native Orca title observed when writing a local-only fallback title, so unchanged native titles are not mistaken for manual sidebar renames. */
  nativeTitleAtWrite?: string
}

export interface TitleUpgradeOptions {
  isHomeChat?: boolean
  turnFingerprint?: string | null
  /** True when a regular session's activeTurn.title has already diverged from the stale native session title (e.g. legacy ledger without turnFingerprint). */
  turnTitleDiverged?: boolean
}

export interface BuildTitleContextOptions {
  isHomeChat?: boolean
  /** Scan backwards from the latest concrete owner turn instead of taking the earliest 1-3 turns. */
  preferLatestTurn?: boolean
  currentPrompt?: string | null
  /** Fallback prompt snippet (e.g. `activeTurn.promptPreview`) used when CLI session transcripts are empty/unreadable. */
  fallbackPrompt?: string | null
  /** Live assistant reply preview used as fallback when CLI session transcripts are empty/unreadable. */
  currentAssistantMessage?: string | null
  /** Previous settled title provided as lightweight reference when retitling a newer turn. */
  previousTitle?: string | null
  isAutomationRun?: boolean
  promptMailType?: string
  isDispatchedWorkerPrompt?: boolean
}

export interface NonOwnerTurnMeta {
  isAutomationRun?: boolean
  promptMailType?: string
  isDispatchedWorkerPrompt?: boolean
  isSupervisedWorker?: boolean
}

export interface PersistedTitleLedger {
  version: 1
  records: Record<string, TitleLedgerRecord>
}

export interface TranscriptMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface TitleConfig {
  enabled: boolean
  provider: TitleProviderSetting
  model: string
  apiBaseUrl: string
  apiKey: string
  /**
   * Route resolved from the conversation being titled (its own Agent + model). Honored ONLY when the user left
   * `titleProvider = auto` and `titleModel` blank (the defaults); any explicit provider/model choice wins.
   * `null`/absent → straight to the legacy auto chain (claude → codex → custom API).
   */
  followRoute?: SessionTitleRoute | null
}

export type SessionTitleAgent = 'claude' | 'codex' | 'antigravity'

/** The Agent + model a conversation itself runs on, expressed as a one-shot title generation route. */
export interface SessionTitleRoute {
  agent: SessionTitleAgent
  model: string
  /** Env var + directory of the account the conversation was launched under (e.g. `CLAUDE_CONFIG_DIR`). */
  accountEnv?: { name: string; path: string }
}

/** Launch facts of a conversation as persisted by Orca (`agent_session_records.record_json`). */
export interface SessionLaunchInfo {
  provider?: string | null
  model?: string | null
  effort?: string | null
  accountHomeVariable?: string | null
  accountHomePath?: string | null
}

export interface TitleContext {
  ready: boolean
  richEnough: boolean
  turnCount: number
  userSamples: string[]
  assistantSample: string
  /** Optional previous title for topic-continuity reference when retitling a later turn. */
  previousTitle?: string
}

const LEGACY_STAMP_RE = /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_ONLY_RE = /^\d{4}\s*[|｜]\s*/
const VAGUE_ONLY_RE =
  /^(?:ok|好的?|收到|继续|接着做|开始|嗯+|可以|行|同意|符合|没问题|帮我看看|你看这个|看这个|这个|看看这个|帮我改一下|改一下|试试|再试试|\/[a-z0-9_-]+(?:\s+\/[a-z0-9_-]+)*)$/i
const SLASH_CMD_RE = /^\/[a-z0-9_-]+\s*/gi
const URL_RE = /https?:\/\/\S+/gi
const IMAGE_TAG_RE = /\[Image\s*#?\d*\]/gi
const ENVELOPE_RE = /^[-─—–━\s]*From:.*$/gim
const INLINE_ENVELOPE_HEADER_RE = /^[-─—–━\s]*From:[^\n]*?(?:[-─—–━]{2,}\s*|(?=\bSubject\s*:)|\n|$)/gim
const NO_REPLY_RE = /^NO_REPLY$/i

// Real Orca non-owner / system prompt signatures sampled from local Bot chats & agent-session-domain.db:
const MAIL_ENVELOPE_START_RE = /^[─—–━-]{2,}\s*From:/i
const AUTOMATION_RESULT_START_RE = /^Result of\s+["“][^"”\r\n]+["”]\s*:/i
const AUTOMATION_TIME_MARKER_RE = /\[Orca:\s*it is \d{4}-\d{2}-\d{2}T[\d:.]+Z,\s*the time you were asked to act at\b/i
const ORCA_RESTARTED_START_RE = /^Orca restarted\.\s+Resume the original unfinished user task\b/i
const ORCA_CONTINUE_RETRY_START_RE = /^Continue where you left off\.\s+Retry with the same models you were using\b/i
const BOARD_CONTINUE_START_RE = /^\[Board Pro 续跑\]/
const ORCA_TIDY_UP_START_RE = /^Tidy-?up\s*:/i
const ORCA_BOT_CREATED_START_RE = /^Orca:\s*you were just created\./i
const ORCA_WORKER_PREAMBLE_START_RE = /^You are working inside Orca,\s*a multi-agent IDE\./i

// Persisted snapshot text signatures left behind after older versions stripped `──── From: ... ──── Subject:`:
const PERSISTED_NON_OWNER_TEXT_PATTERNS: readonly RegExp[] = [
  /^Worker\s+(?:stopped(?:\s+on an error)?|lost)\s+without\s+reporting\b/i,
  /^Worker\s+stopped\s+without\s*(?:…|\.\.\.)?$/i,
  /^Worker\s+(?:hit|is still on)\s+its\s+usage\s+limit\b/i,
  /^Worker\s+structworker_[a-f0-9-]+\b/i,
  /^Setup\s+failed\s+for\s+worker\s+ctx_/i,
  /^Mail\s+did\s+not\s+reach\s+the\s+finished\s+worker\b/i,
  /^Inherited\s+active\s+work\s+from\s+replaced\s+Home\s+Chat\b/i,
  /^Your\s+owner\s+(?:updated|commented)\s+\(item\s+\d+/i,
  /^(?:回复事项\s*#\d+|针对事项\s*#\d+「[^」]+」的拍板回复)/,
  /^【连通性测试】Orca Board Pro/i
]

function findMatchingBracketEnd(text: string, openIdx: number): number {
  let depth = 0
  let inChevrons = false
  for (let i = openIdx; i < text.length; i += 1) {
    if (!inChevrons && text.startsWith('<<<', i) && (i === 0 || text[i - 1] === '\n' || text[i - 1] === '\r')) {
      inChevrons = true
      i += 2
      continue
    }
    if (inChevrons && text.startsWith('>>>', i) && (i === 0 || text[i - 1] === '\n' || text[i - 1] === '\r')) {
      inChevrons = false
      i += 2
      continue
    }
    if (inChevrons) continue
    const ch = text[i]
    if (ch === '[') {
      depth += 1
    } else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function consumeLeadingChevronBlock(text: string): string | null {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('<<<')) return null
  const closeMatch = trimmed.match(/\r?\n>>>(?:\s*(?:\r?\n|$))/)
  if (!closeMatch || closeMatch.index === undefined) return ''
  return trimmed.slice(closeMatch.index + closeMatch[0].length).trimStart()
}

/**
 * Strips leading Orca-injected system hint blocks (`[Orca: ...]`, optional trailing `<<<...>>>` data blocks,
 * `[Orca rules update: ...]`, `[Your MEMORY.md changed ...]`, `[Your SOUL.md was updated...]`)
 * while preserving any genuine owner-typed text that follows.
 * Returns `''` when the entire message (or its truncated preview) consists solely of system hint blocks.
 */
export function stripLeadingSystemHints(raw: string): string {
  let rest = (raw || '').trimStart()
  for (let iter = 0; iter < 12 && rest; iter += 1) {
    if (/^\[Orca rules update:/i.test(rest)) {
      return ''
    }
    if (/^\[Orca:/i.test(rest)) {
      const closeIdx = findMatchingBracketEnd(rest, 0)
      if (closeIdx < 0) return ''
      rest = rest.slice(closeIdx + 1).trimStart()
      const afterChevron = consumeLeadingChevronBlock(rest)
      if (afterChevron !== null) {
        rest = afterChevron
      }
      continue
    }
    if (/^\[Your MEMORY\.md changed\b/i.test(rest)) {
      const closeIdx = findMatchingBracketEnd(rest, 0)
      if (closeIdx < 0) return ''
      let after = rest.slice(closeIdx + 1).trimStart()
      let consumedAnyBlock = false
      while (after) {
        const labelMatch = after.match(/^(?:Added|Removed|Changed|Updated)\s*:\s*/i)
        const probe = labelMatch ? after.slice(labelMatch[0].length) : after
        const nextAfter = consumeLeadingChevronBlock(probe)
        if (nextAfter === null) break
        consumedAnyBlock = true
        after = nextAfter
      }
      if (!consumedAnyBlock) return ''
      rest = after
      continue
    }
    if (/^\[Your SOUL\.md was updated\b/i.test(rest)) {
      const nextOrcaIdx = rest.search(/\r?\n\[Orca:/i)
      if (nextOrcaIdx >= 0) {
        rest = rest.slice(nextOrcaIdx).trimStart()
        continue
      }
      const nextChevronIdx = rest.search(/\r?\n<<<(?:\r?\n|$)/)
      if (nextChevronIdx >= 0) {
        const afterChevron = consumeLeadingChevronBlock(rest.slice(nextChevronIdx))
        rest = afterChevron ?? ''
        continue
      }
      return ''
    }
    break
  }
  return rest.trim()
}

/**
 * Returns true when a turn's triggering prompt is NOT initiated by the owner:
 * - Orca inter-agent / Worker / Dispatch / Plugin / Item mail (`──── From: ...`)
 * - Pure `[Orca: ...]` / `[Orca rules update: ...]` / `[Your SOUL.md ...]` / `[Your MEMORY.md ...]` system hints
 * - Automation runs (`isAutomationRun`, `Result of "...":`, `[Orca: it is <ISO>, the time you were asked to act at...]`)
 * - Orca system restart / auto-continue / Tidy-up / bot-created / dispatched worker preamble prompts
 *
 * Owner-typed text prefixed with `[Orca: ...]` hints is NOT excluded: the leading hints are stripped first
 * and the remaining text is judged on its own merits.
 */
export function isNonOwnerTurnPrompt(raw: string | null | undefined, meta?: NonOwnerTurnMeta): boolean {
  if (meta?.isAutomationRun) return true
  if (meta?.promptMailType) return true
  if (meta?.isDispatchedWorkerPrompt) return true

  const trimmed = (raw || '').trim()
  if (!trimmed) return false
  if (AUTOMATION_TIME_MARKER_RE.test(trimmed)) return true

  const stripped = stripLeadingSystemHints(trimmed)
  if (!stripped) return true

  if (MAIL_ENVELOPE_START_RE.test(stripped)) return true
  if (AUTOMATION_RESULT_START_RE.test(stripped)) return true
  if (ORCA_RESTARTED_START_RE.test(stripped)) return true
  if (ORCA_CONTINUE_RETRY_START_RE.test(stripped)) return true
  if (BOARD_CONTINUE_START_RE.test(stripped)) return true
  if (ORCA_TIDY_UP_START_RE.test(stripped)) return true
  if (ORCA_BOT_CREATED_START_RE.test(stripped)) return true
  if (ORCA_WORKER_PREAMBLE_START_RE.test(stripped)) return true
  return false
}

/** Returns the owner's actual prompt text with leading `[Orca: ...]` hints stripped, or `''` for non-owner turns. */
export function extractOwnerPromptText(raw: string | null | undefined, meta?: NonOwnerTurnMeta): string {
  if (isNonOwnerTurnPrompt(raw, meta)) return ''
  return stripLeadingSystemHints(raw || '').trim()
}

/**
 * Detects persisted snapshot/activeTurn text (title or promptPreview) originating from a non-owner turn,
 * including legacy records whose `──── From: ... ──── Subject:` header had already been stripped.
 */
export function isNonOwnerPersistedTurnText(text: string | null | undefined): boolean {
  const trimmed = (text || '').trim()
  if (!trimmed) return false
  if (isNonOwnerTurnPrompt(trimmed)) return true
  const stripped = stripLeadingSystemHints(trimmed)
  if (!stripped) return true
  return PERSISTED_NON_OWNER_TEXT_PATTERNS.some((re) => re.test(stripped))
}

const LEDGER_MAX_RECORDS = 400

export function emptyTitleLedger(): PersistedTitleLedger {
  return { version: 1, records: {} }
}

export function normalizeTitleLedger(raw: unknown): PersistedTitleLedger {
  if (!raw || typeof raw !== 'object') return emptyTitleLedger()
  const obj = raw as { version?: number; records?: Record<string, unknown> }
  if (obj.version !== 1 || !obj.records || typeof obj.records !== 'object') return emptyTitleLedger()
  const records: Record<string, TitleLedgerRecord> = {}
  for (const [id, val] of Object.entries(obj.records)) {
    if (!val || typeof val !== 'object') continue
    const r = val as Partial<TitleLedgerRecord>
    if (typeof r.title !== 'string' || !r.title.trim()) continue
    records[id] = {
      title: r.title.trim(),
      turnCount: typeof r.turnCount === 'number' && Number.isFinite(r.turnCount) ? r.turnCount : 1,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
      settled: Boolean(r.settled),
      ...(typeof r.turnFingerprint === 'string' && r.turnFingerprint.trim()
        ? { turnFingerprint: r.turnFingerprint.trim() }
        : {}),
      ...(r.manual ? { manual: true } : {}),
      ...(typeof r.manualTurnFingerprint === 'string' && r.manualTurnFingerprint.trim()
        ? { manualTurnFingerprint: r.manualTurnFingerprint.trim() }
        : {}),
      ...(r.nativeSynced === false ? { nativeSynced: false } : {}),
      ...(typeof r.nativeTitleAtWrite === 'string' && r.nativeTitleAtWrite.trim()
        ? { nativeTitleAtWrite: r.nativeTitleAtWrite.trim() }
        : {})
    }
  }
  return { version: 1, records }
}

export function rememberTitle(
  prev: PersistedTitleLedger,
  sessionId: string,
  record: TitleLedgerRecord
): PersistedTitleLedger {
  const next = { ...prev.records, [sessionId]: record }
  const entries = Object.entries(next)
  if (entries.length > LEDGER_MAX_RECORDS) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    return { version: 1, records: Object.fromEntries(entries.slice(0, LEDGER_MAX_RECORDS)) }
  }
  return { version: 1, records: next }
}

const REQUEST_MAIL_RE = /^[─—–━-]{2,}\s*From:[^\n]*\((?:handoff|question)\)[^\n]*\n+Subject:\s*([^\n]+)/i
const REQUEST_WITHDRAWN_RE = /^(?:收回|撤回|取消|withdraw|recall|cancel)/i

/**
 * Subject of the request a Bot side chat was just handed. One side chat is reused for several requests, so its title
 * must follow the current one instead of staying on the first.
 */
export function requestTitleFromPrompt(prompt: string | null | undefined): string {
  const subject = (REQUEST_MAIL_RE.exec((prompt || '').trim())?.[1] ?? '').trim()
  return subject && !REQUEST_WITHDRAWN_RE.test(subject) ? subject.slice(0, 60) : ''
}

/** Strips old date/category prefixes like `1211 | 探索 | ` or `1211｜优化｜` from display or raw titles. */
export function stripLegacyStampPrefix(title: string): string {
  let s = (title || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_STAMP_RE, '').trim()
  s = s.replace(LEGACY_DATE_ONLY_RE, '').trim()
  return s
}

/** Strips Orca Agent Mail `From: ... ────` envelope headers while preserving `Subject:` and task body. */
export function stripMailEnvelopeHeader(raw: string): string {
  const s = (raw || '')
    .replace(INLINE_ENVELOPE_HEADER_RE, ' ')
    .replace(ENVELOPE_RE, ' ')
    .replace(/^[-─—–━\s]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s
}

function hashFingerprintText(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

/** Strips slash commands, image placeholders, URLs, system hints, and mail envelopes to judge real semantic substance. */
export function extractSemanticText(raw: string): string {
  return stripMailEnvelopeHeader(stripLeadingSystemHints(raw))
    .replace(IMAGE_TAG_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(SLASH_CMD_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Computes a stable turn fingerprint for a multi-turn Home Chat so:
 * - Switching to a new concrete owner-initiated task prompt produces a new fingerprint and invalidates the old title.
 * - Non-owner turns (Worker/Item/Plugin mail, `[Orca: ...]` system hints, automation runs) preserve `existingFingerprint`
 *   and never hijack the fingerprint or invalidate the previous owner turn's title.
 * - Vague follow-ups (e.g. "/short", "继续", "ok") or streaming ticks preserve `existingFingerprint` to avoid redundant AI churn.
 */
export function computeHomeChatTurnFingerprint(input: {
  prompt?: string | null
  lastAssistantMessage?: string | null
  existingFingerprint?: string | null
  isAutomationRun?: boolean
  promptMailType?: string
  isDispatchedWorkerPrompt?: boolean
}): string | null {
  const existing = (input.existingFingerprint || '').trim()
  const nonOwnerMeta: NonOwnerTurnMeta = {
    isAutomationRun: input.isAutomationRun,
    promptMailType: input.promptMailType,
    isDispatchedWorkerPrompt: input.isDispatchedWorkerPrompt
  }
  if (isNonOwnerTurnPrompt(input.prompt, nonOwnerMeta)) {
    return existing || null
  }

  const cleanPrompt = extractOwnerPromptText(input.prompt, nonOwnerMeta)
  if (cleanPrompt && !isVagueOpeningMessage(cleanPrompt)) {
    const keyText = cleanPrompt.slice(0, 180).toLowerCase()
    return `p:${hashFingerprintText(keyText)}`
  }
  if (existing) return existing
  if (input.isAutomationRun) return null

  const cleanAssistant = stripMailEnvelopeHeader(input.lastAssistantMessage || '')
  if (cleanAssistant && !NO_REPLY_RE.test(cleanAssistant) && extractSemanticText(cleanAssistant).length >= 24) {
    const keyText = cleanAssistant.slice(0, 160).toLowerCase()
    return `a:${hashFingerprintText(keyText)}`
  }
  return null
}

/** Resolves the effective display title for a Bot Home Chat from local title ledger without mutating Orca's native Home title. */
export function resolveHomeChatDisplayTitle(
  input: {
    prompt?: string | null
    lastAssistantMessage?: string | null
    isAutomationRun?: boolean
    promptMailType?: string
    isDispatchedWorkerPrompt?: boolean
  },
  ledgerRec?: TitleLedgerRecord
): { title: string; turnFingerprint: string | null; stale: boolean } {
  const turnFingerprint = computeHomeChatTurnFingerprint({
    prompt: input.prompt,
    lastAssistantMessage: input.lastAssistantMessage,
    existingFingerprint: ledgerRec?.turnFingerprint,
    isAutomationRun: input.isAutomationRun,
    promptMailType: input.promptMailType,
    isDispatchedWorkerPrompt: input.isDispatchedWorkerPrompt
  })
  const cachedTitle = (ledgerRec?.title || '').trim()
  const isPlaceholder = !cachedTitle || /^(?:主聊天|Home|Home Chat)$/i.test(cachedTitle)
  if (!isPlaceholder) {
    const lockedFp = ledgerRec?.manual ? (ledgerRec.manualTurnFingerprint || ledgerRec.turnFingerprint) : ledgerRec?.turnFingerprint
    const fpMatches =
      !turnFingerprint || !lockedFp || lockedFp === turnFingerprint
    if (fpMatches) {
      return { title: cachedTitle, turnFingerprint, stale: false }
    }
    return { title: '主聊天', turnFingerprint, stale: true }
  }
  return { title: '主聊天', turnFingerprint, stale: false }
}

/** True when a user opening line is too short/vague (e.g. "继续", "/plan 你看这个", only a link). */
export function isVagueOpeningMessage(raw: string): boolean {
  const sem = extractSemanticText(raw)
  if (!sem) return true
  if (VAGUE_ONLY_RE.test(sem)) return true
  if (sem.length < 10) return true
  if (/^(?:你看|看下|看看|帮我看|参考)(?:这个|这几个|这张|上面|下面)?(?:截图|图|链接|帖子)?[，,。.！!？?]*$/.test(sem)) {
    return true
  }
  return false
}

/** True when a current tab title looks like an unpolished raw prompt, slash command, legacy stamp, or generic placeholder. */
export function titleNeedsAiUpgrade(
  currentTitle: string,
  ledgerRec?: TitleLedgerRecord,
  opts?: TitleUpgradeOptions
): boolean {
  const trimmed = (currentTitle || '').trim()
  const fp = (opts?.turnFingerprint || '').trim()

  // Respect explicit Board Pro manual renames for the locked turn; unlock automatically on a new concrete turn.
  if (ledgerRec?.manual && ledgerRec.title) {
    const lockedFp = (ledgerRec.manualTurnFingerprint || ledgerRec.turnFingerprint || '').trim()
    if (!lockedFp || !fp || lockedFp === fp) {
      return false
    }
  }

  if (opts?.isHomeChat) {
    if (fp) {
      if (!ledgerRec) return true
      if (ledgerRec.turnFingerprint !== fp) return true
      return !ledgerRec.settled
    }
    if (ledgerRec?.settled && trimmed && !/^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) {
      return false
    }
    if (!trimmed || /^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) return true
    return !ledgerRec
  }

  if (!trimmed) return true
  if (/^(?:New Chat|Antigravity Chat|Claude Chat|Codex Chat)$/i.test(trimmed)) return false
  if (/^(?:任务[:：]|跟进(?:优化)?任务[:：]|You are working inside Orca)/i.test(trimmed)) return false
  if (/^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) return true

  // Multi-turn regular chat: when a brand-new substantive turn starts (new fingerprint or diverged activeTurn),
  // unlock AI retitling so the card & sidebar follow the latest topic instead of staying frozen on turn 1.
  const turnChanged =
    Boolean(fp && ledgerRec?.turnFingerprint && ledgerRec.turnFingerprint !== fp) ||
    Boolean(opts?.turnTitleDiverged)
  if (turnChanged) {
    return true
  }

  // Local-only fallback title already settled for this turn (e.g. CLI/terminal session whose native rename failed):
  // do not re-trigger AI titling while the turn has not changed and the native title stayed untouched.
  if (
    ledgerRec?.settled &&
    ledgerRec.nativeSynced === false &&
    (!ledgerRec.nativeTitleAtWrite || trimmed === ledgerRec.nativeTitleAtWrite)
  ) {
    return false
  }

  // Respect user's native manual rename in Orca sidebar if they changed it away from our last written title within the same turn.
  if (ledgerRec && ledgerRec.title && trimmed !== ledgerRec.title && !LEGACY_STAMP_RE.test(trimmed)) {
    return false
  }
  if (ledgerRec?.settled && trimmed === ledgerRec.title) {
    return false
  }

  // Legacy stamped title or raw slash command / generic placeholder should be upgraded.
  if (LEGACY_STAMP_RE.test(trimmed) || LEGACY_DATE_ONLY_RE.test(trimmed)) return true
  if (/^\/[a-z0-9_-]+/i.test(trimmed)) return true
  if (
    /^(?:claude|codex|antigravity|opencode|cursor|qoder|qoder-cn|qodercli|qoderclicn|omp|dsh|pi|kimi|kiro|grok|minimax-code|hermes)(?:\s+[0-9a-f]{4,})?$/i.test(
      trimmed
    )
  ) {
    return true
  }
  if (trimmed.length > 26 || isVagueOpeningMessage(trimmed)) return true
  return !ledgerRec
}

function filterOwnerTranscriptMessages(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  let skipAssistantForNonOwnerTurn = false
  let sawAnyUser = false
  for (const m of messages) {
    if (m.role === 'user') {
      sawAnyUser = true
      if (isNonOwnerTurnPrompt(m.text)) {
        skipAssistantForNonOwnerTurn = true
        continue
      }
      skipAssistantForNonOwnerTurn = false
      const ownerText = extractOwnerPromptText(m.text)
      if (ownerText) {
        out.push({ role: 'user', text: ownerText })
      }
    } else if (m.role === 'assistant') {
      if (skipAssistantForNonOwnerTurn) continue
      const clean = stripMailEnvelopeHeader(m.text || '')
      if (clean && !NO_REPLY_RE.test(clean)) {
        out.push({ role: 'assistant', text: clean })
      }
    }
  }
  // If the transcript contained user turns and EVERY single one was non-owner, do not fabricate a title from stray replies.
  if (sawAnyUser && !out.some((m) => m.role === 'user')) {
    return []
  }
  return out
}

function buildHomeChatTitleContextFromTranscript(
  messages: readonly TranscriptMessage[],
  opts?: BuildTitleContextOptions
): TitleContext {
  const cleaned = filterOwnerTranscriptMessages(messages)

  const nonOwnerMeta: NonOwnerTurnMeta = {
    isAutomationRun: opts?.isAutomationRun,
    promptMailType: opts?.promptMailType,
    isDispatchedWorkerPrompt: opts?.isDispatchedWorkerPrompt
  }
  const cleanPrompt =
    extractOwnerPromptText(opts?.currentPrompt, nonOwnerMeta) ||
    extractOwnerPromptText(opts?.fallbackPrompt, nonOwnerMeta)
  const promptIsClear = Boolean(cleanPrompt && !isVagueOpeningMessage(cleanPrompt))

  // Scan backwards from the tail to locate the most recent concrete OWNER task turn
  // (ignoring non-owner system/Worker/Item/Plugin/automation turns and vague follow-ups like "/short" or "继续").
  let anchorIdx = -1
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    if (cleaned[i].role === 'user' && !isVagueOpeningMessage(cleaned[i].text)) {
      anchorIdx = i
      break
    }
  }

  const users: string[] = []
  let assistantSample = ''

  if (anchorIdx >= 0) {
    const tailSlice = cleaned.slice(anchorIdx)
    for (const m of tailSlice) {
      if (m.role === 'user') {
        if (users.length < 3) users.push(m.text.slice(0, 320))
      } else if (m.role === 'assistant') {
        if (!assistantSample || m.text.length > assistantSample.length) {
          assistantSample = m.text.slice(0, 420)
        }
      }
    }
  } else {
    // No concrete user turn in the returned tail window (e.g. long history truncated to a short command + wrap-up reply):
    // collect the latest meaningful assistant summary and trailing owner prompts.
    for (let i = cleaned.length - 1; i >= 0; i -= 1) {
      const m = cleaned[i]
      if (m.role === 'assistant') {
        if (!assistantSample || (extractSemanticText(assistantSample).length < 24 && m.text.length > assistantSample.length)) {
          assistantSample = m.text.slice(0, 420)
        }
      } else if (m.role === 'user' && users.length < 2) {
        users.unshift(m.text.slice(0, 320))
      }
      if (assistantSample && extractSemanticText(assistantSample).length >= 24 && users.length >= 1) {
        break
      }
    }
  }

  // If the live `currentPrompt` represents a brand-new concrete owner task not yet reflected at the transcript anchor,
  // prioritize `currentPrompt` and discard any earlier task's stale assistant summary!
  if (promptIsClear) {
    const promptPrefix = cleanPrompt.slice(0, 48).toLowerCase()
    const matchesExistingUser = users.some((u) => {
      const uLower = u.toLowerCase()
      return uLower.includes(promptPrefix) || cleanPrompt.toLowerCase().includes(uLower.slice(0, 48))
    })
    if (!matchesExistingUser) {
      return {
        ready: true,
        richEnough: true,
        turnCount: 1,
        userSamples: [cleanPrompt.slice(0, 320)],
        assistantSample: ''
      }
    }
  }

  if (users.length === 0 && !assistantSample) {
    const fallbackAssistant = stripMailEnvelopeHeader(opts?.currentAssistantMessage || '')
    if (fallbackAssistant && !NO_REPLY_RE.test(fallbackAssistant)) {
      assistantSample = fallbackAssistant.slice(0, 420)
    }
    if (cleanPrompt && users.length === 0) {
      users.push(cleanPrompt.slice(0, 320))
    }
  }

  if (users.length === 0 && !assistantSample) {
    return { ready: false, richEnough: false, turnCount: 0, userSamples: [], assistantSample: '' }
  }

  const anyClearUser = users.some((u) => !isVagueOpeningMessage(u))
  const assistantHasSubstance = extractSemanticText(assistantSample).length >= 24
  const richEnough = anyClearUser || assistantHasSubstance
  const ready = richEnough || users.length >= 2

  return {
    ready,
    richEnough,
    turnCount: Math.max(users.length, assistantSample ? 1 : 0),
    userSamples: users,
    assistantSample
  }
}

const GENERIC_PREV_TITLE_RE = /^(?:主聊天|Home|Home Chat|New Chat|Antigravity Chat|Claude Chat|Codex Chat|未命名对话|Untitled Chat|未分组工作区)$/i

function sanitizePreviousTitleRef(raw: string | null | undefined): string | undefined {
  const cleaned = stripLegacyStampPrefix(raw || '').trim()
  if (!cleaned || GENERIC_PREV_TITLE_RE.test(cleaned)) return undefined
  return cleaned.slice(0, 40)
}

/** Collects the first 1-3 meaningful owner turns (or latest concrete owner turn for Home Chats / multi-turn updates) so AI summarizes the real goal. */
export function buildTitleContextFromTranscript(
  messages: readonly TranscriptMessage[],
  opts?: BuildTitleContextOptions
): TitleContext {
  const previousTitle = sanitizePreviousTitleRef(opts?.previousTitle)
  if (opts?.isHomeChat || opts?.preferLatestTurn) {
    const latestCtx = buildHomeChatTitleContextFromTranscript(messages, opts)
    return previousTitle ? { ...latestCtx, previousTitle } : latestCtx
  }

  const ownerMessages = filterOwnerTranscriptMessages(messages)
  const users: string[] = []
  let assistantSample = ''

  for (const m of ownerMessages) {
    const clean = m.text
    if (!clean) continue
    if (m.role === 'user') {
      if (users.length < 3) users.push(clean.slice(0, 320))
    } else if (m.role === 'assistant' && !assistantSample) {
      assistantSample = clean.slice(0, 420)
    } else if (m.role === 'assistant' && users.length <= 2 && clean.length > assistantSample.length) {
      assistantSample = clean.slice(0, 420)
    }
  }

  if (users.length === 0 && !assistantSample) {
    const nonOwnerMeta: NonOwnerTurnMeta = {
      isAutomationRun: opts?.isAutomationRun,
      promptMailType: opts?.promptMailType,
      isDispatchedWorkerPrompt: opts?.isDispatchedWorkerPrompt
    }
    const fallbackUser =
      extractOwnerPromptText(opts?.currentPrompt, nonOwnerMeta) ||
      extractOwnerPromptText(opts?.fallbackPrompt, nonOwnerMeta)
    if (fallbackUser) {
      users.push(fallbackUser.slice(0, 320))
    }
    const fallbackAssistant = stripMailEnvelopeHeader(opts?.currentAssistantMessage || '')
    if (fallbackAssistant && !NO_REPLY_RE.test(fallbackAssistant)) {
      assistantSample = fallbackAssistant.slice(0, 420)
    }
  }

  if (users.length === 0 && !assistantSample) {
    return { ready: false, richEnough: false, turnCount: 0, userSamples: [], assistantSample: '' }
  }

  const firstClear = users[0] ? !isVagueOpeningMessage(users[0]) : false
  const anyLaterClear = users.slice(1).some((u) => !isVagueOpeningMessage(u))
  const assistantHasSubstance = extractSemanticText(assistantSample).length >= 24

  const richEnough = firstClear || anyLaterClear || (users.length >= 2 && assistantHasSubstance) || assistantHasSubstance
  const ready = richEnough || users.length >= 2

  return {
    ready,
    richEnough,
    turnCount: users.length,
    userSamples: users,
    assistantSample
  }
}

const FOLLOW_AGENT_BY_PROVIDER: Readonly<Record<string, SessionTitleAgent>> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity'
}
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,119}$/
const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/
const ACCOUNT_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/

/**
 * Maps the launch facts of the conversation being titled to a one-shot title route that follows ITS OWN Agent and model.
 * Returns `null` (caller degrades to the legacy default chain) when the provider has no side-effect-free one-shot CLI
 * here (e.g. omp / dsh / unknown), or when the conversation has no recorded model (terminals, never-launched chats) —
 * we never guess a model for the user.
 */
export function resolveSessionTitleRoute(info: SessionLaunchInfo | null | undefined): SessionTitleRoute | null {
  if (!info) return null
  const provider = (info.provider || '').trim().toLowerCase()
  const agent = FOLLOW_AGENT_BY_PROVIDER[provider]
  if (!agent) return null
  const model = (info.model || '').trim()
  if (!model || !MODEL_ID_RE.test(model)) return null
  const envName = (info.accountHomeVariable || '').trim()
  const envPath = (info.accountHomePath || '').trim()
  const accountEnv =
    ACCOUNT_ENV_NAME_RE.test(envName) && envPath && ABSOLUTE_PATH_RE.test(envPath) && !envPath.includes('\0')
      ? { name: envName, path: envPath }
      : undefined
  return { agent, model, ...(accountEnv ? { accountEnv } : {}) }
}

/** Human-readable `agent · model` label for logs and toasts. */
export function describeSessionTitleRoute(route: SessionTitleRoute): string {
  return `${route.agent} · ${route.model}`
}

const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9._+-]/
const TRAILING_DANGLING_PUNCT_RE = /[\s\-_/:：·•,，、;；。!！?？(（\[【+]+$/g
const TRAILING_DANGLING_CN_PARTICLE_RE = /[与和及并至到在为的中]+$/g

/**
 * Truncates a generated title cleanly without slicing through the middle of an English word or version token (e.g. `v0.1.10` -> `v`).
 */
export function trimTitleAtWordBoundary(input: string, maxLen = 24, maxSoftLen = 28): string {
  let s = (input || '').trim()
  if (s.length <= maxLen) return s

  let cut = maxLen
  // If `maxLen` lands inside a contiguous ASCII word/version token (e.g. `Framework`, `v0.1.10`, `tsconfig`),
  // either keep the whole token if it finishes within `maxSoftLen`, or drop the partial token cleanly.
  if (ASCII_TOKEN_CHAR_RE.test(s[cut - 1] || '') && ASCII_TOKEN_CHAR_RE.test(s[cut] || '')) {
    let tokenStart = cut - 1
    while (tokenStart > 0 && ASCII_TOKEN_CHAR_RE.test(s[tokenStart - 1])) tokenStart -= 1
    let tokenEnd = cut
    while (tokenEnd < s.length && ASCII_TOKEN_CHAR_RE.test(s[tokenEnd])) tokenEnd += 1

    if (tokenEnd <= maxSoftLen) {
      cut = tokenEnd
    } else if (tokenStart >= 8) {
      cut = tokenStart
    } else {
      cut = Math.min(s.length, maxSoftLen)
    }
  }

  let out = s.slice(0, cut).replace(TRAILING_DANGLING_PUNCT_RE, '').trim()
  // Also strip a lone trailing version prefix like ` v` left right at the boundary.
  if (/\s+v$/i.test(out) && out.replace(/\s+v$/i, '').trim().length >= 8) {
    out = out.replace(/\s+v$/i, '').trim()
  }
  // If we dropped a trailing token and exposed a dangling Chinese conjunction (e.g. `升级与`), trim it cleanly.
  if (cut < s.length) {
    const cleaned = out.replace(TRAILING_DANGLING_CN_PARTICLE_RE, '').replace(TRAILING_DANGLING_PUNCT_RE, '').trim()
    if (cleaned.length >= 8) out = cleaned
  }
  return out
}

/** Cleans LLM output into a crisp 6-24 char pure topic title without dates, category prefixes, quotes, or markdown. */
export function sanitizeGeneratedTitle(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  // Take first non-empty line.
  const firstLine = s
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  s = firstLine || ''
  s = s
    .replace(/^["'“”‘’`「」【】\s]+|["'“”‘’`「」【】\s]+$/g, '')
    .replace(/^(?:标题|主题|title)\s*[:：]\s*/i, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
  s = stripLegacyStampPrefix(s)
  s = s.replace(/^(?:今天|昨天|前天)\s*\d{1,2}:\d{2}\s*/g, '')
  s = s.replace(/[。！？!?；;，,]+$/g, '').trim()
  if (s.length > 24) {
    s = trimTitleAtWordBoundary(s, 24, 28)
  }
  return s.length >= 3 ? s : ''
}

export function buildTitlePrompt(ctx: TitleContext): string {
  const userLines = ctx.userSamples.map((u, i) => `用户第 ${i + 1} 轮：${u}`).join('\n')
  const assistantLine = ctx.assistantSample ? `\n助手核心回应：${ctx.assistantSample}` : ''
  const prevLine = ctx.previousTitle
    ? `5. 上一轮参考标题为「${ctx.previousTitle}」（仅供参考）：若最新一轮已切换为全新话题或不同问题，请彻底重写为最新话题标题；若明显仍是同一任务的细节追问，请保留核心主题并按最新进展微调；`
    : ''
  return [
    '你是一个对话标题提炼器。请根据下面的对话内容，输出一个精准、自然的中文标题。',
    '严格要求：',
    '1. 长度控制在 8 到 18 个汉字（含英文项目名不超过 22 个字符）；',
    '2. 直接概括用户真正要完成的目标或问题，不要照抄斜杠命令词（如 "/plan"）、"你看这个"、"继续" 等口头禅；',
    '3. 不要包含任何日期、时间、星期，也不要加「探索 |」「优化 |」「修复 |」这类前缀；',
    '4. 只输出最终标题这一行纯文本，不要加引号、书名号、解释或句号；',
    prevLine,
    '',
    userLines,
    assistantLine
  ]
    .filter(Boolean)
    .join('\n')
}

function findBinaryOnPath(name: string, extraPaths: string[] = []): string | null {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // ignore
    }
  }
  for (const extra of extraPaths) {
    if (existsSync(extra)) return extra
  }
  return null
}

function execText(
  bin: string,
  args: string[],
  stdinText: string | undefined,
  timeoutMs: number,
  cwd: string = tmpdir(),
  extraEnv?: Record<string, string>
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(extraEnv ?? {}) }
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve({ ok: false, stdout, stderr: 'timeout' })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr })
    })
    if (stdinText) child.stdin.write(stdinText)
    child.stdin.end()
  })
}

export function buildClaudeCliArgs(model: string): string[] {
  const effModel = model.trim() || 'haiku'
  return [
    '-p',
    '--model',
    effModel,
    '--output-format',
    'text',
    '--no-session-persistence',
    '--tools',
    '',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}'
  ]
}

export function buildCodexCliArgs(model: string): string[] {
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral']
  if (model.trim()) args.push('--model', model.trim())
  args.push('-')
  return args
}

async function generateViaClaudeCli(
  prompt: string,
  model: string,
  extraEnv?: Record<string, string>
): Promise<string | null> {
  const home = process.env.HOME || ''
  const bin = findBinaryOnPath('claude', [path.join(home, '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'])
  if (!bin) return null
  const res = await execText(bin, buildClaudeCliArgs(model), prompt, 20_000, tmpdir(), extraEnv)
  if (!res.ok) return null
  const clean = sanitizeGeneratedTitle(res.stdout)
  return clean || null
}

async function generateViaCodexCli(
  prompt: string,
  model: string,
  extraEnv?: Record<string, string>
): Promise<string | null> {
  const bin = findBinaryOnPath('codex', ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'])
  if (!bin) return null
  const res = await execText(bin, buildCodexCliArgs(model), prompt, 25_000, tmpdir(), extraEnv)
  if (!res.ok) return null
  const clean = sanitizeGeneratedTitle(res.stdout)
  return clean || null
}

export function buildAgyCliArgs(model: string, prompt: string): string[] {
  // `-p` must be attached with `=`: a bare `-p` swallows the next flag (`--model`) as its prompt.
  const effModel = (model || '').trim()
  return effModel
    ? ['--model', effModel, '--output-format', 'json', '--mode', 'plan', `-p=${prompt}`]
    : ['--output-format', 'json', '--mode', 'plan', `-p=${prompt}`]
}

/**
 * Filters a configured model ID when running the multi-provider `auto` fallback chain so a model belonging
 * to another CLI/agent (e.g. `qoder-*`, `deepseek*`, `claude-*` -> codex, `gpt-*` -> claude/agy) is never
 * forwarded to an incompatible CLI where it would cause a hard flag/model error.
 */
export function resolveModelForDefaultProvider(target: SessionTitleAgent, rawModel: string): string {
  const clean = (rawModel || '').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (target === 'claude') {
    return /^(?:haiku|sonnet|opus|claude[-/._]|anthropic\/)/i.test(lower) ? clean : ''
  }
  if (target === 'codex') {
    return /^(?:gpt[-/._]|o[134](?:[-/._]|$)|codex|openai\/)/i.test(lower) ? clean : ''
  }
  return /^(?:gemini[-/._]|claude[-/._]|antigravity[-/._]|google\/)/i.test(lower) ? clean : ''
}

/** Exponential backoff for background auto-titling failures so broken sessions never flash loading every 45s. */
export function computeTitleRetryCooldownMs(failCount: number): number {
  if (failCount <= 0) return 45_000
  if (failCount === 1) return 2 * 60_000
  if (failCount === 2) return 10 * 60_000
  return 30 * 60_000
}

/** Parses `agy --output-format json` output; failures (quota / 429 / empty) come back as `title: null`. */
export function parseAgyPrintJson(stdout: string): { title: string | null; conversationId: string | null } {
  const lines = (stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      const obj = JSON.parse(line) as { conversation_id?: unknown; status?: unknown; response?: unknown; error?: unknown }
      const conversationId = typeof obj.conversation_id === 'string' && obj.conversation_id ? obj.conversation_id : null
      const failed = String(obj.status || '').toUpperCase() === 'ERROR' || Boolean(obj.error)
      const title = !failed && typeof obj.response === 'string' ? sanitizeGeneratedTitle(obj.response) || null : null
      return { title, conversationId }
    } catch {
      continue
    }
  }
  return { title: null, conversationId: null }
}

function accountEnvOf(route: SessionTitleRoute): Record<string, string> | undefined {
  return route.accountEnv && existsSync(route.accountEnv.path)
    ? { [route.accountEnv.name]: route.accountEnv.path }
    : undefined
}

async function generateViaAgyCli(
  prompt: string,
  model: string,
  extraEnv?: Record<string, string>
): Promise<string | null> {
  const home = process.env.HOME || ''
  const bin = findBinaryOnPath('agy', [path.join(home, '.local/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'])
  if (!bin) return null
  const res = await execText(bin, buildAgyCliArgs(model, prompt), undefined, 30_000, tmpdir(), extraEnv)
  const parsed = parseAgyPrintJson(res.stdout)
  // `agy -p` persists a conversation per call (even on failure); remove exactly the one we created so a background
  // titler never fills the user's agy conversation list.
  if (parsed.conversationId && /^[A-Za-z0-9-]{8,64}$/.test(parsed.conversationId)) {
    await execText(bin, ['conversations', 'clean', '--yes', parsed.conversationId], undefined, 10_000, tmpdir(), extraEnv)
  }
  return parsed.title
}

/** One-shot title generation on the conversation's own Agent + model. Returns null on ANY failure (caller degrades). */
export async function generateViaSessionRoute(prompt: string, route: SessionTitleRoute): Promise<string | null> {
  try {
    if (route.agent === 'claude') return await generateViaClaudeCli(prompt, route.model, accountEnvOf(route))
    if (route.agent === 'codex') return await generateViaCodexCli(prompt, route.model, accountEnvOf(route))
    return await generateViaAgyCli(prompt, route.model, accountEnvOf(route))
  } catch {
    return null
  }
}

async function generateViaOpenAiCompatible(prompt: string, cfg: TitleConfig): Promise<string | null> {
  const base = (cfg.apiBaseUrl || '').trim().replace(/\/+$/, '')
  const key = (cfg.apiKey || '').trim()
  const model = (cfg.model || '').trim() || 'gpt-4o-mini'
  if (!base || !key) return null

  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 48,
        messages: [
          { role: 'system', content: '你只输出一行精炼中文标题，不带日期、分类前缀和引号。' },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    })
    if (!resp.ok) return null
    const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const text = json?.choices?.[0]?.message?.content || ''
    return sanitizeGeneratedTitle(text) || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** True when the user kept the defaults (`auto` provider, blank model) so the title should follow the conversation. */
export function shouldFollowSessionModel(cfg: Pick<TitleConfig, 'provider' | 'model'>): boolean {
  return cfg.provider === 'auto' && !(cfg.model || '').trim()
}

export interface DefaultChainProviders {
  claude?: (prompt: string, model: string) => Promise<string | null>
  antigravity?: (prompt: string, model: string) => Promise<string | null>
  codex?: (prompt: string, model: string) => Promise<string | null>
  openaiCompatible?: (prompt: string, cfg: TitleConfig) => Promise<string | null>
}

export async function generateSemanticTitle(
  ctx: TitleContext,
  cfg: TitleConfig,
  hooks?: {
    log?: (message: string) => void
    /** Test seam: replaces the real one-shot CLI call of the follow route. */
    viaRoute?: typeof generateViaSessionRoute
    /** Test seam: replaces the legacy default chain used for explicit providers and for degrading. */
    defaultChain?: (prompt: string, cfg: TitleConfig) => Promise<string | null>
    /** Test seam: replaces individual CLI providers inside the default fallback chain. */
    defaultProviders?: DefaultChainProviders
  }
): Promise<string | null> {
  const prompt = buildTitlePrompt(ctx)
  if (cfg.followRoute && shouldFollowSessionModel(cfg)) {
    const via = hooks?.viaRoute ?? generateViaSessionRoute
    const followed = await via(prompt, cfg.followRoute)
    if (followed) {
      hooks?.log?.(`title route: ${describeSessionTitleRoute(cfg.followRoute)} (follow session)`)
      return followed
    }
    hooks?.log?.(`title route: ${describeSessionTitleRoute(cfg.followRoute)} unavailable → fallback to default chain`)
  }
  if (hooks?.defaultChain) {
    return hooks.defaultChain(prompt, cfg)
  }
  return generateViaDefaultChain(prompt, cfg, hooks?.log, hooks?.defaultProviders)
}

/** Default fallback chain: explicit provider as configured, else `auto` = claude -> antigravity (agy) -> codex -> custom API. */
async function generateViaDefaultChain(
  prompt: string,
  cfg: TitleConfig,
  log?: (message: string) => void,
  providers?: DefaultChainProviders
): Promise<string | null> {
  const runClaude = providers?.claude ?? ((p: string, m: string) => generateViaClaudeCli(p, m))
  const runAgy = providers?.antigravity ?? ((p: string, m: string) => generateViaAgyCli(p, m))
  const runCodex = providers?.codex ?? ((p: string, m: string) => generateViaCodexCli(p, m))
  const runOpenAi = providers?.openaiCompatible ?? generateViaOpenAiCompatible

  if (cfg.provider === 'openai-compatible') {
    return runOpenAi(prompt, cfg)
  }
  if (cfg.provider === 'claude') {
    return runClaude(prompt, cfg.model)
  }
  if (cfg.provider === 'codex') {
    return runCodex(prompt, cfg.model)
  }
  // auto: prefer fast local claude haiku -> antigravity (agy) -> codex -> configured openai-compatible API.
  // Filter incompatible cross-provider models so foreign agent models (e.g. qoder / deepseek) never break a fallback CLI.
  const viaClaude = await runClaude(prompt, resolveModelForDefaultProvider('claude', cfg.model))
  if (viaClaude) {
    log?.('title route: claude (default chain)')
    return viaClaude
  }
  const viaAgy = await runAgy(prompt, resolveModelForDefaultProvider('antigravity', cfg.model))
  if (viaAgy) {
    log?.('title route: antigravity (default chain)')
    return viaAgy
  }
  const viaCodex = await runCodex(prompt, resolveModelForDefaultProvider('codex', cfg.model))
  if (viaCodex) {
    log?.('title route: codex (default chain)')
    return viaCodex
  }
  if (cfg.apiBaseUrl && cfg.apiKey) {
    const viaApi = await runOpenAi(prompt, cfg)
    if (viaApi) {
      log?.('title route: openai-compatible (default chain)')
      return viaApi
    }
  }
  log?.('title route: all default chain providers unavailable')
  return null
}

/** Fits the title ledger under `budgetBytes` by dropping the least recently updated titles first. */
export function fitTitleLedgerForStorage(
  ledger: PersistedTitleLedger,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): PersistedTitleLedger {
  const sizer = new JsonRecordMapSizer<TitleLedgerRecord>((records) => ({ version: 1, records }), ledger.records)
  if (sizer.totalBytes <= budgetBytes) return ledger
  const oldestFirst = Object.entries(ledger.records).sort(
    ([idA, a], [idB, b]) => (a.updatedAt || 0) - (b.updatedAt || 0) || (idA < idB ? -1 : idA > idB ? 1 : 0)
  )
  for (const [id] of oldestFirst) {
    if (sizer.totalBytes <= budgetBytes) break
    sizer.remove(id)
  }
  return sizer.build() as PersistedTitleLedger
}
