import { assert, test } from 'orca/testing'
import {
  ACTION_GAP_MS,
  CONTINUE_PROMPT_MARK,
  DEFAULT_RECOVERY_ALLOWLIST,
  MAX_ACTIONS_PER_HOUR,
  MAX_AUTO_SWITCHES,
  MAX_FAILURE_AGE_MS,
  NATIVE_GRACE_MS,
  NETWORK_BACKOFF_MS,
  RESET_MARGIN_MS,
  ACTION_SETTLE_MS,
  buildContinuePrompt,
  emptyRecoveryStore,
  isBareContinueText,
  normalizeRecoveryStore,
  parseRecoveryAllowlist,
  planRecovery,
  recordAttemptResult,
  recordAttemptStart,
  type PlanRecoveryInput,
  type RecoveryCandidate,
  type RecoveryStore,
  type RecoveryTargetState
} from './recovery'
import { isNonOwnerTurnPrompt } from './titler'

const T0 = 1_800_000_000_000
const RESET = T0 + 3 * 3_600_000
const ALLOW = parseRecoveryAllowlist(DEFAULT_RECOVERY_ALLOWLIST)
const claudeFree: RecoveryTargetState = {
  agent: 'claude', known: true, exhausted: false, usedPercent: 30, models: ['claude-opus-5-6']
}
const agyUnknown: RecoveryTargetState = {
  agent: 'antigravity', known: false, exhausted: false, usedPercent: null, models: ['gemini-4-neon']
}
const claudeFull: RecoveryTargetState = { ...claudeFree, exhausted: true, usedPercent: 100 }

function cand(id: string, over: Partial<Omit<RecoveryCandidate, 'facts'>> & { facts?: Partial<RecoveryCandidate['facts']> } = {}): RecoveryCandidate {
  const { facts, ...rest } = over
  return {
    sessionId: id,
    lineageKey: id,
    agent: 'antigravity',
    kind: 'quota',
    relayable: true,
    ...rest,
    facts: {
      turnItemId: `turn-${id}`,
      failedAt: T0,
      resetsAt: RESET,
      taskText: 'do it',
      supersession: { verdict: 'clear', reason: 'none' },
      ...facts
    }
  }
}

function plan(over: Partial<PlanRecoveryInput>) {
  return planRecovery({
    now: T0 + NATIVE_GRACE_MS,
    store: emptyRecoveryStore(T0 - 1000),
    enabled: true,
    candidates: [],
    allowlist: ALLOW,
    targets: [claudeFree, agyUnknown],
    ...over
  })
}

test('layer 1 first: inside the grace period, or once Orca continued the turn, Board Pro does nothing', () => {
  const early = plan({ now: T0 + NATIVE_GRACE_MS - 1, candidates: [cand('a')] })
  assert.equal(early.action, null)
  assert.equal(early.views.get('a')?.phase, 'waiting_native')
  const native = plan({ candidates: [cand('a', { facts: { nativeContinuedAt: T0 + NATIVE_GRACE_MS - 5000 } })] })
  assert.equal(native.action, null)
  assert.equal(native.views.get('a')?.phase, 'waiting_native')
})

test('layer 2: after the grace period the chat is relayed to the first allowed model with known quota', () => {
  const p = plan({ candidates: [cand('a')] })
  assert.ok(p.action?.type === 'switch')
  assert.deepEqual(p.action.target, { agent: 'claude', model: 'claude-opus-5-6', effort: 'high' })
  // Orca's own continue failing again skips the grace period.
  const again = plan({ now: T0 + 1000, candidates: [cand('a', { facts: { isNativeContinueTurn: true } })] })
  assert.equal(again.action?.type, 'switch')
})

test('unknown quota is never treated as free, and models outside the allowlist are never used', () => {
  const fromClaude = plan({ candidates: [cand('a', { agent: 'claude' })], targets: [claudeFull, agyUnknown] })
  assert.equal(fromClaude.action, null)
  const other = plan({
    candidates: [cand('a')],
    targets: [claudeFull, { agent: 'codex', known: true, exhausted: false, usedPercent: 0, models: ['gpt'] }]
  })
  assert.equal(other.action, null)
})

test('several chats failing together: one action per pass, spaced out, same incident', () => {
  const candidates = ['a', 'b', 'c'].map((id, i) => cand(id, { facts: { failedAt: T0 + i * 500, resetsAt: RESET + i * 900 } }))
  const now = T0 + NATIVE_GRACE_MS + 5000
  const p = plan({ now, candidates })
  assert.equal(p.action?.candidate.sessionId, 'a')
  assert.equal(new Set([...p.views.values()].map((v) => v.incidentKey)).size, 1)
  const store = recordAttemptStart(p.store, p.action!, 'k', now)
  assert.equal(plan({ now: now + ACTION_GAP_MS - 1, store, candidates }).action, null)
  assert.equal(plan({ now: now + ACTION_GAP_MS, store, candidates }).action?.candidate.sessionId, 'b')
})

test('a failed turn is acted on at most once, even across a restart between record and result', () => {
  const c = cand('a')
  const p = plan({ candidates: [c] })
  const started = recordAttemptStart(p.store, p.action!, 'k', T0 + NATIVE_GRACE_MS)
  const restarted = normalizeRecoveryStore(JSON.parse(JSON.stringify(started)))!
  for (const at of [ACTION_GAP_MS, ACTION_SETTLE_MS, 6 * 3_600_000]) {
    const next = plan({ now: T0 + NATIVE_GRACE_MS + at, store: restarted, candidates: [c] })
    assert.equal(next.action, null)
  }
  const late = plan({ now: T0 + NATIVE_GRACE_MS + ACTION_SETTLE_MS, store: restarted, candidates: [c] })
  assert.equal(late.views.get('a')?.ownerReason, 'action_failed')
})

test('attempts are capped per task lineage, not per chat', () => {
  let store: RecoveryStore = emptyRecoveryStore(T0 - 1000)
  let now = T0 + NATIVE_GRACE_MS
  const targets = [claudeFree, { ...agyUnknown, known: true, usedPercent: 5 }]
  const agents = ['codex', 'claude', 'antigravity', 'codex']
  let switches = 0
  for (let i = 0; i < agents.length; i += 1) {
    const c = cand(`relay-${i}`, { lineageKey: 'origin', agent: agents[i], facts: { failedAt: now - NATIVE_GRACE_MS } })
    const p = plan({ now, store, candidates: [c], targets })
    if (p.action) {
      switches += 1
      store = recordAttemptResult(recordAttemptStart(p.store, p.action, 'k', now), 'origin', c.facts.turnItemId, true)
    } else {
      assert.equal(p.views.get(c.sessionId)?.ownerReason, 'max_attempts')
    }
    now += 600_000
  }
  assert.equal(switches, MAX_AUTO_SWITCHES)
})

test('nothing has quota: stop, ask once per incident, and stay asked for later members', () => {
  const first = plan({ candidates: [cand('a')], targets: [claudeFull] })
  assert.equal(first.action, null)
  const at = first.views.get('a')?.attentionAt
  assert.equal(at, T0 + NATIVE_GRACE_MS)
  assert.equal(first.views.get('a')?.phase, 'waiting_reset')
  const later = plan({
    now: T0 + 20 * 60_000,
    store: first.store,
    candidates: [cand('a'), cand('b', { facts: { failedAt: T0 + 60_000, resetsAt: RESET + 1200 } })],
    targets: [claudeFull]
  })
  assert.equal(later.views.get('b')?.attentionAt, at)
  assert.equal(Object.keys(later.store.incidents).length, 1)
})

test('after the reset one chat probes the quota before the others follow', () => {
  const candidates = [cand('a'), cand('b', { facts: { failedAt: T0 + 10 } })]
  const now = RESET + RESET_MARGIN_MS
  const p = plan({ now, candidates, targets: [claudeFull] })
  assert.equal(p.action?.type, 'resume')
  const key = p.views.get('a')!.incidentKey
  const store = recordAttemptStart(p.store, p.action!, key, now)
  // The probe has not proven itself yet, so the second chat waits.
  assert.equal(plan({ now: now + ACTION_GAP_MS, store, candidates: [candidates[1]], targets: [claudeFull] }).action, null)
  const after = plan({ now: now + ACTION_SETTLE_MS, store, candidates: [candidates[1]], targets: [claudeFull] })
  assert.equal(after.action?.candidate.sessionId, 'b')
})

test('network failures retry with backoff and stop at the cap', () => {
  let store = emptyRecoveryStore(T0 - 1000)
  let failedAt = T0
  for (let i = 0; i < NETWORK_BACKOFF_MS.length; i += 1) {
    const c = cand('n', { kind: 'network', facts: { turnItemId: `t${i}`, failedAt, resetsAt: undefined } })
    assert.equal(plan({ now: failedAt + NETWORK_BACKOFF_MS[i] - 1, store, candidates: [c] }).action, null)
    const now = failedAt + NETWORK_BACKOFF_MS[i]
    const p = plan({ now, store, candidates: [c] })
    assert.equal(p.action?.type, 'resume')
    assert.equal(p.views.get('n')?.attentionAt, undefined)
    store = recordAttemptStart(p.store, p.action!, 'k', now)
    failedAt = now + 5000
  }
  const over = plan({
    now: failedAt + 3_600_000,
    store,
    candidates: [cand('n', { kind: 'network', facts: { turnItemId: 'last', failedAt, resetsAt: undefined } })]
  })
  assert.equal(over.action, null)
  assert.equal(over.views.get('n')?.ownerReason, 'max_attempts')
})

test('history, reassigned, unknown, closed and covered tasks are never woken', () => {
  const now = T0 + 3_600_000
  const store = emptyRecoveryStore(T0 + 1000)
  const history = plan({ now, store, candidates: [cand('old')] })
  assert.equal(history.action, null)
  assert.equal(history.views.get('old')?.attentionAt, undefined)
  const p = plan({
    now,
    candidates: [
      cand('gone', { facts: { supersession: { verdict: 'superseded', reason: 'withdrawn' } } }),
      cand('unsure', { facts: { supersession: { verdict: 'unknown', reason: 'parent_started_other_work' } } }),
      cand('closed', { dismissed: true })
    ]
  })
  assert.equal(p.action, null)
  assert.deepEqual([...p.views.keys()], ['unsure'])
  assert.equal(p.views.get('unsure')?.ownerReason, 'unknown_reassign')
  const tree = plan({ now, candidates: [cand('child', { coveredBy: 'parent' }), cand('parent')] })
  assert.equal(tree.action?.candidate.sessionId, 'parent')
  assert.equal(tree.views.get('child')?.phase, 'scheduled')
  assert.equal(plan({ now, enabled: false, candidates: [cand('a')] }).action, null)
})

test('the continue prompt carries the interrupted task, stays under 4096 chars and is not an owner turn', () => {
  const p = buildContinuePrompt({ taskText: `修复登录页${'x'.repeat(9000)}`, causeLabel: '配额不足', requestMessageId: 'msg_1' })
  assert.ok(p.startsWith(CONTINUE_PROMPT_MARK))
  assert.ok(p.includes('修复登录页') && p.includes('配额不足') && p.includes('msg_1') && p.includes('收回'))
  assert.ok(p.length <= 4096)
  assert.equal(isNonOwnerTurnPrompt(p), true)
  for (const t of ['继续', ' 继续。', 'Continue where you left off. Retry with the same models you were using', p]) {
    assert.equal(isBareContinueText(t), true)
  }
  assert.equal(isBareContinueText('继续做登录页的改版'), false)
})

test('circuit breaker: a global hourly cap stops everything, whatever the lineages look like', () => {
  let store: RecoveryStore = emptyRecoveryStore(T0 - 1000)
  let now = T0 + NATIVE_GRACE_MS
  let actions = 0
  for (let i = 0; i < 60; i += 1) {
    const p = plan({ now, store, candidates: [cand(`x${i}`)] })
    if (p.action) {
      actions += 1
      store = recordAttemptStart(p.store, p.action, 'k', now)
    }
    now += ACTION_GAP_MS
  }
  assert.equal(actions, MAX_ACTIONS_PER_HOUR)
})

test('stale failures become history, and a forgotten attempt can never bring them back', () => {
  const c = cand('a', { facts: { resetsAt: undefined } })
  assert.equal(plan({ now: T0 + MAX_FAILURE_AGE_MS + 1, candidates: [c] }).action, null)
  const farReset = cand('b', { facts: { resetsAt: T0 + 365 * MAX_FAILURE_AGE_MS } })
  assert.equal(plan({ now: T0 + 9 * MAX_FAILURE_AGE_MS, candidates: [farReset] }).action, null)
})

test('a worker whose coordinator is mid-turn is left to that coordinator', () => {
  const p = plan({ now: T0 + 600_000, candidates: [cand('w', { heldByCoordinator: true })] })
  assert.equal(p.action, null)
  assert.equal(p.views.get('w')?.phase, 'scheduled')
})
