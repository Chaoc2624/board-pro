// Board Pro — Full-width custom editor Hub (Command Room + Daily/Weekly Worklog + 4-column Todo Kanban).
import type { OrcaFrameApi } from 'orca/frame'
import type {
  BoardSnapshot,
  CommandAgentStatus,
  CommandRoomSnapshot,
  TodoItem,
  TodoPriority,
  TodoSnapshot,
  TodoStatus,
  WorklogEntry,
  WorklogSnapshot,
  WorklogSummaryRange,
  WorklogSummaryReport,
  WorklogSummaryStateNode
} from '../protocol'

declare const orca: OrcaFrameApi
import {
  LANGUAGE_STORAGE_KEY,
  applyStaticI18n,
  getLocale,
  localizeSentinelText,
  normalizeLocale,
  setLocale,
  t,
  toggleLocale,
  type Locale
} from '../i18n/index'
import { formatWorkingTabTooltip } from './runningGrouping'
import {
  agentLabel,
  compactSnippet,
  copyTextToClipboard,
  esc,
  formatClock,
  formatDayHeading,
  formatDuration,
  formatLocalDayString,
  formatRelativeTime,
  formatShortDay,
  formatTodoDate,
  formatWorklogOrigin,
  odometerHtml,
  projectColorVar,
  stripLegacyTitlePrefix,
  todoPriorityLabel,
  todoStatusLabel,
  updateOdometerEl
} from './shared'
import { createOptimisticTodoOverlay, type OptimisticTodoMutation } from './optimisticState'
import { bindSearchClearControl } from './panelSearch'
import { createLatestRequestTracker, createSearchDebouncer, createSubmitGuard } from './submitGuard'
import {
  buildFieldErrorId,
  renderHubSectionSkeleton,
  renderInlineFieldError,
  validateTodoTitle,
  validateTodoWorkspace
} from './uxBaseline'

type HubView = 'room' | 'worklog' | 'summary' | 'todos'
type RoomSubView = 'overview' | 'office'
type RoomStatusFilter = 'all' | 'working' | 'waiting' | 'idle'

interface ToastItem {
  id: string
  tone: 'neutral' | 'success' | 'warning' | 'danger' | 'accent'
  text: string
  timer?: number
}

const HUB_VIEW_PREF_KEY = 'hub-preferred-view-v1'
const HUB_SUMMARY_RANGE_PREF_KEY = 'hub-preferred-summary-range-v1'
const KANBAN_COLS: TodoStatus[] = ['backlog', 'todo', 'doing', 'done']

// --- State ---
let activeView: HubView = 'worklog'
let board: BoardSnapshot | null = null
let roomSnap: CommandRoomSnapshot | null = null
let worklog: WorklogSnapshot | null = null
let baseTodos: TodoSnapshot | null = null
let todos: TodoSnapshot | null = null
let summaryReport: WorklogSummaryReport | null = null

const todoOverlay = createOptimisticTodoOverlay()
const submitGuard = createSubmitGuard()
const latestRequests = createLatestRequestTracker()
const todoSearchDebouncer = createSearchDebouncer(160)
const todoDispatchErrors = new Map<string, string>()

function setBaseTodos(next: TodoSnapshot | null): void {
  baseTodos = next
  todos = todoOverlay.project(baseTodos)
}

function reprojectTodos(): void {
  todos = todoOverlay.project(baseTodos)
}

let roomSubView: RoomSubView = 'overview'
let roomStatusFilter: RoomStatusFilter = 'all'

let selectedDate = formatLocalDayString(Date.now())
let spanDays: 1 | 3 | 7 = 1
let projectFilter = '__all__'
let agentFilter = '__all__'

let summaryRange: WorklogSummaryRange = 'today'
let summaryDate = formatLocalDayString(Date.now())
let summaryProject = '__all__'
let summaryStateFilter: WorklogSummaryStateNode['id'] | null = null
let showMermaidSource = false
let summaryLoading = false

let todoSearch = ''
let todoProjectFilter = '__all__'
let openDispatchId: string | null = null
let expandedWlChildrenIds = new Set<string>()
let dispatchSelections = new Map<string, { workspaceId: string; agent: string }>()
let busyIds = new Set<string>()
let toasts: ToastItem[] = []
let toastSeq = 0

// --- DOM refs ---
const hubRoomSec = document.getElementById('hub-room') as HTMLElement
const roomMetaSummaryEl = document.getElementById('room-meta-summary') as HTMLElement
const hubRoomBodyEl = document.getElementById('hub-room-body') as HTMLElement
const hubWorklogSec = document.getElementById('hub-worklog') as HTMLElement
const hubSummarySec = document.getElementById('hub-summary') as HTMLElement
const hubTodosSec = document.getElementById('hub-todos') as HTMLElement
const hubLangBtn = document.getElementById('hub-lang-btn') as HTMLButtonElement | null
const hubRefreshBtn = document.getElementById('hub-refresh-btn') as HTMLButtonElement
const hubOdoReviewHost = document.getElementById('hub-odo-review') as HTMLElement
const hubOdoWorkingHost = document.getElementById('hub-odo-working') as HTMLElement
const weekStripEl = document.getElementById('week-strip') as HTMLElement
const wlProjectSel = document.getElementById('wl-project-filter') as HTMLSelectElement
const wlAgentSel = document.getElementById('wl-agent-filter') as HTMLSelectElement
const hubGoSummaryBtn = document.getElementById('hub-go-summary') as HTMLButtonElement
const hubExportMdBtn = document.getElementById('hub-export-md') as HTMLButtonElement
const hubWorklogBodyEl = document.getElementById('hub-worklog-body') as HTMLElement

const sumDatePicker = document.getElementById('sum-date-picker') as HTMLInputElement
const sumProjectSel = document.getElementById('sum-project-filter') as HTMLSelectElement
const sumAgentSel = document.getElementById('sum-agent-select') as HTMLSelectElement
const sumAiLaunchBtn = document.getElementById('sum-ai-launch-btn') as HTMLButtonElement
const sumCopyMdBtn = document.getElementById('sum-copy-md-btn') as HTMLButtonElement
const hubSummaryBodyEl = document.getElementById('hub-summary-body') as HTMLElement

const createTodoForm = document.getElementById('hub-create-todo-form') as HTMLFormElement
const todoTitleInput = document.getElementById('hub-todo-title') as HTMLInputElement
const todoCreateErrorEl = document.getElementById('hub-todo-create-error') as HTMLElement | null

function setHubTodoCreateError(message: string | null): void {
  if (message) {
    if (todoCreateErrorEl) {
      todoCreateErrorEl.textContent = message
      todoCreateErrorEl.hidden = false
    }
    todoTitleInput.classList.add('is-field-invalid')
    todoTitleInput.setAttribute('aria-invalid', 'true')
    todoTitleInput.setAttribute('aria-describedby', 'hub-todo-create-error')
  } else {
    if (todoCreateErrorEl) {
      todoCreateErrorEl.textContent = ''
      todoCreateErrorEl.hidden = true
    }
    todoTitleInput.classList.remove('is-field-invalid')
    todoTitleInput.removeAttribute('aria-invalid')
    todoTitleInput.removeAttribute('aria-describedby')
  }
}
const todoNotesInput = document.getElementById('hub-todo-notes') as HTMLInputElement
const todoPrioritySel = document.getElementById('hub-todo-priority') as HTMLSelectElement
const todoWorkspaceSel = document.getElementById('hub-todo-workspace') as HTMLSelectElement
const todoSearchInput = document.getElementById('hub-todo-search') as HTMLInputElement
const todoSearchClearBtn = document.getElementById('hub-todo-search-clear') as HTMLButtonElement | null
const todoProjectSel = document.getElementById('hub-todo-project-filter') as HTMLSelectElement
const todoSummaryEl = document.getElementById('hub-todo-summary') as HTMLElement
const kanbanGridEl = document.getElementById('kanban-grid') as HTMLElement
const toastDockEl = document.getElementById('toast-dock') as HTMLElement

// Persistent odometer shells in header badges.
hubOdoReviewHost.innerHTML = odometerHtml(0, 'hub-review')
hubOdoWorkingHost.innerHTML = odometerHtml(0, 'hub-working')

// --- Toast ---
function dismissToast(id: string): void {
  const idx = toasts.findIndex((t) => t.id === id)
  if (idx === -1) return
  const [removed] = toasts.splice(idx, 1)
  if (removed.timer) window.clearTimeout(removed.timer)
  renderToasts()
}

function pushToast(text: string, tone: ToastItem['tone'] = 'neutral', ttlMs = 3200): void {
  const id = `ht-${++toastSeq}`
  const item: ToastItem = { id, tone, text }
  item.timer = window.setTimeout(() => dismissToast(id), ttlMs)
  toasts.push(item)
  if (toasts.length > 3) {
    const oldest = toasts.shift()
    if (oldest?.timer) window.clearTimeout(oldest.timer)
  }
  renderToasts()
}

let localeInitialized = false

function applyLocale(next: Locale, forceRender = false): void {
  const normalized = normalizeLocale(next)
  const changed = !localeInitialized || getLocale() !== normalized
  localeInitialized = true
  setLocale(normalized)
  applyStaticI18n(document, normalized, 'hub.docTitle')
  if (!changed && !forceRender) return
  renderActive()
  renderToasts()
  if (activeView === 'summary') {
    void loadSummaryReport()
  }
  if (activeView === 'room') {
    void orca.plugin.request('room.get', { refresh: false }).then((snap) => {
      roomSnap = snap
      if (activeView === 'room') renderCommandRoomView()
    }).catch(() => undefined)
  }
}

function renderToasts(): void {
  const closeAria = esc(t('common.close'))
  toastDockEl.innerHTML = toasts
    .map(
      (tItem) => `
      <div class="toast toast-${tItem.tone}">
        <span>${esc(tItem.text)}</span>
        <button class="btn btn-xs btn-ghost" type="button" data-toast-close="${esc(tItem.id)}" aria-label="${closeAria}">×</button>
      </div>`
    )
    .join('')
}

function updateHeaderStats(): void {
  if (!board) return
  updateOdometerEl(hubOdoReviewHost.querySelector('.odometer'), board.counts.review)
  updateOdometerEl(hubOdoWorkingHost.querySelector('.odometer'), board.counts.working)
  const workingTip = formatWorkingTabTooltip(board.counts)
  const workingHostParent = hubOdoWorkingHost.parentElement
  if (workingHostParent) {
    if (workingTip) workingHostParent.setAttribute('title', workingTip)
    else workingHostParent.removeAttribute('title')
  }
}

function syncViewTabs(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-hub-view]').forEach((btn) => {
    const isAct = btn.dataset.hubView === activeView
    btn.classList.toggle('active', isAct)
    btn.setAttribute('aria-selected', String(isAct))
  })
  hubRoomSec.hidden = activeView !== 'room'
  hubWorklogSec.hidden = activeView !== 'worklog'
  hubSummarySec.hidden = activeView !== 'summary'
  hubTodosSec.hidden = activeView !== 'todos'
}

// --- Command Room View (Modern reskinned Regia: Overview Topology + Project Office) ---
function roomStatusLabel(status: CommandAgentStatus): string {
  const map: Record<CommandAgentStatus, string> = {
    waiting: t('hub.room.status.waiting'),
    working: t('hub.room.status.working'),
    idle: t('hub.room.status.idle'),
    done: t('hub.room.status.done'),
    paused: t('hub.room.status.paused')
  }
  return map[status]
}

function matchesRoomFilter(status: CommandAgentStatus): boolean {
  if (roomStatusFilter === 'all') return true
  if (roomStatusFilter === 'idle') return status === 'idle' || status === 'done' || status === 'paused'
  return status === roomStatusFilter
}

function renderCommandRoomView(): void {
  document.querySelectorAll<HTMLButtonElement>('#room-sub-switch [data-room-sub]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.roomSub === roomSubView)
  })
  document.querySelectorAll<HTMLButtonElement>('#room-status-filter [data-room-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.roomFilter === roomStatusFilter)
  })

  if (!roomSnap) {
    hubRoomBodyEl.innerHTML = renderHubSectionSkeleton('room')
    return
  }

  const tot = roomSnap.totals
  roomMetaSummaryEl.textContent = t('hub.room.metaSummary', {
    bots: tot.bots,
    agents: tot.agents,
    working: tot.working,
    waiting: tot.waiting,
    idle: tot.idle
  })

  if (roomSubView === 'overview') {
    const visibleBots = roomSnap.bots.filter(
      (b) => matchesRoomFilter(b.status) || b.workers.some((w) => matchesRoomFilter(w.status))
    )
    const visibleStandalone = roomSnap.standaloneWorkers.filter((w) => matchesRoomFilter(w.status))

    const botsHtml = visibleBots
      .map((bot) => {
        const avatarGlyph = bot.emoji || bot.displayName.slice(0, 1).toUpperCase()
        const statusCls =
          bot.status === 'waiting'
            ? 'badge-warning'
            : bot.status === 'working'
              ? 'badge-accent'
              : 'badge-neutral'
        const visibleWorkers = bot.workers.filter((w) => matchesRoomFilter(w.status))
        const workersHtml =
          visibleWorkers.length > 0
            ? `<div class="bot-workers-tree">
                ${visibleWorkers
                  .map(
                    (w) => `
                    <button class="worker-leaf-card status-${w.status}" type="button" data-room-session="${esc(w.sessionId)}" data-room-ws="${esc(w.worktreeId)}">
                      <div class="card-head">
                        <span class="card-title" style="font-size:12px;">${esc(localizeSentinelText(w.title) || w.title)}</span>
                        <span class="badge ${w.status === 'waiting' ? 'badge-warning' : w.status === 'working' ? 'badge-accent' : 'badge-neutral'}">${esc(roomStatusLabel(w.status))}</span>
                      </div>
                      <div class="card-meta">
                        <span class="card-meta-left">${esc(localizeSentinelText(w.project))} / ${esc(localizeSentinelText(w.workspace))} · ${esc(agentLabel(w.agent))}</span>
                        <span class="card-time">${w.status === 'working' && w.sinceAt ? esc(formatDuration(w.sinceAt)) : esc(formatRelativeTime(w.updatedAt))}</span>
                      </div>
                    </button>`
                  )
                  .join('')}
              </div>`
            : ''

        return `
          <div class="bot-topo-col">
            <button
              class="bot-topo-card status-${bot.status}"
              type="button"
              data-room-bot="${esc(bot.name)}"
              ${bot.homeSessionId ? `data-room-session="${esc(bot.homeSessionId)}"` : ''}
            >
              <div class="card-head">
                <div class="btn-row" style="min-width:0;">
                  <span class="bot-avatar-badge">
                    ${esc(avatarGlyph)}
                    <i class="bot-status-ping"></i>
                  </span>
                  <div style="min-width:0;">
                    <div class="card-title">${esc(bot.displayName)}</div>
                    <div class="card-time">${esc(agentLabel(bot.agent))} · ${esc(t('hub.room.botChats', { count: bot.chatCount }))}</div>
                  </div>
                </div>
                <span class="badge ${statusCls}">${esc(roomStatusLabel(bot.status))}</span>
              </div>
              ${
                bot.waitingCount > 0
                  ? `<div class="badge badge-warning" style="align-self:flex-start;"><i class="dot"></i>${esc(t('hub.room.botWaiting', { count: bot.waitingCount }))}</div>`
                  : bot.workingCount > 0
                    ? `<div class="badge badge-accent" style="align-self:flex-start;"><i class="dot"></i>${esc(t('hub.room.botWorking', { count: bot.workingCount }))}</div>`
                    : ''
              }
              ${bot.latestSummary ? `<div class="preview-text clamp">${esc(bot.latestSummary)}</div>` : ''}
            </button>
            ${workersHtml}
          </div>`
      })
      .join('')

    const standaloneHtml =
      visibleStandalone.length > 0
        ? `
          <div class="summary-section-card" style="margin-top:6px;">
            <div class="summary-section-head">
              <span class="summary-section-title">${esc(t('hub.room.standaloneTitle', { count: visibleStandalone.length }))}</span>
              <span class="card-time">${esc(t('hub.room.standaloneDesc'))}</span>
            </div>
            <div class="room-bots-grid">
              ${visibleStandalone
                .slice(0, 18)
                .map(
                  (w) => `
                  <button class="worker-leaf-card status-${w.status}" type="button" data-room-session="${esc(w.sessionId)}" data-room-ws="${esc(w.worktreeId)}">
                    <div class="card-head">
                      <span class="card-title">${esc(localizeSentinelText(w.title) || w.title)}</span>
                      <span class="badge ${w.status === 'waiting' ? 'badge-warning' : w.status === 'working' ? 'badge-accent' : 'badge-neutral'}">${esc(roomStatusLabel(w.status))}</span>
                    </div>
                    <div class="card-meta">
                      <span class="card-meta-left">${esc(localizeSentinelText(w.project))} / ${esc(localizeSentinelText(w.workspace))} · ${esc(agentLabel(w.agent))}</span>
                      <span class="card-time">${w.status === 'working' && w.sinceAt ? esc(formatDuration(w.sinceAt)) : esc(formatRelativeTime(w.updatedAt))}</span>
                    </div>
                  </button>`
                )
                .join('')}
            </div>
          </div>`
        : ''

    hubRoomBodyEl.innerHTML = `
      <div class="room-owner-wrap">
        <div class="room-owner-pill">
          <span class="room-owner-avatar">${esc(t('hub.room.ownerAvatar'))}</span>
          <span class="room-owner-name">${esc(t('hub.room.ownerName'))}</span>
          ${tot.waiting > 0 ? `<span class="badge badge-warning"><i class="dot"></i>${esc(t('hub.room.ownerWaiting', { count: tot.waiting }))}</span>` : ''}
          ${tot.working > 0 ? `<span class="badge badge-accent"><i class="dot"></i>${esc(t('hub.room.ownerWorking', { count: tot.working }))}</span>` : `<span class="badge badge-success">${esc(t('hub.room.ownerReady'))}</span>`}
        </div>
        ${visibleBots.length > 0 ? '<div class="room-trunk-line"></div><div class="room-branch-bar"></div>' : ''}
      </div>
      ${
        visibleBots.length > 0
          ? `<div class="room-bots-grid">${botsHtml}</div>`
          : `<div class="empty-state"><div class="empty-title">${esc(t('hub.room.emptyBots'))}</div></div>`
      }
      ${standaloneHtml}`
    return
  }

  // Subview 2: Project Office Map (modern reskinned rooms with desks + lounge)
  const roomsHtml = roomSnap.rooms
    .map((room) => {
      const desks = room.atDesk.filter((d) => matchesRoomFilter(d.status))
      const lounge = room.inLounge.filter((d) => matchesRoomFilter(d.status))
      if (desks.length === 0 && lounge.length === 0) return ''

      const desksHtml =
        desks.length > 0
          ? `<div class="office-desks">
              ${desks
                .map((d) => {
                  const glyph = d.emoji || d.name.slice(0, 1).toUpperCase()
                  return `
                    <button
                      class="office-desk-card status-${d.status}"
                      type="button"
                      ${d.sessionId ? `data-room-session="${esc(d.sessionId)}"` : ''}
                      ${d.botName ? `data-room-bot="${esc(d.botName)}"` : ''}
                      ${d.workspaceId ? `data-room-ws="${esc(d.workspaceId)}"` : ''}
                    >
                      ${d.status === 'waiting' ? `<span class="desk-q-badge">?</span>` : ''}
                      <div class="btn-row" style="min-width:0;">
                        <span class="bot-avatar-badge" style="width:28px;height:28px;font-size:14px;">
                          ${esc(glyph)}
                          <i class="bot-status-ping"></i>
                        </span>
                        <div style="min-width:0;">
                          <div class="card-title" style="font-size:12px;">${esc(d.name)}</div>
                          <div class="card-time">${esc(agentLabel(d.agent))}</div>
                        </div>
                      </div>
                      <div class="preview-text clamp-1" style="font-size:11px;color:var(--text-2);">${esc(d.title)}</div>
                    </button>`
                })
                .join('')}
            </div>`
          : `<div class="card-time" style="padding:4px 0;">${esc(t('hub.room.officeEmptyDesks'))}</div>`

      const loungeHtml =
        lounge.length > 0
          ? `<div class="office-lounge">
              ${lounge
                .slice(0, 12)
                .map((d) => {
                  const glyph = d.emoji || '•'
                  return `
                    <button
                      class="lounge-pill"
                      type="button"
                      ${d.sessionId ? `data-room-session="${esc(d.sessionId)}"` : ''}
                      ${d.botName ? `data-room-bot="${esc(d.botName)}"` : ''}
                      ${d.workspaceId ? `data-room-ws="${esc(d.workspaceId)}"` : ''}
                      title="${esc(d.title)}"
                    >
                      <span>${esc(glyph)}</span>
                      <span>${esc(d.name)}</span>
                    </button>`
                })
                .join('')}
              ${lounge.length > 12 ? `<span class="card-time">+${lounge.length - 12}</span>` : ''}
            </div>`
          : ''

      return `
        <section class="office-room${room.waitingCount > 0 ? ' has-waiting' : ''}">
          <div class="office-room-head">
            <div>
              <span class="office-room-num">${esc(room.indexLabel)}</span>
              <span class="office-room-name">${esc(room.name)}</span>
            </div>
            <div class="card-tags">
              ${room.waitingCount > 0 ? `<span class="badge badge-warning">${esc(t('hub.room.officeWaiting', { count: room.waitingCount }))}</span>` : ''}
              ${room.workingCount > 0 ? `<span class="badge badge-accent">${esc(t('hub.room.officeWorking', { count: room.workingCount }))}</span>` : ''}
              <span class="badge badge-neutral">${room.totalCount}</span>
            </div>
          </div>
          ${desksHtml}
          ${loungeHtml}
        </section>`
    })
    .filter(Boolean)
    .join('')

  hubRoomBodyEl.innerHTML =
    roomsHtml
      ? `<div class="office-grid">${roomsHtml}</div>`
      : `<div class="empty-state"><div class="empty-title">${esc(t('hub.room.officeEmptyRooms'))}</div></div>`
}

// --- Worklog View ---
function collectSpanDates(anchorDate: string, daysCount: number): string[] {
  const [y, m, d] = anchorDate.split('-').map(Number)
  const anchor = new Date(y, (m || 1) - 1, d || 1)
  const out: string[] = []
  for (let i = 0; i < daysCount; i += 1) {
    const dt = new Date(anchor.getTime() - i * 24 * 60 * 60 * 1000)
    out.push(formatLocalDayString(dt.getTime()))
  }
  return out
}

function syncWorklogFilters(): void {
  if (!worklog) return
  const projHtml = [
    `<option value="__all__">${esc(t('hub.worklog.allProjects'))}</option>`,
    ...worklog.projects.map((p) => `<option value="${esc(p)}">${esc(localizeSentinelText(p) || p)}</option>`)
  ].join('')
  if (wlProjectSel.innerHTML !== projHtml) wlProjectSel.innerHTML = projHtml
  if (projectFilter !== '__all__' && !worklog.projects.includes(projectFilter)) projectFilter = '__all__'
  wlProjectSel.value = projectFilter

  const agentHtml = [
    `<option value="__all__">${esc(t('hub.worklog.allAgents'))}</option>`,
    ...worklog.agents.map((a) => `<option value="${esc(a)}">${esc(agentLabel(a))}</option>`)
  ].join('')
  if (wlAgentSel.innerHTML !== agentHtml) wlAgentSel.innerHTML = agentHtml
  if (agentFilter !== '__all__' && !worklog.agents.includes(agentFilter)) agentFilter = '__all__'
  wlAgentSel.value = agentFilter
}

function renderWorklogView(): void {
  document.querySelectorAll<HTMLButtonElement>('#span-switch [data-span]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.span) === spanDays)
  })

  if (!worklog) {
    weekStripEl.innerHTML = ''
    hubWorklogBodyEl.innerHTML = renderHubSectionSkeleton('worklog')
    return
  }

  syncWorklogFilters()

  const recent7 = worklog.days.slice(0, 7).reverse()
  const maxDayCount = Math.max(1, ...recent7.map((d) => d.count))
  weekStripEl.innerHTML = recent7
    .map((d) => {
      const { top, num } = formatShortDay(d.date)
      const pct = Math.round((d.count / maxDayCount) * 100)
      const isActive = d.date === selectedDate
      return `
        <button class="week-day${isActive ? ' active' : ''}" type="button" data-select-date="${esc(d.date)}">
          <div class="week-day-top">
            <span>${esc(top)}</span>
            <span>${esc(t('panel.worklog.countItems', { count: d.count }))}</span>
          </div>
          <div class="week-day-num">${esc(num)}</div>
          <div class="week-day-bar"><i style="width:${d.count > 0 ? Math.max(12, pct) : 0}%"></i></div>
        </button>`
    })
    .join('')

  const spanDates = new Set(collectSpanDates(selectedDate, spanDays))
  const filtered = worklog.entries.filter((e) => {
    if (!spanDates.has(e.date)) return false
    if (projectFilter !== '__all__' && e.project !== projectFilter) return false
    if (agentFilter !== '__all__') {
      const selfHit = e.agent === agentFilter
      const childHit = (e.children || []).some((ch) => ch.agent === agentFilter)
      if (!selfHit && !childHit) return false
    }
    return true
  })

  if (filtered.length === 0) {
    hubWorklogBodyEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${esc(t('hub.worklog.emptyTitle'))}</div>
        <div class="empty-desc">${esc(t('hub.worklog.emptyDesc'))}</div>
      </div>`
    return
  }

  const byDate = new Map<string, WorklogEntry[]>()
  for (const e of filtered) {
    const arr = byDate.get(e.date) || []
    arr.push(e)
    byDate.set(e.date, arr)
  }

  hubWorklogBodyEl.innerHTML = [...byDate.entries()]
    .map(([date, list]) => {
      const uniqueProjects = [...new Set(list.map((e) => e.project))]
      const rowsHtml = list
        .map((e) => {
          const kindBadge =
            e.kind === 'decision'
              ? `<span class="badge badge-danger">${esc(t('hub.worklog.kindDecision'))}</span>`
              : e.kind === 'todo'
                ? `<span class="badge badge-success">${esc(t('hub.worklog.kindTodo'))}</span>`
                : `<span class="badge badge-accent">${esc(agentLabel(e.agent))}</span>`

          const metaParts: string[] = []
          if (e.branch) metaParts.push(t('hub.worklog.branch', { branch: e.branch }))
          if (e.messageCount) metaParts.push(t('hub.worklog.messages', { count: e.messageCount }))
          if (e.totalTokens) metaParts.push(`${Math.round(e.totalTokens / 1000)}k tokens`)

          const commitsHtml = (e.commits || [])
            .slice(0, 4)
            .map((c) => `<div class="commit-chip">${esc(c.sha)} ${esc(c.subject)}</div>`)
            .join('')

          const color = projectColorVar(e.project)
          const children = e.children || []
          const autoExpand = agentFilter !== '__all__' && e.agent !== agentFilter && children.some((c) => c.agent === agentFilter)
          const subExpanded = autoExpand || expandedWlChildrenIds.has(e.id)
          const subAgents = [...new Set(children.map((c) => agentLabel(c.agent)))].slice(0, 3).join(' / ')
          const subAgentsPart = subAgents ? (getLocale() === 'zh' ? `（${subAgents}）` : ` (${subAgents})`) : ''
          const subBlockHtml =
            children.length > 0
              ? `
                <div class="wl-sub-block">
                  <button class="wl-sub-toggle" type="button" data-wl-toggle-children="${esc(e.id)}">
                    <span>${esc(t('hub.worklog.subtasksSummary', { count: children.length, agents: subAgentsPart }))}</span>
                    <span>${esc(subExpanded ? t('panel.worklog.collapse') : t('panel.worklog.expand'))}</span>
                  </button>
                  ${
                    subExpanded
                      ? `<div class="wl-sub-list">
                          ${children
                            .map((ch, idx) => {
                              const glyph = idx === children.length - 1 ? '└' : '├'
                              const chMeta: string[] = [formatClock(ch.at), agentLabel(ch.agent)]
                              if (ch.branch && ch.branch !== 'HEAD') chMeta.push(t('hub.worklog.branch', { branch: ch.branch }))
                              if (ch.messageCount) chMeta.push(t('hub.worklog.messagesShort', { count: ch.messageCount }))
                              if (ch.totalTokens) chMeta.push(`${Math.round(ch.totalTokens / 1000)}k tokens`)
                              const chOpenId = (ch.id || '').trim()
                              const itemClass = chOpenId ? 'wl-sub-item is-clickable' : 'wl-sub-item'
                              const itemOpenAttrs = chOpenId
                                ? ` data-wl-sub-open="${esc(chOpenId)}" role="button" tabindex="0"`
                                : ''
                              return `
                                <div class="${itemClass}"${itemOpenAttrs}>
                                  <span class="wl-sub-glyph">${glyph}</span>
                                  <div class="wl-sub-body">
                                    <div class="wl-sub-head">
                                      <span>${esc(chMeta.join(' · '))}</span>
                                      ${chOpenId ? `<button class="btn btn-xs btn-ghost" style="height:20px;padding:0 6px;" type="button" data-wl-open="${esc(chOpenId)}">${esc(t('hub.worklog.openChild'))}</button>` : ''}
                                    </div>
                                    <div class="wl-sub-title">${esc(ch.title)}</div>
                                  </div>
                                </div>`
                            })
                            .join('')}
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          return `
            <div class="timeline-row">
              <div class="timeline-rail">
                <span class="timeline-time">${esc(formatClock(e.at))}</span>
                <span class="timeline-node" style="background:${color}"></span>
              </div>
              <div class="timeline-card-wrap">
                <article class="worklog-item">
                  <div class="card-head">
                    <div class="card-tags">
                      <span class="proj-pill">${esc(formatWorklogOrigin(e))}</span>
                      ${kindBadge}
                    </div>
                    <button class="btn btn-xs" type="button" data-wl-open="${esc(e.id)}">${esc(t('hub.worklog.openResume'))}</button>
                  </div>
                  <div class="card-title wrap" style="font-size:13.5px;">${esc(localizeSentinelText(stripLegacyTitlePrefix(e.title) || e.title))}</div>
                  ${e.summary ? `<div class="preview-text">${esc(e.summary)}</div>` : ''}
                  ${commitsHtml}
                  ${metaParts.length > 0 ? `<div class="card-time">${esc(metaParts.join(' · '))}</div>` : ''}
                  ${subBlockHtml}
                </article>
              </div>
            </div>`
        })
        .join('')

      return `
        <div class="day-section">
          <div class="day-section-head">
            <span class="day-section-title">${esc(formatDayHeading(date))}</span>
            <span class="card-time">${esc(t('hub.worklog.dayMeta', { count: list.length, projects: uniqueProjects.length }))}</span>
          </div>
          <div class="timeline-list">${rowsHtml}</div>
        </div>`
    })
    .join('')
}

// --- Todo Kanban View ---
function syncTodoSelects(): void {
  if (!todos) return
  const wsHtml = [
    `<option value="">${esc(t('hub.todo.anyWorkspace'))}</option>`,
    ...todos.workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.project)} / ${esc(w.name)}</option>`)
  ].join('')
  if (todoWorkspaceSel.innerHTML !== wsHtml) {
    const cur = todoWorkspaceSel.value
    todoWorkspaceSel.innerHTML = wsHtml
    todoWorkspaceSel.value = cur
  }

  const projects = [...new Set(todos.items.map((i) => i.project).filter((p): p is string => Boolean(p)))].sort()
  const projHtml = [
    `<option value="__all__">${esc(t('hub.worklog.allProjects'))}</option>`,
    ...projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`)
  ].join('')
  if (todoProjectSel.innerHTML !== projHtml) todoProjectSel.innerHTML = projHtml
  if (todoProjectFilter !== '__all__' && !projects.includes(todoProjectFilter)) todoProjectFilter = '__all__'
  todoProjectSel.value = todoProjectFilter
}

function renderKanbanCard(item: TodoItem, snap: TodoSnapshot): string {
  const colIdx = KANBAN_COLS.indexOf(item.status)
  const prevStatus = colIdx > 0 ? KANBAN_COLS[colIdx - 1] : null
  const nextStatus = colIdx < KANBAN_COLS.length - 1 ? KANBAN_COLS[colIdx + 1] : null
  const showDispatch = openDispatchId === item.id
  const busy = busyIds.has(item.id)
  const wsList = snap.workspaces || []
  const agentList = snap.agents.length > 0 ? snap.agents : ['antigravity', 'codex', 'claude']
  const savedSel = dispatchSelections.get(item.id) || {
    workspaceId: item.workspaceId || wsList[0]?.id || '',
    agent: item.linkedAgent || agentList[0] || 'antigravity'
  }

  const dispatchErr = todoDispatchErrors.get(item.id) || ''
  const dispatchErrId = buildFieldErrorId('hub-todo-ws', item.id)
  const dispatchInvalidAttrs = dispatchErr
    ? ` aria-invalid="true" aria-describedby="${esc(dispatchErrId)}"`
    : ''

  const dispatchPanel = showDispatch
    ? `
      <div class="dispatch-inline">
        <select class="select-input${dispatchErr ? ' is-field-invalid' : ''}" style="width:100%;flex:none;" data-k-ws="${esc(item.id)}"${dispatchInvalidAttrs}>
          ${
            wsList.length === 0
              ? `<option value="">${esc(t('panel.todo.noWorkspaces'))}</option>`
              : wsList
                  .map(
                    (w) =>
                      `<option value="${esc(w.id)}"${w.id === savedSel.workspaceId ? ' selected' : ''}>${esc(w.project)} / ${esc(w.name)}</option>`
                  )
                  .join('')
          }
        </select>
        ${renderInlineFieldError(dispatchErrId, dispatchErr)}
        <div class="btn-row">
          <select class="select-input" style="flex:1;" data-k-agent="${esc(item.id)}">
            ${agentList
              .map(
                (a) =>
                  `<option value="${esc(a)}"${a === savedSel.agent ? ' selected' : ''}>${esc(agentLabel(a))}</option>`
              )
              .join('')}
          </select>
          <button class="btn btn-xs btn-solid-accent todo-dispatch-btn" type="button" data-k-action="dispatch-run" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>
            ${esc(busy ? t('panel.todo.dispatching') : t('hub.todo.launchAgent'))}
          </button>
        </div>
      </div>`
    : ''

  const isHigh = item.priority === 'high'
  const prioBadge = isHigh
    ? `<button class="badge badge-danger" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="medium" title="${esc(t('panel.todo.prioHighClearTitle'))}"><i class="dot"></i>${esc(todoPriorityLabel('high'))}</button>`
    : item.priority === 'low'
      ? `<button class="badge badge-neutral" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="${esc(t('panel.todo.prioHighSetTitle'))}">${esc(todoPriorityLabel('low'))}</button>`
      : `<button class="icon-btn" style="width:20px;height:20px;" type="button" data-k-action="cycle-prio" data-id="${esc(item.id)}" data-priority="high" title="${esc(t('panel.todo.prioHighSetTitle'))}" aria-label="${esc(t('panel.todo.prioHighSetTitle'))}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 2.4 1.7 3.4 3.8.5-2.75 2.7.65 3.8L8 11l-3.4 1.8.65-3.8L2.5 6.3l3.8-.5z" /></svg></button>`

  const locLabel = [item.project, item.workspaceName].filter(Boolean).join(' / ')
  const createdLabel = formatTodoDate(item.createdAt)
  const createdFull = item.createdAt ? `${formatLocalDayString(item.createdAt)} ${formatClock(item.createdAt)}` : ''

  return `
    <article class="todo-card status-${item.status}">
      <div class="card-head">
        <div class="card-title wrap">${esc(item.title)}</div>
        ${prioBadge}
      </div>
      ${item.notes ? `<div class="preview-text clamp">${esc(compactSnippet(item.notes, 110))}</div>` : ''}
      <div class="card-meta">
        <span class="card-meta-left">${esc(locLabel || t('panel.todo.unbindWorkspace'))}${item.linkedAgent ? ` · ${esc(agentLabel(item.linkedAgent))}` : ''}</span>
        ${createdLabel ? `<span class="card-time" title="${esc(t('panel.todo.addedAt', { time: createdFull }))}">${esc(createdLabel)}</span>` : ''}
      </div>
      ${dispatchPanel}
      <div class="btn-row" style="justify-content: space-between;">
        <div class="btn-row">
          ${
            prevStatus
              ? `<button class="btn btn-xs" type="button" data-k-action="move" data-id="${esc(item.id)}" data-status="${prevStatus}" title="${esc(t('hub.todo.moveToTitle', { status: todoStatusLabel(prevStatus) }))}" ${busy ? 'disabled' : ''}>←</button>`
              : ''
          }
          ${
            nextStatus
              ? `<button class="btn btn-xs" type="button" data-k-action="move" data-id="${esc(item.id)}" data-status="${nextStatus}" title="${esc(t('hub.todo.moveToTitle', { status: todoStatusLabel(nextStatus) }))}" ${busy ? 'disabled' : ''}>→ ${esc(todoStatusLabel(nextStatus))}</button>`
              : ''
          }
        </div>
        <div class="btn-row">
          ${
            item.status !== 'done'
              ? `<button class="btn btn-xs" type="button" data-k-action="dispatch-toggle" data-id="${esc(item.id)}" ${busy ? 'disabled' : ''}>${esc(showDispatch ? t('hub.todo.collapseShort') : t('hub.todo.dispatchShort'))}</button>`
              : ''
          }
          <button class="icon-btn" type="button" data-k-action="delete" data-id="${esc(item.id)}" title="${esc(t('common.delete'))}" aria-label="${esc(t('common.delete'))}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" /></svg>
          </button>
        </div>
      </div>
    </article>`
}

function renderTodoKanban(): void {
  if (!todos) {
    kanbanGridEl.innerHTML = renderHubSectionSkeleton('todos')
    return
  }

  syncTodoSelects()
  const q = todoSearch.trim().toLowerCase()
  const filtered = todos.items.filter((item) => {
    if (todoProjectFilter !== '__all__' && item.project !== todoProjectFilter) return false
    if (!q) return true
    return [item.title, item.notes, item.project, item.workspaceName, item.linkedAgent]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q)
  })

  todoSummaryEl.textContent = t('hub.todo.summary', {
    total: filtered.length,
    doing: filtered.filter((i) => i.status === 'doing').length,
    done: filtered.filter((i) => i.status === 'done').length
  })

  kanbanGridEl.innerHTML = KANBAN_COLS.map((status) => {
    const colItems = filtered.filter((i) => i.status === status)
    return `
      <div class="kanban-col" data-col="${status}">
        <div class="kanban-col-head">
          <span>${esc(todoStatusLabel(status))}</span>
          <span class="badge badge-neutral">${colItems.length}</span>
        </div>
        ${
          colItems.length === 0
            ? `<div class="card-time" style="padding:12px 4px;text-align:center;">${esc(t('common.empty'))}</div>`
            : colItems.map((it) => renderKanbanCard(it, todos!)).join('')
        }
      </div>`
  }).join('')
}

// --- AI Summary View (Statechart + Output Table) ---
function syncSummaryFilters(): void {
  document.querySelectorAll<HTMLButtonElement>('#sum-range-switch [data-sum-range]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sumRange === summaryRange)
  })
  sumDatePicker.value = summaryDate

  const projects = worklog?.projects || []
  const projHtml = [
    `<option value="__all__">${esc(t('hub.worklog.allProjects'))}</option>`,
    ...projects.map((p) => `<option value="${esc(p)}">${esc(localizeSentinelText(p) || p)}</option>`)
  ].join('')
  if (sumProjectSel.innerHTML !== projHtml) sumProjectSel.innerHTML = projHtml
  if (summaryProject !== '__all__' && !projects.includes(summaryProject)) summaryProject = '__all__'
  sumProjectSel.value = summaryProject
}

function buildSummaryRequestInput(): { range: WorklogSummaryRange; date?: string; project?: string } {
  return {
    range: summaryRange,
    ...(summaryRange === 'date' && summaryDate ? { date: summaryDate } : {}),
    ...(summaryProject !== '__all__' ? { project: summaryProject } : {})
  }
}

async function loadSummaryReport(): Promise<void> {
  const req = latestRequests.next('summary.load')
  summaryLoading = true
  renderSummaryView()
  try {
    const nextReport = await orca.plugin.request('worklog.summarize', buildSummaryRequestInput())
    if (!req.isCurrent()) return
    summaryReport = nextReport
  } catch (err) {
    if (!req.isCurrent()) return
    pushToast(t('hub.summary.generateFailed', { error: (err as Error).message }), 'danger')
  } finally {
    if (req.isCurrent()) {
      summaryLoading = false
      if (activeView === 'summary') renderSummaryView()
    }
  }
}

function renderSummaryView(): void {
  syncSummaryFilters()
  if (summaryLoading && !summaryReport) {
    hubSummaryBodyEl.innerHTML = renderHubSectionSkeleton('summary', getLocale(), { range: summaryRange })
    return
  }
  if (!summaryReport) {
    hubSummaryBodyEl.innerHTML = `<div class="empty-state"><div class="empty-title">${esc(t('hub.summary.empty'))}</div></div>`
    return
  }

  const r = summaryReport
  const maxNodeCount = Math.max(1, ...r.statechart.nodes.map((n) => n.count))
  const arrowLabels = [t('hub.summary.arrowDispatch'), t('hub.summary.arrowApprove'), t('hub.summary.arrowClose')]

  const flowHtml = r.statechart.nodes
    .map((node, idx) => {
      const pct = node.count > 0 ? Math.max(14, Math.round((node.count / maxNodeCount) * 100)) : 0
      const isSelected = summaryStateFilter === node.id
      const nodeCard = `
        <button class="sc-node tone-${node.tone}${isSelected ? ' active' : ''}" type="button" data-sc-node="${node.id}">
          <div class="sc-node-top">
            <span>${esc(node.label)}</span>
            <span>${isSelected ? esc(t('hub.summary.filtered')) : ''}</span>
          </div>
          <div class="sc-node-num">${node.count}</div>
          <div class="sc-node-sub">${esc(node.subLabel)}</div>
          <div class="sc-node-bar"><i style="width:${pct}%"></i></div>
        </button>`
      if (idx === r.statechart.nodes.length - 1) return nodeCard
      const arrow = `
        <div class="sc-arrow" aria-hidden="true">
          <svg viewBox="0 0 34 14"><path d="M2 7h28M24 2.5 30 7l-6 4.5" /></svg>
          <span>${esc(arrowLabels[idx] || '')}</span>
        </div>`
      return nodeCard + arrow
    })
    .join('')

  const visibleRows = r.rows.filter((row) => {
    if (!summaryStateFilter || summaryStateFilter === 'intake') return true
    if (summaryStateFilter === 'active') return row.status === 'active' || row.subtaskCount > 0
    if (summaryStateFilter === 'decision') return row.status === 'decision'
    return row.status === 'done' || row.status === 'todo'
  })

  const projectChipsHtml =
    r.byProject.length > 0
      ? `<div class="proj-chip-row">
          <button class="proj-chip${summaryProject === '__all__' ? ' active' : ''}" type="button" data-sum-proj="__all__">${esc(t('hub.summary.allProjectsChip', { count: r.totals.entries }))}</button>
          ${r.byProject
            .map(
              (p) => `
                <button class="proj-chip${summaryProject === p.project ? ' active' : ''}" type="button" data-sum-proj="${esc(p.project)}">
                  <i class="proj-dot" style="background:${projectColorVar(p.project)}"></i>
                  <span>${esc(localizeSentinelText(p.project) || p.project)}</span>
                  <span>${p.done}/${p.total}</span>
                </button>`
            )
            .join('')}
        </div>`
      : ''

  const tableRowsHtml =
    visibleRows.length === 0
      ? `<tr><td colspan="6" style="text-align:center;color:var(--text-3);padding:24px;">${esc(t('hub.summary.emptyRows'))}</td></tr>`
      : visibleRows
          .map((row) => {
            const statusClass =
              row.status === 'decision'
                ? 'badge-danger'
                : row.status === 'active'
                  ? 'badge-accent'
                  : 'badge-success'
            const statParts: string[] = [formatClock(row.at)]
            if (row.commitCount > 0) statParts.push(t('hub.summary.commitsShort', { count: row.commitCount }))
            if (row.messageCount > 0) statParts.push(t('hub.worklog.messagesShort', { count: row.messageCount }))
            if (row.totalTokens > 0) statParts.push(`${Math.round(row.totalTokens / 1000)}k tok`)
            return `
              <tr>
                <td style="white-space:nowrap;">
                  <span class="proj-pill">
                    <i class="proj-dot" style="background:${projectColorVar(row.project)}"></i>
                    ${esc(formatWorklogOrigin(row))}
                  </span>
                </td>
                <td style="white-space:nowrap;"><span class="badge ${statusClass}">${esc(row.statusLabel)}</span></td>
                <td style="min-width:240px;">
                  <div class="tbl-title">${esc(localizeSentinelText(stripLegacyTitlePrefix(row.title) || row.title))}</div>
                  <div class="tbl-summary">${esc(row.summary)}</div>
                </td>
                <td style="white-space:nowrap;">
                  <span>${esc(agentLabel(row.agent))}</span>
                  ${row.subtaskCount > 0 ? `<span class="badge badge-neutral" style="margin-left:4px;">${esc(t('hub.summary.subtaskBadge', { count: row.subtaskCount }))}</span>` : ''}
                </td>
                <td style="white-space:nowrap;color:var(--text-2);font-family:var(--mono);font-size:11px;">${esc(statParts.join(' · '))}</td>
                <td style="white-space:nowrap;text-align:right;">
                  <button class="btn btn-xs" type="button" data-wl-open="${esc(row.entryId)}">${esc(t('common.open'))}</button>
                </td>
              </tr>`
          })
          .join('')

  hubSummaryBodyEl.innerHTML = `
    <div class="kpi-grid">
      <div class="kpi-card">
        <span class="kpi-label">${esc(t('hub.summary.kpiMainTasks', { range: r.rangeLabel }))}</span>
        <span class="kpi-val">${r.totals.entries}</span>
        <span class="kpi-sub">${esc(t('hub.summary.kpiProjects', { count: r.totals.projects }))}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">${esc(t('hub.summary.kpiSubtasks'))}</span>
        <span class="kpi-val">${r.totals.subtasks}</span>
        <span class="kpi-sub">${esc(t('hub.summary.kpiSubtasksSub'))}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">${esc(t('hub.summary.kpiClosed'))}</span>
        <span class="kpi-val">${r.totals.decisions + r.totals.todosDone}</span>
        <span class="kpi-sub">${esc(t('hub.summary.kpiClosedSub', { decisions: r.totals.decisions, todos: r.totals.todosDone }))}</span>
      </div>
      <div class="kpi-card">
        <span class="kpi-label">${esc(t('hub.summary.kpiCommits'))}</span>
        <span class="kpi-val">${r.totals.commits}</span>
        <span class="kpi-sub">${esc(r.totals.totalTokens > 0 ? t('hub.summary.kpiTokens', { k: Math.round(r.totals.totalTokens / 1000) }) : t('hub.summary.kpiCommitsSub'))}</span>
      </div>
    </div>

    <div class="summary-section-card">
      <div class="summary-section-head">
        <span class="summary-section-title">${esc(t('hub.summary.statechartTitle'))}</span>
        <div class="btn-row">
          ${
            summaryStateFilter
              ? `<button class="btn btn-xs" type="button" data-sc-clear="1">${esc(t('hub.summary.clearStateFilter'))}</button>`
              : `<span class="card-time">${esc(t('hub.summary.statechartHint'))}</span>`
          }
          <button class="btn btn-xs btn-ghost" type="button" data-sc-mermaid-toggle="1">
            ${esc(showMermaidSource ? t('hub.summary.hideMermaid') : t('hub.summary.showMermaid'))}
          </button>
        </div>
      </div>
      <div class="statechart-flow">${flowHtml}</div>
      ${showMermaidSource ? `<pre class="mermaid-code">${esc(r.statechart.mermaid)}</pre>` : ''}
    </div>

    <div class="summary-section-card">
      <div class="summary-section-head">
        <span class="summary-section-title">${esc(t('hub.summary.tableTitle', { count: visibleRows.length }))}</span>
        ${projectChipsHtml}
      </div>
      <div class="table-wrap">
        <table class="summary-table">
          <thead>
            <tr>
              <th>${esc(t('hub.summary.col.project'))}</th>
              <th>${esc(t('hub.summary.col.status'))}</th>
              <th>${esc(t('hub.summary.col.item'))}</th>
              <th>${esc(t('hub.summary.col.agent'))}</th>
              <th>${esc(t('hub.summary.col.output'))}</th>
              <th style="text-align:right;">${esc(t('hub.summary.col.action'))}</th>
            </tr>
          </thead>
          <tbody>${tableRowsHtml}</tbody>
        </table>
      </div>
    </div>`
}

function renderActive(): void {
  syncViewTabs()
  updateHeaderStats()
  if (activeView === 'room') renderCommandRoomView()
  else if (activeView === 'worklog') renderWorklogView()
  else if (activeView === 'summary') renderSummaryView()
  else renderTodoKanban()
}

// --- Event Listeners ---
document.querySelectorAll<HTMLButtonElement>('[data-hub-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.hubView as HubView
    if (!next || next === activeView) return
    activeView = next
    void orca.storage.set(HUB_VIEW_PREF_KEY, next).catch(() => undefined)
    renderActive()
    if (next === 'summary') void loadSummaryReport()
    if (next === 'room' && !roomSnap) {
      const req = latestRequests.next('room.load')
      void orca.plugin.request('room.get', { refresh: false }).then((snap) => {
        if (!req.isCurrent()) return
        roomSnap = snap
        if (activeView === 'room') renderCommandRoomView()
      })
    }
  })
})

document.getElementById('room-sub-switch')?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-room-sub]')
  const sub = btn?.dataset.roomSub as RoomSubView | undefined
  if (!sub || sub === roomSubView) return
  roomSubView = sub
  renderCommandRoomView()
})

document.getElementById('room-status-filter')?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-room-filter]')
  const f = btn?.dataset.roomFilter as RoomStatusFilter | undefined
  if (!f || f === roomStatusFilter) return
  roomStatusFilter = f
  renderCommandRoomView()
})

hubRoomBodyEl.addEventListener('click', async (ev) => {
  const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-room-session],[data-room-bot],[data-room-ws]')
  if (!target) return
  const payload = {
    ...(target.dataset.roomSession ? { sessionId: target.dataset.roomSession } : {}),
    ...(target.dataset.roomBot ? { botName: target.dataset.roomBot } : {}),
    ...(target.dataset.roomWs ? { workspaceId: target.dataset.roomWs } : {})
  }
  const res = await orca.plugin.request('room.openTarget', payload)
  if (!res.ok) pushToast(res.message || t('hub.room.openWindowFailed'), 'danger')
  else if (res.message) pushToast(res.message, 'success', 2000)
})

hubLangBtn?.addEventListener('click', () => {
  const next = toggleLocale()
  applyLocale(next, true)
  void orca.storage.set(LANGUAGE_STORAGE_KEY, next).catch(() => undefined)
  void orca.plugin.request('settings.setLanguage', { language: next }).catch(() => undefined)
})

hubGoSummaryBtn.addEventListener('click', () => {
  activeView = 'summary'
  if (spanDays === 7) summaryRange = '7d'
  else if (spanDays === 3) summaryRange = '3d'
  else {
    const today = formatLocalDayString(Date.now())
    const yest = formatLocalDayString(Date.now() - 24 * 60 * 60 * 1000)
    if (selectedDate === today) summaryRange = 'today'
    else if (selectedDate === yest) summaryRange = 'yesterday'
    else {
      summaryRange = 'date'
      summaryDate = selectedDate
    }
  }
  summaryProject = projectFilter
  summaryStateFilter = null
  void orca.storage.set(HUB_VIEW_PREF_KEY, 'summary').catch(() => undefined)
  renderActive()
  void loadSummaryReport()
})

document.getElementById('sum-range-switch')?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-sum-range]')
  const r = btn?.dataset.sumRange as WorklogSummaryRange | undefined
  if (!r) return
  summaryRange = r
  summaryStateFilter = null
  void loadSummaryReport()
})

sumDatePicker.addEventListener('change', () => {
  if (!sumDatePicker.value) return
  summaryDate = sumDatePicker.value
  summaryRange = 'date'
  summaryStateFilter = null
  void loadSummaryReport()
})

sumProjectSel.addEventListener('change', () => {
  summaryProject = sumProjectSel.value || '__all__'
  void loadSummaryReport()
})

sumCopyMdBtn.addEventListener('click', async () => {
  if (!summaryReport) return
  const ok = await copyTextToClipboard(summaryReport.markdown)
  pushToast(ok ? t('hub.summary.copiedMd') : t('common.copyFailedClipboard'), ok ? 'success' : 'warning')
})

sumAiLaunchBtn.addEventListener('click', async () => {
  await submitGuard.run('hub:ai-summary', async () => {
    sumAiLaunchBtn.disabled = true
    try {
      const res = await orca.plugin.request('worklog.aiSummarizeWithAgent', {
        ...buildSummaryRequestInput(),
        agent: sumAgentSel.value || 'antigravity'
      })
      pushToast(
        res.message || (res.ok ? t('hub.summary.aiLaunched') : t('hub.summary.aiLaunchFailed')),
        res.ok ? 'success' : 'danger',
        4500
      )
    } finally {
      sumAiLaunchBtn.disabled = false
    }
  })
})

hubSummaryBodyEl.addEventListener('click', async (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-sc-node],[data-sc-clear],[data-sc-mermaid-toggle],[data-sum-proj],[data-wl-open]')
  if (!el) return
  if (el.dataset.scNode) {
    const next = el.dataset.scNode as WorklogSummaryStateNode['id']
    summaryStateFilter = summaryStateFilter === next ? null : next
    renderSummaryView()
    return
  }
  if (el.dataset.scClear) {
    summaryStateFilter = null
    renderSummaryView()
    return
  }
  if (el.dataset.scMermaidToggle) {
    showMermaidSource = !showMermaidSource
    renderSummaryView()
    return
  }
  if (el.dataset.sumProj) {
    summaryProject = el.dataset.sumProj
    void loadSummaryReport()
    return
  }
  if (el.dataset.wlOpen) {
    const res = await orca.plugin.request('worklog.openSession', { entryId: el.dataset.wlOpen })
    if (!res.ok) pushToast(res.message || t('toast.openSessionFailed'), 'danger')
    else if (res.message) pushToast(res.message, 'success', 2200)
  }
})

hubRefreshBtn.addEventListener('click', async () => {
  await submitGuard.run('hub:refresh', async () => {
    const req = latestRequests.next('hub.refresh')
    hubRefreshBtn.disabled = true
    try {
      const [b, r, w, td] = await Promise.all([
        orca.plugin.request('board.get', { refresh: false }),
        orca.plugin.request('room.get', { refresh: activeView === 'room' }),
        orca.plugin.request('worklog.get', { days: 14, refresh: true }),
        orca.plugin.request('todo.get', { refresh: true })
      ])
      if (!req.isCurrent()) return
      board = b
      roomSnap = r
      worklog = w
      setBaseTodos(td)
      if (activeView === 'summary') await loadSummaryReport()
      renderActive()
      pushToast(t('hub.refreshedAll'), 'success', 1800)
    } catch (err) {
      if (!req.isCurrent()) return
      pushToast((err as Error).message || t('common.refreshFailed'), 'danger')
    } finally {
      hubRefreshBtn.disabled = false
    }
  })
})

weekStripEl.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-select-date]')
  if (!btn?.dataset.selectDate) return
  selectedDate = btn.dataset.selectDate
  renderWorklogView()
})

document.getElementById('span-switch')?.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-span]')
  if (!btn?.dataset.span) return
  const n = Number(btn.dataset.span)
  if (n === 1 || n === 3 || n === 7) {
    spanDays = n
    renderWorklogView()
  }
})

wlProjectSel.addEventListener('change', () => {
  projectFilter = wlProjectSel.value || '__all__'
  renderWorklogView()
})

wlAgentSel.addEventListener('change', () => {
  agentFilter = wlAgentSel.value || '__all__'
  renderWorklogView()
})

hubExportMdBtn.addEventListener('click', async () => {
  await submitGuard.run('hub:export-md', async () => {
    const res = await orca.plugin.request('worklog.exportMarkdown', {
      date: selectedDate,
      spanDays,
      ...(projectFilter !== '__all__' ? { project: projectFilter } : {})
    })
    if (res.ok) {
      const ok = await copyTextToClipboard(res.markdown)
      pushToast(ok ? t('hub.worklog.copiedMd') : t('common.copyFailedClipboard'), ok ? 'success' : 'warning')
    }
  })
})

hubWorklogBodyEl.addEventListener('click', async (ev) => {
  const toggleBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-wl-toggle-children]')
  if (toggleBtn?.dataset.wlToggleChildren) {
    const id = toggleBtn.dataset.wlToggleChildren
    if (expandedWlChildrenIds.has(id)) expandedWlChildrenIds.delete(id)
    else expandedWlChildrenIds.add(id)
    renderWorklogView()
    return
  }
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-wl-open]')
  if (btn?.dataset.wlOpen) {
    ev.stopPropagation()
    const res = await orca.plugin.request('worklog.openSession', { entryId: btn.dataset.wlOpen })
    if (!res.ok) pushToast(res.message || t('toast.openSessionFailed'), 'danger')
    else if (res.message) pushToast(res.message, 'success', 2200)
    return
  }
  const subRow = (ev.target as HTMLElement).closest<HTMLElement>('[data-wl-sub-open]')
  const subId = (subRow?.dataset.wlSubOpen || '').trim()
  if (!subRow || !subId) return
  if ((ev.target as HTMLElement).closest('button, a, input, textarea, select')) return
  if ((window.getSelection()?.toString() || '').trim().length > 0) return
  ev.stopPropagation()
  const res = await orca.plugin.request('worklog.openSession', { entryId: subId })
  if (!res.ok) pushToast(res.message || t('toast.openSessionFailed'), 'danger')
  else if (res.message) pushToast(res.message, 'success', 2200)
})

hubWorklogBodyEl.addEventListener('keydown', (ev) => {
  if ((ev.key !== 'Enter' && ev.key !== ' ') || ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return
  const target = ev.target as HTMLElement | null
  const subId = (target?.dataset?.wlSubOpen || '').trim()
  if (!subId) return
  ev.preventDefault()
  ev.stopPropagation()
  void orca.plugin.request('worklog.openSession', { entryId: subId }).then((res) => {
    if (!res.ok) pushToast(res.message || t('toast.openSessionFailed'), 'danger')
    else if (res.message) pushToast(res.message, 'success', 2200)
  })
})

async function runOptimisticHubTodoAction(
  id: string,
  mutation: OptimisticTodoMutation,
  fn: () => Promise<{ ok: boolean; message?: string; snapshot?: TodoSnapshot }>
): Promise<void> {
  await submitGuard.run(`hub-todo-opt:${mutation.type}:${id}`, async () => {
    const opId = todoOverlay.add(mutation)
    reprojectTodos()
    renderTodoKanban()
    try {
      const res = await fn()
      todoOverlay.remove(opId)
      if (res.snapshot) {
        setBaseTodos(res.snapshot)
      } else {
        reprojectTodos()
      }
      if (!res.ok) {
        pushToast(res.message || t('common.operationFailed'), 'danger')
      }
      renderTodoKanban()
    } catch (err) {
      todoOverlay.remove(opId)
      reprojectTodos()
      renderTodoKanban()
      pushToast((err as Error).message || t('common.requestFailed'), 'danger')
    }
  })
}

todoTitleInput.addEventListener('input', () => {
  setHubTodoCreateError(null)
})

createTodoForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const validation = validateTodoTitle(todoTitleInput.value)
  if (!validation.ok) {
    setHubTodoCreateError(validation.message)
    todoTitleInput.focus()
    return
  }
  setHubTodoCreateError(null)
  const title = validation.value
  const notes = todoNotesInput.value.trim()
  const priority = (todoPrioritySel.value || 'medium') as TodoPriority
  const workspaceId = todoWorkspaceSel.value || null
  const ws = todos?.workspaces.find((w) => w.id === workspaceId)

  await submitGuard.run('hub:todo-create', async () => {
    const res = await orca.plugin.request('todo.create', {
      title,
      notes,
      priority,
      status: 'todo',
      workspaceId,
      workspaceName: ws?.name ?? null,
      project: ws?.project ?? null
    })
    if (res.snapshot) setBaseTodos(res.snapshot)
    if (res.ok) {
      todoTitleInput.value = ''
      todoNotesInput.value = ''
    } else {
      pushToast(res.message || t('toast.createFailed'), 'danger')
    }
    renderTodoKanban()
  })
})

const applyHubTodoSearch = (nextSearch: string): void => {
  if (todoSearch === nextSearch) return
  todoSearch = nextSearch
  renderTodoKanban()
}

bindSearchClearControl(todoSearchInput, todoSearchClearBtn, (val) => {
  todoSearchDebouncer.schedule(val, applyHubTodoSearch)
})

todoProjectSel.addEventListener('change', () => {
  todoProjectFilter = todoProjectSel.value || '__all__'
  renderTodoKanban()
})

kanbanGridEl.addEventListener('change', (ev) => {
  const sel = ev.target as HTMLSelectElement
  if (sel.dataset.kWs) {
    const id = sel.dataset.kWs
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, workspaceId: sel.value })
    if (todoDispatchErrors.has(id)) {
      todoDispatchErrors.delete(id)
      renderTodoKanban()
    }
  } else if (sel.dataset.kAgent) {
    const id = sel.dataset.kAgent
    const prev = dispatchSelections.get(id) || { workspaceId: '', agent: 'antigravity' }
    dispatchSelections.set(id, { ...prev, agent: sel.value })
  }
})

kanbanGridEl.addEventListener('click', async (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-k-action]')
  if (!btn) return
  const action = btn.dataset.kAction
  const id = btn.dataset.id || ''
  if (!id || !todos) return

  if (action === 'cycle-prio') {
    const nextPrio = (btn.dataset.priority || 'medium') as TodoPriority
    await runOptimisticHubTodoAction(
      id,
      { type: 'priority', id, priority: nextPrio, at: Date.now() },
      () => orca.plugin.request('todo.update', { id, priority: nextPrio })
    )
  } else if (action === 'move') {
    const status = btn.dataset.status as TodoStatus
    await runOptimisticHubTodoAction(
      id,
      { type: 'status', id, status, at: Date.now() },
      () => orca.plugin.request('todo.update', { id, status })
    )
  } else if (action === 'delete') {
    await runOptimisticHubTodoAction(
      id,
      { type: 'delete', id },
      () => orca.plugin.request('todo.delete', { id })
    )
  } else if (action === 'dispatch-toggle') {
    openDispatchId = openDispatchId === id ? null : id
    todoDispatchErrors.delete(id)
    renderTodoKanban()
  } else if (action === 'dispatch-run') {
    const wsEl = kanbanGridEl.querySelector<HTMLSelectElement>(`[data-k-ws="${CSS.escape(id)}"]`)
    const agEl = kanbanGridEl.querySelector<HTMLSelectElement>(`[data-k-agent="${CSS.escape(id)}"]`)
    const item = todos.items.find((tItem) => tItem.id === id)
    const workspaceId = wsEl?.value || item?.workspaceId || todos.workspaces[0]?.id || ''
    const agent = agEl?.value || item?.linkedAgent || todos.agents[0] || 'antigravity'
    const wsValidation = validateTodoWorkspace(workspaceId)
    if (!wsValidation.ok) {
      todoDispatchErrors.set(id, wsValidation.message)
      renderTodoKanban()
      kanbanGridEl.querySelector<HTMLSelectElement>(`[data-k-ws="${CSS.escape(id)}"]`)?.focus()
      return
    }
    todoDispatchErrors.delete(id)
    await submitGuard.run(`hub:todo-dispatch:${id}`, async () => {
      busyIds.add(id)
      renderTodoKanban()
      try {
        const res = await orca.plugin.request('todo.dispatch', { id, workspaceId: wsValidation.value, agent })
        if (res.snapshot) setBaseTodos(res.snapshot)
        if (res.ok) {
          openDispatchId = null
          pushToast(res.message || t('hub.todo.dispatchedToast'), 'success')
        } else {
          pushToast(res.message || t('toast.dispatchFailed'), 'danger')
        }
      } finally {
        busyIds.delete(id)
        renderTodoKanban()
      }
    })
  }
})

toastDockEl.addEventListener('click', (ev) => {
  const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-toast-close]')
  if (btn?.dataset.toastClose) {
    ev.stopPropagation()
    dismissToast(btn.dataset.toastClose)
  }
})

// --- Bootstrap ---
function applyTheme(scheme: 'light' | 'dark'): void {
  document.documentElement.classList.toggle('dark', scheme === 'dark')
  document.documentElement.classList.toggle('light', scheme === 'light')
}

async function boot(): Promise<void> {
  try {
    const [savedLangRaw, pref, prefRange] = await Promise.all([
      orca.storage.get(LANGUAGE_STORAGE_KEY).catch(() => null),
      orca.storage.get(HUB_VIEW_PREF_KEY).catch(() => null),
      orca.storage.get(HUB_SUMMARY_RANGE_PREF_KEY).catch(() => null)
    ])
    applyLocale(normalizeLocale(savedLangRaw), false)
    if (pref === 'room' || pref === 'worklog' || pref === 'summary' || pref === 'todos') activeView = pref
    if (
      prefRange === 'today' ||
      prefRange === '24h' ||
      prefRange === 'yesterday' ||
      prefRange === '3d' ||
      prefRange === '7d' ||
      prefRange === 'date'
    ) {
      summaryRange = prefRange
    }
  } catch {
    applyLocale('en', false)
  }

  orca.on('theme', ({ colorScheme }) => applyTheme(colorScheme))

  orca.plugin.on('language.changed', ({ language }) => {
    applyLocale(normalizeLocale(language))
  })

  orca.plugin.on('board.changed', (next: BoardSnapshot) => {
    board = next
    if (next.settings?.language) {
      const nextLoc = normalizeLocale(next.settings.language)
      if (nextLoc !== getLocale()) {
        applyLocale(nextLoc)
      }
    }
    updateHeaderStats()
  })

  orca.plugin.on('room.changed', (next: CommandRoomSnapshot) => {
    roomSnap = next
    if (activeView === 'room') renderCommandRoomView()
  })

  orca.plugin.on('worklog.changed', (next: WorklogSnapshot) => {
    worklog = next
    if (activeView === 'worklog') renderWorklogView()
  })

  orca.plugin.on('todo.changed', (next: TodoSnapshot) => {
    setBaseTodos(next)
    if (activeView === 'todos') renderTodoKanban()
  })

  // Render layout-matched skeleton immediately before async handshake resolves.
  renderActive()

  // Fetch initial data before completing document handshake so the very first frame renders real content.
  try {
    const [b, r, w, td] = await Promise.all([
      orca.plugin.request('board.get', { refresh: false }),
      orca.plugin.request('room.get', { refresh: false }),
      orca.plugin.request('worklog.get', { days: 14, refresh: true }),
      orca.plugin.request('todo.get', { refresh: false })
    ])
    board = b
    if (b.settings?.language) {
      applyLocale(normalizeLocale(b.settings.language), false)
    }
    roomSnap = r
    worklog = w
    setBaseTodos(td)
    const todayCount = w.entries.filter((e) => e.date === selectedDate).length
    if (todayCount === 0 && w.entries.length > 0) {
      spanDays = 7
    }
    if (activeView === 'summary') {
      summaryReport = await orca.plugin.request('worklog.summarize', buildSummaryRequestInput())
    }
  } catch (err) {
    pushToast(t('hub.loadFailed', { error: (err as Error).message }), 'danger')
  }

  renderActive()

  // Handshake with Orca custom editor document host cleanly without dirtying the placeholder file.
  if (orca.document?.session) {
    try {
      await orca.document.session()
    } catch {
      // Safe fallback when opened in standalone preview/test harness.
    }
  }
}

void boot()
