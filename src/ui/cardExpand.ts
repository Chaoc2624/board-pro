// Unified Q&A inline expansion engine for Board Pro cards:
// - Prompts collapse to at most 3 lines; replies collapse to at most 2 lines.
// - Inline `... 展开全部` / `... Expand` sits cleanly at the end of the final visible line
//   with zero dedicated footer row, zero double ellipses, zero clipped half-characters, and zero extra line wrap.
// - Clicking once expands both prompt and reply together; clicking Collapse sync-collapses both.
import { getLocale, t, type Locale } from '../i18n/index'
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
  locale: Locale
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
  btn.textContent = t('card.replyExpand', undefined, locale)
  tail.appendChild(btn)
  return tail
}

function applyBinaryTrimmedInlineExpand(
  el: HTMLElement,
  opts: {
    prefix: string
    rawText: string
    cardId: string
    maxHeightPx: number
    locale: Locale
  }
): void {
  const doc = el.ownerDocument
  el.textContent = ''
  let prefixNode: Text | null = null
  if (opts.prefix) {
    prefixNode = doc.createTextNode(opts.prefix)
    el.appendChild(prefixNode)
  }
  const bodyNode = doc.createTextNode('')
  const tailEl = createInlineTailElement(doc, opts.cardId, true, opts.locale)
  el.appendChild(bodyNode)
  el.appendChild(tailEl)

  const fitted = findFittingPrefix(opts.rawText, (candidate) => {
    bodyNode.nodeValue = candidate
    return el.scrollHeight <= opts.maxHeightPx
  })
  bodyNode.nodeValue = fitted
  // Ensure prefixNode stays referenced cleanly (no unused warning)
  if (prefixNode && !prefixNode.nodeValue) {
    prefixNode.nodeValue = opts.prefix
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
 */
export function layoutCardInlineExpands(
  root: HTMLElement,
  opts?: { force?: boolean; locale?: Locale }
): void {
  const locale = opts?.locale ?? getLocale()
  const cards = Array.from(root.querySelectorAll<HTMLElement>('article.card[data-card-id]'))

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

    const sig = `${width}:${locale}`
    if (!opts?.force && cardEl.dataset.inlineLayoutSig === sig) continue

    const cardId = cardEl.dataset.cardId || measureHost.dataset.cardId || ''

    // 1. Measure prompt natural overflow (> 3 lines or backend-truncated)
    let promptVisualOverflow = false
    let promptTruncated = false
    let promptLineHeight = 17
    let promptPrefix = ''
    let rawPrompt = ''
    if (promptEl) {
      promptPrefix = promptEl.dataset.prefix || ''
      rawPrompt = promptEl.dataset.rawText || ''
      promptTruncated = promptEl.dataset.truncated === '1'
      promptEl.classList.remove('is-clamped', 'is-inline-pending')
      promptEl.textContent = `${promptPrefix}${rawPrompt}`
      promptLineHeight = resolveLineHeightPx(promptEl, 17)
      const promptMaxHeight = promptLineHeight * PROMPT_COLLAPSED_MAX_LINES + 3
      promptVisualOverflow = promptEl.scrollHeight > promptMaxHeight
    }
    const promptOverflows = promptVisualOverflow || promptTruncated

    // 2. Measure reply natural overflow (> 2 lines or backend-truncated)
    let replyVisualOverflow = false
    let replyTruncated = false
    let replyLineHeight = 18
    let rawReply = ''
    if (replyEl) {
      rawReply = replyEl.dataset.rawText || ''
      replyTruncated = replyEl.dataset.truncated === '1'
      replyEl.classList.remove('is-pending')
      replyEl.textContent = rawReply
      replyLineHeight = resolveLineHeightPx(replyEl, 18)
      const replyMaxHeight = replyLineHeight * REPLY_COLLAPSED_MAX_LINES + 3
      replyVisualOverflow = replyEl.scrollHeight > replyMaxHeight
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
      if (plan.placement === 'prompt') {
        // Case C: no reply box, prompt > 3 lines -> inline `... 展开全部` at end of line 3
        const promptMaxHeight = promptLineHeight * PROMPT_COLLAPSED_MAX_LINES + 3
        applyBinaryTrimmedInlineExpand(promptEl, {
          prefix: promptPrefix,
          rawText: rawPrompt,
          cardId,
          maxHeightPx: promptMaxHeight,
          locale
        })
      } else if (promptVisualOverflow) {
        promptEl.textContent = `${promptPrefix}${rawPrompt}`
        promptEl.classList.add('is-clamped')
      } else if (promptTruncated) {
        const promptMaxHeight = promptLineHeight * PROMPT_COLLAPSED_MAX_LINES + 3
        promptEl.textContent = `${promptPrefix}${trimForEllipsisJoin(rawPrompt)}...`
        if (promptEl.scrollHeight > promptMaxHeight) {
          promptEl.textContent = `${promptPrefix}${rawPrompt}`
          promptEl.classList.add('is-clamped')
        }
      } else {
        promptEl.textContent = `${promptPrefix}${rawPrompt}`
      }
    }

    // 4. Apply reply layout
    if (replyEl) {
      const replyMaxHeight = replyLineHeight * REPLY_COLLAPSED_MAX_LINES + 3
      if (plan.placement === 'reply') {
        if (!plan.showEllipsisBeforeButton) {
          // Case B: prompt > 3 lines, reply itself fits -> append inline `展开全部` without misleading `...`.
          const doc = replyEl.ownerDocument
          replyEl.textContent = ''
          replyEl.appendChild(doc.createTextNode(rawReply))
          replyEl.appendChild(createInlineTailElement(doc, cardId, false, locale))
          // If adding the button pushed the 2-line reply onto line 3, trim a few trailing chars cleanly with `... `.
          if (replyEl.scrollHeight > replyMaxHeight) {
            applyBinaryTrimmedInlineExpand(replyEl, {
              prefix: '',
              rawText: rawReply,
              cardId,
              maxHeightPx: replyMaxHeight,
              locale
            })
          }
        } else {
          // Case A: reply truncated visually or by backend -> exact binary-trimmed inline `... 展开全部`
          applyBinaryTrimmedInlineExpand(replyEl, {
            prefix: '',
            rawText: rawReply,
            cardId,
            maxHeightPx: replyMaxHeight,
            locale
          })
        }
      } else {
        // Case D: short prompt + short reply -> clean plain text, no button
        replyEl.textContent = rawReply
      }
    }

    cardEl.dataset.inlineLayoutSig = sig
  }
}
