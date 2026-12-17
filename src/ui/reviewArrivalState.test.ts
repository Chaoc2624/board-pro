import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { BoardSnapshot, ReviewBucket, ReviewCard } from '../protocol'
import {
  bindWindowActivityClass,
  createReviewArrivalTracker,
  isWindowActivityPaused,
  renderCardDrawSheenLayer,
  renderNewReviewBadge3d,
  WINDOW_INACTIVE_CLASS
} from './reviewArrivalState'

function makeCard(id: string, bucket: ReviewBucket, reviewSinceAt = 1000): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'demo',
    repo: 'repo',
    paneKey: `pane-${id}`,
    title: `Card ${id}`,
    replyPreview: 'Done.',
    updatedAt: reviewSinceAt,
    reviewSinceAt: bucket === 'review' ? reviewSinceAt : null,
    completedAt: bucket === 'done' ? reviewSinceAt : null
  }
}

function makeBoard(cards: ReviewCard[], recentArrivals: BoardSnapshot['recentArrivals'] = null): BoardSnapshot {
  return {
    cards,
    workspaces: [],
    focusedWorkspace: null,
    focusedSessionId: null,
    recentArrivals,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: cards.filter((c) => c.bucket === 'review').length,
      needsDecision: 0,
      working: cards.filter((c) => c.bucket === 'working').length,
      workingRoots: cards.filter((c) => c.bucket === 'working').length,
      workingSubtasks: 0,
      workingTotal: cards.filter((c) => c.bucket === 'working').length,
      snoozed: cards.filter((c) => c.bucket === 'snoozed').length,
      done: cards.filter((c) => c.bucket === 'done').length,
      turnHistory: 0,
      archived: 0
    },
    revision: 1,
    refreshedAt: 1000,
    error: null
  }
}

describe('reviewArrivalState persistent NEW badge & one-shot 3D draw animation tracker', () => {
  test('does not mark pre-existing cold-boot review cards as NEW, but marks fresh arrivals persistently until interacted', () => {
    const tracker = createReviewArrivalTracker()
    const oldCard = makeCard('c-old', 'review', 1000)

    tracker.syncBoard(makeBoard([oldCard]), 2000)
    assert.equal(tracker.isNewReview('c-old'), false)
    assert.equal(tracker.consumeDrawAnimation('c-old'), false)

    const freshCard = makeCard('c-fresh', 'review', 5000)
    tracker.syncBoard(
      makeBoard([freshCard, oldCard], {
        reviewIds: ['c-fresh'],
        reviewArrivedAt: { 'c-fresh': 5000 },
        workingIds: [],
        reviewDelta: 1,
        workingDelta: 0,
        expiresAt: 6000
      }),
      5000
    )

    assert.equal(tracker.isNewReview('c-fresh'), true)
    assert.equal(tracker.getArrivalKey('c-fresh'), 'c-fresh:5000')
    assert.equal(tracker.consumeDrawAnimation('c-fresh'), true)
    assert.equal(tracker.consumeDrawAnimation('c-fresh'), false)

    tracker.syncBoard(
      makeBoard([freshCard, oldCard], {
        reviewIds: ['c-fresh'],
        reviewArrivedAt: { 'c-fresh': 5000 },
        workingIds: [],
        reviewDelta: 1,
        workingDelta: 0,
        expiresAt: 6000
      }),
      900_000
    )
    assert.equal(tracker.isNewReview('c-fresh'), true)
    assert.equal(tracker.consumeDrawAnimation('c-fresh'), false)

    assert.equal(tracker.markInteracted('c-fresh'), true)
    assert.equal(tracker.isNewReview('c-fresh'), false)

    tracker.syncBoard(
      makeBoard([freshCard, oldCard], {
        reviewIds: ['c-fresh'],
        reviewArrivedAt: { 'c-fresh': 5000 },
        workingIds: [],
        reviewDelta: 1,
        workingDelta: 0,
        expiresAt: 6000
      }),
      905_000
    )
    assert.equal(tracker.isNewReview('c-fresh'), false)

    tracker.syncBoard(
      makeBoard([makeCard('c-fresh', 'review', 990_000), oldCard], {
        reviewIds: ['c-fresh'],
        reviewArrivedAt: { 'c-fresh': 990_000 },
        workingIds: [],
        reviewDelta: 1,
        workingDelta: 0,
        expiresAt: 995_000
      }),
      990_000
    )
    assert.equal(tracker.isNewReview('c-fresh'), true)
    assert.equal(tracker.consumeDrawAnimation('c-fresh'), true)
  })

  test('renders non-interactive 3D NEW badge and clipped sheen layer markup', () => {
    const badge = renderNewReviewBadge3d()
    const sheen = renderCardDrawSheenLayer()
    assert.ok(badge.includes('card-new-badge-3d'))
    assert.ok(badge.includes('data-new-badge="1"'))
    assert.ok(badge.includes('>NEW<'))
    assert.ok(sheen.includes('card-draw-sheen'))
  })

  test('toggles is-window-inactive on visibilitychange, blur, and focus and pauses 3D NEW badge animations in CSS', () => {
    const classes = new Set<string>()
    const docListeners = new Map<string, Set<() => void>>()
    const winListeners = new Map<string, Set<() => void>>()
    const addTo = (map: Map<string, Set<() => void>>, type: string, fn: () => void): void => {
      const set = map.get(type) ?? new Set()
      set.add(fn)
      map.set(type, set)
    }
    const removeFrom = (map: Map<string, Set<() => void>>, type: string, fn: () => void): void => {
      map.get(type)?.delete(fn)
    }
    const emit = (map: Map<string, Set<() => void>>, type: string): void => {
      for (const fn of [...(map.get(type) ?? [])]) fn()
    }

    let focused = true
    const doc = {
      hidden: false,
      hasFocus: () => focused,
      documentElement: {
        classList: {
          toggle(token: string, force?: boolean): boolean {
            const shouldAdd = force ?? !classes.has(token)
            if (shouldAdd) classes.add(token)
            else classes.delete(token)
            return shouldAdd
          }
        }
      },
      addEventListener(type: 'visibilitychange', listener: () => void): void {
        addTo(docListeners, type, listener)
      },
      removeEventListener(type: 'visibilitychange', listener: () => void): void {
        removeFrom(docListeners, type, listener)
      }
    }
    const win = {
      addEventListener(type: 'blur' | 'focus', listener: () => void): void {
        addTo(winListeners, type, listener)
      },
      removeEventListener(type: 'blur' | 'focus', listener: () => void): void {
        removeFrom(winListeners, type, listener)
      }
    }

    const dispose = bindWindowActivityClass(doc, win)
    assert.equal(isWindowActivityPaused(doc), false)
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), false)

    focused = false
    emit(winListeners, 'blur')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), true)

    focused = true
    emit(winListeners, 'focus')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), false)

    doc.hidden = true
    emit(docListeners, 'visibilitychange')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), true)

    emit(winListeners, 'focus')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), true)

    doc.hidden = false
    focused = true
    emit(docListeners, 'visibilitychange')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), false)

    dispose()
    focused = false
    emit(winListeners, 'blur')
    assert.equal(classes.has(WINDOW_INACTIVE_CLASS), false)

    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    assert.ok(cssSrc.includes('.is-window-inactive .card-new-badge-3d,'))
    assert.ok(cssSrc.includes('.is-window-inactive .card-new-badge-3d::after'))
    assert.ok(cssSrc.includes('animation-play-state: paused;'))
    assert.ok(panelSrc.includes('bindWindowActivityClass(document, window)'))
  })
})
