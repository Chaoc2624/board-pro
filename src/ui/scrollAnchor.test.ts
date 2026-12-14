import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  captureScrollAnchorFromRects,
  computeScrollAnchorResult,
  computeVirtualTopInsertDelta,
  createPointerFocusScrollGuard,
  POINTER_FOCUS_GUARD_WINDOW_MS,
  SCROLL_TOP_PIN_THRESHOLD_PX
} from './scrollAnchor'

describe('ui/scrollAnchor — 视觉锚点锁定与防点击跳动', () => {
  test('在顶部（scrollTop <= 8）保持 top 模式不强行锁死，方便看新到达顶部卡片', () => {
    const anchor = captureScrollAnchorFromRects(4, 100, [
      { cardId: 'c1', top: 130, bottom: 290 },
      { cardId: 'c2', top: 298, bottom: 460 }
    ])
    assert.equal(anchor.mode, 'top')
    assert.equal(anchor.scrollTop, 4)

    const res = computeScrollAnchorResult(anchor, ['c-new', 'c1', 'c2'], 310, 100)
    assert.equal(res.scrollDelta, 0)
    assert.equal(res.newAboveCount, 0)
  })

  test('向下滚动阅读期间顶部插入 2 张新待审卡片：精确补偿 scrollTop 并统计上方新增数', () => {
    const containerTop = 100
    // 用户滚动到 220px，c1 已滚出视口上方，c2 顶部略超容器顶但底部可见 -> 锁定 c2 为视觉锚点
    const anchor = captureScrollAnchorFromRects(220, containerTop, [
      { cardId: 'c1', top: -80, bottom: 90 },
      { cardId: 'c2', top: 98, bottom: 260 },
      { cardId: 'c3', top: 268, bottom: 430 }
    ])
    assert.equal(anchor.mode, 'card')
    assert.equal(anchor.cardId, 'c2')
    assert.equal(anchor.offsetFromTop, -2)

    // 后台轮询在顶部插进来 c-new-1、c-new-2 两张新卡（共高 360px），导致 c2 的 rect.top 从 98 推到 458
    const res = computeScrollAnchorResult(anchor, ['c-new-1', 'c-new-2', 'c1', 'c2', 'c3'], 458, containerTop)
    assert.equal(res.anchorSurvived, true)
    assert.equal(res.scrollDelta, 360, 'must compensate exact +360px so c2 stays pinned at -2px')
    assert.equal(res.newAboveCount, 2, 'must count exactly 2 newly inserted cards strictly above anchor')
  })

  test('锚点上方已有卡片因步骤展开或内容增长变高时，精确补偿高度差而不误报新增卡片', () => {
    const anchor = captureScrollAnchorFromRects(180, 100, [
      { cardId: 'c1', top: -70, bottom: 96 },
      { cardId: 'c2', top: 104, bottom: 280 }
    ])
    assert.equal(anchor.cardId, 'c2')

    // c1 变高了 48px，没有新卡插入
    const res = computeScrollAnchorResult(anchor, ['c1', 'c2'], 152, 100)
    assert.equal(res.scrollDelta, 48)
    assert.equal(res.newAboveCount, 0)
  })

  test('虚拟列表顶部插入新卡偏移补偿精确无误差', () => {
    const comp = computeVirtualTopInsertDelta(['c1', 'c2', 'c3'], ['c-new', 'c1', 'c2', 'c3'], 'c2', 176, 352)
    assert.equal(comp.scrollDelta, 176)
    assert.equal(comp.newAboveCount, 1)

    const missing = computeVirtualTopInsertDelta(['c1', 'c2'], ['c-new', 'c1'], 'c2', 176, null)
    assert.equal(missing.scrollDelta, 0)
    assert.equal(missing.newAboveCount, 0)
  })

  test('PointerFocusScrollGuard：拦截鼠标点击 tabindex=0 卡片引发的自动滚屏，不阻拦输入框、滚动条拖动与键盘导航', () => {
    const guard = createPointerFocusScrollGuard(POINTER_FOCUS_GUARD_WINDOW_MS)
    const cardTarget = {
      tagName: 'DIV',
      closest: (sel: string) => (sel.includes('[data-card-open]') ? { id: 'card' } : null)
    }
    const scrollbarTarget = {
      tagName: 'DIV',
      closest: () => null
    }
    const textareaTarget = {
      tagName: 'TEXTAREA',
      closest: () => ({ id: 'card' })
    }

    // 1. 鼠标点在卡片内，立刻记录 scrollTop=0 -> 浏览器 focusin 尝试拉滚时必须返回 0 予以还原
    guard.arm(0, cardTarget, 1000)
    assert.equal(guard.isArmed(1050), true)
    assert.equal(guard.getRestoreScrollTop(cardTarget, 1050), 0)

    // 2. 超出时间窗口自动解除
    assert.equal(guard.getRestoreScrollTop(cardTarget, 1000 + POINTER_FOCUS_GUARD_WINDOW_MS + 10), null)

    // 3. 滚轮/键盘主动导航立即 disarm
    guard.arm(120, cardTarget, 2000)
    guard.disarm()
    assert.equal(guard.getRestoreScrollTop(cardTarget, 2010), null)

    // 4. 拖动滚动条（不在卡片内）或点击输入框不武装，绝不拦截
    guard.arm(120, scrollbarTarget, 3000)
    assert.equal(guard.isArmed(3010), false)
    guard.arm(120, textareaTarget, 3000)
    assert.equal(guard.getRestoreScrollTop(textareaTarget, 3010), null)
    assert.equal(SCROLL_TOP_PIN_THRESHOLD_PX, 8)
  })

  test('panel.ts 与 app.css 防跳动不变量：关闭浏览器 overflow-anchor、原位 replaceChild、监听 pointerdown/focusin/wheel', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    assert.ok(cssSrc.includes('overflow-anchor: none;'))
    assert.ok(cssSrc.includes('.new-above-pill {'))
    assert.ok(panelSrc.includes("from './scrollAnchor'"))
    assert.ok(panelSrc.includes('createPointerFocusScrollGuard()'))
    assert.ok(panelSrc.includes("reviewListEl.addEventListener('focusin'"))
    assert.ok(panelSrc.includes("reviewListEl.addEventListener(\n  'wheel'"))
    assert.ok(panelSrc.includes('replaceChildInPlace(reviewListEl, freshEl, existingEl)'))
    assert.ok(panelSrc.includes("action === 'scroll-review-top'"))
  })
})
