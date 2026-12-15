import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { IndexedUtterance, UtteranceIndexDelta } from './protocol'
import { isNonOwnerTurnPrompt, stripLeadingSystemHints, type NonOwnerTurnMeta } from './titler'
import { normalizeBareSessionId, normalizeSearchText } from './utteranceSearch'

export type { IndexedUtterance, UtteranceIndexDelta }

export interface UtteranceIndexStore {
  readonly lastRowId: number
  readonly ready: boolean
  readonly mode: 'sqlite' | 'fallback_jsonl'
  readonly sessionCount: number
  readonly utteranceCount: number
  applyDelta(delta: UtteranceIndexDelta): number
  markSqliteUnavailable(fallbackFilePath?: string | null): void
  loadFallbackFromDisk(fallbackFilePath?: string | null): number
  recordLivePrompt(sessionId: string, rawPrompt: string, nowMs: number, meta?: NonOwnerTurnMeta): boolean
  getSessionUtterances(bareSessionId: string): readonly IndexedUtterance[]
  pruneUnreferenced(keepBareSessionIds: ReadonlySet<string>): void
}

const DEFAULT_MAX_PER_SESSION = 200
const MAX_INDEXED_UTTERANCE_CHARS = 400
const FALLBACK_MAX_FILE_BYTES = 2 * 1024 * 1024
const FENCE_LINE_RE = /^```[^\r\n]*$/gm
const MD_IMAGE_RE = /!\[([^\]]*)\]\([^)\s]+\)/g
const MD_LINK_RE = /\[([^\]]+)\]\([^)\s]+\)/g
const IMAGE_TAG_RE = /\[Image\s*#?\d*\]/gi
const HEADING_OR_QUOTE_PREFIX_RE = /^\s*(?:#{1,6}\s+|>\s*)/gm
const INLINE_CODE_BACKTICKS_RE = /`+/g

function truncateUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  const lastCode = text.charCodeAt(maxLen - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return text.slice(0, maxLen - 1).trimEnd()
  }
  return text.slice(0, maxLen).trimEnd()
}

export function normalizeOwnerUtterance(rawText: string, meta?: NonOwnerTurnMeta): string | null {
  if (!rawText || typeof rawText !== 'string') return null
  if (isNonOwnerTurnPrompt(rawText, meta)) return null

  const stripped = stripLeadingSystemHints(rawText)
  if (!stripped) return null
  if (isNonOwnerTurnPrompt(stripped, meta)) return null

  const cleaned = stripped
    .replace(FENCE_LINE_RE, ' ')
    .replace(MD_IMAGE_RE, '$1')
    .replace(MD_LINK_RE, '$1')
    .replace(IMAGE_TAG_RE, ' ')
    .replace(HEADING_OR_QUOTE_PREFIX_RE, '')
    .replace(INLINE_CODE_BACKTICKS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return null
  return truncateUtf16Safe(cleaned, MAX_INDEXED_UTTERANCE_CHARS)
}

interface SessionBucket {
  list: IndexedUtterance[]
  seenItemIds: Set<string>
  lastNorm: string
}

interface FallbackJsonlRow {
  s: string
  t: string
  at: number | null
}

function appendFallbackLine(filePath: string, row: FallbackJsonlRow): void {
  try {
    const dir = path.dirname(filePath)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    const line = `${JSON.stringify(row)}\n`
    appendFileSync(filePath, line, 'utf8')
    const raw = readFileSync(filePath, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') > FALLBACK_MAX_FILE_BYTES) {
      const lines = raw.split('\n').filter(Boolean)
      const kept = lines.slice(Math.floor(lines.length / 2)).join('\n')
      writeFileSync(filePath, kept ? `${kept}\n` : '', 'utf8')
    }
  } catch {
    // Fallback disk writes are best-effort and must never disrupt the worker.
  }
}

export function createUtteranceIndexStore(maxPerSession = DEFAULT_MAX_PER_SESSION): UtteranceIndexStore {
  const cap = Math.max(10, Math.floor(maxPerSession))
  const bySession = new Map<string, SessionBucket>()
  let lastRowId = 0
  let ready = false
  let mode: 'sqlite' | 'fallback_jsonl' = 'sqlite'
  let fallbackPath: string | null = null
  let fallbackLoadedPath: string | null = null
  let totalUtterances = 0
  let liveSeq = 0

  const getOrCreateBucket = (bareId: string): SessionBucket => {
    let bucket = bySession.get(bareId)
    if (!bucket) {
      bucket = { list: [], seenItemIds: new Set<string>(), lastNorm: '' }
      bySession.set(bareId, bucket)
    }
    return bucket
  }

  const insertNormalized = (
    bareId: string,
    itemId: string,
    text: string,
    observedAt: number | null,
    sequence: number
  ): boolean => {
    const norm = normalizeSearchText(text)
    if (!norm) return false
    const bucket = getOrCreateBucket(bareId)
    if (itemId && bucket.seenItemIds.has(itemId)) return false
    if (bucket.lastNorm === norm) return false

    const entry: IndexedUtterance = {
      itemId: itemId || `seq:${sequence}`,
      text,
      norm,
      observedAt,
      sequence
    }
    bucket.list.push(entry)
    if (itemId) bucket.seenItemIds.add(itemId)
    bucket.lastNorm = norm
    totalUtterances += 1

    if (bucket.list.length > cap) {
      const evicted = bucket.list.shift()
      if (evicted) {
        totalUtterances = Math.max(0, totalUtterances - 1)
        bucket.seenItemIds.delete(evicted.itemId)
      }
    }
    return true
  }

  return {
    get lastRowId() {
      return lastRowId
    },
    get ready() {
      return ready
    },
    get mode() {
      return mode
    },
    get sessionCount() {
      return bySession.size
    },
    get utteranceCount() {
      return totalUtterances
    },

    applyDelta(delta: UtteranceIndexDelta): number {
      mode = 'sqlite'
      ready = true
      if (typeof delta.maxRowId === 'number' && Number.isFinite(delta.maxRowId) && delta.maxRowId > lastRowId) {
        lastRowId = delta.maxRowId
      }
      let added = 0
      for (const entry of delta.entries) {
        const bareId = normalizeBareSessionId(entry.sessionId)
        if (!bareId) continue
        const cleaned = normalizeOwnerUtterance(entry.utterance.text, entry.meta)
        if (!cleaned) continue
        if (
          insertNormalized(
            bareId,
            entry.utterance.itemId,
            cleaned,
            entry.utterance.observedAt,
            entry.utterance.sequence
          )
        ) {
          added += 1
        }
      }
      return added
    },

    markSqliteUnavailable(nextFallbackPath?: string | null): void {
      mode = 'fallback_jsonl'
      if (nextFallbackPath !== undefined) {
        fallbackPath = nextFallbackPath
      }
      if (fallbackPath && fallbackLoadedPath !== fallbackPath) {
        this.loadFallbackFromDisk(fallbackPath)
      }
    },

    loadFallbackFromDisk(nextFallbackPath?: string | null): number {
      const target = nextFallbackPath !== undefined ? nextFallbackPath : fallbackPath
      if (!target) return 0
      fallbackPath = target
      fallbackLoadedPath = target
      if (!existsSync(target)) return 0
      let loaded = 0
      try {
        const raw = readFileSync(target, 'utf8')
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const parsed = JSON.parse(trimmed) as Partial<FallbackJsonlRow>
            if (typeof parsed.s !== 'string' || typeof parsed.t !== 'string') continue
            const bareId = normalizeBareSessionId(parsed.s)
            if (!bareId) continue
            const cleaned = normalizeOwnerUtterance(parsed.t)
            if (!cleaned) continue
            liveSeq += 1
            const obs = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : null
            if (insertNormalized(bareId, `fb:${liveSeq}`, cleaned, obs, liveSeq)) {
              loaded += 1
            }
          } catch {
            // Skip malformed JSONL lines gracefully.
          }
        }
        if (loaded > 0) ready = true
      } catch {
        return 0
      }
      return loaded
    },

    recordLivePrompt(sessionId: string, rawPrompt: string, nowMs: number, meta?: NonOwnerTurnMeta): boolean {
      const bareId = normalizeBareSessionId(sessionId)
      if (!bareId) return false
      const cleaned = normalizeOwnerUtterance(rawPrompt, meta)
      if (!cleaned) return false
      liveSeq += 1
      const obs = Number.isFinite(nowMs) && nowMs > 0 ? nowMs : null
      const inserted = insertNormalized(bareId, `live:${liveSeq}`, cleaned, obs, liveSeq)
      if (!inserted) return false
      ready = true
      if (mode === 'fallback_jsonl' && fallbackPath) {
        appendFallbackLine(fallbackPath, { s: bareId, t: cleaned, at: obs })
      }
      return true
    },

    getSessionUtterances(bareSessionId: string): readonly IndexedUtterance[] {
      const key = normalizeBareSessionId(bareSessionId)
      if (!key) return []
      return bySession.get(key)?.list ?? []
    },

    pruneUnreferenced(keepBareSessionIds: ReadonlySet<string>): void {
      for (const [sid, bucket] of bySession.entries()) {
        if (!keepBareSessionIds.has(sid)) {
          totalUtterances = Math.max(0, totalUtterances - bucket.list.length)
          bySession.delete(sid)
        }
      }
    }
  }
}
