// Comprehensive unit & integration tests for Board Pro one-click card quote reference (Plan A).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { DEFAULT_LOCALE, setLocale, t } from './i18n/index'
import type { OrcaCliAdapter } from './orcaCli'
import type { LiveSession, NeedsYouItem, ReviewCard } from './protocol'
import {
  QUOTE_SUMMARY_MAX_CHARS,
  buildComposerPastePayload,
  buildPbcopyEnv,
  extractCardQuoteSummary,
  formatCardQuoteReference,
  insertQuoteIntoActiveChatComposer,
  inspectNativeComposerInTree,
  sanitizeQuoteSummary
} from './quoteReference'
import {
  CARD_OPEN_INTERACTIVE_SELECTOR,
  createCardPointerGestureTracker,
  isCardOpenInteractiveTarget,
  renderCardQuoteButton,
  resolveCardOpenIdOnKeydown,
  type ClosestCapableElement
} from './ui/cardOpenInteraction'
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
    repo: 'orca-review-board-local',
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

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
})

describe('quoteReference — 引用文本拼装、清洗、截断与中英文 i18n', () => {
  test('Bot 聊天卡：生成紧凑 2 行格式（中/英文），保留 Bot:<name> 与 chat:<bareId>', () => {
    const botCard = makeCard({
      id: 'chat:7551e58d-608c-488e',
      isBotChat: true,
      botName: 'Echo',
      workspace: 'Echo',
      repo: 'Bots',
      bucket: 'review',
      title: '排查同步延迟',
      replyPreview: '已定位到轮询锁冲突，建议拆分读写队列并补齐回归单测。'
    })

    const zhOut = formatCardQuoteReference(botCard, { locale: 'zh' })
    assert.equal(
      zhOut,
      '[引用任务: 排查同步延迟 | Bot:Echo | chat:7551e58d-608c-488e | 状态:待审]\n摘要: 已定位到轮询锁冲突，建议拆分读写队列并补齐回归单测。'
    )
    assert.equal(RAW_KEY_PATTERN.test(zhOut), false)

    const enOut = formatCardQuoteReference(botCard, { locale: 'en' })
    assert.equal(
      enOut,
      '[Quoted Task: 排查同步延迟 | Bot:Echo | chat:7551e58d-608c-488e | Status:Pending]\nSummary: 已定位到轮询锁冲突，建议拆分读写队列并补齐回归单测。'
    )
    assert.equal(RAW_KEY_PATTERN.test(enOut), false)
  })

  test('普通代码仓库会话卡：保留工作区与 session:orca_session_id:<id>（中/英文）', () => {
    const repoCard = makeCard({
      id: 'chat:ee763fc1-b6d7',
      isBotChat: false,
      botName: undefined,
      workspace: 'feat-card-quote-v084',
      repo: 'orca-review-board-local',
      bucket: 'working',
      title: '1214 | 开发 | 卡片一键引用',
      replyPreview: '',
      promptPreview: '为 Board Pro 所有状态卡片增加一键引用到当前聊天输入框的能力'
    })

    const zhOut = formatCardQuoteReference(repoCard, { locale: 'zh' })
    assert.equal(
      zhOut,
      '[引用任务: 卡片一键引用 | 工作区:feat-card-quote-v084 | session:orca_session_id:ee763fc1-b6d7 | 状态:进行中]\n摘要: 为 Board Pro 所有状态卡片增加一键引用到当前聊天输入框的能力'
    )

    const enOut = formatCardQuoteReference(repoCard, { locale: 'en' })
    assert.equal(
      enOut,
      '[Quoted Task: 卡片一键引用 | Workspace:feat-card-quote-v084 | session:orca_session_id:ee763fc1-b6d7 | Status:Working]\nSummary: 为 Board Pro 所有状态卡片增加一键引用到当前聊天输入框的能力'
    )
  })

  test('Needs you 事项卡：保留 item:<n> 与关联 chat:<bareId>，提取核心待拍板问题', () => {
    const itemCard = makeCard({
      id: 'item:209',
      kind: 'item',
      bucket: 'review',
      needsDecision: true,
      isBotChat: true,
      botName: 'Echo',
      workspace: 'Echo',
      title: '是否合并 v0.8.4 到公开仓',
      itemNumber: 209,
      itemChatId: 'chat:9988aa',
      itemContext: '背景：本地测试已通过，等待确认是否直接发版。',
      itemQuestions: [
        {
          prompt: '确认采用方案 A（直填原生输入框 + 剪贴板兜底）吗？',
          options: [{ label: '确认方案 A' }, { label: '暂缓' }]
        }
      ],
      replyPreview: ''
    })

    const zhOut = formatCardQuoteReference(itemCard, { locale: 'zh' })
    assert.equal(
      zhOut,
      '[引用任务: 是否合并 v0.8.4 到公开仓 | Bot:Echo | item:209 | chat:9988aa | 状态:待拍板]\n摘要: 确认采用方案 A（直填原生输入框 + 剪贴板兜底）吗？'
    )

    const enOut = formatCardQuoteReference(itemCard, { locale: 'en' })
    assert.equal(
      enOut,
      '[Quoted Task: 是否合并 v0.8.4 到公开仓 | Bot:Echo | item:209 | chat:9988aa | Status:Needs you]\nSummary: 确认采用方案 A（直填原生输入框 + 剪贴板兜底）吗？'
    )
  })

  test('历史回合快照卡：使用 sourceSessionId 生成机器可读标识，状态带历史回合标记', () => {
    const snapCard = makeCard({
      id: 'turn:chat:echo-home:fp-1',
      isTurnSnapshot: true,
      sourceSessionId: 'chat:echo-home',
      isBotChat: true,
      botName: 'Echo',
      bucket: 'done',
      title: '旧回合审查结论',
      replyPreview: '已通过全部门禁'
    })

    const zhOut = formatCardQuoteReference(snapCard, { locale: 'zh' })
    assert.ok(zhOut.includes('Bot:Echo | chat:echo-home | 状态:已处理·历史回合'))
    const enOut = formatCardQuoteReference(snapCard, { locale: 'en' })
    assert.ok(enOut.includes('Bot:Echo | chat:echo-home | Status:Done · Past turn'))
  })

  test('换行清洗、Markdown 噪音剥离与 100~140 字截断（Unicode 安全）', () => {
    const noisy = [
      '## 结论摘要',
      '> - **重点1**：已完成 `src/quoteReference.ts` 的实现，详情见 [设计文档](https://example.com/spec)。',
      '```ts',
      'const ok = true',
      '```',
      '接下来会继续补充超过一百四十个字符的详细说明文字，用来验证截断逻辑是否严格落在 100~140 字符之间并且不会留下多余换行或制表符，同时包含表情 🚀✅ 确保代理对不被截断。'
    ].join('\n\t')

    const cleaned = sanitizeQuoteSummary(noisy)
    assert.equal(cleaned.includes('\n'), false)
    assert.equal(cleaned.includes('\r'), false)
    assert.equal(cleaned.includes('\t'), false)
    assert.equal(cleaned.includes('**'), false)
    assert.equal(cleaned.includes('```'), false)
    assert.equal(cleaned.includes('https://example.com/spec'), false)
    assert.ok(cleaned.includes('设计文档'))
    assert.ok(cleaned.endsWith('…'))
    const charLen = Array.from(cleaned).length
    assert.equal(charLen, QUOTE_SUMMARY_MAX_CHARS)
    assert.ok(charLen >= 100 && charLen <= 140)
  })

  test('空摘要或 NO_REPLY 严格省略第二行（绝不留下空「摘要: 」尾巴）', () => {
    const emptyCard = makeCard({
      replyPreview: '   \n\t  ',
      promptPreview: '',
      bucket: 'snoozed'
    })
    const zhOut = formatCardQuoteReference(emptyCard, { locale: 'zh' })
    assert.equal(zhOut.includes('\n'), false)
    assert.equal(zhOut.includes('摘要:'), false)
    assert.ok(zhOut.includes('状态:稍后'))

    const noReplyCard = makeCard({
      replyPreview: 'NO_REPLY',
      promptPreview: undefined,
      bucket: 'done'
    })
    const enOut = formatCardQuoteReference(noReplyCard, { locale: 'en' })
    assert.equal(enOut.includes('\n'), false)
    assert.equal(enOut.includes('Summary:'), false)
    assert.equal(extractCardQuoteSummary(noReplyCard), '')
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

  test('renderCardQuoteButton 覆盖 idle / quoting / inserted / copied 状态且中英文零裸 key', () => {
    for (const locale of ['en', 'zh'] as const) {
      const idleHtml = renderCardQuoteButton('chat:1', { state: 'idle', locale })
      assert.ok(idleHtml.includes('data-action="quote"'))
      assert.ok(idleHtml.includes('data-quote-btn="1"'))
      assert.ok(idleHtml.includes('class="card-quote-btn"'))
      assert.equal(idleHtml.includes('disabled'), false)
      assert.equal(RAW_KEY_PATTERN.test(idleHtml), false)

      const insertedHtml = renderCardQuoteButton('chat:1', { state: 'inserted', locale })
      assert.ok(insertedHtml.includes('is-quoted'))
      assert.ok(insertedHtml.includes(locale === 'zh' ? '已插入' : 'Inserted'))
      assert.equal(RAW_KEY_PATTERN.test(insertedHtml), false)

      const copiedHtml = renderCardQuoteButton('chat:1', { state: 'copied', locale })
      assert.ok(copiedHtml.includes('is-copied'))
      assert.ok(copiedHtml.includes(locale === 'zh' ? '已复制' : 'Copied'))
      assert.equal(RAW_KEY_PATTERN.test(copiedHtml), false)

      const quotingHtml = renderCardQuoteButton('chat:1', { state: 'quoting', locale })
      assert.ok(quotingHtml.includes('is-quoting'))
      assert.ok(quotingHtml.includes('disabled'))
    }
  })

  test('panel.ts 与 app.css 不变量：全 6 类卡片均接入引用按钮且严格锁定 20px 高度（0px 抖动）', () => {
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
    }

    const quoteRule = cssSrc.match(/\.card-quote-btn\s*\{[\s\S]*?\}/)?.[0] ?? ''
    assert.ok(quoteRule.includes('height: 20px;'))
    assert.ok(quoteRule.includes('min-height: 20px;'))
    assert.ok(quoteRule.includes('max-height: 20px;'))
    assert.ok(quoteRule.includes('white-space: nowrap;'))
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

  test('buildComposerPastePayload 保留已有用户输入并在需要时前置换行分隔', () => {
    const quote = '[引用任务: A | Bot:Echo | chat:1 | 状态:待审]\n摘要: 已完成'
    assert.equal(buildComposerPastePayload(quote, null), quote)
    assert.equal(buildComposerPastePayload(quote, ''), quote)
    assert.equal(buildComposerPastePayload(quote, '   '), quote)
    assert.equal(buildComposerPastePayload(quote, '先看下这个：'), `\n${quote}`)
    assert.equal(buildComposerPastePayload(quote, '先看下这个：\n'), quote)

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

  test('insertQuoteIntoActiveChatComposer：聚焦 composerIndex、光标移至末尾追加粘贴、严禁 Cmd+A 与 Enter/Return', async () => {
    const calls: string[][] = []
    let clipboardWrites: string[] = []
    let stateCallCount = 0

    const res = await insertQuoteIntoActiveChatComposer(
      '[引用任务: 测试任务 | Bot:Echo | chat:1 | 状态:待审]\n摘要: 测试摘要',
      {
        platform: 'darwin',
        sleep: async () => undefined,
        writeClipboard: async (txt) => {
          clipboardWrites.push(txt)
          return true
        },
        runOrcaJson: async (args) => {
          calls.push(args)
          const sub = args[1]
          if (sub === 'list-windows') {
            return { ok: true, result: { windows: [{ id: 88, isMinimized: false, isOffscreen: false }] } }
          }
          if (sub === 'get-app-state') {
            stateCallCount += 1
            return {
              ok: true,
              result: {
                snapshot: {
                  treeText: stateCallCount === 1 ? SAMPLE_SAFE_NATIVE_CHAT_TREE : SAMPLE_NATIVE_CHAT_WITH_DRAFT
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
    assert.equal(clipboardWrites.length, 0)

    // Verify exact safe command sequence.
    assert.equal(calls[0][1], 'list-windows')
    assert.equal(calls[1][1], 'get-app-state')
    assert.equal(calls[2][1], 'click')
    assert.ok(calls[2].includes('340'))
    assert.equal(calls[3][1], 'get-app-state')
    assert.equal(calls[4][1], 'hotkey')
    assert.ok(calls[4].includes('CmdOrCtrl+Down'))
    assert.equal(calls[5][1], 'paste-text')
    const pastedIdx = calls[5].indexOf('--text')
    assert.ok(pastedIdx >= 0)
    // Existing draft present in post-focus tree -> prefixed with `\n` so user input is never overwritten.
    assert.ok(calls[5][pastedIdx + 1].startsWith('\n[引用任务: 测试任务'))

    // Hard safety redline: NEVER press Return/Enter, NEVER press Cmd+A (select all overwrite).
    for (const cmd of calls) {
      const joined = cmd.join(' ')
      assert.equal(/\b(?:Return|Enter)\b/i.test(joined), false, `MUST NEVER send Enter/Return: ${joined}`)
      assert.equal(/CmdOrCtrl\+A|Cmd\+A|Ctrl\+A/i.test(joined), false, `MUST NEVER select-all overwrite: ${joined}`)
      assert.equal(cmd[1] === 'press-key', false, `MUST NEVER call press-key: ${joined}`)
    }
  })

  test('insertQuoteIntoActiveChatComposer：非 macOS / 无窗口 / 无权限 / 焦点未落入输入框 / paste 失败均平滑降级写入剪贴板', async () => {
    const sampleQuote = '[Quoted Task: Demo | Bot:Echo | chat:1 | Status:Pending]'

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
    assert.deepEqual(copied, [sampleQuote])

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
    assert.deepEqual(copied, [sampleQuote])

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
    assert.deepEqual(copied, [sampleQuote])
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
      async listSessions() {
        return sessions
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
    assert.ok(okRes.text?.includes('[引用任务: 上线验收检查 | Bot:Echo | chat:bot-quote-1 | 状态:待审]'))
    assert.ok(okRes.text?.includes('\n摘要: 已完成静态校验与单测验证。'))

    // 2. Fallback to clipboard on Needs you item card (English)
    await worker.request('settings.setLanguage', { language: 'en' })
    insertMode = 'clipboard'
    const fbRes = await worker.request('card.quote', { id: 'item:55' })
    assert.equal(fbRes.ok, true)
    assert.equal(fbRes.mode, 'clipboard')
    assert.equal(fbRes.clipboardWritten, true)
    assert.equal(fbRes.fallbackReason, 'composer_not_found')
    assert.ok(fbRes.text?.includes('[Quoted Task: 选择发版窗口 | Bot:Echo | item:55 | chat:bot-quote-decision-2 | Status:Needs you]'))
    assert.ok(fbRes.text?.includes('\nSummary: 今晚 21:00 还是明早 10:00 发布？'))

    // 3. Missing card returns graceful error without throwing
    const missRes = await worker.request('card.quote', { id: 'chat:does-not-exist' })
    assert.equal(missRes.ok, false)
    assert.equal(missRes.message, t('worker.err.cardMissing', undefined, 'en'))
  })
})
