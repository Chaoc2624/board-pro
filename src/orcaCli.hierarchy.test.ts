import { assert, describe, test } from 'orca/testing'
import type { LiveSession } from './protocol'
import {
  INTERRUPTION_RECENCY_WINDOW_MS,
  OPEN_DISPATCH_INTERRUPTION_WINDOW_MS,
  applyWorktreeHierarchy,
  detectSessionInterruption,
  isUserManualCancellation,
  extractSessionIdFromPaneKey,
  extractStructuredFromAskText,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  isNeedsYouStatus,
  isTidyUpBotChat,
  mergeBackfilledBotChats,
  parseInterAgentPrompt,
  parseNeedsYouItem,
  parseTaskStepsPayload,
  shouldFallbackToNextClickCandidate,
  shouldHideStaleCompletedSteps,
  shouldHideStaleTaskSteps,
  shouldRetryClickWithRestoreWindow,
  syncCachedSessionTitle
} from './orcaCli'
import { cleanPromptPreview, compactReply } from './state'

function session(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: 'sess-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: '后端接口服务',
    repo: 'acme-platform',
    paneKey: 'pane-1',
    title: '登录鉴权中间件重构',
    lastAssistantMessage: '方案已写完，请审查。',
    updatedAt: 1000,
    ...overrides
  }
}

describe('orcaCli pure hierarchy, interruption, steps & text helpers', () => {
  test('cleanPromptPreview removes inter-agent envelopes and keeps readable subject or body', () => {
    assert.equal(
      cleanPromptPreview(
        '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 ────\nSubject: Re: 登录问题\n请检查登录超时原因。'
      ),
      '请检查登录超时原因。'
    )
    assert.equal(
      cleanPromptPreview('—— From: ORCA_SESSION_ID:11111111 ———— Subject: Re: 请确认发布窗口'),
      '请确认发布窗口'
    )
    assert.equal(
      cleanPromptPreview(
        '---- From: STRUCTWORKER_22222222\nTo: ORCA_SESSION_ID:33333333\nSubject: 汇总接口改动\n\n接口改动已完成，请复核。'
      ),
      '接口改动已完成，请复核。'
    )
    assert.equal(cleanPromptPreview('──── From: ORCA_SESSION_ID:11111111 ────\nSubject: Re: 检查构建产物'), '检查构建产物')
    assert.equal(
      cleanPromptPreview(
        '──── From: ORCA_SESSION_ID:11111111 (worker_done) ────\nSubject: done\nReply with: orca orchestration reply --id msg_123'
      ),
      ''
    )
    assert.equal(cleanPromptPreview('普通用户问题：请解释这段逻辑。'), '普通用户问题：请解释这段逻辑。')
  })


  test('formatSessionRef normalizes bare and prefixed session ids', () => {
    assert.equal(formatSessionRef('abc-123'), 'orca_session_id:abc-123')
    assert.equal(formatSessionRef('orca_session_id:abc-123'), 'orca_session_id:abc-123')
  })


  test('findChatElementInTree prefers top tab bar sortable and falls back to sidebar outline row without matching panel cards', () => {
    const sampleTree = [
      '69 outline row 完成 · 未读 自动化部署流水线 - 子模块 B 已交卷 model-pro 5m, Text: 自动化部署流水线 - 子模块 B...',
      '257 sortable 未读的代理完成 自动化部署流水线 关闭选项卡 自动化部署流水线',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sampleTree, '自动化部署流水线'), { index: 257, via: 'tab' })

    const sidebarOnlyTree = [
      '69 outline row 完成 自动化部署流水线 - 已交卷',
      '550 text 自动化部署流水线'
    ].join('\n')
    assert.deepEqual(findChatElementInTree(sidebarOnlyTree, '自动化部署流水线'), { index: 69, via: 'sidebar' })

    const panelCardOnly = '550 text 自动化部署流水线'
    assert.equal(findChatElementInTree(panelCardOnly, '自动化部署流水线'), null)
  })


  test('applyWorktreeHierarchy links orchestrated child workers via parentPaneKey and counts live in-session children', () => {
    const coord = session({ id: 'coord', paneKey: 'pane-coord', rawState: 'done' })
    const child = session({ id: 'child', paneKey: 'pane-child', rawState: 'working' })
    const enriched = applyWorktreeHierarchy(
      [coord, child],
      [
        {
          agents: [
            { orcaSessionId: 'coord', paneKey: 'pane-coord', parentPaneKey: null, state: 'done', children: [] },
            {
              orcaSessionId: 'child',
              paneKey: 'pane-child',
              parentPaneKey: 'pane-coord',
              state: 'working',
              children: [
                { state: 'working', membership: 'live' },
                { state: 'done', membership: 'completed' }
              ]
            }
          ]
        }
      ]
    )
    const eCoord = enriched.find((x) => x.id === 'coord')!
    const eChild = enriched.find((x) => x.id === 'child')!
    assert.equal(eCoord.activeChildCount, 1)
    assert.equal(eCoord.hasLiveParent, false)
    assert.equal(eChild.activeChildCount, 1)
    assert.equal(eChild.hasLiveParent, true)
  })


  test('applyWorktreeHierarchy attaches botName and activityTitle and findChatElementInTree matches bot home tab', () => {
    const botSession = session({ id: 'bot-s1', paneKey: 'pane-bot', workspace: '总控助手', title: '总控助手', rawState: 'done' })
    const enriched = applyWorktreeHierarchy(
      [botSession],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: 'bot-s1',
              paneKey: 'pane-bot',
              state: 'done',
              activity: { title: '日常统筹主聊天' }
            }
          ]
        }
      ]
    )
    assert.equal(enriched[0].botName, '总控助手')
    assert.equal(enriched[0].activityTitle, '日常统筹主聊天')

    const botTabTree = `
      746 sortable 日常统筹主聊天, 主聊天：bot 的主要对话。它的记忆、自动化以及他人的请求都会汇集到这里
    `
    assert.deepEqual(findChatElementInTree(botTabTree, '日常统筹主聊天'), { index: 746, via: 'tab' })
  })


  test('parseInterAgentPrompt extracts sender session id, bot name, and mail type', () => {
    const statusEnv =
      '──── From: ORCA_SESSION_ID:11111111-1111-4111-8111-111111111111 (orca_session_id:11111111-1111-4111-8111-111111111111) (status) ──── Subject: Re: test'
    const p1 = parseInterAgentPrompt(statusEnv)
    assert.equal(p1?.mailType, 'status')
    assert.equal(p1?.fromSessionId, '11111111-1111-4111-8111-111111111111')

    const workerEnv =
      '──── From: STRUCTWORKER_22222222-2222-4222-8222-222222222222 (structworker_22222222-2222-4222-8222-222222222222) (worker_done) ──── Subject: done'
    const p2 = parseInterAgentPrompt(workerEnv)
    assert.equal(p2?.mailType, 'worker_done')
    assert.equal(p2?.fromSessionId, undefined)

    const botEnv = '──── From: 总控助手 (bot:总控助手) (question) ──── Subject: hi'
    const p3 = parseInterAgentPrompt(botEnv)
    assert.equal(p3?.mailType, 'question')
    assert.equal(p3?.fromBotName, '总控助手')

    assert.equal(parseInterAgentPrompt('好的，你执行吧'), null)
  })


  test('compactReply strips markdown syntax, truncated file URLs, angle-bracket paths, and unclosed code fences cleanly', () => {
    const text = '### 结论\n已写入 [报告](file:///tmp/a.md) `ok`\n```ts\nconst x = 1\n```'
    const compact = compactReply(text, 80)
    assert.ok(compact.includes('结论'))
    assert.ok(compact.includes('报告'))
    assert.ok(!compact.includes('file:///'))

    // Truncated mid-URL markdown link from Orca agent list preview cap
    const truncated =
      '文档站主控已经严格按发布清单 [release-checklist.md](file:///workspace/docs/%E5%8F%91%E5%B8%83%E6%B8%85%E5%8D%95...'
    const cleaned = compactReply(truncated, 140)
    assert.ok(cleaned.includes('release-checklist.md'))
    assert.ok(!cleaned.includes('file:///'))
    assert.ok(!cleaned.includes('%E5%8F%91'))

    // Angle-bracket link + unclosed code fence
    const angle = '详见 [模板快照](</workspace/ops/snapshot.json>) ```json\n{"a":1'
    const cleanedAngle = compactReply(angle, 140)
    assert.ok(cleanedAngle.includes('模板快照'))
    assert.ok(!cleanedAngle.includes('/workspace/ops'))
  })


  test('multi-hop delegated chain propagates activeChildCount up to Bot and counts unread outgoing questions', () => {
    const botId = '60000001-1111-4111-8111-000000000001'
    const leadId = '60000001-1111-4111-8111-000000000002'
    const siteId = '60000001-1111-4111-8111-000000000003'

    // 2-hop chain: 总控助手 (done) -> 架构主控 (done) -> 文档站改版 (working)
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 7_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'done', updatedAt: 7_010_000 }),
        session({ id: siteId, paneKey: 'p-site', workspace: '文档站', title: '文档站改版', rawState: 'working', updatedAt: 7_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 架构统筹`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'working',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 改版`
            }
          ]
        }
      ],
      [
        // Plus an unread outgoing question from Bot sent 5s ago (target not yet awake)
        {
          id: 'm-unread',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          read: 0,
          created_at: new Date(7_020_000).toISOString()
        }
      ],
      7_025_000
    )

    const bot = enriched.find((s) => s.id === botId)!
    const lead = enriched.find((s) => s.id === leadId)!
    assert.ok((bot.activeChildCount ?? 0) >= 2)
    assert.equal(lead.activeChildCount, 1)
  })


  test('extractSessionIdFromPaneKey, ellipsis click retry detector, and narrow tab / bare sidebar matching work reliably', () => {
    assert.equal(
      extractSessionIdFromPaneKey('structured-agent-session-80000001-1111-4111-8111-000000000002:old-conv-suffix'),
      '80000001-1111-4111-8111-000000000002'
    )
    assert.equal(
      shouldRetryClickWithRestoreWindow(
        "this button's title ends in an ellipsis, so it most likely opens a dialog or sheet that brings the app to the front; nothing was sent. Ask the user before retrying with --restore-window."
      ),
      true
    )
    assert.equal(shouldRetryClickWithRestoreWindow('element not found'), false)
    assert.equal(shouldFallbackToNextClickCandidate('element 441 has no clickable frame; no click was sent'), true)
    assert.equal(shouldFallbackToNextClickCandidate('permission denied'), false)

    // Priority-ordered multi-candidate matching skips offscreen sidebar rows when a tab candidate exists (or vice versa)
    const multiTree = [
      '441 outline row 工作中 多路并行构建与对照测试 - 正在运行',
      '204 sortable 完成 多路并行构建与对照测试 关闭选项卡 多路并行构建与对照测试'
    ].join('\n')
    assert.deepEqual(findChatElementsInTree(multiTree, '多路并行构建与对照测试'), [
      { index: 204, via: 'tab' },
      { index: 441, via: 'sidebar' }
    ])

    // Narrow 8-char ellipsized tab match
    const narrowTabTree = '204 sortable 完成 多路并行构建与对… 关闭选项卡 多路并行构建与对…'
    assert.deepEqual(findChatElementInTree(narrowTabTree, '多路并行构建与对照测试'), { index: 204, via: 'tab' })

    // Bare sidebar outline row without ` - <preview>` suffix (e.g. brand-new chat with empty reply)
    const bareSidebarTree = '88 outline row 工作中 审查看板插件主控 model-pro 1m'
    assert.deepEqual(findChatElementInTree(bareSidebarTree, '审查看板插件主控'), { index: 88, via: 'sidebar' })

    // Multi-tab disambiguation in same workspace (same title, one working + one failed)
    const sameTitleTabsTree = [
      '201 sortable 工作中 Read /Users/demo/.agent/skills/sample-mode/SKILL.md 关闭选项卡 Read /Users/demo/.agent/skills/sample-mode/SKILL.md',
      '202 sortable 失败 Read /Users/demo/.agent/skills/sample-mode/SKILL.md 关闭选项卡 Read /Users/demo/.agent/skills/sample-mode/SKILL.md'
    ].join('\n')
    assert.deepEqual(
      findChatElementsInTree(sameTitleTabsTree, 'Read /Users/demo/.agent/skills/sample-mode/SKILL.md', {
        expectedState: 'failed'
      })[0],
      { index: 202, via: 'tab' }
    )
    assert.deepEqual(
      findChatElementsInTree(sameTitleTabsTree, 'Read /Users/demo/.agent/skills/sample-mode/SKILL.md', {
        expectedState: 'working'
      })[0],
      { index: 201, via: 'tab' }
    )

    // Stateless same-title tabs fall back cleanly to sameTitleIndex / sessionId disambiguation
    const statelessSameTitleTree = [
      '301 sortable Read /Users/demo/.agent/SKILL.md 关闭选项卡 Read /Users/demo/.agent/SKILL.md',
      '302 sortable Read /Users/demo/.agent/SKILL.md 关闭选项卡 Read /Users/demo/.agent/SKILL.md'
    ].join('\n')
    assert.deepEqual(
      findChatElementsInTree(statelessSameTitleTree, 'Read /Users/demo/.agent/SKILL.md', {
        expectedState: 'failed',
        sameTitleIndex: 1
      })[0],
      { index: 302, via: 'tab' }
    )

    const idAnnotatedTree = [
      '401 sortable Read /Users/demo/.agent/SKILL.md (aaa11111-1111-4111-8111-000000000001) 关闭选项卡 Read /Users/demo/.agent/SKILL.md',
      '402 sortable Read /Users/demo/.agent/SKILL.md (bbb22222-2222-4222-8222-000000000002) 关闭选项卡 Read /Users/demo/.agent/SKILL.md'
    ].join('\n')
    assert.deepEqual(
      findChatElementsInTree(idAnnotatedTree, 'Read /Users/demo/.agent/SKILL.md', {
        sessionId: 'bbb22222-2222-4222-8222-000000000002'
      })[0],
      { index: 402, via: 'tab' }
    )

    // Parsed structworker_ and dispatch: handles from mail envelopes
    const swParsed = parseInterAgentPrompt(
      '──── From: STRUCTWORKER_SAMPLE (structworker_80000001-aaaa-4aaa-8aaa-000000000003) (worker_done) ──── ok'
    )
    assert.equal(swParsed?.fromStructWorkerHandle, 'structworker_80000001-aaaa-4aaa-8aaa-000000000003')
    const dispParsed = parseInterAgentPrompt('──── From: DISPATCH (dispatch:ctx_sub_latest) (handoff) ──── hi')
    assert.equal(dispParsed?.fromDispatchHandle, 'dispatch:ctx_sub_latest')
  })


  test('parseNeedsYouItem extracts context, questions, options and recommended index from show events and inline payload', () => {
    const parsedFromEvents = parseNeedsYouItem(
      {
        uid: 'uid-143',
        number: 143,
        title: '审查看板发布确认',
        status: 'needs_you',
        owner: { botId: 'bot-1', name: '🤖 Atlas' },
        chat: { id: 'chat:orca_session_id:dddd0001-0000-4000-8000-000000000001', title: '1211｜优化｜继续' },
        version: 4,
        updatedAt: 2000
      },
      [
        {
          id: 'e1287',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            text: '全部单测与校验均已通过，请拍板是否立即发布。',
            questions: [
              {
                prompt: '是否立即合入 main 并重装 0.4.0？',
                options: [
                  { label: '立即发布 0.4.0', detail: '合入 main 并重启生效' },
                  '暂缓发布 | 保留隔离分支'
                ],
                recommended: 0
              }
            ]
          },
          at: 2000
        },
        {
          id: 'e1288',
          kind: 'status',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: { from: 'in_progress', to: 'needs_you' },
          at: 2000
        }
      ]
    )

    assert.ok(parsedFromEvents)
    assert.equal(parsedFromEvents!.id, 'item:143')
    assert.equal(parsedFromEvents!.botName, '🤖 Atlas')
    assert.equal(parsedFromEvents!.chatId, 'dddd0001-0000-4000-8000-000000000001')
    assert.equal(parsedFromEvents!.context, '全部单测与校验均已通过，请拍板是否立即发布。')
    assert.equal(parsedFromEvents!.questions.length, 1)
    assert.equal(parsedFromEvents!.questions[0].prompt, '是否立即合入 main 并重装 0.4.0？')
    assert.deepEqual(parsedFromEvents!.questions[0].options, [
      { label: '立即发布 0.4.0', detail: '合入 main 并重启生效' },
      { label: '暂缓发布', detail: '保留隔离分支' }
    ])
    assert.equal(parsedFromEvents!.questions[0].recommended, 0)
  })


  test('parseNeedsYouItem strictly rejects non-needs-you live status and transitioned showEvents', () => {
    assert.equal(isNeedsYouStatus('needs_you'), true)
    assert.equal(isNeedsYouStatus('needs-you'), true)
    assert.equal(isNeedsYouStatus('in_progress'), false)
    assert.equal(isNeedsYouStatus('done'), false)
    assert.equal(isNeedsYouStatus('canceled'), false)
    assert.equal(isNeedsYouStatus('waiting'), false)

    // 1. Direct non-needs_you status on raw item must return null immediately.
    for (const status of ['in_progress', 'in-progress', 'done', 'canceled', 'waiting']) {
      const res = parseNeedsYouItem({
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成数据分析工作台',
        status,
        owner: { botId: 'bot-1', name: '🤖 Atlas' },
        version: 8,
        updatedAt: 5000
      })
      assert.equal(res, null, `status=${status} must be rejected`)
    }

    // 2. Even if raw.status is omitted/stale, a newer status transition out of needs_you in showEvents must reject it.
    const transitioned = parseNeedsYouItem(
      {
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成数据分析工作台',
        owner: { botId: 'bot-1', name: '🤖 Atlas' },
        version: 8,
        updatedAt: 5000
      },
      [
        {
          id: 'e1306',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            ask: {
              context: '调研完成',
              questions: [{ prompt: '选哪个方案？', options: [{ label: '方案 A' }], recommended: 0 }]
            }
          },
          at: 3000
        },
        { id: 'e1307', kind: 'status', actor: { kind: 'bot' }, data: { from: 'in_progress', to: 'needs_you' }, at: 3000 },
        { id: 'e1308', kind: 'commented', actor: { kind: 'bot' }, data: { text: 'You said in chat: 2, 1, 1' }, at: 4000 },
        { id: 'e1309', kind: 'status', actor: { kind: 'bot' }, data: { from: 'needs_you', to: 'in_progress' }, at: 4000 }
      ]
    )
    assert.equal(transitioned, null)
  })


  test('parseNeedsYouItem extracts real ev.data.ask.{context, questions} with preserved newlines and falls back to plain multi-line ask text', () => {
    const contextMd = [
      '已完成 `analytics-pipeline` 源码调研（[调研报告](/srv/demo/workspace/report.md)）。',
      '',
      '核心事实：',
      '1. `acme-board` 线上已统一为 TanStack Start + `better-sqlite3`。',
      '2. 现有 `LlmRouter` 原生支持 `jsonMode` 容灾。'
    ].join('\n')

    const parsedAsk = parseNeedsYouItem(
      {
        uid: 'uid-145',
        number: 145,
        title: 'acme-board 集成数据分析工作台',
        status: 'needs_you',
        owner: { botId: 'bot-1', name: '🤖 Atlas' },
        chat: { id: 'dddd0001-0000-4000-8000-000000000002', title: '1211｜探索' },
        // Simulate Orca list returning flattened raw string in `question`
        question: '已完成调研 1. External API Key 怎么选？ - 方案 A - 方案 B',
        version: 6,
        updatedAt: 3000
      },
      [
        {
          id: 'e1306',
          kind: 'commented',
          actor: { kind: 'bot', botId: 'bot-1' },
          data: {
            text: `${contextMd}\n\n1. External API Key 怎么选？\n   - 服务端托管 (recommended)\n   - 浏览器端转发`,
            ask: {
              context: contextMd,
              questions: [
                {
                  prompt: 'External API Key 托管方式怎么选？',
                  options: [{ label: '服务端 .env 托管 Key' }, { label: '仅浏览器端输入 Key 转发' }],
                  recommended: 0
                },
                {
                  prompt: '/topics 页面视觉风格选哪套？',
                  options: [{ label: '沿用 Raycast 暗场视觉体系' }, { label: '单独保留浅色暖纸风格' }],
                  recommended: 0
                },
                {
                  prompt: '底部一键转生产按钮怎么定？',
                  options: [{ label: '按「这次要出」配额生成初稿' }, { label: '固定 4 按钮' }],
                  recommended: 0
                }
              ]
            }
          },
          at: 3000
        },
        { id: 'e1307', kind: 'status', actor: { kind: 'bot' }, data: { from: 'in_progress', to: 'needs_you' }, at: 3000 }
      ]
    )

    assert.ok(parsedAsk)
    assert.equal(parsedAsk!.context, contextMd)
    assert.ok(parsedAsk!.context!.includes('\n\n核心事实：\n1.'))
    assert.equal(parsedAsk!.questions.length, 3)
    assert.equal(parsedAsk!.questions[0].prompt, 'External API Key 托管方式怎么选？')
    assert.equal(parsedAsk!.questions[0].recommended, 0)
    assert.equal(parsedAsk!.questions[1].options.length, 2)
    assert.equal(parsedAsk!.questions[2].options[0].label, '按「这次要出」配额生成初稿')

    // Fallback: plain multi-line text without `ask` object still separates context facts from numbered option questions.
    const plainText = [
      contextMd,
      '',
      '1. External API Key 怎么选？',
      '   - 服务端 .env 托管 (recommended)',
      '   - 仅浏览器端转发',
      '',
      '2. 视觉风格选哪套？',
      '   - 暗场体系',
      '   - 暖纸风格 (recommended)'
    ].join('\n')
    const split = extractStructuredFromAskText(plainText)
    assert.ok(split)
    assert.equal(split!.context, contextMd)
    assert.equal(split!.questions.length, 2)
    assert.equal(split!.questions[0].recommended, 0)
    assert.equal(split!.questions[0].options[0].label, '服务端 .env 托管')
    assert.equal(split!.questions[1].recommended, 1)
    assert.equal(split!.questions[1].options[1].label, '暖纸风格')
  })


  test('syncCachedSessionTitle updates botMetaCache and cachedWorktrees in place so hierarchy never reverts to old title', () => {
    const sid = 'dddd0001-0000-4000-8000-000000000004'
    const botMetaCache = new Map([
      [
        '🤖 Atlas',
        {
          homeChatId: 'home-1',
          titlesById: new Map([[sid, '1211｜探索｜旧标题']]),
          fetchedAt: 1_000
        }
      ]
    ])
    const worktrees = [
      {
        repo: 'Bots',
        bot: '🤖 Atlas',
        botHome: true,
        displayName: '🤖 Atlas',
        agents: [
          {
            orcaSessionId: sid,
            paneKey: `structured-agent-session-${sid}:pane`,
            state: 'done',
            activity: { title: '1211｜探索｜旧标题' }
          }
        ]
      }
    ]
    const nextTitle = '收口迁移改动并升级 CoreKit SDK'
    syncCachedSessionTitle(botMetaCache, worktrees, sid, nextTitle, '🤖 Atlas')

    assert.equal(botMetaCache.get('🤖 Atlas')?.titlesById.get(sid), nextTitle)
    assert.equal(worktrees[0].agents[0].activity?.title, nextTitle)

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: sid,
          workspace: '🤖 Atlas',
          repo: 'Bots',
          paneKey: `structured-agent-session-${sid}:pane`,
          title: '旧列表标题',
          isBotChat: true,
          botName: '🤖 Atlas'
        })
      ],
      worktrees,
      [],
      2_000,
      [],
      [],
      new Map(),
      botMetaCache
    )
    assert.equal(enriched[0].title, nextTitle)
  })


  test('parseTaskStepsPayload supports update_steps, TodoWrite, update_plan and rejects invalid/unrelated payloads', () => {
    const agyRaw = JSON.stringify({
      body: {
        kind: 'tool-call',
        name: 'update_steps',
        input: {
          steps: [
            { title: '调研代码结构', status: 'done' },
            { title: '实现步骤清单 UI', status: 'in_progress' },
            { title: '跳过旧迁移', status: 'cancelled' },
            { title: '真机截图验收', status: 'pending' },
            { title: '失败重试项', status: 'error' },
            { title: '   ', status: 'pending' }
          ]
        }
      }
    })
    assert.deepEqual(parseTaskStepsPayload(agyRaw), [
      { title: '调研代码结构', status: 'done' },
      { title: '实现步骤清单 UI', status: 'in_progress' },
      { title: '跳过旧迁移', status: 'skipped' },
      { title: '真机截图验收', status: 'pending' },
      { title: '失败重试项', status: 'failed' }
    ])

    const claudePayload = {
      body: {
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Read schema', status: 'completed' },
            { content: 'Write SQL query', status: 'in_progress' },
            { title: 'Run tests', status: 'pending' }
          ]
        }
      }
    }
    assert.deepEqual(parseTaskStepsPayload(claudePayload), [
      { title: 'Read schema', status: 'done' },
      { title: 'Write SQL query', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' }
    ])

    const codexPayload = {
      name: 'update_plan',
      input: {
        plan: [
          { step: 'Inspect protocol', status: 'completed' },
          { step: 'Add panel styles', status: 'in-progress' }
        ]
      }
    }
    assert.deepEqual(parseTaskStepsPayload(codexPayload), [
      { title: 'Inspect protocol', status: 'done' },
      { title: 'Add panel styles', status: 'in_progress' }
    ])

    assert.deepEqual(parseTaskStepsPayload('not-valid-json{'), [])
    assert.deepEqual(parseTaskStepsPayload(null), [])
    assert.deepEqual(parseTaskStepsPayload({ body: { name: 'read_file', input: { steps: [{ title: 'x', status: 'done' }] } } }), [])
    assert.deepEqual(parseTaskStepsPayload({ body: { name: 'update_steps', input: { steps: [] } } }), [])
  })


  test('shouldHideStaleTaskSteps & shouldHideStaleCompletedSteps filter older-turn checklists without hurting active turns', () => {
    const allDone = [
      { title: '安装路由过滤服务', status: 'done' as const },
      { title: '更新服务配置手册', status: 'skipped' as const }
    ]
    const inFlight = [
      { title: '启动探针与样本抓取', status: 'in_progress' as const },
      { title: '汇总阶段一结论', status: 'pending' as const }
    ]

    // 1. Previous-turn 100%-settled checklist (e.g. a completed multi-step turn) is ALWAYS hidden once a newer turn exists,
    //    even when rawState is 'done' (waiting on child worker) and derivedTurnItemId is null.
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'working', 'turn-1', 'turn-2'), true)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'done', 'turn-1', null, 'turn-2'), true)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'waiting', 'turn-1', null, 'turn-2'), true)

    // 2. Current-turn checklist (matching derivedTurnItemId or latestTurnItemId) is preserved.
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'working', 'turn-2', 'turn-2'), false)
    assert.equal(shouldHideStaleCompletedSteps(allDone, 'done', 'turn-2', null, 'turn-2'), false)
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-2',
        derivedTurnItemId: 'turn-2',
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 70, ordinal: 30, rowId: 100 },
        latestTurnPos: { sequence: 3, ordinal: 2, rowId: 50 },
        latestUserPromptPos: { sequence: 2, ordinal: 1, rowId: 49 }
      }),
      false
    )

    // 3. Multi-turn home chat where an older unfinished checklist was followed by a brand-new real human prompt -> hidden.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 434, ordinal: 100, rowId: 500 },
        latestTurnPos: { sequence: 612, ordinal: 150, rowId: 700 },
        latestUserPromptPos: { sequence: 611, ordinal: 149, rowId: 699 }
      }),
      true
    )

    // 4. Even before the new `kind='turn'` row is materialized, a newer real user prompt hides the previous turn's steps immediately.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-1',
        stepPos: { sequence: 2436, ordinal: 866, rowId: 84913 },
        latestTurnPos: { sequence: 2400, ordinal: 850, rowId: 84800 },
        latestUserPromptPos: { sequence: 2986, ordinal: 1023, rowId: 96795 }
      }),
      true
    )

    // 5. Active coordinator subtask woken up by a child worker's Agent Mail (new turn created, NO newer human prompt) keeps its in-flight checklist.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: inFlight,
        stepTurnItemId: 'turn-1',
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 70, ordinal: 30, rowId: 96904 },
        latestTurnPos: { sequence: 125, ordinal: 52, rowId: 97000 },
        latestUserPromptPos: null
      }),
      false
    )

    // 6. Fallback when turn_item_id is absent: compare sequence/ordinal/rowId against latest turn.
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: null,
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 100, ordinal: 20, rowId: 300 },
        latestTurnPos: { sequence: 200, ordinal: 40, rowId: 400 },
        latestUserPromptPos: null
      }),
      true
    )
    assert.equal(
      shouldHideStaleTaskSteps({
        steps: allDone,
        stepTurnItemId: null,
        derivedTurnItemId: null,
        latestTurnItemId: 'turn-2',
        stepPos: { sequence: 250, ordinal: 50, rowId: 450 },
        latestTurnPos: { sequence: 200, ordinal: 40, rowId: 400 },
        latestUserPromptPos: { sequence: 199, ordinal: 39, rowId: 399 }
      }),
      false
    )
  })


  test('detectSessionInterruption classifies quota/network/cancelled/failed/stalled accurately with zero false positives', () => {
    // 1. Quota reached (including prioritizing quota over generic failure)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'Individual quota reached. Please try again later.'
      })?.kind,
      'quota'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Error 429: rate limit exceeded'
      })?.label,
      'Quota limit'
    )

    // 2. Network / restart / timeout
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'There was a network issue. Please try again.'
      })?.kind,
      'network'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Connection reset due to server restart'
      })?.label,
      'Network error'
    )

    // 3. Passive interrupted vs Scheme A explicit manual cancellation
    // Passive interruption (interrupted flag without manual cancel outcome, DB state=interrupted, stopped without reporting) -> Unread ('cancelled')
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        interrupted: true,
        lastAssistantMessage: ''
      })?.kind,
      'cancelled'
    )
    assert.equal(
      isUserManualCancellation({
        rawState: 'done',
        interrupted: true,
        lastAssistantMessage: ''
      }),
      false
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnState: 'interrupted'
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Worker stopped without reporting.'
      })?.kind,
      'cancelled'
    )

    // 3b. Scheme A explicit manual stop/cancellation (outcome=cancellation/cancelled/aborted, DB orca:stop, or "interrupted by user")
    //     -> NOT an abnormal interruption (returns undefined) and flagged via `isUserManualCancellation === true` so it goes to Done, not Unread.
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        dbTurnOutcome: 'cancellation',
        dbTurnState: 'interrupted',
        interrupted: true,
        lastAssistantMessage: '部分输出'
      }),
      undefined
    )
    assert.equal(
      isUserManualCancellation({
        rawState: 'done',
        turnOutcome: 'cancellation',
        dbTurnOutcome: 'cancellation',
        dbTurnState: 'interrupted',
        interrupted: true,
        lastAssistantMessage: '部分输出'
      }),
      true
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        manualCancelled: true,
        dbTurnState: 'interrupted',
        lastAssistantMessage: '已停止生成'
      }),
      undefined
    )
    assert.equal(
      isUserManualCancellation({
        rawState: 'done',
        manualCancelled: true,
        dbTurnState: 'interrupted',
        lastAssistantMessage: '已停止生成'
      }),
      true
    )
    assert.equal(
      isUserManualCancellation({
        rawState: 'done',
        lastAssistantMessage: 'Turn was cancelled — interrupted by user.'
      }),
      true
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Turn was cancelled — interrupted by user.'
      }),
      undefined
    )

    // 3c. Passive error/crash/quota ALWAYS overrides cancellation outcome (never misclassified as manual stop)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        statusErrorText: 'Antigravity stopped while this response was in progress. You can continue in this conversation.',
        lastAssistantMessage: '部分输出'
      })?.kind,
      'failed'
    )
    assert.equal(
      isUserManualCancellation({
        rawState: 'done',
        turnOutcome: 'cancellation',
        statusErrorText: 'Antigravity stopped while this response was in progress.'
      }),
      false
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        lastAssistantMessage: 'Individual quota reached. Please try again later.'
      })?.kind,
      'quota'
    )

    // 4. Generic execution failure & live Orca crash/interruption signals
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure',
        lastAssistantMessage: 'Unexpected tool crash'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'failure'
      })?.label,
      'Failed'
    )

    // 4b. Real Orca Antigravity crash payload: mainAgent.outcome='interruption', mainAgent.state='done',
    //     activity.status='failed', dbTurnState='interrupted', normal lastAssistantMessage + statusErrorText.
    const agCrash = detectSessionInterruption({
      rawState: 'done',
      interrupted: false,
      mainAgentOutcome: 'interruption',
      turnState: 'done',
      dbTurnState: 'interrupted',
      activityStatus: 'failed',
      statusErrorText: 'Antigravity stopped while this response was in progress. You can continue in this conversation.',
      lastAssistantMessage: '继续推进第二阶段 UI 渲染层改造…'
    })
    assert.equal(agCrash?.kind, 'failed')
    assert.equal(agCrash?.label, 'Failed')
    assert.equal(
      agCrash?.detail,
      'Antigravity stopped while this response was in progress. You can continue in this conversation.'
    )

    // 4c. dbTurnState='interrupted' is NOT shadowed by ps.mainAgent.state='done'
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnState: 'done',
        dbTurnState: 'interrupted',
        lastAssistantMessage: '部分输出'
      })?.kind,
      'cancelled'
    )

    // 4d. Text fallback & strong system error penetration for `stopped while in progress` / `Worker lost` / `exited` / `failed`
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'success',
        lastAssistantMessage: 'Antigravity stopped while this response was in progress. You can continue in this conversation.'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: 'Worker lost without reporting Worker structworker sample01'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        workerState: 'process_exited',
        workerLastError: "The worker's chat was closed in Orca"
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        workerState: 'lost',
        lastAssistantMessage: 'Working on SwiftUI view'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        workerState: 'exited',
        lastAssistantMessage: 'Working on tests'
      })?.kind,
      'failed'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        activityStatus: 'failed',
        lastAssistantMessage: 'Normal partial response'
      })?.kind,
      'failed'
    )

    // 5. Stalled checklist steps (ONLY when no explicit success outcome and within 12h recency window)
    const now = 1_797_000_000_000
    const stalled = detectSessionInterruption({
      rawState: 'done',
      lastAssistantMessage: '正在处理中',
      updatedAt: now - 30 * 60 * 1000,
      now,
      taskSteps: [
        { title: '读取代码', status: 'done' },
        { title: '写入接口改动', status: 'in_progress' }
      ]
    })
    assert.equal(stalled?.kind, 'stalled')
    assert.equal(stalled?.label, 'Stalled')
    assert.equal(stalled?.detail, '写入接口改动')

    // 5b. Explicit success outcome (`turnOutcome`/`mainAgentOutcome`/`dbTurnOutcome === 'success'`) NEVER triggers stalled even with leftover `in_progress` steps
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [
          { title: '安装工具', status: 'done' },
          { title: '验证连接状态与权限开关', status: 'in_progress' }
        ]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        mainAgentOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [{ title: '收尾步骤', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'success',
        lastAssistantMessage: '已完成全部配置与校验。',
        updatedAt: now - 10 * 60 * 1000,
        now,
        taskSteps: [{ title: '收尾步骤', status: 'in_progress' }]
      }),
      undefined
    )
    // Strong quota/network system errors still surface even when outcome says success (within 12h)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'success',
        lastAssistantMessage: 'Individual quota reached. Please try again later.',
        updatedAt: now - 10 * 60 * 1000,
        now
      })?.kind,
      'quota'
    )

    // 5c. 12-hour recency guardrail: stale sessions >12h NEVER report interruption (e.g., 11-day-old cancelled session)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        interrupted: true,
        turnOutcome: 'cancellation',
        lastAssistantMessage: 'Individual quota reached',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS - 1,
        now
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        updatedAt: now - 11 * 24 * 60 * 60 * 1000,
        now
      }),
      undefined
    )
    // Within 12h passive interruption still triggers normally
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnState: 'interrupted',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS + 60_000,
        now
      })?.kind,
      'cancelled'
    )
    // Exception: active unclosed openDispatchId preserves passive interruption detection within 24h cap, then expires
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnState: 'interrupted',
        openDispatchId: 'ctx_active_worker',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS - 2 * 60 * 60 * 1000,
        now
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        openDispatchId: 'ctx_ancient_worker',
        updatedAt: now - OPEN_DISPATCH_INTERRUPTION_WINDOW_MS - 1,
        now
      }),
      undefined
    )

    // 6. Zero false positives: working, active children, waiting/blocked, normal done, or long technical reply mentioning rate limit / network error
    assert.equal(
      detectSessionInterruption({
        rawState: 'working',
        interrupted: true,
        turnOutcome: 'failure',
        lastAssistantMessage: 'Individual quota reached'
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        activeChildCount: 1,
        interrupted: true
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'waiting',
        taskSteps: [{ title: '等待确认', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'blocked',
        taskSteps: [{ title: '等待审批', status: 'in_progress' }]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage: '已完成全部修改，所有单测全绿。',
        taskSteps: [
          { title: '实现功能', status: 'done' },
          { title: '运行单测', status: 'done' }
        ]
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'success',
        lastAssistantMessage:
          '已完成重试中间件重构，现在可以优雅处理 network error、connection reset 和 rate limit 场景：\n```ts\nretry({ onError: "network error" })\n```\n已验证所有单元测试通过。'
      }),
      undefined
    )
  })


  test('B1: mergeBackfilledBotChats backfills open non-Tidy-up <=14d Bot chats with complete replies and strictly deduplicates against agent list', () => {
    const D = 24 * 60 * 60 * 1000
    const now = 1_797_085_000_000
    const live = [
      session({
        id: 'live-bot-1',
        workspace: 'Echo',
        repo: 'Bots',
        isBotChat: true,
        botName: 'Echo',
        agent: 'antigravity',
        rawState: 'working',
        title: '排查索引服务 CPU 占用异常',
        updatedAt: now - 10_000
      })
    ]
    const worktrees = [
      { worktreeId: 'folder:echo-home', repo: 'Bots', bot: 'Echo', botHome: true, displayName: 'Echo', agents: [] },
      { worktreeId: 'folder:trace', repo: 'Bots', bot: 'Trace Bot', botHome: true, displayName: 'Trace Bot', agents: [] }
    ]
    const botMeta = new Map([
      [
        'Echo',
        {
          homeChatId: 'home-1',
          titlesById: new Map<string, string>(),
          fetchedAt: now,
          chats: [
            // Duplicate of live session -> MUST NOT produce a second card
            {
              id: 'orca_session_id:live-bot-1',
              title: '排查索引服务 CPU 占用异常',
              lastActivityAt: now - 10_000,
              lastAsked: '检查目录',
              lastSaid: '已经全部盘点完。',
              home: false,
              closed: false
            },
            // Valid offline open chat -> MUST be backfilled
            {
              id: 'offline-open-1',
              title: '边缘节点配置使用说明',
              lastActivityAt: now - 3 * D,
              lastAsked: '怎么用',
              lastSaid: '收到！现在客户端刷新节点列表就能看到整理后的 12 个区域配置。',
              home: false,
              closed: false
            },
            // Closed chat -> MUST be skipped
            {
              id: 'offline-closed',
              title: '已关闭聊天',
              lastActivityAt: now - D,
              lastAsked: '问',
              lastSaid: '完整回复内容。',
              home: false,
              closed: true
            },
            // Tidy-up chat -> MUST be skipped
            {
              id: 'offline-tidy-1',
              title: 'Tidy-up',
              lastActivityAt: now - D,
              lastAsked: 'Tidy-up: tidy your memory',
              lastSaid: 'Done tidying.',
              home: false,
              closed: false
            },
            // Empty / silent reply -> MUST be skipped
            {
              id: 'offline-empty',
              title: '未回复',
              lastActivityAt: now - D,
              lastAsked: '问',
              lastSaid: 'NO_REPLY',
              home: false,
              closed: false
            },
            // Older than 14 days -> MUST be skipped
            {
              id: 'offline-old-15d',
              title: '半个月前旧聊天',
              lastActivityAt: now - 15 * D,
              lastAsked: '旧问',
              lastSaid: '半个月前的完整回复。',
              home: false,
              closed: false
            }
          ]
        }
      ],
      [
        'Trace Bot',
        {
          homeChatId: null,
          titlesById: new Map<string, string>(),
          fetchedAt: now,
          chats: [
            {
              id: 'trace-offline-1',
              title: '线上异常告警复核',
              lastActivityAt: now - 5 * D,
              lastAsked: '查告警',
              lastSaid: '### 线上异常告警复核报告：全部正常。',
              home: false,
              closed: false
            }
          ]
        }
      ]
    ])
    const merged = mergeBackfilledBotChats(
      live,
      worktrees,
      botMeta,
      new Map([
        ['Echo', 'antigravity'],
        ['Trace Bot', 'claude']
      ]),
      now
    )
    assert.equal(isTidyUpBotChat('Tidy-up', null), true)
    assert.equal(isTidyUpBotChat('普通标题', 'Tidy-up: tidy memory'), true)
    assert.equal(isTidyUpBotChat('正常讨论', '帮我看一下'), false)

    assert.deepEqual(
      merged.map((s) => s.id),
      ['live-bot-1', 'offline-open-1', 'trace-offline-1']
    )
    const echoOff = merged[1]
    assert.equal(echoOff.isBackfilledBotChat, true)
    assert.equal(echoOff.isBotChat, true)
    assert.equal(echoOff.botName, 'Echo')
    assert.equal(echoOff.worktreeId, 'folder:echo-home')
    assert.equal(echoOff.rawState, 'done')
    assert.equal(merged[2].agent, 'claude')
    assert.equal(merged[2].worktreeId, 'folder:trace')
  })


  test('self-threaded worker question (thread_id === id) NEVER hijacks run:<id> coordinator or attaches sibling workers as children', () => {
    const coordId = 'aaaa1111-1111-4111-8111-111111111111'
    const workerAId = 'bbbb2222-2222-4222-8222-222222222222'
    const workerBId = 'cccc3333-3333-4333-8333-333333333333'
    const runId = 'run_shared1234'

    const enriched = applyWorktreeHierarchy(
      [
        session({ id: coordId, paneKey: `p:${coordId}`, title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 9_000_000 }),
        session({ id: workerAId, paneKey: `p:${workerAId}`, title: '任务A', workspace: 'worker-a', rawState: 'done', updatedAt: 9_010_000 }),
        session({ id: workerBId, paneKey: `p:${workerBId}`, title: '任务B', workspace: 'worker-b', rawState: 'working', updatedAt: 9_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: coordId, paneKey: `p:${coordId}`, state: 'done' }] },
        { agents: [{ orcaSessionId: workerAId, paneKey: `p:${workerAId}`, state: 'done' }] },
        { agents: [{ orcaSessionId: workerBId, paneKey: `p:${workerBId}`, state: 'working' }] }
      ],
      [
        // Root question from workerA with thread_id === id (real Orca inbox shape!)
        {
          id: 'msg_q_root',
          type: 'question',
          from_handle: 'dispatch:ctx_worker_a',
          to_handle: `run:${runId}`,
          thread_id: 'msg_q_root',
          created_at: new Date(9_001_000).toISOString()
        },
        // Coordinator reply on the same thread
        {
          id: 'msg_q_reply',
          type: 'status',
          from_handle: `run:${runId}`,
          to_handle: 'dispatch:ctx_worker_a',
          thread_id: 'msg_q_root',
          created_at: new Date(9_002_000).toISOString()
        },
        // Direct status from real coordinator session to sibling workerB
        {
          id: 'msg_coord_to_b',
          type: 'status',
          from_handle: `orca_session_id:${coordId}`,
          to_handle: 'dispatch:ctx_worker_b',
          thread_id: null,
          created_at: new Date(9_005_000).toISOString()
        }
      ],
      9_030_000,
      [
        {
          dispatchId: 'ctx_worker_a',
          runId,
          workerState: 'succeeded',
          dispatchStatus: 'completed',
          agentTerminalHandle: 'structworker_a',
          resource: { endpointIncarnation: `structured:${workerAId}` }
        },
        {
          dispatchId: 'ctx_worker_b',
          runId,
          workerState: 'ready',
          dispatchStatus: 'dispatched',
          agentTerminalHandle: 'structworker_b',
          resource: { endpointIncarnation: `structured:${workerBId}` }
        }
      ],
      [{ id: runId, objective: '共享 Run', coordinator_handle: null }]
    )

    const coord = enriched.find((x) => x.id === coordId)!
    const workerA = enriched.find((x) => x.id === workerAId)!
    const workerB = enriched.find((x) => x.id === workerBId)!

    // Worker A MUST NOT hijack run:<id> and MUST NOT claim sibling Worker B as its child!
    assert.equal(workerA.activeChildCount ?? 0, 0)
    assert.equal(workerA.activeChildSessionIds, undefined)
    assert.equal(workerA.parentSessionId, coordId)
    assert.notEqual(workerB.parentSessionId, workerAId)

    // Real coordinator MUST own run:<id> and see active sibling Worker B as its child.
    assert.equal(workerB.parentSessionId, coordId)
    assert.equal(coord.activeChildCount, 1)
    assert.deepEqual(coord.activeChildSessionIds, [workerBId])
  })


  test('self-referencing inbox question thread_id NEVER binds run:<id> to a child worker, and closed dispatches reopened by human never hop parents', () => {
    const coordId = 'c0000001-1111-4111-8111-000000000001'
    const oldWorkerSwitchId = 'c0000001-1111-4111-8111-000000000002'
    const reopenedWorkerFeatId = 'c0000001-1111-4111-8111-000000000003'
    const activeWorkerA = 'c0000001-1111-4111-8111-000000000004'
    const activeWorkerB = 'c0000001-1111-4111-8111-000000000005'
    const activeWorkerC = 'c0000001-1111-4111-8111-000000000006'

    const coordPane = `structured-agent-session-${coordId}:p-coord`
    const sessions = [
      session({ id: coordId, paneKey: coordPane, workspace: '总控助手', repo: 'Bots', isBotChat: true, botName: '总控助手', rawState: 'done', updatedAt: 20_000_000 }),
      session({ id: oldWorkerSwitchId, paneKey: `structured-agent-session-${oldWorkerSwitchId}:p-sw`, workspace: 'Switch model task', rawState: 'done', updatedAt: 19_000_000 }),
      session({ id: reopenedWorkerFeatId, paneKey: `structured-agent-session-${reopenedWorkerFeatId}:p-feat`, workspace: 'Feature follow-up task', rawState: 'working', updatedAt: 20_050_000 }),
      session({ id: activeWorkerA, paneKey: `structured-agent-session-${activeWorkerA}:p-a`, workspace: 'worker-a', rawState: 'working', updatedAt: 20_040_000 }),
      session({ id: activeWorkerB, paneKey: `structured-agent-session-${activeWorkerB}:p-b`, workspace: 'worker-b', rawState: 'working', updatedAt: 20_030_000 }),
      session({ id: activeWorkerC, paneKey: `structured-agent-session-${activeWorkerC}:p-c`, workspace: 'worker-c', rawState: 'working', updatedAt: 20_020_000 })
    ]

    const worktrees = [
      {
        repo: 'Bots',
        bot: '总控助手',
        botHome: true,
        agents: [{ orcaSessionId: coordId, paneKey: coordPane, state: 'done', prompt: '主人普通追问，不是 worker_done' }]
      },
      {
        repo: 'board-pro',
        agents: [
          { orcaSessionId: oldWorkerSwitchId, paneKey: `structured-agent-session-${oldWorkerSwitchId}:p-sw`, parentPaneKey: null, state: 'done', prompt: '──── From: RUN:RUN_AAAA00000001 (run:run_aaaa00000001) (status) ──── Re: Question' },
          { orcaSessionId: reopenedWorkerFeatId, paneKey: `structured-agent-session-${reopenedWorkerFeatId}:p-feat`, parentPaneKey: null, state: 'working', prompt: '/correct sample feedback' },
          { orcaSessionId: activeWorkerA, paneKey: `structured-agent-session-${activeWorkerA}:p-a`, parentPaneKey: coordPane, state: 'working', prompt: `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour coordinator's Orca session ID is: orca_session_id:${coordId}\nYour task ID is: task_a` },
          { orcaSessionId: activeWorkerB, paneKey: `structured-agent-session-${activeWorkerB}:p-b`, parentPaneKey: coordPane, state: 'working', prompt: `You are working inside Orca, a multi-agent IDE. Your task ID is: task_b` },
          { orcaSessionId: activeWorkerC, paneKey: `structured-agent-session-${activeWorkerC}:p-c`, parentPaneKey: null, state: 'working', prompt: `You are working inside Orca, a multi-agent IDE. Your coordinator's Orca session ID is: orca_session_id:${coordId}\nYour task ID is: task_c` }
        ]
      }
    ]

    const workers = [
      { dispatchId: 'ctx_sw', runId: 'run_aaaa00000001', dispatchStatus: 'completed', workerState: 'succeeded', agentTerminalHandle: 'structworker_sw', resource: { endpointIncarnation: `structured:${oldWorkerSwitchId}` } },
      { dispatchId: 'ctx_feat', runId: 'run_aaaa00000001', dispatchStatus: 'completed', workerState: 'succeeded', agentTerminalHandle: 'structworker_feat', resource: { endpointIncarnation: `structured:${reopenedWorkerFeatId}` } },
      { dispatchId: 'ctx_a', runId: 'run_aaaa00000001', dispatchStatus: 'dispatched', workerState: 'ready', agentTerminalHandle: 'structworker_a', resource: { endpointIncarnation: `structured:${activeWorkerA}` } },
      { dispatchId: 'ctx_b', runId: 'run_aaaa00000001', dispatchStatus: 'dispatched', workerState: 'ready', agentTerminalHandle: 'structworker_b', resource: { endpointIncarnation: `structured:${activeWorkerB}` } },
      { dispatchId: 'ctx_c', runId: 'run_aaaa00000001', dispatchStatus: 'dispatched', workerState: 'ready', agentTerminalHandle: 'structworker_c', resource: { endpointIncarnation: `structured:${activeWorkerC}` } }
    ]

    // Coordinator handle is null (just like live Orca run-list!), and the root question self-references `thread_id === id`.
    const runs = [{ id: 'run_aaaa00000001', objective: 'Board Pro', coordinator_handle: null }]
    const inbox = [
      {
        id: 'msg_q_self',
        thread_id: 'msg_q_self',
        type: 'question',
        from_handle: 'dispatch:ctx_sw',
        to_handle: 'run:run_aaaa00000001',
        sender_pane_key: null,
        read: 1,
        created_at: new Date(19_500_000).toISOString()
      },
      {
        id: 'msg_feat_done',
        thread_id: null,
        type: 'worker_done',
        from_handle: 'structworker_feat',
        to_handle: 'run:run_aaaa00000001',
        sender_pane_key: `structured-agent-session-${reopenedWorkerFeatId}:p-feat`,
        read: 1,
        created_at: new Date(19_800_000).toISOString()
      }
    ]

    const enriched = applyWorktreeHierarchy(sessions, worktrees, inbox, 20_060_000, workers, runs)
    const coord = enriched.find((s) => s.id === coordId)!
    const oldSw = enriched.find((s) => s.id === oldWorkerSwitchId)!
    const feat = enriched.find((s) => s.id === reopenedWorkerFeatId)!
    const wa = enriched.find((s) => s.id === activeWorkerA)!
    const wb = enriched.find((s) => s.id === activeWorkerB)!
    const wc = enriched.find((s) => s.id === activeWorkerC)!

    // 1. Completed worker `oldSw` MUST NOT hijack `run_aaaa00000001` or show fake waiting children.
    assert.equal(oldSw.activeChildCount, 0)
    // 2. Real coordinator owns all 3 active dispatched workers (including worker C whose parentPaneKey is null).
    assert.equal(coord.activeChildCount, 3)
    assert.equal(wa.parentSessionId, coordId)
    assert.equal(wb.parentSessionId, coordId)
    assert.equal(wc.parentSessionId, coordId)
    // 3. Reopened human turn after closed dispatch stays an independent root card and NEVER hops under `oldSw`.
    assert.equal(feat.parentSessionId, undefined)
  })

})
