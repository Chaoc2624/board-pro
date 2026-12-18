import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  ACTIVE_TAB_PREF_KEY,
  countReviewAndWorking,
  createWorkingToUnreadAutoSwitchTracker,
  isReviewConsumingAction,
  normalizeSavedReviewTab,
  resolveCardListRowId,
  shouldAutoSwitchFromEmptyReview,
  shouldAutoSwitchFromWorkingToUnread
} from './reviewTabAutoSwitch'

describe('ui/reviewTabAutoSwitch', () => {
  test('never auto-switches away from Review tab even when review empties and working tasks exist', () => {
    assert.equal(
      shouldAutoSwitchFromEmptyReview({
        activeMode: 'review',
        activeTab: 'review',
        searchQuery: '',
        prevReviewCount: 1,
        nextReviewCount: 0,
        workingCount: 1
      }),
      false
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
      false
    )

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
  })

  test('normalizeSavedReviewTab accepts only the four review buckets', () => {
    assert.equal(normalizeSavedReviewTab('review'), 'review')
    assert.equal(normalizeSavedReviewTab('working'), 'working')
    assert.equal(normalizeSavedReviewTab('snoozed'), 'snoozed')
    assert.equal(normalizeSavedReviewTab('done'), 'done')

    for (const invalid of [null, undefined, '', 'all', 'worklog', 'todos', 123, {}]) {
      assert.equal(normalizeSavedReviewTab(invalid), null)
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

  test('shouldAutoSwitchFromWorkingToUnread fires only on Working >0->0 with strictly increasing Unread', () => {
    // 1. Sole working task completes into Unread (working 1->0, unread 0->1)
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

    // 2. Multiple working tasks clear together into Unread (working 2->0, unread 0->2)
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 2,
        nextWorkingCount: 0,
        prevReviewCount: 0,
        nextReviewCount: 2
      }),
      true
    )

    // 3. Last working task completes while Unread already had existing cards (working 1->0, unread 2->3)
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 1,
        nextWorkingCount: 0,
        prevReviewCount: 2,
        nextReviewCount: 3
      }),
      true
    )

    // 4. Another working task still running (working 2->1, unread 0->1) -> stay on Working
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

    // 5. Static empty Working tab (user manually entered empty Working while Unread has items) -> never bounce
    assert.equal(
      shouldAutoSwitchFromWorkingToUnread({
        activeMode: 'review',
        activeTab: 'working',
        prevWorkingCount: 0,
        nextWorkingCount: 0,
        prevReviewCount: 1,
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
        prevWorkingCount: null,
        nextWorkingCount: 0,
        prevReviewCount: null,
        nextReviewCount: 1
      }),
      false
    )

    // 6. Working emptied without new Unread (cancelled / archived / done directly) -> stay on Working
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
        prevReviewCount: 2,
        nextReviewCount: 2
      }),
      false
    )

    // 7. User parked on other tabs or non-review modes -> never switch
    for (const tab of ['review', 'done', 'snoozed'] as const) {
      assert.equal(
        shouldAutoSwitchFromWorkingToUnread({
          activeMode: 'review',
          activeTab: tab,
          prevWorkingCount: 1,
          nextWorkingCount: 0,
          prevReviewCount: 0,
          nextReviewCount: 1
        }),
        false
      )
    }
    for (const mode of ['worklog', 'todos'] as const) {
      assert.equal(
        shouldAutoSwitchFromWorkingToUnread({
          activeMode: mode,
          activeTab: 'working',
          prevWorkingCount: 1,
          nextWorkingCount: 0,
          prevReviewCount: 0,
          nextReviewCount: 1
        }),
        false
      )
    }

    // 8. Context/filter switch in the same render cycle -> never false-trigger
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

  test('createWorkingToUnreadAutoSwitchTracker tracks context-scoped transitions without bounce or oscillation', () => {
    const tracker = createWorkingToUnreadAutoSwitchTracker()

    // Initial observation on Working tab establishes baseline only.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0
      }),
      null
    )

    // Transition working 1->0, review 0->1 switches once to 'review'.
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

    // Subsequent poll on 'review' does not re-trigger.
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

    // Manually returning to empty Working tab establishes a new (0, 1) baseline and never bounces back.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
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
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 2
      }),
      null
    )

    // Switching workspace filter or search query resets baseline and never false-triggers.
    assert.equal(
      tracker.observe({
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
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: 'ws-b',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 3
      }),
      null
    )
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: 'ws-b',
        searchQuery: 'demo',
        workingCount: 0,
        reviewCount: 4
      }),
      null
    )

    // Leaving review mode calls reset(), so returning to an updated snapshot never auto-jumps.
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 1,
        reviewCount: 0
      }),
      null
    )
    tracker.reset()
    assert.equal(
      tracker.observe({
        activeMode: 'review',
        activeTab: 'working',
        workspaceFilter: '__all__',
        searchQuery: '',
        workingCount: 0,
        reviewCount: 1
      }),
      null
    )
  })

  test('panel.ts wiring invariants: only controlled Working->Unread transition, manual click, and boot restore assign activeTab', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // Legacy empty-review -> working jump helpers remain permanently removed.
    assert.equal(panelSrc.includes('pickSmartReviewTab'), false, 'pickSmartReviewTab must not exist in panel.ts')
    assert.equal(panelSrc.includes('resolveInitialTabIfNeeded'), false, 'resolveInitialTabIfNeeded must not exist in panel.ts')
    assert.equal(panelSrc.includes('shouldAutoSwitchFromEmptyReview'), false, 'shouldAutoSwitchFromEmptyReview must not auto-switch in panel.ts')

    // Only manual tab click (`next`), persisted boot restore (`savedTab`), and Working->Unread transition (`autoTargetTab`) may assign activeTab.
    const tabAssignments = Array.from(panelSrc.matchAll(/\bactiveTab\s*=(?!=)\s*([^\n;]+)/g)).map((m) => m[1].trim())
    assert.deepEqual(tabAssignments.sort(), ['autoTargetTab', 'next', 'savedTab'])

    // Transition tracker is wired to authoritative Path B tabCounts and reset on mode/empty transitions.
    assert.ok(panelSrc.includes('workingToUnreadTracker.observe('))
    assert.ok(panelSrc.includes('workingToUnreadTracker.reset()'))

    // Manual tab choice persists via ACTIVE_TAB_PREF_KEY so panel remounts keep the user's tab.
    assert.ok(panelSrc.includes(`orca.storage.set(ACTIVE_TAB_PREF_KEY, next)`))
    assert.ok(panelSrc.includes(`orca.storage.get(ACTIVE_TAB_PREF_KEY)`))
    assert.equal(ACTIVE_TAB_PREF_KEY, 'board-active-tab-v1')

    // Incremental list patcher reuses `.subtask-row` nodes via resolveCardListRowId and syncs nested beam phase.
    assert.ok(panelSrc.includes('const rowCardId = resolveCardListRowId(child)'))
    assert.ok(panelSrc.includes("el.querySelector<HTMLElement>('.card.is-running-beam')"))
  })
})
