import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  hydrateCollapsedWorkingTaskSteps,
  isTaskStepsDefaultOpen,
  pruneLeftWorkingTaskStepsOverrides,
  resolveTaskStepsExpanded,
  syncWorkingSubtaskDetailToTaskStepsOverride,
  syncWorkingTaskStepsToggle,
  toggleTaskStepsOverride
} from './taskStepsState'

describe('ui/taskStepsState', () => {
  test('isTaskStepsDefaultOpen opens for all working cards (home chat, parent task, subtask) and stays collapsed for others', () => {
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'working' }), true)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'review' }), false)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'snoozed' }), false)
    assert.equal(isTaskStepsDefaultOpen({ bucket: 'done' }), false)
  })

  test('working home chats, parent tasks, and subtasks all default to open, remember manual collapse across refreshes, and can reopen', () => {
    const overrides = new Map<string, boolean>()
    const workingCardIds = ['chat:home-echo', 'chat:parent-1', 'chat:sub-1']
    const defaultOpen = isTaskStepsDefaultOpen({ bucket: 'working' })
    assert.equal(defaultOpen, true)

    for (const cardId of workingCardIds) {
      // Initial render: expanded by default without an override entry.
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), true)
      assert.equal(overrides.has(cardId), false)

      // User clicks toggle-steps to collapse: stored as explicit false.
      assert.equal(toggleTaskStepsOverride(cardId, defaultOpen, overrides), false)
      assert.equal(overrides.get(cardId), false)

      // Subsequent snapshot refreshes keep it collapsed.
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), false)
      assert.equal(resolveTaskStepsExpanded(cardId, true, overrides), false)

      // User clicks toggle-steps again to re-expand: stored as explicit true.
      assert.equal(toggleTaskStepsOverride(cardId, defaultOpen, overrides), true)
      assert.equal(overrides.get(cardId), true)
      assert.equal(resolveTaskStepsExpanded(cardId, defaultOpen, overrides), true)
    }
  })

  test('non-working cards default to collapsed and remember manual expand across refreshes', () => {
    const overrides = new Map<string, boolean>()
    const cases: Array<{ id: string; bucket: 'review' | 'snoozed' | 'done' }> = [
      { id: 'chat:rev-1', bucket: 'review' },
      { id: 'chat:snz-1', bucket: 'snoozed' },
      { id: 'chat:done-1', bucket: 'done' }
    ]

    for (const c of cases) {
      const defaultOpen = isTaskStepsDefaultOpen({ bucket: c.bucket })
      assert.equal(defaultOpen, false)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), false)

      // Click to expand -> remembered across refreshes.
      assert.equal(toggleTaskStepsOverride(c.id, defaultOpen, overrides), true)
      assert.equal(overrides.get(c.id), true)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), true)

      // Click again to collapse -> remembered as false.
      assert.equal(toggleTaskStepsOverride(c.id, defaultOpen, overrides), false)
      assert.equal(overrides.get(c.id), false)
      assert.equal(resolveTaskStepsExpanded(c.id, defaultOpen, overrides), false)
    }
  })

  test('overrides are isolated per card id', () => {
    const overrides = new Map<string, boolean>()
    toggleTaskStepsOverride('chat:work-a', true, overrides)
    toggleTaskStepsOverride('chat:done-a', false, overrides)

    assert.equal(resolveTaskStepsExpanded('chat:work-a', true, overrides), false)
    assert.equal(resolveTaskStepsExpanded('chat:work-b', true, overrides), true)
    assert.equal(resolveTaskStepsExpanded('chat:done-a', false, overrides), true)
    assert.equal(resolveTaskStepsExpanded('chat:done-b', false, overrides), false)
  })

  test('panel.ts wiring invariants for task steps', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    assert.equal(panelSrc.includes('expandedStepsIds'), false, 'legacy Set expandedStepsIds should be replaced')
    assert.ok(panelSrc.includes('let taskStepsOpenOverride = new Map<string, boolean>()'))
    assert.ok(panelSrc.includes('const defaultOpen = isTaskStepsDefaultOpen(card)'))
    assert.ok(panelSrc.includes('const isExpanded = resolveTaskStepsExpanded(card.id, defaultOpen, taskStepsOpenOverride)'))
    assert.ok(panelSrc.includes('data-default-open="${defaultOpen ? \'true\' : \'false\'}"'))
    assert.ok(panelSrc.includes('${renderTaskStepsBlock(card)}'))
    assert.equal(panelSrc.includes('renderTaskStepsBlock(card, { isSubtask })'), false)
    assert.ok(panelSrc.includes("const defaultOpen = btn.dataset.defaultOpen === 'true'"))
    assert.ok(panelSrc.includes('toggleTaskStepsOverride(id, defaultOpen, taskStepsOpenOverride)'))
  })

  test('persisted working collapse hydration, grouped/flat sync, and leaving-working cleanup preserve non-working tabs', () => {
    const collapsedWorking = new Set<string>(['chat:work-persisted', 'chat:stale-finished'])
    const overrides = new Map<string, boolean>([
      ['chat:review-manual-open', true],
      ['chat:done-manual-open', true]
    ])

    // 1. Hydrate persisted collapsed IDs at boot without clobbering existing runtime overrides.
    hydrateCollapsedWorkingTaskSteps(collapsedWorking, overrides)
    assert.equal(resolveTaskStepsExpanded('chat:work-persisted', true, overrides), false)
    assert.equal(resolveTaskStepsExpanded('chat:work-fresh', true, overrides), true)
    assert.equal(resolveTaskStepsExpanded('chat:review-manual-open', false, overrides), true)

    // 2. Manual collapse & reopen on a working card updates persisted collapsedWorking set; non-working never touches it.
    const afterCollapse = toggleTaskStepsOverride('chat:work-fresh', true, overrides)
    assert.equal(afterCollapse, false)
    assert.equal(syncWorkingTaskStepsToggle('chat:work-fresh', true, afterCollapse, collapsedWorking), true)
    assert.equal(collapsedWorking.has('chat:work-fresh'), true)

    const afterReopen = toggleTaskStepsOverride('chat:work-fresh', true, overrides)
    assert.equal(afterReopen, true)
    assert.equal(syncWorkingTaskStepsToggle('chat:work-fresh', true, afterReopen, collapsedWorking), true)
    assert.equal(collapsedWorking.has('chat:work-fresh'), false)
    assert.equal(overrides.get('chat:work-fresh'), true)

    const nonWorkingToggle = toggleTaskStepsOverride('chat:snoozed-1', false, overrides)
    assert.equal(nonWorkingToggle, true)
    assert.equal(syncWorkingTaskStepsToggle('chat:snoozed-1', false, nonWorkingToggle, collapsedWorking), false)
    assert.equal(collapsedWorking.has('chat:snoozed-1'), false)

    // 3. Grouped subtask detail toggle mirrors cleanly into taskStepsOpenOverride for flat-view consistency.
    syncWorkingSubtaskDetailToTaskStepsOverride('chat:sub-1', false, overrides)
    assert.equal(resolveTaskStepsExpanded('chat:sub-1', true, overrides), false)
    syncWorkingSubtaskDetailToTaskStepsOverride('chat:sub-1', true, overrides)
    assert.equal(overrides.has('chat:sub-1'), false)
    assert.equal(resolveTaskStepsExpanded('chat:sub-1', true, overrides), true)

    // 4. Leaving working cleans both transitioned cards (even if reopened to true while working) and pruned persisted IDs,
    //    while keeping review/done/snoozed manual overrides untouched.
    const previousWorking = new Set(['chat:work-persisted', 'chat:work-fresh'])
    const activeWorking = new Set(['chat:work-persisted'])
    const prunedChanged = pruneLeftWorkingTaskStepsOverrides(overrides, previousWorking, activeWorking, ['chat:stale-finished'])
    assert.equal(prunedChanged, true)
    assert.equal(overrides.has('chat:work-fresh'), false, 'left working -> returns to default collapsed in review/done')
    assert.equal(overrides.has('chat:stale-finished'), false, 'stale hydrated working collapse cleared on live snapshot')
    assert.equal(resolveTaskStepsExpanded('chat:work-fresh', false, overrides), false)
    assert.equal(resolveTaskStepsExpanded('chat:work-persisted', true, overrides), false, 'still working -> stays collapsed')
    assert.equal(resolveTaskStepsExpanded('chat:review-manual-open', false, overrides), true, 'review tab untouched')
    assert.equal(resolveTaskStepsExpanded('chat:done-manual-open', false, overrides), true, 'done tab untouched')
    assert.equal(resolveTaskStepsExpanded('chat:snoozed-1', false, overrides), true, 'snoozed tab untouched')
  })
})
