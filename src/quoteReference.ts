// Card one-click quote reference formatter, native chat composer safety inspector, and macOS paste-append injector.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { getLocale, interruptionLabel, localizeSentinelText, t, type Locale } from './i18n/index'
import type { ReviewCard } from './protocol'
import { findNativeChatAnchorInTree, parseFocusedElementFromTree } from './turnLocate'

export const QUOTE_SUMMARY_MAX_CHARS = 128
export const QUOTE_TITLE_MAX_CHARS = 80
export const ORCA_APP_BUNDLE_ID = 'com.stablyai.orca'
export const QUOTE_COMPUTER_SESSION_ID = 'board-pro-card-quote'

const LEGACY_TITLE_PREFIX_RE =
  /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_PREFIX_RE = /^\d{4}\s*[|｜]\s*/
const COMPOSER_PLACEHOLDER_RE = /^(?:有问题尽管问|Ask anything|Type a message|发消息|输入消息)/i
const FORBIDDEN_COMPOSER_NODE_RE = /(?:在聊天中查找|在对话中查找|Find in chat|搜索|Search|筛选|Filter)/i
const FORBIDDEN_ANCESTOR_RE =
  /^(?:(?:container|HTML 内容|web area)\s+(?:Orca\s+)?Board\s+Pro(?:\s|$)|(?:HTML 内容|web area)\s+(?!Orca(?:\s|$))|(?:container|group|navigation|outline|scroll area|splitter|toolbar)\s+(?:侧边栏|Sidebar|工作区|Workspaces|导航|Navigation|查找|Find)(?:\s|$)|navigation(?:\s|$))/i

export interface FormatQuoteOptions {
  locale?: Locale
  maxSummaryChars?: number
  maxTitleChars?: number
}

export interface NativeComposerTargetInfo {
  /** True only when a native chat pane is rendered and composerIndex passes all safety checks. */
  safe: boolean
  composerIndex: number | null
  chatReady: boolean
  /** Current text reported by AX `Value:` when available (null if unavailable). */
  existingValue: string | null
  /** True when the AX tree indicates the composer already contains non-empty user text. */
  hasExistingContent: boolean
  reason?: 'chat_not_ready' | 'composer_not_found' | 'unsafe_composer_container'
}

export type QuoteInsertFallbackReason =
  | 'empty_text'
  | 'unsupported_platform'
  | 'permission_denied'
  | 'window_not_ready'
  | 'composer_not_found'
  | 'focus_not_confirmed'
  | 'paste_failed'

export interface QuoteStepTiming {
  name: string
  ms: number
}

export interface QuoteInsertTimings {
  totalMs: number
  steps: QuoteStepTiming[]
}

export interface InsertQuoteIntoComposerResult {
  ok: boolean
  mode: 'inserted' | 'clipboard'
  text: string
  clipboardWritten?: boolean
  reason?: QuoteInsertFallbackReason
  detail?: string
  timings?: QuoteInsertTimings
}

export interface RunOrcaJsonLikeResult {
  ok: boolean
  result?: unknown
  error?: string
}

export interface InsertQuoteComposerDeps {
  platform?: string
  runOrcaJson: (args: string[], timeoutMs?: number) => Promise<RunOrcaJsonLikeResult>
  sleep?: (ms: number) => Promise<void>
  writeClipboard?: (text: string) => Promise<boolean>
  shouldRetryClickWithRestoreWindow?: (error: string | null | undefined) => boolean
  /** Optional cached Orca window id to skip the extra `list-windows` CLI call on hot clicks. */
  cachedWindowId?: number | null
  /** Callback invoked when a visible Orca window id is resolved or invalidated. */
  onWindowIdResolved?: (windowId: number | null) => void
  /** Monotonic millisecond clock for timing instrumentation (defaults to performance.now / Date.now). */
  now?: () => number
}

interface AxLineNode {
  indent: number
  index: number
  rest: string
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function stripLegacyTitlePrefixLocal(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_TITLE_PREFIX_RE, '').trim()
  s = s.replace(LEGACY_DATE_PREFIX_RE, '').trim()
  return s
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  if (maxChars <= 1) return chars.slice(0, maxChars).join('')
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
}

function normalizeInlineMeta(raw: string | null | undefined, maxChars?: number): string {
  const clean = (raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return maxChars ? truncateChars(clean, maxChars) : clean
}

function cleanBareSessionId(id: string | null | undefined): string {
  return (id || '')
    .replace(/^chat:/i, '')
    .replace(/^orca_session_id:/i, '')
    .trim()
}

function formatOrcaSessionRef(id: string | null | undefined): string {
  const bare = cleanBareSessionId(id)
  if (!bare) return ''
  return `orca_session_id:${bare}`
}

/**
 * Strips markdown noise, flattens line breaks & excess whitespace into a compact single-line summary,
 * and truncates cleanly at `maxChars` Unicode characters (default 128, within 100–140 chars).
 */
export function sanitizeQuoteSummary(raw: string | null | undefined, maxChars = QUOTE_SUMMARY_MAX_CHARS): string {
  const input = (raw || '').trim()
  if (!input) return ''
  if (/^NO_REPLY$/i.test(input)) return ''

  const cleaned = input
    // Remove fenced code block delimiters while keeping inner text readable.
    .replace(/```[^\n\r]*\r?\n?/g, ' ')
    .replace(/~~~[^\n\r]*\r?\n?/g, ' ')
    // Replace markdown images/links with readable text.
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    // Strip leading markdown block markers line-by-line.
    .replace(/^[ \t]*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
    // Strip common inline emphasis/code delimiters.
    .replace(/(\*\*|__|~~|`)/g, '')
    // Collapse all line breaks, tabs, and repeated spaces into a single space.
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned || /^NO_REPLY$/i.test(cleaned)) return ''
  return truncateChars(cleaned, maxChars)
}

/** Extracts the highest-signal single-line summary from a ReviewCard (empty string if none). */
export function extractCardQuoteSummary(
  card: Pick<ReviewCard, 'kind' | 'needsDecision' | 'itemQuestions' | 'itemContext' | 'pendingQuestions' | 'replyPreview' | 'promptPreview' | 'interruption'>,
  maxChars = QUOTE_SUMMARY_MAX_CHARS
): string {
  const candidates: (string | undefined)[] =
    card.kind === 'item'
      ? [card.itemQuestions?.[0]?.prompt, card.itemContext, card.replyPreview]
      : [
          card.needsDecision ? card.pendingQuestions?.[0]?.prompt : undefined,
          card.replyPreview,
          card.promptPreview,
          card.interruption?.detail
        ]

  for (const cand of candidates) {
    const clean = sanitizeQuoteSummary(cand, maxChars)
    if (clean) return clean
  }
  return ''
}

/** Resolves a concise localized status label for the quote metadata line. */
export function formatQuoteCardStatus(
  card: Pick<ReviewCard, 'kind' | 'bucket' | 'needsDecision' | 'interruption' | 'workingPhase' | 'waitingForChildren' | 'isTurnSnapshot'>,
  locale: Locale = getLocale()
): string {
  if (card.kind === 'item') {
    return t('quote.status.needsYou', undefined, locale)
  }
  if (card.bucket === 'working') {
    if (card.workingPhase === 'waiting_children' || card.waitingForChildren) {
      return t('quote.status.waitingChildren', undefined, locale)
    }
    return t('quote.status.working', undefined, locale)
  }
  if (card.bucket === 'snoozed') {
    return t('quote.status.snoozed', undefined, locale)
  }
  if (card.bucket === 'done') {
    return card.isTurnSnapshot
      ? t('quote.status.pastTurn', undefined, locale)
      : t('quote.status.done', undefined, locale)
  }
  // bucket === 'review'
  if (card.needsDecision) {
    return t('quote.status.needsDecision', undefined, locale)
  }
  const base = t('quote.status.review', undefined, locale)
  if (card.interruption) {
    const reason = interruptionLabel(card.interruption.kind, locale) || card.interruption.label
    if (reason) {
      return locale === 'zh' ? `${base}·${reason}` : `${base} · ${reason}`
    }
  }
  return base
}

/**
 * Formats a ReviewCard into a compact 1–2 line reference string ready to insert into an Orca chat composer.
 * Preserves machine-readable identifiers (`Bot:<name>`, `chat:<bareId>`, `session:orca_session_id:<id>`, `item:<n>`)
 * across locales and omits the summary line completely when no summary is available.
 */
export function formatCardQuoteReference(card: ReviewCard, opts: FormatQuoteOptions = {}): string {
  const locale = opts.locale ?? getLocale()
  const maxSummaryChars = opts.maxSummaryChars ?? QUOTE_SUMMARY_MAX_CHARS
  const maxTitleChars = opts.maxTitleChars ?? QUOTE_TITLE_MAX_CHARS

  const strippedTitle = stripLegacyTitlePrefixLocal(card.title) || card.title
  const localizedTitle = localizeSentinelText(strippedTitle, locale)
  const title = normalizeInlineMeta(localizedTitle, maxTitleChars) || t('common.untitledChat', undefined, locale)

  const prefix = t('quote.prefix', undefined, locale)
  const workspaceLabel = t('quote.workspaceLabel', undefined, locale)
  const statusLabel = t('quote.statusLabel', undefined, locale)
  const summaryLabel = t('quote.summaryLabel', undefined, locale)
  const statusText = formatQuoteCardStatus(card, locale)

  const metaParts: string[] = [`${prefix}: ${title}`]
  const effectiveSessionId = card.isTurnSnapshot && card.sourceSessionId ? card.sourceSessionId : card.id

  if (card.kind === 'item') {
    const botName = normalizeInlineMeta(card.botName)
    const workspaceName = normalizeInlineMeta(localizeSentinelText(card.workspace || card.repo || '', locale))
    if (botName) {
      metaParts.push(`Bot:${botName}`)
    } else if (workspaceName) {
      metaParts.push(`${workspaceLabel}:${workspaceName}`)
    }

    const itemToken =
      typeof card.itemNumber === 'number' && card.itemNumber > 0
        ? `item:${card.itemNumber}`
        : card.id.startsWith('item:')
          ? card.id
          : `item:${normalizeInlineMeta(card.itemUid || card.id)}`
    metaParts.push(itemToken)

    if (card.itemChatId) {
      const bareChat = cleanBareSessionId(card.itemChatId)
      if (bareChat) {
        if (botName || card.isBotChat) {
          metaParts.push(`chat:${bareChat}`)
        } else {
          metaParts.push(`session:${formatOrcaSessionRef(card.itemChatId)}`)
        }
      }
    }
  } else if (card.isBotChat || Boolean(card.botName)) {
    const botName = normalizeInlineMeta(card.botName || localizeSentinelText(card.workspace || '', locale))
    if (botName) {
      metaParts.push(`Bot:${botName}`)
    }
    const bareChat = cleanBareSessionId(effectiveSessionId)
    if (bareChat) {
      metaParts.push(`chat:${bareChat}`)
    }
  } else {
    const workspaceName = normalizeInlineMeta(localizeSentinelText(card.workspace || card.repo || '', locale))
    if (workspaceName) {
      metaParts.push(`${workspaceLabel}:${workspaceName}`)
    }
    const sessionRef = formatOrcaSessionRef(effectiveSessionId)
    if (sessionRef) {
      metaParts.push(`session:${sessionRef}`)
    }
  }

  metaParts.push(`${statusLabel}:${statusText}`)
  const headerLine = `[${metaParts.join(' | ')}]`

  const summary = extractCardQuoteSummary(card, maxSummaryChars)
  if (!summary) return headerLine
  return `${headerLine}\n${summaryLabel}: ${summary}`
}

// --- Native Chat Composer Safety Inspector (AX Tree) ---

function parseAxLines(treeText: string): AxLineNode[] {
  const nodes: AxLineNode[] = []
  for (const line of treeText.split(/\r?\n/)) {
    const m = line.match(/^(\t*)(\d+)\s+(.+)$/)
    if (!m) continue
    nodes.push({
      indent: m[1].length,
      index: Number(m[2]),
      rest: m[3].trim()
    })
  }
  return nodes
}

function extractComposerValueFromRest(rest: string): string | null {
  const m = rest.match(/,\s*Value:\s*(.*)$/)
  if (!m) return null
  const val = m[1]
  if (!val || !val.trim()) return ''
  // Ignore AX placeholder text mirrored into Value on some webviews.
  if (COMPOSER_PLACEHOLDER_RE.test(val.trim()) && rest.includes(val.trim().slice(0, 12))) {
    const beforeValue = rest.slice(0, m.index ?? 0)
    if (beforeValue.includes(val.trim())) return ''
  }
  return val
}

function extractComposerDescendantText(nodes: readonly AxLineNode[], targetPos: number): string | null {
  const baseIndent = nodes[targetPos].indent
  const chunks: string[] = []
  for (let i = targetPos + 1; i < nodes.length; i += 1) {
    const n = nodes[i]
    if (n.indent <= baseIndent) break
    const textMatch = n.rest.match(/^text\s+(.+)$/i)
    if (textMatch) {
      const piece = textMatch[1]
      if (piece && !COMPOSER_PLACEHOLDER_RE.test(piece.trim())) {
        chunks.push(piece)
      }
    }
  }
  if (chunks.length === 0) return null
  return chunks.join('\n')
}

function hasForbiddenComposerAncestor(nodes: readonly AxLineNode[], targetPos: number): boolean {
  let curIndent = nodes[targetPos].indent
  for (let i = targetPos - 1; i >= 0; i -= 1) {
    const n = nodes[i]
    if (n.indent < curIndent) {
      curIndent = n.indent
      if (FORBIDDEN_ANCESTOR_RE.test(n.rest)) {
        return true
      }
      if (/(?:在聊天中查找|在对话中查找|Find in chat)/i.test(n.rest)) {
        return true
      }
    }
  }
  return false
}

/**
 * Inspects an Orca Accessibility tree snapshot to verify a safe native chat composer target.
 * Reuses `findNativeChatAnchorInTree` and adds strict ancestor/role guards so we NEVER target
 * a plugin panel, sidebar, search box, or Find-in-chat bar.
 */
export function inspectNativeComposerInTree(treeText: string): NativeComposerTargetInfo {
  const anchor = findNativeChatAnchorInTree(treeText)
  if (!anchor.chatReady) {
    return {
      safe: false,
      composerIndex: null,
      chatReady: false,
      existingValue: null,
      hasExistingContent: false,
      reason: 'chat_not_ready'
    }
  }
  if (anchor.composerIndex === null) {
    return {
      safe: false,
      composerIndex: null,
      chatReady: true,
      existingValue: null,
      hasExistingContent: false,
      reason: 'composer_not_found'
    }
  }

  const nodes = parseAxLines(treeText)
  const targetPos = nodes.findIndex((n) => n.index === anchor.composerIndex)
  if (targetPos === -1) {
    return {
      safe: false,
      composerIndex: null,
      chatReady: true,
      existingValue: null,
      hasExistingContent: false,
      reason: 'composer_not_found'
    }
  }

  const targetNode = nodes[targetPos]
  if (!/^text entry area\b/i.test(targetNode.rest) || FORBIDDEN_COMPOSER_NODE_RE.test(targetNode.rest)) {
    return {
      safe: false,
      composerIndex: null,
      chatReady: true,
      existingValue: null,
      hasExistingContent: false,
      reason: 'unsafe_composer_container'
    }
  }
  if (hasForbiddenComposerAncestor(nodes, targetPos)) {
    return {
      safe: false,
      composerIndex: null,
      chatReady: true,
      existingValue: null,
      hasExistingContent: false,
      reason: 'unsafe_composer_container'
    }
  }

  const attrValue = extractComposerValueFromRest(targetNode.rest)
  const descendantValue = extractComposerDescendantText(nodes, targetPos)
  const existingValue =
    attrValue !== null && attrValue.trim().length > 0
      ? attrValue
      : descendantValue !== null
        ? descendantValue
        : attrValue
  const hasExistingContent = Boolean(existingValue && existingValue.trim().length > 0)
  return {
    safe: true,
    composerIndex: anchor.composerIndex,
    chatReady: true,
    existingValue,
    hasExistingContent
  }
}

/**
 * Builds the exact payload to append into the composer at cursor end.
 * When existing text is present and does not end with a newline, prefixes `\n` so user draft text
 * is never overwritten or jammed onto the same line.
 */
export function buildComposerPastePayload(quoteText: string, existingValue: string | null): string {
  if (!existingValue || existingValue.trim().length === 0) {
    return quoteText
  }
  if (/\r?\n$/.test(existingValue)) {
    return quoteText
  }
  return `\n${quoteText}`
}

function isPermissionDeniedError(err: string | null | undefined): boolean {
  return /permission|accessibility|not authorized|辅助功能|权限/i.test(err || '')
}

function defaultShouldRetryRestore(err: string | null | undefined): boolean {
  return /window is not frontmost|background|restore-window|offscreen|occluded/i.test(err || '')
}

/** Ensures macOS `pbcopy` runs with UTF-8 locale even under GUI launchd workers (which omit LANG and silently drop CJK). */
export function buildPbcopyEnv(
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const lang = baseEnv.LANG || ''
  const lcCtype = baseEnv.LC_CTYPE || ''
  return {
    ...baseEnv,
    LANG: /utf-?8/i.test(lang) ? lang : 'en_US.UTF-8',
    LC_CTYPE: /utf-?8/i.test(lcCtype) ? lcCtype : 'UTF-8'
  }
}

/** Safely writes UTF-8 text to macOS system clipboard via `pbcopy` (no shell interpolation). */
export function writeTextToSystemClipboard(text: string): Promise<boolean> {
  if (process.platform !== 'darwin') {
    return Promise.resolve(false)
  }
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }

    try {
      const pbcopyExe = existsSync('/usr/bin/pbcopy') ? '/usr/bin/pbcopy' : 'pbcopy'
      const child = spawn(pbcopyExe, [], {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: buildPbcopyEnv()
      })
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore
        }
        finish(false)
      }, 3000)

      child.on('error', () => {
        clearTimeout(timer)
        finish(false)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        finish(code === 0)
      })
      child.stdin.end(text)
    } catch {
      finish(false)
    }
  })
}

interface AxSnapshotWindowMeta {
  id?: number
  isMinimized?: boolean
  isOffscreen?: boolean
}

interface AxSnapshotResultPayload {
  snapshot?: {
    treeText?: string
    window?: AxSnapshotWindowMeta
    focusedElementId?: number | null
  }
}

function isVisibleWindowMeta(win: AxSnapshotWindowMeta | null | undefined): boolean {
  if (!win) return true
  return !win.isMinimized && !win.isOffscreen
}

function extractSnapshotFromResult(result: unknown): {
  treeText: string
  window?: AxSnapshotWindowMeta
  focusedElementId?: number | null
} {
  const snap = (result as AxSnapshotResultPayload | null)?.snapshot
  return {
    treeText: typeof snap?.treeText === 'string' ? snap.treeText : '',
    window: snap?.window,
    focusedElementId: typeof snap?.focusedElementId === 'number' ? snap.focusedElementId : null
  }
}

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

/**
 * Plan A injector: inserts `quoteText` at the end of Orca's currently rendered native chat composer
 * without overwriting existing user input and strictly NEVER sending Enter/Return.
 * Optimized to avoid redundant `list-windows`, second full AX scans, and unnecessary `Cmd+Down` on empty composers.
 * On any failure or unavailable target, falls back cleanly to clipboard copy.
 */
export async function insertQuoteIntoActiveChatComposer(
  quoteText: string,
  deps: InsertQuoteComposerDeps
): Promise<InsertQuoteIntoComposerResult> {
  const now = deps.now ?? defaultNowMs
  const startedAt = now()
  const steps: QuoteStepTiming[] = []
  const recordStep = (name: string, stepStart: number): void => {
    steps.push({ name, ms: Math.max(0, Math.round(now() - stepStart)) })
  }
  const buildTimings = (): QuoteInsertTimings => ({
    totalMs: Math.max(0, Math.round(now() - startedAt)),
    steps
  })

  const cleanText = (quoteText || '').trim()
  if (!cleanText) {
    return {
      ok: false,
      mode: 'clipboard',
      text: '',
      clipboardWritten: false,
      reason: 'empty_text',
      timings: buildTimings()
    }
  }

  const platform = deps.platform ?? process.platform
  const sleep = deps.sleep ?? defaultSleep
  const writeClipboard = deps.writeClipboard ?? writeTextToSystemClipboard
  const shouldRetryRestore = deps.shouldRetryClickWithRestoreWindow ?? defaultShouldRetryRestore

  const runTimed = async (
    name: string,
    args: string[],
    timeoutMs: number
  ): Promise<RunOrcaJsonLikeResult> => {
    const t0 = now()
    const res = await deps.runOrcaJson(args, timeoutMs)
    recordStep(name, t0)
    return res
  }

  const fallback = async (
    reason: QuoteInsertFallbackReason,
    detail?: string
  ): Promise<InsertQuoteIntoComposerResult> => {
    const t0 = now()
    const clipboardWritten = await writeClipboard(cleanText).catch(() => false)
    recordStep('clipboard-fallback', t0)
    return {
      ok: false,
      mode: 'clipboard',
      text: cleanText,
      clipboardWritten,
      reason,
      ...(detail ? { detail } : {}),
      timings: buildTimings()
    }
  }

  if (platform !== 'darwin') {
    return fallback('unsupported_platform')
  }

  const makeWinArgs = (windowId: number | null): string[] => [
    ...(typeof windowId === 'number' ? ['--window-id', String(windowId)] : []),
    '--session',
    QUOTE_COMPUTER_SESSION_ID
  ]

  let activeWindowId: number | null =
    typeof deps.cachedWindowId === 'number' && Number.isFinite(deps.cachedWindowId) ? deps.cachedWindowId : null

  const readTree = async (
    stepName: string,
    windowId: number | null
  ): Promise<{ ok: boolean; treeText: string; window?: AxSnapshotWindowMeta; error?: string }> => {
    const snap = await runTimed(
      stepName,
      [
        'computer',
        'get-app-state',
        '--app',
        ORCA_APP_BUNDLE_ID,
        ...makeWinArgs(windowId),
        '--no-screenshot',
        '--json'
      ],
      8000
    )
    if (!snap.ok) {
      return { ok: false, treeText: '', error: snap.error }
    }
    const extracted = extractSnapshotFromResult(snap.result)
    return { ok: true, treeText: extracted.treeText, window: extracted.window }
  }

  const resolveVisibleWindowViaList = async (): Promise<{
    ok: boolean
    windowId: number | null
    error?: string
  }> => {
    const winRes = await runTimed(
      'list-windows',
      ['computer', 'list-windows', '--app', ORCA_APP_BUNDLE_ID, '--json'],
      6000
    )
    if (!winRes.ok) {
      return { ok: false, windowId: null, error: winRes.error }
    }
    const windows =
      (winRes.result as { windows?: AxSnapshotWindowMeta[] } | null)?.windows ?? []
    const targetWin = windows.find((w) => typeof w.id === 'number' && !w.isMinimized && !w.isOffscreen)
    if (!targetWin || typeof targetWin.id !== 'number') {
      return { ok: false, windowId: null, error: 'No visible Orca window' }
    }
    return { ok: true, windowId: targetWin.id }
  }

  // 1. Direct AX snapshot (skips `list-windows` on hot path; falls back to `list-windows` only if stale/hidden).
  let initialSnap = await readTree('get-app-state', activeWindowId)
  const needsWindowRefresh =
    (!initialSnap.ok && !isPermissionDeniedError(initialSnap.error)) ||
    (initialSnap.ok && initialSnap.window && !isVisibleWindowMeta(initialSnap.window))

  if (needsWindowRefresh) {
    deps.onWindowIdResolved?.(null)
    const listed = await resolveVisibleWindowViaList()
    if (!listed.ok || listed.windowId === null) {
      const errMsg = listed.error || initialSnap.error
      return fallback(isPermissionDeniedError(errMsg) ? 'permission_denied' : 'window_not_ready', errMsg)
    }
    activeWindowId = listed.windowId
    deps.onWindowIdResolved?.(activeWindowId)
    initialSnap = await readTree('get-app-state-retry', activeWindowId)
  }

  if (!initialSnap.ok) {
    return fallback(
      isPermissionDeniedError(initialSnap.error) ? 'permission_denied' : 'window_not_ready',
      initialSnap.error
    )
  }
  if (initialSnap.window && !isVisibleWindowMeta(initialSnap.window)) {
    deps.onWindowIdResolved?.(null)
    return fallback('window_not_ready', 'No visible Orca window')
  }
  if (typeof initialSnap.window?.id === 'number') {
    activeWindowId = initialSnap.window.id
    deps.onWindowIdResolved?.(activeWindowId)
  }

  // 2. Verify safe native chat composer target (rejects plugin panel / sidebar / find bar).
  const composerInfo = inspectNativeComposerInTree(initialSnap.treeText)
  if (!composerInfo.safe || composerInfo.composerIndex === null) {
    return fallback('composer_not_found', composerInfo.reason)
  }

  const winArgs = makeWinArgs(activeWindowId)

  // 3. Focus the verified native chat composer.
  //    On an empty composer, `--click-count 2` forces synthetic mouse delivery (~745ms) instead of AXPress
  //    which triggers Orca's ~1.5s `suspected_noop` retry loop when the AX tree stays unchanged;
  //    when existing draft text is present, keep a single click so no word is ever selected.
  const clickArgs = [
    'computer',
    'click',
    '--app',
    ORCA_APP_BUNDLE_ID,
    ...winArgs,
    '--element-index',
    String(composerInfo.composerIndex),
    ...(composerInfo.hasExistingContent ? [] : ['--click-count', '2']),
    '--no-screenshot',
    '--json'
  ]
  let clickRes = await runTimed('click-composer', clickArgs, 6000)
  if (!clickRes.ok && shouldRetryRestore(clickRes.error)) {
    clickRes = await runTimed('click-composer-restore', [...clickArgs, '--restore-window'], 6000)
  }
  if (!clickRes.ok) {
    return fallback(
      isPermissionDeniedError(clickRes.error) ? 'permission_denied' : 'focus_not_confirmed',
      clickRes.error
    )
  }

  // 4. Verify AX focus landed on the native chat composer:
  //    Fast path A: `click` returned `focusedElementId === composerInfo.composerIndex` (or focused footer line
  //    matching the already-verified safe composer index in a diff snapshot) -> 0 extra subprocesses, 0ms sleep.
  //    Fast path B: `click` returned a full tree confirming focus on a safe native composer.
  //    Fallback path: if focus hasn't converged yet or snapshot was omitted, wait 30ms and run one verification snapshot.
  const checkFocusFromSnapshot = (
    treeText: string,
    focusedElementId: number | null | undefined,
    allowDiffMatch: boolean
  ): { confirmed: boolean; postComposer: NativeComposerTargetInfo; focusedDesc?: string } => {
    const focused = treeText ? parseFocusedElementFromTree(treeText) : null

    // If `click` returned a compact diff snapshot (no full tree) that explicitly confirms focus landed on
    // the exact `composerInfo.composerIndex` we just validated in step 2, accept safely without re-scanning.
    if (allowDiffMatch) {
      const idMatchesVerifiedComposer =
        focusedElementId === composerInfo.composerIndex ||
        (Boolean(focused) &&
          !focused!.inPluginPanel &&
          !FORBIDDEN_COMPOSER_NODE_RE.test(focused!.description) &&
          focused!.index === composerInfo.composerIndex &&
          /^text entry area\b/i.test(focused!.description))
      const treeShowsNoUnsafeFocus =
        !focused || (!focused.inPluginPanel && !FORBIDDEN_COMPOSER_NODE_RE.test(focused.description))
      if (idMatchesVerifiedComposer && treeShowsNoUnsafeFocus) {
        // Also check if a full tree was included so we pick up any fresh `existingValue`.
        const fullInfo = treeText ? inspectNativeComposerInTree(treeText) : null
        return {
          confirmed: true,
          postComposer: fullInfo && fullInfo.safe ? fullInfo : composerInfo,
          focusedDesc: focused?.description
        }
      }
    }

    if (!treeText) {
      return {
        confirmed: false,
        postComposer: {
          safe: false,
          composerIndex: null,
          chatReady: false,
          existingValue: null,
          hasExistingContent: false,
          reason: 'chat_not_ready'
        }
      }
    }
    const postComposer = inspectNativeComposerInTree(treeText)
    const focusMatchesComposer =
      Boolean(focused) &&
      !focused!.inPluginPanel &&
      !FORBIDDEN_COMPOSER_NODE_RE.test(focused!.description) &&
      (focused!.index === composerInfo.composerIndex ||
        (postComposer.safe && focused!.index === postComposer.composerIndex) ||
        /^text entry area\b/i.test(focused!.description))
    return {
      confirmed: Boolean(focusMatchesComposer && postComposer.safe),
      postComposer,
      focusedDesc: focused?.description
    }
  }

  const clickSnap = extractSnapshotFromResult(clickRes.result)
  let focusCheck = checkFocusFromSnapshot(clickSnap.treeText, clickSnap.focusedElementId, true)

  if (!focusCheck.confirmed) {
    const tSleep = now()
    await sleep(30)
    recordStep('focus-settle-sleep', tSleep)
    const focusSnap = await readTree('verify-focus-state', activeWindowId)
    if (!focusSnap.ok) {
      return fallback(
        isPermissionDeniedError(focusSnap.error) ? 'permission_denied' : 'focus_not_confirmed',
        focusSnap.error
      )
    }
    focusCheck = checkFocusFromSnapshot(focusSnap.treeText, null, false)
  }

  if (!focusCheck.confirmed) {
    return fallback('focus_not_confirmed', focusCheck.focusedDesc || 'Composer focus not confirmed')
  }

  const postFocusComposer = focusCheck.postComposer
  const effectiveExistingValue =
    postFocusComposer.existingValue !== null ? postFocusComposer.existingValue : composerInfo.existingValue
  const hasExistingDraft = Boolean(effectiveExistingValue && effectiveExistingValue.trim().length > 0)

  // 5. Only move caret to end when composer already contains user draft text (NEVER Cmd+A, NEVER Enter/Return).
  //    When composer is empty, skip `CmdOrCtrl+Down` completely to save an entire CLI subprocess (~500-670ms).
  if (hasExistingDraft) {
    const moveEndRes = await runTimed(
      'move-caret-end',
      [
        'computer',
        'hotkey',
        '--app',
        ORCA_APP_BUNDLE_ID,
        ...winArgs,
        '--key',
        'CmdOrCtrl+Down',
        '--no-screenshot',
        '--json'
      ],
      5000
    )
    if (!moveEndRes.ok && isPermissionDeniedError(moveEndRes.error)) {
      return fallback('permission_denied', moveEndRes.error)
    }
    const tCaretSleep = now()
    await sleep(15)
    recordStep('caret-settle-sleep', tCaretSleep)
  }

  // 6. Paste exact payload (Unicode + multi-line safe) via `orca computer paste-text` — NEVER send Enter/Return!
  const payload = buildComposerPastePayload(cleanText, effectiveExistingValue)

  const pasteRes = await runTimed(
    'paste-text',
    [
      'computer',
      'paste-text',
      '--app',
      ORCA_APP_BUNDLE_ID,
      ...winArgs,
      '--text',
      payload,
      '--no-screenshot',
      '--json'
    ],
    6000
  )
  if (!pasteRes.ok) {
    return fallback(isPermissionDeniedError(pasteRes.error) ? 'permission_denied' : 'paste_failed', pasteRes.error)
  }

  return {
    ok: true,
    mode: 'inserted',
    text: cleanText,
    timings: buildTimings()
  }
}
