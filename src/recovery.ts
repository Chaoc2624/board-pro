// Pure policy for interrupted-task recovery (quota exhausted / network failure).
//
// Two layers, never fighting each other:
//   1. Orca itself: `automaticAccountSwitching` + its native "Continue where you left off" after an account switch.
//      Board Pro never runs `orca account select` on its own (host-global) and never re-sends when Orca already continued.
//   2. Board Pro: when Orca did not pick a failed turn up within `NATIVE_GRACE_MS` (or its continue failed again), relay that
//      single session onto the next allowed Agent/model with KNOWN remaining quota.
// The owner is asked only when both layers are out of options — once per incident (same exhausted quota window / same outage).

export const RECOVERY_STORE_KEY = 'recovery-v1'
/** Orca gets this long to continue a quota-stopped turn natively before Board Pro relays it. */
export const NATIVE_GRACE_MS = 120_000
/** Automatic model relays allowed per task lineage. */
export const MAX_AUTO_SWITCHES = 2
/** Automatic in-place continues after a quota window reset, per task lineage. */
export const MAX_RESET_RESUMES = 2
/** Backoff before each automatic network retry; the array length is the retry cap. */
export const NETWORK_BACKOFF_MS: readonly number[] = [30_000, 120_000, 300_000]
/** Minimum spacing between any two automatic actions, across all sessions. */
export const ACTION_GAP_MS = 20_000
/** Extra wait after a reported quota reset before probing it. */
export const RESET_MARGIN_MS = 120_000
/** An accepted action whose session still shows the same failed turn after this long counts as not picked up. */
export const ACTION_SETTLE_MS = 180_000
/** Targets at or above this usage are treated as having no room left. */
export const TARGET_MAX_USED_PERCENT = 95
const RESET_CLUSTER_MS = 5 * 60_000
const NETWORK_CLUSTER_MS = 10 * 60_000
/** Longer than any failure stays eligible, so a forgotten attempt can never be repeated. */
const STORE_RETENTION_MS = 9 * 24 * 60 * 60_000
const MAX_STORE_ENTRIES = 400
/** A failure (or its quota reset) older than this is history: it stays visible but is not woken automatically. */
export const MAX_FAILURE_AGE_MS = 24 * 60 * 60_000
/** Circuit breaker across all tasks, in case something the per-task caps cannot see keeps failing. */
export const MAX_ACTIONS_PER_HOUR = 12

export const DEFAULT_RECOVERY_ALLOWLIST = 'claude/claude-opus-5-6/high, antigravity/gemini-4-neon/high'

export type RecoveryKind = 'quota' | 'network'

export interface RecoveryTarget {
  agent: string
  model: string
  effort?: string
}

/** Whether the interrupted task still belongs to this session. `unknown` never auto-wakes anything. */
export interface SupersessionVerdict {
  verdict: 'clear' | 'superseded' | 'unknown'
  reason:
    | 'none'
    | 'withdrawn'
    | 'answered'
    | 'redispatched'
    | 'worker_settled'
    | 'items_closed'
    | 'handed_off'
    | 'parent_started_other_work'
    | 'lookup_failed'
}

/** Facts about one failed turn, read from Orca's own databases (see `recoveryFacts.ts`). */
export interface RecoveryFailureFacts {
  /** Journal item id of the failed turn: the identity a wake-up is deduplicated by. */
  turnItemId: string
  failedAt: number
  resetsAt?: number
  /** Orca already submitted its own continue for this exact turn. */
  nativeContinuedAt?: number
  /** The failed turn was itself Orca's native continue, i.e. layer 1 was tried and failed. */
  isNativeContinueTurn?: boolean
  /** Text of the task the failed turn was working on (never a bare "继续"). */
  taskText: string
  /** Subject of the request mail the failed turn was answering, if any. */
  taskSubject?: string
  requestMessageId?: string
  supersession: SupersessionVerdict
}

export type RecoveryPhase =
  | 'waiting_native'
  | 'scheduled'
  | 'in_flight'
  | 'waiting_reset'
  | 'needs_owner'

export type OwnerReason = 'no_target' | 'max_attempts' | 'unknown_reassign' | 'action_failed' | 'disabled'

export interface RecoveryView {
  phase: RecoveryPhase
  incidentKey: string
  attempt: number
  maxAttempts: number
  nextAt?: number
  ownerReason?: OwnerReason
  /** When the owner was first asked about this incident. */
  attentionAt?: number
  /** The owner has already seen this incident: later members join it silently. */
  incidentRead?: boolean
}

export interface RecoveryIncident {
  key: string
  kind: RecoveryKind
  agent: string
  firstAt: number
  lastAt: number
  resetsAt?: number
  attentionAt?: number
  readAt?: number
}

export interface RecoveryAttempt {
  turnItemId: string
  sessionId: string
  type: 'switch' | 'resume'
  cause: RecoveryKind
  at: number
  /** Written as `started` BEFORE the side effect, so a crash can never repeat it. */
  status: 'started' | 'ok' | 'failed'
  target?: string
}

export interface RecoveryStore {
  version: 1
  /** Failures at or before this instant are history and are never woken automatically. */
  activatedAt: number
  lastActionAt: number
  incidents: Record<string, RecoveryIncident>
  /** Attempts per task lineage (origin session of a relay chain). */
  attempts: Record<string, RecoveryAttempt[]>
}

export interface RecoveryCandidate {
  sessionId: string
  /** Origin session of the relay chain this session continues. */
  lineageKey: string
  agent: string
  kind: RecoveryKind
  facts: RecoveryFailureFacts
  /** Interrupted ancestor in the same tree: it takes this task over, so this one is not woken separately. */
  coveredBy?: string
  /** Its coordinator is mid-turn and was told about the failure by Orca: it decides first. */
  heldByCoordinator?: boolean
  /** The owner closed this card. */
  dismissed?: boolean
  /** The session cannot be relayed (no workspace, terminal session, system notice…). */
  relayable: boolean
}

export interface RecoveryTargetState {
  agent: string
  known: boolean
  exhausted: boolean
  usedPercent: number | null
  models: readonly string[]
  exhaustedModels?: readonly string[]
}

export type RecoveryAction =
  | { type: 'switch'; candidate: RecoveryCandidate; target: RecoveryTarget }
  | { type: 'resume'; candidate: RecoveryCandidate }

export interface RecoveryPlan {
  store: RecoveryStore
  changed: boolean
  /** At most one: several sessions failing together never race each other. */
  action: RecoveryAction | null
  views: Map<string, RecoveryView>
}

export function emptyRecoveryStore(now: number): RecoveryStore {
  return { version: 1, activatedAt: now, lastActionAt: 0, incidents: {}, attempts: {} }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

/** Returns null when nothing usable was persisted (first run): the caller then starts a new activation baseline. */
export function normalizeRecoveryStore(raw: unknown): RecoveryStore | null {
  if (!raw || typeof raw !== 'object') return null
  const src = raw as Partial<RecoveryStore>
  const activatedAt = num(src.activatedAt)
  if (src.version !== 1 || !activatedAt) return null
  const out: RecoveryStore = { ...emptyRecoveryStore(activatedAt), lastActionAt: num(src.lastActionAt) ?? 0 }
  for (const [key, inc] of Object.entries(src.incidents ?? {})) {
    const firstAt = num(inc?.firstAt)
    if (!inc || !firstAt || (inc.kind !== 'quota' && inc.kind !== 'network')) continue
    const resetsAt = num(inc.resetsAt)
    const attentionAt = num(inc.attentionAt)
    const readAt = num(inc.readAt)
    out.incidents[key] = {
      key,
      kind: inc.kind,
      agent: String(inc.agent || ''),
      firstAt,
      lastAt: num(inc.lastAt) ?? firstAt,
      ...(resetsAt ? { resetsAt } : {}),
      ...(attentionAt ? { attentionAt } : {}),
      ...(readAt ? { readAt } : {})
    }
  }
  for (const [key, list] of Object.entries(src.attempts ?? {})) {
    if (!Array.isArray(list)) continue
    const clean = list.filter(
      (a): a is RecoveryAttempt =>
        Boolean(a && typeof a.turnItemId === 'string' && num(a.at) && (a.type === 'switch' || a.type === 'resume'))
    )
    if (clean.length > 0) out.attempts[key] = clean
  }
  return out
}

function pruneStore(store: RecoveryStore, now: number): RecoveryStore {
  const keep = <T>(rec: Record<string, T>, at: (v: T) => number): Record<string, T> =>
    Object.fromEntries(
      Object.entries(rec)
        .filter(([, v]) => now - at(v) <= STORE_RETENTION_MS)
        .sort((a, b) => at(b[1]) - at(a[1]))
        .slice(0, MAX_STORE_ENTRIES)
    )
  return {
    ...store,
    incidents: keep(store.incidents, (i) => Math.max(i.lastAt, i.resetsAt ?? 0)),
    attempts: keep(store.attempts, (l) => l[l.length - 1]?.at ?? 0)
  }
}

/** Parses the `agent/model/effort, …` setting. Order is preference order; entries without a model are dropped. */
export function parseRecoveryAllowlist(raw: unknown): RecoveryTarget[] {
  const out: RecoveryTarget[] = []
  const seen = new Set<string>()
  for (const part of String(raw ?? '').split(/[,\n，;；]/)) {
    const [agent, model, effort] = part.split('/').map((x) => x.trim())
    if (!agent || !model) continue
    const key = `${agent.toLowerCase()}/${model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ agent: agent.toLowerCase(), model, ...(effort ? { effort } : {}) })
  }
  return out
}

export const targetKey = (t: RecoveryTarget): string => `${t.agent}/${t.model}`

/** Finds or opens the incident a failure belongs to: same Agent + same quota window, or the same outage window. */
function assignIncident(
  incidents: Record<string, RecoveryIncident>,
  c: RecoveryCandidate
): { incident: RecoveryIncident; changed: boolean } {
  const { failedAt, resetsAt } = c.facts
  const match = Object.values(incidents).find((inc) => {
    if (inc.kind !== c.kind) return false
    if (c.kind === 'network') {
      return failedAt >= inc.firstAt - NETWORK_CLUSTER_MS && failedAt <= inc.lastAt + NETWORK_CLUSTER_MS
    }
    if (inc.agent !== c.agent) return false
    if (resetsAt && inc.resetsAt) return Math.abs(resetsAt - inc.resetsAt) <= RESET_CLUSTER_MS
    if (resetsAt || inc.resetsAt) return false
    return Math.abs(failedAt - inc.lastAt) <= 60 * 60_000
  })
  if (match) {
    const firstAt = Math.min(match.firstAt, failedAt)
    const lastAt = Math.max(match.lastAt, failedAt)
    if (firstAt === match.firstAt && lastAt === match.lastAt) return { incident: match, changed: false }
    const next = { ...match, firstAt, lastAt }
    incidents[next.key] = next
    return { incident: next, changed: true }
  }
  const key =
    c.kind === 'network' ? `network:${failedAt}` : `quota:${c.agent}:${resetsAt ? `r${resetsAt}` : `t${failedAt}`}`
  const incident: RecoveryIncident = {
    key,
    kind: c.kind,
    agent: c.agent,
    firstAt: failedAt,
    lastAt: failedAt,
    ...(resetsAt ? { resetsAt } : {})
  }
  incidents[key] = incident
  return { incident, changed: true }
}

/** First allowed target with positively known room; unknown quota is never guessed to be available. */
export function pickRecoveryTarget(
  c: Pick<RecoveryCandidate, 'agent'>,
  allowlist: readonly RecoveryTarget[],
  targets: readonly RecoveryTargetState[],
  tried: ReadonlySet<string>
): RecoveryTarget | null {
  for (const t of allowlist) {
    if (tried.has(targetKey(t))) continue
    const state = targets.find((s) => s.agent.toLowerCase() === t.agent)
    if (!state || !state.known || !state.models.includes(t.model)) continue
    if (state.exhaustedModels?.includes(t.model)) continue
    if (state.exhausted) continue
    if (state.usedPercent !== null && state.usedPercent >= TARGET_MAX_USED_PERCENT) {
      // Per-model buckets (Antigravity): a full family does not block the other family, everything else is agent-wide.
      if (!state.exhaustedModels || state.exhaustedModels.length === 0) continue
    }
    // The failing Agent only qualifies through a separate, known-free model bucket.
    if (t.agent === c.agent.toLowerCase() && !(state.exhaustedModels && state.exhaustedModels.length > 0)) continue
    return t
  }
  return null
}

export interface PlanRecoveryInput {
  now: number
  store: RecoveryStore
  enabled: boolean
  candidates: readonly RecoveryCandidate[]
  allowlist: readonly RecoveryTarget[]
  targets: readonly RecoveryTargetState[]
  /** False until quotas were read once: "no target" is only a verdict after looking. */
  targetsReady?: boolean
}

/**
 * Decides what every interrupted session is waiting for, and at most one action to run now.
 * Deterministic: the same input always yields the same plan, and an attempted turn is never attempted again.
 */
export function planRecovery(input: PlanRecoveryInput): RecoveryPlan {
  const { now, enabled, allowlist, targets } = input
  const base = pruneStore(input.store, now)
  const incidents = { ...base.incidents }
  let changed =
    Object.keys(base.incidents).length !== Object.keys(input.store.incidents).length ||
    Object.keys(base.attempts).length !== Object.keys(input.store.attempts).length
  const views = new Map<string, RecoveryView>()
  const due: Array<{ action: RecoveryAction; at: number }> = []
  const resetProbeTaken = new Set<string>()
  const covered: RecoveryCandidate[] = []

  const ordered = [...input.candidates].sort(
    (a, b) => a.facts.failedAt - b.facts.failedAt || (a.sessionId < b.sessionId ? -1 : 1)
  )

  // A reset probe already running for an incident holds the other members back until it is proven good.
  for (const list of Object.values(base.attempts)) {
    for (const a of list) {
      if (a.type === 'resume' && a.cause === 'quota' && now - a.at < ACTION_SETTLE_MS && a.target) {
        resetProbeTaken.add(a.target)
      }
    }
  }

  for (const c of ordered) {
    if (c.facts.supersession.verdict === 'superseded' || c.dismissed) continue
    const assigned = assignIncident(incidents, c)
    changed = changed || assigned.changed
    let incident = assigned.incident
    const attempts = base.attempts[c.lineageKey] ?? []
    const switches = attempts.filter((a) => a.type === 'switch').length
    const networkTries = attempts.filter((a) => a.type === 'resume' && a.cause === 'network').length
    const resetTries = attempts.filter((a) => a.type === 'resume' && a.cause === 'quota').length
    const eligibleUntil =
      Math.max(c.facts.failedAt, Math.min(c.facts.resetsAt ?? 0, c.facts.failedAt + 7 * MAX_FAILURE_AGE_MS)) +
      MAX_FAILURE_AGE_MS
    const isHistory = c.facts.failedAt <= base.activatedAt || now > eligibleUntil
    const maxAttempts = c.kind === 'network' ? NETWORK_BACKOFF_MS.length : MAX_AUTO_SWITCHES
    const attempt = c.kind === 'network' ? networkTries : switches

    const setView = (phase: RecoveryPhase, extra: Partial<RecoveryView> = {}): void => {
      views.set(c.sessionId, {
        phase,
        incidentKey: incident.key,
        attempt,
        maxAttempts,
        ...(incident.readAt ? { incidentRead: true } : {}),
        ...extra
      })
    }
    const askOwner = (ownerReason: OwnerReason, phase: RecoveryPhase = 'needs_owner', nextAt?: number): void => {
      // History never raises a new prompt; everything else raises exactly one per incident.
      if (!isHistory && incident.attentionAt === undefined) {
        incident = { ...incident, attentionAt: now }
        incidents[incident.key] = incident
        changed = true
      }
      setView(phase, {
        ownerReason,
        ...(incident.attentionAt ? { attentionAt: incident.attentionAt } : {}),
        ...(nextAt ? { nextAt } : {})
      })
    }

    if (isHistory || !enabled) {
      // Off or historical: still grouped, never scheduled.
      if (isHistory) setView('needs_owner')
      else askOwner('disabled')
      continue
    }

    const sameTurn = attempts.find((a) => a.turnItemId === c.facts.turnItemId)
    if (sameTurn) {
      if (sameTurn.status !== 'failed' && now - sameTurn.at < ACTION_SETTLE_MS) setView('in_flight')
      else askOwner('action_failed')
      continue
    }
    if (c.facts.supersession.verdict === 'unknown') {
      askOwner('unknown_reassign')
      continue
    }
    if (c.coveredBy) {
      covered.push(c)
      setView('needs_owner')
      continue
    }

    if (c.heldByCoordinator) {
      setView('scheduled')
      continue
    }

    if (c.kind === 'network') {
      if (networkTries >= NETWORK_BACKOFF_MS.length) {
        askOwner('max_attempts')
        continue
      }
      const nextAt = c.facts.failedAt + NETWORK_BACKOFF_MS[networkTries]
      setView('scheduled', { nextAt })
      if (now >= nextAt) due.push({ action: { type: 'resume', candidate: c }, at: nextAt })
      continue
    }

    // Quota, layer 1: Orca's own continue.
    if (c.facts.nativeContinuedAt && now - c.facts.nativeContinuedAt < ACTION_SETTLE_MS) {
      setView('waiting_native')
      continue
    }
    const nativeDeadline = c.facts.isNativeContinueTurn ? c.facts.failedAt : c.facts.failedAt + NATIVE_GRACE_MS
    if (now < nativeDeadline) {
      setView('waiting_native', { nextAt: nativeDeadline })
      continue
    }

    if (input.targetsReady === false) {
      setView('scheduled')
      continue
    }

    // Quota, layer 2: relay this one session onto an allowed target with known room.
    const tried = new Set(attempts.map((a) => a.target).filter((t): t is string => Boolean(t)))
    const target =
      switches < MAX_AUTO_SWITCHES && c.relayable ? pickRecoveryTarget(c, allowlist, targets, tried) : null
    if (target) {
      setView('scheduled', { nextAt: nativeDeadline })
      due.push({ action: { type: 'switch', candidate: c, target }, at: nativeDeadline })
      continue
    }
    if (switches >= MAX_AUTO_SWITCHES || resetTries >= MAX_RESET_RESUMES) {
      askOwner('max_attempts')
      continue
    }

    // Nothing has room: ask once, and continue in place after the reported reset — one probe per incident first.
    const resetAt = incident.resetsAt ? incident.resetsAt + RESET_MARGIN_MS : undefined
    askOwner('no_target', resetAt ? 'waiting_reset' : 'needs_owner', resetAt)
    if (resetAt && now >= resetAt && !resetProbeTaken.has(incident.key)) {
      resetProbeTaken.add(incident.key)
      due.push({ action: { type: 'resume', candidate: c }, at: resetAt })
    }
  }

  // A covered subtask shares the fate of the ancestor that takes it over.
  for (const c of covered) {
    const lead = views.get(c.coveredBy!)
    if (lead) views.set(c.sessionId, { ...lead, incidentKey: views.get(c.sessionId)!.incidentKey })
  }

  let action: RecoveryAction | null = null
  const lastHour = Object.values(base.attempts)
    .flat()
    .filter((a) => now - a.at < 3_600_000).length
  if (due.length > 0 && now - base.lastActionAt >= ACTION_GAP_MS && lastHour < MAX_ACTIONS_PER_HOUR) {
    due.sort((a, b) => a.at - b.at)
    action = due[0].action
  }
  return { store: changed ? { ...base, incidents } : input.store, changed, action, views }
}

/** Write-ahead record of an action. Persist the result BEFORE running the side effect. */
export function recordAttemptStart(
  store: RecoveryStore,
  action: RecoveryAction,
  incidentKey: string | undefined,
  now: number
): RecoveryStore {
  const { candidate } = action
  const attempt: RecoveryAttempt = {
    turnItemId: candidate.facts.turnItemId,
    sessionId: candidate.sessionId,
    type: action.type,
    cause: candidate.kind,
    at: now,
    status: 'started',
    ...(action.type === 'switch'
      ? { target: targetKey(action.target) }
      : candidate.kind === 'quota' && incidentKey
        ? { target: incidentKey }
        : {})
  }
  return {
    ...store,
    lastActionAt: now,
    attempts: {
      ...store.attempts,
      [candidate.lineageKey]: [...(store.attempts[candidate.lineageKey] ?? []), attempt]
    }
  }
}

export function recordAttemptResult(
  store: RecoveryStore,
  lineageKey: string,
  turnItemId: string,
  ok: boolean
): RecoveryStore {
  const list = store.attempts[lineageKey]
  if (!list) return store
  return {
    ...store,
    attempts: {
      ...store.attempts,
      [lineageKey]: list.map((a) => (a.turnItemId === turnItemId ? { ...a, status: ok ? 'ok' : 'failed' } : a))
    }
  }
}

export function markIncidentRead(store: RecoveryStore, key: string, now: number): RecoveryStore {
  const inc = store.incidents[key]
  if (!inc || inc.readAt) return store
  return { ...store, incidents: { ...store.incidents, [key]: { ...inc, readAt: now } } }
}

/** Follows relay handoffs back to the first session of the chain, so attempts are capped per task and not per chat. */
export function resolveLineageKey(sessionId: string, originByRelayId: ReadonlyMap<string, string>): string {
  let cur = sessionId
  const seen = new Set<string>([cur])
  for (;;) {
    const prev = originByRelayId.get(cur)
    if (!prev || seen.has(prev)) return cur
    seen.add(prev)
    cur = prev
  }
}

// ───────────────────────────── continue prompt ─────────────────────────────

/** Fixed first line; `titler.ts` treats prompts starting with it as system turns, so a wake-up is not an owner takeover. */
export const CONTINUE_PROMPT_MARK = '[Board Pro 续跑]'
export const CONTINUE_PROMPT_MAX_CHARS = 3600
const BARE_CONTINUE_RE = /^(?:继续|接着做?|continue|go on|resume)[\s。.!！]*$/i

/** True for wake-ups that carry no task of their own (owner's bare 继续, Orca's native continue, ours). */
export function isBareContinueText(text: string | null | undefined): boolean {
  const s = (text || '').trim()
  return (
    BARE_CONTINUE_RE.test(s) ||
    /^Continue where you left off\./i.test(s) ||
    s.startsWith(CONTINUE_PROMPT_MARK)
  )
}

export function buildContinuePrompt(input: { taskText: string; causeLabel?: string; requestMessageId?: string }): string {
  const head = `${CONTINUE_PROMPT_MARK} 上一轮${input.causeLabel ? `因「${input.causeLabel}」` : ''}中断，请只接着做完那一轮的任务。`
  const rules = [
    '要求：',
    '1. 先核对这件事的现状。如果它已经完成、已改派给别人或已被收回（包括排队中稍后送达的收回消息），不要再做，用一句话说明后结束。',
    '2. 只补没做完的部分，已完成的不重做，也不要转去做别的任务。',
    `3. 有更新的消息时，以更新的消息为准。${input.requestMessageId ? `做完后照原请求 ${input.requestMessageId} 的方式回复。` : ''}`
  ].join('\n')
  const task = (input.taskText || '').trim()
  if (!task) return `${head}\n\n${rules}`
  const room = CONTINUE_PROMPT_MAX_CHARS - head.length - rules.length - 24
  const body = task.length > room ? `${task.slice(0, room - 8)}\n…（已截断）` : task
  return `${head}\n\n【中断的那一轮】\n${body}\n\n${rules}`
}

/** Tells a relayed subtask where to report, since the new chat is not the one its parent wrote to. */
export function buildReportBackAddendum(input: { parentBotName: string; parentSessionId: string; requestMessageId?: string }): string {
  const bot = input.parentBotName.replace(/["\\$`]/g, '')
  return [
    `【汇报对象】这是「${bot}」派下来的子任务，不要直接向主人汇报。`,
    `完成后运行：orca orchestration send --to "bot:${bot}" --chat ${input.parentSessionId} --type handoff --subject '子任务结果' --body '<结果>'`,
    input.requestMessageId ? `正文里写明这是对原请求 ${input.requestMessageId} 的结果。` : ''
  ]
    .filter(Boolean)
    .join('\n')
}
