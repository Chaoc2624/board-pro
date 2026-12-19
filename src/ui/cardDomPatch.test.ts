// Unit tests for in-place card DOM patching, unchanged card `===` node preservation,
// outer `.card` shell preservation during expand/collapse, and zero-flash sheen CSS invariants.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import { patchCardElementInPlace, reconcileCardNodeInPlace } from './cardDomPatch'
import {
  GROUPED_SUBTASK_SHEEN_STAGGER_MS,
  renderSubtaskTreeDrawer,
  resolveGroupedSubtaskSheenDelayMs,
  toggleWorkingSubtaskDetailExpanded
} from './runningGrouping'

const UI_DIR = path.dirname(fileURLToPath(import.meta.url))

// Minimal faithful DOM tree implementation for Node tests (supports attributes, classList,
// outerHTML, querySelector for simple attribute/class/tag selectors, insertBefore, removeChild, replaceChild).
class MiniNode {
  readonly nodeType: number
  parentNode: MiniElement | null = null
  nodeValue: string | null = null
  readonly ownerDocument: { activeElement: MiniElement | null }

  constructor(nodeType: number, ownerDocument: { activeElement: MiniElement | null }, nodeValue: string | null = null) {
    this.nodeType = nodeType
    this.ownerDocument = ownerDocument
    this.nodeValue = nodeValue
  }

  get parentElement(): MiniElement | null {
    return this.parentNode
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null
  }
}

class MiniText extends MiniNode {
  constructor(value: string, ownerDocument: { activeElement: MiniElement | null }) {
    super(3, ownerDocument, value)
  }

  get textContent(): string {
    return this.nodeValue ?? ''
  }

  set textContent(v: string) {
    this.nodeValue = v
  }
}

class MiniElement extends MiniNode {
  readonly tagName: string
  readonly childNodes: MiniNode[] = []
  private readonly attrMap = new Map<string, string>()

  constructor(tagName: string, ownerDocument: { activeElement: MiniElement | null }) {
    super(1, ownerDocument)
    this.tagName = tagName.toUpperCase()
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null
  }

  get children(): MiniElement[] {
    return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement)
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrMap.entries(), ([name, value]) => ({ name, value }))
  }

  get classList() {
    return {
      contains: (cls: string): boolean => {
        const raw = this.attrMap.get('class') || ''
        return raw.split(/\s+/).includes(cls)
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrMap.has(name) ? this.attrMap.get(name)! : null
  }

  setAttribute(name: string, value: string): void {
    this.attrMap.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attrMap.delete(name)
  }

  appendChild<T extends MiniNode>(node: T): T {
    return this.insertBefore(node, null)
  }

  insertBefore<T extends MiniNode>(node: T, ref: MiniNode | null): T {
    if (node.parentNode) {
      node.parentNode.removeChild(node)
    }
    node.parentNode = this
    if (!ref) {
      this.childNodes.push(node)
      return node
    }
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) {
      this.childNodes.push(node)
    } else {
      this.childNodes.splice(idx, 0, node)
    }
    return node
  }

  removeChild<T extends MiniNode>(node: T): T {
    const idx = this.childNodes.indexOf(node)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      node.parentNode = null
    }
    return node
  }

  replaceChild<T extends MiniNode>(fresh: MiniNode, existing: T): T {
    const idx = this.childNodes.indexOf(existing)
    if (idx < 0) throw new Error('existing node not found')
    if (fresh.parentNode) fresh.parentNode.removeChild(fresh)
    fresh.parentNode = this
    existing.parentNode = null
    this.childNodes[idx] = fresh
    return existing
  }

  get textContent(): string {
    return this.childNodes
      .map((n) => (n instanceof MiniText ? n.textContent : n instanceof MiniElement ? n.textContent : ''))
      .join('')
  }

  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes.length = 0
    if (v) this.appendChild(new MiniText(v, this.ownerDocument))
  }

  get outerHTML(): string {
    const tag = this.tagName.toLowerCase()
    const attrs = Array.from(this.attrMap.entries())
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('')
    const inner = this.childNodes
      .map((n) => (n instanceof MiniText ? n.textContent : n instanceof MiniElement ? n.outerHTML : ''))
      .join('')
    return `<${tag}${attrs}>${inner}</${tag}>`
  }

  private matchesSimple(sel: string): boolean {
    const s = sel.trim()
    if (!s) return false
    const attrMatch = s.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/)
    if (attrMatch) {
      const val = this.getAttribute(attrMatch[1])
      if (val === null) return false
      return attrMatch[2] === undefined ? true : val === attrMatch[2]
    }
    if (s.startsWith('.')) {
      return this.classList.contains(s.slice(1))
    }
    return this.tagName.toLowerCase() === s.toLowerCase()
  }

  querySelector(selectorList: string): MiniElement | null {
    const sels = selectorList.split(',').map((s) => s.trim())
    const walk = (el: MiniElement): MiniElement | null => {
      for (const child of el.children) {
        if (sels.some((sel) => child.matchesSimple(sel))) return child
        const hit = walk(child)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
}

/** Lightweight recursive-descent HTML fragment parser for card markup in tests. */
function parseMiniHtml(html: string, doc: { activeElement: MiniElement | null } = { activeElement: null }): MiniElement {
  const src = html.trim()
  let pos = 0
  const stack: MiniElement[] = []
  let root: MiniElement | null = null

  const parseAttrs = (raw: string, el: MiniElement): void => {
    const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*"([^"]*)")?/g
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(raw)) !== null) {
      el.setAttribute(m[1], m[2] ?? '')
    }
  }

  while (pos < src.length) {
    const lt = src.indexOf('<', pos)
    if (lt === -1) {
      const text = src.slice(pos)
      if (text && stack.length > 0) stack[stack.length - 1].appendChild(new MiniText(text, doc))
      break
    }
    if (lt > pos) {
      const text = src.slice(pos, lt)
      if (stack.length > 0) stack[stack.length - 1].appendChild(new MiniText(text, doc))
    }
    const gt = src.indexOf('>', lt)
    if (gt === -1) break
    const token = src.slice(lt + 1, gt).trim()
    pos = gt + 1

    if (token.startsWith('/')) {
      stack.pop()
      continue
    }
    const selfClosing = token.endsWith('/')
    const body = selfClosing ? token.slice(0, -1).trim() : token
    const spaceIdx = body.search(/\s/)
    const tag = spaceIdx === -1 ? body : body.slice(0, spaceIdx)
    const attrStr = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1)

    const el = new MiniElement(tag, doc)
    if (attrStr) parseAttrs(attrStr, el)
    if (stack.length === 0) {
      root = el
    } else {
      stack[stack.length - 1].appendChild(el)
    }
    if (!selfClosing) {
      stack.push(el)
    }
  }

  if (!root) throw new Error(`Failed to parse HTML fragment: ${html}`)
  return root
}

function renderSampleCardA(opts: { stepsOpen: boolean; drawerOpen: boolean; detailOpen: boolean }): string {
  const stepsList = opts.stepsOpen
    ? `<ul class="task-steps-list"><li class="task-step-row is-done"><span class="task-step-title">Step 1</span></li></ul>`
    : ''
  const detailPanel = opts.detailOpen
    ? `<div class="subtask-detail-panel" data-subtask-detail="sub-2"><div class="subtask-detail-prompt">Detail body</div></div>`
    : ''
  const drawer = opts.drawerOpen
    ? `<div class="subtask-drawer" data-subtask-drawer="card-a">
        <div class="subtask-tree-row" data-subtask-row="1">
          <div class="subtask-tree-top">
            <div class="subtask-tree-main" data-subtask-open="sub-1"><span class="subtask-name">worker-alpha</span></div>
          </div>
        </div>
        <div class="subtask-tree-row is-last" data-subtask-row="1">
          <div class="subtask-tree-top">
            <div class="subtask-tree-main" data-subtask-open="sub-2"><span class="subtask-name">worker-beta</span><button class="subtask-steps-hit" data-action="toggle-subtask-detail" data-id="sub-2" aria-expanded="${opts.detailOpen}">详情</button></div>
          </div>
          ${detailPanel}
        </div>
      </div>`
    : ''

  return `<article class="card is-clickable is-running-beam" data-duration-tier="warm" data-card-id="card-a" data-session-key="card-a">
    <div class="card-meta">
      <div class="card-meta-main"><span class="card-time card-meta-time">今天 02:25</span></div>
      <div class="card-tags"><span class="badge badge-running"><i class="dot"></i><span class="live-duration" data-live-since="1700000000000"></span></span></div>
    </div>
    <div class="card-title">核心路由性能优化与单测补齐</div>
    <div class="task-steps-box${opts.stepsOpen ? ' is-expanded' : ''}">
      <button class="task-steps-toggle" type="button" data-action="toggle-steps" data-id="card-a" aria-expanded="${opts.stepsOpen}">任务 1/4</button>
      ${stepsList}
    </div>
    <div class="preview-box has-inline-action">
      <div class="preview-float-wrap"><div class="preview-float-text">任务摘要</div></div>
      <button class="btn-nav-chip-hit preview-inline-hit${opts.drawerOpen ? ' is-expanded' : ''}" type="button" data-action="toggle-working-children" data-id="card-a" aria-expanded="${opts.drawerOpen}">子任务 (2)</button>
    </div>
    ${drawer}
  </article>`
}

function renderSampleCurrentCardB(opts: { drawerOpen?: boolean; isSubtaskBeam?: boolean } = {}): string {
  const classes = ['card', 'is-clickable', 'is-current']
  if (opts.isSubtaskBeam) classes.push('is-subtask', 'is-flat-subtask', 'is-running-beam')
  const drawer = opts.drawerOpen
    ? `<div class="subtask-drawer" data-subtask-drawer="card-b"><div class="subtask-tree-row is-last" data-subtask-row="1"><div class="subtask-tree-top"><div class="subtask-tree-main" data-subtask-open="sub-b1">worker-b1</div></div></div></div>`
    : ''
  return `<article class="${classes.join(' ')}" data-card-id="card-b" data-session-key="card-b">
    <div class="card-meta">
      <div class="card-meta-main"><span class="card-time card-meta-time">今天 01:56</span></div>
      <div class="card-tags"><span class="badge badge-success card-current-badge"><i class="dot"></i><span>当前</span></span></div>
    </div>
    <div class="card-title">前端组件库无障碍与体验升级</div>
    <div class="preview-box has-inline-action">
      <button class="btn-nav-chip-hit" type="button" data-action="toggle-working-children" data-id="card-b" aria-expanded="${Boolean(opts.drawerOpen)}">子任务 (1)</button>
    </div>
    ${drawer}
  </article>`
}

describe('ui/cardDomPatch — 点 A 卡复用 B 卡与原地保留外层 .card 壳子防闪白', () => {
  test('点 A 卡展开/收起触发重绘时，未变化的绿色当前 B 卡 DOM 节点严格保持 === 复用且 0 次 replaceChild', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    let replaceCount = 0

    const syncList = (htmlA: string, htmlB: string) => {
      const existingById = new Map<string, HTMLElement>()
      for (const child of listEl.children) {
        const cid = child.getAttribute('data-card-id')
        if (cid) existingById.set(cid, child as unknown as HTMLElement)
      }
      const results = [
        { id: 'card-a', html: htmlA },
        { id: 'card-b', html: htmlB }
      ].map(({ id, html }) => {
        const rec = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, existingById.get(id), html, {
          cache,
          parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
          replaceInPlace: (parent, fresh, existing) => {
            replaceCount += 1
            parent.replaceChild(fresh, existing)
          }
        })
        if (!rec.el.parentElement) {
          listEl.appendChild(rec.el as unknown as MiniElement)
        }
        return rec
      })
      return results
    }

    const htmlB = renderSampleCurrentCardB()
    const [initA, initB] = syncList(renderSampleCardA({ stepsOpen: false, drawerOpen: false, detailOpen: false }), htmlB)
    const cardAEl = initA.el as unknown as MiniElement
    const cardBEl = initB.el as unknown as MiniElement
    const cardBTitleEl = cardBEl.querySelector('.card-title')!
    const cardALiveDur = cardAEl.querySelector('[data-live-since]')!
    cardALiveDur.textContent = '7分钟'
    cardAEl.setAttribute('style', '--beam-delay: -1820.5ms;')
    cardAEl.setAttribute('data-inline-layout-sig', '300:zh')
    cardBEl.setAttribute('data-inline-layout-sig', '300:zh')

    const stepsToggleBefore = cardAEl.querySelector('[data-action="toggle-steps"]')!
    const navBtnBefore = cardAEl.querySelector('[data-action="toggle-working-children"]')!

    // 1. 点击 A 卡展开任务步骤
    const [afterStepsA, afterStepsB] = syncList(
      renderSampleCardA({ stepsOpen: true, drawerOpen: false, detailOpen: false }),
      htmlB
    )
    assert.equal(replaceCount, 0, '展开 A 卡步骤绝不能触发 replaceChild')
    assert.equal(afterStepsB.changed, false, '未变化的当前卡 B 必须命中缓存跳过')
    assert.equal(afterStepsB.el, cardBEl as unknown as HTMLElement, 'B 卡根节点引用必须严格 ===')
    assert.equal(cardBEl.querySelector('.card-title'), cardBTitleEl, 'B 卡内部子节点引用必须严格 ===')
    assert.equal(cardBEl.getAttribute('data-inline-layout-sig'), '300:zh', 'B 卡测量签名必须原样保留')

    // A 卡自身外层壳子与未变子控件也必须原地保留（绝不销毁重建导致 :hover 边框闪灰白！）
    assert.equal(afterStepsA.changed, true)
    assert.equal(afterStepsA.mountedFresh, false)
    assert.equal(afterStepsA.el, cardAEl as unknown as HTMLElement, 'A 卡外层 <article> 壳子必须严格 === 保留')
    assert.equal(cardAEl.querySelector('[data-action="toggle-steps"]'), stepsToggleBefore, '被点击的步骤按钮本体必须 === 保留')
    assert.equal(cardAEl.querySelector('[data-action="toggle-working-children"]'), navBtnBefore, '未变按钮必须 === 保留')
    assert.equal(stepsToggleBefore.getAttribute('aria-expanded'), 'true')
    assert.ok(cardAEl.querySelector('.task-steps-list'), '步骤清单应原地插入')
    assert.equal(cardAEl.getAttribute('style'), '--beam-delay: -1820.5ms;', '运行期 --beam-delay 相位必须原样保留')
    assert.equal(cardALiveDur.textContent, '7分钟', 'data-live-since 实时计时文本绝不能闪空')
    assert.equal(cardAEl.getAttribute('data-inline-layout-sig'), null, '内容变化的 A 卡应清掉旧 inlineLayoutSig 以便重测')

    // 2. 点击 A 卡展开子任务抽屉，再点击第 2 条子任务展开详情
    const [afterDrawerA, afterDrawerB] = syncList(
      renderSampleCardA({ stepsOpen: true, drawerOpen: true, detailOpen: false }),
      htmlB
    )
    assert.equal(afterDrawerA.el, cardAEl as unknown as HTMLElement)
    assert.equal(afterDrawerB.el, cardBEl as unknown as HTMLElement)
    const drawerEl = cardAEl.querySelector('.subtask-drawer')!
    const subRow1Before = drawerEl.children[0]
    const subRow2Before = drawerEl.children[1]

    const [afterDetailA, afterDetailB] = syncList(
      renderSampleCardA({ stepsOpen: true, drawerOpen: true, detailOpen: true }),
      htmlB
    )
    assert.equal(replaceCount, 0)
    assert.equal(afterDetailA.el, cardAEl as unknown as HTMLElement)
    assert.equal(afterDetailB.el, cardBEl as unknown as HTMLElement)
    assert.equal(cardAEl.querySelector('.subtask-drawer'), drawerEl, '抽屉容器必须原地复用')
    assert.equal(drawerEl.children[0], subRow1Before, '未变化的兄弟子任务行必须严格 ===')
    assert.equal(drawerEl.children[1], subRow2Before, '展开详情的子任务行壳子必须原地复用')
    assert.ok(subRow2Before.querySelector('.subtask-detail-panel'), '子任务详情面板应原地插入目标行')
  })

  test('点当前卡自身展开/收起时，外层 .card.is-current 壳子严格 === 保留且不重置流光动画相位', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    let replaceCount = 0

    const initialHtml = renderSampleCurrentCardB({ drawerOpen: false, isSubtaskBeam: true })
    const initialRec = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, undefined, initialHtml, {
      cache,
      parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
      replaceInPlace: (p, f, e) => {
        replaceCount += 1
        p.replaceChild(f, e)
      }
    })
    const currentCardEl = initialRec.el as unknown as MiniElement
    listEl.appendChild(currentCardEl)
    currentCardEl.setAttribute('style', '--beam-delay: -2450.0ms;')

    const expandedHtml = renderSampleCurrentCardB({ drawerOpen: true, isSubtaskBeam: true })
    const afterExpand = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      currentCardEl as unknown as HTMLElement,
      expandedHtml,
      {
        cache,
        parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
        replaceInPlace: (p, f, e) => {
          replaceCount += 1
          p.replaceChild(f, e)
        }
      }
    )

    assert.equal(replaceCount, 0)
    assert.equal(afterExpand.el, currentCardEl as unknown as HTMLElement, '当前卡自身展开绝不替换外层 <article>')
    assert.equal(afterExpand.mountedFresh, false)
    assert.equal(currentCardEl.getAttribute('style'), '--beam-delay: -2450.0ms;', '流光 --beam-delay 必须保持连续不重置')
    assert.ok(currentCardEl.querySelector('.subtask-drawer'), '当前卡子任务抽屉应原地挂载')

    // 再次收起同样原地保留外层壳子与流光相位
    const afterCollapse = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      currentCardEl as unknown as HTMLElement,
      initialHtml,
      {
        cache,
        parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
        replaceInPlace: (p, f, e) => {
          replaceCount += 1
          p.replaceChild(f, e)
        }
      }
    )
    assert.equal(replaceCount, 0)
    assert.equal(afterCollapse.el, currentCardEl as unknown as HTMLElement)
    assert.equal(currentCardEl.querySelector('.subtask-drawer'), null)
    assert.equal(currentCardEl.getAttribute('style'), '--beam-delay: -2450.0ms;')
  })

  test('根节点标签发生变化时安全回退 replaceInPlace 并更新缓存', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const oldEl = parseMiniHtml('<div class="card" data-card-id="x">old</div>', doc)
    listEl.appendChild(oldEl)

    assert.equal(
      patchCardElementInPlace(
        oldEl as unknown as HTMLElement,
        parseMiniHtml('<article class="card" data-card-id="x">new</article>', doc) as unknown as HTMLElement
      ),
      false
    )

    let replaced = 0
    const nextHtml = '<article class="card" data-card-id="x">new</article>'
    const res = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, oldEl as unknown as HTMLElement, nextHtml, {
      cache,
      parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
      replaceInPlace: (p, f, e) => {
        replaced += 1
        p.replaceChild(f, e)
      }
    })
    assert.equal(replaced, 1)
    assert.equal(res.mountedFresh, true)
    assert.equal((res.el as unknown as MiniElement).tagName, 'ARTICLE')
    assert.equal(cache.get(res.el), nextHtml)
  })
})

describe('ui/cardDomPatch — 流光 CSS 0% 零瞬闪与 panel.ts 接入不变量', () => {
  test('app.css 流光关键帧 0% 帧完全隐藏静默、绿卡流光色系协调、悬停不破绿且尊重 reduced-motion', () => {
    const css = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')

    // 1. subtask-sheen-sweep 必须前段静默隐藏（0% 帧 opacity: 0 且在左外侧），绝不在 0% 起点瞬闪
    const kfStart = css.indexOf('@keyframes subtask-sheen-sweep')
    assert.ok(kfStart >= 0)
    const kfEnd = css.indexOf('\n}', kfStart)
    const kfBlock = css.slice(kfStart, kfEnd + 2)
    const restLead = kfBlock.match(
      /0%\s*,\s*([0-9.]+)%\s*\{[\s\S]*?transform:\s*translate3d\(\s*(-?[0-9.]+)%\s*,\s*0\s*,\s*0\s*\)\s*;[\s\S]*?opacity:\s*0\s*;/
    )
    assert.ok(restLead, 'subtask-sheen-sweep 0% 帧必须处于左外侧且 opacity: 0，彻底杜绝挂载/重绘首帧瞬闪')
    assert.ok(Number(restLead[1]) >= 60, '静默前段需占 >= 60% 周期以留出充足间隔')
    assert.ok(Number(restLead[2]) <= -100)

    // 2. 柔和翠绿当前卡上的流光必须覆盖柔和翠绿色系变量（亮/暗主题均覆盖）
    assert.ok(css.includes('.card.is-running-beam.is-current:not('))
    assert.ok(css.includes('html.dark .card.is-running-beam.is-current:not('))

    // 3. 柔和翠绿当前卡 hover 不得被普通悬停规则覆写闪色
    assert.ok(css.includes('.card.is-clickable:not(.is-current):hover'))
    assert.ok(css.includes('.card.is-current.is-clickable:hover'))

    // 4. 遵守 reduced-motion 且零 transition: all
    assert.ok(css.includes('.card.is-running-beam::before,\n  .card.is-subtask.is-running-beam::before { animation: none; opacity: 0; }'))
    assert.equal(/transition:\s*all\b/i.test(css), false)
  })

  test('panel.ts 全部卡片列表与分段标题同步路径均接入 reconcileCardNodeInPlace 且保护已有 --beam-delay', () => {
    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const calls = panelSrc.match(/reconcileCardNodeInPlace\(/g) ?? []
    assert.ok(calls.length >= 3, 'syncReviewListDom / paintVirtualWindow / syncCardListDom 路径必须全部接入就地 patch')
    const beamGuards = panelSrc.match(/!hasWorkingBeamDelay\(beamEl\)/g) ?? []
    assert.equal(beamGuards.length, 2, 'grouped 与 flat 两条运行中路径均须保护已存在的 --beam-delay 不被覆写')
  })

  test('光标诚实（Cursor Honesty）不变量：当前卡主体、激活态 Tab/分段/日期、静态徽标、只读步骤与禁用按钮均为 default/not-allowed，内部真按钮保持 pointer', () => {
    const css = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')

    // 1. 当前卡与当前子任务行主体为 default 且 hover 不变蓝/不亮框（柔和翠绿独占聚焦）
    assert.ok(css.includes('.card.is-clickable.is-current { cursor: default; }'))
    assert.ok(
      css.includes(
        '.card.is-current.is-clickable:hover { border-color: var(--active-emerald-border); background: var(--active-emerald-bg); }'
      )
    )
    const curSubBlockRule = css.match(/\.subtask-tree-row\.is-current \.subtask-block\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(curSubBlockRule.includes('cursor: default;'), '当前态子任务块主体必须为 cursor: default')
    assert.ok(css.includes('.subtask-tree-row.is-current .subtask-block:hover'))
    const clickableSubBlockRule = css.match(/\.subtask-block\[data-subtask-open\]\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(clickableSubBlockRule.includes('cursor: pointer;'), '可跳转整块子任务必须为 cursor: pointer')
    const staticSubBlockRule = css.match(/\.subtask-block\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(staticSubBlockRule.includes('cursor: default;'), '不可跳转静态子任务块默认必须为 cursor: default')

    // 2. 已激活态 Tab / 模式切换 / 分段开关 / 日期胶囊 / 静态徽标 / 只读步骤行均为 cursor: default
    for (const sel of ['.mode-btn.active', '.tab-btn.active', '.running-view-btn.is-active', '.day-pill.active', '.badge', '.task-steps-list', '.task-step-row']) {
      const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const block = css.match(new RegExp(`${escaped}\\s*\\{[\\s\\S]*?\\}`))?.[0] ?? ''
      assert.ok(block.includes('cursor: default;'), `${sel} 必须显式声明 cursor: default`)
    }

    // 3. 禁用与 aria-disabled 按钮绝不显示 cursor: pointer
    const disabledRule = css.match(/button:disabled,\s*\[aria-disabled='true'\]\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(disabledRule.includes('cursor: not-allowed;'), 'disabled 与 aria-disabled 按钮必须为 cursor: not-allowed')

    // 4. 卡片内部真正可点击子控件与热区保持 cursor: pointer
    for (const sel of ['.task-steps-toggle', '.btn-nav-chip-hit', '.subtask-steps-hit', '.subtask-quote-btn', '.card-quote-btn', '.inline-expand-btn']) {
      const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const block = css.match(new RegExp(`${escaped}\\s*\\{[\\s\\S]*?\\}`))?.[0] ?? ''
      assert.ok(block.includes('cursor: pointer;'), `${sel} 作为真实交互热区必须保持 cursor: pointer`)
    }
  })

  test('归组主卡运行中子任务行接入错峰柔和流光（等待行不挂载），并在原地 patch 与兄弟行移位时保留连续相位', () => {
    // 1. 错峰步长 ~1.5s，相邻行绝不同步齐闪
    assert.equal(GROUPED_SUBTASK_SHEEN_STAGGER_MS, 1500)
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((i) => resolveGroupedSubtaskSheenDelayMs(i)),
      [0, 1500, 3000, 4500, 600, 2100]
    )

    const mkSub = (id: string, overrides: Partial<ReviewCard> = {}): ReviewCard => ({
      id,
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      bucket: 'working',
      needsDecision: false,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: `wt-${id}`,
      workspace: `worker-${id}`,
      repo: 'demo-repo',
      paneKey: `pane-${id}`,
      title: `Worker ${id}`,
      replyPreview: '',
      updatedAt: 1_700_000_000_000,
      workingSinceAt: 1_700_000_000_000,
      reviewSinceAt: null,
      completedAt: null,
      ...overrides
    })

    const subA = mkSub('sub-a')
    const subWait = mkSub('sub-wait', { rawState: 'done', waitingForChildren: true, workingPhase: 'waiting_children' })
    const subB = mkSub('sub-b')
    const subC = mkSub('sub-c')

    const drawerHtml = renderSubtaskTreeDrawer('parent-1', [subA, subWait, subB, subC], {
      currentId: 'sub-c',
      compact: false,
      now: 1_700_000_120_000,
      locale: 'zh',
      collapsedDetailIds: new Set<string>(),
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === 'sub-c'
    })

    const rows = drawerHtml.split('<div class="subtask-tree-row')
    assert.equal(rows.length, 5)
    // subA (running #0) -> 0ms
    assert.ok(rows[1].includes('data-subtask-sheen="1" style="--beam-delay: 0ms;"'))
    // subWait (waiting) -> no sheen
    assert.equal(rows[2].includes('data-subtask-sheen="1"'), false)
    // subB (running #1) -> 1500ms
    assert.ok(rows[3].includes('data-subtask-sheen="1" style="--beam-delay: 1500ms;"'))
    // subC (running #2, is-current) -> 3000ms
    assert.ok(rows[4].includes('data-subtask-sheen="1" style="--beam-delay: 3000ms;"'))

    // 2. 当 subA 结束后 subB 顶上成为第 0 条时，cardDomPatch 原地复用 subB 节点并保留其既有 --beam-delay: 1500ms，绝不跳相闪动
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const cardBefore = `<article class="card is-clickable" data-card-id="parent-1">${drawerHtml}</article>`
    const init = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, undefined, cardBefore, {
      cache,
      parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    const cardEl = init.el as unknown as MiniElement
    listEl.appendChild(cardEl)
    const drawerEl = cardEl.querySelector('.subtask-drawer')!
    const subBRowBefore = drawerEl.children[2]
    assert.equal(subBRowBefore.getAttribute('style'), '--beam-delay: 1500ms;')

    const drawerAfterSubAFinished = renderSubtaskTreeDrawer('parent-1', [subB, subC], {
      currentId: 'sub-c',
      compact: false,
      now: 1_700_000_125_000,
      locale: 'zh',
      collapsedDetailIds: new Set<string>(),
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === 'sub-c'
    })
    const cardAfter = `<article class="card is-clickable" data-card-id="parent-1">${drawerAfterSubAFinished}</article>`
    const patched = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      cardEl as unknown as HTMLElement,
      cardAfter,
      {
        cache,
        parseHtml: (h) => parseMiniHtml(h, doc) as unknown as HTMLElement,
        replaceInPlace: (p, f, e) => p.replaceChild(f, e)
      }
    )
    assert.equal(patched.el, cardEl as unknown as HTMLElement)
    assert.equal(drawerEl.children[0], subBRowBefore, 'subB 行节点必须严格 === 原地复用')
    assert.equal(
      subBRowBefore.getAttribute('style'),
      '--beam-delay: 1500ms;',
      '兄弟行结束导致索引前移时，已运行行的 --beam-delay 相位必须原样保留不重播'
    )

    // 3. CSS 接线（流光与激活聚焦统一提升至整块 .subtask-block）、正延迟前基础隐藏态与 reduced-motion 护栏
    const css = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')
    const subBlockBase = css.match(/\.subtask-block\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(subBlockBase.includes('border: 1px solid transparent;'), '未激活 .subtask-block 默认无静态边框')
    assert.ok(subBlockBase.includes('background: transparent;'), '未激活 .subtask-block 默认透明底色')

    const subBlockCurrent = css.match(/\.subtask-tree-row\.is-current \.subtask-block\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(subBlockCurrent.includes('background: var(--active-emerald-bg);'), '激活态柔和翠绿底色必须包住整块 .subtask-block')
    assert.ok(subBlockCurrent.includes('border-color: var(--active-emerald-border);'), '激活态对称 1px 翠绿描边必须包住整块 .subtask-block')

    const subSheenBlockWrap =
      css.match(/\.subtask-tree-row\[data-subtask-sheen='1'\] \.subtask-block\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(subSheenBlockWrap.includes('overflow: hidden;'), '运行中子任务流光容器 .subtask-block 必须开启 overflow: hidden 裁剪圆角')
    assert.ok(subSheenBlockWrap.includes('isolation: isolate;'))

    const subSheenContentLayer =
      css.match(/\.subtask-tree-row\[data-subtask-sheen='1'\] \.subtask-block > \*\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(subSheenContentLayer.includes('z-index: 1;'), '子任务头部、引用按钮与展开步骤须在流光层之上')

    const subSheenBeforeBlock =
      css.match(/\.subtask-tree-row\[data-subtask-sheen='1'\] \.subtask-block::before\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(subSheenBeforeBlock.includes('opacity: 0;'), '归组子任务流光伪元素基础态必须为 opacity: 0，避免正延迟等待期提前显露')
    assert.ok(subSheenBeforeBlock.includes('transform: translate3d(-115%, 0, 0);'))
    assert.ok(subSheenBeforeBlock.includes('z-index: 0;'))
    assert.equal(css.includes(".subtask-tree-row[data-subtask-sheen='1'] .subtask-tree-main::before"), false, '流光不得退回仅挂首行 .subtask-tree-main')
    assert.ok(css.includes(".subtask-tree-row[data-subtask-sheen='1'].is-current"))
    assert.ok(css.includes('animation: subtask-sheen-sweep var(--sub-sheen-period, 5.4s) linear var(--beam-delay, 0ms) infinite;'))
    assert.ok(css.includes(".subtask-tree-row[data-subtask-sheen='1'] .subtask-block::before {\n    animation: none;\n    opacity: 0;\n  }"))

    // 4. .subtask-block 节点本身在原地 patch 中保持 === 复用
    const subBBlockBefore = subBRowBefore.querySelector('.subtask-block')
    assert.ok(subBBlockBefore, '子任务行内必须由 .subtask-block 包裹头部与详情')
    assert.equal(subBRowBefore.querySelector('.subtask-block'), subBBlockBefore)
  })

  test('父卡在常态 ↔ 含当前子任务浅高亮 ↔ 折叠抽屉切换时，外层 .card 原地复用且保留 --beam-delay 相位', () => {
    const doc = { activeElement: null as MiniElement | null }
    const parent = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()

    const normalHtml = `<article class="card is-clickable is-running-beam" data-card-id="chat:p1" data-duration-tier="normal"><div class="card-meta"><div class="card-meta-main"><span>AlphaBot</span></div><div class="card-tags"><span class="badge badge-running"><i class="dot"></i><span data-live-since="1000"></span></span></div></div><div class="card-title">主任务</div><div class="btn-row nav-chip-bar"><button class="btn-nav-chip-hit is-expanded" type="button" data-action="toggle-working-children" data-id="chat:p1" aria-expanded="true"><span class="btn btn-xs btn-nav-chip is-expanded"><span>子任务 (1)</span></span></button></div><div class="subtask-drawer" data-subtask-drawer="chat:p1"><div class="subtask-tree-row" data-subtask-row="1" style="--beam-delay: 0ms;"><div class="subtask-tree-top"><div class="subtask-tree-main" data-subtask-open="chat:c1">c1</div></div></div></div></article>`

    const childFocusedExpandedHtml = `<article class="card is-clickable has-current-child is-running-beam" data-card-id="chat:p1" data-duration-tier="normal"><div class="card-meta"><div class="card-meta-main"><span>AlphaBot</span></div><div class="card-tags"><span class="badge card-child-current-badge" title="正在查看子任务：c1"><i class="dot"></i><span>含当前子任务</span></span><span class="badge badge-running"><i class="dot"></i><span data-live-since="1000"></span></span></div></div><div class="card-title">主任务</div><div class="btn-row nav-chip-bar"><button class="btn-nav-chip-hit is-expanded has-current-child" type="button" data-action="toggle-working-children" data-id="chat:p1" aria-expanded="true"><span class="btn btn-xs btn-nav-chip is-expanded has-current-child"><i class="subtasks-current-dot"></i><span>子任务 (1)</span></span></button></div><div class="subtask-drawer" data-subtask-drawer="chat:p1"><div class="subtask-tree-row is-current" data-subtask-row="1" style="--beam-delay: 0ms;"><div class="subtask-tree-top"><div class="subtask-tree-main" data-subtask-open="chat:c1">c1</div></div></div></div></article>`

    const childFocusedCollapsedHtml = `<article class="card is-clickable has-current-child is-running-beam" data-card-id="chat:p1" data-duration-tier="normal"><div class="card-meta"><div class="card-meta-main"><span>AlphaBot</span></div><div class="card-tags"><span class="badge card-child-current-badge" title="正在查看子任务：c1"><i class="dot"></i><span>含当前子任务</span></span><span class="badge badge-running"><i class="dot"></i><span data-live-since="1000"></span></span></div></div><div class="card-title">主任务</div><div class="btn-row nav-chip-bar"><button class="btn-nav-chip-hit has-current-child" type="button" data-action="toggle-working-children" data-id="chat:p1" aria-expanded="false"><span class="btn btn-xs btn-nav-chip has-current-child"><i class="subtasks-current-dot"></i><span>子任务 (1)</span></span></button></div></article>`

    const parse = (h: string) => parseMiniHtml(h, doc) as unknown as HTMLElement
    const first = reconcileCardNodeInPlace(parent as unknown as HTMLElement, undefined, normalHtml, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    parent.appendChild(first.el as unknown as MiniNode)
    const rootCard = first.el
    rootCard.setAttribute('style', '--beam-delay: -2345.6ms;')

    const step2 = reconcileCardNodeInPlace(parent as unknown as HTMLElement, rootCard, childFocusedExpandedHtml, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    assert.equal(step2.el, rootCard, '切换至含当前子任务浅高亮时必须原地复用外层 <article>')
    assert.equal(step2.mountedFresh, false)
    assert.ok(rootCard.classList.contains('has-current-child'))
    assert.equal(rootCard.classList.contains('is-current'), false)
    assert.equal(rootCard.getAttribute('style'), '--beam-delay: -2345.6ms;')

    const step3 = reconcileCardNodeInPlace(parent as unknown as HTMLElement, rootCard, childFocusedCollapsedHtml, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    assert.equal(step3.el, rootCard, '手动折叠子任务抽屉时必须原地复用外层 <article>')
    assert.ok(rootCard.classList.contains('has-current-child'), '折叠后父级浅高亮依然保持')
    assert.equal(rootCard.getAttribute('style'), '--beam-delay: -2345.6ms;')
  })

  test('默认展开的子任务进度/详情区手动折叠后，轮询局部 patch 不反弹、新子任务默认展开且保留外层 <article> 与 --beam-delay', () => {
    const mkSub = (id: string, overrides: Partial<ReviewCard> = {}): ReviewCard => ({
      id,
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      bucket: 'working',
      needsDecision: false,
      activeChildCount: 0,
      waitingForChildren: false,
      worktreeId: `wt-${id}`,
      workspace: id,
      repo: 'demo-repo',
      paneKey: `pane-${id}`,
      title: `任务 ${id}`,
      promptPreview: `执行 ${id} 的任务摘要`,
      replyPreview: '',
      updatedAt: 1_700_000_000_000,
      workingSinceAt: 1_700_000_000_000,
      reviewSinceAt: null,
      completedAt: null,
      ...overrides
    })

    const subSteps = mkSub('sub-steps', {
      taskSteps: [
        { title: '步骤 1', status: 'done' },
        { title: '步骤 2', status: 'in_progress' }
      ]
    })
    const subDetail = mkSub('sub-detail')
    const subNew = mkSub('sub-new', {
      taskSteps: [{ title: '新子任务步骤', status: 'in_progress' }]
    })

    const collapsed = new Set<string>()
    const renderCardHtml = (children: ReviewCard[], now: number): string => {
      const drawer = renderSubtaskTreeDrawer('parent-p', children, {
        currentId: null,
        compact: false,
        now,
        locale: 'zh',
        collapsedDetailIds: collapsed,
        isBusy: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: () => false
      })
      return `<article class="card is-clickable is-running-beam" data-card-id="parent-p"><div class="card-title">父任务</div>${drawer}</article>`
    }

    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const parse = (h: string) => parseMiniHtml(h, doc) as unknown as HTMLElement

    // 1. 首次挂载：带 checklist 与仅详情两个子任务全部默认展开
    const mount = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      undefined,
      renderCardHtml([subSteps, subDetail], 1_700_000_060_000),
      { cache, parseHtml: parse, replaceInPlace: (p, f, e) => p.replaceChild(f, e) }
    )
    listEl.appendChild(mount.el as unknown as MiniNode)
    const cardEl = mount.el as unknown as MiniElement
    cardEl.setAttribute('style', '--beam-delay: -1800ms;')
    assert.ok(cardEl.querySelector('[data-subtask-detail="sub-steps"]'), '步骤子任务默认展开')
    assert.ok(cardEl.querySelector('[data-subtask-detail="sub-detail"]'), '仅详情子任务默认展开')

    // 2. 手动折叠 sub-steps 后局部 patch：原地移除 sub-steps 详情面板，保留 sub-detail 展开与外层 <article> / --beam-delay
    assert.equal(toggleWorkingSubtaskDetailExpanded('sub-steps', collapsed), false)
    const afterCollapse = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      cardEl as unknown as HTMLElement,
      renderCardHtml([subSteps, subDetail], 1_700_000_065_000),
      { cache, parseHtml: parse, replaceInPlace: (p, f, e) => p.replaceChild(f, e) }
    )
    assert.equal(afterCollapse.el, cardEl as unknown as HTMLElement)
    assert.equal(cardEl.getAttribute('style'), '--beam-delay: -1800ms;')
    assert.equal(cardEl.querySelector('[data-subtask-detail="sub-steps"]'), null, '手动折叠后应收起')
    assert.ok(cardEl.querySelector('[data-subtask-detail="sub-detail"]'), '未折叠的同级子任务保持展开')

    // 3. 轮询刷新并新增进行中子任务 sub-new：sub-steps 绝不反弹展开，sub-new 自动默认展开
    const afterPoll = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      cardEl as unknown as HTMLElement,
      renderCardHtml([subSteps, subDetail, subNew], 1_700_000_120_000),
      { cache, parseHtml: parse, replaceInPlace: (p, f, e) => p.replaceChild(f, e) }
    )
    assert.equal(afterPoll.el, cardEl as unknown as HTMLElement)
    assert.equal(cardEl.getAttribute('style'), '--beam-delay: -1800ms;')
    assert.equal(cardEl.querySelector('[data-subtask-detail="sub-steps"]'), null, '轮询刷新绝不反弹展开')
    assert.ok(cardEl.querySelector('[data-subtask-detail="sub-detail"]'))
    assert.ok(cardEl.querySelector('[data-subtask-detail="sub-new"]'), '新出现的进行中子任务自动默认展开')
  })

  test('in-place patch preserves focused inline title rename input node and typed draft across background polls', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const parse = (h: string) => parseMiniHtml(h, doc) as unknown as HTMLElement

    const html1 = `<article class="card is-clickable" data-card-id="chat:e1"><div class="card-meta"><span class="card-time">1m</span></div><div class="card-title is-editing" data-card-rename-wrap="chat:e1"><input class="card-title-input" type="text" data-rename-input="chat:e1" value="旧标题" /></div></article>`
    const html2 = `<article class="card is-clickable" data-card-id="chat:e1"><div class="card-meta"><span class="card-time">2m</span></div><div class="card-title is-editing" data-card-rename-wrap="chat:e1"><input class="card-title-input" type="text" data-rename-input="chat:e1" value="旧标题" /></div></article>`

    const mounted = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, undefined, html1, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    listEl.appendChild(mounted.el as unknown as MiniNode)
    const cardEl = mounted.el as unknown as MiniElement
    const inputEl = cardEl.querySelector('[data-rename-input="chat:e1"]')!
    doc.activeElement = inputEl
    ;(inputEl as unknown as { value: string }).value = '用户正在输入的新标题'

    const patched = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, cardEl as unknown as HTMLElement, html2, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    assert.equal(patched.el, cardEl as unknown as HTMLElement)
    assert.equal(cardEl.querySelector('[data-rename-input="chat:e1"]'), inputEl, 'focused rename input node must stay strictly ===')
    assert.equal((inputEl as unknown as { value: string }).value, '用户正在输入的新标题', 'focused rename input draft must never be overwritten by poll patch')
  })

  test('in-place patch preserves focused direct reply textarea node and typed draft across background polls', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const parse = (h: string) => parseMiniHtml(h, doc) as unknown as HTMLElement

    const html1 = `<article class="card is-clickable" data-card-id="chat:u1"><div class="card-meta"><span class="card-time">1m</span></div><div class="reply-box reply-box-direct"><textarea class="textarea-input reply-direct-input" rows="2" data-reply-input="chat:u1" data-reply-direct="1"></textarea><div class="reply-direct-bar"><button class="btn reply-read-btn" type="button" data-action="complete" data-id="chat:u1">✓ 已读</button><span class="reply-submit-wrap" data-hover-tooltip="⌘/Ctrl + Enter 发送"><button class="btn reply-submit-btn" type="button" data-action="submit-reply" data-id="chat:u1" data-reply-submit="chat:u1" disabled>发送</button></span><button class="icon-btn reply-snooze-btn" type="button" data-action="snooze" data-id="chat:u1"></button></div></div></article>`
    const html2 = `<article class="card is-clickable" data-card-id="chat:u1"><div class="card-meta"><span class="card-time">2m</span></div><div class="reply-box reply-box-direct"><textarea class="textarea-input reply-direct-input" rows="2" data-reply-input="chat:u1" data-reply-direct="1"></textarea><div class="reply-direct-bar"><button class="btn reply-read-btn" type="button" data-action="complete" data-id="chat:u1">✓ 已读</button><span class="reply-submit-wrap" data-hover-tooltip="⌘/Ctrl + Enter 发送"><button class="btn reply-submit-btn" type="button" data-action="submit-reply" data-id="chat:u1" data-reply-submit="chat:u1" disabled>发送</button></span><button class="icon-btn reply-snooze-btn" type="button" data-action="snooze" data-id="chat:u1"></button></div></div></article>`

    const mounted = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, undefined, html1, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    listEl.appendChild(mounted.el as unknown as MiniNode)
    const cardEl = mounted.el as unknown as MiniElement
    const taEl = cardEl.querySelector('[data-reply-input="chat:u1"]')!
    doc.activeElement = taEl
    ;(taEl as unknown as { value: string }).value = '正在输入的追问草稿'

    const patched = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, cardEl as unknown as HTMLElement, html2, {
      cache,
      parseHtml: parse,
      replaceInPlace: (p, f, e) => p.replaceChild(f, e)
    })
    assert.equal(patched.el, cardEl as unknown as HTMLElement)
    assert.equal(cardEl.querySelector('[data-reply-input="chat:u1"]'), taEl, 'focused direct reply textarea must stay strictly ===')
    assert.equal((taEl as unknown as { value: string }).value, '正在输入的追问草稿', 'focused direct reply draft must never be overwritten by poll patch')
  })

  test('v0.10.1 unread -> read in-place patch: keeps card DOM identity, list order index, direct reply bar & draft intact while removing NEW badge', () => {
    const doc = { activeElement: null as MiniElement | null }
    const listEl = new MiniElement('div', doc)
    const cache = new WeakMap<HTMLElement, string>()
    const parse = (h: string) => parseMiniHtml(h, doc) as unknown as HTMLElement

    const renderPendingCard = (id: string, isRead: boolean) => {
      const badge = !isRead
        ? `<span class="badge card-unread-new-badge" data-unread-badge="1"><i class="card-unread-new-dot" aria-hidden="true"></i><span>NEW</span></span>`
        : ''
      const markUnreadBtn = isRead
        ? `<button class="icon-btn card-head-icon-btn card-mark-unread-btn" type="button" data-action="mark-unread" data-id="${id}"></button>`
        : ''
      const bar = !isRead
        ? `<div class="reply-direct-bar is-unread-bar"><button class="btn reply-mark-read-btn" type="button" data-action="mark-read" data-id="${id}">已读</button><button class="btn btn-solid-success btn-mark-read reply-complete-btn" type="button" data-action="complete" data-id="${id}">完成</button><span class="reply-submit-wrap"><button class="btn btn-solid-accent reply-submit-btn" type="button" data-action="submit-reply" data-id="${id}" disabled>发送</button></span><button class="icon-btn reply-snooze-btn" type="button" data-action="snooze" data-id="${id}"></button></div>`
        : `<div class="reply-direct-bar"><button class="btn btn-solid-success btn-mark-read reply-read-btn" type="button" data-action="complete" data-id="${id}">✓ 已完成</button><span class="reply-submit-wrap"><button class="btn btn-solid-accent reply-submit-btn" type="button" data-action="submit-reply" data-id="${id}" disabled>发送</button></span><button class="icon-btn reply-snooze-btn" type="button" data-action="snooze" data-id="${id}"></button></div>`
      return `<article class="card is-clickable ${isRead ? 'is-read-pending is-current' : 'is-unread-pending'}" data-card-id="${id}" data-read-state="${isRead ? 'read' : 'unread'}"><div class="card-meta"><div class="card-meta-main"><span class="card-meta-time">10m</span><span class="card-meta-left">ws · claude</span></div><div class="card-tags">${badge}${markUnreadBtn}</div></div><div class="card-title">Title ${id}</div><div class="reply-box reply-box-direct"><textarea class="textarea-input reply-direct-input" rows="2" data-reply-input="${id}" data-reply-direct="1"></textarea>${bar}</div></article>`
    }

    const ids = ['chat:top', 'chat:mid', 'chat:bot']
    const mountedCards = ids.map((id) => {
      const res = reconcileCardNodeInPlace(listEl as unknown as HTMLElement, undefined, renderPendingCard(id, false), {
        cache,
        parseHtml: parse,
        replaceInPlace: (p, f, e) => p.replaceChild(f, e)
      })
      listEl.appendChild(res.el as unknown as MiniNode)
      return res.el as unknown as MiniElement
    })

    const topCard = mountedCards[0]
    const topTa = topCard.querySelector('[data-reply-input="chat:top"]')!
    const topBar = topCard.querySelector('.reply-direct-bar')!
    doc.activeElement = topTa
    ;(topTa as unknown as { value: string }).value = '半截草稿不能丢'
    assert.ok(topCard.querySelector('[data-unread-badge="1"]'), 'unread card initially shows NEW badge')

    // Simulate clicking card (`card.open` / `card.markRead`) in default All view: top card becomes read IN PLACE.
    const patchedTop = reconcileCardNodeInPlace(
      listEl as unknown as HTMLElement,
      topCard as unknown as HTMLElement,
      renderPendingCard('chat:top', true),
      {
        cache,
        parseHtml: parse,
        replaceInPlace: (p, f, e) => p.replaceChild(f, e)
      }
    )

    assert.equal(patchedTop.el, topCard as unknown as HTMLElement, 'outer <article> must stay strictly ===')
    assert.equal(listEl.children.indexOf(topCard), 0, 'card DOM index must remain 0 (zero jump)')
    assert.deepEqual(
      listEl.children.map((c) => c.getAttribute('data-card-id')),
      ids,
      'sibling card order must stay untouched'
    )
    assert.equal(topCard.getAttribute('data-read-state'), 'read')
    assert.equal(topCard.querySelector('[data-unread-badge="1"]'), null, 'NEW badge must be removed on markRead')
    assert.ok(topCard.querySelector('[data-action="mark-unread"]'), 'mark-unread icon button appears cleanly')
    assert.equal(topCard.querySelector('[data-action="mark-read"]'), null, 'Read button replaced by ✓ Done CTA')
    assert.equal(topCard.querySelector('.reply-direct-bar'), topBar, 'reply-direct-bar container reused in place')
    assert.equal(topCard.querySelector('[data-reply-input="chat:top"]'), topTa, 'textarea node reused in place')
    assert.equal((topTa as unknown as { value: string }).value, '半截草稿不能丢', 'typed draft preserved across read transition')
  })
})
