import type { BoardSearchCardHit, BoardSnapshot, ReviewCard } from '../protocol'
import { getLocale, localizeSentinelText, t, type Locale } from '../i18n/index'
import {
  findAllTextHighlightRanges,
  normalizeSearchText,
  renderHighlightedHtml,
  scoreTextMatch,
  searchBoardCards,
  tokenizeQuery,
  type SearchIndexLike
} from '../utteranceSearch'
import { esc, stripLegacyTitlePrefix } from './shared'

export const EMPTY_UTTERANCE_INDEX: SearchIndexLike = {
  getSessionUtterances: () => []
}

export function resolvePanelDisplayTitle(card: ReviewCard, locale: Locale = getLocale()): string {
  const rawTitle = stripLegacyTitlePrefix(card.title) || card.title
  return localizeSentinelText(rawTitle, locale) || t('common.untitledChat', undefined, locale)
}

export function buildLocalSearchHitMap(
  board: BoardSnapshot | null,
  query: string,
  workspaceFilter: string,
  locale: Locale = getLocale()
): Map<string, BoardSearchCardHit> {
  const out = new Map<string, BoardSearchCardHit>()
  const trimmed = query.trim()
  if (!board || !trimmed) return out
  const hits = searchBoardCards(board.cards, board.archivedCards ?? [], EMPTY_UTTERANCE_INDEX, trimmed, {
    workspaceFilter,
    includeArchived: true,
    resolveDisplayTitle: (card) => resolvePanelDisplayTitle(card, locale)
  })
  for (const hit of hits) {
    out.set(hit.cardId, hit)
  }
  return out
}

export function mergeSearchHitMaps(
  localHits: ReadonlyMap<string, BoardSearchCardHit>,
  remoteHits: ReadonlyMap<string, BoardSearchCardHit> | null
): Map<string, BoardSearchCardHit> {
  if (!remoteHits || remoteHits.size === 0) {
    return new Map(localHits)
  }
  const merged = new Map<string, BoardSearchCardHit>(remoteHits)
  for (const [id, localHit] of localHits.entries()) {
    if (!merged.has(id)) {
      merged.set(id, localHit)
    }
  }
  return merged
}

export function filterAndSortCardsBySearch(
  cards: readonly ReviewCard[],
  query: string,
  workspaceFilter: string,
  activeHits: ReadonlyMap<string, BoardSearchCardHit>
): ReviewCard[] {
  const wsFiltered =
    workspaceFilter === '__all__'
      ? [...cards]
      : cards.filter((c) => c.workspace === workspaceFilter || c.botName === workspaceFilter)

  if (!query.trim()) {
    return wsFiltered
  }

  const matched: Array<{ card: ReviewCard; score: number; index: number }> = []
  for (let i = 0; i < wsFiltered.length; i += 1) {
    const card = wsFiltered[i]
    const hit = activeHits.get(card.id)
    if (!hit) continue
    matched.push({ card, score: hit.score, index: i })
  }

  matched.sort((a, b) => b.score - a.score || a.index - b.index)
  return matched.map((m) => m.card)
}

export function renderHighlightedTitleText(
  displayTitle: string,
  query: string,
  hit?: BoardSearchCardHit | null
): string {
  const trimmed = query.trim()
  if (!trimmed) return esc(displayTitle)

  if (hit?.titleHighlights && hit.titleHighlights.length > 0) {
    const allInBounds = hit.titleHighlights.every((r) => r.start >= 0 && r.end <= displayTitle.length && r.end > r.start)
    if (allInBounds) {
      return renderHighlightedHtml(displayTitle, hit.titleHighlights)
    }
  }

  const rawNorm = normalizeSearchText(trimmed)
  const tokens = tokenizeQuery(trimmed)
  const match = scoreTextMatch(displayTitle, '', tokens, rawNorm)
  if (!match || match.highlights.length === 0) return esc(displayTitle)
  return renderHighlightedHtml(displayTitle, match.highlights)
}

export function renderHighlightedPlainText(text: string, query: string): string {
  if (!text) return ''
  const trimmed = query.trim()
  if (!trimmed) return esc(text)
  const ranges = findAllTextHighlightRanges(text, trimmed)
  if (ranges.length === 0) return esc(text)
  return renderHighlightedHtml(text, ranges)
}

function unescapeBasicHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export function highlightRenderedMarkdownHtml(renderedHtml: string, query: string): string {
  if (!renderedHtml) return ''
  const trimmed = query.trim()
  if (!trimmed) return renderedHtml
  const parts = renderedHtml.split(/(<[^>]+>)/g)
  let out = ''
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (!part) continue
    if (part.startsWith('<') && part.endsWith('>')) {
      out += part
      continue
    }
    const decoded = unescapeBasicHtmlEntities(part)
    const ranges = findAllTextHighlightRanges(decoded, trimmed)
    out += ranges.length > 0 ? renderHighlightedHtml(decoded, ranges) : part
  }
  return out
}

export function renderCardSearchSnippetRow(
  hit: BoardSearchCardHit | null | undefined,
  locale: Locale = getLocale()
): string {
  if (!hit || hit.utteranceHitCount <= 0 || !hit.bestUtterance || !hit.bestUtterance.text) {
    return ''
  }
  const badgeText =
    hit.utteranceHitCount > 1
      ? t('card.searchHit.multi', { count: hit.utteranceHitCount }, locale)
      : t('card.searchHit.single', undefined, locale)
  const snippetHtml = renderHighlightedHtml(hit.bestUtterance.text, hit.bestUtterance.highlights)
  return `<div class="card-search-hit" data-search-hit="1"><span class="card-search-hit-badge">${esc(badgeText)}</span><span class="card-search-hit-text" title="${esc(hit.bestUtterance.text)}">${snippetHtml}</span></div>`
}

export function buildSearchHitFingerprint(query: string, hit?: BoardSearchCardHit | null): string {
  const q = query.trim()
  if (!q) return ''
  if (!hit) return `${q}:0`
  const th = hit.titleHighlights?.map((r) => `${r.start}-${r.end}`).join(',') ?? ''
  const uh = hit.bestUtterance?.highlights.map((r) => `${r.start}-${r.end}`).join(',') ?? ''
  const ut = hit.bestUtterance?.text ?? ''
  return `${q}:${hit.score}:${hit.utteranceHitCount}:${th}:${uh}:${ut}`
}

export interface SearchClearEventLike {
  key?: string
  preventDefault?: () => void
}

export interface SearchInputLike {
  value: string
  focus: () => void
  addEventListener: (type: string, listener: (ev: SearchClearEventLike) => void) => void
}

export interface SearchClearButtonLike {
  hidden: boolean | string
  addEventListener: (type: string, listener: (ev: SearchClearEventLike) => void) => void
}

export interface SearchClearBinding {
  sync: () => void
  clear: () => void
}

export function bindSearchClearControl(
  input: SearchInputLike,
  clearBtn: SearchClearButtonLike | null,
  onValueChange: (value: string) => void
): SearchClearBinding {
  const sync = (): void => {
    if (clearBtn) {
      clearBtn.hidden = input.value.length === 0
    }
  }

  const emitChange = (): void => {
    sync()
    onValueChange(input.value)
  }

  const clear = (): void => {
    const hadValue = input.value.length > 0
    if (hadValue) {
      input.value = ''
    }
    sync()
    if (hadValue) {
      onValueChange('')
    }
    input.focus()
  }

  input.addEventListener('input', () => {
    emitChange()
  })

  input.addEventListener('search', () => {
    emitChange()
  })

  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && input.value.length > 0) {
      ev.preventDefault?.()
      clear()
    }
  })

  clearBtn?.addEventListener('mousedown', (ev) => {
    ev.preventDefault?.()
  })

  clearBtn?.addEventListener('click', () => {
    clear()
  })

  sync()
  return { sync, clear }
}
