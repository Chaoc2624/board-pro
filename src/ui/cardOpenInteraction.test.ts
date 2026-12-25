import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  CARD_CLICK_DRAG_THRESHOLD_PX,
  canRenameCardTitle,
  createCardPointerGestureTracker,
  findClosestSubtaskOpenEl,
  hasNonEmptyReplyDraft,
  hasNonEmptySelection,
  isBlockingReviewCard,
  isCardOpenInteractiveTarget,
  isSubtaskOpenInteractiveTarget,
  prioritizeBlockingReviewCards,
  renderDirectReplyComposer,
  renderDoneArchiveIconButton,
  renderDoneCardFooter,
  renderDoneHeaderActions,
  renderDoneReopenIconButton,
  renderMarkUnreadIconButton,
  renderNeedsYouCardFooter,
  renderNeedsYouComposerTriageRow,
  renderReviewCardActionRow,
  renderSnoozedCardActionRow,
  renderWorkingCardDoneButton,
  resolveCardOpenIdOnKeydown,
  resolveSubtaskOpenIdOnKeydown,
  shouldConfirmWorkingDone,
  WORKING_DONE_CONFIRM_MS,
  WORKING_DONE_DIRECT_AGE_MS
} from './cardOpenInteraction'
import { renderModelSwitchButton } from './quotaSwitcher'
import { renderSplitResume } from './resumeSwitcher'

interface MockNodeInit {
  tag: string
  classes?: string[]
  attrs?: Record<string, string>
  dataset?: Record<string, string>
  parent?: MockEl | null
}

class MockEl {
  readonly tag: string
  readonly classes: Set<string>
  readonly attrs: Record<string, string>
  readonly dataset: Record<string, string>
  parentElement: MockEl | null

  constructor(init: MockNodeInit) {
    this.tag = init.tag.toLowerCase()
    this.classes = new Set(init.classes ?? [])
    this.attrs = { ...(init.attrs ?? {}) }
    this.dataset = { ...(init.dataset ?? {}) }
    for (const [k, v] of Object.entries(this.dataset)) {
      const attrName = 'data-' + k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
      this.attrs[attrName] = v
    }
    this.parentElement = init.parent ?? null
  }

  matchesSingle(rawSelector: string): boolean {
    const sel = rawSelector.trim()
    if (!sel) return false

    let rest = sel
    const notMatches: string[] = []
    rest = rest.replace(/:not\(([^)]+)\)/g, (_m, inner: string) => {
      notMatches.push(inner.trim())
      return ''
    })

    for (const neg of notMatches) {
      if (this.matchesSingle(neg)) return false
    }

    const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)]
    rest = rest.replace(/\[[^\]]+\]/g, '')
    for (const m of attrMatches) {
      const name = m[1]
      const expected = m[2]
      if (!(name in this.attrs)) return false
      if (expected !== undefined && this.attrs[name] !== expected) return false
    }

    const parts = rest.split('.').filter((p, idx) => idx === 0 || p.length > 0)
    const tagPart = rest.startsWith('.') ? '' : (parts[0] ?? '')
    const classParts = rest.startsWith('.') ? parts : parts.slice(1)

    if (tagPart && this.tag !== tagPart.toLowerCase()) return false
    for (const cls of classParts) {
      if (cls && !this.classes.has(cls)) return false
    }
    return true
  }

  matches(selectorList: string): boolean {
    return selectorList.split(',').some((s) => this.matchesSingle(s))
  }

  closest(selectorList: string): MockEl | null {
    let cur: MockEl | null = this
    while (cur) {
      if (cur.matches(selectorList)) return cur
      cur = cur.parentElement
    }
    return null
  }
}

function makeClickableCard(id = 'chat:review-1'): MockEl {
  return new MockEl({
    tag: 'article',
    classes: ['card', 'is-clickable'],
    attrs: { role: 'button', tabindex: '0' },
    dataset: { cardId: id, cardOpen: id }
  })
}

function makeChild(parent: MockEl, init: Omit<MockNodeInit, 'parent'>): MockEl {
  return new MockEl({ ...init, parent })
}

describe('ui/cardOpenInteraction — 点击卡片空白处打开 & 防误跳', () => {
  test('点击卡片空白处、标题、meta、回复摘要文本会触发打开（含微抖 < 阈值）', () => {
    const card = makeClickableCard('chat:normal-1')
    const titleEl = makeChild(card, { tag: 'div', classes: ['card-title'] })
    const titleSpan = makeChild(titleEl, { tag: 'span', classes: ['title-text'] })
    const metaEl = makeChild(card, { tag: 'div', classes: ['card-meta'] })
    const previewText = makeChild(card, { tag: 'div', classes: ['preview-text', 'clamp'] })
    const textNodeLike = { parentElement: previewText }

    for (const target of [card, titleEl, titleSpan, metaEl, previewText, textNodeLike]) {
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 120, clientY: 80, target })
      tracker.onPointerMove({ clientX: 122, clientY: 81 })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 122, clientY: 81, target, selection: '' }),
        true,
        '点击非交互区域应打开原对话'
      )
    }

    // 合成点击（无 pointerdown）同样正常打开
    const tracker = createCardPointerGestureTracker()
    assert.equal(tracker.shouldOpenOnClick({ clientX: 0, clientY: 0, target: card, selection: '' }), true)
  })

  test('点击各类交互元素及其子节点均不触发打开', () => {
    const card = makeClickableCard('chat:interactive-1')

    // 1. 普通按钮（完成 / 回复 / 暂缓）与 disabled 按钮及其内部 svg/path、按钮行缝隙
    const btnRow = makeChild(card, { tag: 'div', classes: ['btn-row'] })
    const btnGrid = makeChild(btnRow, { tag: 'div', classes: ['btn-grid', 'cols-2'] })
    const completeBtn = makeChild(btnGrid, { tag: 'button', classes: ['btn', 'btn-solid-success'], dataset: { action: 'complete', id: 'chat:interactive-1' } })
    const snoozeBtn = makeChild(btnRow, { tag: 'button', classes: ['icon-btn'], dataset: { action: 'snooze', id: 'chat:interactive-1' } })
    const snoozeSvg = makeChild(snoozeBtn, { tag: 'svg' })
    const disabledBtn = makeChild(btnGrid, { tag: 'button', classes: ['btn'], attrs: { disabled: '' } })

    // 2. 单一继续按钮与独立「切换额度并继续」按钮
    const resumeBtn = makeChild(btnGrid, { tag: 'button', classes: ['btn', 'btn-solid-resume'], dataset: { action: 'resume' } })
    const switchQuotaBtn = makeChild(btnGrid, { tag: 'button', classes: ['btn', 'btn-quota-switch'], dataset: { action: 'rs-toggle' } })
    const switchQuotaIcon = makeChild(switchQuotaBtn, { tag: 'svg', classes: ['qs-ico'] })

    // 3. 换模型面板（空白区、搜索框、Agent 图标、模型行、推理强度滑块、底部取消/继续按钮）
    const rsPanel = makeChild(card, { tag: 'div', classes: ['rs-panel'], dataset: { rsCard: 'chat:interactive-1' } })
    const rsSearchLabel = makeChild(rsPanel, { tag: 'label', classes: ['rs-search'] })
    const rsSearchInput = makeChild(rsSearchLabel, { tag: 'input', dataset: { rsSearch: 'chat:interactive-1' } })
    const rsSlider = makeChild(rsPanel, { tag: 'div', classes: ['rs-slider'], attrs: { role: 'slider' }, dataset: { rsSlider: 'chat:interactive-1' } })
    const rsSliderThumb = makeChild(rsSlider, { tag: 'span', classes: ['rs-thumb'] })
    const rsRow = makeChild(rsPanel, { tag: 'button', classes: ['rs-row'], attrs: { role: 'option' }, dataset: { action: 'rs-model' } })
    const rsNote = makeChild(rsPanel, { tag: 'span', classes: ['rs-note'] })

    // 4. 回复输入框与回复框区域（含未读卡常驻回复框大按钮底栏与最右单个暂缓按钮）
    const replyBox = makeChild(card, { tag: 'div', classes: ['reply-box', 'reply-box-direct'] })
    const replyTa = makeChild(replyBox, { tag: 'textarea', classes: ['textarea-input', 'reply-direct-input'], dataset: { replyInput: 'chat:interactive-1', replyDirect: '1' } })
    const replyDirectBar = makeChild(replyBox, { tag: 'div', classes: ['reply-direct-bar'] })
    const replySubmitWrap = makeChild(replyDirectBar, { tag: 'span', classes: ['reply-submit-wrap'] })
    const replySnoozeBtn = makeChild(replyDirectBar, { tag: 'button', classes: ['icon-btn', 'reply-snooze-btn'], dataset: { action: 'snooze', id: 'chat:interactive-1' } })

    // 5. 单选 / 多选项 & 提交按钮 &「其他」行与输入框
    const optList = makeChild(card, { tag: 'div', classes: ['option-list'] })
    const radioOpt = makeChild(optList, { tag: 'button', classes: ['option-choice'], attrs: { role: 'radio' }, dataset: { action: 'select-item-option' } })
    const radioLabel = makeChild(radioOpt, { tag: 'span', classes: ['option-choice-label'] })
    const multiOpt = makeChild(optList, { tag: 'button', classes: ['option-choice', 'is-multi'], attrs: { role: 'checkbox' }, dataset: { action: 'select-item-option' } })
    const otherRow = makeChild(optList, { tag: 'div', classes: ['option-choice', 'option-choice-other', 'is-editing'], dataset: { otherRow: 'chat:interactive-1' } })
    const otherInput = makeChild(otherRow, { tag: 'textarea', classes: ['option-other-input'], dataset: { otherInput: 'chat:interactive-1' } })
    const submitRow = makeChild(card, { tag: 'div', classes: ['multi-submit-row'] })
    const submitBtn = makeChild(submitRow, { tag: 'button', classes: ['btn'], dataset: { action: 'submit-item-selections' } })

    // 6. 「行尾内联 ... 展开全部 / 收起」「展开背景 / 收起背景」
    const previewActions = makeChild(card, { tag: 'div', classes: ['preview-actions'] })
    const expandBtn = makeChild(previewActions, { tag: 'button', classes: ['btn', 'btn-xs', 'btn-ghost'], dataset: { action: 'toggle-detail' } })
    const ctxBtn = makeChild(previewActions, { tag: 'button', classes: ['btn', 'btn-xs', 'btn-ghost'], dataset: { action: 'toggle-ctx' } })
    const inlineBody = makeChild(card, { tag: 'div', classes: ['preview-inline-body'] })
    const inlineTail = makeChild(inlineBody, { tag: 'span', classes: ['inline-expand-tail'] })
    const inlineEllipsis = makeChild(inlineTail, { tag: 'span', classes: ['inline-expand-ellipsis'] })
    const inlineExpandBtn = makeChild(inlineTail, { tag: 'button', classes: ['inline-expand-btn'], dataset: { action: 'toggle-detail', id: 'chat:interactive-1' } })
    const inlineCollapseBtn = makeChild(inlineBody, { tag: 'button', classes: ['inline-expand-btn', 'is-collapse'], dataset: { action: 'toggle-detail', id: 'chat:interactive-1' } })
    const inlineCollapseRow = makeChild(card, { tag: 'div', classes: ['inline-collapse-row'] })

    // 7. 链接 & 路径复制 & 任务清单头部折叠按钮 & 已完成右上角双图标按钮（移回待审 / 归档）及其容器缝隙
    const extLink = makeChild(card, { tag: 'a', classes: ['md-link'], attrs: { href: 'https://example.com' } })
    const extLinkText = makeChild(extLink, { tag: 'span' })
    const copyPath = makeChild(card, { tag: 'span', classes: ['md-file-link'], dataset: { copyPath: '/tmp/a.ts' } })
    const taskSteps = makeChild(card, { tag: 'div', classes: ['task-steps-box', 'is-expanded'] })
    const taskStepsToggle = makeChild(taskSteps, {
      tag: 'button',
      classes: ['task-steps-toggle'],
      dataset: { action: 'toggle-steps', id: 'chat:interactive-1', defaultOpen: 'false' }
    })
    const taskStepsHead = makeChild(taskStepsToggle, { tag: 'span', classes: ['task-steps-head'] })
    const taskStepsCount = makeChild(taskStepsHead, { tag: 'span', classes: ['task-steps-count'] })
    const taskStepsChevron = makeChild(taskStepsToggle, { tag: 'svg', classes: ['chevron-icon', 'task-steps-chevron'] })
    const headActions = makeChild(card, { tag: 'div', classes: ['card-head-actions'] })
    const reopenIconBtn = makeChild(headActions, {
      tag: 'button',
      classes: ['icon-btn', 'card-head-icon-btn', 'card-reopen-btn'],
      attrs: { title: '移回待审', 'aria-label': '移回待审' },
      dataset: { action: 'reopen', id: 'chat:interactive-1' }
    })
    const reopenIconSvg = makeChild(reopenIconBtn, { tag: 'svg' })
    const reopenIconPath = makeChild(reopenIconSvg, { tag: 'path' })
    const archiveIconBtn = makeChild(headActions, {
      tag: 'button',
      classes: ['icon-btn', 'card-head-icon-btn', 'card-archive-btn'],
      attrs: { title: '归档', 'aria-label': '归档' },
      dataset: { action: 'archive', id: 'chat:interactive-1' }
    })
    const archiveIconSvg = makeChild(archiveIconBtn, { tag: 'svg' })
    const archiveIconPath = makeChild(archiveIconSvg, { tag: 'path' })
    const compactFooter = makeChild(card, { tag: 'div', classes: ['card-footer-compact'] })
    const compactFooterActions = makeChild(compactFooter, { tag: 'div', classes: ['card-footer-actions'] })

    // 8. 进行中主卡 3 处扩展热区（红框 1：子任务展开宽热区；红框 2：子行弹性步骤热区；红框 3：子行右侧全高引用热区）
    const navChipHit = makeChild(card, {
      tag: 'button',
      classes: ['btn-nav-chip-hit', 'preview-inline-hit', 'is-expanded'],
      dataset: { action: 'toggle-working-children', id: 'chat:interactive-1', autoExpand: '0' }
    })
    const navChipPill = makeChild(navChipHit, {
      tag: 'span',
      classes: ['btn', 'btn-xs', 'btn-nav-chip', 'preview-inline-btn', 'is-expanded']
    })
    const navChipText = makeChild(navChipPill, { tag: 'span' })
    const subtaskDrawer = makeChild(card, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:interactive-1' }
    })
    const subtaskRow = makeChild(subtaskDrawer, {
      tag: 'div',
      classes: ['subtask-tree-row'],
      dataset: { subtaskRow: '1' }
    })
    const subtaskBlock = makeChild(subtaskRow, {
      tag: 'div',
      classes: ['subtask-block', 'is-clickable'],
      attrs: { role: 'button', tabindex: '0' },
      dataset: { subtaskOpen: 'chat:sub-1' }
    })
    const subtaskTop = makeChild(subtaskBlock, { tag: 'div', classes: ['subtask-tree-top'] })
    const subtaskMain = makeChild(subtaskTop, {
      tag: 'div',
      classes: ['subtask-tree-main', 'has-steps-hit']
    })
    const subtaskLine = makeChild(subtaskMain, { tag: 'div', classes: ['subtask-tree-line'] })
    const subtaskOpenHead = makeChild(subtaskLine, { tag: 'span', classes: ['subtask-open-head'] })
    const subtaskName = makeChild(subtaskOpenHead, { tag: 'span', classes: ['subtask-name'] })
    const subtaskStepsHit = makeChild(subtaskLine, {
      tag: 'button',
      classes: ['subtask-steps-hit'],
      dataset: { action: 'toggle-subtask-detail', id: 'chat:sub-1' }
    })
    const subtaskStepsPill = makeChild(subtaskStepsHit, {
      tag: 'span',
      classes: ['subtask-steps', 'subtask-steps-btn']
    })
    const subtaskStepsCount = makeChild(subtaskStepsPill, { tag: 'span' })
    const subtaskDesc = makeChild(subtaskMain, { tag: 'div', classes: ['subtask-sub'] })
    const subtaskQuoteHit = makeChild(subtaskTop, {
      tag: 'button',
      classes: ['subtask-quote-btn'],
      dataset: { action: 'quote', quoteBtn: '1', id: 'chat:sub-1' }
    })
    const subtaskQuoteBox = makeChild(subtaskQuoteHit, { tag: 'span', classes: ['subtask-quote-box'] })
    const subtaskQuoteSvg = makeChild(subtaskQuoteBox, { tag: 'svg' })

    const blockedTargets: Array<[string, MockEl]> = [
      ['btn-row gap', btnRow],
      ['btn-grid gap', btnGrid],
      ['complete button', completeBtn],
      ['snooze icon button', snoozeBtn],
      ['snooze svg', snoozeSvg],
      ['disabled button', disabledBtn],
      ['resume button', resumeBtn],
      ['switch quota button', switchQuotaBtn],
      ['switch quota svg', switchQuotaIcon],
      ['rs-panel blank', rsPanel],
      ['rs-search label', rsSearchLabel],
      ['rs-search input', rsSearchInput],
      ['rs-slider', rsSlider],
      ['rs-slider thumb', rsSliderThumb],
      ['rs-model option', rsRow],
      ['rs-note text inside switcher', rsNote],
      ['reply-box blank', replyBox],
      ['reply textarea', replyTa],
      ['reply direct bar gap', replyDirectBar],
      ['reply submit wrap', replySubmitWrap],
      ['reply snooze button', replySnoozeBtn],
      ['option-list gap', optList],
      ['radio option', radioOpt],
      ['radio option label', radioLabel],
      ['checkbox option', multiOpt],
      ['other row container', otherRow],
      ['other textarea', otherInput],
      ['multi-submit-row', submitRow],
      ['submit selections btn', submitBtn],
      ['preview-actions gap', previewActions],
      ['toggle-detail btn', expandBtn],
      ['toggle-ctx btn', ctxBtn],
      ['inline expand tail wrapper', inlineTail],
      ['inline expand ellipsis span', inlineEllipsis],
      ['inline expand btn', inlineExpandBtn],
      ['inline collapse btn', inlineCollapseBtn],
      ['inline collapse row', inlineCollapseRow],
      ['external link', extLink],
      ['external link inner span', extLinkText],
      ['copy-path chip', copyPath],
      ['task-steps toggle button', taskStepsToggle],
      ['task-steps toggle head', taskStepsHead],
      ['task-steps toggle count', taskStepsCount],
      ['task-steps toggle chevron', taskStepsChevron],
      ['done head actions gap', headActions],
      ['done reopen icon button', reopenIconBtn],
      ['done reopen icon svg', reopenIconSvg],
      ['done reopen icon path', reopenIconPath],
      ['done archive icon button', archiveIconBtn],
      ['done archive icon svg', archiveIconSvg],
      ['done archive icon path', archiveIconPath],
      ['compact footer actions wrapper', compactFooterActions],
      ['zone 1 nav-chip hit wrapper', navChipHit],
      ['zone 1 nav-chip inner pill', navChipPill],
      ['zone 1 nav-chip label span', navChipText],
      ['zone 2 subtask-steps hit button', subtaskStepsHit],
      ['zone 2 subtask-steps inner pill', subtaskStepsPill],
      ['zone 2 subtask-steps count span', subtaskStepsCount],
      ['subtask left open head', subtaskOpenHead],
      ['subtask left name', subtaskName],
      ['subtask second-line desc', subtaskDesc],
      ['zone 3 subtask full-height quote hit', subtaskQuoteHit],
      ['zone 3 subtask quote icon box', subtaskQuoteBox],
      ['zone 3 subtask quote svg', subtaskQuoteSvg]
    ]

    // 精准分区验证：详情按钮/引用按钮归各自独立 action，其余整块子节点归 data-subtask-open
    assert.equal(navChipHit.closest('[data-action]')?.dataset.action, 'toggle-working-children')
    assert.equal(navChipText.closest('[data-action]')?.dataset.action, 'toggle-working-children')
    assert.equal(subtaskStepsHit.closest('[data-action]')?.dataset.action, 'toggle-subtask-detail')
    assert.equal(subtaskStepsCount.closest('[data-action]')?.dataset.action, 'toggle-subtask-detail')
    assert.equal(subtaskOpenHead.closest('[data-subtask-open]')?.dataset.subtaskOpen, 'chat:sub-1')
    assert.equal(subtaskName.closest('[data-subtask-open]')?.dataset.subtaskOpen, 'chat:sub-1')
    assert.equal(subtaskDesc.closest('[data-subtask-open]')?.dataset.subtaskOpen, 'chat:sub-1')
    assert.equal(subtaskQuoteHit.closest('[data-action]')?.dataset.action, 'quote')
    assert.equal(subtaskQuoteBox.closest('[data-action]')?.dataset.action, 'quote')
    assert.equal(subtaskQuoteSvg.closest('[data-action]')?.dataset.action, 'quote')

    // 紧凑底部左侧空白区（card-footer-compact 本身）和折叠正文非按钮区不属于交互区，点中空白处仍应触发打开
    assert.equal(isCardOpenInteractiveTarget(compactFooter), false)
    assert.equal(isCardOpenInteractiveTarget(inlineBody), false)

    for (const [label, el] of blockedTargets) {
      assert.equal(isCardOpenInteractiveTarget(el), true, `应拦截交互目标：${label}`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: el })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 50, clientY: 50, target: el, selection: '' }),
        false,
        `点击 ${label} 不应触发 card.open`
      )
    }
  })

  test('鼠标拖动划选文字或移动超过阈值后松开不触发打开', () => {
    const card = makeClickableCard('chat:drag-1')
    const bodyText = makeChild(card, { tag: 'div', classes: ['preview-full', 'md-body'] })

    // 1. 有选中文字（即便拖动距离很小）
    const t1 = createCardPointerGestureTracker()
    t1.onPointerDown({ button: 0, clientX: 10, clientY: 10, target: bodyText })
    assert.equal(
      t1.shouldOpenOnClick({ clientX: 12, clientY: 10, target: bodyText, selection: { toString: () => '选中一段文字' } }),
      false
    )
    assert.equal(hasNonEmptySelection({ toString: () => 'a' }), true)
    assert.equal(hasNonEmptySelection({ toString: () => '' }), false)

    // 2. 拖动距离 >= 阈值（即使未产生选区）
    const t2 = createCardPointerGestureTracker()
    t2.onPointerDown({ button: 0, clientX: 100, clientY: 100, target: bodyText })
    t2.onPointerMove({ clientX: 100 + CARD_CLICK_DRAG_THRESHOLD_PX, clientY: 100 })
    assert.equal(
      t2.shouldOpenOnClick({ clientX: 100 + CARD_CLICK_DRAG_THRESHOLD_PX, clientY: 100, target: bodyText, selection: '' }),
      false
    )

    // 3. 拖出超过阈值又拖回原坐标松手（无选区）
    const t3 = createCardPointerGestureTracker()
    t3.onPointerDown({ button: 0, clientX: 100, clientY: 100, target: bodyText })
    t3.onPointerMove({ clientX: 130, clientY: 100 })
    t3.onPointerMove({ clientX: 100, clientY: 100 })
    assert.equal(t3.shouldOpenOnClick({ clientX: 100, clientY: 100, target: bodyText, selection: '' }), false)

    // 4. 在交互元素（如滑块/输入框）内按下、拖到卡片空白处松手
    const rsPanel = makeChild(card, { tag: 'div', classes: ['rs-panel'] })
    const slider = makeChild(rsPanel, { tag: 'div', classes: ['rs-slider'], dataset: { rsSlider: 'chat:drag-1' } })
    const t4 = createCardPointerGestureTracker()
    t4.onPointerDown({ button: 0, clientX: 60, clientY: 200, target: slider })
    assert.equal(t4.shouldOpenOnClick({ clientX: 62, clientY: 200, target: card, selection: '' }), false)

    // 5. 拖动状态消费完毕后，下一次普通点击应恢复正常打开
    t2.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: card })
    assert.equal(t2.shouldOpenOnClick({ clientX: 51, clientY: 50, target: card, selection: '' }), true)
  })

  test('键盘聚焦卡片自身时 Enter / Space 打开，焦点在内部交互控件时不触发卡片打开', () => {
    const card = makeClickableCard('chat:kbd-1')
    const innerBtn = makeChild(card, { tag: 'button', dataset: { action: 'complete' } })
    const innerTa = makeChild(card, { tag: 'textarea', dataset: { replyInput: 'chat:kbd-1' } })

    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', target: card }), 'chat:kbd-1')
    assert.equal(resolveCardOpenIdOnKeydown({ key: ' ', target: card }), 'chat:kbd-1')
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', metaKey: true, target: card }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', ctrlKey: true, target: card }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Escape', target: card }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', target: innerBtn }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: ' ', target: innerBtn }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', target: innerTa }), null)
  })

  test('点击任务步骤清单详情正文区域直达对话窗口，仅头部折叠按钮拦截且严守划选/全卡正文区一致性与光标规范 (item #418)', () => {
    const card = makeClickableCard('chat:steps-body-1')

    // 1. 完整构建 .task-steps-box：头部折叠触发器 .task-steps-toggle + 展开的步骤列表正文 .task-steps-list
    const stepsBox = makeChild(card, { tag: 'div', classes: ['task-steps-box', 'is-all-done', 'is-expanded'] })
    const stepsToggle = makeChild(stepsBox, {
      tag: 'button',
      classes: ['task-steps-toggle'],
      attrs: { type: 'button', 'aria-expanded': 'true' },
      dataset: { action: 'toggle-steps', id: 'chat:steps-body-1', defaultOpen: 'false' }
    })
    const stepsHead = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-head'] })
    const stepsHeadIco = makeChild(stepsHead, { tag: 'svg', classes: ['task-steps-ico'] })
    const stepsCount = makeChild(stepsHead, { tag: 'span', classes: ['task-steps-count'] })
    const stepsNum = makeChild(stepsCount, { tag: 'span', classes: ['task-steps-num'] })
    const stepsCurrent = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-current'] })
    const stepsRight = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-right'] })
    const stepsTrack = makeChild(stepsRight, { tag: 'span', classes: ['task-steps-track'] })
    const stepsFill = makeChild(stepsTrack, { tag: 'span', classes: ['task-steps-fill'] })
    const stepsChevron = makeChild(stepsRight, { tag: 'svg', classes: ['chevron-icon', 'task-steps-chevron'] })

    const stepsList = makeChild(stepsBox, { tag: 'ul', classes: ['task-steps-list'], attrs: { role: 'list' } })
    const stepRowDone = makeChild(stepsList, { tag: 'li', classes: ['task-step-row', 'is-done'] })
    const stepIcoDone = makeChild(stepRowDone, { tag: 'svg', classes: ['task-step-ico', 'is-done'] })
    const stepTitleDone = makeChild(stepRowDone, { tag: 'span', classes: ['task-step-title'] })
    const stepTextNodeLike = { parentElement: stepTitleDone }

    // 2. 展开后的步骤详情正文区（容器留白、列表、步骤行、状态图标、步骤标题与文本节点）全部放行，触发 card.open
    const openableStepTargets: Array<[string, unknown]> = [
      ['.task-steps-box 留白', stepsBox],
      ['.task-steps-list 列表容器', stepsList],
      ['.task-step-row 步骤行', stepRowDone],
      ['.task-step-ico 勾选图标', stepIcoDone],
      ['.task-step-title 步骤文案', stepTitleDone],
      ['步骤标题文本节点', stepTextNodeLike]
    ]
    for (const [label, target] of openableStepTargets) {
      assert.equal(isCardOpenInteractiveTarget(target), false, `${label} 应判定为非交互正文区`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 88, clientY: 140, target })
      tracker.onPointerMove({ clientX: 89, clientY: 141 })
      assert.deepEqual(
        tracker.resolveOpenTargetOnClick({ clientX: 89, clientY: 141, target, selection: '' }),
        { kind: 'card', id: 'chat:steps-body-1' },
        `点击 ${label} 必须直接切换打开所在卡片对应对话`
      )
    }

    // 3. 在步骤正文文本上拖拽划选、拖动超阈值或按修饰键不误触发打开
    const selTracker = createCardPointerGestureTracker()
    selTracker.onPointerDown({ button: 0, clientX: 80, clientY: 140, target: stepTitleDone })
    assert.equal(
      selTracker.resolveOpenTargetOnClick({
        clientX: 82,
        clientY: 140,
        target: stepTitleDone,
        selection: { toString: () => '检查运行环境并调度本轮路线' }
      }),
      null
    )
    const dragTracker = createCardPointerGestureTracker()
    dragTracker.onPointerDown({ button: 0, clientX: 80, clientY: 140, target: stepRowDone })
    dragTracker.onPointerMove({ clientX: 80 + CARD_CLICK_DRAG_THRESHOLD_PX, clientY: 140 })
    assert.equal(
      dragTracker.resolveOpenTargetOnClick({
        clientX: 80 + CARD_CLICK_DRAG_THRESHOLD_PX,
        clientY: 140,
        target: stepRowDone,
        selection: ''
      }),
      null
    )
    const metaTracker = createCardPointerGestureTracker()
    metaTracker.onPointerDown({ button: 0, clientX: 80, clientY: 140, target: stepTitleDone })
    assert.equal(
      metaTracker.resolveOpenTargetOnClick({
        clientX: 80,
        clientY: 140,
        target: stepTitleDone,
        metaKey: true,
        selection: ''
      }),
      null
    )

    // 4. 头部折叠/展开触发器及其所有内部节点仍严格拦截，不触发 card.open 且归属 toggle-steps
    const blockedHeaderTargets: Array<[string, MockEl]> = [
      ['.task-steps-toggle 按钮', stepsToggle],
      ['.task-steps-head', stepsHead],
      ['.task-steps-ico', stepsHeadIco],
      ['.task-steps-count', stepsCount],
      ['.task-steps-num', stepsNum],
      ['.task-steps-current', stepsCurrent],
      ['.task-steps-right', stepsRight],
      ['.task-steps-track', stepsTrack],
      ['.task-steps-fill', stepsFill],
      ['.task-steps-chevron', stepsChevron]
    ]
    for (const [label, el] of blockedHeaderTargets) {
      assert.equal(isCardOpenInteractiveTarget(el), true, `点击步骤头部 ${label} 必须保持拦截`)
      assert.equal(el.closest('[data-action]')?.dataset.action, 'toggle-steps')
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 40, clientY: 96, target: el })
      assert.equal(
        tracker.resolveOpenTargetOnClick({ clientX: 40, clientY: 96, target: el, selection: '' }),
        null,
        `点击步骤头部 ${label} 不得触发 card.open`
      )
    }

    // 5. 全卡片其余非交互正文区一致性：元信息行、问：提示词、进行中任务摘要、回复摘要正文非链接/非按钮区、中断详情横幅、搜索命中行
    const metaMain = makeChild(makeChild(card, { tag: 'div', classes: ['card-meta'] }), {
      tag: 'div',
      classes: ['card-meta-main']
    })
    const metaTime = makeChild(metaMain, { tag: 'span', classes: ['card-time', 'card-meta-time'] })
    const metaLeft = makeChild(metaMain, { tag: 'span', classes: ['card-meta-left'] })
    const promptEl = makeChild(card, { tag: 'div', classes: ['card-prompt', 'is-clamped'] })
    const promptPrefix = makeChild(promptEl, { tag: 'span', classes: ['card-prompt-prefix'] })
    const taskSummary = makeChild(card, { tag: 'div', classes: ['card-task-summary'] })
    const previewBox = makeChild(card, { tag: 'div', classes: ['preview-box'] })
    const previewInlineBody = makeChild(previewBox, { tag: 'div', classes: ['preview-inline-body'] })
    const previewFull = makeChild(previewBox, { tag: 'div', classes: ['preview-full', 'md-body'] })
    const previewParagraph = makeChild(previewFull, { tag: 'p' })
    const previewLink = makeChild(previewParagraph, { tag: 'a', classes: ['md-link'], attrs: { href: 'https://example.com' } })
    const previewExpandTail = makeChild(previewInlineBody, { tag: 'span', classes: ['inline-expand-tail'] })
    const previewExpandBtn = makeChild(previewExpandTail, {
      tag: 'button',
      classes: ['inline-expand-btn'],
      dataset: { action: 'toggle-detail', id: 'chat:steps-body-1' }
    })
    const interruptionBanner = makeChild(card, { tag: 'div', classes: ['interruption-detail-banner', 'is-danger'] })
    const interruptionText = makeChild(interruptionBanner, { tag: 'span', classes: ['interruption-detail-text'] })
    const searchHit = makeChild(card, { tag: 'div', classes: ['card-search-hit'] })
    const searchHitText = makeChild(searchHit, { tag: 'span', classes: ['card-search-hit-text'] })

    for (const [label, el] of [
      ['.card-meta-time', metaTime],
      ['.card-meta-left', metaLeft],
      ['.card-prompt', promptEl],
      ['.card-prompt-prefix', promptPrefix],
      ['.card-task-summary', taskSummary],
      ['.preview-box 容器', previewBox],
      ['.preview-inline-body 摘要正文', previewInlineBody],
      ['.preview-full 段落正文', previewParagraph],
      ['.interruption-detail-banner', interruptionBanner],
      ['.interruption-detail-text', interruptionText],
      ['.card-search-hit-text', searchHitText]
    ] as const) {
      assert.equal(isCardOpenInteractiveTarget(el), false, `${label} 应判定为可点击正文区`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 60, clientY: 180, target: el })
      assert.deepEqual(
        tracker.resolveOpenTargetOnClick({ clientX: 60, clientY: 180, target: el, selection: '' }),
        { kind: 'card', id: 'chat:steps-body-1' }
      )
    }
    // 正文区内部的链接与「展开全部 / 收起」按钮仍严格拦截
    assert.equal(isCardOpenInteractiveTarget(previewLink), true)
    assert.equal(isCardOpenInteractiveTarget(previewExpandTail), true)
    assert.equal(isCardOpenInteractiveTarget(previewExpandBtn), true)

    // 6. CSS 光标规范门禁：可点击卡片的步骤正文区继承卡片光标（非当前卡 pointer、当前激活卡 default 禁止手型光标），折叠头保持 pointer
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    assert.equal(
      cssSrc.includes('.card.is-clickable .task-steps-box,'),
      false,
      '.card.is-clickable .task-steps-box 不得强制覆盖 cursor: default'
    )
    assert.ok(
      cssSrc.includes('.card.is-clickable .task-steps-box .task-steps-list,\n.card.is-clickable .task-steps-box .task-step-row,'),
      '可点击卡片内步骤正文列表与步骤行必须 cursor: inherit 以跟随非当前卡 pointer / 当前卡 default'
    )
    assert.ok(cssSrc.includes('.card.is-clickable { cursor: pointer; }'))
    assert.ok(cssSrc.includes('.card.is-clickable.is-current { cursor: default; }'))
  })
})

describe('ui/cardOpenInteraction — 待审卡片不再渲染查看按钮且剩余按钮均分宽度', () => {
  test('普通待处理卡（含未读/已读/离线补回卡/旧回合快照卡）：常驻内联回复框 + 统一 2 枚大按钮（✓ 完成 + 发送）与最右单个暂缓按钮，彻底移除未读卡多余「已读」按钮且未读/已读切换 0 跳动', () => {
    const html = renderReviewCardActionRow(
      { id: 'chat:normal', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false }
    )
    assert.equal(html.includes('data-action="open"'), false)
    assert.equal(html.includes('>查看<'), false)
    assert.equal(html.includes('data-action="open-reply"'), false)
    assert.equal(html.includes('data-action="close-reply"'), false)
    assert.equal(html.includes('reply-shortcut-hint'), false)
    assert.equal(html.includes('reply-side-stack'), false)
    assert.equal(html.includes('reply-stack-btn'), false)
    assert.equal(html.includes('data-action="quote"'), false)
    assert.equal(html.includes('is-unread-bar'), false)
    assert.equal(html.includes('data-action="mark-read"'), false)
    assert.equal(html.includes('reply-mark-read-btn'), false)
    assert.ok(html.includes('class="reply-box reply-box-direct"'))
    assert.ok(html.includes('class="reply-direct-bar"'))
    assert.ok(html.includes('data-reply-input="chat:normal"'))
    assert.ok(html.includes('data-reply-direct="1"'))
    assert.ok(html.includes('data-action="complete"'))
    assert.ok(html.includes('data-action="submit-reply"'))
    assert.ok(html.includes('data-reply-submit="chat:normal"'))
    assert.ok(html.includes('disabled>Send</button>') || html.includes('disabled>发送</button>'))
    assert.ok(html.includes('class="icon-btn reply-snooze-btn"'))
    assert.equal((html.match(/data-action="snooze"/g) ?? []).length, 1)
    // Order: complete -> submit-reply -> single snooze (right)
    const idxComplete = html.indexOf('data-action="complete"')
    const idxSubmit = html.indexOf('data-action="submit-reply"')
    const idxSnooze = html.indexOf('data-action="snooze"')
    assert.ok(idxComplete < idxSubmit && idxSubmit < idxSnooze)

    // Unread & read-pending render identical footer markup -> strictly 0px height/layout shift on card.open auto-read
    const readPendingHtml = renderReviewCardActionRow(
      { id: 'chat:normal', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, isReadPending: true }
    )
    assert.equal(readPendingHtml, html, 'unread and read-pending footer markup must match identically for 0px shift')

    // Current card renders the exact same clean single snooze button on the right (no quote in footer)
    const currentHtml = renderReviewCardActionRow(
      { id: 'chat:current', needsDecision: false },
      { isCurrent: true, busy: false, hasPendingQuestions: false, hasInterruption: false }
    )
    assert.equal(currentHtml.includes('reply-side-stack'), false)
    assert.equal(currentHtml.includes('data-action="quote"'), false)
    assert.equal(currentHtml.includes('data-action="mark-read"'), false)
    assert.ok(currentHtml.includes('class="icon-btn reply-snooze-btn"'))
    assert.equal((currentHtml.match(/data-action="snooze"/g) ?? []).length, 1)
  })

  test('中断待处理卡：单一继续（无下拉箭头）+ 切换额度/切换模型直开弹窗 + 完成 + 回复（未读卡不渲染多余「已读」按钮）', () => {
    const quotaCard = { id: 'chat:quota', resumeSwitch: 'relay' as const, interruption: { kind: 'quota' as const, label: '配额不足' } }
    const resumeHtml = renderSplitResume(quotaCard, { busy: false, resuming: false })
    const switchHtml = renderModelSwitchButton(quotaCard, { busy: false, open: false, locale: 'zh' })
    const html = renderReviewCardActionRow(
      { id: 'chat:quota', needsDecision: false },
      {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: false,
        resumeButtonHtml: resumeHtml,
        quotaSwitchHtml: switchHtml
      }
    )
    assert.equal(html.includes('data-action="open"'), false)
    assert.equal(html.includes('>查看<'), false)
    assert.equal(html.includes('split-btn'), false)
    assert.equal(html.includes('split-caret'), false)
    assert.equal(html.includes('data-action="mark-read"'), false)
    assert.ok(html.includes('btn-grid cols-quota'))
    assert.ok(html.includes('data-action="resume"'))
    assert.ok(html.includes('data-action="rs-toggle"'))
    assert.ok(html.includes('切换额度并继续'))
    assert.ok(html.includes('data-action="complete"'))
    assert.ok(html.includes('data-action="open-reply"'))
    assert.equal((html.match(/data-action="complete"/g) ?? []).length, 1)

    // Unread & read-pending interrupted cards share identical action row markup for 0px shift
    const readInterruptedHtml = renderReviewCardActionRow(
      { id: 'chat:quota', needsDecision: false },
      {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: true,
        resumeButtonHtml: resumeHtml,
        quotaSwitchHtml: switchHtml
      }
    )
    assert.equal(readInterruptedHtml, html)

    // Done card footer also exposes single Continue + direct switch button (no split dropdown)
    const doneFooter = renderDoneCardFooter(
      { id: 'chat:quota', isTurnSnapshot: false, interruption: { kind: 'quota', label: '配额不足' } },
      { busy: false, resumeButtonHtml: resumeHtml, quotaSwitchHtml: switchHtml }
    )
    assert.ok(doneFooter.includes('data-action="resume"'))
    assert.ok(doneFooter.includes('data-action="rs-toggle"'))
    assert.ok(doneFooter.includes('切换额度并继续'))
    assert.equal(doneFooter.includes('split-caret'), false)
  })

  test('Needs you 拍板卡底部与自定义回复区包含紧凑暂缓和标记完成按钮（无查看对话按钮，双语零漏键）', () => {
    const enHtml = renderNeedsYouCardFooter('item:42', { busy: false, locale: 'en' })
    assert.equal(enHtml.includes('data-action="open"'), false)
    assert.equal(enHtml.includes('查看对话'), false)
    assert.ok(enHtml.includes('btn-grid cols-1'))
    assert.ok(enHtml.includes('data-action="open-reply"'))
    assert.ok(enHtml.includes('>Custom Reply</button>'))
    assert.ok(enHtml.includes('data-action="snooze"'))
    assert.ok(enHtml.includes('>Snooze<'))
    assert.ok(enHtml.includes('data-action="complete"'))
    assert.ok(enHtml.includes('>Mark Done<'))

    const zhHtml = renderNeedsYouCardFooter('item:42', { busy: false, locale: 'zh' })
    assert.ok(zhHtml.includes('>暂缓<'))
    assert.ok(zhHtml.includes('>标记完成<'))

    const composerRow = renderNeedsYouComposerTriageRow('item:42', { busy: false, locale: 'zh' })
    assert.ok(composerRow.includes('needs-you-composer-triage'))
    assert.ok(composerRow.includes('data-action="snooze"'))
    assert.ok(composerRow.includes('data-action="complete"'))
  })

  test('待拍板待审卡（含 pendingQuestions / needsDecision）即便 isCurrent=true 也保持跳转按钮可点击', () => {
    const pqHtml = renderReviewCardActionRow(
      { id: 'chat:pq-1', needsDecision: true },
      { isCurrent: true, busy: false, hasPendingQuestions: true, hasInterruption: false }
    )
    assert.ok(pqHtml.includes('data-action="open"'))
    assert.ok(pqHtml.includes('>Open Chat to Answer →</button>'))
    assert.equal(pqHtml.includes('disabled'), false)
    assert.equal(pqHtml.includes('当前窗口'), false)

    const ndHtml = renderReviewCardActionRow(
      { id: 'chat:nd-1', needsDecision: true },
      { isCurrent: true, busy: false, hasPendingQuestions: false, hasInterruption: false }
    )
    assert.ok(ndHtml.includes('data-action="open"'))
    assert.ok(ndHtml.includes('>Open</button>'))
    assert.equal(ndHtml.includes('disabled'), false)
    assert.equal(ndHtml.includes('当前窗口'), false)
  })

  test('panel.ts 不变量：待审卡片（普通 / 中断 / Needs you）均复用 renderWorkingCardOpenAttrs 且不渲染查看按钮', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1. renderNeedsYouCard 与 renderReviewCard 都不含「查看对话」或「查看」按钮
    const needsYouStart = panelSrc.indexOf('function renderNeedsYouCard(')
    const needsYouEnd = panelSrc.indexOf('function renderReplyPreviewBlock(')
    const needsYouBody = panelSrc.slice(needsYouStart, needsYouEnd)
    assert.ok(needsYouBody.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.ok(needsYouBody.includes("'is-clickable'"))
    assert.equal(needsYouBody.includes('查看对话'), false)
    assert.equal(needsYouBody.includes('renderCardOpenButton'), false)

    const reviewStart = panelSrc.indexOf('function renderReviewCard(')
    const reviewEnd = panelSrc.indexOf('function renderWorkingCard(')
    const reviewBody = panelSrc.slice(reviewStart, reviewEnd)
    assert.ok(reviewBody.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.ok(reviewBody.includes("const classes = ['card', 'is-clickable']"))
    assert.equal(reviewBody.includes("'查看'"), false)
    assert.equal(reviewBody.includes('renderCardOpenButton'), false)

    // 2. renderWorkingCard、renderReviewCard、renderNeedsYouCard、renderSnoozedCard、renderDoneCard 共 5 处复用 renderWorkingCardOpenAttrs
    const openAttrCalls = (panelSrc.match(/\$\{renderWorkingCardOpenAttrs\(card\.id, isCurrent\)\}/g) ?? []).length
    assert.equal(openAttrCalls, 5)

    // 3. v0.10.2 全 Tab 统一移除「当前 / Active」文字胶囊，统一输出 `is-current` 翠绿聚焦高亮（含暂缓与已完成），且非当前会话显示引用按钮
    assert.equal(needsYouBody.includes("card.badge.current"), false)
    assert.equal(reviewBody.includes("card.badge.current"), false)
    const workingStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workingBody = panelSrc.slice(workingStart, workingEnd)
    assert.equal(workingBody.includes("card.badge.current"), false)
    assert.ok(workingBody.includes("if (isCurrent) classes.push('is-current')"))

    const snoozedStart = panelSrc.indexOf('function renderSnoozedCard(')
    const snoozedEnd = panelSrc.indexOf('function renderDoneCard(')
    const snoozedBody = panelSrc.slice(snoozedStart, snoozedEnd)
    assert.ok(snoozedBody.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.ok(snoozedBody.includes("'is-clickable'"))
    assert.equal(snoozedBody.includes("'查看'"), false)
    assert.equal(snoozedBody.includes('renderCardOpenButton'), false)
    assert.equal(snoozedBody.includes("card.badge.current"), false)
    assert.ok(snoozedBody.includes("if (isCurrent) classes.push('is-current')"))
    assert.ok(snoozedBody.includes('renderSnoozedCardActionRow(card, { busy })'))

    const doneStart = panelSrc.indexOf('function renderDoneCard(')
    const doneEnd = panelSrc.indexOf('function renderArchivedCardsList(')
    const doneBody = panelSrc.slice(doneStart, doneEnd)
    assert.ok(doneBody.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.ok(doneBody.includes("const classes = ['card', 'is-clickable']"))
    assert.equal(doneBody.includes("'查看'"), false)
    assert.equal(doneBody.includes('renderCardOpenButton'), false)
    assert.equal(doneBody.includes('>完成<'), false)
    assert.equal(doneBody.includes("card.badge.current"), false)
    assert.ok(doneBody.includes("if (isCurrent) classes.push('is-current')"))
    assert.ok(doneBody.includes('renderDoneHeaderActions(card, { busy })'))
    assert.ok(doneBody.includes('renderDoneCardFooter(card,'))

    // 4. CSS 保证右上角双图标按钮同尺寸 28x28px 且有明确间距
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const headActionsRule = cssSrc.match(/\.card-head-actions\s*\{[\s\S]*?\}/)
    assert.ok(headActionsRule, 'expected .card-head-actions CSS rule')
    assert.ok(headActionsRule[0].includes('gap: 6px;'))
    assert.ok(headActionsRule[0].includes('flex-shrink: 0;'))
    const headIconRule = cssSrc.match(/\.card-head-icon-btn\s*\{[\s\S]*?\}/)
    assert.ok(headIconRule, 'expected .card-head-icon-btn CSS rule')
    assert.equal(headIconRule[0].includes('width: 28px;'), true)
    assert.ok(headIconRule[0].includes('height: 28px;'))
  })

  test('v0.10.2 全 Tab 彻底移除「当前」文字微标，当前激活态统一用柔和翠绿边框高亮并隐藏自身引用按钮，且「标记为未读」改用 mail-unread 信封图标', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const runningSrc = readFileSync(path.join(uiDir, 'runningGrouping.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. 全项目渲染入口零「当前」文字胶囊，当前会话自动隐藏引用按钮，非当前会话保留引用按钮
    assert.equal(panelSrc.includes('card-current-badge'), false, 'panel.ts must not render card-current-badge text pill')
    assert.equal(runningSrc.includes('subtask-current-badge'), false, 'runningGrouping.ts must not render subtask-current-badge text pill')
    assert.equal(cssSrc.includes('.badge.card-current-badge'), false)
    assert.equal(cssSrc.includes('.subtask-current-badge'), false)

    // 2. 所有卡片顶行保持 22x20 幽灵引用按钮规范（0px 垂直位移）
    const quoteBtnRule = cssSrc.match(/\.card-quote-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(quoteBtnRule.includes('width: 22px;'), '.card-quote-btn must shrink to compact 22px ghost icon')
    assert.ok(quoteBtnRule.includes('height: 20px;'), '.card-quote-btn must lock height to 20px')
    assert.ok(quoteBtnRule.includes('min-height: 20px;'))
    assert.ok(quoteBtnRule.includes('max-height: 20px;'))
    assert.ok(quoteBtnRule.includes('border: 1px solid transparent;'))
    assert.ok(quoteBtnRule.includes('background: transparent;'))
    assert.ok(quoteBtnRule.includes('justify-content: center;'))
    assert.ok(quoteBtnRule.includes('border-radius: 5px;'))
    assert.ok(quoteBtnRule.includes('box-sizing: border-box;'))

    // 3. 已读待操作、暂缓与已归档激活态均使用统一柔和翠绿令牌，不被 .is-read-pending 覆盖
    assert.ok(cssSrc.includes('.card.is-read-pending:not(.is-current) {'))
    assert.ok(cssSrc.includes('html.dark .card.is-read-pending:not(.is-current) {'))
    const archivedCurrentRule = cssSrc.match(/\.archived-item\.is-current\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(archivedCurrentRule.includes('var(--active-emerald-border)'))
    assert.ok(archivedCurrentRule.includes('var(--active-emerald-bg)'))

    // 4. 「标记为未读」使用带右上角实心未读圆点的 mail-unread 信封 SVG 图标 + 高对比度 hover tooltip
    const zhUnreadBtn = renderMarkUnreadIconButton('chat:read-1', { locale: 'zh' })
    const enUnreadBtn = renderMarkUnreadIconButton('chat:read-1', { locale: 'en' })
    for (const [html, tip] of [
      [zhUnreadBtn, '标记为未读'],
      [enUnreadBtn, 'Mark as unread']
    ] as const) {
      assert.ok(html.includes('data-action="mark-unread"'))
      assert.ok(html.includes(`data-hover-tooltip="${tip}"`))
      assert.ok(html.includes(`title="${tip}"`))
      assert.ok(html.includes(`aria-label="${tip}"`))
      assert.ok(html.includes('<svg viewBox="0 0 16 16"'))
      assert.ok(html.includes('class="mail-unread-dot"'))
      assert.equal(html.includes('M8 2v1.6M8 12.4V14'), false, 'old crosshair/target icon must be removed')
    }
    const unreadBtnSvgRule = cssSrc.match(/\.card-mark-unread-btn svg\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(unreadBtnSvgRule.includes('width: 14px;'))
    assert.ok(unreadBtnSvgRule.includes('height: 14px;'))
    assert.ok(unreadBtnSvgRule.includes('stroke-width: 1.5;'))
    const unreadDotRule = cssSrc.match(/\.card-mark-unread-btn svg \.mail-unread-dot\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(unreadDotRule.includes('fill: currentColor;'))
    assert.ok(unreadDotRule.includes('stroke: none;'))
  })
})

describe('ui/cardOpenInteraction — 已完成与暂缓卡片按钮精简', () => {
  test('已完成归档与移回待审小图标按钮：同尺寸图标、悬停提示与 aria-label，不触发打开', () => {
    const archHtml = renderDoneArchiveIconButton('turn:chat-1:fp-1', { busy: false })
    assert.ok(archHtml.includes('class="icon-btn card-head-icon-btn card-archive-btn"'))
    assert.ok(archHtml.includes('data-action="archive"'))
    assert.ok(archHtml.includes('data-id="turn:chat-1:fp-1"'))
    assert.ok(archHtml.includes('title="Archive"'))
    assert.ok(archHtml.includes('aria-label="Archive"'))
    assert.ok(archHtml.includes('<svg viewBox="0 0 16 16"'))
    assert.equal(archHtml.includes('>完成<'), false)
    assert.equal(archHtml.includes('>查看<'), false)

    const reopenHtml = renderDoneReopenIconButton('chat:done-1', { busy: false })
    assert.ok(reopenHtml.includes('class="icon-btn card-head-icon-btn card-reopen-btn"'))
    assert.ok(reopenHtml.includes('data-action="reopen"'))
    assert.ok(reopenHtml.includes('data-id="chat:done-1"'))
    assert.ok(reopenHtml.includes('title="Move to Pending"'))
    assert.ok(reopenHtml.includes('aria-label="Move to Pending"'))
    assert.ok(reopenHtml.includes('<svg viewBox="0 0 16 16"'))

    const busyReopen = renderDoneReopenIconButton('chat:done-1', { busy: true })
    const busyArch = renderDoneArchiveIconButton('chat:done-1', { busy: true })
    assert.ok(busyReopen.includes(' disabled>'))
    assert.ok(busyArch.includes(' disabled>'))
  })

  test('已完成右上角动作组合：普通已完成卡渲染移回待审+归档两颗图标，旧回合卡仅渲染归档图标', () => {
    const normalHead = renderDoneHeaderActions({ id: 'chat:done-normal', isTurnSnapshot: false }, { busy: false })
    assert.ok(normalHead.includes('class="card-head-actions"'))
    assert.ok(normalHead.includes('data-action="reopen"'))
    assert.ok(normalHead.includes('data-action="archive"'))
    assert.ok(normalHead.indexOf('data-action="reopen"') < normalHead.indexOf('data-action="archive"'))

    const turnHead = renderDoneHeaderActions({ id: 'turn:chat-1:fp-1', isTurnSnapshot: true }, { busy: false })
    assert.ok(turnHead.includes('class="card-head-actions"'))
    assert.equal(turnHead.includes('data-action="reopen"'), false)
    assert.ok(turnHead.includes('data-action="archive"'))
  })

  test('已完成旧回合卡与普通已完成卡底部均无按钮行（无查看、无完成、无底部移回待审）', () => {
    const turnFooter = renderDoneCardFooter(
      { id: 'turn:chat-1:fp-1', isTurnSnapshot: true },
      { busy: false }
    )
    assert.equal(turnFooter, '')

    const normalFooter = renderDoneCardFooter(
      { id: 'chat:done-normal', isTurnSnapshot: false },
      { busy: false }
    )
    assert.equal(normalFooter, '')
  })

  test('暂缓卡底部只留「唤醒」和「标记为已完成」两颗平分宽度按钮，不再渲染「查看」', () => {
    const html = renderSnoozedCardActionRow({ id: 'chat:snoozed-1' }, { busy: false })
    assert.ok(html.includes('btn-grid cols-2'))
    assert.ok(html.includes('data-action="unsnooze"'))
    assert.ok(html.includes('>Wake</button>'))
    assert.ok(html.includes('data-action="complete"'))
    assert.ok(html.includes('>Mark Done</button>'))
    assert.equal(html.includes('data-action="open"'), false)
    assert.equal(html.includes('>查看<'), false)
    assert.equal(html.includes('cols-3'), false)
  })

  test('命令行微徽标 (.cli-badge) 在平铺卡片标题与归组子行内均为静态非拦截展示，点击正常跳转打开', () => {
    const flatCliCard = makeClickableCard('term:flat-cli-1')
    const cardTitle = makeChild(flatCliCard, { tag: 'div', classes: ['card-title'] })
    const titleText = makeChild(cardTitle, { tag: 'span', classes: ['title-text'] })
    const cardCliBadge = makeChild(titleText, {
      tag: 'span',
      classes: ['cli-badge', 'is-card-title'],
      dataset: { cliBadge: '1' }
    })
    const cardCliGlyph = makeChild(cardCliBadge, { tag: 'span', classes: ['cli-badge-glyph'] })

    // 平铺卡片标题里的 CLI 徽标不得阻断卡片点击打开
    assert.equal(isCardOpenInteractiveTarget(cardCliBadge), false)
    assert.equal(isCardOpenInteractiveTarget(cardCliGlyph), false)
    const tracker = createCardPointerGestureTracker()
    tracker.onPointerDown({ button: 0, clientX: 24, clientY: 30, target: cardCliBadge })
    assert.equal(
      tracker.shouldOpenOnClick({ clientX: 24, clientY: 30, target: cardCliGlyph, selection: '' }),
      true
    )

    // 归组子行里的 CLI 徽标位于 .subtask-block[data-subtask-open] 内，点击直达该子任务且不误触发父卡
    const parentCard = makeClickableCard('chat:parent-1')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-1' }
    })
    const row = makeChild(drawer, {
      tag: 'div',
      classes: ['subtask-tree-row'],
      dataset: { subtaskRow: '1' }
    })
    const block = makeChild(row, {
      tag: 'div',
      classes: ['subtask-block', 'is-clickable'],
      attrs: { role: 'button', tabindex: '0' },
      dataset: { subtaskOpen: 'term:sub-cli-1' }
    })
    const top = makeChild(block, { tag: 'div', classes: ['subtask-tree-top'] })
    const main = makeChild(top, {
      tag: 'div',
      classes: ['subtask-tree-main', 'has-steps-hit']
    })
    const line = makeChild(main, { tag: 'div', classes: ['subtask-tree-line'] })
    const openHead = makeChild(line, { tag: 'span', classes: ['subtask-open-head'] })
    const subCliBadge = makeChild(openHead, {
      tag: 'span',
      classes: ['cli-badge', 'is-subtask'],
      dataset: { cliBadge: '1' }
    })

    // 不误冒泡打开父卡，精准归属整块子任务 open
    assert.equal(isCardOpenInteractiveTarget(subCliBadge), true)
    assert.equal(isSubtaskOpenInteractiveTarget(subCliBadge, block), false)
    const subTracker = createCardPointerGestureTracker()
    subTracker.onPointerDown({ button: 0, clientX: 30, clientY: 20, target: subCliBadge })
    assert.deepEqual(
      subTracker.resolveOpenTargetOnClick({ clientX: 30, clientY: 20, target: subCliBadge, selection: '' }),
      { kind: 'subtask', id: 'term:sub-cli-1' }
    )
  })

  test('inline title rename pencil button and input never trigger card.open, and item cards stay read-only', () => {
    assert.equal(canRenameCardTitle({ kind: 'chat' }), true)
    assert.equal(canRenameCardTitle({ kind: 'terminal' }), true)
    assert.equal(canRenameCardTitle({ kind: 'item' }), false)

    const card = makeClickableCard('chat:rename-1')
    const titleWrap = makeChild(card, { tag: 'div', classes: ['card-title', 'has-rename-affordance'] })
    const editBtn = makeChild(titleWrap, {
      tag: 'button',
      classes: ['card-title-edit-btn'],
      dataset: { action: 'start-rename', id: 'chat:rename-1' }
    })
    const svg = makeChild(editBtn, { tag: 'svg' })
    const editWrap = makeChild(card, {
      tag: 'div',
      classes: ['card-title', 'is-editing'],
      dataset: { cardRenameWrap: 'chat:rename-1' }
    })
    const input = makeChild(editWrap, {
      tag: 'input',
      classes: ['card-title-input'],
      dataset: { renameInput: 'chat:rename-1' }
    })

    for (const target of [editBtn, svg, editWrap, input]) {
      assert.equal(isCardOpenInteractiveTarget(target), true)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 80, clientY: 20, target })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 80, clientY: 20, target, selection: '' }),
        false
      )
    }
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', target: input }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: ' ', target: editBtn }), null)
  })
})

describe('ui/cardOpenInteraction — 非阻塞未读/已读统一两按钮底栏（去冗余「已读」按钮）与阻塞决策卡置顶分层', () => {
  test('非阻塞未读卡与已读待操作卡统一渲染 2 枚大按钮（✓ 已完成 / ✓ Done + 发送 / Send）与右侧单个暂缓按钮，彻底移除未读卡「已读」大按钮', () => {
    const zhUnread = renderReviewCardActionRow(
      { id: 'chat:unread-1', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, isReadPending: false, locale: 'zh' }
    )
    assert.ok(zhUnread.includes('class="reply-direct-bar"'))
    assert.equal(zhUnread.includes('is-unread-bar'), false)
    assert.equal(zhUnread.includes('data-action="mark-read"'), false)
    assert.equal(zhUnread.includes('>已读</button>'), false)
    assert.ok(zhUnread.includes('class="btn btn-solid-success btn-mark-read reply-read-btn"'))
    assert.ok(zhUnread.includes('>✓ 已完成</button>'))
    assert.ok(zhUnread.includes('data-hover-tooltip="⌘/Ctrl + Enter 发送"'))
    assert.equal(zhUnread.includes('reply-shortcut-hint'), false)
    assert.ok(zhUnread.includes('data-reply-submit="chat:unread-1" title="⌘/Ctrl + Enter 发送" disabled'))
    assert.ok(zhUnread.includes('>发送</button>'))
    assert.equal(zhUnread.includes('data-action="quote"'), false)
    assert.equal(zhUnread.includes('reply-side-stack'), false)
    assert.ok(zhUnread.includes('class="icon-btn reply-snooze-btn"'))

    const zhReadPending = renderReviewCardActionRow(
      { id: 'chat:unread-1', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, isReadPending: true, locale: 'zh' }
    )
    assert.equal(zhReadPending, zhUnread, 'zh unread and read-pending footer markup must be identical for zero layout shift')

    const enUnread = renderReviewCardActionRow(
      { id: 'chat:read-1', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, isReadPending: false, locale: 'en' }
    )
    const enReadPending = renderReviewCardActionRow(
      { id: 'chat:read-1', needsDecision: false },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, isReadPending: true, locale: 'en' }
    )
    assert.equal(enUnread, enReadPending, 'en unread and read-pending footer markup must be identical for zero layout shift')
    assert.equal(enUnread.includes('data-action="mark-read"'), false)
    assert.ok(enReadPending.includes('class="btn btn-solid-success btn-mark-read reply-read-btn"'))
    assert.ok(enReadPending.includes('>✓ Done</button>'))
    assert.ok(enReadPending.includes('data-hover-tooltip="⌘/Ctrl + Enter to send"'))
    assert.ok(enReadPending.includes('data-reply-submit="chat:read-1" title="⌘/Ctrl + Enter to send" disabled'))
    assert.ok(enReadPending.includes('>Send</button>'))
    assert.equal(enReadPending.includes('data-action="quote"'), false)
    assert.ok(enReadPending.includes('class="icon-btn reply-snooze-btn"'))

    // Non-empty draft enables Send primary CTA and transitions Done button to secondary confirmation tone (both unread and read)
    for (const isReadPending of [false, true]) {
      const zhTyped = renderDirectReplyComposer('chat:unread-1', { draft: '继续补齐单测', busy: false, isReadPending, locale: 'zh' })
      assert.equal(hasNonEmptyReplyDraft('   \n\t '), false)
      assert.equal(hasNonEmptyReplyDraft('继续补齐单测'), true)
      assert.ok(zhTyped.includes('reply-read-btn is-secondary'))
      assert.equal(zhTyped.includes('btn-solid-success'), false)
      assert.equal(zhTyped.includes('disabled>发送</button>'), false)
      assert.ok(zhTyped.includes('继续补齐单测</textarea>'))
    }

    // Busy sending state disables textarea, snooze, done, and submit with localized sending label
    const zhBusy = renderDirectReplyComposer('chat:unread-1', { draft: 'hi', busy: true, isReadPending: false, locale: 'zh' })
    assert.ok(zhBusy.includes('>发送中…</button>'))
    assert.ok(zhBusy.includes('data-reply-submit="chat:unread-1" title="⌘/Ctrl + Enter 发送" disabled'))
    assert.ok(zhBusy.includes('data-action="snooze" data-id="chat:unread-1" data-hover-tooltip="暂缓" title="暂缓" aria-label="暂缓" disabled'))
    assert.ok(zhBusy.includes('data-reply-read="chat:unread-1"'))
    assert.ok(zhBusy.includes('disabled>✓ 已完成</button>'))

    // Narrow 3-column quota interruption row uniformly uses "✓ Done" / "✓ 完成" for both unread and read-pending (zero "Read" button)
    const enQuotaUnread = renderReviewCardActionRow(
      { id: 'chat:quota-1', needsDecision: false },
      {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: false,
        resumeButtonHtml: '<button class="btn">Continue</button>',
        quotaSwitchHtml: '<button class="btn">Switch quota</button>',
        locale: 'en'
      }
    )
    assert.ok(enQuotaUnread.includes('cols-quota'))
    assert.equal(enQuotaUnread.includes('data-action="mark-read"'), false)
    assert.equal(enQuotaUnread.includes('>Read</button>'), false)
    assert.ok(enQuotaUnread.includes('data-action="complete"'))
    assert.ok(enQuotaUnread.includes('>✓ Done</button>'))

    const enQuotaRead = renderReviewCardActionRow(
      { id: 'chat:quota-1', needsDecision: false },
      {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: true,
        resumeButtonHtml: '<button class="btn">Continue</button>',
        quotaSwitchHtml: '<button class="btn">Switch quota</button>',
        locale: 'en'
      }
    )
    assert.equal(enQuotaUnread, enQuotaRead)

    // Generic non-quota interruption unread card also renders ✓ 已完成 / ✓ Done directly (no mark-read button)
    const zhNetUnread = renderReviewCardActionRow(
      { id: 'chat:net-1', needsDecision: false },
      {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: false,
        resumeButtonHtml: '<button class="btn">继续</button>',
        locale: 'zh'
      }
    )
    assert.equal(zhNetUnread.includes('data-action="mark-read"'), false)
    assert.ok(zhNetUnread.includes('data-action="complete"'))
    assert.ok(zhNetUnread.includes('>✓ 已完成</button>'))
    assert.ok(zhNetUnread.includes('data-action="open-reply"'))
  })

  test('阻塞决策卡（Needs you / needsDecision）保留决策操作与「待决策」角标，绝不误改为「已读」，且在未读列表中置顶', () => {
    // 1. Blocking session cards keep red decision/answer primary buttons, never "已读" / "Mark read"
    const zhBlocked = renderReviewCardActionRow(
      { id: 'chat:blocked-1', needsDecision: true },
      { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false, locale: 'zh' }
    )
    assert.ok(zhBlocked.includes('btn-solid-danger'))
    assert.ok(zhBlocked.includes('>去处理</button>'))
    assert.equal(zhBlocked.includes('已读'), false)

    const zhPendingQ = renderReviewCardActionRow(
      { id: 'chat:pq-zh', needsDecision: true },
      { isCurrent: false, busy: false, hasPendingQuestions: true, hasInterruption: false, locale: 'zh' }
    )
    assert.ok(zhPendingQ.includes('>去对话选择回答 →</button>'))
    assert.equal(zhPendingQ.includes('已读'), false)

    // 2. prioritizeBlockingReviewCards pins blocking decision items & sessions ahead of normal unread replies
    //    while preserving newest-first arrival order within each tier
    const mixed = [
      { id: 'chat:unread-newest', kind: 'chat' as const, needsDecision: false },
      { id: 'item:200', kind: 'item' as const, needsDecision: true },
      { id: 'chat:unread-older', kind: 'chat' as const, needsDecision: false },
      { id: 'chat:blocked-waiting', kind: 'chat' as const, needsDecision: true },
      { id: 'item:100', kind: 'item' as const, needsDecision: true }
    ]
    assert.equal(isBlockingReviewCard(mixed[0]), false)
    assert.equal(isBlockingReviewCard(mixed[1]), true)
    assert.equal(isBlockingReviewCard(mixed[3]), true)

    const ordered = prioritizeBlockingReviewCards(mixed)
    assert.deepEqual(
      ordered.map((c) => c.id),
      ['item:200', 'chat:blocked-waiting', 'item:100', 'chat:unread-newest', 'chat:unread-older']
    )

    // 3. panel.ts & app.css wiring guarantees: blocking priority, decision badge class, Pending sub-filter bar & NEW badge CSS
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    assert.ok(panelSrc.includes('prioritizeBlockingReviewCards(reviewCards)'))
    assert.equal(panelSrc.includes('review-section-head'), false, 'Pending tab must not split cards into top/bottom section headers')
    assert.ok(panelSrc.includes('renderPendingSubbar'))
    assert.ok(panelSrc.includes('card-unread-new-badge'))
    assert.ok(panelSrc.includes('card-decision-badge'))
    assert.ok(cssSrc.includes('.btn-mark-read {'))
    assert.equal(cssSrc.includes('.reply-mark-read-btn'), false, 'unused unread Read button CSS must be removed')
    assert.equal(cssSrc.includes('.is-unread-bar'), false, 'unused 3-button unread bar CSS must be removed')
    assert.ok(cssSrc.includes('.pending-subbar {'))
    assert.ok(cssSrc.includes('.card-unread-new-badge {'))
    assert.ok(cssSrc.includes('.badge.card-decision-badge {'))
  })
})

describe('ui/cardOpenInteraction — 整块子节点点击直达、冒泡隔离与独立控件/划选/静态节点保护 (v0.9.8)', () => {
  function buildSubtaskBlockFixture(
    parent: MockEl,
    subtaskId: string | null,
    opts?: { withFailedControls?: boolean }
  ) {
    const row = makeChild(parent, {
      tag: 'div',
      classes: ['subtask-tree-row'],
      dataset: { subtaskRow: '1' }
    })
    const block = makeChild(row, {
      tag: 'div',
      classes: subtaskId ? ['subtask-block', 'is-clickable'] : ['subtask-block'],
      attrs: subtaskId ? { role: 'button', tabindex: '0' } : {},
      dataset: subtaskId ? { subtaskOpen: subtaskId } : {}
    })
    const top = makeChild(block, { tag: 'div', classes: ['subtask-tree-top'] })
    const main = makeChild(top, { tag: 'div', classes: ['subtask-tree-main', 'has-steps-hit'] })
    const line = makeChild(main, { tag: 'div', classes: ['subtask-tree-line'] })
    const openHead = makeChild(line, { tag: 'span', classes: ['subtask-open-head'] })
    const roleBadge = makeChild(openHead, { tag: 'span', classes: ['subtask-role-badge', 'is-bot'] })
    const nameEl = makeChild(openHead, { tag: 'span', classes: ['subtask-name'] })
    const stepsHit = makeChild(line, {
      tag: 'button',
      classes: ['subtask-steps-hit', 'is-info-only', 'is-expanded'],
      dataset: { action: 'toggle-subtask-detail', id: subtaskId ?? '' }
    })
    const stepsBtn = makeChild(stepsHit, { tag: 'span', classes: ['subtask-steps', 'subtask-steps-btn'] })
    const stepsLabel = makeChild(stepsBtn, { tag: 'span' })
    const durEl = makeChild(line, { tag: 'span', classes: ['subtask-dur'] })
    const currentBadge = makeChild(line, { tag: 'span', classes: ['subtask-current-badge'] })
    const quoteBtn = makeChild(top, {
      tag: 'button',
      classes: ['subtask-quote-btn'],
      dataset: { action: 'quote', quoteBtn: '1', id: subtaskId ?? '' }
    })
    const quoteBox = makeChild(quoteBtn, { tag: 'span', classes: ['subtask-quote-box'] })
    const quoteSvg = makeChild(quoteBox, { tag: 'svg' })

    const detailPanel = makeChild(block, {
      tag: 'div',
      classes: ['subtask-detail-panel'],
      dataset: subtaskId ? { subtaskDetail: subtaskId } : {}
    })
    const detailSteps = makeChild(detailPanel, { tag: 'div', classes: ['subtask-detail-steps'] })
    const detailStepsList = makeChild(detailSteps, { tag: 'ul', classes: ['task-steps-list', 'subtask-detail-steps-list'] })
    const detailStepRow = makeChild(detailStepsList, { tag: 'li', classes: ['task-step-row', 'is-in_progress'] })
    const detailStepTitle = makeChild(detailStepRow, { tag: 'span', classes: ['task-step-title'] })
    const promptBox = makeChild(detailPanel, { tag: 'div', classes: ['subtask-detail-prompt'] })
    const promptPrefix = makeChild(promptBox, { tag: 'span', classes: ['subtask-detail-prompt-prefix'] })
    const promptTextNodeLike = { parentElement: promptBox }
    const innerLink = makeChild(promptBox, { tag: 'a', classes: ['md-link'], attrs: { href: 'https://example.com' } })
    const innerInput = makeChild(detailPanel, { tag: 'input' })

    const resumeBtn = opts?.withFailedControls
      ? makeChild(
          makeChild(top, { tag: 'div', classes: ['subtask-actions'] }),
          { tag: 'button', classes: ['subtask-resume-btn'], dataset: { action: 'resume', id: subtaskId ?? '' } }
        )
      : null
    const caretBtn = opts?.withFailedControls
      ? makeChild(
          makeChild(detailPanel, { tag: 'div', classes: ['subtask-detail-actions'] }),
          { tag: 'button', classes: ['subtask-switch-btn'], dataset: { action: 'rs-toggle', id: subtaskId ?? '' } }
        )
      : null

    return {
      row,
      block,
      top,
      main,
      line,
      openHead,
      roleBadge,
      nameEl,
      stepsHit,
      stepsBtn,
      stepsLabel,
      durEl,
      currentBadge,
      quoteBtn,
      quoteBox,
      quoteSvg,
      detailPanel,
      detailSteps,
      detailStepsList,
      detailStepRow,
      detailStepTitle,
      promptBox,
      promptPrefix,
      promptTextNodeLike,
      innerLink,
      innerInput,
      resumeBtn,
      caretBtn
    }
  }

  test('点击子 Bot / 子任务 / 子 Workflow 的摘要正文、空白区、耗时区与步骤清单均精准直达子会话，绝不触发父卡', () => {
    const parentCard = makeClickableCard('chat:parent-main')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-main' }
    })

    for (const subtaskId of ['chat:sub-bot-coordbot', 'term:sub-worker-1', 'chat:sub-workflow-2']) {
      const f = buildSubtaskBlockFixture(drawer, subtaskId)
      const clickableZones: Array<[string, unknown]> = [
        ['整块容器空白区 .subtask-block', f.block],
        ['首行右侧空白 .subtask-tree-top', f.top],
        ['首行主区域 .subtask-tree-main', f.main],
        ['首行标题右侧空白 .subtask-open-head', f.openHead],
        ['角色徽标 Bot', f.roleBadge],
        ['标题文字', f.nameEl],
        ['耗时区 4分钟', f.durEl],
        ['当前微标', f.currentBadge],
        ['展开摘要空白区 .subtask-detail-panel', f.detailPanel],
        ['「任务：」前缀', f.promptPrefix],
        ['「任务：…」摘要正文', f.promptBox],
        ['正文文本节点', f.promptTextNodeLike],
        ['步骤进度区域', f.detailSteps],
        ['步骤列表项', f.detailStepRow],
        ['步骤标题文字', f.detailStepTitle]
      ]

      for (const [label, target] of clickableZones) {
        assert.equal(
          isCardOpenInteractiveTarget(target),
          true,
          `${label} 必须保持在父卡拦截白名单内，绝不冒泡触发父卡`
        )
        const tracker = createCardPointerGestureTracker()
        tracker.onPointerDown({ button: 0, clientX: 80, clientY: 120, target })
        tracker.onPointerMove({ clientX: 81, clientY: 121 })
        assert.deepEqual(
          tracker.resolveOpenTargetOnClick({ clientX: 81, clientY: 121, target, selection: '' }),
          { kind: 'subtask', id: subtaskId },
          `点击 ${subtaskId} 的 ${label} 必须精准切到该子会话`
        )
      }
    }

    // 点击父卡自身标题依然打开父卡
    const parentTitle = makeChild(parentCard, { tag: 'div', classes: ['card-title'] })
    const parentTracker = createCardPointerGestureTracker()
    parentTracker.onPointerDown({ button: 0, clientX: 40, clientY: 20, target: parentTitle })
    assert.deepEqual(
      parentTracker.resolveOpenTargetOnClick({ clientX: 40, clientY: 20, target: parentTitle, selection: '' }),
      { kind: 'card', id: 'chat:parent-main' }
    )
  })

  test('多层嵌套（父 → 子 → 孙，同时覆盖扁平树形行与嵌套 DOM）：点孙节点正文切孙节点，点中层正文切中层，绝不误跳祖先或父卡', () => {
    const parentCard = makeClickableCard('chat:root-parent')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:root-parent' }
    })

    // 1. 扁平树形行（实际渲染结构）：L2 子 Bot 与 L3 孙 Worker 同在抽屉内
    const midFlat = buildSubtaskBlockFixture(drawer, 'chat:mid-bot')
    const grandFlat = buildSubtaskBlockFixture(drawer, 'chat:grand-worker')

    const tFlatGrand = createCardPointerGestureTracker()
    tFlatGrand.onPointerDown({ button: 0, clientX: 90, clientY: 200, target: grandFlat.promptBox })
    assert.deepEqual(
      tFlatGrand.resolveOpenTargetOnClick({ clientX: 90, clientY: 200, target: grandFlat.promptBox, selection: '' }),
      { kind: 'subtask', id: 'chat:grand-worker' }
    )

    const tFlatMid = createCardPointerGestureTracker()
    tFlatMid.onPointerDown({ button: 0, clientX: 90, clientY: 140, target: midFlat.promptBox })
    assert.deepEqual(
      tFlatMid.resolveOpenTargetOnClick({ clientX: 90, clientY: 140, target: midFlat.promptBox, selection: '' }),
      { kind: 'subtask', id: 'chat:mid-bot' }
    )

    // 2. 真实 DOM 嵌套（中层 [data-subtask-open] 内部直接嵌套孙层 [data-subtask-open]）
    const nestedGrand = buildSubtaskBlockFixture(midFlat.detailPanel, 'chat:nested-grandchild')
    assert.equal(findClosestSubtaskOpenEl(nestedGrand.promptBox)?.dataset?.subtaskOpen, 'chat:nested-grandchild')
    assert.equal(findClosestSubtaskOpenEl(midFlat.promptBox)?.dataset?.subtaskOpen, 'chat:mid-bot')

    const tNestedGrand = createCardPointerGestureTracker()
    tNestedGrand.onPointerDown({ button: 0, clientX: 110, clientY: 260, target: nestedGrand.promptTextNodeLike })
    assert.deepEqual(
      tNestedGrand.resolveOpenTargetOnClick({
        clientX: 110,
        clientY: 260,
        target: nestedGrand.promptTextNodeLike,
        selection: ''
      }),
      { kind: 'subtask', id: 'chat:nested-grandchild' }
    )

    // 孙层内部独立按钮不误触发孙层或中层或父卡跳转
    const tNestedBtn = createCardPointerGestureTracker()
    tNestedBtn.onPointerDown({ button: 0, clientX: 110, clientY: 240, target: nestedGrand.stepsLabel })
    assert.equal(
      tNestedBtn.resolveOpenTargetOnClick({ clientX: 110, clientY: 240, target: nestedGrand.stepsLabel, selection: '' }),
      null
    )
    assert.equal(nestedGrand.stepsLabel.closest('[data-action]')?.dataset.action, 'toggle-subtask-detail')
  })

  test('子节点内部独立控件（详情按钮、引号按钮、继续/切模型、链接、输入框）仅执行自身动作，绝不触发整块跳转', () => {
    const parentCard = makeClickableCard('chat:parent-controls')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-controls' }
    })
    const f = buildSubtaskBlockFixture(drawer, 'chat:sub-with-controls', { withFailedControls: true })

    const isolatedControls: Array<[string, MockEl]> = [
      ['详情 ^ 按钮', f.stepsHit],
      ['详情 ^ 内部胶囊', f.stepsBtn],
      ['详情 ^ 文案 span', f.stepsLabel],
      ['引号按钮', f.quoteBtn],
      ['引号图标盒', f.quoteBox],
      ['引号 SVG', f.quoteSvg],
      ['续跑按钮', f.resumeBtn!],
      ['切换模型箭头按钮', f.caretBtn!],
      ['正文内链接', f.innerLink],
      ['面板内输入框', f.innerInput]
    ]

    for (const [label, el] of isolatedControls) {
      assert.equal(isSubtaskOpenInteractiveTarget(el, f.block), true, `${label} 必须被子节点交互隔离拦截`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 60, clientY: 60, target: el })
      assert.equal(
        tracker.resolveOpenTargetOnClick({ clientX: 60, clientY: 60, target: el, selection: '' }),
        null,
        `点击 ${label} 绝不得触发子节点整块跳转或父卡跳转`
      )
    }

    assert.equal(f.stepsLabel.closest('[data-action]')?.dataset.action, 'toggle-subtask-detail')
    assert.equal(f.quoteSvg.closest('[data-action]')?.dataset.action, 'quote')
    assert.equal(f.resumeBtn!.closest('[data-action]')?.dataset.action, 'resume')
    assert.equal(f.caretBtn!.closest('[data-action]')?.dataset.action, 'rs-toggle')
  })

  test('文本划选复制、指针拖动、修饰键与跨子节点拖拽均不误触发整块跳转；纯空白选区不误拦截', () => {
    const parentCard = makeClickableCard('chat:parent-sel')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-sel' }
    })
    const subA = buildSubtaskBlockFixture(drawer, 'chat:sub-a')
    const subB = buildSubtaskBlockFixture(drawer, 'chat:sub-b')

    // 1. 存在非空文本划选 -> 不误跳转
    const tSel = createCardPointerGestureTracker()
    tSel.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.promptBox })
    assert.equal(
      tSel.resolveOpenTargetOnClick({
        clientX: 51,
        clientY: 50,
        target: subA.promptBox,
        selection: { toString: () => '同步新站雷达升级' }
      }),
      null
    )
    assert.equal(hasNonEmptySelection({ toString: () => '   \n\t  ' }), false)

    // 2. 纯空白选区不算有效划选 -> 正常跳转
    const tBlankSel = createCardPointerGestureTracker()
    tBlankSel.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.promptBox })
    assert.deepEqual(
      tBlankSel.resolveOpenTargetOnClick({
        clientX: 50,
        clientY: 50,
        target: subA.promptBox,
        selection: { toString: () => '   ' }
      }),
      { kind: 'subtask', id: 'chat:sub-a' }
    )

    // 3. 拖动距离 >= 阈值（即使未产生选区）-> 不误跳转
    const tDrag = createCardPointerGestureTracker()
    tDrag.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.promptBox })
    tDrag.onPointerMove({ clientX: 50 + CARD_CLICK_DRAG_THRESHOLD_PX, clientY: 50 })
    assert.equal(
      tDrag.resolveOpenTargetOnClick({
        clientX: 50 + CARD_CLICK_DRAG_THRESHOLD_PX,
        clientY: 50,
        target: subA.promptBox,
        selection: ''
      }),
      null
    )

    // 4. 在独立控件上按下、拖到正文松手 -> 不误跳转
    const tFromBtn = createCardPointerGestureTracker()
    tFromBtn.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.quoteBtn })
    assert.equal(
      tFromBtn.resolveOpenTargetOnClick({ clientX: 51, clientY: 50, target: subA.promptBox, selection: '' }),
      null
    )

    // 5. 从子节点 A 按下、移到子节点 B 松手 -> 不误跳转
    const tCross = createCardPointerGestureTracker()
    tCross.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.promptBox })
    assert.equal(
      tCross.resolveOpenTargetOnClick({ clientX: 51, clientY: 51, target: subB.promptBox, selection: '' }),
      null
    )

    // 6. 修饰键点击 -> 不误跳转
    const tMeta = createCardPointerGestureTracker()
    tMeta.onPointerDown({ button: 0, clientX: 50, clientY: 50, target: subA.promptBox })
    assert.equal(
      tMeta.resolveOpenTargetOnClick({ clientX: 50, clientY: 50, target: subA.promptBox, metaKey: true, selection: '' }),
      null
    )
  })

  test('不可跳转静态子节点点击不误跳转也不冒泡父卡，且键盘聚焦仅在可跳转节点自身触发', () => {
    const parentCard = makeClickableCard('chat:parent-static')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-static' }
    })
    const staticNode = buildSubtaskBlockFixture(drawer, null)
    const liveNode = buildSubtaskBlockFixture(drawer, 'chat:live-sub')

    for (const target of [staticNode.block, staticNode.nameEl, staticNode.promptBox, staticNode.detailPanel]) {
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 40, clientY: 40, target })
      assert.equal(
        tracker.resolveOpenTargetOnClick({ clientX: 40, clientY: 40, target, selection: '' }),
        null,
        '不可跳转静态子节点点击不得触发自身跳转也不得冒泡父卡'
      )
    }

    assert.equal(resolveSubtaskOpenIdOnKeydown({ key: 'Enter', target: liveNode.block }), 'chat:live-sub')
    assert.equal(resolveSubtaskOpenIdOnKeydown({ key: ' ', target: liveNode.block }), 'chat:live-sub')
    assert.equal(resolveSubtaskOpenIdOnKeydown({ key: 'Enter', target: liveNode.stepsHit }), null)
    assert.equal(resolveSubtaskOpenIdOnKeydown({ key: ' ', target: liveNode.quoteBtn }), null)
    assert.equal(resolveSubtaskOpenIdOnKeydown({ key: 'Enter', target: staticNode.block }), null)

    // Worklog 侧栏与 Hub 子行整块点击接线与无 id 静态保护
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const hubSrc = readFileSync(path.join(uiDir, 'hub.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    assert.ok(panelSrc.includes('data-wl-sub-open='))
    assert.ok(hubSrc.includes('data-wl-sub-open='))
    assert.ok(cssSrc.includes('.wl-sub-item.is-clickable {\n  cursor: pointer;\n}'))
  })

  test('v0.10.20 中间层子树折叠按钮（.subtask-children-hit / .subtask-children-btn）点击与指针滑出绝不穿透触发子节点或父卡跳转', () => {
    const parentCard = makeClickableCard('chat:parent-tree-hit')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-tree-hit' }
    })
    const f = buildSubtaskBlockFixture(drawer, 'chat:mid-bot-1')
    const childrenHit = makeChild(f.line, {
      tag: 'button',
      classes: ['subtask-children-hit', 'is-expanded'],
      dataset: { action: 'toggle-working-children', id: 'chat:mid-bot-1', autoExpand: '0' }
    })
    const childrenBtn = makeChild(childrenHit, {
      tag: 'span',
      classes: ['subtask-children-btn', 'is-expanded']
    })
    const childrenLabel = makeChild(childrenBtn, { tag: 'span', classes: ['subtask-children-label'] })
    const childrenChevron = makeChild(childrenBtn, { tag: 'svg', classes: ['chevron-icon', 'subtask-detail-chevron', 'is-expanded'] })

    for (const [label, el] of [
      ['子树折叠热区 button', childrenHit],
      ['子树折叠内部胶囊', childrenBtn],
      ['子树折叠文字 span', childrenLabel],
      ['子树折叠箭头 svg', childrenChevron]
    ] as const) {
      assert.equal(isSubtaskOpenInteractiveTarget(el, f.block), true, `${label} 必须被子节点交互隔离`)
      assert.equal(isCardOpenInteractiveTarget(el), true, `${label} 必须被父卡交互隔离`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 120, clientY: 40, target: el })
      assert.equal(
        tracker.resolveOpenTargetOnClick({ clientX: 120, clientY: 40, target: el, selection: '' }),
        null,
        `点击 ${label} 不得穿透触发对话跳转`
      )
      // 模拟手指在折叠按钮按下后微移滑到同行标题区抬起：因为 pointerdown 始于交互按钮，仍不得穿透跳转
      const slipTracker = createCardPointerGestureTracker()
      slipTracker.onPointerDown({ button: 0, clientX: 120, clientY: 40, target: el })
      assert.equal(
        slipTracker.resolveOpenTargetOnClick({ clientX: 122, clientY: 40, target: f.nameEl, selection: '' }),
        null,
        `从 ${label} 按下滑出不得穿透触发对话跳转`
      )
    }

    assert.equal(childrenLabel.closest('[data-action]')?.dataset.action, 'toggle-working-children')
    // 非按钮主体区域仍正常点击直达对应对话
    const normalTracker = createCardPointerGestureTracker()
    normalTracker.onPointerDown({ button: 0, clientX: 40, clientY: 40, target: f.nameEl })
    assert.deepEqual(
      normalTracker.resolveOpenTargetOnClick({ clientX: 40, clientY: 40, target: f.nameEl, selection: '' }),
      { kind: 'subtask', id: 'chat:mid-bot-1' }
    )
  })

  test('v0.10.22 Worker/子节点任务步骤整条可点折叠栏（.task-steps-toggle.subtask-steps-toggle）严格拦截冒泡不跳转，步骤正文区仍直达对应对话', () => {
    const parentCard = makeClickableCard('chat:parent-steps-bar')
    const drawer = makeChild(parentCard, {
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-steps-bar' }
    })
    const f = buildSubtaskBlockFixture(drawer, 'chat:worker-steps-1')
    const stepsToggle = makeChild(f.detailSteps, {
      tag: 'button',
      classes: ['task-steps-toggle', 'subtask-steps-toggle'],
      dataset: { action: 'toggle-subtask-detail', id: 'chat:worker-steps-1' }
    })
    const stepsHead = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-head'] })
    const stepsIco = makeChild(stepsHead, { tag: 'svg', classes: ['task-steps-ico'] })
    const stepsCount = makeChild(stepsHead, { tag: 'span', classes: ['task-steps-count'] })
    const stepsNum = makeChild(stepsCount, { tag: 'span', classes: ['task-steps-num'] })
    const stepsCurrent = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-current'] })
    const stepsRight = makeChild(stepsToggle, { tag: 'span', classes: ['task-steps-right'] })
    const stepsTrack = makeChild(stepsRight, { tag: 'span', classes: ['task-steps-track', 'is-compact'] })
    const stepsFill = makeChild(stepsTrack, { tag: 'span', classes: ['task-steps-fill'] })
    const stepsChevron = makeChild(stepsRight, { tag: 'svg', classes: ['chevron-icon', 'subtask-detail-chevron', 'is-expanded'] })

    for (const [label, el] of [
      ['整条步骤折叠栏 button', stepsToggle],
      ['折叠栏左侧图标 svg', stepsIco],
      ['折叠栏任务计数', stepsNum],
      ['折叠栏当前步骤摘要', stepsCurrent],
      ['折叠栏右侧进度条', stepsFill],
      ['折叠栏右侧折叠箭头', stepsChevron]
    ] as const) {
      assert.equal(isSubtaskOpenInteractiveTarget(el, f.block), true, `${label} 必须被子节点交互隔离`)
      assert.equal(isCardOpenInteractiveTarget(el), true, `${label} 必须被父卡交互隔离`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 160, clientY: 80, target: el })
      assert.equal(
        tracker.resolveOpenTargetOnClick({ clientX: 160, clientY: 80, target: el, selection: '' }),
        null,
        `点击 ${label} 绝不得穿透触发 Worker 对话跳转`
      )
      assert.equal(el.closest('[data-action]')?.dataset.action, 'toggle-subtask-detail')
    }

    // 正文区步骤清单（.subtask-detail-steps-list / .task-step-row / .task-step-title）仍直达 Worker 对话
    for (const [label, bodyEl] of [
      ['步骤列表 ul', f.detailStepsList],
      ['步骤行 li', f.detailStepRow],
      ['步骤文案 span', f.detailStepTitle]
    ] as const) {
      assert.equal(isSubtaskOpenInteractiveTarget(bodyEl, f.block), false, `${label} 属于正文区不得被交互隔离拦截`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 90, clientY: 120, target: bodyEl })
      assert.deepEqual(
        tracker.resolveOpenTargetOnClick({ clientX: 90, clientY: 120, target: bodyEl, selection: '' }),
        { kind: 'subtask', id: 'chat:worker-steps-1' },
        `点击 ${label} 必须直达对应 Worker 对话`
      )
    }
  })
})

describe('ui/cardOpenInteraction — v0.10.3 未读经典动态 3D NEW 徽标与未读/已读双主题视觉层级', () => {
  test('所有非阻断未读卡常驻渲染经典动态 3D NEW 徽标（不依赖 recentArrivals 过期），且不与普通交互 ack 冲突', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const reviewStart = panelSrc.indexOf('function renderReviewCard(')
    const reviewEnd = panelSrc.indexOf('function renderWorkingCard(')
    const reviewBody = panelSrc.slice(reviewStart, reviewEnd)

    // 1. 常驻条件仅由 reviewReadState (!isReadPending) 与非阻断 (!card.needsDecision) 决定，绝不依赖 isNew / recentArrivals
    assert.ok(reviewBody.includes('const showUnreadNewBadge = !isReadPending && !card.needsDecision'))
    assert.ok(reviewBody.includes('card-unread-new-badge is-dynamic-new'))
    assert.ok(reviewBody.includes('data-unread-badge="1"'))
    assert.ok(reviewBody.includes('card-unread-new-text'))
    assert.equal(reviewBody.includes('card-unread-new-dot'), false, 'old static green dot badge must be replaced by classic dynamic 3D NEW badge')

    // 2. 未读常驻徽标不使用 data-new-badge="1"，避免 toggle-steps/quote 等非消未读操作通过 ackReviewCardInteraction 误移除
    const unreadBadgeLine = reviewBody.split('\n').find((line) => line.includes('data-unread-badge="1"')) ?? ''
    assert.equal(unreadBadgeLine.includes('data-new-badge="1"'), false)

    // 3. 明确区分未读与已读待操作类名
    assert.ok(reviewBody.includes("if (isReadPending) classes.push('is-read-pending')"))
    assert.ok(reviewBody.includes("else classes.push('is-unread-pending')"))
  })

  test('app.css 复用 item #275 经典炽橙红 3D 动态 NEW 徽标（带间歇停顿与失焦暂停）并拉开未读/已读双主题对比，零左竖条且不侵占翠绿激活框', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. 经典 3D 动态 NEW 徽标配色、立体阴影、间歇 4s 动效与斜扫光
    const badgeRule = cssSrc.match(/\.card-unread-new-badge\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(badgeRule.includes('background: var(--new-badge-bg);'))
    assert.ok(badgeRule.includes('var(--new-badge-edge)'))
    assert.ok(badgeRule.includes('var(--new-badge-glow)'))
    assert.ok(badgeRule.includes('animation: new-badge-inline-cadence 4s'))
    assert.ok(cssSrc.includes('@keyframes new-badge-inline-cadence {'))
    assert.ok(cssSrc.includes('0%, 70%, 100%'), 'dynamic NEW badge animation must keep calm rest interval')
    const badgeAfterRule = cssSrc.match(/\.card-unread-new-badge::after\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(badgeAfterRule.includes('animation: new-badge-sheen-cadence 4s'))
    assert.ok(cssSrc.includes('.is-window-inactive .card-unread-new-badge,'))
    assert.ok(cssSrc.includes('.is-window-inactive .card-unread-new-badge::after'))

    // 2. 未读（前景）与已读（沉静后景）在亮暗双主题均有明确分层，且全部用 :not(.is-current) 保护当前翠绿聚焦框
    const lightUnreadRule = cssSrc.match(/\.card\.is-unread-pending:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    const darkUnreadRule = cssSrc.match(/html\.dark \.card\.is-unread-pending:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    const lightReadRule = cssSrc.match(/\.card\.is-read-pending:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    const darkReadRule = cssSrc.match(/html\.dark \.card\.is-read-pending:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''

    for (const [name, rule] of [
      ['lightUnreadRule', lightUnreadRule],
      ['darkUnreadRule', darkUnreadRule],
      ['lightReadRule', lightReadRule],
      ['darkReadRule', darkReadRule]
    ] as const) {
      assert.ok(rule.length > 0, `expected ${name} in app.css`)
      assert.equal(rule.includes('border-left'), false, `${name} must never add a left card bar`)
      assert.equal(rule.includes('--active-emerald'), false, `${name} must never steal emerald focus border from .is-current`)
    }

    // 3. 已读卡底栏已完成按钮视觉降温（不反客为主抢未读卡风头），且仅限 :not(.is-current)
    assert.ok(cssSrc.includes('.card.is-read-pending:not(.is-current) .reply-read-btn.btn-solid-success {'))
    assert.ok(cssSrc.includes('html.dark .card.is-read-pending:not(.is-current) .reply-read-btn.btn-solid-success {'))
    assert.ok(cssSrc.includes('.card.is-current {\n  border-color: var(--active-emerald-border);\n  background: var(--active-emerald-bg);'))
  })
})

describe('ui/cardOpenInteraction — 进行中卡片悬停极简完成按钮与 3 秒防误触轻确认', () => {
  test('shouldConfirmWorkingDone 严格分层：等待/自中断/超30m单点直结，真自跑<30m或含活跃子任务需二次确认', () => {
    const now = 1_800_000_000_000
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'done', workingPhase: 'waiting_children', waitingForExternal: true, waitingForChildren: true, workingSinceAt: now - 60_000, updatedAt: now - 60_000 },
        { now }
      ),
      false,
      'waiting_external card completes in 1 click'
    )
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'done', workingPhase: 'waiting_children', waitingForChildren: true, workingSinceAt: now - 60_000, updatedAt: now - 60_000 },
        { runningChildCount: 0, now }
      ),
      false,
      'idle waiting card with 0 active children completes in 1 click'
    )
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'working', workingSinceAt: now - 5 * 60_000, updatedAt: now - 5 * 60_000 },
        { isSelfInterrupted: true, now }
      ),
      false,
      'self-interrupted working card completes in 1 click'
    )
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'working', workingSinceAt: now - WORKING_DONE_DIRECT_AGE_MS - 1_000, updatedAt: now - WORKING_DONE_DIRECT_AGE_MS - 1_000 },
        { now }
      ),
      false,
      'stuck working card >= 30m completes in 1 click'
    )
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'working', workingSinceAt: now - 3 * 60_000, updatedAt: now - 3 * 60_000 },
        { now }
      ),
      true,
      'actively running < 30m card requires 3s in-place confirmation'
    )
    assert.equal(
      shouldConfirmWorkingDone(
        { rawState: 'done', workingPhase: 'waiting_children', waitingForChildren: true, workingSinceAt: now - 3 * 60_000, updatedAt: now - 3 * 60_000 },
        { runningChildCount: 2, now }
      ),
      true,
      'parent card with active running child subtasks requires 3s in-place confirmation'
    )
    assert.equal(WORKING_DONE_CONFIRM_MS, 3_000)
  })

  test('renderWorkingCardDoneButton 渲染幽灵图标、双语提示、二次确认态与点击防穿透白名单', () => {
    const idleZh = renderWorkingCardDoneButton('chat:w-1', { needsConfirm: false, confirming: false, locale: 'zh' })
    assert.ok(idleZh.includes('class="card-working-done-btn"'))
    assert.ok(idleZh.includes('data-action="complete-working"'))
    assert.ok(idleZh.includes('data-working-done-btn="1"'))
    assert.ok(idleZh.includes('data-needs-confirm="0"'))
    assert.ok(idleZh.includes('data-confirm-armed="0"'))
    assert.ok(idleZh.includes('aria-label="标记为已完成"'))

    const armedEn = renderWorkingCardDoneButton('chat:w-2', { needsConfirm: true, confirming: true, locale: 'en' })
    assert.ok(armedEn.includes('class="card-working-done-btn is-confirming"'))
    assert.ok(armedEn.includes('data-needs-confirm="1"'))
    assert.ok(armedEn.includes('data-confirm-armed="1"'))
    assert.ok(armedEn.includes('aria-label="Click again to confirm moving to Done"'))
    assert.ok(armedEn.includes('3s'))

    const card = makeClickableCard('chat:w-1')
    const doneBtn = makeChild(card, {
      tag: 'button',
      classes: ['card-working-done-btn'],
      attrs: { 'data-action': 'complete-working', 'data-working-done-btn': '1' }
    })
    assert.equal(isCardOpenInteractiveTarget(doneBtn), true)

    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const workStart = panelSrc.indexOf('function renderWorkingCard(')
    const workEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workBody = panelSrc.slice(workStart, workEnd)
    assert.ok(workBody.includes('renderWorkingCardDoneButton('))
    assert.ok(workBody.includes('isFailedFlatSubtask'))
    assert.ok(workBody.indexOf('${workingDoneBtnHtml}') < workBody.indexOf('renderCardQuoteButton('))
    assert.ok(panelSrc.includes("action === 'complete-working'"))
    assert.ok(panelSrc.includes("orca.plugin.request('card.completeWorking'"))

    const baseRule = cssSrc.match(/\.card-working-done-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(baseRule.includes('width: 22px;'))
    assert.ok(baseRule.includes('height: 20px;'))
    assert.ok(baseRule.includes('opacity: 0;'))
    assert.ok(baseRule.includes('pointer-events: none;'))
    assert.ok(cssSrc.includes('.card:hover .card-working-done-btn,'))
    assert.ok(cssSrc.includes('.card-working-done-btn.is-confirming {'))
  })
})
