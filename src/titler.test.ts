import { assert, describe, test } from 'orca/testing'
import { parseSessionLaunchRecord, toReadOnlySqliteFileUri } from './orcaCli'
import {
  buildAgyCliArgs,
  buildClaudeCliArgs,
  buildCodexCliArgs,
  buildTitleContextFromTranscript,
  buildTitlePrompt,
  computeHomeChatTurnFingerprint,
  computeTitleRetryCooldownMs,
  extractOwnerPromptText,
  generateSemanticTitle,
  isNonOwnerPersistedTurnText,
  isNonOwnerTurnPrompt,
  isVagueOpeningMessage,
  normalizeTitleLedger,
  parseAgyPrintJson,
  rememberTitle,
  resolveHomeChatDisplayTitle,
  resolveModelForDefaultProvider,
  resolveSessionTitleRoute,
  sanitizeGeneratedTitle,
  shouldFollowSessionModel,
  type TitleConfig,
  stripLeadingSystemHints,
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

  test('home chat turnFingerprint stays stable within a turn/vague follow-up and invalidates on new concrete owner tasks', () => {
    const ownerPrompt1 = '帮我排查并修复队列消费超时告警，切回标准重试配置后复测'
    assert.equal(stripMailEnvelopeHeader('──── From: plugin:board-pro (handoff) ──── Subject: 回复任务 #2').includes('回复任务 #2'), true)
    assert.equal(stripMailEnvelopeHeader('──── From: plugin:board-pro (handoff) ──── Subject: 回复任务 #2').includes('From:'), false)

    const fp1 = computeHomeChatTurnFingerprint({ prompt: ownerPrompt1, lastAssistantMessage: '' })
    assert.ok(fp1 && fp1.startsWith('p:'))

    // Streaming assistant updates on the exact same prompt produce the exact same fingerprint.
    const fp1Stream = computeHomeChatTurnFingerprint({
      prompt: ownerPrompt1,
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

    // Switching Home Chat to a brand-new concrete owner task changes fingerprint -> invalidates old title immediately!
    const nextPrompt = '帮我排查网关限流拦截规则并更新运维手册'
    const resolvedNext = resolveHomeChatDisplayTitle({ prompt: nextPrompt, lastAssistantMessage: '摘要复述完成' }, rec)
    assert.ok(resolvedNext.turnFingerprint && resolvedNext.turnFingerprint !== fp1)
    assert.equal(resolvedNext.title, '主聊天')
    assert.equal(resolvedNext.stale, true)
    assert.equal(titleNeedsAiUpgrade(resolvedNext.title, rec, { isHomeChat: true, turnFingerprint: resolvedNext.turnFingerprint }), true)
  })

  test('home chat transcript extraction scans backwards from the latest concrete owner task turn to avoid cross-turn leakage', () => {
    const messages = [
      { role: 'user' as const, text: '把趋势分析模块接入 acme-board 看板并完成实验验证' },
      { role: 'assistant' as const, text: '你的目标是将趋势分析模块接入 acme-board 的 /topics 与 /radar。' },
      { role: 'user' as const, text: '帮我修复队列消费超时告警，切回标准配置后复测全部 3 个服务节点' },
      { role: 'assistant' as const, text: '3 个服务节点健康检查全部恢复正常，队列消费超时告警已复测结单。' },
      { role: 'user' as const, text: '/short' },
      { role: 'assistant' as const, text: '全部完成了，配置切完后 3 个服务健康检查恢复正常。' }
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

  test('excludes all real non-owner system/Worker/Item/Plugin/automation messages while preserving owner text after [Orca: ...] hints', () => {
    const nonOwnerSamples: Array<{ name: string; text: string; meta?: { isAutomationRun?: boolean } }> = [
      {
        name: 'worker_done',
        text: '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) (worker_done) ────\nSubject: 示例功能落地并实测通过（v1.0.0）\n已按方案 C 实现'
      },
      {
        name: 'worker_escalation_stopped',
        text: '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) [HIGH] (escalation) ────\nSubject: Worker stopped without reporting\nWorker structworker_aaaa0001-0000-4000-8000-000000000001 ended its turn without sending worker_done'
      },
      {
        name: 'dispatch_question',
        text: '──── From: DISPATCH:CTX_AAAA00000001 (dispatch:ctx_aaaa00000001) (question) ────\nSubject: Question\n请确认以下修复方向再动手'
      },
      {
        name: 'worker_status',
        text: '──── From: STRUCTWORKER_AAAA0002-0000-4000-8000-000000000002 (structworker_aaaa0002-0000-4000-8000-000000000002) (status) ────\nSubject: Re: Question\n补充一项实测结论'
      },
      {
        name: 'truncated_worktree_ps_envelope',
        text: '──── From: STRUCTWORKER_AAAA0003-0000-4000-8000-000000000003 (structworker_aaaa0003-0000-4000-8000-000000000003) (worker_'
      },
      {
        name: 'plugin_handoff',
        text: '──── From: PLUGIN:TRIAGE-INBOX (plugin:triage-inbox) (handoff) ────\nSubject: 回复事项 #1\n针对事项 #1「示例任务甲验证」的拍板回复：\n\n要，示例任务单独留一张已完成卡'
      },
      {
        name: 'plugin_board_pro_handoff',
        text: '──── From: PLUGIN:BOARD-PRO (plugin:board-pro) (handoff) ────\nSubject: 回复事项 #2\n针对事项 #2「示例任务乙」的拍板回复：确认执行'
      },
      {
        name: 'item_mail',
        text: '──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Your owner updated (item 4 "示例事项四")\nYour owner changed item 4'
      },
      {
        name: 'side_chat_mail',
        text: '──── From: ORCA:SIDE-CHAT (orca:side-chat) (status) ────\nSubject: Inherited active work from replaced Home Chat\nYour previous Home Chat was replaced.'
      },
      {
        name: 'orca_hint_only',
        text: '[Orca: if you asked your owner a question in this chat that is clearly still unanswered, put it on an item as Needs you.]'
      },
      {
        name: 'orca_hint_truncated',
        text: '[Orca: Item 7 is In progress but nothing is running for it: start the work, set Waiting with what wakes you'
      },
      {
        name: 'orca_hint_plus_worker_mail',
        text: '[Orca: Item 5 is In progress but nothing is running for it.]──── From: STRUCTWORKER_AAAA0004-0000-4000-8000-000000000004 (structworker_aaaa0004-0000-4000-8000-000000000004) (worker_done) ────\nSubject: 完成收口'
      },
      {
        name: 'orca_hint_plus_item_mail',
        text: '[Orca: Item 6 is In progress.]──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Your owner updated (item 6 "示例事项六")'
      },
      {
        name: 'orca_rules_update',
        text: '[Orca rules update: your name and the Tools and Rules below replace the earlier ones in your instructions.]\n\nYour name is Bot.'
      },
      {
        name: 'automation_result_of',
        text: 'Result of "定时巡检任务 (/nightly-check)":\n\n已并行派发子 Agent，今日巡检完成 6 项。'
      },
      {
        name: 'automation_time_marker',
        text: '对 4 个新服务执行 3 天期状态复查。\n\n[Orca: it is 2026-12-10T02:00:00.000Z, the time you were asked to act at. This is the only run.]'
      },
      {
        name: 'automation_meta_flag',
        text: '你是 Nova，执行每日服务静默健康巡检，严禁修改任何代码。',
        meta: { isAutomationRun: true }
      },
      {
        name: 'orca_restarted',
        text: 'Orca restarted. Resume the original unfinished user task with existing commitments and authorization.'
      },
      {
        name: 'orca_continue_retry',
        text: 'Continue where you left off. Retry with the same models you were using, including for subagents.'
      },
      {
        name: 'tidy_up',
        text: 'Tidy-up: tidy your memory using your chats since your last tidy-up.'
      },
      {
        name: 'bot_created',
        text: 'Orca: you were just created. Start your first-run setup.'
      },
      {
        name: 'worker_preamble',
        text: 'You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: task_aaaa00000009'
      }
    ]

    for (const sample of nonOwnerSamples) {
      assert.equal(
        isNonOwnerTurnPrompt(sample.text, sample.meta),
        true,
        `expected non-owner sample "${sample.name}" to be excluded`
      )
      assert.equal(extractOwnerPromptText(sample.text, sample.meta), '')
    }

    // Persisted stripped-envelope legacy snapshot text detection
    assert.equal(isNonOwnerPersistedTurnText('Worker stopped without reporting Worker structworker'), true)
    assert.equal(isNonOwnerPersistedTurnText('Worker stopped without …'), true)
    assert.equal(isNonOwnerPersistedTurnText('针对事项 #1「示例任务甲」的拍板回复：要'), true)
    assert.equal(isNonOwnerPersistedTurnText('如果不关闭开关，它不是已经生效了吗？我的配置还会有这个问题吗'), false)

    // Owner-typed messages prefixed with [Orca: ...] hints MUST NOT be misclassified!
    const ownerWithSingleHint =
      '[Orca: if you asked your owner a question in this chat that\'s clearly still unanswered, put it on an item as Needs you.]\n\n帮我把示例模块的改动补齐单测并发布'
    assert.equal(isNonOwnerTurnPrompt(ownerWithSingleHint), false)
    assert.equal(stripLeadingSystemHints(ownerWithSingleHint), '帮我把示例模块的改动补齐单测并发布')
    assert.equal(extractOwnerPromptText(ownerWithSingleHint), '帮我把示例模块的改动补齐单测并发布')

    const ownerWithMultiHintsAndChevrons =
      '[Orca: your other chats active in the last 48 h, newest first.]\n<<<\nchat:aaaa0001 "示例目录" 11m ago\n>>>\n\n' +
      '[Orca: if you asked your owner a question, set Needs you.]\n\n就是把这 5 个服务的部署配置都推上去并核验健康检查'
    assert.equal(isNonOwnerTurnPrompt(ownerWithMultiHintsAndChevrons), false)
    assert.equal(
      extractOwnerPromptText(ownerWithMultiHintsAndChevrons),
      '就是把这 5 个服务的部署配置都推上去并核验健康检查'
    )

    // Owner message with image placeholder must also survive intact
    const ownerWithImage = '[Image #1] 为什么点了新卡片没有自动高亮对应位置？'
    assert.equal(isNonOwnerTurnPrompt(ownerWithImage), false)
    assert.equal(extractOwnerPromptText(ownerWithImage), ownerWithImage)

    // Fingerprint of [Orca: ...] + owner text matches pure owner text identically
    const fpWithHint = computeHomeChatTurnFingerprint({ prompt: ownerWithSingleHint })
    const fpPlain = computeHomeChatTurnFingerprint({ prompt: '帮我把示例模块的改动补齐单测并发布' })
    assert.ok(fpWithHint && fpWithHint.startsWith('p:'))
    assert.equal(fpWithHint, fpPlain)
  })

  test('title & turnFingerprint fall back to the previous owner-initiated turn when latest turns are non-owner notifications', () => {
    const ownerPrompt = '排查示例卡片打开后没有自动定位的问题'
    const ownerFp = computeHomeChatTurnFingerprint({ prompt: ownerPrompt })!
    assert.ok(ownerFp.startsWith('p:'))

    const ledger = rememberTitle(normalizeTitleLedger(null), 'home-bot', {
      title: '排查示例卡片未自动定位',
      turnCount: 1,
      updatedAt: 5000,
      settled: true,
      turnFingerprint: ownerFp
    })
    const rec = ledger.records['home-bot']

    // Incoming Worker escalation, worker_done, item mail, plugin handoff, automation Result of, or pure [Orca: ...]
    // must keep the existing owner fingerprint & display title (never stale, never replaced by Worker text).
    const incomingSystemTurns = [
      '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) [HIGH] (escalation) ────\nSubject: Worker stopped without reporting\nWorker structworker_aaaa0001 ended its turn',
      '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) (worker_done) ────\nSubject: v1.0.0 已落地并实测通过\n全部门禁通过',
      '──── From: PLUGIN:TRIAGE-INBOX (plugin:triage-inbox) (handoff) ────\nSubject: 回复事项 #3\n针对事项 #3「示例任务丙」的拍板回复：采用自动查找',
      '──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Your owner updated (item 3 "示例任务丙")\nYour owner answered',
      'Result of "定时巡检任务 (/nightly-check)":\n\n今日完成 6 项巡检。',
      '[Orca: Item 3 is In progress but nothing is running for it.]'
    ]
    for (const sysPrompt of incomingSystemTurns) {
      const resolved = resolveHomeChatDisplayTitle(
        { prompt: sysPrompt, lastAssistantMessage: '已收到系统通知并派发新 Worker 继续处理。' },
        rec
      )
      assert.equal(resolved.turnFingerprint, ownerFp)
      assert.equal(resolved.title, '排查示例卡片未自动定位')
      assert.equal(resolved.stale, false)
    }

    // Without an existing owner fingerprint, a pure non-owner turn must return null fingerprint (no `a:...` fallback).
    assert.equal(
      computeHomeChatTurnFingerprint({
        prompt: incomingSystemTurns[0],
        lastAssistantMessage: '我帮你重派了一个新的 Worker 处理这个异常停下的任务，预计几分钟完成。'
      }),
      null
    )

    // Transcript title extraction skips trailing non-owner turns & their assistant replies, falling back to the previous owner turn.
    const transcript = [
      { role: 'user' as const, text: '把 acme-board 全站改成暖色调并优化 /topics 卡片' },
      { role: 'assistant' as const, text: '已完成全站暖色调改造并部署上线。' },
      {
        role: 'user' as const,
        text: '[Orca: if you asked your owner a question, set Needs you.]\n\n排查示例卡片打开后没有自动定位的问题'
      },
      { role: 'assistant' as const, text: '查清楚了，打开示例卡片后可以通过自动搜索定位。' },
      { role: 'user' as const, text: incomingSystemTurns[0] },
      { role: 'assistant' as const, text: 'Worker 中途停下没有汇报，我重新拉起一个新的 Worker 继续。' },
      { role: 'user' as const, text: incomingSystemTurns[2] },
      { role: 'assistant' as const, text: '收到拍板，已按自动查找方案推进。' },
      { role: 'user' as const, text: incomingSystemTurns[1] },
      { role: 'assistant' as const, text: 'v1.0.0 已安装并实测通过。' }
    ]

    const homeCtx = buildTitleContextFromTranscript(transcript, {
      isHomeChat: true,
      currentPrompt: incomingSystemTurns[1]
    })
    assert.equal(homeCtx.ready, true)
    assert.equal(homeCtx.richEnough, true)
    assert.deepEqual(homeCtx.userSamples, ['排查示例卡片打开后没有自动定位的问题'])
    assert.equal(homeCtx.assistantSample.includes('自动搜索定位'), true)
    assert.equal(homeCtx.assistantSample.includes('Worker 中途停下'), false)
    assert.equal(homeCtx.assistantSample.includes('v1.0.0'), false)

    // A transcript containing ONLY non-owner turns is not ready for owner-turn title synthesis.
    const systemOnlyCtx = buildTitleContextFromTranscript(
      [
        { role: 'user' as const, text: incomingSystemTurns[0] },
        { role: 'assistant' as const, text: 'Worker 中途停下，我重新派发一个 Worker 继续处理。' }
      ],
      { isHomeChat: true, currentPrompt: incomingSystemTurns[0] }
    )
    assert.equal(systemOnlyCtx.ready, false)
    assert.equal(systemOnlyCtx.userSamples.length, 0)
  })

  test('hardens claude and codex CLI invocations (tools/MCP/slash lockdown and stdin prompt passing)', () => {
    const claudeArgs = buildClaudeCliArgs('')
    assert.deepEqual(claudeArgs, [
      '-p',
      '--model',
      'haiku',
      '--output-format',
      'text',
      '--no-session-persistence',
      '--tools',
      '',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}'
    ])

    const customClaude = buildClaudeCliArgs('sonnet')
    assert.equal(customClaude[2], 'sonnet')

    const codexDefault = buildCodexCliArgs('')
    assert.deepEqual(codexDefault, [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '-'
    ])

    const codexCustom = buildCodexCliArgs('gpt-5-mini')
    assert.deepEqual(codexCustom, [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '--model',
      'gpt-5-mini',
      '-'
    ])
  })

  test('toReadOnlySqliteFileUri percent-encodes #, ?, %, and spaces safely', () => {
    assert.equal(
      toReadOnlySqliteFileUri('/srv/demo/Library/Application Support/Orca/agent-session-domain.db'),
      'file:/srv/demo/Library/Application%20Support/Orca/agent-session-domain.db?mode=ro'
    )
    assert.equal(
      toReadOnlySqliteFileUri('/tmp/dir#1/sub?q=2/100%/agent-session-domain.db'),
      'file:/tmp/dir%231/sub%3Fq=2/100%25/agent-session-domain.db?mode=ro'
    )
    assert.equal(
      toReadOnlySqliteFileUri('C:\\data\\dev#1\\Orca\\a?b.db'),
      'file:/C:/data/dev%231/Orca/a%3Fb.db?mode=ro'
    )
  })
})

describe('AI titling follows the conversation\'s own Agent and model (default)', () => {
  const ctx = { ready: true, richEnough: true, turnCount: 1, userSamples: ['排查订单列表缓存失效导致的数据延迟'], assistantSample: '' }
  const baseCfg: TitleConfig = { enabled: true, provider: 'auto', model: '', apiBaseUrl: '', apiKey: '' }

  test('resolves claude / codex / antigravity conversations to their own agent + model', () => {
    assert.deepEqual(resolveSessionTitleRoute({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' }), {
      agent: 'claude',
      model: 'claude-sonnet-5-5'
    })
    assert.deepEqual(resolveSessionTitleRoute({ provider: 'codex', model: 'codex/demo-model' }), {
      agent: 'codex',
      model: 'codex/demo-model'
    })
    assert.deepEqual(resolveSessionTitleRoute({ provider: 'Antigravity', model: 'demo-model-a' }), {
      agent: 'antigravity',
      model: 'demo-model-a'
    })
  })

  test('keeps the launch account home so the title is billed to the same account', () => {
    const route = resolveSessionTitleRoute({
      provider: 'claude',
      model: 'claude-opus-5-5',
      accountHomeVariable: 'CLAUDE_CONFIG_DIR',
      accountHomePath: '/srv/demo/claude-home'
    })
    assert.deepEqual(route?.accountEnv, { name: 'CLAUDE_CONFIG_DIR', path: '/srv/demo/claude-home' })
    // malformed env var names / relative paths are dropped instead of leaking into the child environment
    const bad = resolveSessionTitleRoute({
      provider: 'claude',
      model: 'claude-opus-5-5',
      accountHomeVariable: 'bad name; rm',
      accountHomePath: 'relative/path'
    })
    assert.equal(bad?.accountEnv, undefined)
  })

  test('unknown provider, missing model or hostile model id resolve to null (degrade, never guess)', () => {
    assert.equal(resolveSessionTitleRoute(null), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'omp', model: 'demo/model' }), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'dsh', model: null }), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'claude', model: null }), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'claude', model: '  ' }), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'claude', model: '--dangerously-skip-permissions' }), null)
    assert.equal(resolveSessionTitleRoute({ provider: 'claude', model: 'a b' }), null)
  })

  test('only follows when the user kept the defaults (auto provider, blank model)', () => {
    assert.equal(shouldFollowSessionModel({ provider: 'auto', model: '' }), true)
    assert.equal(shouldFollowSessionModel({ provider: 'auto', model: '   ' }), true)
    assert.equal(shouldFollowSessionModel({ provider: 'auto', model: 'haiku' }), false)
    assert.equal(shouldFollowSessionModel({ provider: 'claude', model: '' }), false)
    assert.equal(shouldFollowSessionModel({ provider: 'openai-compatible', model: '' }), false)
  })

  test('uses the follow route first and never touches the default chain when it succeeds', async () => {
    const seen: string[] = []
    const logs: string[] = []
    const title = await generateSemanticTitle(
      ctx,
      { ...baseCfg, followRoute: { agent: 'claude', model: 'claude-sonnet-5-5' } },
      {
        log: (m) => logs.push(m),
        viaRoute: async (_p, route) => {
          seen.push(`${route.agent}:${route.model}`)
          return '修复订单列表缓存延迟'
        },
        defaultChain: async () => {
          seen.push('default-chain')
          return '不应被使用'
        }
      }
    )
    assert.equal(title, '修复订单列表缓存延迟')
    assert.deepEqual(seen, ['claude:claude-sonnet-5-5'])
    assert.ok(logs.some((l) => l.includes('claude · claude-sonnet-5-5') && l.includes('follow session')))
  })

  test('degrades safely to the default chain when the conversation model is unavailable or throws', async () => {
    const chain: string[] = []
    const viaNull = await generateSemanticTitle(
      ctx,
      { ...baseCfg, followRoute: { agent: 'antigravity', model: 'demo-model-a' } },
      {
        viaRoute: async () => null,
        defaultChain: async () => {
          chain.push('chain-after-null')
          return '默认链路标题'
        }
      }
    )
    assert.equal(viaNull, '默认链路标题')
    assert.deepEqual(chain, ['chain-after-null'])

    // No route at all (terminal / unknown agent) goes straight to the default chain.
    const noRoute = await generateSemanticTitle(ctx, { ...baseCfg, followRoute: null }, {
      viaRoute: async () => {
        throw new Error('must not be called without a route')
      },
      defaultChain: async () => '直接走默认链路'
    })
    assert.equal(noRoute, '直接走默认链路')

    // Both failing still returns null instead of throwing.
    const allFail = await generateSemanticTitle(ctx, { ...baseCfg, followRoute: { agent: 'codex', model: 'codex/demo' } }, {
      viaRoute: async () => null,
      defaultChain: async () => null
    })
    assert.equal(allFail, null)
  })

  test('explicit provider or model overrides following (user choice always wins)', async () => {
    let routeCalls = 0
    const route = { agent: 'claude' as const, model: 'claude-opus-5-5' }
    for (const cfg of [
      { ...baseCfg, provider: 'codex' as const },
      { ...baseCfg, provider: 'claude' as const },
      { ...baseCfg, model: 'haiku' }
    ]) {
      const title = await generateSemanticTitle(ctx, { ...cfg, followRoute: route }, {
        viaRoute: async () => {
          routeCalls += 1
          return '不应跟随'
        },
        defaultChain: async () => '显式设置标题'
      })
      assert.equal(title, '显式设置标题')
    }
    assert.equal(routeCalls, 0)
  })

  test('agy one-shot args attach the prompt to -p and parse JSON replies; quota errors yield no title', () => {
    const args = buildAgyCliArgs('demo-model-a', '请起标题')
    assert.deepEqual(args, ['--model', 'demo-model-a', '--output-format', 'json', '--mode', 'plan', '-p=请起标题'])
    const ok = parseAgyPrintJson(
      'noise line\n{"conversation_id":"abc12345-aaaa","status":"DONE","response":"「排查订单缓存延迟」\\n多余解释"}\n'
    )
    assert.equal(ok.conversationId, 'abc12345-aaaa')
    assert.equal(ok.title, '排查订单缓存延迟')
    const quota = parseAgyPrintJson(
      'error: Individual quota reached.\n{"conversation_id":"def67890-bbbb","status":"ERROR","response":"","error":"Individual quota reached."}'
    )
    assert.equal(quota.title, null)
    assert.equal(quota.conversationId, 'def67890-bbbb')
    assert.deepEqual(parseAgyPrintJson('not json at all'), { title: null, conversationId: null })
  })

  test('parses the persisted session record into launch facts (provider / model / account home)', () => {
    const info = parseSessionLaunchRecord(
      JSON.stringify({
        provider: 'claude',
        options: { model: 'claude-opus-5-5', effort: 'high' },
        accountHome: { variable: 'CLAUDE_CONFIG_DIR', path: '/srv/demo/claude-home' }
      })
    )
    assert.deepEqual(info, {
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'high',
      accountHomeVariable: 'CLAUDE_CONFIG_DIR',
      accountHomePath: '/srv/demo/claude-home'
    })
    assert.equal(parseSessionLaunchRecord('{not json'), null)
    assert.equal(parseSessionLaunchRecord('{}'), null)
    assert.equal(parseSessionLaunchRecord(JSON.stringify({ provider: 'omp' }))?.model, null)
  })

  test('regular multi-turn sessions unlock AI retitling on new turnFingerprint, respect manual locks per turn, and build tail-window prompts with previousTitle', () => {
    const fp1 = computeHomeChatTurnFingerprint({ prompt: '分析 newsiteradar 数据来源并评估复刻方案' })!
    const fp2 = computeHomeChatTurnFingerprint({ prompt: '现在键盘亮了，显示器还是不亮怎么排查' })!
    const fp3 = computeHomeChatTurnFingerprint({ prompt: '帮我写一份 Nginx 反向代理 HTTPS 证书续期配置' })!
    assert.ok(fp1 && fp2 && fp3 && fp1 !== fp2 && fp2 !== fp3)

    // 1. Settled turn 1 stays locked on same turnFingerprint (0 redundant AI calls).
    const settledRec = {
      title: 'newsiteradar数据来源与复刻',
      turnCount: 1,
      updatedAt: 1000,
      settled: true,
      turnFingerprint: fp1
    }
    assert.equal(
      titleNeedsAiUpgrade('newsiteradar数据来源与复刻', settledRec, { isHomeChat: false, turnFingerprint: fp1 }),
      false
    )

    // 2. Switching to concrete turn 2 unlocks regular session retitling.
    assert.equal(
      titleNeedsAiUpgrade('newsiteradar数据来源与复刻', settledRec, { isHomeChat: false, turnFingerprint: fp2 }),
      true
    )

    // 3. Legacy settled record without turnFingerprint unlocks only when activeTurn.title diverged from stale native title.
    const legacyRec = {
      title: 'newsiteradar数据来源与复刻',
      turnCount: 1,
      updatedAt: 1000,
      settled: true
    }
    assert.equal(
      titleNeedsAiUpgrade('newsiteradar数据来源与复刻', legacyRec, { isHomeChat: false, turnFingerprint: fp1 }),
      false
    )
    assert.equal(
      titleNeedsAiUpgrade('newsiteradar数据来源与复刻', legacyRec, {
        isHomeChat: false,
        turnFingerprint: fp2,
        turnTitleDiverged: true
      }),
      true
    )

    // 4. Manual rename locks the current turnFingerprint against AI overwrite, then unlocks on a brand-new concrete turn 3.
    const manualRec = {
      title: '排查显示器黑屏故障',
      turnCount: 2,
      updatedAt: 2000,
      settled: true,
      turnFingerprint: fp2,
      manual: true,
      manualTurnFingerprint: fp2
    }
    assert.equal(titleNeedsAiUpgrade('排查显示器黑屏故障', manualRec, { isHomeChat: false, turnFingerprint: fp2 }), false)
    assert.equal(titleNeedsAiUpgrade('排查显示器黑屏故障', manualRec, { isHomeChat: true, turnFingerprint: fp2 }), false)
    assert.equal(titleNeedsAiUpgrade('排查显示器黑屏故障', manualRec, { isHomeChat: false, turnFingerprint: fp3 }), true)
    assert.equal(titleNeedsAiUpgrade('排查显示器黑屏故障', manualRec, { isHomeChat: true, turnFingerprint: fp3 }), true)

    // 5. normalizeTitleLedger preserves manual & manualTurnFingerprint cleanly.
    const normalized = normalizeTitleLedger({ version: 1, records: { 'sess-m': manualRec } })
    assert.equal(normalized.records['sess-m']?.manual, true)
    assert.equal(normalized.records['sess-m']?.manualTurnFingerprint, fp2)

    // 6. Multi-turn tail-window context scans from latest concrete owner turn and injects previousTitle into prompt.
    const ctx = buildTitleContextFromTranscript(
      [
        { role: 'user', text: '分析 newsiteradar 数据来源并评估复刻方案' },
        { role: 'assistant', text: '已完成数据来源拆解。' },
        { role: 'user', text: '现在键盘亮了，显示器还是不亮怎么排查' },
        { role: 'assistant', text: '建议先检查内存条金手指和独立显卡供电接口。' }
      ],
      {
        isHomeChat: false,
        preferLatestTurn: true,
        currentPrompt: '现在键盘亮了，显示器还是不亮怎么排查',
        previousTitle: 'newsiteradar数据来源与复刻'
      }
    )
    assert.equal(ctx.ready, true)
    assert.equal(ctx.richEnough, true)
    assert.equal(ctx.userSamples.some((u) => u.includes('显示器还是不亮')), true)
    assert.equal(ctx.userSamples.some((u) => u.includes('newsiteradar')), false)
    assert.equal(ctx.previousTitle, 'newsiteradar数据来源与复刻')
    const prompt = buildTitlePrompt(ctx)
    assert.ok(prompt.includes('newsiteradar数据来源与复刻'))
    assert.ok(prompt.includes('彻底重写'))

    // Generic placeholder previousTitle must NOT pollute the prompt.
    const ctxPlaceholder = buildTitleContextFromTranscript(
      [{ role: 'user', text: '帮我写一份 Nginx 反向代理 HTTPS 证书续期配置' }],
      { isHomeChat: true, preferLatestTurn: true, previousTitle: '主聊天' }
    )
    assert.equal(ctxPlaceholder.previousTitle, undefined)
  })

  test('qoder and other third-party CLIs resolve to null followRoute, filter cross-platform models, and degrade cleanly through claude -> agy -> codex -> openai-compatible', async () => {
    for (const provider of ['qoder', 'qoder-cn', 'qodercli', 'omp', 'dsh', 'opencode', 'pi', 'kimi', 'hermes']) {
      assert.equal(
        resolveSessionTitleRoute({ provider, model: `${provider}-pro-v2` }),
        null,
        `provider ${provider} must not build a broken followRoute`
      )
    }

    // Cross-provider model filtering prevents forwarding foreign model names to fallback CLIs.
    assert.equal(resolveModelForDefaultProvider('claude', 'qoder-pro'), '')
    assert.equal(resolveModelForDefaultProvider('claude', 'deepseek4.1'), '')
    assert.equal(resolveModelForDefaultProvider('claude', 'gpt-5-mini'), '')
    assert.equal(resolveModelForDefaultProvider('claude', 'haiku'), 'haiku')
    assert.equal(resolveModelForDefaultProvider('claude', 'claude-sonnet-4-5'), 'claude-sonnet-4-5')
    assert.equal(resolveModelForDefaultProvider('antigravity', 'qoder-pro'), '')
    assert.equal(resolveModelForDefaultProvider('antigravity', 'gpt-5'), '')
    assert.equal(resolveModelForDefaultProvider('antigravity', 'gemini-4-neon'), 'gemini-4-neon')
    assert.equal(resolveModelForDefaultProvider('codex', 'qoder-pro'), '')
    assert.equal(resolveModelForDefaultProvider('codex', 'claude-opus-4'), '')
    assert.equal(resolveModelForDefaultProvider('codex', 'gpt-5-codex'), 'gpt-5-codex')

    // buildAgyCliArgs omits --model cleanly when model is blank (used by auto fallback chain).
    assert.deepEqual(buildAgyCliArgs('', '请起标题'), ['--output-format', 'json', '--mode', 'plan', '-p=请起标题'])

    // auto fallback chain: claude fails -> antigravity (agy) succeeds without receiving foreign model name.
    const seen: Array<{ provider: string; model: string }> = []
    const logs: string[] = []
    const fallbackCtx = buildTitleContextFromTranscript([], {
      preferLatestTurn: false,
      currentPrompt: '排查 qoder cli 会话自动标题 loading 后未变化的原因',
      currentAssistantMessage: '已定位到终端写回失败和回退链缺失。'
    })
    assert.equal(fallbackCtx.ready, true)
    assert.equal(fallbackCtx.richEnough, true)
    assert.ok(fallbackCtx.userSamples[0]?.includes('qoder cli'))
    assert.ok(fallbackCtx.assistantSample.includes('终端写回失败'))

    const agyFallbackTitle = await generateSemanticTitle(
      fallbackCtx,
      { enabled: true, provider: 'auto', model: 'qoder-pro', apiBaseUrl: '', apiKey: '', followRoute: null },
      {
        log: (m) => logs.push(m),
        defaultProviders: {
          claude: async (_p, model) => {
            seen.push({ provider: 'claude', model })
            return null
          },
          antigravity: async (_p, model) => {
            seen.push({ provider: 'antigravity', model })
            return '排查qoder标题未更新'
          },
          codex: async (_p, model) => {
            seen.push({ provider: 'codex', model })
            return '不应走到codex'
          }
        }
      }
    )
    assert.equal(agyFallbackTitle, '排查qoder标题未更新')
    assert.deepEqual(seen, [
      { provider: 'claude', model: '' },
      { provider: 'antigravity', model: '' }
    ])
    assert.ok(logs.some((l) => l.includes('antigravity (default chain)')))

    // When both claude and antigravity are unavailable, auto chain continues to codex.
    const codexTitle = await generateSemanticTitle(
      fallbackCtx,
      { enabled: true, provider: 'auto', model: 'qoder-max', apiBaseUrl: '', apiKey: '', followRoute: null },
      {
        defaultProviders: {
          claude: async () => null,
          antigravity: async () => null,
          codex: async (_p, model) => {
            assert.equal(model, '')
            return '终端标题回退修复'
          }
        }
      }
    )
    assert.equal(codexTitle, '终端标题回退修复')

    // Local-only fallback ledger record (`nativeSynced: false`) is preserved and stops redundant re-titling.
    assert.equal(titleNeedsAiUpgrade('qoder'), true)
    assert.equal(titleNeedsAiUpgrade('qoder-cn'), true)
    assert.equal(titleNeedsAiUpgrade('qoder 1a2b3c'), true)
    const fp = computeHomeChatTurnFingerprint({ prompt: '排查 qoder cli 会话自动标题 loading 后未变化的原因' })!
    const localLedger = normalizeTitleLedger({
      version: 1,
      records: {
        'qoder-1': {
          title: '排查qoder标题未更新',
          turnCount: 1,
          updatedAt: 1000,
          settled: true,
          turnFingerprint: fp,
          nativeSynced: false,
          nativeTitleAtWrite: 'qoder'
        }
      }
    })
    assert.equal(localLedger.records['qoder-1']?.nativeSynced, false)
    assert.equal(localLedger.records['qoder-1']?.nativeTitleAtWrite, 'qoder')
    assert.equal(
      titleNeedsAiUpgrade('qoder', localLedger.records['qoder-1'], { isHomeChat: false, turnFingerprint: fp }),
      false
    )

    // Failure retry cooldown backs off exponentially (45s -> 2m -> 10m -> 30m).
    assert.equal(computeTitleRetryCooldownMs(0), 45_000)
    assert.equal(computeTitleRetryCooldownMs(1), 120_000)
    assert.equal(computeTitleRetryCooldownMs(2), 600_000)
    assert.equal(computeTitleRetryCooldownMs(3), 1_800_000)
    assert.equal(computeTitleRetryCooldownMs(8), 1_800_000)
  })
})
