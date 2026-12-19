// Unified「切换额度并继续 / 切换模型并继续」button renderer (no DOM access).
// Sits next to the single「▶ 继续」button on switch-capable interrupted cards and opens the standalone
// searchable model/Agent picker modal (`data-action="rs-toggle"`) directly without shifting card-list height.
import type { ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { isQuotaFailure } from '../quotaErrors'
import { esc } from './shared'

/**
 * True when an interrupted card can open the standalone Agent / model switcher modal.
 * Covers all interruption kinds (quota, network, failed, cancelled, stalled) across relay, worker, and Bot (`native`) cards.
 */
export function canSwitchResumeModel(
  card: Pick<ReviewCard, 'interruption' | 'resumeSwitch' | 'needsDecision'>
): boolean {
  if (card.needsDecision) return false
  if (card.resumeSwitch !== 'relay' && card.resumeSwitch !== 'worker' && card.resumeSwitch !== 'native') return false
  return Boolean(card.interruption)
}

/**
 * Quota-failed cards that use the quota-specific label（「切换额度并继续」/「Switch quota & continue」）.
 * Non-quota interrupted cards still open the exact same searchable modal via `canSwitchResumeModel`.
 */
export function showsQuotaSwitch(
  card: Pick<ReviewCard, 'interruption' | 'resumeSwitch' | 'needsDecision'>
): boolean {
  return canSwitchResumeModel(card) && isQuotaFailure(card.interruption)
}

const SWAP_ICO =
  '<svg class="qs-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.2h9M9.4 2.8l2.4 2.4-2.4 2.4M13.5 10.8h-9M6.6 8.4l-2.4 2.4 2.4 2.4" /></svg>'
const SPIN_ICO = '<span class="qs-spin" aria-hidden="true"></span>'

export interface ModelSwitchButtonFlags {
  busy: boolean
  open?: boolean
  submitting?: boolean
  locale?: Locale
}

/**
 * Button that sits next to「▶ 继续」on interrupted cards: fixed height, never wraps (short label on narrow panels),
 * and directly opens the searchable Agent / model picker modal (`data-action="rs-toggle"`).
 */
export function renderModelSwitchButton(
  card: Pick<ReviewCard, 'id' | 'interruption'>,
  flags: ModelSwitchButtonFlags
): string {
  const locale = flags.locale ?? getLocale()
  const isQuota = isQuotaFailure(card.interruption)
  const working = Boolean(flags.submitting)
  const open = Boolean(flags.open)
  const disabled = flags.busy || working ? 'disabled' : ''
  const fullText = t(isQuota ? 'quota.button' : 'resume.switchButton', undefined, locale)
  const shortText = t(isQuota ? 'quota.buttonShort' : 'resume.switchButtonShort', undefined, locale)
  const titleText = t(isQuota ? 'quota.buttonTitle' : 'resume.switchButtonTitle', undefined, locale)
  const label = working
    ? `${SPIN_ICO}<span class="qs-label">${esc(t('quota.buttonBusy', undefined, locale))}</span>`
    : `${SWAP_ICO}<span class="qs-label qs-label-full">${esc(fullText)}</span><span class="qs-label qs-label-short">${esc(shortText)}</span>`
  return `<button class="btn btn-quota-switch${working ? ' is-working' : ''}${open ? ' is-open' : ''}" type="button" data-action="rs-toggle" data-id="${esc(card.id)}" title="${esc(titleText)}" aria-label="${esc(fullText)}" aria-haspopup="dialog" aria-expanded="${open}" ${disabled}>${label}</button>`
}

/** Backward-compatible alias for `renderModelSwitchButton`. */
export const renderQuotaSwitchButton = renderModelSwitchButton
