import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  applyWorktreeHierarchy,
  buildCollectedWorldFacts,
  createOrcaCliAdapter,
  isLiveWaitingBotItem,
  isWorkerDispatchEffectivelyActive,
  readBackgroundTasksForSessions,
  readBotItemChatStates,
  readEnabledAutomationIds,
  readOrchestrationCrossBotSignals,
  summarizeActiveBackgroundTasks,
  WORKER_DISPATCH_START_GRACE_MS,
  type EnrichedLiveSession,
  type RawBotItemChatState,
  type RawDockDelegation,
  type RawInboxMessage,
  type RawPendingBotAsk,
  type RawPsWorktree,
  type RawRunRow,
  type RawWorkerRow
} from './orcaCli'
import type { LiveSession, NeedsYouItem } from './protocol'

function runPython(script: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('python3', ['-c', script, ...args], {}, (err, _stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message))
      else resolve()
    })
  })
}

function makeSession(id: string, overrides: Partial<EnrichedLiveSession> = {}): EnrichedLiveSession {
  return {
    id,
    kind: 'chat',
    agent: 'antigravity',
    rawState: 'done',
    worktreeId: 'folder:bot',
    workspace: 'RootBot',
    repo: 'Bots',
    paneKey: `structured-agent-session-${id}:p`,
    title: id,
    lastAssistantMessage: 'Done.',
    updatedAt: 1_797_540_000_000,
    stateStartedAt: 1_797_539_900_000,
    ...overrides
  }
}

describe('Board Pro collector facts and cross-Bot topology guardrails', () => {
  test('reads root_key, depth, answersRequest, and messages.reply_to closure from orchestration.db and prevents 3-hop parent inversion', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-3hop-facts-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      // Synthetic 3-hop topology mirroring A -> B -> C -> A (with parallel A -> C):
      const rootSid = '11111111-1111-4111-8111-111111111111'
      const relaySid = '22222222-2222-4222-8222-222222222222'
      const analystSid = '33333333-3333-4333-8333-333333333333'
      const rootKey = `${rootSid}:orca:1797537044301-chain`

      const t0 = Date.parse('2026-12-17T19:56:10Z') // 03:56:10 CST
      const t1 = Date.parse('2026-12-17T19:58:33Z') // 03:58:33 CST
      const t2 = Date.parse('2026-12-17T20:26:25Z') // 04:26:25 CST
      const tReply = Date.parse('2026-12-17T20:27:28Z') // 04:27:28 CST
      const tNow = Date.parse('2026-12-17T20:54:38Z') // 04:54:38 CST

      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'root_sid, relay_sid, analyst_sid, rk = sys.argv[2:6]',
          't0 = int(sys.argv[6])',
          'db.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL, taken_by TEXT);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, ended_at TEXT);',
          '  CREATE TABLE open_bot_requests (from_handle TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(from_handle, message_id)) WITHOUT ROWID;',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '""")',
          // Hop 1a: Root -> Relay (depth=1)
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (root_sid, relay_sid, t0, "msg_hop1_ab"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop1_ab", rk, "bot-root", "bot-relay", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-17 19:56:10", f"session:{relay_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop1_ab", f"orca_session_id:{root_sid}", f"orca_session_id:{relay_sid}", "handoff", 1, None, None, "2026-12-17 19:56:10"))',
          // Hop 1b: Root -> Analyst (depth=1)
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (root_sid, analyst_sid, t0 + 3, "msg_hop1_ac"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop1_ac", rk, "bot-root", "bot-analyst", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-17 19:56:10", f"session:{analyst_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop1_ac", f"orca_session_id:{root_sid}", f"orca_session_id:{analyst_sid}", "handoff", 1, None, None, "2026-12-17 19:56:10"))',
          // Hop 2: Relay -> Analyst (depth=2, answersRequest=msg_hop1_ab)
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop2_bc", rk, "bot-relay", "bot-analyst", "question", 2, json.dumps({"purpose":"question","answersRequest":"msg_hop1_ab"}), "2026-12-17 19:58:33", f"session:{analyst_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop2_bc", f"orca_session_id:{relay_sid}", f"orca_session_id:{analyst_sid}", "question", 1, None, None, "2026-12-17 19:58:33"))',
          // Hop 3 (reverse callback): Analyst -> Root (depth=3, answersRequest=msg_hop2_bc), replied at 20:27:28, NO bot_request_outcomes row!
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop3_ca", rk, "bot-analyst", "bot-root", "question", 3, json.dumps({"purpose":"question","answersRequest":"msg_hop2_bc"}), "2026-12-17 20:26:25", f"session:{root_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_hop3_ca", f"orca_session_id:{analyst_sid}", f"orca_session_id:{root_sid}", "question", 1, None, None, "2026-12-17 20:26:25"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_reply_ca", f"orca_session_id:{root_sid}", f"orca_session_id:{analyst_sid}", "status", 1, "msg_hop3_ca", "msg_hop3_ca", "2026-12-17 20:27:28"))',
          'db.commit(); db.close()'
        ].join('\n'),
        [orchPath, rootSid, relaySid, analystSid, rootKey, String(t0)]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const signals = await readOrchestrationCrossBotSignals([rootSid, relaySid, analystSid])
      assert.equal(signals.ok, true)

      const e1 = signals.dockDelegations.find((d) => d.messageId === 'msg_hop1_ab')
      const e2 = signals.dockDelegations.find((d) => d.messageId === 'msg_hop2_bc')
      const e3 = signals.dockDelegations.find((d) => d.messageId === 'msg_hop3_ca')
      assert.ok(e1 && e2 && e3, 'all 3 hops must be collected')
      assert.equal(e1.rootKey, rootKey)
      assert.equal(e1.depth, 1)
      assert.equal(e1.hasReply, false)
      assert.equal(e1.repliedAt, null)

      assert.equal(e2.rootKey, rootKey)
      assert.equal(e2.depth, 2)
      assert.equal(e2.answersRequest, 'msg_hop1_ab')

      assert.equal(e3.rootKey, rootKey)
      assert.equal(e3.depth, 3)
      assert.equal(e3.answersRequest, 'msg_hop2_bc')
      assert.equal(e3.hasReply, true)
      assert.equal(e3.repliedAt, tReply)
      assert.equal(e3.endedAt, null)

      // Scenario A: Full 3-hop chain present while Root starts a new working turn and Relay/Analyst are done.
      const sessions: LiveSession[] = [
        makeSession(rootSid, {
          rawState: 'working',
          workspace: 'RootBot',
          title: 'Remote desktop resolution fix',
          stateStartedAt: tNow - 120_000,
          updatedAt: tNow - 1_000
        }),
        makeSession(relaySid, {
          rawState: 'done',
          workspace: 'RelayBot',
          title: 'Trace diagnosis',
          stateStartedAt: t1 + 60_000,
          updatedAt: t1 + 120_000
        }),
        makeSession(analystSid, {
          rawState: 'done',
          workspace: 'AnalystBot',
          title: 'Migration check',
          stateStartedAt: t2 + 60_000,
          updatedAt: t2 + 240_000
        })
      ]

      const enriched = applyWorktreeHierarchy(
        sessions,
        [],
        [],
        tNow,
        [],
        [],
        new Map(),
        new Map(),
        new Map(),
        new Map(),
        signals.dockDelegations
      )

      const rootOut = enriched.find((s) => s.id === rootSid)!
      const relayOut = enriched.find((s) => s.id === relaySid)!
      const analystOut = enriched.find((s) => s.id === analystSid)!
      assert.equal(rootOut.parentSessionId, undefined, '3-hop reverse callback MUST NOT invert root under analyst')
      assert.equal(relayOut.parentSessionId, rootSid, 'relay remains child of root')
      assert.equal(relayOut.activeChildCount, 0, 'done relay must NOT be revived by working root')
      assert.equal(analystOut.activeChildCount, 0, 'done analyst must NOT be revived by working root')

      // Scenario B: Even if hop-1 edges fell out of the query window, depth + rootKey prefix still blocks hop-3 inversion!
      const partialWindowEdges = signals.dockDelegations.filter(
        (d) => d.messageId === 'msg_hop2_bc' || d.messageId === 'msg_hop3_ca'
      )
      const enrichedPartial = applyWorktreeHierarchy(
        sessions,
        [],
        [],
        tNow,
        [],
        [],
        new Map(),
        new Map(),
        new Map(),
        new Map(),
        partialWindowEdges
      )
      assert.equal(
        enrichedPartial.find((s) => s.id === rootSid)?.parentSessionId,
        undefined,
        'depth/rootKey guard must block 3-hop return to root even without hop-1 edge'
      )
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('uses messages.reply_to hasReply/repliedAt as effectiveEndedAt to detach new human turns without 12h hijack', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-replyto-detach-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      const parentSid = '44444444-4444-4444-8444-444444444444'
      const repliedChildSid = '55555555-5555-4555-8555-555555555555'
      const openChildSid = '66666666-6666-4666-8666-666666666666'

      const tAsk = Date.parse('2026-12-17T20:00:00Z')
      const tReply = Date.parse('2026-12-17T20:05:00Z')
      const tNewHumanTurn = Date.parse('2026-12-17T20:10:00Z') // 5m after reply, well under 12h DOCK_TOPIC_STALE_TURN_MS
      const tNow = Date.parse('2026-12-17T20:11:00Z')

      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'parent_sid, replied_sid, open_sid = sys.argv[2:5]',
          't_ask = int(sys.argv[5])',
          'db.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL, taken_by TEXT);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, ended_at TEXT);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '""")',
          // Replied dock delegation with NO bot_request_outcomes row
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (parent_sid, replied_sid, t_ask, "msg_replied_dock"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_replied_dock", f"{parent_sid}:rk1", "bot-p", "bot-c1", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-17 20:00:00", f"session:{replied_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_replied_dock", f"orca_session_id:{parent_sid}", f"orca_session_id:{replied_sid}", "handoff", 1, None, None, "2026-12-17 20:00:00"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_reply_1", f"orca_session_id:{replied_sid}", f"orca_session_id:{parent_sid}", "status", 1, "msg_replied_dock", "msg_replied_dock", "2026-12-17 20:05:00"))',
          // Still-open dock delegation (no reply yet)
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (parent_sid, open_sid, t_ask, "msg_open_dock"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("msg_open_dock", f"{parent_sid}:rk2", "bot-p", "bot-c2", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-17 20:00:00", f"session:{open_sid}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_open_dock", f"orca_session_id:{parent_sid}", f"orca_session_id:{open_sid}", "handoff", 1, None, None, "2026-12-17 20:00:00"))',
          'db.commit(); db.close()'
        ].join('\n'),
        [orchPath, parentSid, repliedChildSid, openChildSid, String(tAsk)]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const signals = await readOrchestrationCrossBotSignals([parentSid, repliedChildSid, openChildSid])
      assert.equal(signals.ok, true)

      const repliedEdge = signals.dockDelegations.find((d) => d.messageId === 'msg_replied_dock')
      const openEdge = signals.dockDelegations.find((d) => d.messageId === 'msg_open_dock')
      assert.equal(repliedEdge?.hasReply, true)
      assert.equal(repliedEdge?.repliedAt, tReply)
      assert.equal(repliedEdge?.endedAt, null)
      assert.equal(openEdge?.hasReply, false)
      assert.equal(openEdge?.repliedAt, null)

      const sessions: LiveSession[] = [
        makeSession(parentSid, { rawState: 'done', workspace: 'ParentBot' }),
        makeSession(repliedChildSid, {
          rawState: 'working',
          workspace: 'TopicBot',
          title: 'Owner started new unrelated topic turn',
          stateStartedAt: tNewHumanTurn,
          updatedAt: tNow
        }),
        makeSession(openChildSid, {
          rawState: 'working',
          workspace: 'OpenChildBot',
          title: 'Still working on delegated task',
          stateStartedAt: tAsk + 10_000,
          updatedAt: tNow
        })
      ]

      const enriched = applyWorktreeHierarchy(
        sessions,
        [],
        [],
        tNow,
        [],
        [],
        new Map(),
        new Map(),
        new Map(),
        new Map(),
        signals.dockDelegations
      )

      assert.equal(
        enriched.find((s) => s.id === repliedChildSid)?.parentSessionId,
        undefined,
        'replied cross-Bot topic chat starting a new human turn must detach immediately via repliedAt'
      )
      assert.equal(
        enriched.find((s) => s.id === openChildSid)?.parentSessionId,
        parentSid,
        'unreplied open delegation must still stay attached to parent'
      )
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('degrades cleanly when legacy orchestration.db lacks root_key, depth, and reply_to columns', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-legacy-orch-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      await runPython(
        [
          'import sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'db.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, purpose TEXT NOT NULL, record TEXT NOT NULL);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL);',
          '""")',
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", ("aaaa", "bbbb", 1797540000000, "msg_legacy"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?)", ("msg_legacy", "handoff", "{}"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?)", ("msg_legacy", "orca_session_id:aaaa", "orca_session_id:bbbb", "handoff"))',
          'db.commit(); db.close()'
        ].join('\n'),
        [orchPath]
      )
      process.env.ORCA_USER_DATA_PATH = tmpDir
      const res = await readOrchestrationCrossBotSignals(['aaaa', 'bbbb'])
      assert.equal(res.ok, true)
      assert.equal(res.dockDelegations.length, 1)
      assert.equal(res.dockDelegations[0].rootKey, null)
      assert.equal(res.dockDelegations[0].depth, null)
      assert.equal(res.dockDelegations[0].hasReply, false)
      assert.equal(res.dockDelegations[0].repliedAt, null)
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('detects unsettled background-task entries in agent-session-domain.db and clears activeBgTaskCount once settled', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-bgtask-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const sessDbPath = path.join(tmpDir, 'agent-session-domain.db')
      const sidA = '77777777-7777-4777-8777-777777777777'
      const sidB = '88888888-8888-4888-8888-888888888888'

      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'sid_a, sid_b = sys.argv[2:4]',
          'db.executescript("""',
          '  CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, epoch TEXT NOT NULL, context_boundary INTEGER NOT NULL DEFAULT 0, derived_turn_item_id TEXT);',
          '  CREATE TABLE journal_items (session_id TEXT NOT NULL, epoch TEXT NOT NULL, item_id TEXT NOT NULL, ordinal INTEGER NOT NULL, sequence INTEGER NOT NULL, sequence_index INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, prompt INTEGER NOT NULL DEFAULT 0, turn_item_id TEXT, lifecycle_state TEXT, payload_json TEXT NOT NULL);',
          '""")',
          'db.execute("INSERT INTO journal_chat_state VALUES (?, ?, 0, NULL)", (sid_a, "ep1"))',
          'db.execute("INSERT INTO journal_chat_state VALUES (?, ?, 0, NULL)", (sid_b, "ep1"))',
          // 1. Active blocked command (Orca native message block format, no settledAt) -> ACTIVE
          'p_active_1 = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"text","text":"running"},{"type":"background-task","taskId":"call_1","state":"blocked","kind":"command","label":"ssh host \\"apt-get install wmctrl\\"\\nline2","startedAt":1797540793504}]}})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 10, 100, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_1", "message", p_active_1))',
          // 2. Settled blocked command (has settledAt) -> MUST NOT count
          'p_settled_blocked = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"background-task","taskId":"call_2","state":"blocked","kind":"command","label":"old ssh","startedAt":1797530000000,"settledAt":1797530050000}]}})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 11, 101, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_2", "message", p_settled_blocked))',
          // 3. Unverifiable historical task (no settledAt, state=unverifiable) -> MUST NOT count
          'p_unver = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"background-task","taskId":"call_3","state":"unverifiable","kind":"unknown","label":"schedule"}]}})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 12, 102, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_3", "message", p_unver))',
          // 4. Task with earlier running row and newer settled revision -> MUST NOT count
          'p_rev_run = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"background-task","taskId":"call_4","state":"running","kind":"command","label":"build step","startedAt":1797540000000}]}})',
          'p_rev_done = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"background-task","taskId":"call_4","state":"done","kind":"command","label":"build step","startedAt":1797540000000,"settledAt":1797540020000}]}})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 13, 103, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_4:r1", "message", p_rev_run))',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 14, 104, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_4:r2", "message", p_rev_done))',
          // 5. Direct kind='background-task' schema on sidB -> ACTIVE
          'p_direct = json.dumps({"kind":"background-task","taskId":"bg_direct_1","state":"running","label":"bun test --watch","startedAt":1797540800000})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 1, 10, 0, 0, ?, 0, NULL, NULL, ?)", (sid_b, "ep1", "background-task:bg_direct_1", "background-task", p_direct))',
          'db.commit(); db.close()'
        ].join('\n'),
        [sessDbPath, sidA, sidB]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir

      // Direct read-only lookup
      const bgRes = await readBackgroundTasksForSessions([sidA, sidB])
      assert.equal(bgRes.ok, true)
      assert.equal(bgRes.entries.get(sidA)?.activeBgTaskCount, 1)
      assert.deepEqual(bgRes.entries.get(sidA)?.activeBgTaskLabels, ['ssh host "apt-get install wmctrl"'])
      assert.equal(bgRes.entries.get(sidB)?.activeBgTaskCount, 1)
      assert.deepEqual(bgRes.entries.get(sidB)?.activeBgTaskLabels, ['bun test --watch'])

      // End-to-end via adapter: active on first poll, cleared to 0 on next poll after settledAt is written
      const cli = createOrcaCliAdapter({
        runOrcaJson: async (args) => {
          if (args[0] === 'agent' && args[1] === 'list') {
            return {
              ok: true,
              result: {
                agents: [
                  {
                    orcaSessionId: `chat:${sidA}`,
                    kind: 'chat',
                    agent: 'antigravity',
                    state: 'done',
                    worktreeId: 'wt-1',
                    workspace: 'RootBot',
                    repo: 'Bots',
                    paneKey: `structured-agent-session-${sidA}:p`,
                    title: 'Window resize',
                    lastAssistantMessage: 'Running background command...',
                    updatedAt: 1_797_540_832_000
                  }
                ]
              }
            }
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            return { ok: true, result: { worktrees: [] } }
          }
          return { ok: true, result: {} }
        }
      })

      const first = await cli.listSessionsWithMeta!({ track: 'slow' })
      assert.equal(first.partialSnapshot, false)
      assert.equal(first.sessions[0].activeBgTaskCount, 1)
      assert.deepEqual(first.sessions[0].activeBgTaskLabels, ['ssh host "apt-get install wmctrl"'])
      assert.equal(first.facts.rawSessions[0].activeBgTaskCount, 1)
      assert.deepEqual(first.facts.rawSessions[0].activeBgTaskLabels, ['ssh host "apt-get install wmctrl"'])

      // Now settle call_1 in agent-session-domain.db and poll again (even on fast track with unchanged updatedAt!)
      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'sid_a = sys.argv[2]',
          'p_settled = json.dumps({"body":{"kind":"message","role":"system","blocks":[{"type":"background-task","taskId":"call_1","state":"blocked","kind":"command","label":"ssh host \\"apt-get install wmctrl\\"","startedAt":1797540793504,"settledAt":1797540994555}]}})',
          'db.execute("INSERT INTO journal_items VALUES (?, ?, ?, 15, 105, 0, 0, ?, 0, NULL, NULL, ?)", (sid_a, "ep1", "bg:call_1:settled", "message", p_settled))',
          'db.commit(); db.close()'
        ].join('\n'),
        [sessDbPath, sidA]
      )

      const second = await cli.listSessionsWithMeta!({ track: 'fast' })
      assert.equal(second.partialSnapshot, true)
      assert.equal(second.sessions[0].activeBgTaskCount, undefined)
      assert.equal(second.facts.rawSessions[0].activeBgTaskCount, 0)
      assert.deepEqual(second.facts.rawSessions[0].activeBgTaskLabels, [])
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('explicitly tags Fast Track with partialSnapshot: true and Slow Track with partialSnapshot: false', async () => {
    const cliCalls: string[][] = []
    const sid = '99999999-9999-4999-8999-999999999999'
    const cli = createOrcaCliAdapter({
      runOrcaJson: async (args) => {
        cliCalls.push(args)
        if (args[0] === 'agent' && args[1] === 'list') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  orcaSessionId: `chat:${sid}`,
                  kind: 'chat',
                  agent: 'claude',
                  state: 'working',
                  worktreeId: 'wt-main',
                  workspace: 'board-pro',
                  repo: 'board-pro',
                  paneKey: `structured-agent-session-${sid}:p`,
                  title: 'Refactor collector',
                  lastAssistantMessage: '',
                  updatedAt: 1_797_541_000_000
                }
              ]
            }
          }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return {
            ok: true,
            result: {
              worktrees: [
                {
                  worktreeId: 'wt-main',
                  repo: 'board-pro',
                  agents: [
                    {
                      orcaSessionId: sid,
                      paneKey: `structured-agent-session-${sid}:p`,
                      state: 'working',
                      children: [{ state: 'running' }]
                    }
                  ]
                }
              ]
            }
          }
        }
        return { ok: true, result: {} }
      }
    })

    const slowRes = await cli.listSessionsWithMeta!({ track: 'slow' })
    assert.equal(slowRes.partialSnapshot, false)
    assert.equal(slowRes.facts.partialSnapshot, false)
    assert.equal(slowRes.sessions[0].partialSnapshot, false)
    assert.equal(slowRes.facts.rawSessions[0].ownActiveChildCount, 1)
    assert.equal(cli.getLastCollectedWorldFacts!()?.partialSnapshot, false)

    cliCalls.length = 0
    const fastFacts = await cli.collectWorldFacts!({ track: 'fast' })
    assert.equal(fastFacts.partialSnapshot, true)
    assert.equal(cli.getLastCollectedWorldFacts!()?.partialSnapshot, true)
    // Fast track runs only `agent list --json` (no `worktree ps`).
    assert.equal(
      cliCalls.some((c) => c[0] === 'worktree' && c[1] === 'ps'),
      false,
      'fast track must not invoke worktree ps'
    )

    const fastList = (await cli.listSessionsWithMeta({ track: 'fast' })).sessions as EnrichedLiveSession[]
    assert.equal(fastList[0].partialSnapshot, true)
  })

  test('buildCollectedWorldFacts outputs complete RawWorldSnapshot-aligned pure facts without bucketing or suppression', () => {
    const now = 1_797_541_500_000
    const coordSid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const procChildSid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const childOfSid = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2'
    const orchWorkerSid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const botHomeSid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const botTopicSid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const tidyUpSid = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const autoSid = '12121212-1212-4121-8121-121212121212'
    const backfillSid = '34343434-3434-4343-8343-343434343434'

    const sessions: EnrichedLiveSession[] = [
      makeSession(coordSid, {
        workspace: 'repo-main',
        repo: 'repo-main',
        rawState: 'working',
        title: 'Coordinator task',
        prompt: 'Please refactor the collector layer',
        lastAssistantMessage: 'Working on it...',
        stateStartedAt: now - 30_000,
        updatedAt: now - 1_000,
        activeBgTaskCount: 2,
        activeBgTaskLabels: ['bun test', 'tsc --noEmit']
      }),
      makeSession(procChildSid, {
        workspace: 'repo-main',
        repo: 'repo-main',
        rawState: 'working',
        title: 'Process child',
        prompt: 'Subagent task',
        lastAssistantMessage: '',
        stateStartedAt: now - 20_000,
        updatedAt: now - 1_000
      }),
      makeSession(childOfSid, {
        workspace: 'repo-main',
        repo: 'repo-main',
        rawState: 'working',
        title: 'Activity child',
        prompt: 'Activity child task',
        lastAssistantMessage: '',
        stateStartedAt: now - 18_000,
        updatedAt: now - 1_000
      }),
      makeSession(orchWorkerSid, {
        workspace: 'repo-main',
        repo: 'repo-main',
        rawState: 'done',
        title: 'Supervised worker',
        prompt: `Your coordinator's Orca session ID is: orca_session_id:${coordSid}\nYour task ID is: task_w1`,
        lastAssistantMessage: 'Worker finished cleanly.',
        isSupervisedWorker: true,
        isDispatchedWorkerPrompt: true,
        interruption: { kind: 'quota', label: '配额受限', detail: '403 quota' },
        updatedAt: now - 5_000
      }),
      makeSession(botHomeSid, {
        workspace: 'AlphaBot',
        repo: 'Bots',
        isBotChat: true,
        isHomeChat: true,
        botName: 'AlphaBot',
        title: '主聊天',
        prompt: 'Check deployment status',
        lastAssistantMessage: 'Checking with BetaBot.',
        updatedAt: now - 10_000
      }),
      makeSession(botTopicSid, {
        workspace: 'BetaBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'BetaBot',
        title: 'Deploy audit',
        prompt: 'Audit deployment',
        lastAssistantMessage: 'Audit complete.',
        updatedAt: now - 8_000
      }),
      makeSession(tidyUpSid, {
        workspace: 'AlphaBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'AlphaBot',
        title: 'Tidy up memory',
        activityTitle: 'Tidy-up',
        prompt: 'Tidy up old notes',
        lastAssistantMessage: 'NO_REPLY',
        updatedAt: now - 60_000
      }),
      makeSession(autoSid, {
        workspace: 'repo-main',
        repo: 'repo-main',
        rawState: 'done',
        isAutomationRun: true,
        title: 'Nightly cron',
        prompt: 'Run nightly checks',
        lastAssistantMessage: 'All green.',
        updatedAt: now - 15_000
      }),
      makeSession(backfillSid, {
        workspace: 'BetaBot',
        repo: 'Bots',
        rawState: 'done',
        isBotChat: true,
        botName: 'BetaBot',
        isBackfilledBotChat: true,
        paneKey: '',
        title: 'Archived topic',
        lastAssistantMessage: 'Summary ready.',
        updatedAt: now - 3_600_000
      })
    ]

    const worktrees: RawPsWorktree[] = [
      {
        worktreeId: 'wt-main',
        repo: 'repo-main',
        agents: [
          {
            orcaSessionId: coordSid,
            paneKey: `structured-agent-session-${coordSid}:p`,
            state: 'working',
            children: [{ state: 'running' }, { state: 'done' }]
          },
          {
            orcaSessionId: procChildSid,
            paneKey: `structured-agent-session-${procChildSid}:p`,
            parentPaneKey: `structured-agent-session-${coordSid}:p`,
            state: 'working'
          },
          {
            orcaSessionId: childOfSid,
            paneKey: `structured-agent-session-${childOfSid}:p`,
            activity: { childOf: `structured-agent-session-${coordSid}:p` },
            state: 'working'
          }
        ]
      }
    ]

    const workers: RawWorkerRow[] = [
      {
        dispatchId: 'ctx_w1',
        runId: 'run_01',
        workerState: 'running',
        resource: {
          endpointIncarnation: `structured:${orchWorkerSid}`
        }
      }
    ]
    const runs: RawRunRow[] = [
      {
        id: 'run_01',
        coordinator_handle: `orca_session_id:${coordSid}`
      }
    ]
    const inboxMessages: RawInboxMessage[] = []
    const dockDelegations: RawDockDelegation[] = [
      {
        source: botHomeSid,
        target: botTopicSid,
        lastAt: now - 12_000,
        createdAt: now - 12_000,
        messageId: 'msg_cb_99',
        purpose: 'question',
        rootKey: `${botHomeSid}:orca:rk99`,
        depth: 1,
        answersRequest: null,
        hasReply: true,
        repliedAt: now - 9_000,
        endedAt: null
      }
    ]
    const pendingBotAsks: RawPendingBotAsk[] = [
      {
        fromHandle: `orca_session_id:${botHomeSid}`,
        messageId: 'msg_open_wait',
        purpose: 'question',
        msgType: 'question',
        createdAt: now - 5_000,
        outcome: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      },
      {
        fromHandle: `orca_session_id:${botTopicSid}`,
        messageId: 'msg_already_replied',
        purpose: 'question',
        msgType: 'question',
        createdAt: now - 5_000,
        outcome: null,
        hasReplyMessage: true,
        hasAnsweringRequest: false
      }
    ]
    const botItemChatStates: RawBotItemChatState[] = [
      {
        uid: 'item-wait-1',
        number: 101,
        chatId: botTopicSid,
        status: 'waiting',
        title: 'Waiting external'
      }
    ]
    const needsYouItems: NeedsYouItem[] = [
      {
        id: 'item:202',
        uid: 'u-202',
        number: 202,
        botName: 'AlphaBot',
        chatId: botHomeSid,
        title: 'Approve deploy?',
        context: 'Ready to deploy',
        questions: [],
        version: 1,
        updatedAt: now - 4_000
      }
    ]

    const facts = buildCollectedWorldFacts({
      capturedAt: now,
      partialSnapshot: false,
      sessions,
      worktrees,
      workers,
      runs,
      inboxMessages,
      dockDelegations,
      pendingBotAsks,
      botItemChatStates,
      needsYouItems
    })

    assert.equal(facts.capturedAt, now)
    assert.equal(facts.partialSnapshot, false)
    // Zero silent suppression: all 9 sessions (including tidy-up and backfill) are preserved as raw facts.
    assert.equal(facts.rawSessions.length, 9)

    const coordFact = facts.rawSessions.find((s) => s.id === coordSid)!
    assert.equal(coordFact.origin, 'human')
    assert.equal(coordFact.activeBgTaskCount, 2)
    assert.deepEqual(coordFact.activeBgTaskLabels, ['bun test', 'tsc --noEmit'])
    assert.equal(coordFact.ownActiveChildCount, 1)
    assert.equal(coordFact.hadHumanInteraction, true)
    assert.equal(coordFact.turnCompleted, false)
    assert.ok(coordFact.replyHash.length > 0)
    assert.ok(coordFact.normalizedReplyHash.length > 0)
    assert.ok(coordFact.turnFingerprint.length > 0)

    const workerFact = facts.rawSessions.find((s) => s.id === orchWorkerSid)!
    assert.equal(workerFact.origin, 'worker')
    assert.equal(workerFact.isSupervisedWorker, true)
    assert.equal(workerFact.isDispatchedWorkerPrompt, true)
    assert.equal(workerFact.hadHumanInteraction, false)
    assert.equal(workerFact.interruption?.kind, 'quota')
    assert.equal(workerFact.turnCompleted, true)

    const botHomeFact = facts.rawSessions.find((s) => s.id === botHomeSid)!
    assert.equal(botHomeFact.origin, 'bot_home')
    assert.equal(botHomeFact.isBotChat, true)
    assert.equal(botHomeFact.isHomeChat, true)

    const botTopicFact = facts.rawSessions.find((s) => s.id === botTopicSid)!
    assert.equal(botTopicFact.origin, 'bot_topic')
    assert.equal(botTopicFact.isBotChat, true)
    assert.equal(botTopicFact.isHomeChat, false)

    const tidyFact = facts.rawSessions.find((s) => s.id === tidyUpSid)!
    assert.equal(tidyFact.isTidyUp, true)
    assert.equal(tidyFact.replyHash, '')
    assert.equal(tidyFact.normalizedReplyHash, '')

    const autoFact = facts.rawSessions.find((s) => s.id === autoSid)!
    assert.equal(autoFact.origin, 'automation')

    const backfillFact = facts.rawSessions.find((s) => s.id === backfillSid)!
    assert.equal(backfillFact.isBackfilledBotChat, true)

    assert.equal(facts.processEdges.length, 2)
    assert.equal(
      facts.processEdges.find((e) => e.childSessionId === procChildSid)?.source,
      'parent_pane_key'
    )
    assert.equal(
      facts.processEdges.find((e) => e.childSessionId === childOfSid)?.source,
      'activity_child_of'
    )

    assert.equal(facts.orchestrationEdges.length, 1)
    assert.equal(facts.orchestrationEdges[0].parentSessionId, coordSid)
    assert.equal(facts.orchestrationEdges[0].childSessionId, orchWorkerSid)
    assert.equal(facts.orchestrationEdges[0].dispatchId, 'ctx_w1')
    assert.equal(facts.orchestrationEdges[0].active, true)

    assert.equal(facts.crossBotEdges.length, 1)
    assert.deepEqual(facts.crossBotEdges[0], {
      id: 'msg_cb_99',
      sourceSessionId: botHomeSid,
      targetSessionId: botTopicSid,
      purpose: 'question',
      rootKey: `${botHomeSid}:orca:rk99`,
      depth: 1,
      answersRequest: null,
      hasReply: true,
      repliedAt: now - 9_000,
      endedAt: null,
      createdAt: now - 12_000,
      lastAt: now - 12_000
    })

    assert.equal(facts.needsYouItems.length, 1)
    assert.equal(facts.needsYouItems[0].number, 202)
    assert.deepEqual(facts.waitingExternalSessionIds, [botHomeSid, botTopicSid].sort())

    // Pure helper check for background task deduplication
    const summary = summarizeActiveBackgroundTasks([
      {
        itemId: 'bg:2',
        payloadJson: JSON.stringify({
          body: { blocks: [{ type: 'background-task', taskId: 't1', state: 'done', settledAt: now }] }
        })
      },
      {
        itemId: 'bg:1',
        payloadJson: JSON.stringify({
          body: { blocks: [{ type: 'background-task', taskId: 't1', state: 'running', label: 'old rev' }] }
        })
      }
    ])
    assert.equal(summary.activeBgTaskCount, 0)
  })

  test('Item #405: reads live worker_dock_facts + bidirectional worker_dock_delegations from orchestration.db and propagates off-window active handoff workers cleanly', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-dock-facts-405-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      const parentSid = 'aaaaaaaa-1111-4111-8111-111111111111'
      const delegateSid = 'bbbbbbbb-2222-4222-8222-222222222222'
      const workerSid = 'cccccccc-3333-4333-8333-333333333333'
      const endedParentSid = 'dddddddd-4444-4444-8444-444444444444'
      const endedTargetSid = 'eeeeeeee-5555-4555-8555-555555555555'
      const t0 = Date.parse('2026-12-19T16:39:13Z')

      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'cb, sb, wk, ep, et = sys.argv[2:7]',
          't0 = int(sys.argv[7])',
          'db.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, source TEXT, home TEXT NOT NULL, state TEXT NOT NULL, changed_at INTEGER);',
          '  CREATE TABLE worker_terminal_resources (id TEXT PRIMARY KEY, owner_dispatch_id TEXT NOT NULL, pane_key TEXT);',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, ended_at TEXT);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '""")',
          // Active handoff: cb -> sb (answered with status receipt, ended_at = NULL) + sb has 1 ready & 1 succeeded worker
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (cb, sb, t0, "msg_active_ho"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_active_ho", f"{cb}:rk1", "b1", "b2", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-19 16:39:13"))',
          'db.execute("INSERT INTO bot_request_outcomes VALUES (?, ?, ?)", ("msg_active_ho", "answered", None))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_active_ho", f"orca_session_id:{cb}", f"orca_session_id:{sb}", "handoff", 1, None, None, "2026-12-19 16:39:13"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_ack_1", f"orca_session_id:{sb}", f"orca_session_id:{cb}", "status", 1, "msg_active_ho", "msg_active_ho", "2026-12-19 16:42:03"))',
          'db.execute("INSERT INTO worker_dock_facts VALUES (?, ?, ?, ?, ?)", ("ctx_live_1", sb, "home1", "ready", t0 + 141000))',
          'db.execute("INSERT INTO worker_dock_facts VALUES (?, ?, ?, ?, ?)", ("ctx_done_2", sb, "home1", "succeeded", t0 + 202000))',
          'db.execute("INSERT INTO worker_terminal_resources VALUES (?, ?, ?)", ("wtr_1", "ctx_live_1", f"structured-agent-session-{wk}:tab1"))',
          // Ended handoff: ep -> et (ended_at != NULL) + et has active worker
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (ep, et, t0 - 300000, "msg_ended_ho"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_ended_ho", f"{ep}:rk0", "b1", "b2", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-19 14:26:30"))',
          'db.execute("INSERT INTO bot_request_outcomes VALUES (?, ?, ?)", ("msg_ended_ho", "answered", "2026-12-19 14:29:17"))',
          'db.execute("INSERT INTO worker_dock_facts VALUES (?, ?, ?, ?, ?)", ("ctx_live_et", et, "home1", "ready", t0 + 100000))',
          'db.commit(); db.close()'
        ].join('\n'),
        [orchPath, parentSid, delegateSid, workerSid, endedParentSid, endedTargetSid, String(t0)]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      // Probing ONLY parent parentSid MUST still discover activeDockWorkers AND parentSid -> delegateSid handoff!
      const signals = await readOrchestrationCrossBotSignals([parentSid, endedParentSid])
      assert.equal(signals.ok, true)
      assert.equal(
        signals.activeDockWorkers.some((w) => w.dispatchId === 'ctx_live_1' && w.sourceSessionId === delegateSid && w.childSessionId === workerSid),
        true,
        'must collect ready worker_dock_facts with extracted childSessionId'
      )
      assert.equal(
        signals.activeDockWorkers.some((w) => w.dispatchId === 'ctx_done_2'),
        false,
        'terminal succeeded worker_dock_facts must be excluded'
      )
      assert.equal(
        signals.dockDelegations.some((d) => d.messageId === 'msg_active_ho' && d.source === parentSid && d.target === delegateSid),
        true,
        'bidirectional worker_dock_delegations lookup must find outgoing handoff from queried parent'
      )

      // Case A: In-window intermediate Bot (delegateSid present) -> active orchestrationEdge(delegateSid -> worker) + ownActiveChildCount >= 1.
      const inWindowFacts = buildCollectedWorldFacts({
        capturedAt: t0 + 250_000,
        partialSnapshot: false,
        sessions: [
          makeSession(parentSid, { rawState: 'done', workspace: 'AtlasBot' }),
          makeSession(delegateSid, { rawState: 'done', workspace: 'RelayBot', prompt: '──── From: STRUCTWORKER (worker_done) ──── done' }),
          makeSession(workerSid, { rawState: 'working', workspace: 'feat-demo' })
        ],
        dockDelegations: signals.dockDelegations,
        activeDockWorkers: signals.activeDockWorkers
      })
      assert.equal(
        inWindowFacts.orchestrationEdges.some(
          (e) => e.parentSessionId === delegateSid && e.childSessionId === workerSid && e.active
        ),
        true
      )
      assert.equal(inWindowFacts.rawSessions.find((s) => s.id === delegateSid)?.ownActiveChildCount, 1)

      // Case B: Off-window intermediate Bot (delegateSid absent) -> parentSid still inherits active count, while endedParent does NOT!
      const offWindowFacts = buildCollectedWorldFacts({
        capturedAt: t0 + 250_000,
        partialSnapshot: true,
        sessions: [
          makeSession(parentSid, { rawState: 'done', workspace: 'AtlasBot' }),
          makeSession(endedParentSid, { rawState: 'done', workspace: 'AtlasBot' })
        ],
        dockDelegations: signals.dockDelegations,
        activeDockWorkers: signals.activeDockWorkers
      })
      assert.equal(offWindowFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 1)
      assert.equal(offWindowFacts.rawSessions.find((s) => s.id === endedParentSid)?.ownActiveChildCount, 0)
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Regression (Case A / 4300ff4c): stale unanswered open_bot_requests to an already-idle child never pin finished parent in waitingExternalSessionIds, while active multi-hop & grace-window requests still protect parent', () => {
    const now = 1_797_706_250_000
    const parentDoneSid = '4300ff4c-73db-4210-9530-2e78e47df2c5'
    const childIdleSid = '8e85af80-fafe-4151-99dd-a6e30088a737'
    const parentActiveSid = 'aaaaaaaa-1111-4111-8111-111111111111'
    const childMidIdleSid = 'bbbbbbbb-2222-4222-8222-222222222222'
    const grandWorkerSid = 'cccccccc-3333-4333-8333-333333333333'
    const parentGraceSid = 'dddddddd-4444-4444-8444-444444444444'
    const childGraceSid = 'eeeeeeee-5555-4555-8555-555555555555'
    const parentRemoteSid = 'ffffffff-6666-4666-8666-666666666666'

    const sessions: EnrichedLiveSession[] = [
      // Finished parent (including NO_REPLY silent end) whose earlier stacked handoff stayed in open_bot_requests
      makeSession(parentDoneSid, {
        workspace: 'CoordBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'CoordBot',
        rawState: 'done',
        lastAssistantMessage: 'NO_REPLY',
        updatedAt: now - 33_000
      }),
      makeSession(childIdleSid, {
        workspace: 'WorkerBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'WorkerBot',
        rawState: 'done',
        lastAssistantMessage: 'All merged and deployed.',
        updatedAt: now - 194_000
      }),
      // Positive protection: parent -> idle intermediate Bot -> STILL RUNNING grandchild worker
      makeSession(parentActiveSid, {
        workspace: 'CoordBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'CoordBot',
        rawState: 'done',
        updatedAt: now - 120_000
      }),
      makeSession(childMidIdleSid, {
        workspace: 'WorkerBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'WorkerBot',
        rawState: 'done',
        updatedAt: now - 110_000
      }),
      makeSession(grandWorkerSid, {
        workspace: 'app-repo',
        repo: 'app-repo',
        rawState: 'working',
        isSupervisedWorker: true,
        updatedAt: now - 2_000
      }),
      // Positive protection: brand-new handoff (10s old) before target wakes up
      makeSession(parentGraceSid, {
        workspace: 'CoordBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'CoordBot',
        rawState: 'done',
        updatedAt: now - 10_000
      }),
      makeSession(childGraceSid, {
        workspace: 'WorkerBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'WorkerBot',
        rawState: 'done',
        updatedAt: now - 90_000 // older than the ask -> has not woken up yet
      }),
      // Positive protection: remote / off-window target not in sessionById
      makeSession(parentRemoteSid, {
        workspace: 'CoordBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'CoordBot',
        rawState: 'done',
        updatedAt: now - 120_000
      })
    ]

    const dockDelegations: RawDockDelegation[] = [
      // Later handoff on the same (parentDone -> childIdle) pair was answered & settled
      {
        source: parentDoneSid,
        target: childIdleSid,
        lastAt: now - 2_940_000,
        createdAt: now - 2_940_000,
        messageId: 'msg_104bb4264c47',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: 'answered',
        isOpenRequest: false,
        answersRequest: null,
        endedAt: now - 2_386_000,
        rootKey: `${parentDoneSid}:orca:rk2`,
        depth: 1,
        hasReply: true,
        repliedAt: now - 200_000
      },
      {
        source: parentDoneSid,
        target: childIdleSid,
        lastAt: now - 2_994_000,
        createdAt: now - 2_994_000,
        messageId: 'msg_ac7ccc1d0551',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: null,
        isOpenRequest: true,
        answersRequest: null,
        endedAt: null,
        rootKey: `${parentDoneSid}:orca:rk1`,
        depth: 1,
        hasReply: false,
        repliedAt: null
      },
      {
        source: parentActiveSid,
        target: childMidIdleSid,
        lastAt: now - 150_000,
        createdAt: now - 150_000,
        messageId: 'msg_active_multihop',
        msgType: 'handoff',
        purpose: 'handoff',
        outcome: null,
        isOpenRequest: true,
        answersRequest: null,
        endedAt: null,
        rootKey: `${parentActiveSid}:orca:rk_act`,
        depth: 1,
        hasReply: false,
        repliedAt: null
      }
    ]

    const pendingBotAsks: RawPendingBotAsk[] = [
      // Stale orphaned open_bot_request whose target is completely idle & superseded
      {
        fromHandle: `orca_session_id:${parentDoneSid}`,
        messageId: 'msg_ac7ccc1d0551',
        fromBotId: 'botA',
        toBotId: 'botB',
        purpose: 'handoff',
        msgType: 'handoff',
        toHandle: `orca_session_id:${childIdleSid}`,
        createdAt: now - 2_994_000,
        outcome: null,
        read: 1,
        answersRequest: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      },
      // Active multi-hop target (childMidIdle supervises running grandWorker)
      {
        fromHandle: `orca_session_id:${parentActiveSid}`,
        messageId: 'msg_active_multihop',
        fromBotId: 'botA',
        toBotId: 'botB',
        purpose: 'handoff',
        msgType: 'handoff',
        toHandle: `orca_session_id:${childMidIdleSid}`,
        createdAt: now - 150_000,
        outcome: null,
        read: 1,
        answersRequest: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      },
      // Fresh ask still inside launch grace window before target wakes
      {
        fromHandle: `orca_session_id:${parentGraceSid}`,
        messageId: 'msg_fresh_grace',
        fromBotId: 'botA',
        toBotId: 'botB',
        purpose: 'handoff',
        msgType: 'handoff',
        toHandle: `orca_session_id:${childGraceSid}`,
        createdAt: now - 10_000,
        outcome: null,
        read: 0,
        answersRequest: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      },
      // Off-window remote target not present in local sessionById
      {
        fromHandle: `orca_session_id:${parentRemoteSid}`,
        messageId: 'msg_remote_wait',
        fromBotId: 'botA',
        toBotId: 'botRemote',
        purpose: 'question',
        msgType: 'question',
        toHandle: 'orca_session_id:99999999-9999-4999-8999-999999999999',
        createdAt: now - 120_000,
        outcome: null,
        read: 0,
        answersRequest: null,
        hasReplyMessage: false,
        hasAnsweringRequest: false
      }
    ]

    const facts = buildCollectedWorldFacts({
      capturedAt: now,
      partialSnapshot: false,
      sessions,
      dockDelegations,
      pendingBotAsks,
      activeDockWorkers: [
        {
          dispatchId: 'ctx_grand_live',
          sourceSessionId: childMidIdleSid,
          childSessionId: grandWorkerSid,
          state: 'ready',
          changedAt: now - 10_000
        }
      ],
      botItemChatStates: [],
      needsYouItems: []
    })

    assert.equal(
      facts.waitingExternalSessionIds.includes(parentDoneSid),
      false,
      'finished parent with only stale open_bot_requests to an idle child must NOT be marked waitingExternal'
    )
    assert.equal(
      facts.waitingExternalSessionIds.includes(parentActiveSid),
      true,
      'parent whose handoff target still supervises an active grandchild worker MUST remain protected'
    )
    assert.equal(
      facts.waitingExternalSessionIds.includes(parentGraceSid),
      true,
      'brand-new ask within grace window before target wakes MUST remain waitingExternal'
    )
    assert.equal(
      facts.waitingExternalSessionIds.includes(parentRemoteSid),
      true,
      'ask to an off-window/remote target MUST remain waitingExternal'
    )
  })

  test('reads immutable dispatch_contexts.created_at + for_message_id and prevents pre-existing off-window Home Chat workers from contaminating caller ownActiveChildCount', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-dc-for-msg-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const orchPath = path.join(tmpDir, 'orchestration.db')
      const chaoSid = '8d5c28ee-ac11-48aa-b225-c0b725dee661'
      const workerHomeSid = '0009d7e6-972d-4454-aa8f-c0df55c9d41a'
      const oldSdkWorkerSid = 'f0c15ed6-df9e-4ee8-9b0e-b6db58665e02'
      const newCausalWorkerSid = 'b4b991c8-88dd-4182-b868-4251df220cb2'
      const tHandoff = Date.parse('2026-12-20T14:11:33Z')
      const tOldWorker = Date.parse('2026-12-20T14:01:03Z')
      const tNewWorker = Date.parse('2026-12-20T14:12:38Z')

      await runPython(
        [
          'import json, sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'chao, soy, old_w, new_w = sys.argv[2:6]',
          't_ho, t_now = int(sys.argv[6]), int(sys.argv[7])',
          'db.executescript("""',
          '  CREATE TABLE worker_dock_delegations (source TEXT NOT NULL, target TEXT NOT NULL, last_at INTEGER NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(source, target));',
          '  CREATE TABLE worker_dock_facts (dispatch_id TEXT PRIMARY KEY, source TEXT, home TEXT NOT NULL, state TEXT NOT NULL, changed_at INTEGER);',
          '  CREATE TABLE worker_terminal_resources (id TEXT PRIMARY KEY, owner_dispatch_id TEXT NOT NULL, pane_key TEXT);',
          '  CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, created_at TEXT, dispatched_at TEXT, for_message_id TEXT);',
          '  CREATE TABLE bot_requests (message_id TEXT PRIMARY KEY, root_key TEXT NOT NULL, from_bot_id TEXT, to_bot_id TEXT NOT NULL, purpose TEXT NOT NULL, depth INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL);',
          '  CREATE TABLE bot_request_outcomes (message_id TEXT PRIMARY KEY, outcome TEXT NOT NULL, ended_at TEXT);',
          '  CREATE TABLE messages (id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL, type TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, thread_id TEXT, reply_to TEXT, created_at TEXT NOT NULL);',
          '""")',
          'db.execute("INSERT INTO worker_dock_delegations VALUES (?, ?, ?, ?)", (chao, soy, t_ho, "msg_7e372973f3d7"))',
          'db.execute("INSERT INTO bot_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_7e372973f3d7", f"{chao}:rk1", "b1", "b2", "handoff", 1, json.dumps({"purpose":"handoff"}), "2026-12-20 14:11:33"))',
          'db.execute("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("msg_7e372973f3d7", f"orca_session_id:{chao}", f"orca_session_id:{soy}", "handoff", 1, None, None, "2026-12-20 14:11:33"))',
          // Old SDK worker started 10m BEFORE handoff (changed_at refreshed later to simulate mid-run status change!)
          'db.execute("INSERT INTO worker_dock_facts VALUES (?, ?, ?, ?, ?)", ("ctx_old_sdk", soy, "home1", "ready", t_now - 1000))',
          'db.execute("INSERT INTO worker_terminal_resources VALUES (?, ?, ?)", ("wtr_old", "ctx_old_sdk", f"structured-agent-session-{old_w}:tab1"))',
          'db.execute("INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?)", ("ctx_old_sdk", "2026-12-20 14:01:03", "2026-12-20 14:01:03", None))',
          // New worker explicitly stamped with for_message_id = msg_7e372973f3d7
          'db.execute("INSERT INTO worker_dock_facts VALUES (?, ?, ?, ?, ?)", ("ctx_new_454", soy, "home1", "ready", t_now))',
          'db.execute("INSERT INTO worker_terminal_resources VALUES (?, ?, ?)", ("wtr_new", "ctx_new_454", f"structured-agent-session-{new_w}:tab2"))',
          'db.execute("INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?)", ("ctx_new_454", "2026-12-20 14:12:38", "2026-12-20 14:12:38", "msg_7e372973f3d7"))',
          'db.commit(); db.close()'
        ].join('\n'),
        [orchPath, chaoSid, workerHomeSid, oldSdkWorkerSid, newCausalWorkerSid, String(tHandoff), String(tNewWorker + 10_000)]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const signals = await readOrchestrationCrossBotSignals([chaoSid])
      assert.equal(signals.ok, true)

      const oldDock = signals.activeDockWorkers.find((w) => w.dispatchId === 'ctx_old_sdk')
      const newDock = signals.activeDockWorkers.find((w) => w.dispatchId === 'ctx_new_454')
      assert.ok(oldDock)
      assert.ok(newDock)
      assert.equal(oldDock.dispatchedAt, tOldWorker, 'must read immutable dispatch_contexts.created_at even when changed_at refreshed')
      assert.equal(oldDock.forMessageId, undefined)
      assert.equal(newDock.dispatchedAt, tNewWorker)
      assert.equal(newDock.forMessageId, 'msg_7e372973f3d7')

      // In-window buildCollectedWorldFacts: orchestrationEdges carry true dispatchedAt & forMessageId
      const inWindowFacts = buildCollectedWorldFacts({
        capturedAt: tNewWorker + 10_000,
        partialSnapshot: false,
        sessions: [
          makeSession(chaoSid, { rawState: 'working', workspace: '协调助手', isBotChat: true, isHomeChat: true }),
          makeSession(workerHomeSid, { rawState: 'working', workspace: '执行助手', isBotChat: true, isHomeChat: true }),
          makeSession(oldSdkWorkerSid, { rawState: 'working', workspace: 'sdk0117-auv', updatedAt: tNewWorker + 9_000 }),
          makeSession(newCausalWorkerSid, { rawState: 'working', workspace: 'fix-relay-badge-stale', updatedAt: tNewWorker + 9_000 })
        ],
        dockDelegations: signals.dockDelegations,
        activeDockWorkers: signals.activeDockWorkers
      })
      const oldEdge = inWindowFacts.orchestrationEdges.find((e) => e.childSessionId === oldSdkWorkerSid)
      const newEdge = inWindowFacts.orchestrationEdges.find((e) => e.childSessionId === newCausalWorkerSid)
      assert.equal(oldEdge?.createdAt, tOldWorker)
      assert.equal(oldEdge?.forMessageId, undefined)
      assert.equal(newEdge?.createdAt, tNewWorker)
      assert.equal(newEdge?.forMessageId, 'msg_7e372973f3d7')

      // Off-window WorkerBot Home Chat: ONLY the forMessageId-matched new worker propagates to CoordBot (count = 1, NOT 2)!
      const offWindowFacts = buildCollectedWorldFacts({
        capturedAt: tNewWorker + 10_000,
        partialSnapshot: true,
        sessions: [makeSession(chaoSid, { rawState: 'done', workspace: '协调助手', isBotChat: true, isHomeChat: true })],
        dockDelegations: signals.dockDelegations,
        activeDockWorkers: signals.activeDockWorkers
      })
      assert.equal(
        offWindowFacts.rawSessions.find((s) => s.id === chaoSid)?.ownActiveChildCount,
        1,
        'pre-existing off-window worker predating handoff must NOT inflate caller ownActiveChildCount'
      )

      // When ONLY the pre-existing old worker exists off-window, CoordBot ownActiveChildCount MUST be 0!
      const offWindowOldOnly = buildCollectedWorldFacts({
        capturedAt: tNewWorker + 10_000,
        partialSnapshot: true,
        sessions: [makeSession(chaoSid, { rawState: 'done', workspace: '协调助手', isBotChat: true, isHomeChat: true })],
        dockDelegations: signals.dockDelegations,
        activeDockWorkers: [oldDock]
      })
      assert.equal(offWindowOldOnly.rawSessions.find((s) => s.id === chaoSid)?.ownActiveChildCount, 0)
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('readBotItemChatStates collects active working (In progress) Bot items & latest done closed_at timestamps, propagating into CollectedWorldFacts while preserving stale-ask guard when idle', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-bot-items-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const itemsPath = path.join(tmpDir, 'bot-items.sqlite')
      const parentSid = '4fc68db8-a672-4c86-9ae8-a60c7572f41c'
      const childWorkingSid = '4b04cd61-04a0-499b-bcac-3e104ad9ac50'
      const childDoneSid = '1b2a03f3-9711-41c5-9e38-064d3c47c3f1'
      const tClosedMs = 1_797_794_289_633
      const tNow = tClosedMs + 60_000

      await runPython(
        [
          'import sqlite3, sys',
          'db = sqlite3.connect(sys.argv[1])',
          'child_w, child_d, t_closed = sys.argv[2], sys.argv[3], int(sys.argv[4])',
          'db.executescript("""',
          '  CREATE TABLE items (uid TEXT PRIMARY KEY, number INTEGER, owner_bot_id TEXT, chat_id TEXT, status TEXT, title TEXT, updated_at INTEGER, last_activity_at INTEGER, closed_at INTEGER);',
          '""")',
          'db.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-w", 467, "bot-soy", child_w, "working", "Active In-progress task", t_closed + 50000, t_closed + 50000, None))',
          'db.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-d", 464, "bot-soy", child_d, "done", "Completed task", t_closed, t_closed, t_closed))',
          'db.commit(); db.close()'
        ].join('\n'),
        [itemsPath, childWorkingSid, childDoneSid, String(tClosedMs)]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const res = await readBotItemChatStates()
      assert.equal(res.ok, true)
      assert.equal(res.rows.some((r) => r.chatId === childWorkingSid && r.status === 'working'), true, 'must collect status=working items')
      assert.equal(res.latestClosedAtByChatId?.[childDoneSid], tClosedMs, 'must collect latest done closed_at per chat_id')

      // In-window child with active `working` item + done child with `latestClosedItemAt`
      const facts = buildCollectedWorldFacts({
        capturedAt: tNow,
        partialSnapshot: false,
        sessions: [
          makeSession(parentSid, { rawState: 'done', workspace: '协调助手', isBotChat: true }),
          makeSession(childWorkingSid, { rawState: 'done', workspace: '🤖执行助手', isBotChat: true }),
          makeSession(childDoneSid, { rawState: 'done', workspace: '🤖执行助手', isBotChat: true, updatedAt: tClosedMs + 5_000 })
        ],
        botItemChatStates: res.rows,
        botItemClosedAtByChatId: res.latestClosedAtByChatId,
        dockDelegations: [
          {
            source: parentSid,
            target: childWorkingSid,
            lastAt: tClosedMs + 40_000,
            messageId: 'msg_active_work',
            purpose: 'handoff',
            hasReply: false,
            endedAt: null,
            createdAt: tClosedMs + 40_000
          }
        ],
        pendingBotAsks: [
          {
            fromHandle: `orca_session_id:${parentSid}`,
            toHandle: `orca_session_id:${childDoneSid}`,
            messageId: 'msg_stale_old',
            purpose: 'handoff',
            createdAt: tClosedMs - 120_000,
            outcome: null,
            hasReplyMessage: false,
            hasAnsweringRequest: false
          }
        ]
      })

      assert.equal(facts.rawSessions.find((s) => s.id === childWorkingSid)?.activeWorkingItemCount, 1)
      assert.equal(facts.rawSessions.find((s) => s.id === childDoneSid)?.latestClosedItemAt, tClosedMs)
      // Stale open ask pointing to completely idle `childDoneSid` (0 working items, done) MUST STILL be suppressed!
      assert.equal(facts.waitingExternalSessionIds.includes(parentSid), false, 'isStalePendingBotAskToIdleTarget must still suppress orphan ask to idle target')
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('CoordBot #442 incident regression: orphan automation wait & human-superseded linkless wait are dropped while active automation / dispatch / PR / working items stay protected', async () => {
    const tmpDir = mkdtempSync(path.join(tmpdir(), 'board-pro-waiting-guard-'))
    const prevUserData = process.env.ORCA_USER_DATA_PATH
    try {
      const itemsPath = path.join(tmpDir, 'bot-items.sqlite')
      const profileDir = path.join(tmpDir, 'profiles', 'local-default')
      mkdirSync(profileDir, { recursive: true })
      const profileDbPath = path.join(profileDir, 'profile-state.db')
      writeFileSync(
        path.join(tmpDir, 'orca-profile-index.json'),
        JSON.stringify({ schemaVersion: 1, activeProfileId: 'local-default' })
      )

      const tItem = 1_797_766_945_620 // 2026-12-20 19:42:25
      const tHumanReply = 1_797_923_090_956 // 2026-12-22 15:04:50 (+43.5h)
      const tNow = tHumanReply + 11 * 3600_000

      const sidOrphanAuto = '1a47d8ab-3b2c-43f8-9bda-d0dadb95f187'
      const sidActiveAuto = '2b47d8ab-3b2c-43f8-9bda-d0dadb95f188'
      const sidSupersededLinkless = '3c47d8ab-3b2c-43f8-9bda-d0dadb95f189'
      const sidFreshLinkless = '4d47d8ab-3b2c-43f8-9bda-d0dadb95f190'
      const sidDispatchWait = '5e47d8ab-3b2c-43f8-9bda-d0dadb95f191'
      const sidPrWait = '6f47d8ab-3b2c-43f8-9bda-d0dadb95f192'
      const sidWorkingItem = '7a47d8ab-3b2c-43f8-9bda-d0dadb95f193'

      await runPython(
        [
          'import json, sqlite3, sys',
          'items_db, profile_db, t_item = sys.argv[1], sys.argv[2], int(sys.argv[3])',
          's_orphan, s_active, s_super, s_fresh, s_disp, s_pr, s_work = sys.argv[4:11]',
          'con = sqlite3.connect(items_db)',
          'con.executescript("""',
          '  CREATE TABLE items (uid TEXT PRIMARY KEY, number INTEGER, owner_bot_id TEXT, chat_id TEXT, status TEXT, title TEXT, updated_at INTEGER, last_activity_at INTEGER, closed_at INTEGER);',
          '  CREATE TABLE active_item_links (kind TEXT, ref TEXT, item_uid TEXT);',
          '""")',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-442", 442, "bot-coordbot", s_orphan, "waiting", "跟进 QQG 客服回复（工单 #7663123）", t_item, t_item, None))',
          'con.execute("INSERT INTO active_item_links VALUES (?, ?, ?)", ("automation", "45b4fed7-5e42-49dd-b35d-270deb122d8c", "uid-442"))',
          'con.execute("INSERT INTO active_item_links VALUES (?, ?, ?)", ("automation", "788ff6ac-d9e5-44c1-83bb-a85ddca63c84", "uid-442"))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-live-auto", 443, "bot-growth", s_active, "waiting", "T+7 复验", t_item, t_item, None))',
          'con.execute("INSERT INTO active_item_links VALUES (?, ?, ?)", ("automation", "auto-live-enabled", "uid-live-auto"))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-super", 444, "bot-coordbot", s_super, "waiting", "无 link 但已被新人类对话覆盖", t_item, t_item, None))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-fresh", 445, "bot-coordbot", s_fresh, "waiting", "刚挂起的无 link 等待", t_item, t_item, None))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-disp", 446, "bot-soy", s_disp, "waiting", "等待 Worker 完工", t_item, t_item, None))',
          'con.execute("INSERT INTO active_item_links VALUES (?, ?, ?)", ("dispatch", "ctx_live_dispatch_1", "uid-disp"))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-pr", 447, "bot-soy", s_pr, "waiting", "等待 PR 合并", t_item, t_item, None))',
          'con.execute("INSERT INTO active_item_links VALUES (?, ?, ?)", ("pr", "owner/repo#99", "uid-pr"))',
          'con.execute("INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", ("uid-work", 530, "bot-soy", s_work, "working", "进行中的跨 Bot Item", t_item, t_item, None))',
          'con.commit(); con.close()',
          'pcon = sqlite3.connect(profile_db)',
          'pcon.executescript("CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT);")',
          'autos = [{"id": "auto-live-enabled", "name": "T+7", "enabled": True}, {"id": "auto-disabled", "name": "Off", "enabled": False}]',
          'pcon.execute("INSERT INTO profile_state_documents VALUES (?, ?)", ("automations", json.dumps(autos)))',
          'pcon.commit(); pcon.close()'
        ].join('\n'),
        [
          itemsPath,
          profileDbPath,
          String(tItem),
          sidOrphanAuto,
          sidActiveAuto,
          sidSupersededLinkless,
          sidFreshLinkless,
          sidDispatchWait,
          sidPrWait,
          sidWorkingItem
        ]
      )

      process.env.ORCA_USER_DATA_PATH = tmpDir
      const autoRes = await readEnabledAutomationIds()
      assert.equal(autoRes.ok, true)
      assert.deepEqual(autoRes.ids, ['auto-live-enabled'])

      const res = await readBotItemChatStates()
      assert.equal(res.ok, true)
      const row442 = res.rows.find((r) => r.uid === 'uid-442')
      assert.ok(row442)
      assert.deepEqual(
        [...(row442.activeAutomationIds ?? [])].sort(),
        ['45b4fed7-5e42-49dd-b35d-270deb122d8c', '788ff6ac-d9e5-44c1-83bb-a85ddca63c84']
      )
      assert.deepEqual(res.enabledAutomationIds, ['auto-live-enabled'])

      const sessions: EnrichedLiveSession[] = [
        makeSession(sidOrphanAuto, {
          rawState: 'done',
          isBotChat: true,
          botName: '协调助手',
          prompt: '还是没通吗',
          lastAssistantMessage: '是的，依然彻底不通。另外提醒：之前那条每小时自动巡检任务目前已经不在自动化列表里了。接下来你想怎么处理？',
          updatedAt: tHumanReply
        }),
        makeSession(sidActiveAuto, {
          rawState: 'done',
          isBotChat: true,
          botName: '分析助手',
          prompt: '再看一眼',
          lastAssistantMessage: '自动化还在正常排程中。',
          updatedAt: tHumanReply
        }),
        makeSession(sidSupersededLinkless, {
          rawState: 'done',
          isBotChat: true,
          botName: '协调助手',
          prompt: '最新怎么样了',
          lastAssistantMessage: '已核实无后续进程，请问是否结束？',
          updatedAt: tHumanReply
        }),
        makeSession(sidFreshLinkless, {
          rawState: 'done',
          isBotChat: true,
          botName: '协调助手',
          prompt: '帮我跟进这个外部工单',
          lastAssistantMessage: '已提交，正在等待外部回复。',
          updatedAt: tItem + 5_000
        }),
        makeSession(sidDispatchWait, {
          rawState: 'done',
          isBotChat: true,
          botName: '🤖执行助手',
          prompt: '执行任务',
          lastAssistantMessage: '已派发 Worker。',
          updatedAt: tHumanReply
        }),
        makeSession(sidPrWait, {
          rawState: 'done',
          isBotChat: true,
          botName: '🤖执行助手',
          prompt: '发 PR',
          lastAssistantMessage: '已提 PR 等待 CI。',
          updatedAt: tHumanReply
        }),
        makeSession(sidWorkingItem, {
          rawState: 'done',
          isBotChat: true,
          botName: '🤖执行助手',
          prompt: '推进迭代',
          lastAssistantMessage: '阶段一完成，继续阶段二。',
          updatedAt: tHumanReply
        })
      ]

      // 1. Primary path: buildCollectedWorldFacts
      const facts = buildCollectedWorldFacts({
        capturedAt: tNow,
        partialSnapshot: false,
        sessions,
        workers: [{ dispatchId: 'ctx_live_dispatch_1', state: 'running' }],
        botItemChatStates: res.rows,
        enabledAutomationIds: res.enabledAutomationIds
      })

      assert.equal(facts.waitingExternalSessionIds.includes(sidOrphanAuto), false, 'Rule A: orphan deleted automation wait must NOT lock session in waiting_external')
      assert.equal(facts.waitingExternalSessionIds.includes(sidSupersededLinkless), false, 'Rule B: linkless waiting item superseded by newer settled human turn must drop out of waiting_external')
      assert.equal(facts.waitingExternalSessionIds.includes(sidActiveAuto), true, 'valid enabled automation wait MUST stay in waiting_external')
      assert.equal(facts.waitingExternalSessionIds.includes(sidFreshLinkless), true, 'fresh linkless waiting item without newer human turn MUST stay conservatively in waiting_external')
      assert.equal(facts.waitingExternalSessionIds.includes(sidDispatchWait), true, 'active dispatch-linked waiting item MUST stay in waiting_external')
      assert.equal(facts.waitingExternalSessionIds.includes(sidPrWait), true, 'PR-linked waiting item MUST stay in waiting_external')
      assert.equal(facts.rawSessions.find((s) => s.id === sidWorkingItem)?.activeWorkingItemCount, 1, 'v0.10.18 active working (In progress) Bot item MUST remain untouched')

      // 2. Legacy compatibility path: applyWorktreeHierarchy must match identically
      const enriched = applyWorktreeHierarchy(
        sessions,
        [],
        [],
        tNow,
        [{ dispatchId: 'ctx_live_dispatch_1', state: 'running' }],
        [],
        new Map(),
        new Map(),
        new Map(),
        new Map(),
        [],
        true,
        [],
        res.rows,
        res.enabledAutomationIds
      )
      const byId = new Map(enriched.map((s) => [s.id, s]))
      assert.equal(Boolean(byId.get(sidOrphanAuto)?.waitingForExternal), false)
      assert.equal(Boolean(byId.get(sidSupersededLinkless)?.waitingForExternal), false)
      assert.equal(byId.get(sidActiveAuto)?.waitingForExternal, true)
      assert.equal(byId.get(sidFreshLinkless)?.waitingForExternal, true)
      assert.equal(byId.get(sidDispatchWait)?.waitingForExternal, true)
      assert.equal(byId.get(sidPrWait)?.waitingForExternal, true)

      // 3. Conservative fail-safe when profile-state.db is unavailable (enabledAutomationIds === null)
      assert.equal(
        isLiveWaitingBotItem(row442, { enabledAutomationIds: null }),
        true,
        'when profile-state.db is unreadable, automation-linked waiting items fail-safe to live'
      )
    } finally {
      if (prevUserData === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = prevUserData
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('summarizeActiveBackgroundTasks exposes structured activeBgTasks with startedAt and clears immediately when settled', () => {
    const startedMs = 1_797_900_000_000
    const running = summarizeActiveBackgroundTasks([
      {
        itemId: 'bg-1',
        kind: 'background-task',
        payloadJson: JSON.stringify({
          type: 'background-task',
          taskId: 'cmd-1',
          kind: 'command',
          state: 'working',
          label: 'bun test --watch',
          startedAt: startedMs
        })
      },
      {
        itemId: 'bg-2',
        kind: 'background-task',
        payloadJson: JSON.stringify({
          type: 'background-task',
          taskId: 'cmd-2',
          kind: 'command',
          state: 'working',
          label: 'npm run dev',
          startedAt: startedMs + 5_000
        })
      }
    ])
    assert.equal(running.activeBgTaskCount, 2)
    assert.deepEqual(running.activeBgTaskLabels, ['bun test --watch', 'npm run dev'])
    assert.deepEqual(running.activeBgTasks, [
      { label: 'bun test --watch', startedAt: startedMs, kind: 'command' },
      { label: 'npm run dev', startedAt: startedMs + 5_000, kind: 'command' }
    ])

    // Newer settled revision for cmd-1 and cmd-2 clears activeBgTasks completely
    const settled = summarizeActiveBackgroundTasks([
      {
        itemId: 'bg-1-done',
        kind: 'background-task',
        payloadJson: JSON.stringify({
          type: 'background-task',
          taskId: 'cmd-1',
          kind: 'command',
          state: 'done',
          label: 'bun test --watch',
          startedAt: startedMs,
          settledAt: startedMs + 30_000
        })
      },
      {
        itemId: 'bg-2-done',
        kind: 'background-task',
        payloadJson: JSON.stringify({
          type: 'background-task',
          taskId: 'cmd-2',
          kind: 'command',
          state: 'completed',
          label: 'npm run dev',
          startedAt: startedMs + 5_000,
          settledAt: startedMs + 40_000
        })
      },
      {
        itemId: 'bg-1',
        kind: 'background-task',
        payloadJson: JSON.stringify({
          type: 'background-task',
          taskId: 'cmd-1',
          kind: 'command',
          state: 'working',
          label: 'bun test --watch',
          startedAt: startedMs
        })
      }
    ])
    assert.equal(settled.activeBgTaskCount, 0)
    assert.deepEqual(settled.activeBgTaskLabels, [])
    assert.deepEqual(settled.activeBgTasks, [])
  })

  test('idle paused worker (open dispatch + worker_dock_facts.state=ready + activity=idle) does NOT lock parent in Working, while active/bg-task/grace-window/grandchild/cross-Bot cases stay Working', () => {
    const tNow = 1_798_000_000_000
    const tOldDispatch = tNow - 3 * 60 * 60 * 1000 // 3 hours ago (well past 45s grace)
    const tFreshDispatch = tNow - 10_000 // 10s ago (inside 45s grace)

    const parentSid = '11111111-1111-4111-8111-111111111111'
    const workerSid = '22222222-2222-4222-8222-222222222222'
    const grandWorkerSid = '33333333-3333-4333-8333-333333333333'

    const makeIdleWorkerRow = (overrides: Partial<RawWorkerRow> = {}): RawWorkerRow => ({
      runId: 'run_idle_1',
      dispatchId: 'ctx_idle_1',
      state: 'ready',
      workerState: 'ready',
      dispatchStatus: 'dispatched',
      resource: { endpointIncarnation: `structured:${workerSid}` },
      projection: {
        stage: { dispatch: 'dispatched', worker: 'ready', activity: 'idle' },
        outcome: 'in_progress',
        liveness: { verdict: 'live' }
      },
      ...overrides
    })

    // 1. Regression: open dispatch + state='ready' + activity='idle' + child done (no bg tasks) -> NOT active
    const idleFacts = buildCollectedWorldFacts({
      capturedAt: tNow,
      partialSnapshot: false,
      sessions: [
        makeSession(parentSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 }),
        makeSession(workerSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 })
      ],
      runs: [{ id: 'run_idle_1', coordinator_handle: `orca_session_id:${parentSid}` }],
      workers: [makeIdleWorkerRow()],
      activeDockWorkers: [
        {
          dispatchId: 'ctx_idle_1',
          sourceSessionId: parentSid,
          childSessionId: workerSid,
          state: 'ready',
          changedAt: tOldDispatch + 60_000,
          dispatchedAt: tOldDispatch
        }
      ]
    })
    assert.equal(idleFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 0)
    const staticEdge = idleFacts.orchestrationEdges.find(
      (e) => e.parentSessionId === parentSid && e.childSessionId === workerSid
    )
    assert.ok(staticEdge, 'static parent-child orchestration edge must still be preserved for hierarchy/batch-relay')
    assert.equal(staticEdge?.active, false, 'idle worker edge must be marked active: false')

    // 2. Positive control A: same state='ready', but activity='working' -> stays active
    const workingFacts = buildCollectedWorldFacts({
      capturedAt: tNow,
      partialSnapshot: false,
      sessions: [
        makeSession(parentSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 }),
        makeSession(workerSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 })
      ],
      runs: [{ id: 'run_idle_1', coordinator_handle: `orca_session_id:${parentSid}` }],
      workers: [
        makeIdleWorkerRow({
          projection: {
            stage: { dispatch: 'dispatched', worker: 'ready', activity: 'working' },
            outcome: 'in_progress',
            liveness: { verdict: 'live' }
          }
        })
      ],
      activeDockWorkers: [
        {
          dispatchId: 'ctx_idle_1',
          sourceSessionId: parentSid,
          childSessionId: workerSid,
          state: 'ready',
          changedAt: tOldDispatch + 60_000,
          dispatchedAt: tOldDispatch
        }
      ]
    })
    assert.equal(workingFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 1)
    assert.equal(
      workingFacts.orchestrationEdges.some(
        (e) => e.parentSessionId === parentSid && e.childSessionId === workerSid && e.active
      ),
      true
    )

    // 3. Positive control B: activity='idle' but child has a running background command -> stays active
    const bgTaskFacts = buildCollectedWorldFacts({
      capturedAt: tNow,
      partialSnapshot: false,
      sessions: [
        makeSession(parentSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 }),
        makeSession(workerSid, {
          rawState: 'done',
          updatedAt: tOldDispatch + 60_000,
          activeBgTaskCount: 1,
          activeBgTaskLabels: ['bun test --watch']
        })
      ],
      runs: [{ id: 'run_idle_1', coordinator_handle: `orca_session_id:${parentSid}` }],
      workers: [makeIdleWorkerRow()],
      activeDockWorkers: [
        {
          dispatchId: 'ctx_idle_1',
          sourceSessionId: parentSid,
          childSessionId: workerSid,
          state: 'ready',
          changedAt: tOldDispatch + 60_000,
          dispatchedAt: tOldDispatch
        }
      ]
    })
    assert.equal(bgTaskFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 1)
    assert.equal(
      bgTaskFacts.orchestrationEdges.some(
        (e) => e.parentSessionId === parentSid && e.childSessionId === workerSid && e.active
      ),
      true
    )

    // 4. Positive control C: freshly dispatched worker inside start grace window (<45s) -> stays active
    const graceFacts = buildCollectedWorldFacts({
      capturedAt: tNow,
      partialSnapshot: false,
      sessions: [
        makeSession(parentSid, { rawState: 'done', updatedAt: tFreshDispatch }),
        makeSession(workerSid, { rawState: 'done', updatedAt: tFreshDispatch })
      ],
      runs: [{ id: 'run_idle_1', coordinator_handle: `orca_session_id:${parentSid}` }],
      workers: [makeIdleWorkerRow()],
      activeDockWorkers: [
        {
          dispatchId: 'ctx_idle_1',
          sourceSessionId: parentSid,
          childSessionId: workerSid,
          state: 'ready',
          changedAt: tFreshDispatch,
          dispatchedAt: tFreshDispatch
        }
      ]
    })
    assert.equal(graceFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 1)

    // 5. Positive control D: idle middle worker with an actively working grandchild worker -> parent stays active
    const grandchildFacts = buildCollectedWorldFacts({
      capturedAt: tNow,
      partialSnapshot: false,
      sessions: [
        makeSession(parentSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 }),
        makeSession(workerSid, { rawState: 'done', updatedAt: tOldDispatch + 60_000 }),
        makeSession(grandWorkerSid, { rawState: 'working', updatedAt: tNow - 2_000 })
      ],
      workers: [makeIdleWorkerRow()],
      activeDockWorkers: [
        {
          dispatchId: 'ctx_idle_1',
          sourceSessionId: parentSid,
          childSessionId: workerSid,
          state: 'ready',
          changedAt: tOldDispatch + 60_000,
          dispatchedAt: tOldDispatch
        },
        {
          dispatchId: 'ctx_grand_1',
          sourceSessionId: workerSid,
          childSessionId: grandWorkerSid,
          state: 'ready',
          changedAt: tNow - 2_000,
          dispatchedAt: tOldDispatch + 120_000
        }
      ]
    })
    assert.equal(grandchildFacts.rawSessions.find((s) => s.id === workerSid)?.ownActiveChildCount, 1)
    assert.equal(grandchildFacts.rawSessions.find((s) => s.id === parentSid)?.ownActiveChildCount, 1)

    // Direct predicate sanity check around grace boundary
    assert.equal(
      isWorkerDispatchEffectivelyActive({
        dockState: 'ready',
        workerRow: makeIdleWorkerRow(),
        childSession: { rawState: 'done', activeBgTaskCount: 0 },
        dispatchedAt: tNow - WORKER_DISPATCH_START_GRACE_MS - 1,
        now: tNow
      }),
      false
    )
    assert.equal(
      isWorkerDispatchEffectivelyActive({
        dockState: 'ready',
        workerRow: makeIdleWorkerRow(),
        childSession: { rawState: 'done', activeBgTaskCount: 0 },
        dispatchedAt: tNow - WORKER_DISPATCH_START_GRACE_MS + 1_000,
        now: tNow
      }),
      true
    )
  })
})
