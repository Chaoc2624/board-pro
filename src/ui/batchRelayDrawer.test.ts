import { assert, describe, test } from 'orca/testing'
import { t, type Locale } from '../i18n/index'
import type {
  BatchRelayCandidate,
  BatchRelayOptionsResult,
  BatchRelayPlan,
  BatchRelayResult,
  ResumeAgentOption,
  ResumeModelOption
} from '../protocol'
import {
  applyBatchRelayOptions,
  applyBatchRelayResult,
  applyCachedBatchRelayOptions,
  beginBatchRelaySubmit,
  canSubmitBatchRelay,
  chooseBatchRelayAgent,
  chooseBatchRelayEffort,
  chooseBatchRelayModel,
  clearBatchRelaySelection,
  closeBatchRelayDrawer,
  createBatchRelayDrawerState,
  failBatchRelayOptions,
  failBatchRelaySubmit,
  interruptionToneClass,
  mergeBatchRelayOptions,
  openBatchRelayDrawer,
  renderBatchRelayDrawer,
  renderBatchRelaySubbarButton,
  selectAllBatchRelayItems,
  selectFailedBatchRelayItems,
  selectRecommendedBatchRelayItems,
  shouldShowBatchRelaySubbarButton,
  syncBatchRelayDrawerPlan,
  toggleBatchRelayItem
} from './batchRelayDrawer'

const NOW = 1_800_000_000_000
const RAW_KEY_RE = /\b(?:card|resume|panel|common|interruption|worker)\.[a-z][a-zA-Z0-9._-]+\b/

function makeModel(id: string, label: string, over: Partial<ResumeModelOption> = {}): ResumeModelOption {
  return {
    id,
    label,
    isDefault: false,
    efforts: [
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' }
    ],
    defaultEffort: 'high',
    ...over
  }
}

function makeOptions(): BatchRelayOptionsResult {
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
      quota: { status: 'ok', usedPercent: 18, sessionPercent: 18, weeklyPercent: null, resetsAt: null, exhausted: false },
      models: [
        makeModel('gemini-4-neon', 'Gemini 4 Neon', { isDefault: true }),
        makeModel('claude-opus', 'Claude Opus 5.5')
      ]
    },
    {
      id: 'codex',
      name: 'Codex',
      isCurrent: false,
      quota: { status: 'ok', usedPercent: 40, sessionPercent: 40, weeklyPercent: null, resetsAt: null, exhausted: false },
      models: [makeModel('gpt-5-codex', 'GPT-5 Codex', { isDefault: true })]
    }
  ]
  return {
    ok: true,
    agents,
    recommendedAgent: 'antigravity',
    prefs: { byAgent: {} }
  }
}

function makeCandidate(cardId: string, over: Partial<BatchRelayCandidate> = {}): BatchRelayCandidate {
  return {
    cardId,
    title: `Task ${cardId}`,
    workspace: 'board-pro',
    agent: 'qoder-cn',
    interruptionKind: 'quota',
    role: 'worker',
    defaultSelected: true,
    ...over
  }
}

function makePlan(): BatchRelayPlan {
  const candidates: BatchRelayCandidate[] = [
    makeCandidate('chat:w1', { title: 'Worker A', role: 'worker', defaultSelected: true }),
    makeCandidate('chat:w2', { title: 'Worker B', role: 'worker', interruptionKind: 'failed', defaultSelected: true }),
    makeCandidate('chat:coord', {
      title: 'Bot 主控',
      workspace: 'Bot Workspace',
      role: 'bot_chat',
      defaultSelected: false,
      exclusionReason: 'covered_by_workers',
      coveredWorkerCount: 2
    }),
    makeCandidate('chat:notice', {
      title: 'Side chat failed: Worker A',
      workspace: 'Bot Workspace',
      role: 'bot_chat',
      defaultSelected: false,
      exclusionReason: 'system_notice'
    })
  ]
  return {
    candidates,
    defaultSelectedIds: ['chat:w1', 'chat:w2'],
    skippedSystemNoticeCount: 1,
    dedupedCoordinatorCount: 1
  }
}

describe('batch relay subbar trigger threshold', () => {
  test('renders nothing when eligibleCount < 2 or candidates empty; renders compact button when >= 2', () => {
    const plan = makePlan()
    assert.equal(shouldShowBatchRelaySubbarButton(plan, 0), false)
    assert.equal(shouldShowBatchRelaySubbarButton(plan, 1), false)
    assert.equal(renderBatchRelaySubbarButton(plan, 1, 'zh'), '')

    const emptyPlan: BatchRelayPlan = {
      candidates: [],
      defaultSelectedIds: [],
      skippedSystemNoticeCount: 0,
      dedupedCoordinatorCount: 0
    }
    assert.equal(shouldShowBatchRelaySubbarButton(emptyPlan, 3), false)
    assert.equal(renderBatchRelaySubbarButton(emptyPlan, 3, 'zh'), '')

    assert.equal(shouldShowBatchRelaySubbarButton(plan, 2), true)
    const zhBtn = renderBatchRelaySubbarButton(plan, 2, 'zh')
    assert.ok(zhBtn.includes('data-action="batch-relay-open"'))
    assert.ok(zhBtn.includes('批量换模型继续 (2)'))
    assert.equal(zhBtn.includes('待审'), false)

    const enBtn = renderBatchRelaySubbarButton(plan, 2, 'en')
    assert.ok(enBtn.includes('Batch relay (2)'))

    // If all candidates are excluded by default (defaultSelectedIds empty) but >=2 eligible exist, show candidate count
    const allExcludedPlan: BatchRelayPlan = {
      candidates: [makeCandidate('c1', { defaultSelected: false, exclusionReason: 'system_notice' }), makeCandidate('c2', { defaultSelected: false, exclusionReason: 'system_notice' })],
      defaultSelectedIds: [],
      skippedSystemNoticeCount: 2,
      dedupedCoordinatorCount: 0
    }
    assert.ok(renderBatchRelaySubbarButton(allExcludedPlan, 2, 'en').includes('Batch relay (2)'))
  })
})

describe('batch relay drawer state transitions', () => {
  test('opens with defaultSelectedIds (skipping system_notice & covered_by_workers) and supports manual selection changes', () => {
    const plan = makePlan()
    let st = openBatchRelayDrawer(plan)
    assert.equal(st.open, true)
    assert.equal(st.optionsLoading, true)
    assert.deepEqual([...st.selectedIds], ['chat:w1', 'chat:w2'])
    assert.equal(canSubmitBatchRelay(st), false)

    st = applyBatchRelayOptions(st, makeOptions(), 'zh')
    assert.equal(st.optionsLoading, false)
    assert.equal(st.agent, 'antigravity')
    assert.equal(st.model, 'gemini-4-neon')
    assert.equal(st.effort, 'high')
    assert.equal(canSubmitBatchRelay(st), true)

    // Manual override: include excluded coordinator, uncheck Worker B
    st = toggleBatchRelayItem(st, 'chat:coord')
    st = toggleBatchRelayItem(st, 'chat:w2')
    assert.deepEqual([...st.selectedIds].sort(), ['chat:coord', 'chat:w1'])

    // Bulk shortcuts
    st = selectAllBatchRelayItems(st, plan)
    assert.equal(st.selectedIds.size, 4)
    st = clearBatchRelaySelection(st)
    assert.equal(st.selectedIds.size, 0)
    assert.equal(canSubmitBatchRelay(st), false)
    st = selectRecommendedBatchRelayItems(st, plan)
    assert.deepEqual([...st.selectedIds], ['chat:w1', 'chat:w2'])

    // Model / Agent / Effort switching respects exhausted agent guard
    assert.equal(chooseBatchRelayAgent(st, 'qoder-cn').agent, 'antigravity')
    st = chooseBatchRelayModel(st, 'claude-opus')
    st = chooseBatchRelayEffort(st, 'medium')
    assert.equal(st.model, 'claude-opus')
    assert.equal(st.effort, 'medium')
    st = chooseBatchRelayAgent(st, 'codex')
    assert.equal(st.agent, 'codex')
    assert.equal(st.model, 'gpt-5-codex')

    // Plan sync drops vanished card IDs cleanly
    const shrunk: BatchRelayPlan = { ...plan, candidates: [plan.candidates[0]], defaultSelectedIds: ['chat:w1'] }
    assert.deepEqual([...syncBatchRelayDrawerPlan(st, shrunk).selectedIds], ['chat:w1'])

    st = closeBatchRelayDrawer(st)
    assert.equal(st.open, false)
  })

  test('submit validation, per-item results, and one-click failed-only retry state transition', () => {
    const plan = makePlan()
    let st = applyBatchRelayOptions(openBatchRelayDrawer(plan), makeOptions(), 'zh')

    // Empty selection fails validation
    const emptySubmit = beginBatchRelaySubmit(clearBatchRelaySelection(st), 'zh')
    assert.equal(emptySubmit.ok, false)
    if (!emptySubmit.ok) assert.ok(emptySubmit.reason.includes('至少勾选 1 项'))

    // Valid submit builds BatchRelayInput and locks submitting
    const started = beginBatchRelaySubmit(st, 'zh')
    assert.equal(started.ok, true)
    if (!started.ok) return
    assert.deepEqual(started.input, {
      cardIds: ['chat:w1', 'chat:w2'],
      agent: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high'
    })
    assert.equal(started.state.submitting, true)
    assert.equal(canSubmitBatchRelay(started.state), false)

    // Partial failure result keeps failed items selected and supports selectFailedBatchRelayItems
    const partialResult: BatchRelayResult = {
      ok: true,
      succeededCount: 1,
      skippedCount: 0,
      failedCount: 1,
      results: [
        { cardId: 'chat:w1', title: 'Worker A', status: 'succeeded', route: 'relay', newSessionId: 's-new-1', message: '已转交 Antigravity 新会话接力' },
        { cardId: 'chat:w2', title: 'Worker B', status: 'failed', message: 'launch timeout' }
      ]
    }
    let after = applyBatchRelayResult(started.state, partialResult)
    assert.equal(after.submitting, false)
    assert.deepEqual([...after.selectedIds], ['chat:w2'])
    assert.equal(canSubmitBatchRelay(after), true)

    // Even if user changes selection, selectFailedBatchRelayItems restores failed-only set
    after = selectAllBatchRelayItems(after, plan)
    assert.equal(after.selectedIds.size, 4)
    after = selectFailedBatchRelayItems(after)
    assert.deepEqual([...after.selectedIds], ['chat:w2'])

    // Error handling helpers
    const optErr = failBatchRelayOptions(openBatchRelayDrawer(plan), 'catalog failed')
    assert.equal(optErr.optionsError, 'catalog failed')
    const subErr = failBatchRelaySubmit(started.state, 'network error')
    assert.equal(subErr.submitting, false)
    assert.equal(subErr.validationError, 'network error')
  })
})

describe('batch relay drawer bilingual rendering', () => {
  test('closed state renders empty string; open state renders candidates, exclusion badges, model picker, and partial-failure results in en and zh without raw keys', () => {
    const plan = makePlan()
    assert.equal(renderBatchRelayDrawer(createBatchRelayDrawerState(), plan), '')

    const partialResult: BatchRelayResult = {
      ok: true,
      succeededCount: 1,
      skippedCount: 1,
      failedCount: 1,
      results: [
        { cardId: 'chat:w1', title: 'Worker A', status: 'succeeded', route: 'relay', message: 'Relayed' },
        { cardId: 'chat:coord', title: 'Bot 主控', status: 'skipped', message: 'Already handed off' },
        { cardId: 'chat:w2', title: 'Worker B', status: 'failed', message: 'Timeout' }
      ]
    }

    for (const locale of ['en', 'zh'] as const satisfies readonly Locale[]) {
      const tr = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => t(key, params, locale)
      const ready = applyBatchRelayOptions(openBatchRelayDrawer(plan), makeOptions(), tr)
      const done = applyBatchRelayResult(ready, partialResult)

      const readyHtml = renderBatchRelayDrawer(ready, plan, tr, { now: NOW })
      const doneHtml = renderBatchRelayDrawer(done, plan, tr, { now: NOW })

      for (const html of [readyHtml, doneHtml]) {
        assert.equal(RAW_KEY_RE.test(html), false, `raw i18n key leaked in ${locale}`)
        assert.equal(html.includes('待审'), false, 'must not contain legacy term 待审')
      }

      for (const action of [
        'batch-relay-close',
        'batch-relay-toggle',
        'batch-relay-select-all',
        'batch-relay-select-recommended',
        'batch-relay-clear',
        'batch-relay-agent',
        'batch-relay-model',
        'batch-relay-effort',
        'batch-relay-submit'
      ]) {
        assert.ok(readyHtml.includes(`data-action="${action}"`), `missing action ${action}`)
      }
      assert.ok(doneHtml.includes('data-action="batch-relay-retry-failed"'))
      assert.ok(doneHtml.includes('br-result-row is-succeeded'))
      assert.ok(doneHtml.includes('br-result-row is-skipped'))
      assert.ok(doneHtml.includes('br-result-row is-failed'))

      if (locale === 'zh') {
        assert.ok(readyHtml.includes('批量换模型继续'))
        assert.ok(readyHtml.includes('系统通知（默认跳过）'))
        assert.ok(readyHtml.includes('已由 2 个子任务覆盖'))
        assert.ok(readyHtml.includes('开始批量接力 (2)'))
        assert.ok(doneHtml.includes('重试失败项 (1)'))
      } else {
        assert.ok(readyHtml.includes('Batch Model Relay'))
        assert.ok(readyHtml.includes('System notice (skipped by default)'))
        assert.ok(readyHtml.includes('Covered by 2 subtasks'))
        assert.ok(readyHtml.includes('Relay 2 tasks'))
        assert.ok(doneHtml.includes('Retry failed (1)'))
      }
    }
  })

  test('renders semantic tone classes and localized badges for all 5 InterruptionKinds in en and zh', () => {
    assert.equal(interruptionToneClass('quota'), 'is-quota')
    assert.equal(interruptionToneClass('network'), 'is-warn')
    assert.equal(interruptionToneClass('stalled'), 'is-warn')
    assert.equal(interruptionToneClass('failed'), 'is-failed')
    assert.equal(interruptionToneClass('cancelled'), 'is-failed')

    const allKindsPlan: BatchRelayPlan = {
      candidates: [
        makeCandidate('chat:k-quota', { title: 'Quota task', interruptionKind: 'quota' }),
        makeCandidate('chat:k-net', { title: 'Net task', interruptionKind: 'network' }),
        makeCandidate('chat:k-cancel', { title: 'Cancel task', interruptionKind: 'cancelled' }),
        makeCandidate('chat:k-fail', { title: 'Fail task', interruptionKind: 'failed' }),
        makeCandidate('chat:k-stall', { title: 'Stall task', interruptionKind: 'stalled' })
      ],
      defaultSelectedIds: ['chat:k-quota', 'chat:k-net', 'chat:k-cancel', 'chat:k-fail', 'chat:k-stall'],
      skippedSystemNoticeCount: 0,
      dedupedCoordinatorCount: 0
    }

    for (const locale of ['en', 'zh'] as const satisfies readonly Locale[]) {
      const tr = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => t(key, params, locale)
      const st = openBatchRelayDrawer(allKindsPlan, makeOptions())
      const html = renderBatchRelayDrawer(st, allKindsPlan, tr, { now: NOW })
      assert.equal(RAW_KEY_RE.test(html), false)

      const expected: Array<[string, string, Parameters<typeof t>[0]]> = [
        ['quota', 'is-quota', 'interruption.quota'],
        ['network', 'is-warn', 'interruption.network'],
        ['cancelled', 'is-failed', 'interruption.cancelled'],
        ['failed', 'is-failed', 'interruption.failed'],
        ['stalled', 'is-warn', 'interruption.stalled']
      ]
      for (const [kind, tone, i18nKey] of expected) {
        const label = tr(i18nKey)
        assert.ok(
          html.includes(`<span class="br-intr-tag ${tone}" data-interruption-kind="${kind}">${label}</span>`),
          `expected ${kind} (${tone}) badge with label "${label}" in ${locale}`
        )
      }
    }
  })

  test('applyCachedBatchRelayOptions opens in 0ms without loading state, and mergeBatchRelayOptions preserves user selection & model draft', () => {
    const plan = makePlan()

    // Cold cache leaves optionsLoading=true
    const cold = applyCachedBatchRelayOptions(openBatchRelayDrawer(plan), null)
    assert.equal(cold.optionsLoading, true)
    assert.equal(applyCachedBatchRelayOptions(cold, { agents: [], prefs: { byAgent: {} } }).optionsLoading, true)

    // Warm catalog hydrates immediately (0ms skip loading) and picks lowest-usage agent
    const warmCatalog = { agents: makeOptions().agents, prefs: { byAgent: {} } }
    let st = applyCachedBatchRelayOptions(openBatchRelayDrawer(plan), warmCatalog)
    assert.equal(st.optionsLoading, false)
    assert.equal(st.optionsRefreshing, true)
    assert.equal(st.agent, 'antigravity')
    assert.equal(st.model, 'gemini-4-neon')
    assert.equal(canSubmitBatchRelay(st), true)

    const warmHtml = renderBatchRelayDrawer(st, plan, 'zh', { now: NOW })
    assert.equal(warmHtml.includes('正在读取 Agent'), false)
    assert.ok(warmHtml.includes('18%'))

    // User toggles checkboxes and switches model/effort before background SWR resolves
    st = toggleBatchRelayItem(st, 'chat:coord')
    st = toggleBatchRelayItem(st, 'chat:w2')
    st = chooseBatchRelayAgent(st, 'codex')
    st = chooseBatchRelayEffort(st, 'medium')
    assert.equal(st.userTouchedModel, true)
    assert.deepEqual([...st.selectedIds].sort(), ['chat:coord', 'chat:w1'])

    // Background SWR returns updated quota % and an extra model while recommending antigravity
    const fresh: BatchRelayOptionsResult = {
      ok: true,
      recommendedAgent: 'antigravity',
      prefs: { byAgent: {} },
      agents: [
        makeOptions().agents[0],
        {
          ...makeOptions().agents[1],
          quota: { status: 'ok', usedPercent: 52, sessionPercent: 52, weeklyPercent: null, resetsAt: null, exhausted: false }
        },
        {
          ...makeOptions().agents[2],
          quota: { status: 'ok', usedPercent: 61, sessionPercent: 61, weeklyPercent: null, resetsAt: null, exhausted: false },
          models: [
            makeModel('gpt-5-codex', 'GPT-5 Codex', { isDefault: true }),
            makeModel('gpt-5-mini', 'GPT-5 Mini')
          ]
        }
      ]
    }

    const merged = mergeBatchRelayOptions(st, fresh, 'zh')
    assert.equal(merged.optionsLoading, false)
    assert.equal(merged.optionsRefreshing, false)
    assert.deepEqual([...merged.selectedIds].sort(), ['chat:coord', 'chat:w1'])
    assert.equal(merged.agent, 'codex')
    assert.equal(merged.model, 'gpt-5-codex')
    assert.equal(merged.effort, 'medium')
    assert.equal(merged.options?.agents.find((a) => a.id === 'codex')?.quota.usedPercent, 61)
    assert.equal(merged.options?.agents.find((a) => a.id === 'codex')?.models.length, 2)

    const mergedHtml = renderBatchRelayDrawer(merged, plan, 'zh', { now: NOW })
    assert.ok(mergedHtml.includes('61%'))
    assert.ok(mergedHtml.includes('GPT-5 Mini'))

    // Failed SWR when warm cache exists keeps usable options & selections intact
    const failedWarm = mergeBatchRelayOptions(merged, { ok: false, message: 'transient error', agents: [], recommendedAgent: null, prefs: { byAgent: {} } }, 'zh')
    assert.equal(failedWarm.optionsRefreshing, false)
    assert.equal(failedWarm.optionsError, null)
    assert.equal(failedWarm.options?.ok, true)
    assert.equal(failedWarm.agent, 'codex')
    assert.deepEqual([...failedWarm.selectedIds].sort(), ['chat:coord', 'chat:w1'])

    // If user's chosen agent becomes exhausted in fresh quota, fallback picks recommended agent while keeping selectedIds
    const codexExhausted: BatchRelayOptionsResult = {
      ...fresh,
      agents: fresh.agents.map((a) =>
        a.id === 'codex'
          ? { ...a, quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: null, exhausted: true } }
          : a
      )
    }
    const rebalanced = mergeBatchRelayOptions(merged, codexExhausted, 'zh')
    assert.equal(rebalanced.agent, 'antigravity')
    assert.equal(rebalanced.model, 'gemini-4-neon')
    assert.deepEqual([...rebalanced.selectedIds].sort(), ['chat:coord', 'chat:w1'])

    // Failed SWR on cold state surfaces optionsError
    const failedCold = mergeBatchRelayOptions(openBatchRelayDrawer(plan), { ok: false, message: 'catalog down', agents: [], recommendedAgent: null, prefs: { byAgent: {} } }, 'zh')
    assert.equal(failedCold.optionsLoading, false)
    assert.equal(failedCold.optionsError, 'catalog down')
  })
})
