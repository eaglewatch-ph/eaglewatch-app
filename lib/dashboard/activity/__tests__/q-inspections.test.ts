import { describe, expect, it } from 'vitest'
import { qInspections } from '../queries'
import { normalizeInspection } from '../normalizers'
import { mergeActivity } from '../merge'

// Records the select() text per table; every chain method returns the builder, awaiting it yields { data }.
function fakeSupabase() {
  const selects: Record<string, string> = {}
  const orders: Record<string, string> = {}
  const rows: Record<string, unknown[]> = {
    sa_inspections_det: [{ id: 'd1', submitted_by: 'u1', detachment_id: 'dt1', total_violations: 3, visit_date: null, inspected_at: '2026-10-01T00:00:00Z', submitted_at: '2026-10-01T00:00:00Z' }],
    sa_inspections_sp: [{ id: 's1', submitted_by: 'u2', store_id: 'dt2', visit_date: null, inspected_at: '2026-10-02T00:00:00Z', submitted_at: '2026-10-02T00:00:00Z' }],
    // Dated row filed 3 days after the visit: inspected_at (visit start) is the visit, submitted_at is the filing.
    sa_inspections_planet_sports_sp: [{ id: 'p1', submitted_by: 'u3', store_id: 'dt3', visit_date: '2026-10-05', inspected_at: '2026-10-05T02:00:00Z', submitted_at: '2026-10-08T09:00:00Z' }],
  }
  return {
    selects,
    orders,
    from(table: string) {
      const b: Record<string, unknown> = {}
      for (const m of ['limit', 'is']) b[m] = () => b
      b.order = (col: string) => { orders[table] = col; return b }
      b.select = (cols: string) => { selects[table] = cols; return b }
      b.then = (res: (v: unknown) => unknown) => res({ data: rows[table] ?? [] })
      return b
    },
  }
}

describe('qInspections', () => {
  it('never selects total_violations from sa_inspections_sp (the column does not exist there)', async () => {
    const sb = fakeSupabase()
    await qInspections(sb)
    expect(sb.selects.sa_inspections_sp).not.toMatch(/total_violations/)
    expect(sb.selects.sa_inspections_det).toMatch(/total_violations/)
  })

  it('returns both sources, sp rows keyed by detachment, and sp titles carry no violation count', async () => {
    const sb = fakeSupabase()
    const out = await qInspections(sb)
    expect(out.map((r) => r._source).sort()).toEqual(['det', 'ps_sp', 'sp'])
    const sp = out.find((r) => r._source === 'sp')
    expect(sp.detachment_id).toBe('dt2')
    const names = new Map<string, string>()
    const dets = new Map<string, string>()
    expect(normalizeInspection(sp, names, dets).title).toBe('Inspection submitted')
    expect(normalizeInspection(out.find((r) => r._source === 'det'), names, dets).title).toContain('3 violation(s)')
  })

  it('orders every table by inspected_at (DET included) and selects what the normalizer needs', async () => {
    const sb = fakeSupabase()
    await qInspections(sb)
    expect(sb.orders.sa_inspections_sp).toBe('inspected_at')
    expect(sb.orders.sa_inspections_planet_sports_sp).toBe('inspected_at')
    expect(sb.orders.sa_inspections_det).toBe('inspected_at')
    expect(sb.selects.sa_inspections_det).toMatch(/inspected_at/)
    expect(sb.selects.sa_inspections_det).toMatch(/visit_date/)
    for (const t of ['sa_inspections_sp', 'sa_inspections_planet_sports_sp']) {
      expect(sb.selects[t]).toMatch(/inspected_at/)
      expect(sb.selects[t]).toMatch(/visit_date/)
      expect(sb.selects[t]).not.toMatch(/total_violations/)
    }
  })

  it('a dated DET row is stamped at the visit start, keeps its violation-count title and DET detail page', () => {
    const e = normalizeInspection({ id: 'd9', _source: 'det', submitted_by: 'u1', detachment_id: 'dt1', total_violations: 2, visit_date: '2026-10-05', inspected_at: '2026-10-05T02:00:00Z', submitted_at: '2026-10-08T09:00:00Z' }, new Map(), new Map())
    expect(e.occurredAt).toBe('2026-10-05T02:00:00Z')
    expect(e.title).toContain('2 violation(s)')
    expect(e.href).toBe('/dashboard/reports/securityassistant/inspection/det/d9')
  })

  it('includes Planet Sports SP rows, stamped at the visit start with the PS detail page', async () => {
    const sb = fakeSupabase()
    const out = await qInspections(sb)
    expect(out.map((r) => r._source).sort()).toEqual(['det', 'ps_sp', 'sp'])
    const ps = out.find((r) => r._source === 'ps_sp')
    expect(ps.detachment_id).toBe('dt3')
    const e = normalizeInspection(ps, new Map(), new Map())
    expect(e.occurredAt).toBe('2026-10-05T02:00:00Z') // the visit, not the 10-08 filing
    expect(e.title).toBe('Store inspection')
    expect(e.id).toBe('insp:p1:submitted')
    expect(e.href).toBe('/dashboard/reports/securityassistant/planet-sports/inspection/p1')
  })

  it('a legacy SP row keeps "Inspection submitted"; a feed merge puts the visit ahead of an earlier-filed legacy row', async () => {
    const sb = fakeSupabase()
    const out = await qInspections(sb)
    const events = out.map((r) => normalizeInspection(r, new Map(), new Map()))
    expect(events.find((e) => e.id === 'insp:s1:submitted')!.title).toBe('Inspection submitted')
    const sorted = mergeActivity([events], 10).map((e) => e.id)
    // visit 10-05 (filed 10-08) outranks the legacy 10-02 and the det 10-01 rows.
    expect(sorted).toEqual(['insp:p1:submitted', 'insp:s1:submitted', 'insp:d1:submitted'])
  })
})
