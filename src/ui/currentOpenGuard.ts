// Helpers for resolving current-window highlight and rendering card-open controls.
// Note: Orca's host context is workspace-granular and does not notify plugins when the user opens
// a new blank chat tab or switches native chat tabs within the same workspace. Therefore:
// 1. Current-card resolution requires an exact session match (never workspace-only guessing).
// 2. Explicit clicks/jumps on a card are NEVER blocked solely because it carries the `当前` badge.
import type { BoardSnapshot, ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { cardMatchesWorkspace, esc, normalizeId, resolveCurrentCardId } from './shared'

type CurrentBoardSlice = Pick<
  BoardSnapshot,
  'cards' | 'archivedCards' | 'focusedSessionId' | 'focusedWorkspaceId' | 'focusedWorkspace'
>

export const OPTIMISTIC_FOCUS_WINDOW_MS = 3000

export interface OptimisticFocusState {
  cardId: string
  expiresAt: number
}

export type LocalFocusInput = string | OptimisticFocusState | null | undefined

export interface CardOpenToastNotice {
  text: string
  tone: 'danger' | 'warning'
  replaceId: string
}

export interface CardOpenButtonOptions {
  isCurrent: boolean
  busy: boolean
  extraClass?: string
  currentLabel?: string
}

export function createOptimisticFocus(
  cardId: string | null | undefined,
  now = Date.now(),
  windowMs = OPTIMISTIC_FOCUS_WINDOW_MS
): OptimisticFocusState | null {
  const clean = (cardId || '').trim()
  if (!clean) return null
  return {
    cardId: clean,
    expiresAt: now + Math.max(0, windowMs)
  }
}

function findCardIdBySession(snapshot: CurrentBoardSlice, rawId: string | null | undefined): string | null {
  const target = normalizeId(rawId)
  if (!target) return null
  const allCards: readonly ReviewCard[] = [...snapshot.cards, ...(snapshot.archivedCards ?? [])]
  const found = allCards.find((c) => normalizeId(c.id) === target || normalizeId(c.itemChatId) === target)
  return found?.id ?? null
}

/**
 * Resolves the authoritative current card strictly from Orca host focus fields in `snapshot`
 * without any local optimistic override.
 */
export function resolveHostCurrentBoardCardId(snapshot: CurrentBoardSlice | null | undefined): string | null {
  if (!snapshot) return null
  const focus = {
    focusedSessionId: snapshot.focusedSessionId,
    focusedWorkspaceId: snapshot.focusedWorkspaceId,
    focusedWorkspace: snapshot.focusedWorkspace,
    localFocusedCardId: null
  }
  const archived = snapshot.archivedCards ?? []
  if (archived.length === 0) {
    return resolveCurrentCardId(snapshot.cards, focus)
  }

  const hasWsFocus = Boolean(focus.focusedWorkspaceId || focus.focusedWorkspace)
  const allCards: readonly ReviewCard[] = [...snapshot.cards, ...archived]
  const scopedCards = hasWsFocus
    ? allCards.filter((c) => cardMatchesWorkspace(c, focus.focusedWorkspaceId, focus.focusedWorkspace))
    : allCards
  return resolveCurrentCardId(scopedCards, {
    localFocusedCardId: null,
    focusedSessionId: focus.focusedSessionId
  })
}

/**
 * Reconciles an in-flight optimistic click focus against an incoming Orca snapshot:
 * - Clears immediately once Orca's authoritative focus converges onto the clicked card.
 * - Clears once the short protection window (`OPTIMISTIC_FOCUS_WINDOW_MS`) expires.
 * - Otherwise preserves the clicked card so stale poll snapshots cannot bounce highlight back.
 */
export function reconcileOptimisticFocus(
  optimistic: OptimisticFocusState | null | undefined,
  snapshot: CurrentBoardSlice | null | undefined,
  now = Date.now()
): OptimisticFocusState | null {
  if (!optimistic) return null
  if (now >= optimistic.expiresAt) return null
  if (!snapshot) return optimistic
  const targetNorm = normalizeId(optimistic.cardId)
  if (!targetNorm) return null
  const hostCurrentId = resolveHostCurrentBoardCardId(snapshot)
  if (hostCurrentId && normalizeId(hostCurrentId) === targetNorm) {
    return null
  }
  return optimistic
}

/**
 * Pure toast decision for `card.open` results:
 * - Successful switch: NEVER show a workspace-switch toast (highlight + Orca window switch are the feedback).
 * - Degraded switch (`ok: true` with explicit `openWarning`, e.g. multi-chat Bot / hidden tab not found):
 *   show a single short warning toast with a fixed `replaceId`.
 * - Failed switch: show a single short error toast with a fixed `replaceId` so failures never stack.
 */
export function resolveCardOpenToast(
  res: {
    ok: boolean
    message?: string
    openWarning?: string
    locateFallback?: unknown
  },
  locale: Locale = getLocale()
): CardOpenToastNotice | null {
  if (res.ok) {
    const warn = (res.openWarning || '').trim()
    if (!warn) return null
    return {
      text: warn,
      tone: 'warning',
      replaceId: 'card-open-warning'
    }
  }
  return {
    text: (res.message || '').trim() || t('toast.openChatFailed', undefined, locale),
    tone: 'danger',
    replaceId: 'card-open-error'
  }
}

export function resolveCurrentBoardCardId(
  snapshot: CurrentBoardSlice | null | undefined,
  localFocus: LocalFocusInput,
  now = Date.now()
): string | null {
  if (!snapshot) return null
  if (localFocus && typeof localFocus === 'object') {
    if (now < localFocus.expiresAt) {
      const optimisticHit = findCardIdBySession(snapshot, localFocus.cardId)
      if (optimisticHit) return optimisticHit
    }
    return resolveHostCurrentBoardCardId(snapshot)
  }

  const localFocusedCardId = localFocus ?? null
  const focus = {
    focusedSessionId: snapshot.focusedSessionId,
    focusedWorkspaceId: snapshot.focusedWorkspaceId,
    focusedWorkspace: snapshot.focusedWorkspace,
    localFocusedCardId
  }
  const archived = snapshot.archivedCards ?? []
  if (archived.length === 0) {
    return resolveCurrentCardId(snapshot.cards, focus)
  }

  const hasWsFocus = Boolean(focus.focusedWorkspaceId || focus.focusedWorkspace)
  const allCards: readonly ReviewCard[] = [...snapshot.cards, ...archived]
  const scopedCards = hasWsFocus
    ? allCards.filter((c) => cardMatchesWorkspace(c, focus.focusedWorkspaceId, focus.focusedWorkspace))
    : allCards
  return resolveCurrentCardId(scopedCards, {
    localFocusedCardId: focus.localFocusedCardId,
    focusedSessionId: focus.focusedSessionId
  })
}

export function isCurrentCardOpenBlocked(
  _targetId: string | null | undefined,
  _snapshot: CurrentBoardSlice | null | undefined,
  _localFocus: LocalFocusInput,
  _now = Date.now()
): boolean {
  // Never intercept explicit user jump clicks: Orca does not emit tab-switch events when a user
  // opens a blank new chat tab inside the same workspace, so `focusedSessionId` can lag on the
  // previously viewed card. Re-focusing via `card.open` is idempotent and silent on success.
  return false
}

/**
 * Resolves whether `card` represents the exact conversation/chat currently viewed in Orca.
 * Used to hide the self-referential Quote button on the currently open chat card:
 * - Bot chat cards: matches normalized `card.id` against active session id (within focused workspace).
 * - Repo workspace chat cards: matches normalized `card.id` against active session id (within focused workspace).
 * - `Needs you` item cards: matches either `card.id` directly or normalized `card.itemChatId` against active session id.
 * - Historical turn snapshots (`isTurnSnapshot: true`): always false so users can still quote past turns.
 * - Unknown active conversation: conservatively returns false so Quote buttons are never hidden by mistake.
 */
export function isCardCurrentConversation(
  card: Pick<ReviewCard, 'id' | 'kind' | 'itemChatId' | 'isTurnSnapshot' | 'worktreeId' | 'workspace'>,
  snapshot: CurrentBoardSlice | null | undefined,
  localFocus: LocalFocusInput,
  now = Date.now()
): boolean {
  if (!snapshot || card.isTurnSnapshot) return false

  const currentBoardCardId = resolveCurrentBoardCardId(snapshot, localFocus, now)
  if (currentBoardCardId && currentBoardCardId === card.id) {
    return true
  }

  // Determine the normalized active session id (preferring non-expired optimistic click focus).
  let activeSessionNorm = ''
  let fromOptimistic = false
  if (localFocus && typeof localFocus === 'object') {
    if (now < localFocus.expiresAt) {
      const optCardId = findCardIdBySession(snapshot, localFocus.cardId)
      if (optCardId) {
        const allCards: readonly ReviewCard[] = [...snapshot.cards, ...(snapshot.archivedCards ?? [])]
        const optCard = allCards.find((c) => c.id === optCardId)
        activeSessionNorm = normalizeId(optCard?.itemChatId || optCard?.id || localFocus.cardId)
        fromOptimistic = true
      }
    }
  } else if (typeof localFocus === 'string' && localFocus.trim()) {
    activeSessionNorm = normalizeId(localFocus)
    fromOptimistic = true
  }

  if (!activeSessionNorm) {
    activeSessionNorm = normalizeId(snapshot.focusedSessionId)
  }
  if (!activeSessionNorm) return false

  const hasWsFocus = Boolean(snapshot.focusedWorkspaceId || snapshot.focusedWorkspace)
  if (!fromOptimistic && hasWsFocus && !cardMatchesWorkspace(card, snapshot.focusedWorkspaceId, snapshot.focusedWorkspace)) {
    return false
  }

  if (normalizeId(card.id) === activeSessionNorm) {
    return true
  }
  if (card.kind === 'item' && card.itemChatId && normalizeId(card.itemChatId) === activeSessionNorm) {
    return true
  }
  return false
}

export function renderWorkingCardOpenAttrs(cardId: string, _isCurrent: boolean): string {
  return ` data-card-open="${esc(cardId)}" role="button" tabindex="0"`
}

export function renderCardOpenButton(targetId: string, label: string, opts: CardOpenButtonOptions): string {
  const { busy, extraClass = '' } = opts
  const cls = ['btn', extraClass].filter(Boolean).join(' ')
  return `<button class="${cls}" type="button" data-action="open" data-id="${esc(targetId)}" ${busy ? 'disabled' : ''}>${esc(label)}</button>`
}
