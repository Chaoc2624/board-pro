// 「切换额度并继续」: pure state machine + HTML renderers (no DOM access), sits next to「继续」on quota-failed cards.
// Flow: click → load targets → exactly one target runs at once; several targets open a small in-place menu whose first
// row is the default. Failures stay inline on the card (never a Toast).
import type { QuotaSwitchOptionsResult, QuotaSwitchTarget, ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { choiceSummary } from '../resumeSwitch'
import { isQuotaFailure } from '../quotaErrors'
import { isCrossAgentQuotaTarget, requiresQuotaSwitchConfirmation } from '../quotaSwitch'
import { esc } from './shared'

export type QuotaSwitchPhase = 'loading' | 'menu' | 'submitting' | 'error'

export interface QuotaSwitchState {
  cardId: string
  phase: QuotaSwitchPhase
  targets: QuotaSwitchTarget[]
  /** Row being (or about to be) switched to; the default target while the menu is open. */
  selectedKey: string | null
  error: string | null
}

/**
 * Quota-failed cards that can hand the task to another account / Agent. Bot main chats (`native`) qualify too: the switch
 * never edits the Bot's own config, it relays the task to another Agent in the Bot's workspace (Orca's native picker
 * stays available for switching the Bot chat itself).
 */
export function showsQuotaSwitch(
  card: Pick<ReviewCard, 'interruption' | 'resumeSwitch' | 'needsDecision'>
): boolean {
  if (card.needsDecision) return false
  if (card.resumeSwitch !== 'relay' && card.resumeSwitch !== 'worker' && card.resumeSwitch !== 'native') return false
  return isQuotaFailure(card.interruption)
}

// ───────────────────────────── state transitions ─────────────────────────────

export function createQuotaSwitchState(cardId: string): QuotaSwitchState {
  return { cardId, phase: 'loading', targets: [], selectedKey: null, error: null }
}

export function isQuotaSwitchBusy(state: QuotaSwitchState | null | undefined): boolean {
  return state?.phase === 'loading' || state?.phase === 'submitting'
}

/**
 * One in-place target → switch immediately; several targets, a persistent Bot model change, or any cross-Agent relay
 * target always opens the menu so the owner explicitly confirms before forking a new session; none / failure → inline error.
 */
export function applyQuotaOptions(
  state: QuotaSwitchState,
  res: QuotaSwitchOptionsResult,
  locale: Locale = getLocale()
): QuotaSwitchState {
  if (!res.ok || res.targets.length === 0) {
    return {
      ...state,
      phase: 'error',
      targets: [],
      selectedKey: null,
      error: res.message || t('quota.loadFailed', undefined, locale)
    }
  }
  const selectedKey = res.targets.some((x) => x.key === res.defaultKey) ? res.defaultKey : res.targets[0].key
  return {
    ...state,
    phase: res.targets.length === 1 && !requiresQuotaSwitchConfirmation(res.targets[0]) ? 'submitting' : 'menu',
    targets: res.targets,
    selectedKey,
    error: null
  }
}

export function beginQuotaSubmit(state: QuotaSwitchState, key: string): QuotaSwitchState {
  if (!state.targets.some((x) => x.key === key)) return state
  return { ...state, phase: 'submitting', selectedKey: key, error: null }
}

/** After a failed switch: keep the menu when other rows exist or confirmation is required, else show the error alone. */
export function failQuotaSubmit(state: QuotaSwitchState, message: string): QuotaSwitchState {
  return {
    ...state,
    phase: state.targets.length > 1 || state.targets.some(requiresQuotaSwitchConfirmation) ? 'menu' : 'error',
    error: message
  }
}

export function selectedQuotaTarget(state: QuotaSwitchState): QuotaSwitchTarget | undefined {
  return state.targets.find((x) => x.key === state.selectedKey)
}

// ───────────────────────────── text ─────────────────────────────

export function quotaTargetTitle(target: QuotaSwitchTarget, locale: Locale = getLocale()): string {
  if (target.kind === 'account') {
    return t('quota.targetAccount', { agent: target.agentName, account: target.accountLabel || target.accountId || '' }, locale)
  }
  const base = choiceSummary(target.agentName, target.modelLabel)
  if (isCrossAgentQuotaTarget(target)) {
    return t('quota.crossAgentRelayTitle', { target: base }, locale)
  }
  return base
}

export function quotaTargetNote(target: QuotaSwitchTarget, locale: Locale = getLocale()): string {
  if (target.persistent) return t('quota.persistentNote', undefined, locale)
  if (target.relayFork) return t('quota.relayForkNote', undefined, locale)
  if (isCrossAgentQuotaTarget(target)) return t('quota.crossAgentRelayNote', undefined, locale)
  if (target.kind === 'model') return t('quota.sameAgentModel', undefined, locale)
  return ''
}

export function quotaTargetSub(target: QuotaSwitchTarget, locale: Locale = getLocale()): string {
  if (target.kind === 'model') return quotaTargetNote(target, locale)
  if (target.kind === 'account') return choiceSummary('', target.modelLabel, target.effort)
  const note = quotaTargetNote(target, locale)
  const used = typeof target.usedPercent === 'number' ? t('resume.quotaUsed', { percent: target.usedPercent }, locale) : ''
  return [note, target.effort, used].filter(Boolean).join(' · ')
}

// ───────────────────────────── rendering ─────────────────────────────

const SWAP_ICO =
  '<svg class="qs-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.2h9M9.4 2.8l2.4 2.4-2.4 2.4M13.5 10.8h-9M6.6 8.4l-2.4 2.4 2.4 2.4" /></svg>'
const SPIN_ICO = '<span class="qs-spin" aria-hidden="true"></span>'

/** Button that sits between「继续」and「完成」: fixed height, label swaps to a short form on narrow panels (CSS). */
export function renderQuotaSwitchButton(
  card: Pick<ReviewCard, 'id'>,
  state: QuotaSwitchState | null | undefined,
  flags: { busy: boolean; locale?: Locale }
): string {
  const locale = flags.locale ?? getLocale()
  const working = isQuotaSwitchBusy(state)
  const open = state?.phase === 'menu' || state?.phase === 'error'
  const disabled = flags.busy || working ? 'disabled' : ''
  const title = esc(t('quota.buttonTitle', undefined, locale))
  const label = working
    ? `${SPIN_ICO}<span class="qs-label">${esc(t('quota.buttonBusy', undefined, locale))}</span>`
    : `${SWAP_ICO}<span class="qs-label qs-label-full">${esc(t('quota.button', undefined, locale))}</span><span class="qs-label qs-label-short">${esc(t('quota.buttonShort', undefined, locale))}</span>`
  return `<button class="btn btn-quota-switch${working ? ' is-working' : ''}${open ? ' is-open' : ''}" type="button" data-action="quota-switch" data-id="${esc(card.id)}" title="${title}" aria-label="${esc(t('quota.button', undefined, locale))}" aria-haspopup="listbox" aria-expanded="${state?.phase === 'menu'}" ${disabled}>${label}</button>`
}

/** In-place menu + inline error under the button row. Empty while idle or while a single target is switching. */
export function renderQuotaSwitchPanel(state: QuotaSwitchState | null | undefined, locale: Locale = getLocale()): string {
  if (!state || state.phase === 'loading') return ''
  const error = state.error
    ? `<div class="qs-error" role="alert"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M8 4.8v3.8M8 11.2h.01" /></svg><span>${esc(state.error)}</span></div>`
    : ''
  const showMenu =
    (state.targets.length > 1 || state.targets.some(requiresQuotaSwitchConfirmation)) &&
    (state.phase === 'menu' || state.phase === 'submitting')
  if (!showMenu && !error) return ''
  const id = esc(state.cardId)
  const submitting = state.phase === 'submitting'
  const rows = showMenu
    ? state.targets
        .map((target, i) => {
          const selected = target.key === state.selectedKey
          const sub = quotaTargetSub(target, locale)
          const isSwitchingRow = submitting && selected
          const tagText =
            i === 0
              ? isCrossAgentQuotaTarget(target)
                ? t('quota.newRelayTag', undefined, locale)
                : t('quota.recommended', undefined, locale)
              : ''
          return `<button class="qs-row${selected ? ' is-selected' : ''}${isSwitchingRow ? ' is-switching' : ''}" type="button" role="option" aria-selected="${selected}" data-action="quota-pick" data-id="${id}" data-key="${esc(target.key)}" ${submitting ? 'disabled' : ''}>
            <span class="qs-row-main"><span class="qs-row-title">${esc(quotaTargetTitle(target, locale))}</span>${sub ? `<span class="qs-row-sub">${esc(sub)}</span>` : ''}</span>
            ${tagText ? `<span class="qs-row-tag">${esc(tagText)}</span>` : ''}${isSwitchingRow ? SPIN_ICO : ''}
          </button>`
        })
        .join('')
    : ''
  const menu = showMenu
    ? `<div class="qs-menu" role="listbox" aria-label="${esc(t('quota.menuAria', undefined, locale))}" data-qs-menu="${id}">${rows}</div>`
    : ''
  return `<div class="qs-panel" data-qs-panel="${id}">${error}${menu}</div>`
}
