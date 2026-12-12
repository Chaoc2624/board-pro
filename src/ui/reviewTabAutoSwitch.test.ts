import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  ACTIVE_TAB_PREF_KEY,
  countReviewAndWorking,
  isReviewConsumingAction,
  normalizeSavedReviewTab,
  resolveCardListRowId,
  shouldAutoSwitchFromEmptyReview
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

  test('panel.ts wiring invariants: zero automatic tab switching and full subtask-row DOM reuse', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // No automatic tab jump helpers remain in panel.ts.
    assert.equal(panelSrc.includes('pickSmartReviewTab'), false, 'pickSmartReviewTab must not exist in panel.ts')
    assert.equal(panelSrc.includes('resolveInitialTabIfNeeded'), false, 'resolveInitialTabIfNeeded must not exist in panel.ts')
    assert.equal(panelSrc.includes('shouldAutoSwitchFromEmptyReview'), false, 'shouldAutoSwitchFromEmptyReview must not auto-switch in panel.ts')

    // Only manual tab click (`activeTab = next`) and persisted boot restore (`activeTab = savedTab`) may assign activeTab.
    const tabAssignments = Array.from(panelSrc.matchAll(/\bactiveTab\s*=(?!=)\s*([^\n;]+)/g)).map((m) => m[1].trim())
    assert.deepEqual(tabAssignments.sort(), ['next', 'savedTab'])

    // Manual tab choice persists via ACTIVE_TAB_PREF_KEY so panel remounts keep the user's tab.
    assert.ok(panelSrc.includes(`orca.storage.set(ACTIVE_TAB_PREF_KEY, next)`))
    assert.ok(panelSrc.includes(`orca.storage.get(ACTIVE_TAB_PREF_KEY)`))
    assert.equal(ACTIVE_TAB_PREF_KEY, 'board-active-tab-v1')

    // Incremental list patcher reuses `.subtask-row` nodes via resolveCardListRowId and syncs nested beam phase.
    assert.ok(panelSrc.includes('const rowCardId = resolveCardListRowId(child)'))
    assert.ok(panelSrc.includes("el.querySelector<HTMLElement>('.card.is-running-beam')"))
  })
})
