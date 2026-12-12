// Byte-budget guard + crash-proof `storage.set` wrapper for Board Pro.
//
// Orca rejects any single plugin storage value whose JSON encoding exceeds 262,144 bytes (256 KiB)
// with `Error: value exceeds 262144 bytes`. Before v0.6.14 that rejection escaped the worker's
// persistence chain unhandled, crashed the worker three times in a row and got the plugin marked
// `errored`. Every worker-side `storage.set` now goes through `safeStorageSet`, which:
//   1. fits the value under the 200 KiB safe budget (deterministic, per-key fit function);
//   2. refuses to send anything still above the host's hard limit;
//   3. catches any `storage.set` rejection, retries once with an aggressive 128 KiB fit;
//   4. on a second failure only `console.warn`s — it NEVER throws.
import type { JsonValue } from 'orca'
import type { BoardSnapshot, ReviewCard } from './protocol'

/** Orca's hard per-key limit for plugin storage values (UTF-8 bytes of the JSON encoding). */
export const STORAGE_HARD_LIMIT_BYTES = 262_144
/** Safe red line every persisted value is fitted under (leaves a 56 KiB buffer). */
export const STORAGE_SAFE_BUDGET_BYTES = 200 * 1024
/** Budget used for the single retry after `storage.set` failed. */
export const STORAGE_AGGRESSIVE_BUDGET_BYTES = 128 * 1024

/** Exact UTF-8 byte length of `JSON.stringify(value)` (multi-byte CJK counted correctly). */
export function measureJsonBytes(value: unknown): number {
  const json = JSON.stringify(value)
  return utf8ByteLength(json === undefined ? 'null' : json)
}

/** UTF-8 byte length of a string (surrogate pairs count 4 bytes, CJK 3 bytes). */
export function utf8ByteLength(text: string): number {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(text, 'utf8')
  }
  return new TextEncoder().encode(text).length
}

/** Truncates text to at most `maxChars` code points, appending `…` when cut. */
export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/**
 * Pure fit function for one storage key: returns a value whose encoding is `<= budgetBytes`
 * whenever that is achievable without touching protected data (best effort otherwise).
 */
export type StorageFitFn<T> = (value: T, budgetBytes: number) => T

export interface SafeStorageWriter {
  set(key: string, value: JsonValue): Promise<void>
}

export interface SafeStorageSetOptions<T> {
  fit?: StorageFitFn<T>
  safeBudgetBytes?: number
  aggressiveBudgetBytes?: number
  hardLimitBytes?: number
  warn?: (message: string) => void
}

export interface SafeStorageSetResult {
  ok: boolean
  key: string
  /** Bytes of the value handed to the fit function. */
  originalBytes: number
  /** Bytes of the value actually written (or attempted last). */
  writtenBytes: number
  /** True when the fit function changed the value. */
  trimmed: boolean
  /** True when the first write failed and the aggressive retry ran. */
  retried: boolean
  /** True when the write was skipped because the value stayed above the hard limit. */
  skipped: boolean
  error?: string
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function defaultWarn(message: string): void {
  console.warn(message)
}

// The in-memory stores stay complete, so a routine successful fit repeats on every write;
// report it once per key per worker lifetime (retries/failures are always reported).
const routineFitNoticeKeys = new Set<string>()

/**
 * Writes `value` under `key` after fitting it to the byte budget. Never throws and never rejects.
 */
export async function safeStorageSet<T>(
  storage: SafeStorageWriter,
  key: string,
  value: T,
  options: SafeStorageSetOptions<T> = {}
): Promise<SafeStorageSetResult> {
  const warn = options.warn ?? defaultWarn
  const safeBudget = options.safeBudgetBytes ?? STORAGE_SAFE_BUDGET_BYTES
  const aggressiveBudget = options.aggressiveBudgetBytes ?? STORAGE_AGGRESSIVE_BUDGET_BYTES
  const hardLimit = options.hardLimitBytes ?? STORAGE_HARD_LIMIT_BYTES

  let originalBytes = 0
  try {
    originalBytes = measureJsonBytes(value)
  } catch (err) {
    warn(`[storage-guard] ${key}: value is not serializable, write skipped (${errorMessage(err)})`)
    return {
      ok: false,
      key,
      originalBytes: 0,
      writtenBytes: 0,
      trimmed: false,
      retried: false,
      skipped: true,
      error: errorMessage(err)
    }
  }

  const prepare = (budget: number): { candidate: T; bytes: number; trimmed: boolean } => {
    let candidate = value
    if (options.fit) {
      try {
        candidate = options.fit(value, budget)
      } catch (err) {
        warn(`[storage-guard] ${key}: fit function threw, falling back to raw value (${errorMessage(err)})`)
        candidate = value
      }
    }
    return { candidate, bytes: measureJsonBytes(candidate), trimmed: candidate !== value }
  }

  const attempt = async (
    budget: number
  ): Promise<{ ok: boolean; bytes: number; trimmed: boolean; skipped: boolean; error?: string }> => {
    let prepared: { candidate: T; bytes: number; trimmed: boolean }
    try {
      prepared = prepare(budget)
    } catch (err) {
      return { ok: false, bytes: originalBytes, trimmed: false, skipped: true, error: errorMessage(err) }
    }
    if (prepared.bytes > hardLimit) {
      return {
        ok: false,
        bytes: prepared.bytes,
        trimmed: prepared.trimmed,
        skipped: true,
        error: `value still ${prepared.bytes} bytes after fitting (hard limit ${hardLimit})`
      }
    }
    try {
      await storage.set(key, prepared.candidate as unknown as JsonValue)
      return { ok: true, bytes: prepared.bytes, trimmed: prepared.trimmed, skipped: false }
    } catch (err) {
      return { ok: false, bytes: prepared.bytes, trimmed: prepared.trimmed, skipped: false, error: errorMessage(err) }
    }
  }

  const first = await attempt(safeBudget)
  if (first.ok) {
    if (first.trimmed && originalBytes > safeBudget && !routineFitNoticeKeys.has(key)) {
      routineFitNoticeKeys.add(key)
      warn(`[storage-guard] ${key}: fitted ${originalBytes} -> ${first.bytes} bytes (budget ${safeBudget}); further routine fits of this key are silent`)
    }
    return {
      ok: true,
      key,
      originalBytes,
      writtenBytes: first.bytes,
      trimmed: first.trimmed,
      retried: false,
      skipped: false
    }
  }

  // Aggressive degraded retry (exactly once). Without a fit function a retry can only help with
  // a transient host error, so it re-sends the same value when that is within the hard limit.
  const second = await attempt(aggressiveBudget)
  if (second.ok) {
    warn(
      `[storage-guard] ${key}: first write failed (${first.error}); aggressive retry wrote ${second.bytes} bytes (budget ${aggressiveBudget})`
    )
    return {
      ok: true,
      key,
      originalBytes,
      writtenBytes: second.bytes,
      trimmed: second.trimmed,
      retried: true,
      skipped: false
    }
  }

  warn(
    `[storage-guard] ${key}: write dropped after aggressive retry (first: ${first.error}; retry: ${second.error}); worker keeps running with in-memory state`
  )
  return {
    ok: false,
    key,
    originalBytes,
    writtenBytes: second.bytes,
    trimmed: second.trimmed,
    retried: true,
    skipped: second.skipped,
    error: second.error
  }
}

/**
 * Tracks the exact JSON byte size of a wrapper object holding one `Record<string, V>` while
 * entries are replaced or removed, without re-stringifying the whole value on every step.
 * Insertion order is preserved (replacements keep their position).
 */
export class JsonRecordMapSizer<V> {
  private readonly entries: Map<string, V>
  private bytes: number

  constructor(
    private readonly wrap: (records: Record<string, V>) => unknown,
    records: Record<string, V>
  ) {
    this.entries = new Map(Object.entries(records))
    this.bytes = measureJsonBytes(wrap(records))
  }

  get totalBytes(): number {
    return this.bytes
  }

  get size(): number {
    return this.entries.size
  }

  get(id: string): V | undefined {
    return this.entries.get(id)
  }

  replace(id: string, value: V): void {
    const old = this.entries.get(id)
    if (old === undefined) return
    this.bytes += measureJsonBytes(value) - measureJsonBytes(old)
    this.entries.set(id, value)
  }

  remove(id: string): void {
    const old = this.entries.get(id)
    if (old === undefined) return
    // `"id":<value>` plus the separating comma (only present while 2+ entries remain).
    this.bytes -= utf8ByteLength(JSON.stringify(id)) + 1 + measureJsonBytes(old) + (this.entries.size > 1 ? 1 : 0)
    this.entries.delete(id)
  }

  records(): Record<string, V> {
    return Object.fromEntries(this.entries)
  }

  build(): unknown {
    return this.wrap(this.records())
  }
}

/**
 * Fits the board view cache (first-frame hydration only; the live snapshot replaces it right away)
 * under `budgetBytes`: drops `archivedCards`, then `done` cards from the end, then any card from the end.
 */
export function fitBoardViewCacheForStorage(
  snapshot: BoardSnapshot,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): BoardSnapshot {
  let total = measureJsonBytes(snapshot)
  if (total <= budgetBytes) return snapshot
  const next: BoardSnapshot = { ...snapshot, archivedCards: [] }
  total = measureJsonBytes(next)
  const cards: (ReviewCard | null)[] = [...snapshot.cards]
  let remaining = cards.length
  const drop = (index: number): void => {
    const card = cards[index]
    if (!card) return
    total -= measureJsonBytes(card) + (remaining > 1 ? 1 : 0)
    cards[index] = null
    remaining -= 1
  }
  for (let i = cards.length - 1; i >= 0 && total > budgetBytes; i -= 1) {
    if (cards[i]?.bucket === 'done') drop(i)
  }
  for (let i = cards.length - 1; i >= 0 && total > budgetBytes; i -= 1) drop(i)
  next.cards = cards.filter((c): c is ReviewCard => c !== null)
  return next
}
