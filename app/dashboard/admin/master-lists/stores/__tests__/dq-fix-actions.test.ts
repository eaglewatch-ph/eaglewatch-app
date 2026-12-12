// app/dashboard/admin/master-lists/stores/__tests__/dq-fix-actions.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requireAdmin, requireSectionEdit, createClient, logAuditEvent } = vi.hoisted(() => ({
  requireAdmin: vi.fn(), requireSectionEdit: vi.fn(), createClient: vi.fn(), logAuditEvent: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => h({ id: 'user-1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-05' }))

import { TERMINATION_COPY } from '@/lib/detachments/termination'
import { clearDutyWindow, undoClearDutyWindow, terminateDetachmentFromDq, undoTerminateDetachmentFromDq } from '../dq-fix-actions'

type Row = Record<string, unknown>
interface DbOpts {
  /** Runs right after a maybeSingle read resolves — simulates a concurrent writer. */
  afterRead?: (tables: Record<string, Row[]>) => void
  /** Updates match no rows (RLS denial / row vanished) while returning no error. */
  updatesHitNothing?: boolean
  /** Write ops that resolve with a PostgREST-style error and change nothing, as 'table:op'. */
  failWrites?: string[]
  /** Multi-row selects (not maybeSingle) on these tables resolve with a PostgREST-style error. */
  failReads?: string[]
  /** Like failReads, but only from the Nth multi-row select on the table (1-based) — a later re-read fails, the first succeeds. */
  failReadsFrom?: { table: string; nth: number }
  /** undo_detachment_status_batch reports every store as skipped (the store changed since). */
  undoSkips?: boolean | string
  /** A batch recorded before the test starts (the undo tests begin from an already-terminated store). */
  seedBatch?: { id: string; detId: string; prior: Row }
  /** set_guard_slot answers with a database error for these slot numbers. */
  failSlotRpc?: number[]
  /** Runs just before each set_guard_slot call evaluates its compare-and-swap — simulates a concurrent writer. */
  beforeSlotRpc?: (tables: Record<string, Row[]>, args: Record<string, unknown>) => void
  /** branch_guard_slot_phones (the gated phone reader) answers with a database error. */
  failPhoneRpc?: boolean
}
/** Tiny in-memory PostgREST stand-in: tables of rows; supports the chains the actions use. */
function makeDb(tables: Record<string, Row[]>, opts: DbOpts = {}) {
  const readCounts: Record<string, number> = {}
  const writes: { table: string; op: string; payload?: unknown; filters: [string, unknown][] }[] = []
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  // batch id -> what each store looked like before and right after the status RPC (so undo can restore it).
  const batches: Record<string, { detId: string; prior: Row; after: Row }[]> = {}
  if (opts.seedBatch) {
    const cur = (tables.detachments ?? []).find((r) => r.id === opts.seedBatch!.detId)
    batches[opts.seedBatch.id] = [{ detId: opts.seedBatch.detId, prior: opts.seedBatch.prior, after: cur ? { status: cur.status, end_date: cur.end_date ?? null } : {} }]
  }
  // Same AGGREGATE shapes the real RPCs return (one row; undo's per-store detail is a jsonb array).
  function rpc(fn: string, args: Record<string, unknown>) {
    rpcCalls.push({ fn, args })
    if (opts.failWrites?.includes(`rpc:${fn}`)) return Promise.resolve({ data: null, error: { message: 'boom' } })
    if (fn === 'set_detachment_status') {
      const rows = (tables.detachments ?? []).filter((r) => (args.p_ids as string[]).includes(r.id as string))
      let changed = 0, unchanged = 0, stale = 0
      batches.b1 = []
      for (const r of rows) {
        if (args.p_expected_status != null && r.status !== args.p_expected_status) { stale++; continue }
        if (r.status === args.p_status) { unchanged++; continue }
        batches.b1.push({ detId: r.id as string, prior: { status: r.status, end_date: r.end_date ?? null }, after: { status: args.p_status, end_date: args.p_end_date ?? null } })
        r.status = args.p_status; r.end_date = args.p_end_date ?? null
        changed++
      }
      return Promise.resolve({ data: [{ batch_id: 'b1', changed, unchanged, stale }], error: null })
    }
    if (fn === 'undo_detachment_status_batch') {
      const details = (batches[args.p_batch_id as string] ?? []).map((b) => {
        const r = (tables.detachments ?? []).find((x) => x.id === b.detId)
        const same = !!r && r.status === b.after.status && (r.end_date ?? null) === (b.after.end_date ?? null)
        if (!same || opts.undoSkips) return { detachment_id: b.detId, restored: false, reason: typeof opts.undoSkips === 'string' ? opts.undoSkips : 'changed since' }
        Object.assign(r!, b.prior)
        return { detachment_id: b.detId, restored: true, reason: null }
      })
      const restored = details.filter((d) => d.restored).length
      return Promise.resolve({ data: [{ restored, skipped: details.length - restored, details }], error: null })
    }
    if (fn === 'set_guard_slot') return Promise.resolve(setGuardSlot(args))
    // The gated phone reader (migration F1): rows only where the phone is non-null. The session client cannot select the column.
    if (fn === 'branch_guard_slot_phones') {
      const ids = args.p_detachment_ids as string[] | null
      const data = (tables.branch_guard_slots ?? [])
        .filter((r) => r.guard_phone != null && (!ids || ids.includes(r.detachment_id as string)))
        .map((r) => ({ detachment_id: r.detachment_id, slot_number: r.slot_number, guard_phone: r.guard_phone }))
      const result = opts.failPhoneRpc ? { data: null, error: { message: 'boom' } } : { data, error: null }
      const b = { order: () => b, range: () => b, then: (res: (v: unknown) => unknown) => Promise.resolve(result).then(res) }
      return b
    }
    return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } })
  }
  // Stand-in for public.set_guard_slot (supabase/migrations/20261212100000_guard_slot_atomic_writes.sql): optional
  // compare-and-swap on the stored identity (absent row = all NULL), normalised target, and the guard_slot_history
  // row written by the function ITSELF ('remove' only for a named/phoned guard, 'assign' into an empty slot).
  function setGuardSlot(args: Record<string, unknown>) {
    if (opts.failSlotRpc?.includes(args.p_slot as number)) return { data: null, error: { message: 'boom' } }
    opts.beforeSlotRpc?.(tables, args)
    const rows = (tables.branch_guard_slots ??= [])
    const row = rows.find((r) => r.detachment_id === args.p_detachment_id && r.slot_number === args.p_slot)
    const norm = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
    const name = norm(args.p_name), phone = norm(args.p_phone), emp = (args.p_employee_id as string | null) ?? null
    if (args.p_check_current
      && ((row?.employee_id ?? null) !== (args.p_cur_employee_id ?? null)
        || (row?.guard_name ?? null) !== (args.p_cur_name ?? null)
        || (row?.guard_phone ?? null) !== (args.p_cur_phone ?? null))) return { data: 'stale', error: null }
    const history = (tables.guard_slot_history ??= [])
    const named = !!(row?.guard_name || row?.guard_phone)
    if (name === null && phone === null && emp === null) {
      if (!row) return { data: 'unchanged', error: null }
      tables.branch_guard_slots = rows.filter((r) => r !== row)
      if (named) {
        history.push({ detachment_id: args.p_detachment_id, slot_number: args.p_slot, action: 'remove',
          old_employee_id: row.employee_id, old_guard_name: row.guard_name, old_guard_phone: row.guard_phone,
          new_employee_id: null, new_guard_name: null, new_guard_phone: null, changed_by: 'rpc-auth-uid' })
      }
      return { data: 'cleared', error: null }
    }
    const old = { employee_id: row?.employee_id ?? null, guard_name: row?.guard_name ?? null, guard_phone: row?.guard_phone ?? null }
    if (row) Object.assign(row, { guard_name: name, guard_phone: phone, employee_id: emp })
    else rows.push({ id: `new-${args.p_slot}`, detachment_id: args.p_detachment_id, slot_number: args.p_slot, guard_name: name, guard_phone: phone, employee_id: emp })
    history.push({ detachment_id: args.p_detachment_id, slot_number: args.p_slot, action: !row || !named ? 'assign' : 'reassign',
      old_employee_id: old.employee_id, old_guard_name: old.guard_name, old_guard_phone: old.guard_phone,
      new_employee_id: emp, new_guard_name: name, new_guard_phone: phone, changed_by: 'rpc-auth-uid' })
    return { data: 'saved', error: null }
  }
  function from(table: string) {
    const filters: [string, unknown][] = []
    let op: 'select' | 'update' | 'delete' | 'insert' = 'select'
    let payload: unknown
    let selCols: string | undefined
    // `.is(col, null)` is stored as [col, null] and matches NULL (or absent) values.
    const match = (r: Row) => filters.every(([k, v]) => (v === null ? r[k] == null : Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
    const q: Record<string, unknown> = {
      select: (cols?: string) => { selCols = cols; return q },
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q },
      order: () => q,
      is: (k: string, v: null) => { filters.push([k, v]); return q },
      in: (k: string, v: unknown[]) => { filters.push([k, v]); return q },
      update: (p: unknown) => { op = 'update'; payload = p; return q },
      delete: () => { op = 'delete'; return q },
      insert: (p: unknown) => { op = 'insert'; payload = p; return q },
      maybeSingle: () => {
        const found = (tables[table] ?? []).find(match)
        const snapshot = found ? { ...found } : null
        opts.afterRead?.(tables)
        return Promise.resolve({ data: snapshot, error: null })
      },
      then: (res: (v: unknown) => unknown) => {
        const rows = tables[table] ?? []
        if (op === 'select') {
          readCounts[table] = (readCounts[table] ?? 0) + 1
          if (opts.failReadsFrom?.table === table && readCounts[table] >= opts.failReadsFrom.nth) return Promise.resolve(res({ data: null, error: { message: 'boom' } }))
          if (opts.failReads?.includes(table)) return Promise.resolve(res({ data: null, error: { message: 'boom' } }))
          // Like PostgREST, a column list projects the rows (only the named columns come back).
          const cols = selCols && selCols !== '*' ? selCols.split(',').map((c) => c.trim()) : null
          const out = rows.filter(match).map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r))
          return Promise.resolve(res({ data: out, error: null }))
        }
        writes.push({ table, op, payload, filters: [...filters] })
        if (opts.failWrites?.includes(`${table}:${op}`)) return Promise.resolve(res({ data: null, error: { message: 'boom' } }))
        if (op === 'update') {
          const hit = opts.updatesHitNothing ? [] : rows.filter(match)
          hit.forEach((r) => Object.assign(r, payload))
          return Promise.resolve(res({ data: hit.map((r) => ({ id: r.id })), error: null }))
        }
        if (op === 'delete') {
          // Like PostgREST: `.delete().select(cols)` returns the rows it removed (projected to cols).
          const gone = rows.filter(match)
          tables[table] = rows.filter((r) => !match(r))
          const cols = selCols?.split(',').map((c) => c.trim())
          const data = selCols == null ? null : gone.map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c]])) : r))
          return Promise.resolve(res({ data, error: null }))
        }
        const add = Array.isArray(payload) ? payload : [payload]; tables[table] = [...rows, ...(add as Row[])]
        return Promise.resolve(res({ data: null, error: null }))
      },
    }
    return q
  }
  return { client: { from, rpc }, writes, tables, rpcCalls }
}

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue({ userId: 'user-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
})

describe('clearDutyWindow', () => {
  it('clears the shift, audits, and returns an undo token with the prior times', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }] })
    createClient.mockResolvedValue(db.client)
    const res = await clearDutyWindow({ detId: 'd', shift: 'night' })
    expect(res).toMatchObject({ ok: true })
    expect(db.tables.detachments[0]).toMatchObject({ duty_ns_start: null, duty_ns_end: null, duty_ds_start: '06:00:00' })
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.duty_window_clear', resourceId: 'd' }))
    const token = (res as { undo: { token: string } }).undo.token
    expect(JSON.parse(token)).toEqual({ detId: 'd', shift: 'night', start: '18:00:00', end: '06:00:00' })
  })

  it('refuses when the window is already blank (changed in another tab)', async () => {
    createClient.mockResolvedValue(makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }] }).client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day' })).toEqual({ ok: false, error: 'That window is already blank.' })
  })

  it('denies without master-lists edit', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    expect(await clearDutyWindow({ detId: 'd', shift: 'day' })).toEqual({ ok: false, error: 'No edit access.' })
  })

  it('does not report success (or audit, or hand out an undo) when the update changed 0 rows', async () => {
    const db = makeDb(
      { detachments: [{ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }] },
      { updatesHitNothing: true },
    )
    createClient.mockResolvedValue(db.client)
    const res = await clearDutyWindow({ detId: 'd', shift: 'day' })
    expect(res).toMatchObject({ ok: false })
    expect(res).not.toHaveProperty('undo')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('clearDutyWindow expected (stale-dialog guard)', () => {
  const row = () => ({ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })
  it('proceeds when expected matches (HH:MM vs stored HH:MM:SS)', async () => {
    const db = makeDb({ detachments: [row()] })
    createClient.mockResolvedValue(db.client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day', expected: { start: '06:00', end: '18:00' } })).toMatchObject({ ok: true })
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: null, duty_ds_end: null })
  })
  it('treats null and empty string as the same blank', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day', expected: { start: '06:00', end: '' } })).toMatchObject({ ok: true })
  })
  it('refuses a mismatch without writing, auditing or handing out an undo', async () => {
    const db = makeDb({ detachments: [row()] })
    createClient.mockResolvedValue(db.client)
    const res = await clearDutyWindow({ detId: 'd', shift: 'day', expected: { start: '07:00', end: '18:00' } })
    expect(res).toEqual({ ok: false, error: 'The window was changed since — reload and try again.' })
    expect(db.writes).toEqual([])
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('refuses when the dialog saw a window but the row is now blank', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day', expected: { start: '06:00', end: '18:00' } }))
      .toEqual({ ok: false, error: 'The window was changed since — reload and try again.' })
  })
  it('omitting expected behaves as before (unguarded)', async () => {
    createClient.mockResolvedValue(makeDb({ detachments: [row()] }).client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day' })).toMatchObject({ ok: true })
  })
})

describe('clearDutyWindow compare-and-set', () => {
  it('does not wipe a window that was edited between the read and the write', async () => {
    const db = makeDb(
      { detachments: [{ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }] },
      { afterRead: (tables) => { Object.assign(tables.detachments[0], { duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' }) } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await clearDutyWindow({ detId: 'd', shift: 'day' })
    expect(res).toEqual({ ok: false, error: 'The window was changed since — reload and try again.' })
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('compares per column: .eq when set, .is null when blank', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await clearDutyWindow({ detId: 'd', shift: 'day' })).toMatchObject({ ok: true })
    expect(db.writes[0].filters).toEqual(expect.arrayContaining([['id', 'd'], ['duty_ds_start', '06:00:00'], ['duty_ds_end', null]]))
  })
})

describe('undoClearDutyWindow', () => {
  it('rejects a token whose start and end are both null', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await undoClearDutyWindow({ token: JSON.stringify({ detId: 'd', shift: 'day', start: null, end: null }) }))
      .toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(db.writes).toEqual([])
  })
  it('restores only while the shift is still blank', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }] })
    createClient.mockResolvedValue(db.client)
    const token = JSON.stringify({ detId: 'd', shift: 'day', start: '06:00:00', end: '18:00:00' })
    expect(await undoClearDutyWindow({ token })).toMatchObject({ ok: true })
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.duty_window_clear_undo', resourceId: 'd' }))
  })
  it('skips (no clobber) when someone re-set the window meanwhile', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: '07:00:00', duty_ds_end: '19:00:00', duty_ns_start: null, duty_ns_end: null }] })
    createClient.mockResolvedValue(db.client)
    const res = await undoClearDutyWindow({ token: JSON.stringify({ detId: 'd', shift: 'day', start: '06:00:00', end: '18:00:00' }) })
    expect(res).toEqual({ ok: false, error: 'The window was changed since — undo skipped.' })
    expect(db.tables.detachments[0].duty_ds_start).toBe('07:00:00')
    expect(db.writes).toEqual([])
  })
  it('write itself is conditional on both columns being NULL', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }] })
    createClient.mockResolvedValue(db.client)
    await undoClearDutyWindow({ token: JSON.stringify({ detId: 'd', shift: 'night', start: '18:00:00', end: '06:00:00' }) })
    expect(db.writes).toHaveLength(1)
    expect(db.writes[0].filters).toEqual(expect.arrayContaining([['id', 'd'], ['duty_ns_start', null], ['duty_ns_end', null]]))
  })
  it('does not clobber a re-set that lands between the read and the write', async () => {
    const db = makeDb(
      { detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }] },
      { afterRead: (tables) => { Object.assign(tables.detachments[0], { duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' }) } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await undoClearDutyWindow({ token: JSON.stringify({ detId: 'd', shift: 'day', start: '06:00:00', end: '18:00:00' }) })
    expect(res).toEqual({ ok: false, error: 'The window was changed since — undo skipped.' })
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('denies without master-lists edit', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    expect(await undoClearDutyWindow({ token: '{}' })).toEqual({ ok: false, error: 'No edit access.' })
  })
  it('rejects a malformed token without throwing', async () => {
    createClient.mockResolvedValue(makeDb({ detachments: [] }).client)
    expect(await undoClearDutyWindow({ token: '{nope' })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoClearDutyWindow({ token: JSON.stringify({ detId: 'd', shift: 'evening', start: 'x', end: 'y' }) })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoClearDutyWindow({ token: 'null' })).toEqual({ ok: false, error: 'Invalid undo token.' })
  })
  it('rejects a token whose non-null start/end is not a time, without writing', async () => {
    const db = makeDb({ detachments: [{ id: 'd', duty_ds_start: null, duty_ds_end: null }] })
    createClient.mockResolvedValue(db.client)
    const bad = (start: unknown, end: unknown) => JSON.stringify({ detId: 'd', shift: 'day', start, end })
    for (const tok of [bad('banana', '18:00'), bad('06:00', '25:00'), bad('06:00', '18:00:99'), bad('06:00', ''), bad('6:00', '18:00')]) {
      expect(await undoClearDutyWindow({ token: tok })).toEqual({ ok: false, error: 'Invalid undo token.' })
    }
    expect(db.writes).toEqual([])
    expect(db.tables.detachments[0]).toMatchObject({ duty_ds_start: null, duty_ds_end: null })
    // HH:MM and HH:MM:SS (a stored time) are both accepted
    expect(await undoClearDutyWindow({ token: bad('06:00:00', '18:00') })).toMatchObject({ ok: true })
  })
})

const SLOTS = () => [
  { id: 's2', detachment_id: 'n', slot_number: 2, guard_name: 'Dimiti, Kazuba A.', guard_phone: '0936', employee_id: 'e2' },
  { id: 's3', detachment_id: 'n', slot_number: 3, guard_name: 'Yamice, Zumiya C.', guard_phone: '0910', employee_id: 'e3' },
]

describe('terminateDetachmentFromDq', () => {
  it('sets status + end_date through the status RPC, clears slots (set_guard_slot writes the history), audits, returns undo', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'single_post', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, message: 'Store terminated · 2 slots cleared' })
    expect(res).not.toHaveProperty('partial')
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['set_detachment_status', 'branch_guard_slot_phones', 'set_guard_slot', 'set_guard_slot'])
    expect(db.rpcCalls[0].args).toMatchObject({ p_ids: ['n'], p_status: 'terminated', p_end_date: '2026-09-14', p_expected_status: 'single_post' })
    expect(db.writes.filter((w) => w.table === 'detachments')).toEqual([]) // no direct UPDATE any more
    expect(db.tables.detachments[0]).toMatchObject({ status: 'terminated', end_date: '2026-09-14' })
    expect(db.tables.branch_guard_slots).toEqual([])
    expect(db.tables.guard_slot_history).toHaveLength(2)
    expect(db.tables.guard_slot_history[0]).toMatchObject({ action: 'remove', old_guard_name: 'Dimiti, Kazuba A.' })
    expect(requireSectionEdit).toHaveBeenCalledWith('clients')
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.dq_terminate', resourceId: 'n',
      metadata: expect.objectContaining({ from: 'single_post', to: 'terminated', end_date: '2026-09-14', batch_id: 'b1', slots_cleared: 2 }) }))
    const tok = JSON.parse((res as { undo: { token: string } }).undo.token)
    expect(tok).toMatchObject({ detId: 'n', batchId: 'b1' })
    expect(tok.slots).toHaveLength(2)
    expect(tok).not.toHaveProperty('priorStatus')
    // The undo token carries the phones (read through the gated RPC): they are the restore's compare-and-swap expectation.
    expect(tok.slots.map((x: { slot_number: number; guard_phone: string | null }) => [x.slot_number, x.guard_phone])).toEqual([[2, '0936'], [3, '0910']])
    // The CAS of each clear expects the phone the RPC returned, and no read of the table selects a phone column.
    expect(db.rpcCalls.filter((c) => c.fn === 'set_guard_slot').map((c) => c.args.p_cur_phone)).toEqual(['0936', '0910'])
    expect(db.rpcCalls.find((c) => c.fn === 'branch_guard_slot_phones')!.args).toEqual({ p_detachment_ids: ['n'] })
  })

  it('an unreadable phone (the gated RPC fails) clears NOTHING and reports the slots as not cleared', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] }, { failPhoneRpc: true })
    createClient.mockResolvedValue(db.client)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · slots could not be cleared' })
    expect(db.rpcCalls.filter((c) => c.fn === 'set_guard_slot')).toEqual([])
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots).toEqual([])
  })

  it('clears EACH slot through set_guard_slot as a compare-and-swap on the identity it read (per-slot advisory lock)', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(db.rpcCalls.filter((c) => c.fn === 'set_guard_slot').map((c) => c.args)).toEqual([
      { p_detachment_id: 'n', p_slot: 2, p_name: null, p_phone: null, p_employee_id: null,
        p_check_current: true, p_cur_employee_id: 'e2', p_cur_name: 'Dimiti, Kazuba A.', p_cur_phone: '0936' },
      { p_detachment_id: 'n', p_slot: 3, p_name: null, p_phone: null, p_employee_id: null,
        p_check_current: true, p_cur_employee_id: 'e3', p_cur_name: 'Yamice, Zumiya C.', p_cur_phone: '0910' },
    ])
  })

  it('no longer writes branch_guard_slots or guard_slot_history itself (the RPC does, atomically)', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(db.writes.filter((w) => w.table === 'guard_slot_history')).toEqual([])
    expect(db.writes.filter((w) => w.table === 'branch_guard_slots')).toEqual([])
    expect(db.tables.guard_slot_history).toHaveLength(2) // ...but the history is there, written by the RPC
  })

  it('a slot that changed meanwhile is skipped, reported, marks the result partial and stays OUT of the undo snapshot', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { beforeSlotRpc: (t, a) => { if (a.p_slot === 3) t.branch_guard_slots.find((r) => r.slot_number === 3)!.guard_name = 'Replacement, New G.' } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · 1 slot cleared · 1 slot changed meanwhile, not cleared' })
    expect(db.tables.branch_guard_slots.map((r) => [r.slot_number, r.guard_name])).toEqual([[3, 'Replacement, New G.']])
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots).toEqual([
      { slot_number: 2, guard_name: 'Dimiti, Kazuba A.', guard_phone: '0936', employee_id: 'e2' },
    ])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_cleared: 1, slots_changed: 1 }) }))
  })

  it('an RPC error on one slot marks the result partial, leaves that slot out of the snapshot and still clears the rest', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { failSlotRpc: [2] },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · 1 slot cleared · slots could not be cleared' })
    expect((res as { message: string }).message).not.toMatch(/boom/)
    expect(db.tables.branch_guard_slots.map((r) => r.slot_number)).toEqual([2])
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots.map((s: { slot_number: number }) => s.slot_number)).toEqual([3])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_cleared: 1, slots_clear_failed: true }) }))
  })

  it('a slot saved mid-loop into a slot that was EMPTY at the read is reported as changed meanwhile, partial, and left out of the snapshot', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { beforeSlotRpc: (t, a) => {
        // A guard is saved into slot 4 (no row at the read) while slot 2 is being cleared.
        if (a.p_slot === 2) t.branch_guard_slots.push({ id: 's4', detachment_id: 'n', slot_number: 4, guard_name: 'Late, Newcomer B.', guard_phone: '0999', employee_id: 'e4' })
      } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · 2 slots cleared · 1 slot changed meanwhile, not cleared' })
    expect(db.tables.branch_guard_slots.map((r) => [r.slot_number, r.guard_name])).toEqual([[4, 'Late, Newcomer B.']])
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots.map((s: { slot_number: number }) => s.slot_number)).toEqual([2, 3])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_cleared: 2, slots_changed: 1 }) }))
  })

  it('a slot already counted as changed meanwhile (stale) is not counted twice by the re-read', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { beforeSlotRpc: (t, a) => { if (a.p_slot === 3) t.branch_guard_slots.find((r) => r.slot_number === 3)!.guard_name = 'Replacement, New G.' } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · 1 slot cleared · 1 slot changed meanwhile, not cleared' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_changed: 1 }) }))
  })

  it('a slot whose RPC errored (already reported as failed) is not also reported as changed meanwhile', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { failSlotRpc: [2] },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect((res as { message: string }).message).not.toMatch(/changed meanwhile/)
  })

  it('a clean run (nothing left after the loop) makes no false partial', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, message: 'Store terminated · 2 slots cleared' })
    expect(res).not.toHaveProperty('partial')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.not.objectContaining({ slots_changed: expect.anything(), slots_clear_failed: true }) }))
  })

  it('an error on the re-read after the loop marks the result partial (slots could not be verified) without losing the cleared slots', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { failReadsFrom: { table: 'branch_guard_slots', nth: 2 } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · 2 slots cleared · slots could not be cleared' })
    expect((res as { message: string }).message).not.toMatch(/boom/)
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots).toHaveLength(2)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_cleared: 2, slots_clear_failed: true }) }))
  })

  it("an 'unchanged' answer (an all-empty slot row vanished meanwhile) still counts as cleared", async () => {
    // 'unchanged' is reachable only for a slot whose name, phone and employee were all NULL: the compare-and-swap then passes
    // for an absent row too, and there is nothing to clear. The hook deletes the row without touching the call's arguments.
    const db = makeDb(
      {
        detachments: [{ id: 'n', status: 'operational', end_date: null }],
        branch_guard_slots: [SLOTS()[0], { id: 's3', detachment_id: 'n', slot_number: 3, guard_name: null, guard_phone: null, employee_id: null }],
        guard_slot_history: [],
      },
      { beforeSlotRpc: (t, a) => { if (a.p_slot === 3) t.branch_guard_slots = t.branch_guard_slots.filter((r) => r.slot_number !== 3) } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, message: 'Store terminated · 2 slots cleared' })
    expect(res).not.toHaveProperty('partial')
    expect(db.rpcCalls.find((c) => c.fn === 'set_guard_slot' && c.args.p_slot === 3)?.args.p_check_current).toBe(true)
    expect(db.tables.branch_guard_slots).toEqual([])
    // Only the named guard left a history line; the all-empty slot is in the undo snapshot (restoring an empty row is a no-op).
    expect(db.tables.guard_slot_history).toHaveLength(1)
  })

  it('writes history only for slots that held a guard (clearSlot rule)', async () => {
    const db = makeDb({
      detachments: [{ id: 'n', status: 'operational', end_date: null }],
      branch_guard_slots: [{ id: 'a', detachment_id: 'n', slot_number: 1, guard_name: null, guard_phone: null, employee_id: null }, ...SLOTS()],
      guard_slot_history: [],
    })
    createClient.mockResolvedValue(db.client)
    await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(db.tables.branch_guard_slots).toEqual([])
    expect(db.tables.guard_slot_history).toHaveLength(2)
  })

  it('does not require master-lists or touch slots when clearSlots is false', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false })
    expect(requireSectionEdit).not.toHaveBeenCalledWith('master-lists')
    expect(db.tables.branch_guard_slots).toHaveLength(2)
  })

  it('refuses an already-terminated store, a future date and a bad date', async () => {
    createClient.mockResolvedValue(makeDb({ detachments: [{ id: 'n', status: 'terminated', end_date: '2026-09-14' }] }).client)
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false })).toEqual({ ok: false, error: 'This store is already terminated.' })
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-10-06', clearSlots: false })).toEqual({ ok: false, error: "The termination date can't be after today." })
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '14/09/2026', clearSlots: false })).toEqual({ ok: false, error: 'The termination date must be a real date.' })
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-02-30', clearSlots: false })).toEqual({ ok: false, error: 'The termination date must be a real date.' })
  })

  it("accepts an end date of exactly today (the boundary is inclusive)", async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-10-05', clearSlots: false })).toMatchObject({ ok: true })
    expect(db.tables.detachments[0]).toMatchObject({ status: 'terminated', end_date: '2026-10-05' })
  })

  it("refuses an end date before the store's start date, without calling the RPC or touching slots", async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null, start_date: '2026-09-20' }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toEqual({ ok: false, error: "The termination date can't be before the store's start date." })
    expect(db.rpcCalls).toEqual([])
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('accepts an end date equal to the start date', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null, start_date: '2026-09-14' }] })
    createClient.mockResolvedValue(db.client)
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false })).toMatchObject({ ok: true })
  })

  it('denies without clients edit', async () => {
    requireSectionEdit.mockImplementation(async (k: string) => (k === 'clients' ? { ok: false, error: 'No edit access.' } : { ok: true }))
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false })).toEqual({ ok: false, error: 'No edit access.' })
  })

  it('denies slot clearing without master-lists edit, before touching the store', async () => {
    requireSectionEdit.mockImplementation(async (k: string) => (k === 'master-lists' ? { ok: false, error: 'No slot access.' } : { ok: true }))
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }] })
    createClient.mockResolvedValue(db.client)
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })).toEqual({ ok: false, error: 'No slot access.' })
    expect(db.writes).toEqual([])
    expect(db.rpcCalls).toEqual([])
  })

  it('status guard: a store changed between the read and the update is not terminated (RPC says stale, no slot delete)', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { afterRead: (tables) => { tables.detachments[0].status = 'terminated' } },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toEqual({ ok: false, error: TERMINATION_COPY.stale })
    expect(db.rpcCalls[0].args).toMatchObject({ p_expected_status: 'operational' })
    expect(db.tables.detachments[0].end_date).toBeNull()
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(db.writes.filter((w) => w.table === 'branch_guard_slots')).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('reports a failed slot read honestly: still terminated + undo, no RPC, no history, no "cleared" claim', async () => {
    const db = makeDb(
      { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] },
      { failReads: ['branch_guard_slots'] },
    )
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store terminated · slots could not be cleared' })
    expect((res as { message: string }).message).not.toMatch(/\d slots? cleared/)
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(db.tables.guard_slot_history).toEqual([])
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['set_detachment_status'])
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots).toEqual([])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_cleared: 0, slots_clear_failed: true }) }))
  })

  it('derives undo slots and the count from what the RPC reported cleared', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots).toEqual([
      { slot_number: 2, guard_name: 'Dimiti, Kazuba A.', guard_phone: '0936', employee_id: 'e2' },
      { slot_number: 3, guard_name: 'Yamice, Zumiya C.', guard_phone: '0910', employee_id: 'e3' },
    ])
  })

  it('a slot that appeared mid-flight is cleared and in the token, count matches', async () => {
    const tables = { detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] as Row[] }
    const db = makeDb(tables, {
      afterRead: (t) => { t.branch_guard_slots.push({ id: 's9', detachment_id: 'n', slot_number: 9, guard_name: 'Late, Guard', guard_phone: null, employee_id: null }) },
    })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: true, message: 'Store terminated · 3 slots cleared' })
    expect(db.tables.branch_guard_slots).toEqual([])
    expect(JSON.parse((res as { undo: { token: string } }).undo.token).slots.map((s: { slot_number: number }) => s.slot_number)).toEqual([2, 3, 9])
    expect(db.tables.guard_slot_history).toHaveLength(3)
  })

  it('does not flag history when it was recorded', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(logAuditEvent.mock.calls[0][0].metadata).not.toHaveProperty('history_failed')
  })

  describe('expectedStatus (stale-dialog guard)', () => {
    it('proceeds when it matches the status read', async () => {
      const db = makeDb({ detachments: [{ id: 'n', status: 'single_post', end_date: null }] })
      createClient.mockResolvedValue(db.client)
      expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false, expectedStatus: 'single_post' })).toMatchObject({ ok: true })
    })
    it('refuses a mismatch without writing or auditing', async () => {
      const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
      createClient.mockResolvedValue(db.client)
      const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true, expectedStatus: 'single_post' })
      expect(res).toEqual({ ok: false, error: TERMINATION_COPY.stale })
      expect(db.writes).toEqual([])
      expect(db.rpcCalls).toEqual([])
      expect(db.tables.branch_guard_slots).toHaveLength(2)
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('omitting it behaves as before', async () => {
      createClient.mockResolvedValue(makeDb({ detachments: [{ id: 'n', status: 'single_post', end_date: null }] }).client)
      expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: false })).toMatchObject({ ok: true })
    })
  })

  it('does not report success when the status RPC errors (raw DB text never reaches the user)', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] }, { failWrites: ['rpc:set_detachment_status'] })
    createClient.mockResolvedValue(db.client)
    const res = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).not.toMatch(/boom/)
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('treats a no-change RPC result (changed 0) as stale: no slot delete, no audit', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'operational', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    db.client.rpc = async () => ({ data: [{ batch_id: 'b1', changed: 0, unchanged: 1, stale: 0 }], error: null })
    createClient.mockResolvedValue(db.client)
    expect(await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })).toEqual({ ok: false, error: TERMINATION_COPY.stale })
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('undoTerminateDetachmentFromDq', () => {
  const token = (over: Record<string, unknown> = {}) => JSON.stringify({
    detId: 'n', batchId: 'b1',
    slots: SLOTS().map(({ id: _id, detachment_id: _d, ...s }) => s), ...over,
  })
  // The store was terminated earlier (batch b1 recorded its single_post / undated prior state).
  const SEED = { id: 'b1', detId: 'n', prior: { status: 'single_post', end_date: null } }
  const terminated = () => [{ id: 'n', status: 'terminated', end_date: '2026-09-14' }]
  it('restores the store through the undo RPC (by batch id) and puts slots back through set_guard_slot (assign history)', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED })
    createClient.mockResolvedValue(db.client)
    const full = await undoTerminateDetachmentFromDq({ token: token() })
    expect(full).toMatchObject({ ok: true, message: 'Store restored · 2 slots back' })
    expect(full).not.toHaveProperty('partial')
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['undo_detachment_status_batch', 'set_guard_slot', 'set_guard_slot'])
    expect(db.rpcCalls[0].args).toEqual({ p_batch_id: 'b1' })
    expect(db.writes.filter((w) => w.table === 'detachments')).toEqual([]) // no direct UPDATE any more
    expect(db.tables.detachments[0]).toMatchObject({ status: 'single_post', end_date: null })
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    expect(db.tables.guard_slot_history).toHaveLength(2)
    expect(db.tables.guard_slot_history.every((h) => h.action === 'assign')).toBe(true)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'detachment.dq_terminate_undo', resourceId: 'n',
      metadata: expect.objectContaining({ batch_id: 'b1', slots_restored: 2 }) }))
  })
  it('round trip: the token a terminate returns, fed to undo, restores the store and slots; both audits share the batch id', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'single_post', end_date: null }], branch_guard_slots: SLOTS(), guard_slot_history: [] })
    createClient.mockResolvedValue(db.client)
    const term = await terminateDetachmentFromDq({ detId: 'n', endDate: '2026-09-14', clearSlots: true })
    expect(term).toMatchObject({ ok: true })
    expect(db.tables.detachments[0]).toMatchObject({ status: 'terminated', end_date: '2026-09-14' })
    expect(db.tables.branch_guard_slots).toEqual([])
    const undone = await undoTerminateDetachmentFromDq({ token: (term as { undo: { token: string } }).undo.token })
    expect(undone).toMatchObject({ ok: true, message: 'Store restored · 2 slots back' })
    expect(db.rpcCalls.map((c) => c.fn)).toEqual(['set_detachment_status', 'branch_guard_slot_phones', 'set_guard_slot', 'set_guard_slot', 'undo_detachment_status_batch', 'set_guard_slot', 'set_guard_slot'])
    expect(db.tables.detachments[0]).toMatchObject({ status: 'single_post', end_date: null })
    expect(db.tables.branch_guard_slots).toHaveLength(2)
    const audits = logAuditEvent.mock.calls.map((c) => c[0] as { action: string; metadata: { batch_id?: string } })
    expect(audits.find((a) => a.action === 'detachment.dq_terminate')?.metadata.batch_id).toBe('b1')
    expect(audits.find((a) => a.action === 'detachment.dq_terminate_undo')?.metadata.batch_id).toBe('b1')
  })
  it('restores each slot as a save with p_check_current and an expected-EMPTY identity (replaces the occupancy pre-read + raw insert)', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED })
    createClient.mockResolvedValue(db.client)
    await undoTerminateDetachmentFromDq({ token: token() })
    expect(db.rpcCalls.filter((c) => c.fn === 'set_guard_slot').map((c) => c.args)).toEqual([
      { p_detachment_id: 'n', p_slot: 2, p_name: 'Dimiti, Kazuba A.', p_phone: '0936', p_employee_id: 'e2',
        p_check_current: true, p_cur_employee_id: null, p_cur_name: null, p_cur_phone: null },
      { p_detachment_id: 'n', p_slot: 3, p_name: 'Yamice, Zumiya C.', p_phone: '0910', p_employee_id: 'e3',
        p_check_current: true, p_cur_employee_id: null, p_cur_name: null, p_cur_phone: null },
    ])
    expect(db.writes.filter((w) => w.table === 'guard_slot_history' || w.table === 'branch_guard_slots')).toEqual([]) // no direct writes
    expect(db.tables.guard_slot_history).toHaveLength(2)
  })
  it('an all-empty snapshot slot (RPC answers unchanged) counts as restored: nothing to put back, no row, no history', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED })
    createClient.mockResolvedValue(db.client)
    const empty = { slot_number: 1, guard_name: null, guard_phone: null, employee_id: null }
    const full = { slot_number: 2, guard_name: 'Dimiti, Kazuba A.', guard_phone: '0936', employee_id: 'e2' }
    const res = await undoTerminateDetachmentFromDq({ token: token({ slots: [empty, full] }) })
    expect(res).toMatchObject({ ok: true, message: 'Store restored · 2 slots back' })
    expect(res).not.toHaveProperty('partial')
    expect(db.tables.branch_guard_slots.map((s) => s.slot_number)).toEqual([2])
    expect(db.tables.guard_slot_history).toHaveLength(1)
    expect(db.tables.guard_slot_history[0]).toMatchObject({ slot_number: 2, action: 'assign' })
  })
  it('a stale answer (the slot was taken meanwhile) is skipped and never overwritten', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] },
      { seedBatch: SEED, beforeSlotRpc: (t, a) => { if (a.p_slot === 3) t.branch_guard_slots.push({ id: 'z', detachment_id: 'n', slot_number: 3, guard_name: 'Taken, Late G.', guard_phone: null, employee_id: null }) } })
    createClient.mockResolvedValue(db.client)
    const res = await undoTerminateDetachmentFromDq({ token: token() })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store restored · 1 slot back · 1 slot skipped (taken or failed)' })
    expect(db.tables.branch_guard_slots.find((s) => s.slot_number === 3)!.guard_name).toBe('Taken, Late G.')
    expect(db.tables.guard_slot_history).toHaveLength(1)
  })
  it('skips a slot number that is now occupied', async () => {
    const db = makeDb({ detachments: terminated(),
      branch_guard_slots: [{ id: 'x', detachment_id: 'n', slot_number: 2, guard_name: 'New Guard', guard_phone: null, employee_id: 'e9' }], guard_slot_history: [] }, { seedBatch: SEED })
    createClient.mockResolvedValue(db.client)
    const res = await undoTerminateDetachmentFromDq({ token: token() })
    expect(res).toMatchObject({ ok: true, partial: true, message: expect.stringMatching(/1 slot skipped/) })
    expect(db.tables.branch_guard_slots.find((s) => s.slot_number === 2)!.guard_name).toBe('New Guard')
  })
  it('does not count a failed set_guard_slot call as restored (and writes no history for it)', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] },
      { seedBatch: SEED, failSlotRpc: [2, 3] })
    createClient.mockResolvedValue(db.client)
    const res = await undoTerminateDetachmentFromDq({ token: token() })
    expect(res).toMatchObject({ ok: true, message: expect.stringMatching(/2 slots skipped/) })
    expect((res as { message: string }).message).not.toMatch(/back/)
    expect(db.tables.guard_slot_history).toEqual([])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_restored: 0, slots_skipped: 2 }) }))
  })
  it('an RPC error on one slot skips only that slot; the store and the other slot are still restored', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED, failSlotRpc: [2] })
    createClient.mockResolvedValue(db.client)
    const res = await undoTerminateDetachmentFromDq({ token: token() })
    expect(res).toMatchObject({ ok: true, partial: true, message: 'Store restored · 1 slot back · 1 slot skipped (taken or failed)' })
    expect((res as { message: string }).message).not.toMatch(/boom/)
    expect(db.tables.detachments[0]).toMatchObject({ status: 'single_post', end_date: null })
    expect(db.tables.branch_guard_slots.map((r) => r.slot_number)).toEqual([3])
    expect(db.tables.guard_slot_history).toHaveLength(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ slots_restored: 1, slots_skipped: 1 }) }))
  })
  it('restores NO slot when the RPC says the store did not come back (changed since)', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED, undoSkips: true })
    createClient.mockResolvedValue(db.client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error: 'The store was changed since — undo skipped.' })
    expect(db.tables.detachments[0]).toMatchObject({ status: 'terminated', end_date: '2026-09-14' })
    expect(db.writes.filter((w) => w.op === 'insert')).toEqual([])
    expect(db.tables.branch_guard_slots).toEqual([])
    expect(db.tables.guard_slot_history).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it("a 'not visible' skip (RLS hid the row) is worded honestly, not as 'changed since', and still restores no slot", async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED, undoSkips: 'not visible' })
    createClient.mockResolvedValue(db.client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error: 'The store is no longer visible to you — undo skipped.' })
    expect(db.writes.filter((w) => w.op === 'insert')).toEqual([])
    expect(db.tables.branch_guard_slots).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it.each([
    ['store no longer exists', 'The store was changed since — undo skipped.'],
    ['changed since', 'The store was changed since — undo skipped.'],
    ['not visible', 'The store is no longer visible to you — undo skipped.'],
    ["a first termination date can't be undone — correct it instead", 'The store could not be restored — undo skipped.'],
    ['a reason the RPC never emitted', 'The store could not be restored — undo skipped.'],
  ])("words the undo skip from the RPC reason code: %s", async (reason, error) => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED, undoSkips: reason })
    createClient.mockResolvedValue(db.client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error })
    expect(db.writes.filter((w) => w.op === 'insert')).toEqual([])
  })
  it('restores no slot when the store was reactivated or re-dated after the terminate', async () => {
    const db = makeDb({ detachments: [{ id: 'n', status: 'terminated', end_date: '2026-09-14' }], branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED })
    db.tables.detachments[0].end_date = '2026-09-20' // re-dated after the batch was recorded
    createClient.mockResolvedValue(db.client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error: 'The store was changed since — undo skipped.' })
    expect(db.tables.detachments[0]).toMatchObject({ status: 'terminated', end_date: '2026-09-20' })
    expect(db.tables.branch_guard_slots).toEqual([])
  })
  it('does not treat another store in the batch as this store coming back', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED })
    db.client.rpc = async () => ({ data: [{ restored: 1, skipped: 0, details: [{ detachment_id: 'other', restored: true, reason: null }] }], error: null })
    createClient.mockResolvedValue(db.client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error: 'The store was changed since — undo skipped.' })
    expect(db.tables.branch_guard_slots).toEqual([])
  })
  it('surfaces an RPC error as an undo failure without restoring slots', async () => {
    const db = makeDb({ detachments: terminated(), branch_guard_slots: [], guard_slot_history: [] }, { seedBatch: SEED, failWrites: ['rpc:undo_detachment_status_batch'] })
    createClient.mockResolvedValue(db.client)
    const res = await undoTerminateDetachmentFromDq({ token: token() })
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).not.toMatch(/boom/)
    expect(db.tables.branch_guard_slots).toEqual([])
  })
  it('rejects malformed tokens', async () => {
    createClient.mockResolvedValue(makeDb({ detachments: [] }).client)
    expect(await undoTerminateDetachmentFromDq({ token: 'x' })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoTerminateDetachmentFromDq({ token: 'null' })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoTerminateDetachmentFromDq({ token: token({ batchId: undefined }) })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoTerminateDetachmentFromDq({ token: token({ batchId: 7 }) })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoTerminateDetachmentFromDq({ token: token({ detId: undefined }) })).toEqual({ ok: false, error: 'Invalid undo token.' })
    expect(await undoTerminateDetachmentFromDq({ token: token({ slots: [{ slot_number: 'x' }] }) })).toEqual({ ok: false, error: 'Invalid undo token.' })
  })
  it('requires master-lists edit only when there are slots to restore', async () => {
    requireSectionEdit.mockImplementation(async (k: string) => (k === 'master-lists' ? { ok: false, error: 'No slot access.' } : { ok: true }))
    createClient.mockResolvedValue(makeDb({ detachments: terminated() }, { seedBatch: SEED }).client)
    expect(await undoTerminateDetachmentFromDq({ token: token() })).toEqual({ ok: false, error: 'No slot access.' })
    expect(await undoTerminateDetachmentFromDq({ token: token({ slots: [] }) })).toMatchObject({ ok: true })
  })
})
