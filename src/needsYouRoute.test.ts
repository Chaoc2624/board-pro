import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import {
  buildNeedsYouRelayPrompt,
  buildNeedsYouRerouteBody,
  collectExhaustedAgents,
  MAX_NEEDS_YOU_LIVE_CANDIDATES,
  resolveNeedsYouReplyRoute
} from './needsYouRoute'

const NOW = 1_800_000_000_000

function makeSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'chat:s-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'folder:bot-wt-1',
    workspace: 'DocsBot',
    repo: 'Bots',
    paneKey: 'pane-1',
    title: '默认对话',
    lastAssistantMessage: '等待拍板',
    isBotChat: true,
    botName: 'DocsBot',
    updatedAt: NOW,
    ...overrides
  }
}

function makeItem(overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    id: 'item:76',
    number: 76,
    uid: 'uid-76',
    title: '确认是否切换 Neon 接管发布',
    botName: 'DocsBot',
    chatId: 'chat:origin-76',
    context: '原 qoder-cn 执行到第三步后卡住，需要确认是否直接合并并发布。',
    questions: [
      {
        prompt: '是否由 Neon 接管并立刻发布？',
        options: [{ label: '是，立即切换发布' }, { label: '暂缓发布' }]
      }
    ],
    updatedAt: NOW,
    version: 2,
    ...overrides
  }
}

describe('collectExhaustedAgents', () => {
  test('merges exhausted rateLimits (raw & parsed + alias mapping) with unrecovered quota-failed live sessions', () => {
    const sessions = [
      makeSession({
        id: 'chat:qoder-dead',
        agent: 'Qoder-CN',
        rawState: 'done',
        interruption: {
          kind: 'failed',
          label: '执行失败',
          detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
        }
      }),
      makeSession({
        id: 'chat:codex-recovered',
        agent: 'codex',
        rawState: 'working',
        interruption: { kind: 'quota', label: '配额不足' }
      })
    ]
    const exhausted = collectExhaustedAgents(
      sessions,
      {
        deepseek: { status: 'ok', session: { usedPercent: 100, resetsAt: NOW + 60_000 } },
        claude: { exhausted: true },
        antigravity: { status: 'ok', session: { usedPercent: 20 } }
      },
      NOW
    )
    assert.equal(exhausted.has('qoder-cn'), true)
    assert.equal(exhausted.has('deepseek'), true)
    assert.equal(exhausted.has('dsh'), true)
    assert.equal(exhausted.has('claude'), true)
    assert.equal(exhausted.has('codex'), false, 'working sessions are considered recovered')
    assert.equal(exhausted.has('antigravity'), false)
  })

  test('repro #318: stale historical or superseded quota card never marks healthy antigravity exhausted', () => {
    const staleQuotaAt = NOW - 3 * 24 * 60 * 60 * 1000
    const earlierTodayQuotaAt = NOW - 41 * 60 * 1000
    const healthyRecentAt = NOW - 2 * 60 * 1000
    const antigravityMultiBucketHealthy = {
      status: 'ok',
      session: { usedPercent: 8, resetsAt: NOW + 3 * 60 * 60 * 1000 },
      weekly: { usedPercent: 23, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 },
      buckets: [
        { group: 'Gemini Models', name: 'Gemini Models · Weekly', usedPercent: 23, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 },
        { group: 'Gemini Models', name: 'Gemini Models · Five Hour', usedPercent: 8, resetsAt: NOW + 3 * 60 * 60 * 1000 },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Weekly', usedPercent: 18, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Five Hour', usedPercent: 0, resetsAt: null }
      ]
    }

    // 1. Multi-day stale quota card + healthy recent origin session + healthy multi-bucket account list
    const staleQuotaCard = makeSession({
      id: 'aaaa1111-2222-4333-8444-555555555555',
      botName: 'AtlasBot',
      agent: 'antigravity',
      rawState: 'done',
      updatedAt: staleQuotaAt,
      interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
    })
    const healthyOrigin = makeSession({
      id: 'bbbb1111-2222-4333-8444-555555555555',
      botName: 'AtlasBot',
      agent: 'antigravity',
      rawState: 'done',
      updatedAt: healthyRecentAt
    })
    const claudePeer = makeSession({
      id: 'cccc1111-2222-4333-8444-555555555555',
      botName: 'AtlasBot',
      agent: 'claude',
      rawState: 'done',
      updatedAt: NOW - 60_000
    })

    const exhaustedProd = collectExhaustedAgents(
      [staleQuotaCard, healthyOrigin, claudePeer],
      { antigravity: antigravityMultiBucketHealthy },
      NOW
    )
    assert.equal(exhaustedProd.has('antigravity'), false, '3-day-old quota card must not exhaust antigravity')

    const routeProd = resolveNeedsYouReplyRoute({
      item: makeItem({
        id: 'item:318',
        number: 318,
        botName: 'AtlasBot',
        chatId: 'bbbb1111-2222-4333-8444-555555555555',
        updatedAt: healthyRecentAt
      }),
      liveSessions: [staleQuotaCard, healthyOrigin, claudePeer],
      bots: [{ name: 'AtlasBot', agent: 'antigravity' }],
      rateLimits: { antigravity: antigravityMultiBucketHealthy },
      now: NOW
    })
    assert.deepEqual(routeProd, {
      kind: 'direct',
      chatId: 'bbbb1111-2222-4333-8444-555555555555'
    })

    // 2. Same-day earlier quota card (01:03) superseded by newer healthy origin session (01:44) even without rateLimits
    const earlierQuotaCard = makeSession({
      id: 'chat:earlier-0103',
      botName: 'AtlasBot',
      agent: 'antigravity',
      rawState: 'done',
      updatedAt: earlierTodayQuotaAt,
      interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
    })
    const exhaustedSuperseded = collectExhaustedAgents([earlierQuotaCard, healthyOrigin], {}, NOW)
    assert.equal(exhaustedSuperseded.has('antigravity'), false, 'newer healthy session proves agent recovered')

    const routeSuperseded = resolveNeedsYouReplyRoute({
      item: makeItem({
        id: 'item:318',
        number: 318,
        botName: 'AtlasBot',
        chatId: 'bbbb1111-2222-4333-8444-555555555555',
        updatedAt: healthyRecentAt
      }),
      liveSessions: [earlierQuotaCard, healthyOrigin, claudePeer],
      bots: [{ name: 'AtlasBot', agent: 'antigravity' }],
      now: NOW
    })
    assert.deepEqual(routeSuperseded, {
      kind: 'direct',
      chatId: 'bbbb1111-2222-4333-8444-555555555555'
    })

    // 3. Multi-bucket rateLimits: Claude/GPT bucket 100% full while Gemini bucket still has plenty of quota
    const partialBucketFull = {
      status: 'ok',
      session: { usedPercent: 100, resetsAt: NOW + 3 * 60 * 60 * 1000 },
      weekly: { usedPercent: 23, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 },
      buckets: [
        { group: 'Gemini Models', name: 'Gemini Models · Five Hour', usedPercent: 8, resetsAt: NOW + 3 * 60 * 60 * 1000 },
        { group: 'Gemini Models', name: 'Gemini Models · Weekly', usedPercent: 23, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Five Hour', usedPercent: 100, resetsAt: NOW + 3 * 60 * 60 * 1000 },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Weekly', usedPercent: 40, resetsAt: NOW + 5 * 24 * 60 * 60 * 1000 }
      ]
    }
    const exhaustedPartialBucket = collectExhaustedAgents([healthyOrigin], { antigravity: partialBucketFull }, NOW)
    assert.equal(exhaustedPartialBucket.has('antigravity'), false, 'single exhausted bucket must not exhaust multi-bucket agent')

    // 4. Multi-bucket rateLimits: ALL bucket groups 100% full => genuinely exhausted
    const allBucketsFull = {
      status: 'ok',
      session: { usedPercent: 100, resetsAt: NOW + 3 * 60 * 60 * 1000 },
      buckets: [
        { group: 'Gemini Models', name: 'Gemini Models · Five Hour', usedPercent: 100, resetsAt: NOW + 3 * 60 * 60 * 1000 },
        { group: 'Claude and GPT models', name: 'Claude and GPT models · Five Hour', usedPercent: 100, resetsAt: NOW + 2 * 60 * 60 * 1000 }
      ]
    }
    const exhaustedAllBuckets = collectExhaustedAgents([healthyOrigin], { antigravity: allBucketsFull }, NOW)
    assert.equal(exhaustedAllBuckets.has('antigravity'), true, 'all exhausted bucket groups must mark agent exhausted')
  })
})

describe('resolveNeedsYouReplyRoute', () => {
  test('returns direct route when origin session is healthy and its agent has quota', () => {
    const origin = makeSession({ id: 'chat:origin-76', agent: 'antigravity', rawState: 'done' })
    const route = resolveNeedsYouReplyRoute({
      item: makeItem(),
      liveSessions: [origin],
      bots: [{ name: 'DocsBot', agent: 'antigravity' }]
    })
    assert.deepEqual(route, { kind: 'direct', chatId: 'chat:origin-76' })
  })

  test('covers all 4 reroute_required reasons accurately', () => {
    // 1. origin_quota (including legacy failed + 403/pricingUrl)
    const quotaOrigin = makeSession({
      id: 'chat:origin-76',
      agent: 'qoder-cn',
      interruption: {
        kind: 'failed',
        label: '执行失败',
        detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
      }
    })
    const rQuota = resolveNeedsYouReplyRoute({
      item: makeItem(),
      liveSessions: [quotaOrigin],
      bots: [{ name: 'DocsBot', agent: 'qoder-cn' }]
    })
    assert.equal(rQuota.kind, 'reroute_required')
    if (rQuota.kind === 'reroute_required') {
      assert.equal(rQuota.reason, 'origin_quota')
      assert.equal(rQuota.originAgent, 'qoder-cn')
      assert.equal(rQuota.botDefaultAgentExhausted, true)
      assert.equal(rQuota.botWorktreeId, 'folder:bot-wt-1')
    }

    // 2. origin_failed (hard non-quota interruption)
    const failedOrigin = makeSession({
      id: 'chat:origin-76',
      agent: 'antigravity',
      interruption: { kind: 'network', label: '网络中断', detail: 'socket hang up' }
    })
    const rFailed = resolveNeedsYouReplyRoute({
      item: makeItem(),
      liveSessions: [failedOrigin],
      bots: [{ name: 'DocsBot', agent: 'antigravity' }]
    })
    assert.equal(rFailed.kind, 'reroute_required')
    if (rFailed.kind === 'reroute_required') {
      assert.equal(rFailed.reason, 'origin_failed')
      assert.equal(rFailed.originDetail, 'socket hang up')
      assert.equal(rFailed.botDefaultAgentExhausted, false)
    }

    // 3. origin_agent_exhausted (origin itself has no interruption yet, but its agent is exhausted)
    const idleOrigin = makeSession({ id: 'chat:origin-76', agent: 'qoder-cn', rawState: 'done' })
    const peerQuotaFail = makeSession({
      id: 'chat:other-bot',
      botName: 'OtherBot',
      agent: 'qoder-cn',
      interruption: { kind: 'quota', label: '配额不足' }
    })
    const rExhausted = resolveNeedsYouReplyRoute({
      item: makeItem(),
      liveSessions: [idleOrigin, peerQuotaFail],
      bots: [{ name: 'DocsBot', agent: 'qoder-cn' }]
    })
    assert.equal(rExhausted.kind, 'reroute_required')
    if (rExhausted.kind === 'reroute_required') {
      assert.equal(rExhausted.reason, 'origin_agent_exhausted')
      assert.equal(rExhausted.botDefaultAgentExhausted, true)
    }

    // 4. origin_missing_bot_exhausted (origin absent from liveSessions and Bot default agent exhausted)
    const rMissing = resolveNeedsYouReplyRoute({
      item: makeItem({ chatId: 'chat:evicted-76' }),
      liveSessions: [
        makeSession({
          id: 'chat:home-live',
          isHomeChat: true,
          agent: 'antigravity',
          worktreeId: 'folder:bot-home-wt'
        })
      ],
      bots: [{ name: 'DocsBot', agent: 'qoder-cn' }],
      rateLimits: { 'qoder-cn': { exhausted: true } }
    })
    assert.equal(rMissing.kind, 'reroute_required')
    if (rMissing.kind === 'reroute_required') {
      assert.equal(rMissing.reason, 'origin_missing_bot_exhausted')
      assert.equal(rMissing.originAgent, 'qoder-cn')
      assert.equal(rMissing.botDefaultAgentExhausted, true)
      assert.equal(rMissing.botWorktreeId, 'folder:bot-home-wt')
      assert.deepEqual(
        rMissing.liveCandidates.map((c) => c.sessionId),
        ['chat:home-live']
      )
    }
  })

  test('filters ineligible sessions and ranks live candidates: working first, then updatedAt desc, non-home before home, max 5', () => {
    const origin = makeSession({
      id: 'chat:origin-76',
      agent: 'qoder-cn',
      interruption: { kind: 'quota', label: '配额不足' }
    })
    const sessions: LiveSession[] = [
      origin,
      // Excluded: different bot
      makeSession({ id: 'chat:other-bot', botName: 'OtherBot', agent: 'antigravity', rawState: 'working', updatedAt: NOW + 999 }),
      // Excluded: not a bot chat
      makeSession({ id: 'chat:non-bot', isBotChat: false, botName: 'DocsBot', agent: 'antigravity', updatedAt: NOW + 900 }),
      // Excluded: exhausted agent
      makeSession({ id: 'chat:exhausted-peer', agent: 'qoder-cn', updatedAt: NOW + 800 }),
      // Excluded: hard interrupted
      makeSession({ id: 'chat:failed-peer', agent: 'antigravity', interruption: { kind: 'failed', label: '失败' }, updatedAt: NOW + 700 }),
      // Excluded: backfilled offline chat
      makeSession({ id: 'chat:backfilled', agent: 'antigravity', isBackfilledBotChat: true, updatedAt: NOW + 600 }),
      // Excluded: system notice
      makeSession({
        id: 'chat:notice',
        agent: 'antigravity',
        isHomeChat: true,
        promptMailType: 'status',
        prompt: 'Subject: Side chat failed: old\nfailed',
        updatedAt: NOW + 500
      }),
      // Eligible candidates (6 total to test cap of 5)
      makeSession({ id: 'chat:idle-home-tie', botName: 'docsbot', isHomeChat: true, rawState: 'done', updatedAt: NOW + 100 }),
      makeSession({ id: 'chat:idle-side-tie', botName: 'docsbot', isHomeChat: false, rawState: 'done', updatedAt: NOW + 100 }),
      makeSession({ id: 'chat:working-older', isHomeChat: false, rawState: 'working', updatedAt: NOW + 10 }),
      makeSession({ id: 'chat:working-newer', isHomeChat: true, rawState: 'working', updatedAt: NOW + 20 }),
      makeSession({ id: 'chat:idle-newest', isHomeChat: false, rawState: 'done', updatedAt: NOW + 300 }),
      makeSession({ id: 'chat:idle-oldest', isHomeChat: false, rawState: 'done', updatedAt: NOW + 1 })
    ]

    const route = resolveNeedsYouReplyRoute({
      item: makeItem(),
      liveSessions: sessions,
      bots: [{ name: 'DocsBot', agent: 'qoder-cn' }]
    })
    assert.equal(route.kind, 'reroute_required')
    if (route.kind === 'reroute_required') {
      assert.equal(route.liveCandidates.length, MAX_NEEDS_YOU_LIVE_CANDIDATES)
      assert.deepEqual(
        route.liveCandidates.map((c) => c.sessionId),
        [
          'chat:working-newer',
          'chat:working-older',
          'chat:idle-newest',
          'chat:idle-side-tie',
          'chat:idle-home-tie'
        ]
      )
    }
  })
})

describe('buildNeedsYouRerouteBody & buildNeedsYouRelayPrompt', () => {
  test('preserve item number, title, question/context summary, decision text, and explicit item-status update directive', () => {
    const item = makeItem()
    const rerouteBody = buildNeedsYouRerouteBody({
      item,
      answer: '同意由 Neon 接管并立刻发布',
      originChatId: item.chatId,
      originAgent: 'qoder-cn'
    })
    assert.ok(rerouteBody.includes('#76'))
    assert.ok(rerouteBody.includes(item.title))
    assert.ok(rerouteBody.includes('是否由 Neon 接管并立刻发布？'))
    assert.ok(rerouteBody.includes('原 qoder-cn 执行到第三步后卡住'))
    assert.ok(rerouteBody.includes('同意由 Neon 接管并立刻发布'))
    assert.ok(rerouteBody.includes('in-progress'))
    assert.ok(rerouteBody.includes('Needs you'))

    const relayPrompt = buildNeedsYouRelayPrompt({
      item,
      answer: '同意由 Neon 接管并立刻发布',
      toLabel: 'Antigravity · Gemini 4 Neon',
      originAgent: 'qoder-cn',
      originDetail: '403 pricingUrl'
    })
    assert.ok(relayPrompt.includes('DocsBot'))
    assert.ok(relayPrompt.includes('Antigravity · Gemini 4 Neon'))
    assert.ok(relayPrompt.includes('#76'))
    assert.ok(relayPrompt.includes(item.title))
    assert.ok(relayPrompt.includes('是否由 Neon 接管并立刻发布？'))
    assert.ok(relayPrompt.includes('同意由 Neon 接管并立刻发布'))
    assert.ok(relayPrompt.includes('in-progress'))
    assert.ok(relayPrompt.includes('Needs you'))
  })
})
