// In-place DOM patcher for Board Pro cards:
// - Keeps the outer `<article class="card">` shell strictly `===` identical across state updates
//   (task-step expand/collapse, subtask drawer toggle, inline detail expand, live-time refreshes)
//   so `:hover` borders/backgrounds, CSS sheen/dot animations, focus, and internal scroll positions
//   NEVER reset or flash white/gray on reflow.
// - Reuses unchanged child subtrees by stable semantic keys and preserves runtime-only state
//   (`--beam-delay`, live `[data-live-since]` text, focused input values).

const ELEMENT_NODE = 1
const TEXT_NODE = 3

const SLOT_CLASSES = [
  'card-meta',
  'card-meta-main',
  'card-tags',
  'card-head',
  'card-title',
  'task-steps-box',
  'task-steps-list',
  'preview-box',
  'preview-float-wrap',
  'preview-float-text',
  'card-prompt-row',
  'card-prompt-expanded-box',
  'card-prompt',
  'card-task-summary',
  'subtask-toggle-bar',
  'card-search-hit',
  'subtask-drawer',
  'subtask-block',
  'subtask-outer-trunk',
  'subtask-tree-top',
  'subtask-tree-line',
  'subtask-open-head',
  'subtask-current-badge',
  'cli-badge',
  'subtask-parent-eyebrow',
  'card-footer-actions',
  'decision-linked-session',
  'decision-linked-head',
  'decision-linked-preview',
  'btn-row',
  'reply-box',
  'reply-direct-bar',
  'option-list',
  'multi-submit-row',
  'pending-q-compact',
  'badge-running',
  'badge-warning',
  'card-current-badge',
  'card-child-current-badge',
  'archived-item-head',
  'archived-title',
  'archived-item-foot',
  'archived-item-actions'
] as const

const BEAM_DELAY_DECL_RE = /--beam-delay\s*:\s*[^;]+/i

function isElementNode(node: Node | null | undefined): node is HTMLElement {
  return Boolean(node && node.nodeType === ELEMENT_NODE)
}

function isExitingNode(node: Node): boolean {
  if (!isElementNode(node)) return false
  return Boolean(node.classList?.contains('is-card-exiting'))
}

function extractBeamDelayDecl(styleText: string | null | undefined): string {
  if (!styleText) return ''
  const match = styleText.match(BEAM_DELAY_DECL_RE)
  return match ? `${match[0].trim()};` : ''
}

function mergeStylePreservingBeamDelay(existingStyle: string | null, freshStyle: string | null): string | null {
  const preservedBeam = extractBeamDelayDecl(existingStyle)
  if (preservedBeam) {
    if (!freshStyle || !freshStyle.trim()) return preservedBeam
    if (BEAM_DELAY_DECL_RE.test(freshStyle)) {
      return freshStyle.replace(BEAM_DELAY_DECL_RE, preservedBeam.replace(/;$/, ''))
    }
    const cleanFresh = freshStyle.trim().replace(/;+$/, '')
    return `${cleanFresh}; ${preservedBeam}`
  }
  return freshStyle
}

/**
 * Synchronizes attributes from `freshEl` onto `existingEl` in place without touching unchanged attributes.
 * Preserves runtime-only `--beam-delay` CSS variable on `style` and removes stale `data-inline-layout-sig`
 * on root card elements so `layoutCardInlineExpands` re-measures after content edits.
 */
export function patchElementAttributesInPlace(
  existingEl: HTMLElement,
  freshEl: HTMLElement,
  opts?: { isCardRoot?: boolean }
): void {
  const existingAttrs = existingEl.attributes ? Array.from(existingEl.attributes) : []
  const freshAttrs = freshEl.attributes ? Array.from(freshEl.attributes) : []
  const freshNames = new Set<string>()

  const existingStyle = existingEl.getAttribute('style')
  const freshStyle = freshEl.getAttribute('style')
  const mergedStyle = mergeStylePreservingBeamDelay(existingStyle, freshStyle)

  for (const attr of freshAttrs) {
    freshNames.add(attr.name)
    if (attr.name === 'style') continue
    if (existingEl.getAttribute(attr.name) !== attr.value) {
      existingEl.setAttribute(attr.name, attr.value)
    }
  }

  for (const attr of existingAttrs) {
    if (attr.name === 'style') continue
    if (opts?.isCardRoot && attr.name === 'data-inline-layout-sig') {
      existingEl.removeAttribute(attr.name)
      continue
    }
    if (!freshNames.has(attr.name)) {
      existingEl.removeAttribute(attr.name)
    }
  }

  if (mergedStyle !== null) {
    if (existingStyle !== mergedStyle) {
      existingEl.setAttribute('style', mergedStyle)
    }
  } else if (existingStyle !== null) {
    existingEl.removeAttribute('style')
  }
}

function resolveBaseElementKey(el: HTMLElement): string {
  const tag = (el.tagName || '').toUpperCase()
  const cardId = el.getAttribute('data-card-id')
  if (cardId) return `card:${tag}:${cardId}`

  const drawerId = el.getAttribute('data-subtask-drawer')
  if (drawerId) return `drawer:${tag}:${drawerId}`

  const subtaskDetailId = el.getAttribute('data-subtask-detail')
  if (subtaskDetailId) return `subdetail:${tag}:${subtaskDetailId}`

  const subtaskOpenId = el.getAttribute('data-subtask-open')
  if (subtaskOpenId) return `subopen:${tag}:${subtaskOpenId}`

  const replyInputId = el.getAttribute('data-reply-input')
  if (replyInputId) return `replyin:${tag}:${replyInputId}`

  const renameInputId = el.getAttribute('data-rename-input')
  if (renameInputId) return `renamein:${tag}:${renameInputId}`

  if (el.getAttribute('data-subtask-row') === '1' && typeof el.querySelector === 'function') {
    const openEl = el.querySelector('[data-subtask-open]')
    const openId = openEl?.getAttribute('data-subtask-open')
    if (openId) return `subrow:${tag}:${openId}`
  }

  const action = el.getAttribute('data-action')
  if (action) {
    const id = el.getAttribute('data-id') || ''
    const qIdx = el.getAttribute('data-q-idx') || ''
    const oIdx = el.getAttribute('data-o-idx') || ''
    const mode = el.getAttribute('data-mode') || ''
    const agent = el.getAttribute('data-agent') || ''
    const model = el.getAttribute('data-model') || ''
    const effort = el.getAttribute('data-effort') || ''
    return `act:${tag}:${action}:${id}:${qIdx}:${oIdx}:${mode}:${agent}:${model}:${effort}`
  }

  const liveSince = el.getAttribute('data-live-since')
  if (liveSince) {
    const cls = el.getAttribute('class') || ''
    return `live:${tag}:${cls}:${liveSince}`
  }

  if (el.classList) {
    for (const slot of SLOT_CLASSES) {
      if (el.classList.contains(slot)) {
        return `slot:${tag}:${slot}`
      }
    }
  }

  return `tag:${tag}`
}

function buildKeyedElementMap(parent: HTMLElement): Map<string, HTMLElement> {
  const counts = new Map<string, number>()
  const map = new Map<string, HTMLElement>()
  for (const child of Array.from(parent.childNodes)) {
    if (!isElementNode(child) || isExitingNode(child)) continue
    const base = resolveBaseElementKey(child)
    const idx = counts.get(base) ?? 0
    counts.set(base, idx + 1)
    map.set(`${base}#${idx}`, child)
  }
  return map
}

function containsDynamicOrFormDescendant(el: HTMLElement): boolean {
  const tag = (el.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.getAttribute('data-live-since')) return true
  if (typeof el.querySelector === 'function') {
    if (el.querySelector('input, textarea, select, [data-live-since]')) return true
  }
  return false
}

function canSkipIdenticalElement(existingEl: HTMLElement, freshEl: HTMLElement): boolean {
  if (typeof existingEl.outerHTML !== 'string' || typeof freshEl.outerHTML !== 'string') {
    return false
  }
  if (existingEl.outerHTML !== freshEl.outerHTML) return false
  if (containsDynamicOrFormDescendant(existingEl)) return false
  return true
}

function isFocusedElement(el: HTMLElement): boolean {
  const doc = el.ownerDocument
  return Boolean(doc && doc.activeElement === el)
}

function syncFormControlState(existingEl: HTMLElement, freshEl: HTMLElement): void {
  const tag = (existingEl.tagName || '').toUpperCase()
  if (tag === 'INPUT') {
    const ex = existingEl as HTMLInputElement
    const fr = freshEl as HTMLInputElement
    if (!isFocusedElement(existingEl)) {
      if (ex.value !== fr.value) ex.value = fr.value
      if (ex.checked !== fr.checked) ex.checked = fr.checked
    }
  } else if (tag === 'TEXTAREA') {
    const ex = existingEl as HTMLTextAreaElement
    const fr = freshEl as HTMLTextAreaElement
    if (!isFocusedElement(existingEl) && ex.value !== fr.value) {
      ex.value = fr.value
    }
  } else if (tag === 'SELECT') {
    const ex = existingEl as HTMLSelectElement
    const fr = freshEl as HTMLSelectElement
    if (!isFocusedElement(existingEl) && ex.value !== fr.value) {
      ex.value = fr.value
    }
  }
}

function isEmptyLiveSincePlaceholder(existingEl: HTMLElement, freshEl: HTMLElement): boolean {
  const freshSince = freshEl.getAttribute('data-live-since')
  if (!freshSince) return false
  if (existingEl.getAttribute('data-live-since') !== freshSince) return false
  return freshEl.childNodes.length === 0
}

function patchChildNodesInPlace(existingParent: HTMLElement, freshParent: HTMLElement): void {
  const existingByKey = buildKeyedElementMap(existingParent)
  const freshKeyCounts = new Map<string, number>()
  const freshChildren = Array.from(freshParent.childNodes)
  const keptNodes = new Set<Node>()

  let cursor: Node | null = existingParent.firstChild
  const advancePastExiting = (): void => {
    while (cursor && isExitingNode(cursor)) {
      cursor = cursor.nextSibling
    }
  }

  for (const freshChild of freshChildren) {
    advancePastExiting()

    if (isElementNode(freshChild)) {
      const base = resolveBaseElementKey(freshChild)
      const idx = freshKeyCounts.get(base) ?? 0
      freshKeyCounts.set(base, idx + 1)
      const key = `${base}#${idx}`
      const matched = existingByKey.get(key)

      if (matched && matched.tagName === freshChild.tagName) {
        existingByKey.delete(key)
        keptNodes.add(matched)
        if (!canSkipIdenticalElement(matched, freshChild)) {
          patchElementInPlace(matched, freshChild, false)
        }
        if (cursor === matched) {
          cursor = matched.nextSibling
        } else {
          existingParent.insertBefore(matched, cursor)
        }
        continue
      }

      keptNodes.add(freshChild)
      existingParent.insertBefore(freshChild, cursor)
      continue
    }

    if (freshChild.nodeType === TEXT_NODE) {
      if (cursor && cursor.nodeType === TEXT_NODE && !keptNodes.has(cursor)) {
        const nextVal = freshChild.nodeValue ?? ''
        if (cursor.nodeValue !== nextVal) {
          cursor.nodeValue = nextVal
        }
        keptNodes.add(cursor)
        cursor = cursor.nextSibling
        continue
      }
      keptNodes.add(freshChild)
      existingParent.insertBefore(freshChild, cursor)
      continue
    }

    keptNodes.add(freshChild)
    existingParent.insertBefore(freshChild, cursor)
  }

  for (const child of Array.from(existingParent.childNodes)) {
    if (keptNodes.has(child) || isExitingNode(child)) continue
    existingParent.removeChild(child)
  }
}

function patchElementInPlace(existingEl: HTMLElement, freshEl: HTMLElement, isCardRoot: boolean): void {
  if (isEmptyLiveSincePlaceholder(existingEl, freshEl)) {
    // Keep live-updated elapsed text & title intact so working durations never blink empty.
    const existingTitle = existingEl.getAttribute('title')
    patchElementAttributesInPlace(existingEl, freshEl, { isCardRoot })
    if (existingTitle && !freshEl.getAttribute('title')) {
      existingEl.setAttribute('title', existingTitle)
    }
    return
  }

  patchElementAttributesInPlace(existingEl, freshEl, { isCardRoot })
  syncFormControlState(existingEl, freshEl)

  const tag = (existingEl.tagName || '').toUpperCase()
  if (tag === 'TEXTAREA' && isFocusedElement(existingEl)) {
    return
  }

  patchChildNodesInPlace(existingEl, freshEl)
}

function supportsInPlaceDomPatch(el: HTMLElement | null | undefined): boolean {
  if (!el) return false
  return Boolean(
    el.childNodes &&
      typeof el.getAttribute === 'function' &&
      typeof el.setAttribute === 'function' &&
      typeof el.removeAttribute === 'function' &&
      typeof el.insertBefore === 'function' &&
      typeof el.removeChild === 'function'
  )
}

/**
 * Patches an existing card element in place using a freshly parsed target card element.
 * Returns `true` when `existingEl` was updated in place (strictly preserving outer `<article>` identity);
 * returns `false` only when tag names differ or the DOM host lacks full node APIs so caller falls back to node replacement.
 */
export function patchCardElementInPlace(existingEl: HTMLElement, freshEl: HTMLElement): boolean {
  if (!supportsInPlaceDomPatch(existingEl) || !supportsInPlaceDomPatch(freshEl)) return false
  if ((existingEl.tagName || '').toUpperCase() !== (freshEl.tagName || '').toUpperCase()) {
    return false
  }
  patchElementInPlace(existingEl, freshEl, true)
  return true
}

export interface ReconcileCardOptions {
  cache: WeakMap<HTMLElement, string>
  parseHtml: (html: string) => HTMLElement
  replaceInPlace: (parent: HTMLElement, fresh: HTMLElement, existing: HTMLElement) => void
}

export interface ReconcileCardResult {
  el: HTMLElement
  /** True only when `nextHtml` differed from the cached HTML for `existingEl`. */
  changed: boolean
  /** True only when a brand-new root element was mounted (first insert or tag change). */
  mountedFresh: boolean
}

/**
 * Unified card reconciliation primitive used by all card list renderers:
 * 1. Exact HTML cache hit -> zero DOM writes, strictly preserves `existingEl` (`===`).
 * 2. HTML changed & same tag -> patches `existingEl` in place, strictly preserving outer `<article>` (`===`).
 * 3. First mount or tag change -> mounts `freshEl` (replacing in place if attached).
 */
export function reconcileCardNodeInPlace(
  parent: HTMLElement,
  existingEl: HTMLElement | undefined,
  nextHtml: string,
  opts: ReconcileCardOptions
): ReconcileCardResult {
  if (existingEl && opts.cache.get(existingEl) === nextHtml) {
    return { el: existingEl, changed: false, mountedFresh: false }
  }

  const freshEl = opts.parseHtml(nextHtml)
  if (existingEl && existingEl.parentElement === parent) {
    if (patchCardElementInPlace(existingEl, freshEl)) {
      opts.cache.set(existingEl, nextHtml)
      return { el: existingEl, changed: true, mountedFresh: false }
    }
    opts.cache.set(freshEl, nextHtml)
    opts.replaceInPlace(parent, freshEl, existingEl)
    return { el: freshEl, changed: true, mountedFresh: true }
  }

  opts.cache.set(freshEl, nextHtml)
  return { el: freshEl, changed: true, mountedFresh: true }
}
