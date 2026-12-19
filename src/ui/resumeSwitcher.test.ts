import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ResumeAgentOption, ResumeModelOption, ResumeOptionsResult, ReviewCard } from '../protocol'
import { renderDoneCardFooter, renderReviewCardActionRow } from './cardOpenInteraction'
import { canSwitchResumeModel, renderModelSwitchButton } from './quotaSwitcher'
import {
  NATIVE_PICKER_HINT,
  agentIconHtml,
  agentTooltip,
  applyOptions,
  canConfirm,
  catalogDraftToPayload,
  chooseAgent,
  chooseEffort,
  chooseModel,
  confirmLabel,
  createSwitcherState,
  draftForAgent,
  draftToRequest,
  effortIndexFromRatio,
  formatResetTime,
  isCoordinatorFallbackWarning,
  mergeGhostCards,
  mergeRefreshedOptions,
  modelRowText,
  openSwitcherWithCache,
  pickDefaultDraftFromCatalog,
  pruneExpiredSuccess,
  quotaLabel,
  reconcileCatalogDraft,
  renderCompactModelPicker,
  renderHandoffLine,
  renderNativeSwitchHint,
  renderSplitResume,
  renderSwitchSuccessStrip,
  renderSwitcher,
  renderSwitcherLists,
  renderSwitcherModal,
  routeNote,
  searchModels,
  selectCatalogAgent,
  selectCatalogEffort,
  selectCatalogModel,
  setQuery,
  stepEffort,
  type SwitchSuccess
} from './resumeSwitcher'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

function model(id: string, over: Partial<ResumeModelOption> = {}): ResumeModelOption {
  return {
    id,
    label: id.toUpperCase(),
    isDefault: false,
    efforts: [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Extra high' }
    ],
    defaultEffort: 'high',
    ...over
  }
}

function agent(id: string, name: string, over: Partial<ResumeAgentOption> = {}): ResumeAgentOption {
  return {
    id,
    name,
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 34, sessionPercent: 34, weeklyPercent: 5, resetsAt: null, exhausted: false },
    models: [model(`${id}-a`, { isDefault: true }), model(`${id}-b`)],
    ...over
  }
}

function options(over: Partial<ResumeOptionsResult> = {}): ResumeOptionsResult {
  return {
    ok: true,
    currentAgent: 'antigravity',
    recommendedAgent: 'claude',
    prefs: { byAgent: {} },
    interruptionKind: 'quota',
    route: 'relay',
    agents: [
      agent('antigravity', 'Antigravity', {
        isCurrent: true,
        quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: 26, resetsAt: NOW + HOUR, exhausted: true }
      }),
      agent('claude', 'Claude', {
        models: [
          model('claude-sonnet', { label: 'Sonnet 5.5', isDefault: true }),
          model('claude-opus', { label: 'Opus 5.5', supportsFastMode: true, supportsUltracode: true })
        ]
      }),
      agent('codex', 'Codex', { quota: { status: 'ok', usedPercent: 80, sessionPercent: 80, weeklyPercent: null, resetsAt: null, exhausted: false } }),
      agent('dsh', 'DeepSeek Harness', { models: [], modelsError: 'model_catalog_unavailable' })
    ],
    ...over
  }
}

function makeCard(over: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:s-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'app',
    repo: 'r',
    paneKey: 'p',
    title: '配额中断',
    replyPreview: 'quota',
    updatedAt: NOW,
    reviewSinceAt: NOW,
    completedAt: null,
    interruption: { kind: 'quota', label: '配额不足' },
    resumeSwitch: 'relay',
    ...over
  }
}

function readyState(over: Partial<ResumeOptionsResult> = {}) {
  return applyOptions(createSwitcherState('chat:s-1'), options(over))
}

describe('single「▶ 继续」button (no split dropdown duplicate)', () => {
  test('relay, worker, native Bot, and plain cards all render a clean single Continue button with no split caret', () => {
    for (const support of ['relay', 'worker', 'native', undefined] as const) {
      const html = renderSplitResume({ id: 'chat:s-1', resumeSwitch: support }, { busy: false, resuming: false })
      assert.ok(html.startsWith('<button class="btn btn-solid-resume"'))
      assert.ok(html.includes('data-action="resume" data-id="chat:s-1"'))
      assert.equal(html.includes('split-btn'), false)
      assert.equal(html.includes('split-caret'), false)
      assert.equal(html.includes('rs-toggle'), false)
      assert.equal((html.match(/<button/g) ?? []).length, 1)
    }
  })

  test('busy / resuming disables the single Continue button and shows Resuming… / 继续中…', () => {
    const busy = renderSplitResume({ id: 'c', resumeSwitch: 'relay' }, { busy: true, resuming: false })
    assert.equal((busy.match(/disabled/g) ?? []).length, 1)
    const resuming = renderSplitResume({ id: 'c', resumeSwitch: 'relay' }, { busy: false, resuming: true })
    assert.ok(resuming.includes('Resuming…'))
    const resumingZh = renderSplitResume({ id: 'c', resumeSwitch: 'relay' }, { busy: false, resuming: true, locale: 'zh' })
    assert.ok(resumingZh.includes('继续中…'))
  })

  test('native Bot cards stay concise without redundant card-body hints across all interruption kinds', () => {
    for (const kind of ['quota', 'network', 'cancelled', 'failed', 'stalled'] as const) {
      assert.equal(renderNativeSwitchHint(makeCard({ resumeSwitch: 'native', interruption: { kind, label: kind } }), 'en'), '')
      assert.equal(renderNativeSwitchHint(makeCard({ resumeSwitch: 'native', interruption: { kind, label: kind } }), 'zh'), '')
    }
    const legacy403 = makeCard({
      resumeSwitch: 'native',
      interruption: {
        kind: 'failed',
        label: '执行失败',
        detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
      }
    })
    assert.equal(renderNativeSwitchHint(legacy403, 'zh'), '')
    assert.equal(renderNativeSwitchHint(makeCard({ resumeSwitch: 'relay' })), '')
  })
})

describe('switcher state machine', () => {
  test('quota stop preselects the recommended agent with its default model + default effort; exhausted current agent is not selectable', () => {
    const st = readyState()
    assert.equal(st.draft.agent, 'claude')
    assert.equal(st.draft.model, 'claude-sonnet')
    assert.equal(st.draft.effort, 'high')
    assert.equal(canConfirm(st), true)
    // clicking the exhausted agent is a no-op
    assert.equal(chooseAgent(st, 'antigravity').draft.agent, 'claude')
    // agent with a broken catalog is a no-op too
    assert.equal(chooseAgent(st, 'dsh').draft.agent, 'claude')
    assert.equal(chooseAgent(st, 'codex').draft.agent, 'codex')
  })

  test('remembered per-agent model/effort win over defaults and fall back when no longer valid', () => {
    const opts = options({ prefs: { agent: 'claude', byAgent: { claude: { model: 'claude-opus', effort: 'low' }, codex: { model: 'gone', effort: 'nope' } } } })
    const claude = draftForAgent(opts, 'claude')
    assert.deepEqual(claude, { agent: 'claude', model: 'claude-opus', effort: 'low' })
    const codex = draftForAgent(opts, 'codex')
    assert.equal(codex.model, 'codex-a')
    assert.equal(codex.effort, 'high')
  })

  test('chooseModel keeps a still-valid effort on the same agent, chooseEffort ignores values outside the model scale', () => {
    let st = readyState()
    st = chooseEffort(st, 'xhigh')
    assert.equal(st.draft.effort, 'xhigh')
    st = chooseModel(st, 'claude', 'claude-opus')
    assert.equal(st.draft.model, 'claude-opus')
    assert.equal(st.draft.effort, 'xhigh')
    assert.equal(chooseEffort(st, 'ultracode').draft.effort, 'xhigh')
    assert.equal(chooseEffort(st, 'bogus').draft.effort, 'xhigh')
  })

  test('models without effort levels (Antigravity orchestrators) confirm with model only and send no effort', () => {
    const opts = options({
      agents: [
        agent('antigravity', 'Antigravity', { models: [model('orch', { efforts: [], defaultEffort: undefined, isDefault: true })] }),
        agent('claude', 'Claude')
      ],
      currentAgent: 'claude',
      recommendedAgent: 'antigravity'
    })
    const st = applyOptions(createSwitcherState('c'), opts)
    assert.equal(st.draft.effort, null)
    assert.deepEqual(draftToRequest(st), { agent: 'antigravity', model: 'orch' })
    assert.ok(renderSwitcher(st, NOW).includes('No effort levels for this model'))
    assert.ok(renderSwitcher(st, NOW, 'zh').includes('该模型无强度档位'))
  })

  test('draftToRequest never carries fast / ultracode', () => {
    const st = chooseModel(readyState(), 'claude', 'claude-opus')
    const req = draftToRequest(st)
    assert.deepEqual(req, { agent: 'claude', model: 'claude-opus', effort: 'high' })
    assert.deepEqual(Object.keys(req).sort(), ['agent', 'effort', 'model'])
  })

  test('failed options load keeps the panel open with the error and cannot confirm', () => {
    const st = applyOptions(createSwitcherState('c'), { ...options(), ok: false, message: '读取 Agent 列表失败', agents: [] })
    assert.equal(canConfirm(st), false)
    assert.ok(renderSwitcher(st, NOW).includes('读取 Agent 列表失败'))
    assert.ok(renderSwitcher(st, NOW).includes('role="alert"'))
  })

  test('submitting disables confirm/cancel and shows Switching… / 切换中…', () => {
    const st = { ...readyState(), phase: 'submitting' as const }
    assert.equal(canConfirm(st), false)
    assert.equal(confirmLabel(st), 'Switching…')
    assert.equal(confirmLabel(st, 'zh'), '切换中…')
    const html = renderSwitcher(st, NOW)
    assert.ok(html.includes('Switching…'))
  })
})

describe('search (native-picker style: all models and agents)', () => {
  test('matches agent names and model labels across agents, all tokens required, skips agents without catalog', () => {
    const opts = options()
    const rows = searchModels(opts, 'claude opus')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].model.id, 'claude-opus')
    assert.ok(searchModels(opts, 'sonnet').some((r) => r.agent.id === 'claude'))
    assert.equal(searchModels(opts, 'deepseek').length, 0)
    assert.equal(searchModels(opts, '   ').length, 0)
    assert.equal(searchModels(null, 'x').length, 0)
  })

  test('a query swaps the two columns for a flat result list and an empty result explains itself', () => {
    const st = setQuery(readyState(), 'opus')
    const lists = renderSwitcherLists(st, NOW)
    assert.ok(lists.includes('rs-results'))
    assert.equal(lists.includes('rs-agents'), false)
    assert.ok(lists.includes('OPUS 5.5') || lists.includes('Opus 5.5'))
    const none = renderSwitcherLists(setQuery(readyState(), 'zzz'), NOW)
    assert.ok(none.includes('No models or Agents matching'))
    const noneZh = renderSwitcherLists(setQuery(readyState(), 'zzz'), NOW, 'zh')
    assert.ok(noneZh.includes('没有匹配'))
  })
})

describe('switcher markup (native model picker structure)', () => {
  test('search row, icon rail, ✓ model rows, effort bar, footer — in that order, no title bar / close button', () => {
    const html = renderSwitcher(readyState(), NOW)
    const order = ['rs-search', 'rs-agents', 'rs-models', 'rs-bar', 'rs-foot']
    let last = -1
    for (const cls of order) {
      const at = html.indexOf(`class="${cls}`)
      assert.ok(at > last, `${cls} must come after the previous section`)
      last = at
    }
    assert.ok(html.includes('placeholder="Search models and Agents…"'))
    assert.equal(html.includes('rs-head'), false)
    assert.equal(html.includes('rs-x'), false)
    assert.ok(html.includes('data-action="rs-cancel"'))
    assert.ok(html.includes('data-action="rs-confirm"'))
  })

  test('agent rail is icon-only buttons (no text), one per agent, selected one pressed, no-quota ones dimmed with the reset tooltip', () => {
    const html = renderSwitcher(readyState(), NOW)
    const rail = html.match(/<div class="rs-agents"[^>]*>([\s\S]*?)<\/div><div class="rs-models"/)?.[1] ?? ''
    const buttons = rail.match(/<button[\s\S]*?<\/button>/g) ?? []
    assert.equal(buttons.length, 4)
    for (const b of buttons) {
      const inner = b.replace(/<button[^>]*>/, '').replace('</button>', '')
      assert.equal(inner.replace(/<svg[\s\S]*?<\/svg>|<span class="rs-mono"[\s\S]*?<\/span>/g, '').trim(), '', 'rail buttons carry only an icon')
      assert.ok(/aria-label="[^"]+"/.test(b))
    }
    const anti = buttons.find((b) => b.includes('data-agent="antigravity"')) ?? ''
    assert.ok(anti.includes('is-dim'))
    assert.ok(anti.includes('aria-disabled="true"'))
    assert.match(anti, /title="Antigravity · Quota exhausted, resets \d{2}:\d{2}"/)
    const claude = buttons.find((b) => b.includes('data-agent="claude"')) ?? ''
    assert.ok(claude.includes('is-selected'))
    assert.ok(claude.includes('aria-pressed="true"'))
    const dsh = buttons.find((b) => b.includes('data-agent="dsh"')) ?? ''
    assert.ok(dsh.includes('is-dim'))
    assert.ok(dsh.includes('title="DeepSeek Harness: model list unavailable"'))
  })

  test('model rows read「模型名 · Agent 名」, only the selected row carries ✓ and aria-selected', () => {
    const html = renderSwitcher(readyState(), NOW)
    const rows = html.match(/<button class="rs-row[\s\S]*?<\/button>/g) ?? []
    assert.equal(rows.length, 2)
    assert.equal((html.match(/class="rs-check"/g) ?? []).length, 1)
    const selected = rows.find((r) => r.includes('is-selected')) ?? ''
    assert.ok(selected.includes('rs-check'))
    assert.ok(selected.includes('aria-selected="true"'))
    assert.ok(selected.includes('CLAUDE-SONNET') || selected.includes('Sonnet 5.5 · Claude'))
    assert.equal(modelRowText({ name: 'Claude' }, { label: 'Sonnet 5.5' }), 'Sonnet 5.5 · Claude')
    assert.equal(modelRowText({ name: 'Claude' }, { label: 'Opus 5.5 · Claude Code' }), 'Opus 5.5 · Claude Code')
  })

  test('brand icons exist for known agents; unknown agents fall back to a monogram', () => {
    for (const id of ['claude', 'antigravity', 'codex', 'dsh']) {
      assert.ok(agentIconHtml({ id, name: id }).startsWith('<svg class="rs-ico"'))
    }
    assert.ok(agentIconHtml({ id: 'omp', name: 'OMP' }).includes('>O</span>'))
    assert.equal(agentTooltip(options().agents[1], NOW), 'Claude · 34% used')
    assert.equal(agentTooltip(options().agents[1], NOW, 'zh'), 'Claude · 已用 34%')
  })

  test('effort bar: current effort text + dot slider with exactly the model\'s real efforts, ARIA slider semantics', () => {
    const html = renderSwitcher(readyState(), NOW)
    assert.ok(html.includes('data-rs-effort-label>High<'))
    assert.equal((html.match(/class="rs-pip/g) ?? []).length, 4)
    assert.ok(html.includes('role="slider"'))
    assert.ok(html.includes('aria-valuemax="3"'))
    assert.ok(html.includes('aria-valuenow="2"'))
    assert.ok(html.includes('aria-valuetext="High"'))
    assert.ok(html.includes('--rs-i:2;--rs-nm1:3'))
    assert.equal((html.match(/rs-pip is-on/g) ?? []).length, 3)
    assert.equal(/data-effort=|data-action="rs-effort"/.test(html), false)
  })

  test('slider helpers: pointer ratio snaps to the nearest step, keyboard steps clamp, ultracode can never be reached', () => {
    assert.equal(effortIndexFromRatio(0, 4), 0)
    assert.equal(effortIndexFromRatio(1, 4), 3)
    assert.equal(effortIndexFromRatio(0.5, 4), 2)
    assert.equal(effortIndexFromRatio(0.34, 4), 1)
    assert.equal(effortIndexFromRatio(-3, 4), 0)
    assert.equal(effortIndexFromRatio(9, 4), 3)
    assert.equal(effortIndexFromRatio(0.5, 1), 0)
    assert.equal(effortIndexFromRatio(Number.NaN, 4), 0)
    let st = readyState()
    st = stepEffort(st, 1)
    assert.equal(st.draft.effort, 'xhigh')
    assert.equal(stepEffort(st, 1).draft.effort, 'xhigh')
    assert.equal(stepEffort(st, 0, true).draft.effort, 'low')
    assert.equal(stepEffort(st, -9).draft.effort, 'low')
    assert.equal(stepEffort(st, 99, true).draft.effort, 'xhigh')
  })

  test('NO fast / Ultracode toggles anywhere; one small hint only when the selected model supports them', () => {
    const sonnet = renderSwitcher(readyState(), NOW)
    assert.equal(sonnet.includes(NATIVE_PICKER_HINT), false)
    const opus = renderSwitcher(chooseModel(readyState(), 'claude', 'claude-opus'), NOW)
    assert.ok(opus.includes('Enable Fast / Ultracode in Orca’s native picker'))
    assert.equal((opus.match(/rs-hint/g) ?? []).length, 1)
    for (const html of [sonnet, opus]) {
      assert.equal(/type="checkbox"|role="switch"|data-action="rs-(fast|ultracode)"/i.test(html), false)
      assert.equal(/>\s*(Fast|快速|Ultracode)\s*</.test(html), false)
    }
    assert.equal(NATIVE_PICKER_HINT, 'Enable Fast / Ultracode in Orca’s native picker')
  })

  test('footer note: relay says a NEW chat is launched, handoff names the Bot and model, fallback leads with the reason; primary button is Continue', () => {
    assert.equal(routeNote(options(), 'Claude'), 'Will start a new Claude relay chat in this workspace')
    const handoff = options({ route: 'handoff', coordinator: 'Atlas' })
    assert.equal(routeNote(handoff, 'Claude', 'Opus 5.5'), 'Will ask Atlas to continue with Opus 5.5')
    const fb = options({ route: 'relay', fallbackReason: 'Could not identify coordinator Bot' })
    assert.equal(routeNote(fb, 'Claude'), 'Could not identify coordinator Bot; Will start a new Claude relay chat in this workspace')
    assert.equal(confirmLabel(readyState()), 'Continue')
    assert.equal(confirmLabel(applyOptions(createSwitcherState('c'), handoff)), 'Continue')
    const html = renderSwitcher(readyState(), NOW)
    assert.ok(html.includes('class="rs-note">Will start a new Claude relay chat in this workspace<'))
    assert.ok(/class="rs-btn is-primary"[^>]*>Continue</.test(html))
  })

  test('footer note: coordinator degradation highlights .rs-note.is-warn and Bot relay shows Bot workspace copy', () => {
    for (const code of ['coordinator_interrupted', 'coordinator_same_exhausted_agent'] as const) {
      const opts = options({
        route: 'relay',
        fallbackReasonCode: code,
        fallbackReason: '原协调者「Atlas」已中断，将改由新模型在原 worktree 直接接力'
      })
      assert.equal(isCoordinatorFallbackWarning(opts), true)
      const html = renderSwitcher(applyOptions(createSwitcherState('c'), opts), NOW, 'zh')
      assert.ok(html.includes('class="rs-note is-warn"'))
      assert.ok(html.includes('原协调者「Atlas」已中断'))
    }

    const normalFallback = options({ route: 'relay', fallbackReasonCode: 'no_coordinator', fallbackReason: 'No coordinator' })
    assert.equal(isCoordinatorFallbackWarning(normalFallback), false)
    const normalHtml = renderSwitcher(applyOptions(createSwitcherState('c'), normalFallback), NOW)
    assert.ok(normalHtml.includes('class="rs-note">'))
    assert.equal(normalHtml.includes('rs-note is-warn'), false)

    const botRelay = options({ route: 'relay', isBotRelay: true })
    assert.equal(
      routeNote(botRelay, 'Claude', 'Sonnet 5.5', 'en'),
      'Will start a new Claude relay chat in this Bot workspace (original card moves to Done)'
    )
    assert.equal(
      routeNote(botRelay, 'Claude', 'Sonnet 5.5', 'zh'),
      '将在该 Bot 工作区新开 Claude 接力会话（原卡自动移入已完成）'
    )
    const botHtml = renderSwitcher(applyOptions(createSwitcherState('c'), botRelay), NOW, 'zh')
    assert.ok(botHtml.includes('将在该 Bot 工作区新开 Claude 接力会话'))
  })

  test('shared compact model picker primitives select valid models, skip exhausted agents, and render cleanly', () => {
    const catalog = options()
    let draft = pickDefaultDraftFromCatalog(catalog)
    assert.deepEqual(draft, { agent: 'claude', model: 'claude-sonnet', effort: 'high' })
    assert.deepEqual(catalogDraftToPayload(catalog, draft), { agent: 'claude', model: 'claude-sonnet', effort: 'high' })

    // Exhausted agent cannot be chosen
    assert.equal(selectCatalogAgent(catalog, draft, 'antigravity').agent, 'claude')
    draft = selectCatalogAgent(catalog, draft, 'codex')
    assert.equal(draft.agent, 'codex')
    draft = selectCatalogModel(catalog, draft, 'codex-b')
    assert.equal(draft.model, 'codex-b')
    draft = selectCatalogEffort(catalog, draft, 'low')
    assert.equal(draft.effort, 'low')

    const html = renderCompactModelPicker({
      agentAction: 'test-agent',
      modelAction: 'test-model',
      effortAction: 'test-effort',
      cardId: 'item:1',
      loading: false,
      catalog,
      draft,
      now: NOW,
      tOrLocale: 'zh'
    })
    assert.ok(html.includes('data-action="test-agent"'))
    assert.ok(html.includes('data-action="test-model"'))
    assert.ok(html.includes('data-action="test-effort"'))
    assert.ok(html.includes('data-card-id="item:1"'))
    assert.ok(html.includes('value="antigravity" disabled'))
    assert.ok(html.includes('aria-pressed="true"'))

    const loadingHtml = renderCompactModelPicker({
      agentAction: 'a',
      modelAction: 'm',
      effortAction: 'e',
      loading: true,
      draft,
      tOrLocale: 'en'
    })
    assert.ok(loadingHtml.includes('Loading Agents'))
  })

  test('exhausted current agent is called out in one plain line (no boxes) while another agent is preselected', () => {
    const html = renderSwitcher(readyState(), NOW)
    assert.match(html, /<div class="rs-warn">Antigravity Quota exhausted, resets \d{2}:\d{2}<\/div>/)
    const stay = renderSwitcher(chooseAgent(readyState(), 'codex'), NOW)
    assert.ok(stay.includes('rs-warn'))
  })

  test('loading state disables search and shows progress; switcher text is HTML-escaped', () => {
    const loading = renderSwitcher(createSwitcherState('chat:s-1'), NOW)
    assert.ok(loading.includes('Loading Agents, models &amp; quota…'))
    assert.ok(/<input[^>]*disabled/.test(loading))
    const evil = applyOptions(createSwitcherState('c'), options({ agents: [agent('x', '<img onerror=1>')], currentAgent: 'x', recommendedAgent: 'x' }))
    const html = renderSwitcher(evil, NOW)
    assert.equal(html.includes('<img onerror=1>'), false)
    assert.ok(html.includes('&lt;img onerror=1&gt;'))
  })
})

describe('standalone switcher modal + 0ms warm cache + SWR refresh', () => {
  test('renderSwitcherModal renders overlay, backdrop, fixed header with escaped meta, close button, and inner .rs-panel', () => {
    assert.equal(renderSwitcherModal(null, { title: 'x' }, NOW), '')
    assert.equal(renderSwitcherModal(undefined, undefined, NOW), '')

    const st = readyState()
    const html = renderSwitcherModal(
      st,
      {
        title: 'Fix <script>alert(1)</script> quota',
        workspace: 'repo/<b>app</b>',
        interruptionLabel: '配额不足'
      },
      NOW,
      'zh'
    )
    assert.ok(html.includes('<div class="rs-overlay" role="dialog" aria-modal="true"'))
    assert.ok(html.includes('data-card-id="chat:s-1"'))
    assert.ok(html.includes('<div class="rs-backdrop" data-action="rs-cancel" data-id="chat:s-1"></div>'))
    assert.ok(html.includes('<div class="rs-modal">'))
    assert.ok(html.includes('<header class="rs-modal-head">'))
    assert.ok(html.includes('class="rs-modal-title"'))
    assert.ok(html.includes('Fix &lt;script&gt;alert(1)&lt;/script&gt; quota'))
    assert.equal(html.includes('<script>alert(1)</script>'), false)
    assert.ok(html.includes('class="rs-modal-sub"'))
    assert.ok(html.includes('repo/&lt;b&gt;app&lt;/b&gt;'))
    assert.ok(html.includes('<span class="rs-modal-intr">配额不足</span>'))
    assert.ok(html.includes('class="icon-btn rs-modal-close"'))
    assert.ok(html.includes('aria-label="关闭"'))
    assert.ok(html.includes('<div class="rs-panel" data-rs-card="chat:s-1">'))
    assert.ok(html.includes('data-rs-search="chat:s-1"'))
    assert.ok(html.includes('class="rs-foot"'))

    // Fallback title when meta is empty uses existing i18n key cleanly
    const fallbackEn = renderSwitcherModal(st, { title: '   ' }, NOW, 'en')
    assert.ok(fallbackEn.includes('Switch Agent / model and continue'))
    assert.ok(fallbackEn.includes('aria-label="Close"'))
    assert.equal(fallbackEn.includes('rs-modal-sub'), false)
    assert.equal(fallbackEn.includes('rs-modal-intr'), false)
  })

  test('renderSwitcherModal disables backdrop dismiss and close button while submitting', () => {
    const submittingState = { ...readyState(), phase: 'submitting' as const }
    const html = renderSwitcherModal(submittingState, { title: 'Submitting card', workspace: 'app' }, NOW, 'zh')
    assert.ok(html.includes('<div class="rs-backdrop is-disabled" aria-disabled="true"></div>'))
    assert.equal(/class="rs-backdrop[^"]*"[^>]*data-action="rs-cancel"/.test(html), false)
    assert.ok(/class="icon-btn rs-modal-close"[^>]*disabled>✕<\/button>/.test(html))
    assert.ok(html.includes('切换中…'))
  })

  test('openSwitcherWithCache enters ready phase immediately (0ms skip loading) and re-anchors currentAgent', () => {
    // Cold cache falls back to loading
    assert.equal(openSwitcherWithCache('chat:cold', null).phase, 'loading')
    assert.equal(openSwitcherWithCache('chat:cold', { agents: [], prefs: { byAgent: {} } }).phase, 'loading')
    assert.equal(openSwitcherWithCache('chat:cold', { ...options(), ok: false }).phase, 'loading')

    // Warm catalog (previously opened for antigravity) reused for a network-interrupted codex card
    const warmCatalog = { agents: options().agents, prefs: { byAgent: { codex: { model: 'codex-b', effort: 'medium' } } } }
    const st = openSwitcherWithCache('chat:s-2', warmCatalog, {
      currentAgent: 'codex',
      interruptionKind: 'network',
      route: 'handoff',
      coordinator: 'Atlas'
    })
    assert.equal(st.phase, 'ready')
    assert.equal(st.refreshing, true)
    assert.equal(st.userTouchedDraft, false)
    assert.equal(st.options?.currentAgent, 'codex')
    assert.equal(st.options?.agents.find((a) => a.id === 'codex')?.isCurrent, true)
    assert.equal(st.options?.agents.find((a) => a.id === 'antigravity')?.isCurrent, false)
    // Non-quota interruption stays on current selectable agent with remembered model/effort
    assert.deepEqual(st.draft, { agent: 'codex', model: 'codex-b', effort: 'medium' })
    assert.equal(canConfirm(st), true)

    const html = renderSwitcherModal(st, { title: 'Network retry', workspace: 'ws' }, NOW, 'zh')
    assert.equal(html.includes('正在读取 Agent、模型与额度'), false)
    assert.ok(html.includes('将请 Atlas 用 CODEX-B 续跑'))
  })

  test('mergeRefreshedOptions updates quota, fallbackReasonCode, and new models while 100% preserving user query and draft', () => {
    const warm = openSwitcherWithCache('chat:s-1', { agents: options().agents, prefs: { byAgent: {} } }, {
      currentAgent: 'antigravity',
      interruptionKind: 'quota'
    })
    assert.equal(warm.draft.agent, 'claude')

    // User manually switches to Codex / codex-b / low and types a search query before SWR resolves
    let edited = chooseAgent(warm, 'codex')
    edited = chooseModel(edited, 'codex', 'codex-b')
    edited = chooseEffort(edited, 'low')
    edited = setQuery(edited, 'codex')
    assert.equal(edited.userTouchedDraft, true)

    const fresh = options({
      recommendedAgent: 'claude',
      route: 'relay',
      fallbackReasonCode: 'coordinator_interrupted',
      fallbackReason: '原协调者「Atlas」已中断，将改由新模型在原 worktree 直接接力',
      isBotRelay: false,
      agents: [
        agent('antigravity', 'Antigravity', {
          isCurrent: true,
          quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: 26, resetsAt: NOW + HOUR, exhausted: true }
        }),
        agent('claude', 'Claude', {
          quota: { status: 'ok', usedPercent: 62, sessionPercent: 62, weeklyPercent: 10, resetsAt: null, exhausted: false },
          models: [
            model('claude-sonnet', { label: 'Sonnet 5.5', isDefault: true }),
            model('claude-opus', { label: 'Opus 5.5' }),
            model('claude-haiku', { label: 'Haiku 5.5' })
          ]
        }),
        agent('codex', 'Codex', {
          quota: { status: 'ok', usedPercent: 45, sessionPercent: 45, weeklyPercent: null, resetsAt: null, exhausted: false }
        })
      ]
    })

    const merged = mergeRefreshedOptions(edited, fresh, 'zh')
    assert.equal(merged.phase, 'ready')
    assert.equal(merged.refreshing, false)
    assert.equal(merged.query, 'codex')
    assert.deepEqual(merged.draft, { agent: 'codex', model: 'codex-b', effort: 'low' })
    assert.equal(merged.options?.fallbackReasonCode, 'coordinator_interrupted')
    assert.equal(merged.options?.agents.find((a) => a.id === 'claude')?.quota.usedPercent, 62)
    assert.equal(merged.options?.agents.find((a) => a.id === 'claude')?.models.length, 3)

    const html = renderSwitcherModal(merged, { title: 'Worker task', workspace: 'app' }, NOW, 'zh')
    assert.ok(html.includes('class="rs-note is-warn"'))
    assert.ok(html.includes('原协调者「Atlas」已中断'))
    assert.ok(html.includes('value="codex"'))
  })

  test('mergeRefreshedOptions adopts fresh recommendation when old draft was empty/invalid or vanished, and tolerates failed SWR when cached', () => {
    // 1. Cold loading state (empty draft) receives fresh options → picks recommended draft
    const fromCold = mergeRefreshedOptions(createSwitcherState('chat:c1'), options(), 'zh')
    assert.equal(fromCold.phase, 'ready')
    assert.equal(fromCold.refreshing, false)
    assert.deepEqual(fromCold.draft, { agent: 'claude', model: 'claude-sonnet', effort: 'high' })

    // 2. Selected agent becomes exhausted in fresh quota → falls back to still-usable recommendation
    const warm = openSwitcherWithCache('chat:c2', { agents: options().agents, prefs: { byAgent: {} } }, {
      currentAgent: 'antigravity',
      interruptionKind: 'quota'
    })
    const claudeExhausted = options({
      recommendedAgent: 'codex',
      agents: [
        agent('antigravity', 'Antigravity', {
          isCurrent: true,
          quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: null, exhausted: true }
        }),
        agent('claude', 'Claude', {
          quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: null, exhausted: true }
        }),
        agent('codex', 'Codex')
      ]
    })
    const switched = mergeRefreshedOptions(warm, claudeExhausted)
    assert.equal(switched.draft.agent, 'codex')
    assert.equal(switched.draft.model, 'codex-a')

    // 3. User chose a specific model that disappeared, while same agent remains usable → stays on same agent's default model
    const pickedGone = chooseModel(chooseAgent(warm, 'codex'), 'codex', 'codex-b')
    const codexTrimmed = options({
      recommendedAgent: 'claude',
      agents: [
        agent('claude', 'Claude'),
        agent('codex', 'Codex', { models: [model('codex-a', { isDefault: true })] })
      ]
    })
    const keptAgent = mergeRefreshedOptions(pickedGone, codexTrimmed)
    assert.equal(keptAgent.draft.agent, 'codex')
    assert.equal(keptAgent.draft.model, 'codex-a')

    // 4. Failed SWR when warm cache exists preserves usable options & user draft
    const failedRefresh = mergeRefreshedOptions(setQuery(pickedGone, 'foo'), { ...options(), ok: false, message: 'timeout', agents: [] })
    assert.equal(failedRefresh.refreshing, false)
    assert.equal(failedRefresh.options?.ok, true)
    assert.equal(failedRefresh.draft.agent, 'codex')
    assert.equal(failedRefresh.query, 'foo')

    // 5. Failed refresh on cold loading state surfaces error
    const coldFail = mergeRefreshedOptions(createSwitcherState('chat:c3'), { ...options(), ok: false, message: 'boom', agents: [] })
    assert.equal(coldFail.phase, 'ready')
    assert.equal(coldFail.error, 'boom')

    // 6. Submitting state is preserved across late SWR arrival
    const submitting = { ...pickedGone, phase: 'submitting' as const }
    const late = mergeRefreshedOptions(submitting, options())
    assert.equal(late.phase, 'submitting')
    assert.equal(late.draft.agent, 'codex')

    // 7. reconcileCatalogDraft drops invalid effort on a model that removed efforts
    const noEffortCatalog = options({
      agents: [agent('codex', 'Codex', { models: [model('codex-b', { efforts: [], defaultEffort: undefined })] })]
    })
    assert.deepEqual(reconcileCatalogDraft(noEffortCatalog, { agent: 'codex', model: 'codex-b', effort: 'high' }, true), {
      agent: 'codex',
      model: 'codex-b',
      effort: null
    })
  })
})

describe('quota + time labels', () => {
  test('quotaLabel: exhausted shows reset time, known shows used %, unknown shows nothing', () => {
    const exhausted = options().agents[0]
    const label = quotaLabel(exhausted, NOW)
    assert.equal(label?.tone, 'danger')
    assert.match(label?.text ?? '', /^Quota exhausted, resets \d{2}:\d{2}$/)
    assert.equal(quotaLabel(options().agents[1], NOW)?.text, '34% used')
    assert.match(quotaLabel(exhausted, NOW, 'zh')?.text ?? '', /^额度已用完，\d{2}:\d{2}后重置$/)
    assert.equal(quotaLabel(options().agents[1], NOW, 'zh')?.text, '已用 34%')
    const hot = agent('h', 'H', { quota: { status: 'ok', usedPercent: 92, sessionPercent: 92, weeklyPercent: null, resetsAt: null, exhausted: false } })
    assert.equal(quotaLabel(hot, NOW)?.tone, 'warn')
    const unknown = agent('u', 'U', { quota: { status: 'unknown', usedPercent: null, sessionPercent: null, weeklyPercent: null, resetsAt: null, exhausted: false } })
    assert.equal(quotaLabel(unknown, NOW), null)
  })

  test('formatResetTime: HH:MM within a day, M/D HH:MM beyond, empty when unknown', () => {
    assert.match(formatResetTime(NOW + 2 * HOUR, NOW), /^\d{2}:\d{2}$/)
    assert.match(formatResetTime(NOW + 30 * HOUR, NOW), /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/)
    assert.equal(formatResetTime(null, NOW), '')
  })
})

describe('in-place result', () => {
  test('success strip + persisted handoff line render the switch result on the card', () => {
    const strip = renderSwitchSuccessStrip({ id: 'chat:s-1' }, { message: '已在原工作区新开 Claude · Sonnet 5.5 · high 会话接力，原会话已转交' })
    assert.ok(strip.includes('已在原工作区新开 Claude'))
    assert.ok(strip.includes('role="status"'))
    const relay = renderHandoffLine({ handoff: { toAgent: 'claude', toAgentLabel: 'Claude', modelLabel: 'Sonnet 5.5', effort: 'high', route: 'relay', at: NOW } })
    assert.ok(relay.includes('Handed off to new Claude · Sonnet 5.5 · high chat'))
    const botRelay = renderHandoffLine({
      resumeSwitch: 'native',
      handoff: { toAgent: 'claude', toAgentLabel: 'Claude', modelLabel: 'Sonnet 5.5', effort: 'high', route: 'relay', at: NOW }
    })
    assert.ok(botRelay.includes('Handed off to new Claude · Sonnet 5.5 · high relay chat'))
    const handoff = renderHandoffLine({ handoff: { toAgent: 'claude', toAgentLabel: 'Claude', modelLabel: 'Sonnet 5.5', route: 'handoff', coordinator: 'Atlas', at: NOW } })
    assert.ok(handoff.includes('Asked Atlas to continue with Claude · Sonnet 5.5'))
    assert.equal(renderHandoffLine({}), '')
  })

  test('ghost cards keep a just-switched card in its slot until the strip expires', () => {
    const a = makeCard({ id: 'a' })
    const b = makeCard({ id: 'b' })
    const ghost = makeCard({ id: 'g' })
    const map = new Map<string, SwitchSuccess>([['g', { message: 'ok', at: NOW, card: ghost, index: 1 }]])
    assert.deepEqual(mergeGhostCards([a, b], map).map((c) => c.id), ['a', 'g', 'b'])
    // already present (e.g. still in review) → no duplicate
    assert.deepEqual(mergeGhostCards([a, ghost, b], map).map((c) => c.id), ['a', 'g', 'b'])
    assert.deepEqual(mergeGhostCards([a], map).map((c) => c.id), ['a', 'g'])
    assert.deepEqual(mergeGhostCards([a, b], new Map()).map((c) => c.id), ['a', 'b'])
    assert.deepEqual(pruneExpiredSuccess(map, NOW + 1000), [])
    assert.deepEqual(pruneExpiredSuccess(map, NOW + 7000), ['g'])
    assert.equal(map.size, 0)
  })
})

describe('panel wiring + 360px layout invariants', () => {
  const uiDir = path.dirname(fileURLToPath(import.meta.url))
  const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
  const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

  test('panel.ts routes every switcher action to the worker, auto-focuses the search input, and renders top-level modal cleanly', () => {
    for (const action of ['rs-toggle', 'rs-cancel', 'rs-confirm', 'rs-agent', 'rs-model']) {
      assert.ok(panelSrc.includes(`'${action}'`), `missing handler for ${action}`)
    }
    assert.ok(panelSrc.includes("'card.resumeOptions'"))
    assert.ok(panelSrc.includes("'card.resumeWith'"))
    assert.ok(panelSrc.includes('[data-rs-search]'))
    assert.ok(panelSrc.includes('renderSwitcherLists('))
    assert.ok(panelSrc.includes('renderResumeSwitcherRoot()'))
    assert.ok(panelSrc.includes('pendingSwitcherAutoFocus'))
    assert.ok(panelSrc.includes("searchInput.focus({ preventScroll: true })"))
    assert.ok(panelSrc.includes("ev.key === 'Escape'"))
    assert.ok(panelSrc.includes('mergeGhostCards('))
    // effort slider: pointer drag + keyboard, painted without re-rendering so pointer capture survives
    for (const needle of ["'pointerdown'", "'pointermove'", "'pointerup'", 'setPointerCapture', '[data-rs-slider]', 'paintSwitcherEffort(', 'ArrowLeft']) {
      assert.ok(panelSrc.includes(needle), `slider wiring missing ${needle}`)
    }
  })

  test('interrupted review & done cards wire single Continue + dedicated model/quota switch button cleanly', () => {
    const cardOpenSrc = readFileSync(path.join(uiDir, 'cardOpenInteraction.ts'), 'utf8')
    assert.equal((panelSrc.match(/resumeButtonHtml: hasInterruption \? renderResumeButton\(card, busy\) : ''/g) ?? []).length, 1)
    assert.equal((panelSrc.match(/card\.interruption \? renderResumeButton\(card, busy\) : ''/g) ?? []).length, 1)
    assert.equal((panelSrc.match(/card\.interruption \? renderModelSwitchBtn\(card, busy, card\.interruption\) : ''/g) ?? []).length, 1)
    // 继续 + 完成 stay a 2-col grid; switch-capable interrupted cards add「切换额度并继续 / 切换模型并继续」between them as a 3-col grid
    assert.ok(
      /btn-grid \$\{quotaSwitchHtml \? 'cols-quota' : 'cols-2'\}">\s*\$\{resumeButtonHtml\}\$\{quotaSwitchHtml\}\s*<button[^>]*data-action="complete"/.test(cardOpenSrc)
    )
    // Interrupted cards render prominent red badge + error detail banner in both collapsed list and expanded detail views
    assert.ok(panelSrc.includes('function renderInterruptionDetailBanner('))
    assert.ok(panelSrc.includes('renderInterruptionDetailBanner(card, expandedDetailIds.has(card.id))'))
    assert.ok(panelSrc.includes("kind === 'quota' || kind === 'failed' || kind === 'cancelled'"))
    // Flat working view & subtask drawer both wire stopPropagation on resume/rs-toggle and render switcher cleanly
    assert.ok(panelSrc.includes('isFailedFlatSubtask'))
    assert.ok(cssSrc.includes('.interruption-detail-banner'))
    assert.ok(cssSrc.includes('.subtask-failed-badge'))
    assert.ok(cssSrc.includes('.subtask-resume-btn'))
    assert.ok(cssSrc.includes('.subtask-switch-btn'))
  })

  test('CSS: no dead split button rules; picker matches native look (12px radius, 1px lines, own scroll, no gradients, theme vars only)', () => {
    for (const rule of ['.btn-quota-switch', '.rs-overlay', '.rs-modal', '.rs-panel', '.rs-cols', '.rs-slider', '.rs-thumb', '.rs-agent', '.rs-row', '.rs-foot', '.rs-done']) {
      assert.ok(cssSrc.includes(rule), `missing css for ${rule}`)
    }
    assert.equal(cssSrc.includes('.split-btn'), false, 'dead .split-btn CSS must be removed')
    assert.equal(cssSrc.includes('.split-caret'), false, 'dead .split-caret CSS must be removed')
    const block = cssSrc.slice(cssSrc.indexOf('Panel mirrors Orca'))
    assert.ok(/\.rs-panel\s*\{[^}]*border-radius:\s*12px;[^}]*border:\s*1px solid var\(--border-strong\)/.test(block))
    assert.ok(/\.rs-panel\s*\{[^}]*min-width:\s*0/.test(block))
    assert.ok(/\.rs-search\s*\{[^}]*border-bottom:\s*1px solid var\(--border\)/.test(block))
    assert.ok(/\.rs-agents\s*\{[^}]*border-right:\s*1px solid var\(--border\)/.test(block))
    assert.ok(/\.rs-cols\s*\{[^}]*grid-template-columns:\s*56px minmax\(0, 1fr\)/.test(block))
    assert.ok(/\.rs-models,\s*\.rs-results\s*\{[^}]*overflow-y:\s*auto/.test(block))
    assert.ok(/\.rs-row-text\s*\{[^}]*text-overflow:\s*ellipsis/.test(block))
    assert.ok(/\.rs-agent\.is-selected\s*\{\s*background:/.test(block))
    assert.ok(/\.rs-row\.is-selected\s*\{\s*background:/.test(block))
    assert.equal(/border-left/.test(block), false, 'no left accent bars')
    assert.equal(/gradient\(/.test(block), false, 'no gradients')
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block.replace(/\.rs-btn\.is-primary[^}]*\}/, '')), false, 'colors come from theme variables')
  })

  test('end-to-end regression: quota & generic interrupted cards render single Continue + switch button that opens searchable modal, filters, picks model+effort, confirms, and closes via backdrop/close/Esc', () => {
    const quotaCard = makeCard({
      id: 'chat:quota-e2e',
      resumeSwitch: 'native',
      interruption: { kind: 'quota', label: '配额不足', detail: 'Antigravity hit its usage limit.' }
    })
    const netCard = makeCard({
      id: 'chat:net-e2e',
      resumeSwitch: 'worker',
      interruption: { kind: 'network', label: '网络中断', detail: 'ECONNRESET' }
    })

    for (const c of [quotaCard, netCard]) {
      assert.equal(canSwitchResumeModel(c), true)
      const resumeHtml = renderSplitResume(c, { busy: false, resuming: false, locale: 'zh' })
      const switchHtml = renderModelSwitchButton(c, { busy: false, open: false, locale: 'zh' })
      const rowHtml = renderReviewCardActionRow(c, {
        isCurrent: false,
        busy: false,
        hasPendingQuestions: false,
        hasInterruption: true,
        isReadPending: false,
        resumeButtonHtml: resumeHtml,
        quotaSwitchHtml: switchHtml,
        locale: 'zh'
      })

      // 1. Single Continue button (zero split caret) + single switch button opening searchable modal
      assert.equal(rowHtml.includes('split-btn'), false)
      assert.equal(rowHtml.includes('split-caret'), false)
      assert.equal((rowHtml.match(/data-action="resume"/g) ?? []).length, 1)
      assert.equal((rowHtml.match(/data-action="rs-toggle"/g) ?? []).length, 1)
      assert.ok(rowHtml.includes(c.id === quotaCard.id ? '切换额度并继续' : '切换模型并继续'))

      // Done footer also stays unified without split caret
      const doneFooter = renderDoneCardFooter(c, { busy: false, resumeButtonHtml: resumeHtml, quotaSwitchHtml: switchHtml })
      assert.equal((doneFooter.match(/data-action="resume"/g) ?? []).length, 1)
      assert.equal((doneFooter.match(/data-action="rs-toggle"/g) ?? []).length, 1)
      assert.equal(doneFooter.includes('split-caret'), false)
    }

    // 2. Clicking「切换额度并继续」opens searchable modal (warm cache -> instant ready with search input)
    const warm = options({ currentAgent: 'antigravity', isBotRelay: true, route: 'relay' })
    let st = openSwitcherWithCache(
      quotaCard.id,
      { agents: warm.agents, prefs: warm.prefs },
      { currentAgent: 'antigravity', interruptionKind: 'quota', route: 'relay', isBotRelay: true }
    )
    const openedModal = renderSwitcherModal(
      st,
      { title: quotaCard.title, workspace: '增长老师', interruptionLabel: '配额不足' },
      NOW,
      'zh'
    )
    assert.ok(openedModal.includes('data-rs-overlay="1"'))
    assert.ok(openedModal.includes(`data-rs-search="${quotaCard.id}"`))
    assert.ok(openedModal.includes('搜索模型和 Agent…'))
    assert.ok(openedModal.includes(`class="rs-backdrop" data-action="rs-cancel" data-id="${quotaCard.id}"`))
    assert.ok(openedModal.includes(`class="icon-btn rs-modal-close" type="button" data-action="rs-cancel" data-id="${quotaCard.id}"`))

    // 3. Search filtering, picking model + effort, and confirming request payload
    st = setQuery(st, 'opus')
    const filteredHtml = renderSwitcherLists(st, NOW, 'zh')
    assert.ok(filteredHtml.includes('Opus 5.5'))
    assert.equal(filteredHtml.includes('Sonnet 5.5'), false)

    st = chooseModel({ ...st, query: '' }, 'claude', 'claude-opus')
    st = chooseEffort(st, 'xhigh')
    assert.equal(canConfirm(st), true)
    assert.deepEqual(draftToRequest(st), {
      agent: 'claude',
      model: 'claude-opus',
      effort: 'xhigh'
    })

    // 4. Closing modal returns empty markup (Esc / backdrop / close button all route to closeSwitcher)
    assert.equal(renderSwitcherModal(null, null, NOW, 'zh'), '')
  })
})
