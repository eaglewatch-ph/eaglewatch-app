import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-05', getRequestNow: () => 0 }))
import { loadShiftTrend, loadEarliestSnapshotDate } from '../load-shift-rollup'
import { MCDO_CONFIG } from '../clients'

type Row = Record<string, unknown>
function fakeSupabase(rows: Row[]) {
  const calls: string[] = []
  const builder = (filters: Array<(r: Row) => boolean> = []) => {
    const b: Record<string, unknown> = {}
    const chain = (f?: (r: Row) => boolean) => builder(f ? [...filters, f] : filters)
    b.select = () => chain()
    b.eq = (c: string, v: unknown) => { calls.push(`eq:${c}=${v}`); return chain((r) => r[c] === v) }
    b.gte = (c: string, v: string) => chain((r) => String(r[c]) >= v)
    b.lte = (c: string, v: string) => chain((r) => String(r[c]) <= v)
    b.order = () => chain()
    b.limit = () => chain()
    b.range = async (a: number, z: number) => ({ data: rows.filter((r) => filters.every((f) => f(r))).slice(a, z + 1), error: null })
    b.maybeSingle = async () => ({ data: rows.filter((r) => filters.every((f) => f(r))).sort((x, y) => String(x.snapshot_date).localeCompare(String(y.snapshot_date)))[0] ?? null, error: null })
    return b
  }
  return { from: () => builder(), calls }
}
const row = (date: string, region: string, total: number): Row => ({ snapshot_date: date, client_name: MCDO_CONFIG.clientName, region, total_posts: total, day_posts: 0, night_posts: 0, man_hours: 0, auth_man_hours: 0, net_relievers: 0, vacancies: 0, dq_count: 0, distinct_stores: 0, auth_posts: null, auth_day_posts: null, auth_night_posts: null })

describe('loadShiftTrend', () => {
  const rows = [row('2026-10-01', 'NCR', 1), row('2026-10-01', 'Combined', 3), row('2026-10-02', 'NCR', 2), row('2026-10-02', 'Combined', 4), row('2026-09-01', 'Combined', 9)]
  it("regions:'combined' → exactly one point per date, chronological, in range", async () => {
    const sb = fakeSupabase(rows)
    const pts = await loadShiftTrend(sb, MCDO_CONFIG, { from: '2026-10-01', to: '2026-10-05', regions: 'combined' })
    expect(pts.map((p) => [p.date, p.region, p.totalPosts])).toEqual([['2026-10-01', 'Combined', 3], ['2026-10-02', 'Combined', 4]])
    expect(sb.calls).toContain(`eq:client_name=${MCDO_CONFIG.clientName}`)
  })
  it("regions:'all' keeps every region", async () => {
    const pts = await loadShiftTrend(fakeSupabase(rows), MCDO_CONFIG, { from: '2026-10-01', to: '2026-10-05', regions: 'all' })
    expect(pts).toHaveLength(4)
  })
  it('earliest snapshot date is independent of the range', async () => {
    expect(await loadEarliestSnapshotDate(fakeSupabase(rows), MCDO_CONFIG)).toBe('2026-09-01')
    expect(await loadEarliestSnapshotDate(fakeSupabase([]), MCDO_CONFIG)).toBeNull()
  })
})
