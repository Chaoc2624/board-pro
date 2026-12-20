import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { buildBatchRelayPlan } from '../batchRelay'
import { setLocale } from '../i18n/index'
import { zh } from '../i18n/zh'
import type { NeedsYouReplyRoute, ResumeAgentOption, ReviewCard } from '../protocol'
import {
  applyBatchRelayOptions,
  applyBatchRelayResult,
  openBatchRelayDrawer,
  renderBatchRelayDrawer,
  renderBatchRelaySubbarButton
} from './batchRelayDrawer'
import {
  applyNeedsYouRelayOptions,
  defaultNeedsYouRouteDraft,
  renderNeedsYouRouteSection,
  setNeedsYouRouteMode
} from './needsYouRouteUi'
import { renderModelSwitchButton } from './quotaSwitcher'
import { applyOptions, createSwitcherState, renderSplitResume, renderSwitcher } from './resumeSwitcher'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PANEL_TS = readFileSync(path.join(__dirname, 'panel.ts'), 'utf8')
const PANEL_HTML = readFileSync(path.join(__dirname, 'panel.html'), 'utf8')

const RAW_KEY_RE = /\b(?:panel|card|resume|worker|cli|quota|interruption|common)\.[a-z][a-zA-Z0-9.]*\b/

const SAMPLE_AGENTS: ResumeAgentOption[] = [
  {
    id: 'qoder-cn',
    name: 'Qoder CN',
    isCurrent: true,
    quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: null, exhausted: true },
    models: [{ id: 'qoder-1', label: 'Qoder 1', isDefault: true, efforts: [] }]
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 12, sessionPercent: 12, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        isDefault: true,
        efforts: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' }
        ],
        defaultEffort: 'high'
      }
    ]
  }
]

function makeReviewCard(overrides: Partial<ReviewCard> & Pick<ReviewCard, 'id'>): ReviewCard {
  const now = Date.now() - 5_000
  return {
    kind: 'chat',
    bucket: 'review',
    rawState: 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'folder:bot-doc',
    workspace: 'DocBot',
    repo: 'Bots',
    paneKey: 'pane-1',
    title: overrides.title || overrides.id,
    agent: 'qoder-cn',
    promptPreview: '执行任务',
    replyPreview: '403 pricingUrl',
    updatedAt: now,
    reviewSinceAt: now,
    completedAt: null,
    interruption: { kind: 'quota', label: '配额不足', detail: '403 pricingUrl' },
    ...overrides
  }
}

describe('Panel quota-relay wiring & bilingual rendering regression', () => {
  test('panel.ts and panel.html wire all Needs-you route actions, batch relay drawer actions, and ORIGIN_SESSION_UNAVAILABLE recovery', () => {
    assert.ok(PANEL_HTML.includes('id="batch-relay-root"'), 'panel.html mounts batch-relay-root')

    const requiredActions = [
      'ny-route-mode',
      'ny-route-chat',
      'ny-relay-agent',
      'ny-relay-model',
      'ny-relay-effort',
      'batch-relay-open',
      'batch-relay-open-tree',
      'batch-relay-close',
      'batch-relay-mode',
      'batch-relay-filter',
      'batch-relay-picker-toggle',
      'batch-relay-tree-expand',
      'batch-relay-group-toggle',
      'batch-relay-dismiss-notices',
      'batch-relay-toggle',
      'batch-relay-select-all',
      'batch-relay-select-recommended',
      'batch-relay-clear',
      'batch-relay-agent',
      'batch-relay-model',
      'batch-relay-effort',
      'batch-relay-submit',
      'batch-relay-retry-failed'
    ]
    for (const action of requiredActions) {
      assert.ok(PANEL_TS.includes(`'${action}'`), `panel.ts must delegate data-action="${action}"`)
    }

    assert.ok(PANEL_TS.includes('renderNeedsYouRouteSection('), 'panel.ts renders Needs you route section')
    assert.ok(PANEL_TS.includes('resolveNeedsYouDelivery('), 'panel.ts resolves delivery before item.answer')
    assert.ok(PANEL_TS.includes("code === 'ORIGIN_SESSION_UNAVAILABLE'"), 'panel.ts recovers on ORIGIN_SESSION_UNAVAILABLE')
    assert.ok(PANEL_TS.includes('renderBatchRelaySubbarButton('), 'panel.ts renders subbar batch relay button')
    assert.ok(PANEL_TS.includes('renderBatchRelayDrawer('), 'panel.ts renders batch relay drawer')
    assert.ok(PANEL_TS.includes("'board.batchRelayOptions'"), 'panel.ts loads batch relay model options')
    assert.ok(PANEL_TS.includes("'board.batchRelay'"), 'panel.ts submits batch relay requests')
    assert.ok(PANEL_TS.includes("'batchRelay.progress'"), 'panel.ts listens to streaming batchRelay.progress events')
  })

  test('bilingual rendering for Needs-you reroute, Bot switcher, coordinator fallback warning, and batch relay drawer has zero raw-key leaks and zero legacy 待审 wording', () => {
    const route: NeedsYouReplyRoute = {
      kind: 'reroute_required',
      reason: 'origin_quota',
      originChatId: 'chat:dead',
      originAgent: 'qoder-cn',
      botDefaultAgentExhausted: true,
      botWorktreeId: 'folder:bot-doc',
      liveCandidates: [
        {
          sessionId: 'chat:live-1',
          title: 'Neon 存活会话',
          agent: 'antigravity',
          rawState: 'working',
          isHomeChat: false,
          updatedAt: Date.now()
        }
      ]
    }

    const botCard = makeReviewCard({ id: 'bot-1', resumeSwitch: 'native', isBotChat: true, botName: 'DocBot' })
    const workerCard = makeReviewCard({
      id: 'worker-1',
      resumeSwitch: 'worker',
      resumeCoordinator: 'DocBot',
      parentSessionId: 'bot-1'
    })
    const noticeCard = makeReviewCard({
      id: 'notice-1',
      resumeSwitch: 'native',
      isBotChat: true,
      isHomeChat: true,
      isSystemNotice: true
    })
    const plan = buildBatchRelayPlan([botCard, workerCard, noticeCard])

    for (const locale of ['en', 'zh'] as const) {
      const chatDraft = defaultNeedsYouRouteDraft(route)
      const nyChatHtml = renderNeedsYouRouteSection('item:76', route, chatDraft, locale)
      const relayDraft = applyNeedsYouRelayOptions(
        setNeedsYouRouteMode(chatDraft, route, 'relay'),
        { ok: true, agents: SAMPLE_AGENTS, recommendedAgent: 'antigravity', prefs: { byAgent: {} } },
        locale
      )
      const nyRelayHtml = renderNeedsYouRouteSection('item:76', route, relayDraft, locale)

      setLocale(locale)
      const botResumeHtml = renderSplitResume(botCard, { busy: false, resuming: false })
      assert.equal(botResumeHtml.includes('data-action="rs-toggle"'), false, 'Continue button must not duplicate dropdown caret')
      assert.equal(botResumeHtml.includes('split-btn'), false)
      const botSwitchHtml = renderModelSwitchButton(botCard, { busy: false, open: false, locale })
      assert.ok(botSwitchHtml.includes('data-action="rs-toggle"'), 'Switch quota & continue button must open searchable modal directly')

      const coordWarnState = applyOptions(createSwitcherState('worker-1'), {
        ok: true,
        agents: SAMPLE_AGENTS,
        currentAgent: 'qoder-cn',
        recommendedAgent: 'antigravity',
        prefs: { byAgent: {} },
        route: 'relay',
        coordinator: 'DocBot',
        fallbackReasonCode: 'coordinator_interrupted',
        fallbackReason:
          locale === 'zh'
            ? '原协调者「DocBot」已中断，将改由新模型在原 worktree 直接接力'
            : 'Coordinator "DocBot" is interrupted — launching directly in this worktree'
      })
      const switcherHtml = renderSwitcher(coordWarnState, Date.now(), locale)
      assert.ok(switcherHtml.includes('rs-note is-warn'), 'coordinator interruption must render warning note')

      const subbarBtnHtml = renderBatchRelaySubbarButton(plan, 3, locale)
      let drawerState = openBatchRelayDrawer(plan)
      drawerState = applyBatchRelayOptions(
        drawerState,
        { ok: true, agents: SAMPLE_AGENTS, recommendedAgent: 'antigravity', prefs: { byAgent: {} } },
        locale
      )
      drawerState = applyBatchRelayResult(drawerState, {
        ok: false,
        succeededCount: 1,
        skippedCount: 0,
        failedCount: 1,
        results: [
          { cardId: 'worker-1', title: 'worker-1', status: 'succeeded', route: 'relay', message: 'ok' },
          { cardId: 'bot-1', title: 'bot-1', status: 'failed', message: 'launch error' }
        ]
      })
      const drawerHtml = renderBatchRelayDrawer(drawerState, plan, locale)

      for (const html of [nyChatHtml, nyRelayHtml, botResumeHtml, botSwitchHtml, switcherHtml, subbarBtnHtml, drawerHtml]) {
        assert.equal(RAW_KEY_RE.test(html), false, `raw i18n key leaked in ${locale}: ${html.slice(0, 160)}`)
        assert.equal(html.includes('待审'), false, `legacy term 待审 must not appear in ${locale}`)
      }
    }

    setLocale('en')

    for (const [key, value] of Object.entries(zh)) {
      if (
        key.startsWith('card.needsYouRoute.') ||
        key.startsWith('resume.batch.') ||
        key.startsWith('worker.batchRelay.') ||
        key === 'panel.review.subbar.batchRelay' ||
        key === 'panel.review.subbar.batchRelayTitle'
      ) {
        assert.equal(value.includes('待审'), false, `zh dictionary key ${key} must use 未读 instead of 待审`)
      }
    }
  })
})
