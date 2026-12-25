// Explains an interruption on its card: what automatic recovery is doing, which other tasks share the cause,
// and which subtasks of this task failed. One card per cause, subtasks only inside their parent.
import { getLocale, t, type Locale } from '../i18n/index'
import type { ReviewCard } from '../protocol'
import { esc, formatClock } from './shared'

const MAX_LISTED = 6

export function describeRecovery(card: Pick<ReviewCard, 'recovery' | 'interruption'>, locale: Locale = getLocale()): string {
  const r = card.recovery
  if (!r || !card.interruption) return ''
  const time = r.nextAt ? formatClock(r.nextAt) : ''
  switch (r.phase) {
    case 'waiting_native':
      return t('card.recovery.waitingNative', undefined, locale)
    case 'scheduled':
      return time
        ? t('card.recovery.scheduledAt', { time, attempt: r.attempt + 1, max: r.maxAttempts }, locale)
        : t('card.recovery.scheduled', undefined, locale)
    case 'in_flight':
      return t('card.recovery.inFlight', undefined, locale)
    case 'waiting_reset':
      return t('card.recovery.waitingReset', { time }, locale)
    default:
      switch (r.ownerReason) {
        case 'no_target':
          return t('card.recovery.noTarget', undefined, locale)
        case 'max_attempts':
          return t('card.recovery.maxAttempts', { max: r.maxAttempts }, locale)
        case 'unknown_reassign':
          return t('card.recovery.unknownReassign', undefined, locale)
        case 'action_failed':
          return t('card.recovery.actionFailed', undefined, locale)
        default:
          return ''
      }
  }
}

export function renderRecoveryNotes(
  card: ReviewCard,
  opts: {
    findCard: (id: string) => ReviewCard | undefined
    isBusy: (id: string) => boolean
    isResuming: (id: string) => boolean
    locale?: Locale
  }
): string {
  const locale = opts.locale ?? getLocale()
  const parts: string[] = []
  const status = describeRecovery(card, locale)
  if (status) parts.push(`<div class="recovery-note" role="status">${esc(status)}</div>`)

  const members = card.incidentMembers ?? []
  if (members.length > 0) {
    const names = members.slice(0, MAX_LISTED).map((m) => (m.botName ? `${m.botName} · ${m.title}` : m.title))
    const more = members.length > MAX_LISTED ? ` +${members.length - MAX_LISTED}` : ''
    parts.push(
      `<div class="recovery-note is-members"><b>${esc(t('card.recovery.sameCause', { count: members.length }, locale))}</b><ul>${names
        .map((n) => `<li>${esc(n)}</li>`)
        .join('')}</ul>${more ? `<span>${esc(more)}</span>` : ''}</div>`
    )
  }

  // Parent-only failure entry: summarize interrupted subtasks in one concise status line on the parent card
  // instead of fanning out per-child failure rows or individual retry buttons.
  const refs = card.bucket === 'review' ? (card.interruptedChildRefs ?? []) : []
  if (refs.length > 0) {
    parts.push(
      `<div class="recovery-note is-children" role="status">${esc(t('card.recovery.failedSubtasksSummary', { count: refs.length }, locale))}</div>`
    )
  }
  return parts.join('')
}

/** Everything `renderRecoveryNotes` shows, for list repaint fingerprints. */
export function recoveryFingerprint(card: ReviewCard): string {
  const r = card.recovery
  return [
    r ? `${r.phase}:${r.attempt}:${r.nextAt ?? 0}:${r.ownerReason ?? ''}` : '',
    (card.incidentMembers ?? []).map((m) => `${m.sessionId}=${m.title}`).join(','),
    (card.interruptedChildRefs ?? []).map((c) => `${c.sessionId}:${c.updatedAt}`).join(',')
  ].join('|')
}
