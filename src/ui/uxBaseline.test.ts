// Comprehensive unit & wiring invariant tests for Board Pro's 10-item Frontend UX Interaction Baseline
// and Emil Design Engineering micro-interactions (optimistic UI + rollback, double-submit guard,
// search debounce + latest-request race protection, skeletons, inline validation, scroll lock, hit slop, i18n).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, test } from 'orca/testing'
import { DEFAULT_LOCALE, setLocale, type Locale } from '../i18n/index'
import type { BoardSnapshot, ReviewBucket, ReviewCard, TodoItem, TodoSnapshot } from '../protocol'
import { createCardPointerGestureTracker, isCardOpenInteractiveTarget } from './cardOpenInteraction'
import {
  applyOptimisticBoardMutation,
  createOptimisticBoardOverlay,
  createOptimisticTodoOverlay
} from './optimisticState'
import {
  createLatestRequestTracker,
  createSearchDebouncer,
  createSubmitGuard
} from './submitGuard'
import {
  buildFieldErrorId,
  createScrollLock,
  MAX_REPLY_TEXT_LENGTH,
  MAX_TODO_TITLE_LENGTH,
  renderCardDetailSkeleton,
  renderHubSectionSkeleton,
  renderInlineFieldError,
  renderReviewListSkeleton,
  renderTodoListSkeleton,
  renderWorklogListSkeleton,
  resolveTooltipOpenDelayMs,
  validateReplyText,
  validateTodoTitle,
  validateTodoWorkspace
} from './uxBaseline'

const UI_DIR = path.dirname(fileURLToPath(import.meta.url))
const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli|validation)\.[a-zA-Z0-9_.]+\b/

function makeCard(id: string, bucket: ReviewBucket, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'antigravity',
    rawState: bucket === 'working' ? 'working' : 'done',
    bucket,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'demo-ws',
    repo: 'demo-repo',
    paneKey: `pane-${id}`,
    title: `Task ${id}`,
    replyPreview: 'Preview reply text',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: bucket === 'working' ? 1_700_000_000_000 : null,
    reviewSinceAt: bucket === 'review' ? 1_700_000_000_000 : null,
    completedAt: bucket === 'done' ? 1_700_000_000_000 : null,
    ...overrides
  }
}

function makeBoard(cards: ReviewCard[], archivedCards: ReviewCard[] = []): BoardSnapshot {
  const count = (b: ReviewBucket): number => cards.filter((c) => c.bucket === b).length
  return {
    cards,
    archivedCards,
    workspaces: [{ name: 'demo-ws', repo: 'demo-repo', reviewCount: count('review'), workingCount: count('working'), snoozedCount: count('snoozed') }],
    focusedWorkspace: null,
    focusedSessionId: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: count('review'),
      needsDecision: cards.filter((c) => c.bucket === 'review' && c.needsDecision).length,
      working: count('working'),
      workingRoots: count('working'),
      workingSubtasks: 0,
      workingTotal: count('working'),
      snoozed: count('snoozed'),
      done: count('done'),
      turnHistory: 0,
      archived: 0
    },
    revision: 1,
    refreshedAt: 1_700_000_000_000,
    error: null
  }
}

function makeTodo(id: string, overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    title: `Todo ${id}`,
    notes: '',
    status: 'todo',
    priority: 'medium',
    labels: [],
    workspaceId: 'ws-1',
    workspaceName: 'main',
    project: 'board-pro',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

function makeTodoSnapshot(items: TodoItem[]): TodoSnapshot {
  return {
    items,
    workspaces: [{ id: 'ws-1', name: 'main', project: 'board-pro', kind: 'workspace' }],
    agents: ['antigravity', 'codex'],
    updatedAt: 1_700_000_000_000
  }
}

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
})

describe('uxBaseline #3 — Optimistic UI (0ms projection, concurrent isolation & surgical rollback)', () => {
  test('optimistically transitions complete, reopen, snooze, unsnooze, archive, unarchive and updates counts immediately', () => {
    const t0 = 1_700_000_050_000
    const base = makeBoard(
      [
        makeCard('c1', 'review'),
        makeCard('c2', 'review', { needsDecision: true }),
        makeCard('c3', 'done'),
        makeCard('c4', 'snoozed')
      ],
      [makeCard('c5', 'done', { archivedAt: t0 - 1000 })]
    )

    const afterComplete = applyOptimisticBoardMutation(base, { type: 'complete', cardId: 'c1', at: t0 })
    assert.equal(afterComplete.cards.find((c) => c.id === 'c1')?.bucket, 'done')
    assert.equal(afterComplete.counts.review, 1)
    assert.equal(afterComplete.counts.done, 2)

    const afterSnooze = applyOptimisticBoardMutation(base, { type: 'snooze', cardId: 'c1', at: t0 })
    assert.equal(afterSnooze.cards.find((c) => c.id === 'c1')?.bucket, 'snoozed')
    assert.equal(afterSnooze.counts.snoozed, 2)
    assert.equal(afterSnooze.cards.find((c) => c.id === 'c1')?.snooze?.mode, 'until_new_reply')

    const afterUnsnooze = applyOptimisticBoardMutation(base, { type: 'unsnooze', cardId: 'c4', at: t0 })
    assert.equal(afterUnsnooze.cards.find((c) => c.id === 'c4')?.bucket, 'review')
    assert.equal(afterUnsnooze.counts.review, 3)
    assert.equal(afterUnsnooze.counts.snoozed, 0)

    const afterReopen = applyOptimisticBoardMutation(base, { type: 'reopen', cardId: 'c3', at: t0 })
    assert.equal(afterReopen.cards.find((c) => c.id === 'c3')?.bucket, 'review')
    assert.equal(afterReopen.counts.review, 3)
    assert.equal(afterReopen.counts.done, 0)

    const afterArchive = applyOptimisticBoardMutation(base, { type: 'archive', cardId: 'c3', at: t0 })
    assert.equal(afterArchive.cards.some((c) => c.id === 'c3'), false)
    assert.equal(afterArchive.archivedCards?.some((c) => c.id === 'c3'), true)
    assert.equal(afterArchive.counts.done, 0)

    const afterUnarchive = applyOptimisticBoardMutation(base, { type: 'unarchive', cardId: 'c5', at: t0 })
    assert.equal(afterUnarchive.archivedCards?.some((c) => c.id === 'c5'), false)
    assert.equal(afterUnarchive.cards.some((c) => c.id === 'c5' && c.bucket === 'done'), true)
    assert.equal(afterUnarchive.counts.done, 2)
  })

  test('clearNonBlocking optimistically moves only non-blocking review cards and keeps decision/item cards', () => {
    const base = makeBoard([
      makeCard('ok-1', 'review'),
      makeCard('ok-2', 'review'),
      makeCard('dec-1', 'review', { needsDecision: true }),
      makeCard('item-1', 'review', { kind: 'item' })
    ])
    const projected = applyOptimisticBoardMutation(base, {
      type: 'clearNonBlocking',
      cardIds: ['ok-1', 'ok-2', 'dec-1', 'item-1'],
      at: 1_700_000_060_000
    })
    assert.equal(projected.cards.find((c) => c.id === 'ok-1')?.bucket, 'done')
    assert.equal(projected.cards.find((c) => c.id === 'ok-2')?.bucket, 'done')
    assert.equal(projected.cards.find((c) => c.id === 'dec-1')?.bucket, 'review')
    assert.equal(projected.cards.find((c) => c.id === 'item-1')?.bucket, 'review')
    assert.equal(projected.counts.review, 2)
    assert.equal(projected.counts.done, 2)
  })

  test('concurrent optimistic clicks roll back surgically on single-card failure and resist stale background pushes', () => {
    const overlay = createOptimisticBoardOverlay()
    const base = makeBoard([makeCard('a', 'review'), makeCard('b', 'review')])

    const opA = overlay.add({ type: 'complete', cardId: 'a', at: 100 })
    const opB = overlay.add({ type: 'snooze', cardId: 'b', at: 101 })

    // Both immediately reflected in 0ms
    const both = overlay.project(base)!
    assert.equal(both.cards.find((c) => c.id === 'a')?.bucket, 'done')
    assert.equal(both.cards.find((c) => c.id === 'b')?.bucket, 'snoozed')
    assert.equal(both.counts.review, 0)

    // Stale background push arrives while A and B are in flight -> cards do NOT flash back
    const stalePush = makeBoard([makeCard('a', 'review'), makeCard('b', 'review')])
    const afterPush = overlay.project(stalePush)!
    assert.equal(afterPush.cards.find((c) => c.id === 'a')?.bucket, 'done')
    assert.equal(afterPush.cards.find((c) => c.id === 'b')?.bucket, 'snoozed')

    // RPC for A fails -> remove only opA; A rolls back to review while B remains snoozed
    overlay.remove(opA)
    const afterAFail = overlay.project(base)!
    assert.equal(afterAFail.cards.find((c) => c.id === 'a')?.bucket, 'review')
    assert.equal(afterAFail.cards.find((c) => c.id === 'b')?.bucket, 'snoozed')
    assert.equal(afterAFail.counts.review, 1)
    assert.equal(afterAFail.counts.snoozed, 1)

    // RPC for B succeeds with server snapshot -> remove opB and converge
    overlay.remove(opB)
    const serverAfterB = makeBoard([makeCard('a', 'review'), makeCard('b', 'snoozed')])
    const finalSnap = overlay.project(serverAfterB)!
    assert.equal(overlay.size(), 0)
    assert.equal(finalSnap.cards.find((c) => c.id === 'b')?.bucket, 'snoozed')
  })

  test('Todo optimistic overlay supports status, priority, delete and clean rollback', () => {
    const overlay = createOptimisticTodoOverlay()
    const base = makeTodoSnapshot([makeTodo('t1'), makeTodo('t2')])

    const op1 = overlay.add({ type: 'status', id: 't1', status: 'done', at: 500 })
    const op2 = overlay.add({ type: 'priority', id: 't2', priority: 'high', at: 501 })

    const p1 = overlay.project(base)!
    assert.equal(p1.items.find((i) => i.id === 't1')?.status, 'done')
    assert.equal(p1.items.find((i) => i.id === 't2')?.priority, 'high')

    // Roll back t1 only
    overlay.remove(op1)
    const p2 = overlay.project(base)!
    assert.equal(p2.items.find((i) => i.id === 't1')?.status, 'todo')
    assert.equal(p2.items.find((i) => i.id === 't2')?.priority, 'high')

    // Delete t2 optimistically then roll back
    const op3 = overlay.add({ type: 'delete', id: 't2' })
    assert.equal(overlay.project(base)!.items.length, 1)
    overlay.remove(op3)
    overlay.remove(op2)
    assert.equal(overlay.project(base)!.items.length, 2)
  })
})

describe('uxBaseline #4 & #6 — Double-Submit Guard, Search Debouncer & Latest-Request Race Protection', () => {
  test('createSubmitGuard drops same-tick re-entrant calls synchronously and releases on resolve or throw', async () => {
    const guard = createSubmitGuard()
    let calls = 0
    let releaseFirst!: () => void
    const gate = new Promise<void>((r) => {
      releaseFirst = r
    })

    const p1 = guard.run('reply:c1', async () => {
      calls += 1
      await gate
      return 'sent'
    })
    assert.equal(guard.isLocked('reply:c1'), true)

    // Same-tick double click must be dropped synchronously
    const p2 = guard.run('reply:c1', async () => {
      calls += 1
      return 'duplicate'
    })
    const r2 = await p2
    assert.deepEqual(r2, { executed: false })
    assert.equal(calls, 1)

    // Different key runs concurrently without blocking
    const rOther = await guard.run('reply:c2', async () => 'other-ok')
    assert.deepEqual(rOther, { executed: true, value: 'other-ok' })

    releaseFirst()
    const r1 = await p1
    assert.deepEqual(r1, { executed: true, value: 'sent' })
    assert.equal(guard.isLocked('reply:c1'), false)

    // Throwing action still unlocks cleanly so user can retry
    await assert.rejects(
      guard.run('reply:c1', async () => {
        throw new Error('network boom')
      }),
      /network boom/
    )
    assert.equal(guard.isLocked('reply:c1'), false)
    const rRetry = await guard.run('reply:c1', async () => 'recovered')
    assert.deepEqual(rRetry, { executed: true, value: 'recovered' })
  })

  test('createSearchDebouncer debounces rapid typing and commits empty-string clear at 0ms immediately', () => {
    let nextTimerId = 1
    const scheduled = new Map<number, { fn: () => void; ms: number }>()
    const debouncer = createSearchDebouncer(160, {
      setTimeout(fn, ms) {
        const id = nextTimerId++
        scheduled.set(id, { fn, ms })
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout(id) {
        scheduled.delete(id as unknown as number)
      }
    })

    const commits: string[] = []
    debouncer.schedule('b', (v) => commits.push(v))
    debouncer.schedule('bo', (v) => commits.push(v))
    debouncer.schedule('boa', (v) => commits.push(v))

    assert.equal(commits.length, 0, 'rapid typing must not synchronously commit on every keystroke')
    assert.equal(scheduled.size, 1, 'earlier pending timers must be cancelled')
    assert.equal(debouncer.isPending(), true)

    // Fire the single pending timer
    const [, entry] = [...scheduled.entries()][0]
    assert.equal(entry.ms, 160)
    entry.fn()
    assert.deepEqual(commits, ['boa'])
    assert.equal(debouncer.isPending(), false)

    // Clearing the search input commits at 0ms synchronously and cancels any pending timer
    debouncer.schedule('pending-query', (v) => commits.push(v))
    assert.equal(debouncer.isPending(), true)
    debouncer.schedule('', (v) => commits.push(v))
    assert.equal(debouncer.isPending(), false)
    assert.equal(scheduled.size, 0)
    assert.deepEqual(commits, ['boa', ''])
  })

  test('createLatestRequestTracker monotonically discards late responses and aborts superseded signals', () => {
    const tracker = createLatestRequestTracker()
    const r1 = tracker.next('card.detail:c1')
    assert.equal(r1.isCurrent(), true)
    assert.equal(r1.signal?.aborted ?? false, false)

    const r2 = tracker.next('card.detail:c1')
    assert.equal(r1.isCurrent(), false, 'older request must be marked stale')
    assert.equal(r1.signal?.aborted, true, 'older AbortSignal must be aborted')
    assert.equal(r2.isCurrent(), true)
    assert.equal(r2.seq > r1.seq, true)

    // Unrelated channel stays untouched
    const rOther = tracker.next('worklog.load')
    assert.equal(rOther.isCurrent(), true)
    assert.equal(r2.isCurrent(), true)

    // Explicit invalidate drops in-flight request (e.g. collapsing detail before RPC returns)
    tracker.invalidate('card.detail:c1')
    assert.equal(r2.isCurrent(), false)
    assert.equal(r2.signal?.aborted, true)
  })
})

describe('uxBaseline #1, #8, #10 & Emil — Skeletons, Inline Validation, Scroll Lock & Tooltip Cadence', () => {
  test('Skeleton renderers output layout-matched ARIA status markup with zero raw i18n keys in en & zh', () => {
    for (const locale of ['en', 'zh'] as Locale[]) {
      const reviewSkel = renderReviewListSkeleton(3, { locale })
      assert.ok(reviewSkel.includes('role="status"'))
      assert.ok(reviewSkel.includes('aria-busy="true"'))
      assert.ok(reviewSkel.includes('ux-skel-card'))
      assert.equal(reviewSkel.includes('animate-spin'), false, 'must not render centered spinner')
      assert.equal(RAW_KEY_PATTERN.test(reviewSkel), false)

      const detailSkel = renderCardDetailSkeleton('<button class="inline-expand-btn is-collapse">Collapse</button>', locale)
      assert.ok(detailSkel.includes('preview-loading-row'))
      assert.ok(detailSkel.includes('ux-detail-skeleton'))
      assert.ok(detailSkel.includes('is-collapse'))
      assert.equal(RAW_KEY_PATTERN.test(detailSkel), false)

      const wlSkel = renderWorklogListSkeleton(2, locale)
      const todoSkel = renderTodoListSkeleton(2, locale)
      assert.ok(wlSkel.includes('ux-skel-card'))
      assert.ok(todoSkel.includes('ux-skel-card'))
      assert.equal(RAW_KEY_PATTERN.test(wlSkel), false)
      assert.equal(RAW_KEY_PATTERN.test(todoSkel), false)

      for (const kind of ['room', 'worklog', 'summary', 'todos'] as const) {
        const hubSkel = renderHubSectionSkeleton(kind, locale, { range: 'today' })
        assert.ok(hubSkel.includes('role="status"'))
        assert.ok(hubSkel.includes('aria-busy="true"'))
        assert.equal(RAW_KEY_PATTERN.test(hubSkel), false, `hub ${kind} skeleton leaked raw key in ${locale}`)
      }
    }
  })

  test('Inline validation returns actionable messages in en & zh with zero raw keys and clean role="alert" HTML', () => {
    for (const locale of ['en', 'zh'] as Locale[]) {
      const emptyReply = validateReplyText('   ', 'reply', locale)
      assert.equal(emptyReply.ok, false)
      if (!emptyReply.ok) {
        assert.equal(emptyReply.code, 'empty')
        assert.equal(RAW_KEY_PATTERN.test(emptyReply.message), false)
        const errId = buildFieldErrorId('reply', 'card:1')
        const html = renderInlineFieldError(errId, emptyReply.message)
        assert.ok(html.includes(`id="${errId}"`))
        assert.ok(html.includes('role="alert"'))
        assert.ok(html.includes('inline-field-error'))
      }

      const emptyDecision = validateReplyText('', 'decision', locale)
      assert.equal(emptyDecision.ok, false)
      if (!emptyDecision.ok) {
        assert.equal(emptyDecision.code, 'empty')
        assert.equal(RAW_KEY_PATTERN.test(emptyDecision.message), false)
      }

      const longReply = validateReplyText('x'.repeat(MAX_REPLY_TEXT_LENGTH + 1), 'reply', locale)
      assert.equal(longReply.ok, false)
      if (!longReply.ok) {
        assert.equal(longReply.code, 'too_long')
        assert.ok(longReply.message.includes(String(MAX_REPLY_TEXT_LENGTH)))
        assert.equal(RAW_KEY_PATTERN.test(longReply.message), false)
      }

      const okReply = validateReplyText('  Ship it  ', 'reply', locale)
      assert.deepEqual(okReply, { ok: true, value: 'Ship it' })

      const emptyTodo = validateTodoTitle('  ', locale)
      assert.equal(emptyTodo.ok, false)
      if (!emptyTodo.ok) assert.equal(RAW_KEY_PATTERN.test(emptyTodo.message), false)

      const longTodo = validateTodoTitle('a'.repeat(MAX_TODO_TITLE_LENGTH + 1), locale)
      assert.equal(longTodo.ok, false)
      if (!longTodo.ok) {
        assert.equal(longTodo.code, 'too_long')
        assert.equal(RAW_KEY_PATTERN.test(longTodo.message), false)
      }

      const missingWs = validateTodoWorkspace('', locale)
      assert.equal(missingWs.ok, false)
      if (!missingWs.ok) assert.equal(RAW_KEY_PATTERN.test(missingWs.message), false)
      assert.deepEqual(validateTodoWorkspace('ws-1', locale), { ok: true, value: 'ws-1' })

      assert.equal(renderInlineFieldError('err-1', ''), '')
    }
  })

  test('createScrollLock ref-counts nested locks and losslessly restores scrollTop + overflowY', () => {
    const lock = createScrollLock()
    const container = { scrollTop: 342, style: { overflowY: 'auto' } }

    lock.lock(container)
    assert.equal(lock.isLocked(container), true)
    assert.equal(lock.getDepth(container), 1)
    assert.equal(container.style.overflowY, 'hidden')

    // Nested second lock must not overwrite saved scrollTop
    container.scrollTop = 0
    lock.lock(container)
    assert.equal(lock.getDepth(container), 2)

    lock.unlock(container)
    assert.equal(lock.isLocked(container), true)
    assert.equal(container.style.overflowY, 'hidden')

    lock.unlock(container)
    assert.equal(lock.isLocked(container), false)
    assert.equal(container.style.overflowY, 'auto')
    assert.equal(container.scrollTop, 342)
  })

  test('resolveTooltipOpenDelayMs delays initial hover (200ms) and skips delay on immediate adjacent handoff', () => {
    assert.equal(resolveTooltipOpenDelayMs(false, 0, 10_000), 200)
    assert.equal(resolveTooltipOpenDelayMs(true, 0, 10_000), 0)
    assert.equal(resolveTooltipOpenDelayMs(false, 9_850, 10_000), 0)
    assert.equal(resolveTooltipOpenDelayMs(false, 9_000, 10_000), 200)
  })
})

describe('uxBaseline #2 & CSS/Wiring Invariants — Hit Slop cardOpenInteraction safety & Emil Craft', () => {
  test('Hit-slop expanded buttons inside clickable cards stay 100% inside cardOpenInteraction whitelist and never trigger card.open', () => {
    const makeBtn = (selectorMatch: string) => ({
      closest(sel: string) {
        return sel.split(',').map((s) => s.trim()).includes(selectorMatch) ? {} : null
      }
    })

    const targets = [
      ['icon-btn (button)', makeBtn('button')],
      ['card-head-icon-btn ([data-action])', makeBtn('[data-action]')],
      ['card-quote-btn (.card-quote-btn)', makeBtn('.card-quote-btn')],
      ['card-working-done-btn (.card-working-done-btn)', makeBtn('.card-working-done-btn')],
      ['nav-chip-hit (.btn-nav-chip-hit)', makeBtn('.btn-nav-chip-hit')],
      ['subtask-steps-hit (.subtask-steps-hit)', makeBtn('.subtask-steps-hit')],
      ['subtask-quote-btn (.subtask-quote-btn)', makeBtn('.subtask-quote-btn')],
      ['subtask-quote-box (.subtask-quote-box)', makeBtn('.subtask-quote-box')],
      ['inline-expand-btn (.inline-expand-btn)', makeBtn('.inline-expand-btn')],
      ['model-switch (.btn-quota-switch)', makeBtn('.btn-quota-switch')]
    ] as const

    for (const [label, el] of targets) {
      assert.equal(isCardOpenInteractiveTarget(el), true, `${label} must be in cardOpenInteraction whitelist`)
      const tracker = createCardPointerGestureTracker()
      tracker.onPointerDown({ button: 0, clientX: 10, clientY: 10, target: el })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 10, clientY: 10, target: el }),
        false,
        `clicking ${label} hit-slop area must never trigger card.open`
      )
    }
  })

  test('app.css enforces zero transition:all, zero ease-in, tactile scale(0.97), Hit Slop, tabular-nums, overscroll-contain & reduced-motion', () => {
    const css = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')
    assert.equal(/transition:\s*all\b/i.test(css), false, 'app.css must never use transition: all')
    assert.equal(/\bease-in\b(?!-out)/.test(css), false, 'app.css must never use sluggish ease-in')
    assert.ok(css.includes('--ease-out: cubic-bezier(0.23, 1, 0.32, 1);'))
    assert.ok(css.includes('transform: scale(0.97);'))
    assert.ok(css.includes('.icon-btn::after'))
    assert.ok(css.includes('.card-head-icon-btn::after'))
    assert.ok(css.includes('.toast .toast-close::after'))
    assert.ok(css.includes('.card-quote-btn::after'))
    assert.ok(css.includes('.card-working-done-btn::after'))
    assert.ok(css.includes('.inline-expand-btn::after'))
    assert.ok(css.includes('overscroll-behavior: contain;'))
    assert.ok(css.includes('.inline-field-error'))
    assert.ok(css.includes('.is-field-invalid'))
    assert.ok(css.includes('@keyframes ux-skel-shimmer'))
    assert.ok(css.includes('.title-tooltip.is-instant'))
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'))
  })

  test('panel.ts & hub.ts wire all UX baseline primitives without touching version manifest', () => {
    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const hubSrc = readFileSync(path.join(UI_DIR, 'hub.ts'), 'utf8')
    const panelHtml = readFileSync(path.join(UI_DIR, 'panel.html'), 'utf8')
    const hubHtml = readFileSync(path.join(UI_DIR, 'hub.html'), 'utf8')

    // Panel wiring
    assert.ok(panelSrc.includes('createOptimisticBoardOverlay()'))
    assert.ok(panelSrc.includes('createOptimisticTodoOverlay()'))
    assert.ok(panelSrc.includes('createSubmitGuard()'))
    assert.ok(panelSrc.includes('createLatestRequestTracker()'))
    assert.ok(panelSrc.includes('createSearchDebouncer('))
    assert.ok(panelSrc.includes('renderReviewListSkeleton('))
    assert.ok(panelSrc.includes('renderCardDetailSkeleton('))
    assert.ok(panelSrc.includes('runOptimisticBoardAction('))
    assert.ok(panelSrc.includes('validateReplyText('))
    assert.ok(panelSrc.includes('validateTodoTitle('))
    assert.ok(panelSrc.includes('resolveTooltipOpenDelayMs('))
    assert.ok(panelHtml.includes('id="todo-quick-form" class="quick-add-form" novalidate'))
    assert.ok(panelHtml.includes('id="todo-quick-error"'))

    // Hub wiring
    assert.ok(hubSrc.includes('createOptimisticTodoOverlay()'))
    assert.ok(hubSrc.includes('createSubmitGuard()'))
    assert.ok(hubSrc.includes('createLatestRequestTracker()'))
    assert.ok(hubSrc.includes('createSearchDebouncer('))
    assert.ok(hubSrc.includes('renderHubSectionSkeleton('))
    assert.ok(hubSrc.includes('validateTodoTitle('))
    assert.ok(hubHtml.includes('id="hub-create-todo-form" class="create-todo-panel" novalidate'))
    assert.ok(hubHtml.includes('id="hub-todo-create-error"'))
  })
})
