// Property-based / Fuzz event-sequence replay test:
// Fixed-seed deterministic PRNG generates 500 sequences of 20-50 interleaved events
// (working/done flickers, Fast/Slow polls, bg tasks, Needs-you lifecycle & version bumps,
// 1/2/3-hop cross-Bot asks + reverse callbacks + replies, 403 quota interruptions, manual reopens,
// and multi-turn rollovers) and asserts ALL 12 mandatory invariants after every single step.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ackDecisionInLedger,
  ackSessionInLedger,
  archiveDecisionInLedger,
  archiveSessionInLedger,
  createEmptyCarryState,
  createEmptyLedger,
  deriveBoardModel,
  markSessionReadInLedger,
  projectBoardModel,
  reopenSessionInLedger,
  snoozeDecisionInLedger,
  snoozeSessionInLedger,
  type RawCrossBotEdge,
  type RawNeedsYouItemFact,
  type RawOrchestrationEdge,
  type RawProcessEdge,
  type RawSessionFact,
  type RawSessionState
} from '../index'
import {
  assertAllTwelveInvariants,
  BASE_TS,
  makeCrossBotEdge,
  makeDecision,
  makeSession,
  makeWorld
} from './invariantChecker'

/** Deterministic 32-bit PRNG (Mulberry32) so failures are 100% reproducible. */
function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1))
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]
}

describe('Domain Engine — 500-Sequence Property-Based Fuzz Replay (20-50 steps each)', () => {
  test('500 deterministic sequences satisfy all 12 invariants at every single step', () => {
    const SEQUENCE_COUNT = 500
    const MASTER_SEED = 0x20261218
    const masterRng = createRng(MASTER_SEED)
    let totalStepsChecked = 0

    for (let seqIdx = 0; seqIdx < SEQUENCE_COUNT; seqIdx += 1) {
      const rng = createRng(Math.floor(masterRng() * 0xffffffff) ^ (seqIdx + 1))
      const steps = randInt(rng, 20, 50)
      let now = BASE_TS + seqIdx * 10_000_000

      // 6 diverse sessions: 3 bots (capable of 1/2/3-hop cross-Bot chains), 1 human chat, 1 supervised worker, 1 tidy-up noise.
      const sessions: RawSessionFact[] = [
        makeSession({
          id: 'bot-root',
          botName: 'CoordBot',
          isBotChat: true,
          isHomeChat: true,
          origin: 'bot_home',
          agent: 'antigravity',
          updatedAt: now,
          turnFingerprint: 'p:root:0',
          turnCompleted: true
        }),
        makeSession({
          id: 'bot-mid',
          botName: 'TraceBot',
          isBotChat: true,
          origin: 'bot_topic',
          agent: 'antigravity',
          updatedAt: now,
          turnFingerprint: 'p:mid:0',
          turnCompleted: true
        }),
        makeSession({
          id: 'bot-leaf',
          botName: 'GrowthBot',
          isBotChat: true,
          origin: 'bot_topic',
          agent: 'claude',
          updatedAt: now,
          turnFingerprint: 'p:leaf:0',
          turnCompleted: true
        }),
        makeSession({
          id: 'human-1',
          origin: 'human',
          agent: 'codex',
          updatedAt: now,
          turnFingerprint: 'p:h1:0',
          turnCompleted: true
        }),
        makeSession({
          id: 'worker-1',
          origin: 'worker',
          isSupervisedWorker: true,
          isDispatchedWorkerPrompt: true,
          hadHumanInteraction: false,
          agent: 'antigravity',
          updatedAt: now
        }),
        makeSession({
          id: 'tidy-noise',
          isTidyUp: true,
          isBotChat: true,
          origin: 'automation',
          updatedAt: now
        })
      ]

      let processEdges: RawProcessEdge[] = []
      let orchestrationEdges: RawOrchestrationEdge[] = []
      let crossBotEdges: RawCrossBotEdge[] = []
      const decisions: RawNeedsYouItemFact[] = []
      const waitingExternal = new Set<string>()

      let ledger = createEmptyLedger(true)
      let carry = createEmptyCarryState()
      let turnHistory = carry.turnHistory
      let msgCounter = 0
      let replyCounter = 0
      let turnCounter = 1
      let decisionCounter = 0

      for (let step = 0; step < steps; step += 1) {
        now += randInt(rng, 1_000, 180_000)
        const eventType = randInt(rng, 0, 11)
        const target = pick(rng, sessions.slice(0, 5))

        switch (eventType) {
          case 0: {
            // Raw state flicker: working / done / blocked / waiting
            const nextState = pick<RawSessionState>(rng, ['working', 'done', 'blocked', 'waiting', 'done'])
            target.rawState = nextState
            if (nextState === 'working') {
              target.stateStartedAt = now
              target.turnCompleted = false
            } else if (nextState === 'done') {
              target.turnCompleted = true
            }
            target.updatedAt = now
            break
          }
          case 1: {
            // New substantive reply or NO_REPLY jitter
            if (rng() < 0.3) {
              target.reply = 'NO_REPLY'
            } else {
              replyCounter += 1
              target.reply = `Substantive reply #${replyCounter} at ${now}`
            }
            target.rawState = 'done'
            target.turnCompleted = true
            target.updatedAt = now
            break
          }
          case 2: {
            // Multi-turn rollover with new human prompt
            turnCounter += 1
            target.prompt = `New owner prompt turn #${turnCounter}`
            target.turnFingerprint = `p:${target.id}:${turnCounter}`
            target.rawState = 'working'
            target.stateStartedAt = now
            target.turnCompleted = false
            target.updatedAt = now
            break
          }
          case 3: {
            // Toggle background task / child count or strong process/orchestration edge
            target.activeBgTaskCount = rng() < 0.5 ? randInt(rng, 1, 2) : 0
            if (rng() < 0.5) {
              orchestrationEdges = [
                { parentId: 'bot-root', childId: 'worker-1', active: true, createdAt: now }
              ]
            } else {
              orchestrationEdges = []
            }
            if (rng() < 0.3) {
              processEdges = [
                { parentId: 'human-1', childId: 'worker-1', active: true, createdAt: now }
              ]
            } else {
              processEdges = []
            }
            break
          }
          case 4: {
            // 1/2/3-hop cross-Bot chain + adversarial reverse callback
            msgCounter += 1
            const rk = `rk_${seqIdx}_${msgCounter}`
            const m1 = `m_${msgCounter}_1`
            const m2 = `m_${msgCounter}_2`
            const m3 = `m_${msgCounter}_3`
            crossBotEdges.push(
              makeCrossBotEdge({
                id: m1,
                sourceSessionId: 'bot-root',
                targetSessionId: 'bot-mid',
                purpose: 'handoff',
                rootKey: rk,
                depth: 1,
                createdAt: now - 300,
                lastAt: now - 300
              }),
              makeCrossBotEdge({
                id: m2,
                sourceSessionId: 'bot-mid',
                targetSessionId: 'bot-leaf',
                purpose: 'question',
                rootKey: rk,
                depth: 2,
                answersRequest: m1,
                createdAt: now - 200,
                lastAt: now - 200
              }),
              makeCrossBotEdge({
                id: m3,
                sourceSessionId: 'bot-leaf',
                targetSessionId: 'bot-root',
                purpose: 'question',
                rootKey: rk,
                depth: 3,
                answersRequest: m2,
                hasReply: rng() < 0.7,
                repliedAt: rng() < 0.7 ? now - 50 : null,
                createdAt: now - 100,
                lastAt: now - 100
              })
            )
            if (crossBotEdges.length > 12) {
              crossBotEdges = crossBotEdges.slice(-12)
            }
            break
          }
          case 5: {
            // Reply / close an existing cross-Bot edge
            if (crossBotEdges.length > 0) {
              const e = pick(rng, crossBotEdges)
              e.hasReply = true
              e.repliedAt = now
              e.endedAt = rng() < 0.5 ? now : null
              e.lastAt = now
            }
            break
          }
          case 6: {
            // Inject or clear 403 quota / network / failed interruption on a single session
            if (rng() < 0.6) {
              const kind = pick(rng, ['quota', 'network', 'failed', 'cancelled'] as const)
              target.interruption = {
                kind,
                sig: `${kind}|${now}|${step}`,
                hard: true,
                detail: `${kind} error`
              }
            } else {
              target.interruption = null
            }
            break
          }
          case 7: {
            // User ledger actions on session: ack / markRead / snooze / reopen / archive
            const action = randInt(rng, 0, 4)
            if (action === 0) {
              ledger = ackSessionInLedger(ledger, target, now)
            } else if (action === 1) {
              ledger = markSessionReadInLedger(ledger, target, now)
            } else if (action === 2) {
              const untilAt = rng() < 0.5 ? now + randInt(rng, 5_000, 120_000) : null
              ledger = snoozeSessionInLedger(
                ledger,
                target,
                untilAt ? 'until_time' : 'until_new_reply',
                untilAt,
                now
              )
            } else if (action === 3) {
              ledger = reopenSessionInLedger(ledger, target.id, now)
            } else {
              ledger = archiveSessionInLedger(ledger, target, now)
            }
            break
          }
          case 8: {
            // Add or version-bump a Needs-you decision item
            if (decisions.length < 3 && rng() < 0.6) {
              decisionCounter += 1
              decisions.push(
                makeDecision({
                  id: `item:${seqIdx}:${decisionCounter}`,
                  chatId: pick(rng, ['bot-root', 'bot-mid', 'bot-leaf', null]),
                  version: 1,
                  updatedAt: now
                })
              )
            } else if (decisions.length > 0) {
              const d = pick(rng, decisions)
              d.version += 1
              d.updatedAt = now
            }
            break
          }
          case 9: {
            // User triage action on Needs-you decision: ack / snooze / archive
            if (decisions.length > 0) {
              const d = pick(rng, decisions)
              const act = randInt(rng, 0, 2)
              if (act === 0) {
                ledger = ackDecisionInLedger(ledger, d, now)
              } else if (act === 1) {
                const untilAt = rng() < 0.5 ? now + randInt(rng, 5_000, 120_000) : null
                ledger = snoozeDecisionInLedger(
                  ledger,
                  d,
                  untilAt ? 'until_time' : 'until_new_reply',
                  untilAt,
                  now
                )
              } else {
                ledger = archiveDecisionInLedger(ledger, d, now)
              }
            }
            break
          }
          case 10: {
            // Toggle waiting_external flag
            if (waitingExternal.has(target.id)) waitingExternal.delete(target.id)
            else waitingExternal.add(target.id)
            break
          }
          case 11: {
            // Random direct 2-hop mutual cross-Bot edge pair (cycle attack)
            msgCounter += 1
            crossBotEdges.push(
              makeCrossBotEdge({
                id: `cyc_${msgCounter}_a`,
                sourceSessionId: 'bot-mid',
                targetSessionId: 'bot-leaf',
                createdAt: now - 10,
                lastAt: now - 10
              }),
              makeCrossBotEdge({
                id: `cyc_${msgCounter}_b`,
                sourceSessionId: 'bot-leaf',
                targetSessionId: 'bot-mid',
                createdAt: now,
                lastAt: now
              })
            )
            if (crossBotEdges.length > 12) crossBotEdges = crossBotEdges.slice(-12)
            break
          }
        }

        // Interleave Fast Track (`partialSnapshot: true`) and Slow Track (`partialSnapshot: false`).
        const partialSnapshot = rng() < 0.45
        const snapshotSessions = sessions.map((s) => ({
          ...s,
          // Simulate Fast Track missing slow worktree bg-task counts:
          activeBgTaskCount: partialSnapshot ? 0 : s.activeBgTaskCount
        }))

        const world = makeWorld({
          capturedAt: now,
          partialSnapshot,
          rawSessions: snapshotSessions,
          processEdges: partialSnapshot ? [] : processEdges,
          orchestrationEdges: partialSnapshot ? [] : orchestrationEdges,
          crossBotEdges: crossBotEdges.map((e) => ({ ...e })),
          needsYouItems: decisions.map((d) => ({ ...d })),
          waitingExternalSessionIds: Array.from(waitingExternal)
        })

        const prevLedger = ledger
        const prevCarry = carry
        const result = deriveBoardModel(world, ledger, carry, now, { turnHistory })
        const projection = projectBoardModel(result.model)

        assertAllTwelveInvariants({
          world,
          prevLedger,
          prevCarry,
          result,
          projection,
          now,
          label: `seq#${seqIdx}/step#${step}`
        })

        // v0.10.1 Sorting Stability Invariant under Fuzzing:
        // Marking any non-blocking unread card read (or toggling a read-pending card back to unread)
        // on the same world snapshot MUST preserve its exact index in `projection.reviewCards` (0 jump).
        if (step % 4 === 0 && projection.reviewCards.length > 1) {
          const nonBlockingCard = projection.reviewCards.find(
            (c): c is Extract<(typeof projection.reviewCards)[number], { cardType: 'session' }> =>
              c.cardType === 'session' && !c.needsDecision
          )
          if (nonBlockingCard) {
            const rawTarget = snapshotSessions.find((s) => s.id === nonBlockingCard.id)
            if (rawTarget) {
              const beforeOrder = projection.reviewCards.map((c) => c.id)
              const toggledLedger = nonBlockingCard.isReadPending
                ? reopenSessionInLedger(result.ledger, nonBlockingCard.id, now + 1)
                : markSessionReadInLedger(result.ledger, rawTarget, now + 1)
              const afterResult = deriveBoardModel(world, toggledLedger, result.carryState, now + 1, {
                turnHistory: result.turnHistory
              })
              const afterProjection = projectBoardModel(afterResult.model)
              assert.deepEqual(
                afterProjection.reviewCards.map((c) => c.id),
                beforeOrder,
                `[seq#${seqIdx}/step#${step}] toggling read/unread on ${nonBlockingCard.id} shifted reviewCards order`
              )
              assert.equal(
                afterProjection.counts.pending,
                afterProjection.counts.unread + afterProjection.counts.readPending
              )
            }
          }
        }

        ledger = result.ledger
        carry = result.carryState
        turnHistory = result.turnHistory
        totalStepsChecked += 1
      }
    }

    assert.ok(totalStepsChecked >= 500 * 20, `expected >=10,000 steps checked, got ${totalStepsChecked}`)
  })
})
