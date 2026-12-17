// Pure domain router for Needs you item replies so decisions never get sent blindly to dead/exhausted chats.
import { isSystemNoticeSession } from './batchRelay'
import type {
  LiveSession,
  NeedsYouDeadReason,
  NeedsYouItem,
  NeedsYouLiveChatCandidate,
  NeedsYouReplyRoute,
  SessionInterruption
} from './protocol'
import { isQuotaFailure } from './quotaErrors'
import {
  AGENT_RATE_LIMIT_KEY,
  quotaFromRateLimit,
  RELAY_PROMPT_MAX_CHARS,
  truncateKeepHead,
  type RawRateLimit
} from './resumeSwitch'

export const MAX_NEEDS_YOU_LIVE_CANDIDATES = 5
const ITEM_CONTEXT_MAX_CHARS = 1200
const ITEM_QUESTIONS_MAX_CHARS = 1200
const ITEM_ANSWER_MAX_CHARS = 2000

export type ExhaustedRateLimitEntry = RawRateLimit | { exhausted?: boolean | null } | null | undefined

export interface NeedsYouBotCatalogEntry {
  id?: string
  name: string
  agent?: string
}

export interface ResolveNeedsYouReplyRouteInput {
  item: NeedsYouItem
  liveSessions: readonly LiveSession[]
  bots?: readonly NeedsYouBotCatalogEntry[]
  rateLimits?: Readonly<Record<string, ExhaustedRateLimitEntry>> | null
  exhaustedAgents?: ReadonlySet<string>
  now?: number
}

export interface BuildNeedsYouRerouteBodyInput {
  item: Pick<NeedsYouItem, 'number' | 'title' | 'botName' | 'context' | 'questions' | 'questionSummary'>
  answer: string
  originChatId?: string
  originAgent?: string
}

export interface BuildNeedsYouRelayPromptInput {
  item: Pick<NeedsYouItem, 'number' | 'title' | 'botName' | 'context' | 'questions' | 'questionSummary'>
  answer: string
  toLabel: string
  originAgent?: string
  originDetail?: string
}

const RATE_LIMIT_KEY_TO_AGENTS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>()
  for (const [agentId, limitKey] of Object.entries(AGENT_RATE_LIMIT_KEY)) {
    const k = limitKey.trim().toLowerCase()
    const list = map.get(k) ?? []
    list.push(agentId.trim().toLowerCase())
    map.set(k, list)
  }
  return map
})()

function bareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function normalizeAgent(agent: string | null | undefined): string {
  return (agent || '').trim().toLowerCase()
}

function normalizeName(name: string | null | undefined): string {
  return (name || '').trim().toLowerCase()
}

function isHardInterruption(interruption: SessionInterruption | null | undefined): boolean {
  if (!interruption) return false
  if (isQuotaFailure(interruption)) return true
  return (
    interruption.kind === 'quota' ||
    interruption.kind === 'failed' ||
    interruption.kind === 'network' ||
    interruption.kind === 'cancelled'
  )
}

function isRateLimitEntryExhausted(entry: ExhaustedRateLimitEntry, now: number): boolean {
  if (!entry || typeof entry !== 'object') return false
  if (typeof (entry as { exhausted?: unknown }).exhausted === 'boolean') {
    return (entry as { exhausted: boolean }).exhausted
  }
  return quotaFromRateLimit(entry as RawRateLimit, now).exhausted
}

/**
 * Merges agents exhausted in `rateLimits` (supporting both raw `orca account list` payloads and parsed quota objects)
 * with agents currently carrying an unrecovered quota failure in `liveSessions`. Returned IDs are lowercase.
 */
export function collectExhaustedAgents(
  liveSessions: readonly LiveSession[],
  rateLimits?: Readonly<Record<string, ExhaustedRateLimitEntry>> | null,
  now = Date.now()
): Set<string> {
  const exhausted = new Set<string>()
  if (rateLimits && typeof rateLimits === 'object') {
    for (const [rawKey, entry] of Object.entries(rateLimits)) {
      if (!isRateLimitEntryExhausted(entry, now)) continue
      const key = normalizeAgent(rawKey)
      if (!key) continue
      exhausted.add(key)
      for (const mapped of RATE_LIMIT_KEY_TO_AGENTS.get(key) ?? []) {
        exhausted.add(mapped)
      }
    }
  }
  for (const session of liveSessions) {
    if (session.rawState === 'working') continue
    if (!isQuotaFailure(session.interruption)) continue
    const agent = normalizeAgent(session.agent)
    if (agent) exhausted.add(agent)
  }
  return exhausted
}

function resolveBotWorktreeId(
  botLower: string,
  originSession: LiveSession | undefined,
  liveSessions: readonly LiveSession[]
): string | undefined {
  const isRealWorktree = (wt: string | undefined): wt is string => Boolean(wt && wt.trim() && !wt.startsWith('bot:'))
  const sameBot = liveSessions.filter(
    (s) => s.isBotChat === true && normalizeName(s.botName) === botLower && isRealWorktree(s.worktreeId)
  )
  const home = sameBot.find((s) => s.isHomeChat)
  if (home) return home.worktreeId.trim()
  if (originSession && isRealWorktree(originSession.worktreeId)) return originSession.worktreeId.trim()
  if (sameBot.length > 0) {
    const newest = [...sameBot].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
    return newest.worktreeId.trim()
  }
  return undefined
}

/**
 * Decides whether a Needs you item reply can go directly to its origin chat or must reroute to a live Bot chat /
 * fresh relay chat to avoid waking a dead or quota-exhausted session.
 */
export function resolveNeedsYouReplyRoute(input: ResolveNeedsYouReplyRouteInput): NeedsYouReplyRoute {
  const { item, liveSessions, bots = [], rateLimits, now = Date.now() } = input
  const exhaustedAgents = collectExhaustedAgents(liveSessions, rateLimits, now)
  if (input.exhaustedAgents) {
    for (const agent of input.exhaustedAgents) {
      const normalized = normalizeAgent(agent)
      if (normalized) exhaustedAgents.add(normalized)
    }
  }

  const originBare = bareSessionId(item.chatId)
  const originSession = originBare
    ? liveSessions.find((s) => bareSessionId(s.id) === originBare)
    : undefined

  const botLower = normalizeName(item.botName)
  const botRow = botLower ? bots.find((b) => normalizeName(b.name) === botLower) : undefined
  const botDefaultAgent = normalizeAgent(botRow?.agent)
  const botDefaultAgentExhausted = Boolean(botDefaultAgent && exhaustedAgents.has(botDefaultAgent))

  let reason: NeedsYouDeadReason | null = null
  if (originSession) {
    if (originSession.rawState !== 'working' && isHardInterruption(originSession.interruption)) {
      reason = isQuotaFailure(originSession.interruption) ? 'origin_quota' : 'origin_failed'
    } else if (originSession.rawState !== 'working' && exhaustedAgents.has(normalizeAgent(originSession.agent))) {
      reason = 'origin_agent_exhausted'
    }
  } else if (botDefaultAgentExhausted) {
    reason = 'origin_missing_bot_exhausted'
  }

  if (!reason) {
    return {
      kind: 'direct',
      ...(item.chatId ? { chatId: item.chatId } : {})
    }
  }

  const liveCandidates: NeedsYouLiveChatCandidate[] = liveSessions
    .filter((s) => {
      if (s.isBotChat !== true) return false
      if (!botLower || normalizeName(s.botName) !== botLower) return false
      if (originBare && bareSessionId(s.id) === originBare) return false
      if (s.isBackfilledBotChat === true) return false
      if (isSystemNoticeSession(s)) return false
      if (s.rawState !== 'working' && isHardInterruption(s.interruption)) return false
      if (exhaustedAgents.has(normalizeAgent(s.agent))) return false
      return true
    })
    .map((s) => ({
      sessionId: s.id,
      title: (s.activityTitle || s.title || s.botName || '').trim() || s.id,
      agent: s.agent,
      rawState: s.rawState,
      isHomeChat: Boolean(s.isHomeChat),
      updatedAt: s.updatedAt || 0
    }))
    .sort((a, b) => {
      const aWorking = a.rawState === 'working' ? 0 : 1
      const bWorking = b.rawState === 'working' ? 0 : 1
      if (aWorking !== bWorking) return aWorking - bWorking
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      const aHome = a.isHomeChat ? 1 : 0
      const bHome = b.isHomeChat ? 1 : 0
      if (aHome !== bHome) return aHome - bHome
      return a.sessionId.localeCompare(b.sessionId)
    })
    .slice(0, MAX_NEEDS_YOU_LIVE_CANDIDATES)

  const originAgent = (originSession?.agent || botRow?.agent || '').trim() || undefined
  const originDetail = originSession?.interruption?.detail?.trim() || undefined
  const botWorktreeId = resolveBotWorktreeId(botLower, originSession, liveSessions)

  return {
    kind: 'reroute_required',
    reason,
    ...(item.chatId ? { originChatId: item.chatId } : {}),
    ...(originAgent ? { originAgent } : {}),
    ...(originDetail ? { originDetail } : {}),
    botDefaultAgentExhausted,
    ...(botWorktreeId ? { botWorktreeId } : {}),
    liveCandidates
  }
}

function summarizeItemQuestions(
  item: Pick<NeedsYouItem, 'questions' | 'questionSummary'>
): string {
  const prompts = (item.questions || [])
    .map((q, idx) => {
      const prompt = (q?.prompt || '').trim()
      if (!prompt) return ''
      const opts = (q.options || [])
        .map((o) => (o?.label || '').trim())
        .filter(Boolean)
      const optSuffix = opts.length > 0 ? `（选项：${opts.join(' / ')}）` : ''
      return item.questions.length > 1 ? `${idx + 1}. ${prompt}${optSuffix}` : `${prompt}${optSuffix}`
    })
    .filter(Boolean)
  const combined = prompts.length > 0 ? prompts.join('\n') : (item.questionSummary || '').trim()
  return combined ? truncateKeepHead(combined, ITEM_QUESTIONS_MAX_CHARS) : ''
}

function summarizeItemContext(context: string | undefined): string {
  const clean = (context || '').trim()
  return clean ? truncateKeepHead(clean, ITEM_CONTEXT_MAX_CHARS) : ''
}

/** Builds the handoff message body when rerouting a Needs you decision to another live chat of the same Bot. */
export function buildNeedsYouRerouteBody(input: BuildNeedsYouRerouteBodyInput): string {
  const { item } = input
  const answer = truncateKeepHead(input.answer, ITEM_ANSWER_MAX_CHARS)
  const questions = summarizeItemQuestions(item)
  const context = summarizeItemContext(item.context)
  const originHint = input.originAgent ? `（原会话所属 Agent「${input.originAgent}」已不可用）` : '（原会话已中断或不可用）'
  const parts = [
    `【改投接手事项 #${item.number}】原事项「${item.title}」因原会话不可用${originHint}，主人已将本次拍板改投到当前存活会话处理。`,
    questions ? `【原待决问题】\n${questions}` : '',
    context ? `【事项背景摘要】\n${context}` : '',
    `【主人拍板回复】\n${answer}`,
    `请收到后第一时间更新原事项 #${item.number} 的状态（切回 in-progress 或按主人拍板直接结单），避免原 Needs you 卡片继续悬停，然后立即按上述决定继续推进。`
  ].filter(Boolean)
  return truncateKeepHead(parts.join('\n\n'), RELAY_PROMPT_MAX_CHARS)
}

/** Builds the launch prompt when opening a fresh relay chat in the Bot workspace to handle a Needs you decision. */
export function buildNeedsYouRelayPrompt(input: BuildNeedsYouRelayPromptInput): string {
  const { item } = input
  const answer = truncateKeepHead(input.answer, ITEM_ANSWER_MAX_CHARS)
  const questions = summarizeItemQuestions(item)
  const context = summarizeItemContext(item.context)
  const fromPart = input.originAgent ? `原会话（${input.originAgent}）` : '原会话'
  const detailPart = input.originDetail ? `（原因：${truncateKeepHead(input.originDetail, 160)}）` : ''
  const parts = [
    `你是 Bot「${item.botName}」的接力会话（${input.toLabel}）：${fromPart}不可用${detailPart}，主人在 Board Pro 针对事项 #${item.number}「${item.title}」给出了拍板回复，请你直接在当前 Bot 工作区接管处理。`,
    questions ? `【原待决问题】\n${questions}` : '',
    context ? `【事项背景摘要】\n${context}` : '',
    `【主人拍板回复】\n${answer}`,
    `重要要求：请在收到后第一时间更新原事项 #${item.number} 的状态（切回 in-progress 或按主人拍板结单），避免原 Needs you 卡片继续悬停；随后先快速核对工作区与已有上下文，再按主人拍板继续完成任务。`
  ].filter(Boolean)
  return truncateKeepHead(parts.join('\n\n'), RELAY_PROMPT_MAX_CHARS)
}
