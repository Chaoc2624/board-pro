import { assert, test } from 'orca/testing'
import type { LiveSession, ResumeAgentOption } from './protocol'
import {
  buildAgentLaunchArgs,
  buildBotRelayPrompt,
  buildCoordinatorHandoff,
  buildRelayPrompt,
  classifyResumeSwitch,
  enrichNeedsYouRelayPrompt,
  evaluateCoordinatorAvailability,
  extractDispatchIdentity,
  extractTaskText,
  isShortAmbiguousUserReply,
  normalizeResumeSwitchStore,
  parseModelCatalog,
  pickRecommendedAgent,
  quotaForAgent,
  quotaFromRateLimit,
  RELAY_PROMPT_MAX_CHARS,
  RELAY_PROMPT_TARGET_CHARS,
  recordHandoff,
  rememberChoice,
  resolveWorkerIdentity,
  stripHostSlashCommands,
  truncateAssistantTurnForRelay,
  validateSwitchChoice,
  worktreeSelector,
  emptyResumeSwitchStore,
  RESUME_HANDOFF_MAX_ENTRIES
} from './resumeSwitch'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 's-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'repo-1::/tmp/wt',
    workspace: 'feat-x',
    repo: 'r',
    paneKey: 'p',
    title: 't',
    lastAssistantMessage: 'quota reached',
    updatedAt: NOW,
    ...overrides
  }
}

function agentOpt(id: string, over: Partial<ResumeAgentOption> = {}): ResumeAgentOption {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 10, sessionPercent: 10, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: [
      {
        id: `${id}-m1`,
        label: `${id} M1`,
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

const exhausted = (id: string): ResumeAgentOption =>
  agentOpt(id, {
    quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: 26, resetsAt: NOW + HOUR, exhausted: true }
  })

// ── quota ────────────────────────────────────────────────────────────

test('quota: a 100% session window is exhausted with its reset time; unavailable is unknown, never exhausted', () => {
  const full = quotaFromRateLimit(
    { status: 'ok', session: { usedPercent: 100, resetsAt: NOW + HOUR }, weekly: { usedPercent: 26, resetsAt: NOW + 24 * HOUR } },
    NOW
  )
  assert.equal(full.exhausted, true)
  assert.equal(full.resetsAt, NOW + HOUR)
  assert.equal(full.usedPercent, 100)
  assert.equal(full.sessionPercent, 100)
  assert.equal(full.weeklyPercent, 26)

  const partial = quotaFromRateLimit({ status: 'ok', session: { usedPercent: 34 }, weekly: { usedPercent: 5 } }, NOW)
  assert.equal(partial.exhausted, false)
  assert.equal(partial.usedPercent, 34)

  assert.equal(quotaFromRateLimit({ status: 'unavailable' }, NOW).exhausted, false)
  assert.equal(quotaFromRateLimit({ status: 'unavailable' }, NOW).status, 'unknown')
  assert.equal(quotaFromRateLimit(null, NOW).status, 'unknown')
})

test('quota: a 100% window whose reset time has already passed no longer counts as exhausted; weekly 100% does', () => {
  const stale = quotaFromRateLimit({ status: 'ok', session: { usedPercent: 100, resetsAt: NOW - 1000 } }, NOW)
  assert.equal(stale.exhausted, false)
  const weekly = quotaFromRateLimit(
    { status: 'ok', session: { usedPercent: 10 }, weekly: { usedPercent: 100, resetsAt: NOW + 5 * HOUR } },
    NOW
  )
  assert.equal(weekly.exhausted, true)
  assert.equal(weekly.resetsAt, NOW + 5 * HOUR)
})

test('quota: multi-bucket agent is exhausted only when every bucket group is exhausted', () => {
  const partialFull = quotaFromRateLimit(
    {
      status: 'ok',
      session: { usedPercent: 100, resetsAt: NOW + 2 * HOUR },
      weekly: { usedPercent: 23, resetsAt: NOW + 24 * HOUR },
      buckets: [
        { group: 'Gemini Models', name: 'Gemini Models · Five Hour', usedPercent: 8, resetsAt: NOW + 3 * HOUR },
        { group: 'Gemini Models', name: 'Gemini Models · Weekly', usedPercent: 23, resetsAt: NOW + 24 * HOUR },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Five Hour', usedPercent: 100, resetsAt: NOW + 2 * HOUR },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Weekly', usedPercent: 18, resetsAt: NOW + 24 * HOUR }
      ]
    },
    NOW
  )
  assert.equal(partialFull.exhausted, false)
  assert.equal(partialFull.resetsAt, null)

  const allFull = quotaFromRateLimit(
    {
      status: 'ok',
      session: { usedPercent: 100, resetsAt: NOW + 3 * HOUR },
      buckets: [
        { group: 'Gemini Models', name: 'Gemini Models · Five Hour', usedPercent: 100, resetsAt: NOW + 3 * HOUR },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Five Hour', usedPercent: 100, resetsAt: NOW + 2 * HOUR }
      ]
    },
    NOW
  )
  assert.equal(allFull.exhausted, true)
  assert.equal(allFull.resetsAt, NOW + 2 * HOUR)
})

test('quotaForAgent maps agent ids to rateLimits keys and treats unmapped agents (omp) as unknown', () => {
  const limits = {
    claude: { status: 'ok', session: { usedPercent: 34 } },
    antigravity: { status: 'ok', session: { usedPercent: 100, resetsAt: NOW + HOUR } },
    deepseek: { status: 'ok', session: { usedPercent: 5 } }
  }
  assert.equal(quotaForAgent('claude', limits, NOW).usedPercent, 34)
  assert.equal(quotaForAgent('antigravity', limits, NOW).exhausted, true)
  assert.equal(quotaForAgent('dsh', limits, NOW).usedPercent, 5)
  assert.equal(quotaForAgent('omp', limits, NOW).status, 'unknown')
  assert.equal(quotaForAgent('claude', null, NOW).status, 'unknown')
})

// ── catalog ──────────────────────────────────────────────────────────

test('parseModelCatalog keeps CLI-valid efforts only, flags fast/ultracode as native-only and drops duplicates', () => {
  const models = parseModelCatalog([
    {
      id: 'claude-opus-5-5',
      label: 'Opus 5.5',
      isDefault: false,
      efforts: [
        { value: 'low', label: 'Low' },
        { value: 'ultracode', label: 'Ultracode' },
        { value: 'high', label: 'High' }
      ],
      defaultEffort: 'high',
      supportsFastMode: true,
      chatEfforts: [{ value: 'ultracode', label: 'Ultracode' }]
    },
    { id: 'claude-opus-5-5', label: 'dup' },
    { id: 'gemini-pro-orchestrator', label: 'Orchestrator', efforts: [] },
    { id: 'codex/gpt', label: 'GPT', efforts: [{ value: 'low' }], serviceTiers: [{ value: 'priority' }], defaultEffort: 'gone' },
    { label: 'no id' }
  ])
  assert.equal(models.length, 3)
  assert.deepEqual(models[0].efforts.map((e) => e.value), ['low', 'high'])
  assert.equal(models[0].supportsFastMode, true)
  assert.equal(models[0].supportsUltracode, true)
  assert.equal(models[0].defaultEffort, 'high')
  assert.deepEqual(models[1].efforts, [])
  assert.equal(models[1].supportsFastMode, undefined)
  assert.equal(models[2].supportsFastMode, true)
  assert.equal(models[2].defaultEffort, undefined)
  assert.deepEqual(parseModelCatalog(null), [])
})

// ── default pick ─────────────────────────────────────────────────────

test('pickRecommendedAgent: quota interruption on antigravity preselects a different agent that still has quota', () => {
  const agents = [exhausted('antigravity'), agentOpt('claude', { quota: { status: 'ok', usedPercent: 34, sessionPercent: 34, weeklyPercent: 5, resetsAt: null, exhausted: false } }), agentOpt('codex', { quota: { status: 'ok', usedPercent: 80, sessionPercent: 80, weeklyPercent: null, resetsAt: null, exhausted: false } })]
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'antigravity', interruptionKind: 'quota', agents, prefs: { byAgent: {} } }),
    'claude'
  )
  // remembered choice wins when it still qualifies
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'antigravity', interruptionKind: 'quota', agents, prefs: { agent: 'codex', byAgent: {} } }),
    'codex'
  )
  // remembered agent that is exhausted / current is ignored
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'antigravity', interruptionKind: 'quota', agents, prefs: { agent: 'antigravity', byAgent: {} } }),
    'claude'
  )
})

test('pickRecommendedAgent: skips agents without models and unknown-quota agents rank after known ones; non-quota stays on current', () => {
  const broken = agentOpt('dsh', { models: [], modelsError: 'model_catalog_unavailable' })
  const unknown = agentOpt('omp', { quota: { status: 'unknown', usedPercent: null, sessionPercent: null, weeklyPercent: null, resetsAt: null, exhausted: false } })
  const agents = [exhausted('antigravity'), broken, unknown, agentOpt('codex')]
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'antigravity', interruptionKind: 'quota', agents, prefs: { byAgent: {} } }),
    'codex'
  )
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'codex', interruptionKind: 'network', agents, prefs: { byAgent: {} } }),
    'codex'
  )
  assert.equal(
    pickRecommendedAgent({ currentAgent: 'antigravity', interruptionKind: 'quota', agents: [exhausted('antigravity')], prefs: { byAgent: {} } }),
    null
  )
})

// ── validation / launch args ─────────────────────────────────────────

test('validateSwitchChoice enforces model/effort against the catalog, refuses ultracode and exhausted agents', () => {
  const agents = [agentOpt('claude'), exhausted('antigravity')]
  const ok = validateSwitchChoice({ agent: 'claude', model: 'claude-m1', effort: 'low' }, agents)
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.model, 'claude-m1')
    assert.equal(ok.effort, 'low')
    assert.equal(ok.agentName, 'Claude')
  }
  const noModel = validateSwitchChoice({ agent: 'claude' }, agents)
  assert.equal(noModel.ok && noModel.model, undefined)
  const badEffort = validateSwitchChoice({ agent: 'claude', model: 'claude-m1', effort: 'ultracode' }, agents)
  assert.equal(badEffort.ok, false)
  assert.equal(validateSwitchChoice({ agent: 'claude', model: 'nope' }, agents).ok, false)
  assert.equal(validateSwitchChoice({ agent: 'ghost' }, agents).ok, false)
  const full = validateSwitchChoice({ agent: 'antigravity', model: 'antigravity-m1' }, agents)
  assert.equal(full.ok, false)
  if (!full.ok) assert.ok(/quota/i.test(full.message))
})

test('buildAgentLaunchArgs only sends --effort together with --model and never fast / ultracode flags', () => {
  const withModel = buildAgentLaunchArgs({
    agent: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    worktreeId: 'repo-1::/tmp/wt',
    prompt: '-接着做'
  })
  assert.deepEqual(withModel, [
    'agent',
    'launch',
    '--agent',
    'claude',
    '--model',
    'claude-sonnet-5-5',
    '--effort',
    'high',
    '--worktree',
    'id:repo-1::/tmp/wt',
    '--surface',
    'chat',
    '--prompt=-接着做',
    '--json'
  ])
  const effortWithoutModel = buildAgentLaunchArgs({ agent: 'codex', effort: 'high', worktreeId: 'folder:abc', prompt: 'x' })
  assert.equal(effortWithoutModel.includes('--effort'), false)
  assert.equal(effortWithoutModel.includes('--model'), false)
  assert.ok(effortWithoutModel.includes('folder:abc'))
  for (const flag of ['--fast', '--ultracode']) assert.equal(withModel.includes(flag), false)
  assert.equal(worktreeSelector('path:/x'), 'path:/x')
  assert.equal(worktreeSelector('a::/b'), 'id:a::/b')
})

// ── prompts ──────────────────────────────────────────────────────────

test('extractTaskText strips the dispatch preamble and mail envelopes; buildRelayPrompt is hard-capped', () => {
  const dispatched = [
    'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.',
    'Your task ID is: task_abc123',
    '',
    '=== TASK ===',
    '修复登录页的按钮',
    '── From: RUN (status) ──'
  ].join('\n')
  const task = extractTaskText(dispatched)
  assert.equal(task, '修复登录页的按钮')
  assert.equal(extractTaskText('You are working inside Orca only preamble'), '')
  assert.equal(extractTaskText(undefined), '')

  const prompt = buildRelayPrompt({
    workspace: 'feat-x',
    fromAgentLabel: 'Antigravity',
    interruptionLabel: '配额不足',
    task: 'T'.repeat(20000),
    lastReply: 'R'.repeat(20000),
    toLabel: 'Claude · Sonnet 5.5'
  })
  assert.ok(prompt.length <= RELAY_PROMPT_MAX_CHARS)
  assert.ok(prompt.includes('接力会话（Claude · Sonnet 5.5）'))
  assert.ok(prompt.includes('配额不足'))
  assert.ok(prompt.includes('【原任务】'))
  assert.ok(prompt.includes('【原会话最后的进展】'))
})

// ── worker identity + coordinator handoff ────────────────────────────

test('extractDispatchIdentity / resolveWorkerIdentity read the dispatch preamble and worker-list rows', () => {
  const preamble = 'Your task ID is: task_aaaa00000001\n--task-id task_aaaa00000001 --dispatch-id ctx_bbbb00000001'
  assert.deepEqual(extractDispatchIdentity(preamble), { taskId: 'task_aaaa00000001', dispatchId: 'ctx_bbbb00000001' })

  const rows = [
    { dispatchId: 'ctx_old', taskId: 'task_old', terminal: 'structworker_other' },
    { dispatchId: 'ctx_new', taskId: 'task_new', terminal: 'structworker_bbbb0001-0000-4000-8000-000000000001' }
  ]
  assert.deepEqual(
    resolveWorkerIdentity({ sessionId: 'orca_session_id:bbbb0001-0000-4000-8000-000000000001', rows }),
    { taskId: 'task_new', dispatchId: 'ctx_new' }
  )
  assert.deepEqual(
    resolveWorkerIdentity({ sessionId: 'zzz', openDispatchId: 'dispatch:ctx_old', rows }),
    { taskId: 'task_old', dispatchId: 'ctx_old' }
  )
  assert.deepEqual(resolveWorkerIdentity({ sessionId: 'zzz', rows: [], preambleText: preamble }), {
    taskId: 'task_aaaa00000001',
    dispatchId: 'ctx_bbbb00000001'
  })
  assert.equal(resolveWorkerIdentity({ sessionId: 'zzz', rows: [] }), null)
})

test('buildCoordinatorHandoff names dispatch/task/workspace and the exact worker-start --retry-of command', () => {
  const mail = buildCoordinatorHandoff({
    title: '修复登录',
    workspace: 'feat-x',
    worktreeSelector: 'id:r::/tmp/wt',
    identity: { taskId: 'task_1', dispatchId: 'ctx_2' },
    fromAgentLabel: 'Antigravity',
    interruptionLabel: '配额不足',
    agent: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'high',
    summary: 'Claude · Sonnet 5.5 · high'
  })
  assert.ok(
    mail.body.includes(
      'orca orchestration worker-start --task task_1 --retry-of ctx_2 --agent claude --model claude-sonnet-5-5 --effort high'
    )
  )
  assert.ok(mail.body.includes('ctx_2'))
  assert.ok(mail.body.includes('task_1'))
  assert.ok(mail.body.includes('feat-x'))
  assert.ok(mail.body.includes('worker-stop'))
  assert.ok(mail.subject.includes('Claude'))
  const noModel = buildCoordinatorHandoff({
    title: 't',
    workspace: 'w',
    worktreeSelector: 'id:x',
    identity: { taskId: 'task_1', dispatchId: 'ctx_2' },
    fromAgentLabel: 'A',
    agent: 'claude',
    effort: 'high',
    summary: 'Claude'
  })
  assert.equal(noModel.body.includes('--effort'), false)
})

// ── classification ───────────────────────────────────────────────────

test('classifyResumeSwitch: Bot main chat → native, supervised worker → worker (+coordinator), others → relay', () => {
  const bot = session({ id: 'bot-1', isBotChat: true, botName: 'Atlas' })
  const worker = session({ id: 'w-1', isSupervisedWorker: true, parentSessionId: 'chat:BOT-1' })
  const orphanWorker = session({ id: 'w-2', isDispatchedWorkerPrompt: true })
  const ownedWorker = session({ id: 'w-3', isSupervisedWorker: true, ownerBotName: 'Nova' })
  const plain = session({ id: 'c-1' })
  const map = new Map([bot, worker, orphanWorker, ownedWorker, plain].map((s) => [s.id.toLowerCase(), s]))

  assert.deepEqual(classifyResumeSwitch(bot, map), { support: 'native' })
  assert.deepEqual(classifyResumeSwitch(worker, map), { support: 'worker', coordinator: 'Atlas' })
  assert.deepEqual(classifyResumeSwitch(orphanWorker, map), { support: 'worker' })
  assert.deepEqual(classifyResumeSwitch(ownedWorker, map), { support: 'worker', coordinator: 'Nova' })
  assert.deepEqual(classifyResumeSwitch(plain, map), { support: 'relay' })
  // a Bot's child worktree chat (ownerBotName set, isBotChat false) is not a Bot main chat
  const child = session({ id: 'c-2', botName: 'X', ownerBotName: 'X' })
  assert.equal(classifyResumeSwitch(child, map).support, 'relay')
})

// ── persistence ──────────────────────────────────────────────────────

test('resume store: remembers last choice per agent, drops unusable effort, normalizes and caps handoffs', () => {
  let store = emptyResumeSwitchStore()
  store = rememberChoice(store, { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'high' })
  assert.equal(store.prefs.agent, 'claude')
  assert.deepEqual(store.prefs.byAgent.claude, { model: 'claude-sonnet-5-5', effort: 'high' })
  store = rememberChoice(store, { agent: 'codex', effort: 'high' })
  assert.deepEqual(store.prefs.byAgent.codex, {})
  assert.deepEqual(store.prefs.byAgent.claude, { model: 'claude-sonnet-5-5', effort: 'high' })

  const normalized = normalizeResumeSwitchStore(JSON.parse(JSON.stringify(store)))
  assert.equal(normalized.prefs.agent, 'codex')
  assert.deepEqual(normalizeResumeSwitchStore('garbage'), emptyResumeSwitchStore())
  assert.deepEqual(normalizeResumeSwitchStore({ handoffs: { x: { toAgent: 1 } } }).handoffs, {})

  let big = emptyResumeSwitchStore()
  for (let i = 0; i < RESUME_HANDOFF_MAX_ENTRIES + 15; i += 1) {
    big = recordHandoff(big, `chat:S-${i}`, { toAgent: 'claude', toAgentLabel: 'Claude', at: i })
  }
  assert.equal(Object.keys(big.handoffs).length, RESUME_HANDOFF_MAX_ENTRIES)
  assert.ok(big.handoffs['s-' + (RESUME_HANDOFF_MAX_ENTRIES + 14)])
  assert.equal(big.handoffs['s-0'], undefined)

  // Origin turn baseline fields round-trip cleanly while legacy records remain backward-compatible.
  const withBaseline = recordHandoff(emptyResumeSwitchStore(), 'chat:HOME-1', {
    toAgent: 'claude',
    toAgentLabel: 'Claude',
    route: 'relay',
    newSessionId: 'chat:new-1',
    at: 50_000,
    originUpdatedAt: 49_000,
    originReplyHash: 'norm-h1',
    originRawReplyHash: 'raw-h1',
    originInterruptionSig: 'quota|49000|norm-h1',
    originTurnFingerprint: 'p:fp-1'
  })
  const withLegacy = recordHandoff(withBaseline, 'chat:LEGACY-1', {
    toAgent: 'codex',
    toAgentLabel: 'Codex',
    route: 'relay',
    at: 40_000
  })
  const reloaded = normalizeResumeSwitchStore(JSON.parse(JSON.stringify(withLegacy)))
  assert.deepEqual(reloaded.handoffs['home-1'], {
    toAgent: 'claude',
    toAgentLabel: 'Claude',
    route: 'relay',
    newSessionId: 'chat:new-1',
    at: 50_000,
    originUpdatedAt: 49_000,
    originReplyHash: 'norm-h1',
    originRawReplyHash: 'raw-h1',
    originInterruptionSig: 'quota|49000|norm-h1',
    originTurnFingerprint: 'p:fp-1'
  })
  assert.equal(reloaded.handoffs['legacy-1']?.originUpdatedAt, undefined)
  assert.equal(reloaded.handoffs['legacy-1']?.originReplyHash, undefined)
})

// ── coordinator availability & Bot relay prompt ──────────────────────

test('evaluateCoordinatorAvailability detects interrupted coordinator and same-exhausted-agent deadlock', () => {
  const interruptedCoord = session({
    id: 'chat:bot-coord',
    agent: 'qoder-cn',
    isBotChat: true,
    isHomeChat: true,
    botName: 'AtlasBot',
    rawState: 'done',
    interruption: { kind: 'failed', label: '执行失败', detail: '403 {"pricingUrl":"https://qoder.com/pricing"}' }
  })
  const worker = session({
    id: 'chat:w-1',
    agent: 'qoder-cn',
    isSupervisedWorker: true,
    parentSessionId: 'chat:bot-coord',
    interruption: { kind: 'quota', label: '配额不足' }
  })
  const rInterrupted = evaluateCoordinatorAvailability({
    session: worker,
    coordinatorName: 'AtlasBot',
    liveSessions: [interruptedCoord, worker]
  })
  assert.deepEqual(rInterrupted, {
    available: false,
    reasonCode: 'coordinator_interrupted',
    coordinatorName: 'AtlasBot',
    coordinatorAgent: 'qoder-cn'
  })

  // Coordinator has no interruption of its own, matched via Home Chat fallback, but shares exhausted agent with Worker
  const idleHomeCoord = session({
    id: 'chat:bot-home',
    agent: 'qoder-cn',
    isBotChat: true,
    isHomeChat: true,
    botName: 'AtlasBot',
    rawState: 'done'
  })
  const workerNoParent = session({
    id: 'chat:w-2',
    agent: 'qoder-cn',
    isSupervisedWorker: true,
    interruption: { kind: 'failed', label: '执行失败', detail: '403 {"pricingUrl":"https://qoder.com/pricing"}' }
  })
  const rSameAgent = evaluateCoordinatorAvailability({
    session: workerNoParent,
    coordinatorName: 'atlasbot',
    liveSessions: [idleHomeCoord, workerNoParent]
  })
  assert.deepEqual(rSameAgent, {
    available: false,
    reasonCode: 'coordinator_same_exhausted_agent',
    coordinatorName: 'atlasbot',
    coordinatorAgent: 'qoder-cn'
  })

  // Missing coordinator session still checks bot catalog default agent against exhausted set
  const rCatalogExhausted = evaluateCoordinatorAvailability({
    session: workerNoParent,
    coordinatorName: 'AtlasBot',
    liveSessions: [workerNoParent],
    bots: [{ name: 'AtlasBot', agent: 'qoder-cn' }]
  })
  assert.deepEqual(rCatalogExhausted, {
    available: false,
    reasonCode: 'coordinator_same_exhausted_agent',
    coordinatorName: 'AtlasBot',
    coordinatorAgent: 'qoder-cn'
  })

  // Actively working coordinator stays available even if agent appears in exhausted set
  const workingCoord = session({
    id: 'chat:bot-working',
    agent: 'qoder-cn',
    isBotChat: true,
    isHomeChat: true,
    botName: 'AtlasBot',
    rawState: 'working'
  })
  const rWorking = evaluateCoordinatorAvailability({
    session: session({ id: 'chat:w-3', agent: 'qoder-cn', promptMailFromSessionId: 'orca_session_id:bot-working', interruption: { kind: 'quota', label: '配额不足' } }),
    coordinatorName: 'AtlasBot',
    liveSessions: [workingCoord]
  })
  assert.deepEqual(rWorking, {
    available: true,
    coordinatorName: 'AtlasBot',
    coordinatorSessionId: 'chat:bot-working'
  })

  // Healthy coordinator on a different agent is available
  const healthyCoord = session({
    id: 'chat:bot-healthy',
    agent: 'antigravity',
    isBotChat: true,
    isHomeChat: true,
    botName: 'AtlasBot',
    rawState: 'done'
  })
  const rHealthy = evaluateCoordinatorAvailability({
    session: workerNoParent,
    coordinatorName: 'AtlasBot',
    liveSessions: [healthyCoord, workerNoParent]
  })
  assert.deepEqual(rHealthy, {
    available: true,
    coordinatorName: 'AtlasBot',
    coordinatorSessionId: 'chat:bot-healthy'
  })

  // Healthy antigravity coordinator (01:44) must NOT be falsely killed by an earlier (01:03) antigravity quota card
  const olderAgQuotaCard = session({
    id: 'chat:old-ag-quota',
    agent: 'antigravity',
    isBotChat: true,
    botName: 'AtlasBot',
    rawState: 'done',
    updatedAt: NOW - 41 * 60 * 1000,
    interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
  })
  const recentHealthyAgCoord = session({
    id: 'chat:healthy-ag-coord',
    agent: 'antigravity',
    isBotChat: true,
    isHomeChat: true,
    botName: 'AtlasBot',
    rawState: 'done',
    updatedAt: NOW - 2 * 60 * 1000
  })
  const failedWorkerUnderHealthyCoord = session({
    id: 'chat:w-other',
    agent: 'qoder-cn',
    isSupervisedWorker: true,
    parentSessionId: 'chat:healthy-ag-coord',
    updatedAt: NOW - 60_000,
    interruption: { kind: 'quota', label: '配额不足' }
  })
  const rCoordNotCrossKilled = evaluateCoordinatorAvailability({
    session: failedWorkerUnderHealthyCoord,
    coordinatorName: 'AtlasBot',
    liveSessions: [olderAgQuotaCard, recentHealthyAgCoord, failedWorkerUnderHealthyCoord],
    now: NOW
  })
  assert.deepEqual(rCoordNotCrossKilled, {
    available: true,
    coordinatorName: 'AtlasBot',
    coordinatorSessionId: 'chat:healthy-ag-coord'
  })
})

test('buildBotRelayPrompt skips Side chat failed system notices and uses the latest valid transcript user prompt', () => {
  const prompt = buildBotRelayPrompt({
    botName: 'DocsBot',
    topic: '发布前文档核对',
    fromAgentLabel: 'Qoder',
    interruptionLabel: '配额不足',
    latestPrompt: [
      '──── From: ORCA_SESSION_ID:1111 (orca_session_id:1111) (status) ────',
      'Subject: Side chat failed: 同步文档',
      'A turn in "同步文档" failed with 403.'
    ].join('\n'),
    transcriptUserMessages: [
      '第一条旧消息',
      '请核对 README 与发布清单，补齐缺失的配置说明',
      'Subject: Side chat failed: 另一个侧聊'
    ],
    lastReply: '已核对 README 前两节，待补齐配置说明。',
    toLabel: 'Antigravity · Gemini 4 Neon'
  })
  assert.ok(prompt.length <= RELAY_PROMPT_MAX_CHARS)
  assert.ok(prompt.includes('DocsBot'))
  assert.ok(prompt.includes('发布前文档核对'))
  assert.ok(prompt.includes('Antigravity · Gemini 4 Neon'))
  assert.ok(prompt.includes('请核对 README 与发布清单，补齐缺失的配置说明'))
  assert.equal(prompt.includes('Side chat failed'), false)
  assert.ok(prompt.includes('已核对 README 前两节'))

  const direct = buildBotRelayPrompt({
    botName: 'DocsBot',
    topic: '日常巡检',
    fromAgentLabel: 'Qoder',
    latestPrompt: '帮我检查昨天的构建日志',
    transcriptUserMessages: ['更早的问题'],
    lastReply: '',
    toLabel: 'Claude'
  })
  assert.ok(direct.includes('帮我检查昨天的构建日志'))
  assert.equal(direct.includes('更早的问题'), false)
})

test('stripHostSlashCommands strips host-only model-switch commands while keeping task skills; isShortAmbiguousUserReply detects short references', () => {
  assert.deepEqual(stripHostSlashCommands('/gemini-web-neon A'), {
    raw: '/gemini-web-neon A',
    strippedCommands: ['/gemini-web-neon'],
    effectiveText: 'A'
  })
  assert.deepEqual(stripHostSlashCommands('/gemini-web-hydrogen /gemini-mcp 1+2'), {
    raw: '/gemini-web-hydrogen /gemini-mcp 1+2',
    strippedCommands: ['/gemini-web-hydrogen', '/gemini-mcp'],
    effectiveText: '1+2'
  })
  assert.deepEqual(stripHostSlashCommands('/daily-sync 跑巡检'), {
    raw: '/daily-sync 跑巡检',
    strippedCommands: [],
    effectiveText: '/daily-sync 跑巡检'
  })

  for (const short of ['A', 'B', '1', '1+2', '先 1', '选 A', '继续', '可以', '按你说的办', 'ok', 'go ahead']) {
    assert.equal(isShortAmbiguousUserReply(short), true, `expected ambiguous: ${short}`)
  }
  for (const full of ['修复 src/worker.ts 中的登录按钮样式并补单测', '/daily-sync 执行每日巡检任务']) {
    assert.equal(isShortAmbiguousUserReply(full), false, `expected explicit: ${full}`)
  }
})

test('buildRelayPrompt preserves initial goal, trailing options in oversized assistant turns, session id, read-back command, and anti-guess guard within 4200 chars', () => {
  const longMiddle = '背景排查日志行。'.repeat(400)
  const optionsTail = [
    '结论：接下来请选择方案：',
    'A. 只修复单测与文档',
    'B. 同时升级配额与接力提示词',
    'C. 暂缓上线先观察'
  ].join('\n')
  const prompt = buildRelayPrompt({
    workspace: 'feat-relay',
    fromAgentLabel: 'Antigravity',
    interruptionLabel: '配额不足',
    interruptionDetail: 'Antigravity hit its usage limit.',
    sessionId: 'chat:11111111-2222-3333-4444-555555555555',
    sessionTitle: '修复接力上下文',
    task: '/gemini-web-neon A',
    lastReply: 'Antigravity hit its usage limit.',
    toLabel: 'Claude · Opus 5.5 · high',
    transcript: [
      { role: 'user', text: '排查接力会话丢失上下文问题并设计修复方案' },
      { role: 'assistant', text: '进度 1：读取源码中。' },
      { role: 'user', text: '继续查 worker.ts' },
      { role: 'assistant', text: '进度 2：已定位 executeResumeSwitchLaunch。' },
      { role: 'assistant', text: '进度 3：检查 quotaSwitcher。' },
      { role: 'assistant', text: '进度 4：核对单测。' },
      { role: 'assistant', text: `${longMiddle}\n\n${optionsTail}` },
      { role: 'assistant', text: 'Antigravity hit its usage limit.' },
      { role: 'user', text: '/gemini-web-neon A' }
    ]
  })
  assert.ok(prompt.length <= RELAY_PROMPT_TARGET_CHARS, `expected <= ${RELAY_PROMPT_TARGET_CHARS}, got ${prompt.length}`)
  assert.ok(prompt.includes('orca_session_id:11111111-2222-3333-4444-555555555555'))
  assert.ok(prompt.includes('orca agent read --id orca_session_id:11111111-2222-3333-4444-555555555555'))
  assert.ok(prompt.includes('【初始核心目标】'))
  assert.ok(prompt.includes('排查接力会话丢失上下文问题'))
  assert.ok(prompt.includes('A. 只修复单测与文档'))
  assert.ok(prompt.includes('B. 同时升级配额与接力提示词'))
  assert.ok(prompt.includes('C. 暂缓上线先观察'))
  assert.ok(prompt.includes('/gemini-web-neon'))
  assert.ok(prompt.includes('严禁猜测或擅自扩大范围'))
  assert.ok(prompt.includes('【接力执行与防漂移规则】'))
  assert.ok(truncateAssistantTurnForRelay(`${longMiddle}\n\n${optionsTail}`, 500).includes('C. 暂缓上线先观察'))
})

test('enrichNeedsYouRelayPrompt attaches origin session id, transcript excerpt, read-back command, and anti-guess guard without exceeding budget', () => {
  const enriched = enrichNeedsYouRelayPrompt('基础 Needs you 接力提示', {
    sessionId: 'bbbb1111-2222-4333-8444-555555555555',
    sessionTitle: '模板密度诊断',
    transcript: [
      { role: 'user', text: '诊断模板文字密集问题' },
      { role: 'assistant', text: '方案 A：改规则门禁；方案 B：改看板布局。' }
    ]
  })
  assert.ok(enriched.length <= RELAY_PROMPT_TARGET_CHARS)
  assert.ok(enriched.includes('基础 Needs you 接力提示'))
  assert.ok(enriched.includes('orca_session_id:bbbb1111-2222-4333-8444-555555555555'))
  assert.ok(enriched.includes('orca agent read --id orca_session_id:bbbb1111-2222-4333-8444-555555555555'))
  assert.ok(enriched.includes('方案 A：改规则门禁'))
  assert.ok(enriched.includes('严禁猜测或擅自扩大范围'))
})
