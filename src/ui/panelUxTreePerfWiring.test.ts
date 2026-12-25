import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { buildBatchRelayPlan } from '../batchRelay'
import { setLocale } from '../i18n/index'
import type { ResumeAgentOption, ReviewCard } from '../protocol'
import {
  applyCachedBatchRelayOptions,
  chooseBatchRelayAgent,
  mergeBatchRelayOptions,
  openBatchRelayDrawer,
  renderBatchRelayDrawer,
  renderBatchRelaySubbarButton
} from './batchRelayDrawer'
import {
  chooseAgent,
  chooseModel,
  mergeRefreshedOptions,
  openSwitcherWithCache,
  renderSwitcherModal,
  setQuery
} from './resumeSwitcher'
import {
  buildRunningHierarchy,
  renderSubtaskTreeDrawer,
  renderTreeHealthChipInner
} from './runningGrouping'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PANEL_TS = readFileSync(path.join(__dirname, 'panel.ts'), 'utf8')
const PANEL_HTML = readFileSync(path.join(__dirname, 'panel.html'), 'utf8')
const APP_CSS = readFileSync(path.join(__dirname, 'app.css'), 'utf8')
const CARD_DOM_PATCH_TS = readFileSync(path.join(__dirname, 'cardDomPatch.ts'), 'utf8')

const RAW_KEY_RE = /\b(?:panel|card|resume|worker|cli|quota|interruption|common)\.[a-z][a-zA-Z0-9.]*\b/

const SAMPLE_AGENTS: ResumeAgentOption[] = [
  {
    id: 'claude',
    name: 'Claude',
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 18, sessionPercent: 18, weeklyPercent: 10, resetsAt: null, exhausted: false },
    models: [
      { id: 'claude-sonnet-4', label: 'Claude Sonnet 4', isDefault: true, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' },
      { id: 'claude-opus-4', label: 'Claude Opus 4', isDefault: false, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' }
    ]
  },
  {
    id: 'codex',
    name: 'Codex',
    isCurrent: false,
    quota: { status: 'ok', usedPercent: 12, sessionPercent: 12, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex', isDefault: true, efforts: [] }]
  }
]

function makeCard(overrides: Partial<ReviewCard> & Pick<ReviewCard, 'id'>): ReviewCard {
  const now = Date.now() - 5_000
  return {
    kind: 'chat',
    bucket: 'review',
    rawState: 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-main',
    workspace: 'board-pro',
    repo: 'board-pro',
    paneKey: 'pane-1',
    title: overrides.title || overrides.id,
    agent: 'claude',
    promptPreview: '执行任务',
    replyPreview: '',
    updatedAt: now,
    reviewSinceAt: now,
    completedAt: null,
    ...overrides
  }
}

describe('Panel standalone modal, 0ms SWR, 3-level degraded tree, and 5 interruption kinds wiring', () => {
  test('standalone #resume-switcher-root wiring eliminates inline card injection and wires SWR + tree health in panel.ts/html/css', () => {
    assert.ok(PANEL_HTML.includes('id="resume-switcher-root"'), 'panel.html must mount #resume-switcher-root')
    assert.ok(!CARD_DOM_PATCH_TS.includes("'rs-panel'"), 'cardDomPatch.ts must drop obsolete inline rs-panel slot')

    assert.ok(PANEL_TS.includes("getElementById('resume-switcher-root')"), 'panel.ts must grab #resume-switcher-root')
    assert.ok(PANEL_TS.includes('renderSwitcherModal('), 'panel.ts must render modal via renderSwitcherModal')
    assert.ok(!PANEL_TS.includes('return renderSwitcher('), 'withResumeSwitcher must not inline renderSwitcher inside cards')
    assert.ok(!PANEL_TS.includes('renderSwitcherHtml:'), 'subtask drawer must not inline rs-panel inside subtask rows')
    assert.ok(PANEL_TS.includes('activeSwitcherCardId:'), 'subtask drawer must receive activeSwitcherCardId')

    assert.ok(PANEL_TS.includes("orca.plugin.on('resume.catalogUpdated'"), 'panel.ts must subscribe to resume.catalogUpdated')
    assert.ok(PANEL_TS.includes('openSwitcherWithCache('), 'toggleSwitcher must paint in 0ms from warm catalog')
    assert.ok(PANEL_TS.includes('mergeSwitcherRefreshedOptions('), 'toggleSwitcher must merge SWR options without losing draft')
    assert.ok(PANEL_TS.includes('applyCachedBatchRelayOptions('), 'batch relay drawer must paint in 0ms from warm catalog')
    assert.ok(PANEL_TS.includes('mergeBatchRelayOptions('), 'batch relay drawer must merge SWR options cleanly')

    assert.ok(PANEL_TS.includes("classes.push('has-tree-alert')"), 'degraded working parent card must attach has-tree-alert')
    assert.ok(PANEL_TS.includes('renderTreeHealthChipInner('), 'working parent card must render tree health summary chip')
    assert.ok(
      PANEL_TS.includes('resolveCardInterruption(card)'),
      'working cards with hard health interruption must surface badges/banners via resolveCardInterruption'
    )
    assert.ok(
      PANEL_TS.includes('isCardHardInterrupted(card)'),
      'working cards with hard health interruption must expose self-rescue controls via isCardHardInterrupted'
    )

    assert.ok(APP_CSS.includes('.rs-overlay'), 'app.css must style .rs-overlay')
    assert.ok(APP_CSS.includes('z-index: 65'), 'app.css must position .rs-overlay above batch drawer')
    assert.ok(APP_CSS.includes('.rs-modal'), 'app.css must style .rs-modal')
    assert.ok(APP_CSS.includes('.card.has-tree-alert'), 'app.css must style parent tree alert bar')
    assert.ok(APP_CSS.includes('.subtask-tree-row.is-depth-3'), 'app.css must style 3-level nested indentation')
    assert.ok(APP_CSS.includes('.subtask-role-badge.is-bot'), 'app.css must style Bot role badge')
    assert.ok(APP_CSS.includes('.subtask-role-badge.is-worker'), 'app.css must style Worker role badge')
    assert.ok(APP_CSS.includes('.br-intr-tag.is-warn'), 'app.css must style warning interruption pill in batch drawer')
  })

  test('0ms warm modal open + SWR merge preserves user draft and query while updating route warning and quota', () => {
    const now = Date.now()
    const warmState = openSwitcherWithCache(
      'card-1',
      { agents: SAMPLE_AGENTS, prefs: { byAgent: {} } },
      { currentAgent: 'claude', interruptionKind: 'network', route: 'relay' }
    )
    assert.equal(warmState.phase, 'ready', 'warm cache opens immediately in ready phase (0ms)')

    let edited = chooseAgent(warmState, 'codex')
    edited = chooseModel(edited, 'codex', 'gpt-5-codex')
    edited = setQuery(edited, 'gpt-5')

    const freshAgents: ResumeAgentOption[] = SAMPLE_AGENTS.map((a) =>
      a.id === 'codex'
        ? {
            ...a,
            quota: { status: 'ok', usedPercent: 42, sessionPercent: 42, weeklyPercent: null, resetsAt: null, exhausted: false }
          }
        : a
    )
    const merged = mergeRefreshedOptions(
      edited,
      {
        ok: true,
        agents: freshAgents,
        currentAgent: 'claude',
        recommendedAgent: 'claude',
        prefs: { byAgent: {} },
        route: 'relay',
        coordinator: 'Atlas',
        fallbackReasonCode: 'coordinator_interrupted',
        fallbackReason: 'Coordinator interrupted — falling back to direct relay'
      },
      'zh'
    )
    assert.deepEqual(merged.draft, { agent: 'codex', model: 'gpt-5-codex', effort: null })
    assert.equal(merged.query, 'gpt-5')
    assert.equal(merged.options?.agents.find((a) => a.id === 'codex')?.quota.usedPercent, 42)

    const modalHtml = renderSwitcherModal(
      merged,
      { title: 'API Gateway Fix', workspace: 'backend', interruptionLabel: '网络中断' },
      now,
      'zh'
    )
    assert.ok(modalHtml.includes('class="rs-overlay"'))
    assert.ok(modalHtml.includes('class="rs-modal-head"'))
    assert.ok(modalHtml.includes('class="rs-note is-warn"'))
    assert.ok(!RAW_KEY_RE.test(modalHtml))
    assert.ok(!modalHtml.includes('待审'))
  })

  test('3-level degraded tree surfaces parent alert, L2 interrupted Bot with native rs-toggle (0 inline panel), and L3 worker depth', () => {
    const now = Date.now()
    const rootBot = makeCard({
      id: 'chat:l1-growth',
      bucket: 'working',
      rawState: 'done',
      isBotChat: true,
      botName: 'AtlasBot',
      title: 'AtlasBot',
      waitingForChildren: true,
      waitingForExternal: true,
      activeChildCount: 2,
      childSessionIds: ['chat:l2-soy', 'chat:l3-worker'],
      workingSinceAt: now - 3_600_000
    })
    const midBot = makeCard({
      id: 'chat:l2-soy',
      bucket: 'working',
      rawState: 'done',
      isBotChat: true,
      botName: 'NovaBot',
      title: 'NovaBot',
      parentSessionId: 'chat:l1-growth',
      waitingForChildren: true,
      activeChildCount: 1,
      childSessionIds: ['chat:l3-worker'],
      resumeSwitch: 'native',
      interruption: {
        kind: 'network',
        label: '网络中断',
        detail: 'There was a network issue connecting to the server, please try again.'
      },
      promptPreview: 'Worker stopped on an error without reporting',
      workingSinceAt: now - 3_000_000
    })
    const leafWorker = makeCard({
      id: 'chat:l3-worker',
      bucket: 'working',
      rawState: 'working',
      title: 'design-panorama-jragent',
      parentSessionId: 'chat:l2-soy',
      workingPhase: 'executing',
      workingSinceAt: now - 300_000
    })

    const mkNode = (
      card: ReviewCard,
      depth: number,
      parentId: string | null,
      childIds: string[]
    ) => ({
      sessionId: card.id,
      depth,
      parentId,
      edgeKind: parentId ? ('orchestration_worker' as const) : null,
      attachment: parentId
        ? { kind: 'attached_child' as const, parentId, edgeKind: 'orchestration_worker' as const }
        : { kind: 'root' as const },
      childIds,
      subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
      card: {
        cardType: 'session' as const,
        id: card.id,
        needsDecision: false,
        hasUnackedHardHealth: Boolean(card.interruption),
        session: {
          id: card.id,
          bareId: card.id,
          kind: 'chat' as const,
          origin: 'human' as const,
          title: card.title,
          workspace: card.workspace,
          agent: card.agent,
          isBotChat: Boolean(card.isBotChat),
          isHomeChat: false,
          isBackfilledBotChat: false,
          isSupervisedWorker: false,
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: true,
          rawState: card.rawState,
          updatedAt: card.updatedAt,
          replyHash: '',
          normalizedReplyHash: '',
          activeBgTaskCount: 0,
          ownActiveChildCount: childIds.length,
          liveness: card.waitingForChildren ? ('running_bg_tasks' as const) : ('running_self' as const),
          health: card.interruption
            ? { kind: card.interruption.kind, sig: 's1', hard: true, detail: card.interruption.detail }
            : { kind: 'ok' as const },
          attention: 'acked' as const,
          hiddenInDone: false,
          hasUnackedHardHealth: Boolean(card.interruption),
          hasGenuineNewReply: false,
          workingSinceAt: card.workingSinceAt ?? card.updatedAt,
          reviewSinceAt: null,
          completedAt: null,
          archivedAt: null,
          snooze: null,
          linkedDecisionIds: [],
          parentEdge: null,
          childNodeIds: childIds,
          subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
          depth
        }
      },
      interruptedChildRefs: []
    })
    const tree = {
      roots: [rootBot.id],
      orphanRoots: [],
      nodesById: {
        [rootBot.id]: mkNode(rootBot, 0, null, [midBot.id]),
        [midBot.id]: mkNode(midBot, 1, rootBot.id, [leafWorker.id]),
        [leafWorker.id]: mkNode(leafWorker, 2, midBot.id, [])
      },
      counts: { workingRoots: 1, workingSubtasks: 2, workingTotal: 3 }
    }
    const summary = buildRunningHierarchy(tree, [rootBot, midBot, leafWorker])
    assert.equal(summary.groups.length, 1)
    const group = summary.groups[0]
    assert.equal(group.treeHealth.status, 'degraded')
    assert.equal(group.treeHealth.activeRunningCount, 1)
    assert.equal(group.treeHealth.interruptedCount, 1)
    assert.equal(group.treeHealth.maxDepth, 3)

    for (const locale of ['zh', 'en'] as const) {
      setLocale(locale)
      const chipHtml = renderTreeHealthChipInner(group.treeHealth, { locale })
      assert.ok(chipHtml.includes('subtasks-failed-pill'), `${locale} chip must highlight degraded count`)
      assert.ok(!RAW_KEY_RE.test(chipHtml))
      assert.ok(!chipHtml.includes('待审'))

      const drawerHtml = renderSubtaskTreeDrawer(rootBot.id, group.children, {
        currentId: null,
        compact: false,
        animating: false,
        collapsedDetailIds: new Set(),
        childNodes: group.childNodes,
        parentBotName: rootBot.botName,
        activeSwitcherCardId: midBot.id,
        isBusy: () => false,
        resolveQuoteState: () => 'idle',
        isCurrentConversation: () => false,
        locale,
        now
      })

      assert.ok(drawerHtml.includes('subtask-role-badge is-bot'), `${locale} L2 Bot must render Bot role badge`)
      assert.ok(drawerHtml.includes('subtask-role-badge is-worker'), `${locale} L3 Worker must render Worker role badge`)
      assert.ok(drawerHtml.includes('data-subtask-depth="2"'), `${locale} L3 Worker must render visual depth 2`)
      assert.equal(drawerHtml.includes('data-action="rs-toggle"'), false, `${locale} L2 subtask stays read-only without per-child switch button`)
      assert.equal(drawerHtml.includes('data-action="resume"'), false, `${locale} L2 subtask stays read-only without per-child resume button`)
      assert.equal(drawerHtml.includes('subtask-resume-caret'), false, `${locale} drawer must not render legacy split caret`)
      assert.ok(!drawerHtml.includes('class="rs-panel"'), `${locale} drawer must never inline rs-panel inside subtask rows`)
      assert.ok(
        drawerHtml.includes('There was a network issue connecting to the server'),
        `${locale} L2 error banner must surface real interruption detail`
      )
      assert.ok(!RAW_KEY_RE.test(drawerHtml))
      assert.ok(!drawerHtml.includes('待审'))
    }
    setLocale('en')
  })

  test('batch relay drawer accepts all 5 interruption kinds with warm SWR cache and distinct tone classes', () => {
    const cards: ReviewCard[] = [
      makeCard({ id: 'c-quota', interruption: { kind: 'quota', label: 'Quota', detail: 'limit' } }),
      makeCard({ id: 'c-net', interruption: { kind: 'network', label: 'Network', detail: 'timeout' } }),
      makeCard({ id: 'c-cancel', interruption: { kind: 'cancelled', label: 'Cancelled', detail: 'aborted' } }),
      makeCard({ id: 'c-fail', interruption: { kind: 'failed', label: 'Failed', detail: 'crash' } }),
      makeCard({ id: 'c-stall', interruption: { kind: 'stalled', label: 'Stalled', detail: 'stuck' } }),
      makeCard({ id: 'c-normal', interruption: undefined })
    ]
    const plan = buildBatchRelayPlan(cards)
    assert.equal(plan.candidates.length, 5)
    assert.equal(plan.defaultSelectedIds.length, 5)

    let state = openBatchRelayDrawer(plan)
    state = applyCachedBatchRelayOptions(state, { agents: SAMPLE_AGENTS, prefs: { byAgent: {} } })
    assert.equal(state.optionsLoading, false, 'warm cache paints batch drawer model options in 0ms')
    state = chooseBatchRelayAgent(state, 'codex')
    state = mergeBatchRelayOptions(
      state,
      { ok: true, agents: SAMPLE_AGENTS, recommendedAgent: 'claude', prefs: { byAgent: {} }, stale: false },
      'zh'
    )
    assert.equal(state.agent, 'codex', 'SWR merge preserves user-chosen batch agent')

    for (const locale of ['zh', 'en'] as const) {
      const subbarBtn = renderBatchRelaySubbarButton(plan, 5, locale)
      assert.ok(subbarBtn.includes('data-action="batch-relay-open"'))
      const html = renderBatchRelayDrawer(state, plan, locale, { now: Date.now() })
      assert.ok(html.includes('br-intr-tag is-quota'))
      assert.ok(html.includes('br-intr-tag is-warn'))
      assert.ok(html.includes('br-intr-tag is-failed'))
      assert.ok(!RAW_KEY_RE.test(html))
      assert.ok(!html.includes('待审'))
    }
  })
})
