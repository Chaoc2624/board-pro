import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { NeedsYouQuestion } from '../protocol'
import { parseNeedsYouItem } from '../orcaCli'
import {
  OTHER_DRAFT_SUMMARY_MAX,
  OTHER_OPTION_LABEL,
  buildCardQuestionAnswerPayload,
  buildOtherRowView,
  buildQuestionSignature,
  clearCardQuestionDrafts,
  evaluateCardQuestions,
  formatCardSubmitLabel,
  isOtherOptionLabel,
  normalizeQuestionOptions,
  pruneStaleQuestionDrafts,
  resolveQuestionSelection,
  selectPresetOption,
  serializeQuestionAnswerEntries,
  shouldPreserveFocusedCardDuringRefresh,
  summarizeOtherDraft,
  toggleOtherOption,
  updateOtherText,
  validateStructuredAnswers,
  type QuestionDraftStore
} from './questionAnswerState'

describe('questionAnswerState (custom "其他" answering)', () => {
  test('isOtherOptionLabel matches canonical Other variants without swallowing real business options', () => {
    for (const sample of ['其他', '其他...', '其他…', '其它', 'Other', 'other...', 'Other…', '其他（自定义）', '其他(请说明)']) {
      assert.equal(isOtherOptionLabel(sample), true, `expected match for "${sample}"`)
    }
    for (const nonOther of ['其他项目的配置保持不变', '跳过其他步骤继续', '方案 A', 'Other than production']) {
      assert.equal(isOtherOptionLabel(nonOther), false, `must not match "${nonOther}"`)
    }
  })

  test('normalizeQuestionOptions deduplicates existing Other variants and remaps recommended index accurately', () => {
    const q1: NeedsYouQuestion = {
      prompt: '选择发布策略',
      options: [{ label: '其他...', detail: '自定义说明' }, { label: '立即发布' }, { label: '延后发布' }],
      recommended: 1
    }
    const norm1 = normalizeQuestionOptions(q1)
    assert.deepEqual(norm1.presetOptions.map((o) => o.label), ['立即发布', '延后发布'])
    assert.equal(norm1.recommendedPresetIndex, 0)
    assert.equal(norm1.recommendedIsOther, false)
    assert.equal(norm1.otherDetail, '自定义说明')
    assert.equal(norm1.hasOptions, true)

    const q2: NeedsYouQuestion = {
      prompt: '处理方式',
      options: [{ label: '方案 A' }, { label: 'Other' }],
      recommended: 1
    }
    const norm2 = normalizeQuestionOptions(q2)
    assert.deepEqual(norm2.presetOptions.map((o) => o.label), ['方案 A'])
    assert.equal(norm2.recommendedPresetIndex, null)
    assert.equal(norm2.recommendedIsOther, true)
  })

  test('single-select radio: selecting "其他" blocks empty submit, switching back preserves draft, reselecting keeps text', () => {
    const store: QuestionDraftStore = new Map()
    const questions: NeedsYouQuestion[] = [
      {
        prompt: '如何同步本地配置？',
        options: [{ label: '自动覆写' }, { label: '手动导入' }],
        recommended: 0
      }
    ]

    // Default resolves to recommended preset option.
    const initial = resolveQuestionSelection(store, 'item:166', questions[0], 0)
    assert.deepEqual(initial.selectedIndices, [0])
    assert.equal(initial.otherSelected, false)

    // Switch to "其他" -> empty text must block submission.
    toggleOtherOption(store, 'item:166', questions[0], 0)
    const evalEmpty = evaluateCardQuestions(store, 'item:166', questions)
    assert.equal(evalEmpty.canSubmit, false)
    assert.equal(evalEmpty.blockReason, 'empty_other')
    assert.equal(evalEmpty.emptyOtherCount, 1)

    // Whitespace-only input is still blocked.
    updateOtherText(store, 'item:166', questions[0], 0, '   \n\t  ')
    const blocked = buildCardQuestionAnswerPayload(store, 'item:166', questions)
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.equal(blocked.reason, 'empty_other')

    // Valid custom text unlocks submission.
    updateOtherText(store, 'item:166', questions[0], 0, '我先改完再通知你复测')
    const valid = buildCardQuestionAnswerPayload(store, 'item:166', questions)
    assert.equal(valid.ok, true)
    if (valid.ok) {
      assert.equal(valid.answer, '我先改完再通知你复测')
      assert.equal(valid.answers.length, 1)
      assert.equal(valid.answers[0].otherSelected, true)
      assert.equal(valid.answers[0].otherText, '我先改完再通知你复测')
    }

    // Switch back to preset option -> draft text MUST be preserved!
    selectPresetOption(store, 'item:166', questions[0], 0, 1)
    const afterPreset = resolveQuestionSelection(store, 'item:166', questions[0], 0)
    assert.deepEqual(afterPreset.selectedIndices, [1])
    assert.equal(afterPreset.otherSelected, false)
    assert.equal(afterPreset.otherText, '我先改完再通知你复测')

    // Select "其他" again -> original draft text is restored untouched!
    toggleOtherOption(store, 'item:166', questions[0], 0)
    const afterBack = resolveQuestionSelection(store, 'item:166', questions[0], 0)
    assert.equal(afterBack.otherSelected, true)
    assert.equal(afterBack.otherText, '我先改完再通知你复测')
  })

  test('multi-select checkbox supports combining presets with "其他" and blocks empty "其他"', () => {
    const store: QuestionDraftStore = new Map()
    const questions: NeedsYouQuestion[] = [
      {
        prompt: '需要启用哪些检查项？',
        options: [{ label: '单元测试' }, { label: '类型检查' }, { label: '其他...' }],
        recommended: 0,
        multi: true
      }
    ]

    // Toggle second preset option in addition to recommended first option.
    selectPresetOption(store, 'item:200', questions[0], 0, 1)
    // Also check "其他" without typing -> must block even though presets are selected.
    toggleOtherOption(store, 'item:200', questions[0], 0)
    const evalEmptyOther = evaluateCardQuestions(store, 'item:200', questions)
    assert.equal(evalEmptyOther.canSubmit, false)
    assert.equal(evalEmptyOther.blockReason, 'empty_other')

    // Type custom note -> combines cleanly with selected presets.
    updateOtherText(store, 'item:200', questions[0], 0, '补充暗黑模式截图')
    const combined = buildCardQuestionAnswerPayload(store, 'item:200', questions)
    assert.equal(combined.ok, true)
    if (combined.ok) {
      assert.equal(combined.answer, `单元测试; 类型检查; ${OTHER_OPTION_LABEL}: 补充暗黑模式截图`)
      assert.deepEqual(combined.answers[0].selectedLabels, ['单元测试', '类型检查'])
      assert.equal(combined.answers[0].otherText, '补充暗黑模式截图')
      assert.equal(combined.answers[0].multi, true)
    }

    // Uncheck "其他" -> falls back to presets while preserving draft text.
    toggleOtherOption(store, 'item:200', questions[0], 0)
    const presetOnly = buildCardQuestionAnswerPayload(store, 'item:200', questions)
    assert.equal(presetOnly.ok, true)
    if (presetOnly.ok) {
      assert.equal(presetOnly.answer, '单元测试; 类型检查')
    }
    assert.equal(resolveQuestionSelection(store, 'item:200', questions[0], 0).otherText, '补充暗黑模式截图')
  })

  test('multi-question cards isolate per-question drafts across cards and format multiline answers cleanly', () => {
    const store: QuestionDraftStore = new Map()
    const questions: NeedsYouQuestion[] = [
      { prompt: 'Q1 路由策略', options: [{ label: '方案 A' }, { label: '方案 B' }], recommended: 0 },
      { prompt: 'Q2 发版节奏', options: [{ label: '立即发版' }, { label: '明天发版' }], recommended: 0 },
      { prompt: 'Q3 附加范围', options: [{ label: '文档' }, { label: '截图' }], multi: true }
    ]

    // Card A: Q1 preset B, Q2 custom multiline, Q3 preset + custom
    selectPresetOption(store, 'item:301', questions[0], 0, 1)
    toggleOtherOption(store, 'item:301', questions[1], 1)
    updateOtherText(store, 'item:301', questions[1], 1, '先合入 main\n等实测完再打 tag')
    selectPresetOption(store, 'item:301', questions[2], 2, 0)
    toggleOtherOption(store, 'item:301', questions[2], 2)
    updateOtherText(store, 'item:301', questions[2], 2, '补充 360px 窄栏验收')

    // Card B uses same prompts -> completely isolated state
    toggleOtherOption(store, 'item:302', questions[0], 0)
    updateOtherText(store, 'item:302', questions[0], 0, '独立卡片 B 的回答')

    const resA = buildCardQuestionAnswerPayload(store, 'item:301', questions)
    assert.equal(resA.ok, true)
    if (resA.ok) {
      assert.equal(
        resA.answer,
        [
          '1. 方案 B',
          '2. 先合入 main\n   等实测完再打 tag',
          `3. 文档; ${OTHER_OPTION_LABEL}: 补充 360px 窄栏验收`
        ].join('\n')
      )
    }

    const resB = buildCardQuestionAnswerPayload(store, 'item:302', questions)
    assert.equal(resB.ok, true)
    if (resB.ok) {
      assert.equal(resB.answer, '1. 独立卡片 B 的回答\n2. 立即发版')
    }

    clearCardQuestionDrafts(store, 'item:301')
    assert.equal(store.has('item:301'), false)
    assert.equal(store.has('item:302'), true)
  })

  test('refresh draft pruning, focus preservation, and IME deferral prevent losing drafts or focus', () => {
    const store: QuestionDraftStore = new Map()
    const q: NeedsYouQuestion = { prompt: '确认方案', options: [{ label: 'A' }, { label: 'B' }] }
    toggleOtherOption(store, 'item:10', q, 0)
    updateOtherText(store, 'item:10', q, 0, '仍在编辑的草稿')
    toggleOtherOption(store, 'item:11', q, 0)
    updateOtherText(store, 'item:11', q, 0, '已关闭卡片草稿')

    // Background refresh keeps live card drafts and protects active editing card even while pruning closed cards.
    pruneStaleQuestionDrafts(store, new Set(['item:10']), 'item:10')
    assert.equal(store.has('item:10'), true)
    assert.equal(store.has('item:11'), false)
    assert.equal(resolveQuestionSelection(store, 'item:10', q, 0).otherText, '仍在编辑的草稿')

    const sig1 = buildQuestionSignature([q], 3)
    const sigSame = buildQuestionSignature([q], 3)
    const sigChanged = buildQuestionSignature([q], 4)

    assert.equal(
      shouldPreserveFocusedCardDuringRefresh({
        activeCardId: 'item:10',
        isComposing: true,
        cardStillPresent: true,
        prevQuestionSig: sig1,
        nextQuestionSig: sigSame
      }),
      'defer_all'
    )
    assert.equal(
      shouldPreserveFocusedCardDuringRefresh({
        activeCardId: 'item:10',
        isComposing: false,
        cardStillPresent: true,
        prevQuestionSig: sig1,
        nextQuestionSig: sigSame
      }),
      'preserve_card'
    )
    assert.equal(
      shouldPreserveFocusedCardDuringRefresh({
        activeCardId: 'item:10',
        isComposing: false,
        cardStillPresent: true,
        prevQuestionSig: sig1,
        nextQuestionSig: sigChanged
      }),
      'patch_all'
    )
    assert.equal(
      shouldPreserveFocusedCardDuringRefresh({
        activeCardId: 'item:10',
        isComposing: false,
        cardStillPresent: false,
        prevQuestionSig: sig1,
        nextQuestionSig: null
      }),
      'patch_all'
    )
  })

  test('worker structured answer validator and serializer guard empty Other submissions', () => {
    assert.equal(validateStructuredAnswers([{ questionIndex: 0, selectedLabels: [], otherSelected: true, otherText: '   ' }]).ok, false)
    assert.equal(validateStructuredAnswers([{ questionIndex: 0, selectedLabels: ['A'], otherSelected: true, otherText: '' }]).ok, false)
    assert.equal(validateStructuredAnswers([{ questionIndex: 0, selectedLabels: ['A'], otherSelected: true, otherText: '补充' }]).ok, true)
    assert.equal(
      serializeQuestionAnswerEntries(
        [{ questionIndex: 0, selectedLabels: [], otherSelected: true, otherText: '自定义内容' }],
        1
      ),
      '自定义内容'
    )
  })

  test('parseNeedsYouItem supports newer Orca raw.question.decisions shape with replies, recommended, and multi', () => {
    const parsed = parseNeedsYouItem(
      {
        uid: 'u-166',
        number: 166,
        title: '配置核验',
        status: 'needs_you',
        owner: { name: 'Echo' },
        chat: { id: 'chat-166' },
        version: 5,
        updatedAt: 1_700_000_000_000,
        question: {
          text: '背景说明行\n\n1. Q1\n   - A\n   - B',
          decisions: [
            {
              question: '代理规则如何同步？',
              replies: [
                { label: '批准直接覆写', recommended: true },
                { label: '我手动更新', recommended: false }
              ]
            },
            {
              question: '附加验证项？',
              multi: true,
              replies: [{ label: 'DNS 复测' }, { label: 'Token 校验' }]
            }
          ]
        }
      },
      undefined
    )
    assert.ok(parsed)
    if (!parsed) throw new Error('expected parsed item')
    assert.equal(parsed.questions.length, 2)
    assert.equal(parsed.questions[0].prompt, '代理规则如何同步？')
    assert.equal(parsed.questions[0].recommended, 0)
    assert.deepEqual(parsed.questions[0].options.map((o) => o.label), ['批准直接覆写', '我手动更新'])
    assert.equal(parsed.questions[1].multi, true)
    assert.equal(parsed.context, '背景说明行')
  })

  test('panel.ts & app.css wiring invariants for custom option answering (IME guard, focus preservation, user-select: text, 360px overflow safety)', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    assert.ok(panelSrc.includes('syncReviewListDom'), 'panel.ts must patch review list via syncReviewListDom')
    assert.ok(panelSrc.includes("addEventListener('compositionstart'"), 'panel.ts must track IME compositionstart')
    assert.ok(panelSrc.includes("addEventListener('compositionend'"), 'panel.ts must handle IME compositionend')
    assert.ok(panelSrc.includes('ev.isComposing || isImeComposing || ev.keyCode === 229'), 'panel.ts must guard keydown against IME commit')
    assert.ok(panelSrc.includes('getOtherOptionLabel'), 'panel.ts must render canonical localized Other option label')
    assert.ok(panelSrc.includes('clearCardQuestionDrafts(questionDrafts'), 'panel.ts must clear drafts after successful submit')

    const otherInputRule = cssSrc.match(/\.option-other-input\s*\{[\s\S]*?\}/)?.[0]
    assert.ok(otherInputRule, 'expected .option-other-input CSS rule')
    if (!otherInputRule) throw new Error('expected .option-other-input CSS rule')
    assert.ok(otherInputRule.includes('user-select: text;'))
    assert.ok(otherInputRule.includes('-webkit-user-select: text;'))
    assert.ok(otherInputRule.includes('max-width: 100%;'))
    assert.ok(otherInputRule.includes('min-width: 0;'))
  })
})

describe('in-place "其他" input row (v0.6.16)', () => {
  const single: NeedsYouQuestion = {
    prompt: '怎么发布？',
    options: [{ label: '立即发布' }, { label: '延后发布' }]
  }
  const multi: NeedsYouQuestion = {
    prompt: '验证哪些项？',
    multi: true,
    options: [{ label: 'DNS' }, { label: 'Token' }]
  }

  test('summarizeOtherDraft flattens whitespace, trims, and truncates long drafts on one line', () => {
    assert.equal(summarizeOtherDraft(''), '')
    assert.equal(summarizeOtherDraft('   \n  '), '')
    assert.equal(summarizeOtherDraft('  补充\n  暗黑   模式  '), '补充 暗黑 模式')
    const long = '很'.repeat(OTHER_DRAFT_SUMMARY_MAX + 10)
    const out = summarizeOtherDraft(long)
    assert.equal(Array.from(out).length, OTHER_DRAFT_SUMMARY_MAX)
    assert.ok(out.endsWith('…'))
  })

  test('buildOtherRowView: selected => row is the editor; unselected => 其他 or 其他：<摘要>', () => {
    assert.deepEqual(buildOtherRowView({ otherSelected: true, otherText: '' }), {
      mode: 'editing',
      label: OTHER_OPTION_LABEL,
      value: '',
      hasDraft: false
    })
    const editing = buildOtherRowView({ otherSelected: true, otherText: '补充截图' })
    assert.equal(editing.mode, 'editing')
    assert.equal(editing.value, '补充截图')

    assert.equal(buildOtherRowView({ otherSelected: false, otherText: '' }).label, OTHER_OPTION_LABEL)
    assert.equal(buildOtherRowView({ otherSelected: false, otherText: '   \n ' }).label, OTHER_OPTION_LABEL)
    const collapsed = buildOtherRowView({ otherSelected: false, otherText: '补充截图' })
    assert.equal(collapsed.mode, 'collapsed')
    assert.equal(collapsed.label, `${OTHER_OPTION_LABEL}: 补充截图`)
    assert.equal(collapsed.hasDraft, true)
    const collapsedZh = buildOtherRowView({ otherSelected: false, otherText: '补充截图' }, 'zh')
    assert.equal(collapsedZh.label, '其他：补充截图')
  })

  test('single-select: draft survives leaving 其他 (shown as 其他：草稿) and returning restores the exact text', () => {
    const store: QuestionDraftStore = new Map()
    const s1 = toggleOtherOption(store, 'c1', single, 0)
    assert.equal(buildOtherRowView(s1).mode, 'editing')
    updateOtherText(store, 'c1', single, 0, '改到周五\n再发')

    const away = selectPresetOption(store, 'c1', single, 0, 1)
    const view = buildOtherRowView(away)
    assert.equal(view.mode, 'collapsed')
    assert.equal(view.label, `${OTHER_OPTION_LABEL}: 改到周五 再发`)
    // Submitting while 其他 is collapsed ignores the draft entirely.
    const payload = buildCardQuestionAnswerPayload(store, 'c1', [single])
    assert.equal(payload.ok && payload.answer, '延后发布')

    const back = toggleOtherOption(store, 'c1', single, 0)
    assert.equal(buildOtherRowView(back).mode, 'editing')
    assert.equal(back.otherText, '改到周五\n再发')
  })

  test('multi-select: toggling 其他 off keeps the draft in the row label; toggling on restores editing value', () => {
    const store: QuestionDraftStore = new Map()
    selectPresetOption(store, 'c2', multi, 0, 0)
    toggleOtherOption(store, 'c2', multi, 0)
    updateOtherText(store, 'c2', multi, 0, 'Whois 复查')
    const off = toggleOtherOption(store, 'c2', multi, 0)
    assert.equal(off.otherSelected, false)
    assert.deepEqual(off.selectedIndices, [0])
    assert.equal(buildOtherRowView(off).label, `${OTHER_OPTION_LABEL}: Whois 复查`)
    const payloadOff = buildCardQuestionAnswerPayload(store, 'c2', [multi])
    assert.equal(payloadOff.ok && payloadOff.answer, 'DNS')

    const on = toggleOtherOption(store, 'c2', multi, 0)
    assert.equal(on.otherSelected, true)
    assert.equal(on.otherText, 'Whois 复查')
    const payloadOn = buildCardQuestionAnswerPayload(store, 'c2', [multi])
    assert.equal(payloadOn.ok && payloadOn.answer, `DNS; ${OTHER_OPTION_LABEL}: Whois 复查`)
  })

  test('deselecting an empty 其他 restores the plain label (no phantom draft)', () => {
    const store: QuestionDraftStore = new Map()
    toggleOtherOption(store, 'c3', multi, 0)
    updateOtherText(store, 'c3', multi, 0, '   ')
    const off = toggleOtherOption(store, 'c3', multi, 0)
    assert.equal(buildOtherRowView(off).label, OTHER_OPTION_LABEL)
    assert.equal(buildOtherRowView(off).hasDraft, false)
  })

  test('empty 其他 never rewrites the submit label into an error; blocking is silent until a real attempt', () => {
    const store: QuestionDraftStore = new Map()
    toggleOtherOption(store, 'c4', single, 0)
    const evaluation = evaluateCardQuestions(store, 'c4', [single])
    assert.equal(evaluation.emptyOtherCount, 1)
    assert.equal(evaluation.canSubmit, false)
    assert.equal(formatCardSubmitLabel(evaluation, 1, false), 'Confirm Decision')
    assert.ok(!formatCardSubmitLabel(evaluation, 1, false).includes('Please enter'))
    assert.equal(formatCardSubmitLabel(evaluation, 1, true), 'Submitting…')
    assert.equal(formatCardSubmitLabel(evaluation, 1, false, 'zh'), '确认拍板')
    assert.equal(formatCardSubmitLabel(evaluation, 1, true, 'zh'), '提交中…')

    const multiQ = [single, multi]
    const store2: QuestionDraftStore = new Map()
    toggleOtherOption(store2, 'c5', single, 0)
    selectPresetOption(store2, 'c5', multi, 1, 0)
    const ev2 = evaluateCardQuestions(store2, 'c5', multiQ)
    assert.equal(formatCardSubmitLabel(ev2, 2, false), 'Confirm (1/2 selected)')
    assert.equal(formatCardSubmitLabel(ev2, 2, false, 'zh'), '确认拍板（已选 1/2 项）')

    // Only an actual submit attempt yields the (toast) message.
    const attempt = buildCardQuestionAnswerPayload(store, 'c4', [single])
    assert.equal(attempt.ok, false)
    if (!attempt.ok) assert.equal(attempt.reason, 'empty_other')

    updateOtherText(store, 'c4', single, 0, '换个方案')
    const filled = evaluateCardQuestions(store, 'c4', [single])
    assert.equal(filled.canSubmit, true)
    assert.equal(formatCardSubmitLabel(filled, 1, false), 'Confirm Decision')
  })

  test('panel.ts / app.css wiring: row turns into the input in place, no nested box, no eager red error, IME + draft preservation kept', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // In-place editor row (same .option-choice box) containing the textarea.
    assert.ok(panelSrc.includes('function renderOtherOptionRow('))
    assert.ok(panelSrc.includes('option-choice option-choice-other is-selected is-editing'))
    assert.ok(panelSrc.includes('data-other-row='))
    const editingBlock = panelSrc.slice(panelSrc.indexOf('is-editing'), panelSrc.indexOf('is-editing') + 1800)
    assert.ok(editingBlock.includes('data-other-input='))
    assert.ok(editingBlock.includes('getOtherInputPlaceholder()'))

    // No nested input box / eager red hint / long error-style submit label.
    for (const gone of ['option-other-box', 'option-other-hint', 'option-other-foot', '请输入自定义回答内容', 'is-empty']) {
      assert.ok(!panelSrc.includes(gone), `panel.ts must not contain "${gone}"`)
      assert.ok(!cssSrc.includes(`.${gone}`), `app.css must not contain ".${gone}"`)
    }
    assert.ok(!panelSrc.includes('请填写「${OTHER_OPTION_LABEL}」自定义内容'), 'submit label must not become an error sentence')

    // Grayed-but-clickable submit so a real attempt can toast.
    assert.ok(panelSrc.includes('submitButtonStateAttrs('))
    assert.ok(cssSrc.includes(".btn[aria-disabled='true']"))

    // Draft/IME/refresh behaviors retained.
    assert.ok(panelSrc.includes("addEventListener('compositionend'"))
    assert.ok(panelSrc.includes('ev.isComposing || isImeComposing || ev.keyCode === 229'))
    assert.ok(panelSrc.includes('preserve_card'))
    assert.ok(panelSrc.includes('submitCardQuestionAnswers(otherTa.dataset.otherInput)'))

    // Input is borderless/transparent inside the row and auto-grows (no resize handle).
    const rule = cssSrc.match(/\.option-other-input\s*\{[\s\S]*?\}/)?.[0] || ''
    assert.ok(rule.includes('border: 0;'))
    assert.ok(rule.includes('background: transparent;'))
    assert.ok(rule.includes('resize: none;'))
  })
})
