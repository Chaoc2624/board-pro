// Pure state machine and narrow-sidebar HTML renderer for the Batch Handoff / Pick up trigger and drawer.
//
// Features (v0.10.14):
// - Dual mode in one compact drawer: 「换模型交接」(default) + 「原模型继续」.
// - Reuses `resumeSwitcher.ts` searchable Agent + model + effort picker (zero native `<select>`).
// - Collapsed 36px target-model summary strip in relay mode so 320px/360px sidebars keep maximum
//   space for the tree-grouped interrupted candidate list.
// - Tree-level anti-stampede mutual exclusion: selecting an interrupted coordinator covers its
//   descendants; manually selecting a covered descendant unselects the ancestor with an inline warning.
// - Live per-item progress bar (`batchRelay.progress`) + one-click failed-item retry + optional
//   system failure notice dismissal.
import {
  inferDefaultBatchMode,
  type BatchRelayDefaultModeReason
} from '../batchRelay'
import type { MessageKey } from '../i18n/index'
import type {
  BatchRelayCandidate,
  BatchRelayExclusionReason,
  BatchRelayInput,
  BatchRelayItemResult,
  BatchRelayMode,
  BatchRelayOptionsResult,
  BatchRelayPlan,
  BatchRelayProgressEvent,
  BatchRelayResult,
  BatchRelayTreeGroup,
  InterruptionKind
} from '../protocol'
import { pickRecommendedAgent } from '../resumeSwitch'
import {
  agentIconHtml,
  agentTooltip,
  catalogDraftToPayload,
  isSelectableResumeAgent,
  modelHasNativeOnlyModes,
  modelRowText,
  quotaLabel,
  reconcileCatalogDraft,
  resolveCatalogSelection,
  resolveLocaleHint,
  resolveTranslator,
  searchModels,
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
export type BatchRelayFilter = 'all' | 'quota'

export type CachedBatchRelayOptions =
  | BatchRelayOptionsResult
  | (CachedResumeCatalog & { recommendedAgent?: string | null })

export interface BatchRelayScope {
  parentId: string
  parentTitle?: string
  cardIds?: Set<string>
}

export interface BatchRelayDrawerState {
  open: boolean
  mode: BatchRelayMode
  /** Auto-inferred default mode reason captured when the drawer opens. */
  inferredModeReason?: BatchRelayDefaultModeReason | null
  /** True once the user manually clicked a mode switch tab in this drawer session. */
  userTouchedMode?: boolean
  filter: BatchRelayFilter
  selectedIds: Set<string>
  expandedTreeIds: Set<string>
  dismissNotices: boolean
  /** Optional single-tree scope when launched from a running parent card's `Retry failed (N)` button. */
  scope?: BatchRelayScope | null
  optionsLoading: boolean
  /** True while background SWR refresh is updating cached catalog data without blocking the drawer. */
  optionsRefreshing?: boolean
  optionsError: string | null
  options?: BatchRelayOptionsResult
  agent: string
  model: string | null
  effort: string | null
  /** True when the searchable Agent/model/effort picker panel is expanded inside the drawer. */
  pickerExpanded: boolean
  /** Search query inside the inline searchable model picker. */
  pickerQuery: string
  /** True once the user explicitly picked an agent/model/effort in this drawer session. */
  userTouchedModel?: boolean
  submitting: boolean
  activeRunId?: string | null
  progress?: BatchRelayProgressEvent | null
  liveResults?: BatchRelayItemResult[]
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

const CHECK_SVG =
  '<svg class="rs-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.4 3 3 6-6.6" /></svg>'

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
  const inferred = inferDefaultBatchMode(plan)
  const isResume = inferred.mode === 'resume'
  const label = tr(isResume ? 'panel.review.subbar.batchContinue' : 'panel.review.subbar.batchRelay', { count })
  const title = tr(isResume ? 'panel.review.subbar.batchContinueTitle' : 'panel.review.subbar.batchRelayTitle')
  const disabled = opts.disabled ? ' disabled' : ''
  return `<button class="btn btn-xs subbar-batch-relay-btn" type="button" data-action="batch-relay-open" data-default-mode="${inferred.mode}" title="${esc(title)}" aria-label="${esc(title)}"${disabled}>${esc(label)}</button>`
}

// ───────────────────────────── state transitions ─────────────────────────────

export function createBatchRelayDrawerState(): BatchRelayDrawerState {
  return {
    open: false,
    mode: 'relay',
    inferredModeReason: null,
    userTouchedMode: false,
    filter: 'all',
    selectedIds: new Set<string>(),
    expandedTreeIds: new Set<string>(),
    dismissNotices: true,
    scope: null,
    optionsLoading: false,
    optionsRefreshing: false,
    optionsError: null,
    options: undefined,
    agent: '',
    model: null,
    effort: null,
    pickerExpanded: false,
    pickerQuery: '',
    userTouchedModel: false,
    submitting: false,
    activeRunId: null,
    progress: null,
    liveResults: [],
    result: undefined,
    validationError: null
  }
}

export function openBatchRelayDrawer(
  plan: BatchRelayPlan,
  cachedOptions?: CachedBatchRelayOptions | null,
  scope?: BatchRelayScope | null
): BatchRelayDrawerState {
  const inferred = inferDefaultBatchMode(plan)
  const base: BatchRelayDrawerState = {
    open: true,
    mode: inferred.mode,
    inferredModeReason: inferred.reason,
    userTouchedMode: false,
    filter: 'all',
    selectedIds: new Set<string>(plan.defaultSelectedIds),
    expandedTreeIds: new Set<string>(),
    dismissNotices: (plan.systemNoticeIds?.length ?? 0) > 0,
    scope: scope ?? null,
    optionsLoading: true,
    optionsRefreshing: false,
    optionsError: null,
    options: undefined,
    agent: '',
    model: null,
    effort: null,
    pickerExpanded: false,
    pickerQuery: '',
    userTouchedModel: false,
    submitting: false,
    activeRunId: null,
    progress: null,
    liveResults: [],
    result: undefined,
    validationError: null
  }
  return cachedOptions ? applyCachedBatchRelayOptions(base, cachedOptions) : base
}

export function closeBatchRelayDrawer(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (!state.open) return state
  return { ...state, open: false, submitting: false, pickerExpanded: false, pickerQuery: '', validationError: null }
}

/** Prunes selection IDs that are no longer present in the latest candidate list. */
export function syncBatchRelayDrawerPlan(state: BatchRelayDrawerState, plan: BatchRelayPlan): BatchRelayDrawerState {
  if (!state.open) return state
  const allowed = new Set(plan.candidates.map((c) => c.cardId))
  const next = new Set<string>()
  for (const id of state.selectedIds) {
    if (allowed.has(id)) next.add(id)
  }
  return { ...state, selectedIds: next }
}

export function setBatchRelayMode(state: BatchRelayDrawerState, mode: BatchRelayMode): BatchRelayDrawerState {
  if (state.submitting) return state
  if (state.mode === mode) {
    return state.userTouchedMode ? state : { ...state, userTouchedMode: true }
  }
  return {
    ...state,
    mode,
    userTouchedMode: true,
    pickerExpanded: mode === 'relay' ? state.pickerExpanded : false,
    validationError: null
  }
}

export function setBatchRelayFilter(state: BatchRelayDrawerState, filter: BatchRelayFilter): BatchRelayDrawerState {
  if (state.submitting || state.filter === filter) return state
  return { ...state, filter }
}

export function toggleBatchRelayPicker(state: BatchRelayDrawerState, force?: boolean): BatchRelayDrawerState {
  if (state.submitting || state.mode !== 'relay') return state
  const nextExpanded = typeof force === 'boolean' ? force : !state.pickerExpanded
  return {
    ...state,
    pickerExpanded: nextExpanded,
    ...(nextExpanded ? {} : { pickerQuery: '' })
  }
}

export function setBatchRelayPickerQuery(state: BatchRelayDrawerState, query: string): BatchRelayDrawerState {
  if (state.pickerQuery === query) return state
  return { ...state, pickerQuery: query }
}

export function toggleBatchRelayTreeExpand(state: BatchRelayDrawerState, treeId: string): BatchRelayDrawerState {
  const next = new Set(state.expandedTreeIds)
  if (next.has(treeId)) next.delete(treeId)
  else next.add(treeId)
  return { ...state, expandedTreeIds: next }
}

export function toggleBatchRelayDismissNotices(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (state.submitting) return state
  return { ...state, dismissNotices: !state.dismissNotices, validationError: null }
}

/**
 * Toggles a single candidate with tree-level anti-stampede mutual exclusion when `plan` is provided:
 * - Checking a `root_takeover` ancestor automatically unchecks its covered descendants.
 * - Checking a `covered_by_ancestor` descendant automatically unchecks its covering ancestor.
 */
export function toggleBatchRelayItem(
  state: BatchRelayDrawerState,
  cardId: string,
  plan?: BatchRelayPlan
): BatchRelayDrawerState {
  if (state.submitting) return state
  const next = new Set(state.selectedIds)
  const wasSelected = next.has(cardId)
  if (wasSelected) {
    next.delete(cardId)
  } else {
    next.add(cardId)
    if (plan) {
      const cand = plan.candidates.find((c) => c.cardId === cardId)
      if (cand?.coveredDescendantIds && cand.coveredDescendantIds.length > 0) {
        for (const descId of cand.coveredDescendantIds) next.delete(descId)
      }
      if (cand?.coveredByAncestorId) {
        next.delete(cand.coveredByAncestorId)
      }
    }
  }
  return { ...state, selectedIds: next, validationError: null }
}

/** Toggles all member cards of a `working_parent_group` together. */
export function toggleBatchRelayGroup(
  state: BatchRelayDrawerState,
  groupId: string,
  plan: BatchRelayPlan
): BatchRelayDrawerState {
  if (state.submitting) return state
  const group = (plan.trees ?? []).find((g) => g.id === groupId)
  if (!group || group.memberCardIds.length === 0) return state
  const allChecked = group.memberCardIds.every((id) => state.selectedIds.has(id))
  const next = new Set(state.selectedIds)
  for (const id of group.memberCardIds) {
    if (allChecked) next.delete(id)
    else next.add(id)
  }
  return { ...state, selectedIds: next, validationError: null }
}

/** Selects all non-notice executable top-level / independent items (never simultaneously checking both an ancestor and its covered descendants). */
export function selectAllBatchRelayItems(state: BatchRelayDrawerState, plan: BatchRelayPlan): BatchRelayDrawerState {
  if (state.submitting) return state
  const ids = plan.candidates
    .filter((c) => c.exclusionReason !== 'covered_by_ancestor' && c.exclusionReason !== 'system_notice')
    .map((c) => c.cardId)
  // Fallback to all candidates when every candidate was excluded (e.g. legacy test fixtures).
  const target = ids.length > 0 ? ids : plan.candidates.map((c) => c.cardId)
  return {
    ...state,
    selectedIds: new Set(target),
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

/** Merges fresh SWR batch options without overriding checked items, search query, or a still-valid model selection. */
export function mergeBatchRelayOptions(
  state: BatchRelayDrawerState,
  freshOptions: BatchRelayOptionsResult,
  tOrLocale?: TranslateOrLocale
): BatchRelayDrawerState {
  if (!freshOptions.ok) {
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

export function chooseBatchRelayModel(
  state: BatchRelayDrawerState,
  modelId: string,
  agentId?: string
): BatchRelayDrawerState {
  if (state.submitting) return state
  const prev: SwitcherDraft = { agent: state.agent, model: state.model, effort: state.effort }
  const next = selectCatalogModel(state.options, prev, modelId, agentId)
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

export function canSubmitBatchRelay(state: BatchRelayDrawerState, plan?: BatchRelayPlan): boolean {
  if (!state.open || state.submitting) return false
  const dismissCount = state.dismissNotices ? (plan?.systemNoticeIds?.length ?? 0) : 0
  if (state.selectedIds.size === 0) {
    return dismissCount > 0
  }
  if (state.mode === 'resume') return true
  if (state.optionsLoading) return false
  return resolveCatalogSelection(state.options, {
    agent: state.agent,
    model: state.model,
    effort: state.effort
  }).valid
}

export function beginBatchRelaySubmit(
  state: BatchRelayDrawerState,
  tOrLocale?: TranslateOrLocale,
  plan?: BatchRelayPlan,
  runId?: string
): BeginBatchRelaySubmitResult {
  const tr = resolveTranslator(tOrLocale)
  const cardIds = [...state.selectedIds]
  const dismissSystemNoticeIds =
    state.dismissNotices && plan?.systemNoticeIds?.length
      ? plan.systemNoticeIds.filter((id) => !state.selectedIds.has(id))
      : []

  if (cardIds.length === 0 && dismissSystemNoticeIds.length === 0) {
    const reason = tr('resume.batch.selectAtLeastOne')
    return { ok: false, state: { ...state, validationError: reason }, reason }
  }

  let takeoverDescendantsByRoot: Record<string, string[]> | undefined
  if (plan && state.mode === 'relay') {
    const map: Record<string, string[]> = {}
    for (const id of cardIds) {
      const cand = plan.candidates.find((c) => c.cardId === id)
      if (cand?.topologyRole === 'root_takeover' && cand.coveredDescendantIds?.length) {
        const covered = cand.coveredDescendantIds.filter((did) => !state.selectedIds.has(did))
        if (covered.length > 0) map[id] = covered
      }
    }
    if (Object.keys(map).length > 0) takeoverDescendantsByRoot = map
  }

  const resolvedRunId = runId || `br-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

  if (state.mode === 'resume' || cardIds.length === 0) {
    const input: BatchRelayInput = {
      cardIds,
      mode: state.mode,
      ...(dismissSystemNoticeIds.length > 0 ? { dismissSystemNoticeIds } : {}),
      runId: resolvedRunId
    }
    return {
      ok: true,
      state: {
        ...state,
        submitting: true,
        pickerExpanded: false,
        activeRunId: resolvedRunId,
        progress: null,
        liveResults: [],
        validationError: null
      },
      input
    }
  }

  const payload = catalogDraftToPayload(state.options, {
    agent: state.agent,
    model: state.model,
    effort: state.effort
  })
  if (!payload) {
    const reason = tr('card.needsYouRoute.selectRelayModelFirst')
    return { ok: false, state: { ...state, pickerExpanded: true, validationError: reason }, reason }
  }
  const input: BatchRelayInput = {
    cardIds,
    mode: 'relay',
    ...payload,
    ...(takeoverDescendantsByRoot ? { takeoverDescendantsByRoot } : {}),
    ...(dismissSystemNoticeIds.length > 0 ? { dismissSystemNoticeIds } : {}),
    runId: resolvedRunId
  }
  return {
    ok: true,
    state: {
      ...state,
      submitting: true,
      pickerExpanded: false,
      activeRunId: resolvedRunId,
      progress: null,
      liveResults: [],
      validationError: null
    },
    input
  }
}

export function applyBatchRelayProgress(
  state: BatchRelayDrawerState,
  event: BatchRelayProgressEvent
): BatchRelayDrawerState {
  if (!state.open || !state.submitting) return state
  if (state.activeRunId && event.runId !== state.activeRunId) return state
  const prev = state.liveResults ?? []
  const nextResults = prev.some((r) => r.cardId === event.latest.cardId)
    ? prev.map((r) => (r.cardId === event.latest.cardId ? event.latest : r))
    : [...prev, event.latest]
  return {
    ...state,
    progress: event,
    liveResults: nextResults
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
    activeRunId: null,
    progress: null,
    liveResults: [],
    result,
    selectedIds: nextSelected,
    dismissNotices: false,
    validationError: !result.ok && result.message && result.results.length === 0 ? result.message : null
  }
}

export function failBatchRelaySubmit(state: BatchRelayDrawerState, message: string): BatchRelayDrawerState {
  return { ...state, submitting: false, activeRunId: null, progress: null, validationError: message }
}

/** Keeps only failed item IDs selected so the user can retry failed relays in one click. */
export function selectFailedBatchRelayItems(state: BatchRelayDrawerState): BatchRelayDrawerState {
  if (!state.result) return state
  const failedIds = state.result.results.filter((r) => r.status === 'failed').map((r) => r.cardId)
  if (failedIds.length === 0) return state
  return {
    ...state,
    selectedIds: new Set(failedIds),
    dismissNotices: false,
    validationError: null
  }
}

// ───────────────────────────── searchable model picker rendering ─────────────────────────────

export function renderBatchRelayPickerLists(
  state: BatchRelayDrawerState,
  now: number,
  tOrLocale?: TranslateOrLocale
): string {
  const tr = resolveTranslator(tOrLocale)
  if (state.optionsLoading) {
    return `<div class="rs-empty">${esc(tr('resume.loading'))}</div>`
  }
  if (state.optionsError || !state.options?.ok) {
    return `<div class="rs-empty">${esc(state.optionsError || state.options?.message || tr('resume.loadFailed'))}</div>`
  }
  const agents = state.options.agents
  const q = state.pickerQuery.trim()
  if (q) {
    const rows = searchModels(state.options, q)
    if (rows.length === 0) {
      return `<div class="rs-empty">${esc(tr('resume.noSearchMatch', { query: q }))}</div>`
    }
    const items = rows
      .map(({ agent, model }) => {
        const selected = state.agent === agent.id && state.model === model.id
        const dim = !isSelectableResumeAgent(agent)
        return `<button class="rs-row${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}" type="button" data-action="batch-relay-model" data-agent="${esc(agent.id)}" data-model="${esc(model.id)}" role="option" aria-selected="${selected}" ${dim ? 'aria-disabled="true"' : ''} title="${esc(agentTooltip(agent, now, tr))}"><span class="rs-row-ico">${agentIconHtml(agent)}</span><span class="rs-row-text">${esc(modelRowText(agent, model))}</span>${selected ? CHECK_SVG : ''}</button>`
      })
      .join('')
    return `<div class="rs-results" role="listbox">${items}</div>`
  }

  const rail = agents
    .map((agent) => {
      const selected = state.agent === agent.id
      const dim = !isSelectableResumeAgent(agent)
      return `<button class="rs-agent${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}" type="button" data-action="batch-relay-agent" data-agent="${esc(agent.id)}" aria-label="${esc(agent.name)}" aria-pressed="${selected}" ${dim ? 'aria-disabled="true"' : ''} title="${esc(agentTooltip(agent, now, tr))}">${agentIconHtml(agent)}</button>`
    })
    .join('')

  const activeAgent = agents.find((a) => a.id === state.agent) ?? agents.find(isSelectableResumeAgent)
  const modelsHtml = !activeAgent
    ? `<div class="rs-empty">${esc(tr('resume.noAgents'))}</div>`
    : activeAgent.models.length === 0
      ? `<div class="rs-empty">${esc(tr('resume.noModels'))}</div>`
      : activeAgent.models
          .map((model) => {
            const selected = state.agent === activeAgent.id && state.model === model.id
            return `<button class="rs-row${selected ? ' is-selected' : ''}" type="button" data-action="batch-relay-model" data-agent="${esc(activeAgent.id)}" data-model="${esc(model.id)}" role="option" aria-selected="${selected}" title="${esc(model.id)}"><span class="rs-row-text">${esc(modelRowText(activeAgent, model))}</span>${selected ? CHECK_SVG : ''}</button>`
          })
          .join('')

  return `<div class="rs-cols"><div class="rs-agents" role="toolbar" aria-label="${esc(tr('resume.agentRailAria'))}">${rail}</div><div class="rs-models" role="listbox" aria-label="${esc(tr('resume.modelListAria'))}">${modelsHtml}</div></div>`
}

function renderTargetModelSection(
  state: BatchRelayDrawerState,
  now: number,
  tr: TranslatorFn
): string {
  const disabledAttr = state.submitting ? ' disabled' : ''
  const resolved = resolveCatalogSelection(state.options, {
    agent: state.agent,
    model: state.model,
    effort: state.effort
  })
  const selectedAg = resolved.agent
  const selectedMod = resolved.model
  const effortObj = selectedMod?.efforts.find((e) => e.value === state.effort)

  let summaryContentHtml = ''
  if (state.optionsLoading) {
    summaryContentHtml = `<span class="br-target-loading">${esc(tr('resume.loading'))}</span>`
  } else if (state.optionsError || !state.options?.ok) {
    summaryContentHtml = `<span class="br-target-error">${esc(state.optionsError || state.options?.message || tr('resume.loadFailed'))}</span>`
  } else if (selectedAg && selectedMod) {
    const q = quotaLabel(selectedAg, now, tr)
    const parts = [selectedMod.label, effortObj?.label].filter(Boolean).join(' · ')
    summaryContentHtml = `<span class="br-target-ico">${agentIconHtml(selectedAg)}</span>
      <span class="br-target-text" title="${esc(`${selectedAg.name} · ${parts}`)}">${esc(parts)}</span>
      ${q ? `<span class="br-target-quota is-${q.tone}">${esc(q.text)}</span>` : ''}`
  } else {
    summaryContentHtml = `<span class="br-target-placeholder">${esc(tr('resume.batch.targetPickPrompt'))}</span>`
  }

  const toggleLabel = state.pickerExpanded ? tr('resume.batch.targetCollapse') : tr('resume.batch.targetChange')
  const showPicker = state.pickerExpanded || (!state.optionsLoading && !resolved.valid && !state.optionsError)

  let pickerPanelHtml = ''
  if (showPicker) {
    const showControls = !state.optionsLoading && state.options?.ok
    const effortsHtml =
      showControls && selectedMod
        ? selectedMod.efforts.length === 0
          ? `<div class="cmp-effort-none">${esc(tr('resume.noEfforts'))}</div>`
          : `<div class="cmp-efforts" role="group" aria-label="${esc(tr('resume.effortAria'))}">${selectedMod.efforts
              .map((e) => {
                const active = state.effort === e.value
                return `<button class="cmp-effort-btn${active ? ' is-selected' : ''}" type="button" data-action="batch-relay-effort" data-effort="${esc(e.value)}" aria-pressed="${active}"${disabledAttr}>${esc(e.label)}</button>`
              })
              .join('')}</div>`
        : ''
    const nativeHint =
      showControls && modelHasNativeOnlyModes(selectedMod)
        ? `<div class="cmp-hint">${esc(tr('resume.nativePickerHint'))}</div>`
        : ''

    pickerPanelHtml = `<div class="br-picker-panel" data-br-picker="1">
      <label class="rs-search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.4" /><path d="m10.4 10.4 3.4 3.4" /></svg><input type="text" data-br-search="1" value="${esc(state.pickerQuery)}" placeholder="${esc(tr('resume.searchPlaceholder'))}" aria-label="${esc(tr('resume.searchAria'))}" autocomplete="off" spellcheck="false" ${showControls && !state.submitting ? '' : 'disabled'} /></label>
      <div class="rs-lists br-picker-lists" data-br-picker-lists="1">${renderBatchRelayPickerLists(state, now, tr)}</div>
      ${effortsHtml}
      ${nativeHint}
    </div>`
  }

  return `<div class="br-target-sec">
    <div class="br-target-strip">
      <span class="br-target-prefix">${esc(tr('resume.batch.targetLabel'))}</span>
      <span class="br-target-value">${summaryContentHtml}</span>
      <button class="br-target-toggle" type="button" data-action="batch-relay-picker-toggle" aria-expanded="${showPicker}"${disabledAttr}>${esc(toggleLabel)}</button>
    </div>
    ${pickerPanelHtml}
  </div>`
}

// ───────────────────────────── candidate tree rendering ─────────────────────────────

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

function exclusionTag(candidate: BatchRelayCandidate, tr: TranslatorFn, coveredBySelectedAncestor: boolean): string {
  if (coveredBySelectedAncestor) {
    return `<span class="br-exclude-tag is-covered_by_ancestor">${esc(tr('resume.batch.coveredByAncestor'))}</span>`
  }
  const reason: BatchRelayExclusionReason | undefined = candidate.exclusionReason
  if (!reason) return ''
  let text = ''
  if (reason === 'system_notice') {
    text = tr('resume.batch.excludeSystemNotice')
  } else if (reason === 'covered_by_workers') {
    text = tr('resume.batch.excludeCoveredByWorkers', { count: candidate.coveredWorkerCount ?? 1 })
  } else if (reason === 'covered_by_ancestor') {
    text = tr('resume.batch.coveredByAncestor')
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
  opts: {
    selected: boolean
    submitting: boolean
    nested?: boolean
    coveredBySelectedAncestor?: boolean
    takeoverExpandBtn?: string
    leafHint?: string
    tr: TranslatorFn
    tOrLocale?: TranslateOrLocale
  }
): string {
  const { selected, submitting, tr, tOrLocale } = opts
  const idAttr = esc(candidate.cardId)
  const localeHint = resolveLocaleHint(tOrLocale)
  const intrText = tr(INTERRUPTION_KEY[candidate.interruptionKind])
  const intrTone = interruptionToneClass(candidate.interruptionKind)
  const excludeHtml = exclusionTag(candidate, tr, Boolean(opts.coveredBySelectedAncestor))
  const dimClass = !selected && (candidate.exclusionReason || opts.coveredBySelectedAncestor) ? ' is-excluded' : ''
  const nestedClass = opts.nested ? ' is-nested' : ''

  const takeoverBadge =
    candidate.topologyRole === 'root_takeover' && (candidate.coveredDescendantIds?.length ?? 0) > 0 && selected
      ? `<span class="br-takeover-tag">${esc(tr('resume.batch.takeoverBadge', { count: candidate.coveredDescendantIds!.length }))}</span>`
      : ''
  const leafHintHtml = opts.leafHint ? `<span class="br-leaf-hint">${esc(opts.leafHint)}</span>` : ''

  return `<div class="br-item-wrap${nestedClass}">
    <label class="br-item${selected ? ' is-selected' : ''}${dimClass}${nestedClass}" data-br-card="${idAttr}">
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
        ${
          takeoverBadge || excludeHtml || leafHintHtml || opts.takeoverExpandBtn
            ? `<span class="br-item-excludes">${takeoverBadge}${leafHintHtml}${excludeHtml}${opts.takeoverExpandBtn || ''}</span>`
            : ''
        }
      </span>
    </label>
  </div>`
}

function renderTreeGroups(
  state: BatchRelayDrawerState,
  plan: BatchRelayPlan,
  tr: TranslatorFn,
  tOrLocale?: TranslateOrLocale
): { html: string; visibleCount: number; hasLeafOverrideWarn: boolean } {
  const byId = new Map(plan.candidates.map((c) => [c.cardId, c]))
  const matchesFilter = (c: BatchRelayCandidate): boolean =>
    state.filter === 'all' || c.interruptionKind === 'quota'

  const trees: BatchRelayTreeGroup[] =
    plan.trees && plan.trees.length > 0
      ? plan.trees
      : plan.candidates
          .filter((c) => c.exclusionReason !== 'system_notice')
          .map((c) => ({
            id: `standalone:${c.cardId}`,
            kind: 'standalone' as const,
            rootId: c.cardId,
            rootTitle: c.title,
            parentIsWorking: false,
            memberCardIds: [c.cardId]
          }))

  const chunks: string[] = []
  let visibleCount = 0
  let hasLeafOverrideWarn = false

  for (const group of trees) {
    const members = group.memberCardIds.map((id) => byId.get(id)).filter((c): c is BatchRelayCandidate => Boolean(c))
    if (members.length === 0) continue

    if (group.kind === 'takeover_tree') {
      const root = members[0]
      const descendants = members.slice(1)
      const matchingMembers = members.filter(matchesFilter)
      if (matchingMembers.length === 0) continue
      visibleCount += 1

      const rootSelected = state.selectedIds.has(root.cardId)
      const anyDescSelected = descendants.some((d) => state.selectedIds.has(d.cardId))
      if (anyDescSelected && !rootSelected) hasLeafOverrideWarn = true
      const expanded = state.expandedTreeIds.has(group.id) || anyDescSelected

      const expandAria = expanded ? tr('resume.batch.collapseTreeAria') : tr('resume.batch.expandTreeAria')
      const expandBtn =
        descendants.length > 0
          ? `<button class="br-tree-toggle" type="button" data-action="batch-relay-tree-expand" data-tree-id="${esc(group.id)}" aria-expanded="${expanded}" title="${esc(expandAria)}" aria-label="${esc(expandAria)}">${expanded ? '▾' : '▸'} ${descendants.length}</button>`
          : ''

      const rootHtml = renderCandidateRow(root, {
        selected: rootSelected,
        submitting: state.submitting,
        takeoverExpandBtn: expandBtn,
        tr,
        tOrLocale
      })

      const descHtml = expanded
        ? `<div class="br-tree-children">${descendants
            .filter((d) => state.filter === 'all' || matchesFilter(d) || state.selectedIds.has(d.cardId))
            .map((d) =>
              renderCandidateRow(d, {
                selected: state.selectedIds.has(d.cardId),
                submitting: state.submitting,
                nested: true,
                coveredBySelectedAncestor: rootSelected,
                tr,
                tOrLocale
              })
            )
            .join('')}</div>`
        : ''

      chunks.push(`<div class="br-tree-group is-takeover" data-br-tree="${esc(group.id)}">${rootHtml}${descHtml}</div>`)
      continue
    }

    if (group.kind === 'working_parent_group') {
      const visibleMembers = members.filter(matchesFilter)
      if (visibleMembers.length === 0) continue
      visibleCount += visibleMembers.length
      const allChecked = visibleMembers.every((m) => state.selectedIds.has(m.cardId))
      const headerHtml = `<div class="br-group-head">
        <label class="br-group-check">
          <input class="br-checkbox" type="checkbox" data-action="batch-relay-group-toggle" data-group-id="${esc(group.id)}"${allChecked ? ' checked' : ''}${state.submitting ? ' disabled' : ''} />
          <span class="br-group-title" title="${esc(group.rootTitle)}">${esc(tr('resume.batch.workingParentGroup', { title: group.rootTitle }))}</span>
        </label>
        <span class="br-group-count">${visibleMembers.length}</span>
      </div>`
      const rowsHtml = visibleMembers
        .map((m) =>
          renderCandidateRow(m, {
            selected: state.selectedIds.has(m.cardId),
            submitting: state.submitting,
            nested: true,
            leafHint: tr('resume.batch.workingParentLeafHint'),
            tr,
            tOrLocale
          })
        )
        .join('')
      chunks.push(`<div class="br-tree-group is-working-parent" data-br-tree="${esc(group.id)}">${headerHtml}<div class="br-tree-children">${rowsHtml}</div></div>`)
      continue
    }

    const single = members[0]
    if (!matchesFilter(single)) continue
    visibleCount += 1
    chunks.push(
      renderCandidateRow(single, {
        selected: state.selectedIds.has(single.cardId),
        submitting: state.submitting,
        tr,
        tOrLocale
      })
    )
  }

  return { html: chunks.join(''), visibleCount, hasLeafOverrideWarn }
}

function renderProgressSection(
  progress: BatchRelayProgressEvent | null | undefined,
  liveResults: readonly BatchRelayItemResult[] | undefined,
  tr: TranslatorFn
): string {
  if (!progress) {
    return `<div class="br-running-hint" role="status">${esc(tr('resume.batch.runningHint'))}</div>`
  }
  const pct = progress.total > 0 ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : 0
  const label = tr('resume.batch.progress', {
    completed: progress.completed,
    total: progress.total,
    succeeded: progress.succeededCount,
    skipped: progress.skippedCount,
    failed: progress.failedCount
  })
  const rows = (liveResults ?? [])
    .slice(-4)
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

  return `<div class="br-progress-box" role="status">
    <div class="br-progress-text">${esc(label)}</div>
    <div class="br-progress-track" aria-hidden="true"><span class="br-progress-fill" style="width:${pct}%"></span></div>
    ${rows ? `<div class="br-results-list">${rows}</div>` : ''}
  </div>`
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

function autoModeHintText(state: BatchRelayDrawerState, tr: TranslatorFn): string {
  if (state.userTouchedMode || !state.inferredModeReason || state.inferredModeReason === 'empty') {
    return ''
  }
  if (state.mode === 'resume' && state.inferredModeReason === 'all_network') {
    return tr('resume.batch.autoHintAllNetwork')
  }
  if (state.mode === 'resume' && state.inferredModeReason === 'no_quota_temp') {
    return tr('resume.batch.autoHintNoQuota')
  }
  if (state.mode === 'relay' && state.inferredModeReason === 'has_quota') {
    return tr('resume.batch.autoHintHasQuota')
  }
  return ''
}

export function renderBatchRelayDrawer(
  state: BatchRelayDrawerState,
  plan: BatchRelayPlan,
  tOrLocale?: TranslateOrLocale,
  opts: RenderBatchRelayDrawerOptions = {}
): string {
  if (!state.open) return ''
  const tr = resolveTranslator(tOrLocale)
  const now = opts.now ?? Date.now()
  const nonNoticeCandidates = plan.candidates.filter((c) => c.exclusionReason !== 'system_notice')
  const totalCount = nonNoticeCandidates.length > 0 ? nonNoticeCandidates.length : plan.candidates.length
  const selectedCount = state.selectedIds.size
  const disabledAttr = state.submitting ? ' disabled' : ''

  // Compute how many covered subtasks will be taken over by currently selected root_takeover cards.
  let coveredCount = 0
  for (const c of plan.candidates) {
    if (state.selectedIds.has(c.cardId) && c.topologyRole === 'root_takeover' && c.coveredDescendantIds?.length) {
      coveredCount += c.coveredDescendantIds.filter((id) => !state.selectedIds.has(id)).length
    }
  }

  const titleText = state.scope?.parentId
    ? tr('resume.batch.titleTree')
    : state.mode === 'resume'
      ? tr('resume.batch.titleResume')
      : tr('resume.batch.title')
  const subtitleText =
    coveredCount > 0
      ? tr('resume.batch.subtitleWithCovered', { selected: selectedCount, covered: coveredCount })
      : tr('resume.batch.subtitle', { selected: selectedCount, total: totalCount })

  const modeSwitchHtml = `<div class="br-mode-bar" role="tablist" aria-label="${esc(titleText)}">
    <button class="br-mode-btn${state.mode === 'relay' ? ' is-active' : ''}" type="button" role="tab" aria-selected="${state.mode === 'relay'}" data-action="batch-relay-mode" data-mode="relay"${disabledAttr}>${esc(tr('resume.batch.modeRelay'))}</button>
    <button class="br-mode-btn${state.mode === 'resume' ? ' is-active' : ''}" type="button" role="tab" aria-selected="${state.mode === 'resume'}" data-action="batch-relay-mode" data-mode="resume"${disabledAttr}>${esc(tr('resume.batch.modeResume'))}</button>
  </div>`

  const autoHint = autoModeHintText(state, tr)
  const autoReasonAttr = autoHint && state.inferredModeReason ? ` data-br-auto-reason="${esc(state.inferredModeReason)}"` : ''
  const relayAutoHintHtml =
    state.mode === 'relay' && autoHint
      ? `<div class="br-auto-mode-hint"${autoReasonAttr}>${esc(autoHint)}</div>`
      : ''

  const targetSectionHtml =
    state.mode === 'relay'
      ? `${relayAutoHintHtml}${renderTargetModelSection(state, now, tr)}`
      : `<div class="br-resume-hint"${autoReasonAttr}>${esc(autoHint || tr('resume.batch.modeResumeHint'))}</div>`

  const quotaCount = nonNoticeCandidates.filter((c) => c.interruptionKind === 'quota').length
  const showQuotaFilter = quotaCount > 0 && quotaCount < nonNoticeCandidates.length
  const bulkBarHtml =
    nonNoticeCandidates.length > 0
      ? `<div class="br-bulk-bar">
          <div class="br-bulk-actions">
            <button class="br-bulk-btn" type="button" data-action="batch-relay-select-recommended"${disabledAttr}>${esc(tr('resume.batch.selectRecommended'))}</button>
            <button class="br-bulk-btn" type="button" data-action="batch-relay-select-all"${disabledAttr}>${esc(tr('resume.batch.selectAll'))}</button>
            <button class="br-bulk-btn" type="button" data-action="batch-relay-clear"${disabledAttr}>${esc(tr('resume.batch.clearSelection'))}</button>
          </div>
          ${
            showQuotaFilter
              ? `<div class="br-filter-pills" role="group">
                  <button class="br-filter-btn${state.filter === 'all' ? ' is-active' : ''}" type="button" data-action="batch-relay-filter" data-filter="all"${disabledAttr}>${esc(tr('resume.batch.filterAll', { count: nonNoticeCandidates.length }))}</button>
                  <button class="br-filter-btn${state.filter === 'quota' ? ' is-active' : ''}" type="button" data-action="batch-relay-filter" data-filter="quota"${disabledAttr}>${esc(tr('resume.batch.filterQuota', { count: quotaCount }))}</button>
                </div>`
              : ''
          }
        </div>`
      : ''

  const { html: treeHtml, visibleCount, hasLeafOverrideWarn } = renderTreeGroups(state, plan, tr, tOrLocale)
  const listHtml =
    visibleCount > 0
      ? `<div class="br-list">${treeHtml}</div>`
      : `<div class="br-empty">${esc(tr('resume.batch.emptyCandidates'))}</div>`

  const overrideWarnHtml = hasLeafOverrideWarn
    ? `<div class="br-warn-banner" role="status">${esc(tr('resume.batch.overrideLeafWarn'))}</div>`
    : ''

  const noticeCount = plan.systemNoticeIds?.length ?? 0
  const dismissNoticesHtml =
    noticeCount > 0
      ? `<label class="br-notice-toggle">
          <input class="br-checkbox" type="checkbox" data-action="batch-relay-dismiss-notices"${state.dismissNotices ? ' checked' : ''}${disabledAttr} />
          <span>${esc(tr('resume.batch.dismissNoticesLabel', { count: noticeCount }))}</span>
        </label>`
      : ''

  const progressHtml = state.submitting ? renderProgressSection(state.progress, state.liveResults, tr) : ''
  const errorHtml = state.validationError
    ? `<div class="br-error" role="alert">${esc(state.validationError)}</div>`
    : ''
  const resultsHtml = !state.submitting && state.result ? renderResultSection(state.result, state.submitting, tr) : ''

  const dismissOnlyCount = selectedCount === 0 && state.dismissNotices ? noticeCount : 0
  const submitLabel = state.submitting
    ? state.mode === 'resume'
      ? tr('resume.batch.submittingResume', { count: selectedCount })
      : tr('resume.batch.submitting', { count: selectedCount })
    : dismissOnlyCount > 0
      ? tr('resume.batch.submitDismissOnly', { count: dismissOnlyCount })
      : state.mode === 'resume'
        ? tr('resume.batch.submitResume', { count: selectedCount })
        : tr('resume.batch.submit', { count: selectedCount })

  return `<div class="br-overlay" data-br-overlay="1">
    <div class="br-backdrop" data-action="batch-relay-close"></div>
    <section class="br-drawer" role="dialog" aria-modal="true" aria-label="${esc(titleText)}">
      <header class="br-head">
        <div class="br-head-text">
          <div class="br-title">${esc(titleText)}</div>
          <div class="br-subtitle">${esc(subtitleText)}</div>
        </div>
        <button class="icon-btn br-close-btn" type="button" data-action="batch-relay-close" aria-label="${esc(tr('resume.batch.closeAria'))}" title="${esc(tr('common.close'))}"${disabledAttr}>✕</button>
      </header>
      <div class="br-top-sticky">
        ${modeSwitchHtml}
        ${targetSectionHtml}
      </div>
      <div class="br-body">
        ${bulkBarHtml}
        ${overrideWarnHtml}
        ${listHtml}
        ${dismissNoticesHtml}
        ${progressHtml}
        ${errorHtml}
        ${resultsHtml}
      </div>
      <footer class="br-foot">
        <button class="rs-btn" type="button" data-action="batch-relay-close"${disabledAttr}>${esc(tr('common.close'))}</button>
        <button class="rs-btn is-primary br-submit-btn" type="button" data-action="batch-relay-submit"${canSubmitBatchRelay(state, plan) ? '' : ' disabled'}>${esc(submitLabel)}</button>
      </footer>
    </section>
  </div>`
}
