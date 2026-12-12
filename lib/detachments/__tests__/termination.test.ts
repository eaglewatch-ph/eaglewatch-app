import { describe, it, expect } from 'vitest'
import {
  TERMINATION_COPY as C, isRealDate, validateTerminationDate, validateReopen, reopenRpcArgs,
  mapTerminationDbError, makeStatusUndoToken, parseStatusUndoToken, lifecyclePatchProblems, summarizeProblems,
} from '../termination'
import { POOL_COPY } from '../pool-copy'

const TODAY = '2026-10-07'
const BATCH = '1b4e28ba-2fa1-11d2-883f-0016d3cca427'

describe('isRealDate', () => {
  it('accepts real calendar days only', () => {
    expect(isRealDate('2026-02-28')).toBe(true)
    expect(isRealDate('2026-02-30')).toBe(false)
    expect(isRealDate('2026-13-01')).toBe(false)   // must not throw RangeError
    expect(isRealDate('2026-00-10')).toBe(false)
    expect(isRealDate('2026-2-3')).toBe(false)
    expect(isRealDate('infinity')).toBe(false)
  })
})

describe('validateTerminationDate', () => {
  it('requires a date', () => expect(validateTerminationDate('', { today: TODAY })).toBe(C.needDate))
  it('refuses a non-date', () => expect(validateTerminationDate('2026-13-01', { today: TODAY })).toBe(C.notReal))
  it('accepts today (PHT) and refuses tomorrow — the caller passes the PHT day, never the UTC one', () => {
    expect(validateTerminationDate(TODAY, { today: TODAY })).toBeNull()
    expect(validateTerminationDate('2026-10-08', { today: TODAY })).toBe(C.future)
  })
  it('refuses a date before the start date, allows equal', () => {
    expect(validateTerminationDate('2026-03-01', { today: TODAY, startDate: '2026-03-02' })).toBe(C.beforeStart)
    expect(validateTerminationDate('2026-03-02', { today: TODAY, startDate: '2026-03-02' })).toBeNull()
  })
})

describe('validateReopen / reopenRpcArgs', () => {
  it('requires a choice', () => expect(validateReopen(null, { endDate: '2026-09-01', today: TODAY })).toBe(C.useReactivate))
  it('mistake needs nothing else', () => expect(validateReopen({ kind: 'mistake' }, { endDate: '2026-09-01', today: TODAY })).toBeNull())
  it('reopened date must be after the end date and not after today', () => {
    expect(validateReopen({ kind: 'reopened', on: '2026-09-01' }, { endDate: '2026-09-01', today: TODAY })).toBe(C.reopenAfterEnd)
    expect(validateReopen({ kind: 'reopened', on: '2026-10-08' }, { endDate: '2026-09-01', today: TODAY })).toBe(C.reopenFuture)
    expect(validateReopen({ kind: 'reopened', on: '2026-09-02' }, { endDate: '2026-09-01', today: TODAY })).toBeNull()
  })
  it('maps to RPC args', () => {
    expect(reopenRpcArgs(null)).toEqual({ p_reopen: null, p_reopened_on: null })
    expect(reopenRpcArgs({ kind: 'mistake' })).toEqual({ p_reopen: 'mistake', p_reopened_on: null })
    expect(reopenRpcArgs({ kind: 'reopened', on: '2026-10-01' })).toEqual({ p_reopen: 'reopened', p_reopened_on: '2026-10-01' })
  })
})

describe('mapTerminationDbError', () => {
  it('passes our own trigger/RPC messages through', () => {
    expect(mapTerminationDbError({ code: '23514', message: C.needDate })).toBe(C.needDate)
    expect(mapTerminationDbError({ code: '42501', message: C.adminsOnly })).toBe(C.adminsOnly)
    expect(mapTerminationDbError({ code: '23514', message: '3 store(s) start after 2026-02-01: A, B, C — pick a later termination date.' }))
      .toMatch(/start after/)
  })
  it('passes the main/sub trigger messages through unchanged', () => {
    expect(mapTerminationDbError({ message: POOL_COPY.mainEnds })).toBe(POOL_COPY.mainEnds)
    expect(mapTerminationDbError({ message: POOL_COPY.parentNotLive })).toBe(POOL_COPY.parentNotLive)
    for (const text of Object.values(POOL_COPY)) {
      expect(mapTerminationDbError({ code: '23514', message: text })).toBe(text)
    }
  })
  it('maps the CHECK name to copy and hides raw Postgres text', () => {
    expect(mapTerminationDbError({ code: '23514', message: 'new row for relation "detachments" violates check constraint "detachments_active_has_no_end_date"' })).toBe(C.activeDated)
    expect(mapTerminationDbError({ code: '42501', message: 'new row violates row-level security policy for table "detachment_closures"' })).toBe(C.generic)
    expect(mapTerminationDbError({ code: '42883', message: 'function x does not exist' })).toBe(C.generic)
    expect(mapTerminationDbError(null)).toBe(C.generic)
  })
  it('is an allowlist: raw Postgres text under our SQLSTATEs never reaches the user', () => {
    expect(mapTerminationDbError({ code: 'P0002', message: 'query returned no rows' })).toBe(C.generic)
    expect(mapTerminationDbError({ code: '22023', message: 'cannot extract elements from a scalar' })).toBe(C.generic)
    expect(mapTerminationDbError({ code: '23514', message: 'something unexpected' })).toBe(C.generic)
    expect(mapTerminationDbError({ code: '23514', message: '' })).toBe(C.generic)
  })
  it('passes the other known DB texts and prefixes through exactly', () => {
    for (const m of ['Store not found.', 'Too many stores (max 2000).', "An undo can't be undone.",
      'A reopening needs its date (and only a reopening has one).', 'Reopen options apply only when reactivating.',
      'A termination date applies only when terminating.', 'Invalid store status: x', 'Invalid reactivation choice: y']) {
      expect(mapTerminationDbError({ code: '22023', message: m })).toBe(m)
    }
  })
  it('passes a start-after message through even when a store name contains a banned-looking word', () => {
    const m = '1 store(s) start after 2026-02-01: Function Hall — pick a later termination date.'
    expect(mapTerminationDbError({ code: '23514', message: m })).toBe(m)
    expect(mapTerminationDbError({ code: '23514', message: 'x store(s) start after soon' })).toBe(C.generic)
  })
})

describe('undo token', () => {
  it('round-trips a batch id', () => expect(parseStatusUndoToken(makeStatusUndoToken(BATCH))).toBe(BATCH))
  it('rejects a legacy bare before-map and junk', () => {
    expect(parseStatusUndoToken(JSON.stringify({ 'a-id': 'operational' }))).toBeNull()
    expect(parseStatusUndoToken(JSON.stringify({ __kind: 'min_years', before: {} }))).toBeNull()
    expect(parseStatusUndoToken(JSON.stringify({ __kind: 'status', batchId: 'nope' }))).toBeNull()
    expect(parseStatusUndoToken('x')).toBeNull()
  })
})

describe('lifecyclePatchProblems', () => {
  const rows = [
    { id: '1', name: 'Alpha', status: 'operational', start_date: null, end_date: null },
    { id: '2', name: 'Bravo', status: 'terminated', start_date: '2026-03-01', end_date: '2026-09-01' },
    { id: '3', name: 'Charlie', status: 'terminated', start_date: null, end_date: null },
  ]
  it('refuses a date on an active store', () =>
    expect(lifecyclePatchProblems(rows.slice(0, 1), { end_date: '2026-09-01' }, TODAY)).toEqual([{ name: 'Alpha', reason: C.activeDated }]))
  it('refuses erasing a date, but a legacy undated row may stay undated', () => {
    expect(lifecyclePatchProblems([rows[1]], { end_date: null }, TODAY)).toEqual([{ name: 'Bravo', reason: C.cantClear }])
    expect(lifecyclePatchProblems([rows[2]], { end_date: null }, TODAY)).toEqual([])
  })
  it('refuses a future date and a start-only edit past the end date', () => {
    expect(lifecyclePatchProblems([rows[2]], { end_date: '2026-10-08' }, TODAY)).toEqual([{ name: 'Charlie', reason: C.future }])
    expect(lifecyclePatchProblems([rows[1]], { start_date: '2026-09-02' }, TODAY)).toEqual([{ name: 'Bravo', reason: C.beforeStart }])
  })
  it('a no-op patch on a legacy row with end < start is not a problem; changing a date still is', () => {
    const legacy = [{ id: '4', name: 'Delta', status: 'terminated', start_date: '2026-05-01', end_date: '2026-04-01' }]
    expect(lifecyclePatchProblems(legacy, { end_date: '2026-04-01' }, TODAY)).toEqual([])
    expect(lifecyclePatchProblems(legacy, { start_date: '2026-05-01', end_date: '2026-04-01' }, TODAY)).toEqual([])
    expect(lifecyclePatchProblems(legacy, { end_date: '2026-04-02' }, TODAY)).toEqual([{ name: 'Delta', reason: C.beforeStart }])
  })
  it('a non-real end date is notReal, ahead of the future check', () => {
    for (const bad of ['-infinity', 'infinity', '2026-02-30']) {
      expect(lifecyclePatchProblems([rows[2]], { end_date: bad }, TODAY)).toEqual([{ name: 'Charlie', reason: C.notReal }])
    }
  })
  it('summarizes by reason with up to 5 names', () => {
    const p = ['A', 'B', 'C', 'D', 'E', 'F'].map((name) => ({ name, reason: C.activeDated }))
    expect(summarizeProblems(p)).toBe(`${C.activeDated} (A, B, C, D, E +1 more)`)
  })
})
