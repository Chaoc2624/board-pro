// Unit & wiring invariant tests for Board Pro Card Exit Transitions (Phase 1.5).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import {
  CARD_EXIT_CLEANUP_BUFFER_MS,
  CARD_EXIT_DURATION_MS,
  CARD_EXIT_MAX_ANIMATED,
  CARD_EXIT_MAX_STAGGER_MS,
  CARD_EXIT_REDUCED_DURATION_MS,
  computeExitStaggerMs,
  createCardExitController,
  resolveCardExitDurationMs,
  shouldAnimateCardExit,
  shouldElementAnimateExit,
  type CardExitContext,
  type CardExitTimerAdapter,
  type ExitContainerLike,
  type ExitElementLike,
  type ExitRectLike
} from './cardExitTransition'

const UI_DIR = path.dirname(fileURLToPath(import.meta.url))

interface MockCardEl extends ExitElementLike {
  readonly id: string
  readonly attrs: Record<string, string>
  readonly classes: Set<string>
}

class MockContainer implements ExitContainerLike {
  readonly children: MockCardEl[] = []
  constructor(private readonly rect: ExitRectLike = { top: 0, bottom: 500, height: 500 }) {}

  append(el: MockCardEl): void {
    el.parentElement = this
    this.children.push(el)
  }

  removeChild(child: MockCardEl): MockCardEl {
    const idx = this.children.indexOf(child)
    if (idx >= 0) this.children.splice(idx, 1)
    child.parentElement = null
    return child
  }

  getBoundingClientRect(): ExitRectLike {
    return this.rect
  }
}

function makeMockCardEl(
  id: string,
  rect: ExitRectLike = { top: 20, bottom: 120, height: 100 }
): MockCardEl {
  const attrs: Record<string, string> = { 'data-card-id': id }
  const classes = new Set<string>(['card'])
  const dataset: Record<string, string | undefined> = { cardId: id }
  return {
    id,
    attrs,
    classes,
    parentElement: null,
    dataset,
    style: {
      boxSizing: '',
      height: '',
      overflow: '',
      pointerEvents: '',
      transitionDelay: ''
    },
    offsetHeight: rect.height,
    classList: {
      add: (...tokens: string[]) => tokens.forEach((t) => classes.add(t)),
      remove: (...tokens: string[]) => tokens.forEach((t) => classes.delete(t)),
      contains: (token: string) => classes.has(token)
    },
    setAttribute(name: string, value: string): void {
      attrs[name] = value
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
        dataset[camel] = value
      }
    },
    removeAttribute(name: string): void {
      delete attrs[name]
    },
    getBoundingClientRect: () => rect
  }
}

function createFakeTimers(): {
  adapter: CardExitTimerAdapter
  scheduled: Map<number, { fn: () => void; ms: number }>
  flushAll(): void
  flushOne(id: number): void
} {
  let seq = 0
  const scheduled = new Map<number, { fn: () => void; ms: number }>()
  return {
    adapter: {
      setTimeout(fn, ms) {
        const id = ++seq
        scheduled.set(id, { fn, ms })
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimeout(id) {
        scheduled.delete(id as unknown as number)
      }
    },
    scheduled,
    flushOne(id: number) {
      const entry = scheduled.get(id)
      if (!entry) return
      scheduled.delete(id)
      entry.fn()
    },
    flushAll() {
      const entries = [...scheduled.entries()]
      scheduled.clear()
      for (const [, e] of entries) e.fn()
    }
  }
}

function baseCtx(overrides: Partial<CardExitContext> = {}): CardExitContext {
  return {
    mode: 'review',
    tab: 'review',
    searchQuery: '',
    workspaceFilter: '__all__',
    showingArchived: false,
    runningViewMode: 'grouped',
    hasBoard: true,
    ...overrides
  }
}

describe('cardExitTransition — strict trigger boundary & timing curves', () => {
  test('triggers ONLY for same-view card removals; never on tab switch, mode switch, search, workspace filter, view mode, or initial skeleton load', () => {
    const prev = baseCtx()
    assert.equal(shouldAnimateCardExit(prev, baseCtx()), true, 'same view must animate')
    assert.equal(shouldAnimateCardExit(null, prev), false, 'first render must not animate')
    assert.equal(shouldAnimateCardExit(baseCtx({ hasBoard: false }), prev), false, 'skeleton->real initial load must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ tab: 'done' })), false, 'tab switch must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ mode: 'todos' })), false, 'mode switch must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ searchQuery: 'bot' })), false, 'typing search must not animate')
    assert.equal(shouldAnimateCardExit(baseCtx({ searchQuery: 'bot' }), baseCtx({ searchQuery: '' })), false, 'clearing search must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ workspaceFilter: 'repo-a' })), false, 'workspace filter switch must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ showingArchived: true })), false, 'archived toggle must not animate')
    assert.equal(shouldAnimateCardExit(prev, baseCtx({ runningViewMode: 'flat' })), false, 'grouped/flat toggle must not animate')
  })

  test('batch stagger increments by 25ms and caps at <=120ms; reduced motion resolves to 100ms', () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6].map((i) => computeExitStaggerMs(i)),
      [0, 25, 50, 75, 100, 120, 120]
    )
    assert.equal(computeExitStaggerMs(10) <= CARD_EXIT_MAX_STAGGER_MS, true)
    assert.equal(resolveCardExitDurationMs(false), CARD_EXIT_DURATION_MS)
    assert.equal(resolveCardExitDurationMs(true), CARD_EXIT_REDUCED_DURATION_MS)
  })
})

describe('cardExitTransition — lifecycle, rollback cancel, cap & reduced motion', () => {
  test('animates removed cards with locked height, non-blocking pointer-events, detached data-card-id, and cleans up after timer', () => {
    const container = new MockContainer()
    const el1 = makeMockCardEl('c1', { top: 20, bottom: 132, height: 112 })
    const el2 = makeMockCardEl('c2', { top: 140, bottom: 240, height: 100 })
    container.append(el1)
    container.append(el2)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })

    let allDoneCalls = 0
    const res = ctrl.animateRemovedCards(
      container,
      [
        { cardId: 'c1', el: el1 },
        { cardId: 'c2', el: el2 }
      ],
      { onAllDone: () => { allDoneCalls += 1 } }
    )

    assert.deepEqual(res, { animatedCount: 2, skippedCount: 0 })
    assert.equal(ctrl.activeCount(), 2)
    assert.equal(ctrl.isExiting('c1'), true)
    assert.equal(ctrl.isExitingElement(el1), true)

    // Active-card identity removed & non-blocking attributes applied
    assert.equal(el1.dataset.cardId, undefined)
    assert.equal(el1.attrs['data-card-id'], undefined)
    assert.equal(el1.attrs['data-exiting-card-id'], 'c1')
    assert.equal(el1.attrs['inert'], '')
    assert.equal(el1.attrs['aria-hidden'], 'true')
    assert.equal(el1.style.pointerEvents, 'none')
    assert.equal(el1.style.height, '112px')
    assert.equal(el1.style.overflow, 'hidden')
    assert.equal(el1.style.transitionDelay, '')
    assert.equal(el1.classList.contains('is-card-exiting'), true)

    assert.equal(el2.style.transitionDelay, '25ms')
    assert.equal(timers.scheduled.size, 2)
    const waitTimes = [...timers.scheduled.values()].map((s) => s.ms)
    assert.deepEqual(waitTimes, [
      CARD_EXIT_DURATION_MS + CARD_EXIT_CLEANUP_BUFFER_MS,
      CARD_EXIT_DURATION_MS + 25 + CARD_EXIT_CLEANUP_BUFFER_MS
    ])

    // Flush timers -> nodes detached cleanly & onAllDone fires once
    timers.flushAll()
    assert.equal(container.children.length, 0)
    assert.equal(ctrl.activeCount(), 0)
    assert.equal(ctrl.isExiting('c1'), false)
    assert.equal(allDoneCalls, 1)
  })

  test('optimistic rollback calls cancelCard() to cancel only the rolled-back card while siblings finish exiting', () => {
    const container = new MockContainer()
    const el1 = makeMockCardEl('c1')
    const el2 = makeMockCardEl('c2')
    container.append(el1)
    container.append(el2)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })
    ctrl.animateRemovedCards(container, [
      { cardId: 'c1', el: el1 },
      { cardId: 'c2', el: el2 }
    ])

    // RPC fails for c1 -> cancelCard immediately strips exiting ghost & clears its timer without affecting c2
    assert.equal(ctrl.cancelCard('c1'), true)
    assert.equal(ctrl.isExiting('c1'), false)
    assert.equal(ctrl.isExiting('c2'), true)
    assert.equal(container.children.length, 1)
    assert.equal(container.children[0], el2)
    assert.equal(timers.scheduled.size, 1)

    timers.flushAll()
    assert.equal(container.children.length, 0)
    assert.equal(ctrl.activeCount(), 0)
  })

  test('cancelAll() on tab/search switch immediately detaches ghosts and suppresses pending onAllDone callbacks', () => {
    const container = new MockContainer()
    const el1 = makeMockCardEl('c1')
    container.append(el1)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })
    let doneFired = false
    ctrl.animateRemovedCards(container, [{ cardId: 'c1', el: el1 }], {
      onAllDone: () => { doneFired = true }
    })

    ctrl.cancelAll()
    assert.equal(ctrl.activeCount(), 0)
    assert.equal(container.children.length, 0)
    assert.equal(timers.scheduled.size, 0)
    assert.equal(doneFired, false)
  })

  test('caps batch animation at MAX_ANIMATED (8) and skips offscreen viewport cards for virtual-scroll friendliness', () => {
    const container = new MockContainer({ top: 0, bottom: 400, height: 400 })
    const candidates: Array<{ cardId: string; el: MockCardEl }> = []

    // 10 visible cards + 2 far-offscreen cards
    for (let i = 0; i < 10; i += 1) {
      const el = makeMockCardEl(`vis-${i}`, { top: i * 30, bottom: i * 30 + 28, height: 28 })
      container.append(el)
      candidates.push({ cardId: `vis-${i}`, el })
    }
    for (let i = 0; i < 2; i += 1) {
      const el = makeMockCardEl(`off-${i}`, { top: 900 + i * 100, bottom: 980 + i * 100, height: 80 })
      container.append(el)
      candidates.push({ cardId: `off-${i}`, el })
    }

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })
    const res = ctrl.animateRemovedCards(container, candidates)

    assert.equal(res.animatedCount, CARD_EXIT_MAX_ANIMATED)
    assert.equal(res.skippedCount, 4, '2 excess visible + 2 offscreen cards must be removed immediately')
    assert.equal(container.children.length, CARD_EXIT_MAX_ANIMATED)
    assert.equal(timers.scheduled.size, CARD_EXIT_MAX_ANIMATED)
  })

  test('prefers-reduced-motion downgrades to 100ms fade with zero stagger', () => {
    const container = new MockContainer()
    const el1 = makeMockCardEl('r1')
    const el2 = makeMockCardEl('r2')
    container.append(el1)
    container.append(el2)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => true, timers: timers.adapter })
    ctrl.animateRemovedCards(container, [
      { cardId: 'r1', el: el1 },
      { cardId: 'r2', el: el2 }
    ])

    assert.equal(el1.style.transitionDelay, '')
    assert.equal(el2.style.transitionDelay, '')
    const waitTimes = [...timers.scheduled.values()].map((s) => s.ms)
    assert.deepEqual(waitTimes, [
      CARD_EXIT_REDUCED_DURATION_MS + CARD_EXIT_CLEANUP_BUFFER_MS,
      CARD_EXIT_REDUCED_DURATION_MS + CARD_EXIT_CLEANUP_BUFFER_MS
    ])
  })

  test('panel.ts & app.css wiring invariants enforce Emil craft (no scale(0), 180-200ms ease-out, reduced-motion 100ms)', () => {
    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')

    assert.ok(panelSrc.includes('createCardExitController()'))
    assert.ok(panelSrc.includes('shouldAnimateCardExit('))
    assert.ok(panelSrc.includes('cardExitController.cancelAll()'))
    assert.ok(panelSrc.includes('cardExitController.cancelCard('))
    assert.ok(panelSrc.includes('reconcileLiveDomOrder('))
    assert.ok(panelSrc.includes('transitionReviewListToEmpty('))

    const exitRule = cssSrc.match(/\.card\.is-card-exiting,\s*\.archived-item\.is-card-exiting\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(exitRule.includes('opacity: 0;'))
    assert.ok(exitRule.includes('transform: translateX(10px) scale(0.97);'))
    assert.ok(exitRule.includes('margin-bottom: -8px !important;'))
    assert.ok(exitRule.includes('var(--ease-out)'))
    assert.equal(exitRule.includes('scale(0)'), false, 'must never animate to scale(0)')

    const reducedIdx = cssSrc.lastIndexOf('@media (prefers-reduced-motion: reduce)')
    const reducedBlock = cssSrc.slice(reducedIdx)
    assert.ok(reducedBlock.includes('.card.is-card-exiting'))
    assert.ok(reducedBlock.includes('transform: none;'))
    assert.ok(reducedBlock.includes('opacity 100ms var(--ease-out)'))
  })

  test('virtual-list integration: viewport clipping separates mounted overscan from visible exits and guards height cache + fingerprint', () => {
    const itemsEl = new MockContainer({ top: 0, bottom: 2000, height: 2000 })
    const scrollViewport = new MockContainer({ top: 100, bottom: 500, height: 400 })
    const visibleCard = makeMockCardEl('v-vis', { top: 180, bottom: 280, height: 100 })
    const overscanCard = makeMockCardEl('v-over', { top: 700, bottom: 800, height: 100 })
    itemsEl.append(visibleCard)
    itemsEl.append(overscanCard)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })
    const res = ctrl.animateRemovedCards(
      itemsEl,
      [
        { cardId: 'v-vis', el: visibleCard },
        { cardId: 'v-over', el: overscanCard }
      ],
      { viewport: scrollViewport }
    )
    assert.deepEqual(res, { animatedCount: 1, skippedCount: 1 })
    assert.equal(ctrl.isExiting('v-vis'), true)
    assert.equal(ctrl.isExiting('v-over'), false)
    assert.equal(itemsEl.children.length, 1)

    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')
    assert.ok(panelSrc.includes('const optSig = `${boardOverlay.size()}:${cardExitController.activeCount()}`'))
    assert.ok(panelSrc.includes('if (cardExitController.isExitingElement(child)) continue'))
    assert.ok(panelSrc.includes('cardExitController.animateRemovedCards(session.itemsEl, removedCards, { viewport: reviewListEl })'))
    assert.ok(panelSrc.includes('allowExitAnimation: allowExitAnimation && reusingVirtualSession'))
    assert.ok(cssSrc.includes(".vlist-items[data-gap='6'] > .archived-item.is-card-exiting"))
  })

  test('anti-ghost guard: shouldElementAnimateExit blocks exit animation for same cardId or same sessionKey, and cancelSession detaches exiting ghosts', () => {
    const nextCardIds = new Set(['chat:bot-growth-1', 'chat:repo-2'])
    const nextSessionKeys = new Set(['bot-growth-1', 'repo-2'])

    // Same cardId still present (in-place update or duplicate DOM node) -> MUST NEVER play exit animation
    assert.equal(shouldElementAnimateExit('chat:bot-growth-1', 'bot-growth-1', nextCardIds, nextSessionKeys), false)
    // Different cardId (`item:99`) sharing the same sessionKey (`bot-growth-1`) -> MUST NEVER coexist with live card
    assert.equal(shouldElementAnimateExit('item:99', 'bot-growth-1', nextCardIds, nextSessionKeys), false)
    // Truly departed cardId & sessionKey -> allowed to play exit animation
    assert.equal(shouldElementAnimateExit('chat:old-3', 'old-3', nextCardIds, nextSessionKeys), true)
    assert.equal(shouldElementAnimateExit('', 'old-3', nextCardIds, nextSessionKeys), false)

    // Controller cancels exiting ghost by sessionKey when the same session re-enters under a different cardId
    const container = new MockContainer()
    const el1 = makeMockCardEl('item:99')
    const el2 = makeMockCardEl('chat:other-2')
    container.append(el1)
    container.append(el2)

    const timers = createFakeTimers()
    const ctrl = createCardExitController({ isReducedMotion: () => false, timers: timers.adapter })
    let allDoneCalls = 0
    ctrl.animateRemovedCards(
      container,
      [
        { cardId: 'item:99', sessionKey: 'bot-growth-1', el: el1 },
        { cardId: 'chat:other-2', sessionKey: 'other-2', el: el2 }
      ],
      { onAllDone: () => { allDoneCalls += 1 } }
    )
    assert.equal(ctrl.isExitingSession('bot-growth-1'), true)
    assert.equal(el1.attrs['data-exiting-session-key'], 'bot-growth-1')

    assert.equal(ctrl.cancelSession('bot-growth-1'), true)
    assert.equal(ctrl.isExitingSession('bot-growth-1'), false)
    assert.equal(ctrl.isExiting('item:99'), false)
    assert.equal(ctrl.isExitingSession('other-2'), true)
    assert.equal(container.children.length, 1)
    assert.equal(container.children[0], el2)

    timers.flushAll()
    assert.equal(container.children.length, 0)
    assert.equal(ctrl.activeCount(), 0)
    assert.equal(allDoneCalls, 1)

    // Wiring invariants across all 3 list reconcilers in panel.ts
    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const guardMatches = panelSrc.match(/shouldElementAnimateExit\(/g) ?? []
    assert.ok(guardMatches.length >= 3, 'all 3 list reconcilers must gate exits with shouldElementAnimateExit')
    const cancelSessionMatches = panelSrc.match(/cardExitController\.cancelSession\(/g) ?? []
    assert.ok(cancelSessionMatches.length >= 3, 'all 3 list reconcilers must cancel same-session exiting ghosts')
    assert.ok(
      panelSrc.includes('replaceChildInPlace(session.itemsEl, freshEl, existingEl)'),
      'paintVirtualWindow must replace updated cards in place'
    )
    assert.ok(
      panelSrc.includes('data-session-key="${esc(resolveCardSessionKey(card))}"'),
      'rendered cards must carry data-session-key for session-level deduplication'
    )
  })
})
