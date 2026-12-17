// Single source of truth for「额度 / 用量上限」类失败文案识别（Antigravity / Claude / Codex / Gemini / 其他 Agent）。
// Pure + dependency-free: orcaCli 的中断分类与面板里「切换额度并继续」按钮都只通过这里判断，UI 内不再散落正则。
//
// 范围边界：只收「账号/套餐额度、用量上限、限流 429、资源耗尽」；
// 「服务过载 / 容量不足 / 网络抖动」（overloaded、at capacity、503）属于瞬时故障，不是换额度能解决的，刻意不收。

import { interruptionLabel, type Locale } from './i18n/index'
import type { SessionInterruption } from './protocol'

export interface QuotaErrorPattern {
  /** Stable id for tests / debugging. */
  id: string
  re: RegExp
  /** Strong patterns are unambiguous system messages — they still count even when the turn outcome says `success`. */
  strong?: boolean
}

// Words allowed between "hit/reached/exceeded <its|your|the…>" and "limit" so "reached the file size limit" never matches.
const LIMIT_QUALIFIER =
  '(?:usage|rate|message|messages|token|tokens|request|requests|daily|weekly|monthly|hourly|session|plan|free|credit|credits|api|spending|billing|quota|\\d+[- ]?hour|five[- ]hour|5[- ]?hour|opus|sonnet|premium|chat)'

export const QUOTA_ERROR_PATTERNS: readonly QuotaErrorPattern[] = [
  // Antigravity / Gemini CLI style
  { id: 'individual-quota', re: /individual quota (?:reached|exceeded|exhausted)/i, strong: true },
  { id: 'exhausted-capacity', re: /exhausted your (?:capacity|quota)/i, strong: true },
  { id: 'quota-will-reset', re: /\bquota (?:will )?(?:reset|refresh)/i },
  // Generic "quota …"
  { id: 'quota-exceeded', re: /\bquota[_ ](?:exceeded|exhausted|reached|limit)|exceeded (?:your |the )?(?:current )?quota|out of quota|no (?:remaining |more )?quota/i, strong: true },
  { id: 'insufficient-quota', re: /insufficient[_ ]quota/i, strong: true },
  // "<Agent> hit its usage limit." / "You've reached your 5-hour limit" / "hit the rate limit"
  {
    id: 'hit-limit',
    re: new RegExp(`\\b(?:hit|reached|exceeded|used up|exhausted)\\s+(?:its|your|the|their|this|my)\\s+(?:${LIMIT_QUALIFIER}[ -]){1,3}limits?\\b|\\b(?:hit|reached|exceeded)\\s+(?:its|your|the|their|this|my)\\s+limits?\\b`, 'i'),
    strong: true
  },
  { id: 'usage-limit', re: /\busage[ _-]limits?(?![a-z])/i },
  { id: 'limit-reached', re: new RegExp(`\\b${LIMIT_QUALIFIER}[ -]limits?\\s+(?:reached|exceeded|hit)\\b|limit will reset`, 'i') },
  // Rate limiting (HTTP 429 etc.). `\b` after "limit" keeps "rate limiter" (code talk) out.
  { id: 'rate-limit', re: /\brate[_ -]?limit(?:ed|[_ -]?exceeded|\s+(?:exceeded|reached|hit))?(?![a-z])/i },
  { id: 'rate-limit-exceeded', re: /rate[_ -]?limit(?:ed)?[_ -]?exceeded/i, strong: true },
  { id: 'too-many-requests', re: /too many requests/i },
  { id: 'http-429', re: /\b(?:http|status(?: code)?|error(?: code)?|code)[\s:=]*429\b|\b429\b[^\n]{0,40}(?:rate|quota|limit|too many)/i },
  // Billing-gated HTTP 403 payloads that include a pricingUrl (e.g. qoder-cn)
  {
    id: 'http-403-pricing-url',
    re: /\b403\b[\s\S]{0,160}["']?pricingUrl["']?\s*[:=]|["']?pricingUrl["']?\s*[:=][\s\S]{0,160}\b403\b/i,
    strong: true
  },
  // gRPC / Google API
  { id: 'resource-exhausted', re: /resource[_ ]exhausted/i, strong: true },
  // Credits / billing
  { id: 'billing-hard-limit', re: /billing hard limit|exceeded your current quota/i, strong: true },
  { id: 'credits-out', re: /(?:out of|no(?:\s+remaining)?|insufficient|ran out of|run out of)\s+(?:credits?|tokens|usage|balance|funds)\b|(?:credits?(?:\s+balance)?|balance)\s+(?:is\s+|are\s+)?(?:exhausted|depleted|too low)/i },
  // Chinese
  { id: 'zh-quota', re: /(?:配额|额度|用量|余额)(?:已)?(?:用尽|耗尽|用完|不足|超限|超出|达到上限|已达上限)|超出(?:用量|使用)?(?:限制|限额)|速率限制|请求(?:过于|太)频繁|达到(?:使用|用量)?上限/ }
]

/** True when `text` reads like a usage-limit / quota / rate-limit failure of any Agent or model provider. */
export function isQuotaErrorText(text: string | null | undefined): boolean {
  const s = (text || '').trim()
  if (!s) return false
  return QUOTA_ERROR_PATTERNS.some((p) => p.re.test(s))
}

/** Subset that is unambiguous enough to count even when the turn finished with outcome `success`. */
export function isStrongQuotaErrorText(text: string | null | undefined): boolean {
  const s = (text || '').trim()
  if (!s) return false
  return QUOTA_ERROR_PATTERNS.some((p) => p.strong === true && p.re.test(s))
}

/** Which pattern ids matched (diagnostics / tests). */
export function matchQuotaPatterns(text: string | null | undefined): string[] {
  const s = (text || '').trim()
  return s ? QUOTA_ERROR_PATTERNS.filter((p) => p.re.test(s)).map((p) => p.id) : []
}

/**
 * Card-level check for the「切换额度并继续」button: trusts the stored classification, and also re-checks the detail text
 * so older cards classified as `failed` before the matcher was widened still get the button.
 */
export function isQuotaFailure(
  interruption: { kind?: string; detail?: string | null } | null | undefined
): boolean {
  if (!interruption) return false
  if (interruption.kind === 'quota') return true
  if (interruption.kind === 'failed' || interruption.kind === 'stalled') return isQuotaErrorText(interruption.detail)
  return false
}

/**
 * Reclassifies persisted `failed` / `stalled` interruptions whose detail matches a quota pattern into `kind: 'quota'`
 * while preserving `detail` and any extra fields (e.g. `updatedAt`).
 */
export function normalizeQuotaInterruption<T extends SessionInterruption>(
  interruption?: T,
  locale?: Locale
): T | undefined {
  if (!interruption) return undefined
  if (interruption.kind === 'quota' || !isQuotaFailure(interruption)) {
    return interruption
  }
  return {
    ...interruption,
    kind: 'quota',
    label: interruptionLabel('quota', locale)
  }
}
