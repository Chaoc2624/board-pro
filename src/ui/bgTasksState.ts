// Pure rendering & expand/collapse state helpers for running background commands on Working cards.
import type { ActiveBgTaskItem, ReviewCard } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { esc, formatDuration } from './shared'

export interface RenderBgTasksOptions {
  expanded?: boolean
  compact?: boolean
  subtask?: boolean
  now?: number
  locale?: Locale
}

/**
 * Returns the running background commands to display for a card, or `[]` when settled/empty.
 * Prefers structured `activeBgTasks` (with `startedAt`), falling back to `activeBgTaskLabels`.
 */
export function resolveVisibleBgTasks(
  card: Pick<ReviewCard, 'activeBgTaskCount' | 'activeBgTasks' | 'activeBgTaskLabels'>
): ActiveBgTaskItem[] {
  const count = card.activeBgTaskCount ?? 0
  if (count <= 0) return []

  if (Array.isArray(card.activeBgTasks) && card.activeBgTasks.length > 0) {
    const out: ActiveBgTaskItem[] = []
    for (const item of card.activeBgTasks) {
      const label = typeof item?.label === 'string' ? item.label.trim() : ''
      if (!label) continue
      out.push({
        label,
        ...(typeof item.startedAt === 'number' && Number.isFinite(item.startedAt) && item.startedAt > 0
          ? { startedAt: item.startedAt }
          : {}),
        ...(typeof item.kind === 'string' && item.kind.trim() ? { kind: item.kind.trim() } : {})
      })
    }
    if (out.length > 0) return out
  }

  if (Array.isArray(card.activeBgTaskLabels) && card.activeBgTaskLabels.length > 0) {
    return card.activeBgTaskLabels
      .map((raw) => (typeof raw === 'string' ? raw.trim() : ''))
      .filter(Boolean)
      .map((label) => ({ label }))
  }

  return []
}

/** Stable fingerprint segment so virtual list / DOM diff updates whenever bg commands or expand state change. */
export function buildBgTasksFingerprint(
  card: Pick<ReviewCard, 'id' | 'activeBgTaskCount' | 'activeBgTasks' | 'activeBgTaskLabels'>,
  expandedIds: ReadonlySet<string>
): string {
  const count = card.activeBgTaskCount ?? 0
  if (count <= 0) return ''
  const items = resolveVisibleBgTasks(card)
  const exp = items.length > 1 && expandedIds.has(card.id) ? '1' : '0'
  const sig = items.map((x) => `${x.label}@${x.startedAt ?? 0}`).join('|')
  return `${count}:${exp}:${sig}`
}

/** Toggles expand/collapse state for a multi-command card (default collapsed). */
export function toggleBgTasksExpanded(cardId: string, expandedIds: Set<string>): boolean {
  if (expandedIds.has(cardId)) {
    expandedIds.delete(cardId)
    return false
  }
  expandedIds.add(cardId)
  return true
}

/** Drops stale expanded IDs once a card no longer has >1 active background commands. */
export function pruneBgTasksExpandedIds(
  expandedIds: Set<string>,
  cards: readonly Pick<ReviewCard, 'id' | 'activeBgTaskCount' | 'activeBgTasks' | 'activeBgTaskLabels'>[]
): void {
  if (expandedIds.size === 0) return
  const expandable = new Set<string>()
  for (const c of cards) {
    if (resolveVisibleBgTasks(c).length > 1) expandable.add(c.id)
  }
  for (const id of [...expandedIds]) {
    if (!expandable.has(id)) expandedIds.delete(id)
  }
}

function renderBgTaskTerminalIcon(): string {
  return '<svg class="bg-task-ico" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.2 4.2 5.4 7 2.2 9.8M6.6 9.8h5.2" /></svg>'
}

function renderBgTaskChevron(expanded: boolean): string {
  return `<svg class="chevron-icon bg-tasks-chevron${expanded ? ' is-expanded' : ''}" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.25 5.25 7 9l3.75-3.75" /></svg>`
}

function renderBgTaskElapsedHtml(startedAt: number | undefined, now: number, locale: Locale): string {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0) return ''
  const dur = formatDuration(startedAt, now)
  const titleAttr = dur ? ` title="${esc(t('card.elapsedTitle', { dur }, locale))}"` : ''
  return `<span class="bg-task-dur" data-live-since="${startedAt}"${titleAttr}>${esc(dur)}</span>`
}

/**
 * Renders the compact running background commands block for a Working card or subtask node.
 * - Single command: static non-button row (no `cursor: pointer`), single-line ellipsis + tooltip + live elapsed time.
 * - Multiple commands: first command + live elapsed + `+N` expand/collapse button (`data-action="toggle-bg-tasks"`).
 */
export function renderBgTasksBlock(
  card: Pick<ReviewCard, 'id' | 'activeBgTaskCount' | 'activeBgTasks' | 'activeBgTaskLabels'>,
  opts: RenderBgTasksOptions = {}
): string {
  const tasks = resolveVisibleBgTasks(card)
  if (tasks.length === 0) return ''

  const locale = opts.locale ?? getLocale()
  const now = opts.now ?? Date.now()
  const totalCount = Math.max(card.activeBgTaskCount ?? 0, tasks.length)
  const first = tasks[0]
  const remaining = tasks.slice(1)
  const extraCount = Math.max(totalCount - 1, remaining.length)
  const canExpand = remaining.length > 0
  const isExpanded = Boolean(canExpand && opts.expanded)

  const boxClasses = ['bg-tasks-box']
  if (opts.compact) boxClasses.push('is-compact')
  if (opts.subtask) boxClasses.push('is-subtask')
  if (isExpanded) boxClasses.push('is-expanded')

  let toggleBtnHtml = ''
  if (canExpand) {
    const ariaLabel = isExpanded
      ? t('card.bgTasksCollapseAria', undefined, locale)
      : t('card.bgTasksExpandAria', { count: totalCount }, locale)
    toggleBtnHtml = `<button class="bg-tasks-toggle${isExpanded ? ' is-expanded' : ''}" type="button" data-action="toggle-bg-tasks" data-id="${esc(card.id)}" aria-expanded="${isExpanded}" aria-label="${esc(ariaLabel)}" title="${esc(ariaLabel)}"><span class="bg-tasks-more">+${extraCount}</span>${renderBgTaskChevron(isExpanded)}</button>`
  } else if (extraCount > 0) {
    toggleBtnHtml = `<span class="bg-tasks-more-static">+${extraCount}</span>`
  }

  const listHtml = isExpanded
    ? `<ul class="bg-tasks-list" role="list">${remaining
        .map(
          (item) =>
            `<li class="bg-task-subrow">${renderBgTaskTerminalIcon()}<span class="bg-task-cmd" title="${esc(item.label)}">${esc(item.label)}</span>${renderBgTaskElapsedHtml(item.startedAt, now, locale)}</li>`
        )
        .join('')}</ul>`
    : ''

  const runningTitle = t('card.bgTasksRunningTitle', undefined, locale)
  return `<div class="${boxClasses.join(' ')}" data-bg-tasks-card="${esc(card.id)}"><div class="bg-task-row${canExpand ? ' has-toggle' : ''}"><span class="bg-task-ico-wrap" title="${esc(runningTitle)}">${renderBgTaskTerminalIcon()}</span><span class="bg-task-cmd" title="${esc(first.label)}">${esc(first.label)}</span>${renderBgTaskElapsedHtml(first.startedAt, now, locale)}${toggleBtnHtml}</div>${listHtml}</div>`
}
