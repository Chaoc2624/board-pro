// End-to-end integration tests for Board Pro Path B (W1 domain SSOT + W2 collector facts + W3 worker/storageV3/commandRoom).
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { buildCollectedWorldFacts, type CollectedSessionsResult, type CollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type { LiveSession, NeedsYouItem } from './protocol'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setAutoTitleInTestsForTests(false)
  workerModule.__setStartupBootInTestsForTests(false)
})

function makeBaseAdapter(overrides: Partial<OrcaCliAdapter>): OrcaCliAdapter {
  return {
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      return {
        sessions: [],
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: [] })
      }
    },
    async listNeedsYouItems() {
      return []
    },
    async focusSession() {
      return { ok: true }
    },
    async focusBotChat() {
      return { ok: true }
    },
    async focusNativeChatTab() {
      return { ok: true }
    },
    async sendReply() {
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    },
    async answerNeedsYouItem() {
      return { ok: true }
    },
    ...overrides
  }
}

describe('Path B end-to-end integration (W1 + W2 + W3)', () => {
  test('Fast/Slow non-degradation via CollectedWorldFacts, unified status bar + Command Room counts, and 3-hop cross-Bot callback protection', async () => {
    const t0 = 1_800_000_000_000
    const coordbotLive: LiveSession = {
      id: 'chat:coordbot',
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'wt-coordbot',
      workspace: 'CoordBot',
      repo: 'Bots',
      paneKey: 'pane-cb',
      title: '主聊天',
      isBotChat: true,
      isHomeChat: true,
      botName: 'CoordBot',
      lastAssistantMessage: '正在后台跑测试与巡检',
      updatedAt: t0
    }
    const workerLive: LiveSession = {
      id: 'chat:worker-sub',
      kind: 'chat',
      agent: 'codex',
      rawState: 'working',
      worktreeId: 'wt-sub',
      workspace: 'feat-sub',
      repo: 'app-repo',
      paneKey: 'pane-sub',
      title: '子任务执行中',
      ownerBotName: 'CoordBot',
      isSupervisedWorker: true,
      hasLiveParent: true,
      parentSessionId: 'chat:coordbot',
      lastAssistantMessage: '',
      updatedAt: t0 + 100
    }
    const traceLive: LiveSession = {
      id: 'chat:trace',
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'wt-trace',
      workspace: 'TraceBot',
      repo: 'Bots',
      paneKey: 'pane-trace',
      title: '主聊天',
      isBotChat: true,
      isHomeChat: true,
      botName: 'TraceBot',
      lastAssistantMessage: '已回传监控结果',
      updatedAt: t0 - 1000
    }

    const buildFacts = (partialSnapshot: boolean, bgTasks: number): CollectedWorldFacts => ({
      capturedAt: t0 + (partialSnapshot ? 2000 : 1000),
      partialSnapshot,
      rawSessions: [
        {
          id: 'coordbot',
          rawId: coordbotLive.id,
          kind: 'chat',
          agent: 'antigravity',
          worktreeId: 'wt-coordbot',
          workspace: 'CoordBot',
          repo: 'Bots',
          paneKey: 'pane-cb',
          title: '主聊天',
          botName: 'CoordBot',
          activeBgTaskCount: bgTasks,
          activeBgTaskLabels: bgTasks > 0 ? ['npm test'] : [],
          ownActiveChildCount: 0,
          isTidyUp: false,
          isHomeChat: true,
          isBotChat: true,
          isBackfilledBotChat: false,
          isSupervisedWorker: false,
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: true,
          rawState: 'done',
          stateStartedAt: t0,
          updatedAt: t0,
          prompt: '帮我协调巡检并发布',
          reply: '正在后台跑测试与巡检',
          replyHash: 'h-cb',
          normalizedReplyHash: 'nh-cb',
          turnFingerprint: 'fp-cb',
          turnCompleted: false,
          interruption: null,
          origin: 'bot_home'
        },
        ...(partialSnapshot
          ? []
          : [
              {
                id: 'worker-sub',
                rawId: workerLive.id,
                kind: 'chat' as const,
                agent: 'codex',
                worktreeId: 'wt-sub',
                workspace: 'feat-sub',
                repo: 'app-repo',
                paneKey: 'pane-sub',
                title: '子任务执行中',
                ownerBotName: 'CoordBot',
                activeBgTaskCount: 0,
                activeBgTaskLabels: [],
                ownActiveChildCount: 0,
                isTidyUp: false,
                isHomeChat: false,
                isBotChat: false,
                isBackfilledBotChat: false,
                isSupervisedWorker: true,
                isDispatchedWorkerPrompt: true,
                hadHumanInteraction: false,
                rawState: 'working' as const,
                stateStartedAt: t0 + 100,
                updatedAt: t0 + 100,
                prompt: 'Your task ID is: task_sub1',
                reply: '',
                replyHash: '',
                normalizedReplyHash: '',
                turnFingerprint: '',
                turnCompleted: false,
                interruption: null,
                origin: 'worker' as const
              }
            ]),
        {
          id: 'trace',
          rawId: traceLive.id,
          kind: 'chat',
          agent: 'claude',
          worktreeId: 'wt-trace',
          workspace: 'TraceBot',
          repo: 'Bots',
          paneKey: 'pane-trace',
          title: '主聊天',
          botName: 'TraceBot',
          activeBgTaskCount: 0,
          activeBgTaskLabels: [],
          ownActiveChildCount: 0,
          isTidyUp: false,
          isHomeChat: true,
          isBotChat: true,
          isBackfilledBotChat: false,
          isSupervisedWorker: false,
          isDispatchedWorkerPrompt: false,
          hadHumanInteraction: false,
          rawState: 'done',
          stateStartedAt: t0 - 1000,
          updatedAt: t0 - 1000,
          prompt: '',
          reply: '已回传监控结果',
          replyHash: 'h-tr',
          normalizedReplyHash: 'nh-tr',
          turnFingerprint: 'fp-tr',
          turnCompleted: true,
          interruption: null,
          origin: 'bot_home'
        }
      ],
      processEdges: [],
      orchestrationEdges: partialSnapshot
        ? []
        : [
            {
              id: 'orch-1',
              parentSessionId: 'coordbot',
              childSessionId: 'worker-sub',
              runId: 'run-1',
              dispatchId: 'ctx-1',
              active: true,
              createdAt: t0 + 100
            }
          ],
      crossBotEdges: [
        {
          id: 'cb-forward',
          sourceSessionId: 'coordbot',
          targetSessionId: 'trace',
          purpose: 'question',
          rootKey: 'root-incident',
          depth: 1,
          answersRequest: null,
          hasReply: true,
          repliedAt: t0 - 500,
          endedAt: t0 - 500,
          createdAt: t0 - 2000,
          lastAt: t0 - 500
        },
        {
          id: 'cb-callback',
          sourceSessionId: 'trace',
          targetSessionId: 'coordbot',
          purpose: 'handoff',
          rootKey: 'root-incident',
          depth: 2,
          answersRequest: 'cb-forward',
          hasReply: false,
          repliedAt: null,
          endedAt: null,
          createdAt: t0 - 400,
          lastAt: t0 - 400
        }
      ],
      needsYouItems: [],
      waitingExternalSessionIds: []
    })

    const decisionItem: NeedsYouItem = {
      id: 'item:501',
      number: 501,
      uid: 'uid-501',
      title: '确认是否发布灰度',
      botName: 'CoordBot',
      chatId: coordbotLive.id,
      questions: [{ prompt: '立即发布？', options: [{ label: '发布' }] }],
      updatedAt: t0 + 50,
      version: 1
    }

    let phase: 'slow' | 'fast' = 'slow'
    const cli = makeBaseAdapter({
      async listSessionsWithMeta(): Promise<CollectedSessionsResult> {
        const isFast = phase === 'fast'
        const sessions = isFast ? [coordbotLive, traceLive] : [coordbotLive, workerLive, traceLive]
        const facts = buildFacts(isFast, isFast ? 0 : 1)
        return { sessions, facts, partialSnapshot: isFast, capturedAt: facts.capturedAt }
      },
      async listNeedsYouItems() {
        return [decisionItem]
      },
      async listBots() {
        return [
          { id: 'bot:CoordBot', name: 'CoordBot', agent: 'antigravity' },
          { id: 'bot:TraceBot', name: 'TraceBot', agent: 'claude' }
        ]
      }
    })

    workerModule.__setCliAdapterForTests(cli)
    const host = mockHost({ settings: { language: 'zh', seedExistingDoneOnFirstRun: true } })
    const worker = await mountWorker(workerModule, { host })

    // 1. Slow Track: CoordBot is top-level working root (running_bg_tasks), worker-sub is nested subtask,
    //    TraceBot stays idle (done), and item:501 stays pinned in review (I2 dual-track orthogonality).
    const snapSlow = await worker.request('board.get', { refresh: true, track: 'slow' })
    assert.deepEqual(snapSlow.workingTree?.roots, ['chat:coordbot'])
    assert.deepEqual(snapSlow.workingTree?.nodesById['chat:coordbot'].childIds, ['chat:worker-sub'])
    assert.equal(snapSlow.counts.workingRoots, 1)
    assert.equal(snapSlow.counts.workingSubtasks, 1)
    assert.equal(snapSlow.counts.workingTotal, 2)
    assert.equal(snapSlow.counts.working, 1, 'unified working count matches workingRoots')
    assert.equal(snapSlow.counts.review, 1)
    assert.equal(snapSlow.counts.needsDecision, 1)
    assert.equal(snapSlow.cards.find((c) => c.id === 'item:501')?.cardType, 'decision')
    assert.equal(snapSlow.cards.find((c) => c.id === 'chat:coordbot')?.liveness, 'running_bg_tasks')
    assert.equal(snapSlow.cards.find((c) => c.id === 'chat:trace')?.bucket, 'done')

    // Status bar uses the exact same `workingRoots` count and mentions subtasks in tooltip!
    const statusCalls = host.callsOf('statusBar.update') as Array<{ text: string; tooltip: string }>
    const lastStatus = statusCalls[statusCalls.length - 1]
    assert.ok(lastStatus.text.includes('1'), `expected status bar working=1, got ${lastStatus.text}`)
    assert.ok(lastStatus.tooltip.includes('1 条子任务'), `expected subtask note in tooltip, got ${lastStatus.tooltip}`)

    // Command Room consumes the exact same unified BoardModel (CoordBot waiting on item:501 & workingCount includes bg_tasks + worker, TraceBot idle).
    const room = await worker.request('room.get', {})
    const cbRoomNode = room.bots.find((b) => b.name === 'CoordBot')
    const trRoomNode = room.bots.find((b) => b.name === 'TraceBot')
    assert.equal(cbRoomNode?.status, 'waiting')
    assert.equal(cbRoomNode?.workingCount, 2)
    assert.equal(trRoomNode?.status, 'idle')

    // 2. Fast Track (`partialSnapshot: true`, bgTasks=0, worker missing): CoordBot MUST NOT degrade to idle (I3)!
    phase = 'fast'
    const snapFast = await worker.request('board.get', { refresh: true, track: 'fast' })
    assert.equal(snapFast.cards.find((c) => c.id === 'chat:coordbot')?.liveness, 'running_bg_tasks')
    assert.equal(snapFast.cards.find((c) => c.id === 'chat:coordbot')?.bucket, 'working')
    assert.equal(snapFast.counts.workingRoots, 1)

    await worker.deactivate()
  })

  test('cold boot view-cache hydration strips legacy isTurnSnapshot cards so done list is never polluted', async () => {
    const legacyCache = {
      cards: [
        {
          id: 'chat:real-done',
          kind: 'chat',
          agent: 'claude',
          rawState: 'done',
          bucket: 'done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: 'wt-1',
          workspace: 'ws',
          repo: 'repo',
          paneKey: 'p1',
          title: '真实已完成会话',
          replyPreview: '已交付',
          updatedAt: 2000,
          reviewSinceAt: null,
          completedAt: 2000
        },
        {
          id: 'turn:chat:real-done:fp1',
          kind: 'chat',
          agent: 'claude',
          rawState: 'done',
          bucket: 'done',
          isTurnSnapshot: true,
          sourceSessionId: 'chat:real-done',
          needsDecision: false,
          activeChildCount: 0,
          waitingForChildren: false,
          worktreeId: 'wt-1',
          workspace: 'ws',
          repo: 'repo',
          paneKey: '',
          title: '旧缓存泄漏的历史回合',
          replyPreview: '旧回合正文',
          updatedAt: 1000,
          reviewSinceAt: null,
          completedAt: 1000
        }
      ],
      archivedCards: [],
      workspaces: [],
      focusedWorkspace: null,
      focusedSessionId: 'stale-focused-id',
      settings: {
        workspaceScope: 'all',
        defaultDensity: 'standard',
        defaultSnoozeMode: 'until_new_reply',
        showLastReply: true,
        notifyOnReviewReady: false,
        hiddenWorkspaces: []
      },
      counts: { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 2 },
      revision: 1,
      refreshedAt: 2000,
      error: null
    }

    workerModule.__setCliAdapterForTests(makeBaseAdapter({}))
    const host = mockHost({ storage: { 'board-view-cache-v1': legacyCache as never } })
    const worker = await mountWorker(workerModule, { host })
    const hydrated = await worker.request('board.get', {})
    assert.equal(hydrated.focusedSessionId, null)
    assert.equal(hydrated.cards.length, 1)
    assert.equal(hydrated.cards[0].id, 'chat:real-done')
    assert.equal(hydrated.counts.done, 1)
    assert.equal(hydrated.counts.workingRoots, 0)
    assert.equal(hydrated.counts.workingSubtasks, 0)
    assert.equal(hydrated.counts.workingTotal, 0)
    await worker.deactivate()
  })

  test('working card semantic title update refreshes persisted board-view-cache-v1', async () => {
    let title = 'Initial running title'
    const now = 1_800_000_000_000
    workerModule.__setCliAdapterForTests(
      makeBaseAdapter({
        listSessionsWithMeta: async () => {
          const sessions: LiveSession[] = [
            {
              id: 'chat:working-1',
              kind: 'chat',
              agent: 'claude',
              rawState: 'working',
              worktreeId: 'wt-1',
              workspace: 'ws',
              repo: 'repo',
              paneKey: 'pane-1',
              title,
              lastAssistantMessage: '',
              updatedAt: now
            }
          ]
          return {
            sessions,
            partialSnapshot: false,
            capturedAt: now,
            facts: buildCollectedWorldFacts({ capturedAt: now, partialSnapshot: false, sessions })
          }
        }
      })
    )
    const host = mockHost({})
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })
    const firstCache = host.data().storage['board-view-cache-v1'] as { cards: Array<{ id: string; title: string }> }
    assert.equal(firstCache.cards.find((c) => c.id === 'chat:working-1')?.title, 'Initial running title')

    title = 'Refined running title'
    await worker.request('board.get', { refresh: true })
    const secondCache = host.data().storage['board-view-cache-v1'] as { cards: Array<{ id: string; title: string }> }
    assert.equal(secondCache.cards.find((c) => c.id === 'chat:working-1')?.title, 'Refined running title')
    await worker.deactivate()
  })

  test('card.completeWorking E2E: dismisses stuck working card into Done without bouncing across refresh and auto-wakes on newer reply', async () => {
    const t0 = Date.now() - 10 * 60_000
    let sessionState: 'working' | 'done' = 'done'
    let waitingForExternal = true
    let reply = '巡检任务已不在自动化列表里，接下来怎么处理？'
    let updatedAt = t0

    workerModule.__setCliAdapterForTests(
      makeBaseAdapter({
        listSessionsWithMeta: async () => {
          const nowMs = Date.now()
          const sessions: LiveSession[] = [
            {
              id: 'chat:stuck-442',
              kind: 'chat',
              agent: 'antigravity',
              rawState: sessionState,
              waitingForExternal,
              worktreeId: 'wt-bot',
              workspace: '协调助手',
              repo: 'Bots',
              paneKey: 'pane-bot',
              title: '每小时监听客服回复并通知进展',
              prompt: '还是没通吗',
              lastAssistantMessage: reply,
              updatedAt
            }
          ]
          return {
            sessions,
            partialSnapshot: false,
            capturedAt: nowMs,
            facts: buildCollectedWorldFacts({
              capturedAt: nowMs,
              partialSnapshot: false,
              sessions,
              pendingBotAsks: waitingForExternal
                ? [{ fromHandle: 'chat:stuck-442', toHandle: 'peer-bot', createdAt: nowMs, messageId: 'msg-stuck-442', purpose: 'question' }]
                : []
            })
          }
        }
      })
    )
    const host = mockHost({})
    const worker = await mountWorker(workerModule, { host })

    const before = await worker.request('board.get', { refresh: true })
    assert.equal(before.cards.find((c) => c.id === 'chat:stuck-442')?.bucket, 'working')

    const res = await worker.request('card.completeWorking', { id: 'chat:stuck-442' })
    assert.equal(res.ok, true)
    assert.equal(res.snapshot?.cards.find((c) => c.id === 'chat:stuck-442')?.bucket, 'done')

    // Subsequent refresh with unchanged stuck waitingForExternal MUST NOT bounce back to working!
    const afterRefresh = await worker.request('board.get', { refresh: true })
    assert.equal(afterRefresh.cards.find((c) => c.id === 'chat:stuck-442')?.bucket, 'done')
    assert.equal(afterRefresh.counts.working, 0)

    // Once a genuinely new reply arrives strictly after dismissal, it auto-wakes to Pending (review)!
    waitingForExternal = false
    sessionState = 'done'
    updatedAt = Date.now() + 60_000
    reply = '收到新回复：工单已恢复！'
    const afterWake = await worker.request('board.get', { refresh: true })
    assert.equal(afterWake.cards.find((c) => c.id === 'chat:stuck-442')?.bucket, 'review')

    await worker.deactivate()
  })
})
