import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Call = { table: string; args: Array<[string, unknown[]]> }
let resolver: (c: Call) => { data: unknown[] | null; error: { message: string } | null }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      const call: Call = { table, args: [] }
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'gte', 'lte', 'or', 'limit', 'in', 'order']) {
        c[m] = (...a: unknown[]) => { call.args.push([m, a]); return c }
      }
      // loadPermanentCoverage pages with .range(); the store row is read with .maybeSingle().
      c.range = (...a: unknown[]) => { call.args.push(['range', a]); return Promise.resolve({ ...resolver(call), status: 200 }) }
      c.maybeSingle = () => Promise.resolve(resolver(call))
      c.then = (res: (v: unknown) => unknown) => res(resolver(call))
      return c
    },
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: vi.fn() }))

import { listFillRateYearsWithData, listDetachmentFillRateForYear } from '../fill-rate-queries'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

const yearOf = (c: Call) => {
  const lte = c.args.find(([m, a]) => m === 'lte' && (a[0] === 'start_date' || a[0] === 'work_date'))!
  return Number(String(lte[1][1]).slice(0, 4))
}

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  resolver = () => ({ data: [], error: null })
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errSpy.mockRestore())

// fetchAllRows is mocked file-wide: run the page builder through the fake client (.range) like the real one, so the
// store-coverage read (loadPermanentCoverage) goes through the same fake.
beforeEach(() => {
  vi.mocked(fetchAllRows).mockImplementation((async (build: () => { range: (a: number, b: number) => Promise<{ data: unknown[] | null }> }) => (await build().range(0, 999)).data ?? []) as never)
})

describe('listFillRateYearsWithData', () => {
  it('a year with an overlapping IDOF line counts, even with no attendance', async () => {
    resolver = (c) => ({ data: c.table === 'idof_entries' && yearOf(c) === 2025 ? [{ id: 'x' }] : [], error: null })
    expect([...(await listFillRateYearsWithData('d1', [2026, 2025, 2024]))]).toEqual([2025])
  })
  it('a year with a present attendance row counts, even with no IDOF', async () => {
    resolver = (c) => ({ data: c.table === 'dtr_entries' && yearOf(c) === 2024 ? [{ work_date: '2024-05-01' }] : [], error: null })
    expect([...(await listFillRateYearsWithData('d1', [2026, 2025, 2024]))]).toEqual([2024])
  })
  it('the IDOF probe overlaps the year: starts by Dec 31 and is open-ended or ends on/after Jan 1', async () => {
    const idofCalls: Call[] = []
    // Only the per-year probes (not the paged store-coverage read, which uses .range) are the calls under test.
    resolver = (c) => { if (c.table === 'idof_entries' && !c.args.some(([m]) => m === 'range')) idofCalls.push(c); return { data: [], error: null } }
    await listFillRateYearsWithData('d1', [2025])
    expect(idofCalls).toHaveLength(1)
    expect(idofCalls[0].args).toEqual(expect.arrayContaining([
      ['lte', ['start_date', '2025-12-31']],
      ['or', ['end_date.is.null,end_date.gte.2025-01-01']],
    ]))
  })
  it('only present rows count for attendance (status filter is applied)', async () => {
    let sawPresentFilter = false
    resolver = (c) => {
      if (c.table === 'dtr_entries') sawPresentFilter ||= c.args.some(([m, a]) => m === 'eq' && a[0] === 'status' && a[1] === 'present')
      return { data: [], error: null }
    }
    await listFillRateYearsWithData('d1', [2026])
    expect(sawPresentFilter).toBe(true)
  })
  it('fails OPEN and logs: a failed probe keeps the year visible rather than hiding data', async () => {
    // The store row reads normally (not active): only the per-year probes fail, so each logs once with its year.
    resolver = (c) => c.table === 'detachments'
      ? { data: { ds_count: 0, ns_count: 0, status: 'operational' } as never, error: null }
      : { data: null, error: { message: 'boom' } }
    expect([...(await listFillRateYearsWithData('d1', [2026, 2025]))].sort()).toEqual([2025, 2026])
    expect(errSpy).toHaveBeenCalled()
    expect(typeof errSpy.mock.calls[0][0]).toBe('string')
    expect(errSpy.mock.calls[0][1]).toMatchObject({ detachmentId: 'd1', error: { message: 'boom' } })
    // One log per probed year, each naming its year.
    expect(errSpy.mock.calls.map((c: unknown[]) => (c[1] as { year: number }).year).sort()).toEqual([2025, 2026])
  })
})

// A saved-count store (active, no permanent IDOF, saved counts): the rule is date-free (CLAUDE.md invariant #3).
describe('saved-count stores in the fill-rate readers', () => {
  const isCoverageRead = (c: Call) => c.table === 'idof_entries' && c.args.some(([m]) => m === 'range')
  const withStore = (store: unknown, permanentRows: unknown[] = []) => {
    resolver = (c) => {
      if (c.table === 'detachments') return { data: store as unknown[], error: null }
      if (isCoverageRead(c)) return { data: permanentRows, error: null }
      return { data: [], error: null }
    }
  }
  const SAVED = { ds_count: 2, ns_count: 0, status: 'operational', start_date: null }
  const endedPermanent = {
    id: 'p1', detachment_id: 'd1', post_type: 'permanent', mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1,
    fri_ds_count: 1, sat_ds_count: 1, sun_ds_count: 1,
  }

  // Catches (h19): a failed store read swallowed silently, hiding why a saved-count store's years vanished. It must log a
  // constant message with structured ids and still fail open to the per-year probes.
  it('a failed store read logs and still returns the per-year probe result', async () => {
    resolver = (c) => {
      if (c.table === 'detachments') return { data: null, error: { message: 'boom' } }
      if (c.table === 'dtr_entries' && yearOf(c) === 2025) return { data: [{ work_date: '2025-03-01' }], error: null }
      return { data: [], error: null }
    }
    expect([...(await listFillRateYearsWithData('d1', [2025, 2026]))]).toEqual([2025])
    expect(errSpy.mock.calls[0][0]).toBe('[detachment fill-rate] store read failed — using the per-year probe')
    expect(errSpy.mock.calls[0][1]).toMatchObject({ detachmentId: 'd1' })
  })

  // Catches: a store created in 2026 with no earlier IDOF/DTR hiding 2024 and 2025 although its saved count applies to every year.
  it('a saved-count store offers every candidate year, even before all its records', async () => {
    withStore(SAVED)
    expect([...(await listFillRateYearsWithData('d1', [2024, 2025, 2026]))].sort()).toEqual([2024, 2025, 2026])
  })

  // Catches (#2386): a store created in 2026 offering 2024 and 2025 as years with data, from a saved count that did not
  // exist yet. Those years still show if a real record (IDOF line or present row) exists, through the per-year probe.
  it('a saved-count store does not auto-offer years before its start year', async () => {
    withStore({ ...SAVED, start_date: '2026-03-10' })
    expect([...(await listFillRateYearsWithData('d1', [2024, 2025, 2026]))]).toEqual([2026])
    resolver = (c) => {
      if (c.table === 'detachments') return { data: { ...SAVED, start_date: '2026-03-10' } as unknown as unknown[], error: null }
      if (c.table === 'dtr_entries' && yearOf(c) === 2025) return { data: [{ work_date: '2025-03-01' }], error: null }
      return { data: [], error: null }
    }
    expect([...(await listFillRateYearsWithData('d1', [2024, 2025, 2026]))].sort()).toEqual([2025, 2026])
  })

  // Catches (#2386): the daily fill-rate grid requiring guards for days before the store existed.
  it('required is 0 before the start date and the saved count from it', async () => {
    withStore({ ...SAVED, start_date: '2026-03-10' })
    const rows = await listDetachmentFillRateForYear('d1', 2026)
    expect(rows.find((r) => r.dateIso === '2026-03-09')?.required).toBe(0)
    expect(rows.find((r) => r.dateIso === '2026-03-10')?.required).toBe(2)
  })

  // Catches: the saved count reviving for a covered store (an ENDED permanent row) in the year-filtered IDOF read.
  it('a store whose only permanent IDOF ENDED reads required 0, not its saved ds=2 (loader level)', async () => {
    withStore(SAVED, [endedPermanent])
    const rows = await listDetachmentFillRateForYear('d1', 2026)
    expect(rows[0].required).toBe(0)
  })

  // Catches: a failed year-filtered IDOF read (the live temporary -2 row never loaded) becoming an empty ledger, so an
  // uncovered saved ds=2 store reports required=2 (false understaffing) instead of the page failing.
  it('a failed year-filtered IDOF read throws instead of returning the bare saved count', async () => {
    resolver = (c) => {
      if (c.table === 'detachments') return { data: SAVED as unknown as unknown[], error: null }
      if (isCoverageRead(c)) return { data: [], error: null }
      if (c.table === 'idof_entries') return { data: null, error: { message: 'boom' } }
      return { data: [], error: null }
    }
    await expect(listDetachmentFillRateForYear('d1', 2026)).rejects.toThrow('boom')
  })

  // Catches (#2336): the fill-rate grid reading 0 required for every day of a saved-count store.
  it("a saved-count store's required DS per day is its saved ds_count", async () => {
    withStore(SAVED)
    const rows = await listDetachmentFillRateForYear('d1', 2026)
    expect(rows[0]).toMatchObject({ dateIso: '2026-01-01', required: 2 })
  })
})
