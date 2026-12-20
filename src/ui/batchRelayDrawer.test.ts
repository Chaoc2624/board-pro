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
  applyBatchRelayProgress,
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
  renderBatchRelayPickerLists,
  renderBatchRelaySubbarButton,
  selectAllBatchRelayItems,
  selectFailedBatchRelayItems,
  selectRecommendedBatchRelayItems,
  setBatchRelayFilter,
  setBatchRelayMode,
  setBatchRelayPickerQuery,
  shouldShowBatchRelaySubbarButton,
  syncBatchRelayDrawerPlan,
  toggleBatchRelayDismissNotices,
  toggleBatchRelayGroup,
  toggleBatchRelayItem,
  toggleBatchRelayPicker,
  toggleBatchRelayTreeExpand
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
    topologyRole: 'standalone',
    defaultSelected: true,
    ...over
  }
}

function makePlan(): BatchRelayPlan {
  const candidates: BatchRelayCandidate[] = [
    makeCandidate('chat:coord', {
      title: 'Bot 主控',
      workspace: 'Bot Workspace',
      role: 'bot_chat',
      topologyRole: 'root_takeover',
      defaultSelected: true,
      coveredWorkerCount: 2,
      coveredDescendantIds: ['chat:w1', 'chat:w2']
    }),
    makeCandidate('chat:w1', {
      title: 'Worker A',
      role: 'worker',
      topologyRole: 'leaf_handoff',
      defaultSelected: false,
      exclusionReason: 'covered_by_ancestor',
      coveredByAncestorId: 'chat:coord',
      parentCardId: 'chat:coord'
    }),
    makeCandidate('chat:w2', {
      title: 'Worker B',
      role: 'worker',
      interruptionKind: 'failed',
      topologyRole: 'leaf_handoff',
      defaultSelected: false,
      exclusionReason: 'covered_by_ancestor',
      coveredByAncestorId: 'chat:coord',
      parentCardId: 'chat:coord'
    }),
    makeCandidate('chat:leaf-live', {
      title: 'Running Parent Worker',
      role: 'worker',
      topologyRole: 'leaf_handoff',
      defaultSelected: true,
      parentIsWorking: true,
      workingParentId: 'chat:live-parent',
      workingParentTitle: '主任务 Running'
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
    defaultSelectedIds: ['chat:coord', 'chat:leaf-live'],
    skippedSystemNoticeCount: 1,
    dedupedCoordinatorCount: 0,
    coveredDescendantCount: 2,
    systemNoticeIds: ['chat:notice'],
    trees: [
      {
        id: 'takeover:chat:coord',
        kind: 'takeover_tree',
        rootId: 'chat:coord',
        rootTitle: 'Bot 主控',
        parentIsWorking: false,
        memberCardIds: ['chat:coord', 'chat:w1', 'chat:w2']
      },
      {
        id: 'working:live-parent',
        kind: 'working_parent_group',
        rootId: 'chat:live-parent',
        rootTitle: '主任务 Running',
        parentIsWorking: true,
        memberCardIds: ['chat:leaf-live']
      }
    ]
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
    assert.ok(zhBtn.includes('批量交接 (2)'))
    assert.equal(zhBtn.includes('待审'), false)

    const enBtn = renderBatchRelaySubbarButton(plan, 2, 'en')
    assert.ok(enBtn.includes('Batch handoff (2)'))

    const allExcludedPlan: BatchRelayPlan = {
      candidates: [
        makeCandidate('c1', { defaultSelected: false, exclusionReason: 'system_notice' }),
        makeCandidate('c2', { defaultSelected: false, exclusionReason: 'system_notice' })
      ],
      defaultSelectedIds: [],
      skippedSystemNoticeCount: 2,
      dedupedCoordinatorCount: 0
    }
    assert.ok(renderBatchRelaySubbarButton(allExcludedPlan, 2, 'en').includes('Batch handoff (2)'))
  })
})

describe('batch relay drawer state transitions', () => {
  test('enforces anti-stampede mutual exclusion within takeover trees, supports dual modes, searchable picker, and group toggles', () => {
    const plan = makePlan()
    let st = openBatchRelayDrawer(plan)
    assert.equal(st.open, true)
    assert.equal(st.mode, 'relay')
    assert.equal(st.optionsLoading, true)
    assert.deepEqual([...st.selectedIds], ['chat:coord', 'chat:leaf-live'])
    assert.equal(st.dismissNotices, true)
    assert.equal(canSubmitBatchRelay(st, plan), false)

    st = applyBatchRelayOptions(st, makeOptions(), 'zh')
    assert.equal(st.optionsLoading, false)
    assert.equal(st.agent, 'antigravity')
    assert.equal(st.model, 'gemini-4-neon')
    assert.equal(st.effort, 'high')
    assert.equal(canSubmitBatchRelay(st, plan), true)

    // Anti-stampede mutual exclusion: checking covered descendant unchecks root_takeover coordinator!
    st = toggleBatchRelayItem(st, 'chat:w1', plan)
    assert.equal(st.selectedIds.has('chat:w1'), true)
    assert.equal(st.selectedIds.has('chat:coord'), false)
    const warnHtml = renderBatchRelayDrawer(st, plan, 'zh', { now: NOW })
    assert.ok(warnHtml.includes('br-warn-banner'), 'bypassing interrupted coordinator must render inline warning')

    // Re-checking root_takeover coordinator automatically unchecks its covered descendants!
    st = toggleBatchRelayItem(st, 'chat:coord', plan)
    assert.equal(st.selectedIds.has('chat:coord'), true)
    assert.equal(st.selectedIds.has('chat:w1'), false)

    // Group toggle on running parent group
    st = toggleBatchRelayGroup(st, 'working:live-parent', plan)
    assert.equal(st.selectedIds.has('chat:leaf-live'), false)
    st = toggleBatchRelayGroup(st, 'working:live-parent', plan)
    assert.equal(st.selectedIds.has('chat:leaf-live'), true)

    // Bulk shortcuts never simultaneously select ancestor + covered descendants
    st = selectAllBatchRelayItems(st, plan)
    assert.deepEqual([...st.selectedIds].sort(), ['chat:coord', 'chat:leaf-live'])
    st = clearBatchRelaySelection(st)
    st = toggleBatchRelayDismissNotices(st)
    assert.equal(st.selectedIds.size, 0)
    assert.equal(canSubmitBatchRelay(st, plan), false)
    st = selectRecommendedBatchRelayItems(st, plan)
    assert.deepEqual([...st.selectedIds], ['chat:coord', 'chat:leaf-live'])

    // Mode switch to original-model resume does not require model catalog readiness
    st = setBatchRelayMode(st, 'resume')
    assert.equal(st.mode, 'resume')
    assert.equal(canSubmitBatchRelay({ ...st, optionsLoading: true }, plan), true)
    st = setBatchRelayMode(st, 'relay')

    // Filter + tree expand + searchable picker
    st = setBatchRelayFilter(st, 'quota')
    assert.equal(st.filter, 'quota')
    st = setBatchRelayFilter(st, 'all')
    st = toggleBatchRelayTreeExpand(st, 'takeover:chat:coord')
    assert.equal(st.expandedTreeIds.has('takeover:chat:coord'), true)
    st = toggleBatchRelayPicker(st, true)
    assert.equal(st.pickerExpanded, true)
    st = setBatchRelayPickerQuery(st, 'opus')
    const searchHtml = renderBatchRelayPickerLists(st, NOW, 'zh')
    assert.ok(searchHtml.includes('Claude Opus 5.5'))
    assert.equal(searchHtml.includes('GPT-5 Codex'), false)

    // Model / Agent / Effort switching respects exhausted agent guard
    assert.equal(chooseBatchRelayAgent(st, 'qoder-cn').agent, 'antigravity')
    st = chooseBatchRelayModel(st, 'claude-opus', 'antigravity')
    st = chooseBatchRelayEffort(st, 'medium')
    assert.equal(st.model, 'claude-opus')
    assert.equal(st.effort, 'medium')
    st = chooseBatchRelayAgent(st, 'codex')
    assert.equal(st.agent, 'codex')
    assert.equal(st.model, 'gpt-5-codex')

    // Plan sync drops vanished card IDs cleanly
    const shrunk: BatchRelayPlan = { ...plan, candidates: [plan.candidates[0]], defaultSelectedIds: ['chat:coord'] }
    assert.deepEqual([...syncBatchRelayDrawerPlan(st, shrunk).selectedIds], ['chat:coord'])

    st = closeBatchRelayDrawer(st)
    assert.equal(st.open, false)
  })

  test('submit builds takeoverDescendantsByRoot + dismissSystemNoticeIds, tracks live progress, and retries failed items', () => {
    const plan = makePlan()
    let st = applyBatchRelayOptions(openBatchRelayDrawer(plan), makeOptions(), 'zh')

    // Empty selection + dismissNotices off fails validation
    const emptySubmit = beginBatchRelaySubmit(toggleBatchRelayDismissNotices(clearBatchRelaySelection(st)), 'zh', plan)
    assert.equal(emptySubmit.ok, false)
    if (!emptySubmit.ok) assert.ok(emptySubmit.reason.includes('至少勾选 1 项'))

    // Valid relay submit packs takeoverDescendantsByRoot & dismissSystemNoticeIds
    const started = beginBatchRelaySubmit(st, 'zh', plan, 'run-1')
    assert.equal(started.ok, true)
    if (!started.ok) return
    assert.deepEqual(started.input, {
      cardIds: ['chat:coord', 'chat:leaf-live'],
      mode: 'relay',
      agent: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      takeoverDescendantsByRoot: { 'chat:coord': ['chat:w1', 'chat:w2'] },
      dismissSystemNoticeIds: ['chat:notice'],
      runId: 'run-1'
    })
    assert.equal(started.state.submitting, true)
    assert.equal(canSubmitBatchRelay(started.state, plan), false)

    // Streaming progress updates
    const prog = applyBatchRelayProgress(started.state, {
      runId: 'run-1',
      completed: 1,
      total: 2,
      succeededCount: 1,
      skippedCount: 0,
      failedCount: 0,
      latest: { cardId: 'chat:coord', title: 'Bot 主控', status: 'succeeded', route: 'relay', message: '已交接' }
    })
    assert.equal(prog.progress?.completed, 1)
    const progHtml = renderBatchRelayDrawer(prog, plan, 'zh', { now: NOW })
    assert.ok(progHtml.includes('br-progress-box'))
    assert.ok(progHtml.includes('50%'))

    // Partial failure keeps failed items selected and supports selectFailedBatchRelayItems
    const partialResult: BatchRelayResult = {
      ok: false,
      succeededCount: 1,
      skippedCount: 0,
      failedCount: 1,
      results: [
        { cardId: 'chat:coord', title: 'Bot 主控', status: 'succeeded', route: 'relay', newSessionId: 's-new-1', message: '已交接' },
        { cardId: 'chat:leaf-live', title: 'Running Parent Worker', status: 'failed', message: 'launch timeout' }
      ]
    }
    let after = applyBatchRelayResult(prog, partialResult)
    assert.equal(after.submitting, false)
    assert.deepEqual([...after.selectedIds], ['chat:leaf-live'])
    assert.equal(canSubmitBatchRelay(after, plan), true)

    after = selectAllBatchRelayItems(after, plan)
    after = selectFailedBatchRelayItems(after)
    assert.deepEqual([...after.selectedIds], ['chat:leaf-live'])

    // Mode='resume' submit omits model/agent fields
    const resumeSt = setBatchRelayMode(applyBatchRelayOptions(openBatchRelayDrawer(plan), makeOptions(), 'zh'), 'resume')
    const resumeStarted = beginBatchRelaySubmit(resumeSt, 'zh', plan, 'run-resume')
    assert.equal(resumeStarted.ok, true)
    if (resumeStarted.ok) {
      assert.equal(resumeStarted.input.mode, 'resume')
      assert.equal(resumeStarted.input.agent, undefined)
    }

    const optErr = failBatchRelayOptions(openBatchRelayDrawer(plan), 'catalog failed')
    assert.equal(optErr.optionsError, 'catalog failed')
    const subErr = failBatchRelaySubmit(started.state, 'network error')
    assert.equal(subErr.submitting, false)
    assert.equal(subErr.validationError, 'network error')
  })
})

describe('batch relay drawer bilingual rendering', () => {
  test('closed state renders empty string; open state renders mode switch, searchable picker, tree takeover, and results in en and zh without raw keys', () => {
    const plan = makePlan()
    assert.equal(renderBatchRelayDrawer(createBatchRelayDrawerState(), plan), '')

    const partialResult: BatchRelayResult = {
      ok: false,
      succeededCount: 1,
      skippedCount: 1,
      failedCount: 1,
      results: [
        { cardId: 'chat:coord', title: 'Bot 主控', status: 'succeeded', route: 'relay', message: 'Relayed' },
        { cardId: 'chat:notice', title: 'Notice', status: 'skipped', message: 'Skipped' },
        { cardId: 'chat:leaf-live', title: 'Running Parent Worker', status: 'failed', message: 'Timeout' }
      ]
    }

    for (const locale of ['en', 'zh'] as const satisfies readonly Locale[]) {
      const tr = (key: Parameters<typeof t>[0], params?: Parameters<typeof t>[1]) => t(key, params, locale)
      let ready = applyBatchRelayOptions(openBatchRelayDrawer(plan), makeOptions(), tr)
      ready = toggleBatchRelayPicker(ready, true)
      ready = toggleBatchRelayTreeExpand(ready, 'takeover:chat:coord')
      const done = applyBatchRelayResult(ready, partialResult)

      const readyHtml = renderBatchRelayDrawer(ready, plan, tr, { now: NOW })
      const doneHtml = renderBatchRelayDrawer(done, plan, tr, { now: NOW })

      for (const html of [readyHtml, doneHtml]) {
        assert.equal(RAW_KEY_RE.test(html), false, `raw i18n key leaked in ${locale}`)
        assert.equal(html.includes('待审'), false, 'must not contain legacy term 待审')
      }

      for (const action of [
        'batch-relay-close',
        'batch-relay-mode',
        'batch-relay-picker-toggle',
        'batch-relay-toggle',
        'batch-relay-group-toggle',
        'batch-relay-tree-expand',
        'batch-relay-dismiss-notices',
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
      assert.ok(readyHtml.includes('data-br-search="1"'), 'expanded picker must render searchable input')
      assert.equal(readyHtml.includes('<select'), false, 'must not use legacy native <select> in batch drawer')
      assert.ok(doneHtml.includes('data-action="batch-relay-retry-failed"'))
      assert.ok(doneHtml.includes('br-result-row is-succeeded'))
      assert.ok(doneHtml.includes('br-result-row is-skipped'))
      assert.ok(doneHtml.includes('br-result-row is-failed'))

      if (locale === 'zh') {
        assert.ok(readyHtml.includes('批量交接'))
        assert.ok(readyHtml.includes('统一接管 2 个子任务'))
        assert.ok(readyHtml.includes('顺便清理 1 条系统失败通知'))
        assert.ok(readyHtml.includes('开始交接 (2)'))
        assert.ok(doneHtml.includes('重试失败项 (1)'))
      } else {
        assert.ok(readyHtml.includes('Batch Handoff'))
        assert.ok(readyHtml.includes('Takes over 2 subtasks'))
        assert.ok(readyHtml.includes('Also clear 1 system failure notices'))
        assert.ok(readyHtml.includes('Start handoff (2)'))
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

    const cold = applyCachedBatchRelayOptions(openBatchRelayDrawer(plan), null)
    assert.equal(cold.optionsLoading, true)
    assert.equal(applyCachedBatchRelayOptions(cold, { agents: [], prefs: { byAgent: {} } }).optionsLoading, true)

    const warmCatalog = { agents: makeOptions().agents, prefs: { byAgent: {} } }
    let st = applyCachedBatchRelayOptions(openBatchRelayDrawer(plan), warmCatalog)
    assert.equal(st.optionsLoading, false)
    assert.equal(st.optionsRefreshing, true)
    assert.equal(st.agent, 'antigravity')
    assert.equal(st.model, 'gemini-4-neon')
    assert.equal(canSubmitBatchRelay(st, plan), true)

    const warmHtml = renderBatchRelayDrawer(st, plan, 'zh', { now: NOW })
    assert.equal(warmHtml.includes('正在读取 Agent'), false)
    assert.ok(warmHtml.includes('18%'))

    st = toggleBatchRelayPicker(st, true)
    st = toggleBatchRelayItem(st, 'chat:w1', plan)
    st = chooseBatchRelayAgent(st, 'codex')
    st = chooseBatchRelayEffort(st, 'medium')
    assert.equal(st.userTouchedModel, true)
    assert.deepEqual([...st.selectedIds].sort(), ['chat:leaf-live', 'chat:w1'])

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
    assert.deepEqual([...merged.selectedIds].sort(), ['chat:leaf-live', 'chat:w1'])
    assert.equal(merged.agent, 'codex')
    assert.equal(merged.model, 'gpt-5-codex')
    assert.equal(merged.effort, 'medium')

    const mergedHtml = renderBatchRelayDrawer(merged, plan, 'zh', { now: NOW })
    assert.ok(mergedHtml.includes('61%'))
    assert.ok(mergedHtml.includes('GPT-5 Mini'))

    const failedWarm = mergeBatchRelayOptions(
      merged,
      { ok: false, message: 'transient error', agents: [], recommendedAgent: null, prefs: { byAgent: {} } },
      'zh'
    )
    assert.equal(failedWarm.optionsRefreshing, false)
    assert.equal(failedWarm.optionsError, null)
    assert.equal(failedWarm.options?.ok, true)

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

    const failedCold = mergeBatchRelayOptions(
      openBatchRelayDrawer(plan),
      { ok: false, message: 'catalog down', agents: [], recommendedAgent: null, prefs: { byAgent: {} } },
      'zh'
    )
    assert.equal(failedCold.optionsLoading, false)
    assert.equal(failedCold.optionsError, 'catalog down')
  })
})
