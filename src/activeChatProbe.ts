// Pure AX chat-pane content-fingerprint parser and active-session matcher.
// Resolves which exact conversation (Bot home/side chat or repo workspace session) is currently rendered
// in Orca's native chat pane without guessing from workspace alone or relying on fragile tab-close chrome.
import type { LiveSession } from './protocol'
import { findNativeChatAnchorInTree } from './turnLocate'

export const ACTIVE_TAB_PROBE_SESSION_ID = 'board-pro-active-tab'

export type ActiveChatTabProbeResult =
  | { kind: 'chat_content'; messagePrompts: string[]; transcriptText: string }
  | { kind: 'blank' }
  | { kind: 'non_chat' }
  | { kind: 'unknown'; reason?: string }

const MSG_INDEX_BTN_RE = /^button\s+(?:第\s*\d+\s*条消息，共\s*\d+\s*条|Message\s+\d+\s+of\s+\d+)\s*[：:]\s*(.+)$/i
const PLUGIN_PANEL_HEADER_RE = /^(?:container|HTML 内容|web area)\s+(?:Orca\s+)?Board\s+Pro\b/i
const TRANSCRIPT_CONTAINER_RE = /^container\s+(?:对话|Conversation)(?:\s|$)/i
const HANDOFF_SUBJECT_RE = /\bSubject\s*:\s*([^\r\n]+)/i
const HANDOFF_HEADER_RE = /^[-─—–━\s]*From:.*$/gim
const LEGACY_TITLE_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_PREFIX_RE = /^\d{4}\s*[|｜]\s*/
const TRANSCRIPT_MAX_CHARS = 8000

function normalizeWorkspaceKey(id: string | null | undefined): string {
  return (id || '').replace(/^folder:/i, '').trim().toLowerCase()
}

function sessionMatchesFocusedWorkspace(
  session: Pick<LiveSession, 'worktreeId' | 'workspace'>,
  workspaceId: string | null | undefined,
  workspaceName: string | null | undefined
): boolean {
  if (workspaceId) {
    const targetKey = normalizeWorkspaceKey(workspaceId)
    const sessionKey = normalizeWorkspaceKey(session.worktreeId)
    if (targetKey && sessionKey && targetKey === sessionKey) return true
  }
  if (workspaceName && session.workspace === workspaceName) return true
  return false
}

function stripLegacyPrefix(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_TITLE_PREFIX_RE, '').trim()
  s = s.replace(LEGACY_DATE_PREFIX_RE, '').trim()
  return s
}

function normalizeReadableText(raw: string | null | undefined): string {
  return (raw || '')
    .replace(/```[^\n\r]*\r?\n?/g, ' ')
    .replace(/~~~[^\n\r]*\r?\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/…+$|\.{3,}$/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function extractHandoffSubject(rawPrompt: string | null | undefined): string {
  const m = (rawPrompt || '').match(HANDOFF_SUBJECT_RE)
  if (!m) return ''
  const after = m[1].trim()
  // Stop before body sentence if flattened onto one line (e.g. "Subject: 回复事项 #213 针对事项 #213...")
  const itemMatch = after.match(/^(回复事项\s*#\d+|Reply\s+to\s+item\s*#\d+)/i)
  if (itemMatch) return normalizeReadableText(itemMatch[1])
  const chars = Array.from(normalizeReadableText(after))
  return chars.slice(0, 28).join('').trim()
}

function buildTextFingerprints(raw: string | null | undefined): string[] {
  const norm = normalizeReadableText(raw)
  const chars = Array.from(norm)
  if (chars.length < 10) return []
  const out = new Set<string>()
  const addSlice = (start: number, len: number): void => {
    const slice = chars.slice(start, start + len).join('').trim()
    if (Array.from(slice).length >= 10) out.add(slice)
  }
  if (chars.length <= 32) {
    addSlice(0, chars.length)
  } else {
    addSlice(0, 28)
    const mid = Math.floor((chars.length - 24) / 2)
    addSlice(mid, 24)
    addSlice(Math.max(0, chars.length - 28), 28)
  }
  return [...out]
}

/**
 * Parses an Orca AX tree snapshot to extract the currently rendered native chat pane's
 * message outline prompts and visible conversation transcript (excluding Board Pro's own panel).
 */
export function parseActiveChatFromAxTree(treeText: string | null | undefined): ActiveChatTabProbeResult {
  const raw = (treeText || '').trim()
  if (!raw) return { kind: 'unknown', reason: 'empty_tree' }

  const anchor = findNativeChatAnchorInTree(raw)
  if (!anchor.chatReady) {
    return { kind: 'non_chat' }
  }

  const messagePrompts: string[] = []
  const transcriptChunks: string[] = []
  let pluginIndent: number | null = null
  let transcriptIndent: number | null = null

  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^(\t*)(\d+)\s+(.+)$/)
    if (!m) continue
    const indent = m[1].length
    const rest = m[3].trim()

    if (pluginIndent !== null && indent <= pluginIndent) {
      pluginIndent = null
    }
    if (PLUGIN_PANEL_HEADER_RE.test(rest) && pluginIndent === null) {
      pluginIndent = indent
    }
    if (pluginIndent !== null) continue

    if (transcriptIndent !== null && indent <= transcriptIndent) {
      transcriptIndent = null
    }
    if (transcriptIndent === null && TRANSCRIPT_CONTAINER_RE.test(rest)) {
      transcriptIndent = indent
      continue
    }

    const msgMatch = rest.match(MSG_INDEX_BTN_RE)
    if (msgMatch) {
      const promptText = msgMatch[1].trim()
      if (promptText) messagePrompts.push(promptText)
      continue
    }

    if (transcriptIndent !== null) {
      const textMatch = rest.match(/^(?:text|button)\s+(.+)$/i)
      if (textMatch) {
        const piece = textMatch[1].trim()
        if (
          piece &&
          !/^(?:复制消息|回复|从此回复创建分支|将此消息滚动到顶部|回溯到此处|切换回合详情|复制代码|推理|Copy message|Reply|Branch from here)$/i.test(
            piece
          )
        ) {
          transcriptChunks.push(piece)
        }
      }
    }
  }

  const joinedTranscript = transcriptChunks.join(' ')
  const transcriptText =
    joinedTranscript.length > TRANSCRIPT_MAX_CHARS
      ? joinedTranscript.slice(joinedTranscript.length - TRANSCRIPT_MAX_CHARS)
      : joinedTranscript

  if (messagePrompts.length === 0 && normalizeReadableText(transcriptText).length < 16) {
    return { kind: 'blank' }
  }

  return {
    kind: 'chat_content',
    messagePrompts,
    transcriptText
  }
}

/**
 * Matches a parsed AX native chat-pane content snapshot against `liveSessions` scoped strictly
 * to the currently focused workspace. Returns the exact `session.id` only on a high-confidence,
 * unambiguous match; otherwise returns `null` so Quote buttons are never hidden by mistake.
 */
export function matchActiveSessionByTab(
  sessions: readonly LiveSession[],
  focusedWorkspaceId: string | null | undefined,
  focusedWorkspace: string | null | undefined,
  probe: ActiveChatTabProbeResult
): string | null {
  if (probe.kind !== 'chat_content') return null
  if (sessions.length === 0) return null

  const hasWsFocus = Boolean(focusedWorkspaceId || focusedWorkspace)
  const scoped = hasWsFocus
    ? sessions.filter((s) => sessionMatchesFocusedWorkspace(s, focusedWorkspaceId, focusedWorkspace))
    : []

  const normPrompts = probe.messagePrompts.map((p) => normalizeReadableText(p)).filter(Boolean)
  const lastPrompt = normPrompts.length > 0 ? normPrompts[normPrompts.length - 1] : ''
  const firstPrompt = normPrompts.length > 0 ? normPrompts[0] : ''
  const normTranscript = normalizeReadableText(probe.transcriptText)
  const combinedHaystack = `${normPrompts.join(' ')} ${normTranscript}`.trim()

  const scoreCandidates = (
    candidates: readonly LiveSession[],
    allowSingleSessionFallback: boolean,
    minScore: number
  ): string | null => {
    if (candidates.length === 0) return null
    const scored: { session: LiveSession; score: number }[] = []

    for (const s of candidates) {
      let score = 0

      // 1. Prompt / Handoff subject match against message outline & transcript.
      if (s.prompt && s.prompt.trim()) {
        const handoffSubject = extractHandoffSubject(s.prompt)
        if (handoffSubject && handoffSubject.length >= 6 && normTranscript.includes(handoffSubject)) {
          score += 150
        }

        const strippedPrompt = normalizeReadableText(s.prompt.replace(HANDOFF_HEADER_RE, ' '))
        const promptChars = Array.from(strippedPrompt)
        if (promptChars.length >= 6) {
          const prefix28 = promptChars.slice(0, 28).join('')
          if (
            lastPrompt &&
            (lastPrompt === strippedPrompt ||
              lastPrompt.startsWith(prefix28) ||
              (lastPrompt.length >= 10 && strippedPrompt.startsWith(lastPrompt.slice(0, 28))))
          ) {
            score += 200
          } else if (
            normPrompts.some(
              (p) =>
                p === strippedPrompt ||
                p.startsWith(prefix28) ||
                (p.length >= 10 && strippedPrompt.startsWith(p.slice(0, 24)))
            )
          ) {
            score += 150
          } else if (prefix28.length >= 10 && normTranscript.includes(prefix28)) {
            score += 110
          }
        }
      }

      // 2. Last assistant reply fingerprints against rendered transcript text.
      if (s.lastAssistantMessage && s.lastAssistantMessage.trim() && normTranscript.length >= 16) {
        const replyFingerprints = buildTextFingerprints(s.lastAssistantMessage)
        let replyHits = 0
        for (const fp of replyFingerprints) {
          if (normTranscript.includes(fp)) replyHits += 1
        }
        if (replyHits >= 2) {
          score += 200
        } else if (replyHits === 1) {
          score += 160
        }
      }

      // 3. Title prefix match against first user prompt (common for auto-titled or untitled chats).
      const cleanTitle = normalizeReadableText(stripLegacyPrefix(s.title) || s.title)
      const titleLen = Array.from(cleanTitle).length
      if (titleLen >= 8 && firstPrompt) {
        const titleHead = Array.from(cleanTitle).slice(0, 20).join('')
        if (firstPrompt.startsWith(titleHead) || firstPrompt.includes(cleanTitle)) {
          score += 90
        }
      }

      // 4. Single-session workspace confirmation when native chat pane definitely shows active messages.
      if (allowSingleSessionFallback && score === 0 && candidates.length === 1 && combinedHaystack.length >= 16) {
        score = 85
      }

      if (score > 0) {
        scored.push({ session: s, score })
      }
    }

    if (scored.length === 0) return null
    scored.sort((a, b) => b.score - a.score)

    const best = scored[0]
    const second = scored[1]
    if (best.score < minScore) return null
    if (second && best.score - second.score < 30) {
      // Ambiguous tie -> fall back conservatively so we never hide the wrong card's Quote button.
      return null
    }
    return best.session.id
  }

  // First try matching strictly inside the host-reported focused workspace.
  const scopedHit = scoreCandidates(scoped, true, 80)
  if (scopedHit) return scopedHit

  // When host `workspace.readContext` is null (common on Bot Home chats in Orca) or lags behind
  // a native Bot tab switch, fall back to strict high-confidence content-fingerprint matching
  // across all live sessions (requires exact prompt/handoff/reply match >= 140, never guesses).
  return scoreCandidates(sessions, false, 140)
}
