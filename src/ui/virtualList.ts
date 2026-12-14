// Variable-height virtual scrolling engine for Board Pro large card lists (zero external dependencies).
// - Below `VIRTUAL_LIST_THRESHOLD`, lists render directly without spacer overhead.
// - Above threshold, only the visible viewport + overscan window is mounted (~12-18 cards instead of 130-500+).
// - Caches measured card heights by card ID (LRU bounded) and adjusts scroll anchor ONLY for off-screen items
//   strictly above the viewport top, preventing scroll jumps when expanding/collapsing visible cards.

export const VIRTUAL_LIST_THRESHOLD = 24
export const DEFAULT_ESTIMATED_ITEM_HEIGHT = 164
export const DEFAULT_ITEM_GAP = 8
export const DEFAULT_OVERSCAN = 5
export const DEFAULT_MAX_CACHED_HEIGHTS = 2000

export interface VirtualListOptions {
  threshold?: number
  estimatedItemHeight?: number
  gap?: number
  overscan?: number
  maxCachedHeights?: number
}

export interface VirtualRange {
  virtualized: boolean
  totalCount: number
  start: number
  end: number
  topSpacerPx: number
  bottomSpacerPx: number
  totalHeightPx: number
}

export interface HeightMeasurement {
  key: string
  height: number
}

export interface HeightUpdateResult {
  changed: boolean
  scrollAnchorDelta: number
  totalHeightPx: number
}

export class VirtualListEngine {
  private readonly threshold: number
  private estimatedItemHeight: number
  private gap: number
  private readonly overscan: number
  private readonly maxCachedHeights: number

  private layoutKey = ''
  private keys: string[] = []
  private keyToIndex = new Map<string, number>()
  private heights = new Map<string, number>()
  /** Prefix offsets of length `keys.length + 1`. `offsets[i]` is item i's top; `offsets[N]` is total height. */
  private offsets: number[] = [0]

  constructor(opts: VirtualListOptions = {}) {
    this.threshold = Math.max(1, opts.threshold ?? VIRTUAL_LIST_THRESHOLD)
    this.estimatedItemHeight = Math.max(24, opts.estimatedItemHeight ?? DEFAULT_ESTIMATED_ITEM_HEIGHT)
    this.gap = Math.max(0, opts.gap ?? DEFAULT_ITEM_GAP)
    this.overscan = Math.max(1, opts.overscan ?? DEFAULT_OVERSCAN)
    this.maxCachedHeights = Math.max(100, opts.maxCachedHeights ?? DEFAULT_MAX_CACHED_HEIGHTS)
  }

  get totalCount(): number {
    return this.keys.length
  }

  get totalHeight(): number {
    return this.offsets[this.keys.length] ?? 0
  }

  get cachedHeightCount(): number {
    return this.heights.size
  }

  getLayoutKey(): string {
    return this.layoutKey
  }

  getItemHeight(key: string): number {
    return this.heights.get(key) ?? this.estimatedItemHeight
  }

  getOffset(index: number): number {
    if (index <= 0) return 0
    if (index >= this.offsets.length) return this.totalHeight
    return this.offsets[index]
  }

  clearHeightCache(): void {
    this.heights.clear()
    this.rebuildOffsetsFrom(0)
  }

  invalidateKey(key: string): void {
    const idx = this.keyToIndex.get(key)
    if (this.heights.delete(key) && idx !== undefined) {
      this.rebuildOffsetsFrom(idx)
    }
  }

  private setCachedHeight(key: string, height: number): void {
    if (this.heights.has(key)) {
      this.heights.delete(key)
    }
    this.heights.set(key, height)
    if (this.heights.size > this.maxCachedHeights) {
      const oldest = this.heights.keys().next().value
      if (oldest !== undefined) {
        this.heights.delete(oldest)
      }
    }
  }

  private rebuildOffsetsFrom(startIndex: number): void {
    const n = this.keys.length
    if (n === 0) {
      this.offsets = [0]
      return
    }
    const start = Math.max(0, Math.min(startIndex, n))
    if (this.offsets.length !== n + 1) {
      this.offsets = new Array<number>(n + 1)
      this.offsets[0] = 0
    }
    let acc = start === 0 ? 0 : this.offsets[start]
    for (let i = start; i < n; i += 1) {
      this.offsets[i] = acc
      acc += this.getItemHeight(this.keys[i]) + (i < n - 1 ? this.gap : 0)
    }
    this.offsets[n] = acc
  }

  /**
   * Updates the ordered item keys. If `layoutKey` changes (e.g. sidebar width bucket or density mode changed),
   * previous measured heights are cleared so stale measurements never distort the new layout.
   */
  setItems(
    keys: readonly string[],
    opts?: { estimatedItemHeight?: number; gap?: number; layoutKey?: string }
  ): void {
    if (opts?.estimatedItemHeight !== undefined && opts.estimatedItemHeight >= 24) {
      this.estimatedItemHeight = opts.estimatedItemHeight
    }
    if (opts?.gap !== undefined && opts.gap >= 0) {
      this.gap = opts.gap
    }
    if (opts?.layoutKey !== undefined && opts.layoutKey !== this.layoutKey) {
      this.layoutKey = opts.layoutKey
      this.heights.clear()
    }

    this.keys = keys.slice()
    this.keyToIndex.clear()
    for (let i = 0; i < this.keys.length; i += 1) {
      this.keyToIndex.set(this.keys[i], i)
    }
    this.rebuildOffsetsFrom(0)
  }

  /**
   * Computes the visible + overscan slice and exact top/bottom spacer heights in O(log N).
   */
  computeRange(scrollTop: number, viewportHeight: number, headerOffsetPx = 0): VirtualRange {
    const n = this.keys.length
    const totalHeightPx = this.totalHeight
    if (n === 0) {
      return {
        virtualized: false,
        totalCount: 0,
        start: 0,
        end: 0,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeightPx: 0
      }
    }

    if (n <= this.threshold) {
      return {
        virtualized: false,
        totalCount: n,
        start: 0,
        end: n,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        totalHeightPx
      }
    }

    const safeViewport = Math.max(120, Number.isFinite(viewportHeight) ? viewportHeight : 600)
    const relTop = Math.max(0, (Number.isFinite(scrollTop) ? scrollTop : 0) - Math.max(0, headerOffsetPx))
    const relBottom = relTop + safeViewport

    // Binary search first index whose bottom > relTop.
    let lo = 0
    let hi = n - 1
    let visibleStart = n - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const itemBottom = this.offsets[mid] + this.getItemHeight(this.keys[mid])
      if (itemBottom > relTop) {
        visibleStart = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }

    // Binary search first index whose top >= relBottom (exclusive end).
    lo = visibleStart
    hi = n - 1
    let visibleEnd = n
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (this.offsets[mid] >= relBottom) {
        visibleEnd = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    if (visibleEnd <= visibleStart) {
      visibleEnd = Math.min(n, visibleStart + 1)
    }

    const start = Math.max(0, visibleStart - this.overscan)
    const end = Math.min(n, visibleEnd + this.overscan)

    const topSpacerPx = start > 0 ? this.offsets[start] : 0
    const renderedSpan =
      end > start ? this.offsets[end] - this.offsets[start] - (end < n ? this.gap : 0) : 0
    const bottomSpacerPx = Math.max(0, totalHeightPx - topSpacerPx - renderedSpan)

    return {
      virtualized: true,
      totalCount: n,
      start,
      end,
      topSpacerPx,
      bottomSpacerPx,
      totalHeightPx
    }
  }

  /**
   * Feeds real DOM heights back into the cache and prefix offset table.
   * Returns `scrollAnchorDelta` strictly for items that were completely above the viewport top
   * (`prevBottom <= relTop + 1`) so upward scrolling never jumps while visible card expand/collapse stays anchored.
   */
  updateMeasuredHeights(
    measurements: readonly HeightMeasurement[],
    opts?: { scrollTop?: number; headerOffsetPx?: number }
  ): HeightUpdateResult {
    if (measurements.length === 0 || this.keys.length === 0) {
      return { changed: false, scrollAnchorDelta: 0, totalHeightPx: this.totalHeight }
    }

    const hasScrollAnchor = opts?.scrollTop !== undefined && Number.isFinite(opts.scrollTop)
    const relTop = hasScrollAnchor
      ? Math.max(0, opts!.scrollTop! - Math.max(0, opts?.headerOffsetPx ?? 0))
      : 0

    let minChangedIdx = this.keys.length
    let scrollAnchorDelta = 0

    for (const m of measurements) {
      if (!m || !Number.isFinite(m.height) || m.height <= 0) continue
      const idx = this.keyToIndex.get(m.key)
      if (idx === undefined) continue

      const measured = Math.round(m.height)
      const prev = this.getItemHeight(m.key)
      if (Math.abs(measured - prev) < 1) continue

      if (hasScrollAnchor && relTop > 0) {
        const prevBottom = this.offsets[idx] + prev
        if (prevBottom <= relTop + 1) {
          scrollAnchorDelta += measured - prev
        }
      }

      this.setCachedHeight(m.key, measured)
      if (idx < minChangedIdx) minChangedIdx = idx
    }

    if (minChangedIdx < this.keys.length) {
      this.rebuildOffsetsFrom(minChangedIdx)
      return {
        changed: true,
        scrollAnchorDelta,
        totalHeightPx: this.totalHeight
      }
    }

    return { changed: false, scrollAnchorDelta: 0, totalHeightPx: this.totalHeight }
  }
}

export interface TabScrollMemory {
  save(tabKey: string, scrollTop: number): void
  get(tabKey: string): number
  reset(tabKey: string): void
  resetAll(): void
}

export function createTabScrollMemory(): TabScrollMemory {
  const positions = new Map<string, number>()
  return {
    save(tabKey: string, scrollTop: number): void {
      positions.set(tabKey, Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0))
    },
    get(tabKey: string): number {
      return positions.get(tabKey) ?? 0
    },
    reset(tabKey: string): void {
      positions.set(tabKey, 0)
    },
    resetAll(): void {
      positions.clear()
    }
  }
}
