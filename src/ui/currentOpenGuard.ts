// Guard and rendering helpers preventing redundant `card.open` switches on the active session.
import type { BoardSnapshot, ReviewCard } from '../protocol'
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
  tone: 'danger'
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
  const exactId = resolveCurrentCardId(scopedCards, {
    localFocusedCardId: null,
    focusedSessionId: focus.focusedSessionId
  })
  if (exactId) return exactId

  return resolveCurrentCardId(snapshot.cards, focus) ?? resolveCurrentCardId(archived, focus)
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
 * - Failed switch: show a single short error toast with a fixed `replaceId` so failures never stack.
 */
export function resolveCardOpenToast(res: {
  ok: boolean
  message?: string
  locateFallback?: unknown
}): CardOpenToastNotice | null {
  if (res.ok) return null
  return {
    text: (res.message || '').trim() || '切换会话失败',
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
  const exactId = resolveCurrentCardId(scopedCards, {
    localFocusedCardId: focus.localFocusedCardId,
    focusedSessionId: focus.focusedSessionId
  })
  if (exactId) return exactId

  return resolveCurrentCardId(snapshot.cards, focus) ?? resolveCurrentCardId(archived, focus)
}

export function isCurrentCardOpenBlocked(
  targetId: string | null | undefined,
  snapshot: CurrentBoardSlice | null | undefined,
  localFocus: LocalFocusInput,
  now = Date.now()
): boolean {
  if (!targetId) return false
  // Historical turn snapshots can always be re-opened to scroll/locate back to that turn.
  if (targetId.startsWith('turn:')) return false
  const currentId = resolveCurrentBoardCardId(snapshot, localFocus, now)
  if (!currentId) return false
  if (targetId === currentId) return true
  const normTarget = normalizeId(targetId)
  return Boolean(normTarget && normTarget === normalizeId(currentId))
}

export function renderWorkingCardOpenAttrs(cardId: string, isCurrent: boolean): string {
  if (isCurrent) return ''
  return ` data-card-open="${esc(cardId)}" role="button" tabindex="0"`
}

export function renderCardOpenButton(targetId: string, label: string, opts: CardOpenButtonOptions): string {
  const { isCurrent, busy, extraClass = '', currentLabel = '当前窗口' } = opts
  if (isCurrent) {
    const layoutClasses = extraClass
      .split(/\s+/)
      .filter((c) => c === 'btn-xs' || c === 'preview-inline-btn')
      .join(' ')
    const cls = ['btn', layoutClasses, 'btn-current-window'].filter(Boolean).join(' ')
    return `<button class="${cls}" type="button" data-action="open" data-id="${esc(targetId)}" disabled aria-disabled="true">${esc(currentLabel)}</button>`
  }
  const cls = ['btn', extraClass].filter(Boolean).join(' ')
  return `<button class="${cls}" type="button" data-action="open" data-id="${esc(targetId)}" ${busy ? 'disabled' : ''}>${esc(label)}</button>`
}
