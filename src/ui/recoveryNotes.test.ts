import { assert, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import { recoveryFingerprint, renderRecoveryNotes } from './recoveryNotes'
import { isCardHardInterrupted, renderSubtaskTreeDrawer, resolveCardInterruption } from './runningGrouping'

const card = (over: Partial<ReviewCard> = {}): ReviewCard =>
  ({
    id: 'child', kind: 'chat', agent: 'antigravity', rawState: 'done', bucket: 'review', title: '修 <选区>', replyPreview: '',
    needsDecision: false, activeChildCount: 0, waitingForChildren: false, worktreeId: 'w', workspace: '执行助手', repo: 'Bots', paneKey: '',
    isBotChat: true, botName: '执行助手', resumeSwitch: 'native', updatedAt: 1, reviewSinceAt: 1, completedAt: null,
    interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' },
    ...over
  }) as ReviewCard

const count = (html: string, needle: string): number => html.split(needle).length - 1
const opts = { findCard: () => card(), isBusy: () => false, isResuming: () => false, locale: 'zh' as const }

test('parent drawer keeps failed subtasks read-only without per-subtask retry/switch buttons or drawer batch bar', () => {
  const html = renderSubtaskTreeDrawer('parent', [card({ id: 'child-1' }), card({ id: 'child-2' })], {
    currentId: null,
    compact: false,
    locale: 'zh',
    isBusy: () => false,
    resolveQuoteState: () => 'idle',
    isCurrentConversation: () => false
  })
  assert.equal(count(html, 'data-action="resume"'), 0, 'subtasks inside parent drawer must not expose individual retry buttons')
  assert.equal(count(html, 'data-action="rs-toggle"'), 0, 'subtasks inside parent drawer must not expose individual switch buttons')
  assert.equal(count(html, 'data-action="batch-relay-open-tree"'), 0, 'drawer must not expose secondary subtask batch retry bar')
})

test('pending parent shows concise parent-level summary without fanning out child retry buttons or child lists', () => {
  const parent = card({
    id: 'parent',
    recovery: { incidentKey: 'k', phase: 'needs_owner', recovering: false, attempt: 2, maxAttempts: 2, ownerReason: 'max_attempts' },
    incidentMembers: [{ sessionId: 'b', title: '任务 B' }],
    interruptedChildRefs: [
      { sessionId: 'child', title: 'x', agent: 'antigravity', health: { kind: 'ok' }, updatedAt: 1, depth: 1 },
      { sessionId: 'child-2', title: 'y', agent: 'antigravity', health: { kind: 'ok' }, updatedAt: 2, depth: 1 }
    ]
  })
  const html = renderRecoveryNotes(parent, opts)
  assert.ok(html.includes('已达上限（2 次）') && html.includes('任务 B'))
  assert.ok(html.includes('2'), 'shows concise failed subtask count at parent level')
  assert.equal(count(html, 'data-action="resume"'), 0, 'pending parent card must not fan out per-child resume buttons')
  assert.equal(count(html, 'data-action="rs-toggle"'), 0, 'pending parent card must not fan out per-child switch buttons')
  assert.equal(html.includes('recovery-child-title'), false, 'pending parent card must not fan out per-child rows')
  assert.notEqual(recoveryFingerprint(parent), recoveryFingerprint(card()))
  assert.equal(renderRecoveryNotes(card({ interruption: undefined }), opts), '')
})

test('already handed-off card suppresses stale hard interruption so red banner and retry controls never bounce back', () => {
  const handedOffParent = card({
    id: 'parent-25bdeda0',
    bucket: 'working',
    health: { kind: 'quota', hard: true, label: '配额不足', detail: 'Antigravity hit its usage limit.', sig: 'q1' },
    handoff: {
      toAgent: 'antigravity',
      toAgentLabel: 'Antigravity',
      modelLabel: 'Gemini Neon',
      effort: 'high',
      newSessionId: 'dae583a4',
      route: 'relay',
      at: 100
    }
  })
  assert.equal(isCardHardInterrupted(handedOffParent), false)
  assert.equal(resolveCardInterruption(handedOffParent, 'zh'), null)
})
