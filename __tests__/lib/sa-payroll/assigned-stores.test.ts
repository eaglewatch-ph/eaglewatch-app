import { describe, it, expect } from 'vitest'
import { loadAssignedStores, pickAssignedStores, type AssignmentRow } from '@/lib/sa-payroll/assigned-stores'

const row = (id: string, name: string | null, end: string | null = null): AssignmentRow => ({ detachment_id: id, detachments: { id, name, end_date: end } })

describe('pickAssignedStores', () => {
  it('skips orphan rows (detachment missing) and de-duplicates per detachment', () => {
    const rows: AssignmentRow[] = [row('d2', 'Beta'), { detachment_id: 'dX', detachments: null }, row('d1', 'Alpha'), row('d1', 'Alpha')]
    expect(pickAssignedStores(rows, '2026-11-03')).toEqual([{ detachmentId: 'd1', name: 'Alpha' }, { detachmentId: 'd2', name: 'Beta' }])
  })
  it('drops a detachment that ended before the day, keeps one ending on the day or open', () => {
    const rows = [row('d1', 'Ended', '2026-11-02'), row('d2', 'LastDay', '2026-11-03'), row('d3', 'Open', null)]
    expect(pickAssignedStores(rows, '2026-11-03').map((s) => s.name)).toEqual(['LastDay', 'Open'])
  })
  it('names a nameless store', () => {
    expect(pickAssignedStores([row('d1', null)], '2026-11-03')).toEqual([{ detachmentId: 'd1', name: 'Unnamed store' }])
  })
})

function fakeAdmin(result: unknown, calls: { table: string[]; eq: unknown[][]; select: string[] } = { table: [], eq: [], select: [] }) {
  const b: Record<string, unknown> = {}
  b.select = (s: string) => { calls.select.push(s); return b }
  b.eq = (...a: unknown[]) => { calls.eq.push(a); return b }
  b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej)
  return { client: { from: (t: string) => { calls.table.push(t); return b } } as never, calls }
}
describe('loadAssignedStores', () => {
  it('reads detachment_supervisors for the Security Assistant position, never sa_store_assignments', async () => {
    const { client, calls } = fakeAdmin({ data: [row('d1', 'Alpha')], error: null, status: 200 })
    expect(await loadAssignedStores(client, 'sa-1', '2026-11-03')).toEqual({ ok: true, stores: [{ detachmentId: 'd1', name: 'Alpha' }] })
    expect(calls.table).toEqual(['detachment_supervisors'])
    expect(calls.eq).toEqual([['employee_id', 'sa-1'], ['position', 'Security Assistant']])
    expect(calls.select[0]).toContain('detachments!detachment_id(')
  })
  it('accepts an embed returned as a one-element array', async () => {
    const { client } = fakeAdmin({ data: [{ detachment_id: 'd1', detachments: [{ id: 'd1', name: 'Alpha', end_date: null }] }], error: null, status: 200 })
    expect(await loadAssignedStores(client, 'sa-1', '2026-11-03')).toEqual({ ok: true, stores: [{ detachmentId: 'd1', name: 'Alpha' }] })
  })
  it('a failed read is unknown, never "no stores"', async () => {
    for (const r of [{ data: null, error: { code: 'x' }, status: 500 }, { data: null, error: null, status: 0 }, { data: null, error: null, status: 200 }]) {
      expect(await loadAssignedStores(fakeAdmin(r).client, 'sa-1', '2026-11-03')).toEqual({ ok: false })
    }
  })
})
