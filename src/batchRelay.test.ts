import { assert, describe, test } from 'orca/testing'
import type { LiveSession, ReviewCard } from './protocol'
import {
  buildBatchRelayPlan,
  inferDefaultBatchMode,
  isBatchRelayEligibleInterruption,
  isSystemNoticeSession
} from './batchRelay'

const NOW = 1_800_000_000_000

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:s-1',
    kind: 'chat',
    agent: 'qoder-cn',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'repo::/tmp/wt',
    workspace: 'feat-x',
    repo: 'repo',
    paneKey: 'pane-1',
    title: '实现登录接口',
    replyPreview: '403',
    interruption: {
      kind: 'quota',
      label: '配额不足',
      detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    },
    resumeSwitch: 'relay',
    updatedAt: NOW,
    reviewSinceAt: NOW,
    completedAt: null,
    ...overrides
  }
}

describe('isSystemNoticeSession', () => {
  test('detects multi-line Orca status mail with Subject: Side chat failed:', () => {
    const s: Pick<LiveSession, 'prompt' | 'promptMailType' | 'isHomeChat'> = {
      promptMailType: 'status',
      isHomeChat: false,
      prompt: [
        '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 (orca_session_id:11111111-1111-4111-8111-111111111111) (status) ────',
        'Subject: Side chat failed: 修复订单校验',
        'A turn in "修复订单校验" (orca_session_id:11111111-1111-4111-8111-111111111111) ended with an error.'
      ].join('\n')
    }
    assert.equal(isSystemNoticeSession(s), true)
  })

  test('detects Side chat failed notice on Bot Home chat even without promptMailType', () => {
    assert.equal(
      isSystemNoticeSession({
        isHomeChat: true,
        prompt: 'Side chat failed: 同步文档\nA turn failed with 403.'
      }),
      true
    )
    assert.equal(
      isSystemNoticeSession({
        isHomeChat: false,
        promptMailType: 'handoff',
        prompt: 'Side chat failed: 帮我排查为什么出现这个报错'
      }),
      false
    )
    assert.equal(
      isSystemNoticeSession({
        isHomeChat: true,
        promptMailType: 'status',
        prompt: 'Subject: Worker completed\nAll tests passed.'
      }),
      false
    )
  })
})

describe('isBatchRelayEligibleInterruption', () => {
  test('accepts all 5 interruption kinds plus legacy quota details, and rejects missing/unknown kinds', () => {
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'quota' }), true)
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'failed', detail: 'process exited 1' }), true)
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'network', detail: 'ECONNRESET' }), true)
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'cancelled', detail: 'cancelled by user' }), true)
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'stalled', detail: 'steps still pending' }), true)
    assert.equal(
      isBatchRelayEligibleInterruption({
        kind: 'stalled',
        detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing"}'
      }),
      true
    )
    assert.equal(isBatchRelayEligibleInterruption({ kind: 'unknown' }), false)
    assert.equal(isBatchRelayEligibleInterruption({}), false)
    assert.equal(isBatchRelayEligibleInterruption(undefined), false)
    assert.equal(isBatchRelayEligibleInterruption(null), false)
  })
})

describe('buildBatchRelayPlan', () => {
  test('includes all 5 interruption kinds by default while excluding non-review, normal unread, and Needs you cards', () => {
    const plan = buildBatchRelayPlan([
      makeCard({ id: 'chat:quota' }),
      makeCard({ id: 'chat:failed', interruption: { kind: 'failed', label: '执行失败', detail: 'exit 1' } }),
      makeCard({ id: 'chat:network', interruption: { kind: 'network', label: '网络中断', detail: 'ECONNRESET' } }),
      makeCard({ id: 'chat:cancelled', interruption: { kind: 'cancelled', label: '意外中止' } }),
      makeCard({ id: 'chat:stalled', interruption: { kind: 'stalled', label: '疑似卡住', detail: 'step pending' } }),
      makeCard({
        id: 'chat:legacy-quota',
        interruption: {
          kind: 'stalled',
          label: '疑似卡住',
          detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing"}'
        }
      }),
      makeCard({ id: 'chat:normal', interruption: undefined }),
      makeCard({ id: 'chat:done', bucket: 'done' }),
      makeCard({ id: 'chat:working', bucket: 'working' }),
      makeCard({ id: 'chat:snoozed', bucket: 'snoozed' }),
      makeCard({ id: 'chat:decision', needsDecision: true }),
      makeCard({ id: 'item:76', kind: 'item', needsDecision: true })
    ])
    assert.deepEqual(
      plan.candidates.map((c) => ({ id: c.cardId, kind: c.interruptionKind, selected: c.defaultSelected })),
      [
        { id: 'chat:quota', kind: 'quota', selected: true },
        { id: 'chat:failed', kind: 'failed', selected: true },
        { id: 'chat:network', kind: 'network', selected: true },
        { id: 'chat:cancelled', kind: 'cancelled', selected: true },
        { id: 'chat:stalled', kind: 'stalled', selected: true },
        { id: 'chat:legacy-quota', kind: 'quota', selected: true }
      ]
    )
    assert.deepEqual(plan.defaultSelectedIds, [
      'chat:quota',
      'chat:failed',
      'chat:network',
      'chat:cancelled',
      'chat:stalled',
      'chat:legacy-quota'
    ])
    assert.equal(plan.skippedSystemNoticeCount, 0)
    assert.equal(plan.coveredDescendantCount, 0)
  })

  test('anti-stampede root_takeover: selects top-level interrupted coordinator and covers interrupted child workers in one tree group', () => {
    const botHome = makeCard({
      id: 'chat:bot-home',
      isBotChat: true,
      isHomeChat: true,
      botName: 'AtlasBot',
      workspace: 'AtlasBot',
      resumeSwitch: 'native',
      title: 'AtlasBot 主控',
      childSessionIds: ['chat:w-1', 'chat:w-2']
    })
    const worker1 = makeCard({
      id: 'chat:w-1',
      resumeSwitch: 'worker',
      resumeCoordinator: 'AtlasBot',
      parentSessionId: 'chat:bot-home',
      title: '子任务 1'
    })
    const worker2 = makeCard({
      id: 'chat:w-2',
      resumeSwitch: 'worker',
      resumeCoordinator: 'AtlasBot',
      title: '子任务 2'
    })

    const plan = buildBatchRelayPlan([botHome, worker1, worker2])
    assert.deepEqual(plan.defaultSelectedIds, ['chat:bot-home'])
    assert.equal(plan.coveredDescendantCount, 2)
    assert.equal(plan.skippedSystemNoticeCount, 0)

    const coord = plan.candidates.find((c) => c.cardId === 'chat:bot-home')!
    assert.equal(coord.role, 'bot_chat')
    assert.equal(coord.topologyRole, 'root_takeover')
    assert.equal(coord.defaultSelected, true)
    assert.equal(coord.coveredWorkerCount, 2)
    assert.deepEqual(coord.coveredDescendantIds, ['chat:w-1', 'chat:w-2'])

    const w1 = plan.candidates.find((c) => c.cardId === 'chat:w-1')!
    const w2 = plan.candidates.find((c) => c.cardId === 'chat:w-2')!
    assert.equal(w1.defaultSelected, false)
    assert.equal(w1.exclusionReason, 'covered_by_ancestor')
    assert.equal(w1.coveredByAncestorId, 'chat:bot-home')
    assert.equal(w2.parentCardId, 'chat:bot-home')
    assert.equal(w2.exclusionReason, 'covered_by_ancestor')
    assert.equal(plan.trees?.length, 1)
    assert.equal(plan.trees?.[0].kind, 'takeover_tree')
    assert.deepEqual(plan.trees?.[0].memberCardIds, ['chat:bot-home', 'chat:w-1', 'chat:w-2'])
  })

  test('associates worker via resumeCoordinator fallback when parentSessionId is absent (selects root coordinator)', () => {
    const botSide = makeCard({
      id: 'chat:bot-side',
      isBotChat: true,
      isHomeChat: false,
      botName: 'DocsBot',
      workspace: 'DocsBot',
      resumeSwitch: 'native'
    })
    const worker = makeCard({
      id: 'chat:w-fallback',
      resumeSwitch: 'worker',
      resumeCoordinator: 'docsbot'
    })

    const plan = buildBatchRelayPlan([botSide, worker])
    assert.deepEqual(plan.defaultSelectedIds, ['chat:bot-side'])
    assert.equal(plan.coveredDescendantCount, 1)
    const parent = plan.candidates.find((c) => c.cardId === 'chat:bot-side')!
    assert.equal(parent.topologyRole, 'root_takeover')
    assert.deepEqual(parent.coveredDescendantIds, ['chat:w-fallback'])
    const child = plan.candidates.find((c) => c.cardId === 'chat:w-fallback')!
    assert.equal(child.exclusionReason, 'covered_by_ancestor')
    assert.equal(child.coveredByAncestorId, 'chat:bot-side')
  })

  test('running parent with failed child workers selects leaf_handoff workers grouped under the live parent and supports scope filtering', () => {
    const w1 = makeCard({
      id: 'chat:leaf-1',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:live-parent',
      parentSessionTitle: '主任务 A',
      parentIsWorking: true,
      title: '子任务 1'
    })
    const w2 = makeCard({
      id: 'chat:leaf-2',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:live-parent',
      parentSessionTitle: '主任务 A',
      parentIsWorking: true,
      title: '子任务 2'
    })
    const other = makeCard({
      id: 'chat:other-standalone',
      title: '其他独立会话'
    })

    const plan = buildBatchRelayPlan([w1, w2, other])
    assert.deepEqual(plan.defaultSelectedIds, ['chat:leaf-1', 'chat:leaf-2', 'chat:other-standalone'])
    assert.equal(plan.candidates.find((c) => c.cardId === 'chat:leaf-1')?.topologyRole, 'leaf_handoff')
    assert.equal(plan.candidates.find((c) => c.cardId === 'chat:other-standalone')?.topologyRole, 'standalone')
    const workingGroup = plan.trees?.find((g) => g.kind === 'working_parent_group')
    assert.ok(workingGroup)
    assert.equal(workingGroup!.rootId, 'chat:live-parent')
    assert.deepEqual(workingGroup!.memberCardIds, ['chat:leaf-1', 'chat:leaf-2'])

    const scoped = buildBatchRelayPlan([w1, w2, other], { scopeParentId: 'chat:live-parent' })
    assert.deepEqual(scoped.defaultSelectedIds, ['chat:leaf-1', 'chat:leaf-2'])
    assert.equal(scoped.candidates.length, 2)
  })

  test('handles multi-level chains and mutual parent cycles safely without emptying selection', () => {
    const rootBot = makeCard({
      id: 'chat:root',
      isBotChat: true,
      isHomeChat: true,
      botName: 'RootBot',
      resumeSwitch: 'native'
    })
    const midWorker = makeCard({
      id: 'chat:mid',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:root'
    })
    const leafWorker = makeCard({
      id: 'chat:leaf',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:mid'
    })

    const chainPlan = buildBatchRelayPlan([rootBot, midWorker, leafWorker])
    assert.deepEqual(chainPlan.defaultSelectedIds, ['chat:root'])
    assert.equal(chainPlan.coveredDescendantCount, 2)
    assert.deepEqual(chainPlan.candidates.find((c) => c.cardId === 'chat:root')?.coveredDescendantIds, ['chat:mid', 'chat:leaf'])
    assert.equal(chainPlan.candidates.find((c) => c.cardId === 'chat:mid')?.coveredByAncestorId, 'chat:root')
    assert.equal(chainPlan.candidates.find((c) => c.cardId === 'chat:leaf')?.coveredByAncestorId, 'chat:root')

    const cycA = makeCard({
      id: 'chat:cyc-a',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:cyc-b'
    })
    const cycB = makeCard({
      id: 'chat:cyc-b',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:cyc-a'
    })
    const cyclePlan = buildBatchRelayPlan([cycA, cycB])
    assert.equal(cyclePlan.defaultSelectedIds.length, 1, 'cycle guard must keep a root selected instead of excluding both')
    assert.equal(cyclePlan.coveredDescendantCount, 1)
  })

  test('does not let already-handed-off workers suppress their coordinator and reports all-system-notice plans cleanly', () => {
    const coord = makeCard({
      id: 'chat:coord',
      isBotChat: true,
      botName: 'OpsBot',
      resumeSwitch: 'native'
    })
    const handedOffWorker = makeCard({
      id: 'chat:w-done',
      resumeSwitch: 'worker',
      parentSessionId: 'chat:coord',
      handoff: { toAgent: 'antigravity', toAgentLabel: 'Antigravity', route: 'relay', at: NOW }
    })

    const plan = buildBatchRelayPlan([coord, handedOffWorker])
    assert.deepEqual(plan.defaultSelectedIds, ['chat:coord'])
    assert.equal(plan.coveredDescendantCount, 0)
    assert.equal(plan.candidates.find((c) => c.cardId === 'chat:w-done')?.exclusionReason, 'already_handed_off')

    const notice1 = makeCard({ id: 'chat:notice-1', isBotChat: true, isHomeChat: true, isSystemNotice: true, resumeSwitch: 'native' })
    const notice2 = makeCard({ id: 'chat:notice-2', isBotChat: true, isHomeChat: true, isSystemNotice: true, resumeSwitch: 'native' })
    const noticeOnly = buildBatchRelayPlan([notice1, notice2])
    assert.deepEqual(noticeOnly.defaultSelectedIds, [])
    assert.equal(noticeOnly.skippedSystemNoticeCount, 2)
    assert.deepEqual(noticeOnly.systemNoticeIds, ['chat:notice-1', 'chat:notice-2'])
    assert.equal(noticeOnly.candidates.every((c) => c.exclusionReason === 'system_notice'), true)
  })
})

describe('inferDefaultBatchMode', () => {
  test('returns resume with all_network when every active candidate is a network interruption', () => {
    const plan = buildBatchRelayPlan([
      makeCard({ id: 'chat:net-1', interruption: { kind: 'network', label: '网络中断', detail: 'ECONNRESET' } }),
      makeCard({ id: 'chat:net-2', interruption: { kind: 'network', label: '网络中断', detail: 'socket hang up' } })
    ])
    assert.deepEqual(inferDefaultBatchMode(plan), { mode: 'resume', reason: 'all_network' })
    assert.deepEqual(inferDefaultBatchMode(plan.candidates), { mode: 'resume', reason: 'all_network' })
  })

  test('returns resume with no_quota_temp when zero quota and candidates are stalled/cancelled/failed or mixed non-quota', () => {
    const stalledPlan = buildBatchRelayPlan([
      makeCard({ id: 'chat:s-1', interruption: { kind: 'stalled', label: '疑似卡住', detail: 'step pending' } }),
      makeCard({ id: 'chat:c-1', interruption: { kind: 'cancelled', label: '意外中止' } })
    ])
    assert.deepEqual(inferDefaultBatchMode(stalledPlan), { mode: 'resume', reason: 'no_quota_temp' })

    const mixedNonQuota = buildBatchRelayPlan([
      makeCard({ id: 'chat:n-1', interruption: { kind: 'network', label: '网络中断' } }),
      makeCard({ id: 'chat:f-1', interruption: { kind: 'failed', label: '执行失败', detail: 'exit 1' } })
    ])
    assert.deepEqual(inferDefaultBatchMode(mixedNonQuota), { mode: 'resume', reason: 'no_quota_temp' })
  })

  test('returns relay with has_quota whenever any active candidate has quota exhaustion (including mixed or legacy 403 pricingUrl)', () => {
    const allQuota = buildBatchRelayPlan([
      makeCard({ id: 'chat:q-1' }),
      makeCard({ id: 'chat:q-2' })
    ])
    assert.deepEqual(inferDefaultBatchMode(allQuota), { mode: 'relay', reason: 'has_quota' })

    const mixedQuotaAndNetwork = buildBatchRelayPlan([
      makeCard({ id: 'chat:n-1', interruption: { kind: 'network', label: '网络中断' } }),
      makeCard({ id: 'chat:q-1' })
    ])
    assert.deepEqual(inferDefaultBatchMode(mixedQuotaAndNetwork), { mode: 'relay', reason: 'has_quota' })

    // Candidate array with legacy 403 pricingUrl detail inside non-quota kind
    assert.deepEqual(
      inferDefaultBatchMode([
        {
          interruptionKind: 'failed',
          interruptionDetail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing"}'
        }
      ]),
      { mode: 'relay', reason: 'has_quota' }
    )
  })

  test('prioritizes defaultSelectedIds over skipped system notices, falls back to non-notice / all candidates, and handles empty list', () => {
    const netWithQuotaNotice = buildBatchRelayPlan([
      makeCard({ id: 'chat:net-1', interruption: { kind: 'network', label: '网络中断' } }),
      makeCard({ id: 'chat:net-2', interruption: { kind: 'network', label: '网络中断' } }),
      makeCard({
        id: 'chat:notice-q',
        isBotChat: true,
        isHomeChat: true,
        isSystemNotice: true,
        interruption: { kind: 'quota', label: '配额不足' }
      })
    ])
    assert.deepEqual(inferDefaultBatchMode(netWithQuotaNotice), { mode: 'resume', reason: 'all_network' })

    // When defaultSelectedIds is empty (e.g. all system notices), falls back to candidates
    const noticeOnlyPlan = buildBatchRelayPlan([
      makeCard({
        id: 'chat:notice-1',
        isBotChat: true,
        isHomeChat: true,
        isSystemNotice: true,
        interruption: { kind: 'quota', label: '配额不足' }
      })
    ])
    assert.deepEqual(inferDefaultBatchMode(noticeOnlyPlan), { mode: 'relay', reason: 'has_quota' })

    // Empty plan & empty candidate array
    const emptyPlan = buildBatchRelayPlan([])
    assert.deepEqual(inferDefaultBatchMode(emptyPlan), { mode: 'relay', reason: 'empty' })
    assert.deepEqual(inferDefaultBatchMode([]), { mode: 'relay', reason: 'empty' })
  })
})
