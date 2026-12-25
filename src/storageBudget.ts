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
import type { BoardSnapshot, ReviewCard, TurnHistoryCard } from './protocol'

/** Orca's hard per-key limit for plugin storage values (UTF-8 bytes of the JSON encoding). */
export const STORAGE_HARD_LIMIT_BYTES = 262_144
/** Safe red line every persisted value is fitted under (leaves a 56 KiB buffer). */
export const STORAGE_SAFE_BUDGET_BYTES = 200 * 1024
/** Safe red line for panel IPC messages (`orca.panels.post` / RPC responses, hard host limit 256 KiB). */
export const PANEL_MESSAGE_SAFE_BUDGET_BYTES = 220 * 1024
/** Safe red line for a single `board.queryDone` paginated RPC page (well below 200 KiB). */
export const DONE_PAGE_SAFE_BUDGET_BYTES = 180 * 1024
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

function slimText(text: string | undefined, maxChars: number): string | undefined {
  if (!text || text.length <= maxChars) return text
  return text.slice(0, maxChars)
}

export function slimTurnHistoryCardForWire(tc: TurnHistoryCard): TurnHistoryCard {
  return {
    ...tc,
    turn: {
      ...tc.turn,
      prompt: slimText(tc.turn.prompt, 140) ?? '',
      reply: slimText(tc.turn.reply, 200) ?? ''
    }
  }
}

export function slimDoneCardForWire(c: ReviewCard): ReviewCard {
  const next: Record<string, unknown> = { ...c }
  delete next.taskSteps
  delete next.reviewReadState
  delete next.activeBgTaskCount
  delete next.activeBgTaskLabels
  delete next.activeBgTasks
  if (next.workingSinceAt === null) delete next.workingSinceAt
  if (next.reviewSinceAt === null) delete next.reviewSinceAt
  if (next.readAt === null) delete next.readAt
  if (next.snooze === null) delete next.snooze
  if (typeof next.promptPreview === 'string' && next.promptPreview.length > 140) {
    next.promptPreview = slimText(next.promptPreview, 140)
  }
  if (typeof next.replyPreview === 'string' && next.replyPreview.length > 220) {
    next.replyPreview = slimText(next.replyPreview, 220)
  }
  return next as unknown as ReviewCard
}

/**
 * Lossless wire/cache slimming: removes UI-unused heavy payloads from `workingTree` nodes
 * (`session.meta`, long raw `prompt`/`reply`), trims `turnHistoryCards` previews to display
 * lengths, and drops `taskSteps` from already-completed `done` cards.
 */
function slimBoardSnapshotForWire(snapshot: BoardSnapshot): BoardSnapshot {
  let workingTree = snapshot.workingTree
  if (workingTree && workingTree.nodesById) {
    const slimNodes: typeof workingTree.nodesById = {}
    for (const [id, node] of Object.entries(workingTree.nodesById)) {
      const s = node.card?.session
      if (!s) {
        slimNodes[id] = node
        continue
      }
      const { meta: _unusedMeta, prompt, reply, ...restSession } = s
      void _unusedMeta
      slimNodes[id] = {
        ...node,
        card: {
          ...node.card,
          session: {
            ...restSession,
            ...(prompt ? { prompt: slimText(prompt, 240) } : {}),
            ...(reply ? { reply: slimText(reply, 240) } : {})
          }
        }
      }
    }
    workingTree = { ...workingTree, nodesById: slimNodes }
  }

  const turnHistoryCards = Array.isArray(snapshot.turnHistoryCards)
    ? snapshot.turnHistoryCards.map(slimTurnHistoryCardForWire)
    : snapshot.turnHistoryCards

  const cards = snapshot.cards.map((c) => {
    if (c.bucket === 'done') return slimDoneCardForWire(c)
    if (!c.activeBgTasks && !c.activeBgTaskLabels) return c
    if ((c.activeBgTaskCount ?? 0) <= 0) {
      const next: Record<string, unknown> = { ...c }
      delete next.activeBgTaskCount
      delete next.activeBgTaskLabels
      delete next.activeBgTasks
      return next as unknown as ReviewCard
    }
    const slimBgLabels = Array.isArray(c.activeBgTaskLabels)
      ? c.activeBgTaskLabels.slice(0, 4).map((l) => slimText(l, 100) ?? '')
      : undefined
    const slimBgTasks = Array.isArray(c.activeBgTasks)
      ? c.activeBgTasks.slice(0, 4).map((item) => ({
          ...item,
          label: slimText(item.label, 100) ?? ''
        }))
      : undefined
    return {
      ...c,
      ...(slimBgLabels ? { activeBgTaskLabels: slimBgLabels } : {}),
      ...(slimBgTasks ? { activeBgTasks: slimBgTasks } : {})
    }
  })

  return {
    ...snapshot,
    cards,
    ...(turnHistoryCards !== undefined ? { turnHistoryCards } : {}),
    ...(workingTree !== undefined ? { workingTree } : {})
  }
}

/**
 * Fits a `BoardSnapshot` under `budgetBytes` (used for both `board-view-cache-v1` storage and
 * `board.changed` / `board.get` panel IPC messages so host 256 KiB limits are never exceeded):
 * 1. Lossless wire slimming (`workingTree.nodesById.card.session.meta`, preview caps, done `taskSteps`).
 * 2. Drops `archivedCards`.
 * 3. Fairly trims tail `done` cards and tail `turnHistoryCards` so neither list starves to zero
 *    while preserving all active `review` / `working` / `snoozed` cards and authoritative `counts`.
 * 4. Last resort: trims remaining cards from the end.
 */
export function fitBoardViewCacheForStorage(
  snapshot: BoardSnapshot,
  budgetBytes: number = STORAGE_SAFE_BUDGET_BYTES
): BoardSnapshot {
  let total = measureJsonBytes(snapshot)
  if (total <= budgetBytes) return snapshot

  const slimmed = slimBoardSnapshotForWire(snapshot)
  total = measureJsonBytes(slimmed)
  if (total <= budgetBytes) return slimmed

  const next: BoardSnapshot = { ...slimmed, archivedCards: [] }
  total = measureJsonBytes(next)
  if (total <= budgetBytes) return next

  const cards: (ReviewCard | null)[] = [...next.cards]
  let remainingCards = cards.length
  const doneIndices: number[] = []
  for (let i = 0; i < cards.length; i += 1) {
    if (cards[i]?.bucket === 'done') doneIndices.push(i)
  }
  const trimmedTurns = Array.isArray(next.turnHistoryCards) ? [...next.turnHistoryCards] : []

  const dropCardAt = (index: number): void => {
    const card = cards[index]
    if (!card) return
    total -= measureJsonBytes(card) + (remainingCards > 1 ? 1 : 0)
    cards[index] = null
    remainingCards -= 1
  }

  const popTurn = (): boolean => {
    if (trimmedTurns.length === 0) return false
    const popped = trimmedTurns.pop()!
    total -= measureJsonBytes(popped) + (trimmedTurns.length > 0 ? 1 : 0)
    return true
  }

  const popDone = (): boolean => {
    if (doneIndices.length === 0) return false
    const idx = doneIndices.pop()!
    dropCardAt(idx)
    return true
  }

  // Fairly trim tail `done` and `turnHistoryCards` so recent entries of BOTH survive under budget.
  const MIN_DONE_FLOOR = 40
  const MIN_TURNS_FLOOR = 30
  let step = 0
  while (total > budgetBytes && (doneIndices.length > 0 || trimmedTurns.length > 0)) {
    if (doneIndices.length > MIN_DONE_FLOOR && trimmedTurns.length <= MIN_TURNS_FLOOR) {
      popDone()
    } else if (trimmedTurns.length > MIN_TURNS_FLOOR && doneIndices.length <= MIN_DONE_FLOOR) {
      popTurn()
    } else if (doneIndices.length > 0 && trimmedTurns.length > 0) {
      if (step % 3 === 0) popTurn()
      else popDone()
    } else if (doneIndices.length > 0) {
      popDone()
    } else {
      popTurn()
    }
    step += 1
  }

  if (Array.isArray(next.turnHistoryCards)) {
    next.turnHistoryCards = trimmedTurns
  }
  next.cards = cards.filter((c): c is ReviewCard => c !== null)
  total = measureJsonBytes(next)

  if (total > budgetBytes) {
    const fallbackCards: (ReviewCard | null)[] = [...next.cards]
    let rem = fallbackCards.length
    for (let i = fallbackCards.length - 1; i >= 0 && total > budgetBytes; i -= 1) {
      const card = fallbackCards[i]
      if (!card) continue
      total -= measureJsonBytes(card) + (rem > 1 ? 1 : 0)
      fallbackCards[i] = null
      rem -= 1
    }
    next.cards = fallbackCards.filter((c): c is ReviewCard => c !== null)
  }

  return next
}
