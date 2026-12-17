import { assert, describe, test } from 'orca/testing'
import { t, type Locale } from '../i18n/index'
import type { NeedsYouLiveChatCandidate, NeedsYouReplyRoute, ResumeAgentOption, ResumeModelOption } from '../protocol'
import type { ModelCatalogSource } from './resumeSwitcher'
import {
  applyNeedsYouRelayOptions,
  beginNeedsYouRelayOptionsLoad,
  chooseNeedsYouRelayAgent,
  chooseNeedsYouRelayEffort,
  chooseNeedsYouRelayModel,
  defaultNeedsYouRouteDraft,
  failNeedsYouRelayOptions,
  formatNeedsYouDecisionSubmitLabel,
  formatNeedsYouSubmitLabel,
  renderNeedsYouRouteSection,
  resolveNeedsYouDelivery,
  selectNeedsYouLiveChat,
  setNeedsYouRouteMode,
  syncNeedsYouRouteDraft
} from './needsYouRouteUi'

const NOW = 1_800_000_000_000
const RAW_KEY_RE = /\b(?:card|resume|panel|common|interruption|worker)\.[a-z][a-zA-Z0-9._-]+\b/

function makeModel(id: string, label: string, over: Partial<ResumeModelOption> = {}): ResumeModelOption {
  return {
    id,
    label,
    isDefault: false,
    efforts: [
      { value: 'low', label: 'Low' },
      { value: 'high', label: 'High' }
    ],
    defaultEffort: 'high',
    ...over
  }
}

function makeCatalog(): ModelCatalogSource {
  const agents: ResumeAgentOption[] = [
    {
      id: 'qoder-cn',
      name: 'Qoder CN',
      isCurrent: true,
      quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: null, exhausted: true },
      models: [makeModel('qoder-auto', 'Auto', { isDefault: true })]
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      isCurrent: false,
      quota: { status: 'ok', usedPercent: 20, sessionPercent: 20, weeklyPercent: null, resetsAt: null, exhausted: false },
      models: [
        makeModel('gemini-4-neon', 'Gemini 4 Neon', { isDefault: true }),
        makeModel('claude-opus-5-5', 'Claude Opus 5.5', { supportsFastMode: true })
      ]
    },
    {
      id: 'claude',
      name: 'Claude',
      isCurrent: false,
      quota: { status: 'ok', usedPercent: 45, sessionPercent: 45, weeklyPercent: null, resetsAt: null, exhausted: false },
      models: [makeModel('claude-sonnet', 'Sonnet 5.5', { isDefault: true })]
    }
  ]
  return {
    ok: true,
    agents,
    recommendedAgent: 'antigravity',
    currentAgent: 'qoder-cn',
    prefs: { byAgent: {} }
  }
}

function makeLiveCandidate(id: string, over: Partial<NeedsYouLiveChatCandidate> = {}): NeedsYouLiveChatCandidate {
  return {
    sessionId: id,
    title: 'Neon 接管会话',
    agent: 'antigravity',
    rawState: 'working',
    isHomeChat: false,
    updatedAt: NOW,
    ...over
  }
}

function makeReroute(over: Partial<Extract<NeedsYouReplyRoute, { kind: 'reroute_required' }>> = {}): NeedsYouReplyRoute {
  return {
    kind: 'reroute_required',
    reason: 'origin_quota',
    originChatId: 'dead-chat-1',
    originAgent: 'qoder-cn',
    botDefaultAgentExhausted: false,
    botWorktreeId: 'folder:bot-1',
    liveCandidates: [
      makeLiveCandidate('live-1', { title: 'Neon 接管任务', agent: 'antigravity', rawState: 'working' }),
      makeLiveCandidate('live-2', { title: 'Bot 主聊天', agent: 'claude', rawState: 'waiting', isHomeChat: true })
    ],
    ...over
  }
}

describe('Needs you dead-session reroute / relay UI state machine', () => {
  test('defaults to chat mode with first live candidate when liveCandidates exist', () => {
    const route = makeReroute()
    const draft = defaultNeedsYouRouteDraft(route)
    assert.equal(draft.mode, 'chat')
    assert.equal(draft.liveChatId, 'live-1')

    const resolved = resolveNeedsYouDelivery(route, draft)
    assert.deepEqual(resolved, { ok: true, delivery: { mode: 'chat', chatId: 'live-1' } })
  })

  test('defaults to relay mode when liveCandidates is empty and never falls back to origin', () => {
    const route = makeReroute({ liveCandidates: [] })
    const draft = defaultNeedsYouRouteDraft(route)
    assert.equal(draft.mode, 'relay')
    assert.equal(draft.liveChatId, null)

    // Without selected model, resolveNeedsYouDelivery fails closed (never returns origin)
    const blocked = resolveNeedsYouDelivery(route, draft, 'zh')
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.ok(blocked.reason.includes('选择可用的 Agent 与模型'))

    // Switching to chat mode with empty liveCandidates is ignored
    assert.equal(setNeedsYouRouteMode(draft, route, 'chat').mode, 'relay')

    // Loading catalog preselects recommended agent and resolves to relay delivery
    const loaded = applyNeedsYouRelayOptions(beginNeedsYouRelayOptionsLoad(draft), makeCatalog(), 'zh')
    assert.equal(loaded.optionsLoading, false)
    assert.equal(loaded.agent, 'antigravity')
    assert.equal(loaded.model, 'gemini-4-neon')
    assert.equal(loaded.effort, 'high')
    assert.deepEqual(resolveNeedsYouDelivery(route, loaded, 'zh'), {
      ok: true,
      delivery: { mode: 'relay', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
    })
  })

  test('resolveNeedsYouDelivery returns origin ONLY for direct routes and never for reroute_required', () => {
    assert.deepEqual(resolveNeedsYouDelivery({ kind: 'direct', chatId: 'c-1' }, undefined), {
      ok: true,
      delivery: { mode: 'origin' }
    })
    assert.deepEqual(resolveNeedsYouDelivery(undefined, undefined), {
      ok: true,
      delivery: { mode: 'origin' }
    })

    // Even with undefined draft or stale chatId on reroute_required, never returns origin
    const noLive = makeReroute({ liveCandidates: [] })
    const resNoDraft = resolveNeedsYouDelivery(noLive, undefined, 'en')
    assert.equal(resNoDraft.ok, false)

    const withLive = makeReroute()
    const staleDraft = { ...defaultNeedsYouRouteDraft(withLive), mode: 'chat' as const, liveChatId: 'vanished-chat' }
    const resRepaired = resolveNeedsYouDelivery(withLive, staleDraft, 'en')
    assert.deepEqual(resRepaired, { ok: true, delivery: { mode: 'chat', chatId: 'live-1' } })
  })

  test('supports live chat switching, relay model/agent/effort updates, and snapshot sync', () => {
    const route = makeReroute()
    let draft = defaultNeedsYouRouteDraft(route)
    draft = selectNeedsYouLiveChat(draft, route, 'live-2')
    assert.equal(draft.liveChatId, 'live-2')
    assert.equal(selectNeedsYouLiveChat(draft, route, 'unknown').liveChatId, 'live-2')

    draft = setNeedsYouRouteMode(draft, route, 'relay')
    draft = applyNeedsYouRelayOptions(draft, makeCatalog(), 'en')
    draft = chooseNeedsYouRelayModel(draft, 'claude-opus-5-5')
    draft = chooseNeedsYouRelayEffort(draft, 'low')
    assert.deepEqual(resolveNeedsYouDelivery(route, draft, 'en'), {
      ok: true,
      delivery: { mode: 'relay', agent: 'antigravity', model: 'claude-opus-5-5', effort: 'low' }
    })

    // Exhausted agent cannot be chosen
    assert.equal(chooseNeedsYouRelayAgent(draft, 'qoder-cn').agent, 'antigravity')
    draft = chooseNeedsYouRelayAgent(draft, 'claude')
    assert.equal(draft.agent, 'claude')
    assert.equal(draft.model, 'claude-sonnet')

    // Snapshot refresh where live-2 disappears repairs liveChatId to remaining candidate
    const refreshed = makeReroute({ liveCandidates: [makeLiveCandidate('live-1')] })
    const synced = syncNeedsYouRouteDraft(refreshed, { ...draft, mode: 'chat', liveChatId: 'live-2' })
    assert.equal(synced.liveChatId, 'live-1')

    const failedLoad = failNeedsYouRelayOptions(beginNeedsYouRelayOptionsLoad(draft), 'RPC timeout')
    assert.equal(failedLoad.optionsLoading, false)
    assert.equal(failedLoad.optionsError, 'RPC timeout')
  })
})

describe('Needs you route section bilingual rendering', () => {
  test('direct route renders empty string', () => {
    assert.equal(renderNeedsYouRouteSection('item:76', { kind: 'direct', chatId: 'c-1' }, undefined), '')
    assert.equal(renderNeedsYouRouteSection('item:76', undefined, undefined), '')
  })

  test('renders warning, live candidate select, relay picker, and read-only Bot default agent hint in en and zh with zero raw keys', () => {
    const route = makeReroute({ botDefaultAgentExhausted: true })
    const chatDraft = defaultNeedsYouRouteDraft(route)
    const relayDraft = applyNeedsYouRelayOptions(setNeedsYouRouteMode(chatDraft, route, 'relay'), makeCatalog(), 'en')

    for (const locale of ['en', 'zh'] as const satisfies readonly Locale[]) {
      const tr = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => t(key, params, locale)
      const chatHtml = renderNeedsYouRouteSection('item:76', route, chatDraft, tr, { now: NOW })
      const relayHtml = renderNeedsYouRouteSection('item:76', route, relayDraft, tr, { now: NOW })
      const noLiveHtml = renderNeedsYouRouteSection(
        'item:76',
        makeReroute({ reason: 'origin_missing_bot_exhausted', liveCandidates: [], botDefaultAgentExhausted: true }),
        undefined,
        tr,
        { now: NOW }
      )

      for (const html of [chatHtml, relayHtml, noLiveHtml]) {
        assert.equal(RAW_KEY_RE.test(html), false, `raw i18n key leaked in ${locale}`)
        assert.equal(html.includes('待审'), false, 'must not contain legacy term 待审')
      }

      assert.ok(chatHtml.includes('data-action="ny-route-mode"'))
      assert.ok(chatHtml.includes('data-action="ny-route-chat"'))
      assert.ok(chatHtml.includes('data-card-id="item:76"'))
      assert.ok(chatHtml.includes('Neon 接管任务'))
      assert.ok(chatHtml.includes('ny-route-bot-hint'))

      assert.ok(relayHtml.includes('data-action="ny-relay-agent"'))
      assert.ok(relayHtml.includes('data-action="ny-relay-model"'))
      assert.ok(relayHtml.includes('data-action="ny-relay-effort"'))
      assert.ok(relayHtml.includes('Gemini 4 Neon'))

      if (locale === 'zh') {
        assert.ok(chatHtml.includes('转投到存活会话'))
        assert.ok(chatHtml.includes('换可用模型新开接力会话回复'))
        assert.ok(chatHtml.includes('主聊天'))
        assert.ok(chatHtml.includes('运行中'))
        assert.ok(chatHtml.includes('Orca Bot 设置'))
        assert.ok(noLiveHtml.includes('暂无可用存活会话'))
      } else {
        assert.ok(chatHtml.includes('Reroute to live chat'))
        assert.ok(chatHtml.includes('Start a new relay chat with another model'))
        assert.ok(chatHtml.includes('Home'))
        assert.ok(chatHtml.includes('Running'))
        assert.ok(chatHtml.includes('Orca Bot Settings'))
        assert.ok(noLiveHtml.includes('No live chat available'))
      }
    }
  })

  test('submit button labels reflect reroute / relay delivery mode in en and zh without changing direct labels', () => {
    const route = makeReroute()
    const chatDraft = defaultNeedsYouRouteDraft(route)
    const relayDraft = setNeedsYouRouteMode(chatDraft, route, 'relay')
    const singleEval = { answeredCount: 1, optionQuestionCount: 1 }
    const multiEval = { answeredCount: 1, optionQuestionCount: 2 }

    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, { kind: 'direct', chatId: 'c-1' }, undefined, false, 'zh'), '确认拍板')
    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, route, chatDraft, false, 'zh'), '确认拍板并转投')
    assert.equal(formatNeedsYouSubmitLabel(multiEval, 2, route, chatDraft, false, 'zh'), '确认拍板并转投（已选 1/2 项）')
    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, route, relayDraft, false, 'zh'), '确认拍板并新开接力')
    assert.equal(formatNeedsYouSubmitLabel(multiEval, 2, route, relayDraft, false, 'zh'), '确认拍板并新开接力（已选 1/2 项）')
    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, route, chatDraft, true, 'zh'), '提交中…')
    assert.equal(formatNeedsYouDecisionSubmitLabel({ kind: 'direct', chatId: 'c-1' }, undefined, 'zh'), '提交拍板')
    assert.equal(formatNeedsYouDecisionSubmitLabel(route, chatDraft, 'zh'), '提交并转投')
    assert.equal(formatNeedsYouDecisionSubmitLabel(route, relayDraft, 'zh'), '提交并新开接力')

    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, { kind: 'direct', chatId: 'c-1' }, undefined, false, 'en'), 'Confirm Decision')
    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, route, chatDraft, false, 'en'), 'Confirm & Reroute')
    assert.equal(formatNeedsYouSubmitLabel(multiEval, 2, route, chatDraft, false, 'en'), 'Confirm & Reroute (1/2)')
    assert.equal(formatNeedsYouSubmitLabel(singleEval, 1, route, relayDraft, false, 'en'), 'Confirm & Start Relay')
    assert.equal(formatNeedsYouSubmitLabel(multiEval, 2, route, relayDraft, false, 'en'), 'Confirm & Start Relay (1/2)')
    assert.equal(formatNeedsYouDecisionSubmitLabel(route, chatDraft, 'en'), 'Send & Reroute')
    assert.equal(formatNeedsYouDecisionSubmitLabel(route, relayDraft, 'en'), 'Send & Start Relay')
  })
})
