import { beforeEach, describe, expect, it, vi } from 'vitest'

// approveBatch when a filing's outcome is UNKNOWN, and the bookkeeping order that makes a re-approval safe (PR 4 T23, "Rev 2.4 detail A",
// items 1-5 as rewritten by Rev 2.5 / 2.6 / 2.7). submitMovement is mocked (its own flag is pinned in __tests__/lib/movements/submit-atomic.test.ts);
// the admin client is a small IN-MEMORY database that really applies the filters it is given (eq / is / in / not / gte / order / limit) and the
// conditional case write (`... WHERE id = ? AND closed_at IS NULL`, row count back through `.select('id')`), so the cancelled-row, episode-start
// and "case closed meanwhile" controls bite: each control below keeps the fake honest, and each guarded behaviour was also mutated once in the code
// to prove its test goes red.
//
// Not covered here on purpose: the SQL side (T1-T3 pgTAP) and the status-conflict basics (approve-conflict.test.ts).

type Row = Record<string, any>
type Filter = [op: string, col: string, a?: unknown, b?: unknown]
/** `commits`: an update that errors AFTER it was applied (the write committed, the reply was lost). `after`: runs when the failure fires (something else changes the data meanwhile). */
type Failure = {
  table: string; kind: 'read' | 'update'; when?: (c: { patch: Row | null; filters: Filter[] }) => boolean; left: number
  commits?: boolean; after?: (patch: Row | null) => void
}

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
vi.mock('@/lib/supabase/admin', () => { const mod = {
  createAdminClient: () => ({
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
            const hit = fail.commits && table === 'awol_cases' ? [...m.cases.values()].filter((r) => filters.every((f) => matchesFilter(r, f))) : []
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
            if ('approved_at' in patch && filters.some(([op, col, a]) => op === 'eq' && col === 'id' && a === m.throwOnStampOf)) throw new Error('injected throw')
            m.updates.push({ table, patch, filters })
            return { error: null }
          }
          // PostgREST only returns the embed fields the select text asks for.
          const embed = selectCols.match(/awol_cases\((.*)\)/)?.[1] ?? ''
          const rows = m.notices.map((n) => {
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
        if (patch) { m.updates.push({ table, patch, filters }); return { error: null } }
        if (table === 'guard_movement_reports' || table === 'employees' || table === 'awol_cases') {
          const source = table === 'employees' ? [...m.employees.values()] : table === 'awol_cases' ? [...m.cases.values()] : m.movements
          const rows = source.filter((r) => filters.every((f) => matchesFilter(r, f)))
          for (const [col, asc] of [...orders].reverse()) rows.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1))
          return { data: project(rows.slice(0, limit)), error: null }
        }
        return { data: [], error: null } // riders, remail sidecar: none
      }
      q.maybeSingle = async () => { const r = run(); return { data: (r.data as unknown[] | null)?.[0] ?? null, error: r.error } }
      q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        try { return Promise.resolve(run()).then(resolve, reject) } catch (e) { return Promise.reject(e).then(resolve, reject) }
      }
      return q
    },
  }),
}; return { ...mod, createAdminClientAs: () => mod.createAdminClient() } })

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
  m.employees.set(`guard-${id}`, { id: `guard-${id}`, status: pre, full_name: `Guard ${id}`, guard_code: `G-${id}` })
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

const idEq = (u: { filters: Filter[] }) => u.filters.find(([op, col]) => op === 'eq' && col === 'id')?.[2]
const stamps = () => m.updates.filter((u) => u.table === 'awol_notices' && 'approved_at' in u.patch && !u.failed)
/** Every case write the batch attempted (matched or not). */
const caseWrites = () => m.updates.filter((u) => u.table === 'awol_cases')
const detached = () =>
  m.updates
    .filter((u) => u.table === 'awol_notices' && u.patch.awol_batch_id === null)
    .flatMap((u) => (u.filters.find(([op, col]) => op === 'in' && col === 'id')?.[2] as string[]) ?? [])
const released = () => m.updates.some((u) => u.table === 'awol_batches' && u.patch.status === 'draft')
const callsFor = (guardId: string) => m.submitMovement.mock.calls.filter(([fd]) => (fd as FormData).get('guardId') === guardId)
const movementErrorEvents = () =>
  m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string; metadata: Record<string, unknown> })
    .filter((a) => a.action === AUDIT_ACTIONS.awol.notice_movement_error)
const eventFor = (noticeId: string) => movementErrorEvents().filter((e) => e.resourceId === noticeId)
const failOn = (table: string, kind: 'read' | 'update', left: number, when?: Failure['when'], extra?: Pick<Failure, 'commits' | 'after'>) =>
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
  m.updates.length = 0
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
    expect(stamps()).toEqual([])
    expect(caseWrites()).toEqual([]) // no case write without a filed/reused movement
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
    expect(stamps().map(idEq).sort()).toEqual(['n1', 'n2'])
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
    expect(stamps()).toEqual([])
    expect(caseWrites()).toEqual([])
    const committed = m.movements[0]

    m.updates.length = 0
    m.submitMovement.mockClear()
    const second = await approveBatch('batch-1')
    expect(second).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(m.movements).toHaveLength(1) // exactly one movement row ever
    expect(stamps().map(idEq)).toEqual(['n1'])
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
    expect(stamps()).toEqual([])
    expect(caseWrites()).toEqual([])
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
    expect(caseWrites()).toEqual([])
    expect(stamps()).toEqual([])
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
    expect(stamps().map(idEq)).toEqual(['n1'])
    if (seq === 4) expect(m.cases.get('case-n1')!.closing_movement_id).toBe(row.id)
  })

  it('(xi) an APPLIED row that still carries duplicate_of (accepted from needs_review) IS reused', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { duplicate_of: 'mov-canonical', review_status: 'acknowledged', applied_to_status: true })
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
  })

  it('(vii) reuse with the guard NOT at the type\'s status fails closed: no case write, no stamp', async () => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    seedMovement('n1', seq)
    m.employees.get('guard-n1')!.status = 'on_duty' // returned meanwhile

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(0)
    expect(caseWrites().map(idEq)).toEqual(['case-nx']) // none for n1
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: CHANGED } })])
  })

  it('(vii) the guard status read failing on the reuse path also fails closed', async () => {
    addNotice('n1', seq)
    seedMovement('n1', seq)
    failOn('employees', 'read', 1)
    const res = await approveBatch('batch-1')
    expect(res.ok).toBe(false)
    expect(caseWrites()).toEqual([])
    expect(stamps()).toEqual([])
  })
})

describe.each([1, 4] as const)('(v) load -> the off-ramp closes the case -> reuse, seq %i', (seq) => {
  it('the conditional write matches zero rows: no stamp, no bump, no close, the off-ramp outcome is untouched, the notice is detached, an event is logged', async () => {
    addNotice('n1', seq)
    addNotice('nx', 1) // a healthy notice keeps this on the normal (partly successful) path
    seedMovement('n1', seq)
    offRamp('n1') // after the batch load

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })

    expect(callsFor('guard-n1')).toHaveLength(0)
    expect(caseWrites().filter((u) => idEq(u) === 'case-n1')).toEqual([expect.objectContaining({ matched: 0 })]) // tried once, matched nothing
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toEqual({
      id: 'case-n1', current_notice_sequence: seq - 1, closed_at: '2026-11-02T00:30:00.000Z', outcome: 'returned', closing_movement_id: 'mov-import',
    })
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: 'case closed before the notice was recorded; no letter sent' } })])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled() // never declared permanent
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).not.toContain('awol.guard_permanent')
  })

  it('CONTROL: the Rev 2.4 unconditional write (no closed_at IS NULL) overwrites the off-ramp outcome with permanent: the fake does model it', async () => {
    addNotice('n1', seq)
    offRamp('n1')
    const sb = createAdminClient() as any
    await sb.from('awol_cases').update({ current_notice_sequence: 4, closed_at: 'now', outcome: 'permanent', closing_movement_id: 'mov-x' }).eq('id', 'case-n1')
    expect(m.cases.get('case-n1')).toMatchObject({ outcome: 'permanent', closing_movement_id: 'mov-x' })
  })
})

describe.each([1, 4] as const)('(vi) normal-path race: the case closes while the filing is in flight, seq %i', (seq) => {
  it('the filing commits, the case is closed inside it: zero rows, no stamp, no bump/close, off-ramp outcome kept, detached', async () => {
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
    expect(caseWrites().filter((u) => idEq(u) === 'case-n1')).toEqual([expect.objectContaining({ matched: 0 })])
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq - 1, outcome: 'returned', closing_movement_id: 'mov-import' })
    expect(detached()).toEqual(['n1'])
  })
})

describe('(xiii) R1-B1: the 4th notice\'s case write committed but its reply was lost', () => {
  const CASE_UPDATE_FAILED =
    'The movement was filed but the case could not be updated, so no letter was sent for this notice. It is re-checked and finished at the next approval.'
  const permanentEvents = () =>
    m.logAuditEvent.mock.calls.map(([a]) => a as { action: string; resourceId: string; metadata: Record<string, unknown> })
      .filter((a) => a.action === AUDIT_ACTIONS.awol.permanent)
  // R2-B1 (h14): the unverified-closure log is a constant message plus allowlisted ids and a constant code, never the read's error text.
  const UNVERIFIED_CODE = 'case_closure_unverified'
  const unverifiedLogs = () => vi.mocked(console.error).mock.calls.filter(([msg]) => msg === '[awol-batch] case closure unverified')
  const expectUnverifiedLogged = (noticeId: string) => {
    expect(unverifiedLogs()).toEqual([['[awol-batch] case closure unverified', { noticeId, caseId: `case-${noticeId}`, code: UNVERIFIED_CODE }]])
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('injected failure') // no raw error text anywhere
  }

  it('attempt 1 commits (reply lost), the retry matches zero rows, the re-read shows OUR closure -> it counts as sent: stamped, awol.permanent filed, a permanent guard, not off-ramped', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 1, onCase('n4'), { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    const filed = m.movements.find((r) => r.guard_id === 'guard-n4')!
    expect(callsFor('guard-n4')).toHaveLength(1)
    expect(caseWrites().filter((u) => idEq(u) === 'case-n4')).toEqual([
      expect.objectContaining({ matched: 1, failed: true }), // committed, reply lost
      expect.objectContaining({ matched: 0 }), // the retry: closed_at is set now
    ])
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', closing_movement_id: filed.id, current_notice_sequence: 4 })
    expect(stamps().map(idEq).sort()).toEqual(['n4', 'nx'])
    expect(detached()).toEqual([])
    expect(eventFor('n4')).toEqual([])
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(['case-n4'])
    expect(m.createIasFromAwolCase).toHaveBeenCalledWith('case-n4', 'user-1', { auto: true })
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).toContain('awol.guard_permanent')
    const approveEvent = m.logAuditEvent.mock.calls.map(([a]) => a).find((a) => a.action === AUDIT_ACTIONS.awol.notice_approve)
    expect(approveEvent.metadata).toMatchObject({ postage_count: 2, permanent_count: 1, off_ramped_late: 0 })
  })

  it('the same schedule with a REUSED movement (an earlier attempt filed it) is recognised too', async () => {
    addNotice('n4', 4)
    const row = seedMovement('n4', 4)
    failOn('awol_cases', 'update', 1, onCase('n4'), { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, offRampedLate: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', closing_movement_id: row.id })
    expect(stamps().map(idEq)).toEqual(['n4'])
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(['case-n4'])
  })

  // CONTROLS: a zero-row retry that is NOT our closure stays an off-ramp, exactly as before.
  it.each([
    ['a different closure (the import returned the guard)', { outcome: 'returned', closing_movement_id: 'mov-import' }],
    ['permanent, but closed by a DIFFERENT movement', { outcome: 'permanent', closing_movement_id: 'mov-other' }],
    ['our movement id, but not outcome permanent', { outcome: 'returned', closing_movement_id: null }],
  ] as const)('CONTROL: attempt 1 errors WITHOUT committing, then the case is closed by someone else (%s) -> off-ramped late: no stamp, detached, no permanent', async (_label, closure) => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 1, onCase('n4'), {
      after: (patch) => Object.assign(m.cases.get('case-n4')!, {
        closed_at: '2026-11-02T00:30:00.000Z',
        outcome: closure.outcome,
        closing_movement_id: closure.closing_movement_id ?? patch?.closing_movement_id, // the last row: our own id under a non-permanent outcome
      }),
    })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })
    expect(caseWrites().filter((u) => idEq(u) === 'case-n4')).toEqual([
      expect.objectContaining({ matched: 0, failed: true }),
      expect.objectContaining({ matched: 0 }),
    ])
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: 'case closed before the notice was recorded; no letter sent' } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).not.toContain('awol.guard_permanent')
  })

  // R2-B1: the closure re-read is retried ONCE (the same one-retry convention as the stamp and the case write).
  it('(a) the re-read errors ONCE, the retry shows OUR closure -> it counts as sent: stamped, awol.permanent filed, a permanent guard, no failure and no unverified log', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 1, onCase('n4'), { commits: true })
    failOn('awol_cases', 'read', 1, onCase('n4'))

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    const filed = m.movements.find((r) => r.guard_id === 'guard-n4')!
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', closing_movement_id: filed.id, current_notice_sequence: 4 })
    expect(stamps().map(idEq).sort()).toEqual(['n4', 'nx'])
    expect(detached()).toEqual([])
    expect(eventFor('n4')).toEqual([])
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(['case-n4'])
    expect(m.createIasFromAwolCase).toHaveBeenCalledWith('case-n4', 'user-1', { auto: true })
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).toContain('awol.guard_permanent')
    expect(unverifiedLogs()).toEqual([])
    expect(console.error).not.toHaveBeenCalledWith('[awol-batch] case update failed', expect.anything())
  })

  it('(b) the re-read errors TWICE: the closure cannot be verified, so it is NOT a success: unstamped, detached, the fixed case-update message plus the constant code, not flagged unknown, no permanent; the residue is logged', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 1, onCase('n4'), { commits: true })
    failOn('awol_cases', 'read', 2, onCase('n4'))

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: CASE_UPDATE_FAILED, code: UNVERIFIED_CODE } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).not.toContain('awol.guard_permanent')
    expectUnverifiedLogged('n4')
  })

  // BOTH attempts error: the first (or the second) may still have committed, so the case is re-read once before the failed path is chosen.
  it('BOTH attempts error (replies lost) and the first committed: the re-read shows OUR closure -> it counts as sent: stamped, awol.permanent filed, a permanent guard, not failed', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 2, onCase('n4'), { commits: true })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0, unknownOutcome: 0, offRampedLate: 0 } })

    const filed = m.movements.find((r) => r.guard_id === 'guard-n4')!
    expect(caseWrites().filter((u) => idEq(u) === 'case-n4')).toEqual([
      expect.objectContaining({ matched: 1, failed: true }), // committed, reply lost
      expect.objectContaining({ matched: 0, failed: true }), // the retry: closed_at is set, and its reply was lost too
    ])
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'permanent', closing_movement_id: filed.id, current_notice_sequence: 4 })
    expect(stamps().map(idEq).sort()).toEqual(['n4', 'nx'])
    expect(detached()).toEqual([])
    expect(eventFor('n4')).toEqual([])
    expect(permanentEvents().map((e) => e.resourceId)).toEqual(['case-n4'])
    expect(m.createIasFromAwolCase).toHaveBeenCalledWith('case-n4', 'user-1', { auto: true })
    expect(m.notifyAdmins.mock.calls.map(([a]) => (a as { type: string }).type)).toContain('awol.guard_permanent')
  })

  it('BOTH attempts error and NOTHING committed (the re-read shows the case still open): today\'s failed path with the fixed message, unstamped, detached, no permanent', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 2, onCase('n4'))

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(m.cases.get('case-n4')).toMatchObject({ closed_at: null, outcome: null, current_notice_sequence: 3 })
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: CASE_UPDATE_FAILED } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
  })

  it('BOTH attempts error and the re-read ERRORS too: the accepted residue keeps the failed path and its fixed message (never a success)', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 2, onCase('n4'), { commits: true })
    failOn('awol_cases', 'read', 2, onCase('n4'))

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: CASE_UPDATE_FAILED, code: UNVERIFIED_CODE } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
    expectUnverifiedLogged('n4')
  })

  it('BOTH attempts error and the re-read shows ANOTHER closure (nothing of ours committed): off-ramped late, as for a zero-row retry', async () => {
    addNotice('n4', 4)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 2, onCase('n4'), { after: () => offRamp('n4') })

    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, unknownOutcome: 0, offRampedLate: 1 } })
    expect(m.cases.get('case-n4')).toMatchObject({ outcome: 'returned', closing_movement_id: 'mov-import' })
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n4'])
    expect(eventFor('n4')).toEqual([expect.objectContaining({ metadata: { sequence: 4, error: 'case closed before the notice was recorded; no letter sent' } })])
    expect(permanentEvents()).toEqual([])
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
  })

  it('seq 1 is idempotent and needs no re-read: attempt 1 commits (reply lost), the retry matches the still-open case and the notice is sent', async () => {
    addNotice('n1', 1)
    failOn('awol_cases', 'update', 1, onCase('n1'), { commits: true })
    failOn('awol_cases', 'read', 9, onCase('n1')) // a re-read would fail the notice: proves seq 1 never reads
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0, offRampedLate: 0 } })
    expect(stamps().map(idEq)).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: 1, closed_at: null })
  })
})

describe('the conditional case write itself', () => {
  it('seq 1 bumps with WHERE id AND closed_at IS NULL; seq 4 bumps AND closes in ONE update with the movement id', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    await approveBatch('batch-1')

    const [w1] = caseWrites().filter((u) => idEq(u) === 'case-n1')
    expect(w1.patch).toEqual({ current_notice_sequence: 1 })
    expect(w1.filters).toEqual(expect.arrayContaining([['eq', 'id', 'case-n1', undefined], ['is', 'closed_at', null, undefined]]))
    const w4 = caseWrites().filter((u) => idEq(u) === 'case-n4')
    expect(w4).toHaveLength(1) // ONE update, not a bump and then a close
    expect(w4[0].patch).toEqual({
      current_notice_sequence: 4,
      closed_at: expect.any(String),
      outcome: 'permanent',
      closing_movement_id: m.movements.find((r) => r.guard_id === 'guard-n4')!.id,
    })
    expect(w4[0].filters).toEqual(expect.arrayContaining([['is', 'closed_at', null, undefined]]))
  })

  it('the case write comes BEFORE the notice stamp for seq 1 and 4', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    await approveBatch('batch-1')
    for (const [notice, caseId] of [['n1', 'case-n1'], ['n4', 'case-n4']]) {
      const caseAt = m.updates.findIndex((u) => u.table === 'awol_cases' && idEq(u) === caseId)
      const stampAt = m.updates.findIndex((u) => u.table === 'awol_notices' && 'approved_at' in u.patch && idEq(u) === notice)
      expect(caseAt).toBeGreaterThanOrEqual(0)
      expect(stampAt).toBeGreaterThan(caseAt)
    }
  })

  it.each([1, 4] as const)('(viii) seq %i: the case write errors twice -> unstamped and detached, failed (not unknown); the NEXT batch reuses the movement and finishes', async (seq) => {
    addNotice('n1', seq)
    addNotice('nx', 1)
    failOn('awol_cases', 'update', 2, onCase('n1'))

    const first = await approveBatch('batch-1')
    expect(first).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0, offRampedLate: 0 } })
    expect(caseWrites().filter((u) => idEq(u) === 'case-n1')).toHaveLength(2) // one retry
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq - 1, closed_at: null })
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: 'The movement was filed but the case could not be updated, so no letter was sent for this notice. It is re-checked and finished at the next approval.' } })])
    expect(callsFor('guard-n1')).toHaveLength(1)

    // Next batch: the same notice comes back (the case is still open), the movement is reused.
    m.updates.length = 0
    m.notices = m.notices.filter((n) => n.id === 'n1')
    const second = await approveBatch('batch-2')
    expect(second).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(callsFor('guard-n1')).toHaveLength(1) // not filed again
    expect(m.movements.filter((r) => r.guard_id === 'guard-n1')).toHaveLength(1)
    expect(stamps().map(idEq)).toEqual(['n1'])
    expect(m.cases.get('case-n1')).toMatchObject({ current_notice_sequence: seq })
  })

  it.each([1, 4] as const)('seq %i: ONE case-write error is retried and then succeeds', async (seq) => {
    addNotice('n1', seq)
    failOn('awol_cases', 'update', 1, onCase('n1'))
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(caseWrites()).toHaveLength(2)
    expect(stamps().map(idEq)).toEqual(['n1'])
  })

  it('a stamp failure after the case write stays tolerated for seq 1 and 4 (the letter stays in the batch)', async () => {
    addNotice('n1', 1)
    addNotice('n4', 4)
    failOn('awol_notices', 'update', 4, ({ patch }) => !!patch && 'approved_at' in patch)
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0 } })
    expect(detached()).toEqual([])
  })
})

describe('(ix) seq 2 and 3 keep today\'s order: stamp, then bump; a stamp failure defers without a bump; no movement, no pre-check', () => {
  it('stamp then bump, submitMovement never called', async () => {
    addNotice('n2', 2)
    addNotice('n3', 3)
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 2, failed: 0 } })
    expect(m.submitMovement).not.toHaveBeenCalled()
    for (const [notice, caseId] of [['n2', 'case-n2'], ['n3', 'case-n3']]) {
      const stampAt = m.updates.findIndex((u) => u.table === 'awol_notices' && 'approved_at' in u.patch && idEq(u) === notice)
      const bumpAt = m.updates.findIndex((u) => u.table === 'awol_cases' && idEq(u) === caseId)
      expect(stampAt).toBeGreaterThanOrEqual(0)
      expect(bumpAt).toBeGreaterThan(stampAt)
    }
    expect(m.cases.get('case-n2')!.current_notice_sequence).toBe(2)
    expect(m.cases.get('case-n3')!.current_notice_sequence).toBe(3)
  })

  it('a stamp that fails twice defers the notice: failed, NO bump, detached', async () => {
    addNotice('n2', 2)
    addNotice('nx', 1)
    failOn('awol_notices', 'update', 2, ({ patch, filters }) => !!patch && 'approved_at' in patch && filters.some(([, col, a]) => col === 'id' && a === 'n2'))
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 1, unknownOutcome: 0 } })
    expect(caseWrites().filter((u) => idEq(u) === 'case-n2')).toEqual([])
    expect(m.cases.get('case-n2')!.current_notice_sequence).toBe(1)
    expect(detached()).toEqual(['n2'])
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
    expect(stamps().map(idEq)).toEqual(['n1'])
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
    expect(caseWrites().filter((u) => idEq(u) === 'case-n1')).toEqual([])
    expect(stamps().map(idEq)).toEqual(['nx'])
    expect(detached()).toEqual(['n1'])
    expect(eventFor('n1')).toEqual([expect.objectContaining({ metadata: { sequence: seq, error: CHANGED } })])
    expect(console.error).toHaveBeenCalledWith('[awol-batch] movement changed after filing', { noticeId: 'n1', code: 'movement_changed' })
    expect(m.createIasFromAwolCase).not.toHaveBeenCalled()
  })

  it.each([1, 4] as const)('CONTROL seq %i: the same batch with isDuplicate false stamps and bumps (the flag is the only difference)', async (seq) => {
    addNotice('n1', seq)
    seedMovement('n1', seq, { id: 'M1', review_status: 'needs_review', applied_to_status: false, created_at: BEFORE_EPISODE }, false)
    m.submitMovement.mockResolvedValue({ ok: true, id: 'M2', isDuplicate: false })
    const res = await approveBatch('batch-1')
    expect(res).toMatchObject({ ok: true, data: { approved: 1, failed: 0 } })
    expect(stamps().map(idEq)).toEqual(['n1'])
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
    expect(stamps()).toEqual([])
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
