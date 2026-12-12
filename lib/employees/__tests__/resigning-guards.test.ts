import { beforeEach, describe, expect, it, vi } from 'vitest'

// The loader at its client seam: more than 100 projection rows must come through loadAllCopyStatus paging (a first page of 100 is not the whole list),
// and a guard who has left is read from the receipt itself because the projection (doc201_copy_rows) leaves out every terminal employee.
const h = vi.hoisted(() => ({
  copyPages: [] as number[],
  exited: new Set<string>(),
  latest: new Map<string, { id: number; action: string; for_generation: string | null }>(),
  rpcCalls: [] as Array<{ fn: string; ids: number }>,
  rpcError: null as { message: string } | null,
  rpcEmpty: false,
}))
vi.mock('@/lib/doc201/copy-status', async (orig) => ({
  ...(await orig<typeof import('@/lib/doc201/copy-status')>()),
  loadAllCopyStatus: async (_sb: unknown, args: { employeeIds: string[] }) => {
    h.copyPages.push(args.employeeIds.length)
    return args.employeeIds.filter((id) => !h.exited.has(id)).map((id) => ({ employee_id: id, doc_key: 'resignation_letter', lane: 'current', possession: 'with_guard', promise_kind: null, collected_by_name: null }))
  },
}))

import { loadResigningGuards } from '@/lib/employees/resigning-guards'

function client(tables: Record<string, any[]>) {
  return {
    from: (t: string) => {
      const q: any = {}
      for (const m of ['select', 'eq', 'in', 'not', 'is', 'order', 'range', 'limit']) q[m] = () => q
      q.maybeSingle = async () => ({ data: t === 'document_types' ? { id: 'tl' } : t === 'non_conforming_tag_labels' ? { id: 'lbl' } : null, error: null })
      q.then = (res: (v: unknown) => unknown) => res({ data: (tables[t] ?? []).slice(0, 1000), error: null, status: 200 })
      return q
    },
    rpc: async (fn: string, args: { p_employee_ids?: string[]; p_employee_id?: string }) => {
      h.rpcCalls.push({ fn, ids: args.p_employee_ids?.length ?? 1 })
      if (h.rpcError) return { data: null, error: h.rpcError }
      if (h.rpcEmpty) return { data: null, error: null, status: 0 }
      // the batch (doc201_hard_copy_latest_many): one row per listed guard that has a receipt state, with its employee id
      const rows = (args.p_employee_ids ?? []).flatMap((id) => { const l = h.latest.get(id); return l ? [{ employee_id: id, ...l }] : [] })
      return { data: rows, error: null }
    },
  }
}

const TODAY = '2026-12-10'
const letter = (id: string, over: Record<string, unknown> = {}) => ({ id: `r-${id}`, employee_id: id, expiry_date: '2026-12-01', filing_id: `f-${id}`, filing_epoch: 0, filed_at: null, filing_site_id: 's1', generation: `g-${id}`, ...over })
const emp = (id: string, over: Record<string, unknown> = {}) => ({ id, full_name: `Name ${id}`, guard_code: null, status: 'resigned', detachment_id: null, ...over })
const SITES = [{ id: 's1', name: 'Site 1' }]

beforeEach(() => { h.copyPages = []; h.exited = new Set(); h.latest = new Map(); h.rpcCalls = []; h.rpcError = null; h.rpcEmpty = false })

describe('loadResigningGuards', () => {
  it('#2607: 120 letters read their paper through the paged projection loader in chunks (nobody dropped after the first page); each row keeps its letter projection row', async () => {
    const letters = Array.from({ length: 120 }, (_, i) => letter(`e${i}`, { expiry_date: '2026-12-20', filing_site_id: 's1' }))
    const emps = letters.map((l, i) => emp(l.employee_id, { full_name: `Guard ${String(i).padStart(3, '0')}`, status: 'on_duty', detachment_id: 's1' }))
    const rows = await loadResigningGuards(client({ employee_document_records: letters, employees: emps, detachments: SITES }), TODAY)
    expect(rows).toHaveLength(120)
    expect(h.copyPages.reduce((a, b) => a + b, 0)).toBe(120)
    expect(Math.max(...h.copyPages)).toBeLessThanOrEqual(50)
    expect(rows.every((r) => r.copyRows.length === 1 && r.flag === 'Letter filed but no Pending Resignation tag')).toBe(true)
  })

  it('#2607: a guard who left 5 days ago (legacy: no exit episode) shows under "left" with the letter\'s filing site; one who left 90 days ago does not', async () => {
    h.exited = new Set(['ea', 'eb'])
    const at = (days: number) => new Date(Date.parse('2026-12-10T00:00:00Z') - days * 86_400_000).toISOString()
    const epochs = [{ employee_id: 'ea', epoch: 1, last_exit_at: at(5) }, { employee_id: 'eb', epoch: 1, last_exit_at: at(90) }]
    const rows = await loadResigningGuards(client({ employee_document_records: [letter('ea'), letter('eb', { expiry_date: '2026-09-01' })], employees: [emp('ea'), emp('eb')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)
    expect(rows.map((r) => [r.name, r.section, r.siteName])).toEqual([['Name ea', 'left', 'Site 1']])
  })

  it('R1-B6: an exited guard has no projection row, so the receipt decides: a received original (this generation) is not "missing"; with none, the row stays with a receipt target for "Mark original received"', async () => {
    h.exited = new Set(['ea', 'eb'])
    h.latest.set('ea', { id: 7, action: 'received', for_generation: 'g-ea' })
    const epochs = ['ea', 'eb'].map((employee_id) => ({ employee_id, epoch: 1, last_exit_at: '2026-12-05T02:00:00Z' }))
    const rows = await loadResigningGuards(client({ employee_document_records: [letter('ea'), letter('eb')], employees: [emp('ea'), emp('eb')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)
    expect(rows.map((r) => r.name)).toEqual(['Name eb'])
    expect(rows[0].paper).toBe('not_with_hr')
    expect(rows[0].copyRows).toHaveLength(1)
    expect(rows[0].copyRows[0]).toMatchObject({ employee_id: 'eb', doc_key: 'resignation_letter', lane: 'current', lane_state: 'active', generation: 'g-eb', hard_receipt_id: null })
  })

  it('R2-B2: a receipt for an OLDER generation is no receipt target (the writer expects none, so offering it would make every "Mark original received" stale)', async () => {
    h.exited = new Set(['ec'])
    h.latest.set('ec', { id: 9, action: 'received', for_generation: 'g-old' })
    const epochs = [{ employee_id: 'ec', epoch: 1, last_exit_at: '2026-12-05T02:00:00Z' }]
    const rows = await loadResigningGuards(client({ employee_document_records: [letter('ec')], employees: [emp('ec')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)
    expect(rows.map((r) => r.name)).toEqual(['Name ec'])
    expect(rows[0].paper).toBe('not_with_hr')
    expect(rows[0].copyRows[0]).toMatchObject({ generation: 'g-ec', hard_receipt_id: null })
  })

  it('#2768: 150 listed guards without a projection row cost exactly two receipt calls (100 + 50), never one per guard; a received row for the current generation reads as paper with HR', async () => {
    const letters = Array.from({ length: 150 }, (_, i) => letter(`e${i}`))
    const emps = letters.map((l) => emp(l.employee_id))
    h.exited = new Set(letters.map((l) => l.employee_id))
    h.latest.set('e7', { id: 3, action: 'received', for_generation: 'g-e7' })
    const epochs = letters.map((l) => ({ employee_id: l.employee_id, epoch: 1, last_exit_at: '2026-12-05T02:00:00Z' }))
    const rows = await loadResigningGuards(client({ employee_document_records: letters, employees: emps, employee_resignation_epochs: epochs, detachments: SITES }), TODAY)
    expect(h.rpcCalls.map((c) => [c.fn, c.ids])).toEqual([['doc201_hard_copy_latest_many', 100], ['doc201_hard_copy_latest_many', 50]])
    // the one guard whose original reached HR (this generation) is left off the "left" list; the other 149 stay with a receipt target
    expect(rows).toHaveLength(149)
    expect(rows.some((r) => r.employeeId === 'e7')).toBe(false)
  })

  it('#2768: a failed batch lookup fails the load (an unreadable receipt state is never read as "paper missing")', async () => {
    h.exited = new Set(['ea']); h.rpcError = { message: 'boom' }
    const epochs = [{ employee_id: 'ea', epoch: 1, last_exit_at: '2026-12-05T02:00:00Z' }]
    await expect(loadResigningGuards(client({ employee_document_records: [letter('ea')], employees: [emp('ea')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)).rejects.toMatchObject({ message: 'boom' })
  })

  it('R1-B5: a batch that answers with no data and no error (the request never landed) fails the load, never lists exited guards as "not with HR"', async () => {
    h.exited = new Set(['ea']); h.rpcEmpty = true
    const epochs = [{ employee_id: 'ea', epoch: 1, last_exit_at: '2026-12-05T02:00:00Z' }]
    await expect(loadResigningGuards(client({ employee_document_records: [letter('ea')], employees: [emp('ea')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)).rejects.toThrow()
  })

  it('R1-B8: a guard still employed but unassigned shows "No site" (the filing-time site is not a current assignment)', async () => {
    const rows = await loadResigningGuards(client({ employee_document_records: [letter('ea', { expiry_date: '2026-12-20' })], employees: [emp('ea', { status: 'on_duty', detachment_id: null })], detachments: SITES }), TODAY)
    expect(rows).toHaveLength(1)
    expect([rows[0].siteId, rows[0].siteName, rows[0].saNames]).toEqual([null, 'No site', []])
  })

  it('R1-B9: an exit at 01:00 PHT on the cutoff day (a UTC timestamp dated the day before) is still inside the 60 days', async () => {
    h.exited = new Set(['ea'])
    // today 2026-12-10 -> cutoff 2026-10-11; 2026-10-10T17:00Z is 2026-10-11 01:00 PHT
    const epochs = [{ employee_id: 'ea', epoch: 1, last_exit_at: '2026-10-10T17:00:00Z' }]
    const rows = await loadResigningGuards(client({ employee_document_records: [letter('ea', { expiry_date: '2026-10-11' })], employees: [emp('ea')], employee_resignation_epochs: epochs, detachments: SITES }), TODAY)
    expect(rows.map((r) => r.name)).toEqual(['Name ea'])
  })
})
