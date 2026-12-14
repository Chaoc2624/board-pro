// Pure state machine, option normalization, validation, and refresh focus-preservation helpers
// for structured Needs-you / interactive question answering with inline "其他" custom text support.
import type { NeedsYouQuestion, NeedsYouQuestionOption, QuestionAnswerEntry } from '../protocol'
import { getLocale, t, type Locale } from '../i18n/index'

export const OTHER_OPTION_LABEL = t('question.otherLabel', undefined, 'en')

export function getOtherOptionLabel(locale: Locale = getLocale()): string {
  return t('question.otherLabel', undefined, locale)
}

export function getOtherInputPlaceholder(locale: Locale = getLocale()): string {
  return t('question.otherPlaceholder', undefined, locale)
}

const OTHER_OPTION_RE =
  /^(?:其他|其它|other)(?:[.。…:：\s]*|(?:\s*[（(]\s*(?:自定义|custom|请说明|specify|自由输入)[^）)]*[）)]))?$/i

export function isOtherOptionLabel(label: string | null | undefined): boolean {
  const clean = (label || '').trim()
  if (!clean) return false
  return OTHER_OPTION_RE.test(clean)
}

export interface NormalizedQuestionView {
  presetOptions: NeedsYouQuestionOption[]
  recommendedPresetIndex: number | null
  recommendedIsOther: boolean
  otherDetail?: string
  multi: boolean
  hasOptions: boolean
}

/**
 * Normalizes a question's options so that any pre-existing "其他 / 其他... / Other" option is merged
 * into the single canonical trailing "其他" custom-input option without duplicates.
 */
export function normalizeQuestionOptions(question: NeedsYouQuestion): NormalizedQuestionView {
  const rawOptions = Array.isArray(question.options) ? question.options : []
  const presetOptions: NeedsYouQuestionOption[] = []
  let recommendedPresetIndex: number | null = null
  let recommendedIsOther = false
  let otherDetail: string | undefined

  const rawRec =
    typeof question.recommended === 'number' &&
    Number.isInteger(question.recommended) &&
    question.recommended >= 0 &&
    question.recommended < rawOptions.length
      ? question.recommended
      : null

  for (let i = 0; i < rawOptions.length; i += 1) {
    const opt = rawOptions[i]
    if (!opt || !opt.label || !opt.label.trim()) continue
    if (isOtherOptionLabel(opt.label)) {
      if (!otherDetail && opt.detail?.trim()) {
        otherDetail = opt.detail.trim()
      }
      if (rawRec === i) {
        recommendedIsOther = true
      }
      continue
    }
    const mappedIdx = presetOptions.length
    presetOptions.push(opt)
    if (rawRec === i) {
      recommendedPresetIndex = mappedIdx
    }
  }

  return {
    presetOptions,
    recommendedPresetIndex,
    recommendedIsOther,
    ...(otherDetail ? { otherDetail } : {}),
    multi: Boolean(question.multi),
    hasOptions: rawOptions.length > 0
  }
}

export function buildQuestionStateKey(question: NeedsYouQuestion, qIdx: number): string {
  return `${qIdx}:${(question.prompt || '').trim()}`
}

export function buildQuestionSignature(
  questions: readonly NeedsYouQuestion[] | undefined,
  version?: number
): string {
  if (!questions || questions.length === 0) return `v:${version ?? 0}|empty`
  const parts = questions.map((q) => {
    const opts = (q.options || []).map((o) => `${o.label}\u001f${o.detail || ''}`).join('\u001e')
    return `${q.prompt}\u001d${q.multi ? 'M' : 'S'}\u001d${q.recommended ?? ''}\u001d${opts}`
  })
  return `v:${version ?? 0}|${parts.join('\u001c')}`
}

export interface QuestionSelectionState {
  selectedIndices: number[]
  otherSelected: boolean
  otherText: string
  touched: boolean
}

export type CardQuestionDrafts = Map<string, QuestionSelectionState>
export type QuestionDraftStore = Map<string, CardQuestionDrafts>

function getOrCreateCardDrafts(store: QuestionDraftStore, cardId: string): CardQuestionDrafts {
  let map = store.get(cardId)
  if (!map) {
    map = new Map<string, QuestionSelectionState>()
    store.set(cardId, map)
  }
  return map
}

function sanitizeIndices(indices: readonly number[], maxLen: number, multi: boolean): number[] {
  const unique: number[] = []
  const seen = new Set<number>()
  for (const idx of indices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= maxLen || seen.has(idx)) continue
    seen.add(idx)
    unique.push(idx)
    if (!multi) break
  }
  return unique.sort((a, b) => a - b)
}

export function resolveQuestionSelection(
  store: ReadonlyMap<string, ReadonlyMap<string, QuestionSelectionState>>,
  cardId: string,
  question: NeedsYouQuestion,
  qIdx: number
): QuestionSelectionState {
  const norm = normalizeQuestionOptions(question)
  const qKey = buildQuestionStateKey(question, qIdx)
  const saved = store.get(cardId)?.get(qKey)

  if (saved && saved.touched) {
    const selectedIndices = sanitizeIndices(saved.selectedIndices, norm.presetOptions.length, norm.multi)
    const otherSelected = norm.multi ? Boolean(saved.otherSelected) : Boolean(saved.otherSelected && selectedIndices.length === 0)
    return {
      selectedIndices,
      otherSelected,
      otherText: saved.otherText ?? '',
      touched: true
    }
  }

  const preservedDraft = saved?.otherText ?? ''
  if (norm.recommendedPresetIndex !== null) {
    return {
      selectedIndices: [norm.recommendedPresetIndex],
      otherSelected: false,
      otherText: preservedDraft,
      touched: false
    }
  }
  if (norm.recommendedIsOther) {
    return {
      selectedIndices: [],
      otherSelected: true,
      otherText: preservedDraft,
      touched: false
    }
  }
  return {
    selectedIndices: [],
    otherSelected: false,
    otherText: preservedDraft,
    touched: false
  }
}

export function selectPresetOption(
  store: QuestionDraftStore,
  cardId: string,
  question: NeedsYouQuestion,
  qIdx: number,
  optionIndex: number
): QuestionSelectionState {
  const norm = normalizeQuestionOptions(question)
  const prev = resolveQuestionSelection(store, cardId, question, qIdx)
  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= norm.presetOptions.length) {
    return prev
  }

  let next: QuestionSelectionState
  if (norm.multi) {
    const exists = prev.selectedIndices.includes(optionIndex)
    const selectedIndices = exists
      ? prev.selectedIndices.filter((i) => i !== optionIndex)
      : [...prev.selectedIndices, optionIndex].sort((a, b) => a - b)
    next = {
      selectedIndices,
      otherSelected: prev.otherSelected,
      otherText: prev.otherText,
      touched: true
    }
  } else {
    // Switching back to a preset option preserves `otherText` draft so returning to "其他" keeps it intact.
    next = {
      selectedIndices: [optionIndex],
      otherSelected: false,
      otherText: prev.otherText,
      touched: true
    }
  }

  getOrCreateCardDrafts(store, cardId).set(buildQuestionStateKey(question, qIdx), next)
  return next
}

export function toggleOtherOption(
  store: QuestionDraftStore,
  cardId: string,
  question: NeedsYouQuestion,
  qIdx: number
): QuestionSelectionState {
  const norm = normalizeQuestionOptions(question)
  const prev = resolveQuestionSelection(store, cardId, question, qIdx)

  const next: QuestionSelectionState = norm.multi
    ? {
        selectedIndices: [...prev.selectedIndices],
        otherSelected: !prev.otherSelected,
        otherText: prev.otherText,
        touched: true
      }
    : {
        selectedIndices: [],
        otherSelected: true,
        otherText: prev.otherText,
        touched: true
      }

  getOrCreateCardDrafts(store, cardId).set(buildQuestionStateKey(question, qIdx), next)
  return next
}

export function updateOtherText(
  store: QuestionDraftStore,
  cardId: string,
  question: NeedsYouQuestion,
  qIdx: number,
  text: string
): QuestionSelectionState {
  const norm = normalizeQuestionOptions(question)
  const prev = resolveQuestionSelection(store, cardId, question, qIdx)
  const next: QuestionSelectionState = {
    selectedIndices: norm.multi ? [...prev.selectedIndices] : [],
    otherSelected: true,
    otherText: text,
    touched: true
  }
  getOrCreateCardDrafts(store, cardId).set(buildQuestionStateKey(question, qIdx), next)
  return next
}

export const OTHER_DRAFT_SUMMARY_MAX = 24
export const OTHER_INPUT_PLACEHOLDER = t('question.otherPlaceholder', undefined, 'en')

/** Collapses whitespace/newlines and truncates a draft so it fits a single option row. */
export function summarizeOtherDraft(text: string | null | undefined, max = OTHER_DRAFT_SUMMARY_MAX): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  const chars = Array.from(flat)
  if (chars.length <= max) return flat
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`
}

export interface OtherRowView {
  /** `editing`: the row itself is a textarea; `collapsed`: the row is a plain selectable option button. */
  mode: 'editing' | 'collapsed'
  /** Collapsed-row label: `其他` or `其他：<draft summary>`. */
  label: string
  /** Raw draft text (only meaningful for the editing textarea). */
  value: string
  hasDraft: boolean
}

/**
 * View-model for the in-place "其他" row. Selecting it turns the row itself into an input; deselecting keeps
 * any typed draft visible as `其他：<摘要>` and restores plain `其他` when nothing was typed.
 */
export function buildOtherRowView(
  state: Pick<QuestionSelectionState, 'otherSelected' | 'otherText'>,
  locale: Locale = getLocale()
): OtherRowView {
  const summary = summarizeOtherDraft(state.otherText)
  const hasDraft = summary.length > 0
  return {
    mode: state.otherSelected ? 'editing' : 'collapsed',
    label: hasDraft
      ? t('question.otherWithSummary', { summary }, locale)
      : t('question.otherLabel', undefined, locale),
    value: state.otherText,
    hasDraft
  }
}

export interface QuestionEvaluation {
  qIdx: number
  questionKey: string
  normalized: NormalizedQuestionView
  state: QuestionSelectionState
  hasPresetSelection: boolean
  hasValidOther: boolean
  isEmptyOther: boolean
  isAnswered: boolean
}

export interface CardQuestionsEvaluation {
  items: QuestionEvaluation[]
  optionQuestionCount: number
  answeredCount: number
  emptyOtherCount: number
  canSubmit: boolean
  blockReason: 'empty_other' | 'none_selected' | null
}

export function evaluateCardQuestions(
  store: ReadonlyMap<string, ReadonlyMap<string, QuestionSelectionState>>,
  cardId: string,
  questions: readonly NeedsYouQuestion[]
): CardQuestionsEvaluation {
  const items: QuestionEvaluation[] = []
  let optionQuestionCount = 0
  let answeredCount = 0
  let emptyOtherCount = 0

  for (let qIdx = 0; qIdx < questions.length; qIdx += 1) {
    const q = questions[qIdx]
    const normalized = normalizeQuestionOptions(q)
    const state = resolveQuestionSelection(store, cardId, q, qIdx)
    const hasPresetSelection = state.selectedIndices.length > 0
    const trimmedOther = state.otherText.trim()
    const hasValidOther = state.otherSelected && trimmedOther.length > 0
    const isEmptyOther = state.otherSelected && trimmedOther.length === 0
    const isAnswered = !isEmptyOther && (hasPresetSelection || hasValidOther)

    if (normalized.hasOptions) {
      optionQuestionCount += 1
      if (isEmptyOther) emptyOtherCount += 1
      if (isAnswered) answeredCount += 1
    }

    items.push({
      qIdx,
      questionKey: buildQuestionStateKey(q, qIdx),
      normalized,
      state,
      hasPresetSelection,
      hasValidOther,
      isEmptyOther,
      isAnswered
    })
  }

  const blockReason: 'empty_other' | 'none_selected' | null =
    emptyOtherCount > 0 ? 'empty_other' : answeredCount === 0 ? 'none_selected' : null

  return {
    items,
    optionQuestionCount,
    answeredCount,
    emptyOtherCount,
    canSubmit: blockReason === null && optionQuestionCount > 0,
    blockReason
  }
}

/**
 * Primary submit button label. An empty "其他" never rewrites the label into an error sentence: the button simply
 * stays "确认拍板" (grayed by the caller); the light hint is only shown when the user really tries to submit.
 */
export function formatCardSubmitLabel(
  evaluation: Pick<CardQuestionsEvaluation, 'answeredCount' | 'optionQuestionCount'>,
  totalQuestions: number,
  busy: boolean,
  locale: Locale = getLocale()
): string {
  if (busy) return t('question.submitBusy', undefined, locale)
  if (totalQuestions <= 1) return t('question.submitSingle', undefined, locale)
  return t(
    'question.submitMulti',
    { answered: evaluation.answeredCount, total: evaluation.optionQuestionCount },
    locale
  )
}

function formatEntryContent(entry: QuestionAnswerEntry, locale: Locale = getLocale()): string {
  const presetLabels = entry.selectedLabels.map((s) => s.trim()).filter(Boolean)
  const customText = entry.otherSelected ? (entry.otherText || '').trim() : ''
  const sep = locale === 'zh' ? '；' : '; '

  if (presetLabels.length > 0 && customText) {
    return [...presetLabels, t('question.otherWithSummary', { summary: customText }, locale)].join(sep)
  }
  if (customText) {
    return customText
  }
  return presetLabels.join(sep)
}

/**
 * Serializes structured question answers into the canonical text format consumed by Orca Bot Needs-you handoff.
 */
export function serializeQuestionAnswerEntries(
  entries: readonly QuestionAnswerEntry[],
  totalQuestions: number,
  locale: Locale = getLocale()
): string {
  const formatted: { questionIndex: number; text: string }[] = []
  for (const entry of entries) {
    const text = formatEntryContent(entry, locale)
    if (!text) continue
    formatted.push({ questionIndex: entry.questionIndex, text })
  }
  if (formatted.length === 0) return ''
  if (totalQuestions <= 1) {
    return formatted[0].text
  }
  return formatted
    .map((item) => {
      const multilineAligned = item.text.replace(/\r\n?/g, '\n').replace(/\n/g, '\n   ')
      return `${item.questionIndex + 1}. ${multilineAligned}`
    })
    .join('\n')
}

export type CardQuestionAnswerPayloadResult =
  | { ok: true; answer: string; answers: QuestionAnswerEntry[] }
  | { ok: false; reason: 'empty_other' | 'none_selected'; message: string }

export function buildCardQuestionAnswerPayload(
  store: ReadonlyMap<string, ReadonlyMap<string, QuestionSelectionState>>,
  cardId: string,
  questions: readonly NeedsYouQuestion[],
  locale: Locale = getLocale()
): CardQuestionAnswerPayloadResult {
  const evaluation = evaluateCardQuestions(store, cardId, questions)
  if (evaluation.blockReason === 'empty_other') {
    return {
      ok: false,
      reason: 'empty_other',
      message: t('question.errEmptyOther', undefined, locale)
    }
  }
  if (evaluation.blockReason === 'none_selected' || !evaluation.canSubmit) {
    return {
      ok: false,
      reason: 'none_selected',
      message: t('question.errNoneSelected', undefined, locale)
    }
  }

  const answers: QuestionAnswerEntry[] = []
  for (const item of evaluation.items) {
    if (!item.normalized.hasOptions || !item.isAnswered) continue
    const selectedLabels = item.state.selectedIndices
      .map((idx) => item.normalized.presetOptions[idx]?.label?.trim() || '')
      .filter(Boolean)
    const customText = item.state.otherSelected ? item.state.otherText.trim() : ''
    answers.push({
      questionIndex: item.qIdx,
      prompt: questions[item.qIdx]?.prompt,
      selectedLabels,
      ...(item.state.otherSelected ? { otherSelected: true, otherText: customText } : {}),
      ...(item.normalized.multi ? { multi: true } : {})
    })
  }

  const answer = serializeQuestionAnswerEntries(answers, questions.length, locale)
  if (!answer) {
    return {
      ok: false,
      reason: 'none_selected',
      message: t('question.errNoneSelected', undefined, locale)
    }
  }
  return { ok: true, answer, answers }
}

/**
 * Worker-side guard validating structured `answers` payloads so blank "Other" submissions
 * can never slip through even if called directly over RPC.
 */
export function validateStructuredAnswers(
  answers: readonly QuestionAnswerEntry[] | undefined,
  locale: Locale = getLocale()
): { ok: true } | { ok: false; message: string } {
  if (!Array.isArray(answers) || answers.length === 0) return { ok: true }
  for (const entry of answers) {
    if (entry?.otherSelected && !(entry.otherText || '').trim()) {
      return { ok: false, message: t('question.errEmptyOther', undefined, locale) }
    }
  }
  return { ok: true }
}

export function clearCardQuestionDrafts(store: QuestionDraftStore, cardId: string): void {
  store.delete(cardId)
}

/**
 * Removes draft entries only for cards that are no longer present in the board and not actively being edited.
 */
export function pruneStaleQuestionDrafts(
  store: QuestionDraftStore,
  activeCardIds: ReadonlySet<string>,
  activeEditingCardId?: string | null
): void {
  for (const cardId of store.keys()) {
    if (cardId === activeEditingCardId) continue
    if (!activeCardIds.has(cardId)) {
      store.delete(cardId)
    }
  }
}

export type ReviewRefreshPatchMode = 'defer_all' | 'preserve_card' | 'patch_all'

/**
 * Decides how background SWR refreshes should synchronize the review list DOM while an editor is active:
 * - During active IME composition (`isComposing`): defer DOM sync until `compositionend`.
 * - While a textarea inside a card is focused and the card's question signature is unchanged:
 *   preserve that card's DOM subtree in place so focus, selection, undo stack, and drafts stay intact.
 * - Otherwise patch cards normally.
 */
export function shouldPreserveFocusedCardDuringRefresh(input: {
  activeCardId: string | null
  isComposing: boolean
  cardStillPresent: boolean
  prevQuestionSig: string | null
  nextQuestionSig: string | null
}): ReviewRefreshPatchMode {
  if (input.isComposing) return 'defer_all'
  if (
    input.activeCardId &&
    input.cardStillPresent &&
    input.prevQuestionSig !== null &&
    input.prevQuestionSig === input.nextQuestionSig
  ) {
    return 'preserve_card'
  }
  return 'patch_all'
}
