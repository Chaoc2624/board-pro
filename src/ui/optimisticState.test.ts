import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ReviewCard } from '../protocol'
import { applyOptimisticBoardMutation, createOptimisticBoardOverlay } from './optimisticState'

function makeCard(overrides: Partial<ReviewCard> & { id: string; bucket: ReviewCard['bucket'] }): ReviewCard {
  return {
    cardType: 'session',
    kind: 'chat',
    agent: 'antigravity',
    rawState: overrides.bucket === 'working' ? 'working' : 'done',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-demo',
    workspace: 'demo',
    repo: 'demo',
    paneKey: 'pane:demo',
    title: `Card ${overrides.id}`,
    replyPreview: 'reply',
    updatedAt: 1_000,
    reviewSinceAt: overrides.bucket === 'review' ? 1_000 : null,
    completedAt: overrides.bucket === 'done' ? 1_000 : null,
    ...overrides
  }
}

function makeSnapshot(cards: ReviewCard[], workingRoots: number, workingSubtasks: number): BoardSnapshot {
  const workingTotal = workingRoots + workingSubtasks
  return {
    cards,
    archivedCards: [],
    turnHistoryCards: [],
    workspaces: [{ name: 'demo', repo: 'demo', reviewCount: 1, workingCount: workingRoots, snoozedCount: 0 }],
    focusedWorkspace: null,
    focusedWorkspaceId: null,
    focusedSessionId: null,
    settings: {
      language: 'zh',
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: cards.filter((c) => c.bucket === 'review').length,
      needsDecision: cards.filter((c) => c.bucket === 'review' && c.needsDecision).length,
      working: workingRoots,
      workingRoots,
      workingSubtasks,
      workingTotal,
      snoozed: cards.filter((c) => c.bucket === 'snoozed').length,
      done: cards.filter((c) => c.bucket === 'done').length,
      turnHistory: 0,
      archived: 0
    },
    revision: 1,
    refreshedAt: 1_000,
    error: null
  }
}

describe('ui/optimisticState — live working session guards', () => {
  test('complete removes only the review twin when the same session is still running in working', () => {
    const snap = makeSnapshot(
      [
        makeCard({
          id: 'sess-dual',
          bucket: 'review',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 1,
          interruption: { kind: 'quota', label: 'Quota limit' }
        }),
        makeCard({
          id: 'sess-dual',
          bucket: 'working',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 1
        }),
        makeCard({
          id: 'sess-child',
          bucket: 'working',
          liveness: 'running_self',
          parentSessionId: 'sess-dual'
        })
      ],
      1,
      1
    )

    const next = applyOptimisticBoardMutation(snap, { type: 'complete', cardId: 'sess-dual', at: 2_000 })

    assert.equal(next.counts.review, 0)
    assert.equal(next.counts.working, 1, 'working root must stay intact')
    assert.equal(next.counts.workingRoots, 1)
    assert.equal(next.counts.workingSubtasks, 1)
    assert.equal(next.counts.workingTotal, 2)
    assert.equal(next.cards.filter((c) => c.bucket === 'working').length, 2)
    assert.equal(next.cards.some((c) => c.id === 'sess-dual' && c.bucket === 'done'), false)
  })

  test('complete keeps a single running-like review card in working instead of turning it into done', () => {
    const snap = makeSnapshot(
      [
        makeCard({
          id: 'sess-live-only',
          bucket: 'review',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 2,
          interruption: { kind: 'failed', label: 'Failed' }
        })
      ],
      0,
      0
    )

    const next = applyOptimisticBoardMutation(snap, { type: 'complete', cardId: 'sess-live-only', at: 2_000 })

    assert.equal(next.counts.review, 0)
    assert.equal(next.counts.working, 1)
    assert.equal(next.counts.done, 0)
    assert.equal(next.cards.find((c) => c.id === 'sess-live-only')?.bucket, 'working')
  })

  test('clearNonBlocking drops only the review twin and never clobbers live working sessions', () => {
    const snap = makeSnapshot(
      [
        makeCard({ id: 'sess-idle', bucket: 'review', liveness: 'idle' }),
        makeCard({
          id: 'sess-dual',
          bucket: 'review',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 1
        }),
        makeCard({
          id: 'sess-dual',
          bucket: 'working',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 1
        })
      ],
      1,
      0
    )

    const next = applyOptimisticBoardMutation(snap, {
      type: 'clearNonBlocking',
      cardIds: ['sess-idle', 'sess-dual'],
      at: 3_000
    })

    assert.equal(next.counts.review, 0)
    assert.equal(next.counts.working, 1)
    assert.equal(next.counts.done, 1)
    assert.equal(next.cards.some((c) => c.id === 'sess-dual' && c.bucket === 'working'), true)
    assert.equal(next.cards.some((c) => c.id === 'sess-dual' && c.bucket === 'done'), false)
  })

  test('archive and snooze never remove or overwrite a parallel working twin', () => {
    const snap = makeSnapshot(
      [
        makeCard({ id: 'sess-dual', bucket: 'review', liveness: 'running_bg_tasks' }),
        makeCard({ id: 'sess-dual', bucket: 'working', liveness: 'running_bg_tasks' })
      ],
      1,
      0
    )

    const snoozed = applyOptimisticBoardMutation(snap, { type: 'snooze', cardId: 'sess-dual', at: 4_000 })
    assert.equal(snoozed.counts.review, 0)
    assert.equal(snoozed.counts.working, 1)
    assert.equal(snoozed.cards.some((c) => c.id === 'sess-dual' && c.bucket === 'working'), true)

    const archived = applyOptimisticBoardMutation(snap, { type: 'archive', cardId: 'sess-dual', at: 4_000 })
    assert.equal(archived.counts.working, 1)
    assert.equal(archived.cards.some((c) => c.id === 'sess-dual' && c.bucket === 'working'), true)
  })

  test('Item #397 + #398 + v0.10.1 optimistic mutations: mark_read/mark_unread/mark_all_read keep exact review card order (0-jump) and Pending total intact, and activeBgTaskCount>0 never projects into Done', () => {
    const snap = makeSnapshot(
      [
        makeCard({ id: 'item:1', cardType: 'decision', kind: 'item', bucket: 'review', needsDecision: true, attention: 'unread', reviewReadState: 'unread', updatedAt: 4_000, reviewSinceAt: 4_000 }),
        makeCard({ id: 'sess-u1', bucket: 'review', attention: 'unread', reviewReadState: 'unread', updatedAt: 3_000, reviewSinceAt: 3_000 }),
        makeCard({ id: 'sess-u2', bucket: 'review', attention: 'unread', reviewReadState: 'unread', updatedAt: 2_000, reviewSinceAt: 2_000 }),
        makeCard({ id: 'sess-bg', bucket: 'review', activeBgTaskCount: 1, liveness: 'idle', attention: 'unread', reviewReadState: 'unread', updatedAt: 1_000, reviewSinceAt: 1_000 })
      ],
      0,
      0
    )
    const initialReviewOrder = ['item:1', 'sess-u1', 'sess-u2', 'sess-bg']

    // 1. mark_read marks sess-u1 read IN PLACE (exact same order index, reviewRead + 1, reviewUnread - 1, review total unchanged, done === 0)
    const afterRead = applyOptimisticBoardMutation(snap, { type: 'mark_read', cardId: 'sess-u1', at: 5_000 })
    assert.equal(afterRead.counts.review, 4)
    assert.equal(afterRead.counts.reviewUnread, 3)
    assert.equal(afterRead.counts.reviewRead, 1)
    assert.equal(afterRead.counts.done, 0)
    assert.equal(afterRead.cards.find((c) => c.id === 'sess-u1')?.reviewReadState, 'read')
    assert.deepEqual(
      afterRead.cards.filter((c) => c.bucket === 'review').map((c) => c.id),
      initialReviewOrder,
      'mark_read MUST NOT shift card order in optimistic snapshot'
    )

    // 2. mark_read on Needs you decision is ignored (stays unread)
    const afterDecisionRead = applyOptimisticBoardMutation(afterRead, { type: 'mark_read', cardId: 'item:1', at: 5_100 })
    assert.equal(afterDecisionRead.counts.reviewUnread, 3)
    assert.equal(afterDecisionRead.cards.find((c) => c.id === 'item:1')?.reviewReadState, 'unread')

    // 3. mark_all_read skips decision & bg-running card, marks sess-u2 read in place
    const afterAllRead = applyOptimisticBoardMutation(afterRead, {
      type: 'mark_all_read',
      cardIds: ['sess-u1', 'sess-u2', 'item:1', 'sess-bg'],
      at: 5_200
    })
    assert.equal(afterAllRead.counts.reviewUnread, 2)
    assert.equal(afterAllRead.counts.reviewRead, 2)
    assert.deepEqual(
      afterAllRead.cards.filter((c) => c.bucket === 'review').map((c) => c.id),
      initialReviewOrder
    )

    // 4. mark_unread toggles sess-u2 back to unread IN PLACE (does NOT jump above newer sess-u1!)
    const afterUnread = applyOptimisticBoardMutation(afterAllRead, { type: 'mark_unread', cardId: 'sess-u2', at: 5_300 })
    assert.equal(afterUnread.counts.reviewUnread, 3)
    assert.equal(afterUnread.counts.reviewRead, 1)
    assert.equal(afterUnread.cards.find((c) => c.id === 'sess-u2')?.reviewReadState, 'unread')
    assert.deepEqual(
      afterUnread.cards.filter((c) => c.bucket === 'review').map((c) => c.id),
      initialReviewOrder,
      'mark_unread on a card already in review MUST preserve exact order'
    )

    // 5. Item #398: completing a card with `activeBgTaskCount > 0` MUST keep it in `working`, NEVER `done`!
    const afterCompleteBg = applyOptimisticBoardMutation(afterUnread, { type: 'complete', cardId: 'sess-bg', at: 5_400 })
    assert.equal(afterCompleteBg.counts.working, 1)
    assert.equal(afterCompleteBg.counts.done, 0)
    assert.equal(afterCompleteBg.cards.find((c) => c.id === 'sess-bg')?.bucket, 'working')
  })

  test('Item #405: optimistic complete & mark_read NEVER flash a parent card with a running child card into Done', () => {
    const base = makeSnapshot(
      [
        makeCard({
          id: 'parent-handoff',
          bucket: 'review',
          liveness: 'idle',
          attention: 'unread',
          reviewReadState: 'unread',
          activeChildCount: 0,
          childSessionIds: ['child-bot'],
          updatedAt: 3_000,
          reviewSinceAt: 3_000
        }),
        makeCard({
          id: 'child-bot',
          bucket: 'working',
          liveness: 'running_bg_tasks',
          parentSessionId: 'parent-handoff',
          activeChildCount: 1,
          waitingForChildren: true,
          updatedAt: 3_100
        })
      ],
      1,
      0
    )

    const afterComplete = applyOptimisticBoardMutation(base, {
      type: 'complete',
      cardId: 'parent-handoff',
      at: 4_000
    })
    assert.equal(
      afterComplete.cards.find((c) => c.id === 'parent-handoff')?.bucket,
      'working',
      'parent with running child in snapshot must project to working, never done'
    )
    assert.equal(afterComplete.counts.done, 0)

    const afterMarkRead = applyOptimisticBoardMutation(base, {
      type: 'mark_read',
      cardId: 'parent-handoff',
      at: 4_100
    })
    assert.equal(
      afterMarkRead.cards.find((c) => c.id === 'parent-handoff')?.attention,
      'unread',
      'mark_read must skip parent whose child subtree is running'
    )
  })

  test('complete_working optimistically moves working card (+ deduped review twin) to done without loosening regular complete guard', () => {
    const base = makeSnapshot(
      [
        makeCard({
          id: 'sess-stuck',
          bucket: 'working',
          liveness: 'waiting_external',
          workingPhase: 'waiting_children',
          waitingForChildren: true,
          waitingForExternal: true,
          workingSinceAt: 1_000,
          updatedAt: 1_000
        }),
        makeCard({
          id: 'sess-stuck',
          bucket: 'review',
          liveness: 'waiting_external',
          attention: 'unread',
          updatedAt: 1_000
        }),
        makeCard({
          id: 'sess-other-run',
          bucket: 'working',
          liveness: 'running_self',
          workingSinceAt: 2_000,
          updatedAt: 2_000
        })
      ],
      1,
      2
    )

    // Regular `complete` keeps working card untouched.
    const regular = applyOptimisticBoardMutation(base, { type: 'complete', cardId: 'sess-other-run', at: 5_000 })
    assert.equal(regular.cards.find((c) => c.id === 'sess-other-run')?.bucket, 'working')

    // Explicit `complete_working` immediately transitions the card to Done and deduplicates any review twin.
    const forced = applyOptimisticBoardMutation(base, { type: 'complete_working', cardId: 'sess-stuck', at: 5_100 })
    const matches = forced.cards.filter((c) => c.id === 'sess-stuck')
    assert.equal(matches.length, 1)
    assert.equal(matches[0].bucket, 'done')
    assert.equal(matches[0].liveness, 'idle')
    assert.equal(matches[0].attention, 'acked')
    assert.equal(matches[0].workingSinceAt, null)
    assert.equal(matches[0].waitingForExternal, false)
    assert.equal(matches[0].completedAt, 5_100)
    assert.equal(forced.counts.working, 1)
    assert.equal(forced.counts.done, 1)
  })

  test('optimistic resume & relay immediately transition pending and self-interrupted working cards with surgical rollback', () => {
    const base = makeSnapshot(
      [
        makeCard({
          id: 'pending-quota',
          bucket: 'review',
          liveness: 'idle',
          attention: 'unread',
          reviewReadState: 'unread',
          interruption: { kind: 'quota', label: '配额不足', detail: 'limit' },
          health: { kind: 'quota', hard: true, label: '配额不足', detail: 'limit', sig: 'q1' },
          updatedAt: 1_000,
          reviewSinceAt: 1_000
        }),
        makeCard({
          id: 'working-parent-quota',
          bucket: 'working',
          rawState: 'done',
          liveness: 'running_bg_tasks',
          waitingForChildren: true,
          activeChildCount: 3,
          interruption: { kind: 'quota', label: '配额不足', detail: 'limit' },
          health: { kind: 'quota', hard: true, label: '配额不足', detail: 'limit', sig: 'q2' },
          updatedAt: 1_200,
          workingSinceAt: 900
        })
      ],
      1,
      0
    )

    const overlay = createOptimisticBoardOverlay()
    const opResume = overlay.add({ type: 'resume', cardId: 'pending-quota', at: 2_000 } as any)
    const afterResume = overlay.project(base)!
    const resumedCard = afterResume.cards.find((c) => c.id === 'pending-quota')!
    assert.equal(resumedCard.bucket, 'working', 'pending card immediately leaves review into working on resume click')
    assert.equal(resumedCard.interruption, undefined)
    assert.equal(afterResume.counts.review, 0)
    assert.equal(afterResume.counts.working, 2)

    const opRelay = overlay.add({
      type: 'relay',
      cardId: 'working-parent-quota',
      summary: 'Antigravity · Gemini Neon',
      at: 2_100
    } as any)
    const afterRelay = overlay.project(base)!
    const relayedWorking = afterRelay.cards.find((c) => c.id === 'working-parent-quota')!
    assert.equal(relayedWorking.bucket, 'working')
    assert.equal(relayedWorking.interruption, undefined, 'self-interrupted working parent clears red banner immediately on relay click')
    assert.equal(relayedWorking.health?.kind, 'ok')
    assert.ok(relayedWorking.handoff, 'optimistic handoff marker locks out duplicate clicks')

    // Surgical rollback on failure restores exact base state.
    overlay.remove(opRelay)
    overlay.remove(opResume)
    const rolledBack = overlay.project(base)!
    assert.equal(rolledBack.cards.find((c) => c.id === 'pending-quota')?.bucket, 'review')
    assert.equal(rolledBack.cards.find((c) => c.id === 'working-parent-quota')?.interruption?.kind, 'quota')
  })
})
