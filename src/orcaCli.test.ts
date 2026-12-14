import { assert, describe, test } from 'orca/testing'
import {
  applyWorktreeHierarchy,
  createOrcaCliAdapter,
  isCliTerminalPaneKey,
  isTidyUpBotChat,
  parseAgentListRows,
  resolveAgentSessionKind,
  type BotChatsMeta,
  type RawDockDelegation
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

describe('Cross-Bot handoff parent resolution via worker_dock_delegations', () => {
  const makeSession = (overrides: Partial<LiveSession> & Pick<LiveSession, 'id' | 'rawState'>): LiveSession => ({
    kind: 'chat',
    agent: 'antigravity',
    worktreeId: 'folder:bot',
    workspace: 'Bot',
    repo: 'Bots',
    paneKey: `structured-agent-session-${overrides.id}:p`,
    title: 'Bot',
    lastAssistantMessage: '',
    updatedAt: 1_797_281_900_000,
    ...overrides
  })

  test('links active cross-Bot handoff target and propagates nested workers without falsely marking delegatedReviewerName', () => {
    const now = 1_797_281_900_000
    const rawSessions: LiveSession[] = [
      makeSession({
        id: 'bot-a-main',
        rawState: 'working',
        worktreeId: 'folder:bot-a',
        workspace: 'GrowthBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-bot-a-main:p1',
        title: 'GrowthBot',
        updatedAt: now - 5_000,
        stateStartedAt: now - 1_200_000
      }),
      makeSession({
        id: 'bot-b-handoff',
        rawState: 'done',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-bot-b-handoff:p2',
        title: 'ShipBot',
        updatedAt: now - 3_000,
        stateStartedAt: now - 600_000
      }),
      makeSession({
        id: 'worker-site-1',
        rawState: 'working',
        worktreeId: 'wt-site-1',
        workspace: 'migrate-site-1',
        repo: 'demo-site-1',
        paneKey: 'structured-agent-session-worker-site-1:w1',
        title: '迁移站点 1 架构',
        updatedAt: now - 1_000,
        stateStartedAt: now - 300_000
      }),
      makeSession({
        id: 'worker-site-2',
        rawState: 'working',
        worktreeId: 'wt-site-2',
        workspace: 'migrate-site-2',
        repo: 'demo-site-2',
        paneKey: 'structured-agent-session-worker-site-2:w2',
        title: '迁移站点 2 架构',
        updatedAt: now - 1_000,
        stateStartedAt: now - 300_000
      }),
      makeSession({
        id: 'unrelated-bot-b',
        rawState: 'working',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-unrelated-bot-b:p3',
        title: 'ShipBot',
        updatedAt: now - 2_000,
        stateStartedAt: now - 100_000
      })
    ]

    const worktrees = [
      {
        worktreeId: 'folder:bot-a',
        bot: 'GrowthBot',
        botHome: true,
        repo: 'Bots',
        displayName: 'GrowthBot',
        agents: [
          {
            orcaSessionId: 'bot-a-main',
            paneKey: 'structured-agent-session-bot-a-main:p1',
            state: 'working',
            activity: { title: '打造获奖级 UI 架构' }
          }
        ]
      },
      {
        worktreeId: 'folder:bot-b',
        bot: 'ShipBot',
        botHome: true,
        repo: 'Bots',
        displayName: 'ShipBot',
        agents: [
          {
            orcaSessionId: 'bot-b-handoff',
            paneKey: 'structured-agent-session-bot-b-handoff:p2',
            state: 'done',
            activity: { title: 'GrowthBot: 批量迁移 6 个核心站至无头内核' },
            prompt: '──── From: STRUCTWORKER_1 (worker_done) ──── Subject: site-3 done'
          },
          {
            orcaSessionId: 'unrelated-bot-b',
            paneKey: 'structured-agent-session-unrelated-bot-b:p3',
            state: 'working',
            activity: { title: '移动端原生改造' }
          }
        ]
      },
      {
        worktreeId: 'wt-site-1',
        bot: 'ShipBot',
        botHome: false,
        repo: 'demo-site-1',
        displayName: 'migrate-site-1',
        agents: [
          {
            orcaSessionId: 'worker-site-1',
            paneKey: 'structured-agent-session-worker-site-1:w1',
            parentPaneKey: 'structured-agent-session-bot-b-handoff:p2',
            state: 'working'
          }
        ]
      },
      {
        worktreeId: 'wt-site-2',
        bot: 'ShipBot',
        botHome: false,
        repo: 'demo-site-2',
        displayName: 'migrate-site-2',
        agents: [
          {
            orcaSessionId: 'worker-site-2',
            paneKey: 'structured-agent-session-worker-site-2:w2',
            parentPaneKey: 'structured-agent-session-bot-b-handoff:p2',
            state: 'working'
          }
        ]
      }
    ]

    const dockDelegations: RawDockDelegation[] = [
      {
        source: 'bot-a-main',
        target: 'bot-b-handoff',
        lastAt: now - 900_000,
        messageId: 'msg_handoff_1',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false
      }
    ]

    const enriched = applyWorktreeHierarchy(
      rawSessions,
      worktrees,
      [],
      now,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      dockDelegations
    )

    const botA = enriched.find((s) => s.id === 'bot-a-main')!
    const botB = enriched.find((s) => s.id === 'bot-b-handoff')!
    const w1 = enriched.find((s) => s.id === 'worker-site-1')!
    const w2 = enriched.find((s) => s.id === 'worker-site-2')!
    const unrelated = enriched.find((s) => s.id === 'unrelated-bot-b')!

    assert.equal(botB.parentSessionId, 'bot-a-main')
    assert.equal(botB.parentSessionTitle, '打造获奖级 UI 架构')
    assert.equal(botB.delegatedReviewerName, undefined, 'answered cross-Bot handoff must not show upstream-review badge')
    assert.equal(w1.parentSessionId, 'bot-b-handoff')
    assert.equal(w2.parentSessionId, 'bot-b-handoff')
    assert.equal(botB.activeChildCount, 2)
    assert.ok(botA.activeChildSessionIds?.includes('bot-b-handoff'))
    assert.ok(botA.activeChildSessionIds?.includes('worker-site-1'))
    assert.ok(botA.activeChildSessionIds?.includes('worker-site-2'))
    assert.equal(unrelated.parentSessionId, undefined, 'unrelated independent Bot chat must NEVER be merged')
  })

  test('does NOT pull finished parent Bot back into working, breaks mutual handoff cycles, and protects Bot Home Chats', () => {
    const now = 1_797_281_900_000
    const rawSessions: LiveSession[] = [
      makeSession({
        id: 'finished-bot-a',
        rawState: 'done',
        worktreeId: 'folder:bot-a',
        workspace: 'GrowthBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-finished-bot-a:p1',
        title: '已收尾的父对话',
        updatedAt: now - 600_000
      }),
      makeSession({
        id: 'running-bot-b',
        rawState: 'working',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-running-bot-b:p2',
        title: '仍在运行的子 Bot 对话',
        updatedAt: now - 5_000,
        stateStartedAt: now - 500_000
      }),
      makeSession({
        id: 'mutual-a',
        rawState: 'working',
        worktreeId: 'folder:bot-a',
        workspace: 'GrowthBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-mutual-a:p3',
        title: '互发对话 A',
        updatedAt: now - 4_000,
        stateStartedAt: now - 200_000
      }),
      makeSession({
        id: 'mutual-b',
        rawState: 'working',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-mutual-b:p4',
        title: '互发对话 B',
        updatedAt: now - 4_000,
        stateStartedAt: now - 200_000
      }),
      makeSession({
        id: 'home-bot-b',
        rawState: 'working',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-home-bot-b:p5',
        title: '主聊天',
        isHomeChat: true,
        updatedAt: now - 1_000,
        stateStartedAt: now - 30_000
      }),
      makeSession({
        id: 'open-parent-a',
        rawState: 'done',
        worktreeId: 'folder:bot-a',
        workspace: 'GrowthBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-open-parent-a:p6',
        title: '等待未回复 handoff 的父对话',
        updatedAt: now - 20_000
      }),
      makeSession({
        id: 'open-child-b',
        rawState: 'working',
        worktreeId: 'folder:bot-b',
        workspace: 'ShipBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-open-child-b:p7',
        title: '刚接单尚未回复的子对话',
        updatedAt: now - 5_000,
        stateStartedAt: now - 15_000
      })
    ]

    const dockDelegations: RawDockDelegation[] = [
      // Finished parent + answered handoff -> child keeps parentSessionId for orphan attribution, but parent stays done (activeChildCount=0).
      {
        source: 'finished-bot-a',
        target: 'running-bot-b',
        lastAt: now - 550_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false
      },
      // Mutual handoff A -> B (older) and B -> A (newer): must keep ONLY B -> A (no cycle!).
      {
        source: 'mutual-a',
        target: 'mutual-b',
        lastAt: now - 300_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered'
      },
      {
        source: 'mutual-b',
        target: 'mutual-a',
        lastAt: now - 100_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered'
      },
      // Stale handoff targeting a Bot Home Chat that later started a fresh human turn -> must NOT bind.
      {
        source: 'mutual-a',
        target: 'home-bot-b',
        lastAt: now - 7_200_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false
      },
      // Non-handoff purpose (`question`) -> must be ignored.
      {
        source: 'mutual-b',
        target: 'home-bot-b',
        lastAt: now - 10_000,
        msgType: 'question',
        purpose: 'question',
        isOpenRequest: true
      },
      // Open unanswered handoff -> waiting parent keeps activeChildCount > 0.
      {
        source: 'open-parent-a',
        target: 'open-child-b',
        lastAt: now - 18_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: null,
        isOpenRequest: true
      }
    ]

    const enriched = applyWorktreeHierarchy(
      rawSessions,
      [],
      [],
      now,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      dockDelegations
    )

    const finishedA = enriched.find((s) => s.id === 'finished-bot-a')!
    const runningB = enriched.find((s) => s.id === 'running-bot-b')!
    const mutA = enriched.find((s) => s.id === 'mutual-a')!
    const mutB = enriched.find((s) => s.id === 'mutual-b')!
    const homeB = enriched.find((s) => s.id === 'home-bot-b')!
    const openA = enriched.find((s) => s.id === 'open-parent-a')!
    const openB = enriched.find((s) => s.id === 'open-child-b')!

    assert.equal(finishedA.activeChildCount, 0, 'finished parent Bot must NOT be resurrected into working')
    assert.equal(runningB.parentSessionId, 'finished-bot-a')

    assert.equal(mutA.parentSessionId, 'mutual-b', 'newer direction B -> A wins')
    assert.equal(mutB.parentSessionId, undefined, 'older reverse direction A -> B dropped to prevent cycle')

    assert.equal(homeB.parentSessionId, undefined, 'Bot Home Chat with newer human turn must NOT stick to stale handoff')

    assert.equal(openB.parentSessionId, 'open-parent-a')
    assert.equal(openA.activeChildCount, 1, 'open unanswered handoff keeps waiting parent visible in working')
  })
})
