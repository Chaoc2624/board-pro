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
 * Auto-switching away from an empty Review (`review`) tab is permanently disabled:
 * the user's current Review bucket tab must never jump automatically to Working or Done
 * on background polls, reloads, or empty states.
 */
export function shouldAutoSwitchFromEmptyReview(_input: AutoSwitchFromEmptyReviewInput): boolean {
  return false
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
 * - Authoritative Unread (`review`) count strictly increases (`nextReviewCount > prevReviewCount && nextReviewCount > 0`).
 *
 * Static empty states (e.g. manually clicking into an already-empty Working tab while Unread has items)
 * never bounce back because `prevWorkingCount` is either `null` (new context) or `0`.
 */
export function shouldAutoSwitchFromWorkingToUnread(input: AutoSwitchFromWorkingToUnreadInput): boolean {
  if (input.activeMode !== 'review') return false
  if (input.activeTab !== 'working') return false
  if (input.contextChanged) return false
  if (input.prevWorkingCount === null || input.prevReviewCount === null) return false
  if (input.prevWorkingCount <= 0 || input.nextWorkingCount !== 0) return false
  return input.nextReviewCount > input.prevReviewCount && input.nextReviewCount > 0
}

export interface WorkingToUnreadObservation {
  activeMode: ReviewSidebarMode | string
  activeTab: ReviewBucket
  workspaceFilter: string
  searchQuery: string
  workingCount: number
  reviewCount: number
}

export interface WorkingToUnreadAutoSwitchTracker {
  /**
   * Evaluates authoritative tab counts and returns `'review'` when the Working -> Unread
   * transition fires, otherwise `null`. Automatically scopes baselines per
   * `(activeMode, activeTab, workspaceFilter, searchQuery)` context so filter or tab changes never false-trigger.
   */
  observe(obs: WorkingToUnreadObservation): ReviewBucket | null
  /** Resets the stored baseline (e.g. when leaving review mode or when board snapshot is cleared). */
  reset(): void
}

export function createWorkingToUnreadAutoSwitchTracker(): WorkingToUnreadAutoSwitchTracker {
  let lastContextKey: string | null = null
  let lastWorkingCount: number | null = null
  let lastReviewCount: number | null = null

  return {
    observe(obs: WorkingToUnreadObservation): ReviewBucket | null {
      const normalizedSearch = obs.searchQuery.trim()
      const contextKey = `${obs.activeMode}\0${obs.activeTab}\0${obs.workspaceFilter}\0${normalizedSearch}`
      const contextChanged = lastContextKey !== contextKey
      const shouldSwitch = shouldAutoSwitchFromWorkingToUnread({
        activeMode: obs.activeMode,
        activeTab: obs.activeTab,
        prevWorkingCount: contextChanged ? null : lastWorkingCount,
        nextWorkingCount: obs.workingCount,
        prevReviewCount: contextChanged ? null : lastReviewCount,
        nextReviewCount: obs.reviewCount,
        contextChanged
      })

      if (shouldSwitch) {
        lastContextKey = `${obs.activeMode}\0review\0${obs.workspaceFilter}\0${normalizedSearch}`
        lastWorkingCount = obs.workingCount
        lastReviewCount = obs.reviewCount
        return 'review'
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
