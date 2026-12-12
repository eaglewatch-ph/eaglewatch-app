import { describe, it, expect, vi, afterEach } from 'vitest'
import { buildSparklinePoints, getSaCoverageSparkline } from '../coverage-sparkline'

vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))

describe('buildSparklinePoints', () => {
  it('converts pct values to rounded integers', () => {
    const daily = [
      { date: '2026-06-12', pct: 75.4 },
      { date: '2026-06-13', pct: 80.7 },
      { date: '2026-06-14', pct: 100 },
    ]
    expect(buildSparklinePoints(daily)).toEqual([75, 81, 100])
  })

  it('returns empty array for empty input', () => {
    expect(buildSparklinePoints([])).toEqual([])
  })

  it('rounds 0 pct (no coverage) correctly', () => {
    const daily = [{ date: '2026-06-12', pct: 0 }]
    expect(buildSparklinePoints(daily)).toEqual([0])
  })

  it('preserves 7-element order (oldest first)', () => {
    const daily = [
      { date: '2026-06-12', pct: 10 },
      { date: '2026-06-13', pct: 20 },
      { date: '2026-06-14', pct: 30 },
      { date: '2026-06-15', pct: 40 },
      { date: '2026-06-16', pct: 50 },
      { date: '2026-06-17', pct: 60 },
      { date: '2026-06-18', pct: 70 },
    ]
    expect(buildSparklinePoints(daily)).toEqual([10, 20, 30, 40, 50, 60, 70])
  })

  it('caps pct at 100 (safety — reader clamps, but pure helper just rounds)', () => {
    // The reader already does Math.min(100,...) but the pure helper just rounds.
    // Verify 100 → 100 (no overflow).
    const daily = [{ date: '2026-06-18', pct: 100 }]
    expect(buildSparklinePoints(daily)).toEqual([100])
  })
})

// Catches (#2336): the SA-home coverage line counting a saved-count store (no IDOF rows) as "no requirement" and dropping it.
describe('getSaCoverageSparkline', () => {
  const fake = (tables: Record<string, unknown[]>, failing: string[] = []) => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'gte', 'lte', 'in', 'is', 'order', 'range']) q[m] = () => q
      q.then = (res: (v: unknown) => unknown) =>
        res(failing.includes(table) ? { data: null, error: { message: 'boom' } } : { data: tables[table] ?? [], error: null })
      return q
    },
  })
  it("counts a saved-count store's authorized total (1 of 2 on duty = 50%)", async () => {
    const sb = fake({
      idof_entries: [],
      detachments: [{ id: 'd1', ds_count: 2, ns_count: 0, status: 'operational' }],
      guard_soundoffs: [{ detachment_id: 'd1', guard_id: 'g1' }],
    })
    expect((await getSaCoverageSparkline(sb, ['d1'])).latestPct).toBe(50)
  })

  // Catches (#2376 R1-F1): a failed IDOF read reading as "no permanent IDOF", so a covered store was judged on its stale saved count.
  it('does not add the saved-count stand-in when the IDOF read failed (store drops out, as before the rule)', async () => {
    const sb = fake(
      {
        detachments: [{ id: 'd1', ds_count: 2, ns_count: 0, status: 'operational' }],
        guard_soundoffs: [{ detachment_id: 'd1', guard_id: 'g1' }],
      },
      ['idof_entries'],
    )
    expect((await getSaCoverageSparkline(sb, ['d1'])).latestPct).toBe(0)
  })

  // Catches (#2384): a failed IDOF read rendering as 7 days of 0% coverage, with nothing logged.
  describe('read-failed flag', () => {
    afterEach(() => vi.restoreAllMocks())
    it('a failed IDOF read returns readFailed: true and logs a warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const sb = fake({ detachments: [{ id: 'd1', ds_count: 2, ns_count: 0, status: 'operational' }] }, ['idof_entries'])
      expect((await getSaCoverageSparkline(sb, ['d1'])).readFailed).toBe(true)
      expect(warn).toHaveBeenCalledWith('[sa-coverage-sparkline] IDOF read failed; card shows read-failed', expect.anything())
    })
    it('a successful read and the empty-scope early return are readFailed: false', async () => {
      const sb = fake({ idof_entries: [], detachments: [{ id: 'd1', ds_count: 2, ns_count: 0, status: 'operational' }] })
      expect((await getSaCoverageSparkline(sb, ['d1'])).readFailed).toBe(false)
      expect((await getSaCoverageSparkline(sb, [])).readFailed).toBe(false)
    })
  })
})
