// Panel <-> Worker typed RPC and push-event contract for Board Pro.
import type {
  DecisionAttention,
  DecisionRouteHealth,
  ExecutionEdgeKind,
  ExecutionTree,
  ExecutionTreeNode,
  WorkingTreeAttachment,
  HistoricalTurn,
  IncidentMemberRef,
  InterruptedChildRef,
  RawRecoveryFact,
  LinkedSessionSummary,
  SessionAttention,
  SessionHealth,
  SessionLiveness,
  SubtreeStats,
  TurnHistoryCard,
  UnifiedCounts
} from './domain/types'

export type {
  DecisionAttention,
  DecisionRouteHealth,
  ExecutionEdgeKind,
  ExecutionTree,
  ExecutionTreeNode,
  WorkingTreeAttachment,
  HistoricalTurn,
  IncidentMemberRef,
  InterruptedChildRef,
  RawRecoveryFact,
  LinkedSessionSummary,
  SessionAttention,
  SessionHealth,
  SessionLiveness,
  SubtreeStats,
  TurnHistoryCard,
  UnifiedCounts
}

export type BoardCardType = 'session' | 'decision'
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type WorkingPhase = 'thinking' | 'executing' | 'waiting_children'
export type ReviewBucket = 'review' | 'working' | 'snoozed' | 'done'
export type WorkspaceScopeSetting = 'all' | 'focused'
export type DensityMode = 'compact' | 'standard'
export type SnoozeModeSetting = 'until_new_reply' | '2h' | 'tomorrow_9am'
export type TitleProviderSetting = 'auto' | 'claude' | 'codex' | 'openai-compatible'
export type LanguageSetting = 'en' | 'zh'

export type TaskStepStatus = 'done' | 'in_progress' | 'pending' | 'skipped' | 'failed'

export interface TaskStepItem {
  title: string
  status: TaskStepStatus
}

export interface ActiveBgTaskItem {
  label: string
  startedAt?: number
  kind?: string
}

export type InterruptionKind = 'quota' | 'network' | 'cancelled' | 'failed' | 'stalled'

export interface SessionInterruption {
  kind: InterruptionKind
  label: string
  detail?: string
}

/**
 * How a stopped card can be continued with a different Agent / model:
 * - `relay`: plain Chat / terminal card — a new chat is launched in the original workspace.
 * - `worker`: supervised Worker card — the coordinator Bot is asked (handoff) to `worker-start --retry-of`,
 *   or degraded to direct `relay` when the coordinator is interrupted / on the same exhausted Agent.
 * - `native`: Bot chat — in-place switch via Orca's native picker or cross-Agent relay in the Bot workspace.
 */
export type ResumeSwitchSupport = 'relay' | 'worker' | 'native'
/** The concrete route a switch would take right now. */
export type ResumeSwitchRoute = 'relay' | 'handoff'

export type RelayFallbackReasonCode =
  | 'coordinator_interrupted'
  | 'coordinator_same_exhausted_agent'
  | 'no_coordinator'
  | 'no_handoff_channel'
  | 'coordinator_not_bot'
  | 'no_worker_identity'

export type CoordinatorAvailability =
  | { available: true; coordinatorName: string; coordinatorSessionId?: string }
  | {
      available: false
      reasonCode: 'coordinator_interrupted' | 'coordinator_same_exhausted_agent'
      coordinatorName: string
      coordinatorAgent?: string
    }

/** Persisted result of switching an interrupted card to another Agent / model. */
export interface ResumeHandoffInfo {
  toAgent: string
  toAgentLabel: string
  modelLabel?: string
  effort?: string
  newSessionId?: string
  /** `handoff`: the coordinator Bot was asked to restart the Worker; `relay`: a new chat was launched; `reroute`: Needs you decision was rerouted to another live chat. */
  route?: ResumeSwitchRoute | 'reroute'
  coordinator?: string
  /** This subtask was taken over by its parent's relay chat instead of getting one of its own. */
  viaTakeover?: boolean
  /** Target live chat title when `route === 'reroute'`. */
  targetTitle?: string
  at: number
  /** Source session turn baseline captured at handoff time so stale badges expire on subsequent turns. */
  originUpdatedAt?: number
  originReplyHash?: string
  originRawReplyHash?: string
  originInterruptionSig?: string
  originTurnFingerprint?: string
}

export interface SnoozeInfo {
  mode: 'until_new_reply' | 'until_time'
  snoozedAt: number
  untilAt: number | null
}

export interface NeedsYouQuestionOption {
  label: string
  detail?: string
}

export interface NeedsYouQuestion {
  prompt: string
  options: NeedsYouQuestionOption[]
  /** 0-based index of the recommended option, if any. */
  recommended?: number | null
  multi?: boolean
}

export interface QuestionAnswerEntry {
  questionIndex: number
  prompt?: string
  selectedLabels: string[]
  otherSelected?: boolean
  otherText?: string
  multi?: boolean
}

export interface NeedsYouItem {
  /** Synthetic unique id (`item:<number>` or `item:<uid>`). */
  id: string
  number: number
  uid: string
  title: string
  botName: string
  botId?: string
  chatId?: string
  chatTitle?: string
  /** Optional context/comment accompanying the Needs you decision request. */
  context?: string
  questions: NeedsYouQuestion[]
  questionSummary?: string
  updatedAt: number
  version: number
}

export type NeedsYouDeadReason =
  | 'origin_quota'
  | 'origin_failed'
  | 'origin_agent_exhausted'
  | 'origin_missing_bot_exhausted'

export interface NeedsYouLiveChatCandidate {
  sessionId: string
  title: string
  agent: string
  rawState: RawAgentState
  isHomeChat: boolean
  updatedAt: number
}

export type NeedsYouReplyRoute =
  | {
      kind: 'direct'
      chatId?: string
    }
  | {
      kind: 'reroute_required'
      reason: NeedsYouDeadReason
      originChatId?: string
      originAgent?: string
      originDetail?: string
      botDefaultAgentExhausted: boolean
      botWorktreeId?: string
      liveCandidates: NeedsYouLiveChatCandidate[]
    }

export type NeedsYouReplyDelivery =
  | { mode: 'origin' }
  | { mode: 'chat'; chatId: string }
  | { mode: 'relay'; agent: string; model?: string; effort?: string }

export interface LiveSession {
  id: string
  kind: 'chat' | 'terminal'
  agent: string
  rawState: RawAgentState
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  title: string
  lastAssistantMessage: string
  updatedAt: number
  /** Number of live running subagents, background commands, or orchestrated child workers under this session. */
  activeChildCount?: number
  /** True when this session is waiting on an unanswered cross-Bot ask (`open_bot_requests`) or a linked `Waiting` Orca Item (`bot-items.sqlite`). */
  waitingForExternal?: boolean
  /** True when this session is a dispatched subordinate worker whose coordinator session is still live. */
  hasLiveParent?: boolean
  /** True ONLY when this session is an actual Bot Home chat (wt.botHome || wt.repo === 'Bots'). */
  isBotChat?: boolean
  /** True when this Bot Home chat is the Bot's authoritative Home Chat. */
  isHomeChat?: boolean
  /** Bot name when `isBotChat === true` (never set on non-BotHome child worktrees). */
  botName?: string
  /** Owning Bot name for a non-BotHome child worktree created/managed by a Bot. */
  ownerBotName?: string
  /** Activity/tab title reported by Orca worktree ps (real topic title on multi-chat Bots). */
  activityTitle?: string
  /** Latest prompt text that triggered this session's current/last turn (from worktree ps). */
  prompt?: string
  /** Epoch ms when the current rawState began (from worktree ps `stateStartedAt`). */
  stateStartedAt?: number
  /** Active tool currently being executed when rawState === 'working' (from worktree ps `toolName`). */
  activeToolName?: string
  /** Structured pending interactive `ask_question` prompts when rawState is `waiting`/`blocked`. */
  pendingQuestions?: NeedsYouQuestion[]
  /** Latest real-time task checklist steps (from update_steps / TodoWrite / update_plan), omitted when empty. */
  taskSteps?: TaskStepItem[]
  /** Parsed Orca inter-agent mail type when `prompt` starts with `──── From: ... (<type>) ────`. */
  promptMailType?: string
  /** Sender session id parsed from inter-agent mail envelope, if any. */
  promptMailFromSessionId?: string
  /** Supervising Run id parsed from `From: RUN:RUN_... (run:run_...)` mail envelope (only sent to workers). */
  promptMailFromRunId?: string
  /** True when `prompt` starts with Orca's official supervised worker preamble (`Your task ID is: task_...`). */
  isDispatchedWorkerPrompt?: boolean
  /** True when this session is registered as a supervised worker in `orca orchestration worker-list`. */
  isSupervisedWorker?: boolean
  /** True when this session's current turn prompt contains an explicit agent-delegated launch callback/handoff directive. */
  isAgentLaunchedDelegation?: boolean
  /** Target reviewer session id resolved from an agent-launched delegation prompt, if any. */
  delegatedLaunchTargetSessionId?: string
  /** Latest epoch ms when this session sent status/worker_done/answer/merge_ready to another live session or Bot. */
  lastOutgoingAgentReplyAt?: number
  /** True when the latest outgoing agent reply was addressed to a Bot session. */
  lastOutgoingAgentReplyToIsBot?: boolean
  /** Latest epoch ms when another live session or Bot sent question/handoff/directive/dispatch to this session. */
  lastIncomingDelegationAt?: number
  /** Display name of the live Bot or upstream coordinator reviewing this session's delegated turn. */
  delegatedReviewerName?: string
  /** Resolved live upstream coordinator / parent session id, if this session is a child or delegated worker. */
  parentSessionId?: string
  /** Human-readable label of the upstream coordinator / parent session. */
  parentSessionTitle?: string
  /** Live active child / delegated subordinate session ids (newest first). */
  activeChildSessionIds?: string[]
  /** Detected abnormal interruption (quota/network/cancelled/failed/stalled) when non-working. */
  interruption?: SessionInterruption
  /** True when the latest turn ended via explicit user stop/cancellation (Scheme A: goes to Done, not Unread). */
  userCancelled?: boolean
  /** Active open orchestration dispatch id for waking interrupted supervised workers. */
  openDispatchId?: string
  /** True when backfilled from `orca bot chats` (tab closed/evicted, absent from `orca agent list`). */
  isBackfilledBotChat?: boolean
  /** True when this session's current turn was triggered by an Orca automation (`origin === 'automation-run'`). */
  isAutomationRun?: boolean
}

export interface ReviewCard {
  id: string
  /** Explicit polymorphic discriminator for Path B (`'session' | 'decision'`; NEVER `'turn_history'`). */
  cardType?: BoardCardType
  kind: 'chat' | 'terminal' | 'item'
  agent: string
  rawState: RawAgentState
  bucket: ReviewBucket
  /** Orthogonal domain liveness axis (populated by Path B domain engine). */
  liveness?: SessionLiveness
  /** Orthogonal domain health axis (populated by Path B domain engine). */
  health?: SessionHealth
  /** Orthogonal domain attention axis (`'unread' | 'read' | 'snoozed' | 'acked' | 'archived'`). */
  attention?: SessionAttention
  /** Read-state discriminator for cards in the Pending (`review`) tab (`'unread' | 'read'`). */
  reviewReadState?: 'unread' | 'read'
  /** Wall-clock timestamp when a Pending card was marked read without completing it. */
  readAt?: number | null
  /** Read-only collapsed summary of an unread linked session attached to an unread `decision` card (never suppresses the underlying SessionEntity). */
  linkedSessionSummary?: LinkedSessionSummary | null
  /** Other pending cards stopped by the same cause; actions on this card apply to all of them. */
  incidentMembers?: IncidentMemberRef[]
  /** What automatic recovery is doing with this interruption. */
  recovery?: RawRecoveryFact
  /** Read-only references to hard-interrupted child sessions residing in `review` while this parent runs in `working`. */
  interruptedChildRefs?: InterruptedChildRef[]
  needsDecision: boolean
  activeChildCount: number
  /** Active unsettled background commands (`background-task`) currently running on this session (Item #398). */
  activeBgTaskCount?: number
  activeBgTaskLabels?: string[]
  activeBgTasks?: ActiveBgTaskItem[]
  waitingForChildren: boolean
  /** True when the card is held in `working` by a cross-Bot pending ask or linked `Waiting` Orca item. */
  waitingForExternal?: boolean
  /** Fine-grained live activity phase for `working` cards: thinking vs tool executing vs waiting on child workers. */
  workingPhase?: WorkingPhase
  activeToolName?: string
  delegatedReviewerName?: string
  parentSessionId?: string
  parentSessionTitle?: string
  /** True when this non-working card's resolved parent session is actively running in `working`. */
  parentIsWorking?: boolean
  /** True when this running card also has an active unread `DecisionCard` waiting in `review` (Scenario 2). */
  hasPendingDecision?: boolean
  childSessionIds?: string[]
  worktreeId: string
  workspace: string
  repo: string
  paneKey: string
  isBotChat?: boolean
  isHomeChat?: boolean
  botName?: string
  /** True when the underlying session is a system status notice (e.g. `Side chat failed:`) rather than a user task. */
  isSystemNotice?: boolean
  /** True when this card is a historical completed-turn snapshot from a multi-turn chat. */
  isTurnSnapshot?: boolean
  /** Original chat session id when `isTurnSnapshot === true` (clicking opens this chat). */
  sourceSessionId?: string
  title: string
  replyPreview: string
  promptPreview?: string
  /** True when `replyPreview` was truncated from a longer or multi-block assistant reply. */
  replyTruncated?: boolean
  /** True when `promptPreview` was truncated from a longer or multiline user prompt. */
  promptTruncated?: boolean
  replyHash?: string
  /** Populated when a chat session is blocked on an interactive `ask_question` tool prompt. */
  pendingQuestions?: NeedsYouQuestion[]
  /** Real-time task checklist steps (update_steps / TodoWrite / update_plan), omitted when empty. */
  taskSteps?: TaskStepItem[]
  /** Detected abnormal interruption when the card is stopped in a non-working state. */
  interruption?: SessionInterruption
  /** `relay`: split「继续」arrow can open the Agent/model switcher; `native`: Bot main chat (use Orca's own picker). */
  resumeSwitch?: ResumeSwitchSupport
  /** Coordinator Bot name resolved for `worker` cards (the Bot that receives the handoff). */
  resumeCoordinator?: string
  /** Set once the card was handed to another Agent / model via the switcher. */
  handoff?: ResumeHandoffInfo
  /** Populated when `kind === 'item'` (Orca Bot `Needs you` decision item). */
  itemNumber?: number
  itemUid?: string
  itemChatId?: string
  itemChatTitle?: string
  itemContext?: string
  itemQuestions?: NeedsYouQuestion[]
  itemVersion?: number
  /** Precomputed reply route for `kind === 'item'` cards so dead/exhausted origin chats are never replied to blindly. */
  itemReplyRoute?: NeedsYouReplyRoute
  updatedAt: number
  /** Stable timestamp locked when entering `working` so concurrent running cards never reorder on `updatedAt` ticks. */
  workingSinceAt?: number | null
  reviewSinceAt: number | null
  completedAt: number | null
  archivedAt?: number | null
  snooze?: SnoozeInfo | null
}

export interface WorkspaceOption {
  name: string
  repo: string
  reviewCount: number
  reviewUnreadCount?: number
  reviewReadCount?: number
  workingCount: number
  snoozedCount: number
}

export interface BoardSettingsView {
  language?: LanguageSetting
  workspaceScope: WorkspaceScopeSetting
  defaultDensity: DensityMode
  defaultSnoozeMode: SnoozeModeSetting
  showLastReply: boolean
  notifyOnReviewReady: boolean
  hiddenWorkspaces: string[]
  autoTitleEnabled?: boolean
  titleProvider?: TitleProviderSetting
  titleModel?: string
}

export interface RecentArrivalsView {
  reviewIds: string[]
  reviewArrivedAt?: Record<string, number>
  workingIds: string[]
  reviewDelta: number
  workingDelta: number
  expiresAt: number
}

export interface BoardSnapshotCounts {
  /** Authoritative total count in the Pending (`review`) tab (`reviewUnread + reviewRead`). */
  review: number
  /** Unread cards pinned at the top of Pending (decisions + blocked_on_human + unread sessions). */
  reviewUnread?: number
  /** Read-but-still-pending cards shown below the unread section (`reviewUnread + reviewRead === review`). */
  reviewRead?: number
  needsDecision: number
  /** Authoritative working count shared by status bar and grouped panel tab (`=== workingRoots`). */
  working: number
  /** Top-level visible working roots (`workingRoots + workingSubtasks === workingTotal`). */
  workingRoots: number
  /** Active subtasks nested under a live working parent (`workingRoots + workingSubtasks === workingTotal`). */
  workingSubtasks: number
  /** Total live running sessions (`workingRoots + workingSubtasks`). */
  workingTotal: number
  snoozed: number
  /** Pure completed sessions and decisions (NEVER includes historical turns). */
  done: number
  /** Authoritative deduplicated total for Done -> "All" (`done` + non-archived non-running `turnHistory`). */
  doneAll?: number
  /** Number of independent historical turns in `turnHistoryCards`. */
  turnHistory: number
  /** Number of archived sessions and decisions in `archivedCards`. */
  archived: number
}

export interface BoardSnapshot {
  /** Polymorphic session & decision cards (`cardType: 'session' | 'decision'`). Strictly NEVER contains `turn_history`. */
  cards: ReviewCard[]
  archivedCards?: ReviewCard[]
  /** Interrupted chats without a Pending card of their own: subtasks shown in their parent, and same-cause members. */
  foldedFailureCards?: ReviewCard[]
  /** Independent historical completed-turn array sorted by `completedAt` desc, enriched with live source liveness. */
  turnHistoryCards?: TurnHistoryCard[]
  /** Single-source-of-truth execution tree for the `working` tab (pure UI rendering; zero secondary tree building). */
  workingTree?: ExecutionTree
  workspaces: WorkspaceOption[]
  focusedWorkspace: string | null
  focusedWorkspaceId?: string | null
  focusedSessionId?: string | null
  recentArrivals?: RecentArrivalsView | null
  /** Live session IDs currently generating semantic AI titles in the background (shows title skeleton). */
  titlingSessionIds?: string[]
  settings: BoardSettingsView
  counts: BoardSnapshotCounts
  revision: number
  refreshedAt: number
  error: string | null
}

export interface TurnLocateFallback {
  /** Human guidance shown in panel toast, e.g. `这是 22:20 的旧任务，⌘F 搜「…」`. */
  message: string
  /** Single-line keyword offered for one-click copy in the fallback toast. */
  copyText?: string
  /** Machine-readable reason why automatic Find-in-chat degraded. */
  reason?: string
}

export interface TurnLocateSuccess {
  /** Human-readable source workspace or Bot name where the historical turn lives. */
  sourceLabel: string
  /** Optional source conversation title for orientation. */
  sessionTitle?: string
  /** Completion timestamp (epoch ms) of the located historical turn. */
  completedAt: number
  /** Title of the located historical turn. */
  turnTitle?: string
}

export interface ActionResult {
  ok: boolean
  message?: string
  /** Concise non-fatal degraded warning shown when a workspace opened but target chat tab could not be located. */
  openWarning?: string
  snapshot?: BoardSnapshot
  locateFallback?: TurnLocateFallback
  locateSuccess?: TurnLocateSuccess
}

export interface ClearNonBlockingResult extends ActionResult {
  batchId?: string
  clearedCount?: number
  skippedDecisionCount?: number
  expiresAt?: number
}

export interface AnswerNeedsYouResult extends ActionResult {
  code?: 'ORIGIN_SESSION_UNAVAILABLE'
  route?: NeedsYouReplyRoute
  newSessionId?: string
  deliveredMode?: 'origin' | 'chat' | 'relay'
  targetSessionId?: string
  targetTitle?: string
}

export type ResumeQuotaStatus = 'ok' | 'unknown'

/** Quota snapshot of one agent provider (from `orca account list` rateLimits). */
export interface ResumeAgentQuota {
  status: ResumeQuotaStatus
  /** Highest used percent across known windows (session / weekly / monthly), null when unknown. */
  usedPercent: number | null
  sessionPercent: number | null
  weeklyPercent: number | null
  /** Epoch ms when the exhausted window resets (earliest reset among exhausted windows). */
  resetsAt: number | null
  exhausted: boolean
}

export interface ResumeEffortOption {
  value: string
  label: string
}

export interface ResumeModelOption {
  id: string
  label: string
  isDefault: boolean
  efforts: ResumeEffortOption[]
  defaultEffort?: string
  /** Fast mode / Ultracode exist for this model but can only be switched in Orca's native picker. */
  supportsFastMode?: boolean
  supportsUltracode?: boolean
}

export interface ResumeAgentOption {
  id: string
  name: string
  isCurrent: boolean
  quota: ResumeAgentQuota
  models: ResumeModelOption[]
  /** Why the model catalog could not be listed; the agent is then shown disabled. */
  modelsError?: string
  /**
   * Models whose own quota bucket is used up (e.g. Antigravity's Gemini bucket while its Claude/GPT bucket is free).
   * Undefined = this agent reports no per-model buckets.
   */
  exhaustedModels?: string[]
}

export interface ResumeSwitchPref {
  model?: string
  effort?: string
}

/** Last switcher choice, remembered across cards. */
export interface ResumeSwitchPrefs {
  agent?: string
  byAgent: Record<string, ResumeSwitchPref>
}

export interface PersistedResumeCatalogAgent {
  id: string
  name: string
  models: ResumeModelOption[]
  modelsError?: string
}

/** Disk-persisted global model catalog cache (never stores credentials or volatile quota percentages). */
export interface PersistedResumeCatalogCache {
  version: 1
  updatedAt: number
  agents: PersistedResumeCatalogAgent[]
}

export interface ResumeOptionsResult {
  ok: boolean
  message?: string
  agents: ResumeAgentOption[]
  currentAgent: string
  /** Agent preselected by the worker (quota-aware); the panel applies remembered per-agent model/effort on top. */
  recommendedAgent: string | null
  prefs: ResumeSwitchPrefs
  interruptionKind?: InterruptionKind
  /** `handoff`: coordinator Bot is asked to restart the Worker; `relay`: a new chat is launched in the workspace. */
  route: ResumeSwitchRoute
  /** Coordinator Bot receiving the handoff when `route === 'handoff'`. */
  coordinator?: string
  /** Why a Worker card falls back to `relay` (shown on the panel). */
  fallbackReason?: string
  /** Machine-readable fallback reason so UI can style coordinator failures distinctly. */
  fallbackReasonCode?: RelayFallbackReasonCode
  /** True when a Bot chat (`native`) card is switching via cross-Agent relay in the Bot workspace. */
  isBotRelay?: boolean
  /** True when served from cached catalog/quota while a background refresh is in flight. */
  stale?: boolean
}

export interface ResumeWithResult extends ActionResult {
  newSessionId?: string
  /** Human summary, e.g. 「Claude · Sonnet 5.5 · high」. */
  summary?: string
  route?: ResumeSwitchRoute
}

/** One place「切换额度并继续」can land: another account of the same provider, or another Agent that still has quota. */
export interface QuotaSwitchTarget {
  /** Stable id: `account:<agent>:<accountId>` or `agent:<agent>`. */
  key: string
  /** `model`: same Agent, a model whose quota bucket still has room. */
  kind: 'account' | 'agent' | 'model'
  agent: string
  agentName: string
  accountId?: string
  accountLabel?: string
  model?: string
  modelLabel?: string
  effort?: string
  /** Highest known used percent of the target agent (agent targets only). */
  usedPercent?: number | null
  /** Bot main chats: running this target persistently changes the Bot's default model (shown in the menu). */
  persistent?: boolean
  /** Bot main chats: how to put the Bot's default model back (`model` kind). */
  restoreCommand?: string
  /** Bot chats: true when this cross-Agent target forks a new relay chat in the Bot workspace instead of resuming in place. */
  relayFork?: boolean
}

export type BatchRelayMode = 'relay' | 'resume'

export type BatchRelayExclusionReason =
  | 'system_notice'
  | 'covered_by_workers'
  | 'covered_by_ancestor'
  | 'already_handed_off'

export type BatchRelayTopologyRole = 'root_takeover' | 'leaf_handoff' | 'standalone'

export interface BatchRelayCandidate {
  cardId: string
  title: string
  workspace: string
  agent: string
  interruptionKind: InterruptionKind
  interruptionDetail?: string
  worktreeId?: string
  role: 'worker' | 'bot_chat' | 'chat'
  topologyRole?: BatchRelayTopologyRole
  defaultSelected: boolean
  exclusionReason?: BatchRelayExclusionReason
  coveredWorkerCount?: number
  coveredDescendantIds?: string[]
  coveredByAncestorId?: string
  parentCardId?: string
  parentIsWorking?: boolean
  workingParentId?: string
  workingParentTitle?: string
}

export interface BatchRelayTreeGroup {
  id: string
  kind: 'takeover_tree' | 'working_parent_group' | 'standalone'
  rootId: string
  rootTitle: string
  parentIsWorking: boolean
  memberCardIds: string[]
}

export interface BatchRelayPlan {
  candidates: BatchRelayCandidate[]
  defaultSelectedIds: string[]
  skippedSystemNoticeCount: number
  dedupedCoordinatorCount: number
  /** Grouped tree view for structured batch handoff UI (root_takeover trees, working-parent leaf groups, standalone items). */
  trees?: BatchRelayTreeGroup[]
  /** Candidate IDs classified as Orca system status notices (`Side chat failed:`) eligible for one-click dismissal. */
  systemNoticeIds?: string[]
  /** Count of interrupted descendant cards covered by an interrupted top-level ancestor (`root_takeover`). */
  coveredDescendantCount?: number
}

export interface BatchRelayOptionsInput {
  cardIds: string[]
  refresh?: boolean
}

export interface BatchRelayOptionsResult {
  ok: boolean
  message?: string
  agents: ResumeAgentOption[]
  recommendedAgent: string | null
  prefs: ResumeSwitchPrefs
  /** True when served from cached catalog/quota while a background refresh is in flight. */
  stale?: boolean
}

export interface BatchRelayInput {
  cardIds: string[]
  /** `'relay'` (default): switch to target Agent/model; `'resume'`: continue in place on each card's original model. */
  mode?: BatchRelayMode
  agent?: string
  model?: string
  effort?: string
  /** Selected `root_takeover` cardId -> covered interrupted descendant cardIds to inject into prompt and converge on success. */
  takeoverDescendantsByRoot?: Record<string, string[]>
  /** Optional `Side chat failed:` notice card IDs to ack cleanly without launching new sessions. */
  dismissSystemNoticeIds?: string[]
  /** Client run token used to match streaming `'batchRelay.progress'` push events. */
  runId?: string
}

export interface BatchRelayItemResult {
  cardId: string
  title: string
  status: 'succeeded' | 'skipped' | 'failed'
  route?: ResumeSwitchRoute | 'resume'
  newSessionId?: string
  message: string
}

export interface BatchRelayProgressEvent {
  runId: string
  completed: number
  total: number
  succeededCount: number
  skippedCount: number
  failedCount: number
  latest: BatchRelayItemResult
}

export interface BatchRelayResult {
  ok: boolean
  message?: string
  summary?: string
  succeededCount: number
  skippedCount: number
  failedCount: number
  dismissedNoticeCount?: number
  convergedDescendantCount?: number
  results: BatchRelayItemResult[]
  snapshot?: BoardSnapshot
}

export interface QuotaSwitchOptionsResult {
  ok: boolean
  message?: string
  targets: QuotaSwitchTarget[]
  /** First usable target — the one a single click lands on. */
  defaultKey: string | null
}

export interface ReplyDetailResult {
  ok: boolean
  text: string
  /** Full cleaned user prompt for unified question+reply expansion when available. */
  prompt?: string
  cached?: boolean
  error?: string
}

export type CardQuoteMode = 'inserted' | 'clipboard'

export interface CardQuoteResult {
  ok: boolean
  mode?: CardQuoteMode
  text?: string
  /** True when the worker already copied `text` to the host clipboard during fallback. */
  clipboardWritten?: boolean
  fallbackReason?: string
  message?: string
}

export type WorklogKind = 'session' | 'decision' | 'todo'
export type WorklogSource = 'live' | 'completed' | 'history'

export interface WorklogCommit {
  sha: string
  subject: string
  at: number
}

export interface WorklogEntry {
  id: string
  /** Local calendar date YYYY-MM-DD. */
  date: string
  at: number
  project: string
  workspace: string
  workspaceId?: string
  branch?: string | null
  agent: string
  sessionId?: string
  title: string
  summary: string
  kind: WorklogKind
  source: WorklogSource
  parentSessionId?: string
  ownerBotName?: string
  isSubtask?: boolean
  children?: WorklogEntry[]
  commits?: WorklogCommit[]
  messageCount?: number
  totalTokens?: number
}

export interface WorklogDaySummary {
  date: string
  count: number
  projects: string[]
}

export interface WorklogSnapshot {
  entries: WorklogEntry[]
  days: WorklogDaySummary[]
  projects: string[]
  agents: string[]
  refreshedAt: number
}

export type WorklogSummaryRange = 'today' | '24h' | 'yesterday' | '3d' | '7d' | 'date'

export interface WorklogSummaryStateNode {
  id: 'intake' | 'active' | 'decision' | 'done'
  label: string
  count: number
  subLabel: string
  tone: 'neutral' | 'accent' | 'danger' | 'success'
}

export interface WorklogSummaryRow {
  entryId: string
  project: string
  workspace: string
  title: string
  summary: string
  status: 'done' | 'active' | 'decision' | 'todo'
  statusLabel: string
  agent: string
  subtaskCount: number
  commitCount: number
  messageCount: number
  totalTokens: number
  at: number
}

export interface WorklogSummaryProjectStat {
  project: string
  total: number
  done: number
  active: number
  decision: number
  subtasks: number
  commits: number
  highlights: string[]
}

export interface WorklogSummaryReport {
  range: WorklogSummaryRange
  rangeLabel: string
  date?: string
  generatedAt: number
  totals: {
    entries: number
    subtasks: number
    projects: number
    commits: number
    decisions: number
    todosDone: number
    totalTokens: number
  }
  statechart: {
    nodes: WorklogSummaryStateNode[]
    transitions: Array<{ from: WorklogSummaryStateNode['id']; to: WorklogSummaryStateNode['id']; count: number; label: string }>
    mermaid: string
  }
  byProject: WorklogSummaryProjectStat[]
  rows: WorklogSummaryRow[]
  markdown: string
}

export type TodoStatus = 'backlog' | 'todo' | 'doing' | 'done'
export type TodoPriority = 'low' | 'medium' | 'high'

export interface TodoItem {
  id: string
  title: string
  notes: string
  status: TodoStatus
  priority: TodoPriority
  workspaceId?: string | null
  workspaceName?: string | null
  project?: string | null
  labels: string[]
  linkedSessionId?: string | null
  linkedAgent?: string | null
  createdAt: number
  updatedAt: number
  completedAt?: number | null
}

export interface TodoWorkspaceOption {
  id: string
  name: string
  project: string
  kind: string
}

export interface TodoSnapshot {
  items: TodoItem[]
  workspaces: TodoWorkspaceOption[]
  agents: string[]
  updatedAt: number
}

export interface TodoMutationResult {
  ok: boolean
  message?: string
  item?: TodoItem
  snapshot?: TodoSnapshot
}

export interface TodoDispatchResult extends TodoMutationResult {
  terminalId?: string
}

export type CommandAgentStatus = 'waiting' | 'working' | 'idle' | 'done' | 'paused'

export interface CommandRoomWorkerNode {
  id: string
  sessionId: string
  title: string
  agent: string
  status: CommandAgentStatus
  workspace: string
  project: string
  worktreeId: string
  ownerBotName?: string
  waitingReason?: string
  sinceAt?: number
  updatedAt: number
}

export interface CommandRoomBotNode {
  id: string
  name: string
  displayName: string
  emoji?: string
  agent: string
  status: CommandAgentStatus
  paused: boolean
  waitingCount: number
  workingCount: number
  chatCount: number
  homeSessionId?: string
  latestActivityAt: number
  latestSummary?: string
  workers: CommandRoomWorkerNode[]
}

export interface CommandRoomDesk {
  id: string
  name: string
  role: 'bot' | 'worker' | 'session'
  emoji?: string
  agent: string
  status: CommandAgentStatus
  title: string
  subtitle?: string
  waitingCount: number
  sinceAt?: number
  updatedAt: number
  sessionId?: string
  botName?: string
  workspaceId?: string
}

export interface CommandRoomRoom {
  id: string
  indexLabel: string
  name: string
  kind: 'bots' | 'project'
  totalCount: number
  workingCount: number
  waitingCount: number
  atDesk: CommandRoomDesk[]
  inLounge: CommandRoomDesk[]
}

export interface CommandRoomSnapshot {
  generatedAt: number
  totals: {
    bots: number
    agents: number
    working: number
    waiting: number
    idle: number
  }
  bots: CommandRoomBotNode[]
  standaloneWorkers: CommandRoomWorkerNode[]
  rooms: CommandRoomRoom[]
}

export type SearchMatchSource = 'title' | 'utterance' | 'meta'

export interface HighlightRange {
  start: number
  end: number
}

export interface SearchUtteranceSnippet {
  text: string
  highlights: HighlightRange[]
  observedAt: number | null
}

export interface BoardSearchCardHit {
  cardId: string
  bucket: ReviewBucket
  archived: boolean
  score: number
  primarySource: SearchMatchSource
  titleHighlights?: HighlightRange[]
  utteranceHitCount: number
  bestUtterance?: SearchUtteranceSnippet
}

export interface BoardSearchResult {
  query: string
  revision: number
  hits: BoardSearchCardHit[]
  utteranceIndexReady: boolean
}

export type DoneQuerySubView = 'all' | 'done' | 'turn_history' | 'archived'

export type DonePageItem =
  | { kind: 'done'; id: string; sortTs: number; card: ReviewCard }
  | { kind: 'turn_history'; id: string; sortTs: number; turnCard: TurnHistoryCard }
  | { kind: 'archived'; id: string; sortTs: number; card: ReviewCard }

export interface DoneQueryCounts {
  all: number
  done: number
  turnHistory: number
  archived: number
}

export interface BoardQueryDoneInput {
  subView: DoneQuerySubView
  offset: number
  /** Default 50, hard-clamped to [1, 80]. */
  limit?: number
  searchQuery?: string
  workspaceFilter?: string
}

export interface BoardQueryDoneResult {
  subView: DoneQuerySubView
  offset: number
  limit: number
  items: DonePageItem[]
  /** Matching search hits for returned cards when `searchQuery` is non-empty. */
  searchHits?: Record<string, BoardSearchCardHit>
  total: number
  hasMore: boolean
  nextOffset: number
  revision: number
  /** Counts for the 4 Done sub-views under the active filter (`workspaceFilter` + `searchQuery`). */
  counts: DoneQueryCounts
  /** Authoritative unfiltered global counts for the 4 Done sub-views. */
  globalCounts: DoneQueryCounts
}

export interface IndexedUtterance {
  itemId: string
  text: string
  norm: string
  observedAt: number | null
  sequence: number
}

export interface UtteranceIndexDeltaEntry {
  sessionId: string
  utterance: IndexedUtterance
  meta?: {
    isAutomationRun?: boolean
    promptMailType?: string
  }
}

export interface UtteranceIndexDelta {
  maxRowId: number
  entries: UtteranceIndexDeltaEntry[]
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': {
      input: { refresh?: boolean; track?: 'fast' | 'slow' }
      output: BoardSnapshot
    }
    'board.search': {
      input: { query: string; workspace?: string; includeArchived?: boolean }
      output: BoardSearchResult
    }
    'board.queryDone': {
      input: BoardQueryDoneInput
      output: BoardQueryDoneResult
    }
    'panel.visibility': {
      input: { visible: boolean; forceRefresh?: boolean }
      output: { ok: boolean }
    }
    'panel.syncActiveChat': {
      input: { force?: boolean } | undefined
      output: { ok: boolean; focusedSessionId: string | null }
    }
    'card.complete': {
      input: { id: string }
      output: ActionResult
    }
    'card.completeWorking': {
      input: { id: string }
      output: ActionResult
    }
    'card.markRead': {
      input: { id: string }
      output: ActionResult
    }
    'card.markUnread': {
      input: { id: string }
      output: ActionResult
    }
    'card.reopen': {
      input: { id: string }
      output: ActionResult
    }
    'card.archive': {
      input: { id: string }
      output: ActionResult
    }
    'card.unarchive': {
      input: { id: string }
      output: ActionResult
    }
    'card.snooze': {
      input: { id: string; mode?: SnoozeModeSetting }
      output: ActionResult
    }
    'card.unsnooze': {
      input: { id: string }
      output: ActionResult
    }
    'card.open': {
      input: { id: string; autoMarkRead?: boolean }
      output: ActionResult
    }
    'card.ackNew': {
      input: { id: string }
      output: { ok: boolean }
    }
    'card.reply': {
      input: { id: string; text: string }
      output: ActionResult
    }
    'card.resume': {
      input: { id: string }
      output: ActionResult
    }
    'card.resumeOptions': {
      input: { id: string; refresh?: boolean }
      output: ResumeOptionsResult
    }
    'card.resumeWith': {
      input: { id: string; agent: string; model?: string; effort?: string }
      output: ResumeWithResult
    }
    'card.quotaSwitchOptions': {
      input: { id: string }
      output: QuotaSwitchOptionsResult
    }
    'card.quotaSwitch': {
      input: { id: string; key: string; confirmedCrossAgent?: boolean }
      output: ResumeWithResult
    }
    'item.answer': {
      input: { id: string; answer: string; answers?: QuestionAnswerEntry[]; delivery?: NeedsYouReplyDelivery }
      output: AnswerNeedsYouResult
    }
    'board.batchRelayOptions': {
      input: BatchRelayOptionsInput
      output: BatchRelayOptionsResult
    }
    'board.batchRelay': {
      input: BatchRelayInput
      output: BatchRelayResult
    }
    'card.detail': {
      input: { id: string }
      output: ReplyDetailResult
    }
    'card.quote': {
      input: { id: string }
      output: CardQuoteResult
    }
    'board.clearNonBlocking': {
      input: { sessionIds: string[] }
      output: ClearNonBlockingResult
    }
    'board.markAllRead': {
      input: { sessionIds?: string[] }
      output: ClearNonBlockingResult
    }
    'board.undoClear': {
      input: { batchId: string }
      output: ActionResult
    }
    'worklog.get': {
      input: { days?: number; refresh?: boolean }
      output: WorklogSnapshot
    }
    'worklog.openSession': {
      input: { entryId: string }
      output: ActionResult
    }
    'worklog.exportMarkdown': {
      input: { date?: string; spanDays?: number; project?: string }
      output: { ok: boolean; markdown: string }
    }
    'worklog.summarize': {
      input: { range: WorklogSummaryRange; date?: string; project?: string }
      output: WorklogSummaryReport
    }
    'worklog.aiSummarizeWithAgent': {
      input: { range: WorklogSummaryRange; date?: string; project?: string; agent?: string }
      output: { ok: boolean; message?: string; terminalId?: string; contextFilePath?: string; promptLength?: number }
    }
    'todo.get': {
      input: { refresh?: boolean }
      output: TodoSnapshot
    }
    'todo.create': {
      input: {
        title: string
        notes?: string
        priority?: TodoPriority
        status?: TodoStatus
        workspaceId?: string | null
        workspaceName?: string | null
        project?: string | null
        labels?: string[]
      }
      output: TodoMutationResult
    }
    'todo.update': {
      input: {
        id: string
        title?: string
        notes?: string
        status?: TodoStatus
        priority?: TodoPriority
        workspaceId?: string | null
        workspaceName?: string | null
        project?: string | null
        labels?: string[]
      }
      output: TodoMutationResult
    }
    'todo.delete': {
      input: { id: string }
      output: TodoMutationResult
    }
    'todo.dispatch': {
      input: { id: string; workspaceId: string; agent: string }
      output: TodoDispatchResult
    }
    'hub.open': {
      input: { view?: 'room' | 'worklog' | 'summary' | 'todos' | 'board' }
      output: { ok: boolean; message?: string }
    }
    'room.get': {
      input: { refresh?: boolean }
      output: CommandRoomSnapshot
    }
    'room.openTarget': {
      input: { sessionId?: string; botName?: string; workspaceId?: string }
      output: ActionResult
    }
    'title.retitle': {
      input: { sessionId: string; force?: boolean }
      output: { ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }
    }
    'title.rename': {
      input: { cardId: string; title: string }
      output: { ok: boolean; title?: string; message?: string; snapshot?: BoardSnapshot }
    }
    'settings.setLanguage': {
      input: { language: LanguageSetting }
      output: { ok: boolean; language: LanguageSetting; snapshot?: BoardSnapshot }
    }
  }
  interface PluginPanelEvents {
    'board.changed': BoardSnapshot
    'worklog.changed': WorklogSnapshot
    'todo.changed': TodoSnapshot
    'room.changed': CommandRoomSnapshot
    'language.changed': { language: LanguageSetting }
    'resume.catalogUpdated': { agents: ResumeAgentOption[]; updatedAt: number }
    'batchRelay.progress': BatchRelayProgressEvent
  }
}
