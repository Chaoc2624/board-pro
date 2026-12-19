// Pure decision helpers for Review sidebar tab persistence, controlled transitions, and incremental list-row identity.
import type { ReviewBucket, ReviewCard } from '../protocol'

export type ReviewSidebarMode = 'review' | 'worklog' | 'todos'

/** Top-level tabs visible in the slim 3-tab bar (`Snoozed` lives inside Pending's subbar). */
export type TopReviewTab = 'review' | 'working' | 'done'

export interface RestoredReviewTab {
  tab: TopReviewTab
  openSnoozedSubView: boolean
  migratedFromLegacy: boolean
}

/** Persisted storage key remembering the user's last manually selected Review bucket tab. */
export const ACTIVE_TAB_PREF_KEY = 'board-active-tab-v1'

const VALID_TOP_REVIEW_TABS = new Set<TopReviewTab>(['review', 'working', 'done'])

/**
 * Resolves a persisted tab preference loaded from `orca.storage`.
 * Legacy `'snoozed'` values from pre-v0.10.2 are seamlessly migrated to `tab: 'review'`
 * with `openSnoozedSubView: true` so cold boots never blank-screen or error.
 */
export function resolveRestoredReviewTab(raw: unknown): RestoredReviewTab | null {
  if (typeof raw !== 'string') return null
  if (VALID_TOP_REVIEW_TABS.has(raw as TopReviewTab)) {
    return { tab: raw as TopReviewTab, openSnoozedSubView: false, migratedFromLegacy: false }
  }
  if (raw === 'snoozed') {
    return { tab: 'review', openSnoozedSubView: true, migratedFromLegacy: true }
  }
  return null
}

/** Validates a persisted tab preference loaded from `orca.storage` into a valid top-level tab. */
export function normalizeSavedReviewTab(raw: unknown): TopReviewTab | null {
  return resolveRestoredReviewTab(raw)?.tab ?? null
}

export interface CardRowElementLike {
  dataset?: { cardId?: string }
  querySelector?: (selector: string) => { dataset?: { cardId?: string } } | null
}

/**
 * Extracts the card ID from a direct child row inside `#review-list`:
 * - Top-level `<article data-card-id="...">` rows (standard cards)
 * - Wrapper `<div class="subtask-row">...<article data-card-id="...">` rows (working subtasks)
 * Returning the stable card ID allows incremental DOM reuse without tearing down subtask rows on every poll.
 */
export function resolveCardListRowId(el: CardRowElementLike | null | undefined): string | null {
  if (!el) return null
  const direct = el.dataset?.cardId?.trim()
  if (direct) return direct
  const nested = el.querySelector?.('article[data-card-id]')?.dataset?.cardId?.trim()
  return nested || null
}

/** Actions performed on the Review tab that consume or dismiss pending review items. */
export const REVIEW_CONSUMING_ACTIONS = new Set<string>([
  'answer-item',
  'answer-option',
  'submit-item-selections',
  'submit-item-answer',
  'submit-reply',
  'complete',
  'snooze',
  'clear-non-blocking',
  'resume'
])

export function isReviewConsumingAction(action: string | null | undefined): boolean {
  return Boolean(action && REVIEW_CONSUMING_ACTIONS.has(action))
}

export interface AutoSwitchFromEmptyReviewInput {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  searchQuery: string
  prevReviewCount: number | null
  nextReviewCount: number
  workingCount: number
  justConsumedReviewAction?: boolean
  /** True when the active workspace filter changed in this render cycle (do not auto-jump on filter switch). */
  workspaceFilterChanged?: boolean
}

/**
 * Returns true when the Review (`review`) tab transitions live from `> 0` to `0` while Working (`working`) has items.
 * Never triggers on static empty tabs (`prevReviewCount === null || prevReviewCount <= 0`) or context/filter changes.
 */
export function shouldAutoSwitchFromEmptyReview(input: AutoSwitchFromEmptyReviewInput): boolean {
  return (
    resolveEmptyTabAutoSwitch({
      activeMode: input.activeMode,
      activeTab: input.activeTab,
      prevReviewCount: input.prevReviewCount,
      nextReviewCount: input.nextReviewCount,
      prevWorkingCount: input.workingCount,
      nextWorkingCount: input.workingCount,
      contextChanged: Boolean(input.workspaceFilterChanged)
    }) === 'working'
  )
}

export interface AutoSwitchFromWorkingToUnreadInput {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  prevWorkingCount: number | null
  nextWorkingCount: number
  prevReviewCount: number | null
  nextReviewCount: number
  /** True when the tab, mode, workspace filter, or search query changed in this render cycle. */
  contextChanged?: boolean
}

/**
 * Automatically switches from Working (`working`) to Unread (`review`) ONLY on a live state transition:
 * - User is currently viewing the Review board's Working tab (`activeMode === 'review' && activeTab === 'working'`),
 * - Filter/tab/mode context did not change in this render cycle,
 * - Authoritative Working count drops from `> 0` to `0`, AND
 * - Authoritative Unread (`review`) count is `> 0`.
 *
 * Static empty states (e.g. manually clicking into an already-empty Working tab while Unread has items)
 * never bounce back because `prevWorkingCount` is either `null` (new context) or `0`.
 */
export function shouldAutoSwitchFromWorkingToUnread(input: AutoSwitchFromWorkingToUnreadInput): boolean {
  return (
    resolveEmptyTabAutoSwitch({
      activeMode: input.activeMode,
      activeTab: input.activeTab,
      prevReviewCount: input.prevReviewCount,
      nextReviewCount: input.nextReviewCount,
      prevWorkingCount: input.prevWorkingCount,
      nextWorkingCount: input.nextWorkingCount,
      contextChanged: input.contextChanged
    }) === 'review'
  )
}

export interface EmptyTabAutoSwitchInput {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  prevReviewCount: number | null
  nextReviewCount: number
  prevWorkingCount: number | null
  nextWorkingCount: number
  /** True when the tab, mode, workspace filter, or search query changed in this render cycle. */
  contextChanged?: boolean
  /**
   * True while an optimistic board mutation is still awaiting its authoritative worker response.
   * Jumping immediately to `'working'` is safe when `nextWorkingCount > 0`, whereas jumping to `'done'`
   * waits until the worker confirms `working === 0` so a live running session can never be skipped.
   */
  hasPendingOptimisticMutation?: boolean
  /**
   * Authoritative global working count across all workspaces/filters. When filtered view has `workingCount === 0`
   * while `globalWorkingCount > 0`, never auto-jump the entire board into `'done'` (Item #398 Root Cause 2).
   */
  globalWorkingCount?: number
}

/** Window (ms) during which an auto-entered `'done'` tab self-heals back to `'working'` or `'review'` if live items arrive. */
export const AUTO_DONE_SELF_HEAL_WINDOW_MS = 10_000

/**
 * Unified empty-tab auto-flow state machine (priority: `review` (Pending) > `working` (Running) > `done` (Done)).
 *
 * Strictly anti-disruption:
 * - Triggers ONLY at the exact moment the user's CURRENT tab drops live from `> 0` to `0` within the same context.
 * - Manually opening an already-empty tab (`prev === null` or `prev === 0`) or changing filters/search/mode
 *   NEVER bounces the user away.
 * - Priority matrix:
 *   - On `'review'` (`review: >0 -> 0`):
 *     - `nextWorkingCount > 0` -> `'working'`
 *     - `nextWorkingCount === 0` -> `null` while optimistic mutation is in flight or global working > 0, else `'done'`
 *   - On `'working'` (`working: >0 -> 0`):
 *     - `nextReviewCount > 0` -> `'review'`
 *     - `nextReviewCount === 0` -> `null` while optimistic mutation is in flight or global working > 0, else `'done'`
 *   - On `'snoozed'` or `'done'`, or outside `'review'` sidebar mode -> `null`.
 */
export function resolveEmptyTabAutoSwitch(input: EmptyTabAutoSwitchInput): ReviewBucket | null {
  if (input.activeMode !== 'review') return null
  if (input.contextChanged) return null

  const blockedByGlobalWorking =
    typeof input.globalWorkingCount === 'number' && input.globalWorkingCount > 0

  if (input.activeTab === 'review') {
    if (input.prevReviewCount === null || input.prevReviewCount <= 0 || input.nextReviewCount !== 0) {
      return null
    }
    if (input.nextWorkingCount > 0) return 'working'
    if (blockedByGlobalWorking) return null
    return input.hasPendingOptimisticMutation ? null : 'done'
  }

  if (input.activeTab === 'working') {
    if (input.prevWorkingCount === null || input.prevWorkingCount <= 0 || input.nextWorkingCount !== 0) {
      return null
    }
    if (input.nextReviewCount > 0) return 'review'
    if (blockedByGlobalWorking) return null
    return input.hasPendingOptimisticMutation ? null : 'done'
  }

  return null
}

export type PendingSubViewLike = 'all' | 'unread' | 'read' | 'snoozed'

/** Returns true when the active Pending sub-view hides unread cards (`'read'` or `'snoozed'`). */
export function isUnreadHiddenPendingSubView(subView: string | null | undefined): boolean {
  return subView === 'read' || subView === 'snoozed'
}

/** Collects IDs of all unread Pending cards (`bucket === 'review'` and not marked read). */
export function collectUnreadReviewCardIds(
  cards: readonly Pick<ReviewCard, 'id' | 'bucket' | 'reviewReadState' | 'attention'>[]
): string[] {
  const ids: string[] = []
  for (const card of cards) {
    if (card.bucket === 'review' && card.reviewReadState !== 'read' && card.attention !== 'read') {
      ids.push(card.id)
    }
  }
  return ids
}

export interface WorkingToUnreadObservation {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  /** Active sub-view inside the Pending (`review`) tab (`'all' | 'unread' | 'read' | 'snoozed'`). */
  pendingSubView?: PendingSubViewLike
  workspaceFilter: string
  searchQuery: string
  workingCount: number
  /** Active non-snoozed Pending count (`all = unread + read`; snoozed items MUST NEVER be counted here). */
  reviewCount: number
  /**
   * Authoritative IDs of currently unread Pending cards (`bucket === 'review' && reviewReadState !== 'read'`).
   * When omitted, new-unread-arrival edge detection is skipped (backwards compatible with count-only callers).
   */
  unreadCardIds?: readonly string[] | ReadonlySet<string>
  /** True while the user is filtering by a non-empty search query (suppresses auto-switches). */
  isSearchFiltering?: boolean
  /** True while an optimistic UI board mutation is awaiting authoritative worker confirmation. */
  hasPendingOptimisticMutation?: boolean
  /** True during cold-boot cached snapshot hydration before the first live `board.get` resolves (never auto-switches). */
  isHydrating?: boolean
  /**
   * True on the first live snapshot immediately after cold-boot cache hydration:
   * establishes the live unread baseline (so historical unread diffs never yank the user) and
   * prevents false cache->live jumps into `'done'`, while still allowing empty regular Pending
   * (`reviewCount === 0 && workingCount > 0`) to auto-switch into `'working'`.
   */
  isInitialLive?: boolean
  /** Authoritative global `workingTotal` (guards filtered views from falsely jumping to `'done'`). */
  globalWorkingCount?: number
  /** Current timestamp in ms (defaults to `Date.now()`; injectable for deterministic unit tests). */
  now?: number
}

export interface ManualTabPickOptions {
  targetTab?: TopReviewTab
  /** Current active non-snoozed Pending count at the moment of the manual click. */
  reviewCount?: number
}

export interface WorkingToUnreadAutoSwitchTracker {
  /**
   * Evaluates authoritative tab counts and unread card IDs and returns the target bucket (`'review' | 'working' | 'done'`)
   * according to priority:
   * 1. Strict edge-triggered new unread card arrival (when user is outside a visible unread view),
   * 2. 10s auto-entered `'done'` self-heal bounce back to `'review'` / `'working'`,
   * 3. Empty-tab flow: empty regular Pending (`reviewCount === 0`, snoozed excluded) with `workingCount > 0`
   *    auto-switches to `'working'` (including initial open/refresh/hydration unless manually held empty),
   *    followed by live `> 0 -> 0` flow (`review -> working -> done`).
   */
  observe(obs: WorkingToUnreadObservation): ReviewBucket | null
  /** Marks user-initiated unread IDs (e.g. `card.markUnread` / `unsnooze` / `reopen`) as observed to avoid self-triggered jumps. */
  acknowledgeUnreadIds(ids: Iterable<string>): void
  /** Clears auto-entered `'done'` self-heal state and records manual entry into an already-empty Pending tab. */
  markManualTabPick(opts?: ManualTabPickOptions): void
  /** Resets the stored baseline (e.g. when leaving review mode or when board snapshot is cleared). */
  reset(): void
}

export function createEmptyTabAutoSwitchTracker(): WorkingToUnreadAutoSwitchTracker {
  let lastContextKey: string | null = null
  let lastWorkspaceFilter: string | null = null
  let lastWorkingCount: number | null = null
  let lastReviewCount: number | null = null
  let autoEnteredDoneAt: number | null = null
  let autoEnteredDoneFilterKey: string | null = null
  let prevUnreadIds: Set<string> | null = null
  let lastUnreadFilterKey: string | null = null
  let manualEmptyReviewHold = false

  return {
    observe(obs: WorkingToUnreadObservation): ReviewBucket | null {
      const normalizedSearch = obs.searchQuery.trim()
      const filterKey = `${obs.activeMode}\0${obs.workspaceFilter}\0${normalizedSearch}`
      const contextKey = `${obs.activeMode}\0${obs.activeTab}\0${obs.workspaceFilter}\0${normalizedSearch}`
      const now = obs.now ?? Date.now()
      const hasPendingOptimisticMutation = Boolean(obs.hasPendingOptimisticMutation)
      const isSearchFiltering = obs.isSearchFiltering ?? normalizedSearch.length > 0
      const isInitialLive = Boolean(obs.isInitialLive)
      const nextUnreadSet = obs.unreadCardIds !== undefined ? new Set<string>(obs.unreadCardIds) : null
      const isRegularPendingView =
        obs.activeMode === 'review' &&
        obs.activeTab === 'review' &&
        obs.pendingSubView !== 'snoozed'

      const commitUnreadBaseline = (): void => {
        if (nextUnreadSet !== null) {
          prevUnreadIds = nextUnreadSet
          lastUnreadFilterKey = filterKey
        }
      }

      // Never trigger auto-switches while hydrating persisted boot cache before first live snapshot.
      if (obs.isHydrating) {
        lastContextKey = contextKey
        lastWorkspaceFilter = obs.workspaceFilter
        lastWorkingCount = obs.workingCount
        lastReviewCount = obs.reviewCount
        autoEnteredDoneAt = null
        autoEnteredDoneFilterKey = null
        commitUnreadBaseline()
        return null
      }

      // Switching the workspace filter onto an empty Pending scope is an explicit filter inspection —
      // hold the empty Pending tab instead of bouncing the user away.
      const workspaceFilterChanged =
        lastWorkspaceFilter !== null && lastWorkspaceFilter !== obs.workspaceFilter
      if (workspaceFilterChanged && isRegularPendingView && obs.reviewCount === 0) {
        manualEmptyReviewHold = true
      }

      // Reset manual empty-Pending hold once active Pending becomes non-empty again or user leaves regular Pending.
      if (obs.reviewCount > 0 || !isRegularPendingView) {
        manualEmptyReviewHold = false
      }

      // Priority 1 (Item #411): Strict edge-triggered new unread card arrival.
      // Requires an established live baseline in the same (mode, workspace, search) scope and suppresses while searching.
      let hasNewUnreadArrival = false
      if (
        !isInitialLive &&
        obs.activeMode === 'review' &&
        nextUnreadSet !== null &&
        prevUnreadIds !== null &&
        lastUnreadFilterKey === filterKey &&
        !isSearchFiltering
      ) {
        for (const id of nextUnreadSet) {
          if (!prevUnreadIds.has(id)) {
            hasNewUnreadArrival = true
            break
          }
        }
      }
      commitUnreadBaseline()

      if (hasNewUnreadArrival) {
        const isUnreadCurrentlyHidden =
          obs.activeTab !== 'review' || isUnreadHiddenPendingSubView(obs.pendingSubView)
        if (isUnreadCurrentlyHidden) {
          autoEnteredDoneAt = null
          autoEnteredDoneFilterKey = null
          manualEmptyReviewHold = false
          lastContextKey = `${obs.activeMode}\0review\0${obs.workspaceFilter}\0${normalizedSearch}`
          lastWorkspaceFilter = obs.workspaceFilter
          lastWorkingCount = obs.workingCount
          lastReviewCount = obs.reviewCount
          return 'review'
        }
      }

      // Priority 2 (Item #398 Root Cause 2): Break one-way deadlock — if we auto-entered `'done'` within the
      // self-heal window (and user has not manually clicked a tab or changed filters), immediately
      // bounce back to `'review'` or `'working'` as soon as authoritative live items appear.
      if (autoEnteredDoneAt !== null) {
        const withinWindow = now - autoEnteredDoneAt <= AUTO_DONE_SELF_HEAL_WINDOW_MS
        const sameScope = obs.activeTab === 'done' && obs.activeMode === 'review' && autoEnteredDoneFilterKey === filterKey
        if (!withinWindow || !sameScope) {
          autoEnteredDoneAt = null
          autoEnteredDoneFilterKey = null
        } else if (!hasPendingOptimisticMutation && !isSearchFiltering) {
          const healTarget: ReviewBucket | null =
            obs.reviewCount > 0 ? 'review' : obs.workingCount > 0 ? 'working' : null
          if (healTarget) {
            autoEnteredDoneAt = null
            autoEnteredDoneFilterKey = null
            lastContextKey = `${obs.activeMode}\0${healTarget}\0${obs.workspaceFilter}\0${normalizedSearch}`
            lastWorkspaceFilter = obs.workspaceFilter
            lastWorkingCount = obs.workingCount
            lastReviewCount = obs.reviewCount
            return healTarget
          }
        }
      }

      // Priority 3A: Empty regular Pending (`reviewCount === 0`; snoozed excluded) with active Working (`workingCount > 0`)
      // automatically switches to `'working'` — including initial open, refresh, hydration settle, live clearance,
      // or a new task starting while parked on an empty Pending tab — unless user is inside Snoozed sub-view,
      // actively searching, or manually clicked back into an already-empty Pending tab.
      if (
        isRegularPendingView &&
        !isSearchFiltering &&
        !manualEmptyReviewHold &&
        obs.reviewCount === 0 &&
        obs.workingCount > 0
      ) {
        autoEnteredDoneAt = null
        autoEnteredDoneFilterKey = null
        lastContextKey = `${obs.activeMode}\0working\0${obs.workspaceFilter}\0${normalizedSearch}`
        lastWorkspaceFilter = obs.workspaceFilter
        lastWorkingCount = obs.workingCount
        lastReviewCount = obs.reviewCount
        return 'working'
      }

      const contextChanged = isInitialLive || lastContextKey !== contextKey
      const prevReviewCount = contextChanged ? null : lastReviewCount
      const prevWorkingCount = contextChanged ? null : lastWorkingCount

      // Priority 3B: Active-tab live empty flow (`review -> working -> done`).
      // Suppressed during non-empty search filtering or on initial live hydration (never jump to `'done'` on boot).
      const target = isSearchFiltering
        ? null
        : resolveEmptyTabAutoSwitch({
            activeMode: obs.activeMode,
            activeTab: obs.activeTab,
            prevReviewCount,
            nextReviewCount: obs.reviewCount,
            prevWorkingCount,
            nextWorkingCount: obs.workingCount,
            contextChanged,
            hasPendingOptimisticMutation,
            globalWorkingCount: obs.globalWorkingCount
          })

      if (target && target !== obs.activeTab) {
        lastContextKey = `${obs.activeMode}\0${target}\0${obs.workspaceFilter}\0${normalizedSearch}`
        lastWorkspaceFilter = obs.workspaceFilter
        lastWorkingCount = obs.workingCount
        lastReviewCount = obs.reviewCount
        if (target === 'done') {
          autoEnteredDoneAt = now
          autoEnteredDoneFilterKey = filterKey
        } else {
          autoEnteredDoneAt = null
          autoEnteredDoneFilterKey = null
        }
        return target
      }

      // If an optimistic mutation tentatively emptied the active tab and we deferred switching to `done`
      // pending authoritative worker confirmation, freeze the pre-empty baseline so the settled snapshot
      // still sees the `> 0 -> 0` transition and routes cleanly to `working` or `done`.
      const deferredDoneOnOptimisticReview =
        !contextChanged &&
        hasPendingOptimisticMutation &&
        obs.activeMode === 'review' &&
        obs.activeTab === 'review' &&
        prevReviewCount !== null &&
        prevReviewCount > 0 &&
        obs.reviewCount === 0 &&
        obs.workingCount === 0
      const deferredDoneOnOptimisticWorking =
        !contextChanged &&
        hasPendingOptimisticMutation &&
        obs.activeMode === 'review' &&
        obs.activeTab === 'working' &&
        prevWorkingCount !== null &&
        prevWorkingCount > 0 &&
        obs.workingCount === 0 &&
        obs.reviewCount === 0

      if (deferredDoneOnOptimisticReview || deferredDoneOnOptimisticWorking) {
        lastContextKey = contextKey
        lastWorkspaceFilter = obs.workspaceFilter
        return null
      }

      lastContextKey = contextKey
      lastWorkspaceFilter = obs.workspaceFilter
      lastWorkingCount = obs.workingCount
      lastReviewCount = obs.reviewCount
      return null
    },
    acknowledgeUnreadIds(ids: Iterable<string>): void {
      if (!prevUnreadIds) return
      for (const id of ids) {
        if (id) prevUnreadIds.add(id)
      }
    },
    markManualTabPick(opts?: ManualTabPickOptions): void {
      autoEnteredDoneAt = null
      autoEnteredDoneFilterKey = null
      if (opts?.targetTab === 'review') {
        manualEmptyReviewHold = typeof opts.reviewCount === 'number' && opts.reviewCount === 0
      } else if (opts?.targetTab !== undefined) {
        manualEmptyReviewHold = false
      }
    },
    reset(): void {
      lastContextKey = null
      lastWorkspaceFilter = null
      lastWorkingCount = null
      lastReviewCount = null
      autoEnteredDoneAt = null
      autoEnteredDoneFilterKey = null
      prevUnreadIds = null
      lastUnreadFilterKey = null
      manualEmptyReviewHold = false
    }
  }
}

/** Backwards-compatible alias for `createEmptyTabAutoSwitchTracker`. */
export const createWorkingToUnreadAutoSwitchTracker = createEmptyTabAutoSwitchTracker

export function countReviewAndWorking(cards: readonly Pick<ReviewCard, 'bucket'>[]): {
  reviewCount: number
  workingCount: number
} {
  let reviewCount = 0
  let workingCount = 0
  for (const card of cards) {
    if (card.bucket === 'review') reviewCount += 1
    else if (card.bucket === 'working') workingCount += 1
  }
  return { reviewCount, workingCount }
}
