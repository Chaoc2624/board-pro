// Background semantic AI title generator for Board Pro.
// Generates pure topic titles (8-18 chars, NO dates, NO rigid "探索/优化" prefixes) from the first 1-3 turns,
// then writes them back via `orca chat rename` / `orca terminal rename`. Time prefixes stay strictly dynamic in UI.
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import type { TitleProviderSetting } from './protocol'
import { JsonRecordMapSizer, STORAGE_SAFE_BUDGET_BYTES } from './storageBudget'

export interface TitleLedgerRecord {
  title: string
  turnCount: number
  updatedAt: number
  /** If true, the title was synthesized after enough clear context (no need to re-title unless forced). */
  settled: boolean
  /** Stable fingerprint of the active task turn for multi-turn Home Chats; changing it invalidates the cached title. */
  turnFingerprint?: string
}

export interface TitleUpgradeOptions {
  isHomeChat?: boolean
  turnFingerprint?: string | null
}

export interface BuildTitleContextOptions {
  isHomeChat?: boolean
  currentPrompt?: string | null
}

export interface PersistedTitleLedger {
  version: 1
  records: Record<string, TitleLedgerRecord>
}

export interface TranscriptMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface TitleConfig {
  enabled: boolean
  provider: TitleProviderSetting
  model: string
  apiBaseUrl: string
  apiKey: string
}

export interface TitleContext {
  ready: boolean
  richEnough: boolean
  turnCount: number
  userSamples: string[]
  assistantSample: string
}

const LEGACY_STAMP_RE = /^(?:\d{4}\s*[|｜]\s*)?(?:探索|优化|修复|新建|文档|重构|调研|测试|部署|排查|设计|开发|配置|讨论|咨询|分析|总结)\s*[|｜]\s*/
const LEGACY_DATE_ONLY_RE = /^\d{4}\s*[|｜]\s*/
const VAGUE_ONLY_RE =
  /^(?:ok|好的?|收到|继续|接着做|开始|嗯+|可以|行|同意|符合|没问题|帮我看看|你看这个|看这个|这个|看看这个|帮我改一下|改一下|试试|再试试|\/[a-z0-9_-]+(?:\s+\/[a-z0-9_-]+)*)$/i
const SLASH_CMD_RE = /^\/[a-z0-9_-]+\s*/gi
const URL_RE = /https?:\/\/\S+/gi
const IMAGE_TAG_RE = /\[Image\s*#?\d*\]/gi
const ENVELOPE_RE = /^[-─—–━\s]*From:.*$/gim
const INLINE_ENVELOPE_HEADER_RE = /^[-─—–━\s]*From:[^\n]*?(?:[-─—–━]{2,}\s*|(?=\bSubject\s*:)|\n|$)/gim
const NO_REPLY_RE = /^NO_REPLY$/i

const LEDGER_MAX_RECORDS = 400

export function emptyTitleLedger(): PersistedTitleLedger {
  return { version: 1, records: {} }
}

export function normalizeTitleLedger(raw: unknown): PersistedTitleLedger {
  if (!raw || typeof raw !== 'object') return emptyTitleLedger()
  const obj = raw as { version?: number; records?: Record<string, unknown> }
  if (obj.version !== 1 || !obj.records || typeof obj.records !== 'object') return emptyTitleLedger()
  const records: Record<string, TitleLedgerRecord> = {}
  for (const [id, val] of Object.entries(obj.records)) {
    if (!val || typeof val !== 'object') continue
    const r = val as Partial<TitleLedgerRecord>
    if (typeof r.title !== 'string' || !r.title.trim()) continue
    records[id] = {
      title: r.title.trim(),
      turnCount: typeof r.turnCount === 'number' && Number.isFinite(r.turnCount) ? r.turnCount : 1,
      updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0,
      settled: Boolean(r.settled),
      ...(typeof r.turnFingerprint === 'string' && r.turnFingerprint.trim()
        ? { turnFingerprint: r.turnFingerprint.trim() }
        : {})
    }
  }
  return { version: 1, records }
}

export function rememberTitle(
  prev: PersistedTitleLedger,
  sessionId: string,
  record: TitleLedgerRecord
): PersistedTitleLedger {
  const next = { ...prev.records, [sessionId]: record }
  const entries = Object.entries(next)
  if (entries.length > LEDGER_MAX_RECORDS) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    return { version: 1, records: Object.fromEntries(entries.slice(0, LEDGER_MAX_RECORDS)) }
  }
  return { version: 1, records: next }
}

/** Strips old date/category prefixes like `1211 | 探索 | ` or `1211｜优化｜` from display or raw titles. */
export function stripLegacyStampPrefix(title: string): string {
  let s = (title || '').trim()
  if (!s) return ''
  s = s.replace(LEGACY_STAMP_RE, '').trim()
  s = s.replace(LEGACY_DATE_ONLY_RE, '').trim()
  return s
}

/** Strips Orca Agent Mail `From: ... ────` envelope headers while preserving `Subject:` and task body. */
export function stripMailEnvelopeHeader(raw: string): string {
  const s = (raw || '')
    .replace(INLINE_ENVELOPE_HEADER_RE, ' ')
    .replace(ENVELOPE_RE, ' ')
    .replace(/^[-─—–━\s]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s
}

function hashFingerprintText(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

/** Strips slash commands, image placeholders, URLs, and mail envelopes to judge real semantic substance. */
export function extractSemanticText(raw: string): string {
  return stripMailEnvelopeHeader(raw)
    .replace(IMAGE_TAG_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(SLASH_CMD_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Computes a stable turn fingerprint for a multi-turn Home Chat so:
 * - Switching to a new concrete task prompt (human or Agent Mail/Item) produces a new fingerprint and invalidates the old title.
 * - Vague follow-ups (e.g. "/short", "继续", "ok") or streaming ticks preserve `existingFingerprint` to avoid redundant AI churn.
 */
export function computeHomeChatTurnFingerprint(input: {
  prompt?: string | null
  lastAssistantMessage?: string | null
  existingFingerprint?: string | null
}): string | null {
  const cleanPrompt = stripMailEnvelopeHeader(input.prompt || '')
  if (cleanPrompt && !isVagueOpeningMessage(cleanPrompt)) {
    const keyText = cleanPrompt.slice(0, 180).toLowerCase()
    return `p:${hashFingerprintText(keyText)}`
  }
  const existing = (input.existingFingerprint || '').trim()
  if (existing) return existing

  const cleanAssistant = stripMailEnvelopeHeader(input.lastAssistantMessage || '')
  if (cleanAssistant && !NO_REPLY_RE.test(cleanAssistant) && extractSemanticText(cleanAssistant).length >= 24) {
    const keyText = cleanAssistant.slice(0, 160).toLowerCase()
    return `a:${hashFingerprintText(keyText)}`
  }
  return null
}

/** Resolves the effective display title for a Bot Home Chat from local title ledger without mutating Orca's native Home title. */
export function resolveHomeChatDisplayTitle(
  input: {
    prompt?: string | null
    lastAssistantMessage?: string | null
  },
  ledgerRec?: TitleLedgerRecord
): { title: string; turnFingerprint: string | null; stale: boolean } {
  const turnFingerprint = computeHomeChatTurnFingerprint({
    prompt: input.prompt,
    lastAssistantMessage: input.lastAssistantMessage,
    existingFingerprint: ledgerRec?.turnFingerprint
  })
  const cachedTitle = (ledgerRec?.title || '').trim()
  const isPlaceholder = !cachedTitle || /^(?:主聊天|Home|Home Chat)$/i.test(cachedTitle)
  if (!isPlaceholder) {
    const fpMatches =
      !turnFingerprint || !ledgerRec?.turnFingerprint || ledgerRec.turnFingerprint === turnFingerprint
    if (fpMatches) {
      return { title: cachedTitle, turnFingerprint, stale: false }
    }
    return { title: '主聊天', turnFingerprint, stale: true }
  }
  return { title: '主聊天', turnFingerprint, stale: false }
}

/** True when a user opening line is too short/vague (e.g. "继续", "/plan 你看这个", only a link). */
export function isVagueOpeningMessage(raw: string): boolean {
  const sem = extractSemanticText(raw)
  if (!sem) return true
  if (VAGUE_ONLY_RE.test(sem)) return true
  if (sem.length < 10) return true
  if (/^(?:你看|看下|看看|帮我看|参考)(?:这个|这几个|这张|上面|下面)?(?:截图|图|链接|帖子)?[，,。.！!？?]*$/.test(sem)) {
    return true
  }
  return false
}

/** True when a current tab title looks like an unpolished raw prompt, slash command, legacy stamp, or generic placeholder. */
export function titleNeedsAiUpgrade(
  currentTitle: string,
  ledgerRec?: TitleLedgerRecord,
  opts?: TitleUpgradeOptions
): boolean {
  const trimmed = (currentTitle || '').trim()
  if (opts?.isHomeChat) {
    const fp = (opts.turnFingerprint || '').trim()
    if (fp) {
      if (!ledgerRec) return true
      if (ledgerRec.turnFingerprint !== fp) return true
      return !ledgerRec.settled
    }
    if (ledgerRec?.settled && trimmed && !/^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) {
      return false
    }
    if (!trimmed || /^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) return true
    return !ledgerRec
  }

  if (!trimmed) return true
  if (/^(?:New Chat|Antigravity Chat|Claude Chat|Codex Chat)$/i.test(trimmed)) return false
  if (/^(?:任务[:：]|跟进(?:优化)?任务[:：]|You are working inside Orca)/i.test(trimmed)) return false
  if (/^(?:主聊天|Home|Home Chat)$/i.test(trimmed)) return true

  // Respect user's manual rename if they changed it away from our last written title.
  if (ledgerRec && ledgerRec.title && trimmed !== ledgerRec.title && !LEGACY_STAMP_RE.test(trimmed)) {
    return false
  }
  if (ledgerRec?.settled && trimmed === ledgerRec.title) {
    return false
  }

  // Legacy stamped title or raw slash command / generic placeholder should be upgraded.
  if (LEGACY_STAMP_RE.test(trimmed) || LEGACY_DATE_ONLY_RE.test(trimmed)) return true
  if (/^\/[a-z0-9_-]+/i.test(trimmed)) return true
  if (/^(?:claude|codex|antigravity|opencode|cursor)\s+[0-9a-f]{6,}$/i.test(trimmed)) return true
  if (trimmed.length > 26 || isVagueOpeningMessage(trimmed)) return true
  return !ledgerRec
}

function buildHomeChatTitleContextFromTranscript(
  messages: readonly TranscriptMessage[],
  currentPrompt?: string | null
): TitleContext {
  const cleaned = messages
    .map((m) => ({
      role: m.role,
      text: stripMailEnvelopeHeader(m.text || '')
    }))
    .filter((m) => Boolean(m.text) && !(m.role === 'assistant' && NO_REPLY_RE.test(m.text)))

  const cleanPrompt = stripMailEnvelopeHeader(currentPrompt || '')
  const promptIsClear = Boolean(cleanPrompt && !isVagueOpeningMessage(cleanPrompt))

  // Scan backwards from the tail to locate the most recent concrete task turn (ignoring vague follow-ups like "/short" or "继续").
  let anchorIdx = -1
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    if (cleaned[i].role === 'user' && !isVagueOpeningMessage(cleaned[i].text)) {
      anchorIdx = i
      break
    }
  }

  const users: string[] = []
  let assistantSample = ''

  if (anchorIdx >= 0) {
    const tailSlice = cleaned.slice(anchorIdx)
    for (const m of tailSlice) {
      if (m.role === 'user') {
        if (users.length < 3) users.push(m.text.slice(0, 320))
      } else if (m.role === 'assistant') {
        if (!assistantSample || m.text.length > assistantSample.length) {
          assistantSample = m.text.slice(0, 420)
        }
      }
    }
  } else {
    // No concrete user turn in the returned tail window (e.g. long history truncated to a short command + wrap-up reply):
    // collect the latest meaningful assistant summary and trailing user prompts.
    for (let i = cleaned.length - 1; i >= 0; i -= 1) {
      const m = cleaned[i]
      if (m.role === 'assistant') {
        if (!assistantSample || (extractSemanticText(assistantSample).length < 24 && m.text.length > assistantSample.length)) {
          assistantSample = m.text.slice(0, 420)
        }
      } else if (m.role === 'user' && users.length < 2) {
        users.unshift(m.text.slice(0, 320))
      }
      if (assistantSample && extractSemanticText(assistantSample).length >= 24 && users.length >= 1) {
        break
      }
    }
  }

  // If the live `currentPrompt` represents a brand-new concrete task not yet reflected at the transcript anchor,
  // prioritize `currentPrompt` and discard any earlier task's stale assistant summary!
  if (promptIsClear) {
    const promptPrefix = cleanPrompt.slice(0, 48).toLowerCase()
    const matchesExistingUser = users.some((u) => {
      const uLower = u.toLowerCase()
      return uLower.includes(promptPrefix) || cleanPrompt.toLowerCase().includes(uLower.slice(0, 48))
    })
    if (!matchesExistingUser) {
      return {
        ready: true,
        richEnough: true,
        turnCount: 1,
        userSamples: [cleanPrompt.slice(0, 320)],
        assistantSample: ''
      }
    }
  }

  if (users.length === 0 && !assistantSample) {
    return { ready: false, richEnough: false, turnCount: 0, userSamples: [], assistantSample: '' }
  }

  const anyClearUser = users.some((u) => !isVagueOpeningMessage(u))
  const assistantHasSubstance = extractSemanticText(assistantSample).length >= 24
  const richEnough = anyClearUser || assistantHasSubstance
  const ready = richEnough || users.length >= 2

  return {
    ready,
    richEnough,
    turnCount: Math.max(users.length, assistantSample ? 1 : 0),
    userSamples: users,
    assistantSample
  }
}

/** Collects the first 1-3 meaningful turns (or latest concrete task turn for Home Chats) so AI summarizes the real goal. */
export function buildTitleContextFromTranscript(
  messages: readonly TranscriptMessage[],
  opts?: BuildTitleContextOptions
): TitleContext {
  if (opts?.isHomeChat) {
    return buildHomeChatTitleContextFromTranscript(messages, opts.currentPrompt)
  }

  const users: string[] = []
  let assistantSample = ''

  for (const m of messages) {
    const clean = stripMailEnvelopeHeader(m.text || '')
    if (!clean) continue
    if (m.role === 'user') {
      if (users.length < 3) users.push(clean.slice(0, 320))
    } else if (m.role === 'assistant' && !assistantSample) {
      assistantSample = clean.slice(0, 420)
    } else if (m.role === 'assistant' && users.length <= 2 && clean.length > assistantSample.length) {
      assistantSample = clean.slice(0, 420)
    }
  }

  if (users.length === 0 && !assistantSample) {
    return { ready: false, richEnough: false, turnCount: 0, userSamples: [], assistantSample: '' }
  }

  const firstClear = users[0] ? !isVagueOpeningMessage(users[0]) : false
  const anyLaterClear = users.slice(1).some((u) => !isVagueOpeningMessage(u))
  const assistantHasSubstance = extractSemanticText(assistantSample).length >= 24

  const richEnough = firstClear || anyLaterClear || (users.length >= 2 && assistantHasSubstance) || assistantHasSubstance
  const ready = richEnough || users.length >= 2

  return {
    ready,
    richEnough,
    turnCount: users.length,
    userSamples: users,
    assistantSample
  }
}

const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9._+-]/
const TRAILING_DANGLING_PUNCT_RE = /[\s\-_/:：·•,，、;；。!！?？(（\[【+]+$/g
const TRAILING_DANGLING_CN_PARTICLE_RE = /[与和及并至到在为的中]+$/g

/**
 * Truncates a generated title cleanly without slicing through the middle of an English word or version token (e.g. `v0.1.10` -> `v`).
 */
export function trimTitleAtWordBoundary(input: string, maxLen = 24, maxSoftLen = 28): string {
  let s = (input || '').trim()
  if (s.length <= maxLen) return s

  let cut = maxLen
  // If `maxLen` lands inside a contiguous ASCII word/version token (e.g. `Framework`, `v0.1.10`, `tsconfig`),
  // either keep the whole token if it finishes within `maxSoftLen`, or drop the partial token cleanly.
  if (ASCII_TOKEN_CHAR_RE.test(s[cut - 1] || '') && ASCII_TOKEN_CHAR_RE.test(s[cut] || '')) {
    let tokenStart = cut - 1
    while (tokenStart > 0 && ASCII_TOKEN_CHAR_RE.test(s[tokenStart - 1])) tokenStart -= 1
    let tokenEnd = cut
    while (tokenEnd < s.length && ASCII_TOKEN_CHAR_RE.test(s[tokenEnd])) tokenEnd += 1

    if (tokenEnd <= maxSoftLen) {
      cut = tokenEnd
    } else if (tokenStart >= 8) {
      cut = tokenStart
    } else {
      cut = Math.min(s.length, maxSoftLen)
    }
  }

  let out = s.slice(0, cut).replace(TRAILING_DANGLING_PUNCT_RE, '').trim()
  // Also strip a lone trailing version prefix like ` v` left right at the boundary.
  if (/\s+v$/i.test(out) && out.replace(/\s+v$/i, '').trim().length >= 8) {
    out = out.replace(/\s+v$/i, '').trim()
  }
  // If we dropped a trailing token and exposed a dangling Chinese conjunction (e.g. `升级与`), trim it cleanly.
  if (cut < s.length) {
    const cleaned = out.replace(TRAILING_DANGLING_CN_PARTICLE_RE, '').replace(TRAILING_DANGLING_PUNCT_RE, '').trim()
    if (cleaned.length >= 8) out = cleaned
  }
  return out
}

/** Cleans LLM output into a crisp 6-24 char pure topic title without dates, category prefixes, quotes, or markdown. */
export function sanitizeGeneratedTitle(raw: string): string {
  let s = (raw || '').trim()
  if (!s) return ''
  // Take first non-empty line.
  const firstLine = s
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  s = firstLine || ''
  s = s
    .replace(/^["'“”‘’`「」【】\s]+|["'“”‘’`「」【】\s]+$/g, '')
    .replace(/^(?:标题|主题|title)\s*[:：]\s*/i, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
  s = stripLegacyStampPrefix(s)
  s = s.replace(/^(?:今天|昨天|前天)\s*\d{1,2}:\d{2}\s*/g, '')
  s = s.replace(/[。！？!?；;，,]+$/g, '').trim()
  if (s.length > 24) {
    s = trimTitleAtWordBoundary(s, 24, 28)
  }
  return s.length >= 3 ? s : ''
}

export function buildTitlePrompt(ctx: TitleContext): string {
  const userLines = ctx.userSamples.map((u, i) => `用户第 ${i + 1} 轮：${u}`).join('\n')
  const assistantLine = ctx.assistantSample ? `\n助手核心回应：${ctx.assistantSample}` : ''
  return [
    '你是一个对话标题提炼器。请根据下面的对话内容，输出一个精准、自然的中文标题。',
    '严格要求：',
    '1. 长度控制在 8 到 18 个汉字（含英文项目名不超过 22 个字符）；',
    '2. 直接概括用户真正要完成的目标或问题，不要照抄斜杠命令词（如 "/plan"）、"你看这个"、"继续" 等口头禅；',
    '3. 不要包含任何日期、时间、星期，也不要加「探索 |」「优化 |」「修复 |」这类前缀；',
    '4. 只输出最终标题这一行纯文本，不要加引号、书名号、解释或句号。',
    '',
    userLines,
    assistantLine
  ]
    .filter(Boolean)
    .join('\n')
}

function findBinaryOnPath(name: string, extraPaths: string[] = []): string | null {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // ignore
    }
  }
  for (const extra of extraPaths) {
    if (existsSync(extra)) return extra
  }
  return null
}

function execText(
  bin: string,
  args: string[],
  stdinText: string | undefined,
  timeoutMs: number
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env }
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve({ ok: false, stdout, stderr: 'timeout' })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: err.message })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout, stderr })
    })
    if (stdinText) child.stdin.write(stdinText)
    child.stdin.end()
  })
}

async function generateViaClaudeCli(prompt: string, model: string): Promise<string | null> {
  const home = process.env.HOME || ''
  const bin = findBinaryOnPath('claude', [path.join(home, '.local/bin/claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'])
  if (!bin) return null
  const effModel = model.trim() || 'haiku'
  const res = await execText(
    bin,
    ['-p', '--model', effModel, '--output-format', 'text', '--no-session-persistence'],
    prompt,
    20_000
  )
  if (!res.ok) return null
  const clean = sanitizeGeneratedTitle(res.stdout)
  return clean || null
}

async function generateViaCodexCli(prompt: string, model: string): Promise<string | null> {
  const bin = findBinaryOnPath('codex', ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'])
  if (!bin) return null
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only']
  if (model.trim()) args.push('--model', model.trim())
  args.push(prompt)
  const res = await execText(bin, args, undefined, 25_000)
  if (!res.ok) return null
  const clean = sanitizeGeneratedTitle(res.stdout)
  return clean || null
}

async function generateViaOpenAiCompatible(prompt: string, cfg: TitleConfig): Promise<string | null> {
  const base = (cfg.apiBaseUrl || '').trim().replace(/\/+$/, '')
  const key = (cfg.apiKey || '').trim()
  const model = (cfg.model || '').trim() || 'gpt-4o-mini'
  if (!base || !key) return null

  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 48,
        messages: [
          { role: 'system', content: '你只输出一行精炼中文标题，不带日期、分类前缀和引号。' },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    })
    if (!resp.ok) return null
    const json = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const text = json?.choices?.[0]?.message?.content || ''
    return sanitizeGeneratedTitle(text) || null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function generateSemanticTitle(ctx: TitleContext, cfg: TitleConfig): Promise<string | null> {
  const prompt = buildTitlePrompt(ctx)
  if (cfg.provider === 'openai-compatible') {
    return generateViaOpenAiCompatible(prompt, cfg)
  }
  if (cfg.provider === 'claude') {
    return generateViaClaudeCli(prompt, cfg.model)
  }
  if (cfg.provider === 'codex') {
    return generateViaCodexCli(prompt, cfg.model)
  }
  // auto: prefer fast local claude haiku -> codex -> configured openai-compatible API.
  const viaClaude = await generateViaClaudeCli(prompt, cfg.model)
  if (viaClaude) return viaClaude
  const viaCodex = await generateViaCodexCli(prompt, cfg.model)
  if (viaCodex) return viaCodex
  if (cfg.apiBaseUrl && cfg.apiKey) {
    return generateViaOpenAiCompatible(prompt, cfg)
  }
  return null
}

/** Fits the title ledger under `budgetBytes` by dropping the least recently updated titles first. */
export function fitTitleLedgerForStorage(
  ledger: PersistedTitleLedger,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): PersistedTitleLedger {
  const sizer = new JsonRecordMapSizer<TitleLedgerRecord>((records) => ({ version: 1, records }), ledger.records)
  if (sizer.totalBytes <= budgetBytes) return ledger
  const oldestFirst = Object.entries(ledger.records).sort(
    ([idA, a], [idB, b]) => (a.updatedAt || 0) - (b.updatedAt || 0) || (idA < idB ? -1 : idA > idB ? 1 : 0)
  )
  for (const [id] of oldestFirst) {
    if (sizer.totalBytes <= budgetBytes) break
    sizer.remove(id)
  }
  return sizer.build() as PersistedTitleLedger
}
