// planOriginals: which papers of the sheet may be marked received, and why the others are not. Synthetic data only.
import { describe, expect, it } from 'vitest'
import { planOriginals, type OriginalsEmployee, type OriginalsReceipt, type OriginalsRecord, type OriginalsSkipReason } from './originals-plan'
import type { OriginalsDoc, OriginalsRow } from './originals-sheet'

const TODAY = '2026-12-29'
const GEN = 'gen-current'

const employee = (over: Partial<OriginalsEmployee> = {}): OriginalsEmployee =>
  ({ id: 'e1', guardCode: 'G-1', previousGuardCodes: null, fullName: 'Kilo, Alpha', status: 'deployed', ...over })
const doc = (over: Partial<OriginalsDoc> = {}): OriginalsDoc =>
  ({ key: 'nbi_clearance', passed: '2026-03-10', expiry: '2027-03-01', flags: [], ...over })
const row = (over: Partial<OriginalsRow> = {}, d: Partial<OriginalsDoc> = {}): OriginalsRow =>
  ({ rowNo: 3, guardCode: 'G-1', name: 'Kilo, Alpha', active: true, docs: [doc(d)], verify: [], ...over })
const record = (over: Partial<OriginalsRecord> = {}): OriginalsRecord =>
  ({ employeeId: 'e1', docKey: 'nbi_clearance', expiryDate: '2027-03-01', issueDate: null, generation: GEN, ...over })
const receipt = (id: number, over: Partial<OriginalsReceipt> = {}): OriginalsReceipt =>
  ({ id, employeeId: 'e1', docKey: 'nbi_clearance', action: 'received', clearsId: null, forGeneration: GEN, ...over })

type Case = {
  name: string
  doc?: Partial<OriginalsDoc>
  row?: Partial<OriginalsRow>
  employees?: OriginalsEmployee[]
  record?: Partial<OriginalsRecord> | null
  receipts?: OriginalsReceipt[]
  expected: OriginalsSkipReason | 'toMark' | 'already'
}

const CASES: Case[] = [
  { name: 'a paper that fits', expected: 'toMark' },
  { name: 'sheet says the guard left (first reason wins)', row: { active: false, guardCode: 'NOPE' }, expected: 'left_in_sheet' },
  { name: 'unknown code', row: { guardCode: 'G-9' }, expected: 'not_found' },
  { name: 'previous code held by one guard', employees: [employee({ guardCode: 'NEW', previousGuardCodes: ['G-1'] })], expected: 'toMark' },
  {
    name: 'previous code held by two guards',
    employees: [employee({ guardCode: 'NEW', previousGuardCodes: ['G-1'] }), employee({ id: 'e2', guardCode: 'NEW2', previousGuardCodes: ['G-1'] })],
    expected: 'not_found',
  },
  {
    name: 'a current code beats a previous one',
    employees: [employee({ id: 'e2', guardCode: 'NEW', previousGuardCodes: ['G-1'], fullName: 'Lima, Bravo' }), employee()],
    expected: 'toMark',
  },
  { name: 'guard left in the app', employees: [employee({ status: 'resigned' })], expected: 'left_in_app' },
  { name: 'another surname under this code', row: { name: 'Lima, Bravo' }, expected: 'name_differs' },
  { name: 'same surname, another given name', row: { name: 'Kilo, Bravo' }, expected: 'name_differs' },
  { name: 'another first name, same middle name', row: { name: 'Kilo, Bravo Delta' }, employees: [employee({ fullName: 'Kilo, Alpha Delta' })], expected: 'name_differs' },
  { name: 'one-letter typo in the first name', row: { name: 'Kilo, Alpho Delta' }, employees: [employee({ fullName: 'Kilo, Alpha Delta' })], expected: 'toMark' },
  { name: 'initial as the first given name', row: { name: 'Kilo, A.' }, expected: 'toMark' },
  { name: 'blank sheet name', row: { name: '' }, expected: 'name_differs' },
  { name: 'an initial does not excuse another full given name', row: { name: 'Kilo, A. Bravo' }, employees: [employee({ fullName: 'Kilo, Alpha Delta' })], expected: 'name_differs' },
  { name: 'a sheet name without a comma', row: { name: 'Bravo Delta Kilo' }, employees: [employee({ fullName: 'Kilo, Alpha Delta' })], expected: 'name_differs' },
  { name: 'no surname in the sheet', row: { name: ', Alpha' }, expected: 'name_differs' },
  { name: 'another surname sharing a particle', row: { name: 'Dela Kilo, Alpha' }, employees: [employee({ fullName: 'Dela Lima, Alpha' })], expected: 'name_differs' },
  { name: 'sheet surname is only the app middle name', row: { name: 'Delta, Alpha' }, employees: [employee({ fullName: 'Kilo, Alpha Delta' })], expected: 'name_differs' },
  { name: 'the repeated surname is the only given-name match', row: { name: 'Kilo, K.' }, employees: [employee({ fullName: 'Kilo, Alpha Kilo' })], expected: 'name_differs' },
  { name: 'an app name without a comma', employees: [employee({ fullName: 'Alpha Kilo' })], expected: 'name_differs' },
  { name: 'unreadable date', doc: { passed: null, flags: ['unreadable_date'] }, expected: 'unreadable_date' },
  { name: 'passed tomorrow', doc: { passed: '2026-12-30', expiry: '2027-03-01' }, expected: 'original_in_future' },
  { name: 'passed today', doc: { passed: TODAY }, expected: 'toMark' },
  { name: 'no expiry in the sheet', doc: { expiry: null }, expected: 'expiry_misfit' },
  { name: 'expiry on the passed day', doc: { passed: '2026-03-10', expiry: '2026-03-10' }, record: { expiryDate: '2026-03-10' }, expected: 'expiry_misfit' },
  { name: 'expiry 12 months after passed', doc: { passed: '2026-03-10', expiry: '2027-03-10' }, record: { expiryDate: '2027-03-10' }, expected: 'toMark' },
  { name: 'expiry 12 months and a day after passed', doc: { passed: '2026-03-10', expiry: '2027-03-11' }, expected: 'expiry_misfit' },
  { name: '12 months from a leap day ends on 28 Feb', doc: { passed: '2024-02-29', expiry: '2025-03-01' }, expected: 'expiry_misfit' },
  { name: 'note says verify the expiry', row: { verify: ['nbi_clearance'] }, expected: 'verify_expiry' },
  { name: 'doubted by the re-audit', doc: { flags: ['doubted'] }, expected: 'doubted' },
  { name: 'already received for this version', receipts: [receipt(1)], expected: 'already' },
  { name: 'a receipt of an OLD version does not count', receipts: [receipt(1, { forGeneration: 'gen-old' })], expected: 'toMark' },
  { name: 'no record in the app', record: null, expected: 'no_document' },
  { name: 'record without an expiry', record: { expiryDate: null }, expected: 'no_document' },
  { name: 'app has another expiry', record: { expiryDate: '2027-04-01' }, expected: 'expiry_differs' },
  { name: 'expires today (not expired)', doc: { passed: '2026-03-10', expiry: TODAY }, record: { expiryDate: TODAY }, expected: 'toMark' },
  { name: 'expired yesterday', doc: { passed: '2026-03-10', expiry: '2026-12-28' }, record: { expiryDate: '2026-12-28' }, expected: 'expired' },
  { name: 'passed before the issue date', record: { issueDate: '2026-03-11' }, expected: 'before_issue' },
  { name: 'passed on the issue date', record: { issueDate: '2026-03-10' }, expected: 'toMark' },
  { name: 'HR took the receipt back', receipts: [receipt(1), receipt(2, { action: 'cleared', clearsId: 1 })], expected: 'undone' },
  {
    name: 'taken back, then received again',
    receipts: [receipt(3), receipt(1), receipt(2, { action: 'cleared', clearsId: 1 })],
    expected: 'already',
  },
  { name: 'undoing a promise is not undoing a receipt', receipts: [receipt(9, { action: 'cleared', clearsId: 8 })], expected: 'toMark' },
  {
    name: 'a taken-back receipt of an OLD version',
    receipts: [receipt(1, { forGeneration: 'gen-old' }), receipt(2, { action: 'cleared', clearsId: 1, forGeneration: 'gen-old' })],
    expected: 'toMark',
  },
]

describe('planOriginals', () => {
  it.each(CASES)('$name → $expected', (c) => {
    const plan = planOriginals({
      rows: [row(c.row, c.doc)],
      employees: c.employees ?? [employee()],
      records: c.record === null ? [] : [record(c.record)],
      receipts: c.receipts ?? [],
      today: TODAY,
    })
    const got = plan.toMark.length ? 'toMark' : plan.already.length ? 'already' : plan.skipped[0]?.reason
    expect(got).toBe(c.expected)
    expect(plan.toMark.length + plan.already.length + plan.skipped.length).toBe(1)
  })

  it('carries what the action and the skipped list need', () => {
    const input = { employees: [employee()], records: [record({ expiryDate: '2027-04-01' })], receipts: [], today: TODAY }
    expect(planOriginals({ ...input, rows: [row()] }).skipped).toEqual([
      { reason: 'expiry_differs', docKey: 'nbi_clearance', guardCode: 'G-1', name: 'Kilo, Alpha', sheetExpiry: '2027-03-01', appExpiry: '2027-04-01', passed: '2026-03-10', employeeId: 'e1', appName: 'Kilo, Alpha', rowNo: 3 },
    ])
    expect(planOriginals({ ...input, records: [record()], rows: [row()] }).toMark).toEqual([
      { employeeId: 'e1', docKey: 'nbi_clearance', generation: GEN, receivedOn: '2026-03-10', expiry: '2027-03-01', guardCode: 'G-1', guardName: 'Kilo, Alpha' },
    ])
  })

  it('a skipped paper says who the app has under the code, so HR can tell the two names apart and open the guard', () => {
    const run = (r: Partial<OriginalsRow>, employees = [employee()]) =>
      planOriginals({ rows: [row(r)], employees, records: [record()], receipts: [], today: TODAY }).skipped[0]
    expect(run({ name: 'Lima, Bravo', rowNo: 7 })).toMatchObject({ reason: 'name_differs', name: 'Lima, Bravo', appName: 'Kilo, Alpha', employeeId: 'e1', rowNo: 7 })
    // A row the sheet marks as left keeps that reason but is still linked, when the code is exactly one guard's.
    expect(run({ active: false })).toMatchObject({ reason: 'left_in_sheet', employeeId: 'e1', appName: 'Kilo, Alpha' })
    const shared = [employee({ guardCode: 'NEW', previousGuardCodes: ['G-1'] }), employee({ id: 'e2', guardCode: 'NEW2', previousGuardCodes: ['G-1'] })]
    expect(run({ active: false }, shared)).toMatchObject({ reason: 'left_in_sheet', employeeId: null, appName: null })
  })

  it('a verify-expiry note on one of two rows holds the paper back', () => {
    const plan = planOriginals({
      rows: [row({ verify: ['nbi_clearance'] }), row({ rowNo: 4 })],
      employees: [employee()], records: [record()], receipts: [], today: TODAY,
    })
    expect(plan.toMark).toEqual([])
  })

  it('a received paper listed on two rows keeps the row that agrees with the app, whichever comes first', () => {
    const input = { employees: [employee()], records: [record()], receipts: [receipt(1)], today: TODAY }
    const agreeing = row()
    const outdated = row({ rowNo: 4 }, { expiry: '2027-02-01' })
    for (const rows of [[agreeing, outdated], [outdated, agreeing]]) {
      expect(planOriginals({ ...input, rows }).already).toMatchObject([{ sheetExpiry: '2027-03-01', appExpiry: '2027-03-01', passed: '2026-03-10' }])
    }
  })

  // A guard left out keeps a line whose ORIGINAL date HR cleared open for good; one wrongly counted loses their lines.
  it('covers the guards the sheet lists under their own name, with or without papers, and nobody else', () => {
    const employees = [
      employee(), employee({ id: 'e2', guardCode: 'G-2', fullName: 'Lima, Bravo' }),
      employee({ id: 'e3', guardCode: 'G-3', fullName: 'Mike, Charlie' }), employee({ id: 'e4', guardCode: 'G-4', fullName: 'November, Delta', status: 'resigned' }),
    ]
    const rows = [
      row({ docs: [] }),
      row({ guardCode: 'G-2', name: 'Lima, Bravo', active: false }),
      row({ guardCode: 'G-3', name: 'Oscar, Echo' }),
      row({ guardCode: 'G-4', name: 'November, Delta', docs: [] }),
      row({ guardCode: 'G-9', docs: [] }),
    ]
    expect(planOriginals({ rows, employees, records: [record()], receipts: [], today: TODAY }).covered)
      .toEqual([{ employeeId: 'e1', appExpiry: { nbi_clearance: '2027-03-01' } }])
  })

  it('marks a paper listed on two rows once, with the later passed date', () => {
    const plan = planOriginals({
      rows: [row({}, { passed: '2026-03-10' }), row({ rowNo: 4 }, { passed: '2026-03-12' }), row({ rowNo: 5 }, { passed: '2026-03-11' })],
      employees: [employee()], records: [record()], receipts: [], today: TODAY,
    })
    expect(plan.toMark.map((i) => i.receivedOn)).toEqual(['2026-03-12'])
    expect(plan.skipped).toEqual([])
  })
})
