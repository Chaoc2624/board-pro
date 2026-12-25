// Local Orca CLI adapter for dual-track session collection (fast agent-list + slow worktree-ps + conditional slim --full orchestration),
// authoritative Bot topic titles & Home Chat resolution, native chat tab/bot focus, reply reading, and quick replies.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  LiveSession,
  NeedsYouItem,
  NeedsYouQuestion,
  NeedsYouQuestionOption,
  RawAgentState,
  ActiveBgTaskItem,
  SessionInterruption,
  TaskStepItem,
  TaskStepStatus,
  UtteranceIndexDelta,
  UtteranceIndexDeltaEntry
} from './protocol'
import { interruptionLabel, t } from './i18n/index'
import type { BotCatalogRow } from './commandRoom'
import {
  parseModelCatalog,
  AGENT_RATE_LIMIT_KEY,
  exhaustedModelsFromBuckets,
  quotaForAgent,
  type RawRateLimit,
  type WorkerListRow
} from './resumeSwitch'
import type {
  PersistedResumeCatalogAgent,
  PersistedResumeCatalogCache,
  ResumeAgentOption,
  ResumeModelOption
} from './protocol'
import { isQuotaErrorText, isStrongQuotaErrorText } from './quotaErrors'
import { isBareContinueText, type RecoveryFailureFacts } from './recovery'
import { readRecoveryFacts, type RecoveryFactsRequest, type SqliteReader } from './recoveryFacts'
import { parseAgentAccounts, type AgentAccountInfo } from './quotaSwitch'
import {
  computeHomeChatTurnFingerprint,
  isNonOwnerTurnPrompt,
  type SessionLaunchInfo,
  type TranscriptMessage
} from './titler'
import {
  findChatFindInputInTree,
  findNativeChatAnchorInTree,
  isAccessibilityPermissionError,
  parseFocusedElementFromTree
} from './turnLocate'
import {
  insertQuoteIntoActiveChatComposer,
  type InsertQuoteIntoComposerResult
} from './quoteReference'
import {
  ACTIVE_TAB_PROBE_SESSION_ID,
  parseActiveChatFromAxTree,
  type ActiveChatTabProbeResult
} from './activeChatProbe'
import {
  hashText,
  isSilentReply,
  isTidyUpBotChat,
  normalizeReplyHash,
  type TidyUpBotChatInput
} from './state'
import {
  runNativeMacTurnLocate,
  type NativeTurnLocateOptions,
  type NativeTurnLocateOutcome
} from './nativeTurnLocate'
import { isCrossBotEdgeOpenForPropagation } from './domain/graph'

export { isTidyUpBotChat, type TidyUpBotChatInput }

export type FocusChatExpectedState = 'failed' | 'working' | 'waiting' | 'done'

export interface FocusNativeChatOptions {
  initialDelayMs?: number
  /** Bare Orca session ID for disambiguating same-title tabs in a multi-tab workspace. */
  sessionId?: string
  /** Full Orca paneKey (`structured-agent-session-<sid>:...`) when available. */
  paneKey?: string
  /** Target session visual state hint (`failed` / `working` / `waiting` / `done`) for tab disambiguation. */
  expectedState?: FocusChatExpectedState
  /** 0-based order index among same-title sibling tabs in this workspace as final tie-breaker. */
  sameTitleIndex?: number
}

export interface LocateTurnInChatOptions {
  query: string
  chatHint?: string
  /** Optional abort signal cancelled when a newer card jump starts or the worker disposes. */
  signal?: AbortSignal
  /** Auto-close Orca's native Find-in-chat bar after a match has scrolled into view (default: true). */
  autoCloseFindBar?: boolean
}

export type LocateTurnFailureReason =
  | 'empty_query'
  | 'unsupported_platform'
  | 'permission_denied'
  | 'window_not_ready'
  | 'chat_not_ready'
  | 'find_bar_not_opened'
  | 'input_failed'
  | 'no_results'
  | 'timeout'
  | 'aborted'

export interface LocateTurnInChatResult {
  ok: boolean
  matched: boolean
  reason?: LocateTurnFailureReason
  matchText?: string
  detail?: string
  /** True when the Find-in-chat bar was confirmed closed (or already gone) after matching. */
  findBarClosed?: boolean
  /** Mechanism used to close the Find-in-chat bar after matching, if any. */
  closeMethod?: 'close_button' | 'escape' | 'already_closed' | 'skipped'
}

export interface ListSessionsOptions {
  /** 'fast' runs ONLY `agent list --json` and overlays cached hierarchy; 'slow' refreshes `worktree ps` + conditional orchestration. */
  track?: 'fast' | 'slow'
  /** Force fetching orchestration commands (inbox/worker-list/run-list) even if no active working/mail session is seen. */
  forceOrchestration?: boolean
}

export interface AnswerNeedsYouItemOptions {
  targetChatId?: string
  bodyOverride?: string
}

export interface OrcaCliAdapter {
  /** Authoritative session collection returning explicit `partialSnapshot` flag and canonical `CollectedWorldFacts`. */
  listSessionsWithMeta(options?: ListSessionsOptions): Promise<CollectedSessionsResult>
  /** Collects a pure, bucket-free `CollectedWorldFacts` snapshot (Fast Track sets `partialSnapshot: true`). */
  collectWorldFacts?(options?: ListSessionsOptions): Promise<CollectedWorldFacts>
  /** Returns the most recently built `CollectedWorldFacts` from the last collection pass. */
  getLastCollectedWorldFacts?(): CollectedWorldFacts | null
  listNeedsYouItems(): Promise<NeedsYouItem[]>
  answerNeedsYouItem(
    item: NeedsYouItem,
    answer: string,
    options?: AnswerNeedsYouItemOptions
  ): Promise<{ ok: boolean; via?: 'handoff' | 'agent_send'; message?: string }>
  focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }>
  focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }>
  openPluginPanel?(options?: {
    panelId?: string
    panelCallerId?: string
  }): Promise<{ ok: boolean; pluginKey?: string; error?: string }>
  focusNativeChatTab(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }>
  locateTurnInActiveChat?(options: LocateTurnInChatOptions): Promise<LocateTurnInChatResult>
  sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }>
  /** Continues the interrupted turn. `text` carries that turn's own task (`buildContinuePrompt`). */
  resumeSession?(
    session: LiveSession,
    text: string
  ): Promise<{ ok: boolean; via?: 'dispatch' | 'agent_send'; message?: string }>
  /**
   * Facts about the latest failed turn of each session, straight from Orca's databases (read-only).
   * A session missing from the map has no failed latest turn; `null` means the lookup itself failed.
   */
  readRecoveryFacts?(requests: readonly RecoveryFactsRequest[]): Promise<Map<string, RecoveryFailureFacts> | null>
  /** Installed agents + their global model catalogs + quota for the「继续 ▾」switcher (global cache + SWR + singleflight). */
  listResumeAgents?(
    worktreeId: string,
    options?: ListResumeAgentsOptions
  ): Promise<ListResumeAgentsResult>
  /** Hydrates the in-memory global model catalog from persisted disk cache (never stores or hydrates quota). */
  hydrateResumeCatalogCache?(persisted: PersistedResumeCatalogCache | null | undefined): boolean
  /** Serializes the current in-memory global model catalog for disk persistence (without credentials or quota). */
  exportResumeCatalogCache?(): PersistedResumeCatalogCache | null
  /** Background pre-warmer for global model catalog + quota (singleflight, never throws). */
  warmupResumeCatalog?(onUpdated?: (agents: ResumeAgentOption[]) => void): Promise<ResumeAgentOption[]>
  /** Managed accounts per provider via `orca account list` (for「切换额度并继续」). Never throws; failure → []. */
  listAgentAccounts?(): Promise<AgentAccountInfo[]>
  /** `orca bot set --bot <name> --model <id>` — persistently changes the Bot's default model (idempotent). */
  setBotModel?(botName: string, modelId: string): Promise<{ ok: boolean; message?: string }>
  /** `orca account select --agent <id> --account <id|system>` — host-global, affects NEW launches only. */
  selectAgentAccount?(agent: string, accountId: string): Promise<{ ok: boolean; message?: string }>
  /** Starts a new chat via `orca agent launch` (the only plugin-callable launcher). */
  launchAgentChat?(args: string[]): Promise<{ ok: boolean; sessionId?: string; message?: string }>
  /** Sends a handoff mail to a Bot as `plugin:board-pro`. */
  /** `chatId` lands it in the chat that owns the task instead of the Bot's Home Chat. */
  sendBotHandoff?(
    botName: string,
    subject: string,
    body: string,
    chatId?: string
  ): Promise<{ ok: boolean; message?: string; uncertain?: boolean }>
  listWorkerRows?(): Promise<WorkerListRow[]>
  readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; prompt?: string; error?: string }>
  listBots?(): Promise<BotCatalogRow[]>
  readSessionTranscript?(sessionId: string): Promise<TranscriptMessage[]>
  /** Launch facts (provider / model / account home) the conversation itself runs on; `null` when unknown. Never throws. */
  readSessionLaunchInfo?(sessionId: string): Promise<SessionLaunchInfo | null>
  readOwnerUtterancesSince?(afterRowId: number, limit?: number): Promise<UtteranceIndexDelta | null>
  /** Zero-subprocess read-only SQLite lookup of unsettled active `background-task` items per session. */
  readBackgroundTasksForSessions?(
    sessionIds: readonly string[]
  ): Promise<{ ok: boolean; entries: Map<string, SessionBackgroundTasksSummary> }>
  /** Zero-subprocess read-only SQLite lookup of live `worker_dock_facts` & cross-Bot `worker_dock_delegations`. */
  readActiveDockSubtasksForSessions?(
    sessionIds: readonly string[]
  ): Promise<OrchestrationCrossBotSignalsResult>
  inspectNonOwnerSnapshotHints?(sessionIds: readonly string[]): Promise<{
    automationSessionIds: string[]
    nonOwnerPromptsBySession: Record<string, string[]>
  }>
  renameSessionTitle?(
    session: Pick<LiveSession, 'id' | 'kind' | 'paneKey' | 'botName' | 'isHomeChat'>,
    title: string
  ): Promise<boolean>
  insertTextIntoActiveChat?(text: string): Promise<InsertQuoteIntoComposerResult>
  probeActiveChatTab?(): Promise<ActiveChatTabProbeResult>
}

export interface ListResumeAgentsOptions {
  refresh?: boolean
  allowStale?: boolean
  refreshQuotaOnly?: boolean
  onBackgroundRefreshed?: (agents: ResumeAgentOption[]) => void
}

export interface ListResumeAgentsResult {
  ok: boolean
  agents: ResumeAgentOption[]
  stale?: boolean
  message?: string
}

export interface BotChatsMeta {
  homeChatId: string | null
  titlesById: ReadonlyMap<string, string>
  chats?: readonly RawBotChatRow[]
  fetchedAt: number
}

const ORCA_BUNDLE_ID = 'com.stablyai.orca'
const BOT_META_TTL_MS = 10 * 60 * 1000
export const BOT_CHATS_BACKFILL_TTL_MS = 2 * 60 * 1000
export const BOT_BACKFILL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000
const BOT_LIST_TTL_MS = 5 * 60 * 1000
export const RESUME_CATALOG_STORE_KEY = 'resume-catalog-cache-v1'
export const RESUME_CATALOG_TTL_MS = 30 * 60 * 1000
export const RESUME_AGENT_ERROR_TTL_MS = 10 * 60 * 1000
export const RESUME_QUOTA_TTL_MS = 60 * 1000
const RESUME_MODELS_TIMEOUT_MS = 15 * 1000
const ITEM_DETAIL_CACHE_MAX = 64
const LAUNCH_PROBE_RECENT_WINDOW_MS = 15 * 60 * 1000
const MAX_LAUNCH_PROBES_PER_POLL = 2

function resolveOrcaExecutable(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const candidates: string[] = []
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'bin', process.platform === 'win32' ? 'orca.exe' : 'orca'))
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }
  candidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca')

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

/** Strip structured-session caller tokens so plugin worker CLI calls act as normal local host calls. */
function cleanCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.ORCA_STRUCTURED_SESSION
  delete env.ORCA_SHARED_TOOL_PROCESS_PROVIDER
  delete env.ORCA_AGENT_SESSION_TOOL_TOKEN
  delete env.ORCA_AGENT_SESSION_ID
  delete env.ORCA_TERMINAL_HANDLE
  delete env.ORCA_AGENT_SESSION_SPAWN_TOKEN
  return env
}

function runOrcaJson(
  args: string[],
  timeoutMs = 15000,
  cwd?: string
): Promise<{ ok: boolean; result?: unknown; error?: string; uncertain?: boolean }> {
  const exe = resolveOrcaExecutable()
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      { cwd: cwd ?? tmpdir(), timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: cleanCliEnv() },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
            if (parsed && typeof parsed === 'object') {
              if (parsed.ok === false) {
                resolve({ ok: false, error: parsed.error?.message || stderr.trim() || t('cli.cmdFailed') })
                return
              }
              resolve({ ok: true, result: parsed.result })
              return
            }
          } catch {
            // Fall through to error handling.
          }
        }
        if (err) {
          // Killed by the timeout: Orca may already have taken the message, so callers must not send it another way.
          const uncertain = (err as { killed?: boolean }).killed === true
          resolve({
            ok: false,
            error: stderr.trim() || err.message || t('cli.runtimeUnavailable'),
            ...(uncertain ? { uncertain: true } : {})
          })
          return
        }
        resolve({ ok: true, result: null })
      }
    )
  })
}

function normalizeState(raw: unknown): RawAgentState {
  if (raw === 'working' || raw === 'blocked' || raw === 'waiting' || raw === 'done') return raw
  return 'done'
}

export function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

/**
 * Updates cached Bot chat titles (`botMetaCache`) and cached `worktree ps` activity titles in place
 * right after a successful session rename so subsequent fast/slow polls never overwrite the new title with stale cache.
 */
export function syncCachedSessionTitle(
  botMetaCache: Map<string, BotChatsMeta>,
  worktrees: readonly RawPsWorktree[],
  sessionId: string,
  nextTitle: string,
  botName?: string
): void {
  const bare = bareSessionId(sessionId)
  const clean = (nextTitle || '').trim()
  if (!bare || !clean) return

  let updatedBotMeta = false
  for (const [key, meta] of botMetaCache.entries()) {
    const matchesBot = Boolean(botName && key.trim().toLowerCase() === botName.trim().toLowerCase())
    if (meta.titlesById.has(bare) || matchesBot) {
      const nextTitles = new Map(meta.titlesById)
      nextTitles.set(bare, clean)
      botMetaCache.set(key, { ...meta, titlesById: nextTitles })
      updatedBotMeta = true
    }
  }
  if (!updatedBotMeta && botName && botName.trim()) {
    const cleanBot = botName.trim()
    const existing = botMetaCache.get(cleanBot)
    if (existing) {
      const nextTitles = new Map(existing.titlesById)
      nextTitles.set(bare, clean)
      botMetaCache.set(cleanBot, { ...existing, titlesById: nextTitles })
    }
  }

  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      if (bareSessionId(a.orcaSessionId) === bare) {
        a.activity = { ...(a.activity ?? {}), title: clean }
      }
    }
  }
}

export function formatSessionRef(sessionId: string): string {
  const bare = sessionId.replace(/^chat:/i, '').replace(/^orca_session_id:/i, '').trim()
  return `orca_session_id:${bare}`
}

/** Extracts `<orcaSessionId>` from a structured pane key (`structured-agent-session-<uuid>:<convId>`). */
export function extractSessionIdFromPaneKey(paneKey: string | null | undefined): string {
  const m = (paneKey || '').trim().match(/^structured-agent-session-([a-f0-9-]+)(?::|$)/i)
  return m ? m[1].toLowerCase() : ''
}

const STRUCTURED_AGENT_PANE_PREFIX = 'structured-agent-session-'
const CLI_TERMINAL_PANE_PREFIX_RE = /^(?:terminal|pty|shell):/i
const CLI_TERMINAL_LEAF_PAIR_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CLI_TERMINAL_RAW_KINDS = new Set(['terminal', 'pty', 'shell', 'cli'])
const CLI_TERMINAL_HANDLE_RE = /^term_/i
const CLI_TERMINAL_INCARNATION_RE = /^(?:pty|terminal):/i

/** Returns true only when `paneKey` matches an Orca CLI/PTY terminal pane (`terminal:`/`pty:`/`shell:` or `<tabId>:<leafId>` UUID pair). */
export function isCliTerminalPaneKey(paneKey: string | null | undefined): boolean {
  const clean = (paneKey || '').trim()
  if (!clean) return false
  if (clean.toLowerCase().startsWith(STRUCTURED_AGENT_PANE_PREFIX)) return false
  return CLI_TERMINAL_PANE_PREFIX_RE.test(clean) || CLI_TERMINAL_LEAF_PAIR_RE.test(clean)
}

/** Resolves the Orca terminal handle matching a session `paneKey` across `<tabId>:<leafId>`, prefixed `terminal:`/`pty:`/`shell:`, direct `term_*` handles, or unique tab/leaf IDs. */
export function matchTerminalHandleForSession(
  terminals: readonly { handle?: string; tabId?: string; leafId?: string }[],
  paneKey: string | null | undefined
): string | null {
  const raw = (paneKey || '').trim()
  if (!raw) return null
  const stripped = raw.replace(CLI_TERMINAL_PANE_PREFIX_RE, '').trim()
  const lowerRaw = raw.toLowerCase()
  const lowerStripped = stripped.toLowerCase()

  const exactPair = terminals.find(
    (t) =>
      t.handle &&
      t.tabId &&
      t.leafId &&
      (`${t.tabId}:${t.leafId}`.toLowerCase() === lowerRaw || `${t.tabId}:${t.leafId}`.toLowerCase() === lowerStripped)
  )
  if (exactPair?.handle) return exactPair.handle

  const directHandle = terminals.find(
    (t) => t.handle && (t.handle.toLowerCase() === lowerRaw || t.handle.toLowerCase() === lowerStripped)
  )
  if (directHandle?.handle) return directHandle.handle

  const byId = terminals.filter(
    (t) =>
      t.handle &&
      ((t.tabId && (t.tabId.toLowerCase() === lowerRaw || t.tabId.toLowerCase() === lowerStripped)) ||
        (t.leafId && (t.leafId.toLowerCase() === lowerRaw || t.leafId.toLowerCase() === lowerStripped)))
  )
  if (byId.length === 1 && byId[0].handle) return byId[0].handle

  return null
}

export function isCliTerminalRawKind(rawKind: string | null | undefined): boolean {
  const clean = (rawKind || '').trim().toLowerCase()
  return Boolean(clean && CLI_TERMINAL_RAW_KINDS.has(clean))
}

export interface ResolveAgentSessionKindInput {
  rawKind?: string | null
  paneKey?: string | null
  isBotChat?: boolean
  structuredHostOwned?: boolean | null
  hasPtyWorkerHandle?: boolean
}

/**
 * Classifies whether opening a session lands in a CLI/PTY terminal (`'terminal'`) vs native structured chat (`'chat'`).
 * Strictly ignores workspace-level auxiliary setup terminals (`liveTerminalCount` / `hasAttachedPty`) so normal
 * `structured-agent-session-*` chat subtasks are never mislabeled.
 */
export function resolveAgentSessionKind(input: ResolveAgentSessionKindInput): 'chat' | 'terminal' {
  if (isCliTerminalRawKind(input.rawKind)) return 'terminal'
  if (input.isBotChat) return 'chat'
  const cleanPane = (input.paneKey || '').trim()
  if (cleanPane.toLowerCase().startsWith(STRUCTURED_AGENT_PANE_PREFIX)) return 'chat'
  if (isCliTerminalPaneKey(cleanPane)) return 'terminal'
  if (input.hasPtyWorkerHandle) return 'terminal'
  if (input.structuredHostOwned === false) return 'terminal'
  return 'chat'
}

/** Detects `orca computer click` refusing a chat tab/row whose long title ends with an ellipsis (`…`). */
export function shouldRetryClickWithRestoreWindow(error: string | null | undefined): boolean {
  return Boolean(error && /(?:ellipsis|--restore-window)/i.test(error))
}

/** Detects transient/unclickable AX element errors where another candidate or subsequent retry should be attempted. */
export function shouldFallbackToNextClickCandidate(error: string | null | undefined): boolean {
  return Boolean(error && /(?:no clickable frame|not clickable|offscreen|zero[- ]size|stale element)/i.test(error))
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const TAB_STATE_FAILED_RE =
  /(?:^|[\s,(（])(?:失败|错误|中断|已中断|异常|意外中止|failed|error|stopped|interrupted|aborted)(?:$|[\s,)）：:·-])/i
const TAB_STATE_WORKING_RE =
  /(?:^|[\s,(（])(?:工作中|运行中|进行中|执行中|working|running|in progress|busy)(?:$|[\s,)）：:·-])/i
const TAB_STATE_WAITING_RE =
  /(?:^|[\s,(（])(?:等待|待审|需你拍板|需要你|阻塞|waiting|blocked|needs you)(?:$|[\s,)）：:·-])/i
const TAB_STATE_DONE_RE =
  /(?:^|[\s,(（])(?:完成|已完成|空闲|done|completed|idle)(?:$|[\s,)）：:·-])/i

function detectAxLabelState(label: string): FocusChatExpectedState | null {
  if (!label) return null
  if (TAB_STATE_FAILED_RE.test(label)) return 'failed'
  if (TAB_STATE_WORKING_RE.test(label)) return 'working'
  if (TAB_STATE_WAITING_RE.test(label)) return 'waiting'
  if (TAB_STATE_DONE_RE.test(label)) return 'done'
  return null
}

export function findChatElementsInTree(
  treeText: string,
  title: string,
  options?: FocusNativeChatOptions
): { index: number; via: 'tab' | 'sidebar' }[] {
  const cleanTitle = (title || '').trim()
  if (!cleanTitle || !treeText) return []

  const lines = treeText.split(/\r?\n/)
  const escaped = escapeRegExp(cleanTitle)
  const closePattern = new RegExp(`(?:关闭选项卡|Close tab)\\s+${escaped}\\s*$`, 'i')
  const tabPrefixPattern = new RegExp(`(?:^|\\s)${escaped}\\s+(?:关闭选项卡|Close tab)(?:\\s|$)`, 'i')
  const homeTabPattern = new RegExp(`(?:^|\\s)${escaped},\\s*(?:主聊天|Home Chat)`, 'i')
  const sidebarPattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}\\s+-\\s+`)
  const sidebarBarePattern = new RegExp(`(?:^|\\s|Text:\\s*)${escaped}(?:\\s|$|,)`)

  const shortPrefix12 = cleanTitle.length > 14 ? cleanTitle.slice(0, 12) : ''
  const shortPrefix8 = cleanTitle.length > 10 ? cleanTitle.slice(0, 8) : ''
  const escapedShort12 = shortPrefix12 ? escapeRegExp(shortPrefix12) : ''
  const escapedShort8 = shortPrefix8 ? escapeRegExp(shortPrefix8) : ''
  const shortSidebarPattern12 = escapedShort12
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort12}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarPattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)?\\s+-\\s+`)
    : null
  const shortSidebarBarePattern8 = escapedShort8
    ? new RegExp(`(?:^|\\s|Text:\\s*)${escapedShort8}[^\\n]*?(?:…|\\.\\.\\.)(?:\\s|$|,)`)
    : null

  type CandidateHit = { index: number; label: string }
  const exactTabs: CandidateHit[] = []
  const fallbackTabs: CandidateHit[] = []
  const shortTabs12: CandidateHit[] = []
  const shortTabs8: CandidateHit[] = []
  const plainTabs: CandidateHit[] = []
  const sidebarMatches: CandidateHit[] = []
  const sidebarBareMatches: CandidateHit[] = []
  const shortSidebarMatches12: CandidateHit[] = []
  const shortSidebarMatches8: CandidateHit[] = []
  const shortSidebarBareMatches8: CandidateHit[] = []

  for (const line of lines) {
    const tabMatch = line.match(/^\s*(\d+)\s+sortable\s+(.+)$/)
    if (tabMatch) {
      const idx = Number(tabMatch[1])
      const label = tabMatch[2]
      if (closePattern.test(label) || tabPrefixPattern.test(label) || homeTabPattern.test(label)) {
        exactTabs.push({ index: idx, label })
        continue
      }
      const isTabChrome = /(关闭选项卡|Close tab|主聊天|Home Chat)/i.test(label)
      if (label.includes(cleanTitle) && isTabChrome) {
        fallbackTabs.push({ index: idx, label })
      } else if (shortPrefix12 && label.includes(shortPrefix12) && isTabChrome) {
        shortTabs12.push({ index: idx, label })
      } else if (shortPrefix8 && label.includes(shortPrefix8) && isTabChrome) {
        shortTabs8.push({ index: idx, label })
      } else if (
        label.trim() === cleanTitle ||
        label.trim().startsWith(`${cleanTitle} `) ||
        label.includes(` ${cleanTitle}`)
      ) {
        plainTabs.push({ index: idx, label })
      }
      continue
    }

    const rowMatch = line.match(/^\s*(\d+)\s+outline row\s+(.+)$/)
    if (rowMatch) {
      const idx = Number(rowMatch[1])
      const label = rowMatch[2]
      if (sidebarPattern.test(label)) {
        sidebarMatches.push({ index: idx, label })
      } else if (sidebarBarePattern.test(label)) {
        sidebarBareMatches.push({ index: idx, label })
      } else if (shortSidebarPattern12 && shortSidebarPattern12.test(label)) {
        shortSidebarMatches12.push({ index: idx, label })
      } else if (shortSidebarPattern8 && shortSidebarPattern8.test(label)) {
        shortSidebarMatches8.push({ index: idx, label })
      } else if (shortSidebarBarePattern8 && shortSidebarBarePattern8.test(label)) {
        shortSidebarBareMatches8.push({ index: idx, label })
      }
    }
  }

  const cleanSid = bareSessionId(options?.sessionId)
  const cleanPaneKey = (options?.paneKey || '').trim().toLowerCase()
  const expectedState = options?.expectedState
  const sameTitleIndex =
    typeof options?.sameTitleIndex === 'number' && Number.isInteger(options.sameTitleIndex) && options.sameTitleIndex >= 0
      ? options.sameTitleIndex
      : null

  const rankBucket = (items: CandidateHit[]): CandidateHit[] => {
    if (items.length <= 1 || (!cleanSid && !cleanPaneKey && !expectedState && sameTitleIndex === null)) {
      return items
    }
    const scored = items.map((item, pos) => {
      const lower = item.label.toLowerCase()
      let idScore = 0
      if (cleanPaneKey && lower.includes(cleanPaneKey)) {
        idScore = 3
      } else if (cleanSid && lower.includes(cleanSid)) {
        idScore = 2
      }
      let stateScore = 0
      if (expectedState) {
        const detected = detectAxLabelState(item.label)
        if (detected === expectedState) stateScore = 2
        else if (detected === null) stateScore = 1
        else stateScore = 0
      }
      const posBoost = sameTitleIndex !== null && pos === sameTitleIndex ? 1 : 0
      return { item, pos, idScore, stateScore, posBoost }
    })
    scored.sort(
      (a, b) =>
        b.idScore - a.idScore ||
        b.stateScore - a.stateScore ||
        b.posBoost - a.posBoost ||
        a.pos - b.pos
    )
    return scored.map((s) => s.item)
  }

  const ordered: { index: number; via: 'tab' | 'sidebar' }[] = []
  const seen = new Set<number>()
  const pushAll = (hits: CandidateHit[], via: 'tab' | 'sidebar'): void => {
    for (const hit of rankBucket(hits)) {
      if (seen.has(hit.index)) continue
      seen.add(hit.index)
      ordered.push({ index: hit.index, via })
    }
  }

  pushAll(exactTabs, 'tab')
  pushAll(fallbackTabs, 'tab')
  pushAll(shortTabs12, 'tab')
  pushAll(shortTabs8, 'tab')
  pushAll(plainTabs, 'tab')
  pushAll(sidebarMatches, 'sidebar')
  pushAll(sidebarBareMatches, 'sidebar')
  pushAll(shortSidebarMatches12, 'sidebar')
  pushAll(shortSidebarMatches8, 'sidebar')
  pushAll(shortSidebarBareMatches8, 'sidebar')
  return ordered
}

export function findChatElementInTree(
  treeText: string,
  title: string,
  options?: FocusNativeChatOptions
): { index: number; via: 'tab' | 'sidebar' } | null {
  return findChatElementsInTree(treeText, title, options)[0] ?? null
}

export const LOCATE_MATCH_SETTLE_DELAY_MS = 140
export const LOCATE_CLOSE_VERIFY_DELAY_MS = 70

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

type RawAgentRow = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  paneKey?: string
  title?: string | null
  activityTitle?: string | null
  prompt?: string | null
  lastAssistantMessage?: string | null
  updatedAt?: number | null
}

type RawTerminalRow = {
  handle?: string
  tabId?: string
  leafId?: string
}

type RawPsChild = {
  state?: string
  membership?: string
  orcaSessionId?: string | null
  sessionId?: string | null
  paneKey?: string | null
}

type RawPsAgent = {
  orcaSessionId?: string
  paneKey?: string
  parentPaneKey?: string | null
  state?: string
  interrupted?: boolean | null
  mainAgent?: {
    state?: string | null
    outcome?: string | null
  } | null
  prompt?: string | null
  stateStartedAt?: number | null
  toolName?: string | null
  structuredHostOwned?: boolean | null
  children?: RawPsChild[]
  activity?: {
    title?: string | null
    status?: string | null
    childOf?: string | null
    foldedChild?: boolean | null
  } | null
}

export type RawPsWorktree = {
  worktreeId?: string | null
  repo?: string | null
  bot?: string | null
  botHome?: boolean | null
  displayName?: string | null
  agents?: RawPsAgent[]
}

export type RawInboxMessage = {
  id?: string
  type?: string
  from_handle?: string | null
  to_handle?: string | null
  thread_id?: string | null
  sender_pane_key?: string | null
  read?: number | boolean | null
  created_at?: string | null
}

export type RawWorkerRow = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  workerState?: string | null
  state?: string | null
  stage?: string | null
  dispatchStatus?: string | null
  terminalState?: string | null
  lastError?: string | null
  agentTerminalHandle?: string | null
  terminal?: string | null
  resource?: {
    ownershipState?: string | null
    releaseState?: string | null
    terminalHandle?: string | null
    endpointIncarnation?: string | null
    originDispatchId?: string | null
    ownerDispatchId?: string | null
    priorOwnerDispatchIds?: string[] | null
  } | null
  projection?: {
    stage?: {
      worker?: string | null
      dispatch?: string | null
      detail?: string | null
      activity?: string | null
    } | null
    outcome?: string | null
    liveness?: {
      verdict?: string | null
    } | null
  } | null
}

export type RawRunRow = {
  id?: string | null
  objective?: string | null
  coordinator_handle?: string | null
}

export type RawBotChatRow = {
  id?: string | null
  title?: string | null
  lastActivityAt?: number | null
  lastAsked?: string | null
  lastSaid?: string | null
  home?: boolean | null
  closed?: boolean | null
}

type RawBotRow = {
  id?: string | null
  name?: string | null
  paused?: boolean | null
}

export type RawBotItemOption =
  | string
  | {
      label?: string | null
      text?: string | null
      detail?: string | null
      hint?: string | null
      recommended?: boolean | null
    }

export type RawBotItemQuestion = {
  prompt?: string | null
  ask?: string | null
  text?: string | null
  question?: string | null
  options?: RawBotItemOption[] | null
  replies?: RawBotItemOption[] | null
  recommended?: number | null
  multi?: boolean | null
  multiSelect?: boolean | null
}

export type RawBotItemRow = {
  uid?: string | null
  number?: number | null
  title?: string | null
  description?: string | null
  status?: string | null
  owner?: { botId?: string | null; name?: string | null } | null
  chat?: { id?: string | null; kind?: string | null; title?: string | null } | null
  question?:
    | string
    | (RawBotItemQuestion & {
        comment?: string | null
        context?: string | null
        questions?: RawBotItemQuestion[] | null
        decisions?: RawBotItemQuestion[] | null
      })
    | null
  version?: number | null
  updatedAt?: number | null
  lastActivityAt?: number | null
  createdAt?: number | null
}

export type RawBotItemAsk = {
  context?: string | null
  comment?: string | null
  text?: string | null
  questions?: RawBotItemQuestion[] | null
}

export type RawBotItemEvent = {
  id?: string | null
  kind?: string | null
  actor?: { kind?: string | null; botId?: string | null; chatId?: string | null } | null
  data?: {
    text?: string | null
    from?: string | null
    to?: string | null
    questions?: RawBotItemQuestion[] | null
    ask?: RawBotItemAsk | null
  } | null
  at?: number | null
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

export function isNeedsYouStatus(status: string | null | undefined): boolean {
  const norm = (status || '').trim().toLowerCase()
  return norm === 'needs_you' || norm === 'needs-you'
}

function preserveLines(raw: string | null | undefined): string {
  return (raw || '').replace(/\r\n?/g, '\n').trim()
}

function stripRecommendedSuffix(text: string): { text: string; isRecommended: boolean } {
  if (RECOMMENDED_SUFFIX_RE.test(text)) {
    return { text: text.replace(RECOMMENDED_SUFFIX_RE, '').trim(), isRecommended: true }
  }
  return { text: text.trim(), isRecommended: false }
}

function parseQuestionOption(raw: RawBotItemOption): { option: NeedsYouQuestionOption; isRecommended: boolean } | null {
  if (typeof raw === 'string') {
    const trimmed = preserveLines(raw)
    if (!trimmed) return null
    const pipeIdx = trimmed.indexOf('|')
    if (pipeIdx > 0) {
      const labelInfo = stripRecommendedSuffix(trimmed.slice(0, pipeIdx))
      const detailInfo = stripRecommendedSuffix(trimmed.slice(pipeIdx + 1))
      if (!labelInfo.text) return null
      return {
        option: detailInfo.text ? { label: labelInfo.text, detail: detailInfo.text } : { label: labelInfo.text },
        isRecommended: labelInfo.isRecommended || detailInfo.isRecommended
      }
    }
    const labelInfo = stripRecommendedSuffix(trimmed)
    return labelInfo.text ? { option: { label: labelInfo.text }, isRecommended: labelInfo.isRecommended } : null
  }
  if (!raw || typeof raw !== 'object') return null
  const labelInfo = stripRecommendedSuffix(preserveLines(raw.label || raw.text || ''))
  if (!labelInfo.text) return null
  const detailInfo = stripRecommendedSuffix(preserveLines(raw.detail || raw.hint || ''))
  return {
    option: detailInfo.text ? { label: labelInfo.text, detail: detailInfo.text } : { label: labelInfo.text },
    isRecommended: Boolean(raw.recommended) || labelInfo.isRecommended || detailInfo.isRecommended
  }
}

function parseSingleQuestion(raw: RawBotItemQuestion | null | undefined): NeedsYouQuestion | null {
  if (!raw || typeof raw !== 'object') return null
  const prompt = preserveLines(raw.prompt || raw.ask || raw.text || raw.question || '')
  const rawList = Array.isArray(raw.options) ? raw.options : Array.isArray(raw.replies) ? raw.replies : []
  const parsedOptions = rawList
    .map(parseQuestionOption)
    .filter((o): o is { option: NeedsYouQuestionOption; isRecommended: boolean } => Boolean(o))
  const options = parsedOptions.map((o) => o.option)
  if (!prompt && options.length === 0) return null
  const rawRec = typeof raw.recommended === 'number' && Number.isInteger(raw.recommended) ? raw.recommended : null
  const inferredRec = parsedOptions.findIndex((o) => o.isRecommended)
  const recommended =
    rawRec !== null && rawRec >= 0 && rawRec < options.length
      ? rawRec
      : inferredRec >= 0
        ? inferredRec
        : null
  const isMulti = Boolean(raw.multi || raw.multiSelect)
  return {
    prompt: prompt || t('question.defaultPrompt'),
    options,
    ...(recommended !== null ? { recommended } : {}),
    ...(isMulti ? { multi: true } : {})
  }
}

/**
 * Fallback parser for legacy/plain-text ask payloads that bundle context and numbered option blocks together.
 * Preserves newlines in context and only splits numbered questions that carry explicit `- ` option lines.
 */
export function extractStructuredFromAskText(rawText: string): {
  context: string
  questions: NeedsYouQuestion[]
} | null {
  const normalized = preserveLines(rawText)
  if (!normalized || !normalized.includes('\n')) return null
  const lines = normalized.split('\n')

  const parsedBlocks: { startLine: number; question: NeedsYouQuestion }[] = []
  let i = 0
  while (i < lines.length) {
    const qMatch = lines[i].match(/^\s*\d+[.、)]\s+(.+)$/)
    if (!qMatch) {
      i += 1
      continue
    }
    const startLine = i
    const promptLines = [qMatch[1].trim()]
    let j = i + 1
    const options: NeedsYouQuestionOption[] = []
    let recommended: number | null = null

    while (j < lines.length) {
      const line = lines[j]
      if (!line.trim()) {
        if (options.length > 0) break
        j += 1
        continue
      }
      const optMatch = line.match(/^\s*[-*•]\s+(.+)$/)
      if (optMatch) {
        const parsedOpt = parseQuestionOption(optMatch[1])
        if (parsedOpt) {
          if (parsedOpt.isRecommended && recommended === null) recommended = options.length
          options.push(parsedOpt.option)
        }
        j += 1
        continue
      }
      if (/^\s*\d+[.、)]\s+/.test(line)) break
      if (options.length === 0) {
        promptLines.push(line.trim())
        j += 1
        continue
      }
      break
    }

    if (options.length > 0) {
      parsedBlocks.push({
        startLine,
        question: {
          prompt: promptLines.join('\n').trim(),
          options,
          ...(recommended !== null ? { recommended } : {})
        }
      })
      i = j
    } else {
      i += 1
    }
  }

  if (parsedBlocks.length === 0) return null
  const context = lines.slice(0, parsedBlocks[0].startLine).join('\n').trim()
  return {
    context,
    questions: parsedBlocks.map((b) => b.question)
  }
}

/**
 * Parses a raw Orca Bot `Needs you` item (and optional `orca bot item show` events) into a structured `NeedsYouItem`.
 * Strictly enforces live `needs_you` status, extracts `ev.data.ask.{context, questions}` and legacy `ev.data.questions`,
 * and preserves original newlines for structured Markdown rendering.
 */
export function parseNeedsYouItem(
  raw: RawBotItemRow,
  showEvents?: readonly RawBotItemEvent[],
  fallbackBotName = ''
): NeedsYouItem | null {
  const num = typeof raw.number === 'number' && Number.isFinite(raw.number) ? raw.number : 0
  const uid = (raw.uid || '').trim()
  if (num <= 0 && !uid) return null

  // Guard #1: strictly reject items whose current live status is not `needs_you` / `needs-you`.
  if (typeof raw.status === 'string' && raw.status.trim() && !isNeedsYouStatus(raw.status)) {
    return null
  }

  // Guard #2: if `showEvents` has a newer status transition leaving `needs_you`, reject stale item immediately.
  if (Array.isArray(showEvents) && showEvents.length > 0) {
    for (let i = showEvents.length - 1; i >= 0; i -= 1) {
      const ev = showEvents[i]
      if (ev.kind === 'status' && typeof ev.data?.to === 'string' && ev.data.to.trim()) {
        if (!isNeedsYouStatus(ev.data.to)) return null
        break
      }
    }
  }

  const botName = (raw.owner?.name || fallbackBotName || '').trim() || 'Bot'
  const botId = (raw.owner?.botId || '').trim() || undefined
  const chatId = bareSessionId(raw.chat?.id) || undefined
  const chatTitle = (raw.chat?.title || '').trim() || undefined
  const title = (raw.title || '').trim() || t('cli.itemFallbackTitle', { id: num || uid.slice(0, 8) })
  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 0
  const updatedAt =
    (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt) && raw.lastActivityAt > 0
        ? raw.lastActivityAt
        : typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
          ? raw.createdAt
          : 0) || 0

  let context = ''
  const questions: NeedsYouQuestion[] = []
  let inlineQuestionText = ''

  // 1. Parse inline `item.question` if provided by `bot item list`.
  if (typeof raw.question === 'string' && preserveLines(raw.question)) {
    inlineQuestionText = preserveLines(raw.question)
    questions.push({ prompt: inlineQuestionText, options: [] })
  } else if (raw.question && typeof raw.question === 'object') {
    const qObj = raw.question
    if (typeof qObj.comment === 'string' && preserveLines(qObj.comment)) {
      context = preserveLines(qObj.comment)
    } else if (typeof qObj.context === 'string' && preserveLines(qObj.context)) {
      context = preserveLines(qObj.context)
    }
    if (Array.isArray(qObj.decisions) && qObj.decisions.length > 0) {
      for (const q of qObj.decisions) {
        const parsed = parseSingleQuestion(q)
        if (parsed) questions.push(parsed)
      }
      if (!context && typeof qObj.text === 'string' && preserveLines(qObj.text)) {
        const split = extractStructuredFromAskText(qObj.text)
        if (split?.context) context = split.context
      }
    } else if (Array.isArray(qObj.questions) && qObj.questions.length > 0) {
      for (const q of qObj.questions) {
        const parsed = parseSingleQuestion(q)
        if (parsed) questions.push(parsed)
      }
    } else {
      const single = parseSingleQuestion(qObj)
      if (single) questions.push(single)
    }
  }

  // 2. Enrich from `orca bot item show` events (most authoritative source for `ask.{context, questions}` and legacy `questions`).
  if (Array.isArray(showEvents) && showEvents.length > 0) {
    let latestNeedsYouIdx = -1
    for (let i = showEvents.length - 1; i >= 0; i -= 1) {
      const ev = showEvents[i]
      if (ev.kind === 'status' && isNeedsYouStatus(ev.data?.to)) {
        latestNeedsYouIdx = i
        break
      }
    }
    const scanStart = latestNeedsYouIdx >= 0 ? latestNeedsYouIdx : showEvents.length - 1
    let eventQuestions: NeedsYouQuestion[] = []
    let eventAskContext = ''
    let eventTextFallback = ''
    for (let i = scanStart; i >= 0; i -= 1) {
      const ev = showEvents[i]
      // Stop if we walk past an earlier owner answer or earlier status transition.
      if (i < scanStart && ev.kind === 'status') break
      if (ev.kind === 'commented' && ev.actor?.kind === 'owner') break
      if (ev.kind === 'commented' && ev.data) {
        const askObj = ev.data.ask
        const rawQuestions =
          Array.isArray(askObj?.questions) && askObj.questions.length > 0
            ? askObj.questions
            : Array.isArray(ev.data.questions) && ev.data.questions.length > 0
              ? ev.data.questions
              : null
        if (rawQuestions && eventQuestions.length === 0) {
          eventQuestions = rawQuestions
            .map((q: RawBotItemQuestion) => parseSingleQuestion(q))
            .filter((q: NeedsYouQuestion | null): q is NeedsYouQuestion => Boolean(q))
        }
        const askCtx = preserveLines(askObj?.context || askObj?.comment || askObj?.text || '')
        if (askCtx && !eventAskContext) {
          eventAskContext = askCtx
        }
        const plainText = preserveLines(ev.data.text || '')
        if (plainText && !eventTextFallback) {
          eventTextFallback = plainText
        }
        if (eventQuestions.length > 0 && (eventAskContext || eventTextFallback)) break
      }
    }
    if (eventQuestions.length > 0) {
      questions.length = 0
      questions.push(...eventQuestions)
    }
    if (eventAskContext) {
      context = eventAskContext
    } else if (eventTextFallback && !context) {
      context = eventTextFallback
    }
  }

  // 3. Fallback: if no structured options were extracted yet, split plain multi-line numbered question/option text cleanly.
  const hasStructuredOptions = questions.some((q) => q.options.length > 0)
  if (!hasStructuredOptions) {
    const candidateText =
      (context && context.includes('\n') ? context : '') ||
      (inlineQuestionText && inlineQuestionText.includes('\n') ? inlineQuestionText : '') ||
      (questions[0]?.prompt && questions[0].prompt.includes('\n') ? questions[0].prompt : '')
    const split = candidateText ? extractStructuredFromAskText(candidateText) : null
    if (split && split.questions.length > 0) {
      if (split.context) context = split.context
      else if (context === candidateText) context = ''
      questions.length = 0
      questions.push(...split.questions)
    }
  }

  // Avoid showing identical full text twice in both `context` and `questions[0].prompt`.
  if (
    context &&
    questions.length === 1 &&
    questions[0].options.length === 0 &&
    preserveLines(questions[0].prompt) === preserveLines(context)
  ) {
    questions.length = 0
  }

  if (!context && typeof raw.description === 'string' && preserveLines(raw.description)) {
    context = preserveLines(raw.description)
  }

  const questionSummary = questions[0]?.prompt || inlineQuestionText || undefined

  return {
    id: num > 0 ? `item:${num}` : `item:${uid}`,
    number: num,
    uid,
    title,
    botName,
    ...(botId ? { botId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(chatTitle ? { chatTitle } : {}),
    ...(context ? { context } : {}),
    questions,
    ...(questionSummary ? { questionSummary } : {}),
    updatedAt,
    version
  }
}

export interface ParsedInterAgentPrompt {
  mailType: string
  fromSessionId?: string
  fromBotName?: string
  fromRunId?: string
  fromStructWorkerHandle?: string
  fromDispatchHandle?: string
  fromHandleRaw: string
}

export interface ParsedDelegatedLaunchPrompt {
  targetHandle?: string
  replyMessageId?: string
}

export function parseInterAgentPrompt(prompt: string): ParsedInterAgentPrompt | null {
  const text = (prompt || '').trimStart()
  const m = text.match(/^─{2,}\s*From:\s*(.+?)\s*\(([a-zA-Z0-9_-]+)\)\s*─{2,}/)
  if (!m) return null
  const fromPart = m[1].trim()
  const mailType = m[2].trim().toLowerCase()
  const sidMatch = fromPart.match(/orca_session_id:([a-f0-9-]+)/i)
  const botMatch = fromPart.match(/\(bot:([^)\r\n]+)\)/i) ?? fromPart.match(/bot:([^\s()\r\n]+)/i)
  const runMatch = fromPart.match(/run:(run_[a-z0-9_-]+)/i)
  const swMatch = fromPart.match(/(structworker_[a-f0-9-]+)/i)
  const dispMatch = fromPart.match(/(dispatch:[a-z0-9_-]+)/i)
  return {
    mailType,
    fromSessionId: sidMatch ? sidMatch[1].toLowerCase() : undefined,
    fromBotName: botMatch ? botMatch[1].trim() : undefined,
    fromRunId: runMatch ? runMatch[1].toLowerCase() : undefined,
    fromStructWorkerHandle: swMatch ? swMatch[1].toLowerCase() : undefined,
    fromDispatchHandle: dispMatch ? dispMatch[1].toLowerCase() : undefined,
    fromHandleRaw: fromPart
  }
}

export function isOrcaWorkerPreamble(prompt: string): boolean {
  const text = (prompt || '').trimStart()
  if (!/^You are working inside Orca,\s*a multi-agent IDE\./i.test(text)) return false
  const head = text.slice(0, 600)
  return /\bYour task ID is:\s*task_[a-z0-9_-]+/i.test(head) || /\bYou are a dispatched worker\./i.test(head)
}

export function parseCoordinatorSessionIdFromPreamble(prompt: string): string | null {
  const text = (prompt || '').trimStart()
  if (!/^You are working inside Orca, a multi-agent IDE\./i.test(text)) return null
  const m = text.match(/Your coordinator's Orca session ID is:\s*(?:chat:)?orca_session_id:([a-f0-9-]{8,})/i)
  return m ? m[1].toLowerCase() : null
}

export function parseDelegatedLaunchPrompt(prompt: string): ParsedDelegatedLaunchPrompt | null {
  const text = (prompt || '').trim()
  if (!text) return null

  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    if (/orchestration\s+send\b/i.test(line)) {
      const hasReportType = /--type(?:=|\s+)["']?(?:status|worker_done|answer|merge_ready)\b/i.test(line)
      const toMatch = line.match(
        /--to(?:=|\s+)["']?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`]+|structworker_[a-f0-9-]{8,}|dispatch:[a-z0-9_-]+|run:run_[a-z0-9_-]+)["']?/i
      )
      if (hasReportType && toMatch) {
        return { targetHandle: toMatch[1].trim() }
      }
    }
    if (/orchestration\s+reply\b/i.test(line)) {
      const idMatch = line.match(/--id(?:=|\s+)["']?(msg_[a-z0-9_]+)["']?/i)
      if (idMatch) {
        return { replyMessageId: idMatch[1].trim() }
      }
    }
  }

  if (/任务式指挥单/.test(text)) {
    const senderMatch = text.match(
      /发起方[^\r\n]*?((?:chat:)?orca_session_id:[a-f0-9-]{8,}|bot:[^\s"'`）)]+|structworker_[a-f0-9-]{8,})/i
    )
    if (senderMatch) {
      return { targetHandle: senderMatch[1].trim() }
    }
  }

  return null
}

function normalizeWhitespace(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim()
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

function isChildActive(child: RawPsChild): boolean {
  const st = (child.state || '').toLowerCase()
  const mem = (child.membership || '').toLowerCase()
  if (mem === 'completed' || mem === 'exited' || mem === 'stopped') return false
  return (
    st === 'working' ||
    st === 'running' ||
    st === 'queued' ||
    st === 'starting' ||
    st === 'blocked' ||
    st === 'waiting' ||
    st === 'pending' ||
    st === 'active'
  )
}

function isHomeActivityTitle(title: string | null | undefined): boolean {
  return /^(?:Home|主聊天|Home Chat)$/i.test((title || '').trim())
}

const DELEGATION_REQUEST_TYPES = new Set(['question', 'handoff', 'directive', 'dispatch'])
const AGENT_REPLY_TYPES = new Set(['status', 'worker_done', 'answer', 'merge_ready'])
const UNREAD_DELEGATION_WINDOW_MS = 2 * 60 * 1000

function isDynamicOrchestrationHandle(handle: string): boolean {
  const lower = handle.trim().toLowerCase()
  return lower.startsWith('structworker_') || lower.startsWith('dispatch:') || lower.startsWith('run:')
}

function normalizeDispatchHandle(id: string | null | undefined): string {
  const clean = (id || '').trim().toLowerCase()
  if (!clean) return ''
  return clean.startsWith('dispatch:') ? clean : `dispatch:${clean}`
}

function extractIncarnationSessionId(incarnation: string | null | undefined): string {
  const m = (incarnation || '').trim().match(/^structured:([a-f0-9-]+)$/i)
  return m ? m[1].toLowerCase() : ''
}

const CLOSED_DISPATCH_STATES = new Set([
  'closed',
  'completed',
  'succeeded',
  'settled',
  'abandoned',
  'stopped',
  'done',
  'cancelled',
  'canceled',
  'failed',
  'error'
])

const ACTIVE_RUNNING_STATES = new Set([
  'working',
  'running',
  'busy',
  'executing',
  'thinking',
  'starting',
  'queued'
])

const NON_RUNNING_WORKER_ACTIVITIES = new Set([
  'idle',
  'done',
  'settled',
  'exited',
  'failed',
  'error',
  'stopped',
  'interrupted',
  'cancelled',
  'canceled'
])

export function isWorkerDispatchClosed(w: RawWorkerRow): boolean {
  const candidates = [
    w.dispatchStatus,
    w.workerState,
    w.state,
    w.projection?.stage?.dispatch,
    w.projection?.stage?.worker,
    w.projection?.outcome
  ]
  for (const raw of candidates) {
    const norm = (raw || '').trim().toLowerCase()
    if (norm && CLOSED_DISPATCH_STATES.has(norm)) return true
  }
  const releaseStates = [w.terminalState, w.resource?.releaseState, w.resource?.ownershipState]
  for (const raw of releaseStates) {
    if ((raw || '').trim().toLowerCase() === 'released') return true
  }
  if ((w.projection?.liveness?.verdict || '').trim().toLowerCase() === 'exited') return true
  return false
}

/**
 * Authoritative runtime liveness check from `orca orchestration worker-list --full`:
 * returns true ONLY when this worker's dispatch is still open and Orca reports active running/in-progress execution.
 */
export function isWorkerActivelyRunning(w: RawWorkerRow): boolean {
  if (isWorkerDispatchClosed(w)) return false
  const activity = (w.projection?.stage?.activity || '').trim().toLowerCase()
  if (activity && ACTIVE_RUNNING_STATES.has(activity)) return true
  if (activity && NON_RUNNING_WORKER_ACTIVITIES.has(activity)) return false

  const workerState = (w.workerState || w.state || w.projection?.stage?.worker || '').trim().toLowerCase()
  if (workerState && ACTIVE_RUNNING_STATES.has(workerState)) return true

  const dispatchStatus = (w.dispatchStatus || w.projection?.stage?.dispatch || '').trim().toLowerCase()
  const outcome = (w.projection?.outcome || '').trim().toLowerCase()
  const liveness = (w.projection?.liveness?.verdict || '').trim().toLowerCase()
  if (
    (workerState === 'ready' || dispatchStatus === 'dispatched' || dispatchStatus === 'running') &&
    (outcome === 'in_progress' || liveness === 'live')
  ) {
    return true
  }
  return false
}

export const STALLED_GRACE_WINDOW_MS = 45 * 1000
/** Grace window after a worker dispatch starts before an idle/done child state can demote it. */
export const WORKER_DISPATCH_START_GRACE_MS = STALLED_GRACE_WINDOW_MS

export interface WorkerActiveEvalInput {
  /** Raw state from `worker_dock_facts.state` (e.g. `'ready'`, `'working'`, `'starting'`). */
  dockState?: string | null
  /** Authoritative `worker-list --full` row matched by dispatchId or childSessionId, if available. */
  workerRow?: RawWorkerRow | null
  /** Live child session snapshot when present in the current window (`null`/`undefined` if off-window). */
  childSession?: {
    rawState?: RawAgentState
    hasActivePsChildren?: boolean
    activeBgTaskCount?: number
    activeWorkingItemCount?: number
    hasActiveDescendants?: boolean
  } | null
  /** Dispatch creation timestamp ms (`dispatch_contexts.created_at`/`dispatched_at` or `worker_dock_facts.changed_at`). */
  dispatchedAt?: number | null
  /** Current wall-clock time ms. */
  now: number
}

/**
 * Unified liveness predicate aligning `worker_dock_facts` (`state='ready'`), `worker-list --full`
 * (`projection.stage.activity`), and live child session signals so an idle paused worker does not
 * keep its parent locked in Working while never demoting truly active, grace-window, or off-window workers.
 */
export function isWorkerDispatchEffectivelyActive(input: WorkerActiveEvalInput): boolean {
  const dockState = (input.dockState || '').trim().toLowerCase()
  if (input.workerRow && isWorkerDispatchClosed(input.workerRow)) return false
  if (dockState && TERMINAL_DOCK_WORKER_STATES.has(dockState)) return false

  const cs = input.childSession
  if (cs) {
    if (
      cs.rawState === 'working' ||
      cs.rawState === 'waiting' ||
      cs.rawState === 'blocked' ||
      cs.hasActivePsChildren === true ||
      (cs.activeBgTaskCount ?? 0) > 0 ||
      (cs.activeWorkingItemCount ?? 0) > 0 ||
      cs.hasActiveDescendants === true
    ) {
      return true
    }
  }

  const withinStartGrace = Boolean(
    typeof input.dispatchedAt === 'number' &&
      Number.isFinite(input.dispatchedAt) &&
      input.dispatchedAt > 0 &&
      input.now >= input.dispatchedAt &&
      input.now - input.dispatchedAt < WORKER_DISPATCH_START_GRACE_MS
  )

  if (input.workerRow) {
    if (isWorkerActivelyRunning(input.workerRow)) return true
    return withinStartGrace
  }

  if (dockState && ACTIVE_RUNNING_STATES.has(dockState)) return true
  if (cs) return withinStartGrace
  return true
}

export const INTERRUPTION_RECENCY_WINDOW_MS = 12 * 60 * 60 * 1000
export const OPEN_DISPATCH_INTERRUPTION_WINDOW_MS = 24 * 60 * 60 * 1000
export const HARD_FAILURE_INTERRUPTION_WINDOW_MS = 72 * 60 * 60 * 1000

const FAILED_WORKER_STATES = new Set(['failed', 'error', 'lost', 'exited', 'process_exited', 'crashed'])
const FAILED_OUTCOME_STATES = new Set(['failure', 'failed', 'error', 'lost', 'exited', 'process_exited', 'crashed'])
const INTERRUPTED_OUTCOME_STATES = new Set(['interruption', 'interrupted'])
const CANCELLED_OUTCOME_STATES = new Set(['cancellation', 'cancelled', 'canceled', 'aborted'])

export function extractFailedWorkerSignal(w: RawWorkerRow): { state: string; lastError?: string } | null {
  const outcomeNorm = (w.projection?.outcome || '').trim().toLowerCase()
  if (outcomeNorm === 'succeeded' || outcomeNorm === 'success') return null
  const candidates = [
    w.dispatchStatus,
    w.workerState,
    w.state,
    w.stage,
    w.projection?.stage?.dispatch,
    w.projection?.stage?.worker,
    w.projection?.outcome
  ]
  for (const raw of candidates) {
    const norm = (raw || '').trim().toLowerCase()
    if (norm && FAILED_WORKER_STATES.has(norm)) {
      const err = (w.lastError || w.projection?.stage?.detail || '').trim()
      return { state: norm, ...(err ? { lastError: err } : {}) }
    }
  }
  return null
}

function collectFailedWorkerSignalsBySession(
  workers: readonly RawWorkerRow[]
): Map<string, { state: string; lastError?: string }> {
  const map = new Map<string, { state: string; lastError?: string }>()
  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    if (!incSid) continue
    const failed = extractFailedWorkerSignal(w)
    if (failed) {
      if (!map.has(incSid)) map.set(incSid, failed)
    } else if (isWorkerDispatchClosed(w)) {
      // A newer settled/succeeded dispatch supersedes an older failed row when rows arrive newest-first;
      // only keep failed entries when no explicit succeeded row already claimed this session.
      const st = (
        w.projection?.outcome ||
        w.dispatchStatus ||
        w.workerState ||
        w.state ||
        ''
      )
        .trim()
        .toLowerCase()
      if (st === 'succeeded' || st === 'success' || st === 'completed') {
        map.delete(incSid)
      }
    }
  }
  return map
}

export interface DetectSessionInterruptionInput {
  rawState: RawAgentState
  activeChildCount?: number
  interrupted?: boolean | null
  turnOutcome?: string | null
  mainAgentOutcome?: string | null
  dbTurnOutcome?: string | null
  turnState?: string | null
  /** Persisted latest turn state from `agent-session-domain.db` (never shadowed by `ps.mainAgent.state = "done"`). */
  dbTurnState?: string | null
  /** Activity status from `orca worktree ps` (e.g. `activity.status = "failed"`). */
  activityStatus?: string | null
  /** Worker dispatch failure state from `orca orchestration worker-list` (e.g. `failed` / `lost` / `exited` / `process_exited`). */
  workerState?: string | null
  /** Optional `lastError` string from failed worker dispatch. */
  workerLastError?: string | null
  /** Latest error/orca-stop status item text from `agent-session-domain.db` (e.g. `Antigravity stopped while this response was in progress.`). */
  statusErrorText?: string | null
  /** Orca's own error type for that status (`body.failure.kind`), preferred over matching its wording. */
  statusFailureKind?: string | null
  /** True when `agent-session-domain.db` recorded an explicit user `orca:stop` cancellation status on the latest turn. */
  manualCancelled?: boolean | null
  lastAssistantMessage?: string | null
  taskSteps?: readonly TaskStepItem[] | null
  updatedAt?: number | null
  now?: number
  openDispatchId?: string | null
  waitingForExternal?: boolean
}

const NETWORK_ERROR_RE =
  /(?:there was a network issue|(?:api error|http|status(?: code)?):?\s*5(?:0[0234]|2\d)\b|network error|connection (?:reset|refused|closed|lost|dropped)|econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|request timed out|gateway timeout|timed out(?:\s+(?:waiting|after|while|connecting))?|service unavailable|bad gateway|server restart(?:ed|ing)?|upstream connect error|stream disconnected|broken pipe|网络中断|网络连接失败|连接超时|请求超时)/i

/** Orca failure types that mean the provider could not be reached. */
const NETWORK_FAILURE_KINDS = new Set(['antigravityAuthUnreachable', 'providerRetrying'])

const STOPPED_OR_CRASHED_ERROR_RE =
  /(?:stopped while (?:this )?response was in progress|stopped while\b[^\n]{0,40}\b(?:in progress|responding|streaming|generating)|worker lost(?: without reporting)?|process exited(?:\s+unexpectedly)?|provider\s*exited|providerexited|the worker['’]?s chat was closed|response was interrupted|you can continue in this conversation)/i

const MANUAL_CANCEL_ERROR_RE =
  /(?:interrupted by user|aborted by user|cancellation requested|turn was (?:cancelled|canceled))/i

const PASSIVE_CANCELLED_ERROR_RE =
  /(?:stopped without reporting|turn was interrupted|process exited unexpectedly)/i

const GENERIC_FAILURE_ERROR_RE =
  /(?:please try again(?:\s+later)?|unexpected error occurred|internal server error|an error occurred while|stopped while (?:this )?response was in progress|worker lost(?: without reporting)?|process exited|provider\s*exited)/i

const STRONG_SYSTEM_ERROR_RE =
  /(?:there was a network issue|stopped without reporting|stopped while (?:this )?response was in progress|worker lost(?: without reporting)?|server restart(?:ed|ing)?|please try again(?:\s+later)?)/i

function compactInterruptionDetail(text: string | null | undefined, maxLen = 140): string | undefined {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen).trimEnd()}…` : cleaned
}

function looksLikeErrorReply(msg: string): boolean {
  if (!msg) return false
  if (msg.includes('```')) return false
  const lineCount = msg.split(/\r?\n/).length
  if (lineCount > 8) return false
  return msg.length <= 420
}

/**
 * Scheme A classifier: returns true ONLY when the latest turn ended via explicit user stop / cancellation
 * (never quota, network, crash, failure, worker exit, or passive interruption).
 * Manual stops are already known to the user and go directly to Done rather than Unread.
 */
export function isUserManualCancellation(input: DetectSessionInterruptionInput): boolean {
  if (input.rawState !== 'done') return false
  const waitingOnOthers = (input.activeChildCount ?? 0) > 0 || Boolean(input.waitingForExternal)
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : 0

  const msg = (input.lastAssistantMessage || '').trim()
  const statusErr = (input.statusErrorText || '').trim()
  const workerErr = (input.workerLastError || '').trim()

  const outcomes = [input.turnOutcome, input.mainAgentOutcome, input.dbTurnOutcome]
    .map((v) => (v || '').trim().toLowerCase())
    .filter(Boolean)
  const activityStatus = (input.activityStatus || '').trim().toLowerCase()
  const workerState = (input.workerState || '').trim().toLowerCase()

  const isFailedSignal =
    outcomes.some((o) => FAILED_OUTCOME_STATES.has(o)) ||
    FAILED_WORKER_STATES.has(activityStatus) ||
    FAILED_WORKER_STATES.has(workerState) ||
    Boolean(statusErr)
  if (isFailedSignal) return false

  const hasPassiveErrorText = [statusErr, workerErr, msg].some(
    (t) =>
      Boolean(t) &&
      (isQuotaErrorText(t) || NETWORK_ERROR_RE.test(t) || STOPPED_OR_CRASHED_ERROR_RE.test(t))
  )
  if (hasPassiveErrorText) return false

  const isExplicitCancelOutcome = outcomes.some((o) => CANCELLED_OUTCOME_STATES.has(o))
  const isExplicitSuccess =
    !isExplicitCancelOutcome && !input.manualCancelled && outcomes.some((o) => o === 'success' || o === 'succeeded')
  if (isExplicitSuccess) return false

  if (updatedAt > 0 && now - updatedAt > INTERRUPTION_RECENCY_WINDOW_MS) {
    return false
  }

  if (isExplicitCancelOutcome || input.manualCancelled === true) {
    return !waitingOnOthers
  }

  if (!waitingOnOthers) {
    const textCandidates = [workerErr, msg].filter((t) => Boolean(t && looksLikeErrorReply(t)))
    if (textCandidates.some((t) => MANUAL_CANCEL_ERROR_RE.test(t))) {
      return true
    }
  }
  return false
}

/**
 * Pure detector for passive/abnormal session interruptions (quota/network/cancelled/failed/stalled steps).
 * Never flags actively working sessions, normal human-decision waits (`blocked`/`waiting`), or explicit
 * user manual cancellations (Scheme A — handled by `isUserManualCancellation`).
 * Active children / external waits suppress heuristic `stalled` and ambiguous signals, while still preserving explicit hard failures on the parent node itself.
 */
export function detectSessionInterruption(input: DetectSessionInterruptionInput): SessionInterruption | undefined {
  if (input.rawState !== 'done') return undefined
  if (isUserManualCancellation(input)) return undefined

  const waitingOnOthers = (input.activeChildCount ?? 0) > 0 || Boolean(input.waitingForExternal)
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const updatedAt = typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) ? input.updatedAt : 0

  const msg = (input.lastAssistantMessage || '').trim()
  const statusErr = (input.statusErrorText || '').trim()
  const workerErr = (input.workerLastError || '').trim()
  const primaryErrorText = statusErr || workerErr || msg

  const outcomes = [input.turnOutcome, input.mainAgentOutcome, input.dbTurnOutcome]
    .map((v) => (v || '').trim().toLowerCase())
    .filter(Boolean)
  const turnStates = [input.turnState, input.dbTurnState]
    .map((v) => (v || '').trim().toLowerCase())
    .filter(Boolean)
  const activityStatus = (input.activityStatus || '').trim().toLowerCase()
  const workerState = (input.workerState || '').trim().toLowerCase()
  const dbTurnOutcomeNorm = (input.dbTurnOutcome || '').trim().toLowerCase()

  const isFailedSignal =
    outcomes.some((o) => FAILED_OUTCOME_STATES.has(o)) ||
    FAILED_WORKER_STATES.has(activityStatus) ||
    FAILED_WORKER_STATES.has(workerState) ||
    Boolean(statusErr)
  const isInterruptedSignal =
    outcomes.some((o) => INTERRUPTED_OUTCOME_STATES.has(o)) ||
    turnStates.some((s) => s === 'interrupted') ||
    activityStatus === 'interrupted'
  const isPassiveInterruptedSignal = input.interrupted === true || isInterruptedSignal
  const hasHardSignal = isFailedSignal || isPassiveInterruptedSignal
  const isExplicitSuccess = !hasHardSignal && outcomes.some((o) => o === 'success' || o === 'succeeded')

  const hasOpenDispatch = Boolean(input.openDispatchId && input.openDispatchId.trim())
  // Explicit hard failures (DB failure outcome or persisted status error) survive overnight unread checks longer than heuristic/cancelled signals.
  const hasExplicitHardFailure = FAILED_OUTCOME_STATES.has(dbTurnOutcomeNorm) || Boolean(statusErr)
  const recencyCapMs = hasExplicitHardFailure
    ? HARD_FAILURE_INTERRUPTION_WINDOW_MS
    : hasOpenDispatch
      ? OPEN_DISPATCH_INTERRUPTION_WINDOW_MS
      : INTERRUPTION_RECENCY_WINDOW_MS
  if (updatedAt > 0 && now - updatedAt > recencyCapMs) {
    return undefined
  }

  if (hasHardSignal) {
    const structuredKind =
      input.statusFailureKind === 'usageLimitReached'
        ? 'quota'
        : NETWORK_FAILURE_KINDS.has(input.statusFailureKind || '')
          ? 'network'
          : null
    if (structuredKind && statusErr) {
      return {
        kind: structuredKind,
        label: interruptionLabel(structuredKind),
        detail: compactInterruptionDetail(statusErr)
      }
    }
    const quotaText = [statusErr, workerErr, msg].find((t) => isQuotaErrorText(t))
    if (quotaText) {
      return { kind: 'quota', label: interruptionLabel('quota'), detail: compactInterruptionDetail(quotaText) }
    }
    const netText = [statusErr, workerErr, msg].find((t) => Boolean(t && NETWORK_ERROR_RE.test(t)))
    if (netText) {
      return { kind: 'network', label: interruptionLabel('network'), detail: compactInterruptionDetail(netText) }
    }
    if (isFailedSignal) {
      return {
        kind: 'failed',
        label: interruptionLabel('failed'),
        ...(primaryErrorText ? { detail: compactInterruptionDetail(primaryErrorText) } : {})
      }
    }
    if (isPassiveInterruptedSignal) {
      if (waitingOnOthers) {
        const crashedText = [statusErr, workerErr, msg].find((t) => Boolean(t && STOPPED_OR_CRASHED_ERROR_RE.test(t)))
        if (crashedText) {
          return { kind: 'failed', label: interruptionLabel('failed'), detail: compactInterruptionDetail(crashedText) }
        }
        return undefined
      }
      return {
        kind: 'cancelled',
        label: interruptionLabel('cancelled'),
        ...(primaryErrorText ? { detail: compactInterruptionDetail(primaryErrorText) } : {})
      }
    }
  }

  // Fallback to assistant message / worker error patterns when hard outcome is absent or when an agent emitted a raw system error message.
  const textCandidates = [workerErr, msg].filter((t) => Boolean(t && looksLikeErrorReply(t)))
  for (const cand of textCandidates) {
    const allowMsgMatch = !isExplicitSuccess || STRONG_SYSTEM_ERROR_RE.test(cand) || isStrongQuotaErrorText(cand)
    if (!allowMsgMatch) continue
    if (isQuotaErrorText(cand)) {
      return { kind: 'quota', label: interruptionLabel('quota'), detail: compactInterruptionDetail(cand) }
    }
    if (NETWORK_ERROR_RE.test(cand)) {
      return { kind: 'network', label: interruptionLabel('network'), detail: compactInterruptionDetail(cand) }
    }
    if (STOPPED_OR_CRASHED_ERROR_RE.test(cand)) {
      return { kind: 'failed', label: interruptionLabel('failed'), detail: compactInterruptionDetail(cand) }
    }
    if (!waitingOnOthers && !isExplicitSuccess && PASSIVE_CANCELLED_ERROR_RE.test(cand)) {
      return { kind: 'cancelled', label: interruptionLabel('cancelled'), detail: compactInterruptionDetail(cand) }
    }
    if (!waitingOnOthers && !isExplicitSuccess && GENERIC_FAILURE_ERROR_RE.test(cand)) {
      return { kind: 'failed', label: interruptionLabel('failed'), detail: compactInterruptionDetail(cand) }
    }
  }

  // Active child work or external waits naturally pause a coordinator mid-checklist; never trigger heuristic `stalled`.
  if (waitingOnOthers) return undefined

  // Fallback to checklist steps: ONLY when there is no explicit `success` outcome,
  // the session has stayed in `done` past the transient flicker grace window,
  // and still has an unfinished `in_progress` step within the recency window.
  const pastStalledGrace = updatedAt <= 0 || now - updatedAt >= STALLED_GRACE_WINDOW_MS
  if (!isExplicitSuccess && pastStalledGrace) {
    const inProgressStep = Array.isArray(input.taskSteps)
      ? input.taskSteps.find((st) => st.status === 'in_progress')
      : undefined
    if (inProgressStep) {
      return {
        kind: 'stalled',
        label: interruptionLabel('stalled'),
        detail: compactInterruptionDetail(inProgressStep.title)
      }
    }
  }

  return undefined
}

export interface RawDockDelegation {
  source: string
  target: string
  lastAt: number
  messageId?: string
  msgType?: string | null
  purpose?: string | null
  outcome?: string | null
  isOpenRequest?: boolean
  answersRequest?: string | null
  endedAt?: number | null
  /** Causal root chain key from `bot_requests.root_key`. */
  rootKey?: string | null
  /** Causal hop depth from `bot_requests.depth` (1 = root delegation, 2+ = nested hop). */
  depth?: number | null
  /** True when `messages` contains a reply row (`reply_to = message_id`, `id != message_id`). */
  hasReply?: boolean
  /** Epoch ms of the latest `messages.created_at` matching `reply_to = message_id`, if any. */
  repliedAt?: number | null
  /** Epoch ms of the latest `messages.created_at` in the same thread (`thread_id = message_id OR reply_to = message_id`). */
  threadLastAt?: number | null
  /** Creation timestamp ms from `bot_requests.created_at` / `messages.created_at` when available. */
  createdAt?: number | null
}

/**
 * Active (non-terminal) worker row from Orca's native `orchestration.db` (`worker_dock_facts`
 * optionally joined with `worker_terminal_resources.pane_key`), backing Orca's bottom
 * `::: N 个运行中 ^` capsule.
 */
export interface RawActiveDockWorkerFact {
  dispatchId: string
  sourceSessionId: string
  childSessionId: string | null
  state: string
  changedAt: number
  /** Immutable dispatch creation timestamp ms from `dispatch_contexts.created_at`/`dispatched_at` when available. */
  dispatchedAt?: number | null
  /** Originating cross-Bot message ID from `dispatch_contexts.for_message_id` when available. */
  forMessageId?: string | null
}

export interface RawPendingBotAsk {
  fromHandle: string
  messageId: string
  fromBotId?: string | null
  toBotId?: string | null
  purpose?: string | null
  msgType?: string | null
  toHandle?: string | null
  createdAt?: string | number | null
  outcome?: string | null
  read?: number | boolean | null
  answersRequest?: string | null
  hasReplyMessage?: boolean
  hasAnsweringRequest?: boolean
}

export interface RawBotItemChatState {
  uid: string
  number: number
  ownerBotId?: string | null
  chatId: string
  status: string
  title?: string | null
  updatedAt?: number | null
  lastActivityAt?: number | null
  /** Active automation IDs linked to this item from `active_item_links` (or `item_links`). */
  activeAutomationIds?: string[]
  /** Active dispatch refs linked to this item from `active_item_links`. */
  activeDispatchRefs?: string[]
  /** Active PR refs linked to this item from `active_item_links`. */
  activePrRefs?: string[]
}

export const WAITING_ITEM_HUMAN_SUPERSEDE_GRACE_MS = 60 * 1000

export interface LiveWaitingBotItemContext {
  /** Enabled automation IDs from `profile-state.db` (`null` when unavailable -> conservative fail-safe). */
  enabledAutomationIds?: ReadonlySet<string> | null
  /** Owning session snapshot for this `chat_id` when present in the live window. */
  session?: {
    rawState?: RawAgentState
    turnCompleted?: boolean
    activeBgTaskCount?: number
    ownActiveChildCount?: number
    hadHumanInteraction?: boolean
    isNonOwnerTurn?: boolean
    normalizedReplyHash?: string
    updatedAt?: number
  } | null
  /** True when the session has live child processes, active dock workers, open cross-Bot subtree, or live pending ask. */
  hasActiveExecutionSupport?: boolean
  /** Currently active dispatch IDs observed in live runtime (`null` when unavailable -> conservatively treat dispatch refs as live). */
  activeDispatchIds?: ReadonlySet<string> | null
}

/**
 * Pure SSOT predicate determining whether a `status === 'waiting'` Bot item in `bot-items.sqlite`
 * represents a genuine live external wait rather than a dead/orphaned wait:
 * - Rule A (Orphan automation wait): item links automation(s), has zero PR/dispatch/execution backing,
 *   and none of its linked automations exist as enabled in `profile-state.db`.
 * - Rule B (Superseded by newer settled human turn): item has zero live automation/PR/dispatch/execution
 *   backing, and its session subsequently completed a newer human-initiated turn with a substantive reply
 *   strictly after the item's last activity (without updating/renewing the item).
 * Conservatively keeps all `pr` watches, live `dispatch`/subtree waits, active automations, and freshly
 * created linkless waiting items alive; never touches `status === 'working'` (`In progress`) items.
 */
export function isLiveWaitingBotItem(
  row: RawBotItemChatState,
  ctx: LiveWaitingBotItemContext = {}
): boolean {
  const status = (row.status || '').trim().toLowerCase()
  if (status !== 'waiting') return false

  const autoIds = (row.activeAutomationIds ?? []).map((x) => x.trim()).filter(Boolean)
  const dispatchRefs = (row.activeDispatchRefs ?? []).map((x) => x.trim()).filter(Boolean)
  const prRefs = (row.activePrRefs ?? []).map((x) => x.trim()).filter(Boolean)

  if (prRefs.length > 0) return true
  if (ctx.hasActiveExecutionSupport) return true

  const hasLiveDispatchRef =
    dispatchRefs.length > 0 &&
    (ctx.activeDispatchIds == null || dispatchRefs.some((ref) => ctx.activeDispatchIds!.has(ref)))
  if (hasLiveDispatchRef) return true

  const enabledAutos = ctx.enabledAutomationIds ?? null
  const hasLiveAutomation =
    autoIds.length > 0 && (enabledAutos === null || autoIds.some((id) => enabledAutos.has(id)))
  if (hasLiveAutomation) return true

  // Rule A: All linked automations are gone or disabled in `profile-state.db`.
  if (autoIds.length > 0 && enabledAutos !== null) {
    return false
  }

  // Rule B: Session settled on a brand-new human turn strictly after the item's last activity.
  const sess = ctx.session
  if (sess) {
    const itemTs = Math.max(
      typeof row.lastActivityAt === 'number' && Number.isFinite(row.lastActivityAt) ? row.lastActivityAt : 0,
      typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
    )
    const sessUpdatedAt =
      typeof sess.updatedAt === 'number' && Number.isFinite(sess.updatedAt) ? sess.updatedAt : 0
    const isSettled =
      sess.rawState === 'done' &&
      sess.turnCompleted !== false &&
      (sess.activeBgTaskCount ?? 0) === 0 &&
      (sess.ownActiveChildCount ?? 0) === 0
    if (
      isSettled &&
      sess.hadHumanInteraction === true &&
      sess.isNonOwnerTurn !== true &&
      Boolean(sess.normalizedReplyHash) &&
      itemTs > 0 &&
      sessUpdatedAt > itemTs + WAITING_ITEM_HUMAN_SUPERSEDE_GRACE_MS
    ) {
      return false
    }
  }

  return true
}

function toEnabledAutomationSet(
  ids: ReadonlySet<string> | readonly string[] | null | undefined
): ReadonlySet<string> | null {
  if (ids == null) return null
  if (!Array.isArray(ids)) return ids as ReadonlySet<string>
  return new Set(ids.map((x: string) => x.trim()).filter(Boolean))
}

const PENDING_BOT_ASK_MAX_AGE_MS = 24 * 60 * 60 * 1000
const PENDING_BOT_ASK_SETTLE_GRACE_MS = 60 * 1000

/**
 * Determines whether an `open_bot_requests` row pointing to a locally visible target session is
 * stale/orphaned (e.g. parent sent stacked follow-up handoffs to the same child, child replied only
 * to the latest message ID and finished completely idle). Never marks requests stale while the
 * target subtree is still active, still inside the launch grace window, or off-window/remote.
 */
function isStalePendingBotAskToIdleTarget(opts: {
  raw: RawPendingBotAsk
  fromSid: string
  createdAtMs: number
  nowMs: number
  dockDelegations: readonly RawDockDelegation[]
  resolveTargetSid: (raw: RawPendingBotAsk) => string
  getTargetUpdatedAt: (targetSid: string) => number | null
  isTargetSubtreeActive: (targetSid: string) => boolean
}): boolean {
  const targetSid = opts.resolveTargetSid(opts.raw)
  if (!targetSid || targetSid === opts.fromSid) return false
  const targetUpdatedAt = opts.getTargetUpdatedAt(targetSid)
  if (targetUpdatedAt === null) return false
  if (opts.isTargetSubtreeActive(targetSid)) return false

  const createdAtMs = opts.createdAtMs
  // 1. A same-(source -> target) delegation already answered/ended at or after this request supersedes
  //    earlier stacked open requests on that exact pair once the target subtree is completely idle.
  for (const d of opts.dockDelegations) {
    if (bareSessionId(d.source) !== opts.fromSid || bareSessionId(d.target) !== targetSid) continue
    if (d.messageId && d.messageId === opts.raw.messageId) continue
    const settled =
      Boolean(d.hasReply) ||
      (typeof d.endedAt === 'number' && d.endedAt > 0) ||
      (d.outcome || '').trim().toLowerCase() === 'answered'
    if (!settled) continue
    const settledAt = Math.max(d.repliedAt ?? 0, d.endedAt ?? 0, d.lastAt ?? 0, d.createdAt ?? 0)
    if (createdAtMs <= 0 || settledAt >= createdAtMs) return true
  }

  // 2. Target processed & updated at or after this ask, is now completely idle, and past launch grace.
  if (
    createdAtMs > 0 &&
    opts.nowMs - createdAtMs >= PENDING_BOT_ASK_SETTLE_GRACE_MS &&
    targetUpdatedAt >= createdAtMs
  ) {
    return true
  }

  return false
}

function parseSqliteTimestampMs(value: string | number | null | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value !== 'string') return 0
  const trimmed = value.trim()
  if (!trimmed) return 0
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed.replace(' ', 'T')}Z`)
    return Number.isFinite(ms) ? ms : 0
  }
  return parseIsoMs(trimmed)
}

function extractAnswersRequestFromRecord(recordJson: unknown): string | null {
  if (typeof recordJson !== 'string' || !recordJson.trim()) return null
  try {
    const parsed = JSON.parse(recordJson) as { answersRequest?: unknown } | null
    if (parsed && typeof parsed.answersRequest === 'string' && parsed.answersRequest.trim()) {
      return parsed.answersRequest.trim()
    }
  } catch {
    // ignore malformed record json
  }
  return null
}

function parseOptionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return null
}

function extractRootSessionIdFromRootKey(rootKey: string | null | undefined): string {
  if (!rootKey) return ''
  const trimmed = rootKey.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return ''
  const prefix = trimmed.slice(0, colonIdx).trim()
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(prefix)) {
    return bareSessionId(prefix)
  }
  return ''
}

function extractSessionIdFromPrefixedHandle(raw: unknown, prefix: 'orca_session_id:' | 'session:'): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith(prefix)) return ''
  return bareSessionId(trimmed.slice(prefix.length))
}

function resolveBotRequestTargetSessionId(
  takenBy: unknown,
  toHandle: unknown,
  runCoordSessionId: unknown
): string {
  const fromTaken = extractSessionIdFromPrefixedHandle(takenBy, 'session:')
  if (fromTaken) return fromTaken
  const fromToHandle = extractSessionIdFromPrefixedHandle(toHandle, 'orca_session_id:')
  if (fromToHandle) return fromToHandle
  if (typeof runCoordSessionId === 'string' && runCoordSessionId.trim()) {
    return bareSessionId(runCoordSessionId)
  }
  return ''
}

/**
 * Enriches live sessions with hierarchy, Bot Chat vs child worktree separation,
 * real Bot topic titles, cross-Bot handoff parent attribution (`worker_dock_delegations`),
 * cross-Bot pending ask / Waiting Item external-wait tracking,
 * and authoritative Home Chat binding (NEVER falls back to list[0] on multi-chat Bots).
 */
export function applyWorktreeHierarchy(
  inputSessions: LiveSession[],
  worktrees: readonly RawPsWorktree[],
  inboxMessages: readonly RawInboxMessage[] = [],
  nowMs = Date.now(),
  workers: readonly RawWorkerRow[] = [],
  runs: readonly RawRunRow[] = [],
  launchDelegationsBySessionId: ReadonlyMap<string, ParsedDelegatedLaunchPrompt> = new Map(),
  botMetaByName: ReadonlyMap<string, BotChatsMeta> = new Map(),
  homeTitleOverrides: ReadonlyMap<string, string> = new Map(),
  stickyRunCoordByRunId: ReadonlyMap<string, string> = new Map(),
  dockDelegations: readonly RawDockDelegation[] = [],
  trustRuntimeLiveness = true,
  pendingBotAsks: readonly RawPendingBotAsk[] = [],
  botItemChatStates: readonly RawBotItemChatState[] = [],
  enabledAutomationIds: ReadonlySet<string> | readonly string[] | null = null
): LiveSession[] {
  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const botChatByPane = new Map<string, string>()
  const botChatBySessionId = new Map<string, string>()
  const ownerBotByPane = new Map<string, string>()
  const ownerBotBySessionId = new Map<string, string>()

  for (const w of worktrees) {
    // Distinguish actual Bot Home worktrees (`botHome: true` or `repo: 'Bots'`, or legacy test fixtures where `bot` is set without a non-Bots repo)
    // from Git child worktrees created/managed by a Bot (`botHome: false` with a real repo name).
    const hasNonBotRepo = Boolean(w.repo && w.repo !== 'Bots')
    const isBotHomeWt = w.botHome === true || w.repo === 'Bots' || (w.botHome !== false && Boolean(w.bot) && !hasNonBotRepo)
    const botLabel = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    for (const a of w.agents ?? []) {
      const aid = bareSessionId(a.orcaSessionId)
      if (a.paneKey) {
        psByPane.set(a.paneKey, a)
        if (botLabel) {
          if (isBotHomeWt) botChatByPane.set(a.paneKey, botLabel)
          else ownerBotByPane.set(a.paneKey, botLabel)
        }
      }
      if (aid) {
        psBySessionId.set(aid, a)
        if (botLabel) {
          if (isBotHomeWt) botChatBySessionId.set(aid, botLabel)
          else ownerBotBySessionId.set(aid, botLabel)
        }
      }
    }
  }

  const getBotMeta = (botName: string): BotChatsMeta | undefined => {
    const exact = botMetaByName.get(botName)
    if (exact) return exact
    const lower = botName.trim().toLowerCase()
    for (const [k, v] of botMetaByName.entries()) {
      if (k.trim().toLowerCase() === lower) return v
    }
    return undefined
  }

  // Filter out internal memory Tidy-up Bot chats before building Bot/parent/child graphs
  // so fast/slow live tracks stay 100% consistent with `mergeBackfilledBotChats` without
  // touching legitimate background Bot topic chats or automations.
  const sessions = inputSessions.filter((s) => {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (paneKey ? botChatByPane.get(paneKey) : undefined) ??
      botChatBySessionId.get(sid) ??
      (s.isBotChat && s.botName ? s.botName : undefined) ??
      (s.repo === 'Bots' ? s.workspace : undefined)
    const cachedBotTitle = botName ? getBotMeta(botName)?.titlesById.get(sid) : undefined
    return !isTidyUpBotChat({
      title: s.title,
      activityTitle: ps?.activity?.title ?? s.activityTitle ?? cachedBotTitle,
      prompt: ps?.prompt ?? s.prompt
    })
  })

  const livePaneKeys = new Set<string>()
  const sessionById = new Map<string, LiveSession>()
  const sessionByPane = new Map<string, LiveSession>()
  const sessionsByBotName = new Map<string, LiveSession[]>()
  const resolvedBotById = new Map<string, string>()
  const resolvedOwnerBotById = new Map<string, string>()

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (paneKey ? botChatByPane.get(paneKey) : undefined) ??
      botChatBySessionId.get(sid) ??
      (s.isBotChat && s.botName ? s.botName : undefined) ??
      (s.repo === 'Bots' ? s.workspace : undefined)
    const ownerBotName =
      !botName
        ? ((paneKey ? ownerBotByPane.get(paneKey) : undefined) ?? ownerBotBySessionId.get(sid) ?? s.ownerBotName)
        : undefined
    if (paneKey) {
      livePaneKeys.add(paneKey)
      sessionByPane.set(paneKey, s)
    }
    sessionById.set(sid, s)
    if (botName) {
      resolvedBotById.set(sid, botName)
      const key = botName.toLowerCase()
      const list = sessionsByBotName.get(key) ?? []
      list.push(s)
      sessionsByBotName.set(key, list)
    } else if (ownerBotName) {
      resolvedOwnerBotById.set(sid, ownerBotName)
    }
  }

  const sessionFromPaneKey = (paneKey: string | null | undefined): LiveSession | undefined => {
    if (!paneKey) return undefined
    const exact = sessionByPane.get(paneKey)
    if (exact) return exact
    const extractedId = extractSessionIdFromPaneKey(paneKey)
    return extractedId ? sessionById.get(extractedId) : undefined
  }

  // Authoritative Bot Home Chat resolution:
  // 1. Exact `homeChatId` from `orca bot chats --bot <name> --json` (`home === true && !closed`)
  // 2. Unique live session whose `worktree ps` `activity.title` is `"Home"` / `"主聊天"` / `"Home Chat"`
  // 3. Single-session Bot (only 1 live chat in that Bot Home)
  // 4. NEVER fall back to `list[0]` when a Bot has multiple live chats without a confirmed Home match!
  const resolveBotHome = (botName: string): LiveSession | undefined => {
    const clean = botName.trim()
    const list = sessionsByBotName.get(clean.toLowerCase())
    if (!list || list.length === 0) return undefined

    const meta = getBotMeta(clean)
    if (meta?.homeChatId) {
      const targetSid = bareSessionId(meta.homeChatId)
      const byMeta = list.find((s) => bareSessionId(s.id) === targetSid)
      if (byMeta) return byMeta
    }

    const byActivityHome = list.filter((s) => {
      const sid = bareSessionId(s.id)
      const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
      const act = (ps?.activity?.title ?? s.activityTitle ?? '').trim()
      return isHomeActivityTitle(act) || Boolean(s.isHomeChat)
    })
    if (byActivityHome.length === 1) return byActivityHome[0]

    const byTitleHome = list.filter((s) => /主聊天|Home Chat/i.test(s.title))
    if (byTitleHome.length === 1) return byTitleHome[0]

    if (list.length === 1) return list[0]
    return undefined
  }

  const parsedPromptById = new Map<string, ParsedInterAgentPrompt | null>()
  const preambleCoordIdById = new Map<string, string>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    parsedPromptById.set(sid, prompt ? parseInterAgentPrompt(prompt) : null)
    const preambleCoord = prompt ? parseCoordinatorSessionIdFromPreamble(prompt) : null
    if (preambleCoord && preambleCoord !== sid) {
      preambleCoordIdById.set(sid, preambleCoord)
    }
  }

  const msgById = new Map<string, RawInboxMessage>()
  for (const m of inboxMessages) {
    if (m.id) msgById.set(m.id, m)
  }

  const resolveBaseHandle = (handle: string | null | undefined): LiveSession | undefined => {
    if (!handle) return undefined
    const clean = handle.trim()
    const sidMatch = clean.match(/^(?:chat:)?orca_session_id:([a-f0-9-]+)$/i)
    if (sidMatch) return sessionById.get(sidMatch[1].toLowerCase())
    const botMatch = clean.match(/^bot:(.+)$/i)
    if (botMatch) return resolveBotHome(botMatch[1])
    return undefined
  }

  const handleToSession = new Map<string, LiveSession>()
  const supervisedWorkerIds = new Set<string>()
  const activelyRunningWorkerIds = new Set<string>()
  const ptyWorkerSessionIds = new Set<string>()
  const allWorkerRunIdsBySession = new Map<string, Set<string>>()
  const activeWorkerRunIdsBySession = new Map<string, Set<string>>()
  const openDispatchIdBySession = new Map<string, string>()
  const failedWorkerBySession = collectFailedWorkerSignalsBySession(workers)

  const resolveParentPaneFromPs = (ps: RawPsAgent | undefined): string | null => {
    const direct = (ps?.parentPaneKey || '').trim()
    if (direct) return direct
    const childOf = (ps?.activity?.childOf || '').trim()
    return childOf || null
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    if (ps?.activity?.foldedChild === true && resolveParentPaneFromPs(ps)) {
      supervisedWorkerIds.add(sid)
    }
  }

  const isWorkerOfRun = (sessionId: string, runId: string): boolean => {
    const cleanRun = runId.replace(/^run:/i, '').trim().toLowerCase()
    if (!cleanRun) return false
    return Boolean(allWorkerRunIdsBySession.get(bareSessionId(sessionId))?.has(cleanRun))
  }

  const registerHandle = (handle: string | null | undefined, target: LiveSession | undefined): boolean => {
    if (!handle || !target) return false
    const key = handle.trim().toLowerCase()
    if (!key || !isDynamicOrchestrationHandle(key)) return false
    // A worker belonging to `run:<id>` can NEVER be registered as the coordinator of its own run.
    if (key.startsWith('run:') && isWorkerOfRun(target.id, key)) return false
    if (handleToSession.has(key)) return false
    handleToSession.set(key, target)
    return true
  }

  const registerWorkerSession = (w: RawWorkerRow, target: LiveSession): boolean => {
    let added = false
    const sid = bareSessionId(target.id)
    supervisedWorkerIds.add(sid)
    if (isWorkerActivelyRunning(w)) {
      activelyRunningWorkerIds.add(sid)
    }
    const closed = isWorkerDispatchClosed(w)
    if (!closed) {
      const candidateDispatch = (w.dispatchId || w.resource?.ownerDispatchId || w.resource?.originDispatchId || '')
        .replace(/^dispatch:/i, '')
        .trim()
      if (candidateDispatch && (!openDispatchIdBySession.has(sid) || Boolean(w.dispatchId))) {
        openDispatchIdBySession.set(sid, candidateDispatch)
      }
    }
    if (w.runId) {
      const runKey = w.runId.trim().toLowerCase()
      if (runKey) {
        let allSet = allWorkerRunIdsBySession.get(sid)
        if (!allSet) {
          allSet = new Set<string>()
          allWorkerRunIdsBySession.set(sid, allSet)
        }
        allSet.add(runKey)
        if (!closed) {
          let activeSet = activeWorkerRunIdsBySession.get(sid)
          if (!activeSet) {
            activeSet = new Set<string>()
            activeWorkerRunIdsBySession.set(sid, activeSet)
          }
          activeSet.add(runKey)
        }
        // Evict any earlier mistaken `run:<runKey>` binding pointing to this worker itself.
        const runHandle = runKey.startsWith('run:') ? runKey : `run:${runKey}`
        const existingCoord = handleToSession.get(runHandle)
        if (existingCoord && bareSessionId(existingCoord.id) === sid) {
          handleToSession.delete(runHandle)
        }
      }
    }
    const termHandles = [w.agentTerminalHandle, w.resource?.terminalHandle, w.terminal]
    for (const th of termHandles) {
      if (th && CLI_TERMINAL_HANDLE_RE.test(th.trim())) {
        ptyWorkerSessionIds.add(sid)
      }
      if (registerHandle(th, target)) added = true
    }
    const incarnation = (w.resource?.endpointIncarnation || '').trim()
    if (incarnation && CLI_TERMINAL_INCARNATION_RE.test(incarnation)) {
      ptyWorkerSessionIds.add(sid)
    }
    const dispatchIds = [
      w.dispatchId,
      w.resource?.originDispatchId,
      w.resource?.ownerDispatchId,
      ...(w.resource?.priorOwnerDispatchIds ?? [])
    ]
    for (const did of dispatchIds) {
      const dh = normalizeDispatchHandle(did)
      if (dh && registerHandle(dh, target)) added = true
    }
    return added
  }

  const resolveHandle = (handle: string | null | undefined): LiveSession | undefined => {
    const base = resolveBaseHandle(handle)
    if (base) return base
    if (!handle) return undefined
    return handleToSession.get(handle.trim().toLowerCase())
  }

  // Pass 1: Bind `structworker_*` and `dispatch:*` from `worker-list --full` (`endpointIncarnation`).
  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    const target = incSid ? sessionById.get(incSid) : undefined
    if (target) registerWorkerSession(w, target)
  }

  // Pass 2: Bind dynamic handles from `inbox` `sender_pane_key`.
  for (const m of inboxMessages) {
    const sender = sessionFromPaneKey(m.sender_pane_key)
    if (sender && m.from_handle) {
      registerHandle(m.from_handle, sender)
    }
  }

  // Pass 3: Fixpoint propagation across `run-list`, `inbox` `thread_id`, `worker-list`, and `worker_done` prompt -> `run:`.
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false

    for (const w of workers) {
      const known =
        resolveHandle(w.agentTerminalHandle) ??
        resolveHandle(w.resource?.terminalHandle) ??
        resolveHandle(w.terminal) ??
        resolveHandle(normalizeDispatchHandle(w.dispatchId))
      if (known && registerWorkerSession(w, known)) changed = true
    }

    for (const r of runs) {
      const runId = (r.id || '').trim().toLowerCase()
      if (!runId || !r.coordinator_handle) continue
      const coord = resolveHandle(r.coordinator_handle)
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      if (coord && registerHandle(runHandle, coord)) changed = true
    }

    // Authoritative coordinator inference when `run-list` omits `coordinator_handle`:
    // derive `run:<id>` from live workers' `parentPaneKey` or explicit dispatch preamble coordinator session ID.
    for (const [workerSid, runIds] of allWorkerRunIdsBySession.entries()) {
      const workerSess = sessionById.get(workerSid)
      const ps = workerSess
        ? (workerSess.paneKey ? psByPane.get(workerSess.paneKey) : undefined) ?? psBySessionId.get(workerSid)
        : psBySessionId.get(workerSid)
      const parentPane = resolveParentPaneFromPs(ps)
      const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
      const preambleCoordId = preambleCoordIdById.get(workerSid)
      const preambleCoordSess = preambleCoordId ? sessionById.get(preambleCoordId) : undefined
      const authCoord = parentSess ?? preambleCoordSess
      if (!authCoord || bareSessionId(authCoord.id) === workerSid) continue
      for (const runId of runIds) {
        const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
        if (registerHandle(runHandle, authCoord)) changed = true
      }
    }

    // Infer `run:<id>` from explicit coordinator-to-worker inbox messages (e.g. `orca_session_id:... -> dispatch:...`).
    for (const m of inboxMessages) {
      const fromSess = resolveBaseHandle(m.from_handle)
      const toSess = resolveHandle(m.to_handle)
      if (!fromSess || !toSess || bareSessionId(fromSess.id) === bareSessionId(toSess.id)) continue
      const toRunIds = allWorkerRunIdsBySession.get(bareSessionId(toSess.id))
      if (!toRunIds || toRunIds.size === 0) continue
      for (const runId of toRunIds) {
        const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
        if (registerHandle(runHandle, fromSess)) changed = true
      }
    }

    for (const m of inboxMessages) {
      if (!m.thread_id) continue
      // CRITICAL: Orca root question messages self-reference `thread_id === id`.
      // Never treat the original sender (or a same-sender follow-up) as the responder of `orig.to_handle` (e.g. `run:<id>`)!
      const orig = msgById.get(m.thread_id)
      const isRootSelfThread = Boolean(m.id && m.thread_id === m.id) || orig === m
      const sameSenderAsOrig = Boolean(
        orig &&
          m.from_handle &&
          orig.from_handle &&
          m.from_handle.trim().toLowerCase() === orig.from_handle.trim().toLowerCase()
      )
      if (!orig || isRootSelfThread || sameSenderAsOrig) continue
      const responder = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
      if (responder && orig.to_handle && registerHandle(orig.to_handle, responder)) {
        changed = true
      }
      const origTarget = resolveHandle(orig.to_handle)
      if (origTarget && m.from_handle && registerHandle(m.from_handle, origTarget)) {
        changed = true
      }
    }

    for (const s of sessions) {
      const parsed = parsedPromptById.get(bareSessionId(s.id))
      if (!parsed || parsed.mailType !== 'worker_done') continue
      const senderHandle = parsed.fromStructWorkerHandle || parsed.fromDispatchHandle
      if (!senderHandle) continue
      for (const m of inboxMessages) {
        if ((m.type || '').toLowerCase() !== 'worker_done') continue
        if ((m.from_handle || '').trim().toLowerCase() !== senderHandle) continue
        const toHandle = (m.to_handle || '').trim().toLowerCase()
        if (toHandle.startsWith('run:') && registerHandle(toHandle, s)) {
          changed = true
        }
      }
    }

    // Sticky fallback across polls so inbox window eviction never detaches an already-known `run:<id>` coordinator.
    for (const [runKey, coordSid] of stickyRunCoordByRunId.entries()) {
      const runHandle = runKey.startsWith('run:') ? runKey : `run:${runKey}`
      const coord = sessionById.get(bareSessionId(coordSid))
      if (coord && registerHandle(runHandle, coord)) {
        changed = true
      }
    }

    if (!changed) break
  }

  const labelForSession = (target: LiveSession | undefined): string | undefined => {
    if (!target) return undefined
    return resolvedBotById.get(bareSessionId(target.id)) || target.title || target.workspace || undefined
  }

  const isParentPaneDescendant = (childId: string, ancestorId: string): boolean => {
    const child = sessionById.get(childId)
    const anc = sessionById.get(ancestorId)
    if (!child || !anc) return false
    const ancPane = anc.paneKey || psBySessionId.get(ancestorId)?.paneKey || ''
    const visited = new Set<string>()
    let cur: string | null = resolveParentPaneFromPs(
      child.paneKey ? psByPane.get(child.paneKey) : psBySessionId.get(childId)
    )
    while (cur && !visited.has(cur)) {
      if ((ancPane && cur === ancPane) || extractSessionIdFromPaneKey(cur) === ancestorId) return true
      visited.add(cur)
      const nextPs =
        psByPane.get(cur) ??
        (extractSessionIdFromPaneKey(cur) ? psBySessionId.get(extractSessionIdFromPaneKey(cur)) : undefined)
      cur = resolveParentPaneFromPs(nextPs)
    }
    return false
  }

  const runWorkersByCoord = new Map<string, Set<string>>()
  const liveRunParentBySession = new Map<string, LiveSession>()
  const historicalRunParentBySession = new Map<string, LiveSession>()
  for (const [workerSid, runIds] of allWorkerRunIdsBySession.entries()) {
    for (const runId of runIds) {
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      const coord = resolveHandle(runHandle)
      if (!coord) continue
      const coordId = bareSessionId(coord.id)
      if (coordId === workerSid) continue
      if (!historicalRunParentBySession.has(workerSid)) {
        historicalRunParentBySession.set(workerSid, coord)
      }
      if (activeWorkerRunIdsBySession.get(workerSid)?.has(runId)) {
        let set = runWorkersByCoord.get(coordId)
        if (!set) {
          set = new Set<string>()
          runWorkersByCoord.set(coordId, set)
        }
        set.add(workerSid)
        if (!liveRunParentBySession.has(workerSid)) {
          liveRunParentBySession.set(workerSid, coord)
        }
      }
    }
  }

  const directChildrenById = new Map<string, number>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const count = (ps?.children ?? []).filter(isChildActive).length
    if (count > 0) directChildrenById.set(sid, count)
  }

  const sortedInbox = [...inboxMessages].sort((a, b) => parseIsoMs(a.created_at) - parseIsoMs(b.created_at))
  const delegatedTargetsByCoord = new Map<string, Set<string>>()
  const lastOutReplyById = new Map<string, { ts: number; to: LiveSession }>()
  const lastInDelegById = new Map<string, { ts: number; from: LiveSession }>()
  const repliedThreadIds = new Set<string>()
  for (const m of sortedInbox) {
    if (m.thread_id && m.thread_id !== m.id && AGENT_REPLY_TYPES.has((m.type || '').toLowerCase())) {
      repliedThreadIds.add(m.thread_id)
    }
  }

  const isKnownSubordinate = (workerId: string, coordId: string): boolean => {
    if (isParentPaneDescendant(workerId, coordId)) return true
    if (runWorkersByCoord.get(coordId)?.has(workerId)) return true
    if (delegatedTargetsByCoord.get(coordId)?.has(workerId)) return true
    if (resolvedBotById.has(coordId) && !resolvedBotById.has(workerId)) return true
    return false
  }

  const unreadDelegationsBySender = new Map<string, number>()

  for (const m of sortedInbox) {
    const msgType = (m.type || '').toLowerCase()
    const ts = parseIsoMs(m.created_at)
    if (ts <= 0) continue
    const fromSess = resolveHandle(m.from_handle) ?? sessionFromPaneKey(m.sender_pane_key)
    const toSess = resolveHandle(m.to_handle)
    if (!fromSess || !toSess || bareSessionId(fromSess.id) === bareSessionId(toSess.id)) continue

    const fid = bareSessionId(fromSess.id)
    const tid = bareSessionId(toSess.id)

    if (DELEGATION_REQUEST_TYPES.has(msgType)) {
      if (msgType === 'question' && isKnownSubordinate(fid, tid)) {
        continue
      }
      let set = delegatedTargetsByCoord.get(fid)
      if (!set) {
        set = new Set<string>()
        delegatedTargetsByCoord.set(fid, set)
      }
      set.add(tid)
      const prev = lastInDelegById.get(tid)
      if (!prev || ts >= prev.ts) {
        lastInDelegById.set(tid, { ts, from: fromSess })
      }
      const isUnread = m.read === 0 || m.read === false
      const isReplied = Boolean(m.id && repliedThreadIds.has(m.id))
      if (isUnread && !isReplied && nowMs - ts <= UNREAD_DELEGATION_WINDOW_MS) {
        unreadDelegationsBySender.set(fid, (unreadDelegationsBySender.get(fid) ?? 0) + 1)
      }
    } else if (AGENT_REPLY_TYPES.has(msgType)) {
      if (msgType === 'worker_done') {
        let set = delegatedTargetsByCoord.get(tid)
        if (!set) {
          set = new Set<string>()
          delegatedTargetsByCoord.set(tid, set)
        }
        set.add(fid)
        const prev = lastOutReplyById.get(fid)
        if (!prev || ts >= prev.ts) {
          lastOutReplyById.set(fid, { ts, to: toSess })
        }
        continue
      }
      if (isKnownSubordinate(tid, fid)) {
        continue
      }
      const toIsDispatch = (m.to_handle || '').trim().toLowerCase().startsWith('dispatch:')
      if (toIsDispatch && (msgType === 'answer' || (supervisedWorkerIds.has(tid) && !supervisedWorkerIds.has(fid)))) {
        continue
      }
      const prev = lastOutReplyById.get(fid)
      if (!prev || ts >= prev.ts) {
        lastOutReplyById.set(fid, { ts, to: toSess })
      }
    }
  }

  const resolvePromptSender = (parsed: ParsedInterAgentPrompt | null): LiveSession | undefined => {
    if (!parsed) return undefined
    if (parsed.fromSessionId) {
      const byId = sessionById.get(parsed.fromSessionId)
      if (byId) return byId
    }
    if (parsed.fromBotName) {
      const byBot = resolveBotHome(parsed.fromBotName)
      if (byBot) return byBot
    }
    if (parsed.fromStructWorkerHandle) {
      const bySw = resolveHandle(parsed.fromStructWorkerHandle)
      if (bySw) return bySw
    }
    if (parsed.fromDispatchHandle) {
      const byDisp = resolveHandle(parsed.fromDispatchHandle)
      if (byDisp) return byDisp
    }
    if (parsed.fromRunId) {
      const byRun = resolveHandle(`run:${parsed.fromRunId}`)
      if (byRun) return byRun
    }
    return undefined
  }

  const launchTargetById = new Map<string, LiveSession>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    if (resolvedBotById.has(sid)) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const detected = launchDelegationsBySessionId.get(sid) ?? (prompt ? parseDelegatedLaunchPrompt(prompt) : null)
    if (!detected) continue
    let target: LiveSession | undefined
    if (detected.targetHandle) {
      target = resolveHandle(detected.targetHandle)
    } else if (detected.replyMessageId) {
      const orig = msgById.get(detected.replyMessageId)
      if (orig) {
        target = resolveHandle(orig.from_handle) ?? sessionFromPaneKey(orig.sender_pane_key)
      }
    }
    if (target && bareSessionId(target.id) !== sid) {
      launchTargetById.set(sid, target)
    }
  }

  const parentIdsByChild = new Map<string, Set<string>>()
  const addParentEdge = (childId: string, parentId: string): void => {
    if (!childId || !parentId || childId === parentId) return
    let set = parentIdsByChild.get(childId)
    if (!set) {
      set = new Set<string>()
      parentIdsByChild.set(childId, set)
    }
    set.add(parentId)
  }

  for (const [coordId, workerSet] of runWorkersByCoord.entries()) {
    for (const workerSid of workerSet) {
      addParentEdge(workerSid, coordId)
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const parentPane = resolveParentPaneFromPs(ps)
    if (parentPane) {
      const parentSess = sessionFromPaneKey(parentPane)
      if (parentSess) addParentEdge(sid, bareSessionId(parentSess.id))
    }
    const preambleCoordId = preambleCoordIdById.get(sid)
    if (preambleCoordId && sessionById.has(preambleCoordId)) {
      addParentEdge(sid, preambleCoordId)
    }

    const parsed = parsedPromptById.get(sid)
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt

    if (parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType)) {
      const requester = resolvePromptSender(parsed)
      if (requester) {
        const rid = bareSessionId(requester.id)
        if (!(parsed.mailType === 'question' && isKnownSubordinate(rid, sid))) {
          addParentEdge(sid, rid)
        }
      }
    } else if (!resolvedBotById.has(sid)) {
      const inDeleg = lastInDelegById.get(sid)
      const outReply = lastOutReplyById.get(sid)
      const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
      if (
        hasUnrepliedUpstream &&
        inDeleg &&
        (Boolean(parsed) || supervisedWorkerIds.has(sid) || !stateStartedAt || stateStartedAt <= inDeleg.ts + 15_000)
      ) {
        addParentEdge(sid, bareSessionId(inDeleg.from.id))
      }
    }

    const launchTarget = launchTargetById.get(sid)
    if (launchTarget) {
      const targetId = bareSessionId(launchTarget.id)
      const targetPs =
        (launchTarget.paneKey ? psByPane.get(launchTarget.paneKey) : undefined) ?? psBySessionId.get(targetId)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : launchTarget.stateStartedAt
      const targetParsed = parsedPromptById.get(targetId)
      const targetMovedOnToNewHumanTurn = Boolean(
        !targetParsed && targetStartedAt && stateStartedAt && targetStartedAt > stateStartedAt + 10_000
      )
      if (!targetMovedOnToNewHumanTurn) {
        addParentEdge(sid, targetId)
      }
    }
  }

  const isHomeChatById = new Map<string, boolean>()
  const resolvedTitleById = new Map<string, string>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const botName = resolvedBotById.get(sid)
    const isBotChat = Boolean(botName)
    const activityTitle = (ps?.activity?.title || '').trim() || s.activityTitle || undefined
    const botMeta = botName ? getBotMeta(botName) : undefined
    const isHomeChat =
      isBotChat &&
      Boolean(
        (botMeta?.homeChatId && bareSessionId(botMeta.homeChatId) === sid) ||
          isHomeActivityTitle(activityTitle) ||
          s.isHomeChat
      )
    if (isHomeChat) isHomeChatById.set(sid, true)

    let resolvedTitle = s.title
    if (isBotChat) {
      if (isHomeChat) {
        const overrideTitle = homeTitleOverrides.get(sid)?.trim()
        resolvedTitle = overrideTitle && !isHomeActivityTitle(overrideTitle) ? overrideTitle : '主聊天'
      } else if (activityTitle && activityTitle.toLowerCase() !== botName!.toLowerCase()) {
        resolvedTitle = activityTitle
      } else {
        const cachedTitle = botMeta?.titlesById.get(sid)?.trim()
        if (cachedTitle && !isHomeActivityTitle(cachedTitle) && cachedTitle.toLowerCase() !== botName!.toLowerCase()) {
          resolvedTitle = cachedTitle
        }
      }
    }
    resolvedTitleById.set(sid, resolvedTitle)
  }

  // Cross-Bot delegation parent resolution from Orca's native `worker_dock_delegations` + `bot_requests`/`messages`.
  // Safety guards:
  // 1. Only accept `handoff`/`question` delegations where both endpoints are distinct live sessions.
  // 2. Ignore reverse completion callbacks (`answersRequest` pointing to an opposite-direction edge) so replies never flip parent/child.
  // 3. Break mutual A <-> B delegations by keeping ONLY the strictly newer direction (drop equal-timestamp ties).
  // 4. For multi-source targets, keep ONLY the latest source by `lastAt`.
  // 5. Never attach explicitly ended delegations reused in a later turn, Bot Home Chats on newer turns, or stale (>12h) reopened turns.
  // 6. Reject any edge that would introduce a cycle with existing `parentIdsByChild` or already-accepted cross-Bot edges.
  const CROSS_BOT_DELEGATION_TYPES = new Set(['handoff', 'question'])
  const DOCK_HOME_CHAT_RECENCY_MS = 60 * 60 * 1000
  const DOCK_TOPIC_STALE_TURN_MS = 12 * 60 * 60 * 1000
  const dockParentById = new Map<string, { source: LiveSession; isOpenHandoff: boolean; lastAt: number }>()

  if (dockDelegations.length > 0) {
    type NormDockEdge = {
      source: string
      target: string
      lastAt: number
      purpose: string
      messageId: string
      answersRequest: string
      rootKey: string
      depth: number | null
      hasReply: boolean
      repliedAt: number
      endedAt: number
      effectiveEndedAt: number
      isOpenHandoff: boolean
    }
    const candidateEdges: NormDockEdge[] = []
    for (const raw of dockDelegations) {
      const source = bareSessionId(raw.source)
      const target = bareSessionId(raw.target)
      if (!source || !target || source === target) continue
      if (!sessionById.has(source) || !sessionById.has(target)) continue
      const purpose = (raw.purpose || '').trim().toLowerCase()
      const msgType = (raw.msgType || '').trim().toLowerCase()
      if ((purpose && !CROSS_BOT_DELEGATION_TYPES.has(purpose)) || (msgType && !CROSS_BOT_DELEGATION_TYPES.has(msgType))) {
        continue
      }
      const lastAt = typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) ? raw.lastAt : 0
      const outcome = (raw.outcome || '').trim().toLowerCase()
      const endedAt = typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt) && raw.endedAt > 0 ? raw.endedAt : 0
      const hasReply = Boolean(raw.hasReply)
      const repliedAt =
        typeof raw.repliedAt === 'number' && Number.isFinite(raw.repliedAt) && raw.repliedAt > 0 ? raw.repliedAt : 0
      const effectiveEndedAt = endedAt > 0 ? endedAt : hasReply && repliedAt > 0 ? repliedAt : 0
      const closedByReplyOrOutcome = hasReply || endedAt > 0 || outcome !== ''
      const isOpenHandoff = !closedByReplyOrOutcome && (Boolean(raw.isOpenRequest) || Boolean(purpose))
      const rootKey = (raw.rootKey || '').trim()
      const depth = parseOptionalInt(raw.depth)
      candidateEdges.push({
        source,
        target,
        lastAt,
        purpose: purpose || msgType,
        messageId: (raw.messageId || '').trim(),
        answersRequest: (raw.answersRequest || '').trim(),
        rootKey,
        depth,
        hasReply,
        repliedAt,
        endedAt,
        effectiveEndedAt,
        isOpenHandoff
      })
    }

    const edgeByMessageId = new Map<string, NormDockEdge>()
    const minDepthByRootKey = new Map<string, Map<string, number>>()
    const recordNodeDepth = (rootKey: string, sid: string, depthVal: number): void => {
      if (!rootKey || !sid || depthVal < 0) return
      let map = minDepthByRootKey.get(rootKey)
      if (!map) {
        map = new Map<string, number>()
        minDepthByRootKey.set(rootKey, map)
      }
      const prev = map.get(sid)
      if (prev === undefined || depthVal < prev) {
        map.set(sid, depthVal)
      }
    }
    for (const edge of candidateEdges) {
      if (edge.messageId && !edgeByMessageId.has(edge.messageId)) {
        edgeByMessageId.set(edge.messageId, edge)
      }
      if (edge.rootKey) {
        const rootSid = extractRootSessionIdFromRootKey(edge.rootKey)
        if (rootSid) recordNodeDepth(edge.rootKey, rootSid, 0)
        if (edge.depth !== null && edge.depth >= 1) {
          recordNodeDepth(edge.rootKey, edge.source, edge.depth - 1)
          recordNodeDepth(edge.rootKey, edge.target, edge.depth)
        }
      }
    }

    const isReverseAnswersRequestCallback = (edge: NormDockEdge): boolean => {
      if (!edge.answersRequest) return false
      const visited = new Set<string>()
      if (edge.messageId) visited.add(edge.messageId)
      let curId = edge.answersRequest
      let hops = 0
      while (curId && !visited.has(curId) && hops < 32) {
        visited.add(curId)
        hops += 1
        const anc = edgeByMessageId.get(curId)
        if (!anc) break
        if (edge.rootKey && anc.rootKey && anc.rootKey !== edge.rootKey) break
        // 2-hop or N-hop callback pointing back to an upstream initiator along the same causal chain.
        if (anc.source === edge.target) return true
        curId = anc.answersRequest
      }
      return false
    }

    const isShallowerAncestorCallback = (edge: NormDockEdge): boolean => {
      if (!edge.rootKey || edge.depth === null) return false
      const depthMap = minDepthByRootKey.get(edge.rootKey)
      if (!depthMap) return false
      const targetDepth = depthMap.get(edge.target)
      if (targetDepth === undefined) return false
      const sourceDepth = depthMap.get(edge.source)
      if (sourceDepth !== undefined && targetDepth < sourceDepth) return true
      if (edge.depth >= 2 && targetDepth < edge.depth - 1) return true
      return false
    }

    const validEdges = candidateEdges.filter(
      (edge) => !isReverseAnswersRequestCallback(edge) && !isShallowerAncestorCallback(edge)
    )

    // Deduplicate same directed edge (keep latest `lastAt`) and resolve mutual A <-> B pairs by latest `lastAt`.
    const directedLatest = new Map<string, NormDockEdge>()
    for (const edge of validEdges) {
      const key = `${edge.source}->${edge.target}`
      const prev = directedLatest.get(key)
      if (!prev || edge.lastAt > prev.lastAt || (edge.lastAt === prev.lastAt && edge.isOpenHandoff && !prev.isOpenHandoff)) {
        directedLatest.set(key, edge)
      }
    }

    const bestByTarget = new Map<string, NormDockEdge>()
    for (const edge of directedLatest.values()) {
      const reverse = directedLatest.get(`${edge.target}->${edge.source}`)
      if (reverse) {
        if (edge.lastAt <= reverse.lastAt) {
          // Drop older direction (or both directions on exact tie) to guarantee zero 2-cycles.
          continue
        }
      }
      const prev = bestByTarget.get(edge.target)
      if (!prev || edge.lastAt > prev.lastAt) {
        bestByTarget.set(edge.target, edge)
      }
    }

    const wouldCreateCycle = (childSid: string, candidateParentSid: string): boolean => {
      const visited = new Set<string>([childSid])
      const queue: string[] = [candidateParentSid]
      while (queue.length > 0) {
        const cur = queue.shift()!
        if (cur === childSid) return true
        if (visited.has(cur)) continue
        visited.add(cur)
        for (const p of parentIdsByChild.get(cur) ?? []) {
          if (p === childSid) return true
          if (!visited.has(p)) queue.push(p)
        }
        const dockP = dockParentById.get(cur)
        if (dockP) {
          const dpId = bareSessionId(dockP.source.id)
          if (dpId === childSid) return true
          if (!visited.has(dpId)) queue.push(dpId)
        }
      }
      return false
    }

    const sortedCandidates = [...bestByTarget.values()].sort((a, b) => b.lastAt - a.lastAt)
    for (const edge of sortedCandidates) {
      // Respect stronger direct execution edges (parentPaneKey / runWorkers / explicit prompt mail) if already present.
      if ((parentIdsByChild.get(edge.target)?.size ?? 0) > 0) continue
      const targetSess = sessionById.get(edge.target)
      const sourceSess = sessionById.get(edge.source)
      if (!targetSess || !sourceSess) continue
      if (wouldCreateCycle(edge.target, edge.source)) continue

      const targetPs =
        (targetSess.paneKey ? psByPane.get(targetSess.paneKey) : undefined) ?? psBySessionId.get(edge.target)
      const targetStartedAt =
        typeof targetPs?.stateStartedAt === 'number' && Number.isFinite(targetPs.stateStartedAt)
          ? targetPs.stateStartedAt
          : targetSess.stateStartedAt
      const targetTurnAt = targetStartedAt || targetSess.updatedAt

      // Once Orca records an explicit `ended_at` on the outcome OR a matching `messages.reply_to` reply closes the ask,
      // a fresh turn started afterwards is an independent reuse (never locked by 12h topic-stale window).
      // Exception: an un-ended cross-Bot `handoff` (`endedAt === 0`) whose dedicated non-home Bot topic target
      // was woken by a non-human callback (e.g. `worker_done` while sibling workers keep running) stays attached.
      const targetPromptText = (targetPs?.prompt ?? targetSess.prompt ?? '').trim()
      const isDedicatedUnendedHandoffTarget =
        isCrossBotEdgeOpenForPropagation(edge) &&
        !isHomeChatById.get(edge.target) &&
        Boolean(targetSess.isBotChat || botChatBySessionId.has(edge.target)) &&
        Boolean(
          targetPromptText &&
            (parseInterAgentPrompt(targetPromptText) || isNonOwnerTurnPrompt(targetPromptText))
        )
      if (
        !edge.isOpenHandoff &&
        !isDedicatedUnendedHandoffTarget &&
        edge.effectiveEndedAt > 0 &&
        targetTurnAt &&
        targetTurnAt > edge.effectiveEndedAt + 60_000
      ) {
        continue
      }

      if (isHomeChatById.get(edge.target)) {
        // Bot Home Chats are long-lived multiplexed hubs: never swallow a Home Chat that is already
        // running an earlier independent mainline, has pre-existing active workers, or serves multiple
        // concurrent open cross-Bot callers.
        const edgeCreatedAt = edge.lastAt
        const HOME_TIME_SKEW_MS = 2_000
        const openSourcesForTarget = new Set<string>()
        for (const cand of validEdges) {
          if (cand.target === edge.target && cand.isOpenHandoff) {
            openSourcesForTarget.add(cand.source)
          }
        }
        if (openSourcesForTarget.size > 1) continue
        const targetSelfActive =
          targetSess.rawState === 'working' ||
          targetSess.rawState === 'blocked' ||
          targetSess.rawState === 'waiting'
        if (
          targetSelfActive &&
          edgeCreatedAt > 0 &&
          targetStartedAt &&
          targetStartedAt < edgeCreatedAt - HOME_TIME_SKEW_MS
        ) {
          continue
        }
        let hasPreexistingActiveChild = false
        for (const [childSid, parents] of parentIdsByChild.entries()) {
          if (!parents.has(edge.target)) continue
          const chSess = sessionById.get(childSid)
          if (!chSess) continue
          const chPs = (chSess.paneKey ? psByPane.get(chSess.paneKey) : undefined) ?? psBySessionId.get(childSid)
          const chActive =
            chSess.rawState === 'working' ||
            chSess.rawState === 'blocked' ||
            chSess.rawState === 'waiting' ||
            (chSess.activeChildCount ?? 0) > 0 ||
            (chPs?.children ?? []).some(isChildActive)
          if (!chActive) continue
          const chStart =
            typeof chPs?.stateStartedAt === 'number' && Number.isFinite(chPs.stateStartedAt)
              ? chPs.stateStartedAt
              : chSess.stateStartedAt
          if (edgeCreatedAt > 0 && chStart && chStart < edgeCreatedAt - HOME_TIME_SKEW_MS) {
            hasPreexistingActiveChild = true
            break
          }
        }
        if (hasPreexistingActiveChild) continue
        if (edge.isOpenHandoff) {
          if (edge.lastAt > 0 && nowMs - edge.lastAt > PENDING_BOT_ASK_MAX_AGE_MS) continue
        } else {
          const startedAfterHandoff = Boolean(
            edge.lastAt > 0 && targetStartedAt && targetStartedAt > edge.lastAt + 60_000
          )
          const tooOld = Boolean(edge.lastAt > 0 && nowMs - edge.lastAt > DOCK_HOME_CHAT_RECENCY_MS)
          if (startedAfterHandoff || tooOld) continue
        }
      } else if (
        !edge.isOpenHandoff &&
        edge.lastAt > 0 &&
        targetStartedAt &&
        targetStartedAt > edge.lastAt + DOCK_TOPIC_STALE_TURN_MS
      ) {
        continue
      }

      dockParentById.set(edge.target, {
        source: sourceSess,
        isOpenHandoff: edge.isOpenHandoff,
        lastAt: edge.lastAt
      })
    }
  }

  // Authoritative per-session `rawState` truth protection (strictly isolated by `orcaSessionId`, NEVER by `worktreeId`):
  // Prevents transient `agent list` `done`/`idle` flickers (e.g. mid-turn narration) from kicking an actively
  // running session or live orchestrated worker out of `working` and into `review`.
  const effectiveRawStateById = new Map<string, RawAgentState>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    let effectiveRawState: RawAgentState = s.rawState
    if (trustRuntimeLiveness && effectiveRawState === 'done') {
      const psMainOutcome = (ps?.mainAgent?.outcome || '').trim().toLowerCase()
      const psActivityStatus = (ps?.activity?.status || '').trim().toLowerCase()
      const psHasHardTerminal =
        ps?.interrupted === true ||
        psActivityStatus === 'failed' ||
        psMainOutcome === 'failure' ||
        psMainOutcome === 'failed' ||
        psMainOutcome === 'error' ||
        psMainOutcome === 'cancellation' ||
        psMainOutcome === 'cancelled' ||
        psMainOutcome === 'canceled' ||
        psMainOutcome === 'interruption'
      const psExplicitSuccess = psMainOutcome === 'success' || psMainOutcome === 'succeeded'
      const psStateNorm = (ps?.state || '').trim().toLowerCase()
      const psMainStateNorm = (ps?.mainAgent?.state || '').trim().toLowerCase()
      const psIsWorking =
        (Boolean(psStateNorm) && ACTIVE_RUNNING_STATES.has(psStateNorm)) ||
        (Boolean(psMainStateNorm) && ACTIVE_RUNNING_STATES.has(psMainStateNorm))
      const stateStartedAt =
        typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
          ? ps.stateStartedAt
          : s.stateStartedAt
      const outReply = lastOutReplyById.get(sid)
      const sentReplyThisTurn = Boolean(
        outReply &&
          (stateStartedAt && stateStartedAt > 0
            ? outReply.ts >= stateStartedAt - 2_000
            : s.updatedAt > 0 && Math.abs(s.updatedAt - outReply.ts) <= 30_000)
      )
      if (!psHasHardTerminal) {
        if (psIsWorking) {
          effectiveRawState = 'working'
        } else if (activelyRunningWorkerIds.has(sid) && !psExplicitSuccess && !sentReplyThisTurn) {
          effectiveRawState = 'working'
        }
      }
    }
    effectiveRawStateById.set(sid, effectiveRawState)
  }

  // Cross-Bot waiting state tracking from two authoritative read-only local SQLite sources:
  // 1. `orchestration.db` (`open_bot_requests` + `bot_requests` + `bot_request_outcomes` + `messages`):
  //    unanswered cross-Bot asks (`purpose === 'question'` or non-reply cross-Bot `handoff`).
  // 2. `bot-items.sqlite` (`items`): linked Bot items currently in `status === 'waiting'`.
  // High-priority blocking protection: a session in `blocked`/`waiting` OR carrying an active `needs_you`
  // item in `bot-items.sqlite` is NEVER suppressed into external-wait working state.
  const enabledAutomationSet = toEnabledAutomationSet(enabledAutomationIds)
  const activeDispatchIdsForWait = new Set<string>()
  for (const w of workers) {
    const st = (w.state || '').trim().toLowerCase()
    if (!st || TERMINAL_DOCK_WORKER_STATES.has(st)) continue
    if (!isWorkerActivelyRunning(w)) continue
    const did = (w.dispatchId || '').trim()
    if (did) activeDispatchIdsForWait.add(did)
  }

  const dockTargetByMsgId = new Map<string, string>()
  for (const d of dockDelegations) {
    const mid = (d.messageId || '').trim()
    const tgt = bareSessionId(d.target)
    if (mid && tgt) dockTargetByMsgId.set(mid, tgt)
  }
  const activeOutgoingChildrenForWait = new Map<string, Set<string>>()
  const linkActiveOutgoingWait = (p: string, c: string): void => {
    if (!p || !c || p === c) return
    let set = activeOutgoingChildrenForWait.get(p)
    if (!set) {
      set = new Set<string>()
      activeOutgoingChildrenForWait.set(p, set)
    }
    set.add(c)
  }
  for (const [childSid, parents] of parentIdsByChild.entries()) {
    for (const parentSid of parents) linkActiveOutgoingWait(parentSid, childSid)
  }
  for (const [childSid, dockParent] of dockParentById.entries()) {
    if (dockParent.isOpenHandoff) {
      linkActiveOutgoingWait(bareSessionId(dockParent.source.id), childSid)
    }
  }

  const waitingItemChatIds = new Set<string>()
  const needsYouItemChatIds = new Set<string>()
  for (const row of botItemChatStates) {
    const cid = bareSessionId(row.chatId)
    if (!cid || !sessionById.has(cid)) continue
    const st = (row.status || '').trim().toLowerCase()
    if (st === 'needs_you' || st === 'needs-you') {
      needsYouItemChatIds.add(cid)
    } else if (st === 'waiting') {
      const sess = sessionById.get(cid)!
      const ps = (sess.paneKey ? psByPane.get(sess.paneKey) : undefined) ?? psBySessionId.get(cid)
      const prompt = (ps?.prompt ?? sess.prompt ?? '').trim()
      const parsedPrompt = parsedPromptById.get(cid) ?? null
      const isNonOwner = Boolean(
        parsedPrompt ||
          sess.isAutomationRun ||
          sess.isDispatchedWorkerPrompt ||
          sess.isAgentLaunchedDelegation ||
          (prompt && isNonOwnerTurnPrompt(prompt))
      )
      const ownChildren = directChildrenById.get(cid) ?? 0
      const hasOutgoingActive = (activeOutgoingChildrenForWait.get(cid)?.size ?? 0) > 0
      const liveWaiting = isLiveWaitingBotItem(row, {
        enabledAutomationIds: enabledAutomationSet,
        activeDispatchIds: workers.length > 0 ? activeDispatchIdsForWait : null,
        hasActiveExecutionSupport: ownChildren > 0 || hasOutgoingActive || (sess.activeChildCount ?? 0) > 0,
        session: {
          rawState: effectiveRawStateById.get(cid) ?? sess.rawState,
          turnCompleted: (effectiveRawStateById.get(cid) ?? sess.rawState) === 'done',
          activeBgTaskCount: (sess as EnrichedLiveSession).activeBgTaskCount ?? 0,
          ownActiveChildCount: ownChildren,
          hadHumanInteraction: Boolean(prompt && !isNonOwner),
          isNonOwnerTurn: isNonOwner,
          normalizedReplyHash: normalizeReplyHash(sess.lastAssistantMessage),
          updatedAt: sess.updatedAt
        }
      })
      if (liveWaiting) {
        waitingItemChatIds.add(cid)
      }
    }
  }
  const isTargetSubtreeActiveForAsk = (rootSid: string): boolean => {
    const visited = new Set<string>()
    const queue: string[] = [rootSid]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (visited.has(cur)) continue
      visited.add(cur)
      const st = effectiveRawStateById.get(cur)
      if (st === 'working' || st === 'blocked' || st === 'waiting') return true
      if (waitingItemChatIds.has(cur) || needsYouItemChatIds.has(cur)) return true
      const sess = sessionById.get(cur)
      const ps = sess ? (sess.paneKey ? psByPane.get(sess.paneKey) : undefined) ?? psBySessionId.get(cur) : undefined
      if ((ps?.children ?? []).some(isChildActive)) return true
      if ((sess?.activeChildCount ?? 0) > 0) return true
      const children = activeOutgoingChildrenForWait.get(cur)
      if (children) {
        for (const ch of children) {
          if (!visited.has(ch)) queue.push(ch)
        }
      }
    }
    return false
  }

  const pendingAskSessionIds = new Set<string>()
  for (const raw of pendingBotAsks) {
    const rawFrom = (raw.fromHandle || '').trim()
    if (!rawFrom || rawFrom.toLowerCase().startsWith('plugin:')) continue
    const fromSid = bareSessionId(rawFrom)
    if (!fromSid || !sessionById.has(fromSid)) continue
    const outcome = (raw.outcome || '').trim().toLowerCase()
    if (outcome) continue
    if (raw.hasReplyMessage || raw.hasAnsweringRequest) continue
    const purpose = (raw.purpose || '').trim().toLowerCase()
    const msgType = (raw.msgType || '').trim().toLowerCase()
    const effKind = purpose || msgType
    if (effKind !== 'question' && effKind !== 'handoff') continue
    if (msgType && msgType !== 'question' && msgType !== 'handoff') continue
    const answersReq = (raw.answersRequest || '').trim()
    // A `handoff` carrying `answersRequest` is a one-way completion/wake notice answering an earlier request.
    if (effKind === 'handoff' && answersReq) continue
    // For same-Bot internal `handoff` notices without an active target session, avoid locking the sender.
    const fromBot = (raw.fromBotId || '').trim()
    const toBot = (raw.toBotId || '').trim()
    if (effKind === 'handoff' && fromBot && toBot && fromBot === toBot) {
      const targetSid = bareSessionId(raw.toHandle)
      const targetState = targetSid ? effectiveRawStateById.get(targetSid) : undefined
      const targetRunning = targetState === 'working' || targetState === 'blocked' || targetState === 'waiting'
      if (!targetRunning) continue
    }
    const createdAtMs = parseSqliteTimestampMs(raw.createdAt)
    if (createdAtMs > 0 && nowMs - createdAtMs > PENDING_BOT_ASK_MAX_AGE_MS) continue
    if (
      isStalePendingBotAskToIdleTarget({
        raw,
        fromSid,
        createdAtMs,
        nowMs,
        dockDelegations,
        resolveTargetSid: (ask) => {
          const direct =
            bareSessionId(resolveHandle(ask.toHandle)?.id) ||
            extractSessionIdFromPrefixedHandle(ask.toHandle, 'orca_session_id:')
          if (direct) return direct
          const mid = (ask.messageId || '').trim()
          return mid ? dockTargetByMsgId.get(mid) ?? '' : ''
        },
        getTargetUpdatedAt: (tid) => {
          const ts = sessionById.get(tid)
          return ts ? (typeof ts.updatedAt === 'number' && Number.isFinite(ts.updatedAt) ? ts.updatedAt : 0) : null
        },
        isTargetSubtreeActive: isTargetSubtreeActiveForAsk
      })
    ) {
      continue
    }
    if (effKind === 'handoff' && isHomeChatById.get(fromSid) && createdAtMs > 0) {
      const fromSess = sessionById.get(fromSid)
      const fromPs = fromSess
        ? (fromSess.paneKey ? psByPane.get(fromSess.paneKey) : undefined) ?? psBySessionId.get(fromSid)
        : undefined
      const fromStartedAt =
        typeof fromPs?.stateStartedAt === 'number' && Number.isFinite(fromPs.stateStartedAt)
          ? fromPs.stateStartedAt
          : fromSess?.stateStartedAt
      const movedOnToHumanTurn = Boolean(
        !parsedPromptById.get(fromSid) &&
          fromStartedAt &&
          fromStartedAt > createdAtMs + 60_000 &&
          nowMs - createdAtMs > DOCK_HOME_CHAT_RECENCY_MS
      )
      if (movedOnToHumanTurn) continue
    }
    pendingAskSessionIds.add(fromSid)
  }

  const waitingExternalById = new Set<string>()
  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const effectiveRawState = effectiveRawStateById.get(sid) ?? s.rawState
    if (effectiveRawState === 'blocked' || effectiveRawState === 'waiting') continue
    if (needsYouItemChatIds.has(sid)) continue
    if (pendingAskSessionIds.has(sid) || waitingItemChatIds.has(sid)) {
      waitingExternalById.add(sid)
    }
  }

  // Unified active-descendant propagation across BOTH direct execution edges (`parentIdsByChild`)
  // and validated cross-Bot handoff edges (`dockParentById`), with full cycle protection.
  // Whenever any descendant in a session's subtask tree (direct worker, cross-Bot handoff target,
  // or multi-level nested worker) is still active, every ancestor stays active (`activeChildCount > 0`)
  // so it remains in `working` as the parent group root instead of dropping prematurely into `review`.
  // Crossing a cross-Bot handoff edge also attributes the handoff target itself to its upstream Bot(s).
  // Once all descendants finish, `activeDescendantsById` clears naturally and the parent resumes its normal flow.
  const activeDescendantsById = new Map<string, Set<string>>()
  const enqueueParents = (
    fromSid: string,
    visited: ReadonlySet<string>,
    queue: Array<{ childSid: string; parentSid: string; viaDock: boolean }>
  ): void => {
    for (const p of parentIdsByChild.get(fromSid) ?? []) {
      if (p && p !== fromSid && !visited.has(p)) {
        queue.push({ childSid: fromSid, parentSid: p, viaDock: false })
      }
    }
    const dock = dockParentById.get(fromSid)
    if (dock) {
      const p = bareSessionId(dock.source.id)
      if (p && p !== fromSid && !visited.has(p)) {
        queue.push({ childSid: fromSid, parentSid: p, viaDock: true })
      }
    }
  }

  for (const s of sessions) {
    const sid = bareSessionId(s.id)
    const ownDirect = directChildrenById.get(sid) ?? 0
    const effectiveRawState = effectiveRawStateById.get(sid) ?? s.rawState
    const isActiveSource =
      effectiveRawState === 'working' ||
      effectiveRawState === 'blocked' ||
      effectiveRawState === 'waiting' ||
      ownDirect > 0 ||
      waitingExternalById.has(sid)
    if (!isActiveSource) continue

    const visited = new Set<string>([sid])
    const queue: Array<{ childSid: string; parentSid: string; viaDock: boolean }> = []
    enqueueParents(sid, visited, queue)
    while (queue.length > 0) {
      const { childSid, parentSid, viaDock } = queue.shift()!
      if (visited.has(parentSid)) continue
      visited.add(parentSid)
      let desc = activeDescendantsById.get(parentSid)
      if (!desc) {
        desc = new Set<string>()
        activeDescendantsById.set(parentSid, desc)
      }
      if (sid !== parentSid) desc.add(sid)
      if (viaDock && childSid !== parentSid) desc.add(childSid)
      enqueueParents(parentSid, visited, queue)
    }
  }

  return sessions.map((s) => {
    const sid = bareSessionId(s.id)
    const effectiveRawState = effectiveRawStateById.get(sid) ?? s.rawState
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const directChildren = directChildrenById.get(sid) ?? 0
    const delegatedDescendants = activeDescendantsById.get(sid)?.size ?? 0
    const unreadPending = unreadDelegationsBySender.get(sid) ?? 0
    const parentPane = resolveParentPaneFromPs(ps)
    const parentSess = parentPane ? sessionFromPaneKey(parentPane) : undefined
    const runParentSess = liveRunParentBySession.get(sid)
    const preambleCoordId = preambleCoordIdById.get(sid)
    const preambleCoordSess = preambleCoordId ? sessionById.get(preambleCoordId) : undefined
    const hasLiveParent = Boolean(
      (parentPane && (livePaneKeys.has(parentPane) || psByPane.has(parentPane) || parentSess)) ||
        runParentSess ||
        preambleCoordSess
    )
    const isSupervisedWorker = supervisedWorkerIds.has(sid)
    const botName = resolvedBotById.get(sid)
    const ownerBotName = resolvedOwnerBotById.get(sid)
    const isBotChat = Boolean(botName)
    const activityTitle = (ps?.activity?.title || '').trim() || s.activityTitle || undefined
    const isHomeChat = Boolean(isHomeChatById.get(sid))
    const resolvedTitle = resolvedTitleById.get(sid) ?? s.title

    const prompt = (ps?.prompt ?? s.prompt ?? '').trim() || undefined
    const stateStartedAt =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : s.stateStartedAt
    const parsed = parsedPromptById.get(sid) ?? null

    const outReply = lastOutReplyById.get(sid)
    const inDeleg = lastInDelegById.get(sid)
    const launchTarget = launchTargetById.get(sid)

    const promptRequester =
      parsed && DELEGATION_REQUEST_TYPES.has(parsed.mailType) ? resolvePromptSender(parsed) : undefined
    const validPromptRequester =
      promptRequester &&
      !(parsed?.mailType === 'question' && isKnownSubordinate(bareSessionId(promptRequester.id), sid))
        ? promptRequester
        : undefined
    const delegatedReviewerName =
      labelForSession(validPromptRequester) ??
      labelForSession(launchTarget) ??
      (hasLiveParent ? labelForSession(parentSess ?? runParentSess) : undefined) ??
      (!isBotChat && (parsed || isSupervisedWorker || Boolean(outReply)) && (inDeleg || outReply)
        ? labelForSession(inDeleg?.from ?? outReply?.to)
        : undefined)

    const fallbackParentFromGraph = [...(parentIdsByChild.get(sid) ?? [])]
      .map((pid) => sessionById.get(pid))
      .find((cand): cand is LiveSession => Boolean(cand && bareSessionId(cand.id) !== sid))

    const hasUnrepliedUpstream = Boolean(inDeleg && (!outReply || inDeleg.ts > outReply.ts))
    // When a previously completed worker is later re-activated directly by a human turn (working with no active
    // dispatch, no live parentPaneKey, no preamble/inter-agent prompt, and no unreplied upstream delegation),
    // do NOT re-attach it to a stale past coordinator via historical `outReply`.
    const isReopenedHumanTurnAfterClosedDispatch =
      effectiveRawState === 'working' &&
      !activeWorkerRunIdsBySession.has(sid) &&
      !parentSess &&
      !preambleCoordSess &&
      !parsed &&
      !launchTarget &&
      !hasUnrepliedUpstream

    const dockParent = dockParentById.get(sid)?.source
    const resolvedParentSession =
      validPromptRequester ??
      launchTarget ??
      (hasLiveParent ? (parentSess ?? preambleCoordSess ?? runParentSess) : undefined) ??
      fallbackParentFromGraph ??
      dockParent ??
      (!isBotChat && !isReopenedHumanTurnAfterClosedDispatch ? historicalRunParentBySession.get(sid) : undefined) ??
      (!isBotChat &&
      !isReopenedHumanTurnAfterClosedDispatch &&
      (parsed || isSupervisedWorker || Boolean(outReply))
        ? (inDeleg?.from ?? outReply?.to)
        : undefined)
    const parentSession =
      resolvedParentSession && bareSessionId(resolvedParentSession.id) !== sid ? resolvedParentSession : undefined
    const parentSessionId = parentSession?.id
    const parentSessionTitle = (() => {
      if (!parentSession) return undefined
      if (dockParent && parentSession === dockParent) {
        const pid = bareSessionId(parentSession.id)
        const pTitle = resolvedTitleById.get(pid)?.trim()
        if (pTitle && !isHomeChatById.get(pid)) return pTitle
      }
      return labelForSession(parentSession)
    })()

    const activeChildSessions = [...(activeDescendantsById.get(sid) ?? [])]
      .map((cid) => sessionById.get(cid))
      .filter((cand): cand is LiveSession => Boolean(cand && bareSessionId(cand.id) !== sid))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const activeChildSessionIds =
      activeChildSessions.length > 0 ? activeChildSessions.map((c) => c.id) : undefined

    const outReplyToIsBot = outReply ? resolvedBotById.has(bareSessionId(outReply.to.id)) : false
    const workerPreamble = prompt ? isOrcaWorkerPreamble(prompt) : false

    const activeToolName =
      effectiveRawState === 'working' && typeof ps?.toolName === 'string' && ps.toolName.trim()
        ? ps.toolName.trim()
        : effectiveRawState === 'working' && s.activeToolName
          ? s.activeToolName
          : undefined

    const activeChildCount = directChildren + delegatedDescendants + unreadPending
    const waitingForExternal = waitingExternalById.has(sid)
    const openDispatchId = openDispatchIdBySession.get(sid) || s.openDispatchId
    const failedWorker = failedWorkerBySession.get(sid)
    const interruptionInput: DetectSessionInterruptionInput = {
      rawState: effectiveRawState,
      activeChildCount,
      waitingForExternal,
      interrupted: ps?.interrupted,
      turnOutcome: ps?.mainAgent?.outcome,
      mainAgentOutcome: ps?.mainAgent?.outcome,
      turnState: ps?.mainAgent?.state,
      activityStatus: ps?.activity?.status,
      workerState: failedWorker?.state,
      workerLastError: failedWorker?.lastError,
      lastAssistantMessage: s.lastAssistantMessage,
      taskSteps: s.taskSteps,
      updatedAt: s.updatedAt,
      now: nowMs,
      openDispatchId
    }
    const interruption = detectSessionInterruption(interruptionInput)
    const userCancelled = isUserManualCancellation(interruptionInput)

    const resolvedKind = resolveAgentSessionKind({
      rawKind: s.kind,
      paneKey,
      isBotChat,
      structuredHostOwned: ps?.structuredHostOwned,
      hasPtyWorkerHandle: ptyWorkerSessionIds.has(sid)
    })

    const { interruption: _dropPrevInterruption, userCancelled: _dropPrevUserCancelled, ...sessionBase } = s
    return {
      ...sessionBase,
      rawState: effectiveRawState,
      kind: resolvedKind,
      title: resolvedTitle,
      paneKey,
      activeChildCount,
      ...(waitingForExternal ? { waitingForExternal: true } : {}),
      hasLiveParent,
      ...(isSupervisedWorker ? { isSupervisedWorker: true } : {}),
      ...(launchTarget
        ? { isAgentLaunchedDelegation: true, delegatedLaunchTargetSessionId: launchTarget.id }
        : {}),
      ...(isBotChat ? { isBotChat: true, botName } : {}),
      ...(isHomeChat ? { isHomeChat: true } : {}),
      ...(ownerBotName ? { ownerBotName } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(prompt ? { prompt } : {}),
      ...(stateStartedAt ? { stateStartedAt } : {}),
      ...(activeToolName ? { activeToolName } : {}),
      ...(parsed?.mailType ? { promptMailType: parsed.mailType } : {}),
      ...(parsed?.fromSessionId ? { promptMailFromSessionId: parsed.fromSessionId } : {}),
      ...(parsed?.fromRunId ? { promptMailFromRunId: parsed.fromRunId } : {}),
      ...(workerPreamble ? { isDispatchedWorkerPrompt: true } : {}),
      ...(outReply ? { lastOutgoingAgentReplyAt: outReply.ts, lastOutgoingAgentReplyToIsBot: outReplyToIsBot } : {}),
      ...(inDeleg ? { lastIncomingDelegationAt: inDeleg.ts } : {}),
      ...(delegatedReviewerName ? { delegatedReviewerName } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(parentSessionTitle ? { parentSessionTitle } : {}),
      ...(activeChildSessionIds ? { activeChildSessionIds } : {}),
      ...(openDispatchId ? { openDispatchId } : {}),
      ...(interruption ? { interruption } : {}),
      ...(userCancelled ? { userCancelled: true } : {})
    }
  }).filter((s) => !isTidyUpBotChat(s))
}

export function parsePendingQuestionPayload(rawPayload: unknown): NeedsYouQuestion[] {
  const payload =
    typeof rawPayload === 'string'
      ? (() => {
          try {
            return JSON.parse(rawPayload) as Record<string, unknown>
          } catch {
            return null
          }
        })()
      : (rawPayload as Record<string, unknown> | null)
  if (!payload || typeof payload !== 'object') return []
  const body = (payload.body ?? payload) as Record<string, unknown>
  if (!body || typeof body !== 'object') return []
  const resolution = body.resolution as { state?: string } | undefined
  if (resolution?.state === 'resolved') return []

  const rawQuestions = Array.isArray(body.questions) ? (body.questions as Array<Record<string, unknown>>) : []
  const parseOpts = (
    rawOpts: unknown
  ): { options: NeedsYouQuestionOption[]; recommended: number | null } => {
    const arr = Array.isArray(rawOpts) ? (rawOpts as Array<Record<string, unknown> | string>) : []
    const options: NeedsYouQuestionOption[] = []
    let recommended: number | null = null
    for (let i = 0; i < arr.length; i += 1) {
      const item = arr[i]
      const rawLabel =
        typeof item === 'string'
          ? item.trim()
          : typeof item?.label === 'string'
            ? item.label.trim()
            : ''
      if (!rawLabel) continue
      const isRec =
        /^\s*\(?recommended\)?\s*/i.test(rawLabel) ||
        /\(recommended\)/i.test(rawLabel) ||
        /（推荐）|\(推荐\)/.test(rawLabel)
      if (isRec && recommended === null) recommended = options.length
      const cleanLabel = rawLabel.replace(/^\s*\(?recommended\)?\s*/i, '').trim() || rawLabel
      const detail =
        typeof item === 'object' && item && typeof item.description === 'string' && item.description.trim()
          ? item.description.trim()
          : undefined
      options.push(detail ? { label: cleanLabel, detail } : { label: cleanLabel })
    }
    return { options, recommended }
  }

  const out: NeedsYouQuestion[] = []
  if (rawQuestions.length > 0) {
    for (const q of rawQuestions) {
      const prompt = (typeof q.question === 'string' ? q.question : typeof q.header === 'string' ? q.header : '').trim()
      if (!prompt) continue
      const { options, recommended } = parseOpts(q.options)
      out.push({
        prompt,
        options,
        ...(recommended !== null ? { recommended } : {}),
        ...(q.multiSelect === true ? { multi: true } : {})
      })
    }
    return out
  }

  const singlePrompt = typeof body.question === 'string' ? body.question.trim() : ''
  if (singlePrompt) {
    const { options, recommended } = parseOpts(body.options)
    out.push({
      prompt: singlePrompt,
      options,
      ...(recommended !== null ? { recommended } : {})
    })
  }
  return out
}

function resolveOrcaDbPath(filename: string): string | null {
  const envDir = process.env.ORCA_USER_DATA_PATH?.trim()
  const candidates: string[] = []
  if (envDir) candidates.push(path.join(envDir, filename))
  if (process.platform === 'darwin') {
    candidates.push(path.join(homedir(), 'Library', 'Application Support', 'orca', filename))
  } else if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'orca', filename))
  } else {
    candidates.push(path.join(homedir(), '.config', 'orca', filename))
  }
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

function resolveSessionDbPath(): string | null {
  return resolveOrcaDbPath('agent-session-domain.db')
}

export function extractTranscriptMessagesFromJournalPayloads(
  payloads: readonly (string | null | undefined)[]
): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (const raw of payloads) {
    if (!raw || !raw.trim()) continue
    let parsed: {
      body?: {
        role?: unknown
        text?: unknown
        blocks?: { type?: unknown; text?: unknown }[]
      }
    }
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    const body = parsed?.body
    const role = body?.role
    if (role !== 'user' && role !== 'assistant') continue
    let text = ''
    if (Array.isArray(body?.blocks) && body.blocks.length > 0) {
      const parts: string[] = []
      for (const b of body.blocks) {
        if (b && b.type === 'text' && typeof b.text === 'string' && b.text) {
          parts.push(b.text)
        }
      }
      text = parts.join('\n').trim()
    } else if (typeof body?.text === 'string') {
      text = body.text.trim()
    }
    if (!text) continue
    out.push({ role, text })
  }
  return out
}

type NodeSqliteCtor = new (
  location: string,
  options?: { readOnly?: boolean; timeout?: number }
) => {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] }
  close(): void
}

let cachedNodeSqliteCtor: NodeSqliteCtor | null | undefined

async function getNodeSqliteCtor(): Promise<NodeSqliteCtor | null> {
  if (cachedNodeSqliteCtor !== undefined) return cachedNodeSqliteCtor
  try {
    const modName = 'node:sqlite'
    const mod = (await import(modName)) as { DatabaseSync?: NodeSqliteCtor }
    cachedNodeSqliteCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedNodeSqliteCtor = null
  }
  return cachedNodeSqliteCtor
}

async function readSessionTranscriptFromDb(
  sessionId: string,
  limit = 120
): Promise<TranscriptMessage[] | null> {
  const dbPath = resolveSessionDbPath()
  const bare = bareSessionId(sessionId)
  if (!dbPath || !bare) return null
  const safeLimit = Math.max(20, Math.min(240, Math.trunc(limit)))

  // Tier 1: Zero-subprocess in-process read-only SQLite (~0.8ms) when runtime provides `node:sqlite`.
  const DatabaseSync = await getNodeSqliteCtor()
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
      const rows = db
        .prepare(
          `SELECT ji.payload_json
           FROM journal_chat_state cs
           JOIN journal_items ji
             ON ji.session_id = cs.session_id
            AND ji.epoch = cs.epoch
            AND ji.hidden = 0
           WHERE cs.session_id = ?
             AND ji.kind = 'message'
           ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC
           LIMIT ?`
        )
        .all(bare, safeLimit)
      const ordered = rows.map((r) => (typeof r.payload_json === 'string' ? r.payload_json : null)).reverse()
      const msgs = extractTranscriptMessagesFromJournalPayloads(ordered)
      if (msgs.length > 0) return msgs
    } catch {
      // Fall through to python3 / CLI fallback.
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  // Tier 2: Read-only python3 sqlite3 (~30ms) when in-process `node:sqlite` is unavailable.
  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect(sys.argv[1], uri=True, timeout=1.0)',
    'rows = con.execute("""',
    '    SELECT ji.payload_json',
    '    FROM journal_chat_state cs',
    '    JOIN journal_items ji',
    '      ON ji.session_id = cs.session_id',
    '     AND ji.epoch = cs.epoch',
    '     AND ji.hidden = 0',
    '    WHERE cs.session_id = ?',
    '      AND ji.kind = \'message\'',
    '    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '    LIMIT ?',
    '""", (sys.argv[2], int(sys.argv[3]))).fetchall()',
    'print(json.dumps([r[0] for r in reversed(rows)], ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, bare, String(safeLimit)],
      { timeout: 2000, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve(null)
          return
        }
        try {
          const payloads = JSON.parse(stdout) as (string | null)[]
          if (!Array.isArray(payloads)) {
            resolve(null)
            return
          }
          const msgs = extractTranscriptMessagesFromJournalPayloads(payloads)
          resolve(msgs.length > 0 ? msgs : null)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

/** Parses one `agent_session_records.record_json` into the launch facts needed to follow the conversation's own model. */
export function parseSessionLaunchRecord(recordJson: string): SessionLaunchInfo | null {
  let rec: {
    provider?: unknown
    options?: { model?: unknown; effort?: unknown } | null
    accountHome?: { variable?: unknown; path?: unknown } | null
  }
  try {
    rec = JSON.parse(recordJson)
  } catch {
    return null
  }
  if (!rec || typeof rec !== 'object') return null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const provider = str(rec.provider)
  if (!provider) return null
  return {
    provider,
    model: str(rec.options?.model),
    effort: str(rec.options?.effort),
    accountHomeVariable: str(rec.accountHome?.variable),
    accountHomePath: str(rec.accountHome?.path)
  }
}

function resolveOrchestrationDbPath(): string | null {
  return resolveOrcaDbPath('orchestration.db')
}

function resolveBotItemsDbPath(): string | null {
  return resolveOrcaDbPath('bot-items.sqlite')
}

function resolveOrcaUserDataDirs(): string[] {
  const envDir = process.env.ORCA_USER_DATA_PATH?.trim()
  const candidates: string[] = []
  if (envDir) candidates.push(envDir)
  if (process.platform === 'darwin') {
    candidates.push(path.join(homedir(), 'Library', 'Application Support', 'orca'))
  } else if (process.platform === 'win32' && process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'orca'))
  } else {
    candidates.push(path.join(homedir(), '.config', 'orca'))
  }
  return candidates
}

function resolveProfileStateDbPath(): string | null {
  for (const baseDir of resolveOrcaUserDataDirs()) {
    let activeProfileId = 'local-default'
    const indexPath = path.join(baseDir, 'orca-profile-index.json')
    if (existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as { activeProfileId?: unknown }
        if (typeof parsed?.activeProfileId === 'string' && parsed.activeProfileId.trim()) {
          activeProfileId = parsed.activeProfileId.trim()
        }
      } catch {
        // Fallback to local-default when profile index is unreadable.
      }
    }
    const candidates = [
      path.join(baseDir, 'profiles', activeProfileId, 'profile-state.db'),
      ...(activeProfileId !== 'local-default'
        ? [path.join(baseDir, 'profiles', 'local-default', 'profile-state.db')]
        : []),
      path.join(baseDir, 'profile-state.db')
    ]
    for (const p of candidates) {
      if (existsSync(p)) return p
    }
  }
  return null
}

function extractEnabledAutomationIdsFromPayload(payload: unknown): string[] | null {
  if (typeof payload !== 'string' || !payload.trim()) return null
  try {
    const parsed = JSON.parse(payload) as unknown
    if (!Array.isArray(parsed)) return null
    const ids: string[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const rec = entry as {
        id?: unknown
        enabled?: unknown
        paused?: unknown
        deleted?: unknown
        archived?: unknown
      }
      if (typeof rec.id !== 'string' || !rec.id.trim()) continue
      if (rec.enabled === false || rec.paused === true || rec.deleted === true || rec.archived === true) {
        continue
      }
      ids.push(rec.id.trim())
    }
    return ids
  } catch {
    return null
  }
}

/**
 * Strictly read-only lookup of enabled automation IDs from the active Orca profile's `profile-state.db`
 * (`profile_state_documents` where `domain = 'automations'`).
 * Returns `{ ok: false, ids: null }` conservatively whenever the DB/table/domain is absent or unreadable.
 */
export async function readEnabledAutomationIds(): Promise<{
  ok: boolean
  ids: string[] | null
}> {
  const dbPath = resolveProfileStateDbPath()
  if (!dbPath) return { ok: false, ids: null }

  const DatabaseSync = await getNodeSqliteCtor()
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profile_state_documents'")
        .all()
      if (tableRows.length === 0) return { ok: false, ids: null }
      const docRows = db
        .prepare("SELECT payload FROM profile_state_documents WHERE domain = 'automations' LIMIT 1")
        .all()
      if (docRows.length === 0) return { ok: false, ids: null }
      const ids = extractEnabledAutomationIdsFromPayload(docRows[0]?.payload)
      if (ids === null) return { ok: false, ids: null }
      return { ok: true, ids }
    } catch {
      // Fall through to python3 read-only sqlite3 fallback.
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect(sys.argv[1], uri=True, timeout=1.5)',
    'has_tbl = con.execute("SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=\'profile_state_documents\'").fetchone()',
    'if not has_tbl:',
    '    print(json.dumps({"ok": False, "ids": None}))',
    '    sys.exit(0)',
    'row = con.execute("SELECT payload FROM profile_state_documents WHERE domain = \'automations\' LIMIT 1").fetchone()',
    'if not row or not isinstance(row[0], str):',
    '    print(json.dumps({"ok": False, "ids": None}))',
    '    sys.exit(0)',
    'try:',
    '    arr = json.loads(row[0])',
    'except Exception:',
    '    print(json.dumps({"ok": False, "ids": None}))',
    '    sys.exit(0)',
    'if not isinstance(arr, list):',
    '    print(json.dumps({"ok": False, "ids": None}))',
    '    sys.exit(0)',
    'ids = []',
    'for item in arr:',
    '    if not isinstance(item, dict): continue',
    '    aid = item.get("id")',
    '    if not isinstance(aid, str) or not aid.strip(): continue',
    '    if item.get("enabled") is False or item.get("paused") is True or item.get("deleted") is True or item.get("archived") is True: continue',
    '    ids.append(aid.strip())',
    'print(json.dumps({"ok": True, "ids": ids}, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile('python3', ['-c', script, uri], { timeout: 2000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout?.trim()) {
        resolve({ ok: false, ids: null })
        return
      }
      try {
        const parsed = JSON.parse(stdout) as { ok?: boolean; ids?: unknown }
        if (parsed.ok && Array.isArray(parsed.ids)) {
          resolve({
            ok: true,
            ids: parsed.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          })
          return
        }
        resolve({ ok: false, ids: null })
      } catch {
        resolve({ ok: false, ids: null })
      }
    })
  })
}

export interface OrchestrationCrossBotSignalsResult {
  ok: boolean
  dockDelegations: RawDockDelegation[]
  pendingBotAsks: RawPendingBotAsk[]
  activeDockWorkers: RawActiveDockWorkerFact[]
  botItemChatStates?: RawBotItemChatState[]
  botItemClosedAtByChatId?: Record<string, number>
}

const TERMINAL_DOCK_WORKER_STATES = new Set([
  'succeeded',
  'failed',
  'stopped',
  'abandoned',
  'cancelled',
  'canceled',
  'done',
  'completed',
  'gone'
])

/**
 * Strictly read-only batch lookup of cross-Bot and worker-dock signals from Orca's native `orchestration.db`:
 * 1. `worker_dock_delegations` (handoff parent/child edges, both incoming & outgoing),
 * 2. `worker_dock_facts` + `worker_terminal_resources` (live running worker dispatches backing Orca's `N 个运行中`), and
 * 3. `open_bot_requests` joined with `bot_requests` / `messages` / `bot_request_outcomes` (unanswered cross-Bot asks).
 * Uses in-process `node:sqlite` (`readOnly: true`, zero subprocesses) with read-only `python3` (`?mode=ro`) fallback.
 * Gracefully degrades to `{ ok: true, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] }` on older Orca versions.
 */
export async function readOrchestrationCrossBotSignals(
  sessionIds: readonly string[]
): Promise<OrchestrationCrossBotSignalsResult> {
  if (sessionIds.length === 0) {
    return { ok: true, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] }
  }
  const dbPath = resolveOrchestrationDbPath()
  if (!dbPath) {
    return { ok: true, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] }
  }
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) {
    return { ok: true, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] }
  }
  const fromHandles = bareIds.map((id) => `orca_session_id:${id}`)

  // Tier 1: Zero-subprocess in-process read-only SQLite (~1ms) when runtime provides `node:sqlite`.
  const DatabaseSync = await getNodeSqliteCtor()
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
      const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
      const tables = new Set(tableRows.map((r) => String(r.name || '')))
      const hasMsg = tables.has('messages')
      const hasBr = tables.has('bot_requests')
      const hasBro = tables.has('bot_request_outcomes')
      const hasObr = tables.has('open_bot_requests')
      const hasRuns = tables.has('runs')
      const hasDockFacts = tables.has('worker_dock_facts')
      const hasWtr = tables.has('worker_terminal_resources')
      const hasDispatchContexts = tables.has('dispatch_contexts')
      const getTableCols = (tbl: string): Set<string> => {
        try {
          return new Set(db!.prepare(`PRAGMA table_info(${tbl})`).all().map((r) => String(r.name || '')))
        } catch {
          return new Set()
        }
      }
      const brCols = hasBr ? getTableCols('bot_requests') : new Set<string>()
      const broCols = hasBro ? getTableCols('bot_request_outcomes') : new Set<string>()
      const runsCols = hasRuns ? getTableCols('runs') : new Set<string>()
      const msgCols = hasMsg ? getTableCols('messages') : new Set<string>()
      const dockFactsCols = hasDockFacts ? getTableCols('worker_dock_facts') : new Set<string>()
      const wtrCols = hasWtr ? getTableCols('worker_terminal_resources') : new Set<string>()
      const dcCols = hasDispatchContexts ? getTableCols('dispatch_contexts') : new Set<string>()
      const hasBrTakenBy = brCols.has('taken_by')
      const hasBrRootKey = brCols.has('root_key')
      const hasBrDepth = brCols.has('depth')
      const hasBrAnswersRequest = brCols.has('answers_request')
      const hasBrCreatedAt = brCols.has('created_at')
      const hasBroEndedAt = broCols.has('ended_at')
      const hasRunsCoord = runsCols.has('coordinator_orca_session_id')
      const hasMsgReplyTo = hasMsg && msgCols.has('reply_to')
      const hasMsgThreadId = hasMsg && msgCols.has('thread_id')
      const hasMsgCreatedAt = hasMsg && msgCols.has('created_at')

      const activeDockWorkers: RawActiveDockWorkerFact[] = []
      const activeDockSourceIds = new Set<string>()
      if (
        hasDockFacts &&
        dockFactsCols.has('dispatch_id') &&
        dockFactsCols.has('source') &&
        dockFactsCols.has('state')
      ) {
        const hasWtrJoin = hasWtr && wtrCols.has('owner_dispatch_id') && wtrCols.has('pane_key')
        const hasDcJoin = hasDispatchContexts && dcCols.has('id')
        const changedCol = dockFactsCols.has('changed_at') ? 'f.changed_at' : '0'
        const dcCreatedExpr = hasDcJoin
          ? dcCols.has('created_at') && dcCols.has('dispatched_at')
            ? 'COALESCE(dc.created_at, dc.dispatched_at)'
            : dcCols.has('created_at')
              ? 'dc.created_at'
              : dcCols.has('dispatched_at')
                ? 'dc.dispatched_at'
                : 'NULL'
          : 'NULL'
        const dcForMsgExpr = hasDcJoin && dcCols.has('for_message_id') ? 'dc.for_message_id' : 'NULL'
        const joins: string[] = []
        if (hasWtrJoin) joins.push('LEFT JOIN worker_terminal_resources wtr ON wtr.owner_dispatch_id = f.dispatch_id')
        if (hasDcJoin) joins.push('LEFT JOIN dispatch_contexts dc ON dc.id = f.dispatch_id')
        const paneExpr = hasWtrJoin ? 'wtr.pane_key' : 'NULL'
        const sql = `SELECT f.dispatch_id AS dispatch_id, f.source AS source, f.state AS state, ${changedCol} AS changed_at, ${paneExpr} AS pane_key, ${dcCreatedExpr} AS dc_created_at, ${dcForMsgExpr} AS for_message_id FROM worker_dock_facts f ${joins.join(' ')} WHERE f.source IS NOT NULL AND f.source != '' AND LOWER(COALESCE(f.state, '')) NOT IN ('succeeded','failed','stopped','abandoned','cancelled','canceled','done','completed','gone') LIMIT 200`
        const seenDispatches = new Set<string>()
        for (const row of db.prepare(sql).all()) {
          const dispatchId = typeof row.dispatch_id === 'string' ? row.dispatch_id.trim() : ''
          const src = bareSessionId(typeof row.source === 'string' ? row.source : '')
          const state = typeof row.state === 'string' ? row.state.trim().toLowerCase() : ''
          if (!dispatchId || !src || !state || TERMINAL_DOCK_WORKER_STATES.has(state)) continue
          if (seenDispatches.has(dispatchId)) continue
          seenDispatches.add(dispatchId)
          const paneKey = typeof row.pane_key === 'string' ? row.pane_key : ''
          const childSessionId = extractSessionIdFromPaneKey(paneKey) || null
          const changedAt = parseSqliteTimestampMs(
            typeof row.changed_at === 'string' || typeof row.changed_at === 'number' ? row.changed_at : null
          )
          const dispatchedAt = parseSqliteTimestampMs(
            typeof row.dc_created_at === 'string' || typeof row.dc_created_at === 'number' ? row.dc_created_at : null
          )
          const forMessageId =
            typeof row.for_message_id === 'string' && row.for_message_id.trim() ? row.for_message_id.trim() : null
          activeDockWorkers.push({
            dispatchId,
            sourceSessionId: src,
            childSessionId,
            state,
            changedAt,
            ...(dispatchedAt > 0 ? { dispatchedAt } : {}),
            ...(forMessageId ? { forMessageId } : {})
          })
          activeDockSourceIds.add(src)
        }
      }

      const dockQueryIds = [...new Set([...bareIds, ...activeDockSourceIds])]
      const dockDelegations: RawDockDelegation[] = []
      const seenDockMessageIds = new Set<string>()
      const seenDockPairs = new Set<string>()
      const CHUNK = 200
      if (tables.has('worker_dock_delegations')) {
        const cols = ['d.source AS source', 'd.target AS target', 'd.last_at AS last_at', 'd.message_id AS message_id']
        const joins: string[] = []
        if (hasMsg) {
          cols.push('m.type AS msg_type', hasMsgCreatedAt ? 'm.created_at AS msg_created_at' : 'NULL AS msg_created_at')
          joins.push('LEFT JOIN messages m ON m.id = d.message_id')
        } else {
          cols.push('NULL AS msg_type', 'NULL AS msg_created_at')
        }
        if (hasMsgReplyTo) {
          const replyMatchPred = hasMsgThreadId
            ? "(r.reply_to = d.message_id OR (r.thread_id = d.message_id AND LOWER(COALESCE(r.from_handle, '')) = 'orca_session_id:' || LOWER(d.target)))"
            : 'r.reply_to = d.message_id'
          const threadAnyPred = hasMsgThreadId
            ? '(r.reply_to = d.message_id OR r.thread_id = d.message_id)'
            : 'r.reply_to = d.message_id'
          cols.push(
            `EXISTS(SELECT 1 FROM messages r WHERE d.message_id != '' AND ${replyMatchPred} AND r.id != d.message_id) AS has_reply`,
            hasMsgCreatedAt
              ? `(SELECT MAX(r.created_at) FROM messages r WHERE d.message_id != '' AND ${replyMatchPred} AND r.id != d.message_id) AS replied_at`
              : 'NULL AS replied_at',
            hasMsgCreatedAt
              ? `(SELECT MAX(r.created_at) FROM messages r WHERE d.message_id != '' AND ${threadAnyPred} AND r.id != d.message_id) AS thread_last_at`
              : 'NULL AS thread_last_at'
          )
        } else {
          cols.push('0 AS has_reply', 'NULL AS replied_at', 'NULL AS thread_last_at')
        }
        if (hasBr) {
          cols.push(
            'br.purpose AS purpose',
            'br.record AS record_json',
            hasBrRootKey ? 'br.root_key AS root_key' : 'NULL AS root_key',
            hasBrDepth ? 'br.depth AS depth' : 'NULL AS depth',
            hasBrAnswersRequest ? 'br.answers_request AS answers_request_col' : 'NULL AS answers_request_col',
            hasBrCreatedAt ? 'br.created_at AS br_created_at' : 'NULL AS br_created_at'
          )
          joins.push('LEFT JOIN bot_requests br ON br.message_id = d.message_id')
        } else {
          cols.push(
            'NULL AS purpose',
            'NULL AS record_json',
            'NULL AS root_key',
            'NULL AS depth',
            'NULL AS answers_request_col',
            'NULL AS br_created_at'
          )
        }
        if (hasBro) {
          cols.push('bro.outcome AS outcome', hasBroEndedAt ? 'bro.ended_at AS ended_at' : 'NULL AS ended_at')
          joins.push('LEFT JOIN bot_request_outcomes bro ON bro.message_id = d.message_id')
        } else {
          cols.push('NULL AS outcome', 'NULL AS ended_at')
        }
        if (hasObr) {
          cols.push('EXISTS(SELECT 1 FROM open_bot_requests obr WHERE obr.message_id = d.message_id) AS is_open')
        } else {
          cols.push('0 AS is_open')
        }
        for (let i = 0; i < dockQueryIds.length; i += CHUNK) {
          const chunk = dockQueryIds.slice(i, i + CHUNK)
          const ph = chunk.map(() => '?').join(',')
          const sql = `SELECT ${cols.join(', ')} FROM worker_dock_delegations d ${joins.join(' ')} WHERE d.target IN (${ph}) OR d.source IN (${ph}) ORDER BY d.last_at DESC LIMIT 200`
          for (const row of db.prepare(sql).all(...chunk, ...chunk)) {
            const src = typeof row.source === 'string' ? row.source : ''
            const tgt = typeof row.target === 'string' ? row.target : ''
            if (!src || !tgt) continue
            const mid = typeof row.message_id === 'string' ? row.message_id : ''
            const pairKey = `${src}\0${tgt}\0${mid}`
            if (seenDockPairs.has(pairKey)) continue
            seenDockPairs.add(pairKey)
            if (mid) seenDockMessageIds.add(mid)
            const lastAtNum = Number(row.last_at || 0)
            const endedAtMs = parseSqliteTimestampMs(
              typeof row.ended_at === 'string' || typeof row.ended_at === 'number' ? row.ended_at : null
            )
            const repliedAtMs = parseSqliteTimestampMs(
              typeof row.replied_at === 'string' || typeof row.replied_at === 'number' ? row.replied_at : null
            )
            const threadLastAtMs = parseSqliteTimestampMs(
              typeof row.thread_last_at === 'string' || typeof row.thread_last_at === 'number'
                ? row.thread_last_at
                : null
            )
            const createdAtMs = parseSqliteTimestampMs(
              typeof row.br_created_at === 'string' || typeof row.br_created_at === 'number'
                ? row.br_created_at
                : typeof row.msg_created_at === 'string' || typeof row.msg_created_at === 'number'
                  ? row.msg_created_at
                  : null
            )
            const answersRequest =
              (typeof row.answers_request_col === 'string' && row.answers_request_col.trim()
                ? row.answers_request_col.trim()
                : null) ?? extractAnswersRequestFromRecord(row.record_json)
            const rootKey = typeof row.root_key === 'string' && row.root_key.trim() ? row.root_key.trim() : null
            const depth = parseOptionalInt(row.depth)
            dockDelegations.push({
              source: src,
              target: tgt,
              lastAt: lastAtNum,
              messageId: mid,
              msgType: typeof row.msg_type === 'string' ? row.msg_type : null,
              purpose: typeof row.purpose === 'string' ? row.purpose : null,
              outcome: typeof row.outcome === 'string' ? row.outcome : null,
              isOpenRequest: Boolean(row.is_open),
              answersRequest,
              endedAt: endedAtMs > 0 ? endedAtMs : null,
              rootKey,
              depth,
              hasReply: Boolean(row.has_reply),
              repliedAt: repliedAtMs > 0 ? repliedAtMs : null,
              threadLastAt: threadLastAtMs > 0 ? threadLastAtMs : null,
              createdAt: createdAtMs > 0 ? createdAtMs : lastAtNum > 0 ? lastAtNum : null
            })
          }
        }
      }

      // Supplement with `bot_requests` JOIN `messages` so cross-Bot `question` delegations (and any non-backfilled
      // `handoff` delegations) that Orca does not mirror into `worker_dock_delegations` still resolve their parent.
      if (hasBr && hasMsg) {
        const cols = [
          'm.from_handle AS from_handle',
          'm.to_handle AS to_handle',
          'br.message_id AS message_id',
          'm.type AS msg_type',
          'br.purpose AS purpose',
          hasBrCreatedAt ? 'br.created_at AS created_at' : 'NULL AS created_at',
          hasMsgCreatedAt ? 'm.created_at AS msg_created_at' : 'NULL AS msg_created_at',
          'br.record AS record_json',
          hasBrRootKey ? 'br.root_key AS root_key' : 'NULL AS root_key',
          hasBrDepth ? 'br.depth AS depth' : 'NULL AS depth',
          hasBrAnswersRequest ? 'br.answers_request AS answers_request_col' : 'NULL AS answers_request_col',
          hasBrTakenBy ? 'br.taken_by AS taken_by' : 'NULL AS taken_by',
          hasRunsCoord ? 'r.coordinator_orca_session_id AS run_coord_sid' : 'NULL AS run_coord_sid',
          hasMsgReplyTo
            ? hasMsgThreadId
              ? "EXISTS(SELECT 1 FROM messages r WHERE br.message_id != '' AND (r.reply_to = br.message_id OR (r.thread_id = br.message_id AND LOWER(COALESCE(r.from_handle, '')) != LOWER(COALESCE(m.from_handle, '')))) AND r.id != br.message_id) AS has_reply"
              : "EXISTS(SELECT 1 FROM messages r WHERE br.message_id != '' AND r.reply_to = br.message_id AND r.id != br.message_id) AS has_reply"
            : '0 AS has_reply',
          hasMsgReplyTo && hasMsgCreatedAt
            ? hasMsgThreadId
              ? "(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != '' AND (r.reply_to = br.message_id OR (r.thread_id = br.message_id AND LOWER(COALESCE(r.from_handle, '')) != LOWER(COALESCE(m.from_handle, '')))) AND r.id != br.message_id) AS replied_at"
              : "(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != '' AND r.reply_to = br.message_id AND r.id != br.message_id) AS replied_at"
            : 'NULL AS replied_at',
          hasMsgReplyTo && hasMsgCreatedAt
            ? hasMsgThreadId
              ? "(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != '' AND (r.reply_to = br.message_id OR r.thread_id = br.message_id) AND r.id != br.message_id) AS thread_last_at"
              : "(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != '' AND r.reply_to = br.message_id AND r.id != br.message_id) AS thread_last_at"
            : 'NULL AS thread_last_at'
        ]
        const joins = ['JOIN messages m ON m.id = br.message_id']
        if (hasRunsCoord) {
          joins.push("LEFT JOIN runs r ON m.to_handle = 'run:' || r.id")
        }
        if (hasBro) {
          cols.push('bro.outcome AS outcome', hasBroEndedAt ? 'bro.ended_at AS ended_at' : 'NULL AS ended_at')
          joins.push('LEFT JOIN bot_request_outcomes bro ON bro.message_id = br.message_id')
        } else {
          cols.push('NULL AS outcome', 'NULL AS ended_at')
        }
        if (hasObr) {
          cols.push('EXISTS(SELECT 1 FROM open_bot_requests obr WHERE obr.message_id = br.message_id) AS is_open')
        } else {
          cols.push('0 AS is_open')
        }
        const BR_CHUNK = 200
        for (let i = 0; i < dockQueryIds.length; i += BR_CHUNK) {
          const chunk = dockQueryIds.slice(i, i + BR_CHUNK)
          const ph = chunk.map(() => '?').join(',')
          const toHandles = chunk.map((id) => `orca_session_id:${id}`)
          const predicates = [`m.to_handle IN (${ph})`]
          const params: unknown[] = [...toHandles]
          if (hasBrTakenBy) {
            predicates.push(`br.taken_by IN (${ph})`)
            params.push(...chunk.map((id) => `session:${id}`))
          }
          if (hasRunsCoord) {
            predicates.push(`r.coordinator_orca_session_id IN (${ph})`)
            params.push(...chunk)
          }
          const orderCol = hasBrCreatedAt ? 'br.created_at' : hasMsgCreatedAt ? 'm.created_at' : 'br.rowid'
          const sql = `SELECT ${cols.join(', ')} FROM bot_requests br ${joins.join(' ')} WHERE br.purpose IN ('handoff', 'question') AND m.from_handle LIKE 'orca_session_id:%' AND (${predicates.join(' OR ')}) ORDER BY ${orderCol} DESC LIMIT 200`
          for (const row of db.prepare(sql).all(...params)) {
            const mid = typeof row.message_id === 'string' ? row.message_id : ''
            if (mid && seenDockMessageIds.has(mid)) continue
            const src = extractSessionIdFromPrefixedHandle(row.from_handle, 'orca_session_id:')
            const tgt = resolveBotRequestTargetSessionId(row.taken_by, row.to_handle, row.run_coord_sid)
            if (!src || !tgt || src === tgt) continue
            if (mid) seenDockMessageIds.add(mid)
            const lastAtMs = parseSqliteTimestampMs(
              typeof row.created_at === 'string' || typeof row.created_at === 'number'
                ? row.created_at
                : typeof row.msg_created_at === 'string' || typeof row.msg_created_at === 'number'
                  ? row.msg_created_at
                  : null
            )
            const endedAtMs = parseSqliteTimestampMs(
              typeof row.ended_at === 'string' || typeof row.ended_at === 'number' ? row.ended_at : null
            )
            const repliedAtMs = parseSqliteTimestampMs(
              typeof row.replied_at === 'string' || typeof row.replied_at === 'number' ? row.replied_at : null
            )
            const threadLastAtMs = parseSqliteTimestampMs(
              typeof row.thread_last_at === 'string' || typeof row.thread_last_at === 'number'
                ? row.thread_last_at
                : null
            )
            const answersRequest =
              (typeof row.answers_request_col === 'string' && row.answers_request_col.trim()
                ? row.answers_request_col.trim()
                : null) ?? extractAnswersRequestFromRecord(row.record_json)
            const rootKey = typeof row.root_key === 'string' && row.root_key.trim() ? row.root_key.trim() : null
            const depth = parseOptionalInt(row.depth)
            dockDelegations.push({
              source: src,
              target: tgt,
              lastAt: lastAtMs,
              messageId: mid,
              msgType: typeof row.msg_type === 'string' ? row.msg_type : null,
              purpose: typeof row.purpose === 'string' ? row.purpose : null,
              outcome: typeof row.outcome === 'string' ? row.outcome : null,
              isOpenRequest: Boolean(row.is_open),
              answersRequest,
              endedAt: endedAtMs > 0 ? endedAtMs : null,
              rootKey,
              depth,
              hasReply: Boolean(row.has_reply),
              repliedAt: repliedAtMs > 0 ? repliedAtMs : null,
              threadLastAt: threadLastAtMs > 0 ? threadLastAtMs : null,
              createdAt: lastAtMs > 0 ? lastAtMs : null
            })
          }
        }
      }

      const pendingBotAsks: RawPendingBotAsk[] = []
      if (hasObr) {
        const cols = ['obr.from_handle AS from_handle', 'obr.message_id AS message_id']
        const joins: string[] = []
        if (hasBr) {
          cols.push(
            'br.from_bot_id AS from_bot_id',
            'br.to_bot_id AS to_bot_id',
            'br.purpose AS purpose',
            'br.created_at AS created_at',
            'br.record AS record_json',
            `EXISTS(SELECT 1 FROM bot_requests br2 WHERE br2.record LIKE '%"answersRequest":"' || obr.message_id || '"%') AS has_answering_request`
          )
          joins.push('LEFT JOIN bot_requests br ON br.message_id = obr.message_id')
        } else {
          cols.push(
            'NULL AS from_bot_id',
            'NULL AS to_bot_id',
            'NULL AS purpose',
            'NULL AS created_at',
            'NULL AS record_json',
            '0 AS has_answering_request'
          )
        }
        if (hasMsg) {
          cols.push(
            'm.to_handle AS to_handle',
            'm.type AS msg_type',
            'm.read AS msg_read',
            'm.created_at AS msg_created_at',
            'EXISTS(SELECT 1 FROM messages r WHERE (r.reply_to = obr.message_id OR r.thread_id = obr.message_id) AND r.id != obr.message_id) AS has_reply_msg'
          )
          joins.push('LEFT JOIN messages m ON m.id = obr.message_id')
        } else {
          cols.push(
            'NULL AS to_handle',
            'NULL AS msg_type',
            'NULL AS msg_read',
            'NULL AS msg_created_at',
            '0 AS has_reply_msg'
          )
        }
        if (hasBro) {
          cols.push('bro.outcome AS outcome')
          joins.push('LEFT JOIN bot_request_outcomes bro ON bro.message_id = obr.message_id')
        } else {
          cols.push('NULL AS outcome')
        }
        for (let i = 0; i < fromHandles.length; i += CHUNK) {
          const chunk = fromHandles.slice(i, i + CHUNK)
          const ph = chunk.map(() => '?').join(',')
          const sql = `SELECT ${cols.join(', ')} FROM open_bot_requests obr ${joins.join(' ')} WHERE obr.from_handle IN (${ph}) LIMIT 200`
          for (const row of db.prepare(sql).all(...chunk)) {
            const fromHandle = typeof row.from_handle === 'string' ? row.from_handle : ''
            const messageId = typeof row.message_id === 'string' ? row.message_id : ''
            if (!fromHandle || !messageId) continue
            pendingBotAsks.push({
              fromHandle,
              messageId,
              fromBotId: typeof row.from_bot_id === 'string' ? row.from_bot_id : null,
              toBotId: typeof row.to_bot_id === 'string' ? row.to_bot_id : null,
              purpose: typeof row.purpose === 'string' ? row.purpose : null,
              msgType: typeof row.msg_type === 'string' ? row.msg_type : null,
              toHandle: typeof row.to_handle === 'string' ? row.to_handle : null,
              createdAt:
                typeof row.created_at === 'string' || typeof row.created_at === 'number'
                  ? row.created_at
                  : typeof row.msg_created_at === 'string' || typeof row.msg_created_at === 'number'
                    ? row.msg_created_at
                    : null,
              outcome: typeof row.outcome === 'string' ? row.outcome : null,
              read: typeof row.msg_read === 'number' || typeof row.msg_read === 'boolean' ? row.msg_read : null,
              answersRequest: extractAnswersRequestFromRecord(row.record_json),
              hasReplyMessage: Boolean(row.has_reply_msg),
              hasAnsweringRequest: Boolean(row.has_answering_request)
            })
          }
        }
      }
      return { ok: true, dockDelegations, pendingBotAsks, activeDockWorkers }
    } catch {
      // Fall through to python3 read-only sqlite3 fallback.
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  // Tier 2: Read-only python3 sqlite3 (~30ms) when in-process `node:sqlite` is unavailable.
  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import datetime, json, sqlite3, sys',
    'uri = sys.argv[1]',
    'ids = json.loads(sys.argv[2])',
    'handles = [f"orca_session_id:{i}" for i in ids]',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type=\'table\'")}',
    'has_msg = "messages" in tables',
    'has_br = "bot_requests" in tables',
    'has_bro = "bot_request_outcomes" in tables',
    'has_obr = "open_bot_requests" in tables',
    'has_runs = "runs" in tables',
    'has_dock_facts = "worker_dock_facts" in tables',
    'has_wtr = "worker_terminal_resources" in tables',
    'has_dc = "dispatch_contexts" in tables',
    'def get_cols(tbl):',
    '    try:',
    '        return {r[1] for r in con.execute(f"PRAGMA table_info({tbl})")}',
    '    except Exception:',
    '        return set()',
    'def parse_ts_ms(v):',
    '    if isinstance(v, (int, float)) and v > 0:',
    '        return int(v * 1000) if v < 1e12 else int(v)',
    '    if not isinstance(v, str) or not v.strip():',
    '        return 0',
    '    s = v.strip()',
    '    try:',
    '        if "T" not in s and " " in s and not s.endswith("Z"):',
    '            s = s.replace(" ", "T") + "+00:00"',
    '        elif s.endswith("Z"):',
    '            s = s[:-1] + "+00:00"',
    '        return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)',
    '    except Exception:',
    '        return 0',
    'def parse_ans(rec):',
    '    if not rec:',
    '        return None',
    '    try:',
    '        obj = json.loads(rec)',
    '        if isinstance(obj, dict) and isinstance(obj.get("answersRequest"), str) and obj.get("answersRequest").strip():',
    '            return obj.get("answersRequest").strip()',
    '    except Exception:',
    '        pass',
    '    return None',
    'br_cols = get_cols("bot_requests") if has_br else set()',
    'bro_cols = get_cols("bot_request_outcomes") if has_bro else set()',
    'runs_cols = get_cols("runs") if has_runs else set()',
    'msg_cols = get_cols("messages") if has_msg else set()',
    'df_cols = get_cols("worker_dock_facts") if has_dock_facts else set()',
    'wtr_cols = get_cols("worker_terminal_resources") if has_wtr else set()',
    'dc_cols = get_cols("dispatch_contexts") if has_dc else set()',
    'has_br_taken = "taken_by" in br_cols',
    'has_br_rk = "root_key" in br_cols',
    'has_br_depth = "depth" in br_cols',
    'has_br_ans = "answers_request" in br_cols',
    'has_br_cat = "created_at" in br_cols',
    'has_bro_ended = "ended_at" in bro_cols',
    'has_runs_coord = "coordinator_orca_session_id" in runs_cols',
    'has_msg_reply_to = has_msg and ("reply_to" in msg_cols)',
    'has_msg_thread_id = has_msg and ("thread_id" in msg_cols)',
    'has_msg_cat = has_msg and ("created_at" in msg_cols)',
    'dock = []',
    'seen_dock_mids = set()',
    'seen_dock_pairs = set()',
    'asks = []',
    'active_workers = []',
    'active_worker_sources = set()',
    'if has_dock_facts and {"dispatch_id", "source", "state"}.issubset(df_cols):',
    '    has_wtr_join = has_wtr and {"owner_dispatch_id", "pane_key"}.issubset(wtr_cols)',
    '    has_dc_join = has_dc and ("id" in dc_cols)',
    '    ch_col = "f.changed_at" if "changed_at" in df_cols else "0"',
    '    dc_cat_col = ("COALESCE(dc.created_at, dc.dispatched_at)" if {"created_at", "dispatched_at"}.issubset(dc_cols) else ("dc.created_at" if "created_at" in dc_cols else ("dc.dispatched_at" if "dispatched_at" in dc_cols else "NULL"))) if has_dc_join else "NULL"',
    '    dc_fmid_col = "dc.for_message_id" if (has_dc_join and "for_message_id" in dc_cols) else "NULL"',
    '    joins = []',
    '    if has_wtr_join:',
    '        joins.append("LEFT JOIN worker_terminal_resources wtr ON wtr.owner_dispatch_id = f.dispatch_id")',
    '    if has_dc_join:',
    '        joins.append("LEFT JOIN dispatch_contexts dc ON dc.id = f.dispatch_id")',
    '    pane_col = "wtr.pane_key" if has_wtr_join else "NULL"',
    '    sql = f"SELECT f.dispatch_id, f.source, f.state, {ch_col}, {pane_col}, {dc_cat_col}, {dc_fmid_col} FROM worker_dock_facts f {\' \'.join(joins)} WHERE f.source IS NOT NULL AND f.source != \'\' AND LOWER(COALESCE(f.state, \'\')) NOT IN (\'succeeded\',\'failed\',\'stopped\',\'abandoned\',\'cancelled\',\'canceled\',\'done\',\'completed\',\'gone\') LIMIT 200"',
    '    seen_disp = set()',
    '    for did, src, st, cat, pk, dc_cat, fmid in con.execute(sql):',
    '        did_s = (did or "").strip() if isinstance(did, str) else ""',
    '        src_s = (src or "").strip().lower() if isinstance(src, str) else ""',
    '        st_s = (st or "").strip().lower() if isinstance(st, str) else ""',
    '        if not did_s or not src_s or not st_s or did_s in seen_disp:',
    '            continue',
    '        seen_disp.add(did_s)',
    '        child_s = None',
    '        if isinstance(pk, str) and pk.lower().startswith("structured-agent-session-"):',
    '            rest = pk[len("structured-agent-session-"):]',
    '            child_s = rest.split(":", 1)[0].strip().lower() or None',
    '        disp_ms = parse_ts_ms(dc_cat)',
    '        fmid_s = fmid.strip() if isinstance(fmid, str) and fmid.strip() else None',
    '        item = {"dispatchId": did_s, "sourceSessionId": src_s, "childSessionId": child_s, "state": st_s, "changedAt": parse_ts_ms(cat)}',
    '        if disp_ms > 0:',
    '            item["dispatchedAt"] = disp_ms',
    '        if fmid_s:',
    '            item["forMessageId"] = fmid_s',
    '        active_workers.append(item)',
    '        active_worker_sources.add(src_s)',
    'dock_query_ids = list(dict.fromkeys(list(ids) + list(active_worker_sources)))',
    'CHUNK = 200',
    'if "worker_dock_delegations" in tables:',
    '    cols = ["d.source", "d.target", "d.last_at", "d.message_id"]',
    '    joins = []',
    '    if has_msg:',
    '        cols.extend(["m.type", "m.created_at" if has_msg_cat else "NULL"])',
    '        joins.append("LEFT JOIN messages m ON m.id = d.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL"])',
    '    if has_msg_reply_to:',
    '        rep_pred = "(r.reply_to = d.message_id OR (r.thread_id = d.message_id AND LOWER(COALESCE(r.from_handle, \'\')) = \'orca_session_id:\' || LOWER(d.target)))" if has_msg_thread_id else "r.reply_to = d.message_id"',
    '        thr_pred = "(r.reply_to = d.message_id OR r.thread_id = d.message_id)" if has_msg_thread_id else "r.reply_to = d.message_id"',
    '        cols.extend([f"EXISTS(SELECT 1 FROM messages r WHERE d.message_id != \'\' AND {rep_pred} AND r.id != d.message_id)", f"(SELECT MAX(r.created_at) FROM messages r WHERE d.message_id != \'\' AND {rep_pred} AND r.id != d.message_id)" if has_msg_cat else "NULL", f"(SELECT MAX(r.created_at) FROM messages r WHERE d.message_id != \'\' AND {thr_pred} AND r.id != d.message_id)" if has_msg_cat else "NULL"])',
    '    else:',
    '        cols.extend(["0", "NULL", "NULL"])',
    '    if has_br:',
    '        cols.extend(["br.purpose", "br.record", "br.root_key" if has_br_rk else "NULL", "br.depth" if has_br_depth else "NULL", "br.answers_request" if has_br_ans else "NULL", "br.created_at" if has_br_cat else "NULL"])',
    '        joins.append("LEFT JOIN bot_requests br ON br.message_id = d.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL", "NULL", "NULL", "NULL", "NULL"])',
    '    if has_bro:',
    '        cols.extend(["bro.outcome", "bro.ended_at" if has_bro_ended else "NULL"])',
    '        joins.append("LEFT JOIN bot_request_outcomes bro ON bro.message_id = d.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL"])',
    '    if has_obr:',
    '        cols.append("EXISTS(SELECT 1 FROM open_bot_requests obr WHERE obr.message_id = d.message_id)")',
    '    else:',
    '        cols.append("0")',
    '    for i in range(0, len(dock_query_ids), CHUNK):',
    '        chunk = dock_query_ids[i:i+CHUNK]',
    '        ph = ",".join("?" for _ in chunk)',
    '        sql = f"SELECT {\', \'.join(cols)} FROM worker_dock_delegations d {\' \'.join(joins)} WHERE d.target IN ({ph}) OR d.source IN ({ph}) ORDER BY d.last_at DESC LIMIT 200"',
    '        for src, tgt, last_at, mid, mtype, mcat, has_rep, rep_at, thr_at, purp, rec, rk, depth, ans_col, bcat, outcome, ended_at, is_open in con.execute(sql, chunk + chunk):',
    '            if src and tgt:',
    '                pair_k = (src, tgt, mid or "")',
    '                if pair_k in seen_dock_pairs:',
    '                    continue',
    '                seen_dock_pairs.add(pair_k)',
    '                if mid:',
    '                    seen_dock_mids.add(mid)',
    '                last_ms = int(last_at or 0)',
    '                end_ms = parse_ts_ms(ended_at)',
    '                rep_ms = parse_ts_ms(rep_at)',
    '                thr_ms = parse_ts_ms(thr_at)',
    '                cat_ms = parse_ts_ms(bcat or mcat)',
    '                ans_req = (ans_col.strip() if isinstance(ans_col, str) and ans_col.strip() else None) or parse_ans(rec)',
    '                rk_val = rk.strip() if isinstance(rk, str) and rk.strip() else None',
    '                depth_val = int(depth) if isinstance(depth, (int, float)) else (int(depth.strip()) if isinstance(depth, str) and depth.strip().lstrip("-").isdigit() else None)',
    '                dock.append({"source": src, "target": tgt, "lastAt": last_ms, "messageId": mid or "", "msgType": mtype, "purpose": purp, "outcome": outcome, "isOpenRequest": bool(is_open), "answersRequest": ans_req, "endedAt": end_ms if end_ms > 0 else None, "rootKey": rk_val, "depth": depth_val, "hasReply": bool(has_rep), "repliedAt": rep_ms if rep_ms > 0 else None, "threadLastAt": thr_ms if thr_ms > 0 else None, "createdAt": cat_ms if cat_ms > 0 else (last_ms if last_ms > 0 else None)})',
    'if has_br and has_msg:',
    '    br_rep_pred = "(r.reply_to = br.message_id OR (r.thread_id = br.message_id AND LOWER(COALESCE(r.from_handle, \'\')) != LOWER(COALESCE(m.from_handle, \'\'))))" if has_msg_thread_id else "r.reply_to = br.message_id"',
    '    br_thr_pred = "(r.reply_to = br.message_id OR r.thread_id = br.message_id)" if has_msg_thread_id else "r.reply_to = br.message_id"',
    '    cols = ["m.from_handle", "m.to_handle", "br.message_id", "m.type", "br.purpose", "br.created_at" if has_br_cat else "NULL", "m.created_at" if has_msg_cat else "NULL", "br.record", "br.root_key" if has_br_rk else "NULL", "br.depth" if has_br_depth else "NULL", "br.answers_request" if has_br_ans else "NULL", "br.taken_by" if has_br_taken else "NULL", "r.coordinator_orca_session_id" if has_runs_coord else "NULL", f"EXISTS(SELECT 1 FROM messages r WHERE br.message_id != \'\' AND {br_rep_pred} AND r.id != br.message_id)" if has_msg_reply_to else "0", f"(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != \'\' AND {br_rep_pred} AND r.id != br.message_id)" if (has_msg_reply_to and has_msg_cat) else "NULL", f"(SELECT MAX(r.created_at) FROM messages r WHERE br.message_id != \'\' AND {br_thr_pred} AND r.id != br.message_id)" if (has_msg_reply_to and has_msg_cat) else "NULL"]',
    '    joins = ["JOIN messages m ON m.id = br.message_id"]',
    '    if has_runs_coord:',
    '        joins.append("LEFT JOIN runs r ON m.to_handle = \'run:\' || r.id")',
    '    if has_bro:',
    '        cols.extend(["bro.outcome", "bro.ended_at" if has_bro_ended else "NULL"])',
    '        joins.append("LEFT JOIN bot_request_outcomes bro ON bro.message_id = br.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL"])',
    '    if has_obr:',
    '        cols.append("EXISTS(SELECT 1 FROM open_bot_requests obr WHERE obr.message_id = br.message_id)")',
    '    else:',
    '        cols.append("0")',
    '    BR_CHUNK = 200',
    '    order_col = "br.created_at" if has_br_cat else ("m.created_at" if has_msg_cat else "br.rowid")',
    '    for i in range(0, len(dock_query_ids), BR_CHUNK):',
    '        chunk = dock_query_ids[i:i+BR_CHUNK]',
    '        ph = ",".join("?" for _ in chunk)',
    '        preds = [f"m.to_handle IN ({ph})"]',
    '        params = [f"orca_session_id:{x}" for x in chunk]',
    '        if has_br_taken:',
    '            preds.append(f"br.taken_by IN ({ph})")',
    '            params.extend([f"session:{x}" for x in chunk])',
    '        if has_runs_coord:',
    '            preds.append(f"r.coordinator_orca_session_id IN ({ph})")',
    '            params.extend(chunk)',
    '        sql = f"SELECT {\', \'.join(cols)} FROM bot_requests br {\' \'.join(joins)} WHERE br.purpose IN (\'handoff\', \'question\') AND m.from_handle LIKE \'orca_session_id:%\' AND ({\' OR \'.join(preds)}) ORDER BY {order_col} DESC LIMIT 200"',
    '        for fh, toh, mid, mtype, purp, bcat, mcat, rec, rk, depth, ans_col, taken, rcoord, has_rep, rep_at, thr_at, outcome, ended_at, is_open in con.execute(sql, params):',
    '            if mid and mid in seen_dock_mids:',
    '                continue',
    '            if not isinstance(fh, str) or not fh.lower().startswith("orca_session_id:"):',
    '                continue',
    '            src = fh[len("orca_session_id:"):].strip().lower()',
    '            tgt = ""',
    '            if isinstance(taken, str) and taken.lower().startswith("session:"):',
    '                tgt = taken[len("session:"):].strip().lower()',
    '            elif isinstance(toh, str) and toh.lower().startswith("orca_session_id:"):',
    '                tgt = toh[len("orca_session_id:"):].strip().lower()',
    '            elif isinstance(rcoord, str) and rcoord.strip():',
    '                tgt = rcoord.strip().lower()',
    '            if not src or not tgt or src == tgt:',
    '                continue',
    '            if mid:',
    '                seen_dock_mids.add(mid)',
    '            last_ms = parse_ts_ms(bcat or mcat)',
    '            end_ms = parse_ts_ms(ended_at)',
    '            rep_ms = parse_ts_ms(rep_at)',
    '            thr_ms = parse_ts_ms(thr_at)',
    '            ans_req = (ans_col.strip() if isinstance(ans_col, str) and ans_col.strip() else None) or parse_ans(rec)',
    '            rk_val = rk.strip() if isinstance(rk, str) and rk.strip() else None',
    '            depth_val = int(depth) if isinstance(depth, (int, float)) else (int(depth.strip()) if isinstance(depth, str) and depth.strip().lstrip("-").isdigit() else None)',
    '            dock.append({"source": src, "target": tgt, "lastAt": last_ms, "messageId": mid or "", "msgType": mtype, "purpose": purp, "outcome": outcome, "isOpenRequest": bool(is_open), "answersRequest": ans_req, "endedAt": end_ms if end_ms > 0 else None, "rootKey": rk_val, "depth": depth_val, "hasReply": bool(has_rep), "repliedAt": rep_ms if rep_ms > 0 else None, "threadLastAt": thr_ms if thr_ms > 0 else None, "createdAt": last_ms if last_ms > 0 else None})',
    'if has_obr:',
    '    cols = ["obr.from_handle", "obr.message_id"]',
    '    joins = []',
    '    if has_br:',
    '        cols.extend(["br.from_bot_id", "br.to_bot_id", "br.purpose", "br.created_at", "br.record", "EXISTS(SELECT 1 FROM bot_requests br2 WHERE br2.record LIKE \'%\\"answersRequest\\":\\"\' || obr.message_id || \'\\"%\')"])',
    '        joins.append("LEFT JOIN bot_requests br ON br.message_id = obr.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL", "NULL", "NULL", "NULL", "0"])',
    '    if has_msg:',
    '        cols.extend(["m.to_handle", "m.type", "m.read", "m.created_at", "EXISTS(SELECT 1 FROM messages r WHERE (r.reply_to = obr.message_id OR r.thread_id = obr.message_id) AND r.id != obr.message_id)"])',
    '        joins.append("LEFT JOIN messages m ON m.id = obr.message_id")',
    '    else:',
    '        cols.extend(["NULL", "NULL", "NULL", "NULL", "0"])',
    '    if has_bro:',
    '        cols.append("bro.outcome")',
    '        joins.append("LEFT JOIN bot_request_outcomes bro ON bro.message_id = obr.message_id")',
    '    else:',
    '        cols.append("NULL")',
    '    for i in range(0, len(handles), CHUNK):',
    '        chunk = handles[i:i+CHUNK]',
    '        ph = ",".join("?" for _ in chunk)',
    '        sql = f"SELECT {\', \'.join(cols)} FROM open_bot_requests obr {\' \'.join(joins)} WHERE obr.from_handle IN ({ph}) LIMIT 200"',
    '        for fh, mid, fbot, tbot, purp, cat, rec, has_ans, toh, mtype, mread, mcat, has_rep, outcome in con.execute(sql, chunk):',
    '            if not fh or not mid:',
    '                continue',
    '            ans_req = None',
    '            if rec:',
    '                try:',
    '                    parsed_rec = json.loads(rec)',
    '                    if isinstance(parsed_rec, dict) and isinstance(parsed_rec.get("answersRequest"), str):',
    '                        ans_req = parsed_rec.get("answersRequest")',
    '                except Exception:',
    '                    pass',
    '            asks.append({"fromHandle": fh, "messageId": mid, "fromBotId": fbot, "toBotId": tbot, "purpose": purp, "msgType": mtype, "toHandle": toh, "createdAt": cat or mcat, "outcome": outcome, "read": mread, "answersRequest": ans_req, "hasReplyMessage": bool(has_rep), "hasAnsweringRequest": bool(has_ans)})',
    'print(json.dumps({"dockDelegations": dock, "pendingBotAsks": asks, "activeDockWorkers": active_workers}, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve({ ok: false, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] })
          return
        }
        try {
          const parsed = JSON.parse(stdout) as {
            dockDelegations?: RawDockDelegation[]
            pendingBotAsks?: RawPendingBotAsk[]
            activeDockWorkers?: RawActiveDockWorkerFact[]
          } | null
          if (!parsed || !Array.isArray(parsed.dockDelegations) || !Array.isArray(parsed.pendingBotAsks)) {
            resolve({ ok: false, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] })
            return
          }
          resolve({
            ok: true,
            dockDelegations: parsed.dockDelegations,
            pendingBotAsks: parsed.pendingBotAsks,
            activeDockWorkers: Array.isArray(parsed.activeDockWorkers) ? parsed.activeDockWorkers : []
          })
        } catch {
          resolve({ ok: false, dockDelegations: [], pendingBotAsks: [], activeDockWorkers: [] })
        }
      }
    )
  })
}

/**
 * Strictly read-only batch lookup of open `working` / `waiting` / `needs_you` Orca Bot items
 * plus latest closed (`status = 'done'`) item timestamps per `chat_id` from `bot-items.sqlite`.
 * Single connection across all open/recent items (zero N+1 per-session CLI spawns); uses `node:sqlite`
 * with `python3` fallback. Gracefully degrades when `bot-items.sqlite` or `items` table is absent.
 */
export async function readBotItemChatStates(): Promise<{
  ok: boolean
  rows: RawBotItemChatState[]
  latestClosedAtByChatId?: Record<string, number>
  enabledAutomationIds?: string[] | null
}> {
  const dbPath = resolveBotItemsDbPath()
  const enabledAutomationsPromise = readEnabledAutomationIds().catch(() => ({
    ok: false,
    ids: null as string[] | null
  }))
  if (!dbPath) {
    const autos = await enabledAutomationsPromise
    return {
      ok: true,
      rows: [],
      latestClosedAtByChatId: {},
      enabledAutomationIds: autos.ok ? autos.ids : null
    }
  }

  // Tier 1: Zero-subprocess in-process read-only SQLite (~0.5ms) when runtime provides `node:sqlite`.
  const DatabaseSync = await getNodeSqliteCtor()
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
      const tableNames = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => String(r.name || ''))
      )
      if (!tableNames.has('items')) {
        const autos = await enabledAutomationsPromise
        return {
          ok: true,
          rows: [],
          latestClosedAtByChatId: {},
          enabledAutomationIds: autos.ok ? autos.ids : null
        }
      }
      const itemCols = new Set(
        db
          .prepare('PRAGMA table_info(items)')
          .all()
          .map((r) => String(r.name || ''))
      )
      const rawRows = db
        .prepare(
          `SELECT uid, number, owner_bot_id, chat_id, status, title, updated_at, last_activity_at
           FROM items
           WHERE status IN ('working', 'waiting', 'needs_you')
           LIMIT 500`
        )
        .all()
      const linkTable = tableNames.has('active_item_links')
        ? 'active_item_links'
        : tableNames.has('item_links')
          ? 'item_links'
          : null
      const linksByUid = new Map<
        string,
        { automations: Set<string>; dispatches: Set<string>; prs: Set<string> }
      >()
      if (linkTable && rawRows.length > 0) {
        const openUids = new Set(
          rawRows.map((r) => (typeof r.uid === 'string' ? r.uid : '')).filter(Boolean)
        )
        const linkRows = db.prepare(`SELECT item_uid, kind, ref FROM ${linkTable} LIMIT 2000`).all()
        for (const lr of linkRows) {
          const itemUid = typeof lr.item_uid === 'string' ? lr.item_uid : ''
          const kind = typeof lr.kind === 'string' ? lr.kind.trim().toLowerCase() : ''
          const ref = typeof lr.ref === 'string' ? lr.ref.trim() : ''
          if (!itemUid || !openUids.has(itemUid) || !kind || !ref) continue
          let bucket = linksByUid.get(itemUid)
          if (!bucket) {
            bucket = { automations: new Set(), dispatches: new Set(), prs: new Set() }
            linksByUid.set(itemUid, bucket)
          }
          if (kind === 'automation') bucket.automations.add(ref)
          else if (kind === 'dispatch') bucket.dispatches.add(ref)
          else if (kind === 'pr') bucket.prs.add(ref)
        }
      }
      const rows: RawBotItemChatState[] = []
      for (const r of rawRows) {
        const uid = typeof r.uid === 'string' ? r.uid : ''
        const chatId = typeof r.chat_id === 'string' ? r.chat_id : ''
        const status = typeof r.status === 'string' ? r.status : ''
        if (!chatId || !status) continue
        const links = uid ? linksByUid.get(uid) : undefined
        rows.push({
          uid,
          number: Number(r.number || 0),
          ownerBotId: typeof r.owner_bot_id === 'string' ? r.owner_bot_id : null,
          chatId,
          status,
          title: typeof r.title === 'string' ? r.title : null,
          updatedAt: typeof r.updated_at === 'number' && Number.isFinite(r.updated_at) ? r.updated_at : null,
          lastActivityAt:
            typeof r.last_activity_at === 'number' && Number.isFinite(r.last_activity_at) ? r.last_activity_at : null,
          ...(links && links.automations.size > 0 ? { activeAutomationIds: [...links.automations] } : {}),
          ...(links && links.dispatches.size > 0 ? { activeDispatchRefs: [...links.dispatches] } : {}),
          ...(links && links.prs.size > 0 ? { activePrRefs: [...links.prs] } : {})
        })
      }
      const latestClosedAtByChatId: Record<string, number> = {}
      const closedExpr = itemCols.has('closed_at') ? 'COALESCE(closed_at, updated_at)' : 'updated_at'
      const closedRows = db
        .prepare(
          `SELECT chat_id, MAX(${closedExpr}) AS closed_at
           FROM items
           WHERE status = 'done' AND chat_id IS NOT NULL AND chat_id != ''
           GROUP BY chat_id
           ORDER BY closed_at DESC
           LIMIT 300`
        )
        .all()
      for (const r of closedRows) {
        const cid = bareSessionId(typeof r.chat_id === 'string' ? r.chat_id : '')
        const ts = parseSqliteTimestampMs(
          typeof r.closed_at === 'number' || typeof r.closed_at === 'string' ? r.closed_at : null
        )
        if (cid && ts > 0) {
          latestClosedAtByChatId[cid] = Math.max(latestClosedAtByChatId[cid] ?? 0, ts)
        }
      }
      const autos = await enabledAutomationsPromise
      return {
        ok: true,
        rows,
        latestClosedAtByChatId,
        enabledAutomationIds: autos.ok ? autos.ids : null
      }
    } catch {
      // Fall through to python3 read-only sqlite3 fallback.
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  // Tier 2: Read-only python3 sqlite3 fallback.
  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect(sys.argv[1], uri=True, timeout=1.5)',
    'tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type=\'table\'")}',
    'if "items" not in tables:',
    '    print(json.dumps({"rows": [], "latestClosedAtByChatId": {}}))',
    '    sys.exit(0)',
    'cols = {r[1] for r in con.execute("PRAGMA table_info(items)")}',
    'raw_rows = list(con.execute("SELECT uid, number, owner_bot_id, chat_id, status, title, updated_at, last_activity_at FROM items WHERE status IN (\'working\', \'waiting\', \'needs_you\') LIMIT 500"))',
    'open_uids = {r[0] for r in raw_rows if isinstance(r[0], str) and r[0]}',
    'links_by_uid = {}',
    'link_tbl = "active_item_links" if "active_item_links" in tables else ("item_links" if "item_links" in tables else None)',
    'if link_tbl and open_uids:',
    '    for iuid, kind, ref in con.execute(f"SELECT item_uid, kind, ref FROM {link_tbl} LIMIT 2000"):',
    '        if iuid not in open_uids or not isinstance(kind, str) or not isinstance(ref, str): continue',
    '        k = kind.strip().lower()',
    '        v = ref.strip()',
    '        if not k or not v: continue',
    '        b = links_by_uid.setdefault(iuid, {"a": [], "d": [], "p": []})',
    '        if k == "automation" and v not in b["a"]: b["a"].append(v)',
    '        elif k == "dispatch" and v not in b["d"]: b["d"].append(v)',
    '        elif k == "pr" and v not in b["p"]: b["p"].append(v)',
    'out = []',
    'for uid, num, bot_id, cid, st, title, uat, lat in raw_rows:',
    '    if cid and st:',
    '        rec = {"uid": uid or "", "number": int(num or 0), "ownerBotId": bot_id, "chatId": cid, "status": st, "title": title, "updatedAt": int(uat) if uat is not None else None, "lastActivityAt": int(lat) if lat is not None else None}',
    '        b = links_by_uid.get(uid)',
    '        if b:',
    '            if b["a"]: rec["activeAutomationIds"] = b["a"]',
    '            if b["d"]: rec["activeDispatchRefs"] = b["d"]',
    '            if b["p"]: rec["activePrRefs"] = b["p"]',
    '        out.append(rec)',
    'closed_expr = "COALESCE(closed_at, updated_at)" if "closed_at" in cols else "updated_at"',
    'closed_map = {}',
    'for cid, cat in con.execute(f"SELECT chat_id, MAX({closed_expr}) AS closed_at FROM items WHERE status = \'done\' AND chat_id IS NOT NULL AND chat_id != \'\' GROUP BY chat_id ORDER BY closed_at DESC LIMIT 300"):',
    '    if isinstance(cid, str) and cid.strip() and isinstance(cat, (int, float)) and cat > 0:',
    '        k = cid.strip().lower()',
    '        ts = int(cat * 1000) if cat < 1e12 else int(cat)',
    '        if ts > closed_map.get(k, 0): closed_map[k] = ts',
    'print(json.dumps({"rows": out, "latestClosedAtByChatId": closed_map}, ensure_ascii=False))'
  ].join('\n')

  const autos = await enabledAutomationsPromise
  const enabledAutomationIds = autos.ok ? autos.ids : null

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri],
      { timeout: 2000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve({ ok: false, rows: [], latestClosedAtByChatId: {}, enabledAutomationIds })
          return
        }
        try {
          const parsed = JSON.parse(stdout) as
            | RawBotItemChatState[]
            | { rows?: RawBotItemChatState[]; latestClosedAtByChatId?: Record<string, number> }
          if (Array.isArray(parsed)) {
            resolve({ ok: true, rows: parsed, latestClosedAtByChatId: {}, enabledAutomationIds })
            return
          }
          if (!parsed || !Array.isArray(parsed.rows)) {
            resolve({ ok: false, rows: [], latestClosedAtByChatId: {}, enabledAutomationIds })
            return
          }
          resolve({
            ok: true,
            rows: parsed.rows,
            latestClosedAtByChatId:
              parsed.latestClosedAtByChatId && typeof parsed.latestClosedAtByChatId === 'object'
                ? parsed.latestClosedAtByChatId
                : {},
            enabledAutomationIds
          })
        } catch {
          resolve({ ok: false, rows: [], latestClosedAtByChatId: {}, enabledAutomationIds })
        }
      }
    )
  })
}

/** Encodes a local filesystem path into a strict read-only SQLite URI (`?mode=ro`), including `#` and `?`. */
export function toReadOnlySqliteFileUri(dbPath: string): string {
  const normalized = dbPath.replace(/\\/g, '/')
  const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F')
  const prefix = encoded.startsWith('/') ? 'file:' : 'file:/'
  return `${prefix}${encoded}?mode=ro`
}

const DEFAULT_UTTERANCE_DELTA_LIMIT = 50_000
const MAX_RAW_UTTERANCE_CHARS = 16_000

export interface ReadOwnerUtterancesOptions {
  pythonBin?: string
  sqliteBin?: string
  timeoutMs?: number
}

interface RawJournalUserRow {
  rowid: number
  session_id: string
  item_id: string
  sequence?: number | null
  payload_json: string
}

export function parseOwnerUtteranceRow(row: {
  rowid: number
  sessionId: string
  itemId: string
  sequence?: number | null
  payloadJson?: string | null
  observedAt?: number | null
  text?: string | null
  from?: unknown
  origin?: unknown
  automationRun?: unknown
}): UtteranceIndexDeltaEntry | null {
  const sessionId = bareSessionId(row.sessionId)
  if (!sessionId) return null
  const itemId = typeof row.itemId === 'string' && row.itemId.trim() ? row.itemId.trim() : `row:${row.rowid}`

  let observedAt: number | null =
    typeof row.observedAt === 'number' && Number.isFinite(row.observedAt) && row.observedAt > 0 ? row.observedAt : null
  let sequence =
    typeof row.sequence === 'number' && Number.isFinite(row.sequence) ? row.sequence : row.rowid
  let text = typeof row.text === 'string' ? row.text : ''
  let fromVal: unknown = row.from
  let originVal: unknown = row.origin
  let automationRunVal: unknown = row.automationRun

  if (typeof row.payloadJson === 'string' && row.payloadJson.trim()) {
    try {
      const payload = JSON.parse(row.payloadJson) as {
        observedAt?: unknown
        sequence?: unknown
        body?: {
          blocks?: Array<{ type?: unknown; text?: unknown }>
          from?: unknown
          origin?: unknown
          automationRun?: unknown
        } | null
      }
      if (typeof payload?.observedAt === 'number' && Number.isFinite(payload.observedAt) && payload.observedAt > 0) {
        observedAt = payload.observedAt
      }
      if (typeof payload?.sequence === 'number' && Number.isFinite(payload.sequence)) {
        sequence = payload.sequence
      }
      const body = payload?.body
      if (body && typeof body === 'object') {
        if (Array.isArray(body.blocks)) {
          const parts: string[] = []
          for (const blk of body.blocks) {
            if (blk && typeof blk === 'object' && typeof blk.text === 'string' && blk.text.trim()) {
              parts.push(blk.text)
            }
          }
          text = parts.join('\n')
        }
        fromVal = body.from
        originVal = body.origin
        automationRunVal = body.automationRun
      }
    } catch {
      return null
    }
  }

  const trimmedText = text.trim()
  const hasFrom =
    (typeof fromVal === 'string' && fromVal.trim().length > 0) ||
    (fromVal !== null && fromVal !== undefined && typeof fromVal === 'object')
  const isAutomationRun = originVal === 'automation-run' || (automationRunVal !== null && automationRunVal !== undefined)
  if (!trimmedText && !hasFrom && !isAutomationRun) return null

  const meta =
    hasFrom || isAutomationRun
      ? {
          ...(hasFrom ? { promptMailType: typeof fromVal === 'string' ? fromVal.trim() : 'mail' } : {}),
          ...(isAutomationRun ? { isAutomationRun: true } : {})
        }
      : undefined

  return {
    sessionId,
    utterance: {
      itemId,
      text: trimmedText.length > MAX_RAW_UTTERANCE_CHARS ? trimmedText.slice(0, MAX_RAW_UTTERANCE_CHARS) : trimmedText,
      norm: '',
      observedAt,
      sequence
    },
    ...(meta ? { meta } : {})
  }
}

function execReadOwnerUtterancesPython(
  dbPath: string,
  afterRowId: number,
  limit: number,
  pythonBin: string,
  timeoutMs: number
): Promise<UtteranceIndexDelta | null> {
  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'uri = sys.argv[1]',
    'after_id = int(sys.argv[2])',
    'lim = int(sys.argv[3])',
    'max_chars = int(sys.argv[4])',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'sql = "SELECT rowid, session_id, item_id, sequence, payload_json FROM journal_items WHERE hidden = 0 AND kind = \'message\' AND message_role = \'user\' AND rowid > ? ORDER BY rowid ASC LIMIT ?"',
    'max_row = after_id',
    'rows = []',
    'for rowid, sid, iid, seq, pj in con.execute(sql, (after_id, lim)):',
    '    if rowid > max_row: max_row = rowid',
    '    if not sid or not pj: continue',
    '    try:',
    '        p = json.loads(pj)',
    '    except Exception:',
    '        continue',
    '    if not isinstance(p, dict): continue',
    '    body = p.get("body")',
    '    if not isinstance(body, dict): continue',
    '    blks = body.get("blocks")',
    '    parts = []',
    '    if isinstance(blks, list):',
    '        for b in blks:',
    '            if isinstance(b, dict):',
    '                txt = b.get("text")',
    '                if isinstance(txt, str) and txt.strip():',
    '                    parts.append(txt)',
    '    text = "\\n".join(parts).strip()',
    '    frm = body.get("from")',
    '    org = body.get("origin")',
    '    auto = body.get("automationRun")',
    '    if not text and frm is None and org != "automation-run" and auto is None:',
    '        continue',
    '    if len(text) > max_chars: text = text[:max_chars]',
    '    obs = p.get("observedAt")',
    '    pseq = p.get("sequence")',
    '    rows.append({',
    '        "rowid": rowid,',
    '        "sessionId": sid,',
    '        "itemId": iid or "",',
    '        "sequence": pseq if isinstance(pseq, (int, float)) else (seq if isinstance(seq, (int, float)) else rowid),',
    '        "observedAt": obs if isinstance(obs, (int, float)) else None,',
    '        "text": text,',
    '        "from": frm,',
    '        "origin": org,',
    '        "automationRun": True if auto is not None else None',
    '    })',
    'print(json.dumps({"maxRowId": max_row, "rows": rows}, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      pythonBin,
      ['-c', script, uri, String(afterRowId), String(limit), String(MAX_RAW_UTTERANCE_CHARS)],
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as {
            maxRowId?: number
            rows?: Array<{
              rowid: number
              sessionId: string
              itemId: string
              sequence?: number | null
              observedAt?: number | null
              text?: string | null
              from?: unknown
              origin?: unknown
              automationRun?: unknown
            }>
          }
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rows)) {
            resolve(null)
            return
          }
          const entries: UtteranceIndexDeltaEntry[] = []
          let maxRowId = typeof parsed.maxRowId === 'number' && Number.isFinite(parsed.maxRowId) ? parsed.maxRowId : afterRowId
          for (const r of parsed.rows) {
            if (typeof r.rowid === 'number' && r.rowid > maxRowId) maxRowId = r.rowid
            const entry = parseOwnerUtteranceRow(r)
            if (entry) entries.push(entry)
          }
          resolve({ maxRowId, entries })
        } catch {
          resolve(null)
        }
      }
    )
  })
}

function execReadOwnerUtterancesSqliteCli(
  dbPath: string,
  afterRowId: number,
  limit: number,
  sqliteBin: string,
  timeoutMs: number
): Promise<UtteranceIndexDelta | null> {
  const safeAfter = Math.max(0, Math.floor(afterRowId))
  const safeLimit = Math.max(1, Math.floor(limit))
  // Strict integer bounds prevent SQL injection; predicate matches native partial index `journal_items_user_message`.
  const sql = `SELECT rowid, session_id, item_id, sequence, payload_json FROM journal_items WHERE hidden = 0 AND kind = 'message' AND message_role = 'user' AND rowid > ${safeAfter} ORDER BY rowid ASC LIMIT ${safeLimit};`

  return new Promise((resolve) => {
    execFile(
      sqliteBin,
      ['-readonly', '-json', dbPath, sql],
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        const trimmed = (stdout || '').trim()
        if (!trimmed) {
          resolve({ maxRowId: safeAfter, entries: [] })
          return
        }
        try {
          const rows = JSON.parse(trimmed) as RawJournalUserRow[]
          if (!Array.isArray(rows)) {
            resolve(null)
            return
          }
          let maxRowId = safeAfter
          const entries: UtteranceIndexDeltaEntry[] = []
          for (const r of rows) {
            const rid = typeof r.rowid === 'number' && Number.isFinite(r.rowid) ? r.rowid : 0
            if (rid > maxRowId) maxRowId = rid
            const entry = parseOwnerUtteranceRow({
              rowid: rid,
              sessionId: r.session_id,
              itemId: r.item_id,
              sequence: r.sequence,
              payloadJson: r.payload_json
            })
            if (entry) entries.push(entry)
          }
          resolve({ maxRowId, entries })
        } catch {
          resolve(null)
        }
      }
    )
  })
}

export async function readOwnerUtterancesFromDbFile(
  dbPath: string,
  afterRowId: number,
  limit = DEFAULT_UTTERANCE_DELTA_LIMIT,
  opts?: ReadOwnerUtterancesOptions
): Promise<UtteranceIndexDelta | null> {
  if (!dbPath || !existsSync(dbPath)) return null
  const safeAfter = Number.isFinite(afterRowId) && afterRowId > 0 ? Math.floor(afterRowId) : 0
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(200_000, Math.floor(limit)) : DEFAULT_UTTERANCE_DELTA_LIMIT
  const timeoutMs = opts?.timeoutMs ?? 5000
  const pythonBin = opts?.pythonBin ?? 'python3'
  const sqliteBin = opts?.sqliteBin ?? 'sqlite3'

  const pyResult = await execReadOwnerUtterancesPython(dbPath, safeAfter, safeLimit, pythonBin, timeoutMs)
  if (pyResult !== null) return pyResult
  return execReadOwnerUtterancesSqliteCli(dbPath, safeAfter, safeLimit, sqliteBin, timeoutMs)
}

/**
 * Read-only lookup of unresolved `kind='question'` elicitation prompts for currently waiting/blocked sessions.
 * Only runs when at least one session is actively waiting on user input (usually 0-2 sessions).
 */
async function readPendingQuestionsForSessions(
  sessionIds: readonly string[]
): Promise<Map<string, NeedsYouQuestion[]>> {
  const result = new Map<string, NeedsYouQuestion[]>()
  if (sessionIds.length === 0) return result
  const dbPath = resolveSessionDbPath()
  if (!dbPath) return result
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) return result

  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'uri = sys.argv[1]',
    'ids = json.loads(sys.argv[2])',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'out = {}',
    'for sid in ids:',
    '    row = con.execute("SELECT lifecycle_state, payload_json FROM journal_items WHERE session_id = ? AND kind = \'question\' ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()',
    '    if row and row[0] != "resolved" and row[1]:',
    '        out[sid] = row[1]',
    'print(json.dumps(out, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2500, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve(result)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, string>
          for (const [sid, raw] of Object.entries(parsed)) {
            const qs = parsePendingQuestionPayload(raw)
            if (qs.length > 0) result.set(sid, qs)
          }
        } catch {
          // ignore parse error
        }
        resolve(result)
      }
    )
  })
}

export interface TaskStepTurnPosition {
  sequence?: number | null
  ordinal?: number | null
  rowId?: number | null
}

export interface TaskStepTurnCheckInput {
  steps: readonly TaskStepItem[]
  stepTurnItemId?: string | null
  derivedTurnItemId?: string | null
  latestTurnItemId?: string | null
  stepPos?: TaskStepTurnPosition | null
  latestTurnPos?: TaskStepTurnPosition | null
  latestUserPromptPos?: TaskStepTurnPosition | null
}

export interface BackgroundTaskFact {
  taskId: string
  state: string
  kind?: string | null
  label?: string | null
  startedAt?: number | null
  settledAt?: number | null
}

export interface SessionBackgroundTasksSummary {
  activeBgTaskCount: number
  activeBgTaskLabels: string[]
  activeBgTasks?: ActiveBgTaskItem[]
  activeTasks: BackgroundTaskFact[]
}

export interface TaskStepsLookupEntry {
  steps: TaskStepItem[]
  turnItemId?: string | null
  derivedTurnItemId?: string | null
  latestTurnItemId?: string | null
  stepPos?: TaskStepTurnPosition | null
  latestTurnPos?: TaskStepTurnPosition | null
  latestUserPromptPos?: TaskStepTurnPosition | null
  turnOutcome?: string | null
  turnState?: string | null
  /** Error/orca-stop status item text belonging to the session's latest turn (e.g. `Antigravity stopped while this response was in progress.`). */
  statusErrorText?: string | null
  statusFailureKind?: string | null
  /** True when the session's latest turn has an explicit `orca:stop` user cancellation status item. */
  manualCancelled?: boolean
  /** True when the session's latest prompt in agent-session-domain.db was triggered by an Orca automation. */
  latestPromptIsAutomation?: boolean
  /** Count of unsettled active `background-task` entries in `agent-session-domain.db` for this session. */
  activeBgTaskCount?: number
  /** Compact single-line labels for currently active background tasks (up to 5). */
  activeBgTaskLabels?: string[]
  /** Structured active background tasks (label, startedAt, kind; up to 5). */
  activeBgTasks?: ActiveBgTaskItem[]
}

const TERMINAL_BG_TASK_STATES = new Set([
  'done',
  'completed',
  'complete',
  'finished',
  'success',
  'succeeded',
  'failed',
  'fail',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'aborted',
  'stopped',
  'exited',
  'idle',
  'settled',
  'unverifiable'
])

const ACTIVE_BG_TASK_STATES = new Set([
  'running',
  'working',
  'blocked',
  'waiting',
  'pending',
  'active',
  'in_progress',
  'in-progress',
  'started',
  'queued'
])

function compactBgTaskLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const firstNonEmpty = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  if (!firstNonEmpty) return null
  const compact = firstNonEmpty.replace(/\s+/g, ' ').trim()
  if (!compact) return null
  return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact
}

function isSettledTimestamp(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0
  if (typeof value === 'string') return value.trim().length > 0 && parseSqliteTimestampMs(value) > 0
  return false
}

function isActiveBackgroundTaskFact(task: BackgroundTaskFact): boolean {
  if (task.settledAt != null && task.settledAt > 0) return false
  const normState = (task.state || '').trim().toLowerCase()
  if (normState && TERMINAL_BG_TASK_STATES.has(normState)) return false
  return normState === '' || ACTIVE_BG_TASK_STATES.has(normState)
}

/**
 * Extracts `background-task` entries from a `journal_items` row's `payload_json`.
 * Supports both Orca's native `kind='message'` `body.blocks[]` (`type='background-task'`)
 * and direct `kind='background-task'` payloads (`body` or top-level).
 */
export function parseBackgroundTaskBlocksFromPayload(
  rawPayload: unknown,
  itemId?: string | null
): BackgroundTaskFact[] {
  let obj: Record<string, unknown> | null = null
  if (typeof rawPayload === 'string') {
    if (!rawPayload.trim()) return []
    try {
      const parsed = JSON.parse(rawPayload)
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>
    } catch {
      return []
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    obj = rawPayload as Record<string, unknown>
  }
  if (!obj) return []

  const toFact = (rec: Record<string, unknown>, fallbackId: string): BackgroundTaskFact | null => {
    const taskId =
      (typeof rec.taskId === 'string' && rec.taskId.trim()) ||
      (typeof rec.task_id === 'string' && rec.task_id.trim()) ||
      (typeof rec.callId === 'string' && rec.callId.trim()) ||
      fallbackId
    if (!taskId) return null
    const state = typeof rec.state === 'string' ? rec.state.trim() : typeof rec.status === 'string' ? rec.status.trim() : ''
    const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : null
    const label = compactBgTaskLabel(rec.label ?? rec.command ?? rec.title ?? rec.name)
    const startedRaw = rec.startedAt ?? rec.started_at
    const settledRaw = rec.settledAt ?? rec.settled_at
    const startedMs =
      typeof startedRaw === 'number' || typeof startedRaw === 'string' ? parseSqliteTimestampMs(startedRaw) : 0
    const settledMs = isSettledTimestamp(settledRaw)
      ? parseSqliteTimestampMs(settledRaw as string | number)
      : 0
    return {
      taskId,
      state,
      ...(kind ? { kind } : {}),
      ...(label ? { label } : {}),
      startedAt: startedMs > 0 ? startedMs : null,
      settledAt: settledMs > 0 ? settledMs : null
    }
  }

  const fallbackBase = (itemId || (typeof obj.itemId === 'string' ? obj.itemId : '') || '').trim()
  const out: BackgroundTaskFact[] = []
  const body = obj.body && typeof obj.body === 'object' ? (obj.body as Record<string, unknown>) : null

  if (body && Array.isArray(body.blocks)) {
    for (let i = 0; i < body.blocks.length; i += 1) {
      const blk = body.blocks[i]
      if (!blk || typeof blk !== 'object') continue
      const rec = blk as Record<string, unknown>
      if (rec.type === 'background-task' || rec.kind === 'background-task') {
        const fact = toFact(rec, fallbackBase ? `${fallbackBase}#${i}` : '')
        if (fact) out.push(fact)
      }
    }
  }

  if (out.length === 0) {
    if (body && (body.kind === 'background-task' || body.type === 'background-task')) {
      const fact = toFact(body, fallbackBase)
      if (fact) out.push(fact)
    } else if (
      obj.kind === 'background-task' ||
      obj.type === 'background-task' ||
      (fallbackBase.includes('background-task') && ('state' in obj || 'settledAt' in obj || 'settled_at' in obj))
    ) {
      const fact = toFact(obj, fallbackBase)
      if (fact) out.push(fact)
    }
  }

  return out
}

/**
 * Summarizes active (unsettled, non-terminal) background tasks from `journal_items` rows ordered newest-first.
 * Deduplicates by `taskId` so a newer settled revision clears an earlier running revision of the same task.
 */
export function summarizeActiveBackgroundTasks(
  rows: ReadonlyArray<{ itemId?: string | null; kind?: string | null; payloadJson?: string | null }>
): SessionBackgroundTasksSummary {
  const seenTaskIds = new Set<string>()
  const activeTasks: BackgroundTaskFact[] = []
  const labels: string[] = []
  const seenLabels = new Set<string>()
  const activeBgTasks: ActiveBgTaskItem[] = []

  for (const row of rows) {
    const facts = parseBackgroundTaskBlocksFromPayload(row.payloadJson, row.itemId)
    for (const fact of facts) {
      if (seenTaskIds.has(fact.taskId)) continue
      seenTaskIds.add(fact.taskId)
      if (!isActiveBackgroundTaskFact(fact)) continue
      activeTasks.push(fact)
      if (fact.label && !seenLabels.has(fact.label) && labels.length < 5) {
        seenLabels.add(fact.label)
        labels.push(fact.label)
      }
      if (activeBgTasks.length < 5) {
        const displayLabel = fact.label || (fact.kind ? fact.kind : null)
        if (displayLabel) {
          activeBgTasks.push({
            label: displayLabel,
            ...(fact.startedAt != null && fact.startedAt > 0 ? { startedAt: fact.startedAt } : {}),
            ...(fact.kind ? { kind: fact.kind } : {})
          })
        }
      }
    }
  }

  return {
    activeBgTaskCount: activeTasks.length,
    activeBgTaskLabels: labels,
    activeBgTasks,
    activeTasks
  }
}

/**
 * Strictly read-only batch lookup of unsettled active `background-task` items from `agent-session-domain.db`.
 * Uses in-process `node:sqlite` (`readOnly: true`) with read-only `python3` (`?mode=ro`) fallback and schema degradation.
 */
export async function readBackgroundTasksForSessions(
  sessionIds: readonly string[]
): Promise<{ ok: boolean; entries: Map<string, SessionBackgroundTasksSummary> }> {
  const entries = new Map<string, SessionBackgroundTasksSummary>()
  if (sessionIds.length === 0) return { ok: true, entries }
  const dbPath = resolveSessionDbPath()
  if (!dbPath) return { ok: true, entries }
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) return { ok: true, entries }

  const rowsBySession = new Map<string, Array<{ itemId?: string | null; kind?: string | null; payloadJson?: string | null }>>()
  const pushRow = (sid: string, itemId: string | null, kind: string | null, payloadJson: string | null): void => {
    const bare = bareSessionId(sid)
    if (!bare || !payloadJson) return
    let list = rowsBySession.get(bare)
    if (!list) {
      list = []
      rowsBySession.set(bare, list)
    }
    list.push({ itemId, kind, payloadJson })
  }

  // Tier 1: Zero-subprocess in-process read-only SQLite.
  const DatabaseSync = await getNodeSqliteCtor()
  if (DatabaseSync) {
    let db: InstanceType<NodeSqliteCtor> | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => String(r.name || ''))
      )
      if (!tables.has('journal_items')) return { ok: true, entries }
      const jiCols = new Set(
        db
          .prepare('PRAGMA table_info(journal_items)')
          .all()
          .map((r) => String(r.name || ''))
      )
      if (!jiCols.has('session_id') || !jiCols.has('payload_json')) return { ok: true, entries }
      const hasChatState = tables.has('journal_chat_state') && jiCols.has('epoch')
      const hasHidden = jiCols.has('hidden')
      const hasItemId = jiCols.has('item_id')
      const hasKind = jiCols.has('kind')
      const orderCols: string[] = []
      if (jiCols.has('sequence')) orderCols.push('ji.sequence DESC')
      if (jiCols.has('ordinal')) orderCols.push('ji.ordinal DESC')
      orderCols.push('ji.rowid DESC')
      const bgPreds = [`ji.payload_json LIKE '%"background-task"%'`]
      if (hasKind) bgPreds.push(`ji.kind = 'background-task'`)
      if (hasItemId) bgPreds.push(`ji.item_id LIKE '%background-task%'`)

      const CHUNK = 400
      for (let i = 0; i < bareIds.length; i += CHUNK) {
        const chunk = bareIds.slice(i, i + CHUNK)
        const ph = chunk.map(() => '?').join(',')
        const fromClause = hasChatState
          ? 'FROM journal_chat_state cs JOIN journal_items ji ON ji.session_id = cs.session_id AND ji.epoch = cs.epoch'
          : 'FROM journal_items ji'
        const whereSession = hasChatState ? `cs.session_id IN (${ph})` : `ji.session_id IN (${ph})`
        const hiddenPred = hasHidden ? 'AND ji.hidden = 0' : ''
        const sql = `SELECT ji.session_id AS session_id, ${hasItemId ? 'ji.item_id' : 'NULL'} AS item_id, ${hasKind ? 'ji.kind' : 'NULL'} AS kind, ji.payload_json AS payload_json ${fromClause} WHERE ${whereSession} ${hiddenPred} AND (${bgPreds.join(' OR ')}) ORDER BY ${orderCols.join(', ')}`
        for (const r of db.prepare(sql).all(...chunk)) {
          pushRow(
            typeof r.session_id === 'string' ? r.session_id : '',
            typeof r.item_id === 'string' ? r.item_id : null,
            typeof r.kind === 'string' ? r.kind : null,
            typeof r.payload_json === 'string' ? r.payload_json : null
          )
        }
      }
      for (const [sid, list] of rowsBySession.entries()) {
        entries.set(sid, summarizeActiveBackgroundTasks(list))
      }
      return { ok: true, entries }
    } catch {
      rowsBySession.clear()
      // Fall through to python3 read-only sqlite3 fallback.
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close error
      }
    }
  }

  // Tier 2: Read-only python3 sqlite3 fallback.
  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect(sys.argv[1], uri=True, timeout=1.5)',
    'ids = json.loads(sys.argv[2])',
    'tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type=\'table\'")}',
    'if "journal_items" not in tables:',
    '    print("{}")',
    '    sys.exit(0)',
    'ji_cols = {r[1] for r in con.execute("PRAGMA table_info(journal_items)")}',
    'if "session_id" not in ji_cols or "payload_json" not in ji_cols:',
    '    print("{}")',
    '    sys.exit(0)',
    'has_cs = "journal_chat_state" in tables and "epoch" in ji_cols',
    'has_hidden = "hidden" in ji_cols',
    'has_item_id = "item_id" in ji_cols',
    'has_kind = "kind" in ji_cols',
    'order_cols = []',
    'if "sequence" in ji_cols: order_cols.append("ji.sequence DESC")',
    'if "ordinal" in ji_cols: order_cols.append("ji.ordinal DESC")',
    'order_cols.append("ji.rowid DESC")',
    'preds = ["ji.payload_json LIKE \'%\\"background-task\\"%\'"]',
    'if has_kind: preds.append("ji.kind = \'background-task\'")',
    'if has_item_id: preds.append("ji.item_id LIKE \'%background-task%\'")',
    'out = {}',
    'CHUNK = 400',
    'for i in range(0, len(ids), CHUNK):',
    '    chunk = ids[i:i+CHUNK]',
    '    ph = ",".join("?" for _ in chunk)',
    '    frm = "FROM journal_chat_state cs JOIN journal_items ji ON ji.session_id = cs.session_id AND ji.epoch = cs.epoch" if has_cs else "FROM journal_items ji"',
    '    ws = f"cs.session_id IN ({ph})" if has_cs else f"ji.session_id IN ({ph})"',
    '    hp = "AND ji.hidden = 0" if has_hidden else ""',
    '    sql = f"SELECT ji.session_id, {\'ji.item_id\' if has_item_id else \'NULL\'}, {\'ji.kind\' if has_kind else \'NULL\'}, ji.payload_json {frm} WHERE {ws} {hp} AND ({\' OR \'.join(preds)}) ORDER BY {\', \'.join(order_cols)}"',
    '    for sid, item_id, kind, payload in con.execute(sql, chunk):',
    '        if sid and payload:',
    '            out.setdefault(sid, []).append([item_id, kind, payload])',
    'print(json.dumps(out, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2500, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve({ ok: false, entries })
          return
        }
        try {
          const parsed = JSON.parse(stdout) as Record<string, Array<[string | null, string | null, string | null]>>
          for (const [sid, list] of Object.entries(parsed ?? {})) {
            if (!Array.isArray(list)) continue
            const bare = bareSessionId(sid)
            if (!bare) continue
            entries.set(
              bare,
              summarizeActiveBackgroundTasks(
                list.map(([itemId, kind, payloadJson]) => ({ itemId, kind, payloadJson }))
              )
            )
          }
          resolve({ ok: true, entries })
        } catch {
          resolve({ ok: false, entries })
        }
      }
    )
  })
}

function normalizeTaskStepStatus(raw: unknown): TaskStepStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished' || s === 'success' || s === 'succeeded') {
    return 'done'
  }
  if (s === 'in_progress' || s === 'in-progress' || s === 'inprogress' || s === 'running' || s === 'active' || s === 'working') {
    return 'in_progress'
  }
  if (s === 'skipped' || s === 'skip' || s === 'cancelled' || s === 'canceled' || s === 'aborted') {
    return 'skipped'
  }
  if (s === 'failed' || s === 'fail' || s === 'error' || s === 'errored') {
    return 'failed'
  }
  return 'pending'
}

/**
 * Parse a `journal_items` tool-call payload for real-time task steps.
 * Supports Antigravity (`update_steps`), Claude Code (`TodoWrite`), and Codex (`update_plan`).
 */
export function parseTaskStepsPayload(rawPayload: unknown): TaskStepItem[] {
  let obj: Record<string, unknown> | null = null
  if (typeof rawPayload === 'string') {
    try {
      const parsed = JSON.parse(rawPayload)
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>
    } catch {
      return []
    }
  } else if (rawPayload && typeof rawPayload === 'object') {
    obj = rawPayload as Record<string, unknown>
  }
  if (!obj) return []

  const body =
    obj.body && typeof obj.body === 'object' ? (obj.body as Record<string, unknown>) : obj
  const toolName = typeof body.name === 'string' ? body.name.trim() : ''
  const lowerName = toolName.toLowerCase()
  const input =
    body.input && typeof body.input === 'object'
      ? (body.input as Record<string, unknown>)
      : null
  if (!input) return []

  let rawList: unknown = null
  if (lowerName === 'update_steps') {
    rawList = input.steps
  } else if (lowerName === 'todowrite') {
    rawList = input.todos
  } else if (lowerName === 'update_plan') {
    rawList = input.plan
  } else {
    return []
  }

  if (!Array.isArray(rawList) || rawList.length === 0) return []

  const out: TaskStepItem[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawTitle =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title
        : typeof rec.content === 'string' && rec.content.trim()
          ? rec.content
          : typeof rec.step === 'string' && rec.step.trim()
            ? rec.step
            : typeof rec.text === 'string' && rec.text.trim()
              ? rec.text
              : typeof rec.activeForm === 'string' && rec.activeForm.trim()
                ? rec.activeForm
                : ''
    const title = rawTitle.replace(/\s+/g, ' ').trim()
    if (!title) continue
    out.push({
      title,
      status: normalizeTaskStepStatus(rec.status)
    })
    if (out.length >= 50) break
  }
  return out
}

function toFiniteNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function compareTurnPositions(
  a?: TaskStepTurnPosition | null,
  b?: TaskStepTurnPosition | null
): number | null {
  if (!a || !b) return null
  const pairs: Array<[number | null, number | null]> = [
    [toFiniteNum(a.sequence), toFiniteNum(b.sequence)],
    [toFiniteNum(a.ordinal), toFiniteNum(b.ordinal)],
    [toFiniteNum(a.rowId), toFiniteNum(b.rowId)]
  ]
  let comparedAny = false
  for (const [av, bv] of pairs) {
    if (av === null || bv === null) continue
    comparedAny = true
    if (av !== bv) return av < bv ? -1 : 1
  }
  return comparedAny ? 0 : null
}

/**
 * Determines whether a session's latest task-step checklist actually belongs to an older turn
 * and must be discarded so multi-turn chats (especially Bot Home Chats) never leak an earlier task's
 * checklist onto a brand-new conversation turn.
 *
 * Rules:
 * 1. Any real human prompt posted strictly after the step tool-call starts a new user turn -> hide stale steps.
 * 2. Exact turn-id match (`stepTurn === currentTurn`, where `currentTurn = derivedTurnItemId || latestTurnItemId`) -> keep.
 * 3. Cross-turn mismatch (`stepTurn !== currentTurn`, or fallback `stepPos < latestTurnPos`):
 *    - If the checklist is 100% settled (`done` / `skipped`), always hide (regardless of `rawState`).
 *    - If still in flight (`in_progress` / `pending` / `failed`), keep ONLY when no newer real human prompt
 *      occurred after the step (e.g., an active coordinator subtask woken up by a child worker's Agent Mail).
 */
export function shouldHideStaleTaskSteps(input: TaskStepTurnCheckInput): boolean {
  if (input.steps.length === 0) return true
  const allSettled = input.steps.every((st) => st.status === 'done' || st.status === 'skipped')

  const cmpToUserPrompt = compareTurnPositions(input.stepPos, input.latestUserPromptPos)
  if (cmpToUserPrompt !== null && cmpToUserPrompt < 0) {
    return true
  }

  const stepTurn = (input.stepTurnItemId || '').trim()
  const currentTurn = (input.derivedTurnItemId || '').trim() || (input.latestTurnItemId || '').trim()
  if (stepTurn && currentTurn) {
    if (stepTurn === currentTurn) return false
    return allSettled
  }

  const cmpToLatestTurn = compareTurnPositions(input.stepPos, input.latestTurnPos)
  if (cmpToLatestTurn !== null && cmpToLatestTurn < 0) {
    return allSettled
  }

  return false
}

/**
 * Backward-compatible wrapper checking whether task steps belong to an older turn and should be hidden.
 */
export function shouldHideStaleCompletedSteps(
  steps: readonly TaskStepItem[],
  _rawState: RawAgentState,
  turnItemId?: string | null,
  derivedTurnItemId?: string | null,
  latestTurnItemId?: string | null,
  positions?: {
    stepPos?: TaskStepTurnPosition | null
    latestTurnPos?: TaskStepTurnPosition | null
    latestUserPromptPos?: TaskStepTurnPosition | null
  }
): boolean {
  return shouldHideStaleTaskSteps({
    steps,
    stepTurnItemId: turnItemId,
    derivedTurnItemId,
    latestTurnItemId,
    stepPos: positions?.stepPos,
    latestTurnPos: positions?.latestTurnPos,
    latestUserPromptPos: positions?.latestUserPromptPos
  })
}

export interface TaskStepsLookupBatchResult {
  ok: boolean
  entries: Map<string, TaskStepsLookupEntry>
}

export interface TaskStepsCacheEntry {
  updatedAt: number
  rawState: RawAgentState
  entry: TaskStepsLookupEntry | null
}

/**
 * Updates `taskStepsCache` strictly when the SQLite batch query succeeded (`lookup.ok === true`).
 * When a transient SQLite lock or subprocess timeout occurs (`lookup.ok === false`), existing
 * cached task steps are preserved intact instead of being wiped to `null` (which caused cards to
 * flicker between showing `任务 4/4` and hiding it across consecutive polls).
 */
export function applyTaskStepsLookupToCache(
  cache: Map<string, TaskStepsCacheEntry>,
  queriedIds: readonly string[],
  lookup: TaskStepsLookupBatchResult,
  updatedAtByBare: ReadonlyMap<string, number>,
  rawStateByBare: ReadonlyMap<string, RawAgentState>
): boolean {
  if (!lookup.ok) return false
  for (const id of queriedIds) {
    const bare = bareSessionId(id)
    if (!bare) continue
    cache.set(bare, {
      updatedAt: updatedAtByBare.get(bare) ?? 0,
      rawState: rawStateByBare.get(bare) ?? 'done',
      entry: lookup.entries.get(bare) ?? null
    })
  }
  return true
}

/**
 * Single batched read-only SQLite query fetching the latest step-tool call, latest turn anchor/outcome,
 * and latest real user prompt position per session_id across all requested sessions (zero extra subprocess spawns).
 */
async function readTaskStepsForSessions(
  sessionIds: readonly string[]
): Promise<TaskStepsLookupBatchResult> {
  const result = new Map<string, TaskStepsLookupEntry>()
  if (sessionIds.length === 0) return { ok: true, entries: result }
  const dbPath = resolveSessionDbPath()
  if (!dbPath) return { ok: false, entries: result }
  const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
  if (bareIds.length === 0) return { ok: true, entries: result }

  const uri = toReadOnlySqliteFileUri(dbPath)
  const script = [
    'import json, sqlite3, sys',
    'uri = sys.argv[1]',
    'ids = json.loads(sys.argv[2])',
    'con = sqlite3.connect(uri, uri=True, timeout=1.5)',
    'steps_out = {}',
    'turns_out = {}',
    'prompts_out = {}',
    'status_err_out = {}',
    'manual_stop_out = {}',
    'auto_latest_out = []',
    'bg_rows_out = {}',
    'CHUNK = 400',
    'for i in range(0, len(ids), CHUNK):',
    '    chunk = ids[i:i+CHUNK]',
    '    ph = ",".join("?" for _ in chunk)',
    '    step_sql = f"""',
    '        WITH ranked AS (',
    '            SELECT',
    '                ji.session_id,',
    '                COALESCE(NULLIF(ji.turn_item_id, \'\'), json_extract(ji.payload_json, \'$.turnScope.turnItemId\')) AS step_turn_item_id,',
    '                cs.derived_turn_item_id,',
    '                ji.sequence AS step_seq,',
    '                ji.ordinal AS step_ord,',
    '                ji.rowid AS step_rowid,',
    '                ji.payload_json,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'tool-call\'',
    '             AND ji.sequence >= cs.context_boundary',
    '            WHERE cs.session_id IN ({ph})',
    '              AND json_extract(ji.payload_json, \'$.body.name\') IN (\'update_steps\', \'TodoWrite\', \'update_plan\')',
    '        )',
    '        SELECT session_id, step_turn_item_id, derived_turn_item_id, step_seq, step_ord, step_rowid, payload_json',
    '        FROM ranked',
    '        WHERE rn = 1',
    '    """',
    '    chunk_step_sids = []',
    '    for sid, turn_id, derived_turn_id, step_seq, step_ord, step_rowid, payload in con.execute(step_sql, chunk):',
    '        if payload:',
    '            steps_out[sid] = [turn_id, derived_turn_id, step_seq, step_ord, step_rowid, payload]',
    '            chunk_step_sids.append(sid)',
    '    turn_sql = f"""',
    '        WITH ranked_turns AS (',
    '            SELECT',
    '                ji.session_id,',
    '                ji.item_id AS latest_turn_item_id,',
    '                ji.sequence AS latest_turn_seq,',
    '                ji.ordinal AS latest_turn_ord,',
    '                ji.rowid AS latest_turn_rowid,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.outcome\'), json_extract(ji.payload_json, \'$.outcome\')) AS outcome,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.state\'), json_extract(ji.payload_json, \'$.state\'), ji.lifecycle_state) AS state,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'turn\'',
    '            WHERE cs.session_id IN ({ph})',
    '        )',
    '        SELECT session_id, latest_turn_item_id, latest_turn_seq, latest_turn_ord, latest_turn_rowid, outcome, state',
    '        FROM ranked_turns',
    '        WHERE rn = 1',
    '    """',
    '    for sid, latest_turn_id, t_seq, t_ord, t_rowid, outcome, state in con.execute(turn_sql, chunk):',
    '        if latest_turn_id or outcome or state:',
    '            turns_out[sid] = [latest_turn_id, t_seq, t_ord, t_rowid, outcome, state]',
    '    if chunk_step_sids:',
    '        sph = ",".join("?" for _ in chunk_step_sids)',
    '        prompt_sql = f"""',
    '            WITH ranked_prompts AS (',
    '                SELECT',
    '                    ji.session_id,',
    '                    ji.sequence AS prompt_seq,',
    '                    ji.ordinal AS prompt_ord,',
    '                    ji.rowid AS prompt_rowid,',
    '                    ROW_NUMBER() OVER (',
    '                        PARTITION BY ji.session_id',
    '                        ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                    ) AS rn',
    '                FROM journal_chat_state cs',
    '                JOIN journal_items ji',
    '                  ON ji.session_id = cs.session_id',
    '                 AND ji.epoch = cs.epoch',
    '                 AND ji.hidden = 0',
    '                 AND ji.prompt = 1',
    '                 AND ji.item_id NOT LIKE \'legacy:%:step%\'',
    '                 AND COALESCE(json_extract(ji.payload_json, \'$.body.blocks[0].text\'), \'\') NOT LIKE \'──── From:%\'',
    '                 AND COALESCE(json_extract(ji.payload_json, \'$.body.blocks[0].text\'), \'\') NOT LIKE \'Orca restarted.%\'',
    '                WHERE cs.session_id IN ({sph})',
    '            )',
    '            SELECT session_id, prompt_seq, prompt_ord, prompt_rowid',
    '            FROM ranked_prompts',
    '            WHERE rn = 1',
    '        """',
    '        for sid, p_seq, p_ord, p_rowid in con.execute(prompt_sql, chunk_step_sids):',
    '            prompts_out[sid] = [p_seq, p_ord, p_rowid]',
    '    auto_sql = f"""',
    '        WITH ranked_latest AS (',
    '            SELECT',
    '                ji.session_id,',
    '                CASE',
    '                    WHEN json_extract(ji.payload_json, \'$.body.origin\') = \'automation-run\'',
    '                      OR json_extract(ji.payload_json, \'$.body.automationRun\') IS NOT NULL',
    '                    THEN 1 ELSE 0',
    '                END AS is_auto,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.prompt = 1',
    '             AND ji.item_id NOT LIKE \'legacy:%:step%\'',
    '            WHERE cs.session_id IN ({ph})',
    '        )',
    '        SELECT session_id FROM ranked_latest WHERE rn = 1 AND is_auto = 1',
    '    """',
    '    for (sid,) in con.execute(auto_sql, chunk):',
    '        auto_latest_out.append(sid)',
    '    status_sql = f"""',
    '        WITH ranked_status AS (',
    '            SELECT',
    '                ji.session_id,',
    '                ji.sequence AS st_seq,',
    '                ji.ordinal AS st_ord,',
    '                ji.rowid AS st_rowid,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.text\'), json_extract(ji.payload_json, \'$.text\'), \'\') AS st_text,',
    '                COALESCE(json_extract(ji.payload_json, \'$.body.failure.kind\'), \'\') AS fail_kind,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'status\'',
    '             AND (',
    '                 json_extract(ji.payload_json, \'$.body.tone\') = \'error\'',
    '                 OR json_extract(ji.payload_json, \'$.body.presentation\') = \'orca-stop\'',
    '                 OR json_extract(ji.payload_json, \'$.body.failure\') IS NOT NULL',
    '             )',
    '            WHERE cs.session_id IN ({ph})',
    '        )',
    '        SELECT session_id, st_seq, st_ord, st_rowid, st_text, fail_kind',
    '        FROM ranked_status',
    '        WHERE rn = 1',
    '    """',
    '    for sid, st_seq, st_ord, st_rowid, st_text, fail_kind in con.execute(status_sql, chunk):',
    '        if st_text or fail_kind:',
    '            status_err_out[sid] = [st_seq, st_ord, st_rowid, st_text, fail_kind]',
    '    stop_sql = f"""',
    '        WITH ranked_stop AS (',
    '            SELECT',
    '                ji.session_id,',
    '                ji.sequence AS st_seq,',
    '                ji.ordinal AS st_ord,',
    '                ji.rowid AS st_rowid,',
    '                ROW_NUMBER() OVER (',
    '                    PARTITION BY ji.session_id',
    '                    ORDER BY ji.sequence DESC, ji.sequence_index DESC, ji.ordinal DESC, ji.rowid DESC',
    '                ) AS rn',
    '            FROM journal_chat_state cs',
    '            JOIN journal_items ji',
    '              ON ji.session_id = cs.session_id',
    '             AND ji.epoch = cs.epoch',
    '             AND ji.hidden = 0',
    '             AND ji.kind = \'status\'',
    '             AND ji.item_id LIKE \'orca:stop%\'',
    '             AND json_extract(ji.payload_json, \'$.body.tone\') IS NULL',
    '             AND json_extract(ji.payload_json, \'$.body.failure\') IS NULL',
    '            WHERE cs.session_id IN ({ph})',
    '        )',
    '        SELECT session_id, st_seq, st_ord, st_rowid',
    '        FROM ranked_stop',
    '        WHERE rn = 1',
    '    """',
    '    for sid, st_seq, st_ord, st_rowid in con.execute(stop_sql, chunk):',
    '        manual_stop_out[sid] = [st_seq, st_ord, st_rowid]',
    '    bg_sql = f"""',
    '        SELECT ji.session_id, ji.item_id, ji.kind, ji.payload_json',
    '        FROM journal_chat_state cs',
    '        JOIN journal_items ji',
    '          ON ji.session_id = cs.session_id',
    '         AND ji.epoch = cs.epoch',
    '         AND ji.hidden = 0',
    '        WHERE cs.session_id IN ({ph})',
    '          AND (',
    '              ji.kind = \'background-task\'',
    '              OR ji.item_id LIKE \'%background-task%\'',
    '              OR ji.payload_json LIKE \'%"background-task"%\'',
    '          )',
    '        ORDER BY ji.sequence DESC, ji.ordinal DESC, ji.rowid DESC',
    '    """',
    '    for sid, item_id, kind, payload in con.execute(bg_sql, chunk):',
    '        if sid and payload:',
    '            bg_rows_out.setdefault(sid, []).append([item_id, kind, payload])',
    'print(json.dumps({"steps": steps_out, "turns": turns_out, "prompts": prompts_out, "statusErrs": status_err_out, "manualStops": manual_stop_out, "autoLatest": auto_latest_out, "bgRows": bg_rows_out}, ensure_ascii=False))'
  ].join('\n')

  return new Promise((resolve) => {
    execFile(
      'python3',
      ['-c', script, uri, JSON.stringify(bareIds)],
      { timeout: 2500, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolve({ ok: false, entries: result })
          return
        }
        let ok = false
        try {
          const parsed = JSON.parse(stdout) as {
            steps?: Record<string, [string | null, string | null, number | null, number | null, number | null, string]>
            turns?: Record<string, [string | null, number | null, number | null, number | null, string | null, string | null]>
            prompts?: Record<string, [number | null, number | null, number | null]>
            statusErrs?: Record<string, [number | null, number | null, number | null, string | null, string | null]>
            manualStops?: Record<string, [number | null, number | null, number | null]>
            autoLatest?: string[]
            bgRows?: Record<string, Array<[string | null, string | null, string | null]>>
          }
          const stepsMap = parsed?.steps ?? {}
          const turnsMap = parsed?.turns ?? {}
          const promptsMap = parsed?.prompts ?? {}
          const statusErrsMap = parsed?.statusErrs ?? {}
          const manualStopsMap = parsed?.manualStops ?? {}
          const autoLatestSet = new Set<string>(Array.isArray(parsed?.autoLatest) ? parsed.autoLatest : [])
          const bgRowsMap = parsed?.bgRows ?? {}
          const allSids = new Set<string>([
            ...Object.keys(stepsMap),
            ...Object.keys(turnsMap),
            ...Object.keys(statusErrsMap),
            ...Object.keys(manualStopsMap),
            ...autoLatestSet,
            ...Object.keys(bgRowsMap)
          ])
          for (const sid of allSids) {
            const tuple = stepsMap[sid]
            const turnTuple = turnsMap[sid]
            const promptTuple = promptsMap[sid]
            const statusErrTuple = statusErrsMap[sid]
            const manualStopTuple = manualStopsMap[sid]
            const rawSteps = Array.isArray(tuple) && tuple.length >= 6 ? parseTaskStepsPayload(tuple[5]) : []
            const stepTurnItemId = Array.isArray(tuple) ? (tuple[0] ?? null) : null
            const derivedTurnItemId = Array.isArray(tuple) ? (tuple[1] ?? null) : null
            const stepPos: TaskStepTurnPosition | null =
              Array.isArray(tuple) && tuple.length >= 5
                ? { sequence: tuple[2], ordinal: tuple[3], rowId: tuple[4] }
                : null
            const latestTurnItemId = Array.isArray(turnTuple) ? (turnTuple[0] ?? null) : null
            const latestTurnPos: TaskStepTurnPosition | null =
              Array.isArray(turnTuple) && turnTuple.length >= 4
                ? { sequence: turnTuple[1], ordinal: turnTuple[2], rowId: turnTuple[3] }
                : null
            const latestUserPromptPos: TaskStepTurnPosition | null =
              Array.isArray(promptTuple) && promptTuple.length >= 3
                ? { sequence: promptTuple[0], ordinal: promptTuple[1], rowId: promptTuple[2] }
                : null
            const turnOutcome = Array.isArray(turnTuple) ? (turnTuple[4] ?? null) : null
            const turnState = Array.isArray(turnTuple) ? (turnTuple[5] ?? null) : null
            const latestPromptIsAutomation = autoLatestSet.has(sid)

            let statusErrorText: string | null = null
            let statusFailureKind: string | null = null
            if (Array.isArray(statusErrTuple) && statusErrTuple.length >= 5) {
              const stPos: TaskStepTurnPosition = {
                sequence: statusErrTuple[0],
                ordinal: statusErrTuple[1],
                rowId: statusErrTuple[2]
              }
              const cmpTurn = compareTurnPositions(stPos, latestTurnPos)
              const cmpPrompt = compareTurnPositions(stPos, latestUserPromptPos)
              const isFromLatestTurn =
                (cmpTurn === null || cmpTurn >= 0) && (cmpPrompt === null || cmpPrompt >= 0)
              const normOutcome = (turnOutcome || '').trim().toLowerCase()
              if (isFromLatestTurn && normOutcome !== 'success' && normOutcome !== 'succeeded') {
                const rawStText = (statusErrTuple[3] || '').trim()
                const rawFailKind = (statusErrTuple[4] || '').trim()
                statusErrorText = rawStText || rawFailKind || null
                statusFailureKind = rawFailKind || null
              }
            }

            let manualCancelled = false
            if (!statusErrorText && Array.isArray(manualStopTuple) && manualStopTuple.length >= 3) {
              const stopPos: TaskStepTurnPosition = {
                sequence: manualStopTuple[0],
                ordinal: manualStopTuple[1],
                rowId: manualStopTuple[2]
              }
              const cmpTurn = compareTurnPositions(stopPos, latestTurnPos)
              const cmpPrompt = compareTurnPositions(stopPos, latestUserPromptPos)
              const isFromLatestTurn =
                (cmpTurn === null || cmpTurn >= 0) && (cmpPrompt === null || cmpPrompt >= 0)
              const normOutcome = (turnOutcome || '').trim().toLowerCase()
              if (isFromLatestTurn && normOutcome !== 'success' && normOutcome !== 'succeeded') {
                manualCancelled = true
              }
            }

            const steps =
              rawSteps.length > 0 &&
              !shouldHideStaleTaskSteps({
                steps: rawSteps,
                stepTurnItemId,
                derivedTurnItemId,
                latestTurnItemId,
                stepPos,
                latestTurnPos,
                latestUserPromptPos
              })
                ? rawSteps
                : []

            const bgTupleList = bgRowsMap[sid]
            const bgSummary = Array.isArray(bgTupleList)
              ? summarizeActiveBackgroundTasks(
                  bgTupleList.map(([itemId, kind, payloadJson]) => ({ itemId, kind, payloadJson }))
                )
              : null
            const activeBgTaskCount = bgSummary?.activeBgTaskCount ?? 0
            const activeBgTaskLabels = bgSummary?.activeBgTaskLabels ?? []
            const activeBgTasks = bgSummary?.activeBgTasks ?? []

            if (
              steps.length > 0 ||
              turnOutcome ||
              turnState ||
              statusErrorText ||
              manualCancelled ||
              latestPromptIsAutomation ||
              activeBgTaskCount > 0
            ) {
              result.set(sid, {
                steps,
                turnItemId: stepTurnItemId,
                derivedTurnItemId,
                latestTurnItemId,
                stepPos,
                latestTurnPos,
                latestUserPromptPos,
                turnOutcome,
                turnState,
                ...(statusErrorText ? { statusErrorText } : {}),
                ...(statusFailureKind ? { statusFailureKind } : {}),
                ...(manualCancelled ? { manualCancelled: true } : {}),
                ...(latestPromptIsAutomation ? { latestPromptIsAutomation: true } : {}),
                ...(activeBgTaskCount > 0 ? { activeBgTaskCount } : {}),
                ...(activeBgTaskLabels.length > 0 ? { activeBgTaskLabels } : {}),
                ...(activeBgTasks.length > 0 ? { activeBgTasks } : {})
              })
            }
          }
          ok = true
        } catch {
          // ignore parse error
        }
        resolve({ ok, entries: result })
      }
    )
  })
}

const SILENT_BOT_REPLY_RE = /^(?:NO_REPLY|HEARTBEAT_OK)$/i

export function parseAgentListRows(result: unknown): { sessions: LiveSession[]; liveIds: Set<string> } {
  const rows = ((result as { agents?: RawAgentRow[] } | null)?.agents ?? []) as RawAgentRow[]
  const sessions: LiveSession[] = []
  const liveIds = new Set<string>()
  for (const row of rows) {
    if (!row.orcaSessionId) continue
    if (
      isTidyUpBotChat({
        title: row.title,
        activityTitle: row.activityTitle,
        prompt: row.prompt
      })
    ) {
      continue
    }
    const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
    liveIds.add(bareSessionId(row.orcaSessionId))
    sessions.push({
      id: row.orcaSessionId,
      kind: resolveAgentSessionKind({ rawKind: row.kind, paneKey: row.paneKey }),
      agent: row.agent || 'agent',
      rawState: normalizeState(row.state),
      worktreeId: row.worktreeId || '',
      workspace: row.workspace || '未分组工作区',
      repo: row.repo || '',
      paneKey: row.paneKey || '',
      title: (row.title || '').trim() || row.workspace || '未命名对话',
      lastAssistantMessage: (row.lastAssistantMessage || '').trim(),
      updatedAt,
      activeChildCount: 0,
      hasLiveParent: false
    })
  }
  return { sessions, liveIds }
}

/**
 * Merges open (`closed !== true`), non-Tidy-up Bot chats with a complete reply from the past 14 days
 * that are currently absent from `orca agent list` (e.g. tab closed or evicted on idle).
 * Deduplicates strictly against `liveSessions`: whenever a session is in `agent list`, only that live card is kept.
 */
export function mergeBackfilledBotChats(
  liveSessions: readonly LiveSession[],
  worktrees: readonly RawPsWorktree[],
  botMetaMap: ReadonlyMap<string, BotChatsMeta>,
  botAgentByName: ReadonlyMap<string, string>,
  nowMs: number,
  maxAgeMs: number = BOT_BACKFILL_WINDOW_MS
): LiveSession[] {
  if (botMetaMap.size === 0) return [...liveSessions]

  const liveBareIds = new Set<string>()
  const liveAgentByBot = new Map<string, string>()
  for (const s of liveSessions) {
    const bare = bareSessionId(s.id)
    if (bare) liveBareIds.add(bare)
    if (s.isBotChat && s.botName && s.agent && !liveAgentByBot.has(s.botName)) {
      liveAgentByBot.set(s.botName, s.agent)
    }
  }

  const botWorktreeByName = new Map<string, RawPsWorktree>()
  for (const w of worktrees) {
    if (!(w.botHome === true || w.repo === 'Bots')) continue
    const name = (w.bot || w.displayName || '').trim()
    if (name && !botWorktreeByName.has(name)) {
      botWorktreeByName.set(name, w)
    }
  }

  const addedBareIds = new Set<string>()
  const backfilled: LiveSession[] = []

  for (const [botName, meta] of botMetaMap.entries()) {
    const cleanBot = botName.trim()
    if (!cleanBot || !meta.chats || meta.chats.length === 0) continue
    const wt = botWorktreeByName.get(cleanBot)
    const defaultAgent = botAgentByName.get(cleanBot) || liveAgentByBot.get(cleanBot) || 'antigravity'

    for (const c of meta.chats) {
      if (c.closed === true) continue
      const bare = bareSessionId(c.id)
      if (!bare || liveBareIds.has(bare) || addedBareIds.has(bare)) continue
      if (isTidyUpBotChat(c.title, c.lastAsked)) continue

      const lastSaid = (c.lastSaid || '').trim()
      if (!lastSaid || SILENT_BOT_REPLY_RE.test(lastSaid)) continue

      const updatedAt =
        typeof c.lastActivityAt === 'number' && Number.isFinite(c.lastActivityAt) ? c.lastActivityAt : 0
      if (updatedAt <= 0 || nowMs - updatedAt > maxAgeMs) continue

      addedBareIds.add(bare)
      const isHome = Boolean(c.home === true || (meta.homeChatId && bareSessionId(meta.homeChatId) === bare))
      const rawTitle = (c.title || '').trim()
      const title = isHome
        ? '主聊天'
        : rawTitle && !isHomeActivityTitle(rawTitle)
          ? rawTitle
          : cleanBot
      const prompt = (c.lastAsked || '').trim() || undefined

      backfilled.push({
        id: bare,
        kind: 'chat',
        agent: defaultAgent,
        rawState: 'done',
        worktreeId: wt?.worktreeId || `bot:${cleanBot}`,
        workspace: cleanBot,
        repo: 'Bots',
        paneKey: '',
        title,
        lastAssistantMessage: lastSaid,
        updatedAt,
        activeChildCount: 0,
        hasLiveParent: false,
        isBotChat: true,
        ...(isHome ? { isHomeChat: true } : {}),
        botName: cleanBot,
        ...(prompt ? { prompt } : {}),
        isBackfilledBotChat: true
      })
    }
  }

  return backfilled.length > 0 ? [...liveSessions, ...backfilled] : [...liveSessions]
}

export type EnrichedLiveSession = LiveSession & {
  /** Number of unsettled active `background-task` records from `agent-session-domain.db`. */
  activeBgTaskCount?: number
  /** Compact single-line labels of currently active background tasks. */
  activeBgTaskLabels?: string[]
  /** Structured active background tasks (label, startedAt, kind). */
  activeBgTasks?: ActiveBgTaskItem[]
  /** True when collected via Fast Track (no fresh `worktree ps` / orchestration refresh). */
  partialSnapshot?: boolean
}

export type CollectedSessionOrigin = 'human' | 'bot_home' | 'bot_topic' | 'worker' | 'automation'

export interface CollectedSessionFact {
  id: string
  rawId: string
  kind: 'chat' | 'terminal'
  agent: string
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  botName?: string
  ownerBotName?: string
  activityTitle?: string
  activeToolName?: string
  openDispatchId?: string
  pendingQuestions?: NeedsYouQuestion[]
  taskSteps?: TaskStepItem[]
  activeBgTaskCount: number
  activeBgTaskLabels: string[]
  activeBgTasks?: ActiveBgTaskItem[]
  ownActiveChildCount: number
  activeWorkingItemCount?: number
  latestClosedItemAt?: number | null
  isTidyUp: boolean
  isHomeChat: boolean
  isBotChat: boolean
  isBackfilledBotChat: boolean
  isSupervisedWorker: boolean
  isDispatchedWorkerPrompt: boolean
  hadHumanInteraction: boolean
  rawState: RawAgentState
  stateStartedAt: number | null
  updatedAt: number
  prompt: string
  reply: string
  replyHash: string
  normalizedReplyHash: string
  turnFingerprint: string
  turnCompleted: boolean
  interruption: SessionInterruption | null
  /** The interrupted task was withdrawn, reassigned or finished elsewhere (`recoveryFacts.ts`). */
  superseded?: boolean
  userCancelled?: boolean
  origin: CollectedSessionOrigin
}

export interface CollectedProcessEdge {
  id: string
  parentSessionId: string
  childSessionId: string
  source: 'parent_pane_key' | 'activity_child_of' | 'ps_children'
  active: boolean
  createdAt: number | null
}

export interface CollectedOrchestrationEdge {
  id: string
  parentSessionId: string
  childSessionId: string
  runId: string | null
  dispatchId: string | null
  forMessageId?: string | null
  active: boolean
  createdAt: number | null
}

export interface CollectedCrossBotEdge {
  id: string
  sourceSessionId: string
  targetSessionId: string
  purpose: string | null
  rootKey: string | null
  depth: number | null
  answersRequest: string | null
  hasReply: boolean
  repliedAt: number | null
  endedAt: number | null
  threadLastAt?: number | null
  createdAt: number | null
  lastAt: number
}

export interface CollectedWorldFacts {
  capturedAt: number
  partialSnapshot: boolean
  rawSessions: CollectedSessionFact[]
  processEdges: CollectedProcessEdge[]
  orchestrationEdges: CollectedOrchestrationEdge[]
  crossBotEdges: CollectedCrossBotEdge[]
  needsYouItems: NeedsYouItem[]
  waitingExternalSessionIds: string[]
}

export interface CollectedSessionsResult {
  sessions: EnrichedLiveSession[]
  partialSnapshot: boolean
  capturedAt: number
  facts: CollectedWorldFacts
}

export interface BuildCollectedWorldFactsInput {
  capturedAt: number
  partialSnapshot: boolean
  sessions: readonly EnrichedLiveSession[]
  worktrees?: readonly RawPsWorktree[]
  workers?: readonly RawWorkerRow[]
  runs?: readonly RawRunRow[]
  inboxMessages?: readonly RawInboxMessage[]
  stickyRunCoordByRunId?: ReadonlyMap<string, string>
  botMetaByName?: ReadonlyMap<string, BotChatsMeta>
  dockDelegations?: readonly RawDockDelegation[]
  pendingBotAsks?: readonly RawPendingBotAsk[]
  activeDockWorkers?: readonly RawActiveDockWorkerFact[]
  botItemChatStates?: readonly RawBotItemChatState[]
  botItemClosedAtByChatId?: Readonly<Record<string, number>>
  enabledAutomationIds?: ReadonlySet<string> | readonly string[] | null
  needsYouItems?: readonly NeedsYouItem[]
  bgTasksBySessionId?: ReadonlyMap<string, SessionBackgroundTasksSummary>
  taskStepsBySessionId?: ReadonlyMap<string, TaskStepsLookupEntry | null>
  hadHumanInteractionBySessionId?: ReadonlyMap<string, boolean>
}

/**
 * Pure, bucket-free world-facts builder aligned with the `RawWorldSnapshot` domain contract.
 * Normalizes raw sessions, strong process/orchestration edges, raw cross-Bot causal edges,
 * Needs-you items, and external-wait signals without performing bucketing or silent card suppression.
 */
export function buildCollectedWorldFacts(input: BuildCollectedWorldFactsInput): CollectedWorldFacts {
  const capturedAt = Number.isFinite(input.capturedAt) ? input.capturedAt : Date.now()
  const partialSnapshot = Boolean(input.partialSnapshot)
  const worktrees = input.worktrees ?? []
  const workers = input.workers ?? []
  const runs = input.runs ?? []
  const inboxMessages = input.inboxMessages ?? []
  const stickyRunCoordByRunId = input.stickyRunCoordByRunId ?? new Map<string, string>()
  const botMetaByName = input.botMetaByName ?? new Map<string, BotChatsMeta>()
  const dockDelegations = input.dockDelegations ?? []
  const pendingBotAsks = input.pendingBotAsks ?? []
  const activeDockWorkers = input.activeDockWorkers ?? []
  const botItemChatStates = input.botItemChatStates ?? []
  const botItemClosedAtByChatId = input.botItemClosedAtByChatId ?? {}
  const enabledAutomationSet = toEnabledAutomationSet(input.enabledAutomationIds)
  const needsYouItems = [...(input.needsYouItems ?? [])]
  const bgTasksBySessionId = input.bgTasksBySessionId ?? new Map<string, SessionBackgroundTasksSummary>()
  const taskStepsBySessionId = input.taskStepsBySessionId ?? new Map<string, TaskStepsLookupEntry | null>()
  const hadHumanInteractionBySessionId = input.hadHumanInteractionBySessionId ?? new Map<string, boolean>()

  const psByPane = new Map<string, RawPsAgent>()
  const psBySessionId = new Map<string, RawPsAgent>()
  const botChatByPane = new Map<string, string>()
  const botChatBySessionId = new Map<string, string>()
  const ownerBotByPane = new Map<string, string>()
  const ownerBotBySessionId = new Map<string, string>()

  for (const w of worktrees) {
    const hasNonBotRepo = Boolean(w.repo && w.repo !== 'Bots')
    const isBotHomeWt =
      w.botHome === true || w.repo === 'Bots' || (w.botHome !== false && Boolean(w.bot) && !hasNonBotRepo)
    const botLabel = (w.bot || '').trim() || (w.repo === 'Bots' ? (w.displayName || '').trim() : '')
    for (const a of w.agents ?? []) {
      const aid = bareSessionId(a.orcaSessionId)
      if (a.paneKey) {
        psByPane.set(a.paneKey, a)
        if (botLabel) {
          if (isBotHomeWt) botChatByPane.set(a.paneKey, botLabel)
          else ownerBotByPane.set(a.paneKey, botLabel)
        }
      }
      if (aid) {
        psBySessionId.set(aid, a)
        if (botLabel) {
          if (isBotHomeWt) botChatBySessionId.set(aid, botLabel)
          else ownerBotBySessionId.set(aid, botLabel)
        }
      }
    }
  }

  const getBotMeta = (botName: string): BotChatsMeta | undefined => {
    const exact = botMetaByName.get(botName)
    if (exact) return exact
    const lower = botName.trim().toLowerCase()
    for (const [k, v] of botMetaByName.entries()) {
      if (k.trim().toLowerCase() === lower) return v
    }
    return undefined
  }

  const sessionById = new Map<string, EnrichedLiveSession>()
  const sessionByPane = new Map<string, EnrichedLiveSession>()
  const sessionsByBotName = new Map<string, EnrichedLiveSession[]>()
  for (const s of input.sessions) {
    const sid = bareSessionId(s.id)
    if (!sid) continue
    sessionById.set(sid, s)
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    if (paneKey) sessionByPane.set(paneKey, s)
    const botName =
      (s.isBotChat ? s.botName : undefined) ||
      (paneKey ? botChatByPane.get(paneKey) : undefined) ||
      botChatBySessionId.get(sid) ||
      (s.repo === 'Bots' ? s.workspace : undefined)
    if (botName) {
      const key = botName.trim().toLowerCase()
      let list = sessionsByBotName.get(key)
      if (!list) {
        list = []
        sessionsByBotName.set(key, list)
      }
      list.push(s)
    }
  }

  const resolveSessionIdFromPaneKey = (paneKey: string | null | undefined): string => {
    if (!paneKey) return ''
    const byPane = sessionByPane.get(paneKey)
    if (byPane) return bareSessionId(byPane.id)
    const byPs = psByPane.get(paneKey)
    if (byPs?.orcaSessionId) return bareSessionId(byPs.orcaSessionId)
    return extractSessionIdFromPaneKey(paneKey)
  }

  // 1. Strong process edges from `worktree ps` (`parentPaneKey`, `activity.childOf`, `ps.children`).
  const processEdgeMap = new Map<string, CollectedProcessEdge>()
  const upsertProcessEdge = (edge: CollectedProcessEdge): void => {
    if (!edge.parentSessionId || !edge.childSessionId || edge.parentSessionId === edge.childSessionId) return
    const key = `${edge.parentSessionId}->${edge.childSessionId}`
    const prev = processEdgeMap.get(key)
    const rank = (src: CollectedProcessEdge['source']): number =>
      src === 'parent_pane_key' ? 3 : src === 'activity_child_of' ? 2 : 1
    if (
      !prev ||
      rank(edge.source) > rank(prev.source) ||
      (rank(edge.source) === rank(prev.source) && edge.active && !prev.active)
    ) {
      processEdgeMap.set(key, edge)
    }
  }

  const processChildIds = new Set<string>()
  for (const w of worktrees) {
    for (const a of w.agents ?? []) {
      const childSid = bareSessionId(a.orcaSessionId) || resolveSessionIdFromPaneKey(a.paneKey)
      const createdAt =
        typeof a.stateStartedAt === 'number' && Number.isFinite(a.stateStartedAt) && a.stateStartedAt > 0
          ? a.stateStartedAt
          : null
      const childSess = childSid ? sessionById.get(childSid) : undefined
      const childActive =
        Boolean(childSess && (childSess.rawState === 'working' || childSess.rawState === 'waiting' || childSess.rawState === 'blocked')) ||
        ACTIVE_RUNNING_STATES.has((a.state || '').trim().toLowerCase()) ||
        ACTIVE_RUNNING_STATES.has((a.mainAgent?.state || '').trim().toLowerCase())

      if (childSid) {
        const directPane = (a.parentPaneKey || '').trim()
        const childOfPane = (a.activity?.childOf || '').trim()
        if (directPane) {
          const parentSid = resolveSessionIdFromPaneKey(directPane)
          if (parentSid && parentSid !== childSid) {
            processChildIds.add(childSid)
            upsertProcessEdge({
              id: `proc:parent_pane_key:${parentSid}->${childSid}`,
              parentSessionId: parentSid,
              childSessionId: childSid,
              source: 'parent_pane_key',
              active: childActive,
              createdAt
            })
          }
        } else if (childOfPane) {
          const parentSid = resolveSessionIdFromPaneKey(childOfPane)
          if (parentSid && parentSid !== childSid) {
            processChildIds.add(childSid)
            upsertProcessEdge({
              id: `proc:activity_child_of:${parentSid}->${childSid}`,
              parentSessionId: parentSid,
              childSessionId: childSid,
              source: 'activity_child_of',
              active: childActive,
              createdAt
            })
          }
        }
      }

      if (childSid && Array.isArray(a.children) && a.children.length > 0) {
        for (const ch of a.children) {
          const subSid =
            bareSessionId(ch.orcaSessionId) ||
            bareSessionId(ch.sessionId) ||
            resolveSessionIdFromPaneKey(ch.paneKey)
          if (!subSid || subSid === childSid) continue
          processChildIds.add(subSid)
          upsertProcessEdge({
            id: `proc:ps_children:${childSid}->${subSid}`,
            parentSessionId: childSid,
            childSessionId: subSid,
            source: 'ps_children',
            active: isChildActive(ch),
            createdAt
          })
        }
      }
    }
  }

  // 2. Strong orchestration edges from `worker-list`, `run-list`, `inbox`, `stickyRunCoordByRunId`, and worker preamble.
  const handleToSid = new Map<string, string>()
  const supervisedWorkerIds = new Set<string>()
  const ptyWorkerSessionIds = new Set<string>()
  const allWorkerRunIdsBySession = new Map<string, Set<string>>()
  const workerRowsBySessionAndRun = new Map<string, RawWorkerRow>()
  const openDispatchBySession = new Map<string, string>()

  const resolveBotHomeSid = (botName: string): string => {
    const key = botName.trim().toLowerCase()
    const meta = getBotMeta(botName)
    if (meta?.homeChatId) {
      const hid = bareSessionId(meta.homeChatId)
      if (hid && sessionById.has(hid)) return hid
    }
    const candidates = sessionsByBotName.get(key) ?? []
    const flagged = candidates.find((c) => c.isHomeChat)
    if (flagged) return bareSessionId(flagged.id)
    if (candidates.length === 1) return bareSessionId(candidates[0].id)
    return ''
  }

  const resolveBaseHandleSid = (handle: string | null | undefined): string => {
    if (!handle) return ''
    const clean = handle.trim()
    const sidMatch = clean.match(/^(?:chat:)?orca_session_id:([a-f0-9-]+)$/i)
    if (sidMatch) return sidMatch[1].toLowerCase()
    const botMatch = clean.match(/^bot:(.+)$/i)
    if (botMatch) return resolveBotHomeSid(botMatch[1])
    return ''
  }

  const isWorkerOfRun = (sid: string, runId: string): boolean => {
    const cleanRun = runId.replace(/^run:/i, '').trim().toLowerCase()
    if (!cleanRun) return false
    return Boolean(allWorkerRunIdsBySession.get(sid)?.has(cleanRun))
  }

  const registerHandleSid = (handle: string | null | undefined, sid: string): boolean => {
    if (!handle || !sid) return false
    const key = handle.trim().toLowerCase()
    if (!key || !isDynamicOrchestrationHandle(key)) return false
    if (key.startsWith('run:') && isWorkerOfRun(sid, key)) return false
    if (handleToSid.has(key)) return false
    handleToSid.set(key, sid)
    return true
  }

  const resolveHandleSid = (handle: string | null | undefined): string => {
    const base = resolveBaseHandleSid(handle)
    if (base) return base
    if (!handle) return ''
    return handleToSid.get(handle.trim().toLowerCase()) ?? ''
  }

  const registerWorker = (w: RawWorkerRow, sid: string): boolean => {
    let added = false
    supervisedWorkerIds.add(sid)
    const closed = isWorkerDispatchClosed(w)
    if (!closed) {
      const did = (w.dispatchId || w.resource?.ownerDispatchId || w.resource?.originDispatchId || '')
        .replace(/^dispatch:/i, '')
        .trim()
      if (did && (!openDispatchBySession.has(sid) || Boolean(w.dispatchId))) {
        openDispatchBySession.set(sid, did)
      }
    }
    const runKey = (w.runId || '').trim().toLowerCase()
    if (runKey) {
      let set = allWorkerRunIdsBySession.get(sid)
      if (!set) {
        set = new Set<string>()
        allWorkerRunIdsBySession.set(sid, set)
      }
      set.add(runKey)
      const pairKey = `${sid}|${runKey}`
      const prevRow = workerRowsBySessionAndRun.get(pairKey)
      if (!prevRow || (!closed && isWorkerDispatchClosed(prevRow))) {
        workerRowsBySessionAndRun.set(pairKey, w)
      }
      const runHandle = runKey.startsWith('run:') ? runKey : `run:${runKey}`
      if (handleToSid.get(runHandle) === sid) handleToSid.delete(runHandle)
    }
    for (const th of [w.agentTerminalHandle, w.resource?.terminalHandle, w.terminal]) {
      if (th && CLI_TERMINAL_HANDLE_RE.test(th.trim())) ptyWorkerSessionIds.add(sid)
      if (registerHandleSid(th, sid)) added = true
    }
    const inc = (w.resource?.endpointIncarnation || '').trim()
    if (inc && CLI_TERMINAL_INCARNATION_RE.test(inc)) ptyWorkerSessionIds.add(sid)
    for (const did of [
      w.dispatchId,
      w.resource?.originDispatchId,
      w.resource?.ownerDispatchId,
      ...(w.resource?.priorOwnerDispatchIds ?? [])
    ]) {
      const dh = normalizeDispatchHandle(did)
      if (dh && registerHandleSid(dh, sid)) added = true
    }
    return added
  }

  const preambleCoordBySid = new Map<string, string>()
  for (const s of input.sessions) {
    const sid = bareSessionId(s.id)
    if (!sid) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    if (ps?.activity?.foldedChild === true && (ps.parentPaneKey || ps.activity.childOf)) {
      supervisedWorkerIds.add(sid)
    }
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const coord = prompt ? parseCoordinatorSessionIdFromPreamble(prompt) : null
    if (coord && coord !== sid) preambleCoordBySid.set(sid, coord)
  }

  for (const w of workers) {
    const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
    if (incSid) registerWorker(w, incSid)
  }
  for (const m of inboxMessages) {
    const senderSid = resolveSessionIdFromPaneKey(m.sender_pane_key)
    if (senderSid && m.from_handle) registerHandleSid(m.from_handle, senderSid)
  }
  const msgById = new Map<string, RawInboxMessage>()
  for (const m of inboxMessages) {
    if (m.id) msgById.set(m.id, m)
  }
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false
    for (const w of workers) {
      const known =
        resolveHandleSid(w.agentTerminalHandle) ||
        resolveHandleSid(w.resource?.terminalHandle) ||
        resolveHandleSid(w.terminal) ||
        resolveHandleSid(normalizeDispatchHandle(w.dispatchId))
      if (known && registerWorker(w, known)) changed = true
    }
    for (const r of runs) {
      const runId = (r.id || '').trim().toLowerCase()
      if (!runId || !r.coordinator_handle) continue
      const coordSid = resolveHandleSid(r.coordinator_handle)
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      if (coordSid && registerHandleSid(runHandle, coordSid)) changed = true
    }
    for (const [workerSid, runIds] of allWorkerRunIdsBySession.entries()) {
      const ps = psBySessionId.get(workerSid)
      const parentPane = (ps?.parentPaneKey || ps?.activity?.childOf || '').trim()
      const authCoord = (parentPane ? resolveSessionIdFromPaneKey(parentPane) : '') || preambleCoordBySid.get(workerSid) || ''
      if (!authCoord || authCoord === workerSid) continue
      for (const runId of runIds) {
        const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
        if (registerHandleSid(runHandle, authCoord)) changed = true
      }
    }
    for (const m of inboxMessages) {
      const fromSid = resolveBaseHandleSid(m.from_handle)
      const toSid = resolveHandleSid(m.to_handle)
      if (!fromSid || !toSid || fromSid === toSid) continue
      const toRunIds = allWorkerRunIdsBySession.get(toSid)
      if (!toRunIds || toRunIds.size === 0) continue
      for (const runId of toRunIds) {
        const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
        if (registerHandleSid(runHandle, fromSid)) changed = true
      }
    }
    for (const m of inboxMessages) {
      if (!m.thread_id) continue
      const orig = msgById.get(m.thread_id)
      const isRootSelf = Boolean(m.id && m.thread_id === m.id) || orig === m
      const sameSender = Boolean(
        orig &&
          m.from_handle &&
          orig.from_handle &&
          m.from_handle.trim().toLowerCase() === orig.from_handle.trim().toLowerCase()
      )
      if (!orig || isRootSelf || sameSender) continue
      const responderSid = resolveHandleSid(m.from_handle) || resolveSessionIdFromPaneKey(m.sender_pane_key)
      if (responderSid && orig.to_handle && registerHandleSid(orig.to_handle, responderSid)) changed = true
      const origTargetSid = resolveHandleSid(orig.to_handle)
      if (origTargetSid && m.from_handle && registerHandleSid(m.from_handle, origTargetSid)) changed = true
    }
    for (const [runKey, coordSid] of stickyRunCoordByRunId.entries()) {
      const runHandle = runKey.startsWith('run:') ? runKey : `run:${runKey}`
      const cleanCoord = bareSessionId(coordSid)
      if (cleanCoord && registerHandleSid(runHandle, cleanCoord)) changed = true
    }
    if (!changed) break
  }

  const dockWorkerByDispatchId = new Map<string, RawActiveDockWorkerFact>()
  for (const dw of activeDockWorkers) {
    const did = (dw.dispatchId || '').trim()
    if (did && !dockWorkerByDispatchId.has(did)) {
      dockWorkerByDispatchId.set(did, dw)
    }
  }

  // Index authoritative `worker-list --full` rows by dispatchId and by resolved sessionId for liveness alignment.
  const workerRowByDispatchId = new Map<string, RawWorkerRow>()
  const workerRowBySessionId = new Map<string, RawWorkerRow>()
  for (const w of workers) {
    const closed = isWorkerDispatchClosed(w)
    for (const rawDid of [w.dispatchId, w.resource?.ownerDispatchId, w.resource?.originDispatchId]) {
      const did = (rawDid || '').replace(/^dispatch:/i, '').trim()
      if (!did) continue
      const prev = workerRowByDispatchId.get(did)
      if (!prev || (!closed && isWorkerDispatchClosed(prev))) {
        workerRowByDispatchId.set(did, w)
      }
    }
    const wSid =
      extractIncarnationSessionId(w.resource?.endpointIncarnation) ||
      resolveHandleSid(w.agentTerminalHandle) ||
      resolveHandleSid(w.resource?.terminalHandle) ||
      resolveHandleSid(w.terminal) ||
      resolveHandleSid(normalizeDispatchHandle(w.dispatchId))
    if (wSid) {
      const prev = workerRowBySessionId.get(wSid)
      if (!prev || (!closed && isWorkerDispatchClosed(prev))) {
        workerRowBySessionId.set(wSid, w)
      }
    }
  }

  // Pre-collect active `In progress` (`status='working'`) Bot items so worker liveness evaluation sees them.
  const activeWorkingItemCountByChatId = new Map<string, number>()
  const activeBotItemWaitOrBlockSet = new Set<string>()
  for (const row of botItemChatStates) {
    const cid = bareSessionId(row.chatId)
    if (!cid) continue
    const st = (row.status || '').trim().toLowerCase()
    if (st === 'working') {
      activeWorkingItemCountByChatId.set(cid, (activeWorkingItemCountByChatId.get(cid) ?? 0) + 1)
      activeBotItemWaitOrBlockSet.add(cid)
    } else if (st === 'needs_you' || st === 'needs-you') {
      activeBotItemWaitOrBlockSet.add(cid)
    }
  }

  const getChildSessionRuntimeSignal = (
    childSid: string,
    activeParentSids: ReadonlySet<string>
  ): WorkerActiveEvalInput['childSession'] => {
    const childSess = childSid ? sessionById.get(childSid) : undefined
    if (!childSess) return null
    const ps = (childSess.paneKey ? psByPane.get(childSess.paneKey) : undefined) ?? psBySessionId.get(childSid)
    const dbStepEntry = taskStepsBySessionId.get(childSid) ?? null
    const bgSummary = bgTasksBySessionId.get(childSid)
    const activeBgTaskCount =
      bgSummary?.activeBgTaskCount ??
      dbStepEntry?.activeBgTaskCount ??
      (typeof childSess.activeBgTaskCount === 'number' && Number.isFinite(childSess.activeBgTaskCount)
        ? childSess.activeBgTaskCount
        : 0)
    return {
      rawState: childSess.rawState,
      hasActivePsChildren: (ps?.children ?? []).some(isChildActive),
      activeBgTaskCount,
      activeWorkingItemCount: activeWorkingItemCountByChatId.get(childSid) ?? 0,
      hasActiveDescendants: activeParentSids.has(childSid)
    }
  }

  // Compute transitive active-descendant membership (parent -> idle middle worker -> active grandchild worker)
  // before adjudicating direct worker activity so multi-hop running trees are never demoted.
  const sessionsWithActiveWorkerDescendant = new Set<string>()
  for (let pass = 0; pass < 4; pass += 1) {
    let addedAny = false
    for (const [workerSid, runIds] of allWorkerRunIdsBySession.entries()) {
      for (const runId of runIds) {
        const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
        const coordSid = resolveHandleSid(runHandle)
        if (!coordSid || coordSid === workerSid || sessionsWithActiveWorkerDescendant.has(coordSid)) continue
        const row = workerRowsBySessionAndRun.get(`${workerSid}|${runId}`)
        const dispatchId =
          (row?.dispatchId || row?.resource?.ownerDispatchId || row?.resource?.originDispatchId || '')
            .replace(/^dispatch:/i, '')
            .trim() || null
        const dockMeta = dispatchId ? dockWorkerByDispatchId.get(dispatchId) : undefined
        const childSess = sessionById.get(workerSid)
        const dispatchedAt =
          dockMeta?.dispatchedAt && dockMeta.dispatchedAt > 0
            ? dockMeta.dispatchedAt
            : dockMeta?.changedAt && dockMeta.changedAt > 0
              ? dockMeta.changedAt
              : childSess?.stateStartedAt && childSess.stateStartedAt > 0
                ? childSess.stateStartedAt
                : null
        const isActive = isWorkerDispatchEffectivelyActive({
          dockState: dockMeta?.state,
          workerRow: row ?? null,
          childSession: getChildSessionRuntimeSignal(workerSid, sessionsWithActiveWorkerDescendant),
          dispatchedAt,
          now: capturedAt
        })
        if (isActive) {
          sessionsWithActiveWorkerDescendant.add(coordSid)
          addedAny = true
        }
      }
    }
    for (const dockWorker of activeDockWorkers) {
      const srcSid = bareSessionId(dockWorker.sourceSessionId)
      const dispatchId = (dockWorker.dispatchId || '').trim()
      const st = (dockWorker.state || '').trim().toLowerCase()
      if (!srcSid || !dispatchId || !st || TERMINAL_DOCK_WORKER_STATES.has(st)) continue
      if (sessionsWithActiveWorkerDescendant.has(srcSid)) continue
      const childSid = bareSessionId(dockWorker.childSessionId || '')
      const matchedRow =
        workerRowByDispatchId.get(dispatchId) ?? (childSid ? workerRowBySessionId.get(childSid) : undefined) ?? null
      const dockCreatedAt =
        dockWorker.dispatchedAt && dockWorker.dispatchedAt > 0
          ? dockWorker.dispatchedAt
          : dockWorker.changedAt > 0
            ? dockWorker.changedAt
            : null
      const isActive = isWorkerDispatchEffectivelyActive({
        dockState: st,
        workerRow: matchedRow,
        childSession: childSid ? getChildSessionRuntimeSignal(childSid, sessionsWithActiveWorkerDescendant) : null,
        dispatchedAt: dockCreatedAt,
        now: capturedAt
      })
      if (isActive) {
        sessionsWithActiveWorkerDescendant.add(srcSid)
        addedAny = true
      }
    }
    if (!addedAny) break
  }

  const orchestrationEdgeMap = new Map<string, CollectedOrchestrationEdge>()
  const upsertOrchEdge = (edge: CollectedOrchestrationEdge): void => {
    if (!edge.parentSessionId || !edge.childSessionId || edge.parentSessionId === edge.childSessionId) return
    const key = `${edge.parentSessionId}->${edge.childSessionId}:${edge.runId || edge.dispatchId || 'preamble'}`
    const prev = orchestrationEdgeMap.get(key)
    if (!prev || (edge.active && !prev.active)) {
      orchestrationEdgeMap.set(key, edge)
    }
  }

  for (const [workerSid, runIds] of allWorkerRunIdsBySession.entries()) {
    for (const runId of runIds) {
      const runHandle = runId.startsWith('run:') ? runId : `run:${runId}`
      const coordSid = resolveHandleSid(runHandle)
      if (!coordSid || coordSid === workerSid) continue
      const row = workerRowsBySessionAndRun.get(`${workerSid}|${runId}`)
      const dispatchId =
        (row?.dispatchId || row?.resource?.ownerDispatchId || row?.resource?.originDispatchId || '')
          .replace(/^dispatch:/i, '')
          .trim() || null
      const dockMeta = dispatchId ? dockWorkerByDispatchId.get(dispatchId) : undefined
      const childSess = sessionById.get(workerSid)
      const createdAt =
        dockMeta?.dispatchedAt && dockMeta.dispatchedAt > 0
          ? dockMeta.dispatchedAt
          : childSess?.stateStartedAt && childSess.stateStartedAt > 0
            ? childSess.stateStartedAt
            : dockMeta?.changedAt && dockMeta.changedAt > 0
              ? dockMeta.changedAt
              : childSess?.updatedAt && childSess.updatedAt > 0
                ? childSess.updatedAt
                : null
      const dispatchedAtForGrace =
        dockMeta?.dispatchedAt && dockMeta.dispatchedAt > 0
          ? dockMeta.dispatchedAt
          : dockMeta?.changedAt && dockMeta.changedAt > 0
            ? dockMeta.changedAt
            : childSess?.stateStartedAt && childSess.stateStartedAt > 0
              ? childSess.stateStartedAt
              : null
      const active = row
        ? isWorkerDispatchEffectivelyActive({
            dockState: dockMeta?.state,
            workerRow: row,
            childSession: getChildSessionRuntimeSignal(workerSid, sessionsWithActiveWorkerDescendant),
            dispatchedAt: dispatchedAtForGrace,
            now: capturedAt
          })
        : false
      upsertOrchEdge({
        id: `orch:${runId}:${dispatchId || workerSid}`,
        parentSessionId: coordSid,
        childSessionId: workerSid,
        runId,
        dispatchId,
        ...(dockMeta?.forMessageId ? { forMessageId: dockMeta.forMessageId } : {}),
        active,
        createdAt
      })
    }
  }
  for (const [workerSid, coordSid] of preambleCoordBySid.entries()) {
    const alreadyCovered = [...orchestrationEdgeMap.values()].some(
      (e) => e.parentSessionId === coordSid && e.childSessionId === workerSid
    )
    if (alreadyCovered) continue
    const childSess = sessionById.get(workerSid)
    const active = Boolean(
      childSess && (childSess.rawState === 'working' || childSess.rawState === 'waiting' || childSess.rawState === 'blocked')
    )
    const dispatchId = openDispatchBySession.get(workerSid) ?? childSess?.openDispatchId ?? null
    const dockMeta = dispatchId ? dockWorkerByDispatchId.get(dispatchId) : undefined
    upsertOrchEdge({
      id: `orch:preamble:${coordSid}->${workerSid}`,
      parentSessionId: coordSid,
      childSessionId: workerSid,
      runId: null,
      dispatchId,
      ...(dockMeta?.forMessageId ? { forMessageId: dockMeta.forMessageId } : {}),
      active,
      createdAt:
        dockMeta?.dispatchedAt && dockMeta.dispatchedAt > 0
          ? dockMeta.dispatchedAt
          : childSess?.stateStartedAt && childSess.stateStartedAt > 0
            ? childSess.stateStartedAt
            : childSess?.updatedAt && childSess.updatedAt > 0
              ? childSess.updatedAt
              : null
    })
  }

  // Supplement active orchestration worker edges and direct active worker counts from Orca's native
  // `worker_dock_facts` (+ `worker_terminal_resources` + `dispatch_contexts`), aligned with real worker activity
  // so paused idle workers (`state='ready'`, `activity='idle'`) preserve static parent-child edges (`active: false`)
  // without locking their parent conversation in Working.
  const directActiveDockDispatchesBySource = new Map<string, Set<string>>()
  const directActiveDockMetaBySource = new Map<string, RawActiveDockWorkerFact[]>()
  for (const dockWorker of activeDockWorkers) {
    const srcSid = bareSessionId(dockWorker.sourceSessionId)
    const dispatchId = (dockWorker.dispatchId || '').trim()
    const st = (dockWorker.state || '').trim().toLowerCase()
    if (!srcSid || !dispatchId || !st || TERMINAL_DOCK_WORKER_STATES.has(st)) continue
    const childSid = bareSessionId(dockWorker.childSessionId || '')
    const dockCreatedAt =
      dockWorker.dispatchedAt && dockWorker.dispatchedAt > 0
        ? dockWorker.dispatchedAt
        : dockWorker.changedAt > 0
          ? dockWorker.changedAt
          : null
    const matchedRow =
      workerRowByDispatchId.get(dispatchId) ?? (childSid ? workerRowBySessionId.get(childSid) : undefined) ?? null
    const isActive = isWorkerDispatchEffectivelyActive({
      dockState: st,
      workerRow: matchedRow,
      childSession: childSid ? getChildSessionRuntimeSignal(childSid, sessionsWithActiveWorkerDescendant) : null,
      dispatchedAt: dockCreatedAt,
      now: capturedAt
    })

    if (isActive) {
      let dispSet = directActiveDockDispatchesBySource.get(srcSid)
      if (!dispSet) {
        dispSet = new Set<string>()
        directActiveDockDispatchesBySource.set(srcSid, dispSet)
      }
      if (!dispSet.has(dispatchId)) {
        dispSet.add(dispatchId)
        let metaList = directActiveDockMetaBySource.get(srcSid)
        if (!metaList) {
          metaList = []
          directActiveDockMetaBySource.set(srcSid, metaList)
        }
        metaList.push(dockWorker)
      }
    }

    if (childSid && childSid !== srcSid) {
      const existingEdge = [...orchestrationEdgeMap.values()].find(
        (e) => e.parentSessionId === srcSid && e.childSessionId === childSid && (isActive ? e.active : true)
      )
      if (existingEdge) {
        if (!existingEdge.forMessageId && dockWorker.forMessageId) {
          existingEdge.forMessageId = dockWorker.forMessageId
        }
        if (
          dockWorker.dispatchedAt &&
          dockWorker.dispatchedAt > 0 &&
          (!existingEdge.createdAt || dockWorker.dispatchedAt < existingEdge.createdAt)
        ) {
          existingEdge.createdAt = dockWorker.dispatchedAt
        }
      } else {
        upsertOrchEdge({
          id: `orch:dock:${dispatchId}`,
          parentSessionId: srcSid,
          childSessionId: childSid,
          runId: null,
          dispatchId,
          ...(dockWorker.forMessageId ? { forMessageId: dockWorker.forMessageId } : {}),
          active: isActive,
          createdAt: dockCreatedAt
        })
      }
    }
  }

  // 3. Raw cross-Bot soft edges from `orchestration.db` (unfiltered, preserving full causal topology).
  const crossBotEdges: CollectedCrossBotEdge[] = []
  const seenCrossBotIds = new Set<string>()
  for (const raw of dockDelegations) {
    const src = bareSessionId(raw.source)
    const tgt = bareSessionId(raw.target)
    if (!src || !tgt || src === tgt) continue
    const lastAt = typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) ? raw.lastAt : 0
    const id = (raw.messageId || '').trim() || `dock:${src}->${tgt}:${lastAt}`
    if (seenCrossBotIds.has(id)) continue
    seenCrossBotIds.add(id)
    const endedAt =
      typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt) && raw.endedAt > 0 ? raw.endedAt : null
    const repliedAt =
      typeof raw.repliedAt === 'number' && Number.isFinite(raw.repliedAt) && raw.repliedAt > 0 ? raw.repliedAt : null
    const threadLastAt =
      typeof raw.threadLastAt === 'number' && Number.isFinite(raw.threadLastAt) && raw.threadLastAt > 0
        ? raw.threadLastAt
        : null
    const createdAt =
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) && raw.createdAt > 0
        ? raw.createdAt
        : lastAt > 0
          ? lastAt
          : null
    crossBotEdges.push({
      id,
      sourceSessionId: src,
      targetSessionId: tgt,
      purpose: (raw.purpose || raw.msgType || '').trim() || null,
      rootKey: (raw.rootKey || '').trim() || null,
      depth: parseOptionalInt(raw.depth),
      answersRequest: (raw.answersRequest || '').trim() || null,
      hasReply: Boolean(raw.hasReply),
      repliedAt,
      endedAt,
      ...(threadLastAt != null ? { threadLastAt } : {}),
      createdAt,
      lastAt
    })
  }

  // Transitive fallback for off-window delegated targets: when an un-ended cross-Bot `handoff` points to
  // an intermediate Bot session NOT present in the current `sessionById` window, propagate ONLY matching
  // (forMessageId-matched or post-handoff) live `worker_dock_facts` upward so pre-existing unrelated workers
  // on a multiplexed off-window Home Chat never contaminate the caller's `ownActiveChildCount`.
  const OFF_WINDOW_TIME_SKEW_MS = 2_000
  const offWindowDelegatedDispatchesBySource = new Map<string, Set<string>>()
  if (directActiveDockMetaBySource.size > 0 && crossBotEdges.length > 0) {
    const activeHandoffEdgesByTarget = new Map<string, CollectedCrossBotEdge[]>()
    for (const edge of crossBotEdges) {
      if (!isCrossBotEdgeOpenForPropagation(edge)) continue
      if (sessionById.has(edge.targetSessionId)) continue
      let list = activeHandoffEdgesByTarget.get(edge.targetSessionId)
      if (!list) {
        list = []
        activeHandoffEdgesByTarget.set(edge.targetSessionId, list)
      }
      list.push(edge)
    }
    if (activeHandoffEdgesByTarget.size > 0) {
      for (const [workerOwnerSid, workerList] of directActiveDockMetaBySource.entries()) {
        if (sessionById.has(workerOwnerSid)) continue
        const queue: Array<{ sid: string; workers: RawActiveDockWorkerFact[] }> = [
          { sid: workerOwnerSid, workers: workerList }
        ]
        const visitedEdges = new Set<string>()
        while (queue.length > 0) {
          const { sid: cur, workers: curWorkers } = queue.shift()!
          const edges = activeHandoffEdgesByTarget.get(cur)
          if (!edges) continue
          for (const edge of edges) {
            const edgeKey = `${edge.sourceSessionId}->${edge.targetSessionId}:${edge.id}`
            if (visitedEdges.has(edgeKey)) continue
            visitedEdges.add(edgeKey)
            const edgeCreatedAt = edge.createdAt ?? edge.lastAt ?? 0
            const eligible = curWorkers.filter((w) => {
              if (w.forMessageId) return w.forMessageId === edge.id
              const wCreatedAt = w.dispatchedAt && w.dispatchedAt > 0 ? w.dispatchedAt : w.changedAt
              if (edgeCreatedAt > 0 && wCreatedAt > 0 && wCreatedAt < edgeCreatedAt - OFF_WINDOW_TIME_SKEW_MS) {
                return false
              }
              return true
            })
            if (eligible.length === 0) continue
            if (sessionById.has(edge.sourceSessionId)) {
              let set = offWindowDelegatedDispatchesBySource.get(edge.sourceSessionId)
              if (!set) {
                set = new Set<string>()
                offWindowDelegatedDispatchesBySource.set(edge.sourceSessionId, set)
              }
              for (const w of eligible) set.add(w.dispatchId)
            } else {
              queue.push({ sid: edge.sourceSessionId, workers: eligible })
            }
          }
        }
      }
    }
  }

  // 4. (Active `In progress` Bot items were pre-collected above before worker liveness evaluation.)

  // 5. Normalized raw session facts (no bucketing, no suppression).
  // Built before evaluating `waiting` Bot items so `isLiveWaitingBotItem` uses authoritative
  // `hadHumanInteraction`, `normalizedReplyHash`, `activeBgTaskCount`, and `ownActiveChildCount`.
  const rawSessions: CollectedSessionFact[] = []
  const rawSessionFactById = new Map<string, CollectedSessionFact>()
  for (const s of input.sessions) {
    const sid = bareSessionId(s.id)
    if (!sid) continue
    const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySessionId.get(sid)
    const paneKey = s.paneKey || ps?.paneKey || ''
    const botName =
      (s.isBotChat ? s.botName : undefined) ||
      (paneKey ? botChatByPane.get(paneKey) : undefined) ||
      botChatBySessionId.get(sid) ||
      (s.repo === 'Bots' ? s.workspace : undefined)
    const ownerBotName =
      s.ownerBotName ||
      (paneKey ? ownerBotByPane.get(paneKey) : undefined) ||
      ownerBotBySessionId.get(sid) ||
      undefined
    const isBotChat = Boolean(botName)
    const botMeta = botName ? getBotMeta(botName) : undefined
    const activityTitle = (ps?.activity?.title || '').trim() || s.activityTitle || undefined
    const isHomeChat =
      isBotChat &&
      Boolean(
        (botMeta?.homeChatId && bareSessionId(botMeta.homeChatId) === sid) ||
          isHomeActivityTitle(activityTitle) ||
          s.isHomeChat
      )
    const prompt = (ps?.prompt ?? s.prompt ?? '').trim()
    const reply = (s.lastAssistantMessage || '').trim()
    const replyHash = isSilentReply(reply) ? '' : hashText(reply)
    const normalizedReplyHash = normalizeReplyHash(reply)
    const dbStepEntry = taskStepsBySessionId.get(sid) ?? null
    const bgSummary = bgTasksBySessionId.get(sid)
    const activeBgTaskCount =
      bgSummary?.activeBgTaskCount ??
      dbStepEntry?.activeBgTaskCount ??
      (typeof s.activeBgTaskCount === 'number' && Number.isFinite(s.activeBgTaskCount) ? s.activeBgTaskCount : 0)
    const activeBgTaskLabels =
      activeBgTaskCount > 0
        ? (bgSummary?.activeBgTaskLabels ??
            dbStepEntry?.activeBgTaskLabels ??
            (Array.isArray(s.activeBgTaskLabels) ? [...s.activeBgTaskLabels] : []))
        : []
    const activeBgTasks =
      activeBgTaskCount > 0
        ? (bgSummary?.activeBgTasks ??
            dbStepEntry?.activeBgTasks ??
            (Array.isArray(s.activeBgTasks) ? s.activeBgTasks.map((item) => ({ ...item })) : []))
        : []
    const ownActiveChildCount = Math.max(
      (ps?.children ?? []).filter(isChildActive).length,
      directActiveDockDispatchesBySource.get(sid)?.size ?? 0,
      offWindowDelegatedDispatchesBySource.get(sid)?.size ?? 0
    )
    const isSupervisedWorker = Boolean(s.isSupervisedWorker || supervisedWorkerIds.has(sid))
    const isDispatchedWorkerPrompt = Boolean(s.isDispatchedWorkerPrompt || (prompt && isOrcaWorkerPreamble(prompt)))
    const isAutomationRun = Boolean(s.isAutomationRun || dbStepEntry?.latestPromptIsAutomation)
    const isBackfilledBotChat = Boolean(s.isBackfilledBotChat)
    const isTidyUp = isTidyUpBotChat({
      title: s.title,
      activityTitle,
      prompt
    })
    const parsedMail = prompt ? parseInterAgentPrompt(prompt) : null
    const computedTurnFp = computeHomeChatTurnFingerprint({
      prompt,
      lastAssistantMessage: reply,
      isAutomationRun,
      promptMailType: parsedMail?.mailType ?? s.promptMailType,
      isDispatchedWorkerPrompt
    })
    const turnFingerprint = computedTurnFp || normalizedReplyHash || ''
    const inferredHumanInteraction = Boolean(
      prompt &&
        !parsedMail &&
        !isDispatchedWorkerPrompt &&
        !isAutomationRun &&
        !s.isAgentLaunchedDelegation &&
        // A bare「继续」resumes the same task; it does not take the subtask away from its parent.
        !isBareContinueText(prompt) &&
        !isNonOwnerTurnPrompt(prompt)
    )
    const hadHumanInteraction = hadHumanInteractionBySessionId.has(sid)
      ? Boolean(hadHumanInteractionBySessionId.get(sid))
      : inferredHumanInteraction
    const stateStartedAtRaw =
      typeof ps?.stateStartedAt === 'number' && Number.isFinite(ps.stateStartedAt)
        ? ps.stateStartedAt
        : typeof s.stateStartedAt === 'number' && Number.isFinite(s.stateStartedAt)
          ? s.stateStartedAt
          : null
    const psOutcome = (ps?.mainAgent?.outcome || '').trim().toLowerCase()
    const dbOutcome = (dbStepEntry?.turnOutcome || '').trim().toLowerCase()
    const turnCompleted =
      Boolean(psOutcome || dbOutcome) ||
      (s.rawState === 'done' && activeBgTaskCount === 0 && ownActiveChildCount === 0)
    const origin: CollectedSessionOrigin = isAutomationRun
      ? 'automation'
      : isBotChat && isHomeChat
        ? 'bot_home'
        : isBotChat
          ? 'bot_topic'
          : isSupervisedWorker || isDispatchedWorkerPrompt || processChildIds.has(sid)
            ? 'worker'
            : 'human'
    const resolvedKind = resolveAgentSessionKind({
      rawKind: s.kind,
      paneKey,
      isBotChat,
      structuredHostOwned: ps?.structuredHostOwned,
      hasPtyWorkerHandle: ptyWorkerSessionIds.has(sid)
    })

    const fact: CollectedSessionFact = {
      id: sid,
      rawId: s.id,
      kind: resolvedKind,
      agent: s.agent,
      worktreeId: s.worktreeId,
      workspace: s.workspace,
      repo: s.repo,
      paneKey,
      title: s.title,
      ...(botName ? { botName } : {}),
      ...(ownerBotName ? { ownerBotName } : {}),
      ...(activityTitle ? { activityTitle } : {}),
      ...(s.activeToolName ? { activeToolName: s.activeToolName } : {}),
      ...(openDispatchBySession.get(sid) || s.openDispatchId
        ? { openDispatchId: openDispatchBySession.get(sid) || s.openDispatchId }
        : {}),
      ...(s.pendingQuestions && s.pendingQuestions.length > 0 ? { pendingQuestions: s.pendingQuestions } : {}),
      ...(s.taskSteps && s.taskSteps.length > 0 ? { taskSteps: s.taskSteps } : {}),
      activeBgTaskCount,
      activeBgTaskLabels,
      ...(activeBgTasks.length > 0 ? { activeBgTasks } : {}),
      ownActiveChildCount,
      ...((activeWorkingItemCountByChatId.get(sid) ?? 0) > 0
        ? { activeWorkingItemCount: activeWorkingItemCountByChatId.get(sid)! }
        : {}),
      ...(botItemClosedAtByChatId[sid] && botItemClosedAtByChatId[sid] > 0
        ? { latestClosedItemAt: botItemClosedAtByChatId[sid] }
        : {}),
      isTidyUp,
      isHomeChat,
      isBotChat,
      isBackfilledBotChat,
      isSupervisedWorker,
      isDispatchedWorkerPrompt,
      hadHumanInteraction,
      rawState: s.rawState,
      stateStartedAt: stateStartedAtRaw,
      updatedAt: typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : 0,
      prompt,
      reply,
      replyHash,
      normalizedReplyHash,
      turnFingerprint,
      turnCompleted,
      interruption: s.interruption ?? null,
      ...(s.userCancelled ? { userCancelled: true } : {}),
      origin
    }
    rawSessions.push(fact)
    rawSessionFactById.set(sid, fact)
  }

  // 6. External wait session IDs from validated `bot-items.sqlite` (`status='waiting'`),
  //    off-window active `working` Bot items, and unanswered `open_bot_requests`.
  const waitingExternalSet = new Set<string>()
  const factsDockTargetByMsgId = new Map<string, string>()
  for (const d of dockDelegations) {
    const mid = (d.messageId || '').trim()
    const tgt = bareSessionId(d.target)
    if (mid && tgt) factsDockTargetByMsgId.set(mid, tgt)
  }
  const factsActiveChildrenByParent = new Map<string, Set<string>>()
  const linkFactsActiveChild = (p: string, c: string): void => {
    if (!p || !c || p === c) return
    let set = factsActiveChildrenByParent.get(p)
    if (!set) {
      set = new Set<string>()
      factsActiveChildrenByParent.set(p, set)
    }
    set.add(c)
  }
  for (const e of processEdgeMap.values()) {
    if (e.active) linkFactsActiveChild(e.parentSessionId, e.childSessionId)
  }
  for (const e of orchestrationEdgeMap.values()) {
    if (e.active) linkFactsActiveChild(e.parentSessionId, e.childSessionId)
  }
  const knownHomeChatIds = new Set<string>()
  for (const meta of botMetaByName.values()) {
    const h = bareSessionId(meta.homeChatId || '')
    if (h) knownHomeChatIds.add(h)
  }
  const isDedicatedActiveCrossBotTarget = (targetSid: string): boolean => {
    const fact = rawSessionFactById.get(targetSid)
    if (fact) {
      if (!fact.isBotChat || fact.isHomeChat || fact.hadHumanInteraction || fact.origin !== 'bot_topic') {
        return false
      }
      return (
        fact.rawState === 'working' ||
        fact.ownActiveChildCount > 0 ||
        fact.activeBgTaskCount > 0 ||
        (fact.activeWorkingItemCount ?? 0) > 0
      )
    }
    if (knownHomeChatIds.has(targetSid)) return false
    return (
      (directActiveDockDispatchesBySource.get(targetSid)?.size ?? 0) > 0 ||
      (activeWorkingItemCountByChatId.get(targetSid) ?? 0) > 0
    )
  }
  for (const e of crossBotEdges) {
    if (
      e.endedAt == null ||
      ((e.purpose === 'handoff' || e.purpose === 'question') && isDedicatedActiveCrossBotTarget(e.targetSessionId))
    ) {
      linkFactsActiveChild(e.sourceSessionId, e.targetSessionId)
    }
  }
  const factsActiveDispatchIds = new Set<string>()
  for (const e of orchestrationEdgeMap.values()) {
    if (e.active && e.dispatchId) factsActiveDispatchIds.add(e.dispatchId)
  }
  for (const set of directActiveDockDispatchesBySource.values()) {
    for (const did of set) factsActiveDispatchIds.add(did)
  }
  for (const w of workers) {
    const st = (w.state || '').trim().toLowerCase()
    if (!st || TERMINAL_DOCK_WORKER_STATES.has(st)) continue
    if (!isWorkerActivelyRunning(w)) continue
    const did = (w.dispatchId || '').trim()
    if (did) factsActiveDispatchIds.add(did)
  }
  const hasDispatchInventory =
    workers.length > 0 || activeDockWorkers.length > 0 || orchestrationEdgeMap.size > 0

  for (const row of botItemChatStates) {
    const cid = bareSessionId(row.chatId)
    if (!cid) continue
    const st = (row.status || '').trim().toLowerCase()
    if (st !== 'waiting') continue
    const fact = rawSessionFactById.get(cid)
    const hasChildOrCrossBotEdge = (factsActiveChildrenByParent.get(cid)?.size ?? 0) > 0
    const isLive = isLiveWaitingBotItem(row, {
      enabledAutomationIds: enabledAutomationSet,
      activeDispatchIds: hasDispatchInventory ? factsActiveDispatchIds : null,
      hasActiveExecutionSupport:
        hasChildOrCrossBotEdge ||
        (fact ? fact.activeBgTaskCount > 0 || fact.ownActiveChildCount > 0 : false),
      session: fact
        ? {
            rawState: fact.rawState,
            turnCompleted: fact.turnCompleted,
            activeBgTaskCount: fact.activeBgTaskCount,
            ownActiveChildCount: fact.ownActiveChildCount,
            hadHumanInteraction: fact.hadHumanInteraction,
            isNonOwnerTurn:
              fact.origin === 'automation' ||
              fact.origin === 'worker' ||
              Boolean(fact.prompt && isNonOwnerTurnPrompt(fact.prompt)),
            normalizedReplyHash: fact.normalizedReplyHash,
            updatedAt: fact.updatedAt
          }
        : null
    })
    if (isLive) {
      waitingExternalSet.add(cid)
      activeBotItemWaitOrBlockSet.add(cid)
    }
  }
  // Off-window cross-Bot (`handoff`/`question`) child holding an active `working` Bot item keeps in-window parent live.
  if (activeWorkingItemCountByChatId.size > 0 && crossBotEdges.length > 0) {
    for (const edge of crossBotEdges) {
      const canPropagateOffWindow =
        isCrossBotEdgeOpenForPropagation(edge) ||
        ((edge.purpose === 'handoff' || edge.purpose === 'question') && !knownHomeChatIds.has(edge.targetSessionId))
      if (!canPropagateOffWindow) continue
      if (sessionById.has(edge.targetSessionId)) continue
      if (!sessionById.has(edge.sourceSessionId)) continue
      if ((activeWorkingItemCountByChatId.get(edge.targetSessionId) ?? 0) > 0) {
        waitingExternalSet.add(edge.sourceSessionId)
      }
    }
  }
  const isFactsTargetSubtreeActive = (rootSid: string): boolean => {
    const visited = new Set<string>()
    const queue: string[] = [rootSid]
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (visited.has(cur)) continue
      visited.add(cur)
      const sess = sessionById.get(cur)
      if (sess && (sess.rawState === 'working' || sess.rawState === 'blocked' || sess.rawState === 'waiting')) {
        return true
      }
      if (activeBotItemWaitOrBlockSet.has(cur)) return true
      if ((directActiveDockDispatchesBySource.get(cur)?.size ?? 0) > 0) return true
      if ((offWindowDelegatedDispatchesBySource.get(cur)?.size ?? 0) > 0) return true
      const ps = sess ? (sess.paneKey ? psByPane.get(sess.paneKey) : undefined) ?? psBySessionId.get(cur) : undefined
      if ((ps?.children ?? []).some(isChildActive)) return true
      const bgCount =
        bgTasksBySessionId.get(cur)?.activeBgTaskCount ??
        taskStepsBySessionId.get(cur)?.activeBgTaskCount ??
        (typeof sess?.activeBgTaskCount === 'number' && Number.isFinite(sess.activeBgTaskCount)
          ? sess.activeBgTaskCount
          : 0)
      if (bgCount > 0 || (sess?.activeChildCount ?? 0) > 0) return true
      const children = factsActiveChildrenByParent.get(cur)
      if (children) {
        for (const ch of children) {
          if (!visited.has(ch)) queue.push(ch)
        }
      }
    }
    return false
  }
  for (const raw of pendingBotAsks) {
    const rawFrom = (raw.fromHandle || '').trim()
    if (!rawFrom || rawFrom.toLowerCase().startsWith('plugin:')) continue
    const fromSid = bareSessionId(rawFrom)
    if (!fromSid) continue
    if ((raw.outcome || '').trim()) continue
    if (raw.hasReplyMessage || raw.hasAnsweringRequest) continue
    const purpose = (raw.purpose || '').trim().toLowerCase()
    const msgType = (raw.msgType || '').trim().toLowerCase()
    const effKind = purpose || msgType
    if (effKind !== 'question' && effKind !== 'handoff') continue
    if (msgType && msgType !== 'question' && msgType !== 'handoff') continue
    if (effKind === 'handoff' && (raw.answersRequest || '').trim()) continue
    const createdAtMs = parseSqliteTimestampMs(raw.createdAt)
    if (createdAtMs > 0 && capturedAt - createdAtMs > PENDING_BOT_ASK_MAX_AGE_MS) continue
    if (
      isStalePendingBotAskToIdleTarget({
        raw,
        fromSid,
        createdAtMs,
        nowMs: capturedAt,
        dockDelegations,
        resolveTargetSid: (ask) => {
          const direct = resolveHandleSid(ask.toHandle) || extractSessionIdFromPrefixedHandle(ask.toHandle, 'orca_session_id:')
          if (direct) return direct
          const mid = (ask.messageId || '').trim()
          return mid ? factsDockTargetByMsgId.get(mid) ?? '' : ''
        },
        getTargetUpdatedAt: (tid) => {
          const ts = sessionById.get(tid)
          return ts ? (typeof ts.updatedAt === 'number' && Number.isFinite(ts.updatedAt) ? ts.updatedAt : 0) : null
        },
        isTargetSubtreeActive: isFactsTargetSubtreeActive
      })
    ) {
      continue
    }
    waitingExternalSet.add(fromSid)
  }

  return {
    capturedAt,
    partialSnapshot,
    rawSessions,
    processEdges: [...processEdgeMap.values()],
    orchestrationEdges: [...orchestrationEdgeMap.values()],
    crossBotEdges,
    needsYouItems,
    waitingExternalSessionIds: [...waitingExternalSet].sort()
  }
}

export interface InstalledPluginListRow {
  pluginKey?: string
  status?: string
  isDev?: boolean
  panels?: readonly { id?: string }[]
  source?: { kind?: string; reference?: string | null }
}

const PLUGIN_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i
const PLUGIN_HASH_SEGMENT_PATTERN = /^(?:[0-9a-f]{16,64}|current)$/i
const PLUGIN_KEY_CACHE_TTL_MS = 5 * 60 * 1000

export function isValidPluginKey(value: string | null | undefined): boolean {
  const clean = (value || '').trim()
  return PLUGIN_KEY_PATTERN.test(clean)
}

export function extractPluginKeyFromPanelCallerId(callerId: string | null | undefined): string | null {
  const clean = (callerId || '').trim()
  if (!clean) return null
  const m = clean.match(/^plugin:([^/]+)\//i)
  if (m && isValidPluginKey(m[1])) return m[1]
  return null
}

export function moduleUrlToFilePath(moduleUrl: string | null | undefined): string | null {
  const raw = (moduleUrl || '').trim()
  if (!raw) return null
  if (/^file:/i.test(raw)) {
    try {
      return fileURLToPath(raw)
    } catch {
      const stripped = raw.replace(/^file:\/\//i, '')
      try {
        return decodeURIComponent(stripped)
      } catch {
        return stripped
      }
    }
  }
  return raw
}

export function extractPluginKeyFromModuleUrl(moduleUrl: string | null | undefined): string | null {
  const filePath = moduleUrlToFilePath(moduleUrl)
  if (!filePath) return null
  const segments = filePath.split(/[\\/]+/).filter(Boolean)
  for (let i = segments.length - 3; i >= 0; i -= 1) {
    if (segments[i].toLowerCase() !== 'plugins') continue
    const candidate = segments[i + 1]
    const versionSeg = segments[i + 2]
    if (isValidPluginKey(candidate) && PLUGIN_HASH_SEGMENT_PATTERN.test(versionSeg)) {
      return candidate
    }
  }
  return null
}

function normalizePathForCompare(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function selectBoardProPluginKeyFromList(
  plugins: readonly InstalledPluginListRow[],
  moduleFilePath?: string | null,
  panelId = 'board-pro'
): string | null {
  const normalizedModulePath = moduleFilePath ? normalizePathForCompare(moduleFilePath) : ''
  let bestKey: string | null = null
  let bestScore = -1
  for (const p of plugins) {
    const key = (p.pluginKey || '').trim()
    if (!isValidPluginKey(key)) continue
    const hasPanel = Boolean(p.panels?.some((panel) => panel?.id === panelId))
    const matchesKeySuffix = key.toLowerCase().endsWith(`.${panelId.toLowerCase()}`)
    if (!hasPanel && !matchesKeySuffix) continue
    const status = (p.status || '').toLowerCase()
    if (status === 'disabled') continue
    let score = 0
    if (status === 'running') score += 100
    else if (status === 'idle') score += 60
    else score += 20
    if (hasPanel) score += 30
    if (matchesKeySuffix) score += 10
    const refPath = typeof p.source?.reference === 'string' ? p.source.reference.trim() : ''
    if (normalizedModulePath && refPath) {
      const normRef = normalizePathForCompare(refPath)
      if (normRef && (normalizedModulePath === normRef || normalizedModulePath.startsWith(`${normRef}/`))) {
        score += 50
      }
    }
    if (p.isDev) score += 5
    if (score > bestScore) {
      bestScore = score
      bestKey = key
    }
  }
  return bestKey
}

export interface ResolvePluginKeyOptions {
  panelId?: string
  panelCallerId?: string | null
  moduleUrl?: string | null
  env?: Record<string, string | undefined>
  listPlugins?: () => Promise<readonly InstalledPluginListRow[]>
}

export async function resolveBoardProPluginKey(options: ResolvePluginKeyOptions = {}): Promise<string | null> {
  const panelId = options.panelId || 'board-pro'
  const fromCaller = extractPluginKeyFromPanelCallerId(options.panelCallerId)
  if (fromCaller) return fromCaller

  const moduleUrl = options.moduleUrl ?? import.meta.url
  const fromUrl = extractPluginKeyFromModuleUrl(moduleUrl)
  if (fromUrl) return fromUrl

  const env = options.env ?? process.env
  const fromEnv = (env.ORCA_PLUGIN_KEY || env.ORCA_PLUGIN_ID || '').trim()
  if (isValidPluginKey(fromEnv)) return fromEnv

  if (options.listPlugins) {
    const plugins = await options.listPlugins().catch(() => [])
    const fromList = selectBoardProPluginKeyFromList(plugins, moduleUrlToFilePath(moduleUrl), panelId)
    if (fromList) return fromList
  }
  return null
}

function cloneResumeModelOption(m: ResumeModelOption): ResumeModelOption {
  return {
    id: String(m.id || '').trim(),
    label: String(m.label || m.id || '').trim(),
    isDefault: Boolean(m.isDefault),
    efforts: Array.isArray(m.efforts)
      ? m.efforts
          .filter((e) => e && typeof e.value === 'string' && e.value.trim())
          .map((e) => ({ value: e.value.trim(), label: String(e.label || e.value).trim() }))
      : [],
    ...(typeof m.defaultEffort === 'string' && m.defaultEffort.trim() ? { defaultEffort: m.defaultEffort.trim() } : {}),
    ...(m.supportsFastMode ? { supportsFastMode: true } : {}),
    ...(m.supportsUltracode ? { supportsUltracode: true } : {})
  }
}

/**
 * Deterministic content fingerprint of a persisted model catalog cache.
 * Excludes `updatedAt` so callers only write to disk when catalog content actually changes.
 */
export function resumeCatalogFingerprint(cache: PersistedResumeCatalogCache | null | undefined): string {
  if (!cache || cache.version !== 1 || !Array.isArray(cache.agents)) return ''
  const normalized: PersistedResumeCatalogAgent[] = cache.agents
    .filter((a) => a && typeof a.id === 'string' && a.id.trim())
    .map((a) => ({
      id: a.id.trim(),
      name: String(a.name || a.id).trim(),
      models: Array.isArray(a.models)
        ? a.models
            .filter((m) => m && typeof m.id === 'string' && m.id.trim())
            .map((m) => cloneResumeModelOption(m))
        : [],
      ...(typeof a.modelsError === 'string' && a.modelsError.trim() ? { modelsError: a.modelsError.trim() } : {})
    }))
  return JSON.stringify({ version: 1, agents: normalized })
}

export interface CreateOrcaCliAdapterDeps {
  runOrcaJson?: (
    args: string[],
    timeoutMs?: number,
    cwd?: string
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  platform?: string
  /** Optional native macOS single-process AX turn-locate runner (defaults to `runNativeMacTurnLocate` in production). */
  runNativeTurnLocate?: (options: NativeTurnLocateOptions) => Promise<NativeTurnLocateOutcome>
  /** Optional fast read-only DB transcript reader (defaults to `readSessionTranscriptFromDb` in production). */
  readTranscriptFromDb?: (sessionId: string, limit?: number) => Promise<TranscriptMessage[] | null>
}

export function createOrcaCliAdapter(deps?: CreateOrcaCliAdapterDeps): OrcaCliAdapter {
  const runJson = deps?.runOrcaJson ?? runOrcaJson
  const wait = deps?.sleep ?? abortableSleep
  const getNow = deps?.now ?? Date.now
  const runtimePlatform = deps?.platform ?? process.platform
  const hasCustomRunJson = Boolean(deps?.runOrcaJson)
  const nativeTurnLocate =
    deps?.runNativeTurnLocate ?? (!hasCustomRunJson && runtimePlatform === 'darwin' ? runNativeMacTurnLocate : null)
  const dbTranscriptReader =
    deps?.readTranscriptFromDb ?? (!hasCustomRunJson ? readSessionTranscriptFromDb : null)
  let activeLocateController: AbortController | null = null
  let cachedOrcaPid: number | null = null
  let nativeAxUnavailableUntil = 0
  let cachedPluginKey: { key: string; at: number } | null = null
  const launchPromptCache = new Map<
    string,
    { updatedAt: number; promptKey: string; parsed: ParsedDelegatedLaunchPrompt | null }
  >()
  const taskStepsCache = new Map<string, TaskStepsCacheEntry>()
  const botMetaCache = new Map<string, BotChatsMeta>()
  const stickyRunCoordByRunId = new Map<string, string>()
  const itemDetailCache = new Map<string, { item?: RawBotItemRow; events: readonly RawBotItemEvent[] }>()
  const cachedItemsByBot = new Map<string, NeedsYouItem[]>()
  let cachedBotNames: string[] = []
  let cachedBotCatalog: BotCatalogRow[] = []
  let resumeInstalledCache: { at: number; agents: { id: string; name: string }[] } | null = null
  let resumeQuotaCache: { at: number; limits: Record<string, RawRateLimit | null> } | null = null
  const resumeModelsCache = new Map<
    string,
    { at: number; models: ResumeModelOption[]; error?: string; isNegative: boolean }
  >()
  let resumeCatalogUpdatedAt = 0
  let resumeQuotaGeneration = 0
  let inflightCatalogPromise: Promise<{ ok: boolean; message?: string }> | null = null
  let inflightCatalogForce = false
  let inflightQuotaPromise: Promise<Record<string, RawRateLimit | null>> | null = null
  const inflightModelPromises = new Map<
    string,
    Promise<{ at: number; models: ResumeModelOption[]; error?: string; isNegative: boolean }>
  >()
  let botListFetchedAt = 0
  let cachedNeedsYouItems: NeedsYouItem[] = []
  let cachedWorktrees: RawPsWorktree[] = []
  let cachedInbox: RawInboxMessage[] = []
  let cachedWorkers: RawWorkerRow[] = []
  let cachedRuns: RawRunRow[] = []
  let cachedDockDelegations: RawDockDelegation[] = []
  let cachedPendingBotAsks: RawPendingBotAsk[] = []
  let cachedActiveDockWorkers: RawActiveDockWorkerFact[] = []
  let cachedBotItemChatStates: RawBotItemChatState[] = []
  let cachedBotItemClosedAtByChatId: Record<string, number> = {}
  let cachedEnabledAutomationIds: string[] | null = null
  let lastCollectedFacts: CollectedWorldFacts | null = null
  let hasSlowBaseline = false
  let lastHadActiveOrchestration = false
  let cachedOrcaWindowId: number | null = null

  async function tryClickNativeChat(
    title: string,
    options?: FocusNativeChatOptions
  ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
    const clean = title.trim()
    if (!clean) return { ok: false, error: t('cli.emptyChatTitle') }

    const rawQueries =
      clean.length > 14
        ? [clean.slice(0, 24), clean.slice(0, 12), clean.slice(0, 8)]
        : clean.length > 10
          ? [clean, clean.slice(0, 8)]
          : [clean, clean]
    const queries = rawQueries.filter((q, idx) => q.length > 0 && (idx === 0 || q !== rawQueries[idx - 1]))
    if (queries.length < 2) queries.push(clean)

    const initialDelay = Math.max(0, options?.initialDelayMs ?? 0)
    if (initialDelay > 0) await sleep(initialDelay)

    let lastClickError: string | undefined
    for (let attempt = 0; attempt < queries.length; attempt += 1) {
      if (attempt > 0) await sleep(attempt === 1 ? 180 : 260)
      const query = queries[attempt]
      const usedCachedWinId = cachedOrcaWindowId
      const buildSnapArgs = (winId: number | null): string[] => [
        'computer',
        'get-app-state',
        '--app',
        ORCA_BUNDLE_ID,
        ...(typeof winId === 'number' ? ['--window-id', String(winId)] : []),
        `--query=${query}`,
        '--no-screenshot',
        '--json'
      ]
      let snap = await runOrcaJson(buildSnapArgs(usedCachedWinId), 8000, tmpdir())
      if (!snap.ok && usedCachedWinId !== null && !isAccessibilityPermissionError(snap.error)) {
        cachedOrcaWindowId = null
        snap = await runOrcaJson(buildSnapArgs(null), 8000, tmpdir())
      }
      if (!snap.ok) {
        return { ok: false, error: snap.error || t('cli.snapshotFailed') }
      }
      const snapObj = (snap.result as { snapshot?: { treeText?: string; window?: { id?: number } } } | null)?.snapshot
      if (typeof snapObj?.window?.id === 'number') {
        cachedOrcaWindowId = snapObj.window.id
      }
      const treeText = snapObj?.treeText || ''
      const hits = findChatElementsInTree(treeText, clean, options)
      if (hits.length === 0) {
        // Cached window ID could point to a secondary/stale window; clear it so next retry probes the front window.
        if (usedCachedWinId !== null) {
          cachedOrcaWindowId = null
        }
        continue
      }

      let retryOnNextAttempt = false
      for (const hit of hits) {
        const clickArgs = [
          'computer',
          'click',
          '--app',
          ORCA_BUNDLE_ID,
          ...(typeof cachedOrcaWindowId === 'number' ? ['--window-id', String(cachedOrcaWindowId)] : []),
          '--element-index',
          String(hit.index),
          '--no-screenshot',
          '--json'
        ]
        let clicked = await runOrcaJson(clickArgs, 8000, tmpdir())
        if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error)) {
          clicked = await runOrcaJson([...clickArgs, '--restore-window'], 8000, tmpdir())
        }
        if (clicked.ok) {
          return { ok: true, via: hit.via }
        }
        lastClickError = clicked.error || t('cli.clickTabFailed')
        if (shouldFallbackToNextClickCandidate(clicked.error)) {
          cachedOrcaWindowId = null
          retryOnNextAttempt = true
          continue
        }
        return { ok: false, error: lastClickError }
      }
      if (!retryOnNextAttempt) break
    }
    return { ok: false, error: lastClickError || t('cli.tabNotFound') }
  }

  async function probeLaunchDelegation(
    sessionId: string,
    psPrompt: string
  ): Promise<{ ok: boolean; parsed: ParsedDelegatedLaunchPrompt | null }> {
    const res = await runOrcaJson(
      ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
      5000,
      tmpdir()
    )
    if (!res.ok) return { ok: false, parsed: null }
    const entries =
      ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
    const targetPrefix = normalizeWhitespace(psPrompt).slice(0, 40)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text?.trim()) continue
      if (targetPrefix && !normalizeWhitespace(entry.text).startsWith(targetPrefix)) {
        continue
      }
      return { ok: true, parsed: parseDelegatedLaunchPrompt(entry.text) }
    }
    return { ok: true, parsed: null }
  }

  async function fetchBotChatsMeta(botName: string, nowMs: number): Promise<void> {
    const res = await runJson(['bot', 'chats', '--bot', botName, '--json'], 8000)
    if (!res.ok) return
    const chats = ((res.result as { chats?: RawBotChatRow[] } | null)?.chats ?? []) as RawBotChatRow[]
    let homeChatId: string | null = null
    const titlesById = new Map<string, string>()
    for (const c of chats) {
      const cid = bareSessionId(c.id)
      if (!cid) continue
      if (c.home === true && c.closed !== true && !homeChatId) {
        homeChatId = cid
      }
      if (c.title && c.title.trim()) {
        titlesById.set(cid, c.title.trim())
      }
    }
    botMetaCache.set(botName, { homeChatId, titlesById, chats, fetchedAt: nowMs })
  }

  function needsOrchestrationFetch(worktrees: readonly RawPsWorktree[], sessions: readonly LiveSession[]): boolean {
    if (sessions.some((s) => s.rawState === 'working')) return true
    for (const w of worktrees) {
      for (const a of w.agents ?? []) {
        if ((a.children ?? []).some(isChildActive)) return true
        if (a.parentPaneKey || a.activity?.foldedChild || a.activity?.childOf) return true
        const p = (a.prompt || '').trim()
        if (!p) continue
        if (parseInterAgentPrompt(p) || isOrcaWorkerPreamble(p)) return true
      }
    }
    return false
  }

  function botsNeedingMetaRefresh(
    worktrees: readonly RawPsWorktree[],
    nowMs: number,
    force = false
  ): string[] {
    const seen = new Set<string>()
    const toFetch: string[] = []
    for (const w of worktrees) {
      if (!(w.botHome === true || w.repo === 'Bots')) continue
      const botName = (w.bot || w.displayName || '').trim()
      if (!botName || seen.has(botName)) continue
      seen.add(botName)
      const cached = botMetaCache.get(botName)
      const hasChatsList = Boolean(cached?.chats)
      const backfillFresh = Boolean(cached && hasChatsList && nowMs - cached.fetchedAt < BOT_CHATS_BACKFILL_TTL_MS)
      if (force || !backfillFresh) {
        toFetch.push(botName)
        continue
      }
      const agents = w.agents ?? []
      if (agents.length === 0) continue
      const cacheFresh = Boolean(cached && nowMs - cached.fetchedAt < BOT_META_TTL_MS)
      if (cacheFresh) continue
      const homeCandidates = agents.filter((a) => isHomeActivityTitle(a.activity?.title))
      const missingTopicTitle = agents.some((a) => {
        const t = (a.activity?.title || '').trim()
        return !t || t.toLowerCase() === botName.toLowerCase()
      })
      if (homeCandidates.length !== 1 || missingTopicTitle) {
        toFetch.push(botName)
      }
    }
    return toFetch
  }

  function buildBotAgentMap(): Map<string, string> {
    const out = new Map<string, string>()
    for (const b of cachedBotCatalog) {
      if (b.name && b.agent) out.set(b.name, b.agent)
    }
    return out
  }

  async function attachSessionDbEnrichments(
    list: LiveSession[],
    opts: { fullStepsScan: boolean; nowMs?: number; partialSnapshot?: boolean }
  ): Promise<EnrichedLiveSession[]> {
    const nowMs = opts.nowMs ?? Date.now()
    const liveBareIds = new Set<string>()
    const waitingIds: string[] = []
    const stepQueryIds: string[] = []
    const fastBgProbeIds: string[] = []
    const FAST_BG_PROBE_WINDOW_MS = 30 * 60 * 1000
    const bgProbeNow = Date.now()
    const updatedAtByBare = new Map<string, number>()
    const rawStateByBare = new Map<string, RawAgentState>()
    const psByPane = new Map<string, RawPsAgent>()
    const psBySid = new Map<string, RawPsAgent>()
    for (const w of cachedWorktrees) {
      for (const a of w.agents ?? []) {
        if (a.paneKey) psByPane.set(a.paneKey, a)
        const aid = bareSessionId(a.orcaSessionId)
        if (aid) psBySid.set(aid, a)
      }
    }

    for (const s of list) {
      const bare = bareSessionId(s.id)
      if (!bare) continue
      liveBareIds.add(bare)
      updatedAtByBare.set(bare, s.updatedAt || 0)
      rawStateByBare.set(bare, s.rawState)
      if (!s.isBackfilledBotChat && (s.rawState === 'waiting' || s.rawState === 'blocked')) {
        waitingIds.push(s.id)
      }
      if (s.kind === 'chat') {
        const cached = taskStepsCache.get(bare)
        if (
          opts.fullStepsScan ||
          s.rawState === 'working' ||
          Boolean(cached?.entry?.activeBgTaskCount) ||
          !cached ||
          cached.updatedAt !== (s.updatedAt || 0) ||
          cached.rawState !== s.rawState
        ) {
          stepQueryIds.push(s.id)
        } else if (
          !s.isBackfilledBotChat &&
          s.updatedAt > 0 &&
          bgProbeNow - s.updatedAt <= FAST_BG_PROBE_WINDOW_MS
        ) {
          // Lightweight in-process SQLite probe on Fast Track for recently active chats whose
          // `rawState` is 'done' with unchanged `updatedAt` (Item #398 Root Cause 4).
          fastBgProbeIds.push(s.id)
        }
      }
    }

    for (const cachedBare of taskStepsCache.keys()) {
      if (!liveBareIds.has(cachedBare)) taskStepsCache.delete(cachedBare)
    }

    const [pendingMap, freshStepsRes, fastBgRes] = await Promise.all([
      waitingIds.length > 0 ? readPendingQuestionsForSessions(waitingIds) : Promise.resolve(new Map<string, NeedsYouQuestion[]>()),
      stepQueryIds.length > 0
        ? readTaskStepsForSessions(stepQueryIds)
        : Promise.resolve<TaskStepsLookupBatchResult>({ ok: true, entries: new Map() }),
      fastBgProbeIds.length > 0
        ? readBackgroundTasksForSessions(fastBgProbeIds).catch(() => ({ ok: false, entries: new Map<string, SessionBackgroundTasksSummary>() }))
        : Promise.resolve({ ok: true, entries: new Map<string, SessionBackgroundTasksSummary>() })
    ])

    applyTaskStepsLookupToCache(taskStepsCache, stepQueryIds, freshStepsRes, updatedAtByBare, rawStateByBare)
    if (fastBgRes.ok && fastBgRes.entries.size > 0) {
      for (const [bare, bgSummary] of fastBgRes.entries.entries()) {
        const prev = taskStepsCache.get(bare)
        const prevEntry = prev?.entry
        if (bgSummary.activeBgTaskCount <= 0 && (prevEntry?.activeBgTaskCount ?? 0) <= 0) continue
        taskStepsCache.set(bare, {
          updatedAt: updatedAtByBare.get(bare) ?? prev?.updatedAt ?? 0,
          rawState: rawStateByBare.get(bare) ?? prev?.rawState ?? 'done',
          entry: {
            steps: prevEntry?.steps ?? [],
            turnItemId: prevEntry?.turnItemId ?? null,
            derivedTurnItemId: prevEntry?.derivedTurnItemId ?? null,
            latestTurnItemId: prevEntry?.latestTurnItemId ?? null,
            stepPos: prevEntry?.stepPos ?? null,
            latestTurnPos: prevEntry?.latestTurnPos ?? null,
            latestUserPromptPos: prevEntry?.latestUserPromptPos ?? null,
            ...(prevEntry?.turnOutcome !== undefined ? { turnOutcome: prevEntry.turnOutcome } : {}),
            ...(prevEntry?.turnState !== undefined ? { turnState: prevEntry.turnState } : {}),
            ...(prevEntry?.statusErrorText !== undefined ? { statusErrorText: prevEntry.statusErrorText } : {}),
            ...(prevEntry?.statusFailureKind !== undefined ? { statusFailureKind: prevEntry.statusFailureKind } : {}),
            ...(prevEntry?.manualCancelled ? { manualCancelled: true } : {}),
            ...(prevEntry?.latestPromptIsAutomation ? { latestPromptIsAutomation: true } : {}),
            activeBgTaskCount: bgSummary.activeBgTaskCount,
            activeBgTaskLabels: bgSummary.activeBgTaskCount > 0 ? bgSummary.activeBgTaskLabels : [],
            activeBgTasks: bgSummary.activeBgTaskCount > 0 ? bgSummary.activeBgTasks : []
          }
        })
      }
    }

    const failedWorkerBySession = collectFailedWorkerSignalsBySession(cachedWorkers)

    return list.map((s): EnrichedLiveSession => {
      const bare = bareSessionId(s.id)
      const cachedStep = s.kind === 'chat' ? taskStepsCache.get(bare)?.entry : null
      const activeBgTaskCount = cachedStep?.activeBgTaskCount ?? 0
      const activeBgTaskLabels = cachedStep?.activeBgTaskLabels ?? []
      const activeBgTasks = cachedStep?.activeBgTasks ?? []
      const partialField = opts.partialSnapshot !== undefined ? { partialSnapshot: opts.partialSnapshot } : {}
      const bgFields =
        activeBgTaskCount > 0
          ? {
              activeBgTaskCount,
              ...(activeBgTaskLabels.length > 0 ? { activeBgTaskLabels } : {}),
              ...(activeBgTasks.length > 0 ? { activeBgTasks } : {})
            }
          : {}
      const taskSteps =
        cachedStep &&
        cachedStep.steps.length > 0 &&
        !shouldHideStaleCompletedSteps(
          cachedStep.steps,
          s.rawState,
          cachedStep.turnItemId,
          cachedStep.derivedTurnItemId,
          cachedStep.latestTurnItemId,
          {
            stepPos: cachedStep.stepPos,
            latestTurnPos: cachedStep.latestTurnPos,
            latestUserPromptPos: cachedStep.latestUserPromptPos
          }
        )
          ? cachedStep.steps
          : undefined
      if (s.isBackfilledBotChat) {
        return {
          ...s,
          ...(taskSteps ? { taskSteps } : {}),
          ...bgFields,
          ...partialField
        }
      }
      const qs = pendingMap.get(bare)
      const ps = (s.paneKey ? psByPane.get(s.paneKey) : undefined) ?? psBySid.get(bare)
      const failedWorker = failedWorkerBySession.get(bare)
      const effectiveOutcome = ps?.mainAgent?.outcome || cachedStep?.turnOutcome || null
      const interruptionInput: DetectSessionInterruptionInput = {
        rawState: s.rawState,
        activeChildCount: s.activeChildCount,
        waitingForExternal: s.waitingForExternal,
        interrupted: ps?.interrupted,
        turnOutcome: effectiveOutcome,
        mainAgentOutcome: ps?.mainAgent?.outcome,
        dbTurnOutcome: cachedStep?.turnOutcome,
        turnState: ps?.mainAgent?.state,
        dbTurnState: cachedStep?.turnState,
        activityStatus: ps?.activity?.status,
        workerState: failedWorker?.state,
        workerLastError: failedWorker?.lastError,
        statusErrorText: cachedStep?.statusErrorText,
        statusFailureKind: cachedStep?.statusFailureKind,
        manualCancelled: cachedStep?.manualCancelled,
        lastAssistantMessage: s.lastAssistantMessage,
        taskSteps: taskSteps ?? s.taskSteps,
        updatedAt: s.updatedAt,
        now: nowMs,
        openDispatchId: s.openDispatchId
      }
      const interruption = detectSessionInterruption(interruptionInput)
      const userCancelled = isUserManualCancellation(interruptionInput)
      const hasQs = Boolean(qs && qs.length > 0)
      const isAutomationRun = Boolean(cachedStep?.latestPromptIsAutomation)
      const prevEnriched = s as EnrichedLiveSession
      const automationChanged = Boolean(s.isAutomationRun) !== isAutomationRun
      const userCancelledChanged = Boolean(s.userCancelled) !== userCancelled
      const interruptionChanged =
        (interruption?.kind ?? '') !== (s.interruption?.kind ?? '') ||
        (interruption?.label ?? '') !== (s.interruption?.label ?? '') ||
        (interruption?.detail ?? '') !== (s.interruption?.detail ?? '')
      const bgChanged =
        (prevEnriched.activeBgTaskCount ?? 0) !== activeBgTaskCount ||
        (prevEnriched.activeBgTaskLabels?.join('\n') ?? '') !== activeBgTaskLabels.join('\n') ||
        (prevEnriched.activeBgTasks?.map((x) => `${x.label}|${x.startedAt ?? 0}|${x.kind ?? ''}`).join('\n') ?? '') !==
          activeBgTasks.map((x) => `${x.label}|${x.startedAt ?? 0}|${x.kind ?? ''}`).join('\n')
      const partialChanged =
        opts.partialSnapshot !== undefined && prevEnriched.partialSnapshot !== opts.partialSnapshot
      if (
        !hasQs &&
        !taskSteps &&
        !interruptionChanged &&
        !userCancelledChanged &&
        !automationChanged &&
        !bgChanged &&
        !partialChanged
      ) {
        return prevEnriched
      }
      const {
        interruption: _prevInt,
        userCancelled: _prevUserCancelled,
        isAutomationRun: _prevAuto,
        activeBgTaskCount: _prevBgCount,
        activeBgTaskLabels: _prevBgLabels,
        activeBgTasks: _prevBgTasks,
        ...base
      } = prevEnriched
      return {
        ...base,
        ...(hasQs ? { pendingQuestions: qs } : {}),
        ...(taskSteps ? { taskSteps } : {}),
        ...(isAutomationRun ? { isAutomationRun: true } : {}),
        ...(interruption ? { interruption } : {}),
        ...(userCancelled ? { userCancelled: true } : {}),
        ...bgFields,
        ...partialField
      }
    })
  }

  function rememberStickyRunCoords(enriched: readonly LiveSession[], workersList: readonly RawWorkerRow[]): void {
    const workerRuns = new Map<string, Set<string>>()
    for (const w of workersList) {
      const incSid = extractIncarnationSessionId(w.resource?.endpointIncarnation)
      const runKey = (w.runId || '').trim().toLowerCase()
      if (!incSid || !runKey) continue
      let set = workerRuns.get(incSid)
      if (!set) {
        set = new Set<string>()
        workerRuns.set(incSid, set)
      }
      set.add(runKey)
    }
    const liveIds = new Set(enriched.map((s) => bareSessionId(s.id)))
    for (const [runKey, coordSid] of stickyRunCoordByRunId.entries()) {
      if (!liveIds.has(coordSid)) stickyRunCoordByRunId.delete(runKey)
    }
    for (const s of enriched) {
      if (!s.parentSessionId || !s.hasLiveParent) continue
      const sid = bareSessionId(s.id)
      const parentBare = bareSessionId(s.parentSessionId)
      if (!parentBare || parentBare === sid) continue
      const rids = workerRuns.get(sid)
      if (!rids) continue
      for (const runKey of rids) {
        if (workerRuns.get(parentBare)?.has(runKey)) continue
        stickyRunCoordByRunId.set(runKey, parentBare)
      }
    }
  }

  function buildSnapshotFacts(
    sessions: readonly EnrichedLiveSession[],
    capturedAt: number,
    partialSnapshot: boolean
  ): CollectedWorldFacts {
    const taskStepsBySessionId = new Map<string, TaskStepsLookupEntry | null>()
    for (const [sid, cached] of taskStepsCache.entries()) {
      taskStepsBySessionId.set(sid, cached.entry)
    }
    const facts = buildCollectedWorldFacts({
      capturedAt,
      partialSnapshot,
      sessions,
      worktrees: cachedWorktrees,
      workers: cachedWorkers,
      runs: cachedRuns,
      inboxMessages: cachedInbox,
      stickyRunCoordByRunId,
      botMetaByName: botMetaCache,
      dockDelegations: cachedDockDelegations,
      pendingBotAsks: cachedPendingBotAsks,
      activeDockWorkers: cachedActiveDockWorkers,
      botItemChatStates: cachedBotItemChatStates,
      botItemClosedAtByChatId: cachedBotItemClosedAtByChatId,
      enabledAutomationIds: cachedEnabledAutomationIds,
      needsYouItems: cachedNeedsYouItems,
      taskStepsBySessionId
    })
    lastCollectedFacts = facts
    return facts
  }

  async function collectSessionsWithFacts(options?: ListSessionsOptions): Promise<CollectedSessionsResult> {
    const track = options?.track ?? (hasSlowBaseline ? 'slow' : 'slow')
    const nowMs = Date.now()

    // Fast track: 1 single subprocess (`agent list --json`, ~43 KB) overlaid with cached slow hierarchy
    // plus zero-subprocess in-process SQLite `worker_dock_facts` / `worker_dock_delegations` (~1-2ms).
    // Explicitly tagged `partialSnapshot: true` so downstream engines never downgrade `running_bg_tasks` before slow confirmation.
    if (track === 'fast' && hasSlowBaseline) {
      const listRes = await runJson(['agent', 'list', '--json'])
      if (!listRes.ok) throw new Error(listRes.error || t('cli.listChatsFailed'))
      const { sessions, liveIds } = parseAgentListRows(listRes.result)
      for (const cachedId of launchPromptCache.keys()) {
        if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
      }
      const [fastCrossBotSignals, fastBotItems] = await Promise.all([
        readOrchestrationCrossBotSignals(sessions.map((s) => s.id)).catch(() => ({
          ok: false,
          dockDelegations: [] as RawDockDelegation[],
          pendingBotAsks: [] as RawPendingBotAsk[],
          activeDockWorkers: [] as RawActiveDockWorkerFact[]
        })),
        readBotItemChatStates().catch(() => ({
          ok: false,
          rows: [] as RawBotItemChatState[],
          latestClosedAtByChatId: {} as Record<string, number>,
          enabledAutomationIds: null as string[] | null
        }))
      ])
      if (fastCrossBotSignals.ok) {
        cachedDockDelegations = fastCrossBotSignals.dockDelegations
        cachedPendingBotAsks = fastCrossBotSignals.pendingBotAsks
        cachedActiveDockWorkers = fastCrossBotSignals.activeDockWorkers
      }
      if (fastBotItems.ok) {
        cachedBotItemChatStates = fastBotItems.rows
        if (fastBotItems.latestClosedAtByChatId) {
          cachedBotItemClosedAtByChatId = fastBotItems.latestClosedAtByChatId
        }
        if (fastBotItems.enabledAutomationIds !== undefined) {
          cachedEnabledAutomationIds = fastBotItems.enabledAutomationIds
        }
      }
      const cachedLaunchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
      for (const [sid, entry] of launchPromptCache.entries()) {
        if (entry.parsed) cachedLaunchDelegations.set(sid, entry.parsed)
      }
      const fastEnriched = applyWorktreeHierarchy(
        sessions,
        cachedWorktrees,
        cachedInbox,
        nowMs,
        cachedWorkers,
        cachedRuns,
        cachedLaunchDelegations,
        botMetaCache,
        new Map(),
        stickyRunCoordByRunId,
        cachedDockDelegations,
        false,
        cachedPendingBotAsks,
        cachedBotItemChatStates,
        cachedEnabledAutomationIds
      )
      rememberStickyRunCoords(fastEnriched, cachedWorkers)
      const fastWithBackfill = mergeBackfilledBotChats(
        fastEnriched,
        cachedWorktrees,
        botMetaCache,
        buildBotAgentMap(),
        nowMs
      )
      const enriched = await attachSessionDbEnrichments(fastWithBackfill, {
        fullStepsScan: false,
        nowMs,
        partialSnapshot: true
      })
      const facts = buildSnapshotFacts(enriched, nowMs, true)
      return { sessions: enriched, partialSnapshot: true, capturedAt: nowMs, facts }
    }

    // Slow track: run `agent list` + `worktree ps --limit 200` + conditional slim-paged `--full` orchestration
    // in ONE parallel wave whenever orchestration was active or forced, cutting slow-track p50 from ~475ms to ~255ms!
    const prefetchOrch = Boolean(options?.forceOrchestration) || !hasSlowBaseline || lastHadActiveOrchestration
    const [listRes, psRes, preInboxRes, preWorkersRes, preRunsRes] = await Promise.all([
      runJson(['agent', 'list', '--json']),
      runJson(['worktree', 'ps', '--limit', '200', '--json']),
      prefetchOrch ? runJson(['orchestration', 'inbox', '--limit', '30', '--full', '--json']) : Promise.resolve(null),
      prefetchOrch
        ? runJson(['orchestration', 'worker-list', '--limit', '60', '--full', '--json'])
        : Promise.resolve(null),
      prefetchOrch ? runJson(['orchestration', 'run-list', '--limit', '20', '--full', '--json']) : Promise.resolve(null)
    ])
    if (!listRes.ok) throw new Error(listRes.error || t('cli.listChatsFailed'))
    if (!psRes.ok) throw new Error(psRes.error || t('cli.listSubtasksFailed'))

    const { sessions, liveIds } = parseAgentListRows(listRes.result)
    for (const cachedId of launchPromptCache.keys()) {
      if (!liveIds.has(cachedId)) launchPromptCache.delete(cachedId)
    }

    const worktrees = ((psRes.result as { worktrees?: RawPsWorktree[] } | null)?.worktrees ?? []) as RawPsWorktree[]
    cachedWorktrees = worktrees

    const hasActiveOrchNow = needsOrchestrationFetch(worktrees, sessions)
    lastHadActiveOrchestration = hasActiveOrchNow
    const shouldFetchOrch = Boolean(options?.forceOrchestration) || hasActiveOrchNow
    const botsToRefresh = botsNeedingMetaRefresh(worktrees, nowMs, Boolean(options?.forceOrchestration))
    const crossBotSignalsPromise = readOrchestrationCrossBotSignals(sessions.map((s) => s.id))
    const botItemChatStatesPromise = readBotItemChatStates()

    if (prefetchOrch) {
      let inboxRes = preInboxRes!
      if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
        inboxRes = await runJson(['orchestration', 'inbox', '--limit', '15', '--full', '--json'])
      }
      if (inboxRes.ok) {
        cachedInbox = ((inboxRes.result as { messages?: RawInboxMessage[] } | null)?.messages ??
          []) as RawInboxMessage[]
      }
      if (preWorkersRes?.ok) {
        cachedWorkers = ((preWorkersRes.result as { workers?: RawWorkerRow[] } | null)?.workers ??
          []) as RawWorkerRow[]
      }
      if (preRunsRes?.ok) {
        cachedRuns = ((preRunsRes.result as { runs?: RawRunRow[] } | null)?.runs ?? []) as RawRunRow[]
      }
      if (botsToRefresh.length > 0) {
        await Promise.all(botsToRefresh.map((name) => fetchBotChatsMeta(name, nowMs)))
      }
    } else if (shouldFetchOrch || botsToRefresh.length > 0) {
      const orchPromises = shouldFetchOrch
        ? [
            runJson(['orchestration', 'inbox', '--limit', '30', '--full', '--json']),
            runJson(['orchestration', 'worker-list', '--limit', '60', '--full', '--json']),
            runJson(['orchestration', 'run-list', '--limit', '20', '--full', '--json'])
          ]
        : []
      const botPromises = botsToRefresh.map((name) => fetchBotChatsMeta(name, nowMs))
      const [orchResults] = await Promise.all([Promise.all(orchPromises), Promise.all(botPromises)])

      if (shouldFetchOrch) {
        let inboxRes = orchResults[0]
        const workersRes = orchResults[1]
        const runsRes = orchResults[2]
        if (!inboxRes.ok && !(inboxRes.error || '').includes('Unknown command')) {
          inboxRes = await runJson(['orchestration', 'inbox', '--limit', '15', '--full', '--json'])
        }
        if (inboxRes.ok) {
          cachedInbox = ((inboxRes.result as { messages?: RawInboxMessage[] } | null)?.messages ??
            []) as RawInboxMessage[]
        }
        if (workersRes.ok) {
          cachedWorkers = ((workersRes.result as { workers?: RawWorkerRow[] } | null)?.workers ??
            []) as RawWorkerRow[]
        }
        if (runsRes.ok) {
          cachedRuns = ((runsRes.result as { runs?: RawRunRow[] } | null)?.runs ?? []) as RawRunRow[]
        }
      }
    }

    const [crossBotSignalsRes, botItemChatStatesRes] = await Promise.all([
      crossBotSignalsPromise,
      botItemChatStatesPromise
    ])
    if (crossBotSignalsRes.ok) {
      cachedDockDelegations = crossBotSignalsRes.dockDelegations
      cachedPendingBotAsks = crossBotSignalsRes.pendingBotAsks
      cachedActiveDockWorkers = crossBotSignalsRes.activeDockWorkers
    }
    if (botItemChatStatesRes.ok) {
      cachedBotItemChatStates = botItemChatStatesRes.rows
      if (botItemChatStatesRes.latestClosedAtByChatId) {
        cachedBotItemClosedAtByChatId = botItemChatStatesRes.latestClosedAtByChatId
      }
      if (botItemChatStatesRes.enabledAutomationIds !== undefined) {
        cachedEnabledAutomationIds = botItemChatStatesRes.enabledAutomationIds
      }
    }

    hasSlowBaseline = true

    const initialEnriched = applyWorktreeHierarchy(
      sessions,
      cachedWorktrees,
      cachedInbox,
      nowMs,
      cachedWorkers,
      cachedRuns,
      new Map(),
      botMetaCache,
      new Map(),
      stickyRunCoordByRunId,
      cachedDockDelegations,
      true,
      cachedPendingBotAsks,
      cachedBotItemChatStates,
      cachedEnabledAutomationIds
    )
    const launchDelegations = new Map<string, ParsedDelegatedLaunchPrompt>()
    const probeQueue: { sid: string; sessionId: string; updatedAt: number; prompt: string; promptKey: string }[] = []

    for (const s of initialEnriched) {
      const sid = bareSessionId(s.id)
      if (s.kind !== 'chat' || s.isBotChat || s.promptMailType || s.isDispatchedWorkerPrompt || s.isSupervisedWorker) {
        continue
      }
      const prompt = (s.prompt || '').trim()
      if (!prompt || s.isAgentLaunchedDelegation) continue
      const promptKey = normalizeWhitespace(prompt)
      const cached = launchPromptCache.get(sid)
      if (cached && (cached.updatedAt === s.updatedAt || cached.promptKey === promptKey)) {
        if (cached.parsed) launchDelegations.set(sid, cached.parsed)
        continue
      }
      const isActiveOrRecent =
        s.rawState === 'working' || (s.updatedAt > 0 && nowMs - s.updatedAt <= LAUNCH_PROBE_RECENT_WINDOW_MS)
      if (isActiveOrRecent && probeQueue.length < MAX_LAUNCH_PROBES_PER_POLL) {
        probeQueue.push({ sid, sessionId: s.id, updatedAt: s.updatedAt, prompt, promptKey })
      }
    }

    if (probeQueue.length > 0) {
      const probed = await Promise.all(
        probeQueue.map(async (item) => ({
          ...item,
          outcome: await probeLaunchDelegation(item.sessionId, item.prompt)
        }))
      )
      for (const res of probed) {
        if (res.outcome.ok) {
          launchPromptCache.set(res.sid, {
            updatedAt: res.updatedAt,
            promptKey: res.promptKey,
            parsed: res.outcome.parsed
          })
        }
        if (res.outcome.parsed) launchDelegations.set(res.sid, res.outcome.parsed)
      }
    }

    if (launchDelegations.size === 0) {
      rememberStickyRunCoords(initialEnriched, cachedWorkers)
      const withBackfill = mergeBackfilledBotChats(
        initialEnriched,
        cachedWorktrees,
        botMetaCache,
        buildBotAgentMap(),
        nowMs
      )
      const enriched = await attachSessionDbEnrichments(withBackfill, {
        fullStepsScan: true,
        nowMs,
        partialSnapshot: false
      })
      const facts = buildSnapshotFacts(enriched, nowMs, false)
      return { sessions: enriched, partialSnapshot: false, capturedAt: nowMs, facts }
    }
    const finalEnriched = applyWorktreeHierarchy(
      sessions,
      cachedWorktrees,
      cachedInbox,
      nowMs,
      cachedWorkers,
      cachedRuns,
      launchDelegations,
      botMetaCache,
      new Map(),
      stickyRunCoordByRunId,
      cachedDockDelegations,
      true,
      cachedPendingBotAsks,
      cachedBotItemChatStates,
      cachedEnabledAutomationIds
    )
    rememberStickyRunCoords(finalEnriched, cachedWorkers)
    const finalWithBackfill = mergeBackfilledBotChats(
      finalEnriched,
      cachedWorktrees,
      botMetaCache,
      buildBotAgentMap(),
      nowMs
    )
    const enriched = await attachSessionDbEnrichments(finalWithBackfill, {
      fullStepsScan: true,
      nowMs,
      partialSnapshot: false
    })
    const facts = buildSnapshotFacts(enriched, nowMs, false)
    return { sessions: enriched, partialSnapshot: false, capturedAt: nowMs, facts }
  }

  return {
    async listSessionsWithMeta(options?: ListSessionsOptions): Promise<CollectedSessionsResult> {
      return collectSessionsWithFacts(options)
    },

    async collectWorldFacts(options?: ListSessionsOptions): Promise<CollectedWorldFacts> {
      return (await collectSessionsWithFacts(options)).facts
    },

    getLastCollectedWorldFacts(): CollectedWorldFacts | null {
      return lastCollectedFacts
    },

    async listNeedsYouItems(): Promise<NeedsYouItem[]> {
      const nowMs = Date.now()
      try {
        if (cachedBotNames.length === 0 || nowMs - botListFetchedAt >= BOT_LIST_TTL_MS) {
          const botsRes = await runOrcaJson(['bot', 'list', '--json'], 6000)
          if (botsRes.ok) {
            const bots = ((botsRes.result as { bots?: RawBotRow[] } | null)?.bots ?? []) as RawBotRow[]
            cachedBotNames = bots.map((b) => (b.name || '').trim()).filter(Boolean)
            cachedBotCatalog = bots
              .filter((b) => Boolean((b.name || '').trim()))
              .map((b) => {
                const raw = b as RawBotRow & { id?: string; agent?: string; paused?: boolean; emoji?: string }
                return {
                  id: raw.id || `bot:${(raw.name || '').trim()}`,
                  name: (raw.name || '').trim(),
                  ...(raw.emoji ? { emoji: raw.emoji } : {}),
                  ...(raw.agent ? { agent: raw.agent } : {}),
                  ...(raw.paused ? { paused: true } : {})
                }
              })
            botListFetchedAt = nowMs
          }
        }
        if (cachedBotNames.length === 0) return cachedNeedsYouItems

        const perBot = await Promise.all(
          cachedBotNames.map(async (botName) => {
            const res = await runOrcaJson(
              ['bot', 'item', 'list', '--bot', botName, '--status', 'needs-you', '--json'],
              6000
            )
            if (!res.ok) {
              return { botName, ok: false as const, rows: [] as RawBotItemRow[] }
            }
            const rows = ((res.result as { items?: RawBotItemRow[] } | null)?.items ?? []) as RawBotItemRow[]
            const liveRows = rows.filter((r) => !r.status || isNeedsYouStatus(r.status))
            return { botName, ok: true as const, rows: liveRows }
          })
        )

        const allBotItems = await Promise.all(
          perBot.map(async ({ botName, ok, rows }) => {
            if (!ok) {
              return cachedItemsByBot.get(botName) ?? []
            }
            if (rows.length === 0) {
              cachedItemsByBot.set(botName, [])
              return [] as NeedsYouItem[]
            }

            const parsed = await Promise.all(
              rows.map(async (raw) => {
                const initial = parseNeedsYouItem(raw, undefined, botName)
                if (!initial) return null
                const rawHasStructured =
                  typeof raw.question === 'object' &&
                  raw.question !== null &&
                  ((Array.isArray(raw.question.questions) &&
                    raw.question.questions.some((q) => Array.isArray(q.options) && q.options.length > 0)) ||
                    (Array.isArray(raw.question.decisions) &&
                      raw.question.decisions.some(
                        (q) =>
                          (Array.isArray(q.options) && q.options.length > 0) ||
                          (Array.isArray(q.replies) && q.replies.length > 0)
                      )))
                const needsShowDetail = initial.number > 0 && (!rawHasStructured || !initial.context)
                if (!needsShowDetail) return initial

                const cacheKey = `${initial.uid || initial.number}:${initial.version}:${initial.updatedAt}`
                let detail = itemDetailCache.get(cacheKey)
                if (!detail) {
                  const showRes = await runOrcaJson(['bot', 'item', 'show', String(initial.number), '--json'], 6000)
                  if (showRes.ok) {
                    const showObj = showRes.result as { item?: RawBotItemRow; events?: RawBotItemEvent[] } | null
                    const showItem = showObj?.item
                    const showEvents = (showObj?.events ?? []) as RawBotItemEvent[]
                    // If the item already transitioned out of `needs_you`, drop it immediately without caching.
                    if (showItem?.status && !isNeedsYouStatus(showItem.status)) {
                      itemDetailCache.delete(cacheKey)
                      return null
                    }
                    detail = { item: showItem, events: showEvents }
                    itemDetailCache.set(cacheKey, detail)
                    if (itemDetailCache.size > ITEM_DETAIL_CACHE_MAX) {
                      const oldest = itemDetailCache.keys().next().value
                      if (oldest) itemDetailCache.delete(oldest)
                    }
                  }
                }
                if (!detail) return initial
                const mergedRaw = detail.item ? { ...raw, ...detail.item } : raw
                return parseNeedsYouItem(mergedRaw, detail.events, botName)
              })
            )

            const liveItems = parsed.filter((item): item is NeedsYouItem => Boolean(item))
            cachedItemsByBot.set(botName, liveItems)
            return liveItems
          })
        )

        const items = allBotItems.flat().sort((a, b) => b.updatedAt - a.updatedAt)
        cachedNeedsYouItems = items
        return items
      } catch {
        return cachedNeedsYouItems
      }
    },

    async answerNeedsYouItem(
      item: NeedsYouItem,
      answer: string,
      options?: AnswerNeedsYouItemOptions
    ): Promise<{ ok: boolean; via?: 'handoff' | 'agent_send'; message?: string }> {
      const body = answer.trim()
      const overrideBody = options?.bodyOverride?.trim() || ''
      if (!body && !overrideBody) return { ok: false, message: t('cli.answerEmpty') }

      const rerouteTarget = options?.targetChatId ? bareSessionId(options.targetChatId) : ''

      // Empirically verified on local Orca (1.4.302): `orca bot item comment` rejects non-bot callers
      // (`Only a bot writes items, from one of its own chats`). Route the owner's decision directly to the owning
      // Bot's conversation via `orchestration send --type handoff` (requiring `--from` in a clean worker env)
      // so the Bot wakes immediately, executes the decision, and transitions item #<number> out of Needs you.
      const handoffBody =
        overrideBody ||
        [
          `针对事项 #${item.number}「${item.title}」的拍板回复：`,
          '',
          body,
          '',
          `请按此决定继续推进，并将事项 #${item.number} 状态更新为 in-progress 或完成后关闭。`
        ].join('\n')

      const targetArgs = rerouteTarget
        ? ['--chat', rerouteTarget]
        : item.chatId
          ? ['--chat', bareSessionId(item.chatId)]
          : ['--item', String(item.number)]

      const orchArgs = [
        'orchestration',
        'send',
        '--from',
        'plugin:board-pro',
        '--to',
        `bot:${item.botName}`,
        ...targetArgs,
        '--type',
        'handoff',
        '--subject',
        `回复事项 #${item.number}`,
        `--body=${handoffBody}`,
        '--json'
      ]
      const orchRes = await runJson(orchArgs, 15000)
      if (orchRes.ok) {
        return {
          ok: true,
          via: 'handoff',
          message: rerouteTarget
            ? t('cli.answerSentRerouted', { bot: item.botName, num: item.number })
            : t('cli.answerSentHandoff', { bot: item.botName, num: item.number })
        }
      }

      // Reroute mode never falls back to `agent send` against the dead origin item.chatId.
      if (!rerouteTarget && item.chatId) {
        const directRes = await runJson(
          ['agent', 'send', '--json', '--id', formatSessionRef(item.chatId), `--text=${handoffBody}`],
          15000
        )
        if (directRes.ok) {
          return {
            ok: true,
            via: 'agent_send',
            message: t('cli.answerSentDirect', { bot: item.botName, num: item.number })
          }
        }
      }

      return { ok: false, message: orchRes.error || t('cli.answerFailed', { bot: item.botName }) }
    },

    async focusBotChat(botName: string, sessionId: string): Promise<{ ok: boolean; error?: string }> {
      const bot = botName.trim()
      const bareId = sessionId.replace(/^chat:/, '').replace(/^orca_session_id:/, '').trim()
      if (!bot || !bareId) return { ok: false, error: t('cli.botMissingParams') }
      const res = await runOrcaJson(
        ['bot', 'chats', 'open', `--chat=${bareId}`, `--bot=${bot}`, '--focus', '--json'],
        10000,
        tmpdir()
      )
      if (!res.ok) {
        return { ok: false, error: res.error || t('cli.botOpenFailed') }
      }
      const focused = (res.result as { focused?: boolean } | null)?.focused
      if (focused === false) {
        return { ok: false, error: t('cli.botNotFocused') }
      }
      return { ok: true }
    },

    async openPluginPanel(options?: {
      panelId?: string
      panelCallerId?: string
    }): Promise<{ ok: boolean; pluginKey?: string; error?: string }> {
      const panelId = (options?.panelId || 'board-pro').trim() || 'board-pro'
      const now = Date.now()
      let pluginKey =
        cachedPluginKey && now - cachedPluginKey.at < PLUGIN_KEY_CACHE_TTL_MS ? cachedPluginKey.key : null
      if (!pluginKey) {
        pluginKey = await resolveBoardProPluginKey({
          panelId,
          panelCallerId: options?.panelCallerId,
          moduleUrl: import.meta.url,
          env: process.env,
          listPlugins: async () => {
            const listed = await runOrcaJson(['plugin', 'list', '--json'], 6000, tmpdir())
            if (!listed.ok) return []
            const rows = (listed.result as { plugins?: InstalledPluginListRow[] } | null)?.plugins
            return Array.isArray(rows) ? rows : []
          }
        })
        if (pluginKey) {
          cachedPluginKey = { key: pluginKey, at: now }
        }
      }
      if (!pluginKey) {
        return { ok: false, error: 'Unable to resolve Board Pro plugin key' }
      }
      const res = await runOrcaJson(
        ['plugin', 'open', pluginKey, '--panel', panelId, '--json'],
        6000,
        tmpdir()
      )
      if (!res.ok) {
        cachedPluginKey = null
        return { ok: false, pluginKey, error: res.error || t('cli.cmdFailed') }
      }
      return { ok: true, pluginKey }
    },

    async focusNativeChatTab(
      title: string,
      options?: FocusNativeChatOptions
    ): Promise<{ ok: boolean; via?: 'tab' | 'sidebar'; error?: string }> {
      return tryClickNativeChat(title, options)
    },

    async locateTurnInActiveChat(options: LocateTurnInChatOptions): Promise<LocateTurnInChatResult> {
      const cleanQuery = (options.query || '').replace(/[\r\n]+/g, ' ').trim()
      if (!cleanQuery) {
        return { ok: false, matched: false, reason: 'empty_query' }
      }
      if (runtimePlatform !== 'darwin') {
        return { ok: false, matched: false, reason: 'unsupported_platform' }
      }
      if (options.signal?.aborted) {
        return { ok: false, matched: false, reason: 'aborted' }
      }

      // Supersede any in-flight turn-locate run so rapid card switches never close a newer Find bar.
      if (activeLocateController) {
        activeLocateController.abort()
      }
      const localController = new AbortController()
      activeLocateController = localController
      const signal = localController.signal
      const onExternalAbort = () => localController.abort()
      options.signal?.addEventListener('abort', onExternalAbort, { once: true })
      const isAborted = (): boolean => signal.aborted

      try {
        // Track A (macOS fast path): single-process native AXUIElement + CGEvent helper (~180-350ms,
        // 1 subprocess, pruned AX scan skipping Board Pro & message bodies, local find-bar polling).
        // Automatically bypassed for 5 minutes if host worker process cannot access Orca's AX tree directly.
        if (nativeTurnLocate && Date.now() >= nativeAxUnavailableUntil) {
          const nativeRes = await nativeTurnLocate({
            query: cleanQuery,
            autoCloseFindBar: options.autoCloseFindBar,
            signal,
            cachedOrcaPid
          })
          if (typeof nativeRes.orcaPid === 'number' && nativeRes.orcaPid > 0) {
            cachedOrcaPid = nativeRes.orcaPid
          }
          if (isAborted() || nativeRes.reason === 'aborted') {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (nativeRes.fallbackRequired) {
            const detail = nativeRes.detail || ''
            if (
              detail.startsWith('native_ax_untrusted') ||
              detail.startsWith('native_orca_ax_unavailable') ||
              detail.startsWith('framework_load') ||
              detail.startsWith('spawn_failed')
            ) {
              nativeAxUnavailableUntil = Date.now() + 5 * 60_000
            }
          } else {
            const { fallbackRequired: _fb, orcaPid: _pid, timingsMs: _t, ...cleanResult } = nativeRes
            return cleanResult
          }
        }

        // Track B (streamlined `orca computer` fallback): reuses cachedOrcaWindowId + inline action snapshots
        // to eliminate redundant `list-windows` / `get-app-state` subprocesses and fixed sleeps.
        const extractActionTree = (result: unknown): string =>
          ((result as { snapshot?: { treeText?: string } } | null)?.snapshot?.treeText || '')

        const resolveVisibleWindowId = async (): Promise<{
          ok: boolean
          windowId: number | null
          error?: string
        }> => {
          const winRes = await runJson(['computer', 'list-windows', '--app', ORCA_BUNDLE_ID, '--json'], 6000, tmpdir())
          if (isAborted()) {
            return { ok: false, windowId: null, error: 'aborted' }
          }
          if (!winRes.ok) {
            return { ok: false, windowId: null, error: winRes.error }
          }
          const windows =
            ((winRes.result as {
              windows?: { id?: number; isMinimized?: boolean; isOffscreen?: boolean }[]
            } | null)?.windows ?? [])
          const targetWin = windows.find((w) => typeof w.id === 'number' && !w.isMinimized && !w.isOffscreen)
          if (!targetWin || typeof targetWin.id !== 'number') {
            return { ok: false, windowId: null, error: 'Orca 窗口未显示或已最小化' }
          }
          cachedOrcaWindowId = targetWin.id
          return { ok: true, windowId: targetWin.id }
        }

        let targetWinId = cachedOrcaWindowId
        if (targetWinId === null) {
          const listed = await resolveVisibleWindowId()
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!listed.ok || listed.windowId === null) {
            return {
              ok: false,
              matched: false,
              reason: isAccessibilityPermissionError(listed.error) ? 'permission_denied' : 'window_not_ready',
              detail: listed.error
            }
          }
          targetWinId = listed.windowId
        }
        let winArgs = ['--window-id', String(targetWinId), '--session', 'board-pro-turn-locate']

        const readTree = async (extraArgs: string[] = []): Promise<{ ok: boolean; treeText: string; error?: string }> => {
          let snap = await runJson(
            ['computer', 'get-app-state', '--app', ORCA_BUNDLE_ID, ...winArgs, ...extraArgs, '--no-screenshot', '--json'],
            8000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, treeText: '', error: 'aborted' }
          }
          if (!snap.ok && cachedOrcaWindowId !== null && !isAccessibilityPermissionError(snap.error)) {
            // Cached window id may have gone stale after window reopen — refresh once via list-windows.
            cachedOrcaWindowId = null
            const relisted = await resolveVisibleWindowId()
            if (isAborted()) {
              return { ok: false, treeText: '', error: 'aborted' }
            }
            if (relisted.ok && relisted.windowId !== null) {
              winArgs = ['--window-id', String(relisted.windowId), '--session', 'board-pro-turn-locate']
              snap = await runJson(
                ['computer', 'get-app-state', '--app', ORCA_BUNDLE_ID, ...winArgs, ...extraArgs, '--no-screenshot', '--json'],
                8000,
                tmpdir()
              )
            }
          }
          if (!snap.ok) {
            return { ok: false, treeText: '', error: snap.error }
          }
          const snapObj = (snap.result as { snapshot?: { treeText?: string; window?: { id?: number } } } | null)?.snapshot
          if (typeof snapObj?.window?.id === 'number') {
            cachedOrcaWindowId = snapObj.window.id
          }
          return { ok: true, treeText: snapObj?.treeText || '' }
        }

        // 2. Probe native chat readiness immediately (0ms initial wait), polling fast if view is still mounting.
        let latestTree = ''
        let anchor = findNativeChatAnchorInTree('')
        const readyDelays = [0, 100, 160, 220, 280]
        for (let i = 0; i < readyDelays.length; i += 1) {
          if (readyDelays[i] > 0) {
            await wait(readyDelays[i], signal)
          }
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const snap = await readTree()
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!snap.ok) {
            return {
              ok: false,
              matched: false,
              reason: isAccessibilityPermissionError(snap.error) ? 'permission_denied' : 'window_not_ready',
              detail: snap.error
            }
          }
          latestTree = snap.treeText
          anchor = findNativeChatAnchorInTree(latestTree)
          if (anchor.chatReady) break
        }
        if (!anchor.chatReady) {
          return { ok: false, matched: false, reason: 'chat_not_ready', detail: '未检测到已渲染的原生聊天视图' }
        }

        // 3. Open Orca's native "Find in chat" bar (`chat.find`, default Cmd+F) safely.
        let findBar = findChatFindInputInTree(latestTree)
        if (!findBar) {
          const focused = parseFocusedElementFromTree(latestTree)
          if (!focused || focused.inPluginPanel || !focused.inNativeChat) {
            // ONLY focus the chat composer (`composerIndex`); NEVER blind-click `transcriptIndex` center
            // because clicking Conversation center can toggle collapsible "工作了 XXs >" tool blocks.
            const focusTargetIndex = anchor.composerIndex
            if (focusTargetIndex !== null) {
              const clickArgs = [
                'computer',
                'click',
                '--app',
                ORCA_BUNDLE_ID,
                ...winArgs,
                '--element-index',
                String(focusTargetIndex),
                '--no-screenshot',
                '--json'
              ]
              let clicked = await runJson(clickArgs, 6000, tmpdir())
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error)) {
                clicked = await runJson([...clickArgs, '--restore-window'], 6000, tmpdir())
                if (isAborted()) {
                  return { ok: false, matched: false, reason: 'aborted' }
                }
              }
              if (!clicked.ok && isAccessibilityPermissionError(clicked.error)) {
                return { ok: false, matched: false, reason: 'permission_denied', detail: clicked.error }
              }
              const clickTree = extractActionTree(clicked.result)
              const clickFocused = clickTree ? parseFocusedElementFromTree(clickTree) : null
              if (!clickFocused || clickFocused.inPluginPanel || !clickFocused.inNativeChat) {
                await wait(50, signal)
              }
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
            }
          }

          const hotkeyArgs = [
            'computer',
            'hotkey',
            '--app',
            ORCA_BUNDLE_ID,
            ...winArgs,
            '--key',
            'CmdOrCtrl+F',
            '--no-screenshot',
            '--json'
          ]
          let hk = await runJson(hotkeyArgs, 6000, tmpdir())
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!hk.ok && shouldRetryClickWithRestoreWindow(hk.error)) {
            hk = await runJson([...hotkeyArgs, '--restore-window'], 6000, tmpdir())
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
          }
          if (!hk.ok) {
            return {
              ok: false,
              matched: false,
              reason: isAccessibilityPermissionError(hk.error) ? 'permission_denied' : 'find_bar_not_opened',
              detail: hk.error
            }
          }

          // Fast path: reuse snapshot returned directly by `hotkey` (saves 140ms sleep + 330ms get-app-state).
          const hkTree = extractActionTree(hk.result)
          if (hkTree) {
            const inlineBar = findChatFindInputInTree(hkTree)
            if (inlineBar) {
              latestTree = hkTree
              findBar = inlineBar
            }
          }

          // Verify the native "Find in chat" input actually appeared before typing anything.
          if (!findBar) {
            const openDelays = [60, 100, 140, 180]
            for (const ms of openDelays) {
              await wait(ms, signal)
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              const snap = await readTree()
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              if (!snap.ok) break
              latestTree = snap.treeText
              findBar = findChatFindInputInTree(latestTree)
              if (findBar) break
            }
          }
        }

        if (!findBar) {
          return {
            ok: false,
            matched: false,
            reason: 'find_bar_not_opened',
            detail: '未能打开原聊天查找栏（快捷键可能已修改或焦点未进入聊天区）'
          }
        }

        // 4. Fill the query ONLY into the verified Find-in-chat input (never into composer or sidebar).
        const valueAlreadyApplied = (bar: ReturnType<typeof findChatFindInputInTree>): boolean =>
          Boolean(bar && bar.inputValue && bar.inputValue.trim() === cleanQuery)

        const isFocusInsideFindInput = (tree: string, expectedIdx: number): boolean => {
          const f = parseFocusedElementFromTree(tree)
          if (!f || f.inPluginPanel) return false
          return f.index === expectedIdx || /(?:在聊天中查找|在对话中查找|Find in chat)/i.test(f.description)
        }

        const barStillOwnsMatchedQuery = (bar: ReturnType<typeof findChatFindInputInTree>): boolean => {
          if (!bar || bar.status !== 'matched') return false
          if (bar.inputValue !== null && bar.inputValue.trim() !== cleanQuery) return false
          return true
        }

        const closeFindBarAfterMatch = async (
          matchText: string | undefined
        ): Promise<LocateTurnInChatResult> => {
          if (options.autoCloseFindBar === false) {
            return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
          }
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }

          // Give Orca's scrollIntoView / virtualized history jump a short beat to settle before dismissing Find.
          await wait(LOCATE_MATCH_SETTLE_DELAY_MS, signal)
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }

          // Re-verify Find bar presence & ownership right before closing so we never dismiss a user-owned bar or unrelated UI.
          const settleSnap = await readTree()
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!settleSnap.ok) {
            return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
          }
          let verifyTree = settleSnap.treeText
          let freshBar = findChatFindInputInTree(verifyTree)
          if (!freshBar) {
            return { ok: true, matched: true, matchText, findBarClosed: true, closeMethod: 'already_closed' }
          }
          if (!barStillOwnsMatchedQuery(freshBar)) {
            return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
          }

          // Tier 1 (safest): click the native Find bar's dedicated Close button (`关闭` / `Close`).
          // Unlike a global Escape key, this cannot accidentally dismiss unrelated popovers, modals, or sidebars,
          // and keeps the chat transcript scrolled at the matched turn without moving focus to the composer.
          if (freshBar.closeIndex !== null) {
            const closeClickArgs = [
              'computer',
              'click',
              '--app',
              ORCA_BUNDLE_ID,
              ...winArgs,
              '--element-index',
              String(freshBar.closeIndex),
              '--no-screenshot',
              '--json'
            ]
            let clicked = await runJson(closeClickArgs, 6000, tmpdir())
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            if (!clicked.ok && shouldRetryClickWithRestoreWindow(clicked.error)) {
              clicked = await runJson([...closeClickArgs, '--restore-window'], 6000, tmpdir())
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
            }
            if (clicked.ok) {
              // Fast path: if `click` returned a full snapshot confirming Find bar is already gone, skip redundant get-app-state.
              const closeTree = extractActionTree(clicked.result)
              if (closeTree && closeTree.length > 400 && !findChatFindInputInTree(closeTree)) {
                return { ok: true, matched: true, matchText, findBarClosed: true, closeMethod: 'close_button' }
              }
              await wait(LOCATE_CLOSE_VERIFY_DELAY_MS, signal)
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              const afterClose = await readTree()
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              if (!afterClose.ok) {
                return { ok: true, matched: true, matchText, findBarClosed: true, closeMethod: 'close_button' }
              }
              verifyTree = afterClose.treeText
              const stillBar = findChatFindInputInTree(verifyTree)
              if (!stillBar) {
                return { ok: true, matched: true, matchText, findBarClosed: true, closeMethod: 'close_button' }
              }
              if (!barStillOwnsMatchedQuery(stillBar)) {
                return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
              }
              freshBar = stillBar
            }
          }

          // Tier 2 (strictly guarded fallback): press Escape ONLY when AX focus is confirmed inside the Find input.
          if (!isFocusInsideFindInput(verifyTree, freshBar.inputIndex)) {
            return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
          }
          const escArgs = [
            'computer',
            'press-key',
            '--app',
            ORCA_BUNDLE_ID,
            ...winArgs,
            '--key',
            'Escape',
            '--no-screenshot',
            '--json'
          ]
          let esc = await runJson(escArgs, 5000, tmpdir())
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!esc.ok && shouldRetryClickWithRestoreWindow(esc.error)) {
            esc = await runJson([...escArgs, '--restore-window'], 5000, tmpdir())
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
          }
          if (!esc.ok) {
            return { ok: true, matched: true, matchText, findBarClosed: false, closeMethod: 'skipped' }
          }
          await wait(LOCATE_CLOSE_VERIFY_DELAY_MS, signal)
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const afterEsc = await readTree()
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const closedByEsc = !afterEsc.ok || !findChatFindInputInTree(afterEsc.treeText)
          return {
            ok: true,
            matched: true,
            matchText,
            findBarClosed: closedByEsc,
            closeMethod: closedByEsc ? 'escape' : 'skipped'
          }
        }

        let inlineMatchBar: ReturnType<typeof findChatFindInputInTree> = null

        if (valueAlreadyApplied(findBar) && findBar?.nextButtonIndex !== null && findBar) {
          // Re-center viewport onto the existing match when re-clicking the same old-turn card.
          const recenterRes = await runJson(
            [
              'computer',
              'click',
              '--app',
              ORCA_BUNDLE_ID,
              ...winArgs,
              '--element-index',
              String(findBar.nextButtonIndex),
              '--no-screenshot',
              '--json'
            ],
            6000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const recenterTree = extractActionTree(recenterRes.result)
          if (recenterTree) {
            const parsedBar = findChatFindInputInTree(recenterTree)
            if (parsedBar) {
              latestTree = recenterTree
              findBar = parsedBar
              inlineMatchBar = parsedBar
            }
          }
          await wait(100, signal)
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
        } else if (!valueAlreadyApplied(findBar)) {
          // Tier A: AX set-value directly on the Find input index (zero clipboard impact).
          const setRes = await runJson(
            [
              'computer',
              'set-value',
              '--app',
              ORCA_BUNDLE_ID,
              ...winArgs,
              '--element-index',
              String(findBar.inputIndex),
              '--value',
              cleanQuery,
              '--no-screenshot',
              '--json'
            ],
            6000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          // Fast path: inspect snapshot returned directly by `set-value` before sleeping or calling get-app-state!
          const setTree = extractActionTree(setRes.result)
          const setInlineBar = setTree ? findChatFindInputInTree(setTree) : null
          if (setInlineBar && valueAlreadyApplied(setInlineBar)) {
            latestTree = setTree
            findBar = setInlineBar
            inlineMatchBar = setInlineBar
          } else {
            await wait(80, signal)
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            const afterSet = await readTree()
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            if (afterSet.ok) {
              latestTree = afterSet.treeText
              findBar = findChatFindInputInTree(latestTree)
              if (findBar && valueAlreadyApplied(findBar)) {
                inlineMatchBar = findBar
              }
            }
          }
        }

        if (findBar && !valueAlreadyApplied(findBar)) {
          // Tier B: Focus verified Find input index, confirm AX focus is on Find input, then Cmd+A + paste-text.
          const focusClick = await runJson(
            [
              'computer',
              'click',
              '--app',
              ORCA_BUNDLE_ID,
              ...winArgs,
              '--element-index',
              String(findBar.inputIndex),
              '--no-screenshot',
              '--json'
            ],
            6000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const focusClickTree = extractActionTree(focusClick.result)
          const focusClickBar = focusClickTree ? findChatFindInputInTree(focusClickTree) : null
          if (focusClickBar && isFocusInsideFindInput(focusClickTree, focusClickBar.inputIndex)) {
            latestTree = focusClickTree
            findBar = focusClickBar
          } else {
            await wait(60, signal)
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            const focusSnap = await readTree()
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            if (!focusSnap.ok) {
              return { ok: false, matched: false, reason: 'input_failed', detail: focusSnap.error }
            }
            latestTree = focusSnap.treeText
            findBar = findChatFindInputInTree(latestTree)
          }
          if (!findBar || !isFocusInsideFindInput(latestTree, findBar.inputIndex)) {
            return {
              ok: false,
              matched: false,
              reason: 'input_failed',
              detail: '未能确认查找输入框已获焦点，已中止输入以防误打字'
            }
          }
          await runJson(
            ['computer', 'hotkey', '--app', ORCA_BUNDLE_ID, ...winArgs, '--key', 'CmdOrCtrl+A', '--no-screenshot', '--json'],
            5000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          await wait(30, signal)
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          // Re-verify focus right before pasting/typing.
          const pasted = await runJson(
            ['computer', 'paste-text', '--app', ORCA_BUNDLE_ID, ...winArgs, '--text', cleanQuery, '--no-screenshot', '--json'],
            6000,
            tmpdir()
          )
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!pasted.ok) {
            const typed = await runJson(
              [
                'computer',
                'type-text',
                '--app',
                ORCA_BUNDLE_ID,
                ...winArgs,
                '--element-index',
                String(findBar.inputIndex),
                '--text',
                cleanQuery,
                '--no-screenshot',
                '--json'
              ],
              6000,
              tmpdir()
            )
            if (isAborted()) {
              return { ok: false, matched: false, reason: 'aborted' }
            }
            if (!typed.ok) {
              return { ok: false, matched: false, reason: 'input_failed', detail: typed.error || pasted.error }
            }
          }
        }

        if (!findBar) {
          return { ok: false, matched: false, reason: 'find_bar_not_opened' }
        }

        // 5. Wait for Orca's full-history search (including paging earlier turns) to settle and actually jump to `1/N`.
        //    Check inline snapshot from `set-value`/recenter first so already-matched queries save an extra wait + tree scan.
        const pollDelays = [80, 120, 160, 220, 280, 340, 420, 500]
        let sawNoResultsOnce = false
        let jumpAttempts = 0
        const evaluateBar = async (
          curBar: ReturnType<typeof findChatFindInputInTree>,
          barTree: string
        ): Promise<LocateTurnInChatResult | null> => {
          if (!curBar) {
            return { ok: false, matched: false, reason: 'find_bar_not_opened' }
          }
          if (!valueAlreadyApplied(curBar)) {
            return null
          }
          if (curBar.status === 'matched') {
            return closeFindBarAfterMatch(curBar.statusText ?? undefined)
          }
          if (curBar.status === 'unfocused_match') {
            if (jumpAttempts < 2) {
              jumpAttempts += 1
              let jumpRes: { ok: boolean; result?: unknown; error?: string } | null = null
              if (curBar.nextButtonIndex !== null) {
                jumpRes = await runJson(
                  [
                    'computer',
                    'click',
                    '--app',
                    ORCA_BUNDLE_ID,
                    ...winArgs,
                    '--element-index',
                    String(curBar.nextButtonIndex),
                    '--no-screenshot',
                    '--json'
                  ],
                  6000,
                  tmpdir()
                )
              } else if (isFocusInsideFindInput(barTree, curBar.inputIndex)) {
                jumpRes = await runJson(
                  ['computer', 'press-key', '--app', ORCA_BUNDLE_ID, ...winArgs, '--key', 'Return', '--no-screenshot', '--json'],
                  6000,
                  tmpdir()
                )
              }
              if (isAborted()) {
                return { ok: false, matched: false, reason: 'aborted' }
              }
              const jumpTree = jumpRes ? extractActionTree(jumpRes.result) : ''
              if (jumpTree) {
                const afterJumpBar = findChatFindInputInTree(jumpTree)
                if (afterJumpBar && valueAlreadyApplied(afterJumpBar) && afterJumpBar.status === 'matched') {
                  return closeFindBarAfterMatch(afterJumpBar.statusText ?? undefined)
                }
              }
            }
            return null
          }
          if (curBar.status === 'no_results') {
            if (!sawNoResultsOnce) {
              sawNoResultsOnce = true
              return null
            }
            return {
              ok: false,
              matched: false,
              reason: 'no_results',
              matchText: curBar.statusText ?? undefined
            }
          }
          return null
        }

        if (inlineMatchBar) {
          const immediate = await evaluateBar(inlineMatchBar, latestTree)
          if (immediate) return immediate
        }

        for (const ms of pollDelays) {
          await wait(ms, signal)
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          const snap = await readTree()
          if (isAborted()) {
            return { ok: false, matched: false, reason: 'aborted' }
          }
          if (!snap.ok) {
            return {
              ok: false,
              matched: false,
              reason: isAccessibilityPermissionError(snap.error) ? 'permission_denied' : 'timeout',
              detail: snap.error
            }
          }
          latestTree = snap.treeText
          const curBar = findChatFindInputInTree(latestTree)
          const outcome = await evaluateBar(curBar, latestTree)
          if (outcome) return outcome
        }

        return { ok: false, matched: false, reason: 'timeout', detail: '等待原聊天查找结果超时' }
      } finally {
        options.signal?.removeEventListener('abort', onExternalAbort)
        if (activeLocateController === localController) {
          activeLocateController = null
        }
      }
    },

    async focusSession(session: LiveSession): Promise<{ ok: boolean; message?: string }> {
      // Only actual Bot Home chats go through `focusBotChat` (never non-BotHome child worktrees!).
      if ((session.isBotChat ?? Boolean(session.botName && !session.ownerBotName)) && session.botName) {
        const res = await this.focusBotChat(session.botName, session.id)
        if (res.ok) return { ok: true }
      }
      if (session.kind === 'terminal' && session.paneKey) {
        const list = await runOrcaJson(['terminal', 'list', '--json'])
        if (list.ok) {
          const terms = ((list.result as { terminals?: RawTerminalRow[] } | null)?.terminals ?? []) as RawTerminalRow[]
          const hit = terms.find((t) => t.tabId && t.leafId && `${t.tabId}:${t.leafId}` === session.paneKey && t.handle)
          if (hit?.handle) {
            const sw = await runOrcaJson(['terminal', 'switch', '--terminal', hit.handle, '--json'])
            if (sw.ok) return { ok: true }
          }
        }
      }
      const chatFocusOpts: FocusNativeChatOptions = {
        sessionId: bareSessionId(session.id),
        ...(session.paneKey ? { paneKey: session.paneKey } : {}),
        expectedState: session.interruption
          ? 'failed'
          : session.rawState === 'working'
            ? 'working'
            : session.rawState === 'waiting' || session.rawState === 'blocked'
              ? 'waiting'
              : 'done'
      }
      if (session.kind === 'chat') {
        const jumped = await tryClickNativeChat(session.activityTitle || session.title, chatFocusOpts)
        if (jumped.ok) return { ok: true }
      }
      if (!session.worktreeId) {
        return {
          ok: false,
          message: t('cli.focusManualClick', { workspace: session.workspace, title: session.title })
        }
      }
      const wtSelector = /^(?:folder:|id:|identity:|name:|path:)/.test(session.worktreeId)
        ? session.worktreeId
        : `id:${session.worktreeId}`
      const act = await runOrcaJson(['worktree', 'activate', '--worktree', wtSelector, '--json'])
      if (!act.ok) {
        return {
          ok: false,
          message: t('cli.focusManualOpen', { workspace: session.workspace, title: session.title })
        }
      }
      if (session.kind === 'chat') {
        const jumped = await tryClickNativeChat(session.activityTitle || session.title, {
          ...chatFocusOpts,
          initialDelayMs: 180
        })
        if (jumped.ok) return { ok: true }
      }
      return { ok: true }
    },

    async sendReply(session: LiveSession, text: string): Promise<{ ok: boolean; message?: string }> {
      const body = text.trim()
      if (!body) return { ok: false, message: t('cli.replyEmpty') }
      if (session.kind !== 'chat') {
        return { ok: false, message: t('cli.replyTerminalHint') }
      }
      const res = await runOrcaJson(
        ['agent', 'send', '--json', '--id', formatSessionRef(session.id), `--text=${body}`],
        20000
      )
      if (!res.ok) {
        return { ok: false, message: res.error || t('cli.replySendFailed') }
      }
      return { ok: true, message: t('cli.replySentWorking') }
    },

    async readRecoveryFacts(
      requests: readonly RecoveryFactsRequest[]
    ): Promise<Map<string, RecoveryFailureFacts> | null> {
      const out = new Map<string, RecoveryFailureFacts>()
      if (requests.length === 0) return out
      const DatabaseSync = await getNodeSqliteCtor()
      const sessionDb = resolveSessionDbPath()
      if (!DatabaseSync || !sessionDb) return null
      const opened: Array<InstanceType<NodeSqliteCtor>> = []
      const open = (file: string | null): SqliteReader | null => {
        if (!file) return null
        try {
          const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 })
          opened.push(db)
          return { all: (sql, ...params) => db.prepare(sql).all(...params) }
        } catch {
          return null
        }
      }
      try {
        const sessions = open(sessionDb)
        if (!sessions) return null
        const dbs = { sessions, orchestration: open(resolveOrchestrationDbPath()), items: open(resolveBotItemsDbPath()) }
        for (const req of requests) {
          const facts = readRecoveryFacts(dbs, req)
          if (facts) out.set(req.sessionId, facts)
        }
        return out
      } catch {
        return null
      } finally {
        for (const db of opened) {
          try {
            db.close()
          } catch {
            // ignore close error
          }
        }
      }
    },

    async resumeSession(
      session: LiveSession,
      text: string
    ): Promise<{ ok: boolean; via?: 'dispatch' | 'agent_send'; message?: string }> {
      const dispatchRef = normalizeDispatchHandle(session.openDispatchId)
      if (dispatchRef) {
        const res = await runOrcaJson(
          [
            'orchestration',
            'send',
            '--from',
            'plugin:board-pro',
            '--to',
            dispatchRef,
            '--type',
            'handoff',
            '--subject',
            t('worker.resume.prompt'),
            `--body=${text}`,
            '--json'
          ],
          15000
        )
        if (res.ok) {
          return { ok: true, via: 'dispatch', message: t('worker.resume.sent') }
        }
        if (res.uncertain) return { ok: false, message: t('worker.resume.uncertain') }
      }
      const sent = await this.sendReply(session, text)
      if (!sent.ok) {
        return { ok: false, message: sent.message || t('worker.resume.sendFailed') }
      }
      return { ok: true, via: 'agent_send', message: t('worker.resume.sent') }
    },


    hydrateResumeCatalogCache(persisted: PersistedResumeCatalogCache | null | undefined): boolean {
      if (!persisted || persisted.version !== 1 || !Array.isArray(persisted.agents)) return false
      const cleaned = persisted.agents
        .filter((a) => a && typeof a.id === 'string' && a.id.trim())
        .map((a) => {
          const id = a.id.trim()
          const name = String(a.name || id).trim()
          const models = Array.isArray(a.models)
            ? a.models
                .filter((m) => m && typeof m.id === 'string' && m.id.trim())
                .map((m) => cloneResumeModelOption(m))
            : []
          const modelsError =
            typeof a.modelsError === 'string' && a.modelsError.trim() ? a.modelsError.trim() : undefined
          return { id, name, models, modelsError }
        })
      if (cleaned.length === 0) return false
      const at =
        typeof persisted.updatedAt === 'number' && Number.isFinite(persisted.updatedAt) && persisted.updatedAt > 0
          ? persisted.updatedAt
          : 0
      if (resumeInstalledCache && resumeInstalledCache.at >= at) {
        return false
      }
      resumeInstalledCache = {
        at,
        agents: cleaned.map((a) => ({ id: a.id, name: a.name }))
      }
      resumeModelsCache.clear()
      for (const a of cleaned) {
        resumeModelsCache.set(a.id, {
          at,
          models: a.models,
          ...(a.modelsError ? { error: a.modelsError } : {}),
          isNegative: Boolean(a.modelsError || a.models.length === 0)
        })
      }
      resumeCatalogUpdatedAt = at
      return true
    },

    exportResumeCatalogCache(): PersistedResumeCatalogCache | null {
      if (!resumeInstalledCache || resumeInstalledCache.agents.length === 0) return null
      return {
        version: 1,
        updatedAt: resumeCatalogUpdatedAt || resumeInstalledCache.at,
        agents: resumeInstalledCache.agents.map((a) => {
          const entry = resumeModelsCache.get(a.id)
          const models = (entry?.models ?? []).map((m) => cloneResumeModelOption(m))
          return {
            id: a.id,
            name: a.name,
            models,
            ...(entry?.error ? { modelsError: entry.error } : {})
          }
        })
      }
    },

    async warmupResumeCatalog(onUpdated?: (agents: ResumeAgentOption[]) => void): Promise<ResumeAgentOption[]> {
      try {
        const listed = await this.listResumeAgents?.('', { allowStale: false })
        if (listed?.ok && listed.agents.length > 0) {
          try {
            onUpdated?.(listed.agents)
          } catch {
            // Never let observer callback failure break background warmup.
          }
          return listed.agents
        }
      } catch {
        // Warmup is best-effort and must never throw.
      }
      if (!resumeInstalledCache || resumeInstalledCache.agents.length === 0) return []
      const nowMs = getNow()
      const limits = resumeQuotaCache?.limits ?? {}
      return resumeInstalledCache.agents.map((a) => {
        const entry = resumeModelsCache.get(a.id)
        const models = (entry?.models ?? []).map((m) => cloneResumeModelOption(m))
        const quota = quotaForAgent(a.id, limits, nowMs)
        const bucketKey = AGENT_RATE_LIMIT_KEY[a.id]
        const exhaustedModels = exhaustedModelsFromBuckets(
          a.id,
          bucketKey ? limits[bucketKey] : null,
          models.map((m) => m.id),
          nowMs
        )
        return {
          id: a.id,
          name: a.name,
          isCurrent: false,
          quota,
          models,
          ...(exhaustedModels ? { exhaustedModels } : {}),
          ...(entry?.error ? { modelsError: entry.error } : {})
        }
      })
    },

    async listResumeAgents(
      _worktreeId = '',
      options?: ListResumeAgentsOptions
    ): Promise<ListResumeAgentsResult> {
      const hasUsableCatalogCache = (): boolean =>
        Boolean(resumeInstalledCache && resumeInstalledCache.agents.length > 0)

      const isModelEntryFresh = (
        entry: { at: number; isNegative: boolean } | undefined,
        nowMs: number
      ): boolean => {
        if (!entry) return false
        const ttl = entry.isNegative ? RESUME_AGENT_ERROR_TTL_MS : RESUME_CATALOG_TTL_MS
        return nowMs - entry.at < ttl
      }

      const isCatalogStale = (nowMs: number): boolean => {
        if (!resumeInstalledCache || resumeInstalledCache.agents.length === 0) return true
        if (nowMs - resumeInstalledCache.at >= RESUME_CATALOG_TTL_MS) return true
        for (const a of resumeInstalledCache.agents) {
          if (!isModelEntryFresh(resumeModelsCache.get(a.id), nowMs)) return true
        }
        return false
      }

      const isQuotaStale = (nowMs: number): boolean =>
        !resumeQuotaCache || nowMs - resumeQuotaCache.at >= RESUME_QUOTA_TTL_MS

      const buildSnapshot = (nowMs: number): ResumeAgentOption[] => {
        if (!resumeInstalledCache) return []
        const limits = resumeQuotaCache?.limits ?? {}
        return resumeInstalledCache.agents.map((a): ResumeAgentOption => {
          const quota = quotaForAgent(a.id, limits, nowMs)
          const entry = resumeModelsCache.get(a.id)
          const models = (entry?.models ?? []).map((m) => cloneResumeModelOption(m))
          const bucketKey = AGENT_RATE_LIMIT_KEY[a.id]
          const ex = exhaustedModelsFromBuckets(
            a.id,
            bucketKey ? limits[bucketKey] : null,
            models.map((m) => m.id),
            nowMs
          )
          return {
            id: a.id,
            name: a.name,
            isCurrent: false,
            quota,
            models,
            ...(ex ? { exhaustedModels: ex } : {}),
            ...(entry?.error ? { modelsError: entry.error } : {})
          }
        })
      }

      const fetchAgentModels = (
        agentId: string,
        force: boolean
      ): Promise<{ at: number; models: ResumeModelOption[]; error?: string; isNegative: boolean }> => {
        const nowMs = getNow()
        const cached = resumeModelsCache.get(agentId)
        if (!force && isModelEntryFresh(cached, nowMs)) {
          return Promise.resolve(cached!)
        }
        const existing = inflightModelPromises.get(agentId)
        if (existing) return existing
        // Omit `--worktree`: real CLI probes confirmed identical catalogs across worktrees while avoiding `omp`'s 1.25s per-worktree re-probe.
        const promise = (async () => {
          const res = await runJson(['agent', 'models', '--agent', agentId, '--json'], RESUME_MODELS_TIMEOUT_MS)
          const doneAt = getNow()
          let models: ResumeModelOption[] = []
          let error: string | undefined
          if (res.ok) {
            models = parseModelCatalog((res.result as { models?: unknown } | null)?.models)
            if (models.length === 0) error = t('cli.noModelsForAgent')
          } else {
            error = res.error || t('cli.listModelsFailed')
          }
          const entry = {
            at: doneAt,
            models,
            ...(error ? { error } : {}),
            isNegative: Boolean(error || models.length === 0)
          }
          resumeModelsCache.set(agentId, entry)
          return entry
        })().finally(() => {
          inflightModelPromises.delete(agentId)
        })
        inflightModelPromises.set(agentId, promise)
        return promise
      }

      const ensureQuotaFresh = (force: boolean): Promise<Record<string, RawRateLimit | null>> => {
        const nowMs = getNow()
        if (!force && resumeQuotaCache && nowMs - resumeQuotaCache.at < RESUME_QUOTA_TTL_MS) {
          return Promise.resolve(resumeQuotaCache.limits)
        }
        if (inflightQuotaPromise) return inflightQuotaPromise
        const gen = resumeQuotaGeneration
        const promise = (async () => {
          const res = await runJson(['account', 'list', '--json'], 12000)
          const doneAt = getNow()
          const limits = res.ok
            ? (((res.result as { rateLimits?: Record<string, RawRateLimit | null> } | null)?.rateLimits ?? {}) as Record<
                string,
                RawRateLimit | null
              >)
            : (resumeQuotaCache?.limits ?? {})
          if (gen === resumeQuotaGeneration) {
            resumeQuotaCache = { at: doneAt, limits }
          }
          return limits
        })().finally(() => {
          if (inflightQuotaPromise === promise) inflightQuotaPromise = null
        })
        inflightQuotaPromise = promise
        return promise
      }

      const ensureCatalogFresh = (force: boolean): Promise<{ ok: boolean; message?: string }> => {
        const nowMs = getNow()
        if (!force && !isCatalogStale(nowMs)) {
          return Promise.resolve({ ok: true })
        }
        if (inflightCatalogPromise) {
          if (!force || inflightCatalogForce) return inflightCatalogPromise
          return inflightCatalogPromise.then(() => ensureCatalogFresh(true))
        }
        inflightCatalogForce = force
        const promise = (async () => {
          const startNow = getNow()
          if (force || !resumeInstalledCache || startNow - resumeInstalledCache.at >= RESUME_CATALOG_TTL_MS) {
            const res = await runJson(['agent', 'installed', '--json'], 10000)
            if (!res.ok) {
              return { ok: false, message: res.error || t('cli.listInstalledFailed') }
            }
            const rawAgents = ((res.result as { agents?: { id?: string; name?: string }[] } | null)?.agents ?? [])
            const installedAt = getNow()
            resumeInstalledCache = {
              at: installedAt,
              agents: rawAgents
                .filter((a) => typeof a.id === 'string' && a.id.trim())
                .map((a) => ({ id: (a.id as string).trim(), name: (a.name || a.id || '').trim() }))
            }
          }
          const agentsToLoad = resumeInstalledCache?.agents ?? []
          await Promise.all(agentsToLoad.map((a) => fetchAgentModels(a.id, force)))
          resumeCatalogUpdatedAt = getNow()
          return { ok: true }
        })().finally(() => {
          if (inflightCatalogPromise === promise) {
            inflightCatalogPromise = null
            inflightCatalogForce = false
          }
        })
        inflightCatalogPromise = promise
        return promise
      }

      const nowMs = getNow()
      const refresh = options?.refresh === true
      const allowStale = options?.allowStale === true && !refresh
      const refreshQuotaOnly = options?.refreshQuotaOnly === true && !refresh

      if (refreshQuotaOnly && hasUsableCatalogCache()) {
        await ensureQuotaFresh(true)
        return { ok: true, agents: buildSnapshot(getNow()), stale: false }
      }

      if (allowStale && hasUsableCatalogCache()) {
        const needCatalog = isCatalogStale(nowMs)
        const needQuota = isQuotaStale(nowMs)
        const stale = needCatalog || needQuota
        const snapshot = buildSnapshot(nowMs)
        if (stale) {
          const bgCatalog = needCatalog ? ensureCatalogFresh(false) : Promise.resolve({ ok: true })
          const bgQuota = needQuota ? ensureQuotaFresh(false) : Promise.resolve(resumeQuotaCache?.limits ?? {})
          void Promise.all([bgCatalog, bgQuota])
            .then(() => {
              if (!hasUsableCatalogCache()) return
              try {
                options?.onBackgroundRefreshed?.(buildSnapshot(getNow()))
              } catch {
                // Never propagate observer callback errors from detached background refresh.
              }
            })
            .catch(() => {
              // Background refresh failures stay silent and keep serving cached entries.
            })
        }
        return { ok: true, agents: snapshot, stale }
      }

      // Run installed+models and account-list concurrently instead of serial waterfall.
      const [catalogRes] = await Promise.all([
        ensureCatalogFresh(refresh),
        ensureQuotaFresh(refresh || refreshQuotaOnly)
      ])
      if (!catalogRes.ok && !hasUsableCatalogCache()) {
        return { ok: false, agents: [], message: catalogRes.message || t('cli.listInstalledFailed') }
      }
      return { ok: true, agents: buildSnapshot(getNow()), stale: false }
    },

    async listAgentAccounts(): Promise<AgentAccountInfo[]> {
      const res = await runOrcaJson(['account', 'list', '--json'], 12000)
      return res.ok ? parseAgentAccounts(res.result) : []
    },

    async setBotModel(botName: string, modelId: string): Promise<{ ok: boolean; message?: string }> {
      const res = await runOrcaJson(['bot', 'set', '--bot', botName, '--model', modelId, '--json'], 20000)
      return res.ok ? { ok: true } : { ok: false, message: res.error || t('cli.botSetFailed') }
    },

    async selectAgentAccount(agent: string, accountId: string): Promise<{ ok: boolean; message?: string }> {
      const res = await runJson(['account', 'select', '--agent', agent, '--account', accountId, '--json'], 20000)
      if (!res.ok) return { ok: false, message: res.error || t('cli.accountSelectFailed') }
      // Quota windows belong to the account that was active: drop the cache and invalidate in-flight reads so the next listing reads the new one.
      resumeQuotaGeneration += 1
      resumeQuotaCache = null
      inflightQuotaPromise = null
      return { ok: true }
    },

    async launchAgentChat(args: string[]): Promise<{ ok: boolean; sessionId?: string; message?: string }> {
      const res = await runOrcaJson(args, 60000)
      if (!res.ok) return { ok: false, message: res.error || t('cli.launchChatFailed') }
      const outcome = (res.result as { outcome?: { sessionId?: string } } | null)?.outcome
      return { ok: true, ...(outcome?.sessionId ? { sessionId: outcome.sessionId } : {}) }
    },

    async sendBotHandoff(
      botName: string,
      subject: string,
      body: string,
      chatId?: string
    ): Promise<{ ok: boolean; message?: string; uncertain?: boolean }> {
      const res = await runOrcaJson(
        [
          'orchestration',
          'send',
          '--from',
          'plugin:board-pro',
          '--to',
          `bot:${botName}`,
          ...(chatId ? ['--chat', bareSessionId(chatId)] : []),
          '--type',
          'handoff',
          '--subject',
          subject,
          `--body=${body}`,
          '--json'
        ],
        15000
      )
      return res.ok
        ? { ok: true }
        : {
            ok: false,
            message: res.error || t('cli.handoffSendFailed', { bot: botName }),
            ...(res.uncertain ? { uncertain: true } : {})
          }
    },

    async listWorkerRows(): Promise<WorkerListRow[]> {
      const res = await runOrcaJson(['orchestration', 'worker-list', '--json'], 10000)
      if (!res.ok) return []
      return ((res.result as { workers?: WorkerListRow[] } | null)?.workers ?? []) as WorkerListRow[]
    },

    async readLatestReply(sessionId: string): Promise<{ ok: boolean; text: string; prompt?: string; error?: string }> {
      const res = await runOrcaJson(['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'])
      if (!res.ok) {
        return { ok: false, text: '', error: res.error || t('cli.readTranscriptFailed') }
      }
      const entries =
        ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      const maxChars = 4000
      let replyIdx = -1
      let replyText = ''
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) {
          replyIdx = i
          const full = entry.text.trim()
          // Stay safely below Orca's 16 KiB per-text render cap (UTF-8 Chinese chars are 3 bytes).
          replyText =
            full.length > maxChars
              ? `${full.slice(0, maxChars).trimEnd()}\n\n${t('cli.replyTruncatedNotice')}`
              : full
          break
        }
      }
      let promptText: string | undefined
      const searchStart = replyIdx >= 0 ? replyIdx - 1 : entries.length - 1
      for (let i = searchStart; i >= 0; i -= 1) {
        const entry = entries[i]
        if (entry.kind === 'message' && entry.role === 'user' && entry.text?.trim()) {
          const full = entry.text.trim()
          if (isOrcaWorkerPreamble(full)) continue
          promptText = full.length > maxChars ? `${full.slice(0, maxChars).trimEnd()}…` : full
          break
        }
      }
      return {
        ok: true,
        text: replyText || t('cli.replyNoAssistantBody'),
        ...(promptText ? { prompt: promptText } : {})
      }
    },

    async listBots(): Promise<BotCatalogRow[]> {
      const nowMs = Date.now()
      if (cachedBotCatalog.length === 0 || nowMs - botListFetchedAt >= BOT_LIST_TTL_MS) {
        const botsRes = await runOrcaJson(['bot', 'list', '--json'], 6000)
        if (botsRes.ok) {
          const bots = ((botsRes.result as { bots?: RawBotRow[] } | null)?.bots ?? []) as RawBotRow[]
          cachedBotNames = bots.map((b) => (b.name || '').trim()).filter(Boolean)
          cachedBotCatalog = bots
            .filter((b) => Boolean((b.name || '').trim()))
            .map((b) => {
              const raw = b as RawBotRow & { id?: string; agent?: string; paused?: boolean; emoji?: string }
              return {
                id: raw.id || `bot:${(raw.name || '').trim()}`,
                name: (raw.name || '').trim(),
                ...(raw.emoji ? { emoji: raw.emoji } : {}),
                ...(raw.agent ? { agent: raw.agent } : {}),
                ...(raw.paused ? { paused: true } : {})
              }
            })
          botListFetchedAt = nowMs
        }
      }
      return cachedBotCatalog
    },

    async inspectNonOwnerSnapshotHints(sessionIds: readonly string[]): Promise<{
      automationSessionIds: string[]
      nonOwnerPromptsBySession: Record<string, string[]>
    }> {
      const empty = { automationSessionIds: [] as string[], nonOwnerPromptsBySession: {} as Record<string, string[]> }
      const dbPath = resolveSessionDbPath()
      if (!dbPath) return empty
      const bareIds = [...new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))]
      const uri = toReadOnlySqliteFileUri(dbPath)
      const script = [
        'import json, sqlite3, sys',
        'uri = sys.argv[1]',
        'ids = json.loads(sys.argv[2])',
        'con = sqlite3.connect(uri, uri=True, timeout=0.8)',
        'auto_sql = """',
        '    SELECT ji.session_id',
        '    FROM journal_items ji',
        '    WHERE ji.hidden = 0 AND ji.prompt = 1 AND ji.item_id NOT LIKE \'legacy:%:step%\'',
        '    GROUP BY ji.session_id',
        '    HAVING MAX(CASE WHEN json_extract(ji.payload_json, \'$.body.origin\') = \'automation-run\'',
        '                      OR json_extract(ji.payload_json, \'$.body.automationRun\') IS NOT NULL',
        '                    THEN 1 ELSE 0 END) = 1',
        '       AND MIN(CASE WHEN json_extract(ji.payload_json, \'$.body.origin\') = \'automation-run\'',
        '                      OR json_extract(ji.payload_json, \'$.body.automationRun\') IS NOT NULL',
        '                    THEN 1 ELSE 0 END) = 1',
        '"""',
        'auto_ids = [row[0] for row in con.execute(auto_sql)]',
        'non_owner_by_sid = {}',
        'if ids:',
        '    CHUNK = 300',
        '    for i in range(0, len(ids), CHUNK):',
        '        chunk = ids[i:i+CHUNK]',
        '        ph = ",".join("?" for _ in chunk)',
        '        sql = f"""',
        '            SELECT ji.session_id, json_extract(ji.payload_json, \'$.body.blocks[0].text\')',
        '            FROM journal_items ji',
        '            WHERE ji.session_id IN ({ph})',
        '              AND ji.hidden = 0',
        '              AND ji.prompt = 1',
        '              AND (',
        '                json_extract(ji.payload_json, \'$.body.from\') IS NOT NULL',
        '                OR json_extract(ji.payload_json, \'$.body.origin\') = \'automation-run\'',
        '                OR json_extract(ji.payload_json, \'$.body.automationRun\') IS NOT NULL',
        '              )',
        '            ORDER BY ji.rowid DESC',
        '            LIMIT 400',
        '        """',
        '        for sid, txt in con.execute(sql, chunk):',
        '            if isinstance(txt, str) and txt.strip():',
        '                non_owner_by_sid.setdefault(sid, []).append(txt[:280])',
        'print(json.dumps({"automationSessionIds": auto_ids, "nonOwnerPromptsBySession": non_owner_by_sid}, ensure_ascii=False))'
      ].join('\n')
      return new Promise((resolve) => {
        execFile('python3', ['-c', script, uri, JSON.stringify(bareIds)], { timeout: 2500, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (err || !stdout?.trim()) {
            resolve(empty)
            return
          }
          try {
            const parsed = JSON.parse(stdout) as {
              automationSessionIds?: string[]
              nonOwnerPromptsBySession?: Record<string, string[]>
            }
            resolve({
              automationSessionIds: Array.isArray(parsed?.automationSessionIds) ? parsed.automationSessionIds : [],
              nonOwnerPromptsBySession:
                parsed?.nonOwnerPromptsBySession && typeof parsed.nonOwnerPromptsBySession === 'object'
                  ? parsed.nonOwnerPromptsBySession
                  : {}
            })
          } catch {
            resolve(empty)
          }
        })
      })
    },

    async readSessionLaunchInfo(sessionId: string): Promise<SessionLaunchInfo | null> {
      const dbPath = resolveSessionDbPath()
      const bare = bareSessionId(sessionId)
      if (!dbPath || !bare) return null
      const script = [
        'import sqlite3, sys',
        'con = sqlite3.connect(sys.argv[1], uri=True, timeout=1.0)',
        'row = con.execute("SELECT record_json FROM agent_session_records WHERE session_id = ?", (sys.argv[2],)).fetchone()',
        'print(row[0] if row and row[0] else "")'
      ].join('\n')
      return new Promise((resolve) => {
        execFile(
          'python3',
          ['-c', script, toReadOnlySqliteFileUri(dbPath), bare],
          { timeout: 2500, maxBuffer: 1024 * 1024 },
          (err, stdout) => {
            if (err || !stdout?.trim()) {
              resolve(null)
              return
            }
            resolve(parseSessionLaunchRecord(stdout.trim()))
          }
        )
      })
    },

    async readOwnerUtterancesSince(afterRowId: number, limit?: number): Promise<UtteranceIndexDelta | null> {
      const dbPath = resolveSessionDbPath()
      if (!dbPath) return null
      return readOwnerUtterancesFromDbFile(dbPath, afterRowId, limit)
    },

    async readSessionTranscript(sessionId: string): Promise<TranscriptMessage[]> {
      if (dbTranscriptReader) {
        const fastMsgs = await dbTranscriptReader(sessionId, 120).catch(() => null)
        if (fastMsgs && fastMsgs.length > 0) {
          return fastMsgs
        }
      }
      const res = await runJson(
        ['agent', 'read', '--json', '--id', formatSessionRef(sessionId), '--limit', '100'],
        10000
      )
      if (!res.ok) return []
      const entries =
        ((res.result as { entries?: { kind?: string; role?: string; text?: string }[] } | null)?.entries ?? [])
      const out: TranscriptMessage[] = []
      for (const entry of entries) {
        if (entry.kind !== 'message' || !entry.text?.trim()) continue
        if (entry.role === 'user' || entry.role === 'assistant') {
          out.push({ role: entry.role, text: entry.text.trim() })
        }
      }
      return out
    },

    async renameSessionTitle(
      session: Pick<LiveSession, 'id' | 'kind' | 'paneKey' | 'botName' | 'isHomeChat'>,
      title: string
    ): Promise<boolean> {
      // Never mutate Orca's native Bot Home Chat title; Home Chat AI titles live solely in local title-ledger-v1.
      if (session.isHomeChat) return false
      const clean = title.trim()
      if (!clean || !session.id) return false
      const bare = bareSessionId(session.id)
      let ok = false
      const chatRes = await runOrcaJson(['chat', 'rename', '--session', bare, '--name', clean, '--json'], 8000)
      if (chatRes.ok) ok = true

      if ((session.kind === 'terminal' || (!ok && isCliTerminalPaneKey(session.paneKey))) && session.paneKey) {
        const termsRes = await runJson(['terminal', 'list', '--json'], 6000)
        if (termsRes.ok) {
          const terms =
            ((termsRes.result as { terminals?: { handle?: string; tabId?: string; leafId?: string }[] } | null)
              ?.terminals ?? [])
          const handle = matchTerminalHandleForSession(terms, session.paneKey)
          if (handle) {
            const termRename = await runJson(
              ['terminal', 'rename', '--terminal', handle, '--title', clean, '--json'],
              8000
            )
            if (termRename.ok) {
              ok = true
            } else {
              const paneRename = await runJson(
                ['terminal', 'set-pane-title', '--terminal', handle, '--title', clean, '--json'],
                8000
              )
              if (paneRename.ok) ok = true
            }
          }
        }
      }
      if (ok) {
        syncCachedSessionTitle(botMetaCache, cachedWorktrees, session.id, clean, session.botName)
      }
      return ok
    },

    async insertTextIntoActiveChat(text: string): Promise<InsertQuoteIntoComposerResult> {
      return insertQuoteIntoActiveChatComposer(text, {
        runOrcaJson: (args, timeoutMs) => runOrcaJson(args, timeoutMs, tmpdir()),
        sleep,
        shouldRetryClickWithRestoreWindow,
        cachedWindowId: cachedOrcaWindowId,
        onWindowIdResolved: (winId) => {
          cachedOrcaWindowId = winId
        }
      })
    },

    async readBackgroundTasksForSessions(sessionIds: readonly string[]) {
      return readBackgroundTasksForSessions(sessionIds)
    },

    async readActiveDockSubtasksForSessions(sessionIds: readonly string[]) {
      const [signals, botItems] = await Promise.all([
        readOrchestrationCrossBotSignals(sessionIds),
        readBotItemChatStates().catch(() => ({
          ok: false,
          rows: [] as RawBotItemChatState[],
          latestClosedAtByChatId: {} as Record<string, number>
        }))
      ])
      if (!signals.ok && !botItems.ok) return signals
      return {
        ...signals,
        ok: signals.ok || botItems.ok,
        ...(botItems.ok
          ? {
              botItemChatStates: botItems.rows,
              botItemClosedAtByChatId: botItems.latestClosedAtByChatId ?? {}
            }
          : {})
      }
    },

    async probeActiveChatTab(): Promise<ActiveChatTabProbeResult> {
      if (process.platform !== 'darwin') {
        return { kind: 'unknown', reason: 'unsupported_platform' }
      }
      const runProbe = async (windowId: number | null) =>
        runOrcaJson(
          [
            'computer',
            'get-app-state',
            '--app',
            ORCA_BUNDLE_ID,
            ...(typeof windowId === 'number' ? ['--window-id', String(windowId)] : []),
            '--session',
            ACTIVE_TAB_PROBE_SESSION_ID,
            '--no-screenshot',
            '--json'
          ],
          5000,
          tmpdir()
        )

      let res = await runProbe(cachedOrcaWindowId)
      if (!res.ok && cachedOrcaWindowId !== null && !isAccessibilityPermissionError(res.error)) {
        cachedOrcaWindowId = null
        res = await runProbe(null)
      }
      if (!res.ok) {
        return {
          kind: 'unknown',
          reason: isAccessibilityPermissionError(res.error) ? 'permission_denied' : 'probe_failed'
        }
      }
      const snap = (res.result as {
        snapshot?: {
          treeText?: string
          window?: { id?: number; isMinimized?: boolean; isOffscreen?: boolean }
        }
      } | null)?.snapshot
      if (snap?.window && (snap.window.isMinimized || snap.window.isOffscreen)) {
        return { kind: 'unknown', reason: 'window_hidden' }
      }
      if (typeof snap?.window?.id === 'number') {
        cachedOrcaWindowId = snap.window.id
      }
      return parseActiveChatFromAxTree(snap?.treeText)
    }
  }
}
