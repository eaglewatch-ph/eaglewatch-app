import { describe, expect, it } from 'vitest'
import { idofDateWarnings } from './idof-date-warnings'

const TODAY = '2026-10-30'

describe('idofDateWarnings', () => {
  it('returns nothing for blank, partial or invalid values', () => {
    expect(idofDateWarnings({}, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: '', start_date: '', received_date: null }, TODAY)).toEqual({})
    expect(idofDateWarnings({ start_date: '2026-10-01' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: '2026-13-40', start_date: '2020-01-01' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: '2026-02-30', start_date: '2026-01-01' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: 'garbage', start_date: '2020-01-01' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: '2999-01-01' }, 'not-a-date')).toEqual({})
  })

  it('warns when start is before the request date, not when equal or after', () => {
    expect(idofDateWarnings({ request_date: '2026-10-10', start_date: '2026-10-09' }, TODAY))
      .toEqual({ start_date: 'Start date is before the request date.' })
    expect(idofDateWarnings({ request_date: '2026-10-10', start_date: '2026-10-10' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ request_date: '2026-10-10', start_date: '2026-10-11' }, TODAY)).toEqual({})
  })

  it('warns when received is before reported', () => {
    expect(idofDateWarnings({ reported_date: '2026-10-10', received_date: '2026-10-09' }, TODAY))
      .toEqual({ received_date: 'Received date is before the reported date.' })
    expect(idofDateWarnings({ reported_date: '2026-10-10', received_date: '2026-10-10' }, TODAY)).toEqual({})
  })

  it('warns when accounting confirmed is before informed', () => {
    expect(idofDateWarnings({ accounting_informed_at: '2026-10-10', accounting_confirmed_at: '2026-10-09' }, TODAY))
      .toEqual({ accounting_confirmed_at: 'Accounting acknowledged date is before the date it was sent to Accounting.' })
    expect(idofDateWarnings({ accounting_informed_at: '2026-10-10', accounting_confirmed_at: '2026-10-10' }, TODAY)).toEqual({})
    expect(idofDateWarnings({ accounting_confirmed_at: '2026-10-09' }, TODAY)).toEqual({})
  })

  it('warns for request / reported / received dates in the future', () => {
    expect(idofDateWarnings({ request_date: '2026-10-31' }, TODAY))
      .toEqual({ request_date: 'Request date is in the future.' })
    expect(idofDateWarnings({ reported_date: '2026-11-01' }, TODAY))
      .toEqual({ reported_date: 'Reported date is in the future.' })
    expect(idofDateWarnings({ received_date: '2027-01-01' }, TODAY))
      .toEqual({ received_date: 'Received date is in the future.' })
  })

  it('does not call a future START date a warning (planned starts are normal)', () => {
    expect(idofDateWarnings({ start_date: '2026-12-01' }, TODAY)).toEqual({})
  })

  it('PHT boundary: todayStr is the PHT date; a date equal to today is not future, the next day is', () => {
    // 2026-10-30 23:30 UTC is already 2026-10-31 in PHT, so the server hands over '2026-10-31'.
    expect(idofDateWarnings({ request_date: '2026-10-31' }, '2026-10-31')).toEqual({})
    expect(idofDateWarnings({ request_date: '2026-11-01' }, '2026-10-31'))
      .toEqual({ request_date: 'Request date is in the future.' })
    // Same instant read as the UTC date would wrongly flag the PHT "today".
    expect(idofDateWarnings({ request_date: '2026-10-31' }, '2026-10-30'))
      .toEqual({ request_date: 'Request date is in the future.' })
  })

  it('reports both messages on one field and across fields', () => {
    expect(idofDateWarnings({ reported_date: '2026-11-05', received_date: '2026-11-01' }, TODAY)).toEqual({
      reported_date: 'Reported date is in the future.',
      received_date: 'Received date is in the future. Received date is before the reported date.',
    })
  })

  it('tolerates surrounding whitespace', () => {
    expect(idofDateWarnings({ request_date: ' 2026-10-10 ', start_date: '2026-10-09' }, TODAY))
      .toEqual({ start_date: 'Start date is before the request date.' })
  })
})
