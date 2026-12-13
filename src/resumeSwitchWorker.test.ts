import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession, ResumeAgentOption } from './protocol'
import type { OrcaCliAdapter } from './orcaCli'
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
}

function makeCli(
  sessions: LiveSession[],
  opts: {
    launch?: OrcaCliAdapter['launchAgentChat']
    sendBotHandoff?: OrcaCliAdapter['sendBotHandoff'] | null
    bots?: string[]
    workerRows?: Awaited<ReturnType<NonNullable<OrcaCliAdapter['listWorkerRows']>>>
  } = {}
): OrcaCliAdapter & { calls: Calls } {
  const calls: Calls = { launches: [], handoffs: [], modelQueries: [] }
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
    async sendReply() {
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
      return { ok: true, agents: CATALOG.map((a) => ({ ...a })) }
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
