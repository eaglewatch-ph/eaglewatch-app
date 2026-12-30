import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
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
    reason: 'expiry_differs', employeeId: 'e1', docKey: 'nbi', sheetExpiry: '2027-03-01', passed: '2026-03-01', appExpiry: '2027-01-10', ...over,
  })
  const scopeOf = (plan: SheetCheckPlan) => toSheetCheckSync(plan).scope.map((s) => `${s.employee_id}|${s.doc_key}`).sort()

  it('a paper with one agreeing row is not listed for its outdated second row', () => {
    const plan = { toMark: [{ employeeId: 'e1', docKey: 'nbi' }], already: [], skipped: [skip({ sheetExpiry: '2025-03-01' })] }
    expect(toSheetCheckSync(plan)).toEqual({ rows: [], scope: [{ employee_id: 'e1', doc_key: 'nbi' }] })
  })
  it('papers that say nothing about a disagreement never close an open line', () => {
    const plan = {
      toMark: [], already: [{ employeeId: 'e2', docKey: 'nbi' }],
      skipped: [
        skip({}), skip({ employeeId: 'e3', reason: 'expired' }), skip({ employeeId: 'e4', reason: 'undone' }),
        skip({ employeeId: 'e5', reason: 'left_in_sheet' }), skip({ employeeId: 'e6', reason: 'left_in_app' }),
        skip({ employeeId: 'e7', reason: 'no_document' }), skip({ employeeId: null, reason: 'not_found' }),
      ],
    }
    expect(toSheetCheckSync(plan).rows.map((r) => r.employee_id)).toEqual(['e1'])
    expect(scopeOf(plan)).toEqual(['e1|nbi', 'e2|nbi', 'e3|nbi', 'e4|nbi'])
  })
})
