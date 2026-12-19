// Pure decision helpers for Review sidebar tab persistence, controlled transitions, and incremental list-row identity.
import type { ReviewBucket, ReviewCard } from '../protocol'

export type ReviewSidebarMode = 'review' | 'worklog' | 'todos'

/** Persisted storage key remembering the user's last manually selected Review bucket tab. */
export const ACTIVE_TAB_PREF_KEY = 'board-active-tab-v1'

const VALID_REVIEW_BUCKETS = new Set<ReviewBucket>(['review', 'working', 'snoozed', 'done'])

/** Validates a persisted tab preference loaded from `orca.storage`. */
export function normalizeSavedReviewTab(raw: unknown): ReviewBucket | null {
  if (typeof raw !== 'string') return null
  return VALID_REVIEW_BUCKETS.has(raw as ReviewBucket) ? (raw as ReviewBucket) : null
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
}

/**
 * Unified empty-tab auto-flow state machine (priority: `review` (Unread) > `working` (In Progress) > `done` (Done)).
 *
 * Strictly anti-disruption:
 * - Triggers ONLY at the exact moment the user's CURRENT tab drops live from `> 0` to `0` within the same context.
 * - Manually opening an already-empty tab (`prev === null` or `prev === 0`) or changing filters/search/mode
 *   NEVER bounces the user away.
 * - Priority matrix:
 *   - On `'review'` (`review: >0 -> 0`):
 *     - `nextWorkingCount > 0` -> `'working'`
 *     - `nextWorkingCount === 0` -> `null` while optimistic mutation is in flight, else `'done'`
 *   - On `'working'` (`working: >0 -> 0`):
 *     - `nextReviewCount > 0` -> `'review'`
 *     - `nextReviewCount === 0` -> `null` while optimistic mutation is in flight, else `'done'`
 *   - On `'snoozed'` or `'done'`, or outside `'review'` sidebar mode -> `null`.
 */
export function resolveEmptyTabAutoSwitch(input: EmptyTabAutoSwitchInput): ReviewBucket | null {
  if (input.activeMode !== 'review') return null
  if (input.contextChanged) return null

  if (input.activeTab === 'review') {
    if (input.prevReviewCount === null || input.prevReviewCount <= 0 || input.nextReviewCount !== 0) {
      return null
    }
    if (input.nextWorkingCount > 0) return 'working'
    return input.hasPendingOptimisticMutation ? null : 'done'
  }

  if (input.activeTab === 'working') {
    if (input.prevWorkingCount === null || input.prevWorkingCount <= 0 || input.nextWorkingCount !== 0) {
      return null
    }
    if (input.nextReviewCount > 0) return 'review'
    return input.hasPendingOptimisticMutation ? null : 'done'
  }

  return null
}

export interface WorkingToUnreadObservation {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  workspaceFilter: string
  searchQuery: string
  workingCount: number
  reviewCount: number
  /** True while an optimistic UI board mutation is awaiting authoritative worker confirmation. */
  hasPendingOptimisticMutation?: boolean
}

export interface WorkingToUnreadAutoSwitchTracker {
  /**
   * Evaluates authoritative tab counts and returns the target bucket (`'review' | 'working' | 'done'`)
   * when an active-tab `> 0 -> 0` transition fires, otherwise `null`. Automatically scopes baselines per
   * `(activeMode, activeTab, workspaceFilter, searchQuery)` context so filter or tab changes never false-trigger.
   * When an optimistic mutation empties the current tab while `done` would be chosen, preserves the pre-empty
   * baseline until the authoritative snapshot settles so a real running session is never skipped.
   */
  observe(obs: WorkingToUnreadObservation): ReviewBucket | null
  /** Resets the stored baseline (e.g. when leaving review mode or when board snapshot is cleared). */
  reset(): void
}

export function createEmptyTabAutoSwitchTracker(): WorkingToUnreadAutoSwitchTracker {
  let lastContextKey: string | null = null
  let lastWorkingCount: number | null = null
  let lastReviewCount: number | null = null

  return {
    observe(obs: WorkingToUnreadObservation): ReviewBucket | null {
      const normalizedSearch = obs.searchQuery.trim()
      const contextKey = `${obs.activeMode}\0${obs.activeTab}\0${obs.workspaceFilter}\0${normalizedSearch}`
      const contextChanged = lastContextKey !== contextKey
      const prevReviewCount = contextChanged ? null : lastReviewCount
      const prevWorkingCount = contextChanged ? null : lastWorkingCount
      const hasPendingOptimisticMutation = Boolean(obs.hasPendingOptimisticMutation)

      const target = resolveEmptyTabAutoSwitch({
        activeMode: obs.activeMode,
        activeTab: obs.activeTab,
        prevReviewCount,
        nextReviewCount: obs.reviewCount,
        prevWorkingCount,
        nextWorkingCount: obs.workingCount,
        contextChanged,
        hasPendingOptimisticMutation
      })

      if (target && target !== obs.activeTab) {
        lastContextKey = `${obs.activeMode}\0${target}\0${obs.workspaceFilter}\0${normalizedSearch}`
        lastWorkingCount = obs.workingCount
        lastReviewCount = obs.reviewCount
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
        return null
      }

      lastContextKey = contextKey
      lastWorkingCount = obs.workingCount
      lastReviewCount = obs.reviewCount
      return null
    },
    reset(): void {
      lastContextKey = null
      lastWorkingCount = null
      lastReviewCount = null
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
