// lib/uir/queue-filters.test.ts
import { describe, it, expect } from 'vitest'
import {
  statusDateColumn,
  parseUirQueueParams,
  buildScopeOr,
  buildSaScopeOr,
  phtDayStart,
  phtDayEnd,
  ZERO_UUID,
  parseApprovedUirParams,
  resolveUirOrder,
  UIR_SORT_KEYS,
  resolveUirSqlOrder,
  noUirWindow,
  parseNoUirDay,
} from './queue-filters'

describe('statusDateColumn', () => {
  it('maps each status to its action/recency date column', () => {
    expect(statusDateColumn('pending')).toBe('created_at')
    expect(statusDateColumn('for_revision')).toBe('reviewed_at')
    expect(statusDateColumn('approved')).toBe('approved_at')
    expect(statusDateColumn('rejected')).toBe('rejected_at')
  })
})

describe('parseUirQueueParams', () => {
  const sp = (o: Record<string, string>) => new URLSearchParams(o)

  it('defaults to All period (no from/to), page 1, pageSize 10', () => {
    const r = parseUirQueueParams(sp({}))
    expect(r.from).toBeUndefined()
    expect(r.to).toBeUndefined()
    expect(r.storeId).toBeUndefined()
    expect(r.saId).toBeUndefined()
    expect(r.guard).toBe('')
    expect(r.pages).toEqual({ pending: 1, for_revision: 1, rejected: 1, approved: 1 })
    expect(r.pageSize).toBe(10)
  })

  it('reads filters and per-status pages', () => {
    const r = parseUirQueueParams(sp({
      from: '2026-03-01', to: '2026-06-19',
      store: 's1', sa: 'sa1', guard: ' Cruz ',
      p_pending: '3', p_for_revision: '2', p_rejected: '4', p_approved: '5', size: '25',
    }))
    expect(r.from).toBe('2026-03-01')
    expect(r.to).toBe('2026-06-19')
    expect(r.storeId).toBe('s1')
    expect(r.saId).toBe('sa1')
    expect(r.guard).toBe('Cruz')
    expect(r.pages).toEqual({ pending: 3, for_revision: 2, rejected: 4, approved: 5 })
    expect(r.pageSize).toBe(25)
  })

  it('clamps bad page/size values to safe defaults', () => {
    const r = parseUirQueueParams(sp({ p_pending: '-5', p_for_revision: '999999', p_rejected: 'abc', size: '9999' }))
    expect(r.pages.pending).toBe(1)
    expect(r.pages.for_revision).toBe(1) // too-large page clamps to 1 (bounds DB OFFSET)
    expect(r.pages.rejected).toBe(1)
    expect(r.pageSize).toBe(100) // clamped to max allowed
  })

  // Same class as parseApprovedUirParams (da8c30502): a junk from/to reached phtDayStart/phtDayEnd and the timestamptz filter, the
  // queue RPC failed and the page showed its error screen. Junk now reads as absent.
  // MUTATION (performed once, reverted): `from = sp.get('from') || undefined` (unvalidated) -> every junk row goes red.
  it.each([
    ['garbage', 'garbage'],
    ['an impossible day', '2026-02-31'],
    ['month 13', '2026-13-01'],
    ['a datetime', '2026-03-01T00:00:00Z'],
  ])('a junk from/to (%s) reads as absent', (_n, bad) => {
    const r = parseUirQueueParams(sp({ from: bad, to: bad }))
    expect(r.from).toBeUndefined()
    expect(r.to).toBeUndefined()
  })
  it('a junk bound beside a valid one keeps only the valid one; valid bounds (and a reversed range) pass through unchanged', () => {
    expect(parseUirQueueParams(sp({ from: '2026-03-01', to: '2026-02-31' }))).toMatchObject({ from: '2026-03-01', to: undefined })
    expect(parseUirQueueParams(sp({ from: 'x', to: '2026-03-31' }))).toMatchObject({ from: undefined, to: '2026-03-31' })
    expect(parseUirQueueParams(sp({ from: '2026-03-01', to: '2026-03-31' }))).toMatchObject({ from: '2026-03-01', to: '2026-03-31' })
    expect(parseUirQueueParams(sp({ from: '2026-06-30', to: '2026-06-01' }))).toMatchObject({ from: '2026-06-30', to: '2026-06-01' })
  })

  // MUTATION: `ai: sp.has('ai')` (or `!!sp.get('ai')`) -> the 0 / true / 1,1 rows go red.
  it('ai is on ONLY for the exact value "1" (absent, 0, true, "1,1", empty are all off)', () => {
    expect(parseUirQueueParams(sp({ ai: '1' })).ai).toBe(true)
    expect(parseUirQueueParams(sp({})).ai).toBe(false)
    for (const v of ['0', 'true', '1,1', '', ' 1', 'yes']) {
      expect(parseUirQueueParams(sp({ ai: v })).ai, `ai=${JSON.stringify(v)}`).toBe(false)
    }
  })

  it('defaults sort to undefined and dir to desc', () => {
    const r = parseUirQueueParams(sp({}))
    expect(r.sort).toBeUndefined()
    expect(r.dir).toBe('desc')
  })

  it('reads a whitelisted sort key + dir', () => {
    const r = parseUirQueueParams(sp({ sort: 'guard', dir: 'asc' }))
    expect(r.sort).toBe('guard')
    expect(r.dir).toBe('asc')
  })

  it('ignores a non-whitelisted sort key', () => {
    const r = parseUirQueueParams(sp({ sort: 'reviewer_notes', dir: 'asc' }))
    expect(r.sort).toBeUndefined()
    expect(r.dir).toBe('asc') // dir still parsed, but inert without a sort
  })

  it('treats any dir other than "asc" as "desc"', () => {
    expect(parseUirQueueParams(sp({ sort: 'risk', dir: 'sideways' })).dir).toBe('desc')
    expect(parseUirQueueParams(sp({ sort: 'risk' })).dir).toBe('desc')
  })
})

describe('buildScopeOr', () => {
  it('store-only', () => {
    expect(buildScopeOr({ storeIds: ['a', 'b'], detachmentIds: [] }))
      .toBe('store_id.in.(a,b)')
  })
  it('detachment-only', () => {
    expect(buildScopeOr({ storeIds: [], detachmentIds: ['d1'] }))
      .toBe('detachment_id.in.(d1)')
  })
  it('both axes', () => {
    expect(buildScopeOr({ storeIds: ['a'], detachmentIds: ['d1', 'd2'] }))
      .toBe('store_id.in.(a),detachment_id.in.(d1,d2)')
  })
  it('empty scope → unmatchable sentinel', () => {
    expect(buildScopeOr({ storeIds: [], detachmentIds: [] }))
      .toBe(`store_id.eq.${ZERO_UUID}`)
  })
})

describe('buildSaScopeOr', () => {
  it('non-head SA is identical to buildScopeOr over the own sets', () => {
    expect(buildSaScopeOr({ headClientIds: [], ownStoreIds: ['a'], ownDetachmentIds: ['d1', 'd2'] }))
      .toBe('store_id.in.(a),detachment_id.in.(d1,d2)')
  })
  it('head SA rides on client_id and lists only the ordinary assignments by id', () => {
    expect(buildSaScopeOr({ headClientIds: ['mcd'], ownStoreIds: ['a'], ownDetachmentIds: [] }))
      .toBe('client_id.in.(mcd),store_id.in.(a)')
  })
  it('head SA with no own assignments is the client arm alone (no zero sentinel mixed in)', () => {
    expect(buildSaScopeOr({ headClientIds: ['ps'], ownStoreIds: [], ownDetachmentIds: [] }))
      .toBe('client_id.in.(ps)')
  })
  it('empty scope → unmatchable sentinel', () => {
    expect(buildSaScopeOr({ headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] }))
      .toBe(`store_id.eq.${ZERO_UUID}`)
  })
})

describe('PHT day bounds', () => {
  it('wraps a YYYY-MM-DD into PHT day start/end', () => {
    expect(phtDayStart('2026-05-17')).toBe('2026-05-17T00:00:00+08:00')
    expect(phtDayEnd('2026-05-17')).toBe('2026-05-17T23:59:59.999+08:00')
  })
})

describe('parseApprovedUirParams', () => {
  const sp = (o: Record<string, string>) => new URLSearchParams(o)
  it('defaults: no filters, page 1, size 25', () => {
    const r = parseApprovedUirParams(sp({}))
    expect(r).toEqual({ storeId: undefined, saId: undefined, guard: '', risk: undefined, from: undefined, to: undefined, page: 1, pageSize: 25 })
  })
  it('reads all filters', () => {
    const r = parseApprovedUirParams(sp({ store: 's', sa: 'a', guard: 'cruz', risk: 'red', from: '2026-03-01', to: '2026-06-19', page: '2', size: '50' }))
    expect(r).toEqual({ storeId: 's', saId: 'a', guard: 'cruz', risk: 'red', from: '2026-03-01', to: '2026-06-19', page: 2, pageSize: 50 })
  })
  it('clamps size and page', () => {
    const r = parseApprovedUirParams(sp({ page: '0', size: '99999' }))
    expect(r.page).toBe(1)
    expect(r.pageSize).toBe(250)
  })

  // 3d-2 (f): a junk from/to used to reach phtDayStart/phtDayEnd and fail the query (the page's error screen).
  // MUTATION: pass sp.get('from') / sp.get('to') through unchecked (the old code) -> every junk row is red.
  it.each([
    ['garbage', 'garbage'],
    ['an impossible day', '2026-02-31'],
    ['month 13', '2026-13-01'],
    ['day 00', '2026-05-00'],
    ['a non-leap 29 Feb', '2026-02-29'],
    ['a datetime', '2026-05-01T00:00:00Z'],
    ['a short date', '2026-5-1'],
    ['padded', ' 2026-05-01'],
  ])('%s in from/to reads as absent (the other bound and the rest still parse)', (_n, bad) => {
    expect(parseApprovedUirParams(sp({ to: bad, from: '2026-03-01', risk: 'red' }))).toMatchObject({ from: '2026-03-01', to: undefined, risk: 'red' })
    expect(parseApprovedUirParams(sp({ from: bad, to: '2026-03-31' }))).toMatchObject({ from: undefined, to: '2026-03-31' })
    expect(parseApprovedUirParams(sp({ from: bad, to: bad }))).toMatchObject({ from: undefined, to: undefined })
  })

  // MUTATION: reject real dates too aggressively (e.g. require the day to be <= 28) -> red.
  it('real dates pass through untouched, including a leap 29 Feb and a month/year end', () => {
    expect(parseApprovedUirParams(sp({ from: '2028-02-29', to: '2026-12-31' }))).toMatchObject({ from: '2028-02-29', to: '2026-12-31' })
  })

  // Today a reversed range is simply an empty list (gte > lte) and the AI-rates window reports it invalid: keep that, do not swap or drop.
  // MUTATION: drop one bound (or swap them) when from > to -> red.
  it('from after to is passed through as given (an empty result, as today)', () => {
    expect(parseApprovedUirParams(sp({ from: '2026-06-30', to: '2026-06-01' }))).toMatchObject({ from: '2026-06-30', to: '2026-06-01' })
  })
})

describe('UIR_SORT_KEYS', () => {
  it('lists the 7 sortable columns (SA + actions excluded)', () => {
    expect(UIR_SORT_KEYS).toEqual(
      ['guard', 'detachment', 'risk', 'incident_type', 'submitted', 'incident', 'status'],
    )
  })
})

describe('resolveUirOrder', () => {
  it('no sort → per-status date column, descending', () => {
    expect(resolveUirOrder('pending', undefined, 'asc')).toEqual({ column: 'created_at', ascending: false })
    expect(resolveUirOrder('for_revision', undefined, 'asc')).toEqual({ column: 'reviewed_at', ascending: false })
    expect(resolveUirOrder('approved', undefined, 'desc')).toEqual({ column: 'approved_at', ascending: false })
    expect(resolveUirOrder('rejected', undefined, 'asc')).toEqual({ column: 'rejected_at', ascending: false })
  })

  it('guard → embedded guards(full_name) top-level order form', () => {
    expect(resolveUirOrder('pending', 'guard', 'asc'))
      .toEqual({ column: 'guards(full_name)', ascending: true })
  })

  it('detachment → embedded detachments(name) top-level order form', () => {
    expect(resolveUirOrder('pending', 'detachment', 'desc'))
      .toEqual({ column: 'detachments(name)', ascending: false })
  })

  it('maps the plain columns and honors dir', () => {
    expect(resolveUirOrder('pending', 'risk', 'asc')).toEqual({ column: 'risk_category', ascending: true })
    expect(resolveUirOrder('pending', 'incident_type', 'desc')).toEqual({ column: 'incident_type', ascending: false })
    expect(resolveUirOrder('pending', 'submitted', 'asc')).toEqual({ column: 'created_at', ascending: true })
    expect(resolveUirOrder('pending', 'incident', 'desc')).toEqual({ column: 'incident_date', ascending: false })
  })

  it('status → the per-status action date column, honoring dir', () => {
    expect(resolveUirOrder('for_revision', 'status', 'asc')).toEqual({ column: 'reviewed_at', ascending: true })
    expect(resolveUirOrder('rejected', 'status', 'desc')).toEqual({ column: 'rejected_at', ascending: false })
  })
})

describe('resolveUirSqlOrder', () => {
  it('maps each sort key to its SQL column token', () => {
    expect(resolveUirSqlOrder('pending', 'guard', 'asc')).toEqual({ col: 'guard_name', ascending: true })
    expect(resolveUirSqlOrder('pending', 'detachment', 'desc')).toEqual({ col: 'detachment_name', ascending: false })
    expect(resolveUirSqlOrder('pending', 'risk', 'asc')).toEqual({ col: 'risk_category', ascending: true })
    expect(resolveUirSqlOrder('pending', 'incident_type', 'asc')).toEqual({ col: 'incident_type', ascending: true })
    expect(resolveUirSqlOrder('pending', 'submitted', 'asc')).toEqual({ col: 'created_at', ascending: true })
    expect(resolveUirSqlOrder('pending', 'incident', 'asc')).toEqual({ col: 'incident_date', ascending: true })
  })

  it('"status" sort uses the per-status action date column', () => {
    expect(resolveUirSqlOrder('pending', 'status', 'asc')).toEqual({ col: 'created_at', ascending: true })
    expect(resolveUirSqlOrder('for_revision', 'status', 'desc')).toEqual({ col: 'reviewed_at', ascending: false })
    expect(resolveUirSqlOrder('approved', 'status', 'asc')).toEqual({ col: 'approved_at', ascending: true })
    expect(resolveUirSqlOrder('rejected', 'status', 'desc')).toEqual({ col: 'rejected_at', ascending: false })
  })

  it('no sort (undefined) falls back to the per-status date column, descending', () => {
    expect(resolveUirSqlOrder('pending', undefined, 'asc')).toEqual({ col: 'created_at', ascending: false })
    expect(resolveUirSqlOrder('approved', undefined, 'desc')).toEqual({ col: 'approved_at', ascending: false })
  })
})

describe('noUirWindow', () => {
  const TODAY = '2026-11-13'
  it('defaults to this month up to yesterday', () => {
    expect(noUirWindow(undefined, undefined, TODAY, 12)).toMatchObject({
      from: '2026-11-01', to: '2026-11-12', isDefault: true, capped: false, invalid: false, empty: false,
    })
  })
  it('on the 2nd the default is just the 1st; on the 1st it is the previous full month', () => {
    expect(noUirWindow(undefined, undefined, '2026-11-02', 12)).toMatchObject({ from: '2026-11-01', to: '2026-11-01', isDefault: true, previousMonth: false })
    expect(noUirWindow(undefined, undefined, '2026-11-01', 12)).toMatchObject({ from: '2026-10-01', to: '2026-10-31', isDefault: true, previousMonth: true })
    expect(noUirWindow(undefined, undefined, '2027-01-01', 12)).toMatchObject({ from: '2026-12-01', to: '2026-12-31', isDefault: true })
  })
  it('clamps an explicit end at or after today to yesterday and says so', () => {
    expect(noUirWindow('2026-11-05', '2026-11-13', TODAY, 12)).toMatchObject({ from: '2026-11-05', to: '2026-11-12', todayExcluded: true, isDefault: false })
    expect(noUirWindow('2026-11-05', '2026-12-31', TODAY, 12)).toMatchObject({ to: '2026-11-12', todayExcluded: true })
    expect(noUirWindow('2026-11-05', '2026-11-12', TODAY, 12).todayExcluded).toBe(false)
  })
  it('from only runs to yesterday; to only starts on the 1st of that month', () => {
    expect(noUirWindow('2026-10-20', undefined, TODAY, 12)).toMatchObject({ from: '2026-10-20', to: '2026-11-12', todayExcluded: true })
    expect(noUirWindow(undefined, '2026-09-18', TODAY, 12)).toMatchObject({ from: '2026-09-01', to: '2026-09-18', todayExcluded: false })
    expect(noUirWindow(undefined, '2026-11-13', TODAY, 12)).toMatchObject({ from: '2026-11-01', to: '2026-11-12', todayExcluded: true })
    // to = today on the 1st: clamped into the previous month, which then starts on its 1st
    expect(noUirWindow(undefined, '2026-12-01', '2026-12-01', 12)).toMatchObject({ from: '2026-11-01', to: '2026-11-30' })
  })
  it('flags a reversed range as invalid', () => {
    expect(noUirWindow('2026-11-10', '2026-11-01', TODAY, 12).invalid).toBe(true)
  })
  it('a window that starts today or later is empty, not invalid', () => {
    expect(noUirWindow('2026-11-13', undefined, TODAY, 12)).toMatchObject({ empty: true, invalid: false, todayExcluded: true })
    expect(noUirWindow('2026-11-20', '2026-11-25', TODAY, 12)).toMatchObject({ empty: true, invalid: false })
  })
  describe('before 08:00 Manila the night shift of yesterday is still open', () => {
    // Night-shift UIRs written up to 07:59 count for the previous day (v_uir_duty_day), so that day is not closed until 08:00.
    it('07:59 ends the default window two days back; 08:00 ends it yesterday', () => {
      expect(noUirWindow(undefined, undefined, TODAY, 7)).toMatchObject({ from: '2026-11-01', to: '2026-11-11', isDefault: true })
      expect(noUirWindow(undefined, undefined, TODAY, 0)).toMatchObject({ to: '2026-11-11' })
      expect(noUirWindow(undefined, undefined, TODAY, 8)).toMatchObject({ from: '2026-11-01', to: '2026-11-12', isDefault: true })
      expect(noUirWindow(undefined, undefined, TODAY, 23)).toMatchObject({ to: '2026-11-12' })
    })
    it('an explicit end at yesterday is clamped (and flagged) before 08:00, kept after', () => {
      expect(noUirWindow('2026-11-05', '2026-11-12', TODAY, 7)).toMatchObject({ from: '2026-11-05', to: '2026-11-11', todayExcluded: true })
      expect(noUirWindow('2026-11-05', '2026-11-12', TODAY, 8)).toMatchObject({ to: '2026-11-12', todayExcluded: false })
      expect(noUirWindow('2026-11-05', '2026-11-11', TODAY, 7)).toMatchObject({ to: '2026-11-11', todayExcluded: false })
      expect(noUirWindow('2026-10-20', undefined, TODAY, 7)).toMatchObject({ from: '2026-10-20', to: '2026-11-11', todayExcluded: true })
    })
    it('a start on yesterday is empty before 08:00 (nothing is closed yet), a window after 08:00', () => {
      expect(noUirWindow('2026-11-12', undefined, TODAY, 7)).toMatchObject({ empty: true, invalid: false })
      expect(noUirWindow('2026-11-12', undefined, TODAY, 8)).toMatchObject({ from: '2026-11-12', to: '2026-11-12', empty: false })
    })
    it('the 1st and the 2nd of the month: the month boundary follows the last CLOSED day', () => {
      // 1st at 07:59: the last closed day is the 30th of the previous month (the 31st is still open)
      expect(noUirWindow(undefined, undefined, '2026-11-01', 7)).toMatchObject({ from: '2026-10-01', to: '2026-10-30', isDefault: true, previousMonth: true })
      expect(noUirWindow(undefined, undefined, '2026-11-01', 8)).toMatchObject({ from: '2026-10-01', to: '2026-10-31', previousMonth: true })
      // 2nd at 07:59: still nothing closed this month, so the previous month (up to the 31st, which has closed)
      expect(noUirWindow(undefined, undefined, '2026-11-02', 7)).toMatchObject({ from: '2026-10-01', to: '2026-10-31', previousMonth: true })
      expect(noUirWindow(undefined, undefined, '2026-11-02', 8)).toMatchObject({ from: '2026-11-01', to: '2026-11-01', previousMonth: false })
      // the 3rd at 07:59: the 1st is the last closed day
      expect(noUirWindow(undefined, undefined, '2026-11-03', 7)).toMatchObject({ from: '2026-11-01', to: '2026-11-01', previousMonth: false })
      // year boundary
      expect(noUirWindow(undefined, undefined, '2027-01-01', 7)).toMatchObject({ from: '2026-12-01', to: '2026-12-30', previousMonth: true })
    })
    it('the 366-day cap counts from the clamped end', () => {
      const w = noUirWindow('2024-01-01', '2026-11-13', TODAY, 7)
      expect(w).toMatchObject({ to: '2026-11-11', capped: true, todayExcluded: true })
      expect(w.from).toBe('2025-11-11')
    })
  })
  it('caps the span at 366 days by moving the start up', () => {
    const w = noUirWindow('2024-01-01', '2026-11-01', TODAY, 12)
    expect(w).toMatchObject({ to: '2026-11-01', from: '2025-11-01', capped: true })
    expect(noUirWindow('2025-11-01', '2026-11-01', TODAY, 12).capped).toBe(false) // 366 days exactly (inclusive)
    expect(noUirWindow('2025-10-31', '2026-11-01', TODAY, 12).capped).toBe(true)
  })
})

// A malformed or out-of-window nuday must read as "no day picked": it would otherwise reach the RPC as a bad date (page error) or
// open a day list for days the card never counted.
describe('parseNoUirDay', () => {
  const win = noUirWindow('2026-11-01', '2026-11-12', '2026-11-13', 12)
  it('accepts a real day inside the window, ends included', () => {
    expect(parseNoUirDay('2026-11-01', win)).toBe('2026-11-01')
    expect(parseNoUirDay('2026-11-12', win)).toBe('2026-11-12')
  })
  it('rejects malformed, impossible, absent and out-of-window values', () => {
    for (const bad of [undefined, '', 'abc', '2026-11-5', '2026-02-31', '2026-10-31', '2026-11-13']) expect(parseNoUirDay(bad, win)).toBeNull()
  })
  it('is null when the window itself is invalid or empty', () => {
    expect(parseNoUirDay('2026-11-05', noUirWindow('2026-11-10', '2026-11-01', '2026-11-13', 12))).toBeNull()
    expect(parseNoUirDay('2026-11-13', noUirWindow('2026-11-13', undefined, '2026-11-13', 12))).toBeNull()
  })
})
