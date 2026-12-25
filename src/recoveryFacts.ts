// Read-only facts about interrupted turns, from Orca's own SQLite databases.
//
// Orca has no "this task was reassigned" field, so `supersession` is derived from evidence only:
//   withdrawn       a later mail from the same requester that names the request and says it is taken back
//   answered        the request already has a final answer
//   redispatched    a newer Dispatch retries it / runs the same Task / carries the same subject
//   worker_settled  the Dispatch or Task was stopped, abandoned or completed
//   items_closed    every Bot item of the chat was closed after the failure
// When the requester started other work after the failure that cannot be matched to this task, the verdict is `unknown`.
// Any lookup error is also `unknown`: callers must never wake a session on `unknown`.
import { isBareContinueText, type RecoveryFailureFacts, type SupersessionVerdict } from './recovery'

export interface SqliteReader {
  all(sql: string, ...params: unknown[]): Record<string, unknown>[]
}

export interface RecoveryDatabases {
  sessions: SqliteReader
  orchestration: SqliteReader | null
  items: SqliteReader | null
}

export interface RecoveryFactsRequest {
  /** Bare session id. */
  sessionId: string
  /** Bare id of the parent task's session, when this is a subtask. */
  parentId?: string
}

const WITHDRAW_RE = /收回|撤回|撤销|取消|作废|停止这|不用再|不要再|withdraw|recall|revoke|cancell?ed|take(?:n)? back/i
const REQUEST_ID_RE = /reply --id (msg_[a-z0-9_]+)/i
const SUBJECT_RE = /^Subject:\s*(.+)$/m

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Orca stores orchestration times as UTC `YYYY-MM-DD HH:MM:SS`, and journal/item times as epoch ms. */
export function parseOrcaTime(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = str(v).trim()
  if (!s) return 0
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`)
  return Number.isFinite(t) ? t : 0
}

function parseJson(v: unknown): Record<string, any> | null {
  try {
    const o = JSON.parse(str(v))
    return o && typeof o === 'object' ? o : null
  } catch {
    return null
  }
}

function messageText(payload: Record<string, any> | null): string {
  const blocks = payload?.body?.blocks
  if (!Array.isArray(blocks)) return str(payload?.body?.text).trim()
  return blocks
    .filter((b) => b?.type === 'text')
    .map((b) => str(b.text))
    .join('\n')
    .trim()
}

const normalizeSubject = (s: string): string => s.replace(/\s+/g, '').toLowerCase()

/** True when two titles name the same task: equal, or one contains the other and the shorter one is distinctive. */
function sameSubject(a: string, b: string): boolean {
  const x = normalizeSubject(a)
  const y = normalizeSubject(b)
  if (!x || !y) return false
  if (x === y) return true
  return Math.min(x.length, y.length) >= 8 && (x.includes(y) || y.includes(x))
}

const CLEAR: SupersessionVerdict = { verdict: 'clear', reason: 'none' }
const superseded = (reason: SupersessionVerdict['reason']): SupersessionVerdict => ({ verdict: 'superseded', reason })
const unknown = (reason: SupersessionVerdict['reason']): SupersessionVerdict => ({ verdict: 'unknown', reason })

function judgeRequest(
  db: SqliteReader,
  requestId: string,
  subject: string,
  failedAt: number
): SupersessionVerdict | null {
  const [req] = db.all('SELECT sequence, from_handle, subject FROM messages WHERE id = ?', requestId)
  if (!req) return null
  const [outcome] = db.all('SELECT outcome FROM bot_request_outcomes WHERE message_id = ?', requestId)
  if (outcome && (outcome.outcome === 'answered' || outcome.outcome === 'dropped')) return superseded('answered')
  const from = str(req.from_handle)
  const reqSubject = str(req.subject) || subject
  const later = db.all(
    `SELECT m.id, m.subject, m.body, m.type, m.created_at, m.to_handle FROM messages m
     WHERE m.from_handle = ? AND m.sequence > ? AND m.type IN ('handoff','question','status') ORDER BY m.sequence LIMIT 200`,
    from,
    req.sequence
  )
  for (const m of later) {
    const mailSubject = str(m.subject)
    const namesRequest = str(m.body).includes(requestId) || mailSubject.includes(requestId)
    if (WITHDRAW_RE.test(mailSubject) && (namesRequest || normalizeSubject(mailSubject).includes(normalizeSubject(reqSubject)))) {
      return superseded('withdrawn')
    }
  }
  const afterFailure = later.filter((m) => m.type !== 'status' && parseOrcaTime(m.created_at) >= failedAt)
  if (afterFailure.some((m) => sameSubject(str(m.subject), reqSubject))) return superseded('redispatched')
  return null
}

/** Dispatches the requester created after the failure: same task → reassigned; anything unmatched → cannot tell. */
function judgeParentDispatches(
  db: SqliteReader,
  parentId: string,
  subject: string,
  requestId: string | undefined,
  failedAt: number,
  own: { dispatchId: string; taskId: string } | null
): SupersessionVerdict | null {
  const rows = db.all(
    `SELECT d.id, d.task_id, d.retry_of_dispatch_id, d.created_at, d.for_message_id, t.task_title, t.spec
     FROM dispatch_contexts d LEFT JOIN tasks t ON t.id = d.task_id
     WHERE d.creator_orca_session_id = ? ORDER BY d.created_at DESC LIMIT 100`,
    parentId
  )
  let unmatched = false
  for (const r of rows) {
    if (own && r.id === own.dispatchId) continue
    // Second-granular timestamps: a row created in the failure's own second counts as "not after".
    if (parseOrcaTime(r.created_at) <= failedAt) continue
    const spec = str(r.spec)
    if (
      (own && (r.retry_of_dispatch_id === own.dispatchId || r.task_id === own.taskId)) ||
      (requestId && (r.for_message_id === requestId || spec.includes(requestId))) ||
      (subject && sameSubject(str(r.task_title), subject))
    ) {
      return superseded('redispatched')
    }
    unmatched = true
  }
  return unmatched ? unknown('parent_started_other_work') : null
}

function judgeSupersession(
  dbs: RecoveryDatabases,
  req: RecoveryFactsRequest,
  facts: { failedAt: number; subject: string; requestId?: string }
): SupersessionVerdict {
  const { failedAt, subject, requestId } = facts
  const orch = dbs.orchestration
  if (!orch) return unknown('lookup_failed')

  const [ownRow] = orch.all(
    `SELECT d.id, d.task_id, d.status, d.creator_orca_session_id, w.state, t.status AS task_status, t.task_title
     FROM dispatch_contexts d LEFT JOIN worker_dispatches w ON w.dispatch_id = d.id LEFT JOIN tasks t ON t.id = d.task_id
     WHERE d.assignee_orca_session_id = ? ORDER BY d.created_at DESC LIMIT 1`,
    req.sessionId
  )
  const own = ownRow ? { dispatchId: str(ownRow.id), taskId: str(ownRow.task_id) } : null
  if (own) {
    if (
      ['succeeded', 'stopped', 'abandoned', 'stopping'].includes(str(ownRow.state)) ||
      ownRow.status === 'completed' ||
      ownRow.task_status === 'completed'
    ) {
      return superseded('worker_settled')
    }
    const retry = orch.all(
      'SELECT id FROM dispatch_contexts WHERE retry_of_dispatch_id = ? OR (task_id = ? AND id <> ? AND created_at > (SELECT created_at FROM dispatch_contexts WHERE id = ?)) LIMIT 1',
      own.dispatchId,
      own.taskId,
      own.dispatchId,
      own.dispatchId
    )
    if (retry.length > 0) return superseded('redispatched')
  }

  if (requestId) {
    const byRequest = judgeRequest(orch, requestId, subject, failedAt)
    if (byRequest) return byRequest
  }

  const parentId = str(ownRow?.creator_orca_session_id) || req.parentId
  if (parentId) {
    const byParent = judgeParentDispatches(orch, parentId, str(ownRow?.task_title) || subject, requestId, failedAt, own)
    if (byParent) return byParent
    // A subtask whose origin we cannot name cannot be proven to still be wanted.
    if (!own && !requestId) return unknown('lookup_failed')
    return CLEAR
  }

  if (dbs.items) {
    const items = dbs.items.all('SELECT status, closed_at FROM items WHERE chat_id = ?', req.sessionId)
    if (items.length > 0 && items.every((i) => i.status === 'done' || i.status === 'canceled')) {
      const lastClosed = Math.max(...items.map((i) => parseOrcaTime(i.closed_at)))
      if (lastClosed > failedAt) return superseded('items_closed')
    }
  }
  return CLEAR
}

/** Returns null when the session's latest turn did not fail (it moved on, is running, or never failed). */
export function readRecoveryFacts(dbs: RecoveryDatabases, req: RecoveryFactsRequest): RecoveryFailureFacts | null {
  const [turn] = dbs.sessions.all(
    `SELECT ji.item_id, ji.sequence, ji.ordinal, ji.turn_completed_at, ji.payload_json
     FROM journal_chat_state cs JOIN journal_items ji ON ji.session_id = cs.session_id AND ji.epoch = cs.epoch
     WHERE cs.session_id = ? AND ji.kind = 'turn' AND ji.hidden = 0
     ORDER BY ji.ordinal DESC, ji.sequence DESC LIMIT 1`,
    req.sessionId
  )
  const turnPayload = parseJson(turn?.payload_json)
  const outcome = str(turnPayload?.body?.outcome).toLowerCase()
  if (!turn || !turnPayload || str(turnPayload.body?.state) !== 'completed') return null
  if (outcome === 'success' || outcome === 'succeeded') return null

  const rows = dbs.sessions.all(
    `SELECT ji.item_id, ji.kind, ji.ordinal, ji.payload_json
     FROM journal_chat_state cs JOIN journal_items ji ON ji.session_id = cs.session_id AND ji.epoch = cs.epoch
     WHERE cs.session_id = ? AND ji.hidden = 0
       AND ((ji.kind = 'message' AND ji.message_role = 'user')
         OR (ji.kind = 'status' AND json_extract(ji.payload_json, '$.body.failure') IS NOT NULL))
     ORDER BY ji.ordinal DESC LIMIT 40`,
    req.sessionId
  )
  const failure = rows.find((r) => r.kind === 'status')
  const failurePayload = parseJson(failure?.payload_json)
  const usage = failurePayload?.body?.failure?.usageLimit
  const failedAt =
    parseOrcaTime(turn.turn_completed_at) ||
    parseOrcaTime(failurePayload?.observedAt) ||
    parseOrcaTime(turnPayload.observedAt)
  if (!failedAt) return null

  // The task is what the failed turn was asked, skipping bare "继续" wake-ups that carry no task.
  const userTurns = rows.filter((r) => r.kind === 'message')
  const ownIndex = userTurns.findIndex((r) => r.item_id === turnPayload.body?.userItemId)
  const fromFailedTurn = userTurns.slice(Math.max(0, ownIndex)).map((r) => messageText(parseJson(r.payload_json)))
  const isNativeContinueTurn = /^Continue where you left off\./i.test(fromFailedTurn[0] ?? '')
  const taskText = fromFailedTurn.find((t) => t && !isBareContinueText(t)) ?? ''
  const requestMessageId = REQUEST_ID_RE.exec(taskText)?.[1]
  const isRequestMail = /^[─—–━-]{2,}\s*From:[^\n]*\((?:handoff|question)\)/i.test(taskText)
  const taskSubject = isRequestMail ? SUBJECT_RE.exec(taskText)?.[1]?.trim() : undefined

  const [native] = dbs.sessions.all(
    `SELECT submitted_at FROM journal_submission_attempts
     WHERE session_id = ? AND submitted_at >= ?
       AND json_extract(payload_json, '$.usageLimitContinuation.turnItemId') = ? ORDER BY submitted_at DESC LIMIT 1`,
    req.sessionId,
    failedAt - 1000,
    turn.item_id
  )

  let supersession: SupersessionVerdict
  try {
    supersession = judgeSupersession(dbs, req, {
      failedAt,
      subject: taskSubject ?? '',
      ...(isRequestMail && requestMessageId ? { requestId: requestMessageId } : {})
    })
  } catch {
    supersession = unknown('lookup_failed')
  }

  const resetsAt = typeof usage?.resetsAt === 'number' && usage.resetsAt > 0 ? usage.resetsAt : undefined
  const nativeAt = parseOrcaTime(native?.submitted_at)
  return {
    turnItemId: str(turn.item_id),
    failedAt,
    ...(resetsAt ? { resetsAt } : {}),
    ...(nativeAt ? { nativeContinuedAt: nativeAt } : {}),
    ...(isNativeContinueTurn ? { isNativeContinueTurn: true } : {}),
    taskText,
    ...(taskSubject ? { taskSubject } : {}),
    ...(isRequestMail && requestMessageId ? { requestMessageId } : {}),
    supersession
  }
}
