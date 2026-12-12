import { describe, it, expect, vi } from 'vitest'

vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn() }))
vi.mock('./pdf/DmcPdf', () => ({ DmcPdf: () => null }))
vi.mock('./pdf/BeyondTwelvePdf', () => ({ BeyondTwelvePdf: () => null }))
vi.mock('./pdf/SignedDmcPdf', () => ({ SignedDmcPdf: () => null }))
vi.mock('./pdf/DmcBundlePdf', () => ({ DmcBundlePdf: () => null }))

import { buildDmcProps, DmcSourceReadError } from './render'

type RpcResult = { data: unknown; error: unknown }
const EMPTY_ROWS: RpcResult = { data: { rows: [], store: null, row_count: 0, fingerprint: 'fp0' }, error: null }

/** Minimal supabase fake: a detachments row, the group-label rpc and the one-statement DTR rpc (dmc_render_rows). */
function fakeSupabase(label: RpcResult, rows: RpcResult = EMPTY_ROWS, det: unknown = { id: 'd1', name: 'Store One', store_group: 22, city: 'Iloilo City' }) {
  const chain = (result: unknown) => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq']) q[m] = () => q
    q.maybeSingle = async () => ({ data: result, error: null })
    return q
  }
  return {
    from: (table: string) => (table === 'detachments' ? chain(det) : chain(null)),
    rpc: vi.fn(async (name: string) => (name === 'dmc_render_rows' ? rows : label)),
  }
}

const args = {
  detachmentId: 'd1', clientName: 'Planet Sports', periodCode: 'P1',
  periodStart: '2026-09-01', periodEnd: '2026-09-15', periodType: 'payroll' as const,
  preparedBy: 'a', reviewedBy: 'b', approvedBy: 'c',
}

describe('buildDmcProps — Group No. wiring', () => {
  it('prints the number and current name from the one-statement label read', async () => {
    const s = fakeSupabase({ data: { store_group: 22, name: 'Iloilo' }, error: null })
    const { props } = await buildDmcProps(s, args)
    expect(props.storeGroup).toBe('22 (Iloilo)')
    expect(s.rpc).toHaveBeenCalledWith('store_group_label_for', { p_detachment_id: 'd1' })
  })

  it('prints the number only when the label read fails (not fatal)', async () => {
    const s = fakeSupabase({ data: null, error: { message: 'boom' } })
    const { props } = await buildDmcProps(s, args)
    expect(props.storeGroup).toBe('22')
  })
})

const entry = (i: number) => ({
  guard_id: 'g1', detachment_id: 'd1', work_date: '2026-09-02', hours_rendered: 1, hours_worked: 1, status: 'present', is_extension: false, shift: 'DS',
  employees: { guard_code: 'G1', first_name: 'A', middle_name: null, last_name: 'Z' + i, shift: 'DS' },
})

describe('buildDmcProps — the DTR read', () => {
  const ok = { data: { store: 'x' }, error: null }
  it('counts every row the read returns (a silently dropped tail would under-pay), and passes the fingerprint through', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => entry(i))
    const s = fakeSupabase(ok, { data: { rows, store: null, row_count: 1500, fingerprint: 'abc' }, error: null })
    const r = await buildDmcProps(s, args)
    expect(r.aggregate.dailyTotals['2026-09-02']).toBe(1500)
    expect(r.rowCount).toBe(1500)
    expect(r.fingerprint).toBe('abc')
    expect(s.rpc).toHaveBeenCalledWith('dmc_render_rows', { p_detachment_id: 'd1', p_period_start: '2026-09-01', p_period_end: '2026-09-15' })
  })
  it('throws DmcSourceReadError when the read fails, instead of printing a clean zero-hours chart', async () => {
    const s = fakeSupabase(ok, { data: null, error: { message: 'timeout' } })
    await expect(buildDmcProps(s, args)).rejects.toBeInstanceOf(DmcSourceReadError)
  })
  it('throws when the read comes back without a rows array', async () => {
    const s = fakeSupabase(ok, { data: { fingerprint: 'x' }, error: null })
    await expect(buildDmcProps(s, args)).rejects.toBeInstanceOf(DmcSourceReadError)
  })
  it('throws when the detachment cannot be read', async () => {
    const s = fakeSupabase(ok, EMPTY_ROWS, null)
    await expect(buildDmcProps(s, args)).rejects.toBeInstanceOf(DmcSourceReadError)
  })
  it('an empty DTR is a valid empty chart, not an error', async () => {
    const s = fakeSupabase(ok)
    const r = await buildDmcProps(s, args)
    expect(r.rowCount).toBe(0)
    expect(r.aggregate.guards).toEqual([])
  })
})
