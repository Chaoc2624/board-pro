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
const OUTGOING_HANDOFF_NODE_RE =
  /^(?:button|group|container)\s+(?:已交给|已转交给|已发送给|消息发给|Handed\s+off\s+to|Delegated\s+to|Sent\s+to|Message\s+to)\s+/i
const OUTGOING_HANDOFF_PILL_TEXT_RE =
  /^(?:已交给|已转交给|已发送给|Handed\s+off\s+to|Delegated\s+to|Sent\s+to)\s+[^\r\n]{1,64}\s*[·•]/i
const INCOMING_HANDOFF_TRANSCRIPT_RE = /(?:消息来自|message\s+from|\bfrom\s*:)/i
const HANDOFF_SUBJECT_RE = /\bSubject\s*:\s*([^\r\n]+)/i
const HANDOFF_HEADER_RE = /^[-─—–━\s]*From:.*$/gim
const WORKER_PREAMBLE_HEAD_RE = /^You are working inside Orca,\s*a multi-agent IDE\./i
const WORKER_TASK_ID_RE = /\btask_[a-z0-9_-]{6,}\b/gi
const LEGACY_TITLE_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_PREFIX_RE = /^\d{4}\s*[|｜]\s*/
const TRANSCRIPT_MAX_CHARS = 8000
const MAX_SESSION_FP_CACHE = 600

interface CachedSessionSearchTokens {
  prompt: string
  reply: string
  title: string
  handoffSubject: string
  workerTaskId: string
  strippedPrompt: string
  promptCharLen: number
  promptPrefix28: string
  replyFingerprints: string[]
  cleanTitle: string
  titleLen: number
  titleHead20: string
}

const sessionTokensCache = new Map<string, CachedSessionSearchTokens>()

export function clearActiveChatProbeCacheForTests(): void {
  sessionTokensCache.clear()
}

function getSessionSearchTokens(s: LiveSession): CachedSessionSearchTokens {
  const prompt = s.prompt || ''
  const reply = s.lastAssistantMessage || ''
  const title = s.title || ''
  const existing = sessionTokensCache.get(s.id)
  if (existing && existing.prompt === prompt && existing.reply === reply && existing.title === title) {
    sessionTokensCache.delete(s.id)
    sessionTokensCache.set(s.id, existing)
    return existing
  }

  let handoffSubject = ''
  let workerTaskId = ''
  let strippedPrompt = ''
  let promptCharLen = 0
  let promptPrefix28 = ''
  if (prompt.trim()) {
    handoffSubject = extractHandoffSubject(prompt)
    workerTaskId = extractWorkerTaskId(prompt)
    const promptForMatch = stripWorkerPreambleForMatch(prompt)
    strippedPrompt = normalizeReadableText(promptForMatch.replace(HANDOFF_HEADER_RE, ' '))
    const promptChars = Array.from(strippedPrompt)
    promptCharLen = promptChars.length
    if (promptCharLen >= 6) {
      promptPrefix28 = promptChars.slice(0, 28).join('')
    }
  }

  const replyFingerprints = reply.trim() ? buildTextFingerprints(reply) : []
  const cleanTitle = normalizeReadableText(stripLegacyPrefix(title) || title)
  const titleChars = Array.from(cleanTitle)
  const titleLen = titleChars.length
  const titleHead20 = titleLen >= 8 ? titleChars.slice(0, 20).join('') : ''

  const entry: CachedSessionSearchTokens = {
    prompt,
    reply,
    title,
    handoffSubject,
    workerTaskId,
    strippedPrompt,
    promptCharLen,
    promptPrefix28,
    replyFingerprints,
    cleanTitle,
    titleLen,
    titleHead20
  }
  if (sessionTokensCache.has(s.id)) sessionTokensCache.delete(s.id)
  sessionTokensCache.set(s.id, entry)
  if (sessionTokensCache.size > MAX_SESSION_FP_CACHE) {
    const oldest = sessionTokensCache.keys().next().value
    if (oldest !== undefined) sessionTokensCache.delete(oldest)
  }
  return entry
}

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
    .replace(/\[(?:Image|Attachment|File)(?:\s*#?\d+)?\]/gi, ' ')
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

function extractWorkerTaskId(rawPrompt: string | null | undefined): string {
  const m = (rawPrompt || '').match(/\bYour task ID is:\s*(task_[a-z0-9_-]{6,})\b/i)
  return m ? m[1].toLowerCase() : ''
}

function extractAllTaskIds(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(WORKER_TASK_ID_RE)) {
    out.add(m[0].toLowerCase())
  }
  return out
}

function stripWorkerPreambleForMatch(rawPrompt: string): string {
  const trimmed = rawPrompt.trimStart()
  if (!WORKER_PREAMBLE_HEAD_RE.test(trimmed)) return rawPrompt
  const taskMarker = trimmed.search(/===\s*TASK\s*===/i)
  if (taskMarker >= 0) {
    const after = trimmed.slice(taskMarker).replace(/^===\s*TASK\s*===\s*/i, '').trim()
    if (after) return after
  }
  return ''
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
  let outgoingHandoffIndent: number | null = null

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
      outgoingHandoffIndent = null
    }
    if (transcriptIndent === null && TRANSCRIPT_CONTAINER_RE.test(rest)) {
      transcriptIndent = indent
      outgoingHandoffIndent = null
      continue
    }

    const msgMatch = rest.match(MSG_INDEX_BTN_RE)
    if (msgMatch) {
      const promptText = msgMatch[1].trim()
      if (promptText) messagePrompts.push(promptText)
      continue
    }

    if (transcriptIndent !== null) {
      if (outgoingHandoffIndent !== null && indent <= outgoingHandoffIndent) {
        outgoingHandoffIndent = null
      }
      if (outgoingHandoffIndent !== null) continue
      if (OUTGOING_HANDOFF_NODE_RE.test(rest)) {
        outgoingHandoffIndent = indent
        continue
      }

      const textMatch = rest.match(/^(?:text|button)\s+(.+)$/i)
      if (textMatch) {
        const piece = textMatch[1].trim()
        if (
          piece &&
          !OUTGOING_HANDOFF_PILL_TEXT_RE.test(piece) &&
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

export interface SessionFallbackContent {
  prompt?: string
  reply?: string
}

export interface MatchActiveSessionOptions {
  /** Prior-turn prompt/reply fingerprints per session id so short follow-ups ("要做") in thinking state still match visible history. */
  fallbackContentById?: ReadonlyMap<string, SessionFallbackContent>
  /**
   * True (default) when `focusedWorkspaceId`/`focusedWorkspace` came from Orca's authoritative host
   * workspace context. False when it was synthetically aligned from a previous AX probe on a Bot view,
   * preventing a 1-session Bot from trapping single-session fallback when the user switches to another Bot.
   */
  workspaceAuthoritative?: boolean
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
  probe: ActiveChatTabProbeResult,
  options?: MatchActiveSessionOptions
): string | null {
  if (probe.kind !== 'chat_content') return null
  if (sessions.length === 0) return null

  const fallbackById = options?.fallbackContentById
  const hasWsFocus = Boolean(focusedWorkspaceId || focusedWorkspace)
  const scoped = hasWsFocus
    ? sessions.filter((s) => sessionMatchesFocusedWorkspace(s, focusedWorkspaceId, focusedWorkspace))
    : []

  const normPrompts = probe.messagePrompts.map((p) => normalizeReadableText(p)).filter(Boolean)
  const lastPrompt = normPrompts.length > 0 ? normPrompts[normPrompts.length - 1] : ''
  const firstPrompt = normPrompts.length > 0 ? normPrompts[0] : ''
  const normTranscript = normalizeReadableText(probe.transcriptText)
  const combinedHaystack = `${normPrompts.join(' ')} ${normTranscript}`.trim()
  const visibleTaskIds = extractAllTaskIds(combinedHaystack)
  const hasIncomingHandoffMarker = INCOMING_HANDOFF_TRANSCRIPT_RE.test(normTranscript)

  const scoreCandidates = (
    candidates: readonly LiveSession[],
    allowSingleSessionFallback: boolean,
    minScore: number
  ): string | null => {
    if (candidates.length === 0) return null
    const scored: { session: LiveSession; score: number }[] = []

    for (const s of candidates) {
      let score = 0
      const tok = getSessionSearchTokens(s)
      const fallback = fallbackById?.get(s.id)
      const isHandoffChild = Boolean(s.parentSessionId || s.promptMailType === 'handoff' || tok.handoffSubject)

      // 0. Exact structured worker task ID discrimination:
      // Prevents two workers in the same worktree (sharing identical preamble & title prefixes) from colliding!
      const effectiveWorkerTaskId = tok.workerTaskId || extractWorkerTaskId(fallback?.prompt)
      if (effectiveWorkerTaskId && visibleTaskIds.size > 0) {
        if (visibleTaskIds.has(effectiveWorkerTaskId)) {
          score += 250
        } else {
          continue
        }
      }

      // 1. Evaluate reply fingerprints & title-vs-firstPrompt first so we know whether this session
      //    has independent own-chat corroboration (critical for preventing a parent Bot's transcript
      //    quoting an outgoing handoff subject from hijacking active focus onto the child Bot).
      let replyHits = 0
      const effectiveReplyFingerprints =
        tok.replyFingerprints.length > 0
          ? tok.replyFingerprints
          : fallback?.reply?.trim()
            ? buildTextFingerprints(fallback.reply)
            : []
      if (effectiveReplyFingerprints.length > 0 && normTranscript.length >= 16) {
        for (const fp of effectiveReplyFingerprints) {
          if (normTranscript.includes(fp)) replyHits += 1
        }
        if (replyHits >= 2) {
          score += 200
        } else if (replyHits === 1) {
          score += 160
        }
      }

      let titleMatchedFirstPrompt = false
      if (tok.titleLen >= 8 && firstPrompt) {
        if (firstPrompt.startsWith(tok.titleHead20) || firstPrompt.includes(tok.cleanTitle)) {
          score += 90
          titleMatchedFirstPrompt = true
        }
      }

      // 2. Prompt / Handoff subject match against message outline & transcript.
      let promptMatchedInOutline = false
      let promptMatchedInTranscript = false
      if (tok.promptCharLen >= 6) {
        const prefix28 = tok.promptPrefix28
        if (
          lastPrompt &&
          (lastPrompt === tok.strippedPrompt ||
            lastPrompt.startsWith(prefix28) ||
            (lastPrompt.length >= 10 &&
              (tok.strippedPrompt.startsWith(lastPrompt.slice(0, 28)) ||
                tok.strippedPrompt.includes(lastPrompt.slice(0, 24)) ||
                lastPrompt.includes(prefix28))))
        ) {
          score += 200
          promptMatchedInOutline = true
        } else if (
          normPrompts.some(
            (p) =>
              p === tok.strippedPrompt ||
              p.startsWith(prefix28) ||
              (p.length >= 10 &&
                (tok.strippedPrompt.startsWith(p.slice(0, 24)) ||
                  tok.strippedPrompt.includes(p.slice(0, 24)) ||
                  p.includes(prefix28)))
          )
        ) {
          score += 150
          promptMatchedInOutline = true
        } else if (prefix28.length >= 10 && normTranscript.includes(prefix28)) {
          promptMatchedInTranscript = true
        }
      } else if (s.rawState === 'working' && tok.strippedPrompt.length >= 1 && lastPrompt && lastPrompt === tok.strippedPrompt) {
        // Short follow-up prompt (e.g. "要做", "A", "继续") in working/thinking state:
        // combine exact short tail match (+50 tie-breaker, insufficient alone) with prior-turn prompt history.
        score += 50
      }

      // Consult prior-turn fallback prompt whenever current prompt is short OR did not match the visible
      // outline (e.g. parent Bot's latest `prompt` was overwritten by an internal child handoff ack).
      if (!promptMatchedInOutline) {
        const fbPromptRaw = (fallback?.prompt || '').trim()
        if (fbPromptRaw) {
          const fbPrompt = normalizeReadableText(stripWorkerPreambleForMatch(fbPromptRaw).replace(HANDOFF_HEADER_RE, ' '))
          const fbChars = Array.from(fbPrompt)
          if (fbChars.length >= 6) {
            const fbPrefix28 = fbChars.slice(0, 28).join('')
            if (
              normPrompts.some(
                (p) =>
                  p === fbPrompt ||
                  p.startsWith(fbPrefix28) ||
                  (p.length >= 10 &&
                    (fbPrompt.startsWith(p.slice(0, 24)) ||
                      fbPrompt.includes(p.slice(0, 24)) ||
                      p.includes(fbPrefix28)))
              )
            ) {
              score += 150
              promptMatchedInOutline = true
            } else if (!promptMatchedInTranscript && tok.promptCharLen < 6 && fbPrefix28.length >= 10 && normTranscript.includes(fbPrefix28)) {
              score += 110
            }
          }
        }
      }

      const hasOwnChatEvidence =
        promptMatchedInOutline || replyHits > 0 || titleMatchedFirstPrompt || hasIncomingHandoffMarker
      const handoffSubjectMatched =
        Boolean(tok.handoffSubject && tok.handoffSubject.length >= 6 && normTranscript.includes(tok.handoffSubject))
      if (handoffSubjectMatched) {
        // Require own-chat corroboration (incoming `消息来自`/`Message from` header, own reply, or outline)
        // before granting full handoff score; bare subject text echoed inside a parent Bot's transcript
        // stays below the match threshold and never double-counts with `promptPrefix28`.
        score += hasOwnChatEvidence ? 150 : 70
      } else if (promptMatchedInTranscript && !promptMatchedInOutline) {
        score += isHandoffChild && !hasOwnChatEvidence ? 70 : 110
      }

      // 3. Single-session workspace confirmation when native chat pane definitely shows active messages.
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
  const scopedHit = scoreCandidates(scoped, options?.workspaceAuthoritative !== false, 80)
  if (scopedHit) return scopedHit

  // When host `workspace.readContext` is null (common on Bot Home chats in Orca) or lags behind
  // a native Bot tab switch, fall back to strict high-confidence content-fingerprint matching
  // across all live sessions (requires exact prompt/handoff/reply match >= 140, never guesses).
  return scoreCandidates(sessions, false, 140)
}
