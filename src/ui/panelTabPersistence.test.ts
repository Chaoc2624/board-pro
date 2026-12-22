// Behavioural regression tests for Review bucket tab stability.
//
// The panel (`panel.ts`) is a top-level script, so these tests mount the REAL panel code against a tiny fake DOM
// and a fake `orca` frame API (no Orca window, screenshots or computer-use involved), then drive it the way the
// user and the background worker do: manual tab clicks, mode switches, `board.changed` pushes, `card.open`
// responses and panel restarts. After every step the visible tab must still be the last one the user picked
// by hand, and nothing but a manual click may ever write the persisted tab preference.
//
// All fixtures are fictional (no real session ids, item numbers, local paths or private conversations).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type {
  BoardQueryDoneInput,
  BoardQueryDoneResult,
  BoardSearchResult,
  BoardSnapshot,
  ReviewBucket,
  ReviewCard,
  TurnHistoryCard
} from '../protocol'
import { computeDoneAuthoritativeCounts, queryDonePage } from '../donePagination'
import { DONE_PAGE_SAFE_BUDGET_BYTES, fitBoardViewCacheForStorage, measureJsonBytes, PANEL_MESSAGE_SAFE_BUDGET_BYTES } from '../storageBudget'
import { ACTIVE_TAB_PREF_KEY, type TopReviewTab } from './reviewTabAutoSwitch'

const BUCKETS: ReviewBucket[] = ['review', 'working', 'snoozed', 'done']
const TOP_TABS: TopReviewTab[] = ['review', 'working', 'done']
const VIEW_CACHE_KEY = 'board-view-cache-v1'

// ---------------------------------------------------------------------------------------------------------------
// Minimal fake DOM
// ---------------------------------------------------------------------------------------------------------------

type Listener = (ev: any) => unknown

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
  scrollTop = 0
  clientHeight = 640
  clientWidth = 300
  scrollHeight = 640
  value = ''
  private _textContent = ''
  get textContent(): string {
    return this._textContent
  }
  set textContent(v: string) {
    this._textContent = v
    this.html = v
    this.children.length = 0
  }
  content: { firstElementChild: FakeEl | null } = { firstElementChild: null }
  html = ''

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
  dispatch(type: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ target: this, stopPropagation() {}, preventDefault() {}, ...ev })
  }
  click(): void {
    this.dispatch('click')
  }

  contains(node: unknown): boolean {
    if (node === this) return true
    return this.children.some((c) => c.contains(node))
  }
  removeChild(node: FakeEl): FakeEl {
    const i = this.children.indexOf(node)
    if (i >= 0) this.children.splice(i, 1)
    node.parentElement = null
    return node
  }
  appendChild(node: FakeEl): FakeEl {
    return this.insertBefore(node, null)
  }
  insertBefore(node: FakeEl, ref: FakeEl | null): FakeEl {
    const old = this.children.indexOf(node)
    if (old >= 0) this.children.splice(old, 1)
    const at = ref ? this.children.indexOf(ref) : -1
    if (at >= 0) this.children.splice(at, 0, node)
    else this.children.push(node)
    node.parentElement = this
    return node
  }

  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = []
    const walk = (el: FakeEl): void => {
      for (const c of el.children) {
        if (c.matches(sel)) out.push(c)
        walk(c)
      }
    }
    walk(this)
    return out
  }
  matches(sel: string): boolean {
    // Only the simple selectors the panel uses on list rows: `article[data-card-id]`, `.cls`, `[data-x]`.
    const m = /^([a-z]+)?((?:\.[\w-]+)*)(?:\[(data-[\w-]+)\])?$/.exec(sel.trim())
    if (!m) return false
    if (m[1] && this.tagName.toLowerCase() !== m[1]) return false
    for (const cls of (m[2] || '').split('.').filter(Boolean)) if (!this.classes.has(cls)) return false
    if (m[3] && !(m[3] in this.attrs)) return false
    return true
  }
  closest(): FakeEl | null {
    return null
  }
  focus(): void {}
  blur(): void {}
  scrollIntoView(): void {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }
  }
}

/** Parses the first element of an HTML string (plus nested elements that carry `data-card-id`). */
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
  const root = build(tags[0][1], tags[0][2])
  root.html = html
  for (const t of tags.slice(1)) {
    if (/data-card-id=/.test(t[2])) root.appendChild(build(t[1], t[2]))
  }
  return root
}

// ---------------------------------------------------------------------------------------------------------------
// Fixtures (fictional)
// ---------------------------------------------------------------------------------------------------------------

function makeCard(id: string, bucket: ReviewBucket, workspace = 'demo-workspace'): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'claude',
    rawState: bucket === 'working' ? 'working' : 'done',
    bucket,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: `wt-${workspace}`,
    workspace,
    repo: 'demo-repo',
    paneKey: `pane-${id}`,
    title: `Demo task ${id}`,
    replyPreview: 'Demo reply preview.',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: bucket === 'working' ? 1_700_000_000_000 : null,
    reviewSinceAt: bucket === 'review' ? 1_700_000_000_000 : null,
    completedAt: bucket === 'done' ? 1_700_000_000_000 : null
  }
}

function makeWorkspaceSnapshot(
  entries: Array<{ id: string; bucket: ReviewBucket; workspace?: string }>,
  revision: number
): BoardSnapshot {
  const cards = entries.map((e) => makeCard(e.id, e.bucket, e.workspace ?? 'demo-workspace'))
  const count = (b: ReviewBucket): number => cards.filter((c) => c.bucket === b).length
  const wsNames = [...new Set(cards.map((c) => c.workspace))]
  const workspaces = (wsNames.length > 0 ? wsNames : ['demo-workspace']).map((name) => ({
    name,
    repo: 'demo-repo',
    reviewCount: cards.filter((c) => c.workspace === name && c.bucket === 'review').length,
    workingCount: cards.filter((c) => c.workspace === name && c.bucket === 'working').length,
    snoozedCount: cards.filter((c) => c.workspace === name && c.bucket === 'snoozed').length
  }))
  return {
    cards,
    archivedCards: [],
    workspaces,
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
      review: count('review'),
      needsDecision: 0,
      working: count('working'),
      workingRoots: count('working'),
      workingSubtasks: 0,
      workingTotal: count('working'),
      snoozed: count('snoozed'),
      done: count('done'),
      turnHistory: 0,
      archived: 0
    },
    revision,
    refreshedAt: 1_700_000_000_000 + revision,
    error: null
  }
}

function makeSnapshot(placement: Record<string, ReviewBucket>, revision: number, error: string | null = null): BoardSnapshot {
  const cards = Object.entries(placement).map(([id, bucket]) => makeCard(id, bucket))
  const count = (b: ReviewBucket): number => cards.filter((c) => c.bucket === b).length
  return {
    cards,
    archivedCards: [],
    workspaces: [{ name: 'demo-workspace', repo: 'demo-repo', reviewCount: count('review'), workingCount: count('working'), snoozedCount: count('snoozed') }],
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
      review: count('review'),
      needsDecision: 0,
      working: count('working'),
      workingRoots: count('working'),
      workingSubtasks: 0,
      workingTotal: count('working'),
      snoozed: count('snoozed'),
      done: count('done'),
      turnHistory: 0,
      archived: 0
    },
    revision,
    refreshedAt: 1_700_000_000_000 + revision,
    error
  }
}

const EMPTY_TITLE: Record<ReviewBucket, string> = {
  review: 'No pending items',
  working: 'No active sessions',
  snoozed: 'No snoozed sessions',
  done: 'No completed items'
}

// ---------------------------------------------------------------------------------------------------------------
// Panel harness: copies the UI sources to a throw-away dir so every mount gets a fresh module instance
// (the runner's loader ignores `?query` cache busting), installs fake globals, boots the real panel.ts.
// ---------------------------------------------------------------------------------------------------------------

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void }
function defer<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function copySources(): string {
  // Lives under the git-ignored `.orca/` folder: the runner's loader only resolves extensionless imports inside the plugin.
  const parent = path.join(SRC_DIR, '..', '.orca', 'tmp-panel-instances')
  mkdirSync(parent, { recursive: true })
  const dest = mkdtempSync(path.join(parent, 'instance-'))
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

interface MountOptions {
  /** Persisted plugin storage, shared across mounts to model a plugin restart. */
  storage: Map<string, unknown>
  /** What `board.get` returns on boot. */
  initial: BoardSnapshot
  /** Optional gate that holds back the persisted-tab read (to model a click that races boot). */
  holdTabRead?: Promise<void>
  /** Optional hook for `card.open` responses. */
  onOpen?: (id: string) => BoardSnapshot | null
  /** Optional hook for `card.markRead` responses. */
  onMarkRead?: (id: string) => BoardSnapshot | null
  /** Optional hook for `card.markUnread` responses. */
  onMarkUnread?: (id: string) => BoardSnapshot | null
  /** Optional hook for `card.complete` responses (may be async to model optimistic deferral). */
  onComplete?: (id: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  /** Optional hook for `card.snooze` responses (may be async to model optimistic deferral). */
  onSnooze?: (id: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  /** Optional hook for `card.reply` responses. */
  onReply?: (id: string, text: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  /** Optional hook for `item.answer` responses. */
  onAnswerItem?: (id: string, answer: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  /** Optional hook for `board.queryDone` pagination/search RPC. */
  onQueryDone?: (input: BoardQueryDoneInput) => Promise<BoardQueryDoneResult> | BoardQueryDoneResult
  /** Optional hook for `board.search` RPC. */
  onSearch?: (input: { query: string; workspace?: string; includeArchived?: boolean }) => Promise<BoardSearchResult> | BoardSearchResult
  /** Optional hooks for `card.reopen` / `card.archive` / `card.unarchive`. */
  onReopen?: (id: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  onArchive?: (id: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  onUnarchive?: (id: string) => Promise<BoardSnapshot | null> | BoardSnapshot | null
  /** Optional hook for `todo.get` responses. */
  todos?: {
    items: Array<{
      id: string
      title: string
      status: 'todo' | 'doing' | 'done'
      priority: 'high' | 'medium' | 'low'
      createdAt: number
      updatedAt: number
    }>
    workspaces: Array<{ id: string; name: string; project: string }>
    agents: string[]
    updatedAt: number
  }
}

class PanelHarness {
  readonly els = new Map<string, FakeEl>()
  readonly tabBtns: FakeEl[] = TOP_TABS.map((b) => {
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
  readonly storageWrites: Array<[string, unknown]> = []
  readonly pushHandlers = new Map<string, Listener[]>()
  readonly requests: string[] = []
  readonly pendingTimeouts = new Map<number, () => void>()
  private timerSeq = 0
  private tmpDir = ''
  private savedGlobals = new Map<string, PropertyDescriptor | undefined>()

  constructor(private readonly opts: MountOptions) {}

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

  async boot(): Promise<void> {
    const self = this
    const documentListeners = new Map<string, Listener[]>()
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
      addEventListener: (type: string, fn: Listener) => documentListeners.set(type, [...(documentListeners.get(type) ?? []), fn]),
      removeEventListener: () => {}
    }
    const win = {
      innerWidth: 320,
      innerHeight: 640,
      getSelection: () => null,
      addEventListener: () => {},
      requestAnimationFrame: (fn: () => void) => {
        const id = ++self.timerSeq
        self.pendingTimeouts.set(id, fn)
        return id
      },
      cancelAnimationFrame: (id: number) => void self.pendingTimeouts.delete(id),
      setTimeout: (fn: () => void) => {
        const id = ++self.timerSeq
        self.pendingTimeouts.set(id, fn)
        return id
      },
      clearTimeout: (id: number) => void self.pendingTimeouts.delete(id),
      setInterval: () => ++self.timerSeq,
      clearInterval: () => {}
    }
    const opts = this.opts
    const orcaApi = {
      on: () => {},
      storage: {
        get: async (key: string) => {
          if (key === ACTIVE_TAB_PREF_KEY && opts.holdTabRead) await opts.holdTabRead
          return opts.storage.has(key) ? opts.storage.get(key) : null
        },
        set: async (key: string, value: unknown) => {
          self.storageWrites.push([key, value])
          opts.storage.set(key, value)
        }
      },
      plugin: {
        on: (event: string, fn: Listener) => self.pushHandlers.set(event, [...(self.pushHandlers.get(event) ?? []), fn]),
        request: async (name: string, params?: { id?: string; text?: string; answer?: string }) => {
          self.requests.push(name)
          if (name === 'board.get') return opts.initial
          if (name === 'board.queryDone') {
            if (opts.onQueryDone) {
              return await opts.onQueryDone(params as unknown as BoardQueryDoneInput)
            }
            return queryDonePage(opts.initial, (params ?? { subView: 'all', offset: 0 }) as unknown as BoardQueryDoneInput)
          }
          if (name === 'board.search' && opts.onSearch) {
            return await opts.onSearch(params as unknown as { query: string; workspace?: string; includeArchived?: boolean })
          }
          if (name === 'card.open') {
            const snapshot = opts.onOpen?.(params?.id ?? '') ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.reopen') {
            const snapshot = (await opts.onReopen?.(params?.id ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.archive') {
            const snapshot = (await opts.onArchive?.(params?.id ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.unarchive') {
            const snapshot = (await opts.onUnarchive?.(params?.id ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.markRead') {
            const snapshot = opts.onMarkRead?.(params?.id ?? '') ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.markUnread') {
            const snapshot = opts.onMarkUnread?.(params?.id ?? '') ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.complete') {
            const snapshot = (await opts.onComplete?.(params?.id ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.snooze') {
            const snapshot = (await opts.onSnooze?.(params?.id ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'card.reply') {
            const snapshot = (await opts.onReply?.(params?.id ?? '', params?.text ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'item.answer') {
            const snapshot = (await opts.onAnswerItem?.(params?.id ?? '', params?.answer ?? '')) ?? undefined
            return { ok: true, snapshot }
          }
          if (name === 'worklog.get') return { entries: [], days: [], projects: [], agents: [], refreshedAt: 1 }
          if (name === 'todo.get') return opts.todos ?? { items: [], workspaces: [], agents: [], updatedAt: 1 }
          return { ok: true }
        }
      }
    }
    this.setGlobal('document', doc)
    this.setGlobal('window', win)
    this.setGlobal('orca', orcaApi)
    this.setGlobal('navigator', { clipboard: undefined })
    this.setGlobal('CSS', { escape: (v: string) => v })

    this.tmpDir = copySources()
    await import(pathToFileURL(path.join(this.tmpDir, 'ui', 'panel.ts')).href)
    await this.settle()
  }

  dispose(): void {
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

  /** Fires every pending one-shot timer (optimistic-focus expiry, toast timeouts, ...). */
  async fireTimers(): Promise<void> {
    const due = [...this.pendingTimeouts.entries()]
    this.pendingTimeouts.clear()
    for (const [, fn] of due) fn()
    await this.settle()
  }

  async clickTab(bucket: TopReviewTab): Promise<void> {
    this.tabBtns.find((b) => b.dataset.tab === bucket)!.click()
    await this.settle()
  }
  async clickMode(mode: 'review' | 'worklog' | 'todos'): Promise<void> {
    this.modeBtns.find((b) => b.dataset.mode === mode)!.click()
    await this.settle()
  }
  async push(snapshot: BoardSnapshot): Promise<void> {
    for (const fn of this.pushHandlers.get('board.changed') ?? []) fn(snapshot)
    await this.settle()
  }
  async clickCard(id: string): Promise<void> {
    const target = { closest: (sel: string) => (sel === '[data-card-open]' ? { dataset: { cardOpen: id } } : null) }
    this.el('review-list').dispatch('click', { target, clientX: 0, clientY: 0 })
    await this.settle()
  }
  async clickDoneSubView(view: string): Promise<void> {
    const target = {
      closest: (sel: string) => (sel === '[data-action]' ? { dataset: { action: 'set-done-view', view } } : null)
    }
    this.el('review-subbar-host').dispatch('click', { target, clientX: 0, clientY: 0 })
    await this.settle()
  }
  async clickSubbarAction(action: string, extraDataset?: Record<string, string>): Promise<void> {
    const btn = {
      dataset: { action, ...(extraDataset ?? {}) },
      disabled: false,
      getAttribute: () => null
    }
    const target = {
      closest: (sel: string) => (sel === '[data-action]' ? btn : null)
    }
    this.el('review-subbar-host').dispatch('click', { target, clientX: 0, clientY: 0, stopPropagation: () => {} })
    await this.settle()
  }
  subbarHtml(): string {
    const host = this.el('review-subbar-host')
    if (host.hidden) return ''
    return host.children.length > 0 ? host.children.map((c) => c.innerHTML).join('\n') : host.innerHTML
  }
  todoSubbarHtml(): string {
    const host = this.el('todo-subbar-host')
    if (host.hidden) return ''
    return host.children.length > 0 ? host.children.map((c) => c.innerHTML).join('\n') : host.innerHTML
  }
  async clickAction(action: string, id: string, extraDataset?: Record<string, string>): Promise<void> {
    const btn = {
      dataset: { action, id, ...(extraDataset ?? {}) },
      disabled: false,
      getAttribute: () => null
    }
    const target = {
      closest: (sel: string) => (sel === '[data-action]' ? btn : null)
    }
    this.el('review-list').dispatch('click', { target, clientX: 0, clientY: 0, stopPropagation: () => {} })
    await this.settle()
  }
  async submitInlineReply(id: string, text: string): Promise<void> {
    const ta = {
      dataset: { replyInput: id, replyDirect: '1' },
      value: text,
      style: {} as Record<string, string>,
      scrollHeight: 44,
      closest: (sel: string) => (sel === '[data-reply-input]' ? ta : null),
      classList: { remove: () => {}, toggle: () => {} },
      removeAttribute: () => {}
    }
    this.el('review-list').dispatch('input', { target: ta })
    await this.settle()
    await this.clickAction('submit-reply', id)
  }

  /** The tab the user sees: the single highlighted tab button (class + aria-selected must agree). */
  visibleTab(): TopReviewTab {
    const active = this.tabBtns.filter((b) => b.classes.has('active'))
    assert.equal(active.length, 1, 'exactly one tab button must be highlighted')
    assert.equal(active[0].attrs['aria-selected'], 'true')
    for (const b of this.tabBtns) if (b !== active[0]) assert.equal(b.attrs['aria-selected'], 'false')
    return active[0].dataset.tab as TopReviewTab
  }
  listCardIds(): string[] {
    return this.el('review-list').children.map((c) => c.dataset.cardId).filter((x): x is string => Boolean(x))
  }
  listHtml(): string {
    return this.el('review-list').innerHTML
  }
  persistedTabWrites(): unknown[] {
    return this.storageWrites.filter(([k]) => k === ACTIVE_TAB_PREF_KEY).map(([, v]) => v)
  }

  /** Asserts the panel is still parked on `expected` and renders that bucket's content, not another one's. */
  assertParkedOn(expected: TopReviewTab, snapshot: BoardSnapshot, label: string): void {
    assert.equal(this.visibleTab(), expected, `${label}: visible tab must stay on ${expected}`)
    const inBucket = snapshot.cards.filter((c) => c.bucket === expected).map((c) => c.id)
    if (inBucket.length === 0) {
      if (expected !== 'done') {
        assert.ok(this.listHtml().includes(EMPTY_TITLE[expected]), `${label}: empty state of ${expected} must be shown`)
        assert.deepEqual(this.listCardIds(), [], `${label}: no cards of other buckets may leak into ${expected}`)
      }
    } else {
      assert.deepEqual([...this.listCardIds()].sort(), [...inBucket].sort(), `${label}: list must show only ${expected} cards`)
    }
  }
}

async function withPanel(opts: MountOptions, body: (h: PanelHarness) => Promise<void>): Promise<void> {
  const h = new PanelHarness(opts)
  try {
    await h.boot()
    await body(h)
  } finally {
    h.dispose()
  }
}

/** Every card moves to the next bucket (review→working→snoozed→done→review). */
function rotate(placement: Record<string, ReviewBucket>): Record<string, ReviewBucket> {
  const out: Record<string, ReviewBucket> = {}
  for (const [id, b] of Object.entries(placement)) out[id] = BUCKETS[(BUCKETS.indexOf(b) + 1) % BUCKETS.length]
  return out
}

const SPREAD: Record<string, ReviewBucket> = {
  'demo-a': 'review',
  'demo-b': 'working',
  'demo-c': 'snoozed',
  'demo-d': 'done'
}

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

describe('ui/panelTabPersistence — the visible tab only ever follows the user', () => {
  test('harness sanity: the real panel mounts, renders the default Review tab, and a manual click selects + persists a tab', async () => {
    const storage = new Map<string, unknown>()
    const snap = makeSnapshot(SPREAD, 1)
    await withPanel({ storage, initial: snap }, async (h) => {
      h.assertParkedOn('review', snap, 'fresh boot')
      assert.deepEqual(h.listCardIds(), ['demo-a'])
      await h.clickTab('done')
      h.assertParkedOn('done', snap, 'after manual click')
      assert.deepEqual(h.persistedTabWrites(), ['done'])
      assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'done')
    })
  })

  for (const [outcome, target] of [
    ['进行中 (working)', 'working'],
    ['已完成 (done)', 'done'],
    ['暂缓 (snoozed)', 'snoozed']
  ] as const) {
    test(`user parked on 待审 clears the last review item (${outcome}) while working has items: auto-flows silently to 进行中 without persisting`, async () => {
      const storage = new Map<string, unknown>()
      const before = makeSnapshot({ 'demo-a': 'review', 'demo-w': 'working', 'demo-s': 'snoozed', 'demo-d': 'done' }, 1)
      const after = makeSnapshot({ 'demo-a': target, 'demo-w': 'working', 'demo-s': 'snoozed', 'demo-d': 'done' }, 2)
      assert.equal(after.cards.filter((c) => c.bucket === 'review').length, 0)

      await withPanel({ storage, initial: before, onOpen: () => after }, async (h) => {
        await h.clickTab('working')
        await h.clickTab('review')
        h.assertParkedOn('review', before, 'before open')
        await h.clickCard('demo-a')
        assert.ok(h.requests.includes('card.open'), 'card.open must have been requested')

        // Live review 1->0 with working >0 silently flows to Working (without toast or overwriting manual tab pref).
        h.assertParkedOn('working', after, 'auto-flowed to working after review cleared')
        assert.equal(h.el('toast-dock').innerHTML.trim(), '', 'auto-switch must not emit a toast')
        assert.deepEqual(h.persistedTabWrites(), ['working', 'review'], 'only manual clicks may persist the tab')
        assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'review')

        // Manually clicking back into empty Unread sticks forever (0->0 never bounces).
        await h.clickTab('review')
        h.assertParkedOn('review', after, 'manual return to empty review must stick')
        await h.push(makeSnapshot({ 'demo-a': target, 'demo-w': 'working', 'demo-s': 'snoozed', 'demo-d': 'done' }, 3))
        h.assertParkedOn('review', after, 'subsequent poll on already-empty review must not bounce')
      })
    })
  }

  test('review count drops to 0 while working remains -> auto-flows to working, then working clears to 0 -> auto-flows to done', async () => {
    const storage = new Map<string, unknown>()
    const first = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review', 'demo-w': 'working' }, 1)
    await withPanel({ storage, initial: first }, async (h) => {
      const s2 = makeSnapshot({ 'demo-a': 'working', 'demo-b': 'review', 'demo-w': 'working' }, 2)
      await h.push(s2)
      h.assertParkedOn('review', s2, 'still 1 unread left -> stay on review')

      const s3 = makeSnapshot({ 'demo-a': 'working', 'demo-b': 'working', 'demo-w': 'working' }, 3)
      await h.push(s3)
      h.assertParkedOn('working', s3, 'review 1->0 with working >0 -> auto-flow to working')

      const s4 = makeSnapshot({}, 4)
      await h.push(s4)
      h.assertParkedOn('done', s4, 'working 3->0 with review === 0 -> auto-flow to done')

      // Item #398 self-heal: auto-entered Done bounces back immediately if live Pending/Working items arrive within window.
      const s5 = makeSnapshot({ 'demo-a': 'review' }, 5)
      await h.push(s5)
      h.assertParkedOn('review', s5, 'auto-entered done self-heals back to review when live items arrive')

      // Manual click onto Done always sticks permanently (never auto-jumps away from user-selected Done).
      await h.clickTab('done')
      const s6 = makeSnapshot({ 'demo-a': 'review', 'demo-w': 'working' }, 6)
      await h.push(s6)
      h.assertParkedOn('done', s6, 'manually parked on done never auto-jumps')
      assert.deepEqual(h.persistedTabWrites(), ['done'], 'only the explicit manual click may be persisted')
    })
  })

  test('background refresh rotates non-unread cards across buckets without new unread IDs while the user stays parked on done', async () => {
    const storage = new Map<string, unknown>()
    const NON_REVIEW_BUCKETS: ReviewBucket[] = ['working', 'snoozed', 'done']
    const rotateNonUnread = (p: Record<string, ReviewBucket>): Record<string, ReviewBucket> => {
      const out: Record<string, ReviewBucket> = {}
      for (const [id, b] of Object.entries(p)) {
        out[id] = b === 'review' ? 'review' : NON_REVIEW_BUCKETS[(NON_REVIEW_BUCKETS.indexOf(b) + 1) % NON_REVIEW_BUCKETS.length]
      }
      return out
    }
    let placement = { ...SPREAD }
    const first = makeSnapshot(placement, 1)
    await withPanel({ storage, initial: first }, async (h) => {
      await h.clickTab('done')
      h.assertParkedOn('done', first, 'initial')
      let rev = 1
      for (let round = 0; round < 5; round += 1) {
        placement = rotateNonUnread(placement)
        rev += 1
        const snap = makeSnapshot(placement, rev)
        await h.push(snap)
        h.assertParkedOn('done', snap, `rotation ${round + 1}`)
      }
      const only = makeSnapshot(Object.fromEntries(Object.keys(SPREAD).map((id) => [id, 'done' as ReviewBucket])), ++rev)
      await h.push(only)
      h.assertParkedOn('done', only, 'only this bucket populated')
      const wiped = makeSnapshot({}, ++rev)
      await h.push(wiped)
      h.assertParkedOn('done', wiped, 'board wiped')
      // Once a genuinely NEW unread card arrives after the board was wiped, auto-switch brings Pending into view.
      const newArrival = makeSnapshot({ 'demo-fresh': 'review', 'demo-d': 'done' }, ++rev)
      await h.push(newArrival)
      h.assertParkedOn('review', newArrival, 'new unread arrival auto-switches from done to review')
      assert.deepEqual(h.persistedTabWrites(), ['done'], 'only the manual click is persisted')
    })
  })

  test('the last manual pick wins across a long mixed sequence of clicks and background changes without new unread arrivals', async () => {
    const storage = new Map<string, unknown>()
    const NON_REVIEW_BUCKETS: ReviewBucket[] = ['working', 'snoozed', 'done']
    const rotateNonUnread = (p: Record<string, ReviewBucket>): Record<string, ReviewBucket> => {
      const out: Record<string, ReviewBucket> = {}
      for (const [id, b] of Object.entries(p)) {
        out[id] = b === 'review' ? 'review' : NON_REVIEW_BUCKETS[(NON_REVIEW_BUCKETS.indexOf(b) + 1) % NON_REVIEW_BUCKETS.length]
      }
      return out
    }
    let placement = { ...SPREAD }
    const first = makeSnapshot(placement, 1)
    await withPanel({ storage, initial: first }, async (h) => {
      let rev = 1
      let snap = first
      const picks: TopReviewTab[] = ['done', 'working', 'review', 'done', 'review', 'working']
      for (const pick of picks) {
        await h.clickTab(pick)
        for (let i = 0; i < 2; i += 1) {
          placement = rotateNonUnread(placement)
          snap = makeSnapshot(placement, ++rev)
          await h.push(snap)
        }
        h.assertParkedOn(pick, snap, `after picking ${pick}`)
      }
      assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'working')
    })
  })

  for (const parked of TOP_TABS) {
    test(`switching to 日志 / 待办 mode and back keeps the ${parked} tab, even when the board changes underneath`, async () => {
      const storage = new Map<string, unknown>()
      let placement = { ...SPREAD }
      const first = makeSnapshot(placement, 1)
      await withPanel({ storage, initial: first }, async (h) => {
        await h.clickTab(parked)
        let rev = 1
        for (const mode of ['worklog', 'todos'] as const) {
          await h.clickMode(mode)
          // While the other mode is on screen the board keeps changing (this runs the odometer-only path).
          placement = rotate(placement)
          await h.push(makeSnapshot(placement, ++rev))
          placement = rotate(placement)
          await h.push(makeSnapshot(placement, ++rev))
          await h.push(makeSnapshot({}, ++rev))
          const snap = makeSnapshot(placement, ++rev)
          await h.push(snap)

          await h.clickMode('review')
          h.assertParkedOn(parked, snap, `back from ${mode}`)
        }
        // Mode hopping while review empties in background: working/done stay pinned, while empty regular review
        // flows to working when active tasks are running (without overwriting persisted tab preference).
        await h.clickMode('worklog')
        const reviewEmpty = makeSnapshot({ 'demo-w': 'working', 'demo-d': 'done' }, ++rev)
        await h.push(reviewEmpty)
        await h.clickMode('review')
        const expectedAfterReturn: TopReviewTab = parked === 'review' ? 'working' : parked
        h.assertParkedOn(expectedAfterReturn, reviewEmpty, 'back with an empty review bucket')
        assert.deepEqual(h.persistedTabWrites(), parked === 'review' ? [] : [parked], 'mode switches must not write the tab preference')
      })
    })
  }

  for (const parked of TOP_TABS) {
    test(`plugin restart restores the persisted ${parked} tab instead of picking a "smart" one`, async () => {
      const storage = new Map<string, unknown>()
      // Session 1: the user picks a tab by hand.
      const live = makeSnapshot(SPREAD, 1)
      await withPanel({ storage, initial: live }, async (h) => {
        if (parked === 'review') await h.clickTab('working') // clicking the already-active default tab is a no-op
        await h.clickTab(parked)
        assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), parked)
      })

      // Session 2 (restart):
      // - For `working` / `done`, restore the persisted tab even if empty (never hijacked by historical unread).
      // - For `review`, when active Pending is empty while Working has live tasks, auto-switch silently to Working
      //   without overwriting the persisted preference.
      const busyElsewhere = TOP_TABS.filter((b) => b !== parked)[0]
      const restarted = makeSnapshot({ 'demo-x': busyElsewhere, 'demo-y': busyElsewhere }, 10)
      const expectedAfterRestart: TopReviewTab = parked === 'review' ? 'working' : parked
      storage.set(VIEW_CACHE_KEY, restarted)
      await withPanel({ storage, initial: restarted }, async (h) => {
        h.assertParkedOn(expectedAfterRestart, restarted, 'after restart (cache + live fetch)')
        const nextSnap = makeSnapshot({ 'demo-x': 'review', 'demo-z': 'working' }, 11)
        await h.push(nextSnap)
        // New unread card `'demo-x'` arrives live -> auto-switches to `'review'` when coming from `'working'` (bidirectional loop);
        // for `parked === 'working' | 'done'`, `'demo-x'` was already in `restarted` as `'review'` so unread IDs are unchanged!
        h.assertParkedOn(parked, nextSnap, 'after first live push')
        assert.deepEqual(h.persistedTabWrites(), [], 'restoring must not rewrite the preference')
      })

      // Session 3: restart again with no cached snapshot at all, the live board only arrives later.
      storage.delete(VIEW_CACHE_KEY)
      await withPanel({ storage, initial: restarted }, async (h) => {
        h.assertParkedOn(expectedAfterRestart, restarted, 'second restart without view cache')
      })
      assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), parked)
    })
  }

  test('a missing or corrupted persisted tab falls back to 待审 when Working is empty, and auto-switches to 进行中 when Pending is empty & Working > 0', async () => {
    for (const raw of [undefined, null, '', 'all', 'worklog', 42, { tab: 'done' }]) {
      const storage = new Map<string, unknown>()
      if (raw !== undefined) storage.set(ACTIVE_TAB_PREF_KEY, raw)
      // When Working is empty (only Done exists), missing/corrupted pref stays on Pending (never jumps to Done on boot).
      const doneOnly = makeSnapshot({ 'demo-d': 'done' }, 1)
      storage.set(VIEW_CACHE_KEY, doneOnly)
      await withPanel({ storage, initial: doneOnly }, async (h) => {
        h.assertParkedOn('review', doneOnly, `done-only persisted=${JSON.stringify(raw)}`)
        assert.deepEqual(h.persistedTabWrites(), [])
      })

      // When active Pending is empty (even with Snoozed > 0) and Working > 0, auto-switches silently to Working.
      const workingActive = makeSnapshot({ 'demo-w': 'working', 'demo-s': 'snoozed', 'demo-d': 'done' }, 2)
      storage.set(VIEW_CACHE_KEY, workingActive)
      await withPanel({ storage, initial: workingActive }, async (h) => {
        h.assertParkedOn('working', workingActive, `working-active persisted=${JSON.stringify(raw)}`)
        assert.deepEqual(h.persistedTabWrites(), [])
      })
    }
  })

  test('a manual click made while the persisted tab is still loading is not overwritten by the late restore', async () => {
    const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'done']])
    const snap = makeSnapshot(SPREAD, 1)
    storage.set(VIEW_CACHE_KEY, snap)
    const gate = defer<void>()
    const h = new PanelHarness({ storage, initial: snap, holdTabRead: gate.promise })
    try {
      const booting = h.boot()
      for (let i = 0; i < 200 && !h.tabBtns[0].listeners.has('click'); i += 1) await new Promise<void>((r) => setTimeout(r, 5))
      assert.ok(h.tabBtns[0].listeners.has('click'), 'panel module must have mounted')
      await h.clickTab('working')
      gate.resolve()
      await booting
      await h.settle()
      h.assertParkedOn('working', snap, 'late restore must lose to the click')
      assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'working')
    } finally {
      h.dispose()
    }
  })

  test('review card in focused workspace with blank new chat (null or stale focusedSessionId) stays clickable and dispatches card.open', async () => {
    const storage = new Map<string, unknown>()
    // Case 1: User opened a new blank chat in wt-demo (workspace matches, focusedSessionId is null).
    const blankChatSnap: BoardSnapshot = {
      ...makeSnapshot({ 'demo-a': 'review' }, 1),
      focusedWorkspaceId: 'wt-demo',
      focusedWorkspace: 'demo-workspace',
      focusedSessionId: null
    }
    await withPanel({ storage, initial: blankChatSnap }, async (h) => {
      const cardEl1 = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-a')
      assert.ok(cardEl1, 'review card element must render')
      assert.equal(cardEl1.classes.has('is-current'), false, 'review card must not be marked is-current when focusedSessionId is null')
      assert.equal(cardEl1.classes.has('is-clickable'), true, 'review card must stay is-clickable')
      assert.equal(cardEl1.dataset.cardOpen, 'demo-a', 'review card must keep data-card-open')
      await h.clickCard('demo-a')
      assert.equal(h.requests.filter((r) => r === 'card.open').length, 1, 'clicking review card must send card.open')

      // Case 2: User previously opened demo-a (focusedSessionId === demo-a), then opened a new blank chat tab
      // inside the same workspace (Orca emits zero events). Clicking demo-a again MUST still dispatch card.open!
      const sameWsStaleFocusSnap: BoardSnapshot = {
        ...blankChatSnap,
        focusedSessionId: 'demo-a',
        revision: 2
      }
      await h.push(sameWsStaleFocusSnap)
      const cardEl2 = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-a')
      assert.ok(cardEl2, 'review card element must stay rendered')
      assert.equal(cardEl2.classes.has('is-current'), true, 'exact focusedSessionId still highlights is-current')
      assert.equal(cardEl2.classes.has('is-clickable'), true, 'current review card must still stay is-clickable')
      assert.equal(cardEl2.dataset.cardOpen, 'demo-a', 'current review card must still keep data-card-open')
      await h.clickCard('demo-a')
      assert.equal(h.requests.filter((r) => r === 'card.open').length, 2, 'clicking current review card must still send card.open')
    })
  })

  test('sole working task completes into Unread (working 1->0, unread 0->1): auto-switches to Unread without toast, manual return to empty Working stays put on unchanged unread, and re-switches when a NEW unread arrives', async () => {
    const storage = new Map<string, unknown>()
    const initial = makeSnapshot({ 'demo-w1': 'working' }, 1)
    const completed = makeSnapshot({ 'demo-w1': 'review' }, 2)
    const unchangedPoll = makeSnapshot({ 'demo-w1': 'review' }, 3)
    const nextUnread = makeSnapshot({ 'demo-w1': 'review', 'demo-r2': 'review' }, 4)

    await withPanel({ storage, initial }, async (h) => {
      // Boot on empty Pending + 1 Working automatically lands on Working without persisting a manual tab write.
      h.assertParkedOn('working', initial, 'boot auto-switched to Working with 1 active task')
      assert.deepEqual(h.persistedTabWrites(), [])

      // Sole working task finishes and enters Unread -> immediately switches to Unread.
      await h.push(completed)
      h.assertParkedOn('review', completed, 'auto-switched to Unread when sole working task completed')
      assert.equal(h.el('toast-dock').innerHTML.trim(), '', 'auto-switch must not emit a toast')
      assert.deepEqual(h.persistedTabWrites(), [], 'auto-switch must not overwrite manual tab preference')

      // User manually clicks back into empty Working tab while existing Unread stays unchanged -> MUST NOT bounce back.
      await h.clickTab('working')
      h.assertParkedOn('working', completed, 'manual click back to empty Working must stick')
      await h.push(unchangedPoll)
      h.assertParkedOn('working', unchangedPoll, 'subsequent poll with no new unread ID must not pull user back')

      // Later, a brand-new unread card (`demo-r2`) arrives -> auto-switches back to Pending so user sees it immediately.
      await h.push(nextUnread)
      h.assertParkedOn('review', nextUnread, 'brand-new unread arrival must auto-switch back to Pending')
      assert.deepEqual(h.persistedTabWrites(), ['working'], 'auto-switch must never overwrite persisted tab preference')
    })
  })

  test('multiple working tasks: auto-switches to Pending immediately when a task becomes a NEW unread even while remaining tasks run (3->2)', async () => {
    const storage = new Map<string, unknown>()
    const threeWorking = makeSnapshot({ 'demo-w1': 'working', 'demo-w2': 'working', 'demo-w3': 'working' }, 1)
    const oneUnreadTwoWorking = makeSnapshot({ 'demo-w1': 'review', 'demo-w2': 'working', 'demo-w3': 'working' }, 2)
    const unchangedPoll = makeSnapshot({ 'demo-w1': 'review', 'demo-w2': 'working', 'demo-w3': 'working' }, 3)
    const secondUnreadArrives = makeSnapshot({ 'demo-w1': 'review', 'demo-w2': 'review', 'demo-w3': 'working' }, 4)

    await withPanel({ storage, initial: threeWorking }, async (h) => {
      h.assertParkedOn('working', threeWorking, 'boot auto-switched to Working with three working tasks')

      // First task finishes into Unread while 2 tasks are still running -> immediately auto-switches to Pending.
      await h.push(oneUnreadTwoWorking)
      h.assertParkedOn('review', oneUnreadTwoWorking, 'new unread arrival must switch to Pending even with 2 tasks still running')
      assert.equal(h.el('toast-dock').innerHTML.trim(), '', 'auto-switch must stay silent without toast')

      // User manually switches back to Working to watch the 2 remaining tasks -> stays on Working while no new unread arrives.
      await h.clickTab('working')
      await h.push(unchangedPoll)
      h.assertParkedOn('working', unchangedPoll, 'manual return to Working sticks while unread IDs are unchanged')

      // Second task finishes into Unread -> switches back to Pending again.
      await h.push(secondUnreadArrives)
      h.assertParkedOn('review', secondUnreadArrives, 'next new unread arrival triggers auto-switch again')
      assert.deepEqual(h.persistedTabWrites(), ['working'])
    })
  })

  test('multiple working tasks clearing together into Unread (working 2->0, unread 0->2) auto-switches to Unread', async () => {
    const storage = new Map<string, unknown>()
    const twoWorking = makeSnapshot({ 'demo-w1': 'working', 'demo-w2': 'working' }, 1)
    const bothUnread = makeSnapshot({ 'demo-w1': 'review', 'demo-w2': 'review' }, 2)

    await withPanel({ storage, initial: twoWorking }, async (h) => {
      h.assertParkedOn('working', twoWorking, 'boot auto-switched to Working')
      await h.push(bothUnread)
      h.assertParkedOn('review', bothUnread, 'auto-switch when multiple working tasks clear into Unread together')
    })
  })

  test('working empties without new Unread (last running task manually stopped: working 1->0, unread 0->0) auto-flows silently to Done', async () => {
    const storage = new Map<string, unknown>()
    const oneWorking = makeSnapshot({ 'demo-w1': 'working' }, 1)
    const directlyDone = makeSnapshot({ 'demo-w1': 'done' }, 2)

    await withPanel({ storage, initial: oneWorking }, async (h) => {
      h.assertParkedOn('working', oneWorking, 'boot auto-switched to Working')
      await h.push(directlyDone)
      h.assertParkedOn('done', directlyDone, 'must auto-flow to Done when last working task stops and unread is 0')
      assert.equal(h.el('toast-dock').innerHTML.trim(), '', 'auto-switch to Done must not emit a toast')
      assert.deepEqual(h.persistedTabWrites(), [], 'auto-switch must not overwrite persisted tab')
    })
  })

  test('working empties via manual stop while Unread already has items (working 1->0, unread 1->1) auto-flows silently to Unread', async () => {
    const storage = new Map<string, unknown>()
    const oneWorkingAndUnread = makeSnapshot({ 'demo-w1': 'working', 'demo-r1': 'review' }, 1)
    const stoppedToDone = makeSnapshot({ 'demo-w1': 'done', 'demo-r1': 'review' }, 2)

    await withPanel({ storage, initial: oneWorkingAndUnread }, async (h) => {
      await h.clickTab('working')
      await h.push(stoppedToDone)
      h.assertParkedOn('review', stoppedToDone, 'priority Unread > Done when last working task is manually stopped')
    })
  })

  test('clicking Read/Complete on last Unread when same session is still running (dual review+working twin) keeps it in Working and auto-flows to Working (never Done)', async () => {
    const storage = new Map<string, unknown>()
    const dualSnap: BoardSnapshot = {
      ...makeSnapshot({ 'demo-dual': 'working' }, 1),
      cards: [
        makeCard('demo-dual', 'review'),
        makeCard('demo-dual', 'working')
      ],
      counts: {
        review: 1,
        needsDecision: 0,
        working: 1,
        workingRoots: 1,
        workingSubtasks: 0,
        workingTotal: 1,
        snoozed: 0,
        done: 0,
        turnHistory: 0,
        archived: 0
      }
    }
    const settledSnap = makeSnapshot({ 'demo-dual': 'working' }, 2)
    const rpcGate = defer<BoardSnapshot | null>()

    await withPanel(
      {
        storage,
        initial: dualSnap,
        onComplete: () => rpcGate.promise
      },
      async (h) => {
        h.assertParkedOn('review', dualSnap, 'starts on Unread with 1 dual-bucket card')
        await h.clickAction('complete', 'demo-dual')

        // Immediately at 0ms optimistic stage: review cleared, working twin preserved -> switches to Working, NEVER Done!
        assert.equal(h.visibleTab(), 'working', '0ms optimistic complete on live session must switch to Working')
        assert.deepEqual(h.listCardIds(), ['demo-dual'])

        rpcGate.resolve(settledSnap)
        await h.settle()
        h.assertParkedOn('working', settledSnap, 'settled authoritative snapshot stays on Working')
        assert.equal(h.el('toast-dock').innerHTML.trim(), '', 'silent auto-switch emits no toast')
      }
    )
  })

  test('clicking Read/Complete on last Unread when cached working=0 defers Done jump until authoritative worker snapshot confirms whether a task is running', async () => {
    // Subcase A: Worker reveals a live running task (working=1) -> must switch to Working, NEVER flash/land on Done!
    {
      const storage = new Map<string, unknown>()
      const before = makeSnapshot({ 'demo-r1': 'review' }, 1)
      const workerRevealsRunning = makeSnapshot({ 'demo-r1': 'done', 'demo-live-other': 'working' }, 2)
      const rpcGate = defer<BoardSnapshot | null>()

      await withPanel(
        {
          storage,
          initial: before,
          onComplete: () => rpcGate.promise
        },
        async (h) => {
          h.assertParkedOn('review', before, 'starts on Unread')
          await h.clickAction('complete', 'demo-r1')

          // While RPC is in flight and cached working=0, panel must NOT prematurely jump to Done!
          assert.equal(h.visibleTab(), 'review', 'must defer Done jump while optimistic complete is in flight')

          // Worker authoritative response arrives with an active running task -> routes cleanly to Working!
          rpcGate.resolve(workerRevealsRunning)
          await h.settle()
          h.assertParkedOn('working', workerRevealsRunning, 'routes to Working once worker confirms live task')
        }
      )
    }

    // Subcase B: Worker confirms real working=0 -> smoothly auto-flows to Done!
    {
      const storage = new Map<string, unknown>()
      const before = makeSnapshot({ 'demo-r1': 'review' }, 1)
      const allEmpty = makeSnapshot({ 'demo-r1': 'done' }, 2)
      const rpcGate = defer<BoardSnapshot | null>()

      await withPanel(
        {
          storage,
          initial: before,
          onComplete: () => rpcGate.promise
        },
        async (h) => {
          await h.clickAction('complete', 'demo-r1')
          assert.equal(h.visibleTab(), 'review', 'still waits for worker confirmation before switching to Done')

          rpcGate.resolve(allEmpty)
          await h.settle()
          h.assertParkedOn('done', allEmpty, 'switches cleanly to Done when worker confirms review=0 & working=0')
        }
      )
    }
  })

  test('inline reply on last Unread card activates the session into Working and auto-flows cleanly to Working (never Done)', async () => {
    const storage = new Map<string, unknown>()
    const before = makeSnapshot({ 'demo-r1': 'review' }, 1)
    const afterReply = makeSnapshot({ 'demo-r1': 'working' }, 2)

    await withPanel(
      {
        storage,
        initial: before,
        onReply: () => afterReply
      },
      async (h) => {
        h.assertParkedOn('review', before, 'starts on Unread with 1 card')
        await h.submitInlineReply('demo-r1', '继续推进并跑完测试')
        assert.ok(h.requests.includes('card.reply'), 'card.reply RPC must be invoked')
        h.assertParkedOn('working', afterReply, 'inline reply clears Unread and flows directly to Working')
      }
    )
  })

  test('manually clicking an already-empty Pending tab stays put and resets once new Pending items arrive', async () => {
    const storage = new Map<string, unknown>()
    const workingOnly = makeSnapshot({ 'demo-w1': 'working' }, 1)
    const twoWorking = makeSnapshot({ 'demo-w1': 'working', 'demo-w2': 'working' }, 2)
    const afterComplete = makeSnapshot({ 'demo-r1': 'done', 'demo-w1': 'working', 'demo-w2': 'working' }, 4)
    await withPanel({ storage, initial: workingOnly, onComplete: () => afterComplete }, async (h) => {
      // Cold boot on empty Pending with Working > 0 auto-switches silently to Working.
      h.assertParkedOn('working', workingOnly, 'boot on empty review with active working auto-switches to working')
      assert.deepEqual(h.persistedTabWrites(), [])

      // Manually click back into empty Pending -> MUST stick and never bounce away on subsequent polls.
      await h.clickTab('review')
      h.assertParkedOn('review', workingOnly, 'manual click to empty review stays put')
      await h.push(twoWorking)
      h.assertParkedOn('review', twoWorking, 'subsequent poll on manually-entered empty review stays put')

      // Once a new Pending item arrives, the manual empty-review hold resets; clearing it flows back to Working!
      const newPending = makeSnapshot({ 'demo-r1': 'review', 'demo-w1': 'working', 'demo-w2': 'working' }, 3)
      await h.push(newPending)
      h.assertParkedOn('review', newPending, 'stays on review with newly arrived item')
      await h.clickAction('complete', 'demo-r1')
      assert.equal(h.visibleTab(), 'working', 'clearing newly arrived Pending item after hold reset auto-switches to Working')
    })
  })

  test('user parked on done auto-switches to Pending when a working task finishes into a NEW unread, while review stays on review', async () => {
    for (const parked of ['review', 'done'] as const) {
      const storage = new Map<string, unknown>()
      const oneWorking = makeSnapshot({ 'demo-w1': 'working', 'demo-d1': 'done', 'demo-s1': 'snoozed' }, 1)
      const movedToUnread = makeSnapshot({ 'demo-w1': 'review', 'demo-d1': 'done', 'demo-s1': 'snoozed' }, 2)

      await withPanel({ storage, initial: oneWorking }, async (h) => {
        await h.clickTab(parked)
        await h.push(movedToUnread)
        h.assertParkedOn('review', movedToUnread, `parked on ${parked} must land on review on new unread arrival`)
      })
    }
  })

  test('changing workspace filter on Working tab from an active workspace to an unread-only workspace does not false-trigger auto-switch', async () => {
    const storage = new Map<string, unknown>()
    const multiWs = makeWorkspaceSnapshot(
      [
        { id: 'demo-a-w', bucket: 'working', workspace: 'ws-alpha' },
        { id: 'demo-b-r1', bucket: 'review', workspace: 'ws-beta' },
        { id: 'demo-b-r2', bucket: 'review', workspace: 'ws-beta' }
      ],
      1
    )

    await withPanel({ storage, initial: multiWs }, async (h) => {
      await h.clickTab('working')
      const wsSelect = h.el('review-workspace')
      wsSelect.value = 'ws-alpha'
      wsSelect.dispatch('change')
      await h.settle()
      assert.equal(h.visibleTab(), 'working')

      // Switching workspace filter to ws-beta (working: 0, review: 2) must stay on Working.
      wsSelect.value = 'ws-beta'
      wsSelect.dispatch('change')
      await h.settle()
      assert.equal(h.visibleTab(), 'working', 'workspace filter change must not trigger auto-switch')
    })
  })

  test('completing the sole working task while user is viewing Worklog mode does not switch Working tab upon returning', async () => {
    const storage = new Map<string, unknown>()
    const oneWorking = makeSnapshot({ 'demo-w1': 'working' }, 1)
    const completed = makeSnapshot({ 'demo-w1': 'review' }, 2)

    await withPanel({ storage, initial: oneWorking }, async (h) => {
      await h.clickTab('working')
      await h.clickMode('worklog')
      await h.push(completed)
      await h.clickMode('review')
      h.assertParkedOn('working', completed, 'returning from worklog must preserve prior tab')
    })
  })

  test('Done tab defaults to All (Done + deduped Past Turns, excluding Archived), switches cleanly across 4 sub-views, and syncs search/workspace filters', async () => {
    const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'done']])
    const now = 1_797_500_000_000
    const snap: BoardSnapshot = {
      ...makeWorkspaceSnapshot(
        [
          { id: 'done-alpha', bucket: 'done', workspace: 'ws-alpha' },
          { id: 'done-beta', bucket: 'done', workspace: 'ws-beta' }
        ],
        1
      ),
      cards: [
        {
          id: 'done-alpha',
          cardType: 'session',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          bucket: 'done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: 'wt-alpha',
          workspace: 'ws-alpha',
          repo: 'demo',
          paneKey: 'pane-alpha',
          title: 'Alpha release checklist',
          replyPreview: 'Alpha deploy verified',
          updatedAt: now - 10_000,
          reviewSinceAt: null,
          completedAt: now - 10_000
        },
        {
          id: 'done-beta',
          cardType: 'session',
          kind: 'chat',
          agent: 'codex',
          rawState: 'done',
          bucket: 'done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: 'wt-beta',
          workspace: 'ws-beta',
          repo: 'demo',
          paneKey: 'pane-beta',
          title: 'Beta schema audit',
          replyPreview: 'Schema looks clean',
          updatedAt: now - 40_000,
          reviewSinceAt: null,
          completedAt: now - 40_000
        }
      ],
      archivedCards: [
        {
          id: 'arch-alpha',
          cardType: 'session',
          kind: 'chat',
          agent: 'claude',
          rawState: 'done',
          bucket: 'done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: 'wt-alpha',
          workspace: 'ws-alpha',
          repo: 'demo',
          paneKey: 'pane-arch',
          title: 'Archived alpha note',
          replyPreview: 'Old archived summary',
          updatedAt: now - 5_000,
          reviewSinceAt: null,
          completedAt: now - 5_000,
          archivedAt: now - 1_000
        }
      ],
      turnHistoryCards: [
        {
          cardType: 'turn_history',
          id: 'turn:sess-alpha:a:160:h1',
          turn: {
            id: 'turn:sess-alpha:a:160:h1',
            sessionId: 'sess-alpha',
            turnFingerprint: 'a:160:h1',
            title: 'Alpha earlier turn',
            prompt: 'check alpha rollout',
            reply: 'Earlier alpha rollout summary',
            replyHash: '200:h1',
            completedAt: now - 20_000,
            archivedAt: null,
            workspace: 'ws-alpha',
            agent: 'antigravity'
          },
          sourceSessionLiveness: 'running_self',
          sourceSessionRunning: true
        },
        {
          // Duplicate fingerprint for the exact same turn — must be deduped in panel!
          cardType: 'turn_history',
          id: 'turn:sess-alpha:p:3:h1dup',
          turn: {
            id: 'turn:sess-alpha:p:3:h1dup',
            sessionId: 'sess-alpha',
            turnFingerprint: 'p:3:h1dup',
            title: 'Alpha earlier turn',
            prompt: 'check alpha rollout',
            reply: 'Earlier alpha rollout summary',
            replyHash: '200:h1',
            completedAt: now - 20_000,
            archivedAt: null,
            workspace: 'ws-alpha',
            agent: 'antigravity'
          },
          sourceSessionLiveness: 'running_self',
          sourceSessionRunning: true
        },
        {
          cardType: 'turn_history',
          id: 'turn:sess-beta:p:20:h2',
          turn: {
            id: 'turn:sess-beta:p:20:h2',
            sessionId: 'sess-beta',
            turnFingerprint: 'p:20:h2',
            title: 'Beta earlier turn',
            prompt: 'review beta logs',
            reply: 'No errors in beta logs',
            replyHash: '200:h2',
            completedAt: now - 30_000,
            archivedAt: null,
            workspace: 'ws-beta',
            agent: 'codex'
          },
          sourceSessionLiveness: 'idle',
          sourceSessionRunning: false
        }
      ],
      counts: {
        review: 0,
        needsDecision: 0,
        working: 0,
        workingRoots: 0,
        workingSubtasks: 0,
        workingTotal: 0,
        snoozed: 0,
        done: 2,
        turnHistory: 3,
        archived: 1
      }
    }

    const getRenderedHtml = (h: PanelHarness): string => {
      const listEl = h.el('review-list')
      const listHtml = listEl.children.length > 0 ? listEl.children.map((c) => c.innerHTML).join('\n') : listEl.innerHTML
      return `${h.subbarHtml()}\n${listHtml}`
    }
    const extractSubBtn = (html: string, view: string): { selected: string; count: string } => {
      const re = new RegExp(
        `<button[^>]*data-action="set-done-view"[^>]*data-view="${view}"[^>]*aria-selected="(true|false)"[^>]*>[\\s\\S]*?<span class="subbar-toggle-num">(\\d+)<\\/span>`,
        'i'
      )
      const m = html.match(re)
      assert.ok(m, `done sub-view button "${view}" must render in HTML`)
      return { selected: m[1], count: m[2] }
    }
    const extractCardIds = (h: PanelHarness): string[] => {
      const domIds = h.listCardIds()
      if (domIds.length > 0) return domIds
      return [...h.listHtml().matchAll(/data-card-id="([^"]+)"/g)].map((m) => m[1])
    }

    await withPanel({ storage, initial: snap }, async (h) => {
      assert.equal(h.visibleTab(), 'done')

      // 1. Default sub-view is "All" with count 3 (2 done + 1 idle past turn; running-source turn & archived excluded per Item #398).
      let html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'all'), { selected: 'true', count: '3' })
      assert.deepEqual(extractSubBtn(html, 'done'), { selected: 'false', count: '2' })
      assert.deepEqual(extractSubBtn(html, 'turn_history'), { selected: 'false', count: '2' })
      assert.deepEqual(extractSubBtn(html, 'archived'), { selected: 'false', count: '1' })
      assert.deepEqual(
        extractCardIds(h),
        ['done-alpha', 'turn:sess-beta:p:20:h2', 'done-beta'],
        'All view renders done + idle deduped turns in descending time order and excludes running-source turns & archived'
      )
      assert.ok(html.includes('data-card-open="turn:sess-beta:p:20:h2"'))

      // 2. Switch to "Done" only -> shows only the 2 completed sessions (no toast).
      await h.clickDoneSubView('done')
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'done'), { selected: 'true', count: '2' })
      assert.deepEqual(extractSubBtn(html, 'all'), { selected: 'false', count: '3' })
      assert.deepEqual(extractCardIds(h), ['done-alpha', 'done-beta'])
      assert.equal(h.el('toast-wrap').children.length, 0, 'switching done sub-views must not emit bottom toasts')

      // 3. Switch to "Past Turns" only -> shows both deduped turns including running-source turn with visible Past badge + Go to Running pill.
      await h.clickDoneSubView('turn_history')
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'turn_history'), { selected: 'true', count: '2' })
      assert.deepEqual(extractCardIds(h), ['turn:sess-alpha:a:160:h1', 'turn:sess-beta:p:20:h2'])
      assert.ok(html.includes('data-card-open="turn:sess-alpha:a:160:h1"'))
      assert.ok(html.includes('data-action="open" data-id="sess-alpha"'))

      // 4. Switch to "Archived" only -> shows only the archived session.
      await h.clickDoneSubView('archived')
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'archived'), { selected: 'true', count: '1' })
      assert.deepEqual(extractCardIds(h), ['arch-alpha'])

      // 5. Switch back to "All" and apply workspace filter + search query.
      await h.clickDoneSubView('all')
      const wsSelect = h.el('review-workspace')
      wsSelect.value = 'ws-alpha'
      wsSelect.dispatch('change')
      await h.settle()
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'all'), { selected: 'true', count: '1' })
      assert.deepEqual(extractSubBtn(html, 'done'), { selected: 'false', count: '1' })
      assert.deepEqual(extractSubBtn(html, 'turn_history'), { selected: 'false', count: '1' })
      assert.deepEqual(extractSubBtn(html, 'archived'), { selected: 'false', count: '1' })
      assert.deepEqual(extractCardIds(h), ['done-alpha'])

      // Search filters both done and past turns cleanly.
      const searchInput = h.el('review-search')
      searchInput.value = 'rollout'
      searchInput.dispatch('input')
      await h.settle()
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'all'), { selected: 'true', count: '0' })
      assert.deepEqual(extractSubBtn(html, 'done'), { selected: 'false', count: '0' })
      assert.deepEqual(extractSubBtn(html, 'turn_history'), { selected: 'false', count: '1' })

      // Clear search query to verify counts restore cleanly and cancel pending debounce timer before teardown.
      searchInput.value = ''
      searchInput.dispatch('input')
      await h.settle()
      html = getRenderedHtml(h)
      assert.deepEqual(extractSubBtn(html, 'all'), { selected: 'true', count: '1' })
    })
  })
})

describe('ui/panelTabPersistence — unread direct reply composer lifecycle', () => {
  test('unread card renders permanent inline composer without Reply/Cancel, blocks empty send/shortcut, syncs enabled state live, preserves draft across polls, and handles Escape blur, Cmd+Enter submit, Read & Snooze', async () => {
    const storage = new Map<string, unknown>()
    const snap1 = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review' }, 1)
    const snap2 = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review' }, 2)
    snap2.cards[1]!.replyPreview = 'Updated reply preview on sibling card'
    const snapAfterSend = makeSnapshot({ 'demo-a': 'working', 'demo-b': 'review' }, 3)

    const renderedHtml = (h: PanelHarness): string => {
      const listEl = h.el('review-list')
      const listHtml = listEl.children.length > 0 ? listEl.children.map((c) => c.innerHTML).join('\n') : listEl.innerHTML
      return `${h.subbarHtml()}\n${listHtml}`
    }

    const replyPayloads: Array<{ id: string; text: string }> = []
    await withPanel(
      {
        storage,
        initial: snap1,
        onReply: (id, text) => {
          replyPayloads.push({ id, text })
          return snapAfterSend
        }
      },
      async (h) => {
        const initialHtml = renderedHtml(h)
        assert.ok(initialHtml.includes('data-reply-input="demo-a"'))
        assert.ok(initialHtml.includes('data-reply-direct="1"'))
        assert.ok(initialHtml.includes('class="reply-direct-bar"'))
        assert.equal(initialHtml.includes('is-unread-bar'), false)
        assert.equal(initialHtml.includes('data-action="mark-read"'), false)
        assert.equal(initialHtml.includes('reply-shortcut-hint'), false, 'footer must not render static shortcut text')
        assert.ok(initialHtml.includes('data-hover-tooltip="⌘/Ctrl + Enter to send"'))
        assert.ok(initialHtml.includes('data-reply-submit="demo-a" title="⌘/Ctrl + Enter to send" disabled'))
        assert.ok(initialHtml.includes('data-action="complete" data-id="demo-a"'))
        assert.ok(initialHtml.includes('data-action="snooze" data-id="demo-a"'))
        assert.equal(initialHtml.includes('data-action="open-reply"'), false)
        assert.equal(initialHtml.includes('data-action="close-reply"'), false)

        // Non-current unread card: top-right header renders quote button, footer has NO quote and only a single snooze button
        const cardAHtml = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-a')?.innerHTML ?? ''
        const footerStart = cardAHtml.indexOf('class="reply-direct-bar')
        assert.ok(footerStart > 0, 'unread card must render reply-direct-bar')
        const headerPart = cardAHtml.slice(0, footerStart)
        const footerPart = cardAHtml.slice(footerStart)
        assert.equal((cardAHtml.match(/data-action="quote"/g) ?? []).length, 1, 'non-current unread card must have exactly one quote button')
        assert.ok(headerPart.includes('class="card-quote-btn"'), 'non-current unread card must render quote button in top-right header')
        assert.equal(footerPart.includes('data-action="quote"'), false, 'footer bar must not render quote button')
        assert.equal(footerPart.includes('reply-side-stack'), false, 'footer bar must not render vertical stacked container')
        assert.equal((footerPart.match(/data-action="snooze"/g) ?? []).length, 1, 'footer bar must render exactly one snooze button')
        assert.ok(footerPart.includes('class="icon-btn reply-snooze-btn"'))

        // Current unread card: uses soft emerald `.is-current` highlight with ZERO Current text badge (and hides quote button), footer keeps single snooze button
        const snapCurrent = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review' }, 10)
        snapCurrent.focusedSessionId = 'demo-a'
        await h.push(snapCurrent)
        const currentCardAEl = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-a')!
        const currentCardAHtml = currentCardAEl?.innerHTML ?? ''
        const currentFooterStart = currentCardAHtml.indexOf('class="reply-direct-bar')
        assert.ok(currentFooterStart > 0)
        const currentHeaderPart = currentCardAHtml.slice(0, currentFooterStart)
        const currentFooterPart = currentCardAHtml.slice(currentFooterStart)
        assert.equal(currentCardAEl.classes.has('is-current'), true, 'current unread card must apply soft emerald .is-current class')
        assert.equal(currentHeaderPart.includes('card-current-badge'), false, 'v0.10.2 removes Current text pill badge')
        assert.equal((currentCardAHtml.match(/data-action="quote"/g) ?? []).length, 0, 'current unread card must hide quote button')
        assert.equal(currentFooterPart.includes('reply-side-stack'), false)
        assert.equal((currentFooterPart.match(/data-action="snooze"/g) ?? []).length, 1)
        assert.ok(currentFooterPart.includes('class="icon-btn reply-snooze-btn"'))
        assert.ok(currentFooterPart.includes('data-action="snooze" data-id="demo-a"'))

        // Restore non-current snapshot before continuing draft tests
        const snapNonCurrent = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review' }, 11)
        await h.push(snapNonCurrent)

        // 1. Empty / whitespace-only click & Cmd/Ctrl+Enter must NOT fire card.reply RPC.
        const submitBtn = { disabled: true }
        const readClasses = new Set<string>(['btn-solid-success'])
        const readBtn = {
          classList: {
            toggle: (cls: string, force?: boolean) => {
              if (force) readClasses.add(cls)
              else readClasses.delete(cls)
            }
          }
        }
        const replyBox = {
          querySelector: (sel: string) => {
            if (sel === '[data-reply-submit]') return submitBtn
            if (sel === '[data-reply-read]') return readBtn
            return null
          }
        }
        let blurCount = 0
        const ta = {
          dataset: { replyInput: 'demo-a', replyDirect: '1' },
          value: '   \n ',
          style: {} as Record<string, string>,
          scrollHeight: 44,
          blur: () => {
            blurCount += 1
          },
          closest: (sel: string) => {
            if (sel === '[data-reply-input]') return ta
            if (sel === '.reply-box') return replyBox
            return null
          },
          classList: { remove: () => {}, toggle: () => {} },
          removeAttribute: () => {}
        }

        h.el('review-list').dispatch('input', { target: ta })
        await h.settle()
        assert.equal(submitBtn.disabled, true, 'whitespace-only input must keep Send disabled')
        assert.equal(readClasses.has('btn-solid-success'), true)
        assert.equal(readClasses.has('is-secondary'), false)

        await h.clickAction('submit-reply', 'demo-a')
        h.el('review-list').dispatch('keydown', {
          target: ta,
          key: 'Enter',
          metaKey: true,
          ctrlKey: false,
          preventDefault: () => {},
          stopPropagation: () => {}
        })
        await h.settle()
        assert.equal(replyPayloads.length, 0, 'empty/whitespace submit click and Cmd+Enter must never invoke card.reply')

        // 2. Typing non-empty content synchronously enables Send and shifts Read to secondary tone.
        ta.value = '继续补齐测试并验证'
        h.el('review-list').dispatch('input', { target: ta })
        await h.settle()
        assert.equal(submitBtn.disabled, false, 'non-empty input must immediately enable Send button')
        assert.equal(readClasses.has('btn-solid-success'), false)
        assert.equal(readClasses.has('is-secondary'), true)

        // 3. Escape blurs textarea without clearing draft or hiding composer.
        h.el('review-list').dispatch('keydown', {
          target: ta,
          key: 'Escape',
          preventDefault: () => {},
          stopPropagation: () => {}
        })
        await h.settle()
        assert.equal(blurCount, 1, 'Escape on direct reply textarea must blur it')

        // 4. Background poll refresh preserves typed draft and keeps Send enabled on re-render.
        const snap2Next = makeSnapshot({ 'demo-a': 'review', 'demo-b': 'review' }, 12)
        snap2Next.cards[1]!.replyPreview = 'Updated reply preview on sibling card'
        await h.push(snap2Next)
        const afterPollHtml = renderedHtml(h)
        assert.ok(afterPollHtml.includes('继续补齐测试并验证</textarea>'), 'draft must survive background board refresh')
        assert.equal(afterPollHtml.includes('data-reply-submit="demo-a" title="⌘/Ctrl + Enter to send" disabled'), false)

        // 5. Cmd+Enter sends non-empty reply, invokes card.reply once, and clears draft after success.
        h.el('review-list').dispatch('keydown', {
          target: ta,
          key: 'Enter',
          metaKey: true,
          ctrlKey: false,
          preventDefault: () => {},
          stopPropagation: () => {}
        })
        await h.settle()
        assert.deepEqual(replyPayloads, [{ id: 'demo-a', text: '继续补齐测试并验证' }])

        // 6. Snooze & Mark Read buttons on remaining unread card still dispatch cleanly.
        await h.clickAction('snooze', 'demo-b')
        assert.ok(h.requests.includes('card.snooze'))
      }
    )
  })

  test('v0.10.1 Pending stable All view + NEW badge + sub-filter bar (All / Unread / Read): card.open & markRead preserve exact DOM index and draft with 0 jump', async () => {
    const storage = new Map<string, unknown>()
    const makeThreeCardSnap = (
      states: { top: 'unread' | 'read'; mid: 'unread' | 'read'; bot: 'unread' | 'read' },
      rev: number
    ): BoardSnapshot => {
      const base = makeSnapshot({ 'demo-top': 'review', 'demo-mid': 'review', 'demo-bot': 'review' }, rev)
      const byId = new Map(base.cards.map((c) => [c.id, c]))
      const top = byId.get('demo-top')!
      const mid = byId.get('demo-mid')!
      const bot = byId.get('demo-bot')!
      top.updatedAt = 3_000_000
      top.reviewSinceAt = 3_000_000
      top.attention = states.top
      top.reviewReadState = states.top
      top.readAt = states.top === 'read' ? 3_900_000 : null

      mid.updatedAt = 2_000_000
      mid.reviewSinceAt = 2_000_000
      mid.attention = states.mid
      mid.reviewReadState = states.mid
      mid.readAt = states.mid === 'read' ? 3_800_000 : null

      bot.updatedAt = 1_000_000
      bot.reviewSinceAt = 1_000_000
      bot.attention = states.bot
      bot.reviewReadState = states.bot
      bot.readAt = states.bot === 'read' ? 3_950_000 : null

      const reviewRead = [states.top, states.mid, states.bot].filter((s) => s === 'read').length
      const reviewUnread = 3 - reviewRead
      base.cards = [top, mid, bot]
      base.counts = {
        ...base.counts,
        review: 3,
        reviewUnread,
        reviewRead
      }
      return base
    }

    let currentState: { top: 'unread' | 'read'; mid: 'unread' | 'read'; bot: 'unread' | 'read' } = {
      top: 'unread',
      mid: 'read',
      bot: 'unread'
    }
    let rev = 1
    const renderedIds = (h: PanelHarness): string[] =>
      h
        .el('review-list')
        .children.filter((c) => c.tagName === 'ARTICLE' && c.dataset.cardId)
        .map((c) => c.dataset.cardId!)
    const renderedHtml = (h: PanelHarness): string => {
      const listEl = h.el('review-list')
      const listHtml = listEl.children.length > 0 ? listEl.children.map((c) => c.innerHTML).join('\n') : listEl.innerHTML
      return `${h.subbarHtml()}\n${listHtml}`
    }

    const markReadAndSnap = (id: string): BoardSnapshot => {
      if (id === 'demo-top') currentState = { ...currentState, top: 'read' }
      if (id === 'demo-mid') currentState = { ...currentState, mid: 'read' }
      if (id === 'demo-bot') currentState = { ...currentState, bot: 'read' }
      rev += 1
      return makeThreeCardSnap(currentState, rev)
    }

    await withPanel(
      {
        storage,
        initial: makeThreeCardSnap(currentState, rev),
        onOpen: (id) => markReadAndSnap(id),
        onMarkRead: (id) => markReadAndSnap(id),
        onMarkUnread: (id) => {
          if (id === 'demo-top') currentState = { ...currentState, top: 'unread' }
          if (id === 'demo-mid') currentState = { ...currentState, mid: 'unread' }
          if (id === 'demo-bot') currentState = { ...currentState, bot: 'unread' }
          rev += 1
          return makeThreeCardSnap(currentState, rev)
        }
      },
      async (h) => {
        // 1. Default Pending view is All (`all` active), zero section-split headers, exact stable mixed order.
        const html0 = renderedHtml(h)
        assert.ok(html0.includes('data-action="set-pending-view" data-view="all" aria-selected="true"'))
        assert.ok(html0.includes('data-action="mark-all-read"'))
        assert.equal(html0.includes('review-section-head'), false, 'must not render split Unread / Read section headers')
        assert.deepEqual(renderedIds(h), ['demo-top', 'demo-mid', 'demo-bot'])

        // Top unread card shows NEW badge; middle read card does not.
        const topEl0 = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-top')!
        const midEl0 = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-mid')!
        assert.ok(topEl0.innerHTML.includes('data-unread-badge="1"'))
        assert.equal(midEl0.innerHTML.includes('data-unread-badge="1"'), false)

        // Type draft into top card before clicking card.open.
        const ta = {
          dataset: { replyInput: 'demo-top', replyDirect: '1' },
          value: '点开后不能丢的草稿',
          style: {} as Record<string, string>,
          scrollHeight: 44,
          closest: (sel: string) => (sel === '[data-reply-input]' ? ta : null),
          classList: { remove: () => {}, toggle: () => {} },
          removeAttribute: () => {}
        }
        h.el('review-list').dispatch('input', { target: ta })
        await h.settle()

        // 2. Click unread top card (`card.open`) -> auto-marks read IN PLACE with 0 DOM index shift,
        //    removes NEW badge, switches button row to ✓ Done, and preserves typed draft!
        await h.clickCard('demo-top')
        assert.deepEqual(renderedIds(h), ['demo-top', 'demo-mid', 'demo-bot'], 'card.open must keep exact index 0')
        const topEl1 = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-top')!
        const topHtml1 = topEl1.innerHTML
        assert.equal(topHtml1.includes('data-unread-badge="1"'), false, 'NEW badge removed after card.open')
        assert.equal(topHtml1.includes('data-action="mark-read"'), false, 'Read button replaced by ✓ Done CTA')
        assert.ok(topHtml1.includes('data-action="complete"'))
        assert.ok(topHtml1.includes('点开后不能丢的草稿</textarea>'), 'draft preserved after card.open')

        // 3. Filter to Unread (`unread`) -> only demo-bot remains; filter to Read (`read`) -> demo-top & demo-mid.
        await h.clickAction('set-pending-view', '', { view: 'unread' })
        assert.deepEqual(renderedIds(h), ['demo-bot'])

        await h.clickAction('set-pending-view', '', { view: 'read' })
        assert.deepEqual(renderedIds(h), ['demo-top', 'demo-mid'])

        // 4. Switch to Unread and open the last unread card (auto-marks read) -> smoothly falls back to All (no blank screen)!
        await h.clickAction('set-pending-view', '', { view: 'unread' })
        assert.deepEqual(renderedIds(h), ['demo-bot'])
        await h.clickCard('demo-bot')
        assert.deepEqual(renderedIds(h), ['demo-top', 'demo-mid', 'demo-bot'], 'clearing last unread falls back to All')
        assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="all" aria-selected="true"'))
        assert.equal(renderedHtml(h).includes('data-action="mark-all-read"'), false, 'Mark all read hides when unread === 0')

        // 5. Manually clicking into empty Unread sub-filter stays put with empty state & back button (never bounces away).
        await h.clickAction('set-pending-view', '', { view: 'unread' })
        assert.deepEqual(renderedIds(h), [])
        const emptyUnreadHtml = renderedHtml(h)
        assert.ok(emptyUnreadHtml.includes('data-action="set-pending-view" data-view="unread" aria-selected="true"'))
        assert.ok(emptyUnreadHtml.includes('empty-state'))
        assert.ok(emptyUnreadHtml.includes('data-action="set-pending-view" data-view="all"'))
      }
    )
  })

  test('v0.10.2 3-tab bar, Snoozed inside Pending sub-bar, legacy snoozed persistence migration, and unified .is-current highlight across all tabs', async () => {
    const renderedHtml = (h: PanelHarness): string => {
      const listEl = h.el('review-list')
      const listHtml = listEl.children.length > 0 ? listEl.children.map((c) => c.innerHTML).join('\n') : listEl.innerHTML
      return `${h.subbarHtml()}\n${listHtml}`
    }
    const renderedIds = (h: PanelHarness): string[] =>
      h
        .el('review-list')
        .children.filter((c) => c.tagName === 'ARTICLE' && c.dataset.cardId)
        .map((c) => c.dataset.cardId!)

    // 1. Cold boot with legacy `board-active-tab-v1 = 'snoozed'` seamlessly maps to `review` + `pendingSubView = 'snoozed'` and writes back `'review'`
    {
      const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'snoozed']])
      const snap = makeSnapshot({ 'demo-r1': 'review', 'demo-s1': 'snoozed', 'demo-s2': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 1)
      snap.focusedSessionId = 'demo-s1'
      await withPanel({ storage, initial: snap }, async (h) => {
        assert.equal(h.visibleTab(), 'review', 'legacy snoozed storage must land on Pending top tab')
        assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'review', 'legacy snoozed storage must be rewritten to review')
        assert.deepEqual(renderedIds(h).sort(), ['demo-s1', 'demo-s2'], 'snoozed sub-view must show only snoozed cards')
        const html = renderedHtml(h)
        assert.ok(html.includes('class="pending-snoozed-btn is-active"'))
        assert.ok(html.includes('aria-pressed="true"'))
        assert.ok(html.includes('data-action="set-pending-view" data-view="all" aria-selected="false"'))
        assert.equal(html.includes('data-action="mark-all-read"'), false, 'mark-all-read hides inside Snoozed sub-view')
        assert.equal(html.includes('card-current-badge'), false, 'zero Current text badge in Snoozed sub-view')
        const activeSnoozedEl = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-s1')!
        assert.equal(activeSnoozedEl.classes.has('is-current'), true, 'focused snoozed card must carry soft emerald .is-current')
        assert.equal(activeSnoozedEl.innerHTML.includes('data-action="quote"'), false, 'focused snoozed card hides quote button')

        // Staying parked in Snoozed sub-view when active Pending empties (1 -> 0) MUST NOT yank user away!
        const pendingCleared = makeSnapshot({ 'demo-r1': 'done', 'demo-s1': 'snoozed', 'demo-s2': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 2)
        await h.push(pendingCleared)
        assert.equal(h.visibleTab(), 'review', 'staying in Snoozed sub-view must not auto-jump away when active Pending empties')
        assert.deepEqual(renderedIds(h).sort(), ['demo-s1', 'demo-s2'])

        // Clicking Snoozed toggle pill again returns to active Pending (with subbar preserved even when empty!)
        await h.clickAction('toggle-pending-snoozed', '')
        assert.equal(h.visibleTab(), 'review')
        assert.deepEqual(renderedIds(h), [])
        assert.ok(renderedHtml(h).includes('data-action="toggle-pending-snoozed"'))
        assert.ok(renderedHtml(h).includes('No pending items'))
      })
    }

    // 2. Active Pending excludes snoozed from All/Unread/Read & top tab count; clearing last active Pending STILL auto-flows to Running even when snoozed > 0;
    //    and Done + Archived cards get unified `.is-current` highlight with zero text badges
    {
      const storage = new Map<string, unknown>()
      const snap1 = makeSnapshot({ 'demo-r1': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 1)
      snap1.cards.find((c) => c.id === 'demo-r1')!.attention = 'read'
      snap1.cards.find((c) => c.id === 'demo-r1')!.reviewReadState = 'read'
      snap1.counts = { ...snap1.counts, review: 1, reviewUnread: 0, reviewRead: 1, snoozed: 1 }
      snap1.focusedSessionId = 'demo-r1'

      await withPanel({ storage, initial: snap1 }, async (h) => {
        // Active Pending All view shows ONLY demo-r1 (never demo-s1), displays mail-unread icon & `.is-current`
        assert.deepEqual(renderedIds(h), ['demo-r1'])
        const readCardEl = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-r1')!
        assert.equal(readCardEl.classes.has('is-current'), true)
        assert.equal(readCardEl.innerHTML.includes('card-current-badge'), false)
        assert.ok(readCardEl.innerHTML.includes('class="mail-unread-dot"'))
        assert.ok(readCardEl.innerHTML.includes('data-hover-tooltip="Mark as unread"'))

        // Toggle into Snoozed -> shows demo-s1; toggle back -> shows demo-r1
        await h.clickAction('toggle-pending-snoozed', '')
        assert.deepEqual(renderedIds(h), ['demo-s1'])
        await h.clickAction('toggle-pending-snoozed', '')
        assert.deepEqual(renderedIds(h), ['demo-r1'])

        // Snoozing the last active Pending card (counts.review: 1 -> 0 while counts.snoozed: 1 -> 2, working: 1)
        // MUST still trigger empty-tab auto-flow Pending -> Running (never blocked by snoozed > 0)!
        await h.clickAction('snooze', 'demo-r1')
        assert.equal(h.visibleTab(), 'working', 'clearing last active Pending card must auto-flow to Running even when snoozed > 0')

        // Switch to Done tab and verify focused Done card carries `.is-current` with zero Current text pill
        const snapDoneCurrent = makeSnapshot({ 'demo-s1': 'snoozed', 'demo-r1': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 2)
        snapDoneCurrent.focusedSessionId = 'demo-d1'
        await h.push(snapDoneCurrent)
        await h.clickTab('done')
        const doneCardEl = h.el('review-list').children.find((c) => c.dataset.cardId === 'demo-d1')!
        assert.equal(doneCardEl.classes.has('is-current'), true, 'focused Done card must carry soft emerald .is-current')
        assert.equal(doneCardEl.innerHTML.includes('card-current-badge'), false, 'Done card must not render Current text badge')
        assert.equal(doneCardEl.innerHTML.includes('data-action="quote"'), false, 'focused Done card hides quote button')
      })
    }
  })
})

describe('ui/panelTabPersistence — Item #411 (v0.10.6) auto-switch to visible Pending view on new unread arrival', () => {
  const renderedHtml = (h: PanelHarness): string => {
    const listEl = h.el('review-list')
    const listHtml = listEl.children.length > 0 ? listEl.children.map((c) => c.innerHTML).join('\n') : listEl.innerHTML
    return `${h.subbarHtml()}\n${listHtml}`
  }
  const renderedIds = (h: PanelHarness): string[] =>
    h
      .el('review-list')
      .children.filter((c) => c.tagName === 'ARTICLE' && c.dataset.cardId)
      .map((c) => c.dataset.cardId!)

  const markCardRead = (card: ReviewCard): ReviewCard => ({
    ...card,
    attention: 'read',
    reviewReadState: 'read',
    readAt: 1_700_000_050_000
  })

  test('parked on Working (with 2 running tasks) + hidden pendingSubView (read/snoozed): new unread switches to Pending -> All and scrolls to top; preserves unread sub-view if already unread', async () => {
    // Subcase A: pendingSubView was 'read' before leaving to Working -> resets to 'all' and scrollTop = 0.
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-read': 'review', 'demo-w1': 'working', 'demo-w2': 'working', 'demo-w3': 'working' }, 1)
      initial.cards = initial.cards.map((c) => (c.id === 'demo-read' ? markCardRead(c) : c))
      initial.counts = { ...initial.counts, reviewUnread: 0, reviewRead: 1 }

      await withPanel({ storage, initial }, async (h) => {
        await h.clickAction('set-pending-view', '', { view: 'read' })
        await h.clickTab('working')
        h.el('review-list').scrollTop = 260

        const arrived = makeSnapshot({ 'demo-read': 'review', 'demo-w1': 'review', 'demo-w2': 'working', 'demo-w3': 'working' }, 2)
        arrived.cards = arrived.cards.map((c) => (c.id === 'demo-read' ? markCardRead(c) : c))
        arrived.counts = { ...arrived.counts, reviewUnread: 1, reviewRead: 1 }
        await h.push(arrived)

        assert.equal(h.visibleTab(), 'review', 'must auto-switch from Working to Pending even with 2 tasks still running')
        assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="all" aria-selected="true"'), 'must reset hidden read sub-view back to all')
        assert.equal(h.el('review-list').scrollTop, 0, 'must scroll list back to top so NEW card is immediately visible')
        assert.deepEqual(renderedIds(h).sort(), ['demo-read', 'demo-w1'])
      })
    }

    // Subcase B: pendingSubView was 'unread' before leaving to Working -> stays on 'unread' so only unread cards show.
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-u1': 'review', 'demo-read': 'review', 'demo-w1': 'working', 'demo-w2': 'working' }, 1)
      initial.cards = initial.cards.map((c) => (c.id === 'demo-read' ? markCardRead(c) : c))
      initial.counts = { ...initial.counts, reviewUnread: 1, reviewRead: 1 }

      await withPanel({ storage, initial }, async (h) => {
        await h.clickAction('set-pending-view', '', { view: 'unread' })
        await h.clickTab('working')
        h.el('review-list').scrollTop = 180

        const arrived = makeSnapshot({ 'demo-u1': 'review', 'demo-read': 'review', 'demo-w1': 'review', 'demo-w2': 'working' }, 2)
        arrived.cards = arrived.cards.map((c) => (c.id === 'demo-read' ? markCardRead(c) : c))
        arrived.counts = { ...arrived.counts, reviewUnread: 2, reviewRead: 1 }
        await h.push(arrived)

        assert.equal(h.visibleTab(), 'review')
        assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="unread" aria-selected="true"'), 'must keep visible unread sub-view intact')
        assert.equal(h.el('review-list').scrollTop, 0)
        assert.deepEqual(renderedIds(h).sort(), ['demo-u1', 'demo-w1'])
      })
    }
  })

  test('parked on Pending -> Read or Pending -> Snoozed: read/snoozed card waking on new reply auto-switches sub-view back to Pending -> All and scrolls to top', async () => {
    // Subcase A: parked on Pending -> Read, read card receives new reply and turns unread again.
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-r1': 'review', 'demo-r2': 'review' }, 1)
      initial.cards = initial.cards.map(markCardRead)
      initial.counts = { ...initial.counts, reviewUnread: 0, reviewRead: 2 }

      await withPanel({ storage, initial }, async (h) => {
        await h.clickAction('set-pending-view', '', { view: 'read' })
        h.el('review-list').scrollTop = 140

        const woke = makeSnapshot({ 'demo-r1': 'review', 'demo-r2': 'review' }, 2)
        woke.cards = woke.cards.map((c) => (c.id === 'demo-r2' ? markCardRead(c) : c))
        woke.counts = { ...woke.counts, reviewUnread: 1, reviewRead: 1 }
        await h.push(woke)

        assert.equal(h.visibleTab(), 'review')
        assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="all" aria-selected="true"'), 'must switch from Read sub-view back to All')
        assert.equal(h.el('review-list').scrollTop, 0)
        assert.deepEqual(renderedIds(h).sort(), ['demo-r1', 'demo-r2'])
      })
    }

    // Subcase B: parked on Pending -> Snoozed, snoozed card wakes on new reply into unread.
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-s1': 'snoozed', 'demo-s2': 'snoozed' }, 1)

      await withPanel({ storage, initial }, async (h) => {
        await h.clickAction('toggle-pending-snoozed', '')
        assert.deepEqual(renderedIds(h).sort(), ['demo-s1', 'demo-s2'])
        h.el('review-list').scrollTop = 210

        const woke = makeSnapshot({ 'demo-s1': 'review', 'demo-s2': 'snoozed' }, 2)
        await h.push(woke)

        assert.equal(h.visibleTab(), 'review')
        assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="all" aria-selected="true"'), 'must exit Snoozed sub-view into All on new unread')
        assert.equal(h.el('review-list').scrollTop, 0)
        assert.deepEqual(renderedIds(h), ['demo-s1'])
      })
    }
  })

  test('cold-boot hydration with historical unread cards in cache and first live fetch NEVER auto-switches away from restored tab', async () => {
    const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'working']])
    const cached = makeSnapshot({ 'demo-w1': 'working', 'demo-old-1': 'review' }, 1)
    const firstLive = makeSnapshot({ 'demo-w1': 'working', 'demo-old-1': 'review', 'demo-old-2': 'review' }, 2)
    storage.set(VIEW_CACHE_KEY, cached)

    await withPanel({ storage, initial: firstLive }, async (h) => {
      h.assertParkedOn('working', firstLive, 'cold-boot cache -> first live fetch must establish baseline without switching')

      // Subsequent unchanged poll still stays on Working.
      await h.push(makeSnapshot({ 'demo-w1': 'working', 'demo-old-1': 'review', 'demo-old-2': 'review' }, 3))
      assert.equal(h.visibleTab(), 'working')

      // Genuine live new unread after boot DOES auto-switch to Pending.
      const liveNew = makeSnapshot({ 'demo-w1': 'working', 'demo-old-1': 'review', 'demo-old-2': 'review', 'demo-live-new': 'review' }, 4)
      await h.push(liveNew)
      h.assertParkedOn('review', liveNew, 'genuine post-boot unread arrival must switch to Pending')
    })
  })

  test('manual card.markUnread inside Pending -> Read and active non-empty search NEVER steal focus or auto-switch tabs', async () => {
    // Subcase A: User manually clicks `mark-unread` on one of 2 read cards inside Pending -> Read -> stays on Read!
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-r1': 'review', 'demo-r2': 'review' }, 1)
      initial.cards = initial.cards.map(markCardRead)
      initial.counts = { ...initial.counts, reviewUnread: 0, reviewRead: 2 }

      const afterMarkUnread = makeSnapshot({ 'demo-r1': 'review', 'demo-r2': 'review' }, 2)
      afterMarkUnread.cards = afterMarkUnread.cards.map((c) => (c.id === 'demo-r2' ? markCardRead(c) : c))
      afterMarkUnread.counts = { ...afterMarkUnread.counts, reviewUnread: 1, reviewRead: 1 }

      await withPanel(
        {
          storage,
          initial,
          onMarkUnread: () => afterMarkUnread
        },
        async (h) => {
          await h.clickAction('set-pending-view', '', { view: 'read' })
          assert.deepEqual(renderedIds(h).sort(), ['demo-r1', 'demo-r2'])

          await h.clickAction('mark-unread', 'demo-r1')
          assert.ok(h.requests.includes('card.markUnread'))
          assert.equal(h.visibleTab(), 'review')
          assert.ok(renderedHtml(h).includes('data-action="set-pending-view" data-view="read" aria-selected="true"'), 'manual markUnread must NOT yank user out of Read sub-view')
          assert.deepEqual(renderedIds(h), ['demo-r2'])
        }
      )
    }

    // Subcase B: Active non-empty search in Done tab suppresses auto-switch when a new unread card arrives.
    {
      const storage = new Map<string, unknown>()
      const initial = makeSnapshot({ 'demo-d1': 'done', 'demo-w1': 'working' }, 1)
      await withPanel({ storage, initial }, async (h) => {
        await h.clickTab('done')
        const searchInput = h.el('review-search')
        searchInput.value = 'Demo task'
        searchInput.dispatch('input')
        await h.settle()

        const arrived = makeSnapshot({ 'demo-d1': 'done', 'demo-w1': 'review' }, 2)
        await h.push(arrived)
        assert.equal(h.visibleTab(), 'done', 'non-empty search must NOT be interrupted by new unread arrival')

        // Clear search cleanly before teardown to cancel pending debounce timer.
        searchInput.value = ''
        searchInput.dispatch('input')
        await h.settle()
      })
    }
  })

  test('pending card task-steps body click dispatches card.open and clears NEW badge in place, while toggle-steps header only collapses/expands (item #418)', async () => {
    const storage = new Map<string, unknown>()
    const initial = makeSnapshot({ 'demo-steps': 'review' }, 1)
    initial.cards = initial.cards.map((c) => ({
      ...c,
      taskSteps: [
        { title: '检查运行环境并调度本轮路线', status: 'done' },
        { title: '写入台账并渲染HTML报告', status: 'done' }
      ]
    }))
    const afterOpen: BoardSnapshot = {
      ...initial,
      revision: 2,
      focusedSessionId: 'demo-steps',
      cards: initial.cards.map(markCardRead),
      counts: { ...initial.counts, reviewUnread: 0, reviewRead: 1 }
    }

    await withPanel({ storage, initial, onOpen: () => afterOpen }, async (h) => {
      // 1. Click toggle-steps header to expand the checklist -> renders task-steps-list, NEVER dispatches card.open or marks read.
      await h.clickAction('toggle-steps', 'demo-steps', { defaultOpen: 'false' })
      assert.equal(h.requests.filter((r) => r === 'card.open').length, 0, 'toggle-steps must not trigger card.open')
      const expandedHtml = renderedHtml(h)
      assert.ok(expandedHtml.includes('class="task-steps-list"'), 'task-steps-list must render after expanding')
      assert.ok(expandedHtml.includes('检查运行环境并调度本轮路线'), 'step row title must be visible')
      assert.ok(expandedHtml.includes('data-unread-badge="1"'), 'expanding steps must keep unread NEW badge intact')

      // 2. Click inside the expanded .task-step-title inside .task-steps-box -> routes through panel.ts pointerdown + click -> dispatches card.open & clears NEW badge in place.
      const cardNode = {
        tag: 'article',
        classes: new Set(['card', 'is-clickable', 'is-unread-pending']),
        dataset: { cardId: 'demo-steps', cardOpen: 'demo-steps' },
        closest(sel: string) {
          const tokens = sel.split(',').map((s) => s.trim())
          if (tokens.includes('[data-card-open]')) return this
          return null
        }
      }
      const stepTitleNode = {
        tag: 'span',
        classes: new Set(['task-step-title']),
        dataset: {},
        closest(sel: string) {
          const tokens = sel.split(',').map((s) => s.trim())
          if (tokens.includes('.task-step-title')) return this
          if (tokens.includes('.task-step-row')) return { classes: new Set(['task-step-row']) }
          if (tokens.includes('.task-steps-list')) return { classes: new Set(['task-steps-list']) }
          if (tokens.includes('.task-steps-box')) return { classes: new Set(['task-steps-box', 'is-expanded']) }
          return cardNode.closest(sel)
        }
      }
      h.el('review-list').dispatch('pointerdown', { button: 0, clientX: 90, clientY: 160, target: stepTitleNode })
      h.el('review-list').dispatch('click', {
        target: stepTitleNode,
        clientX: 90,
        clientY: 160,
        stopPropagation: () => {}
      })
      await h.settle()

      assert.equal(h.requests.filter((r) => r === 'card.open').length, 1, 'clicking expanded step body text must dispatch card.open')
      assert.deepEqual(renderedIds(h), ['demo-steps'], 'card stays in place with 0 displacement')
      assert.equal(
        renderedHtml(h).includes('data-unread-badge="1"'),
        false,
        'clicking step body to open unread card must clear NEW badge in place'
      )

      // 3. Click toggle-steps header again to collapse -> hides task-steps-list, NEVER dispatches a second card.open.
      await h.clickAction('toggle-steps', 'demo-steps', { defaultOpen: 'false' })
      assert.equal(h.requests.filter((r) => r === 'card.open').length, 1, 'collapsing steps header must not trigger card.open')
      assert.equal(renderedHtml(h).includes('class="task-steps-list"'), false, 'task-steps-list must collapse cleanly')
    })
  })
})

describe('ui/panelTabPersistence — v0.10.7 pinned secondary subbar & scroll container isolation across all views', () => {
  const listRawHtml = (h: PanelHarness): string => {
    const listEl = h.el('review-list')
    const childHtml = listEl.children.map((c) => `${c.className} ${c.innerHTML}`).join('\n')
    return `${childHtml}\n${listEl.innerHTML}`
  }

  test('all 3 review tabs mount subbar strictly inside non-scrolling #review-subbar-host (never inside #review-list), supporting both normal and virtualized (>24 cards) lists + scroll reset/memory', async () => {
    const buckets: Record<string, ReviewBucket> = {
      'demo-p1': 'review',
      'demo-p2': 'review',
      'demo-s1': 'snoozed',
      'demo-w1': 'working',
      'demo-w2': 'working'
    }
    for (let i = 1; i <= 30; i += 1) {
      buckets[`demo-d${i}`] = 'done'
    }
    const snap = makeSnapshot(buckets, 1)
    snap.archivedCards = [
      {
        ...snap.cards.find((c) => c.id === 'demo-d1')!,
        id: 'demo-arch-1',
        archivedAt: 1_700_000_010_000
      }
    ]
    snap.counts = { ...snap.counts, archived: 1 }

    await withPanel({ storage: new Map<string, unknown>(), initial: snap }, async (h) => {
      // 1. Pending tab: subbar in #review-subbar-host, zero .subbar inside #review-list
      assert.equal(h.el('review-subbar-host').hidden, false)
      assert.ok(h.subbarHtml().includes('data-action="set-pending-view" data-view="all"'))
      assert.ok(h.subbarHtml().includes('data-action="toggle-pending-snoozed"'))
      assert.equal(listRawHtml(h).includes('pending-subbar'), false, '#review-list must not contain Pending subbar')

      // Click Snoozed inside pinned host while list is scrolled -> switches subview & isolates scroll memory
      h.el('review-list').scrollTop = 190
      await h.clickSubbarAction('toggle-pending-snoozed')
      assert.ok(h.subbarHtml().includes('class="pending-snoozed-btn is-active"'))
      assert.equal(listRawHtml(h).includes('pending-subbar'), false)
      assert.equal(h.el('review-list').scrollTop, 0, 'fresh snoozed sub-view starts at scrollTop 0')

      await h.clickSubbarAction('set-pending-view', { view: 'all' })
      assert.equal(h.el('review-list').scrollTop, 190, 'returning to Pending All restores saved scrollTop')

      // 2. Working tab: running subbar pinned in #review-subbar-host, grouped/flat toggle works from host
      await h.clickTab('working')
      assert.equal(h.el('review-subbar-host').hidden, false)
      assert.ok(h.subbarHtml().includes('data-action="set-running-view" data-mode="grouped"'))
      assert.equal(listRawHtml(h).includes('working-subbar'), false, '#review-list must not contain Working subbar')
      await h.clickSubbarAction('set-running-view', { mode: 'flat' })
      assert.ok(h.subbarHtml().includes('data-action="set-running-view" data-mode="flat" aria-pressed="true"'))
      assert.equal(listRawHtml(h).includes('working-subbar'), false)

      // 3. Done tab (virtualized >24 cards): done subbar pinned in #review-subbar-host, #review-list holds only .vlist-viewport
      await h.clickTab('done')
      assert.equal(h.el('review-subbar-host').hidden, false)
      assert.ok(h.subbarHtml().includes('data-action="set-done-view" data-view="all" aria-selected="true"'))
      assert.equal(
        h.el('review-list').children.some((c) => c.classes.has('subbar')),
        false,
        'virtualized Done #review-list must never contain .subbar'
      )
      assert.ok(
        h.el('review-list').children.some((c) => c.classes.has('vlist-viewport')),
        'virtualized Done #review-list mounts .vlist-viewport directly'
      )

      // Done sub-views (turn_history & archived static path) also keep subbar strictly outside #review-list
      await h.clickSubbarAction('set-done-view', { view: 'turn_history' })
      assert.ok(h.subbarHtml().includes('data-action="set-done-view" data-view="turn_history" aria-selected="true"'))
      assert.equal(listRawHtml(h).includes('done-subbar'), false)

      await h.clickSubbarAction('set-done-view', { view: 'archived' })
      assert.ok(h.subbarHtml().includes('data-action="set-done-view" data-view="archived" aria-selected="true"'))
      assert.equal(listRawHtml(h).includes('done-subbar'), false)
    })

    // 4. Empty Working tab hides #review-subbar-host cleanly (zero dangling height)
    const emptyWorkingSnap = makeSnapshot({ 'demo-d1': 'done' }, 1)
    await withPanel({ storage: new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'working']]), initial: emptyWorkingSnap }, async (h) => {
      assert.equal(h.el('review-subbar-host').hidden, true)
      assert.equal(h.subbarHtml(), '')
    })
  })

  test('Todo mini-view pins stats + Kanban subbar into #todo-subbar-host outside #todo-list and handles hub.open click', async () => {
    const snap = makeSnapshot({ 'demo-p1': 'review' }, 1)
    const todos = {
      items: [
        { id: 't1', title: 'Ship sticky bar', status: 'todo' as const, priority: 'high' as const, createdAt: 1000, updatedAt: 1000 },
        { id: 't2', title: 'Old done todo', status: 'done' as const, priority: 'medium' as const, createdAt: 900, updatedAt: 950 }
      ],
      workspaces: [],
      agents: ['antigravity'],
      updatedAt: 1000
    }

    await withPanel({ storage: new Map<string, unknown>(), initial: snap, todos }, async (h) => {
      await h.clickMode('todos')
      assert.equal(h.el('todo-subbar-host').hidden, false, 'non-empty todo list must pin stats/kanban bar into #todo-subbar-host')
      assert.ok(h.todoSubbarHtml().includes('data-action="open-hub-todos"'))
      assert.equal(
        h.el('todo-list').innerHTML.includes('data-action="open-hub-todos"'),
        false,
        '#todo-list scroll pane must not contain the pinned top stats/kanban bar'
      )

      const target = {
        closest: (sel: string) => (sel === '[data-action]' ? { dataset: { action: 'open-hub-todos' } } : null)
      }
      h.el('todo-subbar-host').dispatch('click', { target })
      await h.settle()
      assert.ok(h.requests.includes('hub.open'), 'clicking Kanban button inside #todo-subbar-host must request hub.open')
    })

    // Empty todo list hides #todo-subbar-host cleanly
    await withPanel({ storage: new Map<string, unknown>(), initial: snap }, async (h) => {
      await h.clickMode('todos')
      assert.equal(h.el('todo-subbar-host').hidden, true)
      assert.equal(h.todoSubbarHtml(), '')
    })
  })

  test('HTML/CSS layout contract: panel (Review/Worklog/Todo) and Hub (Room/Worklog/Summary/Todo) all pin secondary bars outside independent scroll containers with 0 sticky gap', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelHtml = readFileSync(path.join(uiDir, 'panel.html'), 'utf8')
    const hubHtml = readFileSync(path.join(uiDir, 'hub.html'), 'utf8')
    const css = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // Panel HTML structural order
    const tabbarEnd = panelHtml.indexOf('</nav>')
    const reviewHostPos = panelHtml.indexOf('id="review-subbar-host"')
    const stagePos = panelHtml.indexOf('class="review-list-stage"')
    assert.ok(tabbarEnd > 0 && reviewHostPos > tabbarEnd && stagePos > reviewHostPos, '#review-subbar-host must sit between </nav> and .review-list-stage')

    const todoFormEnd = panelHtml.indexOf('id="todo-quick-error"')
    const todoHostPos = panelHtml.indexOf('id="todo-subbar-host"')
    const todoListPos = panelHtml.indexOf('id="todo-list"')
    assert.ok(todoFormEnd > 0 && todoHostPos > todoFormEnd && todoListPos > todoHostPos, '#todo-subbar-host must sit between quick-add form and #todo-list')

    const wlPillsPos = panelHtml.indexOf('id="wl-range-pills"')
    const wlListPos = panelHtml.indexOf('id="worklog-list"')
    assert.ok(wlPillsPos > 0 && wlListPos > wlPillsPos, '#wl-range-pills must remain pinned above #worklog-list')

    // Hub HTML: every view (room, worklog, summary, todos) separates .hub-view-header from .hub-view-scroll
    for (const secId of ['hub-room', 'hub-worklog', 'hub-summary', 'hub-todos']) {
      const start = hubHtml.indexOf(`id="${secId}"`)
      const end = hubHtml.indexOf('</section>', start)
      assert.ok(start > 0 && end > start, `hub section ${secId} must exist`)
      const slice = hubHtml.slice(start, end)
      const hdrPos = slice.indexOf('class="hub-view-header"')
      const tbPos = slice.indexOf('class="hub-toolbar"')
      const scrollPos = slice.indexOf('class="hub-view-scroll"')
      assert.ok(hdrPos > 0 && tbPos > hdrPos && scrollPos > tbPos, `${secId} must pin .hub-toolbar inside .hub-view-header above .hub-view-scroll`)
    }

    // CSS contract: solid pinned headers, independent scroll panes, zero sticky gap on .wl-day-sticky, zero double scrollbar on .hub-main
    assert.ok(/\.review-subbar-host,\s*\.panel-subbar-host\s*\{[\s\S]*?flex-shrink:\s*0;[\s\S]*?background:\s*var\(--bg\);[\s\S]*?border-bottom:\s*1px solid var\(--border\);/.test(css))
    assert.ok(/\.review-subbar-host:not\(\[hidden\]\)\s*\+\s*\.review-list-stage\s*>\s*\.scroll-pane[\s\S]*?padding-top:\s*8px;/.test(css))
    assert.ok(/\.wl-day-sticky\s*\{[\s\S]*?position:\s*sticky;[\s\S]*?top:\s*-12px;/.test(css), '.wl-day-sticky top must match .scroll-pane padding-top (12px) for 0px bleed-through')
    assert.ok(/\.hub-main\s*\{[\s\S]*?overflow:\s*hidden;/.test(css), '.hub-main must not double-scroll')
    assert.ok(/\.hub-view-header\s*\{[\s\S]*?flex-shrink:\s*0;[\s\S]*?background:\s*var\(--bg\);/.test(css))
    assert.ok(/\.hub-view-scroll\s*\{[\s\S]*?flex:\s*1 1 auto;[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/.test(css))
  })
})

describe('ui/panelTabPersistence — Done backend pagination, real totals, scroll-to-bottom & full historical search', () => {
  test('222 done + 120 past turns + 15 archived under 220 KiB primary budget: shows real totals, infinite-scrolls to 12-03, auto-fetches archived, searches deep history & opens/archives paged cards', async () => {
    const DAY_MS = 24 * 3600 * 1000
    const BASE_TS = Date.UTC(2026, 11, 19, 18, 0, 0)

    let fullDone: ReviewCard[] = Array.from({ length: 222 }, (_, i) => {
      const ts = BASE_TS - i * Math.floor((17 * DAY_MS) / 222)
      const day = new Date(ts).toISOString().slice(5, 10)
      return {
        ...makeCard(`done-${String(i).padStart(3, '0')}`, 'done', i % 2 === 0 ? 'ws-alpha' : 'ws-beta'),
        title: `[${day}] Completed #${i}${i === 195 ? ' — 极光历史关键词' : ''}`,
        promptPreview: `提问正文 #${i} `.repeat(12),
        replyPreview: `完成回复正文 #${i} `.repeat(24),
        updatedAt: ts,
        completedAt: ts
      }
    })
    const fullTurns: TurnHistoryCard[] = Array.from({ length: 120 }, (_, i) => {
      const ts = BASE_TS - i * Math.floor((17 * DAY_MS) / 120) - 20_000
      return {
        cardType: 'turn_history',
        id: `turn:chat:hist-${i}:fp-${i}`,
        turn: {
          id: `turn:chat:hist-${i}:fp-${i}`,
          sessionId: `chat:hist-${i}`,
          turnFingerprint: `fp-${i}`,
          title: `Historical turn #${i}${i === 105 ? ' — 旧回合历史词' : ''}`,
          prompt: `旧回合问题 #${i}`.repeat(8),
          reply: `旧回合答复 #${i}`.repeat(16),
          replyHash: `th-${i}`,
          completedAt: ts,
          archivedAt: null,
          workspace: i % 2 === 0 ? 'ws-alpha' : 'ws-beta',
          agent: 'claude'
        },
        sourceSessionLiveness: 'idle',
        sourceSessionRunning: false
      }
    })
    let fullArchived: ReviewCard[] = Array.from({ length: 15 }, (_, i) => {
      const ts = BASE_TS - (i + 1) * DAY_MS
      return {
        ...makeCard(`arch-${String(i).padStart(2, '0')}`, 'done', 'ws-alpha'),
        title: `Archived session #${i}`,
        archivedAt: ts,
        completedAt: ts - 1000,
        updatedAt: ts
      }
    })

    let revision = 1
    const buildFull = (): BoardSnapshot => {
      const counts = computeDoneAuthoritativeCounts(fullDone, fullTurns, fullArchived)
      return {
        cards: fullDone,
        archivedCards: fullArchived,
        turnHistoryCards: fullTurns,
        workspaces: [
          { name: 'ws-alpha', repo: 'demo-repo', reviewCount: 0, workingCount: 0, snoozedCount: 0 },
          { name: 'ws-beta', repo: 'demo-repo', reviewCount: 0, workingCount: 0, snoozedCount: 0 }
        ],
        focusedWorkspace: null,
        focusedSessionId: null,
        settings: {
          language: 'zh',
          workspaceScope: 'all',
          defaultDensity: 'standard',
          defaultSnoozeMode: 'until_new_reply',
          showLastReply: true,
          notifyOnReviewReady: false,
          hiddenWorkspaces: []
        },
        counts: {
          review: 0,
          reviewUnread: 0,
          reviewRead: 0,
          needsDecision: 0,
          working: 0,
          workingRoots: 0,
          workingSubtasks: 0,
          workingTotal: 0,
          snoozed: 0,
          done: counts.done,
          doneAll: counts.all,
          turnHistory: counts.turnHistory,
          archived: counts.archived
        },
        revision,
        refreshedAt: BASE_TS + revision,
        error: null
      }
    }

    const wireInitial = fitBoardViewCacheForStorage(buildFull(), PANEL_MESSAGE_SAFE_BUDGET_BYTES)
    assert.ok(measureJsonBytes(wireInitial) <= PANEL_MESSAGE_SAFE_BUDGET_BYTES)
    assert.ok(wireInitial.cards.length < 222, 'primary snapshot must be trimmed under 220 KiB')
    assert.equal(wireInitial.archivedCards?.length, 0)

    const queryCalls: BoardQueryDoneInput[] = []
    const openedIds: string[] = []
    const archivedIds: string[] = []

    const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'done']])

    await withPanel(
      {
        storage,
        initial: wireInitial,
        onQueryDone: (input) => {
          queryCalls.push(input)
          const page = queryDonePage(buildFull(), input)
          assert.ok(measureJsonBytes(page) <= DONE_PAGE_SAFE_BUDGET_BYTES, 'every board.queryDone response must stay <= 180 KiB')
          return page
        },
        onOpen: (id) => {
          openedIds.push(id)
          return null
        },
        onArchive: (id) => {
          archivedIds.push(id)
          const hit = fullDone.find((c) => c.id === id)
          if (hit) {
            fullDone = fullDone.filter((c) => c.id !== id)
            fullArchived = [{ ...hit, archivedAt: BASE_TS + 9999 }, ...fullArchived]
            revision += 1
          }
          return fitBoardViewCacheForStorage(buildFull(), PANEL_MESSAGE_SAFE_BUDGET_BYTES)
        }
      },
      async (h) => {
        const extractSubBtn = (view: string): { selected: string; count: string } => {
          const html = h.subbarHtml()
          const re = new RegExp(
            `<button[^>]*data-action="set-done-view"[^>]*data-view="${view}"[^>]*aria-selected="(true|false)"[^>]*>[\\s\\S]*?<span class="subbar-toggle-num">(\\d+)<\\/span>`,
            'i'
          )
          const m = html.match(re)
          assert.ok(m, `sub-view "${view}" must be pinned inside #review-subbar-host`)
          return { selected: m[1], count: m[2] }
        }

        // 1. Pinned #review-subbar-host shows authoritative real totals (NOT clipped 40 / 0)!
        assert.equal(h.visibleTab(), 'done')
        assert.equal(h.el('review-subbar-host').hidden, false)
        assert.deepEqual(extractSubBtn('all'), { selected: 'true', count: '342' })
        assert.deepEqual(extractSubBtn('done'), { selected: 'false', count: '222' })
        assert.deepEqual(extractSubBtn('turn_history'), { selected: 'false', count: '120' })
        assert.deepEqual(extractSubBtn('archived'), { selected: 'false', count: '15' })

        // 2. Switch to "Done" sub-view and scroll to bottom repeatedly until all 222 items are loaded
        await h.clickDoneSubView('done')
        const listEl = h.el('review-list')
        for (let step = 0; step < 6; step += 1) {
          listEl.clientHeight = 640
          listEl.scrollHeight = 10_000
          listEl.scrollTop = 9_200 // distanceToBottom = 160px <= 320px
          listEl.dispatch('scroll')
          await h.fireTimers()
          await h.settle()
          const tailHtml = listEl.querySelector('.vlist-tail')?.innerHTML ?? ''
          if (tailHtml.includes('data-done-footer="complete"')) break
        }
        const doneQueries = queryCalls.filter((q) => q.subView === 'done' && !q.searchQuery)
        assert.ok(doneQueries.length >= 2, `expected >= 2 backend page fetches for 222 items, got ${doneQueries.length}`)
        const tailAfterAll = listEl.querySelector('.vlist-tail')?.innerHTML ?? ''
        assert.ok(tailAfterAll.includes('data-done-footer="complete"'), 'must display all-loaded footer after reaching item 222')
        assert.ok(tailAfterAll.includes('222'))

        // Scroll to the very bottom of the virtual viewport and confirm oldest 12-03 card `done-221` renders & opens!
        listEl.scrollTop = 40_000
        listEl.dispatch('scroll')
        await h.fireTimers()
        await h.settle()
        const virtualItemsEl = listEl.querySelector('.vlist-items')
        const virtualCardIds = (virtualItemsEl?.children ?? []).map((c) => c.dataset.cardId).filter(Boolean)
        assert.ok(virtualCardIds.length > 0 && virtualCardIds.length < 30, 'virtual list must mount only visible + overscan window')
        assert.equal(new Set(virtualCardIds).size, virtualCardIds.length, 'virtual window must contain 0 duplicate cards')
        assert.ok(virtualCardIds.includes('done-221'), 'oldest 12-03 card done-221 must render in virtual list at bottom')
        await h.clickCard('done-221')
        assert.ok(openedIds.includes('done-221'), 'clicking paged old card done-221 must trigger card.open')

        // Archive paged old card `done-221` -> updates authoritative counts cleanly (222 -> 221, archived 15 -> 16)
        await h.clickAction('archive', 'done-221')
        assert.ok(archivedIds.includes('done-221'))
        assert.deepEqual(extractSubBtn('done'), { selected: 'true', count: '221' })
        assert.deepEqual(extractSubBtn('archived'), { selected: 'false', count: '16' })

        // 3. Switch to "Archived" sub-view (primary packet had 0 archivedCards) -> auto-fetches all 16 from backend!
        await h.clickDoneSubView('archived')
        await h.settle()
        assert.ok(
          queryCalls.some((q) => q.subView === 'archived' && q.offset === 0),
          'switching to Archived when primary packet dropped archivedCards must auto-fetch page 0'
        )
        const archHtml = listEl.children.map((c) => c.innerHTML).join('\n')
        assert.ok(archHtml.includes('arch-00'), 'archived items must render after auto-fetch')

        // 4. Deep historical search hits card #195 (outside first-packet 40-card window) & opens directly
        await h.clickDoneSubView('all')
        const searchEl = h.el('review-search')
        searchEl.value = '极光历史关键词'
        searchEl.dispatch('input')
        // Verify debounce does not fire synchronously on keystroke, then resolves after 120ms debounce window
        await new Promise<void>((r) => setTimeout(r, 160))
        await h.fireTimers()
        await h.settle()
        assert.ok(
          queryCalls.some((q) => q.searchQuery === '极光历史关键词'),
          'debounced search in Done tab must query backend full snapshot via board.queryDone'
        )
        assert.deepEqual(extractSubBtn('all'), { selected: 'true', count: '1' })
        assert.deepEqual(extractSubBtn('done'), { selected: 'false', count: '1' })
        assert.deepEqual(extractSubBtn('turn_history'), { selected: 'false', count: '0' })
        assert.ok(listEl.children.map((c) => c.innerHTML).join('\n').includes('done-195'))
        await h.clickCard('done-195')
        assert.ok(openedIds.includes('done-195'), 'clicking searched deep historical card done-195 must trigger card.open')
      }
    )
  })
})

describe('ui/panelTabPersistence — v0.10.11 empty Pending auto-switch (snoozed excluded)', () => {
  const renderedIds = (h: PanelHarness): string[] =>
    h
      .el('review-list')
      .children.filter((c) => c.tagName === 'ARTICLE' && c.dataset.cardId)
      .map((c) => c.dataset.cardId!)

  const markCardRead = (card: ReviewCard): ReviewCard => ({
    ...card,
    attention: 'read',
    reviewReadState: 'read',
    readAt: 1_700_000_050_000
  })

  test('initial open / hydration with activePending === 0 && snoozed > 0 && running > 0 auto-switches silently to Running (with & without view cache)', async () => {
    const snap = makeSnapshot({ 'demo-s1': 'snoozed', 'demo-s2': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 1)

    // Case 1: Fresh boot (no persisted tab, no cache).
    await withPanel({ storage: new Map<string, unknown>(), initial: snap }, async (h) => {
      h.assertParkedOn('working', snap, 'fresh boot with only snoozed + working must switch to Working')
      assert.equal(h.el('toast-dock').innerHTML.trim(), '')
      assert.deepEqual(h.persistedTabWrites(), [])
    })

    // Case 2: Persisted `review` tab + stale cached snapshot that still had 1 pending item -> live fetch settles with 0 active pending + 2 snoozed + 1 working.
    const storage = new Map<string, unknown>([
      [ACTIVE_TAB_PREF_KEY, 'review'],
      [VIEW_CACHE_KEY, makeSnapshot({ 'demo-old': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 0)]
    ])
    await withPanel({ storage, initial: snap }, async (h) => {
      h.assertParkedOn('working', snap, 'cached->live hydration with activePending=0, snoozed=2, working=1 must switch to Working')
      assert.deepEqual(h.persistedTabWrites(), [])
      assert.equal(storage.get(ACTIVE_TAB_PREF_KEY), 'review')

      // Bidirectional closure: a brand-new unread arrives -> immediately switches back to Pending -> All at scrollTop 0!
      h.el('review-list').scrollTop = 180
      const newUnread = makeSnapshot({ 'demo-new': 'review', 'demo-s1': 'snoozed', 'demo-s2': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 2)
      await h.push(newUnread)
      h.assertParkedOn('review', newUnread, 'new unread arrival must switch back to Pending')
      assert.equal(h.el('review-list').scrollTop, 0, 'returning to Pending on new unread must scroll to top')
    })
  })

  test('snoozing the last active Pending item (activePending: 1->0, snoozed: 0->1, running > 0) auto-switches to Running immediately', async () => {
    const storage = new Map<string, unknown>()
    const before = makeSnapshot({ 'demo-r1': 'review', 'demo-w1': 'working', 'demo-d1': 'done' }, 1)
    const after = makeSnapshot({ 'demo-r1': 'snoozed', 'demo-w1': 'working', 'demo-d1': 'done' }, 2)

    await withPanel({ storage, initial: before, onSnooze: () => after }, async (h) => {
      h.assertParkedOn('review', before, 'starts on Pending with 1 active item')
      await h.clickAction('snooze', 'demo-r1')
      assert.ok(h.requests.includes('card.snooze'))
      h.assertParkedOn('working', after, 'snoozing last active Pending item with running > 0 must auto-switch to Running')
      assert.deepEqual(h.persistedTabWrites(), [])
    })
  })

  test('completing or answering the last active Pending item (both snoozed === 0 and snoozed > 0) auto-switches to Running', async () => {
    // Subcase A: complete with snoozed === 0
    {
      const before = makeSnapshot({ 'demo-r1': 'review', 'demo-w1': 'working' }, 1)
      const after = makeSnapshot({ 'demo-r1': 'done', 'demo-w1': 'working' }, 2)
      await withPanel({ storage: new Map<string, unknown>(), initial: before, onComplete: () => after }, async (h) => {
        await h.clickAction('complete', 'demo-r1')
        h.assertParkedOn('working', after, 'complete last active Pending (snoozed=0) must switch to Working')
      })
    }

    // Subcase B: complete with snoozed > 0
    {
      const before = makeSnapshot({ 'demo-r1': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 1)
      const after = makeSnapshot({ 'demo-r1': 'done', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 2)
      await withPanel({ storage: new Map<string, unknown>(), initial: before, onComplete: () => after }, async (h) => {
        await h.clickAction('complete', 'demo-r1')
        h.assertParkedOn('working', after, 'complete last active Pending (snoozed=1) must switch to Working')
      })
    }

    // Subcase C: answer-option (decision) with snoozed > 0
    {
      const before = makeSnapshot({ 'demo-item': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 1)
      before.cards = before.cards.map((c) =>
        c.id === 'demo-item'
          ? { ...c, kind: 'item' as const, cardType: 'decision' as const, needsDecision: true, itemOptions: ['Approve', 'Reject'] }
          : c
      )
      before.counts = { ...before.counts, needsDecision: 1 }
      const after = makeSnapshot({ 'demo-item': 'done', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 2)

      await withPanel(
        {
          storage: new Map<string, unknown>(),
          initial: before,
          onAnswerItem: () => after
        },
        async (h) => {
          await h.clickAction('answer-option', 'demo-item', { answer: 'Approve' })
          assert.ok(h.requests.includes('item.answer'))
          h.assertParkedOn('working', after, 'answering last decision item (snoozed=1) must switch to Working')
        }
      )
    }
  })

  test('activePending: 1->0 with running === 0 && done > 0 && snoozed > 0 still follows Pending -> Running -> Done priority (snoozed does not block Done flow)', async () => {
    const before = makeSnapshot({ 'demo-r1': 'review', 'demo-s1': 'snoozed', 'demo-d1': 'done' }, 1)
    const after = makeSnapshot({ 'demo-r1': 'snoozed', 'demo-s1': 'snoozed', 'demo-d1': 'done' }, 2)

    await withPanel({ storage: new Map<string, unknown>(), initial: before, onSnooze: () => after }, async (h) => {
      h.assertParkedOn('review', before, 'starts on Pending')
      await h.clickAction('snooze', 'demo-r1')
      h.assertParkedOn('done', after, 'clearing last active Pending with working=0 & done>0 must flow to Done even when snoozed>0')
    })
  })

  test('unread === 0 with read > 0 (activePending > 0, even with snoozed > 0 & running > 0) MUST NOT switch away to Running', async () => {
    const snap = makeSnapshot({ 'demo-read': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 1)
    snap.cards = snap.cards.map((c) => (c.id === 'demo-read' ? markCardRead(c) : c))
    snap.counts = { ...snap.counts, review: 1, reviewUnread: 0, reviewRead: 1, snoozed: 1 }

    await withPanel({ storage: new Map<string, unknown>(), initial: snap }, async (h) => {
      h.assertParkedOn('review', snap, 'read pending card counts as activePending > 0 and must stay on Pending')
      assert.deepEqual(renderedIds(h), ['demo-read'])

      // Marking an unread card read when it is the sole active Pending card keeps activePending === 1 -> stays on Pending!
      const snapUnread = makeSnapshot({ 'demo-u1': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 2)
      const snapAfterRead = makeSnapshot({ 'demo-u1': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 3)
      snapAfterRead.cards = snapAfterRead.cards.map((c) => (c.id === 'demo-u1' ? markCardRead(c) : c))
      snapAfterRead.counts = { ...snapAfterRead.counts, review: 1, reviewUnread: 0, reviewRead: 1, snoozed: 1 }
      await h.push(snapUnread)
      await h.push(snapAfterRead)
      h.assertParkedOn('review', snapAfterRead, 'unread 1->0 with read 0->1 keeps activePending=1 and must not jump to Working')
    })
  })

  test('anti-disruption guards: Snoozed sub-view, non-empty search query, and manual return to empty Pending never yank user away', async () => {
    // 1. Snoozed sub-view with activePending === 0 && snoozed > 0 && running > 0 stays put.
    {
      const storage = new Map<string, unknown>([[ACTIVE_TAB_PREF_KEY, 'snoozed']])
      const snap = makeSnapshot({ 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 1)
      await withPanel({ storage, initial: snap }, async (h) => {
        assert.equal(h.visibleTab(), 'review', 'legacy snoozed boot opens Pending -> Snoozed without jumping to Working')
        assert.deepEqual(renderedIds(h), ['demo-s1'])
        await h.push(makeSnapshot({ 'demo-s1': 'snoozed', 'demo-w1': 'working', 'demo-w2': 'working' }, 2))
        assert.equal(h.visibleTab(), 'review')
        assert.deepEqual(renderedIds(h), ['demo-s1'])
      })
    }

    // 2. Non-empty search query suppresses auto-switch even when activePending drops to 0 while Running > 0.
    {
      const before = makeSnapshot({ 'demo-r1': 'review', 'demo-w1': 'working' }, 1)
      const after = makeSnapshot({ 'demo-r1': 'done', 'demo-w1': 'working' }, 2)
      await withPanel({ storage: new Map<string, unknown>(), initial: before, onComplete: () => after }, async (h) => {
        const searchEl = h.el('review-search')
        searchEl.value = 'Demo task'
        searchEl.dispatch('input')
        await h.settle()

        await h.clickAction('complete', 'demo-r1')
        assert.equal(h.visibleTab(), 'review', 'non-empty search query must suppress empty-Pending auto-switch')

        // Clean up search debounce timer before teardown.
        searchEl.value = ''
        searchEl.dispatch('input')
        await h.settle()
      })
    }

    // 3. Manually clicking back to empty Pending stays put even with snoozed > 0 & running > 0, and resets after a new Pending card arrives & is cleared.
    {
      const snap = makeSnapshot({ 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 1)
      const afterSnooze = makeSnapshot({ 'demo-r1': 'snoozed', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 3)
      await withPanel({ storage: new Map<string, unknown>(), initial: snap, onSnooze: () => afterSnooze }, async (h) => {
        h.assertParkedOn('working', snap, 'boot auto-switches to Working')

        // Manually click empty Pending tab -> holds!
        await h.clickTab('review')
        h.assertParkedOn('review', snap, 'manual click back to empty Pending must stay put')

        // Enter Snoozed sub-view and manually toggle back to empty Pending -> still stays put!
        await h.clickSubbarAction('toggle-pending-snoozed')
        assert.deepEqual(renderedIds(h), ['demo-s1'])
        await h.clickSubbarAction('toggle-pending-snoozed')
        h.assertParkedOn('review', snap, 'exiting Snoozed back to empty Pending must not immediately yank user away')

        // New Pending item arrives -> resets hold; snoozing it now flows to Working!
        const arrived = makeSnapshot({ 'demo-r1': 'review', 'demo-s1': 'snoozed', 'demo-w1': 'working' }, 2)
        await h.push(arrived)
        h.assertParkedOn('review', arrived, 'shows newly arrived Pending card')
        await h.clickAction('snooze', 'demo-r1')
        assert.equal(h.visibleTab(), 'working', 'clearing Pending after hold reset flows cleanly back to Working')
      })
    }
  })
})
