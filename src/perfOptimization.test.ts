import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import { clearActiveChatProbeCacheForTests, matchActiveSessionByTab } from './activeChatProbe'
import { buildCollectedWorldFacts, type OrcaCliAdapter } from './orcaCli'
import type { LiveSession } from './protocol'
import { collectedFactsToRawWorldSnapshot, createEmptyCarryState, emptyLedgerV3 } from './domain/index'
import {
  clearCardDerivedCacheForTests,
  completeSessionIntent,
  deriveBoardState,
  getCardDerivedCacheStats,
  projectBoardSnapshotData
} from './state'
import * as workerModule from './worker'

afterEach(() => {
  clearCardDerivedCacheForTests()
  clearActiveChatProbeCacheForTests()
  workerModule.__setCliAdapterForTests(null)
  workerModule.__setLegacyDataDirForTests(undefined)
  workerModule.__setTitleGeneratorForTests(null)
  workerModule.__setStartupBootInTestsForTests(false)
})

function makeSession(i: number, overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    id: `chat:perf-${i}`,
    kind: 'chat',
    agent: i % 2 === 0 ? 'antigravity' : 'codex',
    rawState: 'done',
    worktreeId: `wt-${i % 4}`,
    workspace: `ws-${i % 4}`,
    repo: 'board-pro',
    paneKey: `pane-${i}`,
    title: `已完成任务 #${i}`,
    prompt: `──── From: ORCA_SESSION_ID:11111111 ────\nSubject: 优化 #${i}\n\n请排查第 ${i} 号任务在切换已完成列表时的卡顿问题并给出压测结论。`,
    lastAssistantMessage: `已完成第 ${i} 号任务的虚拟滚动与回流优化，查看 [报告](file:///tmp/r-${i}.md)。`,
    updatedAt: 1_760_000_000_000 - i * 60_000,
    activeChildCount: 0,
    hasLiveParent: false,
    ...overrides
  }
}

describe('perfOptimization — 后端派生字段缓存、指纹缓存与无变化轮询去重', () => {
  test('state.projectBoardSnapshotData 派生预览与哈希缓存命中且输出与冷算 100% 逐字一致', () => {
    clearCardDerivedCacheForTests()
    const now = 1_760_000_000_000
    const sessions = Array.from({ length: 60 }, (_, i) => makeSession(i))
    let ledger = emptyLedgerV3(true)
    for (const s of sessions) {
      ledger = completeSessionIntent(
        ledger,
        { id: s.id, reply: s.lastAssistantMessage, prompt: s.prompt, updatedAt: s.updatedAt },
        now
      )
    }
    const world = collectedFactsToRawWorldSnapshot(
      buildCollectedWorldFacts({ capturedAt: now, partialSnapshot: false, sessions }),
      { liveSessions: sessions, capturedAt: now }
    )
    const derived = deriveBoardState(world, ledger, createEmptyCarryState(), { now })

    const cold = projectBoardSnapshotData(derived.model, { hiddenWorkspaces: [] })
    const afterCold = getCardDerivedCacheStats()
    assert.equal(afterCold.hits, 0)
    assert.ok(afterCold.misses >= 120)

    // 二次构建：全部 60 个会话的 promptPreview / replyPreview / replyHash 100% 命中缓存
    const warm = projectBoardSnapshotData(derived.model, { hiddenWorkspaces: [] })
    const afterWarm = getCardDerivedCacheStats()
    assert.ok(afterWarm.hits >= 120)
    assert.equal(afterWarm.misses, afterCold.misses)
    assert.deepEqual(warm.cards, cold.cards)

    // 若其中 1 个会话文本更新，立即计算新值不返回旧缓存
    const mutated = sessions.map((s, idx) =>
      idx === 0 ? { ...s, lastAssistantMessage: '全新的二次回复内容，用于校验缓存不会陈旧。' } : s
    )
    const mutWorld = collectedFactsToRawWorldSnapshot(
      buildCollectedWorldFacts({ capturedAt: now + 1000, partialSnapshot: false, sessions: mutated }),
      { liveSessions: mutated, capturedAt: now + 1000 }
    )
    const mutDerived = deriveBoardState(mutWorld, ledger, derived.carryState, { now: now + 1000 })
    const afterMut = projectBoardSnapshotData(mutDerived.model, { hiddenWorkspaces: [] })
    assert.equal(afterMut.cards.find((c) => c.id === 'chat:perf-0')?.replyPreview, '全新的二次回复内容，用于校验缓存不会陈旧。')
  })

  test('activeChatProbe.matchActiveSessionByTab 会话指纹缓存命中且随文本变动精准失效', () => {
    clearActiveChatProbeCacheForTests()
    const sessions = Array.from({ length: 40 }, (_, i) => makeSession(i))
    const target = sessions[17]
    const probe = {
      kind: 'chat_content' as const,
      messagePrompts: ['请排查第 17 号任务在切换已完成列表时的卡顿问题并给出压测结论。'],
      transcriptText: '已完成第 17 号任务的虚拟滚动与回流优化，查看 报告。'
    }

    assert.equal(matchActiveSessionByTab(sessions, target.worktreeId, target.workspace, probe), target.id)
    assert.equal(matchActiveSessionByTab(sessions, target.worktreeId, target.workspace, probe), target.id)

    // 修改 target 的文本后不再误命中旧指纹
    const mutated = sessions.map((s) =>
      s.id === target.id
        ? { ...s, prompt: '完全无关的新提问内容', lastAssistantMessage: '完全无关的新回复内容', title: '无关标题' }
        : s
    )
    assert.equal(matchActiveSessionByTab(mutated, target.worktreeId, target.workspace, probe), null)
  })

  test('worker 重复无变化轮询跳过广播推送与写盘，显式 panel.syncActiveChat 仍即时触发探测', async () => {
    const sessions = Array.from({ length: 50 }, (_, i) => makeSession(i))
    let probeCalls = 0
    const mockCli: OrcaCliAdapter = {
      async listSessionsWithMeta() {
        const nowMs = Date.now()
        return {
          sessions,
          partialSnapshot: false,
          capturedAt: nowMs,
          facts: buildCollectedWorldFacts({ capturedAt: nowMs, partialSnapshot: false, sessions })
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
        return { ok: true, text: 'ok' }
      },
      async probeActiveChatTab() {
        probeCalls += 1
        return {
          kind: 'chat_content',
          messagePrompts: ['请排查第 3 号任务在切换已完成列表时的卡顿问题并给出压测结论。'],
          transcriptText: '已完成第 3 号任务的虚拟滚动与回流优化，查看 报告。'
        }
      }
    }

    workerModule.__setCliAdapterForTests(mockCli)
    workerModule.__setLegacyDataDirForTests(null)
    workerModule.__setStartupBootInTestsForTests(false)

    const host = mockHost({ settings: { seedExistingDoneOnFirstRun: true } })
    const mounted = await mountWorker(workerModule, { host })
    try {
      // 首次拉取建基线
      const first = await mounted.request('board.get', { refresh: true })
      assert.equal(first.counts.done, 50)

      const postsBefore = mounted.posts.filter((e) => e.event === 'board.changed').length
      const writesBefore = host.callsOf('storage.set').length
      const probesBefore = probeCalls

      // 连续 3 次无变化刷新：0 次 board.changed 推送、0 次 storage.set 写盘、0 次额外探测
      await mounted.request('board.get', { refresh: true })
      await mounted.request('board.get', { refresh: true })
      await mounted.request('board.get', { refresh: true })

      assert.equal(mounted.posts.filter((e) => e.event === 'board.changed').length, postsBefore)
      assert.equal(host.callsOf('storage.set').length, writesBefore)
      assert.equal(probeCalls, probesBefore)

      // 显式 panel.syncActiveChat(force: true) 依然即时触发聚焦探测并精准匹配会话
      const syncRes = await mounted.request('panel.syncActiveChat', { force: true })
      assert.equal(syncRes.ok, true)
      assert.equal(syncRes.focusedSessionId, 'chat:perf-3')
      assert.equal(probeCalls, probesBefore + 1)
    } finally {
      await mounted.deactivate()
    }
  })
})
