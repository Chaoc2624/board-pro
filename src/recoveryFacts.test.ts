// Replays the real 2026-12-25 03:02–03:10 incident shapes against in-memory copies of the Orca tables that are read.
import { assert, test } from 'orca/testing'
import { readRecoveryFacts, type RecoveryDatabases } from './recoveryFacts'
import { requestTitleFromPrompt } from './titler'

// Same dynamic import as `orcaCli.ts`: the plugin typings ship no Node module types.
const sqliteModule = 'node:sqlite'
const { DatabaseSync } = (await import(sqliteModule)) as { DatabaseSync: new (file: string) => any }

const FAILED_AT = Date.parse('2026-12-24T19:03:12Z')
const REQUEST =
  '──── From: ORCA_SESSION_ID:PARENT (orca_session_id:parent) (handoff) ────\nSubject: AcmeApp 修复米色区块文字选区看不见\n请修\n[Reply: orca orchestration reply --id msg_req --body x]'

function open(sql: string) {
  const db = new DatabaseSync(':memory:')
  db.exec(sql)
  return { db, reader: { all: (q: string, ...p: unknown[]) => db.prepare(q).all(...p) as Record<string, unknown>[] } }
}

function world() {
  const s = open(`CREATE TABLE journal_chat_state(session_id, epoch);
    CREATE TABLE journal_items(session_id, epoch, item_id, sequence, ordinal, kind, message_role, hidden, turn_completed_at, payload_json);
    CREATE TABLE journal_submission_attempts(session_id, submitted_at, payload_json);
    INSERT INTO journal_chat_state VALUES('child','e');`)
  const o = open(`CREATE TABLE messages(id, sequence INTEGER, from_handle, to_handle, subject, body, type, created_at);
    CREATE TABLE bot_request_outcomes(message_id, outcome);
    CREATE TABLE dispatch_contexts(id, task_id, status, retry_of_dispatch_id, created_at, for_message_id, creator_orca_session_id, assignee_orca_session_id);
    CREATE TABLE worker_dispatches(dispatch_id, state);
    CREATE TABLE tasks(id, status, task_title, spec);
    INSERT INTO messages VALUES('msg_req',1,'orca_session_id:parent','orca_session_id:child','AcmeApp 修复米色区块文字选区看不见','请修','handoff','2026-12-24 19:02:39');
    INSERT INTO bot_request_outcomes VALUES('msg_req','unanswered');`)
  const i = open('CREATE TABLE items(chat_id, status, closed_at);')
  let ord = 0
  const item = (id: string, kind: string, role: string | null, body: unknown, done: number | null = null) => {
    ord += 1
    s.db.prepare('INSERT INTO journal_items VALUES(?,?,?,?,?,?,?,0,?,?)').run('child', 'e', id, ord, ord, kind, role, done, JSON.stringify({ body, observedAt: FAILED_AT }))
  }
  const user = (id: string, text: string) => item(id, 'message', 'user', { role: 'user', blocks: [{ type: 'text', text }] })
  const failTurn = (id: string, userItemId: string) => {
    item(id, 'turn', null, { state: 'completed', outcome: 'failure', userItemId }, FAILED_AT)
    item(`${id}-st`, 'status', null, { text: 'limit', failure: { kind: 'usageLimitReached', usageLimit: { resetsAt: FAILED_AT + 1000 } } })
  }
  user('u1', REQUEST)
  failTurn('t1', 'u1')
  const dbs: RecoveryDatabases = { sessions: s.reader, orchestration: o.reader, items: i.reader }
  const read = () => readRecoveryFacts(dbs, { sessionId: 'child', parentId: 'parent' })
  const mail = (subject: string, body: string, at: string, seq = 9) =>
    o.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(`m${seq}`, seq, 'orca_session_id:parent', 'x', subject, body, 'handoff', at)
  const dispatch = (title: string, at: string) => {
    o.db.prepare('INSERT INTO tasks VALUES(?,?,?,?)').run('task2', 'dispatched', title, '')
    o.db.prepare('INSERT INTO dispatch_contexts VALUES(?,?,?,?,?,?,?,?)').run('ctx2', 'task2', 'dispatched', null, at, null, 'parent', 'w2')
  }
  return { s, o, i, dbs, read, mail, dispatch, user, failTurn }
}

test('a failed request that nobody took back is clear, with its own task text and reset time', () => {
  const f = world().read()!
  assert.equal(f.supersession.verdict, 'clear')
  assert.equal(f.taskSubject, 'AcmeApp 修复米色区块文字选区看不见')
  assert.equal(f.requestMessageId, 'msg_req')
  assert.equal(f.resetsAt, FAILED_AT + 1000)
})

test('withdrawal mail still waiting in the queue already counts', () => {
  const w = world()
  w.mail('收回：AcmeApp 修复米色区块文字选区看不见', '（msg_req）收回', '2026-12-24 19:06:39')
  assert.deepEqual(w.read()!.supersession, { verdict: 'superseded', reason: 'withdrawn' })
})

test('withdrawing another request leaves this one alone', () => {
  const w = world()
  w.mail('收回：6 个核心站排查', '（msg_other）收回', '2026-12-24 19:06:39')
  assert.equal(w.read()!.supersession.verdict, 'clear')
})

test('same task handed to a new worker is reassigned; unrelated new work is unknown', () => {
  const a = world()
  a.dispatch('AcmeApp 修复米色区块文字选区看不见', '2026-12-24 19:06:39')
  assert.deepEqual(a.read()!.supersession, { verdict: 'superseded', reason: 'redispatched' })
  const b = world()
  b.dispatch('整理周报', '2026-12-24 19:06:39')
  assert.equal(b.read()!.supersession.verdict, 'unknown')
})

test('an unreadable database is unknown, never clear', () => {
  const w = world()
  w.o.db.exec('DROP TABLE dispatch_contexts')
  assert.equal(w.read()!.supersession.verdict, 'unknown')
  assert.equal(readRecoveryFacts({ ...w.dbs, orchestration: null }, { sessionId: 'child' })!.supersession.verdict, 'unknown')
})

test('a bare 继续 that failed again still points at the original task; a turn that succeeded has no failure', () => {
  const w = world()
  w.user('u2', '继续')
  w.failTurn('t2', 'u2')
  const f = w.read()!
  assert.equal(f.turnItemId, 't2')
  assert.ok(f.taskText.includes('米色区块'))
  w.s.db.prepare("UPDATE journal_items SET payload_json = replace(payload_json, 'failure\",\"userItemId', 'success\",\"userItemId') WHERE item_id = 't2'").run()
  assert.equal(w.read(), null)
})

test('Orca native continue for this exact turn is recognised', () => {
  const w = world()
  w.s.db.prepare('INSERT INTO journal_submission_attempts VALUES(?,?,?)').run('child', FAILED_AT + 5000, JSON.stringify({ usageLimitContinuation: { turnItemId: 't1' } }))
  assert.equal(w.read()!.nativeContinuedAt, FAILED_AT + 5000)
})

test('a reused side chat takes the title of its current request, and a withdrawal is not a title', () => {
  assert.equal(requestTitleFromPrompt(REQUEST), 'AcmeApp 修复米色区块文字选区看不见')
  assert.equal(requestTitleFromPrompt(REQUEST.replace('Subject: ', 'Subject: 收回：')), '')
  assert.equal(requestTitleFromPrompt('帮我改标题'), '')
})
