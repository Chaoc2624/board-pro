// 「继续 ▾」switcher: pure state machine + HTML renderers (no DOM access), mirrored on Orca's native model picker:
// search box → Agent groups on the left → that agent's models on the right → effort scale at the bottom.
// Fast mode / Ultracode have no CLI surface, so they are never toggles — only a one-line hint when the model has them.
import type {
  ResumeAgentOption,
  ResumeModelOption,
  ResumeOptionsResult,
  ResumeSwitchPrefs,
  ReviewCard
} from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'
import { esc } from './shared'

export const NATIVE_PICKER_HINT = t('resume.nativePickerHint', undefined, 'en')
export const SEARCH_RESULT_LIMIT = 40
export const SUCCESS_STRIP_TTL_MS = 6000

export function nativePickerHint(locale: Locale = getLocale()): string {
  return t('resume.nativePickerHint', undefined, locale)
}

export interface SwitcherDraft {
  agent: string
  model: string | null
  effort: string | null
}

export type SwitcherPhase = 'loading' | 'ready' | 'submitting'

export interface SwitcherState {
  cardId: string
  phase: SwitcherPhase
  options: ResumeOptionsResult | null
  draft: SwitcherDraft
  query: string
  /** Last failure, shown inside the panel until the next attempt. */
  error: string | null
}

export interface SwitchSuccess {
  message: string
  at: number
  /** Last known card so it can stay visible in place for a moment after it left the review list. */
  card: ReviewCard
  index: number
}

// ───────────────────────────── state transitions ─────────────────────────────

export function createSwitcherState(cardId: string): SwitcherState {
  return { cardId, phase: 'loading', options: null, draft: { agent: '', model: null, effort: null }, query: '', error: null }
}

function selectableAgent(a: ResumeAgentOption): boolean {
  return !a.modelsError && a.models.length > 0 && !a.quota.exhausted
}

function pickModel(agent: ResumeAgentOption, prefs: ResumeSwitchPrefs): ResumeModelOption | null {
  if (agent.models.length === 0) return null
  const remembered = prefs.byAgent[agent.id]?.model
  return (
    agent.models.find((m) => m.id === remembered) ?? agent.models.find((m) => m.isDefault) ?? agent.models[0]
  )
}

function pickEffort(model: ResumeModelOption, preferred: string | undefined): string | null {
  if (model.efforts.length === 0) return null
  if (preferred && model.efforts.some((e) => e.value === preferred)) return preferred
  if (model.defaultEffort && model.efforts.some((e) => e.value === model.defaultEffort)) return model.defaultEffort
  if (model.efforts.some((e) => e.value === 'high')) return 'high'
  return model.efforts[Math.floor(model.efforts.length / 2)].value
}

/** Model + effort for an agent: the remembered choice when still valid, else the catalog default. */
export function draftForAgent(options: ResumeOptionsResult, agentId: string): SwitcherDraft {
  const agent = options.agents.find((a) => a.id === agentId)
  if (!agent) return { agent: agentId, model: null, effort: null }
  const model = pickModel(agent, options.prefs)
  if (!model) return { agent: agent.id, model: null, effort: null }
  return { agent: agent.id, model: model.id, effort: pickEffort(model, options.prefs.byAgent[agent.id]?.effort) }
}

/** First open: preselect the worker-recommended agent (quota aware), else the card's own agent, else any usable. */
export function applyOptions(
  state: SwitcherState,
  options: ResumeOptionsResult,
  locale: Locale = getLocale()
): SwitcherState {
  if (!options.ok) {
    return { ...state, phase: 'ready', options, error: options.message || t('resume.loadFailed', undefined, locale) }
  }
  const target =
    (options.recommendedAgent && options.agents.find((a) => a.id === options.recommendedAgent && selectableAgent(a))) ||
    options.agents.find((a) => a.id === options.currentAgent && selectableAgent(a)) ||
    options.agents.find(selectableAgent)
  return {
    ...state,
    phase: 'ready',
    options,
    error: null,
    draft: target ? draftForAgent(options, target.id) : { agent: '', model: null, effort: null }
  }
}

export function chooseAgent(state: SwitcherState, agentId: string): SwitcherState {
  if (!state.options) return state
  const agent = state.options.agents.find((a) => a.id === agentId)
  if (!agent || !selectableAgent(agent)) return state
  return { ...state, draft: draftForAgent(state.options, agentId), error: null }
}

export function chooseModel(state: SwitcherState, agentId: string, modelId: string): SwitcherState {
  if (!state.options) return state
  const agent = state.options.agents.find((a) => a.id === agentId)
  const model = agent?.models.find((m) => m.id === modelId)
  if (!agent || !model || !selectableAgent(agent)) return state
  const sameAgent = state.draft.agent === agent.id
  const effort = pickEffort(model, sameAgent ? (state.draft.effort ?? undefined) : state.options.prefs.byAgent[agent.id]?.effort)
  return { ...state, draft: { agent: agent.id, model: model.id, effort }, error: null }
}

export function chooseEffort(state: SwitcherState, effort: string): SwitcherState {
  const model = selectedModel(state)
  if (!model || !model.efforts.some((e) => e.value === effort)) return state
  return { ...state, draft: { ...state.draft, effort }, error: null }
}

export function setQuery(state: SwitcherState, query: string): SwitcherState {
  return { ...state, query }
}

export function selectedAgent(state: SwitcherState): ResumeAgentOption | undefined {
  return state.options?.agents.find((a) => a.id === state.draft.agent)
}

export function selectedModel(state: SwitcherState): ResumeModelOption | undefined {
  return selectedAgent(state)?.models.find((m) => m.id === state.draft.model)
}

export function canConfirm(state: SwitcherState): boolean {
  if (state.phase !== 'ready' || !state.options?.ok) return false
  const agent = selectedAgent(state)
  return Boolean(agent && selectableAgent(agent) && state.draft.model && selectedModel(state))
}

export function draftToRequest(state: SwitcherState): { agent: string; model?: string; effort?: string } {
  return {
    agent: state.draft.agent,
    ...(state.draft.model ? { model: state.draft.model } : {}),
    ...(state.draft.model && state.draft.effort ? { effort: state.draft.effort } : {})
  }
}

// ───────────────────────────── search ─────────────────────────────

export interface SearchRow {
  agent: ResumeAgentOption
  model: ResumeModelOption
}

/** Native-picker style search across every agent and model ("claude opus", "gemini 4"…). */
export function searchModels(options: ResumeOptionsResult | null, query: string): SearchRow[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!options || tokens.length === 0) return []
  const rows: SearchRow[] = []
  for (const agent of options.agents) {
    if (agent.modelsError) continue
    for (const model of agent.models) {
      const hay = `${agent.name} ${agent.id} ${model.label} ${model.id}`.toLowerCase()
      if (tokens.every((t) => hay.includes(t))) rows.push({ agent, model })
      if (rows.length >= SEARCH_RESULT_LIMIT) return rows
    }
  }
  return rows
}

// ───────────────────────────── text helpers ─────────────────────────────

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** `HH:MM` for resets within a day, else `M/D HH:MM`. */
export function formatResetTime(resetsAt: number | null, now: number): string {
  if (!resetsAt || resetsAt <= 0) return ''
  const d = new Date(resetsAt)
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return resetsAt - now > 20 * 60 * 60 * 1000 ? `${d.getMonth() + 1}/${d.getDate()} ${clock}` : clock
}

export function quotaLabel(
  agent: ResumeAgentOption,
  now: number,
  locale: Locale = getLocale()
): { text: string; tone: 'danger' | 'warn' | 'neutral' } | null {
  const q = agent.quota
  if (q.exhausted) {
    const reset = formatResetTime(q.resetsAt, now)
    return {
      text: reset
        ? t('resume.quotaExhaustedWithReset', { time: reset }, locale)
        : t('resume.quotaExhausted', undefined, locale),
      tone: 'danger'
    }
  }
  if (q.status === 'ok' && q.usedPercent !== null) {
    return {
      text: t('resume.quotaUsed', { percent: q.usedPercent }, locale),
      tone: q.usedPercent >= 85 ? 'warn' : 'neutral'
    }
  }
  return null
}

/** Hover text of an agent icon (the rail has no visible text). */
export function agentTooltip(agent: ResumeAgentOption, now: number, locale: Locale = getLocale()): string {
  if (agent.modelsError) return t('resume.modelsUnavailable', { name: agent.name }, locale)
  const q = quotaLabel(agent, now, locale)
  return q ? `${agent.name} · ${q.text}` : agent.name
}

/** 「模型名 · Agent 名」 — the Agent name is only appended when the model label does not already carry it. */
export function modelRowText(agent: Pick<ResumeAgentOption, 'name'>, model: Pick<ResumeModelOption, 'label'>): string {
  return model.label.toLowerCase().includes(agent.name.toLowerCase()) ? model.label : `${model.label} · ${agent.name}`
}

export function routeNote(
  options: ResumeOptionsResult,
  agentName: string,
  modelLabel?: string,
  locale: Locale = getLocale()
): string {
  if (options.route === 'handoff' && options.coordinator) {
    return t(
      'resume.routeHandoff',
      {
        coordinator: options.coordinator,
        target: modelLabel || agentName || t('resume.selectedModelFallback', undefined, locale)
      },
      locale
    )
  }
  const base = t(
    'resume.routeRelay',
    { agent: agentName || t('resume.selectedAgentFallback', undefined, locale) },
    locale
  )
  return options.fallbackReason
    ? t('resume.routeFallbackJoin', { reason: options.fallbackReason, base }, locale)
    : base
}

export function modelHasNativeOnlyModes(model: ResumeModelOption | undefined): boolean {
  return Boolean(model && (model.supportsFastMode || model.supportsUltracode))
}

export function confirmLabel(state: SwitcherState, locale: Locale = getLocale()): string {
  return state.phase === 'submitting'
    ? t('resume.confirmBusy', undefined, locale)
    : t('resume.confirm', undefined, locale)
}

// ───────────────────────────── effort slider ─────────────────────────────

/** Step index nearest to a pointer position (`ratio` 0..1 along the track). */
export function effortIndexFromRatio(ratio: number, count: number): number {
  if (count <= 1) return 0
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  return Math.round(clamped * (count - 1))
}

export function selectedEffortIndex(state: SwitcherState): number {
  const model = selectedModel(state)
  if (!model) return -1
  return model.efforts.findIndex((e) => e.value === state.draft.effort)
}

/** Moves the effort by `delta` steps (keyboard) or to an absolute index (`absolute: true`). */
export function stepEffort(state: SwitcherState, delta: number, absolute = false): SwitcherState {
  const model = selectedModel(state)
  if (!model || model.efforts.length === 0) return state
  const cur = Math.max(0, selectedEffortIndex(state))
  const next = Math.max(0, Math.min(model.efforts.length - 1, absolute ? delta : cur + delta))
  return chooseEffort(state, model.efforts[next].value)
}

// ───────────────────────────── agent icons ─────────────────────────────

function rays(count: number, inner: number, outer: number): string {
  const parts: string[] = []
  for (let i = 0; i < count; i += 1) {
    const a = (Math.PI * 2 * i) / count
    const f = (n: number) => n.toFixed(2)
    parts.push(`M${f(12 + Math.cos(a) * inner)} ${f(12 + Math.sin(a) * inner)}L${f(12 + Math.cos(a) * outer)} ${f(12 + Math.sin(a) * outer)}`)
  }
  return parts.join('')
}

const OPENAI_PETALS = [0, 60, 120, 180, 240, 300]
  .map((deg) => `<ellipse cx="12" cy="7.2" rx="3" ry="4.6" transform="rotate(${deg} 12 12)"/>`)
  .join('')

/** Compact brand-ish marks for the icon rail; unknown agents fall back to a monogram tile. */
export function agentIconHtml(agent: Pick<ResumeAgentOption, 'id' | 'name'>): string {
  switch (agent.id) {
    case 'claude':
      return `<svg class="rs-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${rays(12, 2.6, 10)}" fill="none" stroke="#d97757" stroke-width="2.1" stroke-linecap="round"/></svg>`
    case 'antigravity':
      return `<svg class="rs-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3.5 20.5h4.1l1.5-3.6h5.8l1.5 3.6h4.1Zm0 7.4 1.9 4.6h-3.8Z" fill="#5b8def" fill-rule="evenodd"/></svg>`
    case 'codex':
      return `<svg class="rs-ico" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.5">${OPENAI_PETALS}</g></svg>`
    case 'dsh':
      return `<svg class="rs-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.8 13.2c0-3.9 3.5-6.9 8-6.9 3 0 5.4 1.3 7 3.3 1.2-.2 2.4.1 3.1 1-.8.3-1.5.9-1.9 1.6-.9 3.6-4.4 6-8.6 6-4.5 0-7.6-2.1-7.6-5Z" fill="#4d6bfe"/><circle cx="8.2" cy="11.4" r="1" fill="#fff"/></svg>`
    default: {
      const letter = (agent.name || agent.id || '?').trim().charAt(0).toUpperCase()
      return `<span class="rs-mono" aria-hidden="true">${esc(letter)}</span>`
    }
  }
}

// ───────────────────────────── rendering ─────────────────────────────

export function renderSplitResume(
  card: Pick<ReviewCard, 'id' | 'resumeSwitch'>,
  flags: { busy: boolean; resuming: boolean; open: boolean; locale?: Locale }
): string {
  const locale = flags.locale ?? getLocale()
  const idAttr = esc(card.id)
  const disabled = flags.busy || flags.resuming ? 'disabled' : ''
  const main = `<button class="btn btn-solid-resume split-main" type="button" data-action="resume" data-id="${idAttr}" ${disabled}>${
    flags.resuming
      ? esc(t('resume.buttonBusy', undefined, locale))
      : `<svg class="resume-ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2.2 9.6 6 3 9.8Z" /></svg>${esc(t('resume.button', undefined, locale))}`
  }</button>`
  if (card.resumeSwitch !== 'relay' && card.resumeSwitch !== 'worker') {
    return main
  }
  const caretLbl = esc(t('resume.caretLabel', undefined, locale))
  return `<div class="split-btn${flags.open ? ' is-open' : ''}">${main}<button class="btn btn-solid-resume split-caret" type="button" data-action="rs-toggle" data-id="${idAttr}" aria-label="${caretLbl}" aria-expanded="${flags.open}" title="${caretLbl}" ${disabled}><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.6 5 6.6 8 3.6" /></svg></button></div>`
}

const CHECK_SVG = '<svg class="rs-check" viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.4 3 3 6-6.6" /></svg>'

function renderAgentRail(state: SwitcherState, now: number, locale: Locale): string {
  const options = state.options
  if (!options) return ''
  return options.agents
    .map((agent) => {
      const selected = state.draft.agent === agent.id
      const dim = !selectableAgent(agent)
      return `<button class="rs-agent${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}" type="button" data-action="rs-agent" data-id="${esc(state.cardId)}" data-agent="${esc(agent.id)}" aria-label="${esc(agent.name)}" aria-pressed="${selected}" ${dim ? 'aria-disabled="true"' : ''} title="${esc(agentTooltip(agent, now, locale))}">${agentIconHtml(agent)}</button>`
    })
    .join('')
}

function renderModelList(state: SwitcherState, locale: Locale): string {
  const agent = selectedAgent(state)
  if (!agent) return `<div class="rs-empty">${esc(t('resume.noAgents', undefined, locale))}</div>`
  if (agent.models.length === 0) return `<div class="rs-empty">${esc(t('resume.noModels', undefined, locale))}</div>`
  return agent.models
    .map((model) => {
      const selected = state.draft.model === model.id
      return `<button class="rs-row${selected ? ' is-selected' : ''}" type="button" data-action="rs-model" data-id="${esc(state.cardId)}" data-agent="${esc(agent.id)}" data-model="${esc(model.id)}" role="option" aria-selected="${selected}" title="${esc(model.id)}"><span class="rs-row-text">${esc(modelRowText(agent, model))}</span>${selected ? CHECK_SVG : ''}</button>`
    })
    .join('')
}

function renderSearchResults(state: SwitcherState, now: number, locale: Locale): string {
  const rows = searchModels(state.options, state.query)
  if (rows.length === 0) {
    return `<div class="rs-empty">${esc(t('resume.noSearchMatch', { query: state.query.trim() }, locale))}</div>`
  }
  return rows
    .map(({ agent, model }) => {
      const selected = state.draft.agent === agent.id && state.draft.model === model.id
      const dim = !selectableAgent(agent)
      return `<button class="rs-row${selected ? ' is-selected' : ''}${dim ? ' is-dim' : ''}" type="button" data-action="rs-model" data-id="${esc(state.cardId)}" data-agent="${esc(agent.id)}" data-model="${esc(model.id)}" role="option" aria-selected="${selected}" ${dim ? 'aria-disabled="true"' : ''} title="${esc(agentTooltip(agent, now, locale))}"><span class="rs-row-ico">${agentIconHtml(agent)}</span><span class="rs-row-text">${esc(modelRowText(agent, model))}</span>${selected ? CHECK_SVG : ''}</button>`
    })
    .join('')
}

/** The list area only — re-rendered on its own so the search input keeps focus while typing. */
export function renderSwitcherLists(state: SwitcherState, now: number, locale: Locale = getLocale()): string {
  if (state.phase === 'loading') return `<div class="rs-empty">${esc(t('resume.loading', undefined, locale))}</div>`
  if (!state.options?.ok) {
    return `<div class="rs-empty">${esc(state.options?.message || state.error || t('resume.readFailed', undefined, locale))}</div>`
  }
  if (state.query.trim()) return `<div class="rs-results" role="listbox">${renderSearchResults(state, now, locale)}</div>`
  return `<div class="rs-cols"><div class="rs-agents" role="toolbar" aria-label="${esc(t('resume.agentRailAria', undefined, locale))}">${renderAgentRail(state, now, locale)}</div><div class="rs-models" role="listbox" aria-label="${esc(t('resume.modelListAria', undefined, locale))}">${renderModelList(state, locale)}</div></div>`
}

export function effortLabel(state: SwitcherState, locale: Locale = getLocale()): string {
  const model = selectedModel(state)
  if (!model) return ''
  const def = t('common.default', undefined, locale)
  if (model.efforts.length === 0) return def
  return model.efforts.find((e) => e.value === state.draft.effort)?.label ?? def
}

/** Bottom bar: effort name + native-style dot slider (only the model's real efforts). */
export function renderEffortBar(state: SwitcherState, locale: Locale = getLocale()): string {
  const model = selectedModel(state)
  if (!model) return ''
  const n = model.efforts.length
  const idx = Math.max(0, selectedEffortIndex(state))
  const label = `<span class="rs-effort-label" data-rs-effort-label>${esc(effortLabel(state, locale))}</span>`
  if (n === 0) {
    return `<div class="rs-bar">${label}<span class="rs-effort-none">${esc(t('resume.noEfforts', undefined, locale))}</span></div>`
  }
  const nm1 = Math.max(1, n - 1)
  const pips = model.efforts.map((e, k) => `<i class="rs-pip${k <= idx ? ' is-on' : ''}" style="--k:${k}" title="${esc(e.label)}"></i>`).join('')
  return `<div class="rs-bar">${label}<div class="rs-slider" data-rs-slider="${esc(state.cardId)}" role="slider" tabindex="0" aria-label="${esc(t('resume.effortAria', undefined, locale))}" aria-valuemin="0" aria-valuemax="${n - 1}" aria-valuenow="${idx}" aria-valuetext="${esc(model.efforts[idx].label)}" style="--rs-i:${idx};--rs-nm1:${nm1}"><span class="rs-track"><span class="rs-fill"></span></span>${pips}<span class="rs-thumb"></span></div></div>`
}

export function renderSwitcher(state: SwitcherState, now: number, locale: Locale = getLocale()): string {
  const id = esc(state.cardId)
  const options = state.options
  const agent = selectedAgent(state)
  const model = selectedModel(state)
  const showBody = state.phase !== 'loading' && options?.ok
  const current = options?.agents.find((a) => a.isCurrent)
  const exhaustedCurrent =
    current && current.quota.exhausted && agent && agent.id !== current.id ? quotaLabel(current, now, locale) : null
  const submitting = state.phase === 'submitting'
  const note = showBody && options ? routeNote(options, agent?.name || '', model?.label, locale) : ''
  return `<div class="rs-panel" data-rs-card="${id}">
    <label class="rs-search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.4" /><path d="m10.4 10.4 3.4 3.4" /></svg><input type="text" data-rs-search="${id}" value="${esc(state.query)}" placeholder="${esc(t('resume.searchPlaceholder', undefined, locale))}" aria-label="${esc(t('resume.searchAria', undefined, locale))}" autocomplete="off" spellcheck="false" ${showBody ? '' : 'disabled'} /></label>
    <div class="rs-lists" data-rs-lists="${id}">${renderSwitcherLists(state, now, locale)}</div>
    ${showBody ? renderEffortBar(state, locale) : ''}
    ${showBody && modelHasNativeOnlyModes(model) ? `<div class="rs-hint">${esc(nativePickerHint(locale))}</div>` : ''}
    ${exhaustedCurrent && current ? `<div class="rs-warn">${esc(current.name)} ${esc(exhaustedCurrent.text)}</div>` : ''}
    ${state.error ? `<div class="rs-error" role="alert">${esc(state.error)}</div>` : ''}
    <div class="rs-foot"><span class="rs-note">${esc(note)}</span><span class="rs-btns"><button class="rs-btn" type="button" data-action="rs-cancel" data-id="${id}" ${submitting ? 'disabled' : ''}>${esc(t('common.cancel', undefined, locale))}</button><button class="rs-btn is-primary" type="button" data-action="rs-confirm" data-id="${id}" ${canConfirm(state) ? '' : 'disabled'}>${esc(confirmLabel(state, locale))}</button></span></div>
  </div>`
}

/** Success strip kept in the card's own spot for a few seconds after the switch. */
export function renderSwitchSuccessStrip(card: Pick<ReviewCard, 'id'>, success: Pick<SwitchSuccess, 'message'>): string {
  return `<div class="rs-done" role="status" data-rs-result="${esc(card.id)}"><span class="rs-done-ico">✓</span><span>${esc(success.message)}</span></div>`
}

/** Bot main chats have no plugin-callable switch: point at Orca's own picker (quota stops only). */
export function renderNativeSwitchHint(
  card: Pick<ReviewCard, 'resumeSwitch' | 'interruption'>,
  locale: Locale = getLocale()
): string {
  if (card.resumeSwitch !== 'native' || card.interruption?.kind !== 'quota') return ''
  return `<div class="rs-native-hint">${esc(t('resume.nativeSwitchHint', undefined, locale))}</div>`
}

/** Persisted handoff line shown on the card after the switch (e.g. in Done). */
export function renderHandoffLine(card: Pick<ReviewCard, 'handoff'>, locale: Locale = getLocale()): string {
  const h = card.handoff
  if (!h) return ''
  const target = [h.toAgentLabel, h.modelLabel, h.effort].filter(Boolean).join(' · ')
  const text =
    h.route === 'handoff' && h.coordinator
      ? t('resume.handoffLine', { coordinator: h.coordinator, target }, locale)
      : t('resume.relayLine', { target }, locale)
  return `<div class="rs-handoff-line" title="${esc(text)}">↪ ${esc(text)}</div>`
}

// ───────────────────────────── ghost cards ─────────────────────────────

/** Keeps just-switched cards visible in place (they already moved to 已完成 in the snapshot). */
export function mergeGhostCards(
  cards: readonly ReviewCard[],
  ghosts: ReadonlyMap<string, SwitchSuccess>
): ReviewCard[] {
  if (ghosts.size === 0) return [...cards]
  const out = [...cards]
  const present = new Set(out.map((c) => c.id))
  const pending = [...ghosts.values()].filter((g) => !present.has(g.card.id)).sort((a, b) => a.index - b.index)
  for (const g of pending) {
    out.splice(Math.min(g.index, out.length), 0, g.card)
  }
  return out
}

export function pruneExpiredSuccess(
  map: Map<string, SwitchSuccess>,
  now: number,
  ttlMs = SUCCESS_STRIP_TTL_MS
): string[] {
  const dropped: string[] = []
  for (const [id, s] of map) {
    if (now - s.at >= ttlMs) {
      map.delete(id)
      dropped.push(id)
    }
  }
  return dropped
}
