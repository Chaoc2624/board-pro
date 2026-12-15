import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession, ResumeAgentOption } from './protocol'
import type { OrcaCliAdapter } from './orcaCli'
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
    bots?: string[]
    workerRows?: Awaited<ReturnType<NonNullable<OrcaCliAdapter['listWorkerRows']>>>
    accounts?: AgentAccountInfo[]
    selectAccount?: OrcaCliAdapter['selectAgentAccount']
    setBotModel?: OrcaCliAdapter['setBotModel']
    catalog?: ResumeAgentOption[]
  } = {}
): OrcaCliAdapter & { calls: Calls } {
  const calls: Calls = { launches: [], handoffs: [], modelQueries: [], selects: [], botSets: [], replies: [] }
  const cli: OrcaCliAdapter & { calls: Calls } = {
    calls,
    async listSessions() {
      return [...sessions]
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
    async listBots() {
      return (opts.bots ?? ['Atlas']).map((name) => ({ id: `bot:${name}`, name }))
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

test('Bot main chat: no switcher route — options and switch are refused with a pointer to the native picker, nothing is launched', async () => {
  const botQuota = { ...BOT_CHAT, id: 'bot-quota', rawState: 'done' as const, interruption: { kind: 'quota' as const, label: '配额不足' }, lastAssistantMessage: 'quota reached' }
  const cli = makeCli([botQuota])
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((c) => c.id === 'bot-quota')?.resumeSwitch, 'native')
  const opts = await worker.request('card.resumeOptions', { id: 'bot-quota' })
  assert.equal(opts.ok, false)
  assert.ok(opts.message?.includes('native chat picker'))
  const res = await worker.request('card.resumeWith', { id: 'bot-quota', agent: 'claude', model: 'claude-model' })
  assert.equal(res.ok, false)
  assert.ok(res.message?.includes('native chat picker'))
  assert.equal(cli.calls.launches.length, 0)
  assert.equal(cli.calls.handoffs.length, 0)
  await worker.deactivate()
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

  const res = await worker.request('card.quotaSwitch', { id: 'chat-quota-1', key: 'agent:claude' })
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

test('quota switch on a Bot main chat: sets the Bot model in place, sends 「继续」 to the same chat, never relays, and tells the owner how to restore', async () => {
  const cli = makeCli([botQuotaSession()], { catalog: BUCKET_CATALOG })
  const worker = await mount(cli)
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.cards.find((c) => c.id === 'bot-quota-1')?.resumeSwitch, 'native')

  const opts = await worker.request('card.quotaSwitchOptions', { id: 'bot-quota-1' })
  assert.equal(opts.ok, true)
  assert.deepEqual(opts.targets.map((x) => x.key), ['model:antigravity:claude-opus-5-5', 'model:antigravity:claude-sonnet-5-5'])
  assert.equal(opts.targets[0].persistent, true)
  assert.equal(opts.targets[0].restoreCommand, 'orca bot set --bot "Atlas" --model gemini-4-neon')
  assert.equal(opts.defaultKey, 'model:antigravity:claude-opus-5-5')

  const res = await worker.request('card.quotaSwitch', { id: 'bot-quota-1', key: 'model:antigravity:claude-opus-5-5' })
  assert.equal(res.ok, true)
  assert.deepEqual(cli.calls.botSets, [{ bot: 'Atlas', model: 'claude-opus-5-5' }])
  assert.equal(cli.calls.replies.length, 1, '「继续」 goes to the original chat')
  assert.equal(cli.calls.launches.length, 0, 'no relay chat is launched')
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

test('Bot main chat with no model bucket info and no spare account: explicit message pointing to the native picker (no relay fallback)', async () => {
  const cli = makeCli([botQuotaSession()])
  const worker = await mount(cli)
  await worker.request('board.get', { refresh: true })
  const opts = await worker.request('card.quotaSwitchOptions', { id: 'bot-quota-1' })
  assert.equal(opts.ok, false)
  assert.ok(/native picker/i.test(opts.message || ''))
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
