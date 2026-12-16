import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  captureScrollAnchorFromRects,
  computeScrollAnchorResult,
  computeVirtualTopInsertDelta,
  createFloatingBannerClickGuard,
  createPointerFocusScrollGuard,
  FLOATING_BANNER_CLICK_COOLDOWN_MS,
  FLOATING_BANNER_IMMEDIATE_LOCK_MS,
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

  test('FloatingBannerClickGuard：点击悬浮胶囊后短窗内阻止穿透至底层按钮，超时或主动滚轮立即放行', () => {
    const guard = createFloatingBannerClickGuard(FLOATING_BANNER_CLICK_COOLDOWN_MS, FLOATING_BANNER_IMMEDIATE_LOCK_MS, 16)
    const bannerRect = { left: 100, right: 220, top: 80, bottom: 106 }

    assert.equal(guard.isArmed(1000), false)
    assert.equal(guard.shouldSuppress({ clientX: 150, clientY: 92 }, 1000), false)

    // 1. 刚点完悬浮胶囊：即时锁窗（<=180ms）内任何底层点击均被拦截，避免平滑滚顶首帧误触卡片按钮
    guard.arm(1000, bannerRect)
    assert.equal(guard.isArmed(1050), true)
    assert.equal(guard.shouldSuppress({ clientX: 150, clientY: 92 }, 1050), true)
    assert.equal(guard.shouldSuppress({ clientX: 30, clientY: 420 }, 1180), true)

    // 2. 超过即时锁窗但在冷却窗内（181ms~360ms）：仍拦截原胶囊热区（±16px）内的连点/穿透，远处有意操作放行
    assert.equal(guard.shouldSuppress({ clientX: 110, clientY: 118 }, 1250), true)
    assert.equal(guard.shouldSuppress({ clientX: 40, clientY: 360 }, 1250), false)
    // 无坐标合成事件（0, 0）在冷却窗内同样拦截
    assert.equal(guard.shouldSuppress({ clientX: 0, clientY: 0 }, 1250), true)

    // 3. 超出冷却窗口自动解除
    assert.equal(guard.shouldSuppress({ clientX: 150, clientY: 92 }, 1000 + FLOATING_BANNER_CLICK_COOLDOWN_MS + 1), false)
    assert.equal(guard.isArmed(1000 + FLOATING_BANNER_CLICK_COOLDOWN_MS + 1), false)

    // 4. 用户主动滚轮后立即解除，不干扰正常点击
    guard.arm(2000, bannerRect)
    guard.disarm()
    assert.equal(guard.shouldSuppress({ clientX: 150, clientY: 92 }, 2010), false)
  })

  test('panel.html / panel.ts / app.css 层叠隔离与防穿透不变量：胶囊移出滚动列表流、独立覆盖层、实底不透字', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const htmlSrc = readFileSync(path.join(uiDir, 'panel.html'), 'utf8')
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. HTML 结构：#new-above-dock 独立位于 .review-list-stage 内、与 #review-list 同级而非子元素
    assert.ok(htmlSrc.includes('<div class="review-list-stage">'))
    const stageBlock = htmlSrc.slice(htmlSrc.indexOf('<div class="review-list-stage">'))
    assert.ok(stageBlock.includes('<div id="review-list" class="scroll-pane"></div>'))
    assert.ok(stageBlock.includes('<div id="new-above-dock" class="new-above-dock" hidden>'))
    assert.ok(stageBlock.includes('<button id="new-above-pill" class="new-above-pill" type="button" data-action="scroll-review-top"></button>'))

    // 2. CSS 层叠隔离与视觉实底：
    //    - .review-list-stage > .scroll-pane 独立 stacking context (isolation: isolate; z-index: 0)
    //    - .new-above-dock 绝对定位高 z-index 且容器 pointer-events: none，胶囊本身 pointer-events: auto
    //    - 彻底移除旧的 position: sticky 与半透明 hover(--accent-soft) 透底规则
    assert.ok(cssSrc.includes('overflow-anchor: none;'))
    assert.ok(cssSrc.includes('.review-list-stage > .scroll-pane {'))
    assert.ok(cssSrc.includes('.new-above-dock {'))
    assert.ok(cssSrc.includes('.new-above-pill {'))
    const dockRule = cssSrc.slice(cssSrc.indexOf('.new-above-dock {'), cssSrc.indexOf('.new-above-pill {'))
    assert.ok(dockRule.includes('position: absolute;'))
    assert.ok(dockRule.includes('z-index: 40;'))
    assert.ok(dockRule.includes('pointer-events: none;'))
    assert.ok(dockRule.includes('isolation: isolate;'))

    const pillSection = cssSrc.slice(cssSrc.indexOf('.new-above-pill {'), cssSrc.indexOf('.scroll-pane::-webkit-scrollbar'))
    assert.ok(pillSection.includes('pointer-events: auto;'))
    assert.ok(!pillSection.includes('position: sticky'), 'new-above-pill must not live inside scroll flow as sticky')
    assert.ok(!pillSection.includes('var(--accent-soft)'), 'new-above-pill hover/base must never use translucent --accent-soft')
    assert.ok(!pillSection.includes('scale(0.97)'), 'new-above-pill active must not shrink hit target box')
    assert.ok(pillSection.includes('html.dark .new-above-pill {'))
    assert.ok(pillSection.includes('html.dark .new-above-pill:hover {'))

    // 3. panel.ts 防跳动与防穿透钩子
    assert.ok(panelSrc.includes("from './scrollAnchor'"))
    assert.ok(panelSrc.includes('createPointerFocusScrollGuard()'))
    assert.ok(panelSrc.includes('createFloatingBannerClickGuard()'))
    assert.ok(panelSrc.includes("reviewListEl.addEventListener('focusin'"))
    assert.ok(panelSrc.includes("reviewListEl.addEventListener(\n  'wheel'"))
    assert.ok(panelSrc.includes('replaceChildInPlace(reviewListEl, freshEl, existingEl)'))
    assert.ok(panelSrc.includes("action === 'scroll-review-top'"))
  })
})
