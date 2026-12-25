import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession, ResumeAgentOption } from './protocol'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type { AgentAccountInfo } from './quotaSwitch'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
})

const NOW = Date.now()

function agent(id: string, name: string, over: Partial<ResumeAgentOption> = {}): ResumeAgentOption {
  return {
    id,
    name,
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 20, sessionPercent: 20, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: [
      {
        id: `${id}-model`,
        label: `${name} Model`,
        isDefault: true,
        efforts: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' }
        ],
        defaultEffort: 'high'
      }
    ],
    ...over
  }
}

const CATALOG: ResumeAgentOption[] = [
  agent('antigravity', 'Antigravity', {
    quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: 26, resetsAt: NOW + 3_600_000, exhausted: true }
  }),
  agent('claude', 'Claude'),
  agent('dsh', 'DeepSeek Harness', { models: [], modelsError: 'model_catalog_unavailable' })
]

function quotaSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'chat-quota-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'repo-1::/tmp/feat-x',
    workspace: 'feat-x',
    repo: 'acme-board',
    paneKey: 'p1',
    title: '额度中断的对话',
    prompt: '把登录页按钮改成主色',
    lastAssistantMessage: 'Individual quota reached. Please try again later.',
    updatedAt: NOW - 1000,
    interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached' },
    ...overrides
  }
}

interface Calls {
  launches: string[][]
  handoffs: { bot: string; subject: string; body: string }[]
  modelQueries: { worktreeId: string; refresh?: boolean }[]
  selects: { agent: string; accountId: string }[]
  botSets: { bot: string; model: string }[]
  replies: string[]
}

function makeCli(
  sessions: LiveSession[],
  opts: {
    launch?: OrcaCliAdapter['launchAgentChat']
    sendBotHandoff?: OrcaCliAdapter['sendBotHandoff'] | null
    bots?: Array<string | { name: string; agent?: string }>
    workerRows?: Awaited<ReturnType<NonNullable<OrcaCliAdapter['listWorkerRows']>>>
    accounts?: AgentAccountInfo[]
    selectAccount?: OrcaCliAdapter['selectAgentAccount']
    setBotModel?: OrcaCliAdapter['setBotModel']
    catalog?: ResumeAgentOption[]
    transcripts?: Record<string, { role: 'user' | 'assistant'; text: string }[]>
  } = {}
): OrcaCliAdapter & { calls: Calls } {
  const calls: Calls = { launches: [], handoffs: [], modelQueries: [], selects: [], botSets: [], replies: [] }
  const cli: OrcaCliAdapter & { calls: Calls } = {
    calls,
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = [...sessions]
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
      }
    },
    async listNeedsYouItems() {
      return []
    },
    async answerNeedsYouItem() {
      return { ok: true }
    },
    async focusSession() {
      return { ok: true }
    },
    async focusBotChat() {
      return { ok: true }
    },
    async focusNativeChatTab() {
      return { ok: true, via: 'tab' }
    },
    async sendReply(_session, text) {
      calls.replies.push(text)
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    },
    async readSessionTranscript(sessionId) {
      return opts.transcripts?.[sessionId] ?? []
    },
    async listBots() {
      return (opts.bots ?? ['Atlas']).map((b) =>
        typeof b === 'string' ? { id: `bot:${b}`, name: b } : { id: `bot:${b.name}`, name: b.name, ...(b.agent ? { agent: b.agent } : {}) }
      )
    },
    async listResumeAgents(worktreeId, o) {
      calls.modelQueries.push({ worktreeId, refresh: o?.refresh })
      return { ok: true, agents: (opts.catalog ?? CATALOG).map((a) => ({ ...a })) }
    },
    async setBotModel(bot, model) {
      calls.botSets.push({ bot, model })
      return opts.setBotModel ? opts.setBotModel(bot, model) : { ok: true }
    },
    async listAgentAccounts() {
      return opts.accounts ?? []
    },
    async selectAgentAccount(agent, accountId) {
      calls.selects.push({ agent, accountId })
      return opts.selectAccount ? opts.selectAccount(agent, accountId) : { ok: true }
    },
    async launchAgentChat(args) {
      calls.launches.push(args)
      return opts.launch ? opts.launch(args) : { ok: true, sessionId: 'new-session-1' }
    },
    async listWorkerRows() {
      return opts.workerRows ?? []
    }
  }
  if (opts.sendBotHandoff !== null) {
    cli.sendBotHandoff =
      opts.sendBotHandoff ??
      (async (bot, subject, body) => {
        calls.handoffs.push({ bot, subject, body })
        return { ok: true }
      })
  }
  return cli
}

async function mount(cli: OrcaCliAdapter) {
  workerModule.__setCliAdapterForTests(cli)
  return mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
}

test('plain Chat card: options preselect an agent that still has quota; switching launches a Claude relay chat, remembers the choice and hands the card over', async () => {
  const cli = makeCli([quotaSession()])
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  const card = snap.cards.find((c) => c.id === 'chat-quota-1')
  assert.equal(card?.resumeSwitch, 'relay')
  assert.equal(card?.interruption?.kind, 'quota')

  const opts = await worker.request('card.resumeOptions', { id: 'chat-quota-1' })
  assert.equal(opts.ok, true)
  assert.equal(opts.currentAgent, 'antigravity')
  assert.equal(opts.recommendedAgent, 'claude')
  assert.equal(opts.route, 'relay')
  assert.equal(opts.agents.find((a) => a.id === 'antigravity')?.isCurrent, true)
  assert.equal(opts.agents.find((a) => a.id === 'antigravity')?.quota.exhausted, true)
  assert.equal(opts.agents.find((a) => a.id === 'dsh')?.modelsError, 'model_catalog_unavailable')
  assert.equal(cli.calls.modelQueries[0].worktreeId, 'repo-1::/tmp/feat-x')

  const res = await worker.request('card.resumeWith', { id: 'chat-quota-1', agent: 'claude', model: 'claude-model', effort: 'high' })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'relay')
  assert.equal(res.newSessionId, 'new-session-1')
  assert.equal(res.summary, 'Claude · Claude Model · high')
  assert.ok(res.message?.includes('Started a new Claude · Claude Model · high relay chat in this workspace'))

  assert.equal(cli.calls.launches.length, 1)
  const args = cli.calls.launches[0]
  assert.deepEqual(args.slice(0, 10), [
    'agent', 'launch', '--agent', 'claude', '--model', 'claude-model', '--effort', 'high', '--worktree', 'id:repo-1::/tmp/feat-x'
  ])
  assert.ok(args.includes('--surface'))
  const promptArg = args.find((a) => a.startsWith('--prompt='))!
  assert.ok(promptArg.includes('把登录页按钮改成主色'))
  assert.ok(promptArg.includes('Individual quota reached'))
  assert.ok(promptArg.includes('配额不足'))
  for (const forbidden of ['--fast', 'ultracode']) assert.equal(args.some((a) => a === forbidden || a === `--effort=${forbidden}`), false)

  // card is handed over: done + persisted handoff, no interruption resurrection
  const after = res.snapshot!.cards.find((c) => c.id === 'chat-quota-1')
  assert.equal(after?.bucket, 'done')
  assert.equal(after?.handoff?.toAgent, 'claude')
  assert.equal(after?.handoff?.route, 'relay')
  assert.equal(after?.handoff?.newSessionId, 'new-session-1')

  // remembered for the next card: agent + per-agent model/effort
  const again = await worker.request('card.resumeOptions', { id: 'chat-quota-1' })
  assert.equal(again.prefs.agent, 'claude')
  assert.deepEqual(again.prefs.byAgent.claude, { model: 'claude-model', effort: 'high' })

  // and it survives a worker restart (separate small storage key, not the main store)
  const stored = worker.host.data().storage['resume-switch-v1'] as { prefs: { agent: string }; handoffs: Record<string, unknown> }
  assert.equal(stored.prefs.agent, 'claude')
  assert.ok(stored.handoffs['chat-quota-1'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('failures are explicit: launch error text is returned verbatim and the card is left untouched; exhausted/unknown choices are refused before any launch', async () => {
  const cli = makeCli([quotaSession()], { launch: async () => ({ ok: false, message: 'selector_not_found: path:/gone' }) })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const failed = await worker.request('card.resumeWith', { id: 'chat-quota-1', agent: 'claude', model: 'claude-model', effort: 'low' })
  assert.equal(failed.ok, false)
  assert.equal(failed.message, 'Switch failed: selector_not_found: path:/gone')
  assert.equal(failed.snapshot, undefined)
  const snap = await worker.request('board.get', {})
  const card = snap.cards.find((c) => c.id === 'chat-quota-1')!
  assert.equal(card.bucket, 'review')
  assert.equal(card.handoff, undefined)
  assert.equal(card.interruption?.kind, 'quota')

  const exhausted = await worker.request('card.resumeWith', { id: 'chat-quota-1', agent: 'antigravity', model: 'antigravity-model' })
  assert.equal(exhausted.ok, false)
  assert.ok(/quota is exhausted/i.test(exhausted.message || ''))
  const badEffort = await worker.request('card.resumeWith', { id: 'chat-quota-1', agent: 'claude', model: 'claude-model', effort: 'ultracode' })
  assert.equal(badEffort.ok, false)
  const noAgent = await worker.request('card.resumeWith', { id: 'chat-quota-1', agent: 'nope' })
  assert.equal(noAgent.ok, false)
  const gone = await worker.request('card.resumeWith', { id: 'missing', agent: 'claude' })
  assert.equal(gone.ok, false)
  assert.equal(cli.calls.launches.length, 1) // only the failing attempt reached the CLI
  await worker.deactivate()
})

function workerSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return quotaSession({
    id: 'worker-quota-1',
    title: '额度中断的 Worker',
    isSupervisedWorker: true,
    isDispatchedWorkerPrompt: true,
    parentSessionId: 'bot-chat-1',
    prompt: 'Your task ID is: task_abc123\n--dispatch-id ctx_def456\n=== TASK ===\n修复 Worker 任务',
    ...overrides
  })
}

const BOT_CHAT: LiveSession = {
  id: 'bot-chat-1',
  kind: 'chat',
  agent: 'claude',
  rawState: 'working',
  worktreeId: 'folder:bot-1',
  workspace: 'Atlas',
  repo: 'Bots',
  paneKey: 'bp',
  title: 'Atlas',
  lastAssistantMessage: '',
  updatedAt: NOW,
  isBotChat: true,
  isHomeChat: true,
  botName: 'Atlas'
}

test('Worker card: switching sends a handoff to the coordinator Bot (worker-start --retry-of …) instead of launching a chat', async () => {
  const cli = makeCli([BOT_CHAT, workerSession()])
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  const card = snap.cards.find((c) => c.id === 'worker-quota-1')
  assert.equal(card?.resumeSwitch, 'worker')
  assert.equal(card?.resumeCoordinator, 'Atlas')

  const opts = await worker.request('card.resumeOptions', { id: 'worker-quota-1' })
  assert.equal(opts.route, 'handoff')
  assert.equal(opts.coordinator, 'Atlas')

  const res = await worker.request('card.resumeWith', { id: 'worker-quota-1', agent: 'claude', model: 'claude-model', effort: 'high' })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'handoff')
  assert.equal(res.message, 'Asked Atlas to continue with Claude · Claude Model · high')
  assert.equal(cli.calls.launches.length, 0)
  assert.equal(cli.calls.handoffs.length, 1)
  const mail = cli.calls.handoffs[0]
  assert.equal(mail.bot, 'Atlas')
  assert.ok(
    mail.body.includes(
      'orca orchestration worker-start --task task_abc123 --retry-of ctx_def456 --agent claude --model claude-model --effort high'
    )
  )
  assert.ok(mail.body.includes('feat-x'))
  const after = res.snapshot!.cards.find((c) => c.id === 'worker-quota-1')!
  assert.equal(after.bucket, 'done')
  assert.equal(after.handoff?.route, 'handoff')
  assert.equal(after.handoff?.coordinator, 'Atlas')
  await worker.deactivate()
})

test('Worker card falls back to a clearly-labelled relay chat when the Bot mail cannot be sent, the coordinator is unknown/not a Bot, or ids are unresolvable', async () => {
  // 1. Bot mail fails → relay with the failure written in the result
  const failing = makeCli([BOT_CHAT, workerSession()], {
    sendBotHandoff: async () => ({ ok: false, message: 'There is no bot named x' })
  })
  const w1 = await mount(failing)
  await w1.request('board.get', { refresh: true })
  const r1 = await w1.request('card.resumeWith', { id: 'worker-quota-1', agent: 'claude', model: 'claude-model', effort: 'high' })
  assert.equal(r1.ok, true)
  assert.equal(r1.route, 'relay')
  assert.ok(r1.message?.includes('Started a new'))
  assert.ok(r1.message?.includes('Failed to notify Atlas'))
  assert.equal(failing.calls.launches.length, 1)
  await w1.deactivate()

  // 2. no coordinator resolvable → options already say relay + reason
  const orphan = makeCli([workerSession({ parentSessionId: undefined })])
  const w2 = await mount(orphan)
  await w2.request('board.get', { refresh: true })
  const o2 = await w2.request('card.resumeOptions', { id: 'worker-quota-1' })
  assert.equal(o2.route, 'relay')
  assert.ok(/coordinator/i.test(o2.fallbackReason || ''))
  const r2 = await w2.request('card.resumeWith', { id: 'worker-quota-1', agent: 'claude', model: 'claude-model' })
  assert.equal(r2.ok, true)
  assert.equal(r2.route, 'relay')
  assert.ok(r2.message?.includes('Could not identify coordinator Bot'))
  await w2.deactivate()

  // 3. coordinator is not a registered Bot → relay
  const notBot = makeCli([BOT_CHAT, workerSession()], { bots: ['别的 Bot'] })
  const w3 = await mount(notBot)
  await w3.request('board.get', { refresh: true })
  const o3 = await w3.request('card.resumeOptions', { id: 'worker-quota-1' })
  assert.equal(o3.route, 'relay')
  assert.ok(o3.fallbackReason?.includes('is not a registered Bot'))
  await w3.deactivate()

  // 4. task/dispatch ids cannot be resolved → relay
  const noIds = makeCli([BOT_CHAT, workerSession({ prompt: '没有 preamble 的普通提示' })])
  const w4 = await mount(noIds)
  await w4.request('board.get', { refresh: true })
  const o4 = await w4.request('card.resumeOptions', { id: 'worker-quota-1' })
  assert.equal(o4.route, 'relay')
  assert.ok(o4.fallbackReason?.includes('task / dispatch'))
  await w4.deactivate()
})

test('Worker ids come from `worker-list` rows (terminal structworker_<session>) when the prompt has no preamble', async () => {
  const cli = makeCli([BOT_CHAT, workerSession({ id: 'chat:bbbb0001-0000-4000-8000-000000000001', prompt: '后续追问' })], {
    workerRows: [{ dispatchId: 'ctx_rows1', taskId: 'task_rows1', terminal: 'structworker_bbbb0001-0000-4000-8000-000000000001', state: 'failed' }]
  })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  const res = await worker.request('card.resumeWith', {
    id: 'chat:bbbb0001-0000-4000-8000-000000000001',
    agent: 'claude',
    model: 'claude-model'
  })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'handoff')
  assert.ok(cli.calls.handoffs[0].body.includes('--task task_rows1 --retry-of ctx_rows1 --agent claude --model claude-model'))
  await worker.deactivate()
})

test('Bot chat card unlocks relay switching in its Bot folder workspace, skips Side chat failed status mail via transcript fallback, and archives the old card', async () => {
  const botQuota: LiveSession = {
    ...BOT_CHAT,
    id: 'bot-quota',
    agent: 'antigravity',
    rawState: 'done',
    prompt: '──── From: ORCA_SESSION_ID:side-1 (status) ────\nSubject: Side chat failed: 生成周报\nA turn in "生成周报" failed with 403.',
    promptMailType: 'status',
    interruption: { kind: 'quota', label: '配额不足', detail: '403 pricingUrl' },
    lastAssistantMessage: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing"}'
  }
  const cli = makeCli([botQuota], {
    transcripts: {
      'bot-quota': [
        { role: 'user', text: '帮我生成本周发布复盘并核对回滚步骤' },
        { role: 'assistant', text: '正在整理发布复盘…' },
        { role: 'user', text: 'Subject: Side chat failed: 生成周报' }
      ]
    }
  })
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((c) => c.id === 'bot-quota')?.resumeSwitch, 'native')

  const opts = await worker.request('card.resumeOptions', { id: 'bot-quota' })
  assert.equal(opts.ok, true)
  assert.equal(opts.route, 'relay')
  assert.equal(opts.isBotRelay, true)
  assert.equal(opts.recommendedAgent, 'claude')

  const res = await worker.request('card.resumeWith', { id: 'bot-quota', agent: 'claude', model: 'claude-model', effort: 'high' })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'relay')
  assert.equal(res.newSessionId, 'new-session-1')
  assert.equal(cli.calls.handoffs.length, 0)
  assert.equal(cli.calls.launches.length, 1)
  const launchArgs = cli.calls.launches[0]
  assert.equal(launchArgs[launchArgs.indexOf('--worktree') + 1], 'folder:bot-1')
  const promptArg = launchArgs.find((a) => a.startsWith('--prompt=')) || ''
  assert.ok(promptArg.includes('帮我生成本周发布复盘并核对回滚步骤'), 'Bot relay prompt must pull last real owner message from transcript')
  assert.equal(promptArg.includes('Side chat failed'), false, 'Bot relay prompt must skip Side chat failed system notice')

  const after = res.snapshot!.cards.find((c) => c.id === 'bot-quota')
  assert.equal(after?.bucket, 'done')
  assert.equal(after?.handoff?.toAgent, 'claude')
  assert.equal(after?.handoff?.route, 'relay')
  await worker.deactivate()

  const noWorkspaceBot: LiveSession = { ...botQuota, id: 'bot-no-wt', worktreeId: '' }
  const cliNoWt = makeCli([noWorkspaceBot])
  const w2 = await mount(cliNoWt)
  await w2.request('board.get', { refresh: true })
  const optsNoWt = await w2.request('card.resumeOptions', { id: 'bot-no-wt' })
  assert.equal(optsNoWt.ok, false)
  const resNoWt = await w2.request('card.resumeWith', { id: 'bot-no-wt', agent: 'claude', model: 'claude-model' })
  assert.equal(resNoWt.ok, false)
  assert.equal(cliNoWt.calls.launches.length, 0)
  await w2.deactivate()
})

// ───────────────────────────── 切换额度并继续 ─────────────────────────────

test('quota switch: with no other account it falls back to the Agent that still has quota (one target → default key), launches it and hands the card over', async () => {
  const cli = makeCli([quotaSession()], { accounts: [{ agent: 'antigravity', identities: [{ id: 'a1', label: 'me@x.dev' }], currentId: null }] })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const opts = await worker.request('card.quotaSwitchOptions', { id: 'chat-quota-1' })
  assert.equal(opts.ok, true)
  assert.deepEqual(opts.targets.map((x) => x.key), ['agent:claude'])
  assert.equal(opts.defaultKey, 'agent:claude')
  assert.equal(opts.targets[0].model, 'claude-model')
  assert.equal(opts.targets[0].effort, 'high')

  const res = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'agent:claude', confirmedCrossAgent: true })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'relay')
  assert.equal(cli.calls.selects.length, 0, 'no account switch when the target is another Agent')
  assert.equal(cli.calls.launches.length, 1)
  assert.deepEqual(cli.calls.launches[0].slice(0, 6), ['agent', 'launch', '--agent', 'claude', '--model', 'claude-model'])
  const after = res.snapshot!.cards.find((c) => c.id === 'chat-quota-1')
  assert.equal(after?.bucket, 'done')
  assert.equal(after?.handoff?.toAgent, 'claude')
  await worker.deactivate()
})

test('quota switch: another account of the same provider is offered first, selected via `account select`, then the same Agent is relaunched even though its (old-account) quota reads exhausted', async () => {
  const cli = makeCli([quotaSession()], {
    accounts: [
      {
        agent: 'antigravity',
        identities: [
          { id: 'a1', label: 'old@x.dev' },
          { id: 'a2', label: 'spare@x.dev' }
        ],
        currentId: 'a1'
      }
    ]
  })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const opts = await worker.request('card.quotaSwitchOptions', { id: 'chat-quota-1' })
  assert.deepEqual(opts.targets.map((x) => x.key), ['account:antigravity:a2', 'agent:claude'])
  assert.equal(opts.defaultKey, 'account:antigravity:a2')

  const res = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'account:antigravity:a2' })
  assert.equal(res.ok, true)
  assert.deepEqual(cli.calls.selects, [{ agent: 'antigravity', accountId: 'a2' }])
  assert.deepEqual(cli.calls.launches[0].slice(0, 4), ['agent', 'launch', '--agent', 'antigravity'])
  await worker.deactivate()
})

test('quota switch failures stay inline: account select error aborts before any launch; launch error after an account switch tells the owner the account already changed; stale/unknown keys are refused', async () => {
  const accounts: AgentAccountInfo[] = [
    { agent: 'antigravity', identities: [{ id: 'a1', label: 'old@x.dev' }, { id: 'a2', label: 'spare@x.dev' }], currentId: 'a1' }
  ]
  const cli = makeCli([quotaSession()], { accounts, selectAccount: async () => ({ ok: false, message: 'account_not_found' }) })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const selectFail = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'account:antigravity:a2' })
  assert.equal(selectFail.ok, false)
  assert.equal(selectFail.message, 'Could not switch to account spare@x.dev: account_not_found')
  assert.equal(cli.calls.launches.length, 0)
  assert.equal(selectFail.snapshot, undefined)

  const stale = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'agent:nope' })
  assert.equal(stale.ok, false)
  assert.ok(/no longer available/i.test(stale.message || ''))
  await worker.deactivate()

  const cli2 = makeCli([quotaSession()], { accounts, launch: async () => ({ ok: false, message: 'selector_not_found' }) })
  const worker2 = await mount(cli2)
  await worker2.request('board.get', { refresh: true })
  const launchFail = await worker2.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'account:antigravity:a2' })
  assert.equal(launchFail.ok, false)
  assert.ok(launchFail.message?.includes('selector_not_found'))
  assert.ok(launchFail.message?.includes('already switched to spare@x.dev'))
  const board = await worker2.request('board.get', {})
  assert.equal(board.cards.find((c) => c.id === 'chat-quota-1')?.bucket, 'review')
  await worker2.deactivate()
})

test('quota switch with nothing to switch to returns an explicit explanation instead of a silent no-op', async () => {
  const exhaustedOnly = CATALOG.map((a) =>
    a.id === 'claude'
      ? { ...a, quota: { status: 'ok' as const, usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: NOW + 60_000, exhausted: true } }
      : a
  )
  const cli = makeCli([quotaSession()], { catalog: exhaustedOnly })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  const opts = await worker.request('card.quotaSwitchOptions', { id: 'chat-quota-1' })
  assert.equal(opts.ok, false)
  assert.deepEqual(opts.targets, [])
  assert.equal(opts.defaultKey, null)
  assert.ok(/Nothing to switch to/.test(opts.message || ''))
  await worker.deactivate()
})

// Antigravity: the Gemini bucket is used up while the Claude/GPT bucket still has room.
const BUCKET_CATALOG: ResumeAgentOption[] = [
  agent('antigravity', 'Antigravity', {
    quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: 26, resetsAt: NOW + 3_600_000, exhausted: true },
    models: [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [] },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', isDefault: false, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', isDefault: false, efforts: [] }
    ],
    exhaustedModels: ['gemini-4-neon']
  }),
  agent('claude', 'Claude')
]

function botQuotaSession(): LiveSession {
  return {
    ...BOT_CHAT,
    id: 'bot-quota-1',
    agent: 'antigravity',
    rawState: 'done',
    prompt: '整理本周发布清单并更新文档',
    lastAssistantMessage: 'Antigravity hit its usage limit.',
    interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
  }
}

test('quota switch on a Bot main chat: prefers in-place model continuation, also exposes cross-Agent relayFork target, and tells the owner how to restore', async () => {
  const cli = makeCli([botQuotaSession()], { catalog: BUCKET_CATALOG })
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((c) => c.id === 'bot-quota-1')?.resumeSwitch, 'native')

  const opts = await worker.request('card.quotaSwitchOptions', { id: 'bot-quota-1' })
  assert.equal(opts.ok, true)
  assert.deepEqual(
    opts.targets.map((x) => x.key),
    ['model:antigravity:claude-opus-5-5', 'model:antigravity:claude-sonnet-5-5', 'agent:claude']
  )
  assert.equal(opts.targets[0].persistent, true)
  assert.equal(opts.targets[0].restoreCommand, 'orca bot set --bot "Atlas" --model gemini-4-neon')
  assert.equal(opts.targets[2].relayFork, true)
  assert.equal(opts.defaultKey, 'model:antigravity:claude-opus-5-5')

  const res = await worker.request('card.quotaSwitch', { id: 'bot-quota-1', key: 'model:antigravity:claude-opus-5-5' })
  assert.equal(res.ok, true)
  assert.deepEqual(cli.calls.botSets, [{ bot: 'Atlas', model: 'claude-opus-5-5' }])
  assert.equal(cli.calls.replies.length, 1, 'in-place target sends continue to the original chat')
  assert.equal(cli.calls.launches.length, 0, 'in-place target does not launch a relay chat')
  assert.ok(res.message?.includes('Atlas'))
  assert.ok(res.message?.includes('orca bot set --bot "Atlas" --model gemini-4-neon'))
  const after = res.snapshot!.cards.find((c) => c.id === 'bot-quota-1')
  assert.equal(after?.bucket, 'working')
  await worker.deactivate()
})

test('Bot main chat already on the target model: bot set is idempotent, 「继续」 is still sent and nothing errors; a failing bot set stops before 「继续」', async () => {
  const cli = makeCli([botQuotaSession()], { catalog: BUCKET_CATALOG })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  for (let i = 0; i < 2; i += 1) {
    const res = await worker.request('card.quotaSwitch', { id: 'bot-quota-1', key: 'model:antigravity:claude-opus-5-5' })
    assert.equal(res.ok, true)
  }
  assert.equal(cli.calls.botSets.length, 2)
  await worker.deactivate()

  const bad = makeCli([botQuotaSession()], { catalog: BUCKET_CATALOG, setBotModel: async () => ({ ok: false, message: 'unknown_model' }) })
  const w2 = await mount(bad)
  await w2.request('board.get', { refresh: true })
  const res = await w2.request('card.quotaSwitch', { id: 'bot-quota-1', key: 'model:antigravity:claude-opus-5-5' })
  assert.equal(res.ok, false)
  assert.ok(res.message?.includes('unknown_model'))
  assert.equal(bad.calls.replies.length, 0)
  await w2.deactivate()
})

test('Bot main chat with no model bucket info and no spare account relays to another available Agent via relayFork and archives old card, or fails cleanly when all Agents are exhausted', async () => {
  const cli = makeCli([botQuotaSession()])
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  const opts = await worker.request('card.quotaSwitchOptions', { id: 'bot-quota-1' })
  assert.equal(opts.ok, true)
  assert.deepEqual(opts.targets.map((x) => x.key), ['agent:claude'])
  assert.equal(opts.targets[0].relayFork, true)

  const res = await worker.request('card.quotaSwitch', { id: 'bot-quota-1', key: 'agent:claude', confirmedCrossAgent: true })
  assert.equal(res.ok, true)
  assert.equal(res.route, 'relay')
  assert.equal(cli.calls.botSets.length, 0)
  assert.equal(cli.calls.launches.length, 1)
  assert.equal(cli.calls.launches[0][cli.calls.launches[0].indexOf('--worktree') + 1], 'folder:bot-1')
  const after = res.snapshot!.cards.find((c) => c.id === 'bot-quota-1')
  assert.equal(after?.bucket, 'done')
  assert.equal(after?.handoff?.toAgent, 'claude')
  await worker.deactivate()

  const allExhausted = CATALOG.map((a) => ({
    ...a,
    quota: { ...a.quota, usedPercent: 100, exhausted: true }
  }))
  const cliEmpty = makeCli([botQuotaSession()], { catalog: allExhausted })
  const w2 = await mount(cliEmpty)
  await w2.request('board.get', { refresh: true })
  const emptyOpts = await w2.request('card.quotaSwitchOptions', { id: 'bot-quota-1' })
  assert.equal(emptyOpts.ok, false)
  assert.ok(/native picker/i.test(emptyOpts.message || ''))
  await w2.deactivate()
})

test('Worker card degrades directly to relay launch when coordinator Bot is interrupted or shares the exhausted Agent, never sending handoff', async () => {
  const deadCoordinator: LiveSession = {
    ...BOT_CHAT,
    id: 'bot-coord-dead',
    agent: 'qoder-cn',
    rawState: 'done',
    interruption: {
      kind: 'quota',
      label: '配额不足',
      detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    }
  }
  const deadWorker = workerSession({
    id: 'worker-qoder-dead',
    agent: 'qoder-cn',
    parentSessionId: 'bot-coord-dead',
    interruption: {
      kind: 'quota',
      label: '配额不足',
      detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    }
  })
  const qoderCatalog: ResumeAgentOption[] = [
    agent('qoder-cn', 'Qoder CN', {
      quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: NOW + 3_600_000, exhausted: true }
    }),
    agent('antigravity', 'Antigravity', {
      quota: { status: 'ok', usedPercent: 15, sessionPercent: 15, weeklyPercent: null, resetsAt: null, exhausted: false }
    })
  ]

  const cli1 = makeCli([deadCoordinator, deadWorker], {
    bots: [{ name: 'Atlas', agent: 'qoder-cn' }],
    catalog: qoderCatalog
  })
  const w1 = await mount(cli1)
  await w1.request('board.get', { refresh: true })
  const opts1 = await w1.request('card.resumeOptions', { id: 'worker-qoder-dead' })
  assert.equal(opts1.ok, true)
  assert.equal(opts1.route, 'relay')
  assert.equal(opts1.fallbackReasonCode, 'coordinator_interrupted')
  assert.ok(opts1.fallbackReason?.includes('Atlas'))

  const res1 = await w1.request('card.resumeWith', {
    id: 'worker-qoder-dead',
    agent: 'antigravity',
    model: 'antigravity-model',
    effort: 'high'
  })
  assert.equal(res1.ok, true)
  assert.equal(res1.route, 'relay')
  assert.equal(cli1.calls.handoffs.length, 0, 'dead coordinator must never receive handoff')
  assert.equal(cli1.calls.launches.length, 1)
  assert.equal(cli1.calls.launches[0][cli1.calls.launches[0].indexOf('--worktree') + 1], 'id:repo-1::/tmp/feat-x')
  const done1 = res1.snapshot!.cards.find((c) => c.id === 'worker-qoder-dead')
  assert.equal(done1?.bucket, 'done')
  assert.equal(done1?.handoff?.route, 'relay')
  await w1.deactivate()

  const idleSameAgentCoord: LiveSession = {
    ...BOT_CHAT,
    id: 'bot-coord-same-agent',
    agent: 'qoder-cn',
    rawState: 'done',
    interruption: undefined
  }
  const cli2 = makeCli([idleSameAgentCoord, workerSession({ id: 'worker-qoder-2', agent: 'qoder-cn', parentSessionId: 'bot-coord-same-agent' })], {
    bots: [{ name: 'Atlas', agent: 'qoder-cn' }],
    catalog: qoderCatalog
  })
  const w2 = await mount(cli2)
  await w2.request('board.get', { refresh: true })
  const opts2 = await w2.request('card.resumeOptions', { id: 'worker-qoder-2' })
  assert.equal(opts2.route, 'relay')
  assert.equal(opts2.fallbackReasonCode, 'coordinator_same_exhausted_agent')
  const res2 = await w2.request('card.resumeWith', {
    id: 'worker-qoder-2',
    agent: 'antigravity',
    model: 'antigravity-model',
    effort: 'high'
  })
  assert.equal(res2.ok, true)
  assert.equal(res2.route, 'relay')
  assert.equal(cli2.calls.handoffs.length, 0, 'exhausted coordinator must never receive handoff')
  assert.equal(cli2.calls.launches.length, 1)
  await w2.deactivate()
})

test('board.batchRelayOptions and board.batchRelay validate up front, skip non-eligible/handed-off cards idempotently, persist once, and support retrying failed items', async () => {
  const deadCoord: LiveSession = {
    ...BOT_CHAT,
    id: 'coord-dead',
    agent: 'antigravity',
    rawState: 'done',
    interruption: { kind: 'quota', label: '配额不足', detail: '403 pricingUrl' }
  }
  const workerCard = workerSession({
    id: 'batch-worker-1',
    parentSessionId: 'coord-dead',
    agent: 'antigravity',
    title: 'Worker A'
  })
  const botCard: LiveSession = {
    ...BOT_CHAT,
    id: 'batch-bot-2',
    isHomeChat: false,
    agent: 'antigravity',
    rawState: 'done',
    title: 'Bot Side Chat B',
    prompt: '核对发布脚本',
    interruption: { kind: 'quota', label: '配额不足', detail: '403 pricingUrl' }
  }
  const failFirstCard = quotaSession({
    id: 'batch-chat-3',
    title: 'Flaky Chat C',
    worktreeId: 'repo-1::/tmp/flaky'
  })
  const normalCard: LiveSession = {
    ...quotaSession({ id: 'batch-normal-4', title: 'Normal Done D' }),
    interruption: undefined
  }

  let failFlakyOnce = true
  let launchSeq = 0
  const cli = makeCli([deadCoord, workerCard, botCard, failFirstCard, normalCard], {
    launch: async (args) => {
      if (failFlakyOnce && args.includes('id:repo-1::/tmp/flaky')) {
        failFlakyOnce = false
        return { ok: false, message: 'transient_launch_err' }
      }
      launchSeq += 1
      return { ok: true, sessionId: `batch-new-${launchSeq}` }
    }
  })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const opts = await worker.request('board.batchRelayOptions', { cardIds: ['batch-worker-1', 'batch-bot-2'] })
  assert.equal(opts.ok, true)
  assert.equal(opts.recommendedAgent, 'claude')

  const badChoice = await worker.request('board.batchRelay', {
    cardIds: ['batch-worker-1', 'batch-bot-2'],
    agent: 'antigravity',
    model: 'antigravity-model'
  })
  assert.equal(badChoice.ok, false)
  assert.equal(cli.calls.launches.length, 0, 'invalid choice must abort before any launch')

  const countStoreWrites = () =>
    (worker.host.callsOf('storage.set') as { key: string; value: unknown }[]).filter((c) => c.key === 'triage-ledger-v3')
      .length
  const writesBefore = countStoreWrites()
  const run1 = await worker.request('board.batchRelay', {
    cardIds: ['batch-worker-1', 'batch-bot-2', 'batch-chat-3', 'batch-normal-4', 'missing-card'],
    agent: 'claude',
    model: 'claude-model',
    effort: 'high'
  })
  assert.equal(run1.ok, false)
  assert.equal(run1.succeededCount, 2)
  assert.equal(run1.skippedCount, 2)
  assert.equal(run1.failedCount, 1)
  assert.equal(cli.calls.handoffs.length, 0, 'dead coordinator worker in batch must degrade to relay')
  assert.equal(run1.results.find((r) => r.cardId === 'batch-worker-1')?.status, 'succeeded')
  assert.equal(run1.results.find((r) => r.cardId === 'batch-bot-2')?.status, 'succeeded')
  assert.equal(run1.results.find((r) => r.cardId === 'batch-chat-3')?.status, 'failed')
  assert.equal(run1.results.find((r) => r.cardId === 'batch-normal-4')?.status, 'skipped')
  assert.equal(run1.results.find((r) => r.cardId === 'missing-card')?.status, 'skipped')

  const writesAfter = countStoreWrites()
  assert.equal(writesAfter - writesBefore, 1, 'batch relay must persist triage-ledger-v3 exactly once after convergence')

  const afterRun1 = run1.snapshot!
  assert.equal(afterRun1.cards.find((c) => c.id === 'batch-worker-1')?.bucket, 'done')
  assert.equal(afterRun1.cards.find((c) => c.id === 'batch-bot-2')?.bucket, 'done')
  assert.equal(afterRun1.cards.find((c) => c.id === 'batch-chat-3')?.bucket, 'review')

  const retry = await worker.request('board.batchRelay', {
    cardIds: ['batch-worker-1', 'batch-chat-3'],
    agent: 'claude',
    model: 'claude-model',
    effort: 'high'
  })
  assert.equal(retry.ok, true)
  assert.equal(retry.succeededCount, 1)
  assert.equal(retry.skippedCount, 1)
  assert.equal(retry.failedCount, 0)
  assert.equal(retry.results.find((r) => r.cardId === 'batch-worker-1')?.status, 'skipped', 'already handed-off card must be skipped idempotently')
  assert.equal(retry.results.find((r) => r.cardId === 'batch-chat-3')?.status, 'succeeded')
  assert.equal(retry.snapshot!.cards.find((c) => c.id === 'batch-chat-3')?.bucket, 'done')
  await worker.deactivate()
})

test('plain chat: the same-Agent model with quota left is the first target and relaunches the same Agent on that model', async () => {
  const cli = makeCli([quotaSession()], { catalog: BUCKET_CATALOG })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  const opts = await worker.request('card.quotaSwitchOptions', { id: 'chat-quota-1' })
  assert.deepEqual(opts.targets.map((x) => x.key), ['model:antigravity:claude-opus-5-5', 'model:antigravity:claude-sonnet-5-5', 'agent:claude'])
  assert.equal(opts.targets[0].persistent, undefined)
  const res = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'model:antigravity:claude-opus-5-5' })
  assert.equal(res.ok, true)
  assert.deepEqual(cli.calls.launches[0].slice(0, 8), ['agent', 'launch', '--agent', 'antigravity', '--model', 'claude-opus-5-5', '--effort', 'high'])
  assert.equal(cli.calls.botSets.length, 0)
  await worker.deactivate()
})

test('repro: multi-turn relay with short slash reply (/gemini-web-neon A) must carry session id, prior assistant options, read-back command, and anti-guess guard', async () => {
  const origId = 'aaaa1111-2222-4333-8444-555555555555'
  const botSession: LiveSession = {
    ...BOT_CHAT,
    id: origId,
    isHomeChat: false,
    botName: 'AtlasBot',
    workspace: 'AtlasBot',
    title: '每日多轨目录同步巡检',
    agent: 'antigravity',
    rawState: 'done',
    prompt: '/gemini-web-neon A',
    lastAssistantMessage: '',
    interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
  }
  const transcript = [
    {
      role: 'user' as const,
      text: '严格按 /daily-sync 无人值守模式执行每日目录同步巡检，读取 targets-sample.yaml 并按高优队列推进。'
    },
    { role: 'assistant' as const, text: '已完成 targets-sample.yaml 校验（7 项启用），开始排查新增候选清单。' },
    {
      role: 'assistant' as const,
      text: [
        '查完了！和本地索引库逐一比对后的真实结果：纯新可用候选源只有 2 个：example-dir-a.test、example-dir-b.test。',
        '',
        '接下来你看怎么推进最合适？',
        '1. 先把这 2 个新源（example-dir-a.test、example-dir-b.test）导入默认队列，并调低 6 个旧源日配额。',
        '2. 给 6 个项目跑一轮「垂类竞品现挖扫描」。',
        '3. 跑一次 /manual-check 处理高权人工校验项。',
        '',
        '你想先执行哪几项？（可以直接回数字，比如「1+2」或「先 1」）'
      ].join('\n')
    },
    { role: 'user' as const, text: '/gemini-web-neon A' }
  ]

  const cli = makeCli([botSession], { transcripts: { [origId]: transcript } })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const res = await worker.request('card.resumeWith', {
    id: origId,
    agent: 'claude',
    model: 'claude-model',
    effort: 'high'
  })
  assert.equal(res.ok, true)
  assert.equal(cli.calls.launches.length, 1)
  const promptArg = cli.calls.launches[0].find((a) => a.startsWith('--prompt=')) || ''
  const prompt = promptArg.slice('--prompt='.length)

  assert.ok(prompt.length <= 4200, `relay prompt should stay within CLI budget (got ${prompt.length})`)
  assert.ok(prompt.includes(`orca_session_id:${origId}`), 'relay prompt must include original session id')
  assert.ok(
    prompt.includes(`orca agent read --id orca_session_id:${origId}`),
    'relay prompt must include exact orca agent read command for full context lookup'
  )
  assert.ok(prompt.includes('/daily-sync'), 'relay prompt must include initial core goal')
  assert.ok(prompt.includes('example-dir-a.test'), 'relay prompt must keep prior assistant option 1')
  assert.ok(prompt.includes('垂类竞品现挖扫描'), 'relay prompt must keep prior assistant option 2')
  assert.ok(prompt.includes('/manual-check'), 'relay prompt must keep prior assistant option 3')
  assert.ok(prompt.includes('忽略') || prompt.includes('切模型'), 'relay prompt must clarify host-only /gemini-web-neon prefix')
  assert.ok(prompt.includes('严禁') && (prompt.includes('猜测') || prompt.includes('脑补')), 'relay prompt must enforce anti-guess guard')
  await worker.deactivate()
})

test('repro: card.quotaSwitch refuses unconfirmed silent cross-Agent relay launch on the worker boundary', async () => {
  const cli = makeCli([quotaSession()])
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const unconfirmed = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'agent:claude' })
  assert.equal(unconfirmed.ok, false, 'unconfirmed cross-Agent quotaSwitch must be rejected by worker')
  assert.equal(cli.calls.launches.length, 0, 'unconfirmed cross-Agent quotaSwitch must never launch a new chat')
  await worker.deactivate()
})

test('plain chat multi-turn relay via confirmed quotaSwitch includes session id, prior assistant options, and anti-guess guard', async () => {
  const plainId = '22222222-3333-4444-5555-666666666666'
  const plain = quotaSession({
    id: plainId,
    title: '多轮重构排查',
    prompt: '/gemini-web-neon A',
    lastAssistantMessage: 'Antigravity hit its usage limit.'
  })
  const cli = makeCli([plain], {
    transcripts: {
      [plainId]: [
        { role: 'user', text: '重构缓存层并消除竞态' },
        { role: 'assistant', text: '可选方案：\nOption A: 引入单飞锁\nOption B: 拆分为读写双锁' },
        { role: 'user', text: '/gemini-web-neon A' }
      ]
    }
  })
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const res = await worker.request('card.quotaSwitch', {
    id: plainId,
    key: 'agent:claude',
    confirmedCrossAgent: true
  })
  assert.equal(res.ok, true)
  const promptArg = cli.calls.launches[0].find((a) => a.startsWith('--prompt=')) || ''
  assert.ok(promptArg.includes(`orca_session_id:${plainId}`))
  assert.ok(promptArg.includes(`orca agent read --id orca_session_id:${plainId}`))
  assert.ok(promptArg.includes('Option A: 引入单飞锁'))
  assert.ok(promptArg.includes('Option B: 拆分为读写双锁'))
  assert.ok(promptArg.includes('严禁猜测或擅自扩大范围'))
  await worker.deactivate()
})

test('board.batchRelay root_takeover injects descendant checklist into prompt, converges covered child cards, dismisses system notices without launching, and streams progress', async () => {
  const coord: LiveSession = {
    ...BOT_CHAT,
    id: 'coord-1',
    botName: 'AtlasBot',
    workspace: 'AtlasBot',
    title: '主控编排任务',
    agent: 'antigravity',
    rawState: 'done',
    interruption: { kind: 'quota', label: '配额不足', detail: '403 quota' }
  }
  const child1: LiveSession = quotaSession({
    id: 'child-w-1',
    isSupervisedWorker: true,
    parentSessionId: 'coord-1',
    workspace: 'wt-child-1',
    worktreeId: 'repo::/tmp/wt-child-1',
    title: '子任务 A',
    agent: 'antigravity',
    rawState: 'done',
    interruption: { kind: 'quota', label: '配额不足', detail: '403 quota' }
  })
  const notice: LiveSession = {
    ...BOT_CHAT,
    id: 'notice-home-1',
    isHomeChat: true,
    botName: 'AtlasBot',
    workspace: 'AtlasBot',
    title: 'Side chat failed: 子任务 A',
    promptMailType: 'status',
    prompt: 'Subject: Side chat failed: 子任务 A\nFailed with 403.',
    agent: 'antigravity',
    rawState: 'done',
    interruption: { kind: 'failed', label: '执行失败', detail: 'Side chat failed' }
  }

  const cli = makeCli([coord, child1, notice])
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const res = await worker.request('board.batchRelay', {
    cardIds: ['coord-1'],
    mode: 'relay',
    agent: 'claude',
    model: 'claude-model',
    effort: 'high',
    takeoverDescendantsByRoot: { 'coord-1': ['child-w-1'] },
    dismissSystemNoticeIds: ['notice-home-1'],
    runId: 'run-takeover-1'
  })

  assert.equal(res.ok, true)
  assert.equal(res.succeededCount, 1)
  assert.equal(res.convergedDescendantCount, 1)
  assert.equal(res.dismissedNoticeCount, 1)
  assert.equal(cli.calls.launches.length, 1, 'must launch only the top-level coordinator, never orphan workers or notices')
  const promptArg = cli.calls.launches[0].find((a) => a.startsWith('--prompt=')) || ''
  assert.ok(promptArg.includes('同树中断子任务接管清单'), 'coordinator prompt must include descendant takeover checklist')
  assert.ok(promptArg.includes('orca_session_id:child-w-1'))
  assert.ok(promptArg.includes('--agent claude --model claude-model --effort high'))

  // All three cards (coord, covered child, system notice) are cleanly converged out of Pending into Done!
  const snap = res.snapshot!
  assert.equal(snap.cards.find((c) => c.id === 'coord-1')?.bucket, 'done')
  assert.equal(snap.cards.find((c) => c.id === 'child-w-1')?.bucket, 'done')
  assert.equal(snap.cards.find((c) => c.id === 'notice-home-1')?.bucket, 'done')

  await worker.deactivate()
})

test('board.batchRelay mode=resume continues selected interrupted cards in place on their original model', async () => {
  const s1 = quotaSession({
    id: 'net-1',
    title: '网络中断 1',
    interruption: { kind: 'network', label: '网络中断', detail: 'ECONNRESET' }
  })
  const s2 = quotaSession({
    id: 'net-2',
    title: '网络中断 2',
    interruption: { kind: 'stalled', label: '疑似卡住', detail: 'pending step' }
  })
  const resumedIds: string[] = []
  const cli = makeCli([s1, s2])
  cli.resumeSession = async (s) => {
    resumedIds.push(s.id)
    return { ok: true, via: 'agent_send', message: 'sent' }
  }
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  const res = await worker.request('board.batchRelay', {
    cardIds: ['net-1', 'net-2'],
    mode: 'resume',
    runId: 'run-resume-1'
  })
  assert.equal(res.ok, true)
  assert.equal(res.succeededCount, 2)
  assert.equal(res.failedCount, 0)
  assert.equal(cli.calls.launches.length, 0, 'mode=resume must continue in place without launching new chats')
  assert.deepEqual(resumedIds.sort(), ['net-1', 'net-2'])
  assert.equal(res.results.every((r) => r.route === 'resume'), true)
  await worker.deactivate()
})

test('reused Home Chat clears stale handoff badge after a new healthy turn and stays eligible for subsequent batch relay', async () => {
  const initialHome = quotaSession({
    id: 'chat:home-reuse-1',
    title: 'Home',
    workspace: 'CoordBot',
    isBotChat: true,
    isHomeChat: true,
    botName: 'CoordBot',
    prompt: '第一轮帮我排查构建报错',
    lastAssistantMessage: '配额不足前输出了一半结果',
    updatedAt: 100_000
  })
  const liveList: LiveSession[] = [initialHome]
  const cli = makeCli(liveList)
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })

  // 1. Hand off the interrupted Home Chat -> persists origin baseline fields and shows badge on same turn.
  const firstRelay = await worker.request('card.resumeWith', {
    id: 'chat:home-reuse-1',
    agent: 'claude',
    model: 'claude-model',
    effort: 'high'
  })
  assert.equal(firstRelay.ok, true)
  const stored = worker.host.data().storage['resume-switch-v1'] as {
    handoffs: Record<
      string,
      {
        originUpdatedAt?: number
        originReplyHash?: string
        originRawReplyHash?: string
        originInterruptionSig?: string
        originTurnFingerprint?: string
      }
    >
  }
  const savedHandoff = stored.handoffs['home-reuse-1']
  assert.equal(savedHandoff?.originUpdatedAt, 100_000)
  assert.ok(savedHandoff?.originReplyHash)
  assert.ok(savedHandoff?.originRawReplyHash)
  assert.ok(savedHandoff?.originInterruptionSig?.startsWith('quota|100000|'))
  assert.ok(savedHandoff?.originTurnFingerprint)
  assert.equal(
    firstRelay.snapshot?.cards.find((c) => c.id === 'chat:home-reuse-1')?.handoff?.toAgent,
    'claude'
  )

  // 2. Home Chat later completes a normal healthy new turn -> stale handoff badge is gone!
  liveList[0] = {
    ...initialHome,
    interruption: undefined,
    prompt: '第二轮帮我发布新版本',
    lastAssistantMessage: '新版本已发布并验证通过。',
    updatedAt: 200_000
  }
  const snapAfterHealthy = await worker.request('board.get', { refresh: true })
  const healthyCard = snapAfterHealthy.cards.find((c) => c.id === 'chat:home-reuse-1')!
  assert.equal(healthyCard.bucket, 'review')
  assert.equal(healthyCard.handoff, undefined, 'reused Home Chat must not carry stale handoff badge after new healthy turn')

  // 3. Home Chat later hits a brand-new interruption -> still no stale badge, and batchRelay accepts it instead of skipping!
  liveList[0] = {
    ...liveList[0],
    prompt: '第三轮继续巡检',
    lastAssistantMessage: '第三轮执行中再次触发配额中断',
    updatedAt: 300_000,
    interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached again' }
  }
  const snapAfterSecondQuota = await worker.request('board.get', { refresh: true })
  const secondQuotaCard = snapAfterSecondQuota.cards.find((c) => c.id === 'chat:home-reuse-1')!
  assert.equal(secondQuotaCard.handoff, undefined)

  const batchRes = await worker.request('board.batchRelay', {
    cardIds: ['chat:home-reuse-1'],
    mode: 'relay',
    agent: 'claude',
    model: 'claude-model',
    effort: 'high',
    runId: 'run-reuse-second-quota'
  })
  assert.equal(batchRes.ok, true)
  assert.equal(batchRes.succeededCount, 1)
  assert.equal(batchRes.skippedCount, 0)
  await worker.deactivate()
})
