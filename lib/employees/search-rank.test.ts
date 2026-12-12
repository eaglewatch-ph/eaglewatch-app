import { describe, it, expect } from 'vitest'
import {
  rankEmployees, pageOfRanked, filterRankedByStatus, withinRankCap, RANK_CAP, type RankInput,
} from './search-rank'

let seq = 0
function emp(over: Partial<RankInput> & { name: string }): RankInput {
  seq++
  return {
    id: over.id ?? `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    full_name: over.name,
    guard_code: over.guard_code ?? null,
    previous_guard_codes: over.previous_guard_codes ?? null,
    status: over.status ?? 'on_duty',
  }
}
const names = (r: { row: RankInput }[]) => r.map((x) => x.row.full_name)

describe('rankEmployees', () => {
  it('puts the exact-code region first, even for an inactive guard', () => {
    const rows = [
      emp({ name: 'Cruz, Ana', guard_code: 'EW-1002', status: 'on_duty' }),
      emp({ name: 'Zulu, Zed', guard_code: 'EW-100', status: 'resigned' }),
    ]
    expect(names(rankEmployees(rows, ['EW-100']))).toEqual(['Zulu, Zed', 'Cruz, Ana'])
  })
  it('matches guard_code case-insensitively but previous codes case-sensitively', () => {
    const a = emp({ name: 'B, B', guard_code: 'ew-7' })
    const b = emp({ name: 'A, A', previous_guard_codes: ['OLD_123'] })
    const c = emp({ name: 'C, C', previous_guard_codes: ['old_123'] })
    expect(rankEmployees([a, b, c], ['EW-7'])[0].exact).toBe(true)
    const r = rankEmployees([b, c], ['OLD_123'])
    expect(r.map((x) => x.exact)).toEqual([true, false])
  })
  it('orders tiers Active, In Process, Temporarily Inactive, Permanently Inactive', () => {
    const rows = [
      emp({ name: 'Cruz, D', status: 'resigned' }),
      emp({ name: 'Cruz, C', status: 'on_sick_leave' }),
      emp({ name: 'Cruz, B', status: 'new_guard' }),
      emp({ name: 'Cruz, A', status: 'on_duty' }),
    ]
    expect(names(rankEmployees(rows, ['cruz']))).toEqual(['Cruz, A', 'Cruz, B', 'Cruz, C', 'Cruz, D'])
  })
  it('ranks statuses outside every tier (office cohort) with Active', () => {
    const rows = [emp({ name: 'Cruz, Z', status: 'on_sick_leave' }), emp({ name: 'Cruz, Y', status: 'office_staff' })]
    expect(names(rankEmployees(rows, ['cruz']))).toEqual(['Cruz, Y', 'Cruz, Z'])
  })
  it('scores surname whole-word > given whole-word > surname prefix > substring', () => {
    const rows = [
      emp({ name: 'Rodriguez, Maria' }),   // substring of surname? "rod" prefix of surname -> 2
      emp({ name: 'Smith, Rod' }),          // given whole word -> 3
      emp({ name: 'Rod, Peter' }),          // surname whole word -> 4
      emp({ name: 'Brodie, Anna' }),        // substring -> 1
    ]
    expect(names(rankEmployees(rows, ['rod']))).toEqual(['Rod, Peter', 'Smith, Rod', 'Rodriguez, Maria', 'Brodie, Anna'])
  })
  it('treats the middle name as a given word and handles multi-word surnames', () => {
    const rows = [emp({ name: 'Dela Cruz, Juan Santos' }), emp({ name: 'Santos, Pedro' })]
    expect(names(rankEmployees(rows, ['santos']))).toEqual(['Santos, Pedro', 'Dela Cruz, Juan Santos'])
    expect(rankEmployees(rows, ['cruz'])[0].score).toBe(4)
  })
  it('folds accents on both sides', () => {
    const rows = [emp({ name: 'Peña, Luis' }), emp({ name: 'Lopez, Pena' })]
    expect(names(rankEmployees(rows, ['Pena']))).toEqual(['Peña, Luis', 'Lopez, Pena'])
    expect(rankEmployees(rows, ['Peña'])[0].score).toBe(4)
  })
  it('uses the best token score and breaks ties by whole-word token count', () => {
    const rows = [
      emp({ name: 'Cruz, Juanito' }),           // cruz=4, juan=1 (substring) -> best 4, whole 1
      emp({ name: 'Cruz, Juan' }),              // cruz=4, juan=3 -> best 4, whole 2
    ]
    expect(names(rankEmployees(rows, ['cruz', 'juan']))).toEqual(['Cruz, Juan', 'Cruz, Juanito'])
  })
  it('is deterministic: full_name then id break remaining ties, regardless of input order', () => {
    const a = emp({ id: 'a', name: 'Same, Name' })
    const b = emp({ id: 'b', name: 'Same, Name' })
    const c = emp({ id: 'c', name: 'Same, Name' })
    expect(rankEmployees([c, a, b], ['same']).map((x) => x.row.id)).toEqual(['a', 'b', 'c'])
    expect(rankEmployees([b, c, a], ['same']).map((x) => x.row.id)).toEqual(['a', 'b', 'c'])
  })
  it('does not mutate its input', () => {
    const rows = [emp({ name: 'B, B' }), emp({ name: 'A, A' })]
    const copy = [...rows]
    rankEmployees(rows, ['a'])
    expect(rows).toEqual(copy)
  })
})

describe('pageOfRanked regions', () => {
  // 1 exact (resigned), 3 active partials, 5 resigned partials
  function fixture() {
    const rows: RankInput[] = [
      emp({ id: 'x1', name: 'Exact, Old', guard_code: 'EW-5', status: 'resigned' }),
      ...['1', '2', '3'].map((n) => emp({ id: `a${n}`, name: `Cruz ${n}, A`, status: 'on_duty' })),
      ...['1', '2', '3', '4', '5'].map((n) => emp({ id: `r${n}`, name: `Cruz ${n}, R`, status: 'resigned' })),
    ]
    return rankEmployees(rows, ['EW-5'])
  }

  it('labels the exact region and mutes an inactive exact match; active partials follow unmuted', () => {
    const rows: RankInput[] = [
      emp({ id: 'x1', name: 'Exact, Old', guard_code: 'EW-5', status: 'resigned' }),
      emp({ id: 'a1', name: 'Ew5, A', status: 'on_duty' }),
    ]
    const ranked = rankEmployees(rows, ['EW-5'])
    const { rows: page } = pageOfRanked(ranked, 1, 20, { regions: true })
    expect(page.map((p) => p.row.id)).toEqual(['x1', 'a1'])
    expect(page[0]).toMatchObject({ exactLabel: true, muted: true, terminalDivider: null })
    expect(page[1]).toMatchObject({ exactLabel: false, muted: false, terminalDivider: null })
  })

  it('puts the divider at the first non-exact Permanently Inactive row with the whole-result count', () => {
    const ranked = fixture()
    const { rows: page } = pageOfRanked(ranked, 1, 20, { regions: true })
    const ids = page.map((p) => p.row.id)
    expect(ids[0]).toBe('x1')
    const dividerRows = page.filter((p) => p.terminalDivider !== null)
    expect(dividerRows).toHaveLength(1)
    expect(dividerRows[0].row.id).toBe('r1')
    expect(dividerRows[0].terminalDivider).toBe(5)
    // an inactive exact match is NOT counted in N and gets no divider of its own
    expect(page[0].terminalDivider).toBeNull()
  })

  it('repeats the divider at the top of a page that starts inside the block, and the label only where the exact region is', () => {
    const ranked = fixture() // 9 rows: x1, a1-a3, r1-r5
    const p2 = pageOfRanked(ranked, 2, 4, { regions: true }) // rows index 4..7 => r1..r4 (block starts at index 4)
    expect(p2.rows[0]).toMatchObject({ terminalDivider: 5, exactLabel: false })
    expect(p2.rows.slice(1).every((r) => r.terminalDivider === null)).toBe(true)
    const p3 = pageOfRanked(ranked, 3, 3, { regions: true }) // index 6..8 => r3, r4, r5 : starts inside the block
    expect(p3.rows[0].terminalDivider).toBe(5)
    expect(p3.rows.every((r) => r.muted)).toBe(true)
    const p1 = pageOfRanked(ranked, 1, 3, { regions: true })
    expect(p1.rows[0].exactLabel).toBe(true)
    expect(p1.rows.filter((r) => r.exactLabel)).toHaveLength(1)
  })

  it('repeats the exact label at the top of every page the exact region spans', () => {
    const rows = ['1', '2', '3'].map((n) => emp({ id: `e${n}`, name: `E${n}, X`, guard_code: 'EW-9' }))
    const ranked = rankEmployees(rows, ['EW-9'])
    expect(pageOfRanked(ranked, 1, 2, { regions: true }).rows[0].exactLabel).toBe(true)
    expect(pageOfRanked(ranked, 2, 2, { regions: true }).rows[0].exactLabel).toBe(true)
  })

  it('shows no divider when nothing precedes the Permanently Inactive block', () => {
    const rows = ['1', '2'].map((n) => emp({ id: `r${n}`, name: `Cruz ${n}, R`, status: 'dismissed' }))
    const { rows: page } = pageOfRanked(rankEmployees(rows, ['cruz']), 1, 10, { regions: true })
    expect(page.every((p) => p.terminalDivider === null)).toBe(true)
    expect(page.every((p) => p.muted)).toBe(true)
  })

  it('adds no markers in grouped mode and reports the whole total', () => {
    const ranked = fixture()
    const { total, rows } = pageOfRanked(ranked, 1, 3, { regions: false })
    expect(total).toBe(9)
    expect(rows.every((r) => !r.exactLabel && r.terminalDivider === null && !r.muted)).toBe(true)
  })

  it('returns an empty page past the end', () => {
    expect(pageOfRanked(fixture(), 9, 20, { regions: true }).rows).toEqual([])
  })
})

describe('filterRankedByStatus (tier sections slice one ranked array)', () => {
  it('keeps ranked order within each tier slice and computes divider counts on the slice', () => {
    const rows = [
      emp({ id: 'a', name: 'Cruz, A', status: 'on_duty' }),
      emp({ id: 'b', name: 'Cruz, B', status: 'new_guard' }),
      emp({ id: 'c', name: 'Cruz, C', status: 'resigned' }),
    ]
    const ranked = rankEmployees(rows, ['cruz'])
    expect(filterRankedByStatus(ranked, ['resigned']).map((r) => r.row.id)).toEqual(['c'])
    expect(filterRankedByStatus(ranked, null)).toHaveLength(3)
    expect(pageOfRanked(filterRankedByStatus(ranked, ['on_duty']), 1, 10, { regions: false }).total).toBe(1)
  })
})

describe('cap and duplicate-name pagination', () => {
  const make = (n: number) => Array.from({ length: n }, (_, i) =>
    emp({ id: `id-${String(i).padStart(5, '0')}`, name: 'Duplicate, Name', status: i % 7 === 0 ? 'resigned' : 'on_duty' }))

  it('RANK_CAP is 1,500 and 1,501 fetched rows (RANK_CAP + 1) trips the A-Z fallback', () => {
    expect(RANK_CAP).toBe(1500)
    expect(withinRankCap(1000)).toBe(true)
    expect(withinRankCap(1500)).toBe(true)
    expect(withinRankCap(1501)).toBe(false)
  })

  it.each([1000, 1500, 1501])('paginates %i duplicate-name rows with no repeats or gaps, whatever the input order', (n) => {
    const rows = make(n)
    const shuffled = [...rows].reverse()
    const ranked = rankEmployees(shuffled, ['duplicate'])
    const seen: string[] = []
    for (let p = 1; p <= Math.ceil(n / 50); p++) {
      seen.push(...pageOfRanked(ranked, p, 50, { regions: true }).rows.map((r) => r.row.id))
    }
    expect(seen).toHaveLength(n)
    expect(new Set(seen).size).toBe(n)
    expect(seen).toEqual(rankEmployees(rows, ['duplicate']).map((r) => r.row.id))
  })
})

describe('section slicing combinations (grouped / tier-filtered)', () => {
  const rows = [
    emp({ id: 'e', name: 'Code, Exact', guard_code: 'EW-3', status: 'on_sick_leave' }),
    emp({ id: 'a1', name: 'Ew3, A', status: 'on_duty' }),
    emp({ id: 'a2', name: 'Ew3, B', status: 'on_duty' }),
    emp({ id: 'r1', name: 'Ew3, C', status: 'resigned' }),
  ]
  const ranked = rankEmployees(rows, ['EW-3'])

  it('grouped: each tier slices the one ranked array with no markers', () => {
    const active = pageOfRanked(filterRankedByStatus(ranked, ['on_duty']), 1, 10, { regions: false })
    expect(active.rows.map((r) => r.row.id)).toEqual(['a1', 'a2'])
    const temp = pageOfRanked(filterRankedByStatus(ranked, ['on_sick_leave']), 1, 10, { regions: false })
    expect(temp.rows[0]).toMatchObject({ exactLabel: false, muted: false })
  })
  it('ungrouped tier-filtered to Permanently Inactive: muted rows, no divider', () => {
    const page = pageOfRanked(filterRankedByStatus(ranked, ['resigned']), 1, 10, { regions: true })
    expect(page.rows).toHaveLength(1)
    expect(page.rows[0]).toMatchObject({ muted: true, terminalDivider: null })
  })
  it('ungrouped all: exact label, then actives, then the divider with count 1', () => {
    const page = pageOfRanked(ranked, 1, 10, { regions: true })
    expect(page.rows.map((r) => [r.row.id, r.exactLabel, r.terminalDivider, r.muted])).toEqual([
      ['e', true, null, false],
      ['a1', false, null, false],
      ['a2', false, null, false],
      ['r1', false, 1, true],
    ])
  })
})
