import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { QuotaSwitchOptionsResult, QuotaSwitchTarget, ResumeAgentOption, ReviewCard } from './protocol'
import { exhaustedModelsFromBuckets } from './resumeSwitch'
import { accountTargetKey, agentTargetKey, botSetCommand, buildQuotaSwitchTargets, modelTargetKey, parseAgentAccounts } from './quotaSwitch'
import {
  applyQuotaOptions,
  beginQuotaSubmit,
  createQuotaSwitchState,
  failQuotaSubmit,
  isQuotaSwitchBusy,
  renderQuotaSwitchButton,
  renderQuotaSwitchPanel,
  showsQuotaSwitch
} from './ui/quotaSwitcher'

function agent(id: string, over: Partial<ResumeAgentOption> = {}, used: number | null = 10): ResumeAgentOption {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    isCurrent: false,
    quota: { status: used === null ? 'unknown' : 'ok', usedPercent: used, sessionPercent: used, weeklyPercent: null, resetsAt: null, exhausted: (used ?? 0) >= 100 },
    models: [{ id: `${id}-m`, label: `${id} model`, isDefault: true, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' }],
    ...over
  }
}
const PREFS = { byAgent: {} }

describe('parseAgentAccounts (`orca account list --json`)', () => {
  test('counts managed accounts plus the system sign-in; Antigravity never has a system identity', () => {
    const list = parseAgentAccounts({
      claude: { accounts: [{ id: 'c1', email: 'work@x.dev' }], activeAccountId: null, systemDefault: { email: 'me@x.dev' } },
      codex: { accounts: [], activeAccountId: null, systemDefault: { workspaceLabel: 'Personal (Free)' } },
      antigravity: { accounts: [{ id: 'g1', email: 'g@x.dev' }], activeAccountId: null, selectedAccountId: 'g1', systemDefault: { email: 'ignored' } },
      rateLimits: {}
    })
    const claude = list.find((a) => a.agent === 'claude')!
    assert.deepEqual(claude.identities.map((i) => i.id), ['c1', 'system'])
    assert.equal(claude.currentId, 'system')
    assert.equal(list.find((a) => a.agent === 'codex')!.identities[0].label, 'Personal (Free)')
    const agy = list.find((a) => a.agent === 'antigravity')!
    assert.deepEqual(agy.identities.map((i) => i.id), ['g1'])
    assert.equal(agy.currentId, 'g1')
  })

  test('garbage input is safe', () => {
    assert.deepEqual(parseAgentAccounts(null), [])
    assert.deepEqual(parseAgentAccounts('x'), [])
    assert.deepEqual(parseAgentAccounts({ claude: { accounts: 'nope' } })[0].identities, [])
  })
})

describe('buildQuotaSwitchTargets', () => {
  const agents = [agent('antigravity', {}, 100), agent('claude', {}, 30), agent('codex', {}, 5), agent('dsh', { models: [], modelsError: 'x' }, null)]

  test('other agents with quota only, lowest usage first; exhausted / catalog-broken / own agent are excluded', () => {
    const targets = buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents, prefs: PREFS, accounts: [] })
    assert.deepEqual(targets.map((x) => x.key), [agentTargetKey('codex'), agentTargetKey('claude')])
    assert.equal(targets[0].model, 'codex-m')
    assert.equal(targets[0].effort, 'high')
    assert.equal(targets[0].usedPercent, 5)
  })

  test('remembered agent leads the Agent targets', () => {
    const targets = buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents, prefs: { agent: 'claude', byAgent: { claude: { model: 'claude-m' } } }, accounts: [] })
    assert.deepEqual(targets.map((x) => x.key), [agentTargetKey('claude'), agentTargetKey('codex')])
  })

  test('same-provider accounts come first, only when ≥ 2 identities exist, never the one already in use, and ignore the stale exhausted flag', () => {
    const two = [{ agent: 'antigravity', identities: [{ id: 'a1', label: 'old' }, { id: 'a2', label: 'spare' }], currentId: 'a1' }]
    const withSpare = buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents, prefs: PREFS, accounts: two })
    assert.deepEqual(withSpare.map((x) => x.key), [accountTargetKey('antigravity', 'a2'), agentTargetKey('codex'), agentTargetKey('claude')])
    assert.equal(withSpare[0].kind, 'account')
    assert.equal(withSpare[0].accountLabel, 'spare')
    assert.equal(withSpare[0].model, 'antigravity-m')

    const one = [{ agent: 'antigravity', identities: [{ id: 'a1', label: 'only' }], currentId: null }]
    assert.equal(buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents, prefs: PREFS, accounts: one }).some((x) => x.kind === 'account'), false)

    const sys = [{ agent: 'claude', identities: [{ id: 'c1', label: 'work' }, { id: 'system', label: 'me' }], currentId: 'system' }]
    const fromClaude = buildQuotaSwitchTargets({ currentAgent: 'claude', agents, prefs: PREFS, accounts: sys })
    assert.equal(fromClaude[0].key, accountTargetKey('claude', 'c1'))
  })

  test('nothing available → empty list', () => {
    const none = [agent('antigravity', {}, 100), agent('claude', {}, 100)]
    assert.deepEqual(buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents: none, prefs: PREFS, accounts: [] }), [])
  })
})

describe('per-model quota buckets (Antigravity)', () => {
  const NOW = 1_797_000_000_000
  const raw = (gemini: number, tp: number, geminiReset: number | null = NOW + 1000) => ({
    status: 'ok',
    buckets: [
      { id: 'gemini-5h', group: 'Gemini Models', usedPercent: gemini, resetsAt: geminiReset },
      { id: '3p-5h', group: 'Claude and GPT models', usedPercent: tp, resetsAt: null }
    ]
  })
  const ids = ['gemini-4-neon', 'claude-opus-5-5', 'gpt-6']

  test('a full Gemini bucket exhausts only gemini-* models; a full Claude/GPT bucket exhausts the rest', () => {
    assert.deepEqual(exhaustedModelsFromBuckets('antigravity', raw(100, 0), ids, NOW), ['gemini-4-neon'])
    assert.deepEqual(exhaustedModelsFromBuckets('antigravity', raw(10, 100), ids, NOW), ['claude-opus-5-5', 'gpt-6'])
    assert.deepEqual(exhaustedModelsFromBuckets('antigravity', raw(10, 10), ids, NOW), [])
  })

  test('a bucket whose reset time already passed no longer counts; other agents / missing buckets are unknown (undefined)', () => {
    assert.deepEqual(exhaustedModelsFromBuckets('antigravity', raw(100, 0, NOW - 1), ids, NOW), [])
    assert.equal(exhaustedModelsFromBuckets('claude', raw(100, 0), ids, NOW), undefined)
    assert.equal(exhaustedModelsFromBuckets('antigravity', { status: 'ok' }, ids, NOW), undefined)
    assert.equal(exhaustedModelsFromBuckets('antigravity', null, ids, NOW), undefined)
  })

  const own = (over: Partial<ResumeAgentOption> = {}): ResumeAgentOption =>
    agent('antigravity', {
      models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [] },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', isDefault: false, efforts: [] }
      ],
      exhaustedModels: ['gemini-4-neon'],
      ...over
    }, 100)

  test('same-Agent model and same-provider account come first for Bot chats, followed by cross-Agent targets marked relayFork', () => {
    const agents = [own(), agent('claude', {}, 5)]
    const chat = buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents, prefs: PREFS, accounts: [] })
    assert.deepEqual(chat.map((x) => x.key), [modelTargetKey('antigravity', 'claude-opus-5-5'), agentTargetKey('claude')])
    assert.equal(chat[0].kind, 'model')
    assert.equal(chat[0].persistent, undefined)
    assert.equal(chat[1].relayFork, undefined)

    const spareAccounts = [{ agent: 'antigravity', identities: [{ id: 'a1', label: 'old' }, { id: 'a2', label: 'spare' }], currentId: 'a1' }]
    const bot = buildQuotaSwitchTargets({
      currentAgent: 'antigravity',
      agents,
      prefs: PREFS,
      accounts: spareAccounts,
      botName: 'Atlas',
      allowBotCrossAgentRelay: true
    })
    assert.deepEqual(bot.map((x) => x.key), [
      modelTargetKey('antigravity', 'claude-opus-5-5'),
      accountTargetKey('antigravity', 'a2'),
      agentTargetKey('claude')
    ])
    assert.equal(bot[0].persistent, true)
    assert.equal(bot[0].restoreCommand, botSetCommand('Atlas', 'gemini-4-neon'))
    assert.equal(bot[0].relayFork, undefined)
    assert.equal(bot[1].kind, 'account')
    assert.equal(bot[1].relayFork, undefined)
    assert.equal(bot[2].kind, 'agent')
    assert.equal(bot[2].relayFork, true)

    // Without allowBotCrossAgentRelay, Bot chats keep in-place targets only (safe before caller wires relayFork).
    const botInPlaceOnly = buildQuotaSwitchTargets({
      currentAgent: 'antigravity',
      agents,
      prefs: PREFS,
      accounts: spareAccounts,
      botName: 'Atlas'
    })
    assert.deepEqual(botInPlaceOnly.map((x) => x.key), [
      modelTargetKey('antigravity', 'claude-opus-5-5'),
      accountTargetKey('antigravity', 'a2')
    ])
  })

  test('no per-model info and no other agents with quota → empty list', () => {
    const t = buildQuotaSwitchTargets({ currentAgent: 'antigravity', agents: [own({ exhaustedModels: undefined })], prefs: PREFS, accounts: [], botName: 'Atlas' })
    assert.deepEqual(t, [])
  })
})

describe('quota switch card UI', () => {
  const card = (over: Partial<ReviewCard> = {}) =>
    ({ id: 'c1', resumeSwitch: 'relay', interruption: { kind: 'quota', label: 'Quota', detail: 'Antigravity hit its usage limit.' }, ...over }) as ReviewCard
  const t1: QuotaSwitchTarget = { key: 'agent:claude', kind: 'agent', agent: 'claude', agentName: 'Claude', model: 'm', modelLabel: 'Sonnet', usedPercent: 12 }
  const t2: QuotaSwitchTarget = { key: 'account:antigravity:a2', kind: 'account', agent: 'antigravity', agentName: 'Antigravity', accountId: 'a2', accountLabel: 'spare@x.dev', modelLabel: 'Gemini' }

  test('button shows only for quota failures on switch-capable cards (relay / worker), also for native Bot main chats, never for network failures', () => {
    assert.equal(showsQuotaSwitch(card()), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: 'worker' })), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: 'native' })), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: undefined })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'network', label: 'Network', detail: 'rate limit' } })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'failed', label: 'Failed', detail: 'Antigravity hit its usage limit.' } })), true)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'failed', label: 'Failed', detail: 'stopped while in progress' } })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: undefined })), false)
    assert.equal(showsQuotaSwitch(card({ needsDecision: true })), false)
  })

  test('single in-place target switches at once; several open the menu with the default selected; none shows the error', () => {
    const base = createQuotaSwitchState('c1')
    const one = applyQuotaOptions(base, { ok: true, targets: [t2], defaultKey: t2.key })
    assert.equal(one.phase, 'submitting')
    assert.equal(one.selectedKey, t2.key)

    const many = applyQuotaOptions(base, { ok: true, targets: [t2, t1], defaultKey: t2.key })
    assert.equal(many.phase, 'menu')
    assert.equal(many.selectedKey, t2.key)

    const bad: QuotaSwitchOptionsResult = { ok: false, message: 'Nothing to switch to', targets: [], defaultKey: null }
    const none = applyQuotaOptions(base, bad)
    assert.equal(none.phase, 'error')
    assert.equal(none.error, 'Nothing to switch to')
  })

  test('a persistent (Bot default model) target never auto-switches: it opens the menu and states the persistent change', () => {
    const persistent: QuotaSwitchTarget = { key: 'model:antigravity:claude-opus-5-5', kind: 'model', agent: 'antigravity', agentName: 'Antigravity', model: 'claude-opus-5-5', modelLabel: 'Claude Opus 5.5', persistent: true }
    const st = applyQuotaOptions(createQuotaSwitchState('c1'), { ok: true, targets: [persistent], defaultKey: persistent.key })
    assert.equal(st.phase, 'menu')
    const html = renderQuotaSwitchPanel(st, 'en')
    assert.ok(html.includes('Antigravity · Claude Opus 5.5'))
    assert.ok(html.includes('Changes the Bot’s default model (persistent)'))
    assert.ok(renderQuotaSwitchPanel(st, 'zh').includes('将持久更改 Bot 默认模型'))
    assert.equal(failQuotaSubmit(beginQuotaSubmit(st, persistent.key), 'x').phase, 'menu')
    const plainModel: QuotaSwitchTarget = { ...persistent, persistent: undefined }
    assert.ok(renderQuotaSwitchPanel(applyQuotaOptions(createQuotaSwitchState('c1'), { ok: true, targets: [plainModel, t1], defaultKey: plainModel.key }), 'en').includes('Same Agent'))
  })

  test('failure keeps the menu when other rows exist (retry another target), else the error alone; busy covers loading + submitting', () => {
    const menu = applyQuotaOptions(createQuotaSwitchState('c1'), { ok: true, targets: [t2, t1], defaultKey: t2.key })
    const submitting = beginQuotaSubmit(menu, t1.key)
    assert.equal(isQuotaSwitchBusy(submitting), true)
    assert.equal(isQuotaSwitchBusy(createQuotaSwitchState('c1')), true)
    assert.equal(isQuotaSwitchBusy(menu), false)
    const failed = failQuotaSubmit(submitting, 'launch failed')
    assert.equal(failed.phase, 'menu')
    assert.equal(failed.error, 'launch failed')
    const solo = failQuotaSubmit(beginQuotaSubmit(applyQuotaOptions(createQuotaSwitchState('c1'), { ok: true, targets: [t2], defaultKey: t2.key }), t2.key), 'boom')
    assert.equal(solo.phase, 'error')
  })

  test('renders bilingual button (zero raw keys), disabled + spinner while working, menu rows with default tag and inline error', () => {
    for (const locale of ['en', 'zh'] as const) {
      const idle = renderQuotaSwitchButton(card(), null, { busy: false, locale })
      assert.ok(idle.includes('data-action="quota-switch"'))
      assert.equal(/quota\.[a-zA-Z]+/.test(idle.replace(/data-action="quota-switch"|btn-quota-switch|qs-/g, '')), false, `raw key leaked (${locale})`)
      assert.equal(idle.includes('disabled'), false)
    }
    assert.ok(renderQuotaSwitchButton(card(), null, { busy: false, locale: 'en' }).includes('Switch quota &amp; continue'))
    assert.ok(renderQuotaSwitchButton(card(), null, { busy: false, locale: 'zh' }).includes('切换额度并继续'))

    const working = renderQuotaSwitchButton(card(), createQuotaSwitchState('c1'), { busy: false, locale: 'zh' })
    assert.ok(working.includes('disabled'))
    assert.ok(working.includes('qs-spin'))
    assert.ok(working.includes('切换中…'))

    const menu = applyQuotaOptions(createQuotaSwitchState('c1'), { ok: true, targets: [t2, t1], defaultKey: t2.key })
    const html = renderQuotaSwitchPanel({ ...menu, error: 'Could not switch' }, 'en')
    assert.ok(html.includes('role="alert"'))
    assert.ok(html.includes('Could not switch'))
    assert.equal((html.match(/data-action="quota-pick"/g) ?? []).length, 2)
    assert.ok(html.includes('Antigravity · account spare@x.dev'))
    assert.ok(html.includes('Claude · Sonnet'))
    assert.ok(html.includes('12% used'))
    assert.equal((html.match(/qs-row-tag/g) ?? []).length, 1)
    assert.equal(renderQuotaSwitchPanel(createQuotaSwitchState('c1'), 'en'), '')
    assert.equal(renderQuotaSwitchPanel(null, 'en'), '')
  })

  test('repro: single cross-Agent relay target (plain or Bot relayFork) must never auto-submit silently and must disclose new relay session in menu', () => {
    const base = createQuotaSwitchState('c1')
    const soloCrossAgent = applyQuotaOptions(base, { ok: true, targets: [t1], defaultKey: t1.key })
    assert.equal(soloCrossAgent.phase, 'menu', 'single cross-Agent target must pause in confirmation menu')
    const crossHtmlZh = renderQuotaSwitchPanel(soloCrossAgent, 'zh')
    assert.ok(crossHtmlZh.includes('新开'), 'zh menu must explicitly disclose starting a new relay chat')
    assert.ok(crossHtmlZh.includes('接力'), 'zh menu must label cross-Agent target as relay')
    const crossHtmlEn = renderQuotaSwitchPanel(soloCrossAgent, 'en')
    assert.ok(/new .*relay/i.test(crossHtmlEn), 'en menu must explicitly disclose starting a new relay chat')
    assert.equal(failQuotaSubmit(beginQuotaSubmit(soloCrossAgent, t1.key), 'boom').phase, 'menu')

    const botRelayFork: QuotaSwitchTarget = { ...t1, relayFork: true }
    const soloBotFork = applyQuotaOptions(base, { ok: true, targets: [botRelayFork], defaultKey: botRelayFork.key })
    assert.equal(soloBotFork.phase, 'menu', 'single Bot relayFork target must pause in confirmation menu')
    assert.ok(renderQuotaSwitchPanel(soloBotFork, 'zh').includes('同 Bot 工作区新开会话接力'))
    assert.ok(renderQuotaSwitchPanel(soloBotFork, 'en').includes('Starts a new relay chat in this Bot workspace'))
  })
})

describe('panel wiring for 「切换额度并继续」', () => {
  const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui')
  const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
  const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

  test('panel routes both actions to the worker, guards double clicks and never toasts a failure', () => {
    for (const needle of ["'quota-switch'", "'quota-pick'", "'card.quotaSwitchOptions'", "'card.quotaSwitch'", 'quota-load:', 'quota-with:', 'quotaSwitchHtml:']) {
      assert.ok(panelSrc.includes(needle), `panel.ts missing ${needle}`)
    }
    const runBlock = panelSrc.slice(panelSrc.indexOf('async function runQuotaSwitch('), panelSrc.indexOf('/** 「切换额度并继续」 click'))
    assert.equal(runBlock.includes("tone: 'danger'"), false, 'quota switch failures must stay inline, not toast')
    assert.ok(runBlock.includes('failQuotaSubmit('))
    assert.ok(runBlock.includes('confirmedCrossAgent'), 'panel runQuotaSwitch must forward confirmedCrossAgent')
    const pickBlock = panelSrc.slice(panelSrc.indexOf("if (action === 'quota-pick')"), panelSrc.indexOf("if (action === 'rs-toggle')"))
    assert.ok(pickBlock.includes('runQuotaSwitch(id, btn.dataset.key, true)'), 'explicit menu pick must pass confirmedCrossAgent=true')
  })

  test('CSS keeps three buttons on one row without wrapping and gives the button a fixed height', () => {
    assert.ok(/\.btn-grid\.cols-quota\s*\{[^}]*grid-template-columns:/.test(cssSrc))
    const block = cssSrc.slice(cssSrc.indexOf('.btn-quota-switch {'))
    assert.ok(/\.btn-quota-switch\s*\{[^}]*min-width:\s*0/.test(block))
    assert.ok(block.includes('.qs-label-short'))
    for (const rule of ['.qs-menu', '.qs-row', '.qs-error', '.qs-spin']) assert.ok(cssSrc.includes(rule), `missing css ${rule}`)
  })
})
