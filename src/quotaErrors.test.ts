import { assert, describe, test } from 'orca/testing'
import { interruptionLabel } from './i18n/index'
import { detectSessionInterruption } from './orcaCli'
import type { SessionInterruption } from './protocol'
import {
  isQuotaErrorText,
  isQuotaFailure,
  isStrongQuotaErrorText,
  matchQuotaPatterns,
  normalizeQuotaInterruption
} from './quotaErrors'

const QUOTA_POSITIVES: Record<string, string[]> = {
  antigravity: [
    'Antigravity hit its usage limit.',
    'Individual quota reached. Your quota will reset after 4h 12m.',
    'You have exhausted your capacity on this model. Your quota will reset after 3s.'
  ],
  claude: [
    "You've hit your usage limit. Your limit will reset at 7pm (Asia/Shanghai).",
    'Claude usage limit reached|1797307200',
    "You've reached your 5-hour limit",
    'Weekly limit reached · resets Thu 7:00 AM',
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit"}}',
    'Credit balance is too low to access the Anthropic API'
  ],
  codex: [
    "You've hit your usage limit. Upgrade to Pro or try again at 3:42 PM.",
    'usage_limit_reached',
    'stream error: exceeded retry limit, last status: 429 Too Many Requests',
    'You exceeded your current quota, please check your plan and billing details.',
    'insufficient_quota'
  ],
  gemini: [
    'RESOURCE_EXHAUSTED: Quota exceeded for quota metric "Generate Content API requests per minute"',
    '[429 Too Many Requests] rateLimitExceeded',
    'Status: 429 — resource exhausted'
  ],
  generic: [
    'Rate limit exceeded, retry later',
    'HTTP 429',
    'You have reached the daily message limit',
    'Out of credits. Please top up to continue.',
    'billing hard limit has been reached'
  ],
  qoder: [
    'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}',
    '{"pricingUrl":"https://qoder.com/pricing?client=qoder"} failed with HTTP 403'
  ],
  chinese: ['配额已用尽，请稍后再试', '额度已耗尽', '额度不足', '账户余额不足', '请求过于频繁，已触发速率限制', '已达到使用上限']
}

const NON_QUOTA: string[] = [
  'There was a network issue. Please try again.',
  'ECONNRESET while reading response',
  'stream disconnected before completion',
  'Antigravity stopped while this response was in progress.',
  'Worker lost without reporting',
  'Internal server error',
  'The server is overloaded, please retry',
  'overloaded_error: Overloaded',
  'Model is at capacity right now',
  '503 Service Unavailable',
  'I added a rate limiter middleware to the API.',
  'Fixed the file size limit check in the uploader.',
  'Reached the end of the file without finding a closing tag.',
  'Task completed successfully.',
  'HTTP 403 Forbidden: insufficient repository permissions',
  'See {"pricingUrl":"https://example.com/pricing"} for plan details',
  `HTTP 403 error: ${'x'.repeat(170)} {"pricingUrl":"https://qoder.com/pricing?client=qoder"}`,
  '',
  '请求超时'
]

describe('quota error matcher (all providers)', () => {
  for (const [provider, samples] of Object.entries(QUOTA_POSITIVES)) {
    test(`recognizes ${provider} quota / usage-limit failures`, () => {
      for (const sample of samples) {
        assert.equal(isQuotaErrorText(sample), true, `should match: ${sample}`)
      }
    })
  }

  test('does not flag network, crash, overload or ordinary prose as quota', () => {
    for (const sample of NON_QUOTA) {
      assert.equal(isQuotaErrorText(sample), false, `should NOT match: ${sample} (${matchQuotaPatterns(sample).join(',')})`)
    }
  })

  test('null / undefined / blank input is safe', () => {
    assert.equal(isQuotaErrorText(null), false)
    assert.equal(isQuotaErrorText(undefined), false)
    assert.equal(isQuotaErrorText('   '), false)
    assert.equal(isStrongQuotaErrorText(undefined), false)
  })

  test('strong subset covers unambiguous system messages only', () => {
    assert.equal(isStrongQuotaErrorText('Antigravity hit its usage limit.'), true)
    assert.equal(isStrongQuotaErrorText('RESOURCE_EXHAUSTED'), true)
    assert.equal(isStrongQuotaErrorText('Individual quota reached.'), true)
    assert.equal(
      isStrongQuotaErrorText('inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'),
      true
    )
    assert.equal(
      isStrongQuotaErrorText('{"pricingUrl":"https://qoder.com/pricing?client=qoder"} returned status 403'),
      true
    )
    // Plain prose about usage limits (e.g. a feature description) is not strong.
    assert.equal(isStrongQuotaErrorText('Next we should add usage limits per tenant.'), false)
  })

  test('http-403-pricing-url matches both field orders and rejects false positives', () => {
    const sample = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    const reversed = '{"pricingUrl":"https://qoder.com/pricing?client=qoder"} (status 403)'

    assert.ok(matchQuotaPatterns(sample).includes('http-403-pricing-url'))
    assert.ok(matchQuotaPatterns(reversed).includes('http-403-pricing-url'))
    assert.equal(isQuotaFailure({ kind: 'failed', detail: sample }), true)
    assert.equal(isQuotaFailure({ kind: 'failed', detail: reversed }), true)

    assert.equal(isQuotaErrorText('403 Forbidden'), false)
    assert.equal(isQuotaErrorText('We updated pricingUrl: https://qoder.com/pricing in the docs'), false)
    assert.equal(
      isQuotaErrorText(`status 403 ${'a'.repeat(165)} "pricingUrl":"https://qoder.com/pricing"`),
      false
    )
    assert.equal(
      isQuotaErrorText(`"pricingUrl":"https://qoder.com/pricing" ${'a'.repeat(165)} status 403`),
      false
    )
  })
})

describe('normalizeQuotaInterruption', () => {
  test('upgrades persisted failed 403+pricingUrl interruption to quota while preserving extra fields', () => {
    const sample = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    const persisted = {
      kind: 'failed' as const,
      label: 'Failed',
      detail: sample,
      updatedAt: 1_797_000_123_456
    } as SessionInterruption & { updatedAt: number }

    const normalized = normalizeQuotaInterruption(persisted, 'zh')
    assert.ok(normalized)
    assert.equal(normalized.kind, 'quota')
    assert.equal(normalized.label, interruptionLabel('quota', 'zh'))
    assert.equal(normalized.detail, sample)
    assert.equal(normalized.updatedAt, 1_797_000_123_456)
  })

  test('returns non-quota, already-quota, and undefined interruptions unchanged', () => {
    const plainFailed: SessionInterruption = { kind: 'failed', label: 'Failed', detail: '403 Forbidden' }
    assert.equal(normalizeQuotaInterruption(plainFailed), plainFailed)

    const alreadyQuota: SessionInterruption = { kind: 'quota', label: 'Quota limit', detail: '403 pricingUrl' }
    assert.equal(normalizeQuotaInterruption(alreadyQuota), alreadyQuota)

    assert.equal(normalizeQuotaInterruption(undefined), undefined)
  })
})

describe('isQuotaFailure card gate', () => {
  test('quota kind always qualifies', () => {
    assert.equal(isQuotaFailure({ kind: 'quota', detail: 'anything' }), true)
    assert.equal(isQuotaFailure({ kind: 'quota' }), true)
  })

  test('older failed/stalled cards re-qualify by detail text; other kinds never do', () => {
    assert.equal(isQuotaFailure({ kind: 'failed', detail: 'Antigravity hit its usage limit.' }), true)
    assert.equal(isQuotaFailure({ kind: 'stalled', detail: 'Codex: 429 Too Many Requests' }), true)
    assert.equal(isQuotaFailure({ kind: 'failed', detail: 'Antigravity stopped while this response was in progress.' }), false)
    assert.equal(isQuotaFailure({ kind: 'network', detail: 'rate limit exceeded' }), false)
    assert.equal(isQuotaFailure({ kind: 'cancelled', detail: 'quota exceeded' }), false)
    assert.equal(isQuotaFailure(undefined), false)
    assert.equal(isQuotaFailure(null), false)
  })
})

describe('detectSessionInterruption uses the shared quota matcher', () => {
  const base = { rawState: 'done' as const, now: 1_797_000_000_000, updatedAt: 1_797_000_000_000 - 60_000 }

  test('「Antigravity hit its usage limit.」 status error is classified as quota (was failed before)', () => {
    const res = detectSessionInterruption({
      ...base,
      statusErrorText: 'Antigravity hit its usage limit.',
      turnOutcome: 'failed'
    })
    assert.equal(res?.kind, 'quota')
  })

  test('Codex / Claude / Gemini phrasing in worker errors resolves to quota', () => {
    for (const workerLastError of [
      "You've hit your usage limit. Try again at 3:42 PM.",
      'Claude usage limit reached|1797307200',
      'RESOURCE_EXHAUSTED: Quota exceeded for metric',
      '额度已耗尽'
    ]) {
      const res = detectSessionInterruption({ ...base, workerState: 'failed', workerLastError })
      assert.equal(res?.kind, 'quota', workerLastError)
    }
  })

  test('qoder-cn 403 + pricingUrl classifies as quota even if turnOutcome reports success', () => {
    const detail = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    assert.equal(
      detectSessionInterruption({ ...base, turnOutcome: 'failed', statusErrorText: detail })?.kind,
      'quota'
    )
    assert.equal(
      detectSessionInterruption({ ...base, turnOutcome: 'success', lastAssistantMessage: detail })?.kind,
      'quota'
    )
  })

  test('network errors and plain crashes keep their own kinds', () => {
    assert.equal(
      detectSessionInterruption({ ...base, turnOutcome: 'failed', statusErrorText: 'There was a network issue' })?.kind,
      'network'
    )
    assert.equal(
      detectSessionInterruption({ ...base, turnOutcome: 'failed', statusErrorText: 'Antigravity stopped while this response was in progress.' })?.kind,
      'failed'
    )
  })
})
