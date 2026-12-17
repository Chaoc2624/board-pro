// Pure state machine and HTML renderer for Needs-you dead-session reroute / relay UI.
// Keeps panel.ts as a thin event-delegation shell and enforces that reroute_required never falls back to `origin`.
import type {
  NeedsYouLiveChatCandidate,
  NeedsYouReplyDelivery,
  NeedsYouReplyRoute
} from '../protocol'
import { formatCardSubmitLabel, type CardQuestionsEvaluation } from './questionAnswerState'
import {
  catalogDraftToPayload,
  pickDefaultDraftFromCatalog,
  renderCompactModelPicker,
  resolveCatalogSelection,
  resolveLocaleHint,
  resolveTranslator,
  selectCatalogAgent,
  selectCatalogEffort,
  selectCatalogModel,
  type ModelCatalogSource,
  type SwitcherDraft,
  type TranslateOrLocale,
  type TranslatorFn
} from './resumeSwitcher'
import { agentLabel, esc } from './shared'

export type NeedsYouRouteMode = 'chat' | 'relay'

export interface NeedsYouRouteDraft {
  mode: NeedsYouRouteMode
  liveChatId: string | null
  agent: string
  model: string | null
  effort: string | null
  optionsLoading: boolean
  optionsError: string | null
  options?: ModelCatalogSource | null
}

export type NeedsYouDeliveryResolution =
  | { ok: true; delivery: NeedsYouReplyDelivery }
  | { ok: false; reason: string }

export interface RenderNeedsYouRouteOptions {
  busy?: boolean
  now?: number
}

// ───────────────────────────── state transitions ─────────────────────────────

function emptyRelayFields(): Pick<
  NeedsYouRouteDraft,
  'agent' | 'model' | 'effort' | 'optionsLoading' | 'optionsError' | 'options'
> {
  return {
    agent: '',
    model: null,
    effort: null,
    optionsLoading: false,
    optionsError: null,
    options: undefined
  }
}

export function defaultNeedsYouRouteDraft(route: NeedsYouReplyRoute): NeedsYouRouteDraft {
  if (route.kind === 'reroute_required') {
    if (route.liveCandidates.length > 0) {
      return {
        mode: 'chat',
        liveChatId: route.liveCandidates[0].sessionId,
        ...emptyRelayFields()
      }
    }
    return {
      mode: 'relay',
      liveChatId: null,
      ...emptyRelayFields()
    }
  }
  return {
    mode: 'chat',
    liveChatId: route.chatId ?? null,
    ...emptyRelayFields()
  }
}

/** Keeps user selections across snapshot refreshes while repairing stale liveChatIds or vanished candidates. */
export function syncNeedsYouRouteDraft(
  route: NeedsYouReplyRoute | undefined,
  prev: NeedsYouRouteDraft | undefined
): NeedsYouRouteDraft {
  if (!route) {
    return prev ?? { mode: 'chat', liveChatId: null, ...emptyRelayFields() }
  }
  if (!prev) return defaultNeedsYouRouteDraft(route)
  if (route.kind !== 'reroute_required') {
    return { ...prev, liveChatId: route.chatId ?? prev.liveChatId }
  }
  const hasCandidates = route.liveCandidates.length > 0
  if (!hasCandidates) {
    return { ...prev, mode: 'relay', liveChatId: null }
  }
  const keepChat = prev.liveChatId && route.liveCandidates.some((c) => c.sessionId === prev.liveChatId)
  return {
    ...prev,
    liveChatId: keepChat ? prev.liveChatId : route.liveCandidates[0].sessionId
  }
}

export function setNeedsYouRouteMode(
  draft: NeedsYouRouteDraft,
  route: NeedsYouReplyRoute,
  mode: NeedsYouRouteMode
): NeedsYouRouteDraft {
  if (route.kind !== 'reroute_required') return draft
  if (mode === 'chat') {
    if (route.liveCandidates.length === 0) {
      return { ...draft, mode: 'relay', liveChatId: null }
    }
    const validChat =
      draft.liveChatId && route.liveCandidates.some((c) => c.sessionId === draft.liveChatId)
        ? draft.liveChatId
        : route.liveCandidates[0].sessionId
    return { ...draft, mode: 'chat', liveChatId: validChat }
  }
  return { ...draft, mode: 'relay' }
}

export function selectNeedsYouLiveChat(
  draft: NeedsYouRouteDraft,
  route: NeedsYouReplyRoute,
  chatId: string
): NeedsYouRouteDraft {
  if (route.kind !== 'reroute_required') return draft
  if (!route.liveCandidates.some((c) => c.sessionId === chatId)) return draft
  return { ...draft, mode: 'chat', liveChatId: chatId }
}

export function beginNeedsYouRelayOptionsLoad(draft: NeedsYouRouteDraft): NeedsYouRouteDraft {
  return { ...draft, optionsLoading: true, optionsError: null }
}

export function applyNeedsYouRelayOptions(
  draft: NeedsYouRouteDraft,
  options: ModelCatalogSource,
  tOrLocale?: TranslateOrLocale
): NeedsYouRouteDraft {
  const tr = resolveTranslator(tOrLocale)
  if (!options.ok) {
    return {
      ...draft,
      optionsLoading: false,
      optionsError: options.message || tr('resume.loadFailed'),
      options
    }
  }
  const currentDraft: SwitcherDraft = { agent: draft.agent, model: draft.model, effort: draft.effort }
  const nextDraft = resolveCatalogSelection(options, currentDraft).valid
    ? currentDraft
    : pickDefaultDraftFromCatalog(options)
  return {
    ...draft,
    optionsLoading: false,
    optionsError: null,
    options,
    agent: nextDraft.agent,
    model: nextDraft.model,
    effort: nextDraft.effort
  }
}

export function failNeedsYouRelayOptions(draft: NeedsYouRouteDraft, message: string): NeedsYouRouteDraft {
  return { ...draft, optionsLoading: false, optionsError: message }
}

export function chooseNeedsYouRelayAgent(draft: NeedsYouRouteDraft, agentId: string): NeedsYouRouteDraft {
  const next = selectCatalogAgent(draft.options, { agent: draft.agent, model: draft.model, effort: draft.effort }, agentId)
  return { ...draft, agent: next.agent, model: next.model, effort: next.effort, optionsError: null }
}

export function chooseNeedsYouRelayModel(draft: NeedsYouRouteDraft, modelId: string): NeedsYouRouteDraft {
  const next = selectCatalogModel(draft.options, { agent: draft.agent, model: draft.model, effort: draft.effort }, modelId)
  return { ...draft, agent: next.agent, model: next.model, effort: next.effort, optionsError: null }
}

export function chooseNeedsYouRelayEffort(draft: NeedsYouRouteDraft, effort: string): NeedsYouRouteDraft {
  const next = selectCatalogEffort(draft.options, { agent: draft.agent, model: draft.model, effort: draft.effort }, effort)
  return { ...draft, effort: next.effort, optionsError: null }
}

// ───────────────────────────── delivery resolution ─────────────────────────────

/**
 * Resolves the concrete delivery payload for `item.answer`.
 * When `route.kind === 'reroute_required'`, this NEVER returns `{ mode: 'origin' }`.
 */
export function resolveNeedsYouDelivery(
  route: NeedsYouReplyRoute | undefined,
  draft: NeedsYouRouteDraft | undefined,
  tOrLocale?: TranslateOrLocale
): NeedsYouDeliveryResolution {
  if (!route || route.kind === 'direct') {
    return { ok: true, delivery: { mode: 'origin' } }
  }
  const tr = resolveTranslator(tOrLocale)
  const effective = syncNeedsYouRouteDraft(route, draft)

  if (effective.mode === 'chat') {
    const validChat =
      effective.liveChatId && route.liveCandidates.some((c) => c.sessionId === effective.liveChatId)
        ? effective.liveChatId
        : null
    if (!validChat) {
      return { ok: false, reason: tr('card.needsYouRoute.selectLiveChatFirst') }
    }
    return { ok: true, delivery: { mode: 'chat', chatId: validChat } }
  }

  if (effective.options) {
    const payload = catalogDraftToPayload(effective.options, {
      agent: effective.agent,
      model: effective.model,
      effort: effective.effort
    })
    if (!payload) {
      return { ok: false, reason: tr('card.needsYouRoute.selectRelayModelFirst') }
    }
    return { ok: true, delivery: { mode: 'relay', ...payload } }
  }

  const agent = effective.agent.trim()
  const model = effective.model?.trim() || ''
  if (!agent || !model) {
    return { ok: false, reason: tr('card.needsYouRoute.selectRelayModelFirst') }
  }
  const effort = effective.effort?.trim() || ''
  return {
    ok: true,
    delivery: {
      mode: 'relay',
      agent,
      model,
      ...(effort ? { effort } : {})
    }
  }
}

// ───────────────────────────── rendering ─────────────────────────────

function warningText(
  route: Extract<NeedsYouReplyRoute, { kind: 'reroute_required' }>,
  tr: TranslatorFn,
  tOrLocale?: TranslateOrLocale
): string {
  const agent = agentLabel(route.originAgent || '', resolveLocaleHint(tOrLocale))
  switch (route.reason) {
    case 'origin_quota':
      return tr('card.needsYouRoute.warnOriginQuota', { agent })
    case 'origin_failed':
      return tr('card.needsYouRoute.warnOriginFailed')
    case 'origin_agent_exhausted':
      return tr('card.needsYouRoute.warnOriginAgentExhausted', { agent })
    case 'origin_missing_bot_exhausted':
      return tr('card.needsYouRoute.warnBotExhausted', { agent })
  }
}

function formatLiveCandidateOption(
  candidate: NeedsYouLiveChatCandidate,
  tr: TranslatorFn,
  tOrLocale?: TranslateOrLocale
): string {
  const base = tr('card.needsYouRoute.modeChatOption', {
    title: candidate.title || tr('common.untitledChat'),
    agent: agentLabel(candidate.agent, resolveLocaleHint(tOrLocale))
  })
  const tags: string[] = []
  if (candidate.isHomeChat) tags.push(tr('card.needsYouRoute.modeChatHomeTag'))
  if (candidate.rawState === 'working') tags.push(tr('card.badge.running'))
  return tags.length > 0 ? `${base} · ${tags.join(' · ')}` : base
}

export function formatNeedsYouSubmitLabel(
  evaluation: Pick<CardQuestionsEvaluation, 'answeredCount' | 'optionQuestionCount'>,
  totalQuestions: number,
  route: NeedsYouReplyRoute | undefined,
  draft: NeedsYouRouteDraft | undefined,
  busy: boolean,
  tOrLocale?: TranslateOrLocale
): string {
  const tr = resolveTranslator(tOrLocale)
  if (busy || !route || route.kind !== 'reroute_required') {
    return formatCardSubmitLabel(evaluation, totalQuestions, busy, resolveLocaleHint(tOrLocale))
  }
  const effective = syncNeedsYouRouteDraft(route, draft)
  if (effective.mode === 'chat') {
    return totalQuestions <= 1
      ? tr('card.needsYouRoute.submitChatSingle')
      : tr('card.needsYouRoute.submitChatMulti', {
          answered: evaluation.answeredCount,
          total: evaluation.optionQuestionCount
        })
  }
  return totalQuestions <= 1
    ? tr('card.needsYouRoute.submitRelaySingle')
    : tr('card.needsYouRoute.submitRelayMulti', {
        answered: evaluation.answeredCount,
        total: evaluation.optionQuestionCount
      })
}

export function formatNeedsYouDecisionSubmitLabel(
  route: NeedsYouReplyRoute | undefined,
  draft: NeedsYouRouteDraft | undefined,
  tOrLocale?: TranslateOrLocale
): string {
  const tr = resolveTranslator(tOrLocale)
  if (!route || route.kind !== 'reroute_required') return tr('card.decisionSubmit')
  const effective = syncNeedsYouRouteDraft(route, draft)
  return effective.mode === 'chat'
    ? tr('card.needsYouRoute.decisionSubmitChat')
    : tr('card.needsYouRoute.decisionSubmitRelay')
}

export function renderNeedsYouRouteSection(
  cardId: string,
  route: NeedsYouReplyRoute | undefined,
  draft: NeedsYouRouteDraft | undefined,
  tOrLocale?: TranslateOrLocale,
  opts: RenderNeedsYouRouteOptions = {}
): string {
  if (!route || route.kind !== 'reroute_required') return ''

  const tr = resolveTranslator(tOrLocale)
  const effective = syncNeedsYouRouteDraft(route, draft)
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy ? ' disabled' : ''
  const hasLive = route.liveCandidates.length > 0

  const warnHtml = `<div class="ny-route-warn" role="status"><svg class="ny-route-warn-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8Z" /><path d="M8 6.2v3.2M8 11.4h.01" /></svg><span class="ny-route-warn-text">${esc(warningText(route, tr, tOrLocale))}</span></div>`

  const modeSwitchHtml = hasLive
    ? `<div class="ny-route-modes" role="radiogroup">
        <button class="ny-route-mode-btn${effective.mode === 'chat' ? ' is-selected' : ''}" type="button" role="radio" aria-checked="${effective.mode === 'chat'}" data-action="ny-route-mode" data-card-id="${idAttr}" data-id="${idAttr}" data-mode="chat"${disabledAttr}>${esc(tr('card.needsYouRoute.modeChat'))}</button>
        <button class="ny-route-mode-btn${effective.mode === 'relay' ? ' is-selected' : ''}" type="button" role="radio" aria-checked="${effective.mode === 'relay'}" data-action="ny-route-mode" data-card-id="${idAttr}" data-id="${idAttr}" data-mode="relay"${disabledAttr}>${esc(tr('card.needsYouRoute.modeRelay'))}</button>
      </div>`
    : `<div class="ny-route-nolive">${esc(tr('card.needsYouRoute.noLiveChat'))}</div>`

  const bodyHtml =
    hasLive && effective.mode === 'chat'
      ? `<div class="ny-route-chat-wrap"><select class="select-input ny-route-select" data-action="ny-route-chat" data-card-id="${idAttr}" data-id="${idAttr}" aria-label="${esc(tr('card.needsYouRoute.modeChatAria'))}"${disabledAttr}>${route.liveCandidates
          .map((c) => {
            const selected = c.sessionId === effective.liveChatId
            return `<option value="${esc(c.sessionId)}"${selected ? ' selected' : ''}>${esc(formatLiveCandidateOption(c, tr, tOrLocale))}</option>`
          })
          .join('')}</select></div>`
      : `<div class="ny-route-relay-wrap">${renderCompactModelPicker({
          agentAction: 'ny-relay-agent',
          modelAction: 'ny-relay-model',
          effortAction: 'ny-relay-effort',
          cardId,
          loading: effective.optionsLoading,
          error: effective.optionsError,
          catalog: effective.options,
          draft: { agent: effective.agent, model: effective.model, effort: effective.effort },
          disabled: opts.busy,
          now: opts.now,
          tOrLocale: tr
        })}</div>`

  const botExhaustedHtml = route.botDefaultAgentExhausted
    ? `<div class="ny-route-bot-hint">${esc(
        route.originAgent
          ? tr('card.needsYouRoute.botDefaultExhaustedHint', {
              agent: agentLabel(route.originAgent, resolveLocaleHint(tOrLocale))
            })
          : tr('card.needsYouRoute.botDefaultExhaustedGeneric')
      )}</div>`
    : ''

  return `<div class="ny-route" data-ny-route="${idAttr}">${warnHtml}${modeSwitchHtml}${bodyHtml}${botExhaustedHtml}</div>`
}
