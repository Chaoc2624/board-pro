import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  applyWorktreeHierarchy,
  buildCollectedWorldFacts,
  createOrcaCliAdapter,
  readBackgroundTasksForSessions,
  readOrchestrationCrossBotSignals,
  summarizeActiveBackgroundTasks,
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

    const fastList = (await cli.listSessions({ track: 'fast' })) as EnrichedLiveSession[]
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
        workspace: 'ChaoBao',
        repo: 'Bots',
        isBotChat: true,
        botName: 'ChaoBao',
        rawState: 'done',
        lastAssistantMessage: 'NO_REPLY',
        updatedAt: now - 33_000
      }),
      makeSession(childIdleSid, {
        workspace: 'SoyBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'SoyBot',
        rawState: 'done',
        lastAssistantMessage: 'All merged and deployed.',
        updatedAt: now - 194_000
      }),
      // Positive protection: parent -> idle intermediate Bot -> STILL RUNNING grandchild worker
      makeSession(parentActiveSid, {
        workspace: 'ChaoBao',
        repo: 'Bots',
        isBotChat: true,
        botName: 'ChaoBao',
        rawState: 'done',
        updatedAt: now - 120_000
      }),
      makeSession(childMidIdleSid, {
        workspace: 'SoyBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'SoyBot',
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
        workspace: 'ChaoBao',
        repo: 'Bots',
        isBotChat: true,
        botName: 'ChaoBao',
        rawState: 'done',
        updatedAt: now - 10_000
      }),
      makeSession(childGraceSid, {
        workspace: 'SoyBot',
        repo: 'Bots',
        isBotChat: true,
        botName: 'SoyBot',
        rawState: 'done',
        updatedAt: now - 90_000 // older than the ask -> has not woken up yet
      }),
      // Positive protection: remote / off-window target not in sessionById
      makeSession(parentRemoteSid, {
        workspace: 'ChaoBao',
        repo: 'Bots',
        isBotChat: true,
        botName: 'ChaoBao',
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
})
