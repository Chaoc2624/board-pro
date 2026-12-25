// Board Pro — 320px sidebar panel (Review Board + Daily Worklog + Todo Dispatch).
// Uses persistent Odometer counters for 60fps rolling digits and a fixed bottom-right toast dock.
import type { OrcaFrameApi } from 'orca/frame'
import type {
  AnswerNeedsYouResult,
  BoardSearchCardHit,
  BoardSnapshot,
  DensityMode,
  DonePageItem,
  NeedsYouReplyDelivery,
  NeedsYouReplyRoute,
  ResumeAgentOption,
  ResumeSwitchPrefs,
  ReviewBucket,
  ReviewCard,
  SessionInterruption,
  TodoItem,
  TodoSnapshot,
  TurnLocateFallback,
  TurnLocateSuccess,
  WorklogEntry,
  WorklogSnapshot
} from '../protocol'
import { buildBatchRelayPlan, isBatchRelayEligibleInterruption } from '../batchRelay'
import { isQuotaFailure } from '../quotaErrors'
import { recoveryFingerprint, renderRecoveryNotes } from './recoveryNotes'
import { pickRecommendedAgent } from '../resumeSwitch'
import { formatTurnClockHm } from '../turnLocate'

declare const orca: OrcaFrameApi
import {
  agentLabel,
  applyReviewTabStrobe,
  cardSourceLabel,
  cleanCardPrompt,
  compactMarkdownPreview,
  compactSnippet,
  computeTitleTooltipPosition,
  copyTextToClipboard,
  esc,
  formatClock,
  formatDayHeading,
  formatDuration,
  formatDynamicTimePrefix,
  formatLocalDayString,
  formatRelativeTime,
  formatTodoDate,
  formatWorklogOrigin,
  isUserViewingReviewTab,
  normalizeId,
  odometerHtml,
  projectColorVar,
  renderCliSessionBadge,
  renderInlineMarkdown,
  renderRetitlingTitleHtml,
  renderSimpleMarkdown,
  renderSmartTitleHtml,
  resolveReviewStrobeLevel,
  resolveWorkingAnimationPeriodMs,
  resolveWorkingDurationTier,
  shouldShowRetitleSkeleton,
  stripLegacyTitlePrefix,
  summarizeTaskSteps,
  syncUnreadReviewState,
  todoPriorityLabel,
  todoStatusLabel,
  updateOdometerEl
} from './shared'
import {
  appendInlineCollapseButton,
  layoutCardInlineExpands,
  renderInlineExpandButton,
  stripBackendTrailingEllipsis
} from './cardExpand'
import { reconcileCardNodeInPlace } from './cardDomPatch'
import {
  createTabScrollMemory,
  DEFAULT_ESTIMATED_ITEM_HEIGHT,
  DEFAULT_ITEM_GAP,
  DEFAULT_OVERSCAN,
  VIRTUAL_LIST_THRESHOLD,
  VirtualListEngine
} from './virtualList'
import {
  captureScrollAnchorFromRects,
  computeScrollAnchorResult,
  computeVirtualTopInsertDelta,
  createFloatingBannerClickGuard,
  createPointerFocusScrollGuard,
  SCROLL_TOP_PIN_THRESHOLD_PX,
  type CapturedScrollAnchor,
  type CardRectLike
} from './scrollAnchor'
import {
  canRenameCardTitle,
  createCardPointerGestureTracker,
  hasNonEmptySelection,
  prioritizeBlockingReviewCards,
  renderCardQuoteButton,
  renderDoneCardFooter,
  renderDoneHeaderActions,
  renderMarkUnreadIconButton,
  renderNeedsYouCardFooter,
  renderNeedsYouComposerTriageRow,
  hasNonEmptyReplyDraft,
  renderReviewCardActionRow,
  renderSnoozedCardActionRow,
  renderWorkingCardDoneButton,
  resolveCardOpenIdOnKeydown,
  resolveSubtaskOpenIdOnKeydown,
  shouldConfirmWorkingDone,
  WORKING_DONE_CONFIRM_MS,
  type CardQuoteButtonState
} from './cardOpenInteraction'
import {
  createOptimisticFocus,
  isCardCurrentConversation,
  isCurrentCardOpenBlocked,
  OPTIMISTIC_FOCUS_WINDOW_MS,
  reconcileOptimisticFocus,
  renderCardOpenButton,
  renderWorkingCardOpenAttrs,
  resolveCardOpenToast,
  resolveCurrentBoardCardId,
  type OptimisticFocusState
} from './currentOpenGuard'
import {
  canSwitchResumeModel,
  renderModelSwitchButton
} from './quotaSwitcher'
import {
  applyOptions as applySwitcherOptions,
  canConfirm as canConfirmSwitcher,
  chooseAgent as chooseSwitcherAgent,
  chooseEffort as chooseSwitcherEffort,
  chooseModel as chooseSwitcherModel,
  createSwitcherState,
  draftToRequest as switcherDraftToRequest,
  effortIndexFromRatio,
  mergeGhostCards,
  mergeRefreshedOptions as mergeSwitcherRefreshedOptions,
  openSwitcherWithCache,
  pruneExpiredSuccess,
  renderHandoffLine,
  renderNativeSwitchHint,
  renderSplitResume,
  renderSwitchSuccessStrip,
  renderSwitcherLists,
  renderSwitcherModal,
  selectedEffortIndex,
  selectedModel as selectedSwitcherModel,
  setQuery as setSwitcherQuery,
  stepEffort,
  SUCCESS_STRIP_TTL_MS,
  type CachedResumeCatalog,
  type SwitcherCardHints,
  type SwitcherCardMeta,
  type SwitchSuccess,
  type SwitcherState
} from './resumeSwitcher'
import {
  applyNeedsYouRelayOptions,
  beginNeedsYouRelayOptionsLoad,
  chooseNeedsYouRelayAgent,
  chooseNeedsYouRelayEffort,
  chooseNeedsYouRelayModel,
  failNeedsYouRelayOptions,
  formatNeedsYouDecisionSubmitLabel,
  formatNeedsYouSubmitLabel,
  renderNeedsYouRouteSection,
  resolveNeedsYouDelivery,
  selectNeedsYouLiveChat,
  setNeedsYouRouteMode,
  syncNeedsYouRouteDraft,
  type NeedsYouRouteDraft,
  type NeedsYouRouteMode
} from './needsYouRouteUi'
import {
  applyBatchRelayOptions,
  applyBatchRelayProgress,
  applyBatchRelayResult,
  applyCachedBatchRelayOptions,
  beginBatchRelaySubmit,
  chooseBatchRelayAgent,
  chooseBatchRelayEffort,
  chooseBatchRelayModel,
  clearBatchRelaySelection,
  closeBatchRelayDrawer,
  createBatchRelayDrawerState,
  failBatchRelayOptions,
  failBatchRelaySubmit,
  mergeBatchRelayOptions,
  openBatchRelayDrawer,
  renderBatchRelayDrawer,
  renderBatchRelayPickerLists,
  renderBatchRelaySubbarButton,
  selectAllBatchRelayItems,
  selectFailedBatchRelayItems,
  selectRecommendedBatchRelayItems,
  setBatchRelayFilter,
  setBatchRelayMode,
  setBatchRelayPickerQuery,
  syncBatchRelayDrawerPlan,
  toggleBatchRelayDismissNotices,
  toggleBatchRelayGroup,
  toggleBatchRelayItem,
  toggleBatchRelayPicker,
  toggleBatchRelayTreeExpand,
  type BatchRelayDrawerState,
  type BatchRelayScope
} from './batchRelayDrawer'
import {
  bindSearchClearControl,
  buildLocalSearchHitMap,
  buildSearchHitFingerprint,
  filterAndSortCardsBySearch,
  highlightRenderedMarkdownHtml,
  mergeSearchHitMaps,
  renderCardSearchSnippetRow,
  renderHighlightedPlainText,
  renderHighlightedTitleText,
  resolvePanelDisplayTitle
} from './panelSearch'
import {
  bindWindowActivityClass,
  createReviewArrivalTracker,
  renderCardDrawSheenLayer,
  renderNewReviewBadge3d
} from './reviewArrivalState'
import {
  ACTIVE_TAB_PREF_KEY,
  collectUnreadReviewCardIds,
  createWorkingToUnreadAutoSwitchTracker,
  isReviewConsumingAction,
  isUnreadHiddenPendingSubView,
  resolveCardListRowId,
  resolveRestoredReviewTab,
  type TopReviewTab
} from './reviewTabAutoSwitch'
import {
  buildActiveChildHighlightByParentId,
  buildRunningHierarchy,
  collectActiveWorkingParentIds,
  collectActiveWorkingProgressIds,
  formatWaitingChildrenDurationTitle,
  formatWaitingExternalDurationTitle,
  formatWorkingTabTooltip,
  isCardHardInterrupted,
  isWorkingGroupExpanded,
  normalizeCollapsedWorkingParentIds,
  normalizeCollapsedWorkingProgressIds,
  normalizeRunningViewMode,
  pruneCollapsedWorkingParentIds,
  pruneCollapsedWorkingProgressIds,
  renderFlatSubtaskEyebrow,
  renderRunningSubbar,
  renderSubtaskTreeDrawer,
  renderTreeHealthChipInner,
  resolveActiveChildHighlight,
  resolveCardInterruption,
  resolveWorkingCardTopState,
  RUNNING_VIEW_MODE_PREF_KEY,
  serializeCollapsedWorkingParentIds,
  serializeCollapsedWorkingProgressIds,
  toggleWorkingGroupExpanded,
  toggleWorkingSubtaskDetailExpanded,
  WORKING_COLLAPSED_PARENTS_PREF_KEY,
  WORKING_COLLAPSED_PROGRESS_PREF_KEY,
  type ActiveChildHighlightInfo,
  type RunningFlatItem,
  type RunningHierarchySummary,
  type RunningSubtaskNode,
  type RunningTreeHealth,
  type RunningViewMode
} from './runningGrouping'
import {
  DEFAULT_DONE_SUB_VIEW,
  DEFAULT_PENDING_SUB_VIEW,
  filterPendingCardsBySubView,
  filterTurnHistoryCards,
  formatDoneTabTooltip,
  normalizeDoneSubView,
  normalizePendingSubView,
  renderDecisionLinkedSessionBlock,
  renderDoneSubbar,
  renderPendingSubViewEmptyState,
  renderPendingSubbar,
  renderTurnHistoryCard,
  renderTurnHistoryEmptyState,
  resolvePanelTabCounts,
  resolvePendingSubViewFallback,
  sanitizeCachedBoardSnapshot,
  type DoneSubView,
  type PendingSubView
} from './polymorphicViews'
import { DONE_PAGE_DEFAULT_LIMIT, DONE_PAGE_MAX_LIMIT } from '../donePagination'
import {
  createDonePaginationStore,
  renderDonePaginationFooter,
  shouldTriggerDoneInfiniteScroll,
  type DoneDisplayView
} from './donePaginationState'
import {
  hydrateCollapsedWorkingTaskSteps,
  isTaskStepsDefaultOpen,
  pruneLeftWorkingTaskStepsOverrides,
  resolveTaskStepsExpanded,
  syncWorkingSubtaskDetailToTaskStepsOverride,
  syncWorkingTaskStepsToggle,
  toggleTaskStepsOverride
} from './taskStepsState'
import {
  buildBgTasksFingerprint,
  pruneBgTasksExpandedIds,
  renderBgTasksBlock,
  toggleBgTasksExpanded
} from './bgTasksState'
import {
  LANGUAGE_STORAGE_KEY,
  applyStaticI18n,
  getLocale,
  interruptionLabel,
  localizeSentinelText,
  normalizeLocale,
  setLocale,
  t,
  toggleLocale,
  type Locale
} from '../i18n/index'
import {
  getOtherInputPlaceholder,
  getOtherOptionLabel,
  buildCardQuestionAnswerPayload,
  buildOtherRowView,
  buildQuestionSignature,
  clearCardQuestionDrafts,
  evaluateCardQuestions,
  normalizeQuestionOptions,
  pruneStaleQuestionDrafts,
  selectPresetOption,
  shouldPreserveFocusedCardDuringRefresh,
  toggleOtherOption,
  updateOtherText,
  type CardQuestionsEvaluation,
  type NormalizedQuestionView,
  type QuestionDraftStore,
  type QuestionSelectionState
} from './questionAnswerState'
import {
  createOptimisticBoardOverlay,
  createOptimisticTodoOverlay,
  type OptimisticBoardMutation,
  type OptimisticTodoMutation
} from './optimisticState'
import { createLatestRequestTracker, createSearchDebouncer, createSubmitGuard } from './submitGuard'
import {
  createCardExitController,
  shouldAnimateCardExit,
  shouldElementAnimateExit,
  type CardExitContext
} from './cardExitTransition'
import {
  buildFieldErrorId,
  renderCardDetailSkeleton,
  renderInlineFieldError,
  renderReviewListSkeleton,
  renderTodoListSkeleton,
  renderWorklogListSkeleton,
  resolveTooltipOpenDelayMs,
  validateReplyText,
  validateTodoTitle,
  validateTodoWorkspace
} from './uxBaseline'

type SidebarMode = 'review' | 'worklog' | 'todos'
type WorklogRange = 'today' | 'yesterday' | 'week'

interface ToastItem {
  id: string
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'accent'
  text: string
  actionLabel?: string
  onAction?: () => void
  timer?: number
}

const VIEW_CACHE_KEY = 'board-view-cache-v1'
const HUB_VIEW_PREF_KEY = 'hub-preferred-view-v1'

// --- Runtime UI State ---
let activeMode: SidebarMode = 'review'
let activeTab: TopReviewTab = 'review'
let densityOverride: DensityMode | null = null
let workspaceFilter = '__all__'
let searchQuery = ''
let pendingSubView: PendingSubView = DEFAULT_PENDING_SUB_VIEW
let lastActivePendingSubView: Exclude<PendingSubView, 'snoozed'> = 'all'
let lastPendingSubViewScopeKey: string | null = null
let lastPendingSubViewVisibleCount: number | null = null
let snoozedPillPulseUntil = 0
let snoozedPillPulseTimer: number | null = null
let doneSubView: DoneSubView = DEFAULT_DONE_SUB_VIEW
let optimisticFocus: OptimisticFocusState | null = null
let optimisticFocusTimer: number | null = null
let openCardRequestSeq = 0
let activeTurnHistoryId: string | null = null
let editingTitleCardId: string | null = null
let editingTitleDraft = ''
let editingTitleInitial = ''
let editingTitleSaving = false

let baseBoard: BoardSnapshot | null = null
let board: BoardSnapshot | null = null
let worklog: WorklogSnapshot | null = null
let baseTodos: TodoSnapshot | null = null
let todos: TodoSnapshot | null = null

const boardOverlay = createOptimisticBoardOverlay()
const todoOverlay = createOptimisticTodoOverlay()
const submitGuard = createSubmitGuard()
const latestRequests = createLatestRequestTracker()
const searchDebouncer = createSearchDebouncer(120)
let searchRpcSeq = 0
let localSearchHitsById = new Map<string, BoardSearchCardHit>()
let remoteSearchHitsById: Map<string, BoardSearchCardHit> | null = null
let remoteSearchQuery = ''
let remoteSearchWorkspace = '__all__'
let activeSearchHitsById = new Map<string, BoardSearchCardHit>()
const donePagination = createDonePaginationStore()
let donePaginationSearchHitsById = new Map<string, BoardSearchCardHit>()
let lastDoneDisplayView: DoneDisplayView | null = null
let doneAutoFetchScheduledKey = ''
let pendingDebouncedSearchQuery = ''
const cardExitController = createCardExitController()
let lastExitContext: CardExitContext | null = null

function captureExitContext(): CardExitContext {
  return {
    mode: activeMode,
    tab: activeTab,
    searchQuery: searchQuery.trim(),
    workspaceFilter,
    showingArchived: doneSubView === 'archived',
    pendingSubView,
    doneSubView,
    runningViewMode,
    hasBoard: Boolean(board)
  }
}

const replyFieldErrors = new Map<string, string>()
const questionFieldErrors = new Map<string, { qIdx: number | null; message: string }>()
const todoDispatchErrors = new Map<string, string>()

const reviewArrivalTracker = createReviewArrivalTracker()
const workingToUnreadTracker = createWorkingToUnreadAutoSwitchTracker()

function findBoardCardById(cardId: string): ReviewCard | undefined {
  return donePagination.findCardById(board, cardId) ?? board?.foldedFailureCards?.find((c) => c.id === cardId)
}

function findBoardTurnHistoryById(turnId: string): import('../protocol').TurnHistoryCard | undefined {
  return donePagination.findTurnHistoryById(board, turnId)
}

function setBaseBoard(next: BoardSnapshot | null): void {
  baseBoard = next
  donePagination.reconcileWithBoardSnapshot(baseBoard)
  board = boardOverlay.project(baseBoard)
  reviewArrivalTracker.syncBoard(board)
  syncNeedsYouRoutesFromBoard(board)
  recomputeActiveSearchHits()
}

function reprojectBoard(): void {
  board = boardOverlay.project(baseBoard)
  reviewArrivalTracker.syncBoard(board)
  recomputeActiveSearchHits()
}

function triggerCardDrawAnimation(el: HTMLElement): void {
  el.classList.add('is-card-draw-enter')
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    el.classList.remove('is-card-draw-enter')
    el.removeEventListener('animationend', onAnimEnd)
  }
  const onAnimEnd = (ev: AnimationEvent): void => {
    if (ev.target === el) cleanup()
  }
  el.addEventListener('animationend', onAnimEnd)
  window.setTimeout(cleanup, 650)
}

function ackReviewCardInteraction(cardId: string, opts?: { patchDom?: boolean }): void {
  if (!cardId) return
  const changed = reviewArrivalTracker.markInteracted(cardId)
  if (!changed) return
  void orca.plugin.request('card.ackNew', { id: cardId }).catch(() => undefined)
  if (opts?.patchDom) {
    const cardEl = reviewListEl.querySelector<HTMLElement>(`article[data-card-id="${CSS.escape(cardId)}"]`)
    if (cardEl) {
      cardEl.classList.remove('is-new-review', 'is-new')
      cardEl.querySelector('[data-new-badge="1"]')?.remove()
      cardEl.querySelector('.card-draw-sheen')?.remove()
    }
  }
}

function setBaseTodos(next: TodoSnapshot | null): void {
  baseTodos = next
  todos = todoOverlay.project(baseTodos)
}

function reprojectTodos(): void {
  todos = todoOverlay.project(baseTodos)
}

let worklogRange: WorklogRange = 'today'
let busyIds = new Set<string>()
let resumingIds = new Set<string>()
const quotingCardIds = new Set<string>()
const quoteFeedback = new Map<string, { state: 'inserted' | 'copied'; timer: number }>()
// Standalone searchable Agent / model switcher modal: rendered in top-level #resume-switcher-root (0px card height shift).
let switcher: SwitcherState | null = null
let pendingSwitcherAutoFocus = false
let cachedResumeCatalog: (CachedResumeCatalog & { fetchedAt: number }) | null = null
const needsYouRelayFreshIds = new Set<string>()
const switchSuccess = new Map<string, SwitchSuccess>()
let seenReviewIds = new Set<string>()
let expandedDetailIds = new Set<string>()
let taskStepsOpenOverride = new Map<string, boolean>()
let expandedBgTaskCardIds = new Set<string>()
let collapsedContextIds = new Set<string>()
let expandedWlChildrenIds = new Set<string>()
let runningViewMode: RunningViewMode = 'grouped'
let userPickedRunningViewManually = false
const collapsedWorkingParentIds = new Set<string>()
const filterCollapsedWorkingParentIds = new Set<string>()
const collapsedWorkingProgressIds = new Set<string>()
const knownWorkingProgressIds = new Set<string>()
let justExpandedWorkingParentId: string | null = null

function persistCollapsedWorkingParentIds(): void {
  void orca.storage
    .set(WORKING_COLLAPSED_PARENTS_PREF_KEY, serializeCollapsedWorkingParentIds(collapsedWorkingParentIds))
    .catch(() => undefined)
}

function persistCollapsedWorkingProgressIds(): void {
  void orca.storage
    .set(WORKING_COLLAPSED_PROGRESS_PREF_KEY, serializeCollapsedWorkingProgressIds(collapsedWorkingProgressIds))
    .catch(() => undefined)
}

function pruneStaleCollapsedWorkingParents(snapshot: BoardSnapshot): void {
  if (collapsedWorkingParentIds.size === 0 || snapshot.error) return
  const liveWorkingIds = collectActiveWorkingParentIds(snapshot.workingTree, snapshot.cards)
  if (pruneCollapsedWorkingParentIds(collapsedWorkingParentIds, liveWorkingIds)) {
    persistCollapsedWorkingParentIds()
  }
}

function pruneStaleWorkingProgressStates(snapshot: BoardSnapshot): void {
  if (snapshot.error) return
  const liveWorkingProgressIds = collectActiveWorkingProgressIds(snapshot.workingTree, snapshot.cards)
  const prunedCollapsedIds: string[] = []
  if (pruneCollapsedWorkingProgressIds(collapsedWorkingProgressIds, liveWorkingProgressIds, prunedCollapsedIds)) {
    persistCollapsedWorkingProgressIds()
  }
  pruneLeftWorkingTaskStepsOverrides(
    taskStepsOpenOverride,
    knownWorkingProgressIds,
    liveWorkingProgressIds,
    prunedCollapsedIds
  )
  pruneBgTasksExpandedIds(expandedBgTaskCardIds, snapshot.cards)
  knownWorkingProgressIds.clear()
  for (const id of liveWorkingProgressIds) {
    knownWorkingProgressIds.add(id)
  }
}
let userPickedTabManually = false
let isBootHydrating = true
let isInitialLiveRender = false
let detailCache = new Map<string, { hash: string; text: string; prompt?: string; loading?: boolean }>()
let detailCacheVersion = 0
let openReplyCardId: string | null = null
let replyDrafts = new Map<string, string>()
let questionDrafts: QuestionDraftStore = new Map()
const needsYouRouteDrafts = new Map<string, NeedsYouRouteDraft>()
const needsYouRouteOverrides = new Map<string, NeedsYouReplyRoute>()
let batchRelayState: BatchRelayDrawerState = createBatchRelayDrawerState()
let isImeComposing = false
let deferredReviewRender = false
const cardRenderHtmlCache = new WeakMap<HTMLElement, string>()
let lastReviewSubbarHtml = ''
let lastTodoSubbarHtml = ''
let lastListTailHtml = ''
let lastStaticListHtml = ''
let lastListRenderFingerprint = ''

interface VirtualListRowLike {
  id: string
}

interface VirtualListSession {
  listKey: string
  cards: readonly VirtualListRowLike[]
  renderCard: (card: VirtualListRowLike, index: number) => string
  resolveSessionKey: (card: VirtualListRowLike) => string
  onCardInserted?: (el: HTMLElement) => void
  gap: number
  estimatedItemHeight: number
  viewportEl: HTMLElement
  topSpacerEl: HTMLElement
  itemsEl: HTMLElement
  bottomSpacerEl: HTMLElement
  tailEl: HTMLElement
  lastRangeKey: string
}

const virtualListEngine = new VirtualListEngine({
  threshold: VIRTUAL_LIST_THRESHOLD,
  estimatedItemHeight: DEFAULT_ESTIMATED_ITEM_HEIGHT,
  gap: DEFAULT_ITEM_GAP,
  overscan: DEFAULT_OVERSCAN
})
const tabScrollMemory = createTabScrollMemory()
const pointerFocusScrollGuard = createPointerFocusScrollGuard()
const newAboveClickGuard = createFloatingBannerClickGuard()
let activeVirtualSession: VirtualListSession | null = null
let virtualScrollRaf = 0
let lastKnownListWidth = 300
let pendingRestoreScrollTop: number | null = null
let newPendingAboveCount = 0
let openDispatchTodoId: string | null = null
let dispatchSelections = new Map<string, { workspaceId: string; agent: string }>()
let toasts: ToastItem[] = []
let toastSeq = 0

// --- DOM References ---
const densityBtn = document.getElementById('density-btn') as HTMLButtonElement
const langBtn = document.getElementById('lang-btn') as HTMLButtonElement | null
const openHubBtn = document.getElementById('open-hub-btn') as HTMLButtonElement
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement
const viewReview = document.getElementById('view-review') as HTMLElement
const viewWorklog = document.getElementById('view-worklog') as HTMLElement
const viewTodos = document.getElementById('view-todos') as HTMLElement
const searchInput = document.getElementById('review-search') as HTMLInputElement
const searchClearBtn = document.getElementById('review-search-clear') as HTMLButtonElement | null
const workspaceSelect = document.getElementById('review-workspace') as HTMLSelectElement
const reviewSubbarHostEl = document.getElementById('review-subbar-host') as HTMLElement | null
const reviewListEl = document.getElementById('review-list') as HTMLElement
const newAboveDockEl = document.getElementById('new-above-dock') as HTMLElement | null
const newAbovePillEl = document.getElementById('new-above-pill') as HTMLButtonElement | null
const worklogListEl = document.getElementById('worklog-list') as HTMLElement
const todoSubbarHostEl = document.getElementById('todo-subbar-host') as HTMLElement | null
const todoListEl = document.getElementById('todo-list') as HTMLElement
const todoQuickForm = document.getElementById('todo-quick-form') as HTMLFormElement
const todoQuickInput = document.getElementById('todo-quick-input') as HTMLInputElement
const todoQuickErrorEl = document.getElementById('todo-quick-error') as HTMLElement | null
const batchRelayRootEl = document.getElementById('batch-relay-root') as HTMLElement | null
const resumeSwitcherRootEl = document.getElementById('resume-switcher-root') as HTMLElement | null
const toastDockEl = document.getElementById('toast-dock') as HTMLElement

function setTodoQuickError(message: string | null): void {
  if (message) {
    if (todoQuickErrorEl) {
      todoQuickErrorEl.textContent = message
      todoQuickErrorEl.hidden = false
    }
    todoQuickInput.classList.add('is-field-invalid')
    todoQuickInput.setAttribute('aria-invalid', 'true')
    todoQuickInput.setAttribute('aria-describedby', 'todo-quick-error')
  } else {
    if (todoQuickErrorEl) {
      todoQuickErrorEl.textContent = ''
      todoQuickErrorEl.hidden = true
    }
    todoQuickInput.classList.remove('is-field-invalid')
    todoQuickInput.removeAttribute('aria-invalid')
    todoQuickInput.removeAttribute('aria-describedby')
  }
}

const odoContainers: Record<TopReviewTab, HTMLElement> = {
  review: document.getElementById('odo-review') as HTMLElement,
  working: document.getElementById('odo-working') as HTMLElement,
  done: document.getElementById('odo-done') as HTMLElement
}

// Initialize static odometer DOM shells once so subsequent updates smoothly roll digits.
for (const key of ['review', 'working', 'done'] as const) {
  odoContainers[key].innerHTML = odometerHtml(0, key)
}

function triggerSnoozedPillPulse(): void {
  snoozedPillPulseUntil = Date.now() + 680
  if (snoozedPillPulseTimer !== null) {
    window.clearTimeout(snoozedPillPulseTimer)
  }
  snoozedPillPulseTimer = window.setTimeout(() => {
    snoozedPillPulseTimer = null
    ;(reviewSubbarHostEl ?? reviewListEl)
      .querySelector<HTMLElement>('.pending-snoozed-btn')
      ?.classList.remove('is-snooze-pulse')
  }, 700)
}

function getDensity(): DensityMode {
  return densityOverride ?? board?.settings?.defaultDensity ?? 'standard'
}

// --- Toast Manager (fixed bottom-center, 0px layout shift) ---
function dismissToast(id: string): void {
  const idx = toasts.findIndex((t) => t.id === id)
  if (idx === -1) return
  const [removed] = toasts.splice(idx, 1)
  if (removed.timer) window.clearTimeout(removed.timer)
  renderToasts()
}

function pushToast(
  text: string,
  opts?: {
    tone?: ToastItem['tone']
    ttlMs?: number
    actionLabel?: string
    onAction?: () => void
    replaceId?: string
  }
): string {
  const id = opts?.replaceId || `t-${++toastSeq}`
  dismissToast(id)
  const item: ToastItem = {
    id,
    tone: opts?.tone ?? 'neutral',
    text,
    actionLabel: opts?.actionLabel,
    onAction: opts?.onAction
  }
  const ttl = opts?.ttlMs ?? 3600
  if (ttl > 0) {
    item.timer = window.setTimeout(() => dismissToast(id), ttl)
  }
  toasts.push(item)
  if (toasts.length > 3) {
    const oldest = toasts.shift()
    if (oldest?.timer) window.clearTimeout(oldest.timer)
  }
  renderToasts()
  return id
}

let localeInitialized = false

function applyLocale(next: Locale, forceRender = false): void {
  const normalized = normalizeLocale(next)
  const changed = !localeInitialized || getLocale() !== normalized
  localeInitialized = true
  setLocale(normalized)
  applyStaticI18n(document, normalized)
  if (!changed && !forceRender) return
  lastReviewSubbarHtml = ''
  lastTodoSubbarHtml = ''
  lastListTailHtml = ''
  lastStaticListHtml = ''
  renderActiveMode()
  renderToasts()
}

function renderToasts(): void {
  if (toasts.length === 0) {
    toastDockEl.innerHTML = ''
    return
  }
  const closeAria = esc(t('common.close'))
  toastDockEl.innerHTML = toasts
    .map(
      (tItem) => `
      <div class="toast toast-${tItem.tone}" data-toast-id="${esc(tItem.id)}">
        <span class="toast-dot" aria-hidden="true"></span>
        <span class="toast-text">${esc(tItem.text)}</span>
        ${
          tItem.actionLabel
            ? `<button class="btn btn-xs btn-solid-accent toast-action" type="button" data-toast-action="${esc(tItem.id)}">${esc(tItem.actionLabel)}</button>`
            : ''
        }
        <button class="btn btn-xs btn-ghost toast-close" type="button" data-toast-close="${esc(tItem.id)}" aria-label="${closeAria}">×</button>
      </div>`
    )
    .join('')
}

// --- Filtering & Counts ---
function recomputeActiveSearchHits(): void {
  const trimmed = searchQuery.trim()
  if (!trimmed || !board) {
    localSearchHitsById = new Map()
    activeSearchHitsById = new Map()
    if (!trimmed) {
      remoteSearchHitsById = null
      remoteSearchQuery = ''
    }
    return
  }
  localSearchHitsById = buildLocalSearchHitMap(board, trimmed, workspaceFilter)
  const validRemote =
    remoteSearchHitsById && remoteSearchQuery === trimmed && remoteSearchWorkspace === workspaceFilter
      ? remoteSearchHitsById
      : null
  activeSearchHitsById = mergeSearchHitMaps(localSearchHitsById, validRemote)
}

function getActiveSearchHit(cardId: string): BoardSearchCardHit | undefined {
  if (!searchQuery.trim()) return undefined
  return activeSearchHitsById.get(cardId) ?? donePaginationSearchHitsById.get(cardId)
}

function requestDonePage(opts: {
  subView?: DoneSubView
  offset?: number
  limit?: number
  replace?: boolean
  workspace?: string
  query?: string
}): void {
  if (!board) return
  const subView = opts.subView ?? doneSubView
  const ws = opts.workspace ?? workspaceFilter
  const q = (opts.query ?? searchQuery).trim()
  const existing = donePagination.getPage(subView, ws, q)
  if (!opts.replace && existing?.loading) return

  const offset = Math.max(0, Math.floor(opts.offset ?? 0))
  const limit = Math.min(DONE_PAGE_MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? DONE_PAGE_DEFAULT_LIMIT)))
  const scopeKey = `${subView}\0${ws}\0${q}`
  const channel = `done-page:${scopeKey}`
  const req = latestRequests.next(channel)

  donePagination.markLoading(subView, ws, q, true)
  if (
    activeMode === 'review' &&
    activeTab === 'done' &&
    doneSubView === subView &&
    workspaceFilter === ws &&
    searchQuery.trim() === q
  ) {
    renderReviewView()
  }

  void orca.plugin
    .request('board.queryDone', {
      subView,
      offset,
      limit,
      ...(q ? { searchQuery: q } : {}),
      ...(ws !== '__all__' ? { workspaceFilter: ws } : {})
    })
    .then((res) => {
      if (!req.isCurrent()) return
      donePagination.applyPageResponse(ws, q, res, { replace: opts.replace })
      if (activeMode === 'review') {
        if (activeTab === 'done') {
          renderReviewView()
        } else {
          updateTabOdometers(getFilteredCards())
        }
      } else {
        updateTabOdometers(getFilteredCards())
      }
    })
    .catch((err) => {
      if (!req.isCurrent()) return
      donePagination.markError(subView, ws, q, (err as Error)?.message || t('common.requestFailed'))
      if (activeMode === 'review' && activeTab === 'done') {
        renderReviewView()
      }
    })
}

function loadNextDonePage(opts?: { allowRetry?: boolean }): void {
  if (!board || activeMode !== 'review' || activeTab !== 'done' || !lastDoneDisplayView) return
  if (lastDoneDisplayView.loading) return
  if (lastDoneDisplayView.error && !opts?.allowRetry) return
  if (!lastDoneDisplayView.hasMore && !lastDoneDisplayView.error) return
  requestDonePage({
    subView: lastDoneDisplayView.subView,
    offset: lastDoneDisplayView.nextRequestOffset,
    replace: lastDoneDisplayView.isFiltered && !lastDoneDisplayView.fetchedFromServer
  })
}

function maybeAutoLoadMoreDone(): void {
  if (!board || activeMode !== 'review' || activeTab !== 'done' || !lastDoneDisplayView) return
  if (lastDoneDisplayView.loading || lastDoneDisplayView.error || !lastDoneDisplayView.hasMore) return
  const hitBottom = shouldTriggerDoneInfiniteScroll({
    scrollTop: reviewListEl.scrollTop,
    clientHeight: reviewListEl.clientHeight,
    scrollHeight: reviewListEl.scrollHeight
  })
  if (hitBottom) {
    loadNextDonePage()
  }
}

function triggerBoardSearchRpc(rawQuery: string): void {
  const trimmed = rawQuery.trim()
  if (pendingDebouncedSearchQuery === trimmed) {
    pendingDebouncedSearchQuery = ''
  }
  const ws = workspaceFilter
  const seq = ++searchRpcSeq
  if (!trimmed) {
    remoteSearchHitsById = null
    remoteSearchQuery = ''
    recomputeActiveSearchHits()
    return
  }
  if (activeMode === 'review' && activeTab === 'done') {
    requestDonePage({ subView: doneSubView, offset: 0, replace: true, workspace: ws, query: trimmed })
  }
  void orca.plugin
    .request('board.search', { query: trimmed, workspace: ws, includeArchived: true })
    .then((res) => {
      if (seq !== searchRpcSeq) return
      if (searchQuery.trim() !== trimmed || workspaceFilter !== ws) return
      const nextMap = new Map<string, BoardSearchCardHit>()
      for (const hit of res.hits) {
        nextMap.set(hit.cardId, hit)
      }
      remoteSearchHitsById = nextMap
      remoteSearchQuery = trimmed
      remoteSearchWorkspace = ws
      recomputeActiveSearchHits()
      if (activeMode === 'review') {
        renderReviewView()
      } else {
        updateTabOdometers(getFilteredCards())
      }
    })
    .catch(() => {
      // Keep instant local fuzzy hits active when RPC is unavailable.
    })
}

function getFilteredCards(): ReviewCard[] {
  if (!board) return []
  return filterAndSortCardsBySearch(board.cards, searchQuery, workspaceFilter, activeSearchHitsById)
}

function isCardReadPending(card: Pick<ReviewCard, 'reviewReadState' | 'attention'>): boolean {
  return card.reviewReadState === 'read' || card.attention === 'read'
}

/** Batch actions cover subtasks and same-cause members too, even though they have no Pending card of their own. */
function withFoldedFailures(cards: readonly ReviewCard[]): ReviewCard[] {
  return [...cards, ...(board?.foldedFailureCards ?? [])]
}

const recoveryNotesOf = (card: ReviewCard): string =>
  renderRecoveryNotes(card, {
    findCard: findBoardCardById,
    isBusy: (id) => busyIds.has(id),
    isResuming: (id) => resumingIds.has(id)
  })

function getOrderedReviewCards(cards: readonly ReviewCard[]): ReviewCard[] {
  const reviewCards = cards.filter((c) => c.bucket === 'review')
  if (searchQuery.trim()) return reviewCards
  return prioritizeBlockingReviewCards(reviewCards)
}

function getFilteredArchivedCards(): ReviewCard[] {
  if (!board?.archivedCards?.length) return []
  return filterAndSortCardsBySearch(board.archivedCards, searchQuery, workspaceFilter, activeSearchHitsById)
}

function getRunningHierarchy(): RunningHierarchySummary {
  const allCards = [...(board?.cards ?? []), ...(board?.foldedFailureCards ?? [])]
  const workingTree = board?.workingTree
  const q = searchQuery.trim()
  const isFiltered = workspaceFilter !== '__all__' || q.length > 0
  if (!isFiltered) {
    return buildRunningHierarchy(workingTree, allCards, { isFiltered: false })
  }
  const matchingIds = new Set<string>()
  const cardById = new Map<string, ReviewCard>()
  for (const c of allCards) {
    if (c?.id) cardById.set(c.id, c)
  }
  const matchesCard = (c: ReviewCard): boolean => {
    if (workspaceFilter !== '__all__' && c.workspace !== workspaceFilter && c.botName !== workspaceFilter) {
      return false
    }
    if (!q) return true
    return activeSearchHitsById.has(c.id)
  }
  for (const c of allCards) {
    if (c.bucket === 'working' && matchesCard(c)) {
      matchingIds.add(c.id)
    }
  }
  if (workingTree?.nodesById) {
    const qLower = q.toLowerCase()
    for (const node of Object.values(workingTree.nodesById)) {
      for (const ref of node.interruptedChildRefs ?? []) {
        const refCard = cardById.get(ref.sessionId)
        if (refCard) {
          if (matchesCard(refCard)) matchingIds.add(ref.sessionId)
        } else {
          if (workspaceFilter !== '__all__' && ref.botName !== workspaceFilter) continue
          if (!q || ref.title.toLowerCase().includes(qLower) || (ref.botName ?? '').toLowerCase().includes(qLower)) {
            matchingIds.add(ref.sessionId)
          }
        }
      }
    }
  }
  return buildRunningHierarchy(workingTree, allCards, { isFiltered: true, matchingIds })
}

function syncWorkspaceSelect(): void {
  if (!board) return
  const opts = board.workspaces || []
  const prev = workspaceFilter
  const desiredValues = new Set(['__all__', ...opts.map((w) => w.name)])
  if (!desiredValues.has(workspaceFilter)) {
    workspaceFilter = '__all__'
  }
  const html = [
    `<option value="__all__">${esc(t('panel.allWorkspaces'))}</option>`,
    ...opts.map((w) => {
      const count = w.reviewCount + w.workingCount
      const suffix = count > 0 ? ` (${count})` : ''
      const displayName = localizeSentinelText(w.name) || w.name
      return `<option value="${esc(w.name)}">${esc(displayName)}${suffix}</option>`
    })
  ].join('')
  if (workspaceSelect.innerHTML !== html) {
    workspaceSelect.innerHTML = html
  }
  workspaceSelect.value = workspaceFilter === prev ? prev : '__all__'
}

function resolveEffectiveTabCounts(
  filtered: readonly ReviewCard[],
  filteredWorkingSummary: Pick<RunningHierarchySummary, 'mainCount'> | null,
  isFiltered: boolean
): Record<ReviewBucket, number> {
  const base = resolvePanelTabCounts(board, filtered, filteredWorkingSummary, isFiltered)
  if (!isFiltered || !board) return base
  const serverFilteredDone = donePagination.getFilteredCounts(workspaceFilter, searchQuery)
  if (serverFilteredDone) {
    return { ...base, done: serverFilteredDone.done }
  }
  const trimmed = searchQuery.trim()
  if (trimmed && remoteSearchHitsById && remoteSearchQuery === trimmed && remoteSearchWorkspace === workspaceFilter) {
    let remoteDoneHits = 0
    for (const hit of remoteSearchHitsById.values()) {
      if (hit.bucket === 'done' && !hit.archived) remoteDoneHits += 1
    }
    if (remoteDoneHits > base.done) {
      return { ...base, done: remoteDoneHits }
    }
  }
  return base
}

function getCurrentActivePendingCount(): number | undefined {
  if (!board) return undefined
  const filtered = getFilteredCards()
  const isFiltered = workspaceFilter !== '__all__' || searchQuery.trim().length > 0
  return resolveEffectiveTabCounts(filtered, null, isFiltered).review
}

function updateTabOdometers(filtered: ReviewCard[], precomputedCounts?: Record<ReviewBucket, number>): void {
  const isFiltered = workspaceFilter !== '__all__' || searchQuery.trim().length > 0
  const counts =
    precomputedCounts ?? resolveEffectiveTabCounts(filtered, isFiltered ? getRunningHierarchy() : null, isFiltered)
  const reviewCards = filtered.filter((c) => c.bucket === 'review')
  const unreadCards = reviewCards.filter((c) => !isCardReadPending(c))
  const reviewUnreadCount = !isFiltered && board && typeof board.counts.reviewUnread === 'number'
    ? board.counts.reviewUnread
    : unreadCards.length
  const reviewReadCount = !isFiltered && board && typeof board.counts.reviewRead === 'number'
    ? board.counts.reviewRead
    : Math.max(0, counts.review - reviewUnreadCount)

  for (const key of ['review', 'working', 'done'] as const) {
    const odoEl = odoContainers[key].querySelector<HTMLElement>('.odometer')
    updateOdometerEl(odoEl, counts[key])
  }

  const reviewBadgeEl = document.getElementById('review-tab-badge')
  const reviewUnreadChipEl = document.getElementById('review-unread-chip')
  const reviewCountSepEl = document.getElementById('review-count-sep')
  const hasUnread = reviewUnreadCount > 0
  const hasBothUnreadAndRead = hasUnread && reviewReadCount > 0
  if (reviewUnreadChipEl && reviewCountSepEl) {
    reviewUnreadChipEl.hidden = !hasBothUnreadAndRead
    reviewCountSepEl.hidden = !hasBothUnreadAndRead
    if (hasBothUnreadAndRead) {
      reviewUnreadChipEl.textContent = String(reviewUnreadCount)
    }
  }

  const reviewTabBtn = document.querySelector<HTMLButtonElement>('.tab-btn[data-tab="review"]')
  if (reviewTabBtn) {
    const reviewTip = hasBothUnreadAndRead
      ? t('panel.tab.reviewTooltip', { total: counts.review, unread: reviewUnreadCount, read: reviewReadCount })
      : hasUnread
        ? t('panel.tab.reviewTooltipUnreadOnly', { unread: reviewUnreadCount })
        : reviewReadCount > 0
          ? t('panel.tab.reviewTooltipReadOnly', { read: reviewReadCount })
          : ''
    if (reviewTip) reviewTabBtn.setAttribute('title', reviewTip)
    else reviewTabBtn.removeAttribute('title')
  }

  const workingTabBtn = document.querySelector<HTMLButtonElement>('.tab-btn[data-tab="working"]')
  if (workingTabBtn) {
    const workingTip = !isFiltered && board ? formatWorkingTabTooltip(board.counts) : ''
    if (workingTip) workingTabBtn.setAttribute('title', workingTip)
    else workingTabBtn.removeAttribute('title')
  }
  const doneTabBtn = document.querySelector<HTMLButtonElement>('.tab-btn[data-tab="done"]')
  if (doneTabBtn) {
    const doneTip = formatDoneTabTooltip(board, isFiltered)
    if (doneTip) doneTabBtn.setAttribute('title', doneTip)
    else doneTabBtn.removeAttribute('title')
  }
  const hasActionRequired = resolveReviewStrobeLevel(unreadCards) === 'red-fast'
  const reviewCountTarget = reviewBadgeEl ?? odoContainers.review
  reviewCountTarget.classList.toggle('has-danger', hasActionRequired)
  reviewCountTarget.classList.toggle('has-unread', hasUnread && !hasActionRequired)
  reviewCountTarget.classList.toggle('is-read-only', !hasUnread && reviewReadCount > 0)
  if (reviewBadgeEl) {
    odoContainers.review.classList.toggle('has-danger', hasActionRequired && !hasBothUnreadAndRead)
  }

  const isViewingReviewTab = isUserViewingReviewTab({
    activeMode,
    activeTab,
    documentHidden: document.hidden
  })
  const allLiveUnreadIds = new Set<string>()
  for (const c of board?.cards || []) {
    if (c.bucket === 'review' && !isCardReadPending(c)) allLiveUnreadIds.add(c.id)
  }
  const unread = syncUnreadReviewState(unreadCards, seenReviewIds, isViewingReviewTab, allLiveUnreadIds)
  if (reviewTabBtn) {
    applyReviewTabStrobe(reviewTabBtn, hasUnread ? unread.strobeLevel : 'none')
  }
}

function syncHeaderControls(): void {
  const d = getDensity()
  densityBtn.textContent = d === 'compact' ? t('panel.density.compact') : t('panel.density.standard')
  densityBtn.hidden = activeMode !== 'review'

  document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
    const isAct = btn.dataset.mode === activeMode
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })

  viewReview.hidden = activeMode !== 'review'
  viewWorklog.hidden = activeMode !== 'worklog'
  viewTodos.hidden = activeMode !== 'todos'
}

// --- Card Renderers (Review Mode) ---
function isRecentNew(cardId: string, bucket: 'review' | 'working'): boolean {
  if (bucket === 'review') {
    return reviewArrivalTracker.isNewReview(cardId)
  }
  const arr = board?.recentArrivals
  if (!arr || arr.expiresAt <= Date.now()) return false
  return arr.workingIds.includes(cardId)
}

function renderReplyComposer(cardId: string, placeholder: string, submitAction: string, submitLabel: string): string {
  const draft = replyDrafts.get(cardId) || ''
  const busy = busyIds.has(cardId)
  const submitDisabled = busy || !hasNonEmptyReplyDraft(draft)
  const fieldErr = replyFieldErrors.get(cardId) || ''
  const errId = buildFieldErrorId('reply', cardId)
  const invalidAttrs = fieldErr ? ` aria-invalid="true" aria-describedby="${esc(errId)}"` : ''
  return `
    <div class="reply-box">
      <textarea
        class="textarea-input${fieldErr ? ' is-field-invalid' : ''}"
        data-reply-input="${esc(cardId)}"
        placeholder="${esc(placeholder)}"${invalidAttrs}
        ${busy ? 'disabled' : ''}
      >${esc(draft)}</textarea>
      ${renderInlineFieldError(errId, fieldErr)}
      <div class="reply-footer">
        <span class="reply-shortcut-hint">${esc(t('card.replyShortcut'))}</span>
        <div class="btn-row">
          <button class="btn btn-xs btn-ghost" type="button" data-action="close-reply" data-id="${esc(cardId)}">${esc(t('common.cancel'))}</button>
          <button
            class="btn btn-xs btn-solid-accent reply-submit-btn"
            type="button"
            data-action="${esc(submitAction)}"
            data-id="${esc(cardId)}"
            data-reply-submit="${esc(cardId)}"
            ${submitDisabled ? 'disabled' : ''}
          >${busy ? esc(t('card.replySending')) : esc(submitLabel)}</button>
        </div>
      </div>
    </div>`
}

function autoResizeDirectReplyTextarea(ta: HTMLTextAreaElement): void {
  if (!ta.value) {
    if (ta.style.height) ta.style.height = ''
    return
  }
  const minH = getDensity() === 'compact' ? 38 : 44
  ta.style.height = 'auto'
  const scrollH = typeof ta.scrollHeight === 'number' && Number.isFinite(ta.scrollHeight) ? ta.scrollHeight : 0
  if (scrollH <= 0) {
    ta.style.height = ''
    return
  }
  const nextHeight = Math.min(132, Math.max(minH, scrollH))
  ta.style.height = `${nextHeight}px`
}

function syncReplyComposerDomState(ta: HTMLTextAreaElement): void {
  const cardId = ta.dataset.replyInput
  const busy = Boolean(cardId && busyIds.has(cardId))
  const hasText = hasNonEmptyReplyDraft(ta.value)
  const box = typeof ta.closest === 'function' ? ta.closest<HTMLElement>('.reply-box') : null
  if (!box || typeof box.querySelector !== 'function') return
  const submitBtn = box.querySelector<HTMLButtonElement>('[data-reply-submit]')
  if (submitBtn) {
    submitBtn.disabled = busy || !hasText
  }
  if (ta.dataset.replyDirect === '1') {
    const readBtn = box.querySelector<HTMLButtonElement>('[data-reply-read]')
    if (readBtn?.classList) {
      readBtn.classList.toggle('btn-solid-success', !hasText)
      readBtn.classList.toggle('is-secondary', hasText)
    }
  }
}

// Empty / unanswered state keeps the normal label and is only grayed (aria-disabled, still clickable so a real
// attempt can show a light toast). Real `disabled` is reserved for in-flight submits.
function submitButtonStateAttrs(evaluation: CardQuestionsEvaluation, busy: boolean): string {
  if (busy) return 'disabled'
  return evaluation.canSubmit ? '' : 'aria-disabled="true"'
}

// Grows the in-place "其他" textarea with its content (single line minimum, ~160px cap, then scrolls).
function autoResizeTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto'
  const nextHeight = Math.min(160, Math.max(18, ta.scrollHeight))
  ta.style.height = `${nextHeight}px`
}

function focusOtherInput(cardId: string, qIdx: number): void {
  const ta = reviewListEl.querySelector<HTMLTextAreaElement>(
    `[data-other-input="${CSS.escape(cardId)}"][data-q-idx="${qIdx}"]`
  )
  if (!ta || ta.disabled) return
  ta.focus()
  const len = ta.value.length
  try {
    ta.setSelectionRange(len, len)
  } catch {
    // Ignore selection errors on unsupported environments.
  }
  autoResizeTextarea(ta)
}

function syncCardQuestionValidationDom(cardId: string, card: ReviewCard): void {
  const questions = card.itemQuestions
  if (!questions?.length) return
  const article = reviewListEl.querySelector<HTMLElement>(`article[data-card-id="${CSS.escape(cardId)}"]`)
  if (!article) return
  const evaluation = evaluateCardQuestions(questionDrafts, cardId, questions)
  const busy = busyIds.has(cardId)

  const submitBtn = article.querySelector<HTMLButtonElement>(`[data-item-submit="${CSS.escape(cardId)}"]`)
  if (submitBtn) {
    const effectiveRoute = getEffectiveNeedsYouRoute(card)
    const routeDraft = effectiveRoute?.kind === 'reroute_required' ? getSyncedNeedsYouRouteDraft(cardId, effectiveRoute) : undefined
    submitBtn.disabled = busy
    if (!busy && !evaluation.canSubmit) submitBtn.setAttribute('aria-disabled', 'true')
    else submitBtn.removeAttribute('aria-disabled')
    submitBtn.textContent = formatNeedsYouSubmitLabel(evaluation, questions.length, effectiveRoute, routeDraft, busy, t)
  }
}

function parseSingleHtmlElement(html: string): HTMLElement {
  const tpl = document.createElement('template')
  tpl.innerHTML = html.trim()
  return tpl.content.firstElementChild as HTMLElement
}

function resolveCardSessionKey(
  card: Pick<ReviewCard, 'id' | 'kind' | 'itemChatId' | 'isTurnSnapshot'>
): string {
  if (card.isTurnSnapshot) return ''
  return normalizeId(card.kind === 'item' && card.itemChatId ? card.itemChatId : card.id)
}

function resolveCardRowSessionKey(el: HTMLElement | null | undefined): string {
  if (!el) return ''
  const direct = (el.dataset?.sessionKey || '').trim()
  if (direct) return direct
  const nested = el.querySelector<HTMLElement>('[data-session-key]')
  if (nested?.dataset?.sessionKey) return nested.dataset.sessionKey.trim()
  return normalizeId(resolveCardListRowId(el))
}

function reconcileLiveDomOrder(
  desiredNodes: readonly HTMLElement[],
  container: HTMLElement = reviewListEl
): void {
  const active = document.activeElement as HTMLTextAreaElement | HTMLInputElement | null
  const preserveFocusedInput =
    active &&
    (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') &&
    typeof container.contains === 'function' &&
    container.contains(active)
      ? {
          el: active,
          start: active.selectionStart,
          end: active.selectionEnd,
          dir: active.selectionDirection
        }
      : null

  const liveChildren = (Array.from(container.children) as HTMLElement[]).filter(
    (c) => !cardExitController.isExitingElement(c) && !c.classList.contains('new-above-pill')
  )
  for (let i = 0; i < desiredNodes.length; i += 1) {
    const node = desiredNodes[i]
    const currentAtIdx = liveChildren[i]
    if (currentAtIdx === node) continue
    const oldIdx = liveChildren.indexOf(node)
    if (oldIdx >= 0) liveChildren.splice(oldIdx, 1)
    container.insertBefore(node, currentAtIdx ?? null)
    liveChildren.splice(i, 0, node)
  }

  if (
    preserveFocusedInput &&
    document.activeElement !== preserveFocusedInput.el &&
    container.contains(preserveFocusedInput.el)
  ) {
    try {
      preserveFocusedInput.el.focus({ preventScroll: true })
    } catch {
      preserveFocusedInput.el.focus()
    }
    if (
      typeof preserveFocusedInput.start === 'number' &&
      typeof preserveFocusedInput.end === 'number' &&
      typeof preserveFocusedInput.el.setSelectionRange === 'function'
    ) {
      try {
        preserveFocusedInput.el.setSelectionRange(
          preserveFocusedInput.start,
          preserveFocusedInput.end,
          preserveFocusedInput.dir ?? undefined
        )
      } catch {
        // Ignore selection errors on unsupported input types.
      }
    }
  }
}

function syncPinnedSubbarHost(
  hostEl: HTMLElement | null,
  subbarHtml: string,
  prevHtml: string
): string {
  if (!hostEl) return ''
  const normalized = subbarHtml.trim()
  if (!normalized) {
    if (!hostEl.hidden || prevHtml !== '' || hostEl.children.length > 0) {
      hostEl.innerHTML = ''
      hostEl.hidden = true
    }
    return ''
  }
  hostEl.hidden = false
  if (prevHtml === normalized && hostEl.children.length > 0) {
    return prevHtml
  }
  const nextNode = parseSingleHtmlElement(normalized)
  const prevNode = hostEl.firstElementChild as HTMLElement | null
  if (prevNode && prevNode.parentElement === hostEl) {
    replaceChildInPlace(hostEl, nextNode, prevNode)
  } else {
    hostEl.innerHTML = ''
    hostEl.appendChild(nextNode)
  }
  return normalized
}

function syncReviewSubbarDom(subbarHtml: string): void {
  lastReviewSubbarHtml = syncPinnedSubbarHost(reviewSubbarHostEl, subbarHtml, lastReviewSubbarHtml)
}

function syncTodoSubbarDom(subbarHtml: string): void {
  lastTodoSubbarHtml = syncPinnedSubbarHost(todoSubbarHostEl, subbarHtml, lastTodoSubbarHtml)
}

function transitionReviewListToEmpty(
  emptyHtml: string,
  allowExitAnimation: boolean,
  leadingSubbarHtml?: string
): void {
  syncReviewSubbarDom(leadingSubbarHtml ?? '')
  if (allowExitAnimation) {
    const exitingCandidates: Array<{ cardId: string; sessionKey?: string; el: HTMLElement }> = []
    for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
      if (cardExitController.isExitingElement(child)) continue
      const rowCardId = resolveCardListRowId(child)
      if (rowCardId) {
        exitingCandidates.push({ cardId: rowCardId, sessionKey: resolveCardRowSessionKey(child), el: child })
      }
    }
    if (exitingCandidates.length > 0) {
      for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
        if (cardExitController.isExitingElement(child)) continue
        if (!resolveCardListRowId(child)) {
          reviewListEl.removeChild(child)
        }
      }
      const { animatedCount } = cardExitController.animateRemovedCards(reviewListEl, exitingCandidates, {
        onAllDone: () => {
          if (activeMode === 'review') renderReviewView()
        }
      })
      if (animatedCount > 0) {
        lastStaticListHtml = ''
        return
      }
    } else if (cardExitController.activeCount() > 0) {
      return
    }
  }

  if (lastStaticListHtml !== emptyHtml) {
    lastStaticListHtml = emptyHtml
    reviewListEl.innerHTML = emptyHtml
  }
}

function replaceChildInPlace(parent: HTMLElement, fresh: HTMLElement, existing: HTMLElement): void {
  if (typeof parent.replaceChild === 'function') {
    parent.replaceChild(fresh, existing)
    return
  }
  parent.insertBefore(fresh, existing)
  parent.removeChild(existing)
}

function captureDomListScrollAnchor(): CapturedScrollAnchor {
  if (typeof reviewListEl.getBoundingClientRect !== 'function') {
    return { mode: 'top', scrollTop: reviewListEl.scrollTop || 0, prevIds: [] }
  }
  const containerRect = reviewListEl.getBoundingClientRect()
  const cards: CardRectLike[] = []
  for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
    if (cardExitController.isExitingElement(child) || child.classList.contains('new-above-pill')) continue
    const cardId = resolveCardListRowId(child)
    if (!cardId || typeof child.getBoundingClientRect !== 'function') continue
    const rect = child.getBoundingClientRect()
    cards.push({ cardId, top: rect.top, bottom: rect.bottom })
  }
  return captureScrollAnchorFromRects(reviewListEl.scrollTop, containerRect.top, cards)
}

function syncNewAboveBannerDom(): void {
  // Clean up any stray in-flow pill inside `#review-list` so the floating pill never shares scroll flow or stacking with cards.
  reviewListEl.querySelector<HTMLButtonElement>('button.new-above-pill')?.remove()
  if (
    activeMode !== 'review' ||
    activeTab !== 'review' ||
    pendingSubView === 'snoozed' ||
    newPendingAboveCount <= 0 ||
    reviewListEl.scrollTop <= SCROLL_TOP_PIN_THRESHOLD_PX
  ) {
    newPendingAboveCount = 0
    if (newAboveDockEl) newAboveDockEl.hidden = true
    if (newAbovePillEl && newAbovePillEl.textContent) newAbovePillEl.textContent = ''
    return
  }
  const label = t('panel.review.newAboveBanner', { count: newPendingAboveCount })
  if (newAbovePillEl) {
    if (newAbovePillEl.textContent !== label) newAbovePillEl.textContent = label
    newAbovePillEl.dataset.action = 'scroll-review-top'
  }
  if (newAboveDockEl) {
    newAboveDockEl.hidden = false
  }
}

function activateNewAboveBanner(ev?: Event): void {
  ev?.preventDefault()
  ev?.stopPropagation()
  const rect =
    newAbovePillEl && typeof newAbovePillEl.getBoundingClientRect === 'function'
      ? newAbovePillEl.getBoundingClientRect()
      : null
  newAboveClickGuard.arm(Date.now(), rect)
  cardPointerTracker.onPointerCancel()
  pointerFocusScrollGuard.disarm()
  newPendingAboveCount = 0
  syncNewAboveBannerDom()
  if (typeof reviewListEl.scrollTo === 'function') {
    reviewListEl.scrollTo({ top: 0, behavior: 'smooth' })
  } else {
    reviewListEl.scrollTop = 0
  }
}

function applyDomListScrollAnchor(
  anchor: CapturedScrollAnchor,
  nextCardIds: readonly string[],
  opts?: { trackNewPendingAbove?: boolean }
): void {
  if (pendingRestoreScrollTop !== null) return
  if (anchor.mode === 'top') {
    if (reviewListEl.scrollTop !== anchor.scrollTop) {
      reviewListEl.scrollTop = anchor.scrollTop
    }
    if (opts?.trackNewPendingAbove) {
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
    }
    return
  }

  if (typeof reviewListEl.getBoundingClientRect !== 'function') return
  const containerRect = reviewListEl.getBoundingClientRect()
  let nextAnchorTop: number | null = null
  if (anchor.cardId) {
    for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
      if (cardExitController.isExitingElement(child)) continue
      if (resolveCardListRowId(child) === anchor.cardId && typeof child.getBoundingClientRect === 'function') {
        nextAnchorTop = child.getBoundingClientRect().top
        break
      }
    }
  }
  const res = computeScrollAnchorResult(anchor, nextCardIds, nextAnchorTop, containerRect.top)
  if (res.scrollDelta !== 0) {
    reviewListEl.scrollTop = Math.max(0, reviewListEl.scrollTop + res.scrollDelta)
  } else if (!res.anchorSurvived && reviewListEl.scrollTop !== anchor.scrollTop) {
    reviewListEl.scrollTop = Math.max(0, anchor.scrollTop)
  }

  if (opts?.trackNewPendingAbove) {
    if (res.newAboveCount > 0) {
      newPendingAboveCount += res.newAboveCount
    }
    syncNewAboveBannerDom()
  }
}

function syncReviewListDom(
  subbarHtml: string,
  bucketCards: readonly ReviewCard[],
  currentId: string | null,
  forceCardId: string | null,
  allowExitAnimation = false,
  batchBarHtml = ''
): void {
  const activeEl = document.activeElement as HTMLElement | null
  const isFocusedInput = Boolean(
    activeEl && reviewListEl.contains(activeEl) && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT')
  )
  const activeArticle = isFocusedInput ? activeEl!.closest<HTMLElement>('article[data-card-id]') : null
  const focusedCardId = activeArticle?.dataset.cardId ?? null
  const prevQuestionSig = activeArticle?.dataset.questionSig ?? null

  const focusedCard = focusedCardId ? bucketCards.find((c) => c.id === focusedCardId) : undefined
  const nextQuestionSig = focusedCard
    ? focusedCard.kind === 'item'
      ? buildQuestionSignature(focusedCard.itemQuestions, focusedCard.itemVersion)
      : buildQuestionSignature(focusedCard.pendingQuestions, 0)
    : null

  const patchMode =
    forceCardId && forceCardId === focusedCardId
      ? 'patch_all'
      : shouldPreserveFocusedCardDuringRefresh({
          activeCardId: focusedCardId,
          isComposing: isImeComposing,
          cardStillPresent: Boolean(focusedCard),
          prevQuestionSig,
          nextQuestionSig
        })

  if (patchMode === 'defer_all') {
    deferredReviewRender = true
    return
  }

  syncReviewSubbarDom(subbarHtml)
  const scrollAnchor = captureDomListScrollAnchor()

  if (board) {
    const allCardIds = new Set(board.cards.map((c) => c.id))
    pruneStaleQuestionDrafts(questionDrafts, allCardIds, focusedCardId)
    for (const draftCardId of Array.from(replyDrafts.keys())) {
      if (draftCardId !== focusedCardId && !allCardIds.has(draftCardId)) {
        replyDrafts.delete(draftCardId)
        replyFieldErrors.delete(draftCardId)
      }
    }
  }

  let existingBatchBar: HTMLElement | null = null
  const existingCards = new Map<string, HTMLElement>()
  for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
    if (cardExitController.isExitingElement(child) || child.classList.contains('new-above-pill')) continue
    if (child.classList.contains('pending-batch-bar') && !existingBatchBar) {
      existingBatchBar = child
    } else if (child.tagName === 'ARTICLE' && child.dataset.cardId) {
      if (existingCards.has(child.dataset.cardId)) {
        reviewListEl.removeChild(child)
      } else {
        existingCards.set(child.dataset.cardId, child)
      }
    }
  }

  const desiredNodes: HTMLElement[] = []
  const keepSet = new Set<HTMLElement>()
  const nextCardIds = new Set<string>()
  const nextSessionKeys = new Set<string>()

  if (batchBarHtml) {
    const rec = reconcileCardNodeInPlace(reviewListEl, existingBatchBar ?? undefined, batchBarHtml, {
      cache: cardRenderHtmlCache,
      parseHtml: parseSingleHtmlElement,
      replaceInPlace: (_parent, freshEl, oldEl) => {
        replaceChildInPlace(reviewListEl, freshEl, oldEl)
      }
    })
    desiredNodes.push(rec.el)
    keepSet.add(rec.el)
  }

  for (const card of bucketCards) {
    nextCardIds.add(card.id)
    const sessionKey = resolveCardSessionKey(card)
    if (sessionKey) nextSessionKeys.add(sessionKey)
    if (cardExitController.isExiting(card.id)) {
      cardExitController.cancelCard(card.id)
    }
    if (sessionKey && cardExitController.isExitingSession(sessionKey)) {
      cardExitController.cancelSession(sessionKey)
    }
    const existingEl = existingCards.get(card.id)
    if (patchMode === 'preserve_card' && card.id === focusedCardId && existingEl) {
      const timeEl = existingEl.querySelector<HTMLElement>('.card-meta-time, .card-time')
      if (timeEl) {
        const ts =
          card.kind === 'item' ? card.updatedAt || card.reviewSinceAt || 0 : card.reviewSinceAt || card.updatedAt
        const nextTime = formatDynamicTimePrefix(ts) || formatRelativeTime(ts)
        if (timeEl.textContent !== nextTime) timeEl.textContent = nextTime
        const rel = formatRelativeTime(ts)
        const nextTitle = rel && rel !== nextTime ? rel : ''
        if (timeEl.title !== nextTitle) timeEl.title = nextTitle
      }
      desiredNodes.push(existingEl)
      keepSet.add(existingEl)
      continue
    }

    const nextHtml = renderReviewCard(card, currentId)
    const rec = reconcileCardNodeInPlace(reviewListEl, existingEl, nextHtml, {
      cache: cardRenderHtmlCache,
      parseHtml: parseSingleHtmlElement,
      replaceInPlace: (_parent, freshEl, prevEl) => {
        const prevNode = prevEl
        replaceChildInPlace(reviewListEl, freshEl, prevNode)
      }
    })
    if (reviewArrivalTracker.consumeDrawAnimation(card.id)) {
      triggerCardDrawAnimation(rec.el)
    }
    desiredNodes.push(rec.el)
    keepSet.add(rec.el)
  }

  const removedCards: Array<{ cardId: string; sessionKey?: string; el: HTMLElement }> = []
  for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
    if (keepSet.has(child) || cardExitController.isExitingElement(child) || child.classList.contains('new-above-pill')) {
      continue
    }
    const rowCardId = child.tagName === 'ARTICLE' ? child.dataset.cardId : undefined
    const rowSessionKey = rowCardId ? resolveCardRowSessionKey(child) : ''
    if (
      allowExitAnimation &&
      rowCardId &&
      shouldElementAnimateExit(rowCardId, rowSessionKey, nextCardIds, nextSessionKeys)
    ) {
      removedCards.push({ cardId: rowCardId, sessionKey: rowSessionKey, el: child })
    } else {
      reviewListEl.removeChild(child)
    }
  }
  if (removedCards.length > 0) {
    cardExitController.animateRemovedCards(reviewListEl, removedCards)
  }

  reconcileLiveDomOrder(desiredNodes)

  for (const ta of Array.from(reviewListEl.querySelectorAll<HTMLTextAreaElement>('textarea.option-other-input'))) {
    if (ta !== document.activeElement) {
      autoResizeTextarea(ta)
    }
  }
  for (const ta of Array.from(
    reviewListEl.querySelectorAll<HTMLTextAreaElement>('textarea[data-reply-direct="1"]')
  )) {
    if (ta !== document.activeElement && ta.value) {
      autoResizeDirectReplyTextarea(ta)
    }
  }
  layoutCardInlineExpands(reviewListEl)
  applyDomListScrollAnchor(
    scrollAnchor,
    bucketCards.map((c) => c.id),
    { trackNewPendingAbove: true }
  )
}

function getCurrentReviewScrollKey(): string {
  if (activeTab === 'review') {
    return `review:${pendingSubView}`
  }
  if (activeTab === 'done') {
    if (doneSubView === 'all') return 'done:all'
    if (doneSubView === 'archived') return 'done:archived'
    if (doneSubView === 'turn_history') return 'done:turn_history'
    return 'done:done'
  }
  return activeTab
}

function deactivateVirtualList(): void {
  if (virtualScrollRaf) {
    window.cancelAnimationFrame(virtualScrollRaf)
    virtualScrollRaf = 0
  }
  activeVirtualSession = null
  lastListRenderFingerprint = ''
}

function hashFingerprintStep(hash: number, str: string): number {
  let h = hash
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h
}

function buildCardListFingerprint(
  listKey: string,
  subbarHtml: string,
  cards: readonly ReviewCard[],
  currentId: string | null,
  extra = ''
): string {
  const density = getDensity()
  const locale = getLocale()
  const showLastReply = board?.settings?.showLastReply !== false ? '1' : '0'
  const minuteBucket = Math.floor(Date.now() / 60_000)
  const switcherSig = switcher ? `${switcher.cardId}:${switcher.phase}` : ''
  const titlingSig = board?.titlingSessionIds?.length ? board.titlingSessionIds.join(',') : ''
  const renameSig = editingTitleCardId ? `${editingTitleCardId}:${editingTitleSaving ? 1 : 0}` : ''
  const optSig = `${boardOverlay.size()}:${cardExitController.activeCount()}`
  const searchSig = searchQuery.trim()
  let h = 0x811c9dc5
  h = hashFingerprintStep(
    h,
    `${listKey}|${density}|${locale}|${showLastReply}|${currentId || ''}|${minuteBucket}|${detailCacheVersion}|${optSig}|${switcherSig}|${titlingSig}|${renameSig}|${searchSig}|${subbarHtml}|${extra}|`
  )
  for (let i = 0; i < cards.length; i += 1) {
    const c = cards[i]
    const quoteState = resolveCardQuoteState(c.id)
    const stepsLen = c.taskSteps?.length ?? 0
    const stepsOpen = stepsLen > 0 ? (taskStepsOpenOverride.get(c.id) ?? 'd') : ''
    const bgTasksSig = buildBgTasksFingerprint(c, expandedBgTaskCardIds)
    const isExp = expandedDetailIds.has(c.id) ? '1' : '0'
    const isBusy = busyIds.has(c.id) ? '1' : '0'
    const isResuming = resumingIds.has(c.id) ? '1' : '0'
    const isCurConv = isCardCurrentConversation(c, board, optimisticFocus) ? '1' : '0'
    const isNewRev = reviewArrivalTracker.isNewReview(c.id) ? '1' : '0'
    const hitSig = searchSig ? buildSearchHitFingerprint(searchSig, getActiveSearchHit(c.id)) : ''
    const linkedSig = c.linkedSessionSummary
      ? `${c.linkedSessionSummary.sessionId}:${c.linkedSessionSummary.liveness}:${c.linkedSessionSummary.workingSinceAt || 0}:${c.linkedSessionSummary.updatedAt}:${c.linkedSessionSummary.hasUnackedHardHealth ? 1 : 0}:${c.linkedSessionSummary.promptPreview?.length || 0}`
      : ''
    const healthSig = c.health && c.health.kind !== 'ok' ? `${c.health.kind}:${c.health.hard ? 1 : 0}` : ''
    const rowSig = `${c.id}\x1f${c.updatedAt}\x1f${c.completedAt || 0}\x1f${c.archivedAt || 0}\x1f${c.title}\x1f${c.replyHash || ''}\x1f${c.promptPreview?.length || 0}\x1f${c.replyPreview?.length || 0}\x1f${c.promptTruncated ? 1 : 0}\x1f${c.replyTruncated ? 1 : 0}\x1f${c.interruption?.kind || ''}\x1f${healthSig}\x1f${linkedSig}\x1f${recoveryFingerprint(c)}\x1f${c.hasPendingDecision ? 1 : 0}\x1f${c.handoff?.toAgent || ''}\x1f${c.snooze?.untilAt || 0}\x1f${stepsLen}:${stepsOpen}\x1f${bgTasksSig}\x1f${isExp}${isBusy}${isResuming}${isCurConv}${isNewRev}${quoteState}\x1f${hitSig}\x1e`
    h = hashFingerprintStep(h, rowSig)
  }
  return `${listKey}:${cards.length}:${(h >>> 0).toString(36)}`
}

function buildDoneUnifiedListFingerprint(
  listKey: string,
  subbarHtml: string,
  items: readonly DonePageItem[],
  currentId: string | null,
  extra = ''
): string {
  const density = getDensity()
  const locale = getLocale()
  const showLastReply = board?.settings?.showLastReply !== false ? '1' : '0'
  const minuteBucket = Math.floor(Date.now() / 60_000)
  const switcherSig = switcher ? `${switcher.cardId}:${switcher.phase}` : ''
  const titlingSig = board?.titlingSessionIds?.length ? board.titlingSessionIds.join(',') : ''
  const renameSig = editingTitleCardId ? `${editingTitleCardId}:${editingTitleSaving ? 1 : 0}` : ''
  const optSig = `${boardOverlay.size()}:${cardExitController.activeCount()}`
  const searchSig = searchQuery.trim()
  let h = 0x811c9dc5
  h = hashFingerprintStep(
    h,
    `${listKey}|${density}|${locale}|${showLastReply}|${currentId || ''}|${activeTurnHistoryId || ''}|${minuteBucket}|${detailCacheVersion}|${optSig}|${switcherSig}|${titlingSig}|${renameSig}|${searchSig}|${subbarHtml}|${extra}|`
  )
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item.kind === 'done' || item.kind === 'archived') {
      const c = item.card
      const quoteState = resolveCardQuoteState(c.id)
      const isExp = expandedDetailIds.has(c.id) ? '1' : '0'
      const isBusy = busyIds.has(c.id) ? '1' : '0'
      const isResuming = resumingIds.has(c.id) ? '1' : '0'
      const isCurConv = isCardCurrentConversation(c, board, optimisticFocus) ? '1' : '0'
      const hitSig = searchSig ? buildSearchHitFingerprint(searchSig, getActiveSearchHit(c.id)) : ''
      const healthSig = c.health && c.health.kind !== 'ok' ? `${c.health.kind}:${c.health.hard ? 1 : 0}` : ''
      const rowSig = `${item.kind === 'archived' ? 'a' : 'd'}\x1f${c.id}\x1f${c.updatedAt}\x1f${c.completedAt || 0}\x1f${c.archivedAt || 0}\x1f${c.title}\x1f${c.replyHash || ''}\x1f${c.promptPreview?.length || 0}\x1f${c.replyPreview?.length || 0}\x1f${c.interruption?.kind || ''}\x1f${healthSig}\x1f${c.handoff?.toAgent || ''}\x1f${isExp}${isBusy}${isResuming}${isCurConv}${quoteState}\x1f${hitSig}\x1e`
      h = hashFingerprintStep(h, rowSig)
    } else {
      const tc = item.turnCard
      const rowSig = `t\x1f${tc.id}\x1f${tc.turn.completedAt}\x1f${tc.turn.title}\x1f${tc.turn.prompt.length}\x1f${tc.turn.reply.length}\x1f${tc.sourceSessionRunning ? 1 : 0}\x1f${tc.sourceSessionLiveness || ''}\x1e`
      h = hashFingerprintStep(h, rowSig)
    }
  }
  return `${listKey}:${items.length}:${(h >>> 0).toString(36)}`
}

function measureAndSyncVirtualHeights(session: VirtualListSession, rangeStart: number, rangeEnd: number, headerOffsetPx: number): void {
  const measurements: Array<{ key: string; height: number }> = []
  for (const child of Array.from(session.itemsEl.children) as HTMLElement[]) {
    if (cardExitController.isExitingElement(child)) continue
    const rowCardId = resolveCardListRowId(child)
    if (!rowCardId) continue
    const rect = child.getBoundingClientRect()
    if (rect.height > 0) {
      measurements.push({ key: rowCardId, height: rect.height })
    }
  }
  if (measurements.length === 0) return

  const update = virtualListEngine.updateMeasuredHeights(measurements, {
    scrollTop: reviewListEl.scrollTop,
    headerOffsetPx
  })
  if (!update.changed) return

  if (update.scrollAnchorDelta !== 0) {
    reviewListEl.scrollTop = Math.max(0, reviewListEl.scrollTop + update.scrollAnchorDelta)
  }

  const totalCount = session.cards.length
  const totalHeightPx = update.totalHeightPx
  const topSpacerPx = rangeStart > 0 ? virtualListEngine.getOffset(rangeStart) : 0
  const renderedSpan =
    rangeEnd > rangeStart
      ? virtualListEngine.getOffset(rangeEnd) - virtualListEngine.getOffset(rangeStart) - (rangeEnd < totalCount ? session.gap : 0)
      : 0
  const bottomSpacerPx = Math.max(0, totalHeightPx - topSpacerPx - renderedSpan)

  session.topSpacerEl.style.height = `${topSpacerPx}px`
  session.bottomSpacerEl.style.height = `${bottomSpacerPx}px`
}

const VIRTUAL_LIST_TOP_PADDING_PX = 8

function paintVirtualWindow(
  session: VirtualListSession,
  opts?: { forceRepaint?: boolean; targetScrollTop?: number; allowExitAnimation?: boolean }
): void {
  const headerOffsetPx = VIRTUAL_LIST_TOP_PADDING_PX
  const viewportHeight = reviewListEl.clientHeight > 0 ? reviewListEl.clientHeight : 640
  const scrollTop = opts?.targetScrollTop !== undefined ? opts.targetScrollTop : reviewListEl.scrollTop
  const range = virtualListEngine.computeRange(scrollTop, viewportHeight, headerOffsetPx)
  const rangeKey = `${range.start}:${range.end}`

  if (!opts?.forceRepaint && session.lastRangeKey === rangeKey) {
    return
  }
  session.lastRangeKey = rangeKey

  session.topSpacerEl.style.height = `${range.topSpacerPx}px`
  session.bottomSpacerEl.style.height = `${range.bottomSpacerPx}px`

  const existingCards = new Map<string, HTMLElement>()
  for (const child of Array.from(session.itemsEl.children) as HTMLElement[]) {
    if (cardExitController.isExitingElement(child)) continue
    const rowCardId = resolveCardListRowId(child)
    if (rowCardId) {
      if (existingCards.has(rowCardId)) {
        session.itemsEl.removeChild(child)
      } else {
        existingCards.set(rowCardId, child)
      }
    }
  }

  const desiredNodes: HTMLElement[] = []
  const keepSet = new Set<HTMLElement>()
  const insertedCards: HTMLElement[] = []
  const mutatedCards: HTMLElement[] = []

  for (let i = range.start; i < range.end; i += 1) {
    const card = session.cards[i]
    const sessionKey = session.resolveSessionKey(card)
    if (cardExitController.isExiting(card.id)) {
      cardExitController.cancelCard(card.id)
    }
    if (sessionKey && cardExitController.isExitingSession(sessionKey)) {
      cardExitController.cancelSession(sessionKey)
    }
    const nextHtml = session.renderCard(card, i)
    const existingEl = existingCards.get(card.id)
    const rec = reconcileCardNodeInPlace(session.itemsEl, existingEl, nextHtml, {
      cache: cardRenderHtmlCache,
      parseHtml: parseSingleHtmlElement,
      replaceInPlace: (_parent, freshEl, prevEl) => {
        const existingEl = prevEl
        replaceChildInPlace(session.itemsEl, freshEl, existingEl)
      }
    })
    desiredNodes.push(rec.el)
    keepSet.add(rec.el)
    if (rec.mountedFresh) {
      insertedCards.push(rec.el)
    } else if (rec.changed) {
      mutatedCards.push(rec.el)
    }
  }

  // Only animate cards genuinely removed from `session.cards` (never cards merely scrolled out of the virtual window).
  const sessionCardIds = opts?.allowExitAnimation ? new Set(session.cards.map((c) => c.id)) : null
  const sessionKeys = opts?.allowExitAnimation
    ? new Set(session.cards.map((c) => session.resolveSessionKey(c)).filter(Boolean))
    : null
  const removedCards: Array<{ cardId: string; sessionKey?: string; el: HTMLElement }> = []
  for (const child of Array.from(session.itemsEl.children) as HTMLElement[]) {
    if (keepSet.has(child) || cardExitController.isExitingElement(child)) continue
    const rowCardId = sessionCardIds ? resolveCardListRowId(child) : null
    const rowSessionKey = rowCardId ? resolveCardRowSessionKey(child) : ''
    if (
      rowCardId &&
      sessionCardIds &&
      shouldElementAnimateExit(rowCardId, rowSessionKey, sessionCardIds, sessionKeys)
    ) {
      removedCards.push({ cardId: rowCardId, sessionKey: rowSessionKey, el: child })
    } else {
      session.itemsEl.removeChild(child)
    }
  }
  if (removedCards.length > 0) {
    cardExitController.animateRemovedCards(session.itemsEl, removedCards, { viewport: reviewListEl })
  }

  reconcileLiveDomOrder(desiredNodes, session.itemsEl)

  if (session.onCardInserted && (insertedCards.length > 0 || mutatedCards.length > 0)) {
    for (const el of insertedCards) session.onCardInserted(el)
    for (const el of mutatedCards) session.onCardInserted(el)
  }

  if (insertedCards.length > 0 || mutatedCards.length > 0 || opts?.forceRepaint) {
    layoutCardInlineExpands(reviewListEl)
  }

  if (opts?.targetScrollTop !== undefined) {
    reviewListEl.scrollTop = opts.targetScrollTop
  }

  measureAndSyncVirtualHeights(session, range.start, range.end, headerOffsetPx)
}

interface SyncCardListOptions<T extends VirtualListRowLike = ReviewCard> {
  virtualize?: boolean
  estimatedItemHeight?: number
  gap?: number
  listKey?: string
  renderFingerprint?: string
  force?: boolean
  allowExitAnimation?: boolean
  resolveSessionKey?: (card: T) => string
}

/**
 * Incrementally patches `working` / `snoozed` / `done:all` / `done:done` / `done:archived` card lists by `data-card-id`.
 * Automatically engages variable-height virtual scrolling when `virtualize` is enabled and `cards.length > 24`,
 * mounting only the visible viewport + overscan window (~12-18 cards) while preserving incremental DOM reuse.
 */
function syncCardListDom<T extends VirtualListRowLike = ReviewCard>(
  subbarHtml: string,
  cards: readonly T[],
  renderCard: (card: T, index: number) => string,
  tailHtml = '',
  onCardInserted?: (el: HTMLElement) => void,
  listOpts?: SyncCardListOptions<T>
): void {
  const getSessionKey: (card: T) => string =
    listOpts?.resolveSessionKey ??
    ((card: T) => resolveCardSessionKey(card as unknown as Pick<ReviewCard, 'id' | 'kind' | 'itemChatId' | 'isTurnSnapshot'>))
  syncReviewSubbarDom(subbarHtml)
  lastStaticListHtml = ''
  const allowExitAnimation = Boolean(listOpts?.allowExitAnimation)
  const useVirtual = Boolean(listOpts?.virtualize && cards.length > VIRTUAL_LIST_THRESHOLD)
  const fp = listOpts?.renderFingerprint || ''

  if (useVirtual) {
    const listKey = listOpts?.listKey || activeTab
    const gap = listOpts?.gap ?? DEFAULT_ITEM_GAP
    const estimatedItemHeight = listOpts?.estimatedItemHeight ?? DEFAULT_ESTIMATED_ITEM_HEIGHT

    if (
      fp &&
      !listOpts?.force &&
      pendingRestoreScrollTop === null &&
      fp === lastListRenderFingerprint &&
      activeVirtualSession &&
      activeVirtualSession.listKey === listKey &&
      reviewListEl.contains(activeVirtualSession.viewportEl)
    ) {
      return
    }

    const measuredWidth = Math.round(reviewListEl.clientWidth)
    if (measuredWidth > 0) lastKnownListWidth = measuredWidth
    const layoutKey = `${listKey}:${getDensity()}:${lastKnownListWidth}`
    const nextIds = cards.map((c) => c.id)

    // Preserve visual reading anchor when new cards are prepended above an already-scrolled virtual list.
    let virtualAnchorCardId: string | null = null
    let prevVirtualIds: string[] = []
    let prevVirtualAnchorOffset = 0
    if (
      pendingRestoreScrollTop === null &&
      activeVirtualSession &&
      activeVirtualSession.listKey === listKey &&
      reviewListEl.scrollTop > SCROLL_TOP_PIN_THRESHOLD_PX
    ) {
      prevVirtualIds = activeVirtualSession.cards.map((c) => c.id)
      const headerOff = VIRTUAL_LIST_TOP_PADDING_PX
      const prevRange = virtualListEngine.computeRange(reviewListEl.scrollTop, reviewListEl.clientHeight || 640, headerOff)
      const relTop = Math.max(0, reviewListEl.scrollTop - headerOff)
      for (let idx = prevRange.start; idx < prevRange.end; idx += 1) {
        const id = prevVirtualIds[idx]
        if (!id) continue
        const off = virtualListEngine.getOffset(idx)
        if (off + virtualListEngine.getItemHeight(id) > relTop + 4) {
          virtualAnchorCardId = id
          prevVirtualAnchorOffset = off
          break
        }
      }
    }

    virtualListEngine.setItems(nextIds, { estimatedItemHeight, gap, layoutKey })

    let virtualAdjustedScrollTop: number | undefined
    if (virtualAnchorCardId) {
      const nextIdx = nextIds.indexOf(virtualAnchorCardId)
      const nextOffset = nextIdx >= 0 ? virtualListEngine.getOffset(nextIdx) : null
      const comp = computeVirtualTopInsertDelta(
        prevVirtualIds,
        nextIds,
        virtualAnchorCardId,
        prevVirtualAnchorOffset,
        nextOffset
      )
      if (comp.scrollDelta !== 0) {
        virtualAdjustedScrollTop = Math.max(0, reviewListEl.scrollTop + comp.scrollDelta)
      }
    }

    let viewportEl: HTMLElement
    let topSpacerEl: HTMLElement
    let itemsEl: HTMLElement
    let bottomSpacerEl: HTMLElement
    let tailEl: HTMLElement

    const reusingVirtualSession = Boolean(
      activeVirtualSession &&
        activeVirtualSession.listKey === listKey &&
        reviewListEl.contains(activeVirtualSession.viewportEl)
    )

    if (reusingVirtualSession && activeVirtualSession) {
      viewportEl = activeVirtualSession.viewportEl
      topSpacerEl = activeVirtualSession.topSpacerEl
      itemsEl = activeVirtualSession.itemsEl
      bottomSpacerEl = activeVirtualSession.bottomSpacerEl
      tailEl = activeVirtualSession.tailEl
    } else {
      cardExitController.cancelAll()
      lastListTailHtml = ''

      viewportEl = document.createElement('div')
      viewportEl.className = 'vlist-viewport'
      topSpacerEl = document.createElement('div')
      topSpacerEl.className = 'vlist-spacer vlist-spacer-top'
      topSpacerEl.setAttribute('aria-hidden', 'true')
      itemsEl = document.createElement('div')
      itemsEl.className = 'vlist-items'
      if (gap !== DEFAULT_ITEM_GAP) itemsEl.dataset.gap = String(gap)
      bottomSpacerEl = document.createElement('div')
      bottomSpacerEl.className = 'vlist-spacer vlist-spacer-bottom'
      bottomSpacerEl.setAttribute('aria-hidden', 'true')
      tailEl = document.createElement('div')
      tailEl.className = 'vlist-tail'
      tailEl.hidden = true
      viewportEl.appendChild(topSpacerEl)
      viewportEl.appendChild(itemsEl)
      viewportEl.appendChild(bottomSpacerEl)
      viewportEl.appendChild(tailEl)

      reviewListEl.textContent = ''
      reviewListEl.appendChild(viewportEl)
    }

    if (lastListTailHtml !== tailHtml) {
      lastListTailHtml = tailHtml
      tailEl.innerHTML = tailHtml
      tailEl.hidden = !tailHtml
    }

    const session: VirtualListSession = {
      listKey,
      cards,
      renderCard: (card, index) => renderCard(card as T, index),
      resolveSessionKey: (card) => getSessionKey(card as T),
      onCardInserted,
      gap,
      estimatedItemHeight,
      viewportEl,
      topSpacerEl,
      itemsEl,
      bottomSpacerEl,
      tailEl,
      lastRangeKey: ''
    }
    activeVirtualSession = session
    lastListRenderFingerprint = fp

    const restoreTop = pendingRestoreScrollTop ?? virtualAdjustedScrollTop ?? null
    pendingRestoreScrollTop = null
    paintVirtualWindow(session, {
      forceRepaint: true,
      allowExitAnimation: allowExitAnimation && reusingVirtualSession,
      ...(restoreTop !== null ? { targetScrollTop: restoreTop } : {})
    })
    return
  }

  // Non-virtualized path (<= 24 cards or working grouped view)
  if (
    fp &&
    !listOpts?.force &&
    pendingRestoreScrollTop === null &&
    !activeVirtualSession &&
    fp === lastListRenderFingerprint &&
    reviewListEl.children.length > 0
  ) {
    return
  }
  const scrollAnchor = captureDomListScrollAnchor()
  deactivateVirtualList()

  let existingTail: HTMLElement | null = null
  const existingCards = new Map<string, HTMLElement>()
  for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
    if (cardExitController.isExitingElement(child)) continue
    if ((child.dataset.action === 'load-more-done' || Boolean(child.dataset.doneFooter)) && !existingTail) {
      existingTail = child
    } else {
      const rowCardId = resolveCardListRowId(child)
      if (rowCardId) {
        if (existingCards.has(rowCardId)) {
          reviewListEl.removeChild(child)
        } else {
          existingCards.set(rowCardId, child)
        }
      }
    }
  }

  const desiredNodes: HTMLElement[] = []
  const keepSet = new Set<HTMLElement>()
  const insertedCards: HTMLElement[] = []
  const mutatedCards: HTMLElement[] = []
  const nextCardIds = new Set<string>()
  const nextSessionKeys = new Set<string>()

  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]
    nextCardIds.add(card.id)
    const sessionKey = getSessionKey(card)
    if (sessionKey) nextSessionKeys.add(sessionKey)
    if (cardExitController.isExiting(card.id)) {
      cardExitController.cancelCard(card.id)
    }
    if (sessionKey && cardExitController.isExitingSession(sessionKey)) {
      cardExitController.cancelSession(sessionKey)
    }
    const nextHtml = renderCard(card, i)
    const existingEl = existingCards.get(card.id)
    const rec = reconcileCardNodeInPlace(reviewListEl, existingEl, nextHtml, {
      cache: cardRenderHtmlCache,
      parseHtml: parseSingleHtmlElement,
      replaceInPlace: (_parent, freshEl, prevEl) => {
        const existingEl = prevEl
        replaceChildInPlace(reviewListEl, freshEl, existingEl)
      }
    })
    desiredNodes.push(rec.el)
    keepSet.add(rec.el)
    if (rec.mountedFresh) {
      insertedCards.push(rec.el)
    } else if (rec.changed) {
      mutatedCards.push(rec.el)
    }
  }

  if (tailHtml) {
    let tailNode: HTMLElement
    if (existingTail && lastListTailHtml === tailHtml) {
      tailNode = existingTail
    } else {
      tailNode = parseSingleHtmlElement(tailHtml)
      lastListTailHtml = tailHtml
    }
    desiredNodes.push(tailNode)
    keepSet.add(tailNode)
  } else {
    lastListTailHtml = ''
  }

  const removedCards: Array<{ cardId: string; sessionKey?: string; el: HTMLElement }> = []
  for (const child of Array.from(reviewListEl.children) as HTMLElement[]) {
    if (keepSet.has(child) || cardExitController.isExitingElement(child)) continue
    const rowCardId = allowExitAnimation ? resolveCardListRowId(child) : null
    const rowSessionKey = rowCardId ? resolveCardRowSessionKey(child) : ''
    if (rowCardId && shouldElementAnimateExit(rowCardId, rowSessionKey, nextCardIds, nextSessionKeys)) {
      removedCards.push({ cardId: rowCardId, sessionKey: rowSessionKey, el: child })
    } else {
      reviewListEl.removeChild(child)
    }
  }
  if (removedCards.length > 0) {
    cardExitController.animateRemovedCards(reviewListEl, removedCards)
  }

  reconcileLiveDomOrder(desiredNodes)

  if (onCardInserted && (insertedCards.length > 0 || mutatedCards.length > 0)) {
    for (const el of insertedCards) onCardInserted(el)
    for (const el of mutatedCards) onCardInserted(el)
  }
  layoutCardInlineExpands(reviewListEl)
  lastListRenderFingerprint = fp

  if (pendingRestoreScrollTop !== null) {
    reviewListEl.scrollTop = pendingRestoreScrollTop
    pendingRestoreScrollTop = null
  } else {
    applyDomListScrollAnchor(
      scrollAnchor,
      cards.map((c) => c.id)
    )
  }
}

function clearReplyFieldErrorInDom(cardId: string, ta: HTMLTextAreaElement): void {
  if (!replyFieldErrors.has(cardId)) return
  replyFieldErrors.delete(cardId)
  ta.classList.remove('is-field-invalid')
  ta.removeAttribute('aria-invalid')
  ta.removeAttribute('aria-describedby')
  const errEl = ta.closest('.reply-box')?.querySelector<HTMLElement>('.inline-field-error')
  errEl?.remove()
}

function clearQuestionFieldErrorInDom(cardId: string): void {
  if (!questionFieldErrors.has(cardId)) return
  questionFieldErrors.delete(cardId)
  const article = reviewListEl.querySelector<HTMLElement>(`article[data-card-id="${CSS.escape(cardId)}"]`)
  if (!article) return
  article.querySelectorAll<HTMLElement>('.is-field-invalid').forEach((el) => el.classList.remove('is-field-invalid'))
  article.querySelectorAll<HTMLElement>('[aria-invalid="true"]').forEach((el) => {
    el.removeAttribute('aria-invalid')
    el.removeAttribute('aria-describedby')
  })
  article.querySelectorAll<HTMLElement>('[data-q-inline-err]').forEach((el) => el.remove())
}

function syncNeedsYouRoutesFromBoard(snap: BoardSnapshot | null): void {
  if (!snap) {
    needsYouRouteDrafts.clear()
    needsYouRouteOverrides.clear()
    return
  }
  const activeItemIds = new Set<string>()
  for (const card of snap.cards) {
    if (card.kind !== 'item') continue
    activeItemIds.add(card.id)
    if (card.itemReplyRoute?.kind === 'reroute_required') {
      needsYouRouteOverrides.delete(card.id)
    }
    const effective = needsYouRouteOverrides.get(card.id) ?? card.itemReplyRoute
    if (effective?.kind === 'reroute_required' && needsYouRouteDrafts.has(card.id)) {
      needsYouRouteDrafts.set(card.id, syncNeedsYouRouteDraft(effective, needsYouRouteDrafts.get(card.id)))
    }
  }
  for (const id of [...needsYouRouteDrafts.keys()]) {
    if (!activeItemIds.has(id)) {
      needsYouRouteDrafts.delete(id)
      needsYouRelayFreshIds.delete(id)
    }
  }
  for (const id of [...needsYouRouteOverrides.keys()]) {
    if (!activeItemIds.has(id)) needsYouRouteOverrides.delete(id)
  }
}

function getEffectiveNeedsYouRoute(card: ReviewCard | undefined): NeedsYouReplyRoute | undefined {
  if (!card || card.kind !== 'item') return undefined
  return needsYouRouteOverrides.get(card.id) ?? card.itemReplyRoute
}

function getSyncedNeedsYouRouteDraft(
  cardId: string,
  route: NeedsYouReplyRoute | undefined
): NeedsYouRouteDraft {
  const synced = syncNeedsYouRouteDraft(route, needsYouRouteDrafts.get(cardId))
  needsYouRouteDrafts.set(cardId, synced)
  return synced
}

async function ensureNeedsYouRelayOptionsLoaded(
  cardId: string,
  route: NeedsYouReplyRoute
): Promise<void> {
  if (route.kind !== 'reroute_required') return
  const current = getSyncedNeedsYouRouteDraft(cardId, route)
  if (current.mode !== 'relay' || current.optionsLoading) return
  if (current.options && needsYouRelayFreshIds.has(cardId)) return

  const warm = cachedResumeCatalog
  const hadWarm = Boolean(warm && warm.agents.length > 0 && !current.options)
  if (hadWarm && warm) {
    needsYouRouteDrafts.set(
      cardId,
      applyNeedsYouRelayOptions(
        current,
        {
          ok: true,
          agents: warm.agents,
          recommendedAgent: pickRecommendedAgent({
            currentAgent: '',
            interruptionKind: 'quota',
            agents: warm.agents,
            prefs: warm.prefs
          }),
          prefs: warm.prefs
        },
        t
      )
    )
    renderReviewView({ forceCardId: cardId })
  } else if (!current.options) {
    needsYouRouteDrafts.set(cardId, beginNeedsYouRelayOptionsLoad(current))
    renderReviewView({ forceCardId: cardId })
  }

  const req = latestRequests.next(`ny-relay-opts:${cardId}`)
  const probeIds = [route.originChatId, route.liveCandidates[0]?.sessionId].filter(
    (v): v is string => Boolean(v && v.trim())
  )
  try {
    const res = await orca.plugin.request('board.batchRelayOptions', { cardIds: probeIds })
    if (!req.isCurrent()) return
    if (res.ok) {
      updateCachedResumeCatalog(res.agents, res.prefs)
      needsYouRelayFreshIds.add(cardId)
    }
    const latest = needsYouRouteDrafts.get(cardId) ?? current
    if (!res.ok && latest.options?.ok) {
      return
    }
    needsYouRouteDrafts.set(cardId, applyNeedsYouRelayOptions(latest, res, t))
  } catch (err) {
    if (!req.isCurrent()) return
    const latest = needsYouRouteDrafts.get(cardId) ?? current
    if (latest.options?.ok) return
    needsYouRouteDrafts.set(cardId, failNeedsYouRelayOptions(latest, (err as Error).message || t('resume.loadFailed')))
  }
  renderReviewView({ forceCardId: cardId })
}

function prepareNeedsYouDelivery(cardId: string): NeedsYouReplyDelivery | null {
  const card = board?.cards.find((c) => c.id === cardId)
  const route = getEffectiveNeedsYouRoute(card)
  const draft = needsYouRouteDrafts.get(cardId)
  const resolved = resolveNeedsYouDelivery(route, draft, t)
  if (!resolved.ok) {
    pushToast(resolved.reason, { tone: 'warning' })
    if (route?.kind === 'reroute_required') {
      const synced = getSyncedNeedsYouRouteDraft(cardId, route)
      if (synced.mode === 'relay' && !synced.options && !synced.optionsLoading) {
        void ensureNeedsYouRelayOptionsLoaded(cardId, route)
      }
    }
    return null
  }
  return resolved.delivery
}

function handleNeedsYouAnswerResult(cardId: string, res: AnswerNeedsYouResult): AnswerNeedsYouResult {
  if (res.ok) {
    needsYouRouteDrafts.delete(cardId)
    needsYouRouteOverrides.delete(cardId)
    return res
  }
  if (res.code === 'ORIGIN_SESSION_UNAVAILABLE' && res.route) {
    needsYouRouteOverrides.set(cardId, res.route)
    const synced = syncNeedsYouRouteDraft(res.route, needsYouRouteDrafts.get(cardId))
    needsYouRouteDrafts.set(cardId, synced)
    if (synced.mode === 'relay' && !synced.options && !synced.optionsLoading) {
      void ensureNeedsYouRelayOptionsLoaded(cardId, res.route)
    }
    return {
      ...res,
      message: t('card.needsYouRoute.blockedRetry')
    }
  }
  return res
}

function submitCardQuestionAnswers(cardId: string): void {
  const card = board?.cards.find((c) => c.id === cardId)
  if (!card?.itemQuestions?.length) return
  const payload = buildCardQuestionAnswerPayload(questionDrafts, cardId, card.itemQuestions)
  if (!payload.ok) {
    if (payload.reason === 'empty_other') {
      const evaluation = evaluateCardQuestions(questionDrafts, cardId, card.itemQuestions)
      const firstEmpty = evaluation.items.find((it) => it.isEmptyOther)
      const targetQIdx = firstEmpty ? firstEmpty.qIdx : null
      questionFieldErrors.set(cardId, { qIdx: targetQIdx, message: payload.message })
      renderReviewView({ forceCardId: cardId })
      if (targetQIdx !== null) focusOtherInput(cardId, targetQIdx)
    } else {
      questionFieldErrors.set(cardId, { qIdx: null, message: payload.message })
      renderReviewView({ forceCardId: cardId })
      const article = reviewListEl.querySelector<HTMLElement>(`article[data-card-id="${CSS.escape(cardId)}"]`)
      article?.querySelector<HTMLButtonElement>('.option-choice')?.focus()
    }
    return
  }

  const delivery = prepareNeedsYouDelivery(cardId)
  if (!delivery) return

  questionFieldErrors.delete(cardId)
  void runCardAction(
    cardId,
    async () => {
      const raw = await orca.plugin.request('item.answer', {
        id: cardId,
        answer: payload.answer,
        answers: payload.answers,
        delivery
      })
      const res = handleNeedsYouAnswerResult(cardId, raw)
      if (res.ok) {
        clearCardQuestionDrafts(questionDrafts, cardId)
        questionFieldErrors.delete(cardId)
        replyDrafts.delete(cardId)
        replyFieldErrors.delete(cardId)
        if (openReplyCardId === cardId) openReplyCardId = null
      }
      return res
    },
    undefined,
    { consumeReviewAction: isReviewConsumingAction('submit-item-selections') }
  )
}

function submitReplyComposer(cardId: string, mode: 'reply' | 'decision'): void {
  if (busyIds.has(cardId)) return
  const validation = validateReplyText(replyDrafts.get(cardId) || '', mode)
  if (!validation.ok) {
    if (validation.code === 'empty') return
    replyFieldErrors.set(cardId, validation.message)
    renderReviewView({ forceCardId: cardId })
    const ta = reviewListEl.querySelector<HTMLTextAreaElement>(`[data-reply-input="${CSS.escape(cardId)}"]`)
    ta?.focus()
    return
  }
  replyFieldErrors.delete(cardId)
  const text = validation.value
  if (mode === 'decision') {
    const delivery = prepareNeedsYouDelivery(cardId)
    if (!delivery) return
    void runCardAction(
      cardId,
      async () => {
        const raw = await orca.plugin.request('item.answer', { id: cardId, answer: text, delivery })
        const res = handleNeedsYouAnswerResult(cardId, raw)
        if (res.ok) {
          clearCardQuestionDrafts(questionDrafts, cardId)
          questionFieldErrors.delete(cardId)
          replyDrafts.delete(cardId)
          replyFieldErrors.delete(cardId)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction('submit-item-answer') }
    )
  } else {
    void runCardAction(
      cardId,
      async () => {
        const res = await orca.plugin.request('card.reply', { id: cardId, text })
        if (res.ok) {
          replyDrafts.delete(cardId)
          replyFieldErrors.delete(cardId)
          openReplyCardId = null
        }
        return res
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction('submit-reply') }
    )
  }
}

// "其他" row: when selected the row itself becomes the (auto-growing) input — same row box, no nested input box.
// When not selected it is a plain option button; any typed draft stays visible as `其他：<摘要>`.
function renderOtherOptionRow(
  cardId: string,
  qIdx: number,
  state: QuestionSelectionState,
  normalized: NormalizedQuestionView,
  busy: boolean
): string {
  const isMulti = normalized.multi
  const role = isMulti ? 'checkbox' : 'radio'
  const view = buildOtherRowView(state)
  const recClass = normalized.recommendedIsOther ? ' is-recommended' : ''
  const multiClass = isMulti ? ' is-multi' : ''
  const detailHtml = normalized.otherDetail
    ? `<span class="option-choice-detail">${renderInlineMarkdown(normalized.otherDetail)}</span>`
    : ''
  const recBadge = normalized.recommendedIsOther
    ? `<span class="md-rec-badge">${esc(t('common.recommended'))}</span>`
    : ''

  if (view.mode === 'editing') {
    const toggleAria = isMulti ? t('question.otherToggleMultiAria') : t('question.otherToggleSingleAria')
    const qErr = questionFieldErrors.get(cardId)
    const isInvalid = Boolean(qErr && qErr.qIdx === qIdx)
    const errId = buildFieldErrorId('q-other', `${cardId}-${qIdx}`)
    const invalidAttrs = isInvalid ? ` aria-invalid="true" aria-describedby="${esc(errId)}"` : ''
    return `
      <div class="option-choice option-choice-other is-selected is-editing${isInvalid ? ' is-field-invalid' : ''}${recClass}${multiClass}" data-other-row="${esc(cardId)}" data-q-idx="${qIdx}">
        <button
          class="option-other-toggle"
          type="button"
          role="${role}"
          aria-checked="true"
          aria-label="${esc(toggleAria)}"
          data-action="select-item-other"
          data-id="${esc(cardId)}"
          data-q-idx="${qIdx}"
          ${busy ? 'disabled' : ''}
        >${renderOptionIndicator(isMulti)}</button>
        <span class="option-choice-body">
          <textarea
            class="option-other-input"
            rows="1"
            data-other-input="${esc(cardId)}"
            data-q-idx="${qIdx}"
            placeholder="${esc(getOtherInputPlaceholder())}"
            title="${esc(t('question.otherInputTitle'))}"
            aria-label="${esc(t('question.otherInputAria', { num: qIdx + 1 }))}"${invalidAttrs}
            ${busy ? 'disabled' : ''}
          >${esc(view.value)}</textarea>
          ${detailHtml}
        </span>
        ${recBadge}
      </div>`
  }

  return `
    <button
      class="option-choice option-choice-other${view.hasDraft ? ' has-draft' : ''}${recClass}${multiClass}"
      type="button"
      role="${role}"
      aria-checked="false"
      data-action="select-item-other"
      data-id="${esc(cardId)}"
      data-q-idx="${qIdx}"
      ${busy ? 'disabled' : ''}
    >
      ${renderOptionIndicator(isMulti)}
      <span class="option-choice-body">
        <span class="option-choice-label option-other-label">${esc(view.label)}</span>
        ${detailHtml}
      </span>
      ${recBadge}
    </button>`
}

function renderOptionIndicator(multi: boolean): string {
  if (multi) {
    return `<span class="option-checkbox" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2.4 6.2 4.9 8.7 9.6 3.5" /></svg></span>`
  }
  return `<span class="option-radio" aria-hidden="true"></span>`
}

function renderNeedsYouCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const isNew = isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const ctxExpanded = !collapsedContextIds.has(card.id)
  const questions = card.itemQuestions ?? []
  const showReply = openReplyCardId === card.id
  const questionSig = buildQuestionSignature(questions, card.itemVersion)

  const classes = ['card', 'is-danger', 'is-clickable']
  if (compact) classes.push('compact')
  if (isNew) classes.push('is-new-review')
  if (isCurrent) classes.push('is-current')
  else if (isNew) classes.push('is-new')
  if (busy) classes.push('is-busy')

  const rawContext = (card.itemContext || '').trim()
  const needsCtxToggle =
    rawContext.length > 72 || rawContext.includes('\n') || /\[[^\]]+\]\([^)]+\)|`[^`]+`/.test(rawContext)
  const contextBlock = rawContext
    ? `<div class="preview-box">
         ${
           ctxExpanded || !needsCtxToggle
             ? `<div class="preview-full md-body">${highlightRenderedMarkdownHtml(renderSimpleMarkdown(rawContext), searchQuery)}</div>`
             : `<div class="preview-text clamp">${renderHighlightedPlainText(compactMarkdownPreview(rawContext, 130), searchQuery)}</div>`
         }
         ${
           needsCtxToggle
             ? `<div class="preview-actions">
                  <button class="btn btn-xs btn-ghost" type="button" data-action="toggle-ctx" data-id="${esc(card.id)}">
                    ${esc(ctxExpanded ? t('card.contextCollapse') : t('card.contextExpand'))}
                  </button>
                </div>`
             : ''
         }
       </div>`
    : ''

  const effectiveRoute = getEffectiveNeedsYouRoute(card)
  const routeDraft =
    effectiveRoute?.kind === 'reroute_required' ? getSyncedNeedsYouRouteDraft(card.id, effectiveRoute) : undefined
  let routeSectionHtml = ''
  if (effectiveRoute?.kind === 'reroute_required' && routeDraft) {
    if (routeDraft.mode === 'relay' && !routeDraft.options && !routeDraft.optionsLoading && !routeDraft.optionsError) {
      queueMicrotask(() => {
        void ensureNeedsYouRelayOptionsLoaded(card.id, effectiveRoute)
      })
    }
    routeSectionHtml = renderNeedsYouRouteSection(card.id, effectiveRoute, routeDraft, t, {
      busy,
      now: Date.now()
    })
  }

  let questionsHtml = ''
  if (questions.length > 0) {
    const evaluation = evaluateCardQuestions(questionDrafts, card.id, questions)
    const blocksHtml = questions
      .map((q, qIdx) => {
        const itemEval = evaluation.items[qIdx]
        const { normalized, state } = itemEval
        const isMulti = normalized.multi
        const role = isMulti ? 'checkbox' : 'radio'

        const optsHtml = normalized.hasOptions
          ? `<div class="option-list" role="${isMulti ? 'group' : 'radiogroup'}" aria-label="${esc(q.prompt)}">
              ${normalized.presetOptions
                .map((opt, oIdx) => {
                  const isRec = normalized.recommendedPresetIndex === oIdx
                  const isSel = state.selectedIndices.includes(oIdx)
                  return `
                    <button
                      class="option-choice${isSel ? ' is-selected' : ''}${isRec ? ' is-recommended' : ''}${isMulti ? ' is-multi' : ''}"
                      type="button"
                      role="${role}"
                      aria-checked="${isSel}"
                      data-action="select-item-option"
                      data-id="${esc(card.id)}"
                      data-q-idx="${qIdx}"
                      data-o-idx="${oIdx}"
                      ${busy ? 'disabled' : ''}
                    >
                      ${renderOptionIndicator(isMulti)}
                      <span class="option-choice-body">
                        <span class="option-choice-label">${renderInlineMarkdown(opt.label)}</span>
                        ${opt.detail ? `<span class="option-choice-detail">${renderInlineMarkdown(opt.detail)}</span>` : ''}
                      </span>
                      ${isRec ? `<span class="md-rec-badge">${esc(t('common.recommended'))}</span>` : ''}
                    </button>`
                })
                .join('')}
              ${renderOtherOptionRow(card.id, qIdx, state, normalized, busy)}
            </div>`
          : ''

        const multiBadge = isMulti ? `<span class="question-multi-tag">${esc(t('card.multiSelectTag'))}</span>` : ''
        const headHtml =
          questions.length > 1
            ? `<div class="question-block-head">
                 <span class="question-num">${qIdx + 1}</span>
                 <div class="question-prompt md-body">${highlightRenderedMarkdownHtml(renderSimpleMarkdown(q.prompt), searchQuery)}</div>
                 ${multiBadge}
               </div>`
            : `<div class="question-block-head">
                 <div class="question-prompt md-body">${highlightRenderedMarkdownHtml(renderSimpleMarkdown(q.prompt), searchQuery)}</div>
                 ${multiBadge}
               </div>`

        const qErr = questionFieldErrors.get(card.id)
        const qInlineErrHtml =
          qErr && qErr.qIdx === qIdx
            ? `<div data-q-inline-err="1">${renderInlineFieldError(buildFieldErrorId('q-other', `${card.id}-${qIdx}`), qErr.message)}</div>`
            : ''

        return `
          <div class="question-block">
            ${headHtml}
            ${optsHtml}
            ${qInlineErrHtml}
          </div>`
      })
      .join('')

    const cardLevelErr = questionFieldErrors.get(card.id)
    const cardLevelErrHtml =
      cardLevelErr && cardLevelErr.qIdx === null
        ? `<div data-q-inline-err="1">${renderInlineFieldError(buildFieldErrorId('q-card', card.id), cardLevelErr.message)}</div>`
        : ''

    const submitBar =
      evaluation.optionQuestionCount > 0
        ? `${cardLevelErrHtml}<div class="multi-submit-row">
             <button
               class="btn btn-solid-success"
               style="width:100%;"
               type="button"
               data-action="submit-item-selections"
               data-id="${esc(card.id)}"
               data-item-submit="${esc(card.id)}"
               ${submitButtonStateAttrs(evaluation, busy)}
             >${esc(formatNeedsYouSubmitLabel(evaluation, questions.length, effectiveRoute, routeDraft, busy, t))}</button>
           </div>`
        : ''
    questionsHtml = `<div class="question-stack">${blocksHtml}${submitBar}</div>`
  }

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}" data-session-key="${esc(resolveCardSessionKey(card))}" data-question-sig="${esc(questionSig)}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      ${isNew ? `${renderNewReviewBadge3d()}${renderCardDrawSheenLayer()}` : ''}
      <div class="card-meta">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(card.updatedAt || card.reviewSinceAt || 0)}
          <span class="card-meta-left">${esc(card.botName || localizeSentinelText(card.workspace) || card.workspace)}</span>
        </div>
        <div class="card-tags">
          <span class="badge badge-danger card-decision-badge"><i class="dot"></i>${esc(t('card.badge.needsYou'))}</span>
          ${card.itemNumber ? `<span class="badge badge-neutral">#${card.itemNumber}</span>` : ''}
          ${
            isCurrent || isCardCurrentConversation(card, board, optimisticFocus)
              ? ''
              : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })
          }
        </div>
      </div>
      <div class="card-title wrap" aria-label="${esc(card.title)}">${renderHighlightedTitleText(card.title, searchQuery, getActiveSearchHit(card.id))}</div>
      ${renderTaskStepsBlock(card)}
      ${contextBlock}
      ${renderDecisionLinkedSessionBlock(card.linkedSessionSummary, { busy })}
      ${routeSectionHtml}
      ${questionsHtml}
      ${
        showReply
          ? `${renderReplyComposer(card.id, t('card.decisionPlaceholder'), 'submit-item-answer', formatNeedsYouDecisionSubmitLabel(effectiveRoute, routeDraft, t))}${renderNeedsYouComposerTriageRow(card.id, { busy })}`
          : renderNeedsYouCardFooter(card.id, { busy })
      }
    </article>`
}

function renderCardPromptBlock(
  card: ReviewCard,
  promptText: string,
  compact: boolean,
  hasReplyBox: boolean
): string {
  if (compact || !promptText) return ''
  const prefix = t('card.promptPrefix')
  const isExpanded = expandedDetailIds.has(card.id)
  const activeQuery = searchQuery.trim()
  if (isExpanded) {
    const detailEntry = detailCache.get(card.id)
    const fullPrompt = (detailEntry?.prompt || promptText).trim()
    const fullPromptHtml = renderHighlightedPlainText(fullPrompt, activeQuery)
    if (hasReplyBox) {
      return `<div class="card-prompt is-expanded"><span class="card-prompt-prefix">${esc(prefix)}</span>${fullPromptHtml}</div>`
    }
    const collapseBtn = renderInlineExpandButton(card.id, { expanded: true })
    return `<div class="card-prompt-expanded-box"><div class="card-prompt is-expanded"><span class="card-prompt-prefix">${esc(prefix)}</span>${fullPromptHtml}${collapseBtn}</div></div>`
  }
  const displayPrompt = stripBackendTrailingEllipsis(promptText, Boolean(card.promptTruncated))
  const searchAttr = activeQuery ? ` data-search-query="${esc(activeQuery)}"` : ''
  return `<div class="card-prompt is-clamped is-inline-pending" data-inline-prompt="1" data-card-id="${esc(card.id)}" data-raw-text="${esc(displayPrompt)}" data-prefix="${esc(prefix)}" data-truncated="${card.promptTruncated ? '1' : '0'}"${searchAttr}>${esc(prefix)}${renderHighlightedPlainText(displayPrompt, activeQuery)}</div>`
}

function renderReplyPreviewBlock(card: ReviewCard, compact: boolean): string {
  const showLastReply = board?.settings?.showLastReply !== false
  if (!showLastReply || !card.replyPreview) return ''
  const activeQuery = searchQuery.trim()
  if (compact) {
    return `<div class="card-prompt is-single-line">${renderHighlightedPlainText(compactSnippet(card.replyPreview, 68), activeQuery)}</div>`
  }
  const isExpanded = expandedDetailIds.has(card.id)
  const detailEntry = detailCache.get(card.id)
  if (isExpanded) {
    const collapseBtn = renderInlineExpandButton(card.id, { expanded: true })
    const rawDetail = detailEntry?.text || card.replyPreview
    const highlightedBody = highlightRenderedMarkdownHtml(renderSimpleMarkdown(rawDetail), activeQuery)
    // Renders shimmer skeleton inside .preview-loading-row while card.detail is loading.
    const content = detailEntry?.loading
      ? renderCardDetailSkeleton(collapseBtn)
      : `<div class="preview-full md-body">${appendInlineCollapseButton(highlightedBody, collapseBtn)}</div>`
    return `
      <div class="preview-box is-expanded">
        ${content}
      </div>`
  }
  const displayReply = stripBackendTrailingEllipsis(card.replyPreview, Boolean(card.replyTruncated))
  const searchAttr = activeQuery ? ` data-search-query="${esc(activeQuery)}"` : ''
  return `
    <div class="preview-box" data-inline-reply-box="1">
      <div class="preview-inline-body is-pending" data-inline-reply="1" data-card-id="${esc(card.id)}" data-raw-text="${esc(displayReply)}" data-truncated="${card.replyTruncated ? '1' : '0'}"${searchAttr}>${renderHighlightedPlainText(displayReply, activeQuery)}</div>
    </div>`
}

function renderChevronSvg(expanded: boolean, extraClass = ''): string {
  const cls = `chevron-icon${expanded ? ' is-expanded' : ''}${extraClass ? ` ${extraClass}` : ''}`
  return `<svg class="${cls}" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.25 5.25 7 9l3.75-3.75" /></svg>`
}

function renderTaskStepStatusIcon(status: string): string {
  if (status === 'done') {
    return `<svg class="task-step-ico is-done" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.2 7.3 5.8 9.9 10.8 4.4" /></svg>`
  }
  if (status === 'in_progress') {
    return `<svg class="task-step-ico is-in_progress" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" class="ring" /><circle cx="7" cy="7" r="2.1" class="core" /></svg>`
  }
  if (status === 'failed') {
    return `<svg class="task-step-ico is-failed" viewBox="0 0 14 14" aria-hidden="true"><path d="M4.2 4.2 9.8 9.8M9.8 4.2 4.2 9.8" /></svg>`
  }
  if (status === 'skipped') {
    return `<svg class="task-step-ico is-skipped" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.8 7h6.4" /></svg>`
  }
  return `<svg class="task-step-ico is-pending" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.3" /></svg>`
}

function renderTaskStepsBlock(card: ReviewCard): string {
  const steps = card.taskSteps
  const summary = summarizeTaskSteps(steps)
  if (!summary || !steps) return ''

  const defaultOpen = isTaskStepsDefaultOpen(card)
  const isExpanded = resolveTaskStepsExpanded(card.id, defaultOpen, taskStepsOpenOverride)
  const stateClass = summary.hasFailed ? ' is-has-failed' : summary.allDone ? ' is-all-done' : ''
  const currentTitleHtml = summary.currentStep
    ? `<span class="task-steps-current">${esc(summary.currentStep.title)}</span>`
    : ''
  const trackClass = summary.currentStep ? 'task-steps-track is-compact' : 'task-steps-track'

  const listHtml = isExpanded
    ? `<ul class="task-steps-list" role="list">
        ${steps
          .map(
            (st) =>
              `<li class="task-step-row is-${esc(st.status)}">${renderTaskStepStatusIcon(st.status)}<span class="task-step-title">${esc(st.title)}</span></li>`
          )
          .join('')}
      </ul>`
    : ''

  return `
    <div class="task-steps-box${stateClass}${isExpanded ? ' is-expanded' : ''}">
      <button
        class="task-steps-toggle"
        type="button"
        data-action="toggle-steps"
        data-id="${esc(card.id)}"
        data-default-open="${defaultOpen ? 'true' : 'false'}"
        aria-expanded="${isExpanded}"
      >
        <span class="task-steps-head">
          <svg class="task-steps-ico" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.2 4.2h1.6M5.5 4.2h6.3M2.2 7h1.6M5.5 7h6.3M2.2 9.8h1.6M5.5 9.8h6.3" /></svg>
          <span class="task-steps-count">${esc(t('card.taskStepsLabel'))} <span class="task-steps-num">${summary.done}/${summary.total}</span></span>
        </span>
        ${currentTitleHtml}
        <span class="task-steps-right">
          <span class="${trackClass}" aria-hidden="true"><span class="task-steps-fill" style="width:${summary.percent}%"></span></span>
          ${renderChevronSvg(isExpanded, 'task-steps-chevron')}
        </span>
      </button>
      ${listHtml}
    </div>`
}

function isCardRetitling(cardId: string): boolean {
  const ids = board?.titlingSessionIds
  return Boolean(ids && ids.length > 0 && ids.includes(cardId))
}

function resolveCardQuoteState(cardId: string): CardQuoteButtonState {
  if (quotingCardIds.has(cardId)) return 'quoting'
  const fb = quoteFeedback.get(cardId)
  return fb ? fb.state : 'idle'
}

function setCardQuoteFeedback(cardId: string, state: 'inserted' | 'copied'): void {
  const prev = quoteFeedback.get(cardId)
  if (prev) window.clearTimeout(prev.timer)
  const timer = window.setTimeout(() => {
    if (quoteFeedback.get(cardId)?.timer === timer) {
      quoteFeedback.delete(cardId)
      renderReviewView({ forceCardId: cardId })
    }
  }, 1800)
  quoteFeedback.set(cardId, { state, timer })
  renderReviewView({ forceCardId: cardId })
}

async function handleQuoteCard(id: string): Promise<void> {
  const lockKey = `quote:${id}`
  if (quotingCardIds.has(id) || !submitGuard.tryAcquire(lockKey)) return
  const prev = quoteFeedback.get(id)
  if (prev) {
    window.clearTimeout(prev.timer)
    quoteFeedback.delete(id)
  }
  quotingCardIds.add(id)
  renderReviewView({ forceCardId: id })
  try {
    const res = await orca.plugin.request('card.quote', { id })
    quotingCardIds.delete(id)
    if (!res.ok) {
      renderReviewView({ forceCardId: id })
      pushToast(res.message || t('toast.quoteFailed'), {
        tone: 'danger',
        ttlMs: 3200,
        replaceId: 'card-quote-fallback'
      })
      return
    }
    if (res.mode === 'inserted') {
      // Inline button feedback only — no redundant bottom toast on direct insert success.
      setCardQuoteFeedback(id, 'inserted')
      return
    }
    const text = res.text || ''
    const copied = Boolean(res.clipboardWritten) || (text ? await copyTextToClipboard(text) : false)
    if (copied) {
      setCardQuoteFeedback(id, 'copied')
      pushToast(t('toast.quoteCopiedFallback'), {
        tone: 'neutral',
        ttlMs: 3200,
        replaceId: 'card-quote-fallback'
      })
    } else {
      renderReviewView({ forceCardId: id })
      pushToast(t('common.copyFailedClipboard'), {
        tone: 'warning',
        ttlMs: 3200,
        replaceId: 'card-quote-fallback'
      })
    }
  } catch (err) {
    quotingCardIds.delete(id)
    renderReviewView({ forceCardId: id })
    pushToast(err instanceof Error ? err.message : t('toast.quoteFailed'), {
      tone: 'danger',
      ttlMs: 3200,
      replaceId: 'card-quote-fallback'
    })
  } finally {
    submitGuard.release(lockKey)
  }
}

function renderCardMetaTimeEl(timestampMs: number): string {
  if (!timestampMs || timestampMs <= 0) return ''
  const label = formatDynamicTimePrefix(timestampMs) || formatRelativeTime(timestampMs)
  if (!label) return ''
  const rel = formatRelativeTime(timestampMs)
  const titleAttr = rel && rel !== label ? ` title="${esc(rel)}"` : ''
  return `<span class="card-time card-meta-time"${titleAttr}>${esc(label)}</span>`
}

function startCardTitleRename(cardId: string): void {
  const card = findBoardCardById(cardId)
  if (!card || !canRenameCardTitle(card)) return
  const prevId = editingTitleCardId
  const initial = resolvePanelDisplayTitle(card)
  editingTitleCardId = cardId
  editingTitleInitial = initial
  editingTitleDraft = initial
  editingTitleSaving = false
  hideTitleTooltip()
  if (prevId && prevId !== cardId) {
    renderReviewView({ forceCardId: prevId })
  }
  renderReviewView({ forceCardId: cardId })
  const input = reviewListEl.querySelector<HTMLInputElement>(`input[data-rename-input="${CSS.escape(cardId)}"]`)
  if (input) {
    input.focus()
    input.select()
  }
}

function cancelCardTitleRename(cardId?: string): void {
  if (!editingTitleCardId) return
  if (cardId && editingTitleCardId !== cardId) return
  const prevId = editingTitleCardId
  editingTitleCardId = null
  editingTitleDraft = ''
  editingTitleInitial = ''
  editingTitleSaving = false
  renderReviewView({ forceCardId: prevId })
}

async function commitCardTitleRename(cardId: string): Promise<void> {
  if (editingTitleCardId !== cardId || editingTitleSaving) return
  const nextTitle = editingTitleDraft.replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!nextTitle || nextTitle === editingTitleInitial.trim()) {
    cancelCardTitleRename(cardId)
    return
  }
  editingTitleSaving = true
  renderReviewView({ forceCardId: cardId })
  try {
    const res = await orca.plugin.request('title.rename', { cardId, title: nextTitle })
    if (res.ok) {
      editingTitleCardId = null
      editingTitleDraft = ''
      editingTitleInitial = ''
      editingTitleSaving = false
      if (res.snapshot) {
        setBaseBoard(res.snapshot)
      } else {
        renderReviewView({ forceCardId: cardId })
      }
      return
    }
    editingTitleSaving = false
    pushToast(res.message || t('toast.renameFailed'), { tone: 'danger' })
    renderReviewView({ forceCardId: cardId })
    const input = reviewListEl.querySelector<HTMLInputElement>(`input[data-rename-input="${CSS.escape(cardId)}"]`)
    input?.focus()
  } catch (err) {
    editingTitleSaving = false
    pushToast((err as Error).message || t('toast.renameFailed'), { tone: 'danger' })
    renderReviewView({ forceCardId: cardId })
    const input = reviewListEl.querySelector<HTMLInputElement>(`input[data-rename-input="${CSS.escape(cardId)}"]`)
    input?.focus()
  }
}

function renderCardTitleEl(
  card: ReviewCard,
  timestampMs = 0,
  opts: { skipTime?: boolean } = { skipTime: true }
): string {
  if (editingTitleCardId === card.id) {
    return `<div class="card-title is-editing" data-card-rename-wrap="${esc(card.id)}"><input class="card-title-input" type="text" data-rename-input="${esc(card.id)}" value="${esc(editingTitleDraft)}" maxlength="80" placeholder="${esc(t('card.renamePlaceholder'))}" aria-label="${esc(t('card.renameInputAria'))}" ${editingTitleSaving ? 'disabled' : ''} /></div>`
  }
  const cliBadgeHtml = renderCliSessionBadge(card, { variant: 'card' })
  const titleOpts = { ...opts, skipTime: opts.skipTime ?? true, cliBadgeHtml }
  if (isCardRetitling(card.id) && shouldShowRetitleSkeleton(card.title)) {
    return `<div class="card-title is-retitling" aria-label="${esc(t('card.retitlingAria'))}">${renderRetitlingTitleHtml(card.title, timestampMs, titleOpts)}</div>`
  }
  const fullTitle = resolvePanelDisplayTitle(card)
  const hit = getActiveSearchHit(card.id)
  const titleHtml = searchQuery.trim() ? renderHighlightedTitleText(fullTitle, searchQuery, hit) : undefined
  const renameAllowed = canRenameCardTitle(card)
  const renameLbl = esc(t('card.renameTitle'))
  const renameBtnHtml = renameAllowed
    ? `<button class="card-title-edit-btn" type="button" data-action="start-rename" data-id="${esc(card.id)}" title="${renameLbl}" aria-label="${renameLbl}" ${busyIds.has(card.id) ? 'disabled' : ''}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.6 2.4a1.4 1.4 0 0 1 2 2l-7.2 7.2-2.6.6.6-2.6 7.2-7.2Z" /><path d="M9.9 4.1 11.9 6.1" /></svg></button>`
    : ''
  const cls = renameAllowed ? 'card-title has-rename-affordance' : 'card-title'
  return `<div class="${cls}" data-full-title="${esc(fullTitle)}" aria-label="${esc(fullTitle)}">${renderSmartTitleHtml(card.title, timestampMs, { ...titleOpts, titleHtml })}${renameBtnHtml}</div>`
}

function renderPendingQuestionsBlock(card: ReviewCard, compact: boolean, _isCurrent: boolean): string {
  const qs = card.pendingQuestions
  if (!card.needsDecision || !qs || qs.length === 0) return ''

  if (compact) {
    const first = qs[0]
    const extra = qs.length > 1 ? t('card.pendingQ.compactExtra', { count: qs.length }) : ''
    return `<div class="pending-q-compact" data-action="open" data-id="${esc(card.id)}" role="button" tabindex="0">${esc(t('card.pendingQ.compactPrefix'))}${esc(compactSnippet(first.prompt, 54))}${esc(extra)}</div>`
  }

  const optTitle = esc(t('card.pendingQ.optTitle'))
  const otherTitle = esc(t('card.pendingQ.otherTitle'))
  const recBadge = `<span class="md-rec-badge">${esc(t('common.recommended'))}</span>`

  const blocks = qs
    .map((q, qIdx) => {
      const normalized = normalizeQuestionOptions(q)
      const optsHtml = normalized.hasOptions
        ? `<div class="pending-q-opts">
            ${normalized.presetOptions
              .map((opt, oIdx) => {
                const isRec = normalized.recommendedPresetIndex === oIdx
                return `
                  <button
                    class="pending-q-opt${isRec ? ' is-rec' : ''}"
                    type="button"
                    data-action="open"
                    data-id="${esc(card.id)}"
                    title="${optTitle}"
                  >
                    <span class="pending-q-opt-num">${oIdx + 1}</span>
                    <span class="pending-q-opt-body">
                      <span class="pending-q-opt-label">${renderInlineMarkdown(opt.label)}</span>
                      ${opt.detail ? `<span class="pending-q-opt-detail">${renderInlineMarkdown(opt.detail)}</span>` : ''}
                    </span>
                    ${isRec ? recBadge : ''}
                  </button>`
              })
              .join('')}
            <button
              class="pending-q-opt pending-q-opt-other${normalized.recommendedIsOther ? ' is-rec' : ''}"
              type="button"
              data-action="open"
              data-id="${esc(card.id)}"
              title="${otherTitle}"
            >
              <span class="pending-q-opt-num">${normalized.presetOptions.length + 1}</span>
              <span class="pending-q-opt-body">
                <span class="pending-q-opt-label">${esc(getOtherOptionLabel())}</span>
                ${normalized.otherDetail ? `<span class="pending-q-opt-detail">${renderInlineMarkdown(normalized.otherDetail)}</span>` : ''}
              </span>
              ${normalized.recommendedIsOther ? recBadge : ''}
            </button>
          </div>`
        : ''

      const head =
        qs.length > 1
          ? `<div class="question-block-head">
               <span class="question-num">${qIdx + 1}</span>
               <div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>
             </div>`
          : `<div class="question-prompt md-body">${renderSimpleMarkdown(q.prompt)}</div>`

      return `<div class="question-block pending-q-block">${head}${optsHtml}</div>`
    })
    .join('')

  return `
    <div class="question-stack pending-q-stack">
      ${blocks}
      <div class="pending-q-hint">${esc(t('card.pendingQ.hint'))}</div>
    </div>`
}

function isDangerInterruption(kind: ReviewCard['interruption'] extends infer T ? (T extends { kind: infer K } ? K : never) : never): boolean {
  return kind === 'quota' || kind === 'failed' || kind === 'cancelled'
}

function renderInterruptionBadge(card: ReviewCard): string {
  const info = resolveCardInterruption(card)
  if (!info) return ''
  const toneClass = isDangerInterruption(info.kind) ? 'badge-danger' : 'badge-warning'
  const tipAttr = info.detail ? ` title="${esc(info.detail)}"` : ''
  const label = interruptionLabel(info.kind) || info.label
  return `<span class="badge ${toneClass}"${tipAttr}>⚠ ${esc(label)}</span>`
}

function renderInterruptionDetailBanner(card: ReviewCard, isExpanded = false): string {
  const info = resolveCardInterruption(card)
  if (!info) return ''
  const detail = (info.detail || '').trim()
  if (!detail) return ''
  const replyNorm = (card.replyPreview || '').replace(/\s+/g, ' ').trim().toLowerCase()
  const detailNorm = detail.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!isExpanded && replyNorm && (replyNorm === detailNorm || replyNorm.startsWith(detailNorm.slice(0, 60)))) {
    return ''
  }
  const toneClass = isDangerInterruption(info.kind) ? 'is-danger' : 'is-warning'
  const titleAttr = `${t('card.interruptionDetailTitle')}：${detail}`
  return `<div class="interruption-detail-banner ${toneClass}" role="alert" title="${esc(titleAttr)}"><svg class="interruption-detail-ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M8 4.8v3.8M8 11.2h.01" /></svg><span class="interruption-detail-text">${esc(detail)}</span></div>`
}

function renderResumeButton(card: ReviewCard, busy: boolean): string {
  return renderSplitResume(card, {
    busy,
    resuming: resumingIds.has(card.id)
  })
}

function renderModelSwitchBtn(
  card: ReviewCard,
  busy: boolean,
  resolvedInterruption?: SessionInterruption | null
): string {
  const effectiveCard =
    !card.interruption && resolvedInterruption ? { ...card, interruption: resolvedInterruption } : card
  if (!canSwitchResumeModel(effectiveCard)) return ''
  const isThisOpen = switcher?.cardId === card.id
  return renderModelSwitchButton(effectiveCard, {
    busy: busy || resumingIds.has(card.id),
    open: isThisOpen,
    submitting: isThisOpen && switcher?.phase === 'submitting'
  })
}

function renderReviewCard(card: ReviewCard, currentId: string | null): string {
  if (card.cardType === 'decision' || card.kind === 'item') return renderNeedsYouCard(card, currentId)

  const isTurnSnap = Boolean(card.isTurnSnapshot)
  const isReadPending = isCardReadPending(card)
  const isCurrent = !isTurnSnap && currentId === card.id
  const isNew = !isReadPending && isRecentNew(card.id, 'review')
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const showReply = openReplyCardId === card.id
  const promptText = cleanCardPrompt(card.promptPreview)
  const hasPendingQuestions = Boolean(card.needsDecision && card.pendingQuestions && card.pendingQuestions.length > 0)
  const resolvedInterruption = resolveCardInterruption(card)
  const hasInterruption = Boolean(resolvedInterruption && !card.needsDecision)
  const isDirectReplyCard = !hasPendingQuestions && !card.needsDecision && !hasInterruption

  const classes = ['card', 'is-clickable']
  if (compact) classes.push('compact')
  if (isReadPending) classes.push('is-read-pending')
  else classes.push('is-unread-pending')
  if (isNew) classes.push('is-new-review')
  if (isCurrent) classes.push('is-current')
  else if (card.needsDecision) classes.push('is-danger')
  else if (hasInterruption) {
    classes.push(isDangerInterruption(resolvedInterruption!.kind) ? 'is-danger' : 'is-interrupted')
  } else if (isNew) classes.push('is-new')
  if (busy) classes.push('is-busy')

  const pendingQuestionsBlock = hasPendingQuestions ? renderPendingQuestionsBlock(card, compact, isCurrent) : ''
  const previewBlock = hasPendingQuestions ? '' : renderReplyPreviewBlock(card, compact)

  const actionsHtml = renderReviewCardActionRow(card, {
    isCurrent,
    busy,
    hasPendingQuestions,
    hasInterruption,
    isReadPending,
    resumeButtonHtml: hasInterruption ? renderResumeButton(card, busy) : '',
    quotaSwitchHtml: hasInterruption ? renderModelSwitchBtn(card, busy, resolvedInterruption) : '',
    replyDraft: replyDrafts.get(card.id) || '',
    replyFieldError: replyFieldErrors.get(card.id) || ''
  })

  const reviewTs = card.reviewSinceAt || card.updatedAt
  const searchSnippetHtml = renderCardSearchSnippetRow(getActiveSearchHit(card.id))
  const promptOrSearchHtml =
    !hasPendingQuestions
      ? searchSnippetHtml && !expandedDetailIds.has(card.id)
        ? searchSnippetHtml
        : renderCardPromptBlock(card, promptText, compact, Boolean(previewBlock))
      : ''

  const showUnreadNewBadge = !isReadPending && !card.needsDecision
  const unreadNewBadgeHtml = showUnreadNewBadge
    ? `<span class="badge card-unread-new-badge is-dynamic-new${isNew ? ' is-fresh' : ''}" data-unread-badge="1" title="${esc(t('card.badge.unreadNewTitle'))}"><span class="card-unread-new-text">${esc(t('card.badge.unreadNew'))}</span></span>`
    : ''
  const markUnreadBtnHtml = isReadPending && !isTurnSnap ? renderMarkUnreadIconButton(card.id, { busy }) : ''
  const arrivalOverlayHtml = isNew
    ? `${card.needsDecision ? renderNewReviewBadge3d() : ''}${renderCardDrawSheenLayer()}`
    : ''

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}" data-read-state="${isReadPending ? 'read' : 'unread'}" data-session-key="${esc(resolveCardSessionKey(card))}" data-question-sig="${esc(buildQuestionSignature(card.pendingQuestions, 0))}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      ${arrivalOverlayHtml}
      <div class="card-meta">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(reviewTs)}
          <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        </div>
        <div class="card-tags">
          ${isTurnSnap ? `<span class="badge badge-neutral">${esc(t('card.badge.pastTurn'))}</span>` : ''}
          ${unreadNewBadgeHtml}
          ${card.needsDecision ? `<span class="badge badge-danger card-decision-badge"><i class="dot"></i>${esc(t('card.badge.needsDecision'))}</span>` : renderInterruptionBadge(card)}
          ${markUnreadBtnHtml}
          ${
            isCurrent || isCardCurrentConversation(card, board, optimisticFocus)
              ? ''
              : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })
          }
        </div>
      </div>
      ${renderCardTitleEl(card)}
      ${renderTaskStepsBlock(card)}
      ${promptOrSearchHtml}
      ${!hasPendingQuestions ? renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id)) : ''}
      ${recoveryNotesOf(card)}
      ${pendingQuestionsBlock}
      ${previewBlock}
      ${renderHandoffLine(card)}
      ${renderNativeSwitchHint(card)}
      ${
        switchSuccess.has(card.id)
          ? renderSwitchSuccessStrip(card, switchSuccess.get(card.id)!)
          : isDirectReplyCard
            ? actionsHtml
            : showReply && !hasPendingQuestions
              ? renderReplyComposer(card.id, t('card.replyPlaceholder'), 'submit-reply', t('card.replySend'))
              : actionsHtml
      }
    </article>`
}

interface RenderWorkingCardOptions {
  children?: readonly ReviewCard[]
  childNodes?: readonly RunningSubtaskNode[]
  runningChildCount?: number
  failedChildCount?: number
  treeHealth?: RunningTreeHealth
  isExpanded?: boolean
  autoExpandForFilter?: boolean
  animatingDrawer?: boolean
  animatingSubtreeParentId?: string | null
  isOrphanSubtask?: boolean
  flatItem?: RunningFlatItem
  activeChildHighlight?: ActiveChildHighlightInfo | null
}

function renderWorkingCard(
  card: ReviewCard,
  currentId: string | null,
  opts: RenderWorkingCardOptions = {}
): string {
  const isCurrent = currentId === card.id
  const activeChildHighlight = !isCurrent ? (opts.activeChildHighlight ?? null) : null
  const hasCurrentChild = Boolean(activeChildHighlight)
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const flatItem = opts.flatItem
  const isSubtask = Boolean(flatItem?.isSubtask)
  const isFailedFlatSubtask = Boolean(flatItem?.isFailedSubtask)
  const selfInterruption = resolveCardInterruption(card)
  const isSelfInterruptedWorking = !isFailedFlatSubtask && isCardHardInterrupted(card)
  const isStandaloneSubtask = Boolean(opts.isOrphanSubtask)
  const children = opts.children ?? []
  const workingChildCount = isFailedFlatSubtask ? 0 : children.length
  const treeHealth = opts.treeHealth
  const failedChildCount =
    opts.failedChildCount ??
    treeHealth?.interruptedCount ??
    children.filter((ch) => isCardHardInterrupted(ch)).length
  const runningChildCount = opts.runningChildCount ?? Math.max(0, workingChildCount - failedChildCount)
  const hasTreeAlert = Boolean(treeHealth?.status === 'degraded' || failedChildCount > 0 || isSelfInterruptedWorking)
  const isExpanded = Boolean(opts.isExpanded && workingChildCount > 0)
  const promptText = cleanCardPrompt(card.promptPreview)
  const sinceMs = isFailedFlatSubtask ? (card.reviewSinceAt || card.updatedAt) : (card.workingSinceAt || card.updatedAt)
  const runningDescendantCount =
    treeHealth !== undefined
      ? treeHealth.activeRunningCount
      : flatItem !== undefined
        ? flatItem.hasRunningDescendant
          ? 1
          : 0
        : children.length > 0
          ? runningChildCount
          : undefined
  const topState = resolveWorkingCardTopState(card, {
    sinceMs,
    isSubtask,
    isStandaloneSubtask,
    workingChildCount: runningChildCount,
    runningDescendantCount
  })
  const durationTier = isFailedFlatSubtask ? null : topState.durationTier

  const classes = ['card', 'is-clickable']
  if (compact) classes.push('compact')
  if (isSubtask) classes.push('is-subtask', 'is-flat-subtask')
  else if (isStandaloneSubtask) classes.push('is-orphan-subtask')
  if (isFailedFlatSubtask) classes.push('is-failed-subtask')
  if (!isFailedFlatSubtask && hasTreeAlert) classes.push('has-tree-alert')
  if (isCurrent) classes.push('is-current')
  else if (hasCurrentChild) classes.push('has-current-child')
  else if (isFailedFlatSubtask || isSelfInterruptedWorking) {
    classes.push(selfInterruption && isDangerInterruption(selfInterruption.kind) ? 'is-danger' : 'is-interrupted')
  }
  if (!isFailedFlatSubtask && !isSelfInterruptedWorking && topState.hasRunningBeam) {
    classes.push('is-running-beam')
  }
  if (busy) classes.push('is-busy')

  const statusTag = isFailedFlatSubtask || isSelfInterruptedWorking ? renderInterruptionBadge(card) : topState.statusTagHtml

  let navBtnHtml = ''
  if (workingChildCount > 0) {
    const chevron = renderChevronSvg(isExpanded)
    const label = esc(isExpanded ? t('card.subtasksCollapseAria') : t('card.subtasksExpandAria'))
    const chipLabel = esc(t('card.subtasksChip'))
    const autoAttr = opts.autoExpandForFilter ? '1' : '0'
    const expCls = isExpanded ? ' is-expanded' : ''
    const failCls = failedChildCount > 0 ? ' has-failed-subtasks' : ''
    const chipBodyHtml = treeHealth
      ? renderTreeHealthChipInner(treeHealth)
      : (() => {
          const failedPillHtml =
            failedChildCount > 0
              ? `<span class="subtasks-failed-pill">· ${esc(t('card.subtasksFailedTag', { count: failedChildCount }))}</span>`
              : ''
          const baseChipText = runningChildCount > 0 ? `${chipLabel} (${runningChildCount})` : chipLabel
          return `<span>${baseChipText}</span>${failedPillHtml}`
        })()
    const chipInnerHtml = `${chipBodyHtml}${chevron}`
    navBtnHtml = `<button class="btn-nav-chip-hit${expCls}${failCls}" type="button" data-action="toggle-working-children" data-id="${esc(card.id)}" data-auto-expand="${autoAttr}" aria-expanded="${isExpanded}" aria-label="${label}"><span class="btn-nav-chip${expCls}${failCls}">${chipInnerHtml}</span></button>`
  }

  const workingSearchSnippetHtml = renderCardSearchSnippetRow(getActiveSearchHit(card.id))
  let bodyAndDrawerHtml = ''
  if (isFailedFlatSubtask) {
    // Parent-only failure entry: failed subtasks in flat view stay read-only without per-child retry controls.
    const previewBlock = renderReplyPreviewBlock(card, compact)
    const promptOrSearchHtml =
      workingSearchSnippetHtml && !expandedDetailIds.has(card.id)
        ? workingSearchSnippetHtml
        : renderCardPromptBlock(card, promptText, compact, Boolean(previewBlock))
    bodyAndDrawerHtml = `
      ${promptOrSearchHtml}
      ${renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id))}
      ${previewBlock}
      ${renderHandoffLine(card)}`
  } else {
    const taskPrefix = esc(t('card.taskPrefix'))
    const navBarHtml = navBtnHtml ? `<div class="subtask-toggle-bar">${navBtnHtml}</div>` : ''
    let promptAndNavHtml = ''
    if (workingSearchSnippetHtml) {
      promptAndNavHtml = `${workingSearchSnippetHtml}${navBarHtml}`
    } else if (promptText) {
      if (compact) {
        promptAndNavHtml = navBtnHtml
          ? `<div class="card-prompt-row"><div class="card-prompt">${taskPrefix}${esc(compactSnippet(promptText, 84))}</div>${navBtnHtml}</div>`
          : `<div class="card-prompt is-single-line">${taskPrefix}${esc(compactSnippet(promptText, 84))}</div>`
      } else {
        promptAndNavHtml = `<div class="card-task-summary"><span class="card-prompt-prefix">${taskPrefix}</span>${esc(compactSnippet(promptText, 180))}</div>${navBarHtml}`
      }
    } else if (navBarHtml) {
      promptAndNavHtml = navBarHtml
    }

    const workingHandoffHtml = renderHandoffLine(card)
    const selfInterruptionHtml = isSelfInterruptedWorking
      ? (() => {
          const detailBanner = renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id))
          const switchBtnHtml = renderModelSwitchBtn(card, busy, selfInterruption)
          const rescueButtons = `${renderResumeButton(card, busy)}${switchBtnHtml}`
          const gridClass = switchBtnHtml ? 'cols-rescue' : 'cols-1'
          const rescueBar = `<div class="btn-row working-self-rescue-row"><div class="btn-grid ${gridClass}">${rescueButtons}</div></div>`
          return `${detailBanner}${recoveryNotesOf(card)}${rescueBar}`
        })()
      : ''

    const drawerHtml = isExpanded
      ? renderSubtaskTreeDrawer(card.id, children, {
          currentId,
          compact,
          animating: Boolean(opts.animatingDrawer),
          collapsedParentIds: collapsedWorkingParentIds,
          filterCollapsedParentIds: filterCollapsedWorkingParentIds,
          autoExpandForFilter: Boolean(opts.autoExpandForFilter),
          animatingParentId: opts.animatingSubtreeParentId ?? null,
          collapsedDetailIds: collapsedWorkingProgressIds,
          expandedBgTaskCardIds,
          childNodes: opts.childNodes,
          parentBotName: card.botName,
          isBusy: (cid) => busyIds.has(cid),
          isResuming: (cid) => resumingIds.has(cid),
          activeSwitcherCardId: switcher?.cardId ?? null,
          resolveQuoteState: (cid) => resolveCardQuoteState(cid),
          isCurrentConversation: (ch) => isCardCurrentConversation(ch, board, optimisticFocus)
        })
      : ''
    bodyAndDrawerHtml = `${promptAndNavHtml}${workingHandoffHtml}${selfInterruptionHtml}${drawerHtml}`
  }

  const flatEyebrowHtml = flatItem ? renderFlatSubtaskEyebrow(flatItem) : ''
  const workingDoneNeedsConfirm = isFailedFlatSubtask
    ? false
    : shouldConfirmWorkingDone(card, {
        runningChildCount,
        isSelfInterrupted: isSelfInterruptedWorking
      })
  const workingDoneBtnHtml = isFailedFlatSubtask
    ? ''
    : renderWorkingCardDoneButton(card.id, {
        confirming: workingDoneConfirmTimers.has(card.id),
        needsConfirm: workingDoneNeedsConfirm,
        busy
      })

  return `
    <article class="${classes.join(' ')}"${durationTier ? ` data-duration-tier="${durationTier}"` : ''} data-card-id="${esc(card.id)}" data-session-key="${esc(resolveCardSessionKey(card))}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      ${flatEyebrowHtml}
      <div class="card-meta">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(sinceMs)}
          <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        </div>
        <div class="card-tags">
          ${
            card.hasPendingDecision
              ? `<span class="badge badge-pending-decision" title="${esc(t('card.badge.hasPendingDecisionTitle'))}">${esc(t('card.badge.hasPendingDecision'))}</span>`
              : ''
          }
          ${card.itemNumber ? `<span class="badge badge-neutral">#${card.itemNumber}</span>` : ''}
          ${statusTag}
          ${workingDoneBtnHtml}
          ${
            isCurrent || isCardCurrentConversation(card, board, optimisticFocus)
              ? ''
              : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })
          }
        </div>
      </div>
      ${renderCardTitleEl(card)}
      ${renderTaskStepsBlock(card)}
      ${
        isFailedFlatSubtask
          ? ''
          : renderBgTasksBlock(card, {
              expanded: expandedBgTaskCardIds.has(card.id),
              compact
            })
      }
      ${bodyAndDrawerHtml}
    </article>`
}

function renderSnoozedCard(card: ReviewCard, currentId: string | null): string {
  const isCurrent = currentId === card.id
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const promptText = cleanCardPrompt(card.promptPreview)
  const previewBlock = renderReplyPreviewBlock(card, compact)
  const classes = ['card', 'is-snoozed', 'is-clickable']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  if (busy) classes.push('is-busy')

  const snoozeDesc =
    card.snooze?.mode === 'until_time' && card.snooze.untilAt
      ? t('card.snoozeUntilTime', { clock: formatClock(card.snooze.untilAt) })
      : t('card.snoozeUntilReply')

  const snoozeTs = card.updatedAt || card.snooze?.snoozedAt || 0
  const searchSnippetHtml = renderCardSearchSnippetRow(getActiveSearchHit(card.id))
  const promptOrSearchHtml =
    searchSnippetHtml && !expandedDetailIds.has(card.id)
      ? searchSnippetHtml
      : renderCardPromptBlock(card, promptText, compact, Boolean(previewBlock))

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}" data-session-key="${esc(resolveCardSessionKey(card))}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      <div class="card-meta">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(snoozeTs)}
          <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        </div>
        <div class="card-tags">
          <span class="card-time">${esc(snoozeDesc)}</span>
          ${card.itemNumber ? `<span class="badge badge-neutral">#${card.itemNumber}</span>` : ''}
          ${renderInterruptionBadge(card)}
          <span class="badge badge-neutral">${esc(t('card.badge.snoozed'))}</span>
          ${isCurrent || isCardCurrentConversation(card, board, optimisticFocus) ? '' : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })}
        </div>
      </div>
      ${renderCardTitleEl(card)}
      ${renderTaskStepsBlock(card)}
      ${promptOrSearchHtml}
      ${renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id))}
      ${previewBlock}
      ${renderHandoffLine(card)}
      ${renderSnoozedCardActionRow(card, { busy })}
    </article>`
}

function renderDoneCard(card: ReviewCard, currentId: string | null): string {
  const isTurnSnap = Boolean(card.isTurnSnapshot)
  const isCurrent = !isTurnSnap && currentId === card.id
  const compact = getDensity() === 'compact'
  const busy = busyIds.has(card.id)
  const promptText = cleanCardPrompt(card.promptPreview)
  const previewBlock = renderReplyPreviewBlock(card, compact)
  const classes = ['card', 'is-clickable']
  if (compact) classes.push('compact')
  if (isCurrent) classes.push('is-current')
  if (busy) classes.push('is-busy')
  const footerHtml = renderDoneCardFooter(card, {
    busy,
    resumeButtonHtml: !isTurnSnap && card.interruption ? renderResumeButton(card, busy) : '',
    quotaSwitchHtml: !isTurnSnap && card.interruption ? renderModelSwitchBtn(card, busy, card.interruption) : ''
  })
  const actionRow = isTurnSnap ? '' : footerHtml
  const doneTs = card.completedAt || card.updatedAt
  const searchSnippetHtml = renderCardSearchSnippetRow(getActiveSearchHit(card.id))
  const promptOrSearchHtml =
    searchSnippetHtml && !expandedDetailIds.has(card.id)
      ? searchSnippetHtml
      : renderCardPromptBlock(card, promptText, compact, Boolean(previewBlock))

  return `
    <article class="${classes.join(' ')}" data-card-id="${esc(card.id)}" data-session-key="${esc(resolveCardSessionKey(card))}"${renderWorkingCardOpenAttrs(card.id, isCurrent)}>
      <div class="card-meta">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(doneTs)}
          <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        </div>
        <div class="card-tags">
          ${isTurnSnap ? `<span class="badge badge-neutral">${esc(t('card.badge.pastTurn'))}</span>` : ''}
          ${card.itemNumber ? `<span class="badge badge-neutral">#${card.itemNumber}</span>` : ''}
          ${renderInterruptionBadge(card)}
          ${isCurrent || isCardCurrentConversation(card, board, optimisticFocus) ? '' : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })}
          ${renderDoneHeaderActions(card, { busy })}
        </div>
      </div>
      ${renderCardTitleEl(card)}
      ${renderTaskStepsBlock(card)}
      ${promptOrSearchHtml}
      ${!isTurnSnap ? renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id)) : ''}
      ${previewBlock}
      ${renderHandoffLine(card)}
      ${actionRow}
    </article>`
}

function renderArchivedCardsList(archivedCards: readonly ReviewCard[], currentId: string | null): string {
  if (archivedCards.length === 0) {
    return `
      <div class="empty-state">
        <div class="empty-title">${esc(t('panel.review.archivedEmptyTitle'))}</div>
        <div class="empty-desc">${esc(t('panel.review.archivedEmptyDesc'))}</div>
        <button class="btn btn-xs" type="button" data-action="set-done-view" data-view="all" style="margin-top:8px;">${esc(t('panel.review.doneAllBackBtn'))}</button>
      </div>`
  }
  return `<div class="archived-list">
    ${archivedCards.map((card) => renderArchivedCardItem(card, currentId)).join('')}
  </div>`
}

function renderArchivedCardItem(card: ReviewCard, currentId: string | null): string {
  const isTurnSnap = Boolean(card.isTurnSnapshot)
  const isCurrent = !isTurnSnap && currentId === card.id
  const busy = busyIds.has(card.id)
  const cleanTitle = resolvePanelDisplayTitle(card)
  const archivedHit = getActiveSearchHit(card.id)
  const archivedTitleHtml = renderHighlightedTitleText(cleanTitle, searchQuery, archivedHit)
  const archivedSnippetHtml = renderCardSearchSnippetRow(archivedHit)
  const archivedTs = card.archivedAt || card.completedAt || card.updatedAt
  return `
    <article class="archived-item${isCurrent ? ' is-current' : ''}" data-card-id="${esc(card.id)}" data-session-key="${esc(resolveCardSessionKey(card))}">
      <div class="archived-item-head">
        <div class="card-meta-main">
          ${renderCardMetaTimeEl(archivedTs)}
          <span class="card-meta-left">${esc(cardSourceLabel(card))} · ${esc(agentLabel(card.agent))}</span>
        </div>
        <div class="card-tags">
          ${isTurnSnap ? `<span class="badge badge-neutral">${esc(t('card.badge.pastTurn'))}</span>` : ''}
          ${
            isCurrent || isCardCurrentConversation(card, board, optimisticFocus)
              ? ''
              : renderCardQuoteButton(card.id, { state: resolveCardQuoteState(card.id), busy })
          }
        </div>
      </div>
      <div class="archived-title" data-full-title="${esc(cleanTitle)}" aria-label="${esc(cleanTitle)}">${renderCliSessionBadge(card, { variant: 'card' })}${archivedTitleHtml}</div>
      ${archivedSnippetHtml}
      ${renderTaskStepsBlock(card)}
      <div class="archived-item-foot">
        <span></span>
        <div class="archived-item-actions">
          <button class="btn btn-xs btn-ghost" type="button" data-action="unarchive" data-id="${esc(card.id)}" ${busy ? 'disabled' : ''}>${esc(t('panel.review.unarchive'))}</button>
          ${renderCardOpenButton(card.id, t('common.view'), { isCurrent, busy, extraClass: 'btn-xs btn-ghost' })}
        </div>
      </div>
    </article>`
}

function hasWorkingBeamDelay(el: HTMLElement): boolean {
  return typeof el.style?.getPropertyValue === 'function' && Boolean(el.style.getPropertyValue('--beam-delay'))
}

function syncWorkingBeamPhase(el: HTMLElement, nowPerf = performance.now()): void {
  const period = resolveWorkingAnimationPeriodMs(el.dataset.durationTier, true)
  el.style.setProperty('--beam-delay', `${(-(nowPerf % period)).toFixed(1)}ms`)
}

function refreshLiveWorkingDurations(): void {
  const now = Date.now()
  reviewListEl.querySelectorAll<HTMLElement>('[data-live-since]').forEach((el) => {
    const since = Number(el.dataset.liveSince)
    if (Number.isFinite(since) && since > 0) {
      const dur = formatDuration(since, now)
      const isRunningBadge = el.classList.contains('live-duration')
      const badge = isRunningBadge ? el.closest<HTMLElement>('.badge-running') : null
      const waitingChildrenCount = Number(badge?.dataset.waitingChildren || 0)
      const waitingExternal = badge?.dataset.waitingExternal === '1'
      const nextText =
        dur ||
        (isRunningBadge
          ? waitingChildrenCount > 0
            ? t('card.badge.waitingChildren', { count: waitingChildrenCount })
            : waitingExternal
              ? t('card.badge.waitingExternal')
              : t('card.badge.running')
          : '')
      if (el.textContent !== nextText) {
        el.textContent = nextText
      }
      if (isRunningBadge) {
        const nextTitle =
          waitingChildrenCount > 0
            ? formatWaitingChildrenDurationTitle(waitingChildrenCount, dur)
            : waitingExternal
              ? formatWaitingExternalDurationTitle(dur)
              : dur
                ? t('card.runningElapsedTitle', { dur })
                : t('card.runningTitle')
        if (badge && badge.title !== nextTitle) {
          badge.title = nextTitle
        }
      } else if (dur) {
        const nextTitle = t('card.elapsedTitle', { dur })
        if (el.title !== nextTitle) {
          el.title = nextTitle
        }
      }
      const subtaskRow = el.closest<HTMLElement>('.subtask-tree-row')
      if (subtaskRow) {
        if (!subtaskRow.classList.contains('is-waiting')) {
          const nextTier = resolveWorkingDurationTier(Math.max(0, now - since))
          if (subtaskRow.dataset.durationTier !== nextTier) {
            subtaskRow.dataset.durationTier = nextTier
          }
        }
      } else {
        const beamCard = el.closest<HTMLElement>('.card.is-running-beam')
        if (beamCard) {
          const nextTier = resolveWorkingDurationTier(Math.max(0, now - since))
          if (beamCard.dataset.durationTier !== nextTier) {
            beamCard.dataset.durationTier = nextTier
            syncWorkingBeamPhase(beamCard)
          }
        } else {
          const hostCard = el.closest<HTMLElement>('.card[data-duration-tier]')
          if (hostCard) {
            const nextTier = resolveWorkingDurationTier(Math.max(0, now - since))
            if (hostCard.dataset.durationTier !== nextTier) {
              hostCard.dataset.durationTier = nextTier
            }
          }
        }
      }
    }
  })
}

function renderReviewView(opts?: { forceCardId?: string }): void {
  if (!board) {
    workingToUnreadTracker.reset()
    const nextExitCtx = captureExitContext()
    const allowExitAnimation = shouldAnimateCardExit(lastExitContext, nextExitCtx)
    lastExitContext = nextExitCtx
    if (!allowExitAnimation) {
      cardExitController.cancelAll()
    }
    deactivateVirtualList()
    syncReviewSubbarDom('')
    lastListTailHtml = ''
    lastStaticListHtml = ''
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
    reviewListEl.innerHTML = renderReviewListSkeleton(3, { compact: getDensity() === 'compact' })
    return
  }

  if (switcher && !findBoardCardById(switcher.cardId)) switcher = null
  syncWorkspaceSelect()
  const filtered = getFilteredCards()
  const isFiltered = workspaceFilter !== '__all__' || searchQuery.trim().length > 0
  const filteredWorkingSummary = isFiltered ? getRunningHierarchy() : null
  const tabCounts = resolveEffectiveTabCounts(filtered, filteredWorkingSummary, isFiltered)
  const globalWorkingCount = Math.max(board.counts.working, board.counts.workingTotal ?? 0)
  const effectiveWorkingCount = isFiltered ? tabCounts.working : globalWorkingCount

  const unreadCardIds = collectUnreadReviewCardIds(filtered)
  const trackerActiveTab: ReviewBucket =
    activeTab === 'review' && pendingSubView === 'snoozed' ? 'snoozed' : activeTab
  const autoTargetTab = workingToUnreadTracker.observe({
    activeMode,
    activeTab: trackerActiveTab,
    pendingSubView,
    workspaceFilter,
    searchQuery,
    workingCount: effectiveWorkingCount,
    reviewCount: tabCounts.review,
    unreadCardIds,
    isSearchFiltering: searchQuery.trim().length > 0,
    hasPendingOptimisticMutation: boardOverlay.size() > 0,
    isHydrating: isBootHydrating,
    isInitialLive: isInitialLiveRender,
    globalWorkingCount
  })
  const needsPendingSubViewReset =
    autoTargetTab === 'review' && isUnreadHiddenPendingSubView(pendingSubView)
  if (autoTargetTab && autoTargetTab !== 'snoozed' && (autoTargetTab !== activeTab || needsPendingSubViewReset)) {
    tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
    activeTab = autoTargetTab
    if (autoTargetTab === 'review') {
      if (
        isUnreadHiddenPendingSubView(pendingSubView) ||
        (pendingSubView === 'unread' && unreadCardIds.length === 0)
      ) {
        pendingSubView = DEFAULT_PENDING_SUB_VIEW
        lastActivePendingSubView = 'all'
        lastPendingSubViewScopeKey = null
        lastPendingSubViewVisibleCount = null
      }
    } else if (autoTargetTab === 'done') {
      doneSubView = DEFAULT_DONE_SUB_VIEW
    }
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
    pendingRestoreScrollTop = 0
  }

  const nextExitCtx = captureExitContext()
  const allowExitAnimation = shouldAnimateCardExit(lastExitContext, nextExitCtx)
  lastExitContext = nextExitCtx
  if (!allowExitAnimation) {
    cardExitController.cancelAll()
  }

  updateTabOdometers(filtered, tabCounts)

  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    const isAct = btn.dataset.tab === activeTab
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })

  const currentId = resolveCurrentBoardCardId(board, optimisticFocus)

  const baseBucketCards = activeTab === 'review' ? getOrderedReviewCards(filtered) : filtered.filter((c) => c.bucket === activeTab)
  const bucketCards = activeTab === 'review' ? mergeGhostCards(baseBucketCards, switchSuccess) : baseBucketCards
  const runningSummary = activeTab === 'working' ? getRunningHierarchy() : null
  const isWorkingEmpty = Boolean(
    runningSummary && runningSummary.groups.length === 0 && runningSummary.flatItems.length === 0
  )
  const filteredArchived = activeTab === 'done' ? getFilteredArchivedCards() : []
  if (activeTab === 'working' && isWorkingEmpty) {
    deactivateVirtualList()
    lastListTailHtml = ''
    const emptyHtml = `
      <div class="empty-state">
        <div class="empty-title">${t('panel.review.empty.working.title')}</div>
        <div class="empty-desc">${t('panel.review.empty.working.desc')}</div>
      </div>`
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
    transitionReviewListToEmpty(emptyHtml, allowExitAnimation)
    renderBatchRelayDrawerRoot()
    renderResumeSwitcherRoot()
    return
  }

  if (activeTab === 'review') {
    const snoozedCards = filtered.filter((c) => c.bucket === 'snoozed')
    const snoozedCount = tabCounts.snoozed
    const unreadCountInBucket = bucketCards.filter((c) => !isCardReadPending(c)).length
    const readCountInBucket = bucketCards.length - unreadCountInBucket
    const markableUnreadCount = bucketCards.filter(
      (c) => !isCardReadPending(c) && c.kind !== 'item' && !c.needsDecision
    ).length

    const scopeKey = `${workspaceFilter}\0${searchQuery.trim()}\0${pendingSubView}`
    const prevVisibleCount = scopeKey === lastPendingSubViewScopeKey ? lastPendingSubViewVisibleCount : null
    const resolvedSubView = resolvePendingSubViewFallback({
      subView: pendingSubView,
      prevVisibleCount,
      unreadCount: unreadCountInBucket,
      readCount: readCountInBucket
    })
    let effectiveExitAnimation = allowExitAnimation
    if (resolvedSubView !== pendingSubView) {
      pendingSubView = resolvedSubView
      effectiveExitAnimation = false
      lastExitContext = captureExitContext()
    }

    const batchPlanAllPending = buildBatchRelayPlan(withFoldedFailures(bucketCards))
    const batchEligibleCount = bucketCards.filter(
      (c) =>
        c.bucket === 'review' &&
        c.kind !== 'item' &&
        !c.needsDecision &&
        !c.handoff &&
        isBatchRelayEligibleInterruption(c.interruption)
    ).length
    const batchBtnHtml = renderBatchRelaySubbarButton(batchPlanAllPending, batchEligibleCount, t, {
      disabled: batchRelayState.submitting
    })

    const subbar = renderPendingSubbar({
      subView: pendingSubView,
      totalCount: bucketCards.length,
      unreadCount: unreadCountInBucket,
      readCount: readCountInBucket,
      snoozedCount,
      snoozedPulse: snoozedPillPulseUntil > Date.now(),
      markableUnreadCount,
      batchActionHtml: batchBtnHtml
    })

    if (pendingSubView === 'snoozed') {
      lastPendingSubViewScopeKey = `${workspaceFilter}\0${searchQuery.trim()}\0snoozed`
      lastPendingSubViewVisibleCount = snoozedCards.length
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
      if (snoozedCards.length === 0) {
        deactivateVirtualList()
        lastListTailHtml = ''
        transitionReviewListToEmpty(
          renderPendingSubViewEmptyState('snoozed'),
          effectiveExitAnimation,
          subbar
        )
        renderBatchRelayDrawerRoot()
        renderResumeSwitcherRoot()
        return
      }
      const compact = getDensity() === 'compact'
      syncCardListDom(
        subbar,
        snoozedCards,
        (c) => renderSnoozedCard(c, currentId),
        '',
        undefined,
        {
          virtualize: true,
          estimatedItemHeight: compact ? 96 : 164,
          listKey: 'review:snoozed',
          renderFingerprint: buildCardListFingerprint('review:snoozed', subbar, snoozedCards, currentId),
          force: Boolean(opts?.forceCardId),
          allowExitAnimation: effectiveExitAnimation
        }
      )
      renderBatchRelayDrawerRoot()
      renderResumeSwitcherRoot()
      return
    }

    deactivateVirtualList()
    lastListTailHtml = ''
    lastStaticListHtml = ''

    const visibleReviewCards = filterPendingCardsBySubView(bucketCards, pendingSubView)
    lastPendingSubViewScopeKey = `${workspaceFilter}\0${searchQuery.trim()}\0${pendingSubView}`
    lastPendingSubViewVisibleCount = visibleReviewCards.length

    if (bucketCards.length === 0) {
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
      const emptyHtml = `
      <div class="empty-state">
        <div class="empty-title">${t('panel.review.empty.review.title')}</div>
        <div class="empty-desc">${t('panel.review.empty.review.desc')}</div>
      </div>`
      transitionReviewListToEmpty(emptyHtml, effectiveExitAnimation, subbar)
      renderBatchRelayDrawerRoot()
      renderResumeSwitcherRoot()
      return
    }

    if (visibleReviewCards.length === 0 && pendingSubView !== 'all') {
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
      transitionReviewListToEmpty(
        renderPendingSubViewEmptyState(pendingSubView),
        effectiveExitAnimation,
        subbar
      )
      renderBatchRelayDrawerRoot()
      renderResumeSwitcherRoot()
      return
    }

    syncReviewListDom(
      subbar,
      visibleReviewCards,
      currentId,
      opts?.forceCardId ?? null,
      effectiveExitAnimation,
      ''
    )
    if (pendingRestoreScrollTop !== null) {
      reviewListEl.scrollTop = pendingRestoreScrollTop
      pendingRestoreScrollTop = null
      syncNewAboveBannerDom()
    }
    renderBatchRelayDrawerRoot()
    renderResumeSwitcherRoot()
    return
  }
  renderBatchRelayDrawerRoot()
  renderResumeSwitcherRoot()

  if (newPendingAboveCount > 0 || (newAboveDockEl && !newAboveDockEl.hidden)) {
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
  }

  if (activeTab === 'working') {
    const summary = runningSummary ?? getRunningHierarchy()
    const subbar = renderRunningSubbar(summary, runningViewMode)
    const nowPerf = performance.now()
    const animateParentId = justExpandedWorkingParentId
    justExpandedWorkingParentId = null

    if (runningViewMode === 'grouped') {
      const groupById = new Map(summary.groups.map((g) => [g.card.id, g]))
      const topCards = summary.groups.map((g) => g.card)
      syncCardListDom(
        subbar,
        topCards,
        (card) => {
          const g = groupById.get(card.id)
          const children = g?.children ?? []
          const autoExpand = Boolean(g?.autoExpandForFilter)
          const isExpanded =
            children.length > 0 &&
            isWorkingGroupExpanded(card.id, autoExpand, collapsedWorkingParentIds, filterCollapsedWorkingParentIds)
          const activeChildHighlight = resolveActiveChildHighlight(card.id, children, currentId, {
            focusedSessionId: board?.focusedSessionId
          })
          return renderWorkingCard(card, currentId, {
            children,
            childNodes: g?.childNodes,
            runningChildCount: g?.runningChildCount,
            failedChildCount: g?.failedChildCount,
            treeHealth: g?.treeHealth,
            isExpanded,
            autoExpandForFilter: autoExpand,
            animatingDrawer: isExpanded && animateParentId === card.id,
            animatingSubtreeParentId: isExpanded && animateParentId && animateParentId !== card.id ? animateParentId : null,
            isOrphanSubtask: Boolean(g?.isOrphanSubtask),
            activeChildHighlight
          })
        },
        '',
        (el) => {
          const beamEl = el.classList.contains('is-running-beam')
            ? el
            : el.querySelector<HTMLElement>('.card.is-running-beam')
          if (beamEl && !hasWorkingBeamDelay(beamEl)) {
            syncWorkingBeamPhase(beamEl, nowPerf)
          }
        },
        { allowExitAnimation }
      )
    } else {
      const flatById = new Map(summary.flatItems.map((item) => [item.card.id, item]))
      const flatCards = summary.flatItems.map((item) => item.card)
      const activeChildByParent = buildActiveChildHighlightByParentId(summary, currentId, {
        focusedSessionId: board?.focusedSessionId
      })
      syncCardListDom(
        subbar,
        flatCards,
        (card) =>
          renderWorkingCard(card, currentId, {
            flatItem: flatById.get(card.id),
            activeChildHighlight: activeChildByParent.get(card.id) ?? null
          }),
        '',
        (el) => {
          const beamEl = el.classList.contains('is-running-beam')
            ? el
            : el.querySelector<HTMLElement>('.card.is-running-beam')
          if (beamEl && !hasWorkingBeamDelay(beamEl)) {
            syncWorkingBeamPhase(beamEl, nowPerf)
          }
        },
        { allowExitAnimation }
      )
    }
    refreshLiveWorkingDurations()
    return
  }

  const pureDoneCards = bucketCards.filter((c) => !c.isTurnSnapshot && c.archivedAt == null)
  const filteredTurnHistory = filterTurnHistoryCards(board.turnHistoryCards, searchQuery, workspaceFilter)
  const pendingBoardMutations = boardOverlay.list().map((entry) => entry.mutation)
  const doneSubbarCounts = donePagination.resolveSubbarCounts(board, {
    workspaceFilter,
    searchQuery,
    localFilteredDone: pureDoneCards,
    localFilteredTurns: filteredTurnHistory,
    localFilteredArchived: filteredArchived
  })
  const doneDisplayView = donePagination.resolveDisplayView(board, {
    subView: doneSubView,
    workspaceFilter,
    searchQuery,
    localFilteredDone: pureDoneCards,
    localFilteredTurns: filteredTurnHistory,
    localFilteredArchived: filteredArchived,
    pendingMutations: pendingBoardMutations,
    activeSearchHitsById
  })
  donePaginationSearchHitsById = doneDisplayView.searchHits
  lastDoneDisplayView = doneDisplayView

  const doneSubbar = renderDoneSubbar({
    subView: doneSubView,
    allCount: doneSubbarCounts.all,
    doneCount: doneSubbarCounts.done,
    turnHistoryCount: doneSubbarCounts.turnHistory,
    archivedCount: doneSubbarCounts.archived
  })
  const compact = getDensity() === 'compact'
  const footerHtml = renderDonePaginationFooter(doneDisplayView)

  const scheduleDoneFollowUp = (): void => {
    const trimmedQ = searchQuery.trim()
    if (doneDisplayView.needsImmediateFetch) {
      if (trimmedQ && pendingDebouncedSearchQuery === trimmedQ) return
      const key = `imm:${doneDisplayView.scopeKey}:${doneDisplayView.nextRequestOffset}:${board?.revision ?? 0}`
      if (doneAutoFetchScheduledKey === key) return
      doneAutoFetchScheduledKey = key
      queueMicrotask(() => {
        if (doneAutoFetchScheduledKey === key) doneAutoFetchScheduledKey = ''
        if (!board || activeMode !== 'review' || activeTab !== 'done') return
        if (doneSubView !== doneDisplayView.subView || searchQuery.trim() !== trimmedQ) return
        requestDonePage({
          subView: doneDisplayView.subView,
          offset: doneDisplayView.nextRequestOffset,
          replace: doneDisplayView.isFiltered
        })
      })
      return
    }
    if (doneDisplayView.needsBackgroundRevalidate) {
      const key = `rev:${doneDisplayView.scopeKey}:${board?.revision ?? 0}`
      if (doneAutoFetchScheduledKey === key) return
      doneAutoFetchScheduledKey = key
      queueMicrotask(() => {
        if (doneAutoFetchScheduledKey === key) doneAutoFetchScheduledKey = ''
        if (!board || activeMode !== 'review' || activeTab !== 'done') return
        if (doneSubView !== doneDisplayView.subView || searchQuery.trim() !== trimmedQ) return
        requestDonePage({
          subView: doneDisplayView.subView,
          offset: 0,
          limit: Math.min(DONE_PAGE_MAX_LIMIT, Math.max(DONE_PAGE_DEFAULT_LIMIT, doneDisplayView.items.length)),
          replace: true
        })
      })
      return
    }
    if (doneDisplayView.hasMore && !doneDisplayView.loading && !doneDisplayView.error) {
      queueMicrotask(() => {
        maybeAutoLoadMoreDone()
      })
    }
  }

  if (doneDisplayView.items.length === 0) {
    deactivateVirtualList()
    lastListTailHtml = ''
    if (doneDisplayView.loading || doneDisplayView.needsImmediateFetch) {
      syncReviewSubbarDom(doneSubbar)
      const loadingHtml = renderDonePaginationFooter({ ...doneDisplayView, loading: true })
      if (lastStaticListHtml !== loadingHtml) {
        lastStaticListHtml = loadingHtml
        reviewListEl.innerHTML = loadingHtml
      }
      if (pendingRestoreScrollTop !== null) {
        reviewListEl.scrollTop = pendingRestoreScrollTop
        pendingRestoreScrollTop = null
      }
      scheduleDoneFollowUp()
      return
    }
    if (doneDisplayView.error) {
      syncReviewSubbarDom(doneSubbar)
      if (lastStaticListHtml !== footerHtml) {
        lastStaticListHtml = footerHtml
        reviewListEl.innerHTML = footerHtml
      }
      return
    }
    let emptyBodyHtml: string
    if (doneSubView === 'turn_history') {
      emptyBodyHtml = renderTurnHistoryEmptyState()
    } else if (doneSubView === 'archived') {
      emptyBodyHtml = renderArchivedCardsList([], currentId)
    } else if (doneSubView === 'all') {
      const desc =
        doneSubbarCounts.archived > 0
          ? t('panel.review.empty.doneAllWithArchivedDesc', { count: doneSubbarCounts.archived })
          : t('panel.review.empty.done.desc')
      emptyBodyHtml = `<div class="empty-state">
          <div class="empty-title">${esc(t('panel.review.empty.done.title'))}</div>
          <div class="empty-desc">${esc(desc)}</div>
        </div>`
    } else {
      const desc =
        doneSubbarCounts.turnHistory > 0 && doneSubbarCounts.archived > 0
          ? t('panel.review.empty.doneWithExtraDesc', {
              turns: doneSubbarCounts.turnHistory,
              archived: doneSubbarCounts.archived
            })
          : doneSubbarCounts.turnHistory > 0
            ? t('panel.review.empty.doneWithTurnHistoryDesc', { count: doneSubbarCounts.turnHistory })
            : doneSubbarCounts.archived > 0
              ? t('panel.review.empty.doneWithArchivedDesc', { count: doneSubbarCounts.archived })
              : t('panel.review.empty.done.desc')
      emptyBodyHtml = `<div class="empty-state">
          <div class="empty-title">${esc(t('panel.review.empty.done.title'))}</div>
          <div class="empty-desc">${esc(desc)}</div>
        </div>`
    }
    transitionReviewListToEmpty(emptyBodyHtml, allowExitAnimation, doneSubbar)
    return
  }

  const listKey = `done:${doneSubView}`
  const estimatedItemHeight =
    doneSubView === 'archived' ? 96 : compact ? 96 : doneSubView === 'done' ? 168 : 164
  const gap = doneSubView === 'archived' ? 6 : undefined

  syncCardListDom<DonePageItem>(
    doneSubbar,
    doneDisplayView.items,
    (item) => {
      if (item.kind === 'done') return renderDoneCard(item.card, currentId)
      if (item.kind === 'archived') return renderArchivedCardItem(item.card, currentId)
      return renderTurnHistoryCard(item.turnCard, {
        compact,
        searchQuery,
        isCurrent: activeTurnHistoryId === item.turnCard.id
      })
    },
    footerHtml,
    undefined,
    {
      virtualize: true,
      estimatedItemHeight,
      ...(gap !== undefined ? { gap } : {}),
      listKey,
      renderFingerprint: buildDoneUnifiedListFingerprint(
        listKey,
        doneSubbar,
        doneDisplayView.items,
        currentId,
        footerHtml
      ),
      force: Boolean(opts?.forceCardId),
      allowExitAnimation,
      resolveSessionKey: (item) =>
        item.kind === 'turn_history' ? '' : resolveCardSessionKey(item.card)
    }
  )
  scheduleDoneFollowUp()
}

// --- Worklog Mini View ---
function getWorklogEntriesForRange(wl: WorklogSnapshot): WorklogEntry[] {
  const now = Date.now()
  const today = formatLocalDayString(now)
  const yest = formatLocalDayString(now - 24 * 60 * 60 * 1000)
  if (worklogRange === 'today') return wl.entries.filter((e) => e.date === today)
  if (worklogRange === 'yesterday') return wl.entries.filter((e) => e.date === yest)
  const allowed = new Set(wl.days.slice(0, 7).map((d) => d.date))
  return wl.entries.filter((e) => allowed.has(e.date))
}

function renderWorklogView(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-wl-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.wlRange === worklogRange)
  })

  if (!worklog) {
    worklogListEl.innerHTML = renderWorklogListSkeleton(3)
    return
  }

  const entries = getWorklogEntriesForRange(worklog)
  if (entries.length === 0) {
    worklogListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${esc(t('panel.worklog.emptyTitle'))}</div>
        <div class="empty-desc">${esc(t('panel.worklog.emptyDesc'))}</div>
        <button class="btn btn-xs" type="button" data-action="open-hub-worklog" style="margin-top: 6px;">${esc(t('panel.worklog.viewHistoryHub'))}</button>
      </div>`
    return
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of entries) {
    const list = byDate.get(e.date) || []
    list.push(e)
    byDate.set(e.date, list)
  }

  const sectionsHtml = [...byDate.entries()]
    .map(([date, list]) => {
      const itemsHtml = list
        .map((e) => {
          const color = projectColorVar(e.project)
          const kindBadge =
            e.kind === 'decision'
              ? `<span class="badge badge-danger">${esc(t('panel.worklog.kindDecision'))}</span>`
              : e.kind === 'todo'
                ? `<span class="badge badge-success">${esc(t('panel.worklog.kindTodo'))}</span>`
                : `<span class="badge badge-neutral">${esc(agentLabel(e.agent))}</span>`
          const commitsHtml = (e.commits || [])
            .slice(0, 2)
            .map((c) => `<div class="commit-chip">${esc(c.sha)} ${esc(c.subject)}</div>`)
            .join('')
          const children = e.children || []
          const subExpanded = expandedWlChildrenIds.has(e.id)
          const subAgents = [...new Set(children.map((c) => agentLabel(c.agent)))].slice(0, 2).join(' / ')
          const subBlockHtml =
            children.length > 0
              ? `
                <div class="wl-sub-block">
                  <button class="wl-sub-toggle" type="button" data-action="wl-toggle-children" data-id="${esc(e.id)}">
                    <span>${esc(t('panel.worklog.subtasksSummary', { count: children.length, agents: subAgents ? ` · ${subAgents}` : '' }))}</span>
                    <span>${esc(subExpanded ? t('panel.worklog.collapse') : t('panel.worklog.expand'))}</span>
                  </button>
                  ${
                    subExpanded
                      ? `<div class="wl-sub-list">
                          ${children
                            .map((ch, idx) => {
                              const glyph = idx === children.length - 1 ? '└' : '├'
                              const chOpenId = (ch.id || '').trim()
                              const itemClass = chOpenId ? 'wl-sub-item is-clickable' : 'wl-sub-item'
                              const itemOpenAttrs = chOpenId
                                ? ` data-wl-sub-open="${esc(chOpenId)}" role="button" tabindex="0"`
                                : ''
                              return `
                                <div class="${itemClass}"${itemOpenAttrs}>
                                  <span class="wl-sub-glyph">${glyph}</span>
                                  <div class="wl-sub-body">
                                    <div class="wl-sub-head">
                                      <span>${esc(formatClock(ch.at))} · ${esc(agentLabel(ch.agent))}${ch.branch && ch.branch !== 'HEAD' ? ` · ${esc(ch.branch)}` : ''}</span>
                                      ${chOpenId ? `<button class="btn btn-xs btn-ghost" style="height:18px;padding:0 4px;" type="button" data-action="wl-open" data-id="${esc(chOpenId)}">${esc(t('common.open'))}</button>` : ''}
                                    </div>
                                    <div class="wl-sub-title" data-full-title="${esc(ch.title)}" aria-label="${esc(ch.title)}">${esc(ch.title)}</div>
                                  </div>
                                </div>`
                            })
                            .join('')}
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          return `
            <div class="wl-row">
              <div class="wl-rail">
                <span class="wl-time">${esc(formatClock(e.at))}</span>
                <span class="wl-node" style="background:${color}"></span>
              </div>
              <div class="wl-card-wrap">
                <article class="worklog-item">
                  <div class="card-head">
                    <span class="proj-pill">${esc(formatWorklogOrigin(e))}</span>
                    ${kindBadge}
                  </div>
                  <div class="card-title wrap">${esc(localizeSentinelText(stripLegacyTitlePrefix(e.title) || e.title))}</div>
                  ${e.summary ? `<div class="preview-text clamp">${esc(e.summary)}</div>` : ''}
                  ${commitsHtml}
                  ${subBlockHtml}
                  <div class="btn-row" style="justify-content: flex-end;">
                    <button class="btn btn-xs btn-ghost" type="button" data-action="wl-open" data-id="${esc(e.id)}">${esc(t('panel.worklog.openSession'))}</button>
                  </div>
                </article>
              </div>
            </div>`
        })
        .join('')
      return `
        <section class="wl-day-group">
          <div class="wl-day-sticky">
            <span>${esc(formatDayHeading(date))}</span>
            <span class="wl-day-sticky-count">${esc(t('panel.worklog.countItems', { count: list.length }))}</span>
          </div>
          <div class="wl-group">${itemsHtml}</div>
        </section>`
    })
    .join('')

  worklogListEl.innerHTML = sectionsHtml
}

// --- Todo Mini View ---
function renderTodoCardMini(item: TodoItem, snap: TodoSnapshot): string {
  const isDone = item.status === 'done'
  const showDispatch = openDispatchTodoId === item.id
  const busy = busyIds.has(item.id)
  const wsList = snap.workspaces || []
  const agentList = snap.agents.length > 0 ? snap.agents : ['antigravity', 'codex', 'claude']
  const savedSel = dispatchSelections.get(item.id) || {
    workspaceId: item.workspaceId || wsList[0]?.id || '',
    agent: item.linkedAgent || agentList[0] || 'antigravity'
  }

  const dispatchErr = todoDispatchErrors.get(item.id) || ''
  const dispatchErrId = buildFieldErrorId('todo-ws', item.id)
  const dispatchInvalidAttrs = dispatchErr
    ? ` aria-invalid="true" aria-describedby="${esc(dispatchErrId)}"`
    : ''

  const dispatchHtml = showDispatch
    ? `
      <div class="dispatch-inline">
        <select class="select-input${dispatchErr ? ' is-field-invalid' : ''}" style="width:100%;flex:none;" data-dispatch-ws="${esc(item.id)}"${dispatchInvalidAttrs}>
          ${
            wsList.length === 0
              ? `<option value="">${esc(t('panel.todo.noWorkspaces'))}</option>`
              : wsList
                  .map(
                    (w) =>
                      `<option value="${esc(w.id)}"${w.id === savedSel.workspaceId ? ' selected' : ''}>${esc(w.project)} / ${esc(w.name)}</option>`
                  )
                  .join('')
          }
        </select>
        ${renderInlineFieldError(dispatchErrId, dispatchErr)}
        <div class="btn-row">
          <select class="select-input" style="flex:1;" data-dispatch-agent="${esc(item.id)}">
            ${agentList
              .map(
                (a) =>
                  `<option value="${esc(a)}"${a === savedSel.agent ? ' selected' : ''}>${esc(agentLabel(a))}</option>`
              )
              .join('')}
          </select>
          <button class="btn btn-xs btn-solid-accent todo-dispatch-btn" type="button" data-action="todo-dispatch-run" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${esc(busy ? t('panel.todo.dispatching') : t('panel.todo.dispatchNow'))}
          </button>
        </div>
      </div>`
    : ''

  const isHigh = item.priority === 'high'
  const prioBadge = isHigh
    ? `<button class="badge badge-danger" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="medium" title="${esc(t('panel.todo.prioHighClearTitle'))}"><i class="dot"></i>${esc(todoPriorityLabel('high'))}</button>`
    : item.priority === 'low'
      ? `<button class="badge badge-neutral" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="${esc(t('panel.todo.prioHighSetTitle'))}">${esc(todoPriorityLabel('low'))}</button>`
      : `<button class="icon-btn" style="width:20px;height:20px;" type="button" data-action="todo-cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="${esc(t('panel.todo.prioHighSetTitle'))}" aria-label="${esc(t('panel.todo.prioHighSetTitle'))}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 2.4 1.7 3.4 3.8.5-2.75 2.7.65 3.8L8 11l-3.4 1.8.65-3.8L2.5 6.3l3.8-.5z" /></svg></button>`

  const locLabel = [item.project, item.workspaceName].filter(Boolean).join(' / ')
  const createdLabel = formatTodoDate(item.createdAt)
  const createdFull = item.createdAt ? `${formatLocalDayString(item.createdAt)} ${formatClock(item.createdAt)}` : ''

  return `
    <article class="todo-card status-${item.status}" data-todo-id="${esc(item.id)}">
      <div class="card-head">
        <div class="card-title wrap">${esc(item.title)}</div>
        <div class="card-tags">
          <span class="badge ${item.status === 'doing' ? 'badge-accent' : item.status === 'done' ? 'badge-success' : 'badge-neutral'}">${esc(todoStatusLabel(item.status))}</span>
          ${prioBadge}
        </div>
      </div>
      <div class="card-meta">
        <span class="card-meta-left">${esc(locLabel || t('panel.todo.unbindWorkspace'))}${item.linkedAgent ? ` · ${esc(agentLabel(item.linkedAgent))}` : ''}</span>
        ${createdLabel ? `<span class="card-time" title="${esc(t('panel.todo.addedAt', { time: createdFull }))}">${esc(createdLabel)}</span>` : ''}
      </div>
      ${dispatchHtml}
      <div class="btn-row">
        <div class="btn-grid cols-2">
          <button class="btn btn-xs" type="button" data-action="todo-toggle-done" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${esc(isDone ? t('panel.todo.reopen') : t('panel.todo.markDone'))}
          </button>
          <button class="btn btn-xs" type="button" data-action="todo-dispatch-toggle" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${esc(showDispatch ? t('panel.todo.dispatchToggleOpen') : t('panel.todo.dispatchToggleClosed'))}
          </button>
        </div>
        <button class="icon-btn" type="button" data-action="todo-delete" data-id="${esc(item.id)}" title="${esc(t('panel.todo.deleteAria'))}" aria-label="${esc(t('panel.todo.deleteAria'))}">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" /></svg>
        </button>
      </div>
    </article>`
}

function renderTodoView(): void {
  if (!todos) {
    syncTodoSubbarDom('')
    todoListEl.innerHTML = renderTodoListSkeleton(3)
    return
  }

  const activeItems = todos.items.filter((tItem) => tItem.status !== 'done')
  const doneItems = todos.items.filter((tItem) => tItem.status === 'done').slice(0, 12)
  if (todos.items.length === 0) {
    syncTodoSubbarDom('')
    todoListEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${esc(t('panel.todo.emptyTitle'))}</div>
        <div class="empty-desc">${esc(t('panel.todo.emptyDesc'))}</div>
      </div>`
    return
  }

  const subbar = `
    <div class="subbar">
      <span>${esc(t('panel.todo.subbarStats', { active: activeItems.length, done: todos.items.length - activeItems.length }))}</span>
      <button class="btn btn-xs btn-ghost" type="button" data-action="open-hub-todos">${esc(t('panel.todo.kanbanBtn'))}</button>
    </div>`

  syncTodoSubbarDom(subbar)
  todoListEl.innerHTML =
    activeItems.map((it) => renderTodoCardMini(it, todos!)).join('') +
    (doneItems.length > 0
      ? `<div class="subbar" style="margin-top:4px;"><span>${esc(t('panel.todo.recentDone'))}</span></div>` +
        doneItems.map((it) => renderTodoCardMini(it, todos!)).join('')
      : '')
}

function renderActiveMode(): void {
  syncHeaderControls()
  if (activeMode === 'review') renderReviewView()
  else if (activeMode === 'worklog') renderWorklogView()
  else renderTodoView()
}

// --- RPC Operations ---
async function openHub(preferredView: 'worklog' | 'summary' | 'todos', summaryRange?: string): Promise<void> {
  await submitGuard.run('hub:open', async () => {
    try {
      await orca.storage.set(HUB_VIEW_PREF_KEY, preferredView)
      if (summaryRange) {
        await orca.storage.set('hub-preferred-summary-range-v1', summaryRange)
      }
    } catch {
      // Non-fatal.
    }
    const res = await orca.plugin.request('hub.open', { view: preferredView })
    if (!res.ok) {
      pushToast(res.message || t('toast.openHubFailed'), { tone: 'danger' })
    }
  })
}

function clearOptimisticFocus(): void {
  optimisticFocus = null
  if (optimisticFocusTimer !== null) {
    window.clearTimeout(optimisticFocusTimer)
    optimisticFocusTimer = null
  }
}

function setOptimisticFocus(openId: string): void {
  let targetId = openId
  if (openId.startsWith('turn:')) {
    const turnCard = findBoardTurnHistoryById(openId)
    if (turnCard?.turn.sessionId) {
      targetId = turnCard.turn.sessionId
    } else {
      const snapCard = findBoardCardById(openId)
      if (!snapCard?.sourceSessionId) return
      targetId = snapCard.sourceSessionId
    }
  }
  const next = createOptimisticFocus(targetId, Date.now(), OPTIMISTIC_FOCUS_WINDOW_MS)
  if (!next) return
  optimisticFocus = next
  if (optimisticFocusTimer !== null) {
    window.clearTimeout(optimisticFocusTimer)
  }
  const expectedExpiresAt = next.expiresAt
  optimisticFocusTimer = window.setTimeout(() => {
    optimisticFocusTimer = null
    if (optimisticFocus && optimisticFocus.expiresAt === expectedExpiresAt) {
      optimisticFocus = null
      if (activeMode === 'review') renderReviewView()
    }
  }, OPTIMISTIC_FOCUS_WINDOW_MS + 20)
}

function syncOptimisticFocusFromSnapshot(next: BoardSnapshot): void {
  const reconciled = reconcileOptimisticFocus(optimisticFocus, next, Date.now())
  if (!reconciled) {
    clearOptimisticFocus()
  } else {
    optimisticFocus = reconciled
  }
}

async function openCardFromPanel(
  openId: string,
  requestFn: () => Promise<{
    ok: boolean
    message?: string
    openWarning?: string
    snapshot?: BoardSnapshot
    locateFallback?: TurnLocateFallback
    locateSuccess?: TurnLocateSuccess
  }>
): Promise<void> {
  const seq = ++openCardRequestSeq
  const isTurnOpen = openId.startsWith('turn:')
  const targetCard = !isTurnOpen ? board?.cards.find((c) => c.id === openId && c.bucket === 'review') : undefined
  const shouldOptimisticMarkRead = Boolean(
    targetCard &&
      targetCard.cardType !== 'decision' &&
      targetCard.kind !== 'item' &&
      !targetCard.needsDecision &&
      !isCardReadPending(targetCard)
  )
  // Dispatch worker RPC immediately so session switch & transcript prefetch run in parallel with optimistic DOM paint.
  const requestPromise = requestFn()
  ackReviewCardInteraction(openId)
  setOptimisticFocus(openId)
  const optimisticReadOpId = shouldOptimisticMarkRead
    ? boardOverlay.add({ type: 'mark_read', cardId: openId, at: Date.now() })
    : null
  if (optimisticReadOpId) {
    reprojectBoard()
  }
  if (isTurnOpen) {
    activeTurnHistoryId = openId
    const turnCard = findBoardTurnHistoryById(openId)
    if (turnCard) {
      const source =
        turnCard.turn.botName || localizeSentinelText(turnCard.turn.workspace) || turnCard.turn.workspace
      const hm = formatTurnClockHm(turnCard.turn.completedAt)
      const locatingText = hm
        ? t('turnLocate.locating', { source, hm })
        : t('turnLocate.locatingGeneric', { source })
      pushToast(locatingText, { tone: 'neutral', ttlMs: 8000, replaceId: 'turn-locate-status' })
    }
  } else {
    activeTurnHistoryId = null
    dismissToast('turn-locate-status')
  }
  renderReviewView()
  try {
    const res = await requestPromise
    if (optimisticReadOpId) {
      boardOverlay.remove(optimisticReadOpId)
    }
    if (seq !== openCardRequestSeq) {
      if (optimisticReadOpId) {
        reprojectBoard()
        renderReviewView()
      }
      return
    }
    if (res.snapshot) {
      setBaseBoard(res.snapshot)
      syncOptimisticFocusFromSnapshot(res.snapshot)
    } else if (optimisticReadOpId) {
      reprojectBoard()
    }
    if (!res.ok) {
      clearOptimisticFocus()
      dismissToast('turn-locate-status')
      const toast = resolveCardOpenToast(res)
      if (toast) {
        pushToast(toast.text, { tone: toast.tone, replaceId: toast.replaceId, ttlMs: 3600 })
      }
    } else if (res.locateFallback) {
      dismissToast('turn-locate-status')
      const fb = res.locateFallback
      const copyText = fb.copyText?.trim() || ''
      pushToast(fb.message, {
        tone: 'warning',
        ttlMs: 12000,
        replaceId: 'turn-locate-fallback',
        ...(copyText
          ? {
              actionLabel: t('toast.copyKeyword'),
              onAction: () => {
                void copyTextToClipboard(copyText).then((copied) => {
                  pushToast(copied ? t('toast.copiedKeyword') : t('toast.copyKeywordFailed'), {
                    tone: copied ? 'success' : 'warning',
                    ttlMs: 2200,
                    replaceId: 'turn-locate-copy'
                  })
                })
              }
            }
          : {})
      })
    } else if (res.locateSuccess) {
      const ls = res.locateSuccess
      const hm = formatTurnClockHm(ls.completedAt)
      const source = localizeSentinelText(ls.sourceLabel) || ls.sourceLabel
      const locatedText = hm
        ? t('turnLocate.located', { source, hm })
        : t('turnLocate.locatedGeneric', { source })
      pushToast(locatedText, { tone: 'success', ttlMs: 2800, replaceId: 'turn-locate-status' })
    } else {
      dismissToast('turn-locate-status')
      const toast = resolveCardOpenToast(res)
      if (toast) {
        pushToast(toast.text, { tone: toast.tone, replaceId: toast.replaceId, ttlMs: 4200 })
      }
    }
    renderReviewView()
  } catch (err) {
    if (optimisticReadOpId) {
      boardOverlay.remove(optimisticReadOpId)
      reprojectBoard()
    }
    if (seq !== openCardRequestSeq) return
    clearOptimisticFocus()
    dismissToast('turn-locate-status')
    const toast = resolveCardOpenToast({ ok: false, message: (err as Error).message || t('toast.openChatFailed') })
    if (toast) {
      pushToast(toast.text, { tone: toast.tone, replaceId: toast.replaceId, ttlMs: 3600 })
    }
    renderReviewView()
  }
}

async function runCardAction(
  cardId: string,
  fn: () => Promise<{
    ok: boolean
    message?: string
    snapshot?: BoardSnapshot
    locateFallback?: TurnLocateFallback
    deliveredMode?: 'origin' | 'chat' | 'relay'
    targetSessionId?: string
    targetTitle?: string
  }>,
  successToast?: string,
  _options?: { consumeReviewAction?: boolean }
): Promise<void> {
  await submitGuard.run(`card-action:${cardId}`, async () => {
    if (busyIds.has(cardId)) return
    busyIds.add(cardId)
    renderReviewView({ forceCardId: cardId })
    try {
      const res = await fn()
      if (res.snapshot) setBaseBoard(res.snapshot)
      if (!res.ok) {
        pushToast(res.message || t('common.operationFailed'), { tone: 'danger' })
      } else if (res.locateFallback) {
        const fb = res.locateFallback
        const copyText = fb.copyText?.trim() || ''
        pushToast(fb.message, {
          tone: 'warning',
          ttlMs: 12000,
          replaceId: 'turn-locate-fallback',
          ...(copyText
            ? {
                actionLabel: t('toast.copyKeyword'),
                onAction: () => {
                  void copyTextToClipboard(copyText).then((copied) => {
                    pushToast(copied ? t('toast.copiedKeyword') : t('toast.copyKeywordFailed'), {
                      tone: copied ? 'success' : 'warning',
                      ttlMs: 2200,
                      replaceId: 'turn-locate-copy'
                    })
                  })
                }
              }
            : {})
        })
      } else if (successToast || res.message) {
        const isRerouteToast = res.deliveredMode === 'chat' || res.deliveredMode === 'relay'
        const targetId = isRerouteToast ? res.targetSessionId?.trim() || '' : ''
        pushToast(successToast || res.message || t('common.done'), {
          tone: 'success',
          ...(isRerouteToast ? { ttlMs: 7000, replaceId: `ny-delivered:${cardId}` } : {}),
          ...(targetId
            ? {
                actionLabel: t('card.needsYouRoute.openTargetChat'),
                onAction: () => {
                  if (isCurrentCardOpenBlocked(targetId, board, optimisticFocus)) return
                  void openCardFromPanel(targetId, () => orca.plugin.request('card.open', { id: targetId }))
                }
              }
            : {})
        })
      }
    } catch (err) {
      pushToast((err as Error).message || t('common.requestFailed'), { tone: 'danger' })
    } finally {
      busyIds.delete(cardId)
      renderReviewView({ forceCardId: cardId })
    }
  })
}

/**
 * 0ms Optimistic UI runner for lightweight reversible board state transitions
 * (complete / reopen / snooze / unsnooze / archive / unarchive).
 * Immediately projects the local snapshot without blocking neighboring clicks,
 * stays quiet on normal success (no redundant bottom toast), and surgically rolls back + alerts on RPC failure.
 */
const workingDoneConfirmTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearWorkingDoneConfirm(cardId: string): void {
  const timer = workingDoneConfirmTimers.get(cardId)
  if (timer) {
    clearTimeout(timer)
    workingDoneConfirmTimers.delete(cardId)
  }
}

function armWorkingDoneConfirm(cardId: string): void {
  clearWorkingDoneConfirm(cardId)
  const timer = setTimeout(() => {
    workingDoneConfirmTimers.delete(cardId)
    renderReviewView({ forceCardId: cardId })
  }, WORKING_DONE_CONFIRM_MS)
  workingDoneConfirmTimers.set(cardId, timer)
  renderReviewView({ forceCardId: cardId })
}

async function runOptimisticBoardAction(
  cardId: string,
  mutation: OptimisticBoardMutation,
  fn: () => Promise<{ ok: boolean; message?: string; snapshot?: BoardSnapshot }>,
  fallbackError = t('common.operationFailed')
): Promise<void> {
  await submitGuard.run(`card-opt:${mutation.type}:${cardId}`, async () => {
    if (mutation.type === 'mark_unread' || mutation.type === 'unsnooze' || mutation.type === 'reopen') {
      workingToUnreadTracker.acknowledgeUnreadIds([cardId])
    }
    const opId = boardOverlay.add(mutation)
    reprojectBoard()
    renderReviewView()
    try {
      const res = await fn()
      boardOverlay.remove(opId)
      if (
        res.ok &&
        (mutation.type === 'reopen' ||
          mutation.type === 'archive' ||
          mutation.type === 'unarchive' ||
          mutation.type === 'complete' ||
          mutation.type === 'complete_working')
      ) {
        donePagination.applyLocalMutationEffect(
          mutation.type === 'complete_working' ? 'complete' : mutation.type,
          cardId
        )
      }
      if (res.snapshot) {
        setBaseBoard(res.snapshot)
      } else {
        reprojectBoard()
      }
      if (!res.ok) {
        pushToast(res.message || fallbackError, { tone: 'danger' })
      } else if (mutation.type === 'complete_working') {
        pushToast(res.message || t('worker.ok.completedWorking'))
      }
      renderReviewView()
    } catch (err) {
      boardOverlay.remove(opId)
      reprojectBoard()
      renderReviewView()
      pushToast((err as Error).message || t('common.requestFailed'), { tone: 'danger' })
    }
  })
}

async function runOptimisticTodoAction(
  id: string,
  mutation: OptimisticTodoMutation,
  fn: () => Promise<{ ok: boolean; message?: string; snapshot?: TodoSnapshot }>,
  fallbackError = t('common.operationFailed')
): Promise<void> {
  await submitGuard.run(`todo-opt:${mutation.type}:${id}`, async () => {
    const opId = todoOverlay.add(mutation)
    reprojectTodos()
    renderTodoView()
    try {
      const res = await fn()
      todoOverlay.remove(opId)
      if (res.snapshot) {
        setBaseTodos(res.snapshot)
      } else {
        reprojectTodos()
      }
      if (!res.ok) {
        pushToast(res.message || fallbackError, { tone: 'danger' })
      }
      renderTodoView()
    } catch (err) {
      todoOverlay.remove(opId)
      reprojectTodos()
      renderTodoView()
      pushToast((err as Error).message || t('common.requestFailed'), { tone: 'danger' })
    }
  })
}

async function handleResumeCard(cardId: string): Promise<void> {
  await submitGuard.run(`resume:${cardId}`, async () => {
    if (busyIds.has(cardId) || resumingIds.has(cardId)) return
    const card = findBoardCardById(cardId)
    if (card?.handoff) {
      pushToast(t('worker.resume.alreadyHandedOff', { summary: card.handoff.toAgentLabel || 'Relay' }), {
        tone: 'neutral'
      })
      return
    }
    const memberIds = (card?.incidentMembers ?? []).map((m) => m.sessionId)
    const lockIds = [cardId, ...memberIds]
    for (const id of lockIds) {
      busyIds.add(id)
      resumingIds.add(id)
    }
    const opId = boardOverlay.add({ type: 'resume', cardId, memberIds, at: Date.now() })
    reprojectBoard()
    renderReviewView()
    try {
      const res = await orca.plugin.request('card.resume', { id: cardId })
      boardOverlay.remove(opId)
      if (res.snapshot) setBaseBoard(res.snapshot)
      else reprojectBoard()
      if (!res.ok) {
        pushToast(res.message || t('toast.resumeFailed'), { tone: 'danger' })
      } else {
        if (openReplyCardId === cardId) openReplyCardId = null
        pushToast(res.message || t('toast.resumeSent'), { tone: 'success' })
      }
    } catch (err) {
      boardOverlay.remove(opId)
      reprojectBoard()
      pushToast((err as Error).message || t('common.requestFailed'), { tone: 'danger' })
    } finally {
      for (const id of lockIds) {
        busyIds.delete(id)
        resumingIds.delete(id)
      }
      renderReviewView()
    }
  })
}

const SWITCHER_SLIDER_PAD_PX = 12

/** Mirrors the slider's draft effort into the DOM without re-rendering (keeps pointer capture while dragging). */
function paintSwitcherEffort(sliderEl: HTMLElement, st: SwitcherState): void {
  const model = selectedSwitcherModel(st)
  const idx = selectedEffortIndex(st)
  if (!model || idx < 0) return
  sliderEl.style.setProperty('--rs-i', String(idx))
  sliderEl.setAttribute('aria-valuenow', String(idx))
  sliderEl.setAttribute('aria-valuetext', model.efforts[idx].label)
  sliderEl.querySelectorAll<HTMLElement>('.rs-pip').forEach((pip, k) => pip.classList.toggle('is-on', k <= idx))
  const label = sliderEl.closest('.rs-bar')?.querySelector<HTMLElement>('[data-rs-effort-label]')
  if (label) label.textContent = model.efforts[idx].label
}

function applySwitcherSliderPointer(sliderEl: HTMLElement, clientX: number): void {
  if (!switcher || switcher.cardId !== sliderEl.dataset.rsSlider || switcher.phase !== 'ready') return
  const model = selectedSwitcherModel(switcher)
  if (!model || model.efforts.length === 0) return
  const rect = sliderEl.getBoundingClientRect()
  const ratio = (clientX - rect.left - SWITCHER_SLIDER_PAD_PX) / Math.max(1, rect.width - 2 * SWITCHER_SLIDER_PAD_PX)
  switcher = stepEffort(switcher, effortIndexFromRatio(ratio, model.efforts.length), true)
  paintSwitcherEffort(sliderEl, switcher)
}

function updateCachedResumeCatalog(
  agents: ResumeAgentOption[],
  prefs?: ResumeSwitchPrefs | null
): void {
  if (!Array.isArray(agents) || agents.length === 0) return
  const effectivePrefs: ResumeSwitchPrefs = prefs ?? cachedResumeCatalog?.prefs ?? { byAgent: {} }
  cachedResumeCatalog = {
    agents: agents.map((a) => ({ ...a, isCurrent: false })),
    prefs: effectivePrefs,
    fetchedAt: Date.now()
  }
}

function buildSwitcherCardMeta(cardId: string): SwitcherCardMeta {
  const card = findBoardCardById(cardId)
  if (!card) return { title: t('resume.modalTitle') }
  const title = resolvePanelDisplayTitle(card) || card.workspace || t('resume.modalTitle')
  const workspace = cardSourceLabel(card)
  const intr = card.interruption
  const interruptionLabelText = intr ? interruptionLabel(intr.kind) || intr.label : undefined
  return {
    title,
    ...(workspace ? { workspace } : {}),
    ...(interruptionLabelText ? { interruptionLabel: interruptionLabelText } : {})
  }
}

function renderResumeSwitcherRoot(): void {
  if (!resumeSwitcherRootEl) return
  if (!switcher) {
    pendingSwitcherAutoFocus = false
    if (resumeSwitcherRootEl.innerHTML !== '') resumeSwitcherRootEl.innerHTML = ''
    return
  }
  const activeEl = document.activeElement as HTMLElement | null
  const wasSearchFocused = Boolean(
    activeEl &&
      activeEl.tagName === 'INPUT' &&
      (activeEl as HTMLInputElement).dataset.rsSearch === switcher.cardId &&
      resumeSwitcherRootEl.contains(activeEl)
  )
  const selStart = wasSearchFocused ? (activeEl as HTMLInputElement).selectionStart : null
  const selEnd = wasSearchFocused ? (activeEl as HTMLInputElement).selectionEnd : null

  const meta = buildSwitcherCardMeta(switcher.cardId)
  resumeSwitcherRootEl.innerHTML = renderSwitcherModal(switcher, meta, Date.now(), getLocale())

  const searchInput = resumeSwitcherRootEl.querySelector<HTMLInputElement>('[data-rs-search]')
  if (!searchInput || searchInput.disabled) return
  if (pendingSwitcherAutoFocus && switcher.phase === 'ready' && switcher.options?.ok) {
    pendingSwitcherAutoFocus = false
    searchInput.focus({ preventScroll: true })
    return
  }
  if (wasSearchFocused) {
    searchInput.focus({ preventScroll: true })
    if (selStart !== null && selEnd !== null) {
      try {
        searchInput.setSelectionRange(selStart, selEnd)
      } catch {
        // Ignore non-selectable input states.
      }
    }
  }
}

function applyPushedResumeCatalog(agents: ResumeAgentOption[]): void {
  if (!Array.isArray(agents) || agents.length === 0) return
  updateCachedResumeCatalog(agents)
  const prefs = cachedResumeCatalog?.prefs ?? { byAgent: {} }

  if (switcher && switcher.options?.ok) {
    const prev = switcher.options
    const anchored = agents.map((a) => ({ ...a, isCurrent: Boolean(prev.currentAgent && a.id === prev.currentAgent) }))
    const recommendedAgent = pickRecommendedAgent({
      currentAgent: prev.currentAgent,
      interruptionKind: prev.interruptionKind,
      agents: anchored,
      prefs
    })
    switcher = mergeSwitcherRefreshedOptions(
      switcher,
      {
        ...prev,
        agents: anchored,
        recommendedAgent,
        prefs,
        stale: false
      },
      getLocale()
    )
    renderResumeSwitcherRoot()
  }

  if (batchRelayState.open && !batchRelayState.submitting && !batchRelayState.result && batchRelayState.options?.ok) {
    const prev = batchRelayState.options
    const recommendedAgent = pickRecommendedAgent({
      currentAgent: '',
      interruptionKind: 'quota',
      agents,
      prefs
    })
    batchRelayState = mergeBatchRelayOptions(
      batchRelayState,
      {
        ...prev,
        agents,
        recommendedAgent,
        prefs,
        stale: false
      },
      t
    )
    renderBatchRelayDrawerRoot()
  }

  for (const [cardId, draft] of needsYouRouteDrafts.entries()) {
    if (draft.mode !== 'relay' || !draft.options?.ok) continue
    const nextDraft = applyNeedsYouRelayOptions(
      draft,
      {
        ok: true,
        agents,
        recommendedAgent: pickRecommendedAgent({
          currentAgent: '',
          interruptionKind: 'quota',
          agents,
          prefs
        }),
        prefs
      },
      t
    )
    needsYouRouteDrafts.set(cardId, nextDraft)
    renderReviewView({ forceCardId: cardId })
  }
}

function closeSwitcher(): void {
  if (!switcher) return
  const id = switcher.cardId
  latestRequests.invalidate(`switcher:${id}`)
  pendingSwitcherAutoFocus = false
  switcher = null
  renderResumeSwitcherRoot()
  renderReviewView({ forceCardId: id })
}

async function toggleSwitcher(cardId: string): Promise<void> {
  if (switcher?.cardId === cardId) {
    if (switcher.phase === 'submitting') return
    closeSwitcher()
    return
  }
  if (busyIds.has(cardId) || resumingIds.has(cardId)) return
  const existingCard = findBoardCardById(cardId)
  if (existingCard?.handoff) {
    pushToast(t('worker.resume.alreadyHandedOff', { summary: existingCard.handoff.toAgentLabel || 'Relay' }), {
      tone: 'neutral'
    })
    return
  }
  if (batchRelayState.open && !batchRelayState.submitting) {
    latestRequests.invalidate('batch-relay-opts')
    batchRelayState = closeBatchRelayDrawer(batchRelayState)
    renderBatchRelayDrawerRoot()
  }
  const prevId = switcher?.cardId
  if (prevId) latestRequests.invalidate(`switcher:${prevId}`)
  if (openReplyCardId === cardId) openReplyCardId = null

  const card = findBoardCardById(cardId)
  const cardHints: SwitcherCardHints = card
    ? {
        currentAgent: card.agent,
        ...(card.interruption
          ? { interruptionKind: isQuotaFailure(card.interruption) ? 'quota' : card.interruption.kind }
          : {}),
        route: card.resumeSwitch === 'worker' ? 'handoff' : 'relay',
        ...(card.resumeSwitch === 'native' ? { isBotRelay: true } : {})
      }
    : {}
  const openedFromWarmCache = Boolean(cachedResumeCatalog && cachedResumeCatalog.agents.length > 0)
  pendingSwitcherAutoFocus = true
  switcher = openedFromWarmCache
    ? openSwitcherWithCache(cardId, cachedResumeCatalog, cardHints)
    : createSwitcherState(cardId)
  renderResumeSwitcherRoot()
  renderReviewView({ forceCardId: cardId })
  if (prevId) renderReviewView({ forceCardId: prevId })

  const req = latestRequests.next(`switcher:${cardId}`)
  try {
    const res = await orca.plugin.request('card.resumeOptions', { id: cardId })
    if (!req.isCurrent() || !switcher || switcher.cardId !== cardId) return
    if (res.ok) updateCachedResumeCatalog(res.agents, res.prefs)
    switcher = openedFromWarmCache || switcher.options?.ok
      ? mergeSwitcherRefreshedOptions(switcher, res, getLocale())
      : applySwitcherOptions(switcher, res, getLocale())
  } catch (err) {
    if (!req.isCurrent() || !switcher || switcher.cardId !== cardId) return
    if (switcher.options?.ok) {
      switcher = { ...switcher, refreshing: false }
    } else {
      switcher = { ...switcher, phase: 'ready', refreshing: false, error: (err as Error).message || t('resume.loadFailed') }
    }
  }
  renderResumeSwitcherRoot()
}

function updateSwitcher(next: SwitcherState): void {
  switcher = next
  renderResumeSwitcherRoot()
}

/** Keeps the switched card visible in place for a moment (review tab); toasts when that strip cannot show (or `alwaysToast`). */
function announceSwitchSuccess(
  cardId: string,
  card: ReviewCard | undefined,
  reviewIndex: number,
  message: string,
  alwaysToast = false
): void {
  if (card && reviewIndex >= 0 && activeTab === 'review') {
    switchSuccess.set(cardId, { message, at: Date.now(), card, index: reviewIndex })
    window.setTimeout(() => {
      pruneExpiredSuccess(switchSuccess, Date.now())
      renderReviewView()
    }, SUCCESS_STRIP_TTL_MS + 50)
    if (!alwaysToast) return
  }
  pushToast(message, { tone: 'success', ttlMs: 5000 })
}

async function confirmSwitcher(cardId: string): Promise<void> {
  await submitGuard.run(`resume-with:${cardId}`, async () => {
    const state = switcher
    if (!state || state.cardId !== cardId || !canConfirmSwitcher(state)) return
    const card = findBoardCardById(cardId)
    if (card?.handoff) {
      switcher = null
      renderResumeSwitcherRoot()
      pushToast(t('worker.resume.alreadyHandedOff', { summary: card.handoff.toAgentLabel || 'Relay' }), {
        tone: 'neutral'
      })
      return
    }
    const reviewIndex = getOrderedReviewCards(getFilteredCards()).findIndex((c) => c.id === cardId)
    const draftReq = switcherDraftToRequest(state)
    const selectedAgent = state.options?.agents.find((a) => a.id === draftReq.agent)
    const selectedModel = selectedSwitcherModel(state)
    const optimisticSummary = [selectedAgent?.name || draftReq.agent, selectedModel?.label || draftReq.model]
      .filter(Boolean)
      .join(' · ')
    const memberIds = (card?.incidentMembers ?? []).map((m) => m.sessionId)
    const lockIds = [cardId, ...memberIds]
    // 0ms optimistic state update: immediately close modal, lock source card + incident members, and clear/move the card.
    switcher = null
    for (const id of lockIds) busyIds.add(id)
    const opId = boardOverlay.add({
      type: 'relay',
      cardId,
      memberIds,
      summary: optimisticSummary,
      at: Date.now()
    })
    reprojectBoard()
    renderResumeSwitcherRoot()
    renderReviewView()
    try {
      const res = await orca.plugin.request('card.resumeWith', { id: cardId, ...draftReq })
      boardOverlay.remove(opId)
      if (res.snapshot) setBaseBoard(res.snapshot)
      else reprojectBoard()
      if (res.ok) {
        const message = res.message || t('resume.switchedDefault')
        announceSwitchSuccess(cardId, card, reviewIndex, message, true)
      } else {
        switcher = { ...state, phase: 'ready', error: res.message || t('resume.switchFailedRetry') }
        pushToast(res.message || t('resume.switchFailedRetry'), { tone: 'danger' })
      }
    } catch (err) {
      boardOverlay.remove(opId)
      reprojectBoard()
      const msg = (err as Error).message || t('common.requestFailed')
      switcher = { ...state, phase: 'ready', error: msg }
      pushToast(msg, { tone: 'danger' })
    } finally {
      for (const id of lockIds) busyIds.delete(id)
      renderResumeSwitcherRoot()
      renderReviewView()
    }
  })
}

async function openBatchRelayModal(scope?: BatchRelayScope | null): Promise<void> {
  const sourceCards = scope
    ? withFoldedFailures(getOrderedReviewCards(board?.cards ?? []))
    : withFoldedFailures(getOrderedReviewCards(getFilteredCards()))
  const plan = buildBatchRelayPlan(
    sourceCards,
    scope ? { scopeParentId: scope.parentId, scopeCardIds: scope.cardIds } : undefined
  )
  if (plan.candidates.length === 0) return
  if (switcher && switcher.phase !== 'submitting') closeSwitcher()
  const openedFromWarmCache = Boolean(cachedResumeCatalog && cachedResumeCatalog.agents.length > 0)
  batchRelayState = openBatchRelayDrawer(plan, undefined, scope ?? null)
  if (openedFromWarmCache && cachedResumeCatalog) {
    batchRelayState = applyCachedBatchRelayOptions(batchRelayState, cachedResumeCatalog)
  }
  renderBatchRelayDrawerRoot()
  const req = latestRequests.next('batch-relay-opts')
  try {
    const res = await orca.plugin.request('board.batchRelayOptions', {
      cardIds: plan.candidates.map((c) => c.cardId)
    })
    if (!req.isCurrent() || !batchRelayState.open) return
    if (res.ok) updateCachedResumeCatalog(res.agents, res.prefs)
    batchRelayState = openedFromWarmCache || batchRelayState.options?.ok
      ? mergeBatchRelayOptions(batchRelayState, res, t)
      : applyBatchRelayOptions(batchRelayState, res, t)
  } catch (err) {
    if (!req.isCurrent() || !batchRelayState.open) return
    if (batchRelayState.options?.ok) {
      batchRelayState = { ...batchRelayState, optionsLoading: false, optionsRefreshing: false }
    } else {
      batchRelayState = failBatchRelayOptions(batchRelayState, (err as Error).message || t('resume.loadFailed'))
    }
  }
  renderBatchRelayDrawerRoot()
}

function getCurrentBatchRelayPlan() {
  const scope = batchRelayState.scope
  const cards = scope
    ? withFoldedFailures(getOrderedReviewCards(board?.cards ?? []))
    : withFoldedFailures(getOrderedReviewCards(getFilteredCards()))
  return buildBatchRelayPlan(
    cards,
    scope ? { scopeParentId: scope.parentId, scopeCardIds: scope.cardIds } : undefined
  )
}

function renderBatchRelayDrawerRoot(focusSearch = false): void {
  if (!batchRelayRootEl) return
  if (!batchRelayState.open) {
    if (batchRelayRootEl.innerHTML !== '') batchRelayRootEl.innerHTML = ''
    return
  }
  const activeEl = document.activeElement
  const keepSearchFocus =
    focusSearch ||
    Boolean(
      activeEl instanceof HTMLInputElement &&
        activeEl.hasAttribute('data-br-search') &&
        batchRelayRootEl.contains(activeEl)
    )
  const prevSelStart = keepSearchFocus && activeEl instanceof HTMLInputElement ? activeEl.selectionStart : null
  const prevSelEnd = keepSearchFocus && activeEl instanceof HTMLInputElement ? activeEl.selectionEnd : null

  const plan = getCurrentBatchRelayPlan()
  if (!batchRelayState.submitting && !batchRelayState.result) {
    batchRelayState = syncBatchRelayDrawerPlan(batchRelayState, plan)
  }
  batchRelayRootEl.innerHTML = renderBatchRelayDrawer(batchRelayState, plan, t, { now: Date.now() })
  if (keepSearchFocus) {
    const searchInput = batchRelayRootEl.querySelector<HTMLInputElement>('[data-br-search]')
    if (searchInput && !searchInput.disabled) {
      searchInput.focus({ preventScroll: true })
      const pos = prevSelStart ?? searchInput.value.length
      searchInput.setSelectionRange(pos, prevSelEnd ?? pos)
    }
  }
}

async function submitBatchRelay(): Promise<void> {
  await submitGuard.run('batch-relay-submit', async () => {
    const plan = getCurrentBatchRelayPlan()
    const begun = beginBatchRelaySubmit(batchRelayState, t, plan)
    batchRelayState = begun.state
    renderBatchRelayDrawerRoot()
    if (!begun.ok) return
    const selectedIds = begun.input.cardIds ?? []
    const now = Date.now()
    const opIds = selectedIds.map((cid) =>
      boardOverlay.add(
        begun.input.mode === 'resume'
          ? { type: 'resume', cardId: cid, at: now }
          : { type: 'relay', cardId: cid, summary: begun.input.agent || 'Relay', at: now }
      )
    )
    for (const cid of selectedIds) busyIds.add(cid)
    reprojectBoard()
    renderReviewView()
    try {
      const res = await orca.plugin.request('board.batchRelay', begun.input)
      for (const opId of opIds) boardOverlay.remove(opId)
      if (res.snapshot) setBaseBoard(res.snapshot)
      else reprojectBoard()
      batchRelayState = applyBatchRelayResult(batchRelayState, res)
      if (res.summary) {
        pushToast(res.summary, { tone: res.failedCount > 0 ? 'warning' : 'success', ttlMs: 5000 })
      } else if (!res.ok && res.message) {
        pushToast(res.message, { tone: 'danger' })
      }
    } catch (err) {
      for (const opId of opIds) boardOverlay.remove(opId)
      reprojectBoard()
      const msg = (err as Error).message || t('common.requestFailed')
      batchRelayState = failBatchRelaySubmit(batchRelayState, msg)
      pushToast(msg, { tone: 'danger' })
    } finally {
      for (const cid of selectedIds) busyIds.delete(cid)
      renderReviewView()
      renderBatchRelayDrawerRoot()
    }
  })
}

async function handleArchiveCard(cardId: string): Promise<void> {
  await runOptimisticBoardAction(
    cardId,
    { type: 'archive', cardId, at: Date.now() },
    () => orca.plugin.request('card.archive', { id: cardId }),
    t('toast.archiveFailed')
  )
}

async function toggleDetail(cardId: string): Promise<void> {
  const detailChannel = `card.detail:${cardId}`
  if (expandedDetailIds.has(cardId)) {
    expandedDetailIds.delete(cardId)
    latestRequests.invalidate(detailChannel)
    renderReviewView({ forceCardId: cardId })
    return
  }
  expandedDetailIds.add(cardId)
  const card = findBoardCardById(cardId)
  const hash = card?.replyHash || (card?.promptPreview ? `p:${card.promptPreview.length}` : '')
  const cached = detailCache.get(cardId)
  if (cached && cached.hash === hash && !cached.loading) {
    renderReviewView({ forceCardId: cardId })
    return
  }
  const fallbackPrompt = card?.promptPreview ? cleanCardPrompt(card.promptPreview) : undefined
  detailCache.set(cardId, {
    hash,
    text: card?.replyPreview || '',
    ...(fallbackPrompt ? { prompt: fallbackPrompt } : {}),
    loading: true
  })
  detailCacheVersion += 1
  renderReviewView({ forceCardId: cardId })
  const req = latestRequests.next(detailChannel)
  try {
    const res = await orca.plugin.request('card.detail', { id: cardId })
    if (!req.isCurrent() || !expandedDetailIds.has(cardId)) return
    const nextText = res.ok && res.text ? res.text : card?.replyPreview || ''
    const nextPrompt = (res.ok && res.prompt ? res.prompt : undefined) || fallbackPrompt
    detailCache.set(cardId, {
      hash,
      text: nextText,
      ...(nextPrompt ? { prompt: nextPrompt } : {})
    })
    detailCacheVersion += 1
  } catch {
    if (!req.isCurrent() || !expandedDetailIds.has(cardId)) return
    detailCache.set(cardId, {
      hash,
      text: card?.replyPreview || '',
      ...(fallbackPrompt ? { prompt: fallbackPrompt } : {})
    })
    detailCacheVersion += 1
  }
  renderReviewView({ forceCardId: cardId })
}

async function handleMarkAllRead(): Promise<void> {
  if (!board) return
  const unreadTargets = getFilteredCards()
    .filter((c) => c.bucket === 'review' && c.kind !== 'item' && !c.needsDecision && !isCardReadPending(c))
    .map((c) => c.id)
  if (unreadTargets.length === 0) return

  await submitGuard.run('board:markAllRead', async () => {
    const opId = boardOverlay.add({ type: 'mark_all_read', cardIds: unreadTargets, at: Date.now() })
    reprojectBoard()
    renderReviewView()
    try {
      const res = await orca.plugin.request('board.markAllRead', { sessionIds: unreadTargets })
      boardOverlay.remove(opId)
      if (res.snapshot) {
        setBaseBoard(res.snapshot)
      } else {
        reprojectBoard()
      }
      renderReviewView()
      if (!res.ok) {
        pushToast(res.message || t('toast.markAllReadFailed'), { tone: 'danger' })
      } else if ((res.clearedCount ?? 0) > 0 && res.batchId) {
        const undoBatchId = res.batchId
        pushToast(t('toast.markAllReadOk', { count: res.clearedCount ?? 0 }), {
          tone: 'success',
          ttlMs: 8000,
          replaceId: 'mark-all-read',
          actionLabel: t('toast.undoAction'),
          onAction: () => {
            void orca.plugin.request('board.undoClear', { batchId: undoBatchId }).then((undoRes) => {
              if (undoRes.snapshot) {
                setBaseBoard(undoRes.snapshot)
                renderReviewView()
              }
              if (undoRes.ok) {
                pushToast(t('toast.undoClearOk'), { tone: 'neutral', ttlMs: 2200, replaceId: 'mark-all-read' })
              }
            })
          }
        })
      }
    } catch (err) {
      boardOverlay.remove(opId)
      reprojectBoard()
      renderReviewView()
      pushToast((err as Error).message || t('toast.markAllReadFailed'), { tone: 'danger' })
    }
  })
}

async function handleClearNonBlocking(): Promise<void> {
  if (!board) return
  const clearable = getFilteredCards()
    .filter((c) => c.bucket === 'review' && c.kind !== 'item' && !c.needsDecision)
    .map((c) => c.id)
  if (clearable.length === 0) return

  await submitGuard.run('board:clearNonBlocking', async () => {
    const opId = boardOverlay.add({ type: 'clearNonBlocking', cardIds: clearable, at: Date.now() })
    reprojectBoard()
    renderReviewView()
    try {
      const res = await orca.plugin.request('board.clearNonBlocking', { sessionIds: clearable })
      boardOverlay.remove(opId)
      if (res.snapshot) {
        setBaseBoard(res.snapshot)
      } else {
        reprojectBoard()
      }
      renderReviewView()
      if (!res.ok) {
        pushToast(res.message || t('toast.clearFailed'), { tone: 'danger' })
      }
    } catch (err) {
      boardOverlay.remove(opId)
      reprojectBoard()
      renderReviewView()
      pushToast((err as Error).message || t('toast.clearFailed'), { tone: 'danger' })
    }
  })
}

async function loadWorklog(refresh = false): Promise<void> {
  const req = latestRequests.next('worklog.load')
  try {
    const snap = await orca.plugin.request('worklog.get', { days: 14, refresh })
    if (!req.isCurrent()) return
    worklog = snap
    if (activeMode === 'worklog') renderWorklogView()
  } catch (err) {
    if (!req.isCurrent()) return
    pushToast(t('toast.loadWorklogFailed', { error: (err as Error).message }), { tone: 'danger' })
  }
}

async function loadTodos(refresh = false): Promise<void> {
  const req = latestRequests.next('todos.load')
  try {
    const snap = await orca.plugin.request('todo.get', { refresh })
    if (!req.isCurrent()) return
    setBaseTodos(snap)
    if (activeMode === 'todos') renderTodoView()
  } catch (err) {
    if (!req.isCurrent()) return
    pushToast(t('toast.loadTodosFailed', { error: (err as Error).message }), { tone: 'danger' })
  }
}

// --- Event Listeners ---
document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.mode as SidebarMode
    if (!next || next === activeMode) return
    if (activeMode === 'review') {
      tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
      deactivateVirtualList()
      workingToUnreadTracker.reset()
    }
    activeMode = next
    if (next === 'review') {
      pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
    } else {
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
    }
    cardExitController.cancelAll()
    lastExitContext = captureExitContext()
    renderActiveMode()
    if (next === 'worklog' && !worklog) void loadWorklog(false)
    if (next === 'todos' && !todos) void loadTodos(false)
  })
})

densityBtn.addEventListener('click', () => {
  densityOverride = getDensity() === 'compact' ? 'standard' : 'compact'
  renderActiveMode()
})

langBtn?.addEventListener('click', () => {
  const next = toggleLocale()
  applyLocale(next, true)
  void orca.storage.set(LANGUAGE_STORAGE_KEY, next).catch(() => undefined)
  void orca.plugin.request('settings.setLanguage', { language: next }).catch(() => undefined)
})

openHubBtn.addEventListener('click', () => {
  void openHub(activeMode === 'todos' ? 'todos' : 'worklog')
})

refreshBtn.addEventListener('click', async () => {
  await submitGuard.run('panel:refresh', async () => {
    refreshBtn.disabled = true
    try {
      if (activeMode === 'review') {
        const req = latestRequests.next('board.refresh')
        const snap = await orca.plugin.request('board.get', { refresh: true, track: 'slow' })
        if (!req.isCurrent()) return
        setBaseBoard(snap)
        renderReviewView()
      } else if (activeMode === 'worklog') {
        await loadWorklog(true)
      } else {
        await loadTodos(true)
      }
      pushToast(t('common.refreshed'), { tone: 'success', ttlMs: 1800, replaceId: 'refresh' })
    } catch (err) {
      pushToast((err as Error).message || t('common.refreshFailed'), { tone: 'danger' })
    } finally {
      refreshBtn.disabled = false
    }
  })
})

const applyImmediateReviewSearch = (nextQuery: string): void => {
  if (searchQuery === nextQuery) return
  searchQuery = nextQuery
  const trimmed = nextQuery.trim()
  pendingDebouncedSearchQuery = trimmed
  if (!trimmed) {
    searchRpcSeq += 1
    remoteSearchHitsById = null
    remoteSearchQuery = ''
  }
  recomputeActiveSearchHits()
  filterCollapsedWorkingParentIds.clear()
  tabScrollMemory.reset(getCurrentReviewScrollKey())
  pendingRestoreScrollTop = 0
  renderReviewView()
}

bindSearchClearControl(searchInput, searchClearBtn, (val) => {
  applyImmediateReviewSearch(val)
  searchDebouncer.schedule(val, triggerBoardSearchRpc)
})

workspaceSelect.addEventListener('change', () => {
  workspaceFilter = workspaceSelect.value || '__all__'
  recomputeActiveSearchHits()
  filterCollapsedWorkingParentIds.clear()
  tabScrollMemory.reset(getCurrentReviewScrollKey())
  pendingRestoreScrollTop = 0
  renderReviewView()
  if (searchQuery.trim()) {
    searchDebouncer.schedule(searchQuery, triggerBoardSearchRpc)
  }
})

document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const rawNext = btn.dataset.tab
    if (rawNext !== 'review' && rawNext !== 'working' && rawNext !== 'done') return
    const next: TopReviewTab = rawNext
    if (next === activeTab) {
      if (next === 'review' && pendingSubView === 'snoozed') {
        tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
        workingToUnreadTracker.markManualTabPick({
          targetTab: 'review',
          reviewCount: getCurrentActivePendingCount()
        })
        pendingSubView = lastActivePendingSubView
        lastPendingSubViewScopeKey = null
        lastPendingSubViewVisibleCount = null
        newPendingAboveCount = 0
        syncNewAboveBannerDom()
        pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
        renderReviewView()
      }
      return
    }
    tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
    userPickedTabManually = true
    workingToUnreadTracker.markManualTabPick({
      targetTab: next,
      reviewCount: next === 'review' ? getCurrentActivePendingCount() : undefined
    })
    activeTab = next
    doneSubView = DEFAULT_DONE_SUB_VIEW
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
    pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
    void orca.storage.set(ACTIVE_TAB_PREF_KEY, next).catch(() => undefined)
    renderReviewView()
  })
})

reviewListEl.addEventListener(
  'scroll',
  () => {
    const guardTop = pointerFocusScrollGuard.getRestoreScrollTop(document.activeElement as HTMLElement | null, Date.now())
    if (guardTop !== null && reviewListEl.scrollTop !== guardTop) {
      reviewListEl.scrollTop = guardTop
      return
    }
    if (activeMode === 'review') {
      tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
      if (activeTab === 'review' && newPendingAboveCount > 0 && reviewListEl.scrollTop <= SCROLL_TOP_PIN_THRESHOLD_PX) {
        newPendingAboveCount = 0
        syncNewAboveBannerDom()
      } else if (activeTab === 'done') {
        maybeAutoLoadMoreDone()
      }
    }
    if (!activeVirtualSession || virtualScrollRaf) return
    virtualScrollRaf = window.requestAnimationFrame(() => {
      virtualScrollRaf = 0
      if (activeVirtualSession && activeMode === 'review') {
        paintVirtualWindow(activeVirtualSession)
      }
    })
  },
  { passive: true }
)

reviewListEl.addEventListener(
  'wheel',
  () => {
    pointerFocusScrollGuard.disarm()
    newAboveClickGuard.disarm()
  },
  { passive: true }
)

reviewListEl.addEventListener('focusin', (ev) => {
  const restoreTop = pointerFocusScrollGuard.getRestoreScrollTop(ev.target as HTMLElement | null, Date.now())
  if (restoreTop !== null && reviewListEl.scrollTop !== restoreTop) {
    reviewListEl.scrollTop = restoreTop
  }
})

// Worklog pills & AI Summary jump
document.getElementById('wl-range-pills')?.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('button')
  if (!target) return
  if (target.id === 'wl-summary-btn') {
    const mapped = worklogRange === 'yesterday' ? 'yesterday' : worklogRange === 'week' ? '7d' : 'today'
    await openHub('summary', mapped)
    return
  }
  const range = target.dataset.wlRange as WorklogRange | undefined
  if (range) {
    worklogRange = range
    renderWorklogView()
  }
})

// Todo quick create
todoQuickInput.addEventListener('input', () => {
  setTodoQuickError(null)
})

todoQuickForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const validation = validateTodoTitle(todoQuickInput.value)
  if (!validation.ok) {
    setTodoQuickError(validation.message)
    todoQuickInput.focus()
    return
  }
  setTodoQuickError(null)
  const title = validation.value
  await submitGuard.run('todo:quick-create', async () => {
    todoQuickInput.disabled = true
    try {
      const focusedWs = todos?.workspaces.find((w) => w.name === board?.focusedWorkspace)
      const res = await orca.plugin.request('todo.create', {
        title,
        workspaceId: focusedWs?.id ?? null,
        workspaceName: focusedWs?.name ?? null,
        project: focusedWs?.project ?? null
      })
      if (res.snapshot) setBaseTodos(res.snapshot)
      if (res.ok) {
        todoQuickInput.value = ''
      } else {
        pushToast(res.message || t('toast.createFailed'), { tone: 'danger' })
      }
    } finally {
      todoQuickInput.disabled = false
      todoQuickInput.focus()
      renderTodoView()
    }
  })
})

// Floating "↑ N new pending" overlay banner: isolated outside `#review-list` so pointer/click sequences never reach cards underneath.
if (newAboveDockEl) {
  newAboveDockEl.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation()
  })
  newAboveDockEl.addEventListener('mousedown', (ev) => {
    ev.stopPropagation()
  })
  newAboveDockEl.addEventListener('click', (ev) => {
    ev.stopPropagation()
  })
}
if (newAbovePillEl) {
  newAbovePillEl.addEventListener('pointerdown', (ev) => {
    ev.stopPropagation()
    cardPointerTracker.onPointerCancel()
  })
  newAbovePillEl.addEventListener('mousedown', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    cardPointerTracker.onPointerCancel()
  })
  newAbovePillEl.addEventListener('pointerup', (ev) => {
    ev.stopPropagation()
  })
  newAbovePillEl.addEventListener('mouseup', (ev) => {
    ev.stopPropagation()
  })
  newAbovePillEl.addEventListener('click', (ev) => {
    activateNewAboveBanner(ev)
  })
}

// Toast actions
toastDockEl.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-toast-action],[data-toast-close]')
  if (!target) return
  ev.stopPropagation()
  if (target.dataset.toastClose) {
    dismissToast(target.dataset.toastClose)
    return
  }
  const actionId = target.dataset.toastAction
  if (actionId) {
    const item = toasts.find((t) => t.id === actionId)
    item?.onAction?.()
  }
})

// Delegated interactions for Review list
const cardPointerTracker = createCardPointerGestureTracker()

reviewListEl.addEventListener('compositionstart', () => {
  isImeComposing = true
})

reviewListEl.addEventListener('compositionend', (ev) => {
  isImeComposing = false
  const otherTa = (ev.target as HTMLElement | null)?.closest<HTMLTextAreaElement>('[data-other-input]')
  if (otherTa?.dataset.otherInput) {
    const cardId = otherTa.dataset.otherInput
    const qIdx = Number(otherTa.dataset.qIdx)
    const card = board?.cards.find((c) => c.id === cardId)
    const q = Number.isInteger(qIdx) ? card?.itemQuestions?.[qIdx] : undefined
    if (card && q) {
      updateOtherText(questionDrafts, cardId, q, qIdx, otherTa.value)
      clearQuestionFieldErrorInDom(cardId)
      autoResizeTextarea(otherTa)
      syncCardQuestionValidationDom(cardId, card)
    }
  }
  if (deferredReviewRender) {
    deferredReviewRender = false
    if (activeMode === 'review') renderReviewView()
  }
})

reviewListEl.addEventListener('input', (ev) => {
  const otherTa = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-other-input]')
  if (otherTa?.dataset.otherInput) {
    const cardId = otherTa.dataset.otherInput
    const qIdx = Number(otherTa.dataset.qIdx)
    const card = board?.cards.find((c) => c.id === cardId)
    const q = Number.isInteger(qIdx) ? card?.itemQuestions?.[qIdx] : undefined
    if (card && q) {
      updateOtherText(questionDrafts, cardId, q, qIdx, otherTa.value)
      clearQuestionFieldErrorInDom(cardId)
      autoResizeTextarea(otherTa)
      syncCardQuestionValidationDom(cardId, card)
    }
    return
  }
  const ta = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-reply-input]')
  if (ta?.dataset.replyInput) {
    if (ta.value) replyDrafts.set(ta.dataset.replyInput, ta.value)
    else replyDrafts.delete(ta.dataset.replyInput)
    clearReplyFieldErrorInDom(ta.dataset.replyInput, ta)
    syncReplyComposerDomState(ta)
    if (ta.dataset.replyDirect === '1') {
      autoResizeDirectReplyTextarea(ta)
    }
    return
  }
  const renameInput = (ev.target as HTMLElement).closest<HTMLInputElement>('[data-rename-input]')
  if (renameInput?.dataset.renameInput && editingTitleCardId === renameInput.dataset.renameInput) {
    editingTitleDraft = renameInput.value
  }
})

reviewListEl.addEventListener('focusout', (ev) => {
  const renameInput = (ev.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-rename-input]')
  if (!renameInput?.dataset.renameInput) return
  if (editingTitleSaving || isImeComposing) return
  if (editingTitleCardId === renameInput.dataset.renameInput) {
    cancelCardTitleRename(renameInput.dataset.renameInput)
  }
})

reviewListEl.addEventListener('keydown', (ev) => {
  pointerFocusScrollGuard.disarm()
  if (ev.isComposing || isImeComposing || ev.keyCode === 229) return

  const renameInput = (ev.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-rename-input]')
  if (renameInput?.dataset.renameInput) {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      ev.stopPropagation()
      editingTitleDraft = renameInput.value
      void commitCardTitleRename(renameInput.dataset.renameInput)
      return
    }
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      cancelCardTitleRename(renameInput.dataset.renameInput)
      return
    }
    return
  }

  const keySubtaskOpenId = resolveSubtaskOpenIdOnKeydown(ev)
  const keyOpenId = keySubtaskOpenId ?? resolveCardOpenIdOnKeydown(ev)
  if (keyOpenId) {
    if (keySubtaskOpenId) {
      ev.stopPropagation()
      if (busyIds.has(keySubtaskOpenId)) return
    }
    if (isCurrentCardOpenBlocked(keyOpenId, board, optimisticFocus)) return
    ev.preventDefault()
    if (keySubtaskOpenId) ackReviewCardInteraction(keySubtaskOpenId, { patchDom: true })
    void openCardFromPanel(keyOpenId, () => orca.plugin.request('card.open', { id: keyOpenId }))
    return
  }
  const replyTaForEsc = (ev.target as HTMLElement | null)?.closest<HTMLTextAreaElement>('[data-reply-input]')
  if (replyTaForEsc?.dataset.replyInput && ev.key === 'Escape') {
    ev.preventDefault()
    ev.stopPropagation()
    replyTaForEsc.blur()
    return
  }
  if (!(ev.metaKey || ev.ctrlKey) || ev.key !== 'Enter') return

  const otherTa = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-other-input]')
  if (otherTa?.dataset.otherInput) {
    ev.preventDefault()
    submitCardQuestionAnswers(otherTa.dataset.otherInput)
    return
  }

  const ta = (ev.target as HTMLElement).closest<HTMLTextAreaElement>('[data-reply-input]')
  const id = ta?.dataset.replyInput
  if (!id) return
  ev.preventDefault()
  if (ta.value) replyDrafts.set(id, ta.value)
  else replyDrafts.delete(id)
  if (busyIds.has(id) || !hasNonEmptyReplyDraft(ta.value)) return
  ackReviewCardInteraction(id, { patchDom: true })
  const card = findBoardCardById(id)
  submitReplyComposer(id, card?.kind === 'item' ? 'decision' : 'reply')
})

reviewListEl.addEventListener('pointerdown', (ev) => {
  if (newAboveClickGuard.shouldSuppress(ev, Date.now())) {
    ev.preventDefault()
    ev.stopPropagation()
    cardPointerTracker.onPointerCancel()
    return
  }
  pointerFocusScrollGuard.arm(reviewListEl.scrollTop, ev.target as HTMLElement | null, Date.now())
  cardPointerTracker.onPointerDown(ev)
})

reviewListEl.addEventListener('mousedown', (ev) => {
  if (newAboveClickGuard.shouldSuppress(ev, Date.now())) {
    ev.preventDefault()
    ev.stopPropagation()
    cardPointerTracker.onPointerCancel()
  }
})

reviewListEl.addEventListener('pointermove', (ev) => {
  cardPointerTracker.onPointerMove(ev)
})

const endSwitcherSliderDrag = (ev: PointerEvent): void => {
  const sliderEl = (ev.target as HTMLElement).closest<HTMLElement>('[data-rs-slider]')
  if (!sliderEl) return
  sliderEl.classList.remove('is-dragging')
  try {
    sliderEl.releasePointerCapture(ev.pointerId)
  } catch {
    // Already released.
  }
}
reviewListEl.addEventListener('pointercancel', () => {
  cardPointerTracker.onPointerCancel()
})

function handleReviewSubbarAction(action: string | undefined, btn: HTMLElement, ev: Event): boolean {
  if (action === 'mark-all-read') {
    ev.stopPropagation()
    void handleMarkAllRead()
    return true
  }
  if (action === 'clear-non-blocking') {
    void handleClearNonBlocking()
    return true
  }
  if (action === 'batch-relay-open') {
    ev.stopPropagation()
    void openBatchRelayModal()
    return true
  }
  if (action === 'batch-relay-open-tree') {
    ev.stopPropagation()
    const parentId = btn.dataset.parentId || ''
    if (!parentId) return true
    const summary = getRunningHierarchy()
    const group = summary.groups.find((g) => g.card.id === parentId)
    const failedIds = new Set<string>()
    if (group) {
      for (const ch of group.children) {
        if (isCardHardInterrupted(ch)) failedIds.add(ch.id)
      }
    }
    void openBatchRelayModal({
      parentId,
      parentTitle: group?.card.title || group?.card.workspace,
      cardIds: failedIds.size > 0 ? failedIds : undefined
    })
    return true
  }
  if (action === 'set-pending-view') {
    ev.stopPropagation()
    const nextView = normalizePendingSubView(btn.dataset.view)
    if (nextView !== 'snoozed') {
      lastActivePendingSubView = nextView
    }
    if (nextView !== pendingSubView) {
      const leavingSnoozed = pendingSubView === 'snoozed' && nextView !== 'snoozed'
      tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
      if (leavingSnoozed) {
        workingToUnreadTracker.markManualTabPick({
          targetTab: 'review',
          reviewCount: getCurrentActivePendingCount()
        })
      }
      pendingSubView = nextView
      lastPendingSubViewScopeKey = null
      lastPendingSubViewVisibleCount = null
      newPendingAboveCount = 0
      syncNewAboveBannerDom()
      pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
      renderReviewView()
    }
    return true
  }
  if (action === 'toggle-pending-snoozed') {
    ev.stopPropagation()
    tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
    if (pendingSubView === 'snoozed') {
      workingToUnreadTracker.markManualTabPick({
        targetTab: 'review',
        reviewCount: getCurrentActivePendingCount()
      })
      pendingSubView = lastActivePendingSubView
    } else {
      lastActivePendingSubView = pendingSubView
      pendingSubView = 'snoozed'
    }
    lastPendingSubViewScopeKey = null
    lastPendingSubViewVisibleCount = null
    newPendingAboveCount = 0
    syncNewAboveBannerDom()
    pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
    renderReviewView()
    return true
  }
  if (action === 'set-done-view') {
    const nextView = normalizeDoneSubView(btn.dataset.view)
    if (nextView !== doneSubView) {
      tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
      doneSubView = nextView
      pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
      renderReviewView()
    }
    return true
  }
  if (action === 'toggle-turn-history') {
    tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
    doneSubView = doneSubView === 'turn_history' ? DEFAULT_DONE_SUB_VIEW : 'turn_history'
    pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
    renderReviewView()
    return true
  }
  if (action === 'toggle-archived') {
    tabScrollMemory.save(getCurrentReviewScrollKey(), reviewListEl.scrollTop)
    doneSubView = doneSubView === 'archived' ? DEFAULT_DONE_SUB_VIEW : 'archived'
    pendingRestoreScrollTop = tabScrollMemory.get(getCurrentReviewScrollKey())
    renderReviewView()
    return true
  }
  if (action === 'set-running-view') {
    ev.stopPropagation()
    const nextMode = normalizeRunningViewMode(btn.dataset.mode)
    if (nextMode !== runningViewMode) {
      userPickedRunningViewManually = true
      runningViewMode = nextMode
      void orca.storage.set(RUNNING_VIEW_MODE_PREF_KEY, nextMode).catch(() => undefined)
      renderReviewView()
    }
    return true
  }
  return false
}

reviewSubbarHostEl?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]')
  if (!btn) return
  cardPointerTracker.onPointerCancel()
  handleReviewSubbarAction(btn.dataset.action, btn, ev)
})

reviewListEl.addEventListener('click', (ev) => {
  if (newAboveClickGuard.shouldSuppress(ev, Date.now())) {
    ev.preventDefault()
    ev.stopPropagation()
    cardPointerTracker.onPointerCancel()
    return
  }
  const copyLink = (ev.target as HTMLElement).closest<HTMLElement>('[data-copy-path]')
  if (copyLink?.dataset.copyPath) {
    cardPointerTracker.onPointerCancel()
    ev.stopPropagation()
    const targetPath = copyLink.dataset.copyPath
    const baseName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath
    void copyTextToClipboard(targetPath).then((ok) => {
      pushToast(ok ? t('common.copiedPath', { name: baseName }) : t('common.copyPathFailed'), {
        tone: ok ? 'success' : 'warning',
        ttlMs: 2200,
        replaceId: 'copy-path'
      })
    })
    return
  }

  const extLink = (ev.target as HTMLElement).closest<HTMLAnchorElement>('a.md-link')
  if (extLink) {
    cardPointerTracker.onPointerCancel()
    ev.stopPropagation()
    return
  }

  const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]')
  if (!btn) {
    if ((ev.target as HTMLElement).closest('[data-card-rename-wrap], [data-rename-input]')) {
      cardPointerTracker.onPointerCancel()
      ev.stopPropagation()
      return
    }
    // Clicking the padding/blank area of the in-place "其他" input row focuses its textarea.
    const otherRow = (ev.target as HTMLElement).closest<HTMLElement>('[data-other-row]')
    if (otherRow) {
      cardPointerTracker.onPointerCancel()
      const ta = otherRow.querySelector<HTMLTextAreaElement>('textarea[data-other-input]')
      if (ta && !ta.disabled && ev.target !== ta) ta.focus()
      return
    }
    const openTarget = cardPointerTracker.resolveOpenTargetOnClick({
      clientX: ev.clientX,
      clientY: ev.clientY,
      target: ev.target,
      selection: window.getSelection(),
      metaKey: ev.metaKey,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      shiftKey: ev.shiftKey
    })
    if (openTarget) {
      if (openTarget.kind === 'subtask') {
        ev.stopPropagation()
        if (busyIds.has(openTarget.id)) return
        ackReviewCardInteraction(openTarget.id, { patchDom: true })
      }
      if (isCurrentCardOpenBlocked(openTarget.id, board, optimisticFocus)) return
      void openCardFromPanel(openTarget.id, () => orca.plugin.request('card.open', { id: openTarget.id }))
    }
    return
  }
  cardPointerTracker.onPointerCancel()
  const action = btn.dataset.action
  const id = btn.dataset.id || ''

  if (action === 'start-rename') {
    ev.preventDefault()
    ev.stopPropagation()
    startCardTitleRename(id)
    return
  }
  if (action === 'scroll-review-top') {
    activateNewAboveBanner(ev)
    return
  }
  if (action === 'load-more-done') {
    ev.stopPropagation()
    loadNextDonePage({ allowRetry: true })
    return
  }
  if (action === 'ny-route-chat' || action === 'ny-relay-agent' || action === 'ny-relay-model') {
    ev.stopPropagation()
    return
  }
  if (handleReviewSubbarAction(action, btn, ev)) {
    return
  }
  if (!id) return
  ackReviewCardInteraction(id, { patchDom: true })

  if (action === 'toggle-steps') {
    ev.stopPropagation()
    const defaultOpen = btn.dataset.defaultOpen === 'true'
    const nextExpanded = toggleTaskStepsOverride(id, defaultOpen, taskStepsOpenOverride)
    if (syncWorkingTaskStepsToggle(id, defaultOpen, nextExpanded, collapsedWorkingProgressIds)) {
      persistCollapsedWorkingProgressIds()
    }
    renderReviewView()
    return
  }
  if (action === 'toggle-bg-tasks') {
    ev.preventDefault()
    ev.stopPropagation()
    toggleBgTasksExpanded(id, expandedBgTaskCardIds)
    renderReviewView()
    return
  }
  if (action === 'toggle-working-children') {
    ev.preventDefault()
    ev.stopPropagation()
    const autoExpand = btn.dataset.autoExpand === '1'
    const nowExpanded = toggleWorkingGroupExpanded(
      id,
      autoExpand,
      collapsedWorkingParentIds,
      filterCollapsedWorkingParentIds
    )
    if (!autoExpand) {
      persistCollapsedWorkingParentIds()
    }
    justExpandedWorkingParentId = nowExpanded ? id : null
    renderReviewView()
    return
  }
  if (action === 'toggle-subtask-detail') {
    ev.preventDefault()
    ev.stopPropagation()
    const nowExpanded = toggleWorkingSubtaskDetailExpanded(id, collapsedWorkingProgressIds)
    syncWorkingSubtaskDetailToTaskStepsOverride(id, nowExpanded, taskStepsOpenOverride)
    persistCollapsedWorkingProgressIds()
    renderReviewView()
    return
  }
  if (action === 'ny-route-mode') {
    ev.stopPropagation()
    const card = board?.cards.find((c) => c.id === id)
    const route = getEffectiveNeedsYouRoute(card)
    const mode = btn.dataset.mode as NeedsYouRouteMode | undefined
    if (!route || route.kind !== 'reroute_required' || (mode !== 'chat' && mode !== 'relay')) return
    const nextDraft = setNeedsYouRouteMode(getSyncedNeedsYouRouteDraft(id, route), route, mode)
    needsYouRouteDrafts.set(id, nextDraft)
    renderReviewView({ forceCardId: id })
    if (nextDraft.mode === 'relay') {
      void ensureNeedsYouRelayOptionsLoaded(id, route)
    }
    return
  }
  if (action === 'ny-relay-effort') {
    ev.stopPropagation()
    const card = board?.cards.find((c) => c.id === id)
    const route = getEffectiveNeedsYouRoute(card)
    const effort = btn.dataset.effort || ''
    if (!route || route.kind !== 'reroute_required' || !effort) return
    const nextDraft = chooseNeedsYouRelayEffort(getSyncedNeedsYouRouteDraft(id, route), effort)
    needsYouRouteDrafts.set(id, nextDraft)
    renderReviewView({ forceCardId: id })
    return
  }
  if (action === 'rs-toggle') {
    ev.stopPropagation()
    void toggleSwitcher(id)
    return
  }
  if (action === 'quote') {
    ev.stopPropagation()
    void handleQuoteCard(id)
    return
  }
  if (action === 'mark-unread') {
    ev.stopPropagation()
    void runOptimisticBoardAction(
      id,
      { type: 'mark_unread', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.markUnread', { id })
    )
  } else if (action === 'complete') {
    ev.stopPropagation()
    void runOptimisticBoardAction(
      id,
      { type: 'complete', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.complete', { id })
    )
  } else if (action === 'complete-working') {
    ev.stopPropagation()
    const needsConfirm = btn.dataset.needsConfirm === '1'
    if (needsConfirm && !workingDoneConfirmTimers.has(id)) {
      armWorkingDoneConfirm(id)
      return
    }
    clearWorkingDoneConfirm(id)
    void runOptimisticBoardAction(
      id,
      { type: 'complete_working', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.completeWorking', { id })
    )
  } else if (action === 'resume') {
    ev.stopPropagation()
    void handleResumeCard(id)
  } else if (action === 'snooze') {
    ev.stopPropagation()
    triggerSnoozedPillPulse()
    void runOptimisticBoardAction(
      id,
      { type: 'snooze', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.snooze', { id })
    )
  } else if (action === 'unsnooze') {
    void runOptimisticBoardAction(
      id,
      { type: 'unsnooze', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.unsnooze', { id })
    )
  } else if (action === 'reopen') {
    void runOptimisticBoardAction(
      id,
      { type: 'reopen', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.reopen', { id })
    )
  } else if (action === 'archive') {
    void handleArchiveCard(id)
  } else if (action === 'unarchive') {
    void runOptimisticBoardAction(
      id,
      { type: 'unarchive', cardId: id, at: Date.now() },
      () => orca.plugin.request('card.unarchive', { id }),
      t('toast.unarchiveFailed')
    )
  } else if (action === 'open') {
    ev.stopPropagation()
    if (
      (btn as HTMLButtonElement).disabled ||
      btn.getAttribute('aria-disabled') === 'true' ||
      isCurrentCardOpenBlocked(id, board, optimisticFocus)
    ) {
      return
    }
    void openCardFromPanel(id, () => orca.plugin.request('card.open', { id }))
  } else if (action === 'toggle-detail') {
    ev.stopPropagation()
    void toggleDetail(id)
  } else if (action === 'toggle-ctx') {
    if (collapsedContextIds.has(id)) collapsedContextIds.delete(id)
    else collapsedContextIds.add(id)
    renderReviewView({ forceCardId: id })
  } else if (action === 'open-reply') {
    openReplyCardId = openReplyCardId === id ? null : id
    if (openReplyCardId !== id) replyFieldErrors.delete(id)
    renderReviewView({ forceCardId: id })
    const ta = reviewListEl.querySelector<HTMLTextAreaElement>(`[data-reply-input="${CSS.escape(id)}"]`)
    ta?.focus()
  } else if (action === 'close-reply') {
    openReplyCardId = null
    replyFieldErrors.delete(id)
    renderReviewView({ forceCardId: id })
  } else if (action === 'submit-reply') {
    ev.stopPropagation()
    if ((btn as HTMLButtonElement).disabled || busyIds.has(id) || !hasNonEmptyReplyDraft(replyDrafts.get(id))) return
    submitReplyComposer(id, 'reply')
  } else if (action === 'answer-option') {
    const answer = btn.dataset.answer || ''
    if (!answer) return
    const delivery = prepareNeedsYouDelivery(id)
    if (!delivery) return
    void runCardAction(
      id,
      async () => {
        const raw = await orca.plugin.request('item.answer', { id, answer, delivery })
        return handleNeedsYouAnswerResult(id, raw)
      },
      undefined,
      { consumeReviewAction: isReviewConsumingAction(action) }
    )
  } else if (action === 'select-item-option') {
    const qIdx = Number(btn.dataset.qIdx)
    const oIdx = Number(btn.dataset.oIdx)
    const card = board?.cards.find((c) => c.id === id)
    const q = Number.isInteger(qIdx) ? card?.itemQuestions?.[qIdx] : undefined
    if (!q || !Number.isInteger(oIdx)) return
    questionFieldErrors.delete(id)
    selectPresetOption(questionDrafts, id, q, qIdx, oIdx)
    renderReviewView({ forceCardId: id })
  } else if (action === 'select-item-other') {
    const qIdx = Number(btn.dataset.qIdx)
    const card = board?.cards.find((c) => c.id === id)
    const q = Number.isInteger(qIdx) ? card?.itemQuestions?.[qIdx] : undefined
    if (!q) return
    questionFieldErrors.delete(id)
    const nextState = toggleOtherOption(questionDrafts, id, q, qIdx)
    renderReviewView({ forceCardId: id })
    if (nextState.otherSelected) {
      focusOtherInput(id, qIdx)
    }
  } else if (action === 'submit-item-selections') {
    submitCardQuestionAnswers(id)
  } else if (action === 'submit-item-answer') {
    submitReplyComposer(id, 'decision')
  }
})

reviewListEl.addEventListener('change', (ev) => {
  const target = ev.target as HTMLSelectElement | null
  const action = target?.dataset?.action
  const id = target?.dataset?.id || target?.dataset?.cardId || ''
  if (!action || !id) return
  if (action === 'ny-route-chat') {
    ev.stopPropagation()
    const card = board?.cards.find((c) => c.id === id)
    const route = getEffectiveNeedsYouRoute(card)
    if (!route || route.kind !== 'reroute_required') return
    needsYouRouteDrafts.set(id, selectNeedsYouLiveChat(getSyncedNeedsYouRouteDraft(id, route), route, target.value))
    renderReviewView({ forceCardId: id })
    return
  }
  if (action === 'ny-relay-agent') {
    ev.stopPropagation()
    const card = board?.cards.find((c) => c.id === id)
    const route = getEffectiveNeedsYouRoute(card)
    if (!route || route.kind !== 'reroute_required') return
    needsYouRouteDrafts.set(id, chooseNeedsYouRelayAgent(getSyncedNeedsYouRouteDraft(id, route), target.value))
    renderReviewView({ forceCardId: id })
    return
  }
  if (action === 'ny-relay-model') {
    ev.stopPropagation()
    const card = board?.cards.find((c) => c.id === id)
    const route = getEffectiveNeedsYouRoute(card)
    if (!route || route.kind !== 'reroute_required') return
    needsYouRouteDrafts.set(id, chooseNeedsYouRelayModel(getSyncedNeedsYouRouteDraft(id, route), target.value))
    renderReviewView({ forceCardId: id })
  }
})

batchRelayRootEl?.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]')
  if (!target) return
  const action = target.dataset.action
  if (action === 'batch-relay-close') {
    if (batchRelayState.submitting) return
    latestRequests.invalidate('batch-relay-opts')
    batchRelayState = closeBatchRelayDrawer(batchRelayState)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-mode') {
    const mode = target.dataset.mode === 'resume' ? 'resume' : 'relay'
    batchRelayState = setBatchRelayMode(batchRelayState, mode)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-filter') {
    const filter = target.dataset.filter === 'quota' ? 'quota' : 'all'
    batchRelayState = setBatchRelayFilter(batchRelayState, filter)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-picker-toggle') {
    const willOpen = !batchRelayState.pickerExpanded
    batchRelayState = toggleBatchRelayPicker(batchRelayState)
    renderBatchRelayDrawerRoot(willOpen)
    return
  }
  if (action === 'batch-relay-tree-expand') {
    ev.preventDefault()
    ev.stopPropagation()
    const treeId = target.dataset.treeId || ''
    if (!treeId) return
    batchRelayState = toggleBatchRelayTreeExpand(batchRelayState, treeId)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-select-all') {
    batchRelayState = selectAllBatchRelayItems(batchRelayState, getCurrentBatchRelayPlan())
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-select-recommended') {
    batchRelayState = selectRecommendedBatchRelayItems(batchRelayState, getCurrentBatchRelayPlan())
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-clear') {
    batchRelayState = clearBatchRelaySelection(batchRelayState)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-agent') {
    const agentId = target.dataset.agent || ''
    if (!agentId) return
    batchRelayState = chooseBatchRelayAgent(batchRelayState, agentId)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-model') {
    const modelId = target.dataset.model || ''
    const agentId = target.dataset.agent || undefined
    if (!modelId) return
    batchRelayState = chooseBatchRelayModel(batchRelayState, modelId, agentId)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-effort') {
    const effort = target.dataset.effort || ''
    if (!effort) return
    batchRelayState = chooseBatchRelayEffort(batchRelayState, effort)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-submit') {
    void submitBatchRelay()
    return
  }
  if (action === 'batch-relay-retry-failed') {
    batchRelayState = selectFailedBatchRelayItems(batchRelayState)
    renderBatchRelayDrawerRoot()
    void submitBatchRelay()
  }
})

batchRelayRootEl?.addEventListener('change', (ev) => {
  const target = ev.target as HTMLInputElement | HTMLSelectElement | null
  const action = target?.dataset?.action
  if (!action) return
  if (action === 'batch-relay-toggle') {
    const cardId = target.dataset.id || target.dataset.cardId || ''
    if (!cardId) return
    batchRelayState = toggleBatchRelayItem(batchRelayState, cardId, getCurrentBatchRelayPlan())
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-group-toggle') {
    const groupId = target.dataset.groupId || ''
    if (!groupId) return
    batchRelayState = toggleBatchRelayGroup(batchRelayState, groupId, getCurrentBatchRelayPlan())
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-dismiss-notices') {
    batchRelayState = toggleBatchRelayDismissNotices(batchRelayState)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-agent') {
    batchRelayState = chooseBatchRelayAgent(batchRelayState, target.value)
    renderBatchRelayDrawerRoot()
    return
  }
  if (action === 'batch-relay-model') {
    batchRelayState = chooseBatchRelayModel(batchRelayState, target.value)
    renderBatchRelayDrawerRoot()
  }
})

batchRelayRootEl?.addEventListener('input', (ev) => {
  const target = ev.target as HTMLInputElement | null
  if (!target || !target.hasAttribute('data-br-search')) return
  batchRelayState = setBatchRelayPickerQuery(batchRelayState, target.value)
  const listsEl = batchRelayRootEl.querySelector<HTMLElement>('[data-br-picker-lists="1"]')
  if (listsEl) {
    listsEl.innerHTML = renderBatchRelayPickerLists(batchRelayState, Date.now(), t)
  }
})

resumeSwitcherRootEl?.addEventListener('click', (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]')
  if (!target) return
  const action = target.dataset.action
  const id = target.dataset.id || switcher?.cardId || ''
  if (action === 'rs-cancel') {
    ev.stopPropagation()
    if (switcher && switcher.phase !== 'submitting') closeSwitcher()
    return
  }
  if (action === 'rs-confirm') {
    ev.stopPropagation()
    if (id) void confirmSwitcher(id)
    return
  }
  if (action === 'rs-agent' || action === 'rs-model' || action === 'rs-effort') {
    ev.stopPropagation()
    if (!switcher || switcher.cardId !== id || switcher.phase !== 'ready') return
    if (target.getAttribute('aria-disabled') === 'true') return
    if (action === 'rs-agent') updateSwitcher(chooseSwitcherAgent(switcher, target.dataset.agent || ''))
    else if (action === 'rs-model') {
      updateSwitcher(chooseSwitcherModel({ ...switcher, query: '' }, target.dataset.agent || '', target.dataset.model || ''))
    } else updateSwitcher(chooseSwitcherEffort(switcher, target.dataset.effort || ''))
  }
})

resumeSwitcherRootEl?.addEventListener('input', (ev) => {
  const rsInput = (ev.target as HTMLElement).closest<HTMLInputElement>('[data-rs-search]')
  if (!rsInput?.dataset.rsSearch) return
  if (switcher && switcher.cardId === rsInput.dataset.rsSearch) {
    switcher = setSwitcherQuery(switcher, rsInput.value)
    // Patch only the lists subtree so the search input keeps focus and caret position.
    const listsEl = rsInput.closest('.rs-panel')?.querySelector<HTMLElement>('[data-rs-lists]')
    if (listsEl) listsEl.innerHTML = renderSwitcherLists(switcher, Date.now())
  }
})

resumeSwitcherRootEl?.addEventListener('keydown', (ev) => {
  const sliderEl = (ev.target as HTMLElement).closest<HTMLElement>('[data-rs-slider]')
  if (sliderEl && switcher && switcher.cardId === sliderEl.dataset.rsSlider && switcher.phase === 'ready') {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }
    if (ev.key in step) {
      ev.preventDefault()
      switcher = stepEffort(switcher, step[ev.key])
      paintSwitcherEffort(sliderEl, switcher)
      return
    }
    if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault()
      const count = selectedSwitcherModel(switcher)?.efforts.length ?? 0
      switcher = stepEffort(switcher, ev.key === 'Home' ? 0 : count - 1, true)
      paintSwitcherEffort(sliderEl, switcher)
    }
  }
})

resumeSwitcherRootEl?.addEventListener('pointerdown', (ev) => {
  const sliderEl = (ev.target as HTMLElement).closest<HTMLElement>('[data-rs-slider]')
  if (!sliderEl || ev.button !== 0) return
  ev.preventDefault()
  sliderEl.focus({ preventScroll: true })
  try {
    sliderEl.setPointerCapture(ev.pointerId)
  } catch {
    // Pointer capture is best-effort; click-to-set still works.
  }
  sliderEl.classList.add('is-dragging')
  applySwitcherSliderPointer(sliderEl, ev.clientX)
})

resumeSwitcherRootEl?.addEventListener('pointermove', (ev) => {
  const sliderEl = (ev.target as HTMLElement).closest<HTMLElement>('[data-rs-slider]')
  if (sliderEl?.hasPointerCapture?.(ev.pointerId)) applySwitcherSliderPointer(sliderEl, ev.clientX)
})
resumeSwitcherRootEl?.addEventListener('pointerup', endSwitcherSliderDrag)
resumeSwitcherRootEl?.addEventListener('pointercancel', endSwitcherSliderDrag)

window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && switcher && switcher.phase !== 'submitting') {
    ev.preventDefault()
    closeSwitcher()
    return
  }
  if (ev.key === 'Escape' && batchRelayState.open && !batchRelayState.submitting) {
    latestRequests.invalidate('batch-relay-opts')
    batchRelayState = closeBatchRelayDrawer(batchRelayState)
    renderBatchRelayDrawerRoot()
  }
})

// Delegated interactions for Worklog list
async function openWorklogEntryFromPanel(entryId: string): Promise<void> {
  await submitGuard.run(`wl-open:${entryId}`, async () => {
    const res = await orca.plugin.request('worklog.openSession', { entryId })
    if (!res.ok) pushToast(res.message || t('toast.openSessionFailed'), { tone: 'danger' })
    else if (res.message) pushToast(res.message, { tone: 'success', ttlMs: 2200 })
  })
}

worklogListEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (btn) {
    if (btn.dataset.action === 'open-hub-worklog') {
      await openHub('worklog')
      return
    }
    if (btn.dataset.action === 'wl-toggle-children' && btn.dataset.id) {
      if (expandedWlChildrenIds.has(btn.dataset.id)) expandedWlChildrenIds.delete(btn.dataset.id)
      else expandedWlChildrenIds.add(btn.dataset.id)
      renderWorklogView()
      return
    }
    if (btn.dataset.action === 'wl-open' && btn.dataset.id) {
      ev.stopPropagation()
      await openWorklogEntryFromPanel(btn.dataset.id)
    }
    return
  }
  const subRow = (ev.target as HTMLElement).closest<HTMLElement>('[data-wl-sub-open]')
  const subId = (subRow?.dataset.wlSubOpen || '').trim()
  if (!subRow || !subId) return
  if ((ev.target as HTMLElement).closest('button, a, input, textarea, select')) return
  if (hasNonEmptySelection(window.getSelection())) return
  ev.stopPropagation()
  await openWorklogEntryFromPanel(subId)
})

worklogListEl.addEventListener('keydown', (ev) => {
  if ((ev.key !== 'Enter' && ev.key !== ' ') || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return
  const target = ev.target as HTMLElement | null
  const subId = (target?.dataset?.wlSubOpen || '').trim()
  if (!subId) return
  ev.preventDefault()
  ev.stopPropagation()
  void openWorklogEntryFromPanel(subId)
})

// Delegated interactions for Todo list
todoListEl.addEventListener('change', (ev) => {
  const sel = ev.target as HTMLSelectElement
  if (sel.dataset.dispatchWs) {
    const id = sel.dataset.dispatchWs
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, workspaceId: sel.value })
    if (todoDispatchErrors.has(id)) {
      todoDispatchErrors.delete(id)
      renderTodoView()
    }
  } else if (sel.dataset.dispatchAgent) {
    const id = sel.dataset.dispatchAgent
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, agent: sel.value })
  }
})

todoSubbarHostEl?.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (btn?.dataset.action === 'open-hub-todos') {
    await openHub('todos')
  }
})

todoListEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-action]')
  if (!btn) return
  const action = btn.dataset.action
  const id = btn.dataset.id || ''

  if (action === 'open-hub-todos') {
    await openHub('todos')
    return
  }
  if (!id || !todos) return
  const item = todos.items.find((tItem) => tItem.id === id)
  if (!item) return

  if (action === 'todo-cycle-prio') {
    const nextPrio = (btn.dataset.priority || 'medium') as 'high' | 'medium' | 'low'
    await runOptimisticTodoAction(
      id,
      { type: 'priority', id, priority: nextPrio, at: Date.now() },
      () => orca.plugin.request('todo.update', { id, priority: nextPrio })
    )
  } else if (action === 'todo-toggle-done') {
    const nextStatus = item.status === 'done' ? 'todo' : 'done'
    await runOptimisticTodoAction(
      id,
      { type: 'status', id, status: nextStatus, at: Date.now() },
      () => orca.plugin.request('todo.update', { id, status: nextStatus })
    )
  } else if (action === 'todo-delete') {
    await runOptimisticTodoAction(
      id,
      { type: 'delete', id },
      () => orca.plugin.request('todo.delete', { id })
    )
  } else if (action === 'todo-dispatch-toggle') {
    openDispatchTodoId = openDispatchTodoId === id ? null : id
    todoDispatchErrors.delete(id)
    renderTodoView()
  } else if (action === 'todo-dispatch-run') {
    const wsEl = todoListEl.querySelector<HTMLSelectElement>(`[data-dispatch-ws="${CSS.escape(id)}"]`)
    const agEl = todoListEl.querySelector<HTMLSelectElement>(`[data-dispatch-agent="${CSS.escape(id)}"]`)
    const workspaceId = wsEl?.value || item.workspaceId || todos.workspaces[0]?.id || ''
    const agent = agEl?.value || item.linkedAgent || todos.agents[0] || 'antigravity'
    const wsValidation = validateTodoWorkspace(workspaceId)
    if (!wsValidation.ok) {
      todoDispatchErrors.set(id, wsValidation.message)
      renderTodoView()
      todoListEl.querySelector<HTMLSelectElement>(`[data-dispatch-ws="${CSS.escape(id)}"]`)?.focus()
      return
    }
    todoDispatchErrors.delete(id)
    await submitGuard.run(`todo-dispatch:${id}`, async () => {
      busyIds.add(id)
      renderTodoView()
      try {
        const res = await orca.plugin.request('todo.dispatch', { id, workspaceId: wsValidation.value, agent })
        if (res.snapshot) setBaseTodos(res.snapshot)
        if (res.ok) {
          openDispatchTodoId = null
          pushToast(res.message || t('toast.todoDispatched'), { tone: 'success' })
        } else {
          pushToast(res.message || t('toast.dispatchFailed'), { tone: 'danger' })
        }
      } finally {
        busyIds.delete(id)
        renderTodoView()
      }
    })
  }
})

// --- Instant Floating Tooltip for Truncated Card Titles (320px boundary-aware, 0px layout shift) ---
const titleTooltipEl = document.createElement('div')
titleTooltipEl.className = 'title-tooltip'
titleTooltipEl.setAttribute('role', 'tooltip')
titleTooltipEl.setAttribute('aria-hidden', 'true')
document.body.appendChild(titleTooltipEl)

let tooltipTimer: number | null = null
let tooltipAnchorEl: HTMLElement | null = null
let lastTooltipHiddenAt = 0

function hideTitleTooltip(): void {
  if (tooltipTimer !== null) {
    window.clearTimeout(tooltipTimer)
    tooltipTimer = null
  }
  if (tooltipAnchorEl && titleTooltipEl.classList.contains('is-visible')) {
    lastTooltipHiddenAt = Date.now()
  }
  tooltipAnchorEl = null
  titleTooltipEl.classList.remove('is-visible', 'is-instant')
  titleTooltipEl.setAttribute('aria-hidden', 'true')
}

function isTitleElementTruncated(el: HTMLElement): boolean {
  const textEl = el.querySelector<HTMLElement>('.title-text') ?? el
  return textEl.scrollWidth > textEl.clientWidth + 1 || textEl.scrollHeight > textEl.clientHeight + 1
}

function showTitleTooltipFor(el: HTMLElement, instant = false): void {
  const hoverTip = (el.dataset.hoverTooltip || '').trim()
  const full = hoverTip || (el.dataset.fullTitle || '').trim()
  if (!full || el.classList.contains('is-retitling') || el.classList.contains('is-editing')) return
  if (!hoverTip && !isTitleElementTruncated(el)) return

  tooltipAnchorEl = el
  titleTooltipEl.textContent = full
  titleTooltipEl.style.left = '-9999px'
  titleTooltipEl.style.top = '-9999px'
  titleTooltipEl.classList.toggle('is-instant', instant)
  titleTooltipEl.classList.add('is-visible')
  titleTooltipEl.setAttribute('aria-hidden', 'false')

  const anchorRect = el.getBoundingClientRect()
  const tipRect = titleTooltipEl.getBoundingClientRect()
  const pos = computeTitleTooltipPosition({
    anchorLeft: anchorRect.left,
    anchorTop: anchorRect.top,
    anchorBottom: anchorRect.bottom,
    tipWidth: tipRect.width,
    tipHeight: tipRect.height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    margin: 8,
    gap: 8
  })
  titleTooltipEl.style.left = `${pos.left}px`
  titleTooltipEl.style.top = `${pos.top}px`
}

document.addEventListener('pointerover', (ev) => {
  const rawEl = ev.target as HTMLElement | null
  if (rawEl?.closest('.card-title-edit-btn, [data-rename-input]')) {
    if (tooltipAnchorEl) hideTitleTooltip()
    return
  }
  const target = rawEl?.closest<HTMLElement>('[data-hover-tooltip], [data-full-title]')
  if (!target || target.classList.contains('is-retitling') || target.classList.contains('is-editing')) {
    if (tooltipAnchorEl) hideTitleTooltip()
    return
  }
  if (target === tooltipAnchorEl) return
  const wasVisible = titleTooltipEl.classList.contains('is-visible')
  hideTitleTooltip()
  const delayMs = resolveTooltipOpenDelayMs(wasVisible, lastTooltipHiddenAt, Date.now())
  if (delayMs === 0) {
    showTitleTooltipFor(target, true)
    return
  }
  tooltipTimer = window.setTimeout(() => {
    tooltipTimer = null
    if (!document.contains(target) || target.classList.contains('is-retitling') || target.classList.contains('is-editing')) return
    showTitleTooltipFor(target, false)
  }, delayMs)
})

document.addEventListener('pointerout', (ev) => {
  const from = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-hover-tooltip], [data-full-title]')
  if (!from) return
  const related = (ev.relatedTarget as HTMLElement | null)?.closest<HTMLElement>('[data-hover-tooltip], [data-full-title]')
  if (related === from) return
  hideTitleTooltip()
})

document.addEventListener('pointerdown', hideTitleTooltip, true)
document.addEventListener('scroll', hideTitleTooltip, true)
window.addEventListener('blur', hideTitleTooltip)

// Live 1s duration tick for working cards without re-rendering the entire DOM.
window.setInterval(() => {
  if (activeMode !== 'review' || activeTab !== 'working' || document.hidden) return
  refreshLiveWorkingDurations()
}, 1000)

// --- Bootstrap & Subscriptions ---
function applyTheme(scheme: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', scheme === 'dark')
  document.documentElement.classList.toggle('light', scheme === 'light')
}

async function boot(): Promise<void> {
  // 1. Restore saved language, last manually selected tab, and persisted view cache (~0.5ms).
  try {
    const [
      savedLangRaw,
      savedTabRaw,
      savedRunningViewRaw,
      savedCollapsedParentsRaw,
      savedCollapsedProgressRaw,
      cached
    ] = (await Promise.all([
      orca.storage.get(LANGUAGE_STORAGE_KEY).catch(() => null),
      orca.storage.get(ACTIVE_TAB_PREF_KEY).catch(() => null),
      orca.storage.get(RUNNING_VIEW_MODE_PREF_KEY).catch(() => null),
      orca.storage.get(WORKING_COLLAPSED_PARENTS_PREF_KEY).catch(() => null),
      orca.storage.get(WORKING_COLLAPSED_PROGRESS_PREF_KEY).catch(() => null),
      orca.storage.get(VIEW_CACHE_KEY).catch(() => null)
    ])) as [unknown, unknown, unknown, unknown, unknown, BoardSnapshot | null]
    const initialLocale = normalizeLocale(savedLangRaw ?? cached?.settings?.language)
    applyLocale(initialLocale, false)
    const restoredTab = resolveRestoredReviewTab(savedTabRaw)
    if (restoredTab && !userPickedTabManually) {
      activeTab = restoredTab.tab
      if (restoredTab.openSnoozedSubView) {
        pendingSubView = 'snoozed'
      }
      if (restoredTab.migratedFromLegacy) {
        void orca.storage.set(ACTIVE_TAB_PREF_KEY, 'review').catch(() => undefined)
      }
    }
    if (savedRunningViewRaw && !userPickedRunningViewManually) {
      runningViewMode = normalizeRunningViewMode(savedRunningViewRaw)
    }
    for (const collapsedId of normalizeCollapsedWorkingParentIds(savedCollapsedParentsRaw)) {
      collapsedWorkingParentIds.add(collapsedId)
    }
    for (const collapsedId of normalizeCollapsedWorkingProgressIds(savedCollapsedProgressRaw)) {
      collapsedWorkingProgressIds.add(collapsedId)
    }
    hydrateCollapsedWorkingTaskSteps(collapsedWorkingProgressIds, taskStepsOpenOverride)
    const sanitizedCached = sanitizeCachedBoardSnapshot(cached)
    if (sanitizedCached) {
      for (const activeId of collectActiveWorkingProgressIds(sanitizedCached.workingTree, sanitizedCached.cards)) {
        knownWorkingProgressIds.add(activeId)
      }
      setBaseBoard({ ...sanitizedCached, focusedSessionId: null })
      if (sanitizedCached.settings.workspaceScope === 'focused' && sanitizedCached.focusedWorkspace) {
        workspaceFilter = sanitizedCached.focusedWorkspace
      }
      renderActiveMode()
    } else {
      renderActiveMode()
    }
  } catch {
    applyLocale('en', false)
  }

  // 2. Subscribe to live worker pushes, language updates & theme changes.
  orca.on('theme', ({ colorScheme }) => applyTheme(colorScheme))

  orca.plugin.on('language.changed', ({ language }) => {
    applyLocale(normalizeLocale(language))
  })

  orca.plugin.on('board.changed', (next: BoardSnapshot) => {
    latestRequests.invalidate('board.refresh')
    setBaseBoard(next)
    pruneStaleCollapsedWorkingParents(next)
    pruneStaleWorkingProgressStates(next)
    if (next.settings?.language) {
      const nextLoc = normalizeLocale(next.settings.language)
      if (nextLoc !== getLocale()) {
        applyLocale(nextLoc)
      }
    }
    syncOptimisticFocusFromSnapshot(next)
    if (next.error) {
      pushToast(next.error, { tone: 'danger', replaceId: 'board-err', ttlMs: 6000 })
    } else {
      dismissToast('board-err')
    }
    const wasBootHydrating = isBootHydrating
    if (wasBootHydrating) {
      isBootHydrating = false
      isInitialLiveRender = true
    }
    try {
      if (activeMode === 'review') {
        renderReviewView()
      } else {
        updateTabOdometers(getFilteredCards())
      }
    } finally {
      if (wasBootHydrating) {
        isInitialLiveRender = false
      }
    }
    if (searchQuery.trim()) {
      searchDebouncer.schedule(searchQuery, triggerBoardSearchRpc)
    }
  })

  orca.plugin.on('worklog.changed', (next: WorklogSnapshot) => {
    latestRequests.invalidate('worklog.load')
    worklog = next
    if (activeMode === 'worklog') renderWorklogView()
  })

  orca.plugin.on('todo.changed', (next: TodoSnapshot) => {
    latestRequests.invalidate('todos.load')
    setBaseTodos(next)
    if (activeMode === 'todos') renderTodoView()
  })

  orca.plugin.on('resume.catalogUpdated', ({ agents }) => {
    applyPushedResumeCatalog(agents)
  })

  orca.plugin.on('batchRelay.progress', (ev) => {
    if (!batchRelayState.open || !batchRelayState.submitting) return
    batchRelayState = applyBatchRelayProgress(batchRelayState, ev)
    renderBatchRelayDrawerRoot()
  })

  // Keep inline `... 展开全部` truncation pixel-accurate when sidebar width or viewport height changes
  // using ONE shared ResizeObserver on the list container (never per-card observers).
  if (typeof ResizeObserver !== 'undefined') {
    let inlineResizeRaf = 0
    let lastObservedWidth = Math.round(reviewListEl.clientWidth)
    let lastObservedHeight = Math.round(reviewListEl.clientHeight)
    const inlineResizeObserver = new ResizeObserver(() => {
      if (inlineResizeRaf) return
      inlineResizeRaf = window.requestAnimationFrame(() => {
        inlineResizeRaf = 0
        if (activeMode !== 'review' || document.hidden) return
        const nextWidth = Math.round(reviewListEl.clientWidth)
        const nextHeight = Math.round(reviewListEl.clientHeight)
        const widthChanged = nextWidth > 0 && nextWidth !== lastObservedWidth
        const heightChanged = nextHeight > 0 && nextHeight !== lastObservedHeight
        if (!widthChanged && !heightChanged) return
        if (nextWidth > 0) {
          lastObservedWidth = nextWidth
          lastKnownListWidth = nextWidth
        }
        if (nextHeight > 0) {
          lastObservedHeight = nextHeight
        }
        if (widthChanged) {
          layoutCardInlineExpands(reviewListEl)
          if (activeVirtualSession) {
            const layoutKey = `${activeVirtualSession.listKey}:${getDensity()}:${lastKnownListWidth}`
            virtualListEngine.setItems(
              activeVirtualSession.cards.map((c) => c.id),
              {
                estimatedItemHeight: activeVirtualSession.estimatedItemHeight,
                gap: activeVirtualSession.gap,
                layoutKey
              }
            )
            paintVirtualWindow(activeVirtualSession, { forceRepaint: true })
          }
        } else if (heightChanged && activeVirtualSession) {
          paintVirtualWindow(activeVirtualSession)
        }
      })
    })
    inlineResizeObserver.observe(reviewListEl)
  }

  bindWindowActivityClass(document, window)

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && board) {
      updateTabOdometers(getFilteredCards())
      if (activeMode === 'review') {
        layoutCardInlineExpands(reviewListEl)
      }
    }
    void orca.plugin.request('panel.visibility', { visible: !document.hidden, forceRefresh: !document.hidden }).catch(() => undefined)
  })

  window.addEventListener('focus', () => {
    if (!document.hidden) {
      if (board) updateTabOdometers(getFilteredCards())
      void orca.plugin.request('panel.visibility', { visible: true, forceRefresh: true }).catch(() => undefined)
    }
  })

  // Lightweight throttled active-tab sync when pointer enters the panel after switching native chat tabs.
  let lastPointerSyncAt = 0
  document.addEventListener('pointerenter', () => {
    if (document.hidden || quotingCardIds.size > 0) return
    const now = Date.now()
    if (now - lastPointerSyncAt < 1000) return
    lastPointerSyncAt = now
    void orca.plugin.request('panel.syncActiveChat', { force: false }).catch(() => undefined)
  })

  // 3. Initial live fetch.
  try {
    const req = latestRequests.next('board.refresh')
    const snap = await orca.plugin.request('board.get', { refresh: false })
    if (req.isCurrent()) {
      // Transition from cached boot hydration to the initial live snapshot:
      // `isInitialLiveRender` keeps historical unread diffs & cache->live Done jumps suppressed
      // while allowing empty regular Pending (`review === 0 && working > 0`) to auto-switch to Working.
      setBaseBoard(snap)
      if (snap.settings?.language) {
        applyLocale(normalizeLocale(snap.settings.language))
      }
      syncOptimisticFocusFromSnapshot(snap)
      if (snap.settings.workspaceScope === 'focused' && snap.focusedWorkspace && workspaceFilter === '__all__') {
        workspaceFilter = snap.focusedWorkspace
      }
      const wasBootHydrating = isBootHydrating
      if (wasBootHydrating) {
        isBootHydrating = false
        isInitialLiveRender = true
      }
      try {
        renderActiveMode()
      } finally {
        if (wasBootHydrating) {
          isInitialLiveRender = false
        }
      }
    }
  } catch (err) {
    isBootHydrating = false
    isInitialLiveRender = false
    pushToast(t('panel.review.initFailed', { error: (err as Error).message }), { tone: 'danger' })
  }

  void orca.plugin.request('panel.visibility', { visible: !document.hidden }).catch(() => undefined)
  if (!document.hidden) {
    void orca.plugin.request('panel.syncActiveChat', { force: true }).catch(() => undefined)
  }
}

void boot()
