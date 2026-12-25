// Lock-free background worker for Board Pro (`chaoc2624.board-pro`):
// - Dual-track CLI polling outside any write lock + monotonic Fencing Token (`stateRevision`)
// - Zero idle disk writes (`dirty === false` skips storage.set, panels.post, and redundant statusBar.update)
// - Sub-millisecond hot panel reads + persisted view cache hydration (`board-view-cache-v1`) + async SWR
// - One-time read-only migration from `local.triage-inbox` (v2 lossless) or `ahang008.review-board` (v1 fallback), NEVER writing to source directories
// - First-class Snooze, non-blocking batch clear + 60s Undo, and `(sessionId, replyHash)` full-reply cache
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type {
  ActionResult,
  AnswerNeedsYouResult,
  BatchRelayInput,
  BatchRelayItemResult,
  BatchRelayOptionsResult,
  BatchRelayResult,
  BoardQueryDoneResult,
  BoardSearchResult,
  BoardSettingsView,
  BoardSnapshot,
  BoardSnapshotCounts,
  CardQuoteResult,
  ClearNonBlockingResult,
  CommandRoomSnapshot,
  DensityMode,
  LanguageSetting,
  LiveSession,
  NeedsYouItem,
  NeedsYouReplyRoute,
  PersistedResumeCatalogCache,
  QuotaSwitchOptionsResult,
  QuotaSwitchTarget,
  RelayFallbackReasonCode,
  ResumeAgentOption,
  ResumeHandoffInfo,
  ResumeOptionsResult,
  ResumeWithResult,
  RawAgentState,
  RecentArrivalsView,
  ReplyDetailResult,
  SnoozeModeSetting,
  TitleProviderSetting,
  TodoDispatchResult,
  TodoMutationResult,
  TodoSnapshot,
  TodoWorkspaceOption,
  TurnLocateFallback,
  WorklogCommit,
  WorklogSnapshot,
  WorkspaceScopeSetting
} from './protocol'
import { LANGUAGE_STORAGE_KEY, getLocale, localizeSentinelText, normalizeLocale, setLocale, t, type Locale } from './i18n/index'
import { createUtteranceIndexStore } from './utteranceIndex'
import { searchBoardCards } from './utteranceSearch'
import { computeDoneAuthoritativeCounts, queryDonePage } from './donePagination'
import { buildCommandRoomSnapshot, type BotCatalogRow } from './commandRoom'
import {
  RESUME_SWITCH_STORE_KEY,
  buildAgentLaunchArgs,
  buildBatchTreeTakeoverAddendum,
  buildBotRelayPrompt,
  buildCoordinatorHandoff,
  buildRelayPrompt,
  choiceSummary,
  classifyResumeSwitch,
  emptyResumeSwitchStore,
  enrichNeedsYouRelayPrompt,
  evaluateCoordinatorAvailability,
  extractTaskText,
  handoffForSession,
  isRealBotChat,
  normalizeResumeSwitchStore,
  pickRecommendedAgent,
  recordHandoff,
  rememberChoice,
  resolveWorkerIdentity,
  validateSwitchChoice,
  worktreeSelector,
  type BatchTreeTakeoverDescendant,
  type ResumeSwitchStore,
  type ValidatedChoice,
  type WorkerIdentity
} from './resumeSwitch'
import { buildQuotaSwitchTargets, isCrossAgentQuotaTarget } from './quotaSwitch'
import { isQuotaFailure } from './quotaErrors'
import {
  ACTION_SETTLE_MS,
  DEFAULT_RECOVERY_ALLOWLIST,
  RECOVERY_STORE_KEY,
  buildContinuePrompt,
  buildReportBackAddendum,
  emptyRecoveryStore,
  isBareContinueText,
  markIncidentRead,
  normalizeRecoveryStore,
  parseRecoveryAllowlist,
  pickRecoveryTarget,
  planRecovery,
  recordAttemptResult,
  recordAttemptStart,
  resolveLineageKey,
  type RecoveryAction,
  type RecoveryCandidate,
  type RecoveryFailureFacts,
  type RecoveryStore,
  type RecoveryTarget,
  type RecoveryTargetState
} from './recovery'
import { isBatchRelayEligibleInterruption, isSystemNoticeSession } from './batchRelay'
import {
  buildNeedsYouRelayPrompt,
  buildNeedsYouRerouteBody,
  resolveNeedsYouReplyRoute
} from './needsYouRoute'
import {
  buildTitleContextFromTranscript,
  computeHomeChatTurnFingerprint,
  computeTitleRetryCooldownMs,
  emptyTitleLedger,
  fitTitleLedgerForStorage,
  generateSemanticTitle,
  isNonOwnerPersistedTurnText,
  isNonOwnerTurnPrompt,
  normalizeTitleLedger,
  rememberTitle,
  requestTitleFromPrompt,
  resolveHomeChatDisplayTitle,
  resolveSessionTitleRoute,
  shouldFollowSessionModel,
  stripLegacyStampPrefix,
  titleNeedsAiUpgrade,
  type PersistedTitleLedger,
  type TitleConfig,
  type TitleLedgerRecord,
  type TranscriptMessage
} from './titler'
import { formatTurnLocateFallback, pickTurnSearchSnippet } from './turnLocate'
import { formatCardQuoteReference, writeTextToSystemClipboard } from './quoteReference'
import { matchActiveSessionByTab, type SessionFallbackContent } from './activeChatProbe'
import {
  RESUME_CATALOG_STORE_KEY,
  bareSessionId,
  createOrcaCliAdapter,
  isWorkerDispatchEffectivelyActive,
  resumeCatalogFingerprint,
  type CollectedSessionFact,
  type CollectedWorldFacts,
  type EnrichedLiveSession,
  type FocusNativeChatOptions,
  type ListSessionsOptions,
  type OrcaCliAdapter,
  type RawActiveDockWorkerFact
} from './orcaCli'
import {
  STORAGE_V3_LEDGER_KEY,
  STORAGE_V3_TURNS_KEY,
  buildRawInterruption,
  collectedFactsToRawWorldSnapshot,
  createEmptyCarryState,
  dedupeHistoricalTurns,
  emptyLedgerV3,
  emptyTurnHistoryV3,
  fitLedgerV3ToBudget,
  fitTurnHistoryV3ToBudget,
  isCrossBotEdgeOpenForPropagation,
  isSameAckedInterruptionSig,
  isRunningLiveness,
  migrateV2ToV3,
  needsYouItemToRawFact,
  normalizeBareSessionId,
  projectBoardModel,
  type ActiveTurnTracker,
  type BoardModel,
  type EngineCarryState,
  type HistoricalTurn,
  type RawRecoveryFact,
  type RawSessionFact,
  type RawWorldSnapshot,
  type SessionIntentRecord,
  type TurnHistoryStoreV3,
  type UserIntentLedger
} from './domain/index'
import {
  serializeQuestionAnswerEntries,
  validateStructuredAnswers
} from './ui/questionAnswerState'
import {
  archiveDecisionIntent,
  archiveHistoricalTurn,
  archiveSessionIntent,
  cleanFullPromptText,
  clearNonBlockingIntents,
  completeDecisionIntent,
  completeSessionIntent,
  deriveBoardState,
  forceCompleteWorkingSessionIntent,
  hashText,
  isHandoffActiveForSession,
  isSilentReply,
  isTurnSnapshotId,
  isWorkspaceHidden,
  markNonBlockingReadIntents,
  markSessionReadIntent,
  markSessionUnreadIntent,
  migrateLegacyV1ToV3,
  normalizeLedgerV3,
  normalizeReplyHash,
  normalizeTurnHistoryV3,
  parseHiddenWorkspaces,
  projectBoardSnapshotData,
  renameHistoricalTurn,
  reopenDecisionIntent,
  reopenSessionIntent,
  snoozeDecisionIntent,
  snoozeSessionIntent,
  unarchiveDecisionIntent,
  unarchiveHistoricalTurn,
  unarchiveSessionIntent,
  undoClearIntents,
  unsnoozeSessionIntent,
  type ProjectedBoardData
} from './state'
import {
  fitBoardViewCacheForStorage,
  measureJsonBytes,
  PANEL_MESSAGE_SAFE_BUDGET_BYTES,
  safeStorageSet,
  STORAGE_SAFE_BUDGET_BYTES,
  type StorageFitFn
} from './storageBudget'
import {
  buildTodoPrompt,
  createTodo,
  deleteTodo,
  emptyTodoStore,
  markTodoDispatched,
  normalizeTodoStore,
  sortTodos,
  updateTodo,
  type PersistedTodoStore
} from './todos'
import {
  buildAiSummaryAgentPrompt,
  buildWorklogSnapshot,
  buildWorklogSummary,
  emptyWorklogStore,
  fitWorklogStoreForStorage,
  mergeHistorySessions,
  mergeWorklogStores,
  normalizeWorklogStore,
  recordDecisionToWorklog,
  recordSessionToWorklog,
  recordTodoDoneToWorklog,
  renderWorklogMarkdown,
  writeAiSummaryContextFile,
  type PersistedWorklogStore,
  type WorkspaceMeta
} from './worklog'

export const LEDGER_KEY = STORAGE_V3_LEDGER_KEY
export const TURN_HISTORY_KEY = STORAGE_V3_TURNS_KEY
/** Legacy v2 storage key — read-only migration source, NEVER modified or deleted by Storage v3. */
export const STORE_KEY = 'triage-store-v2'
export const LEGACY_MIGRATION_FLAG_KEY = 'legacy-migration-v3-done'
export const NON_OWNER_TURNS_CLEANED_KEY = 'turn-history-v3-non-owner-cleaned'
export const VIEW_CACHE_KEY = 'board-view-cache-v1'
export const WORKLOG_STORE_KEY = 'worklog-store-v1'
export const TODO_STORE_KEY = 'todo-store-v1'
export const TITLE_LEDGER_KEY = 'title-ledger-v1'

const HUB_RELATIVE_PATH = '.board-pro/BoardPro'
const HISTORY_SYNC_INTERVAL_MS = 3 * 60 * 1000
const DEFAULT_DISPATCH_AGENTS = ['antigravity', 'codex', 'claude', 'cursor', 'opencode'] as const
const RESUMABLE_AGENTS = new Set([
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
])

const POLL_ACTIVE_NEEDS_YOU_MS = 4_000
const POLL_HIDDEN_NEEDS_YOU_MS = 10_000
const POLL_VISIBLE_MS = 8_000
const POLL_HIDDEN_MS = 30_000
const POLL_IDLE_BACKOFF_MS = 60_000
const SLOW_TRACK_INTERVAL_MS = 60_000
const DEBOUNCE_MS = 500
const NEEDS_YOU_FOLLOWUP_MS = 3_500
const FOCUS_REFRESH_THROTTLE_MS = 1_500
const UNDO_TTL_MS = 60_000
const ARRIVAL_HIGHLIGHT_TTL_MS = 25_000
const OPTIMISTIC_ANSWER_TTL_MS = 90_000
const REPLY_DETAIL_CACHE_MAX = 100

/** Computes the next poll delay; active `Needs you` items stay on a short cadence and never fall into 60s idle backoff. */
export function computePollIntervalMs(opts: {
  panelVisible: boolean
  consecutiveIdlePolls: number
  hasActiveNeedsYou: boolean
}): number {
  if (opts.hasActiveNeedsYou) {
    return opts.panelVisible ? POLL_ACTIVE_NEEDS_YOU_MS : POLL_HIDDEN_NEEDS_YOU_MS
  }
  if (opts.consecutiveIdlePolls >= 3) return POLL_IDLE_BACKOFF_MS
  return opts.panelVisible ? POLL_VISIBLE_MS : POLL_HIDDEN_MS
}

let injectedAdapter: OrcaCliAdapter | null = null
let injectedLegacyDir: string | null | undefined = undefined
let injectedUtteranceFallbackPath: string | null | undefined = undefined
let injectedSummaryContextDir: string | null | undefined = undefined
let injectedTitleGenerator: ((ctx: ReturnType<typeof buildTitleContextFromTranscript>, cfg: TitleConfig) => Promise<string | null>) | null = null
let autoTitleEnabledInTests = false
let startupBootEnabledInTests = false
let sidebarRestoreDelayOverrideMs: number | null = null
let catalogWarmupDelayOverrideMs: number | null = null
let activeStop: (() => void) | null = null
let activeLastCollectedFactsGetter: (() => CollectedWorldFacts | null) | null = null

const BOARD_PRO_PANEL_ID = 'board-pro'
const WORKSPACE_HUB_EDITOR_ID = 'workspace-hub'
const SIDEBAR_RESTORE_DELAY_MS = 80
const RESUME_CATALOG_WARMUP_DELAY_MS = 2500
const RECOVERY_FACTS_TTL_MS = 8_000
const RECOVERY_TARGETS_TTL_MS = 60_000
/** How long Orca gets to continue chats after the owner switched accounts (observed: 0–21 s) before Board Pro steps in. */
const ACCOUNT_SWITCH_GRACE_MS = 45_000

/** True only when the request comes from Board Pro's right-sidebar panel (not the full-screen Hub editor). */
export function isSidebarPanelRequest(context?: Pick<PanelRequestContext, 'panel'> | null): boolean {
  const caller = context?.panel
  if (!caller) return false
  if (caller.surface !== 'panel') return false
  if (caller.contributionId === WORKSPACE_HUB_EDITOR_ID) return false
  return true
}

/** Test hook: inject a mock Orca CLI adapter so unit tests never spawn real CLI processes. */
export function __setCliAdapterForTests(adapter: OrcaCliAdapter | null): void {
  injectedAdapter = adapter
}

/** Test hook: override legacy plugin data directory (`null` disables legacy auto-migration in tests). */
export function __setLegacyDataDirForTests(dir: string | null | undefined): void {
  injectedLegacyDir = dir
}

/** Test hook: override fallback JSONL path used when SQLite utterance reading is unavailable (`null` disables disk write). */
export function __setUtteranceFallbackPathForTests(filePath: string | null | undefined): void {
  injectedUtteranceFallbackPath = filePath
}

/** Test hook: override directory where AI summary context files are persisted before `agent.launch`. */
export function __setSummaryContextDirForTests(dir: string | null | undefined): void {
  injectedSummaryContextDir = dir
}

/** Test hook: inject a deterministic title generator so unit tests never call external LLM CLIs. */
export function __setTitleGeneratorForTests(
  fn: ((ctx: ReturnType<typeof buildTitleContextFromTranscript>, cfg: TitleConfig) => Promise<string | null>) | null
): void {
  injectedTitleGenerator = fn
}

/** Test hook: opt-in to running the automatic background title queue under a mock CLI adapter. */
export function __setAutoTitleInTestsForTests(enabled: boolean): void {
  autoTitleEnabledInTests = enabled
}

/** Test hook: opt-in to running the real activate() startup boot sequence (migration -> refresh + history sync) in tests. */
export function __setStartupBootInTestsForTests(enabled: boolean): void {
  startupBootEnabledInTests = enabled
}

/** Test hook: override the post-focus delay before restoring the Board Pro right-sidebar panel. */
export function __setSidebarRestoreDelayForTests(delayMs: number | null): void {
  sidebarRestoreDelayOverrideMs = delayMs
}

/** Test hook: override the post-refresh delay before background resume catalog warmup runs. */
export function __setCatalogWarmupDelayForTests(delayMs: number | null): void {
  catalogWarmupDelayOverrideMs = delayMs
}

/** Test hook: read-only accessor for active worker's in-memory `lastCollectedFacts`. */
export function __getLastCollectedFactsForTests(): CollectedWorldFacts | null {
  return activeLastCollectedFactsGetter ? activeLastCollectedFactsGetter() : null
}

interface LegacyMigrationCandidate {
  kind: 'auto' | 'triage-v2' | 'review-v1'
  dir: string
}

function resolvePluginsDataRoot(): string {
  const userData = process.env.ORCA_USER_DATA_PATH
  if (userData && userData.trim()) {
    return path.join(userData.trim(), 'plugins-data')
  }
  if (process.platform === 'darwin') {
    return path.join(homedir(), 'Library', 'Application Support', 'orca', 'plugins-data')
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'orca', 'plugins-data')
  }
  return path.join(homedir(), '.config', 'orca', 'plugins-data')
}

function resolveLegacyDataCandidates(isTestAdapter: boolean): LegacyMigrationCandidate[] {
  if (injectedLegacyDir !== undefined) {
    return injectedLegacyDir ? [{ kind: 'auto', dir: injectedLegacyDir }] : []
  }
  if (isTestAdapter) return []
  const pluginsDataRoot = resolvePluginsDataRoot()
  const candidates: LegacyMigrationCandidate[] = []
  if (process.env.ORCA_PLUGIN_ID !== 'local.triage-inbox') {
    candidates.push({ kind: 'triage-v2', dir: path.join(pluginsDataRoot, 'local.triage-inbox') })
  }
  candidates.push({ kind: 'review-v1', dir: path.join(pluginsDataRoot, 'ahang008.review-board') })
  return candidates
}

interface UndoEntry {
  batchId: string
  clearedIds: string[]
  skippedDecisionCount: number
  previousIntents: Record<string, SessionIntentRecord | null>
  expiresAt: number
}

function normalizeWorkspaceKey(id: string | null | undefined): string {
  return (id || '').replace(/^folder:/i, '').trim().toLowerCase()
}

function sessionMatchesWorkspace(
  session: { worktreeId: string; workspace: string },
  workspaceId: string | null,
  workspaceName: string | null
): boolean {
  if (workspaceId) {
    const targetKey = normalizeWorkspaceKey(workspaceId)
    const sessionKey = normalizeWorkspaceKey(session.worktreeId)
    if (targetKey && sessionKey && targetKey === sessionKey) return true
  }
  if (workspaceName && session.workspace === workspaceName) return true
  return false
}

function snapshotSemanticDigest(snap: BoardSnapshot): string {
  // Exclude `refreshedAt` and `revision` so identical visual state does not cause redundant panel pushes.
  return JSON.stringify({
    cards: snap.cards,
    foldedFailureCards: snap.foldedFailureCards ?? [],
    archivedCards: snap.archivedCards ?? [],
    turnHistoryCards: snap.turnHistoryCards ?? [],
    workingTree: snap.workingTree ?? null,
    workspaces: snap.workspaces,
    focusedWorkspace: snap.focusedWorkspace,
    focusedWorkspaceId: snap.focusedWorkspaceId ?? null,
    focusedSessionId: snap.focusedSessionId ?? null,
    recentArrivals: snap.recentArrivals ?? null,
    titlingSessionIds: snap.titlingSessionIds ?? [],
    settings: snap.settings,
    counts: snap.counts,
    error: snap.error
  })
}

function snapshotCachePersistDigest(snap: BoardSnapshot): string {
  // Ignore volatile `updatedAt`/`replyPreview` ticks AND mutual ordering flips among concurrent `working` cards
  // so streaming progress never causes disk writes to `board-view-cache-v1`!
  const nonWorking = snap.cards.filter((c) => c.bucket !== 'working')
  const workingStable = snap.cards
    .filter((c) => c.bucket === 'working')
    .map((c) => ({
      id: c.id,
      bucket: c.bucket,
      rawState: c.rawState,
      liveness: c.liveness,
      activeChildCount: c.activeChildCount,
      waitingForChildren: c.waitingForChildren,
      waitingForExternal: Boolean(c.waitingForExternal),
      parentSessionId: c.parentSessionId ?? null,
      title: c.title,
      workspace: c.workspace
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const turnStable = (snap.turnHistoryCards ?? []).map((t) => ({
    id: t.id,
    title: t.turn.title,
    completedAt: t.turn.completedAt,
    archivedAt: t.turn.archivedAt,
    sourceSessionRunning: t.sourceSessionRunning
  }))
  return JSON.stringify({
    nonWorking,
    workingStable,
    archivedCards: snap.archivedCards ?? [],
    turnStable,
    workingTreeRoots: snap.workingTree?.roots ?? [],
    workspaces: snap.workspaces,
    settings: snap.settings,
    counts: snap.counts,
    error: snap.error
  })
}

/**
 * Sanitizes a persisted `board-view-cache-v1` snapshot on cold boot so legacy v2 caches
 * never leak `isTurnSnapshot: true` cards into `done` and always carry complete `counts`.
 */
function sanitizeHydratedViewCache(raw: BoardSnapshot): BoardSnapshot {
  const rawCards = raw.cards ?? []
  const strippedDoneTurnCount = rawCards.filter((c) => c.bucket === 'done' && c.isTurnSnapshot).length
  const cleanCards = rawCards.filter((c) => !c.isTurnSnapshot)
  const cleanArchived = (raw.archivedCards ?? []).filter((c) => !c.isTurnSnapshot)
  const turnHistoryCards = Array.isArray(raw.turnHistoryCards) ? raw.turnHistoryCards : []
  const workingCards = cleanCards.filter((c) => c.bucket === 'working')
  const workingRoots = raw.counts?.workingRoots ?? raw.workingTree?.counts.workingRoots ?? raw.counts?.working ?? workingCards.length
  const workingTotal = Math.max(
    workingRoots,
    raw.counts?.workingTotal ?? raw.workingTree?.counts.workingTotal ?? workingCards.length
  )
  const workingSubtasks = Math.max(0, workingTotal - workingRoots)
  const reviewCards = cleanCards.filter((c) => c.bucket === 'review')
  const reviewReadCount = reviewCards.filter(
    (c) => c.reviewReadState === 'read' || c.attention === 'read'
  ).length
  const reviewUnreadCount = Math.max(0, reviewCards.length - reviewReadCount)
  const cleanDoneCount = cleanCards.filter((c) => c.bucket === 'done').length
  const strippedArchivedTurnCount = (raw.archivedCards ?? []).filter((c) => c && c.isTurnSnapshot).length
  const preservedDoneCount =
    typeof raw.counts?.done === 'number'
      ? Math.max(cleanDoneCount, raw.counts.done - strippedDoneTurnCount)
      : cleanDoneCount
  const preservedTurnHistoryCount =
    typeof raw.counts?.turnHistory === 'number'
      ? Math.max(turnHistoryCards.length, raw.counts.turnHistory)
      : turnHistoryCards.length
  const preservedArchivedCount =
    typeof raw.counts?.archived === 'number'
      ? Math.max(cleanArchived.length, raw.counts.archived - strippedArchivedTurnCount)
      : cleanArchived.length
  const localDoneCounts = computeDoneAuthoritativeCounts(cleanCards, turnHistoryCards, cleanArchived)
  const preservedDoneAllCount =
    typeof raw.counts?.doneAll === 'number'
      ? Math.max(localDoneCounts.all, raw.counts.doneAll)
      : Math.max(localDoneCounts.all, preservedDoneCount)
  const counts: BoardSnapshotCounts = {
    review: reviewCards.length,
    reviewUnread: reviewUnreadCount,
    reviewRead: reviewReadCount,
    needsDecision: reviewCards.filter((c) => c.needsDecision).length,
    working: workingRoots,
    workingRoots,
    workingSubtasks,
    workingTotal,
    snoozed: cleanCards.filter((c) => c.bucket === 'snoozed').length,
    done: preservedDoneCount,
    doneAll: preservedDoneAllCount,
    turnHistory: preservedTurnHistoryCount,
    archived: preservedArchivedCount
  }
  return {
    ...raw,
    cards: cleanCards,
    archivedCards: cleanArchived,
    turnHistoryCards,
    counts,
    focusedSessionId: null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  activeStop?.()
  activeStop = null

  const cli = injectedAdapter ?? createOrcaCliAdapter()
  const isTestAdapter = injectedAdapter !== null

  const utteranceIndex = createUtteranceIndexStore()
  const UTTERANCE_SYNC_THROTTLE_MS = 2_000
  let lastUtteranceSyncAt = 0
  let utteranceSyncInFlight: Promise<void> | null = null

  function resolveUtteranceFallbackFilePath(): string | null {
    if (injectedUtteranceFallbackPath !== undefined) {
      return injectedUtteranceFallbackPath
    }
    if (isTestAdapter) return null
    const pluginId = (process.env.ORCA_PLUGIN_ID || 'board-pro').trim() || 'board-pro'
    return path.join(resolvePluginsDataRoot(), pluginId, 'utterance-fallback.jsonl')
  }

  function feedLiveSessionPromptsToIndex(sessions: readonly LiveSession[]): void {
    const isFallback = utteranceIndex.mode === 'fallback_jsonl'
    for (const s of sessions) {
      if (!s.prompt || !s.prompt.trim()) continue
      if (!isFallback && s.kind !== 'terminal') continue
      utteranceIndex.recordLivePrompt(s.id, s.prompt, s.updatedAt, {
        isAutomationRun: s.isAutomationRun,
        promptMailType: s.promptMailType,
        isDispatchedWorkerPrompt: s.isDispatchedWorkerPrompt,
        isSupervisedWorker: s.isSupervisedWorker
      })
    }
  }

  async function syncUtteranceIndex(opts?: { force?: boolean }): Promise<void> {
    if (disposed) return
    if (utteranceSyncInFlight) return utteranceSyncInFlight
    const now = Date.now()
    if (!opts?.force && utteranceIndex.ready && now - lastUtteranceSyncAt < UTTERANCE_SYNC_THROTTLE_MS) {
      return
    }
    const task = (async () => {
      const startedAt = Date.now()
      const wasReady = utteranceIndex.ready
      try {
        const delta = cli.readOwnerUtterancesSince
          ? await cli.readOwnerUtterancesSince(utteranceIndex.lastRowId)
          : null
        if (disposed) return
        if (delta !== null) {
          const added = utteranceIndex.applyDelta(delta)
          lastUtteranceSyncAt = Date.now()
          if (!wasReady) {
            const elapsedMs = Date.now() - startedAt
            orca.log(
              `utterance-index warmed (sqlite): ${utteranceIndex.utteranceCount} utterances across ${utteranceIndex.sessionCount} sessions (maxRowId=${utteranceIndex.lastRowId}) in ${elapsedMs}ms`
            )
          } else if (added > 0) {
            orca.log(`utterance-index delta: +${added} utterances (maxRowId=${utteranceIndex.lastRowId})`)
          }
          return
        }
      } catch {
        // Fall through to silent fallback_jsonl degradation.
      }
      if (disposed) return
      utteranceIndex.markSqliteUnavailable(resolveUtteranceFallbackFilePath())
      feedLiveSessionPromptsToIndex(liveSessions)
      lastUtteranceSyncAt = Date.now()
    })().finally(() => {
      utteranceSyncInFlight = null
    })
    utteranceSyncInFlight = task
    return task
  }

  let storeLoaded = false
  let storeLoadPromise: Promise<UserIntentLedger> | null = null
  let cachedLedger: UserIntentLedger = emptyLedgerV3(false)
  let cachedTurnHistory: TurnHistoryStoreV3 = emptyTurnHistoryV3()
  let carryState: EngineCarryState = createEmptyCarryState()
  let latestBoardModel: BoardModel | null = null
  let lastCollectedFacts: CollectedWorldFacts | null = null
  activeLastCollectedFactsGetter = () => lastCollectedFacts

  /**
   * Immutably patches a single `CollectedSessionFact` inside `lastCollectedFacts` by session id / bare id.
   * Preserves all cross-Bot edges, orchestration edges, process edges, Bot item counts, and other sessions'
   * authoritative facts on the single canonical `CollectedWorldFacts` track.
   */
  function patchCollectedSessionFact(
    sessionId: string,
    updater: (fact: CollectedSessionFact) => CollectedSessionFact
  ): boolean {
    if (!lastCollectedFacts) return false
    const targetBare = bareSessionId(sessionId)
    let matched = false
    const nextRawSessions = lastCollectedFacts.rawSessions.map((raw) => {
      if (
        raw.rawId === sessionId ||
        raw.id === sessionId ||
        (targetBare && (bareSessionId(raw.id) === targetBare || bareSessionId(raw.rawId) === targetBare))
      ) {
        matched = true
        return updater({ ...raw })
      }
      return raw
    })
    if (!matched) return false
    lastCollectedFacts = {
      ...lastCollectedFacts,
      rawSessions: nextRawSessions
    }
    return true
  }
  // Interrupted-task recovery (policy in `recovery.ts`, evidence in `recoveryFacts.ts`).
  let cachedRecovery: RecoveryStore = emptyRecoveryStore(Date.now())
  /** Automatic actions stay off until the persisted store was read: without it, repeats could not be ruled out. */
  let recoveryStoreReady = false
  const recoveryFactsById = new Map<string, { at: number; updatedAt: number; facts: RecoveryFailureFacts }>()
  let recoveryCandidates: RecoveryCandidate[] = []
  let recoveryViewById = new Map<string, RawRecoveryFact>()
  let recoveryTargets: { at: number; states: RecoveryTargetState[] } | null = null
  let recoveryTargetsLoading = false
  let recoveryTargetFailures = 0
  let recoveryBusy = false
  /** Failed turns waiting for Orca's own continue after the owner switched accounts. */
  const accountSwitchWait = new Map<string, { turnItemId: string; until: number }>()
  /** Per-sourceSessionId in-flight guard preventing duplicate resume/relay calls for the same source chat. */
  const inFlightSourceRecovery = new Map<string, { kind: 'resume' | 'relay'; at: number }>()
  let legacyDirMigrationDone = false
  let nonOwnerTurnsCleaned = false
  const pendingReplyAtById = new Map<string, { at: number; baseReplyHash: string; baseUpdatedAt: number }>()
  let cachedResume: ResumeSwitchStore = emptyResumeSwitchStore()
  let worklogLoaded = false
  let cachedWorklog: PersistedWorklogStore = emptyWorklogStore()
  let lastHistorySyncAt = 0
  let todoLoaded = false
  let cachedTodos: PersistedTodoStore = emptyTodoStore()
  let titleLedgerLoaded = false
  let cachedTitleLedger: PersistedTitleLedger = emptyTitleLedger()
  const titleQueue: Array<{ bare: string; attemptKey: string }> = []
  const activeTitlingSessionIds = new Set<string>()
  let titleWorkerRunning = false
  const titleAttemptedAt = new Map<string, number>()
  const titleFailures = new Map<string, { count: number; nextRetryAt: number }>()
  let liveSessions: EnrichedLiveSession[] = []
  let liveNeedsYouItems: NeedsYouItem[] = []
  let cachedBots: BotCatalogRow[] = []
  const cachedAgentQuotas: Record<string, { status: 'ok' | 'unknown'; exhausted: boolean; updatedAt: number }> = {}
  let knownNeedsYouIds = new Set<string>()
  let needsYouBaselineEstablished = false
  const optimisticAnsweredItems = new Map<string, { version: number; answeredAt: number }>()
  let latestSnapshot: BoardSnapshot | null = null
  let lastPublishedDigest = ''
  let lastPersistedCacheDigest = ''
  let lastStatusBarDigest = ''
  let focusedWorkspace: string | null = null
  let focusedWorkspaceId: string | null = null
  let focusedWorkspaceKey: string | null = null
  let lastHostContextWsKey: string | null = null
  let focusedTerminalIds = new Set<string>()
  let focusedTerminalIdsSeeded = false
  let focusedSessionId: string | null = null
  let quoteInFlightCount = 0
  let activeTabProbeInFlight: Promise<string | null> | null = null
  let lastActiveTabProbeAt = 0
  let lastProbeMatchedSession: {
    id: string
    worktreeId: string | null
    workspace: string | null
    hostWsKeyAtMatch: string | null
    at: number
  } | null = null
  const ACTIVE_TAB_PROBE_MIN_INTERVAL_MS = 700
  const ACTIVE_TAB_PROBE_IDLE_POLL_INTERVAL_MS = 20_000
  const PROBE_FOCUS_STICKY_MS = 30_000
  const OPEN_FOCUS_SETTLE_GRACE_MS = 2500
  const NULL_PROBE_CLEAR_THRESHOLD = 2
  const MAX_PRIOR_CONTENT_CACHE = 400
  const sessionPriorContentById = new Map<string, SessionFallbackContent>()
  let openFocusSeq = 0
  let activeOpenFocusSeq: number | null = null
  let consecutiveNullProbeCount = 0
  let pendingOpenFocus: {
    sessionId: string
    worktreeId: string
    workspace: string
    fromWorkspaceId: string | null
    fromWorkspace: string | null
    expiresAt: number
  } | null = null
  let settledOpenFocusGrace: {
    sessionId: string
    worktreeId: string | null
    workspace: string | null
    isBotChat: boolean
    expiresAt: number
  } | null = null
  const PENDING_OPEN_FOCUS_WINDOW_MS = 3000
  let lastError: string | null = null
  let refreshedAt = 0
  let lastSlowTrackAt = 0
  let stateRevision = 0

  let arrivalBaselineEstablished = false
  let baselineReviewIds = new Set<string>()
  let baselineWorkingIds = new Set<string>()
  let activeArrivalReviewMap = new Map<string, number>()
  let activeArrivalWorkingMap = new Map<string, number>()
  let activeArrivalReviewDelta = 0
  let activeArrivalWorkingDelta = 0
  let arrivalExpiryTimer: ReturnType<typeof setTimeout> | null = null

  let panelVisible = false
  let consecutiveIdlePolls = 0
  let knownSessionIds = new Set<string>()
  let lastRawStateById = new Map<string, RawAgentState>()

  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let postAnswerRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let needsYouFollowupTimer: ReturnType<typeof setTimeout> | null = null
  let sidebarRestoreTimer: ReturnType<typeof setTimeout> | null = null
  let catalogWarmupTimer: ReturnType<typeof setTimeout> | null = null
  let catalogWarmupScheduled = false
  let lastCatalogFingerprint = ''
  let lastFocusRefreshAt = 0
  let refreshInFlight = false
  let refreshPendingOpts: ListSessionsOptions | null = null
  let disposed = false

  let undoSeq = 0
  let lastUndoEntry: UndoEntry | null = null
  const replyDetailCache = new Map<string, { text: string; prompt?: string }>()
  let migrationRetryPending = false
  let startupMigrationInFlight: Promise<void> | null = null

  // Storage persistence queue ONLY for storage.set calls (NEVER wraps CLI subprocess calls!).
  let persistChain: Promise<unknown> = Promise.resolve()
  const enqueuePersist = (fn: () => Promise<void>): Promise<void> => {
    const run = persistChain.then(fn, fn)
    persistChain = run.catch(() => undefined)
    return run
  }

  // Every worker-side storage write goes through `safeStorageSet`: byte-budget fit (<= 200 KiB),
  // try/catch, one aggressive retry, then `console.warn` only. It never rejects, so an oversized
  // value can no longer crash the worker (v0.6.14 fix for `value exceeds 262144 bytes`).
  async function guardedStorageSet<T>(key: string, value: T, fit?: StorageFitFn<T>): Promise<boolean> {
    const result = await safeStorageSet(orca.storage, key, value, { fit })
    return result.ok
  }

  /** Loaded values already above the safe budget are rewritten once, fitted, without waiting for a change. */
  function healOversizedOnLoad<T>(key: string, raw: unknown, value: T, fit: StorageFitFn<T>): void {
    let rawBytes = 0
    try {
      rawBytes = measureJsonBytes(raw)
    } catch {
      return
    }
    if (rawBytes <= STORAGE_SAFE_BUDGET_BYTES) return
    console.warn(`[storage-guard] ${key}: loaded ${rawBytes} bytes (> ${STORAGE_SAFE_BUDGET_BYTES}); rewriting fitted copy`)
    void enqueuePersist(async () => {
      await guardedStorageSet(key, value, fit)
    }).catch((err) => {
      orca.log(`healOversizedOnLoad(${key}) error: ${(err as Error)?.message ?? String(err)}`)
    })
  }

  async function persistLedgerV3Only(ledgerToSave: UserIntentLedger): Promise<boolean> {
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(LEDGER_KEY, ledgerToSave, fitLedgerV3ToBudget)
    })
    return ok
  }

  async function persistTurnHistoryV3Only(turnsToSave: TurnHistoryStoreV3): Promise<boolean> {
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(TURN_HISTORY_KEY, turnsToSave, fitTurnHistoryV3ToBudget)
    })
    return ok
  }

  async function ensureStoreLoaded(): Promise<UserIntentLedger> {
    if (storeLoaded) return cachedLedger
    if (storeLoadPromise) return storeLoadPromise
    storeLoadPromise = loadStoreOnce().finally(() => {
      storeLoadPromise = null
    })
    return storeLoadPromise
  }

  async function loadStoreOnce(): Promise<UserIntentLedger> {
    if (storeLoaded) return cachedLedger
    const [rawLedgerV3, rawTurnsV3, rawLegacyDone, rawNonOwnerCleaned] = await Promise.all([
      orca.storage.get(LEDGER_KEY),
      orca.storage.get(TURN_HISTORY_KEY),
      orca.storage.get(LEGACY_MIGRATION_FLAG_KEY).catch(() => null),
      orca.storage.get(NON_OWNER_TURNS_CLEANED_KEY).catch(() => null)
    ])
    legacyDirMigrationDone = Boolean(rawLegacyDone)
    nonOwnerTurnsCleaned = Boolean(rawNonOwnerCleaned)

    if (!rawLedgerV3) {
      const rawV2 = await orca.storage.get(STORE_KEY)
      if (rawV2 && typeof rawV2 === 'object') {
        const rawViewCache = await orca.storage.get(VIEW_CACHE_KEY).catch(() => null)
        const mig = migrateV2ToV3(rawV2, rawViewCache, { now: Date.now() })
        cachedLedger = normalizeLedgerV3(mig.ledger)
        cachedTurnHistory = normalizeTurnHistoryV3(mig.turnHistory)
        storeLoaded = true
        // Preserve legacy `triage-store-v2` untouched as a read-only backup while persisting v3 keys.
        await enqueuePersist(async () => {
          await guardedStorageSet(LEDGER_KEY, cachedLedger, fitLedgerV3ToBudget)
          await guardedStorageSet(TURN_HISTORY_KEY, cachedTurnHistory, fitTurnHistoryV3ToBudget)
        })
        orca.log(
          `[storage-v3] lossless v2->v3 migration done: v2=${mig.stats.sourceV2Bytes}B -> ` +
            `ledger=${mig.stats.ledgerBytes}B (${mig.stats.migratedSessionIntents} sessions, ${mig.stats.migratedDecisionIntents} decisions), ` +
            `turns=${mig.stats.turnHistoryBytes}B (store=${mig.stats.migratedTurnsFromStore}, rescued=${mig.stats.rescuedTurnsFromViewCache}), ` +
            `droppedDeadWorking=${mig.stats.droppedDeadWorkingRecords}`
        )
      } else {
        cachedLedger = emptyLedgerV3(false)
        cachedTurnHistory = rawTurnsV3 ? normalizeTurnHistoryV3(rawTurnsV3) : emptyTurnHistoryV3()
        storeLoaded = true
      }
    } else {
      cachedLedger = normalizeLedgerV3(rawLedgerV3)
      cachedTurnHistory = normalizeTurnHistoryV3(rawTurnsV3)
      storeLoaded = true
      healOversizedOnLoad(LEDGER_KEY, rawLedgerV3, cachedLedger, fitLedgerV3ToBudget)
      if (rawTurnsV3) {
        const rawTurnCount =
          typeof rawTurnsV3 === 'object' && Array.isArray((rawTurnsV3 as { turns?: unknown }).turns)
            ? ((rawTurnsV3 as { turns: unknown[] }).turns.length)
            : 0
        if (rawTurnCount > cachedTurnHistory.turns.length) {
          orca.log(
            `[turn-history] startup dedupe cleaned ${rawTurnCount - cachedTurnHistory.turns.length} duplicate turn(s) (${rawTurnCount} -> ${cachedTurnHistory.turns.length})`
          )
          void persistTurnHistoryV3Only(cachedTurnHistory)
        } else {
          healOversizedOnLoad(TURN_HISTORY_KEY, rawTurnsV3, cachedTurnHistory, fitTurnHistoryV3ToBudget)
        }
      }
    }

    try {
      cachedResume = normalizeResumeSwitchStore(await orca.storage.get(RESUME_SWITCH_STORE_KEY))
    } catch {
      cachedResume = emptyResumeSwitchStore()
    }
    try {
      const loaded = normalizeRecoveryStore(await orca.storage.get(RECOVERY_STORE_KEY))
      if (loaded) {
        cachedRecovery = loaded
        recoveryStoreReady = true
      } else {
        // First run: everything that failed up to now is history and is never woken automatically.
        recoveryStoreReady = await persistRecovery(emptyRecoveryStore(Date.now()))
      }
    } catch {
      recoveryStoreReady = false
    }
    try {
      const persistedCatalog = (await orca.storage.get(RESUME_CATALOG_STORE_KEY)) as
        | PersistedResumeCatalogCache
        | null
        | undefined
      if (persistedCatalog && persistedCatalog.version === 1 && Array.isArray(persistedCatalog.agents)) {
        cli.hydrateResumeCatalogCache?.(persistedCatalog)
        lastCatalogFingerprint = resumeCatalogFingerprint(persistedCatalog)
      }
    } catch {
      // Missing or corrupted catalog cache is non-fatal; warmup or first RPC will rebuild it.
    }
    return cachedLedger
  }

  async function persistResumeCatalogIfChanged(): Promise<boolean> {
    if (disposed || !cli.exportResumeCatalogCache) return false
    const exported = cli.exportResumeCatalogCache()
    if (!exported) return false
    const fp = resumeCatalogFingerprint(exported)
    if (!fp || fp === lastCatalogFingerprint) return false
    let ok = false
    await enqueuePersist(async () => {
      if (disposed) return
      if (fp === lastCatalogFingerprint) return
      ok = await guardedStorageSet(RESUME_CATALOG_STORE_KEY, exported)
      if (ok) lastCatalogFingerprint = fp
    })
    return ok
  }

  function broadcastResumeCatalogUpdated(agents: ResumeAgentOption[]): void {
    if (disposed || agents.length === 0) return
    recordAgentQuotas(agents)
    orca.panels.post('resume.catalogUpdated', {
      agents,
      updatedAt: Date.now()
    })
    void persistResumeCatalogIfChanged().catch((err) => {
      orca.log(`persistResumeCatalogIfChanged error: ${(err as Error)?.message ?? String(err)}`)
    })
  }

  function scheduleResumeCatalogWarmup(): void {
    if (disposed || catalogWarmupScheduled || !cli.warmupResumeCatalog) return
    if (isTestAdapter && !startupBootEnabledInTests && catalogWarmupDelayOverrideMs === null) return
    catalogWarmupScheduled = true
    const delayMs = catalogWarmupDelayOverrideMs ?? RESUME_CATALOG_WARMUP_DELAY_MS
    catalogWarmupTimer = setTimeout(() => {
      catalogWarmupTimer = null
      if (disposed || !cli.warmupResumeCatalog) return
      void cli
        .warmupResumeCatalog((agents) => {
          broadcastResumeCatalogUpdated(agents)
        })
        .catch((err) => {
          orca.log(`warmupResumeCatalog error: ${(err as Error)?.message ?? String(err)}`)
        })
    }, delayMs)
  }

  async function persistRecovery(next: RecoveryStore): Promise<boolean> {
    cachedRecovery = next
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(RECOVERY_STORE_KEY, next)
    })
    return ok
  }

  async function persistResumeStore(next: ResumeSwitchStore): Promise<boolean> {
    cachedResume = next
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(RESUME_SWITCH_STORE_KEY, next)
    })
    return ok
  }

  async function ensureWorklogLoaded(): Promise<PersistedWorklogStore> {
    if (worklogLoaded) return cachedWorklog
    const raw = await orca.storage.get(WORKLOG_STORE_KEY)
    cachedWorklog = normalizeWorklogStore(raw)
    worklogLoaded = true
    healOversizedOnLoad(WORKLOG_STORE_KEY, raw, cachedWorklog, fitWorklogStoreForStorage)
    return cachedWorklog
  }

  async function ensureTodosLoaded(): Promise<PersistedTodoStore> {
    if (todoLoaded) return cachedTodos
    const raw = await orca.storage.get(TODO_STORE_KEY)
    cachedTodos = normalizeTodoStore(raw)
    todoLoaded = true
    return cachedTodos
  }

  async function persistWorklog(store: PersistedWorklogStore): Promise<boolean> {
    cachedWorklog = store
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(WORKLOG_STORE_KEY, store, fitWorklogStoreForStorage)
    })
    return ok
  }

  async function persistTodos(store: PersistedTodoStore): Promise<boolean> {
    cachedTodos = store
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(TODO_STORE_KEY, store)
    })
    return ok
  }

  function readRecentGitCommits(repoPath: string | null | undefined, sinceMs: number): Promise<WorklogCommit[]> {
    if (!repoPath || !existsSync(repoPath) || isTestAdapter) return Promise.resolve([])
    const sinceSec = Math.floor(Math.max(0, sinceMs) / 1000)
    return new Promise((resolve) => {
      execFile(
        'git',
        ['-C', repoPath, 'log', `--since=@${sinceSec}`, '-n', '5', '--pretty=format:%h\t%ct\t%s'],
        { timeout: 2500, maxBuffer: 512 * 1024 },
        (err, stdout) => {
          if (err || !stdout?.trim()) {
            resolve([])
            return
          }
          const commits: WorklogCommit[] = []
          for (const line of stdout.trim().split(/\r?\n/)) {
            const [sha, secRaw, ...subjParts] = line.split('\t')
            const subject = subjParts.join('\t').trim()
            const sec = Number(secRaw)
            if (sha && subject) {
              commits.push({ sha: sha.trim(), subject, at: Number.isFinite(sec) ? sec * 1000 : Date.now() })
            }
          }
          resolve(commits)
        }
      )
    })
  }

  async function listHostWorkspaces(): Promise<
    { id: string; name: string; project: string; kind: string; path: string; branch: string | null }[]
  > {
    try {
      const listed = await orca.host.call('workspace.list')
      return (listed.workspaces ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        project: (w.project || w.name || '').trim(),
        kind: w.kind,
        path: w.path,
        branch: w.branch
      }))
    } catch {
      return []
    }
  }

  async function syncHistoryIntoWorklog(force = false): Promise<WorklogSnapshot> {
    await ensureStartupMigrationReady()
    await ensureWorklogLoaded()
    const now = Date.now()
    let store = cachedWorklog
    let changed = false

    const shouldSyncHistory = force || lastHistorySyncAt === 0 || now - lastHistorySyncAt >= HISTORY_SYNC_INTERVAL_MS
    if (shouldSyncHistory) {
      lastHistorySyncAt = now
      const workspaces = await listHostWorkspaces()
      const wsMap = new Map<string, WorkspaceMeta>()
      for (const w of workspaces) {
        wsMap.set(w.id, { id: w.id, name: w.name, project: w.project, branch: w.branch, path: w.path })
      }
      try {
        const hist = await orca.host.call('agent.listSessions', { limit: 200 })
        if (hist && Array.isArray(hist.sessions)) {
          const merged = mergeHistorySessions(store, hist.sessions, wsMap, now, 14)
          store = merged.store
          if (merged.changed) changed = true
        }
      } catch {
        // Ignore when host does not expose agent.listSessions or in mock tests without history stub.
      }
      // Also fold live sessions that already produced a real reply today.
      for (const s of liveSessions) {
        if (!s.lastAssistantMessage?.trim()) continue
        const wsMeta = s.worktreeId ? wsMap.get(s.worktreeId) : undefined
        const res = recordSessionToWorklog(store, s, 'live', now, undefined, wsMeta?.branch ?? null)
        store = res.store
        if (res.changed) changed = true
      }
    }

    if (changed) {
      await persistWorklog(store)
      const snap = buildWorklogSnapshot(store, now, 14)
      orca.panels.post('worklog.changed', snap)
      return snap
    }
    return buildWorklogSnapshot(store, now, 14)
  }

  async function buildTodoSnapshotView(): Promise<TodoSnapshot> {
    await ensureTodosLoaded()
    const workspaces = await listHostWorkspaces()
    const wsOptions: TodoWorkspaceOption[] = workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      project: w.project,
      kind: w.kind
    }))
    const agentSet = new Set<string>(DEFAULT_DISPATCH_AGENTS)
    for (const s of liveSessions) {
      if (s.agent) agentSet.add(s.agent)
    }
    return {
      items: sortTodos(Object.values(cachedTodos.items)),
      workspaces: wsOptions,
      agents: [...agentSet],
      updatedAt: Date.now()
    }
  }

  function ensureGitExcludeForHub(repoRoot: string): void {
    try {
      const gitDir = path.join(repoRoot, '.git')
      if (!existsSync(gitDir)) return
      let excludePath = path.join(gitDir, 'info', 'exclude')
      // Worktrees have a `.git` file pointing to `gitdir: ...`.
      if (!existsSync(excludePath)) {
        const statText = readFileSync(gitDir, 'utf8')
        const m = statText.match(/^gitdir:\s*(.+)$/m)
        if (m) {
          const resolvedGitDir = path.resolve(repoRoot, m[1].trim())
          excludePath = path.join(resolvedGitDir, 'info', 'exclude')
        }
      }
      const parentDir = path.dirname(excludePath)
      if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true })
      const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
      if (!current.includes('.board-pro/')) {
        appendFileSync(excludePath, `${current && !current.endsWith('\n') ? '\n' : ''}.board-pro/\n`, 'utf8')
      }
    } catch {
      // Non-git folder or read-only gitdir; ignore safely.
    }
  }

  async function openHubInEditor(): Promise<{ ok: boolean; message?: string }> {
    const workspaces = await listHostWorkspaces()
    const target =
      (focusedWorkspaceId ? workspaces.find((w) => w.id === focusedWorkspaceId) : undefined) ??
      (focusedWorkspace ? workspaces.find((w) => w.name === focusedWorkspace) : undefined) ??
      workspaces.find((w) => Boolean(w.path && existsSync(w.path))) ??
      workspaces[0]

    if (!target || !target.path) {
      return { ok: false, message: t('worker.err.hubNoWorkspace') }
    }

    try {
      const root = target.path.replace(/[\\/]+$/, '')
      ensureGitExcludeForHub(root)
      const hubFull = path.join(root, HUB_RELATIVE_PATH)
      const hubDir = path.dirname(hubFull)
      if (!existsSync(hubDir)) mkdirSync(hubDir, { recursive: true })
      if (!existsSync(hubFull)) writeFileSync(hubFull, '', 'utf8')
      await orca.host.call('editor.open', { workspaceId: target.id, path: HUB_RELATIVE_PATH })
      return { ok: true }
    } catch (err) {
      return { ok: false, message: t('worker.err.hubOpenFailed', { error: (err as Error).message }) }
    }
  }

  async function ensureTitleLedgerLoaded(): Promise<PersistedTitleLedger> {
    if (titleLedgerLoaded) return cachedTitleLedger
    const raw = await orca.storage.get(TITLE_LEDGER_KEY)
    cachedTitleLedger = normalizeTitleLedger(raw)
    titleLedgerLoaded = true
    return cachedTitleLedger
  }

  async function persistTitleLedger(next: PersistedTitleLedger): Promise<boolean> {
    cachedTitleLedger = next
    titleLedgerLoaded = true
    let ok = false
    await enqueuePersist(async () => {
      ok = await guardedStorageSet(TITLE_LEDGER_KEY, next, fitTitleLedgerForStorage)
    })
    return ok
  }

  async function readTitleConfig(): Promise<TitleConfig> {
    try {
      const all = await orca.settings.get()
      const rawProv = String(all.titleProvider || 'auto')
      const provider: TitleProviderSetting =
        rawProv === 'claude' || rawProv === 'codex' || rawProv === 'openai-compatible' ? rawProv : 'auto'
      const apiKey = typeof all.titleApiKey === 'string' ? all.titleApiKey.trim() : ''
      return {
        enabled: all.autoTitleEnabled !== false,
        provider,
        model: typeof all.titleModel === 'string' ? all.titleModel.trim() : '',
        apiBaseUrl: typeof all.titleApiBaseUrl === 'string' ? all.titleApiBaseUrl.trim() : '',
        apiKey
      }
    } catch {
      // Settings unreadable → we cannot verify the owner's choice, so stay quiet (no surprise model spend).
      return { enabled: false, provider: 'auto', model: '', apiBaseUrl: '', apiKey: '' }
    }
  }

  /** A side chat that got a new request is titled by that request; manual names are never touched. */
  function adoptRequestTitles(sessions: readonly LiveSession[], now: number): void {
    let next = cachedTitleLedger
    for (const s of sessions) {
      if (!s.isBotChat || s.isHomeChat) continue
      const title = requestTitleFromPrompt(s.prompt)
      const bare = bareSessionId(s.id)
      const rec = bare ? next.records[bare] : undefined
      if (!title || !bare || rec?.manual || rec?.title === title) continue
      const native = stripLegacyStampPrefix((s.title || '').trim())
      next = rememberTitle(next, bare, {
        title,
        turnCount: rec?.turnCount ?? 1,
        updatedAt: now,
        settled: true,
        // Local only: Orca's own chat name stays as it is.
        nativeSynced: false,
        ...(native ? { nativeTitleAtWrite: native } : {})
      })
    }
    if (next !== cachedTitleLedger) void persistTitleLedger(next)
  }

  function applyHomeChatTitleOverrides(sessions: LiveSession[], ledger: PersistedTitleLedger): LiveSession[] {
    return sessions.map((s) => {
      if (!s.isHomeChat) return s
      const bare = bareSessionId(s.id)
      const ledgerRec = bare ? ledger.records[bare] : undefined
      const resolved = resolveHomeChatDisplayTitle(
        {
          prompt: s.prompt,
          lastAssistantMessage: s.lastAssistantMessage,
          isAutomationRun: s.isAutomationRun,
          promptMailType: s.promptMailType,
          isDispatchedWorkerPrompt: s.isDispatchedWorkerPrompt
        },
        ledgerRec
      )
      if (resolved.title === s.title) return s
      return { ...s, title: resolved.title }
    })
  }

  function computeSessionTurnFingerprint(
    session: LiveSession,
    ledgerRec?: TitleLedgerRecord,
    activeTurn?: ActiveTurnTracker
  ): string | null {
    const existingFp =
      ledgerRec?.turnFingerprint ??
      (activeTurn?.fingerprint && !activeTurn.fingerprint.startsWith('p:') ? activeTurn.fingerprint : undefined)
    return computeHomeChatTurnFingerprint({
      prompt: session.prompt,
      lastAssistantMessage: session.lastAssistantMessage,
      existingFingerprint: existingFp,
      isAutomationRun: session.isAutomationRun,
      promptMailType: session.promptMailType,
      isDispatchedWorkerPrompt: session.isDispatchedWorkerPrompt
    })
  }

  function hasSessionTurnTitleDiverged(
    session: LiveSession,
    ledgerRec: TitleLedgerRecord | undefined,
    activeTurn: ActiveTurnTracker | undefined
  ): boolean {
    if (session.isHomeChat) return false
    if (ledgerRec?.turnFingerprint) return false
    const activeTitle = (activeTurn?.title || '').trim()
    if (!activeTitle) return false
    const cleanNative = stripLegacyStampPrefix(session.title).trim() || (session.title || '').trim()
    if (!cleanNative || activeTitle === cleanNative) return false
    if (/^(?:主聊天|Home|Home Chat|未命名对话|未分组工作区)$/i.test(activeTitle)) return false
    if (session.botName && activeTitle.toLowerCase() === session.botName.trim().toLowerCase()) return false
    return true
  }

  async function retitleSessionById(
    sessionId: string,
    force = false
  ): Promise<{ ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }> {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const bare = bareSessionId(sessionId)
    const session = liveSessions.find((s) => bareSessionId(s.id) === bare)
    if (!session) return { ok: false, message: t('worker.err.sessionNotFound') }
    if (!force && !session.isHomeChat && (session.hasLiveParent || session.isDispatchedWorkerPrompt || session.isSupervisedWorker)) {
      return { ok: false, message: t('worker.err.subtaskNoAutoTitle') }
    }

    await ensureTitleLedgerLoaded()
    const ledgerRec = cachedTitleLedger.records[bare]
    const activeTurn = carryState.activeTurns[session.id]
    const sessionTurnFingerprint = computeSessionTurnFingerprint(session, ledgerRec, activeTurn)
    const turnTitleDiverged = hasSessionTurnTitleDiverged(session, ledgerRec, activeTurn)
    const upgradeOpts = {
      isHomeChat: Boolean(session.isHomeChat),
      turnFingerprint: sessionTurnFingerprint,
      turnTitleDiverged
    }
    if (!force && !titleNeedsAiUpgrade(session.title, ledgerRec, upgradeOpts)) {
      return { ok: false, message: t('worker.err.titleUpToDate') }
    }

    if (!cli.readSessionTranscript) {
      return { ok: false, message: t('worker.err.renameUnsupported') }
    }
    const preferLatestTurn = Boolean(
      session.isHomeChat ||
        force ||
        turnTitleDiverged ||
        (ledgerRec && sessionTurnFingerprint && ledgerRec.turnFingerprint && ledgerRec.turnFingerprint !== sessionTurnFingerprint)
    )
    const previousTitleRef = preferLatestTurn ? (ledgerRec?.title || session.title) : undefined
    const messages = await cli.readSessionTranscript(session.id)
    const ctx = buildTitleContextFromTranscript(messages, {
      isHomeChat: Boolean(session.isHomeChat),
      preferLatestTurn,
      currentPrompt: session.prompt,
      fallbackPrompt: activeTurn?.prompt,
      currentAssistantMessage: session.lastAssistantMessage,
      previousTitle: previousTitleRef,
      isAutomationRun: session.isAutomationRun,
      promptMailType: session.promptMailType,
      isDispatchedWorkerPrompt: session.isDispatchedWorkerPrompt
    })
    if (!ctx.ready && !force) {
      return { ok: false, message: t('worker.err.titleNeedMoreContext') }
    }
    if (ctx.userSamples.length === 0 && !ctx.assistantSample) {
      return { ok: false, message: t('worker.err.noTranscript') }
    }

    const cfg = await readTitleConfig()
    // Default = follow the conversation: titling runs on the Agent + model this very conversation uses.
    // Explicit provider / model settings win; unknown or unsupported conversations resolve to null → default chain.
    if (shouldFollowSessionModel(cfg)) {
      try {
        const launchInfo = cli.readSessionLaunchInfo ? await cli.readSessionLaunchInfo(session.id) : null
        cfg.followRoute = resolveSessionTitleRoute(launchInfo)
      } catch {
        cfg.followRoute = null
      }
    }
    activeTitlingSessionIds.add(session.id)
    await pushTransientSnapshot()
    try {
      const nextTitle = injectedTitleGenerator
        ? await injectedTitleGenerator(ctx, cfg)
        : await generateSemanticTitle(ctx, cfg, { log: (m) => orca.log(m) })
      if (!nextTitle) {
        return { ok: false, message: t('worker.err.titleGenFailed') }
      }

      const effectiveTurnFingerprint =
        sessionTurnFingerprint ??
        computeHomeChatTurnFingerprint({
          prompt: ctx.userSamples[0] ?? session.prompt,
          lastAssistantMessage: ctx.assistantSample || session.lastAssistantMessage
        })

      // Race guard: if the user manually renamed this exact turn while AI generation was in flight, never overwrite it.
      const latestLedger = cachedTitleLedger.records[bare]
      if (
        !force &&
        latestLedger?.manual &&
        (!latestLedger.manualTurnFingerprint ||
          !effectiveTurnFingerprint ||
          latestLedger.manualTurnFingerprint === effectiveTurnFingerprint)
      ) {
        return { ok: false, message: t('worker.err.titleUpToDate') }
      }

      // Never call `orca chat rename` on Bot Home Chats so Orca's native Home Chat identity stays untouched.
      // For regular/CLI sessions whose native rename fails or is unavailable (e.g. qoder CLI terminal), degrade gracefully
      // to local `title-ledger-v1` so the generated title still takes effect on Board Pro cards instead of vanishing.
      let nativeSynced = true
      const cleanNativeBeforeWrite = stripLegacyStampPrefix(session.title).trim() || (session.title || '').trim()
      if (!session.isHomeChat) {
        const renamed = cli.renameSessionTitle ? await cli.renameSessionTitle(session, nextTitle) : false
        if (!renamed) {
          nativeSynced = false
          orca.log(
            `title native rename unavailable for ${bare} (${session.agent}/${session.kind}); persisted to local title-ledger-v1`
          )
        }
      }

      const now = Date.now()
      const nextLedger = rememberTitle(cachedTitleLedger, bare, {
        title: nextTitle,
        turnCount: ctx.turnCount,
        updatedAt: now,
        settled: ctx.richEnough || force,
        ...(effectiveTurnFingerprint ? { turnFingerprint: effectiveTurnFingerprint } : {}),
        ...(!nativeSynced
          ? {
              nativeSynced: false,
              ...(cleanNativeBeforeWrite ? { nativeTitleAtWrite: cleanNativeBeforeWrite } : {})
            }
          : {})
      })
      await persistTitleLedger(nextLedger)

      // Synchronize in-memory live session (only when Orca's native title actually changed, so `focusNativeChatTab`
      // stays anchored to Orca's real tab title when degraded to local-only ledger), persisted store activeTurn.title
      // (never touching historical turnSnapshots), and board snapshot immediately.
      if (nativeSynced) {
        liveSessions = liveSessions.map((s) =>
          bareSessionId(s.id) === bare
            ? {
                ...s,
                title: nextTitle,
                ...(!s.isHomeChat && (s.activityTitle !== undefined || s.isBotChat) ? { activityTitle: nextTitle } : {})
              }
            : s
        )
        patchCollectedSessionFact(session.id, (raw) => ({
          ...raw,
          title: nextTitle,
          ...(!raw.isHomeChat && (raw.activityTitle !== undefined || raw.isBotChat)
            ? { activityTitle: nextTitle }
            : {})
        }))
      }
      if (carryState.activeTurns[session.id]) {
        carryState = {
          ...carryState,
          activeTurns: {
            ...carryState.activeTurns,
            [session.id]: { ...carryState.activeTurns[session.id], title: nextTitle }
          }
        }
      }
      activeTitlingSessionIds.delete(session.id)
      const snapshot = await commitUserMutation(cachedLedger)
      return { ok: true, title: nextTitle, message: t('worker.ok.titleUpdated', { title: nextTitle }), snapshot }
    } finally {
      if (activeTitlingSessionIds.delete(session.id)) {
        await pushTransientSnapshot()
      }
    }
  }

  async function renameCardTitleById(
    cardId: string,
    rawTitle: string
  ): Promise<{ ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }> {
    const cleanTitle = (rawTitle || '').replace(/\s+/g, ' ').trim().slice(0, 80)
    if (!cardId) return { ok: false, message: t('worker.title.missingSessionId') }
    if (!cleanTitle) return { ok: false, message: t('worker.err.titleEmpty') }

    await ensureStoreLoaded()
    await ensureTitleLedgerLoaded()

    if (cardId.startsWith('item:')) {
      return { ok: false, message: t('worker.err.itemRenameUnsupported') }
    }

    if (isTurnSnapshotId(cardId)) {
      const renamed = renameHistoricalTurn(cachedTurnHistory, cardId, cleanTitle)
      if (!renamed.found) return { ok: false, message: t('worker.err.cardMissing') }
      const snapshot = await commitUserMutation(cachedLedger, renamed.store)
      return { ok: true, title: cleanTitle, message: t('worker.ok.titleUpdated', { title: cleanTitle }), snapshot }
    }

    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const bare = bareSessionId(cardId)
    const session = liveSessions.find((s) => bareSessionId(s.id) === bare)
    if (!session) return { ok: false, message: t('worker.err.sessionNotFound') }

    let nativeSynced = true
    const cleanNativeBeforeWrite = stripLegacyStampPrefix(session.title).trim() || (session.title || '').trim()
    if (!session.isHomeChat) {
      const renamed = cli.renameSessionTitle ? await cli.renameSessionTitle(session, cleanTitle) : false
      if (!renamed) {
        nativeSynced = false
        orca.log(
          `manual title native rename unavailable for ${bare} (${session.agent}/${session.kind}); persisted to local title-ledger-v1`
        )
      }
    }

    const activeTurn = carryState.activeTurns[session.id]
    const prevLedger = cachedTitleLedger.records[bare]
    const curFp = computeSessionTurnFingerprint(session, prevLedger, activeTurn)
    const now = Date.now()
    const nextLedger = rememberTitle(cachedTitleLedger, bare, {
      title: cleanTitle,
      turnCount: prevLedger?.turnCount ?? 1,
      updatedAt: now,
      settled: true,
      manual: true,
      ...(curFp ? { turnFingerprint: curFp, manualTurnFingerprint: curFp } : {}),
      ...(!nativeSynced
        ? {
            nativeSynced: false,
            ...(cleanNativeBeforeWrite ? { nativeTitleAtWrite: cleanNativeBeforeWrite } : {})
          }
        : {})
    })
    await persistTitleLedger(nextLedger)

    if (nativeSynced) {
      liveSessions = liveSessions.map((s) =>
        bareSessionId(s.id) === bare
          ? {
              ...s,
              title: cleanTitle,
              ...(!s.isHomeChat && (s.activityTitle !== undefined || s.isBotChat) ? { activityTitle: cleanTitle } : {})
            }
          : s
      )
      patchCollectedSessionFact(session.id, (raw) => ({
        ...raw,
        title: cleanTitle,
        ...(!raw.isHomeChat && (raw.activityTitle !== undefined || raw.isBotChat)
          ? { activityTitle: cleanTitle }
          : {})
      }))
    }
    if (carryState.activeTurns[session.id]) {
      carryState = {
        ...carryState,
        activeTurns: {
          ...carryState.activeTurns,
          [session.id]: { ...carryState.activeTurns[session.id], title: cleanTitle }
        }
      }
    }
    activeTitlingSessionIds.delete(session.id)
    const snapshot = await commitUserMutation(cachedLedger)
    return { ok: true, title: cleanTitle, message: t('worker.ok.titleUpdated', { title: cleanTitle }), snapshot }
  }

  function enqueueAutoTitle(session: LiveSession, turnFingerprint?: string | null): void {
    if ((isTestAdapter && !autoTitleEnabledInTests) || disposed) return
    if (!session.isHomeChat && (session.hasLiveParent || session.isDispatchedWorkerPrompt || session.isSupervisedWorker)) {
      return
    }
    const bare = bareSessionId(session.id)
    if (!bare) return
    if (activeTitlingSessionIds.has(session.id)) return
    const attemptKey = turnFingerprint ? `${bare}:${turnFingerprint}` : bare
    const now = Date.now()
    const failState = titleFailures.get(attemptKey)
    if (failState && now < failState.nextRetryAt) return
    const lastTry = titleAttemptedAt.get(attemptKey) ?? 0
    if (now - lastTry < 45_000) return
    if (titleQueue.some((item) => item.bare === bare)) return
    titleQueue.push({ bare, attemptKey })
    if (!titleWorkerRunning) {
      void drainTitleQueue().catch((err) => {
        orca.log(`drainTitleQueue error: ${(err as Error)?.message ?? String(err)}`)
      })
    }
  }

  async function drainTitleQueue(): Promise<void> {
    if (titleWorkerRunning || disposed) return
    titleWorkerRunning = true
    try {
      while (titleQueue.length > 0 && !disposed) {
        const { bare, attemptKey } = titleQueue.shift()!
        const cfg = await readTitleConfig()
        if (!cfg.enabled) break
        titleAttemptedAt.set(attemptKey, Date.now())
        try {
          const res = await retitleSessionById(bare, false)
          if (res.ok) {
            titleFailures.delete(attemptKey)
          } else if (res.message !== t('worker.err.titleUpToDate')) {
            const prevCount = titleFailures.get(attemptKey)?.count ?? 0
            const nextCount = prevCount + 1
            const cooldownMs = computeTitleRetryCooldownMs(nextCount)
            titleFailures.set(attemptKey, { count: nextCount, nextRetryAt: Date.now() + cooldownMs })
            orca.log(
              `auto-title deferred for ${bare} (attempt #${nextCount}, retry in ${Math.round(cooldownMs / 1000)}s): ${res.message || 'unknown'}`
            )
          }
        } catch (err) {
          const prevCount = titleFailures.get(attemptKey)?.count ?? 0
          const nextCount = prevCount + 1
          const cooldownMs = computeTitleRetryCooldownMs(nextCount)
          titleFailures.set(attemptKey, { count: nextCount, nextRetryAt: Date.now() + cooldownMs })
          orca.log(`auto-title skipped for ${bare}: ${(err as Error).message}`)
        } finally {
          // Stamp attempt time AFTER completion so slow timeouts (>45s) never immediately re-enqueue on the next poll.
          titleAttemptedAt.set(attemptKey, Date.now())
        }
      }
    } finally {
      titleWorkerRunning = false
    }
  }

  async function buildCommandRoomView(): Promise<CommandRoomSnapshot> {
    const settings = await readSettings()
    const bots = cli.listBots ? await cli.listBots() : []
    const model = ensureCurrentBoardModel(Date.now())
    return buildCommandRoomSnapshot({
      bots,
      model,
      hiddenWorkspaces: settings.hiddenWorkspaces,
      now: Date.now(),
      locale: settings.language
    })
  }

  let storedLanguageLoaded = false
  let storedLanguage: Locale | null = null

  async function readSettings(): Promise<
    BoardSettingsView & {
      language: Locale
      seedExistingDoneOnFirstRun: boolean
      autoRecoveryEnabled: boolean
      recoveryAllowlist: RecoveryTarget[]
    }
  > {
    try {
      const all = await orca.settings.get()
      const rawSettingLang = typeof all.language === 'string' && all.language.trim() ? all.language : null
      let language: LanguageSetting
      if (rawSettingLang) {
        language = normalizeLocale(rawSettingLang)
      } else {
        if (!storedLanguageLoaded) {
          storedLanguageLoaded = true
          const saved = await orca.storage.get(LANGUAGE_STORAGE_KEY).catch(() => undefined)
          storedLanguage = typeof saved === 'string' && saved.trim() ? normalizeLocale(saved) : null
        }
        language = storedLanguage ?? 'en'
      }
      setLocale(language)
      const scope: WorkspaceScopeSetting = all.workspaceScope === 'focused' ? 'focused' : 'all'
      const defaultDensity: DensityMode = all.defaultDensity === 'compact' ? 'compact' : 'standard'
      const defaultSnoozeMode: SnoozeModeSetting =
        all.defaultSnoozeMode === '2h' || all.defaultSnoozeMode === 'tomorrow_9am'
          ? all.defaultSnoozeMode
          : 'until_new_reply'
      const rawProv = String(all.titleProvider || 'auto')
      const titleProvider: TitleProviderSetting =
        rawProv === 'claude' || rawProv === 'codex' || rawProv === 'openai-compatible' ? rawProv : 'auto'
      return {
        language,
        workspaceScope: scope,
        defaultDensity,
        defaultSnoozeMode,
        showLastReply: all.showLastReply !== false,
        notifyOnReviewReady: all.notifyOnReviewReady === true,
        seedExistingDoneOnFirstRun: all.seedExistingDoneOnFirstRun !== false,
        hiddenWorkspaces: parseHiddenWorkspaces(all.hiddenWorkspaces),
        autoTitleEnabled: all.autoTitleEnabled !== false,
        titleProvider,
        titleModel: typeof all.titleModel === 'string' ? all.titleModel.trim() : '',
        autoRecoveryEnabled: all.autoRecoveryEnabled !== false,
        recoveryAllowlist: parseRecoveryAllowlist(
          typeof all.recoveryAllowlist === 'string' ? all.recoveryAllowlist : DEFAULT_RECOVERY_ALLOWLIST
        )
      }
    } catch {
      const fallbackLocale = getLocale()
      return {
        language: fallbackLocale,
        workspaceScope: 'all',
        defaultDensity: 'standard',
        defaultSnoozeMode: 'until_new_reply',
        showLastReply: true,
        notifyOnReviewReady: false,
        seedExistingDoneOnFirstRun: true,
        hiddenWorkspaces: [],
        autoTitleEnabled: true,
        titleProvider: 'auto',
        titleModel: '',
        // Unreadable settings mean the owner's choice is unknown: never act on its behalf.
        autoRecoveryEnabled: false,
        recoveryAllowlist: []
      }
    }
  }

  async function readFocusedContext(): Promise<{
    workspace: string | null
    workspaceId: string | null
    terminals: { id: string; title?: string }[]
  }> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      const workspace = ctx?.displayName || null
      const workspaceId = ctx?.workspaceId || null
      lastHostContextWsKey = workspaceFocusKey(workspaceId, workspace)
      return {
        workspace,
        workspaceId,
        terminals: Array.isArray(ctx?.terminals) ? ctx.terminals : []
      }
    } catch {
      lastHostContextWsKey = null
      return { workspace: null, workspaceId: null, terminals: [] }
    }
  }

  function workspaceFocusKey(workspaceId: string | null, workspaceName: string | null): string | null {
    const id = normalizeWorkspaceKey(workspaceId)
    if (id) return `id:${id}`
    const name = (workspaceName || '').trim().toLowerCase()
    return name ? `name:${name}` : null
  }

  function setExplicitFocusWorkspace(
    workspaceId: string | null,
    workspaceName: string | null,
    terminals?: readonly { id: string; title?: string }[]
  ): void {
    const nextWsKey = workspaceFocusKey(workspaceId, workspaceName)
    const wsChanged = nextWsKey !== focusedWorkspaceKey
    focusedWorkspace = workspaceName
    focusedWorkspaceId = workspaceId
    focusedWorkspaceKey = nextWsKey
    if (terminals) {
      focusedTerminalIds = new Set(terminals.map((t) => t.id).filter(Boolean))
      focusedTerminalIdsSeeded = Boolean(nextWsKey)
    } else if (wsChanged) {
      focusedTerminalIds = new Set()
      focusedTerminalIdsSeeded = false
    }
  }

  function recordSettledOpenFocus(
    sessionId: string | null,
    worktreeId: string | null,
    workspace: string | null,
    isBotChat: boolean
  ): void {
    consecutiveNullProbeCount = 0
    if (!sessionId) {
      settledOpenFocusGrace = null
      return
    }
    const now = Date.now()
    settledOpenFocusGrace = {
      sessionId,
      worktreeId,
      workspace,
      isBotChat,
      expiresAt: now + OPEN_FOCUS_SETTLE_GRACE_MS
    }
    if (isBotChat) {
      lastProbeMatchedSession = {
        id: sessionId,
        worktreeId,
        workspace,
        hostWsKeyAtMatch: lastHostContextWsKey,
        at: now
      }
    } else {
      lastProbeMatchedSession = null
    }
  }

  function reconcileFocusedSession(
    nextWorkspace: string | null,
    nextWorkspaceId: string | null,
    terminals: readonly { id: string; title?: string }[] = [],
    source: 'poll' | 'event' = 'poll'
  ): void {
    const now = Date.now()
    if (settledOpenFocusGrace && now >= settledOpenFocusGrace.expiresAt) {
      settledOpenFocusGrace = null
    }
    if (pendingOpenFocus) {
      if (now >= pendingOpenFocus.expiresAt) {
        pendingOpenFocus = null
      } else {
        const pendingMatchesNext = sessionMatchesWorkspace(
          { worktreeId: pendingOpenFocus.worktreeId, workspace: pendingOpenFocus.workspace },
          nextWorkspaceId,
          nextWorkspace
        )
        if (pendingMatchesNext) {
          setExplicitFocusWorkspace(
            nextWorkspaceId || pendingOpenFocus.worktreeId,
            nextWorkspace || pendingOpenFocus.workspace,
            terminals
          )
          focusedSessionId = pendingOpenFocus.sessionId
          // Keep pendingOpenFocus alive while `card.open` is still focusing the native chat tab so
          // a `workspace.changed` AX probe cannot race ahead and read the old/blank tab before click completes.
          if (activeOpenFocusSeq === null) {
            pendingOpenFocus = null
          }
          return
        }
        if (source === 'poll') {
          // Ignore lagging poll focus while an explicit `card.open` switch is still converging.
          return
        }
        if (!nextWorkspaceId && !nextWorkspace && activeOpenFocusSeq !== null) {
          // Bot view open emits an asynchronous null workspace context before `focusBotChat` settles.
          return
        }
        const isStaleOriginWorkspace =
          Boolean(pendingOpenFocus.fromWorkspaceId || pendingOpenFocus.fromWorkspace) &&
          sessionMatchesWorkspace(
            {
              worktreeId: pendingOpenFocus.fromWorkspaceId || '',
              workspace: pendingOpenFocus.fromWorkspace || ''
            },
            nextWorkspaceId,
            nextWorkspace
          )
        if (isStaleOriginWorkspace) {
          return
        }
        // User explicitly switched to a different workspace outside the pending click: honor Orca's live event.
        pendingOpenFocus = null
      }
    }

    const prevWsKey = focusedWorkspaceKey
    const prevTerminalIds = focusedTerminalIds
    const wasSeeded = focusedTerminalIdsSeeded
    const nextWsKey = workspaceFocusKey(nextWorkspaceId, nextWorkspace)
    const nextTerminalIds = new Set(terminals.map((t) => t.id).filter(Boolean))
    const sameWorkspace = Boolean(prevWsKey && nextWsKey && prevWsKey === nextWsKey)
    const addedTerminalIds =
      source === 'event' && sameWorkspace && wasSeeded
        ? [...nextTerminalIds].filter((tid) => !prevTerminalIds.has(tid))
        : []

    if (source === 'event') {
      if (
        !nextWorkspaceId &&
        !nextWorkspace &&
        settledOpenFocusGrace &&
        settledOpenFocusGrace.isBotChat &&
        now < settledOpenFocusGrace.expiresAt &&
        focusedSessionId === settledOpenFocusGrace.sessionId &&
        liveSessions.some((s) => s.id === settledOpenFocusGrace!.sessionId)
      ) {
        // Expected asynchronous `workspace.changed({ context: null })` emitted right after `focusBotChat`
        // switches to a Bot view (Orca reports null workspace context on Bot pages). Keep focus steady.
        return
      }
      lastProbeMatchedSession = null
      if (
        settledOpenFocusGrace &&
        ((!nextWorkspaceId && !nextWorkspace) ||
          !sessionMatchesWorkspace(
            {
              worktreeId: settledOpenFocusGrace.worktreeId || '',
              workspace: settledOpenFocusGrace.workspace || ''
            },
            nextWorkspaceId,
            nextWorkspace
          ) ||
          addedTerminalIds.length > 0)
      ) {
        settledOpenFocusGrace = null
      }
      if (!sameWorkspace || addedTerminalIds.length > 0) {
        consecutiveNullProbeCount = 0
      }
    } else if (
      lastProbeMatchedSession &&
      focusedSessionId === lastProbeMatchedSession.id &&
      now - lastProbeMatchedSession.at < PROBE_FOCUS_STICKY_MS &&
      liveSessions.some((s) => s.id === lastProbeMatchedSession!.id) &&
      ((!nextWorkspaceId && !nextWorkspace) ||
        (Boolean(nextWsKey) &&
          nextWsKey === lastProbeMatchedSession.hostWsKeyAtMatch &&
          !sessionMatchesWorkspace(
            {
              worktreeId: lastProbeMatchedSession.worktreeId || '',
              workspace: lastProbeMatchedSession.workspace || ''
            },
            nextWorkspaceId,
            nextWorkspace
          )))
    ) {
      // On Bot chat views where Orca's `workspace.readContext` returns null OR remains stale on the
      // previously visited workspace across routine polls, keep the AX-verified focus steady instead
      // of wiping `focusedSessionId` and creating a 1s poll <-> AX-probe flicker loop.
      return
    }

    focusedWorkspace = nextWorkspace
    focusedWorkspaceId = nextWorkspaceId
    focusedWorkspaceKey = nextWsKey
    focusedTerminalIds = nextTerminalIds
    focusedTerminalIdsSeeded = Boolean(nextWsKey)

    // When Orca reports no focused workspace (e.g., global new/blank screen), always drop stale session focus.
    if (!nextWorkspaceId && !nextWorkspace) {
      focusedSessionId = null
      return
    }

    if (focusedSessionId) {
      const existing = liveSessions.find((s) => s.id === focusedSessionId)
      if (
        !existing ||
        !sessionMatchesWorkspace(existing, nextWorkspaceId, nextWorkspace) ||
        (addedTerminalIds.length > 0 && !addedTerminalIds.includes(focusedSessionId))
      ) {
        focusedSessionId = null
      }
    }
  }

  function rememberSessionPriorContent(sessions: readonly LiveSession[]): void {
    for (const s of sessions) {
      if (!s.id) continue
      const cleanPrompt = (s.prompt || '').replace(/\[(?:Image|Attachment|File)(?:\s*#?\d+)?\]/gi, ' ').trim()
      const cleanReply = (s.lastAssistantMessage || '').trim()
      if (cleanPrompt.length < 6 && cleanReply.length < 16) continue
      const prev = sessionPriorContentById.get(s.id)
      const isAgentMailPrompt = Boolean(s.promptMailType) || /^[-─—–━\s]*From:/im.test(cleanPrompt)
      const prevIsAgentMailPrompt = Boolean(prev?.prompt && /^[-─—–━\s]*From:/im.test(prev.prompt))
      const next: SessionFallbackContent = {
        prompt:
          cleanPrompt.length >= 6 && (!isAgentMailPrompt || !prev?.prompt || prevIsAgentMailPrompt)
            ? cleanPrompt
            : prev?.prompt,
        reply: cleanReply.length >= 16 ? cleanReply : prev?.reply
      }
      sessionPriorContentById.delete(s.id)
      sessionPriorContentById.set(s.id, next)
    }
    while (sessionPriorContentById.size > MAX_PRIOR_CONTENT_CACHE) {
      const oldest = sessionPriorContentById.keys().next().value
      if (oldest === undefined) break
      sessionPriorContentById.delete(oldest)
    }
  }

  function buildProbeFallbackContentMap(sessions: readonly LiveSession[]): Map<string, SessionFallbackContent> {
    const out = new Map<string, SessionFallbackContent>()
    const latestSnapBySession = new Map<string, { completedAt: number; prompt?: string; reply?: string }>()
    for (const turn of cachedTurnHistory.turns) {
      if (!turn?.sessionId) continue
      const cur = latestSnapBySession.get(turn.sessionId)
      if (!cur || turn.completedAt > cur.completedAt) {
        latestSnapBySession.set(turn.sessionId, {
          completedAt: turn.completedAt,
          prompt: turn.prompt,
          reply: turn.reply
        })
      }
    }
    for (const s of sessions) {
      const mem = sessionPriorContentById.get(s.id)
      const activeTurn = carryState.activeTurns[s.id]
      const snap = latestSnapBySession.get(s.id)
      const prompt = mem?.prompt || activeTurn?.prompt || snap?.prompt
      const reply = mem?.reply || activeTurn?.reply || snap?.reply
      if (prompt || reply) {
        out.set(s.id, { prompt, reply })
      }
    }
    return out
  }

  async function syncActiveChatFromHost(opts?: {
    force?: boolean
    push?: boolean
    minIntervalMs?: number
  }): Promise<string | null> {
    if (disposed || !cli.probeActiveChatTab) return focusedSessionId
    if (quoteInFlightCount > 0) return focusedSessionId
    if (activeOpenFocusSeq !== null) return focusedSessionId
    const now = Date.now()
    if (pendingOpenFocus && now < pendingOpenFocus.expiresAt) return focusedSessionId
    if (activeTabProbeInFlight) return activeTabProbeInFlight
    const minInterval = opts?.minIntervalMs ?? ACTIVE_TAB_PROBE_MIN_INTERVAL_MS
    if (!opts?.force && now - lastActiveTabProbeAt < minInterval) {
      return focusedSessionId
    }

    const probeWsKey = focusedWorkspaceKey
    const probeWorkspaceId = focusedWorkspaceId
    const probeWorkspaceName = focusedWorkspace
    lastActiveTabProbeAt = now

    let run: Promise<string | null> | null = null
    run = (async (): Promise<string | null> => {
      try {
        const probeRes = await cli.probeActiveChatTab!()
        if (disposed || quoteInFlightCount > 0) return focusedSessionId
        if (activeOpenFocusSeq !== null) return focusedSessionId
        const finishNow = Date.now()
        if (pendingOpenFocus && finishNow < pendingOpenFocus.expiresAt) return focusedSessionId
        // Discard stale probe if the user already switched workspaces while AX query ran.
        if (focusedWorkspaceKey !== probeWsKey) return focusedSessionId
        if (probeRes.kind === 'unknown') return focusedSessionId

        const nextSessionId = matchActiveSessionByTab(
          liveSessions,
          probeWorkspaceId,
          probeWorkspaceName,
          probeRes,
          {
            fallbackContentById: buildProbeFallbackContentMap(liveSessions),
            workspaceAuthoritative: Boolean(probeWsKey && probeWsKey === lastHostContextWsKey)
          }
        )
        const matchedSession = nextSessionId
          ? liveSessions.find((s) => s.id === nextSessionId) ?? null
          : null

        if (!matchedSession) {
          // Guard against transient empty/mid-transition AX snapshots clearing the active `● 当前` badge.
          if (
            settledOpenFocusGrace &&
            finishNow < settledOpenFocusGrace.expiresAt &&
            focusedSessionId === settledOpenFocusGrace.sessionId
          ) {
            return focusedSessionId
          }
          // When the native pane still displays a live chat (`chat_content`, NOT blank/non_chat) and
          // our currently focused session is actively working with a short reply/prompt (e.g. "要做" / "A" / "好的"),
          // keep `● 当前` steady AND refresh Bot sticky timestamp so routine polls cannot drop focus mid-turn.
          if (probeRes.kind === 'chat_content' && focusedSessionId !== null) {
            const curFocused = liveSessions.find((s) => s.id === focusedSessionId)
            if (curFocused && curFocused.rawState === 'working') {
              const promptLen = (curFocused.prompt || '').replace(/\[(?:Image|Attachment|File)(?:\s*#?\d+)?\]/gi, '').trim().length
              if (promptLen < 12 || (curFocused.lastAssistantMessage || '').trim().length < 16) {
                consecutiveNullProbeCount = 0
                if (lastProbeMatchedSession?.id === curFocused.id || curFocused.isBotChat) {
                  lastProbeMatchedSession = {
                    id: curFocused.id,
                    worktreeId: curFocused.worktreeId || null,
                    workspace: curFocused.workspace || null,
                    hostWsKeyAtMatch: lastProbeMatchedSession?.hostWsKeyAtMatch ?? lastHostContextWsKey,
                    at: finishNow
                  }
                }
                return focusedSessionId
              }
            }
          }
          if (focusedSessionId !== null) {
            consecutiveNullProbeCount += 1
            if (consecutiveNullProbeCount < NULL_PROBE_CLEAR_THRESHOLD) {
              return focusedSessionId
            }
          }
          consecutiveNullProbeCount = 0
          const changed = focusedSessionId !== null
          focusedSessionId = null
          lastProbeMatchedSession = null
          if (changed && opts?.push !== false && refreshedAt > 0) {
            await pushTransientSnapshot()
          }
          return focusedSessionId
        }

        consecutiveNullProbeCount = 0
        if (
          !opts?.force &&
          settledOpenFocusGrace &&
          finishNow < settledOpenFocusGrace.expiresAt &&
          focusedSessionId === settledOpenFocusGrace.sessionId &&
          matchedSession.id !== settledOpenFocusGrace.sessionId
        ) {
          // Do not snap focus back to the previous tab if a routine probe raced with Orca's tab animation.
          return focusedSessionId
        }

        let changed = nextSessionId !== focusedSessionId
        focusedSessionId = nextSessionId
        lastProbeMatchedSession = {
          id: matchedSession.id,
          worktreeId: matchedSession.worktreeId || null,
          workspace: matchedSession.workspace || null,
          hostWsKeyAtMatch: lastHostContextWsKey,
          at: finishNow
        }
        // Align focused workspace when host `workspace.readContext` is null/stale on a Bot chat view,
        // so `resolveCurrentCardId` / `isCardCurrentConversation` never reject the exact matched card.
        if (!sessionMatchesWorkspace(matchedSession, focusedWorkspaceId, focusedWorkspace)) {
          setExplicitFocusWorkspace(matchedSession.worktreeId || null, matchedSession.workspace || null)
          changed = true
        }
        if (changed && opts?.push !== false && refreshedAt > 0) {
          await pushTransientSnapshot()
        }
        return focusedSessionId
      } catch {
        return focusedSessionId
      } finally {
        if (activeTabProbeInFlight === run) {
          activeTabProbeInFlight = null
        }
      }
    })()

    activeTabProbeInFlight = run
    return run
  }

  function getActiveNeedsYouItems(now = Date.now()): NeedsYouItem[] {
    const liveIds = new Set(liveNeedsYouItems.map((i) => i.id))
    for (const [id, entry] of optimisticAnsweredItems.entries()) {
      if (!liveIds.has(id) || now - entry.answeredAt >= OPTIMISTIC_ANSWER_TTL_MS) {
        optimisticAnsweredItems.delete(id)
      }
    }
    return liveNeedsYouItems.filter((item) => {
      const entry = optimisticAnsweredItems.get(item.id)
      if (!entry) return true
      if (item.version > entry.version) {
        optimisticAnsweredItems.delete(item.id)
        return true
      }
      return false
    })
  }

  function clearArrivalTimer(): void {
    if (arrivalExpiryTimer) {
      clearTimeout(arrivalExpiryTimer)
      arrivalExpiryTimer = null
    }
  }

  function pruneActiveArrivals(now: number, currentReviewIds?: Set<string>, currentWorkingIds?: Set<string>): void {
    for (const [id] of activeArrivalReviewMap.entries()) {
      if (currentReviewIds && !currentReviewIds.has(id)) {
        activeArrivalReviewMap.delete(id)
      }
    }
    for (const [id, exp] of activeArrivalWorkingMap.entries()) {
      if (exp <= now || (currentWorkingIds && !currentWorkingIds.has(id))) {
        activeArrivalWorkingMap.delete(id)
      }
    }
    if (activeArrivalReviewMap.size === 0) activeArrivalReviewDelta = 0
    else activeArrivalReviewDelta = activeArrivalReviewMap.size
    if (activeArrivalWorkingMap.size === 0) activeArrivalWorkingDelta = 0
    else activeArrivalWorkingDelta = activeArrivalWorkingMap.size
  }

  function getActiveArrivalsView(now = Date.now()): RecentArrivalsView | null {
    pruneActiveArrivals(now)
    const reviewIds = [...activeArrivalReviewMap.keys()]
    const workingIds = [...activeArrivalWorkingMap.keys()]
    if (reviewIds.length === 0 && workingIds.length === 0 && activeArrivalReviewDelta === 0 && activeArrivalWorkingDelta === 0) {
      return null
    }
    const reviewArrivedAt: Record<string, number> = {}
    for (const [id, ts] of activeArrivalReviewMap.entries()) {
      reviewArrivedAt[id] = ts
    }
    let maxExp = 0
    for (const exp of activeArrivalWorkingMap.values()) maxExp = Math.max(maxExp, exp)
    return {
      reviewIds,
      ...(reviewIds.length > 0 ? { reviewArrivedAt } : {}),
      workingIds,
      reviewDelta: activeArrivalReviewDelta,
      workingDelta: activeArrivalWorkingDelta,
      expiresAt: maxExp
    }
  }

  function scheduleArrivalExpiry(): void {
    clearArrivalTimer()
    if (disposed || isTestAdapter) return
    let nextExp = Infinity
    for (const exp of activeArrivalWorkingMap.values()) nextExp = Math.min(nextExp, exp)
    if (!Number.isFinite(nextExp)) return
    const delay = Math.max(200, nextExp - Date.now() + 50)
    arrivalExpiryTimer = setTimeout(() => {
      arrivalExpiryTimer = null
      if (disposed) return
      pruneActiveArrivals(Date.now())
      if (latestSnapshot) {
        void buildSnapshot()
          .then(async (snap) => {
            latestSnapshot = snap
            await updateStatusBar(snap.counts)
            const digest = snapshotSemanticDigest(snap)
            if (digest !== lastPublishedDigest) {
              lastPublishedDigest = digest
              postBoardChanged(snap)
            }
          })
          .catch((err) => {
            orca.log(`arrival expiry snapshot refresh error: ${(err as Error)?.message ?? String(err)}`)
          })
      }
      scheduleArrivalExpiry()
    }, delay)
  }

  function trackBucketArrivals(
    cards: readonly { id: string; bucket: string; reviewReadState?: 'unread' | 'read'; attention?: string }[],
    now: number,
    options?: { suppress?: boolean }
  ): void {
    const nextReviewIds = new Set(
      cards
        .filter((c) => c.bucket === 'review' && c.reviewReadState !== 'read' && c.attention !== 'read')
        .map((c) => c.id)
    )
    const nextWorkingIds = new Set(cards.filter((c) => c.bucket === 'working').map((c) => c.id))

    if (!arrivalBaselineEstablished) {
      arrivalBaselineEstablished = true
      baselineReviewIds = nextReviewIds
      baselineWorkingIds = nextWorkingIds
      return
    }

    pruneActiveArrivals(now, nextReviewIds, nextWorkingIds)

    if (!options?.suppress) {
      const addedReview = [...nextReviewIds].filter((id) => !baselineReviewIds.has(id))
      const addedWorking = [...nextWorkingIds].filter((id) => !baselineWorkingIds.has(id))
      const workingExpiresAt = now + ARRIVAL_HIGHLIGHT_TTL_MS

      for (const id of addedReview) activeArrivalReviewMap.set(id, now)
      for (const id of addedWorking) activeArrivalWorkingMap.set(id, workingExpiresAt)

      if (addedWorking.length > 0) {
        scheduleArrivalExpiry()
      }
    }

    // Derive deltas strictly from active surviving IDs so delta can never exceed live bucket count or double-count.
    activeArrivalReviewDelta = activeArrivalReviewMap.size
    activeArrivalWorkingDelta = activeArrivalWorkingMap.size

    baselineReviewIds = nextReviewIds
    baselineWorkingIds = nextWorkingIds
  }

  async function updateStatusBar(
    counts: Pick<BoardSnapshotCounts, 'review' | 'needsDecision' | 'working'> &
      Partial<Pick<BoardSnapshotCounts, 'workingRoots' | 'workingSubtasks' | 'workingTotal'>>,
    locale: Locale = getLocale()
  ): Promise<void> {
    const workingCount = counts.workingRoots ?? counts.working
    const subtasks = counts.workingSubtasks ?? 0
    const subtaskNote =
      subtasks > 0 ? t('worker.status.tooltipSubtaskSuffix', { subtasks }, locale) : ''
    const payload =
      counts.review > 0
        ? {
            id: 'review-badge',
            text:
              workingCount > 0
                ? t('worker.status.reviewWorking', { review: counts.review, working: workingCount }, locale)
                : t('worker.status.reviewOnly', { review: counts.review }, locale),
            icon: 'layers' as const,
            tone: (counts.needsDecision > 0 ? 'danger' : 'warning') as 'danger' | 'warning',
            tooltip:
              (counts.needsDecision > 0
                ? t('worker.status.tooltipDecision', { decisions: counts.needsDecision, review: counts.review }, locale)
                : t('worker.status.tooltipReview', { review: counts.review }, locale)) +
              (workingCount > 0 ? subtaskNote : ''),
            visible: true
          }
        : workingCount > 0
          ? {
              id: 'review-badge',
              text: t('worker.status.workingOnly', { working: workingCount }, locale),
              icon: 'activity' as const,
              tone: 'accent' as const,
              tooltip: `${t('worker.status.tooltipWorking', { working: workingCount }, locale)}${subtaskNote}`,
              visible: true
            }
          : {
              id: 'review-badge',
              text: 'Board Pro',
              icon: 'check' as const,
              tone: 'success' as const,
              tooltip: t('worker.status.tooltipIdle', undefined, locale),
              visible: true
            }

    const digest = `${payload.text}|${payload.icon}|${payload.tone}|${payload.tooltip}`
    if (digest === lastStatusBarDigest) return
    lastStatusBarDigest = digest
    try {
      await orca.host.call('statusBar.update', payload)
    } catch {
      // Ignore in headless or test environments.
    }
  }

  function resolveActivePendingReplyMap(now: number): Map<string, number> {
    const out = new Map<string, number>()
    const liveById = new Map<string, LiveSession>()
    for (const s of liveSessions) liveById.set(s.id, s)
    for (const [id, entry] of pendingReplyAtById.entries()) {
      if (now - entry.at >= 20_000) {
        pendingReplyAtById.delete(id)
        continue
      }
      const live = liveById.get(id)
      if (live && live.rawState !== 'working') {
        const curNorm = normalizeReplyHash(live.lastAssistantMessage)
        // Clear pending-reply grace ONLY when an actual new assistant reply arrives (hash differs from
        // the pre-reply snapshot). User prompt writes bump `live.updatedAt` while keeping the old reply hash,
        // so `updatedAt` alone must NEVER prematurely drop the 20s running grace!
        const replyChanged = Boolean(curNorm && curNorm !== entry.baseReplyHash)
        if (replyChanged) {
          pendingReplyAtById.delete(id)
          continue
        }
      }
      out.set(id, entry.at)
    }
    return out
  }

  function buildCurrentWorldSnapshot(now = Date.now()): RawWorldSnapshot {
    const activePending = resolveActivePendingReplyMap(now)
    const activeNeedsYou = getActiveNeedsYouItems(now)
    if (!lastCollectedFacts) {
      // Cold boot before the first authoritative `CollectedWorldFacts` arrives:
      // NEVER synthesize a lossy pseudo-snapshot from raw `liveSessions`; return a safe empty
      // initial world (preserving any loaded Needs-you items and partialSnapshot guard).
      return {
        capturedAt: now,
        partialSnapshot: true,
        rawSessions: [],
        processEdges: [],
        orchestrationEdges: [],
        crossBotEdges: [],
        needsYouItems: activeNeedsYou.map((item) => needsYouItemToRawFact(item, [])),
        waitingExternalSessionIds: []
      }
    }
    return collectedFactsToRawWorldSnapshot(lastCollectedFacts, {
      needsYouItems: activeNeedsYou,
      liveSessions,
      pendingReplyAtById: activePending,
      capturedAt: now,
      recoveryById: recoveryViewById,
      relayOriginById: relayOriginsSinceActivation(),
      failureBaselineAt: cachedRecovery.activatedAt
    })
  }

  function relayOriginsSinceActivation(): Map<string, { originId: string; at: number }> {
    const out = new Map<string, { originId: string; at: number }>()
    for (const [originId, h] of Object.entries(cachedResume.handoffs)) {
      if (h.route !== 'relay' || !h.newSessionId || h.viaTakeover || h.at < cachedRecovery.activatedAt) continue
      out.set(bareSessionId(h.newSessionId), { originId, at: h.at })
    }
    return out
  }

  function parentSessionIdOf(facts: CollectedWorldFacts, bareId: string): string | undefined {
    const direct =
      facts.orchestrationEdges.find((e) => bareSessionId(e.childSessionId) === bareId)?.parentSessionId ??
      facts.processEdges.find((e) => bareSessionId(e.childSessionId) === bareId)?.parentSessionId
    if (direct) return bareSessionId(direct)
    let best: { id: string; at: number } | undefined
    for (const e of facts.crossBotEdges) {
      if (bareSessionId(e.targetSessionId) !== bareId) continue
      const at = Math.max(e.createdAt ?? 0, e.lastAt ?? 0)
      if (!best || at > best.at) best = { id: bareSessionId(e.sourceSessionId), at }
    }
    if (best) return best.id
    // A relay chat inherits the parent of the chat it continues.
    const relay = relayOriginsSinceActivation().get(bareId)
    return relay ? parentSessionIdOf(facts, relay.originId) : undefined
  }

  /** Reads why each interrupted chat stopped, and marks tasks that no longer belong to it. */
  async function applyRecoveryFacts(facts: CollectedWorldFacts, now: number): Promise<CollectedWorldFacts> {
    if (!cli.readRecoveryFacts) return facts
    const interrupted = facts.rawSessions.filter(
      (r) => r.interruption && r.interruption.kind !== 'stalled' && r.rawState === 'done' && r.kind === 'chat' && !r.isTidyUp
    )
    const interruptedIds = new Set(interrupted.map((r) => r.id))
    for (const id of recoveryFactsById.keys()) if (!interruptedIds.has(id)) recoveryFactsById.delete(id)
    const due = interrupted.filter((r) => {
      const hit = recoveryFactsById.get(r.id)
      return !hit || hit.updatedAt !== r.updatedAt || now - hit.at > RECOVERY_FACTS_TTL_MS
    })
    if (due.length > 0) {
      const fresh = await cli
        .readRecoveryFacts(due.map((r) => ({ sessionId: r.id, parentId: parentSessionIdOf(facts, r.id) })))
        .catch(() => null)
      for (const r of due) {
        const hit = fresh?.get(r.id)
        if (hit) recoveryFactsById.set(r.id, { at: now, updatedAt: r.updatedAt, facts: hit })
        else recoveryFactsById.delete(r.id)
      }
    }
    return {
      ...facts,
      rawSessions: facts.rawSessions.map((r) =>
        recoveryFactsById.get(r.id)?.facts.supersession.verdict === 'superseded' ? { ...r, superseded: true } : r
      )
    }
  }

  function buildRecoveryCandidates(facts: CollectedWorldFacts): RecoveryCandidate[] {
    const originByRelayId = new Map<string, string>()
    for (const [originId, h] of Object.entries(cachedResume.handoffs)) {
      if (h.newSessionId && !h.viaTakeover) originByRelayId.set(bareSessionId(h.newSessionId), originId)
    }
    const liveByBare = new Map(liveSessions.map((s) => [bareSessionId(s.id), s]))
    const out: RecoveryCandidate[] = []
    for (const r of facts.rawSessions) {
      const known = recoveryFactsById.get(r.id)
      const kind = isQuotaFailure(r.interruption) ? 'quota' : r.interruption?.kind === 'network' ? 'network' : null
      if (!known || !kind || r.superseded) continue
      const sig = buildRawInterruption(r.interruption, r.updatedAt, r.normalizedReplyHash)?.sig
      const intent = cachedLedger.sessionIntents[r.rawId]
      const live = liveByBare.get(r.id)
      const parentId = r.isSupervisedWorker ? parentSessionIdOf(facts, r.id) : undefined
      out.push({
        sessionId: r.id,
        lineageKey: resolveLineageKey(r.id, originByRelayId),
        agent: r.agent,
        kind,
        facts: known.facts,
        // Closed, continued or switched by hand after this failure: never touched again automatically.
        dismissed:
          isSameAckedInterruptionSig(intent?.ackedInterruptionSig, sig) || (intent?.ackedAt ?? 0) >= known.facts.failedAt,
        ...(parentId && facts.rawSessions.some((p) => p.id === parentId && p.rawState === 'working')
          ? { heldByCoordinator: true }
          : {}),
        relayable: Boolean(live && r.worktreeId.trim() && r.origin !== 'automation' && !isSystemNoticeSession(live))
      })
    }
    const active = new Map(out.filter((c) => !c.dismissed && c.kind === 'quota').map((c) => [c.sessionId, c]))
    for (const c of active.values()) {
      const seen = new Set([c.sessionId])
      let cur = parentSessionIdOf(facts, c.sessionId)
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        // Only an ancestor that will itself be recovered can take this subtask over.
        if (active.get(cur)?.facts.supersession.verdict === 'clear') c.coveredBy = cur
        cur = parentSessionIdOf(facts, cur)
      }
    }
    return out
  }

  function toTargetStates(agents: readonly ResumeAgentOption[]): RecoveryTargetState[] {
    return agents.map((a) => ({
      agent: a.id,
      known: a.quota.status === 'ok' && !a.modelsError,
      exhausted: a.quota.exhausted,
      usedPercent: a.quota.usedPercent,
      models: a.models.map((m) => m.id),
      ...(a.exhaustedModels ? { exhaustedModels: a.exhaustedModels } : {})
    }))
  }

  function ensureRecoveryTargets(worktreeId: string, now: number): void {
    if (recoveryTargetsLoading || !cli.listResumeAgents) return
    if (recoveryTargets && now - recoveryTargets.at < RECOVERY_TARGETS_TTL_MS) return
    recoveryTargetsLoading = true
    void cli
      .listResumeAgents(worktreeId, { refreshQuotaOnly: true })
      .then((listed) => {
        if (!listed.ok) throw new Error(listed.message || 'quota lookup failed')
        recordAgentQuotas(listed.agents)
        recoveryTargetFailures = 0
        recoveryTargets = { at: Date.now(), states: toTargetStates(listed.agents) }
      })
      .catch(() => {
        // A slow CLI is not "no quota": only give up looking after three failed reads in a row.
        recoveryTargetFailures += 1
        if (recoveryTargetFailures >= 3) recoveryTargets = { at: Date.now(), states: [] }
      })
      .finally(() => {
        recoveryTargetsLoading = false
      })
  }

  /** Refreshes the recovery state of every interrupted chat and returns the one action that is due, if any. */
  function planRecoveryNow(
    facts: CollectedWorldFacts,
    settings: { autoRecoveryEnabled: boolean; recoveryAllowlist: RecoveryTarget[] },
    now: number
  ): RecoveryAction | null {
    recoveryCandidates = buildRecoveryCandidates(facts)
    const enabled = settings.autoRecoveryEnabled && recoveryStoreReady
    const quotaNow = recoveryCandidates.find(
      (c) => c.kind === 'quota' && !c.dismissed && c.facts.failedAt > cachedRecovery.activatedAt
    )
    if (enabled && quotaNow) {
      ensureRecoveryTargets(facts.rawSessions.find((r) => r.id === quotaNow.sessionId)?.worktreeId ?? '', now)
    }
    const plan = planRecovery({
      now,
      store: cachedRecovery,
      enabled,
      candidates: recoveryCandidates,
      allowlist: settings.recoveryAllowlist,
      targets: recoveryTargets?.states ?? [],
      targetsReady: recoveryTargets !== null || !cli.listResumeAgents
    })
    const views = new Map<string, RawRecoveryFact>()
    for (const [id, v] of plan.views) {
      const wait = accountSwitchWait.get(id)
      const phase = wait && now < wait.until + ACTION_SETTLE_MS ? 'waiting_native' : v.phase
      views.set(id, {
        ...v,
        phase,
        recovering: phase === 'waiting_native' || phase === 'scheduled' || phase === 'in_flight'
      })
    }
    recoveryViewById = views
    if (plan.changed && recoveryStoreReady) void persistRecovery(plan.store)
    if (!enabled) return null
    return plan.action && !accountSwitchWait.has(plan.action.candidate.sessionId) ? plan.action : null
  }

  const liveByBareId = (bareId: string): LiveSession | undefined =>
    liveSessions.find((s) => bareSessionId(s.id) === bareId)

  /** Re-reads one failure from Orca right before acting, so nothing is woken on stale evidence. */
  async function readFreshFailure(sessionId: string): Promise<RecoveryFailureFacts | null> {
    if (!cli.readRecoveryFacts) return null
    const bare = bareSessionId(sessionId)
    const parentId = lastCollectedFacts ? parentSessionIdOf(lastCollectedFacts, bare) : undefined
    const map = await cli.readRecoveryFacts([{ sessionId: bare, ...(parentId ? { parentId } : {}) }]).catch(() => null)
    return map?.get(bare) ?? null
  }

  /** Where a relayed subtask must report: the chat its parent task lives in now. */
  function reportBackAddendum(original: LiveSession, requestMessageId?: string): string {
    const entity = latestBoardModel?.sessionsById[original.id]
    if (!entity || !original.isBotChat || original.isHomeChat || !entity.parentEdge) return ''
    let parentId = bareSessionId(entity.parentEdge.parentId)
    const seen = new Set<string>()
    for (;;) {
      seen.add(parentId)
      const next = bareSessionId(cachedResume.handoffs[parentId]?.newSessionId ?? '')
      if (!next || seen.has(next)) break
      parentId = next
    }
    const parentBotName = (liveByBareId(parentId)?.botName ?? latestBoardModel?.sessionsById[entity.parentEdge.parentId]?.botName ?? '').trim()
    if (!parentBotName) return ''
    return buildReportBackAddendum({ parentBotName, parentSessionId: parentId, ...(requestMessageId ? { requestMessageId } : {}) })
  }

  async function runAutoSwitch(original: LiveSession, target: RecoveryTarget, facts: RecoveryFailureFacts): Promise<boolean> {
    if (!cli.listResumeAgents || !cli.launchAgentChat) return false
    const listed = await cli.listResumeAgents(original.worktreeId, { refreshQuotaOnly: true })
    if (!listed.ok) return false
    recordAgentQuotas(listed.agents)
    if (!pickRecoveryTarget({ agent: original.agent }, [target], toTargetStates(listed.agents), new Set())) return false
    const checked = validateSwitchChoice(target, listed.agents, getLocale())
    if (!checked.ok) return false
    const bare = bareSessionId(original.id)
    const descendants = recoveryCandidates
      .filter((c) => c.coveredBy === bare && !c.dismissed && c.facts.supersession.verdict === 'clear')
      .map((c) => liveByBareId(c.sessionId))
      .filter((s): s is LiveSession => Boolean(s))
    const res = await performResumeSwitch(original, listed.agents, checked, await resolveResumeRoute(original), {
      remember: false,
      descendants,
      ...(facts.requestMessageId ? { requestMessageId: facts.requestMessageId } : {})
    })
    return res.ok
  }

  async function runRecoveryAction(action: RecoveryAction): Promise<void> {
    if (recoveryBusy || disposed) return
    recoveryBusy = true
    const { candidate } = action
    const short = candidate.sessionId.slice(0, 8)
    try {
      const fresh = await readFreshFailure(candidate.sessionId)
      const original = liveByBareId(candidate.sessionId)
      if (
        !fresh ||
        !original ||
        original.rawState !== 'done' ||
        fresh.turnItemId !== candidate.facts.turnItemId ||
        fresh.supersession.verdict !== 'clear' ||
        fresh.nativeContinuedAt !== candidate.facts.nativeContinuedAt
      ) {
        orca.log(`auto-recovery skipped ${short}: the task moved on`)
        return
      }
      const incidentKey = recoveryViewById.get(candidate.sessionId)?.incidentKey
      // Write-ahead: without a durable record this could repeat after a restart, so do nothing.
      if (!(await persistRecovery(recordAttemptStart(cachedRecovery, action, incidentKey, Date.now())))) {
        orca.log(`auto-recovery skipped ${short}: could not record the attempt`)
        return
      }
      let ok = false
      try {
        if (action.type === 'switch') {
          ok = await runAutoSwitch(original, action.target, fresh)
        } else {
          ok = (await executeResumeInPlace(original, fresh)).ok
          if (ok) await commitUserMutation(cachedLedger)
        }
      } catch (err) {
        orca.log(`auto-recovery failed ${short}: ${(err as Error)?.message ?? String(err)}`)
      }
      await persistRecovery(recordAttemptResult(cachedRecovery, candidate.lineageKey, candidate.facts.turnItemId, ok))
      orca.log(
        `auto-recovery ${ok ? 'ok' : 'failed'} ${short}: ${candidate.kind} ${
          action.type === 'switch' ? `-> ${action.target.agent}/${action.target.model}` : 'continue in place'
        }`
      )
    } finally {
      recoveryBusy = false
    }
  }

  /** Manual and automatic recovery never overlap, so one task cannot be sent to twice. */
  async function withRecoveryLock<T>(run: () => Promise<T>, busy: (message: string) => T): Promise<T> {
    if (recoveryBusy) return busy(t('worker.resume.busy'))
    recoveryBusy = true
    try {
      return await run()
    } finally {
      recoveryBusy = false
    }
  }

  /** Bulk actions on a same-cause card apply to every chat it stands for. */
  function withIncidentMembers(ids: readonly string[]): string[] {
    const out = new Set(ids)
    for (const c of latestSnapshot?.cards ?? []) {
      if (c.bucket !== 'review' || !out.has(c.id)) continue
      for (const m of c.incidentMembers ?? []) out.add(m.sessionId)
    }
    return [...out]
  }

  /** After an account switch Orca continues the stopped chats itself; this only covers the ones it left behind. */
  async function runAccountSwitchFallback(now: number): Promise<void> {
    if (recoveryBusy || disposed) return
    const due = [...accountSwitchWait.entries()].find(([, w]) => now >= w.until)
    if (!due) return
    recoveryBusy = true
    const [id, wait] = due
    accountSwitchWait.delete(id)
    try {
      const fresh = await readFreshFailure(id)
      const original = liveByBareId(id)
      if (!fresh || !original || original.rawState !== 'done') return
      if (fresh.turnItemId !== wait.turnItemId || fresh.nativeContinuedAt || fresh.supersession.verdict !== 'clear') return
      const sent = await executeResumeInPlace(original, fresh)
      if (sent.ok) await commitUserMutation(completeSessionIntent(cachedLedger, sessionFactForIntent(original), sent.now))
    } finally {
      recoveryBusy = false
    }
  }

  /** Every other chat stopped by the same cause that still wants to be continued (subtasks included). */
  function sameCausePeers(sessionId: string): LiveSession[] {
    const bare = bareSessionId(sessionId)
    const key = recoveryViewById.get(bare)?.incidentKey
    if (!key) return []
    return recoveryCandidates
      .filter(
        (c) =>
          c.sessionId !== bare &&
          !c.dismissed &&
          c.facts.supersession.verdict === 'clear' &&
          recoveryViewById.get(c.sessionId)?.incidentKey === key &&
          recoveryViewById.get(c.sessionId)?.phase !== 'in_flight'
      )
      .map((c) => liveByBareId(c.sessionId))
      .filter((s): s is LiveSession => Boolean(s && s.rawState === 'done'))
  }

  function ensureCurrentBoardModel(now = Date.now()): BoardModel {
    if (latestBoardModel) return latestBoardModel
    const derived = deriveBoardState(buildCurrentWorldSnapshot(now), cachedLedger, carryState, {
      now,
      turnHistory: cachedTurnHistory.turns
    })
    carryState = derived.carryState
    latestBoardModel = derived.model
    return derived.model
  }

  function buildItemReplyRouteMap(activeItems: readonly NeedsYouItem[]): ReadonlyMap<string, NeedsYouReplyRoute> | undefined {
    if (activeItems.length === 0) return undefined
    const map = new Map<string, NeedsYouReplyRoute>()
    for (const item of activeItems) {
      map.set(
        item.id,
        resolveNeedsYouReplyRoute({
          item,
          liveSessions,
          bots: cachedBots,
          rateLimits: cachedAgentQuotas
        })
      )
    }
    return map
  }

  async function buildSnapshot(prebuilt?: {
    projected?: ProjectedBoardData
    model?: BoardModel
    fullSettings?: Awaited<ReturnType<typeof readSettings>>
  }): Promise<BoardSnapshot> {
    const fullSettings = prebuilt?.fullSettings ?? (await readSettings())
    if (!titleLedgerLoaded) await ensureTitleLedgerLoaded()
    const model = prebuilt?.model ?? ensureCurrentBoardModel(Date.now())
    const activeItems = getActiveNeedsYouItems()
    const projected =
      prebuilt?.projected ??
      projectBoardSnapshotData(model, {
        hiddenWorkspaces: fullSettings.hiddenWorkspaces,
        titleLedger: cachedTitleLedger.records,
        activeTurns: carryState.activeTurns,
        itemReplyRoutes: buildItemReplyRouteMap(activeItems),
        handoffs: cachedResume.handoffs,
        locale: fullSettings.language
      })
    return {
      cards: projected.cards,
      ...(projected.foldedFailureCards.length > 0 ? { foldedFailureCards: projected.foldedFailureCards } : {}),
      archivedCards: projected.archivedCards,
      turnHistoryCards: projected.turnHistoryCards,
      workingTree: projected.workingTree,
      workspaces: projected.workspaces,
      focusedWorkspace,
      focusedWorkspaceId,
      focusedSessionId,
      recentArrivals: getActiveArrivalsView(),
      ...(activeTitlingSessionIds.size > 0 ? { titlingSessionIds: [...activeTitlingSessionIds].sort() } : {}),
      settings: {
        language: fullSettings.language,
        workspaceScope: fullSettings.workspaceScope,
        defaultDensity: fullSettings.defaultDensity,
        defaultSnoozeMode: fullSettings.defaultSnoozeMode,
        showLastReply: fullSettings.showLastReply,
        notifyOnReviewReady: fullSettings.notifyOnReviewReady,
        hiddenWorkspaces: fullSettings.hiddenWorkspaces
      },
      counts: projected.counts,
      revision: stateRevision,
      refreshedAt,
      error: lastError
    }
  }

  async function persistV3AndViewCache(opts: {
    ledger?: UserIntentLedger | null
    turnHistory?: TurnHistoryStoreV3 | null
    snapshotToCache?: BoardSnapshot | null
  }): Promise<void> {
    await enqueuePersist(async () => {
      if (opts.ledger) {
        await guardedStorageSet(LEDGER_KEY, opts.ledger, fitLedgerV3ToBudget)
      }
      if (opts.turnHistory) {
        await guardedStorageSet(TURN_HISTORY_KEY, opts.turnHistory, fitTurnHistoryV3ToBudget)
      }
      if (opts.snapshotToCache) {
        await guardedStorageSet(VIEW_CACHE_KEY, opts.snapshotToCache, fitBoardViewCacheForStorage)
      }
    })
  }

  function toPanelWireSnapshot(snapshot: BoardSnapshot): BoardSnapshot {
    return fitBoardViewCacheForStorage(snapshot, PANEL_MESSAGE_SAFE_BUDGET_BYTES)
  }

  function postBoardChanged(snapshot: BoardSnapshot): void {
    orca.panels.post('board.changed', toPanelWireSnapshot(snapshot))
  }

  async function pushTransientSnapshot(): Promise<void> {
    if (disposed) return
    const snapshot = await buildSnapshot()
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    if (digest === lastPublishedDigest) return
    lastPublishedDigest = digest
    postBoardChanged(snapshot)
  }

  async function commitUserMutation(
    nextLedger: UserIntentLedger,
    nextTurnHistory?: TurnHistoryStoreV3
  ): Promise<BoardSnapshot> {
    const now = Date.now()
    const ledgerChanged = nextLedger !== cachedLedger
    const turnsChanged = nextTurnHistory !== undefined && nextTurnHistory !== cachedTurnHistory
    cachedLedger = nextLedger
    if (nextTurnHistory !== undefined) {
      cachedTurnHistory = nextTurnHistory
    }
    stateRevision += 1

    const derived = deriveBoardState(buildCurrentWorldSnapshot(now), cachedLedger, carryState, {
      now,
      turnHistory: cachedTurnHistory.turns
    })
    carryState = derived.carryState
    latestBoardModel = derived.model
    if (derived.ledgerDirty) {
      cachedLedger = derived.ledger
    }
    if (derived.turnHistoryDirty) {
      cachedTurnHistory = { version: 3, turns: derived.turnHistory }
    }

    const fullSettings = await readSettings()
    if (!titleLedgerLoaded) await ensureTitleLedgerLoaded()
    const activeItems = getActiveNeedsYouItems(now)
    const projected = projectBoardSnapshotData(latestBoardModel, {
      hiddenWorkspaces: fullSettings.hiddenWorkspaces,
      titleLedger: cachedTitleLedger.records,
      activeTurns: carryState.activeTurns,
      itemReplyRoutes: buildItemReplyRouteMap(activeItems),
      handoffs: cachedResume.handoffs,
      locale: fullSettings.language
    })
    // User's own actions (reopen/unsnooze/reply/undo) update baseline quietly without triggering fake external arrival alerts.
    trackBucketArrivals(projected.cards, now, { suppress: true })
    const snapshot = await buildSnapshot({ projected, model: latestBoardModel, fullSettings })
    latestSnapshot = snapshot
    lastPublishedDigest = snapshotSemanticDigest(snapshot)
    lastPersistedCacheDigest = snapshotCachePersistDigest(snapshot)
    await updateStatusBar(snapshot.counts)
    postBoardChanged(snapshot)
    await persistV3AndViewCache({
      ledger: ledgerChanged || derived.ledgerDirty ? cachedLedger : null,
      turnHistory: turnsChanged || derived.turnHistoryDirty ? cachedTurnHistory : null,
      snapshotToCache: snapshot
    })
    return toPanelWireSnapshot(snapshot)
  }

  async function copyLegacySettingsReadOnly(legacySettingsPath: string, keys: readonly string[]): Promise<number> {
    if (!existsSync(legacySettingsPath)) return 0
    let copied = 0
    try {
      const legacyCfg = JSON.parse(readFileSync(legacySettingsPath, 'utf8')) as Record<string, unknown>
      if (legacyCfg && typeof legacyCfg === 'object') {
        const current = await orca.settings.get().catch(() => ({} as Record<string, unknown>))
        for (const k of keys) {
          if (legacyCfg[k] !== undefined && current[k] !== legacyCfg[k]) {
            await orca.settings.set(k, legacyCfg[k] as never).catch(() => undefined)
            copied += 1
          }
        }
      }
    } catch (err) {
      orca.log(`legacy settings.json unreadable (ignored): ${(err as Error).message}`)
    }
    return copied
  }

  function mergeLedgersPreferExisting(
    imported: UserIntentLedger,
    existing: UserIntentLedger
  ): UserIntentLedger {
    return {
      version: 3,
      bootstrapped: imported.bootstrapped || existing.bootstrapped || Object.keys(imported.sessionIntents).length > 0,
      sessionIntents: { ...imported.sessionIntents, ...existing.sessionIntents },
      decisionIntents: { ...imported.decisionIntents, ...existing.decisionIntents }
    }
  }

  function mergeTurnStores(
    imported: TurnHistoryStoreV3,
    existing: TurnHistoryStoreV3
  ): TurnHistoryStoreV3 {
    const byId = new Map<string, HistoricalTurn>()
    for (const t of imported.turns) byId.set(t.id, t)
    for (const t of existing.turns) byId.set(t.id, t)
    return { version: 3, turns: dedupeHistoricalTurns([...byId.values()]) }
  }

  async function markLegacyMigrationDone(): Promise<void> {
    legacyDirMigrationDone = true
    await enqueuePersist(async () => {
      await guardedStorageSet(LEGACY_MIGRATION_FLAG_KEY, true)
    })
  }

  async function tryOneTimeLegacyMigration(
    sessions: readonly LiveSession[],
    now: number,
    options: { v2Only?: boolean } = {}
  ): Promise<{ migrated: boolean; ledger: UserIntentLedger; turnHistory: TurnHistoryStoreV3 }> {
    const candidates = resolveLegacyDataCandidates(isTestAdapter)
    if (candidates.length === 0) {
      return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
    }

    const ALL_V2_SETTING_KEYS = [
      'language',
      'workspaceScope',
      'defaultDensity',
      'defaultSnoozeMode',
      'showLastReply',
      'notifyOnReviewReady',
      'seedExistingDoneOnFirstRun',
      'hiddenWorkspaces',
      'autoTitleEnabled',
      'titleProvider',
      'titleModel',
      'titleApiBaseUrl',
      'titleApiKey'
    ] as const
    const V1_SETTING_KEYS = ['workspaceScope', 'showLastReply', 'notifyOnReviewReady', 'hiddenWorkspaces'] as const

    for (const candidate of candidates) {
      const legacyStoragePath = path.join(candidate.dir, 'storage.json')
      const legacySettingsPath = path.join(candidate.dir, 'settings.json')
      const hasStorage = existsSync(legacyStoragePath)
      const hasSettings = existsSync(legacySettingsPath)
      if (!hasStorage && !hasSettings) continue

      let legacyRaw: unknown = null
      if (hasStorage) {
        try {
          legacyRaw = JSON.parse(readFileSync(legacyStoragePath, 'utf8'))
        } catch (err) {
          orca.log(`legacy storage.json unreadable (${candidate.kind}, graceful fallback): ${(err as Error).message}`)
        }
      }

      const rawObj =
        legacyRaw && typeof legacyRaw === 'object' && !Array.isArray(legacyRaw)
          ? (legacyRaw as Record<string, unknown>)
          : null

      const looksLikeV2 =
        rawObj !== null &&
        (rawObj[LEDGER_KEY] !== undefined ||
          rawObj[STORE_KEY] !== undefined ||
          rawObj[WORKLOG_STORE_KEY] !== undefined ||
          rawObj[TODO_STORE_KEY] !== undefined ||
          rawObj[TITLE_LEDGER_KEY] !== undefined ||
          rawObj[RESUME_SWITCH_STORE_KEY] !== undefined)

      if (looksLikeV2 || candidate.kind === 'triage-v2') {
        const settingsCopied = await copyLegacySettingsReadOnly(legacySettingsPath, ALL_V2_SETTING_KEYS)
        if (!rawObj || !looksLikeV2) {
          continue
        }

        let allPersisted = true
        let worklogImported = 0
        let worklogMergedTotal = 0
        let worklogFittedCount = 0
        let worklogTrimmedCount = 0
        let todoCount = 0
        let titleCount = 0
        let resumeCount = 0

        try {
          if (rawObj[WORKLOG_STORE_KEY] !== undefined) {
            const currentWl = await ensureWorklogLoaded()
            const importedWl = normalizeWorklogStore(rawObj[WORKLOG_STORE_KEY])
            worklogImported = Object.keys(importedWl.entries).length
            if (worklogImported > 0) {
              const merged = mergeWorklogStores(currentWl, importedWl, now)
              worklogMergedTotal = Object.keys(merged.store.entries).length
              const fittedPreview = fitWorklogStoreForStorage(merged.store)
              worklogFittedCount = Object.keys(fittedPreview.entries).length
              worklogTrimmedCount = Math.max(0, worklogMergedTotal - worklogFittedCount)
              const wlOk = await persistWorklog(merged.store)
              if (!wlOk) allPersisted = false
            }
          }

          if (rawObj[TODO_STORE_KEY] !== undefined) {
            const currentTodos = await ensureTodosLoaded()
            const importedTodos = normalizeTodoStore(rawObj[TODO_STORE_KEY])
            if (Object.keys(importedTodos.items).length > 0) {
              const mergedItems = { ...importedTodos.items, ...currentTodos.items }
              const nextTodos: PersistedTodoStore = {
                version: 1,
                seq: Math.max(currentTodos.seq, importedTodos.seq),
                items: mergedItems
              }
              const todosOk = await persistTodos(nextTodos)
              if (!todosOk) allPersisted = false
              todoCount = Object.keys(nextTodos.items).length
            }
          }

          if (rawObj[TITLE_LEDGER_KEY] !== undefined) {
            const currentTitles = await ensureTitleLedgerLoaded()
            const importedTitles = normalizeTitleLedger(rawObj[TITLE_LEDGER_KEY])
            if (Object.keys(importedTitles.records).length > 0) {
              const mergedRecords = { ...importedTitles.records, ...currentTitles.records }
              const nextTitles: PersistedTitleLedger = { version: 1, records: mergedRecords }
              const titlesOk = await persistTitleLedger(nextTitles)
              if (!titlesOk) allPersisted = false
              titleCount = Object.keys(nextTitles.records).length
            }
          }

          if (rawObj[RESUME_SWITCH_STORE_KEY] !== undefined) {
            const importedResume = normalizeResumeSwitchStore(rawObj[RESUME_SWITCH_STORE_KEY])
            const mergedResume: ResumeSwitchStore = {
              prefs: {
                agent: cachedResume.prefs.agent ?? importedResume.prefs.agent,
                byAgent: { ...importedResume.prefs.byAgent, ...cachedResume.prefs.byAgent }
              },
              handoffs: { ...importedResume.handoffs, ...cachedResume.handoffs }
            }
            const count =
              (mergedResume.prefs.agent ? 1 : 0) +
              Object.keys(mergedResume.prefs.byAgent).length +
              Object.keys(mergedResume.handoffs).length
            if (count > 0) {
              const resumeOk = await persistResumeStore(mergedResume)
              if (!resumeOk) allPersisted = false
              resumeCount = count
            }
          }
        } catch (err) {
          allPersisted = false
          orca.log(`legacy v2 read-only migration sub-store error (will retry): ${(err as Error).message}`)
        }

        if (!allPersisted) {
          migrationRetryPending = true
          orca.log('legacy v2 read-only migration incomplete (persist failed); keeping legacy migration pending for retry')
          return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
        }

        let importedLedger: UserIntentLedger
        let importedTurns: TurnHistoryStoreV3
        if (rawObj[LEDGER_KEY] !== undefined) {
          importedLedger = normalizeLedgerV3(rawObj[LEDGER_KEY])
          importedTurns = normalizeTurnHistoryV3(rawObj[TURN_HISTORY_KEY])
        } else {
          const mig = migrateV2ToV3(rawObj[STORE_KEY], rawObj[VIEW_CACHE_KEY], { now })
          importedLedger = mig.ledger
          importedTurns = mig.turnHistory
        }

        const mergedLedger = mergeLedgersPreferExisting(importedLedger, cachedLedger)
        const mergedTurns = mergeTurnStores(importedTurns, cachedTurnHistory)

        const ledgerOk = await persistLedgerV3Only(mergedLedger)
        const turnsOk = mergedTurns.turns.length > 0 ? await persistTurnHistoryV3Only(mergedTurns) : true
        if (!ledgerOk || !turnsOk) {
          migrationRetryPending = true
          orca.log('legacy v2 read-only migration v3 ledger persist failed; will retry')
          return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
        }

        migrationRetryPending = false
        cachedLedger = mergedLedger
        cachedTurnHistory = mergedTurns
        await markLegacyMigrationDone()
        orca.log(
          `legacy v2->v3 read-only migration done: intents=${Object.keys(mergedLedger.sessionIntents).length}, ` +
            `turns=${mergedTurns.turns.length}, ` +
            `worklog=${worklogMergedTotal} (imported=${worklogImported}, fitted=${worklogFittedCount}, trimmed=${worklogTrimmedCount}), ` +
            `todos=${todoCount}, titles=${titleCount}, resume=${resumeCount}, settings=${settingsCopied}`
        )
        return { migrated: true, ledger: mergedLedger, turnHistory: mergedTurns }
      }

      if (options.v2Only) {
        return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
      }

      // Fallback: legacy v1 (`ahang008.review-board`) store migration directly to Storage v3.
      await copyLegacySettingsReadOnly(legacySettingsPath, V1_SETTING_KEYS)
      if (!legacyRaw) {
        await markLegacyMigrationDone()
        return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
      }

      const { ledger: v1Ledger, migratedCount } = migrateLegacyV1ToV3(legacyRaw, now, sessions)
      const mergedLedger = mergeLedgersPreferExisting(v1Ledger, cachedLedger)
      const ledgerOk = await persistLedgerV3Only(mergedLedger)
      if (!ledgerOk) {
        migrationRetryPending = true
        return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
      }
      cachedLedger = mergedLedger
      await markLegacyMigrationDone()
      orca.log(`legacy v1->v3 read-only migration done: migratedIntents=${migratedCount}`)
      return { migrated: true, ledger: mergedLedger, turnHistory: cachedTurnHistory }
    }

    if (options.v2Only) {
      return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
    }

    await markLegacyMigrationDone()
    return { migrated: false, ledger: cachedLedger, turnHistory: cachedTurnHistory }
  }

  async function runOneTimeNonOwnerTurnSnapshotCleanup(): Promise<void> {
    if (nonOwnerTurnsCleaned) return
    const candidateIds = new Set<string>()
    for (const turn of cachedTurnHistory.turns) {
      if (turn.sessionId) candidateIds.add(turn.sessionId)
    }
    let hints: { automationSessionIds: string[]; nonOwnerPromptsBySession: Record<string, string[]> } | undefined
    if (candidateIds.size > 0 && cli.inspectNonOwnerSnapshotHints) {
      try {
        hints = await cli.inspectNonOwnerSnapshotHints([...candidateIds])
      } catch (err) {
        orca.log(`[turn-snapshot-cleanup] inspectNonOwnerSnapshotHints fallback: ${(err as Error).message}`)
      }
    }
    const autoSet = new Set((hints?.automationSessionIds ?? []).map((id) => normalizeBareSessionId(id).toLowerCase()))
    const nonOwnerPromptMap = new Map<string, string[]>()
    for (const [sid, list] of Object.entries(hints?.nonOwnerPromptsBySession ?? {})) {
      nonOwnerPromptMap.set(normalizeBareSessionId(sid).toLowerCase(), list)
    }

    const removed: HistoricalTurn[] = []
    const kept: HistoricalTurn[] = []
    for (const turn of cachedTurnHistory.turns) {
      const bare = normalizeBareSessionId(turn.sessionId).toLowerCase()
      const isAuto = autoSet.has(bare)
      const isNonOwnerText =
        isNonOwnerTurnPrompt(turn.prompt) ||
        isNonOwnerPersistedTurnText(turn.prompt) ||
        isNonOwnerPersistedTurnText(turn.title)
      const matchedHintPrompt = (nonOwnerPromptMap.get(bare) ?? []).some(
        (p) => p && turn.prompt && p.trim().startsWith(turn.prompt.trim().slice(0, 48))
      )
      if (isAuto || isNonOwnerText || matchedHintPrompt) {
        removed.push(turn)
      } else {
        kept.push(turn)
      }
    }

    if (removed.length > 0) {
      const nextTurns: TurnHistoryStoreV3 = { version: 3, turns: kept }
      const ok = await persistTurnHistoryV3Only(nextTurns)
      if (!ok) {
        orca.log('[turn-snapshot-cleanup] persist failed; will retry on next startup')
        return
      }
      cachedTurnHistory = nextTurns
    }
    nonOwnerTurnsCleaned = true
    await enqueuePersist(async () => {
      await guardedStorageSet(NON_OWNER_TURNS_CLEANED_KEY, true)
    })
    const removedTitles = removed.map((s) => `${s.id}("${s.title}")`).join(', ')
    orca.log(
      `[turn-snapshot-cleanup] startup cleanup removed ${removed.length} non-owner turn snapshot(s)` +
        (removedTitles ? `: ${removedTitles}` : '')
    )
  }

  async function ensureStartupMigrationReady(): Promise<void> {
    if (startupMigrationInFlight) {
      await startupMigrationInFlight
      return
    }
    const run = (async () => {
      await ensureStoreLoaded()
      if (!legacyDirMigrationDone && (Object.keys(cachedLedger.sessionIntents).length === 0 || migrationRetryPending)) {
        await tryOneTimeLegacyMigration([], Date.now(), { v2Only: true })
      }
      await runOneTimeNonOwnerTurnSnapshotCleanup()
    })()
    startupMigrationInFlight = run
    try {
      await run
    } finally {
      if (startupMigrationInFlight === run) {
        startupMigrationInFlight = null
      }
    }
  }

  function nextPollIntervalMs(): number {
    return computePollIntervalMs({
      panelVisible,
      consecutiveIdlePolls,
      hasActiveNeedsYou: getActiveNeedsYouItems().length > 0
    })
  }

  function scheduleNextPoll(): void {
    if (disposed || isTestAdapter) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => {
      pollTimer = null
      enqueueCoalescedRefresh({ track: 'fast' })
    }, nextPollIntervalMs())
  }

  async function refreshInternal(options?: ListSessionsOptions & { push?: boolean }): Promise<BoardSnapshot> {
    await ensureStoreLoaded()
    const push = options?.push !== false
    const nowStart = Date.now()
    const needSlowByInterval = lastSlowTrackAt === 0 || nowStart - lastSlowTrackAt >= SLOW_TRACK_INTERVAL_MS
    let effectiveTrack: 'fast' | 'slow' = options?.track === 'slow' || needSlowByInterval ? 'slow' : 'fast'
    let forceOrchestration = Boolean(options?.forceOrchestration)

    // Snapshot fencing token BEFORE starting any lock-free CLI subprocess.
    const startRev = stateRevision
    const fullSettings = await readSettings()

    let fetched: LiveSession[] = []
    let collectedFacts: CollectedWorldFacts | null = null
    let fetchedNeedsYou: NeedsYouItem[] = liveNeedsYouItems
    let fetchFailed = false
    const needsYouPromise = cli
      .listNeedsYouItems()
      .then((items) => items)
      .catch((err) => {
        orca.log(`listNeedsYouItems failed (keeping cached): ${(err as Error).message}`)
        return liveNeedsYouItems
      })
    try {
      const [sessionsRes, itemsRes] = await Promise.all([
        cli.listSessionsWithMeta({ track: effectiveTrack, forceOrchestration }),
        needsYouPromise
      ])
      fetched = sessionsRes.sessions
      collectedFacts = sessionsRes.facts
      fetchedNeedsYou = itemsRes
      lastError = null
    } catch (err) {
      fetchFailed = true
      lastError = (err as Error).message || t('worker.err.listSessions')
      orca.log(`listSessionsWithMeta(${effectiveTrack}) failed: ${lastError}`)
    }

    // Fencing check #1: if user mutated state while CLI was running, drop stale poll result!
    if (stateRevision !== startRev) {
      return latestSnapshot ?? buildSnapshot()
    }

    if (fetchFailed) {
      const nextFocused = await readFocusedContext()
      reconcileFocusedSession(nextFocused.workspace, nextFocused.workspaceId, nextFocused.terminals, 'poll')
      const snap = await buildSnapshot()
      latestSnapshot = snap
      const digest = snapshotSemanticDigest(snap)
      if (digest !== lastPublishedDigest) {
        lastPublishedDigest = digest
        if (push) postBoardChanged(snap)
      }
      return snap
    }

    // If fast track discovered a brand-new sessionId or a rawState transition (e.g. working -> done),
    // immediately upgrade to a slow pass so Bot topic titles & orchestration hierarchy stay 100% accurate.
    if (effectiveTrack === 'fast') {
      let hasNewSession = false
      let hasStateTransition = false
      let hasWorkingToDone = false
      for (const s of fetched) {
        if (!knownSessionIds.has(s.id)) hasNewSession = true
        const prevState = lastRawStateById.get(s.id)
        if (prevState && prevState !== s.rawState) {
          hasStateTransition = true
          if (prevState === 'working' && s.rawState === 'done') hasWorkingToDone = true
        }
      }
      if (hasNewSession || hasStateTransition) {
        try {
          const [upgraded, refreshedItems] = await Promise.all([
            cli.listSessionsWithMeta({ track: 'slow', forceOrchestration: hasWorkingToDone }),
            liveNeedsYouItems.length > 0 || fetchedNeedsYou.length > 0
              ? cli.listNeedsYouItems().catch(() => fetchedNeedsYou)
              : Promise.resolve(fetchedNeedsYou)
          ])
          if (stateRevision !== startRev) {
            return latestSnapshot ?? buildSnapshot()
          }
          fetched = upgraded.sessions
          collectedFacts = upgraded.facts
          fetchedNeedsYou = refreshedItems
          effectiveTrack = 'slow'
          lastSlowTrackAt = Date.now()
        } catch (err) {
          orca.log(`slow upgrade failed (using fast result): ${(err as Error).message}`)
        }
      }
    } else {
      lastSlowTrackAt = Date.now()
    }

    if (collectedFacts) collectedFacts = await applyRecoveryFacts(collectedFacts, Date.now())

    // Fencing check #2 before touching state.
    if (stateRevision !== startRev) {
      return latestSnapshot ?? buildSnapshot()
    }

    const now = Date.now()
    let didMigrate = false
    if (!legacyDirMigrationDone && (Object.keys(cachedLedger.sessionIntents).length === 0 || migrationRetryPending)) {
      const mig = await tryOneTimeLegacyMigration(fetched, now)
      if (stateRevision !== startRev) {
        return latestSnapshot ?? buildSnapshot()
      }
      cachedLedger = mig.ledger
      cachedTurnHistory = mig.turnHistory
      didMigrate = mig.migrated
    }

    await ensureTitleLedgerLoaded()
    adoptRequestTitles(fetched, now)
    fetched = applyHomeChatTitleOverrides(fetched, cachedTitleLedger)

    const prevNeedsYouSig = [...knownNeedsYouIds].sort().join('|')
    liveNeedsYouItems = fetchedNeedsYou
    const activeNeedsYou = getActiveNeedsYouItems(now)

    liveSessions = fetched
    lastCollectedFacts = collectedFacts
    const recoveryAction = collectedFacts ? planRecoveryNow(collectedFacts, fullSettings, now) : null

    const worldSnapshot = buildCurrentWorldSnapshot(now)
    const derived = deriveBoardState(worldSnapshot, cachedLedger, carryState, {
      now,
      turnHistory: cachedTurnHistory.turns,
      seedExistingOnBootstrap: fullSettings.seedExistingDoneOnFirstRun
    })
    carryState = derived.carryState
    latestBoardModel = derived.model
    if (derived.ledgerDirty) {
      cachedLedger = derived.ledger
    }
    if (derived.turnHistoryDirty) {
      cachedTurnHistory = { version: 3, turns: derived.turnHistory }
    }

    if (effectiveTrack === 'slow' && activeNeedsYou.length > 0 && cachedBots.length === 0 && cli.listBots) {
      await cli
        .listBots()
        .then((rows) => {
          if (Array.isArray(rows)) cachedBots = rows
        })
        .catch(() => undefined)
    }
    rememberSessionPriorContent(fetched)
    feedLiveSessionPromptsToIndex(fetched)

    const unreadDecisionIds = new Set(
      derived.model.decisions.filter((d) => d.attention === 'unread').map((d) => d.id)
    )
    const reviewNeedsYou = activeNeedsYou.filter((item) => unreadDecisionIds.has(item.id))
    const newlyArrivedItems = needsYouBaselineEstablished
      ? reviewNeedsYou.filter((item) => !knownNeedsYouIds.has(item.id))
      : []
    needsYouBaselineEstablished = true
    knownNeedsYouIds = new Set(reviewNeedsYou.map((item) => item.id))
    const nextNeedsYouSig = [...knownNeedsYouIds].sort().join('|')
    const needsYouChanged = prevNeedsYouSig !== nextNeedsYouSig

    const nextFocused = await readFocusedContext()
    reconcileFocusedSession(nextFocused.workspace, nextFocused.workspaceId, nextFocused.terminals, 'poll')
    knownSessionIds = new Set(fetched.map((s) => s.id))
    lastRawStateById = new Map(fetched.map((s) => [s.id, s.rawState]))
    refreshedAt = now

    const hasActiveWorking = derived.model.sessions.some((s) => isRunningLiveness(s.liveness))
    const hasActiveNeedsYou = reviewNeedsYou.length > 0
    const ledgerDirty = didMigrate || derived.ledgerDirty
    const turnsDirty = didMigrate || derived.turnHistoryDirty
    if (!ledgerDirty && !turnsDirty && !hasActiveWorking && !hasActiveNeedsYou && !needsYouChanged) {
      consecutiveIdlePolls += 1
    } else {
      consecutiveIdlePolls = 0
    }

    const sessionById = new Map(fetched.map((s) => [s.id, s]))
    const newlyInReviewLive = derived.newlyInReview
      .map((ent) => sessionById.get(ent.id))
      .filter((s): s is LiveSession => Boolean(s))

    if (fullSettings.notifyOnReviewReady && (newlyInReviewLive.length > 0 || newlyArrivedItems.length > 0)) {
      const visibleNew = newlyInReviewLive.filter(
        (s) => !isWorkspaceHidden(s.workspace, fullSettings.hiddenWorkspaces)
      )
      const visibleNewItems = newlyArrivedItems.filter(
        (item) => !isWorkspaceHidden(item.botName, fullSettings.hiddenWorkspaces)
      )
      if (visibleNewItems.length === 1 && visibleNew.length === 0) {
        const one = visibleNewItems[0]
        void orca.host
          .call('notifications.show', {
            title: t('worker.notify.decisionTitle', { num: one.number, title: one.title }),
            body: t('worker.notify.decisionBody', { bot: one.botName })
          })
          .catch(() => undefined)
      } else if (visibleNew.length === 1 && visibleNewItems.length === 0) {
        const one = visibleNew[0]
        void orca.host
          .call('notifications.show', {
            title: t('worker.notify.reviewTitle', { title: one.title }),
            body: t('worker.notify.reviewBody', { workspace: one.workspace })
          })
          .catch(() => undefined)
      } else if (visibleNew.length + visibleNewItems.length > 0) {
        const total = visibleNew.length + visibleNewItems.length
        const titles = [
          ...visibleNewItems.map((i) => `#${i.number} ${i.title}`),
          ...visibleNew.map((s) => s.title)
        ]
        void orca.host
          .call('notifications.show', {
            title: t('worker.notify.batchTitle', { total }),
            body: titles.slice(0, 3).join(getLocale() === 'zh' ? '、' : ', ')
          })
          .catch(() => undefined)
      }
    }

    if ((!isTestAdapter || autoTitleEnabledInTests) && fullSettings.autoTitleEnabled !== false) {
      await ensureTitleLedgerLoaded()
      const autoTitleCandidates = new Map<string, { session: LiveSession; turnFingerprint: string | null }>()
      const considerCandidate = (s: LiveSession): void => {
        if (s.isBackfilledBotChat) return
        const bare = bareSessionId(s.id)
        if (!bare) return
        const ledgerRec = cachedTitleLedger.records[bare]
        const activeTurn = carryState.activeTurns[s.id]
        const turnFingerprint = computeSessionTurnFingerprint(s, ledgerRec, activeTurn)
        const turnTitleDiverged = hasSessionTurnTitleDiverged(s, ledgerRec, activeTurn)
        const upgradeOpts = {
          isHomeChat: Boolean(s.isHomeChat),
          turnFingerprint,
          turnTitleDiverged
        }
        if (titleNeedsAiUpgrade(s.title, ledgerRec, upgradeOpts)) {
          autoTitleCandidates.set(s.id, { session: s, turnFingerprint })
        }
      }
      for (const s of newlyInReviewLive) {
        considerCandidate(s)
      }
      for (const ent of derived.model.sessions) {
        const live = sessionById.get(ent.id)
        if (!live) continue
        if (isRunningLiveness(ent.liveness) || ent.attention === 'unread' || ent.hasUnackedHardHealth) {
          considerCandidate(live)
        }
      }
      for (const { session, turnFingerprint } of autoTitleCandidates.values()) {
        enqueueAutoTitle(session, turnFingerprint)
      }
    }

    if (newlyInReviewLive.length > 0 && !isTestAdapter) {
      void ensureWorklogLoaded()
        .then(async () => {
          let wl = cachedWorklog
          let wlChanged = false
          for (const s of newlyInReviewLive) {
            if (!s.lastAssistantMessage?.trim()) continue
            const res = recordSessionToWorklog(wl, s, 'live', now)
            wl = res.store
            if (res.changed) wlChanged = true
          }
          if (wlChanged) {
            await persistWorklog(wl)
            orca.panels.post('worklog.changed', buildWorklogSnapshot(wl, Date.now(), 14))
          }
        })
        .catch((err) => {
          orca.log(`background worklog record error: ${(err as Error)?.message ?? String(err)}`)
        })
    }

    const projected = projectBoardSnapshotData(derived.model, {
      hiddenWorkspaces: fullSettings.hiddenWorkspaces,
      titleLedger: cachedTitleLedger.records,
      activeTurns: carryState.activeTurns,
      itemReplyRoutes: buildItemReplyRouteMap(activeNeedsYou),
      handoffs: cachedResume.handoffs,
      locale: fullSettings.language
    })
    trackBucketArrivals(projected.cards, now)

    const snapshot = await buildSnapshot({ projected, model: derived.model, fullSettings })
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    const viewChanged = digest !== lastPublishedDigest
    const shouldCheckCacheDigest = viewChanged || ledgerDirty || turnsDirty || !lastPersistedCacheDigest
    const cacheDigest = shouldCheckCacheDigest ? snapshotCachePersistDigest(snapshot) : lastPersistedCacheDigest
    const cacheChanged = shouldCheckCacheDigest && cacheDigest !== lastPersistedCacheDigest

    // ZERO-IDLE-WRITE INVARIANT:
    // Persist each Storage v3 key independently ONLY when its own slice changed.
    if (ledgerDirty || turnsDirty || cacheChanged) {
      lastPersistedCacheDigest = cacheDigest
      await persistV3AndViewCache({
        ledger: ledgerDirty ? cachedLedger : null,
        turnHistory: turnsDirty ? cachedTurnHistory : null,
        snapshotToCache: cacheChanged ? snapshot : null
      })
    }

    await updateStatusBar(snapshot.counts)
    if (viewChanged) {
      lastPublishedDigest = digest
      if (push) {
        postBoardChanged(snapshot)
        if (!isTestAdapter) {
          void buildCommandRoomView()
            .then((roomSnap) => orca.panels.post('room.changed', roomSnap))
            .catch(() => undefined)
        }
      }
    }

    if (panelVisible && cli.probeActiveChatTab && !isTestAdapter) {
      const probeMinInterval =
        viewChanged || ledgerDirty || turnsDirty
          ? ACTIVE_TAB_PROBE_MIN_INTERVAL_MS
          : ACTIVE_TAB_PROBE_IDLE_POLL_INTERVAL_MS
      void syncActiveChatFromHost({ force: false, push: true, minIntervalMs: probeMinInterval })
    }

    scheduleResumeCatalogWarmup()

    if (accountSwitchWait.size > 0) {
      void runAccountSwitchFallback(now).catch((err) => orca.log(`account switch fallback error: ${(err as Error).message}`))
    } else if (recoveryAction) {
      void runRecoveryAction(recoveryAction).catch((err) => orca.log(`auto-recovery error: ${(err as Error).message}`))
    }

    return snapshot
  }

  function enqueueCoalescedRefresh(opts?: ListSessionsOptions): void {
    if (disposed) return
    if (refreshInFlight) {
      refreshPendingOpts = {
        track: refreshPendingOpts?.track === 'slow' || opts?.track === 'slow' ? 'slow' : 'fast',
        forceOrchestration: Boolean(refreshPendingOpts?.forceOrchestration || opts?.forceOrchestration)
      }
      return
    }
    refreshInFlight = true
    void refreshInternal({ ...opts, push: true })
      .catch((err) => {
        const msg = (err as Error)?.message ?? String(err)
        lastError = msg
        orca.log(`refresh error: ${msg}`)
      })
      .finally(() => {
        refreshInFlight = false
        if (refreshPendingOpts && !disposed) {
          const next = refreshPendingOpts
          refreshPendingOpts = null
          enqueueCoalescedRefresh(next)
        } else {
          scheduleNextPoll()
        }
      })
  }

  function scheduleDebouncedRefresh(opts?: ListSessionsOptions): void {
    if (disposed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      enqueueCoalescedRefresh(opts)
    }, DEBOUNCE_MS)
  }

  function getCachedReplyDetail(sessionId: string, cacheHash: string): { text: string; prompt?: string } | undefined {
    if (!cacheHash) return undefined
    return replyDetailCache.get(`${sessionId}:${cacheHash}`)
  }

  function putCachedReplyDetail(sessionId: string, cacheHash: string, entry: { text: string; prompt?: string }): void {
    if (!cacheHash) return
    const key = `${sessionId}:${cacheHash}`
    if (replyDetailCache.has(key)) replyDetailCache.delete(key)
    replyDetailCache.set(key, entry)
    if (replyDetailCache.size > REPLY_DETAIL_CACHE_MAX) {
      const oldestKey = replyDetailCache.keys().next().value
      if (oldestKey) replyDetailCache.delete(oldestKey)
    }
  }

  function sessionFactForIntent(
    session: LiveSession
  ): Pick<
    RawSessionFact,
    'id' | 'reply' | 'replyHash' | 'normalizedReplyHash' | 'prompt' | 'updatedAt' | 'stateStartedAt' | 'interruption'
  > & {
    subtreeCompletedAt?: number | null
  } {
    const reply = (session.lastAssistantMessage || '').trim()
    const normalizedReplyHash = normalizeReplyHash(reply)
    const modelEntity = latestBoardModel?.sessionsById[session.id]
    const entityHardHealth =
      modelEntity && modelEntity.health.kind !== 'ok' && modelEntity.health.hard
        ? {
            kind: modelEntity.health.kind,
            sig: modelEntity.health.sig,
            hard: true,
            ...(modelEntity.health.detail !== undefined ? { detail: modelEntity.health.detail } : {}),
            ...(modelEntity.health.label !== undefined ? { label: modelEntity.health.label } : {})
          }
        : null
    const stateStartedAt =
      typeof session.stateStartedAt === 'number' && Number.isFinite(session.stateStartedAt)
        ? session.stateStartedAt
        : modelEntity?.stateStartedAt
    return {
      id: session.id,
      reply,
      normalizedReplyHash,
      prompt: session.prompt,
      updatedAt: session.updatedAt,
      ...(stateStartedAt !== undefined ? { stateStartedAt } : {}),
      ...(modelEntity?.subtreeCompletedAt ? { subtreeCompletedAt: modelEntity.subtreeCompletedAt } : {}),
      interruption:
        entityHardHealth ?? buildRawInterruption(session.interruption, session.updatedAt, normalizedReplyHash)
    }
  }

  type HandoffOriginBaseline = Pick<
    ResumeHandoffInfo,
    | 'originUpdatedAt'
    | 'originReplyHash'
    | 'originRawReplyHash'
    | 'originInterruptionSig'
    | 'originTurnFingerprint'
  >

  function buildHandoffOriginBaseline(session: LiveSession): HandoffOriginBaseline {
    const fact = sessionFactForIntent(session)
    const modelEntity = latestBoardModel?.sessionsById[session.id]
    const reply = (fact.reply || '').trim()
    const originReplyHash = modelEntity?.normalizedReplyHash || fact.normalizedReplyHash || ''
    const originRawReplyHash =
      modelEntity?.replyHash || (isSilentReply(reply) ? '' : hashText(reply))
    const originInterruptionSig = fact.interruption?.sig || ''
    const originTurnFingerprint = (modelEntity?.turnFingerprint || '').trim()
    return {
      ...(fact.updatedAt > 0 ? { originUpdatedAt: fact.updatedAt } : {}),
      ...(originReplyHash ? { originReplyHash } : {}),
      ...(originRawReplyHash ? { originRawReplyHash } : {}),
      ...(originInterruptionSig ? { originInterruptionSig } : {}),
      ...(originTurnFingerprint ? { originTurnFingerprint } : {})
    }
  }

  /**
   * In-process read-only SQLite probe for active unsettled `background-task` records (~2-5ms, zero subprocess).
   * Patches `liveSessions` and `lastCollectedFacts` in place when fresh background tasks are detected
   * so `card.complete` / `card.markRead` / `verifyZeroWorkingSnapshotIfStale` never drop running tasks into Done.
   */
  async function probeLiveBackgroundTasksForSessionIds(sessionIds: readonly string[]): Promise<boolean> {
    if (!cli.readBackgroundTasksForSessions || sessionIds.length === 0) return false
    try {
      const res = await cli.readBackgroundTasksForSessions(sessionIds)
      if (!res.ok || res.entries.size === 0) return false
      let detectedActive = false
      let mutated = false
      const liveByBare = new Map<string, number>()
      liveSessions.forEach((s, idx) => {
        const bare = bareSessionId(s.id)
        if (bare) liveByBare.set(bare, idx)
      })
      const bgTasksSig = (
        tasks?: ReadonlyArray<{ label: string; startedAt?: number; kind?: string }>
      ): string => (tasks && tasks.length > 0 ? tasks.map((x) => `${x.label}|${x.startedAt ?? 0}|${x.kind ?? ''}`).join('\n') : '')
      for (const [bare, summary] of res.entries.entries()) {
        if (summary.activeBgTaskCount > 0) detectedActive = true
        const nextTasks = summary.activeBgTaskCount > 0 ? (summary.activeBgTasks ?? []) : []
        const nextLabels = summary.activeBgTaskCount > 0 ? summary.activeBgTaskLabels : []
        const nextSig = bgTasksSig(nextTasks)
        const idx = liveByBare.get(bare)
        if (idx !== undefined) {
          const prev = liveSessions[idx]
          const prevCount = prev.activeBgTaskCount ?? 0
          const prevLabelsSig = prev.activeBgTaskLabels?.join('\n') ?? ''
          const prevTasksSig = bgTasksSig(prev.activeBgTasks)
          if (
            prevCount !== summary.activeBgTaskCount ||
            prevLabelsSig !== nextLabels.join('\n') ||
            prevTasksSig !== nextSig
          ) {
            mutated = true
            const {
              activeBgTaskCount: _oldCnt,
              activeBgTaskLabels: _oldLbls,
              activeBgTasks: _oldTasks,
              ...restPrev
            } = prev
            liveSessions[idx] = {
              ...restPrev,
              ...(summary.activeBgTaskCount > 0
                ? {
                    activeBgTaskCount: summary.activeBgTaskCount,
                    ...(nextLabels.length > 0 ? { activeBgTaskLabels: [...nextLabels] } : {}),
                    ...(nextTasks.length > 0 ? { activeBgTasks: nextTasks.map((x) => ({ ...x })) } : {})
                  }
                : {})
            }
          }
        }
        if (lastCollectedFacts) {
          for (const raw of lastCollectedFacts.rawSessions) {
            if (bareSessionId(raw.id) === bare || bareSessionId(raw.rawId) === bare) {
              const rawLabelsSig = raw.activeBgTaskLabels.join('\n')
              const rawTasksSig = bgTasksSig(raw.activeBgTasks)
              if (
                raw.activeBgTaskCount !== summary.activeBgTaskCount ||
                rawLabelsSig !== nextLabels.join('\n') ||
                rawTasksSig !== nextSig
              ) {
                mutated = true
                raw.activeBgTaskCount = summary.activeBgTaskCount
                raw.activeBgTaskLabels = [...nextLabels]
                raw.activeBgTasks = nextTasks.length > 0 ? nextTasks.map((x) => ({ ...x })) : undefined
              }
            }
          }
        }
      }
      if (mutated) {
        const now = Date.now()
        const derived = deriveBoardState(buildCurrentWorldSnapshot(now), cachedLedger, carryState, {
          now,
          turnHistory: cachedTurnHistory.turns
        })
        carryState = derived.carryState
        latestBoardModel = derived.model
      }
      return detectedActive
    } catch {
      return false
    }
  }

  /**
   * In-process read-only SQLite probe for live `worker_dock_facts` + cross-Bot `worker_dock_delegations` (~1-3ms).
   * Patches `lastCollectedFacts` and `liveSessions` in place so `card.complete` / `card.markRead` /
   * `verifyZeroWorkingSnapshotIfStale` never drop a session with running direct or cross-Bot delegated
   * child workers into Done / Worklog completed / Todo done (Item #405).
   */
  async function probeLiveActiveDockSubtasksForSessionIds(sessionIds: readonly string[]): Promise<boolean> {
    if (!cli.readActiveDockSubtasksForSessions || sessionIds.length === 0) return false
    try {
      const res = await cli.readActiveDockSubtasksForSessions(sessionIds)
      if (!res.ok) return false
      const activeWorkers = Array.isArray(res.activeDockWorkers) ? res.activeDockWorkers : []
      const delegations = Array.isArray(res.dockDelegations) ? res.dockDelegations : []
      const botItems = Array.isArray(res.botItemChatStates) ? res.botItemChatStates : []
      const botItemsClosedMap = res.botItemClosedAtByChatId ?? {}
      if (activeWorkers.length === 0 && delegations.length === 0 && botItems.length === 0) return false

      const terminalStates = new Set([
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
      const nowMs = Date.now()
      const factByBareForEval = new Map<string, CollectedSessionFact>()
      if (lastCollectedFacts) {
        for (const raw of lastCollectedFacts.rawSessions) {
          const b = bareSessionId(raw.id) || bareSessionId(raw.rawId)
          if (b) factByBareForEval.set(b, raw)
        }
      }
      const liveByBareForEval = new Map<string, EnrichedLiveSession>()
      for (const s of liveSessions) {
        const b = bareSessionId(s.id)
        if (b) liveByBareForEval.set(b, s)
      }
      const evalDockChildSession = (childSid: string, activeParentSids: ReadonlySet<string>) => {
        if (!childSid) return null
        const raw = factByBareForEval.get(childSid)
        if (raw) {
          return {
            rawState: raw.rawState,
            activeBgTaskCount: raw.activeBgTaskCount,
            activeWorkingItemCount: raw.activeWorkingItemCount ?? 0,
            hasActiveDescendants: raw.ownActiveChildCount > 0 || activeParentSids.has(childSid)
          }
        }
        const live = liveByBareForEval.get(childSid)
        if (live) {
          return {
            rawState: live.rawState,
            activeBgTaskCount: live.activeBgTaskCount ?? 0,
            hasActiveDescendants: (live.activeChildCount ?? 0) > 0 || activeParentSids.has(childSid)
          }
        }
        return null
      }
      const activeDockParentSids = new Set<string>()
      for (let pass = 0; pass < 3; pass += 1) {
        let addedAny = false
        for (const w of activeWorkers) {
          const src = bareSessionId(w.sourceSessionId)
          const did = (w.dispatchId || '').trim()
          const st = (w.state || '').trim().toLowerCase()
          if (!src || !did || !st || terminalStates.has(st) || activeDockParentSids.has(src)) continue
          const child = bareSessionId(w.childSessionId || '')
          const wCreatedAt = w.dispatchedAt && w.dispatchedAt > 0 ? w.dispatchedAt : w.changedAt > 0 ? w.changedAt : null
          if (
            isWorkerDispatchEffectivelyActive({
              dockState: st,
              childSession: child ? evalDockChildSession(child, activeDockParentSids) : null,
              dispatchedAt: wCreatedAt,
              now: nowMs
            })
          ) {
            activeDockParentSids.add(src)
            addedAny = true
          }
        }
        if (!addedAny) break
      }

      const directDispatchesBySource = new Map<string, Set<string>>()
      const directDockWorkersBySource = new Map<string, RawActiveDockWorkerFact[]>()
      const activeDockDispatchIds = new Set<string>()
      for (const w of activeWorkers) {
        const src = bareSessionId(w.sourceSessionId)
        const did = (w.dispatchId || '').trim()
        const st = (w.state || '').trim().toLowerCase()
        if (!src || !did || !st || terminalStates.has(st)) continue
        const child = bareSessionId(w.childSessionId || '')
        const wCreatedAt = w.dispatchedAt && w.dispatchedAt > 0 ? w.dispatchedAt : w.changedAt > 0 ? w.changedAt : null
        if (
          !isWorkerDispatchEffectivelyActive({
            dockState: st,
            childSession: child ? evalDockChildSession(child, activeDockParentSids) : null,
            dispatchedAt: wCreatedAt,
            now: nowMs
          })
        ) {
          continue
        }
        activeDockDispatchIds.add(did)
        let set = directDispatchesBySource.get(src)
        if (!set) {
          set = new Set<string>()
          directDispatchesBySource.set(src, set)
        }
        if (!set.has(did)) {
          set.add(did)
          let list = directDockWorkersBySource.get(src)
          if (!list) {
            list = []
            directDockWorkersBySource.set(src, list)
          }
          list.push(w)
        }
      }

      const liveByBare = new Map<string, number>()
      liveSessions.forEach((s, idx) => {
        const bare = bareSessionId(s.id)
        if (bare) liveByBare.set(bare, idx)
      })
      const queriedBareSet = new Set(sessionIds.map((id) => bareSessionId(id)).filter(Boolean))

      let mutated = false

      // 1. Merge fresh active worker orchestration edges, cross-Bot handoff edges, and direct child counts into `lastCollectedFacts`.
      if (lastCollectedFacts) {
        const factByBare = new Map<string, (typeof lastCollectedFacts.rawSessions)[number]>()
        for (const raw of lastCollectedFacts.rawSessions) {
          const b = bareSessionId(raw.id) || bareSessionId(raw.rawId)
          if (b) factByBare.set(b, raw)
        }
        for (const w of activeWorkers) {
          const src = bareSessionId(w.sourceSessionId)
          const did = (w.dispatchId || '').trim()
          const st = (w.state || '').trim().toLowerCase()
          if (!src || !did || !st || terminalStates.has(st) || !activeDockDispatchIds.has(did)) continue
          const child = bareSessionId(w.childSessionId || '')
          if (child && child !== src) {
            const wCreatedAt =
              w.dispatchedAt && w.dispatchedAt > 0
                ? w.dispatchedAt
                : w.changedAt > 0
                  ? w.changedAt
                  : null
            const existing = lastCollectedFacts.orchestrationEdges.find(
              (e) =>
                bareSessionId(e.parentSessionId) === src &&
                bareSessionId(e.childSessionId) === child &&
                e.active
            )
            if (!existing) {
              lastCollectedFacts.orchestrationEdges.push({
                id: `orch:dock:${did}`,
                parentSessionId: src,
                childSessionId: child,
                runId: null,
                dispatchId: did,
                ...(w.forMessageId ? { forMessageId: w.forMessageId } : {}),
                active: true,
                createdAt: wCreatedAt
              })
              mutated = true
            } else {
              if (!existing.forMessageId && w.forMessageId) {
                existing.forMessageId = w.forMessageId
                mutated = true
              }
              if (
                w.dispatchedAt &&
                w.dispatchedAt > 0 &&
                (!existing.createdAt || w.dispatchedAt < existing.createdAt)
              ) {
                existing.createdAt = w.dispatchedAt
                mutated = true
              }
            }
          }
        }
        for (const d of delegations) {
          const src = bareSessionId(d.source)
          const tgt = bareSessionId(d.target)
          if (!src || !tgt || src === tgt) continue
          const lastAt = typeof d.lastAt === 'number' && Number.isFinite(d.lastAt) ? d.lastAt : 0
          const eid = (d.messageId || '').trim() || `dock:${src}->${tgt}:${lastAt}`
          const endedAt = typeof d.endedAt === 'number' && Number.isFinite(d.endedAt) && d.endedAt > 0 ? d.endedAt : null
          const repliedAt =
            typeof d.repliedAt === 'number' && Number.isFinite(d.repliedAt) && d.repliedAt > 0 ? d.repliedAt : null
          const threadLastAt =
            typeof d.threadLastAt === 'number' && Number.isFinite(d.threadLastAt) && d.threadLastAt > 0
              ? d.threadLastAt
              : null
          const createdAt =
            typeof d.createdAt === 'number' && Number.isFinite(d.createdAt) && d.createdAt > 0
              ? d.createdAt
              : lastAt > 0
                ? lastAt
                : null
          const nextEdge = {
            id: eid,
            sourceSessionId: src,
            targetSessionId: tgt,
            purpose: (d.purpose || d.msgType || '').trim() || null,
            rootKey: (d.rootKey || '').trim() || null,
            depth: typeof d.depth === 'number' && Number.isFinite(d.depth) ? d.depth : null,
            answersRequest: (d.answersRequest || '').trim() || null,
            hasReply: Boolean(d.hasReply),
            repliedAt,
            endedAt,
            ...(threadLastAt != null ? { threadLastAt } : {}),
            createdAt,
            lastAt
          }
          const existingIdx = lastCollectedFacts.crossBotEdges.findIndex((e) => e.id === eid)
          if (existingIdx === -1) {
            lastCollectedFacts.crossBotEdges.push(nextEdge)
            mutated = true
          } else {
            const prev = lastCollectedFacts.crossBotEdges[existingIdx]
            if (
              prev.endedAt !== nextEdge.endedAt ||
              prev.hasReply !== nextEdge.hasReply ||
              prev.repliedAt !== nextEdge.repliedAt ||
              prev.threadLastAt !== nextEdge.threadLastAt
            ) {
              lastCollectedFacts.crossBotEdges[existingIdx] = nextEdge
              mutated = true
            }
          }
        }
        for (const [src, dispatches] of directDispatchesBySource.entries()) {
          const raw = factByBare.get(src)
          if (raw && raw.ownActiveChildCount < dispatches.size) {
            raw.ownActiveChildCount = dispatches.size
            mutated = true
          }
        }
        if (botItems.length > 0 || Object.keys(botItemsClosedMap).length > 0) {
          const workingCountByBare = new Map<string, number>()
          for (const item of botItems) {
            const cid = bareSessionId(item.chatId)
            if (!cid) continue
            if ((item.status || '').trim().toLowerCase() === 'working') {
              workingCountByBare.set(cid, (workingCountByBare.get(cid) ?? 0) + 1)
            }
          }
          for (const [bare, raw] of factByBare.entries()) {
            const nextWorking = workingCountByBare.get(bare) ?? 0
            if ((raw.activeWorkingItemCount ?? 0) !== nextWorking) {
              raw.activeWorkingItemCount = nextWorking > 0 ? nextWorking : undefined
              mutated = true
            }
            const closedAt = botItemsClosedMap[bare]
            if (closedAt && closedAt > 0 && (raw.latestClosedItemAt ?? 0) < closedAt) {
              raw.latestClosedItemAt = closedAt
              mutated = true
            }
          }
        }
        // Propagate ONLY matching (forMessageId-matched or post-handoff) active dock workers from off-window
        // delegated targets back to in-window parents so pre-existing workers on a multiplexed Home Chat never leak.
        const FAST_OFF_WINDOW_SKEW_MS = 2_000
        const offWindowEdgesByTarget = new Map<string, (typeof lastCollectedFacts.crossBotEdges)[number][]>()
        for (const edge of lastCollectedFacts.crossBotEdges) {
          if (!isCrossBotEdgeOpenForPropagation(edge)) continue
          if (factByBare.has(edge.targetSessionId)) continue
          let list = offWindowEdgesByTarget.get(edge.targetSessionId)
          if (!list) {
            list = []
            offWindowEdgesByTarget.set(edge.targetSessionId, list)
          }
          list.push(edge)
        }
        for (const [ownerSid, workerList] of directDockWorkersBySource.entries()) {
          if (factByBare.has(ownerSid)) continue
          const queue: Array<{ sid: string; workers: RawActiveDockWorkerFact[] }> = [
            { sid: ownerSid, workers: workerList }
          ]
          const visitedEdges = new Set<string>()
          while (queue.length > 0) {
            const { sid: cur, workers: curWorkers } = queue.shift()!
            for (const edge of offWindowEdgesByTarget.get(cur) ?? []) {
              const edgeKey = `${edge.sourceSessionId}->${edge.targetSessionId}:${edge.id}`
              if (visitedEdges.has(edgeKey)) continue
              visitedEdges.add(edgeKey)
              const edgeCreatedAt = edge.createdAt ?? edge.lastAt ?? 0
              const eligible = curWorkers.filter((w) => {
                if (w.forMessageId) return w.forMessageId === edge.id
                const wCreatedAt = w.dispatchedAt && w.dispatchedAt > 0 ? w.dispatchedAt : w.changedAt
                if (edgeCreatedAt > 0 && wCreatedAt > 0 && wCreatedAt < edgeCreatedAt - FAST_OFF_WINDOW_SKEW_MS) {
                  return false
                }
                return true
              })
              if (eligible.length === 0) continue
              const parentRaw = factByBare.get(edge.sourceSessionId)
              if (parentRaw) {
                if (parentRaw.ownActiveChildCount < eligible.length) {
                  parentRaw.ownActiveChildCount = eligible.length
                  mutated = true
                }
              } else {
                queue.push({ sid: edge.sourceSessionId, workers: eligible })
              }
            }
          }
        }
      }

      // 2. Keep `liveSessions` direct active child counts synchronized alongside `lastCollectedFacts`.
      const delegatedActiveCountBySource = new Map<string, Set<string>>()
      if (directDockWorkersBySource.size > 0 && delegations.length > 0) {
        const FALLBACK_TIME_SKEW_MS = 2_000
        const handoffEdgesByTarget = new Map<string, Array<{ source: string; id: string; createdAt: number }>>()
        for (const d of delegations) {
          const src = bareSessionId(d.source)
          const tgt = bareSessionId(d.target)
          if (!src || !tgt || src === tgt) continue
          const purpose = (d.purpose || d.msgType || '').trim().toLowerCase()
          const endedAt = typeof d.endedAt === 'number' && Number.isFinite(d.endedAt) && d.endedAt > 0 ? d.endedAt : null
          const repliedAt =
            typeof d.repliedAt === 'number' && Number.isFinite(d.repliedAt) && d.repliedAt > 0 ? d.repliedAt : null
          if (
            purpose &&
            !isCrossBotEdgeOpenForPropagation({
              purpose,
              endedAt,
              hasReply: Boolean(d.hasReply),
              repliedAt
            })
          ) {
            continue
          }
          if (!purpose && endedAt != null) continue
          const tgtIdx = liveByBare.get(tgt)
          if (lastCollectedFacts && tgtIdx !== undefined) {
            // In-window targets are adjudicated by the domain DAG with full reuse guards.
            continue
          }
          if (tgtIdx !== undefined) {
            const tgtSess = liveSessions[tgtIdx]
            const replyTs =
              typeof d.repliedAt === 'number' && Number.isFinite(d.repliedAt) && d.repliedAt > 0 ? d.repliedAt : 0
            if (d.hasReply && tgtSess.isHomeChat && replyTs > 0 && (tgtSess.stateStartedAt ?? tgtSess.updatedAt) > replyTs) {
              continue
            }
          }
          const createdAt =
            typeof d.createdAt === 'number' && Number.isFinite(d.createdAt) && d.createdAt > 0
              ? d.createdAt
              : typeof d.lastAt === 'number' && Number.isFinite(d.lastAt)
                ? d.lastAt
                : 0
          const mid = (d.messageId || '').trim() || `${src}->${tgt}:${createdAt}`
          let list = handoffEdgesByTarget.get(tgt)
          if (!list) {
            list = []
            handoffEdgesByTarget.set(tgt, list)
          }
          list.push({ source: src, id: mid, createdAt })
        }
        for (const [ownerSid, workerList] of directDockWorkersBySource.entries()) {
          const queue: Array<{ sid: string; workers: RawActiveDockWorkerFact[] }> = [
            { sid: ownerSid, workers: workerList }
          ]
          const visitedEdges = new Set<string>()
          while (queue.length > 0) {
            const { sid: cur, workers: curWorkers } = queue.shift()!
            for (const edge of handoffEdgesByTarget.get(cur) ?? []) {
              const edgeKey = `${edge.source}->${cur}:${edge.id}`
              if (visitedEdges.has(edgeKey)) continue
              visitedEdges.add(edgeKey)
              const eligible = curWorkers.filter((w) => {
                if (w.forMessageId) return w.forMessageId === edge.id
                const wCreatedAt = w.dispatchedAt && w.dispatchedAt > 0 ? w.dispatchedAt : w.changedAt
                if (edge.createdAt > 0 && wCreatedAt > 0 && wCreatedAt < edge.createdAt - FALLBACK_TIME_SKEW_MS) {
                  return false
                }
                return true
              })
              if (eligible.length === 0) continue
              let set = delegatedActiveCountBySource.get(edge.source)
              if (!set) {
                set = new Set<string>()
                delegatedActiveCountBySource.set(edge.source, set)
              }
              for (const w of eligible) set.add(w.dispatchId)
              queue.push({ sid: edge.source, workers: eligible })
            }
          }
        }
      }

      for (const [bare, idx] of liveByBare.entries()) {
        const directCount = directDispatchesBySource.get(bare)?.size ?? 0
        const delegatedCount = delegatedActiveCountBySource.get(bare)?.size ?? 0
        const minCount = Math.max(directCount, delegatedCount)
        if (minCount > 0) {
          const prev = liveSessions[idx]
          const prevCount = prev.activeChildCount ?? 0
          if (prevCount < minCount) {
            liveSessions[idx] = {
              ...prev,
              activeChildCount: minCount
            }
            mutated = true
          }
        }
      }

      if (mutated) {
        const now = Date.now()
        const derived = deriveBoardState(buildCurrentWorldSnapshot(now), cachedLedger, carryState, {
          now,
          turnHistory: cachedTurnHistory.turns
        })
        carryState = derived.carryState
        latestBoardModel = derived.model
      }

      let detectedActive = false
      for (const sid of sessionIds) {
        const bare = bareSessionId(sid)
        const entity =
          latestBoardModel?.sessionsById[sid] ??
          (bare ? latestBoardModel?.sessionsById[bare] : undefined)
        if (entity && isRunningLiveness(entity.liveness)) {
          detectedActive = true
          break
        }
        if (
          queriedBareSet.has(bare) &&
          ((directDispatchesBySource.get(bare)?.size ?? 0) > 0 ||
            (delegatedActiveCountBySource.get(bare)?.size ?? 0) > 0)
        ) {
          detectedActive = true
          break
        }
      }
      return detectedActive
    } catch {
      return false
    }
  }

  async function probeLiveRuntimeForSessionIds(sessionIds: readonly string[]): Promise<boolean> {
    const [bgActive, dockActive] = await Promise.all([
      probeLiveBackgroundTasksForSessionIds(sessionIds),
      probeLiveActiveDockSubtasksForSessionIds(sessionIds)
    ])
    return bgActive || dockActive
  }

  /**
   * When a review-consuming action (`card.complete`, `card.snooze`, `board.clearNonBlocking`) drops
   * `counts.review` to 0 and cached `counts.working` is also 0, verify live running state against Orca:
   * 1. Always run the ~2-5ms in-process SQLite `background-task` probe (even within 1200ms cache window)
   *    so freshly launched or still-running background commands are never missed (Item #398 Root Cause 4).
   * 2. If still 0 in live runtime and cache is stale or partial, run a bounded live fast refresh (<= 1.5s).
   */
  async function verifyZeroWorkingSnapshotIfStale(snapshot: BoardSnapshot): Promise<BoardSnapshot> {
    if (disposed || snapshot.counts.review !== 0 || snapshot.counts.workingTotal !== 0) {
      return snapshot
    }
    const candidateIds = liveSessions
      .filter((s) => s.kind === 'chat' && !s.isBackfilledBotChat)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 40)
      .map((s) => s.id)
    if (candidateIds.length > 0) {
      const foundActive = await probeLiveRuntimeForSessionIds(candidateIds)
      if (foundActive) {
        const verified = await commitUserMutation(cachedLedger)
        if (verified.counts.workingTotal > 0 || verified.counts.review > 0) {
          return verified
        }
      }
    }
    const isLastPartial = lastCollectedFacts ? lastCollectedFacts.partialSnapshot : true
    if (isTestAdapter || (!isLastPartial && Date.now() - refreshedAt <= 400)) {
      return snapshot
    }
    const FRESH_VERIFY_TIMEOUT_MS = 1500
    try {
      const fresh = await Promise.race<BoardSnapshot | null>([
        refreshInternal({ track: 'fast', push: true }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), FRESH_VERIFY_TIMEOUT_MS))
      ])
      return fresh ? toPanelWireSnapshot(fresh) : snapshot
    } catch {
      return snapshot
    }
  }

  /** Optimistically marks an existing session or injects a newly launched session into `working` with 20s grace. */
  function markOptimisticWorkingSession(params: {
    sessionId: string
    agent: string
    workspace: string
    worktreeId: string
    repo: string
    title: string
    prompt?: string
    now: number
    isBotChat?: boolean
    botName?: string
  }): void {
    const targetBare = bareSessionId(params.sessionId)
    const matched = liveSessions.find((s) => s.id === params.sessionId || (targetBare && bareSessionId(s.id) === targetBare))
    if (matched) {
      pendingReplyAtById.set(matched.id, {
        at: params.now,
        baseReplyHash: normalizeReplyHash(matched.lastAssistantMessage),
        baseUpdatedAt: matched.updatedAt || 0
      })
      liveSessions = liveSessions.map((s) =>
        s.id === matched.id
          ? {
              ...s,
              rawState: 'working',
              updatedAt: params.now,
              stateStartedAt: params.now,
              interruption: undefined,
              userCancelled: undefined,
              ...(params.prompt ? { prompt: params.prompt } : {})
            }
          : s
      )
    } else {
      pendingReplyAtById.set(params.sessionId, {
        at: params.now,
        baseReplyHash: '',
        baseUpdatedAt: 0
      })
      liveSessions = [
        ...liveSessions,
        {
          id: params.sessionId,
          kind: 'chat',
          agent: params.agent || 'antigravity',
          rawState: 'working',
          worktreeId: params.worktreeId,
          workspace: params.workspace,
          repo: params.repo,
          paneKey: '',
          ...(params.isBotChat ? { isBotChat: true } : {}),
          ...(params.botName ? { botName: params.botName } : {}),
          title: params.title,
          ...(params.prompt ? { prompt: params.prompt } : {}),
          lastAssistantMessage: '',
          updatedAt: params.now,
          stateStartedAt: params.now
        }
      ]
    }
    const patchedFact = patchCollectedSessionFact(matched?.id ?? params.sessionId, (raw) => {
      const trimmedPrompt = (params.prompt || '').trim()
      return {
        ...raw,
        rawState: 'working',
        updatedAt: params.now,
        stateStartedAt: params.now,
        interruption: null,
        userCancelled: false,
        turnCompleted: false,
        ...(params.prompt ? { prompt: params.prompt } : {}),
        ...(trimmedPrompt && !isNonOwnerTurnPrompt(trimmedPrompt) ? { hadHumanInteraction: true } : {})
      }
    })
    if (!patchedFact && lastCollectedFacts) {
      const trimmedPrompt = (params.prompt || '').trim()
      const isBotChat = Boolean(matched?.isBotChat ?? params.isBotChat)
      const isHomeChat = Boolean(matched?.isHomeChat)
      const botName = matched?.botName ?? params.botName
      const rawId = matched?.id ?? params.sessionId
      const factId = bareSessionId(rawId) || rawId
      const optimisticFact: CollectedSessionFact = {
        id: factId,
        rawId,
        kind: matched?.kind ?? 'chat',
        agent: matched?.agent || params.agent || 'antigravity',
        worktreeId: matched?.worktreeId ?? params.worktreeId,
        workspace: matched?.workspace ?? params.workspace,
        repo: matched?.repo ?? params.repo,
        paneKey: matched?.paneKey ?? '',
        title: matched?.title || params.title,
        ...(botName ? { botName } : {}),
        activeBgTaskCount: matched?.activeBgTaskCount ?? 0,
        activeBgTaskLabels: matched?.activeBgTaskLabels ? [...matched.activeBgTaskLabels] : [],
        ...(matched?.activeBgTasks && matched.activeBgTasks.length > 0
          ? { activeBgTasks: matched.activeBgTasks.map((x) => ({ ...x })) }
          : {}),
        ownActiveChildCount: matched?.activeChildCount ?? 0,
        isTidyUp: false,
        isHomeChat,
        isBotChat,
        isBackfilledBotChat: Boolean(matched?.isBackfilledBotChat),
        isSupervisedWorker: Boolean(matched?.isSupervisedWorker),
        isDispatchedWorkerPrompt: Boolean(matched?.isDispatchedWorkerPrompt),
        hadHumanInteraction: Boolean(trimmedPrompt && !isNonOwnerTurnPrompt(trimmedPrompt)),
        rawState: 'working',
        stateStartedAt: params.now,
        updatedAt: params.now,
        prompt: params.prompt ?? matched?.prompt ?? '',
        reply: matched?.lastAssistantMessage ?? '',
        replyHash: '',
        normalizedReplyHash: normalizeReplyHash(matched?.lastAssistantMessage),
        turnFingerprint: '',
        turnCompleted: false,
        interruption: null,
        userCancelled: false,
        origin: isBotChat ? (isHomeChat ? 'bot_home' : 'bot_topic') : 'human'
      }
      lastCollectedFacts = {
        ...lastCollectedFacts,
        rawSessions: [...lastCollectedFacts.rawSessions, optimisticFact]
      }
    }
    consecutiveIdlePolls = 0
  }

  // --- Panel RPC handlers ---

  orca.panels.handle('board.get', async (input) => {
    panelVisible = true
    // Explicit forced refresh (e.g. user clicked manual Refresh icon or test explicitly requests refresh: true).
    if (input?.refresh) {
      return toPanelWireSnapshot(
        await refreshInternal({
          track: input.track ?? 'slow',
          forceOrchestration: true,
          push: false
        })
      )
    }

    // Hot memory hit: sub-millisecond return + non-blocking async SWR!
    if (latestSnapshot) {
      if (!isTestAdapter) {
        enqueueCoalescedRefresh({ track: 'fast' })
      }
      return toPanelWireSnapshot(latestSnapshot)
    }

    // Cold worker boot: check persisted view cache first (~0.5 ms) before falling back to live CLI fetch.
    const cachedView = (await orca.storage.get(VIEW_CACHE_KEY)) as BoardSnapshot | null
    if (cachedView && Array.isArray(cachedView.cards)) {
      // Never hydrate stale `focusedSessionId` or legacy v2 `isTurnSnapshot` cards onto cold boot.
      const hydrated = sanitizeHydratedViewCache(cachedView)
      latestSnapshot = hydrated
      if (!isTestAdapter) {
        enqueueCoalescedRefresh({ track: 'slow' })
      }
      return toPanelWireSnapshot(hydrated)
    }

    return toPanelWireSnapshot(
      await refreshInternal({ track: 'slow', forceOrchestration: true, push: false })
    )
  })

  orca.panels.handle('board.search', async (input): Promise<BoardSearchResult> => {
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    let snap = latestSnapshot
    if (!snap) {
      const cachedView = (await orca.storage.get(VIEW_CACHE_KEY)) as BoardSnapshot | null
      if (cachedView && Array.isArray(cachedView.cards)) {
        snap = sanitizeHydratedViewCache(cachedView)
      } else {
        snap = await buildSnapshot()
      }
    }
    if (!query) {
      return {
        query: '',
        revision: snap.revision,
        hits: [],
        utteranceIndexReady: utteranceIndex.ready
      }
    }
    await syncUtteranceIndex({ force: !utteranceIndex.ready })
    const locale = getLocale()
    const hits = searchBoardCards(snap.cards, snap.archivedCards ?? [], utteranceIndex, query, {
      workspaceFilter: input?.workspace,
      includeArchived: input?.includeArchived !== false,
      resolveDisplayTitle: (card) => {
        const clean = card.title
          .replace(
            /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/,
            ''
          )
          .replace(/^\d{4}\s*[|｜]\s*/, '')
          .trim()
        return localizeSentinelText(clean || card.title, locale) || t('common.untitledChat', undefined, locale)
      }
    })
    return {
      query,
      revision: snap.revision,
      hits,
      utteranceIndexReady: utteranceIndex.ready
    }
  })

  orca.panels.handle('board.queryDone', async (input): Promise<BoardQueryDoneResult> => {
    let snap = latestSnapshot
    if (!snap) {
      await ensureStoreLoaded()
      if (refreshedAt === 0 && liveSessions.length === 0 && liveNeedsYouItems.length === 0) {
        const cachedView = (await orca.storage.get(VIEW_CACHE_KEY)) as BoardSnapshot | null
        if (cachedView && Array.isArray(cachedView.cards)) {
          snap = sanitizeHydratedViewCache(cachedView)
        } else {
          snap = await buildSnapshot()
        }
      } else {
        snap = await buildSnapshot()
      }
    }
    const trimmedQuery = typeof input?.searchQuery === 'string' ? input.searchQuery.trim() : ''
    if (trimmedQuery) {
      await syncUtteranceIndex({ force: !utteranceIndex.ready })
    }
    const locale = getLocale()
    return queryDonePage(snap, input, {
      utteranceIndex,
      resolveDisplayTitle: (card) => {
        const clean = card.title
          .replace(
            /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/,
            ''
          )
          .replace(/^\d{4}\s*[|｜]\s*/, '')
          .trim()
        return localizeSentinelText(clean || card.title, locale) || t('common.untitledChat', undefined, locale)
      }
    })
  })

  orca.panels.handle('panel.visibility', async ({ visible, forceRefresh }) => {
    const nextVisible = Boolean(visible)
    const becameVisible = nextVisible && !panelVisible
    panelVisible = nextVisible
    const now = Date.now()
    const shouldForce = Boolean(forceRefresh) && nextVisible && now - lastFocusRefreshAt >= FOCUS_REFRESH_THROTTLE_MS
    if (shouldForce) {
      lastFocusRefreshAt = now
      consecutiveIdlePolls = 0
      if (isTestAdapter) {
        await refreshInternal({ track: 'fast', push: true })
      } else {
        enqueueCoalescedRefresh({ track: 'fast' })
      }
      return { ok: true }
    }
    if (becameVisible && !isTestAdapter) {
      lastFocusRefreshAt = now
      consecutiveIdlePolls = 0
      enqueueCoalescedRefresh({ track: 'fast' })
      void syncActiveChatFromHost({ force: true, push: true })
    } else if (!isTestAdapter) {
      scheduleNextPoll()
    }
    if (shouldForce && cli.probeActiveChatTab) {
      void syncActiveChatFromHost({ force: true, push: true })
    }
    return { ok: true }
  })

  orca.panels.handle('panel.syncActiveChat', async (input) => {
    const nextFocused = await readFocusedContext()
    reconcileFocusedSession(nextFocused.workspace, nextFocused.workspaceId, nextFocused.terminals, 'poll')
    const resolved = await syncActiveChatFromHost({ force: Boolean(input?.force), push: true })
    return { ok: true, focusedSessionId: resolved }
  })

  async function recordCompletedSessionSideEffects(session: LiveSession, now: number): Promise<void> {
    await ensureWorklogLoaded()
    const workspaces = await listHostWorkspaces()
    const matchedWs = workspaces.find((w) => w.id === session.worktreeId || w.name === session.workspace)
    const commits = await readRecentGitCommits(matchedWs?.path, now - 6 * 60 * 60 * 1000)
    const wlRes = recordSessionToWorklog(cachedWorklog, session, 'completed', now, commits, matchedWs?.branch ?? null)
    if (wlRes.changed) {
      await persistWorklog(wlRes.store)
      orca.panels.post('worklog.changed', buildWorklogSnapshot(wlRes.store, now, 14))
    }

    await ensureTodosLoaded()
    const linkedTodo = Object.values(cachedTodos.items).find(
      (t) => t.status === 'doing' && t.linkedSessionId && bareSessionId(t.linkedSessionId) === bareSessionId(session.id)
    )
    if (linkedTodo) {
      const tRes = updateTodo(cachedTodos, { id: linkedTodo.id, status: 'done' }, now)
      if (tRes.item) {
        await persistTodos(tRes.store)
        orca.panels.post('todo.changed', await buildTodoSnapshotView())
      }
    }
  }

  orca.panels.handle('card.complete', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const needsYouItem = liveNeedsYouItems.find((item) => item.id === id)
    if (needsYouItem) {
      const now = Date.now()
      activeArrivalReviewMap.delete(id)
      const nextLedger = completeDecisionIntent(cachedLedger, needsYouItem, now)
      const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(nextLedger))
      return { ok: true, message: t('worker.ok.completed'), snapshot }
    }
    if (isTurnSnapshotId(id)) {
      const archived = archiveHistoricalTurn(cachedTurnHistory, id, Date.now())
      if (!archived.found) return { ok: false, message: t('worker.err.cardMissing') }
      const snapshot = await commitUserMutation(cachedLedger, archived.store)
      return { ok: true, message: t('worker.ok.archivedPastTurn'), snapshot }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: t('worker.err.completeBlocked') }
    }
    // Live in-process SQLite runtime check (~2-5ms) before mutating: probes BOTH unsettled
    // background commands (`background-task`, Item #398) AND active direct/cross-Bot delegated
    // workers (`worker_dock_facts` + `worker_dock_delegations`, Item #405) so running tasks
    // stay in Working and NEVER drop into Done / Worklog completed / Todo done.
    await probeLiveRuntimeForSessionIds([session.id])
    const refreshedSession = liveSessions.find((s) => s.id === id) ?? session
    const now = Date.now()
    activeArrivalReviewMap.delete(id)
    let nextLedger = completeSessionIntent(cachedLedger, sessionFactForIntent(refreshedSession), now)
    // The card stands for every pending chat stopped by the same cause, so closing it closes all of them.
    for (const member of latestSnapshot?.cards.find((c) => c.id === id && c.bucket === 'review')?.incidentMembers ?? []) {
      const live = liveSessions.find((s) => s.id === member.sessionId)
      if (live) nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(live), now)
    }
    const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(nextLedger))
    const stillRunning = Boolean(
      latestBoardModel?.sessionsById[id] && isRunningLiveness(latestBoardModel.sessionsById[id].liveness)
    )

    // When the session itself or its subtree is still running, clicking Read/Done only clears its
    // unread attention badge and keeps the task alive in Working — never mark worklog/todo as finished.
    if (!stillRunning) {
      await recordCompletedSessionSideEffects(session, now)
    }

    return { ok: true, message: t('worker.ok.completed'), snapshot }
  })

  orca.panels.handle('card.completeWorking', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: t('worker.err.completeBlocked') }
    }
    const now = Date.now()
    activeArrivalReviewMap.delete(id)
    // Clear carry memory for this session before committing so Fast Track never resurrects it via confirmedBgTasks.
    delete carryState.confirmedBgTasks[id]
    delete carryState.workingSinceById[id]
    const nextLedger = forceCompleteWorkingSessionIntent(cachedLedger, sessionFactForIntent(session), now)
    const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(nextLedger))
    const stillRunning = Boolean(
      latestBoardModel?.sessionsById[id] && isRunningLiveness(latestBoardModel.sessionsById[id].liveness)
    )
    if (!stillRunning) {
      await recordCompletedSessionSideEffects(session, now)
    }
    return { ok: true, message: t('worker.ok.completedWorking'), snapshot }
  })

  orca.panels.handle('card.markRead', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const needsYouItem = liveNeedsYouItems.find((item) => item.id === id)
    if (needsYouItem) {
      return { ok: false, message: t('worker.err.completeBlocked') }
    }
    if (isTurnSnapshotId(id)) {
      return { ok: false, message: t('worker.err.cardMissing') }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: t('worker.err.completeBlocked') }
    }
    const foundActiveRuntime = await probeLiveRuntimeForSessionIds([session.id])
    const refreshedSession = liveSessions.find((s) => s.id === id) ?? session
    const now = Date.now()
    const model = ensureCurrentBoardModel(now)
    const entity = model.sessionsById[id]
    if (
      !entity ||
      entity.attention !== 'unread' ||
      (isRunningLiveness(entity.liveness) && !entity.hasUnreadHardHealth)
    ) {
      if (foundActiveRuntime) {
        const snapshot = await commitUserMutation(cachedLedger)
        return { ok: true, snapshot }
      }
      return { ok: true, snapshot: toPanelWireSnapshot(latestSnapshot ?? (await buildSnapshot())) }
    }
    activeArrivalReviewMap.delete(id)
    const nextLedger = markSessionReadIntent(cachedLedger, sessionFactForIntent(refreshedSession), now)
    const readView = recoveryViewById.get(bareSessionId(id))
    if (readView) {
      const nextRecovery = markIncidentRead(cachedRecovery, readView.incidentKey, now)
      if (nextRecovery !== cachedRecovery) void persistRecovery(nextRecovery)
      for (const [key, view] of recoveryViewById) {
        if (view.incidentKey === readView.incidentKey) recoveryViewById.set(key, { ...view, incidentRead: true })
      }
    }
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, snapshot }
  })

  orca.panels.handle('card.markUnread', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (cachedLedger.decisionIntents[id]) {
      const nextLedger = reopenDecisionIntent(cachedLedger, id)
      const snapshot = await commitUserMutation(nextLedger)
      return { ok: true, snapshot }
    }
    if (liveNeedsYouItems.some((item) => item.id === id)) {
      return { ok: true, snapshot: toPanelWireSnapshot(latestSnapshot ?? (await buildSnapshot())) }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    const unreadView = recoveryViewById.get(bareSessionId(id))
    if (unreadView && cachedRecovery.incidents[unreadView.incidentKey]?.readAt) {
      const { readAt: _readAt, ...incident } = cachedRecovery.incidents[unreadView.incidentKey]
      void persistRecovery({
        ...cachedRecovery,
        incidents: { ...cachedRecovery.incidents, [unreadView.incidentKey]: incident }
      })
      for (const [key, view] of recoveryViewById) {
        if (view.incidentKey === unreadView.incidentKey) recoveryViewById.set(key, { ...view, incidentRead: false })
      }
    }
    const nextLedger = markSessionUnreadIntent(cachedLedger, session.id, Date.now())
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, snapshot }
  })

  orca.panels.handle('card.snooze', async ({ id, mode }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const needsYouItem = liveNeedsYouItems.find((item) => item.id === id)
    if (needsYouItem) {
      const settings = await readSettings()
      const effectiveMode = mode ?? settings.defaultSnoozeMode
      activeArrivalReviewMap.delete(id)
      const nextLedger = snoozeDecisionIntent(cachedLedger, needsYouItem, effectiveMode, Date.now())
      const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(nextLedger))
      return { ok: true, message: t('worker.ok.snoozed'), snapshot }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    if (session.rawState === 'blocked' || session.rawState === 'waiting') {
      return { ok: false, message: t('worker.err.snoozeBlocked') }
    }
    const settings = await readSettings()
    const effectiveMode = mode ?? settings.defaultSnoozeMode
    activeArrivalReviewMap.delete(id)
    const nextLedger = snoozeSessionIntent(cachedLedger, sessionFactForIntent(session), effectiveMode, Date.now())
    const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(nextLedger))
    return { ok: true, message: t('worker.ok.snoozed'), snapshot }
  })

  orca.panels.handle('card.unsnooze', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (cachedLedger.decisionIntents[id]) {
      const nextLedger = reopenDecisionIntent(cachedLedger, id)
      const snapshot = await commitUserMutation(nextLedger)
      return { ok: true, message: t('worker.ok.unsnoozed'), snapshot }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    const nextLedger = unsnoozeSessionIntent(cachedLedger, session.id, Date.now())
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, message: t('worker.ok.unsnoozed'), snapshot }
  })

  orca.panels.handle('card.reopen', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (cachedLedger.decisionIntents[id]) {
      const nextLedger = reopenDecisionIntent(cachedLedger, id)
      const snapshot = await commitUserMutation(nextLedger)
      return { ok: true, message: t('worker.ok.reopened'), snapshot }
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return { ok: false, message: t('worker.err.chatMissing') }
    const nextLedger = reopenSessionIntent(cachedLedger, session.id, Date.now())
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, message: t('worker.ok.reopened'), snapshot }
  })

  orca.panels.handle('card.archive', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const now = Date.now()
    const decisionIntent = cachedLedger.decisionIntents[id]
    if (decisionIntent) {
      if (decisionIntent.status !== 'done') {
        return { ok: false, message: t('worker.err.archiveOnlyDone') }
      }
      const item = liveNeedsYouItems.find((it) => it.id === id) ?? {
        id,
        version: decisionIntent.ackedVersion,
        updatedAt: decisionIntent.updatedAt
      }
      const nextLedger = archiveDecisionIntent(cachedLedger, item, now)
      const snapshot = await commitUserMutation(nextLedger)
      return { ok: true, message: t('worker.ok.archived'), snapshot }
    }
    if (isTurnSnapshotId(id)) {
      const archived = archiveHistoricalTurn(cachedTurnHistory, id, now)
      if (!archived.found) return { ok: false, message: t('worker.err.archiveOnlyDone') }
      const snapshot = await commitUserMutation(cachedLedger, archived.store)
      return { ok: true, message: t('worker.ok.archived'), snapshot }
    }
    const model = ensureCurrentBoardModel(now)
    const entity = model.sessionsById[id]
    if (!entity || isRunningLiveness(entity.liveness) || entity.attention !== 'acked') {
      return { ok: false, message: t('worker.err.archiveOnlyDone') }
    }
    const live = liveSessions.find((s) => s.id === id)
    const fact = live
      ? sessionFactForIntent(live)
      : {
          id: entity.id,
          reply: entity.reply,
          replyHash: entity.replyHash,
          normalizedReplyHash: entity.normalizedReplyHash,
          prompt: entity.prompt,
          updatedAt: entity.updatedAt,
          interruption: null
        }
    const nextLedger = archiveSessionIntent(cachedLedger, fact, now)
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, message: t('worker.ok.archived'), snapshot }
  })

  orca.panels.handle('card.unarchive', async ({ id }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const now = Date.now()
    const decisionIntent = cachedLedger.decisionIntents[id]
    if (decisionIntent) {
      if (decisionIntent.status !== 'archived') {
        return { ok: false, message: t('worker.err.notArchived') }
      }
      const nextLedger = unarchiveDecisionIntent(cachedLedger, id, now)
      const snapshot = await commitUserMutation(nextLedger)
      return { ok: true, message: t('worker.ok.unarchived'), snapshot }
    }
    if (isTurnSnapshotId(id)) {
      const existingTurn = cachedTurnHistory.turns.find((tr) => tr.id === id)
      if (!existingTurn || existingTurn.archivedAt == null) {
        return { ok: false, message: t('worker.err.notArchived') }
      }
      const restored = unarchiveHistoricalTurn(cachedTurnHistory, id)
      const snapshot = await commitUserMutation(cachedLedger, restored.store)
      return { ok: true, message: t('worker.ok.unarchived'), snapshot }
    }
    const intent = cachedLedger.sessionIntents[id]
    if (!intent || intent.archivedAt == null) {
      return { ok: false, message: t('worker.err.notArchived') }
    }
    const nextLedger = unarchiveSessionIntent(cachedLedger, id, now)
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, message: t('worker.ok.unarchived'), snapshot }
  })

  orca.panels.handle('board.clearNonBlocking', async ({ sessionIds }): Promise<ClearNonBlockingResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const now = Date.now()
    const ids = Array.isArray(sessionIds) ? sessionIds : []
    const model = ensureCurrentBoardModel(now)
    const outcome = clearNonBlockingIntents(cachedLedger, model, withIncidentMembers(ids), now)
    const totalSkippedDecision = outcome.skippedDecisionIds.length
    if (outcome.clearedIds.length === 0) {
      return {
        ok: true,
        clearedCount: 0,
        skippedDecisionCount: totalSkippedDecision,
        message:
          totalSkippedDecision > 0
            ? t('worker.clear.skippedOnly', { skipped: totalSkippedDecision })
            : t('worker.clear.none'),
        snapshot: toPanelWireSnapshot(latestSnapshot ?? (await buildSnapshot()))
      }
    }

    const batchId = `undo-${now}-${++undoSeq}`
    const expiresAt = now + UNDO_TTL_MS
    lastUndoEntry = {
      batchId,
      clearedIds: outcome.clearedIds,
      skippedDecisionCount: totalSkippedDecision,
      previousIntents: outcome.previousIntents,
      expiresAt
    }

    const snapshot = await verifyZeroWorkingSnapshotIfStale(await commitUserMutation(outcome.ledger))
    return {
      ok: true,
      batchId,
      clearedCount: outcome.clearedIds.length,
      skippedDecisionCount: totalSkippedDecision,
      expiresAt,
      snapshot
    }
  })

  orca.panels.handle('board.markAllRead', async ({ sessionIds }): Promise<ClearNonBlockingResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const now = Date.now()
    const model = ensureCurrentBoardModel(now)
    const ids =
      Array.isArray(sessionIds) && sessionIds.length > 0
        ? sessionIds
        : projectBoardModel(model).unreadReviewCards.map((c) => c.id)
    const outcome = markNonBlockingReadIntents(cachedLedger, model, withIncidentMembers(ids), now)
    const totalSkippedDecision = outcome.skippedDecisionIds.length
    if (outcome.clearedIds.length === 0) {
      return {
        ok: true,
        clearedCount: 0,
        skippedDecisionCount: totalSkippedDecision,
        message:
          totalSkippedDecision > 0
            ? t('worker.clear.skippedOnly', { skipped: totalSkippedDecision })
            : t('worker.clear.none'),
        snapshot: toPanelWireSnapshot(latestSnapshot ?? (await buildSnapshot()))
      }
    }

    for (const cid of outcome.clearedIds) {
      activeArrivalReviewMap.delete(cid)
    }

    const batchId = `undo-${now}-${++undoSeq}`
    const expiresAt = now + UNDO_TTL_MS
    lastUndoEntry = {
      batchId,
      clearedIds: outcome.clearedIds,
      skippedDecisionCount: totalSkippedDecision,
      previousIntents: outcome.previousIntents,
      expiresAt
    }

    const snapshot = await commitUserMutation(outcome.ledger)
    return {
      ok: true,
      batchId,
      clearedCount: outcome.clearedIds.length,
      skippedDecisionCount: totalSkippedDecision,
      expiresAt,
      snapshot
    }
  })

  orca.panels.handle('board.undoClear', async ({ batchId }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    const now = Date.now()
    if (!lastUndoEntry || lastUndoEntry.batchId !== batchId) {
      return { ok: false, message: t('worker.undo.none') }
    }
    if (now > lastUndoEntry.expiresAt) {
      lastUndoEntry = null
      return { ok: false, message: t('worker.undo.expired') }
    }
    const restored = undoClearIntents(cachedLedger, lastUndoEntry.previousIntents)
    lastUndoEntry = null
    const snapshot = await commitUserMutation(restored)
    return { ok: true, message: t('worker.undo.ok'), snapshot }
  })

  async function markOpenedFocus(
    session: LiveSession,
    reqSeq?: number,
    opts?: { autoMarkRead?: boolean }
  ): Promise<BoardSnapshot> {
    if (reqSeq !== undefined && reqSeq !== openFocusSeq) {
      return toPanelWireSnapshot(latestSnapshot ?? (await buildSnapshot()))
    }
    pendingOpenFocus = null
    focusedSessionId = session.id
    setExplicitFocusWorkspace(session.worktreeId, session.workspace)
    recordSettledOpenFocus(
      session.id,
      session.worktreeId || null,
      session.workspace || null,
      isRealBotSession(session)
    )
    activeArrivalReviewMap.delete(session.id)
    activeArrivalWorkingMap.delete(session.id)

    // Explicit `card.open` automatically clears unread mark -> read-pending (`attention: 'read'`)
    // for non-blocking unread sessions without touching Done/Snoozed/Working or blocking cards.
    if (opts?.autoMarkRead !== false && session.rawState !== 'blocked' && session.rawState !== 'waiting') {
      await ensureStoreLoaded()
      const now = Date.now()
      const model = ensureCurrentBoardModel(now)
      const entity = model.sessionsById[session.id]
      const canAutoMarkRead = Boolean(
        entity &&
          entity.attention === 'unread' &&
          entity.liveness !== 'blocked_on_human' &&
          (!isRunningLiveness(entity.liveness) || entity.hasUnreadHardHealth)
      )
      if (canAutoMarkRead) {
        const nextLedger = markSessionReadIntent(cachedLedger, sessionFactForIntent(session), now)
        return commitUserMutation(nextLedger)
      }
    }

    const snapshot = await buildSnapshot()
    latestSnapshot = snapshot
    const digest = snapshotSemanticDigest(snapshot)
    if (digest !== lastPublishedDigest) {
      lastPublishedDigest = digest
      postBoardChanged(snapshot)
    }
    return toPanelWireSnapshot(snapshot)
  }

  const isRealBotSession = (
    session: Pick<LiveSession, 'isBotChat' | 'botName' | 'ownerBotName'> | null | undefined
  ): boolean => Boolean(session && (session.isBotChat ?? Boolean(session.botName && !session.ownerBotName)))

  const isKnownBotWorkspace = (
    workspaceId?: string | null,
    workspaceName?: string | null
  ): boolean => {
    const cleanId = (workspaceId || '').trim()
    const cleanName = (workspaceName || '').trim()
    if (cleanId.startsWith('bot:')) return true
    if (
      liveSessions.some(
        (s) =>
          isRealBotSession(s) &&
          ((cleanId && s.worktreeId === cleanId) ||
            (cleanName && (s.botName === cleanName || s.workspace === cleanName)))
      )
    ) {
      return true
    }
    if (cleanName && liveNeedsYouItems.some((item) => item.botName === cleanName)) {
      return true
    }
    return false
  }

  let activeLocateAbort: AbortController | null = null
  const cancelPendingTurnLocate = (): void => {
    if (activeLocateAbort) {
      activeLocateAbort.abort()
      activeLocateAbort = null
    }
  }

  const cancelPendingSidebarRestore = (): void => {
    if (sidebarRestoreTimer) {
      clearTimeout(sidebarRestoreTimer)
      sidebarRestoreTimer = null
    }
  }

  /**
   * Orca resets the right sidebar to `bot-activity` ("Home") the first time a Bot page is opened
   * after launch unless a panel route request (`orca plugin open <key> --panel board-pro`) runs
   * once the Bot page is active. Fire-and-forget + `openFocusSeq` guard keeps jumps non-blocking
   * and race-free while writing Board Pro into Orca's per-Bot sidebar tab memory.
   */
  const scheduleRestoreBoardProSidebar = (reqSeq: number, context?: PanelRequestContext): void => {
    if (disposed || !cli.openPluginPanel) return
    if (!isSidebarPanelRequest(context)) return
    if (reqSeq !== openFocusSeq) return
    cancelPendingSidebarRestore()
    const panelCallerId = context?.panel?.id
    const delayMs = sidebarRestoreDelayOverrideMs ?? (isTestAdapter ? 0 : SIDEBAR_RESTORE_DELAY_MS)
    const runRestore = (): void => {
      if (disposed || reqSeq !== openFocusSeq) return
      Promise.resolve()
        .then(() => cli.openPluginPanel?.({ panelId: BOARD_PRO_PANEL_ID, panelCallerId }))
        .then((res) => {
          if (res && !res.ok && !disposed) {
            orca.log(
              `restore Board Pro sidebar failed (${res.pluginKey || 'unknown'}): ${res.error || 'failed'}`
            )
          }
        })
        .catch((err) => {
          if (!disposed) {
            orca.log(`restore Board Pro sidebar threw: ${(err as Error)?.message ?? String(err)}`)
          }
        })
    }
    sidebarRestoreTimer = setTimeout(() => {
      sidebarRestoreTimer = null
      runRestore()
    }, delayMs)
  }

  // Keep `card.open` lock-free so slow UI focus never blocks user mutations.
  orca.panels.handle('card.ackNew', async ({ id }): Promise<{ ok: boolean }> => {
    if (id && activeArrivalReviewMap.delete(id)) {
      activeArrivalReviewDelta = activeArrivalReviewMap.size
      if (latestSnapshot) {
        latestSnapshot = {
          ...latestSnapshot,
          recentArrivals: getActiveArrivalsView()
        }
        lastPublishedDigest = snapshotSemanticDigest(latestSnapshot)
      }
    }
    return { ok: true }
  })

  orca.panels.handle('card.open', async ({ id, autoMarkRead }, context): Promise<ActionResult> => {
    const reqSeq = ++openFocusSeq
    activeOpenFocusSeq = reqSeq
    const shouldAutoMarkRead = autoMarkRead !== false
    cancelPendingSidebarRestore()
    cancelPendingTurnLocate()
    try {
      if (refreshedAt === 0 && liveSessions.length === 0 && liveNeedsYouItems.length === 0) {
        await refreshInternal({ track: 'slow', push: false })
      }
      const needsYouItem = liveNeedsYouItems.find((item) => item.id === id)
      if (needsYouItem) {
        const targetChatId = needsYouItem.chatId || ''
        const targetChatTitle = (needsYouItem.chatTitle || '').trim().toLowerCase()
        const matchedSession = targetChatId
          ? liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(targetChatId))
          : (targetChatTitle
              ? liveSessions.find(
                  (s) =>
                    s.isBotChat &&
                    s.botName === needsYouItem.botName &&
                    ((s.title || '').trim().toLowerCase() === targetChatTitle ||
                      (s.activityTitle || '').trim().toLowerCase() === targetChatTitle)
                )
              : undefined) ??
            liveSessions.find((s) => s.isBotChat && s.botName === needsYouItem.botName && s.isHomeChat) ??
            liveSessions.find((s) => s.isBotChat && s.botName === needsYouItem.botName)
        const openChatId = targetChatId || matchedSession?.id || ''
        if (openChatId) {
          pendingOpenFocus = {
            sessionId: matchedSession?.id ?? openChatId,
            worktreeId: matchedSession?.worktreeId ?? `bot:${needsYouItem.botName}`,
            workspace: needsYouItem.botName,
            fromWorkspaceId: focusedWorkspaceId,
            fromWorkspace: focusedWorkspace,
            expiresAt: Date.now() + PENDING_OPEN_FOCUS_WINDOW_MS
          }
          const focused = await cli.focusBotChat(needsYouItem.botName, openChatId)
          if (reqSeq !== openFocusSeq) return { ok: true }
          if (focused.ok) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
            pendingOpenFocus = null
            activeArrivalReviewMap.delete(needsYouItem.id)
            const nextId = matchedSession?.id ?? openChatId
            const nextWt = matchedSession?.worktreeId ?? `bot:${needsYouItem.botName}`
            focusedSessionId = nextId
            setExplicitFocusWorkspace(nextWt, needsYouItem.botName)
            recordSettledOpenFocus(nextId, nextWt, needsYouItem.botName, true)
            const snapshot = await buildSnapshot()
            latestSnapshot = snapshot
            const digest = snapshotSemanticDigest(snapshot)
            if (digest !== lastPublishedDigest) {
              lastPublishedDigest = digest
              postBoardChanged(snapshot)
            }
            return { ok: true, snapshot: toPanelWireSnapshot(snapshot) }
          }
          orca.log(`focusBotChat for item #${needsYouItem.number} failed: ${focused.error || 'failed'}`)
        }
        try {
          const listed = await orca.host.call('workspace.list')
          const target = listed.workspaces.find((w) => w.name === needsYouItem.botName)
          if (target) {
            await orca.host.call('workspace.open', { workspaceId: target.id })
            if (reqSeq !== openFocusSeq) return { ok: true }
            scheduleRestoreBoardProSidebar(reqSeq, context)
            pendingOpenFocus = null
            activeArrivalReviewMap.delete(needsYouItem.id)
            const nextId = matchedSession?.id ?? null
            focusedSessionId = nextId
            setExplicitFocusWorkspace(target.id, needsYouItem.botName)
            recordSettledOpenFocus(nextId, target.id, needsYouItem.botName, true)
            const snapshot = await buildSnapshot()
            latestSnapshot = snapshot
            return {
              ok: true,
              snapshot: toPanelWireSnapshot(snapshot)
            }
          }
        } catch (err) {
          orca.log(`workspace.open for item #${needsYouItem.number} failed: ${(err as Error).message}`)
        }
        if (reqSeq === openFocusSeq) {
          pendingOpenFocus = null
        }
        return { ok: false, message: t('worker.err.openBotFailed', { bot: needsYouItem.botName }) }
      }

      let session = liveSessions.find((s) => s.id === id)
      let turnSnap: HistoricalTurn | undefined
      if (!session) {
        await ensureStoreLoaded()
        turnSnap = cachedTurnHistory.turns.find((tr) => tr.id === id)
        if (turnSnap) {
          session =
            liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(turnSnap!.sessionId)) ?? {
              id: turnSnap.sessionId,
              kind: 'chat',
              agent: turnSnap.agent,
              rawState: 'done',
              worktreeId: turnSnap.worktreeId ?? '',
              workspace: turnSnap.workspace,
              repo: turnSnap.repo ?? '',
              paneKey: '',
              title: turnSnap.title,
              lastAssistantMessage: turnSnap.reply,
              updatedAt: turnSnap.completedAt,
              ...(turnSnap.isBotChat ? { isBotChat: true } : {}),
              ...(turnSnap.botName ? { botName: turnSnap.botName } : {})
            }
        } else if (id.startsWith('turn:')) {
          // Graceful recovery when a panel still shows a cached `turn:<sid>:<fp>` card whose snapshot
          // was trimmed across a worker restart: still switch to the source live conversation.
          session = liveSessions.find((s) => {
            const bare = bareSessionId(s.id)
            return Boolean(bare) && (id.startsWith(`turn:${s.id}:`) || id.startsWith(`turn:${bare}:`))
          })
        }
      }
      if (!session) return { ok: false, message: t('worker.err.chatMissing') }

      pendingOpenFocus = {
        sessionId: session.id,
        worktreeId: session.worktreeId,
        workspace: session.workspace,
        fromWorkspaceId: focusedWorkspaceId,
        fromWorkspace: focusedWorkspace,
        expiresAt: Date.now() + PENDING_OPEN_FOCUS_WINDOW_MS
      }

      // Start transcript prefetch in parallel with session focus so anchor resolution adds ~0ms to critical path.
      let prefetchedTranscriptPromise: Promise<TranscriptMessage[] | undefined> | null = null
      let resolvedTranscriptCache: { loaded: boolean; messages: TranscriptMessage[] | undefined } = {
        loaded: false,
        messages: undefined
      }
      const startTranscriptPrefetch = (): Promise<TranscriptMessage[] | undefined> | null => {
        if (!turnSnap || !cli.readSessionTranscript) return null
        if (resolvedTranscriptCache.loaded) return Promise.resolve(resolvedTranscriptCache.messages)
        if (!prefetchedTranscriptPromise) {
          const snapSessionId = turnSnap.sessionId
          prefetchedTranscriptPromise = Promise.race<TranscriptMessage[] | undefined>([
            cli.readSessionTranscript(snapSessionId),
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2500))
          ])
            .then((msgs) => {
              resolvedTranscriptCache = { loaded: true, messages: msgs }
              return msgs
            })
            .catch((err) => {
              orca.log(`readSessionTranscript for turn locate failed: ${(err as Error).message}`)
              resolvedTranscriptCache = { loaded: true, messages: undefined }
              return undefined
            })
        }
        return prefetchedTranscriptPromise
      }

      if (turnSnap) {
        startTranscriptPrefetch()
      }

      const buildTurnLocateOutcome = async (
        openedSession: LiveSession,
        chatTabFocused: boolean,
        opts?: { restoreSidebarAfter?: boolean }
      ): Promise<ActionResult> => {
        if (reqSeq !== openFocusSeq) return { ok: true }
        // Opening a historical turn snapshot must never clear unread state on the live session's current turn.
        const snapshot = await markOpenedFocus(openedSession, reqSeq, {
          autoMarkRead: turnSnap ? false : shouldAutoMarkRead
        })
        if (!turnSnap) {
          if (opts?.restoreSidebarAfter) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
          }
          return { ok: true, snapshot }
        }

        const transcript = resolvedTranscriptCache.loaded
          ? resolvedTranscriptCache.messages
          : await (startTranscriptPrefetch() ?? Promise.resolve(undefined))
        if (disposed || reqSeq !== openFocusSeq) return { ok: true }

        const snippet = pickTurnSearchSnippet({
          promptPreview: turnSnap.prompt,
          replyPreview: turnSnap.reply,
          title: turnSnap.title,
          turnFingerprint: turnSnap.turnFingerprint,
          transcript
        })
        const query = snippet?.query || ''

        const makeFallback = (reason: string): TurnLocateFallback => ({
          message: formatTurnLocateFallback(turnSnap!.completedAt, query),
          ...(query ? { copyText: query } : {}),
          reason
        })

        const finishSidebarRestore = (): void => {
          if (opts?.restoreSidebarAfter && !disposed && reqSeq === openFocusSeq) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
          }
        }

        if (!chatTabFocused) {
          finishSidebarRestore()
          return { ok: true, snapshot, locateFallback: makeFallback('chat_not_focused') }
        }
        if (!query) {
          finishSidebarRestore()
          return { ok: true, snapshot, locateFallback: makeFallback('empty_query') }
        }
        if (!cli.locateTurnInActiveChat) {
          finishSidebarRestore()
          return { ok: true, snapshot, locateFallback: makeFallback('locator_unavailable') }
        }

        const locateAbort = new AbortController()
        activeLocateAbort = locateAbort
        try {
          const loc = await cli.locateTurnInActiveChat({
            query,
            chatHint: turnSnap.title,
            signal: locateAbort.signal
          })
          if (disposed || reqSeq !== openFocusSeq || loc.reason === 'aborted') {
            return { ok: true }
          }
          if (loc.ok && loc.matched) {
            const sourceLabel = (turnSnap.botName || turnSnap.workspace || openedSession.workspace || '').trim()
            return {
              ok: true,
              snapshot,
              locateSuccess: {
                sourceLabel: sourceLabel || openedSession.title || t('common.untitledChat'),
                ...(openedSession.title ? { sessionTitle: openedSession.title } : {}),
                completedAt: turnSnap.completedAt,
                ...(turnSnap.title ? { turnTitle: turnSnap.title } : {})
              }
            }
          }
          orca.log(
            `locateTurnInActiveChat degraded (${turnSnap.id}, reason=${loc.reason || 'unknown'}): ${loc.detail || loc.matchText || ''}`
          )
          return { ok: true, snapshot, locateFallback: makeFallback(loc.reason || 'no_results') }
        } catch (err) {
          if (disposed || reqSeq !== openFocusSeq) {
            return { ok: true }
          }
          orca.log(`locateTurnInActiveChat threw (${turnSnap.id}): ${(err as Error).message}`)
          return { ok: true, snapshot, locateFallback: makeFallback('locator_error') }
        } finally {
          if (activeLocateAbort === locateAbort) {
            activeLocateAbort = null
          }
          finishSidebarRestore()
        }
      }

      // Always perform authoritative session focus (`focusBotChat` / `workspace.open` + `focusNativeChatTab`)
      // on every explicit `card.open` click: Orca does not emit tab-switch events for manual Bot/tab switches,
      // so heuristic same-session focus caches can lag and must never skip switching conversations.

      // Only real Bot Home chats go through `focusBotChat` (NEVER non-BotHome child worktrees!).
      const isRealBotChat = isRealBotSession(session)
      if (isRealBotChat && session.botName) {
        const botFocused = await cli.focusBotChat(session.botName, session.id)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (botFocused.ok) {
          if (!turnSnap) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
          }
          return buildTurnLocateOutcome(session, true, { restoreSidebarAfter: Boolean(turnSnap) })
        }
        orca.log(`focusBotChat fallback (${session.botName}/${session.id}): ${botFocused.error || 'failed'}`)
      }
      if (session.kind === 'terminal') {
        const focused = await cli.focusSession(session)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (focused.ok) {
          if (turnSnap) {
            return buildTurnLocateOutcome(session, false)
          }
          const snapshot = await markOpenedFocus(session, reqSeq, { autoMarkRead: shouldAutoMarkRead })
          return { ok: true, snapshot }
        }
      }
      let openedWorkspace = false
      try {
        const listed = await orca.host.call('workspace.list')
        if (reqSeq !== openFocusSeq) return { ok: true }
        const target =
          listed.workspaces.find((w) => w.id === session.worktreeId || w.id === `folder:${session.worktreeId}`) ??
          listed.workspaces.find(
            (w) => w.name === session.workspace && Boolean(session.repo) && w.project === session.repo
          ) ??
          listed.workspaces.find((w) => w.name === session.workspace)
        if (target) {
          await orca.host.call('workspace.open', { workspaceId: target.id })
          if (reqSeq !== openFocusSeq) return { ok: true }
          openedWorkspace = true
          if (isRealBotChat && !turnSnap) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
          }
        }
      } catch (err) {
        orca.log(`workspace.open failed: ${(err as Error).message}`)
      }

      const isTabNotFoundError = (errText: string): boolean => {
        const clean = errText.trim()
        if (!clean) return false
        return (
          clean === t('cli.tabNotFound', undefined, 'zh') ||
          clean === t('cli.tabNotFound', undefined, 'en') ||
          /tab\s*not\s*found|未.*找到.*标签/i.test(clean)
        )
      }

      let chatTabNotFound = false
      if (session.kind === 'chat') {
        const candidateTitles = [session.activityTitle, session.title].filter(
          (t, i, arr): t is string => Boolean(t && t.trim()) && arr.indexOf(t) === i
        )
        const sameWorkspaceChats = liveSessions.filter(
          (s) =>
            s.kind === 'chat' &&
            ((Boolean(session.worktreeId) && s.worktreeId === session.worktreeId) ||
              (!session.worktreeId && s.workspace === session.workspace && s.repo === session.repo))
        )
        const expectedState: FocusNativeChatOptions['expectedState'] = session.interruption
          ? 'failed'
          : session.rawState === 'working'
            ? 'working'
            : session.rawState === 'waiting' || session.rawState === 'blocked'
              ? 'waiting'
              : 'done'
        const needsDisambiguation = sameWorkspaceChats.length > 1 || Boolean(session.interruption)
        let lastTabFocusError = ''
        for (let i = 0; i < candidateTitles.length; i += 1) {
          if (reqSeq !== openFocusSeq) return { ok: true }
          const candidate = candidateTitles[i]
          let focusOpts: FocusNativeChatOptions | undefined =
            openedWorkspace && i === 0 ? { initialDelayMs: 160 } : undefined
          if (needsDisambiguation) {
            const sameTitleSiblings = sameWorkspaceChats.filter(
              (s) => (s.activityTitle || '').trim() === candidate || (s.title || '').trim() === candidate
            )
            const sameTitleIdx =
              sameTitleSiblings.length > 1
                ? sameTitleSiblings.findIndex((s) => bareSessionId(s.id) === bareSessionId(session.id))
                : -1
            focusOpts = {
              ...(focusOpts ?? {}),
              sessionId: bareSessionId(session.id),
              ...(session.paneKey ? { paneKey: session.paneKey } : {}),
              expectedState,
              ...(sameTitleIdx >= 0 ? { sameTitleIndex: sameTitleIdx } : {})
            }
          }
          const tabFocus = await cli.focusNativeChatTab(candidate, focusOpts)
          if (reqSeq !== openFocusSeq) return { ok: true }
          if (tabFocus.ok) {
            return buildTurnLocateOutcome(session, true, { restoreSidebarAfter: isRealBotChat && Boolean(turnSnap) })
          }
          lastTabFocusError = (tabFocus.error || '').trim()
          orca.log(`focusNativeChatTab fallback (${candidate}): ${lastTabFocusError || 'not found'}`)
        }
        if (candidateTitles.length === 0 || isTabNotFoundError(lastTabFocusError)) {
          chatTabNotFound = true
        }
      }

        const sameWorkspaceChatCount = liveSessions.filter(
          (s) =>
            s.kind === 'chat' &&
            ((Boolean(session.worktreeId) && s.worktreeId === session.worktreeId) ||
              (!session.worktreeId && s.workspace === session.workspace && s.repo === session.repo))
        ).length
        const needsExactChatTabFocus =
          isRealBotChat || !session.paneKey || Boolean(session.isBackfilledBotChat) || sameWorkspaceChatCount > 1

      if (openedWorkspace) {
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (turnSnap) {
          return buildTurnLocateOutcome(session, false)
        }
        const tabTrulyMissed = session.kind === 'chat' && chatTabNotFound && needsExactChatTabFocus
        const snapshot = await markOpenedFocus(session, reqSeq, {
          autoMarkRead: tabTrulyMissed ? false : shouldAutoMarkRead
        })
        if (tabTrulyMissed) {
          return {
            ok: true,
            snapshot,
            openWarning: t('toast.chatTabNotFound')
          }
        }
        return {
          ok: true,
          snapshot
        }
      }
      const fallback = await cli.focusSession(session)
      if (reqSeq !== openFocusSeq) return { ok: true }
      if (fallback.ok) {
        if (isRealBotChat) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
        }
        if (turnSnap) {
          return buildTurnLocateOutcome(session, false)
        }
        const tabTrulyMissed = session.kind === 'chat' && chatTabNotFound && needsExactChatTabFocus
        const snapshot = await markOpenedFocus(session, reqSeq, {
          autoMarkRead: tabTrulyMissed ? false : shouldAutoMarkRead
        })
        if (tabTrulyMissed) {
          return {
            ok: true,
            snapshot,
            openWarning: t('toast.chatTabNotFound')
          }
        }
        return { ok: true, snapshot }
      }
      if (reqSeq === openFocusSeq) {
        pendingOpenFocus = null
      }
      return fallback
    } finally {
      if (activeOpenFocusSeq === reqSeq) {
        activeOpenFocusSeq = null
      }
    }
  })

  orca.panels.handle('card.reply', async ({ id, text }): Promise<ActionResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: t('worker.err.chatMissing') }
    const sent = await cli.sendReply(original, text)
    if (!sent.ok) return sent
    const now = Date.now()
    pendingReplyAtById.set(original.id, {
      at: now,
      baseReplyHash: normalizeReplyHash(original.lastAssistantMessage),
      baseUpdatedAt: original.updatedAt || 0
    })
    const nextLedger = completeSessionIntent(cachedLedger, sessionFactForIntent(original), now)
    const trimmedReply = text.trim()
    liveSessions = liveSessions.map((s) =>
      s.id === id
        ? {
            ...s,
            rawState: 'working',
            updatedAt: now,
            stateStartedAt: now,
            interruption: undefined,
            userCancelled: undefined,
            prompt: trimmedReply,
            promptMailType: undefined,
            isAgentLaunchedDelegation: undefined,
            delegatedLaunchTargetSessionId: undefined,
            delegatedReviewerName: undefined
          }
        : s
    )
    patchCollectedSessionFact(id, (raw) => ({
      ...raw,
      rawState: 'working',
      updatedAt: now,
      stateStartedAt: now,
      interruption: null,
      userCancelled: false,
      turnCompleted: false,
      prompt: trimmedReply,
      ...(trimmedReply && !isNonOwnerTurnPrompt(trimmedReply) ? { hadHumanInteraction: true } : {})
    }))
    consecutiveIdlePolls = 0
    const snapshot = await commitUserMutation(nextLedger)
    return { ok: true, message: sent.message, snapshot }
  })

  /** Returns the still-active handoff for `session` (prevents duplicate relay chats for the same interrupted turn). */
  function findActiveHandoffForSession(session: LiveSession): ResumeHandoffInfo | null {
    const existing = handoffForSession(cachedResume, session.id)
    if (!existing) return null
    const modelEntity = latestBoardModel?.sessionsById[session.id]
    if (modelEntity) {
      return isHandoffActiveForSession(modelEntity, existing) ? existing : null
    }
    return existing.at >= (session.updatedAt || 0) ? existing : null
  }

  /** Idempotent reuse response when a source session already has an active/recent relay chat. */
  async function buildReusedHandoffResult(
    original: LiveSession,
    existing: ResumeHandoffInfo
  ): Promise<ResumeWithResult> {
    const summary = choiceSummary(existing.toAgentLabel, existing.modelLabel, existing.effort)
    // Ensure local snapshot suppresses stale interruption on the already-handed-off source session.
    liveSessions = liveSessions.map((s) => (s.id === original.id ? { ...s, interruption: undefined } : s))
    patchCollectedSessionFact(original.id, (raw) => ({ ...raw, interruption: null }))
    const snapshot = await commitUserMutation(cachedLedger)
    return {
      ok: true,
      message: t('worker.resume.alreadyHandedOff', { summary }),
      summary,
      route: existing.route === 'handoff' ? 'handoff' : 'relay',
      ...(existing.newSessionId ? { newSessionId: existing.newSessionId } : {}),
      snapshot
    }
  }

  /** Sends 「继续」 to the card's own chat without committing storage yet (reused by single & batch resume). */
  async function executeResumeInPlace(
    original: LiveSession,
    knownFailure?: RecoveryFailureFacts
  ): Promise<{ ok: true; now: number; skipped?: boolean } | { ok: false; message: string }> {
    const id = original.id
    const bare = bareSessionId(id)
    if (inFlightSourceRecovery.has(bare)) {
      return { ok: true, now: Date.now(), skipped: true }
    }
    const existingHandoff = findActiveHandoffForSession(original)
    if (existingHandoff) {
      const summary = choiceSummary(existingHandoff.toAgentLabel, existingHandoff.modelLabel, existingHandoff.effort)
      return { ok: false, message: t('worker.resume.alreadyHandedOff', { summary }) }
    }
    const pending = pendingReplyAtById.get(id)
    if (
      pending &&
      Date.now() - pending.at < ACTION_SETTLE_MS &&
      (original.rawState === 'working' || (original.updatedAt || 0) <= pending.baseUpdatedAt)
    ) {
      return { ok: true, now: pending.at, skipped: true }
    }
    inFlightSourceRecovery.set(bare, { kind: 'resume', at: Date.now() })
    try {
      const failure = knownFailure ?? (await readFreshFailure(id))
      if (failure?.supersession.verdict === 'superseded') {
        return { ok: false, message: t('worker.resume.superseded') }
      }
      if (failure?.nativeContinuedAt && Date.now() - failure.nativeContinuedAt < ACTION_SETTLE_MS) {
        return { ok: false, message: t('worker.resume.alreadyContinued') }
      }
      const ownPrompt = isBareContinueText(original.prompt) ? '' : (original.prompt ?? '')
      const resumePrompt = buildContinuePrompt({
        taskText: failure?.taskText || ownPrompt,
        ...(original.interruption?.label ? { causeLabel: original.interruption.label } : {}),
        ...(failure?.requestMessageId ? { requestMessageId: failure.requestMessageId } : {})
      })
      const sent = cli.resumeSession
        ? await cli.resumeSession(original, resumePrompt)
        : await cli.sendReply(original, resumePrompt)
      if (!sent.ok) {
        return { ok: false, message: sent.message || t('worker.resume.sendFailed') }
      }
      const now = Date.now()
      pendingReplyAtById.set(original.id, {
        at: now,
        baseReplyHash: normalizeReplyHash(original.lastAssistantMessage),
        baseUpdatedAt: original.updatedAt || 0
      })
      liveSessions = liveSessions.map((s) =>
        s.id === id
          ? {
              ...s,
              rawState: 'working',
              updatedAt: now,
              stateStartedAt: now,
              interruption: undefined,
              userCancelled: undefined,
              prompt: resumePrompt,
              promptMailType: undefined,
              isAgentLaunchedDelegation: undefined,
              delegatedLaunchTargetSessionId: undefined,
              delegatedReviewerName: undefined
            }
          : s
      )
      patchCollectedSessionFact(id, (raw) => ({
        ...raw,
        rawState: 'working',
        updatedAt: now,
        stateStartedAt: now,
        interruption: null,
        userCancelled: false,
        turnCompleted: false,
        prompt: resumePrompt,
        ...(resumePrompt && !isNonOwnerTurnPrompt(resumePrompt) ? { hadHumanInteraction: true } : {})
      }))
      consecutiveIdlePolls = 0
      return { ok: true, now }
    } finally {
      inFlightSourceRecovery.delete(bare)
    }
  }

  /** Sends 「继续」 to the card's own chat and moves it back to 进行中 (shared by 「继续」 and in-place quota switches). */
  async function performResume(original: LiveSession): Promise<ActionResult> {
    const sent = await executeResumeInPlace(original)
    if (!sent.ok) {
      return { ok: false, message: sent.message }
    }
    let nextLedger = completeSessionIntent(cachedLedger, sessionFactForIntent(original), sent.now)
    let resumedCount = 1
    for (const peer of sameCausePeers(original.id)) {
      const peerFailure = await readFreshFailure(peer.id)
      if (peerFailure?.supersession.verdict !== 'clear') continue
      const peerSent = await executeResumeInPlace(peer, peerFailure)
      if (!peerSent.ok) continue
      resumedCount += 1
      nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(peer), peerSent.now)
    }
    const snapshot = await commitUserMutation(nextLedger)
    return {
      ok: true,
      message: resumedCount > 1 ? t('worker.resume.sentMany', { count: resumedCount }) : t('worker.resume.sent'),
      snapshot
    }
  }

  orca.panels.handle('card.resume', (input): Promise<ActionResult> =>
    withRecoveryLock(() => handleResume(input), (message) => ({ ok: false, message }))
  )

  async function handleResume({ id }: { id: string }): Promise<ActionResult> {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: t('worker.err.chatMissing') }
    return performResume(original)
  }

  interface ResumeRouteInfo {
    support: 'relay' | 'worker' | 'native'
    route: 'relay' | 'handoff'
    coordinator?: string
    identity?: WorkerIdentity
    fallbackReason?: string
    fallbackReasonCode?: RelayFallbackReasonCode
    isBotRelay?: boolean
  }

  function recordAgentQuotas(agents: readonly ResumeAgentOption[]): void {
    const recordedAt = Date.now()
    for (const a of agents) {
      if (!a?.id) continue
      cachedAgentQuotas[a.id.trim().toLowerCase()] = {
        status: a.quota?.status === 'ok' ? 'ok' : 'unknown',
        exhausted: Boolean(a.quota?.exhausted),
        updatedAt: recordedAt
      }
    }
  }

  async function readBotCatalog(forceRefresh = false): Promise<BotCatalogRow[]> {
    if (!cli.listBots) return cachedBots
    if (!forceRefresh && cachedBots.length > 0) return cachedBots
    try {
      const rows = await cli.listBots()
      if (Array.isArray(rows)) cachedBots = rows
    } catch {
      // Keep last known catalog when CLI lookup fails.
    }
    return cachedBots
  }

  function resolveItemBotWorktreeId(item: NeedsYouItem, route: NeedsYouReplyRoute): string | undefined {
    if (route.kind === 'reroute_required' && route.botWorktreeId) return route.botWorktreeId
    const botLower = (item.botName || '').trim().toLowerCase()
    const isRealWt = (wt: string | undefined): wt is string => Boolean(wt && wt.trim() && !wt.startsWith('bot:'))
    const sameBot = liveSessions.filter(
      (s) => s.isBotChat === true && (s.botName || '').trim().toLowerCase() === botLower && isRealWt(s.worktreeId)
    )
    const home = sameBot.find((s) => s.isHomeChat)
    if (home) return home.worktreeId.trim()
    if (sameBot.length > 0) {
      return [...sameBot].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0].worktreeId.trim()
    }
    return undefined
  }

  /** Decides how a switch for this session would run right now (Worker → coordinator handoff, else relay launch). */
  async function resolveResumeRoute(session: LiveSession): Promise<ResumeRouteInfo> {
    const byBare = new Map(liveSessions.map((s) => [bareSessionId(s.id), s]))
    const cls = classifyResumeSwitch(session, byBare)
    if (cls.support === 'native') {
      return { support: 'native', route: 'relay', isBotRelay: true }
    }
    if (cls.support !== 'worker') return { support: cls.support, route: 'relay' }
    if (!cls.coordinator) {
      return {
        support: 'worker',
        route: 'relay',
        fallbackReasonCode: 'no_coordinator',
        fallbackReason: t('worker.resume.noCoordinator')
      }
    }
    const bots = await readBotCatalog(true)
    const coordAvail = evaluateCoordinatorAvailability({
      session,
      coordinatorName: cls.coordinator,
      liveSessions,
      bots,
      rateLimits: cachedAgentQuotas
    })
    if (!coordAvail.available) {
      return {
        support: 'worker',
        route: 'relay',
        coordinator: cls.coordinator,
        fallbackReasonCode: coordAvail.reasonCode,
        fallbackReason:
          coordAvail.reasonCode === 'coordinator_interrupted'
            ? t('worker.resume.coordinatorInterrupted', { coordinator: cls.coordinator })
            : t('worker.resume.coordinatorSameExhaustedAgent', { coordinator: cls.coordinator })
      }
    }
    if (!cli.sendBotHandoff) {
      return {
        support: 'worker',
        route: 'relay',
        fallbackReasonCode: 'no_handoff_channel',
        fallbackReason: t('worker.resume.noHandoffChannel')
      }
    }
    if (bots.length > 0 && !bots.some((b) => b.name === cls.coordinator)) {
      return {
        support: 'worker',
        route: 'relay',
        fallbackReasonCode: 'coordinator_not_bot',
        fallbackReason: t('worker.resume.coordinatorNotBot', { name: cls.coordinator })
      }
    }
    const rows = cli.listWorkerRows ? await cli.listWorkerRows() : []
    let identity = resolveWorkerIdentity({
      sessionId: session.id,
      openDispatchId: session.openDispatchId,
      rows,
      preambleText: session.prompt
    })
    if (!identity && cli.readSessionTranscript) {
      const transcript = await cli.readSessionTranscript(session.id)
      const firstUser = transcript.find((m) => m.role === 'user')
      identity = resolveWorkerIdentity({
        sessionId: session.id,
        openDispatchId: session.openDispatchId,
        rows,
        preambleText: firstUser?.text
      })
    }
    if (!identity) {
      return {
        support: 'worker',
        route: 'relay',
        fallbackReasonCode: 'no_worker_identity',
        fallbackReason: t('worker.resume.noWorkerIdentity')
      }
    }
    return { support: 'worker', route: 'handoff', coordinator: cls.coordinator, identity }
  }

  orca.panels.handle('card.resumeOptions', async ({ id, refresh }): Promise<ResumeOptionsResult> => {
    const fail = (message: string): ResumeOptionsResult => ({
      ok: false,
      message,
      agents: [],
      currentAgent: '',
      recommendedAgent: null,
      prefs: cachedResume.prefs,
      route: 'relay'
    })
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const session = liveSessions.find((s) => s.id === id)
    if (!session) return fail(t('worker.err.chatMissing'))
    if (!cli.listResumeAgents) return fail(t('worker.resume.listUnsupported'))
    const [route, listed] = await Promise.all([
      resolveResumeRoute(session),
      cli.listResumeAgents(session.worktreeId, {
        allowStale: !refresh,
        refresh: refresh === true,
        onBackgroundRefreshed: (freshAgents) => {
          broadcastResumeCatalogUpdated(freshAgents)
        }
      })
    ])
    if (route.support === 'native' && !session.worktreeId?.trim()) {
      return fail(t('worker.resume.botWorkspaceMissing'))
    }
    if (!listed.ok) return fail(listed.message || t('resume.loadFailed'))
    recordAgentQuotas(listed.agents)
    if (!listed.stale) {
      void persistResumeCatalogIfChanged().catch(() => undefined)
    }
    const agents = listed.agents.map((a) => ({ ...a, isCurrent: a.id === session.agent }))
    const effectiveInterruptionKind = isQuotaFailure(session.interruption)
      ? 'quota'
      : session.interruption?.kind
    const recommendedAgent = pickRecommendedAgent({
      currentAgent: session.agent,
      interruptionKind: effectiveInterruptionKind,
      agents,
      prefs: cachedResume.prefs
    })
    return {
      ok: true,
      agents,
      currentAgent: session.agent,
      recommendedAgent,
      prefs: cachedResume.prefs,
      ...(listed.stale ? { stale: true } : {}),
      ...(effectiveInterruptionKind ? { interruptionKind: effectiveInterruptionKind } : {}),
      route: route.route,
      ...(route.coordinator ? { coordinator: route.coordinator } : {}),
      ...(route.fallbackReason ? { fallbackReason: route.fallbackReason } : {}),
      ...(route.fallbackReasonCode ? { fallbackReasonCode: route.fallbackReasonCode } : {}),
      ...(route.isBotRelay ? { isBotRelay: true } : {})
    }
  })

  type ResumeSwitchLaunchOutcome =
    | {
        ok: true
        route: 'relay' | 'handoff'
        summary: string
        newSessionId?: string
        handoffInfo: ResumeHandoffInfo
        message: string
      }
    | { ok: false; message: string }

  async function executeResumeSwitchLaunch(
    original: LiveSession,
    agents: readonly ResumeAgentOption[],
    checked: Extract<ValidatedChoice, { ok: true }>,
    routeInfo: ResumeRouteInfo,
    opts?: { extraPromptAddendum?: string }
  ): Promise<ResumeSwitchLaunchOutcome> {
    const summary = choiceSummary(checked.agentName, checked.modelLabel, checked.effort)
    const fromAgentLabel = agents.find((a) => a.id === original.agent)?.name || original.agent
    const selector = worktreeSelector(original.worktreeId)
    const now = Date.now()

    let route: 'relay' | 'handoff' = routeInfo.route
    let newSessionId: string | undefined
    let handoffNote = ''

    if (route === 'handoff' && routeInfo.coordinator && routeInfo.identity) {
      const mail = buildCoordinatorHandoff({
        title: original.title,
        workspace: original.workspace,
        worktreeSelector: selector,
        identity: routeInfo.identity,
        fromAgentLabel,
        interruptionLabel: original.interruption?.label,
        agent: checked.agent,
        model: checked.model,
        effort: checked.effort,
        summary
      })
      const parentId = latestBoardModel?.sessionsById[original.id]?.parentEdge?.parentId
      const parentChat = parentId ? liveSessions.find((s) => s.id === parentId) : undefined
      const ownerChatId = parentChat?.isBotChat && !parentChat.isHomeChat ? parentChat.id : undefined
      const sent = await cli.sendBotHandoff!(routeInfo.coordinator, mail.subject, mail.body, ownerChatId)
      if (!sent.ok && sent.uncertain) return { ok: false, message: t('worker.resume.uncertain') }
      if (!sent.ok) {
        orca.log(`resumeWith handoff to ${routeInfo.coordinator} failed: ${sent.message || 'unknown'}`)
        route = 'relay'
        handoffNote = t('worker.resume.handoffFailedFallback', {
          coordinator: routeInfo.coordinator,
          reason: sent.message || t('worker.resume.unknownReason')
        })
      }
    } else if (routeInfo.fallbackReason) {
      handoffNote = routeInfo.fallbackReason
    }

    const isBotRelay = Boolean(routeInfo.isBotRelay || isRealBotChat(original))
    if (route === 'relay') {
      let transcript: { role: 'user' | 'assistant'; text: string }[] = []
      if (cli.readSessionTranscript) {
        try {
          transcript = await cli.readSessionTranscript(original.id)
        } catch {
          transcript = []
        }
      }
      let prompt = ''
      if (isBotRelay) {
        prompt = buildBotRelayPrompt({
          botName: original.botName || original.workspace,
          topic: original.activityTitle || original.title || original.workspace,
          fromAgentLabel,
          interruptionLabel: original.interruption?.label,
          interruptionDetail: original.interruption?.detail,
          sessionId: original.id,
          latestPrompt: original.prompt,
          transcript: transcript.length > 0 ? transcript : undefined,
          transcriptUserMessages: transcript.filter((m) => m.role === 'user').map((m) => m.text),
          lastReply: original.lastAssistantMessage || '',
          toLabel: summary,
          ...(opts?.extraPromptAddendum ? { extraAddendum: opts.extraPromptAddendum } : {})
        })
      } else {
        let task = extractTaskText(original.prompt)
        if (!task && transcript.length > 0) {
          const lastUser = [...transcript].reverse().find((m) => m.role === 'user')
          task = extractTaskText(lastUser?.text)
        }
        prompt = buildRelayPrompt({
          workspace: original.workspace,
          fromAgentLabel,
          interruptionLabel: original.interruption?.label,
          interruptionDetail: original.interruption?.detail,
          sessionId: original.id,
          sessionTitle: original.activityTitle || original.title,
          task,
          lastReply: original.lastAssistantMessage || '',
          transcript: transcript.length > 0 ? transcript : undefined,
          toLabel: summary,
          ...(opts?.extraPromptAddendum ? { extraAddendum: opts.extraPromptAddendum } : {})
        })
      }

      const launched = await cli.launchAgentChat!(
        buildAgentLaunchArgs({
          agent: checked.agent,
          model: checked.model,
          effort: checked.effort,
          worktreeId: original.worktreeId,
          prompt
        })
      )
      if (!launched.ok) {
        return {
          ok: false,
          message: t('worker.resume.launchFailed', { reason: launched.message || t('worker.resume.newChatFailed') })
        }
      }
      newSessionId = launched.sessionId
    }

    const handoffInfo: ResumeHandoffInfo = {
      toAgent: checked.agent,
      toAgentLabel: checked.agentName,
      ...(checked.modelLabel ? { modelLabel: checked.modelLabel } : {}),
      ...(checked.effort ? { effort: checked.effort } : {}),
      ...(newSessionId ? { newSessionId } : {}),
      route,
      ...(route === 'handoff' && routeInfo.coordinator ? { coordinator: routeInfo.coordinator } : {}),
      at: now,
      ...buildHandoffOriginBaseline(original)
    }
    const noteSuffix = handoffNote ? (getLocale() === 'zh' ? `（${handoffNote}）` : ` (${handoffNote})`) : ''
    const message =
      route === 'handoff'
        ? t('worker.resume.okHandoff', { coordinator: routeInfo.coordinator || '', summary })
        : isBotRelay
          ? t('worker.resume.okBotRelay', { summary, note: noteSuffix })
          : t('worker.resume.okRelay', { summary, note: noteSuffix })
    return {
      ok: true,
      route,
      summary,
      ...(newSessionId ? { newSessionId } : {}),
      handoffInfo,
      message
    }
  }

  /** Shared tail of「继续 ▾」and「切换额度并继续」: hand the task to the validated choice (coordinator handoff or relay chat), then close the card. */
  async function performResumeSwitch(
    original: LiveSession,
    agents: readonly ResumeAgentOption[],
    checked: Extract<ValidatedChoice, { ok: true }>,
    routeInfo: ResumeRouteInfo,
    opts: { remember?: boolean; descendants?: readonly LiveSession[]; requestMessageId?: string } = {}
  ): Promise<ResumeWithResult> {
    const bare = bareSessionId(original.id)
    const existingHandoff = findActiveHandoffForSession(original)
    if (existingHandoff) {
      return buildReusedHandoffResult(original, existingHandoff)
    }
    if (inFlightSourceRecovery.has(bare)) {
      return { ok: false, message: t('worker.resume.alreadyResuming') }
    }
    inFlightSourceRecovery.set(bare, { kind: 'relay', at: Date.now() })
    try {
      const descendants = opts.descendants ?? []
      const addendum = [
        reportBackAddendum(original, opts.requestMessageId),
        descendants.length > 0
          ? buildBatchTreeTakeoverAddendum({
              descendants: descendants.map((d) => ({
                sessionId: d.id,
                title: d.activityTitle || d.title || d.workspace || d.id,
                workspace: d.workspace,
                ...(d.worktreeId ? { worktreeId: d.worktreeId } : {}),
                ...(d.openDispatchId ? { dispatchId: d.openDispatchId } : {}),
                ...(d.interruption?.label ? { interruptionLabel: d.interruption.label } : {})
              })),
              targetSummary: choiceSummary(checked.agentName, checked.modelLabel, checked.effort),
              targetAgent: checked.agent,
              targetModel: checked.model,
              targetEffort: checked.effort
            })
          : ''
      ]
        .filter(Boolean)
        .join('\n\n')
      const launched = await executeResumeSwitchLaunch(
        original,
        agents,
        checked,
        routeInfo,
        addendum ? { extraPromptAddendum: addendum } : undefined
      )
      if (!launched.ok) return launched

      let nextResume = opts.remember === false
        ? cachedResume
        : rememberChoice(cachedResume, { agent: checked.agent, model: checked.model, effort: checked.effort })
      nextResume = recordHandoff(nextResume, original.id, launched.handoffInfo)
      let nextLedger = completeSessionIntent(cachedLedger, sessionFactForIntent(original), launched.handoffInfo.at)
      for (const d of descendants) {
        nextResume = recordHandoff(nextResume, d.id, {
          ...launched.handoffInfo,
          viaTakeover: true,
          ...buildHandoffOriginBaseline(d)
        })
        nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(d), launched.handoffInfo.at)
      }
      await persistResumeStore(nextResume)
      // Patch liveSessions & lastCollectedFacts in place so working parents immediately clear stale interruption
      // in the returned snapshot (never bouncing back red badges/buttons before the next poll).
      const handedOffIds = [original.id, ...descendants.map((d) => d.id)]
      const handedOffSet = new Set(handedOffIds)
      liveSessions = liveSessions.map((s) => (handedOffSet.has(s.id) ? { ...s, interruption: undefined } : s))
      for (const hid of handedOffIds) {
        patchCollectedSessionFact(hid, (raw) => ({ ...raw, interruption: null }))
      }
      if (launched.route === 'relay' && launched.newSessionId) {
        markOptimisticWorkingSession({
          sessionId: launched.newSessionId,
          agent: checked.agent,
          workspace: original.workspace,
          worktreeId: original.worktreeId,
          repo: original.repo,
          title: original.activityTitle || original.title || original.workspace,
          prompt: original.prompt,
          now: launched.handoffInfo.at,
          ...(original.isBotChat ? { isBotChat: true, botName: original.botName } : {})
        })
      } else if (launched.route === 'handoff' && routeInfo.coordinator) {
        const coordLower = routeInfo.coordinator.trim().toLowerCase()
        const coordChat =
          liveSessions.find((s) => s.isBotChat && s.isHomeChat && (s.botName || '').trim().toLowerCase() === coordLower) ??
          liveSessions.find((s) => s.isBotChat && (s.botName || '').trim().toLowerCase() === coordLower)
        if (coordChat) {
          markOptimisticWorkingSession({
            sessionId: coordChat.id,
            agent: coordChat.agent,
            workspace: coordChat.workspace,
            worktreeId: coordChat.worktreeId,
            repo: coordChat.repo,
            title: coordChat.title,
            now: launched.handoffInfo.at,
            isBotChat: true,
            botName: coordChat.botName
          })
        }
      }
      const snapshot = await commitUserMutation(nextLedger)
      return {
        ok: true,
        message: launched.message,
        summary: launched.summary,
        route: launched.route,
        ...(launched.newSessionId ? { newSessionId: launched.newSessionId } : {}),
        snapshot
      }
    } finally {
      inFlightSourceRecovery.delete(bare)
    }
  }

  orca.panels.handle('card.resumeWith', (input): Promise<ResumeWithResult> =>
    withRecoveryLock(() => handleResumeWith(input), (message) => ({ ok: false, message }))
  )

  async function handleResumeWith({ id, agent, model, effort }: { id: string; agent: string; model?: string; effort?: string }): Promise<ResumeWithResult> {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: t('worker.err.chatMissing') }
    const existingHandoff = findActiveHandoffForSession(original)
    if (existingHandoff) {
      return buildReusedHandoffResult(original, existingHandoff)
    }
    if (!cli.listResumeAgents || !cli.launchAgentChat) {
      return { ok: false, message: t('worker.resume.switchUnsupported') }
    }
    const routeInfo = await resolveResumeRoute(original)
    if (routeInfo.support === 'native' && !original.worktreeId?.trim()) {
      return { ok: false, message: t('worker.resume.botWorkspaceMissing') }
    }
    const listed = await cli.listResumeAgents(original.worktreeId, { allowStale: true })
    if (!listed.ok) return { ok: false, message: listed.message || t('resume.loadFailed') }
    recordAgentQuotas(listed.agents)
    const checked = validateSwitchChoice({ agent, model, effort }, listed.agents)
    if (!checked.ok) return { ok: false, message: checked.message }

    const failure = await readFreshFailure(original.id)
    if (failure?.supersession.verdict === 'superseded') return { ok: false, message: t('worker.resume.superseded') }
    return performResumeSwitch(original, listed.agents, checked, routeInfo)
  }

  /** Targets a quota-failed card can continue on (same-Agent model with quota → other account → other Agent). */
  async function loadQuotaSwitchTargets(
    original: LiveSession,
    opts: { refresh?: boolean; refreshQuotaOnly?: boolean } = {}
  ): Promise<
    | { ok: true; agents: ResumeAgentOption[]; targets: QuotaSwitchTarget[]; nativeBot: boolean }
    | { ok: false; message: string }
  > {
    if (!cli.listResumeAgents) return { ok: false, message: t('worker.resume.listUnsupported') }
    const [route, listed] = await Promise.all([
      resolveResumeRoute(original),
      cli.listResumeAgents(original.worktreeId, {
        allowStale: !opts.refresh && !opts.refreshQuotaOnly,
        refresh: opts.refresh === true,
        refreshQuotaOnly: opts.refreshQuotaOnly === true
      })
    ])
    const nativeBot = route.support === 'native'
    const botName = (original.botName || '').trim()
    if (nativeBot && !botName) return { ok: false, message: t('worker.resume.nativeBotOnly') }
    if (!listed.ok) return { ok: false, message: listed.message || t('resume.loadFailed') }
    recordAgentQuotas(listed.agents)
    if (!listed.stale) {
      void persistResumeCatalogIfChanged().catch(() => undefined)
    }
    const accounts = cli.listAgentAccounts ? await cli.listAgentAccounts() : []
    return {
      ok: true,
      agents: listed.agents,
      nativeBot,
      targets: buildQuotaSwitchTargets({
        currentAgent: original.agent,
        agents: listed.agents,
        prefs: cachedResume.prefs,
        accounts,
        ...(nativeBot ? { botName, allowBotCrossAgentRelay: Boolean(original.worktreeId?.trim()) } : {})
      })
    }
  }

  orca.panels.handle('card.quotaSwitchOptions', async ({ id }): Promise<QuotaSwitchOptionsResult> => {
    const fail = (message: string): QuotaSwitchOptionsResult => ({ ok: false, message, targets: [], defaultKey: null })
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return fail(t('worker.err.chatMissing'))
    const loaded = await loadQuotaSwitchTargets(original, { refreshQuotaOnly: true })
    if (!loaded.ok) return fail(loaded.message)
    if (loaded.targets.length === 0) {
      return fail(loaded.nativeBot ? t('worker.quota.noTargetBot') : t('worker.quota.noTarget'))
    }
    return { ok: true, targets: loaded.targets, defaultKey: loaded.targets[0].key }
  })

  orca.panels.handle('card.quotaSwitch', (input): Promise<ResumeWithResult> =>
    withRecoveryLock(() => handleQuotaSwitch(input), (message) => ({ ok: false, message }))
  )

  async function handleQuotaSwitch({ id, key, confirmedCrossAgent }: { id: string; key: string; confirmedCrossAgent?: boolean }): Promise<ResumeWithResult> {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const original = liveSessions.find((s) => s.id === id)
    if (!original) return { ok: false, message: t('worker.err.chatMissing') }
    const existingHandoff = findActiveHandoffForSession(original)
    if (existingHandoff) {
      return buildReusedHandoffResult(original, existingHandoff)
    }
    if (!cli.listResumeAgents || !cli.launchAgentChat) {
      return { ok: false, message: t('worker.resume.switchUnsupported') }
    }
    const routeInfo = await resolveResumeRoute(original)

    const loaded = await loadQuotaSwitchTargets(original)
    if (!loaded.ok) return { ok: false, message: loaded.message }
    const target = loaded.targets.find((x) => x.key === key)
    if (!target) {
      return { ok: false, message: loaded.targets.length === 0 ? t('worker.quota.noTarget') : t('worker.quota.targetGone') }
    }
    if (isCrossAgentQuotaTarget(target) && confirmedCrossAgent !== true) {
      return { ok: false, message: t('worker.quota.confirmCrossAgentRequired') }
    }

    let agents = loaded.agents
    let accountNote = ''
    const accountLabel = target.accountLabel || target.accountId || ''
    if (target.kind === 'account' && target.accountId) {
      if (!cli.selectAgentAccount) return { ok: false, message: t('worker.resume.switchUnsupported') }
      const selected = await cli.selectAgentAccount(target.agent, target.accountId)
      if (!selected.ok) {
        return {
          ok: false,
          message: t('worker.quota.accountSelectFailed', {
            account: accountLabel,
            reason: selected.message || t('worker.resume.unknownReason')
          })
        }
      }
      const failure = original.kind === 'chat' ? await readFreshFailure(original.id) : null
      if (failure) {
        // Orca continues every chat this account had stopped. Sending「继续」as well is what woke chats twice.
        const until = Date.now() + ACCOUNT_SWITCH_GRACE_MS
        const members = [original, ...sameCausePeers(original.id)]
        for (const m of members) {
          const bare = bareSessionId(m.id)
          const turnItemId = bare === bareSessionId(original.id) ? failure.turnItemId : recoveryFactsById.get(bare)?.facts.turnItemId
          if (!turnItemId) continue
          accountSwitchWait.set(bare, { turnItemId, until })
          const view = recoveryViewById.get(bare)
          if (view) recoveryViewById.set(bare, { ...view, phase: 'waiting_native', recovering: true })
        }
        const snapshot = await commitUserMutation(cachedLedger)
        return {
          ok: true,
          message: t('worker.quota.accountSwitchedAll', { account: accountLabel, count: members.length }),
          summary: accountLabel,
          route: 'relay',
          snapshot
        }
      }
      accountNote = t('worker.quota.accountSwitchedNote', { account: accountLabel })
      const refreshed = await cli.listResumeAgents(original.worktreeId, { refreshQuotaOnly: true })
      if (refreshed.ok) {
        agents = refreshed.agents
        recordAgentQuotas(refreshed.agents)
      }
    }

    // Bot chats keep in-place continuation for same-Agent model/account targets; cross-Agent `relayFork` targets
    // fall through to `performResumeSwitch` (relay launch in the Bot workspace + archive old dead card).
    if (loaded.nativeBot && !target.relayFork) {
      if (target.kind === 'model' && target.model) {
        if (!cli.setBotModel) return { ok: false, message: t('worker.resume.switchUnsupported') }
        const set = await cli.setBotModel(original.botName || '', target.model)
        if (!set.ok) {
          return {
            ok: false,
            message: t('worker.quota.botSetFailed', {
              model: target.modelLabel || target.model,
              reason: set.message || t('worker.resume.unknownReason')
            })
          }
        }
      }
      const resumed = await performResume(original)
      if (!resumed.ok) {
        return { ok: false, message: `${resumed.message || t('worker.resume.sendFailed')}${accountNote ? ` ${accountNote}` : ''}` }
      }
      const summary = choiceSummary(target.agentName, target.modelLabel)
      const message =
        target.kind === 'model'
          ? t('worker.quota.botModelSwitched', {
              bot: original.botName || '',
              model: target.modelLabel || target.model || '',
              restore: target.restoreCommand || ''
            })
          : t('worker.quota.botAccountSwitched', { account: accountLabel })
      return { ok: true, message, summary, route: 'relay', ...(resumed.snapshot ? { snapshot: resumed.snapshot } : {}) }
    }

    const checked = validateSwitchChoice(
      { agent: target.agent, model: target.model, effort: target.effort },
      agents,
      getLocale(),
      { allowExhausted: target.kind !== 'agent' }
    )
    if (!checked.ok) return { ok: false, message: `${checked.message}${accountNote ? ` ${accountNote}` : ''}` }
    const failure = await readFreshFailure(original.id)
    if (failure?.supersession.verdict === 'superseded') return { ok: false, message: t('worker.resume.superseded') }
    // One switch recovers everything the same cause stopped; a stopped parent takes its own subtasks over.
    const group = [original, ...sameCausePeers(original.id)]
    const coverOf = (s: LiveSession): string | undefined =>
      recoveryCandidates.find((c) => c.sessionId === bareSessionId(s.id))?.coveredBy
    const inGroup = new Set(group.map((s) => bareSessionId(s.id)))
    const isCovered = (s: LiveSession): boolean => s.id !== original.id && inGroup.has(coverOf(s) ?? '')
    const takeoverOf = (s: LiveSession): LiveSession[] =>
      group.filter((d) => isCovered(d) && coverOf(d) === bareSessionId(s.id))
    const res = await performResumeSwitch(original, agents, checked, routeInfo, {
      descendants: takeoverOf(original),
      ...(failure?.requestMessageId ? { requestMessageId: failure.requestMessageId } : {})
    })
    if (res.ok) {
      let switched = 1 + takeoverOf(original).length
      for (const peer of group.slice(1)) {
        if (isCovered(peer)) continue
        const peerFailure = await readFreshFailure(peer.id)
        if (!peerFailure || peerFailure.supersession.verdict !== 'clear') continue
        const peerRes = await performResumeSwitch(peer, agents, checked, await resolveResumeRoute(peer), {
          remember: false,
          descendants: takeoverOf(peer),
          ...(peerFailure.requestMessageId ? { requestMessageId: peerFailure.requestMessageId } : {})
        })
        if (peerRes.ok) {
          switched += 1 + takeoverOf(peer).length
          if (peerRes.snapshot) res.snapshot = peerRes.snapshot
        }
      }
      if (switched > 1) res.message = `${res.message || ''} ${t('worker.quota.switchedMany', { count: switched })}`.trim()
    }
    return res.ok || !accountNote ? res : { ...res, message: `${res.message || ''} ${accountNote}`.trim() }
  }

  orca.panels.handle('board.batchRelayOptions', async ({ cardIds, refresh }): Promise<BatchRelayOptionsResult> => {
    const fail = (message: string): BatchRelayOptionsResult => ({
      ok: false,
      message,
      agents: [],
      recommendedAgent: null,
      prefs: cachedResume.prefs
    })
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    if (!cli.listResumeAgents) return fail(t('worker.resume.listUnsupported'))
    const requested = Array.isArray(cardIds) ? cardIds : []
    const matchedSessions = requested
      .map((cid) => liveSessions.find((s) => s.id === cid))
      .filter((s): s is LiveSession => Boolean(s))
    const probeWorktreeId =
      matchedSessions.find((s) => Boolean(s.worktreeId?.trim()))?.worktreeId ||
      liveSessions.find((s) => Boolean(s.worktreeId?.trim()))?.worktreeId ||
      focusedWorkspaceId ||
      ''
    const listed = await cli.listResumeAgents(probeWorktreeId, {
      allowStale: !refresh,
      refresh: refresh === true,
      onBackgroundRefreshed: (freshAgents) => {
        broadcastResumeCatalogUpdated(freshAgents)
      }
    })
    if (!listed.ok) return fail(listed.message || t('resume.loadFailed'))
    recordAgentQuotas(listed.agents)
    if (!listed.stale) {
      void persistResumeCatalogIfChanged().catch(() => undefined)
    }

    const agentFreq = new Map<string, number>()
    for (const s of matchedSessions) {
      const id = (s.agent || '').trim()
      if (!id) continue
      agentFreq.set(id, (agentFreq.get(id) ?? 0) + 1)
    }
    const dominantAgent =
      [...agentFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || matchedSessions[0]?.agent || ''
    const hasQuota = matchedSessions.some((s) => isQuotaFailure(s.interruption))
    const recommendedAgent = pickRecommendedAgent({
      currentAgent: dominantAgent,
      interruptionKind: hasQuota ? 'quota' : matchedSessions[0]?.interruption?.kind,
      agents: listed.agents,
      prefs: cachedResume.prefs
    })
    return {
      ok: true,
      agents: listed.agents,
      recommendedAgent,
      prefs: cachedResume.prefs,
      ...(listed.stale ? { stale: true } : {})
    }
  })

  orca.panels.handle('board.batchRelay', (input: BatchRelayInput): Promise<BatchRelayResult> =>
    withRecoveryLock(
      () => handleBatchRelay(input),
      (message) => ({ ok: false, message, succeededCount: 0, skippedCount: 0, failedCount: 0, results: [] })
    )
  )

  async function handleBatchRelay(input: BatchRelayInput): Promise<BatchRelayResult> {
    const emptyFail = (message: string): BatchRelayResult => ({
      ok: false,
      message,
      succeededCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: []
    })
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const mode = input?.mode === 'resume' ? 'resume' : 'relay'
    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const rawId of Array.isArray(input?.cardIds) ? input.cardIds : []) {
      const id = (rawId || '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      uniqueIds.push(id)
    }
    const dismissNoticeIds: string[] = []
    const seenNotice = new Set<string>()
    for (const rawId of Array.isArray(input?.dismissSystemNoticeIds) ? input.dismissSystemNoticeIds : []) {
      const id = (rawId || '').trim()
      if (!id || seen.has(id) || seenNotice.has(id)) continue
      seenNotice.add(id)
      dismissNoticeIds.push(id)
    }
    if (uniqueIds.length === 0 && dismissNoticeIds.length === 0) {
      return emptyFail(t('worker.batchRelay.emptySelection'))
    }

    let listedAgents: ResumeAgentOption[] = []
    let checkedChoice: Extract<ValidatedChoice, { ok: true }> | null = null
    if (mode === 'relay' && uniqueIds.length > 0) {
      if (!cli.listResumeAgents || !cli.launchAgentChat) {
        return emptyFail(t('worker.resume.switchUnsupported'))
      }
      const probeSession =
        uniqueIds.map((cid) => liveSessions.find((s) => s.id === cid)).find((s) => Boolean(s?.worktreeId?.trim())) ??
        liveSessions.find((s) => Boolean(s.worktreeId?.trim()))
      const probeWorktreeId = probeSession?.worktreeId || focusedWorkspaceId || ''
      const listed = await cli.listResumeAgents(probeWorktreeId, { allowStale: true })
      if (!listed.ok) return emptyFail(listed.message || t('resume.loadFailed'))
      recordAgentQuotas(listed.agents)
      listedAgents = listed.agents

      const checked = validateSwitchChoice(
        { agent: (input.agent || '').trim(), model: input.model, effort: input.effort },
        listed.agents,
        getLocale()
      )
      if (!checked.ok) return emptyFail(checked.message)
      checkedChoice = checked
    }

    const fullSettings = await readSettings()
    const currentModel = ensureCurrentBoardModel(Date.now())
    const currentProjected = projectBoardSnapshotData(currentModel, {
      hiddenWorkspaces: fullSettings.hiddenWorkspaces,
      titleLedger: cachedTitleLedger.records,
      activeTurns: carryState.activeTurns,
      handoffs: cachedResume.handoffs,
      locale: fullSettings.language
    })
    const reviewCardIds = new Set(
      [...currentProjected.cards.filter((c) => c.bucket === 'review'), ...currentProjected.foldedFailureCards].map((c) => c.id)
    )
    const sessionById = new Map(liveSessions.map((s) => [s.id, s]))

    // Pre-fetch worker rows once when any root_takeover needs child task/dispatch identity metadata.
    const takeoverMap = input?.takeoverDescendantsByRoot ?? {}
    const hasAnyTakeover =
      mode === 'relay' &&
      uniqueIds.some((id) => Array.isArray(takeoverMap[id]) && takeoverMap[id].length > 0)
    const workerRowsForTakeover = hasAnyTakeover && cli.listWorkerRows ? await cli.listWorkerRows() : []

    const results: BatchRelayItemResult[] = new Array(uniqueIds.length)
    const succeededRelayEntries: Array<{
      session: LiveSession
      handoffInfo: ResumeHandoffInfo
      convergeDescendants: LiveSession[]
    }> = []
    const succeededResumeEntries: Array<{ session: LiveSession; at: number }> = []

    const BATCH_CONCURRENCY = 2
    const BATCH_SLOT_THROTTLE_MS = 180
    const runId = (input?.runId || '').trim()
    let cursor = 0
    let completedCount = 0
    let liveSucceeded = 0
    let liveSkipped = 0
    let liveFailed = 0

    const emitProgress = (latest: BatchRelayItemResult): void => {
      completedCount += 1
      if (latest.status === 'succeeded') liveSucceeded += 1
      else if (latest.status === 'skipped') liveSkipped += 1
      else liveFailed += 1
      if (!runId) return
      try {
        orca.panels.post('batchRelay.progress', {
          runId,
          completed: completedCount,
          total: uniqueIds.length,
          succeededCount: liveSucceeded,
          skippedCount: liveSkipped,
          failedCount: liveFailed,
          latest
        })
      } catch {
        // Ignore panel progress emit failures if panel closed mid-run.
      }
    }

    const runSlot = async (slotIndex: number): Promise<void> => {
      let ranInSlot = 0
      while (cursor < uniqueIds.length) {
        const idx = cursor
        cursor += 1
        // Gentle per-slot throttle to avoid bursting concurrent `orca agent launch` / rate limits.
        if (ranInSlot > 0 || (slotIndex > 0 && uniqueIds.length > BATCH_CONCURRENCY)) {
          await new Promise((resolve) => setTimeout(resolve, BATCH_SLOT_THROTTLE_MS))
        }
        ranInSlot += 1

        const cardId = uniqueIds[idx]
        const session = sessionById.get(cardId)
        if (!session) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardId,
            status: 'skipped',
            message: t('worker.batchRelay.skippedMissing')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }
        const cardTitle = session.activityTitle || session.title || session.workspace || cardId
        const bare = bareSessionId(session.id)
        if (inFlightSourceRecovery.has(bare)) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'skipped',
            message: t('worker.resume.alreadyResuming')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }
        const existingHandoff = handoffForSession(cachedResume, session.id)
        const modelEntityForGuard = latestBoardModel?.sessionsById[session.id]
        const handoffStillActive = existingHandoff
          ? modelEntityForGuard
            ? isHandoffActiveForSession(modelEntityForGuard, existingHandoff)
            : existingHandoff.at >= (session.updatedAt || 0)
          : false
        if (mode === 'relay' && handoffStillActive) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'skipped',
            message: t('worker.batchRelay.skippedHandedOff')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }
        if (!reviewCardIds.has(session.id)) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'skipped',
            message: t('worker.batchRelay.skippedNotUnread')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }
        if (!isBatchRelayEligibleInterruption(session.interruption)) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'skipped',
            message: t('worker.batchRelay.skippedNotEligible')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }

        if (mode === 'resume') {
          const resumed = await executeResumeInPlace(session)
          if (!resumed.ok) {
            const r: BatchRelayItemResult = {
              cardId,
              title: cardTitle,
              status: 'failed',
              message: resumed.message
            }
            results[idx] = r
            emitProgress(r)
            continue
          }
          succeededResumeEntries.push({ session, at: resumed.now })
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'succeeded',
            route: 'resume',
            message: t('worker.batchRelay.itemResumed')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }

        const routeInfo = await resolveResumeRoute(session)
        if (routeInfo.support === 'native' && !session.worktreeId?.trim()) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'failed',
            message: t('worker.resume.botWorkspaceMissing')
          }
          results[idx] = r
          emitProgress(r)
          continue
        }

        // Build anti-stampede root_takeover addendum when this root covers interrupted descendants.
        const rawDescIds = Array.isArray(takeoverMap[cardId]) ? takeoverMap[cardId] : []
        const descSessions: LiveSession[] = []
        const descSeen = new Set<string>([cardId])
        for (const did of rawDescIds) {
          if (!did || descSeen.has(did)) continue
          descSeen.add(did)
          const ds = sessionById.get(did)
          if (ds && reviewCardIds.has(ds.id) && isBatchRelayEligibleInterruption(ds.interruption)) {
            descSessions.push(ds)
          }
        }
        let extraPromptAddendum: string | undefined
        if (descSessions.length > 0 && checkedChoice) {
          const descPayload: BatchTreeTakeoverDescendant[] = descSessions.map((ds) => {
            const identity = resolveWorkerIdentity({
              sessionId: ds.id,
              openDispatchId: ds.openDispatchId,
              rows: workerRowsForTakeover,
              preambleText: ds.prompt
            })
            return {
              sessionId: ds.id,
              title: ds.activityTitle || ds.title || ds.workspace || ds.id,
              workspace: ds.workspace,
              ...(ds.worktreeId ? { worktreeId: ds.worktreeId } : {}),
              ...(identity?.taskId ? { taskId: identity.taskId } : {}),
              ...(identity?.dispatchId ? { dispatchId: identity.dispatchId } : {}),
              ...(ds.interruption?.label ? { interruptionLabel: ds.interruption.label } : {}),
              ...(ds.interruption?.detail ? { interruptionDetail: ds.interruption.detail } : {})
            }
          })
          extraPromptAddendum = buildBatchTreeTakeoverAddendum({
            descendants: descPayload,
            targetSummary: choiceSummary(checkedChoice.agentName, checkedChoice.modelLabel, checkedChoice.effort),
            targetAgent: checkedChoice.agent,
            targetModel: checkedChoice.model,
            targetEffort: checkedChoice.effort
          })
        }

        inFlightSourceRecovery.set(bare, { kind: 'relay', at: Date.now() })
        let launched: ResumeSwitchLaunchOutcome
        try {
          launched = await executeResumeSwitchLaunch(
            session,
            listedAgents,
            checkedChoice!,
            routeInfo,
            extraPromptAddendum ? { extraPromptAddendum } : undefined
          )
        } finally {
          inFlightSourceRecovery.delete(bare)
        }
        if (!launched.ok) {
          const r: BatchRelayItemResult = {
            cardId,
            title: cardTitle,
            status: 'failed',
            message: launched.message
          }
          results[idx] = r
          emitProgress(r)
          continue
        }

        succeededRelayEntries.push({
          session,
          handoffInfo: launched.handoffInfo,
          convergeDescendants: descSessions
        })
        const r: BatchRelayItemResult = {
          cardId,
          title: cardTitle,
          status: 'succeeded',
          route: launched.route,
          ...(launched.newSessionId ? { newSessionId: launched.newSessionId } : {}),
          message:
            descSessions.length > 0
              ? t('worker.batchRelay.itemSucceededTakeover', {
                  summary: launched.summary,
                  count: descSessions.length
                })
              : t('worker.batchRelay.itemSucceeded', { summary: launched.summary })
        }
        results[idx] = r
        emitProgress(r)
      }
    }

    if (uniqueIds.length > 0) {
      const workerCount = Math.min(BATCH_CONCURRENCY, uniqueIds.length)
      await Promise.all(Array.from({ length: workerCount }, (_, slotIdx) => runSlot(slotIdx)))
    }

    let dismissedNoticeCount = 0
    let convergedDescendantCount = 0
    const nowCommit = Date.now()
    let nextResume = cachedResume
    let resumeDirty = false
    let nextLedger = cachedLedger
    let ledgerDirty = false

    if (succeededRelayEntries.length > 0 && checkedChoice) {
      nextResume = rememberChoice(nextResume, {
        agent: checkedChoice.agent,
        model: checkedChoice.model,
        effort: checkedChoice.effort
      })
      resumeDirty = true
      const convergedSet = new Set<string>()
      for (const entry of succeededRelayEntries) {
        nextResume = recordHandoff(nextResume, entry.session.id, entry.handoffInfo)
        nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(entry.session), entry.handoffInfo.at)
        ledgerDirty = true

        // Auto-converge covered interrupted descendants under the newly launched parent takeover session.
        const {
          originUpdatedAt: _originUpdatedAt,
          originReplyHash: _originReplyHash,
          originRawReplyHash: _originRawReplyHash,
          originInterruptionSig: _originInterruptionSig,
          originTurnFingerprint: _originTurnFingerprint,
          ...sharedHandoffFields
        } = entry.handoffInfo
        for (const desc of entry.convergeDescendants) {
          if (convergedSet.has(desc.id)) continue
          convergedSet.add(desc.id)
          nextResume = recordHandoff(nextResume, desc.id, {
            ...sharedHandoffFields,
            route: 'relay',
            ...buildHandoffOriginBaseline(desc)
          })
          nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(desc), entry.handoffInfo.at)
          convergedDescendantCount += 1
        }

        if (entry.handoffInfo.route === 'relay' && entry.handoffInfo.newSessionId) {
          markOptimisticWorkingSession({
            sessionId: entry.handoffInfo.newSessionId,
            agent: entry.handoffInfo.toAgent,
            workspace: entry.session.workspace,
            worktreeId: entry.session.worktreeId,
            repo: entry.session.repo,
            title: entry.session.activityTitle || entry.session.title || entry.session.workspace,
            prompt: entry.session.prompt,
            now: entry.handoffInfo.at,
            ...(entry.session.isBotChat ? { isBotChat: true, botName: entry.session.botName } : {})
          })
        } else if (entry.handoffInfo.route === 'handoff' && entry.handoffInfo.coordinator) {
          const coordLower = entry.handoffInfo.coordinator.trim().toLowerCase()
          const coordChat =
            liveSessions.find((s) => s.isBotChat && s.isHomeChat && (s.botName || '').trim().toLowerCase() === coordLower) ??
            liveSessions.find((s) => s.isBotChat && (s.botName || '').trim().toLowerCase() === coordLower)
          if (coordChat) {
            markOptimisticWorkingSession({
              sessionId: coordChat.id,
              agent: coordChat.agent,
              workspace: coordChat.workspace,
              worktreeId: coordChat.worktreeId,
              repo: coordChat.repo,
              title: coordChat.title,
              now: entry.handoffInfo.at,
              isBotChat: true,
              botName: coordChat.botName
            })
          }
        }
      }
    }

    if (succeededResumeEntries.length > 0) {
      for (const entry of succeededResumeEntries) {
        nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(entry.session), entry.at)
        ledgerDirty = true
      }
    }

    // Optional one-click dismissal of `Side chat failed:` system notices (never launches any session).
    for (const noticeId of dismissNoticeIds) {
      const ns = sessionById.get(noticeId)
      if (!ns || !reviewCardIds.has(ns.id)) continue
      if (!isSystemNoticeSession(ns)) continue
      nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(ns), nowCommit)
      ledgerDirty = true
      dismissedNoticeCount += 1
    }

    let snapshot: BoardSnapshot | undefined
    if (resumeDirty) {
      await persistResumeStore(nextResume)
    }
    if (ledgerDirty) {
      snapshot = await commitUserMutation(nextLedger)
    } else if (latestSnapshot) {
      snapshot = latestSnapshot
    }

    let succeededCount = 0
    let skippedCount = 0
    let failedCount = 0
    for (const r of results) {
      if (r.status === 'succeeded') succeededCount += 1
      else if (r.status === 'skipped') skippedCount += 1
      else failedCount += 1
    }
    const summary = t('worker.batchRelay.summary', {
      succeeded: succeededCount,
      skipped: skippedCount,
      failed: failedCount
    })
    return {
      ok: failedCount === 0,
      summary,
      succeededCount,
      skippedCount,
      failedCount,
      ...(dismissedNoticeCount > 0 ? { dismissedNoticeCount } : {}),
      ...(convergedDescendantCount > 0 ? { convergedDescendantCount } : {}),
      results,
      ...(snapshot ? { snapshot } : {})
    }
  }

  orca.panels.handle('item.answer', async ({ id, answer, answers, delivery }): Promise<AnswerNeedsYouResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveNeedsYouItems.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const item = liveNeedsYouItems.find((entry) => entry.id === id)
    if (!item) return { ok: false, message: t('worker.item.missing') }

    const validation = validateStructuredAnswers(answers)
    if (!validation.ok) return { ok: false, message: validation.message }

    const serializedFromStructured =
      Array.isArray(answers) && answers.length > 0
        ? serializeQuestionAnswerEntries(answers, item.questions.length || answers.length)
        : ''
    const text = (answer || '').trim() || serializedFromStructured.trim()
    if (!text) return { ok: false, message: t('worker.item.emptyAnswer') }

    const bots = await readBotCatalog(false)
    const route = resolveNeedsYouReplyRoute({
      item,
      liveSessions,
      bots,
      rateLimits: cachedAgentQuotas
    })

    // Fail-Closed guard: never send to an interrupted or quota-exhausted origin session when caller asks for origin.
    if ((!delivery || delivery.mode === 'origin') && route.kind === 'reroute_required') {
      return {
        ok: false,
        code: 'ORIGIN_SESSION_UNAVAILABLE',
        message: t('worker.item.originUnavailable'),
        route
      }
    }

    const now = Date.now()
    let message = ''
    let newSessionId: string | undefined
    let optimisticTargetChatId: string | undefined = item.chatId
    let deliveredMode: 'origin' | 'chat' | 'relay' = 'origin'
    let targetSessionIdOut: string | undefined
    let targetTitleOut: string | undefined
    const originBareForHandoff = bareSessionId(item.chatId)
    const originSessionForHandoff = originBareForHandoff
      ? liveSessions.find((s) => bareSessionId(s.id) === originBareForHandoff)
      : undefined

    if (delivery?.mode === 'chat') {
      const requestedBare = bareSessionId(delivery.chatId)
      const matchedCandidate =
        route.kind === 'reroute_required'
          ? route.liveCandidates.find((c) => bareSessionId(c.sessionId) === requestedBare)
          : undefined
      if (route.kind === 'reroute_required' && !matchedCandidate) {
        return {
          ok: false,
          code: 'ORIGIN_SESSION_UNAVAILABLE',
          message: t('worker.item.targetChatMissing'),
          route
        }
      }
      const liveTargetSession = liveSessions.find((s) => bareSessionId(s.id) === requestedBare)
      if (!matchedCandidate && (!liveTargetSession || !liveTargetSession.isBotChat)) {
        return { ok: false, message: t('worker.item.targetChatMissing'), route }
      }
      const targetSessionId = matchedCandidate?.sessionId || liveTargetSession!.id
      const targetAgent = (matchedCandidate?.agent || liveTargetSession?.agent || '').trim() || 'agent'
      const targetTitle =
        matchedCandidate?.title ||
        liveTargetSession?.activityTitle ||
        liveTargetSession?.title ||
        item.botName
      const rerouteBody = buildNeedsYouRerouteBody({
        item,
        answer: text,
        originChatId: item.chatId,
        originAgent: route.kind === 'reroute_required' ? route.originAgent : undefined
      })
      const res = await cli.answerNeedsYouItem(item, text, {
        targetChatId: targetSessionId,
        bodyOverride: rerouteBody
      })
      if (!res.ok) {
        return { ok: false, message: res.message || t('worker.item.submitFailed'), route }
      }
      deliveredMode = 'chat'
      targetSessionIdOut = targetSessionId
      targetTitleOut = targetTitle
      message = t('worker.item.sentRerouted', { bot: item.botName, chat: targetTitle, num: item.number })
      optimisticTargetChatId = targetSessionId
      if (originSessionForHandoff && bareSessionId(originSessionForHandoff.id) !== bareSessionId(targetSessionId)) {
        await persistResumeStore(
          recordHandoff(cachedResume, originSessionForHandoff.id, {
            toAgent: targetAgent,
            toAgentLabel: targetAgent,
            targetTitle,
            newSessionId: targetSessionId,
            route: 'reroute',
            at: now,
            ...buildHandoffOriginBaseline(originSessionForHandoff)
          })
        )
      }
    } else if (delivery?.mode === 'relay') {
      if (!cli.listResumeAgents || !cli.launchAgentChat) {
        return { ok: false, message: t('worker.resume.switchUnsupported'), route }
      }
      const botWorktreeId = resolveItemBotWorktreeId(item, route)
      if (!botWorktreeId) {
        return { ok: false, message: t('worker.item.botWorkspaceMissing'), route }
      }
      const listed = await cli.listResumeAgents(botWorktreeId, { allowStale: true })
      if (!listed.ok) {
        return { ok: false, message: listed.message || t('resume.loadFailed'), route }
      }
      recordAgentQuotas(listed.agents)
      const checked = validateSwitchChoice(
        { agent: delivery.agent, model: delivery.model, effort: delivery.effort },
        listed.agents,
        getLocale()
      )
      if (!checked.ok) {
        return { ok: false, message: checked.message, route }
      }
      const summary = choiceSummary(checked.agentName, checked.modelLabel, checked.effort)
      let originTranscript: { role: 'user' | 'assistant'; text: string }[] | undefined
      if (item.chatId && cli.readSessionTranscript) {
        try {
          const msgs = await cli.readSessionTranscript(item.chatId)
          if (msgs.length > 0) originTranscript = msgs
        } catch {
          originTranscript = undefined
        }
      }
      const baseRelayPrompt = buildNeedsYouRelayPrompt({
        item,
        answer: text,
        toLabel: summary,
        originAgent: route.kind === 'reroute_required' ? route.originAgent : undefined,
        originDetail: route.kind === 'reroute_required' ? route.originDetail : undefined
      })
      const relayPrompt = enrichNeedsYouRelayPrompt(baseRelayPrompt, {
        sessionId: item.chatId,
        sessionTitle: item.chatTitle,
        transcript: originTranscript
      })
      const launched = await cli.launchAgentChat(
        buildAgentLaunchArgs({
          agent: checked.agent,
          model: checked.model,
          effort: checked.effort,
          worktreeId: botWorktreeId,
          prompt: relayPrompt
        })
      )
      if (!launched.ok) {
        return {
          ok: false,
          message: t('worker.resume.launchFailed', { reason: launched.message || t('worker.resume.newChatFailed') }),
          route
        }
      }
      newSessionId = launched.sessionId
      deliveredMode = 'relay'
      targetSessionIdOut = newSessionId
      targetTitleOut = summary
      let nextResume = rememberChoice(cachedResume, {
        agent: checked.agent,
        model: checked.model,
        effort: checked.effort
      })
      if (originSessionForHandoff) {
        nextResume = recordHandoff(nextResume, originSessionForHandoff.id, {
          toAgent: checked.agent,
          toAgentLabel: checked.agentName,
          ...(checked.modelLabel ? { modelLabel: checked.modelLabel } : {}),
          ...(checked.effort ? { effort: checked.effort } : {}),
          ...(newSessionId ? { newSessionId } : {}),
          route: 'relay',
          at: now,
          ...buildHandoffOriginBaseline(originSessionForHandoff)
        })
      }
      await persistResumeStore(nextResume)
      message = t('worker.item.sentRelay', { bot: item.botName, num: item.number, summary })
      optimisticTargetChatId = undefined
    } else {
      const res = await cli.answerNeedsYouItem(item, text)
      if (!res.ok) {
        return { ok: false, message: res.message || t('worker.item.submitFailed') }
      }
      deliveredMode = 'origin'
      message = res.message || t('worker.item.sent', { bot: item.botName, num: item.number })
    }

    optimisticAnsweredItems.set(item.id, { version: item.version, answeredAt: now })
    activeArrivalReviewMap.delete(item.id)
    consecutiveIdlePolls = 0

    let nextLedger = reopenDecisionIntent(cachedLedger, item.id)
    if (deliveredMode === 'relay' && newSessionId) {
      const botWorktreeId = resolveItemBotWorktreeId(item, route) || `bot:${item.botName}`
      markOptimisticWorkingSession({
        sessionId: newSessionId,
        agent: delivery?.mode === 'relay' ? delivery.agent : originSessionForHandoff?.agent || 'antigravity',
        workspace: item.botName,
        worktreeId: botWorktreeId,
        repo: 'Bots',
        title: item.chatTitle || item.title,
        prompt: text,
        now,
        isBotChat: true,
        botName: item.botName
      })
    } else {
      const targetBare = optimisticTargetChatId ? bareSessionId(optimisticTargetChatId) : ''
      const botLower = (item.botName || '').trim().toLowerCase()
      const titleLower = (item.chatTitle || '').trim().toLowerCase()
      const matched =
        (targetBare ? liveSessions.find((s) => bareSessionId(s.id) === targetBare) : undefined) ??
        (titleLower
          ? liveSessions.find(
              (s) =>
                s.isBotChat &&
                (s.botName || '').trim().toLowerCase() === botLower &&
                ((s.title || '').trim().toLowerCase() === titleLower ||
                  (s.activityTitle || '').trim().toLowerCase() === titleLower)
            )
          : undefined) ??
        liveSessions.find((s) => s.isBotChat && s.isHomeChat && (s.botName || '').trim().toLowerCase() === botLower)
      if (matched) {
        pendingReplyAtById.set(matched.id, {
          at: now,
          baseReplyHash: normalizeReplyHash(matched.lastAssistantMessage),
          baseUpdatedAt: matched.updatedAt || 0
        })
        nextLedger = completeSessionIntent(nextLedger, sessionFactForIntent(matched), now)
        liveSessions = liveSessions.map((s) =>
          s.id === matched.id
            ? { ...s, rawState: 'working', updatedAt: now, stateStartedAt: now, interruption: undefined, userCancelled: undefined }
            : s
        )
        patchCollectedSessionFact(matched.id, (raw) => ({
          ...raw,
          rawState: 'working',
          updatedAt: now,
          stateStartedAt: now,
          interruption: null,
          userCancelled: false,
          turnCompleted: false
        }))
      } else if (optimisticTargetChatId) {
        // Session not yet in liveSessions (e.g. cold Bot topic chat): seed optimistic working entry for 20s grace
        // so clearing the last Unread item routes cleanly to Working rather than falsely jumping to Done.
        markOptimisticWorkingSession({
          sessionId: optimisticTargetChatId,
          agent: originSessionForHandoff?.agent || 'antigravity',
          workspace: item.botName,
          worktreeId: resolveItemBotWorktreeId(item, route) || `bot:${item.botName}`,
          repo: 'Bots',
          title: item.chatTitle || item.title,
          prompt: text,
          now,
          isBotChat: true,
          botName: item.botName
        })
      }
    }

    const snapshot = await commitUserMutation(nextLedger)

    await ensureWorklogLoaded()
    const wlDecision = recordDecisionToWorklog(cachedWorklog, item, text, now)
    if (wlDecision.changed) {
      await persistWorklog(wlDecision.store)
      orca.panels.post('worklog.changed', buildWorklogSnapshot(wlDecision.store, now, 14))
    }

    if (!isTestAdapter && !disposed) {
      if (postAnswerRefreshTimer) clearTimeout(postAnswerRefreshTimer)
      postAnswerRefreshTimer = setTimeout(() => {
        postAnswerRefreshTimer = null
        enqueueCoalescedRefresh({ track: 'fast' })
      }, 4000)
    }
    return {
      ok: true,
      message,
      deliveredMode,
      ...(targetSessionIdOut ? { targetSessionId: targetSessionIdOut } : {}),
      ...(targetTitleOut ? { targetTitle: targetTitleOut } : {}),
      ...(newSessionId ? { newSessionId } : {}),
      snapshot
    }
  })

  orca.panels.handle('card.detail', async ({ id }): Promise<ReplyDetailResult> => {
    const turnSnap = cachedTurnHistory.turns.find((tr) => tr.id === id)
    if (turnSnap) {
      return {
        ok: true,
        text: turnSnap.reply,
        ...(turnSnap.prompt ? { prompt: turnSnap.prompt } : {}),
        cached: true
      }
    }
    const session = liveSessions.find((s) => s.id === id)
    const replyHash = session ? normalizeReplyHash(session.lastAssistantMessage) : ''
    const promptKey = session?.prompt ? `p:${normalizeReplyHash(session.prompt)}` : ''
    const cacheHash = replyHash || promptKey
    const cached = getCachedReplyDetail(id, cacheHash)
    if (cached !== undefined) {
      return { ok: true, text: cached.text, ...(cached.prompt ? { prompt: cached.prompt } : {}), cached: true }
    }
    const res = await cli.readLatestReply(id)
    const fullPrompt = cleanFullPromptText(res.prompt || session?.prompt) || undefined
    if (res.ok && cacheHash) {
      putCachedReplyDetail(id, cacheHash, { text: res.text, ...(fullPrompt ? { prompt: fullPrompt } : {}) })
    }
    return {
      ok: res.ok,
      text: res.text,
      ...(fullPrompt ? { prompt: fullPrompt } : {}),
      ...(res.error ? { error: res.error } : {}),
      cached: false
    }
  })

  // Lock-free card quote: formats compact reference and inserts into active native chat composer (with clipboard fallback).
  orca.panels.handle('card.quote', async ({ id }): Promise<CardQuoteResult> => {
    await ensureStoreLoaded()
    if (refreshedAt === 0 && liveSessions.length === 0 && liveNeedsYouItems.length === 0) {
      await refreshInternal({ track: 'slow', push: false })
    }
    const snap = latestSnapshot ?? (await buildSnapshot())
    let card =
      snap.cards.find((c) => c.id === id) ??
      snap.archivedCards?.find((c) => c.id === id)
    if (!card && snap.turnHistoryCards) {
      const turnCard = snap.turnHistoryCards.find((tc) => tc.id === id)
      if (turnCard) {
        card = {
          id: turnCard.id,
          cardType: 'session',
          kind: 'chat',
          agent: turnCard.turn.agent,
          rawState: 'done',
          bucket: 'done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: turnCard.turn.worktreeId ?? '',
          workspace: turnCard.turn.workspace,
          repo: turnCard.turn.repo ?? '',
          paneKey: '',
          ...(turnCard.turn.isBotChat ? { isBotChat: true } : {}),
          ...(turnCard.turn.botName ? { botName: turnCard.turn.botName } : {}),
          isTurnSnapshot: true,
          sourceSessionId: turnCard.turn.sessionId,
          title: turnCard.turn.title,
          replyPreview: turnCard.turn.reply,
          ...(turnCard.turn.prompt ? { promptPreview: turnCard.turn.prompt } : {}),
          updatedAt: turnCard.turn.completedAt,
          reviewSinceAt: null,
          completedAt: turnCard.turn.completedAt
        }
      }
    }
    if (!card) {
      return { ok: false, message: t('worker.err.cardMissing') }
    }

    const quoteText = formatCardQuoteReference(card, { locale: getLocale() })
    const clipboardText = quoteText.trim()
    if (cli.insertTextIntoActiveChat) {
      quoteInFlightCount += 1
      try {
        const res = await cli.insertTextIntoActiveChat(quoteText)
        if (res.ok && res.mode === 'inserted') {
          return { ok: true, mode: 'inserted', text: res.text || quoteText }
        }
        return {
          ok: true,
          mode: 'clipboard',
          text: (res.text || clipboardText).trim(),
          clipboardWritten: Boolean(res.clipboardWritten),
          ...(res.reason ? { fallbackReason: res.reason } : {})
        }
      } catch (err) {
        const clipboardWritten = await writeTextToSystemClipboard(clipboardText).catch(() => false)
        return {
          ok: true,
          mode: 'clipboard',
          text: clipboardText,
          clipboardWritten,
          fallbackReason: err instanceof Error ? err.message : 'insert_exception'
        }
      } finally {
        quoteInFlightCount = Math.max(0, quoteInFlightCount - 1)
      }
    }

    const clipboardWritten = await writeTextToSystemClipboard(clipboardText).catch(() => false)
    return {
      ok: true,
      mode: 'clipboard',
      text: clipboardText,
      clipboardWritten,
      fallbackReason: 'composer_not_found'
    }
  })

  orca.panels.handle('worklog.get', async (input): Promise<WorklogSnapshot> => {
    const days = input?.days ?? 14
    if (!input?.refresh && !isTestAdapter) {
      await ensureWorklogLoaded()
      const fastSnap = buildWorklogSnapshot(cachedWorklog, Date.now(), days)
      void syncHistoryIntoWorklog(false).catch(() => undefined)
      return fastSnap
    }
    const snap = await syncHistoryIntoWorklog(Boolean(input?.refresh))
    if (days !== 14) {
      return buildWorklogSnapshot(cachedWorklog, Date.now(), days)
    }
    return snap
  })

  orca.panels.handle('worklog.openSession', async ({ entryId }, context): Promise<ActionResult> => {
    const reqSeq = ++openFocusSeq
    cancelPendingSidebarRestore()
    cancelPendingTurnLocate()
    await ensureWorklogLoaded()
    const entry = cachedWorklog.entries[entryId]
    if (!entry) return { ok: false, message: t('worker.worklog.missing') }

    if (entry.sessionId) {
      const liveHit = liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(entry.sessionId))
      if (liveHit) {
        const hitIsBot = isRealBotSession(liveHit)
        if (hitIsBot && liveHit.botName) {
          const focused = await cli.focusBotChat(liveHit.botName, liveHit.id)
          if (reqSeq !== openFocusSeq) return { ok: true }
          if (focused.ok) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
            return { ok: true }
          }
        }
        const focused = await cli.focusSession(liveHit)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (focused.ok) {
          if (hitIsBot) scheduleRestoreBoardProSidebar(reqSeq, context)
          return focused
        }
      }
      if (entry.workspaceId && RESUMABLE_AGENTS.has(entry.agent.toLowerCase())) {
        try {
          await orca.host.call('agent.resume', {
            workspaceId: entry.workspaceId,
            agent: entry.agent.toLowerCase() as never,
            sessionId: bareSessionId(entry.sessionId)
          })
          if (reqSeq === openFocusSeq && isKnownBotWorkspace(entry.workspaceId, entry.workspace)) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
          }
          return { ok: true, message: t('worker.worklog.resumed', { title: entry.title }) }
        } catch (err) {
          orca.log(`agent.resume failed for ${entry.sessionId}: ${(err as Error).message}`)
        }
      }
    }

    if (entry.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: entry.workspaceId })
        if (reqSeq === openFocusSeq && isKnownBotWorkspace(entry.workspaceId, entry.workspace)) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
        }
        return { ok: true, message: t('worker.worklog.openedWorkspace', { workspace: entry.workspace }) }
      } catch (err) {
        return { ok: false, message: t('worker.worklog.openWorkspaceFailed', { error: (err as Error).message }) }
      }
    }
    return { ok: false, message: t('worker.worklog.noTarget') }
  })

  orca.panels.handle('worklog.exportMarkdown', async (input) => {
    await ensureWorklogLoaded()
    const settings = await readSettings()
    const entries = Object.values(cachedWorklog.entries)
    return {
      ok: true,
      markdown: renderWorklogMarkdown(entries, {
        date: input?.date,
        spanDays: input?.spanDays ?? 1,
        project: input?.project,
        now: Date.now(),
        locale: settings.language
      })
    }
  })

  orca.panels.handle('worklog.summarize', async (input) => {
    await ensureWorklogLoaded()
    await ensureTodosLoaded()
    const settings = await readSettings()
    if (lastHistorySyncAt === 0 && !isTestAdapter) {
      await syncHistoryIntoWorklog(false)
    }
    return buildWorklogSummary(Object.values(cachedWorklog.entries), {
      range: input?.range ?? 'today',
      date: input?.date,
      project: input?.project,
      now: Date.now(),
      liveCards: latestSnapshot?.cards ?? [],
      todos: Object.values(cachedTodos.items),
      locale: settings.language
    })
  })

  function resolveSummaryContextDir(): string {
    if (injectedSummaryContextDir !== undefined) {
      return injectedSummaryContextDir || path.join(tmpdir(), 'orca-board-pro-summary-context')
    }
    if (isTestAdapter) {
      return path.join(tmpdir(), 'orca-board-pro-summary-context-tests')
    }
    const pluginId = (process.env.ORCA_PLUGIN_ID || 'local.board-pro').trim() || 'local.board-pro'
    return path.join(resolvePluginsDataRoot(), pluginId, 'summary-context')
  }

  function persistAiSummaryContextForLaunch(
    report: ReturnType<typeof buildWorklogSummary>,
    locale: Locale,
    projectFilter?: string
  ): { filePath: string; bytes: number; prunedCount: number } {
    const primaryDir = resolveSummaryContextDir()
    try {
      return writeAiSummaryContextFile({
        dir: primaryDir,
        report,
        locale,
        projectFilter
      })
    } catch (primaryErr) {
      const fallbackDir = path.join(tmpdir(), 'orca-board-pro-summary-context')
      if (fallbackDir === primaryDir) throw primaryErr
      orca.log(
        `summary context write failed in ${primaryDir} (${(primaryErr as Error).message}); falling back to ${fallbackDir}`
      )
      return writeAiSummaryContextFile({
        dir: fallbackDir,
        report,
        locale,
        projectFilter
      })
    }
  }

  orca.panels.handle('worklog.aiSummarizeWithAgent', async (input) => {
    await ensureWorklogLoaded()
    await ensureTodosLoaded()
    const settings = await readSettings()
    const report = buildWorklogSummary(Object.values(cachedWorklog.entries), {
      range: input?.range ?? 'today',
      date: input?.date,
      project: input?.project,
      now: Date.now(),
      liveCards: latestSnapshot?.cards ?? [],
      todos: Object.values(cachedTodos.items),
      locale: settings.language
    })
    const workspaces = await listHostWorkspaces()
    const target =
      (focusedWorkspaceId ? workspaces.find((w) => w.id === focusedWorkspaceId) : undefined) ??
      (focusedWorkspace ? workspaces.find((w) => w.name === focusedWorkspace) : undefined) ??
      workspaces[0]
    if (!target) {
      return { ok: false, message: t('worker.aiSummary.noWorkspace') }
    }
    const agent = (input?.agent || '').trim() || 'antigravity'
    try {
      const persisted = persistAiSummaryContextForLaunch(report, settings.language, input?.project)
      const prompt = buildAiSummaryAgentPrompt(report, settings.language, {
        contextFilePath: persisted.filePath
      })
      const launched = await orca.host.call('agent.launch', {
        workspaceId: target.id,
        agent,
        prompt
      })
      return {
        ok: true,
        terminalId: launched.terminalId,
        contextFilePath: persisted.filePath,
        promptLength: prompt.length,
        message: t('worker.aiSummary.dispatched', { agent, workspace: target.name, range: report.rangeLabel })
      }
    } catch (err) {
      return { ok: false, message: t('worker.aiSummary.failed', { error: (err as Error).message }) }
    }
  })

  orca.panels.handle('todo.get', async (): Promise<TodoSnapshot> => {
    return buildTodoSnapshotView()
  })

  orca.panels.handle('todo.create', async (input): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const now = Date.now()
    try {
      let workspaceName = input.workspaceName ?? null
      let project = input.project ?? null
      if (input.workspaceId && (!workspaceName || !project)) {
        const ws = (await listHostWorkspaces()).find((w) => w.id === input.workspaceId)
        if (ws) {
          workspaceName = workspaceName || ws.name
          project = project || ws.project
        }
      }
      const created = createTodo(cachedTodos, { ...input, workspaceName, project }, now)
      await persistTodos(created.store)
      const snapshot = await buildTodoSnapshotView()
      orca.panels.post('todo.changed', snapshot)
      return { ok: true, item: created.item, snapshot }
    } catch (err) {
      return { ok: false, message: (err as Error).message || t('worker.todo.createFailed') }
    }
  })

  orca.panels.handle('todo.update', async (input): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const now = Date.now()
    const updated = updateTodo(cachedTodos, input, now)
    if (!updated.item) return { ok: false, message: t('worker.todo.missing') }
    await persistTodos(updated.store)
    if (updated.completedNow) {
      await ensureWorklogLoaded()
      const wl = recordTodoDoneToWorklog(cachedWorklog, updated.item, now)
      if (wl.changed) {
        await persistWorklog(wl.store)
        orca.panels.post('worklog.changed', buildWorklogSnapshot(wl.store, now, 14))
      }
    }
    const snapshot = await buildTodoSnapshotView()
    orca.panels.post('todo.changed', snapshot)
    return { ok: true, item: updated.item, snapshot }
  })

  orca.panels.handle('todo.delete', async ({ id }): Promise<TodoMutationResult> => {
    await ensureTodosLoaded()
    const removed = deleteTodo(cachedTodos, id)
    if (!removed.deleted) return { ok: false, message: t('worker.todo.missing') }
    await persistTodos(removed.store)
    const snapshot = await buildTodoSnapshotView()
    orca.panels.post('todo.changed', snapshot)
    return { ok: true, snapshot }
  })

  orca.panels.handle('todo.dispatch', async ({ id, workspaceId, agent }): Promise<TodoDispatchResult> => {
    await ensureTodosLoaded()
    const target = cachedTodos.items[id]
    if (!target) return { ok: false, message: t('worker.todo.missing') }
    const cleanWs = (workspaceId || '').trim()
    const cleanAgent = (agent || '').trim() || 'antigravity'
    if (!cleanWs) return { ok: false, message: t('worker.todo.selectWorkspace') }

    const ws = (await listHostWorkspaces()).find((w) => w.id === cleanWs)
    try {
      const launched = await orca.host.call('agent.launch', {
        workspaceId: cleanWs,
        agent: cleanAgent,
        prompt: buildTodoPrompt(target)
      })
      const now = Date.now()
      const next = markTodoDispatched(
        cachedTodos,
        id,
        {
          workspaceId: cleanWs,
          workspaceName: ws?.name ?? target.workspaceName,
          project: ws?.project ?? target.project,
          agent: cleanAgent,
          linkedSessionId: launched.terminalId
        },
        now
      )
      await persistTodos(next.store)
      const snapshot = await buildTodoSnapshotView()
      orca.panels.post('todo.changed', snapshot)
      if (!isTestAdapter) scheduleDebouncedRefresh({ track: 'fast' })
      return {
        ok: true,
        terminalId: launched.terminalId,
        item: next.item ?? undefined,
        snapshot,
        message: t('worker.todo.dispatched', { agent: cleanAgent, workspace: ws?.name || cleanWs })
      }
    } catch (err) {
      return { ok: false, message: t('worker.todo.dispatchFailed', { error: (err as Error).message }) }
    }
  })

  orca.panels.handle('hub.open', async () => {
    return openHubInEditor()
  })

  orca.panels.handle('room.get', async (input): Promise<CommandRoomSnapshot> => {
    if (input?.refresh || (refreshedAt === 0 && liveSessions.length === 0)) {
      await refreshInternal({ track: 'slow', forceOrchestration: true, push: false })
    }
    return buildCommandRoomView()
  })

  orca.panels.handle('room.openTarget', async (input, context): Promise<ActionResult> => {
    const reqSeq = ++openFocusSeq
    cancelPendingSidebarRestore()
    cancelPendingTurnLocate()
    if (input?.sessionId) {
      const hit = liveSessions.find((s) => bareSessionId(s.id) === bareSessionId(input.sessionId))
      if (hit) {
        const hitIsBot = isRealBotSession(hit)
        if (hitIsBot && hit.botName) {
          const focused = await cli.focusBotChat(hit.botName, hit.id)
          if (reqSeq !== openFocusSeq) return { ok: true }
          if (focused.ok) {
            scheduleRestoreBoardProSidebar(reqSeq, context)
            return { ok: true }
          }
        }
        const focused = await cli.focusSession(hit)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (focused.ok && hitIsBot) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
        }
        return focused
      }
    }
    if (input?.botName) {
      const botChat = liveSessions.find((s) => s.isBotChat && (s.botName === input.botName || s.workspace === input.botName))
      if (botChat) {
        const focused = await cli.focusBotChat(input.botName, botChat.id)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (focused.ok) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
          return { ok: true }
        }
        const fallback = await cli.focusSession(botChat)
        if (reqSeq !== openFocusSeq) return { ok: true }
        if (fallback.ok) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
        }
        return fallback
      }
    }
    if (input?.workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId: input.workspaceId })
        if (reqSeq === openFocusSeq && (Boolean(input.botName) || isKnownBotWorkspace(input.workspaceId, input.botName))) {
          scheduleRestoreBoardProSidebar(reqSeq, context)
        }
        return { ok: true }
      } catch (err) {
        return { ok: false, message: t('worker.worklog.openWorkspaceFailed', { error: (err as Error).message }) }
      }
    }
    return { ok: false, message: t('worker.room.noTarget') }
  })

  orca.panels.handle('title.retitle', async (input) => {
    if (!input?.sessionId) return { ok: false, message: t('worker.title.missingSessionId') }
    return retitleSessionById(input.sessionId, input.force !== false)
  })

  orca.panels.handle('title.rename', async (input) => {
    if (!input?.cardId) return { ok: false, message: t('worker.title.missingSessionId') }
    return renameCardTitleById(input.cardId, input.title ?? '')
  })

  async function applyLanguageChange(nextLanguage: LanguageSetting): Promise<BoardSnapshot> {
    const normalized = normalizeLocale(nextLanguage)
    storedLanguageLoaded = true
    storedLanguage = normalized
    setLocale(normalized)
    await orca.settings.set('language', normalized as never).catch(() => undefined)
    await enqueuePersist(async () => {
      await guardedStorageSet(LANGUAGE_STORAGE_KEY, normalized)
    })
    orca.panels.post('language.changed', { language: normalized })
    const snap = await buildSnapshot()
    latestSnapshot = snap
    lastPublishedDigest = snapshotSemanticDigest(snap)
    lastPersistedCacheDigest = snapshotCachePersistDigest(snap)
    await updateStatusBar(snap.counts, normalized)
    await persistV3AndViewCache({ snapshotToCache: snap })
    postBoardChanged(snap)
    if (!isTestAdapter) {
      void buildCommandRoomView()
        .then((roomSnap) => orca.panels.post('room.changed', roomSnap))
        .catch(() => undefined)
    }
    return snap
  }

  orca.panels.handle('settings.setLanguage', async ({ language }) => {
    await ensureStoreLoaded()
    const normalized = normalizeLocale(language)
    const snapshot = await applyLanguageChange(normalized)
    return { ok: true, language: normalized, snapshot: toPanelWireSnapshot(snapshot) }
  })

  orca.commands.register('retitle-active', async () => {
    let targetSessionId = focusedSessionId
    if (!targetSessionId && (focusedWorkspaceId || focusedWorkspace)) {
      const wsSessions = liveSessions.filter((s) =>
        sessionMatchesWorkspace(s, focusedWorkspaceId, focusedWorkspace)
      )
      if (wsSessions.length === 1) targetSessionId = wsSessions[0].id
    }
    if (targetSessionId) {
      const res = await retitleSessionById(targetSessionId, true)
      return res.ok ? t('worker.cmd.retitleOk', { title: res.title || '' }) : res.message || t('worker.cmd.retitleFail')
    }
    return t('worker.cmd.noFocusedChat')
  })

  orca.commands.register('open-hub', async () => {
    const res = await openHubInEditor()
    return res.ok ? t('worker.cmd.hubOpened') : res.message || t('worker.cmd.hubFailed')
  })

  orca.commands.register('refresh', async () => {
    const snap = await refreshInternal({ track: 'slow', forceOrchestration: true, push: true })
    return t('worker.cmd.refreshSummary', {
      review: snap.counts.review,
      working: snap.counts.working,
      snoozed: snap.counts.snoozed
    })
  })

  const subAgent = orca.events.on('agent.status.changed', () => {
    consecutiveIdlePolls = 0
    scheduleDebouncedRefresh({ track: 'fast' })
    if (!isTestAdapter && !disposed) {
      void syncUtteranceIndex().catch(() => undefined)
    }
    // When a Bot transitions to `working` after the user replies in chat, it typically updates the
    // `Needs you` item to `in-progress` a few seconds later without firing a dedicated item event.
    if (!isTestAdapter && !disposed && getActiveNeedsYouItems().length > 0) {
      if (needsYouFollowupTimer) clearTimeout(needsYouFollowupTimer)
      needsYouFollowupTimer = setTimeout(() => {
        needsYouFollowupTimer = null
        if (!disposed && getActiveNeedsYouItems().length > 0) {
          enqueueCoalescedRefresh({ track: 'fast' })
        }
      }, NEEDS_YOU_FOLLOWUP_MS)
    }
  })

  const subWs = orca.events.on('workspace.changed', (ev) => {
    const evWorkspace = ev.context?.displayName || null
    const evWorkspaceId = ev.context?.workspaceId || null
    lastHostContextWsKey = workspaceFocusKey(evWorkspaceId, evWorkspace)
    reconcileFocusedSession(
      evWorkspace,
      evWorkspaceId,
      Array.isArray(ev.context?.terminals) ? ev.context.terminals : [],
      'event'
    )
    if (refreshedAt > 0 && latestSnapshot) {
      void buildSnapshot()
        .then((snap) => {
          latestSnapshot = snap
          const digest = snapshotSemanticDigest(snap)
          if (digest !== lastPublishedDigest) {
            lastPublishedDigest = digest
            postBoardChanged(snap)
          }
        })
        .catch((err) => {
          orca.log(`workspace.changed snapshot error: ${(err as Error)?.message ?? String(err)}`)
        })
    }
    if (cli.probeActiveChatTab) {
      void syncActiveChatFromHost({ force: true, push: true })
    }
    scheduleDebouncedRefresh({ track: 'fast' })
  })

  const subSettings = orca.settings.onDidChange(() => {
    void (async () => {
      const prevLocale = getLocale()
      const settings = await readSettings()
      const langChanged = settings.language !== prevLocale
      if (langChanged) {
        storedLanguageLoaded = true
        storedLanguage = settings.language
        await enqueuePersist(async () => {
          await guardedStorageSet(LANGUAGE_STORAGE_KEY, settings.language)
        })
        orca.panels.post('language.changed', { language: settings.language })
      }
      if (refreshedAt > 0 || langChanged) {
        const snap = await buildSnapshot()
        latestSnapshot = snap
        await updateStatusBar(snap.counts, settings.language)
        const digest = snapshotSemanticDigest(snap)
        if (digest !== lastPublishedDigest) {
          lastPublishedDigest = digest
          await persistV3AndViewCache({ snapshotToCache: snap })
          postBoardChanged(snap)
        }
        if (langChanged && !isTestAdapter) {
          void buildCommandRoomView()
            .then((roomSnap) => orca.panels.post('room.changed', roomSnap))
            .catch(() => undefined)
        }
      }
    })().catch((err) => {
      orca.log(`settings.onDidChange error: ${(err as Error)?.message ?? String(err)}`)
    })
  })

  if (!isTestAdapter || startupBootEnabledInTests) {
    void (async () => {
      try {
        await ensureStartupMigrationReady()
      } catch (err) {
        orca.log(`startup legacy migration error (will retry): ${(err as Error).message}`)
      }
      if (disposed) return
      enqueueCoalescedRefresh({ track: 'slow', forceOrchestration: true })
      void syncUtteranceIndex({ force: true }).catch(() => undefined)
      void syncHistoryIntoWorklog(false).catch(() => undefined)
    })().catch((err) => {
      orca.log(`startup boot error: ${(err as Error)?.message ?? String(err)}`)
    })
  }

  activeStop = () => {
    disposed = true
    activeLastCollectedFactsGetter = null
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearTimeout(pollTimer)
    if (postAnswerRefreshTimer) clearTimeout(postAnswerRefreshTimer)
    if (needsYouFollowupTimer) clearTimeout(needsYouFollowupTimer)
    if (catalogWarmupTimer) {
      clearTimeout(catalogWarmupTimer)
      catalogWarmupTimer = null
    }
    cancelPendingSidebarRestore()
    cancelPendingTurnLocate()
    clearArrivalTimer()
    subAgent.dispose()
    subWs.dispose()
    subSettings.dispose()
  }
}

export function deactivate(): void {
  activeStop?.()
  activeStop = null
}
