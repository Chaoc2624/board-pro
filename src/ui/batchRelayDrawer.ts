// Pure state machine and HTML renderer for the Unread subbar batch-relay trigger and drawer.
// Reuses compact model-picker primitives from resumeSwitcher.ts so panel.ts only wires thin RPC events.
import type { MessageKey } from '../i18n/index'
import type {
  BatchRelayCandidate,
  BatchRelayExclusionReason,
  BatchRelayInput,
  BatchRelayItemResult,
  BatchRelayOptionsResult,
  BatchRelayPlan,
  BatchRelayResult,
  InterruptionKind
} from '../protocol'
import { pickRecommendedAgent } from '../resumeSwitch'
import {
  catalogDraftToPayload,
  reconcileCatalogDraft,
  renderCompactModelPicker,
  resolveCatalogSelection,
  resolveLocaleHint,
  resolveTranslator,
  selectCatalogAgent,
  selectCatalogEffort,
  selectCatalogModel,
  type CachedResumeCatalog,
  type SwitcherDraft,
  type TranslateOrLocale,
  type TranslatorFn
} from './resumeSwitcher'
import { agentLabel, esc } from './shared'

export type BatchRelayInterruptionTone = 'is-quota' | 'is-failed' | 'is-warn'

export type CachedBatchRelayOptions =
  | BatchRelayOptionsResult
  | (CachedResumeCatalog & { recommendedAgent?: string | null })

export interface BatchRelayDrawerState {
  open: boolean
  selectedIds: Set<string>
  optionsLoading: boolean
  /** True while background SWR refresh is updating cached catalog data without blocking the drawer. */
  optionsRefreshing?: boolean
  optionsError: string | null
  options?: BatchRelayOptionsResult
  agent: string
  model: string | null
  effort: string | null
  /** True once the user explicitly picked an agent/model/effort in this drawer session. */
  userTouchedModel?: boolean
  submitting: boolean
  result?: BatchRelayResult
  validationError: string | null
}

export interface RenderBatchRelaySubbarOptions {
  disabled?: boolean
}

export interface RenderBatchRelayDrawerOptions {
  now?: number
}

export type BeginBatchRelaySubmitResult =
  | { ok: true; state: BatchRelayDrawerState; input: BatchRelayInput }
  | { ok: false; state: BatchRelayDrawerState; reason: string }

const INTERRUPTION_KEY: Record<InterruptionKind, MessageKey> = {
  quota: 'interruption.quota',
  network: 'interruption.network',
  cancelled: 'interruption.cancelled',
  failed: 'interruption.failed',
  stalled: 'interruption.stalled'
}

export function interruptionToneClass(kind: InterruptionKind): BatchRelayInterruptionTone {
  switch (kind) {
    case 'quota':
      return 'is-quota'
    case 'network':
    case 'stalled':
      return 'is-warn'
    case 'failed':
    case 'cancelled':
      return 'is-failed'
  }
}

// ───────────────────────────── subbar entry ─────────────────────────────

export function shouldShowBatchRelaySubbarButton(plan: BatchRelayPlan, eligibleCount: number): boolean {
  return eligibleCount >= 2 && plan.candidates.length > 0
}

export function renderBatchRelaySubbarButton(
  plan: BatchRelayPlan,
  eligibleCount: number,
  tOrLocale?: TranslateOrLocale,
  opts: RenderBatchRelaySubbarOptions = {}
): string {
  if (!shouldShowBatchRelaySubbarButton(plan, eligibleCount)) return ''
  const tr = resolveTranslator(tOrLocale)
  const count = plan.defaultSelectedIds.length > 0 ? plan.defaultSelectedIds.length : plan.candidates.length
  const label = tr('panel.review.subbar.batchRelay', { count })
  const title = tr('panel.review.subbar.batchRelayTitle')
  const disabled = opts.disabled ? ' disabled' : ''
  return `<button class="btn btn-xs subbar-batch-relay-btn" type="button" data-action="batch-relay-open" title="${esc(title)}" aria-label="${esc(title)}"${disabled}>${esc(label)}</button>`
}

// ───────────────────────────── state transitions ─────────────────────────────

export function createBatchRelayDrawerState(): BatchRelayDrawerState {
  return {
    open: false,
    selectedIds: new Set<string>(),
    optionsLoading: false,
    optionsRefreshing: false,
    optionsError: null,
    options: undefined,
    agent: '',
    model: null,
    effort: null,
    userTouchedModel: false,
    submitting: false,
    result: undefined,
    validationError: null
  }
}

export function openBatchRelayDrawer(
  plan: BatchRelayPlan,
  cachedOptions?: CachedBatchRelayOptions | null
): BatchRelayDrawerState {
  const base: BatchRelayDrawerState = {
    open: true,
    selectedIds: new Set<string>(plan.defaultSelectedIds),
    optionsLoading: true,
    optionsRefreshing: false,
    optionsError: null,
    options: undefined,
    agent: '',
    model: null,
    effort: null,
    userTouchedModel: false,
    submitting: false,
    result: undefined,
    validationError: null
  }
  return cachedOptions ? applyCachedBatchRelayOptions(base, cachedOptions) : base
}

export function closeBatchRelayDrawer(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (!state.open) return state
  return { ...state, open: false, submitting: false, validationError: null }
}

/** Prunes selection IDs that are no longer present in the latest unread candidate list. */
export function syncBatchRelayDrawerPlan(state: BatchRelayDrawerState, plan: BatchRelayPlan): BatchRelayDrawerState {
  if (!state.open) return state
  const allowed = new Set(plan.candidates.map((c) => c.cardId))
  const next = new Set<string>()
  for (const id of state.selectedIds) {
    if (allowed.has(id)) next.add(id)
  }
  return { ...state, selectedIds: next }
}

export function toggleBatchRelayItem(state: BatchRelayDrawerState, cardId: string): BatchRelayDrawerState {
  if (state.submitting) return state
  const next = new Set(state.selectedIds)
  if (next.has(cardId)) next.delete(cardId)
  else next.add(cardId)
  return { ...state, selectedIds: next, validationError: null }
}

export function selectAllBatchRelayItems(state: BatchRelayDrawerState, plan: BatchRelayPlan): BatchRelayDrawerState {
  if (state.submitting) return state
  return {
    ...state,
    selectedIds: new Set(plan.candidates.map((c) => c.cardId)),
    validationError: null
  }
}

export function selectRecommendedBatchRelayItems(
  state: BatchRelayDrawerState,
  plan: BatchRelayPlan
): BatchRelayDrawerState {
  if (state.submitting) return state
  return {
    ...state,
    selectedIds: new Set(plan.defaultSelectedIds),
    validationError: null
  }
}

export function clearBatchRelaySelection(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (state.submitting) return state
  return { ...state, selectedIds: new Set<string>(), validationError: null }
}

export function beginBatchRelayOptionsLoad(state: BatchRelayDrawerState): BatchRelayDrawerState {
  return { ...state, optionsLoading: true, optionsError: null }
}

/** Hydrates the drawer from a warm in-memory catalog so model options paint in 0ms while SWR refreshes in background. */
export function applyCachedBatchRelayOptions(
  state: BatchRelayDrawerState,
  cachedOptions: CachedBatchRelayOptions | null | undefined
): BatchRelayDrawerState {
  if (!cachedOptions || ('ok' in cachedOptions && !cachedOptions.ok) || cachedOptions.agents.length === 0) {
    return state
  }
  const recommendedAgent =
    cachedOptions.recommendedAgent ??
    pickRecommendedAgent({
      currentAgent: '',
      interruptionKind: 'quota',
      agents: cachedOptions.agents,
      prefs: cachedOptions.prefs
    })
  const opts: BatchRelayOptionsResult = {
    ok: true,
    agents: cachedOptions.agents,
    recommendedAgent,
    prefs: cachedOptions.prefs
  }
  const currentDraft: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const nextDraft = reconcileCatalogDraft(opts, currentDraft, Boolean(state.userTouchedModel))
  return {
    ...state,
    optionsLoading: false,
    optionsRefreshing: true,
    optionsError: null,
    options: opts,
    agent: nextDraft.agent,
    model: nextDraft.model,
    effort: nextDraft.effort,
    validationError: null
  }
}

export function applyBatchRelayOptions(
  state: BatchRelayDrawerState,
  options: BatchRelayOptionsResult,
  tOrLocale?: TranslateOrLocale
): BatchRelayDrawerState {
  const tr = resolveTranslator(tOrLocale)
  if (!options.ok) {
    return {
      ...state,
      optionsLoading: false,
      optionsRefreshing: false,
      optionsError: options.message || tr('resume.loadFailed'),
      options
    }
  }
  const currentDraft: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const nextDraft = reconcileCatalogDraft(options, currentDraft, Boolean(state.userTouchedModel))
  return {
    ...state,
    optionsLoading: false,
    optionsRefreshing: false,
    optionsError: null,
    options,
    agent: nextDraft.agent,
    model: nextDraft.model,
    effort: nextDraft.effort,
    validationError: null
  }
}

/** Merges fresh SWR batch options without overriding checked items or a still-valid model selection. */
export function mergeBatchRelayOptions(
  state: BatchRelayDrawerState,
  freshOptions: BatchRelayOptionsResult,
  tOrLocale?: TranslateOrLocale
): BatchRelayDrawerState {
  if (!freshOptions.ok) {
    // Keep usable warm-cached model controls intact instead of replacing the picker with an error banner.
    if (state.options?.ok) {
      return {
        ...state,
        optionsLoading: false,
        optionsRefreshing: false
      }
    }
    return applyBatchRelayOptions(state, freshOptions, tOrLocale)
  }
  const currentDraft: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const nextDraft = reconcileCatalogDraft(freshOptions, currentDraft, Boolean(state.userTouchedModel))
  return {
    ...state,
    optionsLoading: false,
    optionsRefreshing: false,
    optionsError: null,
    options: freshOptions,
    agent: nextDraft.agent,
    model: nextDraft.model,
    effort: nextDraft.effort
  }
}

export function failBatchRelayOptions(state: BatchRelayDrawerState, message: string): BatchRelayDrawerState {
  return { ...state, optionsLoading: false, optionsRefreshing: false, optionsError: message }
}

export function chooseBatchRelayAgent(state: BatchRelayDrawerState, agentId: string): BatchRelayDrawerState {
  if (state.submitting) return state
  const prev: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const next = selectCatalogAgent(state.options, prev, agentId)
  if (next === prev) return state
  return { ...state, agent: next.agent, model: next.model, effort: next.effort, userTouchedModel: true, validationError: null }
}

export function chooseBatchRelayModel(state: BatchRelayDrawerState, modelId: string): BatchRelayDrawerState {
  if (state.submitting) return state
  const prev: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const next = selectCatalogModel(state.options, prev, modelId)
  if (next === prev) return state
  return { ...state, agent: next.agent, model: next.model, effort: next.effort, userTouchedModel: true, validationError: null }
}

export function chooseBatchRelayEffort(state: BatchRelayDrawerState, effort: string): BatchRelayDrawerState {
  if (state.submitting) return state
  const prev: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const next = selectCatalogEffort(state.options, prev, effort)
  if (next === prev) return state
  return { ...state, effort: next.effort, userTouchedModel: true, validationError: null }
}

export function canSubmitBatchRelay(state: BatchRelayDrawerState): boolean {
  if (!state.open || state.submitting || state.optionsLoading) return false
  if (state.selectedIds.size === 0) return false
  return resolveCatalogSelection(state.options, {
    agent: state.agent,
    model: state.model,
    effort: state.effort
  }).valid
}

export function beginBatchRelaySubmit(
  state: BatchRelayDrawerState,
  tOrLocale?: TranslateOrLocale
): BeginBatchRelaySubmitResult {
  const tr = resolveTranslator(tOrLocale)
  const cardIds = [...state.selectedIds]
  if (cardIds.length === 0) {
    const reason = tr('resume.batch.selectAtLeastOne')
    return { ok: false, state: { ...state, validationError: reason }, reason }
  }
  const payload = catalogDraftToPayload(state.options, {
    agent: state.agent,
    model: state.model,
    effort: state.effort
  })
  if (!payload) {
    const reason = tr('card.needsYouRoute.selectRelayModelFirst')
    return { ok: false, state: { ...state, validationError: reason }, reason }
  }
  return {
    ok: true,
    state: { ...state, submitting: true, validationError: null },
    input: { cardIds, ...payload }
  }
}

export function applyBatchRelayResult(
  state: BatchRelayDrawerState,
  result: BatchRelayResult
): BatchRelayDrawerState {
  const failedIds = result.results.filter((r) => r.status === 'failed').map((r) => r.cardId)
  const nextSelected = failedIds.length > 0 ? new Set(failedIds) : new Set<string>()
  return {
    ...state,
    submitting: false,
    result,
    selectedIds: nextSelected,
    validationError: !result.ok && result.message && result.results.length === 0 ? result.message : null
  }
}

export function failBatchRelaySubmit(state: BatchRelayDrawerState, message: string): BatchRelayDrawerState {
  return { ...state, submitting: false, validationError: message }
}

/** Keeps only failed item IDs selected so the user can retry failed relays in one click. */
export function selectFailedBatchRelayItems(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (!state.result) return state
  const failedIds = state.result.results.filter((r) => r.status === 'failed').map((r) => r.cardId)
  if (failedIds.length === 0) return state
  return {
    ...state,
    selectedIds: new Set(failedIds),
    validationError: null
  }
}

// ───────────────────────────── rendering ─────────────────────────────

function roleLabel(role: BatchRelayCandidate['role'], tr: TranslatorFn): string {
  switch (role) {
    case 'worker':
      return tr('resume.batch.roleWorker')
    case 'bot_chat':
      return tr('resume.batch.roleBotChat')
    case 'chat':
      return tr('resume.batch.roleChat')
  }
}

function exclusionTag(candidate: BatchRelayCandidate, tr: TranslatorFn): string {
  const reason: BatchRelayExclusionReason | undefined = candidate.exclusionReason
  if (!reason) return ''
  let text = ''
  if (reason === 'system_notice') {
    text = tr('resume.batch.excludeSystemNotice')
  } else if (reason === 'covered_by_workers') {
    text = tr('resume.batch.excludeCoveredByWorkers', { count: candidate.coveredWorkerCount ?? 1 })
  } else if (reason === 'already_handed_off') {
    text = tr('resume.batch.excludeAlreadyHandedOff')
  }
  return text ? `<span class="br-exclude-tag is-${esc(reason)}">${esc(text)}</span>` : ''
}

function resultIcon(status: BatchRelayItemResult['status']): string {
  if (status === 'succeeded') return '✓'
  if (status === 'skipped') return '–'
  return '!'
}

function resultStatusLabel(status: BatchRelayItemResult['status'], tr: TranslatorFn): string {
  if (status === 'succeeded') return tr('resume.batch.statusSucceeded')
  if (status === 'skipped') return tr('resume.batch.statusSkipped')
  return tr('resume.batch.statusFailed')
}

function renderCandidateRow(
  candidate: BatchRelayCandidate,
  selected: boolean,
  submitting: boolean,
  tr: TranslatorFn,
  tOrLocale?: TranslateOrLocale
): string {
  const idAttr = esc(candidate.cardId)
  const localeHint = resolveLocaleHint(tOrLocale)
  const intrText = tr(INTERRUPTION_KEY[candidate.interruptionKind])
  const intrTone = interruptionToneClass(candidate.interruptionKind)
  const excludeHtml = exclusionTag(candidate, tr)
  const dimClass = !selected && candidate.exclusionReason ? ' is-excluded' : ''
  return `<label class="br-item${selected ? ' is-selected' : ''}${dimClass}" data-br-card="${idAttr}">
    <input class="br-checkbox" type="checkbox" data-action="batch-relay-toggle" data-card-id="${idAttr}" data-id="${idAttr}"${selected ? ' checked' : ''}${submitting ? ' disabled' : ''} />
    <span class="br-item-body">
      <span class="br-item-top">
        <span class="br-item-title" title="${esc(candidate.title)}">${esc(candidate.title || tr('common.untitledChat'))}</span>
        <span class="br-intr-tag ${intrTone}" data-interruption-kind="${esc(candidate.interruptionKind)}">${esc(intrText)}</span>
      </span>
      <span class="br-item-meta">
        <span class="br-role-tag">${esc(roleLabel(candidate.role, tr))}</span>
        <span class="br-meta-text" title="${esc(candidate.workspace)}">${esc(candidate.workspace)}</span>
        <span class="br-meta-sep" aria-hidden="true">·</span>
        <span class="br-meta-text">${esc(agentLabel(candidate.agent, localeHint))}</span>
      </span>
      ${excludeHtml ? `<span class="br-item-excludes">${excludeHtml}</span>` : ''}
    </span>
  </label>`
}

function renderResultSection(result: BatchRelayResult, submitting: boolean, tr: TranslatorFn): string {
  const summary = tr('resume.batch.resultSummary', {
    succeeded: result.succeededCount,
    skipped: result.skippedCount,
    failed: result.failedCount
  })
  const rows = result.results
    .map(
      (item) => `<div class="br-result-row is-${esc(item.status)}" data-br-result-card="${esc(item.cardId)}">
        <span class="br-result-ico" aria-hidden="true">${resultIcon(item.status)}</span>
        <span class="br-result-main">
          <span class="br-result-top">
            <span class="br-result-title" title="${esc(item.title)}">${esc(item.title)}</span>
            <span class="br-result-badge">${esc(resultStatusLabel(item.status, tr))}</span>
          </span>
          <span class="br-result-msg">${esc(item.message)}</span>
        </span>
      </div>`
    )
    .join('')

  const retryBtn =
    result.failedCount > 0
      ? `<button class="btn btn-xs br-retry-btn" type="button" data-action="batch-relay-retry-failed"${submitting ? ' disabled' : ''}>${esc(tr('resume.batch.retryFailed', { count: result.failedCount }))}</button>`
      : ''

  return `<div class="br-results" role="status">
    <div class="br-results-head">
      <span class="br-results-summary">${esc(summary)}</span>
      ${retryBtn}
    </div>
    ${rows ? `<div class="br-results-list">${rows}</div>` : ''}
  </div>`
}

export function renderBatchRelayDrawer(
  state: BatchRelayDrawerState,
  plan: BatchRelayPlan,
  tOrLocale?: TranslateOrLocale,
  opts: RenderBatchRelayDrawerOptions = {}
): string {
  if (!state.open) return ''
  const tr = resolveTranslator(tOrLocale)
  const totalCount = plan.candidates.length
  const selectedCount = state.selectedIds.size
  const disabledAttr = state.submitting ? ' disabled' : ''

  const bulkBarHtml =
    totalCount > 0
      ? `<div class="br-bulk-bar">
          <button class="br-bulk-btn" type="button" data-action="batch-relay-select-all"${disabledAttr}>${esc(tr('resume.batch.selectAll'))}</button>
          <button class="br-bulk-btn" type="button" data-action="batch-relay-select-recommended"${disabledAttr}>${esc(tr('resume.batch.selectRecommended'))}</button>
          <button class="br-bulk-btn" type="button" data-action="batch-relay-clear"${disabledAttr}>${esc(tr('resume.batch.clearSelection'))}</button>
        </div>`
      : ''

  const listHtml =
    totalCount > 0
      ? `<div class="br-list">${plan.candidates
          .map((c) => renderCandidateRow(c, state.selectedIds.has(c.cardId), state.submitting, tr, tOrLocale))
          .join('')}</div>`
      : `<div class="br-empty">${esc(tr('resume.batch.emptyCandidates'))}</div>`

  const modelHtml = `<div class="br-model-sec">
    <div class="br-sec-title">${esc(tr('resume.batch.modelSectionTitle'))}</div>
    ${renderCompactModelPicker({
      agentAction: 'batch-relay-agent',
      modelAction: 'batch-relay-model',
      effortAction: 'batch-relay-effort',
      loading: state.optionsLoading,
      error: state.optionsError,
      catalog: state.options,
      draft: { agent: state.agent, model: state.model, effort: state.effort },
      disabled: state.submitting,
      now: opts.now,
      tOrLocale: tr
    })}
  </div>`

  const runningHtml = state.submitting
    ? `<div class="br-running-hint" role="status">${esc(tr('resume.batch.runningHint'))}</div>`
    : ''
  const errorHtml = state.validationError
    ? `<div class="br-error" role="alert">${esc(state.validationError)}</div>`
    : ''
  const resultsHtml = state.result ? renderResultSection(state.result, state.submitting, tr) : ''

  const submitLabel = state.submitting
    ? tr('resume.batch.submitting', { count: selectedCount })
    : tr('resume.batch.submit', { count: selectedCount })

  return `<div class="br-overlay" data-br-overlay="1">
    <div class="br-backdrop" data-action="batch-relay-close"></div>
    <section class="br-drawer" role="dialog" aria-modal="true" aria-label="${esc(tr('resume.batch.title'))}">
      <header class="br-head">
        <div class="br-head-text">
          <div class="br-title">${esc(tr('resume.batch.title'))}</div>
          <div class="br-subtitle">${esc(tr('resume.batch.subtitle', { selected: selectedCount, total: totalCount }))}</div>
        </div>
        <button class="icon-btn br-close-btn" type="button" data-action="batch-relay-close" aria-label="${esc(tr('resume.batch.closeAria'))}" title="${esc(tr('common.close'))}"${disabledAttr}>✕</button>
      </header>
      <div class="br-body">
        ${bulkBarHtml}
        ${listHtml}
        ${modelHtml}
        ${runningHtml}
        ${errorHtml}
        ${resultsHtml}
      </div>
      <footer class="br-foot">
        <button class="rs-btn" type="button" data-action="batch-relay-close"${disabledAttr}>${esc(tr('common.close'))}</button>
        <button class="rs-btn is-primary br-submit-btn" type="button" data-action="batch-relay-submit"${canSubmitBatchRelay(state) ? '' : ' disabled'}>${esc(submitLabel)}</button>
      </footer>
    </section>
  </div>`
}
