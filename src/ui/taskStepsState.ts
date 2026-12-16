// Pure expansion state helpers for card task-step checklists.
import type { ReviewCard } from '../protocol'

/**
 * Returns whether a card's task-step checklist should open by default.
 * All in-progress cards (`bucket === 'working'`, including home chats, parent tasks, and subtasks) default to expanded.
 */
export function isTaskStepsDefaultOpen(card: Pick<ReviewCard, 'bucket'>): boolean {
  return card.bucket === 'working'
}

/**
 * Resolves the effective expanded state for a card's task-step checklist,
 * respecting any explicit user toggle override over the card's default state.
 */
export function resolveTaskStepsExpanded(
  cardId: string,
  defaultOpen: boolean,
  overrides: ReadonlyMap<string, boolean>
): boolean {
  const override = overrides.get(cardId)
  return override !== undefined ? override : defaultOpen
}

/**
 * Toggles a card's task-step checklist from its current effective state and stores
 * the desired state in `overrides` so subsequent snapshot refreshes never reset it.
 */
export function toggleTaskStepsOverride(
  cardId: string,
  defaultOpen: boolean,
  overrides: Map<string, boolean>
): boolean {
  const nextExpanded = !resolveTaskStepsExpanded(cardId, defaultOpen, overrides)
  overrides.set(cardId, nextExpanded)
  return nextExpanded
}

/**
 * Hydrates persisted manually-collapsed working progress IDs into the runtime `taskStepsOpenOverride` map
 * without overwriting any override already captured during the current session.
 */
export function hydrateCollapsedWorkingTaskSteps(
  collapsedIds: ReadonlySet<string>,
  overrides: Map<string, boolean>
): void {
  for (const id of collapsedIds) {
    if (!overrides.has(id)) {
      overrides.set(id, false)
    }
  }
}

/**
 * Synchronizes a user's `toggle-steps` action on a default-open (`working`) card into the persisted
 * `collapsedWorkingProgressIds` set. Returns `true` when the persisted set may have changed.
 * Non-working cards (`defaultOpen === false`, i.e. review / snoozed / done) never touch `collapsedIds`.
 */
export function syncWorkingTaskStepsToggle(
  cardId: string,
  defaultOpen: boolean,
  nextExpanded: boolean,
  collapsedIds: Set<string>
): boolean {
  if (!defaultOpen) return false
  if (nextExpanded) {
    return collapsedIds.delete(cardId)
  }
  const had = collapsedIds.has(cardId)
  collapsedIds.add(cardId)
  return !had
}

/**
 * Mirrors a grouped subtask progress/detail toggle into `taskStepsOpenOverride` so switching between
 * grouped and flat views keeps the same subtask's step checklist state consistent without leaking a
 * sticky `true` override after the session leaves `working`.
 */
export function syncWorkingSubtaskDetailToTaskStepsOverride(
  cardId: string,
  nowExpanded: boolean,
  overrides: Map<string, boolean>
): void {
  if (nowExpanded) {
    overrides.delete(cardId)
  } else {
    overrides.set(cardId, false)
  }
}

/**
 * Clears stale `taskStepsOpenOverride` entries for sessions that have left the "Working" tab
 * (either transitioned out since the previous snapshot or pruned from persisted collapsed state),
 * while strictly leaving manual overrides on non-working tabs untouched.
 */
export function pruneLeftWorkingTaskStepsOverrides(
  overrides: Map<string, boolean>,
  previousWorkingIds: ReadonlySet<string>,
  activeWorkingIds: ReadonlySet<string>,
  prunedCollapsedIds?: readonly string[]
): boolean {
  let changed = false
  for (const id of previousWorkingIds) {
    if (!activeWorkingIds.has(id) && overrides.delete(id)) {
      changed = true
    }
  }
  if (prunedCollapsedIds) {
    for (const id of prunedCollapsedIds) {
      if (!activeWorkingIds.has(id) && overrides.delete(id)) {
        changed = true
      }
    }
  }
  return changed
}
