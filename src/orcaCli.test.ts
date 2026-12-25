import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  clearActiveChatProbeCacheForTests,
  matchActiveSessionByTab,
  type ActiveChatTabProbeResult
} from './activeChatProbe'
import {
  LOCATE_CLOSE_VERIFY_DELAY_MS,
  LOCATE_MATCH_SETTLE_DELAY_MS,
  RESUME_AGENT_ERROR_TTL_MS,
  RESUME_CATALOG_TTL_MS,
  RESUME_QUOTA_TTL_MS,
  STALLED_GRACE_WINDOW_MS,
  applyWorktreeHierarchy,
  createOrcaCliAdapter,
  detectSessionInterruption,
  extractTranscriptMessagesFromJournalPayloads,
  isCliTerminalPaneKey,
  isOrcaWorkerPreamble,
  isTidyUpBotChat,
  isWorkerActivelyRunning,
  isWorkerDispatchClosed,
  matchTerminalHandleForSession,
  parseAgentListRows,
  readBotItemChatStates,
  readOrchestrationCrossBotSignals,
  readOwnerUtterancesFromDbFile,
  resolveAgentSessionKind,
  resumeCatalogFingerprint,
  type BotChatsMeta,
  type RawBotItemChatState,
  type RawDockDelegation,
  type RawPendingBotAsk
} from './orcaCli'
import type { LiveSession, PersistedResumeCatalogCache, ResumeAgentOption, ReviewCard } from './protocol'
import { buildRunningHierarchy } from './ui/runningGrouping'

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

    const slowSessions = (await cli.listSessionsWithMeta({ track: 'slow' })).sessions
    const slowIds = slowSessions.map((s) => s.id).sort()
    assert.deepEqual(slowIds, ['offline-valid-bot-topic', 'slow-fast-bg-topic', 'slow-fast-home'])

    const fastSessions = (await cli.listSessionsWithMeta({ track: 'fast' })).sessions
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

  test('keeps idle parent Bot in working while answered cross-Bot handoff child runs, breaks mutual handoff cycles, and protects Bot Home Chats', () => {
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
      // Idle parent + answered handoff with running child -> parent keeps activeChildCount=1 so it stays in working (never drops prematurely into review).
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
      // Non-delegation purpose (`status`) -> must be ignored.
      {
        source: 'mutual-b',
        target: 'home-bot-b',
        lastAt: now - 10_000,
        msgType: 'status',
        purpose: 'status',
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

    assert.equal(finishedA.activeChildCount, 1, 'idle parent Bot with running cross-Bot handoff child must stay in working')
    assert.ok(finishedA.activeChildSessionIds?.includes('running-bot-b'))
    assert.equal(runningB.parentSessionId, 'finished-bot-a')

    assert.equal(mutA.parentSessionId, 'mutual-b', 'newer direction B -> A wins')
    assert.equal(mutB.parentSessionId, undefined, 'older reverse direction A -> B dropped to prevent cycle')

    assert.equal(homeB.parentSessionId, undefined, 'Bot Home Chat with newer human turn must NOT stick to stale handoff')

    assert.equal(openB.parentSessionId, 'open-parent-a')
    assert.equal(openA.activeChildCount, 1, 'open unanswered handoff keeps waiting parent visible in working')
  })

  test('propagates multi-level nested grandchildren across idle parent -> idle handoff Bot -> running workers and clears once all finish', () => {
    const now = 1_797_282_500_000
    const buildSessions = (workersWorking: boolean): LiveSession[] => [
      makeSession({
        id: 'parent-home-bot',
        rawState: 'done',
        worktreeId: 'folder:bot-alpha',
        workspace: 'AlphaBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-parent-home-bot:p1',
        title: '主聊天',
        isHomeChat: true,
        updatedAt: now - 300_000
      }),
      makeSession({
        id: 'mid-handoff-bot',
        rawState: 'done',
        worktreeId: 'folder:bot-beta',
        workspace: 'BetaBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-mid-handoff-bot:p2',
        title: 'AlphaBot: 并行升级核心服务',
        updatedAt: now - 60_000,
        stateStartedAt: now - 290_000
      }),
      makeSession({
        id: 'leaf-worker-1',
        rawState: workersWorking ? 'working' : 'done',
        worktreeId: 'wt:leaf-1',
        workspace: 'svc-web',
        repo: 'demo-repo',
        paneKey: 'structured-agent-session-leaf-worker-1:p3',
        title: '升级 svc-web',
        updatedAt: now - 5_000
      }),
      makeSession({
        id: 'leaf-worker-2',
        rawState: workersWorking ? 'working' : 'done',
        worktreeId: 'wt:leaf-2',
        workspace: 'svc-api',
        repo: 'demo-repo',
        paneKey: 'structured-agent-session-leaf-worker-2:p4',
        title: '升级 svc-api',
        updatedAt: now - 4_000
      })
    ]

    const psWorktrees = (workersWorking: boolean) => [
      {
        worktreeId: 'folder:bot-alpha',
        repo: 'Bots',
        bot: 'AlphaBot',
        agents: [
          {
            orcaSessionId: 'parent-home-bot',
            paneKey: 'structured-agent-session-parent-home-bot:p1',
            state: 'done',
            activity: { title: '主聊天' }
          }
        ]
      },
      {
        worktreeId: 'folder:bot-beta',
        repo: 'Bots',
        bot: 'BetaBot',
        agents: [
          {
            orcaSessionId: 'mid-handoff-bot',
            paneKey: 'structured-agent-session-mid-handoff-bot:p2',
            state: 'done',
            stateStartedAt: now - 290_000,
            activity: { title: 'AlphaBot: 并行升级核心服务' }
          }
        ]
      },
      {
        worktreeId: 'wt:leaf-1',
        repo: 'demo-repo',
        agents: [
          {
            orcaSessionId: 'leaf-worker-1',
            paneKey: 'structured-agent-session-leaf-worker-1:p3',
            parentPaneKey: 'structured-agent-session-mid-handoff-bot:p2',
            state: workersWorking ? 'working' : 'done'
          }
        ]
      },
      {
        worktreeId: 'wt:leaf-2',
        repo: 'demo-repo',
        agents: [
          {
            orcaSessionId: 'leaf-worker-2',
            paneKey: 'structured-agent-session-leaf-worker-2:p4',
            parentPaneKey: 'structured-agent-session-mid-handoff-bot:p2',
            state: workersWorking ? 'working' : 'done'
          }
        ]
      }
    ]

    const dockDelegations: RawDockDelegation[] = [
      {
        source: 'parent-home-bot',
        target: 'mid-handoff-bot',
        lastAt: now - 295_000,
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false
      }
    ]

    // Phase 1: Both parent Bot and handoff Bot are idle, while 2 grandson workers are running.
    const runningPhase = applyWorktreeHierarchy(
      buildSessions(true),
      psWorktrees(true),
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
    const p1 = runningPhase.find((s) => s.id === 'parent-home-bot')!
    const m1 = runningPhase.find((s) => s.id === 'mid-handoff-bot')!
    const w1 = runningPhase.find((s) => s.id === 'leaf-worker-1')!
    const w2 = runningPhase.find((s) => s.id === 'leaf-worker-2')!

    assert.equal(m1.parentSessionId, 'parent-home-bot')
    assert.equal(m1.activeChildCount, 2, 'mid handoff Bot tracks 2 running workers')
    assert.equal(p1.activeChildCount, 3, 'idle parent Bot tracks handoff Bot + 2 running grandson workers transitively')
    assert.ok(p1.activeChildSessionIds?.includes('mid-handoff-bot'))
    assert.ok(p1.activeChildSessionIds?.includes('leaf-worker-1'))
    assert.ok(p1.activeChildSessionIds?.includes('leaf-worker-2'))
    assert.equal(w1.parentSessionId, 'mid-handoff-bot')
    assert.equal(w2.parentSessionId, 'mid-handoff-bot')

    // Phase 2: Once all grandson workers finish, both mid and parent return to activeChildCount === 0 (no zombie).
    const donePhase = applyWorktreeHierarchy(
      buildSessions(false),
      psWorktrees(false),
      [],
      now + 60_000,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      dockDelegations
    )
    const p2 = donePhase.find((s) => s.id === 'parent-home-bot')!
    const m2 = donePhase.find((s) => s.id === 'mid-handoff-bot')!
    assert.equal(m2.activeChildCount, 0)
    assert.equal(p2.activeChildCount, 0)
  })
})

describe('Structured worker runtime liveness protection & same-worktree isolation', () => {
  test('isWorkerDispatchClosed, isWorkerActivelyRunning and isOrcaWorkerPreamble distinguish live vs exited workers', () => {
    // Exited/failed & released worker (real-world failed worker dispatch shape)
    const exitedFailedWorker = {
      dispatchId: 'ctx_exited_0001',
      taskId: 'task_exited_0001',
      runId: 'run_demo_0001',
      workerState: 'failed',
      dispatchStatus: 'failed',
      terminalState: 'released',
      resource: {
        ownershipState: 'released',
        releaseState: 'released',
        endpointIncarnation: 'structured:aaaa0001-1111-4111-8111-111111111111'
      },
      projection: {
        stage: { worker: 'failed', dispatch: 'failed', detail: 'process_exited', activity: 'unknown' },
        outcome: 'failed',
        liveness: { verdict: 'exited' }
      }
    }
    assert.equal(isWorkerDispatchClosed(exitedFailedWorker), true)
    assert.equal(isWorkerActivelyRunning(exitedFailedWorker), false)

    // Actively running worker (ready + dispatched + in_progress + live + working activity)
    const liveRunningWorker = {
      dispatchId: 'ctx_active_0002',
      taskId: 'task_active_0002',
      runId: 'run_demo_0002',
      workerState: 'ready',
      dispatchStatus: 'dispatched',
      terminalState: 'active',
      resource: {
        ownershipState: 'owned',
        releaseState: 'not_requested',
        endpointIncarnation: 'structured:bbbb0002-2222-4222-8222-222222222222'
      },
      projection: {
        stage: { worker: 'ready', dispatch: 'dispatched', detail: 'input_accepted', activity: 'working' },
        outcome: 'in_progress',
        liveness: { verdict: 'live' }
      }
    }
    assert.equal(isWorkerDispatchClosed(liveRunningWorker), false)
    assert.equal(isWorkerActivelyRunning(liveRunningWorker), true)

    // Open interrupted worker stays unclosed (for manual resume) but is NOT actively running
    const interruptedOpenWorker = {
      dispatchId: 'ctx_open_int',
      dispatchStatus: 'open',
      workerState: 'interrupted'
    }
    assert.equal(isWorkerDispatchClosed(interruptedOpenWorker), false)
    assert.equal(isWorkerActivelyRunning(interruptedOpenWorker), false)

    // Preamble recognition covers main-worktree short header and reordered lines without catching normal user chat
    assert.equal(
      isOrcaWorkerPreamble(
        'You are working inside Orca, a multi-agent IDE. Your task ID is: task_exited_0001 === TASK === Read SKILL.md'
      ),
      true
    )
    assert.equal(
      isOrcaWorkerPreamble(
        "You are working inside Orca, a multi-agent IDE.\nYour Orca session ID is: orca_session_id:11111111-1111-4111-8111-111111111111\nYour coordinator's Orca session ID is: orca_session_id:22222222-2222-4222-8222-222222222222\nYour task ID is: task_abc123"
      ),
      true
    )
    assert.equal(isOrcaWorkerPreamble('帮我排查 demo-app 列表切换卡顿问题'), false)
  })

  test('same main worktree isolates exited red-dot worker, live blue-spinner worker with transient done flicker, and normal user chat strictly by orcaSessionId', () => {
    const now = 1_797_282_400_000
    const botId = '10000001-2222-4222-8222-111111111111'
    const exitedWorkerId = 'aaaa0001-1111-4111-8111-111111111111'
    const liveWorkerId = 'bbbb0002-2222-4222-8222-222222222222'
    const humanChatId = '99999999-1111-4111-8111-111111111111'
    const mainWorktreeId = 'repo-acme-0001::/workspace/acme-app'
    const botPane = `structured-agent-session-${botId}:bot-leaf`

    const sessions: LiveSession[] = [
      {
        id: botId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: botPane,
        title: 'Nova',
        lastAssistantMessage: '已派发接力子任务。',
        updatedAt: now - 10_000,
        activeChildCount: 0,
        hasLiveParent: false
      },
      {
        id: exitedWorkerId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: mainWorktreeId,
        workspace: 'main',
        repo: 'acme-app',
        paneKey: `structured-agent-session-${exitedWorkerId}:leaf-1`,
        title: 'Read /workspace/skills/workflow/SKILL.md in full, includin...',
        lastAssistantMessage: '继续推进第二阶段 UI 渲染层改造。',
        updatedAt: now - 300_000,
        activeChildCount: 0,
        hasLiveParent: false
      },
      {
        // Live worker whose `agent list` transiently flickered to `done` right after emitting an interim narration!
        id: liveWorkerId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: mainWorktreeId,
        workspace: 'main',
        repo: 'acme-app',
        paneKey: `structured-agent-session-${liveWorkerId}:leaf-2`,
        title: 'Read /workspace/skills/workflow/SKILL.md in full, includin...',
        lastAssistantMessage: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。',
        taskSteps: [{ title: '改造 DigestViews.swift', status: 'in_progress' }],
        updatedAt: now - 2_000,
        activeChildCount: 0,
        hasLiveParent: false
      },
      {
        // Normal user-initiated conversation in the exact same `acme-app / main` worktree
        id: humanChatId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: mainWorktreeId,
        workspace: 'main',
        repo: 'acme-app',
        paneKey: `structured-agent-session-${humanChatId}:leaf-3`,
        title: '主分支排查日志',
        lastAssistantMessage: '日志排查完成，根因已定位。',
        updatedAt: now - 1_000,
        activeChildCount: 0,
        hasLiveParent: false
      }
    ]

    const worktrees = [
      {
        worktreeId: 'folder:bot-nova',
        repo: 'Bots',
        bot: 'Nova',
        botHome: true,
        agents: [{ orcaSessionId: botId, paneKey: botPane, state: 'done' }]
      },
      {
        worktreeId: mainWorktreeId,
        repo: 'acme-app',
        displayName: 'main',
        agents: [
          {
            orcaSessionId: exitedWorkerId,
            paneKey: `structured-agent-session-${exitedWorkerId}:leaf-1`,
            parentPaneKey: botPane,
            state: 'done',
            prompt: '继续',
            interrupted: false,
            mainAgent: { state: 'done', outcome: 'interruption' },
            activity: { status: 'failed', childOf: botPane, foldedChild: true }
          },
          {
            orcaSessionId: liveWorkerId,
            paneKey: `structured-agent-session-${liveWorkerId}:leaf-2`,
            parentPaneKey: botPane,
            state: 'done',
            prompt:
              'You are working inside Orca, a multi-agent IDE. Your task ID is: task_relay_0002 === TASK === Finish UI refactor',
            interrupted: false,
            mainAgent: { state: 'working', outcome: null },
            activity: { status: 'running', childOf: botPane, foldedChild: true }
          },
          {
            orcaSessionId: humanChatId,
            paneKey: `structured-agent-session-${humanChatId}:leaf-3`,
            parentPaneKey: null,
            state: 'done',
            prompt: '帮我查一下 acme-app 主分支的接口报错',
            interrupted: false,
            mainAgent: { state: 'done', outcome: 'success' }
          }
        ]
      }
    ]

    const workers = [
      {
        dispatchId: 'ctx_exited_0001',
        taskId: 'task_exited_0001',
        runId: 'run_demo_0001',
        workerState: 'failed',
        dispatchStatus: 'failed',
        terminalState: 'released',
        agentTerminalHandle: 'structworker_aaaa0001-0041-45d2-9f3c-3b188accc950',
        resource: {
          ownershipState: 'released',
          releaseState: 'released',
          terminalHandle: 'structworker_aaaa0001-0041-45d2-9f3c-3b188accc950',
          endpointIncarnation: `structured:${exitedWorkerId}`
        },
        projection: {
          stage: { worker: 'failed', dispatch: 'failed', activity: 'unknown' },
          outcome: 'failed',
          liveness: { verdict: 'exited' }
        }
      },
      {
        dispatchId: 'ctx_relay_0002',
        taskId: 'task_relay_0002',
        runId: 'run_demo_0001',
        workerState: 'ready',
        dispatchStatus: 'dispatched',
        terminalState: 'active',
        agentTerminalHandle: 'structworker_bbbb0002-83b9-4630-9c36-465a4e088375',
        resource: {
          ownershipState: 'owned',
          releaseState: 'not_requested',
          terminalHandle: 'structworker_bbbb0002-83b9-4630-9c36-465a4e088375',
          endpointIncarnation: `structured:${liveWorkerId}`
        },
        projection: {
          stage: { worker: 'ready', dispatch: 'dispatched', activity: 'working' },
          outcome: 'in_progress',
          liveness: { verdict: 'live' }
        }
      }
    ]

    const enriched = applyWorktreeHierarchy(sessions, worktrees, [], now, workers)
    const botRes = enriched.find((s) => s.id === botId)!
    const exitedRes = enriched.find((s) => s.id === exitedWorkerId)!
    const liveRes = enriched.find((s) => s.id === liveWorkerId)!
    const humanRes = enriched.find((s) => s.id === humanChatId)!

    // Live worker is locked to `working` (no false `stalled` interruption) and rolled up under parent Bot
    assert.equal(liveRes.rawState, 'working')
    assert.equal(liveRes.interruption, undefined)
    assert.equal(liveRes.isSupervisedWorker, true)
    assert.equal(liveRes.isDispatchedWorkerPrompt, true)
    assert.equal(liveRes.hasLiveParent, true)
    assert.equal(liveRes.parentSessionId, botId)
    assert.equal(liveRes.openDispatchId, 'ctx_relay_0002')
    assert.equal(botRes.activeChildCount, 1)

    // Exited worker is closed & stays `done` without cross-contaminating live worker
    assert.equal(exitedRes.rawState, 'done')
    assert.equal(exitedRes.openDispatchId, undefined)
    assert.equal(exitedRes.isSupervisedWorker, true)

    // Normal user chat in the same `main` worktree is completely untouched
    assert.equal(humanRes.rawState, 'done')
    assert.equal(humanRes.isSupervisedWorker, undefined)
    assert.equal(humanRes.isDispatchedWorkerPrompt, undefined)
    assert.equal(humanRes.hasLiveParent, false)
    assert.equal(humanRes.parentSessionId, undefined)

    // Fast track (`trustRuntimeLiveness = false`) does NOT mask a genuine `done` transition with stale cached `worktree ps`
    const fastEnriched = applyWorktreeHierarchy(
      sessions,
      worktrees,
      [],
      now,
      workers,
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      [],
      false
    )
    assert.equal(fastEnriched.find((s) => s.id === liveWorkerId)?.rawState, 'done')

    // Stalled checklist heuristic respects STALLED_GRACE_WINDOW_MS (no instant false positive right after narration)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。',
        taskSteps: [{ title: '改造 DigestViews.swift', status: 'in_progress' }],
        updatedAt: now - (STALLED_GRACE_WINDOW_MS - 5_000),
        now
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        lastAssistantMessage: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。',
        taskSteps: [{ title: '改造 DigestViews.swift', status: 'in_progress' }],
        updatedAt: now - (STALLED_GRACE_WINDOW_MS + 5_000),
        now
      })?.kind,
      'stalled'
    )
  })

  test('matchActiveSessionByTab isolates two same-worktree workers with identical titles & preambles via task ID', () => {
    clearActiveChatProbeCacheForTests()
    const mainWorktreeId = 'repo-acme-0001::/workspace/acme-app'
    const exitedWorkerId = 'aaaa0001-1111-4111-8111-111111111111'
    const liveWorkerId = 'bbbb0002-2222-4222-8222-222222222222'
    const sharedTitle = 'Read /workspace/skills/workflow/SKILL.md in full, includin...'

    const sessions: LiveSession[] = [
      {
        id: exitedWorkerId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: mainWorktreeId,
        workspace: 'main',
        repo: 'acme-app',
        paneKey: `structured-agent-session-${exitedWorkerId}:leaf-1`,
        title: sharedTitle,
        prompt: '继续',
        lastAssistantMessage: '继续推进第二阶段 UI 渲染层改造。',
        updatedAt: 1_000,
        activeChildCount: 0,
        hasLiveParent: true
      },
      {
        id: liveWorkerId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: mainWorktreeId,
        workspace: 'main',
        repo: 'acme-app',
        paneKey: `structured-agent-session-${liveWorkerId}:leaf-2`,
        title: sharedTitle,
        prompt:
          'You are working inside Orca, a multi-agent IDE. Your task ID is: task_relay_0002 === TASK === Read /workspace/skills/workflow/SKILL.md in full',
        lastAssistantMessage: '已完成 DigestViews.swift、FeedView.swift 和 ListView.swift 的主接线改造。',
        updatedAt: 2_000,
        activeChildCount: 0,
        hasLiveParent: true
      }
    ]

    const probe: ActiveChatTabProbeResult = {
      kind: 'chat_content',
      messagePrompts: [
        'You are working inside Orca, a multi-agent IDE. Your task ID is: task_relay_0002 === TASK === Read /workspace/skills/workflow/SKILL.md in full'
      ],
      transcriptText: '已完成 DigestViews.swift、FeedView.swift 和 ListView.swift 的主接线改造。'
    }

    const fallback = new Map([
      [
        exitedWorkerId,
        {
          prompt:
            'You are working inside Orca, a multi-agent IDE. Your task ID is: task_exited_0001 === TASK === Read /workspace/skills/workflow/SKILL.md in full',
          reply: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。'
        }
      ]
    ])

    // Must match the live worker (task_relay_0002), NEVER cross-match the exited worker (task_exited_0001)
    const matched = matchActiveSessionByTab(sessions, mainWorktreeId, 'main', probe, {
      fallbackContentById: fallback
    })
    assert.equal(matched, liveWorkerId)
  })
})

describe('readOwnerUtterancesFromDbFile (strictly read-only journal_items delta reader)', () => {
  async function createFixtureDb(): Promise<{ dir: string; dbPath: string }> {
    const dir = mkdtempSync(path.join(tmpdir(), 'board-pro-utt-db-'))
    const dbPath = path.join(dir, 'agent-session-domain.db')
    const initScript = [
      'import json, sqlite3, sys',
      'con = sqlite3.connect(sys.argv[1])',
      'con.execute("CREATE TABLE journal_items (session_id TEXT, item_id TEXT, sequence INTEGER, hidden INTEGER, kind TEXT, message_role TEXT, payload_json TEXT)")',
      'rows = [',
      '  ("sess-1", "item-1", 1, 0, "message", "user", json.dumps({"observedAt": 1700000001000, "sequence": 1, "body": {"blocks": [{"type": "text", "text": "第一轮排查 256 KiB 崩溃"}, {"type": "image-ref", "path": "/tmp/a.png"}, {"type": "text", "text": "附带补充说明"}]}})),',
      '  ("sess-1", "item-2", 2, 0, "message", "assistant", json.dumps({"observedAt": 1700000002000, "body": {"blocks": [{"type": "text", "text": "助手回复不应被索引"}]}})),',
      '  ("sess-1", "item-3", 3, 1, "message", "user", json.dumps({"observedAt": 1700000003000, "body": {"blocks": [{"type": "text", "text": "隐藏消息不应被读取"}]}})),',
      '  ("sess-2", "item-4", 4, 0, "message", "user", json.dumps({"observedAt": 1700000004000, "sequence": 4, "body": {"from": "bot:nova", "blocks": [{"type": "text", "text": "agent mail payload"}]}})),',
      '  ("sess-3", "item-5", 5, 0, "message", "user", json.dumps({"observedAt": 1700000005000, "sequence": 5, "body": {"origin": "automation-run", "automationRun": {"id": "run-1"}, "blocks": [{"type": "text", "text": "scheduled automation"}]}})),',
      '  ("sess-1", "item-6", 6, 0, "message", "user", json.dumps({"observedAt": 1700000006000, "sequence": 6, "body": {"blocks": [{"type": "text", "text": "第二轮改用虚拟列表指纹"}]}}))',
      ']',
      'con.executemany("INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?)", rows)',
      'con.commit()'
    ].join('\n')
    await new Promise<void>((resolve, reject) => {
      execFile('python3', ['-c', initScript, dbPath], { timeout: 5000 }, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
    return { dir, dbPath }
  }

  test('reads user messages with blocks + metadata via python3, advances rowid cursor incrementally, and falls back to sqlite3 CLI', async () => {
    const { dir, dbPath } = await createFixtureDb()
    try {
      const full = await readOwnerUtterancesFromDbFile(dbPath, 0)
      assert.ok(full)
      assert.equal(full.maxRowId, 6)
      assert.equal(full.entries.length, 4)

      assert.equal(full.entries[0].sessionId, 'sess-1')
      assert.equal(full.entries[0].utterance.itemId, 'item-1')
      assert.equal(full.entries[0].utterance.observedAt, 1700000001000)
      assert.equal(full.entries[0].utterance.text, '第一轮排查 256 KiB 崩溃\n附带补充说明')
      assert.equal(full.entries[0].meta, undefined)

      assert.equal(full.entries[1].sessionId, 'sess-2')
      assert.equal(full.entries[1].meta?.promptMailType, 'bot:nova')

      assert.equal(full.entries[2].sessionId, 'sess-3')
      assert.equal(full.entries[2].meta?.isAutomationRun, true)

      assert.equal(full.entries[3].utterance.itemId, 'item-6')

      const delta = await readOwnerUtterancesFromDbFile(dbPath, 4)
      assert.ok(delta)
      assert.equal(delta.maxRowId, 6)
      assert.deepEqual(
        delta.entries.map((e) => e.utterance.itemId),
        ['item-5', 'item-6']
      )

      const viaSqlite = await readOwnerUtterancesFromDbFile(dbPath, 0, 50, {
        pythonBin: '__nonexistent_python_bin__'
      })
      assert.ok(viaSqlite)
      assert.equal(viaSqlite.maxRowId, 6)
      assert.equal(viaSqlite.entries.length, 4)
      assert.equal(viaSqlite.entries[0].utterance.text, '第一轮排查 256 KiB 崩溃\n附带补充说明')
      assert.equal(viaSqlite.entries[1].meta?.promptMailType, 'bot:nova')
      assert.equal(viaSqlite.entries[2].meta?.isAutomationRun, true)

      const bothMissing = await readOwnerUtterancesFromDbFile(dbPath, 0, 50, {
        pythonBin: '__nonexistent_python_bin__',
        sqliteBin: '__nonexistent_sqlite_bin__'
      })
      assert.equal(bothMissing, null)

      const missingFile = await readOwnerUtterancesFromDbFile(path.join(dir, 'nope.db'), 0)
      assert.equal(missingFile, null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('locateTurnInActiveChat auto-close Find bar & cancellation guards', () => {
  const buildChatTree = (opts: {
    findBar?: {
      query: string
      statusText?: string
      includeCloseButton?: boolean
      closeDisabled?: boolean
      includeNextButton?: boolean
    } | null
    focusedLine?: string
  }): string => {
    const lines = [
      'App=com.stablyai.orca (pid 1001)',
      'Window: "Orca", App: Orca.',
      '',
      '0 standard window Orca',
      '\t1 container Orca',
      '\t\t10 pop up button 聊天设置',
      '\t\t20 container 对话',
      '\t\t\t21 text 历史消息正文'
    ]
    if (opts.findBar) {
      lines.push('\t\t50 container')
      lines.push(`\t\t\t51 text field (settable) 在聊天中查找, Value: ${opts.findBar.query}`)
      if (opts.findBar.statusText) {
        lines.push(`\t\t\t52 text ${opts.findBar.statusText}`)
      }
      if (opts.findBar.includeNextButton !== false) {
        lines.push('\t\t\t53 button 上一个结果')
        lines.push('\t\t\t54 button 下一个结果')
      }
      if (opts.findBar.includeCloseButton !== false) {
        lines.push(`\t\t\t55 button ${opts.findBar.closeDisabled ? '(disabled) ' : ''}关闭`)
      }
    }
    lines.push('\t\t60 text entry area (settable) 有问题尽管问，@ 或 /')
    if (opts.focusedLine) {
      lines.push('')
      lines.push(opts.focusedLine)
    }
    return lines.join('\n')
  }

  const listWindowsOk = { ok: true, result: { windows: [{ id: 42, isMinimized: false, isOffscreen: false }] } }
  const snapOk = (treeText: string) => ({ ok: true, result: { snapshot: { treeText } } })

  test('steps 0/1 -> 1/1, waits settle delay, clicks Find bar close button, and never sends Escape or composer click after match', async () => {
    const query = '排查同一服务被分流到不同地区'
    const commands: string[][] = []
    const sleepLog: number[] = []
    let findOpen = false
    let findValue = ''
    let findStage: 'empty' | 'unfocused' | 'matched' = 'empty'

    const cli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async (ms) => {
        sleepLog.push(ms)
      },
      runOrcaJson: async (args) => {
        commands.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          if (!findOpen) {
            return snapOk(buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' }))
          }
          const statusText =
            findStage === 'matched' ? '1/1' : findStage === 'unfocused' ? '0/1' : undefined
          return snapOk(
            buildChatTree({
              findBar: { query: findValue, statusText, includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        if (sub === 'hotkey' && args.includes('CmdOrCtrl+F')) {
          findOpen = true
          return { ok: true, result: null }
        }
        if (sub === 'set-value') {
          findValue = query
          findStage = 'unfocused'
          return { ok: true, result: null }
        }
        if (sub === 'click' && args.includes('54')) {
          findStage = 'matched'
          return { ok: true, result: null }
        }
        if (sub === 'click' && args.includes('55')) {
          findOpen = false
          return { ok: true, result: null }
        }
        return { ok: true, result: null }
      }
    })

    const res = await cli.locateTurnInActiveChat!({ query })
    assert.equal(res.ok, true)
    assert.equal(res.matched, true)
    assert.equal(res.matchText, '1/1')
    assert.equal(res.findBarClosed, true)
    assert.equal(res.closeMethod, 'close_button')

    const closeClickIdx = commands.findIndex((c) => c[1] === 'click' && c.includes('55'))
    const nextClickIdx = commands.findIndex((c) => c[1] === 'click' && c.includes('54'))
    assert.ok(nextClickIdx >= 0, 'expected clicking Next match to jump from 0/1 to 1/1')
    assert.ok(closeClickIdx > nextClickIdx, 'close button click must happen AFTER jumping to 1/1')
    assert.equal(
      commands.some((c) => c[1] === 'press-key' && c.includes('Escape')),
      false,
      'must not send Escape when Find bar close button already succeeded'
    )
    assert.equal(
      commands.slice(closeClickIdx + 1).some((c) => c[1] === 'click' && c.includes('60')),
      false,
      'must never click chat composer after closing Find bar (would scroll back to bottom)'
    )
    assert.ok(sleepLog.includes(LOCATE_MATCH_SETTLE_DELAY_MS), 'expected settle delay before closing')
    assert.ok(sleepLog.includes(LOCATE_CLOSE_VERIFY_DELAY_MS), 'expected verify delay after closing')
  })

  test('falls back to Escape ONLY when close button is absent/ineffective AND AX focus is strictly inside Find input', async () => {
    const query = '确认仅焦点在查找栏内才发Escape'

    // Case A: close button absent, focus inside Find input -> sends Escape and verifies closed.
    let openA = true
    const cmdsA: string[][] = []
    const cliA = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        cmdsA.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: openA ? { query, statusText: '1/2', includeCloseButton: false } : null,
              focusedLine: openA
                ? 'The focused UI element is 51 text field (settable) 在聊天中查找.'
                : 'The focused UI element is 20 container 对话.'
            })
          )
        }
        if (sub === 'press-key' && args.includes('Escape')) {
          openA = false
          return { ok: true, result: null }
        }
        return { ok: true, result: null }
      }
    })
    const resA = await cliA.locateTurnInActiveChat!({ query })
    assert.equal(resA.ok, true)
    assert.equal(resA.matched, true)
    assert.equal(resA.findBarClosed, true)
    assert.equal(resA.closeMethod, 'escape')
    assert.equal(cmdsA.filter((c) => c[1] === 'press-key' && c.includes('Escape')).length, 1)

    // Case B: close button absent, focus moved to an unrelated modal/composer -> MUST NOT send Escape!
    const cmdsB: string[][] = []
    const cliB = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        cmdsB.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: { query, statusText: '1/2', includeCloseButton: false },
              focusedLine: 'The focused UI element is 60 text entry area (settable) 有问题尽管问，@ 或 /.'
            })
          )
        }
        return { ok: true, result: null }
      }
    })
    const resB = await cliB.locateTurnInActiveChat!({ query })
    assert.equal(resB.ok, true)
    assert.equal(resB.matched, true)
    assert.equal(resB.findBarClosed, false)
    assert.equal(resB.closeMethod, 'skipped')
    assert.equal(
      cmdsB.some((c) => c[1] === 'press-key' && c.includes('Escape')),
      false,
      'must NEVER send Escape when focus is outside Find input'
    )
  })

  test('skips closing when user already dismissed Find bar or changed the query during settle window', async () => {
    const query = '锚点词原值校验防误关'

    // Case A: user manually closed Find bar during settle delay.
    let stateCallsA = 0
    const cmdsA: string[][] = []
    const cliA = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        cmdsA.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') {
          stateCallsA += 1
          const open = stateCallsA <= 2
          return snapOk(
            buildChatTree({
              findBar: open ? { query, statusText: '1/1', includeCloseButton: true } : null,
              focusedLine: 'The focused UI element is 20 container 对话.'
            })
          )
        }
        return { ok: true, result: null }
      }
    })
    const resA = await cliA.locateTurnInActiveChat!({ query })
    assert.equal(resA.ok, true)
    assert.equal(resA.matched, true)
    assert.equal(resA.findBarClosed, true)
    assert.equal(resA.closeMethod, 'already_closed')
    assert.equal(cmdsA.some((c) => c[1] === 'click' && c.includes('55')), false)
    assert.equal(cmdsA.some((c) => c[1] === 'press-key' && c.includes('Escape')), false)

    // Case B: user edited the Find bar query to something else during settle delay.
    let stateCallsB = 0
    const cmdsB: string[][] = []
    const cliB = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        cmdsB.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') {
          stateCallsB += 1
          const activeQuery = stateCallsB <= 2 ? query : '用户自己正在搜的新词'
          return snapOk(
            buildChatTree({
              findBar: { query: activeQuery, statusText: '1/3', includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        return { ok: true, result: null }
      }
    })
    const resB = await cliB.locateTurnInActiveChat!({ query })
    assert.equal(resB.ok, true)
    assert.equal(resB.matched, true)
    assert.equal(resB.findBarClosed, false)
    assert.equal(resB.closeMethod, 'skipped')
    assert.equal(cmdsB.some((c) => c[1] === 'click' && c.includes('55')), false)
    assert.equal(cmdsB.some((c) => c[1] === 'press-key' && c.includes('Escape')), false)
  })

  test('never sends close click or Escape on no-op, unopened, no_results, or timeout failure branches', async () => {
    const query = '根本搜不到的历史关键词'

    // 1. empty_query & unsupported_platform do zero computer calls.
    const noopCmds: string[][] = []
    const noopCli = createOrcaCliAdapter({
      platform: 'linux',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        noopCmds.push(args)
        return listWindowsOk
      }
    })
    assert.equal((await noopCli.locateTurnInActiveChat!({ query: '   ' })).reason, 'empty_query')
    assert.equal((await noopCli.locateTurnInActiveChat!({ query })).reason, 'unsupported_platform')
    assert.equal(noopCmds.length, 0)

    // 2. find_bar_not_opened never sends Escape or close click.
    const notOpenedCmds: string[][] = []
    const notOpenedCli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        notOpenedCmds.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') {
          return snapOk(buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' }))
        }
        return { ok: true, result: null }
      }
    })
    const notOpenedRes = await notOpenedCli.locateTurnInActiveChat!({ query })
    assert.equal(notOpenedRes.ok, false)
    assert.equal(notOpenedRes.reason, 'find_bar_not_opened')
    assert.equal(notOpenedCmds.some((c) => c[1] === 'click' && c.includes('55')), false)
    assert.equal(notOpenedCmds.some((c) => c[1] === 'press-key' && c.includes('Escape')), false)

    // 3. no_results never closes Find bar.
    const noResCmds: string[][] = []
    const noResCli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        noResCmds.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: { query, statusText: '没有结果', includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        return { ok: true, result: null }
      }
    })
    const noRes = await noResCli.locateTurnInActiveChat!({ query })
    assert.equal(noRes.ok, false)
    assert.equal(noRes.reason, 'no_results')
    assert.equal(noResCmds.some((c) => c[1] === 'click' && c.includes('55')), false)
    assert.equal(noResCmds.some((c) => c[1] === 'press-key' && c.includes('Escape')), false)

    // 4. Track B must NEVER blind-click transcript container center (`20 container 对话`) when composer is missing
    //    (clicking transcript center can accidentally toggle collapsible "工作了 22s >" tool blocks).
    const noComposerCmds: string[][] = []
    const noComposerTree = [
      '1 window Orca',
      '\t10 container Main',
      '\t\t20 container 对话',
      '\t\t30 pop up button 聊天设置',
      '\t40 container Board Pro',
      '\t\t41 button 旧回合卡片',
      'The focused UI element is 41 button 旧回合卡片.'
    ].join('\n')
    const noComposerCli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runNativeTurnLocate: async () => ({ ok: false, matched: false, fallbackRequired: true, detail: 'forced_track_b' }),
      runOrcaJson: async (args) => {
        noComposerCmds.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') return snapOk(noComposerTree)
        return { ok: true, result: null }
      }
    })
    await noComposerCli.locateTurnInActiveChat!({ query })
    assert.equal(
      noComposerCmds.some((c) => c[1] === 'click' && c.includes('20')),
      false,
      'Track B must never blind-click transcript container index 20'
    )
  })

  test('aborts cleanly during settle delay without closing, and newer locate supersedes older in-flight locate', async () => {
    // 1. Explicit AbortSignal fired while waiting in settle delay must suppress close click & Escape.
    const ac = new AbortController()
    const abortedCmds: string[][] = []
    const cliAbort = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async (ms) => {
        if (ms === LOCATE_MATCH_SETTLE_DELAY_MS) {
          ac.abort()
        }
      },
      runOrcaJson: async (args) => {
        abortedCmds.push(args)
        if (args[1] === 'list-windows') return listWindowsOk
        if (args[1] === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: { query: '卡片A关键词', statusText: '1/1', includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        return { ok: true, result: null }
      }
    })
    const abortedRes = await cliAbort.locateTurnInActiveChat!({ query: '卡片A关键词', signal: ac.signal })
    assert.equal(abortedRes.ok, false)
    assert.equal(abortedRes.reason, 'aborted')
    assert.equal(abortedCmds.some((c) => c[1] === 'click' && c.includes('55')), false)
    assert.equal(abortedCmds.some((c) => c[1] === 'press-key' && c.includes('Escape')), false)

    // 2. Same adapter: starting card B while card A is paused in settle delay must supersede A so A never closes B's Find bar.
    let currentQuery = '卡片A历史锚点'
    let barOpen = true
    const settleRelease: { fn?: () => void } = {}
    let firstEnteredSettle = false
    const closeClicksByQuery: string[] = []

    const cliRace = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async (ms, signal) => {
        if (ms === LOCATE_MATCH_SETTLE_DELAY_MS && !firstEnteredSettle) {
          firstEnteredSettle = true
          await new Promise<void>((resolve) => {
            settleRelease.fn = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
        }
      },
      runOrcaJson: async (args) => {
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: barOpen ? { query: currentQuery, statusText: '1/1', includeCloseButton: true } : null,
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        if (sub === 'set-value') {
          const valIdx = args.indexOf('--value')
          if (valIdx >= 0 && args[valIdx + 1]) currentQuery = args[valIdx + 1]
          barOpen = true
          return { ok: true, result: null }
        }
        if (sub === 'click' && args.includes('55')) {
          closeClicksByQuery.push(currentQuery)
          barOpen = false
          return { ok: true, result: null }
        }
        return { ok: true, result: null }
      }
    })

    const runA = cliRace.locateTurnInActiveChat!({ query: '卡片A历史锚点' })
    // Wait until A is parked inside settle delay before launching B.
    for (let i = 0; i < 20 && !firstEnteredSettle; i += 1) {
      await new Promise((r) => setTimeout(r, 1))
    }
    assert.equal(firstEnteredSettle, true)
    const runB = cliRace.locateTurnInActiveChat!({ query: '卡片B新锚点' })
    settleRelease.fn?.()

    const [resA, resB] = await Promise.all([runA, runB])
    assert.equal(resA.ok, false)
    assert.equal(resA.reason, 'aborted')
    assert.equal(resB.ok, true)
    assert.equal(resB.matched, true)
    assert.equal(resB.findBarClosed, true)
    assert.deepEqual(closeClicksByQuery, ['卡片B新锚点'])
  })

  test('dual-track locate uses native single-process fast-path with PID caching, and falls back seamlessly only on fallbackRequired', async () => {
    const cliCommands: string[][] = []
    const nativeCalls: Array<{ query: string; cachedOrcaPid?: number | null }> = []
    let nativeMode: 'ok' | 'no_results' | 'fallback' = 'ok'

    const cli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runNativeTurnLocate: async (opts) => {
        nativeCalls.push({ query: opts.query, cachedOrcaPid: opts.cachedOrcaPid })
        if (nativeMode === 'ok') {
          return {
            ok: true,
            matched: true,
            matchText: '1/1',
            findBarClosed: true,
            closeMethod: 'close_button',
            orcaPid: 703
          }
        }
        if (nativeMode === 'no_results') {
          return { ok: false, matched: false, reason: 'no_results', matchText: '没有结果', orcaPid: 703 }
        }
        return { ok: false, matched: false, fallbackRequired: true, orcaPid: 703, detail: 'focus_locked_in_plugin_webview' }
      },
      runOrcaJson: async (args) => {
        cliCommands.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: { query: '兜底关键词', statusText: '1/1', includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        if (sub === 'click' && args.includes('55')) {
          return snapOk(
            buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' }) +
              '\n'.padEnd(420, ' ')
          )
        }
        return { ok: true, result: null }
      }
    })

    // 1. Native fast path succeeds with 0 `orca computer` CLI calls and caches PID 703.
    const r1 = await cli.locateTurnInActiveChat!({ query: '首跳关键词' })
    assert.equal(r1.ok, true)
    assert.equal(r1.matched, true)
    assert.equal(r1.findBarClosed, true)
    assert.equal(cliCommands.length, 0)
    assert.equal(nativeCalls[0]?.cachedOrcaPid, null)

    // 2. Second jump passes cachedOrcaPid=703; deterministic no_results must NOT trigger fallback.
    nativeMode = 'no_results'
    const r2 = await cli.locateTurnInActiveChat!({ query: '搜不到的词' })
    assert.equal(r2.ok, false)
    assert.equal(r2.reason, 'no_results')
    assert.equal(nativeCalls[1]?.cachedOrcaPid, 703)
    assert.equal(cliCommands.length, 0)

    // 3. When native returns fallbackRequired=true, seamlessly falls back to streamlined `orca computer` track.
    nativeMode = 'fallback'
    const r3 = await cli.locateTurnInActiveChat!({ query: '兜底关键词' })
    assert.equal(r3.ok, true)
    assert.equal(r3.matched, true)
    assert.equal(r3.findBarClosed, true)
    assert.equal(r3.closeMethod, 'close_button')
    assert.ok(cliCommands.length > 0, 'expected fallback track to run orca computer commands')
  })

  test('persistent native AX unavailability trips cooldown circuit-breaker and routes directly to orca computer fallback', async () => {
    let nativeInvocations = 0
    const cliCommands: string[][] = []
    const cli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runNativeTurnLocate: async () => {
        nativeInvocations += 1
        return {
          ok: false,
          matched: false,
          fallbackRequired: true,
          reason: 'window_not_ready',
          detail: 'native_orca_ax_unavailable(pids=[703],axErr=-25204)'
        }
      },
      runOrcaJson: async (args) => {
        cliCommands.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            buildChatTree({
              findBar: { query: '熔断兜底词', statusText: '1/1', includeCloseButton: true },
              focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
            })
          )
        }
        if (sub === 'click' && args.includes('55')) {
          return snapOk(
            buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' }) +
              '\n'.padEnd(420, ' ')
          )
        }
        return { ok: true, result: null }
      }
    })

    const r1 = await cli.locateTurnInActiveChat!({ query: '熔断兜底词' })
    assert.equal(r1.ok, true)
    assert.equal(r1.matched, true)
    assert.equal(r1.findBarClosed, true)
    assert.equal(nativeInvocations, 1)

    // Second call skips native helper completely during cooldown and succeeds via Track B directly.
    const r2 = await cli.locateTurnInActiveChat!({ query: '熔断兜底词' })
    assert.equal(r2.ok, true)
    assert.equal(r2.matched, true)
    assert.equal(nativeInvocations, 1, 'must bypass native AX helper while unavailable cooldown is active')
    assert.ok(cliCommands.length >= 2)
  })

  test('streamlined orca computer fallback reuses inline action snapshots and caches window id across runs', async () => {
    const query = '内联快照免二次扫描'
    const cmds: string[][] = []
    const fullClosedTree =
      buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' }) +
      '\n' +
      'x'.repeat(420)
    const fullOpenEmptyTree = buildChatTree({
      findBar: { query: '', includeCloseButton: true },
      focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
    })
    const fullMatchedTree = buildChatTree({
      findBar: { query, statusText: '1/1', includeCloseButton: true },
      focusedLine: 'The focused UI element is 51 text field (settable) 在聊天中查找.'
    })

    const cli = createOrcaCliAdapter({
      platform: 'darwin',
      sleep: async () => undefined,
      runOrcaJson: async (args) => {
        cmds.push(args)
        const sub = args[1]
        if (sub === 'list-windows') return listWindowsOk
        if (sub === 'get-app-state') {
          return snapOk(
            cmds.some((c) => c[1] === 'set-value')
              ? fullMatchedTree
              : buildChatTree({ findBar: null, focusedLine: 'The focused UI element is 20 container 对话.' })
          )
        }
        if (sub === 'hotkey' && args.includes('CmdOrCtrl+F')) return snapOk(fullOpenEmptyTree)
        if (sub === 'set-value') return snapOk(fullMatchedTree)
        if (sub === 'click' && args.includes('55')) return snapOk(fullClosedTree)
        return { ok: true, result: null }
      }
    })

    const r1 = await cli.locateTurnInActiveChat!({ query })
    assert.equal(r1.ok, true)
    assert.equal(r1.matched, true)
    assert.equal(r1.findBarClosed, true)
    assert.equal(r1.closeMethod, 'close_button')
    // Only 1 list-windows, 2 get-app-state (initial ready + pre-close settle guard), 1 hotkey, 1 set-value, 1 close click = 6 total (down from 12+).
    assert.equal(cmds.filter((c) => c[1] === 'list-windows').length, 1)
    assert.equal(cmds.filter((c) => c[1] === 'get-app-state').length, 2)

    // Second run on same adapter skips `list-windows` via cachedOrcaWindowId.
    const beforeRun2 = cmds.length
    const r2 = await cli.locateTurnInActiveChat!({ query })
    assert.equal(r2.ok, true)
    assert.equal(cmds.slice(beforeRun2).filter((c) => c[1] === 'list-windows').length, 0)
  })
})

describe('readSessionTranscript fast SQLite path and CLI fallback', () => {
  test('extractTranscriptMessagesFromJournalPayloads parses blocks and plain text payloads cleanly', () => {
    const msgs = extractTranscriptMessagesFromJournalPayloads([
      JSON.stringify({ body: { role: 'user', blocks: [{ type: 'text', text: '第一句提问' }, { type: 'image' }] } }),
      JSON.stringify({ body: { role: 'assistant', text: '纯文本回复' } }),
      JSON.stringify({ body: { role: 'system', text: 'ignored' } }),
      'invalid-json',
      null
    ])
    assert.deepEqual(msgs, [
      { role: 'user', text: '第一句提问' },
      { role: 'assistant', text: '纯文本回复' }
    ])
  })

  test('readSessionTranscript prefers readTranscriptFromDb and falls back to orca agent read when DB returns empty/null', async () => {
    const cliCalls: string[][] = []
    let dbResult: { role: 'user' | 'assistant'; text: string }[] | null = [
      { role: 'user', text: '来自本地SQLite的毫秒直读' }
    ]
    const cli = createOrcaCliAdapter({
      readTranscriptFromDb: async () => dbResult,
      runOrcaJson: async (args) => {
        cliCalls.push(args)
        return {
          ok: true,
          result: { entries: [{ kind: 'message', role: 'user', text: '来自CLI兜底' }] }
        }
      }
    })

    const fast = await cli.readSessionTranscript!('sid-1')
    assert.deepEqual(fast, [{ role: 'user', text: '来自本地SQLite的毫秒直读' }])
    assert.equal(cliCalls.length, 0)

    dbResult = null
    const fallback = await cli.readSessionTranscript!('sid-1')
    assert.deepEqual(fallback, [{ role: 'user', text: '来自CLI兜底' }])
    assert.equal(cliCalls.length, 1)
  })
})

describe('CLI terminal handle matching and renameSessionTitle fallback', () => {
  test('matchTerminalHandleForSession supports tabId:leafId, prefixed terminal/pty keys, direct handles, and unique tabId', () => {
    const terms = [
      { handle: 'term_aaa', tabId: '11111111-1111-1111-1111-111111111111', leafId: '22222222-2222-2222-2222-222222222222' },
      { handle: 'term_bbb', tabId: '33333333-3333-3333-3333-333333333333', leafId: '44444444-4444-4444-4444-444444444444' }
    ]
    assert.equal(
      matchTerminalHandleForSession(terms, '11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222'),
      'term_aaa'
    )
    assert.equal(
      matchTerminalHandleForSession(terms, 'terminal:11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222'),
      'term_aaa'
    )
    assert.equal(matchTerminalHandleForSession(terms, 'pty:term_bbb'), 'term_bbb')
    assert.equal(matchTerminalHandleForSession(terms, '33333333-3333-3333-3333-333333333333'), 'term_bbb')
    assert.equal(matchTerminalHandleForSession(terms, 'unmatched-key'), null)
  })

  test('renameSessionTitle falls back from chat rename to terminal rename and set-pane-title for qoder CLI sessions', async () => {
    const calls: string[][] = []
    const cli = createOrcaCliAdapter({
      runOrcaJson: async (args) => {
        calls.push(args)
        if (args[0] === 'chat' && args[1] === 'rename') {
          return { ok: false, error: 'No chat with session id' }
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              terminals: [
                {
                  handle: 'term_qoder_1',
                  tabId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
                  leafId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
                }
              ]
            }
          }
        }
        if (args[0] === 'terminal' && args[1] === 'rename') {
          return { ok: false, error: 'tab rename unsupported' }
        }
        if (args[0] === 'terminal' && args[1] === 'set-pane-title') {
          return { ok: true, result: { updated: true } }
        }
        return { ok: false }
      }
    })

    const ok = await cli.renameSessionTitle!(
      {
        id: 'qoder-sess-1',
        kind: 'terminal',
        paneKey: 'terminal:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
      },
      '排查qoder自动标题'
    )
    assert.equal(ok, true)
    assert.ok(calls.some((c) => c[0] === 'terminal' && c[1] === 'rename' && c.includes('term_qoder_1')))
    assert.ok(calls.some((c) => c[0] === 'terminal' && c[1] === 'set-pane-title' && c.includes('term_qoder_1')))
  })
})

describe('Cross-Bot pending ask & Waiting Item external wait tracking', () => {
  const makeBotSession = (overrides: Partial<LiveSession> & Pick<LiveSession, 'id' | 'rawState'>): LiveSession => ({
    kind: 'chat',
    agent: 'antigravity',
    worktreeId: 'folder:bot',
    workspace: 'GrowthBot',
    repo: 'Bots',
    paneKey: `structured-agent-session-${overrides.id}:p`,
    title: 'GrowthBot',
    isBotChat: true,
    botName: 'GrowthBot',
    lastAssistantMessage: '已委托给 ShipBot 处理，等待回复。',
    updatedAt: 1_797_482_400_000,
    ...overrides
  })

  test('marks waitingForExternal for pending cross-Bot asks and Waiting items while filtering stale/answered/one-way notices and protecting blocking states', () => {
    const now = 1_797_482_500_000
    const sessions: LiveSession[] = [
      makeBotSession({ id: 'chat:ask-pending', rawState: 'done', updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:ask-answered', rawState: 'done', updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:ask-stale', rawState: 'done', updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:handoff-notice', rawState: 'done', updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:item-waiting', rawState: 'done', isHomeChat: true, updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:item-needs-you', rawState: 'done', updatedAt: now - 30_000 }),
      makeBotSession({ id: 'chat:raw-blocked', rawState: 'waiting', updatedAt: now - 30_000 })
    ]

    const pendingBotAsks: RawPendingBotAsk[] = [
      // 1. Live unanswered cross-Bot `question` -> MUST mark waitingForExternal.
      {
        fromHandle: 'orca_session_id:ask-pending',
        messageId: 'msg_q_open',
        fromBotId: 'bot-growth',
        toBotId: 'bot-ship',
        purpose: 'question',
        msgType: 'question',
        toHandle: 'orca_session_id:target-ship',
        createdAt: now - 60_000,
        outcome: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      },
      // 2. Answered ask (outcome or reply message present) -> MUST NOT mark waitingForExternal.
      {
        fromHandle: 'orca_session_id:ask-answered',
        messageId: 'msg_q_done',
        fromBotId: 'bot-growth',
        toBotId: 'bot-ship',
        purpose: 'question',
        msgType: 'question',
        createdAt: now - 60_000,
        outcome: 'answered',
        hasReplyMessage: true
      },
      // 3. Stale (>24h) orphan open_bot_requests handoff -> MUST NOT lock session forever.
      {
        fromHandle: 'orca_session_id:ask-stale',
        messageId: 'msg_stale_6d',
        fromBotId: 'bot-ops',
        toBotId: 'bot-ship',
        purpose: 'handoff',
        msgType: 'handoff',
        createdAt: now - 6 * 24 * 60 * 60 * 1000,
        outcome: null
      },
      // 4. One-way completion/wake notice handoff carrying `answersRequest` -> MUST NOT lock sender.
      {
        fromHandle: 'orca_session_id:handoff-notice',
        messageId: 'msg_notice_1',
        fromBotId: 'bot-ship',
        toBotId: 'bot-ship',
        purpose: 'handoff',
        msgType: 'handoff',
        createdAt: now - 10_000,
        answersRequest: 'msg_prev_req',
        outcome: null
      },
      // 5. Non-session plugin sender -> safely ignored.
      {
        fromHandle: 'plugin:board-pro',
        messageId: 'msg_plugin_1',
        purpose: 'handoff',
        msgType: 'handoff',
        createdAt: now - 10_000,
        outcome: null
      },
      // 6. Session with BOTH pending ask AND active needs_you item -> high-priority blocking wins!
      {
        fromHandle: 'orca_session_id:item-needs-you',
        messageId: 'msg_q_blocked',
        fromBotId: 'bot-growth',
        toBotId: 'bot-ship',
        purpose: 'question',
        msgType: 'question',
        createdAt: now - 15_000,
        outcome: null
      },
      // 7. Session in rawState `waiting` (interactive ask_question) with pending ask -> high-priority blocking wins!
      {
        fromHandle: 'orca_session_id:raw-blocked',
        messageId: 'msg_q_raw_wait',
        fromBotId: 'bot-growth',
        toBotId: 'bot-ship',
        purpose: 'question',
        msgType: 'question',
        createdAt: now - 15_000,
        outcome: null
      }
    ]

    const botItemChatStates: RawBotItemChatState[] = [
      {
        uid: 'uid-305',
        number: 305,
        ownerBotId: 'bot-growth',
        chatId: 'item-waiting',
        status: 'waiting',
        title: '等待 ShipBot 上线预警模块',
        updatedAt: now - 20_000
      },
      {
        uid: 'uid-291-wait',
        number: 292,
        ownerBotId: 'bot-growth',
        chatId: 'item-needs-you',
        status: 'waiting',
        title: '同会话另有等待项',
        updatedAt: now - 25_000
      },
      {
        uid: 'uid-291',
        number: 291,
        ownerBotId: 'bot-growth',
        chatId: 'item-needs-you',
        status: 'needs_you',
        title: '需要主人拍板方案',
        updatedAt: now - 5_000
      }
    ]

    const enriched = applyWorktreeHierarchy(
      sessions,
      [],
      [],
      now,
      [],
      [],
      new Map(),
      new Map(),
      new Map(),
      new Map(),
      [],
      true,
      pendingBotAsks,
      botItemChatStates
    )

    const byId = new Map(enriched.map((s) => [s.id, s]))
    assert.equal(byId.get('chat:ask-pending')?.waitingForExternal, true)
    assert.equal(byId.get('chat:item-waiting')?.waitingForExternal, true)
    assert.equal(byId.get('chat:ask-answered')?.waitingForExternal, undefined)
    assert.equal(byId.get('chat:ask-stale')?.waitingForExternal, undefined)
    assert.equal(byId.get('chat:handoff-notice')?.waitingForExternal, undefined)
    assert.equal(byId.get('chat:item-needs-you')?.waitingForExternal, undefined, 'active needs_you item must override external waiting')
    assert.equal(byId.get('chat:raw-blocked')?.waitingForExternal, undefined, 'blocked/waiting rawState must override external waiting')

    // Interruption detector must NOT flag an externally waiting Bot chat as stalled.
    const stalledCheck = detectSessionInterruption({
      rawState: 'done',
      activeChildCount: 0,
      waitingForExternal: true,
      taskSteps: [{ title: '等待 ShipBot 回传结果', status: 'in_progress' }],
      updatedAt: now - STALLED_GRACE_WINDOW_MS - 10_000,
      now
    })
    assert.equal(stalledCheck, undefined)
  })

  test('reads real SQLite orchestration.db + bot-items.sqlite in single batch and caches across fast polls with zero N+1 CLI spawns', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-crossbot-wait-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      const itemsPath = path.join(tmpDir, 'bot-items.sqlite')
      const nowIso = new Date().toISOString().replace('T', ' ').slice(0, 19)
      const nowMs = Date.now()

      await new Promise<void>((resolve, reject) => {
        const py = [
          'import json, sqlite3, sys',
          'orch = sqlite3.connect(sys.argv[1])',
          'orch.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE open_bot_requests (from_handle TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(from_handle, message_id)) WITHOUT ROWID;',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '""")',
          'now_iso = sys.argv[3]',
          'orch.execute("INSERT INTO open_bot_requests VALUES (?, ?)", ("orca_session_id:bot-ask-1", "msg_open_q"))',
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_open_q", "rk1", "bot-a", "bot-b", "question", 1, json.dumps({"purpose":"question"}), now_iso))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_open_q", "orca_session_id:bot-ask-1", "orca_session_id:bot-b-1", "question", 1, None, None, now_iso))',
          'orch.execute("INSERT INTO open_bot_requests VALUES (?, ?)", ("orca_session_id:bot-notice-1", "msg_notice_h"))',
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_notice_h", "rk2", "bot-b", "bot-b", "handoff", 2, json.dumps({"answersRequest":"msg_old"}), now_iso))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_notice_h", "orca_session_id:bot-notice-1", "orca_session_id:bot-b-2", "handoff", 1, None, None, now_iso))',
          'orch.commit(); orch.close()',
          'items = sqlite3.connect(sys.argv[2])',
          'items.executescript("""',
          '  CREATE TABLE items (uid TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, owner_bot_id TEXT NOT NULL, chat_id TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL);',
          '""")',
          'now_ms = int(sys.argv[4])',
          'items.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("u1", 305, "bot-a", "bot-wait-item", "waiting", "等 ShipBot 上线", now_ms, now_ms))',
          'items.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("u2", 291, "bot-a", "bot-needs-you", "needs_you", "需要主人拍板", now_ms, now_ms))',
          'items.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("u3", 302, "bot-a", "bot-done-item", "done", "已完成项", now_ms, now_ms))',
          'items.commit(); items.close()'
        ].join('\n')
        execFile('python3', ['-c', py, orchPath, itemsPath, nowIso, String(nowMs)], {}, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })

      process.env.ORCA_USER_DATA_PATH = tmpDir

      const sessionIds = ['bot-ask-1', 'bot-notice-1', 'bot-wait-item', 'bot-needs-you', 'bot-done-item', 'bot-idle-6']
      const [orchRes, itemsRes] = await Promise.all([
        readOrchestrationCrossBotSignals(sessionIds),
        readBotItemChatStates()
      ])
      assert.equal(orchRes.ok, true)
      assert.equal(orchRes.pendingBotAsks.length, 2)
      assert.equal(orchRes.pendingBotAsks.find((r) => r.messageId === 'msg_open_q')?.purpose, 'question')
      assert.equal(orchRes.pendingBotAsks.find((r) => r.messageId === 'msg_notice_h')?.answersRequest, 'msg_old')

      assert.equal(itemsRes.ok, true)
      assert.equal(itemsRes.rows.length, 2)
      assert.equal(itemsRes.rows.find((r) => r.chatId === 'bot-wait-item')?.status, 'waiting')
      assert.equal(itemsRes.rows.find((r) => r.chatId === 'bot-needs-you')?.status, 'needs_you')

      // Verify createOrcaCliAdapter slow + fast track reuse batch SQLite reads with ZERO per-session `bot asks` / `bot item` CLI spawns!
      const cliCalls: string[][] = []
      const cli = createOrcaCliAdapter({
        runOrcaJson: async (args) => {
          cliCalls.push(args)
          if (args[0] === 'agent' && args[1] === 'list') {
            return {
              ok: true,
              result: {
                agents: sessionIds.map((id) => ({
                  orcaSessionId: `chat:${id}`,
                  kind: 'chat',
                  agent: 'antigravity',
                  state: 'done',
                  worktreeId: 'folder:bot-a',
                  workspace: 'GrowthBot',
                  repo: 'Bots',
                  paneKey: `structured-agent-session-${id}:p`,
                  title: id,
                  lastAssistantMessage: '等待对方回复',
                  updatedAt: nowMs
                }))
              }
            }
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            return {
              ok: true,
              result: {
                worktrees: [
                  {
                    worktreeId: 'folder:bot-a',
                    bot: 'GrowthBot',
                    botHome: true,
                    repo: 'Bots',
                    displayName: 'GrowthBot',
                    agents: sessionIds.map((id) => ({
                      orcaSessionId: id,
                      paneKey: `structured-agent-session-${id}:p`,
                      state: 'done'
                    }))
                  }
                ]
              }
            }
          }
          return { ok: true, result: {} }
        }
      })

      const slowList = (await cli.listSessionsWithMeta({ track: 'slow' })).sessions
      assert.equal(slowList.find((s) => s.id === 'chat:bot-ask-1')?.waitingForExternal, true)
      assert.equal(slowList.find((s) => s.id === 'chat:bot-wait-item')?.waitingForExternal, true)
      assert.equal(slowList.find((s) => s.id === 'chat:bot-notice-1')?.waitingForExternal, undefined)
      assert.equal(slowList.find((s) => s.id === 'chat:bot-needs-you')?.waitingForExternal, undefined)
      assert.equal(slowList.find((s) => s.id === 'chat:bot-done-item')?.waitingForExternal, undefined)
      assert.equal(
        cliCalls.filter((c) => c[0] === 'bot' && (c[1] === 'asks' || c[1] === 'item')).length,
        0,
        'must NEVER spawn per-session orca bot asks / bot item CLI subprocesses'
      )

      // Fast track must reuse cached cross-Bot signals with only 1 `agent list` CLI call.
      const beforeFastCalls = cliCalls.length
      const fastList = (await cli.listSessionsWithMeta({ track: 'fast' })).sessions
      assert.equal(cliCalls.length - beforeFastCalls, 1)
      assert.deepEqual(cliCalls[cliCalls.length - 1], ['agent', 'list', '--json'])
      assert.equal(fastList.find((s) => s.id === 'chat:bot-ask-1')?.waitingForExternal, true)
      assert.equal(fastList.find((s) => s.id === 'chat:bot-wait-item')?.waitingForExternal, true)
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('extracts cross-Bot question delegations from bot_requests (absent from worker_dock_delegations) and folds 3-level hierarchy after early ack', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-crossbot-q-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      const nowMs = Date.now()
      const tAskIso = new Date(nowMs - 18 * 60_000).toISOString().replace('T', ' ').slice(0, 19)
      const tExistingIso = new Date(nowMs - 10 * 60_000).toISOString().replace('T', ' ').slice(0, 19)
      const tFallbackIso = new Date(nowMs - 8 * 60_000).toISOString().replace('T', ' ').slice(0, 19)

      await new Promise<void>((resolve, reject) => {
        const py = [
          'import json, sqlite3, sys',
          'orch = sqlite3.connect(sys.argv[1])',
          'orch.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE open_bot_requests (from_handle TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(from_handle, message_id)) WITHOUT ROWID;',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL, taken_by TEXT);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, recorded_at TEXT, ended_at TEXT);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '  CREATE TABLE runs (id TEXT PRIMARY KEY, coordinator_orca_session_id TEXT);',
          '""")',
          't_ask, t_existing, t_fallback = sys.argv[2], sys.argv[3], sys.argv[4]',
          // 1. Non-Home Chat AlphaBot topic -> BetaBot new chat via purpose=question (NOT in worker_dock_delegations, already acked so NOT in open_bot_requests, outcome=unanswered, ended_at=NULL)
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_child", "rk_q1", "bot-alpha", "bot-beta", "question", 1, json.dumps({"purpose":"question"}), t_ask, "session:beta-child-1"))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_child", "orca_session_id:alpha-topic-1", "orca_session_id:beta-child-1", "question", 1, None, None, t_ask))',
          'orch.execute("INSERT INTO bot_request_outcomes VALUES (?, ?, ?, ?)", ("msg_q_child", "unanswered", t_ask, None))',
          // 2. Cross-Bot question targeting an existing run resolved via taken_by
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_run_taken", "rk_q2", "bot-alpha", "bot-gamma", "question", 1, json.dumps({"purpose":"question"}), t_existing, "session:gamma-existing-1"))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_run_taken", "orca_session_id:alpha-topic-1", "run:run_gamma_1", "question", 1, None, None, t_existing))',
          // 3. Cross-Bot question targeting an existing run with NULL taken_by, resolved via runs.coordinator_orca_session_id
          'orch.execute("INSERT INTO runs VALUES (?, ?)", ("run_delta_1", "delta-run-coord-1"))',
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_run_fallback", "rk_q3", "bot-alpha", "bot-delta", "question", 1, json.dumps({"purpose":"question"}), t_fallback, None))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_q_run_fallback", "orca_session_id:alpha-topic-1", "run:run_delta_1", "question", 1, None, None, t_fallback))',
          // 4. Noise rows that MUST be ignored: purpose=status and plugin sender
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_status_noise", "rk_s1", "bot-alpha", "bot-beta", "status", 1, json.dumps({"purpose":"status"}), t_ask, "session:beta-child-1"))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_status_noise", "orca_session_id:alpha-topic-1", "orca_session_id:beta-child-1", "status", 1, None, None, t_ask))',
          'orch.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_plugin_noise", "rk_p1", None, "bot-beta", "handoff", 1, json.dumps({"purpose":"handoff"}), t_ask, None))',
          'orch.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_plugin_noise", "plugin:board-pro", "orca_session_id:beta-child-1", "handoff", 1, None, None, t_ask))',
          'orch.commit(); orch.close()'
        ].join('\n')
        execFile('python3', ['-c', py, orchPath, tAskIso, tExistingIso, tFallbackIso], {}, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const sessionIds = ['alpha-topic-1', 'beta-child-1', 'gamma-existing-1', 'delta-run-coord-1', 'worker-web-1']
      const signals = await readOrchestrationCrossBotSignals(sessionIds)
      assert.equal(signals.ok, true)

      const qChildEdge = signals.dockDelegations.find((d) => d.messageId === 'msg_q_child')
      assert.ok(qChildEdge, 'must extract cross-Bot question edge from bot_requests even when absent from worker_dock_delegations')
      assert.equal(qChildEdge?.source, 'alpha-topic-1')
      assert.equal(qChildEdge?.target, 'beta-child-1')
      assert.equal(qChildEdge?.purpose, 'question')

      const qRunTaken = signals.dockDelegations.find((d) => d.messageId === 'msg_q_run_taken')
      assert.equal(qRunTaken?.source, 'alpha-topic-1')
      assert.equal(qRunTaken?.target, 'gamma-existing-1')

      const qRunFallback = signals.dockDelegations.find((d) => d.messageId === 'msg_q_run_fallback')
      assert.equal(qRunFallback?.source, 'alpha-topic-1')
      assert.equal(qRunFallback?.target, 'delta-run-coord-1')

      assert.equal(signals.dockDelegations.some((d) => d.messageId === 'msg_status_noise'), false)
      assert.equal(signals.dockDelegations.some((d) => d.messageId === 'msg_plugin_noise'), false)

      // Now verify full 3-level hierarchy: non-Home Chat AlphaBot -> acked BetaBot (prompt overwritten by worker_done) -> running grandchild worker
      const rawSessions: LiveSession[] = [
        {
          id: 'alpha-topic-1',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'folder:bot-alpha',
          workspace: 'AlphaBot',
          repo: 'Bots',
          paneKey: 'structured-agent-session-alpha-topic-1:p1',
          title: '排查并修复多处数据缺失',
          lastAssistantMessage: '',
          updatedAt: nowMs - 60_000,
          stateStartedAt: nowMs - 25 * 60_000
        },
        {
          id: 'beta-child-1',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'folder:bot-beta',
          workspace: 'BetaBot',
          repo: 'Bots',
          paneKey: 'structured-agent-session-beta-child-1:p2',
          title: 'AlphaBot: 修复全景页字段错配与表格错位',
          lastAssistantMessage: '',
          updatedAt: nowMs - 15_000,
          stateStartedAt: nowMs - 17 * 60_000
        },
        {
          id: 'worker-web-1',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'working',
          worktreeId: 'wt:demo-web',
          workspace: 'fix-demo-web',
          repo: 'demo-board',
          paneKey: 'structured-agent-session-worker-web-1:p3',
          title: '修复 Web 全景页字段错配',
          lastAssistantMessage: '',
          updatedAt: nowMs - 2_000,
          stateStartedAt: nowMs - 2 * 60_000
        }
      ]
      const worktrees = [
        {
          worktreeId: 'folder:bot-alpha',
          bot: 'AlphaBot',
          botHome: true,
          repo: 'Bots',
          agents: [
            {
              orcaSessionId: 'alpha-topic-1',
              paneKey: 'structured-agent-session-alpha-topic-1:p1',
              state: 'done',
              activity: { title: '排查并修复多处数据缺失' }
            }
          ]
        },
        {
          worktreeId: 'folder:bot-beta',
          bot: 'BetaBot',
          botHome: true,
          repo: 'Bots',
          agents: [
            {
              orcaSessionId: 'beta-child-1',
              paneKey: 'structured-agent-session-beta-child-1:p2',
              state: 'done',
              stateStartedAt: nowMs - 17 * 60_000,
              activity: { title: 'AlphaBot: 修复全景页字段错配与表格错位' },
              prompt: '──── From: STRUCTWORKER_IOS (worker_done) ──── Subject: ios fix done'
            }
          ]
        },
        {
          worktreeId: 'wt:demo-web',
          repo: 'demo-board',
          agents: [
            {
              orcaSessionId: 'worker-web-1',
              paneKey: 'structured-agent-session-worker-web-1:p3',
              parentPaneKey: 'structured-agent-session-beta-child-1:p2',
              state: 'working'
            }
          ]
        }
      ]

      const enriched = applyWorktreeHierarchy(
        rawSessions,
        worktrees,
        [],
        nowMs,
        [],
        [],
        new Map(),
        new Map(),
        new Map(),
        new Map(),
        signals.dockDelegations
      )

      const alpha = enriched.find((s) => s.id === 'alpha-topic-1')!
      const beta = enriched.find((s) => s.id === 'beta-child-1')!
      const leaf = enriched.find((s) => s.id === 'worker-web-1')!

      assert.equal(beta.parentSessionId, 'alpha-topic-1')
      assert.equal(beta.parentSessionTitle, '排查并修复多处数据缺失')
      assert.equal(leaf.parentSessionId, 'beta-child-1')
      assert.equal(beta.activeChildCount, 1)
      assert.equal(alpha.activeChildCount, 2)
      assert.ok(alpha.activeChildSessionIds?.includes('beta-child-1'))
      assert.ok(alpha.activeChildSessionIds?.includes('worker-web-1'))

      // Verify UI runningGrouping folds all 3 into 1 top-level root with depth=1 and depth=2 descendants
      const toWorkingCard = (s: LiveSession): ReviewCard => ({
        id: s.id,
        kind: s.kind,
        agent: s.agent,
        worktreeId: s.worktreeId,
        workspace: s.workspace,
        repo: s.repo,
        paneKey: s.paneKey,
        title: s.title,
        replyPreview: s.lastAssistantMessage,
        needsDecision: false,
        waitingForChildren: (s.activeChildCount ?? 0) > 0 && s.rawState === 'done',
        bucket: 'working',
        rawState: s.rawState,
        updatedAt: s.updatedAt,
        isBotChat: s.isBotChat,
        botName: s.botName,
        parentSessionId: s.parentSessionId,
        parentSessionTitle: s.parentSessionTitle,
        childSessionIds: s.activeChildSessionIds,
        activeChildCount: s.activeChildCount ?? 0,
        reviewSinceAt: null,
        completedAt: null
      })
      const alphaCard = toWorkingCard(alpha)
      const betaCard = toWorkingCard(beta)
      const leafCard = toWorkingCard(leaf)
      // Feed the domain engine's ExecutionTree shape produced from the resolved hierarchy into pure UI adapter.
      const mkTreeNode = (
        card: ReviewCard,
        depth: number,
        parentId: string | null,
        childIds: string[]
      ) => ({
        sessionId: card.id,
        depth,
        parentId,
        edgeKind: parentId ? ('cross_bot_delegation' as const) : null,
        attachment: parentId
          ? { kind: 'attached_child' as const, parentId, edgeKind: 'cross_bot_delegation' as const }
          : { kind: 'root' as const },
        childIds,
        subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
        card: {
          cardType: 'session' as const,
          id: card.id,
          needsDecision: false,
          hasUnackedHardHealth: false,
          session: {
            id: card.id,
            bareId: card.id,
            kind: 'chat' as const,
            origin: 'human' as const,
            title: card.title,
            workspace: card.workspace,
            agent: card.agent,
            isBotChat: Boolean(card.isBotChat),
            isHomeChat: false,
            isBackfilledBotChat: false,
            isSupervisedWorker: false,
            isDispatchedWorkerPrompt: false,
            hadHumanInteraction: true,
            rawState: card.rawState,
            updatedAt: card.updatedAt,
            replyHash: '',
            normalizedReplyHash: '',
            activeBgTaskCount: 0,
            ownActiveChildCount: childIds.length,
            liveness: 'running_self' as const,
            health: { kind: 'ok' as const },
            attention: 'acked' as const,
            hiddenInDone: false,
            hasUnackedHardHealth: false,
            hasGenuineNewReply: false,
            workingSinceAt: card.updatedAt,
            reviewSinceAt: null,
            completedAt: null,
            archivedAt: null,
            snooze: null,
            linkedDecisionIds: [],
            parentEdge: null,
            childNodeIds: childIds,
            subtreeStats: { running: childIds.length, blocked: 0, interrupted: 0, total: childIds.length },
            depth
          }
        },
        interruptedChildRefs: []
      })
      const workingTree = {
        roots: [alphaCard.id],
        orphanRoots: [],
        nodesById: {
          [alphaCard.id]: mkTreeNode(alphaCard, 0, null, [betaCard.id]),
          [betaCard.id]: mkTreeNode(betaCard, 1, alphaCard.id, [leafCard.id]),
          [leafCard.id]: mkTreeNode(leafCard, 2, betaCard.id, [])
        },
        counts: { workingRoots: 1, workingSubtasks: 2, workingTotal: 3 }
      }
      const summary = buildRunningHierarchy(workingTree, [betaCard, alphaCard, leafCard], {
        locale: 'zh'
      })
      assert.equal(summary.mainCount, 1, 'cross-Bot question child + grandchild must fold into 1 main task')
      assert.equal(summary.subtaskCount, 2)
      assert.equal(summary.totalCount, 3)
      assert.equal(summary.groups[0]?.card.id, 'alpha-topic-1')
      assert.deepEqual(
        summary.groups[0]?.childNodes?.map((n) => ({ id: n.card.id, depth: n.depth, parentId: n.parentId })),
        [
          { id: 'beta-child-1', depth: 1, parentId: 'alpha-topic-1' },
          { id: 'worker-web-1', depth: 2, parentId: 'beta-child-1' }
        ]
      )
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('guards cross-Bot question/handoff edges against cycles, reverse answersRequest callbacks, endedAt reuse, and Home Chat new turns', () => {
    const now = 1_797_490_000_000
    const mk = (id: string, overrides: Partial<LiveSession> = {}): LiveSession => ({
      id,
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      worktreeId: 'folder:bot',
      workspace: 'Bot',
      repo: 'Bots',
      paneKey: `structured-agent-session-${id}:p`,
      title: id,
      lastAssistantMessage: '',
      updatedAt: now - 2_000,
      stateStartedAt: now - 120_000,
      ...overrides
    })

    const sessions: LiveSession[] = [
      mk('cb-parent', { rawState: 'done', workspace: 'AlphaBot', title: '上游派发' }),
      mk('cb-child', { rawState: 'working', workspace: 'BetaBot', title: '下游接单' }),
      mk('downstream-a', { rawState: 'done', workspace: 'AlphaBot', title: '中转 A' }),
      mk('downstream-b', { rawState: 'working', workspace: 'BetaBot', title: '执行 B' }),
      mk('cyc-q-a', { rawState: 'working', workspace: 'AlphaBot', title: '互问 A' }),
      mk('cyc-q-b', { rawState: 'working', workspace: 'BetaBot', title: '互问 B' }),
      mk('ended-parent', { rawState: 'done', workspace: 'AlphaBot', title: '旧父任务' }),
      mk('reused-topic', {
        rawState: 'working',
        workspace: 'BetaBot',
        title: '主人新开一轮独立需求',
        stateStartedAt: now - 30_000,
        updatedAt: now - 1_000
      }),
      mk('home-stale-parent', { rawState: 'done', workspace: 'AlphaBot', title: '旧提问父会话' }),
      mk('home-stale-target', {
        rawState: 'working',
        workspace: 'BetaBot',
        title: '主聊天',
        isHomeChat: true,
        stateStartedAt: now - 20_000,
        updatedAt: now - 1_000
      })
    ]

    const dockDelegations: RawDockDelegation[] = [
      // 1. Reverse completion callback: cb-parent -> cb-child (older), then cb-child -> cb-parent answering msg_cb_1 (newer).
      // Callback MUST NOT flip parent/child!
      {
        source: 'cb-parent',
        target: 'cb-child',
        lastAt: now - 600_000,
        messageId: 'msg_cb_1',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false
      },
      {
        source: 'cb-child',
        target: 'cb-parent',
        lastAt: now - 100_000,
        messageId: 'msg_cb_2',
        msgType: 'handoff',
        purpose: 'handoff',
        answersRequest: 'msg_cb_1',
        outcome: null,
        isOpenRequest: true
      },
      // 2. Downstream delegation carrying upstream answersRequest to a third-party message -> MUST STILL BIND!
      {
        source: 'downstream-a',
        target: 'downstream-b',
        lastAt: now - 200_000,
        messageId: 'msg_down_2',
        msgType: 'handoff',
        purpose: 'handoff',
        answersRequest: 'msg_third_party_0',
        outcome: 'answered',
        isOpenRequest: false
      },
      // 3. Mutual question cycle A <-> B: newer direction wins, older dropped, zero cycle.
      {
        source: 'cyc-q-a',
        target: 'cyc-q-b',
        lastAt: now - 300_000,
        messageId: 'msg_cyc_1',
        msgType: 'question',
        purpose: 'question',
        outcome: 'unanswered',
        isOpenRequest: false
      },
      {
        source: 'cyc-q-b',
        target: 'cyc-q-a',
        lastAt: now - 50_000,
        messageId: 'msg_cyc_2',
        msgType: 'question',
        purpose: 'question',
        outcome: 'unanswered',
        isOpenRequest: false
      },
      // 4. Ended historical handoff (endedAt 2h ago) on a topic chat reused by owner 30s ago -> MUST NOT bind!
      {
        source: 'ended-parent',
        target: 'reused-topic',
        lastAt: now - 7_500_000,
        messageId: 'msg_ended_1',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false,
        endedAt: now - 6_000_000
      },
      // 5. Stale answered question on a Bot Home Chat that started a fresh turn -> MUST NOT bind!
      {
        source: 'home-stale-parent',
        target: 'home-stale-target',
        lastAt: now - 5_400_000,
        messageId: 'msg_home_q_1',
        msgType: 'question',
        purpose: 'question',
        outcome: 'answered',
        isOpenRequest: false
      }
    ]

    const enriched = applyWorktreeHierarchy(
      sessions,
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

    assert.equal(enriched.find((s) => s.id === 'cb-child')?.parentSessionId, 'cb-parent')
    assert.equal(enriched.find((s) => s.id === 'cb-parent')?.parentSessionId, undefined, 'reverse answersRequest callback must NOT flip parent/child')

    assert.equal(enriched.find((s) => s.id === 'downstream-b')?.parentSessionId, 'downstream-a', 'third-party answersRequest must keep downstream delegation')

    assert.equal(enriched.find((s) => s.id === 'cyc-q-a')?.parentSessionId, 'cyc-q-b')
    assert.equal(enriched.find((s) => s.id === 'cyc-q-b')?.parentSessionId, undefined, 'mutual question cycle must be broken')

    assert.equal(enriched.find((s) => s.id === 'reused-topic')?.parentSessionId, undefined, 'topic chat reused after endedAt must NOT stick to old finished parent')
    assert.equal(enriched.find((s) => s.id === 'home-stale-target')?.parentSessionId, undefined, 'Bot Home Chat with fresh human turn must NOT bind to stale question')
  })
})

describe('quota 403 detection and Needs you reroute CLI delivery', () => {
  test('detectSessionInterruption classifies qoder-cn 403 + pricingUrl as quota even on success turnOutcome, while leaving plain 403 Forbidden as failed', () => {
    const now = Date.now()
    const qoder403 = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'

    const fromHardError = detectSessionInterruption({
      rawState: 'done',
      turnOutcome: 'failed',
      statusErrorText: qoder403,
      updatedAt: now - 10_000,
      now
    })
    assert.equal(fromHardError?.kind, 'quota')
    assert.ok(fromHardError?.detail?.includes('pricingUrl'))

    const fromSuccessBody = detectSessionInterruption({
      rawState: 'done',
      turnOutcome: 'success',
      lastAssistantMessage: qoder403,
      updatedAt: now - 10_000,
      now
    })
    assert.equal(fromSuccessBody?.kind, 'quota')

    const plain403 = detectSessionInterruption({
      rawState: 'done',
      turnOutcome: 'failed',
      statusErrorText: 'HTTP 403 Forbidden: missing repository permission',
      updatedAt: now - 10_000,
      now
    })
    assert.equal(plain403?.kind, 'failed')
  })

  test('answerNeedsYouItem sends --chat <bareLiveChatId> without --item when targetChatId is set and never falls back to dead origin chat', async () => {
    const item = {
      id: 'item:76',
      uid: 'uid-76',
      number: 76,
      version: 1,
      botName: 'DocBot',
      chatId: 'chat:dead-qoder-76',
      title: '确认上线方案',
      questionSummary: '选方案 A 还是 B',
      questions: [],
      updatedAt: Date.now()
    }

    const successCalls: string[][] = []
    const okCli = createOrcaCliAdapter({
      runOrcaJson: async (args) => {
        successCalls.push(args)
        return { ok: true, result: { sent: true } }
      }
    })
    const okRes = await okCli.answerNeedsYouItem(item, '选 A', {
      targetChatId: 'chat:live-neon-99',
      bodyOverride: '【改投接手事项 #76】自定义改投正文'
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.via, 'handoff')
    assert.equal(successCalls.length, 1)
    const sentArgs = successCalls[0]
    assert.equal(sentArgs[0], 'orchestration')
    assert.equal(sentArgs[1], 'send')
    assert.ok(sentArgs.includes('--to') && sentArgs[sentArgs.indexOf('--to') + 1] === 'bot:DocBot')
    assert.ok(sentArgs.includes('--chat') && sentArgs[sentArgs.indexOf('--chat') + 1] === 'live-neon-99')
    assert.equal(sentArgs.includes('--item'), false, 'reroute must never pass --item')
    assert.ok(sentArgs.some((a) => a === '--body=【改投接手事项 #76】自定义改投正文'))

    const failCalls: string[][] = []
    const failCli = createOrcaCliAdapter({
      runOrcaJson: async (args) => {
        failCalls.push(args)
        return { ok: false, error: 'target busy' }
      }
    })
    const failRes = await failCli.answerNeedsYouItem(item, '选 A', {
      targetChatId: 'orca_session_id:live-neon-99',
      bodyOverride: '改投正文'
    })
    assert.equal(failRes.ok, false)
    assert.equal(failCalls.length, 1, 'reroute failure must NOT fall back to agent send on dead origin chat')
    assert.equal(failCalls[0][0], 'orchestration')
    assert.equal(failCalls[0][failCalls[0].indexOf('--chat') + 1], 'live-neon-99')

    const directCalls: string[][] = []
    const directCli = createOrcaCliAdapter({
      runOrcaJson: async (args) => {
        directCalls.push(args)
        if (args[0] === 'orchestration') return { ok: false, error: 'handoff err' }
        return { ok: true, result: { ok: true } }
      }
    })
    const directRes = await directCli.answerNeedsYouItem(item, '直接回复')
    assert.equal(directRes.ok, true)
    assert.equal(directRes.via, 'agent_send')
    assert.equal(directCalls.length, 2)
    assert.equal(directCalls[1][0], 'agent')
    assert.equal(directCalls[1][1], 'send')
  })

  test('detectSessionInterruption preserves explicit hard failures on parents waiting on active children or external waits, suppresses stalled heuristics, and extends overnight hard-failure window', () => {
    const now = 1_800_000_000_000
    const netErr = '⚠ There was a network issue connecting to the server, please try again.'

    // Exact 3-layer scene (L2 mid-tier Bot stopped with network failure while L3 Worker is still active)
    const midTierNetFail = detectSessionInterruption({
      rawState: 'done',
      activeChildCount: 1,
      dbTurnOutcome: 'failure',
      statusErrorText: netErr,
      updatedAt: now - 5 * 60 * 1000,
      now
    })
    assert.equal(midTierNetFail?.kind, 'network')
    assert.equal(midTierNetFail?.detail, netErr)

    // External wait + hard quota failure still surfaces
    const extQuotaFail = detectSessionInterruption({
      rawState: 'done',
      waitingForExternal: true,
      dbTurnOutcome: 'failure',
      statusErrorText: 'Individual quota reached. Please try again later.',
      updatedAt: now - 5 * 60 * 1000,
      now
    })
    assert.equal(extQuotaFail?.kind, 'quota')

    // Active children / external wait still suppress heuristic `stalled` and ambiguous text
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        activeChildCount: 1,
        taskSteps: [{ title: '等待子任务完成', status: 'in_progress' }],
        updatedAt: now - 5 * 60 * 1000,
        now
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        waitingForExternal: true,
        taskSteps: [{ title: '等待跨 Bot 回传', status: 'in_progress' }],
        updatedAt: now - 5 * 60 * 1000,
        now
      }),
      undefined
    )

    // Overnight explicit hard failure (> 12h, <= 72h) retains interruption; > 72h expires; heuristic stalled still expires > 12h
    const overnightHardFail = detectSessionInterruption({
      rawState: 'done',
      dbTurnOutcome: 'failure',
      statusErrorText: netErr,
      updatedAt: now - 20 * 60 * 60 * 1000,
      now
    })
    assert.equal(overnightHardFail?.kind, 'network')
    assert.equal(overnightHardFail?.detail, netErr)

    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        dbTurnOutcome: 'failure',
        statusErrorText: netErr,
        updatedAt: now - 73 * 60 * 60 * 1000,
        now
      }),
      undefined
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        taskSteps: [{ title: '过夜未完成步骤', status: 'in_progress' }],
        updatedAt: now - 13 * 60 * 60 * 1000,
        now
      }),
      undefined
    )
  })
})

describe('resume model catalog global cache, concurrency, singleflight, SWR, and disk hydration', () => {
  function makeDeferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  test('caches globally across worktrees with zero --worktree flags, runs installed+account concurrently, and hits warm cache in < 5ms', async () => {
    let clock = 1_800_000_000_000
    const calls: string[][] = []
    const installedGate = makeDeferred<{ ok: boolean; result?: unknown }>()
    const accountGate = makeDeferred<{ ok: boolean; result?: unknown }>()
    let startedInstalled = false
    let startedAccount = false
    let accountStartedBeforeInstalledResolved = false

    const cli = createOrcaCliAdapter({
      now: () => clock,
      runOrcaJson: async (args) => {
        calls.push(args)
        if (args[0] === 'agent' && args[1] === 'installed') {
          startedInstalled = true
          return installedGate.promise
        }
        if (args[0] === 'account' && args[1] === 'list') {
          startedAccount = true
          if (startedInstalled) accountStartedBeforeInstalledResolved = true
          return accountGate.promise
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          const agent = args[args.indexOf('--agent') + 1]
          assert.equal(args.includes('--worktree'), false, 'global catalog query must omit --worktree')
          if (agent === 'dsh') return { ok: false, error: 'Command failed: dsh unavailable' }
          return {
            ok: true,
            result: {
              models: [{ id: `${agent}-pro`, label: `${agent.toUpperCase()} Pro`, isDefault: true }]
            }
          }
        }
        return { ok: false, error: 'unexpected command' }
      }
    })

    // Fire two concurrent cold callers across different worktrees (Singleflight + concurrency verification)
    const p1 = cli.listResumeAgents!('repo-a::/tmp/wt-a')
    const p2 = cli.listResumeAgents!('repo-b::/tmp/wt-b')
    await Promise.resolve()

    assert.equal(startedInstalled, true)
    assert.equal(startedAccount, true)
    assert.equal(accountStartedBeforeInstalledResolved, true, 'account list must start concurrently with agent installed')

    installedGate.resolve({
      ok: true,
      result: {
        agents: [
          { id: 'claude', name: 'Claude' },
          { id: 'omp', name: 'OMP' },
          { id: 'dsh', name: 'DSH' }
        ]
      }
    })
    accountGate.resolve({
      ok: true,
      result: {
        rateLimits: {
          claude: { status: 'ok', session: { usedPercent: 25 } }
        }
      }
    })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r1.stale, false)
    assert.equal(r1.agents.length, 3)
    assert.equal(r1.agents.find((a) => a.id === 'claude')?.quota.usedPercent, 25)
    assert.ok(r1.agents.find((a) => a.id === 'dsh')?.modelsError)
    // Singleflight: 1 installed + 1 account list + 3 models = 5 total spawns for 2 concurrent callers
    assert.equal(calls.length, 5)

    // Subsequent queries across totally different worktrees hit warm cache with 0 spawns and < 5ms
    const tStart = performance.now()
    const r3 = await cli.listResumeAgents!('folder:bot-growth')
    const r4 = await cli.listResumeAgents!('repo-c::/tmp/wt-c')
    const elapsedMs = performance.now() - tStart
    assert.equal(r3.ok, true)
    assert.equal(r4.ok, true)
    assert.equal(r3.stale, false)
    assert.equal(calls.length, 5, 'cross-worktree cache hits must trigger 0 extra CLI spawns')
    assert.ok(elapsedMs < 5, `warm cache hit should return in < 5ms, got ${elapsedMs.toFixed(2)}ms`)
  })

  test('applies 10m negative cache for failed agents while keeping 30m cache for healthy agents, and refreshQuotaOnly never refetches models', async () => {
    let clock = 1_800_000_000_000
    let claudeUsed = 15
    let dshFails = true
    const calls: string[][] = []

    const cli = createOrcaCliAdapter({
      now: () => clock,
      runOrcaJson: async (args) => {
        calls.push(args)
        if (args[0] === 'agent' && args[1] === 'installed') {
          return {
            ok: true,
            result: {
              agents: [
                { id: 'claude', name: 'Claude' },
                { id: 'dsh', name: 'DSH' }
              ]
            }
          }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              rateLimits: {
                claude: { status: 'ok', session: { usedPercent: claudeUsed } }
              }
            }
          }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          const agent = args[args.indexOf('--agent') + 1]
          if (agent === 'dsh') {
            return dshFails
              ? { ok: false, error: 'dsh broken' }
              : { ok: true, result: { models: [{ id: 'dsh-1', label: 'DSH 1', isDefault: true }] } }
          }
          return { ok: true, result: { models: [{ id: 'claude-sonnet', label: 'Sonnet', isDefault: true }] } }
        }
        return { ok: false, error: 'unexpected' }
      }
    })

    // Initial cold fetch: 1 installed + 1 account + 2 models = 4 calls
    const first = await cli.listResumeAgents!('wt-1')
    assert.equal(first.ok, true)
    assert.equal(first.agents.find((a) => a.id === 'claude')?.quota.usedPercent, 15)
    assert.equal(first.agents.find((a) => a.id === 'dsh')?.modelsError, 'dsh broken')
    assert.equal(calls.length, 4)

    // Advance 5 minutes (> 60s quota TTL, < 10m negative TTL, < 30m catalog TTL): only account list runs, dsh negative cache skips spawn
    clock += 5 * 60 * 1000
    claudeUsed = 42
    const after5m = await cli.listResumeAgents!('wt-2')
    assert.equal(after5m.agents.find((a) => a.id === 'claude')?.quota.usedPercent, 42)
    assert.equal(calls.length, 5)
    assert.deepEqual(calls[4], ['account', 'list', '--json'])

    // refreshQuotaOnly forces account list even inside 60s window and NEVER touches installed or models
    claudeUsed = 88
    const quotaOnly = await cli.listResumeAgents!('wt-3', { refreshQuotaOnly: true })
    assert.equal(quotaOnly.ok, true)
    assert.equal(quotaOnly.stale, false)
    assert.equal(quotaOnly.agents.find((a) => a.id === 'claude')?.quota.usedPercent, 88)
    assert.equal(calls.length, 6)
    assert.deepEqual(calls[5], ['account', 'list', '--json'])

    // Advance past 10m negative cache TTL (total 11m < 30m catalog TTL): ONLY dsh is retried + quota refreshed; claude models stay cached
    clock += RESUME_AGENT_ERROR_TTL_MS + 1000
    dshFails = false
    const afterNegExpiry = await cli.listResumeAgents!('wt-4')
    assert.equal(afterNegExpiry.agents.find((a) => a.id === 'dsh')?.models.length, 1)
    assert.equal(afterNegExpiry.agents.find((a) => a.id === 'dsh')?.modelsError, undefined)
    const newCalls = calls.slice(6)
    assert.equal(newCalls.some((c) => c[0] === 'agent' && c[1] === 'models' && c.includes('dsh')), true)
    assert.equal(newCalls.some((c) => c[0] === 'agent' && c[1] === 'models' && c.includes('claude')), false)
    assert.equal(newCalls.some((c) => c[0] === 'agent' && c[1] === 'installed'), false)
  })

  test('allowStale returns immediately (< 5ms) with stale: true and fires onBackgroundRefreshed once singleflight refresh finishes', async () => {
    let clock = 1_800_000_000_000
    let claudeUsed = 20
    const accountGate = makeDeferred<{ ok: boolean; result?: unknown }>()
    let accountCalls = 0
    let modelCalls = 0

    const cli = createOrcaCliAdapter({
      now: () => clock,
      runOrcaJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'installed') {
          return { ok: true, result: { agents: [{ id: 'claude', name: 'Claude' }] } }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          accountCalls += 1
          if (accountCalls === 1) {
            return { ok: true, result: { rateLimits: { claude: { status: 'ok', session: { usedPercent: claudeUsed } } } } }
          }
          return accountGate.promise
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          modelCalls += 1
          return { ok: true, result: { models: [{ id: 'claude-opus', label: 'Opus', isDefault: true }] } }
        }
        return { ok: false, error: 'unexpected' }
      }
    })

    await cli.listResumeAgents!('wt-1')
    assert.equal(accountCalls, 1)
    assert.equal(modelCalls, 1)

    // Advance past quota TTL (60s) but stay inside catalog TTL (30m)
    clock += RESUME_QUOTA_TTL_MS + 5_000
    claudeUsed = 77

    const bgCallbacks: ResumeAgentOption[][] = []
    const tStart = performance.now()
    const [staleA, staleB] = await Promise.all([
      cli.listResumeAgents!('wt-a', {
        allowStale: true,
        onBackgroundRefreshed: (agents) => bgCallbacks.push(agents)
      }),
      cli.listResumeAgents!('wt-b', {
        allowStale: true,
        onBackgroundRefreshed: (agents) => bgCallbacks.push(agents)
      })
    ])
    const elapsedMs = performance.now() - tStart

    assert.equal(staleA.ok, true)
    assert.equal(staleA.stale, true)
    assert.equal(staleB.stale, true)
    assert.equal(staleA.agents[0]?.quota.usedPercent, 20, 'immediate SWR response returns previous cached quota')
    assert.ok(elapsedMs < 5, `allowStale must return immediately without awaiting background RPC, got ${elapsedMs.toFixed(2)}ms`)
    assert.equal(accountCalls, 2, 'concurrent allowStale calls share one singleflight background quota refresh')
    assert.equal(modelCalls, 1, 'non-expired model catalog must not be refetched when only quota is stale')

    accountGate.resolve({
      ok: true,
      result: { rateLimits: { claude: { status: 'ok', session: { usedPercent: claudeUsed } } } }
    })
    await new Promise((r) => setTimeout(r, 10))

    assert.equal(bgCallbacks.length, 2)
    assert.equal(bgCallbacks[0][0]?.quota.usedPercent, 77)
    assert.equal(bgCallbacks[1][0]?.quota.usedPercent, 77)
  })

  test('hydrateResumeCatalogCache / exportResumeCatalogCache / resumeCatalogFingerprint round-trip cleanly without quota and exclude updatedAt', async () => {
    let clock = 1_800_000_000_000
    const calls: string[][] = []
    const persisted: PersistedResumeCatalogCache = {
      version: 1,
      updatedAt: clock - 2 * 60 * 1000,
      agents: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [
            {
              id: 'gemini-4-neon',
              label: 'Gemini 4 Neon',
              isDefault: true,
              efforts: [{ value: 'high', label: 'High' }],
              defaultEffort: 'high'
            }
          ]
        },
        {
          id: 'dsh',
          name: 'DSH',
          models: [],
          modelsError: 'Command failed'
        }
      ]
    }

    const cli = createOrcaCliAdapter({
      now: () => clock,
      runOrcaJson: async (args) => {
        calls.push(args)
        if (args[0] === 'account' && args[1] === 'list') {
          return {
            ok: true,
            result: { rateLimits: { antigravity: { status: 'ok', session: { usedPercent: 30 } } } }
          }
        }
        return { ok: false, error: 'should not refetch fresh hydrated models' }
      }
    })

    // Invalid payloads are safely rejected
    assert.equal(cli.hydrateResumeCatalogCache!(null), false)
    assert.equal(cli.hydrateResumeCatalogCache!(undefined), false)
    assert.equal(cli.exportResumeCatalogCache!(), null)

    // Hydrate from disk cache
    assert.equal(cli.hydrateResumeCatalogCache!(persisted), true)
    const exported = cli.exportResumeCatalogCache!()
    assert.ok(exported)
    assert.equal(exported.version, 1)
    assert.equal(exported.updatedAt, persisted.updatedAt)
    assert.equal(exported.agents.length, 2)
    assert.equal('quota' in (exported.agents[0] as unknown as Record<string, unknown>), false)

    // Fingerprint ignores updatedAt and changes when catalog content changes
    const fp1 = resumeCatalogFingerprint(exported)
    const fpSame = resumeCatalogFingerprint({ ...exported, updatedAt: clock + 999_999 })
    const fpDiff = resumeCatalogFingerprint({
      ...exported,
      agents: [
        ...exported.agents,
        { id: 'codex', name: 'Codex', models: [{ id: 'gpt-5', label: 'GPT-5', isDefault: true, efforts: [] }] }
      ]
    })
    assert.ok(fp1.length > 0)
    assert.equal(fp1, fpSame, 'fingerprint must ignore updatedAt to guarantee zero idle disk writes')
    assert.notEqual(fp1, fpDiff)

    // First click right after boot with allowStale returns hydrated models in < 5ms while only fetching quota in background
    let refreshedAgents: ResumeAgentOption[] | null = null
    const tStart = performance.now()
    const instant = await cli.listResumeAgents!('wt-boot', {
      allowStale: true,
      onBackgroundRefreshed: (agents) => {
        refreshedAgents = agents
      }
    })
    const elapsedMs = performance.now() - tStart
    assert.equal(instant.ok, true)
    assert.equal(instant.stale, true, 'hydrated cache lacks quota so background quota refresh is triggered')
    assert.equal(instant.agents[0]?.models[0]?.id, 'gemini-4-neon')
    assert.equal(instant.agents[0]?.quota.status, 'unknown')
    assert.ok(elapsedMs < 5)

    await new Promise((r) => setTimeout(r, 15))
    assert.equal(calls.length, 1, 'background refresh after fresh hydration must only fetch account list')
    assert.deepEqual(calls[0], ['account', 'list', '--json'])
    assert.equal((refreshedAgents as ResumeAgentOption[] | null)?.[0]?.quota.usedPercent, 30)

    // Older persisted cache never overwrites fresher in-memory cache
    assert.equal(cli.hydrateResumeCatalogCache!({ ...persisted, updatedAt: persisted.updatedAt - 10_000 }), false)

    // warmupResumeCatalog pre-warms cleanly and invokes onUpdated without throwing
    clock += RESUME_CATALOG_TTL_MS + 1000
    let warmed: ResumeAgentOption[] | null = null
    const warmCli = createOrcaCliAdapter({
      now: () => clock,
      runOrcaJson: async (args) => {
        if (args[0] === 'agent' && args[1] === 'installed') {
          return { ok: true, result: { agents: [{ id: 'claude', name: 'Claude' }] } }
        }
        if (args[0] === 'account' && args[1] === 'list') {
          return { ok: true, result: { rateLimits: { claude: { status: 'ok', session: { usedPercent: 12 } } } } }
        }
        if (args[0] === 'agent' && args[1] === 'models') {
          return { ok: true, result: { models: [{ id: 'claude-sonnet', label: 'Sonnet', isDefault: true }] } }
        }
        return { ok: false, error: 'unexpected' }
      }
    })
    const warmRes = await warmCli.warmupResumeCatalog!((agents) => {
      warmed = agents
    })
    assert.equal(warmRes.length, 1)
    assert.equal(warmRes[0]?.quota.usedPercent, 12)
    assert.equal((warmed as ResumeAgentOption[] | null)?.length, 1)
  })
})
