import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ResumeAgentOption, ReviewCard } from './protocol'
import { exhaustedModelsFromBuckets } from './resumeSwitch'
import { accountTargetKey, agentTargetKey, botSetCommand, buildQuotaSwitchTargets, modelTargetKey, parseAgentAccounts } from './quotaSwitch'
import {
  canSwitchResumeModel,
  renderModelSwitchButton,
  renderQuotaSwitchButton,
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

describe('quota / model switch button UI (direct searchable modal entry)', () => {
  const card = (over: Partial<ReviewCard> = {}) =>
    ({ id: 'c1', resumeSwitch: 'relay', interruption: { kind: 'quota', label: 'Quota', detail: 'Antigravity hit its usage limit.' }, ...over }) as ReviewCard

  test('showsQuotaSwitch matches quota failures only; canSwitchResumeModel matches all switch-capable interrupted cards', () => {
    assert.equal(showsQuotaSwitch(card()), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: 'worker' })), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: 'native' })), true)
    assert.equal(showsQuotaSwitch(card({ resumeSwitch: undefined })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'network', label: 'Network', detail: 'rate limit' } })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'failed', label: 'Failed', detail: 'Antigravity hit its usage limit.' } })), true)
    assert.equal(showsQuotaSwitch(card({ interruption: { kind: 'failed', label: 'Failed', detail: 'stopped while in progress' } })), false)
    assert.equal(showsQuotaSwitch(card({ interruption: undefined })), false)
    assert.equal(showsQuotaSwitch(card({ needsDecision: true })), false)

    // Non-quota interrupted cards (network/failed/cancelled/stalled) also open the same searchable picker modal
    for (const kind of ['quota', 'network', 'failed', 'cancelled', 'stalled'] as const) {
      for (const support of ['relay', 'worker', 'native'] as const) {
        assert.equal(
          canSwitchResumeModel(card({ resumeSwitch: support, interruption: { kind, label: kind } })),
          true,
          `${kind}/${support} should open searchable model picker`
        )
      }
    }
    assert.equal(canSwitchResumeModel(card({ resumeSwitch: undefined })), false)
    assert.equal(canSwitchResumeModel(card({ interruption: undefined })), false)
    assert.equal(canSwitchResumeModel(card({ needsDecision: true })), false)
  })

  test('renders bilingual switch button with data-action="rs-toggle" (direct modal trigger), zero raw keys, and quota vs generic labels', () => {
    const quotaCard = card()
    const networkCard = card({ interruption: { kind: 'network', label: 'Network', detail: 'ECONNRESET' } })

    for (const locale of ['en', 'zh'] as const) {
      for (const c of [quotaCard, networkCard]) {
        const idle = renderModelSwitchButton(c, { busy: false, open: false, locale })
        assert.ok(idle.includes('data-action="rs-toggle"'))
        assert.ok(idle.includes('aria-haspopup="dialog"'))
        assert.ok(idle.includes('aria-expanded="false"'))
        assert.equal(idle.includes('data-action="quota-switch"'), false)
        assert.equal(/(?:quota|resume)\.[a-zA-Z]+/.test(idle.replace(/btn-quota-switch|qs-/g, '')), false, `raw key leaked (${locale})`)
        assert.equal(idle.includes('disabled'), false)
      }
    }

    assert.ok(renderQuotaSwitchButton(quotaCard, { busy: false, locale: 'en' }).includes('Switch quota &amp; continue'))
    assert.ok(renderQuotaSwitchButton(quotaCard, { busy: false, locale: 'zh' }).includes('切换额度并继续'))
    assert.ok(renderModelSwitchButton(networkCard, { busy: false, locale: 'en' }).includes('Switch model &amp; continue'))
    assert.ok(renderModelSwitchButton(networkCard, { busy: false, locale: 'zh' }).includes('切换模型并继续'))

    const opened = renderModelSwitchButton(quotaCard, { busy: false, open: true, locale: 'zh' })
    assert.ok(opened.includes('is-open'))
    assert.ok(opened.includes('aria-expanded="true"'))

    const submitting = renderModelSwitchButton(quotaCard, { busy: false, open: true, submitting: true, locale: 'zh' })
    assert.ok(submitting.includes('disabled'))
    assert.ok(submitting.includes('qs-spin'))
    assert.ok(submitting.includes('切换中…'))
  })
})

describe('panel wiring for unified 「切换额度并继续 / 切换模型并继续」 -> searchable modal', () => {
  const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui')
  const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
  const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

  test('panel routes the switch button directly to toggleSwitcher (no legacy inline quota menu or split-caret duplication)', () => {
    assert.ok(panelSrc.includes("if (action === 'rs-toggle')"))
    assert.ok(panelSrc.includes('toggleSwitcher(id)'))
    assert.ok(panelSrc.includes('renderModelSwitchButton('))
    assert.ok(panelSrc.includes('quotaSwitchHtml:'))
    assert.ok(panelSrc.includes('pendingSwitcherAutoFocus'))
    // Legacy inline quota menu & split-button dead paths must be completely removed from panel.ts
    assert.equal(panelSrc.includes("'quota-switch'"), false)
    assert.equal(panelSrc.includes("'quota-pick'"), false)
    assert.equal(panelSrc.includes('card.quotaSwitchOptions'), false)
    assert.equal(panelSrc.includes('renderQuotaSwitchPanel'), false)
  })

  test('CSS keeps three buttons on one row cleanly, removes dead split-caret & inline qs-menu rules, and styles switch button', () => {
    assert.ok(/\.btn-grid\.cols-quota\s*\{[^}]*grid-template-columns:/.test(cssSrc))
    assert.ok(/\.btn-grid\.cols-rescue\s*\{[^}]*grid-template-columns:/.test(cssSrc))
    const block = cssSrc.slice(cssSrc.indexOf('.btn-quota-switch {'))
    assert.ok(/\.btn-quota-switch\s*\{[^}]*min-width:\s*0/.test(block))
    assert.ok(block.includes('.qs-label-short'))
    assert.ok(cssSrc.includes('.qs-spin'))
    assert.ok(cssSrc.includes('.subtask-switch-btn'))
    for (const deadRule of ['.split-btn', '.split-caret', '.subtask-resume-caret', '.qs-panel', '.qs-menu', '.qs-row']) {
      assert.equal(cssSrc.includes(deadRule), false, `dead CSS rule should be removed: ${deadRule}`)
    }
  })
})
