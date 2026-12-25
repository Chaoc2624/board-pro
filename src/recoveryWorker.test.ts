// End-to-end recovery through the mounted worker. The Orca CLI is fully faked: no quota, no real chat is touched.
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildCollectedWorldFacts, detectSessionInterruption, type OrcaCliAdapter } from './orcaCli'
import type { LiveSession, ResumeAgentOption } from './protocol'
import { RECOVERY_STORE_KEY, type RecoveryFailureFacts, type RecoveryStore } from './recovery'
import * as workerModule from './worker'

afterEach(() => workerModule.__setCliAdapterForTests(null))

const HOUR = 3_600_000
const agents = (claudeExhausted = false): ResumeAgentOption[] => [
  {
    id: 'antigravity', name: 'Antigravity', isCurrent: false,
    quota: { status: 'unknown', usedPercent: null, sessionPercent: null, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: [{ id: 'gemini-4-neon', label: 'Neon', isDefault: true, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' }]
  },
  {
    id: 'claude', name: 'Claude', isCurrent: false,
    quota: { status: 'ok', usedPercent: claudeExhausted ? 100 : 30, sessionPercent: 30, weeklyPercent: null, resetsAt: null, exhausted: claudeExhausted },
    models: [{ id: 'claude-opus-5-6', label: 'Opus', isDefault: true, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' }]
  }
]

function chat(id: string, over: Partial<LiveSession> = {}): LiveSession {
  return {
    id, kind: 'chat', agent: 'antigravity', rawState: 'done', worktreeId: `bot:${id}`, workspace: '分析助手', repo: 'Bots',
    paneKey: '', title: `任务 ${id}`, prompt: `把 ${id} 做完`, lastAssistantMessage: '', updatedAt: Date.now() - 10 * 60_000,
    isBotChat: true, botName: '分析助手',
    interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' },
    ...over
  }
}

function failure(s: LiveSession, over: Partial<RecoveryFailureFacts> = {}): RecoveryFailureFacts {
  return {
    turnItemId: `turn-${s.id}`, failedAt: s.updatedAt, resetsAt: Math.floor(Date.now() / HOUR) * HOUR + 3 * HOUR,
    taskText: s.prompt ?? '', supersession: { verdict: 'clear', reason: 'none' }, ...over
  }
}

function setup(sessions: LiveSession[], opts: {
  failures?: Record<string, Partial<RecoveryFailureFacts>>
  store?: Partial<RecoveryStore> | null
  claudeExhausted?: boolean
  accounts?: boolean
  children?: Record<string, string>
  titles?: Record<string, unknown>
} = {}) {
  const sent: { id: string; text: string }[] = []
  const launches: string[][] = []
  const selects: string[] = []
  const cli = {
    async listSessionsWithMeta() {
      const at = Date.now()
      const facts = buildCollectedWorldFacts({ capturedAt: at, partialSnapshot: false, sessions })
      for (const [child, parent] of Object.entries(opts.children ?? {})) {
        facts.crossBotEdges.push({
          id: `msg_${child}`, sourceSessionId: parent, targetSessionId: child, purpose: 'handoff', rootKey: null, depth: 1,
          answersRequest: null, hasReply: true, repliedAt: at - 9 * 60_000, endedAt: null, createdAt: at - 20 * 60_000, lastAt: at - 20 * 60_000
        })
      }
      return { sessions, partialSnapshot: false, capturedAt: at, facts }
    },
    async listNeedsYouItems() { return [] },
    async answerNeedsYouItem() { return { ok: true } },
    async focusSession() { return { ok: true } },
    async focusBotChat() { return { ok: true } },
    async focusNativeChatTab() { return { ok: true } },
    async sendReply(s: LiveSession, text: string) { sent.push({ id: s.id, text }); return { ok: true } },
    async readLatestReply() { return { ok: true, text: '' } },
    async listResumeAgents() { return { ok: true, agents: agents(opts.claudeExhausted), stale: false } },
    async listAgentAccounts() {
      return opts.accounts
        ? [{ agent: 'antigravity', currentId: 'acct-a', identities: [{ id: 'acct-a', label: 'A' }, { id: 'acct-b', label: 'B' }] }]
        : []
    },
    async selectAgentAccount(_a: string, id: string) { selects.push(id); return { ok: true } },
    async launchAgentChat(args: string[]) { launches.push(args); return { ok: true, sessionId: `relay-${launches.length}` } },
    async readRecoveryFacts(reqs: readonly { sessionId: string }[]) {
      const out = new Map<string, RecoveryFailureFacts>()
      for (const r of reqs) {
        const s = sessions.find((x) => x.id === r.sessionId)
        if (s?.interruption) out.set(s.id, failure(s, opts.failures?.[s.id]))
      }
      return out
    }
  } as unknown as OrcaCliAdapter
  workerModule.__setCliAdapterForTests(cli)
  const store = opts.store === null ? undefined : { version: 1, activatedAt: 1, lastActionAt: 0, incidents: {}, attempts: {}, ...opts.store }
  const host = mockHost({
    storage: {
      // An initialised ledger: a brand-new one marks every existing chat as done.
      'triage-ledger-v3': { version: 3, bootstrapped: true, sessionIntents: {}, decisionIntents: {} },
      ...(opts.titles ? { 'title-ledger-v1': JSON.parse(JSON.stringify({ version: 1, records: opts.titles })) } : {}),
      ...(store ? { [RECOVERY_STORE_KEY]: JSON.parse(JSON.stringify(store)) } : {})
    }
  })
  return { sent, launches, selects, host }
}

const settle = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function mount(ctx: ReturnType<typeof setup>) {
  const worker = await mountWorker(workerModule, { host: ctx.host })
  const refresh = async () => {
    const snap = (await worker.request('board.get', { refresh: true, track: 'slow' })) as any
    await settle()
    return snap
  }
  return { worker, refresh }
}

test('auto switch: one relay per pass, same allowed target, never the same task twice', async () => {
  const ctx = setup([chat('a'), chat('b')])
  const { refresh } = await mount(ctx)
  await refresh()
  await refresh()
  await refresh()
  await refresh()
  assert.equal(ctx.launches.length, 1, 'the second chat waits for the action gap')
  const args = ctx.launches[0].join(' ')
  assert.ok(args.includes('claude') && args.includes('claude-opus-5-6'))
  assert.deepEqual(ctx.selects, [], 'never switches the host-wide account on its own')
  assert.deepEqual(ctx.sent, [])
})

test('first activation wakes nothing that failed before it', async () => {
  const ctx = setup([chat('old')], { store: null })
  const { refresh } = await mount(ctx)
  await refresh()
  await refresh()
  const snap = await refresh()
  assert.equal(ctx.launches.length + ctx.sent.length, 0)
  assert.equal(snap.cards.filter((c: any) => c.bucket === 'review').length, 1, 'it stays visible for the owner')
})

test('no quota anywhere: one card for the cause, nothing launched', async () => {
  const ctx = setup([chat('a'), chat('b'), chat('c')], { claudeExhausted: true })
  const { refresh } = await mount(ctx)
  await refresh()
  await refresh()
  const snap = await refresh()
  assert.equal(ctx.launches.length, 0)
  const pending = snap.cards.filter((c: any) => c.bucket === 'review')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].incidentMembers.length, 2)
  assert.equal(snap.counts.review, 1)
})

test('withdrawn task: no error, no buttons, no wake-up, not even by hand', async () => {
  const child = chat('child', { prompt: '──── From: X (orca_session_id:parent) (handoff) ────\nSubject: 修选区\n正文' })
  const ctx = setup([chat('parent', { interruption: undefined, lastAssistantMessage: '已改派' }), child], {
    children: { child: 'parent' },
    failures: { child: { supersession: { verdict: 'superseded', reason: 'withdrawn' } } }
  })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const snap = await refresh()
  const all = [...snap.cards, ...(snap.foldedFailureCards ?? [])]
  assert.equal(all.some((c: any) => c.id === 'child' && c.interruption), false)
  assert.equal(snap.cards.some((c: any) => c.id === 'child' && c.bucket === 'review'), false)
  const res = (await worker.request('card.resume', { id: 'child' })) as any
  assert.equal(res.ok, false)
  assert.equal(ctx.launches.length + ctx.sent.length, 0)
})

test('failed subtask is recovered automatically, reports to its parent and never gets its own Pending card', async () => {
  const child = chat('child', { prompt: '──── From: X (orca_session_id:parent) (handoff) ────\nSubject: 修选区\n正文', botName: '执行助手' })
  const parent = chat('parent', { interruption: undefined, rawState: 'working' })
  const ctx = setup([parent, child], { children: { child: 'parent' }, failures: { child: { requestMessageId: 'msg_1' } } })
  const { refresh } = await mount(ctx)
  const snap = await refresh()
  assert.equal(snap.cards.some((c: any) => c.id === 'child' && c.bucket === 'review'), false)
  await refresh()
  await refresh()
  assert.equal(ctx.launches.length, 1)
  const prompt = ctx.launches[0].join('\n')
  assert.ok(prompt.includes('--chat parent') && prompt.includes('msg_1'))
  assert.ok(ctx.launches[0].every((a) => a.length <= 4096))
})

test('cannot tell whether a subtask was reassigned: not woken, the parent asks once', async () => {
  const child = chat('child', { prompt: '──── From: X (orca_session_id:parent) (handoff) ────\nSubject: 修选区\n正文' })
  const parent = chat('parent', { interruption: undefined, lastAssistantMessage: '先做别的', updatedAt: Date.now() - 20 * 60_000 })
  const ctx = setup([parent, child], {
    children: { child: 'parent' },
    failures: { child: { supersession: { verdict: 'unknown', reason: 'parent_started_other_work' } } }
  })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  let snap = await refresh()
  assert.equal(ctx.launches.length + ctx.sent.length, 0)
  const pending = snap.cards.filter((c: any) => c.bucket === 'review')
  assert.deepEqual(pending.map((c: any) => c.id), ['parent'])
  assert.deepEqual(pending[0].interruptedChildRefs.map((r: any) => r.sessionId), ['child'])
  await worker.request('card.complete', { id: 'parent' })
  snap = await refresh()
  assert.equal(snap.cards.some((c: any) => c.id === 'parent' && c.bucket === 'review'), false, 'closed once stays closed')
})

test('manual continue carries each interrupted task and covers every chat of the same cause once', async () => {
  const ctx = setup([chat('a'), chat('b')], { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const res = (await worker.request('card.resume', { id: 'a' })) as any
  assert.equal(res.ok, true)
  assert.deepEqual(ctx.sent.map((s) => s.id).sort(), ['a', 'b'])
  for (const s of ctx.sent) {
    assert.ok(s.text.includes(`把 ${s.id} 做完`), 'the prompt names the interrupted task')
    assert.notEqual(s.text.trim(), '继续')
  }
})

test('account switch: Orca continues the chats itself, so nothing is sent on top', async () => {
  const ctx = setup([chat('a'), chat('b')], { claudeExhausted: true, accounts: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const res = (await worker.request('card.quotaSwitch', { id: 'a', key: 'account:antigravity:acct-b' })) as any
  assert.equal(res.ok, true, res.message)
  await refresh()
  assert.deepEqual(ctx.selects, ['acct-b'])
  assert.deepEqual(ctx.sent, [])
  assert.equal(ctx.launches.length, 0)
})

test('already continued by Orca: a second continue is refused', async () => {
  const ctx = setup([chat('a')], { claudeExhausted: true, failures: { a: { nativeContinuedAt: Date.now() - 1000 } } })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const res = (await worker.request('card.resume', { id: 'a' })) as any
  assert.equal(res.ok, false)
  assert.deepEqual(ctx.sent, [])
})

test('seen once is seen: a later failure of the same cause does not light the dot again', async () => {
  const sessions = [chat('a')]
  const ctx = setup(sessions, { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  await refresh()
  assert.equal((await refresh()).counts.reviewUnread, 1)
  await worker.request('card.markRead', { id: 'a' })
  sessions.push(chat('b', { updatedAt: Date.now() - 5 * 60_000 }))
  await refresh()
  const snap = await refresh()
  assert.equal(snap.counts.review, 1)
  assert.equal(snap.counts.reviewUnread, 0)
})

test('clearing a same-cause card clears every chat it stands for', async () => {
  const ctx = setup([chat('a'), chat('b')], { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  await refresh()
  let snap = await refresh()
  const lead = snap.cards.find((c: any) => c.bucket === 'review')
  await worker.request('board.clearNonBlocking', { sessionIds: [lead.id] })
  snap = await refresh()
  assert.equal(snap.counts.review, 0)
})

test('manual and automatic recovery never overlap: a second click while one runs sends nothing', async () => {
  const ctx = setup([chat('a')], { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const both = (await Promise.all([worker.request('card.resume', { id: 'a' }), worker.request('card.resume', { id: 'a' })])) as any[]
  assert.deepEqual(both.map((r) => r.ok).sort(), [false, true])
  assert.equal(ctx.sent.length, 1)
})

test('a side chat reused for a new request is titled by that request, not by its first task', async () => {
  const child = chat('child', {
    title: 'AcmeApp 流年时间尺流光抖动修复',
    prompt: '──── From: X (orca_session_id:gone) (handoff) ────\nSubject: AcmeApp 修复米色区块文字选区看不见\n正文'
  })
  const ctx = setup([child], {
    claudeExhausted: true,
    titles: { child: { title: 'AcmeApp 流年时间尺流光抖动修复', turnCount: 0, updatedAt: 1, settled: true } }
  })
  const { refresh } = await mount(ctx)
  await refresh()
  const snap = await refresh()
  const all = [...snap.cards, ...(snap.foldedFailureCards ?? [])]
  assert.equal(all.find((c: any) => c.id === 'child').title, 'AcmeApp 修复米色区块文字选区看不见')
})

test('failures are classified by Orca error type first; 5xx counts as a network failure', () => {
  const base = { rawState: 'done' as const, updatedAt: Date.now(), dbTurnOutcome: 'failure' }
  const kind = (statusErrorText: string, statusFailureKind?: string) =>
    detectSessionInterruption({ ...base, statusErrorText, statusFailureKind })?.kind
  assert.equal(kind('stopped', 'usageLimitReached'), 'quota')
  assert.equal(kind("Antigravity couldn't reach Google to verify your sign-in.", 'antigravityAuthUnreachable'), 'network')
  assert.equal(kind('API Error: 502 Claude Code: upstream'), 'network')
  assert.equal(kind('API Error: 400 bad input'), 'failed')
})

test('repeated card.resumeWith on the same source session is idempotent and never spawns duplicate relays', async () => {
  const parent = chat('parent-25bdeda0', {
    title: '派Claude Worker齐修6个核心站',
    activeChildCount: 2
  })
  const runningChild = {
    ...chat('child-running', {
      rawState: 'working',
      interruption: undefined,
      parentSessionId: 'parent-25bdeda0',
      title: '运行中的子 Worker'
    })
  }
  const ctx = setup([parent, runningChild], { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()

  const first = (await worker.request('card.resumeWith', {
    id: 'parent-25bdeda0',
    agent: 'antigravity',
    model: 'gemini-4-neon',
    effort: 'high'
  })) as any
  assert.equal(first.ok, true, first.message)
  assert.equal(ctx.launches.length, 1)
  const firstRelayId = first.newSessionId
  assert.ok(firstRelayId)

  // Parent card in snapshot immediately clears stale interruption while keeping handoff metadata.
  const parentAfterFirst = first.snapshot?.cards?.find((c: any) => c.id === 'parent-25bdeda0')
  assert.ok(parentAfterFirst?.handoff?.newSessionId === firstRelayId)
  assert.equal(parentAfterFirst?.interruption, undefined)

  // Clicking relay a second time right away (or after a poll refresh) must reuse the existing relay, never launch a second one.
  await refresh()
  const second = (await worker.request('card.resumeWith', {
    id: 'parent-25bdeda0',
    agent: 'antigravity',
    model: 'gemini-4-neon',
    effort: 'high'
  })) as any
  assert.equal(second.ok, true, second.message)
  assert.equal(second.newSessionId, firstRelayId)
  assert.equal(ctx.launches.length, 1, 'must NEVER launch a second duplicate relay session for the same source session')
})

test('repeated card.resume within settle window is idempotent and never sends duplicate continue messages', async () => {
  const ctx = setup([chat('a')], { claudeExhausted: true })
  const { worker, refresh } = await mount(ctx)
  await refresh()
  const first = (await worker.request('card.resume', { id: 'a' })) as any
  assert.equal(first.ok, true, first.message)
  assert.equal(ctx.sent.length, 1)
  const second = (await worker.request('card.resume', { id: 'a' })) as any
  assert.equal(second.ok, true, second.message)
  assert.equal(ctx.sent.length, 1, 'must not send a duplicate continue message right after resuming')
})
