// Zero-dependency typed i18n runtime for Board Pro (default: English `en`, switchable to `zh`).
import type { InterruptionKind } from '../protocol'
import { en, type MessageKey } from './en'
import { zh } from './zh'

export type Locale = 'en' | 'zh'
export type { MessageKey }
export type MessageParams = Record<string, string | number>

export const DEFAULT_LOCALE: Locale = 'en'
export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'zh'] as const
export const LANGUAGE_STORAGE_KEY = 'board-language-v1'

export const DICTIONARIES: Readonly<Record<Locale, Readonly<Record<MessageKey, string>>>> = {
  en,
  zh
}

let currentLocale: Locale = DEFAULT_LOCALE

export function normalizeLocale(raw: unknown): Locale {
  if (typeof raw !== 'string') return DEFAULT_LOCALE
  const clean = raw.trim().toLowerCase()
  if (clean === 'zh' || clean.startsWith('zh-')) return 'zh'
  return 'en'
}

export function getLocale(): Locale {
  return currentLocale
}

export function setLocale(locale: Locale): Locale {
  currentLocale = normalizeLocale(locale)
  return currentLocale
}

export function toggleLocale(locale: Locale = currentLocale): Locale {
  return locale === 'en' ? 'zh' : 'en'
}

export function htmlLangForLocale(locale: Locale = currentLocale): string {
  return locale === 'zh' ? 'zh-CN' : 'en'
}

/**
 * Translates a typed dictionary key with `{param}` interpolation.
 * Falls back to the English dictionary if any runtime lookup misses so raw keys can never leak.
 */
export function t(key: MessageKey, params?: MessageParams, locale: Locale = currentLocale): string {
  const dict = DICTIONARIES[locale] ?? DICTIONARIES.en
  const template = dict[key] ?? DICTIONARIES.en[key] ?? ''
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const val = params[name]
    return val === undefined ? match : String(val)
  })
}

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function weekdayLabel(dayIndex: number, locale: Locale = currentLocale): string {
  const arr = locale === 'zh' ? WEEKDAYS_ZH : WEEKDAYS_EN
  return arr[dayIndex] ?? ''
}

export function monthShortLabel(monthOneBased: number, locale: Locale = currentLocale): string {
  if (locale === 'zh') return `${monthOneBased}月`
  return MONTHS_EN[monthOneBased - 1] ?? String(monthOneBased)
}

export function interruptionLabel(kind: InterruptionKind, locale: Locale = currentLocale): string {
  switch (kind) {
    case 'quota':
      return t('interruption.quota', undefined, locale)
    case 'network':
      return t('interruption.network', undefined, locale)
    case 'cancelled':
      return t('interruption.cancelled', undefined, locale)
    case 'failed':
      return t('interruption.failed', undefined, locale)
    case 'stalled':
      return t('interruption.stalled', undefined, locale)
  }
}

/** Localizes legacy/sentinel stored placeholder titles or workspace names for display without mutating storage. */
export function localizeSentinelText(raw: string | null | undefined, locale: Locale = currentLocale): string {
  const clean = (raw || '').trim()
  if (!clean) return ''
  switch (clean) {
    case '主聊天':
    case 'Home Chat':
      return t('common.homeChat', undefined, locale)
    case '未命名对话':
    case 'Untitled Chat':
      return t('common.untitledChat', undefined, locale)
    case '历史回合':
    case 'Past Turn':
      return t('common.pastTurn', undefined, locale)
    case '未分组工作区':
    case 'Ungrouped Workspace':
      return t('common.ungroupedWorkspace', undefined, locale)
    case '未分组项目':
    case 'Ungrouped Project':
      return t('common.ungroupedProject', undefined, locale)
    case '独立会话':
    case 'Standalone Session':
      return t('common.standaloneSession', undefined, locale)
    case '待办事项':
      return t('common.todoProjectFallback', undefined, locale)
    case '未命名任务':
    case 'Untitled Task':
      return t('common.unnamedTask', undefined, locale)
    default:
      return clean
  }
}

export function isMessageKey(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(en, key)
}

/**
 * Applies translations to static HTML elements annotated with `data-i18n`, `data-i18n-placeholder`,
 * `data-i18n-title`, and `data-i18n-aria-label`, plus `<html lang>`.
 */
export function applyStaticI18n(doc: Document, locale: Locale = currentLocale, titleKey?: MessageKey): void {
  if (doc.documentElement) {
    doc.documentElement.lang = htmlLangForLocale(locale)
  }
  if (titleKey) {
    doc.title = t(titleKey, undefined, locale)
  }
  doc.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n
    if (key && isMessageKey(key)) {
      el.textContent = t(key, undefined, locale)
    }
  })
  doc.querySelectorAll<HTMLElement>('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder
    if (key && isMessageKey(key)) {
      el.setAttribute('placeholder', t(key, undefined, locale))
    }
  })
  doc.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle
    if (key && isMessageKey(key)) {
      el.setAttribute('title', t(key, undefined, locale))
    }
  })
  doc.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach((el) => {
    const key = el.dataset.i18nAriaLabel
    if (key && isMessageKey(key)) {
      el.setAttribute('aria-label', t(key, undefined, locale))
    }
  })
}
