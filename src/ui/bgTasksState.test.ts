import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import {
  buildBgTasksFingerprint,
  pruneBgTasksExpandedIds,
  renderBgTasksBlock,
  resolveVisibleBgTasks,
  toggleBgTasksExpanded
} from './bgTasksState'
import { renderSubtaskTreeDrawer } from './runningGrouping'

function makeWorkingCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'sess-bg-1',
    cardType: 'session',
    kind: 'chat',
    agent: 'claude',
    rawState: 'done',
    bucket: 'working',
    liveness: 'running_bg_tasks',
    health: { kind: 'ok' },
    needsDecision: false,
    activeChildCount: 1,
    waitingForChildren: true,
    workingPhase: 'waiting_children',
    worktreeId: 'wt-1',
    workspace: 'board-pro',
    repo: 'board-pro',
    paneKey: 'structured-agent-session-sess-bg-1:1',
    title: 'Run tests in background',
    replyPreview: '',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: 1_700_000_000_000,
    reviewSinceAt: null,
    completedAt: null,
    ...overrides
  }
}

describe('bgTasksState (running background commands UI)', () => {
  const NOW = 1_700_000_125_000

  test('renders a single running command with tooltip, live elapsed time, and no expand button', () => {
    const card = makeWorkingCard({
      activeBgTaskCount: 1,
      activeBgTaskLabels: ['bun test --watch src/domain'],
      activeBgTasks: [
        {
          label: 'bun test --watch src/domain',
          startedAt: NOW - 65_000,
          kind: 'command'
        }
      ]
    })
    const html = renderBgTasksBlock(card, { now: NOW, locale: 'zh' })
    assert.ok(html.includes('bg-tasks-box'))
    assert.ok(html.includes('title="bun test --watch src/domain"'))
    assert.ok(html.includes(`data-live-since="${NOW - 65_000}"`))
    assert.ok(html.includes('1m05s') || html.includes('1m 5s') || html.includes('1m'))
    assert.equal(html.includes('data-action="toggle-bg-tasks"'), false, 'single command must not render expand button')
    assert.equal(html.includes('card.bgTasks'), false, 'must not leak raw i18n keys')
  })

  test('renders multiple running commands collapsed with +N toggle and expands to show all commands', () => {
    const card = makeWorkingCard({
      activeBgTaskCount: 3,
      activeBgTaskLabels: ['npm run dev', 'bun test --watch', 'tail -f logs/app.log'],
      activeBgTasks: [
        { label: 'npm run dev', startedAt: NOW - 120_000, kind: 'command' },
        { label: 'bun test --watch', startedAt: NOW - 45_000, kind: 'command' },
        { label: 'tail -f logs/app.log', startedAt: NOW - 10_000, kind: 'command' }
      ]
    })

    const expandedIds = new Set<string>()
    const collapsedFp = buildBgTasksFingerprint(card, expandedIds)
    const collapsedHtml = renderBgTasksBlock(card, { expanded: false, now: NOW, locale: 'zh' })
    assert.ok(collapsedHtml.includes('npm run dev'))
    assert.ok(collapsedHtml.includes('+2'))
    assert.ok(collapsedHtml.includes('data-action="toggle-bg-tasks"'))
    assert.ok(collapsedHtml.includes('aria-expanded="false"'))
    assert.equal(collapsedHtml.includes('bun test --watch'), false, 'collapsed view only shows first command')
    assert.equal(collapsedHtml.includes('card.bgTasks'), false)

    assert.equal(toggleBgTasksExpanded(card.id, expandedIds), true)
    const expandedFp = buildBgTasksFingerprint(card, expandedIds)
    assert.notEqual(collapsedFp, expandedFp, 'fingerprint must change on toggle so virtual list re-renders')

    const expandedHtml = renderBgTasksBlock(card, { expanded: expandedIds.has(card.id), now: NOW, locale: 'en' })
    assert.ok(expandedHtml.includes('aria-expanded="true"'))
    assert.ok(expandedHtml.includes('npm run dev'))
    assert.ok(expandedHtml.includes('bun test --watch'))
    assert.ok(expandedHtml.includes('tail -f logs/app.log'))
    assert.ok(expandedHtml.includes(`data-live-since="${NOW - 45_000}"`))
    assert.ok(expandedHtml.includes(`data-live-since="${NOW - 10_000}"`))
    assert.equal(expandedHtml.includes('card.bgTasks'), false, 'en locale must not leak raw i18n keys')
  })

  test('clears rendered output and prunes expand state once background commands settle', () => {
    const expandedIds = new Set<string>(['sess-bg-1'])
    const settledCard = makeWorkingCard({
      activeBgTaskCount: 0,
      activeBgTaskLabels: ['stale-cmd'],
      activeBgTasks: [{ label: 'stale-cmd', startedAt: NOW - 5_000 }]
    })
    assert.deepEqual(resolveVisibleBgTasks(settledCard), [])
    assert.equal(renderBgTasksBlock(settledCard, { expanded: true, now: NOW, locale: 'zh' }), '')
    assert.equal(buildBgTasksFingerprint(settledCard, expandedIds), '')
    pruneBgTasksExpandedIds(expandedIds, [settledCard])
    assert.equal(expandedIds.has('sess-bg-1'), false)
  })

  test('shares compact running background command strip on subtask nodes inside renderSubtaskTreeDrawer', () => {
    const child = makeWorkingCard({
      id: 'sub-bg-1',
      title: 'Worker compiling',
      activeBgTaskCount: 1,
      activeBgTasks: [{ label: 'cargo build --release', startedAt: NOW - 30_000, kind: 'command' }]
    })
    const html = renderSubtaskTreeDrawer('parent-1', [child], {
      currentId: null,
      compact: false,
      now: NOW,
      locale: 'zh',
      isBusy: () => false,
      resolveQuoteState: () => 'idle',
      isCurrentConversation: () => false
    })
    assert.ok(html.includes('bg-tasks-box is-compact is-subtask'))
    assert.ok(html.includes('cargo build --release'))
    assert.ok(html.includes(`data-live-since="${NOW - 30_000}"`))
  })
})
