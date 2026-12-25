import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ExecutionTree, ExecutionTreeNode, InterruptedChildRef, ReviewCard } from '../protocol'
import { en } from '../i18n/en'
import { zh } from '../i18n/zh'
import {
  CARD_OPEN_INTERACTIVE_SELECTOR,
  createCardPointerGestureTracker,
  isCardOpenInteractiveTarget
} from './cardOpenInteraction'
import {
  buildActiveChildHighlightByParentId,
  buildRunningHierarchy,
  collectActiveWorkingParentIds,
  collectActiveWorkingProgressIds,
  computeRunningTreeHealth,
  formatRunningSubbarStats,
  formatTreeHealthSummary,
  formatWaitingChildrenDurationTitle,
  formatWaitingExternalDurationTitle,
  isDirtyPromptTitle,
  isFailedSubtaskCard,
  isWorkingGroupExpanded,
  isWorkingSubtaskDetailExpanded,
  MAX_PERSISTED_COLLAPSED_PARENTS,
  MAX_PERSISTED_COLLAPSED_PROGRESS,
  normalizeCollapsedWorkingParentIds,
  normalizeCollapsedWorkingProgressIds,
  normalizeRunningViewMode,
  pruneCollapsedWorkingParentIds,
  pruneCollapsedWorkingProgressIds,
  renderActiveChildBadge,
  renderFlatSubtaskEyebrow,
  renderRunningSubbar,
  renderSubtaskQuoteButton,
  renderSubtaskResumeControls,
  renderSubtaskTreeDrawer,
  renderTreeHealthChipInner,
  resolveActiveChildHighlight,
  resolveParentShortTitle,
  resolveRunningNodeHealth,
  resolveRunningNodeRole,
  resolveSubtaskDisplayName,
  resolveSubtaskSecondaryLabel,
  resolveWorkingCardTopState,
  RUNNING_VIEW_MODE_PREF_KEY,
  serializeCollapsedWorkingParentIds,
  serializeCollapsedWorkingProgressIds,
  toggleWorkingGroupExpanded,
  toggleWorkingSubtaskDetailExpanded,
  WORKING_COLLAPSED_PARENTS_PREF_KEY,
  WORKING_COLLAPSED_PROGRESS_PREF_KEY
} from './runningGrouping'

const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli)\.[a-zA-Z0-9_.]+\b/

function makeWorkingCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:w-1',
    cardType: 'session',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    bucket: 'working',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'main-app',
    repo: 'demo-repo',
    paneKey: 'pane-1',
    title: '推进主线重构',
    replyPreview: '',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: 1_700_000_000_000,
    reviewSinceAt: null,
    completedAt: null,
    ...overrides
  }
}

interface TreeSpecNode {
  card: ReviewCard
  children?: TreeSpecNode[]
  interruptedRefs?: ReviewCard[]
  isOrphan?: boolean
}

function toInterruptedChildRef(card: ReviewCard, relDepth = 1): InterruptedChildRef {
  return {
    sessionId: card.id,
    title: card.title,
    agent: card.agent,
    ...(card.botName ? { botName: card.botName } : {}),
    health:
      card.health && card.health.kind !== 'ok'
        ? card.health
        : card.interruption
          ? {
              kind: card.interruption.kind,
              sig: `sig:${card.id}`,
              hard: true,
              label: card.interruption.label,
              ...(card.interruption.detail ? { detail: card.interruption.detail } : {})
            }
          : { kind: 'failed', sig: `sig:${card.id}`, hard: true },
    updatedAt: card.updatedAt,
    depth: relDepth
  }
}

function makeTestExecutionTree(rootSpecs: TreeSpecNode[]): { tree: ExecutionTree; allCards: ReviewCard[] } {
  const roots: string[] = []
  const orphanRoots: string[] = []
  const nodesById: Record<string, ExecutionTreeNode> = {}
  const allCards: ReviewCard[] = []
  const seenCardIds = new Set<string>()

  const pushCard = (c: ReviewCard): void => {
    if (!seenCardIds.has(c.id)) {
      seenCardIds.add(c.id)
      allCards.push(c)
    }
  }

  const visit = (spec: TreeSpecNode, depth: number, parentId: string | null): void => {
    const c = spec.card
    pushCard(c)
    const childSpecs = spec.children ?? []
    const interruptedCards = spec.interruptedRefs ?? []
    for (const ic of interruptedCards) pushCard(ic)
    const childIds = childSpecs.map((ch) => ch.card.id)
    const health =
      c.health ??
      (c.rawState !== 'working' && c.interruption
        ? {
            kind: c.interruption.kind,
            sig: `sig:${c.id}`,
            hard: true,
            label: c.interruption.label,
            ...(c.interruption.detail ? { detail: c.interruption.detail } : {})
          }
        : { kind: 'ok' as const })
    const liveness =
      c.liveness ??
      (c.waitingForExternal
        ? 'waiting_external'
        : c.waitingForChildren && c.rawState !== 'working'
          ? 'running_bg_tasks'
          : 'running_self')

    nodesById[c.id] = {
      sessionId: c.id,
      depth,
      parentId,
      edgeKind: parentId ? 'orchestration_worker' : null,
      attachment: parentId
        ? { kind: 'attached_child', parentId, edgeKind: 'orchestration_worker' }
        : spec.isOrphan
          ? {
              kind: 'orphan_subtask',
              reason: 'parent_off_window',
              parentId: null,
              ...(c.parentSessionTitle ? { parentLabel: c.parentSessionTitle } : {})
            }
          : { kind: 'root' },
      childIds,
      subtreeStats: {
        running: childIds.length,
        blocked: 0,
        interrupted: interruptedCards.length,
        total: childIds.length + interruptedCards.length
      },
      card: {
        cardType: 'session',
        id: c.id,
        needsDecision: c.needsDecision,
        hasUnackedHardHealth: health.kind !== 'ok' && health.hard,
        session: {
          id: c.id,
          bareId: c.id,
          kind: c.kind === 'terminal' ? 'terminal' : 'chat',
          origin: c.isBotChat ? (c.isHomeChat ? 'bot_home' : 'bot_topic') : parentId ? 'worker' : 'human',
          title: c.title,
          workspace: c.workspace,
          repo: c.repo,
          worktreeId: c.worktreeId,
          paneKey: c.paneKey,
          agent: c.agent,
          ...(c.botName ? { botName: c.botName } : {}),
          isBotChat: Boolean(c.isBotChat),
          isHomeChat: Boolean(c.isHomeChat),
          isBackfilledBotChat: false,
          isSupervisedWorker: Boolean(parentId && !c.isBotChat),
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: true,
          rawState: c.rawState,
          updatedAt: c.updatedAt,
          ...(c.promptPreview ? { prompt: c.promptPreview } : {}),
          ...(c.replyPreview ? { reply: c.replyPreview } : {}),
          replyHash: '',
          normalizedReplyHash: '',
          activeBgTaskCount: 0,
          ownActiveChildCount: childIds.length,
          ...(spec.isOrphan && c.parentSessionTitle ? { orphanParentLabel: c.parentSessionTitle } : {}),
          liveness,
          health,
          attention: 'acked',
          hiddenInDone: false,
          hasUnackedHardHealth: health.kind !== 'ok' && health.hard,
          hasGenuineNewReply: false,
          workingSinceAt: c.workingSinceAt ?? c.updatedAt,
          reviewSinceAt: c.reviewSinceAt,
          completedAt: c.completedAt,
          archivedAt: null,
          snooze: null,
          linkedDecisionIds: [],
          parentEdge: null,
          childNodeIds: childIds,
          subtreeStats: {
            running: childIds.length,
            blocked: 0,
            interrupted: interruptedCards.length,
            total: childIds.length + interruptedCards.length
          },
          depth
        }
      },
      interruptedChildRefs: interruptedCards.map((ic) => toInterruptedChildRef(ic, 1))
    }

    for (const ch of childSpecs) {
      visit(ch, depth + 1, c.id)
    }
  }

  for (const r of rootSpecs) {
    roots.push(r.card.id)
    if (r.isOrphan) orphanRoots.push(r.card.id)
    visit(r, 0, null)
  }

  const workingTotal = Object.keys(nodesById).length
  const workingRoots = roots.length
  const workingSubtasks = workingTotal - workingRoots

  return {
    tree: {
      roots,
      orphanRoots,
      nodesById,
      counts: { workingRoots, workingSubtasks, workingTotal }
    },
    allCards
  }
}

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

  private matchesSingle(rawSelector: string): boolean {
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

  closest(selectorList: string): MockEl | null {
    let cur: MockEl | null = this
    while (cur) {
      if (selectorList.split(',').some((s) => cur!.matchesSingle(s))) return cur
      cur = cur.parentElement
    }
    return null
  }
}

describe('ui/runningGrouping — 父子归组、去重、环防御与孤立兜底', () => {
  test('归组模式按主任务收拢运行中子任务并彻底去重，Tab 主任务计数不含已归属子任务', () => {
    const p1 = makeWorkingCard({
      id: 'chat:parent-1',
      title: '全站升级与多端联调',
      workspace: 'Coordinator',
      activeChildCount: 2,
      waitingForChildren: true,
      childSessionIds: ['chat:child-1a', 'chat:child-1b']
    })
    const c1a = makeWorkingCard({
      id: 'chat:child-1a',
      parentSessionId: 'chat:parent-1',
      workspace: 'halo-web-upgrade',
      title: '升级 Web 端路由'
    })
    // Prefix mismatch (`orca_session_id:` vs `chat:`) still groups cleanly via normalized ID.
    const c1b = makeWorkingCard({
      id: 'chat:child-1b',
      parentSessionId: 'orca_session_id:parent-1',
      workspace: 'halo-ios-native',
      title: '适配 iOS 原生能力'
    })
    // Parent 2 links child via `childSessionIds` only (reverse-link backfill).
    const p2 = makeWorkingCard({
      id: 'chat:parent-2',
      title: '后端接口性能优化',
      childSessionIds: ['chat:child-2a']
    })
    const c2a = makeWorkingCard({
      id: 'chat:child-2a',
      workspace: 'api-cache-worker',
      title: '优化 Redis 连接池'
    })
    // Standalone main task with no subtasks.
    const p3 = makeWorkingCard({
      id: 'chat:parent-3',
      title: '日常巡检脚本'
    })
    // Orphan subtask whose parent is no longer in `working`.
    const orphan = makeWorkingCard({
      id: 'chat:orphan-1',
      parentSessionId: 'chat:finished-parent',
      parentSessionTitle: '已收尾的协调对话',
      workspace: 'cleanup-worker',
      title: '清理临时构建产物'
    })

    const { tree, allCards } = makeTestExecutionTree([
      { card: p1, children: [{ card: c1a }, { card: c1b }] },
      { card: p2, children: [{ card: c2a }] },
      { card: p3 },
      { card: orphan, isOrphan: true }
    ])
    // Include a duplicate card entry in `allCards` to verify pure rendering deduplication and strict count conservation.
    const summary = buildRunningHierarchy(tree, [...allCards, c1a], { locale: 'zh' })

    // Top-level main count = 3 main tasks + 1 orphan subtask = 4 (excludes 3 grouped subtasks).
    assert.equal(summary.mainCount, 4)
    assert.equal(summary.subtaskCount, 3)
    assert.equal(summary.totalCount, 7)

    // Grouped list has ONLY the 4 top-level cards (main tasks first, orphan subtask last) — zero duplicate flat child cards!
    assert.deepEqual(
      summary.groups.map((g) => g.card.id),
      ['chat:parent-1', 'chat:parent-2', 'chat:parent-3', 'chat:orphan-1']
    )
    assert.deepEqual(
      summary.groups[0].children.map((c) => c.id),
      ['chat:child-1a', 'chat:child-1b']
    )
    assert.deepEqual(
      summary.groups[1].children.map((c) => c.id),
      ['chat:child-2a']
    )
    assert.deepEqual(summary.groups[2].children, [])
    assert.equal(summary.groups[3].isOrphanSubtask, true)
    assert.deepEqual(summary.groups[3].children, [])

    // Flat view includes all 7 running cards in topological order with parent attribution.
    assert.equal(summary.flatItems.length, 7)
    assert.deepEqual(
      summary.flatItems.map((i) => i.card.id),
      ['chat:parent-1', 'chat:child-1a', 'chat:child-1b', 'chat:parent-2', 'chat:child-2a', 'chat:parent-3', 'chat:orphan-1']
    )
    assert.equal(summary.flatItems[0].isSubtask, false)
    assert.equal(summary.flatItems[1].isSubtask, true)
    assert.equal(summary.flatItems[1].hasActiveParent, true)
    assert.equal(summary.flatItems[1].parentShortTitle, '全站升级与多端联调')
    assert.equal(summary.flatItems[6].isSubtask, true)
    assert.equal(summary.flatItems[6].isOrphanSubtask, true)
    assert.equal(summary.flatItems[6].parentShortTitle, '已收尾的协调对话')
  })

  test('多层嵌套收拢到根主任务且防自环/互环不丢卡', () => {
    const root = makeWorkingCard({ id: 'chat:root', title: '根主任务' })
    const mid = makeWorkingCard({ id: 'chat:mid', parentSessionId: 'chat:root', title: '中层协调子任务' })
    const leaf = makeWorkingCard({ id: 'chat:leaf', parentSessionId: 'chat:mid', title: '叶子执行任务' })

    const selfLoop = makeWorkingCard({ id: 'chat:self', parentSessionId: 'chat:self', title: '自环异常任务' })
    const cycA = makeWorkingCard({ id: 'chat:cyc-a', parentSessionId: 'chat:cyc-b', title: '互环 A' })
    const cycB = makeWorkingCard({ id: 'chat:cyc-b', parentSessionId: 'chat:cyc-a', title: '互环 B' })

    // Even if card metadata contains dirty/cyclic `parentSessionId` links, pure UI adapter strictly trusts `ExecutionTree`
    // without running any secondary tree construction or cycle breaking.
    const { tree, allCards } = makeTestExecutionTree([
      { card: root, children: [{ card: mid, children: [{ card: leaf }] }] },
      { card: selfLoop },
      { card: cycA },
      { card: cycB }
    ])
    const summary = buildRunningHierarchy(tree, allCards, { locale: 'zh' })

    // Root holds both mid & leaf (deduplicated); selfLoop, cycA, cycB survive as top-level nodes without infinite recursion or loss.
    const rootGroup = summary.groups.find((g) => g.card.id === 'chat:root')
    assert.ok(rootGroup)
    assert.deepEqual(
      rootGroup.children.map((c) => c.id),
      ['chat:mid', 'chat:leaf']
    )
    assert.equal(summary.totalCount, 6)
    assert.equal(summary.flatItems.length, 6)
    const leafFlat = summary.flatItems.find((i) => i.card.id === 'chat:leaf')
    assert.equal(leafFlat?.parentShortTitle, '中层协调子任务')
    assert.ok(summary.groups.some((g) => g.card.id === 'chat:self'))
    assert.ok(summary.groups.some((g) => g.card.id === 'chat:cyc-a'))
    assert.ok(summary.groups.some((g) => g.card.id === 'chat:cyc-b'))
  })
})

describe('ui/runningGrouping — Tab 计数、顶栏统计、归组/平铺切换与筛选保底', () => {
  test('顶栏拆分统计与中英文双语文案完全匹配规格且无裸 key', () => {
    const splitSummary = { mainCount: 3, subtaskCount: 5 }
    assert.equal(formatRunningSubbarStats(splitSummary, 'zh'), '3 个主任务 · 5 个子任务运行中')
    assert.equal(formatRunningSubbarStats(splitSummary, 'en'), '3 main · 5 subtasks running')

    const mainOnlySummary = { mainCount: 4, subtaskCount: 0 }
    assert.equal(formatRunningSubbarStats(mainOnlySummary, 'zh'), '共 4 个任务运行中')
    assert.equal(formatRunningSubbarStats(mainOnlySummary, 'en'), '4 running')

    for (const locale of ['zh', 'en'] as const) {
      const groupedBar = renderRunningSubbar(splitSummary, 'grouped', locale)
      const flatBar = renderRunningSubbar(mainOnlySummary, 'flat', locale)
      assert.equal(RAW_KEY_PATTERN.test(groupedBar), false)
      assert.equal(RAW_KEY_PATTERN.test(flatBar), false)
      assert.ok(groupedBar.includes('data-action="set-running-view" data-mode="grouped" aria-pressed="true"'))
      assert.ok(groupedBar.includes('data-action="set-running-view" data-mode="flat" aria-pressed="false"'))
      assert.ok(flatBar.includes('data-action="set-running-view" data-mode="flat" aria-pressed="true"'))
      if (locale === 'zh') {
        assert.ok(groupedBar.includes('>归组</button>'))
        assert.ok(groupedBar.includes('>平铺</button>'))
      } else {
        assert.ok(groupedBar.includes('>Grouped</button>'))
        assert.ok(groupedBar.includes('>Flat</button>'))
      }
    }

    assert.equal(normalizeRunningViewMode('flat'), 'flat')
    assert.equal(normalizeRunningViewMode('grouped'), 'grouped')
    assert.equal(normalizeRunningViewMode(null), 'grouped')
    assert.equal(normalizeRunningViewMode('unknown'), 'grouped')
  })

  test('搜索或工作区筛选仅命中子任务时，归组模式保留主卡并自动展开命中子行，平铺模式保留父归属眉标', () => {
    const parent = makeWorkingCard({
      id: 'chat:coord',
      workspace: 'BotHome',
      title: '多端协同发布'
    })
    const childWeb = makeWorkingCard({
      id: 'chat:web',
      parentSessionId: 'chat:coord',
      workspace: 'halo-web-upgrade',
      title: 'Web 端首屏优化'
    })
    const childIos = makeWorkingCard({
      id: 'chat:ios',
      parentSessionId: 'chat:coord',
      workspace: 'halo-ios-native',
      title: 'iOS 端离线同步'
    })
    const otherMain = makeWorkingCard({
      id: 'chat:other',
      workspace: 'docs-site',
      title: '文档站点构建'
    })

    const { tree, allCards } = makeTestExecutionTree([
      { card: parent, children: [{ card: childWeb }, { card: childIos }] },
      { card: otherMain }
    ])

    // Case 1: User searches "halo-web" -> only childWeb matches directly!
    const subOnlySummary = buildRunningHierarchy(tree, allCards, {
      isFiltered: true,
      matchingIds: new Set(['chat:web']),
      locale: 'zh'
    })
    assert.equal(subOnlySummary.mainCount, 1)
    assert.equal(subOnlySummary.subtaskCount, 1)
    assert.equal(subOnlySummary.groups.length, 1)
    assert.equal(subOnlySummary.groups[0].card.id, 'chat:coord')
    assert.deepEqual(
      subOnlySummary.groups[0].children.map((c) => c.id),
      ['chat:web']
    )
    assert.equal(subOnlySummary.groups[0].autoExpandForFilter, true)
    assert.equal(subOnlySummary.flatItems.length, 1)
    assert.equal(subOnlySummary.flatItems[0].card.id, 'chat:web')
    assert.equal(subOnlySummary.flatItems[0].parentShortTitle, '多端协同发布')

    // Case 2: User selects parent's workspace -> parent matches directly, children don't match workspace name.
    const parentOnlySummary = buildRunningHierarchy(tree, allCards, {
      isFiltered: true,
      matchingIds: new Set(['chat:coord']),
      locale: 'zh'
    })
    assert.equal(parentOnlySummary.mainCount, 1)
    assert.equal(parentOnlySummary.subtaskCount, 2)
    assert.equal(parentOnlySummary.groups[0].autoExpandForFilter, false)
    assert.equal(parentOnlySummary.groups[0].children.length, 2)
    assert.deepEqual(
      parentOnlySummary.flatItems.map((i) => i.card.id),
      ['chat:coord']
    )

    // Case 3: No match -> cleanly empty.
    const emptySummary = buildRunningHierarchy(tree, allCards, {
      isFiltered: true,
      matchingIds: new Set(),
      locale: 'zh'
    })
    assert.equal(emptySummary.mainCount, 0)
    assert.equal(emptySummary.subtaskCount, 0)
    assert.equal(emptySummary.groups.length, 0)
    assert.equal(emptySummary.flatItems.length, 0)
  })

  test('默认展开与按主卡 ID 记忆手动折叠状态（支持持久化清洗、自动清理已结束会话及筛选自动展开）', () => {
    const collapsedIds = new Set<string>()
    const filterCollapsedIds = new Set<string>()

    // Default expanded when untouched (fresh upgrade / no collapsed preference).
    assert.equal(isWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), true)
    assert.equal(isWorkingGroupExpanded('chat:p2', false, collapsedIds, filterCollapsedIds), true)

    // Click to collapse -> stays collapsed across repeated queries/polls; sibling stays expanded.
    assert.equal(toggleWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), false)
    assert.equal(isWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), false)
    assert.equal(collapsedIds.has('chat:p1'), true)
    assert.equal(isWorkingGroupExpanded('chat:p2', false, collapsedIds, filterCollapsedIds), true)

    // Click again to re-expand -> removed from collapsedIds.
    assert.equal(toggleWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), true)
    assert.equal(isWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), true)
    assert.equal(collapsedIds.has('chat:p1'), false)

    // Even if manually collapsed in normal mode, filter match auto-expands without mutating collapsedIds.
    assert.equal(toggleWorkingGroupExpanded('chat:p1', false, collapsedIds, filterCollapsedIds), false)
    assert.equal(isWorkingGroupExpanded('chat:p1', true, collapsedIds, filterCollapsedIds), true)
    assert.equal(toggleWorkingGroupExpanded('chat:p1', true, collapsedIds, filterCollapsedIds), false)
    assert.equal(isWorkingGroupExpanded('chat:p1', true, collapsedIds, filterCollapsedIds), false)
    assert.equal(toggleWorkingGroupExpanded('chat:p1', true, collapsedIds, filterCollapsedIds), true)
    assert.equal(isWorkingGroupExpanded('chat:p1', true, collapsedIds, filterCollapsedIds), true)
    assert.equal(collapsedIds.has('chat:p1'), true)

    // Persistence normalization, cap, and finished-session pruning.
    assert.equal(WORKING_COLLAPSED_PARENTS_PREF_KEY, 'working-collapsed-parents-v1')
    assert.equal(normalizeCollapsedWorkingParentIds(null).size, 0)
    assert.equal(normalizeCollapsedWorkingParentIds('bad').size, 0)
    const parsed = normalizeCollapsedWorkingParentIds(['chat:p1', '', 42, ' chat:p2 ', 'chat:p1'])
    assert.deepEqual([...parsed], ['chat:p1', 'chat:p2'])

    const oversized = new Set(Array.from({ length: MAX_PERSISTED_COLLAPSED_PARENTS + 10 }, (_, i) => `chat:p-${i}`))
    const serialized = serializeCollapsedWorkingParentIds(oversized)
    assert.equal(serialized.length, MAX_PERSISTED_COLLAPSED_PARENTS)
    assert.equal(serialized[serialized.length - 1], `chat:p-${MAX_PERSISTED_COLLAPSED_PARENTS + 9}`)

    const pruneTarget = new Set(['chat:live-1', 'chat:finished-old'])
    assert.equal(pruneCollapsedWorkingParentIds(pruneTarget, new Set(['chat:live-1'])), true)
    assert.deepEqual([...pruneTarget], ['chat:live-1'])
    assert.equal(pruneCollapsedWorkingParentIds(pruneTarget, new Set(['chat:live-1'])), false)
  })
})

describe('ui/runningGrouping — 子行工作区名优先提取、树形抽屉与平铺归属眉标', () => {
  test('优先提取干净工作区名并屏蔽脏路径 prompt，泛用分支名下回退干净短任务名', () => {
    assert.equal(isDirtyPromptTitle('Read /Users/demo/.gemini/skills/foo/SKILL.md and execute'), true)
    assert.equal(isDirtyPromptTitle('You are working inside Orca, a multi-agent IDE.'), true)
    assert.equal(isDirtyPromptTitle('──── From: BOT:Alpha (handoff) ────'), true)
    assert.equal(isDirtyPromptTitle('修复登录态刷新异常'), false)

    // 1. Specific workspace name + dirty prompt title -> clean workspace name only, secondary suppressed!
    const dirtySubtask = makeWorkingCard({
      workspace: 'halo-web-upgrade',
      title: 'Read /Users/demo/.gemini/skills/deploy/SKILL.md and check all routes'
    })
    const primary1 = resolveSubtaskDisplayName(dirtySubtask, 'zh')
    assert.equal(primary1, 'halo-web-upgrade')
    assert.equal(resolveSubtaskSecondaryLabel(dirtySubtask, primary1, 'zh'), '')

    // 2. Specific workspace name + clean semantic title -> workspace name primary, clean subtitle secondary.
    const cleanSubtask = makeWorkingCard({
      workspace: 'halo-ios-native',
      title: '完成离线缓存同步'
    })
    const primary2 = resolveSubtaskDisplayName(cleanSubtask, 'zh')
    assert.equal(primary2, 'halo-ios-native')
    assert.equal(resolveSubtaskSecondaryLabel(cleanSubtask, primary2, 'zh'), '完成离线缓存同步')

    // 3. Generic workspace name (`main`) + clean short title -> prefer clean short title.
    const genericWsCleanTitle = makeWorkingCard({
      workspace: 'main',
      title: '排查支付回调超时'
    })
    assert.equal(resolveSubtaskDisplayName(genericWsCleanTitle, 'zh'), '排查支付回调超时')

    // 4. Generic workspace name (`main`) + dirty prompt title -> fall back to `main`, never leak path!
    const genericWsDirtyTitle = makeWorkingCard({
      workspace: 'main',
      title: 'Open /Users/demo/project/AGENTS.md and refactor'
    })
    assert.equal(resolveSubtaskDisplayName(genericWsDirtyTitle, 'zh'), 'main')

    // 5. Parent short title strips legacy prefixes and truncates cleanly.
    const pShort = resolveParentShortTitle(
      makeWorkingCard({ title: '1215｜优化｜Board Pro 进行中任务主子归组与计数拆分方案落地' }),
      undefined,
      'zh'
    )
    assert.ok(pShort.shortTitle && !pShort.shortTitle.includes('1215｜'))
    assert.ok(pShort.shortTitle.length <= 29)
  })

  test('树形抽屉渲染紧凑子行（工作区名、步骤进度、耗时、跳转属性）与 `[❝]` 按钮状态及当前对话自动隐藏', () => {
    const now = 1_700_000_840_000 // +14m from workingSinceAt
    const c1 = makeWorkingCard({
      id: 'chat:sub-1',
      workspace: 'halo-web-upgrade',
      title: 'Read /Users/demo/.gemini/skills/foo/SKILL.md',
      workingSinceAt: 1_700_000_000_000,
      taskSteps: [
        { title: '初始化环境', status: 'done' },
        { title: '重构路由', status: 'done' },
        { title: '补齐单测', status: 'in_progress' },
        { title: '验收构建', status: 'pending' }
      ]
    })
    const c2 = makeWorkingCard({
      id: 'chat:sub-2',
      workspace: 'halo-ios-native',
      title: '同步推送通知模块',
      workingSinceAt: 1_700_000_600_000
    })

    const htmlZh = renderSubtaskTreeDrawer('chat:parent-1', [c1, c2], {
      currentId: 'chat:sub-2',
      compact: false,
      animating: true,
      now,
      locale: 'zh',
      isBusy: () => false,
      resolveQuoteState: (cid) => (cid === 'chat:sub-1' ? 'quoting' : 'idle'),
      isCurrentConversation: (ch) => ch.id === 'chat:sub-2'
    })

    assert.equal(RAW_KEY_PATTERN.test(htmlZh), false)
    assert.ok(htmlZh.includes('class="subtask-drawer is-animating"'))
    assert.ok(htmlZh.includes('data-subtask-drawer="chat:parent-1"'))
    // c1 shows clean workspace name, step progress 2/4, 14分钟 elapsed, dirty SKILL.md suppressed, and quoting spinner!
    assert.ok(htmlZh.includes('>halo-web-upgrade</span>'))
    assert.equal(htmlZh.includes('SKILL.md'), false)
    assert.ok(htmlZh.includes('>2/4</span>'))
    assert.ok(htmlZh.includes('data-live-since="1700000000000"'))
    assert.ok(htmlZh.includes('>14分钟</span>'))
    assert.ok(htmlZh.includes('class="subtask-block is-clickable" role="button" tabindex="0" data-subtask-open="chat:sub-1"'))
    assert.ok(htmlZh.includes('class="subtask-quote-btn is-quoting"'))
    assert.ok(htmlZh.includes('aria-busy="true"'))
    // c2 is current conversation -> highlighted as is-current and its `[❝]` quote button is automatically hidden!
    assert.ok(htmlZh.includes('class="subtask-tree-row is-depth-1 is-last is-current is-running"'))
    assert.ok(htmlZh.includes('>halo-ios-native</span>'))
    assert.ok(htmlZh.includes('>同步推送通知模块</div>'))
    assert.equal(htmlZh.includes('data-action="quote" data-quote-btn="1" data-id="chat:sub-2"'), false)

    // Subtask quote button states (idle, quoting, inserted, copied) in both languages.
    for (const locale of ['en', 'zh'] as const) {
      for (const state of ['idle', 'quoting', 'inserted', 'copied'] as const) {
        const btnHtml = renderSubtaskQuoteButton('chat:sub-1', { state, locale })
        assert.equal(RAW_KEY_PATTERN.test(btnHtml), false)
        assert.ok(btnHtml.includes('data-action="quote"'))
        assert.ok(btnHtml.includes('data-quote-btn="1"'))
      }
    }

    // Flat mode parent attribution eyebrow in zh and en.
    const flatZh = renderFlatSubtaskEyebrow(
      { isSubtask: true, isOrphanSubtask: false, parentShortTitle: '全站升级', parentFullTitle: '全站升级' },
      'zh'
    )
    const flatEn = renderFlatSubtaskEyebrow(
      { isSubtask: true, isOrphanSubtask: false, parentShortTitle: 'Site Upgrade', parentFullTitle: 'Site Upgrade' },
      'en'
    )
    const orphanZh = renderFlatSubtaskEyebrow(
      { isSubtask: true, isOrphanSubtask: true, parentShortTitle: null, parentFullTitle: null },
      'zh'
    )
    const orphanEn = renderFlatSubtaskEyebrow(
      { isSubtask: true, isOrphanSubtask: true, parentShortTitle: null, parentFullTitle: null },
      'en'
    )
    assert.ok(flatZh.includes('↳ 子任务 · 全站升级'))
    assert.ok(flatEn.includes('↳ Subtask · Site Upgrade'))
    assert.ok(orphanZh.includes('↳ 子任务'))
    assert.ok(orphanEn.includes('↳ Subtask'))
    assert.equal(
      renderFlatSubtaskEyebrow(
        { isSubtask: false, isOrphanSubtask: false, parentShortTitle: null, parentFullTitle: null },
        'zh'
      ),
      ''
    )
  })
})

describe('ui/runningGrouping — cardOpenInteraction 防冒泡白名单与 panel.ts 源码门禁', () => {
  test('点击子任务展开按钮、树形抽屉、子行主区及子行 [❝] 按钮均被白名单拦截，绝不触发父卡 card.open', () => {
    const parentCard = new MockEl({
      tag: 'article',
      classes: ['card', 'is-clickable'],
      attrs: { role: 'button', tabindex: '0' },
      dataset: { cardId: 'chat:parent-1', cardOpen: 'chat:parent-1' }
    })

    const toggleChip = new MockEl({
      tag: 'button',
      classes: ['btn', 'btn-xs', 'btn-nav-chip'],
      dataset: { action: 'toggle-working-children', id: 'chat:parent-1' },
      parent: parentCard
    })
    const toggleChipSpan = new MockEl({ tag: 'span', parent: toggleChip })
    const toggleChipSvg = new MockEl({ tag: 'svg', classes: ['chevron-icon'], parent: toggleChip })

    const drawer = new MockEl({
      tag: 'div',
      classes: ['subtask-drawer'],
      dataset: { subtaskDrawer: 'chat:parent-1' },
      parent: parentCard
    })
    const treeRow = new MockEl({
      tag: 'div',
      classes: ['subtask-tree-row'],
      dataset: { subtaskRow: '1' },
      parent: drawer
    })
    const treeMain = new MockEl({
      tag: 'div',
      classes: ['subtask-tree-main'],
      attrs: { role: 'button', tabindex: '0' },
      dataset: { action: 'open', id: 'chat:sub-1', subtaskOpen: 'chat:sub-1' },
      parent: treeRow
    })
    const treeName = new MockEl({ tag: 'span', classes: ['subtask-name'], parent: treeMain })
    const quoteBtn = new MockEl({
      tag: 'button',
      classes: ['subtask-quote-btn'],
      dataset: { action: 'quote', quoteBtn: '1', id: 'chat:sub-1' },
      parent: treeRow
    })
    const quoteSvg = new MockEl({ tag: 'svg', parent: quoteBtn })

    for (const [label, el] of [
      ['子任务展开按钮', toggleChip],
      ['子任务展开按钮文本', toggleChipSpan],
      ['子任务展开按钮箭头', toggleChipSvg],
      ['树形抽屉空白区', drawer],
      ['子行容器', treeRow],
      ['子行主点击区', treeMain],
      ['子行工作区名称', treeName],
      ['子行 [❝] 引用按钮', quoteBtn],
      ['子行 [❝] 按钮 SVG', quoteSvg]
    ] as Array<[string, MockEl]>) {
      assert.equal(isCardOpenInteractiveTarget(el), true, `${label} 必须命中 cardOpenInteraction 白名单`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 40, clientY: 40, target: el })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 40, clientY: 40, target: el, selection: '' }),
        false,
        `点击 ${label} 不得触发父卡 card.open`
      )
    }

    // Clicking parent card's own title still opens parent card normally.
    const parentTitle = new MockEl({ tag: 'div', classes: ['card-title'], parent: parentCard })
    assert.equal(isCardOpenInteractiveTarget(parentTitle), false)
  })

  test('panel.ts 与 i18n 不变量：切换归组/平铺零 Toast、支持轻记忆、中英文词条 100% 完整', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1. Running view toggle persists preference silently with zero `pushToast`.
    const toggleStart = panelSrc.indexOf("if (action === 'set-running-view')")
    assert.ok(toggleStart >= 0, 'panel.ts must handle set-running-view action')
    const toggleEnd = panelSrc.indexOf('return false', toggleStart)
    assert.ok(toggleEnd > toggleStart, 'set-running-view must live inside handleReviewSubbarAction')
    const toggleBlock = panelSrc.slice(toggleStart, toggleEnd)
    assert.ok(toggleBlock.includes('RUNNING_VIEW_MODE_PREF_KEY'))
    assert.equal(toggleBlock.includes('pushToast('), false, '切换归组/平铺严禁弹底部 Toast')
    assert.ok(panelSrc.includes(`orca.storage.get(RUNNING_VIEW_MODE_PREF_KEY)`))
    assert.equal(RUNNING_VIEW_MODE_PREF_KEY, 'running-view-mode-v1')

    // 2. Tab odometer consumes authoritative `snapshot.counts` via `resolvePanelTabCounts` (never overrides `counts.working`).
    assert.equal(
      panelSrc.includes('counts.working = getRunningHierarchy().mainCount'),
      false,
      'panel.ts MUST NOT privately override counts.working'
    )
    assert.ok(panelSrc.includes('resolvePanelTabCounts('))

    // 2a. runningGrouping.ts is a pure ExecutionTree view adapter: zero secondary tree building or deriveFallbackDrawerNodes.
    const groupingSrc = readFileSync(path.join(uiDir, 'runningGrouping.ts'), 'utf8')
    assert.equal(groupingSrc.includes('deriveFallbackDrawerNodes'), false, 'deriveFallbackDrawerNodes must be deleted')
    assert.equal(groupingSrc.includes('directParentById'), false, 'must not rebuild parent map from cards')
    assert.equal(groupingSrc.includes('resolveRootId'), false, 'must not run secondary ancestor cycle walker')

    // 2b. `.card` must declare `flex-shrink: 0;` so flat `.is-subtask.is-running-beam` cards (`overflow: hidden`) never collapse inside `.scroll-pane`.
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const cardRule = cssSrc.match(/^\.card\s*\{[\s\S]*?\}/m)?.[0] ?? ''
    assert.ok(cardRule.includes('flex-shrink: 0;'), '.card must declare flex-shrink: 0 to prevent flexbox compression on overflow:hidden subtask cards')

    // 3. New i18n keys exist in both en and zh dictionaries with non-empty strings.
    const requiredKeys = [
      'panel.review.subbar.workingSplit',
      'panel.review.subbar.workingMainOnly',
      'panel.review.workingView.aria',
      'panel.review.workingView.grouped',
      'panel.review.workingView.flat',
      'card.subtaskParentEyebrow',
      'card.subtaskOrphanEyebrow',
      'card.subtaskOpenTitle',
      'card.subtaskDrawerAria',
      'card.subtaskChildrenCount',
      'card.subtaskChildrenExpandAria',
      'card.subtaskChildrenCollapseAria',
      'card.subtaskChildrenActiveHint',
      'card.subtaskDetailExpandAria',
      'card.subtaskDetailCollapseAria',
      'panel.review.newAboveBanner'
    ] as const
    for (const k of requiredKeys) {
      assert.ok(en[k] && en[k].trim().length > 0, `missing en key: ${k}`)
      assert.ok(zh[k] && zh[k].trim().length > 0, `missing zh key: ${k}`)
    }
  })

  test('归组子任务行任务步骤改为整条可点折叠栏（对齐一级 Bot），移除标题行狭窄重复的 x/y ^ 小按钮，绝不误触发跳会话', () => {
    const sub = makeWorkingCard({
      id: 'chat:sub-detail',
      workspace: 'feat-perf-virtual-scroll-v089',
      title: '性能优化子任务',
      promptPreview: 'Board Pro 全插件性能深度剖析与「已完成」大列表虚拟滚动改造 — Phase 1',
      taskSteps: [
        { title: '剖析前后端性能并固化基线数据', status: 'done' },
        { title: '实现变高虚拟滚动独立模块', status: 'done' },
        { title: '优化 cardExpand 缓存与防回流', status: 'in_progress' },
        { title: '接入主面板与样式隔离', status: 'pending' },
        { title: '补齐单测与运行压测对比', status: 'pending' },
        { title: '通过五项门禁并提交隔离分支', status: 'pending' }
      ]
    })

    const collapsed = new Set<string>()
    // 默认展开态：标题行不再出现重复狭窄的 subtask-steps-hit，改为下方整条 .task-steps-toggle.subtask-steps-toggle + 6 条步骤清单
    assert.equal(isWorkingSubtaskDetailExpanded(sub.id, collapsed), true)
    const defaultExpandedHtml = renderSubtaskTreeDrawer('chat:p1', [sub], {
      currentId: null,
      compact: false,
      locale: 'zh',
      collapsedDetailIds: collapsed,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(RAW_KEY_PATTERN.test(defaultExpandedHtml), false)
    assert.equal(defaultExpandedHtml.includes('subtask-steps-hit'), false, '标题行不得再渲染狭窄重复的 x/y ^ 小按钮')
    assert.ok(defaultExpandedHtml.includes('class="task-steps-toggle subtask-steps-toggle"'))
    assert.ok(defaultExpandedHtml.includes('data-action="toggle-subtask-detail"'))
    assert.ok(defaultExpandedHtml.includes('aria-expanded="true"'))
    assert.equal((defaultExpandedHtml.match(/2\/6/g) ?? []).length, 2, '仅在整条折叠栏文案和 tooltip 出现，零重复显示两处 2/6 胶囊')
    assert.ok(defaultExpandedHtml.includes('<span class="task-steps-num">2/6</span>'))
    assert.ok(defaultExpandedHtml.includes('<span class="task-steps-current">优化 cardExpand 缓存与防回流</span>'))
    assert.ok(defaultExpandedHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'))
    assert.ok(defaultExpandedHtml.includes('剖析前后端性能并固化基线数据'))
    assert.ok(defaultExpandedHtml.includes('通过五项门禁并提交隔离分支'))
    assert.ok(defaultExpandedHtml.includes('Board Pro 全插件性能深度剖析与「已完成」大列表虚拟滚动改造'))

    // 手动点击整条折叠栏收起：保留整条折叠头（aria-expanded="false"），隐藏下方步骤列表 <ul>
    assert.equal(toggleWorkingSubtaskDetailExpanded(sub.id, collapsed), false)
    assert.equal(collapsed.has(sub.id), true)
    const collapsedHtml = renderSubtaskTreeDrawer('chat:p1', [sub], {
      currentId: null,
      compact: false,
      locale: 'zh',
      collapsedDetailIds: collapsed,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(collapsedHtml.includes('class="task-steps-toggle subtask-steps-toggle"'))
    assert.ok(collapsedHtml.includes('data-action="toggle-subtask-detail"'))
    assert.ok(collapsedHtml.includes('aria-expanded="false"'))
    assert.ok(collapsedHtml.includes('<span class="task-steps-num">2/6</span>'))
    assert.equal(collapsedHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'), false, '收起后必须隐藏步骤列表正文')

    // 再次点击整条折叠栏恢复展开：重新渲染步骤列表 <ul>
    assert.equal(toggleWorkingSubtaskDetailExpanded(sub.id, collapsed), true)
    assert.equal(collapsed.has(sub.id), false)
    const reopenedHtml = renderSubtaskTreeDrawer('chat:p1', [sub], {
      currentId: null,
      compact: false,
      locale: 'zh',
      collapsedDetailIds: collapsed,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(reopenedHtml.includes('aria-expanded="true"'))
    assert.ok(reopenedHtml.includes('<ul class="task-steps-list subtask-detail-steps-list"'))

    // 无步骤清单但有任务摘要的叶子节点：绝不渲染误导性的「详情 ^ / v」伪收起按钮，直接干净内联展示摘要
    const detailOnlySub = makeWorkingCard({
      id: 'chat:sub-detail-only',
      parentSessionId: 'chat:p1',
      workspace: 'main',
      title: 'BetaBot',
      promptPreview: '核查测试环境部署配置并确认健康检查指标'
    })
    const detailOnlyHtml = renderSubtaskTreeDrawer('chat:p1', [detailOnlySub], {
      currentId: null,
      compact: false,
      locale: 'zh',
      collapsedDetailIds: collapsed,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(RAW_KEY_PATTERN.test(detailOnlyHtml), false)
    assert.equal(detailOnlyHtml.includes('subtask-steps-hit'), false, '无步骤叶子节点严禁渲染伪详情收起按钮')
    assert.equal(detailOnlyHtml.includes('toggle-subtask-detail'), false, '无步骤叶子节点严禁挂载 toggle-subtask-detail')
    assert.equal(detailOnlyHtml.includes('>详情</span>'), false, '严禁保留误导性详情收起文案')
    assert.ok(detailOnlyHtml.includes('class="subtask-detail-panel"'))
    assert.ok(detailOnlyHtml.includes('核查测试环境部署配置并确认健康检查指标'))

    // panel.ts 必须处理 toggle-working-children 与 toggle-subtask-detail 并阻止冒泡
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const idx = panelSrc.indexOf("action === 'toggle-subtask-detail'")
    assert.ok(idx >= 0)
    assert.ok(panelSrc.slice(idx, idx + 180).includes('ev.stopPropagation()'))
    const idxTree = panelSrc.indexOf("action === 'toggle-working-children'")
    assert.ok(idxTree >= 0)
    assert.ok(panelSrc.slice(idxTree, idxTree + 180).includes('ev.stopPropagation()'))
  })

  test('热区扩展分区与边界不变量：3 处红框宽热区零重叠、仅缩内部胶囊，无步骤子任务不渲染空展开热区', () => {
    const withSteps = makeWorkingCard({
      id: 'chat:sub-with-steps',
      workspace: 'copy-cpj',
      title: '任务目标：全量文案升级并上线',
      workingSinceAt: 1_700_000_000_000,
      taskSteps: [
        { title: '步骤 1', status: 'done' },
        { title: '步骤 2', status: 'in_progress' }
      ]
    })
    const noSteps = makeWorkingCard({
      id: 'chat:sub-no-steps',
      workspace: 'plain-worker',
      title: '无步骤普通子任务',
      promptPreview: '',
      workingSinceAt: 1_700_000_000_000
    })

    for (const locale of ['zh', 'en'] as const) {
      const html = renderSubtaskTreeDrawer('chat:p-hit', [withSteps, noSteps], {
        currentId: null,
        compact: false,
        now: 1_700_000_180_000,
        locale,
        collapsedDetailIds: new Set<string>(),
        isBusy: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: () => false
      })
      assert.equal(RAW_KEY_PATTERN.test(html), false, `subtask drawer leaked raw i18n key in ${locale}`)

      const rows = html.split('<div class="subtask-tree-row')
      assert.equal(rows.length, 3)
      const rowWithSteps = rows[1]
      const rowNoSteps = rows[2]

      // 有步骤子行：标题行清爽无重复小 x/y ^ 按钮，下方渲染整条可点 .subtask-steps-toggle 与展开步骤清单
      assert.equal(rowWithSteps.includes('subtask-steps-hit'), false, '标题行不得再渲染狭窄重复的 x/y ^ 小按钮')
      assert.ok(rowWithSteps.includes('class="subtask-open-head"'))
      assert.ok(rowWithSteps.includes('class="task-steps-toggle subtask-steps-toggle"'))
      assert.ok(rowWithSteps.includes('data-action="toggle-subtask-detail"'))
      assert.ok(rowWithSteps.includes('class="subtask-detail-panel"'))
      assert.ok(rowWithSteps.includes('<ul class="task-steps-list subtask-detail-steps-list"'))
      assert.ok(rowWithSteps.includes('class="subtask-quote-btn"'))
      assert.ok(rowWithSteps.includes('class="subtask-quote-box"'))

      // 无步骤且无详情正文子行：绝不渲染空展开热区，整块 .subtask-block 正常跳转
      assert.equal(rowNoSteps.includes('subtask-steps-toggle'), false)
      assert.equal(rowNoSteps.includes('subtask-steps-hit'), false)
      assert.equal(rowNoSteps.includes('toggle-subtask-detail'), false)
      assert.ok(rowNoSteps.includes('class="subtask-block is-clickable" role="button" tabindex="0" data-subtask-open="chat:sub-no-steps"'))
      assert.ok(rowNoSteps.includes('class="subtask-quote-box"'))
    }

    // 校验 app.css 与 panel.ts 的整块子任务热区、整条步骤折叠栏与零重叠不变量
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1：主卡内去套娃无框摘要 + 无边框轻量纯文字子任务切换控件
    assert.ok(panelSrc.includes('class="card-task-summary"'))
    assert.ok(panelSrc.includes('class="subtask-toggle-bar"'))
    assert.ok(cssSrc.includes('.btn-nav-chip-hit:hover:not(:disabled) .btn-nav-chip'))
    assert.ok(cssSrc.includes('.btn-nav-chip-hit:active:not(:disabled) .btn-nav-chip'))

    // 2：整块 .subtask-block[data-subtask-open] 承载整块 pointer 与克制 hover，悬停子树/步骤折叠栏时精确抑制整块 hover
    assert.ok(cssSrc.includes('.subtask-block[data-subtask-open] {\n  cursor: pointer;\n}'))
    assert.ok(cssSrc.includes('.subtask-tree-row:not(.is-current):not(.is-failed) .subtask-block[data-subtask-open]:hover:not(:has(.subtask-children-hit:hover, .subtask-steps-toggle:hover, .task-steps-toggle:hover'))
    assert.ok(cssSrc.includes('.subtask-children-hit {'))
    assert.ok(cssSrc.includes('.subtask-steps-toggle {'))
    assert.ok(cssSrc.includes('.subtask-block[data-subtask-open] .subtask-detail-panel,'))

    // 3：右侧紧凑幽灵引用图标（默认淡隐、hover/激活浮现、顶部锚定不漂移、无常驻边框）
    const quoteRule = cssSrc.match(/\.subtask-quote-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(quoteRule.includes('align-self: stretch;'))
    assert.ok(quoteRule.includes('align-items: flex-start;'))
    assert.ok(quoteRule.includes('opacity: 0.28;'))
    assert.ok(cssSrc.includes('.subtask-tree-row:hover .subtask-quote-btn,'))
    assert.ok(cssSrc.includes('.subtask-quote-btn:hover:not(:disabled) .subtask-quote-box'))
    assert.ok(cssSrc.includes('.subtask-quote-btn:active:not(:disabled) .subtask-quote-box'))
    assert.ok(cssSrc.includes('.subtask-quote-btn::after {\n  content: \'\';\n  position: absolute;\n  inset: -1px 0;\n}'))
  })

  test('命令行子任务在归组子行标题前渲染防截断 >_ 命令行 / >_ CLI 徽标，普通原生聊天子任务保持干净无噪', () => {
    const cliChild = makeWorkingCard({
      id: 'term:sub-cli',
      kind: 'terminal',
      agent: 'codex',
      workspace: 'very-long-cli-workflow-workspace-name-that-gets-truncated',
      paneKey: '057085df-1fc4-4aea-bf78-a218feb4e1ad:500ed6d2-4650-4af0-8045-a7bbca28ce6f',
      title: 'Codex CLI 子任务',
      workingSinceAt: 1_700_000_000_000,
      taskSteps: [
        { title: '跑验证脚本', status: 'done' },
        { title: '提交改动', status: 'in_progress' }
      ]
    })
    const cliByPaneChild = makeWorkingCard({
      id: 'chat:sub-cli-pane',
      kind: 'chat',
      agent: 'claude',
      workspace: 'pty-fallback-worker',
      paneKey: 'terminal:abc-123',
      title: 'PTY 终端子工作流',
      workingSinceAt: 1_700_000_000_000
    })
    const normalChatChild = makeWorkingCard({
      id: 'chat:sub-normal',
      kind: 'chat',
      agent: 'antigravity',
      workspace: 'mobile-ux-baseline',
      paneKey: 'structured-agent-session-20644417-e4db-4856-a584-a849b22f6c00:48b37a1e-2df9-4ea6-a9fb-a910fa6bec10',
      title: '普通原生图文子任务',
      workingSinceAt: 1_700_000_000_000
    })

    for (const [locale, expectedText, expectedTip] of [
      ['zh', '命令行', '命令行终端会话'],
      ['en', 'CLI', 'Command-line terminal session']
    ] as const) {
      const html = renderSubtaskTreeDrawer('chat:p-cli', [cliChild, cliByPaneChild, normalChatChild], {
        currentId: null,
        compact: false,
        now: 1_700_000_180_000,
        locale,
        collapsedDetailIds: new Set<string>(),
        isBusy: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: () => false
      })

      assert.equal(RAW_KEY_PATTERN.test(html), false, `CLI subtask drawer leaked raw i18n key in ${locale}`)
      const rows = html.split('<div class="subtask-tree-row')
      assert.equal(rows.length, 4)

      const rowCli = rows[1]
      const rowCliByPane = rows[2]
      const rowNormal = rows[3]

      // 命令行子任务：状态圆点之后、标题文本之前渲染防截断徽标，确保长标题省略号不会挤掉徽标
      assert.ok(rowCli.includes('class="cli-badge is-subtask"'))
      assert.ok(rowCli.includes('data-cli-badge="1"'))
      assert.ok(rowCli.includes(`title="${expectedTip}"`))
      assert.ok(rowCli.includes(`>&gt;_</span><span class="cli-badge-text">${expectedText}</span>`))
      assert.ok(rowCli.indexOf('subtask-dot') < rowCli.indexOf('class="cli-badge'))
      assert.ok(rowCli.indexOf('class="cli-badge') < rowCli.indexOf('class="subtask-name"'))
      // 有步骤的命令行子任务同样复用整条可点步骤折叠栏（标题行零狭窄小 x/y ^ 按钮）与右侧全高引用盒
      assert.equal(rowCli.includes('subtask-steps-hit'), false)
      assert.ok(rowCli.includes('class="task-steps-toggle subtask-steps-toggle"'))
      assert.ok(rowCli.includes('class="subtask-quote-btn"'))

      assert.ok(rowCliByPane.includes('class="cli-badge is-subtask"'))
      assert.ok(rowCliByPane.includes(`>${expectedText}</span>`))

      // 普通原生聊天子任务：零额外徽标，保持干净无噪
      assert.equal(rowNormal.includes('cli-badge'), false)
      assert.equal(rowNormal.includes('data-cli-badge'), false)
    }

    // 样式与原地 DOM patch 守护：.cli-badge 必须 flex-shrink: 0 且在 cardDomPatch 槽位表中注册防闪白
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const patchSrc = readFileSync(path.join(uiDir, 'cardDomPatch.ts'), 'utf8')
    const cliRule = cssSrc.match(/\.cli-badge\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(cliRule.includes('flex-shrink: 0;'))
    assert.ok(cliRule.includes('height: 16px;'))
    assert.ok(cliRule.includes('white-space: nowrap;'))
    assert.ok(patchSrc.includes("'cli-badge'"))
  })

  test('Plan A 统一顶行耗时胶囊：归组/平铺有子任务主卡均渲染统一分色 .badge-running 胶囊，绝无裸灰字耗时与重复等子任务胶囊', () => {
    const now = 1_700_000_000_000
    const since17m = now - 17 * 60_000 // warn tier (12-25m)
    const since12m = now - 12 * 60_000 // warn tier
    const since3m = now - 3 * 60_000 // normal tier (<5m)

    // 1. 归组模式有子任务主卡（waiting_children）：统一分色耗时胶囊，不渲染重复的 badge-warning「等 N 子任务」
    const waitingParent = makeWorkingCard({
      id: 'chat:p-wait',
      rawState: 'done',
      workingPhase: 'waiting_children',
      waitingForChildren: true,
      activeChildCount: 1,
      workingSinceAt: since17m
    })
    // 2. 无子任务主卡（直接运行中）
    const runningParent = makeWorkingCard({
      id: 'chat:p-run',
      rawState: 'working',
      workingPhase: 'executing',
      waitingForChildren: false,
      activeChildCount: 0,
      workingSinceAt: since12m
    })

    for (const [locale, waitTitlePrefix, runningTitle, dur17m, expectedWaitTip] of [
      ['zh', '等 1 子任务', '正在运行', '17分钟', '等 1 子任务 · 已持续 17分钟'],
      ['en', 'Wait 1', 'Running', '17m', 'Wait 1 · Elapsed 17m']
    ] as const) {
      const groupedWaiting = resolveWorkingCardTopState(waitingParent, {
        sinceMs: since17m,
        isSubtask: false,
        isStandaloneSubtask: false,
        workingChildCount: 1,
        now,
        locale
      })
      const groupedRunning = resolveWorkingCardTopState(runningParent, {
        sinceMs: since12m,
        isSubtask: false,
        isStandaloneSubtask: false,
        workingChildCount: 0,
        now,
        locale
      })

      assert.equal(groupedWaiting.isWaitingOnly, true)
      assert.equal(groupedWaiting.hasRunningBeam, false, 'host parent with running child must stay calm without outer shimmer')
      assert.equal(groupedWaiting.durationTier, 'warn', 'host parent still preserves heat-tier duration pill coloring')
      assert.equal(groupedWaiting.waitingChildrenCount, 1)
      assert.equal(RAW_KEY_PATTERN.test(groupedWaiting.statusTagHtml), false)
      assert.ok(groupedWaiting.statusTagHtml.includes('class="badge badge-running"'))
      assert.ok(groupedWaiting.statusTagHtml.includes('data-waiting-children="1"'))
      assert.ok(groupedWaiting.statusTagHtml.includes(`title="${waitTitlePrefix}"`))
      assert.ok(groupedWaiting.statusTagHtml.includes(`<i class="dot"></i><span class="live-duration" data-live-since="${since17m}"></span>`))
      assert.equal(groupedWaiting.statusTagHtml.includes('badge-warning'), false, 'must not render duplicate waitingChildren warning pill')
      assert.equal(groupedWaiting.statusTagHtml.includes('card-time'), false, 'must not demote duration to bare gray text')

      // 独立无子任务的顶层主卡同样不渲染流光，仅保留热阶色点与纯字等宽耗时
      assert.equal(groupedRunning.hasRunningBeam, false, 'standalone top-level main card must not render shimmer')
      assert.equal(groupedRunning.durationTier, 'warn')
      assert.ok(groupedRunning.statusTagHtml.includes('class="badge badge-running"'))
      assert.ok(groupedRunning.statusTagHtml.includes(`title="${runningTitle}"`))
      assert.equal(groupedRunning.statusTagHtml.includes('data-waiting-children'), false)

      // 平铺模式主卡（activeChildCount = 1，子任务在下方作为独立卡运行）：关闭宿主父卡流光，仍保持统一耗时胶囊
      const flatWaiting = resolveWorkingCardTopState(waitingParent, {
        sinceMs: since17m,
        isSubtask: false,
        isStandaloneSubtask: false,
        workingChildCount: 0,
        now,
        locale
      })
      assert.equal(flatWaiting.hasRunningBeam, false, 'flat host parent with active child must not double-shimmer')
      assert.equal(flatWaiting.durationTier, 'warn')
      assert.ok(flatWaiting.statusTagHtml.includes('class="badge badge-running"'))
      assert.ok(flatWaiting.statusTagHtml.includes('data-waiting-children="1"'))
      assert.equal(flatWaiting.statusTagHtml.includes('badge-warning'), false)
      assert.equal(flatWaiting.statusTagHtml.includes('card-time'), false)

      // Tooltip 拼装（中英文均无裸 key）
      const fullWaitTip = formatWaitingChildrenDurationTitle(1, dur17m, locale)
      assert.equal(fullWaitTip, expectedWaitTip)
      assert.equal(RAW_KEY_PATTERN.test(fullWaitTip), false)
      assert.equal(formatWaitingChildrenDurationTitle(1, '', locale), waitTitlePrefix)
    }

    // 3. 平铺子任务（isSubtask）：运行中保流光且无冗余 [子任务] 胶囊；等待孙任务不启流光但仍保持统一耗时胶囊
    const runningSub = resolveWorkingCardTopState(
      makeWorkingCard({ id: 'chat:sub-r', rawState: 'working', workingSinceAt: since3m }),
      { sinceMs: since3m, isSubtask: true, isStandaloneSubtask: false, workingChildCount: 0, now, locale: 'zh' }
    )
    assert.equal(runningSub.hasRunningBeam, true)
    assert.equal(runningSub.durationTier, 'normal')
    assert.equal(runningSub.statusTagHtml.includes('badge-neutral'), false)
    assert.ok(runningSub.statusTagHtml.includes('class="badge badge-running"'))

    const waitingSub = resolveWorkingCardTopState(
      makeWorkingCard({ id: 'chat:sub-w', rawState: 'done', waitingForChildren: true, workingPhase: 'waiting_children', activeChildCount: 2, workingSinceAt: since17m }),
      { sinceMs: since17m, isSubtask: true, isStandaloneSubtask: false, workingChildCount: 0, now, locale: 'zh' }
    )
    assert.equal(waitingSub.hasRunningBeam, false, 'waiting nested subtask must not trigger subtask sheen sweep')
    assert.equal(waitingSub.durationTier, null)
    assert.ok(waitingSub.statusTagHtml.includes('class="badge badge-running"'))
    assert.ok(waitingSub.statusTagHtml.includes('data-waiting-children="2"'))
    assert.equal(waitingSub.statusTagHtml.includes('badge-warning'), false)

    // 4. 独立孤立子任务保留 [子任务] + 统一耗时胶囊；交上游审保留 [交上游审] 且无裸灰字耗时
    const orphanSub = resolveWorkingCardTopState(
      makeWorkingCard({ id: 'chat:orphan-r', rawState: 'working', workingSinceAt: since3m }),
      { sinceMs: since3m, isSubtask: false, isStandaloneSubtask: true, workingChildCount: 0, now, locale: 'zh' }
    )
    assert.ok(orphanSub.statusTagHtml.includes('<span class="badge badge-neutral">子任务</span>'))
    assert.ok(orphanSub.statusTagHtml.includes('class="badge badge-running"'))

    const upstreamReview = resolveWorkingCardTopState(
      makeWorkingCard({ id: 'chat:up-rev', rawState: 'done', delegatedReviewerName: '总控助手', workingSinceAt: since17m }),
      { sinceMs: since17m, isSubtask: false, isStandaloneSubtask: false, workingChildCount: 0, now, locale: 'zh' }
    )
    assert.equal(upstreamReview.isUpstreamReview, true)
    assert.equal(upstreamReview.hasRunningBeam, false)
    assert.equal(upstreamReview.statusTagHtml, '<span class="badge badge-neutral">交上游审</span>')
  })
})

describe('ui/runningGrouping — 跨 Bot Handoff 两层嵌套归组、抽屉二级缩进、孤立保底与孙子搜索展开', () => {
  test('Bot A -> Bot B -> Workers 两层嵌套稳定 DFS 归组、抽屉二级缩进树线、平铺眉标与搜索命中孙子自动展开', () => {
    const now = 1_797_281_900_000
    const botA = makeWorkingCard({
      id: 'chat:bot-a',
      isBotChat: true,
      botName: 'GrowthBot',
      workspace: 'GrowthBot',
      repo: 'Bots',
      title: '如何用模板做出获奖级 UI 效果',
      workingSinceAt: now - 2_000_000
    })
    const botB = makeWorkingCard({
      id: 'chat:bot-b',
      isBotChat: true,
      botName: 'ShipBot',
      workspace: 'ShipBot',
      repo: 'Bots',
      rawState: 'done',
      waitingForChildren: true,
      workingPhase: 'waiting_children',
      activeChildCount: 2,
      parentSessionId: 'chat:bot-a',
      parentSessionTitle: '如何用模板做出获奖级 UI 效果',
      title: 'GrowthBot: 批量迁移 6 个核心老站至无头内核',
      workingSinceAt: now - 900_000
    })
    const worker1 = makeWorkingCard({
      id: 'chat:worker-1',
      parentSessionId: 'chat:bot-b',
      parentSessionTitle: 'GrowthBot: 批量迁移 6 个核心老站至无头内核',
      workspace: 'site-alpha',
      repo: 'site-alpha',
      title: 'site-alpha 迁移无头内核',
      workingSinceAt: now - 400_000
    })
    const worker2 = makeWorkingCard({
      id: 'chat:worker-2',
      parentSessionId: 'chat:bot-b',
      parentSessionTitle: 'GrowthBot: 批量迁移 6 个核心老站至无头内核',
      workspace: 'site-beta',
      repo: 'site-beta',
      title: 'site-beta 迁移无头内核',
      workingSinceAt: now - 350_000
    })
    const directSubOfA = makeWorkingCard({
      id: 'chat:direct-a',
      parentSessionId: 'chat:bot-a',
      workspace: 'visual-auditor',
      repo: 'visual-auditor',
      title: '四站视觉巡检',
      workingSinceAt: now - 100_000
    })
    const independentBot = makeWorkingCard({
      id: 'chat:independent',
      isBotChat: true,
      botName: 'ShipBot',
      workspace: 'ShipBot',
      repo: 'Bots',
      title: '移动端原生体验优化',
      workingSinceAt: now - 300_000
    })

    const { tree: handoffTree } = makeTestExecutionTree([
      {
        card: botA,
        children: [
          { card: botB, children: [{ card: worker1 }, { card: worker2 }] },
          { card: directSubOfA }
        ]
      },
      { card: independentBot }
    ])
    // Deliberately pass out-of-order `allCards` (grandchild workers before Bot B) to prove UI follows ExecutionTree order!
    const summary = buildRunningHierarchy(
      handoffTree,
      [botA, worker1, botB, directSubOfA, worker2, independentBot],
      { locale: 'zh' }
    )

    // 1. Top-level main count = 2 (Bot A + independentBot); Bot B + 2 workers + directSubOfA = 4 subtasks.
    assert.equal(summary.mainCount, 2)
    assert.equal(summary.subtaskCount, 4)
    assert.equal(summary.totalCount, 6)
    assert.deepEqual(
      summary.groups.map((g) => g.card.id),
      ['chat:bot-a', 'chat:independent']
    )

    const groupA = summary.groups[0]
    assert.deepEqual(
      groupA.children.map((c) => c.id),
      ['chat:bot-b', 'chat:worker-1', 'chat:worker-2', 'chat:direct-a']
    )
    assert.deepEqual(
      groupA.childNodes?.map((n) => ({ id: n.card.id, depth: n.depth, hasNested: n.hasNestedChildren })),
      [
        { id: 'chat:bot-b', depth: 1, hasNested: true },
        { id: 'chat:worker-1', depth: 2, hasNested: false },
        { id: 'chat:worker-2', depth: 2, hasNested: false },
        { id: 'chat:direct-a', depth: 1, hasNested: false }
      ]
    )

    // 2. Drawer HTML: Bot B at depth 1 with redundant parent Bot prefix stripped; workers at depth 2 with outer trunk because directSubOfA follows!
    const drawerHtml = renderSubtaskTreeDrawer(botA.id, groupA.children, {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      childNodes: groupA.childNodes,
      parentBotName: botA.botName,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(RAW_KEY_PATTERN.test(drawerHtml), false)
    assert.ok(drawerHtml.includes('class="subtask-tree-row is-depth-1 is-bot-subtask is-waiting" data-subtask-row="1" data-subtask-depth="1"'))
    assert.ok(drawerHtml.includes('<span class="subtask-role-badge is-bot">Bot</span>'))
    assert.ok(drawerHtml.includes('<span class="subtask-state-tag is-waiting">等下级</span>'))
    assert.ok(drawerHtml.includes('<span class="subtask-name">ShipBot</span>'))
    assert.ok(drawerHtml.includes('<div class="subtask-sub">批量迁移 6 个核心老站至无头内核</div>'))
    assert.ok(drawerHtml.includes('class="subtask-tree-row is-depth-2 is-nested has-outer-trunk is-running" data-subtask-row="1" data-subtask-depth="2"'))
    assert.ok(drawerHtml.includes('class="subtask-tree-row is-depth-2 is-nested has-outer-trunk is-last is-running" data-subtask-row="1" data-subtask-depth="2"'))
    assert.ok(drawerHtml.includes('<span class="subtask-outer-trunk" aria-hidden="true"></span>'))
    assert.ok(drawerHtml.includes('data-subtask-open="chat:bot-b"'))
    assert.ok(drawerHtml.includes('data-subtask-open="chat:worker-1"'))
    assert.ok(drawerHtml.includes('data-subtask-open="chat:worker-2"'))
    assert.ok(drawerHtml.includes('data-action="quote" data-quote-btn="1" data-id="chat:bot-b"'))

    // Compact mode keeps Bot name + concise title inline for cross-Bot rows so they stay scannable.
    const compactDrawerHtml = renderSubtaskTreeDrawer(botA.id, [botB, worker1], {
      currentId: null,
      compact: true,
      now,
      locale: 'zh',
      childNodes: groupA.childNodes?.slice(0, 2),
      parentBotName: botA.botName,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(compactDrawerHtml.includes('ShipBot · 批量迁移 6 个核心老站至无头内核'))
    assert.equal(compactDrawerHtml.includes('subtask-outer-trunk'), false, 'no outer trunk when no depth-1 sibling follows')
    assert.ok(compactDrawerHtml.includes('data-subtask-depth="2"'), 'renders depth=2 strictly from adapted childNodes')

    // Without pre-adapted childNodes, renderSubtaskTreeDrawer NEVER runs secondary tree building on parentSessionId.
    const flatFallbackDrawerHtml = renderSubtaskTreeDrawer(botA.id, [botB, worker1], {
      currentId: null,
      compact: true,
      now,
      locale: 'zh',
      parentBotName: botA.botName,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(flatFallbackDrawerHtml.includes('data-subtask-depth="2"'), false, 'must NOT re-derive nested depth when childNodes is omitted')

    // 3. Flat mode preserves exact direct parent eyebrows (Bot B -> Bot A, workers -> Bot B).
    const flatBotB = summary.flatItems.find((i) => i.card.id === 'chat:bot-b')
    const flatW1 = summary.flatItems.find((i) => i.card.id === 'chat:worker-1')
    assert.equal(flatBotB?.isSubtask, true)
    assert.equal(flatBotB?.parentShortTitle, '如何用模板做出获奖级 UI 效果')
    assert.equal(flatW1?.isSubtask, true)
    assert.ok(flatW1?.parentShortTitle?.includes('批量迁移'))

    // 4. Search matching ONLY grandson worker2 preserves Bot A root and auto-expands!
    const grandsonSearch = buildRunningHierarchy(
      handoffTree,
      [botA, botB, worker1, worker2, directSubOfA, independentBot],
      {
        isFiltered: true,
        matchingIds: new Set(['chat:worker-2']),
        locale: 'zh'
      }
    )
    assert.equal(grandsonSearch.mainCount, 1)
    assert.equal(grandsonSearch.subtaskCount, 1)
    assert.equal(grandsonSearch.groups[0].card.id, 'chat:bot-a')
    assert.equal(grandsonSearch.groups[0].autoExpandForFilter, true)
    assert.deepEqual(
      grandsonSearch.groups[0].children.map((c) => c.id),
      ['chat:worker-2']
    )
    assert.equal(grandsonSearch.groups[0].childNodes?.[0].depth, 1)

    // 5. When parent Bot A leaves `working` (e.g. entered review/done), Bot B survives as top-level orphan with its workers grouped underneath!
    const { tree: orphanTree, allCards: orphanCards } = makeTestExecutionTree([
      { card: botB, isOrphan: true, children: [{ card: worker1 }, { card: worker2 }] },
      { card: independentBot }
    ])
    const parentOfflineSummary = buildRunningHierarchy(orphanTree, orphanCards, { locale: 'zh' })
    assert.equal(parentOfflineSummary.mainCount, 2)
    assert.equal(parentOfflineSummary.subtaskCount, 2)
    assert.equal(parentOfflineSummary.totalCount, 4)
    const orphanBotBGroup = parentOfflineSummary.groups.find((g) => g.card.id === 'chat:bot-b')
    assert.ok(orphanBotBGroup, 'Bot B must remain visible at top level when Bot A is not in working')
    assert.equal(orphanBotBGroup.isOrphanSubtask, true)
    assert.deepEqual(
      orphanBotBGroup.children.map((c) => c.id),
      ['chat:worker-1', 'chat:worker-2']
    )
    assert.deepEqual(
      orphanBotBGroup.childNodes?.map((n) => n.depth),
      [1, 1]
    )

    // 6. CSS guards for level-2 nested indentation & outer trunk line.
    const __dirname = path.dirname(fileURLToPath(import.meta.url))
    const css = readFileSync(path.join(__dirname, 'app.css'), 'utf8')
    assert.ok(css.includes('.subtask-tree-row.is-nested'))
    assert.ok(css.includes('.subtask-outer-trunk'))
  })

  test('失败/中断子任务挂入进行中主卡抽屉与平铺展示，独立计数绝不混入运行中数，带红点/微徽标/一键继续且严守防冒泡白名单', () => {
    const now = 1_797_282_800_000
    const mainCard = makeWorkingCard({
      id: 'chat:bot-main',
      bucket: 'working',
      rawState: 'done',
      waitingForChildren: true,
      workingPhase: 'waiting_children',
      activeChildCount: 1,
      isBotChat: true,
      botName: 'AtlasBot',
      title: '移动端原生化改造与网页体验优化',
      childSessionIds: ['chat:worker-failed', 'chat:worker-running'],
      updatedAt: now - 16 * 60_000,
      workingSinceAt: now - 16 * 60_000
    })
    const runningChild = makeWorkingCard({
      id: 'chat:worker-running',
      bucket: 'working',
      rawState: 'working',
      workspace: 'main',
      repo: 'demo-mobile',
      parentSessionId: 'chat:bot-main',
      title: 'Read /Users/demo/.agent/skills/sample-mode/SKILL.md in full...',
      updatedAt: now - 5 * 60_000,
      workingSinceAt: now - 5 * 60_000
    })
    const failedChild = makeWorkingCard({
      id: 'chat:worker-failed',
      bucket: 'review',
      rawState: 'done',
      workspace: 'main',
      repo: 'demo-mobile',
      parentSessionId: 'chat:bot-main',
      title: 'Read /Users/demo/.agent/skills/sample-mode/SKILL.md in full...',
      promptPreview: '剖析移动端切换页签卡顿并优化帧率',
      interruption: {
        kind: 'failed',
        label: '执行失败',
        detail: 'Antigravity stopped while this response was in progress. You can continue in this conversation.'
      },
      resumeSwitch: 'worker',
      resumeCoordinator: 'AtlasBot',
      updatedAt: now - 6 * 60_000
    })
    const dismissedFailedChild = makeWorkingCard({
      id: 'chat:worker-done-failed',
      bucket: 'done',
      rawState: 'done',
      workspace: 'main',
      parentSessionId: 'chat:bot-main',
      interruption: { kind: 'failed', label: '执行失败' },
      updatedAt: now - 20 * 60_000
    })

    // 1. ExecutionTree interruptedChildRefs: failedChild attaches first under mainCard, keeps its real `review` bucket,
    //    and NEVER inflates working `subtaskCount` (`workingRoots + workingSubtasks === workingTotal`).
    const { tree: failedRefTree } = makeTestExecutionTree([
      { card: mainCard, children: [{ card: runningChild }], interruptedRefs: [failedChild] }
    ])
    const summary = buildRunningHierarchy(
      failedRefTree,
      [mainCard, runningChild, failedChild, dismissedFailedChild],
      { locale: 'zh' }
    )
    assert.equal(summary.mainCount, 1)
    assert.equal(summary.subtaskCount, 1, 'failed subtask MUST NOT inflate running subtaskCount')
    assert.equal(summary.failedSubtaskCount, 1)
    assert.equal(summary.totalCount, 2)
    assert.equal(summary.groups.length, 1)
    assert.equal(summary.groups[0].runningChildCount, 1)
    assert.equal(summary.groups[0].failedChildCount, 1)
    assert.deepEqual(
      summary.groups[0].children.map((c) => c.id),
      ['chat:worker-failed', 'chat:worker-running'],
      'failed subtask surfaces first inside drawer; done-bucket failed child stays excluded'
    )
    assert.equal(summary.groups[0].children[0].bucket, 'review', 'interruptedChildRef MUST NOT mutate real bucket')
    assert.equal(summary.groups[0].childNodes?.[0].isFailed, true)
    assert.equal(summary.groups[0].childNodes?.[1].isFailed, undefined)

    // 2. Flat view includes the failed subtask with attribution and isFailedSubtask=true
    const flatFailed = summary.flatItems.find((i) => i.card.id === 'chat:worker-failed')
    assert.ok(flatFailed)
    assert.equal(flatFailed.isSubtask, true)
    assert.equal(flatFailed.isFailedSubtask, true)
    assert.equal(flatFailed.parentShortTitle, '移动端原生化改造与网页体验优化')

    // 3. Subbar stats cleanly separate running count vs failed count in both zh and en (zero raw keys)
    const rawKeyRe = /\b(?:panel|card|resume|interruption|common)\.[a-zA-Z0-9_.]+\b/
    const zhStats = formatRunningSubbarStats(summary, 'zh')
    const enStats = formatRunningSubbarStats(summary, 'en')
    assert.ok(zhStats.includes('1 个主任务') && zhStats.includes('1 个子任务运行中') && zhStats.includes('1 个失败'))
    assert.ok(enStats.includes('1 main') && enStats.includes('1 subtasks running') && enStats.includes('1 failed'))
    assert.equal(rawKeyRe.test(zhStats), false)
    assert.equal(rawKeyRe.test(enStats), false)
    const zhSubbarHtml = renderRunningSubbar(summary, 'grouped', 'zh')
    assert.ok(zhSubbarHtml.includes('working-subbar-failed'))
    assert.equal(rawKeyRe.test(zhSubbarHtml), false)

    // 4. Filter matching ONLY the failed subtask retains parent group and auto-expands
    const filtered = buildRunningHierarchy(failedRefTree, [mainCard, runningChild, failedChild], {
      isFiltered: true,
      matchingIds: new Set(['chat:worker-failed']),
      locale: 'zh'
    })
    assert.equal(filtered.groups.length, 1)
    assert.equal(filtered.groups[0].autoExpandForFilter, true)
    assert.equal(filtered.subtaskCount, 0)
    assert.equal(filtered.failedSubtaskCount, 1)

    // 5. Drawer rendering: red dot, compact Failed badge, static relative time (no live-since),
    //    inline Continue + caret switch button, expanded error banner, and zero raw keys in zh & en
    for (const loc of ['zh', 'en'] as const) {
      const html = renderSubtaskTreeDrawer(mainCard.id, summary.groups[0].children, {
        currentId: null,
        compact: false,
        now,
        locale: loc,
        childNodes: summary.groups[0].childNodes,
        collapsedDetailIds: new Set<string>(),
        isBusy: () => false,
        isResuming: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: () => false
      })
      assert.equal(rawKeyRe.test(html), false, `no raw i18n key leak in ${loc} drawer`)
      assert.ok(html.includes('subtask-tree-row is-failed') || html.includes('is-failed'))
      assert.ok(html.includes('subtask-dot is-failed'))
      assert.ok(html.includes('subtask-failed-badge'))
      assert.ok(html.includes(loc === 'zh' ? '>⚠ 执行失败<' : '>⚠ Failed<'))
      assert.equal(html.includes('data-action="resume" data-id="chat:worker-failed"'), false)
      assert.equal(html.includes('data-action="rs-toggle" data-id="chat:worker-failed"'), false)
      assert.ok(html.includes('subtask-detail-error'))
      assert.ok(html.includes('Antigravity stopped while this response was in progress'))
      // Failed row must NOT have running sheen or live-incrementing timer
      const failedRowStart = html.indexOf('data-subtask-failed="1"')
      const nextRowStart = html.indexOf('data-subtask-row="1"', failedRowStart + 1)
      assert.ok(failedRowStart >= 0 && nextRowStart > failedRowStart)
      const failedSlice = html.slice(failedRowStart, nextRowStart)
      assert.equal(failedSlice.includes('data-subtask-sheen="1"'), false)
      assert.equal(failedSlice.includes('data-live-since='), false)
    }

    // 6. Failed subtask rows stay read-only even when parent or subtask is marked busy/resuming
    const resumingHtml = renderSubtaskTreeDrawer(mainCard.id, [failedChild], {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      isBusy: () => true,
      isResuming: (id) => id === 'chat:worker-failed',
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(resumingHtml.includes('is-busy'))
    assert.equal(resumingHtml.includes('data-action="resume"'), false)
    assert.equal(resumingHtml.includes('data-action="rs-toggle"'), false)

    // 7. Anti-bubbling whitelist intercepts failed-subtask Resume button, caret, and detail actions
    const mkTarget = (sel: string) => ({
      closest(query: string) {
        return query
          .split(',')
          .map((s) => s.trim())
          .includes(sel)
          ? {}
          : null
      }
    })
    for (const sel of [
      '.subtask-resume-btn',
      '.subtask-switch-btn',
      '.subtask-resume-actions',
      '.subtask-actions',
      '.subtask-detail-actions',
      '.subtask-switcher-wrap'
    ]) {
      assert.equal(
        CARD_OPEN_INTERACTIVE_SELECTOR.includes(sel),
        true,
        `${sel} must be in CARD_OPEN_INTERACTIVE_SELECTOR`
      )
      assert.equal(
        isCardOpenInteractiveTarget(mkTarget(sel)),
        true,
        `clicking ${sel} must never bubble to parent card.open`
      )
    }

    // 8. Two-level cross-Bot handoff nesting (Bot A -> Bot B -> failed grandson worker + running grandson worker)
    const botA = makeWorkingCard({
      id: 'chat:bot-alpha',
      isBotChat: true,
      botName: 'AlphaBot',
      title: '多站点重构协调主任务',
      childSessionIds: ['chat:bot-beta']
    })
    const botB = makeWorkingCard({
      id: 'chat:bot-beta',
      isBotChat: true,
      botName: 'BetaBot',
      parentSessionId: 'chat:bot-alpha',
      title: 'AlphaBot: 执行 3 站点迁移与验证',
      childSessionIds: ['chat:grandson-failed', 'chat:grandson-running']
    })
    const grandsonRunning = makeWorkingCard({
      id: 'chat:grandson-running',
      workspace: 'site-a-upgrade',
      parentSessionId: 'chat:bot-beta',
      title: 'site-a-upgrade'
    })
    const grandsonFailed = makeWorkingCard({
      id: 'chat:grandson-failed',
      bucket: 'review',
      rawState: 'done',
      workspace: 'site-b-upgrade',
      parentSessionId: 'chat:bot-beta',
      title: 'site-b-upgrade',
      interruption: {
        kind: 'failed',
        label: 'Failed',
        detail: 'Antigravity stopped while this response was in progress. You can continue in this conversation.'
      },
      resumeSwitch: 'worker',
      resumeCoordinator: 'BetaBot',
      updatedAt: now - 3 * 60_000
    })
    const { tree: nestedFailedTree, allCards: nestedFailedCards } = makeTestExecutionTree([
      {
        card: botA,
        children: [{ card: botB, children: [{ card: grandsonRunning }], interruptedRefs: [grandsonFailed] }]
      }
    ])
    const nestedSummary = buildRunningHierarchy(nestedFailedTree, nestedFailedCards, { locale: 'zh' })
    assert.equal(nestedSummary.mainCount, 1)
    assert.equal(nestedSummary.subtaskCount, 2, 'only Bot B + running grandson count as running subtasks')
    assert.equal(nestedSummary.failedSubtaskCount, 1)
    assert.deepEqual(
      nestedSummary.groups[0].children.map((c) => c.id),
      ['chat:bot-beta', 'chat:grandson-failed', 'chat:grandson-running']
    )
    assert.deepEqual(
      nestedSummary.groups[0].childNodes?.map((n) => ({ id: n.card.id, depth: n.depth, isFailed: Boolean(n.isFailed) })),
      [
        { id: 'chat:bot-beta', depth: 1, isFailed: false },
        { id: 'chat:grandson-failed', depth: 2, isFailed: true },
        { id: 'chat:grandson-running', depth: 2, isFailed: false }
      ]
    )
    const nestedDrawerHtml = renderSubtaskTreeDrawer(botA.id, nestedSummary.groups[0].children, {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      childNodes: nestedSummary.groups[0].childNodes,
      parentBotName: 'AlphaBot',
      isBusy: () => false,
      isResuming: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(nestedDrawerHtml.includes('data-subtask-depth="2"'))
    assert.ok(nestedDrawerHtml.includes('data-subtask-failed="1"'))
    assert.equal(nestedDrawerHtml.includes('data-action="resume" data-id="chat:grandson-failed"'), false)
  })
})

describe('ui/runningGrouping — 打开子任务时父级浅高亮、提示徽标与明暗主题/默认展开门禁', () => {
  test('精准识别直接子任务与多层嵌套后代焦点，并严格排除父级自身聚焦与无关焦点', () => {
    const parent = makeWorkingCard({
      id: 'chat:parent-alpha',
      isBotChat: true,
      isHomeChat: true,
      botName: 'AlphaBot',
      workspace: 'AlphaBot',
      title: '主聊天',
      waitingForChildren: true,
      workingPhase: 'waiting_children',
      activeChildCount: 2
    })
    const directChild = makeWorkingCard({
      id: 'chat:mid-beta',
      isBotChat: true,
      botName: 'BetaBot',
      workspace: 'BetaBot',
      title: 'AlphaBot: 同步升级 6 个核心站',
      parentSessionId: 'chat:parent-alpha'
    })
    const grandsonChild = makeWorkingCard({
      id: 'chat:leaf-fe',
      workspace: 'worker-web-fe',
      title: '升级 demo-app 至核心 SDK',
      parentSessionId: 'chat:mid-beta'
    })
    const { tree: focusTree, allCards: focusCards } = makeTestExecutionTree([
      { card: parent, children: [{ card: directChild, children: [{ card: grandsonChild }] }] }
    ])
    const summary = buildRunningHierarchy(focusTree, focusCards, { locale: 'zh' })
    assert.equal(summary.mainCount, 1)
    assert.equal(summary.subtaskCount, 2)
    const group = summary.groups[0]

    // 1. Direct child focused -> parent gets subtle highlight + localized tooltip.
    const hitDirectZh = resolveActiveChildHighlight(parent.id, group.children, directChild.id, { locale: 'zh' })
    assert.ok(hitDirectZh)
    assert.equal(hitDirectZh.childId, directChild.id)
    assert.ok(hitDirectZh.tooltip.includes(hitDirectZh.childName))

    // 2. Grandson focused -> top-level parent gets subtle highlight + grandson display name in ZH & EN.
    const hitGrandsonZh = resolveActiveChildHighlight(parent.id, group.children, grandsonChild.id, { locale: 'zh' })
    assert.ok(hitGrandsonZh)
    assert.equal(hitGrandsonZh.childId, grandsonChild.id)
    assert.equal(hitGrandsonZh.childName, 'worker-web-fe')
    assert.equal(hitGrandsonZh.tooltip, '正在查看子任务：worker-web-fe')

    const hitGrandsonEn = resolveActiveChildHighlight(parent.id, group.children, grandsonChild.id, { locale: 'en' })
    assert.ok(hitGrandsonEn)
    assert.equal(hitGrandsonEn.tooltip, 'Viewing subtask: worker-web-fe')

    // 3. Normalized focusedSessionId fallback (e.g. `orca_session_id:` prefix) also resolves cleanly.
    const hitViaFocused = resolveActiveChildHighlight(parent.id, group.children, null, {
      focusedSessionId: 'orca_session_id:leaf-fe',
      locale: 'zh'
    })
    assert.equal(hitViaFocused?.childId, grandsonChild.id)

    // 4. Parent itself focused -> strictly returns null (never collides with strong `.is-current`).
    assert.equal(resolveActiveChildHighlight(parent.id, group.children, parent.id, { locale: 'zh' }), null)
    assert.equal(
      resolveActiveChildHighlight(parent.id, group.children, null, { focusedSessionId: 'parent-alpha', locale: 'zh' }),
      null
    )

    // 5. Unrelated or null focus -> returns null.
    assert.equal(resolveActiveChildHighlight(parent.id, group.children, 'chat:other', { locale: 'zh' }), null)
    assert.equal(resolveActiveChildHighlight(parent.id, group.children, null, { locale: 'zh' }), null)

    // 6. Flat-mode map highlights both top-level root and intermediate parent, excluding active leaf itself.
    const mapByParent = buildActiveChildHighlightByParentId(summary, grandsonChild.id, { locale: 'zh' })
    assert.equal(mapByParent.get(parent.id)?.childId, grandsonChild.id)
    assert.equal(mapByParent.get(directChild.id)?.childId, grandsonChild.id)
    assert.equal(mapByParent.has(grandsonChild.id), false)

    // 7. Badge rendering in both ZH and EN with zero raw-key leaks.
    const zhBadge = renderActiveChildBadge(hitGrandsonZh, 'zh')
    const enBadge = renderActiveChildBadge(hitGrandsonEn, 'en')
    assert.ok(zhBadge.includes('card-child-current-badge'))
    assert.ok(zhBadge.includes('含当前子任务'))
    assert.ok(zhBadge.includes('正在查看子任务：worker-web-fe'))
    assert.equal(RAW_KEY_PATTERN.test(zhBadge), false)
    assert.ok(enBadge.includes('Active child'))
    assert.ok(enBadge.includes('Viewing subtask: worker-web-fe'))
    assert.equal(RAW_KEY_PATTERN.test(enBadge), false)
    assert.equal(renderActiveChildBadge(null, 'zh'), '')
  })

  test('源码与样式门禁：默认展开记忆独立小 key 隔离 triage-store-v2，双主题浅高亮与强高亮层次分明', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // Panel stores collapsed parent & progress IDs under dedicated tiny pref keys and prunes stale IDs on board.changed.
    assert.ok(panelSrc.includes('collapsedWorkingParentIds'))
    assert.ok(panelSrc.includes('WORKING_COLLAPSED_PARENTS_PREF_KEY'))
    assert.ok(panelSrc.includes('pruneStaleCollapsedWorkingParents(next)'))
    assert.equal(panelSrc.includes('expandedWorkingParentIds'), false)

    assert.ok(panelSrc.includes('collapsedWorkingProgressIds'))
    assert.ok(panelSrc.includes('WORKING_COLLAPSED_PROGRESS_PREF_KEY'))
    assert.ok(panelSrc.includes('pruneStaleWorkingProgressStates(next)'))
    assert.ok(panelSrc.includes('collapsedDetailIds: collapsedWorkingProgressIds'))
    assert.equal(panelSrc.includes('expandedSubtaskDetailIds'), false)

    // Working card keeps host parent strictly neutral when a child is active (no green pill, no green border/bg, no green chip)
    assert.ok(panelSrc.includes("else if (hasCurrentChild) classes.push('has-current-child')"))
    assert.equal(panelSrc.includes('subtasks-current-dot'), false, 'parent subtask chip must not tint green or show green dot')
    assert.equal(panelSrc.includes('renderActiveChildBadge('), false, 'parent card must not render noisy active-child green pill')
    const workingStart = panelSrc.indexOf('function renderWorkingCard(')
    const workingEnd = panelSrc.indexOf('function renderSnoozedCard(')
    const workingSrc = panelSrc.slice(workingStart, workingEnd)
    assert.equal(workingSrc.includes("classes.push('is-new')"), false, 'working cards must never get opaque yellow is-new border')

    // Soft emerald active tokens for both light & dark themes; parent host stays neutral; zero thick left bars; max 1 card shell
    assert.ok(cssSrc.includes('--active-emerald-border: rgba(16, 185, 129, 0.52);'))
    assert.ok(cssSrc.includes('--active-emerald-border: rgba(52, 211, 153, 0.55);'))
    assert.ok(cssSrc.includes('--active-emerald-bg: rgba(52, 211, 153, 0.10);'))
    assert.ok(cssSrc.includes('--active-emerald-text: #86efac;'))
    assert.equal(cssSrc.includes('.subtask-current-badge {'), false, 'v0.10.2 removes subtask-current-badge text pill')
    assert.ok(cssSrc.includes('.subtask-tree-row.is-current .subtask-block {'))
    const hostParentRule = cssSrc.match(/\.card\.has-current-child:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(hostParentRule.includes('background: var(--surface);'), 'parent with active child must keep neutral surface')
    assert.equal(/green|emerald/.test(hostParentRule), false, 'parent with active child must never tint green')
    const treeAlertRule = cssSrc.match(/\.card\.has-tree-alert:not\(\.is-current\)\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.equal(/border-left/.test(treeAlertRule), false, 'degraded parent must not render a thick left bar')
    const flatSubRule = cssSrc.match(/\.card\.is-flat-subtask\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.equal(/border-left/.test(flatSubRule), false, 'flat subtask card must use symmetric 1px border')
    const stepsBoxRule = cssSrc.match(/\.task-steps-box\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(stepsBoxRule.includes('border: none;'), 'task-steps-box must drop nested card border')
    const stepsTrackRule = cssSrc.match(/\.task-steps-track\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(stepsTrackRule.includes('height: 2px;'), 'task-steps-track must be thin 2px bar')
    const detailPanelRule = cssSrc.match(/\.subtask-detail-panel\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(detailPanelRule.includes('border: none;'), 'subtask-detail-panel must drop nested card border')
    assert.ok(cssSrc.includes('.card.is-clickable.is-current { cursor: default; }'))
  })

  test('进行中进度/详情默认展开持久化键规范化、上限截断、活跃集合收集与离场自动清理', () => {
    assert.equal(WORKING_COLLAPSED_PROGRESS_PREF_KEY, 'working-collapsed-progress-v1')
    assert.equal(normalizeCollapsedWorkingProgressIds(null).size, 0)
    assert.equal(normalizeCollapsedWorkingProgressIds({ bad: true }).size, 0)
    const parsed = normalizeCollapsedWorkingProgressIds(['chat:m1', '', 99, ' chat:s1 ', 'chat:m1'])
    assert.deepEqual([...parsed], ['chat:m1', 'chat:s1'])

    const oversized = new Set(Array.from({ length: MAX_PERSISTED_COLLAPSED_PROGRESS + 15 }, (_, i) => `chat:prog-${i}`))
    const serialized = serializeCollapsedWorkingProgressIds(oversized)
    assert.equal(serialized.length, MAX_PERSISTED_COLLAPSED_PROGRESS)
    assert.equal(serialized[serialized.length - 1], `chat:prog-${MAX_PERSISTED_COLLAPSED_PROGRESS + 14}`)

    // collectActiveWorkingProgressIds retains working main/subtasks + failed subtasks attached under active parents,
    // and excludes ordinary review/done/snoozed sessions so leaving working auto-prunes stale collapse records.
    const parentWorking = makeWorkingCard({
      id: 'chat:p-live',
      childSessionIds: ['chat:sub-live', 'chat:sub-failed']
    })
    const subWorking = makeWorkingCard({
      id: 'chat:sub-live',
      parentSessionId: 'chat:p-live'
    })
    const subFailedAttached = makeWorkingCard({
      id: 'chat:sub-failed',
      bucket: 'review',
      rawState: 'done',
      parentSessionId: 'chat:p-live',
      interruption: { kind: 'failed', label: 'Failed', detail: 'Worker crashed' }
    })
    const standaloneReviewFailed = makeWorkingCard({
      id: 'chat:review-failed-standalone',
      bucket: 'review',
      rawState: 'done',
      parentSessionId: 'chat:finished-parent',
      interruption: { kind: 'failed', label: 'Failed', detail: 'Old failure' }
    })
    const doneCard = makeWorkingCard({ id: 'chat:done-1', bucket: 'done', rawState: 'done' })
    const snoozedCard = makeWorkingCard({ id: 'chat:snoozed-1', bucket: 'snoozed', rawState: 'done' })

    const { tree: progressTree } = makeTestExecutionTree([
      { card: parentWorking, children: [{ card: subWorking }], interruptedRefs: [subFailedAttached] }
    ])
    const activeIds = collectActiveWorkingProgressIds(progressTree, [
      parentWorking,
      subWorking,
      subFailedAttached,
      standaloneReviewFailed,
      doneCard,
      snoozedCard
    ])
    assert.equal(activeIds.has('chat:p-live'), true)
    assert.equal(activeIds.has('chat:sub-live'), true)
    assert.equal(activeIds.has('chat:sub-failed'), true)
    assert.equal(activeIds.has('chat:review-failed-standalone'), false)
    assert.equal(activeIds.has('chat:done-1'), false)
    assert.equal(activeIds.has('chat:snoozed-1'), false)

    const collapsed = new Set(['chat:p-live', 'chat:sub-failed', 'chat:done-1', 'chat:removed-old'])
    const removed: string[] = []
    assert.equal(pruneCollapsedWorkingProgressIds(collapsed, activeIds, removed), true)
    assert.deepEqual([...collapsed], ['chat:p-live', 'chat:sub-failed'])
    assert.deepEqual(removed, ['chat:done-1', 'chat:removed-old'])
    assert.equal(pruneCollapsedWorkingProgressIds(collapsed, activeIds), false)
  })

  test('纯跨 Bot 外部等待（waitingForExternal=true 且本地子任务为 0）渲染「等待协同 / Wait collab」而不误显示「等 0/1 子任务」', () => {
    const now = 1_797_482_600_000
    const since5m = now - 5 * 60_000
    const externalWaitCard = makeWorkingCard({
      id: 'chat:growth-crossbot-ui',
      isBotChat: true,
      botName: 'GrowthBot',
      workspace: 'GrowthBot',
      rawState: 'done',
      activeChildCount: 0,
      waitingForChildren: true,
      waitingForExternal: true,
      workingPhase: 'waiting_children',
      workingSinceAt: since5m
    })

    // 1. With live sinceMs: uses data-waiting-external="1" & localized collab tooltip (never data-waiting-children="0/1").
    const zhTimed = resolveWorkingCardTopState(externalWaitCard, {
      sinceMs: since5m,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      now,
      locale: 'zh'
    })
    assert.equal(zhTimed.isWaitingOnly, true)
    assert.equal(zhTimed.hasRunningBeam, false, 'top-level external-waiting main card must not render shimmer')
    assert.equal(zhTimed.durationTier, 'warm', 'top-level external-waiting main card preserves heat-tier duration pill')
    assert.equal(zhTimed.waitingChildrenCount, 0)
    assert.ok(zhTimed.statusTagHtml.includes('data-waiting-external="1"'))
    assert.equal(zhTimed.statusTagHtml.includes('data-waiting-children='), false)
    assert.ok(zhTimed.statusTagHtml.includes('title="等待协同"'))
    assert.equal(formatWaitingExternalDurationTitle('5m', 'zh'), '等待协同 · 已持续 5m')

    const enTimed = resolveWorkingCardTopState(externalWaitCard, {
      sinceMs: since5m,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      now,
      locale: 'en'
    })
    assert.ok(enTimed.statusTagHtml.includes('data-waiting-external="1"'))
    assert.ok(enTimed.statusTagHtml.includes('title="Wait collab"'))
    assert.equal(formatWaitingExternalDurationTitle('5m', 'en'), 'Wait collab · Elapsed 5m')

    // 2. Without sinceMs fallback: renders concise collab badge directly in ZH & EN.
    const zhFallback = resolveWorkingCardTopState(externalWaitCard, {
      sinceMs: 0,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      now,
      locale: 'zh'
    })
    assert.ok(zhFallback.statusTagHtml.includes('等待协同'))
    assert.equal(zhFallback.statusTagHtml.includes('子任务'), false)

    const enFallback = resolveWorkingCardTopState(externalWaitCard, {
      sinceMs: 0,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      now,
      locale: 'en'
    })
    assert.ok(enFallback.statusTagHtml.includes('Wait collab'))
    assert.equal(enFallback.statusTagHtml.includes('Wait 0'), false)
    assert.equal(enFallback.statusTagHtml.includes('Wait 1'), false)

    // 3. When local active subtasks ARE present alongside waitingForExternal, preserve existing waitingChildren count pill and suppress host shimmer.
    const mixedWait = resolveWorkingCardTopState(
      { ...externalWaitCard, activeChildCount: 2 },
      {
        sinceMs: since5m,
        isSubtask: false,
        isStandaloneSubtask: false,
        workingChildCount: 2,
        now,
        locale: 'zh'
      }
    )
    assert.equal(mixedWait.waitingChildrenCount, 2)
    assert.equal(mixedWait.hasRunningBeam, false)
    assert.ok(mixedWait.statusTagHtml.includes('data-waiting-children="2"'))
  })

  test('v0.9.6 流光归属与整块包裹不变量：所有顶层主卡彻底去流光，仅运行中子节点（子 Worker/子 Bot/子任务/子 Workflow）保留流光', () => {
    const now = 1_797_600_000_000
    // 场景 A：3 层嵌套且 L1/L2 自身也 rawState === 'working'，同时含子 Worker / 子 Bot / 子任务(子 Workflow) 叶子节点
    const rootRunning = makeWorkingCard({
      id: 'chat:v096-root',
      isBotChat: true,
      botName: 'OpsBot',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 120_000
    })
    const midRunning = makeWorkingCard({
      id: 'chat:v096-mid',
      isBotChat: true,
      botName: 'SyncBot',
      parentSessionId: 'chat:v096-root',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 90_000
    })
    const leafWorker = makeWorkingCard({
      id: 'chat:v096-leaf-worker',
      workspace: 'webcafe-kb-sync',
      parentSessionId: 'chat:v096-mid',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 48_000,
      promptPreview: '同步最新知识库条目并校验索引完整性',
      taskSteps: [
        { title: '拉取变更集', status: 'in_progress' },
        { title: '增量写入索引', status: 'pending' },
        { title: '回写验收状态', status: 'pending' }
      ]
    })
    const leafSubBot = makeWorkingCard({
      id: 'chat:v096-leaf-bot',
      isBotChat: true,
      botName: 'AuditBot',
      parentSessionId: 'chat:v096-root',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 65_000,
      title: '巡检站点健康状态'
    })
    const leafSubWorkflow = makeWorkingCard({
      id: 'chat:v096-leaf-workflow',
      parentSessionId: 'chat:v096-root',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 35_000,
      title: 'Nightly GEO Workflow'
    })
    const standaloneMain = makeWorkingCard({
      id: 'chat:v096-standalone-main',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 180_000,
      title: '独立在跑顶层主任务（无子任务）'
    })
    const orphanSubWorkflow = makeWorkingCard({
      id: 'chat:v096-orphan-workflow',
      parentSessionId: 'chat:finished-parent',
      parentSessionTitle: '已结束主任务',
      rawState: 'working',
      workingPhase: 'executing',
      workingSinceAt: now - 70_000,
      title: '独立滞留子 Workflow'
    })

    const { tree, allCards } = makeTestExecutionTree([
      {
        card: rootRunning,
        children: [
          { card: midRunning, children: [{ card: leafWorker }] },
          { card: leafSubBot },
          { card: leafSubWorkflow }
        ]
      },
      { card: standaloneMain },
      { card: orphanSubWorkflow, isOrphan: true }
    ])
    const summary = buildRunningHierarchy(tree, allCards, { locale: 'zh' })
    assert.equal(summary.groups.length, 3)
    const grp = summary.groups[0]
    const standaloneGrp = summary.groups[1]
    const orphanGrp = summary.groups[2]
    assert.equal(grp.treeHealth.activeRunningCount, 4)
    assert.equal(grp.childNodes?.[0].hasRunningDescendant, true, 'L2 中间层底下存在运行中 L3 叶子')
    assert.equal(grp.childNodes?.[1].hasRunningDescendant, undefined, 'L3 末端 Worker 叶子无下级运行中后代')
    assert.equal(grp.childNodes?.[2].hasRunningDescendant, undefined, '末端运行中子 Bot 无下级运行中后代')
    assert.equal(grp.childNodes?.[3].hasRunningDescendant, undefined, '末端运行中子 Workflow/子任务无下级运行中后代')
    assert.equal(standaloneGrp.isOrphanSubtask, false)
    assert.equal(orphanGrp.isOrphanSubtask, true)

    // 1. 有子任务的顶层主卡：关闭流光，保留热阶时长胶囊
    const rootTop = resolveWorkingCardTopState(rootRunning, {
      sinceMs: rootRunning.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: grp.runningChildCount ?? 0,
      runningDescendantCount: grp.treeHealth.activeRunningCount,
      now,
      locale: 'zh'
    })
    assert.equal(rootTop.hasRunningBeam, false, '有子任务的顶层主卡必须关闭流光')
    assert.equal(rootTop.durationTier, 'normal', '顶层主卡顶部时长胶囊仍保留热阶着色')

    // 2. 独立无子任务的顶层主卡（归组 & 平铺）：同样彻底关闭流光，保留热阶时长色点与等宽时长
    const standaloneGroupedTop = resolveWorkingCardTopState(standaloneMain, {
      sinceMs: standaloneMain.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      runningDescendantCount: 0,
      now,
      locale: 'zh'
    })
    assert.equal(standaloneGroupedTop.hasRunningBeam, false, '独立无子任务的顶层主卡（归组）必须无流光')
    assert.equal(standaloneGroupedTop.durationTier, 'normal', '独立无子任务的顶层主卡仍保留热阶时长色点与等宽时长')
    assert.ok(standaloneGroupedTop.statusTagHtml.includes('class="badge badge-running"'))

    // 3. 子任务全失败/已结束、当前顶层主卡自己在跑：依然无流光
    const mainWithOnlyFailedChildTop = resolveWorkingCardTopState(rootRunning, {
      sinceMs: rootRunning.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: false,
      workingChildCount: 0,
      runningDescendantCount: 0,
      now,
      locale: 'zh'
    })
    assert.equal(mainWithOnlyFailedChildTop.hasRunningBeam, false, '即使子任务全结束/失败，顶层主卡依然不得渲染流光')
    assert.equal(mainWithOnlyFailedChildTop.durationTier, 'normal')

    // 4. 归组模式下父会话已结束的独立子节点（孤儿子 Workflow）：属于子节点，保留柔和流光
    const orphanGroupedTop = resolveWorkingCardTopState(orphanSubWorkflow, {
      sinceMs: orphanSubWorkflow.workingSinceAt!,
      isSubtask: false,
      isStandaloneSubtask: true,
      workingChildCount: 0,
      runningDescendantCount: 0,
      now,
      locale: 'zh'
    })
    assert.equal(orphanGroupedTop.hasRunningBeam, true, '归组模式下的孤儿运行中子节点保留流光')
    assert.equal(orphanGroupedTop.durationTier, 'normal')

    // 5. 平铺模式：顶层主卡（无论有无子任务）一律无流光；运行中的子 Worker / 子 Bot / 子任务 / 子 Workflow 叶子全部保留流光，中间层宿主不双层叠流光
    const flatById = new Map(summary.flatItems.map((it) => [it.card.id, it]))
    const resolveFlatTop = (c: ReviewCard) => {
      const fi = flatById.get(c.id)
      assert.ok(fi, `expected flat item for ${c.id}`)
      return resolveWorkingCardTopState(c, {
        sinceMs: c.workingSinceAt!,
        isSubtask: fi.isSubtask,
        isStandaloneSubtask: false,
        workingChildCount: 0,
        runningDescendantCount: fi.hasRunningDescendant ? 1 : 0,
        now,
        locale: 'zh'
      })
    }
    assert.equal(resolveFlatTop(rootRunning).hasRunningBeam, false, '平铺模式下有子任务的顶层主卡无流光')
    assert.equal(resolveFlatTop(standaloneMain).hasRunningBeam, false, '平铺模式下独立无子任务的顶层主卡无流光')
    assert.equal(resolveFlatTop(standaloneMain).durationTier, 'normal', '平铺模式下独立顶层主卡仍保留热阶时长')
    assert.equal(resolveFlatTop(midRunning).hasRunningBeam, false, '平铺模式下带在跑后代的中间层宿主不得双层叠流光')
    assert.equal(resolveFlatTop(leafWorker).hasRunningBeam, true, '平铺模式下运行中子 Worker 保留流光')
    assert.equal(resolveFlatTop(leafSubBot).hasRunningBeam, true, '平铺模式下运行中子 Bot 保留流光')
    assert.equal(resolveFlatTop(leafSubWorkflow).hasRunningBeam, true, '平铺模式下运行中子任务/子 Workflow 保留流光')
    assert.equal(resolveFlatTop(orphanSubWorkflow).hasRunningBeam, true, '平铺模式下运行中孤儿子节点保留流光')

    // 6. 归组抽屉渲染：中间层宿主不挂 data-subtask-sheen，运行中的子 Worker / 子 Bot / 子任务(子 Workflow) 均挂整块流光，且 .subtask-block 完整包裹头部 + 展开步骤
    const drawerHtml = renderSubtaskTreeDrawer(rootRunning.id, grp.children, {
      currentId: leafWorker.id,
      compact: false,
      now,
      locale: 'zh',
      childNodes: grp.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === leafWorker.id
    })
    const rows = drawerHtml.split('<div class="subtask-tree-row')
    assert.equal(rows.length, 5)
    const rowMid = rows[1]
    const rowWorker = rows[2]
    const rowBot = rows[3]
    const rowWorkflow = rows[4]
    assert.equal(rowMid.includes('data-subtask-sheen="1"'), false, '中间层宿主子行不得叠加流光')
    assert.ok(rowWorker.includes('data-subtask-sheen="1"'), '末端在跑子 Worker 必须挂载整块流光')
    assert.ok(rowBot.includes('data-subtask-sheen="1"'), '末端在跑子 Bot 必须挂载整块流光')
    assert.ok(rowWorkflow.includes('data-subtask-sheen="1"'), '末端在跑子任务/子 Workflow 必须挂载整块流光')
    assert.ok(rowWorker.includes('is-current'), '激活态挂在叶子子行上驱动整块 .subtask-block 翠绿聚焦')
    // 验证 .subtask-block 同时包住 .subtask-tree-top 与 .subtask-detail-panel，并承载整块 data-subtask-open
    const blockStart = rowWorker.indexOf('<div class="subtask-block is-clickable"')
    const topIdx = rowWorker.indexOf('<div class="subtask-tree-top">')
    const detailIdx = rowWorker.indexOf('<div class="subtask-detail-panel"')
    const blockEnd = rowWorker.lastIndexOf('</div>\n        </div>')
    assert.ok(blockStart >= 0 && topIdx > blockStart && detailIdx > topIdx && blockEnd > detailIdx, '.subtask-block 必须完整包裹 .subtask-tree-top 与 .subtask-detail-panel')
    assert.ok(rowWorker.slice(blockStart, topIdx).includes('data-subtask-open="chat:v096-leaf-worker"'))

    // 7. CSS 门禁：.subtask-quote-btn 无负右边距防裁切
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const quoteRule = cssSrc.match(/\.subtask-quote-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(quoteRule.includes('margin: 0;'), '右侧幽灵引用按钮在 .subtask-block 内不得使用负右边距防 overflow: hidden 裁切')
  })
})

describe('ui/runningGrouping — 多层任务树健康态模型、3 层异常中间层场景与无内联浮层门禁', () => {
  test('纯领域健康态、角色模型、isFailedSubtaskCard 与树级汇总文案覆盖所有状态组合且双语零裸 key', () => {
    const runningWorker = makeWorkingCard({
      id: 'chat:w-run',
      parentSessionId: 'chat:bot-mid',
      rawState: 'working',
      bucket: 'working'
    })
    const waitingBot = makeWorkingCard({
      id: 'chat:bot-wait',
      isBotChat: true,
      rawState: 'done',
      bucket: 'working',
      workingPhase: 'waiting_children',
      waitingForChildren: true
    })
    const externalWaitBot = makeWorkingCard({
      id: 'chat:bot-ext',
      isBotChat: true,
      rawState: 'done',
      bucket: 'working',
      waitingForExternal: true
    })
    const interruptedInWorkingBot = makeWorkingCard({
      id: 'chat:bot-broken-working',
      isBotChat: true,
      resumeSwitch: 'native',
      rawState: 'done',
      bucket: 'working',
      waitingForChildren: true,
      workingPhase: 'waiting_children',
      interruption: { kind: 'network', label: '网络中断', detail: 'Network issue connecting to server' }
    })
    const doneInterrupted = makeWorkingCard({
      id: 'chat:done-err',
      bucket: 'done',
      rawState: 'done',
      interruption: { kind: 'failed', label: '执行失败' }
    })
    const plainChat = makeWorkingCard({
      id: 'chat:plain',
      rawState: 'working',
      bucket: 'working'
    })

    // 1. resolveRunningNodeHealth
    assert.equal(resolveRunningNodeHealth(runningWorker), 'running')
    assert.equal(resolveRunningNodeHealth(waitingBot), 'waiting')
    assert.equal(resolveRunningNodeHealth(externalWaitBot), 'waiting')
    assert.equal(
      resolveRunningNodeHealth(interruptedInWorkingBot),
      'interrupted',
      'working-bucket intermediate node with interruption MUST resolve as interrupted'
    )

    // 2. resolveRunningNodeRole
    assert.equal(resolveRunningNodeRole(interruptedInWorkingBot), 'bot')
    assert.equal(resolveRunningNodeRole(runningWorker), 'worker')
    assert.equal(resolveRunningNodeRole(plainChat), 'chat')

    // 3. isFailedSubtaskCard covers working-bucket interrupted nodes while excluding done/snoozed & actively working cards
    assert.equal(isFailedSubtaskCard(interruptedInWorkingBot), true)
    assert.equal(isFailedSubtaskCard(doneInterrupted), false)
    assert.equal(
      isFailedSubtaskCard({
        bucket: 'working',
        rawState: 'working',
        interruption: { kind: 'network', label: 'Network error' }
      }),
      false
    )

    // 4. renderSubtaskResumeControls renders single Continue + dedicated rs-toggle switch button for native Bot cards too
    const nativeControls = renderSubtaskResumeControls(
      { id: 'chat:bot-broken-working', resumeSwitch: 'native', interruption: { kind: 'quota', label: '配额不足' } },
      { busy: false, resuming: false, switcherOpen: true, locale: 'zh' }
    )
    assert.ok(nativeControls.includes('data-action="resume" data-id="chat:bot-broken-working"'))
    assert.ok(nativeControls.includes('data-action="rs-toggle" data-id="chat:bot-broken-working"'))
    assert.ok(nativeControls.includes('aria-expanded="true"'))
    assert.ok(nativeControls.includes('has-switch is-open'))
    assert.ok(nativeControls.includes('subtask-switch-btn is-open'))
    assert.equal(nativeControls.includes('subtask-resume-caret'), false)

    // 5. formatTreeHealthSummary & renderTreeHealthChipInner across healthy / waiting / degraded / failed-only trees
    const degradedHealth = computeRunningTreeHealth(waitingBot, [
      { health: 'interrupted', depth: 1 },
      { health: 'running', depth: 2 }
    ])
    assert.equal(degradedHealth.status, 'degraded')
    assert.equal(degradedHealth.rootInterrupted, false)
    assert.equal(degradedHealth.activeRunningCount, 1)
    assert.equal(degradedHealth.waitingCount, 0)
    assert.equal(degradedHealth.interruptedCount, 1)
    assert.equal(degradedHealth.maxDepth, 3)

    assert.equal(formatTreeHealthSummary(degradedHealth, 'zh'), '1 运行中 · ⚠ 1 异常')
    assert.equal(formatTreeHealthSummary(degradedHealth, 'zh', { includePrefix: true }), '子任务 · 1 运行中 · ⚠ 1 异常')
    assert.equal(formatTreeHealthSummary(degradedHealth, 'en'), '1 running · ⚠ 1 failed')
    assert.equal(formatTreeHealthSummary(degradedHealth, 'en', { includePrefix: true }), 'Subtasks · 1 running · ⚠ 1 failed')

    const healthyMixed = computeRunningTreeHealth(waitingBot, [
      { health: 'waiting', depth: 1 },
      { health: 'running', depth: 2 }
    ])
    assert.equal(healthyMixed.status, 'healthy')
    assert.equal(formatTreeHealthSummary(healthyMixed, 'zh'), '1 运行中 · 1 等下级')
    assert.equal(formatTreeHealthSummary(healthyMixed, 'en'), '1 running · 1 waiting')

    const onlyFailed = computeRunningTreeHealth(waitingBot, [{ health: 'interrupted', depth: 1 }])
    assert.equal(formatTreeHealthSummary(onlyFailed, 'zh'), '⚠ 1 异常')
    assert.equal(formatTreeHealthSummary(onlyFailed, 'en'), '⚠ 1 failed')

    for (const loc of ['zh', 'en'] as const) {
      const chipHtml = renderTreeHealthChipInner(degradedHealth, { hasCurrentChild: true, locale: loc })
      assert.equal(RAW_KEY_PATTERN.test(chipHtml), false)
      assert.equal(chipHtml.includes('subtasks-current-dot'), false, 'subtask toggle chip must not show green active-child dot')
      assert.ok(chipHtml.includes('subtasks-failed-pill'))
    }
  })

  test('3 层场景回归：AtlasBot (L1) -> working 桶 network 异常的 NovaBot (L2 Bot) -> 3/5 执行中的 design-panorama-jragent (L3 Worker)', () => {
    const now = 1_797_500_000_000
    const l1Growth = makeWorkingCard({
      id: 'chat:ea8a164e',
      bucket: 'working',
      rawState: 'done',
      isBotChat: true,
      botName: 'AtlasBot',
      workspace: 'AtlasBot',
      repo: 'Bots',
      title: '全站视觉与增长改版总控',
      waitingForChildren: true,
      waitingForExternal: true,
      workingPhase: 'waiting_children',
      activeChildCount: 2,
      childSessionIds: ['chat:dc01118b', 'chat:080a2b6b'],
      workingSinceAt: now - 415 * 60_000,
      updatedAt: now - 5 * 60_000
    })
    const l2Soybean = makeWorkingCard({
      id: 'chat:080a2b6b',
      bucket: 'working',
      rawState: 'done',
      isBotChat: true,
      botName: 'NovaBot',
      workspace: 'NovaBot',
      repo: 'Bots',
      title: 'AtlasBot: 推进 demo-board 视觉改版',
      parentSessionId: 'chat:ea8a164e',
      parentSessionTitle: 'AtlasBot',
      childSessionIds: ['chat:dc01118b'],
      activeChildCount: 1,
      waitingForChildren: true,
      workingPhase: 'waiting_children',
      promptPreview: 'Worker stopped on an error without reporting Worker s',
      interruption: {
        kind: 'network',
        label: '网络中断',
        detail: '⚠ There was a network issue connecting to the server, please try again.'
      },
      resumeSwitch: 'native',
      workingSinceAt: now - 375 * 60_000,
      updatedAt: now - 4 * 60_000
    })
    const l3Worker = makeWorkingCard({
      id: 'chat:dc01118b',
      bucket: 'working',
      rawState: 'working',
      workspace: 'design-panorama-jragent',
      repo: 'demo-board',
      title: '复检部署与视觉回归',
      parentSessionId: 'chat:080a2b6b',
      parentSessionTitle: 'NovaBot',
      workingPhase: 'executing',
      activeToolName: 'schedule',
      taskSteps: [
        { title: '生成静态构建', status: 'done' },
        { title: '推送预览环境', status: 'done' },
        { title: '首屏像素核验', status: 'done' },
        { title: '定时复检部署', status: 'in_progress' },
        { title: '汇报总控结单', status: 'pending' }
      ],
      workingSinceAt: now - 5 * 60_000,
      updatedAt: now - 30_000
    })

    const { tree: threeLayerTree, allCards: threeLayerCards } = makeTestExecutionTree([
      { card: l1Growth, children: [{ card: l2Soybean, children: [{ card: l3Worker }] }] }
    ])
    const summary = buildRunningHierarchy(threeLayerTree, threeLayerCards, { locale: 'zh' })

    // 1. Tree health & top-level counters strictly conserve `workingRoots + workingSubtasks === workingTotal`
    assert.equal(summary.mainCount, 1)
    assert.equal(summary.subtaskCount, 2, 'strictly consumes workingTree.counts.workingSubtasks (L2 + L3)')
    assert.equal(summary.totalCount, 3, 'mainCount + subtaskCount === workingTree.counts.workingTotal')
    assert.equal(summary.failedSubtaskCount, 1, 'working-bucket interrupted Bot MUST surface in top failedSubtaskCount')
    assert.equal(summary.groups.length, 1)

    const group = summary.groups[0]
    assert.equal(group.card.id, 'chat:ea8a164e')
    assert.equal(group.treeHealth.status, 'degraded')
    assert.equal(group.treeHealth.rootInterrupted, false)
    assert.equal(group.treeHealth.activeRunningCount, 1)
    assert.equal(group.treeHealth.waitingCount, 0)
    assert.equal(group.treeHealth.interruptedCount, 1)
    assert.equal(group.treeHealth.maxDepth, 3)

    const zhTreeSummary = formatTreeHealthSummary(group.treeHealth, 'zh', { includePrefix: true })
    assert.ok(zhTreeSummary.includes('1 运行中'))
    assert.ok(zhTreeSummary.includes('1 异常'))
    assert.equal(zhTreeSummary, '子任务 · 1 运行中 · ⚠ 1 异常')

    const enTreeSummary = formatTreeHealthSummary(group.treeHealth, 'en', { includePrefix: true })
    assert.equal(enTreeSummary, 'Subtasks · 1 running · ⚠ 1 failed')

    // 2. Child node metadata (L2 depth=1 interrupted Bot, L3 depth=2 running Worker)
    assert.equal(group.childNodes?.length, 2)
    const nodeL2 = group.childNodes![0]
    const nodeL3 = group.childNodes![1]
    assert.equal(nodeL2.card.id, 'chat:080a2b6b')
    assert.equal(nodeL2.depth, 1)
    assert.equal(nodeL2.health, 'interrupted')
    assert.equal(nodeL2.role, 'bot')
    assert.equal(nodeL2.isFailed, true)
    assert.equal(nodeL2.parentDisplayName, 'AtlasBot')

    assert.equal(nodeL3.card.id, 'chat:dc01118b')
    assert.equal(nodeL3.depth, 2)
    assert.equal(nodeL3.health, 'running')
    assert.equal(nodeL3.role, 'worker')
    assert.equal(nodeL3.isFailed, undefined)
    assert.equal(nodeL3.parentDisplayName, 'NovaBot')

    // 3. Drawer rendering: Bot badge + Network error badge + real error detail + rs-toggle caret + zero inline .rs-panel
    const drawerHtml = renderSubtaskTreeDrawer(l1Growth.id, group.children, {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      childNodes: group.childNodes,
      parentBotName: l1Growth.botName,
      activeSwitcherCardId: l2Soybean.id,
      // Even if a legacy caller passes renderSwitcherHtml, no inline `.rs-panel` / `.subtask-switcher-wrap` may be rendered.
      renderSwitcherHtml: () => '<div class="rs-panel">SHOULD NOT RENDER INLINE</div>',
      isBusy: () => false,
      isResuming: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(RAW_KEY_PATTERN.test(drawerHtml), false)
    assert.equal(drawerHtml.includes('subtask-switcher-wrap'), false, 'must NEVER render inline .subtask-switcher-wrap')
    assert.equal(drawerHtml.includes('rs-panel'), false, 'must NEVER render inline .rs-panel inside tree rows')

    const rows = drawerHtml.split('<div class="subtask-tree-row')
    assert.equal(rows.length, 3)
    const rowL2 = rows[1]
    const rowL3 = rows[2]

    // L2 Bot row assertions
    assert.ok(rowL2.includes('is-depth-1'))
    assert.ok(rowL2.includes('is-failed'))
    assert.ok(rowL2.includes('data-subtask-health="interrupted"'))
    assert.ok(rowL2.includes('data-subtask-role="bot"'))
    assert.ok(rowL2.includes('<span class="subtask-role-badge is-bot">Bot</span>'))
    assert.ok(rowL2.includes('NovaBot'))
    assert.ok(rowL2.includes('subtask-failed-badge is-network'))
    assert.ok(rowL2.includes('⚠ 网络中断'))
    assert.ok(rowL2.includes('There was a network issue connecting to the server, please try again.'))
    assert.equal(
      rowL2.includes('Worker stopped on an error without reporting'),
      false,
      'noisy escalation envelope header must not drown out real interruption detail'
    )
    assert.equal(rowL2.includes('data-action="resume" data-id="chat:080a2b6b"'), false)
    assert.equal(rowL2.includes('data-action="rs-toggle" data-id="chat:080a2b6b"'), false)
    assert.ok(rowL2.includes('aria-expanded="true"'))
    assert.equal(rowL2.includes('data-subtask-sheen="1"'), false)

    // L3 Worker row assertions
    assert.ok(rowL3.includes('is-depth-2'))
    assert.ok(rowL3.includes('is-nested'))
    assert.ok(rowL3.includes('is-running'))
    assert.ok(rowL3.includes('data-subtask-depth="2"'))
    assert.ok(rowL3.includes('data-subtask-health="running"'))
    assert.ok(rowL3.includes('data-subtask-role="worker"'))
    assert.ok(rowL3.includes('<span class="subtask-role-badge is-worker">Worker</span>'))
    assert.ok(rowL3.includes('design-panorama-jragent'))
    assert.ok(rowL3.includes('>3/5</span>'))
    assert.ok(rowL3.includes('data-subtask-sheen="1"'))
  })

  test('4 层嵌套树保留真实深度、3 级缩进封顶加 L4 紧凑角标、双外层树干线并向祖先冒泡 hasInterruptedDescendant', () => {
    const now = 1_797_510_000_000
    const l1 = makeWorkingCard({
      id: 'chat:l1',
      isBotChat: true,
      botName: 'RootBot',
      rawState: 'done',
      waitingForChildren: true,
      workingPhase: 'waiting_children'
    })
    const l2a = makeWorkingCard({
      id: 'chat:l2a',
      isBotChat: true,
      botName: 'MidBot',
      parentSessionId: 'chat:l1',
      rawState: 'done',
      waitingForChildren: true,
      workingPhase: 'waiting_children'
    })
    const l3a = makeWorkingCard({
      id: 'chat:l3a',
      workspace: 'sub-coord',
      parentSessionId: 'chat:l2a',
      rawState: 'done',
      waitingForChildren: true,
      workingPhase: 'waiting_children'
    })
    const l4Failed = makeWorkingCard({
      id: 'chat:l4-leaf',
      bucket: 'review',
      rawState: 'done',
      workspace: 'deep-leaf-worker',
      parentSessionId: 'chat:l3a',
      interruption: { kind: 'quota', label: 'Quota limit', detail: 'Quota exhausted for provider' },
      resumeSwitch: 'worker',
      updatedAt: now - 60_000
    })
    const l3Sibling = makeWorkingCard({
      id: 'chat:l3b',
      workspace: 'l3-sibling-worker',
      parentSessionId: 'chat:l2a',
      rawState: 'working'
    })
    const l2Sibling = makeWorkingCard({
      id: 'chat:l2b',
      isBotChat: true,
      botName: 'PeerBot',
      parentSessionId: 'chat:l1',
      rawState: 'done',
      waitingForExternal: true,
      activeChildCount: 0
    })

    const { tree: fourLayerTree, allCards: fourLayerCards } = makeTestExecutionTree([
      {
        card: l1,
        children: [
          {
            card: l2a,
            children: [
              { card: l3a, interruptedRefs: [l4Failed] },
              { card: l3Sibling }
            ]
          },
          { card: l2Sibling }
        ]
      }
    ])
    const summary = buildRunningHierarchy(fourLayerTree, fourLayerCards, { locale: 'zh' })

    const g = summary.groups[0]
    assert.equal(g.treeHealth.status, 'degraded')
    assert.equal(g.treeHealth.maxDepth, 4)
    assert.equal(g.treeHealth.interruptedCount, 1)
    assert.equal(g.treeHealth.activeRunningCount, 1)
    assert.equal(g.treeHealth.waitingCount, 3)

    const nodeL2a = g.childNodes!.find((n) => n.card.id === 'chat:l2a')!
    const nodeL3a = g.childNodes!.find((n) => n.card.id === 'chat:l3a')!
    const nodeL4 = g.childNodes!.find((n) => n.card.id === 'chat:l4-leaf')!
    assert.equal(nodeL2a.hasInterruptedDescendant, true)
    assert.equal(nodeL3a.hasInterruptedDescendant, true)
    assert.equal(nodeL4.depth, 3)

    const html = renderSubtaskTreeDrawer(l1.id, g.children, {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      childNodes: g.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.equal(RAW_KEY_PATTERN.test(html), false)
    assert.ok(html.includes('is-depth-3'))
    assert.ok(html.includes('data-subtask-real-depth="3"'))
    assert.ok(html.includes('<span class="subtask-depth-badge">L4</span>'))
    assert.ok(html.includes('has-outer-trunk-2'))
    assert.ok(html.includes('<span class="subtask-outer-trunk is-depth-2" aria-hidden="true"></span>'))
    assert.ok(html.includes('has-interrupted-descendant'))
    assert.ok(html.includes('<span class="subtask-state-tag is-waiting">等协同</span>'))
    assert.ok(html.includes('⚠ 配额不足'))
  })

  test('v0.9.8 整块子节点热区与静态节点边界：可跳转子 Bot/子任务/子 Workflow 整块挂载 data-subtask-open，静态无目标节点严禁可点击标记', () => {
    const now = 1_700_000_240_000
    const subBot = makeWorkingCard({
      id: 'chat:sub-bot-coordbot',
      isBotChat: true,
      botName: '协调助手',
      workspace: 'Bots',
      title: '协调助手',
      promptPreview: '同步新站雷达升级、RackNerd Magpie 多账号与 Halo Board 代理配置至设备知识库',
      workingSinceAt: now - 4 * 60_000
    })
    const subWorkflow = makeWorkingCard({
      id: 'chat:sub-wf-release',
      workspace: 'release-workflow',
      title: '自动发布子工作流',
      promptPreview: '构建并验证 release artifacts',
      taskSteps: [
        { title: '构建产物', status: 'done' },
        { title: '推送校验', status: 'in_progress' }
      ],
      workingSinceAt: now - 90_000
    })
    const staticRow = makeWorkingCard({
      id: '   ',
      workspace: 'static-placeholder',
      title: '只读静态占位节点',
      promptPreview: '无对应可聚焦会话的纯展示摘要',
      workingSinceAt: now - 30_000
    })

    const html = renderSubtaskTreeDrawer('chat:parent-root', [subBot, subWorkflow, staticRow], {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      collapsedDetailIds: new Set<string>(),
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })

    const rows = html.split('<div class="subtask-tree-row')
    assert.equal(rows.length, 4)

    // 1. 子 Bot 整块 .subtask-block 承载 data-subtask-open，且完整包裹首行与「任务：…」摘要正文
    const botRow = rows[1]
    const botBlockStart = botRow.indexOf('<div class="subtask-block is-clickable" role="button" tabindex="0" data-subtask-open="chat:sub-bot-coordbot"')
    const botPromptIdx = botRow.indexOf('同步新站雷达升级')
    assert.ok(botBlockStart >= 0, '子 Bot 整块 .subtask-block 必须挂载 data-subtask-open 与可点击语义')
    assert.ok(botPromptIdx > botBlockStart, '「任务：…」摘要正文必须位于可跳转 .subtask-block 内部')
    assert.equal(botRow.includes('<div class="subtask-tree-main has-steps-hit" role="button"'), false, '不再把点击热区局限在首行 .subtask-tree-main')

    // 2. 子 Workflow 整块 .subtask-block 包裹步骤列表与摘要，且内部「2/2」按钮保持独立 data-action="toggle-subtask-detail"
    const wfRow = rows[2]
    assert.ok(wfRow.includes('<div class="subtask-block is-clickable" role="button" tabindex="0" data-subtask-open="chat:sub-wf-release"'))
    assert.ok(wfRow.includes('data-action="toggle-subtask-detail" data-id="chat:sub-wf-release"'))
    assert.ok(wfRow.includes('class="subtask-detail-panel"'))

    // 3. 静态无目标节点绝不渲染 is-clickable / data-subtask-open / role="button" / tabindex
    const staticHtml = rows[3]
    assert.ok(staticHtml.includes('<div class="subtask-block">'))
    assert.equal(staticHtml.includes('subtask-block is-clickable'), false)
    assert.equal(staticHtml.includes('data-subtask-open'), false)
    assert.equal(staticHtml.includes('role="button"'), false)
    assert.equal(staticHtml.includes('tabindex="0"'), false)
  })

  test('v0.10.20 多级子树逐层展开与收起：中间层 Bot 真正隐藏/展开下级 Worker，收起态展示汇总与流光接力，严禁伪详情按钮，支持 4 层独立保态与过滤自动展开', () => {
    const now = 1_797_835_304_000
    const rootCard = makeWorkingCard({
      id: 'chat:root',
      isBotChat: true,
      botName: 'Coordinator',
      title: '为所有Bot添加派活规则，禁止直派主聊天',
      waitingForChildren: true,
      rawState: 'done',
      activeChildCount: 5,
      childSessionIds: ['chat:mid-a', 'chat:mid-b'],
      workingSinceAt: now - 30 * 60_000
    })
    const midA = makeWorkingCard({
      id: 'chat:mid-a',
      parentSessionId: 'chat:root',
      isBotChat: true,
      botName: '执行助手',
      workspace: 'Bots',
      title: '为所有Bot添加派活规则，禁止直派主聊天',
      promptPreview: '为所有Bot添加派活规则，禁止直派主聊天',
      waitingForChildren: true,
      rawState: 'done',
      activeChildCount: 3,
      childSessionIds: ['chat:mid-a1', 'chat:leaf-a2'],
      workingSinceAt: now - 23 * 60_000
    })
    const midA1 = makeWorkingCard({
      id: 'chat:mid-a1',
      parentSessionId: 'chat:mid-a',
      isBotChat: true,
      botName: 'RegionSubBot',
      workspace: 'Bots',
      title: '子区调度',
      waitingForChildren: true,
      rawState: 'done',
      activeChildCount: 1,
      childSessionIds: ['chat:leaf-a1a'],
      workingSinceAt: now - 15 * 60_000
    })
    const leafA1a = makeWorkingCard({
      id: 'chat:leaf-a1a',
      parentSessionId: 'chat:mid-a1',
      workspace: 'cpj-w1-region4',
      title: 'cpj-w1-region4',
      promptPreview: '执行 region4 深度校验',
      workingSinceAt: now - 12 * 60_000
    })
    const leafA2 = makeWorkingCard({
      id: 'chat:leaf-a2',
      parentSessionId: 'chat:mid-a',
      workspace: 'cpj-w1-region1',
      title: 'cpj-w1-region1',
      promptPreview: 'cpj-w1-region1: 检查多区内容质量并输出清单',
      workingSinceAt: now - 20 * 60_000
    })
    const midB = makeWorkingCard({
      id: 'chat:mid-b',
      parentSessionId: 'chat:root',
      isBotChat: true,
      botName: 'ReviewBot',
      workspace: 'Bots',
      title: '质量抽检',
      waitingForChildren: true,
      rawState: 'done',
      activeChildCount: 1,
      childSessionIds: ['chat:leaf-b1'],
      workingSinceAt: now - 10 * 60_000
    })
    const leafB1 = makeWorkingCard({
      id: 'chat:leaf-b1',
      parentSessionId: 'chat:mid-b',
      workspace: 'lookdown',
      title: 'lookdown',
      workingSinceAt: now - 8 * 60_000
    })

    const { tree, allCards } = makeTestExecutionTree([
      {
        card: rootCard,
        children: [
          {
            card: midA,
            children: [
              {
                card: midA1,
                children: [{ card: leafA1a }]
              },
              { card: leafA2 }
            ]
          },
          {
            card: midB,
            children: [{ card: leafB1 }]
          }
        ]
      }
    ])
    const summary = buildRunningHierarchy(tree, allCards, { locale: 'zh' })
    const g = summary.groups[0]
    assert.ok(g && g.childNodes && g.childNodes.length === 6)

    // 1. 默认全展开：中间层节点渲染专属子树折叠按钮（toggle-working-children），严禁渲染伪详情按钮；无步骤叶子不渲染任何折叠箭头
    const collapsedParents = new Set<string>()
    const filterCollapsedParents = new Set<string>()
    for (const locale of ['zh', 'en'] as const) {
      const htmlAllOpen = renderSubtaskTreeDrawer(rootCard.id, g.children, {
        currentId: leafA1a.id,
        compact: false,
        now,
        locale,
        collapsedParentIds: collapsedParents,
        filterCollapsedParentIds: filterCollapsedParents,
        childNodes: g.childNodes,
        isBusy: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: (c) => c.id === leafA1a.id
      })
      assert.equal(RAW_KEY_PATTERN.test(htmlAllOpen), false, `no raw i18n keys in ${locale}`)
      assert.ok(htmlAllOpen.includes('data-action="toggle-working-children" data-id="chat:mid-a"'))
      assert.ok(htmlAllOpen.includes('data-action="toggle-working-children" data-id="chat:mid-a1"'))
      assert.ok(htmlAllOpen.includes('data-action="toggle-working-children" data-id="chat:mid-b"'))
      assert.equal(htmlAllOpen.includes('toggle-subtask-detail'), false, '无步骤叶子与中间层均不得渲染伪详情按钮')
      assert.equal(htmlAllOpen.includes('>详情</span>'), false)
      assert.ok(htmlAllOpen.includes(locale === 'zh' ? '3 子任务' : '3 sub'))
      assert.ok(htmlAllOpen.includes('data-subtask-open="chat:leaf-a1a"'))
      assert.ok(htmlAllOpen.includes('data-subtask-open="chat:leaf-a2"'))
      assert.ok(htmlAllOpen.includes('data-subtask-open="chat:leaf-b1"'))
    }

    // 2. 先收起 L3 (mid-a1)：仅隐藏 leaf-a1a，同级 leaf-a2 与 mid-b/leaf-b1 保持可见，mid-a1 展示收起汇总并接力流光
    collapsedParents.add('chat:mid-a1')
    const htmlMidA1Collapsed = renderSubtaskTreeDrawer(rootCard.id, g.children, {
      currentId: leafA1a.id,
      compact: false,
      now,
      locale: 'zh',
      collapsedParentIds: collapsedParents,
      filterCollapsedParentIds: filterCollapsedParents,
      childNodes: g.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === leafA1a.id
    })
    assert.equal(htmlMidA1Collapsed.includes('data-subtask-open="chat:leaf-a1a"'), false, '收起 mid-a1 必须隐藏其下级 leaf-a1a')
    assert.ok(htmlMidA1Collapsed.includes('data-subtask-open="chat:mid-a1"'))
    assert.ok(htmlMidA1Collapsed.includes('data-subtask-open="chat:leaf-a2"'), '同级兄弟 leaf-a2 不受影响')
    assert.ok(htmlMidA1Collapsed.includes('data-subtask-open="chat:mid-b"'), '兄弟分支 mid-b 不受影响')
    assert.ok(htmlMidA1Collapsed.includes('data-subtask-open="chat:leaf-b1"'))
    assert.ok(htmlMidA1Collapsed.includes('is-subtree-collapsed'))
    assert.ok(htmlMidA1Collapsed.includes('data-subtask-expanded="false"'))
    assert.ok(htmlMidA1Collapsed.includes('1 运行中'), '收起态显示清晰的运行中汇总')
    const midA1Row = htmlMidA1Collapsed.split('<div class="subtask-tree-row').find((r) => r.includes('data-subtask-open="chat:mid-a1"'))!
    assert.ok(midA1Row.includes('data-subtask-sheen="1"'), '收起包含运行中后代的子树时流光接力包裹可见节点')
    assert.ok(midA1Row.includes('subtask-dot is-running'), '收起包含运行中后代的子树时不丢运行指示点')
    assert.ok(midA1Row.includes('含当前对话'), '收起包含当前聚焦会话时在无障碍提示中标明')

    // 3. 再收起 L2 (mid-a)：隐藏 mid-a1、leaf-a1a、leaf-a2 整棵子树，mid-b 分支不受影响
    collapsedParents.add('chat:mid-a')
    const htmlMidACollapsed = renderSubtaskTreeDrawer(rootCard.id, g.children, {
      currentId: leafA1a.id,
      compact: false,
      now,
      locale: 'zh',
      collapsedParentIds: collapsedParents,
      filterCollapsedParentIds: filterCollapsedParents,
      childNodes: g.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === leafA1a.id
    })
    assert.equal(htmlMidACollapsed.includes('data-subtask-open="chat:mid-a1"'), false)
    assert.equal(htmlMidACollapsed.includes('data-subtask-open="chat:leaf-a1a"'), false)
    assert.equal(htmlMidACollapsed.includes('data-subtask-open="chat:leaf-a2"'), false)
    assert.ok(htmlMidACollapsed.includes('data-subtask-open="chat:mid-a"'))
    assert.ok(htmlMidACollapsed.includes('data-subtask-open="chat:mid-b"'))
    assert.ok(htmlMidACollapsed.includes('data-subtask-open="chat:leaf-b1"'))
    assert.ok(htmlMidACollapsed.includes('2 运行中 · 1 等下级'), 'L2 收起汇总覆盖整棵后代子树（2 运行中 + 1 等下级）')

    // 4. 再展开 L2 (mid-a)：mid-a1 与 leaf-a2 恢复可见，且 L3 (mid-a1) 仍记住自己的收起态（leaf-a1a 仍隐藏）
    collapsedParents.delete('chat:mid-a')
    const htmlMidAReopened = renderSubtaskTreeDrawer(rootCard.id, g.children, {
      currentId: leafA1a.id,
      compact: false,
      now,
      locale: 'zh',
      collapsedParentIds: collapsedParents,
      filterCollapsedParentIds: filterCollapsedParents,
      animatingParentId: 'chat:mid-a',
      childNodes: g.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: (c) => c.id === leafA1a.id
    })
    assert.ok(htmlMidAReopened.includes('data-subtask-open="chat:mid-a1"'))
    assert.ok(htmlMidAReopened.includes('data-subtask-open="chat:leaf-a2"'))
    assert.equal(htmlMidAReopened.includes('data-subtask-open="chat:leaf-a1a"'), false, '展开上层父节点时必须保持下层 mid-a1 既有收起态')
    assert.ok(htmlMidAReopened.includes('is-subtree-entering'), '新展开的中间层子树携带轻量过渡动画类')

    // 5. 搜索/过滤命中（autoExpandForFilter=true）临时自动展开被手动收起的分支；退出过滤后保持原收起态
    const htmlAutoExpand = renderSubtaskTreeDrawer(rootCard.id, g.children, {
      currentId: null,
      compact: false,
      now,
      locale: 'zh',
      collapsedParentIds: collapsedParents,
      filterCollapsedParentIds: filterCollapsedParents,
      autoExpandForFilter: true,
      childNodes: g.childNodes,
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(htmlAutoExpand.includes('data-subtask-open="chat:leaf-a1a"'), '搜索命中后代时临时展开已手动收起的中间层')

    // 6. collectActiveWorkingParentIds 同时保留顶层与所有中间层活跃节点，离开 working 自动清理
    const liveParentIds = collectActiveWorkingParentIds(tree, allCards)
    assert.equal(liveParentIds.has('chat:root'), true)
    assert.equal(liveParentIds.has('chat:mid-a'), true)
    assert.equal(liveParentIds.has('chat:mid-a1'), true)
    assert.equal(pruneCollapsedWorkingParentIds(collapsedParents, liveParentIds), false, '活跃中间层收起态不得被误清理')
    assert.equal(collapsedParents.has('chat:mid-a1'), true)
    assert.equal(pruneCollapsedWorkingParentIds(collapsedParents, new Set(['chat:root'])), true, '离场中间层自动清理')
    assert.equal(collapsedParents.size, 0)
  })
})
