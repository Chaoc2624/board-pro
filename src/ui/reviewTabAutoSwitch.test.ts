import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  ACTIVE_TAB_PREF_KEY,
  collectUnreadReviewCardIds,
  countReviewAndWorking,
  createEmptyTabAutoSwitchTracker,
  createWorkingToUnreadAutoSwitchTracker,
  isReviewConsumingAction,
  isUnreadHiddenPendingSubView,
  normalizeSavedReviewTab,
  resolveCardListRowId,
  resolveEmptyTabAutoSwitch,
  resolveRestoredReviewTab,
  shouldAutoSwitchFromEmptyReview,
  shouldAutoSwitchFromWorkingToUnread
} from './reviewTabAutoSwitch'

describe('ui/reviewTabAutoSwitch', () => {
  test('shouldAutoSwitchFromEmptyReview fires only on live Review >0->0 while Working >0 (never on static empty or filter change)', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 1
      }),
      true
    )

    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '   ',
        prevReviewCount: 3,
        nextReviewCount: 0,
        workingCount: 2,
        justConsumedReviewAction: true
      }),
      true
    )

    // Static empty (prevReviewCount is null or 0) or workspace filter switch must NEVER auto-jump.
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: null,
        nextReviewCount: 0,
        workingCount: 4,
        justConsumedReviewAction: true
      }),
      false
    )
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 0,
        nextReviewCount: 0,
        workingCount: 2
      }),
      false
    )
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 2,
        workspaceFilterChanged: true
      }),
      false
    )
  })

  test('normalizeSavedReviewTab & resolveRestoredReviewTab support 3 top tabs and migrate legacy snoozed into review:snoozed', () => {
    assert.equal(normalizeSavedReviewTab('review'), 'review')
    assert.equal(normalizeSavedReviewTab('working'), 'working')
    assert.equal(normalizeSavedReviewTab('done'), 'done')
    assert.equal(normalizeSavedReviewTab('snoozed'), 'review')

    assert.deepEqual(resolveRestoredReviewTab('review'), {
      tab: 'review',
      openSnoozedSubView: false,
      migratedFromLegacy: false
    })
    assert.deepEqual(resolveRestoredReviewTab('working'), {
      tab: 'working',
      openSnoozedSubView: false,
      migratedFromLegacy: false
    })
    assert.deepEqual(resolveRestoredReviewTab('done'), {
      tab: 'done',
      openSnoozedSubView: false,
      migratedFromLegacy: false
    })
    assert.deepEqual(resolveRestoredReviewTab('snoozed'), {
      tab: 'review',
      openSnoozedSubView: true,
      migratedFromLegacy: true
    })

    for (const invalid of [null, undefined, '', 'all', 'worklog', 'todos', 123, {}]) {
      assert.equal(normalizeSavedReviewTab(invalid), null)
      assert.equal(resolveRestoredReviewTab(invalid), null)
    }
  })

  test('resolveCardListRowId extracts IDs from both top-level articles and subtask-row wrappers', () => {
    assert.equal(
      resolveCardListRowId({
        dataset: { cardId: 'session-parent' }
      }),
      'session-parent'
    )

    // Subtask rows wrap `<article data-card-id="...">` inside `<div class="subtask-row">`.
    assert.equal(
      resolveCardListRowId({
        dataset: {},
        querySelector: (sel) => (sel === 'article[data-card-id]' ? { dataset: { cardId: 'session-child-1' } } : null)
      }),
      'session-child-1'
    )

    // Subbars / empty states / load-more buttons have no card ID.
    assert.equal(
      resolveCardListRowId({
        dataset: {},
        querySelector: () => null
      }),
      null
    )
    assert.equal(resolveCardListRowId(null), null)
  })

  test('isReviewConsumingAction classifies consuming vs non-consuming actions accurately', () => {
    for (const action of [
      'answer-item',
      'answer-option',
      'submit-item-selections',
      'submit-item-answer',
      'submit-reply',
      'complete',
      'snooze',
      'clear-non-blocking',
      'resume'
    ]) {
      assert.equal(isReviewConsumingAction(action), true, `expected ${action} to be consuming`)
    }

    for (const action of ['open', 'retitle', 'toggle-detail', 'unsnooze', 'reopen', 'archive', 'unarchive', '', null, undefined]) {
      assert.equal(isReviewConsumingAction(action), false, `expected ${String(action)} not to be consuming`)
    }
  })

  test('countReviewAndWorking counts only review and working buckets', () => {
    assert.deepEqual(
      countReviewAndWorking([
        { bucket: 'review' },
        { bucket: 'working' },
        { bucket: 'working' },
        { bucket: 'snoozed' },
        { bucket: 'done' }
      ]),
      { reviewCount: 1, workingCount: 2 }
    )
    assert.deepEqual(countReviewAndWorking([]), { reviewCount: 0, workingCount: 0 })
  })

  test('resolveEmptyTabAutoSwitch enforces full priority matrix (Unread > Working > Done) and strict >0->0 live transitions', () => {
    // Review 1->0 with Working >0 -> 'working'
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 1,
        nextReviewCount: 0,
        prevWorkingCount: 1,
        nextWorkingCount: 1
      }),
      'working'
    )
    // Review 1->0 with newly activated Working (0->1, e.g. inline reply) -> 'working'
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 1,
        nextReviewCount: 0,
        prevWorkingCount: 0,
        nextWorkingCount: 1
      }),
      'working'
    )
    // Review 1->0 with Working === 0 (settled) -> 'done'
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 1,
        nextReviewCount: 0,
        prevWorkingCount: 0,
        nextWorkingCount: 0
      }),
      'done'
    )
    // Review 1->0 with Working === 0 while optimistic mutation is still in flight -> defer (null)
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 1,
        nextReviewCount: 0,
        prevWorkingCount: 0,
        nextWorkingCount: 0,
        hasPendingOptimisticMutation: true
      }),
      null
    )
    // Review 1->0 with Working >0 even while optimistic mutation is in flight -> immediately 'working'
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 1,
        nextReviewCount: 0,
        prevWorkingCount: 1,
        nextWorkingCount: 1,
        hasPendingOptimisticMutation: true
      }),
      'working'
    )
    // Working 1->0 with Unread >0 -> 'review' (both 0->1 and existing unread 2->2)
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'working',
        prevReviewCount: 0,
        nextReviewCount: 1,
        prevWorkingCount: 1,
        nextWorkingCount: 0
      }),
      'review'
    )
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'working',
        prevReviewCount: 2,
        nextReviewCount: 2,
        prevWorkingCount: 1,
        nextWorkingCount: 0
      }),
      'review'
    )
    // Working 1->0 with Unread === 0 (e.g. last running task manually stopped) -> 'done'
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'working',
        prevReviewCount: 0,
        nextReviewCount: 0,
        prevWorkingCount: 1,
        nextWorkingCount: 0
      }),
      'done'
    )
    // Static empty tabs (0->0 or null->0) -> NEVER jump
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'review',
        prevReviewCount: 0,
        nextReviewCount: 0,
        prevWorkingCount: 1,
        nextWorkingCount: 1
      }),
      null
    )
    assert.equal(
      resolveEmptyTabAutoSwitch({
        activeMode: 'review',
        activeTab: 'working',
        prevReviewCount: 2,
        nextReviewCount: 2,
        prevWorkingCount: 0,
        nextWorkingCount: 0
      }),
      null
    )
    // Parked on Done / Snoozed or outside review mode -> NEVER jump
    for (const tab of ['done', 'snoozed'] as const) {
      assert.equal(
        resolveEmptyTabAutoSwitch({
          activeMode: 'review',
          activeTab: tab,
          prevReviewCount: 1,
          nextReviewCount: 0,
          prevWorkingCount: 1,
          nextWorkingCount: 0
        }),
        null
      )
    }
    for (const mode of ['worklog', 'todos'] as const) {
      assert.equal(
        resolveEmptyTabAutoSwitch({
          activeMode: mode,
          activeTab: 'review',
          prevReviewCount: 1,
          nextReviewCount: 0,
          prevWorkingCount: 1,
          nextWorkingCount: 1
        }),
        null
      )
    }
  })

  test('shouldAutoSwitchFromWorkingToUnread fires on Working >0->0 whenever Unread >0 (never on static empty)', () => {
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 1,
        nextWorkingCount: 0,
        prevReviewCount: 0,
        nextReviewCount: 1
      }),
      true
    )
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 1,
        nextWorkingCount: 0,
        prevReviewCount: 2,
        nextReviewCount: 2
      }),
      true
    )
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 2,
        nextWorkingCount: 1,
        prevReviewCount: 0,
        nextReviewCount: 1
      }),
      false
    )
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 0,
        nextWorkingCount: 0,
        prevReviewCount: 1,
        nextReviewCount: 2
      }),
      false
    )
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 1,
        nextWorkingCount: 0,
        prevReviewCount: 0,
        nextReviewCount: 0
      }),
      false
    )
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 1,
        nextWorkingCount: 0,
        prevReviewCount: 0,
        nextReviewCount: 2,
        contextChanged: true
      }),
      false
    )
  })

  test('createEmptyTabAutoSwitchTracker handles optimistic deferral, working/review/done flow, and zero bounce', () => {
    const tracker = createEmptyTabAutoSwitchTracker()

    // 1. Review 1->0 while optimistic mutation in flight & cached working=0 -> defer (do not prematurely jump to done),
    //    then worker authoritative snapshot reveals working=1 -> cleanly routes to 'working'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        hasPendingOptimisticMutation: true
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0,
        hasPendingOptimisticMutation: false
      }),
      'working'
    )

    // 2. Now on 'working' (1 -> 0) and unread becomes 1 -> routes to 'review'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1
      }),
      'review'
    )

    // 3. Now on 'review' (1 -> 0) with settled working === 0 -> routes to 'done'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        hasPendingOptimisticMutation: false
      }),
      'done'
    )

    // 4. User manually clicks back into empty 'review' -> stays put forever (0->0 and working > 0),
    //    until active Pending receives a new item again (which resets the manual hold).
    tracker.markManualTabPick({ targetTab: 'review', reviewCount: 0 })
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 0
      }),
      null
    )

    // 5. Working 1->0 with Unread === 0 (last working task manually stopped) -> routes to 'done'.
    const t2 = createWorkingToUnreadAutoSwitchTracker()
    assert.equal(
      t2.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0
      }),
      null
    )
    assert.equal(
      t2.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0
      }),
      'done'
    )

    // 6. Filter/search changes or reset() never false-trigger.
    t2.reset()
    assert.equal(
      t2.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: 'ws-a',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0
      }),
      null
    )
    assert.equal(
      t2.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: 'ws-b',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 3
      }),
      null
    )
  })

  test('panel.ts wiring invariants: only controlled empty-tab transition, manual click, and boot restore assign activeTab', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // Legacy boot-time smart pickers remain permanently removed.
    assert.equal(panelSrc.includes('pickSmartReviewTab'), false, 'pickSmartReviewTab must not exist in panel.ts')
    assert.equal(panelSrc.includes('resolveInitialTabIfNeeded'), false, 'resolveInitialTabIfNeeded must not exist in panel.ts')

    // Only manual tab click (`next`), persisted boot restore (`restoredTab.tab`), and controlled empty-tab flow (`autoTargetTab`) may assign activeTab.
    const tabAssignments = Array.from(panelSrc.matchAll(/\bactiveTab\s*=(?!=)\s*([^\n;]+)/g)).map((m) => m[1].trim())
    assert.deepEqual(tabAssignments.sort(), ['autoTargetTab', 'next', 'restoredTab.tab'])

    // Transition tracker is wired to authoritative Path B tabCounts + unread edge detection + optimistic deferral.
    assert.ok(panelSrc.includes('workingToUnreadTracker.observe('))
    assert.ok(panelSrc.includes('collectUnreadReviewCardIds(filtered)'))
    assert.ok(panelSrc.includes('isUnreadHiddenPendingSubView(pendingSubView)'))
    assert.ok(panelSrc.includes('workingToUnreadTracker.acknowledgeUnreadIds([cardId])'))
    assert.ok(panelSrc.includes('hasPendingOptimisticMutation: boardOverlay.size() > 0'))
    assert.ok(panelSrc.includes('workingToUnreadTracker.reset()'))

    // Manual tab choice persists via ACTIVE_TAB_PREF_KEY so panel remounts keep the user's tab.
    assert.ok(panelSrc.includes(`orca.storage.set(ACTIVE_TAB_PREF_KEY, next)`))
    assert.ok(panelSrc.includes(`orca.storage.get(ACTIVE_TAB_PREF_KEY)`))
    assert.equal(ACTIVE_TAB_PREF_KEY, 'board-active-tab-v1')

    // Incremental list patcher reuses `.subtask-row` nodes via resolveCardListRowId and syncs nested beam phase.
    assert.ok(panelSrc.includes('const rowCardId = resolveCardListRowId(child)'))
    assert.ok(panelSrc.includes("el.querySelector<HTMLElement>('.card.is-running-beam')"))
  })

  test('Item #398 Root Cause 2: auto-entered Done self-heals back to Working/Review within 10s, while manual Done pick, hydration & globalWorkingCount guard stay protected', () => {
    const tracker = createWorkingToUnreadAutoSwitchTracker()
    const t0 = 1_797_600_000_000

    // 1. Cold-boot hydration (cache review=1 -> live review=0, working=0) MUST NOT auto-jump into Done!
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1,
        isHydrating: true,
        now: t0
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        isHydrating: true,
        now: t0 + 50
      }),
      null
    )

    // 2. Filtered view with workingCount=0 while globalWorkingCount=4 MUST NOT jump global board to Done!
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: 'ws-a',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1,
        globalWorkingCount: 4,
        now: t0 + 100
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: 'ws-a',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        globalWorkingCount: 4,
        now: t0 + 200
      }),
      null
    )

    // 3. Transient working=0 causes auto-switch to Done -> 300ms later live Slow Track restores working=4 -> self-heals to Working!
    tracker.reset()
    tracker.observe({
      activeMode: 'review',
      activeTab: 'review',
      workspaceFilter: '__all__',
      searchQuery: '',
      workingCount: 0,
      reviewCount: 1,
      now: t0 + 1_000
    })
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        now: t0 + 1_100
      }),
      'done'
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 4,
        reviewCount: 0,
        now: t0 + 1_400
      }),
      'working',
      'auto-entered Done MUST self-heal back to Working when authoritative workingCount recovers'
    )

    // 4. Manual Done tab click clears auto-heal so user-selected Done NEVER bounces away.
    tracker.reset()
    tracker.observe({
      activeMode: 'review',
      activeTab: 'review',
      workspaceFilter: '__all__',
      searchQuery: '',
      workingCount: 0,
      reviewCount: 1,
      now: t0 + 2_000
    })
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        now: t0 + 2_100
      }),
      'done'
    )
    tracker.markManualTabPick()
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 4,
        reviewCount: 2,
        now: t0 + 2_200
      }),
      null,
      'manual tab pick MUST disable self-heal bounce'
    )

    // 5. After 10s self-heal window expires, auto-entered Done settles peacefully.
    tracker.reset()
    tracker.observe({
      activeMode: 'review',
      activeTab: 'review',
      workspaceFilter: '__all__',
      searchQuery: '',
      workingCount: 0,
      reviewCount: 1,
      now: t0 + 3_000
    })
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        now: t0 + 3_100
      }),
      'done'
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 0,
        now: t0 + 15_000
      }),
      null,
      'expired self-heal window (>10s) must not disturb user'
    )
  })

  test('Item #411 (v0.10.6): strict edge-triggered auto-switch on new unread arrival across tabs, sub-views, hydration, markUnread, and search', () => {
    assert.deepEqual(
      collectUnreadReviewCardIds([
        { id: 'u1', bucket: 'review', reviewReadState: 'unread', attention: 'unread' },
        { id: 'u2', bucket: 'review' },
        { id: 'r1', bucket: 'review', reviewReadState: 'read', attention: 'read' },
        { id: 'r2', bucket: 'review', attention: 'read' },
        { id: 'w1', bucket: 'working' },
        { id: 's1', bucket: 'snoozed' },
        { id: 'd1', bucket: 'done' }
      ]),
      ['u1', 'u2']
    )
    assert.equal(isUnreadHiddenPendingSubView('read'), true)
    assert.equal(isUnreadHiddenPendingSubView('snoozed'), true)
    assert.equal(isUnreadHiddenPendingSubView('all'), false)
    assert.equal(isUnreadHiddenPendingSubView('unread'), false)
    assert.equal(isUnreadHiddenPendingSubView(undefined), false)

    const tracker = createEmptyTabAutoSwitchTracker()

    // 1. Cold-boot hydration with historical unread cards MUST NOT trigger auto-switch.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 1,
        unreadCardIds: ['hist-1'],
        isHydrating: true
      }),
      null
    )
    // First live frame after hydration with same historical unread -> still null.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 1,
        unreadCardIds: ['hist-1'],
        isHydrating: false
      }),
      null
    )

    // 2. Parked on Working (even with 2 tasks still running) and a NEW unread arrives -> immediately switch to 'review'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        pendingSubView: 'read',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 2,
        unreadCardIds: ['hist-1', 'new-1']
      }),
      'review'
    )

    // 3. User manually switches to Done while existing unread cards remain -> NO pull-back on unchanged unread IDs.
    tracker.markManualTabPick()
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 2,
        unreadCardIds: ['hist-1', 'new-1']
      }),
      null
    )
    // Another NEW unread arrives while parked on Done -> switches to 'review'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 3,
        unreadCardIds: ['hist-1', 'new-1', 'new-2']
      }),
      'review'
    )

    // 4. Parked on Pending -> Read or Pending -> Snoozed when a new unread arrives -> returns 'review' so panel resets sub-view to 'all'.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'read',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 4,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3']
      }),
      'review'
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'snoozed',
        pendingSubView: 'snoozed',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 5,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4']
      }),
      'review'
    )

    // 5. Already on Pending -> All or Pending -> Unread when a new unread arrives -> returns null (no redundant switch).
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 6,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5']
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'unread',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 7,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'new-6']
      }),
      null
    )

    // 6. Previously read card receives a new reply and becomes unread again -> triggers auto-switch.
    // First mark 'new-6' read (leaves unreadCardIds).
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 7,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5']
      }),
      null
    )
    // Now 'new-6' gets a new reply and re-enters unreadCardIds -> triggers switch back to 'review'!
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 7,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'new-6']
      }),
      'review'
    )

    // 7. User-initiated `card.markUnread` (acknowledged upfront) MUST NOT bounce user out of Pending -> Read.
    tracker.acknowledgeUnreadIds(['manual-unread-1'])
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'read',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 8,
        unreadCardIds: ['hist-1', 'new-1', 'new-2', 'new-3', 'new-4', 'new-5', 'new-6', 'manual-unread-1']
      }),
      null
    )

    // 8. Active non-empty search filtering suppresses auto-switch on new unread arrival.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: 'deploy',
        workingCount: 1,
        reviewCount: 8,
        unreadCardIds: ['hist-1']
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'done',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: 'deploy',
        workingCount: 1,
        reviewCount: 9,
        unreadCardIds: ['hist-1', 'new-while-searching']
      }),
      null
    )
  })

  test('v0.10.11: empty regular Pending (snoozed excluded) auto-switches to Working on hydration, live clearance & new running task, with strict anti-disruption guards', () => {
    // 1. Cold-boot hydration (cache -> initial live): cache never switches, initial live with reviewCount=0 & workingCount>0 switches to 'working'.
    const tBoot = createEmptyTabAutoSwitchTracker()
    assert.equal(
      tBoot.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 0,
        unreadCardIds: [],
        isHydrating: true
      }),
      null,
      'persisted boot cache frame must never auto-switch'
    )
    assert.equal(
      tBoot.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 0,
        unreadCardIds: [],
        isHydrating: false,
        isInitialLive: true
      }),
      'working',
      'initial live snapshot on empty regular Pending with Working > 0 must auto-switch to Working'
    )

    // 2. Bidirectional loop after auto-switching to Working: a new unread arrives -> immediately switches back to 'review',
    //    then clearing that active Pending item (e.g. snooze/complete: 1 -> 0) -> switches back to 'working'.
    assert.equal(
      tBoot.observe({
        activeMode: 'review',
        activeTab: 'working',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 1,
        unreadCardIds: ['live-1']
      }),
      'review'
    )
    assert.equal(
      tBoot.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 2,
        reviewCount: 0,
        unreadCardIds: []
      }),
      'working'
    )

    // 3. Initial live on empty Pending with Working === 0 stays on Pending (never falsely jumps to Done),
    //    then as soon as Working starts (0 -> 1) it auto-switches to Working.
    const tZero = createEmptyTabAutoSwitchTracker()
    assert.equal(
      tZero.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1,
        isHydrating: true
      }),
      null
    )
    assert.equal(
      tZero.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 0,
        isHydrating: false,
        isInitialLive: true
      }),
      null,
      'initial live with review=0 & working=0 must not jump to Done'
    )
    assert.equal(
      tZero.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0
      }),
      'working',
      'empty Pending (not manually held) must switch to Working when a task starts running'
    )

    // 4. Guards: Snoozed sub-view, non-empty search query, and manual click into empty Pending MUST NOT yank the user.
    const tGuard = createEmptyTabAutoSwitchTracker()
    assert.equal(
      tGuard.observe({
        activeMode: 'review',
        activeTab: 'snoozed',
        pendingSubView: 'snoozed',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 3,
        reviewCount: 0
      }),
      null,
      'Snoozed sub-view must never be yanked to Working'
    )
    assert.equal(
      tGuard.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: 'filter-term',
        isSearchFiltering: true,
        workingCount: 3,
        reviewCount: 0
      }),
      null,
      'non-empty search query must suppress empty-Pending auto-switch'
    )

    // Manual click back into empty Pending holds until Pending becomes non-empty again, then resets cleanly.
    tGuard.markManualTabPick({ targetTab: 'review', reviewCount: 0 })
    assert.equal(
      tGuard.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 3,
        reviewCount: 0
      }),
      null,
      'manual click into empty Pending must stay put'
    )
    // Active Pending becomes non-empty (e.g. 1 read/unread item arrives) -> resets manual hold.
    assert.equal(
      tGuard.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 3,
        reviewCount: 1,
        unreadCardIds: []
      }),
      null,
      'unread === 0 with read > 0 (reviewCount === 1) must NOT switch to Working'
    )
    // Now user clears that active item (1 -> 0) -> manual hold was reset, so auto-switches to Working!
    assert.equal(
      tGuard.observe({
        activeMode: 'review',
        activeTab: 'review',
        pendingSubView: 'all',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 3,
        reviewCount: 0,
        unreadCardIds: []
      }),
      'working',
      'clearing active Pending after manual hold reset must auto-switch to Working'
    )

    // 5. Parity check: Hub (`hub.ts`) has no 3-tab Review switcher and binds its Review badge solely to `board.counts.review` (excluding snoozed).
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const hubSrc = readFileSync(path.join(uiDir, 'hub.ts'), 'utf8')
    assert.ok(hubSrc.includes('updateOdometerEl(hubOdoReviewHost.querySelector(\'.odometer\'), board.counts.review)'))
    assert.equal(hubSrc.includes('counts.snoozed'), false, 'Hub review stat must not mix snoozed into active pending count')
  })
})
