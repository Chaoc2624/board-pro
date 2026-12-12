// Pure decision helpers for Review sidebar tab persistence and incremental list-row identity.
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
 * Auto-switching tabs is permanently disabled: the user's current Review bucket tab
 * must never jump automatically to Working or Done on background polls, reloads, or empty states.
 */
export function shouldAutoSwitchFromEmptyReview(_input: AutoSwitchFromEmptyReviewInput): boolean {
  return false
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
