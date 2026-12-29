import { beforeEach, describe, expect, it, vi } from 'vitest'

// approveBatch when a filing's outcome is UNKNOWN, and the bookkeeping that makes a re-approval safe (PR 4 T23, "Rev 2.4 detail A", then
// public issue #345). submitMovement is mocked (its own flag is pinned in __tests__/lib/movements/submit-atomic.test.ts); the admin client is a
// small IN-MEMORY database that really applies the filters it is given (eq / is / in / not / gte / order / limit) to the notice and case rows,
// and answers `rpc('awol_apply_notice')` with the SAME contract as the SQL function (supabase/migrations/20270313100000_awol_apply_notice.sql, proved
// by supabase/tests/awol_apply_notice.test.sql): stamped -> already_applied / stale, batch mismatch -> stale, closed case -> off_ramped, sequence
// mismatch -> stale, a 1st or 4th notice whose filing does not stand -> stale, else stamp + bump / close. Most assertions read the FINAL fake-DB state, so they do not depend on how the writes are made;
// each control keeps the fake honest.
//
// Not covered here on purpose: the SQL side (pgTAP) and the status-conflict basics (approve-conflict.test.ts).

type Row = Record<string, any>
type Filter = [op: string, col: string, a?: unknown, b?: unknown]
/** `commits`: an update that errors AFTER it was applied (the write committed, the reply was lost). `after`: runs when the failure fires (something else changes the data meanwhile). */
type Failure = {
  table: string; kind: 'read' | 'update' | 'rpc'; when?: (c: { patch: Row | null; filters: Filter[]; args?: Row }) => boolean; left: number
  commits?: boolean; after?: (patch: Row | null) => void
  /** rpc only: a definite database refusal. Without them an injected rpc failure looks like a lost reply. */
  code?: string; status?: number
}
type RpcCall = { client: 'admin' | 'actor'; name: string; args: Row; result?: string; failed?: true }

const m = vi.hoisted(() => ({
  submitMovement: vi.fn(),
  logAuditEvent: vi.fn(),
  notifyAdmins: vi.fn(),
  createIasFromAwolCase: vi.fn(),
  /** What the batch LOAD returns (a snapshot); the live rows are `cases` / `employees` / `movements`. */
  notices: [] as Row[],
  cases: new Map<string, Row>(),
  employees: new Map<string, Row>(),
  movements: [] as Row[],
  /** The re-mail riders as the database holds them now. */
  riders: [] as Row[],
  /** The notice rows as the database holds them now (the batch load reads them through the filters it is given). */
  live: new Map<string, Row>(),
  rpcCalls: [] as Array<{ client: 'admin' | 'actor'; name: string; args: Row; result?: string; failed?: true }>,
  updates: [] as Array<{ table: string; patch: Row; filters: Filter[]; matched?: number; failed?: true }>,
  failures: [] as Failure[],
  throwOnStampOf: null as string | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: m.submitMovement }))
vi.mock('@/lib/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit-log')>()),
  logAuditEvent: m.logAuditEvent,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'e17e17e1-0000-4000-8000-0000000000a1' } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canViewSection: () => false }))
vi.mock('@/lib/awol/batch-due', () => ({ computeWhoIsDue: vi.fn(), getMondayOfWeek: vi.fn() }))
vi.mock('@/lib/awol/batch-queries', () => ({ loadDueItems: vi.fn() }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/transmittal-generate', () => ({ generateAndStoreTransmittal: async () => undefined }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: m.notifyAdmins }))
vi.mock('@/lib/awol/deadline', () => ({ approvalDeadline: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({ createIasFromAwolCase: m.createIasFromAwolCase }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => {
  /** The SQL function's contract (awol_apply_notice), applied to the fake rows. */
  const applyNotice = (args: Row): string => {
    const n = m.live.get(args.p_notice_id)
    const c = n ? m.cases.get(n.case_id) : undefined
    if (!n || !c) return 'not_found'
    if (n.approved_at != null) return n.awol_batch_id === args.p_batch_id ? 'already_applied' : 'stale'
    if (n.awol_batch_id !== args.p_batch_id) return 'stale'
    if (c.closed_at != null) return 'off_ramped'
    if (c.current_notice_sequence !== n.sequence - 1) return 'stale'
    const type = n.sequence === 1 ? 'awol_notice_sent' : n.sequence === 4 ? 'awol_permanent' : null
    if (type && (m.employees.get(n.employee_id)?.status !== type || !m.movements.some((r) =>
      r.id === args.p_closing_movement_id && r.guard_id === n.employee_id && r.movement_type === type
      && r.applied_to_status === true && ['acknowledged', 'flagged'].includes(r.review_status)))) return 'stale'
    Object.assign(n, { approved_by: args.p_approved_by, approved_at: args.p_approved_at, date_sent: '2026-11-02' })
    Object.assign(c, n.sequence === 4
      ? { current_notice_sequence: 4, closed_at: args.p_approved_at, outcome: 'permanent', closing_movement_id: args.p_closing_movement_id }
      : { current_notice_sequence: n.sequence })
    const guard = m.employees.get(n.employee_id)
    if (guard) guard.awol_notice_sequence = c.closed_at == null ? c.current_notice_sequence : 0 // awol_sync_seq_trg
    return 'applied'
  }
  const make = (client: 'admin' | 'actor') => ({
    async rpc(name: string, args: Row) {
      const call: RpcCall = { client, name, args }
      m.rpcCalls.push(call)
      if (name !== 'awol_apply_notice') throw new Error(`fake database: unknown rpc ${name}`)
      if (args.p_notice_id === m.throwOnStampOf) throw new Error('injected throw')
      const fail = m.failures.find((f) => f.table === name && f.kind === 'rpc' && f.left > 0 && (f.when?.({ patch: null, filters: [], args }) ?? true))
      if (fail) {
        fail.left--
        if (fail.commits) applyNotice(args) // the call applied its writes, the reply was lost
        call.failed = true
        fail.after?.(null)
        return { data: null, error: { message: 'injected failure', code: fail.code ?? '' }, status: fail.status ?? 0 }
      }
      call.result = applyNotice(args)
      return { data: call.result, error: null }
    },
    from(table: string) {
      const filters: Filter[] = []
      const orders: Array<[string, boolean]> = []
      let limit = Infinity
      let patch: Row | null = null
      let selected = false
      let selectCols = ''
      const q: Record<string, any> = {}
      for (const op of ['eq', 'is', 'in', 'not', 'gte']) {
        q[op] = (col: string, a?: unknown, b?: unknown) => { filters.push([op, col, a, b]); return q }
      }
      q.order = (col: string, o?: { ascending?: boolean }) => { orders.push([col, o?.ascending !== false]); return q }
      q.limit = (n: number) => { limit = n; return q }
      q.select = (cols?: string) => { selectCols = cols ?? ''; selected = true; return q }
      q.update = (p: Row) => { patch = p; return q }

      const project = (rows: Row[]) => {
        const cols = selectCols.split(',').map((c) => c.trim()).filter(Boolean)
        return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => cols.includes(k))))
      }
      const run = (): { data?: unknown; error: unknown } => {
        const kind = patch ? 'update' : 'read'
        const fail = m.failures.find((f) => f.table === table && f.kind === kind && f.left > 0 && (f.when?.({ patch, filters }) ?? true))
        if (fail) {
          fail.left--
          if (patch) {
            // an attempt that errored is still an attempt
            const rows = table === 'awol_cases' ? [...m.cases.values()] : table === 'awol_notice_remails' ? m.riders : []
            const hit = fail.commits ? rows.filter((r) => filters.every((f) => matchesFilter(r, f))) : []
            for (const r of hit) Object.assign(r, patch)
            m.updates.push({ table, patch, filters, matched: hit.length, failed: true })
          }
          fail.after?.(patch)
          return { data: null, error: { message: 'injected failure', code: 'XX000' } }
        }

        if (table === 'awol_batches') {
          if (!patch) return { data: null, error: null }
          m.updates.push({ table, patch, filters })
          return selected ? { data: [{ id: 'batch-1', week_of: '2026-11-02' }], error: null } : { error: null }
        }
        if (table === 'awol_notices') {
          if (patch) {
            // Really applied to the live rows (a detach with `approved_at IS NULL` must leave a recorded notice where it is).
            const hit = [...m.live.values()].filter((r) => filters.every((f) => matchesFilter(r, f)))
            m.updates.push({ table, patch, filters, matched: hit.length })
            for (const r of hit) Object.assign(r, patch)
            return { error: null }
          }
          // PostgREST only returns the embed fields the select text asks for.
          const embed = selectCols.match(/awol_cases\((.*)\)/)?.[1] ?? ''
          const rows = m.notices.map((n) => ({ ...n, ...m.live.get(n.id) })).filter((r) => filters.every((f) => matchesFilter(r, f))).map((n) => {
            const c = n.awol_cases as Row | null
            if (!c) return n
            const kept = Object.fromEntries(Object.entries(c).filter(([k]) =>
              k === 'employees' ? /employees\(status\)/.test(embed) : new RegExp(`(^|[ ,])${k}($|[ ,(])`).test(embed)))
            return { ...n, awol_cases: kept }
          })
          return { data: rows, error: null }
        }
        if (table === 'awol_cases' && patch) {
          const hit = [...m.cases.values()].filter((r) => filters.every((f) => matchesFilter(r, f)))
          m.updates.push({ table, patch, filters, matched: hit.length })
          for (const r of hit) Object.assign(r, patch)
          return selected ? { data: hit.map((r) => ({ id: r.id })), error: null } : { error: null }
        }
        if (table === 'awol_notice_remails') {
          const hit = m.riders.filter((r) => filters.every((f) => matchesFilter(r, f)))
          if (patch) {
            m.updates.push({ table, patch, filters, matched: hit.length })
            for (const r of hit) Object.assign(r, patch)
            return { error: null }
          }
          return { data: hit.map((r) => ({ ...r })), error: null }
        }
        if (patch) { m.updates.push({ table, patch, filters }); return { error: null } }
        if (table === 'guard_movement_reports' || table === 'employees' || table === 'awol_cases') {
          const source = table === 'employees' ? [...m.employees.values()] : table === 'awol_cases' ? [...m.cases.values()] : m.movements
          const rows = source.filter((r) => filters.every((f) => matchesFilter(r, f)))
          for (const [col, asc] of [...orders].reverse()) rows.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1))
          return { data: project(rows.slice(0, limit)), error: null }
        }
        return { data: [], error: null }
      }
      q.maybeSingle = async () => { const r = run(); return { data: (r.data as unknown[] | null)?.[0] ?? null, error: r.error } }
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        try { return Promise.resolve(run()).then(resolve, reject) } catch (e) { return Promise.reject(e).then(resolve, reject) }
      }
      return q
    },
  })
  return { createAdminClient: () => make('admin'), createAdminClientAs: () => make('actor') }
})

function matchesFilter(row: Row, [op, col, a, b]: Filter): boolean {
  const v = row[col]
  if (op === 'eq') return v === a
  if (op === 'is') return a === null ? v == null : v === a
  if (op === 'in') return (a as unknown[]).includes(v)
  if (op === 'gte') return v != null && String(v) >= String(a)
  if (op === 'not' && a === 'is') return !(b === null ? v == null : v === b)
  if (op === 'not' && a === 'in') return !String(b).replace(/^\(|\)$/g, '').split(',').includes(String(v))
  throw new Error(`fake database: unsupported filter ${op}`)
}

import { approveBatch } from '../actions'
import { createAdminClient } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { FILE_OUTCOME_UNKNOWN_MESSAGE, GUARD_STATUS_CHANGED_MESSAGE } from '@/lib/movements/file-movement'

// Owner-confirmed texts (Q-D, 2026-11-06 s15), byte-exact.
const CHANGED = "This notice's movement was changed after it was filed — review it in Guard Movement, then approve again."
const ALL_UNKNOWN = (n: number, first: string) =>
  `Could not send any letters — ${n} movement(s) have an unknown outcome (they may have been filed). Batch left open; each one is re-checked before it is filed again. First error: ${first}`
const ALL_FAILED = (n: number, first: string) => `Could not send any letters — ${n} movement(s) failed. Batch left open to retry. First error: ${first}`
const UNKNOWN_OF_THEM = (u: number) => ` ${u} of them have an unknown outcome and are re-checked before they are filed again.`
const OFF_RAMPED_ONLY = (n: number) => `Could not send any letters — ${n} guard(s) returned or were cleared meanwhile. Batch left open.`
const OFF_RAMPED_TAIL = (n: number) => ` ${n} guard(s) returned or were cleared meanwhile.`

const EPISODE_START = '2026-10-01T00:00:00.000Z' // awol_cases.created_at of every fixture case
const BEFORE_EPISODE = '2026-09-01T00:00:00.000Z'
const FILED_AT = '2026-11-02T01:00:00.000Z'
const TYPE = { 1: 'awol_notice_sent', 4: 'awol_permanent' } as const

/** A loaded notice (the snapshot) plus its live case and guard rows. */
function addNotice(id: string, sequence: number, status?: string) {
  const pre = status ?? (sequence === 1 ? 'awol_confirmed' : 'awol_notice_sent')
  m.notices.push({
    id,
    sequence,
    case_id: `case-${id}`,
    pdf_path: `letters/${id}.pdf`,
    awol_cases: {
      employee_id: `guard-${id}`,
      detachment_id: 'det-1',
      current_notice_sequence: sequence - 1,
      closed_at: null,
      created_at: EPISODE_START,
      employees: { status: pre },
    },
  })
  m.cases.set(`case-${id}`, { id: `case-${id}`, current_notice_sequence: sequence - 1, closed_at: null, outcome: null, closing_movement_id: null })
  m.employees.set(`guard-${id}`, { id: `guard-${id}`, status: pre, full_name: `Guard ${id}`, guard_code: `G-${id}`, awol_notice_sequence: sequence - 1 })
  m.live.set(id, { id, case_id: `case-${id}`, employee_id: `guard-${id}`, sequence, awol_batch_id: 'batch-1', approved_at: null, approved_by: null, date_sent: null })
}

let movementNo = 0
/** A committed movement row. `moveGuard` (default) also moves the guard to the type's status, as an applied filing does. */
function seedMovement(noticeId: string, seq: 1 | 4, over: Row = {}, moveGuard = true): Row {
  const row: Row = {
    id: `mov-${++movementNo}`,
    guard_id: `guard-${noticeId}`,
    movement_type: TYPE[seq],
    review_status: 'acknowledged',
    applied_to_status: true,
    duplicate_of: null,
    created_at: FILED_AT,
    ...over,
  }
  m.movements.push(row)
  if (moveGuard) m.employees.get(row.guard_id)!.status = row.movement_type
  return row
}

/** submitMovement answers: ok = commits a normal filing; unknown-committed = commits, reply lost; unknown-lost = nothing committed, reply lost. */
const filesAs = (outcome: 'ok' | 'unknown-committed' | 'unknown-lost') => async (fd: FormData) => {
  if (outcome === 'unknown-lost') return { ok: false, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true }
  const seq = fd.get('movementType') === 'awol_notice_sent' ? 1 : 4
  const row = seedMovement((fd.get('guardId') as string).replace('guard-', ''), seq)
  return outcome === 'ok' ? { ok: true, id: row.id, isDuplicate: false } : { ok: false, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true }
}

/** The notices the database holds as recorded (approved_at set), whatever wrote them. */
const stamped = () => [...m.live.values()].filter((n) => n.approved_at != null).map((n) => n.id as string)
/** The notices that no longer belong to any batch (the detach really applied to them). */
const detached = () => [...m.live.values()].filter((n) => n.awol_batch_id === null).map((n) => n.id as string)
const rpcFor = (noticeId: string) => m.rpcCalls.filter((c) => c.args.p_notice_id === noticeId)
const released = () => m.updates.some((u) => u.table === 'awol_batches' && u.patch.status === 'draft')
const callsFor = (guardId: string) => m.submitMovement.mock.calls.filter(([fd]) => (fd as FormData).get('guardId') === guardId)
const movementErrorEvents = () =>
  m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string; metadata: Record<string, unknown> })
    .filter((a) => a.action === AUDIT_ACTIONS.awol.notice_movement_error)
const eventFor = (noticeId: string) => movementErrorEvents().filter((e) => e.resourceId === noticeId)
const failOn = (table: string, kind: 'read' | 'update' | 'rpc', left: number, when?: Failure['when'], extra?: Pick<Failure, 'commits' | 'after' | 'code' | 'status'>) =>
  m.failures.push({ table, kind, left, when, ...extra })
const onCase = (noticeId: string): Failure['when'] => ({ filters }) => filters.some(([op, col, a]) => op === 'eq' && col === 'id' && a === `case-${noticeId}`)
const preCheckOf = (seq: 1 | 4): Failure['when'] => ({ filters }) => filters.some(([op, col, a]) => op === 'eq' && col === 'movement_type' && a === TYPE[seq])
/** The import/off-ramp closed the case after the batch loaded it. */
const offRamp = (noticeId: string) =>
  Object.assign(m.cases.get(`case-${noticeId}`)!, { closed_at: '2026-11-02T00:30:00.000Z', outcome: 'returned', closing_movement_id: 'mov-import' })

beforeEach(() => {
  m.submitMovement.mockReset()
  m.submitMovement.mockImplementation(filesAs('ok'))
  m.logAuditEvent.mockReset()
  m.logAuditEvent.mockResolvedValue(undefined)
  m.notifyAdmins.mockReset()
  m.notifyAdmins.mockResolvedValue(undefined)
  m.createIasFromAwolCase.mockReset()
  m.createIasFromAwolCase.mockResolvedValue({ ok: true, iasId: 'ias-1', blotterCaseNo: 'B-1' })
  m.notices = []
  m.cases.clear()
  m.employees.clear()
  m.movements = []
  m.riders = []
  m.updates.length = 0
  m.live.clear()
  m.rpcCalls.length = 0
  m.failures.length = 0
  m.throwOnStampOf = null
  movementNo = 0
  const errorSpy = vi.spyOn(console, 'error')
  errorSpy.mockClear()
  errorSpy.mockImplementation(() => undefined)
})

describe('unknown outcomes: reporting (items 3, 4 i-ii)', () => {
  it('(i) ALL unknown: the claim is released, the message says unknown and re-checked, nothing is stamped, bumped or closed, the events carry outcome unknown', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    m.submitMovement.mockImplementation(filesAs('unknown-lost'))

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_UNKNOWN(2, FILE_OUTCOME_UNKNOWN_MESSAGE) })

    expect(released()).toBe(true)
    expect(stamped()).toEqual([])
    expect(m.rpcCalls).toEqual([]) // no case write without a filed/reused movement
    expect(detached()).toEqual([]) // a released batch is a draft again: its notices stay attached for the retry (approve-conflict pins the same)
    expect(m.notifyAdmins).not.toHaveBeenCalled()
    expect(movementErrorEvents().map((e) => [e.resourceId, e.metadata])).toEqual([
      ['n1', { sequence: 1, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcome: 'unknown' }],
      ['n4', { sequence: 4, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcome: 'unknown' }],
    ])
  })

  it('CONTROL: the same batch with DEFINITE failures keeps the plain sentence and no outcome key (the unknown wording comes from the flag)', async () => {
    addNotice('n1', 1)
    addNotice('n2', 1)
    m.submitMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_FAILED(2, GUARD_STATUS_CHANGED_MESSAGE) })
    expect(movementErrorEvents().every((e) => !('outcome' in e.metadata))).toBe(true)
  })

  it('a mix of unknown and definite failures keeps the existing sentence (N counts both) plus the unknown tail', async () => {
    addNotice('n1', 1)
    addNotice('n2', 1)
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'guard-n1' ? { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE } : { ok: false, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true })

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_FAILED(2, GUARD_STATUS_CHANGED_MESSAGE) + UNKNOWN_OF_THEM(1) })
  })

  it('(ii) MIXED: two succeed, one unknown, one definite conflict -> approved 2, unknownOutcome 1, failed 1 (definite only), the two bad ones detached, the loop did not stop', async () => {
    for (const id of ['n1', 'n2', 'n3', 'n4']) addNotice(id, 1)
    m.submitMovement.mockImplementation(async (fd: FormData) => {
      const guard = fd.get('guardId')
      if (guard === 'guard-n3') return { ok: false, error: FILE_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true }
      if (guard === 'guard-n4') return { ok: false, error: GUARD_STATUS_CHANGED_MESSAGE }
      return filesAs('ok')(fd)
    })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 1, unknownOutcome: 1, offRampedLate: 0, deferred: 0 } })

    expect(m.submitMovement).toHaveBeenCalledTimes(4) // n4 (last) was still tried after the unknown n3
    expect(stamped().sort()).toEqual(['n1', 'n2'])
    expect(detached().sort()).toEqual(['n3', 'n4'])
    expect(eventFor('n3')[0].metadata).toMatchObject({ outcome: 'unknown' })
    expect('outcome' in eventFor('n4')[0].metadata).toBe(false)
    // The audit event for the batch counts them separately.
    const approveEvent = m.logAuditEvent.mock.calls.map(([a]) => a).find((a) => a.action === AUDIT_ACTIONS.awol.notice_approve)
    expect(approveEvent.metadata).toMatchObject({ failed: 1, unknown_outcome: 1, off_ramped_late: 0 })
  })

  it('only a literal outcomeUnknown: true marks a failure unknown', async () => {
    addNotice('n1', 1)
    addNotice('n2', 1)
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'guard-n1' ? { ok: false, error: 'x', outcomeUnknown: false } : filesAs('ok')(fd))
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
  })
})

describe.each([1, 4] as const)('(iii) two-batch schedule, seq %i: the unknown filing that committed is reused, never filed twice', (seq) => {
  it('batch 1 comes back unknown (it committed); batch 2 finds the applied row, does NOT call submitMovement, stamps and records it with its id', async () => {
    addNotice('n1', seq)
    m.submitMovement.mockImplementationOnce(filesAs('unknown-committed'))
    const first = await approveBatch('batch-1')
    expect(first).toEqual({ ok: false, error: ALL_UNKNOWN(1, FILE_OUTCOME_UNKNOWN_MESSAGE) })
    expect(m.movements).toHaveLength(1)
    expect(stamped()).toEqual([])
    expect(m.rpcCalls).toEqual([])
    const committed = m.movements[0]

    m.updates.length = 0
    m.submitMovement.mockClear()
    const second = await approveBatch('batch-1')
    expect(second).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(m.movements).toHaveLength(1) // exactly one movement row ever
    expect(stamped()).toEqual(['n1'])
    const written = m.cases.get('case-n1')!
    expect(written.current_notice_sequence).toBe(seq)
    if (seq === 4) {
      expect(written).toMatchObject({ outcome: 'permanent', closing_movement_id: committed.id })
      expect(written.closed_at).not.toBeNull()
    } else {
      expect(written.closed_at).toBeNull()
    }
    const approveEvent = m.logAuditEvent.mock.calls.map(([a]) => a).find((a) => a.action === AUDIT_ACTIONS.awol.notice_approve)
    expect(approveEvent.metadata).toMatchObject({ reused_movements: 1 })
  })

  it('CONTROL: a cancelled row is ignored, so batch 2 files normally', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { review_status: 'cancelled', applied_to_status: false }, false)
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(1)
    expect(m.movements).toHaveLength(2)
  })

  it('CONTROL: a withdrawn row is ignored too', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { review_status: 'withdrawn', applied_to_status: false }, false)
    await approveBatch('batch-1')
    expect(callsFor('guard-n1')).toHaveLength(1)
  })

  it('CONTROL: a row created BEFORE the case opened (a previous episode) is ignored, so batch 2 files normally', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { created_at: BEFORE_EPISODE }, false)
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1 } })
    expect(callsFor('guard-n1')).toHaveLength(1)
    expect(m.movements).toHaveLength(2)
  })

  it('CONTROL: another guard\'s row and another type\'s row are not candidates', async () => {
    addNotice('n1', seq)
    addNotice('n9', seq)
    seedMovement('n9', seq)
    seedMovement('n1', seq, { movement_type: seq === 1 ? 'awol_permanent' : 'awol_notice_sent' }, false)
    await approveBatch('batch-1')
    expect(callsFor('guard-n1')).toHaveLength(1)
  })

  it('a pre-check READ ERROR fails closed: nothing is filed, nothing is stamped, and the failure is NOT flagged unknown', async () => {
    addNotice('n1', seq)
    failOn('guard_movement_reports', 'read', 1, preCheckOf(seq))

    const res = await approveBatch('batch-1')
    expect(res).toEqual({
      ok: false,
      error: ALL_FAILED(1, 'Could not check whether this notice\'s movement was already filed — nothing was sent for it. Try approving again.'),
    })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(stamped()).toEqual([])
    expect(m.rpcCalls).toEqual([])
    expect('outcome' in eventFor('n1')[0].metadata).toBe(false)
  })

  it('the pre-check reads only the selected columns, in episode order, with the episode start from the case embed', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq) // reused; the fake projects to the selected columns, so an unselected one would read undefined
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })

  it('the earliest applied candidate wins when several exist', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { id: 'mov-late', created_at: '2026-11-02T05:00:00.000Z' })
    seedMovement('n1', seq, { id: 'mov-early', created_at: '2026-11-02T01:00:00.000Z' })
    await approveBatch('batch-1')
    if (seq === 4) expect(m.cases.get('case-n1')!.closing_movement_id).toBe('mov-early')
    expect(m.submitMovement).not.toHaveBeenCalled()
  })
})

describe.each([1, 4] as const)('(iv) a candidate that is not applied fails closed, seq %i', (seq) => {
  it.each([
    ['pending, applied_to_status false (acknowledged, then undone)', { review_status: 'pending', applied_to_status: false }],
    ['needs_review', { review_status: 'needs_review', applied_to_status: false }],
    ['acknowledged but applied_to_status false', { review_status: 'acknowledged', applied_to_status: false }],
    ['applied_to_status true but review_status pending', { review_status: 'pending', applied_to_status: true }],
  ])('%s: no filing, no case write, no stamp, BATCH_MOVEMENT_CHANGED_MESSAGE, not unknown, constant log', async (_label, over) => {
    addNotice('n1', seq)
    // The guard already reads the type's status, so ONLY the applied check can stop a reuse (the later status check would agree).
    seedMovement('n1', seq, over)

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_FAILED(1, CHANGED) })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(m.rpcCalls).toEqual([])
    expect(stamped()).toEqual([])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: CHANGED } })]) // no outcome key
    // h14: a constant message, structured allowlisted ids.
    expect(console.error).toHaveBeenCalledWith('[awol-batch] movement changed after filing', { noticeId: 'n1', code: 'movement_changed' })
  })

  it('CONTROL: a flagged + applied row IS reused', async () => {
    addNotice('n1', seq)
    const row = seedMovement('n1', seq, { review_status: 'flagged', applied_to_status: true })
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(stamped()).toEqual(['n1'])
    if (seq === 4) expect(m.cases.get('case-n1')!.closing_movement_id).toBe(row.id)
  })

  it('(xi) an APPLIED row that still carries duplicate_of (accepted from needs_review) IS reused', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { duplicate_of: 'mov-canonical', review_status: 'acknowledged', applied_to_status: true })
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })

  it('(vii) reuse with the guard NOT at the type\'s status fails closed: nothing recorded for it, no stamp', async () => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    seedMovement('n1', seq)
    m.employees.get('guard-n1')!.status = 'on_duty' // returned meanwhile

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(0)
    expect(m.rpcCalls.map((c) => c.args.p_notice_id)).toEqual(['nx']) // none for n1
    expect(stamped()).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: CHANGED } })])
  })

  it('(vii) the guard status read failing on the reuse path also fails closed', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq)
    failOn('employees', 'read', 1)
    const res = await approveBatch('batch-1')
    expect(res.ok).toBe(false)
    expect(m.rpcCalls).toEqual([])
    expect(stamped()).toEqual([])
  })
})

describe.each([1, 2, 3, 4] as const)('(v) load -> the off-ramp closes the case -> approve, seq %i', (seq) => {
  it('the record answers off_ramped: no stamp, no bump, no close, the off-ramp outcome is untouched, the notice is detached, an event is logged (the 2nd / 3rd notice too: the old unconditional bump recorded it on a closed case)', async () => {
    addNotice('n1', seq)
    addNotice('nx', 1) // a healthy notice keeps this on the normal (partly successful) path
    if (seq === 1 || seq === 4) seedMovement('n1', seq) // an earlier attempt already filed the movement; 2 and 3 have none
    offRamp('n1') // after the batch load

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })

    expect(callsFor('guard-n1')).toHaveLength(0)
    expect(rpcFor('n1')).toEqual([expect.objectContaining({ result: 'off_ramped' })]) // asked once, answered off_ramped
    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toEqual({
      id: 'case-n1', current_notice_sequence: seq - 1, closed_at: '2026-11-02T00:30:00.000Z', outcome: 'returned', closing_movement_id: 'mov-import',
    })
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: 'case closed before the notice was recorded; no letter sent' } })])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled() // never declared permanent
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).not.toContain('awol.guard_permanent')
  })

  it('CONTROL: the fake database follows the function\'s contract: the same call on a case that is still open records it (so the "not recorded" assertions can fail)', async () => {
    addNotice('n1', seq)
    if (seq === 1 || seq === 4) seedMovement('n1', seq, { id: 'mov-x' })
    const sb = createAdminClient() as any
    expect((await sb.rpc('awol_apply_notice', { p_notice_id: 'n1', p_batch_id: 'batch-1', p_approved_by: null, p_approved_at: 'now', p_closing_movement_id: 'mov-x' })).data).toBe('applied')
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
    expect(m.employees.get('guard-n1')!.awol_notice_sequence).toBe(seq === 4 ? 0 : seq)
    expect(stamped()).toEqual(['n1'])
  })
})

describe.each([1, 4] as const)('(vi) normal-path race: the case closes while the filing is in flight, seq %i', (seq) => {
  it('the filing commits, the case is closed inside it: the record answers off_ramped, no stamp, no bump/close, off-ramp outcome kept, detached', async () => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    m.submitMovement.mockImplementation(async (fd: FormData) => {
      const r = await filesAs('ok')(fd)
      if (fd.get('guardId') === 'guard-n1') offRamp('n1')
      return r
    })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, offRampedLate: 1 } })
    expect(callsFor('guard-n1')).toHaveLength(1)
    expect(m.movements.filter((r) => r.guard_id === 'guard-n1')).toHaveLength(1) // the movement WAS filed
    expect(rpcFor('n1')).toEqual([expect.objectContaining({ result: 'off_ramped' })])
    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq - 1, outcome: 'returned', closing_movement_id: 'mov-import' })
    expect(detached()).toEqual(['n1'])
  })
})

describe('(xiii) a notice is recorded by ONE idempotent call that is retried when it errors (public issue #345)', () => {
  const STALE = 'This letter no longer matches its case, so nothing was sent for it. The next batch picks up the right letter.'
  const UNVERIFIED = 'Could not confirm that this letter was recorded. If it was, it stays in this batch; if not, it comes back in the next batch.'
  const permanentEvents = () =>
    m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string; metadata: Record<string, unknown> })
      .filter((a) => a.action === AUDIT_ACTIONS.awol.permanent)
  const forNotice = (id: string): Failure['when'] => ({ args }) => args?.p_notice_id === id
  const rpcFailOn = (noticeId: string, left: number, extra?: Pick<Failure, 'commits' | 'after'>) => failOn('awol_apply_notice', 'rpc', left, forNotice(noticeId), extra)
  const notifiedTypes = () => m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)
  const batchApprovedAlert = () =>
    m.notifyAdmins.mock.calls.map(([a]) => a as { type: string; title: string; body: string }).find((a) => a.type === 'awol.batch_approved')
  // h14: constant messages plus allowlisted ids and a constant code, never the error's text.
  const expectNoRawErrorText = () => expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('injected failure')

  it.each([1, 4] as const)('seq %i: attempt 1 commits but its reply is lost, attempt 2 answers already_applied -> it counts as sent (a replay is not an error and not a second bump)', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    rpcFailOn('n1', 1, { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    expect(rpcFor('n1').map((c) => [c.failed ?? false, c.result])).toEqual([[true, undefined], [false, 'already_applied']])
    expect(callsFor('guard-n1')).toHaveLength(1) // the movement is filed once
    expect(stamped().sort()).toEqual(['n1', 'nx'])
    expect(detached()).toEqual([])
    expect(eventFor('n1')).toEqual([])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(seq === 4 ? ['case-n1'] : [])
    expect(m.createIasFromAwolCase).toHaveBeenCalledTimes(seq === 4 ? 1 : 0)
    expect(notifiedTypes().includes('awol.guard_permanent')).toBe(seq === 4)
  })

  it.each([1, 2, 3, 4] as const)('seq %i: attempts 1 and 2 error (nothing committed), attempt 3 answers -> recorded: three attempts, not two', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    rpcFailOn('n1', 2)

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0 } })
    expect(rpcFor('n1').map((c) => [c.failed ?? false, c.result])).toEqual([[true, undefined], [true, undefined], [false, 'applied']])
    expect(stamped().sort()).toEqual(['n1', 'nx'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
    expect(detached()).toEqual([])
    // Nothing unconfirmed: the admins' alert keeps its wording.
    expect(batchApprovedAlert()).toMatchObject({
      title: 'Weekly AWOL batch approved — 2 for mailing',
      body: 'Print the full pack (or the mailing list only), then enter the registry receipt numbers. Open AWOL Notices → Weekly Batch.',
    })
  })

  it.each([
    ['the cancel restores the guard', 'awol_confirmed'],
    ['the cancel leaves the guard at awol_notice_sent', 'awol_notice_sent'],
  ] as const)('a 1st letter whose first asking fails without a commit, whose movement is then cancelled before the second asking (%s): not stamped, its case not moved, taken out of the batch', async (_label, statusAfterCancel) => {
    addNotice('n1', 1)
    addNotice('nx', 1)
    rpcFailOn('n1', 3)
    m.submitMovement.mockImplementation(async (fd: FormData) => {
      if (fd.get('guardId') === 'guard-nx') { // an admin cancels n1's movement while the batch works on the next letter
        Object.assign(m.movements[0], { review_status: 'cancelled', applied_to_status: false })
        m.employees.get('guard-n1')!.status = statusAfterCancel
      }
      return filesAs('ok')(fd)
    })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(rpcFor('n1').map((c) => c.result)).toEqual([undefined, undefined, undefined, 'stale'])
    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: 0, closed_at: null })
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: 1, error: STALE } })])
  })

  it('a single 4th notice: it commits, the three replies are lost, the second asking answers -> counted as sent with its follow-ups (else: no permanent audit, discipline filing or notice, and the batch released over a recorded letter)', async () => {
    addNotice('n4', 4)
    rpcFailOn('n4', 3, { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, disciplineFiled: 1 } })

    expect(rpcFor('n4').map((c) => c.result)).toEqual([undefined, undefined, undefined, 'already_applied'])
    expect(released()).toBe(false)
    expect(stamped()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([])
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(['case-n4'])
    expect(m.createIasFromAwolCase).toHaveBeenCalledWith('case-n4', 'user-1', { auto: true })
    expect(notifiedTypes()).toContain('awol.guard_permanent')
  })

  it('a single letter whose every reply is lost, the second asking too: the batch is NOT released to draft and the recorded letter stays in it (a draft never loads a recorded notice again)', async () => {
    addNotice('n4', 4)
    rpcFailOn('n4', 6, { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 0, failed: 0, unknownOutcome: 1 } })

    expect(released()).toBe(false)
    expect(stamped()).toEqual(['n4'])
    expect(m.live.get('n4')!.awol_batch_id).toBe('batch-1')
    expect(m.updates.filter((u) => u.table === 'awol_batches' && 'postage_count' in u.patch).map((u) => u.patch.postage_count)).toEqual([0])
    const approveEvent = m.logAuditEvent.mock.calls.map(([a]) => a).find((a) => a.action === AUDIT_ACTIONS.awol.notice_approve)
    expect(approveEvent.metadata).toMatchObject({ unknown_outcome: 1 })
    // The other admins are not told a definite "0 for mailing" while a recorded letter sits in the batch.
    expect(batchApprovedAlert()).toMatchObject({
      title: 'Weekly AWOL batch approved — 0 confirmed, 1 unconfirmed',
      body: '0 letter(s) confirmed for mailing and 1 could not be confirmed. Check which letters are listed in the batch and mail those, then enter the registry receipt numbers. Open AWOL Notices → Weekly Batch.',
    })
  })

  it('an interruption after an unconfirmed record, nothing confirmed sent: NOT released, no sent letter claimed, the audit code still written', async () => {
    addNotice('n2', 2)
    addNotice('ny', 1)
    rpcFailOn('n2', 3, { commits: true })
    m.throwOnStampOf = 'ny' // an unexpected throw on the next notice, before the second asking

    const res = await approveBatch('batch-1')
    expect(res).toEqual({
      ok: false,
      error: 'Approve was interrupted (injected throw) — no letter could be confirmed as recorded. Any that was recorded stays in this batch; the rest will re-appear in a future batch.',
    })

    expect(released()).toBe(false)
    expect(m.live.get('n2')!.awol_batch_id).toBe('batch-1')
    expect(detached()).toEqual(['ny'])
    expect(eventFor('n2')).toEqual([expect.objectContaining({ metadata: { sequence: 2, error: UNVERIFIED, outcome: 'unknown', code: 'notice_apply_unverified' } })])
  })

  it('every reply lost, both askings, and the FIRST attempt committed: outcome unknown, but the recorded notice STAYS in its batch with its record (the detach only takes unrecorded notices); no permanent filing, a constant log and an audit code', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    rpcFailOn('n4', 6, { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 1, offRampedLate: 0 } })

    expect(rpcFor('n4')).toHaveLength(6)
    expect(stamped().sort()).toEqual(['n4', 'nx'])
    expect(detached()).toEqual([])
    expect(m.live.get('n4')!.awol_batch_id).toBe('batch-1')
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', current_notice_sequence: 4 })
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: UNVERIFIED, outcome: 'unknown', code: 'notice_apply_unverified' } })])
    expect(permanentEvents()).toEqual([]) // accepted residue: the recorded closure is not announced (a person finds it by the code)
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expect(vi.mocked(console.error).mock.calls.filter(([msg]) => msg === '[awol-batch] notice record unverified'))
      .toEqual([['[awol-batch] notice record unverified', { noticeId: 'n4', caseId: 'case-n4', code: 'notice_apply_unverified' }]])
    expectNoRawErrorText()
  })

  it.each([1, 2, 3, 4] as const)('seq %i: every reply lost, both askings, and NOTHING committed: outcome unknown, unstamped, detached (the next batch picks it up), the case untouched', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    rpcFailOn('n1', 6)

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 1 } })
    expect(rpcFor('n1')).toHaveLength(6)
    expect(stamped()).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq - 1, closed_at: null, outcome: null })
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: UNVERIFIED, outcome: 'unknown', code: 'notice_apply_unverified' } })])
    expect(permanentEvents()).toEqual([])
    expectNoRawErrorText()
  })

  it.each([
    ['the import returned the guard', { outcome: 'returned', closing_movement_id: 'mov-import' }],
    ['permanent, but closed by a DIFFERENT movement', { outcome: 'permanent', closing_movement_id: 'mov-other' }],
  ] as const)('attempt 1 errors WITHOUT committing, then the case is closed by someone else (%s): attempt 2 answers off_ramped -> no stamp, detached, no permanent, the other closure stands', async (_label, closure) => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    rpcFailOn('n4', 1, { after: () => Object.assign(m.cases.get('case-n4')!, { closed_at: '2026-11-02T00:30:00.000Z', ...closure }) })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })
    expect(rpcFor('n4').map((c) => c.result)).toEqual([undefined, 'off_ramped'])
    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n4')).toMatchObject(closure)
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: 'case closed before the notice was recorded; no letter sent' } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expect(notifiedTypes()).not.toContain('awol.guard_permanent')
  })

  it('stale (sequence): a 2nd notice whose case is no longer at sequence 1 fails with the fixed message, nothing stamped or bumped, detached, a constant log, not flagged unknown', async () => {
    addNotice('n2', 2)
    addNotice('nx', 1)
    m.cases.get('case-n2')!.current_notice_sequence = 0 // changed after the batch load

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(rpcFor('n2').map((c) => c.result)).toEqual(['stale'])
    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n2')).toMatchObject({ current_notice_sequence: 0, closed_at: null })
    expect(detached()).toEqual(['n2'])
    expect(eventFor('n2')).toEqual([expect.objectContaining({ metadata: { sequence: 2, error: STALE } })]) // no outcome key
    expect(console.error).toHaveBeenCalledWith('[awol-batch] notice no longer matches its case', { noticeId: 'n2', caseId: 'case-n2', code: 'notice_stale' })
  })

  it('stale (batch): a notice another batch took while this one worked is failed, NOT stamped, and NOT pulled out of the other batch (the detach is conditional)', async () => {
    addNotice('n1', 1)
    addNotice('nx', 1)
    m.submitMovement.mockImplementation(async (fd: FormData) => {
      const r = await filesAs('ok')(fd)
      if (fd.get('guardId') === 'guard-n1') m.live.get('n1')!.awol_batch_id = 'batch-2' // a regenerate attached it elsewhere
      return r
    })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(rpcFor('n1').map((c) => c.result)).toEqual(['stale'])
    expect(stamped()).toEqual(['nx'])
    expect(m.live.get('n1')!.awol_batch_id).toBe('batch-2')
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: 1, error: STALE } })])
  })

  it('the record is asked on the ACTOR client (the employee edit history names the approver) with the movement id for the 1st and 4th notice, filed or reused, and null for the 2nd and 3rd', async () => {
    for (const [id, seq] of [['n1', 1], ['n2', 2], ['n3', 3], ['n4', 4], ['n5', 4]] as const) addNotice(id, seq)
    const reused = seedMovement('n5', 4) // n5's movement was filed by an earlier attempt

    await approveBatch('batch-1')
    const first = m.movements.find((r) => r.guard_id === 'guard-n1')!
    const filed = m.movements.find((r) => r.guard_id === 'guard-n4')!
    expect(m.rpcCalls.every((c) => c.client === 'actor' && c.name === 'awol_apply_notice')).toBe(true)
    expect(m.rpcCalls.map((c) => c.args)).toEqual([
      { p_notice_id: 'n1', p_batch_id: 'batch-1', p_approved_by: 'user-1', p_approved_at: expect.any(String), p_closing_movement_id: first.id },
      { p_notice_id: 'n2', p_batch_id: 'batch-1', p_approved_by: 'user-1', p_approved_at: expect.any(String), p_closing_movement_id: null },
      { p_notice_id: 'n3', p_batch_id: 'batch-1', p_approved_by: 'user-1', p_approved_at: expect.any(String), p_closing_movement_id: null },
      { p_notice_id: 'n4', p_batch_id: 'batch-1', p_approved_by: 'user-1', p_approved_at: expect.any(String), p_closing_movement_id: filed.id },
      { p_notice_id: 'n5', p_batch_id: 'batch-1', p_approved_by: 'user-1', p_approved_at: expect.any(String), p_closing_movement_id: reused.id },
    ])
    expect(new Set(m.rpcCalls.map((c) => c.args.p_approved_at)).size).toBe(1) // one approval time for the batch
  })

  it('approve makes no direct write to a case or a notice stamp: the only awol_notices update is the conditional detach (this batch, unrecorded)', async () => {
    addNotice('n1', 1)
    addNotice('n2', 2)
    addNotice('n4', 4)
    addNotice('nd', 1)
    m.notices.find((n) => n.id === 'nd')!.pdf_path = null // deferred: no PDF, so detached

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 3, deferred: 1 } })
    expect(m.updates.filter((u) => u.table === 'awol_cases')).toEqual([])
    const noticeUpdates = m.updates.filter((u) => u.table === 'awol_notices')
    expect(noticeUpdates).toHaveLength(1)
    expect(noticeUpdates[0].patch).toEqual({ awol_batch_id: null })
    expect(noticeUpdates[0].filters).toEqual(expect.arrayContaining([['in', 'id', ['nd'], undefined], ['eq', 'awol_batch_id', 'batch-1', undefined], ['is', 'approved_at', null, undefined]]))
    expect(detached()).toEqual(['nd'])
  })

  const failedDetachApprove = async (errors: number) => {
    addNotice('n1', 1)
    addNotice('nd', 1)
    m.notices.find((n) => n.id === 'nd')!.pdf_path = null
    failOn('awol_notices', 'update', errors, ({ patch }) => patch?.awol_batch_id === null)

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, deferred: 1 } })
  }

  it('a detach that errors once is retried: the notice ends detached and nothing is logged', async () => {
    await failedDetachApprove(1)
    expect(detached()).toEqual(['nd'])
    expect(console.error).not.toHaveBeenCalled()
  })

  it('a detach that errors twice is logged with a constant message and the batch id, and approve carries on', async () => {
    await failedDetachApprove(2)
    expect(console.error).toHaveBeenCalledWith('[awol-batch] notice detach failed', { batchId: 'batch-1', code: 'notice_detach_failed' })
    expectNoRawErrorText()
  })

  // The failure caught: a rider detach commits but its reply is lost, another batch takes the re-mail, and the retry pulls it out of that batch.
  it('a retried rider detach leaves a rider another batch has taken meanwhile', async () => {
    addNotice('n1', 2)
    m.riders.push({ id: 'r1', batch_id: 'batch-1', remailed_at: null, pdf_path: null })
    failOn('awol_notice_remails', 'update', 1, undefined, { commits: true, after: () => { m.riders[0].batch_id = 'batch-2' } })

    await approveBatch('batch-1')
    expect(m.updates.filter((u) => u.table === 'awol_notice_remails')).toHaveLength(2) // the retry ran
    expect(m.riders[0].batch_id).toBe('batch-2')
  })
})

describe('(viii) a notice whose record could not be confirmed is picked up by the next batch', () => {
  it.each([1, 4] as const)('seq %i: every reply lost, nothing committed -> detached; the NEXT batch reuses the movement (never filed twice) and records it', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    failOn('awol_apply_notice', 'rpc', 6, ({ args }) => args?.p_notice_id === 'n1')

    const first = await approveBatch('batch-1')
    expect(first).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 1, offRampedLate: 0 } })
    expect(detached()).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq - 1, closed_at: null })
    expect(callsFor('guard-n1')).toHaveLength(1)

    // Next batch: Generate attaches the same notice again (the case is still open); the movement is reused.
    m.live.get('n1')!.awol_batch_id = 'batch-2'
    m.notices = m.notices.filter((n) => n.id === 'n1')
    const second = await approveBatch('batch-2')
    expect(second).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(1) // not filed again
    expect(m.movements.filter((r) => r.guard_id === 'guard-n1')).toHaveLength(1)
    expect(stamped()).toContain('n1')
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
  })

  it('seq 2 and 3: no movement and no pre-check; each is recorded in one call that stamps it and bumps its case together', async () => {
    addNotice('n2', 2)
    addNotice('n3', 3)
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(m.rpcCalls.map((c) => c.result)).toEqual(['applied', 'applied'])
    expect(stamped().sort()).toEqual(['n2', 'n3'])
    expect(m.cases.get('case-n2')!.current_notice_sequence).toBe(2)
    expect(m.cases.get('case-n3')!.current_notice_sequence).toBe(3)
    expect(m.employees.get('guard-n2')!.awol_notice_sequence).toBe(2)
  })
})

describe('(x) a cancelled movement does not block a re-approval (Q-A)', () => {
  it.each([1, 4] as const)('seq %i: attempt 1 unknown (M1 committed), an admin cancels M1, the same batch is approved again -> ONE filing of M2, stamped normally, nothing flagged', async (seq) => {
    addNotice('n1', seq)
    m.submitMovement.mockImplementationOnce(filesAs('unknown-committed'))
    const first = await approveBatch('batch-1')
    expect(first).toEqual({ ok: false, error: ALL_UNKNOWN(1, FILE_OUTCOME_UNKNOWN_MESSAGE) })
    const m1 = m.movements[0]
    Object.assign(m1, { review_status: 'cancelled', applied_to_status: false }) // the queue cancels it
    m.employees.get('guard-n1')!.status = seq === 1 ? 'awol_confirmed' : 'awol_notice_sent' // the cancel restored the guard

    m.updates.length = 0
    m.logAuditEvent.mockClear()
    m.submitMovement.mockClear()
    m.submitMovement.mockImplementationOnce(async () => {
      const row = seedMovement('n1', seq, { id: 'M2' })
      return { ok: true, id: row.id, isDuplicate: false }
    })
    const second = await approveBatch('batch-1')
    expect(second).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })
    expect(m.submitMovement).toHaveBeenCalledTimes(1)
    expect(stamped()).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
    if (seq === 4) expect(m.cases.get('case-n1')!.closing_movement_id).toBe('M2')
    expect(movementErrorEvents()).toEqual([])
  })

  it.each([1, 4] as const)('CONTROL seq %i: if M1 were a LIVE unapplied row instead of cancelled (a pre-check that did not skip cancelled rows would see it so), the batch fails closed', async (seq) => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { review_status: 'needs_review', applied_to_status: false }, false)
    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_FAILED(1, CHANGED) })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })
})

describe('(x-b) a GENUINE duplicate: submitMovement returns ok with isDuplicate: true -> fail closed', () => {
  it.each([1, 4] as const)('seq %i: no case write, no stamp, CHANGED message, detached, not unknown', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    // A live canonical filed before the case's episode began (so the pre-check does not see it): the RPC parks the new row behind it.
    seedMovement('n1', seq, { id: 'M1', review_status: 'needs_review', applied_to_status: false, created_at: BEFORE_EPISODE }, false)
    m.submitMovement.mockImplementation(async (fd: FormData) =>
      fd.get('guardId') === 'guard-n1' ? { ok: true, id: 'M2', isDuplicate: true } : filesAs('ok')(fd))

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(1)
    expect(rpcFor('n1')).toEqual([])
    expect(stamped()).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: CHANGED } })])
    expect(console.error).toHaveBeenCalledWith('[awol-batch] movement changed after filing', { noticeId: 'n1', code: 'movement_changed' })
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
  })

  it.each([1, 4] as const)('CONTROL seq %i: the same batch with isDuplicate false stamps and bumps (the flag is the only difference)', async (seq) => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { id: 'M1', review_status: 'needs_review', applied_to_status: false, created_at: BEFORE_EPISODE }, false)
    m.submitMovement.mockImplementation(async () => ({ ok: true, id: seedMovement('n1', seq, { id: 'M2' }).id, isDuplicate: false }))
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(stamped()).toEqual(['n1'])
  })
})

describe('(xii) guards off-ramped late are counted, detached and reported', () => {
  it('an ALL-zero-row batch (seq 1 and 4): the claim is released, the message says N guard(s) returned or were cleared, NOT "0 movement(s) failed", nothing is stamped', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    seedMovement('n1', 1)
    seedMovement('n4', 4)
    offRamp('n1')
    offRamp('n4')

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: OFF_RAMPED_ONLY(2) })
    expect((res as { error: string }).error).not.toContain('movement(s) failed')
    expect(released()).toBe(true)
    expect(stamped()).toEqual([])
    expect(detached()).toEqual([]) // a released batch keeps its notices; the next approve retires them as off-ramped
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
  })

  it('all failed with a definite failure AND an off-ramped guard: the existing sentence plus the off-ramped tail', async () => {
    addNotice('n1', 1)
    addNotice('n2', 1)
    seedMovement('n1', 1)
    offRamp('n1')
    m.submitMovement.mockResolvedValue({ ok: false, error: GUARD_STATUS_CHANGED_MESSAGE })

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_FAILED(1, GUARD_STATUS_CHANGED_MESSAGE) + OFF_RAMPED_TAIL(1) })
  })

  it('all unknown AND an off-ramped guard: the unknown sentence plus the off-ramped tail', async () => {
    addNotice('n1', 1)
    addNotice('n2', 1)
    seedMovement('n1', 1)
    offRamp('n1')
    m.submitMovement.mockImplementation(filesAs('unknown-lost'))

    const res = await approveBatch('batch-1')
    expect(res).toEqual({ ok: false, error: ALL_UNKNOWN(1, FILE_OUTCOME_UNKNOWN_MESSAGE) + OFF_RAMPED_TAIL(1) })
  })

  it('a MIXED batch: data.offRampedLate counts them and detachIds contains them', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    addNotice('nx', 1)
    seedMovement('n1', 1)
    seedMovement('n4', 4)
    offRamp('n1')
    offRamp('n4')

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 2 } })
    expect(detached().sort()).toEqual(['n1', 'n4'])
    const approveEvent = m.logAuditEvent.mock.calls.map(([a]) => a).find((a) => a.action === AUDIT_ACTIONS.awol.notice_approve)
    expect(approveEvent.metadata).toMatchObject({ off_ramped_late: 2 })
  })

  it('an interrupted approve: leftoverIds contains the off-ramped-late notice (and not the notice that was sent)', async () => {
    addNotice('n1', 1)
    addNotice('nx', 1)
    addNotice('ny', 1)
    seedMovement('n1', 1)
    offRamp('n1')
    m.throwOnStampOf = 'ny' // an unexpected throw while the loop works on the third notice

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toContain('Approve was interrupted')
    expect(detached()).toEqual(['n1', 'ny']) // nx was sent; the off-ramped n1 and the unfinished ny are the leftovers
  })
})

// Public issue #345: asserted as FINAL database state, so they hold whichever way the batch makes its writes.
describe('(xiv) #345: each notice is recorded all-or-nothing', () => {
  it.each([2, 3] as const)('seq %i whose case closes after the batch loaded it: not stamped, sequence not bumped, the closed outcome untouched, detached, counted as off-ramped late', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    offRamp('n1') // the roster import closes the case after the batch load

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })

    expect(stamped()).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toEqual({
      id: 'case-n1', current_notice_sequence: seq - 1, closed_at: '2026-11-02T00:30:00.000Z', outcome: 'returned', closing_movement_id: 'mov-import',
    })
    expect(detached()).toEqual(['n1'])
  })

  it('the #1736 case: a 4th notice whose record commits but whose reply is lost, and whose next attempt errors too, is STILL recorded: stamped, in its batch, closed permanent, audited, filed to discipline, notified', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    // The same schedule for either way of writing: the old direct case write (commits, errors twice; the closure re-reads error) and the database function (commits, errors twice).
    failOn('awol_cases', 'update', 2, onCase('n4'), { commits: true })
    failOn('awol_cases', 'read', 2, onCase('n4'))
    failOn('awol_apply_notice', 'rpc', 2, ({ args }) => args?.p_notice_id === 'n4', { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    const filed = m.movements.find((r) => r.guard_id === 'guard-n4')!
    expect(stamped().sort()).toEqual(['n4', 'nx'])
    expect(detached()).toEqual([])
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', closing_movement_id: filed.id, current_notice_sequence: 4 })
    expect(m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string }).filter((a) => a.action === AUDIT_ACTIONS.awol.permanent).map((a) => a.resourceId)).toEqual(['case-n4'])
    expect(m.createIasFromAwolCase).toHaveBeenCalledWith('case-n4', 'user-1', { auto: true })
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).toContain('awol.guard_permanent')
  })
})

// Public issue #477: a database that clearly refuses a letter wrote nothing, so the letter must not count as "may be recorded".
describe('(xv) #477: a definite database refusal is a plain failure, not an unconfirmed record', () => {
  const REFUSED = 'The database refused to record this letter, so nothing was sent for it. Try approving again.'
  const refuse = (times: number, noticeId?: string) =>
    failOn('awol_apply_notice', 'rpc', times, noticeId ? ({ args }) => args?.p_notice_id === noticeId : undefined, { code: 'PGRST202', status: 404 })

  it('every letter refused on every asking: the batch goes back to draft with its notices, and the next approve records them without filing a second movement', async () => {
    addNotice('n1', 1)
    addNotice('n2', 2)
    refuse(100)

    const first = await approveBatch('batch-1')
    expect(first).toEqual({ ok: false, error: ALL_FAILED(2, REFUSED) })
    expect(released()).toBe(true)
    expect(stamped()).toEqual([])
    expect(detached()).toEqual([])
    expect(rpcFor('n1')).toHaveLength(6) // asked again after the loop: a timeout may be over by then
    expect(movementErrorEvents().map((e) => [e.resourceId, e.metadata])).toEqual([
      ['n1', { sequence: 1, error: REFUSED }],
      ['n2', { sequence: 2, error: REFUSED }],
    ])
    expect(console.error).toHaveBeenCalledWith('[awol-batch] notice record refused', { noticeId: 'n1', caseId: 'case-n1', code: 'notice_apply_refused' })

    m.failures.length = 0
    const second = await approveBatch('batch-1')
    expect(second).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0 } })
    expect(stamped().sort()).toEqual(['n1', 'n2'])
    expect(callsFor('guard-n1')).toHaveLength(1)
    expect(m.movements).toHaveLength(1)
  })

  it('one lost reply, then only refusals: still unconfirmed, the batch is not released', async () => {
    addNotice('n1', 2)
    failOn('awol_apply_notice', 'rpc', 1)
    refuse(5)

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 0, failed: 0, unknownOutcome: 1 } })
    expect(released()).toBe(false)
    expect(eventFor('n1')[0].metadata).toMatchObject({ outcome: 'unknown', code: 'notice_apply_unverified' })
  })

  it('refused in the first asking, applied in the second: counted as approved', async () => {
    addNotice('n1', 2)
    refuse(3)

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0 } })
    expect(stamped()).toEqual(['n1'])
    expect(movementErrorEvents()).toEqual([])
  })

  it('one approved and one refused: the refused one is detached and counted as failed, and no alert calls it unconfirmed', async () => {
    addNotice('n1', 2)
    addNotice('nx', 2)
    refuse(6, 'n1')

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(stamped()).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(m.notifyAdmins.mock.calls[0][0]).toMatchObject({ title: 'Weekly AWOL batch approved — 1 for mailing' })
  })

  it('an interruption while a refused letter is held and nothing was sent: released, and the letter keeps its audit event', async () => {
    addNotice('n1', 2)
    addNotice('n2', 2)
    refuse(3, 'n1')
    m.throwOnStampOf = 'n2'

    const res = await approveBatch('batch-1')
    expect((res as { error: string }).error).toContain('Approve failed before any letter was sent')
    expect(released()).toBe(true)
    expect(detached()).toEqual([])
    expect(eventFor('n1').map((e) => e.metadata)).toEqual([{ sequence: 2, error: REFUSED }])
  })
})
