// Pure Command Room snapshot builder consuming the unified Path B `BoardModel` SSOT
// (zero independent `rawState === 'working' || activeChildCount > 0` status re-derivation).
import {
  createEmptyLedger,
  deriveBoardModel,
  isRunningLiveness,
  liveSessionsToRawWorldSnapshot,
  type BoardModel,
  type DecisionEntity,
  type SessionEntity,
  type SessionLiveness
} from './domain/index'
import { getLocale, t, type Locale } from './i18n/index'
import type {
  CommandAgentStatus,
  CommandRoomBotNode,
  CommandRoomDesk,
  CommandRoomRoom,
  CommandRoomSnapshot,
  CommandRoomWorkerNode,
  LiveSession,
  NeedsYouItem
} from './protocol'
import { compactReply } from './state'
import { stripLegacyStampPrefix } from './titler'

export interface BotCatalogRow {
  id: string
  name: string
  emoji?: string
  agent?: string
  paused?: boolean
}

function splitBotEmoji(rawName: string): { emoji?: string; displayName: string } {
  const trimmed = (rawName || '').trim()
  const match = trimmed.match(
    /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*(.*)$/u
  )
  if (match && match[2]) {
    return { emoji: match[1], displayName: match[2].trim() }
  }
  return { displayName: trimmed || 'Bot' }
}

function livenessToAgentStatus(liveness: SessionLiveness): CommandAgentStatus {
  if (liveness === 'blocked_on_human') return 'waiting'
  if (isRunningLiveness(liveness)) return 'working'
  return 'idle'
}

function ownerBotOf(s: SessionEntity): string | undefined {
  const raw = s.meta?.ownerBotName
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

export function buildCommandRoomSnapshot(input: {
  bots: readonly BotCatalogRow[]
  /** Authoritative domain model from the single SSOT engine (preferred). */
  model?: BoardModel | null
  /** Fallback raw inputs when callers invoke `buildCommandRoomSnapshot` directly in tests. */
  sessions?: readonly LiveSession[]
  needsYouItems?: readonly NeedsYouItem[]
  hiddenWorkspaces?: readonly string[]
  now?: number
  locale?: Locale
}): CommandRoomSnapshot {
  const locale = input.locale ?? getLocale()
  const now = input.now ?? Date.now()
  const model: BoardModel =
    input.model ??
    deriveBoardModel(
      liveSessionsToRawWorldSnapshot(input.sessions ?? [], input.needsYouItems ?? [], {
        capturedAt: now,
        partialSnapshot: false
      }),
      createEmptyLedger(true),
      undefined,
      now
    ).model

  const hiddenSet = new Set(
    (input.hiddenWorkspaces ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)
  )
  const isHidden = (name: string | undefined): boolean => {
    const k = (name || '').trim().toLowerCase()
    return Boolean(k && hiddenSet.has(k))
  }

  const botMap = new Map<string, BotCatalogRow>()
  for (const b of input.bots) {
    if (!b?.name || isHidden(b.name)) continue
    botMap.set(b.name, b)
  }

  // Discover any live Bot chats or decisions not yet in catalog.
  for (const s of model.sessions) {
    const bName = s.isBotChat ? s.botName || s.workspace : ownerBotOf(s)
    if (bName && !botMap.has(bName) && !isHidden(bName)) {
      botMap.set(bName, { id: `bot:${bName}`, name: bName, agent: s.agent })
    }
  }
  for (const d of model.decisions) {
    if (d.attention !== 'unread') continue
    const rawItem = d.raw as NeedsYouItem | undefined
    if (d.botName && !botMap.has(d.botName) && !isHidden(d.botName)) {
      botMap.set(d.botName, { id: rawItem?.botId || `bot:${d.botName}`, name: d.botName })
    }
  }

  const botChatsByName = new Map<string, SessionEntity[]>()
  const workersByBot = new Map<string, CommandRoomWorkerNode[]>()
  const standaloneWorkers: CommandRoomWorkerNode[] = []

  for (const s of model.sessions) {
    if (isHidden(s.workspace) || isHidden(s.botName)) continue

    if (s.isBotChat) {
      const bName = s.botName || s.workspace
      const list = botChatsByName.get(bName) ?? []
      list.push(s)
      botChatsByName.set(bName, list)
      continue
    }

    const status = livenessToAgentStatus(s.liveness)
    const ownerBot = ownerBotOf(s)
    const sinceAt = s.workingSinceAt ?? s.stateStartedAt ?? 0
    const workerNode: CommandRoomWorkerNode = {
      id: `w:${s.id}`,
      sessionId: s.id,
      title: stripLegacyStampPrefix(s.title) || s.workspace,
      agent: s.agent || 'agent',
      status,
      workspace: s.workspace,
      project: (s.repo || s.workspace || t('common.workspaceFallback', undefined, locale)).trim(),
      worktreeId: s.worktreeId ?? '',
      ...(ownerBot ? { ownerBotName: ownerBot } : {}),
      ...(status === 'waiting' && s.reply ? { waitingReason: compactReply(s.reply, 90) } : {}),
      ...(sinceAt > 0 ? { sinceAt } : {}),
      updatedAt: s.updatedAt || 0
    }

    if (ownerBot && botMap.has(ownerBot)) {
      const list = workersByBot.get(ownerBot) ?? []
      list.push(workerNode)
      workersByBot.set(ownerBot, list)
    } else {
      standaloneWorkers.push(workerNode)
    }
  }

  const unreadDecisionsByBot = new Map<string, DecisionEntity[]>()
  for (const d of model.decisions) {
    if (d.attention !== 'unread') continue
    if (!d.botName || isHidden(d.botName)) continue
    const list = unreadDecisionsByBot.get(d.botName) ?? []
    list.push(d)
    unreadDecisionsByBot.set(d.botName, list)
  }

  const statusRank: Record<CommandAgentStatus, number> = {
    waiting: 0,
    working: 1,
    idle: 2,
    done: 3,
    paused: 4
  }

  const botNodes: CommandRoomBotNode[] = []
  for (const [bName, meta] of botMap.entries()) {
    const chats = (botChatsByName.get(bName) ?? []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const workers = (workersByBot.get(bName) ?? []).sort(
      (a, b) => statusRank[a.status] - statusRank[b.status] || b.updatedAt - a.updatedAt
    )
    const items = unreadDecisionsByBot.get(bName) ?? []
    const waitingChats = chats.filter((c) => livenessToAgentStatus(c.liveness) === 'waiting')
    const workingChats = chats.filter((c) => livenessToAgentStatus(c.liveness) === 'working')
    const workingWorkers = workers.filter((w) => w.status === 'working')
    const waitingWorkers = workers.filter((w) => w.status === 'waiting')

    const waitingCount = items.length + waitingChats.length + waitingWorkers.length
    const workingCount = workingChats.length + workingWorkers.length

    let status: CommandAgentStatus = 'idle'
    if (meta.paused) status = 'paused'
    else if (waitingCount > 0) status = 'waiting'
    else if (workingCount > 0) status = 'working'

    const homeChat = chats.find((c) => c.isHomeChat) ?? chats[0]
    const latestChat = chats[0]
    const { emoji, displayName } = splitBotEmoji(bName)
    const finalEmoji = meta.emoji || emoji
    const latestSummary =
      items[0]?.title || (latestChat?.reply ? compactReply(latestChat.reply, 80) : undefined)

    botNodes.push({
      id: meta.id || `bot:${bName}`,
      name: bName,
      displayName,
      ...(finalEmoji ? { emoji: finalEmoji } : {}),
      agent: latestChat?.agent || meta.agent || 'antigravity',
      status,
      paused: Boolean(meta.paused),
      waitingCount,
      workingCount,
      chatCount: chats.length,
      ...(homeChat?.id ? { homeSessionId: homeChat.id } : {}),
      latestActivityAt: Math.max(
        latestChat?.updatedAt || 0,
        ...workers.map((w) => w.updatedAt),
        ...items.map((i) => i.updatedAt)
      ),
      ...(latestSummary ? { latestSummary } : {}),
      workers
    })
  }

  botNodes.sort(
    (a, b) =>
      statusRank[a.status] - statusRank[b.status] ||
      b.waitingCount - a.waitingCount ||
      b.workingCount - a.workingCount ||
      b.latestActivityAt - a.latestActivityAt
  )

  standaloneWorkers.sort((a, b) => statusRank[a.status] - statusRank[b.status] || b.updatedAt - a.updatedAt)

  // --- Build Office Rooms (Room 01: Bots Hall, followed by each active project room) ---
  const rooms: CommandRoomRoom[] = []

  const botsDesk: CommandRoomDesk[] = []
  const botsLounge: CommandRoomDesk[] = []
  for (const b of botNodes) {
    const desk: CommandRoomDesk = {
      id: `desk-bot:${b.name}`,
      name: b.displayName,
      role: 'bot',
      ...(b.emoji ? { emoji: b.emoji } : {}),
      agent: b.agent,
      status: b.status,
      title:
        b.waitingCount > 0
          ? t('room.deskWaiting', { count: b.waitingCount }, locale)
          : b.workingCount > 0
            ? t('room.deskWorking', { count: b.workingCount }, locale)
            : t('room.deskStandby', undefined, locale),
      ...(b.latestSummary ? { subtitle: b.latestSummary } : {}),
      waitingCount: b.waitingCount,
      updatedAt: b.latestActivityAt,
      ...(b.homeSessionId ? { sessionId: b.homeSessionId } : {}),
      botName: b.name
    }
    if (b.status === 'waiting' || b.status === 'working') botsDesk.push(desk)
    else botsLounge.push(desk)
  }

  if (botNodes.length > 0) {
    rooms.push({
      id: 'room:bots',
      indexLabel: '01',
      name: t('room.botsHall', undefined, locale),
      kind: 'bots',
      totalCount: botNodes.length,
      workingCount: botNodes.filter((b) => b.status === 'working').length,
      waitingCount: botNodes.filter((b) => b.status === 'waiting').length,
      atDesk: botsDesk,
      inLounge: botsLounge
    })
  }

  const allWorkers = [...botNodes.flatMap((b) => b.workers), ...standaloneWorkers]
  const byProject = new Map<string, CommandRoomWorkerNode[]>()
  for (const w of allWorkers) {
    const proj = w.project || t('common.workspaceFallback', undefined, locale)
    const list = byProject.get(proj) ?? []
    list.push(w)
    byProject.set(proj, list)
  }

  const projectRooms = [...byProject.entries()]
    .map(([proj, list]) => {
      const sorted = [...list].sort(
        (a, b) => statusRank[a.status] - statusRank[b.status] || b.updatedAt - a.updatedAt
      )
      const atDesk: CommandRoomDesk[] = []
      const inLounge: CommandRoomDesk[] = []
      for (const w of sorted) {
        const d: CommandRoomDesk = {
          id: `desk-w:${w.sessionId}`,
          name: w.workspace,
          role: w.ownerBotName ? 'worker' : 'session',
          agent: w.agent,
          status: w.status,
          title: w.title,
          ...(w.ownerBotName ? { subtitle: t('room.dispatchedBy', { bot: w.ownerBotName }, locale) } : {}),
          waitingCount: w.status === 'waiting' ? 1 : 0,
          ...(w.sinceAt ? { sinceAt: w.sinceAt } : {}),
          updatedAt: w.updatedAt,
          sessionId: w.sessionId,
          workspaceId: w.worktreeId
        }
        if (w.status === 'waiting' || w.status === 'working') atDesk.push(d)
        else inLounge.push(d)
      }
      return {
        proj,
        workingCount: sorted.filter((w) => w.status === 'working').length,
        waitingCount: sorted.filter((w) => w.status === 'waiting').length,
        totalCount: sorted.length,
        atDesk,
        inLounge
      }
    })
    .sort((a, b) => b.waitingCount - a.waitingCount || b.workingCount - a.workingCount || b.totalCount - a.totalCount)

  projectRooms.forEach((pr) => {
    rooms.push({
      id: `room:proj:${pr.proj}`,
      indexLabel: String(rooms.length + 1).padStart(2, '0'),
      name: pr.proj,
      kind: 'project',
      totalCount: pr.totalCount,
      workingCount: pr.workingCount,
      waitingCount: pr.waitingCount,
      atDesk: pr.atDesk,
      inLounge: pr.inLounge
    })
  })

  const totalWorking =
    botNodes.filter((b) => b.status === 'working').length +
    allWorkers.filter((w) => w.status === 'working').length
  const totalWaiting =
    botNodes.reduce((acc, b) => acc + b.waitingCount, 0) +
    standaloneWorkers.filter((w) => w.status === 'waiting').length
  const totalAgents = botNodes.length + allWorkers.length
  const totalIdle = Math.max(
    0,
    totalAgents -
      totalWorking -
      botNodes.filter((b) => b.status === 'waiting').length -
      allWorkers.filter((w) => w.status === 'waiting').length
  )

  return {
    generatedAt: now,
    totals: {
      bots: botNodes.length,
      agents: totalAgents,
      working: totalWorking,
      waiting: totalWaiting,
      idle: totalIdle
    },
    bots: botNodes,
    standaloneWorkers,
    rooms
  }
}
