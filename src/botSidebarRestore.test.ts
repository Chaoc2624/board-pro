import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem } from './protocol'
import {
  buildCollectedWorldFacts,
  extractPluginKeyFromModuleUrl,
  extractPluginKeyFromPanelCallerId,
  isValidPluginKey,
  resolveBoardProPluginKey,
  selectBoardProPluginKeyFromList,
  type InstalledPluginListRow,
  type OrcaCliAdapter
} from './orcaCli'
import * as workerModule from './worker'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
  workerModule.__setSidebarRestoreDelayForTests(null)
})

function makeSidebarTestCli(opts: {
  sessions?: LiveSession[]
  needsYou?: NeedsYouItem[]
  focusBotChatImpl?: (botName: string, sessionId: string) => Promise<{ ok: boolean; error?: string }>
  openPluginPanelImpl?: (options?: {
    panelId?: string
    panelCallerId?: string
  }) => Promise<{ ok: boolean; pluginKey?: string; error?: string }>
}): OrcaCliAdapter & {
  focusedBots: { botName: string; sessionId: string }[]
  focusedSessions: string[]
  openedPanels: { panelId?: string; panelCallerId?: string }[]
} {
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedSessions: string[] = []
  const openedPanels: { panelId?: string; panelCallerId?: string }[] = []
  const sessions = opts.sessions ?? []
  const needsYou = opts.needsYou ?? []

  return {
    focusedBots,
    focusedSessions,
    openedPanels,
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = [...sessions]
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list, needsYouItems: needsYou })
      }
    },
    async listNeedsYouItems() {
      return [...needsYou]
    },
    async answerNeedsYouItem() {
      return { ok: true, via: 'handoff' }
    },
    async focusSession(session) {
      focusedSessions.push(session.id)
      return { ok: true }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      if (opts.focusBotChatImpl) {
        return opts.focusBotChatImpl(botName, sessionId)
      }
      return { ok: true }
    },
    async openPluginPanel(options) {
      openedPanels.push({ panelId: options?.panelId, panelCallerId: options?.panelCallerId })
      if (opts.openPluginPanelImpl) {
        return opts.openPluginPanelImpl(options)
      }
      return { ok: true, pluginKey: 'local.board-pro' }
    },
    async focusNativeChatTab() {
      return { ok: true, via: 'tab' }
    },
    async sendReply() {
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    }
  }
}

describe('Bot right-sidebar restore: dynamic pluginKey resolution', () => {
  test('extracts local.board-pro, chaoc2624.board-pro, Windows paths, and rejects dev / local-path directories', () => {
    assert.equal(isValidPluginKey('local.board-pro'), true)
    assert.equal(isValidPluginKey('chaoc2624.board-pro'), true)
    assert.equal(isValidPluginKey('local-path'), false)
    assert.equal(isValidPluginKey(''), false)

    assert.equal(
      extractPluginKeyFromPanelCallerId('plugin:chaoc2624.board-pro/board-pro'),
      'chaoc2624.board-pro'
    )
    assert.equal(extractPluginKeyFromPanelCallerId('test-panel'), null)

    assert.equal(
      extractPluginKeyFromModuleUrl(
        'file:///Users/alice/Library/Application%20Support/Orca/plugins/local.board-pro/9c466650791d416c30a6689dfc84492e3ae09ae813c0d17baa3517a2e8f12ebe/src/worker.ts'
      ),
      'local.board-pro'
    )
    assert.equal(
      extractPluginKeyFromModuleUrl(
        'file:///Users/alice/Library/Application%20Support/Orca/plugins/chaoc2624.board-pro/0123456789abcdef0123456789abcdef/src/worker.ts'
      ),
      'chaoc2624.board-pro'
    )
    assert.equal(
      extractPluginKeyFromModuleUrl(
        'file:///C:/Users/alice/AppData/Roaming/Orca/plugins/chaoc2624.board-pro/current/src/worker.ts'
      ),
      'chaoc2624.board-pro'
    )
    // Dev checkout or non-installed `local-path` segment MUST return null so resolver falls back to `orca plugin list`.
    assert.equal(
      extractPluginKeyFromModuleUrl('file:///Users/alice/code/board-pro-workspace/src/worker.ts'),
      null
    )
    assert.equal(
      extractPluginKeyFromModuleUrl('file:///Users/alice/Orca/plugins/local-path/9c466650791d416c/src/worker.ts'),
      null
    )
    assert.equal(
      extractPluginKeyFromModuleUrl('file:///Users/alice/plugins/foo.bar/src/worker.ts'),
      null
    )
  })

  test('resolveBoardProPluginKey follows priority chain and falls back to running board-pro plugin on dev paths', async () => {
    const devPlugins: InstalledPluginListRow[] = [
      {
        pluginKey: 'chaoc2624.board-pro',
        status: 'disabled',
        panels: [{ id: 'board-pro' }],
        source: { kind: 'registry', reference: 'chaoc2624.board-pro' }
      },
      {
        pluginKey: 'other.plugin',
        status: 'running',
        panels: [{ id: 'other' }]
      },
      {
        pluginKey: 'chaoc2624.board-pro',
        status: 'idle',
        panels: [{ id: 'board-pro' }],
        source: { kind: 'registry', reference: 'chaoc2624.board-pro' }
      },
      {
        pluginKey: 'local.board-pro',
        status: 'running',
        isDev: true,
        panels: [{ id: 'board-pro' }],
        source: { kind: 'local-path', reference: '/Users/dev/code/board-pro-workspace' }
      }
    ]

    // 1. Panel caller ID wins when present.
    assert.equal(
      await resolveBoardProPluginKey({
        panelCallerId: 'plugin:chaoc2624.board-pro/board-pro',
        moduleUrl: 'file:///Users/dev/code/board-pro-workspace/src/worker.ts',
        env: {}
      }),
      'chaoc2624.board-pro'
    )

    // 2. Installed module URL resolves without calling listPlugins.
    let listCalled = 0
    assert.equal(
      await resolveBoardProPluginKey({
        moduleUrl:
          'file:///Users/alice/Library/Application%20Support/Orca/plugins/chaoc2624.board-pro/abcdef0123456789/src/worker.ts',
        env: {},
        listPlugins: async () => {
          listCalled += 1
          return devPlugins
        }
      }),
      'chaoc2624.board-pro'
    )
    assert.equal(listCalled, 0)

    // 3. Dev path falls back to `listPlugins`, picking running board-pro matching source reference.
    assert.equal(
      await resolveBoardProPluginKey({
        moduleUrl: 'file:///Users/dev/code/board-pro-workspace/src/worker.ts',
        env: { ORCA_PLUGIN_ID: 'local-path' },
        listPlugins: async () => {
          listCalled += 1
          return devPlugins
        }
      }),
      'local.board-pro'
    )
    assert.equal(listCalled, 1)

    // 4. Store-only install with running chaoc2624.board-pro resolves cleanly.
    assert.equal(
      selectBoardProPluginKeyFromList([
        {
          pluginKey: 'chaoc2624.board-pro',
          status: 'running',
          panels: [{ id: 'board-pro' }]
        }
      ]),
      'chaoc2624.board-pro'
    )
  })
})

describe('Bot right-sidebar restore: worker jump guards & race protection', () => {
  test('isSidebarPanelRequest allows Board Pro sidebar and blocks full-screen Hub editor', () => {
    assert.equal(
      workerModule.isSidebarPanelRequest({
        panel: { id: 'p-1', surface: 'panel', contributionId: 'board-pro' }
      }),
      true
    )
    assert.equal(
      workerModule.isSidebarPanelRequest({
        panel: { id: 'e-1', surface: 'editor', contributionId: 'workspace-hub' }
      }),
      false
    )
    assert.equal(
      workerModule.isSidebarPanelRequest({
        panel: { id: 'e-2', surface: 'panel', contributionId: 'workspace-hub' }
      }),
      false
    )
    assert.equal(workerModule.isSidebarPanelRequest(null), false)
  })

  test('triggers Board Pro sidebar restore on Bot card.open (Needs You + Bot chat) and skips non-Bot & Bot child worktrees', async () => {
    const sessions: LiveSession[] = [
      {
        id: 'bot-home-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:alpha-bot',
        workspace: 'Alpha Bot',
        repo: 'Bots',
        paneKey: 'bot:alpha-bot:1',
        title: 'Alpha Bot Home',
        lastAssistantMessage: 'Done',
        updatedAt: 2000,
        isBotChat: true,
        botName: 'Alpha Bot',
        isHomeChat: true
      },
      {
        id: 'bot-child-wt-1',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-child-1',
        workspace: 'feat-child',
        repo: 'demo-repo',
        paneKey: 'p-child',
        title: 'Bot child worktree task',
        lastAssistantMessage: 'Child done',
        updatedAt: 2100,
        ownerBotName: 'Alpha Bot'
      },
      {
        id: 'normal-wt-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-normal-1',
        workspace: 'main-app',
        repo: 'demo-repo',
        paneKey: 'p-normal',
        title: 'Normal worktree chat',
        lastAssistantMessage: 'Ready',
        updatedAt: 2200
      }
    ]
    const needsYou: NeedsYouItem[] = [
      {
        id: 'item:alpha:7',
        number: 7,
        uid: 'uid-alpha-7',
        botName: 'Alpha Bot',
        title: 'Need approval for rollout',
        chatId: 'bot-home-1',
        questions: [],
        updatedAt: 2500,
        version: 1
      },
      {
        id: 'item:beta:8',
        number: 8,
        uid: 'uid-beta-8',
        botName: 'Beta Bot',
        title: 'Fallback via workspace.open',
        questions: [],
        updatedAt: 2600,
        version: 1
      }
    ]

    const cli = makeSidebarTestCli({ sessions, needsYou })
    workerModule.__setCliAdapterForTests(cli)

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': {
          workspaces: [
            { id: 'bot-ws-beta', kind: 'folder', name: 'Beta Bot', project: null, path: '/tmp/beta', branch: null, hostId: 'local' },
            { id: 'wt-child-1', kind: 'worktree', name: 'feat-child', project: 'demo-repo', path: '/tmp/c', branch: 'feat', hostId: 'local' },
            { id: 'wt-normal-1', kind: 'worktree', name: 'main-app', project: 'demo-repo', path: '/tmp/n', branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // 1. Clicking Needs You Bot card from sidebar -> restores Board Pro panel.
    const r1 = await worker.request('card.open', { id: 'item:alpha:7' }, { panel: 'board-pro' })
    assert.equal(r1.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 1)
    assert.equal(cli.openedPanels[0].panelId, 'board-pro')

    // 2. Clicking real Bot Home chat from sidebar -> restores Board Pro panel.
    const r2 = await worker.request('card.open', { id: 'bot-home-1' }, { panel: 'board-pro' })
    assert.equal(r2.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 2)

    // 2b. Needs You item without chatId falls back to workspace.open -> still restores Board Pro panel.
    const r2b = await worker.request('card.open', { id: 'item:beta:8' }, { panel: 'board-pro' })
    assert.equal(r2b.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 3)

    // 3. Clicking Bot child worktree (NOT a Bot page) -> NO redundant panel open.
    const r3 = await worker.request('card.open', { id: 'bot-child-wt-1' }, { panel: 'board-pro' })
    assert.equal(r3.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 3)

    // 4. Clicking ordinary non-Bot worktree -> NO redundant panel open.
    const r4 = await worker.request('card.open', { id: 'normal-wt-1' }, { panel: 'board-pro' })
    assert.equal(r4.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 3)

    // 5. Clicking Bot card from full-screen Hub editor (`workspace-hub`) -> NO sidebar disturbance.
    const r5 = await worker.request('card.open', { id: 'bot-home-1' }, { panel: 'workspace-hub' })
    assert.equal(r5.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 3)

    await worker.deactivate()
  })

  test('restores Board Pro sidebar on worklog.openSession and room.openTarget from sidebar only (never from Hub or non-Bot targets)', async () => {
    const sessions: LiveSession[] = [
      {
        id: 'bot-chat-2',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:growth-bot',
        workspace: 'Growth Bot',
        repo: 'Bots',
        paneKey: 'bot:growth-bot:1',
        title: 'Weekly SEO check',
        lastAssistantMessage: 'All green',
        updatedAt: 3000,
        isBotChat: true,
        botName: 'Growth Bot'
      },
      {
        id: 'repo-chat-2',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-repo-2',
        workspace: 'api-service',
        repo: 'backend',
        paneKey: 'p-repo',
        title: 'Fix auth token',
        lastAssistantMessage: 'Fixed',
        updatedAt: 3100
      }
    ]
    const cli = makeSidebarTestCli({ sessions })
    workerModule.__setCliAdapterForTests(cli)

    const host = mockHost({
      storage: {
        'worklog-store-v1': {
          version: 1,
          entries: {
            'wl-bot': {
              id: 'wl-bot',
              date: '2026-12-14',
              at: 3000,
              sessionId: 'bot-chat-2',
              title: 'Weekly SEO check',
              summary: 'All green',
              workspace: 'Growth Bot',
              workspaceId: 'bot:growth-bot',
              project: 'Bots',
              agent: 'antigravity',
              kind: 'chat',
              source: 'live'
            },
            'wl-normal': {
              id: 'wl-normal',
              date: '2026-12-14',
              at: 3100,
              sessionId: 'repo-chat-2',
              title: 'Fix auth token',
              summary: 'Fixed',
              workspace: 'api-service',
              workspaceId: 'wt-repo-2',
              project: 'backend',
              agent: 'codex',
              kind: 'chat',
              source: 'live'
            }
          }
        }
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // Sidebar Worklog -> Bot session restores sidebar.
    const wlBot = await worker.request('worklog.openSession', { entryId: 'wl-bot' }, { panel: 'board-pro' })
    assert.equal(wlBot.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 1)

    // Hub Worklog -> Bot session does NOT disturb sidebar.
    const wlBotHub = await worker.request('worklog.openSession', { entryId: 'wl-bot' }, { panel: 'workspace-hub' })
    assert.equal(wlBotHub.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 1)

    // Sidebar Worklog -> non-Bot session does NOT call openPluginPanel.
    const wlNormal = await worker.request('worklog.openSession', { entryId: 'wl-normal' }, { panel: 'board-pro' })
    assert.equal(wlNormal.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 1)

    // Sidebar Command Room -> Bot target restores sidebar; Hub Command Room does NOT.
    const roomBot = await worker.request('room.openTarget', { botName: 'Growth Bot' }, { panel: 'board-pro' })
    assert.equal(roomBot.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 2)

    const roomBotHub = await worker.request('room.openTarget', { botName: 'Growth Bot' }, { panel: 'workspace-hub' })
    assert.equal(roomBotHub.ok, true)
    await sleep(15)
    assert.equal(cli.openedPanels.length, 2)

    await worker.deactivate()
  })

  test('protects against rapid click races via reqSeq: stale Bot restore is cancelled by newer Bot or non-Bot click', async () => {
    const sessions: LiveSession[] = [
      {
        id: 'bot-a',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:a',
        workspace: 'Bot A',
        repo: 'Bots',
        paneKey: 'bot:a:1',
        title: 'Bot A chat',
        lastAssistantMessage: 'A',
        updatedAt: 1000,
        isBotChat: true,
        botName: 'Bot A'
      },
      {
        id: 'bot-b',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:b',
        workspace: 'Bot B',
        repo: 'Bots',
        paneKey: 'bot:b:1',
        title: 'Bot B chat',
        lastAssistantMessage: 'B',
        updatedAt: 1100,
        isBotChat: true,
        botName: 'Bot B'
      },
      {
        id: 'normal-c',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-c',
        workspace: 'Repo C',
        repo: 'repo-c',
        paneKey: 'p-c',
        title: 'Normal C',
        lastAssistantMessage: 'C',
        updatedAt: 1200
      }
    ]

    let releaseBotA: () => void = () => undefined
    const cli = makeSidebarTestCli({
      sessions,
      focusBotChatImpl: async (botName) => {
        if (botName === 'Bot A') {
          await new Promise<void>((resolve) => {
            releaseBotA = resolve
          })
        }
        return { ok: true }
      }
    })
    workerModule.__setCliAdapterForTests(cli)
    workerModule.__setSidebarRestoreDelayForTests(35)

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': {
          workspaces: [
            { id: 'wt-c', kind: 'worktree', name: 'Repo C', project: 'repo-c', path: '/tmp/c', branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // 1. Click Bot A (slow focusBotChat) then immediately click Bot B before Bot A finishes.
    const pA = worker.request('card.open', { id: 'bot-a' }, { panel: 'board-pro' })
    await sleep(5)
    const pB = worker.request('card.open', { id: 'bot-b' }, { panel: 'board-pro' })
    await pB
    releaseBotA()
    await pA
    await sleep(60)
    // Only Bot B's restore should have executed (stale Bot A dropped by reqSeq).
    assert.equal(cli.openedPanels.length, 1)

    // 2. Click Bot B, then within the 35ms debounce window click ordinary worktree C.
    const pB2 = worker.request('card.open', { id: 'bot-b' }, { panel: 'board-pro' })
    await pB2
    await sleep(10)
    const pC = worker.request('card.open', { id: 'normal-c' }, { panel: 'board-pro' })
    await pC
    await sleep(60)
    // Bot B's pending timer must have been cancelled when switching to normal worktree C.
    assert.equal(cli.openedPanels.length, 1)

    await worker.deactivate()
  })

  test('degrades silently when openPluginPanel fails or rejects without blocking card.open or throwing unhandledRejection', async () => {
    const sessions: LiveSession[] = [
      {
        id: 'bot-err-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:err',
        workspace: 'Err Bot',
        repo: 'Bots',
        paneKey: 'bot:err:1',
        title: 'Err Bot Chat',
        lastAssistantMessage: 'Done',
        updatedAt: 2000,
        isBotChat: true,
        botName: 'Err Bot'
      }
    ]
    let mode: 'fail' | 'throw' = 'fail'
    const cli = makeSidebarTestCli({
      sessions,
      openPluginPanelImpl: async () => {
        if (mode === 'fail') {
          return { ok: false, pluginKey: 'local.board-pro', error: 'no_workspace' }
        }
        throw new Error('simulated CLI crash')
      }
    })
    workerModule.__setCliAdapterForTests(cli)

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // Case 1: soft `{ ok: false }` result.
    const r1 = await worker.request('card.open', { id: 'bot-err-1' }, { panel: 'board-pro' })
    assert.equal(r1.ok, true)
    await sleep(20)
    assert.equal(cli.openedPanels.length, 1)
    assert.ok(worker.logs.some((line) => line.includes('restore Board Pro sidebar failed')))

    // Case 2: rejected promise (must not crash worker or leak unhandledRejection).
    mode = 'throw'
    const r2 = await worker.request('card.open', { id: 'bot-err-1' }, { panel: 'board-pro' })
    assert.equal(r2.ok, true)
    await sleep(20)
    assert.equal(cli.openedPanels.length, 2)
    assert.ok(worker.logs.some((line) => line.includes('restore Board Pro sidebar threw: simulated CLI crash')))

    await worker.deactivate()
  })
})
