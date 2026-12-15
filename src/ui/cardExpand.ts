// Unified Q&A inline expansion engine for Board Pro cards:
// - Prompts collapse to at most 3 lines; replies collapse to at most 2 lines.
// - Inline `... 展开全部` / `... Expand` sits cleanly at the end of the final visible line
//   with zero dedicated footer row, zero double ellipses, zero clipped half-characters, and zero extra line wrap.
// - Clicking once expands both prompt and reply together; clicking Collapse sync-collapses both.
import { getLocale, t, type Locale } from '../i18n/index'
import { findAllTextHighlightRanges } from '../utteranceSearch'
import { esc } from './shared'

export const PROMPT_COLLAPSED_MAX_LINES = 3
export const REPLY_COLLAPSED_MAX_LINES = 2

export interface CardInlineExpandInput {
  hasPrompt: boolean
  hasReply: boolean
  promptOverflows: boolean
  replyOverflows: boolean
  isExpanded: boolean
}

export type CardExpandButtonPlacement = 'none' | 'reply' | 'prompt'

export interface CardInlineExpandPlan {
  placement: CardExpandButtonPlacement
  showEllipsisBeforeButton: boolean
  clampPrompt: boolean
  clampReply: boolean
}

/**
 * Pure state/layout decision for the 4 collapsed overflow combinations plus expanded state:
 * - Expanded: unclamp both prompt & reply; place lightweight Collapse inline at reply end (or prompt end if no reply).
 * - Case A (reply overflows, regardless of prompt): reply gets inline `... Expand`, prompt stays <= 3 lines.
 * - Case B (prompt > 3 lines, reply fits): reply gets inline `Expand` WITHOUT misleading `...` (DOM pass still guards overflow).
 * - Case C (no reply box, prompt > 3 lines): prompt gets inline `... Expand` at line 3 end.
 * - Case D (neither overflows): no expand button, clean card.
 */
export function resolveCardInlineExpandPlan(input: CardInlineExpandInput): CardInlineExpandPlan {
  const { hasPrompt, hasReply, promptOverflows, replyOverflows, isExpanded } = input

  if (isExpanded) {
    return {
      placement: hasReply ? 'reply' : hasPrompt ? 'prompt' : 'none',
      showEllipsisBeforeButton: false,
      clampPrompt: false,
      clampReply: false
    }
  }

  if (hasReply) {
    if (replyOverflows) {
      return {
        placement: 'reply',
        showEllipsisBeforeButton: true,
        clampPrompt: hasPrompt,
        clampReply: true
      }
    }
    if (hasPrompt && promptOverflows) {
      return {
        placement: 'reply',
        showEllipsisBeforeButton: false,
        clampPrompt: true,
        clampReply: false
      }
    }
    return {
      placement: 'none',
      showEllipsisBeforeButton: false,
      clampPrompt: hasPrompt,
      clampReply: false
    }
  }

  if (hasPrompt && promptOverflows) {
    return {
      placement: 'prompt',
      showEllipsisBeforeButton: true,
      clampPrompt: true,
      clampReply: false
    }
  }

  return {
    placement: 'none',
    showEllipsisBeforeButton: false,
    clampPrompt: hasPrompt,
    clampReply: false
  }
}

/**
 * Strips trailing truncation ellipses (`...` / `…`) added by backend preview compactors
 * so rendering never produces double ellipses (`......` or `……...`).
 */
export function stripBackendTrailingEllipsis(text: string, isBackendTruncated: boolean): string {
  const s = (text || '').trim()
  if (!s) return ''
  if (!isBackendTruncated) return s
  return s.replace(/(?:\s*(?:\.{2,}|…+))+\s*$/, '').trimEnd()
}

/**
 * Trims trailing whitespace, ellipses/dots, and dangling half-punctuation right before `... `
 * so the inline ellipsis joins naturally and can NEVER form double ellipses.
 */
export function trimForEllipsisJoin(text: string): string {
  return (text || '')
    .replace(/[\s.…·,，、:：;；\-—–]+$/u, '')
    .trimEnd()
}

const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/

/**
 * Binary-searches the longest prefix of `text` (code-point safe) such that `fits(trimmedPrefix)` is true.
 * Optionally backs off to a nearby space when splitting a short ASCII word mid-token for cleaner English wrapping.
 */
export function findFittingPrefix(
  text: string,
  fits: (candidatePrefix: string) => boolean
): string {
  const chars = Array.from(text || '')
  if (chars.length === 0) return ''

  const fullCandidate = trimForEllipsisJoin(text)
  if (fits(fullCandidate)) return fullCandidate

  let lo = 0
  let hi = chars.length
  let best = 0

  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = trimForEllipsisJoin(chars.slice(0, mid).join(''))
    if (fits(candidate)) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  // Avoid slicing right through the middle of a short English word if a clean space break is nearby.
  if (best > 0 && best < chars.length && ASCII_WORD_CHAR_RE.test(chars[best - 1]) && ASCII_WORD_CHAR_RE.test(chars[best])) {
    let scan = best - 1
    while (scan > 0 && best - scan <= 10 && ASCII_WORD_CHAR_RE.test(chars[scan - 1])) {
      scan -= 1
    }
    if (scan > 0 && /\s/.test(chars[scan - 1])) {
      const wordSafe = trimForEllipsisJoin(chars.slice(0, scan).join(''))
      if (wordSafe && fits(wordSafe)) {
        return wordSafe
      }
    }
  }

  return trimForEllipsisJoin(chars.slice(0, best).join(''))
}

export interface InlineExpandButtonOptions {
  expanded: boolean
  withEllipsis?: boolean
  locale?: Locale
}

/**
 * Renders the inline expand/collapse control:
 * - Collapsed with ellipsis: `... 展开全部` / `... Expand` wrapped in a nowrap `.inline-expand-tail`
 * - Collapsed without ellipsis (Case B: prompt > 3 lines, reply untruncated): `展开全部` / `Expand`
 * - Expanded: lightweight inline `收起` / `Collapse`
 */
export function renderInlineExpandButton(cardId: string, opts: InlineExpandButtonOptions): string {
  const locale = opts.locale ?? getLocale()
  const idAttr = esc(cardId)
  if (opts.expanded) {
    const label = esc(t('card.replyCollapse', undefined, locale))
    return `<button class="inline-expand-btn is-collapse" type="button" data-action="toggle-detail" data-id="${idAttr}" aria-expanded="true">${label}</button>`
  }
  const label = esc(t('card.replyExpand', undefined, locale))
  const btn = `<button class="inline-expand-btn" type="button" data-action="toggle-detail" data-id="${idAttr}" aria-expanded="false">${label}</button>`
  if (opts.withEllipsis) {
    return `<span class="inline-expand-tail"><span class="inline-expand-ellipsis" aria-hidden="true">... </span>${btn}</span>`
  }
  return `<span class="inline-expand-tail is-no-ellipsis">${btn}</span>`
}

/**
 * Injects the lightweight Collapse button inline at the end of the last prose block (`</p>`, `</li>`, `</blockquote>`,
 * or heading `</div>`) in rendered Markdown HTML so expanded cards also avoid a bulky standalone footer bar.
 * Falls back to a tight right-aligned row when the final block is a fenced `<pre><code>` block.
 */
export function appendInlineCollapseButton(mdHtml: string, btnHtml: string): string {
  const html = (mdHtml || '').trim()
  if (!html) return `<div class="inline-collapse-row">${btnHtml}</div>`
  if (html.endsWith('</pre>')) {
    return `${html}<div class="inline-collapse-row">${btnHtml}</div>`
  }
  if (html.endsWith('</p>')) {
    return `${html.slice(0, -4)}${btnHtml}</p>`
  }
  if (html.endsWith('</blockquote>')) {
    return `${html.slice(0, -13)}${btnHtml}</blockquote>`
  }
  if (html.endsWith('</div>')) {
    return `${html.slice(0, -6)}${btnHtml}</div>`
  }
  // Ordered / unordered list: inject inside the final `<li>` (only when not directly closing a nested `</ul>`).
  const listMatch = html.match(/^(.*?)<\/li>(<\/(?:ul|ol)>)+$/s)
  if (listMatch && !listMatch[1].endsWith('</ul>') && !listMatch[1].endsWith('</ol>')) {
    return `${listMatch[1]}${btnHtml}</li>${html.slice(listMatch[1].length + 5)}`
  }
  return `${html}<div class="inline-collapse-row">${btnHtml}</div>`
}

const MAX_EXPAND_CACHE_ENTRIES = 600
const overflowMeasureCache = new Map<string, boolean>()
const fittedPrefixMeasureCache = new Map<string, string>()
const caseBOverflowMeasureCache = new Map<string, boolean>()
const truncatedPromptEllipsisOverflowCache = new Map<string, boolean>()

let cacheOverflowHits = 0
let cacheOverflowMisses = 0
let cacheFittedHits = 0
let cacheFittedMisses = 0

function lruGet<V>(cache: Map<string, V>, key: string): V | undefined {
  if (!cache.has(key)) return undefined
  const val = cache.get(key)!
  cache.delete(key)
  cache.set(key, val)
  return val
}

function lruSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_EXPAND_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export interface CardExpandCacheStats {
  overflowHits: number
  overflowMisses: number
  fittedHits: number
  fittedMisses: number
  overflowCacheSize: number
  fittedCacheSize: number
}

export function clearCardExpandMeasurementCache(): void {
  overflowMeasureCache.clear()
  fittedPrefixMeasureCache.clear()
  caseBOverflowMeasureCache.clear()
  truncatedPromptEllipsisOverflowCache.clear()
  cacheOverflowHits = 0
  cacheOverflowMisses = 0
  cacheFittedHits = 0
  cacheFittedMisses = 0
}

export function getCardExpandCacheStats(): CardExpandCacheStats {
  return {
    overflowHits: cacheOverflowHits,
    overflowMisses: cacheOverflowMisses,
    fittedHits: cacheFittedHits,
    fittedMisses: cacheFittedMisses,
    overflowCacheSize: overflowMeasureCache.size,
    fittedCacheSize: fittedPrefixMeasureCache.size
  }
}

function resolveLineHeightPx(el: HTMLElement, fallbackPx: number): number {
  try {
    const raw = window.getComputedStyle(el).lineHeight
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed > 4) return parsed
  } catch {
    // Non-DOM or computed style unavailable
  }
  return fallbackPx
}

function createInlineTailElement(
  doc: Document,
  cardId: string,
  withEllipsis: boolean,
  locale: Locale,
  expandLabel?: string
): HTMLSpanElement {
  const tail = doc.createElement('span')
  tail.className = withEllipsis ? 'inline-expand-tail' : 'inline-expand-tail is-no-ellipsis'
  if (withEllipsis) {
    const dots = doc.createElement('span')
    dots.className = 'inline-expand-ellipsis'
    dots.setAttribute('aria-hidden', 'true')
    dots.textContent = '... '
    tail.appendChild(dots)
  }
  const btn = doc.createElement('button')
  btn.className = 'inline-expand-btn'
  btn.type = 'button'
  btn.dataset.action = 'toggle-detail'
  btn.dataset.id = cardId
  btn.setAttribute('aria-expanded', 'false')
  btn.textContent = expandLabel ?? t('card.replyExpand', undefined, locale)
  tail.appendChild(btn)
  return tail
}

function appendHighlightedTextNodes(
  doc: Document,
  container: HTMLElement,
  text: string,
  searchQuery: string
): boolean {
  if (!text) return false
  const q = searchQuery.trim()
  if (!q) {
    container.appendChild(doc.createTextNode(text))
    return false
  }
  const ranges = findAllTextHighlightRanges(text, q)
  if (ranges.length === 0) {
    container.appendChild(doc.createTextNode(text))
    return false
  }
  let cursor = 0
  for (const r of ranges) {
    if (r.start > cursor) {
      container.appendChild(doc.createTextNode(text.slice(cursor, r.start)))
    }
    const mark = doc.createElement('mark')
    mark.className = 'search-hl'
    mark.textContent = text.slice(r.start, r.end)
    container.appendChild(mark)
    cursor = r.end
  }
  if (cursor < text.length) {
    container.appendChild(doc.createTextNode(text.slice(cursor)))
  }
  return true
}

function setElementTextWithHighlights(
  el: HTMLElement,
  prefix: string,
  body: string,
  searchQuery: string,
  suffix = ''
): void {
  const q = searchQuery.trim()
  if (!q) {
    el.textContent = `${prefix}${body}${suffix}`
    return
  }
  const doc = el.ownerDocument
  el.textContent = ''
  if (prefix) el.appendChild(doc.createTextNode(prefix))
  appendHighlightedTextNodes(doc, el, body, q)
  if (suffix) el.appendChild(doc.createTextNode(suffix))
}

function applyBinaryTrimmedInlineExpand(
  el: HTMLElement,
  opts: {
    kind: 'prompt' | 'reply'
    width: number
    lineHeightPx: number
    maxLines: number
    prefix: string
    rawText: string
    cardId: string
    maxHeightPx: number
    locale: Locale
    expandLabel: string
    searchQuery?: string
    bypassCache?: boolean
  }
): void {
  const doc = el.ownerDocument
  const q = (opts.searchQuery || '').trim()
  const cacheKey = `${opts.kind}|${opts.width}|${opts.lineHeightPx}|${opts.maxLines}|${opts.locale}|${opts.expandLabel}|${opts.prefix}|${opts.rawText}`
  const cachedFitted = opts.bypassCache ? undefined : lruGet(fittedPrefixMeasureCache, cacheKey)

  let fitted: string
  if (cachedFitted !== undefined) {
    cacheFittedHits += 1
    fitted = cachedFitted
  } else {
    cacheFittedMisses += 1
    el.textContent = ''
    if (opts.prefix) {
      el.appendChild(doc.createTextNode(opts.prefix))
    }
    const bodyNode = doc.createTextNode('')
    const tailEl = createInlineTailElement(doc, opts.cardId, true, opts.locale, opts.expandLabel)
    el.appendChild(bodyNode)
    el.appendChild(tailEl)

    fitted = findFittingPrefix(opts.rawText, (candidate) => {
      bodyNode.nodeValue = candidate
      return el.scrollHeight <= opts.maxHeightPx
    })
    bodyNode.nodeValue = fitted
    lruSet(fittedPrefixMeasureCache, cacheKey, fitted)
    if (!q) return
  }

  const renderFitted = (candidate: string): boolean => {
    el.textContent = ''
    if (opts.prefix) el.appendChild(doc.createTextNode(opts.prefix))
    const highlighted = appendHighlightedTextNodes(doc, el, candidate, q)
    el.appendChild(createInlineTailElement(doc, opts.cardId, true, opts.locale, opts.expandLabel))
    return highlighted
  }

  const hadHighlights = renderFitted(fitted)
  if (hadHighlights && el.scrollHeight > opts.maxHeightPx) {
    let trimmed = fitted
    for (let step = 0; step < 8 && trimmed.length > 1 && el.scrollHeight > opts.maxHeightPx; step += 1) {
      trimmed = trimForEllipsisJoin(trimmed.slice(0, -1))
      renderFitted(trimmed)
    }
  }
}

function pinCollapseButtonIfOverflowing(container: HTMLElement, scrollEl: HTMLElement | null): void {
  if (!scrollEl || scrollEl.clientHeight <= 0 || scrollEl.scrollHeight <= scrollEl.clientHeight + 2) {
    return
  }
  const hasPinned = Array.from(container.children).some(
    (child) => child.classList.contains('inline-collapse-row') && child.classList.contains('is-pinned')
  )
  if (hasPinned) {
    container.classList.add('has-scroll-collapse')
    return
  }
  const inlineCollapseBtn = scrollEl.querySelector<HTMLButtonElement>('button.inline-expand-btn.is-collapse')
  if (!inlineCollapseBtn) return
  const prevParent = inlineCollapseBtn.parentElement
  const row = container.ownerDocument.createElement('div')
  row.className = 'inline-collapse-row is-pinned'
  row.appendChild(inlineCollapseBtn)
  if (prevParent && prevParent !== scrollEl && prevParent.classList.contains('inline-collapse-row') && prevParent.childNodes.length === 0) {
    prevParent.remove()
  }
  container.classList.add('has-scroll-collapse')
  container.appendChild(row)
}

/**
 * Measures collapsed prompt (max 3 lines) and reply (max 2 lines) blocks on rendered cards
 * and performs exact DOM-measured binary-search inline truncation so `... 展开全部` never:
 * - creates a standalone bottom line
 * - renders double ellipses
 * - overlaps/clips characters
 * - wraps onto line N+1
 *
 * Uses bounded LRU measurement caches keyed by `(kind, width, lineHeight, maxLines, locale, buttonLabel, text)`
 * and shares per-batch computed line-height reads so repeat renders / tab switches / virtual scroll revisits
 * incur ZERO binary-search forced reflows.
 */
export function layoutCardInlineExpands(
  root: HTMLElement,
  opts?: { force?: boolean; locale?: Locale; cards?: readonly HTMLElement[] }
): void {
  const locale = opts?.locale ?? getLocale()
  const expandLabel = t('card.replyExpand', undefined, locale)
  const cards = opts?.cards ? Array.from(opts.cards) : Array.from(root.querySelectorAll<HTMLElement>('article.card[data-card-id]'))
  if (cards.length === 0) return

  let batchPromptLineHeight: number | null = null
  let batchReplyLineHeight: number | null = null
  const bypassCache = Boolean(opts?.force)

  for (const cardEl of cards) {
    // Keep Collapse pinned outside scroll viewports (zero character overlap) for both long replies and prompt-only cards.
    const expandedBox = cardEl.querySelector<HTMLElement>('.preview-box.is-expanded')
    if (expandedBox) {
      pinCollapseButtonIfOverflowing(expandedBox, expandedBox.querySelector<HTMLElement>('.preview-full'))
      continue
    }
    const expandedPromptBox = cardEl.querySelector<HTMLElement>('.card-prompt-expanded-box')
    if (expandedPromptBox) {
      pinCollapseButtonIfOverflowing(expandedPromptBox, expandedPromptBox.querySelector<HTMLElement>('.card-prompt.is-expanded'))
      continue
    }

    const promptEl = cardEl.querySelector<HTMLElement>('[data-inline-prompt="1"]')
    const replyEl = cardEl.querySelector<HTMLElement>('[data-inline-reply="1"]')
    if (!promptEl && !replyEl) continue

    const measureHost = replyEl ?? promptEl!
    const width = Math.round(measureHost.clientWidth)
    if (width <= 0) continue

    const promptQuery = (promptEl?.dataset?.searchQuery || '').trim()
    const replyQuery = (replyEl?.dataset?.searchQuery || '').trim()
    const sig = `${width}:${locale}:${promptQuery}\x1f${replyQuery}`
    if (!bypassCache && cardEl.dataset.inlineLayoutSig === sig) continue

    const cardId = cardEl.dataset.cardId || measureHost.dataset.cardId || ''

    // 1. Measure prompt natural overflow (> 3 lines or backend-truncated)
    let promptVisualOverflow = false
    let promptTruncated = false
    let promptLineHeight = 17
    let promptPrefix = ''
    let rawPrompt = ''
    let promptWidth = width
    if (promptEl) {
      promptPrefix = promptEl.dataset.prefix || ''
      rawPrompt = promptEl.dataset.rawText || ''
      promptTruncated = promptEl.dataset.truncated === '1'
      promptWidth = Math.round(promptEl.clientWidth) || width
      if (batchPromptLineHeight === null) {
        batchPromptLineHeight = resolveLineHeightPx(promptEl, 17)
      }
      promptLineHeight = batchPromptLineHeight
      const promptOverflowKey = `p|${promptWidth}|${promptLineHeight}|${PROMPT_COLLAPSED_MAX_LINES}|${promptPrefix}|${rawPrompt}`
      const cachedPromptOv = bypassCache ? undefined : lruGet(overflowMeasureCache, promptOverflowKey)
      if (cachedPromptOv !== undefined) {
        cacheOverflowHits += 1
        promptVisualOverflow = cachedPromptOv
        promptEl.classList.remove('is-clamped', 'is-inline-pending')
      } else {
        cacheOverflowMisses += 1
        promptEl.classList.remove('is-clamped', 'is-inline-pending')
        promptEl.textContent = `${promptPrefix}${rawPrompt}`
        const promptMaxHeight = promptLineHeight * PROMPT_COLLAPSED_MAX_LINES + 3
        promptVisualOverflow = promptEl.scrollHeight > promptMaxHeight
        lruSet(overflowMeasureCache, promptOverflowKey, promptVisualOverflow)
      }
    }
    const promptOverflows = promptVisualOverflow || promptTruncated

    // 2. Measure reply natural overflow (> 2 lines or backend-truncated)
    let replyVisualOverflow = false
    let replyTruncated = false
    let replyLineHeight = 18
    let rawReply = ''
    let replyWidth = width
    if (replyEl) {
      rawReply = replyEl.dataset.rawText || ''
      replyTruncated = replyEl.dataset.truncated === '1'
      replyWidth = Math.round(replyEl.clientWidth) || width
      if (batchReplyLineHeight === null) {
        batchReplyLineHeight = resolveLineHeightPx(replyEl, 18)
      }
      replyLineHeight = batchReplyLineHeight
      const replyOverflowKey = `r|${replyWidth}|${replyLineHeight}|${REPLY_COLLAPSED_MAX_LINES}||${rawReply}`
      const cachedReplyOv = bypassCache ? undefined : lruGet(overflowMeasureCache, replyOverflowKey)
      if (cachedReplyOv !== undefined) {
        cacheOverflowHits += 1
        replyVisualOverflow = cachedReplyOv
        replyEl.classList.remove('is-pending')
      } else {
        cacheOverflowMisses += 1
        replyEl.classList.remove('is-pending')
        replyEl.textContent = rawReply
        const replyMaxHeight = replyLineHeight * REPLY_COLLAPSED_MAX_LINES + 3
        replyVisualOverflow = replyEl.scrollHeight > replyMaxHeight
        lruSet(overflowMeasureCache, replyOverflowKey, replyVisualOverflow)
      }
    }
    const replyOverflows = replyVisualOverflow || replyTruncated

    const plan = resolveCardInlineExpandPlan({
      hasPrompt: Boolean(promptEl && rawPrompt),
      hasReply: Boolean(replyEl && rawReply),
      promptOverflows,
      replyOverflows,
      isExpanded: false
    })

    // 3. Apply prompt layout
    if (promptEl) {
      const promptMaxHeight = promptLineHeight * PROMPT_COLLAPSED_MAX_LINES + 3
      if (plan.placement === 'prompt') {
        // Case C: no reply box, prompt > 3 lines -> inline `... 展开全部` at end of line 3
        applyBinaryTrimmedInlineExpand(promptEl, {
          kind: 'prompt',
          width: promptWidth,
          lineHeightPx: promptLineHeight,
          maxLines: PROMPT_COLLAPSED_MAX_LINES,
          prefix: promptPrefix,
          rawText: rawPrompt,
          cardId,
          maxHeightPx: promptMaxHeight,
          locale,
          expandLabel,
          searchQuery: promptQuery,
          bypassCache
        })
      } else if (promptVisualOverflow) {
        setElementTextWithHighlights(promptEl, promptPrefix, rawPrompt, promptQuery)
        promptEl.classList.add('is-clamped')
      } else if (promptTruncated) {
        const truncEllipsisKey = `${promptWidth}|${promptLineHeight}|${promptPrefix}|${rawPrompt}`
        const cachedTruncOv = bypassCache ? undefined : lruGet(truncatedPromptEllipsisOverflowCache, truncEllipsisKey)
        if (cachedTruncOv === true) {
          setElementTextWithHighlights(promptEl, promptPrefix, rawPrompt, promptQuery)
          promptEl.classList.add('is-clamped')
        } else if (cachedTruncOv === false) {
          setElementTextWithHighlights(promptEl, promptPrefix, trimForEllipsisJoin(rawPrompt), promptQuery, '...')
        } else {
          promptEl.textContent = `${promptPrefix}${trimForEllipsisJoin(rawPrompt)}...`
          const ov = promptEl.scrollHeight > promptMaxHeight
          lruSet(truncatedPromptEllipsisOverflowCache, truncEllipsisKey, ov)
          if (ov) {
            setElementTextWithHighlights(promptEl, promptPrefix, rawPrompt, promptQuery)
            promptEl.classList.add('is-clamped')
          } else if (promptQuery) {
            setElementTextWithHighlights(promptEl, promptPrefix, trimForEllipsisJoin(rawPrompt), promptQuery, '...')
          }
        }
      } else {
        setElementTextWithHighlights(promptEl, promptPrefix, rawPrompt, promptQuery)
      }
    }

    // 4. Apply reply layout
    if (replyEl) {
      const replyMaxHeight = replyLineHeight * REPLY_COLLAPSED_MAX_LINES + 3
      if (plan.placement === 'reply') {
        if (!plan.showEllipsisBeforeButton) {
          // Case B: prompt > 3 lines, reply itself fits -> append inline `展开全部` without misleading `...`.
          const caseBKey = `${replyWidth}|${replyLineHeight}|${locale}|${expandLabel}|${rawReply}`
          const cachedCaseBOv = bypassCache ? undefined : lruGet(caseBOverflowMeasureCache, caseBKey)
          if (cachedCaseBOv === true) {
            applyBinaryTrimmedInlineExpand(replyEl, {
              kind: 'reply',
              width: replyWidth,
              lineHeightPx: replyLineHeight,
              maxLines: REPLY_COLLAPSED_MAX_LINES,
              prefix: '',
              rawText: rawReply,
              cardId,
              maxHeightPx: replyMaxHeight,
              locale,
              expandLabel,
              searchQuery: replyQuery,
              bypassCache
            })
          } else {
            const doc = replyEl.ownerDocument
            replyEl.textContent = ''
            appendHighlightedTextNodes(doc, replyEl, rawReply, replyQuery)
            replyEl.appendChild(createInlineTailElement(doc, cardId, false, locale, expandLabel))
            if (cachedCaseBOv === undefined || (replyQuery && replyEl.scrollHeight > replyMaxHeight)) {
              const overflows = replyEl.scrollHeight > replyMaxHeight
              if (cachedCaseBOv === undefined && !replyQuery) {
                lruSet(caseBOverflowMeasureCache, caseBKey, overflows)
              }
              if (overflows) {
                applyBinaryTrimmedInlineExpand(replyEl, {
                  kind: 'reply',
                  width: replyWidth,
                  lineHeightPx: replyLineHeight,
                  maxLines: REPLY_COLLAPSED_MAX_LINES,
                  prefix: '',
                  rawText: rawReply,
                  cardId,
                  maxHeightPx: replyMaxHeight,
                  locale,
                  expandLabel,
                  searchQuery: replyQuery,
                  bypassCache
                })
              }
            }
          }
        } else {
          // Case A: reply truncated visually or by backend -> exact binary-trimmed inline `... 展开全部`
          applyBinaryTrimmedInlineExpand(replyEl, {
            kind: 'reply',
            width: replyWidth,
            lineHeightPx: replyLineHeight,
            maxLines: REPLY_COLLAPSED_MAX_LINES,
            prefix: '',
            rawText: rawReply,
            cardId,
            maxHeightPx: replyMaxHeight,
            locale,
            expandLabel,
            searchQuery: replyQuery,
            bypassCache
          })
        }
      } else {
        // Case D: short prompt + short reply -> clean plain text, no button
        setElementTextWithHighlights(replyEl, '', rawReply, replyQuery)
      }
    }

    cardEl.dataset.inlineLayoutSig = sig
  }
}
