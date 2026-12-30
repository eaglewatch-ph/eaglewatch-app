import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ORIGINALS_DOC_KEYS } from '../originals-sheet'
import { SHEET_CHECK_LABELS, isSettled, isSheetCheckReason, toSheetCheckSync, type SheetCheckPlan } from '../sheet-checks'

describe('isSettled', () => {
  const differs = { reason: 'expiry_differs', sheetExpiry: '2027-03-01' } as const

  it('a date disagreement is over once the app holds the sheet date', () => {
    expect(isSettled(differs, '2027-03-01')).toBe(true)
    expect(isSettled(differs, '2027-01-10')).toBe(false)
    expect(isSettled(differs, null)).toBe(false)
  })
  it('a line about something else stays listed though the two dates are equal', () => {
    expect(isSettled({ reason: 'before_issue', sheetExpiry: '2027-03-01' }, '2027-03-01')).toBe(false)
    expect(isSettled({ reason: 'doubted', sheetExpiry: null }, null)).toBe(false)
  })
})

describe('the listed reasons', () => {
  // One reason the database refuses would fail the whole upload's sync.
  it('are exactly the ones doc201_sheet_checks accepts', () => {
    const sql = readFileSync('supabase/migrations/20270326100000_doc201_sheet_checks.sql', 'utf8')
    const check = /CHECK \(reason IN \(([^)]*)\)\)/.exec(sql)![1]
    const accepted = [...check.matchAll(/'(\w+)'/g)].map((m) => m[1])
    expect(Object.keys(SHEET_CHECK_LABELS).filter(isSheetCheckReason).sort()).toEqual(accepted.sort())
  })
})

describe('toSheetCheckSync', () => {
  const skip = (over: Partial<SheetCheckPlan['skipped'][number]>): SheetCheckPlan['skipped'][number] => ({
    reason: 'expiry_differs', employeeId: 'e1', docKey: 'nbi_clearance', sheetExpiry: '2027-03-01', passed: '2026-03-01', appExpiry: '2027-01-10', ...over,
  })
  const held = (over: Partial<SheetCheckPlan['already'][number]>): SheetCheckPlan['already'][number] => ({
    employeeId: 'e1', docKey: 'nbi_clearance', sheetExpiry: '2027-03-01', passed: '2026-03-01', appExpiry: '2027-03-01', ...over,
  })
  const covered = (...ids: string[]): SheetCheckPlan['covered'] => ids.map((employeeId) => ({ employeeId, appExpiry: {} }))
  const scopeOf = (plan: SheetCheckPlan) => toSheetCheckSync(plan).scope.map((s) => `${s.employee_id}|${s.doc_key}`).sort()
  const everyPaper = (...ids: string[]) => ids.flatMap((id) => ORIGINALS_DOC_KEYS.map((key) => `${id}|${key}`)).sort()

  it('a paper with one agreeing row is not listed for its outdated second row', () => {
    const plan = { toMark: [{ employeeId: 'e1', docKey: 'nbi_clearance' }], already: [], covered: covered('e1'), skipped: [skip({ sheetExpiry: '2025-03-01' })] }
    expect(toSheetCheckSync(plan).rows).toEqual([])
  })

  // A receipt says the original arrived, not that the two dates match: an equal pair agrees, a different one is a disagreement.
  it('a paper already received is listed when its two dates differ, and says nothing when the app has no date', () => {
    const plan = {
      toMark: [], covered: [], skipped: [],
      already: [held({}), held({ employeeId: 'e2', appExpiry: '2027-01-10' }), held({ employeeId: 'e3', appExpiry: null })],
    }
    expect(toSheetCheckSync(plan).rows).toEqual([{
      employee_id: 'e2', doc_key: 'nbi_clearance', reason: 'expiry_differs', sheet_expiry: '2027-03-01', sheet_original_date: '2026-03-01', app_expiry: '2027-01-10',
    }])
  })

  // A paper left out of the scope keeps its line open for good once HR clears its ORIGINAL date in the sheet.
  it('every tracked paper of a covered guard is in scope, with the app date the plan saw', () => {
    const plan = { toMark: [], already: [], skipped: [], covered: [{ employeeId: 'e1', appExpiry: { nbi_clearance: '2027-03-01' } }] }
    expect(scopeOf(plan)).toEqual(everyPaper('e1'))
    expect(toSheetCheckSync(plan).scope.map((s) => s.app_expiry)).toEqual(ORIGINALS_DOC_KEYS.map((k) => (k === 'nbi_clearance' ? '2027-03-01' : null)))
  })

  it('a guard the sheet does not cover keeps their open lines', () => {
    const plan = {
      toMark: [], already: [], covered: [],
      skipped: [
        skip({ reason: 'name_differs' }), skip({ employeeId: 'e5', reason: 'left_in_sheet' }), skip({ employeeId: 'e6', reason: 'left_in_app' }),
        skip({ employeeId: null, reason: 'not_found' }),
      ],
    }
    expect(toSheetCheckSync(plan).rows.map((r) => r.employee_id)).toEqual(['e1'])
    expect(scopeOf(plan)).toEqual(['e1|nbi_clearance'])
  })
})
