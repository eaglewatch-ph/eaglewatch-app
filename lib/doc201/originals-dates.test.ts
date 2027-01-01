// planSheetDates: which new dates the upload offers to load, and which it holds. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { planSheetDates, withDatesApplied } from './originals-dates'
import { planOriginals, type OriginalsReceipt, type OriginalsRecord } from './originals-plan'
import type { OriginalsDoc, OriginalsRow } from './originals-sheet'

const TODAY = '2026-12-29'
const EMPLOYEES = [{ id: 'e1', guardCode: 'G-1', previousGuardCodes: null, fullName: 'Kilo, Alpha', status: 'deployed' }]
const PAPER = { employeeId: 'e1', docKey: 'nbi_clearance' as const }
const row = (expiry: string, over: Partial<OriginalsRow> = {}, d: Partial<OriginalsDoc> = {}): OriginalsRow => ({
  rowNo: 3, guardCode: 'G-1', name: 'Kilo, Alpha', active: true, verify: [],
  docs: [{ key: 'nbi_clearance', passed: '2026-03-10', expiry, flags: [], ...d }], ...over,
})
const record = (over: Partial<OriginalsRecord> = {}): OriginalsRecord =>
  ({ ...PAPER, expiryDate: '2027-01-10', issueDate: null, generation: 'g1', ...over })
const received: OriginalsReceipt = { id: 1, ...PAPER, action: 'received', clearsId: null, forGeneration: 'g1' }

function dates(rows: OriginalsRow[], over: { records?: OriginalsRecord[]; receipts?: OriginalsReceipt[] } & Partial<Parameters<typeof planSheetDates>[0]> = {}) {
  const { records = [record()], receipts = [], ...rest } = over
  const plan = planOriginals({ rows, employees: EMPLOYEES, records, receipts, today: TODAY })
  return planSheetDates({ plan, records, approved: new Map(), pending: [], appRight: [], today: TODAY, ...rest })
}

describe('planSheetDates', () => {
  // Failure caught: the first listed of two different dates is loaded, also for a paper already received (kept once in the plan).
  it('holds a paper the sheet lists with two different new dates', () => {
    const rows = [row('2027-03-01'), row('2027-02-01', { rowNo: 4 })]
    for (const receipts of [[], [received]]) {
      expect(dates(rows, { receipts })).toMatchObject({ toChange: [], held: [{ reason: 'two_dates', sheetExpiry: '2027-03-01', otherSheetExpiry: '2027-02-01' }] })
    }
  })

  // Failure caught: an outdated second row overwrites a date the sheet and the app agree on.
  it('changes nothing when one row agrees with the app; a row of someone the guard code used to be settles nothing', () => {
    for (const receipts of [[], [received]]) {
      expect(dates([row('2027-03-01'), row('2027-01-10', { rowNo: 4 })], { receipts })).toEqual({ toChange: [], held: [] })
    }
    const stale = row('2027-01-10', { rowNo: 4, active: false })
    expect(dates([row('2027-03-01'), stale]).toChange).toMatchObject([{ sheetExpiry: '2027-03-01' }])
  })

  // Failure caught: a paper whose original was already received never gets its new date.
  it('offers the new date of an already received paper, with what the app holds', () => {
    expect(dates([row('2027-03-01')], { receipts: [received] }).toChange).toEqual([
      { ...PAPER, guardCode: 'G-1', guardName: 'Kilo, Alpha', generation: 'g1', appExpiry: '2027-01-10', sheetExpiry: '2027-03-01', expired: false },
    ])
    expect(dates([row('2026-12-01')], { records: [] }).toChange).toMatchObject([{ generation: null, appExpiry: null, expired: true }])
  })

  // Failure caught: the preview offers a date the database refuses, so the confirm dialog promises more than is saved.
  it('holds, with its reason, what the sheet must not overwrite', () => {
    const reason = (over: Parameters<typeof dates>[1]) => dates([row('2027-03-01')], over).held[0]?.reason
    expect(reason({ pending: [PAPER] })).toBe('pending_renewal')
    expect(reason({ approved: new Map([['e1:nbi_clearance', '2027-01-10']]) })).toBe('approved_renewal')
    expect(reason({ appRight: [{ ...PAPER, sheetExpiry: '2027-03-01', appExpiry: '2027-01-10' }] })).toBe('app_right')
    expect(reason({ records: [record({ issueDate: '2027-03-01' })] })).toBe('before_issue')
  })

  // Failure caught: the preview counts leave out the originals that only fit once the new dates are in.
  it('lets a second plan offer the original that only matches after the date change', () => {
    const rows = [row('2027-03-01')]
    for (const records of [[record()], []]) {
      const input = { rows, employees: EMPLOYEES, records, receipts: [], today: TODAY }
      expect(planOriginals(input).toMark).toEqual([])
      const after = planOriginals({ ...input, records: withDatesApplied(records, dates(rows, { records }).toChange) })
      expect(after.toMark).toMatchObject([{ ...PAPER, receivedOn: '2026-03-10', expiry: '2027-03-01' }])
    }
  })
})
