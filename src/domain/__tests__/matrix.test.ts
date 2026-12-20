// Exhaustive Cartesian state-transition truth-table test:
// selfState (5) × hasActiveBgChildren (2) × hasOpenExternalWait (2) × hasUnreadDecision (2)
// × selfHardHealth (2) × userLedgerState (5: fresh/read/acked/snoozed/archived) = 400 valid cells.
// Every single cell asserts exact (liveness, health, attention, visibleTabs) + all 12 invariants.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ackSessionInLedger,
  archiveSessionInLedger,
  createEmptyLedger,
  deriveBoardModel,
  markSessionReadInLedger,
  projectBoardModel,
  reopenSessionInLedger,
  snoozeSessionInLedger,
  type RawSessionState,
  type SessionAttention,
  type SessionLiveness,
  type UserIntentLedger
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeDecision,
  makeSession,
  makeWorld
} from './invariantChecker'

type MatrixLedgerKind = 'fresh' | 'read' | 'acked' | 'snoozed' | 'archived'
type VisibleTab = 'working' | 'review' | 'snoozed' | 'done' | 'archived'

const SELF_STATES: readonly RawSessionState[] = ['working', 'blocked', 'waiting', 'done', 'unknown']
const BOOLS: readonly boolean[] = [false, true]
const LEDGER_STATES: readonly MatrixLedgerKind[] = ['fresh', 'read', 'acked', 'snoozed', 'archived']

function expectedCell(params: {
  selfState: RawSessionState
  hasActiveBgChildren: boolean
  hasOpenExternalWait: boolean
  hasUnreadDecision: boolean
  selfHardHealth: boolean
  ledgerState: MatrixLedgerKind
}): {
  liveness: SessionLiveness
  healthKind: 'ok' | 'quota'
  attention: SessionAttention
  visibleTabs: VisibleTab[]
} {
  const {
    selfState,
    hasActiveBgChildren,
    hasOpenExternalWait,
    hasUnreadDecision,
    selfHardHealth,
    ledgerState
  } = params

  // 1. Expected Liveness axis
  let liveness: SessionLiveness
  if (selfState === 'working') {
    liveness = 'running_self'
  } else if (selfState === 'blocked' || selfState === 'waiting') {
    liveness = 'blocked_on_human'
  } else if (hasActiveBgChildren) {
    liveness = 'running_bg_tasks'
  } else if (hasOpenExternalWait && !hasUnreadDecision) {
    liveness = 'waiting_external'
  } else {
    liveness = 'idle'
  }

  // 2. Expected Health axis (completely orthogonal to liveness)
  const healthKind: 'ok' | 'quota' = selfHardHealth ? 'quota' : 'ok'

  // 3. Expected Attention axis
  let attention: SessionAttention
  if (liveness === 'blocked_on_human' || selfHardHealth) {
    attention = 'unread'
  } else if (ledgerState === 'snoozed') {
    attention = 'snoozed'
  } else if (ledgerState === 'archived') {
    attention = 'archived'
  } else if (ledgerState === 'acked') {
    attention = 'acked'
  } else if (ledgerState === 'read') {
    attention = 'read'
  } else {
    attention = 'unread'
  }

  // 4. Expected Visible Tabs for this session (note: when an unread DecisionCard exists for
  // this session, both review-eligible sessions and pure follow-up replies (`running_self` with
  // zero bg/child tasks) collapse losslessly onto that DecisionCard in `review`).
  const tabs: VisibleTab[] = []
  const isRunning =
    liveness === 'running_self' || liveness === 'running_bg_tasks' || liveness === 'waiting_external'
  const isDecisionCollapsedPureReply =
    hasUnreadDecision && liveness === 'running_self' && !hasActiveBgChildren
  const isReviewEligible =
    liveness === 'blocked_on_human' ||
    selfHardHealth ||
    (liveness === 'idle' && (attention === 'unread' || attention === 'read'))

  if (isRunning && !isDecisionCollapsedPureReply) tabs.push('working')
  if (isReviewEligible || isDecisionCollapsedPureReply) {
    tabs.push('review')
  } else if (!isRunning) {
    if (attention === 'snoozed') tabs.push('snoozed')
    else if (attention === 'archived') tabs.push('archived')
    else if (attention === 'acked') tabs.push('done')
  }

  return { liveness, healthKind, attention, visibleTabs: tabs.sort() }
}

function buildLedgerForCell(
  kind: MatrixLedgerKind,
  baseSession: ReturnType<typeof makeSession>
): UserIntentLedger {
  const empty = createEmptyLedger(true)
  if (kind === 'fresh') return empty
  // Important: user previously acked/snoozed/archived WITHOUT the new hard interruption so
  // `selfHardHealth === true` represents an unacknowledged interruption that MUST wake unread.
  const withoutInterruption = { ...baseSession, interruption: null }
  if (kind === 'read') return markSessionReadInLedger(empty, withoutInterruption, BASE_TS - 5_000)
  if (kind === 'acked') return ackSessionInLedger(empty, withoutInterruption, BASE_TS - 5_000)
  if (kind === 'snoozed') {
    return snoozeSessionInLedger(empty, withoutInterruption, 'until_time', BASE_TS + 3_600_000, BASE_TS - 5_000)
  }
  return archiveSessionInLedger(empty, withoutInterruption, BASE_TS - 5_000)
}

describe('Domain Engine — Cartesian State Transition Truth-Table Matrix (400 cells)', () => {
  test('all 400 Cartesian combinations match exact (liveness, health, attention, visibleTabs) and satisfy all 12 invariants', () => {
    let checkedCells = 0

    for (const selfState of SELF_STATES) {
      for (const hasActiveBgChildren of BOOLS) {
        for (const hasOpenExternalWait of BOOLS) {
          for (const hasUnreadDecision of BOOLS) {
            for (const selfHardHealth of BOOLS) {
              for (const ledgerState of LEDGER_STATES) {
                const sid = 'cell-sess'
                const sessionFact = makeSession({
                  id: sid,
                  rawState: selfState,
                  updatedAt: BASE_TS,
                  reply: 'Matrix reply body.',
                  activeBgTaskCount: hasActiveBgChildren ? 1 : 0,
                  ownActiveChildCount: 0,
                  interruption: selfHardHealth
                    ? { kind: 'quota', sig: 'quota|matrix|1', hard: true, detail: '403 quota' }
                    : null
                })

                const world = makeWorld({
                  capturedAt: BASE_TS,
                  rawSessions: [sessionFact],
                  needsYouItems: hasUnreadDecision
                    ? [makeDecision({ id: 'item:cell', chatId: sid, version: 1, updatedAt: BASE_TS })]
                    : [],
                  waitingExternalSessionIds: hasOpenExternalWait ? [sid] : []
                })

                const ledger = buildLedgerForCell(ledgerState, sessionFact)
                const res = deriveBoardModel(world, ledger, undefined, BASE_TS)
                const proj = projectBoardModel(res.model)

                const cellLabel = `state=${selfState}|bg=${hasActiveBgChildren}|ext=${hasOpenExternalWait}|dec=${hasUnreadDecision}|hard=${selfHardHealth}|ledger=${ledgerState}`
                assertAllTwelveInvariants({
                  world,
                  prevLedger: ledger,
                  result: res,
                  projection: proj,
                  now: BASE_TS,
                  label: cellLabel
                })

                const actualEntity = res.model.sessionsById[sid]
                const expected = expectedCell({
                  selfState,
                  hasActiveBgChildren,
                  hasOpenExternalWait,
                  hasUnreadDecision,
                  selfHardHealth,
                  ledgerState
                })

                assert.equal(actualEntity.liveness, expected.liveness, `[${cellLabel}] liveness mismatch`)
                assert.equal(actualEntity.health.kind, expected.healthKind, `[${cellLabel}] health mismatch`)
                assert.equal(actualEntity.attention, expected.attention, `[${cellLabel}] attention mismatch`)

                const actualTabs: VisibleTab[] = []
                if (proj.workingCards.some((c) => c.id === sid)) actualTabs.push('working')
                const inReviewDirectly = proj.reviewCards.some((c) => c.cardType === 'session' && c.id === sid)
                const inReviewCollapsed = proj.reviewCards.some(
                  (c) => c.cardType === 'decision' && c.linkedSessionSummary?.sessionId === sid
                )
                if (inReviewDirectly || inReviewCollapsed) actualTabs.push('review')
                if (proj.snoozedCards.some((c) => c.cardType === 'session' && c.id === sid)) actualTabs.push('snoozed')
                if (proj.doneCards.some((c) => c.cardType === 'session' && c.id === sid)) actualTabs.push('done')
                if (proj.archivedCards.some((c) => c.cardType === 'session' && c.id === sid)) actualTabs.push('archived')
                actualTabs.sort()

                assert.deepEqual(actualTabs, expected.visibleTabs, `[${cellLabel}] visibleTabs mismatch`)

                // Double-check decision card orthogonality in every cell with an unread decision:
                if (hasUnreadDecision) {
                  assert.ok(
                    proj.reviewCards.some((c) => c.cardType === 'decision' && c.id === 'item:cell'),
                    `[${cellLabel}] unread decision card must always be visible in review`
                  )
                }

                // v0.10.1 Read/unread stability check when a non-blocking session sits in review:
                const reviewSessionCard = proj.reviewCards.find(
                  (c): c is Extract<(typeof proj.reviewCards)[number], { cardType: 'session' }> =>
                    c.cardType === 'session' && c.id === sid && !c.needsDecision
                )
                if (reviewSessionCard) {
                  const beforeIdx = proj.reviewCards.findIndex((c) => c.id === sid)
                  const toggledLedger = reviewSessionCard.isReadPending
                    ? reopenSessionInLedger(res.ledger, sid, BASE_TS + 10)
                    : markSessionReadInLedger(res.ledger, sessionFact, BASE_TS + 10)
                  const toggledRes = deriveBoardModel(world, toggledLedger, res.carryState, BASE_TS + 10)
                  const toggledProj = projectBoardModel(toggledRes.model)
                  assert.equal(
                    toggledProj.reviewCards.findIndex((c) => c.id === sid),
                    beforeIdx,
                    `[${cellLabel}] read/unread toggle must preserve exact index in reviewCards`
                  )
                }

                checkedCells += 1
              }
            }
          }
        }
      }
    }

    assert.equal(checkedCells, 400)
  })
})
