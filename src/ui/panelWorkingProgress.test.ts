// End-to-end behavioural regression tests for "Working" tab default-expanded progress/detail panels.
// Mounts the REAL `panel.ts` against a lightweight fake DOM + fake `orca` API to verify:
// 1. Main task steps + subtask checklist + detail-only subtask all default to expanded in grouped & flat views.
// 2. Manual collapse persists under dedicated `working-collapsed-progress-v1` (0 bytes added to `triage-store-v2`),
//    survives polling refreshes & panel restarts without bouncing back, and reopens on second click.
// 3. Newly arriving working subtasks auto-expand while manually collapsed ones stay collapsed.
// 4. Leaving `working` automatically prunes stale collapse records and restores non-working default collapsed state.
// 5. Non-working tabs (review / done / snoozed) keep their original default-collapsed behavior untouched.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ExecutionTree, ExecutionTreeNode, ReviewBucket, ReviewCard } from '../protocol'
import { ACTIVE_TAB_PREF_KEY } from './reviewTabAutoSwitch'
import {
  RUNNING_VIEW_MODE_PREF_KEY,
  WORKING_COLLAPSED_PARENTS_PREF_KEY,
  WORKING_COLLAPSED_PROGRESS_PREF_KEY
} from './runningGrouping'

const BUCKETS: Array<'review' | 'working' | 'done'> = ['review', 'working', 'done']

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
  value = ''
  textContent = ''
  rawHtml = ''
  content: { firstElementChild: FakeEl | null } = { firstElementChild: null }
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

  get firstElementChild(): FakeEl | null {
    return this.children[0] ?? null
  }

  get innerHTML(): string {
    return this.html
  }
  set innerHTML(v: string) {
    this.html = v
    this.children.length = 0
    if (this.tagName === 'TEMPLATE') {
      const parsed = parseFirstElement(v)
      if (parsed) parsed.rawHtml = v
      this.content = { firstElementChild: parsed }
    }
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
  replaceChild(fresh: FakeEl, existing: FakeEl): FakeEl {
    const at = this.children.indexOf(existing)
    if (at >= 0) {
      this.children[at] = fresh
      existing.parentElement = null
      fresh.parentElement = this
    }
    return existing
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
  for (const t of tags.slice(1)) {
    if (/data-card-id=/.test(t[2])) root.appendChild(build(t[1], t[2]))
  }
  return root
}

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function copySources(): string {
  const parent = path.join(SRC_DIR, '..', '.orca', 'tmp-panel-instances')
  mkdirSync(parent, { recursive: true })
  const dest = mkdtempSync(path.join(parent, 'working-prog-'))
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

function makeCard(id: string, bucket: ReviewBucket, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'antigravity',
    rawState: bucket === 'working' ? 'working' : 'done',
    bucket,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: `wt-${id}`,
    workspace: 'demo-workspace',
    repo: 'demo-repo',
    paneKey: `pane-${id}`,
    title: `Task ${id}`,
    promptPreview: `Summary for ${id}`,
    replyPreview: bucket === 'working' ? '' : `Reply for ${id}`,
    updatedAt: 1_700_000_000_000,
    workingSinceAt: bucket === 'working' ? 1_700_000_000_000 : null,
    reviewSinceAt: bucket === 'review' ? 1_700_000_000_000 : null,
    completedAt: bucket === 'done' ? 1_700_000_000_000 : null,
    ...overrides
  }
}

function buildTestWorkingTree(cards: ReviewCard[]): ExecutionTree {
  const workingCards = cards.filter((c) => c.bucket === 'working')
  const workingById = new Map(workingCards.map((c) => [c.id, c]))
  const childrenByParent = new Map<string, string[]>()
  const roots: string[] = []
  for (const c of workingCards) {
    childrenByParent.set(c.id, [])
  }
  for (const c of workingCards) {
    if (c.parentSessionId && workingById.has(c.parentSessionId)) {
      childrenByParent.get(c.parentSessionId)!.push(c.id)
    } else {
      roots.push(c.id)
    }
  }
  const nodesById: Record<string, ExecutionTreeNode> = {}
  const visit = (id: string, depth: number, parentId: string | null): void => {
    const c = workingById.get(id)!
    const childIds = childrenByParent.get(id) ?? []
    nodesById[id] = {
      sessionId: id,
      depth,
      parentId,
      edgeKind: parentId ? 'orchestration_worker' : null,
      attachment: parentId
        ? { kind: 'attached_child', parentId, edgeKind: 'orchestration_worker' }
        : { kind: 'root' },
      childIds,
      subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
      card: {
        cardType: 'session',
        id: c.id,
        needsDecision: c.needsDecision,
        hasUnackedHardHealth: false,
        session: {
          id: c.id,
          bareId: c.id,
          kind: 'chat',
          origin: parentId ? 'worker' : 'human',
          title: c.title,
          workspace: c.workspace,
          repo: c.repo,
          worktreeId: c.worktreeId,
          paneKey: c.paneKey,
          agent: c.agent,
          isBotChat: Boolean(c.isBotChat),
          isHomeChat: false,
          isBackfilledBotChat: false,
          isSupervisedWorker: Boolean(parentId),
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: true,
          rawState: c.rawState,
          updatedAt: c.updatedAt,
          ...(c.promptPreview ? { prompt: c.promptPreview } : {}),
          replyHash: '',
          normalizedReplyHash: '',
          activeBgTaskCount: 0,
          ownActiveChildCount: childIds.length,
          liveness: childIds.length > 0 ? 'running_bg_tasks' : 'running_self',
          health: { kind: 'ok' },
          attention: 'acked',
          hiddenInDone: false,
          hasUnackedHardHealth: false,
          hasGenuineNewReply: false,
          workingSinceAt: c.workingSinceAt ?? c.updatedAt,
          reviewSinceAt: null,
          completedAt: null,
          archivedAt: null,
          snooze: null,
          linkedDecisionIds: [],
          parentEdge: null,
          childNodeIds: childIds,
          subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
          depth
        }
      },
      interruptedChildRefs: []
    }
    for (const cid of childIds) visit(cid, depth + 1, id)
  }
  for (const rid of roots) visit(rid, 0, null)
  return {
    roots,
    orphanRoots: [],
    nodesById,
    counts: {
      workingRoots: roots.length,
      workingSubtasks: workingCards.length - roots.length,
      workingTotal: workingCards.length
    }
  }
}

function makeSnapshot(cards: ReviewCard[], revision: number): BoardSnapshot {
  const count = (b: ReviewBucket): number => cards.filter((c) => c.bucket === b).length
  const workingTree = buildTestWorkingTree(cards)
  return {
    cards,
    archivedCards: [],
    turnHistoryCards: [],
    workingTree,
    workspaces: [
      {
        name: 'demo-workspace',
        repo: 'demo-repo',
        reviewCount: count('review'),
        workingCount: workingTree.counts.workingRoots,
        snoozedCount: count('snoozed')
      }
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
      review: count('review'),
      needsDecision: cards.filter((c) => c.bucket === 'review' && c.needsDecision).length,
      working: workingTree.counts.workingRoots,
      workingRoots: workingTree.counts.workingRoots,
      workingSubtasks: workingTree.counts.workingSubtasks,
      workingTotal: workingTree.counts.workingTotal,
      snoozed: count('snoozed'),
      done: count('done'),
      turnHistory: 0,
      archived: 0
    },
    revision,
    refreshedAt: 1_700_000_000_000 + revision * 1000,
    error: null
  }
}

class WorkingPanelHarness {
  readonly els = new Map<string, FakeEl>()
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
  readonly storageWrites: Array<[string, unknown]> = []
  readonly pushHandlers = new Map<string, Listener[]>()
  private tmpDir = ''
  private savedGlobals = new Map<string, PropertyDescriptor | undefined>()

  constructor(
    private readonly storage: Map<string, unknown>,
    private readonly initial: BoardSnapshot
  ) {}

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
      innerWidth: 360,
      innerHeight: 720,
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
        get: async (key: string) => (self.storage.has(key) ? self.storage.get(key) : null),
        set: async (key: string, value: unknown) => {
          self.storageWrites.push([key, value])
          self.storage.set(key, value)
        }
      },
      plugin: {
        on: (event: string, fn: Listener) => self.pushHandlers.set(event, [...(self.pushHandlers.get(event) ?? []), fn]),
        request: async (name: string) => {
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

  async clickTab(bucket: ReviewBucket): Promise<void> {
    this.tabBtns.find((b) => b.dataset.tab === bucket)!.click()
    await this.settle()
  }

  async clickAction(action: string, dataset: Record<string, string> = {}): Promise<void> {
    const btn = new FakeEl('button')
    btn.dataset.action = action
    for (const [k, v] of Object.entries(dataset)) btn.dataset[k] = v
    const target = {
      closest: (sel: string) => (sel === '[data-action]' ? btn : null)
    }
    this.el('review-list').dispatch('click', { target, clientX: 0, clientY: 0 })
    await this.settle()
  }

  async push(snapshot: BoardSnapshot): Promise<void> {
    for (const fn of this.pushHandlers.get('board.changed') ?? []) fn(snapshot)
    await this.settle()
  }

  cardHtml(cardId: string): string {
    const found = this.el('review-list').children.find((c) => c.dataset.cardId === cardId)
    return found?.rawHtml ?? ''
  }
}

describe('panel working tab — 主/子任务进度与详情默认展开、持久化防反弹、离场清理与非进行中 Tab 隔离', () => {
  test('归组与平铺视图下默认展开、手动折叠跨刷新与重启持久生效且可恢复、离场自动清理、待审/已完成/暂缓不受影响', async () => {
    const parentCard = makeCard('chat:main-1', 'working', {
      title: '主任务规划',
      childSessionIds: ['chat:sub-steps', 'chat:sub-detail'],
      taskSteps: [
        { title: '主步骤 1', status: 'done' },
        { title: '主步骤 2', status: 'in_progress' }
      ]
    })
    const subWithSteps = makeCard('chat:sub-steps', 'working', {
      parentSessionId: 'chat:main-1',
      workspace: 'demo-worker-steps',
      title: 'Demo steps worker',
      promptPreview: '整理示例任务摘要并同步状态检查',
      taskSteps: [
        { title: '执行示例步骤 1', status: 'in_progress' },
        { title: '补齐回归单测', status: 'pending' }
      ]
    })
    const subDetailOnly = makeCard('chat:sub-detail', 'working', {
      parentSessionId: 'chat:main-1',
      workspace: 'main',
      title: 'BetaBot',
      promptPreview: '检查示例服务运行状态与部署配置'
    })
    const reviewCard = makeCard('chat:rev-1', 'review', {
      title: '待审任务',
      taskSteps: [{ title: '待审步骤 1', status: 'done' }]
    })
    const doneCard = makeCard('chat:done-1', 'done', {
      title: '已完成任务',
      taskSteps: [{ title: '完成步骤 1', status: 'done' }]
    })
    const snoozedCard = makeCard('chat:snz-1', 'snoozed', {
      title: '暂缓任务',
      taskSteps: [{ title: '暂缓步骤 1', status: 'pending' }]
    })

    const storage = new Map<string, unknown>([
      [ACTIVE_TAB_PREF_KEY, 'working'],
      [RUNNING_VIEW_MODE_PREF_KEY, 'grouped']
    ])

    const snap1 = makeSnapshot([parentCard, subWithSteps, subDetailOnly, reviewCard, doneCard, snoozedCard], 1)

    // --- Session 1: default open -> manual collapse -> polling refresh + new subtask -> flat consistency ---
    const h1 = new WorkingPanelHarness(storage, snap1)
    try {
      await h1.boot()
      await h1.push(snap1)

      // 1. 归组视图默认全展开：主任务步骤清单 + 子任务列表 + 带 checklist 子任务 + 仅详情子任务
      const groupedParentHtml = h1.cardHtml('chat:main-1')
      assert.ok(groupedParentHtml.includes('data-action="toggle-steps"'), '主任务步骤按钮存在')
      assert.ok(groupedParentHtml.includes('<ul class="task-steps-list"'), '主任务步骤清单默认展开')
      assert.ok(groupedParentHtml.includes('主步骤 2'))
      assert.ok(groupedParentHtml.includes('data-subtask-drawer="chat:main-1"'), '父卡片子任务列表默认展开')
      assert.ok(groupedParentHtml.includes('data-subtask-detail="chat:sub-steps"'), '带 checklist 子任务默认展开')
      assert.ok(groupedParentHtml.includes('执行示例步骤 1'))
      assert.ok(groupedParentHtml.includes('data-subtask-detail="chat:sub-detail"'), '无步骤叶子节点直接展示任务摘要')
      assert.ok(groupedParentHtml.includes('检查示例服务运行状态与部署配置'))
      assert.equal(groupedParentHtml.includes('data-action="toggle-subtask-detail" data-id="chat:sub-detail"'), false, '无步骤叶子节点绝不渲染伪详情折叠按钮')

      // 2. 切到平铺视图：主任务与子任务各自进度均默认展开
      await h1.clickAction('set-running-view', { mode: 'flat' })
      assert.ok(h1.cardHtml('chat:main-1').includes('<ul class="task-steps-list"'), '平铺下主任务进度默认展开')
      assert.ok(h1.cardHtml('chat:sub-steps').includes('<ul class="task-steps-list"'), '平铺下子任务进度默认展开')
      assert.ok(h1.cardHtml('chat:sub-detail').includes('检查示例服务运行状态与部署配置'), '平铺下仅详情子任务摘要直接可见')

      // 3. 切回归组视图，手动折叠主任务进度与带 checklist 子任务
      await h1.clickAction('set-running-view', { mode: 'grouped' })
      await h1.clickAction('toggle-steps', { id: 'chat:main-1', defaultOpen: 'true' })
      await h1.clickAction('toggle-subtask-detail', { id: 'chat:sub-steps' })

      const afterCollapseHtml = h1.cardHtml('chat:main-1')
      assert.equal(afterCollapseHtml.includes('<ul class="task-steps-list"'), false, '主任务手动折叠生效')
      assert.equal(afterCollapseHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'), false, '步骤子任务手动折叠生效（隐藏步骤列表）')
      assert.ok(afterCollapseHtml.includes('class="task-steps-toggle subtask-steps-toggle"'), '收起后整条可点步骤折叠栏保持紧凑可见')
      assert.ok(afterCollapseHtml.includes('data-action="toggle-subtask-detail"'), '收起后仍可直接点整条折叠栏重新展开')
      assert.ok(afterCollapseHtml.includes('data-subtask-detail="chat:sub-detail"'), '无步骤叶子任务摘要保持可见')

      // 独立持久化小键生效，且对 triage-store-v2 零写入
      assert.deepEqual(
        [...(storage.get(WORKING_COLLAPSED_PROGRESS_PREF_KEY) as string[])].sort(),
        ['chat:main-1', 'chat:sub-steps']
      )
      assert.equal(
        h1.storageWrites.some(([k]) => k === 'triage-store-v2'),
        false,
        '不得向 triage-store-v2 写入任何折叠状态'
      )

      // 4. 轮询刷新并加入新进行中子任务：已手动折叠项绝不反弹，新子任务自动默认展开
      const subNew = makeCard('chat:sub-new', 'working', {
        parentSessionId: 'chat:main-1',
        workspace: 'new-worker',
        title: '新加入子任务',
        promptPreview: '新子任务详情摘要',
        taskSteps: [{ title: '新步骤 A', status: 'in_progress' }]
      })
      const snap2 = makeSnapshot(
        [
          { ...parentCard, childSessionIds: ['chat:sub-steps', 'chat:sub-detail', 'chat:sub-new'], updatedAt: 1_700_000_050_000 },
          subWithSteps,
          subDetailOnly,
          subNew,
          reviewCard,
          doneCard,
          snoozedCard
        ],
        2
      )
      await h1.push(snap2)

      const afterPollHtml = h1.cardHtml('chat:main-1')
      assert.equal(afterPollHtml.includes('<ul class="task-steps-list"'), false, '轮询后主任务不反弹')
      assert.equal(afterPollHtml.includes('补齐回归单测'), false, '轮询后步骤子任务清单不反弹')
      assert.ok(afterPollHtml.includes('新步骤 A'), '新子任务自动默认展开')

      // 平铺视图与归组视图手动折叠态保持一致，新子任务在平铺视图同样默认展开
      await h1.clickAction('set-running-view', { mode: 'flat' })
      assert.equal(h1.cardHtml('chat:main-1').includes('<ul class="task-steps-list"'), false)
      assert.equal(h1.cardHtml('chat:sub-steps').includes('<ul class="task-steps-list"'), false)
      assert.ok(h1.cardHtml('chat:sub-new').includes('<ul class="task-steps-list"'))
      await h1.clickAction('set-running-view', { mode: 'grouped' })

      // 5. 非「进行中」Tab（待审 / 暂缓子视图 / 已完成）保持原有默认折叠行为不受影响
      await h1.clickTab('review')
      assert.equal(h1.cardHtml('chat:rev-1').includes('<ul class="task-steps-list"'), false, '待审默认折叠')
      await h1.clickAction('toggle-pending-snoozed', {})
      assert.equal(h1.cardHtml('chat:snz-1').includes('<ul class="task-steps-list"'), false, '暂缓子视图默认折叠')
      await h1.clickTab('done')
      assert.equal(h1.cardHtml('chat:done-1').includes('<ul class="task-steps-list"'), false, '已完成默认折叠')
      await h1.clickTab('working')
    } finally {
      h1.dispose()
    }

    // --- Session 2: panel restart verifies persistence, reopen on second click, and auto-prune on leaving working ---
    const h2 = new WorkingPanelHarness(storage, snap1)
    try {
      await h2.boot()
      await h2.push(snap1)

      // 重启后手动折叠态持久生效，不反弹
      const restartedHtml = h2.cardHtml('chat:main-1')
      assert.equal(restartedHtml.includes('<ul class="task-steps-list"'), false, '重启后主任务仍保持折叠')
      assert.equal(restartedHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'), false, '重启后步骤子任务仍保持折叠')

      // 二次点击恢复展开主任务（步骤子任务仍保留折叠态）
      await h2.clickAction('toggle-steps', { id: 'chat:main-1', defaultOpen: 'true' })
      const reopenedHtml = h2.cardHtml('chat:main-1')
      assert.ok(reopenedHtml.includes('<ul class="task-steps-list"'), '主任务二次点击恢复展开')
      assert.equal(reopenedHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'), false, '未重新点击的步骤子任务仍折叠')
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PROGRESS_PREF_KEY), ['chat:sub-steps'])

      // 会话离开「进行中」（转入待审 / 已完成）：自动清理折叠记录，且待审/已完成中按默认折叠渲染
      const snapLeftWorking = makeSnapshot(
        [
          { ...parentCard, bucket: 'review', rawState: 'done', workingSinceAt: null, reviewSinceAt: 1_700_000_090_000 },
          { ...subWithSteps, bucket: 'done', rawState: 'done', workingSinceAt: null, completedAt: 1_700_000_090_000 },
          { ...subDetailOnly, bucket: 'done', rawState: 'done', workingSinceAt: null, completedAt: 1_700_000_090_000 },
          reviewCard,
          doneCard,
          snoozedCard
        ],
        3
      )
      await h2.push(snapLeftWorking)
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PROGRESS_PREF_KEY), [], '离开进行中后持久化折叠记录自动清空')

      // 即使主任务刚才在 working 中被二次点击恢复为展开态，进入待审 Tab 后也必须回到默认折叠态！
      await h2.clickTab('review')
      assert.equal(
        h2.cardHtml('chat:main-1').includes('<ul class="task-steps-list"'),
        false,
        '离开进行中转入待审后恢复非进行中 Tab 的默认折叠'
      )
      await h2.clickTab('done')
      assert.equal(
        h2.cardHtml('chat:sub-steps').includes('<ul class="task-steps-list"'),
        false,
        '离开进行中转入已完成后恢复默认折叠'
      )
    } finally {
      h2.dispose()
    }
  })

  test('多级子树逐层收起/展开 E2E：收起中间层 Bot 隐藏下级 Worker、跨 1 秒轮询与重启保态、顶层收起再展开恢复中间层态、离场自动清理', async () => {
    const rootCard = makeCard('chat:tree-root', 'working', {
      title: '为所有Bot添加派活规则',
      waitingForChildren: true,
      rawState: 'done',
      childSessionIds: ['chat:bot-a', 'chat:bot-b']
    })
    const botA = makeCard('chat:bot-a', 'working', {
      parentSessionId: 'chat:tree-root',
      isBotChat: true,
      botName: '执行助手',
      workspace: 'Bots',
      title: '派发区域 Worker',
      waitingForChildren: true,
      rawState: 'done',
      childSessionIds: ['chat:w-a1', 'chat:w-a2']
    })
    const workerA1 = makeCard('chat:w-a1', 'working', {
      parentSessionId: 'chat:bot-a',
      workspace: 'cpj-w1-region4',
      title: 'cpj-w1-region4'
    })
    const workerA2 = makeCard('chat:w-a2', 'working', {
      parentSessionId: 'chat:bot-a',
      workspace: 'cpj-w1-region1',
      title: 'cpj-w1-region1',
      promptPreview: '检查地区 1 输出结果'
    })
    const botB = makeCard('chat:bot-b', 'working', {
      parentSessionId: 'chat:tree-root',
      isBotChat: true,
      botName: '巡检Bot',
      workspace: 'Bots',
      title: '兄弟巡检节点',
      waitingForChildren: true,
      rawState: 'done',
      childSessionIds: ['chat:w-b1']
    })
    const workerB1 = makeCard('chat:w-b1', 'working', {
      parentSessionId: 'chat:bot-b',
      workspace: 'lookdown',
      title: 'lookdown'
    })

    const storage = new Map<string, unknown>([
      [ACTIVE_TAB_PREF_KEY, 'working'],
      [RUNNING_VIEW_MODE_PREF_KEY, 'grouped']
    ])
    const snap1 = makeSnapshot([rootCard, botA, workerA1, workerA2, botB, workerB1], 1)

    const h1 = new WorkingPanelHarness(storage, snap1)
    try {
      await h1.boot()
      await h1.push(snap1)

      const initialHtml = h1.cardHtml('chat:tree-root')
      assert.ok(initialHtml.includes('data-subtask-open="chat:w-a1"'))
      assert.ok(initialHtml.includes('data-subtask-open="chat:w-a2"'))
      assert.ok(initialHtml.includes('data-subtask-open="chat:w-b1"'))
      assert.ok(initialHtml.includes('data-action="toggle-working-children" data-id="chat:bot-a"'))
      assert.equal(initialHtml.includes('toggle-subtask-detail'), false, '无步骤叶子与中间层绝不渲染伪详情按钮')

      // 1. 点击中间层 bot-a 的收起按钮 -> w-a1 / w-a2 隐藏，兄弟 bot-b 与 w-b1 保持展开
      await h1.clickAction('toggle-working-children', { id: 'chat:bot-a', autoExpand: '0' })
      const collapsedBotAHtml = h1.cardHtml('chat:tree-root')
      assert.equal(collapsedBotAHtml.includes('data-subtask-open="chat:w-a1"'), false, '收起 bot-a 必须隐藏 w-a1')
      assert.equal(collapsedBotAHtml.includes('data-subtask-open="chat:w-a2"'), false, '收起 bot-a 必须隐藏 w-a2')
      assert.ok(collapsedBotAHtml.includes('data-subtask-open="chat:bot-a"'))
      assert.ok(collapsedBotAHtml.includes('2 运行中'), '收起后 bot-a 显示简洁运行汇总')
      assert.ok(collapsedBotAHtml.includes('data-subtask-open="chat:w-b1"'), '兄弟分支 w-b1 不受影响')
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PARENTS_PREF_KEY), ['chat:bot-a'])

      // 2. 1 秒高频轮询刷新 -> bot-a 保持收起态，绝不自动反弹
      const snap2 = makeSnapshot(
        [
          { ...rootCard, updatedAt: 1_700_000_010_000 },
          { ...botA, updatedAt: 1_700_000_010_000 },
          { ...workerA1, updatedAt: 1_700_000_010_000 },
          { ...workerA2, updatedAt: 1_700_000_010_000 },
          botB,
          workerB1
        ],
        2
      )
      await h1.push(snap2)
      const afterPollHtml = h1.cardHtml('chat:tree-root')
      assert.equal(afterPollHtml.includes('data-subtask-open="chat:w-a1"'), false, '轮询刷新后 bot-a 绝不反弹')
      assert.equal(afterPollHtml.includes('data-subtask-open="chat:w-a2"'), false)
      assert.ok(afterPollHtml.includes('data-subtask-open="chat:w-b1"'))

      // 3. 收起顶层主卡 -> 整棵抽屉隐藏；再展开顶层主卡 -> 恢复 bot-a 收起态与 bot-b 展开态
      await h1.clickAction('toggle-working-children', { id: 'chat:tree-root', autoExpand: '0' })
      assert.equal(h1.cardHtml('chat:tree-root').includes('data-subtask-drawer="chat:tree-root"'), false, '收起顶层隐藏整棵抽屉')
      await h1.clickAction('toggle-working-children', { id: 'chat:tree-root', autoExpand: '0' })
      const afterRootReopenHtml = h1.cardHtml('chat:tree-root')
      assert.ok(afterRootReopenHtml.includes('data-subtask-drawer="chat:tree-root"'))
      assert.equal(afterRootReopenHtml.includes('data-subtask-open="chat:w-a1"'), false, '展开顶层时必须保留 bot-a 收起态')
      assert.ok(afterRootReopenHtml.includes('data-subtask-open="chat:w-b1"'), '展开顶层时必须保留 bot-b 展开态')
    } finally {
      h1.dispose()
    }

    // 4. 面板重启后从 working-collapsed-parents-v1 恢复中间层收起态，点击二次展开，离场后自动清理
    const h2 = new WorkingPanelHarness(storage, snap1)
    try {
      await h2.boot()
      await h2.push(snap1)
      assert.equal(h2.cardHtml('chat:tree-root').includes('data-subtask-open="chat:w-a1"'), false, '重启后中间层收起态持久保持')
      await h2.clickAction('toggle-working-children', { id: 'chat:bot-a', autoExpand: '0' })
      assert.ok(h2.cardHtml('chat:tree-root').includes('data-subtask-open="chat:w-a1"'), '再次点击中间层恢复展开下级 Worker')
      assert.ok(h2.cardHtml('chat:tree-root').includes('data-subtask-open="chat:w-a2"'))
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PARENTS_PREF_KEY), [])

      // 收起后离场 -> 自动清理持久化记录
      await h2.clickAction('toggle-working-children', { id: 'chat:bot-a', autoExpand: '0' })
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PARENTS_PREF_KEY), ['chat:bot-a'])
      const snapDone = makeSnapshot(
        [rootCard, botA, workerA1, workerA2, botB, workerB1].map((c) => ({
          ...c,
          bucket: 'done' as const,
          rawState: 'done' as const,
          workingSinceAt: null,
          completedAt: 1_700_000_099_000
        })),
        3
      )
      await h2.push(snapDone)
      assert.deepEqual(storage.get(WORKING_COLLAPSED_PARENTS_PREF_KEY), [], '会话离开进行中后自动清理中间层折叠记录')
    } finally {
      h2.dispose()
    }
  })
})
