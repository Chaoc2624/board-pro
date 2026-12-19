import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, test } from 'orca/testing'
import { DEFAULT_LOCALE, setLocale } from '../i18n/index'
import type { BoardSearchCardHit, BoardSnapshot, ReviewBucket, ReviewCard } from '../protocol'
import {
  bindSearchClearControl,
  buildLocalSearchHitMap,
  buildSearchHitFingerprint,
  filterAndSortCardsBySearch,
  highlightRenderedMarkdownHtml,
  mergeSearchHitMaps,
  renderCardSearchSnippetRow,
  renderHighlightedPlainText,
  renderHighlightedTitleText,
  type SearchClearEventLike
} from './panelSearch'
import { renderSimpleMarkdown } from './shared'

const UI_DIR = path.dirname(fileURLToPath(import.meta.url))
const RAW_KEY_PATTERN = /\b(?:panel|card)\.[a-zA-Z0-9_.]+\b/

function makeCard(id: string, bucket: ReviewBucket, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id,
    kind: 'chat',
    agent: 'antigravity',
    rawState: bucket === 'working' ? 'working' : 'done',
    bucket,
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'demo-ws',
    repo: 'demo-repo',
    paneKey: `pane-${id}`,
    title: `Task ${id}`,
    replyPreview: 'Reply preview',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: bucket === 'working' ? 1_700_000_000_000 : null,
    reviewSinceAt: bucket === 'review' ? 1_700_000_000_000 : null,
    completedAt: bucket === 'done' ? 1_700_000_000_000 : null,
    ...overrides
  }
}

function makeBoard(cards: ReviewCard[], archivedCards: ReviewCard[] = []): BoardSnapshot {
  return {
    cards,
    archivedCards,
    workspaces: [{ name: 'demo-ws', repo: 'demo-repo', reviewCount: 0, workingCount: 0, snoozedCount: 0 }],
    focusedWorkspace: null,
    focusedSessionId: null,
    settings: {
      workspaceScope: 'all',
      defaultDensity: 'standard',
      defaultSnoozeMode: 'until_new_reply',
      showLastReply: true,
      notifyOnReviewReady: false,
      hiddenWorkspaces: []
    },
    counts: {
      review: 0,
      needsDecision: 0,
      working: 0,
      workingRoots: 0,
      workingSubtasks: 0,
      workingTotal: 0,
      snoozed: 0,
      done: cards.length,
      turnHistory: 0,
      archived: 0
    },
    revision: 1,
    refreshedAt: 1_700_000_000_000,
    error: null
  }
}

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
})

describe('panelSearch instant pre-filter, bilingual snippet rendering, XSS safety & virtualList fingerprint', () => {
  test('pre-filters locally at 0ms, merges RPC utterance hits, sorts by score, and restores chronological order on clear', () => {
    const c1 = makeCard('c1', 'done', { title: '普通会话', completedAt: 5000 })
    const c2 = makeCard('c2', 'done', { title: 'Board Pro 模糊搜索', completedAt: 4000 })
    const c3 = makeCard('c3', 'done', { title: '另一会话', completedAt: 6000 })
    const board = makeBoard([c3, c1, c2])

    const localHits = buildLocalSearchHitMap(board, '模糊搜索', '__all__', 'zh')
    assert.equal(localHits.has('c2'), true)
    assert.equal(localHits.has('c1'), false)

    const remoteHits = new Map<string, BoardSearchCardHit>([
      [
        'c1',
        {
          cardId: 'c1',
          bucket: 'done',
          archived: false,
          score: 105,
          primarySource: 'utterance',
          utteranceHitCount: 3,
          bestUtterance: {
            text: '第 1 轮问过模糊搜索方案',
            highlights: [{ start: 6, end: 10 }],
            observedAt: 1000
          }
        }
      ],
      [
        'c2',
        {
          cardId: 'c2',
          bucket: 'done',
          archived: false,
          score: 155,
          primarySource: 'title',
          titleHighlights: [{ start: 10, end: 14 }],
          utteranceHitCount: 0
        }
      ]
    ])

    const merged = mergeSearchHitMaps(localHits, remoteHits)
    const sorted = filterAndSortCardsBySearch(board.cards, '模糊搜索', '__all__', merged)
    assert.deepEqual(
      sorted.map((c) => c.id),
      ['c2', 'c1']
    )

    const restored = filterAndSortCardsBySearch(board.cards, '', '__all__', new Map())
    assert.deepEqual(
      restored.map((c) => c.id),
      ['c3', 'c1', 'c2']
    )
  })

  test('renders zero extra row on title-only hit and single compact bilingual XSS-safe row on utterance hit', () => {
    const titleOnlyHit: BoardSearchCardHit = {
      cardId: 'c-title',
      bucket: 'done',
      archived: false,
      score: 140,
      primarySource: 'title',
      titleHighlights: [{ start: 0, end: 5 }],
      utteranceHitCount: 0
    }
    assert.equal(renderCardSearchSnippetRow(titleOnlyHit, 'en'), '')
    assert.equal(renderCardSearchSnippetRow(titleOnlyHit, 'zh'), '')

    const titleHtml = renderHighlightedTitleText('Board <img onerror=alert(1)>', 'board', titleOnlyHit)
    assert.ok(titleHtml.includes('<mark class="search-hl">Board</mark>'))
    assert.equal(titleHtml.includes('<img'), false)

    const singleUttHit: BoardSearchCardHit = {
      cardId: 'c-u1',
      bucket: 'done',
      archived: false,
      score: 100,
      primarySource: 'utterance',
      utteranceHitCount: 1,
      bestUtterance: {
        text: 'Check <script>x</script> budget',
        highlights: [{ start: 6, end: 24 }],
        observedAt: 1000
      }
    }
    const enSingle = renderCardSearchSnippetRow(singleUttHit, 'en')
    const zhSingle = renderCardSearchSnippetRow(singleUttHit, 'zh')
    assert.ok(enSingle.includes('>Prompt<'))
    assert.ok(zhSingle.includes('>原话<'))
    assert.equal(enSingle.includes('<script>'), false)
    assert.equal(enSingle.includes('<button'), false)
    assert.equal(RAW_KEY_PATTERN.test(enSingle), false)
    assert.equal(RAW_KEY_PATTERN.test(zhSingle), false)

    const multiUttHit: BoardSearchCardHit = {
      ...singleUttHit,
      utteranceHitCount: 4
    }
    const enMulti = renderCardSearchSnippetRow(multiUttHit, 'en')
    const zhMulti = renderCardSearchSnippetRow(multiUttHit, 'zh')
    assert.ok(enMulti.includes('>4 matches<'))
    assert.ok(zhMulti.includes('>命中 4 条<'))
    assert.equal(RAW_KEY_PATTERN.test(enMulti), false)
    assert.equal(RAW_KEY_PATTERN.test(zhMulti), false)
  })

  test('invalidates virtualList fingerprint when query, highlights, or async snippet changes and wires panel.ts cleanly', () => {
    const fpEmpty = buildSearchHitFingerprint('', null)
    const fpLocal = buildSearchHitFingerprint('256', {
      cardId: 'c1',
      bucket: 'done',
      archived: false,
      score: 100,
      primarySource: 'title',
      titleHighlights: [{ start: 0, end: 3 }],
      utteranceHitCount: 0
    })
    const fpRemote = buildSearchHitFingerprint('256', {
      cardId: 'c1',
      bucket: 'done',
      archived: false,
      score: 118,
      primarySource: 'title',
      titleHighlights: [{ start: 0, end: 3 }],
      utteranceHitCount: 2,
      bestUtterance: {
        text: '排查 256 KiB 限制',
        highlights: [{ start: 3, end: 6 }],
        observedAt: 2000
      }
    })
    assert.notEqual(fpEmpty, fpLocal)
    assert.notEqual(fpLocal, fpRemote)

    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    assert.ok(panelSrc.includes("orca.plugin\n    .request('board.search'") || panelSrc.includes("request('board.search'"))
    assert.ok(panelSrc.includes('buildSearchHitFingerprint('))
    assert.ok(panelSrc.includes('searchRpcSeq'))
    assert.ok(panelSrc.includes('createSearchDebouncer(120)'))
  })

  test('highlights all occurrences inside expanded markdown reply bodies and plain prompts without corrupting HTML tags or XSS escaping', () => {
    const md =
      '好的，**飞书**的签名密钥保持不变。\n\n- 超过 15 分钟没发心跳，飞书群会收到告警\n- 看门狗会在 [飞书文档](https://open.feishu.cn/feishu) 发 `<script>飞书</script>` 提醒'
    const rendered = renderSimpleMarkdown(md, 'zh')
    const highlighted = highlightRenderedMarkdownHtml(rendered, '飞书')

    const markCount = (highlighted.match(/<mark class="search-hl">飞书<\/mark>/g) || []).length
    assert.equal(markCount, 4)
    assert.ok(highlighted.includes('href="https://open.feishu.cn/feishu"'))
    assert.equal(highlighted.includes('<script>'), false)

    const plainPrompt = renderHighlightedPlainText('请帮我排查 <img onerror=1> 飞书告警', '飞书')
    assert.ok(plainPrompt.includes('<mark class="search-hl">飞书</mark>'))
    assert.equal(plainPrompt.includes('<img'), false)
  })

  test('bindSearchClearControl toggles visibility, clears query while keeping focus, preserves Escape behavior, and wires full-height custom clear buttons', () => {
    const inputListeners = new Map<string, Array<(ev: SearchClearEventLike) => void>>()
    const btnListeners = new Map<string, Array<(ev: SearchClearEventLike) => void>>()
    let focusCount = 0
    const changes: string[] = []

    const fakeInput = {
      value: '',
      focus() {
        focusCount += 1
      },
      addEventListener(type: string, listener: (ev: SearchClearEventLike) => void) {
        const list = inputListeners.get(type) ?? []
        list.push(listener)
        inputListeners.set(type, list)
      }
    }
    const fakeBtn = {
      hidden: false,
      addEventListener(type: string, listener: (ev: SearchClearEventLike) => void) {
        const list = btnListeners.get(type) ?? []
        list.push(listener)
        btnListeners.set(type, list)
      }
    }
    const dispatch = (
      map: Map<string, Array<(ev: SearchClearEventLike) => void>>,
      type: string,
      ev: SearchClearEventLike = {}
    ) => {
      for (const fn of map.get(type) ?? []) fn(ev)
    }

    bindSearchClearControl(fakeInput, fakeBtn, (val) => changes.push(val))

    // Empty initially -> clear button is hidden
    assert.equal(fakeBtn.hidden, true)

    // Typing any character reveals clear button immediately and emits value
    fakeInput.value = 'msnip'
    dispatch(inputListeners, 'input')
    assert.equal(fakeBtn.hidden, false)
    assert.deepEqual(changes, ['msnip'])

    // Pointer mousedown prevents input blur flicker before click
    let prevented = false
    dispatch(btnListeners, 'mousedown', {
      preventDefault() {
        prevented = true
      }
    })
    assert.equal(prevented, true)

    // Clicking clear empties query, hides button, triggers list refresh, and keeps input focused
    dispatch(btnListeners, 'click')
    assert.equal(fakeInput.value, '')
    assert.equal(fakeBtn.hidden, true)
    assert.deepEqual(changes, ['msnip', ''])
    assert.equal(focusCount, 1)

    // Escape clears non-empty input, hides button, and keeps focus
    fakeInput.value = 'orca'
    dispatch(inputListeners, 'input')
    assert.equal(fakeBtn.hidden, false)
    let escPrevented = false
    dispatch(inputListeners, 'keydown', {
      key: 'Escape',
      preventDefault() {
        escPrevented = true
      }
    })
    assert.equal(escPrevented, true)
    assert.equal(fakeInput.value, '')
    assert.equal(fakeBtn.hidden, true)
    assert.deepEqual(changes, ['msnip', '', 'orca', ''])
    assert.equal(focusCount, 2)

    // Escape on already-empty input does not intercept default/global Escape handlers
    let emptyEscPrevented = false
    dispatch(inputListeners, 'keydown', {
      key: 'Escape',
      preventDefault() {
        emptyEscPrevented = true
      }
    })
    assert.equal(emptyEscPrevented, false)
    assert.equal(focusCount, 2)

    // Static HTML, CSS, i18n & wiring invariants (no native ::-webkit-search-cancel-button conflict)
    const panelHtml = readFileSync(path.join(UI_DIR, 'panel.html'), 'utf8')
    const hubHtml = readFileSync(path.join(UI_DIR, 'hub.html'), 'utf8')
    const css = readFileSync(path.join(UI_DIR, 'app.css'), 'utf8')
    const panelSrc = readFileSync(path.join(UI_DIR, 'panel.ts'), 'utf8')
    const hubSrc = readFileSync(path.join(UI_DIR, 'hub.ts'), 'utf8')

    assert.ok(panelHtml.includes('class="search-field"'))
    assert.ok(panelHtml.includes('id="review-search-clear"'))
    assert.ok(panelHtml.includes('data-i18n-aria-label="panel.searchClear"'))
    assert.ok(panelHtml.includes('data-i18n-title="panel.searchClear"'))
    assert.ok(hubHtml.includes('id="hub-todo-search-clear"'))

    assert.ok(css.includes('.search-input::-webkit-search-cancel-button'))
    assert.ok(css.includes('display: none;'))
    assert.ok(css.includes('-webkit-appearance: none;'))
    assert.ok(css.includes('.search-clear-btn'))
    assert.ok(css.includes('inset-block: 0;'))
    assert.ok(css.includes('right: 0;'))
    assert.ok(css.includes('width: 32px;'))
    assert.ok(css.includes('padding: 0 34px 0 9px;'))

    assert.ok(panelSrc.includes('bindSearchClearControl(searchInput, searchClearBtn'))
    assert.ok(hubSrc.includes('bindSearchClearControl(todoSearchInput, todoSearchClearBtn'))
  })
})
