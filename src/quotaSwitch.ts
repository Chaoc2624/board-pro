// Pure logic for「切换额度并继续」: where a quota-exhausted card can continue.
//
// Verified Orca interface (Orca 1.4.308):
//   `orca account select --agent claude|codex|opencode|devin|antigravity --account <id|email|label|system>`
//   switches which managed account NEW agent launches on this host use (host-global, like the status-bar account switcher).
//   It never revives the failed chat, so "switch quota" = select the other account, then relaunch the task (relay / coordinator handoff).
// Target order (first = default target):
//   1. same Agent, a model whose own quota bucket still has room (Antigravity: Gemini bucket full → Claude models);
//   2. another account of the SAME provider (only when the provider has ≥ 2 identities, counting `system`);
//   3. another Agent whose quota is not exhausted (known-lowest usage first, remembered agent first).
// Bot chats (`nativeBot`) prefer in-place targets 1 and 2 (`orca bot set --model` / account select + 「继续」),
// and also append cross-Agent relay targets (3) marked `relayFork: true` so exhausted Bots are never deadlocked.
import {
  pickDefaultEffort,
  pickDefaultModel,
  quotaSwitchCandidates,
  rankSwitchCandidates
} from './resumeSwitch'
import type { QuotaSwitchTarget, ResumeAgentOption, ResumeSwitchPrefs } from './protocol'

/** Providers `orca account select` accepts. */
export const ACCOUNT_SELECT_AGENTS: readonly string[] = ['claude', 'codex', 'opencode', 'devin', 'antigravity']
export const SYSTEM_ACCOUNT_ID = 'system'

export interface AgentAccountIdentity {
  /** Managed account id, or `system` for the provider's own sign-in. */
  id: string
  label: string
}

export interface AgentAccountInfo {
  agent: string
  identities: AgentAccountIdentity[]
  /** Identity new launches currently use; null when Orca does not report one. */
  currentId: string | null
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** Maps `orca account list --json` → per-provider identities (managed accounts + `system` sign-in when present). */
export function parseAgentAccounts(raw: unknown): AgentAccountInfo[] {
  if (!raw || typeof raw !== 'object') return []
  const out: AgentAccountInfo[] = []
  for (const agent of ACCOUNT_SELECT_AGENTS) {
    const entry = (raw as Record<string, unknown>)[agent]
    if (!entry || typeof entry !== 'object') continue
    const e = entry as {
      accounts?: unknown
      activeAccountId?: unknown
      selectedAccountId?: unknown
      systemDefault?: unknown
    }
    const identities: AgentAccountIdentity[] = []
    const seen = new Set<string>()
    for (const a of Array.isArray(e.accounts) ? (e.accounts as Record<string, unknown>[]) : []) {
      const id = str(a?.id)
      if (!id || seen.has(id)) continue
      seen.add(id)
      identities.push({ id, label: str(a.email) || str(a.label) || id.slice(0, 8) })
    }
    // `system` exists only where the provider reports a default sign-in (Antigravity has none).
    if (e.systemDefault && typeof e.systemDefault === 'object' && agent !== 'antigravity') {
      const sys = e.systemDefault as { email?: unknown; workspaceLabel?: unknown }
      identities.push({ id: SYSTEM_ACCOUNT_ID, label: str(sys.email) || str(sys.workspaceLabel) || SYSTEM_ACCOUNT_ID })
    }
    const explicit = str(e.selectedAccountId) || str(e.activeAccountId)
    const currentId = explicit || (identities.some((i) => i.id === SYSTEM_ACCOUNT_ID) ? SYSTEM_ACCOUNT_ID : null)
    out.push({ agent, identities, currentId })
  }
  return out
}

export function accountTargetKey(agent: string, accountId: string): string {
  return `account:${agent}:${accountId}`
}

export function agentTargetKey(agent: string): string {
  return `agent:${agent}`
}

function modelFields(agent: ResumeAgentOption, prefs: ResumeSwitchPrefs): Pick<QuotaSwitchTarget, 'model' | 'modelLabel' | 'effort'> {
  const model = pickDefaultModel(agent, prefs)
  if (!model) return {}
  const effort = pickDefaultEffort(model, prefs.byAgent[agent.id]?.effort)
  return { model: model.id, modelLabel: model.label, ...(effort ? { effort } : {}) }
}

export const MAX_MODEL_TARGETS = 3

export function modelTargetKey(agent: string, model: string): string {
  return `model:${agent}:${model}`
}

/** `orca bot set --bot "<name>" --model <id>` — the command that puts a Bot's default model back. */
export function botSetCommand(botName: string, modelId: string): string {
  return `orca bot set --bot "${botName.replace(/"/g, '\\"')}" --model ${modelId}`
}

/** True when this target switches to a different Agent (starts a new relay session instead of continuing in place). */
export function isCrossAgentQuotaTarget(target: Pick<QuotaSwitchTarget, 'kind' | 'relayFork'>): boolean {
  return target.kind === 'agent' || target.relayFork === true
}

/** True when executing this target must always pause in the confirmation menu instead of auto-submitting on click. */
export function requiresQuotaSwitchConfirmation(
  target: Pick<QuotaSwitchTarget, 'kind' | 'persistent' | 'relayFork'>
): boolean {
  return Boolean(target.persistent || isCrossAgentQuotaTarget(target))
}

export function buildQuotaSwitchTargets(input: {
  currentAgent: string
  agents: readonly ResumeAgentOption[]
  prefs: ResumeSwitchPrefs
  accounts: readonly AgentAccountInfo[]
  /** Bot chat: prefers in-place model/account targets first; when `allowBotCrossAgentRelay` is true, appends cross-Agent targets with `relayFork: true`. */
  botName?: string
  /** Opt-in flag enabled once the caller (`worker.ts`) handles `relayFork: true` cross-Agent launches for Bot chats. */
  allowBotCrossAgentRelay?: boolean
}): QuotaSwitchTarget[] {
  const { currentAgent, agents, prefs, accounts, botName, allowBotCrossAgentRelay = false } = input
  const targets: QuotaSwitchTarget[] = []

  // 1. Same Agent, model with quota left (per-model buckets only).
  const ownAgent = agents.find((a) => a.id === currentAgent)
  if (ownAgent && !ownAgent.modelsError && ownAgent.exhaustedModels && ownAgent.exhaustedModels.length > 0) {
    const exhausted = new Set(ownAgent.exhaustedModels)
    const restoreModel = (ownAgent.models.find((m) => m.isDefault) ?? ownAgent.models[0])?.id
    const free = ownAgent.models.filter((m) => !exhausted.has(m.id)).slice(0, MAX_MODEL_TARGETS)
    for (const model of free) {
      const effort = pickDefaultEffort(model, prefs.byAgent[ownAgent.id]?.effort)
      targets.push({
        key: modelTargetKey(ownAgent.id, model.id),
        kind: 'model',
        agent: ownAgent.id,
        agentName: ownAgent.name,
        model: model.id,
        modelLabel: model.label,
        ...(effort ? { effort } : {}),
        ...(botName
          ? { persistent: true, ...(restoreModel ? { restoreCommand: botSetCommand(botName, restoreModel) } : {}) }
          : {})
      })
    }
  }

  // 2. Same provider, other account. The agent's own (exhausted) quota flag is about the OLD account, so it is not a blocker here.
  const own = agents.find((a) => a.id === currentAgent)
  const info = accounts.find((a) => a.agent === currentAgent)
  if (own && !own.modelsError && own.models.length > 0 && info && info.identities.length >= 2) {
    for (const identity of info.identities) {
      if (identity.id === info.currentId) continue
      targets.push({
        key: accountTargetKey(currentAgent, identity.id),
        kind: 'account',
        agent: currentAgent,
        agentName: own.name,
        accountId: identity.id,
        accountLabel: identity.label,
        ...modelFields(own, prefs)
      })
    }
  }

  // 3. Other agents that still have quota (for Bot chats, only emitted when caller handles `relayFork: true`).
  if (botName && !allowBotCrossAgentRelay) return targets
  for (const agent of rankSwitchCandidates(quotaSwitchCandidates(currentAgent, agents), prefs)) {
    targets.push({
      key: agentTargetKey(agent.id),
      kind: 'agent',
      agent: agent.id,
      agentName: agent.name,
      usedPercent: agent.quota.usedPercent,
      ...modelFields(agent, prefs),
      ...(botName ? { relayFork: true } : {})
    })
  }
  return targets
}
