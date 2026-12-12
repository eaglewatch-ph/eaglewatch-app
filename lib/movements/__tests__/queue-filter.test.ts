import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import type { GuardSearch } from '@/lib/movements/guard-search'
import {
  GM_ALL_STATUSES,
  GM_SECTION_ORDER,
  applyGmSectionFilter,
  applyGmStatusFilter,
  describeGmFilter,
  deserializeGmFilter,
  parseGmFilter,
  serializeGmFilter,
  type GmFilter,
} from '@/lib/movements/queue-filter'

// A recording fake builder: every chained method logs its call and returns the builder.
type Call = [string, ...unknown[]]
function recorder() {
  const calls: Call[] = []
  const b: Record<string, (...a: unknown[]) => unknown> = {}
  for (const m of ['eq', 'neq', 'gte', 'lte', 'is', 'in', 'or', 'ilike', 'not']) {
    b[m] = (...a) => {
      calls.push([m, ...a])
      return b
    }
  }
  return { b, calls }
}

const TODAY = '2026-10-09'
const NO_SEARCH: GuardSearch = { tokens: [], codeIds: [] }

describe('parseGmFilter', () => {
  it('defaults acknowledged / back_to_duty / deployed to today, the rest to no bound', () => {
    const f = parseGmFilter({}, TODAY)
    expect(f.dates.acknowledged.from).toBe(TODAY)
    // Catches: an approval made yesterday dropping out of "Approved — waiting for Assignment Order".
    expect(f.dates.approved_back_to_duty.from).toBe('')
    expect(f.dates.back_to_duty.from).toBe(TODAY)
    expect(f.dates.deployed.from).toBe(TODAY)
    for (const s of ['pending', 'needs_review', 'flagged', 'approved_back_to_duty'] as const) expect(f.dates[s]).toEqual({ from: '', to: '' })
    expect(f.dates.acknowledged.to).toBe('')
    expect(f.type).toBe('all')
    expect(f.det).toBeNull()
    expect(f.q).toBe('')
  })

  it("reads acknowledged from 'from'/'to' and the others from '<status>_from' / '<status>_to'", () => {
    const f = parseGmFilter(
      {
        from: '2026-10-01', to: '2026-10-02',
        pending_from: '2026-09-01', pending_to: '2026-09-02',
        needs_review_from: '2026-09-03', needs_review_to: '2026-09-04',
        flagged_from: '2026-09-05', flagged_to: '2026-09-06',
        approved_back_to_duty_from: '2026-09-07', approved_back_to_duty_to: '2026-09-08',
        back_to_duty_from: '2026-09-09', back_to_duty_to: '2026-09-10',
        deployed_from: '2026-09-11', deployed_to: '2026-09-12',
        type: 'assignment_order', det: 'det-1', q: 'cruz',
      },
      TODAY,
    )
    expect(f.dates).toEqual({
      acknowledged: { from: '2026-10-01', to: '2026-10-02' },
      pending: { from: '2026-09-01', to: '2026-09-02' },
      needs_review: { from: '2026-09-03', to: '2026-09-04' },
      flagged: { from: '2026-09-05', to: '2026-09-06' },
      approved_back_to_duty: { from: '2026-09-07', to: '2026-09-08' },
      back_to_duty: { from: '2026-09-09', to: '2026-09-10' },
      deployed: { from: '2026-09-11', to: '2026-09-12' },
    })
    expect([f.type, f.det, f.q]).toEqual(['assignment_order', 'det-1', 'cruz'])
  })

  it('explicit empty = cleared; omitted = today', () => {
    expect(parseGmFilter({ from: '' }, TODAY).dates.acknowledged.from).toBe('')
    expect(parseGmFilter({}, TODAY).dates.acknowledged.from).toBe(TODAY)
    expect(parseGmFilter({ deployed_from: '' }, TODAY).dates.deployed.from).toBe('')
    expect(parseGmFilter({ det: '' }, TODAY).det).toBeNull()
  })
})

describe('serialize / deserialize', () => {
  it('round-trips', () => {
    const f = parseGmFilter({ type: 'assignment_order', det: 'd1', q: 'dela cruz', pending_from: '2026-09-01' }, TODAY)
    expect(deserializeGmFilter(serializeGmFilter(f))).toEqual(f)
  })

  it('PHT midnight: a filter serialized on the 9th and deserialized when "today" is the 10th still means the 9th', () => {
    const serialized = serializeGmFilter(parseGmFilter({}, '2026-10-09'))
    // deserialize takes no clock at all — and a later parse with the new day does NOT leak in
    const back = deserializeGmFilter(serialized)
    expect(back.dates.acknowledged.from).toBe('2026-10-09')
    expect(back.dates.deployed.from).toBe('2026-10-09')
    expect(parseGmFilter({}, '2026-10-10').dates.acknowledged.from).toBe('2026-10-10') // the page itself moves on; the frozen filter does not
  })

  it("round-trips scope 'open' and refuses any other scope", () => {
    const f = { ...parseGmFilter({}, TODAY), scope: 'open' as const }
    expect(serializeGmFilter(f).scope).toBe('open')
    expect(deserializeGmFilter(serializeGmFilter(f))).toEqual(f)
    expect('scope' in serializeGmFilter(parseGmFilter({}, TODAY))).toBe(false) // the export filter never carries it
    expect(() => deserializeGmFilter({ ...serializeGmFilter(f), scope: 'all' })).toThrow('Invalid filter')
  })

  it('serializes every dated status explicitly (a flat, JSON-safe record)', () => {
    const s = serializeGmFilter(parseGmFilter({}, TODAY))
    expect(JSON.parse(JSON.stringify(s))).toEqual(s)
    expect(s.acknowledged_from).toBe(TODAY)
    expect(s.pending_from).toBe('')
    expect(Object.keys(s)).toHaveLength(3 + 7 * 2)
  })

  it("accepts 2026-02-30 exactly as the page does (phtDayBoundsUtc rolls it over), but not month 13", () => {
    const ok = serializeGmFilter(parseGmFilter({}, TODAY))
    expect(() => phtDayBoundsUtc('2026-02-30')).not.toThrow() // the page's own parse tolerates it
    expect(deserializeGmFilter({ ...ok, pending_to: '2026-02-30' }).dates.pending.to).toBe('2026-02-30')
    expect(() => deserializeGmFilter({ ...ok, pending_to: '2026-13-01' })).toThrow('Invalid filter')
  })

  it('rejects a non-date from, an unknown status key, and a non-string type', () => {
    const ok = serializeGmFilter(parseGmFilter({}, TODAY))
    expect(() => deserializeGmFilter({ ...ok, acknowledged_from: '2026-13-40' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, deployed_from: '10/09/2026' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, cancelled_from: '2026-10-09' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, type: 7 as never })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, q: null })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, det: 5 as never })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ok, pending_from: undefined as never })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter(null as never)).toThrow('Invalid filter')
    expect(() => deserializeGmFilter([] as never)).toThrow('Invalid filter')
    const { pending_from: _drop, ...missing } = ok
    void _drop
    expect(() => deserializeGmFilter(missing)).toThrow('Invalid filter')
  })

  it('accepts every value the page itself renders fine (no false "Invalid filter" on a URL that works)', () => {
    // The page passes ?type / ?det / ?q straight to the query: an unknown type
    // or a non-uuid det yields an empty section, never an error page.
    const long = 'cruz '.repeat(200)
    const f = parseGmFilter({ type: 'not_a_real_type', det: 'not-a-uuid', q: long, from: '', deployed_to: '2026-12-31' }, TODAY)
    const back = deserializeGmFilter(serializeGmFilter(f))
    expect(back).toEqual(f)
    expect(back.q).toBe(long)
    // an empty ?type= is "type = ''" to the page (a section with no rows), not an error
    expect(() => deserializeGmFilter(serializeGmFilter(parseGmFilter({ type: '' }, TODAY)))).not.toThrow()
    // a cleared range (the page's explicit empty) round-trips as cleared
    expect(back.dates.acknowledged.from).toBe('')
  })
})

describe('applyGmStatusFilter — golden builder calls', () => {
  const run = (status: Parameters<typeof applyGmStatusFilter>[1], f: GmFilter, gs: GuardSearch = NO_SEARCH) => {
    const { b, calls } = recorder()
    const out = applyGmStatusFilter(b, status, f, gs)
    expect(out).toBe(b)
    return calls
  }
  const base = () => parseGmFilter({}, TODAY)

  it('always starts with eq(review_status, status)', () => {
    // back_to_duty is not a rendered section (not in GM_ALL_STATUSES) but the page still queries it for the RBTD
    // parent-leave resolution, so its eq(review_status) path stays pinned explicitly.
    for (const s of [...GM_ALL_STATUSES, 'back_to_duty' as const]) expect(run(s, base())[0]).toEqual(['eq', 'review_status', s])
  })

  it('acknowledged → gte(reviewed_at, PHT start of the day)', () => {
    expect(run('acknowledged', base())).toEqual([
      ['eq', 'review_status', 'acknowledged'],
      ['gte', 'reviewed_at', phtDayBoundsUtc(TODAY).gteUtc],
    ])
  })

  it('deployed → gte(effective_date, the plain date)', () => {
    expect(run('deployed', base())).toEqual([
      ['eq', 'review_status', 'deployed'],
      ['gte', 'effective_date', TODAY],
    ])
  })

  it('approved_back_to_duty / back_to_duty / flagged key off reviewed_at; pending / needs_review off created_at', () => {
    const f = parseGmFilter({ flagged_from: '2026-10-01', approved_back_to_duty_from: '2026-10-02', back_to_duty_from: '2026-10-03', needs_review_from: '2026-10-04' }, TODAY)
    expect(run('flagged', f)[1]).toEqual(['gte', 'reviewed_at', phtDayBoundsUtc('2026-10-01').gteUtc])
    expect(run('approved_back_to_duty', f)[1]).toEqual(['gte', 'reviewed_at', phtDayBoundsUtc('2026-10-02').gteUtc])
    expect(run('back_to_duty', f)[1]).toEqual(['gte', 'reviewed_at', phtDayBoundsUtc('2026-10-03').gteUtc])
    expect(run('needs_review', f)[1]).toEqual(['gte', 'created_at', phtDayBoundsUtc('2026-10-04').gteUtc])
  })

  it('pending with a range → gte + lte on created_at (PHT day bounds)', () => {
    const f = parseGmFilter({ pending_from: '2026-09-01', pending_to: '2026-09-05' }, TODAY)
    expect(run('pending', f)).toEqual([
      ['eq', 'review_status', 'pending'],
      ['gte', 'created_at', phtDayBoundsUtc('2026-09-01').gteUtc],
      ['lte', 'created_at', phtDayBoundsUtc('2026-09-05').lteUtc],
    ])
  })

  it('pending with no range adds no date filter', () => {
    expect(run('pending', base())).toEqual([['eq', 'review_status', 'pending']])
  })

  it('a cleared acknowledged range adds no date filter', () => {
    expect(run('acknowledged', parseGmFilter({ from: '' }, TODAY))).toEqual([['eq', 'review_status', 'acknowledged']])
  })

  it('deployed with a to bound → lte(effective_date, to)', () => {
    const f = parseGmFilter({ deployed_from: '', deployed_to: '2026-10-31' }, TODAY)
    expect(run('deployed', f)).toEqual([['eq', 'review_status', 'deployed'], ['lte', 'effective_date', '2026-10-31']])
  })

  it('borrowed → active loans only: is(returned_at, null); no date filter', () => {
    expect(run('borrowed', base())).toEqual([['eq', 'review_status', 'borrowed'], ['is', 'returned_at', null]])
  })

  it('cancelled / withdrawn carry no date filter', () => {
    expect(run('cancelled', base())).toEqual([['eq', 'review_status', 'cancelled']])
    expect(run('withdrawn', base())).toEqual([['eq', 'review_status', 'withdrawn']])
  })

  it("type: 'assignment_order' → eq(movement_type); 'all' adds nothing", () => {
    expect(run('pending', parseGmFilter({ type: 'assignment_order' }, TODAY))).toContainEqual(['eq', 'movement_type', 'assignment_order'])
    expect(run('pending', parseGmFilter({ type: 'all' }, TODAY)).some((c) => c[1] === 'movement_type')).toBe(false)
  })

  it('det → eq(detachment_id, det)', () => {
    expect(run('pending', parseGmFilter({ det: 'det-9' }, TODAY))).toContainEqual(['eq', 'detachment_id', 'det-9'])
  })

  it('applies the guard search as AND-ed .or() calls, after the structural filters', () => {
    const gs: GuardSearch = { tokens: ['cruz', '007'], codeIds: [[], ['e1']] }
    const calls = run('pending', base(), gs)
    expect(calls.slice(-2)).toEqual([
      ['or', 'guard_full_name.ilike.%cruz%'],
      ['or', 'guard_full_name.ilike.%007%,guard_id.in.(e1)'],
    ])
  })
})

describe('applyGmSectionFilter', () => {
  const run = (id: Parameters<typeof applyGmSectionFilter>[1], f: GmFilter) => {
    const { b, calls } = recorder()
    expect(applyGmSectionFilter(b, id, f, NO_SEARCH)).toBe(b)
    return calls
  }
  const base = () => parseGmFilter({}, TODAY)

  // Catches: an RBTD row listed twice, or listed in "Other".
  it('an RBTD section reads its namesake status restricted to request_back_to_duty; the Other section excludes it', () => {
    const rbtd = run('rbtd_flagged', base())
    expect(rbtd).toContainEqual(['eq', 'review_status', 'flagged'])
    expect(rbtd).toContainEqual(['eq', 'movement_type', 'request_back_to_duty'])
    const other = run('flagged', base())
    expect(other).toContainEqual(['neq', 'movement_type', 'request_back_to_duty'])
    expect(other.some((c) => c[0] === 'eq' && c[1] === 'movement_type')).toBe(false)
    for (const id of ['pending', 'needs_review'] as const) expect(run(id, base())).toContainEqual(['neq', 'movement_type', 'request_back_to_duty'])
  })

  it('every other section adds no movement_type clause', () => {
    for (const id of ['acknowledged', 'approved_back_to_duty', 'deployed', 'borrowed', 'cancelled', 'withdrawn'] as const) {
      expect(run(id, base()).some((c) => c[1] === 'movement_type')).toBe(false)
    }
  })

  // Review focus 1: a non-RBTD type filter must not error the RBTD group.
  it('type filter AO ⇒ RBTD sections query an impossible pair, return 0', () => {
    const calls = run('rbtd_pending', parseGmFilter({ type: 'assignment_order' }, TODAY))
    expect(calls).toContainEqual(['eq', 'movement_type', 'assignment_order'])
    expect(calls).toContainEqual(['eq', 'movement_type', 'request_back_to_duty'])
  })

  it('GM_SECTION_ORDER lists every rendered section once (RBTD group, approvals, Other, Done)', () => {
    expect(new Set(GM_SECTION_ORDER).size).toBe(GM_SECTION_ORDER.length)
    expect([...GM_SECTION_ORDER].sort()).toEqual([...GM_ALL_STATUSES, 'rbtd_pending', 'rbtd_needs_review', 'rbtd_flagged'].sort())
  })
})

describe('describeGmFilter', () => {
  it('summarises only what is set', () => {
    const f = parseGmFilter({ type: 'assignment_order', det: 'd1', q: 'cruz', pending_from: '2026-09-01', pending_to: '2026-09-05', from: '' }, '2026-10-09')
    const text = describeGmFilter({ ...f, dates: { ...f.dates, deployed: { from: '', to: '' }, approved_back_to_duty: { from: '', to: '' }, back_to_duty: { from: '', to: '' } } }, { detName: 'Store 149' })
    expect(text).toBe('Type: Assignment Order · Detachment: Store 149 · Search: “cruz” · Pending: 2026-09-01 to 2026-09-05')
  })

  it('says so when nothing narrows the list', () => {
    const f = parseGmFilter({ from: '', approved_back_to_duty_from: '', back_to_duty_from: '', deployed_from: '' }, TODAY)
    expect(describeGmFilter(f, {})).toBe('All movements')
  })

  it("names the open-lists scope", () => {
    const f = parseGmFilter({ det: 'd1', from: '', back_to_duty_from: '', deployed_from: '' }, TODAY)
    expect(describeGmFilter({ ...f, scope: 'open' }, { detName: 'S1' })).toBe('Detachment: S1 · Open lists only')
  })

  it('falls back when the detachment name is unknown', () => {
    const f = parseGmFilter({ det: 'd1', from: '', approved_back_to_duty_from: '', back_to_duty_from: '', deployed_from: '' }, TODAY)
    expect(describeGmFilter(f, {})).toBe('Detachment: selected detachment')
  })
})

describe('GM_ALL_STATUSES = the sections the page renders', () => {
  const page = readFileSync('app/dashboard/admin/deployment/guard-movement/page.tsx', 'utf8')
  it('is exactly the 9 rendered sections, in page order, without back_to_duty', () => {
    expect([...GM_ALL_STATUSES]).toEqual([
      'pending', 'needs_review', 'flagged', 'acknowledged', 'approved_back_to_duty',
      'deployed', 'borrowed', 'cancelled', 'withdrawn',
    ])
    expect(GM_ALL_STATUSES).not.toContain('back_to_duty')
  })
  it('the page renders from GM_SECTION_ORDER (one source) and keeps no local status list', () => {
    expect(page).toContain('GM_SECTION_ORDER.map((id)')
    expect(page).not.toMatch(/ALL_STATUSES[^\n]*\[\s*'pending'/)
    expect(page).not.toContain('= GM_ALL_STATUSES')
  })
})

describe('the queue page cannot drift from the shared filter', () => {
  const page = readFileSync('app/dashboard/admin/deployment/guard-movement/page.tsx', 'utf8')
  it('uses applyGmStatusFilter and no longer inlines the per-section date filters', () => {
    expect(page).toContain('applyGmSectionFilter(')
    expect(page).not.toContain(".gte('reviewed_at'")
    expect(page).not.toContain(".gte('created_at'")
    expect(page).not.toContain(".gte('effective_date'")
    expect(page).not.toContain("q2.eq('movement_type'")
  })
})
