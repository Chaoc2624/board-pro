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
