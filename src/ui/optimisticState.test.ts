import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ReviewCard } from '../protocol'
import { applyOptimisticBoardMutation } from './optimisticState'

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
})
