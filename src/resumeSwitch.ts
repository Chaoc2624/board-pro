// Pure logic for「继续 ▾」— continue an interrupted card with a different Agent / model / effort.
//
// Verified Orca interfaces (Orca 1.4.304):
// - quota:   `orca account list --json` → result.rateLimits.<provider>.{status,session,weekly,monthly}
// - catalog: `orca agent installed --json` + `orca agent models --agent <id> --json`
// - launch:  `orca agent launch --agent --model --effort --worktree --surface chat --prompt` (plugin-callable)
// - worker:  `orca orchestration worker-start --task --retry-of --agent --model --effort` needs a coordinator
//            identity the plugin does not have, so a Worker card is switched by handing the request to its
//            coordinator Bot (`orchestration send --from plugin:board-pro --to bot:<name> --type handoff`).
// - Fast mode / Ultracode have NO CLI surface (`--effort ultracode` is refused, there is no --fast) — they are
//   only ever mentioned as a hint; nothing here ever sends them.
import { getLocale, t, type Locale } from './i18n/index'
import type {
  CoordinatorAvailability,
  InterruptionKind,
  LiveSession,
  ResumeAgentOption,
  ResumeAgentQuota,
  ResumeHandoffInfo,
  ResumeModelOption,
  ResumeSwitchPrefs,
  ResumeSwitchRoute,
  ResumeSwitchSupport,
  SessionInterruption
} from './protocol'
import { isQuotaErrorText, isQuotaFailure } from './quotaErrors'

export const RESUME_SWITCH_STORE_KEY = 'resume-switch-v1'
export const RESUME_HANDOFF_MAX_ENTRIES = 80
export const RELAY_PROMPT_MAX_CHARS = 6000
export const RELAY_PROMPT_TARGET_CHARS = 4200
const RELAY_INITIAL_GOAL_MAX_CHARS = 420
const RELAY_LATEST_USER_MAX_CHARS = 600
const RELAY_LAST_ASSISTANT_MIN_CHARS = 1400
const RELAY_RECENT_OTHER_MAX_CHARS = 340
const RELAY_RECENT_MAX_MESSAGES = 6
const RELAY_TASK_MAX_CHARS = 1800
const RELAY_REPLY_MAX_CHARS = 1600

// ───────────────────────────── classification ─────────────────────────────

function bare(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

/** A real Bot main chat (not a child worktree owned by a Bot). */
export function isRealBotChat(s: Pick<LiveSession, 'isBotChat' | 'botName' | 'ownerBotName'>): boolean {
  return Boolean(s.isBotChat ?? (s.botName && !s.ownerBotName))
}

/** Bot that coordinates a supervised Worker: its parent / mail sender chat, else the Bot owning its workspace. */
export function resolveCoordinatorBot(
  s: Pick<LiveSession, 'parentSessionId' | 'promptMailFromSessionId' | 'ownerBotName'>,
  byBareId: ReadonlyMap<string, Pick<LiveSession, 'isBotChat' | 'botName' | 'ownerBotName'>>
): string | undefined {
  for (const candidate of [s.parentSessionId, s.promptMailFromSessionId]) {
    const key = bare(candidate)
    if (!key) continue
    const hit = byBareId.get(key)
    if (hit && isRealBotChat(hit) && hit.botName?.trim()) return hit.botName.trim()
  }
  const owner = (s.ownerBotName || '').trim()
  return owner || undefined
}

export function isSupervisedWorkerSession(
  s: Pick<LiveSession, 'isSupervisedWorker' | 'isDispatchedWorkerPrompt'>
): boolean {
  return Boolean(s.isSupervisedWorker || s.isDispatchedWorkerPrompt)
}

export interface ResumeSwitchClassification {
  support: ResumeSwitchSupport
  coordinator?: string
}

export function classifyResumeSwitch(
  s: LiveSession,
  byBareId: ReadonlyMap<string, LiveSession>
): ResumeSwitchClassification {
  if (isRealBotChat(s)) return { support: 'native' }
  if (isSupervisedWorkerSession(s)) {
    const coordinator = resolveCoordinatorBot(s, byBareId)
    return coordinator ? { support: 'worker', coordinator } : { support: 'worker' }
  }
  return { support: 'relay' }
}

export interface EvaluateCoordinatorAvailabilityInput {
  session: Pick<LiveSession, 'agent' | 'parentSessionId' | 'promptMailFromSessionId' | 'interruption'> & {
    updatedAt?: number
  }
  coordinatorName: string
  liveSessions: readonly LiveSession[]
  bots?: readonly { name: string; agent?: string }[]
  exhaustedAgents?: ReadonlySet<string>
  rateLimits?: Readonly<Record<string, ExhaustedRateLimitEntry>> | null
  now?: number
}

export const STALE_QUOTA_SESSION_MS = 6 * 60 * 60 * 1000
export const QUOTA_RECOVERY_MARGIN_MS = 2 * 60 * 1000
const CLOCK_SKEW_FALLBACK_MS = 24 * 60 * 60 * 1000

export type ExhaustedRateLimitEntry =
  | RawRateLimit
  | {
      exhausted?: boolean | null
      status?: 'ok' | 'unknown' | 'unavailable'
      updatedAt?: number | null
    }
  | null
  | undefined

function normalizeAgentId(agent: string | null | undefined): string {
  return (agent || '').trim().toLowerCase()
}

function isHardSessionInterruption(interruption: SessionInterruption | null | undefined): boolean {
  if (!interruption) return false
  if (isQuotaFailure(interruption)) return true
  return (
    interruption.kind === 'quota' ||
    interruption.kind === 'failed' ||
    interruption.kind === 'network' ||
    interruption.kind === 'cancelled'
  )
}

function resolveRateLimitSignals(
  rateLimits: Readonly<Record<string, ExhaustedRateLimitEntry>> | null | undefined,
  now: number
): { explicitExhausted: Set<string>; knownHealthyAt: Map<string, number | null> } {
  const explicitExhausted = new Set<string>()
  const knownHealthyAt = new Map<string, number | null>()
  if (!rateLimits || typeof rateLimits !== 'object') {
    return { explicitExhausted, knownHealthyAt }
  }

  const expandKeys = (normKey: string): string[] => {
    const out = [normKey]
    for (const [agentId, limitKey] of Object.entries(AGENT_RATE_LIMIT_KEY)) {
      if (normalizeAgentId(limitKey) === normKey) out.push(normalizeAgentId(agentId))
    }
    return out
  }

  for (const [rawKey, entry] of Object.entries(rateLimits)) {
    if (!entry || typeof entry !== 'object') continue
    const normKey = normalizeAgentId(rawKey)
    if (!normKey) continue
    const rawUpdatedAt =
      typeof (entry as { updatedAt?: unknown }).updatedAt === 'number' &&
      Number.isFinite((entry as { updatedAt: number }).updatedAt)
        ? (entry as { updatedAt: number }).updatedAt
        : null

    let state: 'exhausted' | 'healthy' | 'unknown' = 'unknown'
    if (typeof (entry as { exhausted?: unknown }).exhausted === 'boolean') {
      if ((entry as { exhausted: boolean }).exhausted) {
        state = 'exhausted'
      } else if ((entry as { status?: unknown }).status === 'ok') {
        state = 'healthy'
      }
    } else if ((entry as RawRateLimit).status === 'ok') {
      state = quotaFromRateLimit(entry as RawRateLimit, now).exhausted ? 'exhausted' : 'healthy'
    }

    if (state === 'exhausted') {
      for (const k of expandKeys(normKey)) explicitExhausted.add(k)
    } else if (state === 'healthy') {
      for (const k of expandKeys(normKey)) {
        const prev = knownHealthyAt.get(k)
        if (prev === undefined || (rawUpdatedAt !== null && (prev === null || rawUpdatedAt > prev))) {
          knownHealthyAt.set(k, rawUpdatedAt)
        }
      }
    }
  }
  return { explicitExhausted, knownHealthyAt }
}

/**
 * Merges agents exhausted in `rateLimits` with agents currently carrying a fresh, unrecovered quota failure
 * in `liveSessions`. Stale quota cards (>6h), quota failures superseded by a newer healthy session on the
 * same Agent, Agents with an actively working session, and Agents confirmed healthy by `status: 'ok'`
 * rateLimits never poison healthy sessions.
 */
export function collectExhaustedAgents(
  liveSessions: readonly LiveSession[],
  rateLimits?: Readonly<Record<string, ExhaustedRateLimitEntry>> | null,
  now = Date.now()
): Set<string> {
  const { explicitExhausted, knownHealthyAt } = resolveRateLimitSignals(rateLimits, now)
  const exhausted = new Set<string>(explicitExhausted)

  const workingAgents = new Set<string>()
  const latestQuotaFailAt = new Map<string, number>()
  const latestHealthyAt = new Map<string, number>()
  let maxSessionAt = 0

  for (const s of liveSessions) {
    const ts = typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) && s.updatedAt > 0 ? s.updatedAt : 0
    if (ts > maxSessionAt) maxSessionAt = ts
    const agent = normalizeAgentId(s.agent)
    if (!agent) continue
    if (s.rawState === 'working') {
      workingAgents.add(agent)
      if (ts > (latestHealthyAt.get(agent) ?? 0)) latestHealthyAt.set(agent, ts)
      continue
    }
    if (isQuotaFailure(s.interruption)) {
      const failTs = ts > 0 ? ts : now
      if (failTs > (latestQuotaFailAt.get(agent) ?? 0)) latestQuotaFailAt.set(agent, failTs)
      continue
    }
    if (!isHardSessionInterruption(s.interruption) && s.isBackfilledBotChat !== true && ts > 0) {
      if (ts > (latestHealthyAt.get(agent) ?? 0)) latestHealthyAt.set(agent, ts)
    }
  }

  // When all sessions use an older synthetic fixture clock (>24h behind wall clock), evaluate staleness relative to that clock.
  const refNow =
    maxSessionAt > 0 && now - maxSessionAt > CLOCK_SKEW_FALLBACK_MS ? maxSessionAt : Math.max(now, maxSessionAt)

  for (const [agent, failTs] of latestQuotaFailAt.entries()) {
    if (exhausted.has(agent)) continue
    if (workingAgents.has(agent)) continue
    if ((latestHealthyAt.get(agent) ?? 0) - failTs >= QUOTA_RECOVERY_MARGIN_MS) continue
    if (refNow - failTs > STALE_QUOTA_SESSION_MS) continue
    if (knownHealthyAt.has(agent)) {
      const healthyTs = knownHealthyAt.get(agent) ?? null
      if (healthyTs === null || healthyTs >= failTs) continue
    }
    exhausted.add(agent)
  }

  return exhausted
}

/**
 * Checks whether a supervised Worker's coordinator Bot can safely receive a `handoff` right now.
 * If the coordinator is hard-interrupted or shares an exhausted Agent (including the Worker's own quota-failed Agent)
 * while not actively working, the caller degrades directly to `relay` instead of waking a dead coordinator.
 */
export function evaluateCoordinatorAvailability(
  input: EvaluateCoordinatorAvailabilityInput
): CoordinatorAvailability {
  const { session, coordinatorName, liveSessions, bots = [], rateLimits, now = Date.now() } = input
  const coordLower = coordinatorName.trim().toLowerCase()

  const byBare = new Map<string, LiveSession>()
  for (const s of liveSessions) {
    const key = bare(s.id)
    if (key && !byBare.has(key)) byBare.set(key, s)
  }

  let coordinatorSession: LiveSession | undefined
  for (const ref of [session.parentSessionId, session.promptMailFromSessionId]) {
    const key = bare(ref)
    if (!key) continue
    const hit = byBare.get(key)
    if (hit) {
      coordinatorSession = hit
      break
    }
  }
  if (!coordinatorSession && coordLower) {
    const homeMatches = liveSessions
      .filter(
        (s) =>
          isRealBotChat(s) &&
          s.isHomeChat === true &&
          (s.botName || '').trim().toLowerCase() === coordLower
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    coordinatorSession = homeMatches[0]
  }

  const botRow = coordLower
    ? bots.find((b) => (b.name || '').trim().toLowerCase() === coordLower)
    : undefined
  const coordAgent = (coordinatorSession?.agent || botRow?.agent || '').trim() || undefined

  if (
    coordinatorSession &&
    coordinatorSession.rawState !== 'working' &&
    isHardSessionInterruption(coordinatorSession.interruption)
  ) {
    return {
      available: false,
      reasonCode: 'coordinator_interrupted',
      coordinatorName,
      ...(coordAgent ? { coordinatorAgent: coordAgent } : {})
    }
  }

  const exhausted = collectExhaustedAgents(liveSessions, rateLimits, now)
  if (input.exhaustedAgents) {
    for (const a of input.exhaustedAgents) {
      const norm = normalizeAgentId(a)
      if (norm) exhausted.add(norm)
    }
  }
  if (isQuotaFailure(session.interruption)) {
    const ownAgent = normalizeAgentId(session.agent)
    if (ownAgent) {
      let maxSessionAt = 0
      for (const s of liveSessions) {
        if (typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) && s.updatedAt > maxSessionAt) {
          maxSessionAt = s.updatedAt
        }
      }
      const workerFailTs =
        typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt) && session.updatedAt > 0
          ? session.updatedAt
          : maxSessionAt > 0
            ? maxSessionAt
            : now
      if (workerFailTs > maxSessionAt) maxSessionAt = workerFailTs
      const refNow =
        maxSessionAt > 0 && now - maxSessionAt > CLOCK_SKEW_FALLBACK_MS ? maxSessionAt : Math.max(now, maxSessionAt)
      const coordNewerHealthy = Boolean(
        coordinatorSession &&
          normalizeAgentId(coordinatorSession.agent) === ownAgent &&
          !isHardSessionInterruption(coordinatorSession.interruption) &&
          (coordinatorSession.updatedAt || 0) - workerFailTs >= QUOTA_RECOVERY_MARGIN_MS
      )
      const { knownHealthyAt } = resolveRateLimitSignals(rateLimits, now)
      const healthyTs = knownHealthyAt.get(ownAgent)
      const rateLimitConfirmedHealthy = knownHealthyAt.has(ownAgent) && (healthyTs === null || (healthyTs ?? 0) >= workerFailTs)
      if (!coordNewerHealthy && !rateLimitConfirmedHealthy && refNow - workerFailTs <= STALE_QUOTA_SESSION_MS) {
        exhausted.add(ownAgent)
      }
    }
  }

  const coordAgentNorm = normalizeAgentId(coordAgent)
  if (coordAgentNorm && exhausted.has(coordAgentNorm) && coordinatorSession?.rawState !== 'working') {
    return {
      available: false,
      reasonCode: 'coordinator_same_exhausted_agent',
      coordinatorName,
      coordinatorAgent: coordAgent
    }
  }

  return {
    available: true,
    coordinatorName,
    ...(coordinatorSession ? { coordinatorSessionId: coordinatorSession.id } : {})
  }
}

// ───────────────────────────── quota ─────────────────────────────

interface RawRateWindow {
  usedPercent?: number | null
  resetsAt?: number | null
}

export interface RawRateBucket {
  id?: string
  group?: string
  name?: string
  usedPercent?: number | null
  resetsAt?: number | null
}

export interface RawRateLimit {
  status?: string
  updatedAt?: number | null
  /** Antigravity: separate quota buckets per model family ("Gemini Models", "Claude and GPT models"). */
  buckets?: RawRateBucket[] | null
  session?: RawRateWindow | null
  weekly?: RawRateWindow | null
  monthly?: RawRateWindow | null
}

/** Orca agent id → key inside `account list` rateLimits (omitted agents expose no quota). */
export const AGENT_RATE_LIMIT_KEY: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  dsh: 'deepseek',
  cursor: 'cursor',
  copilot: 'copilot',
  grok: 'grok',
  kimi: 'kimi',
  muse: 'muse',
  zcode: 'zcode'
}

export const UNKNOWN_QUOTA: ResumeAgentQuota = {
  status: 'unknown',
  usedPercent: null,
  sessionPercent: null,
  weeklyPercent: null,
  resetsAt: null,
  exhausted: false
}

function windowPercent(w: RawRateWindow | null | undefined): number | null {
  const v = w?.usedPercent
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null
}

/**
 * `unavailable` / missing data is `unknown`, never exhausted. A window whose reset time already passed no longer counts.
 * For multi-bucket providers (e.g. Antigravity's separate Gemini vs Claude/GPT buckets), the provider is exhausted
 * only when EVERY known bucket group is exhausted; single-bucket exhaustion stays scoped to `exhaustedModelsFromBuckets`.
 */
export function quotaFromRateLimit(raw: RawRateLimit | null | undefined, now = Date.now()): ResumeAgentQuota {
  if (!raw || raw.status !== 'ok') return UNKNOWN_QUOTA
  const windows = [raw.session, raw.weekly, raw.monthly]
  const percents = windows.map(windowPercent)
  const known = percents.filter((p): p is number => p !== null)

  const bucketGroups = new Map<string, { exhausted: boolean; resetsAt: number | null; maxPct: number }>()
  if (Array.isArray(raw.buckets) && raw.buckets.length > 0) {
    for (const b of raw.buckets) {
      const pct = windowPercent(b)
      if (pct === null) continue
      const key = (b.group || b.name || b.id || 'default').trim().toLowerCase()
      const existing = bucketGroups.get(key) ?? { exhausted: false, resetsAt: null, maxPct: 0 }
      if (pct > existing.maxPct) existing.maxPct = pct
      const reset = typeof b.resetsAt === 'number' && Number.isFinite(b.resetsAt) ? b.resetsAt : null
      if (pct >= 100 && (reset === null || reset > now)) {
        existing.exhausted = true
        if (reset !== null && (existing.resetsAt === null || reset < existing.resetsAt)) {
          existing.resetsAt = reset
        }
      }
      bucketGroups.set(key, existing)
    }
  }

  if (known.length === 0 && bucketGroups.size === 0) return UNKNOWN_QUOTA

  let exhausted = false
  let resetsAt: number | null = null
  if (bucketGroups.size > 0) {
    const groups = [...bucketGroups.values()]
    exhausted = groups.every((g) => g.exhausted)
    if (exhausted) {
      for (const g of groups) {
        if (g.resetsAt !== null && (resetsAt === null || g.resetsAt < resetsAt)) {
          resetsAt = g.resetsAt
        }
      }
    }
  } else {
    windows.forEach((w, i) => {
      const pct = percents[i]
      if (pct === null || pct < 100) return
      const reset = typeof w?.resetsAt === 'number' && Number.isFinite(w.resetsAt) ? w.resetsAt : null
      if (reset !== null && reset <= now) return
      exhausted = true
      if (reset !== null && (resetsAt === null || reset < resetsAt)) resetsAt = reset
    })
  }

  const maxKnown =
    known.length > 0
      ? Math.max(...known)
      : Math.max(...[...bucketGroups.values()].map((g) => g.maxPct))

  return {
    status: 'ok',
    usedPercent: maxKnown,
    sessionPercent: percents[0],
    weeklyPercent: percents[1],
    resetsAt: exhausted ? resetsAt : null,
    exhausted
  }
}

/**
 * Models whose family bucket is used up. Only Antigravity splits quota per model family today: `gemini-*` draw on
 * the Gemini bucket, everything else (claude-*, gpt-*) on the Claude/GPT bucket. Undefined when buckets are unknown.
 */
export function exhaustedModelsFromBuckets(
  agentId: string,
  raw: RawRateLimit | null | undefined,
  modelIds: readonly string[],
  now = Date.now()
): string[] | undefined {
  if (agentId !== 'antigravity' || !raw || raw.status !== 'ok' || !Array.isArray(raw.buckets) || raw.buckets.length === 0) {
    return undefined
  }
  const full = (b: RawRateBucket): boolean => {
    if (typeof b.usedPercent !== 'number' || b.usedPercent < 100) return false
    return typeof b.resetsAt !== 'number' || b.resetsAt > now
  }
  const isGeminiBucket = (b: RawRateBucket): boolean => /gemini/i.test(`${b.group || ''} ${b.name || ''}`)
  const geminiFull = raw.buckets.filter(isGeminiBucket).some(full)
  const otherFull = raw.buckets.filter((b) => !isGeminiBucket(b)).some(full)
  return modelIds.filter((id) => (/^gemini/i.test(id) ? geminiFull : otherFull))
}

export function quotaForAgent(
  agentId: string,
  rateLimits: Readonly<Record<string, RawRateLimit | null | undefined>> | null | undefined,
  now = Date.now()
): ResumeAgentQuota {
  const key = AGENT_RATE_LIMIT_KEY[agentId]
  if (!key || !rateLimits) return UNKNOWN_QUOTA
  return quotaFromRateLimit(rateLimits[key], now)
}

// ───────────────────────────── model catalog ─────────────────────────────

interface RawEffort {
  value?: unknown
  label?: unknown
}

export interface RawCatalogModel {
  id?: unknown
  label?: unknown
  isDefault?: unknown
  efforts?: unknown
  chatEfforts?: unknown
  defaultEffort?: unknown
  supportsFastMode?: unknown
  serviceTiers?: unknown
}

function parseEfforts(raw: unknown): { value: string; label: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { value: string; label: string }[] = []
  const seen = new Set<string>()
  for (const entry of raw as RawEffort[]) {
    const value = typeof entry?.value === 'string' ? entry.value.trim() : ''
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : value
    out.push({ value, label })
  }
  return out
}

/** Maps `orca agent models --json` rows; efforts are the CLI-valid ones only (never `ultracode`). */
export function parseModelCatalog(rawModels: unknown): ResumeModelOption[] {
  if (!Array.isArray(rawModels)) return []
  const out: ResumeModelOption[] = []
  const seen = new Set<string>()
  for (const entry of rawModels as RawCatalogModel[]) {
    const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const efforts = parseEfforts(entry.efforts).filter((e) => e.value !== 'ultracode')
    const defaultEffort =
      typeof entry.defaultEffort === 'string' && efforts.some((e) => e.value === entry.defaultEffort)
        ? (entry.defaultEffort as string)
        : undefined
    const supportsUltracode = parseEfforts(entry.chatEfforts).some((e) => e.value === 'ultracode')
    const supportsFastMode =
      entry.supportsFastMode === true || (Array.isArray(entry.serviceTiers) && entry.serviceTiers.length > 0)
    out.push({
      id,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id,
      isDefault: entry.isDefault === true,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(supportsFastMode ? { supportsFastMode: true } : {}),
      ...(supportsUltracode ? { supportsUltracode: true } : {})
    })
  }
  return out
}

// ───────────────────────────── default pick ─────────────────────────────

const PREFERRED_AGENT_ORDER = ['claude', 'codex', 'antigravity']

function agentUsable(a: ResumeAgentOption): boolean {
  return !a.modelsError && a.models.length > 0
}

function agentRank(a: ResumeAgentOption): [number, number, number] {
  const known = a.quota.status === 'ok' && a.quota.usedPercent !== null
  const order = PREFERRED_AGENT_ORDER.indexOf(a.id)
  return [known ? 0 : 1, known ? (a.quota.usedPercent as number) : 0, order === -1 ? 99 : order]
}

/**
 * Agent preselected when the switcher opens.
 * Quota interruption (or an agent already out of quota): another usable agent that still has quota — the remembered
 * one when it qualifies, else lowest usage (claude wins ties). Otherwise: stay on the card's own agent.
 */
export function pickRecommendedAgent(input: {
  currentAgent: string
  interruptionKind?: InterruptionKind
  agents: readonly ResumeAgentOption[]
  prefs: ResumeSwitchPrefs
}): string | null {
  const { currentAgent, interruptionKind, agents, prefs } = input
  const usable = agents.filter(agentUsable)
  if (usable.length === 0) return null
  const current = usable.find((a) => a.id === currentAgent)
  const needsOtherAgent =
    interruptionKind === 'quota' ||
    agents.some((a) => a.id === currentAgent && a.quota.exhausted) ||
    (!current && usable.length > 0)
  if (!needsOtherAgent) return current ? current.id : usable[0].id

  const candidates = usable.filter((a) => a.id !== currentAgent && !a.quota.exhausted)
  if (candidates.length === 0) return current && !current.quota.exhausted ? current.id : null
  return rankSwitchCandidates(candidates, prefs)[0].id
}

/** Remembered agent first, then known-lowest usage, then claude → codex → antigravity order. Input must be non-empty to be useful. */
export function rankSwitchCandidates(
  candidates: readonly ResumeAgentOption[],
  prefs: ResumeSwitchPrefs
): ResumeAgentOption[] {
  const sorted = [...candidates].sort((a, b) => {
    const ra = agentRank(a)
    const rb = agentRank(b)
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2]
  })
  const remembered = prefs.agent ? sorted.find((a) => a.id === prefs.agent) : undefined
  return remembered ? [remembered, ...sorted.filter((a) => a !== remembered)] : sorted
}

/** Agents a quota-driven switch may land on: usable catalog, quota not exhausted, not the failing agent itself. */
export function quotaSwitchCandidates(
  currentAgent: string,
  agents: readonly ResumeAgentOption[]
): ResumeAgentOption[] {
  return agents.filter((a) => agentUsable(a) && a.id !== currentAgent && !a.quota.exhausted)
}

/** Model the switcher preselects for an agent: remembered → catalog default → first. */
export function pickDefaultModel(agent: ResumeAgentOption, prefs: ResumeSwitchPrefs): ResumeModelOption | null {
  if (agent.models.length === 0) return null
  const remembered = prefs.byAgent[agent.id]?.model
  return agent.models.find((m) => m.id === remembered) ?? agent.models.find((m) => m.isDefault) ?? agent.models[0]
}

/** Effort the switcher preselects for a model: remembered → model default → `high` → middle. */
export function pickDefaultEffort(model: ResumeModelOption, preferred: string | undefined): string | null {
  if (model.efforts.length === 0) return null
  if (preferred && model.efforts.some((e) => e.value === preferred)) return preferred
  if (model.defaultEffort && model.efforts.some((e) => e.value === model.defaultEffort)) return model.defaultEffort
  if (model.efforts.some((e) => e.value === 'high')) return 'high'
  return model.efforts[Math.floor(model.efforts.length / 2)].value
}

// ───────────────────────────── validation + launch args ─────────────────────────────

export interface SwitchChoice {
  agent: string
  model?: string
  effort?: string
}

export type ValidatedChoice =
  | { ok: true; agent: string; model?: string; effort?: string; modelLabel?: string; agentName: string }
  | { ok: false; message: string }

/** `--effort` requires `--model` and must be one of that model's efforts; `ultracode` is never forwarded. */
export function validateSwitchChoice(
  choice: SwitchChoice,
  agents: readonly ResumeAgentOption[],
  locale: Locale = getLocale(),
  opts: { allowExhausted?: boolean } = {}
): ValidatedChoice {
  const agent = agents.find((a) => a.id === choice.agent)
  if (!agent) return { ok: false, message: t('worker.resume.agentMissing', { agent: choice.agent }, locale) }
  if (agent.quota.exhausted && !opts.allowExhausted) {
    return { ok: false, message: t('worker.resume.agentExhausted', { name: agent.name }, locale) }
  }
  const modelId = (choice.model || '').trim()
  if (!modelId) return { ok: true, agent: agent.id, agentName: agent.name }
  const model = agent.models.find((m) => m.id === modelId)
  if (!model) return { ok: false, message: t('worker.resume.modelMissing', { name: agent.name, model: modelId }, locale) }
  const effort = (choice.effort || '').trim()
  if (effort) {
    if (effort === 'ultracode' || !model.efforts.some((e) => e.value === effort)) {
      return { ok: false, message: t('worker.resume.effortUnsupported', { model: model.label, effort }, locale) }
    }
  }
  return {
    ok: true,
    agent: agent.id,
    agentName: agent.name,
    model: model.id,
    modelLabel: model.label,
    ...(effort ? { effort } : {})
  }
}

/** Orca worktree selector for a LiveSession.worktreeId (`folder:<id>` stays, `<repo>::<path>` becomes `id:`). */
export function worktreeSelector(worktreeId: string): string {
  const id = worktreeId.trim()
  return /^(?:folder:|id:|identity:|name:|path:)/.test(id) ? id : `id:${id}`
}

export function buildAgentLaunchArgs(input: {
  agent: string
  model?: string
  effort?: string
  worktreeId: string
  prompt: string
}): string[] {
  return [
    'agent',
    'launch',
    '--agent',
    input.agent,
    ...(input.model ? ['--model', input.model, ...(input.effort ? ['--effort', input.effort] : [])] : []),
    '--worktree',
    worktreeSelector(input.worktreeId),
    '--surface',
    'chat',
    `--prompt=${input.prompt}`,
    '--json'
  ]
}

export function choiceSummary(agentName: string, modelLabel?: string, effort?: string): string {
  return [agentName, modelLabel, effort].filter((p): p is string => Boolean(p && p.trim())).join(' · ')
}

// ───────────────────────────── prompts ─────────────────────────────

export function truncateKeepHead(text: string, max: number): string {
  const clean = text.trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

export function truncateKeepTail(text: string, max: number): string {
  const clean = text.trim()
  if (clean.length <= max) return clean
  return `…${clean.slice(clean.length - Math.max(0, max - 1)).trimStart()}`
}

/** Removes the Orca dispatch preamble (keeps text after `=== TASK ===`) and mail envelope lines. */
export function extractTaskText(raw: string | null | undefined): string {
  let text = (raw || '').trim()
  if (!text) return ''
  const marker = text.search(/^=== TASK ===\s*$/m)
  if (marker >= 0) {
    text = text.slice(marker).replace(/^=== TASK ===\s*/, '')
  }
  text = text.replace(/^[-─—–━\s]*From:.*$/gim, '').trim()
  if (/^You are working inside Orca/i.test(text)) return ''
  return text
}

export interface RelayTranscriptMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface CleanedSlashPrompt {
  raw: string
  strippedCommands: string[]
  effectiveText: string
}

const HOST_SWITCH_SLASH_CMD_RE = /^(\/(?:gemini-web(?:-[a-z0-9-]+)?|gemini-mcp))(?=\s|$)/i

/** Strips leading host-only model-switch slash commands (e.g. `/gemini-web-neon`) while keeping task skills like `/daily-sync`. */
export function stripHostSlashCommands(raw: string | null | undefined): CleanedSlashPrompt {
  const clean = (raw || '').trim()
  if (!clean) return { raw: '', strippedCommands: [], effectiveText: '' }
  const strippedCommands: string[] = []
  let rest = clean
  while (rest) {
    const m = rest.match(HOST_SWITCH_SLASH_CMD_RE)
    if (!m) break
    strippedCommands.push(m[1])
    rest = rest.slice(m[0].length).trimStart()
  }
  return { raw: clean, strippedCommands, effectiveText: rest.trim() }
}

const SHORT_OPTION_REPLY_RE =
  /^(?:(?:选项|方案|option|plan|choice)\s*)?[a-f1-9](?:\s*[+＋&/、,，和与]\s*[a-f1-9])*$/i
const SHORT_ACTION_OPTION_RE =
  /^(?:先|选|走|用|执行|做)?\s*(?:第?\s*)?[a-f1-9](?:\s*[+＋&/、,，和与]\s*[a-f1-9])*(?:\s*(?:项|个|号|步|方案))?$/i
const SHORT_ACK_REPLY_RE =
  /^(?:好|好的|可以|行|没问题|同意|确认|继续|接着做|开始|开始吧|按你说的办|照办|按方案做|直接做|全部|都做|全做|ok|okay|yes|yep|sure|go|go ahead|continue|proceed|do it|sounds good|lgtm)$/i

/** True when a user message is a short context-dependent reference (e.g. `A`, `1+2`, `继续`, `可以`) prone to guessing drift. */
export function isShortAmbiguousUserReply(text: string | null | undefined): boolean {
  const clean = (text || '').trim().replace(/[。！!？?.,，\s]+$/g, '').trim()
  if (!clean) return false
  if (SHORT_OPTION_REPLY_RE.test(clean) || SHORT_ACTION_OPTION_RE.test(clean) || SHORT_ACK_REPLY_RE.test(clean)) {
    return true
  }
  const compact = clean.replace(/\s+/g, '')
  return compact.length <= 6 && !compact.includes('/') && !/\.[a-z0-9]{1,5}$/i.test(compact)
}

export function formatRelaySessionRef(sessionId: string | null | undefined): string {
  const id = bare(sessionId)
  return id ? `orca_session_id:${id}` : ''
}

const ASSISTANT_OPTIONS_SIGNAL_RE =
  /(?:^|\n)\s*(?:[1-9][.、）)]|[A-Da-d][.、）)]|[-*]\s+\*\*|\*\*结论\*\*|接下来|选项|方案|你想|请选择)/m

/** Truncates a long assistant turn while protecting its trailing options/question block from being cut in half. */
export function truncateAssistantTurnForRelay(text: string, max: number): string {
  const clean = text.trim()
  if (clean.length <= max) return clean
  if (max < 80) return truncateKeepTail(clean, max)
  if (ASSISTANT_OPTIONS_SIGNAL_RE.test(clean)) {
    const marker = '\n…（已略去中间过程）…\n'
    const usable = Math.max(40, max - marker.length)
    const headBudget = Math.floor(usable * 0.28)
    const tailBudget = usable - headBudget
    if (headBudget >= 30 && tailBudget >= 80) {
      return `${clean.slice(0, headBudget).trimEnd()}${marker}${clean.slice(clean.length - tailBudget).trimStart()}`
    }
  }
  return truncateKeepTail(clean, max)
}

function isPureQuotaNoiseAssistant(text: string): boolean {
  const clean = text.trim()
  if (!clean || clean.length >= 240) return false
  if (ASSISTANT_OPTIONS_SIGNAL_RE.test(clean)) return false
  return isQuotaErrorText(clean)
}

function formatCleanedUserPrompt(cleaned: CleanedSlashPrompt, inline = false): string {
  if (cleaned.strippedCommands.length === 0) return cleaned.effectiveText
  const cmds = cleaned.strippedCommands.join(' ')
  if (!cleaned.effectiveText) {
    return `（原用户仅发送了原宿主切模型命令「${cleaned.raw}」，无新增业务指令，请依据上下文核实后再继续）`
  }
  if (inline) {
    return `${cleaned.effectiveText}（原输入：${cleaned.raw}，其中 ${cmds} 仅为原宿主切模型命令，请忽略）`
  }
  return `${cleaned.effectiveText}\n（注：原用户输入为「${cleaned.raw}」，其中 ${cmds} 仅为原宿主切模型命令，在新会话中无业务含义，请忽略该斜杠前缀。）`
}

interface ExtractedRelayContext {
  initialGoal: string
  recentMessages: RelayTranscriptMessage[]
  latestUser: CleanedSlashPrompt
  latestAssistant: string
  isShortAmbiguous: boolean
  hasMultiTurnTranscript: boolean
}

function extractRelayContext(input: {
  transcript?: readonly RelayTranscriptMessage[]
  latestPrompt?: string | null
  lastReply?: string | null
  skipSystemNotices?: boolean
}): ExtractedRelayContext {
  const skipNotice = input.skipSystemNotices === true
  const rawList = Array.isArray(input.transcript) ? input.transcript : []

  const cleanedTranscript: RelayTranscriptMessage[] = []
  for (const msg of rawList) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    if (msg.role === 'user') {
      const rawText = (msg.text || '').trim()
      if (!rawText || (skipNotice && SYSTEM_NOTICE_PROMPT_RE.test(rawText))) continue
      const extracted = extractTaskText(rawText)
      if (!extracted) continue
      cleanedTranscript.push({ role: 'user', text: extracted })
    } else {
      const text = (msg.text || '').trim()
      if (!text) continue
      cleanedTranscript.push({ role: 'assistant', text })
    }
  }

  const hasSubstantiveAssistant = cleanedTranscript.some(
    (m) => m.role === 'assistant' && !isPureQuotaNoiseAssistant(m.text)
  )
  const filtered = hasSubstantiveAssistant
    ? cleanedTranscript.filter((m) => !(m.role === 'assistant' && isPureQuotaNoiseAssistant(m.text)))
    : cleanedTranscript

  const latestRaw = (input.latestPrompt || '').trim()
  const latestExtracted =
    latestRaw && !(skipNotice && SYSTEM_NOTICE_PROMPT_RE.test(latestRaw)) ? extractTaskText(latestRaw) : ''
  if (latestExtracted) {
    const lastUserInList = [...filtered].reverse().find((m) => m.role === 'user')
    if (!lastUserInList || lastUserInList.text !== latestExtracted) {
      filtered.push({ role: 'user', text: latestExtracted })
    }
  }

  const lastReplyClean = (input.lastReply || '').trim()
  const hasAnyAssistant = filtered.some((m) => m.role === 'assistant')
  if (!hasAnyAssistant && lastReplyClean) {
    const lastIdx = filtered.length - 1
    if (lastIdx >= 0 && filtered[lastIdx].role === 'user') {
      filtered.splice(lastIdx, 0, { role: 'assistant', text: lastReplyClean })
    } else {
      filtered.push({ role: 'assistant', text: lastReplyClean })
    }
  }

  const userMessages = filtered.filter((m) => m.role === 'user')
  const assistantMessages = filtered.filter((m) => m.role === 'assistant')

  const firstMeaningfulUser = userMessages.find((m) => {
    const c = stripHostSlashCommands(m.text)
    return Boolean(c.effectiveText) && !isShortAmbiguousUserReply(c.effectiveText)
  })
  const initialGoal = firstMeaningfulUser ? stripHostSlashCommands(firstMeaningfulUser.text).effectiveText : ''

  const latestUserText = userMessages[userMessages.length - 1]?.text || latestExtracted || ''
  const latestUser = stripHostSlashCommands(latestUserText)
  const latestAssistant = assistantMessages[assistantMessages.length - 1]?.text || lastReplyClean || ''

  const recentMessages = filtered.slice(-RELAY_RECENT_MAX_MESSAGES)
  const hasMultiTurnTranscript =
    rawList.length > 0 && (recentMessages.length >= 2 || (userMessages.length >= 1 && assistantMessages.length >= 1))

  return {
    initialGoal,
    recentMessages,
    latestUser,
    latestAssistant,
    isShortAmbiguous: isShortAmbiguousUserReply(latestUser.effectiveText),
    hasMultiTurnTranscript
  }
}

function formatRecentTranscriptBlock(messages: readonly RelayTranscriptMessage[], budgetChars: number): string {
  if (messages.length === 0 || budgetChars <= 120) return ''
  let lastAssistantIdx = -1
  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (lastAssistantIdx < 0 && messages[i].role === 'assistant') lastAssistantIdx = i
    if (lastUserIdx < 0 && messages[i].role === 'user') lastUserIdx = i
  }

  const renderEntry = (idx: number, cap: number): string => {
    const msg = messages[idx]
    if (msg.role === 'user') {
      const cleaned = stripHostSlashCommands(msg.text)
      const body = formatCleanedUserPrompt(cleaned, true)
      return `[用户] ${truncateKeepHead(body, cap)}`
    }
    const body =
      idx === lastAssistantIdx ? truncateAssistantTurnForRelay(msg.text, cap) : truncateKeepHead(msg.text, cap)
    return `[助手] ${body}`
  }

  const lastUserCap = Math.min(RELAY_LATEST_USER_MAX_CHARS, Math.max(240, Math.floor(budgetChars * 0.25)))
  const lastAssistantCap = Math.min(
    Math.max(RELAY_LAST_ASSISTANT_MIN_CHARS, Math.floor(budgetChars * 0.62)),
    Math.max(400, budgetChars - (lastUserIdx >= 0 ? lastUserCap + 40 : 0))
  )

  const mustKeep = new Set<number>()
  if (lastAssistantIdx >= 0) mustKeep.add(lastAssistantIdx)
  if (lastUserIdx >= 0) mustKeep.add(lastUserIdx)

  const linesByIndex = new Map<number, string>()
  let used = 0
  if (lastUserIdx >= 0) {
    const line = renderEntry(lastUserIdx, lastUserCap)
    linesByIndex.set(lastUserIdx, line)
    used += line.length + 2
  }
  if (lastAssistantIdx >= 0) {
    const avail = Math.max(360, Math.min(lastAssistantCap, budgetChars - used))
    const line = renderEntry(lastAssistantIdx, avail)
    linesByIndex.set(lastAssistantIdx, line)
    used += line.length + 2
  }

  // Fill earlier turns from newest to oldest within the remaining budget so the latest assistant options are never squeezed.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (mustKeep.has(i)) continue
    const remaining = budgetChars - used
    if (remaining < 110) break
    const cap = Math.min(RELAY_RECENT_OTHER_MAX_CHARS, remaining - 20)
    const line = renderEntry(i, cap)
    if (used + line.length + 2 > budgetChars) continue
    linesByIndex.set(i, line)
    used += line.length + 2
  }

  const ordered: string[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const line = linesByIndex.get(i)
    if (line) ordered.push(line)
  }
  return ordered.join('\n\n')
}

function buildRelayGuardSection(opts: {
  sessionRef: string
  isShortAmbiguous: boolean
  isBot: boolean
}): string {
  const lines: string[] = ['【接力执行与防漂移规则】']
  let step = 1
  if (opts.sessionRef) {
    lines.push(
      `${step}. 如上方摘录仍缺少关键细节，请先执行 \`orca agent read --id ${opts.sessionRef}\` 读取原会话完整上下文。`
    )
    step += 1
  }
  lines.push(
    `${step}. 严禁猜测或擅自扩大范围：当用户最新指令是简短指代（如 A、1、继续、可以等）且从上方上下文或原会话全文仍无法 100% 确定具体指代对象时，绝不能自行脑补（例如绝不能把未定义的 A 猜成 All 全部执行），必须先回溯原会话或向主人简短确认后再动手。`
  )
  step += 1
  if (opts.isShortAmbiguous) {
    lines.push(
      `${step}. 注意：当前最新用户回复属于依赖前文的简短指代，动手前请先核对上方最近对话上下文${
        opts.sessionRef ? `（或用 \`orca agent read --id ${opts.sessionRef}\` 核验原文）` : ''
      }；若回复字母/编号与前文选项存在歧义，严禁猜测，先用 1–2 句向主人确认再执行。`
    )
    step += 1
  }
  lines.push(
    opts.isBot
      ? `${step}. 确认无歧义后，先快速核对当前工作区上下文与已有产出，再从中断处继续完成；已完成的部分不要重复执行。完成后用简短中文汇报结果。`
      : `${step}. 确认无歧义后，先快速核对工作区现状（git status、相关文件改动），再从中断处继续；已完成的部分不要重做。完成后用简短中文汇报结果。`
  )
  return lines.join('\n')
}

function formatInterruptionClause(label?: string, detail?: string): string {
  const cleanLabel = (label || '').trim()
  const cleanDetail = (detail || '').trim().replace(/\s+/g, ' ')
  if (!cleanLabel && !cleanDetail) return ''
  const shortDetail = cleanDetail ? truncateKeepHead(cleanDetail, 140) : ''
  if (cleanLabel && shortDetail && !shortDetail.includes(cleanLabel)) {
    return `因「${cleanLabel}」（${shortDetail}）`
  }
  return `因「${cleanLabel || shortDetail}」`
}

function joinRelaySectionsWithFixedBookends(
  header: string,
  middleParts: readonly string[],
  guard: string,
  maxChars: number
): string {
  const bookends = `${header}\n\n${guard}`
  const middle = middleParts.filter(Boolean).join('\n\n')
  if (!middle) return truncateKeepHead(bookends, maxChars)
  const full = `${header}\n\n${middle}\n\n${guard}`
  if (full.length <= maxChars) return full
  const midBudget = maxChars - header.length - guard.length - 4
  if (midBudget <= 40) return truncateKeepHead(bookends, maxChars)
  return `${header}\n\n${truncateKeepHead(middle, midBudget)}\n\n${guard}`
}

export interface BuildRelayPromptInput {
  workspace: string
  fromAgentLabel: string
  interruptionLabel?: string
  interruptionDetail?: string
  sessionId?: string
  sessionTitle?: string
  task: string
  lastReply: string
  transcript?: readonly RelayTranscriptMessage[]
  toLabel: string
  /** Optional extra directive block (e.g. `buildBatchTreeTakeoverAddendum` for root_takeover handoffs). */
  extraAddendum?: string
}

export function buildRelayPrompt(input: BuildRelayPromptInput): string {
  const sessionRef = formatRelaySessionRef(input.sessionId)
  const title = input.sessionTitle?.trim() ? truncateKeepHead(input.sessionTitle, 120) : ''
  const why = formatInterruptionClause(input.interruptionLabel, input.interruptionDetail)
  const originMeta = [input.fromAgentLabel, sessionRef ? `ID：${sessionRef}` : ''].filter(Boolean).join('，')
  const originLabel = title ? `原会话「${title}」（${originMeta}）` : `原会话（${originMeta}）`
  const header = `你是接力会话（${input.toLabel}）：${originLabel}${why}中断，主人让你在当前工作区「${input.workspace}」接着把任务做完。`

  const ctx = extractRelayContext({
    transcript: input.transcript,
    latestPrompt: input.task,
    lastReply: input.lastReply,
    skipSystemNotices: false
  })
  const guard = buildRelayGuardSection({
    sessionRef,
    isShortAmbiguous: ctx.isShortAmbiguous,
    isBot: false
  })

  const middleBudget = Math.max(600, RELAY_PROMPT_TARGET_CHARS - header.length - guard.length - 16)
  const middleParts: string[] = []
  let remaining = middleBudget

  const latestUserBlock = formatCleanedUserPrompt(ctx.latestUser, false)
  if (latestUserBlock) {
    const taskCap = ctx.hasMultiTurnTranscript
      ? Math.min(RELAY_LATEST_USER_MAX_CHARS, Math.floor(remaining * 0.25))
      : Math.min(RELAY_TASK_MAX_CHARS, Math.floor(remaining * 0.55))
    const section = `【原任务】\n${truncateKeepHead(latestUserBlock, Math.max(160, taskCap))}`
    middleParts.push(section)
    remaining -= section.length + 2
  }

  const recentTextSet = new Set(ctx.recentMessages.filter((m) => m.role === 'user').map((m) => stripHostSlashCommands(m.text).effectiveText))
  const distinctInitialGoal =
    ctx.initialGoal &&
    ctx.initialGoal !== ctx.latestUser.effectiveText &&
    (!ctx.hasMultiTurnTranscript || !recentTextSet.has(ctx.initialGoal))
  if (distinctInitialGoal && remaining >= 160) {
    const goalCap = Math.min(RELAY_INITIAL_GOAL_MAX_CHARS, Math.max(140, Math.floor(remaining * 0.22)))
    const section = `【初始核心目标】\n${truncateKeepHead(ctx.initialGoal, goalCap)}`
    middleParts.push(section)
    remaining -= section.length + 2
  }

  if (ctx.hasMultiTurnTranscript && remaining >= 240) {
    const excerpt = formatRecentTranscriptBlock(ctx.recentMessages, remaining - 32)
    if (excerpt) {
      middleParts.push(`【最近对话上下文（按时间顺序）】\n${excerpt}`)
      remaining -= excerpt.length + 34
    }
  } else {
    const replyText = ctx.latestAssistant || input.lastReply || ''
    if (replyText.trim() && remaining >= 120) {
      const replyCap = Math.min(RELAY_REPLY_MAX_CHARS, remaining - 20)
      middleParts.push(`【原会话最后的进展】\n${truncateAssistantTurnForRelay(replyText, replyCap)}`)
    }
  }

  const addendum = (input.extraAddendum || '').trim()
  const maxTotal = addendum ? RELAY_PROMPT_MAX_CHARS : RELAY_PROMPT_TARGET_CHARS
  if (addendum) {
    middleParts.push(addendum)
  }

  return joinRelaySectionsWithFixedBookends(header, middleParts, guard, maxTotal)
}

export interface BuildBotRelayPromptInput {
  botName: string
  topic: string
  fromAgentLabel: string
  interruptionLabel?: string
  interruptionDetail?: string
  sessionId?: string
  latestPrompt?: string | null
  transcriptUserMessages?: readonly string[]
  transcript?: readonly RelayTranscriptMessage[]
  lastReply?: string | null
  toLabel: string
  /** Optional extra directive block (e.g. `buildBatchTreeTakeoverAddendum` for root_takeover handoffs). */
  extraAddendum?: string
}

const SYSTEM_NOTICE_PROMPT_RE = /\bSide chat failed:/i

function pickEffectiveBotUserMessage(
  latestPrompt: string | null | undefined,
  transcriptUserMessages: readonly string[] | undefined
): string {
  const tryExtract = (raw: string | null | undefined): string => {
    const text = (raw || '').trim()
    if (!text || SYSTEM_NOTICE_PROMPT_RE.test(text)) return ''
    return extractTaskText(text)
  }
  const fromLatest = tryExtract(latestPrompt)
  if (fromLatest) return fromLatest
  if (Array.isArray(transcriptUserMessages)) {
    for (let i = transcriptUserMessages.length - 1; i >= 0; i -= 1) {
      const hit = tryExtract(transcriptUserMessages[i])
      if (hit) return hit
    }
  }
  return ''
}

/**
 * Builds the relay prompt for launching a fresh side chat in a Bot's workspace (`isRealBotChat`),
 * skipping `Side chat failed:` system status mail and attaching multi-turn transcript context when available.
 */
export function buildBotRelayPrompt(input: BuildBotRelayPromptInput): string {
  const botName = (input.botName || '').trim() || 'Bot'
  const topic = truncateKeepHead(input.topic || botName, 160)
  const sessionRef = formatRelaySessionRef(input.sessionId)
  const why = formatInterruptionClause(input.interruptionLabel, input.interruptionDetail)
  const originMeta = [input.fromAgentLabel, sessionRef ? `ID：${sessionRef}` : ''].filter(Boolean).join('，')
  const header = `你是 Bot「${botName}」的接力会话（${input.toLabel}）：原对话「${topic}」（${originMeta}）${why}中断，主人让你在当前 Bot 工作区接力继续推进。`

  const hasStructuredTranscript = Array.isArray(input.transcript) && input.transcript.length > 0
  const effectiveLatestPrompt = hasStructuredTranscript
    ? input.latestPrompt
    : pickEffectiveBotUserMessage(input.latestPrompt, input.transcriptUserMessages)

  const ctx = extractRelayContext({
    transcript: hasStructuredTranscript ? input.transcript : undefined,
    latestPrompt: effectiveLatestPrompt,
    lastReply: input.lastReply,
    skipSystemNotices: true
  })
  const guard = buildRelayGuardSection({
    sessionRef,
    isShortAmbiguous: ctx.isShortAmbiguous,
    isBot: true
  })

  const middleBudget = Math.max(600, RELAY_PROMPT_TARGET_CHARS - header.length - guard.length - 16)
  const middleParts: string[] = []
  let remaining = middleBudget

  const latestUserBlock = formatCleanedUserPrompt(ctx.latestUser, false)
  if (latestUserBlock) {
    const userCap = ctx.hasMultiTurnTranscript
      ? Math.min(RELAY_LATEST_USER_MAX_CHARS, Math.floor(remaining * 0.25))
      : Math.min(RELAY_TASK_MAX_CHARS, Math.floor(remaining * 0.55))
    const section = `【最近一条有效用户消息】\n${truncateKeepHead(latestUserBlock, Math.max(160, userCap))}`
    middleParts.push(section)
    remaining -= section.length + 2
  }

  const recentUserSet = new Set(ctx.recentMessages.filter((m) => m.role === 'user').map((m) => stripHostSlashCommands(m.text).effectiveText))
  const distinctInitialGoal =
    ctx.hasMultiTurnTranscript &&
    ctx.initialGoal &&
    ctx.initialGoal !== ctx.latestUser.effectiveText &&
    !recentUserSet.has(ctx.initialGoal)
  if (distinctInitialGoal && remaining >= 160) {
    const goalCap = Math.min(RELAY_INITIAL_GOAL_MAX_CHARS, Math.max(140, Math.floor(remaining * 0.22)))
    const section = `【初始核心目标】\n${truncateKeepHead(ctx.initialGoal, goalCap)}`
    middleParts.push(section)
    remaining -= section.length + 2
  }

  if (ctx.hasMultiTurnTranscript && remaining >= 240) {
    const excerpt = formatRecentTranscriptBlock(ctx.recentMessages, remaining - 32)
    if (excerpt) {
      middleParts.push(`【最近对话上下文（按时间顺序）】\n${excerpt}`)
      remaining -= excerpt.length + 34
    }
  } else {
    const replyText = ctx.latestAssistant || input.lastReply || ''
    if (replyText.trim() && remaining >= 120) {
      const replyCap = Math.min(RELAY_REPLY_MAX_CHARS, remaining - 20)
      middleParts.push(`【原会话最后的助手回复摘要】\n${truncateAssistantTurnForRelay(replyText, replyCap)}`)
    }
  }

  const addendum = (input.extraAddendum || '').trim()
  const maxTotal = addendum ? RELAY_PROMPT_MAX_CHARS : RELAY_PROMPT_TARGET_CHARS
  if (addendum) {
    middleParts.push(addendum)
  }

  return joinRelaySectionsWithFixedBookends(header, middleParts, guard, maxTotal)
}

export interface BatchTreeTakeoverDescendant {
  sessionId: string
  title: string
  workspace: string
  worktreeId?: string
  taskId?: string
  dispatchId?: string
  interruptionLabel?: string
  interruptionDetail?: string
}

const MAX_TAKEOVER_DESCENDANTS_IN_PROMPT = 12

/**
 * Builds the anti-stampede takeover section injected into a `root_takeover` relay prompt
 * when a coordinator and its child workers were interrupted together. Instructs the new
 * coordinator session to inspect existing worktree artifacts first and re-dispatch only
 * unfinished parts using the batch's chosen Agent/model/effort.
 */
export function buildBatchTreeTakeoverAddendum(input: {
  descendants: readonly BatchTreeTakeoverDescendant[]
  targetSummary: string
  targetAgent: string
  targetModel?: string
  targetEffort?: string
}): string {
  if (!input.descendants || input.descendants.length === 0) return ''
  const shown = input.descendants.slice(0, MAX_TAKEOVER_DESCENDANTS_IN_PROMPT)
  const overflow = input.descendants.length - shown.length
  const cliFlags = [
    `--agent ${input.targetAgent}`,
    ...(input.targetModel ? [`--model ${input.targetModel}`] : []),
    ...(input.targetModel && input.targetEffort ? [`--effort ${input.targetEffort}`] : [])
  ].join(' ')

  const lines: string[] = [
    `【同树中断子任务接管清单（共 ${input.descendants.length} 项，已防并发踩踏统一收归你接管）】`,
    '以下子任务随原协调器一并中断，Board Pro 未对它们单独并发启动孤立接力会话，而是由你作为新协调器统一接管：'
  ]
  for (const d of shown) {
    const ref = formatRelaySessionRef(d.sessionId) || d.sessionId
    const parts = [
      `「${truncateKeepHead(d.title || d.workspace || ref, 48)}」`,
      `session=${ref}`,
      d.workspace ? `工作区=${truncateKeepHead(d.workspace, 32)}` : '',
      d.worktreeId ? `worktree=${truncateKeepHead(d.worktreeId, 48)}` : '',
      d.taskId ? `task=${d.taskId}` : '',
      d.dispatchId ? `dispatch=${d.dispatchId}` : '',
      d.interruptionLabel || d.interruptionDetail
        ? `中断=${truncateKeepHead(d.interruptionLabel || d.interruptionDetail || '', 48)}`
        : ''
    ].filter(Boolean)
    lines.push(`- ${parts.join(' | ')}`)
  }
  if (overflow > 0) {
    lines.push(`- …及另外 ${overflow} 个同树中断子任务（可通过 \`orca orchestration worker-list\` 查看完整列表）`)
  }
  lines.push(
    `接管要求：1) 先核查各子工作区/分支的已有产出与 git 状态，已完成部分切勿重做；2) 对尚未完成的子任务，请统一改用「${input.targetSummary}」（\`${cliFlags}\`）重新派发并由你负责最终汇总收口。`
  )
  return truncateKeepHead(lines.join('\n'), 1600)
}

/** Appends origin session id, recent transcript excerpt, read-back command, and anti-guess guard to a Needs-you relay prompt. */
export function enrichNeedsYouRelayPrompt(
  basePrompt: string,
  input: {
    sessionId?: string
    sessionTitle?: string
    transcript?: readonly RelayTranscriptMessage[]
  }
): string {
  const cleanBase = basePrompt.trim()
  const sessionRef = formatRelaySessionRef(input.sessionId)
  const hasTranscript = Array.isArray(input.transcript) && input.transcript.length > 0
  if (!sessionRef && !hasTranscript) return cleanBase

  const ctx = hasTranscript
    ? extractRelayContext({ transcript: input.transcript, skipSystemNotices: true })
    : null
  const guardLines: string[] = ['【原会话回溯与防漂移规则】']
  if (sessionRef) {
    const titleSuffix = input.sessionTitle?.trim() ? `（${truncateKeepHead(input.sessionTitle, 80)}）` : ''
    guardLines.push(`- 原会话 ID：${sessionRef}${titleSuffix}`)
    guardLines.push(`- 若需核对完整前文，请先执行 \`orca agent read --id ${sessionRef}\`。`)
  }
  guardLines.push(
    '- 严禁猜测或擅自扩大范围：若拍板回复或前文存在歧义，先核对原会话全文或向主人简短确认后再动手。'
  )
  const guardBlock = guardLines.join('\n')

  const available = RELAY_PROMPT_TARGET_CHARS - cleanBase.length - guardBlock.length - 8
  const middleParts: string[] = []
  if (ctx && ctx.recentMessages.length > 0 && available >= 220) {
    const excerpt = formatRecentTranscriptBlock(ctx.recentMessages, Math.min(1400, available - 32))
    if (excerpt) {
      middleParts.push(`【原会话最近对话摘录】\n${excerpt}`)
    }
  }
  return joinRelaySectionsWithFixedBookends(cleanBase, middleParts, guardBlock, RELAY_PROMPT_TARGET_CHARS)
}

// ───────────────────────────── worker identity + coordinator handoff ─────────────────────────────

export interface WorkerIdentity {
  taskId: string
  dispatchId: string
}

export interface WorkerListRow {
  dispatchId?: string
  taskId?: string
  terminal?: string
  state?: string
  workspace?: string
}

/** `Your task ID is: task_x` / `--dispatch-id ctx_y` as printed in the dispatch preamble. */
export function extractDispatchIdentity(text: string | null | undefined): Partial<WorkerIdentity> {
  const src = text || ''
  const task = src.match(/\btask[_ ]?ID is:\s*(task_[a-z0-9]+)/i) ?? src.match(/--task-id\s+(task_[a-z0-9]+)/i)
  const dispatch = src.match(/--dispatch-id\s+(ctx_[a-z0-9]+)/i) ?? src.match(/\b(ctx_[a-f0-9]{8,})\b/i)
  return {
    ...(task ? { taskId: task[1] } : {}),
    ...(dispatch ? { dispatchId: dispatch[1] } : {})
  }
}

/** Worker terminals are `structworker_<session uuid>`; the newest matching row wins (rows arrive newest-first or not — we prefer an exact session match). */
export function resolveWorkerIdentity(input: {
  sessionId: string
  openDispatchId?: string
  rows: readonly WorkerListRow[]
  preambleText?: string
}): WorkerIdentity | null {
  const sid = bare(input.sessionId)
  const open = (input.openDispatchId || '').replace(/^dispatch:/i, '').trim()
  const byTerminal = input.rows.filter((r) => sid && (r.terminal || '').toLowerCase().includes(sid))
  const byOpen = open ? input.rows.filter((r) => r.dispatchId === open) : []
  const row = byOpen[0] ?? byTerminal[0]
  const fromText = extractDispatchIdentity(input.preambleText)
  const dispatchId = row?.dispatchId || open || fromText.dispatchId || ''
  const taskId = row?.taskId || fromText.taskId || ''
  if (!dispatchId || !taskId) return null
  return { taskId, dispatchId }
}

export function buildCoordinatorHandoff(input: {
  title: string
  workspace: string
  worktreeSelector: string
  identity: WorkerIdentity
  fromAgentLabel: string
  interruptionLabel?: string
  agent: string
  model?: string
  effort?: string
  summary: string
}): { subject: string; body: string } {
  const cmd = [
    'orca orchestration worker-start',
    `--task ${input.identity.taskId}`,
    `--retry-of ${input.identity.dispatchId}`,
    `--agent ${input.agent}`,
    ...(input.model ? [`--model ${input.model}`, ...(input.effort ? [`--effort ${input.effort}`] : [])] : [])
  ].join(' ')
  const why = input.interruptionLabel ? `（${input.interruptionLabel}）` : ''
  const body = [
    `用户在 Board Pro 看板上选择：Worker「${truncateKeepHead(input.title, 60)}」中断${why}，换 ${input.summary} 续跑。请你执行：`,
    '',
    cmd,
    '',
    `- dispatch id：${input.identity.dispatchId}`,
    `- task id：${input.identity.taskId}`,
    `- 原工作区：${input.workspace}（${input.worktreeSelector}）`,
    `- 原 agent：${input.fromAgentLabel}`,
    `- 选择：agent=${input.agent}${input.model ? ` model=${input.model}` : ''}${input.effort ? ` effort=${input.effort}` : ''}`,
    '',
    `--retry-of 只接受已失败/已停止的 Dispatch；若 ${input.identity.dispatchId} 仍显示进行中，请先 orca orchestration worker-stop --dispatch ${input.identity.dispatchId} 再重试。新 Worker 沿用原工作区，结束时照常 worker_done。`
  ].join('\n')
  return { subject: `换 ${input.summary} 续跑「${truncateKeepHead(input.title, 24)}」`, body }
}

// ───────────────────────────── persistence ─────────────────────────────

export interface ResumeSwitchStore {
  prefs: ResumeSwitchPrefs
  handoffs: Record<string, ResumeHandoffInfo>
}

export function emptyResumeSwitchStore(): ResumeSwitchStore {
  return { prefs: { byAgent: {} }, handoffs: {} }
}

function cleanStr(v: unknown, max = 200): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
}

export function normalizeResumeSwitchStore(raw: unknown): ResumeSwitchStore {
  const out = emptyResumeSwitchStore()
  if (!raw || typeof raw !== 'object') return out
  const src = raw as { prefs?: unknown; handoffs?: unknown }
  const prefs = src.prefs as { agent?: unknown; byAgent?: unknown } | undefined
  if (prefs && typeof prefs === 'object') {
    const agent = cleanStr(prefs.agent, 64)
    if (agent) out.prefs.agent = agent
    if (prefs.byAgent && typeof prefs.byAgent === 'object') {
      for (const [k, v] of Object.entries(prefs.byAgent as Record<string, unknown>).slice(0, 32)) {
        const entry = v as { model?: unknown; effort?: unknown } | null
        const model = cleanStr(entry?.model, 200)
        const effort = cleanStr(entry?.effort, 32)
        if (model || effort) out.prefs.byAgent[k.slice(0, 64)] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
      }
    }
  }
  if (src.handoffs && typeof src.handoffs === 'object') {
    for (const [k, v] of Object.entries(src.handoffs as Record<string, unknown>)) {
      const h = v as Partial<ResumeHandoffInfo> | null
      const toAgent = cleanStr(h?.toAgent, 64)
      const toAgentLabel = cleanStr(h?.toAgentLabel, 80)
      if (!toAgent || !toAgentLabel || typeof h?.at !== 'number') continue
      const originUpdatedAt =
        typeof h.originUpdatedAt === 'number' && Number.isFinite(h.originUpdatedAt) && h.originUpdatedAt > 0
          ? h.originUpdatedAt
          : undefined
      out.handoffs[k] = {
        toAgent,
        toAgentLabel,
        at: h.at,
        ...(cleanStr(h.modelLabel, 120) ? { modelLabel: cleanStr(h.modelLabel, 120) } : {}),
        ...(cleanStr(h.effort, 32) ? { effort: cleanStr(h.effort, 32) } : {}),
        ...(cleanStr(h.newSessionId, 80) ? { newSessionId: cleanStr(h.newSessionId, 80) } : {}),
        ...(h.route === 'handoff' || h.route === 'relay' || h.route === 'reroute' ? { route: h.route } : {}),
        ...(cleanStr(h.coordinator, 80) ? { coordinator: cleanStr(h.coordinator, 80) } : {}),
        ...(h.viaTakeover === true ? { viaTakeover: true } : {}),
        ...(cleanStr(h.targetTitle, 120) ? { targetTitle: cleanStr(h.targetTitle, 120) } : {}),
        ...(originUpdatedAt !== undefined ? { originUpdatedAt } : {}),
        ...(cleanStr(h.originReplyHash, 120) ? { originReplyHash: cleanStr(h.originReplyHash, 120) } : {}),
        ...(cleanStr(h.originRawReplyHash, 120) ? { originRawReplyHash: cleanStr(h.originRawReplyHash, 120) } : {}),
        ...(cleanStr(h.originInterruptionSig, 200)
          ? { originInterruptionSig: cleanStr(h.originInterruptionSig, 200) }
          : {}),
        ...(cleanStr(h.originTurnFingerprint, 120)
          ? { originTurnFingerprint: cleanStr(h.originTurnFingerprint, 120) }
          : {})
      }
    }
  }
  return trimHandoffs(out)
}

export function trimHandoffs(store: ResumeSwitchStore): ResumeSwitchStore {
  const entries = Object.entries(store.handoffs)
  if (entries.length <= RESUME_HANDOFF_MAX_ENTRIES) return store
  entries.sort((a, b) => b[1].at - a[1].at)
  return { ...store, handoffs: Object.fromEntries(entries.slice(0, RESUME_HANDOFF_MAX_ENTRIES)) }
}

/** Remembers the last confirmed choice (agent + per-agent model/effort). */
export function rememberChoice(store: ResumeSwitchStore, choice: SwitchChoice): ResumeSwitchStore {
  const entry = {
    ...(choice.model ? { model: choice.model } : {}),
    ...(choice.model && choice.effort ? { effort: choice.effort } : {})
  }
  return {
    ...store,
    prefs: {
      agent: choice.agent,
      byAgent: { ...store.prefs.byAgent, [choice.agent]: entry }
    }
  }
}

export function recordHandoff(store: ResumeSwitchStore, sessionId: string, info: ResumeHandoffInfo): ResumeSwitchStore {
  return trimHandoffs({ ...store, handoffs: { ...store.handoffs, [bare(sessionId)]: info } })
}

export function handoffForSession(
  store: ResumeSwitchStore | null | undefined,
  sessionId: string
): ResumeHandoffInfo | undefined {
  return store?.handoffs[bare(sessionId)]
}

export type { ResumeSwitchRoute }
