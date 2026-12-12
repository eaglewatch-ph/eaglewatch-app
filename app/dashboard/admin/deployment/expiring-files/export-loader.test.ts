import { describe, it, expect, vi, beforeEach } from 'vitest'

// The All-records CSV gains Hard copy / Soft copy columns from the projection and honours ?copy= (same cohort as the screen).
const m = vi.hoisted(() => ({ rpc: vi.fn(), fetchAll: vi.fn(), viewRows: [] as Array<Record<string, unknown>> }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: m.rpc,
    from: () => {
      let ids: string[] = []
      const q: any = {}
      for (const fn of ['select', 'lt', 'lte', 'gte', 'eq', 'neq', 'not', 'or', 'order']) q[fn] = () => q
      q.in = (_c: string, chunk: string[]) => { ids = chunk; return q }
      q.then = (res: (v: unknown) => void) => res({ data: m.viewRows.filter((r) => ids.includes(r.id as string)), error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: m.fetchAll }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import { exportColumns, loadAllForExport } from './export-loader'

const view = (id: string) => ({ id, employee_name: `E ${id}`, guard_code: 'G', detachment_name: 'Det', document_type_label: 'NBI', document_number: '1', issue_date: null, expiry_date: '2026-12-01' })
const proj = (id: string, over: Record<string, unknown> = {}) => ({
  employee_id: 'g', record_id: id, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null, hard_receipt_id: null,
  hard_received_on: null, collected_by_name: null, soft_state: 'current', ...over,
})
beforeEach(() => { vi.resetAllMocks(); m.viewRows = [view('r1'), view('r2')] })

describe('loadAllForExport — copy columns', () => {
  it('labels the Hard copy / Soft copy columns and fills them from the projection', async () => {
    m.fetchAll.mockResolvedValue([view('r1'), view('r2')])
    m.rpc.mockResolvedValue({ data: [proj('r1', { possession: 'with_hr', hard_receipt_id: 4, hard_received_on: '2026-11-04' }), proj('r2', { promised_by: '2026-11-12', deadline: 'due', soft_state: 'old' })], error: null })
    const rows = await loadAllForExport({ searchParams: {} })
    expect(exportColumns.map((c) => c.label)).toEqual(expect.arrayContaining(['Hard copy', 'Soft copy']))
    expect(rows.map((r) => [r.hard_copy, r.soft_copy])).toEqual([['Received Nov 4', 'Current scan'], ['Due Nov 12', 'Old scan']])
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('doc201_copy_status_snapshot', { p_today: '2026-11-09', p_detachment_id: null, p_filter: null })
    expect(m.rpc).not.toHaveBeenCalledWith('doc201_copy_status_list', expect.anything())   // the CSV needs every column
  })
  it('with ?copy= exports only the cohort rows (no unfiltered view read)', async () => {
    m.rpc.mockResolvedValue({ data: [proj('r2')], error: null })
    const rows = await loadAllForExport({ searchParams: { copy: 'hard_missing' } })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('doc201_copy_status_snapshot', { p_today: '2026-11-09', p_detachment_id: null, p_filter: 'hard_missing' })
    expect(m.rpc).not.toHaveBeenCalledWith('doc201_copy_status_list', expect.anything())
    expect(m.fetchAll).not.toHaveBeenCalled()
    expect(rows.map((r) => r.employee)).toEqual(['E r2'])
    expect(rows[0].hard_copy).toBe('Missing')
  })
  it('a guard-narrowed export is small: it keeps paging doc201_copy_status (the snapshot RPC takes no employee ids)', async () => {
    const guard = '11111111-1111-4111-8111-111111111111'
    m.fetchAll.mockResolvedValue([view('r1')])
    m.rpc.mockResolvedValue({ data: [proj('r1')], error: null })
    await loadAllForExport({ searchParams: { guard } })
    expect(m.rpc).toHaveBeenCalledWith('doc201_copy_status', expect.objectContaining({ p_employee_ids: [guard], p_limit: 1000 }))
    expect(m.rpc).not.toHaveBeenCalledWith('doc201_copy_status_snapshot', expect.anything())
  })
  it('an unknown ?copy= value exports everything', async () => {
    m.fetchAll.mockResolvedValue([view('r1')])
    m.rpc.mockResolvedValue({ data: [], error: null })
    const rows = await loadAllForExport({ searchParams: { copy: 'zzz' } })
    expect(rows).toHaveLength(1)
    expect(rows[0].hard_copy).toBe('')
  })
})
