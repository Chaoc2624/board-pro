// Synchronous double-submit guard, monotonic latest-request tracker (with optional AbortController),
// and search input debouncer (debounced typing + 0ms instant clear) for Board Pro UIs.

export interface SubmitGuard {
  /** Returns true synchronously while `key` is in flight. */
  isLocked(key: string): boolean
  /** Synchronously acquires the lock for `key`; returns false if already locked. */
  tryAcquire(key: string): boolean
  /** Releases the lock for `key`. */
  release(key: string): void
  /**
   * Executes `fn` under a synchronous per-key lock. Re-entrant calls with the same key
   * are dropped synchronously without invoking `fn`.
   */
  run<T>(key: string, fn: () => Promise<T>): Promise<{ executed: true; value: T } | { executed: false }>
  /** Returns the currently active in-flight promise for `key`, if any. */
  getInFlight(key: string): Promise<unknown> | undefined
  /** Number of keys currently locked. */
  size(): number
}

/**
 * Creates a synchronous submit guard backed by a `Set<string>` + `Map<string, Promise<unknown>>`.
 * Unlike async DOM `disabled` attributes, re-entrant clicks within the same tick are dropped immediately.
 */
export function createSubmitGuard(): SubmitGuard {
  const locked = new Set<string>()
  const inFlight = new Map<string, Promise<unknown>>()

  const release = (key: string): void => {
    locked.delete(key)
    inFlight.delete(key)
  }

  return {
    isLocked(key: string): boolean {
      return locked.has(key)
    },

    tryAcquire(key: string): boolean {
      if (locked.has(key)) return false
      locked.add(key)
      return true
    },

    release,

    async run<T>(key: string, fn: () => Promise<T>): Promise<{ executed: true; value: T } | { executed: false }> {
      if (locked.has(key)) return { executed: false }
      locked.add(key)
      let task: Promise<T>
      try {
        task = Promise.resolve().then(() => fn())
      } catch (err) {
        release(key)
        throw err
      }
      inFlight.set(key, task)
      try {
        const value = await task
        return { executed: true, value }
      } finally {
        if (inFlight.get(key) === task) {
          release(key)
        }
      }
    },

    getInFlight(key: string): Promise<unknown> | undefined {
      return inFlight.get(key)
    },

    size(): number {
      return locked.size
    }
  }
}

export interface LatestRequestToken {
  readonly channel: string
  readonly seq: number
  readonly signal?: AbortSignal
  /** True only while no newer request or invalidation has superseded this token on the same channel. */
  isCurrent(): boolean
}

export interface LatestRequestTracker {
  /** Issues a monotonically increasing request token for `channel`, aborting any previous controller. */
  next(channel: string): LatestRequestToken
  /** Advances the channel sequence and aborts any in-flight controller so stale responses are ignored. */
  invalidate(channel: string): void
  /** Checks whether `seq` is still the latest sequence for `channel`. */
  isCurrent(channel: string, seq: number): boolean
}

/**
 * Tracks per-channel monotonically increasing request sequences (paired with `AbortController` when available)
 * so out-of-order / late RPC responses can be silently discarded without overwriting newer view state.
 */
export function createLatestRequestTracker(): LatestRequestTracker {
  const seqByChannel = new Map<string, number>()
  const controllerByChannel = new Map<string, AbortController>()

  const bump = (channel: string, createController: boolean): { seq: number; signal?: AbortSignal } => {
    const prevCtrl = controllerByChannel.get(channel)
    if (prevCtrl) {
      try {
        prevCtrl.abort()
      } catch {
        // Ignore abort errors in minimal test environments.
      }
      controllerByChannel.delete(channel)
    }
    const nextSeq = (seqByChannel.get(channel) ?? 0) + 1
    seqByChannel.set(channel, nextSeq)
    if (createController && typeof AbortController !== 'undefined') {
      const ctrl = new AbortController()
      controllerByChannel.set(channel, ctrl)
      return { seq: nextSeq, signal: ctrl.signal }
    }
    return { seq: nextSeq }
  }

  return {
    next(channel: string): LatestRequestToken {
      const { seq, signal } = bump(channel, true)
      return {
        channel,
        seq,
        ...(signal ? { signal } : {}),
        isCurrent: () => seqByChannel.get(channel) === seq
      }
    },

    invalidate(channel: string): void {
      bump(channel, false)
    },

    isCurrent(channel: string, seq: number): boolean {
      return seqByChannel.get(channel) === seq
    }
  }
}

export interface TimerAdapter {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(id: ReturnType<typeof setTimeout>): void
}

export interface SearchDebouncer {
  /**
   * Schedules a search query update.
   * Empty strings (`""`) execute immediately at 0ms so clicking clear or erasing text feels instant;
   * non-empty typing is debounced by `delayMs`.
   */
  schedule(value: string, onCommit: (value: string) => void): void
  /** Cancels any pending scheduled search update. */
  cancel(): void
  /** Immediately flushes the pending search update if one exists. */
  flush(): void
  /** True when a debounced update is waiting to fire. */
  isPending(): boolean
}

export function createSearchDebouncer(
  delayMs = 160,
  timers: TimerAdapter = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id)
  }
): SearchDebouncer {
  let timer: ReturnType<typeof setTimeout> | null = null
  let pendingValue: string | null = null
  let pendingCommit: ((value: string) => void) | null = null

  const cancel = (): void => {
    if (timer !== null) {
      timers.clearTimeout(timer)
      timer = null
    }
    pendingValue = null
    pendingCommit = null
  }

  const flush = (): void => {
    if (timer === null || pendingValue === null || !pendingCommit) return
    const value = pendingValue
    const commit = pendingCommit
    cancel()
    commit(value)
  }

  return {
    schedule(value: string, onCommit: (value: string) => void): void {
      cancel()
      if (value === '' || delayMs <= 0) {
        onCommit(value)
        return
      }
      pendingValue = value
      pendingCommit = onCommit
      timer = timers.setTimeout(() => {
        flush()
      }, delayMs)
    },

    cancel,
    flush,

    isPending(): boolean {
      return timer !== null
    }
  }
}
