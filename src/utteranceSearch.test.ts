import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import type { ReviewBucket, ReviewCard } from './protocol'
import { createUtteranceIndexStore, normalizeOwnerUtterance } from './utteranceIndex'
import {
  buildCenteredSnippet,
  findAllTextHighlightRanges,
  isEditDistanceOne,
  measureVisualUnits,
  normalizeSearchText,
  renderHighlightedHtml,
  scoreTextMatch,
  searchBoardCards,
  tokenizeQuery
} from './utteranceSearch'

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
    workspace: 'board-pro',
    repo: 'orca-review-board',
    paneKey: `pane-${id}`,
    title: `Session ${id}`,
    replyPreview: 'Assistant reply preview',
    updatedAt: 1_700_000_000_000,
    workingSinceAt: bucket === 'working' ? 1_700_000_000_000 : null,
    reviewSinceAt: bucket === 'review' ? 1_700_000_000_000 : null,
    completedAt: bucket === 'done' ? 1_700_000_000_000 : null,
    ...overrides
  }
}

describe('normalizeOwnerUtterance & UtteranceIndexStore', () => {
  test('strips Orca system hints, rejects agent mail/automation/worker preambles, cleans markdown, and caps at 400 chars', () => {
    const withHints = [
      '[Orca: context changed]',
      '<<<',
      'internal metadata block',
      '>>>',
      '[Your MEMORY.md changed]',
      'Added:',
      '<<<',
      'memory diff',
      '>>>',
      '## 排查 [Board Pro](https://example.com/docs) 的 `triage-store-v2` 大小',
      '```ts',
      'const limit = 256',
      '```',
      '[Image #1]'
    ].join('\n')

    const cleaned = normalizeOwnerUtterance(withHints)
    assert.ok(cleaned)
    assert.equal(cleaned.includes('[Orca:'), false)
    assert.equal(cleaned.includes('MEMORY.md'), false)
    assert.equal(cleaned.includes('https://example.com/docs'), false)
    assert.equal(cleaned.includes('```'), false)
    assert.equal(cleaned.includes('`'), false)
    assert.equal(cleaned.includes('[Image'), false)
    assert.ok(cleaned.includes('Board Pro'))
    assert.ok(cleaned.includes('triage-store-v2'))

    assert.equal(normalizeOwnerUtterance('agent mail body', { promptMailType: 'bot:nova' }), null)
    assert.equal(normalizeOwnerUtterance('scheduled check', { isAutomationRun: true }), null)
    assert.equal(normalizeOwnerUtterance('──── From: Bot A (handoff) ────\nSubject: Hi'), null)
    assert.equal(normalizeOwnerUtterance('You are working inside Orca, a multi-agent IDE. Your task ID is: task_1'), null)
    assert.equal(normalizeOwnerUtterance('[Orca: only a hint]'), null)
    assert.equal(normalizeOwnerUtterance('Tidy-up: tidy your memory'), null)

    const longText = `${'a'.repeat(399)}😀tail`
    const capped = normalizeOwnerUtterance(longText)
    assert.ok(capped)
    assert.equal(capped.length <= 400, true)
    assert.equal(capped.charCodeAt(capped.length - 1) >= 0xd800 && capped.charCodeAt(capped.length - 1) <= 0xdbff, false)
  })

  test('deduplicates by itemId and contiguous identical text, and supports fallback_jsonl persistence without touching orca.storage', () => {
    const store = createUtteranceIndexStore(50)
    const added = store.applyDelta({
      maxRowId: 12,
      entries: [
        {
          sessionId: 'chat:Sess-A',
          utterance: { itemId: 'i1', text: '第一句排查外链', norm: '', observedAt: 1000, sequence: 1 }
        },
        {
          sessionId: 'sess-a',
          utterance: { itemId: 'i1', text: '第一句排查外链', norm: '', observedAt: 1000, sequence: 1 }
        },
        {
          sessionId: 'sess-a',
          utterance: { itemId: 'i2', text: '第一句排查外链', norm: '', observedAt: 1001, sequence: 2 }
        },
        {
          sessionId: 'sess-a',
          utterance: { itemId: 'i3', text: '第二句讨论 256 KiB 预算', norm: '', observedAt: 1002, sequence: 3 }
        },
        {
          sessionId: 'sess-a',
          utterance: { itemId: 'i4', text: 'mail noise', norm: '', observedAt: 1003, sequence: 4 },
          meta: { promptMailType: 'worker_done' }
        }
      ]
    })
    assert.equal(added, 2)
    assert.equal(store.lastRowId, 12)
    assert.equal(store.ready, true)
    assert.equal(store.mode, 'sqlite')
    assert.equal(store.getSessionUtterances('sess-a').length, 2)
    store.pruneUnreferenced(new Set(['other-session']))
    assert.equal(store.getSessionUtterances('sess-a').length, 0)
    assert.equal(store.utteranceCount, 0)

    const dir = mkdtempSync(path.join(tmpdir(), 'board-pro-utt-fb-'))
    try {
      const fbPath = path.join(dir, 'utterance-fallback.jsonl')
      const fbStore = createUtteranceIndexStore(50)
      fbStore.markSqliteUnavailable(fbPath)
      assert.equal(fbStore.mode, 'fallback_jsonl')
      assert.equal(fbStore.recordLivePrompt('sess-fb', '排查 Windows 无 python3 降级路径', 2000), true)
      assert.equal(fbStore.recordLivePrompt('sess-fb', '排查 Windows 无 python3 降级路径', 2001), false)
      assert.equal(fbStore.recordLivePrompt('sess-fb', 'You are working inside Orca, a multi-agent IDE.', 2002), false)

      const diskText = readFileSync(fbPath, 'utf8')
      assert.ok(diskText.includes('排查 Windows 无 python3 降级路径'))

      const reloaded = createUtteranceIndexStore(50)
      reloaded.markSqliteUnavailable(fbPath)
      assert.equal(reloaded.ready, true)
      assert.equal(reloaded.getSessionUtterances('sess-fb').length, 1)
      assert.equal(reloaded.getSessionUtterances('sess-fb')[0].text, '排查 Windows 无 python3 降级路径')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('utteranceSearch 4-tier fuzzy matching, ranking, snippets & XSS escaping', () => {
  test('supports CJK, English, fullwidth/case folding, 4-tier scoring, compactness rejection, and ASCII 1-edit typo tolerance', () => {
    assert.equal(normalizeSearchText('　Ｂｏａｒｄ   Ｐｒｏ  256ＫｉＢ '), 'board pro 256kib')
    assert.deepEqual(tokenizeQuery('外链   256  外链'), ['外链', '256'])

    const exact = scoreTextMatch('Board Pro 256KiB 预算', '', ['board pro'], 'board pro')
    assert.ok(exact)
    assert.equal(exact.kind, 'substring')
    assert.equal(exact.score, 115)
    assert.deepEqual(exact.highlights, [{ start: 0, end: 9 }])

    const fullwidthHit = scoreTextMatch('Ｂｏａｒｄ  Pro 面板', '', ['board pro'], 'board pro')
    assert.ok(fullwidthHit)
    assert.deepEqual(fullwidthHit.highlights, [{ start: 0, end: 10 }])

    const tokensHit = scoreTextMatch('关于 256 KiB 的外链架构改造', '', ['外链', '256'], '外链 256')
    assert.ok(tokensHit)
    assert.equal(tokensHit.kind, 'tokens')
    assert.ok(tokensHit.score >= 82 && tokensHit.score < 100)

    const subseqHit = scoreTextMatch('支持模糊的发言搜索体验', '', ['模糊搜索'], '模糊搜索')
    assert.ok(subseqHit)
    assert.equal(subseqHit.kind, 'subsequence')
    assert.ok(subseqHit.score >= 45 && subseqHit.score <= 68)

    const noisyScattered = '模' + 'x'.repeat(25) + '糊' + 'y'.repeat(25) + '搜' + 'z'.repeat(25) + '索'
    assert.equal(scoreTextMatch(noisyScattered, '', ['模糊搜索'], '模糊搜索'), null)
    assert.equal(scoreTextMatch('abc', '', ['z'], 'z'), null)

    assert.equal(isEditDistanceOne('baord', 'board'), true)
    assert.equal(isEditDistanceOne('storge', 'storage'), true)
    assert.equal(isEditDistanceOne('board', 'boerd'), true)
    assert.equal(isEditDistanceOne('board', 'bored'), false)
    assert.equal(isEditDistanceOne('board', 'broadly'), false)

    const typoTransposition = scoreTextMatch('Fix board storage budget', '', ['baord'], 'baord')
    assert.ok(typoTransposition)
    assert.equal(typoTransposition.score, 55)
    assert.deepEqual(typoTransposition.highlights, [{ start: 4, end: 9 }])

    const typoMiddleMissing = scoreTextMatch('Check storage quota', '', ['storge'], 'storge')
    assert.ok(typoMiddleMissing)
    assert.ok(typoMiddleMissing.score >= 55)

    const typoExtraChar = scoreTextMatch('Check storage quota', '', ['storrage'], 'storrage')
    assert.ok(typoExtraChar)
    assert.equal(typoExtraChar.score, 55)
    assert.deepEqual(typoExtraChar.highlights, [{ start: 6, end: 13 }])

    assert.equal(scoreTextMatch('Check cat dog', '', ['cot'], 'cot'), null)
  })

  test('ranks title > same-utterance multi-token > cross-utterance union and covers all 4 buckets plus archived', () => {
    const store = createUtteranceIndexStore(50)
    store.applyDelta({
      maxRowId: 10,
      entries: [
        {
          sessionId: 's-same',
          utterance: { itemId: 'u1', text: '把外链和 256 预算一起排查一下', norm: '', observedAt: 5000, sequence: 1 }
        },
        {
          sessionId: 's-same',
          utterance: { itemId: 'u2', text: '再次确认外链 256 没有超标', norm: '', observedAt: 6000, sequence: 2 }
        },
        {
          sessionId: 's-cross',
          utterance: { itemId: 'u3', text: '第一轮聊外链提交策略', norm: '', observedAt: 7000, sequence: 1 }
        },
        {
          sessionId: 's-cross',
          utterance: { itemId: 'u4', text: '第二轮看 256 限制怎么绕开', norm: '', observedAt: 8000, sequence: 2 }
        },
        {
          sessionId: 's-arch',
          utterance: { itemId: 'u5', text: '归档对话里的外链 256 排查记录', norm: '', observedAt: 9000, sequence: 1 }
        }
      ]
    })

    const cards: ReviewCard[] = [
      makeCard('s-title', 'review', { title: '外链 256 预算改造', updatedAt: 1000 }),
      makeCard('s-same', 'done', { title: '普通标题 A', updatedAt: 2000 }),
      makeCard('s-cross', 'working', { title: '普通标题 B', updatedAt: 3000 }),
      makeCard('s-miss', 'snoozed', { title: '完全无关的对话', promptPreview: '只有外链没有数字', updatedAt: 4000 })
    ]
    const archivedCards: ReviewCard[] = [
      makeCard('s-arch', 'done', { title: '已归档任务', archivedAt: 9000 })
    ]

    const hits = searchBoardCards(cards, archivedCards, store, '外链 256')
    assert.deepEqual(
      hits.map((h) => h.cardId),
      ['s-title', 's-same', 's-arch', 's-cross']
    )
    assert.equal(hits[0].primarySource, 'title')
    assert.equal(hits[0].utteranceHitCount, 0)
    assert.ok(hits[0].titleHighlights && hits[0].titleHighlights.length > 0)

    assert.equal(hits[1].primarySource, 'utterance')
    assert.equal(hits[1].utteranceHitCount, 2)
    assert.ok(hits[1].bestUtterance)

    assert.equal(hits[2].archived, true)
    assert.equal(hits[2].utteranceHitCount, 1)

    assert.equal(hits[3].primarySource, 'utterance')
    assert.ok(hits[1].score > hits[3].score, 'same-utterance all-token match must outrank cross-utterance union')
  })

  test('buildCenteredSnippet enforces <= 90 chars, safe UTF-16 ranges, and renderHighlightedHtml escapes XSS payloads', () => {
    const longPrefix = '前文上下文说明'.repeat(12)
    const longSuffix = '后续补充验证记录'.repeat(12)
    const payload = `${longPrefix}🔥<script>alert("xss")</script>🔥${longSuffix}`
    const needle = '<script>alert("xss")</script>'
    const start = payload.indexOf(needle)
    const snippet = buildCenteredSnippet(payload, [{ start, end: start + needle.length }], 90, 12345)

    assert.equal(snippet.text.length <= 90, true)
    assert.equal(snippet.observedAt, 12345)
    assert.equal(snippet.highlights.length, 1)
    const hl = snippet.highlights[0]
    assert.equal(snippet.text.slice(hl.start, hl.end), needle)

    const html = renderHighlightedHtml(snippet.text, snippet.highlights)
    assert.equal(html.includes('<script>'), false)
    assert.ok(html.includes('<mark class="search-hl">&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;</mark>'))
  })

  test('buildCenteredSnippet keeps mid-sentence and tail-end CJK matches inside narrow single-line sidebar viewport', () => {
    const midSentence =
      '前面有一大段关于免费额度和水印配置的说明，水印配置也能设，具体配什么？还有额度，一天内同一多端请求超限时要发飞书告警通知给负责人并记录日志。'
    const midIdx = midSentence.indexOf('飞书')
    const midSnippet = buildCenteredSnippet(midSentence, [{ start: midIdx, end: midIdx + 2 }], 90, 1000)
    assert.equal(midSnippet.highlights.length, 1)
    const midHl = midSnippet.highlights[0]
    assert.equal(midSnippet.text.slice(midHl.start, midHl.end), '飞书')
    const midPrefixUnits = measureVisualUnits(midSnippet.text.slice(0, midHl.start))
    assert.ok(
      midPrefixUnits <= 18,
      `expected leading visual units <= 18 for narrow 1-line sidebar, got ${midPrefixUnits} in "${midSnippet.text}"`
    )

    const tailSentence =
      '这是很长的一段前置需求说明，涵盖权限校验、存储预算与缓存命中策略、重试逻辑、灰度发布方案，最后把结果推送到飞书'
    const tailIdx = tailSentence.indexOf('飞书')
    const tailSnippet = buildCenteredSnippet(tailSentence, [{ start: tailIdx, end: tailIdx + 2 }], 90, 2000)
    assert.equal(tailSnippet.highlights.length, 1)
    const tailHl = tailSnippet.highlights[0]
    assert.equal(tailSnippet.text.slice(tailHl.start, tailHl.end), '飞书')
    const tailPrefixUnits = measureVisualUnits(tailSnippet.text.slice(0, tailHl.start))
    assert.ok(
      tailPrefixUnits <= 18,
      `expected tail match leading visual units <= 18, got ${tailPrefixUnits} in "${tailSnippet.text}"`
    )
  })

  test('findAllTextHighlightRanges highlights every occurrence across multi-paragraph reply bodies', () => {
    const reply =
      '好的，飞书的签名密钥就保持现在这个，不重置。\n心跳监控照常运行。以后哪台 VPS 超过 15 分钟没发心跳，飞书群会收到告警，看门狗会在飞书发提醒。'
    const ranges = findAllTextHighlightRanges(reply, '飞书')
    assert.equal(ranges.length, 3)
    for (const r of ranges) {
      assert.equal(reply.slice(r.start, r.end), '飞书')
    }
  })
})
