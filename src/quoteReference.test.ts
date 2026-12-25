// Comprehensive unit & integration tests for Board Pro one-click card quote reference (Plan A).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { DEFAULT_LOCALE, setLocale, t } from './i18n/index'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type { LiveSession, NeedsYouItem, ReviewCard } from './protocol'
import {
  QUOTE_SHORT_ID_LEN,
  QUOTE_SHORT_TITLE_MAX_CHARS,
  buildComposerPastePayload,
  buildPbcopyEnv,
  extractShortSessionId,
  formatCardQuoteReference,
  formatQuoteShortTitle,
  insertQuoteIntoActiveChatComposer,
  inspectNativeComposerInTree
} from './quoteReference'
import {
  CARD_OPEN_INTERACTIVE_SELECTOR,
  createCardPointerGestureTracker,
  isCardOpenInteractiveTarget,
  renderCardQuoteButton,
  resolveCardOpenIdOnKeydown,
  type ClosestCapableElement
} from './ui/cardOpenInteraction'
import { createOptimisticFocus, isCardCurrentConversation } from './ui/currentOpenGuard'
import { matchActiveSessionByTab, parseActiveChatFromAxTree } from './activeChatProbe'
import * as workerModule from './worker'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli|quote)\.[a-zA-Z0-9_.]+\b/

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:abc-123',
    kind: 'chat',
    agent: 'codex',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'board-pro',
    repo: 'board-pro-workspace',
    paneKey: 'pane-1',
    title: '实现卡片一键引用功能',
    replyPreview: '已完成方案 A 设计，并验证了 0px 高度抖动与防误发送红线。',
    updatedAt: 1_700_000_000_000,
    reviewSinceAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

function makeFakeElement(
  matchedSelectors: string[],
  opts?: { dataset?: Record<string, string | undefined>; parent?: ClosestCapableElement | null }
): ClosestCapableElement {
  const self: ClosestCapableElement = {
    dataset: opts?.dataset,
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim())
      for (const m of matchedSelectors) {
        if (parts.includes(m)) return self
      }
      if (opts?.parent) return opts.parent.closest(selector)
      return null
    }
  }
  return self
}

const SAMPLE_SAFE_NATIVE_CHAT_TREE = [
  'App=com.stablyai.orca (pid 91145)',
  'Window: "Orca", App: Orca.',
  '',
  '0 standard window Orca',
  '\t1 container Orca',
  '\t\t116 container',
  '\t\t\t119 pop up button 聊天设置',
  '\t\t452 container',
  '\t\t\t120 container',
  '\t\t\t\t121 container 对话',
  '\t\t\t\t\t454 text 历史消息内容',
  '\t\t\t338 container',
  '\t\t\t\t340 text entry area (settable) 有问题尽管问，@ 或 /',
  '\t\t355 container Board Pro',
  '\t\t\t356 HTML 内容 Board Pro',
  '\t\t\t\t366 text entry area (settable) 插件内回复框',
  '',
  'The focused UI element is 366 text entry area (settable) 插件内回复框.'
].join('\n')

const SAMPLE_NATIVE_CHAT_WITH_DRAFT = [
  'App=com.stablyai.orca (pid 91145)',
  'Window: "Orca", App: Orca.',
  '',
  '0 standard window Orca',
  '\t1 container Orca',
  '\t\t116 container',
  '\t\t\t119 pop up button 聊天设置',
  '\t\t452 container',
  '\t\t\t120 container',
  '\t\t\t\t121 container 对话',
  '\t\t\t338 container',
  '\t\t\t\t340 text entry area (settable) 有问题尽管问，@ 或 /, Value: 请结合下面任务帮我核对一下：',
  '',
  'The focused UI element is 340 text entry area (settable) 有问题尽管问，@ 或 /.'
].join('\n')

const SAMPLE_NATIVE_CHAT_FOCUSED_EMPTY = [
  'App=com.stablyai.orca (pid 91145)',
  'Window: "Orca", App: Orca.',
  '',
  '0 standard window Orca',
  '\t1 container Orca',
  '\t\t116 container',
  '\t\t\t119 pop up button 聊天设置',
  '\t\t452 container',
  '\t\t\t120 container',
  '\t\t\t\t121 container 对话',
  '\t\t\t\t\t454 text 历史消息内容',
  '\t\t\t338 container',
  '\t\t\t\t340 text entry area (settable) 有问题尽管问，@ 或 /',
  '',
  'The focused UI element is 340 text entry area (settable) 有问题尽管问，@ 或 /.'
].join('\n')

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
})

describe('quoteReference — 方案 A 单行原生 `@` 风格、8 位短 ID、16 字截断与中英文 i18n', () => {
  test('代码工作区 / Worker 会话卡：中英统一 `@<workspace> (#<8位短ID>) `，优先用干净工作区名，绝不带入脏路径标题', () => {
    const workerCard = makeCard({
      id: 'orca_session_id:850f4af1-608c-488e-bc66-ef338a6d030a',
      isBotChat: false,
      botName: undefined,
      workspace: 'halo-web-upgrade',
      repo: 'halo-web',
      bucket: 'working',
      title: 'Read /workspace/repo/skills/deploy/SKILL.md in full and execute all migration steps',
      replyPreview: '第一行摘要\n第二行摘要'
    })

    const zhOut = formatCardQuoteReference(workerCard, { locale: 'zh' })
    const enOut = formatCardQuoteReference(workerCard, { locale: 'en' })
    assert.equal(zhOut, '@halo-web-upgrade (#850f4af1) ')
    assert.equal(enOut, '@halo-web-upgrade (#850f4af1) ')
    assert.equal(zhOut.includes('\n'), false)
    assert.equal(zhOut.includes('SKILL.md'), false)
    assert.equal(zhOut.includes('摘要'), false)
    assert.equal(RAW_KEY_PATTERN.test(zhOut), false)
    assert.equal(RAW_KEY_PATTERN.test(enOut), false)

    // No sessionId -> omit (#shortId) parentheses
    const noIdCard = makeCard({
      id: 'chat:   ',
      workspace: 'halo-web-upgrade',
      repo: 'halo-web',
      title: '随意长标题'
    })
    assert.equal(formatCardQuoteReference(noIdCard, { locale: 'zh' }), '@halo-web-upgrade ')
    assert.equal(formatCardQuoteReference(noIdCard, { locale: 'en' }), '@halo-web-upgrade ')

    // Missing workspace & repo -> fallback to cleaned <=16 char short title
    const noWorkspaceCard = makeCard({
      id: 'chat:99ab12cd-0000-4000-8000-000000000001',
      workspace: '',
      repo: '',
      title: '1215 | 开发 | 实现 Board Pro 单行原生引用并验证全流程'
    })
    const fallbackOut = formatCardQuoteReference(noWorkspaceCard, { locale: 'zh' })
    assert.equal(fallbackOut, '@实现 Board Pro 单行原... (#99ab12cd) ')
    assert.equal(fallbackOut.includes('\n'), false)
  })

  test('Bot 聊天卡：中英双语模板、16 字可见字符截断、8 位短 ID 与无标题/无 ID 兜底', () => {
    const botCard = makeCard({
      id: 'chat:7551e58d-608c-488e-bc66-ef338a6d030a',
      isBotChat: true,
      botName: 'Orbit',
      workspace: 'Orbit',
      repo: 'Bots',
      bucket: 'review',
      title: 'Board iOS应用原生化架构设计与评审方案',
      replyPreview: '已定位到轮询锁冲突，建议拆分读写队列并补齐回归单测。'
    })

    const zhOut = formatCardQuoteReference(botCard, { locale: 'zh' })
    assert.equal(zhOut, '@Orbit「Board iOS应用原生化架构...」(#7551e58d) ')
    assert.equal(zhOut.includes('\n'), false)
    assert.equal(zhOut.includes('摘要'), false)
    assert.equal(RAW_KEY_PATTERN.test(zhOut), false)

    const enOut = formatCardQuoteReference(botCard, { locale: 'en' })
    assert.equal(enOut, '@Orbit "Board iOS应用原生化架构..." (#7551e58d) ')
    assert.equal(enOut.includes('\n'), false)
    assert.equal(enOut.includes('Summary'), false)
    assert.equal(RAW_KEY_PATTERN.test(enOut), false)

    // Short title <= 16 chars -> keep verbatim without ellipsis
    const exactShortBot = makeCard({
      id: 'chat:7551e58d-608c-488e-bc66-ef338a6d030a',
      isBotChat: true,
      botName: '🇺🇸DemoBot',
      workspace: '🇺🇸DemoBot',
      title: '排查同步延迟'
    })
    assert.equal(formatCardQuoteReference(exactShortBot, { locale: 'zh' }), '@🇺🇸DemoBot「排查同步延迟」(#7551e58d) ')
    assert.equal(formatCardQuoteReference(exactShortBot, { locale: 'en' }), '@🇺🇸DemoBot "排查同步延迟" (#7551e58d) ')

    // Empty / untitled title -> omit title part completely
    for (const emptyTitle of ['', '   ', 'Untitled', 'Untitled Chat', '未命名对话']) {
      const untitledBot = makeCard({
        id: 'chat:7551e58d-608c-488e',
        isBotChat: true,
        botName: 'Echo',
        title: emptyTitle
      })
      assert.equal(formatCardQuoteReference(untitledBot, { locale: 'zh' }), '@Echo (#7551e58d) ')
      assert.equal(formatCardQuoteReference(untitledBot, { locale: 'en' }), '@Echo (#7551e58d) ')
    }

    // Missing sessionId on Bot card -> omit (#shortId)
    const noIdBot = makeCard({
      id: '',
      isBotChat: true,
      botName: 'Echo',
      title: '排查同步延迟'
    })
    assert.equal(formatCardQuoteReference(noIdBot, { locale: 'zh' }), '@Echo「排查同步延迟」 ')
    assert.equal(formatCardQuoteReference(noIdBot, { locale: 'en' }), '@Echo "排查同步延迟" ')
  })

  test('Needs you 拍板事项卡：中英双语 `@事项#N` / `@item#N`、16 字截断与无 itemNumber 回退', () => {
    const itemCard = makeCard({
      id: 'item:216',
      kind: 'item',
      bucket: 'review',
      needsDecision: true,
      isBotChat: true,
      botName: 'Echo',
      workspace: 'Echo',
      title: 'Board iOS应用原生化架构升级拍板',
      itemNumber: 216,
      itemChatId: 'chat:9988aabb-ccdd-eeff',
      itemContext: '背景：本地测试已通过，等待确认是否直接发版。',
      itemQuestions: [
        {
          prompt: '确认采用方案 A 吗？',
          options: [{ label: '确认方案 A' }, { label: '暂缓' }]
        }
      ],
      replyPreview: ''
    })

    const zhOut = formatCardQuoteReference(itemCard, { locale: 'zh' })
    assert.equal(zhOut, '@事项#216「Board iOS应用原生化架构...」 ')
    assert.equal(zhOut.includes('\n'), false)
    assert.equal(RAW_KEY_PATTERN.test(zhOut), false)

    const enOut = formatCardQuoteReference(itemCard, { locale: 'en' })
    assert.equal(enOut, '@item#216 "Board iOS应用原生化架构..." ')
    assert.equal(enOut.includes('\n'), false)
    assert.equal(RAW_KEY_PATTERN.test(enOut), false)

    // Needs you with empty title -> omit title brackets
    const untitledItem = makeCard({
      id: 'item:216',
      kind: 'item',
      itemNumber: 216,
      title: 'Untitled Chat'
    })
    assert.equal(formatCardQuoteReference(untitledItem, { locale: 'zh' }), '@事项#216 ')
    assert.equal(formatCardQuoteReference(untitledItem, { locale: 'en' }), '@item#216 ')

    // Needs you without itemNumber -> fallback to Bot card or Workspace card format
    const itemNoNumBot = makeCard({
      id: 'item:uid-only',
      kind: 'item',
      itemNumber: undefined,
      itemChatId: 'chat:11223344-5566-7788',
      isBotChat: true,
      botName: 'Echo',
      title: '发版确认'
    })
    assert.equal(formatCardQuoteReference(itemNoNumBot, { locale: 'zh' }), '@Echo「发版确认」(#11223344) ')

    const itemNoNumWs = makeCard({
      id: 'item:uid-only',
      kind: 'item',
      itemNumber: undefined,
      itemChatId: 'orca_session_id:abcdef12-9999',
      isBotChat: false,
      botName: undefined,
      workspace: 'feat-quote-v086',
      title: '发版确认'
    })
    assert.equal(formatCardQuoteReference(itemNoNumWs, { locale: 'en' }), '@feat-quote-v086 (#abcdef12) ')
  })

  test('历史回合快照卡：优先使用 sourceSessionId 提取 8 位短 ID', () => {
    const snapCard = makeCard({
      id: 'turn:chat:7551e58d-608c-488e:fp-1',
      isTurnSnapshot: true,
      sourceSessionId: 'chat:7551e58d-608c-488e-bc66-ef338a6d030a',
      isBotChat: true,
      botName: 'Echo',
      bucket: 'done',
      title: '旧回合审查结论',
      replyPreview: '已通过全部门禁'
    })

    assert.equal(formatCardQuoteReference(snapCard, { locale: 'zh' }), '@Echo「旧回合审查结论」(#7551e58d) ')
    assert.equal(formatCardQuoteReference(snapCard, { locale: 'en' }), '@Echo "旧回合审查结论" (#7551e58d) ')
  })

  test('extractShortSessionId 与 formatQuoteShortTitle：前缀剥离、换行清洗、Unicode/Emoji 截断与零换行保障', () => {
    assert.equal(QUOTE_SHORT_ID_LEN, 8)
    assert.equal(QUOTE_SHORT_TITLE_MAX_CHARS, 16)
    assert.equal(extractShortSessionId('orca_session_id:850f4af1-608c-488e-bc66-ef338a6d030a'), '850f4af1')
    assert.equal(extractShortSessionId('chat:7551e58d-608c-488e-bc66-ef338a6d030a'), '7551e58d')
    assert.equal(extractShortSessionId('chat:orca_session_id:deadbeef-1234'), 'deadbeef')
    assert.equal(extractShortSessionId('turn:chat:cafe1234-5678:fp-1'), 'cafe1234')
    assert.equal(extractShortSessionId('short'), 'short')
    assert.equal(extractShortSessionId('  chat:   '), '')

    // Emoji flag grapheme (`🇺🇸` = 1 visible char) + newlines never produce broken surrogate pairs or line breaks
    const messyTitle = '  1215 | 修复 | 🇺🇸全球节点同步延迟\n\t排查与重构方案验证  '
    const shortTitle = formatQuoteShortTitle(messyTitle, 'zh')
    assert.equal(shortTitle.includes('\n'), false)
    assert.equal(shortTitle.includes('\r'), false)
    assert.equal(shortTitle.includes('\t'), false)
    assert.equal(shortTitle, '🇺🇸全球节点同步延迟 排查与重构方...')
    assert.equal(formatQuoteShortTitle('1234567890123456', 'en'), '1234567890123456')
    assert.equal(formatQuoteShortTitle('12345678901234567', 'en'), '1234567890123456...')

    // Even multi-line workspace/botName inputs strictly produce a single line
    const multiLineCard = makeCard({
      id: 'chat:12345678-aaaa',
      workspace: 'line1\nline2\r\n\tline3',
      title: 'title1\ntitle2'
    })
    const out = formatCardQuoteReference(multiLineCard, { locale: 'zh' })
    assert.equal(out.includes('\n'), false)
    assert.equal(out.includes('\r'), false)
    assert.equal(out, '@line1 line2 line3 (#12345678) ')
  })
})

describe('ui/cardOpenInteraction — 点击「引用」按钮防误触与 0px 高度抖动不变量', () => {
  test('CARD_OPEN_INTERACTIVE_SELECTOR 显式包含引用按钮选择器，点击按钮及其子节点绝不触发 card.open', () => {
    assert.ok(CARD_OPEN_INTERACTIVE_SELECTOR.includes('[data-quote-btn]'))
    assert.ok(CARD_OPEN_INTERACTIVE_SELECTOR.includes('.card-quote-btn'))

    const quoteBtn = makeFakeElement(['button', '[data-action]', '[data-quote-btn]', '.card-quote-btn'], {
      dataset: { action: 'quote', quoteBtn: '1', id: 'chat:1' }
    })
    const svgChild = makeFakeElement([], { parent: quoteBtn })
    const spanChild = makeFakeElement([], { parent: quoteBtn })

    assert.equal(isCardOpenInteractiveTarget(quoteBtn), true)
    assert.equal(isCardOpenInteractiveTarget(svgChild), true)
    assert.equal(isCardOpenInteractiveTarget(spanChild), true)

    const tracker = createCardPointerGestureTracker()
    for (const target of [quoteBtn, svgChild, spanChild]) {
      tracker.onPointerDown({ button: 0, clientX: 20, clientY: 20, target })
      assert.equal(
        tracker.shouldOpenOnClick({ clientX: 20, clientY: 20, target }),
        false,
        'clicking quote button or its children must NEVER open the card'
      )
    }

    // Keyboard Enter/Space when focused on quote button must NOT trigger card.open.
    assert.equal(resolveCardOpenIdOnKeydown({ key: 'Enter', target: quoteBtn }), null)
    assert.equal(resolveCardOpenIdOnKeydown({ key: ' ', target: quoteBtn }), null)
  })

  test('renderCardQuoteButton 覆盖 idle / quoting / inserted / copied 幽灵纯图标状态且保留完整双语 title/aria-label 零裸 key', () => {
    for (const locale of ['en', 'zh'] as const) {
      const idleHtml = renderCardQuoteButton('chat:1', { state: 'idle', locale })
      assert.ok(idleHtml.includes('data-action="quote"'))
      assert.ok(idleHtml.includes('data-quote-btn="1"'))
      assert.ok(idleHtml.includes('class="card-quote-btn"'))
      assert.ok(idleHtml.includes('<svg '))
      assert.equal(idleHtml.includes('<span>'), false, 'ghost icon quote button must not render persistent text label')
      assert.ok(idleHtml.includes(`aria-label="${locale === 'zh' ? '引用' : 'Quote'}"`))
      assert.equal(idleHtml.includes('disabled'), false)
      assert.equal(RAW_KEY_PATTERN.test(idleHtml), false)

      const quotingHtml = renderCardQuoteButton('chat:1', { state: 'quoting', locale })
      assert.ok(quotingHtml.includes('is-quoting'))
      assert.ok(quotingHtml.includes('disabled'))
      assert.ok(quotingHtml.includes('aria-busy="true"'))
      assert.ok(quotingHtml.includes('class="quote-spin"'))
      assert.ok(quotingHtml.includes(`aria-label="${locale === 'zh' ? '插入中…' : 'Inserting…'}"`))
      assert.equal(RAW_KEY_PATTERN.test(quotingHtml), false)

      const insertedHtml = renderCardQuoteButton('chat:1', { state: 'inserted', locale })
      assert.ok(insertedHtml.includes('is-quoted'))
      assert.ok(insertedHtml.includes(locale === 'zh' ? '已插入' : 'Inserted'))
      assert.equal(RAW_KEY_PATTERN.test(insertedHtml), false)

      const copiedHtml = renderCardQuoteButton('chat:1', { state: 'copied', locale })
      assert.ok(copiedHtml.includes('is-copied'))
      assert.ok(copiedHtml.includes(locale === 'zh' ? '已复制' : 'Copied'))
      assert.equal(RAW_KEY_PATTERN.test(copiedHtml), false)
    }
  })

  test('panel.ts 与 app.css 不变量：全 6 类卡片均接入当前会话隐藏+幽灵引用图标，无常驻粗边框且严格锁定 20px 高度', () => {
    const panelSrc = readFileSync(path.join(SRC_DIR, 'ui', 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(SRC_DIR, 'ui', 'app.css'), 'utf8')

    const sections: [string, string][] = [
      ['renderNeedsYouCard', 'renderReplyPreviewBlock'],
      ['renderReviewCard', 'renderWorkingCard'],
      ['renderWorkingCard', 'renderSnoozedCard'],
      ['renderSnoozedCard', 'renderDoneCard'],
      ['renderDoneCard', 'renderArchivedCardsList'],
      ['renderArchivedCardsList', 'syncWorkingBeamPhase']
    ]
    for (const [fnName, nextFnName] of sections) {
      const start = panelSrc.indexOf(`function ${fnName}(`)
      const end = panelSrc.indexOf(`function ${nextFnName}(`, start)
      assert.ok(start >= 0 && end > start, `expected ${fnName} before ${nextFnName}`)
      const body = panelSrc.slice(start, end)
      assert.ok(body.includes('renderCardQuoteButton('), `${fnName} must render quote button`)
      assert.ok(body.includes('isCardCurrentConversation('), `${fnName} must hide quote button on current active chat`)
    }

    // Immediate 0ms loading state before RPC call.
    const handleIdx = panelSrc.indexOf('async function handleQuoteCard(')
    const reqIdx = panelSrc.indexOf("orca.plugin.request('card.quote'", handleIdx)
    const addQuotingIdx = panelSrc.indexOf('quotingCardIds.add(id)', handleIdx)
    const renderLoadingIdx = panelSrc.indexOf('renderReviewView({ forceCardId: id })', handleIdx)
    assert.ok(handleIdx >= 0 && addQuotingIdx > handleIdx && renderLoadingIdx > addQuotingIdx && reqIdx > renderLoadingIdx)

    const quoteRule = cssSrc.match(/\.card-quote-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(quoteRule.includes('width: 22px;'))
    assert.ok(quoteRule.includes('height: 20px;'))
    assert.ok(quoteRule.includes('min-height: 20px;'))
    assert.ok(quoteRule.includes('max-height: 20px;'))
    assert.ok(quoteRule.includes('border: 1px solid transparent;'))
    assert.ok(quoteRule.includes('background: transparent;'))
    assert.ok(quoteRule.includes('opacity: 0.36;'))
    assert.ok(cssSrc.includes('.card:hover .card-quote-btn,'))
    assert.equal(/linear-gradient|radial-gradient/.test(quoteRule), false, 'no cheap AI-slop gradients')
  })
})

describe('quoteReference — AX 安全边界、不覆盖已有内容、禁发 Enter 与剪贴板平滑降级', () => {
  test('inspectNativeComposerInTree 精准识别原生聊天输入框，拒绝插件面板、查找栏与侧边栏', () => {
    const safeInfo = inspectNativeComposerInTree(SAMPLE_SAFE_NATIVE_CHAT_TREE)
    assert.equal(safeInfo.safe, true)
    assert.equal(safeInfo.composerIndex, 340)
    assert.equal(safeInfo.hasExistingContent, false)

    const withDraft = inspectNativeComposerInTree(SAMPLE_NATIVE_CHAT_WITH_DRAFT)
    assert.equal(withDraft.safe, true)
    assert.equal(withDraft.composerIndex, 340)
    assert.equal(withDraft.hasExistingContent, true)
    assert.equal(withDraft.existingValue, '请结合下面任务帮我核对一下：')

    // Real Electron/Orca root webview `HTML 内容 Orca` + descendant text node inside contenteditable composer.
    const realOrcaTreeWithChildText = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t2 scroll area',
      '\t\t\t3 HTML 内容 Orca',
      '\t\t\t\t112 pop up button 聊天设置',
      '\t\t\t\t115 container 对话',
      '\t\t\t\t392 text entry area (settable) 有问题尽管问，@ 或 / 测试保留前缀',
      '\t\t\t\t\t473 text 测试保留前缀',
      '\t\t\t\t406 container Board Pro',
      '\t\t\t\t\t407 HTML 内容 Board Pro',
      '\t\t\t\t\t\t420 text entry area (settable) 插件内输入框'
    ].join('\n')
    const realInfo = inspectNativeComposerInTree(realOrcaTreeWithChildText)
    assert.equal(realInfo.safe, true)
    assert.equal(realInfo.composerIndex, 392)
    assert.equal(realInfo.hasExistingContent, true)
    assert.equal(realInfo.existingValue, '测试保留前缀')

    // Reject composer inside a third-party plugin webview (`HTML 内容 Other Plugin`).
    const otherPluginTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t2 HTML 内容 Orca',
      '\t\t\t10 container 对话',
      '\t\t\t20 HTML 内容 Other Plugin',
      '\t\t\t\t21 text entry area (settable) 插件草稿'
    ].join('\n')
    const otherPluginRes = inspectNativeComposerInTree(otherPluginTree)
    assert.equal(otherPluginRes.safe, false)
    assert.equal(otherPluginRes.reason, 'unsafe_composer_container')

    // Reject composer located inside a sidebar container.
    const sidebarOnlyTree = [
      '0 standard window Orca',
      '\t1 container 对话',
      '\t2 container 侧边栏',
      '\t\t20 text entry area (settable) 侧边栏输入框'
    ].join('\n')
    const sidebarRes = inspectNativeComposerInTree(sidebarOnlyTree)
    assert.equal(sidebarRes.safe, false)
    assert.equal(sidebarRes.reason, 'unsafe_composer_container')

    // Reject Find-in-chat input or non-chat view (e.g. Terminal / Settings).
    const settingsTree = [
      '0 standard window Orca',
      '\t1 container Settings',
      '\t\t10 text entry area (settable) API Key'
    ].join('\n')
    const settingsRes = inspectNativeComposerInTree(settingsTree)
    assert.equal(settingsRes.safe, false)
    assert.equal(settingsRes.reason, 'chat_not_ready')

    const findBarOnlyTree = [
      '0 standard window Orca',
      '\t1 container Conversation',
      '\t2 container',
      '\t\t21 text entry area (settable) Find in chat'
    ].join('\n')
    const findBarRes = inspectNativeComposerInTree(findBarOnlyTree)
    assert.equal(findBarRes.safe, false)
    assert.equal(findBarRes.reason, 'composer_not_found')
  })

  test('buildComposerPastePayload 行内智能空格衔接（绝不强制前置 \\n，保留末尾空格）', () => {
    const quote = '@halo-web-upgrade (#850f4af1) '
    assert.equal(buildComposerPastePayload(quote, null), quote)
    assert.equal(buildComposerPastePayload(quote, ''), quote)
    assert.equal(buildComposerPastePayload(quote, '   '), quote)
    assert.equal(buildComposerPastePayload(quote, '帮我看看'), ` ${quote}`)
    assert.equal(buildComposerPastePayload(quote, '帮我看看 '), quote)
    assert.equal(buildComposerPastePayload(quote, '第一行\n'), quote)
    assert.equal(buildComposerPastePayload(quote, '帮我看看').includes('\n'), false)

    // macOS GUI workers often lack LANG -> buildPbcopyEnv forces UTF-8 so pbcopy never drops CJK text.
    const fromEmpty = buildPbcopyEnv({})
    assert.equal(fromEmpty.LANG, 'en_US.UTF-8')
    assert.equal(fromEmpty.LC_CTYPE, 'UTF-8')
    const fromC = buildPbcopyEnv({ LANG: 'C', LC_CTYPE: 'POSIX' })
    assert.equal(fromC.LANG, 'en_US.UTF-8')
    assert.equal(fromC.LC_CTYPE, 'UTF-8')
    const fromZh = buildPbcopyEnv({ LANG: 'zh_CN.UTF-8', LC_CTYPE: 'zh_CN.UTF-8' })
    assert.equal(fromZh.LANG, 'zh_CN.UTF-8')
    assert.equal(fromZh.LC_CTYPE, 'zh_CN.UTF-8')
  })

  test('insertQuoteIntoActiveChatComposer：空输入框 3 步极速路径（保留末尾单空格、免 list-windows、跳过 Cmd+Down）', async () => {
    const calls: string[][] = []
    let sleepCount = 0
    let resolvedWinId: number | null = null

    const res = await insertQuoteIntoActiveChatComposer(
      '@halo-web-upgrade (#850f4af1) ',
      {
        platform: 'darwin',
        sleep: async () => {
          sleepCount += 1
        },
        writeClipboard: async () => true,
        onWindowIdResolved: (id) => {
          resolvedWinId = id
        },
        runOrcaJson: async (args) => {
          calls.push(args)
          const sub = args[1]
          if (sub === 'get-app-state') {
            return {
              ok: true,
              result: {
                snapshot: {
                  window: { id: 3160, isMinimized: false, isOffscreen: false },
                  treeText: SAMPLE_SAFE_NATIVE_CHAT_TREE
                }
              }
            }
          }
          if (sub === 'click') {
            return {
              ok: true,
              result: {
                snapshot: {
                  window: { id: 3160, isMinimized: false, isOffscreen: false },
                  focusedElementId: 340,
                  treeText: 'No change in the accessibility tree since the previous snapshot.\n\nThe focused UI element is 340 text entry area (settable) 有问题尽管问，@ 或 /.'
                }
              }
            }
          }
          return { ok: true, result: {} }
        }
      }
    )

    assert.equal(res.ok, true)
    assert.equal(res.mode, 'inserted')
    assert.equal(res.text, '@halo-web-upgrade (#850f4af1) ')
    assert.equal(resolvedWinId, 3160)
    assert.equal(sleepCount, 0, 'fast path should require zero artificial sleeps')
    assert.deepEqual(
      calls.map((c) => c[1]),
      ['get-app-state', 'click', 'paste-text']
    )
    assert.ok(calls[1].includes('--click-count'))
    assert.ok(calls[1].includes('2'))
    assert.ok(calls[1].includes('--window-id'))
    assert.ok(calls[1].includes('3160'))
    const pastedIdx = calls[2].indexOf('--text')
    assert.equal(calls[2][pastedIdx + 1], '@halo-web-upgrade (#850f4af1) ')
    assert.ok(res.timings && res.timings.steps.length === 3)
  })

  test('insertQuoteIntoActiveChatComposer：已有草稿时聚焦 composerIndex、行内空格追加（绝不前置 \\n）、严禁 Cmd+A 与 Enter/Return', async () => {
    const calls: string[][] = []
    const clipboardWrites: string[] = []
    let stateCallCount = 0

    const res = await insertQuoteIntoActiveChatComposer(
      '@Echo「排查同步延迟」(#7551e58d) ',
      {
        platform: 'darwin',
        cachedWindowId: 99,
        sleep: async () => undefined,
        writeClipboard: async (txt) => {
          clipboardWrites.push(txt)
          return true
        },
        runOrcaJson: async (args) => {
          calls.push(args)
          const sub = args[1]
          if (sub === 'get-app-state') {
            stateCallCount += 1
            // Simulate stale cached window id 99 failing on first attempt -> triggers list-windows fallback.
            if (stateCallCount === 1 && args.includes('99')) {
              return { ok: false, error: 'Window 99 not found' }
            }
            return {
              ok: true,
              result: {
                snapshot: {
                  window: { id: 88, isMinimized: false, isOffscreen: false },
                  treeText: stateCallCount === 2 ? SAMPLE_SAFE_NATIVE_CHAT_TREE : SAMPLE_NATIVE_CHAT_WITH_DRAFT
                }
              }
            }
          }
          if (sub === 'list-windows') {
            return { ok: true, result: { windows: [{ id: 88, isMinimized: false, isOffscreen: false }] } }
          }
          // Click returns empty tree to verify the fallback 2nd get-app-state focus verification path.
          return { ok: true, result: {} }
        }
      }
    )

    assert.equal(res.ok, true)
    assert.equal(res.mode, 'inserted')
    assert.equal(clipboardWrites.length, 0)

    assert.deepEqual(
      calls.map((c) => c[1]),
      ['get-app-state', 'list-windows', 'get-app-state', 'click', 'get-app-state', 'hotkey', 'paste-text']
    )
    assert.ok(calls[3].includes('340'))
    assert.ok(calls[5].includes('CmdOrCtrl+Down'))
    const pastedIdx = calls[6].indexOf('--text')
    assert.ok(pastedIdx >= 0)
    // Existing draft present in post-focus tree without trailing whitespace -> prefixed with a single space, NEVER `\n`.
    assert.equal(calls[6][pastedIdx + 1], ' @Echo「排查同步延迟」(#7551e58d) ')
    assert.equal(calls[6][pastedIdx + 1].includes('\n'), false)

    // Hard safety redline: NEVER press Return/Enter, NEVER press Cmd+A (select all overwrite).
    for (const cmd of calls) {
      const joined = cmd.join(' ')
      assert.equal(/\b(?:Return|Enter)\b/i.test(joined), false, `MUST NEVER send Enter/Return: ${joined}`)
      assert.equal(/CmdOrCtrl\+A|Cmd\+A|Ctrl\+A/i.test(joined), false, `MUST NEVER select-all overwrite: ${joined}`)
      assert.equal(cmd[1] === 'press-key', false, `MUST NEVER call press-key: ${joined}`)
    }
  })

  test('insertQuoteIntoActiveChatComposer：非 macOS / 无窗口 / 无权限 / 焦点未落入输入框 / paste 失败均平滑降级写入干净单行剪贴板文本', async () => {
    const sampleQuote = '@Echo "Demo" (#7551e58d) '
    const expectedClipboard = '@Echo "Demo" (#7551e58d)'

    // 1. Non-macOS platform
    let copied: string[] = []
    const rLinux = await insertQuoteIntoActiveChatComposer(sampleQuote, {
      platform: 'linux',
      sleep: async () => undefined,
      writeClipboard: async (txt) => {
        copied.push(txt)
        return true
      },
      runOrcaJson: async () => {
        throw new Error('should not call orca computer on linux')
      }
    })
    assert.equal(rLinux.ok, false)
    assert.equal(rLinux.mode, 'clipboard')
    assert.equal(rLinux.reason, 'unsupported_platform')
    assert.equal(rLinux.clipboardWritten, true)
    assert.deepEqual(copied, [expectedClipboard])

    // 2. Accessibility permission denied
    copied = []
    const rPerm = await insertQuoteIntoActiveChatComposer(sampleQuote, {
      platform: 'darwin',
      sleep: async () => undefined,
      writeClipboard: async (txt) => {
        copied.push(txt)
        return true
      },
      runOrcaJson: async () => ({ ok: false, error: 'Accessibility permission denied' })
    })
    assert.equal(rPerm.mode, 'clipboard')
    assert.equal(rPerm.reason, 'permission_denied')
    assert.equal(rPerm.clipboardWritten, true)
    assert.deepEqual(copied, [expectedClipboard])

    // 3. Focus stays inside plugin panel after click -> MUST abort before hotkey/paste and copy to clipboard.
    copied = []
    const focusAbortCalls: string[] = []
    const rFocus = await insertQuoteIntoActiveChatComposer(sampleQuote, {
      platform: 'darwin',
      sleep: async () => undefined,
      writeClipboard: async (txt) => {
        copied.push(txt)
        return true
      },
      runOrcaJson: async (args) => {
        focusAbortCalls.push(args[1])
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [{ id: 1 }] } }
        if (args[1] === 'get-app-state') {
          // Both pre- and post-click focus stay on element 366 (inside Board Pro plugin panel).
          return { ok: true, result: { snapshot: { treeText: SAMPLE_SAFE_NATIVE_CHAT_TREE } } }
        }
        return { ok: true, result: {} }
      }
    })
    assert.equal(rFocus.mode, 'clipboard')
    assert.equal(rFocus.reason, 'focus_not_confirmed')
    assert.equal(rFocus.clipboardWritten, true)
    assert.equal(focusAbortCalls.includes('paste-text'), false, 'must never paste when focus is in plugin panel')
    assert.equal(focusAbortCalls.includes('hotkey'), false, 'must never send hotkey when focus is in plugin panel')

    // 4. paste-text failure -> graceful clipboard fallback.
    copied = []
    let st = 0
    const rPasteFail = await insertQuoteIntoActiveChatComposer(sampleQuote, {
      platform: 'darwin',
      sleep: async () => undefined,
      writeClipboard: async (txt) => {
        copied.push(txt)
        return true
      },
      runOrcaJson: async (args) => {
        if (args[1] === 'list-windows') return { ok: true, result: { windows: [{ id: 1 }] } }
        if (args[1] === 'get-app-state') {
          st += 1
          return { ok: true, result: { snapshot: { treeText: st === 1 ? SAMPLE_SAFE_NATIVE_CHAT_TREE : SAMPLE_NATIVE_CHAT_WITH_DRAFT } } }
        }
        if (args[1] === 'paste-text') return { ok: false, error: 'CGEvent paste failed' }
        return { ok: true, result: {} }
      }
    })
    assert.equal(rPasteFail.mode, 'clipboard')
    assert.equal(rPasteFail.reason, 'paste_failed')
    assert.equal(rPasteFail.clipboardWritten, true)
    assert.deepEqual(copied, [expectedClipboard])
  })
})

describe('worker card.quote RPC integration', () => {
  test('card.quote 按当前语言格式化引用并支持直填成功与剪贴板降级双路径', async () => {
    const t0 = Date.now() - 60_000
    const sessions: LiveSession[] = [
      {
        id: 'chat:bot-quote-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'folder:echo',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'pane:echo',
        isBotChat: true,
        botName: 'Echo',
        title: '上线验收检查',
        lastAssistantMessage: '已完成静态校验与单测验证。',
        updatedAt: t0
      }
    ]
    const items: NeedsYouItem[] = [
      {
        id: 'item:55',
        number: 55,
        uid: 'uid-55',
        title: '选择发版窗口',
        botName: 'Echo',
        chatId: 'chat:bot-quote-decision-2',
        questions: [{ prompt: '今晚 21:00 还是明早 10:00 发布？', options: [{ label: '今晚' }] }],
        updatedAt: t0,
        version: 1
      }
    ]

    let insertMode: 'inserted' | 'clipboard' = 'inserted'
    const insertedTexts: string[] = []
    const stubAdapter: OrcaCliAdapter = {
      async listSessionsWithMeta() {
        const nowMs = Date.now()
        return {
          sessions,
          partialSnapshot: false,
          capturedAt: nowMs,
          facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions, needsYouItems: items })
        }
      },
      async listNeedsYouItems() {
        return items
      },
      async answerNeedsYouItem() {
        return { ok: true }
      },
      async focusSession() {
        return { ok: true }
      },
      async focusBotChat() {
        return { ok: true }
      },
      async focusNativeChatTab() {
        return { ok: true }
      },
      async sendReply() {
        return { ok: true }
      },
      async readLatestReply() {
        return { ok: true, text: '' }
      },
      async insertTextIntoActiveChat(text: string) {
        insertedTexts.push(text)
        if (insertMode === 'inserted') {
          return { ok: true, mode: 'inserted', text }
        }
        return { ok: false, mode: 'clipboard', text, clipboardWritten: true, reason: 'composer_not_found' }
      }
    }

    workerModule.__setCliAdapterForTests(stubAdapter)
    const host = mockHost({
      settings: { language: 'zh', seedExistingDoneOnFirstRun: false }
    })
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true, track: 'slow' })

    // 1. Direct insert success (Chinese)
    const okRes = await worker.request('card.quote', { id: 'chat:bot-quote-1' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.mode, 'inserted')
    assert.equal(okRes.text, '@Echo「上线验收检查」(#bot-quot) ')
    assert.equal(okRes.text?.includes('\n'), false)

    // 2. Fallback to clipboard on Needs you item card (English)
    await worker.request('settings.setLanguage', { language: 'en' })
    insertMode = 'clipboard'
    const fbRes = await worker.request('card.quote', { id: 'item:55' })
    assert.equal(fbRes.ok, true)
    assert.equal(fbRes.mode, 'clipboard')
    assert.equal(fbRes.clipboardWritten, true)
    assert.equal(fbRes.fallbackReason, 'composer_not_found')
    assert.equal(fbRes.text, '@item#55 "选择发版窗口"')
    assert.equal(fbRes.text?.includes('\n'), false)

    // 3. Missing card returns graceful error without throwing
    const missRes = await worker.request('card.quote', { id: 'chat:does-not-exist' })
    assert.equal(missRes.ok, false)
    assert.equal(missRes.message, t('worker.err.cardMissing', undefined, 'en'))
  })
})

describe('activeChatProbe & isCardCurrentConversation — 当前打开会话识别与引用按钮隐藏', () => {
  test('parseActiveChatFromAxTree 精准提取原生聊天消息大纲与正文，区分空白新聊天、非聊天页与插件面板隔离', () => {
    const zhChatTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t115 pop up button 聊天设置',
      '\t\t118 container 对话',
      '\t\t\t120 text 接口已核对：demo-cli 的 planTier 实时字段可以精准区分 enterprise / pro / free',
      '\t\t\t436 button 消息来自 plugin:board-pro: 回复事项 #213',
      '\t\t449 button 第 1 条消息，共 2 条：请帮我配置本地构建缓存并验证增量编译耗时',
      '\t\t450 button 第 2 条消息，共 2 条：请同时兼容 macOS 和 Linux 环境',
      '\t\t458 text entry area (settable) 有问题尽管问，@ 或 /',
      '\t\t470 container Board Pro',
      '\t\t\t480 button 第 1 条消息，共 1 条：插件面板里的假消息',
      '\t\t\t481 text 插件面板干扰文本'
    ].join('\n')
    const parsedZh = parseActiveChatFromAxTree(zhChatTree)
    assert.equal(parsedZh.kind, 'chat_content')
    if (parsedZh.kind === 'chat_content') {
      assert.deepEqual(parsedZh.messagePrompts, [
        '请帮我配置本地构建缓存并验证增量编译耗时',
        '请同时兼容 macOS 和 Linux 环境'
      ])
      assert.ok(parsedZh.transcriptText.includes('planTier'))
      assert.ok(parsedZh.transcriptText.includes('回复事项 #213'))
      assert.equal(parsedZh.transcriptText.includes('插件面板干扰文本'), false)
    }

    const blankChatTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t115 pop up button 聊天设置',
      '\t\t118 container 对话',
      '\t\t458 text entry area (settable) 有问题尽管问，@ 或 /'
    ].join('\n')
    assert.deepEqual(parseActiveChatFromAxTree(blankChatTree), { kind: 'blank' })

    const nonChatTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t20 container Settings',
      '\t\t\t21 text General Preferences'
    ].join('\n')
    assert.deepEqual(parseActiveChatFromAxTree(nonChatTree), { kind: 'non_chat' })

    assert.equal(parseActiveChatFromAxTree('').kind, 'unknown')
  })

  test('matchActiveSessionByTab 通过消息大纲/助手回复/Handoff 主题精准匹配 Bot 与代码仓会话且跨工作区隔离', () => {
    const sessions: LiveSession[] = [
      {
        id: 'chat:bot-home',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'folder:bot-1',
        workspace: 'Orbit',
        repo: 'Bots',
        paneKey: 'pane:home',
        isBotChat: true,
        isHomeChat: true,
        botName: 'Orbit',
        title: '主聊天',
        prompt: '今天有什么需要我处理的事项吗？',
        lastAssistantMessage: '当前所有定时巡检都正常运行，没有阻塞告警。',
        updatedAt: 100
      },
      {
        id: 'chat:bot-cache',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'folder:bot-1',
        workspace: 'Orbit',
        repo: 'Bots',
        paneKey: 'pane:cache',
        isBotChat: true,
        botName: 'Orbit',
        title: '配置本地构建缓存并验证增量编译',
        prompt: '──── From: PLUGIN:BOARD-PRO (plugin:board-pro) (handoff) ──── Subject: 回复事项 #213 针对事项 #213',
        lastAssistantMessage: '接口已核对：`demo-cli` 的 `planTier` 实时字段可以精准区分 `enterprise` / `pro` / `free`',
        updatedAt: 200
      },
      {
        id: 'chat:repo-1',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'wt-repo-1',
        workspace: 'feat-quote-ux-v085',
        repo: 'board-pro',
        paneKey: 'pane:r1',
        title: '优化 Board Pro 一键引用体验',
        prompt: '优化 Board Pro 一键引用体验并发布 v0.8.5',
        lastAssistantMessage: '已完成 3 步提速优化与按钮视觉重做。',
        updatedAt: 300
      }
    ]

    // 1. Matches Bot side chat via Handoff subject + reply fingerprint
    assert.equal(
      matchActiveSessionByTab(sessions, 'folder:bot-1', 'Orbit', {
        kind: 'chat_content',
        messagePrompts: ['请帮我配置本地构建缓存并验证增量编译耗时', '请同时兼容 macOS 和 Linux 环境'],
        transcriptText: '消息来自 plugin:board-pro: 回复事项 #213 接口已核对：demo-cli 的 planTier 实时字段可以精准区分 enterprise / pro / free'
      }),
      'chat:bot-cache'
    )

    // 2. Matches Bot home chat via last user prompt
    assert.equal(
      matchActiveSessionByTab(sessions, 'folder:bot-1', 'Orbit', {
        kind: 'chat_content',
        messagePrompts: ['今天有什么需要我处理的事项吗？'],
        transcriptText: '当前所有定时巡检都正常运行，没有阻塞告警。'
      }),
      'chat:bot-home'
    )

    // 3. Matches repo workspace chat
    assert.equal(
      matchActiveSessionByTab(sessions, 'wt-repo-1', 'feat-quote-ux-v085', {
        kind: 'chat_content',
        messagePrompts: ['优化 Board Pro 一键引用体验并发布 v0.8.5'],
        transcriptText: '已完成 3 步提速优化与按钮视觉重做。'
      }),
      'chat:repo-1'
    )

    // 4. High-confidence content match still succeeds when host workspace.readContext is null or lags behind a Bot/repo switch
    assert.equal(
      matchActiveSessionByTab(sessions, null, null, {
        kind: 'chat_content',
        messagePrompts: ['优化 Board Pro 一键引用体验并发布 v0.8.5'],
        transcriptText: '已完成 3 步提速优化与按钮视觉重做。'
      }),
      'chat:repo-1'
    )
    // Weak/unmatched content when workspace focus is null never guesses blindly
    assert.equal(
      matchActiveSessionByTab(sessions, null, null, {
        kind: 'chat_content',
        messagePrompts: ['完全无关的另一段新对话内容'],
        transcriptText: '这是一段未登记的临时对话回复文本。'
      }),
      null
    )

    // 5. Blank / non_chat / unknown always returns null
    assert.equal(matchActiveSessionByTab(sessions, 'folder:bot-1', 'Orbit', { kind: 'blank' }), null)
    assert.equal(matchActiveSessionByTab(sessions, 'folder:bot-1', 'Orbit', { kind: 'non_chat' }), null)
    assert.equal(matchActiveSessionByTab(sessions, 'folder:bot-1', 'Orbit', { kind: 'unknown' }), null)
  })

  test('isCardCurrentConversation 覆盖 Bot 卡、普通仓库卡、Needs you 卡双命中、历史回合保留、切页切换与未知兜底', () => {
    const botCard = makeCard({
      id: 'chat:bot-active-1',
      isBotChat: true,
      botName: 'Echo',
      worktreeId: 'folder:echo',
      workspace: 'Echo'
    })
    const botOtherCard = makeCard({
      id: 'chat:bot-other-2',
      isBotChat: true,
      botName: 'Echo',
      worktreeId: 'folder:echo',
      workspace: 'Echo'
    })
    const needsYouSameChat = makeCard({
      id: 'item:55',
      kind: 'item',
      itemNumber: 55,
      itemChatId: 'bot-active-1',
      isBotChat: true,
      botName: 'Echo',
      worktreeId: 'folder:echo',
      workspace: 'Echo'
    })
    const needsYouOtherChat = makeCard({
      id: 'item:56',
      kind: 'item',
      itemNumber: 56,
      itemChatId: 'bot-other-2',
      isBotChat: true,
      botName: 'Echo',
      worktreeId: 'folder:echo',
      workspace: 'Echo'
    })
    const repoCard = makeCard({
      id: 'chat:repo-sess-9',
      worktreeId: 'wt-repo',
      workspace: 'feat-quote-ux-v085'
    })
    const turnSnapCard = makeCard({
      id: 'turn:chat:bot-active-1:fp-1',
      isTurnSnapshot: true,
      sourceSessionId: 'chat:bot-active-1',
      worktreeId: 'folder:echo',
      workspace: 'Echo'
    })

    const snapOnBot1 = {
      cards: [botCard, botOtherCard, needsYouSameChat, needsYouOtherChat, repoCard, turnSnapCard],
      archivedCards: [],
      focusedSessionId: 'orca_session_id:bot-active-1',
      focusedWorkspaceId: 'folder:echo',
      focusedWorkspace: 'Echo'
    }

    // Both the Bot chat card AND its linked Needs you card hide the Quote button simultaneously.
    assert.equal(isCardCurrentConversation(botCard, snapOnBot1, null), true)
    assert.equal(isCardCurrentConversation(needsYouSameChat, snapOnBot1, null), true)
    // Other cards and historical turn snapshot keep Quote button.
    assert.equal(isCardCurrentConversation(botOtherCard, snapOnBot1, null), false)
    assert.equal(isCardCurrentConversation(needsYouOtherChat, snapOnBot1, null), false)
    assert.equal(isCardCurrentConversation(repoCard, snapOnBot1, null), false)
    assert.equal(isCardCurrentConversation(turnSnapCard, snapOnBot1, null), false)

    // Switching active conversation to repo session restores Bot cards and hides repo card.
    const snapOnRepo = {
      ...snapOnBot1,
      focusedSessionId: 'chat:repo-sess-9',
      focusedWorkspaceId: 'wt-repo',
      focusedWorkspace: 'feat-quote-ux-v085'
    }
    assert.equal(isCardCurrentConversation(botCard, snapOnRepo, null), false)
    assert.equal(isCardCurrentConversation(needsYouSameChat, snapOnRepo, null), false)
    assert.equal(isCardCurrentConversation(repoCard, snapOnRepo, null), true)

    // Optimistic focus via clicking Needs you card hides both the item card and its linked chat card immediately.
    const opt = createOptimisticFocus('item:56', 1000)
    assert.equal(isCardCurrentConversation(needsYouOtherChat, snapOnBot1, opt, 1200), true)
    assert.equal(isCardCurrentConversation(botOtherCard, snapOnBot1, opt, 1200), true)
    assert.equal(isCardCurrentConversation(botCard, snapOnBot1, opt, 1200), false)

    // Unknown active page fallback: never hide any card's Quote button.
    const snapUnknown = {
      ...snapOnBot1,
      focusedSessionId: null
    }
    for (const c of snapUnknown.cards) {
      assert.equal(isCardCurrentConversation(c, snapUnknown, null), false)
    }
  })

  test('worker panel.syncActiveChat 实时同步当前活跃 Tab 并在切换后动态更新 focusedSessionId', async () => {
    const t0 = Date.now() - 30_000
    const sessions: LiveSession[] = [
      {
        id: 'chat:bot-tab-a',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'folder:echo',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'pane:a',
        isBotChat: true,
        botName: 'Echo',
        title: 'BoardPro',
        prompt: '帮我检查 BoardPro 按钮样式',
        lastAssistantMessage: '已核对完成 BoardPro 的按钮样式和高度锁定。',
        updatedAt: t0
      },
      {
        id: 'chat:bot-tab-b',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'folder:echo',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'pane:b',
        isBotChat: true,
        botName: 'Echo',
        title: '视频截帧引用与引用按钮交互问题',
        prompt: '帮我排查视频截帧引用为何卡顿 3 秒',
        lastAssistantMessage: '已定位到 6 次串行 CLI 子进程导致的延迟。',
        updatedAt: t0
      }
    ]

    let currentPrompt = '帮我检查 BoardPro 按钮样式'
    let currentTranscript = '已核对完成 BoardPro 的按钮样式和高度锁定。'
    const stubAdapter: OrcaCliAdapter = {
      async listSessionsWithMeta() {
        const nowMs = Date.now()
        return {
          sessions,
          partialSnapshot: false,
          capturedAt: nowMs,
          facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions })
        }
      },
      async listNeedsYouItems() {
        return []
      },
      async answerNeedsYouItem() {
        return { ok: true }
      },
      async focusSession() {
        return { ok: true }
      },
      async focusBotChat() {
        return { ok: true }
      },
      async focusNativeChatTab() {
        return { ok: true }
      },
      async sendReply() {
        return { ok: true }
      },
      async readLatestReply() {
        return { ok: true, text: '' }
      },
      async probeActiveChatTab() {
        return {
          kind: 'chat_content',
          messagePrompts: [currentPrompt],
          transcriptText: currentTranscript
        }
      }
    }

    workerModule.__setCliAdapterForTests(stubAdapter)
    const host = mockHost({
      settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
      results: {
        'workspace.readContext': {
          workspaceId: 'folder:echo',
          branch: '',
          displayName: 'Echo',
          terminals: []
        }
      }
    })
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true, track: 'slow' })

    const sync1 = await worker.request('panel.syncActiveChat', { force: true })
    assert.equal(sync1.ok, true)
    assert.equal(sync1.focusedSessionId, 'chat:bot-tab-a')

    // User switches native tab inside the same Bot -> next sync updates focusedSessionId dynamically.
    currentPrompt = '帮我排查视频截帧引用为何卡顿 3 秒'
    currentTranscript = '已定位到 6 次串行 CLI 子进程导致的延迟。'
    const sync2 = await worker.request('panel.syncActiveChat', { force: true })
    assert.equal(sync2.ok, true)
    assert.equal(sync2.focusedSessionId, 'chat:bot-tab-b')
  })

  test('matchActiveSessionByTab strips [Image N] prompt placeholders so image-prefixed chats match AX message outline', () => {
    const imgSession: LiveSession = {
      id: 'chat:bot-img-1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      worktreeId: 'bot:Echo',
      workspace: 'Echo',
      repo: 'Bots',
      paneKey: 'pane-img-1',
      title: '视频截帧引用与引用按钮交互问题',
      prompt: '[Image 1] 还发现问题，比如说从待审切换到进行中会丢失当前状态',
      lastAssistantMessage: '',
      updatedAt: 1_797_111_000_000,
      isBotChat: true,
      botName: 'Echo'
    }
    const otherSession: LiveSession = {
      id: 'chat:bot-other-2',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'bot:Echo',
      workspace: 'Echo',
      repo: 'Bots',
      paneKey: 'pane-other-2',
      title: '无关会话',
      prompt: '检查首页按钮间距',
      lastAssistantMessage: '已核对完成。',
      updatedAt: 1_797_110_000_000,
      isBotChat: true,
      botName: 'Echo'
    }
    const matched = matchActiveSessionByTab([imgSession, otherSession], null, null, {
      kind: 'chat_content',
      messagePrompts: ['核验商店自动索引', '还发现问题，比如说从待审切换到进行中会丢失当前状态'],
      transcriptText: '正在排查中'
    })
    assert.equal(matched, 'chat:bot-img-1')
  })

  test('待审回复短消息（「要做」）切到进行中思考态（尚无新回复）时，凭上一轮助手回复与历史提示词指纹 100% 稳锁 ● 当前不掉成引用', () => {
    const thinkingBotSession: LiveSession = {
      id: 'chat:bot-growth-1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      worktreeId: 'bot:GrowthBot',
      workspace: 'GrowthBot',
      repo: 'Bots',
      paneKey: 'pane-growth-1',
      title: '季度增长周报与长尾词扩展分析',
      prompt: '要做',
      lastAssistantMessage: '',
      updatedAt: 1_797_272_786_000,
      isBotChat: true,
      botName: 'GrowthBot'
    }
    const siblingBotSession: LiveSession = {
      id: 'chat:bot-growth-2',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'bot:GrowthBot',
      workspace: 'GrowthBot',
      repo: 'Bots',
      paneKey: 'pane-growth-2',
      title: '其他对话',
      prompt: '排查 sitemap 404 问题',
      lastAssistantMessage: '已完成站点地图巡检，无异常链接。',
      updatedAt: 1_797_270_000_000,
      isBotChat: true,
      botName: 'GrowthBot'
    }
    const fallbackContentById = new Map([
      [
        'chat:bot-growth-1',
        {
          prompt: '帮我分析 DemoSite 首页工具区排版拉伸留白问题并给出修复方案',
          reply: '建议一起落地的两步修复：1. 立刻修 DemoSite 首页工具区排版，取消左右跨列等高拉伸；2. 补齐 demo-monorepo 视觉回归门禁。要不要现在把这两步一起做了？'
        }
      ]
    ])

    // Bot 聊天页 workspace.readContext 返回 null，屏幕上渲染着上一轮助手长回复 + 用户最新短消息「要做」+ 思考中
    const matched = matchActiveSessionByTab(
      [thinkingBotSession, siblingBotSession],
      null,
      null,
      {
        kind: 'chat_content',
        messagePrompts: ['帮我分析 DemoSite 首页工具区排版拉伸留白问题并给出修复方案', '要做'],
        transcriptText:
          '建议一起落地的两步修复 1. 立刻修 DemoSite 首页工具区排版 取消左右跨列等高拉伸 2. 补齐 demo-monorepo 视觉回归门禁 要不要现在把这两步一起做了？ 要做 已工作 11s 思考中'
      },
      { fallbackContentById }
    )
    assert.equal(matched, 'chat:bot-growth-1')

    // 即使只凭短消息「要做」且无历史指纹，也不得误命中其他无关会话（防假阳性）
    const withoutFallback = matchActiveSessionByTab(
      [thinkingBotSession, siblingBotSession],
      null,
      null,
      {
        kind: 'chat_content',
        messagePrompts: ['要做'],
        transcriptText: '无关的另一段对话内容，完全不匹配任何会话指纹'
      }
    )
    assert.equal(withoutFallback, null)

    // worker.ts 门禁：Bot 焦点粘性窗必须严格大于空闲探测周期，且短提示词保护分支必须续期 lastProbeMatchedSession 并清零连续空探测计数
    const workerSrc = readFileSync(path.join(SRC_DIR, 'worker.ts'), 'utf8')
    const idleInterval = Number(workerSrc.match(/ACTIVE_TAB_PROBE_IDLE_POLL_INTERVAL_MS\s*=\s*([\d_]+)/)?.[1]?.replace(/_/g, '') ?? 0)
    const stickyMs = Number(workerSrc.match(/PROBE_FOCUS_STICKY_MS\s*=\s*([\d_]+)/)?.[1]?.replace(/_/g, '') ?? 0)
    assert.ok(idleInterval > 0 && stickyMs > idleInterval, `PROBE_FOCUS_STICKY_MS (${stickyMs}) must exceed ACTIVE_TAB_PROBE_IDLE_POLL_INTERVAL_MS (${idleInterval})`)
    assert.ok(workerSrc.includes('fallbackContentById: buildProbeFallbackContentMap(liveSessions)'))
    const shortGuardIdx = workerSrc.indexOf("if (curFocused && curFocused.rawState === 'working')")
    assert.ok(shortGuardIdx >= 0)
    const shortGuardSlice = workerSrc.slice(shortGuardIdx, shortGuardIdx + 700)
    assert.ok(shortGuardSlice.includes('consecutiveNullProbeCount = 0'))
    assert.ok(shortGuardSlice.includes('lastProbeMatchedSession = {'))
  })

  test('嵌套 Bot 子任务防误激活与防闪烁：parseActiveChatFromAxTree 过滤发出交接卡片但保留父 Bot 回复与收到交接卡，matchActiveSessionByTab 严禁子 Bot 借父对话文本抢占焦点', () => {
    const parentAxTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t115 pop up button 聊天设置',
      '\t\t118 container 对话',
      '\t\t\t120 text 收到，太关键了——我把待处理计数判定不含暂缓项直接写进规格，马上转交给 🤖执行助手。',
      '\t\t\t121 button 已交给 🤖执行助手 · Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）',
      '\t\t\t\t122 text Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）',
      '\t\t\t123 text Handed off to 🤖执行助手 · Board Pro empty pending auto-switch',
      '\t\t\t124 text 已转交给 🤖执行助手 单开任务处理：只要「待处理」常规视图里的活跃项归 0（暂缓项不算有东西）且「进行中」有任务，就自动切到「进行中」Tab。',
      '\t\t449 button 第 1 条消息，共 1 条：待处理的暂缓不算有东西，我跟你说',
      '\t\t458 text entry area (settable) 有问题尽管问，@ 或 /'
    ].join('\n')

    const parsedParent = parseActiveChatFromAxTree(parentAxTree)
    assert.equal(parsedParent.kind, 'chat_content')
    if (parsedParent.kind === 'chat_content') {
      assert.deepEqual(parsedParent.messagePrompts, ['待处理的暂缓不算有东西，我跟你说'])
      assert.equal(parsedParent.transcriptText.includes('已交给 🤖执行助手'), false, 'outgoing Chinese handoff pill must be stripped')
      assert.equal(parsedParent.transcriptText.includes('Handed off to 🤖执行助手'), false, 'outgoing English handoff pill must be stripped')
      assert.ok(
        parsedParent.transcriptText.includes('已转交给 🤖执行助手 单开任务处理'),
        'parent Bot normal assistant prose must be preserved'
      )
    }

    // Incoming handoff header inside the child Bot's own chat pane MUST still be preserved.
    const childAxTree = [
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t115 pop up button 聊天设置',
      '\t\t118 container 对话',
      '\t\t\t120 button 消息来自 协调助手: Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）',
      '\t\t\t121 text 已接单推进，已派 worker fix-empty-pending-auto-switch 开始排查。',
      '\t\t458 text entry area (settable) 有问题尽管问，@ 或 /'
    ].join('\n')
    const parsedChild = parseActiveChatFromAxTree(childAxTree)
    assert.equal(parsedChild.kind, 'chat_content')
    if (parsedChild.kind === 'chat_content') {
      assert.ok(parsedChild.transcriptText.includes('消息来自 协调助手'))
      assert.ok(parsedChild.transcriptText.includes('已接单推进'))
    }

    const parentSession: LiveSession = {
      id: 'chat:coordbot-1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'bot:协调助手',
      workspace: '协调助手',
      repo: 'Bots',
      paneKey: 'pane:coordbot-1',
      isBotChat: true,
      botName: '协调助手',
      title: '待处理判空含暂缓时自动切进行中',
      // Overwritten by child Bot's internal acceptance mail
      prompt: '──── From: ORCA_SESSION_ID:soybean-1 (handoff) ──── Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）已接单推进',
      promptMailType: 'handoff',
      lastAssistantMessage: '已转交给 🤖执行助手 单开任务处理：只要「待处理」常规视图里的活跃项归 0（暂缓项不算有东西）且「进行中」有任务，就自动切到「进行中」Tab。',
      activeChildCount: 1,
      activeChildSessionIds: ['chat:soybean-1'],
      updatedAt: 200
    }
    const childBotSession: LiveSession = {
      id: 'chat:soybean-1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'bot:🤖执行助手',
      workspace: '🤖执行助手',
      repo: 'Bots',
      paneKey: 'pane:soybean-1',
      isBotChat: true,
      botName: '🤖执行助手',
      parentSessionId: 'chat:coordbot-1',
      title: 'Board Pro 待处理清空时自动切换到进行中 Tab',
      prompt: '──── From: ORCA_SESSION_ID:coordbot-1 (handoff) ────\nSubject: Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）\n请对本地 Orca 插件 Board Pro 进行排查',
      promptMailType: 'handoff',
      lastAssistantMessage: '已接单推进，已派 worker fix-empty-pending-auto-switch 开始排查。',
      activeChildCount: 1,
      activeChildSessionIds: ['chat:worker-1'],
      updatedAt: 210
    }
    const grandchildWorkerSession: LiveSession = {
      id: 'chat:worker-1',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      worktreeId: 'wt-fix-auto-switch',
      workspace: 'fix-empty-pending-auto-switch',
      repo: 'board-pro-workspace',
      paneKey: 'pane:worker-1',
      parentSessionId: 'chat:soybean-1',
      title: 'Worker fix-empty-pending-auto-switch',
      prompt: 'You are working inside Orca, a multi-agent IDE.\nYour task ID is: task_auto_switch_428\n=== TASK ===\n修复待处理判空含暂缓时自动切进行中',
      lastAssistantMessage: '正在检查 reviewTabAutoSwitch.ts',
      updatedAt: 220
    }
    const allSessions = [parentSession, childBotSession, grandchildWorkerSession]
    const fallbackById = new Map([
      [
        'chat:coordbot-1',
        {
          prompt: '待处理的暂缓不算有东西，我跟你说',
          reply: parentSession.lastAssistantMessage
        }
      ]
    ])

    // 1. Even if raw transcriptText still contains the outgoing handoff subject verbatim AND parent has no reply match,
    //    child Bot MUST NOT hijack active focus (neither scoped nor via global fallback).
    const rawParentProbeNoReply = {
      kind: 'chat_content' as const,
      messagePrompts: ['待处理的暂缓不算有东西，我跟你说'],
      transcriptText:
        '已交给 🤖执行助手 · Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）'
    }
    const parentWithoutReply = { ...parentSession, lastAssistantMessage: '' }
    assert.equal(
      matchActiveSessionByTab([parentWithoutReply, childBotSession, grandchildWorkerSession], 'wt-stale-repo', 'main', rawParentProbeNoReply),
      null,
      'child Bot must NEVER hijack global fallback solely from bare handoff subject echoed in parent transcript'
    )

    // 2. With preserved prior human prompt in fallbackContentById, parent Bot wins cleanly even when its latest prompt is an internal ack.
    assert.equal(
      matchActiveSessionByTab([parentWithoutReply, childBotSession, grandchildWorkerSession], 'wt-stale-repo', 'main', rawParentProbeNoReply, {
        fallbackContentById: fallbackById
      }),
      'chat:coordbot-1'
    )

    // 3. With parsed AX tree of parent Bot, parent Bot matches decisively; neither child Bot nor Worker steals focus.
    assert.equal(
      matchActiveSessionByTab(allSessions, null, null, parsedParent, { fallbackContentById: fallbackById }),
      'chat:coordbot-1'
    )

    // 4. When user actually opens child Bot (incoming `消息来自 协调助手:` + own reply), child Bot matches cleanly & exclusively.
    assert.equal(
      matchActiveSessionByTab(allSessions, null, null, parsedChild, { fallbackContentById: fallbackById }),
      'chat:soybean-1'
    )

    // 5. Non-authoritative synthetic Bot workspace (1-session child Bot) must NOT trap focus when user switches back to parent Bot.
    assert.equal(
      matchActiveSessionByTab(allSessions, 'bot:🤖执行助手', '🤖执行助手', parsedParent, {
        fallbackContentById: fallbackById,
        workspaceAuthoritative: false
      }),
      'chat:coordbot-1'
    )
  })
})
