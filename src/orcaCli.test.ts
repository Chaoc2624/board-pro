import { assert, describe, test } from 'orca/testing'
import {
  applyWorktreeHierarchy,
  createOrcaCliAdapter,
  isCliTerminalPaneKey,
  isTidyUpBotChat,
  parseAgentListRows,
  resolveAgentSessionKind,
  type BotChatsMeta
} from './orcaCli'
import type { LiveSession } from './protocol'

const LONG_TIDY_UP_PROMPT =
  'Tidy-up: tidy your memory using your chats since your last tidy-up. You have no tools in this run: everything you need is below, and Orca writes your files from your reply. - Keep MEMORY.md a short in'

describe('Tidy-up internal Bot chat filtering across live fast/slow tracks', () => {
  test('isTidyUpBotChat matches short/long Tidy-up titles, activityTitle and prompts without false positives', () => {
    assert.equal(isTidyUpBotChat('Tidy-up'), true)
    assert.equal(isTidyUpBotChat('Tidy up'), true)
    assert.equal(isTidyUpBotChat('tidy-up'), true)
    assert.equal(isTidyUpBotChat(LONG_TIDY_UP_PROMPT), true)
    assert.equal(isTidyUpBotChat('普通标题', 'Tidy-up: tidy memory'), true)
    assert.equal(isTidyUpBotChat({ title: 'Nova', activityTitle: 'Tidy-up' }), true)
    assert.equal(isTidyUpBotChat({ title: 'Nova', activityTitle: 'Home', prompt: LONG_TIDY_UP_PROMPT }), true)

    // Legitimate conversations mentioning tidy-up must NEVER be filtered out.
    assert.equal(
      isTidyUpBotChat('任务：落地 Tidy-up 实时过滤、历史脏记录清理与诚实降级提示并发布 Board Pro v0.8.14'),
      false
    )
    assert.equal(isTidyUpBotChat('Tidy-up filter bug fix', 'Please fix tidy-up filtering'), false)
    assert.equal(isTidyUpBotChat('正常讨论', '帮我看一下 tidy-up 的逻辑'), false)
    assert.equal(isTidyUpBotChat({ title: '每日自动化巡检', activityTitle: '服务健康检查', prompt: '执行每日巡检' }), false)
  })

  test('parseAgentListRows filters short & 200-char Tidy-up rows while keeping background Bot topics', () => {
    const { sessions, liveIds } = parseAgentListRows({
      agents: [
        {
          orcaSessionId: 'tidy-short-1',
          kind: 'chat',
          agent: 'antigravity',
          state: 'working',
          worktreeId: 'folder:bot-nova',
          workspace: 'Nova',
          repo: 'Bots',
          paneKey: 'agent_session_background:tidy-short-1',
          title: 'Tidy-up',
          updatedAt: 1000
        },
        {
          orcaSessionId: 'tidy-long-2',
          kind: 'chat',
          agent: 'antigravity',
          state: 'working',
          worktreeId: 'folder:bot-nova',
          workspace: 'Nova',
          repo: 'Bots',
          paneKey: 'agent_session_background:tidy-long-2',
          title: LONG_TIDY_UP_PROMPT,
          updatedAt: 1100
        },
        {
          orcaSessionId: 'bg-topic-1',
          kind: 'chat',
          agent: 'antigravity',
          state: 'done',
          worktreeId: 'folder:bot-nova',
          workspace: 'Nova',
          repo: 'Bots',
          paneKey: 'agent_session_background:bg-topic-1',
          title: '每日自动化巡检报告',
          lastAssistantMessage: '所有服务健康正常。',
          updatedAt: 1200
        },
        {
          orcaSessionId: 'normal-tidy-task',
          kind: 'chat',
          agent: 'codex',
          state: 'working',
          worktreeId: 'wt-board',
          workspace: 'fix-tidyup',
          repo: 'board-pro',
          paneKey: 'pane:normal-tidy-task',
          title: '修复 Tidy-up 过滤与降级提示',
          updatedAt: 1300
        }
      ]
    })

    assert.deepEqual(
      sessions.map((s) => s.id),
      ['bg-topic-1', 'normal-tidy-task']
    )
    assert.equal(liveIds.has('tidy-short-1'), false)
    assert.equal(liveIds.has('tidy-long-2'), false)
    assert.equal(liveIds.has('bg-topic-1'), true)
    assert.equal(liveIds.has('normal-tidy-task'), true)
  })

  test('applyWorktreeHierarchy filters Tidy-up discovered via worktree ps activity/prompt or botMeta and keeps real background topics', () => {
    const rawSessions: LiveSession[] = [
      {
        id: 'bot-home-real',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: 'pane:nova-home',
        title: 'Nova',
        lastAssistantMessage: '主聊天就绪',
        updatedAt: 2000
      },
      {
        id: 'bot-tidy-hidden-title',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: 'agent_session_background:bot-tidy-hidden-title',
        title: 'Nova',
        lastAssistantMessage: '',
        updatedAt: 2100
      },
      {
        id: 'bot-tidy-from-meta',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: 'agent_session_background:bot-tidy-from-meta',
        title: 'Nova',
        lastAssistantMessage: '',
        updatedAt: 2150
      },
      {
        id: 'bot-bg-automation',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: 'agent_session_background:bot-bg-automation',
        title: 'Nova',
        lastAssistantMessage: '巡检完成，无异常。',
        updatedAt: 2200
      }
    ]

    const worktrees = [
      {
        worktreeId: 'folder:bot-nova',
        repo: 'Bots',
        bot: 'Nova',
        botHome: true,
        displayName: 'Nova',
        agents: [
          {
            orcaSessionId: 'bot-home-real',
            paneKey: 'pane:nova-home',
            activity: { title: 'Home' },
            prompt: '今天进度怎么样'
          },
          {
            orcaSessionId: 'bot-tidy-hidden-title',
            paneKey: 'agent_session_background:bot-tidy-hidden-title',
            activity: { title: 'Tidy-up' },
            prompt: LONG_TIDY_UP_PROMPT
          },
          {
            orcaSessionId: 'bot-tidy-from-meta',
            paneKey: 'agent_session_background:bot-tidy-from-meta',
            activity: { title: 'Nova' },
            prompt: ''
          },
          {
            orcaSessionId: 'bot-bg-automation',
            paneKey: 'agent_session_background:bot-bg-automation',
            activity: { title: '每日自动化巡检' },
            prompt: '执行例行巡检'
          }
        ]
      }
    ]

    const botMeta = new Map<string, BotChatsMeta>([
      [
        'Nova',
        {
          homeChatId: 'bot-home-real',
          titlesById: new Map([
            ['bot-home-real', 'Home'],
            ['bot-tidy-from-meta', 'Tidy-up: tidy your memory'],
            ['bot-bg-automation', '每日自动化巡检']
          ]),
          fetchedAt: 3000
        }
      ]
    ])

    const enriched = applyWorktreeHierarchy(
      rawSessions,
      worktrees,
      [],
      3000,
      [],
      [],
      new Map(),
      botMeta
    )
    assert.deepEqual(
      enriched.map((s) => s.id),
      ['bot-home-real', 'bot-bg-automation']
    )
    assert.equal(enriched[0].isHomeChat, true)
    assert.equal(enriched[1].title, '每日自动化巡检')
  })

  test('listSessions filters Tidy-up consistently on both slow and fast tracks while preserving real background Bot chats', async () => {
    const now = Date.now()
    const cli = createOrcaCliAdapter({
      async runOrcaJson(args) {
        const key = args.slice(0, 2).join(' ')
        if (key === 'agent list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: 'slow-fast-tidy-long',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'working',
                  worktreeId: 'folder:bot-echo',
                  workspace: 'Echo',
                  repo: 'Bots',
                  paneKey: 'agent_session_background:slow-fast-tidy-long',
                  title: LONG_TIDY_UP_PROMPT,
                  updatedAt: now - 10_000
                },
                {
                  orcaSessionId: 'slow-fast-tidy-ps-only',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'working',
                  worktreeId: 'folder:bot-echo',
                  workspace: 'Echo',
                  repo: 'Bots',
                  paneKey: 'agent_session_background:slow-fast-tidy-ps-only',
                  title: 'Echo',
                  updatedAt: now - 9_000
                },
                {
                  orcaSessionId: 'slow-fast-bg-topic',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  worktreeId: 'folder:bot-echo',
                  workspace: 'Echo',
                  repo: 'Bots',
                  paneKey: 'agent_session_background:slow-fast-bg-topic',
                  title: '增长指标巡检',
                  lastAssistantMessage: '本周留存上升 3%。',
                  updatedAt: now - 8_000
                },
                {
                  orcaSessionId: 'slow-fast-home',
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  worktreeId: 'folder:bot-echo',
                  workspace: 'Echo',
                  repo: 'Bots',
                  paneKey: 'pane:echo-home',
                  title: 'Echo',
                  lastAssistantMessage: '收到',
                  updatedAt: now - 5_000
                }
              ]
            }
          }
        }
        if (key === 'worktree ps') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'folder:bot-echo',
                  repo: 'Bots',
                  bot: 'Echo',
                  botHome: true,
                  displayName: 'Echo',
                  agents: [
                    {
                      orcaSessionId: 'slow-fast-tidy-ps-only',
                      paneKey: 'agent_session_background:slow-fast-tidy-ps-only',
                      activity: { title: 'Tidy-up' },
                      prompt: LONG_TIDY_UP_PROMPT
                    },
                    {
                      orcaSessionId: 'slow-fast-bg-topic',
                      paneKey: 'agent_session_background:slow-fast-bg-topic',
                      activity: { title: '增长指标巡检' },
                      prompt: '检查增长指标'
                    },
                    {
                      orcaSessionId: 'slow-fast-home',
                      paneKey: 'pane:echo-home',
                      activity: { title: 'Home' },
                      prompt: '同步进展'
                    }
                  ]
                }
              ]
            }
          }
        }
        if (key === 'bot chats') {
          return {
            ok: true,
            result: {
              chats: [
                {
                  id: 'slow-fast-home',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastAsked: '同步进展',
                  lastSaid: '收到',
                  lastActivityAt: now - 5_000
                },
                {
                  id: 'offline-tidy-bot-chat',
                  title: 'Tidy-up',
                  home: false,
                  closed: false,
                  lastAsked: LONG_TIDY_UP_PROMPT,
                  lastSaid: 'Updated MEMORY.md',
                  lastActivityAt: now - 60_000
                },
                {
                  id: 'offline-valid-bot-topic',
                  title: '历史正常话题',
                  home: false,
                  closed: false,
                  lastAsked: '总结上线清单',
                  lastSaid: '已整理上线清单。',
                  lastActivityAt: now - 120_000
                }
              ]
            }
          }
        }
        return { ok: true, result: {} }
      }
    })

    const slowSessions = await cli.listSessions({ track: 'slow' })
    const slowIds = slowSessions.map((s) => s.id).sort()
    assert.deepEqual(slowIds, ['offline-valid-bot-topic', 'slow-fast-bg-topic', 'slow-fast-home'])

    const fastSessions = await cli.listSessions({ track: 'fast' })
    const fastIds = fastSessions.map((s) => s.id).sort()
    assert.deepEqual(fastIds, ['offline-valid-bot-topic', 'slow-fast-bg-topic', 'slow-fast-home'])
  })
})

describe('CLI / PTY terminal session detection (zero false positives on structured chats)', () => {
  const TAB_LEAF_PANE = '057085df-1fc4-4aea-bf78-a218feb4e1ad:500ed6d2-4650-4af0-8045-a7bbca28ce6f'
  const STRUCTURED_PANE =
    'structured-agent-session-b88d00b5-50e4-4a80-aa0d-a040ad7822e0:d09f75d0-9682-4b3c-a5ae-db4302800171'

  test('isCliTerminalPaneKey matches only real terminal/PTY pane keys and never structured or placeholder panes', () => {
    assert.equal(isCliTerminalPaneKey(TAB_LEAF_PANE), true)
    assert.equal(isCliTerminalPaneKey('terminal:057085df-1fc4-4aea-bf78-a218feb4e1ad'), true)
    assert.equal(isCliTerminalPaneKey('pty:worker-1'), true)
    assert.equal(isCliTerminalPaneKey('shell:main'), true)

    // Structured chats, Bot panes, background chats, empty strings, and plain test placeholders must stay false.
    assert.equal(isCliTerminalPaneKey(STRUCTURED_PANE), false)
    assert.equal(isCliTerminalPaneKey('agent_session_background:bg-1'), false)
    assert.equal(isCliTerminalPaneKey('bot:nova:1'), false)
    assert.equal(isCliTerminalPaneKey('pane-1'), false)
    assert.equal(isCliTerminalPaneKey(''), false)
    assert.equal(isCliTerminalPaneKey(null), false)
  })

  test('resolveAgentSessionKind classifies real CLI/PTY signals while shielding structured chat subtasks', () => {
    assert.equal(resolveAgentSessionKind({ rawKind: 'terminal', paneKey: '' }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'pty', paneKey: '' }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'shell', paneKey: '' }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'chat', paneKey: TAB_LEAF_PANE }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'chat', paneKey: 'terminal:abc' }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'chat', paneKey: '', hasPtyWorkerHandle: true }), 'terminal')
    assert.equal(resolveAgentSessionKind({ rawKind: 'chat', paneKey: '', structuredHostOwned: false }), 'terminal')

    // Structured-agent-session chat MUST remain 'chat' even if workspace also has setup terminals or undefined structuredHostOwned.
    assert.equal(
      resolveAgentSessionKind({
        rawKind: 'chat',
        paneKey: STRUCTURED_PANE,
        structuredHostOwned: undefined,
        hasPtyWorkerHandle: true
      }),
      'chat'
    )
    assert.equal(
      resolveAgentSessionKind({ rawKind: 'chat', paneKey: STRUCTURED_PANE, structuredHostOwned: true }),
      'chat'
    )
    assert.equal(
      resolveAgentSessionKind({ rawKind: 'chat', paneKey: '', isBotChat: true, structuredHostOwned: false }),
      'chat'
    )
    // Sleeping structured chats report `structuredHostOwned: undefined`; never mislabel as terminal.
    assert.equal(
      resolveAgentSessionKind({ rawKind: 'chat', paneKey: '', structuredHostOwned: undefined }),
      'chat'
    )
  })

  test('parseAgentListRows and applyWorktreeHierarchy classify terminal workers without mislabeling structured chats sharing a setup PTY', () => {
    const now = Date.now()
    const { sessions } = parseAgentListRows({
      agents: [
        {
          orcaSessionId: 'cli-explicit-kind',
          kind: 'terminal',
          agent: 'codex',
          state: 'working',
          worktreeId: 'wt-cli-1',
          workspace: 'cli-worker-codex',
          repo: 'demo-repo',
          paneKey: TAB_LEAF_PANE,
          title: 'codex cli subtask',
          updatedAt: now
        },
        {
          orcaSessionId: 'cli-by-pane-and-handle',
          kind: 'chat',
          agent: 'claude',
          state: 'working',
          worktreeId: 'wt-cli-2',
          workspace: 'cli-worker-pty',
          repo: 'demo-repo',
          paneKey: '',
          title: 'pty worker',
          updatedAt: now
        },
        {
          orcaSessionId: 'chat-with-setup-terminal',
          kind: 'chat',
          agent: 'antigravity',
          state: 'working',
          worktreeId: 'wt-chat-1',
          workspace: 'feat-stage-v2',
          repo: 'demo-repo',
          paneKey: STRUCTURED_PANE,
          title: 'Structured chat subtask',
          updatedAt: now
        }
      ]
    })

    assert.equal(sessions.find((s) => s.id === 'cli-explicit-kind')?.kind, 'terminal')
    assert.equal(sessions.find((s) => s.id === 'chat-with-setup-terminal')?.kind, 'chat')

    const enriched = applyWorktreeHierarchy(
      sessions,
      [
        {
          worktreeId: 'wt-cli-2',
          repo: 'demo-repo',
          displayName: 'cli-worker-pty',
          agents: [
            {
              orcaSessionId: 'cli-by-pane-and-handle',
              paneKey: TAB_LEAF_PANE,
              state: 'working',
              structuredHostOwned: false
            }
          ]
        },
        {
          worktreeId: 'wt-chat-1',
          repo: 'demo-repo',
          displayName: 'feat-stage-v2',
          agents: [
            {
              orcaSessionId: 'chat-with-setup-terminal',
              paneKey: STRUCTURED_PANE,
              state: 'working',
              structuredHostOwned: true
            }
          ]
        }
      ],
      [],
      now,
      [
        {
          dispatchId: 'ctx_cli_pty',
          taskId: 'task_cli_pty',
          runId: 'run_cli',
          workerState: 'ready',
          dispatchStatus: 'dispatched',
          agentTerminalHandle: 'term_507a366f-58fe-4b1f-9dd2-2aff419edae1',
          resource: {
            terminalHandle: 'term_507a366f-58fe-4b1f-9dd2-2aff419edae1',
            endpointIncarnation: 'pty:cli-by-pane-and-handle'
          }
        },
        {
          dispatchId: 'ctx_struct',
          taskId: 'task_struct',
          runId: 'run_struct',
          workerState: 'ready',
          dispatchStatus: 'dispatched',
          agentTerminalHandle: 'structworker_11b528cd-6483-4b8e-a3df-466f3eb7b947',
          resource: {
            terminalHandle: 'structworker_11b528cd-6483-4b8e-a3df-466f3eb7b947',
            endpointIncarnation: 'structured:chat-with-setup-terminal'
          }
        }
      ]
    )

    assert.equal(enriched.find((s) => s.id === 'cli-explicit-kind')?.kind, 'terminal')
    assert.equal(enriched.find((s) => s.id === 'cli-by-pane-and-handle')?.kind, 'terminal')
    assert.equal(enriched.find((s) => s.id === 'chat-with-setup-terminal')?.kind, 'chat')
  })
})
