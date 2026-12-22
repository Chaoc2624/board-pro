// Pure ExecutionTree view adapter, split counts, and compact subtask tree rendering for the "Working" tab.
// Zero secondary tree construction, zero cycle breaking, zero `parentSessionId`/`childSessionIds` graph derivation:
// directly consumes `snapshot.workingTree` (`ExecutionTree`) produced by the Path B domain engine.
import type {
  BoardSnapshotCounts,
  ExecutionTree,
  ExecutionTreeNode,
  InterruptedChildRef,
  InterruptionKind,
  ReviewCard,
  SessionInterruption
} from '../protocol'
import { getLocale, interruptionLabel, localizeSentinelText, t, type Locale } from '../i18n/index'
import { inferDefaultBatchMode } from '../batchRelay'
import { isQuotaFailure } from '../quotaErrors'
import type { CardQuoteButtonState } from './cardOpenInteraction'
import {
  agentLabel,
  cleanCardPrompt,
  compactSnippet,
  esc,
  formatDuration,
  formatRelativeTime,
  normalizeId,
  renderCliSessionBadge,
  resolveWorkingDurationTier,
  stripLegacyTitlePrefix,
  summarizeTaskSteps,
  type WorkingDurationTier
} from './shared'

export type RunningViewMode = 'grouped' | 'flat'
export type RunningNodeHealth = 'running' | 'waiting' | 'interrupted'
export type RunningNodeRole = 'bot' | 'worker' | 'chat'

export const RUNNING_VIEW_MODE_PREF_KEY = 'running-view-mode-v1'
export const WORKING_COLLAPSED_PARENTS_PREF_KEY = 'working-collapsed-parents-v1'
export const MAX_PERSISTED_COLLAPSED_PARENTS = 64
export const WORKING_COLLAPSED_PROGRESS_PREF_KEY = 'working-collapsed-progress-v1'
export const MAX_PERSISTED_COLLAPSED_PROGRESS = 128

export interface RunningTreeHealth {
  /** 'healthy' = no interrupted nodes anywhere in the tree; 'degraded' = root or at least one descendant is interrupted. */
  status: 'healthy' | 'degraded'
  /** True when the top-level root card itself is abnormally interrupted while waiting on children. */
  rootInterrupted: boolean
  /** Count of descendants actively executing (`health === 'running'`). */
  activeRunningCount: number
  /** Count of descendants healthily waiting on children or cross-Bot collaboration (`health === 'waiting'`). */
  waitingCount: number
  /** Count of interrupted descendants (covers both `review`-bucket failed children and `working`-bucket interrupted intermediate nodes). */
  interruptedCount: number
  /** Maximum depth of the tree including root (1 = root only, 2 = 2 levels, 3 = 3 levels...). */
  maxDepth: number
}

export interface RunningSubtaskNode {
  card: ReviewCard
  /** Nesting depth inside the parent's drawer: 1 = direct child (L2), 2 = grandchild (L3), 3+ = deeper descendants (L4+). */
  depth: number
  /** Direct parent card ID within the group (root ID for depth=1, intermediate child ID for depth>=2). */
  parentId: string
  /** True when at least one visible nested descendant follows immediately under this node. */
  hasNestedChildren: boolean
  /** True when this child is abnormally interrupted / failed (NOT counted as running). */
  isFailed?: boolean
  /** Fine-grained self health state of this node. */
  health: RunningNodeHealth
  /** Semantic role of this node within the hierarchy. */
  role: RunningNodeRole
  /** Direct parent's concise display name for hover tooltips / lineage attribution. */
  parentDisplayName?: string
  /** True when at least one descendant strictly beneath this node is actively running (`health === 'running'`). */
  hasRunningDescendant?: boolean
  /** True when at least one descendant strictly beneath this node is interrupted. */
  hasInterruptedDescendant?: boolean
}

export interface RunningGroup {
  /** Top-level main task card (or orphan running subtask when its parent is not in `working`). */
  card: ReviewCard
  /** Deduplicated child workers belonging to this top-level task in stable DFS tree order (failed subtasks surfaced alongside running ones). */
  children: ReviewCard[]
  /** Tree metadata aligned 1:1 with `children` for multi-level drawer indentation. */
  childNodes?: RunningSubtaskNode[]
  /** Tree-level health summary across root + all visible descendants. */
  treeHealth: RunningTreeHealth
  /** Count of non-interrupted child subtasks in this group (excludes interrupted/failed subtasks). */
  runningChildCount?: number
  /** Count of interrupted/failed child subtasks attached to this group (includes interrupted intermediate nodes in `working`). */
  failedChildCount?: number
  /** True when `card` carries parent metadata whose parent session is not currently in `working`. */
  isOrphanSubtask: boolean
  /** True when search/workspace filtering matched child tasks so the drawer auto-expands to keep matches visible. */
  autoExpandForFilter: boolean
}

export interface RunningFlatItem {
  card: ReviewCard
  /** True when the card has an active parent card inside the `working` bucket. */
  hasActiveParent: boolean
  /** True for both active-parent subtasks and orphan subtasks. */
  isSubtask: boolean
  /** True when the card is a subtask whose parent is no longer in `working`. */
  isOrphanSubtask: boolean
  /** True when the card is an abnormally interrupted/failed child surfaced under an active parent. */
  isFailedSubtask?: boolean
  /** True when at least one descendant strictly beneath this node is actively running (`health === 'running'`). */
  hasRunningDescendant?: boolean
  /** Concise parent title for the flat-mode eyebrow (`↳ 子任务 · <parentShortTitle>`). */
  parentShortTitle: string | null
  /** Full parent title for tooltip display. */
  parentFullTitle: string | null
}

export interface RunningHierarchySummary {
  /** Top-level count (main tasks + orphan subtasks; excludes grouped child workers). Used for Tab badge & subbar. */
  mainCount: number
  /** Count of actively running subtasks grouped under active main tasks (strictly excludes failed subtasks). */
  subtaskCount: number
  /** Count of unacknowledged failed/interrupted subtasks surfaced under active main tasks. */
  failedSubtaskCount: number
  /** Total visible running tasks (`mainCount + subtaskCount`). */
  totalCount: number
  /** Grouped view items (main tasks first, orphan subtasks after, each preserving stable order). */
  groups: RunningGroup[]
  /** Flat view items in topological order (parents followed by their children; filtered to direct matches when filtering). */
  flatItems: RunningFlatItem[]
}

export interface BuildRunningHierarchyOptions {
  /** Set of card IDs directly matching the active search/workspace filter. */
  matchingIds?: ReadonlySet<string> | null
  /** True when a search query or non-default workspace filter is active. */
  isFiltered?: boolean
  locale?: Locale
}

/**
 * Resolves the authoritative interruption payload for display, respecting Path B's orthogonal
 * `health` axis (`health.kind !== 'ok' && health.hard`) as well as legacy `interruption` payloads.
 */
export function resolveCardInterruption(
  card: Pick<ReviewCard, 'rawState' | 'interruption' | 'health'>,
  locale: Locale = getLocale()
): SessionInterruption | null {
  if (card.health && card.health.kind !== 'ok') {
    if (!card.health.hard) return null
    if (card.interruption) return card.interruption
    return {
      kind: card.health.kind,
      label: card.health.label || interruptionLabel(card.health.kind, locale) || card.health.kind,
      ...(card.health.detail ? { detail: card.health.detail } : {})
    }
  }
  if (card.rawState !== 'working' && card.interruption) {
    return card.interruption
  }
  return null
}

/**
 * True when a card carries an unacknowledged hard interruption (via orthogonal `health.hard === true`
 * or non-working `interruption`), regardless of whether it currently sits in `working` or `review`.
 */
export function isCardHardInterrupted(
  card: Pick<ReviewCard, 'rawState' | 'interruption' | 'health'>
): boolean {
  if (card.health && card.health.kind !== 'ok') {
    return Boolean(card.health.hard)
  }
  return card.rawState !== 'working' && Boolean(card.interruption)
}

/**
 * Resolves a node's own health state regardless of whether it currently sits in `review` or `working`
 * (an intermediate Bot or root held in `working` by active descendants can still be hard-interrupted itself).
 */
export function resolveRunningNodeHealth(
  card: Pick<ReviewCard, 'rawState' | 'interruption' | 'health' | 'liveness' | 'workingPhase' | 'waitingForExternal' | 'waitingForChildren'>
): RunningNodeHealth {
  if (isCardHardInterrupted(card)) {
    return 'interrupted'
  }
  if (
    card.liveness === 'running_bg_tasks' ||
    card.liveness === 'waiting_external' ||
    card.workingPhase === 'waiting_children' ||
    card.waitingForExternal ||
    (card.waitingForChildren && card.rawState !== 'working')
  ) {
    return 'waiting'
  }
  return 'running'
}

export function resolveRunningNodeRole(
  card: Pick<ReviewCard, 'isBotChat' | 'resumeSwitch' | 'parentSessionId'>
): RunningNodeRole {
  if (card.isBotChat || card.resumeSwitch === 'native') {
    return 'bot'
  }
  if (card.resumeSwitch === 'worker' || Boolean(card.parentSessionId && !card.isBotChat)) {
    return 'worker'
  }
  return 'chat'
}

export function isFailedSubtaskCard(
  card: Pick<ReviewCard, 'bucket' | 'interruption' | 'health'> & Partial<Pick<ReviewCard, 'rawState'>>
): boolean {
  // Done / snoozed cards were already acknowledged by the user and must stay out of the live Working tree.
  if (card.bucket !== 'review' && card.bucket !== 'working') return false
  return isCardHardInterrupted({
    rawState: card.rawState ?? 'done',
    interruption: card.interruption,
    health: card.health
  })
}

export function computeRunningTreeHealth(
  rootCard: Pick<ReviewCard, 'rawState' | 'interruption' | 'health' | 'liveness' | 'workingPhase' | 'waitingForExternal' | 'waitingForChildren'>,
  childNodes: readonly Pick<RunningSubtaskNode, 'health' | 'depth'>[]
): RunningTreeHealth {
  const rootInterrupted = resolveRunningNodeHealth(rootCard) === 'interrupted'
  let activeRunningCount = 0
  let waitingCount = 0
  let interruptedCount = 0
  let maxDepth = 1
  for (const node of childNodes) {
    if (node.health === 'interrupted') interruptedCount += 1
    else if (node.health === 'waiting') waitingCount += 1
    else activeRunningCount += 1
    if (1 + node.depth > maxDepth) {
      maxDepth = 1 + node.depth
    }
  }
  return {
    status: rootInterrupted || interruptedCount > 0 ? 'degraded' : 'healthy',
    rootInterrupted,
    activeRunningCount,
    waitingCount,
    interruptedCount,
    maxDepth
  }
}

export function formatTreeHealthSummary(
  treeHealth: RunningTreeHealth,
  locale: Locale = getLocale(),
  opts?: { includePrefix?: boolean }
): string {
  const parts: string[] = []
  if (treeHealth.activeRunningCount > 0) {
    parts.push(t('card.treeHealth.running', { count: treeHealth.activeRunningCount }, locale))
  }
  if (treeHealth.waitingCount > 0) {
    parts.push(t('card.treeHealth.waiting', { count: treeHealth.waitingCount }, locale))
  }
  if (treeHealth.interruptedCount > 0) {
    parts.push(`⚠ ${t('card.treeHealth.failed', { count: treeHealth.interruptedCount }, locale)}`)
  }
  if (opts?.includePrefix) {
    const prefix = t('card.subtasksChip', undefined, locale)
    return parts.length > 0 ? `${prefix} · ${parts.join(' · ')}` : prefix
  }
  return parts.join(' · ')
}

export function renderTreeHealthChipInner(
  treeHealth: RunningTreeHealth,
  opts?: { hasCurrentChild?: boolean; locale?: Locale }
): string {
  const locale = opts?.locale ?? getLocale()
  const prefix = esc(t('card.subtasksChip', undefined, locale))
  const normalParts: string[] = []
  if (treeHealth.activeRunningCount > 0) {
    normalParts.push(t('card.treeHealth.running', { count: treeHealth.activeRunningCount }, locale))
  }
  if (treeHealth.waitingCount > 0) {
    normalParts.push(t('card.treeHealth.waiting', { count: treeHealth.waitingCount }, locale))
  }
  const normalHtml =
    normalParts.length > 0
      ? `<span class="subtasks-health-label">${prefix} · ${esc(normalParts.join(' · '))}</span>`
      : `<span class="subtasks-health-label">${prefix}</span>`
  const failedHtml =
    treeHealth.interruptedCount > 0
      ? `<span class="subtasks-failed-pill">· ⚠ ${esc(t('card.treeHealth.failed', { count: treeHealth.interruptedCount }, locale))}</span>`
      : ''
  return `${normalHtml}${failedHtml}`
}

export function shortSubtaskInterruptionLabel(kind: InterruptionKind, locale: Locale = getLocale()): string {
  switch (kind) {
    case 'quota':
      return t('card.subtaskBadge.quota', undefined, locale)
    case 'network':
      return t('card.subtaskBadge.network', undefined, locale)
    case 'cancelled':
      return t('card.subtaskBadge.stopped', undefined, locale)
    case 'stalled':
      return t('card.subtaskBadge.stalled', undefined, locale)
    case 'failed':
    default:
      return t('card.subtaskBadge.failed', undefined, locale)
  }
}

const SENTINEL_TITLES = new Set([
  '未命名对话',
  'untitled chat',
  '主聊天',
  'home chat',
  '独立会话',
  'standalone session',
  '未命名任务',
  'untitled task'
])

const SENTINEL_WORKSPACES = new Set([
  '未分组工作区',
  'ungrouped workspace',
  '未分组项目',
  'ungrouped project',
  'bots',
  '工作区',
  'workspace'
])

const GENERIC_WORKSPACE_RE = /^(?:main|master|dev|develop|trunk|default|workspace|root)$/i
const DIRTY_PROMPT_LEAD_RE =
  /^(?:you are working inside orca|worker stopped on an error\b|[-─—–━\s]*from:|(?:read|open|check|inspect|run|edit|update|view|review|load|parse|execute|follow|please read)\s+(?:\/|~\/|\.\.?\/|[a-z]:\\|[\w.-]+\/[\w.-]+))/i
const NOISY_WORKER_ERROR_PROMPT_RE = /^(?:worker stopped on an error\b|[-─—–━\s]*from:)/i
const ABS_OR_HOME_PATH_RE =
  /(?:^|\s)(?:\/(?:Users|home|var|tmp|opt|etc|Volumes|Applications|Library)\/|~\/|[A-Za-z]:\\)/
const SKILL_OR_SYSTEM_PATH_RE = /(?:SKILL\.md|AGENTS\.md|\.gemini\/|orca-sessions\/|worktrees?\/)/i

export function normalizeRunningViewMode(raw: unknown): RunningViewMode {
  return raw === 'flat' ? 'flat' : 'grouped'
}

/**
 * Parses persisted manually-collapsed parent IDs for the "Working" tab.
 * Fresh upgrades with no stored preference default to an empty set (= all parents expanded by default).
 */
export function normalizeCollapsedWorkingParentIds(raw: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    out.add(trimmed)
    if (out.size >= MAX_PERSISTED_COLLAPSED_PARENTS) break
  }
  return out
}

export function serializeCollapsedWorkingParentIds(collapsedIds: ReadonlySet<string>): string[] {
  const list = [...collapsedIds].filter((id) => typeof id === 'string' && id.trim().length > 0)
  if (list.length <= MAX_PERSISTED_COLLAPSED_PARENTS) return list
  return list.slice(list.length - MAX_PERSISTED_COLLAPSED_PARENTS)
}

/**
 * Collects every active session ID (both top-level roots and nested intermediate parents)
 * present in the Working tab so collapsed parent state stays intact across 1s polls and
 * is pruned cleanly once a session leaves Working.
 */
export function collectActiveWorkingParentIds(
  workingTree: ExecutionTree | null | undefined,
  fallbackCards?: readonly ReviewCard[]
): Set<string> {
  const activeIds = new Set<string>()
  if (workingTree && workingTree.nodesById) {
    for (const id of Object.keys(workingTree.nodesById)) {
      if (id) activeIds.add(id)
    }
  }
  for (const card of fallbackCards ?? []) {
    if (card?.id && card.bucket === 'working') {
      activeIds.add(card.id)
    }
  }
  return activeIds
}

/**
 * Drops collapsed-parent entries whose sessions are no longer active in the `working` bucket
 * so persisted UI preferences stay tiny and never accumulate finished sessions.
 */
export function pruneCollapsedWorkingParentIds(
  collapsedIds: Set<string>,
  activeWorkingIds: ReadonlySet<string>
): boolean {
  if (collapsedIds.size === 0) return false
  let changed = false
  for (const id of [...collapsedIds]) {
    if (!activeWorkingIds.has(id)) {
      collapsedIds.delete(id)
      changed = true
    }
  }
  return changed
}

/**
 * Parent subtask drawers default to EXPANDED unless manually collapsed by the user.
 * When search/workspace filtering matches child tasks (`autoExpandForFilter`), the drawer opens
 * automatically even if the parent was manually collapsed in normal view.
 */
export function isWorkingGroupExpanded(
  parentId: string,
  autoExpandForFilter: boolean,
  collapsedIds: ReadonlySet<string>,
  filterCollapsedIds: ReadonlySet<string>
): boolean {
  if (autoExpandForFilter) {
    return !filterCollapsedIds.has(parentId)
  }
  return !collapsedIds.has(parentId)
}

export function toggleWorkingGroupExpanded(
  parentId: string,
  autoExpandForFilter: boolean,
  collapsedIds: Set<string>,
  filterCollapsedIds: Set<string>
): boolean {
  if (autoExpandForFilter) {
    if (filterCollapsedIds.has(parentId)) {
      filterCollapsedIds.delete(parentId)
      return true
    }
    filterCollapsedIds.add(parentId)
    return false
  }
  if (collapsedIds.has(parentId)) {
    collapsedIds.delete(parentId)
    return true
  }
  collapsedIds.add(parentId)
  return false
}

/**
 * Parses persisted manually-collapsed progress/detail card IDs for the "Working" tab
 * (shared across main-task step checklists and grouped/flat subtask progress/detail panels).
 * Fresh upgrades default to an empty set (= all working progress/detail panels expanded by default).
 */
export function normalizeCollapsedWorkingProgressIds(raw: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    out.add(trimmed)
    if (out.size >= MAX_PERSISTED_COLLAPSED_PROGRESS) break
  }
  return out
}

export function serializeCollapsedWorkingProgressIds(collapsedIds: ReadonlySet<string>): string[] {
  const list = [...collapsedIds].filter((id) => typeof id === 'string' && id.trim().length > 0)
  if (list.length <= MAX_PERSISTED_COLLAPSED_PROGRESS) return list
  return list.slice(list.length - MAX_PERSISTED_COLLAPSED_PROGRESS)
}

/**
 * Collects all session IDs currently surfaced in the "Working" tab directly from `ExecutionTree`
 * (working nodes + read-only `interruptedChildRefs`). Zero secondary graph traversal on cards.
 */
export function collectActiveWorkingProgressIds(
  workingTree: ExecutionTree | null | undefined,
  fallbackCards?: readonly ReviewCard[]
): Set<string> {
  const activeIds = new Set<string>()
  if (workingTree && workingTree.nodesById) {
    for (const [id, node] of Object.entries(workingTree.nodesById)) {
      if (id) activeIds.add(id)
      for (const ref of node.interruptedChildRefs ?? []) {
        if (ref?.sessionId) activeIds.add(ref.sessionId)
      }
    }
    return activeIds
  }
  for (const card of fallbackCards ?? []) {
    if (card?.id && card.bucket === 'working') {
      activeIds.add(card.id)
    }
  }
  return activeIds
}

/**
 * Drops collapsed progress/detail entries whose sessions are no longer active in the "Working" tab
 * so persisted UI preferences stay tiny and never accumulate finished sessions.
 */
export function pruneCollapsedWorkingProgressIds(
  collapsedIds: Set<string>,
  activeWorkingIds: ReadonlySet<string>,
  removedOut?: string[]
): boolean {
  if (collapsedIds.size === 0) return false
  let changed = false
  for (const id of [...collapsedIds]) {
    if (!activeWorkingIds.has(id)) {
      collapsedIds.delete(id)
      removedOut?.push(id)
      changed = true
    }
  }
  return changed
}

/**
 * Working subtask progress/detail panels default to EXPANDED unless manually collapsed by the user.
 */
export function isWorkingSubtaskDetailExpanded(
  cardId: string,
  collapsedIds?: ReadonlySet<string>
): boolean {
  return !collapsedIds?.has(cardId)
}

/**
 * Toggles a working subtask's progress/detail panel against `collapsedIds` (default-expanded semantics).
 * Returns the new expanded state (`false` when manually collapsed, `true` when restored to expanded).
 */
export function toggleWorkingSubtaskDetailExpanded(
  cardId: string,
  collapsedIds: Set<string>
): boolean {
  if (collapsedIds.has(cardId)) {
    collapsedIds.delete(cardId)
    return true
  }
  collapsedIds.add(cardId)
  return false
}

export interface ActiveChildHighlightInfo {
  childId: string
  childName: string
  tooltip: string
}

/**
 * Resolves whether `parentId` owns the currently focused conversation as one of its descendants
 * (direct child or multi-level nested descendant). Strictly returns `null` when the parent itself
 * is currently focused so parent-direct strong highlight (`is-current`) never collides with subtle
 * active-child parent highlight.
 */
export function resolveActiveChildHighlight(
  parentId: string,
  descendants: readonly ReviewCard[],
  currentId: string | null,
  opts?: {
    focusedSessionId?: string | null
    locale?: Locale
  }
): ActiveChildHighlightInfo | null {
  if (descendants.length === 0) return null
  const parentNorm = normalizeId(parentId)
  const curNorm = normalizeId(currentId)
  const focusNorm = normalizeId(opts?.focusedSessionId)
  if (!curNorm && !focusNorm) return null

  if (
    (currentId && currentId === parentId) ||
    (curNorm && parentNorm && curNorm === parentNorm) ||
    (!curNorm && focusNorm && parentNorm && focusNorm === parentNorm)
  ) {
    return null
  }

  const targetNorm = curNorm || focusNorm
  const matched = descendants.find((ch) => {
    if (currentId && ch.id === currentId) return true
    const chNorm = normalizeId(ch.id)
    if (targetNorm && chNorm && chNorm === targetNorm) return true
    if (ch.itemChatId && targetNorm && normalizeId(ch.itemChatId) === targetNorm) return true
    return false
  })
  if (!matched) return null

  const locale = opts?.locale ?? getLocale()
  const childName = resolveSubtaskDisplayName(matched, locale)
  return {
    childId: matched.id,
    childName,
    tooltip: t('card.badge.activeChildTitle', { name: childName }, locale)
  }
}

/**
 * Computes subtle active-child highlight metadata for every ancestor card inside a running hierarchy
 * (covers both top-level root parents and intermediate multi-level parents for flat view).
 */
export function buildActiveChildHighlightByParentId(
  summary: Pick<RunningHierarchySummary, 'groups'>,
  currentId: string | null,
  opts?: {
    focusedSessionId?: string | null
    locale?: Locale
  }
): Map<string, ActiveChildHighlightInfo> {
  const result = new Map<string, ActiveChildHighlightInfo>()
  const curNorm = normalizeId(currentId)
  const focusNorm = normalizeId(opts?.focusedSessionId)
  if (!curNorm && !focusNorm) return result

  for (const g of summary.groups) {
    const rootHighlight = resolveActiveChildHighlight(g.card.id, g.children, currentId, opts)
    if (!rootHighlight) continue
    result.set(g.card.id, rootHighlight)

    // Walk intermediate ancestors (e.g. A -> B -> C where C is active) so flat-mode intermediate parents also get the hint.
    const nodes = g.childNodes ?? []
    if (nodes.length === 0) continue
    const parentByChildId = new Map<string, string>()
    for (const node of nodes) {
      if (node.card.id && node.parentId) {
        parentByChildId.set(node.card.id, node.parentId)
      }
    }
    const visited = new Set<string>([rootHighlight.childId])
    let curParent = parentByChildId.get(rootHighlight.childId)
    while (curParent && !visited.has(curParent)) {
      visited.add(curParent)
      if (curParent !== g.card.id && !result.has(curParent)) {
        result.set(curParent, rootHighlight)
      }
      curParent = parentByChildId.get(curParent)
    }
  }

  return result
}

export function renderActiveChildBadge(
  info: ActiveChildHighlightInfo | null | undefined,
  locale: Locale = getLocale()
): string {
  if (!info) return ''
  return `<span class="badge card-child-current-badge" title="${esc(info.tooltip)}"><i class="dot" aria-hidden="true"></i><span>${esc(t('card.badge.activeChild', undefined, locale))}</span></span>`
}

export function isDirtyPromptTitle(raw: string | undefined | null): boolean {
  const s = (raw || '').trim()
  if (!s) return true
  if (SENTINEL_TITLES.has(s.toLowerCase())) return true
  if (/[\r\n]/.test(s)) return true
  if (DIRTY_PROMPT_LEAD_RE.test(s)) return true
  if (ABS_OR_HOME_PATH_RE.test(s)) return true
  if (SKILL_OR_SYSTEM_PATH_RE.test(s)) return true
  // Long raw instruction sentences containing path-like tokens are prompt leaks rather than clean task names.
  if (s.length > 72 && /(?:\/[\w.-]+\/|\.(?:md|ts|tsx|js|json|yaml|yml)\b)/i.test(s)) return true
  return false
}

function isCleanWorkspaceName(raw: string | undefined | null): boolean {
  const s = (raw || '').trim()
  if (!s || s.length > 64) return false
  if (SENTINEL_WORKSPACES.has(s.toLowerCase())) return false
  if (/[\\/]/.test(s)) return false
  return true
}

function cleanSemanticTitle(raw: string | undefined | null, locale: Locale): string {
  const stripped = stripLegacyTitlePrefix(raw || '')
  const localized = localizeSentinelText(stripped, locale).trim()
  return localized
}

/**
 * Extracts a clean, concise display name for a running subtask row.
 * Prefers specific workspace names (e.g. `halo-web-upgrade`, `halo-ios-native`) so long raw prompt paths
 * like `Read /Users/.../SKILL.md` never pollute the compact tree row.
 */
export function resolveSubtaskDisplayName(
  card: Pick<ReviewCard, 'workspace' | 'title' | 'agent' | 'botName' | 'isBotChat'>,
  locale: Locale = getLocale()
): string {
  const ws = (card.workspace || '').trim()
  const wsClean = isCleanWorkspaceName(ws)
  const wsSpecific = wsClean && !GENERIC_WORKSPACE_RE.test(ws)

  if (wsSpecific) {
    return compactSnippet(localizeSentinelText(ws, locale) || ws, 40)
  }

  const semanticTitle = cleanSemanticTitle(card.title, locale)
  if (semanticTitle && !isDirtyPromptTitle(semanticTitle)) {
    return compactSnippet(semanticTitle, 36)
  }

  if (wsClean) {
    return compactSnippet(localizeSentinelText(ws, locale) || ws, 40)
  }

  if (card.isBotChat && card.botName?.trim()) {
    return compactSnippet(card.botName.trim(), 36)
  }

  const fallbackAgent = agentLabel(card.agent, locale)
  if (fallbackAgent) {
    return fallbackAgent
  }

  return t('card.badge.subtask', undefined, locale)
}

/**
 * Optional clean secondary subtitle for a subtask row (only shown when the card also has a clean,
 * non-redundant semantic title; dirty path prompts are strictly suppressed).
 * For cross-Bot handoff rows whose title starts with `<parentBotName>: `, strips that redundant prefix.
 */
export function resolveSubtaskSecondaryLabel(
  card: Pick<ReviewCard, 'workspace' | 'title' | 'agent' | 'isBotChat' | 'botName'>,
  primaryName: string,
  locale: Locale = getLocale(),
  parentBotName?: string
): string {
  let semanticTitle = cleanSemanticTitle(card.title, locale)
  if (!semanticTitle || isDirtyPromptTitle(semanticTitle)) return ''
  const cleanParentBot = (parentBotName || '').trim()
  if (card.isBotChat && cleanParentBot) {
    const lowerTitle = semanticTitle.toLowerCase()
    const lowerBot = cleanParentBot.toLowerCase()
    if (lowerTitle.startsWith(`${lowerBot}:`) || lowerTitle.startsWith(`${lowerBot}：`)) {
      const trimmed = semanticTitle.slice(cleanParentBot.length + 1).trim()
      if (trimmed) semanticTitle = trimmed
    }
  }
  const normPrimary = primaryName.trim().toLowerCase()
  const normTitle = semanticTitle.trim().toLowerCase()
  if (normTitle === normPrimary) return ''
  if (normTitle === agentLabel(card.agent, locale).trim().toLowerCase()) return ''
  return compactSnippet(semanticTitle, 44)
}

/**
 * Resolves a concise parent task title for flat-mode subtask attribution eyebrows.
 */
export function resolveParentShortTitle(
  parentCard: Pick<ReviewCard, 'title' | 'workspace' | 'botName' | 'isBotChat'> | null | undefined,
  fallbackTitle: string | undefined,
  locale: Locale = getLocale()
): { shortTitle: string | null; fullTitle: string | null } {
  let full = ''
  if (parentCard) {
    const cleanTitle = cleanSemanticTitle(parentCard.title, locale)
    if (cleanTitle && !isDirtyPromptTitle(cleanTitle)) {
      full = cleanTitle
    } else if (parentCard.isBotChat && parentCard.botName?.trim()) {
      full = parentCard.botName.trim()
    } else if (isCleanWorkspaceName(parentCard.workspace)) {
      full = localizeSentinelText(parentCard.workspace, locale) || parentCard.workspace
    } else if (cleanTitle) {
      full = cleanTitle
    }
  }
  if (!full && fallbackTitle?.trim()) {
    const cleanFallback = cleanSemanticTitle(fallbackTitle, locale)
    full = cleanFallback || fallbackTitle.trim()
  }
  if (!full) {
    return { shortTitle: null, fullTitle: null }
  }
  return {
    shortTitle: compactSnippet(full, 28),
    fullTitle: full
  }
}

function makeFallbackWorkingCardFromNode(node: ExecutionTreeNode, locale: Locale): ReviewCard {
  const s = node.card.session
  const health = s.health
  const interruption: SessionInterruption | undefined =
    health.kind !== 'ok' && health.hard
      ? {
          kind: health.kind,
          label: health.label || interruptionLabel(health.kind, locale) || health.kind,
          ...(health.detail ? { detail: health.detail } : {})
        }
      : undefined
  return {
    id: s.id,
    cardType: 'session',
    kind: s.kind,
    agent: s.agent,
    rawState: s.rawState === 'unknown' ? 'done' : s.rawState,
    bucket: 'working',
    liveness: s.liveness,
    health: s.health,
    ...(node.interruptedChildRefs.length > 0 ? { interruptedChildRefs: node.interruptedChildRefs } : {}),
    needsDecision: node.card.needsDecision,
    activeChildCount: Math.max(s.ownActiveChildCount, s.activeBgTaskCount, s.subtreeStats.running),
    waitingForChildren: s.liveness === 'running_bg_tasks' || s.liveness === 'waiting_external',
    ...(s.liveness === 'waiting_external' ? { waitingForExternal: true } : {}),
    ...(node.parentId ? { parentSessionId: node.parentId } : {}),
    ...(s.orphanParentLabel ? { parentSessionTitle: s.orphanParentLabel } : {}),
    ...(node.childIds.length > 0 ? { childSessionIds: [...node.childIds] } : {}),
    ...(interruption ? { interruption } : {}),
    worktreeId: s.worktreeId ?? '',
    workspace: s.workspace,
    repo: s.repo ?? '',
    paneKey: s.paneKey ?? '',
    ...(s.isBotChat ? { isBotChat: true } : {}),
    ...(s.isHomeChat ? { isHomeChat: true } : {}),
    ...(s.botName ? { botName: s.botName } : {}),
    title: s.title,
    replyPreview: s.reply ?? '',
    ...(s.prompt ? { promptPreview: s.prompt } : {}),
    updatedAt: s.updatedAt,
    workingSinceAt: s.workingSinceAt,
    reviewSinceAt: s.reviewSinceAt,
    completedAt: s.completedAt
  }
}

function makeReadOnlyCardFromInterruptedRef(
  ref: InterruptedChildRef,
  parentId: string,
  parentCard: ReviewCard | undefined,
  locale: Locale
): ReviewCard {
  const health = ref.health
  const interruption: SessionInterruption | undefined =
    health.kind !== 'ok'
      ? {
          kind: health.kind,
          label: health.label || interruptionLabel(health.kind, locale) || health.kind,
          ...(health.detail ? { detail: health.detail } : {})
        }
      : undefined
  return {
    id: ref.sessionId,
    cardType: 'session',
    kind: 'chat',
    agent: ref.agent,
    rawState: 'done',
    // Strictly preserves the child's real bucket (`review`) — never mutates ownership.
    bucket: 'review',
    liveness: 'idle',
    health,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    parentSessionId: parentId,
    ...(parentCard ? { parentSessionTitle: parentCard.botName || parentCard.title || parentCard.workspace } : {}),
    ...(interruption ? { interruption } : {}),
    worktreeId: parentCard?.worktreeId ?? '',
    workspace: ref.botName || parentCard?.workspace || '',
    repo: parentCard?.repo ?? '',
    paneKey: '',
    ...(ref.botName ? { isBotChat: true, botName: ref.botName } : {}),
    title: ref.title,
    replyPreview: health.kind !== 'ok' ? (health.detail ?? '') : '',
    updatedAt: ref.updatedAt,
    reviewSinceAt: ref.updatedAt,
    completedAt: null
  }
}

/**
 * Pure UI view adapter over the Path B domain engine's single-source-of-truth `ExecutionTree`.
 * Guarantees:
 * - Zero secondary tree construction, zero cycle breaking, zero `parentSessionId`/`childSessionIds` graph derivation.
 * - Directly traverses `workingTree.roots`, `workingTree.nodesById`, `workingTree.orphanRoots`, and `interruptedChildRefs`.
 * - Preserves authoritative counts: `mainCount + subtaskCount === totalCount` (`workingRoots + workingSubtasks === workingTotal`).
 * - Surfaces `interruptedChildRefs` (read-only references to `review`-bucket hard-interrupted children) inside parent drawers
 *   without altering their real bucket or inflating active `subtaskCount`.
 * - Under search/workspace filtering, retains parent groups whose children match and marks them `autoExpandForFilter`.
 */
export function buildRunningHierarchy(
  workingTree: ExecutionTree | null | undefined,
  allCards: readonly ReviewCard[],
  opts: BuildRunningHierarchyOptions = {}
): RunningHierarchySummary {
  const locale = opts.locale ?? getLocale()
  const cardById = new Map<string, ReviewCard>()
  for (const card of allCards) {
    if (card?.id && !cardById.has(card.id)) {
      cardById.set(card.id, card)
    }
  }

  const isFiltered = Boolean(opts.isFiltered && opts.matchingIds)
  const matchingIds = opts.matchingIds ?? null

  // Graceful fallback when hydrating a legacy view cache lacking `workingTree`:
  // render flat roots directly without running any secondary tree construction.
  if (!workingTree || !workingTree.nodesById) {
    const workingCards: ReviewCard[] = []
    const seen = new Set<string>()
    for (const card of allCards) {
      if (!card?.id || card.bucket !== 'working' || seen.has(card.id)) continue
      seen.add(card.id)
      if (isFiltered && matchingIds && !matchingIds.has(card.id)) continue
      workingCards.push(card)
    }
    const groups: RunningGroup[] = workingCards.map((card) => {
      const treeHealth = computeRunningTreeHealth(card, [])
      return {
        card,
        children: [],
        childNodes: [],
        treeHealth,
        runningChildCount: 0,
        failedChildCount: 0,
        isOrphanSubtask: false,
        autoExpandForFilter: false
      }
    })
    const flatItems: RunningFlatItem[] = workingCards.map((card) => ({
      card,
      hasActiveParent: false,
      isSubtask: false,
      isOrphanSubtask: false,
      parentShortTitle: null,
      parentFullTitle: null
    }))
    return {
      mainCount: groups.length,
      subtaskCount: 0,
      failedSubtaskCount: 0,
      totalCount: groups.length,
      groups,
      flatItems
    }
  }

  const orphanRootSet = new Set<string>(workingTree.orphanRoots ?? [])
  const resolvedCardById = new Map<string, ReviewCard>()
  const getWorkingCard = (node: ExecutionTreeNode): ReviewCard => {
    const cached = resolvedCardById.get(node.sessionId)
    if (cached) return cached
    const live = cardById.get(node.sessionId) ?? makeFallbackWorkingCardFromNode(node, locale)
    resolvedCardById.set(node.sessionId, live)
    return live
  }

  const resolveNodeParentName = (parentId: string, childCard: ReviewCard): string | undefined => {
    const parentNode = workingTree.nodesById[parentId]
    const parentCard = parentNode ? getWorkingCard(parentNode) : cardById.get(parentId)
    if (parentCard) {
      if (parentCard.isBotChat && parentCard.botName?.trim()) {
        return compactSnippet(parentCard.botName.trim(), 28)
      }
      const { shortTitle } = resolveParentShortTitle(parentCard, childCard.parentSessionTitle, locale)
      if (shortTitle) return shortTitle
      const fallbackName = resolveSubtaskDisplayName(parentCard, locale)
      if (fallbackName) return fallbackName
    }
    const { shortTitle } = resolveParentShortTitle(null, childCard.parentSessionTitle, locale)
    return shortTitle ?? undefined
  }

  const annotateDescendantStates = (nodes: RunningSubtaskNode[]): void => {
    if (nodes.length === 0) return
    const nodeById = new Map<string, RunningSubtaskNode>()
    for (const node of nodes) {
      nodeById.set(node.card.id, node)
    }
    for (const node of nodes) {
      if (node.health !== 'interrupted' && node.health !== 'running') continue
      const isInterrupted = node.health === 'interrupted'
      const isRunning = node.health === 'running'
      const visited = new Set<string>([node.card.id])
      let curParentId = node.parentId
      while (curParentId && !visited.has(curParentId)) {
        visited.add(curParentId)
        const ancestor = nodeById.get(curParentId)
        if (!ancestor) break
        if (isInterrupted) ancestor.hasInterruptedDescendant = true
        if (isRunning) ancestor.hasRunningDescendant = true
        curParentId = ancestor.parentId
      }
    }
  }

  // Track direct parent in the rendered tree for each surfaced child (working children + read-only interruptedChildRefs).
  const parentIdInTreeById = new Map<string, string>()

  const collectTreeChildren = (rootId: string): { children: ReviewCard[]; childNodes: RunningSubtaskNode[] } => {
    const children: ReviewCard[] = []
    const childNodes: RunningSubtaskNode[] = []
    const seenInGroup = new Set<string>([rootId])

    const visit = (nodeId: string): void => {
      const node = workingTree.nodesById[nodeId]
      if (!node) return
      const parentCard = getWorkingCard(node)

      // 1. Read-only references to hard-interrupted descendants residing in `review` surface first in the drawer.
      for (const ref of node.interruptedChildRefs ?? []) {
        if (!ref?.sessionId || seenInGroup.has(ref.sessionId)) continue
        seenInGroup.add(ref.sessionId)
        const refCard = cardById.get(ref.sessionId) ?? makeReadOnlyCardFromInterruptedRef(ref, nodeId, parentCard, locale)
        const refDepth = Math.max(1, node.depth + Math.max(1, ref.depth))
        const role = resolveRunningNodeRole(refCard)
        const parentDisplayName = resolveNodeParentName(nodeId, refCard)
        parentIdInTreeById.set(refCard.id, nodeId)
        children.push(refCard)
        childNodes.push({
          card: refCard,
          depth: refDepth,
          parentId: nodeId,
          hasNestedChildren: false,
          health: 'interrupted',
          role,
          isFailed: true,
          ...(parentDisplayName ? { parentDisplayName } : {})
        })
      }

      // 2. Active child nodes strictly following `workingTree.nodesById[nodeId].childIds`.
      for (const childId of node.childIds ?? []) {
        if (!childId || seenInGroup.has(childId)) continue
        const childNode = workingTree.nodesById[childId]
        if (!childNode) continue
        seenInGroup.add(childId)
        const childCard = getWorkingCard(childNode)
        const childParentId = childNode.parentId ?? nodeId
        const health = resolveRunningNodeHealth(childCard)
        const isFailed = health === 'interrupted'
        const role = resolveRunningNodeRole(childCard)
        const hasNestedChildren =
          (childNode.childIds?.length ?? 0) > 0 || (childNode.interruptedChildRefs?.length ?? 0) > 0
        const parentDisplayName = resolveNodeParentName(childParentId, childCard)
        parentIdInTreeById.set(childCard.id, childParentId)
        children.push(childCard)
        childNodes.push({
          card: childCard,
          depth: Math.max(1, childNode.depth),
          parentId: childParentId,
          hasNestedChildren,
          health,
          role,
          ...(parentDisplayName ? { parentDisplayName } : {}),
          ...(isFailed ? { isFailed: true } : {})
        })
        if ((childNode.childIds?.length ?? 0) > 0 || (childNode.interruptedChildRefs?.length ?? 0) > 0) {
          visit(childId)
        }
      }
    }

    visit(rootId)
    annotateDescendantStates(childNodes)
    return { children, childNodes }
  }

  const deriveVisibleChildNodes = (
    rootId: string,
    fullChildNodes: readonly RunningSubtaskNode[],
    visibleIds: ReadonlySet<string>
  ): RunningSubtaskNode[] => {
    const filtered = fullChildNodes.filter((n) => visibleIds.has(n.card.id))
    if (filtered.length === 0) return []
    const depthById = new Map<string, number>()
    const parentById = new Map<string, string>()
    const hasNestedSet = new Set<string>()
    for (const node of filtered) {
      if (node.parentId !== rootId && visibleIds.has(node.parentId) && depthById.has(node.parentId)) {
        depthById.set(node.card.id, (depthById.get(node.parentId) ?? 1) + 1)
        parentById.set(node.card.id, node.parentId)
        hasNestedSet.add(node.parentId)
      } else {
        depthById.set(node.card.id, 1)
        parentById.set(node.card.id, rootId)
      }
    }
    const next: RunningSubtaskNode[] = filtered.map((node) => {
      const parentId = parentById.get(node.card.id) ?? rootId
      const parentDisplayName = resolveNodeParentName(parentId, node.card)
      return {
        ...node,
        depth: depthById.get(node.card.id) ?? 1,
        parentId,
        hasNestedChildren: hasNestedSet.has(node.card.id),
        hasRunningDescendant: undefined,
        hasInterruptedDescendant: undefined,
        ...(parentDisplayName ? { parentDisplayName } : {})
      }
    })
    annotateDescendantStates(next)
    return next
  }

  // Keep non-orphan main roots ahead of orphan subtask roots while strictly preserving engine order within each group.
  const mainRootIds: string[] = []
  const orphanRootIds: string[] = []
  const seenRoots = new Set<string>()
  for (const rootId of workingTree.roots ?? []) {
    if (!rootId || seenRoots.has(rootId) || !workingTree.nodesById[rootId]) continue
    seenRoots.add(rootId)
    if (orphanRootSet.has(rootId)) orphanRootIds.push(rootId)
    else mainRootIds.push(rootId)
  }

  const baseGroups: Array<{
    card: ReviewCard
    children: ReviewCard[]
    childNodes: RunningSubtaskNode[]
    isOrphanSubtask: boolean
  }> = [
    ...mainRootIds.map((rootId) => {
      const card = getWorkingCard(workingTree.nodesById[rootId])
      const { children, childNodes } = collectTreeChildren(rootId)
      return { card, children, childNodes, isOrphanSubtask: false }
    }),
    ...orphanRootIds.map((rootId) => {
      const card = getWorkingCard(workingTree.nodesById[rootId])
      const { children, childNodes } = collectTreeChildren(rootId)
      return { card, children, childNodes, isOrphanSubtask: true }
    })
  ]

  const toFlatItem = (
    card: ReviewCard,
    isOrphanSubtask: boolean,
    hasRunningDescendant = false
  ): RunningFlatItem => {
    const treeNode = workingTree.nodesById[card.id]
    const isFailedRefSubtask = !treeNode && isFailedSubtaskCard(card)
    const directParentId = treeNode?.parentId ?? parentIdInTreeById.get(card.id) ?? null
    const hasActiveParent = Boolean(directParentId)
    const parentNode = directParentId ? workingTree.nodesById[directParentId] : undefined
    const parentCard = parentNode ? getWorkingCard(parentNode) : directParentId ? cardById.get(directParentId) ?? null : null
    const fallbackParentTitle =
      card.parentSessionTitle || treeNode?.card.session.orphanParentLabel || undefined
    const { shortTitle, fullTitle } =
      hasActiveParent || isOrphanSubtask
        ? resolveParentShortTitle(parentCard, fallbackParentTitle, locale)
        : { shortTitle: null, fullTitle: null }
    return {
      card,
      hasActiveParent,
      isSubtask: hasActiveParent || isOrphanSubtask,
      isOrphanSubtask,
      ...(isFailedRefSubtask ? { isFailedSubtask: true } : {}),
      ...(hasRunningDescendant ? { hasRunningDescendant: true } : {}),
      parentShortTitle: shortTitle,
      parentFullTitle: fullTitle
    }
  }

  const groups: RunningGroup[] = []
  const flatItems: RunningFlatItem[] = []

  const buildGroupRecord = (
    card: ReviewCard,
    children: ReviewCard[],
    childNodes: RunningSubtaskNode[],
    isOrphanSubtask: boolean,
    autoExpandForFilter: boolean
  ): RunningGroup => {
    const treeHealth = computeRunningTreeHealth(card, childNodes)
    const failedChildCount = treeHealth.interruptedCount
    // Active subtask count strictly counts working-tree nodes (excludes read-only `review`-bucket interrupted refs).
    const runningChildCount = children.filter((ch) => Boolean(workingTree.nodesById[ch.id])).length
    return {
      card,
      children,
      childNodes,
      treeHealth,
      runningChildCount,
      failedChildCount,
      isOrphanSubtask,
      autoExpandForFilter
    }
  }

  if (!isFiltered || !matchingIds) {
    for (const g of baseGroups) {
      const record = buildGroupRecord(g.card, g.children, g.childNodes, g.isOrphanSubtask, false)
      groups.push(record)
      flatItems.push(toFlatItem(g.card, g.isOrphanSubtask, record.treeHealth.activeRunningCount > 0))
      for (const childNode of g.childNodes) {
        flatItems.push(toFlatItem(childNode.card, false, Boolean(childNode.hasRunningDescendant)))
      }
    }
  } else {
    for (const g of baseGroups) {
      const parentMatched = matchingIds.has(g.card.id)
      const matchedChildren = g.children.filter((ch) => matchingIds.has(ch.id))
      const childNodeById = new Map(g.childNodes.map((n) => [n.card.id, n]))
      const groupHasRunningDescendant = g.childNodes.some((n) => n.health === 'running')

      if (parentMatched) {
        flatItems.push(toFlatItem(g.card, g.isOrphanSubtask, groupHasRunningDescendant))
      }
      for (const ch of matchedChildren) {
        flatItems.push(toFlatItem(ch, false, Boolean(childNodeById.get(ch.id)?.hasRunningDescendant)))
      }

      if (!parentMatched && matchedChildren.length === 0) {
        continue
      }

      if (!parentMatched && matchedChildren.length > 0) {
        const visSet = new Set(matchedChildren.map((ch) => ch.id))
        groups.push(
          buildGroupRecord(
            g.card,
            matchedChildren,
            deriveVisibleChildNodes(g.card.id, g.childNodes, visSet),
            g.isOrphanSubtask,
            true
          )
        )
      } else if (matchedChildren.length > 0 && matchedChildren.length < g.children.length) {
        const visSet = new Set(matchedChildren.map((ch) => ch.id))
        groups.push(
          buildGroupRecord(
            g.card,
            matchedChildren,
            deriveVisibleChildNodes(g.card.id, g.childNodes, visSet),
            g.isOrphanSubtask,
            true
          )
        )
      } else {
        groups.push(buildGroupRecord(g.card, g.children, g.childNodes, g.isOrphanSubtask, false))
      }
    }
  }

  const failedSubtaskCount = groups.reduce((acc, g) => acc + (g.failedChildCount ?? 0), 0)
  if (!isFiltered) {
    // Strictly consume engine-authoritative counts so `workingRoots + workingSubtasks === workingTotal` never drifts.
    const mainCount = workingTree.counts.workingRoots
    const subtaskCount = workingTree.counts.workingSubtasks
    const totalCount = workingTree.counts.workingTotal
    return {
      mainCount,
      subtaskCount,
      failedSubtaskCount,
      totalCount,
      groups,
      flatItems
    }
  }

  const mainCount = groups.length
  const subtaskCount = groups.reduce((acc, g) => acc + (g.runningChildCount ?? 0), 0)

  return {
    mainCount,
    subtaskCount,
    failedSubtaskCount,
    totalCount: mainCount + subtaskCount,
    groups,
    flatItems
  }
}

export function formatWorkingTabTooltip(
  counts: Pick<BoardSnapshotCounts, 'working' | 'workingRoots' | 'workingSubtasks'>,
  locale: Locale = getLocale()
): string {
  const main = counts.workingRoots ?? counts.working
  const subtasks = counts.workingSubtasks ?? 0
  if (subtasks <= 0) return ''
  return t('panel.tab.workingTooltipWithSubtasks', { main, subtasks }, locale)
}

export function formatRunningSubbarStats(
  summary: Pick<RunningHierarchySummary, 'mainCount' | 'subtaskCount'> & { failedSubtaskCount?: number },
  locale: Locale = getLocale()
): string {
  const base =
    summary.subtaskCount > 0
      ? t(
          'panel.review.subbar.workingSplit',
          { main: summary.mainCount, subtasks: summary.subtaskCount },
          locale
        )
      : t('panel.review.subbar.workingMainOnly', { count: summary.mainCount }, locale)
  const failed = summary.failedSubtaskCount ?? 0
  if (failed > 0) {
    return `${base} · ${t('panel.review.subbar.workingFailedSuffix', { count: failed }, locale)}`
  }
  return base
}

export function renderRunningSubbar(
  summary: Pick<RunningHierarchySummary, 'mainCount' | 'subtaskCount'> & { failedSubtaskCount?: number },
  viewMode: RunningViewMode,
  locale: Locale = getLocale()
): string {
  const baseText =
    summary.subtaskCount > 0
      ? t(
          'panel.review.subbar.workingSplit',
          { main: summary.mainCount, subtasks: summary.subtaskCount },
          locale
        )
      : t('panel.review.subbar.workingMainOnly', { count: summary.mainCount }, locale)
  const failed = summary.failedSubtaskCount ?? 0
  const failedHtml =
    failed > 0
      ? `<span class="working-subbar-failed"> · ${esc(t('panel.review.subbar.workingFailedSuffix', { count: failed }, locale))}</span>`
      : ''
  const groupedActive = viewMode === 'grouped'
  const flatActive = viewMode === 'flat'
  const switchAria = esc(t('panel.review.workingView.aria', undefined, locale))
  const groupedLabel = esc(t('panel.review.workingView.grouped', undefined, locale))
  const flatLabel = esc(t('panel.review.workingView.flat', undefined, locale))

  return `
      <div class="subbar working-subbar">
        <span class="working-subbar-stats">${esc(baseText)}${failedHtml}</span>
        <div class="running-view-switch" role="group" aria-label="${switchAria}">
          <button class="running-view-btn${groupedActive ? ' is-active' : ''}" type="button" data-action="set-running-view" data-mode="grouped" aria-pressed="${groupedActive}">${groupedLabel}</button>
          <button class="running-view-btn${flatActive ? ' is-active' : ''}" type="button" data-action="set-running-view" data-mode="flat" aria-pressed="${flatActive}">${flatLabel}</button>
        </div>
      </div>`
}

export function renderFlatSubtaskEyebrow(
  item: Pick<RunningFlatItem, 'isSubtask' | 'isOrphanSubtask' | 'parentShortTitle' | 'parentFullTitle'>,
  locale: Locale = getLocale()
): string {
  if (!item.isSubtask) return ''
  if (item.parentShortTitle) {
    const label = t('card.subtaskParentEyebrow', { parent: item.parentShortTitle }, locale)
    const titleAttr = item.parentFullTitle ? ` title="${esc(item.parentFullTitle)}"` : ''
    return `<div class="subtask-parent-eyebrow"${titleAttr}>${esc(label)}</div>`
  }
  const orphanLabel = t('card.subtaskOrphanEyebrow', undefined, locale)
  return `<div class="subtask-parent-eyebrow is-orphan">${esc(orphanLabel)}</div>`
}

export interface SubtaskQuoteButtonOptions {
  state?: CardQuoteButtonState
  busy?: boolean
  locale?: Locale
}

/**
 * Compact icon-first inline quote button (`[❝]`) for a subtask tree row.
 * Reuses `card.quote` with 0ms loading feedback and zero vertical layout shift.
 */
export function renderSubtaskQuoteButton(cardId: string, opts: SubtaskQuoteButtonOptions = {}): string {
  const locale = opts.locale ?? getLocale()
  const state = opts.state ?? 'idle'
  const idAttr = esc(cardId)
  const disabledAttr = opts.busy || state === 'quoting' ? 'disabled' : ''
  const classes = ['subtask-quote-btn']
  if (state === 'quoting') classes.push('is-quoting')
  else if (state === 'inserted') classes.push('is-quoted')
  else if (state === 'copied') classes.push('is-copied')

  if (state === 'quoting') {
    const quotingText = t('card.action.quoting', undefined, locale)
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quotingText)}" aria-label="${esc(quotingText)}" aria-busy="true" ${disabledAttr}><span class="subtask-quote-box" aria-hidden="true"><svg class="quote-spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" class="quote-spin-track" /><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" class="quote-spin-arc" /></svg></span></button>`
  }

  if (state === 'inserted' || state === 'copied') {
    const feedbackText =
      state === 'inserted'
        ? t('card.action.quoted', undefined, locale)
        : t('card.action.quoteCopied', undefined, locale)
    return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(feedbackText)}" aria-label="${esc(feedbackText)}" ${disabledAttr}><span class="subtask-quote-box" aria-hidden="true"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" /></svg></span></button>`
  }

  const quoteLabel = t('card.action.quote', undefined, locale)
  const quoteTitle = t('card.action.quoteTitle', undefined, locale)
  return `<button class="${classes.join(' ')}" type="button" data-action="quote" data-quote-btn="1" data-id="${idAttr}" title="${esc(quoteTitle)}" aria-label="${esc(quoteLabel)}" ${disabledAttr}><span class="subtask-quote-box" aria-hidden="true"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.8h3.4v3.8H3.2V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9M9.4 7.8h3.4v3.8H9.4V7.8Zm0 0c0-2.1 1.1-3.4 2.9-3.9" /></svg></span></button>`
}

function renderSubtaskStepStatusIcon(status: string): string {
  if (status === 'done') {
    return `<svg class="task-step-ico is-done" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.2 7.3 5.8 9.9 10.8 4.4" /></svg>`
  }
  if (status === 'in_progress') {
    return `<svg class="task-step-ico is-in_progress" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.6" class="ring" /><circle cx="7" cy="7" r="2.1" class="core" /></svg>`
  }
  if (status === 'failed') {
    return `<svg class="task-step-ico is-failed" viewBox="0 0 14 14" aria-hidden="true"><path d="M4.2 4.2 9.8 9.8M9.8 4.2 4.2 9.8" /></svg>`
  }
  if (status === 'skipped') {
    return `<svg class="task-step-ico is-skipped" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.8 7h6.4" /></svg>`
  }
  return `<svg class="task-step-ico is-pending" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="4.3" /></svg>`
}

function renderSubtaskDetailChevron(expanded: boolean): string {
  return `<svg class="chevron-icon subtask-detail-chevron${expanded ? ' is-expanded' : ''}" viewBox="0 0 14 14" aria-hidden="true"><path d="M3.25 5.25 7 9l3.75-3.75" /></svg>`
}

export interface SubtaskSubtreeSummary {
  totalCount: number
  runningCount: number
  waitingCount: number
  interruptedCount: number
  hasCurrentDescendant: boolean
}

export interface SubtaskSubtreeIndex {
  summaryByParentId: Map<string, SubtaskSubtreeSummary>
  nodeById: Map<string, RunningSubtaskNode>
}

/**
 * Computes full-descendant summaries for every intermediate node inside a drawer
 * strictly from pre-adapted `RunningSubtaskNode[]` (zero secondary graph derivation).
 */
export function buildSubtaskSubtreeIndex(
  rootId: string,
  nodes: readonly RunningSubtaskNode[],
  currentId: string | null
): SubtaskSubtreeIndex {
  const nodeById = new Map<string, RunningSubtaskNode>()
  for (const node of nodes) {
    if (node.card.id && !nodeById.has(node.card.id)) {
      nodeById.set(node.card.id, node)
    }
  }
  const summaryByParentId = new Map<string, SubtaskSubtreeSummary>()
  for (const node of nodes) {
    const health: RunningNodeHealth = node.health ?? resolveRunningNodeHealth(node.card)
    const isCurrentNode = Boolean(currentId && node.card.id === currentId)
    const visited = new Set<string>([node.card.id])
    let ancId = node.parentId
    while (ancId && ancId !== rootId && !visited.has(ancId)) {
      visited.add(ancId)
      const ancNode = nodeById.get(ancId)
      if (!ancNode) break
      let summary = summaryByParentId.get(ancId)
      if (!summary) {
        summary = {
          totalCount: 0,
          runningCount: 0,
          waitingCount: 0,
          interruptedCount: 0,
          hasCurrentDescendant: false
        }
        summaryByParentId.set(ancId, summary)
      }
      summary.totalCount += 1
      if (health === 'interrupted') summary.interruptedCount += 1
      else if (health === 'waiting') summary.waitingCount += 1
      else summary.runningCount += 1
      if (isCurrentNode) summary.hasCurrentDescendant = true
      ancId = ancNode.parentId
    }
  }
  return { summaryByParentId, nodeById }
}

/**
 * Filters DFS-ordered drawer nodes by hiding any node that has a collapsed intermediate ancestor,
 * while preserving each descendant's own collapsed/expanded state for when its parent re-expands.
 */
export function filterVisibleSubtaskNodes(
  rootId: string,
  nodes: readonly RunningSubtaskNode[],
  nodeById: ReadonlyMap<string, RunningSubtaskNode>,
  opts?: {
    collapsedParentIds?: ReadonlySet<string>
    filterCollapsedParentIds?: ReadonlySet<string>
    autoExpandForFilter?: boolean
  }
): RunningSubtaskNode[] {
  const collapsedIds = opts?.collapsedParentIds
  const filterCollapsedIds = opts?.filterCollapsedParentIds
  const autoExpandForFilter = Boolean(opts?.autoExpandForFilter)
  const hasCollapsed = Boolean(
    (collapsedIds && collapsedIds.size > 0) || (filterCollapsedIds && filterCollapsedIds.size > 0)
  )
  if (!hasCollapsed) return [...nodes]
  const emptySet: ReadonlySet<string> = new Set<string>()
  const visible: RunningSubtaskNode[] = []
  for (const node of nodes) {
    let hidden = false
    const visited = new Set<string>([node.card.id])
    let ancId = node.parentId
    while (ancId && ancId !== rootId && !visited.has(ancId)) {
      visited.add(ancId)
      if (!nodeById.has(ancId)) break
      if (
        !isWorkingGroupExpanded(
          ancId,
          autoExpandForFilter,
          collapsedIds ?? emptySet,
          filterCollapsedIds ?? emptySet
        )
      ) {
        hidden = true
        break
      }
      ancId = nodeById.get(ancId)!.parentId
    }
    if (!hidden) visible.push(node)
  }
  return visible
}

function hasAncestorInSubtaskNodes(
  rootId: string,
  node: RunningSubtaskNode,
  targetAncestorId: string | null | undefined,
  nodeById: ReadonlyMap<string, RunningSubtaskNode>
): boolean {
  if (!targetAncestorId || targetAncestorId === rootId) return false
  const visited = new Set<string>([node.card.id])
  let ancId = node.parentId
  while (ancId && ancId !== rootId && !visited.has(ancId)) {
    visited.add(ancId)
    if (ancId === targetAncestorId) return true
    const ancNode = nodeById.get(ancId)
    if (!ancNode) break
    ancId = ancNode.parentId
  }
  return false
}

export function formatSubtaskSubtreeAriaSummary(
  summary: SubtaskSubtreeSummary,
  locale: Locale = getLocale()
): string {
  const parts: string[] = []
  if (summary.runningCount > 0) {
    parts.push(t('card.treeHealth.running', { count: summary.runningCount }, locale))
  }
  if (summary.waitingCount > 0) {
    parts.push(t('card.treeHealth.waiting', { count: summary.waitingCount }, locale))
  }
  if (summary.interruptedCount > 0) {
    parts.push(`⚠ ${t('card.treeHealth.failed', { count: summary.interruptedCount }, locale)}`)
  }
  if (parts.length === 0) {
    parts.push(t('card.subtaskChildrenCount', { count: summary.totalCount }, locale))
  }
  if (summary.hasCurrentDescendant) {
    parts.push(t('card.subtaskChildrenActiveHint', undefined, locale))
  }
  return parts.join(' · ')
}

export function renderSubtaskChildrenToggleInner(
  summary: SubtaskSubtreeSummary,
  isExpanded: boolean,
  locale: Locale = getLocale()
): string {
  if (isExpanded) {
    const countText = esc(t('card.subtaskChildrenCount', { count: summary.totalCount }, locale))
    const failedHtml =
      summary.interruptedCount > 0
        ? `<span class="subtask-children-failed">· ⚠${summary.interruptedCount}</span>`
        : ''
    return `<span class="subtask-children-label">${countText}</span>${failedHtml}`
  }

  const normalParts: string[] = []
  if (summary.runningCount > 0) {
    normalParts.push(t('card.treeHealth.running', { count: summary.runningCount }, locale))
  }
  if (summary.waitingCount > 0 && (summary.runningCount === 0 || summary.interruptedCount === 0)) {
    normalParts.push(t('card.treeHealth.waiting', { count: summary.waitingCount }, locale))
  }
  const hasNormal = normalParts.length > 0
  const normalText = hasNormal
    ? normalParts.join(' · ')
    : summary.interruptedCount === 0
      ? t('card.subtaskChildrenCount', { count: summary.totalCount }, locale)
      : ''
  const normalHtml = normalText ? `<span class="subtask-children-label">${esc(normalText)}</span>` : ''
  const failedHtml =
    summary.interruptedCount > 0
      ? `<span class="subtask-children-failed">${normalText ? '· ' : ''}⚠ ${esc(t('card.treeHealth.failed', { count: summary.interruptedCount }, locale))}</span>`
      : ''
  return `${normalHtml}${failedHtml}`
}

export interface SubtaskTreeDrawerOptions {
  currentId: string | null
  compact: boolean
  animating?: boolean
  now?: number
  locale?: Locale
  /** Manually collapsed parent IDs (shared across root & nested intermediate parents; default-expanded). */
  collapsedParentIds?: ReadonlySet<string>
  /** Temporary collapsed parent IDs during active search/workspace filtering. */
  filterCollapsedParentIds?: ReadonlySet<string>
  /** True when active search/workspace filtering matched descendants so collapsed branches auto-open. */
  autoExpandForFilter?: boolean
  /** Optional intermediate parent ID that was just expanded (plays subtle enter animation on revealed descendants). */
  animatingParentId?: string | null
  /** Manually collapsed leaf subtask task-step checklist IDs (default-open: leaf subtasks with taskSteps expand unless present here). */
  collapsedDetailIds?: ReadonlySet<string>
  /** Pre-computed tree depth metadata adapted directly from `ExecutionTree`. */
  childNodes?: readonly RunningSubtaskNode[]
  /** Optional parent Bot name used to strip redundant `<parentBotName>: ` prefix on cross-Bot subtask subtitles. */
  parentBotName?: string
  /** Optional card ID whose standalone model-switcher modal is currently open (highlights the row's `rs-toggle` caret). */
  activeSwitcherCardId?: string | null
  isBusy: (cardId: string) => boolean
  /** True while a quick-resume request is in flight for this subtask row. */
  isResuming?: (cardId: string) => boolean
  /**
   * @deprecated Inline switcher rendering is superseded by the standalone `#resume-switcher-root` overlay.
   * Kept optional for call-site backward compatibility; only used to infer `switcherOpen` caret state when `activeSwitcherCardId` is absent.
   */
  renderSwitcherHtml?: (card: ReviewCard) => string
  resolveQuoteState: (cardId: string) => CardQuoteButtonState
  isCurrentConversation: (card: ReviewCard) => boolean
}

const SUBTASK_SWAP_ICO =
  '<svg class="subtask-switch-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5.2h9M9.4 2.8l2.4 2.4-2.4 2.4M13.5 10.8h-9M6.6 8.4l-2.4 2.4 2.4 2.4" /></svg>'

export function renderSubtaskResumeControls(
  card: Pick<ReviewCard, 'id' | 'resumeSwitch' | 'interruption'>,
  opts: { busy: boolean; resuming: boolean; switcherOpen?: boolean; locale?: Locale }
): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(card.id)
  const disabledAttr = opts.busy || opts.resuming ? 'disabled' : ''
  const resumeLbl = opts.resuming
    ? t('resume.buttonBusy', undefined, locale)
    : t('resume.button', undefined, locale)
  const resumeTitle = t('card.subtaskResumeTitle', undefined, locale)
  const mainBtn = `<button class="subtask-resume-btn${opts.resuming ? ' is-resuming' : ''}" type="button" data-action="resume" data-id="${idAttr}" title="${esc(resumeTitle)}" aria-label="${esc(resumeTitle)}" ${disabledAttr}>${
    opts.resuming
      ? `<span>${esc(resumeLbl)}</span>`
      : `<svg class="subtask-resume-ico" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2.2 9.6 6 3 9.8Z" /></svg><span>${esc(resumeLbl)}</span>`
  }</button>`

  if (card.resumeSwitch !== 'relay' && card.resumeSwitch !== 'worker' && card.resumeSwitch !== 'native') {
    return `<span class="subtask-resume-actions">${mainBtn}</span>`
  }

  const isQuota = isQuotaFailure(card.interruption)
  const switchTitle = t(isQuota ? 'quota.buttonTitle' : 'card.subtaskSwitchTitle', undefined, locale)
  const switchShort = t(isQuota ? 'card.subtaskQuotaShort' : 'card.subtaskSwitchShort', undefined, locale)
  const switchBtn = `<button class="subtask-switch-btn${opts.switcherOpen ? ' is-open' : ''}" type="button" data-action="rs-toggle" data-id="${idAttr}" title="${esc(switchTitle)}" aria-label="${esc(switchTitle)}" aria-haspopup="dialog" aria-expanded="${Boolean(opts.switcherOpen)}" ${disabledAttr}>${SUBTASK_SWAP_ICO}<span class="subtask-switch-label">${esc(switchShort)}</span></button>`
  return `<span class="subtask-resume-actions has-switch${opts.switcherOpen ? ' is-open' : ''}">${mainBtn}${switchBtn}</span>`
}

/**
 * Renders the indented, compact tree drawer inside an expanded parent working card.
 * Clicking a subtask row opens that child worker directly without bubbling to the parent card,
 * while clicking the step badge (`2/6 ▾`) or detail trigger expands the full step checklist & task prompt inline.
 */
export const GROUPED_SUBTASK_SHEEN_STAGGER_MS = 1500
const GROUPED_SUBTASK_SHEEN_WRAP_MS = 5400

/**
 * Computes a deterministic staggered positive `--beam-delay` (1.5s step, wrapped cleanly inside the base 5.4s period)
 * for grouped running subtask rows so sibling rows never sweep in distracting unison and always begin in the 0%->66%
 * invisible rest phase when the drawer expands.
 */
export function resolveGroupedSubtaskSheenDelayMs(runningIndex: number): number {
  if (!Number.isFinite(runningIndex) || runningIndex <= 0) return 0
  return (Math.floor(runningIndex) * GROUPED_SUBTASK_SHEEN_STAGGER_MS) % GROUPED_SUBTASK_SHEEN_WRAP_MS
}

export interface WorkingCardTopStateOptions {
  sinceMs: number
  isSubtask: boolean
  isStandaloneSubtask: boolean
  workingChildCount: number
  /** Explicit count of actively running descendants (`health === 'running'`). When > 0, intermediate subtask hosts suppress double shimmer. */
  runningDescendantCount?: number
  now?: number
  locale?: Locale
}

export interface WorkingCardTopState {
  isWaitingOnly: boolean
  isActuallyRunning: boolean
  isUpstreamReview: boolean
  hasRunningBeam: boolean
  durationTier: WorkingDurationTier | null
  waitingChildrenCount: number
  statusTagHtml: string
}

/**
 * Formats tooltip text for a unified duration pill whose main task is currently waiting on active subtasks.
 * Reuses existing localized keys (`card.badge.waitingChildren` + `card.elapsedTitle`) with zero raw-key leaks.
 */
export function formatWaitingChildrenDurationTitle(
  count: number,
  dur: string,
  locale: Locale = getLocale()
): string {
  const waitLabel = t('card.badge.waitingChildren', { count: Math.max(1, count) }, locale)
  return dur ? `${waitLabel} · ${t('card.elapsedTitle', { dur }, locale)}` : waitLabel
}

/**
 * Formats tooltip text for a Bot card waiting solely on a cross-Bot pending ask or linked `Waiting` Orca item
 * (zero local direct child workers).
 */
export function formatWaitingExternalDurationTitle(dur: string, locale: Locale = getLocale()): string {
  const waitLabel = t('card.badge.waitingExternal', undefined, locale)
  return dur ? `${waitLabel} · ${t('card.elapsedTitle', { dur }, locale)}` : waitLabel
}

/**
 * Resolves the unified top-row status pill, duration heat tier, and running-beam eligibility for a Working tab card.
 * Both grouped and flat views keep the exact same heat-colored `.badge-running` duration pill for running and
 * waiting-for-children sessions—never demoting elapsed time to bare gray `.card-time` text or duplicating the
 * bottom `Subtasks (N)` drawer toggle.
 */
export function resolveWorkingCardTopState(
  card: ReviewCard,
  opts: WorkingCardTopStateOptions
): WorkingCardTopState {
  const locale = opts.locale ?? getLocale()
  const now = opts.now ?? Date.now()
  const isWaitingOnly =
    card.workingPhase === 'waiting_children' || (card.waitingForChildren && card.rawState !== 'working')
  const isActuallyRunning = card.rawState === 'working' && !isWaitingOnly
  const isUpstreamReview =
    !opts.isSubtask && !opts.isStandaloneSubtask && Boolean(card.delegatedReviewerName) && !isActuallyRunning
  const hasRunningDescendants =
    opts.runningDescendantCount !== undefined
      ? opts.runningDescendantCount > 0
      : opts.workingChildCount > 0 || (isWaitingOnly && !card.waitingForExternal && card.activeChildCount > 0)
  const isExternalWaitingOnly =
    isWaitingOnly &&
    Boolean(card.waitingForExternal) &&
    card.activeChildCount === 0 &&
    opts.workingChildCount === 0 &&
    !hasRunningDescendants
  const isSubtaskCard = opts.isSubtask || opts.isStandaloneSubtask
  // Top-level main cards never sweep shimmer (even when running standalone with zero subtasks);
  // only actively running leaf subtask cards (sub-worker / sub-bot / subtask / sub-workflow) keep the shimmer sweep.
  const hasRunningBeam =
    isSubtaskCard &&
    !hasRunningDescendants &&
    !isUpstreamReview &&
    isActuallyRunning
  const hasDurationTier =
    !isUpstreamReview && (hasRunningBeam || (!opts.isSubtask && (isActuallyRunning || isWaitingOnly)))
  const durationTier = hasDurationTier
    ? resolveWorkingDurationTier(opts.sinceMs > 0 ? Math.max(0, now - opts.sinceMs) : 0)
    : null
  const waitingChildrenCount =
    isWaitingOnly && !isExternalWaitingOnly ? Math.max(1, card.activeChildCount, opts.workingChildCount) : 0
  const waitingAttr = isExternalWaitingOnly
    ? ' data-waiting-external="1"'
    : isWaitingOnly
      ? ` data-waiting-children="${waitingChildrenCount}"`
      : ''
  const pillTitle = isExternalWaitingOnly
    ? formatWaitingExternalDurationTitle('', locale)
    : isWaitingOnly
      ? formatWaitingChildrenDurationTitle(waitingChildrenCount, '', locale)
      : t('card.runningTitle', undefined, locale)

  const livePhaseTag =
    opts.sinceMs > 0
      ? `<span class="badge badge-running"${waitingAttr} title="${esc(pillTitle)}"><i class="dot"></i><span class="live-duration" data-live-since="${opts.sinceMs}"></span></span>`
      : `<span class="badge badge-running"${waitingAttr}><i class="dot"></i>${esc(
          isExternalWaitingOnly
            ? t('card.badge.waitingExternal', undefined, locale)
            : isWaitingOnly
              ? t('card.badge.waitingChildren', { count: waitingChildrenCount }, locale)
              : t('card.badge.running', undefined, locale)
        )}</span>`

  const statusTagHtml = opts.isSubtask
    ? livePhaseTag
    : opts.isStandaloneSubtask
      ? `<span class="badge badge-neutral">${esc(t('card.badge.subtask', undefined, locale))}</span>${livePhaseTag}`
      : isUpstreamReview
        ? `<span class="badge badge-neutral">${esc(t('card.badge.inUpstreamReview', undefined, locale))}</span>`
        : livePhaseTag

  return {
    isWaitingOnly,
    isActuallyRunning,
    isUpstreamReview,
    hasRunningBeam,
    durationTier,
    waitingChildrenCount,
    statusTagHtml
  }
}

/**
 * Resolves the focusable session target ID for a subtask row.
 * Returns `null` for purely static/non-navigable placeholder rows so they never render
 * clickable attributes or `cursor: pointer`.
 */
export function resolveSubtaskOpenTargetId(card: Pick<ReviewCard, 'id'> | null | undefined): string | null {
  const id = (card?.id || '').trim()
  return id || null
}

function renderSubtaskRoleBadge(role: RunningNodeRole, locale: Locale): string {
  if (role === 'bot') {
    return `<span class="subtask-role-badge is-bot">${esc(t('card.subtaskRole.bot', undefined, locale))}</span>`
  }
  if (role === 'worker') {
    return `<span class="subtask-role-badge is-worker">${esc(t('card.subtaskRole.worker', undefined, locale))}</span>`
  }
  return ''
}

export function renderSubtaskTreeDrawer(
  parentId: string,
  children: readonly ReviewCard[],
  opts: SubtaskTreeDrawerOptions
): string {
  if (children.length === 0) return ''
  const locale = opts.locale ?? getLocale()
  const now = opts.now ?? Date.now()
  const drawerAria = esc(t('card.subtaskDrawerAria', undefined, locale))
  // Pure renderer: consume pre-adapted `childNodes` directly from `ExecutionTree`;
  // never perform secondary parent/child graph derivation on `children`.
  const nodes: readonly RunningSubtaskNode[] =
    opts.childNodes && opts.childNodes.length === children.length
      ? opts.childNodes
      : children.map((card) => {
          const health = resolveRunningNodeHealth(card)
          const isFailed = health === 'interrupted' || isFailedSubtaskCard(card)
          return {
            card,
            depth: 1,
            parentId,
            hasNestedChildren: false,
            health,
            role: resolveRunningNodeRole(card),
            ...(isFailed ? { isFailed: true } : {})
          }
        })
  const autoExpandForFilter = Boolean(opts.autoExpandForFilter)
  const emptyParentSet: ReadonlySet<string> = new Set<string>()
  const collapsedParentIds = opts.collapsedParentIds ?? emptyParentSet
  const filterCollapsedParentIds = opts.filterCollapsedParentIds ?? emptyParentSet
  const subtreeIndex = buildSubtaskSubtreeIndex(parentId, nodes, opts.currentId)
  const visibleNodes = filterVisibleSubtaskNodes(parentId, nodes, subtreeIndex.nodeById, {
    collapsedParentIds,
    filterCollapsedParentIds,
    autoExpandForFilter
  })
  // Cap visual indentation at 3 levels (L2/L3/L4) so 360px narrow sidebars never overflow horizontally.
  const visualDepths = visibleNodes.map((n) => Math.min(3, Math.max(1, n.depth)))
  let runningSheenIndex = 0

  const rowsHtml = visibleNodes
    .map((node, idx) => {
      const child = node.card
      const visualDepth = visualDepths[idx]
      const isNested = visualDepth >= 2

      let hasLaterSameDepthSibling = false
      for (let j = idx + 1; j < visualDepths.length; j += 1) {
        if (visualDepths[j] < visualDepth) break
        if (visualDepths[j] === visualDepth) {
          hasLaterSameDepthSibling = true
          break
        }
      }
      const isLast = !hasLaterSameDepthSibling

      let hasLaterDepth1 = false
      for (let j = idx + 1; j < visualDepths.length; j += 1) {
        if (visualDepths[j] === 1) {
          hasLaterDepth1 = true
          break
        }
      }
      let hasLaterDepth2BeforeDepth1 = false
      if (visualDepth >= 3) {
        for (let j = idx + 1; j < visualDepths.length; j += 1) {
          if (visualDepths[j] === 1) break
          if (visualDepths[j] === 2) {
            hasLaterDepth2BeforeDepth1 = true
            break
          }
        }
      }

      const hasOuterTrunk = isNested && hasLaterDepth1
      const hasOuterTrunk2 = visualDepth >= 3 && hasLaterDepth2BeforeDepth1
      const isCurrent = opts.currentId === child.id
      const busy = opts.isBusy(child.id)
      const health: RunningNodeHealth = node.health ?? resolveRunningNodeHealth(child)
      const role: RunningNodeRole = node.role ?? resolveRunningNodeRole(child)
      const isFailed = health === 'interrupted' || Boolean(node.isFailed ?? isFailedSubtaskCard(child))
      const isWaiting = !isFailed && health === 'waiting'
      const subtreeSummary = subtreeIndex.summaryByParentId.get(child.id) ?? null
      const hasSubtreeChildren = Boolean(subtreeSummary && subtreeSummary.totalCount > 0)
      const isSubtreeExpanded =
        !hasSubtreeChildren ||
        isWorkingGroupExpanded(child.id, autoExpandForFilter, collapsedParentIds, filterCollapsedParentIds)
      const isSubtreeCollapsed = hasSubtreeChildren && !isSubtreeExpanded
      const isCollapsedWithRunning = isSubtreeCollapsed && Boolean(subtreeSummary && subtreeSummary.runningCount > 0)
      const isCollapsedWithCurrent =
        isSubtreeCollapsed && Boolean(subtreeSummary && subtreeSummary.hasCurrentDescendant)
      const isSubtreeEntering = hasAncestorInSubtaskNodes(
        parentId,
        node,
        opts.animatingParentId,
        subtreeIndex.nodeById
      )
      const resuming = isFailed && Boolean(opts.isResuming?.(child.id))
      const isSwitcherOpen =
        isFailed &&
        (opts.activeSwitcherCardId !== undefined
          ? opts.activeSwitcherCardId === child.id
          : Boolean(opts.renderSwitcherHtml?.(child)))
      const sinceMs = child.workingSinceAt || child.updatedAt || 0
      const elapsedMs = sinceMs > 0 ? Math.max(0, now - sinceMs) : 0
      const durationTier =
        !isFailed && (!isWaiting || isCollapsedWithRunning) && sinceMs > 0
          ? resolveWorkingDurationTier(elapsedMs)
          : 'normal'
      const durText = isFailed
        ? child.updatedAt > 0
          ? formatRelativeTime(child.updatedAt, now, locale)
          : ''
        : sinceMs > 0
          ? formatDuration(sinceMs, now, locale)
          : ''
      const baseDisplayName = resolveSubtaskDisplayName(child, locale)
      const rawSecondary = resolveSubtaskSecondaryLabel(child, baseDisplayName, locale, opts.parentBotName)
      const displayName =
        opts.compact && child.isBotChat && rawSecondary
          ? compactSnippet(`${baseDisplayName} · ${rawSecondary}`, 46)
          : baseDisplayName
      const secondaryLabel = opts.compact ? '' : rawSecondary
      const openTitle = node.parentDisplayName
        ? t('card.subtaskOpenWithParentTitle', { name: displayName, parent: node.parentDisplayName }, locale)
        : t('card.subtaskOpenTitle', { name: displayName }, locale)
      const stepsSummary = summarizeTaskSteps(child.taskSteps)
      const rawDetailPrompt = cleanCardPrompt(child.promptPreview)
      const resolvedInt = resolveCardInterruption(child, locale)
      const interruptionDetail = (resolvedInt?.detail || '').trim()
      // Suppress noisy escalation envelope headers when a real error detail is already surfaced.
      const detailPrompt =
        isFailed && interruptionDetail && NOISY_WORKER_ERROR_PROMPT_RE.test(rawDetailPrompt) ? '' : rawDetailPrompt
      const interruptionKind: InterruptionKind = resolvedInt?.kind ?? 'failed'
      const interruptionFullLabel = resolvedInt
        ? interruptionLabel(resolvedInt.kind, locale) || resolvedInt.label
        : ''
      const failedShortLabel = resolvedInt
        ? shortSubtaskInterruptionLabel(resolvedInt.kind, locale)
        : t('card.subtaskBadge.failed', undefined, locale)
      const failedBadgeText = interruptionFullLabel || failedShortLabel
      const failedTooltip = interruptionDetail || failedBadgeText
      const hasSteps = Boolean(stepsSummary && child.taskSteps && child.taskSteps.length > 0)
      const hasErrorDetail = Boolean(isFailed && (interruptionDetail || failedBadgeText))

      // Collapse/expand control semantics (strictly zero misleading "Details ^/v" or cramped top-right "3/5 ^" buttons):
      // 1. Intermediate parent with nested subtasks/Bots/Workers -> dedicated subtree toggle (`toggle-working-children`) in header line.
      // 2. Any node with taskSteps -> full-width clickable checklist header (`task-steps-toggle subtask-steps-toggle`) aligned with Level-1 Bot cards.
      // 3. Leaf node without steps -> NO collapse toggle button; task summary/error renders cleanly inline.
      let rowToggleHtml = ''
      const isStepsExpanded = hasSteps ? isWorkingSubtaskDetailExpanded(child.id, opts.collapsedDetailIds) : false
      let showDetailPanel = false
      if (hasSubtreeChildren && subtreeSummary) {
        const ariaSummary = formatSubtaskSubtreeAriaSummary(subtreeSummary, locale)
        const toggleAria = t(
          isSubtreeExpanded ? 'card.subtaskChildrenCollapseAria' : 'card.subtaskChildrenExpandAria',
          { summary: ariaSummary },
          locale
        )
        const stateCls = isSubtreeExpanded ? ' is-expanded' : ' is-collapsed'
        const failCls = subtreeSummary.interruptedCount > 0 ? ' has-failed' : ''
        const curCls = isCollapsedWithCurrent ? ' has-current-child' : ''
        const autoAttr = autoExpandForFilter ? '1' : '0'
        const toggleInnerHtml = renderSubtaskChildrenToggleInner(subtreeSummary, isSubtreeExpanded, locale)
        rowToggleHtml = `<button class="subtask-children-hit${stateCls}${failCls}${curCls}" type="button" data-action="toggle-working-children" data-id="${esc(child.id)}" data-auto-expand="${autoAttr}" aria-expanded="${isSubtreeExpanded}" aria-label="${esc(toggleAria)}" title="${esc(toggleAria)}"><span class="subtask-children-btn${stateCls}${failCls}${curCls}">${toggleInnerHtml}${renderSubtaskDetailChevron(isSubtreeExpanded)}</span></button>`
        // Intermediate parents surface errors, full-width step bar, or concise subtitle cleanly without duplicate top-row controls.
        showDetailPanel = hasErrorDetail || hasSteps || (!secondaryLabel && !opts.compact && Boolean(detailPrompt))
      } else {
        showDetailPanel = hasErrorDetail || hasSteps || Boolean(detailPrompt)
      }

      const roleBadgeHtml = renderSubtaskRoleBadge(role, locale)
      const depthBadgeHtml =
        node.depth >= 3
          ? `<span class="subtask-depth-badge">${esc(t('card.subtaskDepthBadge', { level: node.depth + 1 }, locale))}</span>`
          : ''

      const waitStateLabel =
        child.waitingForExternal && child.activeChildCount === 0
          ? t('card.subtaskHealth.waitingExternal', undefined, locale)
          : t('card.subtaskHealth.waiting', undefined, locale)
      const stateTagHtml = isFailed
        ? `<span class="subtask-failed-badge is-${esc(interruptionKind)}" title="${esc(failedTooltip)}">⚠ ${esc(failedBadgeText)}</span>`
        : isWaiting
          ? `<span class="subtask-state-tag is-waiting">${esc(waitStateLabel)}</span>`
          : ''

      const durHtml = isFailed
        ? durText
          ? `<span class="subtask-dur is-failed-time" title="${esc(failedTooltip || durText)}">${esc(durText)}</span>`
          : ''
        : sinceMs > 0
          ? `<span class="subtask-dur" data-live-since="${sinceMs}" title="${esc(durText ? t('card.elapsedTitle', { dur: durText }, locale) : '')}">${esc(durText)}</span>`
          : ''

      const resumeControlsHtml = isFailed
        ? renderSubtaskResumeControls(child, {
            busy,
            resuming,
            switcherOpen: isSwitcherOpen,
            locale
          })
        : ''

      const hideQuote = opts.isCurrentConversation(child)
      const quoteBtnHtml =
        hideQuote || isFailed
          ? ''
          : renderSubtaskQuoteButton(child.id, {
              state: opts.resolveQuoteState(child.id),
              busy,
              locale
            })

      let detailPanelHtml = ''
      if (showDetailPanel) {
        const errorBannerHtml = isFailed
          ? `<div class="subtask-detail-error" title="${esc(failedTooltip)}"><svg class="subtask-err-ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M8 4.8v3.8M8 11.2h.01" /></svg><span>${esc(interruptionDetail || failedBadgeText)}</span></div>`
          : ''
        const promptHtml = detailPrompt
          ? `<div class="subtask-detail-prompt"><span class="subtask-detail-prompt-prefix">${esc(t('card.taskPrefix', undefined, locale))}</span>${esc(detailPrompt)}</div>`
          : ''
        let stepsListHtml = ''
        if (hasSteps && stepsSummary && child.taskSteps) {
          const stepsStateClass = stepsSummary.hasFailed
            ? ' is-has-failed'
            : stepsSummary.allDone
              ? ' is-all-done'
              : ''
          const detailToggleAria = t(
            isStepsExpanded ? 'card.subtaskDetailCollapseAria' : 'card.subtaskDetailExpandAria',
            undefined,
            locale
          )
          const stepTooltip = stepsSummary.currentStep?.title
            ? `${stepsSummary.done}/${stepsSummary.total} · ${stepsSummary.currentStep.title} (${detailToggleAria})`
            : detailToggleAria
          const currentStepTitleHtml = stepsSummary.currentStep
            ? `<span class="task-steps-current">${esc(stepsSummary.currentStep.title)}</span>`
            : ''
          const stepsTrackClass = stepsSummary.currentStep ? 'task-steps-track is-compact' : 'task-steps-track'
          const stepsUlHtml = isStepsExpanded
            ? `<ul class="task-steps-list subtask-detail-steps-list" role="list">
                  ${child.taskSteps
                    .map(
                      (st) =>
                        `<li class="task-step-row is-${esc(st.status)}">${renderSubtaskStepStatusIcon(st.status)}<span class="task-step-title">${esc(st.title)}</span></li>`
                    )
                    .join('')}
                </ul>`
            : ''
          stepsListHtml = `<div class="subtask-detail-steps task-steps-box${stepsStateClass}${isStepsExpanded ? ' is-expanded' : ''}">
                <button class="task-steps-toggle subtask-steps-toggle" type="button" data-action="toggle-subtask-detail" data-id="${esc(child.id)}" aria-expanded="${isStepsExpanded}" aria-label="${esc(detailToggleAria)}" title="${esc(stepTooltip)}">
                  <span class="task-steps-head">
                    <svg class="task-steps-ico" viewBox="0 0 14 14" aria-hidden="true"><path d="M2.2 4.2h1.6M5.5 4.2h6.3M2.2 7h1.6M5.5 7h6.3M2.2 9.8h1.6M5.5 9.8h6.3" /></svg>
                    <span class="task-steps-count">${esc(t('card.taskStepsLabel', undefined, locale))} <span class="task-steps-num">${stepsSummary.done}/${stepsSummary.total}</span></span>
                  </span>
                  ${currentStepTitleHtml}
                  <span class="task-steps-right">
                    <span class="${stepsTrackClass}" aria-hidden="true"><span class="task-steps-fill" style="width:${stepsSummary.percent}%"></span></span>
                    ${renderSubtaskDetailChevron(isStepsExpanded)}
                  </span>
                </button>
                ${stepsUlHtml}
              </div>`
        }
        const detailActionsHtml = isFailed
          ? `<div class="subtask-detail-actions">${resumeControlsHtml}</div>`
          : ''
        detailPanelHtml = `<div class="subtask-detail-panel${isFailed ? ' is-failed' : ''}" data-subtask-detail="${esc(child.id)}">${errorBannerHtml}${promptHtml}${stepsListHtml}${detailActionsHtml}</div>`
      }

      const rowClasses = ['subtask-tree-row', `is-depth-${visualDepth}`]
      if (isNested) rowClasses.push('is-nested')
      if (hasOuterTrunk) rowClasses.push('has-outer-trunk')
      if (hasOuterTrunk2) rowClasses.push('has-outer-trunk-2')
      if (role === 'bot' || child.isBotChat) rowClasses.push('is-bot-subtask')
      if (isLast) rowClasses.push('is-last')
      if (isCurrent) rowClasses.push('is-current')
      if (busy) rowClasses.push('is-busy')
      if (isFailed) rowClasses.push('is-failed')
      else if (isWaiting) rowClasses.push('is-waiting')
      else rowClasses.push('is-running')
      if (!isFailed && node.hasInterruptedDescendant) rowClasses.push('has-interrupted-descendant')
      if (showDetailPanel) rowClasses.push('is-detail-expanded')
      if (isSubtreeCollapsed) rowClasses.push('is-subtree-collapsed')
      if (isCollapsedWithCurrent) rowClasses.push('has-collapsed-current-child')
      if (isSubtreeEntering) rowClasses.push('is-subtree-entering')

      const dotClass = isFailed
        ? 'subtask-dot is-failed'
        : isCollapsedWithRunning
          ? 'subtask-dot is-running'
          : isWaiting
            ? 'subtask-dot is-waiting'
            : 'subtask-dot is-running'
      const cliBadgeHtml = renderCliSessionBadge(child, { locale, variant: 'subtask' })
      // Only actively running leaf blocks — or collapsed intermediate branches hiding running descendants — sweep shimmer.
      const hasRunningSheen =
        !isFailed && ((!isWaiting && !node.hasRunningDescendant) || isCollapsedWithRunning)
      const sheenAttrs = hasRunningSheen
        ? ` data-subtask-sheen="1" style="--beam-delay: ${resolveGroupedSubtaskSheenDelayMs(runningSheenIndex++)}ms;"`
        : ''
      const outerTrunkHtml =
        (hasOuterTrunk ? '<span class="subtask-outer-trunk" aria-hidden="true"></span>' : '') +
        (hasOuterTrunk2 ? '<span class="subtask-outer-trunk is-depth-2" aria-hidden="true"></span>' : '')

      const isInterruptedRef = isFailed && child.bucket === 'review'
      const subtreeAttrs = hasSubtreeChildren
        ? ` data-subtask-has-children="1" data-subtask-expanded="${isSubtreeExpanded ? 'true' : 'false'}"`
        : ''
      const openTargetId = resolveSubtaskOpenTargetId(child)
      const blockOpenAttrs = openTargetId
        ? ` role="button" tabindex="0" data-subtask-open="${esc(openTargetId)}" title="${esc(openTitle)}" aria-label="${esc(openTitle)}"`
        : ''
      const blockClass = openTargetId ? 'subtask-block is-clickable' : 'subtask-block'
      return `
        <div class="${rowClasses.join(' ')}" data-subtask-row="1" data-subtask-depth="${visualDepth}" data-subtask-real-depth="${node.depth}" data-subtask-health="${health}" data-subtask-role="${role}"${subtreeAttrs}${isFailed ? ' data-subtask-failed="1"' : ''}${isInterruptedRef ? ' data-subtask-interrupted-ref="1"' : ''} data-duration-tier="${durationTier}"${sheenAttrs}>
          ${outerTrunkHtml}
          <div class="${blockClass}"${blockOpenAttrs}>
            <div class="subtask-tree-top">
              <div class="subtask-tree-main${hasSubtreeChildren ? ' has-children-toggle' : ''}">
                <div class="subtask-tree-line">
                  <span class="subtask-open-head">
                    <i class="${dotClass}" aria-hidden="true"></i>
                    ${cliBadgeHtml}
                    ${roleBadgeHtml}
                    ${depthBadgeHtml}
                    <span class="subtask-name">${esc(displayName)}</span>
                  </span>
                  ${stateTagHtml}
                  ${rowToggleHtml}
                  ${durHtml}
                </div>
                ${secondaryLabel && !showDetailPanel ? `<div class="subtask-sub">${esc(secondaryLabel)}</div>` : ''}
              </div>
              ${isFailed ? `<div class="subtask-actions">${resumeControlsHtml}</div>` : quoteBtnHtml}
            </div>
            ${detailPanelHtml}
          </div>
        </div>`
    })
    .join('')

  const failedNodes = nodes.filter(
    (node) => (node.health ?? resolveRunningNodeHealth(node.card)) === 'interrupted' || Boolean(node.isFailed ?? isFailedSubtaskCard(node.card))
  )
  const failedCount = failedNodes.length
  let batchRetryBarHtml = ''
  if (failedCount >= 2) {
    const inferred = inferDefaultBatchMode(
      failedNodes.map((node) => ({
        interruptionKind: isQuotaFailure(node.card.interruption)
          ? 'quota'
          : (node.card.interruption?.kind ?? 'failed'),
        interruptionDetail: node.card.interruption?.detail,
        defaultSelected: true
      }))
    )
    const isResume = inferred.mode === 'resume'
    const btnLabel = t(isResume ? 'panel.review.subbar.batchContinue' : 'panel.review.subbar.batchRelay', { count: failedCount }, locale)
    const btnTitle = t(isResume ? 'card.subtasksBatchContinueTitle' : 'card.subtasksBatchRetryTitle', undefined, locale)
    batchRetryBarHtml = `<div class="subtask-drawer-batch-bar" data-subtask-batch-bar="${esc(parentId)}">
          <span class="subtask-drawer-batch-note">⚠ ${esc(t('card.treeHealth.failed', { count: failedCount }, locale))}</span>
          <button class="btn btn-xs subtask-batch-retry-btn" type="button" data-action="batch-relay-open-tree" data-parent-id="${esc(parentId)}" data-default-mode="${inferred.mode}" title="${esc(btnTitle)}" aria-label="${esc(btnTitle)}">${esc(btnLabel)}</button>
        </div>`
  }

  return `
      <div class="subtask-drawer${opts.animating ? ' is-animating' : ''}" data-subtask-drawer="${esc(parentId)}" role="list" aria-label="${drawerAria}">
        ${batchRetryBarHtml}
        ${rowsHtml}
      </div>`
}
