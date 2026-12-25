import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { DEFAULT_LOCALE, setLocale } from '../i18n/index'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from '../orcaCli'
import type { LiveSession } from '../protocol'
import { collectedFactsToRawWorldSnapshot, createEmptyCarryState, emptyLedgerV3 } from '../domain/index'
import { cleanFullPromptText, deriveBoardState, projectBoardSnapshotData } from '../state'
import * as workerModule from '../worker'
import {
  PROMPT_COLLAPSED_MAX_LINES,
  REPLY_COLLAPSED_MAX_LINES,
  appendInlineCollapseButton,
  clearCardExpandMeasurementCache,
  findFittingPrefix,
  getCardExpandCacheStats,
  layoutCardInlineExpands,
  renderInlineExpandButton,
  resolveCardInlineExpandPlan,
  stripBackendTrailingEllipsis,
  trimForEllipsisJoin
} from './cardExpand'

const RAW_KEY_RE = /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|toast|todo|hub|room|worklog|worker|turnLocate|cli)\.[a-zA-Z0-9_.]+\b/

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
})

describe('ui/cardExpand — 问最多 3 行 + 行尾内联 ... 展开全部统一联动', () => {
  test('折叠行数不变量：问最多 3 行、答最多 2 行', () => {
    assert.equal(PROMPT_COLLAPSED_MAX_LINES, 3)
    assert.equal(REPLY_COLLAPSED_MAX_LINES, 2)
  })

  test('4 种溢出组合 + 仅问无答 + 展开态决策精确无误', () => {
    // 情况 A1：问长 + 答长 -> 回答末尾 `... 展开全部`，问保持 3 行截断
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: true,
        promptOverflows: true,
        replyOverflows: true,
        isExpanded: false
      }),
      {
        placement: 'reply',
        showEllipsisBeforeButton: true,
        clampPrompt: true,
        clampReply: true
      }
    )

    // 情况 A2：问短 + 答长 -> 回答末尾 `... 展开全部`
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: true,
        promptOverflows: false,
        replyOverflows: true,
        isExpanded: false
      }),
      {
        placement: 'reply',
        showEllipsisBeforeButton: true,
        clampPrompt: true,
        clampReply: true
      }
    )

    // 情况 B：问超 3 行 + 答未截断 -> 回答末尾显示 `展开全部` 但不加误导性 `...`
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: true,
        promptOverflows: true,
        replyOverflows: false,
        isExpanded: false
      }),
      {
        placement: 'reply',
        showEllipsisBeforeButton: false,
        clampPrompt: true,
        clampReply: false
      }
    )

    // 情况 C：仅问超 3 行且无回答框 -> 问第 3 行末尾内联 `... 展开全部`
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: false,
        promptOverflows: true,
        replyOverflows: false,
        isExpanded: false
      }),
      {
        placement: 'prompt',
        showEllipsisBeforeButton: true,
        clampPrompt: true,
        clampReply: false
      }
    )

    // 情况 D：问 <= 3 行 且 答未超 2 行 -> 不显示展开按钮，卡片干净无噪
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: true,
        promptOverflows: false,
        replyOverflows: false,
        isExpanded: false
      }),
      {
        placement: 'none',
        showEllipsisBeforeButton: false,
        clampPrompt: true,
        clampReply: false
      }
    )

    // 情况 D2：仅短问无答 -> 不显示展开按钮
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: false,
        promptOverflows: false,
        replyOverflows: false,
        isExpanded: false
      }),
      {
        placement: 'none',
        showEllipsisBeforeButton: false,
        clampPrompt: true,
        clampReply: false
      }
    )

    // 展开态（有答）：问与答同时解除限制，收起按钮置于回答末尾
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: true,
        promptOverflows: true,
        replyOverflows: true,
        isExpanded: true
      }),
      {
        placement: 'reply',
        showEllipsisBeforeButton: false,
        clampPrompt: false,
        clampReply: false
      }
    )

    // 展开态（仅问无答）：问解除限制，收起按钮置于问末尾
    assert.deepEqual(
      resolveCardInlineExpandPlan({
        hasPrompt: true,
        hasReply: false,
        promptOverflows: true,
        replyOverflows: false,
        isExpanded: true
      }),
      {
        placement: 'prompt',
        showEllipsisBeforeButton: false,
        clampPrompt: false,
        clampReply: false
      }
    )
  })

  test('零双省略号不变量：剥离后端尾部省略号与裁切点尾标点', () => {
    assert.equal(stripBackendTrailingEllipsis('已完成修改并发布 v0.8.6...', true), '已完成修改并发布 v0.8.6')
    assert.equal(stripBackendTrailingEllipsis('已完成修改并发布 v0.8.6……', true), '已完成修改并发布 v0.8.6')
    assert.equal(stripBackendTrailingEllipsis('原文自带省略号...', false), '原文自带省略号...')

    assert.equal(trimForEllipsisJoin('本机插件已...'), '本机插件已')
    assert.equal(trimForEllipsisJoin('本机插件已…  '), '本机插件已')
    assert.equal(trimForEllipsisJoin('已完成修改，'), '已完成修改')
    assert.equal(trimForEllipsisJoin('Ready for review.'), 'Ready for review')
    // 拼接 `... 展开全部` 绝不会出现 4 个点或双省略号
    const joined = `${trimForEllipsisJoin('已完成发布 v0.8.6...') }... 展开全部`
    assert.equal(joined, '已完成发布 v0.8.6... 展开全部')
    assert.equal(/\.{4,}|……|\.{2,}…|…\.{2,}/.test(joined), false)
  })

  test('findFittingPrefix 二分查找：精确适配中文、英文单词边界、emoji 与极限窄栏', () => {
    // 1. 中文长文本按宽度预算精确截断（模拟 2 行剩余预算 20 宽度单位，中文=2 英文=1）
    const measureUnits = (s: string): number =>
      Array.from(s).reduce((sum, ch) => sum + (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1), 0)

    const zhText = '将 Board Pro 一键引用精简为单行原生风格并发布 v0.8.7 已完成真机实测与发版验收'
    const fittedZh = findFittingPrefix(zhText, (p) => measureUnits(p) <= 32)
    assert.ok(fittedZh.length > 0)
    assert.ok(measureUnits(fittedZh) <= 32)
    assert.equal(/[.…]+$/.test(fittedZh), false)

    // 2. 英文短词边界：避免把单词 "verification" 截成 "verif"
    const enText = 'Completed inline expand layout verification and published release notes'
    const fittedEn = findFittingPrefix(enText, (p) => p.length <= 36)
    assert.ok(fittedEn.length <= 36)
    assert.equal(fittedEn, 'Completed inline expand layout')

    // 3. Emoji 代理对安全（不产生孤立 UTF-16 代理码元）
    const emojiText = '已完成🚀🎉🔥全部真机实测验收并发布成功'
    const fittedEmoji = findFittingPrefix(emojiText, (p) => Array.from(p).length <= 6)
    assert.equal(fittedEmoji, '已完成🚀🎉🔥')
    assert.equal(/[\uD800-\uDFFF]/.test(fittedEmoji.replace(/\p{Extended_Pictographic}/gu, '')), false)

    // 4. 极限窄栏（哪怕空串也超宽）不死循环，安全返回空串
    assert.equal(findFittingPrefix('任意文本', () => false), '')
  })

  test('appendInlineCollapseButton 将收起按钮内联注入到末尾段落/列表项，代码块安全回退紧凑行', () => {
    const btn = renderInlineExpandButton('chat:1', { expanded: true, locale: 'zh' })
    assert.equal(
      appendInlineCollapseButton('<p>已完成修改并发布 v0.8.7。</p>', btn),
      `<p>已完成修改并发布 v0.8.7。${btn}</p>`
    )
    assert.equal(
      appendInlineCollapseButton('<p>清单：</p><ul class="md-ul"><li>第一项</li><li>第二项</li></ul>', btn),
      `<p>清单：</p><ul class="md-ul"><li>第一项</li><li>第二项${btn}</li></ul>`
    )
    assert.equal(
      appendInlineCollapseButton('<blockquote class="md-quote">引用说明</blockquote>', btn),
      `<blockquote class="md-quote">引用说明${btn}</blockquote>`
    )
    assert.equal(
      appendInlineCollapseButton('<pre><code>const a = 1</code></pre>', btn),
      `<pre><code>const a = 1</code></pre><div class="inline-collapse-row">${btn}</div>`
    )
  })

  test('中英文 i18n 文案完整且零裸 key（折叠带省略号 / 折叠无省略号 / 展开收起）', () => {
    const zhWithDots = renderInlineExpandButton('chat:1', { expanded: false, withEllipsis: true, locale: 'zh' })
    assert.ok(zhWithDots.includes('<span class="inline-expand-ellipsis" aria-hidden="true">... </span>'))
    assert.ok(zhWithDots.includes('>展开全部</button>'))
    assert.ok(zhWithDots.includes('aria-expanded="false"'))
    assert.equal(RAW_KEY_RE.test(zhWithDots), false)

    const zhNoDots = renderInlineExpandButton('chat:1', { expanded: false, withEllipsis: false, locale: 'zh' })
    assert.equal(zhNoDots.includes('inline-expand-ellipsis'), false)
    assert.ok(zhNoDots.includes('is-no-ellipsis'))
    assert.ok(zhNoDots.includes('>展开全部</button>'))

    const zhCollapse = renderInlineExpandButton('chat:1', { expanded: true, locale: 'zh' })
    assert.ok(zhCollapse.includes('>收起</button>'))
    assert.ok(zhCollapse.includes('aria-expanded="true"'))
    assert.equal(RAW_KEY_RE.test(zhCollapse), false)

    const enWithDots = renderInlineExpandButton('chat:1', { expanded: false, withEllipsis: true, locale: 'en' })
    assert.ok(enWithDots.includes('... </span>'))
    assert.ok(enWithDots.includes('>Expand</button>'))
    assert.equal(RAW_KEY_RE.test(enWithDots), false)

    const enCollapse = renderInlineExpandButton('chat:1', { expanded: true, locale: 'en' })
    assert.ok(enCollapse.includes('>Collapse</button>'))
    assert.equal(RAW_KEY_RE.test(enCollapse), false)
  })

  test('后端截断标记与完整提问清理：短问答不标截断，长问答/多段准确标记且保留完整换行', () => {
    const cleanMultiline = cleanFullPromptText(
      '──── From: ORCA_SESSION_ID:11111111 ────\nSubject: Re: 优化卡片\n\n第一行要求：问最多 3 行。\n第二行要求：行尾内联展开。'
    )
    assert.equal(cleanMultiline, '第一行要求：问最多 3 行。\n第二行要求：行尾内联展开。')

    const now = 1_700_000_000_000
    const shortSession: LiveSession = {
      id: 'chat:short',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'board-pro',
      repo: 'board-pro',
      paneKey: 'pane-1',
      title: '简短问答',
      prompt: '检查门禁通过了吗？',
      lastAssistantMessage: '全部通过，0 错 0 警告。',
      updatedAt: now
    }
    const longSession: LiveSession = {
      id: 'chat:long',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'board-pro',
      repo: 'board-pro',
      paneKey: 'pane-2',
      title: '超长问答',
      prompt: '请优化 Board Pro 卡片体验：'.repeat(20),
      lastAssistantMessage: '已完成修改并通过真机侧边栏实测验收。'.repeat(20),
      updatedAt: now
    }

    const world = collectedFactsToRawWorldSnapshot(
      buildCollectedWorldFacts({ capturedAt: now, partialSnapshot: false, sessions: [shortSession, longSession] }),
      { liveSessions: [shortSession, longSession], capturedAt: now }
    )
    const derived = deriveBoardState(world, emptyLedgerV3(true), createEmptyCarryState(), { now })
    const { cards } = projectBoardSnapshotData(derived.model, { hiddenWorkspaces: [] })
    const shortCard = cards.find((c) => c.id === 'chat:short')!
    const longCard = cards.find((c) => c.id === 'chat:long')!

    assert.equal(shortCard.promptTruncated, undefined)
    assert.equal(shortCard.replyTruncated, undefined)
    assert.equal(longCard.promptTruncated, true)
    assert.equal(longCard.replyTruncated, true)
  })

  test('worker card.detail 同时返回完整回复与完整提问（支持问答同步展开与缓存）', async () => {
    let readCalls = 0
    const longPrompt = '这是非常长的第一行提问说明\n这是第二行补充细节\n这是第三行验收标准\n这是第四行发版要求'
    const longReply = '已完成全部修改。\n\n- 问最多 3 行\n- 行尾内联 `... 展开全部`'

    const mockCli: OrcaCliAdapter = {
      async listSessionsWithMeta() {
        const nowMs = Date.now()
        const sessions: LiveSession[] = [
          {
            id: 'chat:unified-1',
            kind: 'chat',
            agent: 'antigravity',
            rawState: 'done',
            worktreeId: 'wt-1',
            workspace: 'board-pro',
            repo: 'board-pro',
            paneKey: 'pane-1',
            title: '统一展开验收',
            prompt: longPrompt,
            lastAssistantMessage: longReply,
            updatedAt: nowMs
          }
        ]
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
        readCalls += 1
        return { ok: true, text: longReply, prompt: longPrompt }
      }
    }

    workerModule.__setCliAdapterForTests(mockCli)
    workerModule.__setLegacyDataDirForTests(null)
    workerModule.__setStartupBootInTestsForTests(false)

    const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
    const mounted = await mountWorker(workerModule, { host })
    try {
      await mounted.request('board.get', { refresh: true })
      const first = await mounted.request('card.detail', { id: 'chat:unified-1' })
      assert.equal(first.ok, true)
      assert.equal(first.text, longReply)
      assert.equal(first.prompt, longPrompt)
      assert.equal(first.cached, false)
      assert.equal(readCalls, 1)

      const second = await mounted.request('card.detail', { id: 'chat:unified-1' })
      assert.equal(second.ok, true)
      assert.equal(second.text, longReply)
      assert.equal(second.prompt, longPrompt)
      assert.equal(second.cached, true)
      assert.equal(readCalls, 1)
    } finally {
      await mounted.deactivate()
    }
  })

  test('panel.ts 与 app.css 接线不变量：零独立底行、问最多 3 行、三类卡片统一联动、ResizeObserver 自适应', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(uiDir, 'app.css'), 'utf8')

    // 1. renderReplyPreviewBlock 不再渲染独立底行 preview-actions
    const replyFnStart = panelSrc.indexOf('function renderReplyPreviewBlock(')
    const replyFnEnd = panelSrc.indexOf('function renderChevronSvg(')
    const replyFnBody = panelSrc.slice(replyFnStart, replyFnEnd)
    assert.equal(replyFnBody.includes('preview-actions'), false, 'renderReplyPreviewBlock must not render standalone preview-actions footer row')
    assert.ok(replyFnBody.includes('appendInlineCollapseButton('))
    assert.ok(replyFnBody.includes('data-inline-reply="1"'))

    // 2. 待审 / 暂缓 / 已完成 3 类卡片统一复用 renderCardPromptBlock
    const promptBlockCalls = (panelSrc.match(/renderCardPromptBlock\(/g) ?? []).length
    assert.ok(promptBlockCalls >= 4, 'renderCardPromptBlock definition + 3 card renderers (review/snoozed/done)')

    // 3. toggle-detail 阻止冒泡防触发 card.open，且 ResizeObserver 自适应重排
    assert.ok(panelSrc.includes("action === 'toggle-detail'"))
    const toggleDetailSlice = panelSrc.slice(panelSrc.indexOf("action === 'toggle-detail'"), panelSrc.indexOf("action === 'toggle-detail'") + 120)
    assert.ok(toggleDetailSlice.includes('ev.stopPropagation()'))
    assert.ok(panelSrc.includes('layoutCardInlineExpands(reviewListEl)'))
    assert.ok(panelSrc.includes('new ResizeObserver('))

    // 3b. 超长展开盒自动将收起按钮移至滚动视口外紧凑行，避免滚完长文才能点收起
    const expandSrc = readFileSync(path.join(uiDir, 'cardExpand.ts'), 'utf8')
    assert.ok(expandSrc.includes('scrollEl.scrollHeight <= scrollEl.clientHeight + 2'))
    assert.ok(expandSrc.includes('inline-collapse-row'))

    // 4. CSS 规则：.card-prompt.is-clamped 锁定 3 行，.inline-expand-tail nowrap 不掉行
    const promptClampRule = cssSrc.match(/\.card-prompt\.is-clamped\s*\{[\s\S]*?\}/)?.[0] || ''
    assert.ok(promptClampRule.includes('-webkit-line-clamp: 3;'))
    const tailRule = cssSrc.match(/\.inline-expand-tail\s*\{[\s\S]*?\}/)?.[0] || ''
    assert.ok(tailRule.includes('white-space: nowrap;'))
    const btnRule = cssSrc.match(/\.inline-expand-btn\s*\{[\s\S]*?\}/)?.[0] || ''
    assert.ok(btnRule.includes('display: inline;'))

    // 5. 展开态「收起」始终贴最右、零遮字且配色统一 var(--accent)
    const collapseRule = cssSrc.match(/\.inline-expand-btn\.is-collapse\s*\{[\s\S]*?\}/)?.[0] || ''
    assert.ok(collapseRule.includes('float: right;'), 'inline collapse button must align flush right in short/non-scrolling expanded cards')
    assert.ok(collapseRule.includes('color: var(--accent);'), 'collapse button must match accent color of expand button')
    assert.equal(collapseRule.includes('color: var(--text-3);'), false, 'collapse button must not use dim gray text-3')
    assert.ok(cssSrc.includes('.inline-collapse-row.is-pinned {'), 'overflowing scroll containers must pin collapse row outside scroll viewport')
    assert.ok(cssSrc.includes('.preview-box.is-expanded.has-scroll-collapse .preview-full {'))
    assert.ok(cssSrc.includes('.card-prompt.is-expanded::after {'))
    assert.ok(cssSrc.includes('.preview-loading-row {'))
    assert.ok(panelSrc.includes('card-prompt-expanded-box'))
    assert.ok(panelSrc.includes('preview-loading-row'))
    assert.ok(expandSrc.includes('pinCollapseButtonIfOverflowing('))
    assert.ok(expandSrc.includes("row.className = 'inline-collapse-row is-pinned'"))
    assert.ok(expandSrc.includes('.card-prompt-expanded-box'))
  })

  test('layoutCardInlineExpands 行为校验：超长滚动回答（含代码块结尾）与超长无答提问提升收起到底栏，短回答保持内联贴右', () => {
    class MiniEl {
      tagName: string
      className = ''
      clientHeight = 0
      scrollHeight = 0
      children: MiniEl[] = []
      parentElement: MiniEl | null = null
      ownerDocument: { createElement: (tag: string) => MiniEl }
      constructor(tag: string, doc?: { createElement: (tag: string) => MiniEl }) {
        this.tagName = tag.toUpperCase()
        this.ownerDocument = doc ?? { createElement: (t) => new MiniEl(t, this.ownerDocument) }
      }
      get childNodes(): MiniEl[] {
        return this.children
      }
      get classList() {
        const self = this
        return {
          contains(cls: string) {
            return self.className.split(/\s+/).filter(Boolean).includes(cls)
          },
          add(...clsList: string[]) {
            const set = new Set(self.className.split(/\s+/).filter(Boolean))
            for (const c of clsList) set.add(c)
            self.className = [...set].join(' ')
          }
        }
      }
      appendChild(child: MiniEl): MiniEl {
        if (child.parentElement) child.remove()
        child.parentElement = this
        this.children.push(child)
        return child
      }
      remove(): void {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      }
      matches(sel: string): boolean {
        const parts = sel.split('.').filter(Boolean)
        const hasTag = !sel.startsWith('.')
        if (hasTag) {
          const tag = parts.shift()!.toUpperCase()
          if (this.tagName !== tag) return false
        }
        return parts.every((c) => this.classList.contains(c))
      }
      querySelector<T = MiniEl>(sel: string): T | null {
        const clean = sel.replace(/\[[^\]]+\]/g, '')
        for (const ch of this.children) {
          if (ch.matches(clean)) return ch as unknown as T
          const nested = ch.querySelector<T>(sel)
          if (nested) return nested
        }
        return null
      }
      querySelectorAll<T = MiniEl>(sel: string): T[] {
        const out: T[] = []
        const clean = sel.replace(/\[[^\]]+\]/g, '')
        for (const ch of this.children) {
          if (ch.matches(clean)) out.push(ch as unknown as T)
          out.push(...ch.querySelectorAll<T>(sel))
        }
        return out
      }
    }

    const root = new MiniEl('div')

    // Case 1: Long scrollable reply ending with a code block (has an inner `.inline-collapse-row`) -> must hoist button out & remove empty inner row.
    const longCard = root.appendChild(new MiniEl('article', root.ownerDocument))
    longCard.className = 'card'
    const longBox = longCard.appendChild(new MiniEl('div', root.ownerDocument))
    longBox.className = 'preview-box is-expanded'
    const longFull = longBox.appendChild(new MiniEl('div', root.ownerDocument))
    longFull.className = 'preview-full md-body'
    longFull.clientHeight = 280
    longFull.scrollHeight = 520
    const innerRow = longFull.appendChild(new MiniEl('div', root.ownerDocument))
    innerRow.className = 'inline-collapse-row'
    const longBtn = innerRow.appendChild(new MiniEl('button', root.ownerDocument))
    longBtn.className = 'inline-expand-btn is-collapse'

    // Case 2: Short single-line reply (`NO_REPLY`, no overflow) -> must stay inline without creating a pinned row.
    const shortCard = root.appendChild(new MiniEl('article', root.ownerDocument))
    shortCard.className = 'card'
    const shortBox = shortCard.appendChild(new MiniEl('div', root.ownerDocument))
    shortBox.className = 'preview-box is-expanded'
    const shortFull = shortBox.appendChild(new MiniEl('div', root.ownerDocument))
    shortFull.className = 'preview-full md-body'
    shortFull.clientHeight = 22
    shortFull.scrollHeight = 22
    const shortP = shortFull.appendChild(new MiniEl('p', root.ownerDocument))
    const shortBtn = shortP.appendChild(new MiniEl('button', root.ownerDocument))
    shortBtn.className = 'inline-expand-btn is-collapse'

    // Case 3: Prompt-only card with >220px scroll -> must hoist collapse button to `.inline-collapse-row.is-pinned`.
    const promptCard = root.appendChild(new MiniEl('article', root.ownerDocument))
    promptCard.className = 'card'
    const promptBox = promptCard.appendChild(new MiniEl('div', root.ownerDocument))
    promptBox.className = 'card-prompt-expanded-box'
    const promptFull = promptBox.appendChild(new MiniEl('div', root.ownerDocument))
    promptFull.className = 'card-prompt is-expanded'
    promptFull.clientHeight = 220
    promptFull.scrollHeight = 410
    const promptBtn = promptFull.appendChild(new MiniEl('button', root.ownerDocument))
    promptBtn.className = 'inline-expand-btn is-collapse'

    layoutCardInlineExpands(root as unknown as HTMLElement)

    // Verify Case 1
    assert.equal(longBox.classList.contains('has-scroll-collapse'), true)
    const longPinned = longBox.children.find((c) => c.classList.contains('inline-collapse-row') && c.classList.contains('is-pinned'))
    assert.ok(longPinned, 'long reply must hoist collapse button to external pinned row')
    assert.equal(longPinned.children[0], longBtn)
    assert.equal(longFull.children.length, 0, 'empty inner collapse row must be cleaned up')

    // Verify Case 2
    assert.equal(shortBox.classList.contains('has-scroll-collapse'), false)
    assert.equal(shortBtn.parentElement, shortP, 'short reply keeps collapse button inline for float-right alignment')

    // Verify Case 3
    assert.equal(promptBox.classList.contains('has-scroll-collapse'), true)
    const promptPinned = promptBox.children.find((c) => c.classList.contains('inline-collapse-row') && c.classList.contains('is-pinned'))
    assert.ok(promptPinned, 'overflowing prompt-only card must hoist collapse button to external pinned row')
    assert.equal(promptPinned.children[0], promptBtn)
  })

  test('layoutCardInlineExpands LRU 测量缓存：相同宽度与文本二次渲染 0 次二分回流、单批共享 getComputedStyle', () => {
    clearCardExpandMeasurementCache()
    let scrollReads = 0
    let computedStyleCalls = 0

    class MockText {
      nodeValue: string
      constructor(v: string) {
        this.nodeValue = v
      }
    }

    class MockEl {
      tagName: string
      className = ''
      dataset: Record<string, string> = {}
      clientWidth = 276
      clientHeight = 0
      children: (MockEl | MockText)[] = []
      parentElement: MockEl | null = null
      ownerDocument: { createElement: (t: string) => MockEl; createTextNode: (v: string) => MockText }
      private _text = ''

      constructor(tag: string, doc?: MockEl['ownerDocument']) {
        this.tagName = tag.toUpperCase()
        this.ownerDocument = doc ?? {
          createElement: (t) => new MockEl(t, this.ownerDocument),
          createTextNode: (v) => new MockText(v)
        }
      }
      get textContent(): string {
        if (this.children.length === 0) return this._text
        return this.children.map((c) => (c instanceof MockText ? c.nodeValue : c.textContent)).join('')
      }
      set textContent(v: string) {
        this._text = v
        this.children = []
      }
      get scrollHeight(): number {
        scrollReads += 1
        let units = 0
        for (const ch of this.textContent) {
          units += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1
        }
        const charsPerLine = Math.max(12, Math.floor((this.clientWidth / 12.5) * 2))
        const lines = Math.max(1, Math.ceil(units / charsPerLine))
        return lines * (this.dataset.inlinePrompt === '1' ? 17 : 18)
      }
      setAttribute(): void {}
      get classList() {
        const self = this
        return {
          contains(c: string) {
            return self.className.split(/\s+/).filter(Boolean).includes(c)
          },
          add(...cs: string[]) {
            const set = new Set(self.className.split(/\s+/).filter(Boolean))
            for (const c of cs) set.add(c)
            self.className = [...set].join(' ')
          },
          remove(...cs: string[]) {
            const set = new Set(self.className.split(/\s+/).filter(Boolean))
            for (const c of cs) set.delete(c)
            self.className = [...set].join(' ')
          }
        }
      }
      appendChild<T extends MockEl | MockText>(ch: T): T {
        if (ch instanceof MockEl) ch.parentElement = this
        this.children.push(ch)
        return ch
      }
      matches(sel: string): boolean {
        const attrs = [...sel.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)]
        const clean = sel.replace(/\[[^\]]+\]/g, '')
        const parts = clean.split('.').filter(Boolean)
        if (clean.length > 0 && !clean.startsWith('.')) {
          if (this.tagName !== parts.shift()!.toUpperCase()) return false
        }
        if (!parts.every((c) => this.classList.contains(c))) return false
        for (const m of attrs) {
          if (m[1].startsWith('data-')) {
            const camel = m[1].slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
            const val = this.dataset[camel]
            if (val === undefined) return false
            if (m[2] !== undefined && val !== m[2]) return false
          }
        }
        return true
      }
      querySelector<T = MockEl>(sel: string): T | null {
        for (const ch of this.children) {
          if (!(ch instanceof MockEl)) continue
          if (ch.matches(sel)) return ch as unknown as T
          const nested = ch.querySelector<T>(sel)
          if (nested) return nested
        }
        return null
      }
      querySelectorAll<T = MockEl>(sel: string): T[] {
        const out: T[] = []
        for (const ch of this.children) {
          if (!(ch instanceof MockEl)) continue
          if (ch.matches(sel)) out.push(ch as unknown as T)
          out.push(...ch.querySelectorAll<T>(sel))
        }
        return out
      }
    }

    const prevWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      getComputedStyle(el: MockEl) {
        computedStyleCalls += 1
        return { lineHeight: el.dataset.inlinePrompt === '1' ? '17px' : '18px' }
      }
    }

    const buildRoot = (width: number) => {
      const root = new MockEl('div')
      for (let i = 0; i < 12; i += 1) {
        const card = root.appendChild(new MockEl('article', root.ownerDocument))
        card.className = 'card'
        card.dataset.cardId = `c:${i}`
        const p = card.appendChild(new MockEl('div', root.ownerDocument))
        p.className = 'card-prompt is-clamped is-inline-pending'
        p.clientWidth = width
        p.dataset.inlinePrompt = '1'
        p.dataset.cardId = `c:${i}`
        p.dataset.prefix = '问：'
        p.dataset.rawText = `第 ${i} 号任务提问：请全面排查切已完成 Tab 时的强制同步回流并引入变高虚拟滚动与测量缓存，确保视觉精度 100% 不退化。`
        p.dataset.truncated = '0'

        const r = card.appendChild(new MockEl('div', root.ownerDocument))
        r.className = 'preview-inline-body is-pending'
        r.clientWidth = width
        r.dataset.inlineReply = '1'
        r.dataset.cardId = `c:${i}`
        r.dataset.rawText = `第 ${i} 号任务回复：已完成变高虚拟滚动引擎、LRU 测量缓存与单批共享行高读取，切换已完成 Tab 与上下滚动均可稳定维持 60fps 零闪烁。`
        r.dataset.truncated = '0'
      }
      return root
    }

    try {
      // 首次冷缓存：12 张卡仅需 2 次 getComputedStyle（prompt + reply 各 1 次），并完成二分测量写入缓存
      const root1 = buildRoot(276)
      layoutCardInlineExpands(root1 as unknown as HTMLElement, { locale: 'zh' })
      assert.equal(computedStyleCalls, 2, 'single batch must share getComputedStyle across cards')
      assert.ok(scrollReads > 0, 'cold cache must measure via DOM')
      const firstTexts = root1.querySelectorAll<MockEl>('[data-inline-reply="1"]').map((el) => el.textContent)

      // 模拟切 Tab 离开再切回（全新 DOM 节点，但同宽度与同文本）-> 100% 命中缓存，0 次 scrollHeight 强制回流！
      scrollReads = 0
      computedStyleCalls = 0
      const root2 = buildRoot(276)
      layoutCardInlineExpands(root2 as unknown as HTMLElement, { locale: 'zh' })
      assert.equal(scrollReads, 0, 'warm cache hit must trigger ZERO scrollHeight forced reflows')
      const secondTexts = root2.querySelectorAll<MockEl>('[data-inline-reply="1"]').map((el) => el.textContent)
      assert.deepEqual(secondTexts, firstTexts, 'cached output must match cold-measured output byte-for-byte')

      const stats = getCardExpandCacheStats()
      assert.ok(stats.overflowHits >= 24)
      assert.ok(stats.fittedHits >= 12)

      // 容器宽度变化（276 -> 340）必须自动失效旧宽并重测，不误用旧宽裁切结果
      scrollReads = 0
      const rootWide = buildRoot(340)
      layoutCardInlineExpands(rootWide as unknown as HTMLElement, { locale: 'zh' })
      assert.ok(scrollReads > 0, 'width change must re-measure cleanly')
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window
      } else {
        ;(globalThis as Record<string, unknown>).window = prevWindow
      }
      clearCardExpandMeasurementCache()
    }
  })
})
