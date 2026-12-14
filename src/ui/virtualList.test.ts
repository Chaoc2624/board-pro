import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  createTabScrollMemory,
  DEFAULT_ESTIMATED_ITEM_HEIGHT,
  DEFAULT_ITEM_GAP,
  DEFAULT_OVERSCAN,
  VIRTUAL_LIST_THRESHOLD,
  VirtualListEngine
} from './virtualList'

function makeKeys(count: number, prefix = 'card'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}:${i}`)
}

describe('ui/virtualList — 变高虚拟滚动引擎与 Tab 滚动记忆', () => {
  test('空列表安全返回零切片与零高度', () => {
    const engine = new VirtualListEngine()
    engine.setItems([])
    const range = engine.computeRange(0, 640, 26)
    assert.deepEqual(range, {
      virtualized: false,
      totalCount: 0,
      start: 0,
      end: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx: 0
    })
    const update = engine.updateMeasuredHeights([{ key: 'missing', height: 150 }], { scrollTop: 0 })
    assert.equal(update.changed, false)
    assert.equal(update.scrollAnchorDelta, 0)
  })

  test('少量卡片（<= 阈值 24）直出不启用虚拟滚动且零 spacer 开销', () => {
    const engine = new VirtualListEngine({ threshold: VIRTUAL_LIST_THRESHOLD })
    const keys = makeKeys(VIRTUAL_LIST_THRESHOLD)
    engine.setItems(keys)
    const range = engine.computeRange(0, 640, 26)
    assert.equal(range.virtualized, false)
    assert.equal(range.start, 0)
    assert.equal(range.end, VIRTUAL_LIST_THRESHOLD)
    assert.equal(range.topSpacerPx, 0)
    assert.equal(range.bottomSpacerPx, 0)
    const expectedHeight =
      VIRTUAL_LIST_THRESHOLD * DEFAULT_ESTIMATED_ITEM_HEIGHT + (VIRTUAL_LIST_THRESHOLD - 1) * DEFAULT_ITEM_GAP
    assert.equal(range.totalHeightPx, expectedHeight)
  })

  test('200+ 卡片视口切片：仅挂载视口 + overscan 少量卡片，且 spacer 高度守恒精确到 0px', () => {
    const engine = new VirtualListEngine({
      threshold: 24,
      estimatedItemHeight: 168,
      gap: 8,
      overscan: 5
    })
    const keys = makeKeys(220)
    engine.setItems(keys, { layoutKey: 'done:standard:300' })

    const verifyConservation = (scrollTop: number, viewportHeight: number, headerOffset: number) => {
      const r = engine.computeRange(scrollTop, viewportHeight, headerOffset)
      assert.equal(r.virtualized, true)
      const mountedCount = r.end - r.start
      assert.ok(mountedCount >= 8 && mountedCount <= 18, `mounted=${mountedCount} should stay bounded around viewport+overscan`)
      let renderedHeight = 0
      for (let i = r.start; i < r.end; i += 1) {
        renderedHeight += engine.getItemHeight(keys[i])
        if (i < r.end - 1) renderedHeight += 8
      }
      assert.equal(
        r.topSpacerPx + renderedHeight + r.bottomSpacerPx,
        r.totalHeightPx,
        `height conservation failed at scrollTop=${scrollTop}`
      )
      return r
    }

    // 顶部
    const rTop = verifyConservation(0, 640, 28)
    assert.equal(rTop.start, 0)
    assert.equal(rTop.topSpacerPx, 0)
    assert.ok(rTop.bottomSpacerPx > 0)

    // 中段滚动（约第 80 张）
    const midScroll = engine.getOffset(80) + 28
    const rMid = verifyConservation(midScroll, 640, 28)
    assert.equal(rMid.start, 80 - DEFAULT_OVERSCAN)
    assert.ok(rMid.end <= 80 + 5 + DEFAULT_OVERSCAN)
    assert.ok(rMid.topSpacerPx > 0)
    assert.ok(rMid.bottomSpacerPx > 0)

    // 底部滚动（正常滚到底部与越界均不越界且 bottomSpacer === 0）
    const rBot = verifyConservation(Math.max(0, engine.totalHeight - 640), 640, 28)
    assert.equal(rBot.end, 220)
    assert.equal(rBot.bottomSpacerPx, 0)
    const rPastEnd = engine.computeRange(engine.totalHeight + 500, 640, 28)
    assert.equal(rPastEnd.end, 220)
    assert.equal(rPastEnd.bottomSpacerPx, 0)
  })

  test('单卡展开变高/收起变矮：更新缓存高度与下方偏移，视口内卡片不弹飞滚动条', () => {
    const engine = new VirtualListEngine({ threshold: 24, estimatedItemHeight: 160, gap: 8, overscan: 4 })
    const keys = makeKeys(150)
    engine.setItems(keys, { layoutKey: 'done:standard:300' })

    // 滚动到第 30 张位于视口顶部
    const scrollTop = engine.getOffset(30) + 26
    const offset31Before = engine.getOffset(31)
    const totalBefore = engine.totalHeight

    // 用户点击视口内第 30 张卡片的「展开全部」：高度从 160px 变为 420px（+260px）
    const expandRes = engine.updateMeasuredHeights([{ key: keys[30], height: 420 }], {
      scrollTop,
      headerOffsetPx: 26
    })
    assert.equal(expandRes.changed, true)
    assert.equal(expandRes.scrollAnchorDelta, 0, 'expanding visible card must NOT jump scroll position')
    assert.equal(engine.getItemHeight(keys[30]), 420)
    assert.equal(engine.getOffset(31), offset31Before + 260)
    assert.equal(engine.totalHeight, totalBefore + 260)

    // 收起还原回 160px（-260px）
    const collapseRes = engine.updateMeasuredHeights([{ key: keys[30], height: 160 }], {
      scrollTop,
      headerOffsetPx: 26
    })
    assert.equal(collapseRes.changed, true)
    assert.equal(collapseRes.scrollAnchorDelta, 0)
    assert.equal(engine.getOffset(31), offset31Before)
    assert.equal(engine.totalHeight, totalBefore)
  })

  test('向上滚动加载上方 overscan 卡片修正高度时，返回精确 scrollAnchorDelta 防止内容跳动', () => {
    const engine = new VirtualListEngine({ threshold: 24, estimatedItemHeight: 160, gap: 8, overscan: 4 })
    const keys = makeKeys(150)
    engine.setItems(keys, { layoutKey: 'done:standard:300' })

    // 当前视口停在第 50 张卡片处，第 48、49 张完全在视口上沿之上
    const scrollTop = engine.getOffset(50) + 26
    const res = engine.updateMeasuredHeights(
      [
        { key: keys[48], height: 210 }, // +50px (严格在视口之上)
        { key: keys[49], height: 190 }, // +30px (严格在视口之上)
        { key: keys[50], height: 240 } // +80px (在视口内，不应计入 anchorDelta)
      ],
      { scrollTop, headerOffsetPx: 26 }
    )
    assert.equal(res.changed, true)
    assert.equal(res.scrollAnchorDelta, 80, 'only strictly off-screen above-viewport deltas shift scroll anchor')
  })

  test('过滤缩容、切密度/宽幅 layoutKey、动态 gap 切换与 LRU 高度缓存上限', () => {
    const engine = new VirtualListEngine({
      threshold: 24,
      estimatedItemHeight: 160,
      gap: 8,
      maxCachedHeights: 100
    })
    const keys = makeKeys(140)
    engine.setItems(keys, { layoutKey: 'done:standard:300' })
    engine.updateMeasuredHeights(
      keys.map((k, i) => ({ key: k, height: 140 + (i % 50) })),
      { scrollTop: 0 }
    )
    assert.equal(engine.cachedHeightCount, 100, 'height cache must obey bounded LRU cap')

    // 搜索过滤只剩 12 条 -> 自动退化回直出模式
    engine.setItems(keys.slice(0, 12), { layoutKey: 'done:standard:300' })
    const filteredRange = engine.computeRange(0, 640, 26)
    assert.equal(filteredRange.virtualized, false)
    assert.equal(filteredRange.end, 12)

    // 切换为归档列表（不同 layoutKey & gap=6 & compact estimate=96）-> 清空旧高度缓存并按 6px gap 重算
    engine.setItems(makeKeys(60, 'arch'), { estimatedItemHeight: 96, gap: 6, layoutKey: 'done:archived:standard:300' })
    assert.equal(engine.cachedHeightCount, 0)
    assert.equal(engine.totalHeight, 60 * 96 + 59 * 6)
  })

  test('Tab 滚动位置记忆与筛选重置', () => {
    const mem = createTabScrollMemory()
    assert.equal(mem.get('done'), 0)
    mem.save('done', 1280)
    mem.save('done:archived', 420)
    mem.save('review', -50) // 负值保护
    assert.equal(mem.get('done'), 1280)
    assert.equal(mem.get('done:archived'), 420)
    assert.equal(mem.get('review'), 0)
    mem.reset('done')
    assert.equal(mem.get('done'), 0)
    assert.equal(mem.get('done:archived'), 420)
    mem.resetAll()
    assert.equal(mem.get('done:archived'), 0)
  })

  test('panel.ts 与 app.css 虚拟滚动与防重绘接线不变量', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    assert.ok(panelSrc.includes("from './virtualList'"))
    assert.ok(panelSrc.includes('new VirtualListEngine('))
    assert.ok(panelSrc.includes('buildCardListFingerprint('))
    assert.ok(panelSrc.includes('paintVirtualWindow('))
    assert.ok(panelSrc.includes('deactivateVirtualList()'))
    assert.ok(panelSrc.includes('{ passive: true }'))
    // 确认单一共享 ResizeObserver 只在宽/高真实变化时触发
    assert.equal((panelSrc.match(/new ResizeObserver\(/g) ?? []).length, 1)
    assert.ok(panelSrc.includes('const widthChanged ='))
    // 确认 CSS 具备虚拟列表布局与安全 contain 隔离（不误伤 running-beam）
    assert.ok(cssSrc.includes('.vlist-viewport {'))
    assert.ok(cssSrc.includes('.vlist-items {'))
    assert.ok(cssSrc.includes('.card:not(.is-running-beam) {\n  contain: layout style;\n}'))
    assert.ok(cssSrc.includes('contain: layout style;'))
  })
})
