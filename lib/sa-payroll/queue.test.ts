// lib/sa-payroll/queue.test.ts
//
// Covers the pure vocabulary the SA Payroll queue's pagination, filtering and
// sorting rest on. Three failure modes here are silent-wrong rather than loud,
// which is why they're worth pinning:
//   - a filter that doesn't ride on the Prev/Next href → page 2 quietly shows
//     the UNFILTERED list;
//   - an unvalidated uuid reaching PostgREST → the whole query 400s and the
//     section renders as empty rather than erroring;
//   - a sort without the unique `id` tiebreak → LIMIT/OFFSET pages overlap, so
//     some rows appear twice and others never, with a total that looks right.

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_SORT,
  SA_PAYROLL_LENSES,
  applySaPayrollFilter,
  applySaPayrollSort,
  buildHref,
  filterParams,
  formatHours,
  isFilterActive,
  isHoursPending,
  isSubmittedEarly,
  parsePage,
  parsePerPage,
  parseSaPayrollFilter,
  saPayrollSearchOrExpr,
  tokenizeSaPayrollSearch,
} from './queue'

const UUID = '5b936ff9-5475-4c72-b3dd-f163e6c865f2'

describe('parsePerPage', () => {
  it('accepts the allowlisted sizes', () => {
    expect(parsePerPage('50')).toBe(50)
    expect(parsePerPage('5')).toBe(5)
  })

  it('falls back to the default for anything else', () => {
    // A hand-edited URL must not be able to ask for the whole table.
    expect(parsePerPage('10000')).toBe(25)
    expect(parsePerPage('abc')).toBe(25)
    expect(parsePerPage(undefined)).toBe(25)
  })
})

describe('parsePage', () => {
  it('defaults to 1 and rejects non-positive / junk values', () => {
    expect(parsePage(undefined)).toBe(1)
    expect(parsePage('0')).toBe(1)
    expect(parsePage('-3')).toBe(1)
    expect(parsePage('x')).toBe(1)
    expect(parsePage('4')).toBe(4)
  })
})

describe('parseSaPayrollFilter', () => {
  it('reads every filter from the URL params', () => {
    const f = parseSaPayrollFilter({
      q: '  aquino ', period: UUID, sa: UUID, reviewer: UUID,
      from: '2026-01-01', to: '2026-12-31', lens: 'overdue',
    })
    expect(f).toEqual({
      q: 'aquino', periodId: UUID, saId: UUID, reviewerId: UUID,
      from: '2026-01-01', to: '2026-12-31', lens: 'overdue', includeFuture: false,
    })
  })

  it('drops malformed uuids instead of forwarding them to PostgREST', () => {
    const f = parseSaPayrollFilter({ period: 'not-a-uuid', sa: '123', reviewer: '' })
    expect(f.periodId).toBeNull()
    expect(f.saId).toBeNull()
    expect(f.reviewerId).toBeNull()
  })

  it('accepts the submitted_early lens', () => {
    expect(SA_PAYROLL_LENSES).toContain('submitted_early')
    const f = parseSaPayrollFilter({ lens: 'submitted_early' })
    expect(f.lens).toBe('submitted_early')
    expect(isFilterActive(f)).toBe(true)
  })

  it('drops malformed dates and unknown lenses', () => {
    const f = parseSaPayrollFilter({ from: '01/02/2026', to: '2026-13', lens: 'wat' })
    expect(f.from).toBeNull()
    expect(f.to).toBeNull()
    expect(f.lens).toBeNull()
  })

  it('reports whether anything is narrowing the list', () => {
    expect(isFilterActive(parseSaPayrollFilter({}))).toBe(false)
    expect(isFilterActive(parseSaPayrollFilter({ q: 'x' }))).toBe(true)
    expect(isFilterActive(parseSaPayrollFilter({ lens: 'has_hours' }))).toBe(true)
  })

  it('hides not-yet-started periods by default, and counts opting IN as active', () => {
    // TRUE is the non-default here: hiding future periods is the baseline, so
    // `future=1` is the deviation that earns a chip.
    expect(parseSaPayrollFilter({}).includeFuture).toBe(false)
    expect(parseSaPayrollFilter({ future: '1' }).includeFuture).toBe(true)
    expect(parseSaPayrollFilter({ future: 'yes' }).includeFuture).toBe(false)
    expect(isFilterActive(parseSaPayrollFilter({ future: '1' }))).toBe(true)
    expect(filterParams(parseSaPayrollFilter({ future: '1' }))).toEqual({ future: '1' })
  })
})

describe('filterParams + buildHref', () => {
  it('round-trips every active filter so paging keeps it', () => {
    const f = parseSaPayrollFilter({ q: 'aquino', period: UUID, lens: 'has_hours' })
    expect(filterParams(f)).toEqual({ q: 'aquino', period: UUID, lens: 'has_hours' })
  })

  it('round-trips the submitted_early lens so paging keeps it', () => {
    const f = parseSaPayrollFilter({ lens: 'submitted_early' })
    expect(filterParams(f)).toEqual({ lens: 'submitted_early' })
    expect(buildHref(filterParams(f), { pending_page: '2' })).toBe('?lens=submitted_early&pending_page=2')
  })

  it('omits cleared filters rather than leaving empty stubs', () => {
    expect(filterParams(parseSaPayrollFilter({}))).toEqual({})
    expect(buildHref({})).toBe('?')
    expect(buildHref({ q: '', period: undefined, sa: UUID })).toBe(`?sa=${UUID}`)
  })

  it('lets an override replace a base param (the page-number case)', () => {
    expect(buildHref({ q: 'a', pending_page: '2' }, { pending_page: '3' }))
      .toBe('?q=a&pending_page=3')
  })
})

describe('tokenizeSaPayrollSearch', () => {
  it('treats the comma in "Last, First" as a separator', () => {
    expect(tokenizeSaPayrollSearch('Puleya, Pugufo')).toEqual(['Puleya', 'Pugufo'])
  })

  it('escapes ILIKE wildcards so they match literally', () => {
    expect(tokenizeSaPayrollSearch('50%_x')).toEqual(['50\\%\\_x'])
  })

  it('strips PostgREST .or() metacharacters', () => {
    expect(tokenizeSaPayrollSearch('a (b) c\\d')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('caps token count so the query URL cannot be pushed to truncation', () => {
    expect(tokenizeSaPayrollSearch('a b c d e f g h i')).toHaveLength(6)
  })

  it('ORs the token across both searchable columns', () => {
    expect(saPayrollSearchOrExpr('aquino'))
      .toBe('sa_name.ilike.%aquino%,sa_guard_code.ilike.%aquino%')
  })
})

// Minimal builder stub recording the .order() calls, so the tiebreak contract is
// asserted rather than assumed.
function orderRecorder() {
  const calls: { col: string; ascending: boolean }[] = []
  const builder = {
    calls,
    order(col: string, opts: { ascending: boolean }) {
      calls.push({ col, ascending: opts.ascending })
      return builder
    },
  }
  return builder
}

describe('applySaPayrollSort', () => {
  it('applies the requested sort then the unique id tiebreak', () => {
    const b = orderRecorder()
    applySaPayrollSort(b, { key: 'sa_name', dir: 'asc' })
    expect(b.calls).toEqual([
      { col: 'sa_name', ascending: true },
      { col: 'id', ascending: true },
    ])
  })

  it('ignores a sort key that is not a real column', () => {
    const b = orderRecorder()
    applySaPayrollSort(b, { key: 'total_hours; drop table', dir: 'desc' })
    expect(b.calls[0]).toEqual({ col: DEFAULT_SORT.key, ascending: false })
  })

  it('falls back to the default ordering when no sort is set', () => {
    const b = orderRecorder()
    applySaPayrollSort(b, null)
    expect(b.calls).toEqual([
      { col: 'period_start', ascending: false },
      { col: 'id', ascending: true },
    ])
  })
})

describe('hours presentation', () => {
  it('treats an unsubmitted DMC as "totals not computed yet"', () => {
    // The three bucket columns are only written by submitPayrollForApproval, so
    // a draft reads 0.00 — which is NOT "the SA worked zero hours".
    expect(isHoursPending({ submitted_at: null })).toBe(true)
    expect(isHoursPending({ submitted_at: '2026-06-30T22:56:11Z' })).toBe(false)
  })

  it('drops the numeric column trailing zeros but keeps real decimals', () => {
    expect(formatHours(59)).toBe('59')
    expect(formatHours(12.5)).toBe('12.5')
    expect(formatHours(0)).toBe('0')
    expect(formatHours(null)).toBe('0')
  })
})

// Recording builder: every chained call lands in `calls`, so what the filter put on the query is asserted, not assumed.
function filterRecorder() {
  const calls: unknown[][] = []
  const b: any = new Proxy({}, {
    get: (_t, name: string) => (...args: unknown[]) => { calls.push([name, ...args]); return b },
  })
  return { b, calls }
}

describe('applySaPayrollFilter: submitted_early lens', () => {
  // The same function scopes the page, the pill counts, the CSV and bulk Approve's "Select all matching": a lens it
  // ignored would widen every one of them (for Approve, to every pending record).
  const TODAY = '2026-11-05'
  const lensCalls = (lens: string | null) => {
    const { b, calls } = filterRecorder()
    applySaPayrollFilter(b, { ...parseSaPayrollFilter({ lens: lens ?? undefined }), includeFuture: true }, TODAY)
    return calls
  }

  it('narrows to submitted_early = true', () => {
    expect(lensCalls('submitted_early')).toEqual([['eq', 'submitted_early', true]])
  })

  it('no other lens, and no lens at all, touches submitted_early', () => {
    for (const lens of [null, 'current_period', 'overdue', 'has_hours']) {
      expect(lensCalls(lens).some((c) => c.includes('submitted_early'))).toBe(false)
    }
  })

  it('every lens adds exactly its own narrowing (none is a silent no-op)', () => {
    for (const lens of SA_PAYROLL_LENSES) expect(lensCalls(lens).length).toBeGreaterThan(0)
  })
})

describe('isSubmittedEarly', () => {
  const end = '2026-11-15'
  it('is early when the PHT date of submitted_at is before period_end (PHT 23:59 on the 14th)', () => {
    expect(isSubmittedEarly({ submitted_at: '2026-11-14T15:59:59Z', period_end: end })).toBe(true)
  })
  it('is not early at PHT midnight of the end date (16:00Z on the 14th is Nov 15 in Manila)', () => {
    expect(isSubmittedEarly({ submitted_at: '2026-11-14T16:00:00Z', period_end: end })).toBe(false)
  })
  it('is not early on or after the end date', () => {
    expect(isSubmittedEarly({ submitted_at: '2026-11-15T10:00:00Z', period_end: end })).toBe(false)
    expect(isSubmittedEarly({ submitted_at: '2026-11-20T10:00:00Z', period_end: end })).toBe(false)
  })
  it('is not early when either side is missing', () => {
    expect(isSubmittedEarly({ submitted_at: null, period_end: end })).toBe(false)
    expect(isSubmittedEarly({ submitted_at: '2026-11-04T01:00:00Z', period_end: null })).toBe(false)
    expect(isSubmittedEarly({ submitted_at: null, period_end: null })).toBe(false)
  })
})
