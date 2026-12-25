import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import {
  DEFAULT_LOCALE,
  DICTIONARIES,
  LANGUAGE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  getLocale,
  htmlLangForLocale,
  interruptionLabel,
  isMessageKey,
  localizeSentinelText,
  monthShortLabel,
  normalizeLocale,
  setLocale,
  t,
  toggleLocale,
  weekdayLabel,
  type Locale,
  type MessageKey
} from './i18n/index'
import { en } from './i18n/en'
import { zh } from './i18n/zh'
import { buildCommandRoomSnapshot } from './commandRoom'
import { collectedFactsToRawWorldSnapshot, createEmptyLedger, deriveBoardModel } from './domain/index'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type { LiveSession, NeedsYouQuestion, ReviewCard } from './protocol'
import { formatTurnLocateFallback } from './turnLocate'
import {
  renderDoneHeaderActions,
  renderNeedsYouCardFooter,
  renderReviewCardActionRow,
  renderSnoozedCardActionRow
} from './ui/cardOpenInteraction'
import {
  buildCardQuestionAnswerPayload,
  buildOtherRowView,
  formatCardSubmitLabel,
  selectPresetOption,
  toggleOtherOption,
  updateOtherText,
  type QuestionDraftStore
} from './ui/questionAnswerState'
import {
  applyOptions,
  createSwitcherState,
  renderHandoffLine,
  renderNativeSwitchHint,
  renderSplitResume,
  renderSwitcher
} from './ui/resumeSwitcher'
import {
  formatDayHeading,
  formatDuration,
  formatDynamicTimePrefix,
  formatExecutingToolLabel,
  formatRelativeTime,
  renderRetitlingTitleHtml,
  renderSimpleMarkdown,
  renderSmartTitleHtml
} from './ui/shared'
import { buildWorklogSummary, emptyWorklogStore, recordSessionToWorklog, renderWorklogMarkdown } from './worklog'
import * as workerModule from './worker'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(SRC_DIR, '..')

const RAW_KEY_PATTERN =
  /\b(?:common|lang|time|panel|card|interruption|tool|question|resume|quota|toast|todo|hub|room|worklog|worker|turnLocate|cli)\.[a-zA-Z0-9_.]+\b/

function extractPlaceholders(template: string): string[] {
  const names = new Set<string>()
  const re = /\{([a-zA-Z0-9_]+)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(template))) {
    names.add(m[1])
  }
  return [...names].sort()
}

function assertNoRawKeyLeak(output: string, label: string): void {
  const match = output.match(RAW_KEY_PATTERN)
  assert.equal(match, null, `${label} leaked raw i18n key: ${match?.[0] ?? ''}`)
}

afterEach(() => {
  setLocale(DEFAULT_LOCALE)
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
})

describe('i18n dictionary integrity & strict key parity gate', () => {
  test('en and zh dictionaries have 100% identical key sets with zero missing or extra keys', () => {
    const enKeys = Object.keys(en).sort()
    const zhKeys = Object.keys(zh).sort()
    assert.ok(enKeys.length >= 250, `expected comprehensive dictionary, got ${enKeys.length} keys`)

    const missingInZh = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(zh, k))
    const extraInZh = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(en, k))
    assert.deepEqual(missingInZh, [], `missing keys in zh: ${missingInZh.join(', ')}`)
    assert.deepEqual(extraInZh, [], `extra keys in zh: ${extraInZh.join(', ')}`)
    assert.deepEqual(enKeys, zhKeys)
  })

  test('every dictionary value is non-empty, has matching interpolation placeholders, and never embeds raw keys', () => {
    const keys = Object.keys(en) as MessageKey[]
    for (const key of keys) {
      const enVal = en[key]
      const zhVal = zh[key]
      assert.equal(typeof enVal, 'string', `en[${key}] must be string`)
      assert.equal(typeof zhVal, 'string', `zh[${key}] must be string`)
      assert.ok(enVal.trim().length > 0, `en[${key}] must not be empty`)
      assert.ok(zhVal.trim().length > 0, `zh[${key}] must not be empty`)

      const enPlaceholders = extractPlaceholders(enVal)
      const zhPlaceholders = extractPlaceholders(zhVal)
      assert.deepEqual(
        zhPlaceholders,
        enPlaceholders,
        `placeholder mismatch for "${key}": en=${JSON.stringify(enPlaceholders)} vs zh=${JSON.stringify(zhPlaceholders)}`
      )

      assertNoRawKeyLeak(enVal, `en[${key}]`)
      assertNoRawKeyLeak(zhVal, `zh[${key}]`)
      assert.equal(zhVal.includes('待审'), false, `zh[${key}] must use 未读/已读 terminology instead of 待审`)
    }
  })

  test('quota relay, needs-you reroute, and batch relay keys interpolate cleanly in en and zh without raw-key leaks', () => {
    const samples: Array<[MessageKey, Record<string, string | number> | undefined]> = [
      ['card.needsYouRoute.warnOriginQuota', { agent: 'qoder-cn' }],
      ['card.needsYouRoute.warnOriginFailed', undefined],
      ['card.needsYouRoute.warnOriginAgentExhausted', { agent: 'qoder-cn' }],
      ['card.needsYouRoute.warnBotExhausted', { agent: 'qoder-cn' }],
      ['card.needsYouRoute.modeChatOption', { title: 'Neon Relay', agent: 'antigravity' }],
      ['card.needsYouRoute.botDefaultExhaustedHint', { agent: 'qoder-cn' }],
      ['card.needsYouRoute.blockedRetry', undefined],
      ['worker.resume.coordinatorInterrupted', { coordinator: 'Atlas' }],
      ['worker.resume.coordinatorSameExhaustedAgent', { coordinator: 'Atlas' }],
      ['resume.routeBotRelay', { agent: 'Antigravity' }],
      ['resume.botRelayLine', { target: 'Antigravity · Neon' }],
      ['panel.review.subbar.batchRelay', { count: 3 }],
      ['panel.review.subbar.batchContinue', { count: 3 }],
      ['panel.review.subbar.batchContinueTitle', undefined],
      ['card.subtasksBatchContinueTitle', undefined],
      ['resume.batch.titleResume', undefined],
      ['resume.batch.autoHintAllNetwork', undefined],
      ['resume.batch.autoHintNoQuota', undefined],
      ['resume.batch.autoHintHasQuota', undefined],
      ['resume.batch.subtitle', { selected: 2, total: 4 }],
      ['resume.batch.excludeSystemNotice', undefined],
      ['resume.batch.excludeCoveredByWorkers', { count: 2 }],
      ['resume.batch.excludeAlreadyHandedOff', undefined],
      ['resume.batch.resultSummary', { succeeded: 2, skipped: 1, failed: 1 }],
      ['resume.batch.retryFailed', { count: 1 }],
      ['worker.batchRelay.summary', { succeeded: 2, skipped: 1, failed: 0 }],
      ['panel.tab.workingTooltipWithSubtasks', { main: 2, subtasks: 3 }],
      ['panel.tab.doneTooltipTruncated', { total: 188, loaded: 120 }],
      ['panel.review.doneView.aria', undefined],
      ['panel.review.doneView.all', undefined],
      ['panel.review.doneView.done', undefined],
      ['panel.review.doneView.turnHistory', undefined],
      ['panel.review.doneView.archived', undefined],
      ['panel.review.doneAllToggleViewTitle', undefined],
      ['panel.review.doneOnlyToggleViewTitle', undefined],
      ['panel.review.doneAllBackBtn', undefined],
      ['panel.review.empty.doneAllWithArchivedDesc', { count: 2 }],
      ['panel.review.subbar.turnHistory', { count: 4 }],
      ['panel.review.turnHistoryToggleViewTitle', undefined],
      ['panel.review.turnHistoryEmptyTitle', undefined],
      ['panel.review.turnHistoryEmptyDesc', undefined],
      ['panel.review.empty.doneWithTurnHistoryDesc', { count: 4 }],
      ['panel.review.empty.doneWithExtraDesc', { turns: 4, archived: 2 }],
      ['card.badge.sourceSessionRunning', undefined],
      ['card.badge.sourceSessionRunningTitle', undefined],
      ['card.linkedSession.label', undefined],
      ['card.linkedSession.open', undefined],
      ['card.linkedSession.openTitle', { title: 'Release Bot' }],
      ['card.turnHistory.openTitle', { title: 'Earlier Turn' }],
      ['card.turnHistory.botBadge', undefined],
      ['worker.status.tooltipSubtaskSuffix', { subtasks: 3 }]
    ]

    for (const [key, params] of samples) {
      for (const locale of ['en', 'zh'] as const) {
        const rendered = t(key, params, locale)
        assert.ok(rendered.trim().length > 0, `${locale}.${key} rendered empty`)
        assert.equal(rendered.includes('{'), false, `${locale}.${key} left unresolved placeholder: ${rendered}`)
        assertNoRawKeyLeak(rendered, `${locale}.${key}`)
      }
    }

    assert.equal(
      t('worker.resume.coordinatorInterrupted', { coordinator: 'Atlas' }, 'zh'),
      '原协调者「Atlas」已中断，将改由新模型在原 worktree 直接接力'
    )
    assert.equal(
      t('worker.resume.coordinatorSameExhaustedAgent', { coordinator: 'Atlas' }, 'zh'),
      '原协调者「Atlas」与当前任务同在欠费 Agent，将改由新模型在原 worktree 直接接力'
    )
    assert.equal(t('panel.review.subbar.batchRelay', { count: 3 }, 'zh'), '批量交接 (3)')
    assert.equal(t('resume.batch.excludeSystemNotice', undefined, 'zh'), '系统通知（默认跳过）')
    assert.equal(t('resume.batch.excludeCoveredByWorkers', { count: 2 }, 'zh'), '已由 2 个子任务覆盖')
    assert.equal(t('resume.batch.excludeAlreadyHandedOff', undefined, 'zh'), '已交接')
  })

  test('multi-level task tree health, role badges, and model switcher modal keys are symmetric across en and zh', () => {
    const samples: Array<[MessageKey, Record<string, string | number> | undefined]> = [
      ['card.subtaskRole.bot', undefined],
      ['card.subtaskRole.worker', undefined],
      ['card.subtaskRole.chat', undefined],
      ['card.subtaskHealth.running', undefined],
      ['card.subtaskHealth.waiting', undefined],
      ['card.subtaskHealth.waitingExternal', undefined],
      ['card.subtaskHealth.interrupted', undefined],
      ['card.subtaskDepthBadge', { level: 4 }],
      ['card.subtaskOpenWithParentTitle', { name: 'design-panorama', parent: 'NovaBot' }],
      ['card.subtaskChildrenCount', { count: 2 }],
      ['card.subtaskChildrenExpandAria', { summary: '2 running' }],
      ['card.subtaskChildrenCollapseAria', { summary: '2 running' }],
      ['card.subtaskChildrenActiveHint', undefined],
      ['card.treeHealth.running', { count: 2 }],
      ['card.treeHealth.waiting', { count: 1 }],
      ['card.treeHealth.failed', { count: 1 }],
      ['card.treeHealth.degradedTitle', { count: 2 }],
      ['resume.modalTitle', undefined],
      ['resume.modalCloseAria', undefined]
    ]

    for (const [key, params] of samples) {
      for (const locale of ['en', 'zh'] as const) {
        const rendered = t(key, params, locale)
        assert.ok(rendered.trim().length > 0, `${locale}.${key} rendered empty`)
        assert.equal(rendered.includes('{'), false, `${locale}.${key} left unresolved placeholder: ${rendered}`)
        assertNoRawKeyLeak(rendered, `${locale}.${key}`)
      }
    }

    assert.equal(t('card.subtaskRole.bot', undefined, 'zh'), 'Bot')
    assert.equal(t('card.subtaskRole.worker', undefined, 'zh'), 'Worker')
    assert.equal(t('card.subtaskHealth.running', undefined, 'zh'), '运行中')
    assert.equal(t('card.subtaskHealth.waiting', undefined, 'zh'), '等下级')
    assert.equal(t('card.subtaskHealth.waitingExternal', undefined, 'zh'), '等协同')
    assert.equal(t('card.subtaskHealth.running', undefined, 'en'), 'Running')
    assert.equal(t('card.subtaskHealth.waiting', undefined, 'en'), 'Waiting')
    assert.equal(t('card.subtaskHealth.waitingExternal', undefined, 'en'), 'Wait collab')
    assert.equal(t('card.treeHealth.running', { count: 1 }, 'zh'), '1 运行中')
    assert.equal(t('card.treeHealth.waiting', { count: 1 }, 'zh'), '1 等下级')
    assert.equal(t('card.treeHealth.failed', { count: 1 }, 'zh'), '1 异常')
    assert.equal(t('card.subtaskChildrenCount', { count: 2 }, 'zh'), '2 子任务')
    assert.equal(t('card.subtaskChildrenCount', { count: 2 }, 'en'), '2 sub')
    assert.equal(t('resume.modalTitle', undefined, 'zh'), '切换模型继续')
    assert.equal(t('resume.modalTitle', undefined, 'en'), 'Switch model & continue')
  })

  test('defaults to English (en), normalizes variants, interpolates params, and localizes legacy sentinels', () => {
    assert.equal(DEFAULT_LOCALE, 'en')
    assert.deepEqual(SUPPORTED_LOCALES, ['en', 'zh'])
    assert.equal(getLocale(), 'en')

    assert.equal(normalizeLocale(undefined), 'en')
    assert.equal(normalizeLocale(''), 'en')
    assert.equal(normalizeLocale('en-US'), 'en')
    assert.equal(normalizeLocale('fr'), 'en')
    assert.equal(normalizeLocale('zh'), 'zh')
    assert.equal(normalizeLocale('zh-CN'), 'zh')
    assert.equal(normalizeLocale('ZH-HANS'), 'zh')

    assert.equal(toggleLocale('en'), 'zh')
    assert.equal(toggleLocale('zh'), 'en')
    assert.equal(htmlLangForLocale('en'), 'en')
    assert.equal(htmlLangForLocale('zh'), 'zh-CN')

    assert.equal(t('panel.review.subbar.pending', { count: 4 }, 'en'), '4 pending')
    assert.equal(t('panel.review.subbar.pending', { count: 4 }, 'zh'), '共 4 条待处理')

    // Legacy Chinese sentinel titles/workspaces localize dynamically in English without mutating stored data
    assert.equal(localizeSentinelText('主聊天', 'en'), 'Home Chat')
    assert.equal(localizeSentinelText('Home Chat', 'zh'), '主聊天')
    assert.equal(localizeSentinelText('未分组项目', 'en'), 'Ungrouped Project')
    assert.equal(localizeSentinelText('未分组工作区', 'en'), 'Ungrouped Workspace')
    assert.equal(localizeSentinelText('历史回合', 'en'), 'Past Turn')
    assert.equal(localizeSentinelText('独立会话', 'en'), 'Standalone Session')
    assert.equal(localizeSentinelText('custom-repo', 'en'), 'custom-repo')

    // Interruption & calendar helpers
    for (const kind of ['quota', 'network', 'cancelled', 'failed', 'stalled'] as const) {
      assertNoRawKeyLeak(interruptionLabel(kind, 'en'), `interruption.en.${kind}`)
      assertNoRawKeyLeak(interruptionLabel(kind, 'zh'), `interruption.zh.${kind}`)
      assert.notEqual(interruptionLabel(kind, 'en'), interruptionLabel(kind, 'zh'))
    }
    assert.equal(weekdayLabel(0, 'en'), 'Sun')
    assert.equal(weekdayLabel(0, 'zh'), '周日')
    assert.equal(monthShortLabel(12, 'en'), 'Dec')
    assert.equal(monthShortLabel(12, 'zh'), '12月')
  })

  test('HTML templates reference only valid dictionary keys and default to English', () => {
    const attrRe = /data-i18n(?:-(?:placeholder|title|aria-label))?="([^"]+)"/g
    for (const htmlFile of ['panel.html', 'hub.html']) {
      const content = readFileSync(path.join(SRC_DIR, 'ui', htmlFile), 'utf8')
      assert.ok(content.includes('<html lang="en">'), `${htmlFile} must default to <html lang="en">`)

      const referencedKeys: string[] = []
      let m: RegExpExecArray | null
      while ((m = attrRe.exec(content))) {
        referencedKeys.push(m[1])
      }
      assert.ok(referencedKeys.length > 0, `${htmlFile} must declare data-i18n bindings`)
      for (const key of referencedKeys) {
        assert.ok(isMessageKey(key), `${htmlFile} references unknown i18n key: "${key}"`)
        assert.ok(Object.prototype.hasOwnProperty.call(DICTIONARIES.zh, key))
      }
    }
  })

  test('orca-plugin.json defaults to English storefront copy, exposes language setting (default en), and keeps valid semver version', () => {
    const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8')) as {
      version: string
      description: string
      contributes: {
        settings: Array<{
          key: string
          default?: unknown
          enum?: string[]
          enumLabels?: string[]
          title?: string
          description?: string
        }>
        commands: Array<{ id: string; title: string }>
        statusBarItems: Array<{ id: string; text: string; tooltip: string }>
      }
    }

    assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'plugin version must be valid semver')
    assert.equal(/[\u4e00-\u9fff]/.test(manifest.description), false, 'manifest description must default to English')

    const langSetting = manifest.contributes.settings.find((s) => s.key === 'language')
    assert.ok(langSetting, 'orca-plugin.json must declare a language setting')
    assert.equal(langSetting.default, 'en')
    assert.deepEqual(langSetting.enum, ['en', 'zh'])
    assert.equal(/[\u4e00-\u9fff]/.test(langSetting.title || ''), false)

    for (const cmd of manifest.contributes.commands) {
      assert.equal(/[\u4e00-\u9fff]/.test(cmd.title), false, `command ${cmd.id} title must default to English`)
    }
    for (const item of manifest.contributes.statusBarItems) {
      assert.equal(/[\u4e00-\u9fff]/.test(item.text), false, `statusBar ${item.id} text must default to English`)
      assert.equal(/[\u4e00-\u9fff]/.test(item.tooltip), false, `statusBar ${item.id} tooltip must default to English`)
    }
  })
})

describe('i18n bilingual rendering gates (en & zh, zero raw-key leaks)', () => {
  test('Panel cards, time prefixes, retitling skeleton, and action rows render cleanly in both English and Chinese', () => {
    const now = new Date('2026-12-12T18:55:00').getTime()
    const ts = now - 5 * 60_000

    // Relative time & duration
    assert.equal(formatRelativeTime(now - 5_000, now, 'en'), 'just now')
    assert.equal(formatRelativeTime(now - 5_000, now, 'zh'), '刚刚')
    assert.equal(formatRelativeTime(now - 3 * 60_000, now, 'en'), '3m ago')
    assert.equal(formatRelativeTime(now - 3 * 60_000, now, 'zh'), '3分钟前')
    assert.equal(formatDuration(now - 3 * 60_000, now, 'en'), '3m')
    assert.equal(formatDuration(now - 3 * 60_000, now, 'zh'), '3分钟')

    // Dynamic time prefix + retitling skeleton preserves time prefix in both languages
    assert.equal(formatDynamicTimePrefix(ts, now, 'en'), 'Today 18:50')
    assert.equal(formatDynamicTimePrefix(ts, now, 'zh'), '今天 18:50')

    const smartEn = renderSmartTitleHtml('Deploy pipeline check', ts, { now, locale: 'en' })
    const smartZh = renderSmartTitleHtml('部署流水线检查', ts, { now, locale: 'zh' })
    assert.ok(smartEn.includes('<span class="title-time">Today 18:50</span>'))
    assert.ok(smartZh.includes('<span class="title-time">今天 18:50</span>'))

    const retitleEn = renderRetitlingTitleHtml('主聊天', ts, { now, locale: 'en' })
    const retitleZh = renderRetitlingTitleHtml('主聊天', ts, { now, locale: 'zh' })
    assert.equal(
      retitleEn,
      '<span class="title-time">Today 18:50</span><span class="title-skeleton" role="status" aria-label="Generating title"></span>'
    )
    assert.equal(
      retitleZh,
      '<span class="title-time">今天 18:50</span><span class="title-skeleton" role="status" aria-label="正在提炼标题"></span>'
    )

    // Action rows & badges
    for (const locale of ['en', 'zh'] as const) {
      setLocale(locale)
      const reviewRow = renderReviewCardActionRow(
        { id: 'c1', needsDecision: false },
        { isCurrent: false, busy: false, hasPendingQuestions: false, hasInterruption: false }
      )
      const needsYouFooter = renderNeedsYouCardFooter('item:1', { busy: false })
      const snoozedRow = renderSnoozedCardActionRow({ id: 'c2' }, { busy: false })
      const doneHead = renderDoneHeaderActions({ id: 'c3', isTurnSnapshot: false }, { busy: false })
      const mdHtml = renderSimpleMarkdown('- Option A (recommended)', locale)
      const toolLbl = formatExecutingToolLabel('run_command', locale)

      for (const html of [reviewRow, needsYouFooter, snoozedRow, doneHead, mdHtml, toolLbl]) {
        assertNoRawKeyLeak(html, `panel.${locale}`)
      }
      if (locale === 'en') {
        assert.equal(reviewRow.includes('data-action="mark-read"'), false)
        assert.equal(reviewRow.includes('>Read</button>'), false)
        assert.ok(reviewRow.includes('>✓ Done</button>'))
        assert.ok(reviewRow.includes('title="Mark as completed and move to Done (does not stop background tasks)"'))
        assert.ok(reviewRow.includes('aria-label="Mark as completed and move to Done (does not stop background tasks)"'))
        assert.ok(reviewRow.includes('data-reply-input="c1"'))
        assert.ok(reviewRow.includes('data-reply-direct="1"'))
        assert.ok(reviewRow.includes('Send a follow-up or instruction…'))
        assert.ok(reviewRow.includes('data-hover-tooltip="⌘/Ctrl + Enter to send"'))
        assert.equal(reviewRow.includes('reply-shortcut-hint'), false)
        assert.ok(reviewRow.includes('>Send</button>'))
        assert.equal(reviewRow.includes('data-action="quote"'), false)
        assert.ok(reviewRow.includes('reply-snooze-btn'))
        assert.ok(reviewRow.includes('Snooze'))
        assert.equal(reviewRow.includes('data-action="open-reply"'), false)
        assert.equal(reviewRow.includes('data-action="close-reply"'), false)
        assert.ok(needsYouFooter.includes('Custom Reply'))
        assert.ok(needsYouFooter.includes('Mark Done'))
        assert.equal(needsYouFooter.includes('Mark read'), false)
        assert.ok(snoozedRow.includes('Wake'))
        assert.ok(snoozedRow.includes('Mark Done'))
        assert.ok(doneHead.includes('Move to Pending'))
        assert.ok(doneHead.includes('Archive'))
        assert.ok(mdHtml.includes('Recommended'))
        assert.equal(toolLbl, 'Running · Shell')
      } else {
        assert.equal(reviewRow.includes('data-action="mark-read"'), false)
        assert.equal(reviewRow.includes('>已读</button>'), false)
        assert.ok(reviewRow.includes('>✓ 已完成</button>'))
        assert.ok(reviewRow.includes('title="明确标记为已完成并移入「已完成」（不会终止后台进行中的任务）"'))
        assert.ok(reviewRow.includes('aria-label="明确标记为已完成并移入「已完成」（不会终止后台进行中的任务）"'))
        assert.ok(reviewRow.includes('data-reply-input="c1"'))
        assert.ok(reviewRow.includes('data-reply-direct="1"'))
        assert.ok(reviewRow.includes('直接向该对话发送追问或指令…'))
        assert.ok(reviewRow.includes('data-hover-tooltip="⌘/Ctrl + Enter 发送"'))
        assert.equal(reviewRow.includes('reply-shortcut-hint'), false)
        assert.ok(reviewRow.includes('>发送</button>'))
        assert.equal(reviewRow.includes('data-action="quote"'), false)
        assert.ok(reviewRow.includes('reply-snooze-btn'))
        assert.ok(reviewRow.includes('暂缓'))
        assert.equal(reviewRow.includes('data-action="open-reply"'), false)
        assert.equal(reviewRow.includes('data-action="close-reply"'), false)
        assert.ok(needsYouFooter.includes('自定义回复'))
        assert.ok(needsYouFooter.includes('标记完成'))
        assert.equal(needsYouFooter.includes('已读'), false)
        assert.ok(snoozedRow.includes('唤醒'))
        assert.ok(snoozedRow.includes('标记为已完成'))
        assert.ok(doneHead.includes('移回待处理'))
        assert.ok(doneHead.includes('归档'))
        assert.ok(mdHtml.includes('推荐'))
        assert.equal(toolLbl, '执行中 · 命令')
      }
    }
  })

  test('Unread vs Needs-you blocking copy hierarchy is consistent across en & zh (tabs, subbar, floating pill, status bar, badges)', () => {
    // 1. Tab, subbar summary, floating new-above pill, batch actions, Hub stat, empty states
    assert.equal(t('panel.tab.review', undefined, 'zh'), '待处理')
    assert.equal(t('panel.tab.review', undefined, 'en'), 'Pending')
    assert.equal(t('panel.tab.working', undefined, 'zh'), '进行中')
    assert.equal(t('panel.tab.working', undefined, 'en'), 'Running')
    assert.equal(t('panel.review.subbar.pending', { count: 3 }, 'zh'), '共 3 条待处理')
    assert.equal(t('panel.review.subbar.pending', { count: 3 }, 'en'), '3 pending')
    assert.equal(t('panel.review.newAboveBanner', { count: 2 }, 'zh'), '↑ 新增 2 条未读')
    assert.equal(t('panel.review.newAboveBanner', { count: 2 }, 'en'), '↑ 2 new unread')
    assert.equal(t('panel.review.subbar.clearNonBlocking', { count: 5 }, 'zh'), '✓ 全部完成 (5)')
    assert.equal(t('panel.review.subbar.clearNonBlocking', { count: 5 }, 'en'), '✓ Done all (5)')
    assert.equal(t('hub.stat.review', undefined, 'zh'), '未读')
    assert.equal(t('hub.stat.review', undefined, 'en'), 'Unread')
    assert.equal(t('panel.review.empty.review.title', undefined, 'zh'), '当前没有待处理事项')
    assert.equal(t('panel.review.empty.review.title', undefined, 'en'), 'No pending items')

    // 2. Status bar text & tooltips distinguish pending items from blocking decisions
    assert.equal(t('worker.status.reviewWorking', { review: 2, working: 1 }, 'zh'), '待处理 2 / 进行中 1')
    assert.equal(t('worker.status.reviewWorking', { review: 2, working: 1 }, 'en'), 'Pending 2 / Running 1')
    assert.equal(t('worker.status.reviewOnly', { review: 2 }, 'zh'), '待处理 2')
    assert.equal(t('worker.status.reviewOnly', { review: 2 }, 'en'), 'Pending 2')
    assert.ok(t('worker.status.tooltipDecision', { decisions: 1, review: 3 }, 'zh').includes('待决策'))
    assert.ok(t('worker.status.tooltipDecision', { decisions: 1, review: 3 }, 'zh').includes('待处理'))
    assert.ok(t('worker.status.tooltipDecision', { decisions: 1, review: 3 }, 'en').includes('need decision'))
    assert.ok(t('worker.status.tooltipDecision', { decisions: 1, review: 3 }, 'en').includes('pending'))

    // 3. Blocking decision badges & submit actions stay distinct from read/complete copy
    assert.equal(t('card.badge.needsYou', undefined, 'zh'), '待决策')
    assert.equal(t('card.badge.needsDecision', undefined, 'zh'), '待决策')
    assert.equal(t('card.badge.needsYou', undefined, 'en'), 'Needs you')
    assert.equal(t('card.badge.needsDecision', undefined, 'en'), 'Needs decision')
    assert.equal(t('card.action.markUnread', undefined, 'zh'), '标记为未读')
    assert.equal(t('card.action.markUnread', undefined, 'en'), 'Mark as unread')
    assert.equal(t('card.action.complete', undefined, 'zh'), '✓ 已完成')
    assert.equal(t('card.action.complete', undefined, 'en'), '✓ Done')
    assert.equal(t('card.action.completeShort', undefined, 'zh'), '✓ 完成')
    assert.equal(t('card.action.completeShort', undefined, 'en'), '✓ Done')
    assert.equal(t('question.submitSingle', undefined, 'zh'), '确认拍板')
    assert.equal(t('question.submitSingle', undefined, 'en'), 'Confirm Decision')
    assert.equal(t('card.decisionSubmit', undefined, 'zh'), '提交拍板')
    assert.equal(t('card.decisionSubmit', undefined, 'en'), 'Submit')
  })

  test('Needs-you custom "Other" / "其他" option and resume switcher render accurately in en and zh', () => {
    const q: NeedsYouQuestion = {
      prompt: 'Choose release strategy',
      options: [{ label: 'Ship now' }, { label: 'Wait' }],
      multi: true
    }

    for (const locale of ['en', 'zh'] as const) {
      const store: QuestionDraftStore = new Map()
      selectPresetOption(store, 'item:9', q, 0, 0)
      toggleOtherOption(store, 'item:9', q, 0)
      updateOtherText(store, 'item:9', q, 0, 'canary first')

      const collapsed = buildOtherRowView({ otherSelected: false, otherText: 'canary first' }, locale)
      const payload = buildCardQuestionAnswerPayload(store, 'item:9', [q], locale)
      const submitLbl = formatCardSubmitLabel(
        { optionQuestionCount: 1, answeredCount: 1 },
        1,
        false,
        locale
      )
      assert.equal(payload.ok, true)
      assertNoRawKeyLeak(collapsed.label, `other.collapsed.${locale}`)
      assertNoRawKeyLeak(submitLbl, `other.submit.${locale}`)
      if (locale === 'en') {
        assert.equal(collapsed.label, 'Other: canary first')
        assert.equal(submitLbl, 'Confirm Decision')
        if (payload.ok) assert.equal(payload.answer, 'Ship now; Other: canary first')
      } else {
        assert.equal(collapsed.label, '其他：canary first')
        assert.equal(submitLbl, '确认拍板')
        if (payload.ok) assert.equal(payload.answer, 'Ship now；其他：canary first')
      }
    }

    // Resume switcher + native hint + handoff line
    const now = Date.UTC(2026, 11, 12, 10, 0, 0)
    const opts = {
      ok: true,
      route: 'relay' as const,
      currentAgent: 'antigravity',
      recommendedAgent: 'claude',
      prefs: { byAgent: {} },
      agents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          isCurrent: true,
          models: [{ id: 'm1', label: 'M1', efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high', isDefault: true }],
          quota: { status: 'ok' as const, usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: now + 3_600_000, exhausted: true }
        },
        {
          id: 'claude',
          name: 'Claude',
          isCurrent: false,
          models: [
            {
              id: 'sonnet',
              label: 'Sonnet',
              efforts: [
                { value: 'low', label: 'Low' },
                { value: 'high', label: 'High' }
              ],
              defaultEffort: 'high',
              isDefault: true
            }
          ],
          quota: { status: 'ok' as const, usedPercent: 20, sessionPercent: 20, weeklyPercent: null, resetsAt: null, exhausted: false }
        }
      ]
    }
    const st = applyOptions(createSwitcherState('chat:r1'), opts)
    const card: Pick<ReviewCard, 'id' | 'resumeSwitch' | 'interruption' | 'handoff'> = {
      id: 'chat:r1',
      resumeSwitch: 'native',
      interruption: { kind: 'quota', label: 'Quota limit' },
      handoff: { toAgent: 'claude', toAgentLabel: 'Claude', modelLabel: 'Sonnet', route: 'handoff', coordinator: 'Atlas', at: now }
    }

    for (const locale of ['en', 'zh'] as const) {
      const splitHtml = renderSplitResume({ id: 'chat:r1', resumeSwitch: 'relay' }, { busy: false, resuming: false, open: false, locale })
      const switcherHtml = renderSwitcher(st, now, locale)
      const hintHtml = renderNativeSwitchHint(card, locale)
      const handoffHtml = renderHandoffLine(card, locale)
      const locateText = formatTurnLocateFallback(now, 'sample query', locale)

      for (const out of [splitHtml, switcherHtml, hintHtml, handoffHtml, locateText]) {
        assertNoRawKeyLeak(out, `resume.${locale}`)
      }
      if (locale === 'en') {
        assert.ok(splitHtml.includes('Continue'))
        assert.ok(switcherHtml.includes('Search models and Agents…'))
        assert.ok(handoffHtml.includes('Asked Atlas to continue'))
      } else {
        assert.ok(splitHtml.includes('继续'))
        assert.ok(switcherHtml.includes('搜索模型和 Agent…'))
        assert.ok(handoffHtml.includes('已请 Atlas 用'))
      }
    }
  })

  test('Hub Command Room & Worklog AI Summary render bilingually without raw keys', () => {
    const now = new Date('2026-12-12T15:00:00').getTime()
    const live: LiveSession = {
      id: 'chat-hub-1',
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'wt-1',
      workspace: 'feat-i18n',
      repo: 'board-pro',
      paneKey: 'p-1',
      title: 'Add bilingual support',
      lastAssistantMessage: 'All tests passing.',
      updatedAt: now - 30 * 60_000
    }
    const store = recordSessionToWorklog(emptyWorklogStore(), live, 'completed', now).store
    const entries = Object.values(store.entries)

    const liveFacts = buildCollectedWorldFacts({ capturedAt: now, partialSnapshot: false, sessions: [live] })
    const liveModel = deriveBoardModel(
      collectedFactsToRawWorldSnapshot(liveFacts, { liveSessions: [live], capturedAt: now }),
      createEmptyLedger(true),
      undefined,
      now
    ).model

    for (const locale of ['en', 'zh'] as const) {
      const room = buildCommandRoomSnapshot({
        bots: [],
        model: liveModel,
        now,
        locale
      })
      const summary = buildWorklogSummary(entries, { range: '24h', now, locale })
      const md = renderWorklogMarkdown(entries, { date: '2026-12-12', now, locale })
      const heading = formatDayHeading('2026-12-12', now, locale)

      const joined = [JSON.stringify(room), summary.markdown, summary.statechart.mermaid, md, heading].join('\n')
      assertNoRawKeyLeak(joined, `hub.${locale}`)

      if (locale === 'en') {
        assert.ok(summary.markdown.includes('| Project | Status | Item |'))
        assert.ok(md.includes('# Worklog'))
        assert.ok(heading.startsWith('Today'))
      } else {
        assert.ok(summary.markdown.includes('| 项目 | 状态 | 核心事项 |'))
        assert.ok(md.includes('# 工作日志'))
        assert.ok(heading.startsWith('今天'))
      }
    }
  })
})

describe('i18n end-to-end persistence & live synchronization (Worker + Panel invariants)', () => {
  test('Worker defaults to en, switches to zh via settings.setLanguage, syncs statusBar & broadcasts, and persists across restart', async () => {
    const now = Date.now()
    const sessions: LiveSession[] = [
      {
        id: 'sess-lang-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-main',
        workspace: 'main',
        repo: 'demo-repo',
        paneKey: 'pane-1',
        title: 'Finish release checklist',
        lastAssistantMessage: 'Ready for review.',
        updatedAt: now
      },
      {
        id: 'sess-lang-2',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        worktreeId: 'wt-main',
        workspace: 'main',
        repo: 'demo-repo',
        paneKey: 'pane-2',
        title: 'Run integration checks',
        lastAssistantMessage: '',
        updatedAt: now
      }
    ]
    const cliStub: OrcaCliAdapter = {
      listSessionsWithMeta: async () => {
        const nowMs = Date.now()
        return {
          sessions,
          partialSnapshot: false,
          capturedAt: nowMs,
          facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions })
        }
      },
      listNeedsYouItems: async () => [],
      answerNeedsYouItem: async () => ({ ok: true }),
      focusSession: async () => ({ ok: true }),
      focusBotChat: async () => ({ ok: true }),
      focusNativeChatTab: async () => ({ ok: true }),
      sendReply: async () => ({ ok: true }),
      readLatestReply: async () => ({ ok: true, text: 'Ready for review.' })
    }

    workerModule.__setCliAdapterForTests(cliStub)
    const host1 = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
    const worker1 = await mountWorker(workerModule, { host: host1 })

    // 1. First boot defaults to English
    const bootSnap = await worker1.request('board.get', { refresh: true })
    assert.equal(bootSnap.settings.language, 'en')
    assert.equal(getLocale(), 'en')
    const statusBoot = host1.callsOf('statusBar.update')
    assert.equal((statusBoot[statusBoot.length - 1] as { text?: string } | undefined)?.text, 'Pending 1 / Running 1')

    // 2. Switch to Chinese via RPC -> persists to storage, pushes language.changed + board.changed, updates statusBar
    const switchedZh = await worker1.request('settings.setLanguage', { language: 'zh' })
    assert.equal(switchedZh.ok, true)
    assert.equal(switchedZh.language, 'zh')
    assert.equal(getLocale(), 'zh')
    assert.equal(host1.data().storage[LANGUAGE_STORAGE_KEY], 'zh')

    const statusZh = host1.callsOf('statusBar.update')
    assert.equal((statusZh[statusZh.length - 1] as { text?: string } | undefined)?.text, '待处理 1 / 进行中 1')

    assert.ok(
      worker1.posts.some((p) => p.event === 'language.changed' && (p.payload as { language?: string })?.language === 'zh'),
      'worker must broadcast language.changed to panels'
    )

    // Snapshot saved in storage survives restart
    const persistedStorage = JSON.parse(JSON.stringify(host1.data().storage)) as NonNullable<
      Parameters<typeof mockHost>[0]
    >['storage']
    await worker1.deactivate()

    // 3. Simulate restart with persisted storage (reset in-memory locale back to en before boot)
    setLocale('en')
    workerModule.__setCliAdapterForTests(cliStub)
    const host2 = mockHost({
      settings: { seedExistingDoneOnFirstRun: false },
      storage: persistedStorage
    })
    const worker2 = await mountWorker(workerModule, { host: host2 })
    const rebootSnap = await worker2.request('board.get', { refresh: true })
    assert.equal(rebootSnap.settings.language, 'zh')
    assert.equal(getLocale(), 'zh')
    const statusReboot = host2.callsOf('statusBar.update')
    assert.equal((statusReboot[statusReboot.length - 1] as { text?: string } | undefined)?.text, '待处理 1 / 进行中 1')

    // 4. Switch back to English cleanly
    const switchedEn = await worker2.request('settings.setLanguage', { language: 'en' })
    assert.equal(switchedEn.ok, true)
    assert.equal(switchedEn.language, 'en')
    assert.equal(host2.data().storage[LANGUAGE_STORAGE_KEY], 'en')
    const statusBackEn = host2.callsOf('statusBar.update')
    assert.equal((statusBackEn[statusBackEn.length - 1] as { text?: string } | undefined)?.text, 'Pending 1 / Running 1')

    assert.deepEqual(worker1.refusals, [])
    assert.deepEqual(worker2.refusals, [])
    await worker2.deactivate()
  })

  test('Panel & Hub language switchers update immediately without triggering disruptive toasts', () => {
    const panelSrc = readFileSync(path.join(SRC_DIR, 'ui', 'panel.ts'), 'utf8')
    const hubSrc = readFileSync(path.join(SRC_DIR, 'ui', 'hub.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(SRC_DIR, 'ui', 'app.css'), 'utf8')

    // Panel binds #lang-btn with silent switch (no pushToast) + persistence + live sync
    const langClickStart = panelSrc.indexOf("langBtn?.addEventListener('click'")
    assert.ok(langClickStart >= 0, 'panel.ts must bind #lang-btn click handler')
    const langClickEnd = panelSrc.indexOf('})', langClickStart)
    const langClickBlock = panelSrc.slice(langClickStart, langClickEnd)
    assert.ok(langClickBlock.includes('toggleLocale('))
    assert.ok(langClickBlock.includes('applyLocale(next, true)'))
    assert.ok(langClickBlock.includes('LANGUAGE_STORAGE_KEY'))
    assert.ok(langClickBlock.includes("'settings.setLanguage'"))
    assert.equal(langClickBlock.includes('pushToast('), false, 'switching language must NOT display a bottom toast')
    assert.ok(panelSrc.includes("'language.changed'"))

    // Hub binds #hub-lang-btn with silent switch + live sync
    const hubClickStart = hubSrc.indexOf("hubLangBtn?.addEventListener('click'")
    assert.ok(hubClickStart >= 0, 'hub.ts must bind #hub-lang-btn click handler')
    const hubClickBlock = hubSrc.slice(hubClickStart, hubSrc.indexOf('})', hubClickStart))
    assert.ok(hubClickBlock.includes("'settings.setLanguage'"))
    assert.equal(hubClickBlock.includes('pushToast('), false, 'Hub language switch must NOT display a toast')
    assert.ok(hubSrc.includes("'language.changed'"))

    // Narrow sidebar layout safety: topbar, tabs, and lang-btn prevent wrapping
    assert.ok(cssSrc.includes('.lang-btn {'))
    assert.ok(cssSrc.includes('white-space: nowrap;'))
  })
})
