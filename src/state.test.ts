import { assert, describe, test } from 'orca/testing'
import type { LiveSession, NeedsYouItem, NeedsYouReplyRoute } from './protocol'
import {
  INTERRUPTION_RECENCY_WINDOW_MS,
  OPEN_DISPATCH_INTERRUPTION_WINDOW_MS,
  applyTaskStepsLookupToCache,
  applyWorktreeHierarchy,
  type TaskStepsCacheEntry,
  detectSessionInterruption,
  extractSessionIdFromPaneKey,
  extractStructuredFromAskText,
  findChatElementInTree,
  findChatElementsInTree,
  formatSessionRef,
  isNeedsYouStatus,
  isTidyUpBotChat,
  isWorkerDispatchClosed,
  mergeBackfilledBotChats,
  parseDelegatedLaunchPrompt,
  parseInterAgentPrompt,
  parseNeedsYouItem,
  parsePendingQuestionPayload,
  parseTaskStepsPayload,
  shouldFallbackToNextClickCandidate,
  shouldHideStaleCompletedSteps,
  shouldHideStaleTaskSteps,
  shouldRetryClickWithRestoreWindow,
  syncCachedSessionTitle
} from './orcaCli'
import {
  COMPACT_AFTER_MS,
  MAX_TURN_SNAPSHOTS,
  MAX_TURN_SNAPSHOTS_PER_SESSION,
  TURN_SNAPSHOT_TTL_MS,
  archiveCard,
  archiveNeedsYouItem,
  buildCards,
  cleanPromptPreview,
  compactReply,
  computeActiveDescendantsByBareId,
  emptyStore,
  fitReviewStoreForStorageWithReport,
  interruptionSignature,
  isSameAckedInterruption,
  markCardDone,
  markCardWorking,
  markNeedsYouItemDone,
  normalizeStore,
  parseHiddenWorkspaces,
  purgeNonOwnerTurnSnapshots,
  reconcileNeedsYouItems,
  reconcileSessions,
  renameTurnSnapshot,
  reopenNeedsYouItem,
  resolveSessionCardDisplayTitle,
  snoozeCard,
  snoozeNeedsYouItem,
  reopenCardToReview,
  unarchiveCard,
  unarchiveNeedsYouItem
} from './state'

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

describe('review state machine', () => {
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

  test('first run seeds historical idle sessions into done while keeping working and waiting active', () => {
    const res = reconcileSessions(
      emptyStore(),
      [
        session({ id: 'old-done', rawState: 'done', updatedAt: 100 }),
        session({ id: 'active-work', rawState: 'working', updatedAt: 200 }),
        session({ id: 'needs-me', rawState: 'waiting', updatedAt: 300 })
      ],
      { now: 500, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(res.store.bootstrapped, true)
    assert.equal(res.store.records['old-done'].bucket, 'done')
    assert.equal(res.store.records['active-work'].bucket, 'working')
    assert.equal(res.store.records['needs-me'].bucket, 'review')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('working -> done automatically enters persistent review state and stays there across refreshes', () => {
    const sWorking = session({ id: 'task-1', rawState: 'working', updatedAt: 1000, lastAssistantMessage: '' })
    const step1 = reconcileSessions(emptyStore(), [sWorking], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['task-1'].bucket, 'working')

    const sReplied = session({ id: 'task-1', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '已完成初稿' })
    const step2 = reconcileSessions(step1.store, [sReplied], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['task-1'].bucket, 'review')
    assert.equal(step2.newlyInReview.length, 1)

    // Subsequent refreshes never auto-clear review.
    const step3 = reconcileSessions(step2.store, [sReplied], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['task-1'].bucket, 'review')
    assert.equal(step3.newlyInReview.length, 0)
  })

  test('manual done persists until a newer reply arrives or user reopens', () => {
    const s1 = session({ id: 'task-2', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '第一版回复' })
    const seeded = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(seeded.store.records['task-2'].bucket, 'review')

    const doneStore = markCardDone(seeded.store, s1, 3000)
    assert.equal(doneStore.records['task-2'].bucket, 'done')

    // Same reply stays done.
    const stillDone = reconcileSessions(doneStore, [s1], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(stillDone.store.records['task-2'].bucket, 'done')

    // New reply automatically wakes back into review.
    const s2 = session({ id: 'task-2', rawState: 'done', updatedAt: 5000, lastAssistantMessage: '第二版修改已完成' })
    const backToReview = reconcileSessions(stillDone.store, [s2], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(backToReview.store.records['task-2'].bucket, 'review')
    assert.equal(backToReview.newlyInReview.length, 1)

    // Manual complete then manual reopen.
    const doneAgain = markCardDone(backToReview.store, s2, 6000)
    const reopened = reopenCardToReview(doneAgain, s2, 7000)
    assert.equal(reopened.records['task-2'].bucket, 'review')
  })

  test('sending a reply moves card back to working and next done enters review', () => {
    const s1 = session({ id: 'task-3', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '初稿完成' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)
    assert.equal(workingStore.records['task-3'].bucket, 'working')

    const s2 = session({ id: 'task-3', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '按反馈改好了' })
    const back = reconcileSessions(workingStore, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(back.store.records['task-3'].bucket, 'review')
  })

  test('buildCards filters hidden workspaces and prioritizes needs-decision cards', () => {
    const sessions = [
      session({ id: 'a', workspace: '前端改版', rawState: 'done', updatedAt: 5000 }),
      session({ id: 'b', workspace: '前端改版', rawState: 'blocked', updatedAt: 1000 }),
      session({ id: 'c', workspace: '归档项目', rawState: 'done', updatedAt: 9000 })
    ]
    const rec = reconcileSessions(emptyStore(), sessions, { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards, counts } = buildCards(rec.store, sessions, parseHiddenWorkspaces('归档项目，其他'))
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, 'b')
    assert.equal(cards[0].needsDecision, true)
    assert.equal(counts.review, 2)
  })

  test('quick-reply grace window prevents premature bounce back to review before Orca flips working', () => {
    const s1 = session({ id: 'task-race', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复内容' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    // 500ms later, Orca CLI still shows old `done` reply -> stays `working`!
    const stalePoll = reconcileSessions(workingStore, [s1], { now: 3500, seedExistingDoneOnFirstRun: true })
    assert.equal(stalePoll.store.records['task-race'].bucket, 'working')
    assert.equal(stalePoll.newlyInReview.length, 0)

    // Once new reply arrives even quickly, immediately moves to `review`.
    const s2 = session({ id: 'task-race', rawState: 'done', updatedAt: 4000, lastAssistantMessage: '新回复内容' })
    const freshPoll = reconcileSessions(stalePoll.store, [s2], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(freshPoll.store.records['task-race'].bucket, 'review')
    assert.equal(freshPoll.newlyInReview.length, 1)
  })

  test('empty cold-boot list does not poison bootstrapped state', () => {
    const cold = reconcileSessions(emptyStore(), [], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(cold.store.bootstrapped, false)

    const hydrated = reconcileSessions(cold.store, [session({ id: 'old-1', rawState: 'done', updatedAt: 500 })], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(hydrated.store.bootstrapped, true)
    assert.equal(hydrated.store.records['old-1'].bucket, 'done')
    assert.equal(hydrated.newlyInReview.length, 0)
  })

  test('completed session with missing updatedAt (0) does not resurrect into review', () => {
    const s = session({ id: 'no-ts', rawState: 'done', updatedAt: 0, lastAssistantMessage: '稳定回复' })
    const init = reconcileSessions(emptyStore(), [s], { now: 1000, seedExistingDoneOnFirstRun: false })
    const done = markCardDone(init.store, s, 2000)

    const next = reconcileSessions(done, [s], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(next.store.records['no-ts'].bucket, 'done')
    assert.equal(next.newlyInReview.length, 0)
  })

  test('quick-reply grace expiry restores review quietly without duplicate notification', () => {
    const s1 = session({ id: 'task-exp', rawState: 'done', updatedAt: 2000, lastAssistantMessage: '旧回复' })
    const init = reconcileSessions(emptyStore(), [s1], { now: 2000, seedExistingDoneOnFirstRun: false })
    const workingStore = markCardWorking(init.store, s1, 3000)

    const afterExpiry = reconcileSessions(workingStore, [s1], { now: 30_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterExpiry.store.records['task-exp'].bucket, 'review')
    assert.equal(afterExpiry.newlyInReview.length, 0)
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

  test('coordinator with active child workers stays in working during interim progress replies until final synthesis finishes', () => {
    // 1. Coordinator finishes an interim turn while child worker is still running -> stays in working, NOT review!
    const interimCoord = session({
      id: 'coord-1',
      rawState: 'done',
      activeChildCount: 1,
      updatedAt: 2000,
      lastAssistantMessage: '模块 B 已交卷，继续等待模块 A 交卷。'
    })
    const step1 = reconcileSessions(emptyStore(), [interimCoord], { now: 2000, seedExistingDoneOnFirstRun: false })
    assert.equal(step1.store.records['coord-1'].bucket, 'working')
    assert.equal(step1.newlyInReview.length, 0)

    // 2. Child just finished (activeChildCount -> 0), before coordinator wakes up -> handoff grace keeps it in working!
    const handoffGap = session({ ...interimCoord, activeChildCount: 0 })
    const step2 = reconcileSessions(step1.store, [handoffGap], { now: 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(step2.store.records['coord-1'].bucket, 'working')
    assert.equal(step2.newlyInReview.length, 0)

    // 3. Coordinator wakes up (working), then finishes final consolidated summary -> NOW enters review!
    const waking = session({ ...handoffGap, rawState: 'working', updatedAt: 7000 })
    const step3 = reconcileSessions(step2.store, [waking], { now: 7000, seedExistingDoneOnFirstRun: true })
    assert.equal(step3.store.records['coord-1'].bucket, 'working')

    const finalDone = session({
      ...waking,
      rawState: 'done',
      updatedAt: 9000,
      lastAssistantMessage: '全部模块已完成合并与三方终审，交付汇总如下。'
    })
    const step4 = reconcileSessions(step3.store, [finalDone], { now: 9000, seedExistingDoneOnFirstRun: true })
    assert.equal(step4.store.records['coord-1'].bucket, 'review')
    assert.equal(step4.newlyInReview.length, 1)
  })

  test('subordinate dispatched worker finishing goes to done while blocked subordinate surfaces in review', () => {
    const workerRunning = session({ id: 'sub-1', rawState: 'working', hasLiveParent: true, updatedAt: 1000 })
    const s1 = reconcileSessions(emptyStore(), [workerRunning], { now: 1000, seedExistingDoneOnFirstRun: true })
    assert.equal(s1.store.records['sub-1'].bucket, 'working')

    // Subordinate finishes and hands back to live coordinator -> should NOT spam user review queue.
    const workerDone = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 2000, lastAssistantMessage: '已交卷' })
    const s2 = reconcileSessions(s1.store, [workerDone], { now: 2000, seedExistingDoneOnFirstRun: true })
    assert.equal(s2.store.records['sub-1'].bucket, 'done')
    assert.equal(s2.newlyInReview.length, 0)

    // Subordinate hits permission block -> MUST surface in review immediately.
    const workerBlocked = session({ id: 'sub-1', rawState: 'blocked', hasLiveParent: true, updatedAt: 3000 })
    const s3 = reconcileSessions(s2.store, [workerBlocked], { now: 3000, seedExistingDoneOnFirstRun: true })
    assert.equal(s3.store.records['sub-1'].bucket, 'review')
    assert.equal(s3.newlyInReview.length, 1)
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

  test('bot-delegated chain routes review to the Bot only and keeps Bot working while delegated peers run', () => {
    const botId = '10000001-1111-4111-8111-000000000001'
    const leadId = '10000001-1111-4111-8111-000000000002'
    const siteId = '10000001-1111-4111-8111-000000000003'

    // Step 1: Bot sent question to 架构主控; Bot paused while 架构主控 is actively working on it.
    const step1Sessions = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 1_000_000 }),
        session({ id: leadId, paneKey: 'p-lead', workspace: '架构设计', title: '架构主控', rawState: 'working', updatedAt: 1_005_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', prompt: '帮我统筹架构与官网改版' }]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'working',
              stateStartedAt: 1_001_000,
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 统筹架构`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        }
      ]
    )
    const bot1 = step1Sessions.find((s) => s.id === botId)!
    const lead1 = step1Sessions.find((s) => s.id === leadId)!
    assert.equal(bot1.activeChildCount, 1)
    assert.equal(lead1.delegatedReviewerName, '总控助手')

    const r1 = reconcileSessions(emptyStore(), step1Sessions, { now: 1_005_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[leadId].bucket, 'working')

    // Step 2: 架构主控 replied status to 总控助手, handed off to 官网主控, then received status back from 官网主控.
    // 总控助手 woke up, synthesized, and finished for human review.
    const step2Sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 1_100_000,
          lastAssistantMessage: '两路跨工作区主控都已核验完成，汇总如下。'
        }),
        session({
          id: leadId,
          paneKey: 'p-lead',
          workspace: '架构设计',
          title: '架构主控',
          rawState: 'done',
          updatedAt: 1_650_000,
          lastAssistantMessage: '官网主控已经按清单完成合流。'
        }),
        session({
          id: siteId,
          paneKey: 'p-site',
          workspace: '文档站',
          title: '文档站改版盘点',
          rawState: 'done',
          updatedAt: 1_645_000,
          lastAssistantMessage: '已按发布清单完成合流并回传架构主控。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          displayName: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (status) ──── Re: 统筹`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: leadId,
              paneKey: 'p-lead',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${siteId.toUpperCase()} (orca_session_id:${siteId}) (status) ──── Re: 文档站`
            },
            {
              orcaSessionId: siteId,
              paneKey: 'p-site',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${leadId.toUpperCase()} (orca_session_id:${leadId}) (handoff) ──── 文档站`
            }
          ]
        }
      ],
      [
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_000_500).toISOString()
        },
        {
          id: 'm2',
          type: 'status',
          from_handle: `orca_session_id:${leadId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(1_080_000).toISOString()
        },
        {
          id: 'm3',
          type: 'status',
          from_handle: `orca_session_id:${siteId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(1_644_000).toISOString()
        }
      ]
    )

    const r2 = reconcileSessions(r1.store, step2Sessions, { now: 1_660_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[botId].bucket, 'review')
    assert.equal(r2.store.records[leadId].bucket, 'done')
    assert.equal(r2.store.records[siteId].bucket, 'done')
  })

  test('resident session switches cleanly from Bot-delegated reply to direct human turn', () => {
    const botId = '20000001-1111-4111-8111-000000000001'
    const feId = '20000001-1111-4111-8111-000000000002'

    // 1. 前端主控 completes a task delegated by 总控助手 and sends status back -> stays in done, NOT review.
    const delegatedDone = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'done', updatedAt: 2_005_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 竞品深拆`
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), delegatedDone, { now: 2_006_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[feId].bucket, 'done')

    // 2. Later, user directly types into 前端主控 -> working -> done MUST enter review!
    const humanWorking = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 2_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 2_500_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 2_490_000,
              prompt: '我觉得专门的竞品调研应该单独开一个会话来完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-fe',
          type: 'status',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(2_004_000).toISOString()
        }
      ]
    )
    const r2 = reconcileSessions(r1.store, humanWorking, { now: 2_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[feId].bucket, 'working')

    const humanDone = humanWorking.map((s) =>
      s.id === feId ? { ...s, rawState: 'done' as const, updatedAt: 2_560_000, lastAssistantMessage: '调研会话拆法已定。' } : s
    )
    const r3 = reconcileSessions(r2.store, humanDone, { now: 2_560_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'review')
    assert.equal(r3.newlyInReview.length, 1)
  })

  test('spawned coordinator replying status stays out of review while top-level human coordinator receiving worker_done enters review', () => {
    const leadId = '30000001-1111-4111-8111-000000000001'
    const workerCoordId = '30000001-1111-4111-8111-000000000002'
    const topCoordId = '30000001-1111-4111-8111-000000000003'

    const sessions = applyWorktreeHierarchy(
      [
        session({ id: leadId, paneKey: 'p-lead', title: '架构主控', rawState: 'done', updatedAt: 3_000_000 }),
        session({ id: workerCoordId, paneKey: 'p-wc', title: '路由模块主控', rawState: 'done', updatedAt: 3_084_000 }),
        session({ id: topCoordId, paneKey: 'p-top', title: '自动化部署规划', rawState: 'done', updatedAt: 3_100_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: leadId, paneKey: 'p-lead', state: 'done', prompt: '盘点架构' },
            {
              orcaSessionId: workerCoordId,
              paneKey: 'p-wc',
              state: 'done',
              prompt: '你是路由模块常驻主控，请先读取任务简报...'
            },
            {
              orcaSessionId: topCoordId,
              paneKey: 'p-top',
              state: 'done',
              prompt:
                '──── From: STRUCTWORKER_33333333-3333-4333-8333-333333333333 (structworker_33333333-3333-4333-8333-333333333333) (worker_done) ──── 收口完成'
            }
          ]
        }
      ],
      [
        {
          id: 'm-wc',
          type: 'status',
          from_handle: `orca_session_id:${workerCoordId}`,
          to_handle: `orca_session_id:${leadId}`,
          created_at: new Date(3_000_000).toISOString()
        },
        {
          id: 'm-dispatch',
          type: 'answer',
          from_handle: `orca_session_id:${topCoordId}`,
          to_handle: 'dispatch:ctx_sample_answer',
          created_at: new Date(3_050_000).toISOString()
        }
      ]
    )

    const r = reconcileSessions(emptyStore(), sessions, { now: 3_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r.store.records[workerCoordId].bucket, 'done')
    assert.equal(r.store.records[topCoordId].bucket, 'review')

    // Manual reopen on a delegated session must stay in review across refreshes.
    const wcSess = sessions.find((s) => s.id === workerCoordId)!
    const reopened = reopenCardToReview(r.store, wcSess, 3_120_000)
    const afterRefresh = reconcileSessions(reopened, sessions, { now: 3_130_000, seedExistingDoneOnFirstRun: true })
    assert.equal(afterRefresh.store.records[workerCoordId].bucket, 'review')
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

  test('coordinator/Bot answering subordinate question never inverts hierarchy or swallows final report', () => {
    const botId = '40000001-1111-4111-8111-000000000001'
    const workerId = '40000001-1111-4111-8111-000000000002'

    const sessions = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: 'p-bot',
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 5_060_000,
          lastAssistantMessage: '全部交付已汇总完毕。'
        }),
        session({
          id: workerId,
          paneKey: 'p-worker',
          workspace: '规则引擎',
          title: '模块A',
          rawState: 'done',
          updatedAt: 5_050_000,
          lastAssistantMessage: '已交卷给总控助手。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: 'p-bot',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${workerId.toUpperCase()} (orca_session_id:${workerId}) (status) ──── Re: 派活`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: workerId,
              paneKey: 'p-worker',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 派活`
            }
          ]
        }
      ],
      [
        // 1. Bot delegates to worker
        {
          id: 'm1',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_000_000).toISOString()
        },
        // 2. Subordinate asks Bot a mid-task clarification question
        {
          id: 'm2',
          type: 'question',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_010_000).toISOString()
        },
        // 3. Bot answers subordinate's clarification
        {
          id: 'm3',
          type: 'answer',
          thread_id: 'm2',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${workerId}`,
          created_at: new Date(5_015_000).toISOString()
        },
        // 4. Worker finishes and reports status back to Bot
        {
          id: 'm4',
          type: 'status',
          thread_id: 'm1',
          from_handle: `orca_session_id:${workerId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(5_049_000).toISOString()
        }
      ],
      5_065_000
    )

    const bot = sessions.find((s) => s.id === botId)!
    assert.equal(bot.lastOutgoingAgentReplyAt, undefined)
    assert.equal(bot.lastIncomingDelegationAt, undefined)

    const res = reconcileSessions(emptyStore(), sessions, { now: 5_065_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[botId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
  })

  test('interleaved mid-turn Bot injection never swallows an unanswered direct human question', () => {
    const botId = '50000001-1111-4111-8111-000000000001'
    const feId = '50000001-1111-4111-8111-000000000002'

    // 1. User directly starts a human turn on 前端主控
    const s1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_000_000 }),
        session({ id: feId, paneKey: 'p-fe', title: '前端主控', workspace: '前端改版', rawState: 'working', updatedAt: 6_010_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'working',
              stateStartedAt: 6_005_000,
              prompt: '专门的性能评测应该单独开一个会话并跑对照复核'
            }
          ]
        }
      ]
    )
    const r1 = reconcileSessions(emptyStore(), s1, { now: 6_010_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[feId].pendingHumanTurn, true)

    // 2. Mid-turn, 总控助手 injects a question via `run:run_fe` overwriting `prompt`, and 前端主控 replies status to 总控助手 while also answering user.
    const s2 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_060_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_055_000,
          lastAssistantMessage: '性能对照结果和总控助手的方案都已就绪。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 落地三项方案`
            }
          ]
        }
      ],
      [
        {
          id: 'm-run',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: 'run:run_fe',
          created_at: new Date(6_020_000).toISOString()
        },
        {
          id: 'm-rep',
          type: 'status',
          thread_id: 'm-run',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_054_000).toISOString()
        }
      ],
      6_065_000
    )
    const fe2 = s2.find((x) => x.id === feId)!
    // `run:run_fe` was inferred from thread_id!
    assert.equal(fe2.lastIncomingDelegationAt, 6_020_000)

    const r2 = reconcileSessions(r1.store, s2, { now: 6_065_000, seedExistingDoneOnFirstRun: true })
    // MUST enter review so user's direct question is NOT swallowed!
    assert.equal(r2.store.records[feId].bucket, 'review')

    // 3. After user clicks 确认完成, a subsequent pure Bot-only turn stays cleanly out of review.
    const afterDone = markCardDone(r2.store, fe2, 6_100_000)
    assert.equal(afterDone.records[feId].pendingHumanTurn, false)

    const s3 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', title: '总控助手', workspace: '总控助手', rawState: 'done', updatedAt: 6_200_000 }),
        session({
          id: feId,
          paneKey: 'p-fe',
          title: '前端主控',
          workspace: '前端改版',
          rawState: 'done',
          updatedAt: 6_210_000,
          lastAssistantMessage: '纯Bot任务已完成并回传。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: feId,
              paneKey: 'p-fe',
              state: 'done',
              prompt: `──── From: ORCA_SESSION_ID:${botId.toUpperCase()} (orca_session_id:${botId}) (question) ──── 纯Bot巡检`
            }
          ]
        }
      ],
      [
        {
          id: 'm-pure-q',
          type: 'question',
          from_handle: `orca_session_id:${botId}`,
          to_handle: `orca_session_id:${feId}`,
          created_at: new Date(6_200_000).toISOString()
        },
        {
          id: 'm-pure-s',
          type: 'status',
          thread_id: 'm-pure-q',
          from_handle: `orca_session_id:${feId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(6_209_000).toISOString()
        }
      ],
      6_215_000
    )
    const r3 = reconcileSessions(afterDone, s3, { now: 6_215_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[feId].bucket, 'done')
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

  test('hasLiveParent respects manual reopen, brand-new empty chats stay out of review, and long ellipsized tab titles still match', () => {
    const sub = session({ id: 'sub-1', rawState: 'done', hasLiveParent: true, updatedAt: 1000 })
    const emptyNew = session({ id: 'empty-1', rawState: 'done', lastAssistantMessage: '', updatedAt: 1000 })
    const r0 = reconcileSessions({ version: 1, bootstrapped: true, records: {} }, [sub, emptyNew], {
      now: 2000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r0.store.records['sub-1'].bucket, 'done')
    assert.equal(r0.store.records['empty-1'].bucket, 'done')
    assert.equal(r0.newlyInReview.length, 0)

    // Manual reopen on hasLiveParent subordinate persists across refreshes!
    const reopened = reopenCardToReview(r0.store, sub, 3000)
    const r1 = reconcileSessions(reopened, [sub, emptyNew], { now: 4000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['sub-1'].bucket, 'review')

    // Reopened card sorts to top of review by reviewSinceAt!
    const olderReview = session({ id: 'older-1', rawState: 'done', updatedAt: 2500 })
    const r2 = reconcileSessions(r1.store, [sub, olderReview], { now: 2600, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(r2.store, [sub, olderReview], [])
    assert.equal(cards[0].id, 'sub-1')

    // Ellipsized long title in crowded tab bar still matches!
    const longTitle = '04-构建三维场景渲染管线并多轮自动化视觉自查'
    const ellipsizedTree = `
      312 sortable 完成 04-构建三维场景渲染管线… 关闭选项卡 04-构建三维场景渲染管线…
    `
    assert.deepEqual(findChatElementInTree(ellipsizedTree, longTitle), { index: 312, via: 'tab' })
  })

  test('workers answering run:run_* coordinator mail or launched with task preamble stay out of review even after restart/inbox eviction, and stale sleeping chats or 1ms jitter never resurrect', () => {
    const runWorkerId = '70000001-1111-4111-8111-000000000001'
    const preambleWorkerId = '70000001-1111-4111-8111-000000000002'
    const staleSleepingId = 'old-sleep-1'
    const jitterDoneId = 'jitter-done-1'
    const now = 1_800_000_000_000

    const enriched = applyWorktreeHierarchy(
      [
        session({
          id: runWorkerId,
          paneKey: 'p-rw',
          workspace: '前端测试',
          title: '端到端浏览器自动化复验',
          rawState: 'done',
          updatedAt: now - 2000,
          lastAssistantMessage: '测试环境已保留，结果已交给主控。'
        }),
        session({
          id: preambleWorkerId,
          paneKey: 'p-pw',
          workspace: '运维脚本',
          title: '隔离验收工具升级任务',
          rawState: 'done',
          updatedAt: now - 1000,
          lastAssistantMessage: '任务完成。'
        }),
        session({
          id: staleSleepingId,
          paneKey: 'p-stale',
          workspace: '前端测试',
          title: '昨天睡着的旧对话',
          rawState: 'done',
          updatedAt: now - 24 * 60 * 60 * 1000,
          lastAssistantMessage: '昨天写完的旧回复。'
        }),
        session({
          id: jitterDoneId,
          paneKey: 'p-jit',
          workspace: '前端测试',
          title: '已完成但时间戳抖动1毫秒的对话',
          rawState: 'done',
          updatedAt: now - 3600_000,
          lastAssistantMessage: '早已确认完成。'
        })
      ],
      [
        {
          agents: [
            {
              orcaSessionId: runWorkerId,
              paneKey: 'p-rw',
              parentPaneKey: null,
              state: 'done',
              prompt:
                '──── From: RUN:RUN_SAMPLE01 (run:run_sample01) (status) ──── Subject: Re: Question Root cause of login timeout'
            },
            {
              orcaSessionId: preambleWorkerId,
              paneKey: 'p-pw',
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_sample01 === TASK ==='
            },
            {
              orcaSessionId: staleSleepingId,
              paneKey: 'p-stale',
              parentPaneKey: null,
              state: 'done',
              prompt: '昨天的普通提问'
            },
            {
              orcaSessionId: jitterDoneId,
              paneKey: 'p-jit',
              parentPaneKey: null,
              state: 'done',
              prompt: '之前问的问题'
            }
          ]
        }
      ],
      [] // Empty inbox simulating old messages evicted past window!
    )

    const rw = enriched.find((s) => s.id === runWorkerId)!
    const pw = enriched.find((s) => s.id === preambleWorkerId)!
    assert.equal(rw.promptMailFromRunId, 'run_sample01')
    assert.equal(pw.isDispatchedWorkerPrompt, true)

    // Seed jitterDoneId as already done first, then bump updatedAt by +1ms with identical reply.
    const baseStore = reconcileSessions(
      { version: 1, bootstrapped: true, records: {} },
      [enriched.find((s) => s.id === jitterDoneId)!],
      { now, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(baseStore.records[jitterDoneId].bucket, 'done')

    const jittered = enriched.map((s) => (s.id === jitterDoneId ? { ...s, updatedAt: s.updatedAt + 1 } : s))
    const res = reconcileSessions(baseStore, jittered, { now: now + 5000, seedExistingDoneOnFirstRun: true })
    assert.equal(res.store.records[runWorkerId].bucket, 'done')
    assert.equal(res.store.records[preambleWorkerId].bucket, 'done')
    assert.equal(res.store.records[staleSleepingId].bucket, 'done')
    assert.equal(res.store.records[jitterDoneId].bucket, 'done')
    assert.equal(res.newlyInReview.length, 0)
  })

  test('resolves structworker_ and dispatch: handles across multi-layer sub-coordinators even when worker_done overwrites prompt and paneKey suffix rotates', () => {
    const botId = '80000001-1111-4111-8111-000000000001'
    const subCoordId = '80000001-1111-4111-8111-000000000002'
    const leafWorkerId = '80000001-1111-4111-8111-000000000003'
    const subHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000002'
    const leafHandle = 'structworker_80000001-aaaa-4aaa-8aaa-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_sub_latest',
        runId: 'run_parent_01',
        workerState: 'succeeded',
        agentTerminalHandle: subHandle,
        resource: {
          terminalHandle: subHandle,
          endpointIncarnation: `structured:${subCoordId}`,
          originDispatchId: 'ctx_sub_origin',
          ownerDispatchId: 'ctx_sub_latest',
          priorOwnerDispatchIds: ['ctx_sub_origin']
        }
      },
      {
        dispatchId: 'ctx_leaf_01',
        runId: 'run_sub_02',
        workerState: 'running',
        agentTerminalHandle: leafHandle,
        resource: {
          terminalHandle: leafHandle,
          endpointIncarnation: `structured:${leafWorkerId}`,
          ownerDispatchId: 'ctx_leaf_01'
        }
      }
    ]
    const runs = [
      {
        id: 'run_sub_02',
        objective: '子模块回归测试与代码审查',
        coordinator_handle: subHandle
      }
    ]

    // Step 1: Leaf worker is actively running under sub-coordinator's Run while sub-coordinator & Bot wait (parentPaneKey null!).
    const phase1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: `structured-agent-session-${botId}:new-bot`, workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 10_000_000 }),
        session({ id: subCoordId, paneKey: `structured-agent-session-${subCoordId}:new-sub`, workspace: '后端接口服务', title: '多路集成测试协调者', rawState: 'done', updatedAt: 10_010_000 }),
        session({ id: leafWorkerId, paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`, workspace: '后端接口服务', title: '独立代码审查工', rawState: 'working', updatedAt: 10_020_000 })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: `structured-agent-session-${botId}:new-bot`, state: 'done' }] },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 阶段回执`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'working',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      [
        {
          id: 'msg_handoff',
          type: 'handoff',
          from_handle: `orca_session_id:${botId}`,
          to_handle: subHandle,
          sender_pane_key: null,
          read: 1,
          created_at: new Date(10_005_000).toISOString()
        }
      ],
      10_025_000,
      workers,
      runs
    )

    const bot1 = phase1.find((s) => s.id === botId)!
    const sub1 = phase1.find((s) => s.id === subCoordId)!
    const leaf1 = phase1.find((s) => s.id === leafWorkerId)!
    assert.equal(leaf1.hasLiveParent, true)
    assert.equal(leaf1.isSupervisedWorker, true)
    assert.equal(sub1.activeChildCount, 1)
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(emptyStore(), phase1, { now: 10_025_000, seedExistingDoneOnFirstRun: false })
    assert.equal(r1.store.records[botId].bucket, 'working')
    assert.equal(r1.store.records[subCoordId].bucket, 'working')
    assert.equal(r1.store.records[leafWorkerId].bucket, 'working')

    // Step 2: Leaf sends worker_done to run_sub_02 (overwriting sub-coord prompt);
    // sub-coord replies status to 总控助手 with `sender_pane_key: null` (even with empty `workers` using rotated `sender_pane_key`!).
    const phase2Inbox = [
      {
        id: 'msg_old_worker_done',
        type: 'worker_done',
        from_handle: subHandle,
        to_handle: 'run:run_parent_01',
        sender_pane_key: `structured-agent-session-${subCoordId}:old-conv-suffix-before-restart`,
        read: 1,
        created_at: new Date(9_900_000).toISOString()
      },
      {
        id: 'msg_handoff',
        type: 'handoff',
        from_handle: `orca_session_id:${botId}`,
        to_handle: subHandle,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_005_000).toISOString()
      },
      {
        id: 'msg_leaf_done',
        type: 'worker_done',
        from_handle: leafHandle,
        to_handle: 'run:run_sub_02',
        sender_pane_key: `structured-agent-session-${leafWorkerId}:rotated-leaf-suffix`,
        read: 1,
        created_at: new Date(10_060_000).toISOString()
      },
      {
        id: 'msg_sub_status',
        type: 'status',
        thread_id: 'msg_handoff',
        from_handle: subHandle,
        to_handle: `orca_session_id:${botId}`,
        sender_pane_key: null,
        read: 1,
        created_at: new Date(10_090_000).toISOString()
      }
    ]

    // Verify it resolves cleanly even when `workers` and `runs` are empty (pure inbox fallback with rotated paneKey suffix)!
    const phase2 = applyWorktreeHierarchy(
      [
        session({
          id: botId,
          paneKey: `structured-agent-session-${botId}:new-bot`,
          workspace: '总控助手',
          title: '总控助手',
          rawState: 'done',
          updatedAt: 10_120_000,
          lastAssistantMessage: '多路集成测试已全部收口，验收结论如下。'
        }),
        session({
          id: subCoordId,
          paneKey: `structured-agent-session-${subCoordId}:new-sub`,
          workspace: '后端接口服务',
          title: '多路集成测试协调者',
          rawState: 'done',
          updatedAt: 10_100_000,
          lastAssistantMessage: '已向总控助手回传完整结果。'
        }),
        session({
          id: leafWorkerId,
          paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
          workspace: '后端接口服务',
          title: '独立代码审查工',
          rawState: 'done',
          updatedAt: 10_065_000,
          lastAssistantMessage: '终验报告已落盘。'
        })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [
            {
              orcaSessionId: botId,
              paneKey: `structured-agent-session-${botId}:new-bot`,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_SUB (${subHandle}) (status) ──── Re: 集成测试`
            }
          ]
        },
        {
          agents: [
            {
              orcaSessionId: subCoordId,
              paneKey: `structured-agent-session-${subCoordId}:new-sub`,
              parentPaneKey: null,
              state: 'done',
              prompt: `──── From: STRUCTWORKER_LEAF (${leafHandle}) (worker_done) ──── 终验完工`
            },
            {
              orcaSessionId: leafWorkerId,
              paneKey: `structured-agent-session-${leafWorkerId}:new-leaf`,
              parentPaneKey: null,
              state: 'done',
              prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_leaf_01'
            }
          ]
        }
      ],
      phase2Inbox,
      10_125_000
    )

    const sub2 = phase2.find((s) => s.id === subCoordId)!
    assert.equal(sub2.lastIncomingDelegationAt, 10_005_000)
    assert.equal(sub2.lastOutgoingAgentReplyAt, 10_090_000)
    assert.equal(sub2.lastOutgoingAgentReplyToIsBot, true)

    // Even if `subCoordId` had previously leaked into `review` in persisted storage, reload cleanly evicts it to `done`!
    const pollutedStore = {
      ...r1.store,
      records: {
        ...r1.store.records,
        [subCoordId]: {
          ...r1.store.records[subCoordId],
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastHumanPromptAt: null,
          pendingHumanTurn: false,
          reviewSinceAt: 10_100_500
        }
      }
    }
    const r2 = reconcileSessions(pollutedStore, phase2, { now: 10_125_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[subCoordId].bucket, 'done')
    assert.equal(r2.store.records[leafWorkerId].bucket, 'done')
    assert.equal(r2.store.records[botId].bucket, 'review')

    // Step 3: If the user later types a brand-new direct human prompt into the kept-open supervised worker, it MUST enter review!
    const phase3 = phase2.map((s) =>
      s.id === subCoordId
        ? {
            ...s,
            isSupervisedWorker: true,
            rawState: 'working' as const,
            stateStartedAt: 10_500_000,
            updatedAt: 10_500_000,
            prompt: '把第三个接口的超时提示再改清晰一点',
            promptMailType: undefined
          }
        : s
    )
    const r3a = reconcileSessions(r2.store, phase3, { now: 10_500_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3a.store.records[subCoordId].pendingHumanTurn, true)
    const phase3Done = phase3.map((s) =>
      s.id === subCoordId
        ? { ...s, rawState: 'done' as const, updatedAt: 10_540_000, lastAssistantMessage: '超时提示已更新完成。' }
        : s
    )
    const r3b = reconcileSessions(r3a.store, phase3Done, { now: 10_540_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3b.store.records[subCoordId].bucket, 'review')
  })

  test('dispatch: handle resolution preserves coordinator steering direction without inverting top-level human coordinators', () => {
    const humanCoordId = '90000001-1111-4111-8111-000000000001'
    const workerId = '90000001-1111-4111-8111-000000000002'
    const subLeafId = '90000001-1111-4111-8111-000000000003'

    const workers = [
      {
        dispatchId: 'ctx_worker_01',
        runId: 'run_deck_01',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000002',
          endpointIncarnation: `structured:${workerId}`
        }
      },
      {
        dispatchId: 'ctx_sub_leaf',
        runId: 'run_nested',
        agentTerminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
        resource: {
          terminalHandle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          endpointIncarnation: `structured:${subLeafId}`
        }
      }
    ]
    const enriched = applyWorktreeHierarchy(
      [
        session({ id: humanCoordId, paneKey: 'p-hc', title: '演示文稿主控', rawState: 'done', updatedAt: 11_100_000 }),
        session({ id: workerId, paneKey: 'p-w', title: '演示文稿子工', rawState: 'done', updatedAt: 11_090_000 }),
        session({ id: subLeafId, paneKey: 'p-leaf', title: '孙子工', rawState: 'done', updatedAt: 11_080_000 })
      ],
      [
        {
          agents: [
            { orcaSessionId: humanCoordId, paneKey: 'p-hc', state: 'done', prompt: '做完演示文稿汇总给我' },
            { orcaSessionId: workerId, paneKey: 'p-w', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_1' },
            { orcaSessionId: subLeafId, paneKey: 'p-leaf', state: 'done', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_2' }
          ]
        }
      ],
      [
        // Coordinator steers its supervised worker via `status` -> `dispatch:ctx_worker_01` (MUST NOT mark coordinator as reporting upward!)
        {
          id: 'm-steer',
          type: 'status',
          from_handle: `orca_session_id:${humanCoordId}`,
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_050_000).toISOString()
        },
        // Nested sub-leaf reports `worker_done` to worker's `dispatch:ctx_worker_01` (ALWAYS child -> parent!)
        {
          id: 'm-leaf',
          type: 'worker_done',
          from_handle: 'structworker_90000001-aaaa-4aaa-8aaa-000000000003',
          to_handle: 'dispatch:ctx_worker_01',
          created_at: new Date(11_079_000).toISOString()
        }
      ],
      11_110_000,
      workers,
      []
    )

    const hc = enriched.find((s) => s.id === humanCoordId)!
    const leaf = enriched.find((s) => s.id === subLeafId)!
    assert.equal(hc.lastOutgoingAgentReplyAt, undefined)
    assert.equal(leaf.lastOutgoingAgentReplyAt, 11_079_000)

    const res = reconcileSessions(emptyStore(), enriched, { now: 11_110_000, seedExistingDoneOnFirstRun: false })
    assert.equal(res.store.records[humanCoordId].bucket, 'review')
    assert.equal(res.store.records[workerId].bucket, 'done')
    assert.equal(res.store.records[subLeafId].bucket, 'done')
  })

  test('agent launch delegated session clears stale pendingHumanTurn, routes completion to Bot, and still catches subsequent direct human follow-ups', () => {
    const botId = 'a0000001-1111-4111-8111-000000000001'
    const swarmId = 'a0000001-1111-4111-8111-000000000002'
    const plainLaunchId = 'a0000001-1111-4111-8111-000000000003'

    const fullSwarmPrompt = [
      '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。',
      '三、最终交付与回报总控助手',
      '"$ORCA_CLI_COMMAND" orchestration send --to orca_session_id:a0000001-1111-4111-8111-000000000001 --type status --subject "Swarm完工" --body "ok" --json'
    ].join('\n')
    const parsedLaunch = parseDelegatedLaunchPrompt(fullSwarmPrompt)
    assert.deepEqual(parsedLaunch, { targetHandle: `orca_session_id:${botId}` })
    assert.equal(parseDelegatedLaunchPrompt('用户亲自随便问一个问题，没有命令'), null)

    const shortPromptPrefix = '/swarm 在隔离目录从零构建基准测试系统并跑对照评测。'

    // Step 0: Simulate legacy storage where Swarm was already misclassified as `pendingHumanTurn: true`.
    const legacyStore = reconcileSessions(
      emptyStore(),
      [
        session({
          id: swarmId,
          paneKey: 'p-swarm',
          workspace: '后端接口服务',
          title: '多路并行构建与对照测试',
          rawState: 'working',
          stateStartedAt: 12_000_000,
          updatedAt: 12_010_000,
          prompt: shortPromptPrefix
        })
      ],
      { now: 12_010_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(legacyStore.records[swarmId].pendingHumanTurn, true)
    assert.equal(legacyStore.records[swarmId].lastHumanPromptAt, 12_000_000)

    // Step 1: With launch delegation map populated, reload cleans up stale `pendingHumanTurn` while Swarm is still running
    // AND links active child onto 总控助手 while 总控助手 is on the same turn!
    const launchMap = new Map([[swarmId, parsedLaunch!]])
    const step1 = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_000_500 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_050_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 11_990_000, prompt: '启动第二阶段' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_050_000,
      [],
      [],
      launchMap
    )
    const bot1 = step1.find((s) => s.id === botId)!
    const swarm1 = step1.find((s) => s.id === swarmId)!
    assert.equal(swarm1.isAgentLaunchedDelegation, true)
    assert.equal(swarm1.delegatedReviewerName, '总控助手')
    assert.equal(bot1.activeChildCount, 1)

    const r1 = reconcileSessions(legacyStore, step1, { now: 12_050_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records[swarmId].pendingHumanTurn, false)
    assert.equal(r1.store.records[swarmId].lastHumanPromptAt, null)
    assert.ok(r1.store.records[swarmId].agentDelegatedPromptHash)

    // Step 1b: Once the user starts a brand-new direct human turn on 总控助手 later, earlier background Swarm does NOT deadlock 总控助手!
    const step1b = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_300_000 }),
        session({ id: swarmId, paneKey: 'p-swarm', workspace: '后端接口服务', title: '多路并行构建与对照测试', rawState: 'working', updatedAt: 12_300_000 })
      ],
      [
        {
          repo: 'Bots',
          bot: '总控助手',
          agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done', stateStartedAt: 12_250_000, prompt: '排查审查看板问题' }]
        },
        {
          agents: [{ orcaSessionId: swarmId, paneKey: 'p-swarm', state: 'working', stateStartedAt: 12_000_000, prompt: shortPromptPrefix }]
        }
      ],
      [],
      12_300_000,
      [],
      [],
      launchMap
    )
    assert.equal(step1b.find((s) => s.id === botId)!.activeChildCount, 0)

    // Step 2: Even an `agent launch` session whose prompt had NO detectable callback text (so `pendingHumanTurn = true`)
    // is cleanly routed to `done` once it sends `status` to 总控助手 with NO mid-turn interleaved delegation!
    const plainWorking = reconcileSessions(
      r1.store,
      [
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'working',
          stateStartedAt: 12_100_000,
          updatedAt: 12_100_000,
          prompt: '帮我跑完这个实验并写报告'
        })
      ],
      { now: 12_100_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(plainWorking.records[plainLaunchId].pendingHumanTurn, true)

    const plainReported = applyWorktreeHierarchy(
      [
        session({ id: botId, paneKey: 'p-bot', workspace: '总控助手', title: '总控助手', rawState: 'done', updatedAt: 12_420_000 }),
        session({
          id: plainLaunchId,
          paneKey: 'p-plain',
          workspace: '后端接口服务',
          title: '普通拉起委托任务',
          rawState: 'done',
          updatedAt: 12_410_000,
          lastAssistantMessage: '实验报告已回传总控助手。'
        })
      ],
      [
        { repo: 'Bots', bot: '总控助手', agents: [{ orcaSessionId: botId, paneKey: 'p-bot', state: 'done' }] },
        { agents: [{ orcaSessionId: plainLaunchId, paneKey: 'p-plain', state: 'done', prompt: '帮我跑完这个实验并写报告' }] }
      ],
      [
        {
          id: 'm-plain-status',
          type: 'status',
          from_handle: `orca_session_id:${plainLaunchId}`,
          to_handle: `orca_session_id:${botId}`,
          created_at: new Date(12_405_000).toISOString()
        }
      ],
      12_420_000
    )
    const r2 = reconcileSessions(plainWorking, plainReported, { now: 12_420_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.store.records[plainLaunchId].bucket, 'done')

    // Step 3: Later, the user directly types a follow-up question into `plainLaunchId` (no new status sent) -> MUST enter review!
    const humanFollowUp = plainReported.map((s) =>
      s.id === plainLaunchId
        ? {
            ...s,
            rawState: 'done' as const,
            updatedAt: 12_600_000,
            prompt: '把实验里的第三组数据单独列给我看',
            lastAssistantMessage: '第三组数据如下。'
          }
        : s
    )
    const r3 = reconcileSessions(r2.store, humanFollowUp, { now: 12_600_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records[plainLaunchId].bucket, 'review')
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

  test('buildCards sorts review cards newest-first by arrival time and deduplicates matching review chat.id', () => {
    const botChat = session({
      id: 'chat:orca_session_id:dddd0001-0000-4000-8000-000000000001',
      workspace: '🤖 Atlas',
      repo: 'Bots',
      isBotChat: true,
      botName: '🤖 Atlas',
      title: '1211｜优化｜继续',
      rawState: 'done',
      lastAssistantMessage: '等待你确认发布策略。',
      updatedAt: 5000
    })
    const waitingChat = session({
      id: 'sess-waiting',
      workspace: '前端改版',
      title: '普通等待拍板对话',
      rawState: 'waiting',
      lastAssistantMessage: '请授权。',
      updatedAt: 6000
    })
    const normalReview = session({
      id: 'sess-normal',
      workspace: '后端接口服务',
      title: '普通待审对话',
      rawState: 'done',
      lastAssistantMessage: '接口已实现。',
      updatedAt: 7000
    })
    const item: NeedsYouItem = {
      id: 'item:145',
      number: 145,
      uid: 'uid-145',
      title: '审查看板 v0.4.0 发布确认',
      botName: '🤖 Atlas',
      chatId: 'dddd0001-0000-4000-8000-000000000001',
      chatTitle: '1211｜优化｜继续',
      context: '请拍板发布方案',
      questions: [
        {
          prompt: '是否现在发布？',
          options: [{ label: '发布' }, { label: '暂缓' }],
          recommended: 0
        }
      ],
      questionSummary: '是否现在发布？',
      updatedAt: 4000,
      version: 2
    }

    const rec = reconcileSessions(emptyStore(), [botChat, waitingChat, normalReview], {
      now: 8000,
      seedExistingDoneOnFirstRun: false
    })
    const built = buildCards(rec.store, [botChat, waitingChat, normalReview], [], [item])
    const reviewCards = built.cards.filter((c) => c.bucket === 'review')

    assert.deepEqual(
      reviewCards.map((c) => c.id),
      ['sess-waiting', 'sess-normal', 'item:145']
    )
    const itemCard = reviewCards.find((c) => c.id === 'item:145')
    assert.equal(itemCard?.kind, 'item')
    assert.equal(itemCard?.needsDecision, true)
    assert.equal(built.counts.review, 3)
    assert.equal(built.counts.needsDecision, 2)
  })

  test('applyWorktreeHierarchy and buildCards populate bidirectional parentSessionId and childSessionIds for navigation', () => {
    const parent = session({
      id: 'coord-1',
      workspace: '🤖 Atlas',
      repo: 'Bots',
      isBotChat: true,
      botName: '🤖 Atlas',
      paneKey: 'structured-agent-session-coord-1:conv-1',
      title: '1211｜优化｜继续',
      rawState: 'done',
      updatedAt: 5000
    })
    const child = session({
      id: 'worker-1',
      workspace: 'triage-demo',
      repo: 'acme-board',
      paneKey: 'structured-agent-session-worker-1:conv-2',
      title: '隔离研发子任务',
      rawState: 'working',
      updatedAt: 6000
    })

    const enriched = applyWorktreeHierarchy(
      [parent, child],
      [
        {
          repo: 'Bots',
          bot: '🤖 Atlas',
          botHome: true,
          agents: [{ orcaSessionId: 'coord-1', paneKey: 'structured-agent-session-coord-1:conv-1', state: 'done' }]
        },
        {
          repo: 'acme-board',
          displayName: 'triage-demo',
          agents: [
            {
              orcaSessionId: 'worker-1',
              paneKey: 'structured-agent-session-worker-1:conv-2',
              parentPaneKey: 'structured-agent-session-coord-1:conv-1',
              state: 'working'
            }
          ]
        }
      ],
      [],
      7000
    )

    const enrichedParent = enriched.find((s) => s.id === 'coord-1')!
    const enrichedChild = enriched.find((s) => s.id === 'worker-1')!
    assert.deepEqual(enrichedParent.activeChildSessionIds, ['worker-1'])
    assert.equal(enrichedChild.parentSessionId, 'coord-1')
    assert.equal(enrichedChild.parentSessionTitle, '🤖 Atlas')

    const rec = reconcileSessions(emptyStore(), enriched, { now: 7000, seedExistingDoneOnFirstRun: false })
    const built = buildCards(rec.store, enriched, [])
    const parentCard = built.cards.find((c) => c.id === 'coord-1')!
    const childCard = built.cards.find((c) => c.id === 'worker-1')!
    assert.deepEqual(parentCard.childSessionIds, ['worker-1'])
    assert.equal(childCard.parentSessionId, 'coord-1')
    assert.equal(childCard.parentSessionTitle, '🤖 Atlas')
  })

  test('working bucket locks workingSinceAt and groups children directly below parent without flipping on updatedAt ticks', () => {
    const parent = session({
      id: 'coord-top',
      workspace: '🤖 Atlas',
      repo: 'Bots',
      isBotChat: true,
      botName: '🤖 Atlas',
      title: '上游母对话',
      rawState: 'done',
      activeChildCount: 1,
      activeChildSessionIds: ['worker-sub'],
      updatedAt: 1000
    })
    const child = session({
      id: 'worker-sub',
      workspace: 'triage-demo',
      repo: 'acme-board',
      title: '隔离研发子任务',
      rawState: 'working',
      parentSessionId: 'coord-top',
      parentSessionTitle: '🤖 Atlas',
      updatedAt: 2000
    })

    // First poll: child has newer updatedAt than parent, yet parent MUST stay directly above child.
    const r1 = reconcileSessions(emptyStore(), [parent, child], { now: 2000, seedExistingDoneOnFirstRun: false })
    const b1 = buildCards(r1.store, [parent, child], [])
    assert.deepEqual(
      b1.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )
    const lockedParentStart = r1.store.records['coord-top'].workingSinceAt
    const lockedChildStart = r1.store.records['worker-sub'].workingSinceAt
    assert.equal(lockedParentStart, 1000)
    assert.equal(lockedChildStart, 2000)

    // Subsequent poll: updatedAt flips wildly between parent and child; order AND workingSinceAt stay locked with dirty === false!
    const parentTick = { ...parent, updatedAt: 9000 }
    const childTick = { ...child, updatedAt: 3000 }
    const r2 = reconcileSessions(r1.store, [parentTick, childTick], { now: 9000, seedExistingDoneOnFirstRun: false })
    assert.equal(r2.dirty, false)
    assert.equal(r2.store.records['coord-top'].workingSinceAt, lockedParentStart)
    assert.equal(r2.store.records['worker-sub'].workingSinceAt, lockedChildStart)
    const b2 = buildCards(r2.store, [parentTick, childTick], [])
    assert.deepEqual(
      b2.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )

    // Reverse tick again: child updatedAt overtakes parent; parent STILL stays directly above child!
    const parentTick2 = { ...parent, updatedAt: 9000 }
    const childTick2 = { ...child, updatedAt: 15000 }
    const r3 = reconcileSessions(r2.store, [parentTick2, childTick2], { now: 15000, seedExistingDoneOnFirstRun: false })
    const b3 = buildCards(r3.store, [parentTick2, childTick2], [])
    assert.deepEqual(
      b3.cards.filter((c) => c.bucket === 'working').map((c) => c.id),
      ['coord-top', 'worker-sub']
    )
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

  test('parsePendingQuestionPayload extracts unresolved ask_question prompts/options and buildCards forwards them without undefined keys', () => {
    const multiPayload = JSON.stringify({
      body: {
        questions: [
          {
            id: 'q1',
            question: '后台 AI 自动改标题默认走哪种模型通道？',
            multiSelect: false,
            options: [
              { id: 'o1', label: '(Recommended) 本机轻量 CLI 优先（claude haiku / codex）', description: '零 API Key' },
              { id: 'o2', label: '自定义 OpenAI 兼容 API' }
            ]
          },
          {
            id: 'q2',
            question: '旧的标题前缀插件要顺手禁用吗？',
            multiSelect: true,
            options: [
              { id: 'o3', label: '顺手禁用旧插件（推荐）' },
              { id: 'o4', label: '暂时保留' }
            ]
          }
        ]
      }
    })

    const parsed = parsePendingQuestionPayload(multiPayload)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0].prompt, '后台 AI 自动改标题默认走哪种模型通道？')
    assert.equal(parsed[0].recommended, 0)
    assert.equal(parsed[0].options[0].label, '本机轻量 CLI 优先（claude haiku / codex）')
    assert.equal(parsed[0].options[0].detail, '零 API Key')
    assert.equal(parsed[0].options[1].label, '自定义 OpenAI 兼容 API')
    assert.equal(parsed[1].multi, true)
    assert.equal(parsed[1].recommended, 0)

    // Resolved payload returns empty list
    const resolvedPayload = JSON.stringify({
      body: {
        resolution: { state: 'resolved' },
        questions: [{ question: '已完成？', options: [{ label: '是' }] }]
      }
    })
    assert.deepEqual(parsePendingQuestionPayload(resolvedPayload), [])

    // Single-question fallback payload
    const singlePayload = { body: { question: '是否继续部署？', options: ['继续', '取消'] } }
    const singleParsed = parsePendingQuestionPayload(singlePayload)
    assert.equal(singleParsed.length, 1)
    assert.equal(singleParsed[0].prompt, '是否继续部署？')
    assert.equal(singleParsed[0].options.length, 2)

    // buildCards forwards pendingQuestions cleanly for waiting sessions with zero undefined keys
    const waitingSession = session({
      id: 'ask-q-1',
      rawState: 'waiting',
      updatedAt: 9000,
      lastAssistantMessage: '动手前请拍板下面两个小偏好。',
      pendingQuestions: parsed
    })
    const rec = reconcileSessions(emptyStore(), [waitingSession], { now: 9000, seedExistingDoneOnFirstRun: false })
    const { cards } = buildCards(rec.store, [waitingSession], [])
    assert.equal(cards.length, 1)
    assert.equal(cards[0].needsDecision, true)
    assert.equal(cards[0].pendingQuestions?.length, 2)
    const serialized = JSON.stringify(cards[0])
    assert.ok(serialized.includes('后台 AI 自动改标题默认走哪种模型通道？'))
    for (const [k, v] of Object.entries(cards[0])) {
      assert.notEqual(v, undefined, `card.${k} should not be explicit undefined`)
    }
  })

  test('human-taken-over subordinate worker stays visible in done after markCardDone while untouched worker stays hidden', () => {
    const t0 = 1_797_000_000_000
    const takenOverWorker = session({
      id: 'dddd0001-0000-4000-8000-000000000003',
      workspace: 'feat-needs-you-icon',
      title: '1211｜修复｜应该都变成一个在这个插件窗口底部',
      rawState: 'working',
      prompt: '把这个按钮改成在插件窗口底部统一显示',
      isSupervisedWorker: true,
      hasLiveParent: true,
      stateStartedAt: t0 + 1_000,
      updatedAt: t0 + 1_000
    })
    const pureBgWorker = session({
      id: 'pure-bg-worker',
      workspace: 'sub-worker-bg',
      title: '后台自动化子任务',
      rawState: 'done',
      prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_bg_1',
      isDispatchedWorkerPrompt: true,
      isSupervisedWorker: true,
      hasLiveParent: true,
      updatedAt: t0 + 1_000
    })

    // 1. Human directly prompts takenOverWorker while running -> lastHumanPromptAt is captured.
    const r1 = reconcileSessions(emptyStore(), [takenOverWorker, pureBgWorker], {
      now: t0 + 2_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.ok(r1.store.records[takenOverWorker.id]?.lastHumanPromptAt)
    assert.equal(r1.store.records[pureBgWorker.id]?.lastHumanPromptAt, null)

    // 2. takenOverWorker finishes turn -> enters review; user clicks Done (`markCardDone`) -> pendingHumanTurn becomes false, lastHumanPromptAt preserved.
    const finishedTakenOver = {
      ...takenOverWorker,
      rawState: 'done' as const,
      lastAssistantMessage: '已改成统一底部显示并验收通过。',
      updatedAt: t0 + 5_000
    }
    const r2 = reconcileSessions(r1.store, [finishedTakenOver, pureBgWorker], {
      now: t0 + 6_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(r2.store.records[takenOverWorker.id].bucket, 'review')

    const afterDone = markCardDone(r2.store, finishedTakenOver, t0 + 10_000)
    assert.equal(afterDone.records[takenOverWorker.id].bucket, 'done')
    assert.equal(afterDone.records[takenOverWorker.id].pendingHumanTurn, false)
    assert.ok((afterDone.records[takenOverWorker.id].lastHumanPromptAt ?? 0) > 0)

    // 3. Subsequent poll keeps takenOverWorker visible in `done` while pureBgWorker remains hidden.
    const r3 = reconcileSessions(afterDone, [finishedTakenOver, pureBgWorker], {
      now: t0 + 20_000,
      seedExistingDoneOnFirstRun: true
    })
    const built = buildCards(r3.store, [finishedTakenOver, pureBgWorker], [])
    assert.equal(built.counts.done, 1)
    assert.ok(built.cards.some((c) => c.id === takenOverWorker.id && c.bucket === 'done'))
    assert.equal(built.cards.some((c) => c.id === pureBgWorker.id), false)
  })

  test('archiveCard & unarchiveCard move done cards out/in cleanly, preserve across compaction/idle polls, and auto-clear on genuine new activity', () => {
    const t0 = 1_797_000_000_000
    const s1 = session({ id: 'arch-1', title: '临时调试对话', updatedAt: t0, lastAssistantMessage: '第一轮答复' })
    const s2 = session({ id: 'arch-2', title: '保留的已完成对话', updatedAt: t0 + 500, lastAssistantMessage: '另一条答复' })

    let store = markCardDone(emptyStore(), s1, t0 + 1_000)
    store = markCardDone(store, s2, t0 + 1_500)

    // Archive s1 -> removed from `cards` and `counts.done`, present in `archivedCards`.
    const archivedStore = archiveCard(store, s1.id, t0 + 2_000)
    assert.equal(archivedStore.records[s1.id].archivedAt, t0 + 2_000)
    const builtArchived = buildCards(archivedStore, [s1, s2], [])
    assert.equal(builtArchived.counts.done, 1)
    assert.deepEqual(builtArchived.cards.map((c) => c.id), [s2.id])
    assert.deepEqual(builtArchived.archivedCards.map((c) => c.id), [s1.id])
    assert.equal(builtArchived.archivedCards[0].archivedAt, t0 + 2_000)

    // Serialization round-trip + idle poll keeps `archivedAt` intact with dirty === false (zero idle disk writes).
    const roundTripped = normalizeStore(JSON.parse(JSON.stringify(archivedStore)))
    assert.equal(roundTripped.records[s1.id].archivedAt, t0 + 2_000)
    const idlePoll = reconcileSessions(roundTripped, [s1, s2], {
      now: t0 + 120_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(idlePoll.dirty, false)
    assert.equal(idlePoll.store.records[s1.id].archivedAt, t0 + 2_000)

    // >7d offline compaction preserves `archivedAt` so archived records do not unexpectedly reappear.
    const compacted = reconcileSessions(roundTripped, [], {
      now: t0 + COMPACT_AFTER_MS + 86_400_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(compacted.store.records[s1.id].compacted, true)
    assert.equal(compacted.store.records[s1.id].archivedAt, t0 + 2_000)

    // Unarchive restores s1 back into `cards` and `counts.done`.
    const restoredStore = unarchiveCard(archivedStore, s1.id, t0 + 3_000)
    assert.equal(restoredStore.records[s1.id].archivedAt, null)
    const builtRestored = buildCards(restoredStore, [s1, s2], [])
    assert.equal(builtRestored.counts.done, 2)
    assert.equal(builtRestored.archivedCards.length, 0)

    // Transient working flicker with unchanged prompt & reply preserves `archivedAt` when converging back to done.
    const flickerWorking = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'working', updatedAt: t0 + 5_000 }, s2],
      { now: t0 + 5_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(flickerWorking.store.records[s1.id].bucket, 'working')
    const flickerBack = reconcileSessions(
      flickerWorking.store,
      [{ ...s1, rawState: 'done', updatedAt: t0 + 8_000 }, s2],
      { now: t0 + 8_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(flickerBack.store.records[s1.id].bucket, 'done')
    assert.equal(flickerBack.store.records[s1.id].archivedAt, t0 + 2_000)

    // Genuine new human message clears `archivedAt` immediately on entering `working`.
    const newHumanTurn = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'working', prompt: '我又想到一个新需求要继续做', stateStartedAt: t0 + 10_000, updatedAt: t0 + 10_000 }, s2],
      { now: t0 + 10_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newHumanTurn.store.records[s1.id].bucket, 'working')
    assert.equal(newHumanTurn.store.records[s1.id].archivedAt, null)

    // Genuine new assistant reply directly on an archived done session clears `archivedAt` and wakes to `review`.
    const newReply = reconcileSessions(
      archivedStore,
      [{ ...s1, rawState: 'done', lastAssistantMessage: '已按新要求补充了归档恢复方案。', updatedAt: t0 + 20_000 }, s2],
      { now: t0 + 20_000, seedExistingDoneOnFirstRun: true }
    )
    assert.equal(newReply.store.records[s1.id].bucket, 'review')
    assert.equal(newReply.store.records[s1.id].archivedAt, null)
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

  test('buildCards forwards non-empty taskSteps across all buckets & item cards while omitting empty arrays', () => {
    const t0 = 1_797_000_000_000
    const steps = [
      { title: '步骤一', status: 'done' as const },
      { title: '步骤二', status: 'in_progress' as const }
    ]
    const sWorking = session({ id: 'w-steps', rawState: 'working', updatedAt: t0, taskSteps: steps })
    const sReview = session({ id: 'r-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sSnoozed = session({ id: 'sn-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sDone = session({ id: 'd-steps', rawState: 'done', updatedAt: t0, taskSteps: steps })
    const sEmpty = session({ id: 'no-steps', rawState: 'working', updatedAt: t0, taskSteps: [] })
    const sBot = session({
      id: 'bot-chat-1',
      rawState: 'waiting',
      isBotChat: true,
      botName: '工程助手',
      repo: 'Bots',
      workspace: '工程助手',
      updatedAt: t0,
      taskSteps: steps
    })
    const nyItem: NeedsYouItem = {
      id: 'item:150',
      number: 150,
      uid: 'uid-150',
      title: '拍板任务步骤卡片',
      botName: '工程助手',
      chatId: 'bot-chat-1',
      questions: [{ prompt: '确认上线吗？', options: [{ label: '上线' }] }],
      updatedAt: t0,
      version: 1
    }

    let store = reconcileSessions(emptyStore(), [sWorking, sReview, sSnoozed, sDone, sEmpty, sBot], {
      now: t0 + 1000,
      seedExistingDoneOnFirstRun: false
    }).store
    store = snoozeCard(store, sSnoozed, 'until_new_reply', t0 + 2000)
    store = markCardDone(store, sDone, t0 + 3000)

    const { cards } = buildCards(store, [sWorking, sReview, sSnoozed, sDone, sEmpty, sBot], [], [nyItem])
    const byId = new Map(cards.map((c) => [c.id, c]))

    assert.deepEqual(byId.get('w-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('r-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('sn-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('d-steps')?.taskSteps, steps)
    assert.deepEqual(byId.get('item:150')?.taskSteps, steps)
    assert.equal('taskSteps' in (byId.get('no-steps') ?? {}), false)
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

    // 3. Cancelled / interrupted (worktree ps interrupted, DB outcome=cancellation, DB state=interrupted, stopped without reporting)
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        interrupted: true,
        lastAssistantMessage: ''
      })?.kind,
      'cancelled'
    )
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        lastAssistantMessage: '部分输出'
      })?.label,
      'Aborted'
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
    // Within 12h still triggers normally
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
        updatedAt: now - INTERRUPTION_RECENCY_WINDOW_MS + 60_000,
        now
      })?.kind,
      'cancelled'
    )
    // Exception: active unclosed openDispatchId preserves interruption detection within 24h cap, then expires
    assert.equal(
      detectSessionInterruption({
        rawState: 'done',
        turnOutcome: 'cancellation',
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

  test('applyWorktreeHierarchy populates interruption from worktree ps and openDispatchId only for unclosed workers', () => {
    const sOpen = session({
      id: 'chat:orca_session_id:11111111-1111-4111-8111-111111111111',
      rawState: 'done',
      paneKey: 'pane-open',
      lastAssistantMessage: 'Individual quota reached'
    })
    const sClosed = session({
      id: 'chat:orca_session_id:22222222-2222-4222-8222-222222222222',
      rawState: 'done',
      paneKey: 'pane-closed',
      lastAssistantMessage: '全部完成。'
    })

    const enriched = applyWorktreeHierarchy(
      [sOpen, sClosed],
      [
        {
          repo: 'acme-board',
          agents: [
            {
              orcaSessionId: sOpen.id,
              paneKey: 'pane-open',
              state: 'done',
              interrupted: true,
              mainAgent: { state: 'interrupted', outcome: 'failure' }
            },
            {
              orcaSessionId: sClosed.id,
              paneKey: 'pane-closed',
              state: 'done',
              interrupted: false,
              mainAgent: { state: 'completed', outcome: 'success' }
            }
          ]
        }
      ],
      [],
      10_000,
      [
        {
          dispatchId: 'ctx_open_123',
          dispatchStatus: 'open',
          workerState: 'interrupted',
          resource: { endpointIncarnation: 'structured:11111111-1111-4111-8111-111111111111' }
        },
        {
          dispatchId: 'ctx_closed_456',
          dispatchStatus: 'closed',
          workerState: 'settled',
          resource: { endpointIncarnation: 'structured:22222222-2222-4222-8222-222222222222' }
        }
      ]
    )

    const openHit = enriched.find((s) => s.paneKey === 'pane-open')
    const closedHit = enriched.find((s) => s.paneKey === 'pane-closed')
    assert.equal(openHit?.interruption?.kind, 'quota')
    assert.equal(openHit?.interruption?.label, 'Quota limit')
    assert.equal(openHit?.openDispatchId, 'ctx_open_123')
    assert.equal(closedHit?.interruption, undefined)
    assert.equal(closedHit?.openDispatchId, undefined)

    // Cross-version integration (v0.8.18 anti-false-review x v0.8.19 failed worker surfacing):
    // Under one Bot coordinator:
    //  1) flickering running worker (live in worker-list) stays in `working`
    //  2) normal completed worker (even with leftover in_progress checklist step) stays in `done` (never pollutes review)
    //  3) genuinely crashed worker (outcome='interruption' + activity.status='failed') surfaces with interruption.kind='failed'
    //     and attaches to parent childSessionIds WITHOUT inflating parent activeChildCount!
    const now = 1_797_282_800_000
    const parentBot = session({
      id: '10000001-2bd7-4252-be12-d3d6abf4a3d2',
      rawState: 'done',
      workspace: 'AtlasBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'AtlasBot',
      paneKey: 'structured-agent-session-10000001-2bd7-4252-be12-d3d6abf4a3d2:1a07',
      updatedAt: now - 10_000
    })
    const crashedChild = session({
      id: '20000002-5953-4e41-9651-3443a27d8993',
      rawState: 'done',
      workspace: 'main',
      repo: 'demo-mobile',
      paneKey: 'structured-agent-session-20000002-5953-4e41-9651-3443a27d8993:0823',
      lastAssistantMessage: '继续推进第二阶段 UI 渲染层改造',
      updatedAt: now - 5_000
    })
    const runningChild = session({
      id: '30000003-dd65-4caa-99af-b77ed40a77ee',
      rawState: 'done',
      workspace: 'main',
      repo: 'demo-mobile',
      paneKey: 'structured-agent-session-30000003-dd65-4caa-99af-b77ed40a77ee:1111',
      lastAssistantMessage: '正在执行单元测试中…',
      updatedAt: now - 2_000
    })
    const normalDoneChild = session({
      id: '40000004-dd65-4caa-99af-b77ed40a77ee',
      rawState: 'done',
      workspace: 'feat-normal-done',
      repo: 'demo-mobile',
      paneKey: 'structured-agent-session-40000004-dd65-4caa-99af-b77ed40a77ee:2222',
      lastAssistantMessage: '本轮重构与单测已全部完成。',
      taskSteps: [{ title: '收尾核对', status: 'in_progress' }],
      updatedAt: now - 120_000
    })
    const crashedEnriched = applyWorktreeHierarchy(
      [parentBot, crashedChild, runningChild, normalDoneChild],
      [
        {
          worktreeId: 'wt-demo-main',
          repo: 'demo-mobile',
          displayName: 'main',
          agents: [
            {
              orcaSessionId: crashedChild.id,
              paneKey: crashedChild.paneKey,
              parentPaneKey: parentBot.paneKey,
              state: 'done',
              interrupted: false,
              mainAgent: { state: 'done', outcome: 'interruption' },
              activity: { title: 'Read SKILL.md', status: 'failed' }
            },
            {
              orcaSessionId: runningChild.id,
              paneKey: runningChild.paneKey,
              parentPaneKey: parentBot.paneKey,
              state: 'done',
              activity: { title: 'Read SKILL.md', status: 'working' }
            },
            {
              orcaSessionId: normalDoneChild.id,
              paneKey: normalDoneChild.paneKey,
              parentPaneKey: parentBot.paneKey,
              state: 'done',
              mainAgent: { state: 'done', outcome: 'success' },
              activity: { title: 'Normal Done Worker', status: 'done' }
            }
          ]
        }
      ],
      [],
      now,
      [
        {
          dispatchId: 'ctx_live_run',
          state: 'ready',
          workerState: 'ready',
          projection: { stage: { activity: 'working', worker: 'ready' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
          resource: { endpointIncarnation: `structured:${runningChild.id}` }
        },
        {
          dispatchId: 'ctx_done_ok',
          state: 'succeeded',
          workerState: 'settled',
          projection: { outcome: 'succeeded', liveness: { verdict: 'exited' } },
          resource: { endpointIncarnation: `structured:${normalDoneChild.id}` }
        }
      ]
    )
    const crashedResolved = crashedEnriched.find((s) => s.id === crashedChild.id)
    const runningResolved = crashedEnriched.find((s) => s.id === runningChild.id)
    const normalDoneResolved = crashedEnriched.find((s) => s.id === normalDoneChild.id)
    const parentResolved = crashedEnriched.find((s) => s.id === parentBot.id)
    assert.equal(crashedResolved?.interruption?.kind, 'failed')
    assert.equal(crashedResolved?.parentSessionId, parentBot.id)
    assert.equal(runningResolved?.rawState, 'working', 'live worker flicker stays working per v0.8.18')
    assert.equal(normalDoneResolved?.interruption, undefined, 'succeeded exited worker is never misclassified as failed')
    assert.equal(parentResolved?.activeChildCount, 1, 'failed child must NOT inflate activeChildCount')

    const recStore = reconcileSessions(emptyStore(), crashedEnriched, {
      now,
      seedExistingDoneOnFirstRun: false
    }).store
    const built = buildCards(recStore, crashedEnriched, [], [])
    const parentCard = built.cards.find((c) => c.id === parentBot.id)
    const crashedCard = built.cards.find((c) => c.id === crashedChild.id)
    const runningCard = built.cards.find((c) => c.id === runningChild.id)
    const normalDoneCard = built.cards.find((c) => c.id === normalDoneChild.id)
    assert.equal(parentCard?.bucket, 'working')
    assert.equal(runningCard?.bucket, 'working')
    assert.equal(normalDoneCard, undefined, 'normal completed subordinate worker stays hidden from review/done per v0.8.18')
    assert.equal(crashedCard?.bucket, 'review')
    assert.equal(crashedCard?.interruption?.kind, 'failed')
    assert.ok(parentCard?.childSessionIds?.includes(crashedChild.id))
    assert.ok(parentCard?.childSessionIds?.includes(runningChild.id))
    assert.equal(isWorkerDispatchClosed({ dispatchStatus: 'closed' }), true)
    assert.equal(isWorkerDispatchClosed({ dispatchStatus: 'open', workerState: 'running' }), false)
  })

  test('interrupted subordinate worker surfaces in review instead of hiding, stays done after manual complete, and wakes on new interruption', () => {
    const t0 = 1_798_000_000_000
    const workerRunning = session({
      id: 'worker-int-1',
      rawState: 'working',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hasLiveParent: true,
      lastAssistantMessage: '',
      updatedAt: t0
    })
    const step1 = reconcileSessions(emptyStore(), [workerRunning], { now: t0, seedExistingDoneOnFirstRun: true })
    assert.equal(step1.store.records['worker-int-1'].bucket, 'working')

    // Worker hits quota/restart interruption with empty reply -> MUST NOT hide via Rule C or !normHash; surfaces in review!
    const workerInterrupted: LiveSession = {
      ...workerRunning,
      rawState: 'done',
      updatedAt: t0 + 5_000,
      lastAssistantMessage: '',
      interruption: { kind: 'cancelled', label: '意外中止' }
    }
    const step2 = reconcileSessions(step1.store, [workerInterrupted], {
      now: t0 + 5_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(step2.store.records['worker-int-1'].bucket, 'review')
    assert.equal(step2.newlyInReview.length, 1)

    const builtReview = buildCards(step2.store, [workerInterrupted], [])
    assert.equal(builtReview.counts.review, 1)
    assert.equal(builtReview.cards[0]?.id, 'worker-int-1')
    assert.equal(builtReview.cards[0]?.interruption?.kind, 'cancelled')

    // User manually clicks Complete to dismiss this interruption -> moves to done and MUST NOT resurrect on subsequent polls!
    const doneStore = markCardDone(step2.store, workerInterrupted, t0 + 10_000)
    assert.equal(doneStore.records['worker-int-1'].bucket, 'done')

    const pollSame = reconcileSessions(doneStore, [workerInterrupted], {
      now: t0 + 20_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(pollSame.store.records['worker-int-1'].bucket, 'done')
    assert.equal(pollSame.newlyInReview.length, 0)
    assert.equal(pollSame.dirty, false)

    // Subsequent brand-new interruption on the same session resurfaces cleanly in review.
    const workerNewFailure: LiveSession = {
      ...workerInterrupted,
      updatedAt: t0 + 30_000,
      lastAssistantMessage: 'Individual quota reached',
      interruption: { kind: 'quota', label: '配额不足', detail: 'Individual quota reached' }
    }
    const pollNewInt = reconcileSessions(pollSame.store, [workerNewFailure], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(pollNewInt.store.records['worker-int-1'].bucket, 'review')
    assert.equal(pollNewInt.newlyInReview.length, 1)
  })

  test('reconcileSessions auto-cleans stale >12h historical review records resurrected by v0.6.5 while preserving genuine review and manual reopen', () => {
    const H = 60 * 60 * 1000
    const now = 1_797_014_800_000
    const elevenDaysAgo = now - 11 * 24 * H

    // 1. Reproduce stale-session case: was done 11 days ago, pushed into `review` by v0.6.5 false interruption with ackCursor intact & completedAt=null
    const staleSess = session({
      id: 'dddd0001-0000-4000-8000-000000000005',
      rawState: 'done',
      updatedAt: elevenDaysAgo,
      lastAssistantMessage: '检测到这是标准模板派生项目。'
    })
    const v065FalseReviewStore = reconcileSessions(
      markCardDone(emptyStore(), staleSess, elevenDaysAgo + 5_000),
      [{ ...staleSess, interruption: { kind: 'cancelled', label: '意外中止' } }],
      { now: now - 60_000, seedExistingDoneOnFirstRun: true }
    ).store
    assert.equal(v065FalseReviewStore.records[staleSess.id].bucket, 'review')
    assert.equal(v065FalseReviewStore.records[staleSess.id].completedAt, null)
    assert.equal(v065FalseReviewStore.records[staleSess.id].manualReopenAt, null)

    // Upgrading to v0.6.6: interruption is no longer detected -> reconcileSessions cleanly converges it back to `done`!
    const cleaned = reconcileSessions(v065FalseReviewStore, [staleSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(cleaned.store.records[staleSess.id].bucket, 'done')
    assert.ok(cleaned.store.records[staleSess.id].completedAt)
    assert.equal(cleaned.newlyInReview.length, 0)

    // 2. Genuine overnight unreviewed card (>12h old, never acked, entered review right when finished) MUST stay in review!
    const overnightSess = session({
      id: 'overnight-real-review',
      rawState: 'done',
      updatedAt: now - 14 * H,
      lastAssistantMessage: '昨晚已写完方案，等你早上审查。'
    })
    const overnightWorking = reconcileSessions(
      emptyStore(),
      [{ ...overnightSess, rawState: 'working', lastAssistantMessage: '' }],
      { now: now - 14 * H - 60_000, seedExistingDoneOnFirstRun: true }
    ).store
    const overnightReview = reconcileSessions(overnightWorking, [overnightSess], {
      now: now - 14 * H,
      seedExistingDoneOnFirstRun: true
    }).store
    assert.equal(overnightReview.records[overnightSess.id].bucket, 'review')

    const afterMorningPoll = reconcileSessions(overnightReview, [overnightSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(afterMorningPoll.store.records[overnightSess.id].bucket, 'review')

    // 3. Manually reopened >12h historical session (`manualReopenAt != null`) MUST stay in review!
    const reopenedStore = reopenCardToReview(cleaned.store, staleSess, now - 10_000)
    const afterReopenPoll = reconcileSessions(reopenedStore, [staleSess], {
      now,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(afterReopenPoll.store.records[staleSess.id].bucket, 'review')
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

  test('B1: reconcileSessions keeps existing review on backfilled Bot chats, puts new/done ones into done without resurrection, and stays zero-write on idle polls', () => {
    const H = 60 * 60 * 1000
    const now = 1_797_085_000_000

    // Seed store: `e82e` was in `review`, `d913` was in `done` with slightly different reply text & timestamp.
    const liveReview = session({
      id: 'e82e',
      workspace: 'Nova',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Nova',
      title: '每日多服务健康度与构建巡检',
      rawState: 'done',
      lastAssistantMessage: '6 个服务纯 HTTP 健康检查正常，仅命中 1 项慢查询告警。',
      updatedAt: now - 14 * H
    })
    const liveDone = session({
      id: 'd913',
      workspace: '🤖 Atlas',
      repo: 'Bots',
      isBotChat: true,
      botName: '🤖 Atlas',
      title: 'Board项目UI优化',
      rawState: 'done',
      lastAssistantMessage: '原来的 200 字截断回复内容，已经点过完成并归档。',
      updatedAt: now - 48 * H
    })

    let store = reconcileSessions(emptyStore(), [{ ...liveReview, rawState: 'working', lastAssistantMessage: '' }], {
      now: now - 14 * H - 60_000,
      seedExistingDoneOnFirstRun: true
    }).store
    store = reconcileSessions(store, [liveReview], {
      now: now - 14 * H,
      seedExistingDoneOnFirstRun: true
    }).store
    store = markCardDone(store, liveDone, now - 47 * H)
    assert.equal(store.records['e82e'].bucket, 'review')
    assert.equal(store.records['d913'].bucket, 'done')

    // Now tabs are evicted: all 3 come in via `isBackfilledBotChat: true` (including brand-new `new-off`).
    const backfilledSessions: LiveSession[] = [
      { ...liveReview, paneKey: '', isBackfilledBotChat: true },
      {
        ...liveDone,
        paneKey: '',
        lastAssistantMessage: 'bot chats 返回的 118 字摘要版本（与之前 200 字截断不同）',
        updatedAt: now - 48 * H + 5_000,
        isBackfilledBotChat: true
      },
      session({
        id: 'new-off',
        workspace: 'Echo',
        repo: 'Bots',
        isBotChat: true,
        botName: 'Echo',
        paneKey: '',
        title: '边缘节点配置使用说明',
        rawState: 'done',
        lastAssistantMessage: '收到！现在刷新订阅就能看到整齐的 12 个新名字。',
        updatedAt: now - 72 * H,
        isBackfilledBotChat: true
      })
    ]

    const r1 = reconcileSessions(store, backfilledSessions, { now, seedExistingDoneOnFirstRun: true })
    assert.equal(r1.store.records['e82e'].bucket, 'review', 'previously review backfilled chat stays in review')
    assert.equal(r1.store.records['d913'].bucket, 'done', 'previously done chat must NOT resurrect on lastSaid diff')
    assert.equal(r1.store.records['new-off'].bucket, 'done', 'newly discovered backfilled chat goes to done')
    assert.equal(r1.newlyInReview.length, 0, 'backfilled chats must not spam newlyInReview notifications')

    // Second unchanged poll MUST satisfy zero-idle-write invariant (`dirty === false`).
    const r2 = reconcileSessions(r1.store, backfilledSessions, { now: now + 5_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r2.dirty, false)

    // Reopening `d913` back into `agent list` (no longer backfilled) keeps single card in `done` without resurrecting!
    const reopenedInAgentList = [liveDone]
    const r3 = reconcileSessions(r2.store, reopenedInAgentList, { now: now + 10_000, seedExistingDoneOnFirstRun: true })
    assert.equal(r3.store.records['d913'].bucket, 'done')
    const built = buildCards(r3.store, reopenedInAgentList, [])
    assert.equal(built.cards.filter((c) => c.id === 'd913').length, 1)
  })

  test('A2: multi-turn chat preserves completed prior turn as Done snapshot card, skips vague follow-ups, dedupes current turn, supports archive, and respects cap/budget', () => {
    const H = 60 * 60 * 1000
    const now = 1_797_085_000_000

    // Turn 1: substantive Spotlight optimization task finishes
    const turn1Working = session({
      id: 'chat-spot',
      workspace: 'Echo',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Echo',
      title: '排查索引服务 CPU 占用异常',
      prompt: '帮我把构建目录和 .tmp 目录的索引监听关掉，降低 CPU 负载',
      rawState: 'working',
      lastAssistantMessage: '',
      updatedAt: now - 3 * H
    })
    let store = reconcileSessions(emptyStore(), [turn1Working], {
      now: now - 3 * H,
      seedExistingDoneOnFirstRun: false
    }).store

    const turn1Done: LiveSession = {
      ...turn1Working,
      rawState: 'done',
      lastAssistantMessage: '验收全部通过！你刚加的 5 个目录索引已 100% 归零，mds 进程明显下降。',
      updatedAt: now - 2 * H
    }
    store = reconcileSessions(store, [turn1Done], {
      now: now - 2 * H,
      seedExistingDoneOnFirstRun: false
    }).store
    assert.equal(Object.keys(store.turnSnapshots ?? {}).length, 0, 'no snapshot while still on same turn')

    // Vague follow-up ("继续") MUST NOT create a duplicate/spam snapshot card!
    const vagueFollowUp: LiveSession = {
      ...turn1Done,
      prompt: '继续',
      rawState: 'working',
      updatedAt: now - 90 * 60_000
    }
    store = reconcileSessions(store, [vagueFollowUp], {
      now: now - 90 * 60_000,
      seedExistingDoneOnFirstRun: false
    }).store
    assert.equal(Object.keys(store.turnSnapshots ?? {}).length, 0, 'vague follow-up must not spawn a snapshot')

    const vagueDone: LiveSession = {
      ...vagueFollowUp,
      rawState: 'done',
      lastAssistantMessage: '验收全部通过！你刚加的 5 个目录索引已 100% 归零，mds CPU 已回落到 2.4%。',
      updatedAt: now - 85 * 60_000
    }
    store = reconcileSessions(store, [vagueDone], {
      now: now - 85 * 60_000,
      seedExistingDoneOnFirstRun: false
    }).store
    assert.equal(Object.keys(store.turnSnapshots ?? {}).length, 0)

    // Turn 2: new substantive task starts in the SAME chat -> Turn 1 automatically becomes a Done snapshot card!
    const turn2Working: LiveSession = {
      ...vagueDone,
      prompt: '帮我盘点 archive-projects 里面以前的老项目分别是干嘛的，按类型分组整理给我挑',
      rawState: 'working',
      lastAssistantMessage: '正在盘点 27 个子目录的体积和最后修改时间…',
      updatedAt: now - 10 * 60_000
    }
    const rTurn2 = reconcileSessions(store, [turn2Working], {
      now: now - 10 * 60_000,
      seedExistingDoneOnFirstRun: false
    })
    store = rTurn2.store
    const snaps1 = Object.values(store.turnSnapshots ?? {})
    assert.equal(snaps1.length, 1)
    assert.equal(snaps1[0].sessionId, 'chat-spot')
    assert.equal(snaps1[0].title, '排查索引服务 CPU 占用异常')
    assert.match(snaps1[0].replyPreview, /5 个目录索引已 100% 归零/)
    assert.equal(snaps1[0].completedAt, now - 85 * 60_000)

    // Live card is in `working`, snapshot card is in `done` (no duplicate of the same turn!)
    const builtWorking = buildCards(store, [turn2Working], [])
    assert.equal(builtWorking.counts.working, 1)
    assert.equal(builtWorking.counts.done, 1)
    const snapCard = builtWorking.cards.find((c) => c.isTurnSnapshot)
    assert.ok(snapCard)
    assert.equal(snapCard.bucket, 'done')
    assert.equal(snapCard.sourceSessionId, 'chat-spot')

    // Turn 2 completes -> Turn 2 in `review`, Turn 1 stays in `done`
    const turn2Done: LiveSession = {
      ...turn2Working,
      rawState: 'done',
      lastAssistantMessage: 'archive-projects 共 27 项约 27.1 GB，已按能不能放心删分成 3 组给你挑。',
      updatedAt: now - 5 * 60_000
    }
    store = reconcileSessions(store, [turn2Done], {
      now: now - 5 * 60_000,
      seedExistingDoneOnFirstRun: false
    }).store
    const builtReview = buildCards(store, [turn2Done], [])
    assert.equal(builtReview.counts.review, 1)
    assert.equal(builtReview.counts.done, 1)

    // Turn 3 starts -> Turn 2 ALSO gets its own snapshot card with Turn 2's prompt-derived title!
    const turn3Working: LiveSession = {
      ...turn2Done,
      prompt: '保留核心工具目录，其余 26 个历史归档目录全部清理并复测磁盘空间',
      rawState: 'working',
      lastAssistantMessage: '',
      updatedAt: now
    }
    store = reconcileSessions(store, [turn3Working], { now, seedExistingDoneOnFirstRun: false }).store
    const snaps2 = Object.values(store.turnSnapshots ?? {})
    assert.equal(snaps2.length, 2)
    const turn2Snap = snaps2.find((s) => s.id !== snaps1[0].id)!
    assert.match(turn2Snap.title, /盘点.*archive-projects|老项目/)
    assert.notEqual(turn2Snap.title, snaps1[0].title)

    // Archive and unarchive snapshot card
    const archivedStore = archiveCard(store, snaps1[0].id, now + 1_000)
    const builtArchived = buildCards(archivedStore, [turn3Working], [])
    assert.equal(builtArchived.counts.done, 1)
    assert.equal(builtArchived.archivedCards.length, 1)
    assert.equal(builtArchived.archivedCards[0].id, snaps1[0].id)

    const unarchivedStore = unarchiveCard(archivedStore, snaps1[0].id, now + 2_000)
    assert.equal(buildCards(unarchivedStore, [turn3Working], []).counts.done, 2)

    // Cap & TTL pruning + storage budget guard
    const manySnaps: Record<string, (typeof snaps1)[0]> = {}
    for (let i = 0; i < MAX_TURN_SNAPSHOTS + 10; i += 1) {
      const sid = `sess-${Math.floor(i / 2)}`
      const id = `turn:${sid}:p:${i}`
      manySnaps[id] = {
        ...snaps1[0],
        id,
        sessionId: sid,
        turnFingerprint: `p:${i}`,
        title: `历史回合任务 ${i}`,
        replyPreview: `这是第 ${i} 个历史回合的完整回复内容，用于验证上限与字节预算裁剪。`.repeat(4),
        completedAt: i === 0 ? now - TURN_SNAPSHOT_TTL_MS - 1_000 : now - (MAX_TURN_SNAPSHOTS + 10 - i) * 60_000
      }
    }
    // Also add 7 snapshots on a single session to verify per-session cap (5).
    for (let j = 0; j < MAX_TURN_SNAPSHOTS_PER_SESSION + 2; j += 1) {
      const id = `turn:single-heavy:p:${j}`
      manySnaps[id] = {
        ...snaps1[0],
        id,
        sessionId: 'single-heavy',
        turnFingerprint: `p:${j}`,
        completedAt: now - (10 - j) * 1000
      }
    }
    const pruned = reconcileSessions({ ...store, turnSnapshots: manySnaps }, [turn3Working], {
      now,
      seedExistingDoneOnFirstRun: false
    }).store
    const prunedList = Object.values(pruned.turnSnapshots ?? {})
    assert.ok(prunedList.length <= MAX_TURN_SNAPSHOTS)
    assert.ok(!pruned.turnSnapshots?.['turn:sess-0:p:0'], 'expired >14d snapshot pruned')
    assert.equal(
      prunedList.filter((s) => s.sessionId === 'single-heavy').length,
      MAX_TURN_SNAPSHOTS_PER_SESSION,
      'per-session cap enforced'
    )

    // Storage budget fitting drops oldest snapshots first to stay strictly within budget
    const fitRes = fitReviewStoreForStorageWithReport(pruned, 4 * 1024)
    assert.equal(fitRes.report.withinBudget, true)
    assert.ok((fitRes.report.droppedTurnSnapshots ?? 0) > 0)
    assert.ok(Buffer.byteLength(JSON.stringify(fitRes.store), 'utf8') <= 4 * 1024)
  })

  test('non-owner turns never create CompletedTurnSnapshot or hijack activeTurn, [Orca: ...] prefixed owner turns survive, and purgeNonOwnerTurnSnapshots cleans legacy junk', () => {
    const H = 60 * 60 * 1000
    const now = 1_797_090_000_000

    // Owner turn 1 with [Orca: ...] system hint prefix -> must be tracked cleanly with hint stripped!
    const ownerTurn1Done = session({
      id: 'bot-atlas-chat',
      workspace: 'Atlas',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Atlas',
      title: '示例功能自动定位',
      prompt:
        '[Orca: if you asked your owner a question in this chat, put it on an item as Needs you.]\n\n帮我给示例卡片加上打开后自动查找的功能',
      rawState: 'done',
      lastAssistantMessage: '查清楚了，打开示例卡片后可以自动触发查找。',
      updatedAt: now - 3 * H
    })
    let store = reconcileSessions(emptyStore(), [ownerTurn1Done], {
      now: now - 3 * H,
      seedExistingDoneOnFirstRun: false
    }).store
    assert.equal(Object.keys(store.turnSnapshots ?? {}).length, 0)
    assert.equal(
      store.records['bot-atlas-chat']?.activeTurn?.promptPreview,
      '帮我给示例卡片加上打开后自动查找的功能'
    )
    const ownerTurn1Fp = store.records['bot-atlas-chat']?.activeTurn?.fingerprint
    assert.ok(ownerTurn1Fp && ownerTurn1Fp.startsWith('p:'))

    // Interleaved non-owner turns: Worker escalation, worker_done, dispatch question, item mail, plugin handoff, pure [Orca: ...], automation Result of
    const nonOwnerPrompts: Array<{ prompt: string; promptMailType?: string; isAutomationRun?: boolean }> = [
      {
        prompt:
          '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) [HIGH] (escalation) ────\nSubject: Worker stopped without reporting\nWorker structworker_aaaa0001 ended its turn without sending worker_done',
        promptMailType: 'escalation'
      },
      {
        prompt:
          '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) (worker_done) ────\nSubject: v1.0.0 已落地并实测通过\n已完成全部门禁验收',
        promptMailType: 'worker_done'
      },
      {
        prompt: '──── From: DISPATCH:CTX_AAAA00000002 (dispatch:ctx_aaaa00000002) (question) ────\nSubject: Question\n是否回滚迁移？',
        promptMailType: 'question'
      },
      {
        prompt: '──── From: ORCA:ITEMS (orca:items) (status) ────\nSubject: Your owner updated (item 3 "示例任务丙")\nYour owner answered',
        promptMailType: 'status'
      },
      {
        prompt:
          '──── From: PLUGIN:TRIAGE-INBOX (plugin:triage-inbox) (handoff) ────\nSubject: 回复事项 #3\n针对事项 #3「示例任务丙」的拍板回复：自动查找',
        promptMailType: 'handoff'
      },
      {
        prompt: '[Orca: Item 3 is In progress but nothing is running for it.]'
      },
      {
        prompt: 'Result of "定时巡检任务 (/nightly-check)":\n\n今日完成 6 项巡检。'
      },
      {
        prompt: '检查示例插件的审核结果。',
        isAutomationRun: true
      }
    ]

    for (let i = 0; i < nonOwnerPrompts.length; i += 1) {
      const item = nonOwnerPrompts[i]
      const sysSession: LiveSession = {
        ...ownerTurn1Done,
        prompt: item.prompt,
        promptMailType: item.promptMailType,
        isAutomationRun: item.isAutomationRun,
        rawState: 'done',
        lastAssistantMessage: `已处理系统通知 #${i}，并更新了对应的后台任务状态。`,
        updatedAt: now - (2 * H - i * 60_000)
      }
      store = reconcileSessions(store, [sysSession], {
        now: now - (2 * H - i * 60_000),
        seedExistingDoneOnFirstRun: false
      }).store
      assert.equal(
        Object.keys(store.turnSnapshots ?? {}).length,
        0,
        `non-owner turn #${i} must NOT spawn a snapshot card`
      )
      if (!item.isAutomationRun) {
        assert.equal(
          store.records['bot-atlas-chat']?.activeTurn?.fingerprint,
          ownerTurn1Fp,
          `non-owner turn #${i} must preserve previous owner activeTurn`
        )
      }
    }

    // Dedicated automation chat must never produce a snapshot even across turns
    const autoChat1 = session({
      id: 'auto-daily-check',
      workspace: 'Nova',
      repo: 'Bots',
      isBotChat: true,
      botName: 'Nova',
      title: '每日服务健康巡检',
      prompt: '你是 Nova，执行每日服务静默健康巡检，严禁修改任何代码。',
      isAutomationRun: true,
      rawState: 'done',
      lastAssistantMessage: '每日服务健康巡检报告：全部正常。',
      updatedAt: now - H
    })
    store = reconcileSessions(store, [autoChat1], { now: now - H, seedExistingDoneOnFirstRun: false }).store
    assert.equal(store.records['auto-daily-check']?.activeTurn, undefined)
    assert.equal(Object.keys(store.turnSnapshots ?? {}).length, 0)

    // Now test purgeNonOwnerTurnSnapshots on realistic legacy persisted store
    const ownerSnap = {
      id: 'turn:echo-home:p:34:1vd8fg3',
      sessionId: 'echo-home',
      turnFingerprint: 'p:34:1vd8fg3',
      title: '关闭开关后是否仍受影响',
      promptPreview: '如果不关闭开关，它不是已经生效了吗？我的配置还会有这个问题吗',
      replyPreview: '会的——即使切到备用模式，只要该开关开着仍会冲突。',
      replyHash: 'hash-owner-1',
      completedAt: now - 2 * H,
      workspace: 'Echo',
      repo: 'Bots',
      worktreeId: 'folder:echo',
      agent: 'antigravity',
      isBotChat: true,
      botName: 'Echo'
    }
    const legacyWorkerStoppedSnap = {
      id: 'turn:demo-coord-1:p:62:1xne982',
      sessionId: 'demo-coord-1',
      turnFingerprint: 'p:62:1xne982',
      title: 'Worker stopped without …',
      promptPreview: 'Worker stopped without reporting Worker structworker',
      replyPreview: '示例问题查清楚了：需要你选替代做法。',
      replyHash: 'hash-worker-esc',
      completedAt: now - H,
      workspace: 'Atlas',
      repo: 'Bots',
      worktreeId: 'folder:atlas',
      agent: 'claude',
      isBotChat: true,
      botName: 'Atlas'
    }
    const legacyAutoSnap = {
      id: 'turn:demo-auto-1:a:160:1atkyck',
      sessionId: 'demo-auto-1',
      turnFingerprint: 'a:160:1atkyck',
      title: 'Nova',
      replyPreview: '每日服务健康巡检异常报告',
      replyHash: 'hash-auto',
      completedAt: now - 3 * H,
      workspace: 'Nova',
      repo: 'Bots',
      worktreeId: 'folder:nova',
      agent: 'antigravity',
      isBotChat: true,
      botName: 'Nova'
    }
    const legacyHandoffSnap = {
      id: 'turn:demo-coord-1:p:40:handoff',
      sessionId: 'demo-coord-1',
      turnFingerprint: 'p:40:handoff',
      title: '回复事项 #1',
      promptPreview: '针对事项 #1「示例任务甲」的拍板回复：要，示例任务单独留一张已完成卡',
      replyPreview: '已按拍板方案推进。',
      replyHash: 'hash-handoff',
      completedAt: now - 4 * H,
      workspace: 'Atlas',
      repo: 'Bots',
      worktreeId: 'folder:atlas',
      agent: 'claude',
      isBotChat: true,
      botName: 'Atlas'
    }

    const dirtyStore = {
      version: 2 as const,
      bootstrapped: true,
      records: {
        'demo-coord-1': {
          id: 'demo-coord-1',
          bucket: 'done' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: now - 10_000,
          lastReplyHash: 'h1',
          reviewSinceAt: null,
          completedAt: now - 10_000,
          ackCursor: null,
          activeTurn: {
            fingerprint: 'p:68:v13juv',
            title: '示例功能落地并实测通过（v0…',
            promptPreview: '示例功能落地并实测通过（v1.0.0） 已按方案 C 实现示例功能',
            replyHash: 'h1',
            replyPreview: '已更新到 v1.0.0。',
            completedAt: now - 10_000,
            completed: true
          },
          lastSeenAt: now
        }
      },
      turnSnapshots: {
        [ownerSnap.id]: ownerSnap,
        [legacyWorkerStoppedSnap.id]: legacyWorkerStoppedSnap,
        [legacyAutoSnap.id]: legacyAutoSnap,
        [legacyHandoffSnap.id]: legacyHandoffSnap
      }
    }

    const purged = purgeNonOwnerTurnSnapshots(dirtyStore, {
      automationSessionIds: ['demo-auto-1'],
      nonOwnerPromptsBySession: {
        'demo-coord-1': [
          '──── From: STRUCTWORKER_AAAA0001-0000-4000-8000-000000000001 (structworker_aaaa0001-0000-4000-8000-000000000001) (worker_done) ────\nSubject: 示例功能落地并实测通过（v1.0.0）\n已按方案 C 实现示例功能'
        ]
      }
    })
    assert.equal(purged.changed, true)
    assert.equal(purged.removedSnapshots.length, 3)
    assert.equal(purged.clearedActiveTurnCount, 1)
    assert.equal(purged.store.nonOwnerTurnSnapshotsCleanedV1, true)
    assert.deepEqual(Object.keys(purged.store.turnSnapshots ?? {}), [ownerSnap.id])
    assert.equal(purged.store.records['demo-coord-1']?.activeTurn, undefined)
  })

  test('snoozed card transitions directly to done via markCardDone (clears snooze, stays done past old wake time, revives only on genuine new reply)', () => {
    const t0 = 1_770_000_000_000
    const s = session({
      id: 'chat-snooze-done',
      rawState: 'done',
      title: '暂缓后直接标记完成',
      lastAssistantMessage: '第一版方案已整理好，先暂缓稍后看。',
      updatedAt: t0
    })

    // 1. Review -> Snoozed (2h timer)
    let store = reconcileSessions(emptyStore(), [s], { now: t0 + 1_000, seedExistingDoneOnFirstRun: false }).store
    assert.equal(store.records[s.id]?.bucket, 'review')

    store = snoozeCard(store, s, '2h', t0 + 2_000)
    assert.equal(store.records[s.id]?.bucket, 'snoozed')
    const oldUntilAt = store.records[s.id]?.snooze?.untilAt ?? 0
    assert.ok(oldUntilAt > t0 + 2_000)

    // 2. Snoozed -> Done directly via markCardDone
    const completedAt = t0 + 10_000
    store = markCardDone(store, s, completedAt)
    const rec = store.records[s.id]
    assert.equal(rec?.bucket, 'done')
    assert.equal(rec?.snooze, null)
    assert.equal(rec?.completedAt, completedAt)
    assert.equal(rec?.archivedAt, null)

    const builtDone = buildCards(store, [s], [])
    assert.equal(builtDone.counts.snoozed, 0)
    assert.equal(builtDone.counts.done, 1)
    assert.equal(builtDone.cards[0]?.bucket, 'done')
    assert.equal(builtDone.cards[0]?.snooze, null)

    // 3. Past the old snooze wake-up timestamp, unchanged session MUST stay in done (never wakes back into review)
    const afterOldWake = reconcileSessions(store, [s], {
      now: oldUntilAt + 60_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(afterOldWake.store.records[s.id]?.bucket, 'done')
    assert.equal(afterOldWake.store.records[s.id]?.snooze, null)
    assert.equal(afterOldWake.newlyInReview.length, 0)

    // 4. Genuine new reply arrives later -> enters review normally
    const sNewReply: LiveSession = {
      ...s,
      lastAssistantMessage: '又补充了一版详细验收清单，请审阅。',
      updatedAt: oldUntilAt + 120_000
    }
    const afterNewReply = reconcileSessions(afterOldWake.store, [sNewReply], {
      now: oldUntilAt + 121_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(afterNewReply.store.records[s.id]?.bucket, 'review')
    assert.equal(afterNewReply.newlyInReview.length, 1)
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

  test('buildCards keeps stable ordering across all 4 tabs (review, working, snoozed, done) despite updatedAt jitter', () => {
    const base = 1_700_000_000_000
    const mkSessions = (jitter: number): LiveSession[] => [
      session({ id: 'rev-1', rawState: 'done', title: 'R1', updatedAt: base + 1000 + jitter }),
      session({ id: 'rev-2', rawState: 'done', title: 'R2', updatedAt: base + 2000 }),
      session({ id: 'wrk-p', rawState: 'done', activeChildCount: 2, title: 'WP', updatedAt: base + 3000 }),
      session({ id: 'wrk-c1', rawState: 'working', parentSessionId: 'wrk-p', title: 'WC1', updatedAt: base + 3100 + jitter }),
      session({ id: 'wrk-c2', rawState: 'working', parentSessionId: 'wrk-p', title: 'WC2', updatedAt: base + 3200 }),
      session({ id: 'snz-1', rawState: 'done', title: 'S1', updatedAt: base + 4000 + jitter }),
      session({ id: 'snz-2', rawState: 'done', title: 'S2', updatedAt: base + 4100 }),
      session({ id: 'done-1', rawState: 'done', title: 'D1', updatedAt: base + 5000 + jitter }),
      session({ id: 'done-2', rawState: 'done', title: 'D2', updatedAt: base + 5100 })
    ]

    const store = {
      ...emptyStore(),
      bootstrapped: true,
      records: {
        'rev-1': { id: 'rev-1', bucket: 'review' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 1000, lastReplyHash: 'h1', reviewSinceAt: base + 1000, completedAt: null, ackCursor: null, lastSeenAt: base },
        'rev-2': { id: 'rev-2', bucket: 'review' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 2000, lastReplyHash: 'h2', reviewSinceAt: base + 2000, completedAt: null, ackCursor: null, lastSeenAt: base },
        'wrk-p': { id: 'wrk-p', bucket: 'working' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 3000, lastReplyHash: '', reviewSinceAt: null, workingSinceAt: base + 3000, completedAt: null, ackCursor: null, lastSeenAt: base },
        'wrk-c1': { id: 'wrk-c1', bucket: 'working' as const, lastRawState: 'working' as const, lastUpdatedAt: base + 3100, lastReplyHash: '', reviewSinceAt: null, workingSinceAt: base + 3100, completedAt: null, ackCursor: null, lastSeenAt: base },
        'wrk-c2': { id: 'wrk-c2', bucket: 'working' as const, lastRawState: 'working' as const, lastUpdatedAt: base + 3200, lastReplyHash: '', reviewSinceAt: null, workingSinceAt: base + 3200, completedAt: null, ackCursor: null, lastSeenAt: base },
        'snz-1': { id: 'snz-1', bucket: 'snoozed' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 4000, lastReplyHash: 'hs1', reviewSinceAt: null, completedAt: null, snooze: { mode: 'until_new_reply' as const, snoozedAt: base + 4000, untilAt: null, baselineReplyHash: 'hs1', baselineTurnAt: base + 4000 }, ackCursor: null, lastSeenAt: base },
        'snz-2': { id: 'snz-2', bucket: 'snoozed' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 4100, lastReplyHash: 'hs2', reviewSinceAt: null, completedAt: null, snooze: { mode: 'until_new_reply' as const, snoozedAt: base + 4100, untilAt: null, baselineReplyHash: 'hs2', baselineTurnAt: base + 4100 }, ackCursor: null, lastSeenAt: base },
        'done-1': { id: 'done-1', bucket: 'done' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 5000, lastReplyHash: 'hd1', reviewSinceAt: null, completedAt: base + 5000, ackCursor: null, lastSeenAt: base },
        'done-2': { id: 'done-2', bucket: 'done' as const, lastRawState: 'done' as const, lastUpdatedAt: base + 5100, lastReplyHash: 'hd2', reviewSinceAt: null, completedAt: base + 5100, ackCursor: null, lastSeenAt: base }
      }
    }

    const before = buildCards(store, mkSessions(0), [])
    const afterJitter = buildCards(store, mkSessions(900_000), [])

    for (const bucket of ['review', 'working', 'snoozed', 'done'] as const) {
      assert.deepEqual(
        afterJitter.cards.filter((c) => c.bucket === bucket).map((c) => c.id),
        before.cards.filter((c) => c.bucket === bucket).map((c) => c.id),
        `bucket "${bucket}" order must remain stable under updatedAt jitter`
      )
    }
  })

  test('buildCards strictly deduplicates duplicate session bare IDs and applyTaskStepsLookupToCache preserves steps on SQLite failure', () => {
    const t0 = 1_797_100_000_000
    const dupA = session({
      id: 'orca_session_id:dup-growth-1',
      workspace: 'GrowthBot',
      isBotChat: true,
      botName: 'GrowthBot',
      title: '季度增长周报与长尾词扩展分析',
      updatedAt: t0,
      taskSteps: [
        { title: '步骤 1', status: 'done' },
        { title: '步骤 2', status: 'done' }
      ]
    })
    const dupB = session({
      id: 'dup-growth-1',
      workspace: 'GrowthBot',
      isBotChat: true,
      botName: 'GrowthBot',
      title: '季度增长周报与长尾词扩展分析',
      updatedAt: t0
    })
    const other = session({
      id: 'feat-other-2',
      workspace: 'feat-perf',
      title: '性能优化任务',
      updatedAt: t0 - 1000
    })

    const built = buildCards(emptyStore(), [dupA, dupB, other], [])
    const reviewCards = built.cards.filter((c) => c.bucket === 'review')
    assert.equal(reviewCards.length, 2, 'duplicate bare session IDs must never emit 2 cards')
    assert.equal(built.counts.review, 2)
    assert.equal(reviewCards[0].id, 'orca_session_id:dup-growth-1')
    assert.equal(reviewCards[0].taskSteps?.length, 2)

    // Verify taskStepsCache preservation on transient SQLite query failure/timeout
    const cache = new Map<string, TaskStepsCacheEntry>()
    const updatedAtByBare = new Map([['dup-growth-1', t0]])
    const rawStateByBare = new Map([['dup-growth-1', 'done' as const]])
    const validEntry = {
      steps: [
        { title: '1', status: 'done' as const },
        { title: '2', status: 'done' as const },
        { title: '3', status: 'done' as const },
        { title: '4', status: 'done' as const }
      ]
    }

    assert.equal(
      applyTaskStepsLookupToCache(
        cache,
        ['orca_session_id:dup-growth-1'],
        { ok: true, entries: new Map([['dup-growth-1', validEntry]]) },
        updatedAtByBare,
        rawStateByBare
      ),
      true
    )
    assert.equal(cache.get('dup-growth-1')?.entry?.steps.length, 4)

    // Transient SQLite lock / timeout (`ok: false`) MUST NOT wipe cached 4/4 steps to null
    assert.equal(
      applyTaskStepsLookupToCache(
        cache,
        ['orca_session_id:dup-growth-1'],
        { ok: false, entries: new Map() },
        updatedAtByBare,
        rawStateByBare
      ),
      false
    )
    assert.equal(cache.get('dup-growth-1')?.entry?.steps.length, 4)

    // Genuine successful query returning no steps (`ok: true`, empty map) clears cache cleanly
    assert.equal(
      applyTaskStepsLookupToCache(
        cache,
        ['orca_session_id:dup-growth-1'],
        { ok: true, entries: new Map() },
        updatedAtByBare,
        rawStateByBare
      ),
      true
    )
    assert.equal(cache.get('dup-growth-1')?.entry, null)
  })

  test('normalizeStore and reconcileSessions purge legacy offline Tidy-up zombie records while preserving normal sessions mentioning tidy-up', () => {
    const now = 1_797_280_000_000
    const longTidyTitle =
      'Tidy-up: tidy your memory using your chats since your last tidy-up. You have no tools in this run: everything you need is below, and Orca writes your files from your reply. - Keep MEMORY.md a short in'
    const rawStore = {
      version: 2 as const,
      bootstrapped: true,
      records: {
        'zombie-tidy-1': {
          id: 'zombie-tidy-1',
          bucket: 'working' as const,
          lastRawState: 'working' as const,
          lastUpdatedAt: now - 3600_000,
          lastReplyHash: '',
          workingSinceAt: now - 3600_000,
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
          lastSeenAt: now - 3600_000
        },
        'zombie-tidy-2': {
          id: 'zombie-tidy-2',
          bucket: 'done' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: now - 7200_000,
          lastReplyHash: 'h2',
          workingSinceAt: null,
          reviewSinceAt: null,
          completedAt: now - 7200_000,
          archivedAt: null,
          ackCursor: null,
          snooze: null,
          completedTurnAt: null,
          completedReplyHash: null,
          pendingReplyAt: null,
          pendingBaseUpdatedAt: null,
          pendingBaseReplyHash: null,
          title: 'Tidy-up',
          lastSeenAt: now - 7200_000
        },
        'normal-mention-tidy': {
          id: 'normal-mention-tidy',
          bucket: 'working' as const,
          lastRawState: 'working' as const,
          lastUpdatedAt: now - 60_000,
          lastReplyHash: '',
          workingSinceAt: now - 60_000,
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
          title: '任务：落地 Tidy-up 实时过滤、历史脏记录清理与诚实降级提示并发布 Board Pro v0.8.14',
          lastSeenAt: now - 60_000
        }
      },
      turnSnapshots: {
        'turn:zombie-tidy-1:p:1': {
          id: 'turn:zombie-tidy-1:p:1',
          sessionId: 'zombie-tidy-1',
          turnFingerprint: 'p:1',
          title: 'Tidy-up',
          promptPreview: longTidyTitle,
          replyPreview: 'Updated MEMORY.md',
          replyHash: 'h-tidy',
          completedAt: now - 3600_000,
          workspace: 'Nova',
          repo: 'Bots',
          worktreeId: 'folder:nova',
          agent: 'antigravity',
          isBotChat: true,
          botName: 'Nova'
        }
      }
    }

    const normalized = normalizeStore(rawStore)
    assert.deepEqual(Object.keys(normalized.records), ['normal-mention-tidy'])
    assert.equal(normalized.turnSnapshots, undefined)

    // reconcileSessions marks dirty=true when purging raw Tidy-up zombie records even with zero live session changes.
    const liveNormal = session({
      id: 'normal-mention-tidy',
      rawState: 'working',
      title: '任务：落地 Tidy-up 实时过滤、历史脏记录清理与诚实降级提示并发布 Board Pro v0.8.14',
      lastAssistantMessage: '',
      updatedAt: now - 60_000
    })
    const rec1 = reconcileSessions(rawStore, [liveNormal], { now, seedExistingDoneOnFirstRun: true })
    assert.equal(rec1.dirty, true)
    assert.deepEqual(Object.keys(rec1.store.records), ['normal-mention-tidy'])
    assert.equal(rec1.store.turnSnapshots, undefined)

    // Subsequent poll on clean store preserves zero-idle-write invariant (dirty=false).
    const rec2 = reconcileSessions(rec1.store, [liveNormal], { now: now + 5_000, seedExistingDoneOnFirstRun: true })
    assert.equal(rec2.dirty, false)
  })

  test('main-worktree structured worker never enters review on mid-run follow-up, transient done/stalled flicker, or normal worker_done while normal main-worktree chat still enters review', () => {
    const t0 = 1_797_282_000_000
    const mainWt = 'repo-acme-0001::/workspace/acme-app'
    const botId = '10000001-2222-4222-8222-111111111111'
    const workerId = 'bbbb0002-2222-4222-8222-222222222222'
    const normalChatId = '88888888-1111-4111-8111-111111111111'

    const workerRunning = session({
      id: workerId,
      worktreeId: mainWt,
      workspace: 'main',
      repo: 'acme-app',
      rawState: 'working',
      prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_relay_0002 === TASK === Fix lag',
      lastAssistantMessage: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hasLiveParent: true,
      parentSessionId: botId,
      openDispatchId: 'ctx_relay_0002',
      stateStartedAt: t0,
      updatedAt: t0
    })

    const normalRunning = session({
      id: normalChatId,
      worktreeId: mainWt,
      workspace: 'main',
      repo: 'acme-app',
      rawState: 'working',
      prompt: '帮我查一下 main 分支这个页面的加载性能',
      lastAssistantMessage: '',
      stateStartedAt: t0,
      updatedAt: t0
    })

    // 1. Both start working in `acme-app / main`
    const s1 = reconcileSessions(emptyStore(), [workerRunning, normalRunning], {
      now: t0 + 1_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(s1.store.records[workerId].bucket, 'working')
    assert.equal(s1.store.records[workerId].pendingHumanTurn, false)
    assert.equal(s1.store.records[normalChatId].bucket, 'working')
    assert.equal(s1.store.records[normalChatId].pendingHumanTurn, true)

    // 2. While the structured worker dispatch is still open, a non-preamble follow-up ("继续") must NOT mark pendingHumanTurn,
    //    and a transient `done` flicker with heuristic `stalled` checklist must NEVER push it into `review`!
    const workerTransientFlicker: LiveSession = {
      ...workerRunning,
      rawState: 'done',
      prompt: '继续',
      isDispatchedWorkerPrompt: false,
      interruption: { kind: 'stalled', label: '疑似卡住', detail: '改造 DigestViews.swift' },
      updatedAt: t0 + 10_000
    }
    const s2 = reconcileSessions(s1.store, [workerTransientFlicker, normalRunning], {
      now: t0 + 10_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(s2.store.records[workerId].pendingHumanTurn, false)
    assert.equal(s2.store.records[workerId].bucket, 'done')
    assert.equal(s2.newlyInReview.some((s) => s.id === workerId), false)

    // 3. Worker resumes and then finishes normally with `worker_done` -> goes to `done` & hidden from user's review/done lists.
    //    Meanwhile the normal user chat on the same `main` worktree finishes -> MUST enter `review`!
    const workerDone: LiveSession = {
      ...workerRunning,
      rawState: 'done',
      openDispatchId: undefined,
      lastOutgoingAgentReplyAt: t0 + 30_000,
      lastOutgoingAgentReplyToIsBot: true,
      lastAssistantMessage: '已通过全部单测并回报 worker_done。',
      updatedAt: t0 + 30_000
    }
    const normalDone: LiveSession = {
      ...normalRunning,
      rawState: 'done',
      lastAssistantMessage: '加载性能瓶颈已定位，报告如下。',
      updatedAt: t0 + 30_000
    }
    const s3 = reconcileSessions(s2.store, [workerDone, normalDone], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(s3.store.records[workerId].bucket, 'done')
    assert.equal(s3.store.records[normalChatId].bucket, 'review')

    const built = buildCards(s3.store, [workerDone, normalDone], [])
    assert.equal(built.counts.review, 1)
    assert.equal(built.cards.find((c) => c.bucket === 'review')?.id, normalChatId)
    assert.equal(built.cards.some((c) => c.id === workerId), false)
  })

  test('polluted review record for an active dispatched structured worker self-heals out of review without sticky pendingHumanTurn', () => {
    const t0 = 1_797_282_000_000
    const workerId = 'aaaa0001-1111-4111-8111-111111111111'
    const pollutedStore = {
      version: 2 as const,
      bootstrapped: true,
      records: {
        [workerId]: {
          id: workerId,
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: t0,
          lastReplyHash: 'h1',
          workingSinceAt: t0 - 10_000,
          reviewSinceAt: t0 + 5_000,
          completedAt: null,
          archivedAt: null,
          ackCursor: null,
          snooze: null,
          completedTurnAt: null,
          completedReplyHash: null,
          pendingReplyAt: null,
          pendingBaseUpdatedAt: null,
          pendingBaseReplyHash: null,
          lastPromptHash: '2:vcbbsh',
          lastHumanPromptAt: t0 - 5_000,
          pendingHumanTurn: true,
          title: 'Read /workspace/skills/workflow/SKILL.md in full, includin...',
          lastSeenAt: t0 + 5_000
        }
      }
    }

    const workerSess = session({
      id: workerId,
      worktreeId: 'repo-acme-0001::/workspace/acme-app',
      workspace: 'main',
      repo: 'acme-app',
      rawState: 'done',
      prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_exited_0001 === TASK === Fix lag',
      lastAssistantMessage: '基础层 3 个文件已落地，现继续并行改造 UI 渲染层。',
      isSupervisedWorker: true,
      isDispatchedWorkerPrompt: true,
      hasLiveParent: true,
      openDispatchId: 'ctx_exited_0001',
      updatedAt: t0 + 10_000
    })

    const healed = reconcileSessions(pollutedStore, [workerSess], {
      now: t0 + 10_000,
      seedExistingDoneOnFirstRun: true
    })
    assert.equal(healed.store.records[workerId].pendingHumanTurn, false)
    assert.equal(healed.store.records[workerId].bucket, 'done')
  })

  test('Needs-you item snooze and mark-done persist across reconciles, wake on higher version or timed expiry, and never duplicate linked chat', () => {
    const t0 = 1_800_000_000_000
    const item: NeedsYouItem = {
      id: 'item:273',
      number: 273,
      uid: 'uid-273',
      title: 'Board Pro 模糊搜索体验确认',
      botName: 'ShipBot',
      chatId: 'chat:bot-273',
      questions: [{ prompt: '是否发布 v0.8.23？', options: [{ label: '发布' }, { label: '暂留本地' }] }],
      updatedAt: t0,
      version: 3
    }
    const linkedChat = session({
      id: 'chat:bot-273',
      workspace: 'ShipBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'ShipBot',
      rawState: 'done',
      updatedAt: t0 - 1000
    })

    const base = { version: 2 as const, bootstrapped: true, records: {} }
    const snoozedStore = snoozeNeedsYouItem(base, item, '2h', t0 + 1000)
    const rec1 = reconcileNeedsYouItems(snoozedStore, [item], t0 + 60_000)
    assert.equal(rec1.dirty, false)
    const builtSnoozed = buildCards(rec1.store, [linkedChat], [], [item])
    const snoozedItemCard = builtSnoozed.cards.find((c) => c.id === 'item:273')
    assert.equal(snoozedItemCard?.bucket, 'snoozed')
    assert.equal(builtSnoozed.counts.snoozed, 1)
    assert.equal(builtSnoozed.counts.review, 0)

    const expiredRec = reconcileNeedsYouItems(rec1.store, [item], t0 + 3 * 60 * 60 * 1000)
    assert.equal(expiredRec.dirty, true)
    assert.deepEqual(expiredRec.newlyAwakenedIds, ['item:273'])
    const builtAwake = buildCards(expiredRec.store, [linkedChat], [], [item])
    assert.equal(builtAwake.cards.find((c) => c.id === 'item:273')?.bucket, 'review')

    const doneStore = markNeedsYouItemDone(base, item, t0 + 2000)
    const doneRecSameVer = reconcileNeedsYouItems(doneStore, [item], t0 + 5000)
    assert.equal(doneRecSameVer.dirty, false)
    const builtDone = buildCards(doneRecSameVer.store, [linkedChat], [], [item])
    assert.equal(builtDone.cards.find((c) => c.id === 'item:273')?.bucket, 'done')
    assert.equal(builtDone.counts.review, 0)

    const archivedStore = archiveNeedsYouItem(doneRecSameVer.store, 'item:273', t0 + 6000)
    const builtArchived = buildCards(archivedStore, [linkedChat], [], [item])
    assert.equal(builtArchived.archivedCards.some((c) => c.id === 'item:273'), true)
    const unarchivedStore = unarchiveNeedsYouItem(archivedStore, 'item:273', t0 + 7000)
    assert.equal(buildCards(unarchivedStore, [linkedChat], [], [item]).cards.find((c) => c.id === 'item:273')?.bucket, 'done')

    const newerVersionItem = { ...item, version: 4, updatedAt: t0 + 9000 }
    const wokenByVersion = reconcileNeedsYouItems(unarchivedStore, [newerVersionItem], t0 + 10_000)
    assert.equal(wokenByVersion.dirty, true)
    assert.deepEqual(wokenByVersion.newlyAwakenedIds, ['item:273'])
    assert.equal(buildCards(wokenByVersion.store, [linkedChat], [], [newerVersionItem]).cards.find((c) => c.id === 'item:273')?.bucket, 'review')

    const reopenedStore = reopenNeedsYouItem(snoozedStore, 'item:273')
    assert.equal(buildCards(reopenedStore, [linkedChat], [], [item]).cards.find((c) => c.id === 'item:273')?.bucket, 'review')
  })

  test('review bucket sorts strictly newest-first by arrival timestamp even when item_ask and regular sessions coexist', () => {
    const t0 = 1_800_000_000_000
    const olderItem: NeedsYouItem = {
      id: 'item:100',
      number: 100,
      uid: 'uid-100',
      title: '较早到达的拍板项',
      botName: 'ShipBot',
      questions: [{ prompt: '确认吗？', options: [{ label: '确认' }] }],
      updatedAt: t0 + 1000,
      version: 1
    }
    const newerItem: NeedsYouItem = {
      id: 'item:200',
      number: 200,
      uid: 'uid-200',
      title: '最新到达的拍板项',
      botName: 'OrbitBot',
      questions: [{ prompt: '发版吗？', options: [{ label: '发版' }] }],
      updatedAt: t0 + 5000,
      version: 1
    }
    const olderBlockedSess = session({
      id: 'sess-blocked-old',
      rawState: 'waiting',
      title: '更早的阻塞会话',
      updatedAt: t0 + 500
    })
    const midNormalSess = session({
      id: 'sess-normal-mid',
      rawState: 'done',
      title: '刚完成的新待审会话',
      updatedAt: t0 + 3000
    })
    const newestNormalSess = session({
      id: 'sess-normal-newest',
      rawState: 'done',
      title: '刚刚到达的最新普通待审',
      updatedAt: t0 + 8000
    })

    const store = {
      version: 2 as const,
      bootstrapped: true,
      records: {
        'sess-blocked-old': {
          id: 'sess-blocked-old',
          bucket: 'review' as const,
          lastRawState: 'waiting' as const,
          lastUpdatedAt: t0 + 500,
          lastReplyHash: 'h0',
          reviewSinceAt: t0 + 500,
          completedAt: null,
          ackCursor: null,
          lastSeenAt: t0 + 500
        },
        'sess-normal-mid': {
          id: 'sess-normal-mid',
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: t0 + 3000,
          lastReplyHash: 'h1',
          reviewSinceAt: t0 + 3000,
          completedAt: null,
          ackCursor: null,
          lastSeenAt: t0 + 3000
        },
        'sess-normal-newest': {
          id: 'sess-normal-newest',
          bucket: 'review' as const,
          lastRawState: 'done' as const,
          lastUpdatedAt: t0 + 8000,
          lastReplyHash: 'h2',
          reviewSinceAt: t0 + 8000,
          completedAt: null,
          ackCursor: null,
          lastSeenAt: t0 + 8000
        }
      }
    }

    const built = buildCards(store, [olderBlockedSess, midNormalSess, newestNormalSess], [], [olderItem, newerItem])
    const reviewIds = built.cards.filter((c) => c.bucket === 'review').map((c) => c.id)
    assert.deepEqual(reviewIds, [
      'sess-normal-newest',
      'item:200',
      'sess-normal-mid',
      'item:100',
      'sess-blocked-old'
    ])
  })

  test('Needs-you item stays in review while linked chat or subtasks run, keeps linked chat in working without orphans, deduplicates on idle, and respects manual itemTriage', () => {
    const t0 = 1_800_000_000_000
    const item: NeedsYouItem = {
      id: 'item:301',
      number: 301,
      uid: 'uid-301',
      title: '确认是否迁移到新网关',
      botName: 'AtlasBot',
      chatId: 'chat:bot-301',
      chatTitle: '网关迁移方案',
      context: '请确认切换窗口与回滚策略',
      questions: [{ prompt: '今晚切换还是明早？', options: [{ label: '今晚' }, { label: '明早' }] }],
      updatedAt: t0,
      version: 2
    }

    const idleChat = session({
      id: 'chat:bot-301',
      workspace: 'AtlasBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'AtlasBot',
      title: '网关迁移方案',
      rawState: 'done',
      lastAssistantMessage: '等待拍板。',
      updatedAt: t0
    })

    const recIdle = reconcileSessions(emptyStore(), [idleChat], {
      now: t0 + 1000,
      seedExistingDoneOnFirstRun: true,
      activeNeedsYouItems: [item]
    })
    const builtIdle = buildCards(recIdle.store, [idleChat], [], [item])
    const idleItemCard = builtIdle.cards.find((c) => c.id === 'item:301')
    assert.equal(idleItemCard?.bucket, 'review', 'idle linked chat keeps Needs-you item in review')
    assert.equal(idleItemCard?.reviewSinceAt, t0)
    assert.equal(builtIdle.counts.review, 1)
    assert.equal(builtIdle.counts.needsDecision, 1)
    assert.equal(builtIdle.counts.working, 0)

    // Dual-track: while linked chat itself runs, Needs-you decision card stays in review and linked chat stays in working.
    const workingChat = session({
      ...idleChat,
      rawState: 'working',
      prompt: '先帮我查一下今晚窗口有没有其他发布冲突',
      stateStartedAt: t0 + 5000,
      updatedAt: t0 + 6000
    })
    const recWorking = reconcileSessions(recIdle.store, [workingChat], {
      now: t0 + 6000,
      seedExistingDoneOnFirstRun: true,
      activeNeedsYouItems: [item]
    })
    const builtWorking = buildCards(recWorking.store, [workingChat], [], [item])
    const workingItemCard = builtWorking.cards.find((c) => c.id === 'item:301')
    const workingChatCard = builtWorking.cards.find((c) => c.id === 'chat:bot-301')
    assert.equal(workingItemCard?.bucket, 'review', 'active Needs-you item stays in review even while linked chat runs')
    assert.equal(workingItemCard?.needsDecision, true)
    assert.equal(workingItemCard?.itemNumber, 301)
    assert.equal(workingChatCard?.bucket, 'working', 'running linked chat stays in working tab')
    assert.equal(workingChatCard?.rawState, 'working')
    assert.equal(workingChatCard?.workingPhase, 'thinking')
    assert.equal(workingChatCard?.workingSinceAt, t0 + 5000)
    assert.ok(workingChatCard?.promptPreview?.includes('发布冲突'))
    assert.equal(builtWorking.counts.review, 1)
    assert.equal(builtWorking.counts.needsDecision, 1)
    assert.equal(builtWorking.counts.working, 1)
    assert.equal(builtWorking.workspaces.find((w) => w.name === 'AtlasBot')?.reviewCount, 1)
    assert.equal(builtWorking.workspaces.find((w) => w.name === 'AtlasBot')?.workingCount, 1)

    // Dual-track with running child worker: item remains in review while linked chat anchors the subtask tree in working.
    const runningWorker = session({
      id: 'worker-301-a',
      workspace: 'gateway-check',
      repo: 'gateway',
      title: '核查发布窗口',
      rawState: 'working',
      parentSessionId: 'chat:bot-301',
      hasLiveParent: true,
      isSupervisedWorker: true,
      stateStartedAt: t0 + 10_000,
      updatedAt: t0 + 12_000
    })
    const chatWaitingWorker = session({
      ...idleChat,
      rawState: 'done',
      activeChildCount: 1,
      activeChildSessionIds: ['worker-301-a'],
      updatedAt: t0 + 12_000
    })
    const recWithWorker = reconcileSessions(recWorking.store, [chatWaitingWorker, runningWorker], {
      now: t0 + 12_000,
      seedExistingDoneOnFirstRun: true,
      activeNeedsYouItems: [item]
    })
    const builtWithWorker = buildCards(recWithWorker.store, [chatWaitingWorker, runningWorker], [], [item])
    const workerDrivenItem = builtWithWorker.cards.find((c) => c.id === 'item:301')
    const parentInWorking = builtWithWorker.cards.find((c) => c.id === 'chat:bot-301')
    const childInWorking = builtWithWorker.cards.find((c) => c.id === 'worker-301-a')
    assert.equal(workerDrivenItem?.bucket, 'review', 'running linked worker never suppresses Needs-you item out of review')
    assert.equal(builtWithWorker.counts.needsDecision, 1)
    assert.equal(parentInWorking?.bucket, 'working', 'linked chat stays in working to anchor its running worker')
    assert.equal(parentInWorking?.workingPhase, 'waiting_children')
    assert.equal(parentInWorking?.waitingForChildren, true)
    assert.deepEqual(parentInWorking?.childSessionIds, ['worker-301-a'])
    assert.equal(childInWorking?.bucket, 'working')
    assert.equal(childInWorking?.parentSessionId, 'chat:bot-301')

    // Once workers finish and linked chat returns idle -> linked chat exits working and is deduplicated in review.
    const chatReturnedIdle = session({
      ...idleChat,
      rawState: 'done',
      activeChildCount: 0,
      activeChildSessionIds: [],
      lastAssistantMessage: '查过了，今晚没有其他发布冲突，你可以直接拍板。',
      updatedAt: t0 + 90_000
    })
    const recBackIdle = reconcileSessions(recWithWorker.store, [chatReturnedIdle], {
      now: t0 + 150_000,
      seedExistingDoneOnFirstRun: true,
      activeNeedsYouItems: [item]
    })
    const builtBackIdle = buildCards(recBackIdle.store, [chatReturnedIdle], [], [item])
    const returnedItem = builtBackIdle.cards.find((c) => c.id === 'item:301')
    assert.equal(returnedItem?.bucket, 'review', 'idle linked chat with no running workers keeps only Needs-you item in review')
    assert.equal(returnedItem?.reviewSinceAt, t0)
    assert.equal(builtBackIdle.cards.filter((c) => c.id === 'chat:bot-301' && c.bucket === 'review').length, 0)
    assert.equal(builtBackIdle.counts.review, 1)
    assert.equal(builtBackIdle.counts.needsDecision, 1)
    assert.equal(builtBackIdle.counts.working, 0)

    const snoozedStore = snoozeNeedsYouItem(recWorking.store, item, '2h', t0 + 7000)
    const builtSnoozed = buildCards(snoozedStore, [workingChat], [], [item])
    assert.equal(builtSnoozed.cards.find((c) => c.id === 'item:301')?.bucket, 'snoozed', 'manual snooze overrides active item')

    const doneStore = markNeedsYouItemDone(recWorking.store, item, t0 + 7500)
    const builtDone = buildCards(doneStore, [workingChat], [], [item])
    assert.equal(builtDone.cards.find((c) => c.id === 'item:301')?.bucket, 'done', 'manual done overrides active item')

    const titleMatchedItem: NeedsYouItem = {
      ...item,
      id: 'item:302',
      number: 302,
      chatId: undefined,
      chatTitle: '网关迁移方案'
    }
    const builtByTitle = buildCards(recBackIdle.store, [chatReturnedIdle], [], [titleMatchedItem])
    assert.equal(builtByTitle.cards.find((c) => c.id === 'item:302')?.bucket, 'review', 'matches linked chat by botName + chatTitle when chatId is absent')
    assert.equal(builtByTitle.cards.filter((c) => c.id === 'chat:bot-301' && c.bucket === 'review').length, 0)
  })

  test('idle parent with running direct/cross-Bot/grandchild subtasks stays in working and recovers cleanly once all finish', () => {
    const t0 = 1_797_300_000_000
    const parentIdle = session({
      id: 'chat:parent-home',
      isBotChat: true,
      isHomeChat: true,
      botName: 'AlphaBot',
      workspace: 'AlphaBot',
      repo: 'Bots',
      rawState: 'done',
      activeChildCount: 0,
      title: '协调多仓库 SDK 升级',
      lastAssistantMessage: '已交接给 BetaBot 并行升级 2 个核心站。',
      updatedAt: t0
    })
    const midHandoffIdle = session({
      id: 'chat:mid-bot',
      isBotChat: true,
      botName: 'BetaBot',
      workspace: 'BetaBot',
      repo: 'Bots',
      rawState: 'done',
      activeChildCount: 0,
      parentSessionId: 'chat:parent-home',
      title: 'AlphaBot: 同步升级核心站',
      lastAssistantMessage: '已派发 2 个工作者并行执行。',
      updatedAt: t0 + 2_000
    })
    const leafRunning = session({
      id: 'chat:leaf-worker-1',
      workspace: 'demo-web-upgrade',
      repo: 'demo-web',
      rawState: 'working',
      activeChildCount: 0,
      parentSessionId: 'chat:mid-bot',
      hasLiveParent: true,
      isSupervisedWorker: true,
      title: '升级 demo-web SDK',
      updatedAt: t0 + 3_000,
      stateStartedAt: t0 + 3_000
    })

    // 1. Transitive active-descendant detection handles 3-level idle -> idle -> working chain even when activeChildCount=0.
    const descMap = computeActiveDescendantsByBareId([parentIdle, midHandoffIdle, leafRunning])
    assert.deepEqual([...(descMap.get('mid-bot') ?? [])], ['leaf-worker-1'])
    assert.deepEqual([...(descMap.get('parent-home') ?? [])], ['leaf-worker-1'])

    const recRunning = reconcileSessions(emptyStore(), [parentIdle, midHandoffIdle, leafRunning], {
      now: t0 + 5_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(recRunning.store.records['chat:parent-home']?.bucket, 'working', 'idle parent must NOT enter review while grandchild runs')
    assert.equal(recRunning.store.records['chat:parent-home']?.waitingForChildren, true)
    assert.equal(recRunning.store.records['chat:mid-bot']?.bucket, 'working', 'idle intermediate handoff Bot must stay in working')
    assert.equal(recRunning.store.records['chat:leaf-worker-1']?.bucket, 'working')
    assert.equal(recRunning.newlyInReview.length, 0)

    const builtRunning = buildCards(recRunning.store, [parentIdle, midHandoffIdle, leafRunning], [])
    assert.equal(builtRunning.counts.review, 0)
    assert.equal(builtRunning.counts.working, 3)
    const parentCard = builtRunning.cards.find((c) => c.id === 'chat:parent-home')!
    const midCard = builtRunning.cards.find((c) => c.id === 'chat:mid-bot')!
    assert.equal(parentCard.bucket, 'working')
    assert.equal(parentCard.waitingForChildren, true)
    assert.equal(parentCard.workingPhase, 'waiting_children')
    assert.equal(midCard.parentSessionId, 'chat:parent-home')

    // 2. Once leaf worker finishes and handoff grace (45s) elapses, unreviewed parent naturally returns to review (no zombie).
    const leafDone = session({
      ...leafRunning,
      rawState: 'done',
      lastAssistantMessage: '已完成升级并推送。',
      updatedAt: t0 + 20_000
    })
    const recGap = reconcileSessions(recRunning.store, [parentIdle, midHandoffIdle, leafDone], {
      now: t0 + 25_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(recGap.store.records['chat:parent-home']?.bucket, 'working', 'grace period holds briefly before settling')

    const recSettled = reconcileSessions(recGap.store, [parentIdle, midHandoffIdle, leafDone], {
      now: t0 + 75_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(recSettled.store.records['chat:parent-home']?.bucket, 'review', 'unreviewed parent resumes review after descendants finish')
    assert.equal(recSettled.store.records['chat:parent-home']?.waitingForChildren, false)

    // 3. Previously completed (acked) parent resumes `done` instead of falsely entering review once descendants finish.
    const ackedBase = markCardDone(recSettled.store, parentIdle, t0 + 76_000)
    assert.equal(ackedBase.records['chat:parent-home']?.bucket, 'done')
    const recAckedWithChild = reconcileSessions(ackedBase, [parentIdle, midHandoffIdle, leafRunning], {
      now: t0 + 80_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(recAckedWithChild.store.records['chat:parent-home']?.bucket, 'working')
    const recAckedChildDone = reconcileSessions(recAckedWithChild.store, [parentIdle, midHandoffIdle, leafDone], {
      now: t0 + 85_000,
      seedExistingDoneOnFirstRun: false
    })
    const recAckedSettled = reconcileSessions(recAckedChildDone.store, [parentIdle, midHandoffIdle, leafDone], {
      now: t0 + 135_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(recAckedSettled.store.records['chat:parent-home']?.bucket, 'done', 'acked parent restores done without zombie or false review')

    // 4. Cycle guard: mutual parentSessionId cycle never hangs and never promotes dead cycles into working.
    const cycA = session({ id: 'chat:cyc-a', rawState: 'done', parentSessionId: 'chat:cyc-b', updatedAt: t0 })
    const cycB = session({ id: 'chat:cyc-b', rawState: 'done', parentSessionId: 'chat:cyc-a', updatedAt: t0 })
    const cycMap = computeActiveDescendantsByBareId([cycA, cycB])
    assert.equal(cycMap.size, 0)

    const cycWorking = session({ id: 'chat:cyc-w', rawState: 'working', parentSessionId: 'chat:cyc-a', updatedAt: t0 })
    const cycActiveMap = computeActiveDescendantsByBareId([cycA, cycB, cycWorking])
    assert.deepEqual([...(cycActiveMap.get('cyc-a') ?? [])], ['cyc-w'])
    assert.deepEqual([...(cycActiveMap.get('cyc-b') ?? [])], ['cyc-w'])

    // 5. Dual-track: Needs-you item linked to parent stays in review while multi-level grandson worker runs,
    //    and the parent chat remains in working to anchor the subtask hierarchy without creating orphans.
    const item: NeedsYouItem = {
      id: 'item:501',
      number: 501,
      uid: 'uid-501',
      title: '确认升级后的回归策略',
      botName: 'AlphaBot',
      chatId: 'chat:parent-home',
      chatTitle: '协调多仓库 SDK 升级',
      questions: [{ prompt: '是否先灰度？', options: [{ label: '是' }, { label: '否' }] }],
      updatedAt: t0,
      version: 1
    }
    const builtWithNeedsYou = buildCards(recRunning.store, [parentIdle, midHandoffIdle, leafRunning], [], [item])
    const itemCard = builtWithNeedsYou.cards.find((c) => c.id === 'item:501')
    const parentWorkingCard = builtWithNeedsYou.cards.find((c) => c.id === 'chat:parent-home')
    assert.equal(itemCard?.bucket, 'review', 'Needs-you item stays in review while grandson worker runs')
    assert.equal(itemCard?.needsDecision, true)
    assert.equal(builtWithNeedsYou.counts.needsDecision, 1)
    assert.equal(parentWorkingCard?.bucket, 'working', 'linked parent chat stays in working to anchor subtask tree')
    assert.equal(parentWorkingCard?.waitingForChildren, true)
    assert.equal(builtWithNeedsYou.cards.filter((c) => c.id === 'chat:parent-home' && c.bucket === 'review').length, 0)
  })

  test('Plan A2 regression: Needs-you item stays pinned in review across cross-Bot handoffs, grandson workers, and brief callback wakeups while linked chat anchors working tree and deduplicates when idle', () => {
    const t0 = 1_797_537_000_000
    const parentId = 'chat:ops-backup-parent'
    const childBotAId = 'chat:alert-bot-handoff'
    const childBotBId = 'chat:growth-bot-handoff'
    const grandsonWorkerId = 'worker-migration-leaf'

    const itemNeedsApproval: NeedsYouItem = {
      id: 'item:632',
      number: 632,
      uid: 'uid-632',
      title: '部署无头运行底座与异地冷备方案',
      botName: 'OpsBot',
      chatId: parentId,
      chatTitle: '无头工作流迁移评估',
      questions: [{ prompt: '是否批准部署？', options: [{ label: '批准执行' }, { label: '暂缓' }] }],
      updatedAt: t0 + 10_000,
      version: 3
    }

    const parentIdleWithHandoffs = session({
      id: parentId,
      workspace: 'OpsBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'OpsBot',
      title: '无头工作流迁移评估',
      rawState: 'done',
      activeChildCount: 3,
      activeChildSessionIds: [grandsonWorkerId, childBotAId, childBotBId],
      lastAssistantMessage: '已移交告警与增长任务，请在 #632 批准底座与冷备变更。',
      updatedAt: t0 + 10_000
    })
    const childBotA = session({
      id: childBotAId,
      workspace: 'AlertBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'AlertBot',
      title: '迁移线上异常告警守夜服务',
      rawState: 'working',
      parentSessionId: parentId,
      activeChildCount: 2,
      activeChildSessionIds: [grandsonWorkerId, childBotBId],
      stateStartedAt: t0 + 5_000,
      updatedAt: t0 + 12_000
    })
    const childBotB = session({
      id: childBotBId,
      workspace: 'GrowthBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'GrowthBot',
      title: '跨平台迁移与部署准备',
      rawState: 'done',
      parentSessionId: childBotAId,
      activeChildCount: 1,
      activeChildSessionIds: [grandsonWorkerId],
      updatedAt: t0 + 12_000
    })
    const grandsonWorker = session({
      id: grandsonWorkerId,
      workspace: 'feat-headless-migration',
      repo: 'demo-kit',
      title: '无头工作流跨平台改造',
      rawState: 'working',
      parentSessionId: childBotBId,
      hasLiveParent: true,
      isSupervisedWorker: true,
      stateStartedAt: t0 + 8_000,
      updatedAt: t0 + 13_000
    })

    // Phase 1: Idle parent holds active Needs-you + 2 cross-Bot handoffs + 1 grandson worker.
    const r1 = reconcileSessions(emptyStore(), [parentIdleWithHandoffs, childBotA, childBotB, grandsonWorker], {
      now: t0 + 14_000,
      seedExistingDoneOnFirstRun: false,
      activeNeedsYouItems: [itemNeedsApproval]
    })
    const b1 = buildCards(r1.store, [parentIdleWithHandoffs, childBotA, childBotB, grandsonWorker], [], [itemNeedsApproval])
    assert.equal(b1.cards.find((c) => c.id === 'item:632')?.bucket, 'review', 'Needs-you card must surface in review despite running cross-Bot children')
    assert.equal(b1.counts.review, 1)
    assert.equal(b1.counts.needsDecision, 1)
    assert.equal(b1.cards.filter((c) => c.id === parentId && c.bucket === 'review').length, 0, 'linked chat must not duplicate in review')
    const workingParent1 = b1.cards.find((c) => c.id === parentId)
    assert.equal(workingParent1?.bucket, 'working', 'linked chat stays in working to anchor running child tree')
    assert.equal(workingParent1?.waitingForChildren, true)
    const workingCards1 = b1.cards.filter((c) => c.bucket === 'working')
    assert.equal(workingCards1.length, 4)
    assert.equal(b1.cards.find((c) => c.id === childBotAId)?.parentSessionId, parentId)
    assert.equal(b1.cards.find((c) => c.id === childBotBId)?.parentSessionId, childBotAId)
    assert.equal(b1.cards.find((c) => c.id === grandsonWorkerId)?.parentSessionId, childBotBId)

    // Phase 2: Parent briefly wakes to `working` for 2s on a child Bot callback -> item:632 must NEVER flicker out of review.
    const parentCallbackWorking = session({
      ...parentIdleWithHandoffs,
      rawState: 'working',
      prompt: 'GrowthBot 回调：已启动迁移 Worker',
      promptMailType: 'handoff',
      stateStartedAt: t0 + 20_000,
      updatedAt: t0 + 21_000
    })
    const r2 = reconcileSessions(r1.store, [parentCallbackWorking, childBotA, childBotB, grandsonWorker], {
      now: t0 + 21_000,
      seedExistingDoneOnFirstRun: false,
      activeNeedsYouItems: [itemNeedsApproval]
    })
    const b2 = buildCards(r2.store, [parentCallbackWorking, childBotA, childBotB, grandsonWorker], [], [itemNeedsApproval])
    assert.equal(b2.cards.find((c) => c.id === 'item:632')?.bucket, 'review', 'brief callback working state must never bounce Needs-you card out of review')
    assert.equal(b2.counts.needsDecision, 1)
    assert.equal(b2.cards.find((c) => c.id === parentId)?.bucket, 'working')
    assert.equal(b2.cards.find((c) => c.id === parentId)?.rawState, 'working')

    // Phase 3: All cross-Bot children & grandson worker finish, parent settles idle -> parent leaves working and is deduplicated in review.
    const parentAllIdle = session({
      ...parentIdleWithHandoffs,
      rawState: 'done',
      activeChildCount: 0,
      activeChildSessionIds: [],
      lastAssistantMessage: '子任务已全部就绪，等待你在 #632 批准底座与冷备部署。',
      updatedAt: t0 + 90_000
    })
    const childBotADone = session({ ...childBotA, rawState: 'done', activeChildCount: 0, activeChildSessionIds: [], updatedAt: t0 + 85_000 })
    const childBotBDone = session({ ...childBotB, rawState: 'done', activeChildCount: 0, activeChildSessionIds: [], updatedAt: t0 + 84_000 })
    const grandsonDone = session({ ...grandsonWorker, rawState: 'done', updatedAt: t0 + 83_000 })
    const r3 = reconcileSessions(r2.store, [parentAllIdle, childBotADone, childBotBDone, grandsonDone], {
      now: t0 + 145_000,
      seedExistingDoneOnFirstRun: false,
      activeNeedsYouItems: [itemNeedsApproval]
    })
    const r3Settled = reconcileSessions(r3.store, [parentAllIdle, childBotADone, childBotBDone, grandsonDone], {
      now: t0 + 195_000,
      seedExistingDoneOnFirstRun: false,
      activeNeedsYouItems: [itemNeedsApproval]
    })
    const b3 = buildCards(r3Settled.store, [parentAllIdle, childBotADone, childBotBDone, grandsonDone], [], [itemNeedsApproval])
    assert.equal(b3.cards.find((c) => c.id === 'item:632')?.bucket, 'review')
    assert.equal(b3.counts.needsDecision, 1)
    assert.equal(b3.counts.working, 0)
    assert.equal(b3.cards.filter((c) => c.id === parentId && c.bucket === 'review').length, 0, 'deduplicated in review once children settle')

    // Phase 4: Manual snooze & markDone still override cleanly even while children are running.
    const snoozed = snoozeNeedsYouItem(r1.store, itemNeedsApproval, '2h', t0 + 15_000)
    const bSnoozed = buildCards(snoozed, [parentIdleWithHandoffs, childBotA, childBotB, grandsonWorker], [], [itemNeedsApproval])
    assert.equal(bSnoozed.cards.find((c) => c.id === 'item:632')?.bucket, 'snoozed')
    assert.equal(bSnoozed.counts.needsDecision, 0)

    const done = markNeedsYouItemDone(r1.store, itemNeedsApproval, t0 + 16_000)
    const bDone = buildCards(done, [parentIdleWithHandoffs, childBotA, childBotB, grandsonWorker], [], [itemNeedsApproval])
    assert.equal(bDone.cards.find((c) => c.id === 'item:632')?.bucket, 'done')
    assert.equal(bDone.counts.needsDecision, 0)
  })

  test('new human turn after linked Needs-you item is snoozed/done/archived enters review without being swallowed, while active review/working item still suppresses duplicates', () => {
    const t0 = 1_797_429_879_773
    const chatId = 'demo-bot-chat-291'
    const item291: NeedsYouItem = {
      id: 'item:291',
      number: 291,
      uid: 'uid-291',
      title: '调研数据源并给出复刻方案',
      botName: 'GrowthBot',
      chatId,
      chatTitle: '数据源调研与复刻方案',
      questions: [{ prompt: '下一步选哪种方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
      updatedAt: t0,
      version: 16
    }

    const turn1Done = session({
      id: chatId,
      workspace: 'GrowthBot',
      repo: 'Bots',
      isBotChat: true,
      botName: 'GrowthBot',
      title: '数据源调研与复刻方案',
      rawState: 'done',
      prompt: '刚刚我没拆内存条显卡和纽扣电池的时候直接插键盘usb，键盘灯还是亮的，现在搞完这些插键盘键盘都不亮了',
      lastAssistantMessage: '别慌，这个现象反而把原因缩得很小了！大概率是内存条没插到底，请断电重新插紧内存条。',
      updatedAt: t0 + 12_752_121
    })

    const turn2Working = session({
      ...turn1Done,
      rawState: 'working',
      prompt: '现在键盘亮了，显示器还是不亮',
      stateStartedAt: t0 + 13_235_627,
      updatedAt: t0 + 13_235_627
    })

    const turn2Done = session({
      ...turn1Done,
      rawState: 'done',
      prompt: '现在键盘亮了，显示器还是不亮',
      lastAssistantMessage: '好消息，键盘亮了说明主板已经过电自检！按顺序检查 Caps Lock、显示线和独显接口。',
      updatedAt: t0 + 13_254_423
    })

    const runScenario = (mode: 'snoozed' | 'done' | 'archived') => {
      const seedRec = reconcileSessions(emptyStore(), [turn1Done], {
        now: t0 + 12_753_000,
        seedExistingDoneOnFirstRun: true
      })
      const triageAt = t0 + 13_010_615
      let triagedStore =
        mode === 'snoozed'
          ? snoozeNeedsYouItem(seedRec.store, item291, 'until_new_reply', triageAt)
          : markNeedsYouItemDone(seedRec.store, item291, triageAt)
      if (mode === 'archived') {
        triagedStore = archiveNeedsYouItem(triagedStore, item291.id, triageAt + 500)
      }

      // Before any new turn: old linked chat must NOT bounce into review.
      const beforeNewTurn = buildCards(triagedStore, [turn1Done], [], [item291])
      assert.equal(beforeNewTurn.counts.review, 0, `${mode}: no review bounce before new human turn`)

      // User sends a new message -> working -> done.
      const recWorking = reconcileSessions(triagedStore, [turn2Working], {
        now: t0 + 13_236_000,
        seedExistingDoneOnFirstRun: true
      })
      const recDone = reconcileSessions(recWorking.store, [turn2Done], {
        now: t0 + 13_255_687,
        seedExistingDoneOnFirstRun: true
      })
      assert.equal(recDone.store.records[chatId]?.bucket, 'review')

      const built = buildCards(recDone.store, [turn2Done], [], [item291])
      assert.equal(built.counts.review, 1, `${mode}: new turn must appear in review`)
      const reviewCard = built.cards.find((c) => c.id === chatId)
      assert.equal(reviewCard?.bucket, 'review')
      assert.ok(reviewCard?.promptPreview?.includes('现在键盘亮了'))

      const pastSnap = built.cards.find((c) => c.isTurnSnapshot && c.sourceSessionId === chatId)
      assert.ok(pastSnap, `${mode}: previous turn snapshot generated`)
      assert.equal(pastSnap?.bucket, 'done')

      if (mode === 'archived') {
        assert.ok(built.archivedCards.some((c) => c.id === item291.id), 'archived item stays archived')
        assert.equal(built.cards.some((c) => c.id === item291.id), false)
      } else {
        const itemCard = built.cards.find((c) => c.id === item291.id)
        assert.equal(itemCard?.bucket, mode, `${mode}: original item remains in ${mode} without bouncing`)
      }
      return { recDone, built }
    }

    const snoozedRes = runScenario('snoozed')
    runScenario('done')
    runScenario('archived')

    // Boundary: when the same chat has BOTH a snoozed item AND another active review item,
    // hard suppression from the active review item still prevents duplicate review cards.
    const activeItem: NeedsYouItem = {
      ...item291,
      id: 'item:292',
      number: 292,
      uid: 'uid-292',
      title: '同会话新产生的活跃拍板项',
      updatedAt: t0 + 13_255_000,
      version: 1
    }
    const builtMixed = buildCards(snoozedRes.recDone.store, [turn2Done], [], [item291, activeItem])
    assert.equal(builtMixed.counts.review, 1, 'active review item still suppresses duplicate chat review card')
    assert.deepEqual(
      builtMixed.cards.filter((c) => c.bucket === 'review').map((c) => c.id),
      ['item:292']
    )
    assert.equal(builtMixed.cards.find((c) => c.id === item291.id)?.bucket, 'snoozed')

    // Boundary: multiple triaged items on the same chat use the maximum triageBaselineAt.
    const newerSnoozedItem: NeedsYouItem = {
      ...item291,
      id: 'item:293',
      number: 293,
      uid: 'uid-293',
      title: '更晚被暂缓的关联项',
      updatedAt: t0 + 13_260_000,
      version: 1
    }
    const multiTriagedStore = snoozeNeedsYouItem(
      snoozedRes.recDone.store,
      newerSnoozedItem,
      'until_new_reply',
      t0 + 13_265_000
    )
    const builtMultiTriaged = buildCards(multiTriagedStore, [turn2Done], [], [item291, newerSnoozedItem])
    assert.equal(
      builtMultiTriaged.counts.review,
      0,
      'session turn older than the latest triaged item baseline stays suppressed'
    )
  })

  test('buildCards projects 0ms activeTurn.title on new regular turns without mutating LiveSession.title, honors 4-tier priority, and protects past turn snapshots', () => {
    const t0 = 1_800_000_000_000
    const s1 = session({
      id: 'chat:ca923152',
      title: 'newsiteradar数据来源与复刻',
      activityTitle: 'newsiteradar数据来源与复刻',
      rawState: 'done',
      prompt: '帮我拆解一下 newsiteradar 的数据来源和复刻成本',
      lastAssistantMessage: '已完成 newsiteradar 数据源与技术栈拆解，共梳理 4 个采集渠道。',
      updatedAt: t0
    })

    // Turn 1 settles in store.
    const r1 = reconcileSessions(emptyStore(), [s1], { now: t0, seedExistingDoneOnFirstRun: true })
    const fp1 = r1.store.records[s1.id]?.activeTurn?.fingerprint
    assert.ok(fp1, 'turn 1 must record activeTurn fingerprint')

    // Turn 2 starts: Orca native title is still turn 1's old title, while prompt switches to hardware troubleshooting.
    const s2Working = {
      ...s1,
      rawState: 'working' as const,
      prompt: '现在键盘亮了，显示器还是不亮',
      lastAssistantMessage: '正在分析开机无显示原因。',
      updatedAt: t0 + 60_000
    }
    const r2 = reconcileSessions(r1.store, [s2Working], { now: t0 + 60_000, seedExistingDoneOnFirstRun: false })
    const fp2 = r2.store.records[s1.id]?.activeTurn?.fingerprint
    assert.ok(fp2 && fp2 !== fp1, 'turn 2 must compute a distinct fingerprint')

    // 1. Priority 3 (0ms instant switch): card immediately shows turn 2 activeTurn.title, while LiveSession.title stays untouched for tryClickNativeChat!
    const ledgerTurn1 = {
      ca923152: {
        title: 'newsiteradar数据来源与复刻',
        turnCount: 1,
        updatedAt: t0,
        settled: true,
        turnFingerprint: fp1!
      }
    }
    const builtInstant = buildCards(r2.store, [s2Working], [], [], ledgerTurn1)
    const liveCardInstant = builtInstant.cards.find((c) => c.id === s1.id)
    assert.equal(liveCardInstant?.title, '现在键盘亮了，显示器还是不亮')
    assert.equal(s2Working.title, 'newsiteradar数据来源与复刻', 'LiveSession.title must NEVER be mutated')
    assert.equal(s2Working.activityTitle, 'newsiteradar数据来源与复刻', 'LiveSession.activityTitle must NEVER be mutated')

    // Historical turn 1 snapshot preserves turn 1's title independently.
    const snapCard = builtInstant.cards.find((c) => c.isTurnSnapshot && c.sourceSessionId === s1.id)
    assert.ok(snapCard, 'turn 1 must be captured as historical snapshot card')
    assert.equal(snapCard?.title, 'newsiteradar数据来源与复刻')

    // 2. Priority 2 (AI polished title matching current fp2): overrides instant prompt truncation cleanly.
    const ledgerAiTurn2 = {
      ca923152: {
        title: '键盘亮但显示器无信号排查',
        turnCount: 2,
        updatedAt: t0 + 62_000,
        settled: true,
        turnFingerprint: fp2!
      }
    }
    const builtAi = buildCards(r2.store, [s2Working], [], [], ledgerAiTurn2)
    assert.equal(builtAi.cards.find((c) => c.id === s1.id)?.title, '键盘亮但显示器无信号排查')

    // 3. Priority 1 (Manual locked title for current fp2): overrides AI & instant title; unlocks when turn 3 arrives.
    const ledgerManualTurn2 = {
      ca923152: {
        title: '我的显示器黑屏排查',
        turnCount: 2,
        updatedAt: t0 + 65_000,
        settled: true,
        turnFingerprint: fp2!,
        manual: true,
        manualTurnFingerprint: fp2!
      }
    }
    const builtManual = buildCards(r2.store, [s2Working], [], [], ledgerManualTurn2)
    assert.equal(builtManual.cards.find((c) => c.id === s1.id)?.title, '我的显示器黑屏排查')

    // Turn 3 unlocks manual lock automatically!
    const s3Working = {
      ...s1,
      rawState: 'working' as const,
      prompt: '帮我写一份 Docker Compose 部署脚本',
      lastAssistantMessage: '',
      updatedAt: t0 + 120_000
    }
    const r3 = reconcileSessions(r2.store, [s3Working], { now: t0 + 120_000, seedExistingDoneOnFirstRun: false })
    const builtUnlocked = buildCards(r3.store, [s3Working], [], [], ledgerManualTurn2)
    assert.equal(builtUnlocked.cards.find((c) => c.id === s1.id)?.title, '帮我写一份 Docker Compose 部署…')

    // 4. Native sidebar rename in the same turn is respected on regular chats once observed by reconcileSessions.
    const s2NativeRenamed = { ...s2Working, title: '侧栏手动改的名' }
    const r2NativeRenamed = reconcileSessions(r2.store, [s2NativeRenamed], {
      now: t0 + 66_000,
      seedExistingDoneOnFirstRun: false
    })
    const nativeRenamed = resolveSessionCardDisplayTitle(
      s2NativeRenamed,
      r2NativeRenamed.store.records[s1.id],
      ledgerAiTurn2.ca923152
    )
    assert.equal(nativeRenamed, '侧栏手动改的名')

    // 5. renameTurnSnapshot updates ONLY the targeted snapshot card without touching source session or other snapshots.
    const renamedStore = renameTurnSnapshot(r2.store, snapCard!.id, '旧回合手动重命名')
    const builtAfterSnapRename = buildCards(renamedStore, [s2Working], [], [], ledgerAiTurn2)
    assert.equal(builtAfterSnapRename.cards.find((c) => c.id === snapCard!.id)?.title, '旧回合手动重命名')
    assert.equal(builtAfterSnapRename.cards.find((c) => c.id === s1.id)?.title, '键盘亮但显示器无信号排查')
  })

  test('CLI terminal sessions (qoder) display local title-ledger-v1 fallback even when native rename failed or activeTurn fingerprint is empty', () => {
    const t0 = 1_797_490_000_000
    const qoderSess: LiveSession = {
      id: 'qoder-term-1',
      kind: 'terminal',
      agent: 'qoder',
      rawState: 'done',
      worktreeId: 'wt-qoder',
      workspace: 'demo-repo',
      repo: 'demo-repo',
      paneKey: '11111111-1111-1111-1111-111111111111:22222222-2222-2222-2222-222222222222',
      title: 'qoder',
      prompt: '排查支付回调签名校验失败的问题',
      lastAssistantMessage: '已定位到时间戳格式不一致导致的 HMAC 校验失败。',
      updatedAt: t0,
      activeChildCount: 0,
      hasLiveParent: false
    }

    // Generic 'qoder' native title yields instant 0ms activeTurn.title from concrete prompt.
    const r1 = reconcileSessions(emptyStore(), [qoderSess], { now: t0, seedExistingDoneOnFirstRun: false })
    const rec1 = r1.store.records[qoderSess.id]!
    assert.ok(rec1.activeTurn?.title.includes('支付回调签名校验'))

    // Local-only AI ledger (`nativeSynced: false`) wins over unchanged native title 'qoder' (never mistaken for manual sidebar rename).
    const fp1 = rec1.activeTurn!.fingerprint
    const localLedger = {
      'qoder-term-1': {
        title: '支付回调HMAC签名校验排查',
        turnCount: 1,
        updatedAt: t0 + 1000,
        settled: true,
        turnFingerprint: fp1,
        nativeSynced: false as const,
        nativeTitleAtWrite: 'qoder'
      }
    }
    const built = buildCards(r1.store, [qoderSess], [], [], localLedger)
    assert.equal(built.cards.find((c) => c.id === qoderSess.id)?.title, '支付回调HMAC签名校验排查')

    // Even when a CLI terminal has no activeTurn fingerprint, resolveSessionCardDisplayTitle still projects local ledger title.
    const noFpRec = { ...rec1, activeTurn: null }
    assert.equal(
      resolveSessionCardDisplayTitle(qoderSess, noFpRec, localLedger['qoder-term-1']),
      '支付回调HMAC签名校验排查'
    )

    // If the user later genuinely renames the native tab in Orca away from nativeTitleAtWrite, honor the new native rename.
    const renamedNativeSess = { ...qoderSess, title: '支付验签手动改名' }
    const rNative = reconcileSessions(r1.store, [renamedNativeSess], { now: t0 + 5000, seedExistingDoneOnFirstRun: false })
    assert.equal(
      resolveSessionCardDisplayTitle(renamedNativeSess, rNative.store.records[qoderSess.id], localLedger['qoder-term-1']),
      '支付验签手动改名'
    )
  })

  test('cross-Bot pending ask & Waiting item hold Bot chat in working (waitingForChildren), wake immediately into review on final reply, and yield to Needs-you blocking cards', () => {
    const t0 = 1_797_482_000_000
    const botWorking = session({
      id: 'chat:growth-home',
      workspace: 'GrowthBot',
      repo: 'Bots',
      isBotChat: true,
      isHomeChat: true,
      botName: 'GrowthBot',
      title: '主聊天',
      rawState: 'working',
      prompt: '把每日预警接入 Demo Board',
      lastAssistantMessage: '',
      activeChildCount: 1,
      updatedAt: t0
    })

    // 1. Local direct worker finishes (activeChildCount -> 0) while cross-Bot ask / Waiting item is active -> MUST stay in working (`waitingForChildren`), never falsely pop into review.
    const rStart = reconcileSessions(emptyStore(), [botWorking], {
      now: t0,
      seedExistingDoneOnFirstRun: false
    })
    const botWaitingExternal = session({
      ...botWorking,
      rawState: 'done',
      activeChildCount: 0,
      waitingForExternal: true,
      lastAssistantMessage: '我方 demo-kit Worker 已合入推 main，已委托 ShipBot 完成 demo-board 上线并等待回复。',
      updatedAt: t0 + 15_000
    })
    const rWait1 = reconcileSessions(rStart.store, [botWaitingExternal], {
      now: t0 + 15_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rWait1.store.records[botWorking.id]?.bucket, 'working')
    assert.equal(rWait1.store.records[botWorking.id]?.waitingForChildren, true)
    assert.equal(rWait1.newlyInReview.length, 0)

    const builtWait = buildCards(rWait1.store, [botWaitingExternal], [])
    const waitCard = builtWait.cards.find((c) => c.id === botWorking.id)!
    assert.equal(waitCard.bucket, 'working')
    assert.equal(waitCard.waitingForChildren, true)
    assert.equal(waitCard.workingPhase, 'waiting_children')
    assert.equal(builtWait.counts.review, 0)
    assert.equal(builtWait.counts.working, 1)

    // Steady idle poll while still waiting -> zero dirty write!
    const rWaitIdle = reconcileSessions(rWait1.store, [botWaitingExternal], {
      now: t0 + 25_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rWaitIdle.dirty, false, 'steady cross-Bot waiting poll must produce zero idle disk writes')

    // 2. Peer Bot answers and wakes session -> final reply arrives (even if poll skipped transient `working` state) -> MUST enter review immediately with zero card swallowing!
    const botFinalReply = session({
      ...botWaitingExternal,
      rawState: 'done',
      waitingForExternal: false,
      lastAssistantMessage: 'ShipBot 已上线 demo-board 预警页，端到端真实同步验数全部通过并结单！',
      updatedAt: t0 + 90_000
    })
    const rFinal = reconcileSessions(rWaitIdle.store, [botFinalReply], {
      now: t0 + 90_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rFinal.store.records[botWorking.id]?.bucket, 'review')
    assert.equal(rFinal.store.records[botWorking.id]?.waitingForChildren, false)
    assert.equal(rFinal.newlyInReview.length, 1)

    // 3. High-priority blocking protection: active Needs-you item MUST surface in review immediately even if session simultaneously carries `waitingForExternal: true`!
    const itemNeedsYou: NeedsYouItem = {
      id: 'item:291',
      number: 291,
      uid: 'uid-291',
      title: '需要主人拍板部署策略',
      botName: 'GrowthBot',
      chatId: 'growth-home',
      chatTitle: '主聊天',
      questions: [{ prompt: '选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
      updatedAt: t0 + 100_000,
      version: 2
    }
    const rWaitAgain = reconcileSessions(rWait1.store, [botWaitingExternal], {
      now: t0 + 95_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rWaitAgain.store.records[botWorking.id]?.bucket, 'working')

    const rBlockedByNeedsYou = reconcileSessions(rWaitAgain.store, [botWaitingExternal], {
      now: t0 + 100_000,
      seedExistingDoneOnFirstRun: false,
      activeNeedsYouItems: [itemNeedsYou]
    })
    assert.equal(
      rBlockedByNeedsYou.store.records[botWorking.id]?.bucket,
      'review',
      'active Needs-you item must immediately override waitingForExternal without 45s handoff grace delay'
    )
    const builtBlocked = buildCards(rBlockedByNeedsYou.store, [botWaitingExternal], [], [itemNeedsYou])
    const itemCard = builtBlocked.cards.find((c) => c.id === 'item:291')
    assert.equal(itemCard?.bucket, 'review', 'Needs-you decision card must stay in review, never suppressed into working')
    assert.equal(builtBlocked.counts.review, 1)
    assert.equal(builtBlocked.counts.working, 0)

    // Even if `buildCards` is invoked directly while store record was still `working` from `waitingForExternal`,
    // `resolveNeedsYouItemRuntime` STILL keeps the Needs-you decision card in `review`!
    const builtDirectGuard = buildCards(rWaitAgain.store, [botWaitingExternal], [], [itemNeedsYou])
    assert.equal(builtDirectGuard.cards.find((c) => c.id === 'item:291')?.bucket, 'review')
    assert.equal(builtDirectGuard.cards.filter((c) => c.id === botWorking.id).length, 0)

    // 4. Multi-level propagation: parent Bot A stays in `working` when child Bot B is `done` with `waitingForExternal: true`.
    const parentBot = session({
      id: 'chat:parent-a',
      isBotChat: true,
      botName: 'LeadBot',
      rawState: 'done',
      lastAssistantMessage: '已交由 GrowthBot 推进。',
      updatedAt: t0
    })
    const childBotExternalWait = session({
      id: 'chat:child-b',
      isBotChat: true,
      botName: 'GrowthBot',
      parentSessionId: 'chat:parent-a',
      rawState: 'done',
      waitingForExternal: true,
      lastAssistantMessage: '等待 ShipBot 回复。',
      updatedAt: t0 + 5_000
    })
    const rProp = reconcileSessions(emptyStore(), [parentBot, childBotExternalWait], {
      now: t0 + 10_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rProp.store.records['chat:parent-a']?.bucket, 'working')
    assert.equal(rProp.store.records['chat:parent-a']?.waitingForChildren, true)
  })

  test('isSameAckedInterruption prevents acknowledged legacy failed-403 cards from resurrecting as quota while allowing genuinely new failures', () => {
    const t0 = 1_800_000_000_000
    assert.equal(isSameAckedInterruption('failed|100|abc', 'quota|100|abc'), true)
    assert.equal(isSameAckedInterruption('quota|100|abc', 'quota|100|abc'), true)
    assert.equal(isSameAckedInterruption('failed|100|abc', 'quota|200|abc'), false)
    assert.equal(isSameAckedInterruption('failed|100|abc', 'quota|100|def'), false)
    assert.equal(isSameAckedInterruption('quota|100|abc', 'failed|100|abc'), false)
    assert.equal(isSameAckedInterruption(null, 'quota|100|abc'), false)

    const detail403 = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    const legacyFailed = session({
      id: 'chat:qoder-403',
      agent: 'qoder-cn',
      rawState: 'done',
      lastAssistantMessage: detail403,
      updatedAt: t0,
      interruption: { kind: 'failed', label: '执行失败', detail: detail403 }
    })

    const initial = reconcileSessions(emptyStore(), [legacyFailed], {
      now: t0 + 1000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(initial.store.records['chat:qoder-403']?.bucket, 'review')

    const ackedStore = markCardDone(initial.store, legacyFailed, t0 + 2000)
    assert.ok(ackedStore.records['chat:qoder-403']?.ackedInterruptionSig?.startsWith('failed|'))

    // After P0-1 upgrade, the exact same 403 turn is classified as `quota`: must stay in `done` with dirty=false.
    const upgradedQuota = session({
      ...legacyFailed,
      interruption: { kind: 'quota', label: '配额不足', detail: detail403 }
    })
    assert.equal(
      isSameAckedInterruption(
        ackedStore.records['chat:qoder-403']?.ackedInterruptionSig,
        interruptionSignature(upgradedQuota)
      ),
      true
    )
    const afterUpgrade = reconcileSessions(ackedStore, [upgradedQuota], {
      now: t0 + 3000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(afterUpgrade.store.records['chat:qoder-403']?.bucket, 'done')
    assert.equal(afterUpgrade.dirty, false)

    // A genuinely new 403 interruption on a later turn MUST still wake into `review`.
    const newerQuota = session({
      ...upgradedQuota,
      updatedAt: t0 + 60_000
    })
    const afterNewTurn = reconcileSessions(afterUpgrade.store, [newerQuota], {
      now: t0 + 61_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(afterNewTurn.store.records['chat:qoder-403']?.bucket, 'review')
  })

  test('buildCards normalizes legacy failed-403 interruptions to quota, marks isSystemNotice only when true, and attaches optional itemReplyRoutes', () => {
    const t0 = 1_800_000_000_000
    const detail403 = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}'
    const legacy403 = session({
      id: 'chat:legacy-403',
      agent: 'qoder-cn',
      rawState: 'done',
      lastAssistantMessage: detail403,
      updatedAt: t0,
      interruption: { kind: 'failed', label: '执行失败', detail: detail403 }
    })
    const noticeHome = session({
      id: 'chat:bot-notice',
      agent: 'qoder-cn',
      isBotChat: true,
      isHomeChat: true,
      botName: 'DocsBot',
      workspace: 'DocsBot',
      repo: 'Bots',
      rawState: 'done',
      promptMailType: 'status',
      prompt: '──── From: ORCA_SESSION_ID:x (status) ────\nSubject: Side chat failed: 生成文档\nA turn failed.',
      lastAssistantMessage: detail403,
      updatedAt: t0 + 1000,
      interruption: { kind: 'quota', label: '配额不足', detail: detail403 }
    })
    const item: NeedsYouItem = {
      id: 'item:76',
      number: 76,
      uid: 'uid-76',
      title: '确认是否切换模型',
      botName: 'DocsBot',
      chatId: 'chat:dead-76',
      questions: [{ prompt: '切换吗？', options: [{ label: '切换' }] }],
      updatedAt: t0 + 2000,
      version: 1
    }
    const route: NeedsYouReplyRoute = {
      kind: 'reroute_required',
      reason: 'origin_quota',
      originChatId: 'chat:dead-76',
      originAgent: 'qoder-cn',
      botDefaultAgentExhausted: true,
      botWorktreeId: 'folder:docs-bot',
      liveCandidates: []
    }

    const rec = reconcileSessions(emptyStore(), [legacy403, noticeHome], {
      now: t0 + 3000,
      seedExistingDoneOnFirstRun: false
    })
    const built = buildCards(rec.store, [legacy403, noticeHome], [], [item], undefined, {
      itemReplyRoutes: new Map([['item:76', route]]),
      locale: 'zh'
    })

    const card403 = built.cards.find((c) => c.id === 'chat:legacy-403')
    assert.equal(card403?.interruption?.kind, 'quota')
    assert.equal(card403?.interruption?.label, '配额不足')
    assert.equal('isSystemNotice' in (card403 || {}), false, 'non-notice cards must omit isSystemNotice to keep snapshots clean')

    const noticeCard = built.cards.find((c) => c.id === 'chat:bot-notice')
    assert.equal(noticeCard?.isSystemNotice, true)

    const itemCard = built.cards.find((c) => c.id === 'item:76')
    assert.deepEqual(itemCard?.itemReplyRoute, route)
  })

  test('3-tier tree preserves mid-tier Bot own network interruption and native resumeSwitch while waiting on live child, transitions cleanly to review when child finishes, and respects done/snoozed non-resurrection', () => {
    const t0 = 1_800_000_000_000
    const netErr = '⚠ There was a network issue connecting to the server, please try again.'
    const detected = detectSessionInterruption({
      rawState: 'done',
      activeChildCount: 1,
      dbTurnOutcome: 'failure',
      statusErrorText: netErr,
      updatedAt: t0 - 60_000,
      now: t0
    })
    assert.equal(detected?.kind, 'network')
    assert.equal(detected?.detail, netErr)

    const rootBot = session({
      id: 'chat:ea8a164e',
      agent: 'claude',
      isBotChat: true,
      isHomeChat: true,
      botName: 'AtlasBot',
      workspace: 'AtlasBot',
      repo: 'Bots',
      rawState: 'done',
      activeChildCount: 2,
      activeChildSessionIds: ['chat:080a2b6b', 'chat:dc01118b'],
      waitingForExternal: true,
      lastAssistantMessage: '已转发给 NovaBot 处理',
      updatedAt: t0 - 120_000
    })
    const midBot = session({
      id: 'chat:080a2b6b',
      agent: 'antigravity',
      isBotChat: true,
      isHomeChat: true,
      botName: 'NovaBot',
      workspace: 'NovaBot',
      repo: 'Bots',
      rawState: 'done',
      parentSessionId: 'chat:ea8a164e',
      activeChildCount: 1,
      activeChildSessionIds: ['chat:dc01118b'],
      lastAssistantMessage: '',
      interruption: detected,
      updatedAt: t0 - 60_000
    })
    const leafWorker = session({
      id: 'chat:dc01118b',
      agent: 'antigravity',
      rawState: 'working',
      parentSessionId: 'chat:080a2b6b',
      isSupervisedWorker: true,
      hasLiveParent: true,
      workspace: 'design-panorama-jragent',
      repo: 'halo-board',
      activeToolName: 'schedule',
      updatedAt: t0 - 5_000
    })

    // 1) While L3 Worker is running, L2 mid-tier Bot stays in `working` tree WITH its own interruption & native resumeSwitch
    const r1 = reconcileSessions(emptyStore(), [rootBot, midBot, leafWorker], {
      now: t0,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r1.store.records['chat:080a2b6b']?.bucket, 'working')
    assert.equal(r1.store.records['chat:080a2b6b']?.waitingForChildren, true)

    const b1 = buildCards(r1.store, [rootBot, midBot, leafWorker], [], [], undefined, { locale: 'zh' })
    const midCard1 = b1.cards.find((c) => c.id === 'chat:080a2b6b')
    assert.equal(midCard1?.bucket, 'working')
    assert.equal(midCard1?.waitingForChildren, true)
    assert.equal(midCard1?.interruption?.kind, 'network')
    assert.equal(midCard1?.interruption?.detail, netErr)
    assert.equal(midCard1?.resumeSwitch, 'native')
    assert.equal(midCard1?.parentSessionId, 'chat:ea8a164e')

    // If the mid-tier node itself resumes actively running (`rawState: 'working'`), its interruption is cleared
    const bRunningSelf = buildCards(r1.store, [rootBot, { ...midBot, rawState: 'working' }, leafWorker], [], [], undefined, {
      locale: 'zh'
    })
    const midSelfRunning = bRunningSelf.cards.find((c) => c.id === 'chat:080a2b6b')
    assert.equal(midSelfRunning?.interruption, undefined)
    assert.equal(midSelfRunning?.resumeSwitch, undefined)

    // 2) Once L3 finishes, L2 seamlessly transitions from `working` into `review` presenting its unacked interruption
    const midBotNoChild: LiveSession = {
      ...midBot,
      activeChildCount: 0,
      activeChildSessionIds: undefined
    }
    const leafDone: LiveSession = {
      ...leafWorker,
      rawState: 'done',
      activeToolName: undefined,
      lastAssistantMessage: 'Deployment verified.'
    }
    const r2 = reconcileSessions(r1.store, [{ ...rootBot, activeChildCount: 0, activeChildSessionIds: undefined, waitingForExternal: false }, midBotNoChild, leafDone], {
      now: t0 + 30_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r2.store.records['chat:080a2b6b']?.bucket, 'review')
    assert.ok(r2.newlyInReview.some((s) => s.id === 'chat:080a2b6b'))

    // 3) Marking L2 done records ackCursor + ackedInterruptionSig; even if a child briefly flickers and clears, it MUST NOT resurrect
    const doneStore = markCardDone(r2.store, midBotNoChild, t0 + 40_000)
    const ackTurnBefore = doneStore.records['chat:080a2b6b']?.ackCursor?.turnAt ?? 0
    const r3 = reconcileSessions(doneStore, [rootBot, midBot, leafWorker], {
      now: t0 + 50_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r3.store.records['chat:080a2b6b']?.bucket, 'working')
    assert.equal(r3.store.records['chat:080a2b6b']?.ackCursor?.turnAt, ackTurnBefore, 'ackCursor must remain monotonic')

    // After child clears and child handoff grace passes without a new reply or new interruption, returns to `done` (never resurrects)
    const r4a = reconcileSessions(r3.store, [midBotNoChild], {
      now: t0 + 60_000,
      seedExistingDoneOnFirstRun: false
    })
    const r4b = reconcileSessions(r4a.store, [midBotNoChild], {
      now: t0 + 120_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(r4b.store.records['chat:080a2b6b']?.bucket, 'done')

    // 4) Snoozed L2 with acknowledged interruption also stays snoozed after transient child wait clears
    const snoozedStore = snoozeCard(r2.store, midBotNoChild, 'until_new_reply', t0 + 40_000)
    const rS1 = reconcileSessions(snoozedStore, [rootBot, midBot, leafWorker], {
      now: t0 + 50_000,
      seedExistingDoneOnFirstRun: false
    })
    const rS2a = reconcileSessions(rS1.store, [midBotNoChild], {
      now: t0 + 60_000,
      seedExistingDoneOnFirstRun: false
    })
    const rS2b = reconcileSessions(rS2a.store, [midBotNoChild], {
      now: t0 + 120_000,
      seedExistingDoneOnFirstRun: false
    })
    assert.equal(rS2b.store.records['chat:080a2b6b']?.bucket, 'snoozed')
  })
})
