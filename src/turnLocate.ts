// Pure helpers for locating a historical completed-turn snapshot inside Orca's native chat view
// via Orca's built-in "Find in chat" (`chat.find`) bar, with safe fallback copy guidance.
import { getLocale, t, type Locale } from './i18n/index'
import type { TranscriptMessage } from './titler'

export const TURN_SNIPPET_MIN_LEN = 15
export const TURN_SNIPPET_MAX_LEN = 30
export const TURN_SNIPPET_IDEAL_LEN = 22
export const TURN_SNIPPET_SHORT_MIN_LEN = 4

export interface PickTurnSnippetInput {
  promptPreview?: string
  replyPreview?: string
  title?: string
  turnFingerprint?: string
  transcript?: readonly TranscriptMessage[]
}

export interface TurnSearchSnippetResult {
  /** Single-line snippet (no newlines) to feed into Orca's Find in chat bar. */
  query: string
  /** Origin of the chosen snippet. */
  source: 'transcript_prompt' | 'prompt_preview' | 'title' | 'reply_preview'
  /** Number of messages in `transcript` containing `query` (1 = unique; null when transcript unavailable). */
  matchCount: number | null
}

export interface NativeChatAnchorInfo {
  /** Index of Orca's native chat transcript container (`对话` / `Conversation`). */
  transcriptIndex: number | null
  /** Index of the native chat composer (`text entry area`). */
  composerIndex: number | null
  /** Index of the chat settings pop up button (`聊天设置` / `Chat settings`). */
  chatSettingsIndex: number | null
  /** True when the native chat pane appears rendered in the active window. */
  chatReady: boolean
}

export interface FocusedElementInfo {
  index: number
  description: string
  /** True when the focused element sits inside the Board Pro plugin sidebar panel. */
  inPluginPanel: boolean
  /** True when the focused element sits inside the native chat area (transcript, composer, or find bar). */
  inNativeChat: boolean
}

export type ChatFindStatus = 'matched' | 'unfocused_match' | 'no_results' | 'pending'

export interface ChatFindBarInfo {
  /** Index of the `Find in chat` text input element. */
  inputIndex: number
  /** Index of the enclosing Find bar container (if identifiable). */
  barIndex: number | null
  /** Current text value reported by AX tree for the find input, if any. */
  inputValue: string | null
  /** Current match status read from the Find bar (`1/3` = matched, `0/1` = unfocused_match, `没有结果` = no_results). */
  status: ChatFindStatus
  /** Raw status text like `1/2`, `0/1`, or `没有结果`. */
  statusText: string | null
  /** Index of the enabled Previous match button (`上一个结果` / `Previous match`), if available. */
  prevButtonIndex: number | null
  /** Index of the enabled Next match button (`下一个结果` / `Next match`), if available. */
  nextButtonIndex: number | null
  /** Index of the Find bar close button (`关闭` / `Close`), if found. */
  closeIndex: number | null
}

interface ParsedAxNode {
  indent: number
  index: number
  rest: string
  inPluginPanel: boolean
}

function charsOf(s: string): string[] {
  return Array.from(s)
}

function normalizeForCompare(text: string | null | undefined): string {
  return (text || '')
    .replace(/^(?:问|提问|Q)\s*[：:]\s*/i, '')
    .replace(/\.{3,}$|…+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function normalizeLineForSearch(raw: string): string {
  return raw
    .replace(/^\s*(?:>+\s*|#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/\.{3,}$|…+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isSkippableLine(line: string): boolean {
  if (!line) return true
  if (/^```|^~~~|^[-=_*]{3,}$/.test(line)) return true
  // Pure punctuation / symbols without any CJK or alphanumeric char
  if (!/[\p{L}\p{N}]/u.test(line)) return true
  return false
}

function isMarkdownNoisy(s: string): boolean {
  return /[*_`~[\]()<>]|https?:\/\/|\b\/[A-Za-z0-9._-]+\//.test(s)
}

function trimSnippetEdges(s: string): string {
  return s
    .replace(/^[\s,.;:!?，。！？；：、\-—–'"“”‘’()（）[\]【】<>《》]+/, '')
    .replace(/[\s,.;:!?，。！？；：、\-—–'"“”‘’()（）[\]【】<>《》]+$/, '')
    .trim()
}

function countTranscriptMatches(transcript: readonly TranscriptMessage[] | undefined, query: string): number | null {
  if (!transcript || transcript.length === 0) return null
  const needle = query.toLowerCase()
  if (!needle) return 0
  let hits = 0
  for (const m of transcript) {
    const hay = (m.text || '').replace(/\s+/g, ' ').toLowerCase()
    if (hay.includes(needle)) hits += 1
  }
  return hits
}

interface TranscriptTurnPair {
  userText: string
  assistantText: string
}

function groupTranscriptTurns(transcript: readonly TranscriptMessage[]): TranscriptTurnPair[] {
  const turns: TranscriptTurnPair[] = []
  let current: TranscriptTurnPair | null = null
  for (const msg of transcript) {
    const text = (msg.text || '').trim()
    if (!text) continue
    if (msg.role === 'user') {
      if (current) turns.push(current)
      current = { userText: text, assistantText: '' }
    } else if (msg.role === 'assistant') {
      if (current) {
        current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text
      }
    }
  }
  if (current) turns.push(current)
  return turns
}

function findMatchingTranscriptPrompt(input: PickTurnSnippetInput): string | null {
  const transcript = input.transcript
  if (!transcript || transcript.length === 0) return null
  const turns = groupTranscriptTurns(transcript)
  if (turns.length === 0) return null

  const normPrompt = normalizeForCompare(input.promptPreview)
  const normReply = normalizeForCompare(input.replyPreview)
  const normTitle = normalizeForCompare(input.title)
  const promptNeedle = charsOf(normPrompt).slice(0, 36).join('')
  const replyNeedle = charsOf(normReply).slice(0, 40).join('')

  let bestScore = 0
  let bestPrompt: string | null = null

  for (const turn of turns) {
    const uNorm = normalizeForCompare(turn.userText)
    const aNorm = normalizeForCompare(turn.assistantText)
    let score = 0

    if (promptNeedle.length >= 4) {
      if (uNorm === normPrompt) {
        score += 140
      } else if (uNorm.startsWith(promptNeedle)) {
        score += 120
      } else if (uNorm.includes(promptNeedle)) {
        score += 95
      } else if (normPrompt.length >= 8 && uNorm.length >= 8 && normPrompt.startsWith(uNorm.slice(0, 16))) {
        score += 80
      }
    }

    if (replyNeedle.length >= 10 && aNorm) {
      if (aNorm.includes(replyNeedle)) {
        score += 90
      } else {
        const shortReply = charsOf(replyNeedle).slice(0, 20).join('')
        if (shortReply.length >= 10 && aNorm.includes(shortReply)) {
          score += 65
        }
      }
    }

    if (score === 0 && normTitle.length >= 6 && uNorm.includes(normTitle)) {
      score += 35
    }

    if (score > bestScore) {
      bestScore = score
      bestPrompt = turn.userText
    }
  }

  // Require a solid match so we never borrow an unrelated turn's prompt.
  return bestScore >= 65 ? bestPrompt : null
}

/**
 * Generates clean single-line candidate substrings from a multi-line or single-line text.
 * Prefers natural 15–30 char spans free of Markdown syntax tokens so they match rendered chat DOM text.
 */
export function extractSingleLineCandidates(rawText: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  const add = (candidate: string) => {
    const clean = trimSnippetEdges(candidate.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' '))
    const len = charsOf(clean).length
    if (len < TURN_SNIPPET_SHORT_MIN_LEN) return
    if (isSkippableLine(clean)) return
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }

  const lines = rawText.split(/\r?\n+/)
  for (const rawLine of lines) {
    const line = normalizeLineForSearch(rawLine)
    if (isSkippableLine(line)) continue

    // Split around inline Markdown syntax boundaries first so we pick verbatim rendered text.
    const plainSegments = line
      .split(/\*\*|__|~~|`+|!?\[[^\]]*\]\([^)]*\)/)
      .map((seg) => seg.trim())
      .filter((seg) => charsOf(seg).length >= TURN_SNIPPET_SHORT_MIN_LEN)

    const segments = plainSegments.length > 0 ? plainSegments : [line]

    for (const seg of segments) {
      const segChars = charsOf(seg)
      if (segChars.length <= TURN_SNIPPET_MAX_LEN) {
        add(seg)
        continue
      }

      // 1. Natural clause boundaries inside the segment.
      const clauses = seg
        .split(/(?<=[，。！？；：,.!?;:])/)
        .map((c) => c.trim())
        .filter((c) => charsOf(c).length >= TURN_SNIPPET_SHORT_MIN_LEN)
      for (const clause of clauses) {
        const cChars = charsOf(clause)
        if (cChars.length >= TURN_SNIPPET_MIN_LEN && cChars.length <= TURN_SNIPPET_MAX_LEN) {
          add(clause)
        } else if (cChars.length > TURN_SNIPPET_MAX_LEN) {
          add(cChars.slice(0, TURN_SNIPPET_IDEAL_LEN).join(''))
          add(cChars.slice(0, 26).join(''))
        }
      }

      // 2. Leading windows (ideal + slightly shorter/longer).
      add(segChars.slice(0, TURN_SNIPPET_IDEAL_LEN).join(''))
      add(segChars.slice(0, 18).join(''))
      add(segChars.slice(0, 28).join(''))

      // 3. Mid and tail windows for uniqueness when multiple turns share a common opening prefix.
      if (segChars.length >= TURN_SNIPPET_IDEAL_LEN + 8) {
        const midStart = Math.max(4, Math.floor((segChars.length - TURN_SNIPPET_IDEAL_LEN) / 2))
        add(segChars.slice(midStart, midStart + TURN_SNIPPET_IDEAL_LEN).join(''))
        const tailStart = Math.max(0, segChars.length - TURN_SNIPPET_IDEAL_LEN)
        add(segChars.slice(tailStart, tailStart + TURN_SNIPPET_IDEAL_LEN).join(''))
      }
    }
  }

  return out
}

function chooseBestCandidate(
  candidates: readonly string[],
  source: TurnSearchSnippetResult['source'],
  transcript: readonly TranscriptMessage[] | undefined
): TurnSearchSnippetResult | null {
  if (candidates.length === 0) return null

  let best: { query: string; matchCount: number | null; score: number } | null = null

  for (let i = 0; i < candidates.length; i += 1) {
    const query = candidates[i]
    const len = charsOf(query).length
    const matchCount = countTranscriptMatches(transcript, query)

    let score = 0
    // Uniqueness in the same chat is top priority when transcript is available.
    if (matchCount === 1) {
      score += 500
    } else if (matchCount !== null && matchCount > 1) {
      score += Math.max(50, 320 - matchCount * 45)
    } else if (matchCount === 0) {
      // Candidate not found verbatim in transcript (e.g. stripped symbols) — strongly penalize.
      score -= 200
    } else {
      score += 200
    }

    // Strongly prefer 15..30 characters.
    if (len >= TURN_SNIPPET_MIN_LEN && len <= TURN_SNIPPET_MAX_LEN) {
      score += 180 - Math.abs(len - TURN_SNIPPET_IDEAL_LEN) * 2
    } else if (len < TURN_SNIPPET_MIN_LEN) {
      score += 40 + len * 4
    } else {
      score += 100
    }

    // Prefer clean natural text without Markdown syntax or URLs.
    if (!isMarkdownNoisy(query)) {
      score += 25
    }

    // Slight preference for earlier (more recognizable) slices on ties.
    score -= i * 0.5

    if (!best || score > best.score) {
      best = { query, matchCount, score }
    }
  }

  return best ? { query: best.query, source, matchCount: best.matchCount } : null
}

/**
 * Picks the best single-line 15–30 char search snippet for a historical turn snapshot.
 * Priority:
 * 1. Matched full user prompt from session transcript (most unique 15–30 char slice)
 * 2. Snapshot's stored `promptPreview`
 * 3. Snapshot's `title` or `replyPreview` as last-resort fallback when prompt is completely absent
 */
export function pickTurnSearchSnippet(input: PickTurnSnippetInput): TurnSearchSnippetResult | null {
  const fullPrompt = findMatchingTranscriptPrompt(input)
  if (fullPrompt) {
    const candidates = extractSingleLineCandidates(fullPrompt)
    const picked = chooseBestCandidate(candidates, 'transcript_prompt', input.transcript)
    if (picked) return picked
  }

  if (input.promptPreview && input.promptPreview.trim()) {
    const cleanPreview = input.promptPreview.replace(/^(?:问|提问|Q)\s*[：:]\s*/i, '').trim()
    const candidates = extractSingleLineCandidates(cleanPreview)
    const picked = chooseBestCandidate(candidates, 'prompt_preview', input.transcript)
    if (picked) return picked
    const rawFallback = trimSnippetEdges(cleanPreview.replace(/[\r\n]+/g, ' ').replace(/\.{3,}$|…+$/g, ''))
    if (charsOf(rawFallback).length >= 2) {
      const clipped = charsOf(rawFallback).slice(0, TURN_SNIPPET_MAX_LEN).join('')
      return {
        query: clipped,
        source: 'prompt_preview',
        matchCount: countTranscriptMatches(input.transcript, clipped)
      }
    }
  }

  if (input.replyPreview && input.replyPreview.trim()) {
    const candidates = extractSingleLineCandidates(input.replyPreview)
    const picked = chooseBestCandidate(candidates, 'reply_preview', input.transcript)
    if (picked) return picked
  }

  if (input.title && input.title.trim()) {
    const cleanTitle = trimSnippetEdges(input.title.replace(/[\r\n]+/g, ' '))
    if (charsOf(cleanTitle).length >= 2) {
      const clipped = charsOf(cleanTitle).slice(0, TURN_SNIPPET_MAX_LEN).join('')
      return {
        query: clipped,
        source: 'title',
        matchCount: countTranscriptMatches(input.transcript, clipped)
      }
    }
  }

  return null
}

/** Formats epoch ms as local `HH:mm`. Returns empty string for invalid timestamps. */
export function formatTurnClockHm(epochMs: number | null | undefined): string {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return ''
  const d = new Date(epochMs)
  if (Number.isNaN(d.getTime())) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * Formats the in-plugin fallback toast message when automatic Find-in-chat could not locate/highlight the turn.
 * Matches: `这是 22:20 的旧任务，⌘F 搜「…」`
 */
export function formatTurnLocateFallback(
  completedAt: number | null | undefined,
  query: string | null | undefined,
  locale: Locale = getLocale()
): string {
  const hm = formatTurnClockHm(completedAt)
  const cleanQuery = (query || '').replace(/[\r\n]+/g, ' ').trim()
  const prefix = hm
    ? t('turnLocate.prefixAt', { hm }, locale)
    : t('turnLocate.prefixGeneric', undefined, locale)
  if (!cleanQuery) {
    return t('turnLocate.scrollUp', { prefix }, locale)
  }
  return t('turnLocate.findQuery', { prefix, query: cleanQuery }, locale)
}

// --- Orca Accessibility Tree Parsers (pure, unit-tested) ---

function isPluginPanelHeader(rest: string): boolean {
  return /^(?:container|HTML 内容|web area)\s+(?:Orca\s+)?Board\s+Pro\b/i.test(rest)
}

function parseAxTreeNodes(treeText: string): ParsedAxNode[] {
  const lines = treeText.split(/\r?\n/)
  const nodes: ParsedAxNode[] = []
  let pluginSubtreeIndent: number | null = null

  for (const line of lines) {
    const m = line.match(/^(\t*)(\d+)\s+(.+)$/)
    if (!m) continue
    const indent = m[1].length
    const index = Number(m[2])
    const rest = m[3].trim()

    if (pluginSubtreeIndent !== null && indent <= pluginSubtreeIndent) {
      pluginSubtreeIndent = null
    }
    const startsPlugin = isPluginPanelHeader(rest)
    if (startsPlugin && pluginSubtreeIndent === null) {
      pluginSubtreeIndent = indent
    }
    const inPluginPanel = startsPlugin || pluginSubtreeIndent !== null
    nodes.push({ indent, index, rest, inPluginPanel })
  }

  return nodes
}

export function parseFocusedElementFromTree(treeText: string): FocusedElementInfo | null {
  const m = treeText.match(/The focused UI element is (\d+)\s+(.+?)\.?$/m)
  if (!m) return null
  const index = Number(m[1])
  const description = m[2].trim()
  const nodes = parseAxTreeNodes(treeText)
  const matched = nodes.find((n) => n.index === index)
  const inPluginPanel = Boolean(matched?.inPluginPanel)
  const inNativeChat =
    !inPluginPanel &&
    (/(?:text entry area|对话|Conversation|在聊天中查找|Find in chat|有问题尽管问|Ask anything)/i.test(description) ||
      Boolean(matched && isInsideNativeChatSubtree(nodes, matched)))
  return { index, description, inPluginPanel, inNativeChat }
}

function isInsideNativeChatSubtree(nodes: readonly ParsedAxNode[], target: ParsedAxNode): boolean {
  const pos = nodes.indexOf(target)
  if (pos === -1) return false
  let curIndent = target.indent
  for (let i = pos - 1; i >= 0; i -= 1) {
    const n = nodes[i]
    if (n.indent < curIndent) {
      curIndent = n.indent
      if (!n.inPluginPanel && /^container\s+(?:对话|Conversation)(?:\s|$)/i.test(n.rest)) {
        return true
      }
    }
  }
  return false
}

export function findNativeChatAnchorInTree(treeText: string): NativeChatAnchorInfo {
  const nodes = parseAxTreeNodes(treeText)
  let transcriptIndex: number | null = null
  let composerIndex: number | null = null
  let chatSettingsIndex: number | null = null

  for (const n of nodes) {
    if (n.inPluginPanel) continue
    if (transcriptIndex === null && /^container\s+(?:对话|Conversation)(?:\s|$)/i.test(n.rest)) {
      transcriptIndex = n.index
    }
    if (chatSettingsIndex === null && /^pop up button\s+(?:聊天设置|Chat settings|Chat options)(?:\s|$)/i.test(n.rest)) {
      chatSettingsIndex = n.index
    }
    if (
      composerIndex === null &&
      /^text entry area\b/i.test(n.rest) &&
      !/(?:在聊天中查找|Find in chat|搜索|Search)/i.test(n.rest)
    ) {
      composerIndex = n.index
    }
  }

  return {
    transcriptIndex,
    composerIndex,
    chatSettingsIndex,
    chatReady: transcriptIndex !== null || (composerIndex !== null && chatSettingsIndex !== null)
  }
}

function isChatFindInputRest(rest: string): boolean {
  if (!/^(?:text field|search field|搜索文本字段|text entry area|combo box)\b/i.test(rest)) {
    return false
  }
  return /(?:在聊天中查找|在对话中查找|Find in chat)/i.test(rest)
}

function extractAxValue(rest: string): string | null {
  const m = rest.match(/,\s*Value:\s*(.+)$/)
  if (!m) return null
  return m[1].trim()
}

export function classifyFindStatusText(text: string): ChatFindStatus | null {
  const clean = text.trim()
  if (!clean) return null
  if (/^(?:没有结果|无结果|No results|Chat search incomplete|搜索不完整|聊天搜索不完整)$/i.test(clean)) {
    return 'no_results'
  }
  const slashMatch = clean.match(/^(\d+)\s*\/\s*(\d+)$/)
  if (slashMatch) {
    const current = Number(slashMatch[1])
    const total = Number(slashMatch[2])
    if (total <= 0) return 'no_results'
    return current > 0 ? 'matched' : 'unfocused_match'
  }
  const ofMatch = clean.match(/^(\d+)\s+of\s+(\d+)$/i)
  if (ofMatch) {
    const current = Number(ofMatch[1])
    const total = Number(ofMatch[2])
    if (total <= 0) return 'no_results'
    return current > 0 ? 'matched' : 'unfocused_match'
  }
  return null
}

/**
 * Finds Orca's native "Find in chat" search bar (`role="search"`) in the AX tree.
 * Strictly ignores any search boxes inside the Board Pro plugin sidebar or Orca's global sidebar.
 */
export function findChatFindInputInTree(treeText: string): ChatFindBarInfo | null {
  const nodes = parseAxTreeNodes(treeText)
  const inputPos = nodes.findIndex((n) => !n.inPluginPanel && isChatFindInputRest(n.rest))
  if (inputPos === -1) return null

  const inputNode = nodes[inputPos]
  const inputValue = extractAxValue(inputNode.rest)

  // Locate the enclosing Find bar container (nearest ancestor with indent < inputNode.indent).
  let barPos = -1
  for (let i = inputPos - 1; i >= 0; i -= 1) {
    if (nodes[i].indent < inputNode.indent) {
      barPos = i
      break
    }
  }
  const barNode = barPos >= 0 ? nodes[barPos] : null
  const barIndent = barNode ? barNode.indent : Math.max(0, inputNode.indent - 1)

  let status: ChatFindStatus = 'pending'
  let statusText: string | null = null
  let prevButtonIndex: number | null = null
  let nextButtonIndex: number | null = null
  let closeIndex: number | null = null

  // Inspect siblings / descendants inside the same Find bar container.
  const scanStart = barPos >= 0 ? barPos + 1 : Math.max(0, inputPos - 2)
  for (let i = scanStart; i < nodes.length; i += 1) {
    const n = nodes[i]
    if (barPos >= 0 && n.indent <= barIndent) break
    if (n.inPluginPanel) continue
    if (i === inputPos) continue

    if (/^text\s+/i.test(n.rest)) {
      const textBody = n.rest.replace(/^text\s+/i, '').trim()
      const classified = classifyFindStatusText(textBody)
      if (classified) {
        status = classified
        statusText = textBody
      }
    } else if (/^button\b/i.test(n.rest)) {
      const disabled = /\(disabled\)/i.test(n.rest)
      if (!disabled && prevButtonIndex === null && /(?:上一个结果|Previous match)/i.test(n.rest)) {
        prevButtonIndex = n.index
      }
      if (!disabled && nextButtonIndex === null && /(?:下一个结果|Next match)/i.test(n.rest)) {
        nextButtonIndex = n.index
      }
      if (!disabled && closeIndex === null && /(?:关闭|Close\b)/i.test(n.rest)) {
        closeIndex = n.index
      }
    }
  }

  if (status === 'pending' && (nextButtonIndex !== null || prevButtonIndex !== null) && inputValue && inputValue.trim().length > 0) {
    status = 'unfocused_match'
  }

  return {
    inputIndex: inputNode.index,
    barIndex: barNode ? barNode.index : null,
    inputValue,
    status,
    statusText,
    prevButtonIndex,
    nextButtonIndex,
    closeIndex
  }
}

export function isAccessibilityPermissionError(error: string | null | undefined): boolean {
  if (!error) return false
  return /permission|accessibility|assistive|not authorized|denied|tcc|辅助功能/i.test(error)
}
