import { describe, it, expect } from 'vitest'
import { dedupeMatchedByEmployee } from './diff'
import { buildEmployeeIndexes, matchRow, type Doc201EmployeeLite } from './match'
import { buildSharedCodes } from './shared-codes'
import { findCodeNameMismatches, hasGivenNameEvidence } from './code-name-mismatch'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { employeeStatusText } from '@/lib/employees'
import { findStatusDisagreements, hrExitStatusKey } from './status-disagreement'
import type { Doc201ParsedRow } from './types'

// Synthetic people only.
const EMP: Doc201EmployeeLite[] = [
  { id: 'e1', guardCode: '100', fullName: 'Alpha, Ana A.', status: 'on_duty' },
  { id: 'e2', guardCode: '200', fullName: 'Bravo, Ben B.', status: 'resigned' }, // terminal
  { id: 'e3', guardCode: '300', fullName: 'Charlie, Cy C.', status: 'on_duty' },
  { id: 'e4', guardCode: null, fullName: 'Delta, Di D.', status: 'on_duty' },
  { id: 'e5', guardCode: '500', fullName: 'Echo, Ed E.', status: 'on_duty' },
]
const idx = buildEmployeeIndexes(EMP)
const employeesById = new Map(EMP.map((e) => [e.id, e]))

let n = 0
const r = (guardCode: string | null, name: string, fileStatus: string | null = 'Active'): Doc201ParsedRow => ({
  rowIndex: ++n, guardCode, name, fileStatus, detachmentName: null, licenseExpiry: null,
  expiries: { neuro_psych: null, drug_test: null, nbi_clearance: null, barangay_clearance: null, police_clearance: null, medical_cert: null, chest_xray: null, training_sbr: null },
})
// Mirrors runMatchPhase: the kept row per guard comes from the real dedupe.
const build = (rows: Doc201ParsedRow[]) => {
  const outcomes = rows.map((x) => matchRow(x, idx))
  const matched = rows.flatMap((row, i) => {
    const o = outcomes[i]
    return o.kind === 'matched' ? [{ employeeId: o.employeeId, row }] : []
  })
  const kept = new Map(dedupeMatchedByEmployee(matched).map((m) => [m.employeeId, m.row]))
  return buildSharedCodes(rows, outcomes, idx, employeesById, kept)
}

describe('buildSharedCodes', () => {
  it('groups a code carried by different names, rows in file order, last row used', () => {
    n = 0
    const out = build([r('100', 'Zulu, Old O.', 'Resigned'), r('100', 'Alpha, Ana A.', 'Active')])
    expect(out.identicalRepeats).toBe(0)
    expect(out.groups).toEqual([{
      guardCode: '100',
      rows: [
        { rowIndex: 1, name: 'Zulu, Old O.', fileStatus: 'Resigned' },
        { rowIndex: 2, name: 'Alpha, Ana A.', fileStatus: 'Active' },
      ],
      usedRowIndex: 2,
      app: { fullName: 'Alpha, Ana A.', status: 'on_duty' },
      effect: 'applied',
      usedRowMatchesApp: true,
    }])
  })

  it('flags the damaging case: the used (last) row is a different person than the app guard', () => {
    n = 0
    const out = build([r('100', 'Alpha, Ana A.'), r('100', 'Zulu, Old O.', 'Resigned')])
    expect(out.groups[0].usedRowIndex).toBe(2)
    expect(out.groups[0].effect).toBe('applied')
    expect(out.groups[0].usedRowMatchesApp).toBe(false)
  })

  it('compares names after normalising case and spacing', () => {
    n = 0
    const out = build([r('100', 'Zulu, Old O.'), r('100', '  ALPHA,   ana a. ')])
    expect(out.groups[0].usedRowMatchesApp).toBe(true)
  })

  it('counts identical-name repeats separately and does not group them', () => {
    n = 0
    const out = build([r('300', 'Charlie, Cy C.'), r('300', 'charlie,  cy c.'), r('300', 'Charlie, Cy C.'), r('100', 'Alpha, Ana A.')])
    expect(out.groups).toEqual([])
    expect(out.identicalRepeats).toBe(2)
  })

  it('reports skipped_terminal when the code belongs to a terminated guard', () => {
    n = 0
    const out = build([r('200', 'Zulu, Old O.'), r('200', 'Bravo, Ben B.')])
    expect(out.groups[0].effect).toBe('skipped_terminal')
    expect(out.groups[0].app).toEqual({ fullName: 'Bravo, Ben B.', status: 'resigned' })
  })

  it('reports unmatched when the code is unknown and no name resolves, with no app guard', () => {
    n = 0
    const out = build([r('777', 'Zulu, Old O.'), r('777', 'Yankee, Yo Y.')])
    expect(out.groups[0]).toMatchObject({ effect: 'unmatched', app: null, usedRowMatchesApp: false, usedRowIndex: null })
    expect(out.groups[0].rowOutcomes!.map((o) => o.effect)).toEqual(['unmatched', 'unmatched'])
  })

  it('an unknown code is resolved row by row: two rows name-match different guards, one is unmatched', () => {
    n = 0
    const out = build([r('600', 'Alpha, Ana A.'), r('600', 'Charlie, Cy C.'), r('600', 'Zulu, Old O.')])
    expect(out.groups).toHaveLength(1)
    expect(out.groups[0]).toMatchObject({ guardCode: '600', effect: 'mixed', app: null, usedRowIndex: null, usedRowMatchesApp: true })
    expect(out.groups[0].usedRowOutsideGroup).toBeUndefined()
    expect(out.groups[0].rowOutcomes).toEqual([
      { rowIndex: 1, effect: 'applied', guardName: 'Alpha, Ana A.', used: true },
      { rowIndex: 2, effect: 'applied', guardName: 'Charlie, Cy C.', used: true },
      { rowIndex: 3, effect: 'unmatched', guardName: null, used: false, reason: 'no_match' },
    ])
  })

  it('an unknown code whose rows all name-match guards is applied, each row to its own guard', () => {
    n = 0
    const out = build([r('888', 'Delta, Di D.'), r('888', 'Alpha, Ana A.')])
    expect(out.groups[0]).toMatchObject({ effect: 'applied', app: null, usedRowMatchesApp: true })
    expect(out.groups[0].rowOutcomes!.map((o) => [o.guardName, o.used])).toEqual([['Delta, Di D.', true], ['Alpha, Ana A.', true]])
  })

  it('per row: a terminated name match is skipped, and a name match beaten by a later row for the same guard is not used', () => {
    n = 0
    // Row 1 and row 4 both land on Alpha (row 4 via code 100) so row 4 wins; row 2 is Bravo (terminated).
    const out = build([r('600', 'Alpha, Ana A.'), r('600', 'Bravo, Ben B.'), r('600', 'Zulu, Old O.'), r('100', 'Alpha, Ana A.')])
    expect(out.groups).toHaveLength(1)
    expect(out.groups[0].effect).toBe('mixed')
    expect(out.groups[0].rowOutcomes).toEqual([
      { rowIndex: 1, effect: 'applied', guardName: 'Alpha, Ana A.', used: false, supersededByRowIndex: 4 },
      { rowIndex: 2, effect: 'skipped_terminal', guardName: 'Bravo, Ben B.', used: false },
      { rowIndex: 3, effect: 'unmatched', guardName: null, used: false, reason: 'no_match' },
    ])
  })

  it('keeps matchRow\u2019s unmatched reason on each row, including an ambiguous name', () => {
    n = 0
    const dup: Doc201EmployeeLite[] = [
      { id: 'd1', guardCode: null, fullName: 'Foxtrot, Fe F.', status: 'on_duty' },
      { id: 'd2', guardCode: null, fullName: 'Foxtrot, Fe F.', status: 'on_duty' },
    ]
    const rows = [r('610', 'Foxtrot, Fe F.'), r('610', 'Zulu, Old O.')]
    const dupIdx = buildEmployeeIndexes(dup)
    const out = buildSharedCodes(rows, rows.map((x) => matchRow(x, dupIdx)), dupIdx, new Map(dup.map((e) => [e.id, e])), new Map())
    expect(out.groups[0].rowOutcomes!.map((o) => [o.effect, o.reason])).toEqual([['unmatched', 'ambiguous_name'], ['unmatched', 'no_match']])
  })

  it('an unknown code with no applied row (terminated + unmatched) sorts with the skipped groups, below a wrong-person group', () => {
    n = 0
    // Code 050 sorts before 100 by code, so only the rank can put it last.
    const out = build([r('050', 'Bravo, Ben B.'), r('050', 'Zulu, Old O.'), r('100', 'Alpha, Ana A.'), r('100', 'Yankee, Yo Y.')])
    expect(out.groups.map((g) => g.guardCode)).toEqual(['100', '050'])
    expect(out.groups[1]).toMatchObject({ effect: 'mixed', usedRowMatchesApp: false })
    expect(out.groups[1].rowOutcomes!.some((o) => o.effect === 'applied')).toBe(false)
  })

  it('a known code keeps today\u2019s single outcome and has no per-row list', () => {
    n = 0
    const out = build([r('100', 'Zulu, Old O.'), r('100', 'Alpha, Ana A.')])
    expect(out.groups[0].rowOutcomes).toBeUndefined()
    expect(out.groups[0].usedRowIndex).toBe(2)
  })

  it('uses the row the import really applies when a later row under another code wins for the same guard', () => {
    n = 0
    // Code 100 is shared by two people; row 3 has no code but its name resolves to
    // the same app guard (Alpha), and being later it wins the per-guard dedupe.
    const out = build([r('100', 'Zulu, Old O.'), r('100', 'Alpha, Ana A.'), r(null, 'Alpha, Ana A.')])
    expect(out.groups).toHaveLength(1)
    expect(out.groups[0]).toMatchObject({
      effect: 'applied',
      usedRowIndex: 3,
      usedRowOutsideGroup: { rowIndex: 3, guardCode: null, name: 'Alpha, Ana A.' },
      usedRowMatchesApp: true,
    })
    expect(out.groups[0].rows.map((x) => x.rowIndex)).toEqual([1, 2])
  })

  it('reports the outside row\u2019s own code when it is a stale code that matched by name', () => {
    n = 0
    // Code 999 is in no guard record, so row 3 falls back to its name and lands on Alpha.
    const out = build([r('100', 'Zulu, Old O.'), r('100', 'Alpha, Ana A.'), r('999', 'Alpha, Ana A.')])
    expect(out.groups[0].usedRowOutsideGroup).toEqual({ rowIndex: 3, guardCode: '999', name: 'Alpha, Ana A.' })
    expect(out.groups[0].usedRowMatchesApp).toBe(true)
  })

  it('keeps last-row semantics, with no outside marker, for a terminal group', () => {
    n = 0
    const out = build([r('200', 'Zulu, Old O.'), r('200', 'Bravo, Ben B.')])
    expect(out.groups[0].usedRowIndex).toBe(2)
    expect(out.groups[0].usedRowOutsideGroup).toBeUndefined()
  })

  it('ignores blank and missing codes', () => {
    n = 0
    const out = build([r(null, 'Zulu, Old O.'), r(null, 'Yankee, Yo Y.'), r('  ', 'X'), r('  ', 'Y')])
    expect(out.groups).toEqual([])
    expect(out.identicalRepeats).toBe(0)
  })

  it('sorts mismatched applied groups first, then other applied, then the rest, then by code', () => {
    n = 0
    const out = build([
      r('200', 'Zulu, Old O.'), r('200', 'Bravo, Ben B.'),     // skipped_terminal
      r('777', 'Zulu, Old O.'), r('777', 'Yankee, Yo Y.'),     // unmatched
      r('500', 'Zulu, Old O.'), r('500', 'Echo, Ed E.'),       // applied, matches
      r('300', 'Charlie, Cy C.'), r('300', 'Zulu, Old O.'),    // applied, MISMATCH
      r('100', 'Zulu, Old O.'), r('100', 'Xray, Xi X.'),       // applied (the code resolves to e1), MISMATCH
    ])
    expect(out.groups.map((g) => g.guardCode)).toEqual(['100', '300', '500', '200', '777'])
  })
})

// Failure caught: HR reuses a code for a new person and only that row is in the
// file, so the app's guard silently gets the other person's dates.
describe('findCodeNameMismatches', () => {
  const find = (rows: Doc201ParsedRow[], emps: Doc201EmployeeLite[] = EMP) => {
    const i = buildEmployeeIndexes(emps)
    const byId = new Map(emps.map((e) => [e.id, e]))
    const outcomes = rows.map((x) => matchRow(x, i))
    const matched = rows.flatMap((row, k) => {
      const o = outcomes[k]
      return o.kind === 'matched' ? [{ employeeId: o.employeeId, row }] : []
    })
    const kept = new Map(dedupeMatchedByEmployee(matched).map((m) => [m.employeeId, m.row]))
    return findCodeNameMismatches(rows, outcomes, byId, kept, buildSharedCodes(rows, outcomes, i, byId, kept))
  }

  it('flags a single-row code match whose surname is absent from the app name', () => {
    n = 0
    expect(find([r('100', 'Zulu, Old O.')])).toEqual([
      { employeeId: 'e1', guardCode: '100', rowIndex: 1, fileName: 'Zulu, Old O.', app: { fullName: 'Alpha, Ana A.', status: 'on_duty' } },
    ])
  })

  it('sorts by code numerically', () => {
    n = 0
    const out = find([r('500', 'Zulu, Old O.'), r('100', 'Yankee, Yo Y.'), r('300', 'Xray, Xi X.')])
    expect(out.map((m) => m.guardCode)).toEqual(['100', '300', '500'])
  })

  it.each([
    ['swapped order', 'Ana, Alpha A.'],
    ['a Jr. suffix and a double comma', 'Alpha Jr.,, Ana A.'],
    ['an accent difference', 'Alphá, Ana A.'],
    ['a first-name typo', 'Alpha, Anna A.'],
    ['a blank name', ''],
  ])('does not flag %s', (_label, name) => {
    n = 0
    expect(find([r('100', name)])).toEqual([])
  })

  it('does not flag an accent in the app name either', () => {
    n = 0
    const emps = [{ id: 'e9', guardCode: '900', fullName: 'Esca\u00f1o, Eva E.', status: 'on_duty' }]
    expect(find([r('900', 'Escano, Eva E.')], emps)).toEqual([])
  })

  it('does not flag a name-matched row, a terminated guard, or an unmatched row', () => {
    n = 0
    expect(find([
      r(null, 'Delta, Di D.'),          // matched by name
      r('200', 'Zulu, Old O.'),         // code hits a resigned guard: skipped_terminal
      r('999', 'Yankee, Yo Y.'),        // unknown code, no name match
    ])).toEqual([])
  })

  it('does not flag a row superseded by a later row for the same guard', () => {
    n = 0
    // Row 1 (Zulu, code 100) loses to row 2 (the guard by name, no code).
    expect(find([r('100', 'Zulu, Old O.'), r(null, 'Alpha, Ana A.')])).toEqual([])
  })

  it('does not flag a code that the shared-code warning already covers', () => {
    n = 0
    expect(find([r('100', 'Alpha, Ana A.'), r('100', 'Zulu, Old O.')])).toEqual([])
  })
})

// Failure caught: HR's file says a guard left but the app still has them active
// and nobody notices; and the reverse, a reused code flagging the WRONG guard.
describe('findStatusDisagreements', () => {
  const EMPS: Doc201EmployeeLite[] = [
    { id: 'g1', guardCode: '7001', fullName: 'Kilo, Kai K.', status: 'on_duty' },
    { id: 'g2', guardCode: '7002', fullName: 'Lima, Lu L.', status: 'resigned' },
  ]
  const find = (rows: Doc201ParsedRow[], emps: Doc201EmployeeLite[] = EMPS) => {
    const i = buildEmployeeIndexes(emps)
    const byId = new Map(emps.map((e) => [e.id, e]))
    return findStatusDisagreements(rows, rows.map((x) => matchRow(x, i)), byId)
  }

  it('flags the same person whose HR status is Dismissed while the app has them on duty', () => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Dismissed')])).toEqual([
      { employeeId: 'g1', guardCode: '7001', rowIndex: 1, fileName: 'Kilo, Kai K.', fileStatus: 'Dismissed', appFullName: 'Kilo, Kai K.', appStatus: 'on_duty' },
    ])
  })

  it('does not flag a guard because a DIFFERENT person under the same code is the only exit row', () => {
    n = 0
    expect(find([r('7001', 'Mike, Mo M.', 'Resigned')])).toEqual([])
  })

  it('still flags the guard when their own exit row comes first and a stranger (the kept, last row) follows', () => {
    n = 0
    const rows = [r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Mike, Mo M.', 'On Duty')]
    // The dedupe keeps the stranger's row, which is why the finder looks at every matched row.
    const kept = dedupeMatchedByEmployee(rows.map((row) => ({ employeeId: 'g1', row })))
    expect(kept.map((k) => k.row.rowIndex)).toEqual([2])
    const out = find(rows)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ employeeId: 'g1', rowIndex: 1, fileStatus: 'Resigned' })
  })

  it('keeps one entry per guard (the last same-person exit row)', () => {
    n = 0
    const out = find([r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Kilo, Kai K.', 'Dismissed')])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ rowIndex: 2, fileStatus: 'Dismissed' })
  })

  it('does not flag a guard whose later same-person row says On Duty (the row the import keeps)', () => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Kilo, Kai K.', 'On Duty')])).toEqual([])
  })

  it('a stranger row kept last does not hide the guard\'s own exit, nor does it override a later On Duty of the guard', () => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Dismissed'), r('7001', 'Mike, Mo M.', 'On Duty')])).toHaveLength(1)
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Dismissed'), r('7001', 'Kilo, Kai K.', 'On Duty'), r('7001', 'Mike, Mo M.', 'Resigned')])).toEqual([])
  })

  // Failure caught: a different person sharing the surname (and the code) took over
  // as the "latest row" and silently hid the guard's own Resigned row.
  it('a same-surname, different-given-name later row does not hide the guard\'s exit', () => {
    n = 0
    const out = find([r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Kilo, Bo B.', 'On Duty')])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ employeeId: 'g1', rowIndex: 1, fileStatus: 'Resigned' })
  })

  it('HR\'s respelled duplicate (one letter off) still replaces the exit row', () => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Kilo, Kay K.', 'On Duty')])).toEqual([])
  })

  it('a swapped-order, comma-less own row still replaces the exit row', () => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', 'Resigned'), r('7001', 'Kai Kilo', 'On Duty')])).toEqual([])
  })

  it.each(['On Duty', 'AWOL - Notice Sent', 'Suspended', 'On Sick Leave', '', null])('does not flag HR status %s', (status) => {
    n = 0
    expect(find([r('7001', 'Kilo, Kai K.', status)])).toEqual([])
  })

  it('does not flag a guard the app already has as permanently out', () => {
    n = 0
    // g2 is resigned in the app (matchRow skips it as terminal).
    expect(find([r('7002', 'Lima, Lu L.', 'Resigned')])).toEqual([])
    const emps = [{ ...EMPS[0], status: 'awol_permanent' }]
    expect(find([r('7001', 'Kilo, Kai K.', 'Dismissed')], emps)).toEqual([])
  })

  it('does not count an unmatched row', () => {
    n = 0
    expect(find([r('9999', 'Nobody, No N.', 'Resigned')])).toEqual([])
  })

  it('sorts by code numerically', () => {
    n = 0
    const emps: Doc201EmployeeLite[] = [
      { id: 'a', guardCode: '1000', fullName: 'Oscar, Om O.', status: 'on_duty' },
      { id: 'b', guardCode: '200', fullName: 'Papa, Pa P.', status: 'on_duty' },
    ]
    expect(find([r('1000', 'Oscar, Om O.', 'Resigned'), r('200', 'Papa, Pa P.', 'Resigned')], emps).map((d) => d.guardCode)).toEqual(['200', '1000'])
  })

  it.each([
    ['Resigned', 'resigned'], ['dismissed', 'dismissed'], ['Backout', 'backout'], ['Back out', 'backout'], ['back-out', 'backout'],
    ['AWOL - Permanent', 'awol_permanent'], ['AWOL \u2014 Permanent', 'awol_permanent'], ['AWOL \u2013 Permanent', 'awol_permanent'], ['awol_permanent', 'awol_permanent'], ['AWOL  Permanent', 'awol_permanent'], ['Deceased', 'deceased'],
  ])('reads HR status %s as the exit %s', (text, key) => {
    expect(hrExitStatusKey(text)).toBe(key)
  })

  it('reads the app\'s own label of every permanent-out status as that exit', () => {
    for (const key of EMPLOYEE_INACTIVE_STATUSES) expect(hrExitStatusKey(employeeStatusText(key))).toBe(key)
  })

  it('does not read AWOL - Notice Sent as an exit', () => {
    expect(hrExitStatusKey('AWOL - Notice Sent')).toBeNull()
  })
})

// Failure caught: the exit-row guard treating a same-surname stranger as the guard
// (false "own row") or a respelling/reordering of the guard as a stranger.
describe('hasGivenNameEvidence', () => {
  it.each([
    ['Kilo, Kai K.', 'Kilo, Kai K.', true],
    ['Kilo, Kay K.', 'Kilo, Kai K.', true], // one substitution
    ['Kilo, Kaii K.', 'Kilo, Kai K.', true], // one insertion
    ['Kilo, K.', 'Kilo, Kai K.', true], // initial matches first letter
    ['Kilo, Bo B.', 'Kilo, Kai K.', false],
    ['Kilo, B.', 'Kilo, Kai K.', false], // initial does not
    ['Kilo, Bo', 'Kilo, Kai K.', false],
    ['Kai Kilo', 'Kilo, Kai K.', true], // no comma, two tokens match
    ['Bo Kilo', 'Kilo, Kai K.', false],
    ['K. Kilo', 'Kilo, Kai K.', true], // no comma: surname + initial of a given word
    ['B. Kilo', 'Kilo, Kai K.', false],
    ['Bo K. Kilo', 'Kilo, Kai K.', false], // a full given word that matches nothing beats the initial
    ['Bo De Kilo', 'De Kilo, Kai', false], // two surname words match, no given word
    ['Kai De Kilo', 'De Kilo, Kai', true],
    ['Kilo', 'Kilo, Kai K.', false], // no comma, only the surname matches
  ])('%s vs %s -> %s', (file, app, expected) => {
    expect(hasGivenNameEvidence(file, app)).toBe(expected)
  })

  it.each([
    [null, 'Kilo, Kai K.'], ['', 'Kilo, Kai K.'], ['Kilo, Bo B.', null], ['Kilo, Bo B.', ''],
    ['Kilo, Bo B.', 'Kilo'], // app has no other tokens
    ['Kilo,', 'Kilo, Kai K.'], // no given tokens after the comma
  ])('cannot judge (%s, %s) -> forgiving true', (file, app) => {
    expect(hasGivenNameEvidence(file, app)).toBe(true)
  })
})
