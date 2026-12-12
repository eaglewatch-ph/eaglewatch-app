import { describe, it, expect, vi } from 'vitest'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { COPY_ID_CHUNK, copyCellsFor, indexCopyByRecord, loadCopyFilteredRecords, loadCopyFilteredRecordsPage, loadCopyScope, sortRecordRows } from './records-copy'

const crow = (id: string, over: Record<string, unknown> = {}) => ({
  employee_id: 'g1', record_id: id, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null, hard_receipt_id: null,
  hard_received_on: null, collected_by_name: null, soft_state: 'current', ...over,
})

/** Fake supabase: the projection RPC returns `cohort` (one page of <100 rows), the view records every `.in('id', chunk)` call and answers with rows from `table`. */
function fake(cohort: unknown[], table: Array<Record<string, unknown>>) {
  const inCalls: string[][] = []
  // the snapshot and list RPCs answer the whole cohort in one array; the paged RPC (guard-narrowed scope) slices it
  const rpc = vi.fn(async (fn: string, args: { p_offset?: number; p_limit?: number }) => ({
    data: fn === 'doc201_copy_status_snapshot' || fn === 'doc201_copy_status_list' ? cohort : cohort.slice(args.p_offset!, args.p_offset! + args.p_limit!), error: null,
  }))
  const from = vi.fn(() => {
    let ids: string[] = []
    const q: any = {}
    for (const fn of ['select', 'lt', 'lte', 'gte', 'eq', 'neq', 'not', 'or', 'order']) q[fn] = () => q
    q.in = (_col: string, chunk: string[]) => { ids = chunk; inCalls.push(chunk); return q }
    q.then = (res: (v: unknown) => void) => res({ data: table.filter((r) => ids.includes(r.id as string)), error: null })
    return q
  })
  return { client: { rpc, from }, inCalls, rpc }
}

describe('indexCopyByRecord', () => {
  it('keeps current active lanes with a record, drops pending / cancelled / record-less rows', () => {
    const m = indexCopyByRecord([crow('a'), crow('b', { lane: 'pending' }), crow('c', { lane_state: 'cancelled' }), crow('d', { record_id: null })] as unknown as CopyStatusRow[])
    expect([...m.keys()]).toEqual(['a'])
  })
})

describe('loadCopyFilteredRecords', () => {
  it('asks the projection with the copy filter, detachment and guard, then fetches records in chunks of 50 ids (never 100+)', async () => {
    const n = COPY_ID_CHUNK * 2 + 7
    const ids = Array.from({ length: n }, (_, i) => `r${String(i).padStart(3, '0')}`)
    const f = fake(ids.map((i) => crow(i)), ids.map((id) => ({ id, expiry_date: '2026-12-01' })))
    const guard = '11111111-1111-4111-8111-111111111111'
    const out = await loadCopyFilteredRecords(f.client, { copy: 'hard_missing', detachment: 'd1', guard }, '2026-11-09', null, 'id')
    expect(f.rpc).toHaveBeenCalledWith('doc201_copy_status', expect.objectContaining({ p_filter: 'hard_missing', p_detachment_id: 'd1', p_employee_ids: [guard] }))
    expect(f.inCalls.map((c) => c.length)).toEqual([50, 50, 7])
    expect(out.rows).toHaveLength(n)
    expect(out.copyByRecord.size).toBe(n)
  })
  it('with no guard the on-screen cohort is ONE call to the narrow list RPC with the copy filter and detachment (never paged, never the full snapshot)', async () => {
    const f = fake([crow('a'), crow('b')], [{ id: 'a', expiry_date: '2026-12-01' }, { id: 'b', expiry_date: '2026-12-02' }])
    await loadCopyFilteredRecords(f.client, { copy: 'hard_missing', detachment: 'd1' }, '2026-11-09', null, 'id')
    expect(f.rpc).toHaveBeenCalledTimes(1)
    expect(f.rpc).toHaveBeenCalledWith('doc201_copy_status_list', { p_today: '2026-11-09', p_detachment_id: 'd1', p_filter: 'hard_missing' })
  })
  it('the export scope (forExport) keeps the FULL snapshot: the CSV prints the Hard / Soft cells from columns the list RPC does not carry', async () => {
    const f = fake([crow('a')], [])
    await loadCopyScope(f.client, { copy: 'hard_missing', detachment: 'd1' }, '2026-11-09', true)
    expect(f.rpc).toHaveBeenCalledTimes(1)
    expect(f.rpc).toHaveBeenCalledWith('doc201_copy_status_snapshot', { p_today: '2026-11-09', p_detachment_id: 'd1', p_filter: 'hard_missing' })
  })
  it('an undated hard-missing document is in the projection cohort but the dated view has no row for it, so it never reaches this list (the Overview Outstanding hard copies view lists it from the projection)', async () => {
    const f = fake([crow('dated'), crow('undated')], [{ id: 'dated', expiry_date: '2026-12-01' }])
    const out = await loadCopyFilteredRecords(f.client, { copy: 'hard_missing', window: 'current' }, '2026-11-09', null, 'id')
    expect(out.rows.map((r) => r.id)).toEqual(['dated'])
  })
  it('an empty cohort fetches nothing', async () => {
    const f = fake([], [])
    const out = await loadCopyFilteredRecords(f.client, { copy: 'promised' }, '2026-11-09', null, 'id')
    expect(out.rows).toEqual([])
    expect(f.client.from).not.toHaveBeenCalled()
  })
  it('pages the sorted result and reports the full total', async () => {
    const table = ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id, expiry_date: `2026-12-0${5 - i}` }))
    const f = fake(table.map((r) => crow(r.id as string)), table)
    const p = await loadCopyFilteredRecordsPage(f.client, { copy: 'hard_missing' }, '2026-11-09', null, 'id', 1, 2)
    expect(p.total).toBe(5)
    expect(p.rows.map((r) => r.id)).toEqual(['c', 'b'])   // expiry asc: e, d, c, b, a -> page 1 = c, b
  })
})

describe('sortRecordRows (twin of applyRecordSort)', () => {
  const rows = [
    { id: '3', employee_name: 'Cruz', expiry_date: '2026-12-01' },
    { id: '1', employee_name: null, expiry_date: '2026-10-01' },
    { id: '2', employee_name: 'Abad', expiry_date: '2026-12-01' },
    { id: '4', employee_name: 'Abad', expiry_date: '2026-11-01' },
  ]
  it('default: expiry ascending then id', () => expect(sortRecordRows(rows, null).map((r) => r.id)).toEqual(['1', '4', '2', '3']))
  it('by a column ascending: nulls last, ties by expiry then id', () =>
    expect(sortRecordRows(rows, { key: 'employee', dir: 'asc' }).map((r) => r.id)).toEqual(['4', '2', '3', '1']))
  it('by a column descending keeps nulls last and the expiry tiebreak ascending', () =>
    expect(sortRecordRows(rows, { key: 'employee', dir: 'desc' }).map((r) => r.id)).toEqual(['3', '4', '2', '1']))
  it('by status (the Status column key) sorts on employee_status, ties by expiry then id', () =>
    expect(sortRecordRows([
      { id: '1', employee_status: 'on_duty', expiry_date: '2026-12-01' },
      { id: '2', employee_status: 'awol_confirmed', expiry_date: '2026-12-01' },
      { id: '3', employee_status: 'on_duty', expiry_date: '2026-10-01' },
    ], { key: 'status', dir: 'asc' }).map((r) => r.id)).toEqual(['2', '3', '1']))
  it('expiry descending', () => expect(sortRecordRows(rows, { key: 'expiry', dir: 'desc' }).map((r) => r.id)).toEqual(['2', '3', '4', '1']))
})

describe('copyCellsFor', () => {
  it('words the Hard / Soft cells, empty when the record has no projection row', () => {
    const m = indexCopyByRecord([crow('a', { promised_by: '2026-11-12', deadline: 'due', record_id: 'a' })] as unknown as CopyStatusRow[])
    expect(copyCellsFor(m, 'a')).toEqual({ hard: 'Due Nov 12', soft: 'Current scan' })
    expect(copyCellsFor(m, 'zzz')).toEqual({ hard: '', soft: '' })
  })
})

describe('loadCopyForRecords', () => {
  it('asks per guard in chunks of 50 and returns a plain object by record id', async () => {
    const { loadCopyForRecords } = await import('./records-copy')
    const guards = Array.from({ length: 120 }, (_, i) => `g${i}`)
    const rpc = vi.fn(async (_fn: string, a: { p_employee_ids: string[]; p_offset: number; p_limit: number }) => ({ data: a.p_employee_ids.map((g) => crow(`rec-${g}`, { employee_id: g })).slice(a.p_offset, a.p_offset + a.p_limit), error: null }))
    const out = await loadCopyForRecords({ rpc }, guards.map((g) => ({ id: `rec-${g}`, employee_id: g })), '2026-11-09')
    expect(rpc.mock.calls.map((c) => (c[1] as { p_employee_ids: string[] }).p_employee_ids.length)).toEqual([50, 50, 20])
    expect(Object.keys(out)).toHaveLength(120)
    expect(out['rec-g7'].employee_id).toBe('g7')
  })
})
