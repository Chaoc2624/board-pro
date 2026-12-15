import type {
  BoardSearchCardHit,
  HighlightRange,
  IndexedUtterance,
  ReviewCard,
  SearchMatchSource,
  SearchUtteranceSnippet
} from './protocol'

export interface FuzzyFieldMatch {
  score: number
  kind: 'exact' | 'substring' | 'tokens' | 'subsequence'
  highlights: HighlightRange[]
}

export interface SearchIndexLike {
  getSessionUtterances(bareSessionId: string): readonly IndexedUtterance[]
}

export interface SearchBoardCardsOptions {
  workspaceFilter?: string
  includeArchived?: boolean
  resolveDisplayTitle?: (card: ReviewCard) => string
}

const LEGACY_TITLE_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_PREFIX_RE = /^\d{4}\s*[|｜]\s*/

const BOUNDARY_CHAR_RE = /[\s\-_/:.,，。、()（）\[\]【】'"`~!?！？;；|｜]/
const ASCII_TYPO_TOKEN_RE = /^[a-z0-9]{4,}$/
const ASCII_WORD_RE = /[a-z0-9]+/g

const TITLE_WEIGHT = 1.35
const UTTERANCE_WEIGHT = 1.0
const META_WEIGHT = 0.75
const MAX_MULTI_UTTERANCE_BONUS = 15
const MULTI_UTTERANCE_STEP = 3
const SUBSEQUENCE_MAX_SPAN_RATIO = 3.5
const MAX_SUBSEQUENCE_STARTS = 32
const MAX_SUBSTRING_HIGHLIGHTS = 6
const SNIPPET_LEADING_VISUAL_UNITS = 16

function charVisualUnits(code: number): number {
  return code <= 0x024f ? 1 : 2
}

export function measureVisualUnits(text: string): number {
  let units = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
      units += 2
      i += 1
      continue
    }
    units += charVisualUnits(code)
  }
  return units
}

export function normalizeBareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
    .toLowerCase()
}

function stripLegacyPrefix(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_TITLE_PREFIX_RE, '').trim()
  s = s.replace(LEGACY_DATE_PREFIX_RE, '').trim()
  return s
}

function normalizeCharCode(code: number): string {
  if (code === 0x3000) return ' '
  if (code >= 0xff01 && code <= 0xff5e) {
    const half = code - 0xfee0
    return half >= 0x41 && half <= 0x5a ? String.fromCharCode(half + 32) : String.fromCharCode(half)
  }
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCharCode(code + 32)
  }
  if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20 || code === 0x00a0) {
    return ' '
  }
  const ch = String.fromCharCode(code)
  const lower = ch.toLowerCase()
  return lower.length === 1 ? lower : ch
}

export function normalizeSearchText(raw: string): string {
  if (!raw) return ''
  let out = ''
  let prevSpace = true
  for (let i = 0; i < raw.length; i += 1) {
    const mapped = normalizeCharCode(raw.charCodeAt(i))
    if (mapped === ' ' || /\s/.test(mapped)) {
      if (!prevSpace) {
        out += ' '
        prevSpace = true
      }
    } else {
      out += mapped
      prevSpace = false
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out
}

interface NormalizedWithMap {
  norm: string
  map: number[]
}

function normalizeWithIndexMap(raw: string): NormalizedWithMap {
  if (!raw) return { norm: '', map: [] }
  let norm = ''
  const map: number[] = []
  let prevSpace = true
  for (let i = 0; i < raw.length; i += 1) {
    const mapped = normalizeCharCode(raw.charCodeAt(i))
    if (mapped === ' ' || /\s/.test(mapped)) {
      if (!prevSpace) {
        norm += ' '
        map.push(i)
        prevSpace = true
      }
    } else {
      norm += mapped
      map.push(i)
      prevSpace = false
    }
  }
  if (norm.endsWith(' ')) {
    norm = norm.slice(0, -1)
    map.pop()
  }
  return { norm, map }
}

export function tokenizeQuery(rawQuery: string): string[] {
  const norm = normalizeSearchText(rawQuery)
  if (!norm) return []
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of norm.split(' ')) {
    if (!part || seen.has(part)) continue
    seen.add(part)
    tokens.push(part)
  }
  return tokens
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

export function mergeHighlightRanges(ranges: readonly HighlightRange[], textLen: number): HighlightRange[] {
  if (ranges.length === 0 || textLen <= 0) return []
  const cleaned: HighlightRange[] = []
  for (const r of ranges) {
    const start = Math.max(0, Math.min(textLen, Math.floor(r.start)))
    const end = Math.max(0, Math.min(textLen, Math.floor(r.end)))
    if (end > start) cleaned.push({ start, end })
  }
  if (cleaned.length === 0) return []
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: HighlightRange[] = [cleaned[0]]
  for (let i = 1; i < cleaned.length; i += 1) {
    const prev = merged[merged.length - 1]
    const cur = cleaned[i]
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end
    } else {
      merged.push({ start: cur.start, end: cur.end })
    }
  }
  return merged
}

function mapNormRangesToText(
  normRanges: readonly HighlightRange[],
  text: string,
  map: readonly number[] | null
): HighlightRange[] {
  if (normRanges.length === 0) return []
  if (!map) {
    return mergeHighlightRanges(normRanges, text.length)
  }
  const mapped: HighlightRange[] = []
  for (const r of normRanges) {
    if (r.start < 0 || r.end <= r.start || r.start >= map.length) continue
    const lastIdx = Math.min(r.end - 1, map.length - 1)
    let start = map[r.start]
    let end = map[lastIdx] + 1
    if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      end += 1
    }
    mapped.push({ start, end })
  }
  return mergeHighlightRanges(mapped, text.length)
}

function isWordOrLineStart(norm: string, idx: number): boolean {
  if (idx <= 0) return true
  return BOUNDARY_CHAR_RE.test(norm[idx - 1])
}

function findSubstringOccurrences(norm: string, needle: string, maxHits = MAX_SUBSTRING_HIGHLIGHTS): number[] {
  if (!needle) return []
  const hits: number[] = []
  let from = 0
  while (hits.length < maxHits) {
    const idx = norm.indexOf(needle, from)
    if (idx < 0) break
    hits.push(idx)
    from = idx + needle.length
  }
  return hits
}

interface SubsequenceMatch {
  score: number
  ranges: HighlightRange[]
}

function matchCompactSubsequence(norm: string, pattern: string): SubsequenceMatch | null {
  const compact = pattern.replace(/\s+/g, '')
  if (compact.length < 2 || norm.length < compact.length) return null
  const maxSpan = Math.floor(compact.length * SUBSEQUENCE_MAX_SPAN_RATIO)
  if (maxSpan < compact.length) return null

  const firstChar = compact[0]
  let bestPositions: number[] | null = null
  let bestSpan = Infinity
  let bestRuns = Infinity

  let searchFrom = 0
  let attempts = 0
  while (attempts < MAX_SUBSEQUENCE_STARTS) {
    const startIdx = norm.indexOf(firstChar, searchFrom)
    if (startIdx < 0) break
    attempts += 1
    searchFrom = startIdx + 1

    const positions: number[] = [startIdx]
    let cursor = startIdx + 1
    let ok = true
    const maxEnd = Math.min(norm.length - 1, startIdx + maxSpan - 1)
    for (let pi = 1; pi < compact.length; pi += 1) {
      const ch = compact[pi]
      const found = norm.indexOf(ch, cursor)
      if (found < 0 || found > maxEnd) {
        ok = false
        break
      }
      positions.push(found)
      cursor = found + 1
    }
    if (!ok) continue

    const span = positions[positions.length - 1] - positions[0] + 1
    let runs = 1
    for (let i = 1; i < positions.length; i += 1) {
      if (positions[i] !== positions[i - 1] + 1) runs += 1
    }
    if (span < bestSpan || (span === bestSpan && runs < bestRuns)) {
      bestSpan = span
      bestRuns = runs
      bestPositions = positions
      if (bestSpan === compact.length) break
    }
  }

  if (!bestPositions) return null
  const density = compact.length / bestSpan
  const contiguity = compact.length > 1 ? 1 - (bestRuns - 1) / (compact.length - 1) : 1
  const score = Math.round(45 + 23 * (0.6 * density + 0.4 * contiguity))

  const ranges: HighlightRange[] = []
  let rStart = bestPositions[0]
  let rEnd = bestPositions[0] + 1
  for (let i = 1; i < bestPositions.length; i += 1) {
    if (bestPositions[i] === rEnd) {
      rEnd += 1
    } else {
      ranges.push({ start: rStart, end: rEnd })
      rStart = bestPositions[i]
      rEnd = bestPositions[i] + 1
    }
  }
  ranges.push({ start: rStart, end: rEnd })
  return { score: Math.max(45, Math.min(68, score)), ranges }
}

/** Checks Damerau-Levenshtein distance <= 1 (single insert/delete/replace or adjacent transposition). */
export function isEditDistanceOne(a: string, b: string): boolean {
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1) return false
  if (a === b) return true

  if (la === lb) {
    let diffIdx = -1
    for (let i = 0; i < la; i += 1) {
      if (a.charCodeAt(i) !== b.charCodeAt(i)) {
        if (diffIdx === -1) {
          diffIdx = i
        } else if (
          i === diffIdx + 1 &&
          a.charCodeAt(diffIdx) === b.charCodeAt(i) &&
          a.charCodeAt(i) === b.charCodeAt(diffIdx)
        ) {
          for (let j = i + 1; j < la; j += 1) {
            if (a.charCodeAt(j) !== b.charCodeAt(j)) return false
          }
          return true
        } else {
          return false
        }
      }
    }
    return diffIdx !== -1
  }

  const shorter = la < lb ? a : b
  const longer = la < lb ? b : a
  let i = 0
  let j = 0
  let skipped = false
  while (i < shorter.length && j < longer.length) {
    if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
      i += 1
      j += 1
    } else if (!skipped) {
      skipped = true
      j += 1
    } else {
      return false
    }
  }
  return true
}

function matchAsciiTypoToken(norm: string, token: string): HighlightRange | null {
  if (!ASCII_TYPO_TOKEN_RE.test(token)) return null
  ASCII_WORD_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ASCII_WORD_RE.exec(norm)) !== null) {
    const word = m[0]
    if (Math.abs(word.length - token.length) > 1) continue
    if (isEditDistanceOne(token, word)) {
      return { start: m.index, end: m.index + word.length }
    }
  }
  return null
}

function matchSingleTokenInNorm(norm: string, token: string): { score: number; kind: FuzzyFieldMatch['kind']; ranges: HighlightRange[] } | null {
  const hits = findSubstringOccurrences(norm, token)
  if (hits.length > 0) {
    const bonus = isWordOrLineStart(norm, hits[0]) ? 15 : 0
    return {
      score: 100 + bonus,
      kind: norm === token ? 'exact' : 'substring',
      ranges: hits.map((idx) => ({ start: idx, end: idx + token.length }))
    }
  }
  const sub = token.length >= 2 ? matchCompactSubsequence(norm, token) : null
  const typo = matchAsciiTypoToken(norm, token)
  if (typo && (!sub || 55 >= sub.score)) {
    return { score: 55, kind: 'subsequence', ranges: [typo] }
  }
  if (sub) {
    return { score: sub.score, kind: 'subsequence', ranges: sub.ranges }
  }
  return null
}

export function scoreTextMatch(
  text: string,
  normText: string,
  tokens: readonly string[],
  rawNormQuery: string
): FuzzyFieldMatch | null {
  if (!text || !rawNormQuery || tokens.length === 0) return null
  const fastNorm = normText || normalizeSearchText(text)
  if (!fastNorm) return null

  const resolveMap = (): { norm: string; map: number[] | null } => {
    if (fastNorm.length === text.length && normalizeSearchText(text) === fastNorm) {
      return { norm: fastNorm, map: null }
    }
    return normalizeWithIndexMap(text)
  }

  const exactHits = findSubstringOccurrences(fastNorm, rawNormQuery)
  if (exactHits.length > 0) {
    const { norm, map } = resolveMap()
    const mappedHits = norm === fastNorm ? exactHits : findSubstringOccurrences(norm, rawNormQuery)
    const first = mappedHits[0] ?? 0
    const isExact = norm === rawNormQuery
    const bonus = isWordOrLineStart(norm, first) ? 15 : 0
    return {
      score: 100 + bonus + (isExact ? 5 : 0),
      kind: isExact ? 'exact' : 'substring',
      highlights: mapNormRangesToText(
        mappedHits.map((idx) => ({ start: idx, end: idx + rawNormQuery.length })),
        text,
        map
      )
    }
  }

  if (tokens.length >= 2) {
    let allSub = true
    for (const tok of tokens) {
      if (fastNorm.indexOf(tok) < 0) {
        allSub = false
        break
      }
    }
    if (allSub) {
      const { norm, map } = resolveMap()
      const ranges: HighlightRange[] = []
      let minPos = Infinity
      let maxPos = 0
      for (const tok of tokens) {
        const hits = findSubstringOccurrences(norm, tok, 3)
        if (hits.length > 0) {
          if (hits[0] < minPos) minPos = hits[0]
          if (hits[0] + tok.length > maxPos) maxPos = hits[0] + tok.length
        }
        for (const h of hits) {
          ranges.push({ start: h, end: h + tok.length })
        }
      }
      const totalTokLen = tokens.reduce((acc, tk) => acc + tk.length, 0)
      const span = Math.max(totalTokLen, maxPos - minPos)
      const proximityBonus = Math.round(8 * Math.min(1, totalTokLen / span))
      return {
        score: 82 + proximityBonus,
        kind: 'tokens',
        highlights: mapNormRangesToText(ranges, text, map)
      }
    }

    const tokenMatches: Array<{ score: number; ranges: HighlightRange[] }> = []
    let allFuzzy = true
    for (const tok of tokens) {
      const m = matchSingleTokenInNorm(fastNorm, tok)
      if (!m) {
        allFuzzy = false
        break
      }
      tokenMatches.push({ score: m.score, ranges: m.ranges })
    }
    if (allFuzzy) {
      const { norm, map } = resolveMap()
      const ranges: HighlightRange[] = []
      let scoreSum = 0
      for (const tok of tokens) {
        const m = norm === fastNorm ? matchSingleTokenInNorm(fastNorm, tok) : matchSingleTokenInNorm(norm, tok)
        if (!m) return null
        scoreSum += m.score
        ranges.push(...m.ranges)
      }
      const avg = scoreSum / tokens.length
      return {
        score: Math.min(78, Math.round(avg * 0.78)),
        kind: 'subsequence',
        highlights: mapNormRangesToText(ranges, text, map)
      }
    }
    return null
  }

  const singleTok = tokens[0]
  const fastSub = singleTok.length >= 2 ? matchCompactSubsequence(fastNorm, singleTok) : null
  const fastTypo = matchAsciiTypoToken(fastNorm, singleTok)
  if (fastTypo && (!fastSub || 55 >= fastSub.score)) {
    const { norm, map } = resolveMap()
    const resolved = norm === fastNorm ? fastTypo : matchAsciiTypoToken(norm, singleTok)
    if (resolved) {
      return {
        score: 55,
        kind: 'subsequence',
        highlights: mapNormRangesToText([resolved], text, map)
      }
    }
  }
  if (fastSub) {
    const { norm, map } = resolveMap()
    const resolved = norm === fastNorm ? fastSub : matchCompactSubsequence(norm, singleTok)
    if (resolved) {
      return {
        score: resolved.score,
        kind: 'subsequence',
        highlights: mapNormRangesToText(resolved.ranges, text, map)
      }
    }
  }

  return null
}

export function findAllTextHighlightRanges(
  text: string,
  query: string,
  maxHitsPerToken = 48
): HighlightRange[] {
  if (!text || !query) return []
  const rawNormQuery = normalizeSearchText(query)
  const tokens = tokenizeQuery(query)
  if (!rawNormQuery || tokens.length === 0) return []

  const { norm, map } = normalizeWithIndexMap(text)
  if (!norm) return []

  const exactHits = findSubstringOccurrences(norm, rawNormQuery, maxHitsPerToken)
  if (exactHits.length > 0) {
    return mapNormRangesToText(
      exactHits.map((idx) => ({ start: idx, end: idx + rawNormQuery.length })),
      text,
      map
    )
  }

  if (tokens.length >= 2) {
    const tokenRanges: HighlightRange[] = []
    for (const tok of tokens) {
      const hits = findSubstringOccurrences(norm, tok, maxHitsPerToken)
      for (const idx of hits) {
        tokenRanges.push({ start: idx, end: idx + tok.length })
      }
    }
    if (tokenRanges.length > 0) {
      return mapNormRangesToText(tokenRanges, text, map)
    }
  }

  const fuzzy = scoreTextMatch(text, norm, tokens, rawNormQuery)
  return fuzzy ? fuzzy.highlights : []
}

function clampStartSurrogate(text: string, idx: number): number {
  if (idx > 0 && idx < text.length && isLowSurrogate(text.charCodeAt(idx))) {
    return idx + 1
  }
  return idx
}

function clampEndSurrogate(text: string, idx: number): number {
  if (idx > 0 && idx < text.length && isHighSurrogate(text.charCodeAt(idx - 1)) && isLowSurrogate(text.charCodeAt(idx))) {
    return idx - 1
  }
  return idx
}

function findLeadingStartByVisualUnits(text: string, focusStart: number, maxLeadingUnits: number): number {
  let units = 0
  let i = focusStart
  while (i > 0) {
    let stepStart = i - 1
    const code = text.charCodeAt(stepStart)
    let stepUnits = charVisualUnits(code)
    if (isLowSurrogate(code) && stepStart > 0 && isHighSurrogate(text.charCodeAt(stepStart - 1))) {
      stepStart -= 1
      stepUnits = 2
    }
    if (units + stepUnits > maxLeadingUnits) break
    units += stepUnits
    i = stepStart
  }
  return i
}

export function buildCenteredSnippet(
  text: string,
  highlights: readonly HighlightRange[],
  maxChars = 90,
  observedAt: number | null = null
): SearchUtteranceSnippet {
  const clean = text || ''
  const cap = Math.max(12, Math.floor(maxChars))
  const merged = mergeHighlightRanges(highlights, clean.length)

  const focus = merged[0] ?? { start: 0, end: Math.min(clean.length, 1) }
  const leadingBudget = Math.min(SNIPPET_LEADING_VISUAL_UNITS, Math.max(4, Math.floor((cap - 2) * 0.45)))
  const prefixUnits = focus.start > 0 ? measureVisualUnits(clean.slice(0, focus.start)) : 0

  if (clean.length <= cap && prefixUnits <= leadingBudget) {
    return { text: clean, highlights: merged, observedAt }
  }

  let winStart: number
  if (prefixUnits <= leadingBudget && focus.end <= cap - 1) {
    winStart = 0
  } else {
    winStart = findLeadingStartByVisualUnits(clean, focus.start, leadingBudget)
  }

  let hasLeftEllipsis = winStart > 0
  const maxBodyWithLeft = cap - (hasLeftEllipsis ? 1 : 0)
  let winEnd = Math.min(clean.length, winStart + maxBodyWithLeft)
  let hasRightEllipsis = winEnd < clean.length
  const allowedSliceLen = cap - (hasLeftEllipsis ? 1 : 0) - (hasRightEllipsis ? 1 : 0)
  if (winEnd - winStart > allowedSliceLen) {
    winEnd = winStart + allowedSliceLen
    hasRightEllipsis = winEnd < clean.length
  }

  if (focus.start >= winStart && focus.end > winEnd && focus.end - focus.start <= allowedSliceLen) {
    winStart = Math.max(0, Math.min(focus.start, focus.end - allowedSliceLen))
    hasLeftEllipsis = winStart > 0
    const nextBudget = cap - (hasLeftEllipsis ? 1 : 0)
    winEnd = Math.min(clean.length, winStart + nextBudget)
    hasRightEllipsis = winEnd < clean.length
    const finalBudget = cap - (hasLeftEllipsis ? 1 : 0) - (hasRightEllipsis ? 1 : 0)
    if (winEnd - winStart > finalBudget) {
      winEnd = winStart + finalBudget
      hasRightEllipsis = winEnd < clean.length
    }
  }

  winStart = clampStartSurrogate(clean, winStart)
  winEnd = clampEndSurrogate(clean, winEnd)
  if (winEnd < winStart) winEnd = winStart

  const prefix = hasLeftEllipsis ? '…' : ''
  const suffix = hasRightEllipsis ? '…' : ''
  const slice = clean.slice(winStart, winEnd)
  const outText = `${prefix}${slice}${suffix}`
  const offset = prefix.length

  const shifted: HighlightRange[] = []
  for (const r of merged) {
    if (r.end <= winStart || r.start >= winEnd) continue
    const s = Math.max(winStart, r.start) - winStart + offset
    const e = Math.min(winEnd, r.end) - winStart + offset
    if (e > s) shifted.push({ start: s, end: e })
  }

  return {
    text: outText,
    highlights: mergeHighlightRanges(shifted, outText.length),
    observedAt
  }
}

export function escapeSearchHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderHighlightedHtml(text: string, highlights?: readonly HighlightRange[], markClass = 'search-hl'): string {
  if (!text) return ''
  const merged = highlights && highlights.length > 0 ? mergeHighlightRanges(highlights, text.length) : []
  if (merged.length === 0) return escapeSearchHtml(text)
  let html = ''
  let cursor = 0
  for (const r of merged) {
    if (r.start > cursor) {
      html += escapeSearchHtml(text.slice(cursor, r.start))
    }
    html += `<mark class="${markClass}">${escapeSearchHtml(text.slice(r.start, r.end))}</mark>`
    cursor = r.end
  }
  if (cursor < text.length) {
    html += escapeSearchHtml(text.slice(cursor))
  }
  return html
}

function cardMetaText(card: ReviewCard): string {
  return [
    card.workspace,
    card.repo,
    card.botName,
    card.agent,
    card.replyPreview,
    card.interruption?.label,
    card.interruption?.detail,
    card.itemContext,
    ...(card.itemQuestions?.map((iq) => iq.prompt) || [])
  ]
    .filter(Boolean)
    .join(' ')
}

function cardRecency(card: ReviewCard): number {
  return card.completedAt || card.archivedAt || card.updatedAt || 0
}

function evaluateCardSearch(
  card: ReviewCard,
  archived: boolean,
  utterances: readonly IndexedUtterance[],
  tokens: readonly string[],
  rawNormQuery: string,
  resolveDisplayTitle?: (card: ReviewCard) => string
): BoardSearchCardHit | null {
  const displayTitle = resolveDisplayTitle
    ? resolveDisplayTitle(card)
    : stripLegacyPrefix(card.title) || card.title || ''
  const normTitle = normalizeSearchText(displayTitle)
  const metaText = cardMetaText(card)
  const normMeta = normalizeSearchText(metaText)

  const candidates: IndexedUtterance[] = [...utterances]
  if (card.promptPreview && card.promptPreview.trim()) {
    const pText = card.promptPreview.replace(/\s+/g, ' ').trim()
    const pNorm = normalizeSearchText(pText)
    if (pNorm && !candidates.some((u) => u.norm === pNorm || u.norm.includes(pNorm))) {
      candidates.push({
        itemId: `preview:${card.id}`,
        text: pText,
        norm: pNorm,
        observedAt: card.updatedAt || null,
        sequence: Number.MAX_SAFE_INTEGER
      })
    }
  }

  const fullTitleMatch = scoreTextMatch(displayTitle, normTitle, tokens, rawNormQuery)
  const fullMetaMatch = scoreTextMatch(metaText, normMeta, tokens, rawNormQuery)

  let bestUttScore = -1
  let bestUtt: IndexedUtterance | null = null
  let bestUttMatch: FuzzyFieldMatch | null = null
  let fullUttHitCount = 0

  for (const u of candidates) {
    const m = scoreTextMatch(u.text, u.norm, tokens, rawNormQuery)
    if (!m) continue
    fullUttHitCount += 1
    if (
      m.score > bestUttScore ||
      (m.score === bestUttScore && (u.observedAt ?? 0) > (bestUtt?.observedAt ?? 0))
    ) {
      bestUttScore = m.score
      bestUtt = u
      bestUttMatch = m
    }
  }

  if (fullTitleMatch || fullUttHitCount > 0 || fullMetaMatch) {
    const titleWeighted = fullTitleMatch ? fullTitleMatch.score * TITLE_WEIGHT : 0
    const uttBonus = fullUttHitCount > 1 ? Math.min(MAX_MULTI_UTTERANCE_BONUS, (fullUttHitCount - 1) * MULTI_UTTERANCE_STEP) : 0
    const uttWeighted = bestUttMatch ? bestUttMatch.score * UTTERANCE_WEIGHT + uttBonus : 0
    const metaWeighted = fullMetaMatch ? fullMetaMatch.score * META_WEIGHT : 0

    let primarySource: SearchMatchSource = 'meta'
    let score = metaWeighted
    if (titleWeighted >= uttWeighted && titleWeighted >= metaWeighted && fullTitleMatch) {
      primarySource = 'title'
      score = titleWeighted
    } else if (uttWeighted >= metaWeighted && bestUttMatch) {
      primarySource = 'utterance'
      score = uttWeighted
    }
    if (fullTitleMatch && bestUttMatch) {
      score = Math.max(titleWeighted, uttWeighted) + Math.min(titleWeighted, uttWeighted) * 0.15
    }

    return {
      cardId: card.id,
      bucket: card.bucket,
      archived,
      score: Math.round(score * 100) / 100,
      primarySource,
      ...(fullTitleMatch ? { titleHighlights: fullTitleMatch.highlights } : {}),
      utteranceHitCount: fullUttHitCount,
      ...(bestUtt && bestUttMatch
        ? { bestUtterance: buildCenteredSnippet(bestUtt.text, bestUttMatch.highlights, 90, bestUtt.observedAt) }
        : {})
    }
  }

  if (tokens.length < 2) return null

  const titleTokenHighlights: HighlightRange[] = []
  let titleMatchedTokens = 0
  let titleTokenScoreSum = 0

  const uttAgg = candidates.map((u) => ({
    utterance: u,
    matchedTokens: 0,
    scoreSum: 0,
    highlights: [] as HighlightRange[]
  }))

  let metaMatchedTokens = 0
  let metaTokenScoreSum = 0

  for (const tok of tokens) {
    const single = [tok]
    const tm = scoreTextMatch(displayTitle, normTitle, single, tok)
    let covered = false
    if (tm) {
      covered = true
      titleMatchedTokens += 1
      titleTokenScoreSum += tm.score
      titleTokenHighlights.push(...tm.highlights)
    }

    for (const item of uttAgg) {
      const um = scoreTextMatch(item.utterance.text, item.utterance.norm, single, tok)
      if (um) {
        covered = true
        item.matchedTokens += 1
        item.scoreSum += um.score
        item.highlights.push(...um.highlights)
      }
    }

    const mm = scoreTextMatch(metaText, normMeta, single, tok)
    if (mm) {
      covered = true
      metaMatchedTokens += 1
      metaTokenScoreSum += mm.score
    }

    if (!covered) return null
  }

  let bestCrossUtt: (typeof uttAgg)[number] | null = null
  let crossUttHitCount = 0
  for (const item of uttAgg) {
    if (item.matchedTokens === 0) continue
    crossUttHitCount += 1
    if (
      !bestCrossUtt ||
      item.matchedTokens > bestCrossUtt.matchedTokens ||
      (item.matchedTokens === bestCrossUtt.matchedTokens && item.scoreSum > bestCrossUtt.scoreSum) ||
      (item.matchedTokens === bestCrossUtt.matchedTokens &&
        item.scoreSum === bestCrossUtt.scoreSum &&
        (item.utterance.observedAt ?? 0) > (bestCrossUtt.utterance.observedAt ?? 0))
    ) {
      bestCrossUtt = item
    }
  }

  const titleAvg = titleMatchedTokens > 0 ? (titleTokenScoreSum / tokens.length) * TITLE_WEIGHT : 0
  const uttAvg = bestCrossUtt
    ? (bestCrossUtt.scoreSum / tokens.length) * UTTERANCE_WEIGHT +
      Math.min(MAX_MULTI_UTTERANCE_BONUS, Math.max(0, crossUttHitCount - 1) * MULTI_UTTERANCE_STEP) * 0.5
    : 0
  const metaAvg = metaMatchedTokens > 0 ? (metaTokenScoreSum / tokens.length) * META_WEIGHT : 0

  // Cross-field / cross-utterance union ranks strictly below same-field all-token hits.
  const combinedScore = Math.min(76, Math.round((titleAvg + uttAvg + metaAvg) * 0.72 * 100) / 100)
  const primarySource: SearchMatchSource =
    titleAvg >= uttAvg && titleAvg >= metaAvg && titleMatchedTokens > 0
      ? 'title'
      : crossUttHitCount > 0
        ? 'utterance'
        : 'meta'

  const mergedTitleHl =
    titleTokenHighlights.length > 0 ? mergeHighlightRanges(titleTokenHighlights, displayTitle.length) : undefined

  return {
    cardId: card.id,
    bucket: card.bucket,
    archived,
    score: Math.max(10, combinedScore),
    primarySource,
    ...(mergedTitleHl && mergedTitleHl.length > 0 ? { titleHighlights: mergedTitleHl } : {}),
    utteranceHitCount: crossUttHitCount,
    ...(bestCrossUtt
      ? {
          bestUtterance: buildCenteredSnippet(
            bestCrossUtt.utterance.text,
            bestCrossUtt.highlights,
            90,
            bestCrossUtt.utterance.observedAt
          )
        }
      : {})
  }
}

export function searchBoardCards(
  cards: readonly ReviewCard[],
  archivedCards: readonly ReviewCard[],
  index: SearchIndexLike,
  query: string,
  options?: SearchBoardCardsOptions
): BoardSearchCardHit[] {
  const rawNormQuery = normalizeSearchText(query)
  const tokens = tokenizeQuery(query)
  if (!rawNormQuery || tokens.length === 0) return []

  const wsFilter = options?.workspaceFilter && options.workspaceFilter !== '__all__' ? options.workspaceFilter : null
  const includeArchived = options?.includeArchived !== false

  const matchesWorkspace = (card: ReviewCard): boolean => {
    if (!wsFilter) return true
    return card.workspace === wsFilter || card.botName === wsFilter
  }

  const hits: Array<{ hit: BoardSearchCardHit; recency: number }> = []

  const processCard = (card: ReviewCard, archived: boolean): void => {
    if (!matchesWorkspace(card)) return
    const bareId = !card.isTurnSnapshot && card.kind !== 'item' ? normalizeBareSessionId(card.id) : ''
    const utterances = bareId ? index.getSessionUtterances(bareId) : []
    const hit = evaluateCardSearch(card, archived, utterances, tokens, rawNormQuery, options?.resolveDisplayTitle)
    if (hit) {
      hits.push({ hit, recency: cardRecency(card) })
    }
  }

  for (const card of cards) {
    processCard(card, false)
  }
  if (includeArchived) {
    for (const card of archivedCards) {
      processCard(card, true)
    }
  }

  hits.sort((a, b) => b.hit.score - a.hit.score || b.recency - a.recency)
  return hits.map((item) => item.hit)
}
