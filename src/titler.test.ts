import { assert, describe, test } from 'orca/testing'
import {
  buildTitleContextFromTranscript,
  computeHomeChatTurnFingerprint,
  isVagueOpeningMessage,
  normalizeTitleLedger,
  rememberTitle,
  resolveHomeChatDisplayTitle,
  sanitizeGeneratedTitle,
  stripLegacyStampPrefix,
  stripMailEnvelopeHeader,
  titleNeedsAiUpgrade,
  trimTitleAtWordBoundary
} from './titler'

describe('semantic AI title engine', () => {
  test('strips legacy date/category prefixes and detects vague opening messages', () => {
    assert.equal(stripLegacyStampPrefix('1211 | 探索 | /plan你看这个'), '/plan你看这个')
    assert.equal(stripLegacyStampPrefix('1210｜优化｜卡片布局重构'), '卡片布局重构')
    assert.equal(isVagueOpeningMessage('/plan https://example.com/post/123 你看这个'), true)
    assert.equal(isVagueOpeningMessage('继续'), true)
    assert.equal(isVagueOpeningMessage('把数据分析工作台集成到在线看板 acme-board 里面'), false)
  })

  test('waits for later turns when turn 1 is vague and uses assistant summary to enrich context', () => {
    const vagueOnly = buildTitleContextFromTranscript([
      { role: 'user', text: '/plan https://example.com/a/1 你看这个' }
    ])
    assert.equal(vagueOnly.ready, false)

    const enriched = buildTitleContextFromTranscript([
      { role: 'user', text: '/plan https://example.com/a/1 你看这个' },
      { role: 'assistant', text: '你的目标是拆清数据分析工作台差异，并将其最小改动集成到在线看板 acme-board 中。' }
    ])
    assert.equal(enriched.ready, true)
    assert.equal(enriched.richEnough, true)
  })

  test('sanitizes AI output to pure concise topic without date or category prefixes', () => {
    assert.equal(sanitizeGeneratedTitle('“1211 | 探索 | 数据分析工作台集成至 acme-board。”'), '数据分析工作台集成至 acme-board')
    assert.equal(sanitizeGeneratedTitle('标题：今天 23:41 修复审批状态滞留'), '修复审批状态滞留')
    // Never slices through the middle of a version or English token (e.g. `v0.1.10` -> lone `v`).
    assert.equal(sanitizeGeneratedTitle('收口迁移改动并升级 CoreKit SDK v0.1.10'), '收口迁移改动并升级 CoreKit SDK')
    assert.equal(trimTitleAtWordBoundary('优化 TypeScript 类型推导与 tsconfig 配置项', 24, 28), '优化 TypeScript 类型推导与 tsconfig')
    assert.equal(trimTitleAtWordBoundary('优化 TypeScript 类型推导与 tsconfig.compilerOptions', 24, 28), '优化 TypeScript 类型推导')
    // When a short English token completes right within soft cap (<= 28), keep it whole instead of chopping mid-word.
    assert.equal(trimTitleAtWordBoundary('排查并修复 Board Pro 工作台渲染样式异常问题', 24, 28), '排查并修复 Board Pro 工作台渲染样式异')
  })

  test('respects manual user renames and avoids redundant re-titling once settled', () => {
    const ledger = rememberTitle(normalizeTitleLedger(null), 'sess-1', {
      title: '数据分析工作台集成至 acme-board',
      turnCount: 2,
      updatedAt: 1000,
      settled: true
    })
    assert.equal(titleNeedsAiUpgrade('数据分析工作台集成至 acme-board', ledger.records['sess-1']), false)
    assert.equal(titleNeedsAiUpgrade('我手动改的自定义标题', ledger.records['sess-1']), false)
    assert.equal(titleNeedsAiUpgrade('1211 | 探索 | /plan你看这个', undefined), true)
    assert.equal(titleNeedsAiUpgrade('主聊天', undefined), true)
    assert.equal(titleNeedsAiUpgrade('Home', undefined), true)
    assert.equal(titleNeedsAiUpgrade('New Chat', undefined), false)
  })

  test('home chat turnFingerprint stays stable within a turn/vague follow-up and invalidates on new human or Agent Mail tasks', () => {
    const mailPrompt1 =
      '──── From: plugin:board-pro (handoff) ──── Subject: 回复任务 #42 针对任务 #42「修复队列消费超时告警」的拍板回复：采用方案 A'
    assert.equal(stripMailEnvelopeHeader(mailPrompt1).includes('回复任务 #42'), true)
    assert.equal(stripMailEnvelopeHeader(mailPrompt1).includes('From:'), false)

    const fp1 = computeHomeChatTurnFingerprint({ prompt: mailPrompt1, lastAssistantMessage: '' })
    assert.ok(fp1 && fp1.startsWith('p:'))

    // Streaming assistant updates on the exact same prompt produce the exact same fingerprint.
    const fp1Stream = computeHomeChatTurnFingerprint({
      prompt: mailPrompt1,
      lastAssistantMessage: '正在复测 3 个节点的队列消费与重试配置...',
      existingFingerprint: fp1
    })
    assert.equal(fp1Stream, fp1)

    const ledger = rememberTitle(normalizeTitleLedger(null), 'home-1', {
      title: '修复队列消费超时告警与重试',
      turnCount: 1,
      updatedAt: 2000,
      settled: true,
      turnFingerprint: fp1!
    })
    const rec = ledger.records['home-1']
    assert.equal(rec?.turnFingerprint, fp1)

    // Same turn or vague follow-up ("/short", "继续") preserves existing fingerprint -> zero re-titling churn.
    const resolvedSame = resolveHomeChatDisplayTitle({ prompt: '/short', lastAssistantMessage: '摘要复述完成' }, rec)
    assert.equal(resolvedSame.title, '修复队列消费超时告警与重试')
    assert.equal(resolvedSame.stale, false)
    assert.equal(titleNeedsAiUpgrade(resolvedSame.title, rec, { isHomeChat: true, turnFingerprint: resolvedSame.turnFingerprint }), false)

    // Switching Home Chat to a brand-new concrete task changes fingerprint -> invalidates old title immediately!
    const nextPrompt = '帮我排查网关限流拦截规则并更新运维手册'
    const resolvedNext = resolveHomeChatDisplayTitle({ prompt: nextPrompt, lastAssistantMessage: '摘要复述完成' }, rec)
    assert.ok(resolvedNext.turnFingerprint && resolvedNext.turnFingerprint !== fp1)
    assert.equal(resolvedNext.title, '主聊天')
    assert.equal(resolvedNext.stale, true)
    assert.equal(titleNeedsAiUpgrade(resolvedNext.title, rec, { isHomeChat: true, turnFingerprint: resolvedNext.turnFingerprint }), true)
  })

  test('home chat transcript extraction scans backwards from the latest concrete task turn to avoid cross-turn leakage', () => {
    const messages = [
      { role: 'user' as const, text: '把趋势分析模块接入 acme-board 看板并完成实验验证' },
      { role: 'assistant' as const, text: '你的目标是将趋势分析模块接入 acme-board 的 /topics 与 /radar。' },
      { role: 'user' as const, text: '──── From: plugin:board-pro (handoff) ────\nSubject: 回复任务 #42\n针对任务 #42「修复队列消费超时告警」的拍板回复：切回标准配置后复测服务' },
      { role: 'assistant' as const, text: '3 个服务节点健康检查全部恢复正常，任务 #42 已复测结单。' },
      { role: 'user' as const, text: '/short' },
      { role: 'assistant' as const, text: '全部完成了，配置切完后 3 个服务健康检查恢复正常，我也通知 Nova 继续跑任务了。' }
    ]

    const ctx = buildTitleContextFromTranscript(messages, { isHomeChat: true, currentPrompt: '/short' })
    assert.equal(ctx.ready, true)
    assert.equal(ctx.richEnough, true)
    assert.equal(ctx.userSamples.some((u) => u.includes('趋势分析')), false)
    assert.equal(ctx.userSamples.some((u) => u.includes('队列消费超时')), true)
    assert.equal(ctx.assistantSample.includes('趋势分析'), false)

    // When a brand-new task prompt has started before the transcript catches up, prefer currentPrompt without leaking old assistant text.
    const freshCtx = buildTitleContextFromTranscript(messages, {
      isHomeChat: true,
      currentPrompt: '帮我给 demo-app 配置新的邮件路由与 SPF 记录'
    })
    assert.equal(freshCtx.ready, true)
    assert.equal(freshCtx.userSamples[0]?.includes('demo-app'), true)
    assert.equal(freshCtx.assistantSample, '')
  })
})
