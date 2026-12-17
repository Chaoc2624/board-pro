// Pure hierarchy grouping, counting, view derivation, and compact subtask tree rendering for the "Working" tab.
import type { InterruptionKind, ReviewCard } from '../protocol'
import { getLocale, interruptionLabel, localizeSentinelText, t, type Locale } from '../i18n/index'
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
  /** Optional unacknowledged failed/interrupted non-working cards (e.g. `bucket === 'review' && interruption`) eligible to attach under active parents. */
  failedSubtaskCards?: readonly ReviewCard[]
  locale?: Locale
}

/**
 * Resolves a node's own health state regardless of whether it currently sits in `review` or `working`
 * (an intermediate Bot held in `working` by active grandchildren can still be interrupted itself).
 */
export function resolveRunningNodeHealth(
  card: Pick<ReviewCard, 'rawState' | 'interruption' | 'workingPhase' | 'waitingForExternal' | 'waitingForChildren'>
): RunningNodeHealth {
  if (card.rawState !== 'working' && Boolean(card.interruption)) {
    return 'interrupted'
  }
  if (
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
  card: Pick<ReviewCard, 'bucket' | 'interruption'> & Partial<Pick<ReviewCard, 'rawState'>>
): boolean {
  if (!card.interruption) return false
  // Done / snoozed cards were already acknowledged by the user and must stay out of the live Working tree.
  if (card.bucket !== 'review' && card.bucket !== 'working') return false
  return card.rawState !== 'working'
}

export function computeRunningTreeHealth(
  rootCard: Pick<ReviewCard, 'rawState' | 'interruption' | 'workingPhase' | 'waitingForExternal' | 'waitingForChildren'>,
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
  const currentDotHtml = opts?.hasCurrentChild ? '<i class="subtasks-current-dot" aria-hidden="true"></i>' : ''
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
  return `${currentDotHtml}${normalHtml}${failedHtml}`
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
 * Collects all session IDs currently surfaced in the "Working" tab:
 * - every card in `bucket === 'working'` (main tasks, orphan subtasks, active subtasks)
 * - every unacknowledged failed/interrupted child subtask attached under an active `working` parent
 */
export function collectActiveWorkingProgressIds(cards: readonly ReviewCard[]): Set<string> {
  const activeIds = new Set<string>()
  const activeNormIds = new Set<string>()
  const activeReferencedChildIds = new Set<string>()
  const activeReferencedChildNormIds = new Set<string>()

  for (const card of cards) {
    if (!card?.id || card.bucket !== 'working') continue
    activeIds.add(card.id)
    const norm = normalizeId(card.id)
    if (norm) activeNormIds.add(norm)
    for (const rawCid of card.childSessionIds ?? []) {
      if (!rawCid) continue
      activeReferencedChildIds.add(rawCid)
      const cNorm = normalizeId(rawCid)
      if (cNorm) activeReferencedChildNormIds.add(cNorm)
    }
  }

  for (const card of cards) {
    if (!card?.id || activeIds.has(card.id) || !isFailedSubtaskCard(card)) continue
    const parentId = card.parentSessionId
    const parentNorm = normalizeId(parentId)
    const cardNorm = normalizeId(card.id)
    const attachedByParent = Boolean(
      (parentId && activeIds.has(parentId)) || (parentNorm && activeNormIds.has(parentNorm))
    )
    const attachedByChildList =
      activeReferencedChildIds.has(card.id) || Boolean(cardNorm && activeReferencedChildNormIds.has(cardNorm))
    if (attachedByParent || attachedByChildList) {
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

/**
 * Builds the canonical parent/child grouping, split counts, and grouped/flat views for `working` cards.
 * Guarantees:
 * - Deduplicates duplicate card IDs and duplicate child links.
 * - Guards against self-links, mutual cycles, and multi-hop cycles (never drops cards).
 * - Collapses multi-level chains (`root -> mid -> leaf`) under the top-level root task with zero duplicate flat cards.
 * - Preserves orphan running subtasks as standalone top-level items so Tab counts always match visible top-level cards.
 * - Under search/workspace filtering, retains parent groups whose children match and marks them `autoExpandForFilter`.
 */
export function buildRunningHierarchy(
  allWorkingCards: readonly ReviewCard[],
  opts: BuildRunningHierarchyOptions = {}
): RunningHierarchySummary {
  const locale = opts.locale ?? getLocale()
  const uniqueCards: ReviewCard[] = []
  const seenCardIds = new Set<string>()
  const byId = new Map<string, ReviewCard>()
  const byNormId = new Map<string, ReviewCard>()

  for (const card of allWorkingCards) {
    if (!card?.id || seenCardIds.has(card.id)) continue
    seenCardIds.add(card.id)
    uniqueCards.push(card)
    byId.set(card.id, card)
    const norm = normalizeId(card.id)
    if (norm && !byNormId.has(norm)) {
      byNormId.set(norm, card)
    }
  }

  // 1. Resolve direct parent pointer inside `working` using `parentSessionId`, backfilled by `childSessionIds`.
  const directParentById = new Map<string, string>()
  for (const card of uniqueCards) {
    if (!card.parentSessionId) continue
    const hit = byId.get(card.parentSessionId) ?? byNormId.get(normalizeId(card.parentSessionId))
    if (hit && hit.id !== card.id) {
      directParentById.set(card.id, hit.id)
    }
  }
  for (const parent of uniqueCards) {
    if (!parent.childSessionIds || parent.childSessionIds.length === 0) continue
    for (const rawChildId of parent.childSessionIds) {
      if (!rawChildId) continue
      const child = byId.get(rawChildId) ?? byNormId.get(normalizeId(rawChildId))
      if (child && child.id !== parent.id && !directParentById.has(child.id)) {
        directParentById.set(child.id, parent.id)
      }
    }
  }

  // 2. Walk ancestors with cycle detection to map every grouped child to its top-level root task.
  const rootById = new Map<string, string | null>()
  const resolveRootId = (startId: string): string | null => {
    if (rootById.has(startId)) return rootById.get(startId) ?? null
    const visited = new Set<string>([startId])
    let cur = startId
    while (true) {
      const parentId = directParentById.get(cur)
      if (!parentId) {
        const result = cur === startId ? null : cur
        rootById.set(startId, result)
        return result
      }
      if (visited.has(parentId)) {
        // Cycle detected (e.g. A -> B -> A): break cycle defensively so no card is ever dropped.
        rootById.set(startId, null)
        return null
      }
      visited.add(parentId)
      cur = parentId
    }
  }

  for (const card of uniqueCards) {
    resolveRootId(card.id)
  }

  // 3. Partition into main roots, orphan subtask roots, and DFS-ordered nested children per root.
  const directChildrenByParentId = new Map<string, ReviewCard[]>()
  const mainRoots: ReviewCard[] = []
  const orphanRoots: ReviewCard[] = []

  for (const card of uniqueCards) {
    const rootId = rootById.get(card.id) ?? null
    if (rootId) {
      const directParentId = directParentById.get(card.id) ?? rootId
      const list = directChildrenByParentId.get(directParentId) ?? []
      list.push(card)
      directChildrenByParentId.set(directParentId, list)
      continue
    }

    const hasExternalParentMeta = Boolean(
      (card.parentSessionId && card.parentSessionId.trim()) ||
        (card.parentSessionTitle && card.parentSessionTitle.trim())
    )
    // If a card had a cycle broken above, treat it as non-orphan unless it has external parent metadata without an active parent.
    const isOrphan = hasExternalParentMeta && !directParentById.has(card.id)
    if (isOrphan) {
      orphanRoots.push(card)
    } else {
      mainRoots.push(card)
    }
  }

  // 3b. Attach unacknowledged failed/interrupted child subtasks under their active parent (direct or nested).
  // Failed subtasks surface prominently at the front of their parent's drawer and NEVER inflate running `subtaskCount`.
  const failedParentById = new Map<string, string>()
  if (opts.failedSubtaskCards && opts.failedSubtaskCards.length > 0) {
    const failedSeen = new Set<string>()
    const failedById = new Map<string, ReviewCard>()
    const failedByNorm = new Map<string, ReviewCard>()
    const failedCandidates: ReviewCard[] = []
    for (const fc of opts.failedSubtaskCards) {
      if (!fc?.id || !isFailedSubtaskCard(fc) || seenCardIds.has(fc.id) || failedSeen.has(fc.id)) continue
      failedSeen.add(fc.id)
      failedCandidates.push(fc)
      failedById.set(fc.id, fc)
      const fn = normalizeId(fc.id)
      if (fn && !failedByNorm.has(fn)) failedByNorm.set(fn, fc)
    }

    for (const fc of failedCandidates) {
      if (fc.parentSessionId) {
        const hit = byId.get(fc.parentSessionId) ?? byNormId.get(normalizeId(fc.parentSessionId))
        if (hit && hit.id !== fc.id) {
          failedParentById.set(fc.id, hit.id)
          directParentById.set(fc.id, hit.id)
        }
      }
    }
    for (const activeCard of uniqueCards) {
      for (const rawCid of activeCard.childSessionIds ?? []) {
        if (!rawCid) continue
        const fc = failedById.get(rawCid) ?? failedByNorm.get(normalizeId(rawCid))
        if (fc && fc.id !== activeCard.id && !failedParentById.has(fc.id)) {
          failedParentById.set(fc.id, activeCard.id)
          directParentById.set(fc.id, activeCard.id)
        }
      }
    }

    const failedChildrenByParentId = new Map<string, ReviewCard[]>()
    for (const fc of failedCandidates) {
      const dp = failedParentById.get(fc.id)
      if (!dp) continue
      const bucket = failedChildrenByParentId.get(dp) ?? []
      bucket.push(fc)
      failedChildrenByParentId.set(dp, bucket)
    }
    for (const [parentId, failedList] of failedChildrenByParentId.entries()) {
      const existing = directChildrenByParentId.get(parentId) ?? []
      directChildrenByParentId.set(parentId, [...failedList, ...existing])
    }
  }

  const resolveNodeParentName = (parentId: string, childCard: ReviewCard): string | undefined => {
    const parentCard = byId.get(parentId)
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

  const annotateInterruptedDescendants = (nodes: RunningSubtaskNode[]): void => {
    if (nodes.length === 0) return
    const nodeById = new Map<string, RunningSubtaskNode>()
    for (const node of nodes) {
      nodeById.set(node.card.id, node)
    }
    for (const node of nodes) {
      if (node.health !== 'interrupted') continue
      const visited = new Set<string>([node.card.id])
      let curParentId = node.parentId
      while (curParentId && !visited.has(curParentId)) {
        visited.add(curParentId)
        const ancestor = nodeById.get(curParentId)
        if (!ancestor) break
        ancestor.hasInterruptedDescendant = true
        curParentId = ancestor.parentId
      }
    }
  }

  const collectDfsChildren = (rootId: string): { children: ReviewCard[]; childNodes: RunningSubtaskNode[] } => {
    const children: ReviewCard[] = []
    const childNodes: RunningSubtaskNode[] = []
    const visited = new Set<string>([rootId])
    const visit = (parentId: string, depth: number): void => {
      const direct = directChildrenByParentId.get(parentId) ?? []
      for (const ch of direct) {
        if (visited.has(ch.id)) continue
        visited.add(ch.id)
        const nested = (directChildrenByParentId.get(ch.id) ?? []).filter((gc) => !visited.has(gc.id))
        const health = resolveRunningNodeHealth(ch)
        const isFailed = health === 'interrupted' || isFailedSubtaskCard(ch)
        const role = resolveRunningNodeRole(ch)
        const parentDisplayName = resolveNodeParentName(parentId, ch)
        children.push(ch)
        childNodes.push({
          card: ch,
          depth,
          parentId,
          hasNestedChildren: nested.length > 0,
          health,
          role,
          ...(parentDisplayName ? { parentDisplayName } : {}),
          ...(isFailed ? { isFailed: true } : {})
        })
        if (nested.length > 0) {
          visit(ch.id, depth + 1)
        }
      }
    }
    visit(rootId, 1)
    annotateInterruptedDescendants(childNodes)
    return { children, childNodes }
  }

  const deriveVisibleChildNodes = (
    rootId: string,
    visibleCards: readonly ReviewCard[]
  ): RunningSubtaskNode[] => {
    if (visibleCards.length === 0) return []
    const visibleIds = new Set(visibleCards.map((c) => c.id))
    const depthById = new Map<string, number>()
    const parentByVisibleId = new Map<string, string>()
    const hasNestedSet = new Set<string>()

    for (const ch of visibleCards) {
      const dp = directParentById.get(ch.id)
      if (dp && visibleIds.has(dp) && depthById.has(dp)) {
        depthById.set(ch.id, (depthById.get(dp) ?? 1) + 1)
        parentByVisibleId.set(ch.id, dp)
        hasNestedSet.add(dp)
      } else {
        depthById.set(ch.id, 1)
        parentByVisibleId.set(ch.id, rootId)
      }
    }

    const nodes: RunningSubtaskNode[] = visibleCards.map((card) => {
      const parentId = parentByVisibleId.get(card.id) ?? rootId
      const health = resolveRunningNodeHealth(card)
      const isFailed = health === 'interrupted' || isFailedSubtaskCard(card)
      const role = resolveRunningNodeRole(card)
      const parentDisplayName = resolveNodeParentName(parentId, card)
      return {
        card,
        depth: depthById.get(card.id) ?? 1,
        parentId,
        hasNestedChildren: hasNestedSet.has(card.id),
        health,
        role,
        ...(parentDisplayName ? { parentDisplayName } : {}),
        ...(isFailed ? { isFailed: true } : {})
      }
    })
    annotateInterruptedDescendants(nodes)
    return nodes
  }

  const baseGroups: Array<{
    card: ReviewCard
    children: ReviewCard[]
    childNodes: RunningSubtaskNode[]
    isOrphanSubtask: boolean
  }> = [
    ...mainRoots.map((card) => {
      const { children, childNodes } = collectDfsChildren(card.id)
      return { card, children, childNodes, isOrphanSubtask: false }
    }),
    ...orphanRoots.map((card) => {
      const { children, childNodes } = collectDfsChildren(card.id)
      return { card, children, childNodes, isOrphanSubtask: true }
    })
  ]

  // 4. Build full flat metadata lookup (direct parent attribution for every card).
  const toFlatItem = (card: ReviewCard, isOrphanSubtask: boolean): RunningFlatItem => {
    const isFailedSubtask = isFailedSubtaskCard(card)
    const rootId = rootById.get(card.id) ?? (failedParentById.has(card.id) ? failedParentById.get(card.id)! : null)
    const hasActiveParent = Boolean(rootId)
    const directParentId = hasActiveParent ? directParentById.get(card.id) ?? rootId : null
    const parentCard = directParentId ? byId.get(directParentId) ?? null : null
    const { shortTitle, fullTitle } =
      hasActiveParent || isOrphanSubtask
        ? resolveParentShortTitle(parentCard, card.parentSessionTitle, locale)
        : { shortTitle: null, fullTitle: null }
    return {
      card,
      hasActiveParent,
      isSubtask: hasActiveParent || isOrphanSubtask,
      isOrphanSubtask,
      ...(isFailedSubtask ? { isFailedSubtask: true } : {}),
      parentShortTitle: shortTitle,
      parentFullTitle: fullTitle
    }
  }

  const isFiltered = Boolean(opts.isFiltered && opts.matchingIds)
  const matchingIds = opts.matchingIds ?? null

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
    const runningChildCount = children.length - failedChildCount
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
      groups.push(buildGroupRecord(g.card, g.children, g.childNodes, g.isOrphanSubtask, false))
      flatItems.push(toFlatItem(g.card, g.isOrphanSubtask))
      for (const child of g.children) {
        flatItems.push(toFlatItem(child, false))
      }
    }
  } else {
    for (const g of baseGroups) {
      const parentMatched = matchingIds.has(g.card.id)
      const matchedChildren = g.children.filter((ch) => matchingIds.has(ch.id))

      if (parentMatched) {
        flatItems.push(toFlatItem(g.card, g.isOrphanSubtask))
      }
      for (const ch of matchedChildren) {
        flatItems.push(toFlatItem(ch, false))
      }

      if (!parentMatched && matchedChildren.length === 0) {
        continue
      }

      if (!parentMatched && matchedChildren.length > 0) {
        // Preserve parent card when a subtask (including nested grandson workers or failed children) matches filter, and auto-expand.
        groups.push(
          buildGroupRecord(
            g.card,
            matchedChildren,
            deriveVisibleChildNodes(g.card.id, matchedChildren),
            g.isOrphanSubtask,
            true
          )
        )
      } else if (matchedChildren.length > 0 && matchedChildren.length < g.children.length) {
        groups.push(
          buildGroupRecord(
            g.card,
            matchedChildren,
            deriveVisibleChildNodes(g.card.id, matchedChildren),
            g.isOrphanSubtask,
            true
          )
        )
      } else {
        groups.push(buildGroupRecord(g.card, g.children, g.childNodes, g.isOrphanSubtask, false))
      }
    }
  }

  const mainCount = groups.length
  const subtaskCount = groups.reduce((acc, g) => acc + (g.runningChildCount ?? 0), 0)
  const failedSubtaskCount = groups.reduce((acc, g) => acc + (g.failedChildCount ?? 0), 0)

  return {
    mainCount,
    subtaskCount,
    failedSubtaskCount,
    totalCount: mainCount + subtaskCount,
    groups,
    flatItems
  }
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

export interface SubtaskTreeDrawerOptions {
  currentId: string | null
  compact: boolean
  animating?: boolean
  now?: number
  locale?: Locale
  /** Manually collapsed subtask progress/detail IDs (default-open: subtasks with steps/detail expand unless present here). */
  collapsedDetailIds?: ReadonlySet<string>
  /** Optional pre-computed tree depth metadata from `buildRunningHierarchy`. Auto-derived when omitted. */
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

export function renderSubtaskResumeControls(
  card: Pick<ReviewCard, 'id' | 'resumeSwitch'>,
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
    return `<span class="subtask-resume-split">${mainBtn}</span>`
  }

  const switchTitle = t('card.subtaskSwitchTitle', undefined, locale)
  const caretBtn = `<button class="subtask-resume-caret${opts.switcherOpen ? ' is-open' : ''}" type="button" data-action="rs-toggle" data-id="${idAttr}" title="${esc(switchTitle)}" aria-label="${esc(switchTitle)}" aria-expanded="${Boolean(opts.switcherOpen)}" ${disabledAttr}><svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.6 5 6.6 8 3.6" /></svg></button>`
  return `<span class="subtask-resume-split has-caret${opts.switcherOpen ? ' is-open' : ''}">${mainBtn}${caretBtn}</span>`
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
  const hasRunningBeam = isActuallyRunning || (isWaitingOnly && !opts.isSubtask && !isUpstreamReview)
  const durationTier = hasRunningBeam
    ? resolveWorkingDurationTier(opts.sinceMs > 0 ? Math.max(0, now - opts.sinceMs) : 0)
    : null
  const isExternalWaitingOnly =
    isWaitingOnly && Boolean(card.waitingForExternal) && card.activeChildCount === 0 && opts.workingChildCount === 0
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

function deriveFallbackDrawerNodes(
  parentId: string,
  children: readonly ReviewCard[],
  locale: Locale
): RunningSubtaskNode[] {
  const byId = new Map<string, ReviewCard>()
  const byNorm = new Map<string, ReviewCard>()
  for (const ch of children) {
    byId.set(ch.id, ch)
    const norm = normalizeId(ch.id)
    if (norm && !byNorm.has(norm)) byNorm.set(norm, ch)
  }

  const directParentById = new Map<string, string>()
  for (const ch of children) {
    if (!ch.parentSessionId) continue
    const hit = byId.get(ch.parentSessionId) ?? byNorm.get(normalizeId(ch.parentSessionId))
    if (hit && hit.id !== ch.id) {
      directParentById.set(ch.id, hit.id)
    }
  }
  for (const ch of children) {
    for (const rawCid of ch.childSessionIds ?? []) {
      const hit = byId.get(rawCid) ?? byNorm.get(normalizeId(rawCid))
      if (hit && hit.id !== ch.id && !directParentById.has(hit.id)) {
        directParentById.set(hit.id, ch.id)
      }
    }
  }

  const nestedByParent = new Map<string, ReviewCard[]>()
  const topLevel: ReviewCard[] = []
  for (const ch of children) {
    const dp = directParentById.get(ch.id)
    if (dp && dp !== ch.id) {
      const list = nestedByParent.get(dp) ?? []
      list.push(ch)
      nestedByParent.set(dp, list)
    } else {
      topLevel.push(ch)
    }
  }

  const out: RunningSubtaskNode[] = []
  const visited = new Set<string>()
  const visit = (card: ReviewCard, depth: number, pId: string): void => {
    if (visited.has(card.id)) return
    visited.add(card.id)
    const kids = (nestedByParent.get(card.id) ?? []).filter((k) => !visited.has(k.id))
    const health = resolveRunningNodeHealth(card)
    const isFailed = health === 'interrupted' || isFailedSubtaskCard(card)
    const role = resolveRunningNodeRole(card)
    const parentCard = byId.get(pId)
    const parentDisplayName = parentCard
      ? parentCard.isBotChat && parentCard.botName?.trim()
        ? compactSnippet(parentCard.botName.trim(), 28)
        : resolveParentShortTitle(parentCard, card.parentSessionTitle, locale).shortTitle ??
          resolveSubtaskDisplayName(parentCard, locale)
      : resolveParentShortTitle(null, card.parentSessionTitle, locale).shortTitle ?? undefined
    out.push({
      card,
      depth,
      parentId: pId,
      hasNestedChildren: kids.length > 0,
      health,
      role,
      ...(parentDisplayName ? { parentDisplayName } : {}),
      ...(isFailed ? { isFailed: true } : {})
    })
    for (const k of kids) {
      visit(k, depth + 1, card.id)
    }
  }
  for (const top of topLevel) visit(top, 1, parentId)
  for (const ch of children) {
    if (!visited.has(ch.id)) visit(ch, 1, parentId)
  }

  const nodeById = new Map<string, RunningSubtaskNode>()
  for (const node of out) nodeById.set(node.card.id, node)
  for (const node of out) {
    if (node.health !== 'interrupted') continue
    const seen = new Set<string>([node.card.id])
    let cur = node.parentId
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const anc = nodeById.get(cur)
      if (!anc) break
      anc.hasInterruptedDescendant = true
      cur = anc.parentId
    }
  }

  return out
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
  const nodes: readonly RunningSubtaskNode[] =
    opts.childNodes && opts.childNodes.length === children.length
      ? opts.childNodes
      : deriveFallbackDrawerNodes(parentId, children, locale)
  // Cap visual indentation at 3 levels (L2/L3/L4) so 360px narrow sidebars never overflow horizontally.
  const visualDepths = nodes.map((n) => Math.min(3, Math.max(1, n.depth)))
  let runningSheenIndex = 0

  const rowsHtml = nodes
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
      const resuming = isFailed && Boolean(opts.isResuming?.(child.id))
      const isSwitcherOpen =
        isFailed &&
        (opts.activeSwitcherCardId !== undefined
          ? opts.activeSwitcherCardId === child.id
          : Boolean(opts.renderSwitcherHtml?.(child)))
      const sinceMs = child.workingSinceAt || child.updatedAt || 0
      const elapsedMs = sinceMs > 0 ? Math.max(0, now - sinceMs) : 0
      const durationTier = !isFailed && !isWaiting && sinceMs > 0 ? resolveWorkingDurationTier(elapsedMs) : 'normal'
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
      const interruptionDetail = (child.interruption?.detail || '').trim()
      // Suppress noisy escalation envelope headers when a real error detail is already surfaced.
      const detailPrompt =
        isFailed && interruptionDetail && NOISY_WORKER_ERROR_PROMPT_RE.test(rawDetailPrompt) ? '' : rawDetailPrompt
      const interruptionKind: InterruptionKind = child.interruption?.kind ?? 'failed'
      const interruptionFullLabel = child.interruption
        ? interruptionLabel(child.interruption.kind, locale) || child.interruption.label
        : ''
      const failedShortLabel = child.interruption
        ? shortSubtaskInterruptionLabel(child.interruption.kind, locale)
        : t('card.subtaskBadge.failed', undefined, locale)
      const failedBadgeText = interruptionFullLabel || failedShortLabel
      const failedTooltip = interruptionDetail || failedBadgeText
      const hasSteps = Boolean(stepsSummary && child.taskSteps && child.taskSteps.length > 0)
      const hasDetailContent =
        hasSteps || Boolean(detailPrompt) || Boolean(isFailed && (interruptionDetail || failedBadgeText))
      const isDetailExpanded = hasDetailContent && isWorkingSubtaskDetailExpanded(child.id, opts.collapsedDetailIds)

      const detailToggleAria = t(
        isDetailExpanded ? 'card.subtaskDetailCollapseAria' : 'card.subtaskDetailExpandAria',
        undefined,
        locale
      )
      let stepsHtml = ''
      if (stepsSummary) {
        const stepTooltip = stepsSummary.currentStep?.title
          ? `${stepsSummary.done}/${stepsSummary.total} · ${stepsSummary.currentStep.title} (${detailToggleAria})`
          : detailToggleAria
        stepsHtml = `<button class="subtask-steps-hit${isDetailExpanded ? ' is-expanded' : ''}" type="button" data-action="toggle-subtask-detail" data-id="${esc(child.id)}" aria-expanded="${isDetailExpanded}" aria-label="${esc(detailToggleAria)}" title="${esc(stepTooltip)}"><span class="subtask-steps subtask-steps-btn${isDetailExpanded ? ' is-expanded' : ''}"><span>${stepsSummary.done}/${stepsSummary.total}</span>${renderSubtaskDetailChevron(isDetailExpanded)}</span></button>`
      } else if (detailPrompt || (isFailed && interruptionDetail)) {
        stepsHtml = `<button class="subtask-steps-hit is-info-only${isDetailExpanded ? ' is-expanded' : ''}" type="button" data-action="toggle-subtask-detail" data-id="${esc(child.id)}" aria-expanded="${isDetailExpanded}" aria-label="${esc(detailToggleAria)}" title="${esc(detailToggleAria)}"><span class="subtask-steps subtask-steps-btn is-info-only${isDetailExpanded ? ' is-expanded' : ''}"><span>${esc(t('card.subtaskDetailBtn', undefined, locale))}</span>${renderSubtaskDetailChevron(isDetailExpanded)}</span></button>`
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
      if (isDetailExpanded) {
        const errorBannerHtml = isFailed
          ? `<div class="subtask-detail-error" title="${esc(failedTooltip)}"><svg class="subtask-err-ico" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M8 4.8v3.8M8 11.2h.01" /></svg><span>${esc(interruptionDetail || failedBadgeText)}</span></div>`
          : ''
        const stepsListHtml =
          hasSteps && stepsSummary && child.taskSteps
            ? `<div class="subtask-detail-steps">
                <div class="subtask-detail-steps-head">
                  <span class="task-steps-count">${esc(t('card.taskStepsLabel', undefined, locale))} <span class="task-steps-num">${stepsSummary.done}/${stepsSummary.total}</span></span>
                  <span class="task-steps-track" aria-hidden="true"><span class="task-steps-fill" style="width:${stepsSummary.percent}%"></span></span>
                </div>
                <ul class="task-steps-list subtask-detail-steps-list" role="list">
                  ${child.taskSteps
                    .map(
                      (st) =>
                        `<li class="task-step-row is-${esc(st.status)}">${renderSubtaskStepStatusIcon(st.status)}<span class="task-step-title">${esc(st.title)}</span></li>`
                    )
                    .join('')}
                </ul>
              </div>`
            : ''
        const promptHtml = detailPrompt
          ? `<div class="subtask-detail-prompt"><span class="subtask-detail-prompt-prefix">${esc(t('card.taskPrefix', undefined, locale))}</span>${esc(detailPrompt)}</div>`
          : ''
        const detailActionsHtml = isFailed
          ? `<div class="subtask-detail-actions">${resumeControlsHtml}</div>`
          : ''
        detailPanelHtml = `<div class="subtask-detail-panel${isFailed ? ' is-failed' : ''}" data-subtask-detail="${esc(child.id)}">${errorBannerHtml}${stepsListHtml}${promptHtml}${detailActionsHtml}</div>`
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
      if (isDetailExpanded) rowClasses.push('is-detail-expanded')

      const dotClass = isFailed
        ? 'subtask-dot is-failed'
        : isWaiting
          ? 'subtask-dot is-waiting'
          : 'subtask-dot is-running'
      const cliBadgeHtml = renderCliSessionBadge(child, { locale, variant: 'subtask' })
      const hasRunningSheen = !isFailed && !isWaiting
      const sheenAttrs = hasRunningSheen
        ? ` data-subtask-sheen="1" style="--beam-delay: ${resolveGroupedSubtaskSheenDelayMs(runningSheenIndex++)}ms;"`
        : ''
      const outerTrunkHtml =
        (hasOuterTrunk ? '<span class="subtask-outer-trunk" aria-hidden="true"></span>' : '') +
        (hasOuterTrunk2 ? '<span class="subtask-outer-trunk is-depth-2" aria-hidden="true"></span>' : '')

      const hasStepsHit = Boolean(stepsHtml)
      return `
        <div class="${rowClasses.join(' ')}" data-subtask-row="1" data-subtask-depth="${visualDepth}" data-subtask-real-depth="${node.depth}" data-subtask-health="${health}" data-subtask-role="${role}"${isFailed ? ' data-subtask-failed="1"' : ''} data-duration-tier="${durationTier}"${sheenAttrs}>
          ${outerTrunkHtml}
          <div class="subtask-tree-top">
            <div class="subtask-tree-main${hasStepsHit ? ' has-steps-hit' : ''}" role="button" tabindex="0" data-action="open" data-id="${esc(child.id)}" data-subtask-open="${esc(child.id)}" title="${esc(openTitle)}" aria-label="${esc(openTitle)}">
              <div class="subtask-tree-line">
                <span class="subtask-open-head">
                  <i class="${dotClass}" aria-hidden="true"></i>
                  ${cliBadgeHtml}
                  ${roleBadgeHtml}
                  ${depthBadgeHtml}
                  <span class="subtask-name">${esc(displayName)}</span>
                  ${stateTagHtml}
                </span>
                ${stepsHtml}
                ${durHtml}
              </div>
              ${secondaryLabel && !isDetailExpanded ? `<div class="subtask-sub">${esc(secondaryLabel)}</div>` : ''}
            </div>
            ${isFailed ? `<div class="subtask-actions">${resumeControlsHtml}</div>` : quoteBtnHtml}
          </div>
          ${detailPanelHtml}
        </div>`
    })
    .join('')

  return `
      <div class="subtask-drawer${opts.animating ? ' is-animating' : ''}" data-subtask-drawer="${esc(parentId)}" role="list" aria-label="${drawerAria}">
        ${rowsHtml}
      </div>`
}
