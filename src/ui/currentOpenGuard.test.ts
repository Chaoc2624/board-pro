import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import type { ReviewCard } from '../protocol'
import {
  createOptimisticFocus,
  isCurrentCardOpenBlocked,
  OPTIMISTIC_FOCUS_WINDOW_MS,
  reconcileOptimisticFocus,
  renderCardOpenButton,
  renderWorkingCardOpenAttrs,
  resolveCardOpenToast,
  resolveCurrentBoardCardId,
  resolveHostCurrentBoardCardId
} from './currentOpenGuard'

function makeCard(overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id: 'chat:s-1',
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    bucket: 'review',
    needsDecision: false,
    activeChildCount: 0,
    waitingForChildren: false,
    worktreeId: 'wt-1',
    workspace: 'app',
    repo: 'app-repo',
    paneKey: 'pane-1',
    title: '测试会话',
    replyPreview: '已完成',
    updatedAt: 1_700_000_000_000,
    reviewSinceAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides
  }
}

describe('ui/currentOpenGuard', () => {
  test('resolveCurrentBoardCardId covers active buckets and archived cards while respecting workspace focus & priority', () => {
    const reviewCard = makeCard({ id: 'chat:rev', bucket: 'review', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 100 })
    const workingCard = makeCard({ id: 'chat:wrk', bucket: 'working', worktreeId: 'wt-1', workspace: 'ws-1', updatedAt: 200 })
    const archivedCard = makeCard({
      id: 'chat:arc',
      bucket: 'done',
      archivedAt: 1_700_000_001_000,
      worktreeId: 'wt-1',
      workspace: 'ws-1',
      updatedAt: 300
    })
    const otherWsCard = makeCard({ id: 'chat:other', bucket: 'done', worktreeId: 'wt-2', workspace: 'ws-2', updatedAt: 400 })

    // 1. Exact host session match on an archived card beats workspace fallback to active cards.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, workingCard, otherWsCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'orca_session_id:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      'chat:arc'
    )

    // 2. Local focused card in current workspace takes priority over stale host focusedSessionId.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, workingCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'chat:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        'chat:wrk'
      ),
      'chat:wrk'
    )

    // 3. Stale localFocusedCardId from another workspace is ignored in favor of current workspace focusedSessionId.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard, otherWsCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'chat:arc',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        'chat:other'
      ),
      'chat:arc'
    )

    // 4. Without exact session id (e.g. user opened a new blank chat before speaking), NEVER guess via workspace fallback.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard],
          archivedCards: [archivedCard],
          focusedSessionId: null,
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      null
    )

    // 5. Same for workspaces that only have archived cards or unmatched new-chat session ids.
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [otherWsCard],
          archivedCards: [archivedCard],
          focusedSessionId: null,
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      null
    )
    assert.equal(
      resolveCurrentBoardCardId(
        {
          cards: [reviewCard],
          archivedCards: [archivedCard],
          focusedSessionId: 'chat:unstarted-blank',
          focusedWorkspaceId: 'wt-1',
          focusedWorkspace: 'ws-1'
        },
        null
      ),
      null
    )
  })

  test('isCurrentCardOpenBlocked never blocks explicit card jump clicks even when focusedSessionId matches', () => {
    const snap = {
      cards: [
        makeCard({ id: 'chat:cur-1', bucket: 'working', worktreeId: 'wt-1', workspace: 'ws-1' }),
        makeCard({ id: 'chat:oth-2', bucket: 'review', worktreeId: 'wt-1', workspace: 'ws-1' })
      ],
      archivedCards: [makeCard({ id: 'chat:arc-3', bucket: 'done', worktreeId: 'wt-1', workspace: 'ws-1' })],
      focusedSessionId: 'orca_session_id:cur-1',
      focusedWorkspaceId: 'wt-1',
      focusedWorkspace: 'ws-1'
    }

    // Even when a card currently carries the `当前` badge, the user may have opened a new blank chat tab
    // in the same workspace (where Orca emits no tab-switch event); explicit clicks must NEVER be deadlocked.
    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('orca_session_id:cur-1', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:oth-2', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:arc-3', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('', snap, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', null, null), false)
    assert.equal(isCurrentCardOpenBlocked('chat:arc-3', snap, 'chat:arc-3'), false)
    assert.equal(isCurrentCardOpenBlocked('chat:cur-1', snap, 'chat:arc-3'), false)
  })

  test('renderWorkingCardOpenAttrs always keeps clickable attributes so current cards remain jumpable', () => {
    const currentAttrs = renderWorkingCardOpenAttrs('chat:cur', true)
    assert.ok(currentAttrs.includes('data-card-open="chat:cur"'))
    assert.ok(currentAttrs.includes('role="button"'))
    assert.ok(currentAttrs.includes('tabindex="0"'))

    const nonCurrent = renderWorkingCardOpenAttrs('chat:other', false)
    assert.ok(nonCurrent.includes('data-card-open="chat:other"'))
    assert.ok(nonCurrent.includes('role="button"'))
    assert.ok(nonCurrent.includes('tabindex="0"'))
  })

  test('renderCardOpenButton keeps jump buttons interactive even when isCurrent is true (only disabled when busy)', () => {
    const currentReviewBtn = renderCardOpenButton('chat:cur', '去对话选择回答 →', {
      isCurrent: true,
      busy: false,
      extraClass: 'btn-solid-danger'
    })
    assert.equal(currentReviewBtn.includes('disabled'), false)
    assert.equal(currentReviewBtn.includes('aria-disabled'), false)
    assert.equal(currentReviewBtn.includes('btn-current-window'), false)
    assert.ok(currentReviewBtn.includes('btn-solid-danger'))
    assert.ok(currentReviewBtn.includes('>去对话选择回答 →</button>'))

    const currentArchivedBtn = renderCardOpenButton('chat:arc', '查看', {
      isCurrent: true,
      busy: false,
      extraClass: 'btn-xs btn-ghost'
    })
    assert.ok(currentArchivedBtn.includes('class="btn btn-xs btn-ghost"'))
    assert.equal(currentArchivedBtn.includes('disabled'), false)
    assert.ok(currentArchivedBtn.includes('>查看</button>'))

    const busyCurrentBtn = renderCardOpenButton('chat:cur', '查看', {
      isCurrent: true,
      busy: true,
      extraClass: 'btn-xs btn-ghost'
    })
    assert.ok(busyCurrentBtn.includes(' disabled>'))

    // Non-current buttons stay clickable (unless busy) with their original class and label.
    const otherBtn = renderCardOpenButton('chat:other', '查看', {
      isCurrent: false,
      busy: false,
      extraClass: 'btn-soft-accent'
    })
    assert.ok(otherBtn.includes('class="btn btn-soft-accent"'))
    assert.equal(otherBtn.includes('disabled'), false)
    assert.ok(otherBtn.includes('>查看</button>'))

    const busyOtherBtn = renderCardOpenButton('chat:other', '查看', {
      isCurrent: false,
      busy: true
    })
    assert.ok(busyOtherBtn.includes(' disabled>'))
  })

  test('panel.ts invariants: all cards stay clickable, non-open actions preserved, and no deadlocked current-window copy', () => {
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')

    // 1. All 4 card.open call sites exist (keydown, card click, action=open, reroute toast action).
    const openReqCount = (panelSrc.match(/orca\.plugin\.request\('card\.open'/g) ?? []).length
    const guardCallCount = (panelSrc.match(/isCurrentCardOpenBlocked\(/g) ?? []).length
    assert.equal(openReqCount, 4, 'expected exactly 4 card.open call sites (keydown, card click, action=open, reroute toast)')
    assert.equal(guardCallCount, 4, 'every card.open call site routes through isCurrentCardOpenBlocked')

    // 2. Cards always keep `is-clickable` and `renderWorkingCardOpenAttrs` (never stripped when `isCurrent`).
    assert.equal(panelSrc.includes("const classes = isCurrent ? ['card'] : ['card', 'is-clickable']"), false)
    assert.ok(panelSrc.includes("const classes = ['card', 'is-clickable']"))
    assert.ok(panelSrc.includes('${renderWorkingCardOpenAttrs(card.id, isCurrent)}'))
    assert.equal(panelSrc.includes('data-card-open="${esc(card.id)}"'), false)

    // 3. Pending question options & hint never lock out clicking with "已在当前窗口" copy.
    assert.equal(panelSrc.includes('已在当前窗口，请直接在对话弹窗中点击提交'), false)
    assert.equal(panelSrc.includes('is-current-static'), false)

    // 4. No raw `<button ... data-action="open" ...>查看` remains outside renderCardOpenButton.
    assert.equal(/<button[^>]*data-action="open"[^>]*>查看/.test(panelSrc), false)
    assert.ok(
      panelSrc.includes('renderArchivedCardItem(item.card, currentId)') &&
        panelSrc.includes('renderArchivedCardsList([], currentId)')
    )

    // 5. Legitimate actions on current cards stay enabled (only disabled when `busy`, never by `isCurrent`).
    const cardOpenSrc = readFileSync(path.join(uiDir, 'cardOpenInteraction.ts'), 'utf8')
    const uiRenderSrc = `${panelSrc}\n${cardOpenSrc}`
    for (const action of ['complete', 'snooze', 'unsnooze', 'reopen', 'archive', 'unarchive', 'open-reply']) {
      const re = new RegExp(`data-action="${action}"[^>]*\\$\\{(?:busy \\? 'disabled' : ''|disabledAttr|opts\\.busy \\? 'disabled' : '')\\}`)
      assert.ok(re.test(uiRenderSrc), `expected action "${action}" to stay clickable on current card`)
    }
  })

  test('historical turn snapshot cards (`turn:*`) and live cards are never blocked from re-opening', () => {
    const liveCard = makeCard({
      id: 'chat:echo-home',
      bucket: 'done',
      worktreeId: 'folder:echo-home',
      workspace: 'Echo'
    })
    const snapCard = makeCard({
      id: 'turn:chat:echo-home:fp-2220',
      bucket: 'done',
      isTurnSnapshot: true,
      sourceSessionId: 'chat:echo-home',
      worktreeId: 'folder:echo-home',
      workspace: 'Echo'
    })
    const slice = {
      cards: [liveCard, snapCard],
      archivedCards: [],
      focusedSessionId: 'chat:echo-home',
      focusedWorkspaceId: 'folder:echo-home',
      focusedWorkspace: 'Echo'
    }
    assert.equal(isCurrentCardOpenBlocked('chat:echo-home', slice, 'chat:echo-home'), false)
    assert.equal(isCurrentCardOpenBlocked('turn:chat:echo-home:fp-2220', slice, 'chat:echo-home'), false)
    assert.equal(
      isCurrentCardOpenBlocked('turn:chat:echo-home:fp-2220', slice, 'turn:chat:echo-home:fp-2220'),
      false
    )
  })

  test('optimistic click focus resists lagging cross-workspace poll snapshots, converges when Orca catches up, and expires after 3s', () => {
    const t0 = 1_700_000_000_000
    const cardA = makeCard({ id: 'chat:worker-a', bucket: 'working', worktreeId: 'wt-a', workspace: 'worker-a' })
    const cardB = makeCard({ id: 'chat:worker-b', bucket: 'working', worktreeId: 'wt-b', workspace: 'worker-b' })
    const cardC = makeCard({ id: 'chat:worker-c', bucket: 'working', worktreeId: 'wt-c', workspace: 'worker-c' })

    // Snapshot still reports old workspace A after user clicks B.
    const laggingSnapA = {
      cards: [cardA, cardB, cardC],
      archivedCards: [],
      focusedSessionId: 'chat:worker-a',
      focusedWorkspaceId: 'wt-a',
      focusedWorkspace: 'worker-a'
    }

    const optB = createOptimisticFocus('chat:worker-b', t0)
    assert.ok(optB)
    // Authoritative host focus is still A, but optimistic focus keeps highlight strictly on B (never bounces back to A).
    assert.equal(resolveHostCurrentBoardCardId(laggingSnapA), 'chat:worker-a')
    assert.equal(resolveCurrentBoardCardId(laggingSnapA, optB, t0 + 300), 'chat:worker-b')
    assert.equal(reconcileOptimisticFocus(optB, laggingSnapA, t0 + 800)?.cardId, 'chat:worker-b')

    // Even when an intermediate workspace.changed snapshot temporarily clears focusedSessionId, B stays highlighted.
    const transientEmptySnap = {
      cards: [cardA, cardB, cardC],
      archivedCards: [],
      focusedSessionId: null,
      focusedWorkspaceId: 'wt-a',
      focusedWorkspace: 'worker-a'
    }
    assert.equal(resolveCurrentBoardCardId(transientEmptySnap, optB, t0 + 1200), 'chat:worker-b')

    // Once Orca reports B as the real focused card, optimistic override clears immediately and yields to Orca.
    const convergedSnapB = {
      cards: [cardA, cardB, cardC],
      archivedCards: [],
      focusedSessionId: 'chat:worker-b',
      focusedWorkspaceId: 'wt-b',
      focusedWorkspace: 'worker-b'
    }
    assert.equal(reconcileOptimisticFocus(optB, convergedSnapB, t0 + 1500), null)
    assert.equal(resolveCurrentBoardCardId(convergedSnapB, null, t0 + 1500), 'chat:worker-b')

    // If Orca never catches up within the 3s protection window, highlight falls back to Orca's actual focus.
    assert.equal(reconcileOptimisticFocus(optB, laggingSnapA, t0 + OPTIMISTIC_FOCUS_WINDOW_MS), null)
    assert.equal(resolveCurrentBoardCardId(laggingSnapA, optB, t0 + OPTIMISTIC_FOCUS_WINDOW_MS), 'chat:worker-a')
  })

  test('card.open toast policy: zero toast on success, single replaced error toast on failure, and no legacy workspace-switched copy', () => {
    // Success produces NO toast (even if a legacy message string were ever passed).
    assert.equal(resolveCardOpenToast({ ok: true }), null)
    assert.equal(resolveCardOpenToast({ ok: true, message: '已切到工作区' }), null)

    // Degraded open (`ok: true` with explicit `openWarning`) shows a single replaceable warning toast.
    assert.deepEqual(
      resolveCardOpenToast({ ok: true, openWarning: '未找到对应聊天标签，可能已在后台关闭或隐藏' }),
      {
        text: '未找到对应聊天标签，可能已在后台关闭或隐藏',
        tone: 'warning',
        replaceId: 'card-open-warning'
      }
    )

    // Repeated failures all collapse onto the same `replaceId` so at most 1 error toast is ever displayed.
    const err1 = resolveCardOpenToast({ ok: false, message: '无法打开工作区 A' })
    const err2 = resolveCardOpenToast({ ok: false, message: '无法打开工作区 B' })
    const err3 = resolveCardOpenToast({ ok: false })
    assert.deepEqual(err1, { text: '无法打开工作区 A', tone: 'danger', replaceId: 'card-open-error' })
    assert.deepEqual(err2, { text: '无法打开工作区 B', tone: 'danger', replaceId: 'card-open-error' })
    assert.deepEqual(err3, { text: 'Failed to switch chat', tone: 'danger', replaceId: 'card-open-error' })

    // Static guard: legacy "已切到工作区…点击…即可继续" copy must be completely gone from worker & CLI.
    const uiDir = path.dirname(fileURLToPath(import.meta.url))
    const srcDir = path.resolve(uiDir, '..')
    const workerSrc = readFileSync(path.join(srcDir, 'worker.ts'), 'utf8')
    const cliSrc = readFileSync(path.join(srcDir, 'orcaCli.ts'), 'utf8')
    const panelSrc = readFileSync(path.join(uiDir, 'panel.ts'), 'utf8')
    assert.equal(workerSrc.includes('已切到工作区'), false)
    assert.equal(cliSrc.includes('已打开工作区'), false)
    assert.ok(panelSrc.includes('resolveCardOpenToast('))
  })
})
