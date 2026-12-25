// Pure daily worklog storage, history backfill, deduplication, and Markdown report generator for Board Pro.
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type {
  LiveSession,
  NeedsYouItem,
  ReviewCard,
  TodoItem,
  WorklogCommit,
  WorklogDaySummary,
  WorklogEntry,
  WorklogKind,
  WorklogSnapshot,
  WorklogSource,
  WorklogSummaryProjectStat,
  WorklogSummaryRange,
  WorklogSummaryReport,
  WorklogSummaryRow,
  WorklogSummaryStateNode
} from './protocol'
import { compactReply } from './state'
import { getLocale, localizeSentinelText, t, type Locale } from './i18n/index'
import { JsonRecordMapSizer, STORAGE_SAFE_BUDGET_BYTES, truncateText } from './storageBudget'

export interface PersistedWorklogStore {
  version: 1
  entries: Record<string, WorklogEntry>
}

export interface HistorySessionRow {
  sessionId: string
  agent: string
  title: string
  workspaceId: string | null
  branch: string | null
  createdAt: number | null
  updatedAt: number
  messageCount: number
  totalTokens: number
  running: boolean
}

export interface WorkspaceMeta {
  id: string
  name: string
  project?: string | null
  branch?: string | null
  path?: string | null
}

const WORKLOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const WORKLOG_MAX_ENTRIES = 600
const SOURCE_RANK: Record<WorklogSource, number> = {
  history: 1,
  live: 2,
  completed: 3
}

export function emptyWorklogStore(): PersistedWorklogStore {
  return { version: 1, entries: {} }
}

/** Formats epoch ms into local YYYY-MM-DD so day boundaries match the user's clock. */
export function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function recentLocalDates(now: number, spanDays: number): string[] {
  const count = Math.max(1, Math.min(90, Math.floor(spanDays)))
  const base = new Date(now)
  base.setHours(12, 0, 0, 0)
  const result: string[] = []
  for (let i = 0; i < count; i += 1) {
    const d = new Date(base.getTime() - i * 24 * 60 * 60 * 1000)
    result.push(formatLocalDate(d.getTime()))
  }
  return result
}

function normalizeBareId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeCommits(raw: unknown): WorklogCommit[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const seen = new Set<string>()
  const out: WorklogCommit[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const c = item as Partial<WorklogCommit>
    const sha = typeof c.sha === 'string' ? c.sha.trim().slice(0, 12) : ''
    const subject = typeof c.subject === 'string' ? c.subject.trim() : ''
    const at = typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : 0
    if (!sha || !subject || seen.has(sha)) continue
    seen.add(sha)
    out.push({ sha, subject, at })
  }
  return out.length > 0 ? out.slice(0, 8) : undefined
}

function mergeCommits(a?: readonly WorklogCommit[], b?: readonly WorklogCommit[]): WorklogCommit[] | undefined {
  const combined = [...(a ?? []), ...(b ?? [])]
  if (combined.length === 0) return undefined
  const bySha = new Map<string, WorklogCommit>()
  for (const c of combined) {
    if (!c.sha || !c.subject) continue
    if (!bySha.has(c.sha)) bySha.set(c.sha, c)
  }
  return [...bySha.values()].sort((x, y) => y.at - x.at).slice(0, 8)
}

export function normalizeWorklogStore(raw: unknown): PersistedWorklogStore {
  if (!raw || typeof raw !== 'object') return emptyWorklogStore()
  const obj = raw as { version?: number; entries?: Record<string, unknown> }
  if (obj.version !== 1 || !obj.entries || typeof obj.entries !== 'object') {
    return emptyWorklogStore()
  }
  const entries: Record<string, WorklogEntry> = {}
  for (const [key, val] of Object.entries(obj.entries)) {
    if (!val || typeof val !== 'object') continue
    const e = val as Partial<WorklogEntry>
    const id = typeof e.id === 'string' && e.id ? e.id : key
    const at = typeof e.at === 'number' && Number.isFinite(e.at) && e.at > 0 ? e.at : 0
    const date = typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : at > 0 ? formatLocalDate(at) : ''
    if (!id || !date) continue
    const kind: WorklogKind = e.kind === 'decision' || e.kind === 'todo' ? e.kind : 'session'
    const source: WorklogSource = e.source === 'completed' || e.source === 'history' ? e.source : 'live'
    const commits = normalizeCommits(e.commits)
    entries[id] = {
      id,
      date,
      at,
      project: typeof e.project === 'string' && e.project.trim() ? e.project.trim() : '未分组项目',
      workspace: typeof e.workspace === 'string' && e.workspace.trim() ? e.workspace.trim() : '未分组工作区',
      ...(typeof e.workspaceId === 'string' && e.workspaceId ? { workspaceId: e.workspaceId } : {}),
      ...(typeof e.branch === 'string' && e.branch ? { branch: e.branch } : {}),
      agent: typeof e.agent === 'string' && e.agent.trim() ? e.agent.trim() : 'agent',
      ...(typeof e.sessionId === 'string' && e.sessionId ? { sessionId: e.sessionId } : {}),
      title: typeof e.title === 'string' && e.title.trim() ? e.title.trim() : '未命名任务',
      summary: typeof e.summary === 'string' ? e.summary.trim() : '',
      kind,
      source,
      ...(typeof e.parentSessionId === 'string' && e.parentSessionId ? { parentSessionId: e.parentSessionId } : {}),
      ...(typeof e.ownerBotName === 'string' && e.ownerBotName ? { ownerBotName: e.ownerBotName } : {}),
      ...(e.isSubtask ? { isSubtask: true } : {}),
      ...(commits ? { commits } : {}),
      ...(typeof e.messageCount === 'number' && Number.isFinite(e.messageCount) ? { messageCount: e.messageCount } : {}),
      ...(typeof e.totalTokens === 'number' && Number.isFinite(e.totalTokens) ? { totalTokens: e.totalTokens } : {})
    }
  }
  return { version: 1, entries }
}

export function makeSessionWorklogId(date: string, sessionId: string): string {
  return `wl:${date}:s:${normalizeBareId(sessionId)}`
}

export function pruneWorklogStore(store: PersistedWorklogStore, now: number): PersistedWorklogStore {
  const cutoff = now - WORKLOG_RETENTION_MS
  const surviving = Object.values(store.entries)
    .filter((e) => e.at <= 0 || e.at >= cutoff)
    .sort((a, b) => b.at - a.at)
    .slice(0, WORKLOG_MAX_ENTRIES)
  const entries: Record<string, WorklogEntry> = {}
  for (const e of surviving) entries[e.id] = e
  return { version: 1, entries }
}

/**
 * Merges `incoming` worklog entries into `current` by entry key.
 * When both stores contain the same key, keeps the newer entry (`at`); on equal timestamps,
 * keeps the entry with higher source precedence (`completed > live > history`).
 */
export function mergeWorklogStores(
  current: PersistedWorklogStore,
  incoming: PersistedWorklogStore,
  now = Date.now()
): { store: PersistedWorklogStore; added: number; replaced: number } {
  const entries: Record<string, WorklogEntry> = { ...current.entries }
  let added = 0
  let replaced = 0
  for (const [id, inc] of Object.entries(incoming.entries)) {
    const cur = entries[id]
    if (!cur) {
      entries[id] = inc
      added += 1
      continue
    }
    const incNewer =
      inc.at > cur.at ||
      (inc.at === cur.at && SOURCE_RANK[inc.source] > SOURCE_RANK[cur.source])
    if (incNewer) {
      entries[id] = inc
      replaced += 1
    }
  }
  return {
    store: pruneWorklogStore({ version: 1, entries }, now),
    added,
    replaced
  }
}

export function upsertWorklogEntry(
  prev: PersistedWorklogStore,
  incoming: WorklogEntry,
  now = Date.now()
): { store: PersistedWorklogStore; changed: boolean } {
  const existing = prev.entries[incoming.id]
  if (!existing) {
    const next = pruneWorklogStore(
      { version: 1, entries: { ...prev.entries, [incoming.id]: incoming } },
      now
    )
    return { store: next, changed: true }
  }

  const incomingStronger = SOURCE_RANK[incoming.source] >= SOURCE_RANK[existing.source]
  const mergedSummary =
    incomingStronger && incoming.summary
      ? incoming.summary
      : existing.summary || incoming.summary
  const mergedTitle =
    incomingStronger && incoming.title && incoming.title !== '未命名任务'
      ? incoming.title
      : existing.title || incoming.title
  const mergedSource: WorklogSource =
    SOURCE_RANK[incoming.source] >= SOURCE_RANK[existing.source] ? incoming.source : existing.source
  const mergedKind: WorklogKind =
    existing.kind === 'decision' || existing.kind === 'todo' ? existing.kind : incoming.kind
  const mergedCommits = mergeCommits(existing.commits, incoming.commits)

  const merged: WorklogEntry = {
    id: existing.id,
    date: existing.date,
    at: Math.max(existing.at, incoming.at),
    project: incoming.project && incoming.project !== '未分组项目' ? incoming.project : existing.project,
    workspace: incoming.workspace && incoming.workspace !== '未分组工作区' ? incoming.workspace : existing.workspace,
    ...(incoming.workspaceId || existing.workspaceId ? { workspaceId: incoming.workspaceId || existing.workspaceId } : {}),
    ...(incoming.branch || existing.branch ? { branch: incoming.branch || existing.branch } : {}),
    agent: incoming.agent && incoming.agent !== 'agent' ? incoming.agent : existing.agent,
    ...(incoming.sessionId || existing.sessionId ? { sessionId: incoming.sessionId || existing.sessionId } : {}),
    title: mergedTitle,
    summary: mergedSummary,
    kind: mergedKind,
    source: mergedSource,
    ...(incoming.parentSessionId || existing.parentSessionId
      ? { parentSessionId: incoming.parentSessionId || existing.parentSessionId }
      : {}),
    ...(incoming.ownerBotName || existing.ownerBotName
      ? { ownerBotName: incoming.ownerBotName || existing.ownerBotName }
      : {}),
    ...(incoming.isSubtask || existing.isSubtask ? { isSubtask: true } : {}),
    ...(mergedCommits ? { commits: mergedCommits } : {}),
    ...(Math.max(existing.messageCount ?? 0, incoming.messageCount ?? 0) > 0
      ? { messageCount: Math.max(existing.messageCount ?? 0, incoming.messageCount ?? 0) }
      : {}),
    ...(Math.max(existing.totalTokens ?? 0, incoming.totalTokens ?? 0) > 0
      ? { totalTokens: Math.max(existing.totalTokens ?? 0, incoming.totalTokens ?? 0) }
      : {})
  }

  const changed = JSON.stringify(existing) !== JSON.stringify(merged)
  if (!changed) return { store: prev, changed: false }
  return {
    store: {
      version: 1,
      entries: { ...prev.entries, [merged.id]: merged }
    },
    changed: true
  }
}

export function recordSessionToWorklog(
  prev: PersistedWorklogStore,
  session: LiveSession,
  source: 'live' | 'completed',
  now: number,
  commits?: readonly WorklogCommit[],
  branch?: string | null
): { store: PersistedWorklogStore; changed: boolean } {
  const ts = session.updatedAt > 0 ? session.updatedAt : now
  const date = formatLocalDate(ts)
  const summary = compactReply(session.lastAssistantMessage, 220)
  const project = (session.repo || '').trim() || (session.isBotChat ? 'Bots' : session.workspace || '未分组项目')
  const workspace = session.botName || session.workspace || '未分组工作区'
  const isSubtask = Boolean(
    session.hasLiveParent ||
      session.parentSessionId ||
      session.isDispatchedWorkerPrompt ||
      session.isSupervisedWorker ||
      (!session.isBotChat && session.ownerBotName)
  )
  const entry: WorklogEntry = {
    id: makeSessionWorklogId(date, session.id),
    date,
    at: ts,
    project,
    workspace,
    ...(session.worktreeId ? { workspaceId: session.worktreeId } : {}),
    ...(branch ? { branch } : {}),
    agent: session.agent || 'agent',
    sessionId: session.id,
    title: (session.title || '').trim() || workspace,
    summary,
    kind: 'session',
    source,
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.ownerBotName ? { ownerBotName: session.ownerBotName } : {}),
    ...(isSubtask ? { isSubtask: true } : {}),
    ...(commits && commits.length > 0 ? { commits: [...commits] } : {})
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function recordDecisionToWorklog(
  prev: PersistedWorklogStore,
  item: NeedsYouItem,
  answer: string,
  now: number,
  locale: Locale = getLocale()
): { store: PersistedWorklogStore; changed: boolean } {
  const date = formatLocalDate(now)
  const entry: WorklogEntry = {
    id: `wl:${date}:item:${item.number || item.uid}`,
    date,
    at: now,
    project: 'Bots',
    workspace: item.botName,
    agent: 'antigravity',
    ...(item.chatId ? { sessionId: item.chatId } : {}),
    title: t('worklog.decisionTitle', { num: item.number, title: item.title }, locale),
    summary: compactReply(t('worklog.decisionSummary', { answer }, locale), 220),
    kind: 'decision',
    source: 'completed'
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function recordTodoDoneToWorklog(
  prev: PersistedWorklogStore,
  todo: { id: string; title: string; notes: string; project?: string | null; workspaceName?: string | null; workspaceId?: string | null; linkedSessionId?: string | null; linkedAgent?: string | null },
  now: number,
  locale: Locale = getLocale()
): { store: PersistedWorklogStore; changed: boolean } {
  const date = formatLocalDate(now)
  const entry: WorklogEntry = {
    id: `wl:${date}:todo:${todo.id}`,
    date,
    at: now,
    project: (todo.project || '').trim() || (todo.workspaceName || '').trim() || '待办事项',
    workspace: (todo.workspaceName || '').trim() || (todo.project || '').trim() || '待办事项',
    ...(todo.workspaceId ? { workspaceId: todo.workspaceId } : {}),
    agent: todo.linkedAgent || 'manual',
    ...(todo.linkedSessionId ? { sessionId: todo.linkedSessionId } : {}),
    title: todo.title,
    summary: compactReply(todo.notes || t('worklog.todoDoneSummary', undefined, locale), 220),
    kind: 'todo',
    source: 'completed'
  }
  return upsertWorklogEntry(prev, entry, now)
}

export function mergeHistorySessions(
  prev: PersistedWorklogStore,
  historySessions: readonly HistorySessionRow[],
  workspacesById: ReadonlyMap<string, WorkspaceMeta>,
  now: number,
  lookbackDays = 14
): { store: PersistedWorklogStore; changed: boolean } {
  const cutoff = now - lookbackDays * 24 * 60 * 60 * 1000
  let store = prev
  let anyChanged = false

  for (const h of historySessions) {
    if (!h.sessionId || !h.updatedAt || h.updatedAt < cutoff) continue
    if (h.messageCount <= 0 && !h.title?.trim()) continue
    const ws = h.workspaceId ? workspacesById.get(h.workspaceId) : undefined
    const date = formatLocalDate(h.updatedAt)
    const project = (ws?.project || ws?.name || '未分组项目').trim()
    const workspace = (ws?.name || '未分组工作区').trim()
    const entry: WorklogEntry = {
      id: makeSessionWorklogId(date, h.sessionId),
      date,
      at: h.updatedAt,
      project,
      workspace,
      ...(h.workspaceId ? { workspaceId: h.workspaceId } : {}),
      ...(h.branch || ws?.branch ? { branch: h.branch || ws?.branch || undefined } : {}),
      agent: h.agent || 'agent',
      sessionId: h.sessionId,
      title: compactReply(h.title || workspace, 96) || workspace,
      summary: '',
      kind: 'session',
      source: 'history',
      messageCount: h.messageCount,
      totalTokens: h.totalTokens
    }
    const res = upsertWorklogEntry(store, entry, now)
    store = res.store
    if (res.changed) anyChanged = true
  }

  return { store, changed: anyChanged }
}

const NOISE_TITLE_RE = /^(tidy-up|home)$/i
const GENERIC_AGENT_TITLE_RE = /^(claude|codex|antigravity|omp|opencode|cursor|gemini|pi|droid)\s+[0-9a-f]{6,}$/i
const SUBTASK_TITLE_RE = /^(you are working inside orca|任务[:：]|跟进(?:优化)?任务[:：]|子任务[:：])/i
const STOP_TOKENS = new Set([
  'head',
  'main',
  'master',
  'feat',
  'fix',
  'dev',
  'local',
  'orca',
  'bots',
  'task',
  'work',
  'v0',
  'v1',
  'v2'
])

function isNoiseWorklogEntry(e: WorklogEntry): boolean {
  if (e.kind !== 'session' || e.source !== 'history') return false
  if (e.summary || (e.commits && e.commits.length > 0)) return false
  if (e.project !== '未分组项目' && e.workspaceId) return false
  const title = (e.title || '').trim()
  if (!title) return true
  if (NOISE_TITLE_RE.test(title)) return true
  if (GENERIC_AGENT_TITLE_RE.test(title) && (e.messageCount ?? 0) <= 2) return true
  return false
}

function isSubtaskWorklogEntry(e: WorklogEntry): boolean {
  if (e.kind !== 'session') return false
  if (e.isSubtask || e.parentSessionId || e.ownerBotName) return true
  const title = (e.title || '').trim()
  if (SUBTASK_TITLE_RE.test(title)) return true
  if (e.project === '未分组项目' && !e.workspaceId && e.source === 'history') {
    return true
  }
  return false
}

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const matches = (text || '').toLowerCase().match(/[a-z][a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) ?? []
  for (const raw of matches) {
    if (STOP_TOKENS.has(raw)) continue
    tokens.add(raw)
  }
  return tokens
}

function cleanDisplayTitle(e: WorklogEntry, locale: Locale = getLocale()): string {
  const title = (e.title || '').trim()
  if (/^you are working inside orca/i.test(title)) {
    return e.branch && e.branch !== 'HEAD'
      ? t('worklog.subtaskBranch', { branch: e.branch }, locale)
      : t('worklog.subtaskAgent', { agent: e.agent }, locale)
  }
  return title || e.workspace
}

/**
 * Cleans system noise and attaches subtask/ephemeral-worktree entries as nested `children`
 * under their parent Bot or workspace card on the same day.
 */
export function groupWorklogEntriesByParent(
  rawEntries: readonly WorklogEntry[],
  locale: Locale = getLocale()
): WorklogEntry[] {
  const cleaned = rawEntries.filter((e) => !isNoiseWorklogEntry(e))
  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of cleaned) {
    const list = byDate.get(e.date) ?? []
    const { children: _drop, ...rest } = e
    list.push({ ...rest, title: cleanDisplayTitle(e, locale) })
    byDate.set(e.date, list)
  }

  const out: WorklogEntry[] = []

  for (const dayList of byDate.values()) {
    const parents: WorklogEntry[] = []
    const subtasks: WorklogEntry[] = []

    for (const e of dayList) {
      if (isSubtaskWorklogEntry(e)) subtasks.push(e)
      else parents.push(e)
    }

    const sessionParents = parents.filter((p) => p.kind === 'session')
    const attachableParents = sessionParents.length > 0 ? sessionParents : parents

    const parentByBareSession = new Map<string, WorklogEntry>()
    const parentTokens = new Map<string, Set<string>>()
    for (const p of attachableParents) {
      const bare = normalizeBareId(p.sessionId)
      if (bare) parentByBareSession.set(bare, p)
      parentTokens.set(p.id, extractMatchTokens([p.project, p.workspace, p.branch, p.title, p.summary].filter(Boolean).join(' ')))
    }

    const childrenByParentId = new Map<string, WorklogEntry[]>()
    const attach = (parent: WorklogEntry, child: WorklogEntry): void => {
      const list = childrenByParentId.get(parent.id) ?? []
      list.push(child)
      childrenByParentId.set(parent.id, list)
    }

    const orphans: WorklogEntry[] = []
    for (const sub of subtasks) {
      let target: WorklogEntry | undefined

      // 1. Exact parentSessionId match.
      const parentBare = normalizeBareId(sub.parentSessionId)
      if (parentBare) {
        target = parentByBareSession.get(parentBare)
      }

      // 2. Owning Bot match (closest timestamp on same day).
      if (!target && sub.ownerBotName) {
        const botCandidates = attachableParents.filter((p) => p.workspace === sub.ownerBotName || p.project === sub.ownerBotName)
        if (botCandidates.length > 0) {
          botCandidates.sort((a, b) => Math.abs(a.at - sub.at) - Math.abs(b.at - sub.at))
          target = botCandidates[0]
        }
      }

      // 3. Lexical / project / branch / title overlap match with a real same-day parent card.
      if (!target && attachableParents.length > 0) {
        const subTokens = extractMatchTokens([sub.project, sub.workspace, sub.branch, sub.title].filter(Boolean).join(' '))
        let bestScore = 0
        let bestCandidate: WorklogEntry | undefined
        for (const p of attachableParents) {
          let score = 0
          if (sub.project !== '未分组项目' && p.project === sub.project) score += 4
          const pTok = parentTokens.get(p.id)!
          for (const tok of subTokens) {
            if (pTok.has(tok)) score += tok.length >= 4 ? 2 : 1
          }
          // Prefer parents within +/- 4 hours of the subtask.
          const deltaHrs = Math.abs(p.at - sub.at) / 3_600_000
          if (score > 0 && deltaHrs <= 4) score += 1
          if (
            score > bestScore ||
            (score > 0 && score === bestScore && bestCandidate && Math.abs(p.at - sub.at) < Math.abs(bestCandidate.at - sub.at))
          ) {
            bestScore = score
            bestCandidate = p
          }
        }
        if (bestScore >= 2 && bestCandidate) {
          target = bestCandidate
        }
      }

      // 4. Explicit dispatched worker fallback -> closest Bot or same-day parent within 6 hours.
      const isExplicitWorker = Boolean(
        sub.isSubtask ||
          sub.parentSessionId ||
          sub.ownerBotName ||
          SUBTASK_TITLE_RE.test(sub.title) ||
          sub.title.startsWith('子任务 (') ||
          sub.title.startsWith('派发子任务 (') ||
          sub.title.startsWith('Subtask (') ||
          sub.title.startsWith('Dispatched subtask (')
      )
      if (!target && isExplicitWorker && attachableParents.length > 0) {
        const withinWindow = attachableParents.filter((p) => Math.abs(p.at - sub.at) <= 6 * 3_600_000)
        const pool = withinWindow.length > 0 ? withinWindow : attachableParents
        const botPool = pool.filter((p) => p.project === 'Bots')
        const pickFrom = botPool.length > 0 ? botPool : pool
        pickFrom.sort((a, b) => Math.abs(a.at - sub.at) - Math.abs(b.at - sub.at))
        target = pickFrom[0]
      }

      if (target) {
        attach(target, sub)
      } else {
        // Standalone ungrouped session: use branch name when meaningful instead of "未分组项目".
        const fallbackProject =
          sub.project !== '未分组项目'
            ? sub.project
            : sub.branch && sub.branch !== 'HEAD'
              ? sub.branch
              : '独立会话'
        orphans.push({ ...sub, project: fallbackProject })
      }
    }

    for (const p of parents) {
      const kids = childrenByParentId.get(p.id)
      if (kids && kids.length > 0) {
        kids.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
        out.push({ ...p, children: kids })
      } else {
        out.push(p)
      }
    }
    for (const o of orphans) {
      out.push(o)
    }
  }

  return out.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
}

export function buildWorklogSnapshot(
  store: PersistedWorklogStore,
  now: number,
  spanDays = 14,
  locale: Locale = getLocale()
): WorklogSnapshot {
  const dates = recentLocalDates(now, spanDays)
  const dateSet = new Set(dates)
  const rawInWindow = Object.values(store.entries).filter((e) => dateSet.has(e.date))
  const entries = groupWorklogEntriesByParent(rawInWindow, locale)

  const byDate = new Map<string, { count: number; projects: Set<string> }>()
  const projectCounts = new Map<string, number>()
  const agentSet = new Set<string>()

  for (const d of dates) {
    byDate.set(d, { count: 0, projects: new Set<string>() })
  }
  for (const e of entries) {
    const bucket = byDate.get(e.date)
    if (bucket) {
      bucket.count += 1
      bucket.projects.add(e.project)
    }
    projectCounts.set(e.project, (projectCounts.get(e.project) ?? 0) + 1)
    if (e.agent) agentSet.add(e.agent)
    for (const child of e.children ?? []) {
      if (child.agent) agentSet.add(child.agent)
    }
  }

  const days: WorklogDaySummary[] = dates.map((date) => {
    const b = byDate.get(date)!
    return { date, count: b.count, projects: [...b.projects] }
  })
  const projects = [...projectCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .map(([name]) => name)
  const agents = [...agentSet].sort((a, b) => a.localeCompare(b))

  return { entries, days, projects, agents, refreshedAt: now }
}

export function renderWorklogMarkdown(
  entries: readonly WorklogEntry[],
  options: { date?: string; spanDays?: number; project?: string; now?: number; locale?: Locale } = {}
): string {
  const locale = options.locale ?? getLocale()
  const now = options.now ?? Date.now()
  const targetDates = options.date
    ? new Set([options.date])
    : new Set(recentLocalDates(now, options.spanDays ?? 1))
  const projectFilter = (options.project || '').trim()
  const grouped = groupWorklogEntriesByParent(entries, locale)
  const filtered = grouped
    .filter((e) => targetDates.has(e.date) && (!projectFilter || e.project === projectFilter))
    .sort((a, b) => b.at - a.at)

  const headerLabel = options.date
    ? t('worklog.md.titleDate', { date: options.date }, locale)
    : (options.spanDays ?? 1) <= 1
      ? t('worklog.md.titleToday', { date: formatLocalDate(now) }, locale)
      : t('worklog.md.titleSpan', { days: options.spanDays ?? 1 }, locale)

  if (filtered.length === 0) {
    return `# ${headerLabel}\n\n${t('worklog.md.empty', undefined, locale)}`
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of filtered) {
    const list = byDate.get(e.date) ?? []
    list.push(e)
    byDate.set(e.date, list)
  }

  const openParen = locale === 'zh' ? '（' : ' ('
  const closeParen = locale === 'zh' ? '）' : ')'
  const lines: string[] = [`# ${headerLabel}`, '']
  for (const [date, dayEntries] of [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]))) {
    lines.push(`## ${t('worklog.md.dayHeading', { date, count: dayEntries.length }, locale)}`, '')
    const byProject = new Map<string, WorklogEntry[]>()
    for (const e of dayEntries) {
      const list = byProject.get(e.project) ?? []
      list.push(e)
      byProject.set(e.project, list)
    }
    for (const [proj, list] of byProject.entries()) {
      lines.push(`### ${localizeSentinelText(proj, locale) || proj}`)
      for (const e of list) {
        const d = new Date(e.at)
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        const meta = [e.agent, e.branch].filter(Boolean).join(' · ')
        lines.push(`- **${e.title}**${openParen}${hhmm}${meta ? ` · ${meta}` : ''}${closeParen}`)
        if (e.summary) lines.push(`  - ${e.summary}`)
        if (e.commits && e.commits.length > 0) {
          for (const c of e.commits.slice(0, 3)) {
            lines.push(`  - Commit \`${c.sha}\`: ${c.subject}`)
          }
        }
        if (e.children && e.children.length > 0) {
          const subPrefix = t('worklog.md.subtaskPrefix', undefined, locale)
          for (const child of e.children) {
            const cd = new Date(child.at)
            const chhmm = `${String(cd.getHours()).padStart(2, '0')}:${String(cd.getMinutes()).padStart(2, '0')}`
            const cmeta = [child.agent, child.branch].filter(Boolean).join(' · ')
            lines.push(`  - ${subPrefix}${child.title}${openParen}${chhmm}${cmeta ? ` · ${cmeta}` : ''}${closeParen}`)
          }
        }
      }
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}

function resolveSummaryWindow(
  range: WorklogSummaryRange,
  now: number,
  explicitDate?: string,
  locale: Locale = getLocale()
): { label: string; match: (e: WorklogEntry) => boolean; date?: string } {
  const today = formatLocalDate(now)
  const yesterday = formatLocalDate(now - 24 * 60 * 60 * 1000)

  if (range === '24h') {
    const cutoff = now - 24 * 60 * 60 * 1000
    return { label: t('worklog.summary.win24h', undefined, locale), match: (e) => e.at >= cutoff }
  }
  if (range === 'yesterday') {
    return { label: t('worklog.summary.winYesterday', { date: yesterday }, locale), date: yesterday, match: (e) => e.date === yesterday }
  }
  if (range === '3d') {
    const dates = new Set(recentLocalDates(now, 3))
    return { label: t('worklog.summary.win3d', undefined, locale), match: (e) => dates.has(e.date) }
  }
  if (range === '7d') {
    const dates = new Set(recentLocalDates(now, 7))
    return { label: t('worklog.summary.win7d', undefined, locale), match: (e) => dates.has(e.date) }
  }
  if (range === 'date' && explicitDate && /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    return { label: t('worklog.summary.winDate', { date: explicitDate }, locale), date: explicitDate, match: (e) => e.date === explicitDate }
  }
  return { label: t('worklog.summary.winToday', { date: today }, locale), date: today, match: (e) => e.date === today }
}

function escapeMdCell(raw: string): string {
  return (raw || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

export function buildWorklogSummary(
  rawEntries: readonly WorklogEntry[],
  options: {
    range: WorklogSummaryRange
    date?: string
    project?: string
    now?: number
    liveCards?: readonly ReviewCard[]
    todos?: readonly TodoItem[]
    locale?: Locale
  }
): WorklogSummaryReport {
  const locale = options.locale ?? getLocale()
  const now = options.now ?? Date.now()
  const win = resolveSummaryWindow(options.range, now, options.date, locale)
  const projectFilter = (options.project || '').trim()

  const grouped = groupWorklogEntriesByParent(rawEntries, locale)
  const matched = grouped.filter((e) => win.match(e) && (!projectFilter || e.project === projectFilter))

  const liveCardBySession = new Map<string, ReviewCard>()
  for (const c of options.liveCards ?? []) {
    const bare = normalizeBareId(c.id)
    if (bare) liveCardBySession.set(bare, c)
    const chatBare = normalizeBareId(c.itemChatId)
    if (chatBare && !liveCardBySession.has(chatBare)) liveCardBySession.set(chatBare, c)
  }

  let totalSubtasks = 0
  let totalCommits = 0
  let totalDecisions = 0
  let totalTodosDone = 0
  let totalTokens = 0

  let activeStateCount = 0
  let decisionStateCount = 0
  let doneStateCount = 0

  const projectMap = new Map<string, WorklogSummaryProjectStat>()
  const rows: WorklogSummaryRow[] = []

  for (const e of matched) {
    const children = e.children ?? []
    const subtaskCount = children.length
    const commitCount = (e.commits?.length ?? 0) + children.reduce((acc, c) => acc + (c.commits?.length ?? 0), 0)
    const msgCount = (e.messageCount ?? 0) + children.reduce((acc, c) => acc + (c.messageCount ?? 0), 0)
    const tokens = (e.totalTokens ?? 0) + children.reduce((acc, c) => acc + (c.totalTokens ?? 0), 0)

    totalSubtasks += subtaskCount
    totalCommits += commitCount
    totalTokens += tokens

    const liveCard = e.sessionId ? liveCardBySession.get(normalizeBareId(e.sessionId)) : undefined
    let status: WorklogSummaryRow['status'] = 'done'
    let statusLabel = t('worklog.summary.status.done', undefined, locale)

    if (e.kind === 'decision' || liveCard?.needsDecision) {
      status = 'decision'
      statusLabel =
        e.kind === 'decision'
          ? t('worklog.summary.status.decided', undefined, locale)
          : t('worklog.summary.status.needsDecision', undefined, locale)
      totalDecisions += 1
      decisionStateCount += 1
    } else if (liveCard?.bucket === 'working') {
      status = 'active'
      statusLabel = t('worklog.summary.status.working', undefined, locale)
      activeStateCount += 1
    } else if (liveCard?.bucket === 'review') {
      status = 'active'
      statusLabel = t('worklog.summary.status.review', undefined, locale)
      activeStateCount += 1
    } else if (e.kind === 'todo') {
      status = 'todo'
      statusLabel = t('worklog.summary.status.todoDone', undefined, locale)
      totalTodosDone += 1
      doneStateCount += 1
    } else {
      status = 'done'
      statusLabel = t('worklog.summary.status.done', undefined, locale)
      doneStateCount += 1
    }

    rows.push({
      entryId: e.id,
      project: e.project,
      workspace: e.workspace,
      title: e.title,
      summary:
        e.summary ||
        (subtaskCount > 0
          ? t('worklog.summary.rowSubtasks', { count: subtaskCount }, locale)
          : t('worklog.summary.rowRecorded', undefined, locale)),
      status,
      statusLabel,
      agent: e.agent,
      subtaskCount,
      commitCount,
      messageCount: msgCount,
      totalTokens: tokens,
      at: e.at
    })

    const stat = projectMap.get(e.project) ?? {
      project: e.project,
      total: 0,
      done: 0,
      active: 0,
      decision: 0,
      subtasks: 0,
      commits: 0,
      highlights: []
    }
    stat.total += 1
    if (status === 'done' || status === 'todo') stat.done += 1
    else if (status === 'active') stat.active += 1
    else stat.decision += 1
    stat.subtasks += subtaskCount
    stat.commits += commitCount
    if (stat.highlights.length < 3) stat.highlights.push(e.title)
    projectMap.set(e.project, stat)
  }

  const openTodosCount = (options.todos ?? []).filter(
    (t) => t.status !== 'done' && (!projectFilter || t.project === projectFilter)
  ).length
  const intakeCount = matched.length + openTodosCount
  const activeNodeCount = activeStateCount + totalSubtasks

  const intakeLabel = t('worklog.summary.node.intake', undefined, locale)
  const activeLabel = t('worklog.summary.node.active', undefined, locale)
  const decisionLabel = t('worklog.summary.node.decision', undefined, locale)
  const doneLabel = t('worklog.summary.node.done', undefined, locale)

  const nodes: WorklogSummaryStateNode[] = [
    {
      id: 'intake',
      label: intakeLabel,
      count: intakeCount,
      subLabel:
        openTodosCount > 0
          ? t('worklog.summary.node.intakeSubTodos', { count: openTodosCount }, locale)
          : t('worklog.summary.node.intakeSubAll', undefined, locale),
      tone: 'neutral'
    },
    {
      id: 'active',
      label: activeLabel,
      count: activeNodeCount,
      subLabel:
        totalSubtasks > 0
          ? t('worklog.summary.node.activeSubSplit', { main: activeStateCount, sub: totalSubtasks }, locale)
          : t('worklog.summary.node.activeSubCoop', undefined, locale),
      tone: 'accent'
    },
    {
      id: 'decision',
      label: decisionLabel,
      count: decisionStateCount,
      subLabel:
        decisionStateCount > 0
          ? t('worklog.summary.node.decisionSubSome', undefined, locale)
          : t('worklog.summary.node.decisionSubNone', undefined, locale),
      tone: 'danger'
    },
    {
      id: 'done',
      label: doneLabel,
      count: doneStateCount,
      subLabel:
        totalCommits > 0
          ? t('worklog.summary.node.doneSubCommits', { count: totalCommits }, locale)
          : t('worklog.summary.node.doneSubClosed', undefined, locale),
      tone: 'success'
    }
  ]

  const transDispatch = t('worklog.summary.trans.dispatch', undefined, locale)
  const transDecision = t('worklog.summary.trans.requestDecision', undefined, locale)
  const transApprove = t('worklog.summary.trans.approve', undefined, locale)
  const transComplete = t('worklog.summary.trans.complete', undefined, locale)

  const transitions: WorklogSummaryReport['statechart']['transitions'] = [
    { from: 'intake', to: 'active', count: Math.max(matched.length, activeNodeCount), label: transDispatch },
    { from: 'active', to: 'decision', count: decisionStateCount, label: transDecision },
    { from: 'decision', to: 'active', count: totalDecisions, label: transApprove },
    { from: 'active', to: 'done', count: doneStateCount, label: transComplete }
  ]

  const mermaidLines = [
    'stateDiagram-v2',
    '  direction LR',
    `  intake: ${intakeLabel} (${intakeCount})`,
    `  active: ${activeLabel} (${activeNodeCount})`,
    `  decision: ${decisionLabel} (${decisionStateCount})`,
    `  done: ${doneLabel} (${doneStateCount})`,
    `  [*] --> intake`,
    `  intake --> active: ${transDispatch} (${matched.length})`,
    `  active --> decision: ${transDecision} (${decisionStateCount})`,
    `  decision --> active: ${transApprove} (${totalDecisions})`,
    `  active --> done: ${transComplete} (${doneStateCount})`,
    `  done --> [*]`
  ]
  const mermaid = mermaidLines.join('\n')

  const byProject = [...projectMap.values()].sort(
    (a, b) => b.total - a.total || b.subtasks - a.subtasks || a.project.localeCompare(b.project, 'zh-Hans-CN')
  )

  const mdLines: string[] = [
    `# ${t('worklog.summary.md.title', { range: win.label }, locale)}`,
    '',
    t(
      'worklog.summary.md.stats',
      {
        entries: matched.length,
        subtasks: totalSubtasks,
        projects: byProject.length,
        commits: totalCommits
      },
      locale
    ),
    '',
    `## ${t('worklog.summary.md.statechart', undefined, locale)}`,
    '',
    '```mermaid',
    mermaid,
    '```',
    '',
    `## ${t('worklog.summary.md.table', undefined, locale)}`,
    '',
    t('worklog.summary.md.tableHead', undefined, locale),
    '| :--- | :--- | :--- | :--- | :--- |'
  ]

  if (rows.length === 0) {
    mdLines.push(t('worklog.summary.md.emptyRow', undefined, locale))
  } else {
    for (const r of rows) {
      const ag =
        r.subtaskCount > 0
          ? t('worklog.summary.md.subtaskTag', { agent: r.agent, count: r.subtaskCount }, locale)
          : r.agent
      mdLines.push(
        `| ${escapeMdCell(localizeSentinelText(r.project, locale) || r.project)} | ${escapeMdCell(r.statusLabel)} | ${escapeMdCell(r.title)} | ${escapeMdCell(ag)} | ${escapeMdCell(r.summary)} |`
      )
    }
  }

  return {
    range: options.range,
    rangeLabel: win.label,
    ...(win.date ? { date: win.date } : {}),
    generatedAt: now,
    totals: {
      entries: matched.length,
      subtasks: totalSubtasks,
      projects: byProject.length,
      commits: totalCommits,
      decisions: totalDecisions,
      todosDone: totalTodosDone,
      totalTokens
    },
    statechart: {
      nodes,
      transitions,
      mermaid
    },
    byProject,
    rows,
    markdown: mdLines.join('\n') + '\n'
  }
}

/** Hard upper bound for `agent.launch` prompt strings (leaves safe headroom under Orca's 4096-char schema limit). */
export const AI_SUMMARY_PROMPT_MAX_CHARS = 3800
/** Default maximum number of summary context files retained during rolling cleanup. */
export const AI_SUMMARY_CONTEXT_MAX_FILES = 20
/** Default maximum age (7 days) of summary context files retained during rolling cleanup. */
export const AI_SUMMARY_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const AI_SUMMARY_CONTEXT_FILE_RE = /^worklog-summary-.*\.md$/

/**
 * Builds the complete, untruncated Markdown context document persisted to disk for the summary Agent to read.
 */
export function buildAiSummaryContextDocument(
  report: WorklogSummaryReport,
  options?: { locale?: Locale; projectFilter?: string }
): string {
  const locale = options?.locale ?? getLocale()
  const projectFilter = (options?.projectFilter || '').trim()
  const metaLines: string[] = [
    '<!-- Board Pro AI Summary Context (untruncated) -->',
    `- Range: ${report.range} (${report.rangeLabel})`,
    ...(report.date ? [`- Date: ${report.date}`] : []),
    ...(projectFilter && projectFilter !== '__all__' ? [`- Project Filter: ${projectFilter}`] : []),
    `- Generated At: ${new Date(report.generatedAt).toISOString()}`,
    `- Totals: entries=${report.totals.entries}, subtasks=${report.totals.subtasks}, projects=${report.totals.projects}, commits=${report.totals.commits}, decisions=${report.totals.decisions}, todosDone=${report.totals.todosDone}, tokens=${report.totals.totalTokens}`,
    ''
  ]

  const projectLines: string[] = []
  if (report.byProject.length > 0) {
    projectLines.push(locale === 'zh' ? '## 按项目统计概览' : '## Project Breakdown', '')
    for (const p of report.byProject) {
      const label = localizeSentinelText(p.project, locale) || p.project
      projectLines.push(
        `- **${label}**: total=${p.total}, done=${p.done}, active=${p.active}, decision=${p.decision}, subtasks=${p.subtasks}, commits=${p.commits}`
      )
    }
    projectLines.push('')
  }

  return [...metaLines, ...projectLines, report.markdown].join('\n')
}

/**
 * Rolling cleanup for stale AI summary context files. Best-effort and never throws or deletes `keepFileName`.
 */
export function pruneAiSummaryContextFiles(params: {
  dir: string
  keepFileName?: string
  now?: number
  maxFiles?: number
  maxAgeMs?: number
}): number {
  const { dir, keepFileName } = params
  const now = params.now ?? Date.now()
  const maxFiles = Math.max(1, params.maxFiles ?? AI_SUMMARY_CONTEXT_MAX_FILES)
  const maxAgeMs = Math.max(0, params.maxAgeMs ?? AI_SUMMARY_CONTEXT_MAX_AGE_MS)
  let pruned = 0
  try {
    const names = readdirSync(dir)
    const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = []
    for (const name of names) {
      if (name === keepFileName) continue
      if (!AI_SUMMARY_CONTEXT_FILE_RE.test(name)) continue
      const fullPath = path.join(dir, name)
      try {
        const st = statSync(fullPath)
        if (!st.isFile()) continue
        candidates.push({ name, fullPath, mtimeMs: st.mtimeMs })
      } catch {
        // Ignore racing/unreadable entries during cleanup.
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1))
    const keepOtherSlots = Math.max(0, keepFileName ? maxFiles - 1 : maxFiles)
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i]
      const isExpired = maxAgeMs > 0 && now - c.mtimeMs > maxAgeMs
      const isOverLimit = i >= keepOtherSlots
      if (isExpired || isOverLimit) {
        try {
          rmSync(c.fullPath, { force: true })
          pruned += 1
        } catch {
          // Best-effort cleanup must never block summary dispatch.
        }
      }
    }
  } catch {
    // Directory missing or unreadable — ignore.
  }
  return pruned
}

/**
 * Writes the complete untruncated worklog summary context document to disk and runs rolling expiration cleanup.
 */
export function writeAiSummaryContextFile(params: {
  dir: string
  report: WorklogSummaryReport
  locale?: Locale
  projectFilter?: string
  now?: number
  maxFiles?: number
  maxAgeMs?: number
}): { filePath: string; bytes: number; prunedCount: number } {
  const now = params.now ?? Date.now()
  const safeRange =
    String(params.report.range || 'summary')
      .replace(/[^a-zA-Z0-9_-]/g, '-')
      .slice(0, 24) || 'summary'
  const ts = new Date(now).toISOString().replace(/[:.]/g, '-')
  const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
  const fileName = `worklog-summary-${safeRange}-${ts}-${suffix}.md`
  const filePath = path.join(params.dir, fileName)
  const content = buildAiSummaryContextDocument(params.report, {
    locale: params.locale,
    projectFilter: params.projectFilter
  })

  mkdirSync(params.dir, { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  const prunedCount = pruneAiSummaryContextFiles({
    dir: params.dir,
    keepFileName: fileName,
    now,
    maxFiles: params.maxFiles,
    maxAgeMs: params.maxAgeMs
  })

  return {
    filePath,
    bytes: Buffer.byteLength(content, 'utf8'),
    prunedCount
  }
}

export interface BuildAiSummaryPromptOptions {
  /** Absolute path to the persisted full worklog context file (preferred; keeps prompt compact and untruncated). */
  contextFilePath?: string
  /** Hard maximum character length (clamped to <= `AI_SUMMARY_PROMPT_MAX_CHARS`). */
  maxChars?: number
}

export function buildAiSummaryAgentPrompt(
  report: WorklogSummaryReport,
  locale: Locale = getLocale(),
  options?: BuildAiSummaryPromptOptions
): string {
  const limit = Math.min(
    AI_SUMMARY_PROMPT_MAX_CHARS,
    Math.max(120, Math.floor(options?.maxChars ?? AI_SUMMARY_PROMPT_MAX_CHARS))
  )
  const contextFilePath = (options?.contextFilePath || '').trim()

  if (contextFilePath) {
    const assembleFilePrompt = (rangeText: string, includeMeta: boolean, includeNote: boolean, includeSteps: boolean): string => {
      const lines: string[] = [
        t('worklog.summary.prompt.fileLead', { range: rangeText }, locale),
        t('worklog.summary.prompt.filePath', { filePath: contextFilePath }, locale)
      ]
      if (includeMeta) {
        lines.push(
          t(
            'worklog.summary.prompt.fileMeta',
            {
              entries: report.totals.entries,
              subtasks: report.totals.subtasks,
              projects: report.totals.projects,
              commits: report.totals.commits
            },
            locale
          )
        )
      }
      if (includeSteps) {
        lines.push(
          '',
          t('worklog.summary.prompt.step1', undefined, locale),
          t('worklog.summary.prompt.step2', undefined, locale),
          t('worklog.summary.prompt.step3', undefined, locale)
        )
      }
      if (includeNote) {
        lines.push('', t('worklog.summary.prompt.fileNote', undefined, locale))
      }
      return lines.join('\n')
    }

    const fullRange = report.rangeLabel || String(report.range)
    const compactRange = truncateText(fullRange, 120)
    const attempts = [
      assembleFilePrompt(fullRange, true, true, true),
      assembleFilePrompt(compactRange, true, true, true),
      assembleFilePrompt(compactRange, true, false, true),
      assembleFilePrompt(compactRange, false, false, true),
      assembleFilePrompt(compactRange, false, false, false)
    ]
    for (const candidate of attempts) {
      if (candidate.length <= limit) return candidate
    }
    // Extreme fallback: tighten lead text while NEVER corrupting `contextFilePath`.
    const minimalPrefix =
      locale === 'zh'
        ? '请读取完整工作日志上下文文件并生成总结报告：\n'
        : 'Read the full worklog context file and write a retrospective summary:\n'
    const minimal = `${minimalPrefix}${contextFilePath}`
    if (minimal.length <= limit) return minimal
    if (contextFilePath.length <= limit) {
      const room = limit - contextFilePath.length - 1
      return room > 0 ? `${minimalPrefix.slice(0, room)}\n${contextFilePath}` : contextFilePath
    }
    return contextFilePath.slice(0, limit)
  }

  // Inline fallback (only when called directly without `contextFilePath`): still strictly guarded <= limit.
  const header = [
    t('worklog.summary.prompt.lead', { range: truncateText(report.rangeLabel || String(report.range), 120) }, locale),
    t('worklog.summary.prompt.step1', undefined, locale),
    t('worklog.summary.prompt.step2', undefined, locale),
    t('worklog.summary.prompt.step3', undefined, locale),
    '',
    t('worklog.summary.prompt.divider', undefined, locale)
  ].join('\n')
  const full = `${header}\n${report.markdown}`
  if (full.length <= limit) return full
  const room = Math.max(0, limit - header.length - 1)
  if (room <= 0) return header.slice(0, limit)
  return `${header}\n${truncateText(report.markdown, room)}`
}

/** Summary length kept on the oldest worklog entries once the persisted store is over budget. */
export const WORKLOG_COLD_SUMMARY_MAX_CHARS = 60
/** Newest entries whose summaries are never shortened by the byte-budget fit (only dropped last). */
export const WORKLOG_FIT_PROTECTED_RECENT = 120

/**
 * Fits the persisted worklog under `budgetBytes` (UTF-8 JSON bytes), oldest entries first:
 *  1. shorten `summary` of the oldest entries (all but the newest WORKLOG_FIT_PROTECTED_RECENT);
 *  2. drop the oldest entries.
 * Returns the input unchanged when it already fits. Pure and deterministic.
 */
export function fitWorklogStoreForStorage(
  store: PersistedWorklogStore,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): PersistedWorklogStore {
  const sizer = new JsonRecordMapSizer<WorklogEntry>((entries) => ({ version: 1, entries }), store.entries)
  if (sizer.totalBytes <= budgetBytes) return store
  const oldestFirst = Object.entries(store.entries).sort(
    ([idA, a], [idB, b]) => (a.at || 0) - (b.at || 0) || (idA < idB ? -1 : idA > idB ? 1 : 0)
  )
  const coldCount = Math.max(0, oldestFirst.length - WORKLOG_FIT_PROTECTED_RECENT)
  for (const [id, entry] of oldestFirst.slice(0, coldCount)) {
    if (sizer.totalBytes <= budgetBytes) break
    const summary = truncateText(entry.summary || '', WORKLOG_COLD_SUMMARY_MAX_CHARS)
    if (summary !== entry.summary) sizer.replace(id, { ...entry, summary })
  }
  for (const [id] of oldestFirst) {
    if (sizer.totalBytes <= budgetBytes) break
    sizer.remove(id)
  }
  return sizer.build() as PersistedWorklogStore
}
