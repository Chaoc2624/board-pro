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
import { isQuotaFailure } from './quotaErrors'

export const RESUME_SWITCH_STORE_KEY = 'resume-switch-v1'
export const RESUME_HANDOFF_MAX_ENTRIES = 80
export const RELAY_PROMPT_MAX_CHARS = 6000
const RELAY_TASK_MAX_CHARS = 2800
const RELAY_REPLY_MAX_CHARS = 2000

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

export function buildRelayPrompt(input: {
  workspace: string
  fromAgentLabel: string
  interruptionLabel?: string
  task: string
  lastReply: string
  toLabel: string
}): string {
  const task = truncateKeepHead(input.task, RELAY_TASK_MAX_CHARS)
  const reply = truncateKeepTail(input.lastReply, RELAY_REPLY_MAX_CHARS)
  const why = input.interruptionLabel ? `因「${input.interruptionLabel}」` : ''
  const parts = [
    `你是接力会话（${input.toLabel}）：原会话（${input.fromAgentLabel}）${why}中断，主人让你在当前工作区「${input.workspace}」接着把任务做完。`,
    task ? `【原任务】\n${task}` : '',
    reply ? `【原会话最后的进展】\n${reply}` : '',
    '请先快速核对工作区现状（git status、相关文件改动），再从中断处继续；已完成的部分不要重做。完成后用简短中文汇报结果。'
  ].filter(Boolean)
  return truncateKeepHead(parts.join('\n\n'), RELAY_PROMPT_MAX_CHARS)
}

export interface BuildBotRelayPromptInput {
  botName: string
  topic: string
  fromAgentLabel: string
  interruptionLabel?: string
  latestPrompt?: string | null
  transcriptUserMessages?: readonly string[]
  lastReply?: string | null
  toLabel: string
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
 * skipping `Side chat failed:` system status mail in favor of the latest real owner message from transcript.
 */
export function buildBotRelayPrompt(input: BuildBotRelayPromptInput): string {
  const botName = (input.botName || '').trim() || 'Bot'
  const topic = truncateKeepHead(input.topic || botName, 160)
  const userMessage = truncateKeepHead(
    pickEffectiveBotUserMessage(input.latestPrompt, input.transcriptUserMessages),
    RELAY_TASK_MAX_CHARS
  )
  const reply = truncateKeepTail(input.lastReply || '', RELAY_REPLY_MAX_CHARS)
  const why = input.interruptionLabel ? `因「${input.interruptionLabel}」` : ''
  const parts = [
    `你是 Bot「${botName}」的接力会话（${input.toLabel}）：原对话「${topic}」（${input.fromAgentLabel}）${why}中断，主人让你在当前 Bot 工作区接力继续推进。`,
    userMessage ? `【最近一条有效用户消息】\n${userMessage}` : '',
    reply ? `【原会话最后的助手回复摘要】\n${reply}` : '',
    '请先快速核对当前工作区上下文与已有产出，再从中断处继续完成；已完成的部分不要重复执行。完成后用简短中文汇报结果。'
  ].filter(Boolean)
  return truncateKeepHead(parts.join('\n\n'), RELAY_PROMPT_MAX_CHARS)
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
      out.handoffs[k] = {
        toAgent,
        toAgentLabel,
        at: h.at,
        ...(cleanStr(h.modelLabel, 120) ? { modelLabel: cleanStr(h.modelLabel, 120) } : {}),
        ...(cleanStr(h.effort, 32) ? { effort: cleanStr(h.effort, 32) } : {}),
        ...(cleanStr(h.newSessionId, 80) ? { newSessionId: cleanStr(h.newSessionId, 80) } : {}),
        ...(h.route === 'handoff' || h.route === 'relay' || h.route === 'reroute' ? { route: h.route } : {}),
        ...(cleanStr(h.coordinator, 80) ? { coordinator: cleanStr(h.coordinator, 80) } : {}),
        ...(cleanStr(h.targetTitle, 120) ? { targetTitle: cleanStr(h.targetTitle, 120) } : {})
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
