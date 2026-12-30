import { describe, it, expect } from 'vitest'
import { buildDriftCells, driftingIdSet, driftingIdsForRows, hasExplicitWindow, type DriftInput } from './drift'
import type { IdofEntry } from '@/types/master-lists'

const TODAY = '2026-06-22'

function idof(detId: string, hoursPerDay: number): IdofEntry {
  return {
    id: `idof-${detId}-${hoursPerDay}`, detachment_id: detId, idof_number: 'X',
    post_type: 'permanent', request_type: 'increase', hours_per_day: hoursPerDay,
    start_date: null, end_date: null,
    sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
    sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1,
  } as unknown as IdofEntry
}

function det(id: string, dsHours: number | null): DriftInput {
  const end = dsHours == null ? null : `${String(6 + dsHours).padStart(2, '0')}:00:00`
  return {
    id, name: `Det ${id}`, status: 'operational',
    duty_ds_start: dsHours == null ? null : '06:00:00', duty_ds_end: end,
    duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
  }
}

describe('buildDriftCells', () => {
  it('flags drift when explicit window length != IDOF hours', () => {
    const cells = buildDriftCells([det('a', 10)], new Map([['a', [idof('a', 12)]]]), TODAY)
    const c = cells.get('a')!
    expect(c.status).toBe('drift')
    expect(c.sortValue).toBe(1)
    expect(c.tooltip).toBe('DS 10h ≠ IDOF 12h')
  })
  it('multi-rate shift always drifts and lists each rate (sorted)', () => {
    const cells = buildDriftCells(
      [det('e', 12)],
      new Map([['e', [idof('e', 12), idof('e', 8)]]]),
      TODAY,
    )
    const c = cells.get('e')!
    expect(c.status).toBe('drift')
    expect(c.tooltip).toBe('DS 12h ≠ IDOF 8h, 12h')
  })
  it('skips terminated detachments — active-only scope (matches the anomaly/digest)', () => {
    // A 10h window vs a 12h IDOF WOULD drift if the store were active; terminated
    // stores are out of scope (their stale mismatch is unactionable).
    const cells = buildDriftCells(
      [{ ...det('t', 10), status: 'terminated' }],
      new Map([['t', [idof('t', 12)]]]), TODAY,
    )
    const c = cells.get('t')!
    expect(c.status).toBe('none')
    expect(c.sortValue).toBeNull()
  })
  it('marks in_sync when window matches IDOF', () => {
    const c = buildDriftCells([det('b', 12)], new Map([['b', [idof('b', 12)]]]), TODAY).get('b')!
    expect(c.status).toBe('in_sync'); expect(c.sortValue).toBe(0); expect(c.tooltip).toBeNull()
  })
  it('marks none when there is no explicit window', () => {
    const c = buildDriftCells([det('c', null)], new Map([['c', [idof('c', 12)]]]), TODAY).get('c')!
    expect(c.status).toBe('none'); expect(c.sortValue).toBeNull()
  })
  it('marks none when an explicit window has no IDOF to compare against', () => {
    expect(buildDriftCells([det('d', 10)], new Map(), TODAY).get('d')!.status).toBe('none')
  })
  it('driftingIdSet returns only drifting ids', () => {
    const cells = buildDriftCells(
      [det('a', 10), det('b', 12), det('c', null)],
      new Map([['a', [idof('a', 12)]], ['b', [idof('b', 12)]], ['c', [idof('c', 12)]]]), TODAY,
    )
    expect([...driftingIdSet(cells)]).toEqual(['a'])
  })
  it('hasExplicitWindow is true with any duty time set', () => {
    expect(hasExplicitWindow(det('a', 10))).toBe(true)
    expect(hasExplicitWindow(det('c', null))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// driftingIdsForRows — cross-RSC-boundary async reader
// ---------------------------------------------------------------------------

/** Build a fake Supabase client whose idof_entries query returns `rows`.
 *  The query chain is: .from().select().in().eq().eq().lte().or() → { data, error }.
 *  Each method returns `this` so chaining works; the last `.or()` resolves. */
function makeFakeSupabase(idofRows: IdofEntry[]) {
  const chain: Record<string, unknown> = {}
  const resolve = async () => ({ data: idofRows, error: null })
  chain.or = resolve
  chain.lte = () => chain
  chain.eq = () => chain
  chain.in = () => chain
  chain.select = () => chain
  chain.from = () => chain
  return chain as { from: (t: string) => typeof chain }
}

describe('driftingIdsForRows', () => {
  // Rows for the 4 test detachments:
  //   a = active,     10h window → 12h IDOF  ⇒ DRIFT
  //   b = active,     12h window → 12h IDOF  ⇒ in_sync
  //   c = terminated, 10h window → 12h IDOF  ⇒ excluded (active-only)
  //   d = active,     no window              ⇒ not eligible
  const rows: DriftInput[] = [
    { ...det('a', 10), status: 'operational' },
    { ...det('b', 12), status: 'operational' },
    { ...det('c', 10), status: 'terminated' },
    { ...det('d', null), status: 'operational' },
  ]

  it('returns only ids of active drifting detachments', async () => {
    // One 12h IDOF per detachment — a drifts (10h≠12h), b in_sync (12h=12h),
    // c excluded (terminated), d excluded (no window)
    const fakeSupabase = makeFakeSupabase([
      idof('a', 12), idof('b', 12), idof('c', 12), idof('d', 12),
    ])
    const result = await driftingIdsForRows(fakeSupabase as any, rows, TODAY)
    expect(result).toEqual(['a'])
  })

  it('active + matching window → empty result', async () => {
    const fakeSupabase = makeFakeSupabase([idof('b', 12)])
    const result = await driftingIdsForRows(fakeSupabase as any, [rows[1]], TODAY)
    expect(result).toEqual([])
  })

  it('terminated detachment with drift → excluded', async () => {
    const fakeSupabase = makeFakeSupabase([idof('c', 12)])
    const result = await driftingIdsForRows(fakeSupabase as any, [rows[2]], TODAY)
    expect(result).toEqual([])
  })

  it('active but no explicit window → not eligible', async () => {
    const fakeSupabase = makeFakeSupabase([idof('d', 12)])
    const result = await driftingIdsForRows(fakeSupabase as any, [rows[3]], TODAY)
    expect(result).toEqual([])
  })
})

// #544: the column must be fed the cancellations, or a cancelled rate keeps a correct store on the mismatch list.
describe('loadDetachmentDrift reads cancelled guard orders', () => {
  it('does not flag a 10h window whose old 12h order was cancelled', async () => {
    const rows = [
      idof('a', 12), { ...idof('a', 12), id: 'cut', request_type: 'decrease' }, idof('a', 10),
    ] as IdofEntry[]
    const filters: [string, unknown][] = []
    const chain: Record<string, unknown> = {}
    chain.eq = (col: string, value: unknown) => { filters.push([col, value]); return chain }
    chain.or = async () => ({
      data: rows.filter((r) => filters.every(([col, value]) => (r as unknown as Record<string, unknown>)[col] === value)),
      error: null,
    })
    chain.from = chain.select = chain.in = chain.lte = () => chain
    expect(await driftingIdsForRows(chain, [det('a', 10)], TODAY)).toEqual([])
  })
})
