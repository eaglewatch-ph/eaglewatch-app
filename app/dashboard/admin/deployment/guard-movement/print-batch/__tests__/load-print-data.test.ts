// loadAoPrintData with a mocked supabase client: its two failure messages, and the batch's shared reads (settings /
// approver / detachment / client / supervisor are read once per batch, not once per order).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pii = vi.hoisted(() => ({ loadOneEmployeePii: vi.fn() }))
vi.mock('@/lib/employees/pii-lookup', () => pii)

// The server's client, faked apart from the login's: the only one that answers the site phone.
const server = vi.hoisted(() => ({ from: (_table: string): unknown => null }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (table: string) => server.from(table) }) }))

import { loadAoPrintBatch, loadAoPrintData } from '../../[id]/print/load-print-data'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { LEAVE_SWEEP_NOTES_PREFIX, ROSTER_IMPORT_NOTES_PREFIX, SYSTEM_FILED_AO_PRINT_REFUSAL } from '@/lib/movements/system-filed'

type Read = { table: string; eq: Record<string, unknown> }

/** A lazy, thenable query builder like supabase-js: the "request" runs (and is counted) on every await. */
function fakeClient(reports: Record<string, Record<string, unknown> | null>) {
  const reads: Read[] = []
  const settings = [
    { key: 'assignment_order_approver_id', value: 'ap1' },
    { key: 'assignment_order_preparer_id', value: 'pr1' },
    { key: 'assignment_order_footer_text', value: 'Footer' },
  ]
  const result = (r: Read, byServer: boolean, columns: string) => {
    reads.push({ table: r.table, eq: { ...r.eq } })
    // The login has no grant on the contact column.
    if (!byServer && columns.includes('contact_number')) return { data: null, error: { message: 'permission denied' } }
    if (byServer && r.table !== 'detachments') return { data: null }
    switch (r.table) {
      case 'guard_movement_reports':
        return { data: reports[r.eq.id as string] ?? null }
      case 'employees':
        return { data: { full_name: `Emp ${String(r.eq.id ?? r.eq.user_id)}`, first_name: 'F', last_name: 'L', position: 'Pos', guard_code: 'G-1' } }
      case 'detachments':
        return { data: { name: 'Store One', address_1: 'A1', address_2: 'A2', ...(byServer ? { contact_number: '555' } : {}), client_id: 'c1', ddo_shift_hours: 12 } }
      case 'app_settings':
        return { data: settings }
      case 'clients':
        return { data: { name: 'Client One' } }
      case 'detachment_supervisors':
        return { data: { employee_id: 'sup1', employees: { full_name: 'Sup One' } } }
      default:
        return { data: null }
    }
  }
  const builder = (byServer: boolean) => (table: string) => {
    const r: Read = { table, eq: {} }
    let columns = ''
    const o: Record<string, unknown> = {
      select: (cols: string) => ((columns = cols), o),
      eq: (c: string, v: unknown) => ((r.eq[c] = v), o),
      in: () => o,
      limit: () => o,
      maybeSingle: () => o,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result(r, byServer, columns)).then(res, rej),
    }
    return o
  }
  server.from = builder(true)
  return { client: { from: builder(false) }, reads }
}

const report = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  movement_type: 'assignment_order',
  guard_id: `g-${id}`,
  detachment_id: 'd1',
  ao_sic_id: null,
  submitted_by: 'u1',
  effective_date: '2026-10-01',
  ao_control_no: `AO-${id}`,
  review_status: 'acknowledged',
  created_at: '2026-10-01T00:00:00Z',
  ...over,
})

beforeEach(() => {
  pii.loadOneEmployeePii.mockReset().mockResolvedValue({ contact_number: '0917' })
})

describe('loadAoPrintData failure messages', () => {
  it('an unknown order → "Order not found."', async () => {
    const { client } = fakeClient({})
    expect(await loadAoPrintData(client, 'nope')).toEqual({ ok: false, message: 'Order not found.' })
  })

  it('a report that is not an AO / interview / OJT → "This report is not a printable order."', async () => {
    const { client, reads } = fakeClient({ x: report('x', { movement_type: 'leave' }) })
    expect(await loadAoPrintData(client, 'x')).toEqual({ ok: false, message: 'This report is not a printable order.' })
    // it stopped before the per-order reads
    expect(reads.map((r) => r.table)).toEqual(['guard_movement_reports'])
  })
})

describe('a system-filed assignment order is never printed ([X1])', () => {
  const importReturn = (id: string) =>
    report(id, { submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)` })

  it('the print route refuses it with the fixed text, before any per-order read', async () => {
    const { client, reads } = fakeClient({ s: importReturn('s') })
    expect(await loadAoPrintData(client, 's')).toEqual({ ok: false, message: SYSTEM_FILED_AO_PRINT_REFUSAL })
    expect(reads.map((r) => r.table)).toEqual(['guard_movement_reports'])
  })

  it('the stale-leave sweep\'s order is refused the same way; a person\'s order with an import-looking note still prints', async () => {
    const sweep = report('w', { submitted_by: SYSTEM_ACTOR_ID, notes: `${LEAVE_SWEEP_NOTES_PREFIX} leave` })
    const typed = report('t', { notes: `${ROSTER_IMPORT_NOTES_PREFIX} typed by hand` })
    const { client } = fakeClient({ w: sweep, t: typed })
    expect(await loadAoPrintData(client, 'w')).toEqual({ ok: false, message: SYSTEM_FILED_AO_PRINT_REFUSAL })
    expect((await loadAoPrintData(client, 't')).ok).toBe(true)
  })

  it('a batch that reaches one anyway reports it as failed and prints the rest', async () => {
    const { client } = fakeClient({ a: report('a'), s: importReturn('s') })
    const r = await loadAoPrintBatch(client, [{ id: 'a' }, { id: 's', label: 'RITA R' }])
    expect(r.docs.map((d) => d.id)).toEqual(['a'])
    expect(r.failed).toEqual([{ id: 's', reason: SYSTEM_FILED_AO_PRINT_REFUSAL, label: 'RITA R' }])
  })
})

describe('loadAoPrintBatch shared reads', () => {
  const count = (reads: Read[], table: string, where?: Record<string, unknown>) =>
    reads.filter((r) => r.table === table && (!where || Object.entries(where).every(([k, v]) => r.eq[k] === v))).length

  it('a 3-order batch sharing one detachment reads settings, approver, preparer, detachment, client and supervisor ONCE', async () => {
    const { client, reads } = fakeClient({ a: report('a'), b: report('b'), c: report('c') })
    const r = await loadAoPrintBatch(client, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    expect(r.docs.map((d) => d.id)).toEqual(['a', 'b', 'c'])
    expect(r.failed).toEqual([])
    // the printed order carries the site phone, which only the server's client can read
    expect(r.docs.map((d) => d.props.detachment.phone)).toEqual(['555', '555', '555'])

    expect(count(reads, 'app_settings')).toBe(1)
    expect(count(reads, 'detachments', { id: 'd1' })).toBe(1)
    expect(count(reads, 'clients', { id: 'c1' })).toBe(1)
    expect(count(reads, 'detachment_supervisors', { detachment_id: 'd1' })).toBe(1)
    expect(count(reads, 'employees', { id: 'ap1' })).toBe(1)
    expect(count(reads, 'employees', { id: 'pr1' })).toBe(1)
    expect(pii.loadOneEmployeePii).toHaveBeenCalledTimes(1)
    // the per-order reads are still per order
    expect(count(reads, 'guard_movement_reports')).toBe(3)
    expect(count(reads, 'employees', { id: 'g-a' })).toBe(1)
    expect(count(reads, 'employees', { id: 'g-b' })).toBe(1)
    expect(count(reads, 'employees', { id: 'g-c' })).toBe(1)
  })

  it('two different detachments are each read once (the cache is per id, not one slot)', async () => {
    const { client, reads } = fakeClient({ a: report('a'), b: report('b', { detachment_id: 'd2' }), c: report('c') })
    await loadAoPrintBatch(client, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
    expect(count(reads, 'detachments', { id: 'd1' })).toBe(1)
    expect(count(reads, 'detachments', { id: 'd2' })).toBe(1)
    expect(count(reads, 'app_settings')).toBe(1)
  })

  it('every batch doc is identical to the same order loaded on its own (no cache)', async () => {
    const reports = { a: report('a'), b: report('b', { detachment_id: 'd2' }) }
    const batch = await loadAoPrintBatch(fakeClient(reports).client, [{ id: 'a' }, { id: 'b' }])
    const a = await loadAoPrintData(fakeClient(reports).client, 'a')
    const b = await loadAoPrintData(fakeClient(reports).client, 'b')
    expect(batch.docs.map((d) => d.props)).toEqual([a, b].map((x) => (x.ok ? x.props : null)))
  })

  it('the single-order path is uncached: two loads read the settings twice', async () => {
    const { client, reads } = fakeClient({ a: report('a') })
    await loadAoPrintData(client, 'a')
    await loadAoPrintData(client, 'a')
    expect(count(reads, 'app_settings')).toBe(2)
  })
})
