import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { normalizeReplyHash } from './state'
import type { LiveSession, NeedsYouItem, PersistedResumeCatalogCache, ResumeAgentOption } from './protocol'
import {
  RESUME_CATALOG_STORE_KEY,
  buildCollectedWorldFacts,
  type BuildCollectedWorldFactsInput,
  type FocusNativeChatOptions,
  type ListResumeAgentsOptions,
  type ListSessionsOptions,
  type OrcaCliAdapter,
  type RawBotItemChatState,
  type RawDockDelegation
} from './orcaCli'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setUtteranceFallbackPathForTests(undefined)
  workerModule.__setSummaryContextDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
  workerModule.__setSidebarRestoreDelayForTests(null)
  workerModule.__setCatalogWarmupDelayForTests(null)
})

function makeMockCli(
  sessionsRef: { list: LiveSession[] },
  needsYouRef: { list: NeedsYouItem[] } = { list: [] },
  extraFactsFn?: () => Partial<
    Pick<
      BuildCollectedWorldFactsInput,
      'activeDockWorkers' | 'dockDelegations' | 'pendingBotAsks' | 'botItemChatStates' | 'botItemClosedAtByChatId' | 'worktrees'
    >
  >
): OrcaCliAdapter & {
  sentReplies: { id: string; text: string }[]
  answeredItems: { id: string; number: number; botName: string; answer: string }[]
  focused: string[]
  focusedBots: { botName: string; sessionId: string }[]
  focusedTabs: string[]
  focusedTabOptions: (FocusNativeChatOptions | undefined)[]
  readDetailCalls: string[]
  listCalls: (ListSessionsOptions | undefined)[]
} {
  const sentReplies: { id: string; text: string }[] = []
  const answeredItems: { id: string; number: number; botName: string; answer: string }[] = []
  const focused: string[] = []
  const focusedBots: { botName: string; sessionId: string }[] = []
  const focusedTabs: string[] = []
  const focusedTabOptions: (FocusNativeChatOptions | undefined)[] = []
  const readDetailCalls: string[] = []
  const listCalls: (ListSessionsOptions | undefined)[] = []
  return {
    sentReplies,
    answeredItems,
    focused,
    focusedBots,
    focusedTabs,
    focusedTabOptions,
    readDetailCalls,
    listCalls,
    async listSessionsWithMeta(opts) {
      listCalls.push(opts)
      const nowMs = Date.now()
      const sessions = [...sessionsRef.list]
      const extra = extraFactsFn ? extraFactsFn() : {}
      return {
        sessions,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({
          capturedAt: nowMs,
          partialSnapshot: false,
          sessions,
          needsYouItems: [...needsYouRef.list],
          ...extra
        })
      }
    },
    async listNeedsYouItems() {
      return [...needsYouRef.list]
    },
    async answerNeedsYouItem(item, answer) {
      answeredItems.push({ id: item.id, number: item.number, botName: item.botName, answer })
      return { ok: true, via: 'handoff', message: `已将拍板回复发给 ${item.botName}（#${item.number}）` }
    },
    async focusSession(s) {
      focused.push(s.id)
      return { ok: true, message: `已打开 ${s.workspace}` }
    },
    async focusBotChat(botName, sessionId) {
      focusedBots.push({ botName, sessionId })
      return { ok: true }
    },
    async focusNativeChatTab(title, options) {
      focusedTabs.push(title)
      focusedTabOptions.push(options)
      return { ok: true, via: 'tab' }
    },
    async sendReply(s, text) {
      sentReplies.push({ id: s.id, text })
      return { ok: true, message: '已发送回复' }
    },
    async readLatestReply(id) {
      readDetailCalls.push(id)
      const hit = sessionsRef.list.find((s) => s.id === id)
      return { ok: true, text: hit?.lastAssistantMessage || '' }
    }
  }
}

test('worker transitions working -> review, supports complete/reopen/reply, and opens folder workspace natively', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-frontend',
        workspace: '前端改版',
        repo: 'web-client',
        paneKey: 'p1',
        title: '首页导航改版',
        lastAssistantMessage: '',
        updatedAt: 1000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'wt-frontend', branch: '', displayName: '前端改版', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-frontend', kind: 'folder', name: '前端改版', project: 'web-client', path: '/tmp/web-client', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.working, 1)
  assert.equal(snap1.counts.review, 0)

  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '首屏改版已就绪，请看。', updatedAt: 2000 }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.equal(snap2.cards[0].bucket, 'review')

  const openRes = await worker.request('card.open', { id: 's1' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.message, undefined)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(cli.focusedTabs, ['首页导航改版'])
  assert.deepEqual(cli.focusedTabOptions, [{ initialDelayMs: 160 }])

  const snapAfterOpen = await worker.request('board.get', {})
  assert.equal(snapAfterOpen.cards[0].bucket, 'review')

  const replyRes = await worker.request('card.reply', { id: 's1', text: '把按钮文案再缩短一点' })
  assert.equal(replyRes.ok, true)
  assert.equal(cli.sentReplies.length, 1)
  assert.equal(replyRes.snapshot?.counts.working, 1)

  sessionsRef.list = [
    { ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '按钮文案已缩短。', updatedAt: 4000 }
  ]
  await worker.request('board.get', { refresh: true })
  const doneRes = await worker.request('card.complete', { id: 's1' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.counts.review, 0)
  assert.equal(doneRes.snapshot?.counts.done, 1)

  const reopenRes = await worker.request('card.reopen', { id: 's1' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.counts.review, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('transient listSessions failure on first run does not bootstrap empty store and flood historical chats later', async () => {
  let shouldFail = true
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'old-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '后端接口服务',
        repo: 'acme-platform',
        paneKey: 'p-old',
        title: '历史旧对话',
        lastAssistantMessage: '很久以前的回复',
        updatedAt: 100
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessionsWithMeta(opts) {
      if (shouldFail) throw new Error('Orca busy')
      return baseCli.listSessionsWithMeta(opts)
    }
  })

  const worker = await mountWorker(workerModule, { host: mockHost() })
  const failedSnap = await worker.request('board.get', { refresh: true })
  assert.ok(failedSnap.error?.includes('Orca busy'))

  shouldFail = false
  const recoveredSnap = await worker.request('board.get', { refresh: true })
  assert.equal(recoveredSnap.error, null)
  assert.equal(recoveredSnap.counts.review, 0)
  assert.equal(recoveredSnap.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.open routes real Bot chats to focusBotChat and skips focusBotChat for Bot child worktrees', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-101',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-home',
        workspace: '总控助手',
        repo: 'Bots',
        paneKey: 'p-bot',
        title: '主聊天',
        isBotChat: true,
        isHomeChat: true,
        botName: '总控助手',
        activityTitle: 'Home',
        lastAssistantMessage: '我是常驻侧栏的总控入口。',
        updatedAt: 5000
      },
      {
        id: 'child-wt-202',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-child',
        workspace: 'feat-board-refactor',
        repo: 'acme-board',
        paneKey: 'p-child',
        title: '核心模块实现',
        ownerBotName: '总控助手',
        lastAssistantMessage: '已完成实现。',
        updatedAt: 6000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wt-child', kind: 'worktree', name: 'feat-board-refactor', project: 'acme-board', path: '/tmp/wt', branch: 'feat', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  const botRes = await worker.request('card.open', { id: 'bot-101' })
  assert.equal(botRes.ok, true)
  assert.deepEqual(cli.focusedBots, [{ botName: '总控助手', sessionId: 'bot-101' }])

  // Child worktree owned by Bot MUST skip focusBotChat and go directly to workspace.open + focusNativeChatTab!
  const childRes = await worker.request('card.open', { id: 'child-wt-202' })
  assert.equal(childRes.ok, true)
  assert.equal(cli.focusedBots.length, 1)
  assert.deepEqual(cli.focusedTabs, ['核心模块实现'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Fencing Token drops stale background poll when user mutates state mid-flight', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-race',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '研发区',
        repo: 'app',
        paneKey: 'p-race',
        title: '防竞态测试',
        lastAssistantMessage: '已修复边界条件，请验收。',
        updatedAt: now
      }
    ]
  }
  let releaseSlowPoll: (() => void) | null = null
  let blockNext = false
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessionsWithMeta(opts) {
      if (blockNext) {
        blockNext = false
        await new Promise<void>((resolve) => {
          releaseSlowPoll = resolve
        })
      }
      return baseCli.listSessionsWithMeta(opts)
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.counts.review, 1)

  // Start a slow poll that stays in-flight while the user clicks Complete!
  blockNext = true
  const slowPollPromise = worker.request('board.get', { refresh: true })
  await new Promise((r) => setTimeout(r, 10))

  // User clicks complete concurrently (must NOT be blocked by in-flight CLI poll!)
  const completeRes = await worker.request('card.complete', { id: 's-race' })
  assert.equal(completeRes.ok, true)
  assert.equal(completeRes.snapshot?.counts.review, 0)
  assert.equal(completeRes.snapshot?.counts.done, 1)

  // Now release the stale slow poll -> Fencing Token MUST drop it without overwriting user's `done`!
  releaseSlowPoll!()
  const staleResult = await slowPollPromise
  assert.equal(staleResult.counts.review, 0)
  assert.equal(staleResult.counts.done, 1)

  const latest = await worker.request('board.get', {})
  assert.equal(latest.counts.review, 0)
  assert.equal(latest.counts.done, 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('zero idle disk writes & zero redundant panel posts across repeated unchanged polls', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-quiet',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '安静工作区',
        repo: 'app',
        paneKey: 'p-quiet',
        title: '静默测试',
        lastAssistantMessage: '一切稳定。',
        updatedAt: now - 3600_000
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost()
  const worker = await mountWorker(workerModule, { host })

  // Initial bootstrap writes once.
  await worker.request('board.get', { refresh: true })
  const setsAfterInit = host.callsOf('storage.set').length
  const postsAfterInit = worker.posts.length
  assert.ok(setsAfterInit >= 1)

  // 5 consecutive unchanged polls: MUST emit ZERO storage.set calls and ZERO panels.post!
  for (let i = 0; i < 5; i += 1) {
    await worker.request('board.get', { refresh: true })
  }
  assert.equal(host.callsOf('storage.set').length, setsAfterInit)
  assert.equal(worker.posts.length, postsAfterInit)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Snooze, batch clearNonBlocking + Undo, and (sessionId, replyHash) detail caching', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-wait',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'waiting',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p1',
        title: '需拍板项',
        lastAssistantMessage: '请授权。',
        updatedAt: now
      },
      {
        id: 's-rev1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p2',
        title: '待审项 1',
        lastAssistantMessage: '完整回复版本一',
        updatedAt: now
      },
      {
        id: 's-rev2',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '项目A',
        repo: 'a',
        paneKey: 'p3',
        title: '待审项 2',
        lastAssistantMessage: '待审二号内容',
        updatedAt: now
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // Full reply detail cache by (sessionId, replyHash)
  const d1 = await worker.request('card.detail', { id: 's-rev1' })
  assert.equal(d1.ok, true)
  assert.equal(d1.cached, false)
  assert.equal(d1.text, '完整回复版本一')
  const d2 = await worker.request('card.detail', { id: 's-rev1' })
  assert.equal(d2.ok, true)
  assert.equal(d2.cached, true)
  assert.equal(cli.readDetailCalls.length, 1)

  // Snooze & unsnooze
  const snz = await worker.request('card.snooze', { id: 's-rev2' })
  assert.equal(snz.ok, true)
  assert.equal(snz.snapshot?.counts.snoozed, 1)
  assert.equal(snz.snapshot?.counts.review, 2)
  const unsnz = await worker.request('card.unsnooze', { id: 's-rev2' })
  assert.equal(unsnz.ok, true)
  assert.equal(unsnz.snapshot?.counts.review, 3)

  // Snooze -> direct complete transitions snoozed card straight into Done (and clears snooze)
  const snz2 = await worker.request('card.snooze', { id: 's-rev2', mode: '2h' })
  assert.equal(snz2.ok, true)
  assert.equal(snz2.snapshot?.counts.snoozed, 1)
  assert.equal(snz2.snapshot?.counts.done, 0)
  const doneFromSnooze = await worker.request('card.complete', { id: 's-rev2' })
  assert.equal(doneFromSnooze.ok, true)
  assert.equal(doneFromSnooze.snapshot?.counts.snoozed, 0)
  assert.equal(doneFromSnooze.snapshot?.counts.done, 1)
  const completedCard = doneFromSnooze.snapshot?.cards.find((c) => c.id === 's-rev2')
  assert.equal(completedCard?.bucket, 'done')
  assert.equal(completedCard?.snooze, null)

  // Reopen back to review so subsequent clearNonBlocking assertions remain unchanged
  const reopened = await worker.request('card.reopen', { id: 's-rev2' })
  assert.equal(reopened.ok, true)
  assert.equal(reopened.snapshot?.counts.review, 3)

  // Batch clearNonBlocking skips s-wait and returns batchId for Undo
  const cleared = await worker.request('board.clearNonBlocking', { sessionIds: ['s-wait', 's-rev1', 's-rev2'] })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.clearedCount, 2)
  assert.equal(cleared.skippedDecisionCount, 1)
  assert.ok(cleared.batchId)
  assert.equal(cleared.snapshot?.counts.review, 1)
  assert.equal(cleared.snapshot?.counts.done, 2)

  // Undo restores both cleared cards losslessly
  const undone = await worker.request('board.undoClear', { batchId: cleared.batchId! })
  assert.equal(undone.ok, true)
  assert.equal(undone.snapshot?.counts.review, 3)
  assert.equal(undone.snapshot?.counts.done, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('one-time read-only migration from legacy storage.json preserves source file SHA-256 byte-for-byte', async () => {
  const tmpLegacy = mkdtempSync(path.join(tmpdir(), 'legacy-rb-test-'))
  try {
    const now = Date.now()
    const H = 3600_000
    const legacyStoragePath = path.join(tmpLegacy, 'storage.json')
    const legacySettingsPath = path.join(tmpLegacy, 'settings.json')
    writeFileSync(
      legacyStoragePath,
      JSON.stringify({
        'review-store-v1': {
          version: 1,
          bootstrapped: true,
          records: {
            'old-resurrected': {
              id: 'old-resurrected',
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: now - 48 * H,
              lastReplyHash: '5:abc',
              reviewSinceAt: now - 38 * H,
              completedAt: null,
              lastSeenAt: now
            },
            'fresh-review': {
              id: 'fresh-review',
              bucket: 'review',
              lastRawState: 'done',
              lastUpdatedAt: now - 0.5 * H,
              lastReplyHash: '5:def',
              reviewSinceAt: now - 0.5 * H,
              completedAt: null,
              pendingHumanTurn: true,
              lastSeenAt: now
            }
          }
        }
      })
    )
    writeFileSync(legacySettingsPath, JSON.stringify({ notifyOnReviewReady: true }))
    const beforeHash = createHash('sha256').update(readFileSync(legacyStoragePath)).digest('hex')

    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 'old-resurrected',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'Nova',
          repo: 'Bots',
          paneKey: 'p1',
          title: '旧误复活卡',
          lastAssistantMessage: '两天前的回复',
          updatedAt: now - 48 * H
        },
        {
          id: 'fresh-review',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'Nova',
          repo: 'Bots',
          paneKey: 'p2',
          title: '主聊天',
          lastAssistantMessage: '半小时前的真实回复',
          updatedAt: now - 0.5 * H
        }
      ]
    }
    workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
    workerModule.__setLegacyDataDirForTests(tmpLegacy)

    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    const snap = await worker.request('board.get', { refresh: true })

    assert.equal(snap.counts.review, 1)
    assert.equal(snap.counts.done, 1)
    assert.equal(snap.cards.find((c) => c.id === 'fresh-review')?.bucket, 'review')
    assert.equal(snap.cards.find((c) => c.id === 'old-resurrected')?.bucket, 'done')
    assert.equal(host.data().settings.notifyOnReviewReady, true)

    const afterHash = createHash('sha256').update(readFileSync(legacyStoragePath)).digest('hex')
    assert.equal(afterHash, beforeHash)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmpLegacy, { recursive: true, force: true })
  }
})

test('tracks focusedWorkspaceId/focusedSessionId across workspace.changed and card.open, and reports post-baseline arrivals in snapshot & status bar', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-alpha',
        workspace: 'Alpha',
        repo: 'repo-a',
        paneKey: 'p-1',
        title: '初始任务',
        lastAssistantMessage: '已完成初版。',
        updatedAt: now - 5000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': { workspaceId: 'wt-alpha', branch: 'main', displayName: 'Alpha', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'wt-alpha', kind: 'worktree', name: 'Alpha', project: 'repo-a', path: '/tmp/a', branch: 'main', hostId: 'local' },
          { id: 'wt-beta', kind: 'worktree', name: 'Beta', project: 'repo-b', path: '/tmp/b', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  // 1. First poll establishes baseline: no false-positive recentArrivals; does NOT guess focusedSessionId from workspace alone.
  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.focusedWorkspace, 'Alpha')
  assert.equal(initSnap.focusedWorkspaceId, 'wt-alpha')
  assert.equal(initSnap.focusedSessionId, null)
  assert.equal(initSnap.recentArrivals, null)

  // 2. Post-baseline new review card arrives: snapshot.recentArrivals & statusBar reflect +1.
  sessionsRef.list = [
    ...sessionsRef.list,
    {
      id: 's-2',
      kind: 'chat',
      agent: 'codex',
      rawState: 'working',
      worktreeId: 'wt-beta',
      workspace: 'Beta',
      repo: 'repo-b',
      paneKey: 'p-2',
      title: '新启动任务',
      lastAssistantMessage: '',
      updatedAt: now
    }
  ]
  const snapWithWorking = await worker.request('board.get', { refresh: true })
  assert.equal(snapWithWorking.recentArrivals?.workingDelta, 1)
  assert.deepEqual(snapWithWorking.recentArrivals?.workingIds, ['s-2'])
  const statusCalls = host.callsOf('statusBar.update')
  const lastStatusText = (statusCalls[statusCalls.length - 1] as { text?: string } | undefined)?.text || ''
  assert.equal(lastStatusText, 'Pending 1 / Running 1')

  // 3. Opening s-2 via card.open immediately updates focusedSessionId to s-2 and clears its arrival highlight.
  const openRes = await worker.request('card.open', { id: 's-2' })
  assert.equal(openRes.ok, true)
  assert.equal(openRes.snapshot?.focusedSessionId, 's-2')
  assert.equal(openRes.snapshot?.focusedWorkspace, 'Beta')

  // 4. Switching workspace via workspace.changed event updates focusedWorkspaceId and drops stale session focus
  //    without guessing s-1 (user might have opened a blank chat in Alpha).
  await worker.emit('workspace.changed', {
    context: { workspaceId: 'wt-alpha', branch: 'main', displayName: 'Alpha', terminals: [] }
  })
  const afterWs = await worker.request('board.get', {})
  assert.equal(afterWs.focusedWorkspace, 'Alpha')
  assert.equal(afterWs.focusedWorkspaceId, 'wt-alpha')
  assert.equal(afterWs.focusedSessionId, null)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('merges cross-Bot Needs you items, protects them from clearNonBlocking, highlights post-baseline arrivals, and handles item.answer', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat-bot-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-eng',
        workspace: '🤖 Atlas',
        repo: 'Bots',
        paneKey: 'p-bot-1',
        isBotChat: true,
        botName: '🤖 Atlas',
        title: '1211｜优化｜继续',
        lastAssistantMessage: '等待你拍板。',
        updatedAt: now - 5000
      },
      {
        id: 's-regular',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-app',
        workspace: '业务仓库',
        repo: 'app',
        paneKey: 'p-app',
        title: '普通待审任务',
        lastAssistantMessage: '单测全绿。',
        updatedAt: now - 3000
      }
    ]
  }
  const needsYouRef: { list: NeedsYouItem[] } = { list: [] }
  const cli = makeMockCli(sessionsRef, needsYouRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  // 1. Baseline poll with no Needs you items yet.
  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 2)
  assert.equal(snap1.counts.needsDecision, 0)
  assert.equal(snap1.recentArrivals, null)

  // 2. Post-baseline: a new Needs you item arrives on chat-bot-1 -> pins to top, deduplicates chat-bot-1, triggers arrival highlight & layers status icon!
  needsYouRef.list = [
    {
      id: 'item:145',
      number: 145,
      uid: 'uid-145',
      title: '审查看板 v0.4.0 发布拍板',
      botName: '🤖 Atlas',
      chatId: 'chat-bot-1',
      chatTitle: '1211｜优化｜继续',
      context: '图标与拍板卡片均已就绪。',
      questions: [
        {
          prompt: '是否立即发布 0.4.0？',
          options: [{ label: '立即发布' }, { label: '稍后再说' }],
          recommended: 0
        }
      ],
      questionSummary: '是否立即发布 0.4.0？',
      updatedAt: now,
      version: 3
    }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 2)
  assert.equal(snap2.counts.needsDecision, 1)
  assert.equal(snap2.cards[0].id, 'item:145')
  assert.equal(snap2.cards[0].kind, 'item')
  assert.ok(snap2.recentArrivals?.reviewIds.includes('item:145'))
  const statusCalls = host.callsOf('statusBar.update')
  const latestStatus = statusCalls[statusCalls.length - 1] as { icon?: string; tone?: string } | undefined
  assert.equal(latestStatus?.icon, 'layers')
  assert.equal(latestStatus?.tone, 'danger')

  // 3. clearNonBlocking MUST NOT clear item:145 and counts it in skippedDecisionCount!
  const clearRes = await worker.request('board.clearNonBlocking', { sessionIds: ['item:145', 's-regular'] })
  assert.equal(clearRes.ok, true)
  assert.equal(clearRes.clearedCount, 1)
  assert.equal(clearRes.skippedDecisionCount, 1)
  assert.equal(clearRes.snapshot?.counts.review, 1)
  assert.equal(clearRes.snapshot?.cards.find((c) => c.id === 'item:145')?.bucket, 'review')

  // 4. card.open on item:145 focuses the owning Bot chat.
  const openRes = await worker.request('card.open', { id: 'item:145' })
  assert.equal(openRes.ok, true)
  assert.deepEqual(cli.focusedBots, [{ botName: '🤖 Atlas', sessionId: 'chat-bot-1' }])

  // 5. item.answer routes decision to Bot, optimistically removes item:145 from review, and moves linked chat to working!
  const answerRes = await worker.request('item.answer', { id: 'item:145', answer: '立即发布' })
  assert.equal(answerRes.ok, true)
  assert.deepEqual(cli.answeredItems, [
    { id: 'item:145', number: 145, botName: '🤖 Atlas', answer: '立即发布' }
  ])
  assert.equal(answerRes.snapshot?.counts.review, 0)
  assert.equal(answerRes.snapshot?.counts.working, 1)
  assert.equal(answerRes.snapshot?.cards.find((c) => c.id === 'item:145'), undefined)

  // Subsequent poll while backend still returns same item version keeps it optimistically hidden!
  const snap3 = await worker.request('board.get', { refresh: true })
  assert.equal(snap3.cards.find((c) => c.id === 'item:145'), undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worklog auto-captures completions, backfills history, exports markdown, and todo.dispatch launches agent & opens hub', async () => {
  const now = Date.now()
  const tmpWs = mkdtempSync(path.join(tmpdir(), 'board-pro-hub-'))
  try {
    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 's-finish',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-main',
          workspace: 'board-workspace',
          repo: 'board-pro',
          paneKey: 'p-1',
          title: '实现三合一工作日志',
          lastAssistantMessage: '按天日志与待办派单已完成并通过单测。',
          updatedAt: now
        }
      ]
    }
    const cli = makeMockCli(sessionsRef)
    workerModule.__setCliAdapterForTests(cli)

    const host = mockHost({
      settings: { seedExistingDoneOnFirstRun: false },
      results: {
        'workspace.readContext': { workspaceId: 'wt-main', branch: 'main', displayName: 'board-workspace', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'wt-main', kind: 'worktree', name: 'board-workspace', project: 'board-pro', path: tmpWs, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'hist-1',
              agent: 'codex',
              title: '昨日历史性能优化',
              workspaceId: 'wt-main',
              hostId: 'local',
              branch: 'main',
              createdAt: now - 25 * 3600_000,
              updatedAt: now - 24 * 3600_000,
              messageCount: 12,
              totalTokens: 8400,
              running: false
            }
          ],
          truncated: false
        },
        'agent.launch': { terminalId: 'term-dispatched-1' },
        'editor.open': { opened: true }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // 1. Completing a review card writes it into today's worklog automatically.
    const doneRes = await worker.request('card.complete', { id: 's-finish' })
    assert.equal(doneRes.ok, true)

    // 2. worklog.get merges history backfill with today's completed item.
    const wl = await worker.request('worklog.get', { days: 7, refresh: true })
    assert.ok(wl.entries.some((e) => e.sessionId === 's-finish' && e.source === 'completed'))
    assert.ok(wl.entries.some((e) => e.sessionId === 'hist-1' && e.source === 'history'))

    const md = await worker.request('worklog.exportMarkdown', { spanDays: 7 })
    assert.equal(md.ok, true)
    assert.ok(md.markdown.includes('实现三合一工作日志'))
    assert.ok(md.markdown.includes('昨日历史性能优化'))

    // 3. Todo create -> dispatch via agent.launch -> mark done -> auto-records in worklog.
    const created = await worker.request('todo.create', {
      title: '给大看板增加快捷键',
      notes: '支持左右方向键切天',
      priority: 'high',
      workspaceId: 'wt-main'
    })
    assert.equal(created.ok, true)
    assert.equal(created.item?.status, 'todo')

    const dispatched = await worker.request('todo.dispatch', {
      id: created.item!.id,
      workspaceId: 'wt-main',
      agent: 'codex'
    })
    assert.equal(dispatched.ok, true)
    assert.equal(dispatched.terminalId, 'term-dispatched-1')
    assert.equal(dispatched.item?.status, 'doing')
    assert.equal(host.callsOf('agent.launch').length, 1)

    const completedTodo = await worker.request('todo.update', { id: created.item!.id, status: 'done' })
    assert.equal(completedTodo.ok, true)
    const wlAfterTodo = await worker.request('worklog.get', { days: 7 })
    assert.ok(wlAfterTodo.entries.some((e) => e.kind === 'todo' && e.title === '给大看板增加快捷键'))

    // 4. hub.open creates the hidden placeholder file and invokes editor.open.
    const hubRes = await worker.request('hub.open', {})
    assert.equal(hubRes.ok, true)
    assert.equal(host.callsOf('editor.open').length, 1)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmpWs, { recursive: true, force: true })
  }
})

test('Needs you item leaving needs-you (e.g. answered in chat -> in_progress) immediately leaves review on focus refresh and moves chat to working', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat-145',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-eng',
        workspace: '🤖 Atlas',
        repo: 'Bots',
        paneKey: 'p-145',
        isBotChat: true,
        botName: '🤖 Atlas',
        title: '1211｜探索｜/plan你看这个',
        lastAssistantMessage: '待你确认以下 3 项产品偏好。',
        updatedAt: now - 5000
      }
    ]
  }
  const needsYouRef: { list: NeedsYouItem[] } = {
    list: [
      {
        id: 'item:145',
        number: 145,
        uid: 'uid-145',
        title: 'acme-board 集成数据分析工作台',
        botName: '🤖 Atlas',
        chatId: 'chat-145',
        chatTitle: '1211｜探索｜/plan你看这个',
        context: '调研完成',
        questions: [
          { prompt: 'Q1?', options: [{ label: 'A' }, { label: 'B' }], recommended: 0 }
        ],
        questionSummary: 'Q1?',
        updatedAt: now - 4000,
        version: 6
      }
    ]
  }

  const cli = makeMockCli(sessionsRef, needsYouRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  // 1. Initial load: decision item is in review as needsDecision.
  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 1)
  assert.equal(snap1.counts.needsDecision, 1)
  assert.equal(snap1.counts.working, 0)
  assert.equal(snap1.cards[0].id, 'item:145')

  // 2. User answers in native chat directly: Orca transitions decision item -> in_progress (no longer in needs-you list)
  //    and Bot session transitions -> working.
  needsYouRef.list = []
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      rawState: 'working',
      updatedAt: now,
      stateStartedAt: now
    }
  ]

  // 3. Panel regains focus -> `panel.visibility({ visible: true, forceRefresh: true })` triggers immediate sync & push!
  const postsBeforeFocus = worker.posts.length
  await worker.request('panel.visibility', { visible: true, forceRefresh: true })

  const boardPosts = worker.posts
    .slice(postsBeforeFocus)
    .filter((p) => p.event === 'board.changed')
  assert.ok(boardPosts.length >= 1, 'focus refresh must push updated board.changed snapshot')
  const latest = boardPosts[boardPosts.length - 1].payload as {
    counts: { review: number; needsDecision: number; working: number }
    cards: Array<{ id: string; bucket: string }>
  }
  assert.equal(latest.counts.review, 0)
  assert.equal(latest.counts.needsDecision, 0)
  assert.equal(latest.counts.working, 1)
  assert.equal(latest.cards.find((c) => c.id === 'item:145'), undefined)
  assert.equal(latest.cards.find((c) => c.id === 'chat-145')?.bucket, 'working')

  // 4. Subsequent memory/cache read also reflects the cleared review state with zero stale decision item.
  const snapAfter = await worker.request('board.get', {})
  assert.equal(snapAfter.counts.review, 0)
  assert.equal(snapAfter.counts.working, 1)
  assert.equal(snapAfter.cards.find((c) => c.id === 'item:145'), undefined)

  // 5. Polling cadence helper never backs off to 60s while any active Needs you item exists.
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: true, consecutiveIdlePolls: 10, hasActiveNeedsYou: true }),
    4_000
  )
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: false, consecutiveIdlePolls: 10, hasActiveNeedsYou: true }),
    10_000
  )
  assert.equal(
    workerModule.computePollIntervalMs({ panelVisible: true, consecutiveIdlePolls: 5, hasActiveNeedsYou: false }),
    60_000
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.archive / card.unarchive update counts & archivedCards cleanly with zero idle disk writes', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'done-a',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'ws-alpha',
        repo: 'alpha',
        paneKey: 'p-1',
        title: '历史任务 A',
        lastAssistantMessage: '任务 A 已完成',
        updatedAt: now - 20 * 60_000
      },
      {
        id: 'done-b',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'ws-alpha',
        repo: 'alpha',
        paneKey: 'p-2',
        title: '历史任务 B',
        lastAssistantMessage: '任务 B 已完成',
        updatedAt: now - 15 * 60_000
      }
    ]
  }

  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap0 = await worker.request('board.get', { refresh: true })
  assert.equal(snap0.counts.done, 2)
  assert.equal(snap0.archivedCards?.length ?? 0, 0)

  // Archive done-a -> moves from done to archivedCards.
  const archRes = await worker.request('card.archive', { id: 'done-a' })
  assert.equal(archRes.ok, true)
  assert.equal(archRes.snapshot?.counts.done, 1)
  assert.deepEqual(archRes.snapshot?.cards.map((c) => c.id), ['done-b'])
  assert.deepEqual(archRes.snapshot?.archivedCards?.map((c) => c.id), ['done-a'])

  // Subsequent unchanged poll writes 0 times to storage (zero idle disk writes) and keeps done-a archived.
  const writesBeforeIdle = host.callsOf('storage.set').length
  const idleSnap = await worker.request('board.get', { refresh: true })
  assert.equal(idleSnap.counts.done, 1)
  assert.deepEqual(idleSnap.archivedCards?.map((c) => c.id), ['done-a'])
  assert.equal(host.callsOf('storage.set').length, writesBeforeIdle)

  // Unarchive restores done-a back to done.
  const unarchRes = await worker.request('card.unarchive', { id: 'done-a' })
  assert.equal(unarchRes.ok, true)
  assert.equal(unarchRes.snapshot?.counts.done, 2)
  assert.equal(unarchRes.snapshot?.archivedCards?.length ?? 0, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('title.retitle allows force-retitling human-taken-over worker, updates snapshot immediately, and never drops card from done', async () => {
  const now = Date.now()
  const sid = 'eeee0001-0000-4000-8000-000000000001'
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: sid,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-bot',
        workspace: '🤖 Atlas',
        repo: 'Bots',
        paneKey: `structured-agent-session-${sid}:pane`,
        isBotChat: true,
        botName: '🤖 Atlas',
        activityTitle: '1211｜探索｜旧标题',
        title: '1211｜探索｜旧标题',
        lastAssistantMessage: '已完成迁移改动并升级 SDK v0.1.10。',
        updatedAt: now - 30 * 60_000
      },
      {
        id: 'human-worker-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-child',
        workspace: 'feat-needs-you-icon',
        repo: 'acme-board',
        paneKey: 'p-hw-1',
        title: '1211｜修复｜应该都变成一个在这个插件窗口底部',
        prompt: '帮我把按钮统一放到窗口底部',
        isSupervisedWorker: true,
        hasLiveParent: true,
        stateStartedAt: now - 10_000,
        lastAssistantMessage: '旧进度',
        updatedAt: now - 10_000
      }
    ]
  }

  const renamedCalls: Array<{ id: string; title: string }> = []
  const cli: OrcaCliAdapter = {
    ...makeMockCli(sessionsRef),
    async readSessionTranscript(targetId) {
      return [
        { role: 'user', text: `请帮我处理会话 ${targetId} 的迁移改动并升级 CoreKit SDK v0.1.10` },
        { role: 'assistant', text: '已完成迁移改动与版本升级。' }
      ]
    },
    async renameSessionTitle(session, nextTitle) {
      renamedCalls.push({ id: session.id, title: nextTitle })
      sessionsRef.list = sessionsRef.list.map((s) =>
        s.id === session.id ? { ...s, title: nextTitle, activityTitle: nextTitle } : s
      )
      return true
    }
  }
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setTitleGeneratorForTests(async () => '收口迁移改动并升级 CoreKit SDK')

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap0 = await worker.request('board.get', { refresh: true })
  assert.equal(snap0.counts.done, 1)
  assert.equal(snap0.counts.working, 1)

  // Retitle done Bot topic chat -> snapshot immediately shows new title & stays in done (count unchanged).
  const retRes = await worker.request('title.retitle', { sessionId: sid, force: true })
  assert.equal(retRes.ok, true)
  assert.equal(retRes.title, '收口迁移改动并升级 CoreKit SDK')
  assert.equal(retRes.snapshot?.counts.done, 1)
  assert.equal(retRes.snapshot?.counts.review, 0)
  assert.equal(retRes.snapshot?.cards.find((c) => c.id === sid)?.title, '收口迁移改动并升级 CoreKit SDK')
  assert.equal(renamedCalls[0]?.id, sid)

  // Subsequent poll with timestamp jitter must keep the new title and NEVER bounce done -> review.
  sessionsRef.list = sessionsRef.list.map((s) => (s.id === sid ? { ...s, updatedAt: now } : s))
  const snapAfterPoll = await worker.request('board.get', { refresh: true, track: 'fast' })
  assert.equal(snapAfterPoll.counts.done, 1)
  assert.equal(snapAfterPoll.counts.review, 0)
  assert.equal(snapAfterPoll.cards.find((c) => c.id === sid)?.title, '收口迁移改动并升级 CoreKit SDK')

  // Manual force retitle on a human-taken-over supervised worker is allowed.
  workerModule.__setTitleGeneratorForTests(async () => '统一底部按钮布局')
  const hwRetRes = await worker.request('title.retitle', { sessionId: 'human-worker-1', force: true })
  assert.equal(hwRetRes.ok, true)
  assert.equal(hwRetRes.title, '统一底部按钮布局')
  assert.equal(hwRetRes.snapshot?.cards.find((c) => c.id === 'human-worker-1')?.title, '统一底部按钮布局')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('working card taskSteps progress updates stay zero-disk-write while updating snapshot cleanly', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'w-live-steps',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-steps',
        workspace: 'feat-card-task-steps',
        repo: 'acme-board',
        paneKey: 'p-steps',
        title: '卡片步骤清单实现',
        lastAssistantMessage: '正在执行步骤 1',
        updatedAt: now - 5_000,
        stateStartedAt: now - 5_000,
        taskSteps: [
          { title: '调研代码', status: 'in_progress' },
          { title: '实现 UI', status: 'pending' },
          { title: '真机验收', status: 'pending' }
        ]
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.cards[0]?.taskSteps?.length, 3)
  assert.equal(snap1.cards[0]?.taskSteps?.[0]?.status, 'in_progress')

  const writesBefore = host.calls.filter((c) => c.method === 'storage.set' || c.method === 'storage.setMany').length

  // Step 1 finishes, Step 2 starts while card stays `working`.
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      updatedAt: now,
      taskSteps: [
        { title: '调研代码', status: 'done' },
        { title: '实现 UI', status: 'in_progress' },
        { title: '真机验收', status: 'pending' }
      ]
    }
  ]

  const snap2 = await worker.request('board.get', { refresh: true, track: 'fast' })
  assert.equal(snap2.cards[0]?.taskSteps?.[0]?.status, 'done')
  assert.equal(snap2.cards[0]?.taskSteps?.[1]?.status, 'in_progress')

  // Zero-idle-write invariant: working step churn MUST NOT trigger disk storage writes!
  const writesAfter = host.calls.filter((c) => c.method === 'storage.set' || c.method === 'storage.setMany').length
  assert.equal(writesAfter, writesBefore)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('card.resume resumes normal interrupted sessions via sendReply and wakes open-dispatch workers via resumeSession', async () => {
  const now = Date.now()
  const resumedViaDispatch: { id: string; openDispatchId?: string }[] = []
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'normal-int-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-main',
        workspace: 'feat-resume',
        repo: 'acme-board',
        paneKey: 'p-normal',
        title: '配额中断对话',
        lastAssistantMessage: 'Individual quota reached. Please try again later.',
        updatedAt: now - 2_000,
        interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached. Please try again later.' }
      },
      {
        id: 'worker-int-2',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-worker',
        workspace: 'worker-branch',
        repo: 'acme-board',
        paneKey: 'p-worker',
        title: '中断子 Worker',
        lastAssistantMessage: 'There was a network issue.',
        updatedAt: now - 1_000,
        isSupervisedWorker: true,
        isDispatchedWorkerPrompt: true,
        openDispatchId: 'ctx_worker_999',
        interruption: { kind: 'network', label: '网络中断', detail: 'There was a network issue.' }
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async resumeSession(s) {
      if (s.openDispatchId) {
        resumedViaDispatch.push({ id: s.id, openDispatchId: s.openDispatchId })
        return { ok: true, via: 'dispatch', message: '已发送继续指令' }
      }
      const sent = await baseCli.sendReply(s, '继续')
      return { ok: sent.ok, via: 'agent_send', message: '已发送继续指令' }
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.counts.review, 2)
  const normalCard = snap1.cards.find((c) => c.id === 'normal-int-1')
  const workerCard = snap1.cards.find((c) => c.id === 'worker-int-2')
  assert.equal(normalCard?.interruption?.kind, 'quota')
  assert.equal(workerCard?.interruption?.kind, 'network')

  // 1. Resume normal interrupted session -> falls back to sendReply('Continue') and optimistically enters working without interruption.
  const resNormal = await worker.request('card.resume', { id: 'normal-int-1' })
  assert.equal(resNormal.ok, true)
  assert.equal(resNormal.message, 'Continue command sent')
  assert.deepEqual(baseCli.sentReplies, [{ id: 'normal-int-1', text: '继续' }])
  const normalWorking = resNormal.snapshot?.cards.find((c) => c.id === 'normal-int-1')
  assert.equal(normalWorking?.bucket, 'working')
  assert.equal(normalWorking?.interruption, undefined)

  // 2. Resume open-dispatch worker -> prefers dispatch handoff and optimistically enters working without interruption.
  const resWorker = await worker.request('card.resume', { id: 'worker-int-2' })
  assert.equal(resWorker.ok, true)
  assert.equal(resWorker.message, 'Continue command sent')
  assert.deepEqual(resumedViaDispatch, [{ id: 'worker-int-2', openDispatchId: 'ctx_worker_999' }])
  const workerWorking = resWorker.snapshot?.cards.find((c) => c.id === 'worker-int-2')
  assert.equal(workerWorking?.bucket, 'working')
  assert.equal(workerWorking?.interruption, undefined)

  // 3. Fallback when adapter doesn't implement resumeSession -> calls sendReply with the same prompt.
  const fallbackCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(fallbackCli)
  const worker2 = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  await worker2.request('board.get', { refresh: true })
  const resFallback = await worker2.request('card.resume', { id: 'worker-int-2' })
  assert.equal(resFallback.ok, true)
  assert.equal(resFallback.message, 'Continue command sent')
  // The continue message says which turn stopped and why; a bare「继续」lets the agent wander to other work.
  assert.deepEqual(fallbackCli.sentReplies.map((r) => r.id), ['worker-int-2'])
  assert.ok(fallbackCli.sentReplies[0].text.startsWith('[Board Pro 续跑]') && fallbackCli.sentReplies[0].text.includes('网络中断'))

  assert.deepEqual(worker.refusals, [])
  assert.deepEqual(worker2.refusals, [])
  await worker.deactivate()
  await worker2.deactivate()
})

test('automatic AI titling publishes titlingSessionIds during generation and clears it on success or failure', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'auto-title-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-auto',
        workspace: 'acme-board',
        repo: 'acme-board',
        paneKey: 'p-auto',
        title: '1211 | 探索 | 帮我看看这个页面为什么打不开',
        lastAssistantMessage: '',
        updatedAt: now
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  let renamedTo = ''
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readSessionTranscript() {
      return [
        { role: 'user', text: '排查商品详情页在 Safari 下首屏白屏并修复路由预加载问题' },
        { role: 'assistant', text: '已定位到路由预加载脚本在 Safari 下触发了未捕获异常，准备修复。' }
      ]
    },
    async renameSessionTitle(_s, nextTitle) {
      renamedTo = nextTitle
      sessionsRef.list = sessionsRef.list.map((s) => (s.id === _s.id ? { ...s, title: nextTitle } : s))
      return true
    }
  })

  let resolveTitle: ((v: string | null) => void) | null = null
  let generatorStarted!: () => void
  const startedPromise = new Promise<void>((resolve) => {
    generatorStarted = resolve
  })
  workerModule.__setTitleGeneratorForTests(
    () =>
      new Promise<string | null>((resolve) => {
        resolveTitle = resolve
        generatorStarted()
      })
  )

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
  const worker = await mountWorker(workerModule, { host })
  const beforeSnap = await worker.request('board.get', { refresh: true })
  const beforeCard = beforeSnap.cards.find((c) => c.id === 'auto-title-1')
  assert.ok(beforeCard && beforeCard.workingSinceAt && beforeCard.workingSinceAt > 0)

  // Start retitling and wait until generator is invoked -> snapshot must include titlingSessionIds
  const pendingReq = worker.request('title.retitle', { sessionId: 'auto-title-1', force: false })
  await startedPromise
  const midSnap = await worker.request('board.get', { refresh: false })
  assert.deepEqual(midSnap.titlingSessionIds, ['auto-title-1'])
  const midCard = midSnap.cards.find((c) => c.id === 'auto-title-1')
  assert.equal(midCard?.workingSinceAt, beforeCard.workingSinceAt)
  assert.equal(midCard?.updatedAt, beforeCard.updatedAt)

  // Complete generation -> titlingSessionIds disappears, new title is published, and timestamps stay unchanged
  resolveTitle!('修复 Safari 详情页白屏与预加载异常')
  const doneRes = await pendingReq
  assert.equal(doneRes.ok, true)
  assert.equal(renamedTo, '修复 Safari 详情页白屏与预加载异常')
  assert.equal(doneRes.snapshot?.titlingSessionIds, undefined)
  const doneCard = doneRes.snapshot?.cards.find((c) => c.id === 'auto-title-1')
  assert.equal(doneCard?.title, '修复 Safari 详情页白屏与预加载异常')
  assert.equal(doneCard?.workingSinceAt, beforeCard.workingSinceAt)
  assert.equal(doneCard?.updatedAt, beforeCard.updatedAt)

  // Failure path must also clean up titlingSessionIds (never stuck in skeleton state)
  workerModule.__setTitleGeneratorForTests(async () => null)
  const failRes = await worker.request('title.retitle', { sessionId: 'auto-title-1', force: true })
  assert.equal(failRes.ok, false)
  const afterFail = await worker.request('board.get', { refresh: false })
  assert.equal(afterFail.titlingSessionIds, undefined)

  workerModule.__setTitleGeneratorForTests(null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('item.answer validates structured custom "其他" answers, blocks blank custom text, and routes multi-select + custom answers without bounce', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat-bot-custom',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:Echo',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'pane:bot-custom',
        isBotChat: true,
        botName: 'Echo',
        title: '配置同步确认',
        lastAssistantMessage: '请确认处理方式',
        updatedAt: now - 1000
      }
    ]
  }
  const needsYouRef: { list: NeedsYouItem[] } = {
    list: [
      {
        id: 'item:167',
        number: 167,
        uid: 'uid-167',
        title: '自定义回答验证事项',
        botName: 'Echo',
        chatId: 'chat-bot-custom',
        context: '请拍板以下两项',
        questions: [
          { prompt: 'Q1 同步策略', options: [{ label: '自动覆写' }, { label: '手动导入' }], recommended: 0 },
          { prompt: 'Q2 附带检查', options: [{ label: 'DNS 检查' }, { label: 'Token 校验' }], multi: true }
        ],
        updatedAt: now,
        version: 4
      }
    ]
  }

  const cli = makeMockCli(sessionsRef, needsYouRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // 1. Blank "其他" text in structured payload MUST be rejected by worker and never hit CLI.
  const blankRes = await worker.request('item.answer', {
    id: 'item:167',
    answer: '',
    answers: [{ questionIndex: 0, selectedLabels: [], otherSelected: true, otherText: '   ' }]
  })
  assert.equal(blankRes.ok, false)
  assert.equal(cli.answeredItems.length, 0)

  // 2. Valid structured multi-question answer combining single-select "其他" + multi-select preset + "其他" succeeds and serializes cleanly.
  const okRes = await worker.request('item.answer', {
    id: 'item:167',
    answer: '',
    answers: [
      { questionIndex: 0, selectedLabels: [], otherSelected: true, otherText: '我自己先手动备份再覆写' },
      { questionIndex: 1, selectedLabels: ['DNS 检查'], otherSelected: true, otherText: '顺便测一下 MX 解析', multi: true }
    ]
  })
  assert.equal(okRes.ok, true)
  assert.deepEqual(cli.answeredItems, [
    {
      id: 'item:167',
      number: 167,
      botName: 'Echo',
      answer: '1. 我自己先手动备份再覆写\n2. DNS 检查; Other: 顺便测一下 MX 解析'
    }
  ])
  // Optimistic anti-bounce removes item from review immediately and keeps it hidden across same-version polls.
  assert.equal(okRes.snapshot?.cards.find((c) => c.id === 'item:167'), undefined)
  assert.equal(okRes.snapshot?.cards.find((c) => c.id === 'chat-bot-custom')?.bucket, 'working')
  const followSnap = await worker.request('board.get', { refresh: true })
  assert.equal(followSnap.cards.find((c) => c.id === 'item:167'), undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('home chat auto-generates AI title with skeleton, never calls renameSessionTitle, and invalidates cleanly on new task turns', async () => {
  const now = Date.now()
  const homeId = 'eeee0001-0000-4000-8000-000000000002'
  const ownerPrompt1 = '帮我排查并修复队列消费超时告警，复测 3 个节点并验证重试配置'
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: homeId,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'folder:echo-home',
        workspace: 'Echo',
        repo: '',
        paneKey: `structured-agent-session-${homeId}:pane`,
        isBotChat: true,
        isHomeChat: true,
        botName: 'Echo',
        activityTitle: 'Home',
        title: '主聊天',
        prompt: ownerPrompt1,
        lastAssistantMessage: '',
        updatedAt: now - 16_000,
        stateStartedAt: now - 16_000
      }
    ]
  }

  let transcriptRef = [
    { role: 'user' as const, text: '把趋势分析模块接入 acme-board 看板' },
    { role: 'assistant' as const, text: '早期任务：趋势分析接入 acme-board 已完成。' },
    { role: 'user' as const, text: ownerPrompt1 },
    { role: 'assistant' as const, text: '正在复测 3 个节点的队列消费并验证重试配置。' }
  ]

  const renameCalls: Array<{ id: string; title: string }> = []
  const seenContexts: Array<{ users: string[]; assistant: string }> = []
  let generatorCount = 0
  let resolveGen: ((v: string | null) => void) | null = null
  let waitGenStarted!: () => void
  let genStartedPromise = new Promise<void>((resolve) => {
    waitGenStarted = resolve
  })
  const resetGate = (): void => {
    genStartedPromise = new Promise<void>((resolve) => {
      waitGenStarted = resolve
    })
  }

  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readSessionTranscript() {
      return transcriptRef
    },
    async renameSessionTitle(s, nextTitle) {
      renameCalls.push({ id: s.id, title: nextTitle })
      return true
    }
  })
  workerModule.__setAutoTitleInTestsForTests(true)
  workerModule.__setTitleGeneratorForTests((ctx) => {
    generatorCount += 1
    seenContexts.push({ users: [...ctx.userSamples], assistant: ctx.assistantSample })
    return new Promise<string | null>((resolve) => {
      resolveGen = resolve
      waitGenStarted()
    })
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Initial poll on Home Chat automatically enqueues AI titling and exposes skeleton via titlingSessionIds.
    await worker.request('board.get', { refresh: true })
    await genStartedPromise
    const midSnap1 = await worker.request('board.get', { refresh: false })
    assert.deepEqual(midSnap1.titlingSessionIds, [homeId])
    const midHome1 = midSnap1.cards.find((c) => c.id === homeId)
    assert.ok(
      midHome1?.title.includes('队列消费超时告警'),
      `expected 0ms instant activeTurn title while AI polishes, got: ${midHome1?.title}`
    )
    assert.equal(midHome1?.workingSinceAt, now - 16_000)
    assert.equal(midHome1?.updatedAt, now - 16_000)
    // Must extract latest concrete task turn, NEVER old earlier turn from head!
    assert.equal(seenContexts[0]?.users.some((u) => u.includes('队列消费超时')), true)
    assert.equal(seenContexts[0]?.users.some((u) => u.includes('趋势分析')), false)

    // Complete first title generation -> card updates, skeleton clears, timestamps stay unchanged, renameSessionTitle is NEVER called!
    resolveGen!('修复队列消费超时告警')
    await new Promise((r) => setTimeout(r, 30))

    const snapAfter1 = await worker.request('board.get', { refresh: false })
    assert.equal(snapAfter1.titlingSessionIds, undefined)
    const afterHome1 = snapAfter1.cards.find((c) => c.id === homeId)
    assert.equal(afterHome1?.title, '修复队列消费超时告警')
    assert.equal(afterHome1?.workingSinceAt, now - 16_000)
    assert.equal(afterHome1?.updatedAt, now - 16_000)
    assert.equal(renameCalls.length, 0)

    // 2. Subsequent polls in the same turn (including streaming output & vague follow-up "/short") keep the title with ZERO re-generation!
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        title: '主聊天',
        rawState: 'done',
        prompt: '/short',
        lastAssistantMessage: '全部完成了，3 个节点的队列消费恢复正常，也通知 Nova 了。',
        updatedAt: now
      }
    ]
    const snapSameTurn = await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(snapSameTurn.cards.find((c) => c.id === homeId)?.title, '修复队列消费超时告警')
    assert.equal(generatorCount, 1)
    assert.equal(renameCalls.length, 0)

    // 3. Switching Home Chat to a brand-new concrete task invalidates old title immediately and triggers fresh generation!
    resetGate()
    const newTaskPrompt = '帮我排查网关限流拦截规则并同步更新运维手册'
    transcriptRef = [
      ...transcriptRef,
      { role: 'user' as const, text: newTaskPrompt },
      { role: 'assistant' as const, text: '正在检查网关限流规则命中日志并核对运维手册。' }
    ]
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        title: '主聊天',
        rawState: 'working',
        prompt: newTaskPrompt,
        lastAssistantMessage: '正在检查网关限流规则命中日志并核对运维手册。',
        updatedAt: now + 5_000,
        stateStartedAt: now + 5_000
      }
    ]

    const snapNewTaskStart = await worker.request('board.get', { refresh: true, track: 'fast' })
    // Old title MUST NOT leak onto the new task turn; 0ms instant activeTurn.title takes over immediately!
    const newTaskTitle = snapNewTaskStart.cards.find((c) => c.id === homeId)?.title ?? ''
    assert.notEqual(newTaskTitle, '修复队列消费超时告警')
    assert.ok(newTaskTitle.includes('网关限流拦截规则'), `expected 0ms instant new-turn title, got: ${newTaskTitle}`)
    await genStartedPromise
    const midSnap2 = await worker.request('board.get', { refresh: false })
    assert.deepEqual(midSnap2.titlingSessionIds, [homeId])
    assert.equal(seenContexts[1]?.users.some((u) => u.includes('网关限流')), true)
    assert.equal(seenContexts[1]?.users.some((u) => u.includes('队列消费超时')), false)

    resolveGen!('排查网关限流规则并更新运维手册')
    await new Promise((r) => setTimeout(r, 30))

    const snapAfter2 = await worker.request('board.get', { refresh: false })
    assert.equal(snapAfter2.titlingSessionIds, undefined)
    assert.equal(snapAfter2.cards.find((c) => c.id === homeId)?.title, '排查网关限流规则并更新运维手册')
    assert.equal(generatorCount, 2)
    assert.equal(renameCalls.length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    workerModule.__setAutoTitleInTestsForTests(false)
    workerModule.__setTitleGeneratorForTests(null)
    await worker.deactivate()
  }
})

// --- v0.6.14 P0: storage byte budget (Orca refuses values > 262,144 bytes) ---------------------

function oversizedReviewStore(liveIds: string[], now: number): Record<string, unknown> {
  const records: Record<string, unknown> = {}
  for (let i = 0; i < 480; i += 1) {
    const id = i < liveIds.length ? liveIds[i] : `hist-${String(i).padStart(5, '0')}-6514-4263-98ab-8d63dc1f32f5`
    const at = now - (500 - i) * 3600_000
    const replyHash = id === 'live-b' ? normalizeReplyHash('r') : `200:r${i}`
    records[id] = {
      id,
      bucket: 'done',
      lastRawState: 'done',
      lastUpdatedAt: at,
      lastReplyHash: replyHash,
      workingSinceAt: null,
      reviewSinceAt: null,
      completedAt: at,
      archivedAt: i % 25 === 0 ? at + 1 : null,
      ackCursor: { replyHash, rawReplyHash: replyHash, turnAt: at, promptHash: `200:p${i}` },
      ackedInterruptionSig: null,
      snooze: null,
      completedTurnAt: at,
      completedReplyHash: replyHash,
      pendingReplyAt: null,
      pendingBaseUpdatedAt: null,
      pendingBaseReplyHash: null,
      waitingForChildren: false,
      waitingChildrenBaseUpdatedAt: null,
      waitingChildrenBaseReplyHash: null,
      childrenClearedAt: null,
      lastPromptHash: `200:p${i}`,
      lastHumanPromptAt: null,
      pendingHumanTurn: false,
      agentDelegatedPromptHash: null,
      manualReopenAt: null,
      title: `历史会话 ${i}：为高级工程师撰写代码库摸底报告，用于后续把爆款能力迁移到新项目的只读调研任务...`,
      lastSeenAt: at + 1000
    }
  }
  return { version: 2, bootstrapped: true, records }
}

test('P0: worker survives storage.set rejecting with `value exceeds 262144 bytes` (no crash, keeps serving)', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'boom-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'wt-1',
        workspace: '工作区',
        repo: 'app',
        paneKey: 'p1',
        title: '写盘失败也不能崩',
        lastAssistantMessage: '',
        updatedAt: now
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost({
    results: {
      'storage.set': () => {
        throw hostError('invalid_params', 'value exceeds 262144 bytes')
      }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.counts.working, 1)
  // Two writes per key at most (first + one aggressive retry), and the worker keeps serving.
  sessionsRef.list = [{ ...sessionsRef.list[0], rawState: 'done', lastAssistantMessage: '完成了。', updatedAt: now + 5000 }]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.counts.review, 1)
  assert.ok(host.callsOf('storage.set').length >= 2)
  await worker.deactivate()
})

test('P0: an oversized persisted triage-store-v2 loads losslessly and is rewritten under 200 KiB', async () => {
  const now = Date.now()
  const liveIds = ['live-a', 'live-b']
  const seeded = oversizedReviewStore(liveIds, now)
  const seededBytes = Buffer.byteLength(JSON.stringify(seeded), 'utf8')
  assert.ok(seededBytes > 300 * 1024, `fixture must exceed 300 KiB, got ${seededBytes}`)

  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'live-a',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'wt-1',
        workspace: '工作区',
        repo: 'app',
        paneKey: 'pa',
        title: '活跃会话',
        lastAssistantMessage: '',
        updatedAt: now
      },
      {
        id: 'live-b',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: '工作区',
        repo: 'app',
        paneKey: 'pb',
        title: '已完成会话',
        lastAssistantMessage: 'r',
        updatedAt: (seeded.records as Record<string, { lastUpdatedAt: number }>)['live-b'].lastUpdatedAt
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost({ storage: { 'triage-store-v2': seeded as never } })
  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.counts.working, 1)
  assert.equal(snap.counts.review, 0, 'no historical done session may resurrect into review')

  const persistedLedger = host.data().storage['triage-ledger-v3'] as {
    version: number
    sessionIntents: Record<string, Record<string, unknown>>
  }
  assert.equal(persistedLedger.version, 3)
  const persistedBytes = Buffer.byteLength(JSON.stringify(persistedLedger), 'utf8')
  assert.ok(persistedBytes <= 200 * 1024, `persisted v3 ledger ${persistedBytes} bytes`)
  assert.ok(persistedLedger.sessionIntents['live-b']?.ackCursor, 'live-b done intent preserved in v3 ledger')
  // Legacy triage-store-v2 MUST remain untouched as read-only backup!
  assert.equal(
    Buffer.byteLength(JSON.stringify(host.data().storage['triage-store-v2']), 'utf8'),
    seededBytes,
    'triage-store-v2 must never be mutated or deleted during v2->v3 migration'
  )
  for (const call of host.callsOf('storage.set') as { key: string; value: unknown }[]) {
    assert.ok(Buffer.byteLength(JSON.stringify(call.value), 'utf8') <= 200 * 1024, `write to ${call.key} over budget`)
  }
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('B1 + A2: worker opens backfilled Bot chats and historical turn snapshots via focusBotChat, returns snapshot reply detail, and archives snapshots via card.complete/card.archive', async () => {
  const now = Date.now()
  const botFocusCalls: Array<{ bot: string; id: string }> = []
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-chat-multi',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:echo-home',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'pane-multi',
        isBotChat: true,
        botName: 'Echo',
        title: '排查索引服务 CPU 占用异常',
        prompt: '帮我把构建产物目录和 .tmp 目录从索引监听列表排除掉',
        lastAssistantMessage: '验收全部通过！5 个构建目录索引已 100% 归零，CPU 占用明显下降。',
        updatedAt: now - 30 * 60_000
      },
      {
        id: 'bot-chat-offline',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:echo-home',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: '',
        isBotChat: true,
        botName: 'Echo',
        title: '边缘节点配置使用说明',
        lastAssistantMessage: '收到！刷新节点列表就能看到整理后的 12 个区域配置。',
        updatedAt: now - 3 * 24 * 60 * 60_000,
        isBackfilledBotChat: true
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async focusBotChat(botName, sessionId) {
      botFocusCalls.push({ bot: botName, id: sessionId })
      return { ok: true }
    }
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true, autoTitleEnabled: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Initial refresh: backfilled Bot chat lands in `done` and opens via `focusBotChat` (`orca bot chats open`).
    const snap1 = await worker.request('board.get', { refresh: true })
    const backfilledCard = snap1.cards.find((c) => c.id === 'bot-chat-offline')
    assert.ok(backfilledCard)
    assert.equal(backfilledCard.bucket, 'done')

    const openBackfilled = await worker.request('card.open', { id: 'bot-chat-offline' })
    assert.equal(openBackfilled.ok, true)
    assert.deepEqual(botFocusCalls[0], { bot: 'Echo', id: 'bot-chat-offline' })

    // 2. Multi-turn chat enters a new substantive turn -> prior turn becomes a Done snapshot card.
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        rawState: 'working',
        prompt: '帮我盘点 archive-projects 里所有历史项目文件夹和体积，再让我挑着清理',
        lastAssistantMessage: '正在统计 27 个子目录…',
        updatedAt: now
      },
      sessionsRef.list[1]
    ]
    const snap2 = await worker.request('board.get', { refresh: true })
    // Path B invariant: historical turns live strictly in `turnHistoryCards`, NEVER mixed into `cards` (`done`).
    assert.equal(snap2.cards.some((c) => c.isTurnSnapshot), false)
    const turnCard = snap2.turnHistoryCards?.find((tc) => tc.turn.sessionId === 'bot-chat-multi')
    assert.ok(turnCard, 'historical completed turn should appear in independent turnHistoryCards')
    assert.equal(turnCard.cardType, 'turn_history')
    assert.equal(turnCard.sourceSessionRunning, true)
    assert.equal(turnCard.turn.title, '排查索引服务 CPU 占用异常')

    // Snapshot card detail returns the historical turn's own reply (never overwritten by new turn).
    const detail = await worker.request('card.detail', { id: turnCard.id })
    assert.equal(detail.ok, true)
    assert.match(detail.text, /5 个构建目录索引已 100% 归零/)

    // Clicking snapshot card opens the original Bot chat via `focusBotChat`.
    const openSnap = await worker.request('card.open', { id: turnCard.id })
    assert.equal(openSnap.ok, true)
    assert.deepEqual(botFocusCalls[1], { bot: 'Echo', id: 'bot-chat-multi' })

    // Clicking Done (`card.complete`) archives the historical turn; `card.unarchive` restores it, and `card.archive` archives it again.
    const doneRes = await worker.request('card.complete', { id: turnCard.id })
    assert.equal(doneRes.ok, true)
    assert.ok(doneRes.snapshot?.turnHistoryCards?.find((tc) => tc.id === turnCard.id)?.turn.archivedAt != null)

    const unarchRes = await worker.request('card.unarchive', { id: turnCard.id })
    assert.equal(unarchRes.ok, true)
    assert.equal(unarchRes.snapshot?.turnHistoryCards?.find((tc) => tc.id === turnCard.id)?.turn.archivedAt, null)

    const archRes = await worker.request('card.archive', { id: turnCard.id })
    assert.equal(archRes.ok, true)
    assert.ok(archRes.snapshot?.turnHistoryCards?.find((tc) => tc.id === turnCard.id)?.turn.archivedAt != null)
  } finally {
    await worker.deactivate()
  }
})

test('first-run read-only migration from local.triage-inbox v2 imports triage, worklog, todos, title ledger, resume prefs & settings without mutating source', async () => {
  const now = Date.now()
  const tmpLegacyDir = mkdtempSync(path.join(tmpdir(), 'board-pro-v2-mig-'))
  try {
    const legacyStorage = {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        migratedFromLegacyV1: true,
        records: {
          'sess-mig-done': {
            id: 'sess-mig-done',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: now - 3600_000,
            lastReplyHash: 'hash-done-1',
            ackCursor: { turnAt: now - 3600_000, replyHash: 'hash-done-1' },
            completedAt: now - 3500_000,
            lastSeenAt: now - 3500_000
          }
        }
      },
      'worklog-store-v1': {
        version: 1,
        entries: {
          'wl-mig-1': {
            id: 'wl-mig-1',
            sessionId: 'sess-mig-done',
            kind: 'session',
            source: 'completed',
            date: '2026-12-12',
            at: now - 3500_000,
            title: '迁移验证记录',
            workspace: 'demo',
            project: 'acme-app',
            agent: 'claude',
            summary: 'ok'
          }
        }
      },
      'todo-store-v1': {
        version: 1,
        seq: 1,
        items: {
          'todo-1': {
            id: 'todo-1',
            title: '迁移后的待办项',
            notes: '',
            status: 'todo',
            priority: 'high',
            createdAt: now - 1000,
            updatedAt: now - 1000
          }
        }
      },
      'title-ledger-v1': {
        version: 1,
        records: {
          'sess-mig-done': {
            title: '迁移验证标题',
            turnCount: 2,
            updatedAt: now - 3500_000,
            settled: true
          }
        }
      },
      'resume-switch-v1': {
        prefs: { agent: 'codex', byAgent: { codex: { model: 'gpt-5', effort: 'high' } } },
        handoffs: {}
      }
    }
    const legacySettings = {
      workspaceScope: 'focused',
      defaultDensity: 'compact',
      autoTitleEnabled: false
    }
    const storagePath = path.join(tmpLegacyDir, 'storage.json')
    const settingsPath = path.join(tmpLegacyDir, 'settings.json')
    const storageJson = JSON.stringify(legacyStorage)
    const settingsJson = JSON.stringify(legacySettings)
    writeFileSync(storagePath, storageJson, 'utf8')
    writeFileSync(settingsPath, settingsJson, 'utf8')

    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 'sess-mig-done',
          kind: 'chat',
          agent: 'claude',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'demo',
          repo: 'acme-app',
          paneKey: 'p-1',
          title: '旧标题',
          lastAssistantMessage: '已完成',
          updatedAt: now - 3600_000
        }
      ]
    }
    workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
    workerModule.__setLegacyDataDirForTests(tmpLegacyDir)

    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    const stored = host.data().storage
    assert.ok((stored['triage-ledger-v3'] as { sessionIntents: Record<string, unknown> }).sessionIntents['sess-mig-done'])
    assert.ok((stored['worklog-store-v1'] as { entries: Record<string, unknown> }).entries['wl-mig-1'])
    assert.ok((stored['todo-store-v1'] as { items: Record<string, unknown> }).items['todo-1'])
    assert.equal(
      (stored['title-ledger-v1'] as { records: Record<string, { title: string }> }).records['sess-mig-done'].title,
      '迁移验证标题'
    )
    assert.equal(
      (stored['resume-switch-v1'] as { prefs: { agent?: string; byAgent: Record<string, { model?: string }> } }).prefs.agent,
      'codex'
    )
    assert.equal(host.data().settings.workspaceScope, 'focused')
    assert.equal(host.data().settings.defaultDensity, 'compact')
    assert.equal(host.data().settings.autoTitleEnabled, false)

    // Source files MUST remain byte-for-byte untouched (strictly read-only).
    assert.equal(readFileSync(storagePath, 'utf8'), storageJson)
    assert.equal(readFileSync(settingsPath, 'utf8'), settingsJson)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    workerModule.__setLegacyDataDirForTests(undefined)
    rmSync(tmpLegacyDir, { recursive: true, force: true })
  }
})

test('startup boot runs legacy v2 migration before syncHistoryIntoWorklog and merges 382 legacy + 197 history entries without loss', async () => {
  const now = Date.now()
  const tmpLegacyDir = mkdtempSync(path.join(tmpdir(), 'board-pro-v2-boot-'))
  try {
    const todayDate = new Date(now)
    const yyyy = todayDate.getFullYear()
    const mm = String(todayDate.getMonth() + 1).padStart(2, '0')
    const dd = String(todayDate.getDate()).padStart(2, '0')
    const dateStr = `${yyyy}-${mm}-${dd}`

    // Build 382 legacy worklog entries:
    // - 179 overlapping with history sessions (first 90 legacy newer, next 89 history newer)
    // - 203 legacy-only entries (33 completed + 59 live + 111 older history)
    const legacyEntries: Record<string, Record<string, unknown>> = {}
    const historySessions: Array<Record<string, unknown>> = []

    for (let i = 0; i < 179; i += 1) {
      const sid = `sess-overlap-${i}`
      const id = `wl:${dateStr}:s:${sid}`
      const legacyAt = i < 90 ? now - 10_000 - i * 10 : now - 500_000 - i * 10
      const historyAt = i < 90 ? now - 200_000 - i * 10 : now - 5_000 - i * 10
      legacyEntries[id] = {
        id,
        date: dateStr,
        at: legacyAt,
        project: 'proj',
        workspace: 'ws',
        agent: 'claude',
        sessionId: sid,
        title: `legacy-${i}`,
        summary: 'from-legacy',
        kind: 'session',
        source: i % 2 === 0 ? 'completed' : 'live'
      }
      historySessions.push({
        sessionId: sid,
        agent: 'claude',
        title: `history-${i}`,
        workspaceId: 'wt-1',
        hostId: 'local',
        branch: 'main',
        createdAt: historyAt - 60_000,
        updatedAt: historyAt,
        messageCount: 4,
        totalTokens: 1200,
        running: false
      })
    }

    for (let i = 0; i < 203; i += 1) {
      const sid = `sess-legacy-only-${i}`
      const id = `wl:${dateStr}:s:${sid}`
      const source = i < 33 ? 'completed' : i < 92 ? 'live' : 'history'
      legacyEntries[id] = {
        id,
        date: dateStr,
        at: now - 1_000_000 - i * 100,
        project: 'proj',
        workspace: 'ws',
        agent: 'claude',
        sessionId: sid,
        title: `old-${i}`,
        summary: source === 'history' ? '' : 'ok',
        kind: 'session',
        source
      }
    }

    // Add 18 brand-new history sessions (179 + 18 = 197 history sessions total).
    for (let i = 0; i < 18; i += 1) {
      const sid = `sess-history-new-${i}`
      historySessions.push({
        sessionId: sid,
        agent: 'codex',
        title: `new-history-${i}`,
        workspaceId: 'wt-1',
        hostId: 'local',
        branch: 'main',
        createdAt: now - 30_000 - i * 10,
        updatedAt: now - 1_000 - i * 10,
        messageCount: 3,
        totalTokens: 900,
        running: false
      })
    }

    assert.equal(Object.keys(legacyEntries).length, 382)
    assert.equal(historySessions.length, 197)

    const legacyStorage = {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        migratedFromLegacyV1: true,
        records: {
          'sess-boot-1': {
            id: 'sess-boot-1',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: now - 10_000,
            lastReplyHash: 'h1',
            ackCursor: { turnAt: now - 10_000, replyHash: 'h1' },
            completedAt: now - 10_000,
            lastSeenAt: now - 10_000
          }
        }
      },
      'worklog-store-v1': { version: 1, entries: legacyEntries }
    }
    const storagePath = path.join(tmpLegacyDir, 'storage.json')
    const storageJson = JSON.stringify(legacyStorage)
    writeFileSync(storagePath, storageJson, 'utf8')

    // Case A: real activate() startup sequence with syncHistoryIntoWorklog enabled.
    const sessionsRef: { list: LiveSession[] } = { list: [] }
    workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
    workerModule.__setLegacyDataDirForTests(tmpLegacyDir)
    workerModule.__setStartupBootInTestsForTests(true)

    const hostA = mockHost({
      results: {
        'workspace.list': {
          workspaces: [{ id: 'wt-1', kind: 'worktree', name: 'ws', project: 'proj', path: '/tmp/proj', branch: 'main', hostId: 'local' }],
          truncated: false
        },
        'agent.listSessions': { sessions: historySessions, truncated: false }
      }
    })
    const workerA = await mountWorker(workerModule, { host: hostA })
    // Let activate()'s real startup boot (migration -> refresh + syncHistoryIntoWorklog) finish on its own.
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const cur = hostA.data().storage['worklog-store-v1'] as { entries?: Record<string, unknown> } | undefined
      if (cur?.entries && Object.keys(cur.entries).length >= 400) break
      await new Promise((r) => setTimeout(r, 15))
    }
    await workerA.request('worklog.get', { days: 14, refresh: true })
    const storedA = hostA.data().storage['worklog-store-v1'] as { entries: Record<string, { at: number; title: string }> }
    const countA = Object.keys(storedA.entries).length
    assert.equal(countA, 400, `expected 382 legacy + 18 new history = 400 entries, got ${countA}`)
    assert.ok(Buffer.byteLength(JSON.stringify(storedA), 'utf8') <= 200 * 1024)
    assert.equal(hostA.data().storage['legacy-migration-v3-done'], true)
    await workerA.deactivate()

    // Case B: out-of-order defense — 197 history entries already written into worklog-store-v1 BEFORE migration runs.
    const prePopulatedEntries: Record<string, Record<string, unknown>> = {}
    for (const h of historySessions) {
      const sid = String(h.sessionId)
      const id = `wl:${dateStr}:s:${sid}`
      prePopulatedEntries[id] = {
        id,
        date: dateStr,
        at: Number(h.updatedAt),
        project: 'proj',
        workspace: 'ws',
        agent: String(h.agent),
        sessionId: sid,
        title: String(h.title),
        summary: '',
        kind: 'session',
        source: 'history'
      }
    }
    assert.equal(Object.keys(prePopulatedEntries).length, 197)

    workerModule.__setStartupBootInTestsForTests(false)
    const hostB = mockHost({
      storage: {
        'worklog-store-v1': { version: 1, entries: prePopulatedEntries } as never
      }
    })
    const workerB = await mountWorker(workerModule, { host: hostB })
    await workerB.request('board.get', { refresh: true })
    const storedB = hostB.data().storage['worklog-store-v1'] as { entries: Record<string, { at: number; title: string }> }
    const countB = Object.keys(storedB.entries).length
    assert.equal(countB, 400, `expected key-based merge of 197 pre-existing + 382 legacy = 400 entries, got ${countB}`)
    // Overlapping key where legacy is newer MUST keep legacy entry.
    assert.equal(storedB.entries[`wl:${dateStr}:s:sess-overlap-0`].title, 'legacy-0')
    // Overlapping key where pre-existing history is newer MUST keep newer history entry.
    assert.equal(storedB.entries[`wl:${dateStr}:s:sess-overlap-100`].title, 'history-100')
    // Legacy-only entries MUST all be preserved.
    assert.ok(storedB.entries[`wl:${dateStr}:s:sess-legacy-only-0`])
    assert.ok(storedB.entries[`wl:${dateStr}:s:sess-legacy-only-202`])
    // Source file stays untouched.
    assert.equal(readFileSync(storagePath, 'utf8'), storageJson)
    await workerB.deactivate()
  } finally {
    workerModule.__setStartupBootInTestsForTests(false)
    workerModule.__setLegacyDataDirForTests(undefined)
    rmSync(tmpLegacyDir, { recursive: true, force: true })
  }
})

test('legacy v2 migration keeps migratedFromLegacyV1=false when worklog persist fails mid-way, and succeeds on retry', async () => {
  const now = Date.now()
  const tmpLegacyDir = mkdtempSync(path.join(tmpdir(), 'board-pro-v2-fail-'))
  try {
    const legacyStorage = {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        migratedFromLegacyV1: true,
        records: {
          'sess-retry-1': {
            id: 'sess-retry-1',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: now - 5_000,
            lastReplyHash: 'h-r1',
            ackCursor: { turnAt: now - 5_000, replyHash: 'h-r1' },
            completedAt: now - 5_000,
            lastSeenAt: now - 5_000
          }
        }
      },
      'worklog-store-v1': {
        version: 1,
        entries: {
          'wl-retry-1': {
            id: 'wl-retry-1',
            sessionId: 'sess-retry-1',
            kind: 'session',
            source: 'completed',
            date: '2026-12-12',
            at: now - 5_000,
            title: '重试恢复验证',
            workspace: 'demo',
            project: 'acme',
            agent: 'claude',
            summary: 'ok'
          }
        }
      }
    }
    writeFileSync(path.join(tmpLegacyDir, 'storage.json'), JSON.stringify(legacyStorage), 'utf8')

    const sessionsRef: { list: LiveSession[] } = { list: [] }
    workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
    workerModule.__setLegacyDataDirForTests(tmpLegacyDir)

    let failWorklogWrites = true
    const writtenStore: Record<string, unknown> = {}
    const host = mockHost({
      results: {
        'storage.set': (params: unknown) => {
          const p = params as { key: string; value: unknown }
          if (failWorklogWrites && p.key === 'worklog-store-v1') {
            throw hostError('internal', 'simulated worklog write failure')
          }
          writtenStore[p.key] = p.value
          return { ok: true }
        }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    // Mid-way worklog write failed -> legacy-migration-v3-done MUST NOT be set to true!
    const readWritten = (k: string): unknown => writtenStore[k]
    assert.notEqual(readWritten('legacy-migration-v3-done'), true)
    assert.equal(readWritten('worklog-store-v1'), undefined)

    // Restore storage.set and retry refresh -> migration MUST complete and then set legacy-migration-v3-done=true.
    failWorklogWrites = false
    await worker.request('board.get', { refresh: true })
    const afterRetryLedger = readWritten('triage-ledger-v3') as {
      sessionIntents?: Record<string, unknown>
    }
    const afterRetryWorklog = readWritten('worklog-store-v1') as { entries?: Record<string, unknown> }
    assert.equal(readWritten('legacy-migration-v3-done'), true)
    assert.ok(afterRetryLedger?.sessionIntents?.['sess-retry-1'])
    assert.ok(afterRetryWorklog?.entries?.['wl-retry-1'])
    await worker.deactivate()
  } finally {
    workerModule.__setLegacyDataDirForTests(undefined)
    rmSync(tmpLegacyDir, { recursive: true, force: true })
  }
})

test('card.open triggers Find-in-chat locate ONLY for historical turn snapshot cards and degrades gracefully with copy fallback', async () => {
  const completedAt2220 = new Date(2026, 11, 12, 22, 20, 0).getTime()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-echo-home',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-3',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'tab-home:pane-1',
        title: 'Home',
        prompt: '如果不关闭代理客户端，它不是直连吗？客户端还会有这个问题吗',
        lastAssistantMessage: '会的——即使切到 direct 模式，虚拟网卡和 Fake-IP 依然生效。',
        updatedAt: completedAt2220 + 18 * 60_000,
        isBotChat: true,
        isHomeChat: true,
        botName: 'Echo'
      }
    ]
  }

  const locateCalls: { query: string; chatHint?: string }[] = []
  let transcriptCalls = 0
  let nextLocateResult: {
    ok: boolean
    matched: boolean
    reason?: 'permission_denied' | 'find_bar_not_opened' | 'no_results'
    matchText?: string
  } = { ok: true, matched: true, matchText: '1/1' }

  const cli = makeMockCli(sessionsRef)
  cli.readSessionTranscript = async () => {
    transcriptCalls += 1
    return [
      {
        role: 'user',
        text: '帮我查一下\n为什么同一服务被分流到不同地区导致谷歌授权一直转圈登录不上？'
      },
      {
        role: 'assistant',
        text: '先给结论：不是节点分流异常，而是客户端与边缘网关双层虚拟地址冲突。'
      },
      {
        role: 'user',
        text: '如果不关闭代理客户端，它不是直连吗？客户端还会有这个问题吗'
      },
      {
        role: 'assistant',
        text: '会的——即使切到 direct 模式，虚拟网卡和 Fake-IP 依然生效。'
      }
    ]
  }
  cli.locateTurnInActiveChat = async (opts) => {
    locateCalls.push({ query: opts.query, chatHint: opts.chatHint })
    return nextLocateResult
  }

  workerModule.__setCliAdapterForTests(cli)
  const snapId = 'turn:bot-echo-home:fp-2220'
  const host = mockHost({
    storage: {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        records: {
          'bot-echo-home': {
            id: 'bot-echo-home',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: completedAt2220 + 18 * 60_000,
            lastReplyHash: 'hash-latest',
            reviewSinceAt: null,
            completedAt: completedAt2220 + 18 * 60_000,
            ackCursor: { lastSeenUpdatedAt: completedAt2220 + 18 * 60_000, lastSeenReplyHash: 'hash-latest' },
            lastSeenAt: completedAt2220 + 18 * 60_000
          }
        },
        turnSnapshots: {
          [snapId]: {
            id: snapId,
            sessionId: 'bot-echo-home',
            turnFingerprint: 'fp-2220',
            title: '排查同一服务被分流到不同地区',
            promptPreview: '帮我查一下 为什么同一服务被分流到不同地区…',
            replyPreview: '先给结论：不是节点分流异常，而是客户端与边缘网关双层虚拟地址冲突。',
            replyHash: 'hash-2220',
            completedAt: completedAt2220,
            workspace: 'Echo',
            repo: 'Bots',
            worktreeId: 'folder:bot-3',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'Echo'
          }
        }
      }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // 1. Opening the LIVE current-turn card MUST NOT trigger Find-in-chat locate or transcript lookup.
  const openLive = await worker.request('card.open', { id: 'bot-echo-home' })
  assert.equal(openLive.ok, true)
  assert.equal(openLive.locateFallback, undefined)
  assert.equal(locateCalls.length, 0)
  assert.equal(transcriptCalls, 0)

  // 2. Opening the historical turn snapshot card triggers Find-in-chat with a unique 15–30 char snippet
  //    AND returns locateSuccess metadata while deferring sidebar restore until after locate completes.
  const openEvents: string[] = []
  cli.openPluginPanel = async () => {
    openEvents.push('restore_sidebar')
    return { ok: true, pluginKey: 'local.board-pro' }
  }
  const origLocate = cli.locateTurnInActiveChat!
  cli.locateTurnInActiveChat = async (opts) => {
    openEvents.push('locate_start')
    await new Promise((r) => setTimeout(r, 25))
    const out = await origLocate(opts)
    openEvents.push('locate_end')
    return out
  }
  const openOld = await worker.request('card.open', { id: snapId })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(openOld.ok, true)
  assert.equal(openOld.locateFallback, undefined)
  assert.ok(openOld.locateSuccess, 'successful historical turn locate must return locateSuccess destination metadata')
  assert.equal(openOld.locateSuccess.sourceLabel, 'Echo')
  assert.equal(openOld.locateSuccess.completedAt, completedAt2220)
  const locateEndIdx = openEvents.indexOf('locate_end')
  const restoreIdx = openEvents.indexOf('restore_sidebar')
  assert.ok(
    restoreIdx === -1 || (locateEndIdx >= 0 && restoreIdx > locateEndIdx),
    `sidebar restore must never race ahead of locateTurnInActiveChat (events=${JSON.stringify(openEvents)})`
  )
  cli.locateTurnInActiveChat = origLocate
  assert.equal(locateCalls.length, 1)
  assert.equal(transcriptCalls, 1)
  const pickedLen = Array.from(locateCalls[0].query).length
  assert.ok(pickedLen >= 15 && pickedLen <= 30, `expected 15..30 char query, got "${locateCalls[0].query}"`)
  assert.equal(locateCalls[0].query.includes('\n'), false)

  // 3. Degradation paths: permission_denied / find_bar_not_opened / no_results all keep ok=true and return copyable fallback toast.
  for (const reason of ['permission_denied', 'find_bar_not_opened', 'no_results'] as const) {
    nextLocateResult = { ok: false, matched: false, reason }
    const degraded = await worker.request('card.open', { id: snapId })
    assert.equal(degraded.ok, true)
    assert.ok(degraded.locateFallback, `expected locateFallback for reason=${reason}`)
    assert.equal(degraded.locateFallback.reason, reason)
    assert.ok(degraded.locateFallback.message.startsWith('Past task from 22:20 — press ⌘F for "'))
    assert.equal(degraded.locateFallback.copyText, locateCalls[locateCalls.length - 1].query)
  }

  // 4. Non-bot worktree snapshot when chat tab wasn't focused MUST NOT call locateTurnInActiveChat (never type in wrong tab).
  const wtSnapId = 'turn:wt-chat-1:fp-old'
  const storeAfter = JSON.parse(JSON.stringify(host.data().storage['triage-store-v2']))
  storeAfter.turnSnapshots = {
    ...(storeAfter.turnSnapshots || {}),
    [wtSnapId]: {
      id: wtSnapId,
      sessionId: 'wt-chat-1',
      turnFingerprint: 'fp-old',
      title: '旧工作区回合',
      promptPreview: '请帮我把订单导出接口的分页游标逻辑重构一下并补齐单测',
      replyPreview: '已完成分页游标重构。',
      replyHash: 'hash-wt-old',
      completedAt: completedAt2220,
      workspace: 'backend',
      repo: 'shop',
      worktreeId: 'wt-backend',
      agent: 'claude'
    }
  }
  await worker.deactivate()

  const cli2 = makeMockCli({ list: [] })
  const locateCalls2: string[] = []
  cli2.focusNativeChatTab = async () => ({ ok: false, error: '未找到标签' })
  cli2.locateTurnInActiveChat = async (opts) => {
    locateCalls2.push(opts.query)
    return { ok: true, matched: true }
  }
  workerModule.__setCliAdapterForTests(cli2)
  const host2 = mockHost({
    storage: { 'triage-store-v2': storeAfter },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'wt-backend', kind: 'worktree', name: 'backend', project: 'shop', path: '/tmp/b', branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  const unfocusedRes = await worker2.request('card.open', { id: wtSnapId })
  assert.equal(unfocusedRes.ok, true)
  assert.equal(locateCalls2.length, 0, 'must NOT trigger hotkey/typing when target chat tab was not focused')
  assert.equal(unfocusedRes.locateFallback?.reason, 'chat_not_focused')
  assert.ok(unfocusedRes.locateFallback?.message.startsWith('Past task from 22:20 — press ⌘F for "'))
  assert.ok((unfocusedRes.locateFallback?.copyText || '').length >= 15)
  assert.deepEqual(worker2.refusals, [])
  await worker2.deactivate()
})

test('rapid card switching aborts in-flight locateTurnInActiveChat and skips stale locate after slow transcript read', async () => {
  const completedAt = new Date(2026, 11, 16, 22, 10, 0, 0).getTime()
  const snapA = 'turn:bot-echo-home:fp-a'
  const snapB = 'turn:bot-echo-home:fp-b'
  const sessionsRef = {
    list: [
      {
        id: 'bot-echo-home',
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'folder:bot-3',
        workspace: 'Echo',
        repo: 'Bots',
        paneKey: 'bot:Echo:bot-echo-home',
        title: 'Echo 最新回合',
        lastAssistantMessage: '最新回复',
        updatedAt: completedAt + 60_000,
        isBotChat: true,
        isHomeChat: true,
        botName: 'Echo'
      }
    ]
  }

  const cli = makeMockCli(sessionsRef)
  const locateSignals: Array<{ query: string; signal?: AbortSignal }> = []
  const firstLocateRelease: { fn?: () => void } = {}
  let firstLocateStarted = false
  let firstLocateAbortedInside = false

  cli.locateTurnInActiveChat = async (opts) => {
    locateSignals.push({ query: opts.query, signal: opts.signal })
    if (locateSignals.length === 1) {
      firstLocateStarted = true
      await new Promise<void>((resolve) => {
        firstLocateRelease.fn = resolve
        opts.signal?.addEventListener(
          'abort',
          () => {
            firstLocateAbortedInside = true
            resolve()
          },
          { once: true }
        )
      })
      return { ok: false, matched: false, reason: 'aborted' }
    }
    return { ok: true, matched: true, findBarClosed: true, closeMethod: 'close_button' }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    storage: {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        records: {
          'bot-echo-home': {
            id: 'bot-echo-home',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: completedAt + 60_000,
            lastReplyHash: 'hash-latest',
            reviewSinceAt: null,
            completedAt: completedAt + 60_000,
            ackCursor: { lastSeenUpdatedAt: completedAt + 60_000, lastSeenReplyHash: 'hash-latest' },
            lastSeenAt: completedAt + 60_000
          }
        },
        turnSnapshots: {
          [snapA]: {
            id: snapA,
            sessionId: 'bot-echo-home',
            turnFingerprint: 'fp-a',
            title: '历史任务甲',
            promptPreview: '请帮我排查第一个历史回合里的缓存雪崩问题',
            replyPreview: '已定位缓存雪崩原因。',
            replyHash: 'hash-a',
            completedAt,
            workspace: 'Echo',
            repo: 'Bots',
            worktreeId: 'folder:bot-3',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'Echo'
          },
          [snapB]: {
            id: snapB,
            sessionId: 'bot-echo-home',
            turnFingerprint: 'fp-b',
            title: '历史任务乙',
            promptPreview: '请帮我核对第二个历史回合里的接口限流配置',
            replyPreview: '已确认限流阈值。',
            replyHash: 'hash-b',
            completedAt: completedAt + 30_000,
            workspace: 'Echo',
            repo: 'Bots',
            worktreeId: 'folder:bot-3',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'Echo'
          }
        }
      }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // 1. Start opening snapshot A; while A is in-flight inside locateTurnInActiveChat, click snapshot B.
  const openAPromise = worker.request('card.open', { id: snapA })
  for (let i = 0; i < 20 && !firstLocateStarted; i += 1) {
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.equal(firstLocateStarted, true)

  const openBRes = await worker.request('card.open', { id: snapB })
  firstLocateRelease.fn?.()
  const openARes = await openAPromise

  assert.equal(firstLocateAbortedInside, true, 'clicking card B must immediately abort card A locate signal')
  assert.equal(locateSignals[0]?.signal?.aborted, true)
  assert.equal(locateSignals[1]?.signal?.aborted, false)
  assert.equal(openARes.ok, true)
  assert.equal(openARes.locateFallback, undefined, 'aborted stale card open must not emit locateFallback toast')
  assert.equal(openBRes.ok, true)
  assert.equal(openBRes.locateFallback, undefined)

  // 2. If user switches to live card while transcript lookup for snapshot A is still pending, never call locateTurnInActiveChat.
  const transcriptRelease: { fn?: () => void } = {}
  let transcriptStarted = false
  cli.readSessionTranscript = async () => {
    transcriptStarted = true
    await new Promise<void>((resolve) => {
      transcriptRelease.fn = resolve
    })
    return [{ role: 'user', text: '请帮我排查第一个历史回合里的缓存雪崩问题' }]
  }
  const callsBeforeSlowTranscript = locateSignals.length
  const staleOpenPromise = worker.request('card.open', { id: snapA })
  for (let i = 0; i < 20 && !transcriptStarted; i += 1) {
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.equal(transcriptStarted, true)
  const openLiveRes = await worker.request('card.open', { id: 'bot-echo-home' })
  transcriptRelease.fn?.()
  const staleOpenRes = await staleOpenPromise

  assert.equal(openLiveRes.ok, true)
  assert.equal(staleOpenRes.ok, true)
  assert.equal(staleOpenRes.locateFallback, undefined)
  assert.equal(
    locateSignals.length,
    callsBeforeSlowTranscript,
    'must not invoke locateTurnInActiveChat once a newer card.open superseded the slow transcript read'
  )

  await worker.deactivate()
})

test('startup one-time cleanup purges existing non-owner turn snapshots, logs removed count, and does not repeat on second boot', async () => {
  const now = 1_797_090_000_000
  const ownerSnapId = 'turn:echo-home:p:34:1vd8fg3'
  const workerEscSnapId = 'turn:demo-coord-1:p:62:1xne982'
  const autoSnapId = 'turn:demo-auto-1:a:160:1atkyck'

  let hintsCalls = 0
  const cli = makeMockCli({ list: [] })
  cli.inspectNonOwnerSnapshotHints = async () => {
    hintsCalls += 1
    return {
      automationSessionIds: ['demo-auto-1'],
      nonOwnerPromptsBySession: {}
    }
  }
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setStartupBootInTestsForTests(true)

  const host = mockHost({
    storage: {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        migratedFromLegacyV1: true,
        records: {},
        turnSnapshots: {
          [ownerSnapId]: {
            id: ownerSnapId,
            sessionId: 'echo-home',
            turnFingerprint: 'p:34:1vd8fg3',
            title: '关闭开关后是否仍受影响',
            promptPreview: '如果不关闭开关，它不是已经生效了吗？我的配置还会有这个问题吗',
            replyPreview: '会的，即使切到备用模式依然会冲突。',
            replyHash: 'hash-owner',
            completedAt: now - 60_000,
            workspace: 'Echo',
            repo: 'Bots',
            worktreeId: 'folder:echo',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'Echo'
          },
          [workerEscSnapId]: {
            id: workerEscSnapId,
            sessionId: 'demo-coord-1',
            turnFingerprint: 'p:62:1xne982',
            title: 'Worker stopped without …',
            promptPreview: 'Worker stopped without reporting Worker structworker',
            replyPreview: '示例问题查清楚了。',
            replyHash: 'hash-esc',
            completedAt: now - 120_000,
            workspace: 'Atlas',
            repo: 'Bots',
            worktreeId: 'folder:atlas',
            agent: 'claude',
            isBotChat: true,
            botName: 'Atlas'
          },
          [autoSnapId]: {
            id: autoSnapId,
            sessionId: 'demo-auto-1',
            turnFingerprint: 'a:160:1atkyck',
            title: 'Nova',
            replyPreview: '每日服务健康巡检异常报告',
            replyHash: 'hash-auto',
            completedAt: now - 180_000,
            workspace: 'Nova',
            repo: 'Bots',
            worktreeId: 'folder:nova',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'Nova'
          }
        }
      }
    }
  })

  try {
    const worker = await mountWorker(workerModule, { host })
    await new Promise((r) => setTimeout(r, 80))

    const rawLedgerV3 = host.data().storage['triage-ledger-v3']
    const rawTurnsV3 = host.data().storage['turn-history-v3'] as {
      version: number
      turns: Array<{ id: string }>
    }
    assert.equal(host.data().storage['turn-history-v3-non-owner-cleaned'], true)
    assert.deepEqual(
      rawTurnsV3.turns.map((tr) => tr.id),
      [ownerSnapId]
    )
    assert.equal(hintsCalls, 1)
    assert.ok(
      worker.logs.some((line) => line.includes('[turn-snapshot-cleanup] startup cleanup removed 2 non-owner turn snapshot(s)')),
      `expected cleanup count log, got: ${JSON.stringify(worker.logs)}`
    )
    await worker.deactivate()

    // Second startup with already-cleaned Storage v3 must be a no-op (does not re-run DB hints query or re-log).
    const host2 = mockHost({
      storage: {
        'triage-ledger-v3': JSON.parse(JSON.stringify(rawLedgerV3)),
        'turn-history-v3': JSON.parse(JSON.stringify(rawTurnsV3)),
        'turn-history-v3-non-owner-cleaned': true
      }
    })
    const worker2 = await mountWorker(workerModule, { host: host2 })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(hintsCalls, 1)
    assert.equal(worker2.logs.some((line) => line.includes('[turn-snapshot-cleanup]')), false)
    await worker2.deactivate()
  } finally {
    workerModule.__setStartupBootInTestsForTests(false)
  }
})

test('autoTitleEnabled defaults to ON, an explicit OFF is respected, and manual title.retitle still works', async () => {
  const now = Date.now()
  let generatorCalls = 0
  let renamedTo: string | null = null
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'optin-title-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'demo',
        repo: 'acme-app',
        paneKey: 'p-1',
        title: '1211 | 探索 | 排查缓存失效',
        prompt: '帮我排查并修复订单列表缓存失效导致的数据延迟',
        lastAssistantMessage: '已定位缓存失效键并修复。',
        updatedAt: now
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readSessionTranscript() {
      return [
        { role: 'user', text: '帮我排查并修复订单列表缓存失效导致的数据延迟' },
        { role: 'assistant', text: '已定位缓存失效键并修复。' }
      ]
    },
    async renameSessionTitle(_s, title) {
      renamedTo = title
      return true
    }
  })
  workerModule.__setAutoTitleInTestsForTests(true)
  workerModule.__setTitleGeneratorForTests(async () => {
    generatorCalls += 1
    return '修复订单列表缓存失效延迟'
  })

  try {
    // Explicit opt-OUT (`autoTitleEnabled: false`) MUST be respected: no background titling is queued.
    const offHost = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: false } })
    const offWorker = await mountWorker(workerModule, { host: offHost })
    await offWorker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(generatorCalls, 0)
    assert.equal(renamedTo, null)

    // Manual trigger (`title.retitle` / `retitle-active`) MUST still work when background auto-titling is off.
    const manual = await offWorker.request('title.retitle', { sessionId: 'optin-title-1', force: true })
    assert.equal(manual.ok, true)
    assert.equal(generatorCalls, 1)
    assert.equal(renamedTo, '修复订单列表缓存失效延迟')

    assert.deepEqual(offWorker.refusals, [])
    await offWorker.deactivate()

    // Default settings (autoTitleEnabled never touched) MUST now enable background auto-titling on poll.
    generatorCalls = 0
    renamedTo = null
    sessionsRef.list = [{ ...sessionsRef.list[0], id: 'optin-title-2', title: '1211 | 探索 | 排查连接池泄漏' }]
    const defaultHost = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
    const defaultWorker = await mountWorker(workerModule, { host: defaultHost })
    await defaultWorker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(generatorCalls, 1)
    assert.equal(renamedTo, '修复订单列表缓存失效延迟')
    assert.deepEqual(defaultWorker.refusals, [])
    await defaultWorker.deactivate()

    // Explicit `autoTitleEnabled: true` keeps working too.
    generatorCalls = 0
    renamedTo = null
    sessionsRef.list = [{ ...sessionsRef.list[0], id: 'optin-title-3', title: '1211 | 探索 | 排查线程池耗尽' }]
    const onHost = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
    const onWorker = await mountWorker(workerModule, { host: onHost })
    await onWorker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(generatorCalls, 1)
    assert.deepEqual(onWorker.refusals, [])
    await onWorker.deactivate()
  } finally {
    workerModule.__setAutoTitleInTestsForTests(false)
    workerModule.__setTitleGeneratorForTests(null)
  }
})

test('AI titling follows the titled conversation\'s own Agent + model by default and degrades safely', async () => {
  const now = Date.now()
  const mkSession = (id: string, agent: string): LiveSession => ({
    id,
    kind: 'chat',
    agent,
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: 'demo',
    repo: 'acme-app',
    paneKey: `p-${id}`,
    title: '1211 | 探索 | 排查缓存失效',
    prompt: '帮我排查并修复订单列表缓存失效导致的数据延迟',
    lastAssistantMessage: '已定位缓存失效键并修复。',
    updatedAt: now
  })
  const sessionsRef: { list: LiveSession[] } = {
    list: [mkSession('follow-claude', 'claude'), mkSession('follow-omp', 'omp'), mkSession('follow-term', 'claude')]
  }
  const launchInfoById: Record<string, unknown> = {
    'follow-claude': { provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
    'follow-omp': { provider: 'omp', model: 'demo/model-x' }
    // 'follow-term' intentionally has no record (terminal / never launched) → degrade
  }
  const seenRoutes: Record<string, unknown> = {}
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readSessionTranscript() {
      return [
        { role: 'user', text: '帮我排查并修复订单列表缓存失效导致的数据延迟' },
        { role: 'assistant', text: '已定位缓存失效键并修复。' }
      ]
    },
    async readSessionLaunchInfo(id) {
      if (id === 'follow-throws') throw new Error('db locked')
      return (launchInfoById[id] as never) ?? null
    },
    async renameSessionTitle() {
      return true
    }
  })
  let currentId = ''
  workerModule.__setTitleGeneratorForTests(async (_ctx, cfg) => {
    seenRoutes[currentId] = cfg.followRoute ?? null
    return '修复订单列表缓存失效延迟'
  })

  try {
    const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })

    for (const id of ['follow-claude', 'follow-omp', 'follow-term']) {
      currentId = id
      const res = await worker.request('title.retitle', { sessionId: id, force: true })
      assert.equal(res.ok, true)
    }
    // Follows the conversation's own agent + model.
    assert.deepEqual(seenRoutes['follow-claude'], { agent: 'claude', model: 'claude-sonnet-5-5' })
    // Unsupported agent / no launch record → no route → generator falls back to the existing default chain.
    assert.equal(seenRoutes['follow-omp'], null)
    assert.equal(seenRoutes['follow-term'], null)

    // A thrown launch-info lookup must never break titling.
    sessionsRef.list = [mkSession('follow-throws', 'claude')]
    await worker.request('board.get', { refresh: true })
    currentId = 'follow-throws'
    const thrown = await worker.request('title.retitle', { sessionId: 'follow-throws', force: true })
    assert.equal(thrown.ok, true)
    assert.equal(seenRoutes['follow-throws'], null)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()

    // Explicit titleProvider / titleModel overrides following: the route is not even resolved.
    for (const settings of [{ titleProvider: 'codex' }, { titleModel: 'haiku' }] as Record<string, string>[]) {
      sessionsRef.list = [mkSession('follow-claude', 'claude')]
      delete seenRoutes['follow-claude']
      currentId = 'follow-claude'
      const overrideHost = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: false, ...settings } })
      const overrideWorker = await mountWorker(workerModule, { host: overrideHost })
      await overrideWorker.request('board.get', { refresh: true })
      const res = await overrideWorker.request('title.retitle', { sessionId: 'follow-claude', force: true })
      assert.equal(res.ok, true)
      assert.equal(seenRoutes['follow-claude'], null)
      await overrideWorker.deactivate()
    }
  } finally {
    workerModule.__setTitleGeneratorForTests(null)
  }
})

test('card.open suppresses success workspace toast, prevents stale poll or slow prior click from bouncing focus, and keeps working parent grouping stable', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'parent-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        activeChildCount: 2,
        worktreeId: 'folder:bot',
        workspace: 'BotCoord',
        repo: 'Bots',
        paneKey: 'p-coord',
        isBotChat: true,
        botName: 'BotCoord',
        title: '主协调任务',
        lastAssistantMessage: '',
        updatedAt: now - 30_000
      },
      {
        id: 'child-a',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        hasLiveParent: true,
        parentSessionId: 'parent-1',
        parentSessionTitle: 'BotCoord',
        worktreeId: 'wt-a',
        workspace: 'worker-a',
        repo: 'board-pro',
        paneKey: 'p-a',
        title: '子任务 A',
        lastAssistantMessage: '',
        updatedAt: now - 10_000
      },
      {
        id: 'child-b',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        hasLiveParent: true,
        parentSessionId: 'parent-1',
        parentSessionTitle: 'BotCoord',
        worktreeId: 'wt-b',
        workspace: 'worker-b',
        repo: 'board-pro',
        paneKey: 'p-b',
        title: '子任务 B',
        lastAssistantMessage: '',
        updatedAt: now - 5_000
      }
    ]
  }

  const slowTabGateA: { release: (() => void) | null } = { release: null }
  const cli = makeMockCli(sessionsRef, { list: [] }, () => ({
    activeDockWorkers: [
      { sourceSessionId: 'parent-1', childSessionId: 'child-a', dispatchId: 'ctx_child_a', state: 'running', changedAt: now - 10_000 },
      { sourceSessionId: 'parent-1', childSessionId: 'child-b', dispatchId: 'ctx_child_b', state: 'running', changedAt: now - 5_000 }
    ]
  }))
  cli.focusNativeChatTab = async (title) => {
    if (title === '子任务 A') {
      await new Promise<void>((resolve) => {
        slowTabGateA.release = resolve
      })
      return { ok: false, error: 'element is stale' }
    }
    return { ok: false, error: 'element is stale' }
  }
  workerModule.__setCliAdapterForTests(cli)

  let hostFocusedWs = { workspaceId: 'wt-a', branch: 'a', displayName: 'worker-a', terminals: [] as { id: string; title?: string }[] }
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': () => hostFocusedWs,
      'workspace.list': {
        workspaces: [
          { id: 'folder:bot', kind: 'folder', name: 'BotCoord', project: 'Bots', path: '/tmp/bot', hostId: 'local' },
          { id: 'wt-a', kind: 'worktree', name: 'worker-a', project: 'board-pro', path: '/tmp/a', branch: 'a', hostId: 'local' },
          { id: 'wt-b', kind: 'worktree', name: 'worker-b', project: 'board-pro', path: '/tmp/b', branch: 'b', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.focusedSessionId, null)

  // 1. Start slow card.open(child-a), then immediately click card.open(child-b) before A finishes.
  const openAPromise = worker.request('card.open', { id: 'child-a' })
  await new Promise((r) => setTimeout(r, 15))
  const openBRes = await worker.request('card.open', { id: 'child-b' })
  assert.equal(openBRes.ok, true)
  // Success must NOT return any "已切到工作区…" toast message.
  assert.equal(openBRes.message, undefined)
  assert.equal(openBRes.snapshot?.focusedSessionId, 'child-b')

  // 2. Now the slow prior click A finally resolves: it MUST NOT overwrite focus back to child-a!
  slowTabGateA.release?.()
  const openARes = await openAPromise
  assert.equal(openARes.ok, true)
  assert.equal(openARes.message, undefined)
  const snapAfterStaleA = await worker.request('board.get', {})
  assert.equal(snapAfterStaleA.focusedSessionId, 'child-b')

  // 3. Even while Orca's workspace.readContext still lags on old wt-a during an in-flight switch to child-b,
  // a refresh poll MUST NOT bounce focus back to child-a, and parent grouping stays unchanged.
  const holdBGate: { release: (() => void) | null } = { release: null }
  cli.focusNativeChatTab = async () => {
    await new Promise<void>((resolve) => {
      holdBGate.release = resolve
    })
    return { ok: false, error: 'stale' }
  }
  hostFocusedWs = { workspaceId: 'wt-a', branch: 'a', displayName: 'worker-a', terminals: [] }
  const openB2Promise = worker.request('card.open', { id: 'child-b' })
  await new Promise((r) => setTimeout(r, 15))
  const pollDuringOpen = await worker.request('board.get', { refresh: true })
  assert.equal(pollDuringOpen.focusedSessionId, 'child-b')
  assert.equal(pollDuringOpen.cards.find((c) => c.id === 'child-a')?.parentSessionId, 'parent-1')
  assert.equal(pollDuringOpen.cards.find((c) => c.id === 'child-b')?.parentSessionId, 'parent-1')

  holdBGate.release?.()
  await openB2Promise

  // 4. Failed open (missing session) returns concise error message.
  const missingRes = await worker.request('card.open', { id: 'non-existent-id' })
  assert.equal(missingRes.ok, false)
  assert.ok(Boolean(missingRes.message))

  await worker.deactivate()
})

test('new blank chat / workspace-less screen never falsely binds focusedSessionId and keeps review cards jumpable', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'rev-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-alpha',
        workspace: 'Alpha',
        repo: 'repo-a',
        paneKey: 'p-1',
        title: '待审修复任务',
        lastAssistantMessage: '已完成修改，请审阅。',
        updatedAt: now - 3_000
      }
    ]
  }
  const focusedTabCalls: string[] = []
  const cli = makeMockCli(sessionsRef)
  cli.focusNativeChatTab = async (title) => {
    focusedTabCalls.push(title)
    return { ok: true }
  }
  workerModule.__setCliAdapterForTests(cli)

  let hostCtx: { workspaceId: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null = {
    workspaceId: 'wt-alpha',
    branch: 'main',
    displayName: 'Alpha',
    terminals: [{ id: 'term-existing', title: 'zsh' }]
  }

  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      'board-view-cache-v1': {
        cards: [],
        archivedCards: [],
        workspaces: [],
        focusedWorkspace: 'Alpha',
        focusedWorkspaceId: 'wt-alpha',
        focusedSessionId: 'rev-1',
        recentArrivals: null,
        settings: {
          workspaceScope: 'all',
          defaultDensity: 'standard',
          defaultSnoozeMode: 'until_new_reply',
          showLastReply: true,
          notifyOnReviewReady: false,
          hiddenWorkspaces: []
        },
        counts: { review: 0, needsDecision: 0, working: 0, snoozed: 0, done: 0 },
        revision: 0,
        refreshedAt: now - 60_000,
        error: null
      }
    },
    results: {
      'workspace.readContext': () => hostCtx,
      'workspace.list': {
        workspaces: [
          { id: 'wt-alpha', kind: 'worktree', name: 'Alpha', project: 'repo-a', path: '/tmp/a', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })

  // 1. Cold boot from persisted view cache strips stale focusedSessionId.
  const cachedSnap = await worker.request('board.get', {})
  assert.equal(cachedSnap.focusedSessionId, null)

  // 2. Live refresh while user is on a blank new chat inside Alpha (which has 1 existing review card)
  //    MUST NOT guess focusedSessionId = 'rev-1'.
  const liveSnap = await worker.request('board.get', { refresh: true })
  assert.equal(liveSnap.focusedWorkspaceId, 'wt-alpha')
  assert.equal(liveSnap.focusedSessionId, null)

  // 3. Explicit click on the review card focuses it cleanly without intrusive toast.
  const open1 = await worker.request('card.open', { id: 'rev-1' })
  assert.equal(open1.ok, true)
  assert.equal(open1.message, undefined)
  assert.equal(open1.snapshot?.focusedSessionId, 'rev-1')
  assert.deepEqual(focusedTabCalls, ['待审修复任务'])

  // 4. User opens a global blank screen (workspace.changed with context: null) -> stale focusedSessionId MUST clear.
  hostCtx = null
  await worker.emit('workspace.changed', { context: null })
  const afterBlankGlobal = await worker.request('board.get', {})
  assert.equal(afterBlankGlobal.focusedWorkspace, null)
  assert.equal(afterBlankGlobal.focusedWorkspaceId, null)
  assert.equal(afterBlankGlobal.focusedSessionId, null)

  // 5. Re-open rev-1, then user opens a brand-new blank terminal tab in the SAME workspace -> focusedSessionId MUST clear.
  hostCtx = {
    workspaceId: 'wt-alpha',
    branch: 'main',
    displayName: 'Alpha',
    terminals: [{ id: 'term-existing', title: 'zsh' }]
  }
  const open2 = await worker.request('card.open', { id: 'rev-1' })
  assert.equal(open2.snapshot?.focusedSessionId, 'rev-1')
  await worker.request('board.get', { refresh: true }) // seeds existing terminal set for wt-alpha
  assert.equal((await worker.request('board.get', {})).focusedSessionId, 'rev-1')

  hostCtx = {
    workspaceId: 'wt-alpha',
    branch: 'main',
    displayName: 'Alpha',
    terminals: [
      { id: 'term-existing', title: 'zsh' },
      { id: 'term-brand-new-blank', title: 'zsh' }
    ]
  }
  await worker.emit('workspace.changed', { context: hostCtx })
  const afterNewTerm = await worker.request('board.get', {})
  assert.equal(afterNewTerm.focusedSessionId, null)

  // 6. Re-open rev-1, then simulate user opening a blank native chat tab in the SAME workspace (zero Orca events):
  //    clicking card.open('rev-1') again still actively re-focuses the target chat tab with zero toast.
  const open3 = await worker.request('card.open', { id: 'rev-1' })
  assert.equal(open3.ok, true)
  assert.equal(open3.message, undefined)
  assert.equal(open3.snapshot?.focusedSessionId, 'rev-1')

  const open4 = await worker.request('card.open', { id: 'rev-1' })
  assert.equal(open4.ok, true)
  assert.equal(open4.message, undefined)
  assert.equal(focusedTabCalls.length, 4)

  await worker.deactivate()
})

test('Bot card.open resists null workspace.changed & routine null polls, and AX probe requires 2 consecutive null frames before clearing focus', async () => {
  const botSession: LiveSession = {
    id: 'bot-growth-1',
    kind: 'chat',
    agent: 'antigravity',
    workspace: 'GrowthBot',
    worktreeId: 'bot:GrowthBot',
    repo: 'Bots',
    paneKey: 'pane-bot-1',
    isBotChat: true,
    botName: 'GrowthBot',
    title: '季度增长周报与长尾词扩展分析',
    prompt: 'Google OAuth default-on and deploy/launch guardrails ready',
    lastAssistantMessage: '两项任务已全部完成，实测通过并结单。',
    rawState: 'done',
    updatedAt: 1_797_110_000_000,
    activeChildCount: 0,
    hasLiveParent: false
  }
  const repoSession: LiveSession = {
    id: 'repo-perf-2',
    kind: 'chat',
    agent: 'antigravity',
    workspace: 'feat-perf',
    worktreeId: 'wt-feat-perf',
    repo: 'board-pro',
    paneKey: 'pane-repo-2',
    title: '大列表虚拟滚动改造',
    prompt: '排查虚拟列表滚动跳动',
    lastAssistantMessage: '已定位并修复虚拟列表滚动锚点。',
    rawState: 'done',
    updatedAt: 1_797_109_000_000,
    activeChildCount: 0,
    hasLiveParent: false
  }

  let hostCtx: { workspaceId: string; branch: string; displayName: string; terminals: { id: string; title?: string }[] } | null = null
  let probeMode: 'bot' | 'blank' = 'bot'
  let releaseNativeFocus!: () => void
  let nativeFocusStarted!: () => void
  const nativeFocusStartedPromise = new Promise<void>((r) => {
    nativeFocusStarted = r
  })
  const nativeFocusGate = new Promise<void>((r) => {
    releaseNativeFocus = r
  })

  const stub: OrcaCliAdapter = {
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = [botSession, repoSession]
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
      }
    },
    async listNeedsYouItems() {
      return []
    },
    async answerNeedsYouItem() {
      return { ok: true }
    },
    async focusSession() {
      return { ok: true }
    },
    async focusBotChat() {
      return { ok: true }
    },
    async focusNativeChatTab() {
      nativeFocusStarted()
      await nativeFocusGate
      return { ok: true }
    },
    async sendReply() {
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    },
    async probeActiveChatTab() {
      if (probeMode === 'blank') {
        return { kind: 'blank' }
      }
      return {
        kind: 'chat_content',
        messagePrompts: ['Google OAuth default-on and deploy/launch guardrails ready'],
        transcriptText: '两项任务已全部完成，实测通过并结单。'
      }
    }
  }

  workerModule.__setCliAdapterForTests(stub)
  const host = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': () => hostCtx,
      'workspace.list': {
        workspaces: [
          { id: 'wt-feat-perf', kind: 'worktree', name: 'feat-perf', project: 'board-pro', path: '/tmp/feat-perf', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true, track: 'slow' })

  // 1. Click Bot review card -> focusedSessionId locks onto bot-growth-1
  const openBot = await worker.request('card.open', { id: 'bot-growth-1' })
  assert.equal(openBot.ok, true)
  assert.equal(openBot.snapshot?.focusedSessionId, 'bot-growth-1')

  // 2. Orca asynchronously emits `workspace.changed({ context: null })` for Bot view -> MUST NOT flicker to null!
  hostCtx = null
  await worker.emit('workspace.changed', { context: null })
  assert.equal((await worker.request('board.get', {})).focusedSessionId, 'bot-growth-1')

  // 3. Routine poll while on Bot view (`workspace.readContext` returns null) -> MUST stay sticky on bot-growth-1!
  const polled = await worker.request('board.get', { refresh: true })
  assert.equal(polled.focusedSessionId, 'bot-growth-1')

  // 4. Transient single blank AX probe during settle window MUST NOT drop `● 当前`!
  probeMode = 'blank'
  const syncDuringGrace = await worker.request('panel.syncActiveChat', { force: true })
  assert.equal(syncDuringGrace.focusedSessionId, 'bot-growth-1')

  // 5. Switch to repo card: while `focusNativeChatTab` is still in flight, a `workspace.changed` + blank AX probe
  //    MUST NOT race ahead and blank out `focusedSessionId`.
  hostCtx = { workspaceId: 'wt-feat-perf', branch: 'main', displayName: 'feat-perf', terminals: [] }
  const openRepoPromise = worker.request('card.open', { id: 'repo-perf-2' })
  await nativeFocusStartedPromise
  await worker.emit('workspace.changed', { context: hostCtx })
  const syncWhileInFlight = await worker.request('panel.syncActiveChat', { force: true })
  assert.equal(syncWhileInFlight.focusedSessionId, 'repo-perf-2')
  releaseNativeFocus()
  const openRepo = await openRepoPromise
  assert.equal(openRepo.ok, true)
  assert.equal(openRepo.snapshot?.focusedSessionId, 'repo-perf-2')

  // 6. Outside open-focus grace: switch focus via AX probe to bot-growth-1, then verify 1 transient blank probe
  //    keeps focus steady while 2 consecutive blank probes genuinely clear it to null.
  hostCtx = null
  await worker.emit('workspace.changed', { context: null })
  assert.equal((await worker.request('board.get', {})).focusedSessionId, null)

  probeMode = 'bot'
  const matched = await worker.request('panel.syncActiveChat', { force: true })
  assert.equal(matched.focusedSessionId, 'bot-growth-1')

  probeMode = 'blank'
  const blank1 = await worker.request('panel.syncActiveChat', { force: true })
  assert.equal(blank1.focusedSessionId, 'bot-growth-1', 'single transient blank AX probe must not blink badge off')

  const blank2 = await worker.request('panel.syncActiveChat', { force: true })
  assert.equal(blank2.focusedSessionId, null, 'two consecutive blank AX probes confirm user left chat')

  await worker.deactivate()
})

test('startup purges persisted legacy Tidy-up zombie records from storage on first refresh without harming valid sessions', async () => {
  const now = 1_797_280_000_000
  const longTidyTitle =
    'Tidy-up: tidy your memory using your chats since your last tidy-up. You have no tools in this run: everything you need is below, and Orca writes your files from your reply. - Keep MEMORY.md a short in'
  const legacyRecords: Record<string, unknown> = {
    'valid-session-1': {
      id: 'valid-session-1',
      bucket: 'review',
      lastRawState: 'done',
      lastUpdatedAt: now - 30_000,
      lastReplyHash: 'hash-valid-1',
      workingSinceAt: null,
      reviewSinceAt: now - 30_000,
      completedAt: null,
      archivedAt: null,
      ackCursor: null,
      snooze: null,
      completedTurnAt: null,
      completedReplyHash: null,
      pendingReplyAt: null,
      pendingBaseUpdatedAt: null,
      pendingBaseReplyHash: null,
      title: '正常待审任务',
      lastSeenAt: now - 30_000
    }
  }
  for (let i = 1; i <= 7; i += 1) {
    legacyRecords[`tidy-zombie-${i}`] = {
      id: `tidy-zombie-${i}`,
      bucket: 'working',
      lastRawState: 'working',
      lastUpdatedAt: now - i * 3600_000,
      lastReplyHash: '',
      workingSinceAt: now - i * 3600_000,
      reviewSinceAt: null,
      completedAt: null,
      archivedAt: null,
      ackCursor: null,
      snooze: null,
      completedTurnAt: null,
      completedReplyHash: null,
      pendingReplyAt: null,
      pendingBaseUpdatedAt: null,
      pendingBaseReplyHash: null,
      title: longTidyTitle,
      lastSeenAt: now - i * 3600_000
    }
  }

  const cli = makeMockCli({
    list: [
      {
        id: 'valid-session-1',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-valid',
        workspace: 'valid-ws',
        repo: 'demo-repo',
        paneKey: 'pane:valid-1',
        title: '正常待审任务',
        lastAssistantMessage: '已完成验证。',
        updatedAt: now - 30_000
      }
    ]
  })
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    storage: {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        records: legacyRecords
      } as never
    }
  })

  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('board.get', { refresh: true })
  assert.equal(snap.counts.working, 0)
  assert.equal(snap.counts.review, 1)

  const persistedV3 = host.data().storage['triage-ledger-v3'] as {
    sessionIntents?: Record<string, { customTitle?: string }>
  }
  assert.equal(
    Object.keys(persistedV3.sessionIntents ?? {}).some((k) => k.startsWith('tidy-zombie-')),
    false,
    'Storage v3 ledger must never contain Tidy-up zombie records'
  )
  await worker.deactivate()
})

test('card.open returns honest bilingual openWarning on multi-chat Bot or hidden tabNotFound without affecting single-chat repo workspaces', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'bot-hidden-chat',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-nova',
        workspace: 'Nova',
        repo: 'Bots',
        paneKey: '',
        isBotChat: true,
        botName: 'Nova',
        title: '后台多聊话题',
        lastAssistantMessage: '处理完成。',
        updatedAt: now - 10_000
      },
      {
        id: 'single-repo-chat',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-single-repo',
        workspace: 'single-repo',
        repo: 'demo-repo',
        paneKey: 'pane:single-repo',
        title: '普通单会话仓库',
        lastAssistantMessage: '代码已提交。',
        updatedAt: now - 5_000
      }
    ]
  }

  // 1. Chinese locale check
  const cliZh = makeMockCli(sessionsRef)
  cliZh.focusBotChat = async () => ({ ok: false, error: 'tab closed' })
  cliZh.focusNativeChatTab = async () => ({ ok: false, error: '未在当前窗口找到对应对话标签' })
  workerModule.__setCliAdapterForTests(cliZh)

  const hostZh = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'folder:bot-nova', kind: 'folder', name: 'Nova', project: 'Bots', path: '/tmp/nova', branch: null, hostId: 'local' },
          { id: 'wt-single-repo', kind: 'worktree', name: 'single-repo', project: 'demo-repo', path: '/tmp/repo', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const workerZh = await mountWorker(workerModule, { host: hostZh })
  await workerZh.request('board.get', { refresh: true })

  const botOpenZh = await workerZh.request('card.open', { id: 'bot-hidden-chat' })
  assert.equal(botOpenZh.ok, true)
  assert.equal(botOpenZh.message, undefined)
  assert.equal(workerZh.host.callsOf('workspace.open').length, 1)
  assert.equal(botOpenZh.openWarning, '未找到对应聊天标签，可能已在后台关闭或隐藏')
  assert.equal(/\b(?:toast|cli|worker)\.[a-zA-Z0-9_.]+\b/.test(botOpenZh.openWarning || ''), false)

  // Ordinary single-chat code repo workspace stays silent on success even if focusNativeChatTab returns tabNotFound.
  const repoOpenZh = await workerZh.request('card.open', { id: 'single-repo-chat' })
  assert.equal(repoOpenZh.ok, true)
  assert.equal(repoOpenZh.message, undefined)
  assert.equal(repoOpenZh.openWarning, undefined)
  await workerZh.deactivate()

  // 2. English locale check
  const cliEn = makeMockCli(sessionsRef)
  cliEn.focusBotChat = async () => ({ ok: false, error: 'tab closed' })
  cliEn.focusNativeChatTab = async () => ({ ok: false, error: 'Matching chat tab not found in current window' })
  workerModule.__setCliAdapterForTests(cliEn)

  const hostEn = mockHost({
    settings: { language: 'en', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'folder:bot-nova', kind: 'folder', name: 'Nova', project: 'Bots', path: '/tmp/nova', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const workerEn = await mountWorker(workerModule, { host: hostEn })
  await workerEn.request('board.get', { refresh: true })
  const botOpenEn = await workerEn.request('card.open', { id: 'bot-hidden-chat' })
  assert.equal(botOpenEn.ok, true)
  assert.equal(botOpenEn.openWarning, 'Chat tab not found — it may be closed or hidden in background')
  assert.equal(/\b(?:toast|cli|worker)\.[a-zA-Z0-9_.]+\b/.test(botOpenEn.openWarning || ''), false)
  await workerEn.deactivate()
})

test('card.open passes exact sessionId, paneKey, expectedState, and sameTitleIndex when opening a failed tab in a multi-tab workspace', async () => {
  const sameTitle = 'Read /Users/demo/.agent/skills/sample-mode/SKILL.md in full, includin...'
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'a9dd95b2-dd65-4caa-99af-b77ed40a77ee',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-demo-main',
        workspace: 'main',
        repo: 'demo-mobile',
        paneKey: 'structured-agent-session-a9dd95b2-dd65-4caa-99af-b77ed40a77ee:1111',
        title: sameTitle,
        activityTitle: sameTitle,
        lastAssistantMessage: '',
        updatedAt: 2_000
      },
      {
        id: 'e36a300d-5953-4e41-9651-3443a27d8993',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-demo-main',
        workspace: 'main',
        repo: 'demo-mobile',
        paneKey: 'structured-agent-session-e36a300d-5953-4e41-9651-3443a27d8993:0823',
        title: sameTitle,
        activityTitle: sameTitle,
        lastAssistantMessage: '继续推进第二阶段 UI 渲染层改造',
        interruption: {
          kind: 'failed',
          label: 'Failed',
          detail: 'Antigravity stopped while this response was in progress. You can continue in this conversation.'
        },
        updatedAt: 1_900
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    settings: { language: 'en', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'wt-demo-main',
            kind: 'worktree',
            name: 'main',
            project: 'demo-mobile',
            path: '/tmp/demo-mobile',
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  const openFailed = await worker.request('card.open', { id: 'e36a300d-5953-4e41-9651-3443a27d8993' })
  assert.equal(openFailed.ok, true)
  assert.deepEqual(cli.focusedTabs, [sameTitle])
  assert.deepEqual(cli.focusedTabOptions, [
    {
      initialDelayMs: 160,
      sessionId: 'e36a300d-5953-4e41-9651-3443a27d8993',
      paneKey: 'structured-agent-session-e36a300d-5953-4e41-9651-3443a27d8993:0823',
      expectedState: 'failed',
      sameTitleIndex: 1
    }
  ])

  const openRunning = await worker.request('card.open', { id: 'a9dd95b2-dd65-4caa-99af-b77ed40a77ee' })
  assert.equal(openRunning.ok, true)
  assert.deepEqual(cli.focusedTabOptions[1], {
    initialDelayMs: 160,
    sessionId: 'a9dd95b2-dd65-4caa-99af-b77ed40a77ee',
    paneKey: 'structured-agent-session-a9dd95b2-dd65-4caa-99af-b77ed40a77ee:1111',
    expectedState: 'working',
    sameTitleIndex: 0
  })

  await worker.deactivate()
})

test('board.search indexes historical utterances across all 4 buckets + archived with zero growth in triage-store-v2', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'sess-done-long',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'board-pro',
        repo: 'board-pro',
        paneKey: 'pane-1',
        title: '常规例行重构',
        prompt: '最后一句收尾确认',
        lastAssistantMessage: '已收尾完成',
        updatedAt: 10_000
      },
      {
        id: 'sess-arch-long',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'board-pro',
        repo: 'board-pro',
        paneKey: 'pane-2',
        title: '旧版本排查记录',
        prompt: '收尾完成',
        lastAssistantMessage: 'OK',
        updatedAt: 9_000
      },
      {
        id: 'sess-working',
        kind: 'chat',
        agent: 'claude',
        rawState: 'working',
        worktreeId: 'wt-2',
        workspace: 'other-ws',
        repo: 'other',
        paneKey: 'pane-3',
        title: '并行构建检查',
        prompt: '正在跑测试',
        lastAssistantMessage: '',
        updatedAt: 11_000
      }
    ]
  }
  const baseCli = makeMockCli(sessionsRef)
  let deltaCalls = 0
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async readOwnerUtterancesSince(afterRowId) {
      deltaCalls += 1
      if (afterRowId === 0) {
        return {
          maxRowId: 42,
          entries: [
            {
              sessionId: 'sess-done-long',
              utterance: {
                itemId: 'u-1',
                text: '第一轮讨论 256KiB 预算与模糊搜索架构 A',
                norm: '',
                observedAt: 1_000,
                sequence: 1
              }
            },
            {
              sessionId: 'sess-done-long',
              utterance: {
                itemId: 'u-2',
                text: '第三轮补充模糊搜索紧凑度阈值验证',
                norm: '',
                observedAt: 3_000,
                sequence: 3
              }
            },
            {
              sessionId: 'sess-arch-long',
              utterance: {
                itemId: 'u-3',
                text: '已归档会话里提到的模糊搜索原话',
                norm: '',
                observedAt: 2_000,
                sequence: 1
              }
            }
          ]
        }
      }
      return { maxRowId: afterRowId, entries: [] }
    }
  })

  const host = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: true }
  })
  const worker = await mountWorker(workerModule, { host })
  const snap0 = await worker.request('board.get', { refresh: true })
  await worker.request('card.archive', { id: 'sess-arch-long' })

  const beforeStoreRaw = JSON.stringify(host.data().storage['triage-store-v2'] ?? null)
  const beforeBytes = Buffer.byteLength(beforeStoreRaw, 'utf8')

  const res = await worker.request('board.search', { query: '模糊搜索', includeArchived: true })
  assert.equal(res.utteranceIndexReady, true)
  assert.equal(deltaCalls >= 1, true)
  assert.deepEqual(
    res.hits.map((h) => h.cardId),
    ['sess-done-long', 'sess-arch-long']
  )
  assert.equal(res.hits[0].utteranceHitCount, 2)
  assert.ok(res.hits[0].bestUtterance?.text.includes('模糊搜索'))
  assert.equal(res.hits[1].archived, true)

  const wsScoped = await worker.request('board.search', { query: '模糊搜索', workspace: 'other-ws', includeArchived: true })
  assert.equal(wsScoped.hits.length, 0)

  const emptyRes = await worker.request('board.search', { query: '   ' })
  assert.deepEqual(emptyRes.hits, [])

  const afterStoreRaw = JSON.stringify(host.data().storage['triage-store-v2'] ?? null)
  const afterBytes = Buffer.byteLength(afterStoreRaw, 'utf8')
  assert.equal(afterBytes, beforeBytes, 'board.search must add 0 bytes to triage-store-v2')
  assert.equal('utterances' in (snap0.cards[0] as unknown as Record<string, unknown>), false)

  await worker.deactivate()
})

test('board.search degrades silently to fallback_jsonl when sqlite is unavailable and writes 0 bytes to orca.storage', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'board-pro-worker-fb-'))
  const fbPath = path.join(dir, 'utterance-fallback.jsonl')
  try {
    const sessionsRef: { list: LiveSession[] } = {
      list: [
        {
          id: 'sess-fb-1',
          kind: 'chat',
          agent: 'antigravity',
          rawState: 'done',
          worktreeId: 'wt-1',
          workspace: 'fallback-ws',
          repo: 'repo',
          paneKey: 'pane-fb',
          title: '普通标题',
          prompt: '第一轮降级模式下的特殊暗号 alpha-omega',
          lastAssistantMessage: '收到',
          updatedAt: 5_000
        }
      ]
    }
    const baseCli = makeMockCli(sessionsRef)
    workerModule.__setUtteranceFallbackPathForTests(fbPath)
    workerModule.__setCliAdapterForTests({
      ...baseCli,
      async readOwnerUtterancesSince() {
        return null
      }
    })

    const host = mockHost({ settings: { language: 'en', seedExistingDoneOnFirstRun: true } })
    const worker = await mountWorker(workerModule, { host })
    await worker.request('board.get', { refresh: true })
    const beforeBytes = Buffer.byteLength(JSON.stringify(host.data().storage['triage-store-v2'] ?? null), 'utf8')

    const hit1 = await worker.request('board.search', { query: 'alpha-omega' })
    assert.equal(hit1.hits.length, 1)
    assert.equal(hit1.hits[0].cardId, 'sess-fb-1')
    assert.equal(hit1.hits[0].utteranceHitCount, 1)

    sessionsRef.list = [
      { ...sessionsRef.list[0], prompt: '第二轮换了全新的话题内容', updatedAt: 6_000 }
    ]
    await worker.request('board.get', { refresh: true })
    const beforeSearch2Raw = JSON.stringify(host.data().storage['triage-store-v2'] ?? null)
    const beforeSearch2Bytes = Buffer.byteLength(beforeSearch2Raw, 'utf8')

    const hitOldTurn = await worker.request('board.search', { query: 'alpha-omega' })
    assert.equal(hitOldTurn.hits.length, 1)
    assert.equal(hitOldTurn.hits[0].cardId, 'sess-fb-1')

    const diskContent = readFileSync(fbPath, 'utf8')
    assert.ok(diskContent.includes('alpha-omega'))

    const afterSearch2Raw = JSON.stringify(host.data().storage['triage-store-v2'] ?? null)
    const afterSearch2Bytes = Buffer.byteLength(afterSearch2Raw, 'utf8')
    assert.equal(afterSearch2Bytes, beforeSearch2Bytes)
    assert.equal(afterSearch2Raw.includes('alpha-omega'), false)
    assert.equal(beforeBytes > 0, true)

    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Needs-you item cards support card.snooze, card.unsnooze, card.complete, and card.reopen persistently across refreshes without bouncing back', async () => {
  const liveItem = {
    id: 'item:273',
    number: 273,
    uid: 'uid-273',
    title: '体验后是否发布 v0.8.23',
    botName: 'ShipBot',
    chatId: 'chat:bot-273',
    questions: [{ prompt: '是否发布？', options: [{ label: '发布' }, { label: '暂缓' }] }],
    updatedAt: 1_800_000_000_000,
    version: 2
  }
  const itemsRef = { list: [liveItem] }
  const sessionsRef = { list: [] as LiveSession[] }
  const cli = makeMockCli(sessionsRef)
  cli.listNeedsYouItems = async () => [...itemsRef.list]
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { language: 'zh', defaultSnoozeMode: 'until_new_reply' } })
  const worker = await mountWorker(workerModule, { host })

  const initSnap = await worker.request('board.get', { refresh: true })
  assert.equal(initSnap.cards.find((c) => c.id === 'item:273')?.bucket, 'review')

  const snzRes = await worker.request('card.snooze', { id: 'item:273' })
  assert.equal(snzRes.ok, true)
  assert.equal(snzRes.snapshot?.cards.find((c) => c.id === 'item:273')?.bucket, 'snoozed')

  const afterRefreshSnooze = await worker.request('board.get', { refresh: true })
  assert.equal(afterRefreshSnooze.cards.find((c) => c.id === 'item:273')?.bucket, 'snoozed')
  assert.equal(afterRefreshSnooze.counts.review, 0)
  assert.equal(afterRefreshSnooze.counts.snoozed, 1)

  const unsnzRes = await worker.request('card.unsnooze', { id: 'item:273' })
  assert.equal(unsnzRes.ok, true)
  assert.equal(unsnzRes.snapshot?.cards.find((c) => c.id === 'item:273')?.bucket, 'review')

  const doneRes = await worker.request('card.complete', { id: 'item:273' })
  assert.equal(doneRes.ok, true)
  assert.equal(doneRes.snapshot?.cards.find((c) => c.id === 'item:273')?.bucket, 'done')

  const afterRefreshDone = await worker.request('board.get', { refresh: true })
  assert.equal(afterRefreshDone.cards.find((c) => c.id === 'item:273')?.bucket, 'done')
  assert.equal(afterRefreshDone.counts.review, 0)
  assert.equal(afterRefreshDone.counts.done, 1)

  const reopenRes = await worker.request('card.reopen', { id: 'item:273' })
  assert.equal(reopenRes.ok, true)
  assert.equal(reopenRes.snapshot?.cards.find((c) => c.id === 'item:273')?.bucket, 'review')

  await worker.deactivate()
})

test('newly arriving review cards persist in recentArrivals.reviewIds across refreshes until acknowledged via card.ackNew or handled', async () => {
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'sess-existing',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'demo',
        repo: 'demo',
        paneKey: 'p-1',
        title: '冷启动已有待审',
        lastAssistantMessage: '已完成',
        updatedAt: 1_800_000_000_000
      }
    ]
  }
  workerModule.__setCliAdapterForTests(makeMockCli(sessionsRef))
  const host = mockHost({ settings: { language: 'zh', seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  const snap1 = await worker.request('board.get', { refresh: true })
  assert.equal(snap1.recentArrivals?.reviewIds?.includes('sess-existing') ?? false, false)

  sessionsRef.list = [
    ...sessionsRef.list,
    {
      id: 'sess-fresh',
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'wt-2',
      workspace: 'demo',
      repo: 'demo',
      paneKey: 'p-2',
      title: '刚刚到达的新待审',
      lastAssistantMessage: '请检查',
      updatedAt: 1_800_000_050_000
    }
  ]
  const snap2 = await worker.request('board.get', { refresh: true })
  assert.equal(snap2.recentArrivals?.reviewIds.includes('sess-fresh'), true)
  assert.equal(typeof snap2.recentArrivals?.reviewArrivedAt?.['sess-fresh'], 'number')

  const snap3 = await worker.request('board.get', { refresh: true })
  assert.equal(snap3.recentArrivals?.reviewIds.includes('sess-fresh'), true)

  const ackRes = await worker.request('card.ackNew', { id: 'sess-fresh' })
  assert.equal(ackRes.ok, true)

  const snap4 = await worker.request('board.get', { refresh: true })
  assert.equal(snap4.recentArrivals?.reviewIds.includes('sess-fresh') ?? false, false)

  await worker.deactivate()
})

test('Needs-you item stays pinned in review across linked chat activity while linked chat runs in working without review duplicates or arrival flicker, and card.open still focuses the chat', async () => {
  const t0 = 1_800_000_000_000
  const item: NeedsYouItem = {
    id: 'item:404',
    number: 404,
    uid: 'uid-404',
    title: '发版窗口确认',
    botName: 'AtlasBot',
    chatId: 'chat:bot-404',
    chatTitle: '发版协调',
    questions: [{ prompt: '今晚发版吗？', options: [{ label: '确认' }, { label: '推迟' }] }],
    updatedAt: t0,
    version: 1
  }
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:bot-404',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'bot:AtlasBot',
        workspace: 'AtlasBot',
        repo: 'Bots',
        paneKey: 'pane-404',
        isBotChat: true,
        botName: 'AtlasBot',
        title: '发版协调',
        lastAssistantMessage: '等待你确认发版窗口。',
        updatedAt: t0
      }
    ]
  }
  const focusedChats: Array<{ botName: string; chatId: string }> = []
  let hasActiveChildFor404 = false
  const cli = makeMockCli(sessionsRef, { list: [item] }, () => ({
    activeDockWorkers: hasActiveChildFor404
      ? [{ sourceSessionId: 'chat:bot-404', childSessionId: 'worker-404-1', dispatchId: 'ctx_404_1', state: 'running', changedAt: t0 + 15_000 }]
      : []
  }))
  cli.focusBotChat = async (botName, chatId) => {
    focusedChats.push({ botName, chatId })
    return { ok: true }
  }
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { language: 'en', seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })

  const snapIdle = await worker.request('board.get', { refresh: true })
  assert.equal(snapIdle.cards.find((c) => c.id === 'item:404')?.bucket, 'review')
  assert.equal(snapIdle.counts.review, 1)
  assert.equal(snapIdle.counts.needsDecision, 1)
  assert.equal(snapIdle.counts.working, 0)

  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      rawState: 'working',
      prompt: '先帮我看下流水线是不是全绿',
      stateStartedAt: t0 + 10_000,
      updatedAt: t0 + 10_000
    }
  ]
  const snapWorking = await worker.request('board.get', { refresh: true })
  const activeItemCard = snapWorking.cards.find((c) => c.id === 'item:404')
  const workingChatCard = snapWorking.cards.find((c) => c.id === 'chat:bot-404')
  assert.equal(activeItemCard?.bucket, 'review', 'Needs-you item stays in review while linked chat runs')
  assert.equal(activeItemCard?.itemNumber, 404)
  assert.equal(
    workingChatCard,
    undefined,
    'pure follow-up reply under an unread Needs-you decision collapses onto the DecisionCard instead of cloning in Working'
  )
  assert.equal(activeItemCard?.linkedSessionSummary?.sessionId, 'chat:bot-404')
  assert.equal(activeItemCard?.linkedSessionSummary?.liveness, 'running_self')
  assert.equal(snapWorking.counts.review, 1)
  assert.equal(snapWorking.counts.needsDecision, 1)
  assert.equal(snapWorking.counts.working, 0)

  // Escape hatch (Scenario 2): once the linked chat has real active child tasks / subtasks, it surfaces in Working with `hasPendingDecision: true`.
  hasActiveChildFor404 = true
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      activeChildCount: 1,
      updatedAt: t0 + 15_000
    }
  ]
  const snapWithBg = await worker.request('board.get', { refresh: true })
  const bgChatCard = snapWithBg.cards.find((c) => c.id === 'chat:bot-404')
  assert.equal(bgChatCard?.bucket, 'working', 'linked chat with active child tasks must appear in Working')
  assert.equal(bgChatCard?.hasPendingDecision, true, 'Working card with unread decision carries hasPendingDecision badge')
  assert.equal(snapWithBg.counts.working, 1)

  const openRes = await worker.request('card.open', { id: 'item:404' })
  assert.equal(openRes.ok, true)
  assert.deepEqual(focusedChats, [{ botName: 'AtlasBot', chatId: 'chat:bot-404' }])

  hasActiveChildFor404 = false
  sessionsRef.list = [
    {
      ...sessionsRef.list[0],
      rawState: 'done',
      activeChildCount: 0,
      lastAssistantMessage: '流水线全部通过，现在可以拍板了。',
      updatedAt: t0 + 30_000
    }
  ]
  const snapBack1 = await worker.request('board.get', { refresh: true })
  assert.equal(snapBack1.cards.find((c) => c.id === 'item:404')?.bucket, 'review')
  assert.equal(snapBack1.cards.filter((c) => c.id === 'chat:bot-404' && c.bucket === 'review').length, 0)
  assert.equal(snapBack1.counts.review, 1)
  assert.equal(snapBack1.counts.needsDecision, 1)
  assert.equal(snapBack1.counts.working, 0)
  const firstArrivedAt = snapBack1.recentArrivals?.reviewArrivedAt?.['item:404']

  const snapBack2 = await worker.request('board.get', { refresh: true })
  assert.equal(snapBack2.cards.find((c) => c.id === 'item:404')?.bucket, 'review')
  assert.equal(snapBack2.recentArrivals?.reviewArrivedAt?.['item:404'], firstArrivedAt)

  await worker.deactivate()
})

test('Done card.open ALWAYS performs authoritative session focus for workspace chats, Bot chats, and historical turn snapshots (never skips focus) while prefetching transcript in parallel', async () => {
  const completedAt = new Date(2026, 11, 16, 22, 30, 0, 0).getTime()
  const snapA = 'turn:bot-fast:fp-a'
  const snapB = 'turn:bot-fast:fp-b'
  const snapTrimmed = 'turn:bot-other:fp-trimmed'
  const sessionsRef = {
    list: [
      {
        id: 'bot-fast',
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'folder:bot-fast',
        workspace: 'FastBot',
        repo: 'Bots',
        paneKey: 'bot:FastBot:bot-fast',
        title: 'FastBot 主对话',
        lastAssistantMessage: '当前最新回复',
        updatedAt: completedAt + 60_000,
        isBotChat: true,
        isHomeChat: true,
        botName: 'FastBot'
      },
      {
        id: 'bot-other',
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'folder:bot-other',
        workspace: 'OtherBot',
        repo: 'Bots',
        paneKey: 'bot:OtherBot:bot-other',
        title: 'OtherBot 跨会话完成卡',
        lastAssistantMessage: '跨会话 Bot 已完成答复',
        updatedAt: completedAt + 50_000,
        isBotChat: true,
        botName: 'OtherBot'
      },
      {
        id: 'ws-done-chat',
        kind: 'chat' as const,
        agent: 'codex',
        rawState: 'done' as const,
        worktreeId: 'wt-repo-done',
        workspace: 'repo-done',
        repo: 'repo-done',
        paneKey: 'pane-ws-done',
        title: '跨工作区已完成对话',
        lastAssistantMessage: '普通工作区已完成答复',
        updatedAt: completedAt + 40_000
      }
    ]
  }

  const cli = makeMockCli(sessionsRef)
  const timeline: string[] = []
  let transcriptCount = 0
  let nextLocateOutcomes: Array<{ ok: boolean; matched: boolean; reason?: 'window_not_ready' | 'no_results' }> = [
    { ok: true, matched: true },
    { ok: false, matched: false, reason: 'window_not_ready' }
  ]
  cli.focusBotChat = async (botName, sessionId) => {
    timeline.push(`focusBotChat:start:${sessionId}`)
    cli.focusedBots.push({ botName, sessionId })
    await new Promise((r) => setTimeout(r, 10))
    timeline.push(`focusBotChat:end:${sessionId}`)
    return { ok: true }
  }
  const focusedTabs: Array<{ title: string; initialDelayMs?: number }> = []
  cli.focusNativeChatTab = async (title, opts) => {
    focusedTabs.push({ title, initialDelayMs: opts?.initialDelayMs })
    return { ok: true, via: 'tab' }
  }
  cli.readSessionTranscript = async () => {
    transcriptCount += 1
    timeline.push(`transcript:${transcriptCount}`)
    return [
      { role: 'user', text: '请帮我分析第一轮订单对账流水缺失的根本原因' },
      { role: 'assistant', text: '已定位为时区偏移。' },
      { role: 'user', text: '再帮我验证第二轮导出任务的内存峰值是否回落' },
      { role: 'assistant', text: '内存峰值已回落至安全线。' }
    ]
  }
  cli.locateTurnInActiveChat = async () => {
    const out = nextLocateOutcomes.shift() ?? { ok: true, matched: true }
    timeline.push(`locate:${out.matched ? 'matched' : out.reason}`)
    return out
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wt-repo-done', kind: 'worktree', name: 'repo-done', project: 'repo-done', path: '/tmp/repo-done', branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    },
    storage: {
      'triage-store-v2': {
        version: 2,
        bootstrapped: true,
        records: {
          'bot-fast': {
            id: 'bot-fast',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: completedAt + 60_000,
            lastReplyHash: 'hash-latest',
            reviewSinceAt: null,
            completedAt: completedAt + 60_000,
            ackCursor: { lastSeenUpdatedAt: completedAt + 60_000, lastSeenReplyHash: 'hash-latest' },
            lastSeenAt: completedAt + 60_000
          },
          'bot-other': {
            id: 'bot-other',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: completedAt + 50_000,
            lastReplyHash: 'hash-other',
            reviewSinceAt: null,
            completedAt: completedAt + 50_000,
            ackCursor: { lastSeenUpdatedAt: completedAt + 50_000, lastSeenReplyHash: 'hash-other' },
            lastSeenAt: completedAt + 50_000
          },
          'ws-done-chat': {
            id: 'ws-done-chat',
            bucket: 'done',
            lastRawState: 'done',
            lastUpdatedAt: completedAt + 40_000,
            lastReplyHash: 'hash-ws',
            reviewSinceAt: null,
            completedAt: completedAt + 40_000,
            ackCursor: { lastSeenUpdatedAt: completedAt + 40_000, lastSeenReplyHash: 'hash-ws' },
            lastSeenAt: completedAt + 40_000
          }
        },
        turnSnapshots: {
          [snapA]: {
            id: snapA,
            sessionId: 'bot-fast',
            turnFingerprint: 'fp-a',
            title: '第一轮订单对账',
            promptPreview: '请帮我分析第一轮订单对账流水缺失的根本原因',
            replyPreview: '已定位为时区偏移。',
            replyHash: 'hash-a',
            completedAt,
            workspace: 'FastBot',
            repo: 'Bots',
            worktreeId: 'folder:bot-fast',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'FastBot'
          },
          [snapB]: {
            id: snapB,
            sessionId: 'bot-fast',
            turnFingerprint: 'fp-b',
            title: '第二轮内存峰值',
            promptPreview: '再帮我验证第二轮导出任务的内存峰值是否回落',
            replyPreview: '内存峰值已回落至安全线。',
            replyHash: 'hash-b',
            completedAt: completedAt + 30_000,
            workspace: 'FastBot',
            repo: 'Bots',
            worktreeId: 'folder:bot-fast',
            agent: 'antigravity',
            isBotChat: true,
            botName: 'FastBot'
          }
        }
      }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  await worker.request('board.get', { refresh: true })

  // 1. Historical turn snapshot jump: runs focusBotChat AND prefetches transcript in parallel before focusBotChat ends.
  const resA = await worker.request('card.open', { id: snapA })
  assert.equal(resA.ok, true)
  assert.equal(cli.focusedBots.length, 1)
  const transcriptIdx = timeline.indexOf('transcript:1')
  const focusEndIdx = timeline.indexOf('focusBotChat:end:bot-fast')
  assert.ok(transcriptIdx >= 0 && focusEndIdx > transcriptIdx, `expected parallel transcript prefetch before focusBotChat end, got ${timeline.join(' -> ')}`)

  // 2. Clicking another turn snapshot of the same session within the grace window MUST STILL call focusBotChat
  //    (never skip switching even if focusedSessionId matches or locate fails with window_not_ready).
  const resB = await worker.request('card.open', { id: snapB })
  assert.equal(resB.ok, true)
  assert.equal(cli.focusedBots.length, 2, 'must never skip focusBotChat on turn snapshot card.open')
  assert.equal(resB.locateFallback?.reason, 'window_not_ready')

  // 3. Cross-session Done Bot card: ALWAYS calls focusBotChat.
  const resOtherBot = await worker.request('card.open', { id: 'bot-other' })
  assert.equal(resOtherBot.ok, true)
  assert.equal(cli.focusedBots.length, 3)
  assert.deepEqual(cli.focusedBots[2], { botName: 'OtherBot', sessionId: 'bot-other' })

  // 4. Cross-session Done normal workspace card: ALWAYS calls workspace.open + focusNativeChatTab with safe initialDelayMs.
  const resWs = await worker.request('card.open', { id: 'ws-done-chat' })
  assert.equal(resWs.ok, true)
  assert.equal(worker.host.callsOf('workspace.open').length, 1)
  assert.deepEqual(worker.host.callsOf('workspace.open')[0], { workspaceId: 'wt-repo-done' })
  assert.equal(focusedTabs.length, 1)
  assert.equal(focusedTabs[0]?.title, '跨工作区已完成对话')
  assert.ok((focusedTabs[0]?.initialDelayMs ?? 0) >= 140, 'workspace switch must give tab strip sufficient mount delay')

  // 5. Stale cached `turn:<sid>:<fp>` card whose snapshot was trimmed across restart STILL focuses the live source session.
  const resTrimmed = await worker.request('card.open', { id: snapTrimmed })
  assert.equal(resTrimmed.ok, true)
  assert.equal(cli.focusedBots.length, 4)
  assert.deepEqual(cli.focusedBots[3], { botName: 'OtherBot', sessionId: 'bot-other' })

  await worker.deactivate()
})

test('regular multi-turn chat switches card title in 0ms on new turn, polishes via tail-window AI once per turn, syncs sidebar rename, and protects past turn snapshots', async () => {
  const now = 1_820_000_000_000
  const sid = 'ca923152-regular-multi'
  const turn1Prompt = '帮我拆解一下 newsiteradar 的数据来源和复刻成本'
  const turn2Prompt = '现在键盘亮了，显示器还是不亮，帮我排查硬件原因'

  let sessionsRef: LiveSession[] = [
    {
      id: sid,
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'working',
      worktreeId: 'wt-1',
      workspace: '研究工作区',
      repo: 'demo-repo',
      paneKey: 'pane-ca92',
      title: '1211 | 探索 | newsiteradar 数据来源与复刻成本拆解',
      activityTitle: '1211 | 探索 | newsiteradar 数据来源与复刻成本拆解',
      prompt: turn1Prompt,
      lastAssistantMessage: '正在梳理 newsiteradar 的采集渠道与架构。',
      updatedAt: now - 30_000,
      stateStartedAt: now - 30_000
    }
  ]
  let transcriptRef = [
    { role: 'user' as const, text: turn1Prompt },
    { role: 'assistant' as const, text: '已完成 newsiteradar 数据源与技术栈拆解，共梳理 4 个采集渠道。' }
  ]
  const renameCalls: Array<{ id: string; title: string }> = []
  const focusedTabTitles: string[] = []
  const seenContexts: Array<{ users: string[]; previousTitle?: string }> = []
  let generatorCount = 0
  let resolveGen: ((val: string | null) => void) | null = null
  let waitGenStarted!: () => void
  let genStartedPromise = new Promise<void>((r) => {
    waitGenStarted = r
  })
  const resetGate = () => {
    resolveGen = null
    genStartedPromise = new Promise<void>((r) => {
      waitGenStarted = r
    })
  }

  workerModule.__setCliAdapterForTests({
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = [...sessionsRef]
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
      }
    },
    async listNeedsYouItems() {
      return []
    },
    async focusSession() {
      return { ok: true }
    },
    async focusNativeChatTab(title) {
      focusedTabTitles.push(title)
      return { ok: true }
    },
    async focusBotChat() {
      return { ok: true }
    },
    async answerNeedsYouItem() {
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    },
    async sendReply() {
      return { ok: true }
    },
    async readSessionTranscript() {
      return transcriptRef
    },
    async renameSessionTitle(session, nextTitle) {
      renameCalls.push({ id: session.id, title: nextTitle })
      sessionsRef = sessionsRef.map((s) =>
        s.id === session.id ? { ...s, title: nextTitle, activityTitle: nextTitle } : s
      )
      return true
    }
  })

  workerModule.__setAutoTitleInTestsForTests(true)
  workerModule.__setTitleGeneratorForTests((ctx) => {
    generatorCount += 1
    seenContexts.push({ users: [...ctx.userSamples], previousTitle: ctx.previousTitle })
    return new Promise<string | null>((resolve) => {
      resolveGen = resolve
      waitGenStarted()
    })
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Turn 1 in working -> auto AI titles once and syncs Orca sidebar via renameSessionTitle.
    await worker.request('board.get', { refresh: true })
    await genStartedPromise
    resolveGen!('newsiteradar数据来源与复刻')
    await new Promise((r) => setTimeout(r, 30))

    const snap1 = await worker.request('board.get', { refresh: false })
    assert.equal(snap1.cards.find((c) => c.id === sid)?.title, 'newsiteradar数据来源与复刻')
    assert.deepEqual(renameCalls, [{ id: sid, title: 'newsiteradar数据来源与复刻' }])
    assert.equal(generatorCount, 1)

    // 2. Turn 1 finishes into review + vague follow-up "继续" -> ZERO extra AI calls (once-per-turn throttling).
    sessionsRef = [
      {
        ...sessionsRef[0],
        rawState: 'done',
        prompt: turn1Prompt,
        lastAssistantMessage: '已完成 newsiteradar 数据源与技术栈拆解，共梳理 4 个采集渠道。',
        updatedAt: now - 10_000
      }
    ]
    await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(generatorCount, 1, 'settling turn 1 into review must NOT run AI a second time')

    sessionsRef = [
      {
        ...sessionsRef[0],
        rawState: 'working',
        prompt: '继续',
        updatedAt: now - 5_000
      }
    ]
    await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(generatorCount, 1, 'vague follow-up must NOT trigger AI retitling')

    // Complete turn 1 cleanly so it becomes a historical snapshot when turn 2 starts.
    sessionsRef = [
      {
        ...sessionsRef[0],
        rawState: 'done',
        prompt: turn1Prompt,
        lastAssistantMessage: '已完成 newsiteradar 数据源与技术栈拆解，共梳理 4 个采集渠道。',
        updatedAt: now
      }
    ]
    await worker.request('board.get', { refresh: true, track: 'fast' })

    // 3. Turn 2 starts on a completely different topic while Orca native title is still turn 1's old title.
    resetGate()
    transcriptRef = [
      ...transcriptRef,
      { role: 'user' as const, text: turn2Prompt },
      { role: 'assistant' as const, text: '建议先排查内存条金手指、独显供电和视频线。' }
    ]
    sessionsRef = [
      {
        ...sessionsRef[0],
        rawState: 'working',
        title: 'newsiteradar数据来源与复刻',
        activityTitle: 'newsiteradar数据来源与复刻',
        prompt: turn2Prompt,
        lastAssistantMessage: '',
        updatedAt: now + 10_000,
        stateStartedAt: now + 10_000
      }
    ]
    const snapTurn2Instant = await worker.request('board.get', { refresh: true, track: 'fast' })
    // 0ms instant switch: card title immediately shows turn 2 activeTurn.title!
    const liveCardInstant = snapTurn2Instant.cards.find((c) => c.id === sid)
    assert.equal(liveCardInstant?.title, '现在键盘亮了，显示器还是不亮，帮我排查硬件原因')
    // Historical turn 1 snapshot preserves turn 1's title independently in `turnHistoryCards`!
    const turn1Snap = snapTurn2Instant.turnHistoryCards?.find((tc) => tc.turn.sessionId === sid)
    assert.ok(turn1Snap, 'turn 1 must be archived in independent turnHistoryCards')
    assert.equal(turn1Snap?.turn.title, 'newsiteradar数据来源与复刻')
    assert.equal(snapTurn2Instant.cards.some((c) => c.isTurnSnapshot), false)
    // LiveSession native title stays intact before AI rename completes so card.open tab matching works!
    assert.equal(sessionsRef[0].title, 'newsiteradar数据来源与复刻')

    // Background tail-window AI receives turn 2 prompt (NOT turn 1) + previousTitle reference.
    await genStartedPromise
    assert.equal(seenContexts[1]?.users.some((u) => u.includes('显示器还是不亮')), true)
    assert.equal(seenContexts[1]?.users.some((u) => u.includes('newsiteradar')), false)
    assert.equal(seenContexts[1]?.previousTitle, 'newsiteradar数据来源与复刻')

    resolveGen!('键盘亮但显示器无信号排查')
    await new Promise((r) => setTimeout(r, 30))

    const snapTurn2Polished = await worker.request('board.get', { refresh: false })
    assert.equal(snapTurn2Polished.cards.find((c) => c.id === sid)?.title, '键盘亮但显示器无信号排查')
    // Past turn 1 snapshot MUST remain untouched after turn 2's AI rename!
    assert.equal(
      snapTurn2Polished.turnHistoryCards?.find((tc) => tc.id === turn1Snap!.id)?.turn.title,
      'newsiteradar数据来源与复刻'
    )
    assert.deepEqual(renameCalls[1], { id: sid, title: '键盘亮但显示器无信号排查' })
    assert.equal(generatorCount, 2)
    assert.deepEqual(focusedTabTitles, [])
  } finally {
    workerModule.__setAutoTitleInTestsForTests(false)
    workerModule.__setTitleGeneratorForTests(null)
    await worker.deactivate()
  }
})

test('title.rename supports regular chats (syncs sidebar + locks current turn + unlocks next turn), Home Chats (never calls renameSessionTitle), past turn snapshots, and rejects items/empty', async () => {
  const now = 1_830_000_000_000
  const regId = 'reg-rename-1'
  const homeId = 'bot-home-rename-1'
  const turn1Prompt = '整理季度性能基准测试数据并生成报告'
  const turn2Prompt = '帮我排查线上 Redis 连接池偶发超时问题'
  const turn3Prompt = '设计灰度发布回滚演练清单与监控告警阈值'

  let sessionsRef: LiveSession[] = [
    {
      id: regId,
      kind: 'chat',
      agent: 'claude',
      rawState: 'done',
      worktreeId: 'wt-r',
      workspace: '核心服务',
      repo: 'demo-repo',
      paneKey: 'pane-reg',
      title: '季度性能基准报告',
      activityTitle: '季度性能基准报告',
      prompt: turn1Prompt,
      lastAssistantMessage: '基准测试报告已整理完毕，包含 6 项核心延迟指标。',
      updatedAt: now - 40_000
    },
    {
      id: homeId,
      kind: 'chat',
      agent: 'antigravity',
      rawState: 'done',
      worktreeId: 'bot:Atlas',
      workspace: 'Atlas',
      repo: 'Bots',
      paneKey: 'pane-home',
      title: '主聊天',
      isBotChat: true,
      isHomeChat: true,
      botName: 'Atlas',
      prompt: turn1Prompt,
      lastAssistantMessage: '已收到，基准测试数据已完成汇总。',
      updatedAt: now - 35_000
    }
  ]
  let transcriptRef = [
    { role: 'user' as const, text: turn1Prompt },
    { role: 'assistant' as const, text: '基准测试报告已整理完毕。' }
  ]
  const renameCalls: Array<{ id: string; title: string }> = []
  let aiCallCount = 0

  workerModule.__setCliAdapterForTests({
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = [...sessionsRef]
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
      }
    },
    async listNeedsYouItems() {
      return [
        {
          id: 'item:99',
          number: 99,
          uid: 'uid-99',
          botName: 'Atlas',
          title: '发布窗口拍板',
          status: 'needs_you',
          questions: [],
          updatedAt: now,
          version: 1
        }
      ]
    },
    async focusSession() {
      return { ok: true }
    },
    async focusNativeChatTab() {
      return { ok: true }
    },
    async focusBotChat() {
      return { ok: true }
    },
    async answerNeedsYouItem() {
      return { ok: true }
    },
    async readLatestReply() {
      return { ok: true, text: '' }
    },
    async sendReply() {
      return { ok: true }
    },
    async readSessionTranscript() {
      return transcriptRef
    },
    async renameSessionTitle(session, nextTitle) {
      renameCalls.push({ id: session.id, title: nextTitle })
      sessionsRef = sessionsRef.map((s) =>
        s.id === session.id ? { ...s, title: nextTitle, activityTitle: nextTitle } : s
      )
      return true
    }
  })

  workerModule.__setAutoTitleInTestsForTests(true)
  workerModule.__setTitleGeneratorForTests(async () => {
    aiCallCount += 1
    return `AI自动标题-${aiCallCount}`
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true } })
  const worker = await mountWorker(workerModule, { host })

  try {
    // Turn 1 initial load + settle
    await worker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 40))

    // Start turn 2 on regId so turn 1 becomes a past turn snapshot
    transcriptRef = [
      ...transcriptRef,
      { role: 'user' as const, text: turn2Prompt },
      { role: 'assistant' as const, text: '已定位到连接池空闲回收参数配置不当。' }
    ]
    sessionsRef = sessionsRef.map((s) =>
      s.id === regId
        ? {
            ...s,
            rawState: 'done',
            prompt: turn2Prompt,
            lastAssistantMessage: '已定位到连接池空闲回收参数配置不当。',
            updatedAt: now
          }
        : s
    )
    const snapT2 = await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 40))
    const pastSnap = snapT2.turnHistoryCards?.find((tc) => tc.turn.sessionId === regId)
    assert.ok(pastSnap, 'expected turn 1 snapshot card in independent turnHistoryCards')

    const aiCountBeforeManual = aiCallCount
    const renameCountBeforeManual = renameCalls.length

    // 1. Rename regular chat card -> syncs sidebar via renameSessionTitle + locks current turn against AI!
    const regRes = await worker.request('title.rename', { cardId: regId, title: '  手动：Redis连接池排查  ' })
    assert.equal(regRes.ok, true)
    assert.equal(regRes.title, '手动：Redis连接池排查')
    assert.equal(regRes.snapshot?.cards.find((c) => c.id === regId)?.title, '手动：Redis连接池排查')
    assert.deepEqual(renameCalls[renameCountBeforeManual], { id: regId, title: '手动：Redis连接池排查' })

    // Subsequent poll in the SAME turn must NOT trigger AI overwrite.
    await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(aiCallCount, aiCountBeforeManual, 'manual rename must lock current turn against AI overwrite')

    // 2. Rename Bot Home Chat card -> updates title-ledger-v1, NEVER calls renameSessionTitle!
    const renameCountBeforeHome = renameCalls.length
    const homeRes = await worker.request('title.rename', { cardId: homeId, title: '主聊天手动名' })
    assert.equal(homeRes.ok, true)
    assert.equal(homeRes.title, '主聊天手动名')
    assert.equal(homeRes.snapshot?.cards.find((c) => c.id === homeId)?.title, '主聊天手动名')
    assert.equal(renameCalls.length, renameCountBeforeHome, 'Home Chat manual rename must NEVER call renameSessionTitle')

    // 3. Rename historical turn snapshot card -> updates ONLY snapshot, never calls renameSessionTitle or mutates live card.
    const snapRes = await worker.request('title.rename', { cardId: pastSnap!.id, title: '历史基准报告归档' })
    assert.equal(snapRes.ok, true)
    assert.equal(snapRes.snapshot?.turnHistoryCards?.find((tc) => tc.id === pastSnap!.id)?.turn.title, '历史基准报告归档')
    assert.equal(snapRes.snapshot?.cards.find((c) => c.id === regId)?.title, '手动：Redis连接池排查')
    assert.equal(renameCalls.length, renameCountBeforeHome, 'snapshot rename must NEVER call renameSessionTitle')

    // 4. Needs-you item & empty title are rejected cleanly.
    const itemRes = await worker.request('title.rename', { cardId: 'item:99', title: '强行改事项名' })
    assert.equal(itemRes.ok, false)
    const emptyRes = await worker.request('title.rename', { cardId: regId, title: '   ' })
    assert.equal(emptyRes.ok, false)

    // 5. Starting a brand-new concrete Turn 3 on regId unlocks the Turn 2 manual lock automatically!
    transcriptRef = [
      ...transcriptRef,
      { role: 'user' as const, text: turn3Prompt },
      { role: 'assistant' as const, text: '已生成灰度回滚演练清单与告警阈值配置。' }
    ]
    sessionsRef = sessionsRef.map((s) =>
      s.id === regId
        ? {
            ...s,
            rawState: 'working',
            prompt: turn3Prompt,
            lastAssistantMessage: '',
            updatedAt: now + 60_000,
            stateStartedAt: now + 60_000
          }
        : s
    )
    const snapT3 = await worker.request('board.get', { refresh: true, track: 'fast' })
    assert.ok(
      snapT3.cards.find((c) => c.id === regId)?.title.includes('灰度发布回滚演练'),
      'new concrete turn 3 must unlock manual lock and project 0ms activeTurn title'
    )
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(aiCallCount > aiCountBeforeManual, 'new concrete turn 3 must unlock background AI retitling')
    const snapT3AfterAi = await worker.request('board.get', { refresh: false })
    assert.ok(snapT3AfterAi.cards.find((c) => c.id === regId)?.title.startsWith('AI自动标题-'))
    // And Turn 2's manually named snapshot was preserved in independent turnHistoryCards!
    const turn2Snap = snapT3AfterAi.turnHistoryCards?.find((tc) => tc.turn.title === '手动：Redis连接池排查')
    assert.ok(turn2Snap, 'turn 2 manual title must be preserved when archived into turnHistoryCards')
  } finally {
    workerModule.__setAutoTitleInTestsForTests(false)
    workerModule.__setTitleGeneratorForTests(null)
    await worker.deactivate()
  }
})

test('qoder CLI terminal session falls back cleanly when transcript is empty and renameSessionTitle fails, persists title-ledger-v1, and backs off on AI failure without infinite loading', async () => {
  const now = Date.now()
  const qoderId = 'qoder-cli-sess-1'
  const qoderFailId = 'qoder-cli-sess-fail'
  const sessionsRef: LiveSession[] = [
    {
      id: qoderId,
      kind: 'terminal',
      agent: 'qoder',
      rawState: 'done',
      worktreeId: 'wt-qoder',
      workspace: 'qoder-app',
      repo: 'qoder-app',
      paneKey: '11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222',
      title: 'qoder',
      prompt: '排查 qoder CLI 终端会话自动改标题 loading 后未更新的问题',
      lastAssistantMessage: '已完成排查并定位到终端写回降级问题。',
      updatedAt: now,
      activeChildCount: 0,
      hasLiveParent: false
    },
    {
      id: qoderFailId,
      kind: 'terminal',
      agent: 'qoder-cn',
      rawState: 'done',
      worktreeId: 'wt-qoder',
      workspace: 'qoder-app',
      repo: 'qoder-app',
      paneKey: '33333333-3333-3333-3333-333333333333:44444444-4444-4444-4444-444444444444',
      title: 'qoder-cn',
      prompt: '重构订单超时自动取消的定时任务与幂等锁',
      lastAssistantMessage: '正在分析分布式锁实现。',
      updatedAt: now - 1000,
      activeChildCount: 0,
      hasLiveParent: false
    }
  ]

  const seenCalls: Array<{ promptSample: string; followRoute: unknown }> = []
  let failGenCalls = 0
  let renameAttempts = 0

  const cli: OrcaCliAdapter = {
    async listSessionsWithMeta() {
      const nowMs = Date.now()
      const list = sessionsRef.map((s) => ({ ...s }))
      return {
        sessions: list,
        partialSnapshot: false,
        capturedAt: nowMs,
        facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions: list })
      }
    },
    async listNeedsYouItems() {
      return []
    },
    async answerNeedsYouItem() {
      return { ok: true }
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
    async readSessionLaunchInfo(sid) {
      return {
        provider: sid === qoderId ? 'qoder' : 'qoder-cn',
        model: 'qoder-max-v1'
      }
    },
    async readSessionTranscript() {
      // Simulate CLI terminal whose transcript is unreadable via DB / `orca agent read`.
      return []
    },
    async renameSessionTitle() {
      renameAttempts += 1
      // Simulate native chat/terminal rename failing on qoder CLI terminal.
      return false
    }
  }

  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setAutoTitleInTestsForTests(true)
  workerModule.__setTitleGeneratorForTests(async (ctx, cfg) => {
    const promptSample = ctx.userSamples[0] || ''
    seenCalls.push({ promptSample, followRoute: cfg.followRoute })
    if (promptSample.includes('订单超时')) {
      failGenCalls += 1
      return null
    }
    return '修复qoder自动改标题'
  })

  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false, autoTitleEnabled: true, titleProvider: 'auto' } })
  const worker = await mountWorker(workerModule, { host })
  try {
    await worker.request('board.get', { refresh: true, track: 'slow' })
    await new Promise((r) => setTimeout(r, 80))

    // 1. qoder session never forwards a broken followRoute and succeeds via local title-ledger-v1 even though renameSessionTitle returned false.
    assert.ok(seenCalls.length >= 2)
    for (const c of seenCalls) {
      assert.equal(c.followRoute, null, 'qoder / qoder-cn must resolve followRoute to null (safe fallback chain)')
    }
    assert.ok(renameAttempts >= 1)

    const snap1 = await worker.request('board.get', { refresh: false })
    assert.equal(snap1.cards.find((c) => c.id === qoderId)?.title, '修复qoder自动改标题')
    assert.equal(snap1.titlingSessionIds, undefined)

    // 2. Subsequent polls keep displaying the local ledger title and do NOT re-enqueue either the settled session or the backed-off failed session!
    const callsBeforePoll2 = seenCalls.length
    const failCallsBeforePoll2 = failGenCalls
    const snap2 = await worker.request('board.get', { refresh: true, track: 'fast' })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(snap2.cards.find((c) => c.id === qoderId)?.title, '修复qoder自动改标题')
    assert.equal(seenCalls.length, callsBeforePoll2, 'settled local-ledger session and backed-off failed session must not immediately re-enqueue')
    assert.equal(failGenCalls, failCallsBeforePoll2, 'failed session must stay in exponential backoff without looping loading')

    // 3. Manual inline rename on qoder CLI terminal also succeeds gracefully even when native rename returns false.
    const manualRes = await worker.request('title.rename', { cardId: qoderFailId, title: '订单超时取消幂等锁重构' })
    assert.equal(manualRes.ok, true)
    assert.equal(manualRes.snapshot?.cards.find((c) => c.id === qoderFailId)?.title, '订单超时取消幂等锁重构')
  } finally {
    workerModule.__setAutoTitleInTestsForTests(false)
    workerModule.__setTitleGeneratorForTests(null)
    await worker.deactivate()
  }
})

test('worker keeps cross-Bot externally waiting chat in working with zero idle storage writes, lets active Needs-you override immediately, and wakes into review on final reply', async () => {
  const t0 = 1_797_482_000_000
  const sessionsRef = {
    list: [
      {
        id: 'chat:growth-crossbot',
        kind: 'chat' as const,
        agent: 'antigravity',
        rawState: 'done' as const,
        worktreeId: 'folder:growth',
        workspace: 'GrowthBot',
        repo: 'Bots',
        paneKey: 'structured-agent-session-growth-crossbot:p',
        title: '预警模块跨 Bot 协同',
        lastAssistantMessage: '已委托 ShipBot 完成 demo-board 上线，等待回复。',
        updatedAt: t0,
        activeChildCount: 0,
        waitingForExternal: true,
        isBotChat: true,
        botName: 'GrowthBot'
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = { list: [] }
  const cli = makeMockCli(sessionsRef, itemsRef, () => ({
    pendingBotAsks: sessionsRef.list[0]?.waitingForExternal
      ? [{ fromHandle: 'chat:growth-crossbot', toHandle: 'chat:shipbot', createdAt: Date.now(), messageId: 'msg-ask-growth-1', purpose: 'question' }]
      : []
  }))
  cli.listNeedsYouItems = async () => itemsRef.list
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({ settings: { language: 'zh', seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })
  try {
    // 1. Cross-Bot waiting holds chat in working (`waitingForChildren: true`), NOT review.
    const snapWait1 = await worker.request('board.get', { refresh: true })
    const waitCard = snapWait1.cards.find((c) => c.id === 'chat:growth-crossbot')
    assert.equal(waitCard?.bucket, 'working')
    assert.equal(waitCard?.waitingForChildren, true)
    assert.equal(waitCard?.workingPhase, 'waiting_children')
    assert.equal(snapWait1.counts.review, 0)
    assert.equal(snapWait1.counts.working, 1)

    // 2. Repeated unchanged refresh triggers ZERO extra disk writes to `orca.storage`.
    const writesBeforeIdle = host.callsOf('storage.set').length
    const snapWait2 = await worker.request('board.get', { refresh: true })
    assert.equal(snapWait2.counts.working, 1)
    assert.equal(
      host.callsOf('storage.set').length,
      writesBeforeIdle,
      'steady cross-Bot waiting refresh must write 0 bytes to orca.storage'
    )

    // 3. Active Needs-you decision item overrides waitingForExternal immediately into review!
    itemsRef.list = [
      {
        id: 'item:505',
        number: 505,
        uid: 'uid-505',
        title: '确认是否开启生产推送',
        botName: 'GrowthBot',
        chatId: 'growth-crossbot',
        chatTitle: '预警模块跨 Bot 协同',
        questions: [{ prompt: '立即开启推送？', options: [{ label: '开启' }, { label: '暂缓' }] }],
        updatedAt: t0 + 10_000,
        version: 1
      }
    ]
    const snapNeedsYou = await worker.request('board.get', { refresh: true })
    assert.equal(snapNeedsYou.cards.find((c) => c.id === 'item:505')?.bucket, 'review')
    assert.equal(snapNeedsYou.counts.review, 1)
    assert.equal(snapNeedsYou.counts.working, 0)

    // 4. Once Needs-you clears, external wait ends, and peer Bot reply wakes chat with a new final reply -> enters review cleanly.
    itemsRef.list = []
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        waitingForExternal: true,
        updatedAt: t0 + 20_000
      }
    ]
    await worker.request('board.get', { refresh: true })

    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        waitingForExternal: false,
        lastAssistantMessage: 'ShipBot 已完成部署并回复，预警模块端到端验收全部通过！',
        updatedAt: t0 + 40_000
      }
    ]
    const snapReview = await worker.request('board.get', { refresh: true })
    assert.equal(snapReview.cards.find((c) => c.id === 'chat:growth-crossbot')?.bucket, 'review')
    assert.equal(snapReview.counts.review, 1)
    assert.equal(snapReview.counts.working, 0)
  } finally {
    await worker.deactivate()
  }
})

test('Needs-you item injects itemReplyRoute, fails closed on dead origin chat, and supports reroute-to-live-chat and fresh-relay delivery', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:dead-qoder-76',
        kind: 'chat',
        agent: 'qoder-cn',
        rawState: 'done',
        worktreeId: 'folder:bot-doc',
        workspace: 'DocBot',
        repo: 'Bots',
        paneKey: 'p-dead',
        title: '旧 403 会话',
        isBotChat: true,
        isHomeChat: false,
        botName: 'DocBot',
        interruption: {
          kind: 'quota',
          label: '配额不足',
          detail: 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
        },
        lastAssistantMessage: 'inference.remoteChat.stream failed (403)',
        updatedAt: now - 30_000
      },
      {
        id: 'chat:live-neon-99',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'folder:bot-doc',
        workspace: 'DocBot',
        repo: 'Bots',
        paneKey: 'p-live',
        title: 'Neon 存活侧聊',
        isBotChat: true,
        isHomeChat: false,
        botName: 'DocBot',
        lastAssistantMessage: '就绪',
        updatedAt: now - 5_000
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = {
    list: [
      {
        id: 'item:76',
        uid: 'uid-76',
        number: 76,
        version: 1,
        botName: 'DocBot',
        chatId: 'chat:dead-qoder-76',
        title: '确认上线方案',
        context: '等待拍板是否采用方案 A',
        questions: [{ prompt: '选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
        updatedAt: now - 20_000
      }
    ]
  }

  const answerCalls: Array<{ itemNumber: number; answer: string; targetChatId?: string; bodyOverride?: string }> = []
  const launchCalls: string[][] = []
  const cli = makeMockCli(sessionsRef)
  cli.listNeedsYouItems = async () => [...itemsRef.list]
  cli.listBots = async () => [{ id: 'bot:doc', name: 'DocBot', agent: 'qoder-cn' }]
  cli.answerNeedsYouItem = async (item, answer, options) => {
    answerCalls.push({
      itemNumber: item.number,
      answer,
      targetChatId: options?.targetChatId,
      bodyOverride: options?.bodyOverride
    })
    return { ok: true, via: 'handoff' }
  }
  cli.listResumeAgents = async () => ({
    ok: true,
    agents: [
      {
        id: 'qoder-cn',
        name: 'Qoder CN',
        isCurrent: false,
        quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: now + 3_600_000, exhausted: true },
        models: [{ id: 'qoder-default', label: 'Qoder', isDefault: true, efforts: [] }]
      },
      {
        id: 'antigravity',
        name: 'Antigravity',
        isCurrent: false,
        quota: { status: 'ok', usedPercent: 10, sessionPercent: 10, weeklyPercent: null, resetsAt: null, exhausted: false },
        models: [
          {
            id: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            isDefault: true,
            efforts: [{ value: 'high', label: 'High' }],
            defaultEffort: 'high'
          }
        ]
      }
    ]
  })
  cli.launchAgentChat = async (args) => {
    launchCalls.push(args)
    return { ok: true, sessionId: 'chat:relay-item-76' }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    const snap = await worker.request('board.get', { refresh: true })
    const itemCard = snap.cards.find((c) => c.id === 'item:76')
    assert.equal(itemCard?.itemReplyRoute?.kind, 'reroute_required')
    if (itemCard?.itemReplyRoute?.kind === 'reroute_required') {
      assert.equal(itemCard.itemReplyRoute.reason, 'origin_quota')
      assert.equal(itemCard.itemReplyRoute.botDefaultAgentExhausted, true)
      assert.equal(itemCard.itemReplyRoute.botWorktreeId, 'folder:bot-doc')
      assert.deepEqual(
        itemCard.itemReplyRoute.liveCandidates.map((c) => c.sessionId),
        ['chat:live-neon-99']
      )
    }

    const writesBeforeIdle = host.callsOf('storage.set').length
    await worker.request('board.get', { refresh: true })
    assert.equal(host.callsOf('storage.set').length, writesBeforeIdle, 'steady refresh with itemReplyRoute writes 0 bytes')

    const blockedDefault = await worker.request('item.answer', { id: 'item:76', answer: '方案 A' })
    assert.equal(blockedDefault.ok, false)
    assert.equal(blockedDefault.code, 'ORIGIN_SESSION_UNAVAILABLE')
    assert.equal(blockedDefault.route?.kind, 'reroute_required')
    assert.equal(answerCalls.length, 0)

    const blockedStaleChat = await worker.request('item.answer', {
      id: 'item:76',
      answer: '方案 A',
      delivery: { mode: 'chat', chatId: 'chat:dead-qoder-76' }
    })
    assert.equal(blockedStaleChat.ok, false)
    assert.equal(blockedStaleChat.code, 'ORIGIN_SESSION_UNAVAILABLE')
    assert.equal(answerCalls.length, 0)

    const rerouted = await worker.request('item.answer', {
      id: 'item:76',
      answer: '方案 A',
      delivery: { mode: 'chat', chatId: 'chat:live-neon-99' }
    })
    assert.equal(rerouted.ok, true)
    assert.equal(rerouted.deliveredMode, 'chat')
    assert.equal(rerouted.targetSessionId, 'chat:live-neon-99')
    assert.ok(rerouted.targetTitle)
    assert.equal(answerCalls.length, 1)
    assert.equal(answerCalls[0].targetChatId, 'chat:live-neon-99')
    assert.ok(answerCalls[0].bodyOverride?.includes('#76'))
    assert.ok(answerCalls[0].bodyOverride?.includes('方案 A'))
    assert.equal(rerouted.snapshot?.cards.find((c) => c.id === 'item:76'), undefined, 'answered Needs you item leaves unread optimistically')
    assert.equal(rerouted.snapshot?.cards.find((c) => c.id === 'chat:live-neon-99')?.bucket, 'working')
    const deadOriginAfterReroute = rerouted.snapshot?.cards.find((c) => c.id === 'chat:dead-qoder-76')
    assert.equal(deadOriginAfterReroute?.bucket, 'review', 'dead origin chat must not be marked working')
    assert.equal(deadOriginAfterReroute?.handoff?.route, 'reroute', 'rerouted origin chat records explicit handoff line')
    assert.equal(deadOriginAfterReroute?.handoff?.newSessionId, 'chat:live-neon-99')

    itemsRef.list = [
      {
        id: 'item:77',
        uid: 'uid-77',
        number: 77,
        version: 1,
        botName: 'DocBot',
        chatId: 'chat:dead-qoder-76',
        title: '开启灰度发布',
        questions: [],
        updatedAt: now - 10_000
      }
    ]
    await worker.request('board.get', { refresh: true })

    const badRelay = await worker.request('item.answer', {
      id: 'item:77',
      answer: '灰度 10%',
      delivery: { mode: 'relay', agent: 'antigravity', model: 'non-existent-model' }
    })
    assert.equal(badRelay.ok, false)
    assert.equal(launchCalls.length, 0, 'invalid relay model must be rejected before launch')

    const relayed = await worker.request('item.answer', {
      id: 'item:77',
      answer: '灰度 10%',
      delivery: { mode: 'relay', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
    })
    assert.equal(relayed.ok, true)
    assert.equal(relayed.deliveredMode, 'relay')
    assert.equal(relayed.newSessionId, 'chat:relay-item-76')
    assert.equal(relayed.targetSessionId, 'chat:relay-item-76')
    assert.equal(relayed.snapshot?.cards.find((c) => c.id === 'chat:dead-qoder-76')?.handoff?.route, 'relay')
    assert.equal(answerCalls.length, 1, 'relay mode must not call answerNeedsYouItem')
    assert.equal(launchCalls.length, 1)
    assert.equal(launchCalls[0][launchCalls[0].indexOf('--worktree') + 1], 'folder:bot-doc')
    assert.ok(launchCalls[0].find((a) => a.startsWith('--prompt='))?.includes('#77'))
    assert.ok(launchCalls[0].find((a) => a.startsWith('--prompt='))?.includes('灰度 10%'))
    assert.equal(relayed.snapshot?.cards.find((c) => c.id === 'item:77'), undefined)
  } finally {
    await worker.deactivate()
  }
})

test('worker hydrates persisted resume catalog, runs card.resumeOptions concurrently with SWR broadcast, and writes catalog only on diff', async () => {
  const now = Date.now()
  const persistedCatalog: PersistedResumeCatalogCache = {
    version: 1,
    updatedAt: now - 60_000,
    agents: [
      {
        id: 'claude',
        name: 'Claude',
        models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', isDefault: true, efforts: [] }]
      },
      {
        id: 'codex',
        name: 'Codex',
        models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex', isDefault: true, efforts: [] }]
      }
    ]
  }
  const hydratedAgents: ResumeAgentOption[] = persistedCatalog.agents.map((a) => ({
    id: a.id,
    name: a.name,
    isCurrent: false,
    quota: { status: 'unknown', usedPercent: null, sessionPercent: null, weeklyPercent: null, resetsAt: null, exhausted: false },
    models: a.models
  }))

  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:worker-swr',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-swr',
        workspace: 'swr-app',
        repo: 'swr-app',
        paneKey: 'p-swr',
        title: 'SWR Worker Card',
        parentSessionId: 'chat:coord-swr',
        lastAssistantMessage: 'network error',
        interruption: { kind: 'network', label: 'Network error', detail: 'connection reset' },
        updatedAt: now - 5_000
      }
    ]
  }

  let hydratedCount = 0
  let exportedCatalog: PersistedResumeCatalogCache = persistedCatalog
  let capturedOptions: ListResumeAgentsOptions | undefined
  let resolveWorkerRows!: () => void
  const workerRowsGate = new Promise<void>((r) => {
    resolveWorkerRows = r
  })
  let listResumeStartedBeforeWorkerRowsDone = false
  let workerRowsDone = false

  const cli = makeMockCli(sessionsRef)
  cli.hydrateResumeCatalogCache = (p) => {
    if (!p || p.version !== 1) return false
    hydratedCount += 1
    return true
  }
  cli.exportResumeCatalogCache = () => exportedCatalog
  cli.listWorkerRows = async () => {
    await workerRowsGate
    workerRowsDone = true
    return []
  }
  cli.listResumeAgents = async (_wt, opts) => {
    capturedOptions = opts
    if (!workerRowsDone) listResumeStartedBeforeWorkerRowsDone = true
    resolveWorkerRows()
    return { ok: true, agents: hydratedAgents, stale: true }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      [RESUME_CATALOG_STORE_KEY]: JSON.parse(JSON.stringify(persistedCatalog))
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('board.get', { refresh: true })
    assert.equal(hydratedCount, 1, 'persisted resume catalog must hydrate on first store load')

    const catalogWrites = () =>
      (host.callsOf('storage.set') as { key: string; value: unknown }[]).filter(
        (c) => c.key === RESUME_CATALOG_STORE_KEY
      )
    assert.equal(catalogWrites().length, 0, 'hydration must not trigger idle disk write')

    const opts = await worker.request('card.resumeOptions', { id: 'chat:worker-swr' })
    assert.equal(opts.ok, true)
    assert.equal(opts.stale, true)
    assert.equal(capturedOptions?.allowStale, true)
    assert.equal(capturedOptions?.refresh, false)
    assert.equal(listResumeStartedBeforeWorkerRowsDone, true, 'listResumeAgents must run concurrently with resolveResumeRoute')
    assert.equal(catalogWrites().length, 0, 'unchanged catalog fingerprint writes 0 times')

    // Simulate background refresh completing with identical catalog (only quota changed) -> broadcasts event, still 0 disk writes
    const freshWithQuota: ResumeAgentOption[] = hydratedAgents.map((a) => ({
      ...a,
      quota: { status: 'ok', usedPercent: 18, sessionPercent: 18, weeklyPercent: null, resetsAt: null, exhausted: false }
    }))
    capturedOptions?.onBackgroundRefreshed?.(freshWithQuota)
    await new Promise((r) => setTimeout(r, 10))

    const postedEvents = worker.posts.filter((p) => p.event === 'resume.catalogUpdated')
    assert.equal(postedEvents.length, 1, 'SWR refresh must broadcast resume.catalogUpdated')
    assert.equal(catalogWrites().length, 0, 'quota-only refresh must not rewrite persisted catalog')

    // Simulate a real model catalog change -> writes once, repeated identical callback writes 0 more times
    exportedCatalog = {
      version: 1,
      updatedAt: now + 10_000,
      agents: [
        ...persistedCatalog.agents,
        {
          id: 'antigravity',
          name: 'Antigravity',
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [] }]
        }
      ]
    }
    capturedOptions?.onBackgroundRefreshed?.([
      ...freshWithQuota,
      {
        id: 'antigravity',
        name: 'Antigravity',
        isCurrent: false,
        quota: { status: 'ok', usedPercent: 5, sessionPercent: 5, weeklyPercent: null, resetsAt: null, exhausted: false },
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [] }]
      }
    ])
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(catalogWrites().length, 1, 'real model catalog change must persist once')

    capturedOptions?.onBackgroundRefreshed?.(freshWithQuota)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(catalogWrites().length, 1, 'identical catalog fingerprint must not trigger second write')
  } finally {
    await worker.deactivate()
  }
})

test('worker schedules post-refresh catalog warmup, cancels on deactivate, and keeps quotaSwitchOptions on refreshQuotaOnly', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:quota-only',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-q',
        workspace: 'q-app',
        repo: 'q-app',
        paneKey: 'p-q',
        title: 'Quota Card',
        lastAssistantMessage: 'You have hit your usage limit',
        interruption: { kind: 'quota', label: 'Quota limit', detail: 'usage limit' },
        updatedAt: now - 3_000
      }
    ]
  }
  const agents: ResumeAgentOption[] = [
    {
      id: 'claude',
      name: 'Claude',
      isCurrent: false,
      quota: { status: 'ok', usedPercent: 100, sessionPercent: 100, weeklyPercent: null, resetsAt: now + 3_600_000, exhausted: true },
      models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', isDefault: true, efforts: [] }]
    },
    {
      id: 'codex',
      name: 'Codex',
      isCurrent: false,
      quota: { status: 'ok', usedPercent: 12, sessionPercent: 12, weeklyPercent: null, resetsAt: null, exhausted: false },
      models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex', isDefault: true, efforts: [] }]
    }
  ]

  const listOptsSeen: (ListResumeAgentsOptions | undefined)[] = []
  let warmupCalls = 0
  const cli = makeMockCli(sessionsRef)
  cli.listResumeAgents = async (_wt, opts) => {
    listOptsSeen.push(opts)
    return { ok: true, agents, stale: opts?.allowStale === true }
  }
  cli.listAgentAccounts = async () => []
  cli.warmupResumeCatalog = async (onUpdated) => {
    warmupCalls += 1
    onUpdated?.(agents)
    return agents
  }

  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setCatalogWarmupDelayForTests(15)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('board.get', { refresh: true })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(warmupCalls, 1, 'delayed warmup must fire once after first refresh')
    const warmupPosts = worker.posts.filter((p) => p.event === 'resume.catalogUpdated')
    assert.equal(warmupPosts.length, 1, 'warmup callback must broadcast resume.catalogUpdated')

    const quotaRes = await worker.request('card.quotaSwitchOptions', { id: 'chat:quota-only' })
    assert.equal(quotaRes.ok, true)
    const quotaCallOpts = listOptsSeen[0]
    assert.equal(quotaCallOpts?.refreshQuotaOnly, true, 'quotaSwitchOptions must use refreshQuotaOnly')
    assert.equal(quotaCallOpts?.refresh, false, 'quotaSwitchOptions must not bust global model catalog cache')

    const batchOpts = await worker.request('board.batchRelayOptions', { cardIds: ['chat:quota-only'] })
    assert.equal(batchOpts.ok, true)
    assert.equal(batchOpts.stale, true)
    const batchCallOpts = listOptsSeen[1]
    assert.equal(batchCallOpts?.allowStale, true)
    assert.equal(batchCallOpts?.refresh, false)
  } finally {
    await worker.deactivate()
  }

  // Verify deactivate cancels pending warmup timer
  let cancelledWarmupCalls = 0
  const cli2 = makeMockCli(sessionsRef)
  cli2.warmupResumeCatalog = async () => {
    cancelledWarmupCalls += 1
    return agents
  }
  workerModule.__setCliAdapterForTests(cli2)
  workerModule.__setCatalogWarmupDelayForTests(80)
  const worker2 = await mountWorker(workerModule, { host: mockHost({ settings: { seedExistingDoneOnFirstRun: false } }) })
  await worker2.request('board.get', { refresh: true })
  await worker2.deactivate()
  await new Promise((r) => setTimeout(r, 110))
  assert.equal(cancelledWarmupCalls, 0, 'deactivate must cancel pending catalog warmup timer')
})

test('worker board.batchRelay relays network, cancelled, and stalled unread cards while skipping normal done cards', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:net-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'repo-a',
        repo: 'repo-a',
        paneKey: 'p1',
        title: 'Network Failed Task',
        lastAssistantMessage: 'network disconnected',
        interruption: { kind: 'network', label: 'Network error', detail: 'socket hang up' },
        updatedAt: now - 10_000
      },
      {
        id: 'chat:cancel-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'repo-a',
        repo: 'repo-a',
        paneKey: 'p2',
        title: 'Cancelled Task',
        lastAssistantMessage: 'cancelled by host',
        interruption: { kind: 'cancelled', label: 'Cancelled', detail: 'run aborted' },
        updatedAt: now - 9_000
      },
      {
        id: 'chat:stall-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'repo-a',
        repo: 'repo-a',
        paneKey: 'p3',
        title: 'Stalled Task',
        lastAssistantMessage: 'stuck waiting',
        interruption: { kind: 'stalled', label: 'Stalled', detail: 'stopped mid-checklist' },
        updatedAt: now - 8_000
      },
      {
        id: 'chat:ok-1',
        kind: 'chat',
        agent: 'claude',
        rawState: 'done',
        worktreeId: 'wt-1',
        workspace: 'repo-a',
        repo: 'repo-a',
        paneKey: 'p4',
        title: 'Normal Done Task',
        lastAssistantMessage: 'all done',
        updatedAt: now - 7_000
      }
    ]
  }
  const launchedArgs: string[][] = []
  const cli = makeMockCli(sessionsRef)
  cli.listResumeAgents = async () => ({
    ok: true,
    agents: [
      {
        id: 'codex',
        name: 'Codex',
        isCurrent: false,
        quota: { status: 'ok', usedPercent: 15, sessionPercent: 15, weeklyPercent: null, resetsAt: null, exhausted: false },
        models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex', isDefault: true, efforts: [] }]
      }
    ]
  })
  cli.launchAgentChat = async (args) => {
    launchedArgs.push(args)
    return { ok: true, sessionId: `chat:relayed-${launchedArgs.length}` }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    await worker.request('board.get', { refresh: true })
    const res = await worker.request('board.batchRelay', {
      cardIds: ['chat:net-1', 'chat:cancel-1', 'chat:stall-1', 'chat:ok-1'],
      agent: 'codex',
      model: 'gpt-5-codex'
    })
    assert.equal(res.ok, true)
    assert.equal(res.succeededCount, 3, 'network, cancelled, and stalled cards must all be relayed')
    assert.equal(res.skippedCount, 1, 'normal done card must be skipped')
    assert.equal(res.failedCount, 0)
    assert.equal(launchedArgs.length, 3)
  } finally {
    await worker.deactivate()
  }
})

test('startup load deduplicates semantic duplicate records in turn-history-v3 and heals persisted storage', async () => {
  const now = 1_797_584_931_714
  const sessId = 'sess-dedupe-1'
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      'triage-ledger-v3': { version: 3, bootstrapped: true, sessionIntents: {}, decisionIntents: {} },
      'turn-history-v3-non-owner-cleaned': true,
      'turn-history-v3': {
        version: 3,
        turns: [
          {
            id: `turn:${sessId}:a:160:dup1`,
            sessionId: sessId,
            turnFingerprint: 'a:160:dup1',
            title: 'Repeated turn sample',
            prompt: '继续',
            reply: '已完成本轮整理与校验。',
            replyHash: '200:samehash',
            completedAt: now,
            archivedAt: null,
            workspace: 'demo-bot',
            agent: 'antigravity',
            botName: 'DemoBot',
            isBotChat: true
          },
          {
            id: `turn:${sessId}:p:2:dup2`,
            sessionId: sessId,
            turnFingerprint: 'p:2:dup2',
            title: 'Repeated turn sample',
            prompt: '继续',
            reply: '已完成本轮整理与校验。',
            replyHash: '200:samehash',
            completedAt: now,
            archivedAt: null,
            workspace: 'demo-bot',
            agent: 'antigravity',
            botName: 'DemoBot',
            isBotChat: true
          },
          {
            id: `turn:${sessId}:p:10:distinct`,
            sessionId: sessId,
            turnFingerprint: 'p:10:distinct',
            title: 'Distinct earlier turn',
            prompt: '先检查日志',
            reply: '日志检查无异常。',
            replyHash: '200:otherhash',
            completedAt: now - 60_000,
            archivedAt: null,
            workspace: 'demo-bot',
            agent: 'antigravity',
            botName: 'DemoBot',
            isBotChat: true
          }
        ]
      }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    const snap = await worker.request('board.get', { refresh: true })
    assert.equal(snap.turnHistoryCards?.length, 2, 'duplicate turn must be collapsed while keeping distinct turn')
    assert.equal(snap.counts.turnHistory, 2)
    await new Promise((r) => setTimeout(r, 40))
    const healed = host.data().storage['turn-history-v3'] as { version: number; turns: Array<{ id: string }> }
    assert.equal(healed.turns.length, 2, 'deduplicated turn-history-v3 must be written back to storage')
  } finally {
    await worker.deactivate()
  }
})

test('v0.9.3: card.reply keeps 20s working grace even when prompt bumps updatedAt with unchanged replyHash, then enters Unread on genuine new reply', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:inline-reply-grace',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-demo',
        workspace: 'demo-app',
        repo: 'demo-app',
        paneKey: 'pane:demo',
        title: 'Inline reply session',
        prompt: '第一轮问题',
        lastAssistantMessage: '第一轮回复内容',
        updatedAt: now - 10_000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    const initial = await worker.request('board.get', { refresh: true })
    assert.equal(initial.counts.review, 1)
    assert.equal(initial.counts.working, 0)

    const replyRes = await worker.request('card.reply', { id: 'chat:inline-reply-grace', text: '继续执行第二步' })
    assert.equal(replyRes.ok, true)
    assert.equal(replyRes.snapshot?.counts.review, 0)
    assert.equal(replyRes.snapshot?.counts.working, 1)

    // Next fast poll: Orca wrote the user prompt (updatedAt bumped past reply time) while agent rawState is still 'done'
    // and lastAssistantMessage still contains the previous turn's reply -> MUST stay in Working, NEVER drop to Done!
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        rawState: 'done',
        prompt: '继续执行第二步',
        lastAssistantMessage: '第一轮回复内容',
        updatedAt: Date.now() + 200
      }
    ]
    const duringGrace = await worker.request('board.get', { refresh: true, track: 'fast' })
    assert.equal(duringGrace.counts.working, 1, 'session must stay in working during 20s grace when replyHash is unchanged')
    assert.equal(duringGrace.counts.review, 0)
    assert.equal(duringGrace.counts.done, 0)

    // Genuine new assistant reply arrives -> immediately exits grace into Unread.
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        rawState: 'done',
        prompt: '继续执行第二步',
        lastAssistantMessage: '第二步已经全部执行完毕！',
        updatedAt: Date.now() + 1_000
      }
    ]
    const finished = await worker.request('board.get', { refresh: true, track: 'fast' })
    assert.equal(finished.counts.working, 0)
    assert.equal(finished.counts.review, 1)
  } finally {
    await worker.deactivate()
  }
})

test('v0.9.3: card.complete on an interrupted session with active child keeps it in Working and preserves linked doing Todo', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:parent-running',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        activeChildCount: 1,
        activeChildSessionIds: ['chat:child-running'],
        interruption: { kind: 'quota', label: 'Quota limit', detail: '403 quota reached' },
        worktreeId: 'wt-demo',
        workspace: 'demo-app',
        repo: 'demo-app',
        paneKey: 'pane:parent',
        title: 'Parent running subtree',
        prompt: '派发子任务执行',
        lastAssistantMessage: 'Individual quota reached.',
        updatedAt: now - 5_000
      },
      {
        id: 'chat:child-running',
        kind: 'chat',
        agent: 'codex',
        rawState: 'working',
        parentSessionId: 'chat:parent-running',
        isSupervisedWorker: true,
        worktreeId: 'wt-demo',
        workspace: 'demo-app',
        repo: 'demo-app',
        paneKey: 'pane:child',
        title: 'Child worker',
        lastAssistantMessage: '',
        updatedAt: now - 2_000
      }
    ]
  }
  const cli = makeMockCli(sessionsRef, { list: [] }, () => ({
    activeDockWorkers: [
      {
        sourceSessionId: 'chat:parent-running',
        childSessionId: 'chat:child-running',
        dispatchId: 'ctx_parent_child_run',
        state: 'running',
        changedAt: now - 2_000
      }
    ]
  }))
  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      'todo-store-v1': {
        version: 1,
        seq: 1,
        items: {
          'todo-1': {
            id: 'todo-1',
            title: 'Live task',
            status: 'doing',
            priority: 'p1',
            linkedSessionId: 'chat:parent-running',
            createdAt: now - 10_000,
            updatedAt: now - 10_000,
            completedAt: null
          }
        }
      }
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    const before = await worker.request('board.get', { refresh: true })
    assert.equal(before.counts.review, 1)
    assert.equal(before.counts.working, 1)
    assert.equal(before.counts.workingTotal, 2)

    const doneRes = await worker.request('card.complete', { id: 'chat:parent-running' })
    assert.equal(doneRes.ok, true)
    assert.equal(doneRes.snapshot?.counts.review, 0, 'unread alert cleared')
    assert.equal(doneRes.snapshot?.counts.working, 1, 'running parent must stay in working')
    assert.equal(doneRes.snapshot?.counts.workingTotal, 2, 'subtree must remain intact in working')
    assert.equal(doneRes.snapshot?.cards.some((c) => c.id === 'chat:parent-running' && c.bucket === 'done'), false)

    const todos = await worker.request('todo.get')
    assert.equal(todos.items.find((t) => t.id === 'todo-1')?.status, 'doing', 'linked todo must remain doing while session runs')
  } finally {
    await worker.deactivate()
  }
})

test('v0.9.3: Scheme A manual stop transitions working->done without Unread, while item.answer relay seeds optimistic Working', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:manual-cancel',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'working',
        worktreeId: 'wt-demo',
        workspace: 'demo-app',
        repo: 'demo-app',
        paneKey: 'pane:mc',
        title: 'Manual stop task',
        prompt: '跑一次扫描',
        lastAssistantMessage: '',
        updatedAt: now - 1_000
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = { list: [] }
  const cli = makeMockCli(sessionsRef, itemsRef)
  cli.listResumeAgents = async () => ({
    ok: true,
    agents: [
      {
        id: 'antigravity',
        name: 'Antigravity',
        isCurrent: true,
        quota: { status: 'ok', usedPercent: 10, sessionPercent: 10, weeklyPercent: 10, resetsAt: null, exhausted: false },
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [{ value: 'high', label: 'High' }] }]
      }
    ]
  })
  cli.launchAgentChat = async () => ({ ok: true, sessionId: 'chat:relay-launched-99' })

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({ settings: { seedExistingDoneOnFirstRun: false } })
  const worker = await mountWorker(workerModule, { host })

  try {
    const s1 = await worker.request('board.get', { refresh: true })
    assert.equal(s1.counts.working, 1)
    assert.equal(s1.counts.review, 0)

    // User manually clicks Stop in Orca: rawState='done', userCancelled=true, partial reply present.
    sessionsRef.list = [
      {
        ...sessionsRef.list[0],
        rawState: 'done',
        userCancelled: true,
        lastAssistantMessage: '只输出了一半就被用户手动停止',
        updatedAt: now
      }
    ]
    const s2 = await worker.request('board.get', { refresh: true })
    assert.equal(s2.counts.working, 0)
    assert.equal(s2.counts.review, 0, 'Scheme A: manual stop must NOT enter Unread')
    assert.equal(s2.counts.done, 1, 'Scheme A: manual stop goes straight to Done')

    // Now test item.answer relay mode: immediately seeds launched session as working so working>=1 (no 0/0 flash to Done).
    sessionsRef.list = [
      {
        id: 'chat:bot-home-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        isBotChat: true,
        isHomeChat: true,
        botName: 'DemoBot',
        worktreeId: 'folder:bot-demo',
        workspace: 'DemoBot',
        repo: 'Bots',
        paneKey: 'pane:bot',
        title: 'DemoBot',
        lastAssistantMessage: 'Quota reached',
        interruption: { kind: 'quota', label: 'Quota limit', detail: '403' },
        updatedAt: now - 2_000
      }
    ]
    itemsRef.list = [
      {
        id: 'item:99',
        number: 99,
        uid: 'uid-99',
        botName: 'DemoBot',
        title: 'Choose rollout',
        version: 1,
        chatId: 'chat:bot-home-1',
        chatTitle: 'DemoBot',
        questions: [{ prompt: 'Which option?', options: [{ label: 'Option A' }] }],
        updatedAt: now - 1_000
      }
    ]
    await worker.request('board.get', { refresh: true })
    const ans = await worker.request('item.answer', {
      id: 'item:99',
      answer: 'Option A',
      delivery: { mode: 'relay', agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }
    })
    assert.equal(ans.ok, true)
    assert.equal(ans.snapshot?.counts.working, 1, 'relay answer must immediately populate Working with newly launched session')
  } finally {
    await worker.deactivate()
  }
})

test('Item #397 Pending Tab E2E: explicit card.open auto-marks read without completing, passive focus/refresh never mis-clears, blocking stays unread, and new reply returns to unread', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 's-unread-1',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-main',
        workspace: 'MainWS',
        repo: 'demo',
        paneKey: 'pane-1',
        title: '普通未读卡片 1',
        lastAssistantMessage: '方案 A 第一轮回复已完成。',
        updatedAt: now - 5_000
      },
      {
        id: 's-unread-2',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-main',
        workspace: 'MainWS',
        repo: 'demo',
        paneKey: 'pane-2',
        title: '普通未读卡片 2',
        lastAssistantMessage: '第二张卡片的回复内容。',
        updatedAt: now - 4_000
      },
      {
        id: 's-blocked',
        kind: 'chat',
        agent: 'claude',
        rawState: 'waiting',
        worktreeId: 'wt-main',
        workspace: 'MainWS',
        repo: 'demo',
        paneKey: 'pane-3',
        title: '待批准阻塞卡',
        lastAssistantMessage: '需要你确认是否执行迁移？',
        updatedAt: now - 3_000
      },
      {
        id: 's-bot-home',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        isBotChat: true,
        isHomeChat: true,
        botName: 'OpsBot',
        worktreeId: 'folder:bot-ops',
        workspace: 'OpsBot',
        repo: 'Bots',
        paneKey: 'pane-bot',
        title: 'OpsBot',
        lastAssistantMessage: '等待决策中',
        updatedAt: now - 2_000
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = {
    list: [
      {
        id: 'item:397',
        number: 397,
        uid: 'uid-397',
        botName: 'OpsBot',
        title: '需要你拍板发布窗口',
        version: 1,
        chatId: 's-bot-home',
        chatTitle: 'OpsBot',
        questions: [{ prompt: '今晚发还是明天？', options: [{ label: '今晚' }, { label: '明天' }] }],
        updatedAt: now - 1_000
      }
    ]
  }

  let failTabFocus = false
  const cli = makeMockCli(sessionsRef, itemsRef)
  cli.focusNativeChatTab = async (title) => {
    cli.focusedTabs.push(title)
    if (failTabFocus) return { ok: false, error: 'Tab not found' }
    return { ok: true }
  }
  cli.probeActiveChatTab = async () => ({
    kind: 'chat_content',
    messagePrompts: ['普通未读卡片 1'],
    transcriptText: '方案 A 第一轮回复已完成。'
  })

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wt-main', name: 'MainWS', project: 'demo', kind: 'git', path: '/tmp/demo', branch: 'main', hostId: 'local' },
          { id: 'folder:bot-ops', name: 'OpsBot', project: 'Bots', kind: 'folder', path: '/tmp/ops', branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Baseline: 4 pending cards (item:397, s-blocked, s-unread-2, s-unread-1; s-bot-home collapsed onto item:397), all unread.
    const snap0 = await worker.request('board.get', { refresh: true })
    assert.equal(snap0.counts.review, 4)
    assert.equal(snap0.counts.reviewUnread, 4)
    assert.equal(snap0.counts.reviewRead, 0)
    assert.equal(snap0.counts.done, 0)

    // 2. Anti-false-clear: passive active-chat sync (even when active tab matches s-unread-1) MUST NOT mark read!
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'wt-main', branch: 'main', displayName: 'MainWS', terminals: [] }
    })
    await worker.request('panel.syncActiveChat', { force: true })
    const afterPassive = await worker.request('board.get', { refresh: true })
    assert.equal(afterPassive.counts.reviewUnread, 4, 'passive focus/refresh must NEVER auto-mark unread cards as read')
    assert.equal(afterPassive.counts.reviewRead, 0)

    // 3. Anti-false-clear: card.open with autoMarkRead:false or when target chat tab is not found MUST NOT mark read!
    const previewOpen = await worker.request('card.open', { id: 's-unread-1', autoMarkRead: false })
    assert.equal(previewOpen.ok, true)
    assert.equal(previewOpen.snapshot?.counts.reviewUnread, 4)

    failTabFocus = true
    const missedTabOpen = await worker.request('card.open', { id: 's-unread-1' })
    assert.equal(missedTabOpen.ok, true)
    assert.ok(missedTabOpen.openWarning)
    assert.equal(missedTabOpen.snapshot?.counts.reviewUnread, 4, 'missing chat tab must NOT clear unread state')
    failTabFocus = false

    // 4. Explicit card.open on unread normal card auto-marks read -> stays in Pending (`review`) as `read`, NOT Done,
    //    AND keeps its EXACT position index in snapshot review cards (v0.10.1 0-jump invariant)!
    const orderBeforeOpen = (missedTabOpen.snapshot?.cards ?? [])
      .filter((c) => c.bucket === 'review')
      .map((c) => c.id)
    const openNormal = await worker.request('card.open', { id: 's-unread-1' })
    assert.equal(openNormal.ok, true)
    assert.equal(openNormal.snapshot?.counts.review, 4)
    assert.equal(openNormal.snapshot?.counts.reviewUnread, 3)
    assert.equal(openNormal.snapshot?.counts.reviewRead, 1)
    assert.equal(openNormal.snapshot?.counts.done, 0)
    const openedCard = openNormal.snapshot?.cards.find((c) => c.id === 's-unread-1')
    assert.equal(openedCard?.bucket, 'review')
    assert.equal(openedCard?.attention, 'read')
    assert.equal(openedCard?.reviewReadState, 'read')
    assert.deepEqual(
      (openNormal.snapshot?.cards ?? []).filter((c) => c.bucket === 'review').map((c) => c.id),
      orderBeforeOpen,
      'card.open auto-markRead MUST preserve exact review card order (0 jump)'
    )

    // 5. Strong blockers: card.open on Needs you & blocked_on_human focuses normally but NEVER clears unread;
    //    explicit card.markRead rejects both.
    const openItem = await worker.request('card.open', { id: 'item:397' })
    assert.equal(openItem.ok, true)
    assert.equal(openItem.snapshot?.cards.find((c) => c.id === 'item:397')?.reviewReadState, 'unread')

    const openBlocked = await worker.request('card.open', { id: 's-blocked' })
    assert.equal(openBlocked.ok, true)
    assert.equal(openBlocked.snapshot?.cards.find((c) => c.id === 's-blocked')?.reviewReadState, 'unread')

    const markReadItem = await worker.request('card.markRead', { id: 'item:397' })
    assert.equal(markReadItem.ok, false)
    const markReadBlocked = await worker.request('card.markRead', { id: 's-blocked' })
    assert.equal(markReadBlocked.ok, false)

    // 6. Explicit card.markRead on s-unread-2 + card.markUnread restores unread without losing ledger continuity.
    const markRead2 = await worker.request('card.markRead', { id: 's-unread-2' })
    assert.equal(markRead2.ok, true)
    assert.equal(markRead2.snapshot?.counts.reviewUnread, 2)
    assert.equal(markRead2.snapshot?.counts.reviewRead, 2)
    assert.equal(markRead2.snapshot?.counts.done, 0)

    const markUnread2 = await worker.request('card.markUnread', { id: 's-unread-2' })
    assert.equal(markUnread2.ok, true)
    assert.equal(markUnread2.snapshot?.counts.reviewUnread, 3)
    assert.equal(markUnread2.snapshot?.counts.reviewRead, 1)

    // 7. Batch board.markAllRead marks remaining non-blocking unread cards read, skips blockers, and supports undoClear!
    const batchRead = await worker.request('board.markAllRead', {})
    assert.equal(batchRead.ok, true)
    assert.equal(batchRead.clearedCount, 1)
    assert.equal(batchRead.skippedDecisionCount, 2)
    assert.equal(batchRead.snapshot?.counts.reviewUnread, 2)
    assert.equal(batchRead.snapshot?.counts.reviewRead, 2)

    const undoBatch = await worker.request('board.undoClear', { batchId: batchRead.batchId! })
    assert.equal(undoBatch.ok, true)
    assert.equal(undoBatch.snapshot?.counts.reviewUnread, 3)
    assert.equal(undoBatch.snapshot?.counts.reviewRead, 1)

    // 8. Even while user stays focused on s-unread-1, a brand-new reply arriving in background bounces it back to UNREAD
    //    and triggers recentArrivals.reviewIds!
    sessionsRef.list = sessionsRef.list.map((s) =>
      s.id === 's-unread-1'
        ? { ...s, lastAssistantMessage: '第二轮全新回复：已补齐基准测试。', updatedAt: now + 5_000 }
        : s
    )
    const snapBounce = await worker.request('board.get', { refresh: true })
    assert.equal(snapBounce.counts.reviewUnread, 4)
    assert.equal(snapBounce.counts.reviewRead, 0)
    assert.equal(snapBounce.cards.find((c) => c.id === 's-unread-1')?.reviewReadState, 'unread')
    assert.equal(snapBounce.recentArrivals?.reviewIds.includes('s-unread-1'), true)

    // 9. From read-pending: card.reply enters Working -> new reply returns to Pending (Unread);
    //    card.complete explicitly finishes into Done!
    await worker.request('card.markRead', { id: 's-unread-1' })
    const replied = await worker.request('card.reply', { id: 's-unread-1', text: '再加一组边界测试' })
    assert.equal(replied.ok, true)
    assert.equal(replied.snapshot?.counts.working, 1)

    sessionsRef.list = sessionsRef.list.map((s) =>
      s.id === 's-unread-1'
        ? { ...s, rawState: 'done', lastAssistantMessage: '边界测试已补齐并全部通过！', updatedAt: now + 10_000 }
        : s
    )
    const snapAfterReply = await worker.request('board.get', { refresh: true })
    assert.equal(snapAfterReply.counts.working, 0)
    assert.equal(snapAfterReply.cards.find((c) => c.id === 's-unread-1')?.reviewReadState, 'unread')

    await worker.request('card.markRead', { id: 's-unread-1' })
    const completed = await worker.request('card.complete', { id: 's-unread-1' })
    assert.equal(completed.ok, true)
    assert.equal(completed.snapshot?.counts.done, 1)
    assert.equal(completed.snapshot?.counts.review, 3)
    assert.equal(completed.snapshot?.cards.find((c) => c.id === 's-unread-1')?.bucket, 'done')
  } finally {
    await worker.deactivate()
  }
})

test('Item #398 Root Cause 4: card.complete & verifyZeroWorkingSnapshotIfStale probe live SQLite background-tasks so active bg commands stay in Working and never write completed Worklog / close Todo', async () => {
  const now = Date.now()
  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: 'chat:dia-bg',
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        worktreeId: 'wt-dia',
        workspace: 'DiaWS',
        repo: 'demo',
        paneKey: 'pane-dia',
        title: '在电脑上安装 Dia 浏览器',
        lastAssistantMessage: '已拉起后台下载脚本，稍候汇报。',
        updatedAt: now - 1_000
      },
      {
        id: 'chat:other-done',
        kind: 'chat',
        agent: 'codex',
        rawState: 'done',
        worktreeId: 'wt-dia',
        workspace: 'DiaWS',
        repo: 'demo',
        paneKey: 'pane-other',
        title: '另一张未读卡',
        lastAssistantMessage: '已完成普通回复。',
        updatedAt: now - 500
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = { list: [] }
  const activeBgMap = new Map<
    string,
    {
      activeBgTaskCount: number
      activeBgTaskLabels: string[]
      activeTasks: Array<{ taskId: string; state: 'running'; label: string }>
    }
  >([
    [
      'dia-bg',
      {
        activeBgTaskCount: 1,
        activeBgTaskLabels: ['python3 dl_dia.py'],
        activeTasks: [{ taskId: 'call_bg_1', state: 'running', label: 'python3 dl_dia.py' }]
      }
    ]
  ])

  const cli = makeMockCli(sessionsRef, itemsRef)
  cli.readBackgroundTasksForSessions = async (ids) => {
    const entries = new Map<
      string,
      {
        activeBgTaskCount: number
        activeBgTaskLabels: string[]
        activeTasks: Array<{ taskId: string; state: 'running'; label: string }>
      }
    >()
    for (const id of ids) {
      const bare = id.replace(/^chat:/, '')
      const found = activeBgMap.get(bare)
      if (found) entries.set(bare, found)
    }
    return { ok: true, entries }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      [workerModule.TODO_STORE_KEY]: {
        version: 1,
        items: {
          'todo-dia': {
            id: 'todo-dia',
            title: '安装 Dia 浏览器',
            notes: '',
            status: 'doing',
            priority: 'high',
            labels: [],
            linkedSessionId: 'chat:dia-bg',
            createdAt: now - 10_000,
            updatedAt: now - 10_000
          }
        }
      }
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Initial stale memory has rawState='done' & activeBgTaskCount=0 for both cards.
    const snap0 = await worker.request('board.get', { refresh: true })
    assert.equal(snap0.counts.review, 2)
    assert.equal(snap0.counts.working, 0)

    // 2. Clicking Done (`card.complete`) on chat:dia-bg triggers live ~2ms SQLite probe -> discovers activeBgTaskCount=1!
    //    Must stay in Working (activeBgTaskCount: 1), NOT Done, NOT mark Todo done, NOT write completed worklog!
    const completeDia = await worker.request('card.complete', { id: 'chat:dia-bg' })
    assert.equal(completeDia.ok, true)
    assert.equal(completeDia.snapshot?.counts.working, 1)
    assert.equal(completeDia.snapshot?.counts.done, 0)
    const diaCard = completeDia.snapshot?.cards.find((c) => c.id === 'chat:dia-bg')
    assert.equal(diaCard?.bucket, 'working')
    assert.equal(diaCard?.activeBgTaskCount, 1)

    const todos = await worker.request('todo.get')
    assert.equal(todos.items.find((t) => t.id === 'todo-dia')?.status, 'doing', 'linked todo must remain doing when SQLite detects active bg task')

    // 3. Verify `verifyZeroWorkingSnapshotIfStale`: even within 1200ms cache window when completing the last review card
    //    (`chat:other-done`) while cached `workingTotal === 0` (resetting liveSessions bg count to 0), SQLite probe still
    //    catches `chat:dia-bg` running in background and prevents a false `working=0` snapshot!
    const completeOther = await worker.request('card.complete', { id: 'chat:other-done' })
    assert.equal(completeOther.ok, true)
    assert.equal(completeOther.snapshot?.counts.review, 0)
    assert.equal(completeOther.snapshot?.counts.working, 1)
    assert.equal(completeOther.snapshot?.counts.done, 1)
  } finally {
    await worker.deactivate()
  }
})

test('Item #405: card.complete & card.markRead probe live orchestration worker_dock_facts + cross-Bot handoff so parent stays in Working, never drops to Done, and never writes completed Worklog / closes Todo', async () => {
  const now = Date.now()
  const PARENT_BOT = 'aaaaaaaa-1111-4111-8111-111111111111'
  const DELEGATE_BOT = 'bbbbbbbb-2222-4222-8222-222222222222'
  const WORKER1 = 'cccccccc-3333-4333-8333-333333333333'

  const sessionsRef: { list: LiveSession[] } = {
    list: [
      {
        id: PARENT_BOT,
        kind: 'chat',
        agent: 'antigravity',
        rawState: 'done',
        isBotChat: true,
        botName: 'AtlasBot',
        worktreeId: 'folder:atlas',
        workspace: 'AtlasBot',
        repo: '',
        paneKey: `structured-agent-session-${PARENT_BOT}:p1`,
        title: 'Migrate legacy skills and trim summaries',
        lastAssistantMessage: '1. Local cleanup done; 2. Delegated core migration to RelayBot.',
        updatedAt: now - 10_000
      }
    ]
  }
  const itemsRef: { list: NeedsYouItem[] } = { list: [] }
  const cli = makeMockCli(sessionsRef, itemsRef)
  cli.readActiveDockSubtasksForSessions = async () => ({
    ok: true,
    dockDelegations: [
      {
        source: PARENT_BOT,
        target: DELEGATE_BOT,
        lastAt: now - 180_000,
        messageId: 'msg_handoff_active_1',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false,
        answersRequest: null,
        endedAt: null,
        rootKey: `${PARENT_BOT}:orca:rk1`,
        depth: 1,
        hasReply: true,
        repliedAt: now - 12_000,
        createdAt: now - 180_000
      }
    ],
    pendingBotAsks: [],
    activeDockWorkers: [
      {
        dispatchId: 'ctx_live_worker_1',
        sourceSessionId: DELEGATE_BOT,
        childSessionId: WORKER1,
        state: 'ready',
        changedAt: now - 120_000
      }
    ]
  })

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { seedExistingDoneOnFirstRun: false },
    storage: {
      [workerModule.TODO_STORE_KEY]: {
        version: 1,
        items: {
          'todo-migrate': {
            id: 'todo-migrate',
            title: 'Migrate legacy skills',
            notes: '',
            status: 'doing',
            priority: 'high',
            labels: [],
            linkedSessionId: PARENT_BOT,
            createdAt: now - 60_000,
            updatedAt: now - 60_000
          }
        }
      }
    }
  })
  const worker = await mountWorker(workerModule, { host })

  try {
    // 1. Stale snapshot initially misplaces parentBot into Review (Pending) with working=0.
    const snap0 = await worker.request('board.get', { refresh: true })
    assert.equal(snap0.counts.review, 1)
    assert.equal(snap0.counts.working, 0)

    // 2. Clicking Done (`card.complete`) triggers live dock probe -> detects active delegated Worker!
    //    parentBot MUST stay in Working (NEVER Done), Todo MUST stay doing, Worklog MUST NOT record `completed`.
    const res = await worker.request('card.complete', { id: PARENT_BOT })
    assert.equal(res.ok, true)
    assert.equal(res.snapshot?.counts.working, 1)
    assert.equal(res.snapshot?.counts.done, 0)
    assert.equal(res.snapshot?.cards.find((c) => c.id === PARENT_BOT)?.bucket, 'working')

    const todos = await worker.request('todo.get')
    assert.equal(
      todos.items.find((t) => t.id === 'todo-migrate')?.status,
      'doing',
      'linked todo must remain doing when live dock probe detects delegated running worker'
    )

    const wl = await worker.request('worklog.get', { days: 7 })
    const completedEntry = wl.entries.find((e) => e.sessionId === PARENT_BOT && e.source === 'completed')
    assert.equal(completedEntry, undefined, 'worklog must NOT record source=completed while delegated worker runs')
  } finally {
    await worker.deactivate()
  }
})

test('nested cross-Bot handoff subtask never flickers active focus when parent Bot is open, and stays steady across stale host readContext polls once actually selected', async () => {
  const now = Date.now()
  const PARENT_BOT = 'chat:coordbot-topic-425'
  const CHILD_BOT = 'chat:soybean-handoff-425'
  const WORKER_CHILD = 'chat:worker-auto-switch-425'

  const parentSession: LiveSession = {
    id: PARENT_BOT,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    isBotChat: true,
    botName: '协调助手',
    worktreeId: 'bot:协调助手',
    workspace: '协调助手',
    repo: 'Bots',
    paneKey: 'pane:coordbot-425',
    title: '待处理判空含暂缓时自动切进行中',
    prompt: '待处理的暂缓不算有东西，我跟你说',
    lastAssistantMessage: '收到，我把待处理计数判定不含暂缓项直接写进规格，马上转交给 🤖执行助手。',
    activeChildCount: 1,
    activeChildSessionIds: [CHILD_BOT],
    updatedAt: now - 5_000
  }
  const childBotSession: LiveSession = {
    id: CHILD_BOT,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    isBotChat: true,
    botName: '🤖执行助手',
    parentSessionId: PARENT_BOT,
    worktreeId: 'bot:🤖执行助手',
    workspace: '🤖执行助手',
    repo: 'Bots',
    paneKey: 'pane:soybean-425',
    title: 'Board Pro 待处理清空时自动切换到进行中 Tab',
    prompt:
      '──── From: ORCA_SESSION_ID:coordbot-topic-425 (handoff) ────\nSubject: Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）\n请对本地 Orca 插件 Board Pro 进行修复',
    promptMailType: 'handoff',
    lastAssistantMessage: '已接单推进，已拉起 worker fix-empty-pending-auto-switch 修复。',
    activeChildCount: 1,
    activeChildSessionIds: [WORKER_CHILD],
    updatedAt: now - 3_000
  }
  const workerSession: LiveSession = {
    id: WORKER_CHILD,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    parentSessionId: CHILD_BOT,
    worktreeId: 'wt-fix-auto-switch',
    workspace: 'fix-empty-pending-auto-switch',
    repo: 'board-pro-workspace',
    paneKey: 'pane:worker-425',
    title: 'Worker fix-empty-pending-auto-switch',
    prompt: 'You are working inside Orca, a multi-agent IDE.\nYour task ID is: task_auto_switch_425\n=== TASK ===\n修复待处理判空自动切换',
    lastAssistantMessage: '正在执行回归测试。',
    updatedAt: now - 1_000
  }

  const sessionsRef: { list: LiveSession[] } = {
    list: [parentSession, childBotSession, workerSession]
  }
  const itemsRef: { list: NeedsYouItem[] } = { list: [] }

  // Simulate Orca's host `workspace.readContext` remaining stale on a previously visited repo workspace
  // while the user is actually viewing Bot chats (exact condition that triggered the 1s poll <-> probe oscillator).
  let hostCtx: { workspaceId: string; branch: string; displayName: string; terminals: [] } | null = {
    workspaceId: 'wt-stale-board-pro',
    branch: 'main',
    displayName: 'board-pro-workspace',
    terminals: []
  }

  let activePane: 'parent' | 'child' = 'parent'
  const cli = makeMockCli(sessionsRef, itemsRef, () => ({
    dockDelegations: [
      {
        source: PARENT_BOT,
        target: CHILD_BOT,
        lastAt: now - 3_000,
        messageId: 'msg_425_handoff',
        purpose: 'handoff',
        hasReply: true,
        repliedAt: now - 3_000,
        endedAt: null,
        createdAt: now - 4_000
      }
    ],
    activeDockWorkers: [
      {
        sourceSessionId: CHILD_BOT,
        childSessionId: WORKER_CHILD,
        dispatchId: 'ctx_425_worker',
        state: 'running',
        changedAt: now - 1_000
      }
    ]
  }))
  cli.probeActiveChatTab = async () => {
    if (activePane === 'parent') {
      return {
        kind: 'chat_content',
        messagePrompts: ['待处理的暂缓不算有东西，我跟你说'],
        transcriptText:
          '已交给 🤖执行助手 · Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西） 正在等待下级完成'
      }
    }
    return {
      kind: 'chat_content',
      messagePrompts: ['请对本地 Orca 插件 Board Pro 进行修复'],
      transcriptText:
        '消息来自 协调助手: Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西） 已接单推进，已拉起 worker fix-empty-pending-auto-switch 修复。'
    }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': () => hostCtx,
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    // Seed initial snapshot so `rememberSessionPriorContent` records parent's human prompt.
    await worker.request('board.get', { refresh: true, track: 'slow' })

    // Child Bot sends back an internal handoff ack overwriting parent's latest `prompt` and clearing its visible reply.
    sessionsRef.list = [
      {
        ...parentSession,
        rawState: 'done',
        prompt:
          '──── From: ORCA_SESSION_ID:soybean-handoff-425 (handoff) ──── Board Pro 待处理清空时自动切换到进行中 Tab（暂缓不算待处理有东西）已接单推进',
        promptMailType: 'handoff',
        lastAssistantMessage: '',
        updatedAt: now
      },
      childBotSession,
      workerSession
    ]

    // Repeated poll + AX sync cycles while parent Bot is open MUST lock steadily onto parent Bot,
    // NEVER flashing child Bot (`🤖执行助手`) and NEVER dropping to null between polls!
    for (let i = 0; i < 4; i += 1) {
      const synced = await worker.request('panel.syncActiveChat', { force: true })
      assert.equal(synced.focusedSessionId, PARENT_BOT, `cycle ${i}: sync must keep parent Bot focused, never child Bot`)
      const polled = await worker.request('board.get', { refresh: true })
      assert.equal(polled.focusedSessionId, PARENT_BOT, `cycle ${i}: stale non-null readContext poll must NOT wipe focus to null`)
    }

    // When user genuinely switches to child Bot in Orca, child Bot becomes stably focused with ZERO flicker across polls!
    activePane = 'child'
    for (let i = 0; i < 3; i += 1) {
      const synced = await worker.request('panel.syncActiveChat', { force: true })
      assert.equal(synced.focusedSessionId, CHILD_BOT, `child cycle ${i}: genuine child Bot view must focus child Bot`)
      const polled = await worker.request('board.get', { refresh: true })
      assert.equal(polled.focusedSessionId, CHILD_BOT, `child cycle ${i}: routine poll with unchanged stale readContext must NOT flicker child Bot off`)
    }

    // Switching back natively to parent Bot MUST NOT stay trapped on single-session child Bot!
    activePane = 'parent'
    const backToParent = await worker.request('panel.syncActiveChat', { force: true })
    assert.equal(backToParent.focusedSessionId, PARENT_BOT, 'returning to parent Bot must immediately reclaim focus')

    // When host `workspace.readContext` genuinely moves to a DIFFERENT workspace, routine poll clears the stale Bot focus.
    hostCtx = {
      workspaceId: 'wt-another-project',
      branch: 'main',
      displayName: 'another-project',
      terminals: []
    }
    const afterRealSwitch = await worker.request('board.get', { refresh: true })
    assert.equal(afterRealSwitch.focusedSessionId, null, 'genuinely changed host workspace must clear previous Bot focus')
  } finally {
    await worker.deactivate()
  }
})

test('v0.10.18 E2E: cross-Bot child working Bot item locks parent in Working on card.complete probe, then child completion pops NO_REPLY parent to Pending (unread -> read -> permanent done)', async () => {
  const tDispatch = Date.now() - 15 * 60_000
  const tChildDone = Date.now() + 30_000
  const PARENT = '4fc68db8-a672-4c86-9ae8-a60c7572f41c'
  const CHILD = '1b2a03f3-9711-41c5-9e38-064d3c47c3f1'
  const dispatchReply = '已通过独立新会话移交 🤖执行助手。'

  const parentSess: LiveSession = {
    id: PARENT,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'folder:coordbot',
    workspace: '协调助手',
    repo: 'Bots',
    paneKey: `structured-agent-session-${PARENT}:p`,
    isBotChat: true,
    isHomeChat: false,
    botName: '协调助手',
    title: '双仓 Agent 接手效率优化',
    prompt: '全量一次到位',
    lastAssistantMessage: dispatchReply,
    updatedAt: tDispatch + 5_000,
    stateStartedAt: tDispatch
  }
  const childSess: LiveSession = {
    id: CHILD,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'folder:soy',
    workspace: '🤖执行助手',
    repo: 'Bots',
    paneKey: `structured-agent-session-${CHILD}:p`,
    isBotChat: true,
    isHomeChat: false,
    botName: '🤖执行助手',
    title: '协调助手: 双仓 Agent 接手效率优化',
    prompt: `──── From: ORCA_SESSION_ID:${PARENT.toUpperCase()} (handoff) ──── 双仓优化`,
    lastAssistantMessage: '',
    updatedAt: tDispatch + 120_000,
    stateStartedAt: tDispatch + 60_000
  }

  let phase: 'running_item' | 'completed' = 'running_item'
  const sessionsRef: { list: LiveSession[] } = { list: [parentSess, childSess] }
  const cli = makeMockCli(sessionsRef)

  const makeFacts = (nowMs: number) => {
    const delegations: RawDockDelegation[] = [
      {
        source: PARENT,
        target: CHILD,
        lastAt: tDispatch,
        messageId: 'msg_69f6e8734aea',
        purpose: 'handoff',
        hasReply: true,
        repliedAt: phase === 'running_item' ? tDispatch + 120_000 : tChildDone - 2_000,
        endedAt: phase === 'running_item' ? null : tChildDone,
        createdAt: tDispatch
      }
    ]
    const botItems: RawBotItemChatState[] =
      phase === 'running_item'
        ? [
            {
              uid: 'item-464',
              number: 464,
              chatId: CHILD,
              status: 'working',
              title: '双仓效率优化',
              updatedAt: tDispatch + 120_000
            }
          ]
        : []
    const closedMap: Record<string, number> = phase === 'completed' ? { [CHILD]: tChildDone - 1_000 } : {}
    return buildCollectedWorldFacts({
      capturedAt: nowMs,
      partialSnapshot: false,
      sessions: sessionsRef.list,
      dockDelegations: delegations,
      botItemChatStates: botItems,
      botItemClosedAtByChatId: closedMap
    })
  }

  cli.listSessionsWithMeta = async () => {
    const nowMs = Date.now()
    return {
      sessions: sessionsRef.list,
      partialSnapshot: false,
      capturedAt: nowMs,
      facts: makeFacts(nowMs)
    }
  }
  cli.readActiveDockSubtasksForSessions = async () => {
    const botItemClosedAtByChatId: Record<string, number> =
      phase === 'completed' ? { [CHILD]: tChildDone - 1_000 } : {}
    return {
      ok: true,
      dockDelegations: [
        {
          source: PARENT,
          target: CHILD,
          lastAt: tDispatch,
          messageId: 'msg_69f6e8734aea',
          purpose: 'handoff',
          hasReply: true,
          repliedAt: phase === 'running_item' ? tDispatch + 120_000 : tChildDone - 2_000,
          endedAt: phase === 'running_item' ? null : tChildDone,
          createdAt: tDispatch
        }
      ],
      pendingBotAsks: [],
      activeDockWorkers: [],
      botItemChatStates:
        phase === 'running_item'
          ? [{ uid: 'item-464', number: 464, chatId: CHILD, status: 'working', title: '双仓效率优化', updatedAt: tDispatch + 120_000 }]
          : [],
      botItemClosedAtByChatId
    }
  }

  workerModule.__setCliAdapterForTests(cli)
  const host = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': { workspaceId: 'folder:coordbot', branch: '', displayName: '协调助手', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    // Phase 1: Child holds active In-progress Bot item -> parent MUST be locked in Working even if user clicks Complete.
    const snap1 = await worker.request('board.get', { refresh: true, track: 'slow' })
    const pCard1 = snap1.cards.find((c) => c.id === PARENT)
    assert.equal(pCard1?.bucket, 'working', 'parent must be locked in Working while child holds active In-progress Bot item')
    assert.deepEqual(pCard1?.childSessionIds, [CHILD])

    const preComplete = await worker.request('card.complete', { id: PARENT })
    assert.equal(preComplete.ok, true)
    assert.equal(preComplete.snapshot?.cards.find((c) => c.id === PARENT)?.bucket, 'working', 'card.complete must NOT drop parent to Done while child Bot item is working')

    // Phase 2: Child completes & sends callback; parent replies NO_REPLY (same old `dispatchReply`, bumped updatedAt).
    phase = 'completed'
    sessionsRef.list = [
      { ...parentSess, updatedAt: tChildDone + 12_000, lastAssistantMessage: dispatchReply },
      { ...childSess, updatedAt: tChildDone + 407, stateStartedAt: tChildDone + 407 }
    ]
    const snap2 = await worker.request('board.get', { refresh: true, track: 'slow' })
    const pCard2 = snap2.cards.find((c) => c.id === PARENT)
    const cCard2 = snap2.cards.find((c) => c.id === CHILD)
    assert.equal(pCard2?.bucket, 'review', 'parent MUST pop back into Pending when cross-Bot subtree finishes even on NO_REPLY')
    assert.equal(pCard2?.reviewReadState, 'unread', 'parent MUST show unread red dot')
    assert.equal(cCard2?.bucket, 'done', 'dedicated non-home child must stay auto-converged in Done (v0.10.10)')

    // Phase 3: Mark Read clears red dot while keeping parent in Pending.
    const readRes = await worker.request('card.markRead', { id: PARENT })
    assert.equal(readRes.ok, true)
    const pCard3 = readRes.snapshot?.cards.find((c) => c.id === PARENT)
    assert.equal(pCard3?.bucket, 'review')
    assert.equal(pCard3?.reviewReadState, 'read')

    // Phase 4: Complete settles parent permanently into Done across refreshes.
    const doneRes = await worker.request('card.complete', { id: PARENT })
    assert.equal(doneRes.ok, true)
    assert.equal(doneRes.snapshot?.cards.find((c) => c.id === PARENT)?.bucket, 'done')

    const snapAfterRefresh = await worker.request('board.get', { refresh: true, track: 'slow' })
    assert.equal(snapAfterRefresh.cards.find((c) => c.id === PARENT)?.bucket, 'done', 'completed parent must NOT resurrect on refresh')
  } finally {
    await worker.deactivate()
  }
})

test('v0.10.26 regression: local mutations patch lastCollectedFacts in place across all 6 entrypoints without resurrecting settled cross-Bot subtasks or dropping item-locked parent Bots', async () => {
  const PARENT_BOT = '313e1d9a-1111-4000-8000-000000000001'
  const SETTLED_SUBTASK = '5799875c-2222-4000-8000-000000000002'
  const TARGET_BOT_TOPIC = '404b0973-3333-4000-8000-000000000003'
  const ANSWER_BOT_CHAT = '8a27c024-4444-4000-8000-000000000004'
  const COLD_BOT_CHAT = '9b38d135-5555-4000-8000-000000000005'

  const tBase = Date.now() - 60 * 60_000
  const tDispatch = tBase + 5 * 60_000
  const tEnded = tDispatch + 2 * 60_000
  // Worker callback arrives 42 minutes AFTER `ended_at` (> 60s), so `liveSessions` drops `parentSessionId`.
  const tWorkerDoneLate = tEnded + 42 * 60_000
  const tNow = Date.now()

  const parentLockedBot: LiveSession = {
    id: PARENT_BOT,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'bot:coordbot',
    workspace: '协调助手',
    repo: 'Bots',
    paneKey: 'chat:313e1d9a',
    isBotChat: true,
    isHomeChat: false,
    botName: '协调助手',
    title: '跟进闪现问题排查',
    activityTitle: '跟进闪现问题排查',
    prompt: '帮我跟进一下 Board Pro 闪现排查进度',
    lastAssistantMessage: '已委派排查任务，Bot Item #571 正在推进中。',
    updatedAt: tNow - 30_000,
    stateStartedAt: tNow - 30_000,
    activeChildCount: 0
  }

  // Settled dedicated cross-Bot subtask with NO ackCursor and NO `parentSessionId` in liveSessions.
  const settledCrossBotSubtask: LiveSession = {
    id: SETTLED_SUBTASK,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'bot:us-soy',
    workspace: '🤖执行助手',
    repo: 'Bots',
    paneKey: 'chat:5799875c',
    isBotChat: true,
    isHomeChat: false,
    botName: '🤖执行助手',
    title: '核心站升级核验子任务',
    activityTitle: '核心站升级核验子任务',
    prompt: '──── From: STRUCTWORKER_abc\n已完成 6 个核心站核验并回传。',
    lastAssistantMessage: '6 个核心站全部完成核验，结果已回传上游。',
    updatedAt: tWorkerDoneLate,
    stateStartedAt: tWorkerDoneLate
  }

  // Active target chat exercised by retitleSessionById, renameCardTitleById, card.reply, and executeResumeInPlace.
  const targetWorkingChat: LiveSession = {
    id: TARGET_BOT_TOPIC,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    worktreeId: 'wt-board-pro',
    workspace: 'board-pro-workspace',
    repo: 'board-pro-workspace',
    paneKey: 'chat:404b0973',
    isBotChat: true,
    isHomeChat: false,
    botName: '研发助手',
    title: '原始自动命名标题',
    activityTitle: '原始自动命名标题',
    prompt: '排查 Board Pro 闪现问题并输出修复方案',
    lastAssistantMessage: '正在收集现场日志与代码证据。',
    updatedAt: tNow - 10_000,
    stateStartedAt: tNow - 10_000
  }

  // Existing Bot chat targeted by `item.answer` (matched in liveSessions & lastCollectedFacts).
  const answerTargetBotChat: LiveSession = {
    id: ANSWER_BOT_CHAT,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'working',
    worktreeId: 'bot:growth',
    workspace: '分析助手',
    repo: 'Bots',
    paneKey: 'chat:8a27c024',
    isBotChat: true,
    isHomeChat: false,
    botName: '分析助手',
    title: '分析助手专项跟进',
    activityTitle: '分析助手专项跟进',
    prompt: '──── From: bot:coordbot\n请推进本周增长复盘',
    lastAssistantMessage: '等待主人确认执行方案。',
    updatedAt: tNow - 15_000,
    stateStartedAt: tNow - 15_000
  }

  const sessionsRef = {
    list: [parentLockedBot, settledCrossBotSubtask, targetWorkingChat, answerTargetBotChat]
  }
  const needsYouRef: { list: NeedsYouItem[] } = { list: [] }

  const makeFacts = (nowMs: number) => {
    const delegations: RawDockDelegation[] = [
      {
        source: PARENT_BOT,
        target: SETTLED_SUBTASK,
        lastAt: tDispatch,
        messageId: 'msg_settled_5799875c',
        purpose: 'handoff',
        hasReply: true,
        repliedAt: tEnded - 2_000,
        endedAt: tEnded,
        createdAt: tDispatch
      }
    ]
    const botItems: RawBotItemChatState[] = [
      {
        uid: 'item-571',
        number: 571,
        chatId: PARENT_BOT,
        status: 'working',
        title: '排查 Board Pro 待处理闪现根因',
        updatedAt: tNow - 20_000
      }
    ]
    return buildCollectedWorldFacts({
      capturedAt: nowMs,
      partialSnapshot: false,
      sessions: sessionsRef.list,
      dockDelegations: delegations,
      botItemChatStates: botItems,
      needsYouItems: needsYouRef.list
    })
  }

  const cli = makeMockCli(sessionsRef, needsYouRef)
  cli.listSessionsWithMeta = async () => {
    const nowMs = Date.now()
    return {
      sessions: sessionsRef.list,
      partialSnapshot: false,
      capturedAt: nowMs,
      facts: makeFacts(nowMs)
    }
  }
  cli.renameSessionTitle = async () => true
  cli.readSessionTranscript = async () => [
    { role: 'user', text: '排查 Board Pro 待处理闪现并执行局部原位 patch 修复' },
    { role: 'assistant', text: '已定位到 lastCollectedFacts 置空导致回退有损适配器。' }
  ]
  workerModule.__setTitleGeneratorForTests(async () => '修复 Board Pro 闪现')
  workerModule.__setCliAdapterForTests(cli)

  const host = mockHost({
    settings: { language: 'zh', seedExistingDoneOnFirstRun: false },
    results: {
      'workspace.readContext': { workspaceId: 'folder:coordbot', branch: '', displayName: '协调助手', terminals: [] },
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.open': { opened: true }
    }
  })

  const assertInvariantSnapshot = (
    snap: ReturnType<typeof Object.assign> | undefined,
    expectedDoneCount: number,
    phaseLabel: string
  ) => {
    assert.ok(snap, `${phaseLabel}: snapshot must be present`)
    assert.equal(snap.counts.review, 0, `${phaseLabel}: counts.review MUST remain 0 (no phantom flash)`)
    assert.equal(
      snap.cards.some((c: { id: string; bucket: string }) => c.id === SETTLED_SUBTASK && c.bucket === 'review'),
      false,
      `${phaseLabel}: settled cross-Bot subtask MUST NOT resurrect into review`
    )
    assert.equal(
      snap.cards.find((c: { id: string }) => c.id === SETTLED_SUBTASK)?.bucket,
      'done',
      `${phaseLabel}: settled cross-Bot subtask MUST remain in done`
    )
    assert.equal(
      snap.cards.find((c: { id: string }) => c.id === PARENT_BOT)?.bucket,
      'working',
      `${phaseLabel}: item-locked rawState=done parent Bot MUST stay locked in working`
    )
    assert.equal(
      snap.counts.done,
      expectedDoneCount,
      `${phaseLabel}: done count MUST NOT jitter`
    )
  }

  const worker = await mountWorker(workerModule, { host })
  try {
    // Baseline slow refresh establishes authoritative `lastCollectedFacts`.
    const baseSnap = await worker.request('board.get', { refresh: true, track: 'slow' })
    const baselineDone = baseSnap.counts.done
    assertInvariantSnapshot(baseSnap, baselineDone, 'baseline')
    assert.ok(workerModule.__getLastCollectedFactsForTests(), 'baseline must populate lastCollectedFacts')
    const postedStartIdx = worker.posts.length

    // 1. `retitleSessionById` (via `title.retitle`, nativeSynced = true)
    const retitleRes = await worker.request('title.retitle', { sessionId: TARGET_BOT_TOPIC, force: true })
    assert.equal(retitleRes.ok, true)
    const factsAfterRetitle = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterRetitle, 'retitleSessionById MUST NOT null out lastCollectedFacts')
    const factAfterRetitle = factsAfterRetitle.rawSessions.find((s) => s.rawId === TARGET_BOT_TOPIC)
    assert.equal(factAfterRetitle?.title, '修复 Board Pro 闪现')
    assert.equal(factAfterRetitle?.activityTitle, '修复 Board Pro 闪现')
    assertInvariantSnapshot(retitleRes.snapshot, baselineDone, 'retitleSessionById')

    // 2. `renameCardTitleById` (via `title.rename`, nativeSynced = true)
    const renameRes = await worker.request('title.rename', {
      cardId: TARGET_BOT_TOPIC,
      title: '手动确认：原位 Patch 修复'
    })
    assert.equal(renameRes.ok, true)
    const factsAfterRename = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterRename, 'renameCardTitleById MUST NOT null out lastCollectedFacts')
    const factAfterRename = factsAfterRename.rawSessions.find((s) => s.rawId === TARGET_BOT_TOPIC)
    assert.equal(factAfterRename?.title, '手动确认：原位 Patch 修复')
    assert.equal(factAfterRename?.activityTitle, '手动确认：原位 Patch 修复')
    assertInvariantSnapshot(renameRes.snapshot, baselineDone, 'renameCardTitleById')

    // 3. `card.reply` (after target enters network interruption, reply clears interruption/userCancelled in place)
    sessionsRef.list = sessionsRef.list.map((s) =>
      s.id === TARGET_BOT_TOPIC
        ? {
            ...s,
            rawState: 'done',
            interruption: { kind: 'network', label: 'Network error', detail: 'transient' },
            userCancelled: true,
            updatedAt: Date.now()
          }
        : s
    )
    await worker.request('board.get', { refresh: true, track: 'fast' })
    const replyRes = await worker.request('card.reply', {
      id: TARGET_BOT_TOPIC,
      text: '按最小修复方案直接落地'
    })
    assert.equal(replyRes.ok, true)
    const factsAfterReply = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterReply, 'card.reply MUST NOT null out lastCollectedFacts')
    const factAfterReply = factsAfterReply.rawSessions.find((s) => s.rawId === TARGET_BOT_TOPIC)
    assert.equal(factAfterReply?.rawState, 'working')
    assert.equal(factAfterReply?.interruption, null)
    assert.equal(factAfterReply?.userCancelled, false)
    assert.equal(factAfterReply?.prompt, '按最小修复方案直接落地')
    assert.equal(factAfterReply?.hadHumanInteraction, true)
    assertInvariantSnapshot(replyRes.snapshot, baselineDone, 'card.reply')

    // 4. `executeResumeInPlace` (via `card.resume` after interruption)
    sessionsRef.list = sessionsRef.list.map((s) =>
      s.id === TARGET_BOT_TOPIC
        ? {
            ...s,
            rawState: 'done',
            interruption: { kind: 'cancelled', label: 'Cancelled', detail: 'interrupted' },
            userCancelled: true,
            updatedAt: Date.now()
          }
        : s
    )
    await worker.request('board.get', { refresh: true, track: 'fast' })
    const resumeRes = await worker.request('card.resume', { id: TARGET_BOT_TOPIC })
    assert.equal(resumeRes.ok, true)
    const factsAfterResume = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterResume, 'executeResumeInPlace MUST NOT null out lastCollectedFacts')
    const factAfterResume = factsAfterResume.rawSessions.find((s) => s.rawId === TARGET_BOT_TOPIC)
    assert.equal(factAfterResume?.rawState, 'working')
    assert.equal(factAfterResume?.interruption, null)
    assert.equal(factAfterResume?.userCancelled, false)
    assert.equal(factAfterResume?.hadHumanInteraction, true)
    assertInvariantSnapshot(resumeRes.snapshot, baselineDone, 'executeResumeInPlace')

    // Restore TARGET_BOT_TOPIC as clean working in sessionsRef before subsequent refreshes.
    sessionsRef.list = sessionsRef.list.map((s) =>
      s.id === TARGET_BOT_TOPIC
        ? { ...s, rawState: 'working', interruption: undefined, userCancelled: undefined, updatedAt: Date.now() }
        : s
    )

    // 5. `item.answer` (matched live Bot session path)
    needsYouRef.list = [
      {
        id: 'item:601',
        number: 601,
        uid: 'uid-item-601',
        botName: '分析助手',
        title: '确认本周增长复盘优先级',
        context: '请确认执行顺序',
        chatId: ANSWER_BOT_CHAT,
        chatTitle: '分析助手专项跟进',
        updatedAt: Date.now(),
        version: 1,
        questions: [{ prompt: '优先哪一项？', options: [{ label: '先做 A' }, { label: '先做 B' }] }]
      }
    ]
    await worker.request('board.get', { refresh: true, track: 'fast' })
    const answerMatchedRes = await worker.request('item.answer', {
      id: 'item:601',
      answer: '先做 A'
    })
    assert.equal(answerMatchedRes.ok, true)
    const factsAfterAnswerMatched = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterAnswerMatched, 'item.answer (matched) MUST NOT null out lastCollectedFacts')
    const factAfterAnswerMatched = factsAfterAnswerMatched.rawSessions.find((s) => s.rawId === ANSWER_BOT_CHAT)
    assert.equal(factAfterAnswerMatched?.rawState, 'working')
    assert.equal(factAfterAnswerMatched?.interruption, null)
    assert.equal(factAfterAnswerMatched?.userCancelled, false)
    assert.equal(factAfterAnswerMatched?.hadHumanInteraction, false, 'item.answer must not flip non-human topic flag')
    assertInvariantSnapshot(answerMatchedRes.snapshot, baselineDone, 'item.answer (matched)')

    // 6. `markOptimisticWorkingSession` (via `item.answer` targeting a cold Bot session absent from liveSessions)
    needsYouRef.list = [
      {
        id: 'item:602',
        number: 602,
        uid: 'uid-item-602',
        botName: '冷启动助手',
        title: '冷启动新会话拍板',
        context: '等待首次拍板',
        chatId: COLD_BOT_CHAT,
        chatTitle: '冷启动专项会话',
        updatedAt: Date.now(),
        version: 1,
        questions: [{ prompt: '是否立即启动？', options: [{ label: '立即启动' }] }]
      }
    ]
    await worker.request('board.get', { refresh: true, track: 'fast' })
    const answerColdRes = await worker.request('item.answer', {
      id: 'item:602',
      answer: '立即启动'
    })
    assert.equal(answerColdRes.ok, true)
    const factsAfterOptimistic = workerModule.__getLastCollectedFactsForTests()
    assert.ok(factsAfterOptimistic, 'markOptimisticWorkingSession MUST NOT null out lastCollectedFacts')
    const appendedColdFact = factsAfterOptimistic.rawSessions.find((s) => s.rawId === COLD_BOT_CHAT)
    assert.ok(appendedColdFact, 'markOptimisticWorkingSession MUST append a structured CollectedSessionFact')
    assert.equal(appendedColdFact.rawState, 'working')
    assert.equal(appendedColdFact.isBotChat, true)
    assert.equal(appendedColdFact.origin, 'bot_topic')
    assert.equal(factsAfterOptimistic.crossBotEdges.length, 1, 'existing crossBotEdges MUST be preserved intact')
    assert.equal(
      factsAfterOptimistic.rawSessions.find((s) => s.rawId === PARENT_BOT)?.activeWorkingItemCount,
      1,
      'other sessions activeWorkingItemCount MUST be preserved intact'
    )
    assertInvariantSnapshot(answerColdRes.snapshot, baselineDone, 'markOptimisticWorkingSession')

    // Verify zero `board.changed` pushes ever flashed `SETTLED_SUBTASK` into review or dropped `PARENT_BOT` from working.
    const boardPushes = worker.posts
      .slice(postedStartIdx)
      .filter((p) => p.event === 'board.changed')
      .map((p) => p.payload as { counts: { review: number; done: number }; cards: Array<{ id: string; bucket: string }> })
    assert.ok(boardPushes.length >= 6, 'expected board.changed pushes for all 6 mutations')
    for (const pushed of boardPushes) {
      assert.equal(
        pushed.cards.some((c) => c.id === SETTLED_SUBTASK && c.bucket === 'review'),
        false,
        'no pushed BoardSnapshot may ever resurrect settled cross-Bot subtask into review'
      )
      assert.equal(
        pushed.cards.find((c) => c.id === PARENT_BOT)?.bucket,
        'working',
        'no pushed BoardSnapshot may ever drop item-locked parent Bot from working'
      )
      assert.equal(pushed.counts.done, baselineDone, 'done count across all pushed snapshots must have zero jitter')
    }
  } finally {
    await worker.deactivate()
  }
})

test('v0.10.27 single-track cold-boot safety: before first authoritative CollectedWorldFacts arrives, board.get and room.get stay in safe empty state without lossy fallback or ledger corruption', async () => {
  const tNow = Date.now()
  const settledSession: LiveSession = {
    id: 'cold-boot-settled-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'wt-1',
    workspace: 'board-pro',
    repo: 'board-pro',
    paneKey: 'pane-cold-1',
    title: '冷启动恢复测试会话',
    prompt: '核验冷启动安全态',
    lastAssistantMessage: '已完成核验。',
    updatedAt: tNow - 5_000,
    stateStartedAt: tNow - 5_000
  }
  let failCollection = true
  const sessionsRef = { list: [settledSession] }
  const baseCli = makeMockCli(sessionsRef)
  workerModule.__setCliAdapterForTests({
    ...baseCli,
    async listSessionsWithMeta(opts) {
      if (failCollection) throw new Error('collector warming up')
      return baseCli.listSessionsWithMeta(opts)
    }
  })

  const host = mockHost({ settings: { language: 'zh', seedExistingDoneOnFirstRun: true } })
  const worker = await mountWorker(workerModule, { host })
  try {
    // 1. First authoritative collection fails -> lastCollectedFacts remains null; board.get & room.get return safe empty state.
    const coldSnap = await worker.request('board.get', { refresh: true })
    assert.ok(coldSnap.error?.includes('collector warming up'))
    assert.equal(workerModule.__getLastCollectedFactsForTests(), null)
    assert.equal(coldSnap.counts.review, 0)
    assert.equal(coldSnap.counts.working, 0)
    assert.equal(coldSnap.counts.done, 0)

    const coldRoom = await worker.request('room.get', {})
    assert.equal(coldRoom.totals.working, 0)
    assert.equal(coldRoom.standaloneWorkers.length, 0)

    // 2. Once authoritative collection succeeds, worker populates lastCollectedFacts and derives canonical state cleanly.
    failCollection = false
    const liveSnap = await worker.request('board.get', { refresh: true })
    assert.equal(liveSnap.error, null)
    assert.ok(workerModule.__getLastCollectedFactsForTests(), 'recovered collection must populate lastCollectedFacts')
    assert.equal(liveSnap.counts.done, 1)
    assert.equal(liveSnap.counts.review, 0)
  } finally {
    await worker.deactivate()
  }
})

test('worklog.aiSummarizeWithAgent persists full >50KB context to disk and dispatches <=3800-char prompt across all Agents and ranges without hitting Orca 4096-char limit', async () => {
  const now = Date.now()
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = new Date(now)
  const todayStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const entries: Record<string, unknown> = {}
  for (let i = 1; i <= 210; i += 1) {
    const id = `wl-heavy-${String(i).padStart(3, '0')}`
    entries[id] = {
      id,
      sessionId: id,
      date: todayStr,
      at: now - i * 10_000,
      kind: 'session',
      source: 'completed',
      project: `proj-${(i % 6) + 1}`,
      workspace: `ws-${(i % 6) + 1}`,
      agent: i % 2 === 0 ? 'antigravity' : 'codex',
      title: `今日重负载交付任务 #${i}：全链路核验与发布收口`,
      summary: `完整任务摘要 #${i}：涵盖核心模块重构、全量门禁单测、跨 Bot 协同排查与本机热装真机验收全过程记录，确保所有上下文完整落盘（VERIFY_ROW_${i}）。`
    }
    if (i <= 75) {
      const subId = `wl-sub-${String(i).padStart(3, '0')}`
      entries[subId] = {
        id: subId,
        sessionId: subId,
        date: todayStr,
        at: now - i * 10_000 + 1000,
        kind: 'session',
        source: 'completed',
        project: `proj-${(i % 6) + 1}`,
        workspace: `ws-${(i % 6) + 1}`,
        agent: 'claude',
        title: `任务：协同子任务 #${i}`,
        summary: `协同子任务 #${i} 完成验收。`,
        isSubtask: true,
        parentSessionId: id
      }
    }
  }

  const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-worker-summary-'))
  const launchedCalls: Array<{ workspaceId: string; agent: string; prompt: string }> = []
  const cli = makeMockCli({ list: [] })
  workerModule.__setCliAdapterForTests(cli)
  workerModule.__setSummaryContextDirForTests(tmpDir)

  const host = mockHost({
    settings: { language: 'zh' },
    storage: {
      'worklog-store-v1': JSON.parse(JSON.stringify({ version: 1, entries }))
    },
    results: {
      'workspace.readContext': { workspaceId: 'ws-main', branch: 'main', displayName: 'board-pro', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-main', kind: 'folder', name: 'board-pro', project: 'board-pro', path: '/tmp/ws', branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'agent.launch': (params: { workspaceId: string; agent: string; prompt?: string }) => {
        const prompt = params.prompt ?? ''
        // Enforce exact Orca Host schema limit (<= 4096 chars) to prove the bug is permanently fixed.
        if (prompt.length > 4096) {
          throw new Error('prompt: Too big: expected string to have <=4096 characters')
        }
        launchedCalls.push({ workspaceId: params.workspaceId, agent: params.agent, prompt })
        return { terminalId: `term-${launchedCalls.length}` }
      }
    }
  })

  const worker = await mountWorker(workerModule, { host })
  try {
    const cases: Array<{ agent: string; range: 'today' | '7d' | 'date'; date?: string }> = [
      { agent: 'antigravity', range: 'today' },
      { agent: 'codex', range: '7d' },
      { agent: 'claude', range: 'date', date: todayStr }
    ]

    for (const tc of cases) {
      const res = await worker.request('worklog.aiSummarizeWithAgent', {
        range: tc.range,
        ...(tc.date ? { date: tc.date } : {}),
        agent: tc.agent
      })
      assert.equal(res.ok, true, `${tc.agent}/${tc.range} must succeed without 4096-char error: ${res.message}`)
      assert.ok(res.contextFilePath && res.contextFilePath.startsWith(tmpDir), 'must persist context inside summary dir')
      assert.ok(typeof res.promptLength === 'number' && res.promptLength <= 3800, 'promptLength must be <= 3800')

      const diskContent = readFileSync(res.contextFilePath!, 'utf8')
      assert.ok(Buffer.byteLength(diskContent, 'utf8') > 50 * 1024, 'persisted context file must exceed 50 KB untruncated')
      assert.ok(diskContent.includes('VERIFY_ROW_1'), 'row 1 must be present on disk')
      assert.ok(diskContent.includes('VERIFY_ROW_210'), 'row 210 must be present on disk')
      assert.ok(diskContent.includes('subtasks=75'), 'all 75 subtasks must be accounted for on disk')

      const lastCall = launchedCalls[launchedCalls.length - 1]
      assert.equal(lastCall.agent, tc.agent)
      assert.ok(lastCall.prompt.length <= 3800, 'dispatched prompt must be <= 3800 chars')
      assert.ok(lastCall.prompt.includes(res.contextFilePath!), 'dispatched prompt must include exact absolute contextFilePath')
    }
    assert.equal(launchedCalls.length, 3)
  } finally {
    await worker.deactivate()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
