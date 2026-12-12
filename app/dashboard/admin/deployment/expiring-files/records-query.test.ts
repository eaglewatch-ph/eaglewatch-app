import { describe, it, expect } from 'vitest'
import { applyRecordFilters, applyRecordSort, SORTABLE_RECORD_KEYS } from './records-query'

/** Chainable stand-in for a PostgREST builder that records every call. */
type Call = { fn: string; args: unknown[] }
function fakeQuery() {
  const calls: Call[] = []
  const q: Record<string, unknown> = { calls }
  for (const fn of ['eq', 'neq', 'not', 'or', 'lt', 'lte', 'gte', 'order', 'in', 'is']) {
    q[fn] = (...args: unknown[]) => { calls.push({ fn, args }); return q }
  }
  return q as never as { calls: Call[] } & Record<string, (...a: unknown[]) => unknown>
}

const TODAY = '2026-07-27'

describe('applyRecordFilters — window', () => {
  it('defaults to "expiring" = everything due within 90 days (incl. already expired)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, {}, TODAY)
    expect(q.calls).toContainEqual({ fn: 'lte', args: ['expiry_date', '2026-10-25'] })
    expect(q.calls.some((c) => c.fn === 'gte')).toBe(false)
  })

  it('"expired" bounds strictly below today', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: 'expired' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', TODAY] })
  })

  it('"current" keeps documents that have not expired (expiry today still counts) and bounds nothing above', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: 'current' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', TODAY] })
    expect(q.calls.some((c) => c.fn === 'lt' || c.fn === 'lte')).toBe(false)
  })

  it('a numeric window bounds both ends', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: '30' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', TODAY] })
    expect(q.calls).toContainEqual({ fn: 'lte', args: ['expiry_date', '2026-08-26'] })
  })

  it('"all" applies no expiry bound', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: 'all' }, TODAY)
    expect(q.calls.some((c) => ['lt', 'lte', 'gte'].includes(c.fn))).toBe(false)
  })
})

describe('applyRecordFilters — month', () => {
  it('month=2026-10 bounds to [2026-10-01, 2026-11-01) and skips the window filter', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-10', window: 'expired' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-10-01'] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2026-11-01'] })
    // window 'expired' would have produced lt(expiry_date, TODAY) — must not be there
    expect(q.calls).not.toContainEqual({ fn: 'lt', args: ['expiry_date', TODAY] })
  })
  it('invalid month is ignored → default window applies', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-13-01' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'lte', args: ['expiry_date', '2026-10-25'] })
    expect(q.calls.some((c) => c.fn === 'lt')).toBe(false)
  })
  it('month composes with type', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-10', type: 'type-uuid' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'eq', args: ['document_type_id', 'type-uuid'] })
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-10-01'] })
  })
})

describe('applyRecordFilters — age (lapsed)', () => {
  it('lt1y bounds [today-365, today)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { age: 'lt1y' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2025-07-27'] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', TODAY] })
  })

  it('1to3y bounds [today-1095, today-365)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { age: '1to3y' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2023-07-28'] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2025-07-27'] })
  })

  it('gt3y bounds (-inf, today-1095)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { age: 'gt3y' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2023-07-28'] })
    expect(q.calls.some((c) => c.fn === 'gte')).toBe(false)
  })

  it('an unknown or absent value applies no age filter', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { age: 'bogus' }, TODAY)
    // Only the default-window bound should be present — no extra gte/lt from age.
    const bounds = q.calls.filter((c) => ['lt', 'lte', 'gte'].includes(c.fn))
    expect(bounds).toEqual([{ fn: 'lte', args: ['expiry_date', '2026-10-25'] }])

    const q2 = fakeQuery()
    applyRecordFilters(q2, {}, TODAY)
    const bounds2 = q2.calls.filter((c) => ['lt', 'lte', 'gte'].includes(c.fn))
    expect(bounds2).toEqual([{ fn: 'lte', args: ['expiry_date', '2026-10-25'] }])
  })

  it('composes with (narrows) a window filter rather than replacing it', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: 'expired', age: 'lt1y' }, TODAY)
    // window=expired's own bound is still applied…
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', TODAY] })
    // …alongside the age chip's lower bound.
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2025-07-27'] })
  })

  it('composes with (narrows) a month filter rather than replacing it', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-10', age: 'gt3y' }, TODAY)
    // month's own bounds are still applied…
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-10-01'] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2026-11-01'] })
    // …alongside the age chip's upper bound.
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2023-07-28'] })
  })
})

describe('applyRecordFilters — inactive employees', () => {
  it('excludes inactive statuses by default', () => {
    const q = fakeQuery()
    applyRecordFilters(q, {}, TODAY)
    const not = q.calls.find((c) => c.fn === 'not')
    expect(not?.args[0]).toBe('employee_status')
  })

  it('includes them when the toggle is on', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { includeInactive: '1' }, TODAY)
    expect(q.calls.some((c) => c.fn === 'not')).toBe(false)
  })

  // Catches: the guard-status filter applied only in the browser (page 2 then lists guards of other statuses) or dropped by the query.
  it('keeps only the picked statuses server-side (and no default exclusion on top)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { estatus: 'on_duty,reserve,not_a_status' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'in', args: ['employee_status', ['on_duty', 'reserve']] })
    expect(q.calls.some((c) => c.fn === 'not')).toBe(false)
  })

  // Catches: an old bookmark with only the legacy flag (all statuses) silently narrowing, and a mangled estatus matching nothing.
  it('an old include-inactive link lists every status; a mangled estatus falls back to the default population', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { includeInactive: '1' }, TODAY)
    expect(q.calls.some((c) => c.fn === 'in' && c.args[0] === 'employee_status')).toBe(false)
    const q2 = fakeQuery()
    applyRecordFilters(q2, { estatus: 'nope' }, TODAY)
    expect(q2.calls.find((c) => c.fn === 'not')?.args[0]).toBe('employee_status')
  })
})

describe('applyRecordFilters — search', () => {
  it('emits one OR per token so multi-word queries AND together', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { q: 'cruz 16156' }, TODAY)
    const ors = q.calls.filter((c) => c.fn === 'or')
    expect(ors).toHaveLength(2)
    expect(ors[0].args[0]).toContain('employee_name.ilike.%cruz%')
    expect(ors[1].args[0]).toContain('guard_code.ilike.%16156%')
  })

  it('covers name, code, detachment and document number', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { q: 'x' }, TODAY)
    const clause = String(q.calls.find((c) => c.fn === 'or')?.args[0])
    for (const col of ['employee_name', 'guard_code', 'detachment_name', 'document_number']) {
      expect(clause).toContain(`${col}.ilike.%x%`)
    }
  })

  it('emits nothing for an empty query', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { q: '   ' }, TODAY)
    expect(q.calls.some((c) => c.fn === 'or')).toBe(false)
  })
})

describe('applyRecordSort', () => {
  it('defaults to soonest expiry, with id as the paging tiebreak', () => {
    const q = fakeQuery()
    applyRecordSort(q, null)
    expect(q.calls).toEqual([
      { fn: 'order', args: ['expiry_date', { ascending: true }] },
      { fn: 'order', args: ['id', { ascending: true }] },
    ])
  })

  it('maps a column key to its view column and appends both tiebreaks', () => {
    const q = fakeQuery()
    applyRecordSort(q, { key: 'employee', dir: 'desc' })
    expect(q.calls[0]).toEqual({ fn: 'order', args: ['employee_name', { ascending: false, nullsFirst: false }] })
    // Unique tiebreak last, or .range() paging silently drops/repeats rows.
    expect(q.calls.at(-1)).toEqual({ fn: 'order', args: ['id', { ascending: true }] })
  })

  // Catches: the Status column sorting on a non-unique key with no id tiebreak (a page boundary inside one status repeats / drops rows).
  it('sorts the Status column on employee_status, then expiry, with id as the unique tiebreak', () => {
    const q = fakeQuery()
    applyRecordSort(q, { key: 'status', dir: 'asc' })
    expect(q.calls[0]).toEqual({ fn: 'order', args: ['employee_status', { ascending: true, nullsFirst: false }] })
    expect(q.calls.at(-1)).toEqual({ fn: 'order', args: ['id', { ascending: true }] })
  })

  it('ignores an unknown sort key rather than throwing', () => {
    const q = fakeQuery()
    applyRecordSort(q, { key: 'not-a-column', dir: 'asc' })
    expect(q.calls[0]).toEqual({ fn: 'order', args: ['expiry_date', { ascending: true }] })
  })

  it('exposes exactly the keys the table headers use', () => {
    expect(SORTABLE_RECORD_KEYS.sort()).toEqual(
      ['detachment', 'employee', 'expiry', 'issue', 'number', 'status', 'type'],
    )
  })
})

describe('applyRecordFilters — guard filter', () => {
  const UUID = '11111111-1111-4111-8111-111111111111'

  function mockQuery(calls: Array<[string, string]>) {
    const q: any = {
      eq: (col: string, val: string) => { calls.push([col, val]); return q },
      lt: () => q, lte: () => q, gte: () => q, neq: () => q, not: () => q, or: () => q,
    }
    return q
  }

  it('filters on employee_id when ?guard= is a uuid', () => {
    const calls: Array<[string, string]> = []
    applyRecordFilters(mockQuery(calls), { guard: UUID }, '2026-08-25')
    expect(calls).toContainEqual(['employee_id', UUID])
  })

  it('honours the legacy ?remp= alias', () => {
    const calls: Array<[string, string]> = []
    applyRecordFilters(mockQuery(calls), { remp: UUID }, '2026-08-25')
    expect(calls).toContainEqual(['employee_id', UUID])
  })

  it('ignores a malformed guard param rather than matching nothing', () => {
    const calls: Array<[string, string]> = []
    applyRecordFilters(mockQuery(calls), { guard: 'nope' }, '2026-08-25')
    expect(calls.find(([c]) => c === 'employee_id')).toBeUndefined()
  })
})

/** The document keys the query was narrowed to, sorted (the grid order is not the point). */
function inKeys(q: { calls: Call[] }): string[] | null {
  const c = q.calls.find((x) => x.fn === 'in' && x.args[0] === 'document_type_key')
  return c ? [...(c.args[1] as string[])].sort() : null
}

describe('applyRecordFilters — calendar links (docs / pending / from)', () => {
  it('docs filters the view by document key, and a licence means its record rows', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { docs: 'nbi_clearance,drug_test,lesc' }, TODAY)
    expect(inKeys(q)).toEqual(['drug_test', 'nbi_clearance', 'security_license'])
  })

  it('docs is ANDed with the single type (the intersection), not a replacement', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { type: 'type-id-1', docs: 'nbi_clearance,drug_test' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'eq', args: ['document_type_id', 'type-id-1'] })
    expect(inKeys(q)).toEqual(['drug_test', 'nbi_clearance'])
  })

  it('a full selection or junk applies no document filter', () => {
    const a = fakeQuery()
    applyRecordFilters(a, { docs: 'nonsense' }, TODAY)
    expect(a.calls.some((c) => c.fn === 'in')).toBe(false)
  })

  it('a records URL with types= alone is not narrowed: types is the per-table mirror of the Overview / Missing tables, not this list\'s filter', () => {
    const q = fakeQuery()
    // The page hands the raw URL params to the filter, so an unknown key reaches it exactly like this.
    const raw: Record<string, string | undefined> = { types: 'medical_cert,chest_xray' }
    applyRecordFilters(q, raw, TODAY)
    expect(q.calls.some((c) => c.fn === 'in')).toBe(false)
  })

  it('pending=0 leaves out records with a renewal in review; anything else keeps them', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { pending: '0' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'is', args: ['pending_renewal_id', null] })
    const r = fakeQuery()
    applyRecordFilters(r, { pending: '1' }, TODAY)
    expect(r.calls.some((c) => c.fn === 'is')).toBe(false)
  })

  it('month + from = the rest of the month: from today, to the month end (exclusive)', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-07', from: TODAY }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', TODAY] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2026-08-01'] })
  })

  it('a from before the month start, an invalid from, or a from without a month changes nothing', () => {
    const a = fakeQuery()
    applyRecordFilters(a, { month: '2026-08', from: TODAY }, TODAY)
    expect(a.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-08-01'] })
    const b = fakeQuery()
    applyRecordFilters(b, { month: '2026-08', from: 'soon' }, TODAY)
    expect(b.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-08-01'] })
    const c = fakeQuery()
    applyRecordFilters(c, { window: 'expired', from: TODAY }, TODAY)
    expect(c.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', TODAY] })
    expect(c.calls.some((x) => x.fn === 'gte')).toBe(false)
  })

  it('December rolls into January for the month end', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { month: '2026-12', from: '2026-12-20' }, '2026-12-20')
    expect(q.calls).toContainEqual({ fn: 'gte', args: ['expiry_date', '2026-12-20'] })
    expect(q.calls).toContainEqual({ fn: 'lt', args: ['expiry_date', '2027-01-01'] })
  })
})

describe('applyRecordFilters — resignation letters (#2607)', () => {
  it('never lists a resignation letter: its date is a last working day, not an expiry', () => {
    const q = fakeQuery()
    applyRecordFilters(q, { window: 'all' }, TODAY)
    expect(q.calls).toContainEqual({ fn: 'neq', args: ['document_type_key', 'resignation_letter'] })
  })
})
