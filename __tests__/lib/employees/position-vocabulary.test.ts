// __tests__/lib/employees/position-vocabulary.test.ts
//
// The guard this class of bug needed.
//
// `employeeTypeFromPosition` has a `'guard'` FALLBACK. That fallback is not a
// safety net — it is a silent reclassification: employee-form-parse recomputes
// `employee_type` from Position on every save, so a position the map does not
// know demotes the person to guard the moment anyone opens and saves their
// profile. That is exactly how thirteen admins, four SAs and two supervisors
// ended up one save away from becoming guards: the office titles were never in
// the map, and the dropdown offered 'Asst. Detachment Commander' while the map
// and `detachment_supervisors` both spoke a different spelling.
//
// So: every position the app can WRITE must resolve through the map explicitly,
// and the one vocabulary must stay one vocabulary.
import { describe, it, expect } from 'vitest'
import {
  employeeTypeFromPosition,
  employmentTypeFromPosition,
  canonicalPosition,
  pickSupervisoryTitle,
  isFixturePosition,
  isSupervisorPosition,
  isKnownPosition,
  positionSaveError,
  EMPLOYEE_TYPE_LABELS,
  GUARD_POSITIONS,
  OFFICE_POSITIONS,
  FIXTURE_POSITIONS,
  ALL_POSITIONS,
} from '@/lib/employees'
import { POSITION_ORDER } from '@/lib/allowance/types'
import {
  POSITION_OPTIONS,
  POSITION_OPTION_GROUPS,
} from '@/app/dashboard/admin/human-resources/employees/new/employee-form-options'

// A sentinel no position will ever equal, used to detect the fallback: if
// employeeTypeFromPosition(p, SENTINEL) returns SENTINEL, `p` was NOT in the
// map and the real call (which defaults to 'guard') would have demoted them.
const SENTINEL = '__unmapped__' as never

describe('every offered position resolves explicitly (no silent guard fallback)', () => {
  it.each([...POSITION_OPTIONS])('POSITION_OPTIONS entry %s is in POSITION_TO_TYPE', (position) => {
    expect(employeeTypeFromPosition(position, SENTINEL)).not.toBe(SENTINEL)
  })

  it.each([...ALL_POSITIONS])('ALL_POSITIONS entry %s is in POSITION_TO_TYPE', (position) => {
    expect(employeeTypeFromPosition(position, SENTINEL)).not.toBe(SENTINEL)
  })

  it.each([...FIXTURE_POSITIONS])('fixture position %s is mapped, not fallen through', (position) => {
    expect(employeeTypeFromPosition(position, SENTINEL)).toBe('office')
  })

  it('the dropdown and the canonical list are the same set', () => {
    // POSITION_OPTIONS is derived from POSITION_OPTION_GROUPS, so this asserts
    // the derivation rather than re-listing it — and that the form has no
    // hand-written <option> outside a group (EmployeeForm renders from the
    // groups, so a stray option would have to be added there deliberately).
    expect([...POSITION_OPTIONS].sort())
      .toEqual([...POSITION_OPTION_GROUPS.flatMap((g) => [...g.options])].sort())
  })

  it('offers exactly the guard + supervisory + office vocabularies', () => {
    expect([...POSITION_OPTIONS].sort()).toEqual(
      [...GUARD_POSITIONS, ...POSITION_ORDER, ...OFFICE_POSITIONS].sort(),
    )
  })
})

describe('the two position vocabularies are reconciled', () => {
  it('every detachment-roster title is a valid employee position', () => {
    // `detachment_supervisors.position` speaks POSITION_ORDER. Account linking
    // and the title re-backfill both copy that value straight onto
    // employees.position, so a title missing here would be written and then
    // classified by the fallback.
    for (const title of POSITION_ORDER) {
      expect(POSITION_OPTIONS).toContain(title)
      expect(employeeTypeFromPosition(title, SENTINEL)).not.toBe(SENTINEL)
    }
  })

  it('spells Assistant Detachment Commander the way the roster does', () => {
    expect(POSITION_OPTIONS).toContain('Assistant Detachment Commander')
    expect(POSITION_OPTIONS).not.toContain('Asst. Detachment Commander')
  })

  it('still classifies the retired spellings rather than demoting them', () => {
    expect(employeeTypeFromPosition('Asst. Detachment Commander')).toBe('supervisor')
    expect(employeeTypeFromPosition('Detachment Head')).toBe('supervisor')
    expect(canonicalPosition('Asst. Detachment Commander')).toBe('Assistant Detachment Commander')
    expect(canonicalPosition('Detachment Head')).toBe('Detachment Commander')
  })
})

describe('employeeTypeFromPosition', () => {
  it('maps the office titles to office, not guard (the demotion bug)', () => {
    for (const p of OFFICE_POSITIONS) expect(employeeTypeFromPosition(p)).toBe('office')
  })

  it('maps the chain of command to supervisor', () => {
    expect(employeeTypeFromPosition('Detachment Commander')).toBe('supervisor')
    expect(employeeTypeFromPosition('Assistant Detachment Commander')).toBe('supervisor')
    expect(employeeTypeFromPosition('Supervisor')).toBe('supervisor')
    expect(employeeTypeFromPosition('Supervisor Reliever')).toBe('supervisor')
  })

  it('keeps the support roles guard-level (they are guards holding a named post)', () => {
    expect(employeeTypeFromPosition('Safety Marshal')).toBe('guard')
    expect(employeeTypeFromPosition('CCTV')).toBe('guard')
  })

  it('maps Security Assistant to sa and the guard titles to guard', () => {
    expect(employeeTypeFromPosition('Security Assistant')).toBe('sa')
    expect(employeeTypeFromPosition('Security Guard')).toBe('guard')
    expect(employeeTypeFromPosition('Reliever')).toBe('guard')
  })

  it('returns the caller fallback for a blank or unknown position', () => {
    expect(employeeTypeFromPosition(null)).toBe('guard')
    expect(employeeTypeFromPosition('')).toBe('guard')
    expect(employeeTypeFromPosition('Roving Guard')).toBe('guard')
    expect(employeeTypeFromPosition('Roving Guard', 'sa')).toBe('sa')
  })
})

describe('employmentTypeFromPosition', () => {
  it('files office titles as office employees', () => {
    for (const p of OFFICE_POSITIONS) expect(employmentTypeFromPosition(p)).toBe('office_employee')
  })

  it('files everyone who holds a post as a field employee', () => {
    for (const p of [...GUARD_POSITIONS, ...POSITION_ORDER]) {
      expect(employmentTypeFromPosition(p)).toBe('field_employee')
    }
  })
})

describe('EMPLOYEE_TYPE_LABELS', () => {
  it('has a label for every employee type, including office', () => {
    // Typed Record<EmployeeType, string>, so a new member breaks the build —
    // this asserts the values are real rather than placeholder.
    expect(EMPLOYEE_TYPE_LABELS.office).toBe('Office Staff')
    for (const label of Object.values(EMPLOYEE_TYPE_LABELS)) expect(label).toBeTruthy()
  })
})

describe('pickSupervisoryTitle', () => {
  it('returns null when the person holds no roster assignment', () => {
    expect(pickSupervisoryTitle([])).toBeNull()
    expect(pickSupervisoryTitle([null, undefined, ''])).toBeNull()
  })

  it('picks the highest rank in the command hierarchy', () => {
    // The real case in production: one person is a Detachment Commander at one
    // site and a Security Assistant at another.
    expect(pickSupervisoryTitle(['Security Assistant', 'Detachment Commander']))
      .toBe('Detachment Commander')
    expect(pickSupervisoryTitle(['Supervisor Reliever', 'Supervisor']))
      .toBe('Supervisor')
  })

  it('is order-independent', () => {
    const titles = ['Supervisor', 'Detachment Commander', 'Supervisor Reliever']
    expect(pickSupervisoryTitle(titles)).toBe('Detachment Commander')
    expect(pickSupervisoryTitle([...titles].reverse())).toBe('Detachment Commander')
  })

  it('canonicalizes a retired spelling before ranking it', () => {
    expect(pickSupervisoryTitle(['Asst. Detachment Commander']))
      .toBe('Assistant Detachment Commander')
  })

  it('falls back to an unknown title only when nothing else is on offer', () => {
    expect(pickSupervisoryTitle(['Mystery Role'])).toBe('Mystery Role')
    expect(pickSupervisoryTitle(['Mystery Role', 'Supervisor'])).toBe('Supervisor')
  })
})

describe('isFixturePosition', () => {
  it('matches the synthetic perf fixture', () => {
    expect(isFixturePosition('Perf Test Fixture')).toBe(true)
    expect(isFixturePosition('  Perf Test Fixture  ')).toBe(true)
  })

  it('matches no real position', () => {
    for (const p of ALL_POSITIONS) expect(isFixturePosition(p)).toBe(false)
    expect(isFixturePosition(null)).toBe(false)
    expect(isFixturePosition('')).toBe(false)
  })

  it('keeps the fixture out of the offered options', () => {
    for (const p of FIXTURE_POSITIONS) expect(POSITION_OPTIONS).not.toContain(p)
  })
})

// The browser enforces `required` on Position on CREATE only, and a server
// action is its own POST endpoint — so the vocabulary guard above protects the
// UI path while this one protects the wire.
describe('isKnownPosition', () => {
  it('accepts every offered option', () => {
    for (const p of POSITION_OPTIONS) expect(isKnownPosition(p)).toBe(true)
  })

  it('accepts the retired spellings and the fixture', () => {
    expect(isKnownPosition('Asst. Detachment Commander')).toBe(true)
    expect(isKnownPosition('Detachment Head')).toBe(true)
    for (const p of FIXTURE_POSITIONS) expect(isKnownPosition(p)).toBe(true)
  })

  it('rejects anything that would hit the guard fallback', () => {
    expect(isKnownPosition('Janitor')).toBe(false)
    expect(isKnownPosition('security guard')).toBe(false) // exact match only
    expect(isKnownPosition('')).toBe(false)
    expect(isKnownPosition('   ')).toBe(false)
    expect(isKnownPosition(null)).toBe(false)
    expect(isKnownPosition(undefined)).toBe(false)
  })
})

describe('positionSaveError', () => {
  it('passes a normal save', () => {
    expect(positionSaveError({ present: true, submitted: 'Supervisor', stored: 'Security Guard' })).toBeNull()
  })

  it('refuses to blank a stored title', () => {
    // str() maps position="" to null and pickPresent carries it, so without
    // this the row loses the field that decides its employee_type.
    const err = positionSaveError({ present: true, submitted: null, stored: 'Super Admin' })
    expect(err).toContain("can't be cleared")
    expect(err).toContain('Super Admin')
  })

  it('refuses an unrecognised title rather than filing the person as a guard', () => {
    const err = positionSaveError({ present: true, submitted: 'Janitor', stored: 'Administrator' })
    expect(err).toContain('Janitor')
    expect(err).toContain('guard')
  })

  it('lets a record with no stored position stay blank', () => {
    // The edit form renders an empty option for exactly this case; an untouched
    // save must preserve null rather than fabricate 'Security Guard'.
    expect(positionSaveError({ present: true, submitted: null, stored: null })).toBeNull()
    expect(positionSaveError({ present: true, submitted: null, stored: '' })).toBeNull()
  })

  it('lets PreservedOption re-post a non-canonical stored title unchanged', () => {
    // The <select> injects the stored value back as an extra option so an
    // unrelated edit does not silently drop it.
    expect(positionSaveError({ present: true, submitted: 'Legacy Title', stored: 'Legacy Title' })).toBeNull()
    expect(positionSaveError({ present: true, submitted: 'Asst. Detachment Commander', stored: 'Supervisor' })).toBeNull()
  })

  it('ignores a partial save that never rendered the field', () => {
    // Editing just the email on the Personal tab must not be judged on a
    // Position the form never posted.
    expect(positionSaveError({ present: false, submitted: null, stored: 'Super Admin' })).toBeNull()
    expect(positionSaveError({ present: false, submitted: 'Janitor', stored: 'Super Admin' })).toBeNull()
  })

  it('accepts every offered option against every stored value shape', () => {
    for (const p of POSITION_OPTIONS) {
      expect(positionSaveError({ present: true, submitted: p, stored: null })).toBeNull()
      expect(positionSaveError({ present: true, submitted: p, stored: 'Security Guard' })).toBeNull()
    }
  })
})

describe('isSupervisorPosition', () => {
  it('is true for the chain-of-command positions, including the retired spellings', () => {
    for (const p of ['Detachment Commander', 'Assistant Detachment Commander', 'Supervisor', 'Supervisor Reliever', 'Asst. Detachment Commander', 'Detachment Head', '  Supervisor ']) {
      expect(isSupervisorPosition(p)).toBe(true)
    }
  })

  it('is false for guard-level, support, office, unknown and blank positions', () => {
    for (const p of ['Security Guard', 'Reliever', 'Safety Marshal', 'CCTV', 'Security Assistant', 'Janitor', '', null, undefined]) {
      expect(isSupervisorPosition(p)).toBe(false)
    }
  })

  it('agrees with the table: exactly the positions that map to supervisor', () => {
    for (const p of POSITION_OPTIONS) {
      expect(isSupervisorPosition(p)).toBe(employeeTypeFromPosition(p) === 'supervisor')
    }
  })
})
