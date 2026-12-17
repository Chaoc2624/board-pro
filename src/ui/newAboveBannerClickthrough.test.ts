// Behavioural regression tests for the floating "↑ N new pending" (`#new-above-pill`) overlay banner.
// Mounts the real `panel.ts` against a minimal DOM harness with simulated geometry and full pointer/mouse/click
// event sequences to guarantee that:
// 1. The pill lives inside the isolated `#new-above-dock` overlay sibling (never inside `#review-list` flow).
// 2. `pointerdown` / `mousedown` never hide the pill prematurely or leak into `#review-list`.
// 3. Clicking the pill only clears the banner and scrolls to top — never triggering underlying card
//    `complete` / `snooze` / `reply` / `card.open` handlers, even if follow-up/stray clicks land on the
//    underlying card's buttons immediately after the pill hides.
//
// All fixtures are fictional.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ReviewBucket, ReviewCard } from '../protocol'
import { FLOATING_BANNER_CLICK_COOLDOWN_MS } from './scrollAnchor'

const BUCKETS: ReviewBucket[] = ['review', 'working', 'snoozed', 'done']

type Listener = (ev: any) => unknown

interface Rect {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

function attrsOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of tag.matchAll(/([a-zA-Z_:][-\w:.]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2]
  return out
}

function camel(name: string): string {
  return name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
}

class FakeEl {
  tagName: string
  readonly dataset: Record<string, string> = {}
  readonly attrs: Record<string, string> = {}
  readonly classes = new Set<string>()
  readonly listeners = new Map<string, Listener[]>()
  readonly children: FakeEl[] = []
  readonly style: Record<string, any> = {
    setProperty(this: Record<string, string>, k: string, v: string) {
      this[k] = v
    },
    removeProperty(this: Record<string, string>, k: string) {
      delete this[k]
    }
  }
  parentElement: FakeEl | null = null
  hidden = false
  disabled = false
  value = ''
  textContent = ''
  scrollTop = 0
  clientWidth = 320
  scrollCalls: Array<{ top: number; behavior?: string }> = []
  content: { firstElementChild: FakeEl | null } = { firstElementChild: null }
  rectProvider: (() => Rect) | null = null
  private html = ''

  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase()
  }

  get className(): string {
    return [...this.classes].join(' ')
  }
  set className(v: string) {
    this.classes.clear()
    for (const c of v.split(/\s+/).filter(Boolean)) this.classes.add(c)
  }

  get classList() {
    const self = this
    return {
      add: (...c: string[]) => c.forEach((x) => self.classes.add(x)),
      remove: (...c: string[]) => c.forEach((x) => self.classes.delete(x)),
      contains: (c: string) => self.classes.has(c),
      toggle(c: string, force?: boolean) {
        const on = force === undefined ? !self.classes.has(c) : force
        if (on) self.classes.add(c)
        else self.classes.delete(c)
        return on
      }
    }
  }

  get firstChild(): FakeEl | null {
    return this.children[0] ?? null
  }
  get firstElementChild(): FakeEl | null {
    return this.children[0] ?? null
  }

  get innerHTML(): string {
    return this.html
  }
  set innerHTML(v: string) {
    this.html = v
    this.children.length = 0
    if (this.tagName === 'TEMPLATE') this.content = { firstElementChild: parseFirstElement(v) }
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value)
    if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value)
  }
  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name] : null
  }
  removeAttribute(name: string): void {
    delete this.attrs[name]
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(): void {}

  /** Dispatches an event and bubbles up `parentElement` unless `stopPropagation()` is called. */
  dispatchBubble(type: string, extra: Record<string, unknown> = {}): { defaultPrevented: boolean; propagationStopped: boolean } {
    let defaultPrevented = false
    let propagationStopped = false
    const ev = {
      type,
      target: this,
      button: 0,
      clientX: 160,
      clientY: 96,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {
        defaultPrevented = true
      },
      stopPropagation() {
        propagationStopped = true
      },
      ...extra
    }
    let cur: FakeEl | null = this
    while (cur) {
      for (const fn of cur.listeners.get(type) ?? []) fn(ev)
      if (propagationStopped) break
      cur = cur.parentElement
    }
    return { defaultPrevented, propagationStopped }
  }

  scrollTo(opts: { top: number; behavior?: string } | number): void {
    if (typeof opts === 'number') {
      this.scrollCalls.push({ top: opts })
      this.scrollTop = opts
    } else {
      this.scrollCalls.push({ top: opts.top, behavior: opts.behavior })
      this.scrollTop = opts.top
    }
  }

  getBoundingClientRect(): Rect {
    if (this.rectProvider) return this.rectProvider()
    return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
  }

  appendChild(child: FakeEl): FakeEl {
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this
    this.children.push(child)
    return child
  }
  insertBefore(child: FakeEl, ref: FakeEl | null): FakeEl {
    if (child.parentElement) child.parentElement.removeChild(child)
    child.parentElement = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx >= 0) this.children.splice(idx, 0, child)
    else this.children.push(child)
    return child
  }
  replaceChild(fresh: FakeEl, old: FakeEl): FakeEl {
    const idx = this.children.indexOf(old)
    if (idx < 0) return old
    if (fresh.parentElement) fresh.parentElement.removeChild(fresh)
    old.parentElement = null
    fresh.parentElement = this
    this.children[idx] = fresh
    return old
  }
  removeChild(child: FakeEl): FakeEl {
    const idx = this.children.indexOf(child)
    if (idx >= 0) this.children.splice(idx, 1)
    child.parentElement = null
    return child
  }
  remove(): void {
    this.parentElement?.removeChild(this)
  }
  contains(node: FakeEl | null): boolean {
    if (!node) return false
    if (node === this) return true
    return this.children.some((c) => c.contains(node))
  }
  matches(sel: string): boolean {
    if (sel === 'button.new-above-pill') return this.tagName === 'BUTTON' && this.classes.has('new-above-pill')
    if (sel === '[data-action]') return 'action' in this.dataset
    if (sel === '[data-card-open]') return 'cardOpen' in this.dataset
    if (sel === '[data-card-id]') return 'cardId' in this.dataset
    return false
  }
  closest(sel: string): FakeEl | null {
    const parts = sel.split(',').map((s) => s.trim())
    let cur: FakeEl | null = this
    while (cur) {
      if (parts.some((p) => cur!.matches(p))) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelector(sel: string): FakeEl | null {
    for (const c of this.children) {
      if (c.matches(sel)) return c
      const nested = c.querySelector(sel)
      if (nested) return nested
    }
    return null
  }
  querySelectorAll(): FakeEl[] {
    return []
  }
  focus(): void {}
  blur(): void {}
}

function parseFirstElement(html: string): FakeEl | null {
  const tags = [...html.trim().matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)]
  if (tags.length === 0) return null
  const build = (name: string, rest: string): FakeEl => {
    const el = new FakeEl(name)
    const attrs = attrsOf(rest)
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v
      else el.setAttribute(k, v)
    }
    return el
  }
  return build(tags[0][1], tags[0][2])
}

function makeReviewCard(id: string, reviewSinceAt: number): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'claude',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-demo',
    workspace: 'demo-workspace',
    repo: 'demo-repo',
    paneKey: `pane-${id}`,
    title: `Demo pending card ${id}`,
    replyPreview: 'Demo reply content ready for review.',
    updatedAt: reviewSinceAt,
    workingSinceAt: null,
    reviewSinceAt,
    completedAt: null
  }
}

function makeSnapshot(ids: readonly string[], revision: number): BoardSnapshot {
  const baseTs = 1_700_000_000_000
  const cards = ids.map((id, i) => makeReviewCard(id, baseTs + (ids.length - i) * 1000 + revision * 10_000))
  return {
    cards,
    archivedCards: [],
    workspaces: [{ name: 'demo-workspace', repo: 'demo-repo', reviewCount: cards.length, workingCount: 0, snoozedCount: 0 }],
    focusedWorkspace: null,
    focusedSessionId: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: cards.length,
      needsDecision: 0,
      working: 0,
      workingRoots: 0,
      workingSubtasks: 0,
      workingTotal: 0,
      snoozed: 0,
      done: 0,
      turnHistory: 0,
      archived: 0
    },
    revision,
    refreshedAt: baseTs + revision * 1000,
    error: null
  }
}

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function copySources(): string {
  const parent = path.join(SRC_DIR, '..', '.orca', 'tmp-panel-instances')
  mkdirSync(parent, { recursive: true })
  const dest = mkdtempSync(path.join(parent, 'banner-'))
  const copyDir = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true })
    for (const name of readdirSync(from)) {
      const src = path.join(from, name)
      if (statSync(src).isDirectory()) copyDir(src, path.join(to, name))
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) writeFileSync(path.join(to, name), readFileSync(src, 'utf8'), 'utf8')
    }
  }
  copyDir(SRC_DIR, dest)
  return dest
}

class BannerHarness {
  readonly els = new Map<string, FakeEl>()
  readonly stageEl = new FakeEl('div')
  readonly reviewListEl = new FakeEl('div')
  readonly dockEl = new FakeEl('div')
  readonly pillEl = new FakeEl('button')
  readonly tabBtns: FakeEl[] = BUCKETS.map((b) => {
    const el = new FakeEl('button')
    el.className = 'tab-btn'
    el.setAttribute('data-tab', b)
    return el
  })
  readonly modeBtns: FakeEl[] = (['review', 'worklog', 'todos'] as const).map((m) => {
    const el = new FakeEl('button')
    el.className = 'mode-btn'
    el.setAttribute('data-mode', m)
    return el
  })
  readonly pushHandlers = new Map<string, Listener[]>()
  readonly rpcCalls: Array<{ name: string; params: unknown }> = []
  readonly cardHeights = new Map<string, number>()
  private tmpDir = ''
  private savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  private fakeNow = 10_000
  private origDateNow = Date.now

  constructor(private readonly initial: BoardSnapshot) {
    this.stageEl.className = 'review-list-stage'
    this.reviewListEl.className = 'scroll-pane'
    this.dockEl.className = 'new-above-dock'
    this.dockEl.hidden = true
    this.pillEl.className = 'new-above-pill'
    this.pillEl.setAttribute('data-action', 'scroll-review-top')
    this.pillEl.rectProvider = () => ({ left: 100, right: 220, top: 84, bottom: 110, width: 120, height: 26 })
    this.dockEl.appendChild(this.pillEl)
    this.stageEl.appendChild(this.reviewListEl)
    this.stageEl.appendChild(this.dockEl)

    this.reviewListEl.rectProvider = () => ({ top: 80, bottom: 580, left: 0, right: 320, width: 320, height: 500 })

    this.els.set('review-list', this.reviewListEl)
    this.els.set('new-above-dock', this.dockEl)
    this.els.set('new-above-pill', this.pillEl)
  }

  el(id: string): FakeEl {
    let el = this.els.get(id)
    if (!el) {
      el = new FakeEl(id.startsWith('view-') ? 'section' : 'div')
      this.els.set(id, el)
    }
    return el
  }

  private setGlobal(name: string, value: unknown): void {
    if (!this.savedGlobals.has(name)) this.savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }

  advanceNow(ms: number): void {
    this.fakeNow += ms
  }

  /** Assigns realistic stacked vertical rects to all mounted cards inside `#review-list` based on current `scrollTop`. */
  installCardRects(): void {
    const containerTop = 80
    const subbarH = 26
    const gap = 8
    for (const child of this.reviewListEl.children) {
      if (child.tagName !== 'ARTICLE' || !child.dataset.cardId) continue
      child.rectProvider = () => {
        const cards = this.reviewListEl.children.filter((c) => c.tagName === 'ARTICLE' && c.dataset.cardId)
        let y = containerTop + 12 + subbarH + gap - this.reviewListEl.scrollTop
        for (const c of cards) {
          const h = this.cardHeights.get(c.dataset.cardId) ?? 160
          if (c === child) return { top: y, bottom: y + h, left: 12, right: 308, width: 296, height: h }
          y += h + gap
        }
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
      }
    }
  }

  async boot(): Promise<void> {
    const self = this
    Date.now = () => self.fakeNow

    const doc = {
      hidden: false,
      activeElement: null,
      body: new FakeEl('body'),
      documentElement: new FakeEl('html'),
      getElementById: (id: string) => (id === 'wl-range-pills' ? null : self.el(id)),
      createElement: (tag: string) => new FakeEl(tag),
      contains: () => false,
      querySelector: (sel: string) => (sel === '.tab-btn[data-tab="review"]' ? self.tabBtns[0] : null),
      querySelectorAll: (sel: string) => (sel === '.tab-btn' ? self.tabBtns : sel === '.mode-btn' ? self.modeBtns : []),
      addEventListener: () => {},
      removeEventListener: () => {}
    }
    const win = {
      innerWidth: 320,
      innerHeight: 640,
      getSelection: () => null,
      addEventListener: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {}
    }
    const orcaApi = {
      on: () => {},
      storage: {
        get: async () => null,
        set: async () => {}
      },
      plugin: {
        on: (event: string, fn: Listener) => self.pushHandlers.set(event, [...(self.pushHandlers.get(event) ?? []), fn]),
        request: async (name: string, params?: unknown) => {
          self.rpcCalls.push({ name, params })
          if (name === 'board.get') return self.initial
          if (name === 'worklog.get') return { entries: [], days: [], projects: [], agents: [], refreshedAt: 1 }
          if (name === 'todo.get') return { items: [], workspaces: [], agents: [], updatedAt: 1 }
          return { ok: true }
        }
      }
    }

    this.setGlobal('document', doc)
    this.setGlobal('window', win)
    this.setGlobal('orca', orcaApi)
    this.setGlobal('navigator', { clipboard: undefined })

    this.tmpDir = copySources()
    await import(pathToFileURL(path.join(this.tmpDir, 'ui', 'panel.ts')).href)
    await this.settle()
    this.installCardRects()
  }

  dispose(): void {
    Date.now = this.origDateNow
    for (const [name, desc] of this.savedGlobals) {
      if (desc) Object.defineProperty(globalThis, name, desc)
      else delete (globalThis as Record<string, unknown>)[name]
    }
    this.savedGlobals.clear()
    if (this.tmpDir) rmSync(this.tmpDir, { recursive: true, force: true })
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setTimeout(r, 0))
  }

  async push(snapshot: BoardSnapshot): Promise<void> {
    this.installCardRects()
    for (const fn of this.pushHandlers.get('board.changed') ?? []) fn(snapshot)
    await this.settle()
    this.installCardRects()
  }

  actionCalls(): Array<{ name: string; params: unknown }> {
    return this.rpcCalls.filter((c) => c.name !== 'board.get')
  }
}

describe('ui/newAboveBannerClickthrough — 悬浮「↑ 新增 X 条待审」胶囊防穿透回归测试', () => {
  test('向下滚动后新待审到达：胶囊独立挂载在 #new-above-dock（不在 #review-list 流内），完整 pointerdown/mousedown/click 序列绝不穿透底层卡片按钮', async () => {
    const h = new BannerHarness(makeSnapshot(['c1', 'c2', 'c3'], 1))
    try {
      await h.boot()
      // 用户向下滚动 220px，c1 的底栏操作区正好停在视口顶部下方
      h.reviewListEl.scrollTop = 220

      // 后台推送顶部新增 2 条待审卡
      await h.push(makeSnapshot(['c-new-1', 'c-new-2', 'c1', 'c2', 'c3'], 2))

      // 1. 胶囊必须展示在独立覆盖层 #new-above-dock 中，且 #review-list 内绝对不能混入 .new-above-pill
      assert.equal(h.dockEl.hidden, false, 'new-above-dock must be visible when new cards arrive above viewport')
      assert.ok(h.pillEl.textContent.includes('2'), `expected banner label to include count 2, got: ${h.pillEl.textContent}`)
      assert.equal(
        h.reviewListEl.children.some((c) => c.classes.has('new-above-pill')),
        false,
        '#review-list must never contain .new-above-pill in its scroll flow'
      )

      // 清空引导期 RPC（如 board.get / panel.visibility / panel.syncActiveChat），只断言交互阶段的 RPC
      h.rpcCalls.length = 0

      // 统计是否有任何胶囊事件冒泡到 reviewListEl 或 stageEl
      let stageSawPointerDown = 0
      let stageSawMouseDown = 0
      let stageSawClick = 0
      h.stageEl.addEventListener('pointerdown', () => {
        stageSawPointerDown += 1
      })
      h.stageEl.addEventListener('mousedown', () => {
        stageSawMouseDown += 1
      })
      h.stageEl.addEventListener('click', () => {
        stageSawClick += 1
      })

      // 2. 派发 pointerdown -> mousedown -> pointerup -> mouseup：按下阶段绝不提前隐藏胶囊，且全部阻止冒泡
      const pd = h.pillEl.dispatchBubble('pointerdown', { clientX: 155, clientY: 96 })
      assert.equal(pd.propagationStopped, true, 'pointerdown on pill must stop propagation')
      assert.equal(h.dockEl.hidden, false, 'pointerdown must NOT hide pill before click completes')

      const md = h.pillEl.dispatchBubble('mousedown', { clientX: 155, clientY: 96 })
      assert.equal(md.defaultPrevented, true, 'mousedown on pill must preventDefault to avoid sticky/focus scroll')
      assert.equal(md.propagationStopped, true, 'mousedown on pill must stop propagation')
      assert.equal(h.dockEl.hidden, false, 'mousedown must NOT hide pill before click completes')

      const pu = h.pillEl.dispatchBubble('pointerup', { clientX: 155, clientY: 96 })
      assert.equal(pu.propagationStopped, true, 'pointerup on pill must stop propagation')
      const mu = h.pillEl.dispatchBubble('mouseup', { clientX: 155, clientY: 96 })
      assert.equal(mu.propagationStopped, true, 'mouseup on pill must stop propagation')
      assert.equal(h.dockEl.hidden, false, 'mouseup must NOT hide pill before click fires')

      // 3. 派发 click：执行滚回顶部 + 隐藏胶囊，且不冒泡
      const ck = h.pillEl.dispatchBubble('click', { clientX: 155, clientY: 96 })
      assert.equal(ck.defaultPrevented, true)
      assert.equal(ck.propagationStopped, true)
      assert.equal(h.dockEl.hidden, true, 'click must hide new-above-dock')
      assert.equal(h.reviewListEl.scrollCalls.length, 1, 'click must scroll review list to top')
      assert.deepEqual(h.reviewListEl.scrollCalls[0], { top: 0, behavior: 'smooth' })
      assert.equal(stageSawPointerDown, 0)
      assert.equal(stageSawMouseDown, 0)
      assert.equal(stageSawClick, 0)
      assert.deepEqual(h.actionCalls(), [], 'clicking pill must not trigger any card RPC')

      // 4. 模拟胶囊刚隐藏后的瞬间连点/穿透：事件落到正下方卡片的「完成」「暂缓」「回复」按钮及卡片打开区
      const makeUnderlyingBtn = (action: string, id: string): FakeEl => {
        const b = new FakeEl('button')
        b.setAttribute('data-action', action)
        b.setAttribute('data-id', id)
        return b
      }
      const completeBtn = makeUnderlyingBtn('complete', 'c1')
      const snoozeBtn = makeUnderlyingBtn('snooze', 'c1')
      const replyBtn = makeUnderlyingBtn('reply', 'c1')
      const cardSurface = new FakeEl('article')
      cardSurface.setAttribute('data-card-open', 'c1')
      cardSurface.appendChild(completeBtn)
      cardSurface.appendChild(snoozeBtn)
      cardSurface.appendChild(replyBtn)
      h.reviewListEl.appendChild(cardSurface)

      h.advanceNow(40)
      for (const target of [completeBtn, snoozeBtn, replyBtn, cardSurface]) {
        const rPd = target.dispatchBubble('pointerdown', { clientX: 155, clientY: 96 })
        const rMd = target.dispatchBubble('mousedown', { clientX: 155, clientY: 96 })
        const rCk = target.dispatchBubble('click', { clientX: 155, clientY: 96 })
        assert.equal(rPd.defaultPrevented, true, 'stray pointerdown within cooldown must be suppressed')
        assert.equal(rMd.defaultPrevented, true, 'stray mousedown within cooldown must be suppressed')
        assert.equal(rCk.defaultPrevented, true, 'stray click within cooldown must be suppressed')
      }
      await h.settle()
      assert.deepEqual(
        h.actionCalls(),
        [],
        'underlying complete / snooze / reply / open actions must NEVER fire during post-banner click-through guard'
      )

      // 5. 冷却期结束后，用户正常点击底层卡片「完成」按钮必须恢复可用
      h.advanceNow(FLOATING_BANNER_CLICK_COOLDOWN_MS + 20)
      completeBtn.dispatchBubble('pointerdown', { clientX: 155, clientY: 96 })
      completeBtn.dispatchBubble('click', { clientX: 155, clientY: 96 })
      await h.settle()
      assert.equal(
        h.actionCalls().some((c) => c.name === 'card.complete' && (c.params as { id?: string })?.id === 'c1'),
        true,
        'card.complete must work normally after cooldown expires'
      )
    } finally {
      h.dispose()
    }
  })

  test('切出待审 Tab 或滚回顶部时自动隐藏独立覆盖层 #new-above-dock 并清零新增提示', async () => {
    const h = new BannerHarness(makeSnapshot(['c1', 'c2', 'c3'], 1))
    try {
      await h.boot()
      h.reviewListEl.scrollTop = 220
      await h.push(makeSnapshot(['c-new-1', 'c1', 'c2', 'c3'], 2))
      assert.equal(h.dockEl.hidden, false)

      // 滚动回顶部 -> 监听 scroll 自动隐藏覆盖层
      h.reviewListEl.scrollTop = 0
      h.reviewListEl.dispatchBubble('scroll')
      assert.equal(h.dockEl.hidden, true, 'scrolling back to top must hide new-above-dock')

      // 再次向下滚并推入新卡 -> 切换 Tab 到 working -> 必须立刻隐藏覆盖层
      h.reviewListEl.scrollTop = 220
      await h.push(makeSnapshot(['c-new-2', 'c-new-1', 'c1', 'c2', 'c3'], 3))
      assert.equal(h.dockEl.hidden, false)

      const workingBtn = h.tabBtns.find((b) => b.dataset.tab === 'working')!
      workingBtn.dispatchBubble('click')
      await h.settle()
      assert.equal(h.dockEl.hidden, true, 'switching away from review tab must hide new-above-dock')
    } finally {
      h.dispose()
    }
  })
})
