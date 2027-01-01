import { describe, it, expect } from 'vitest'
import { compareNames, linkReason, tenureText, usedInLastWeek } from '../match-compare'

describe('compareNames', () => {
  // Letters outside a-z were dropped, so two different surnames both reduced to "ana" and got a "matches" tick on an identity check.
  it('does not tie names that differ only in non-Latin letters, but still folds accents', () => {
    expect(compareNames('Ana 王', 'Ana 李')).toBe('differs')
    expect(compareNames('Peña, Ana', 'ana pena')).toBe('same')
  })

  // Combining marks outside U+0300-036F (e.g. Devanagari vowel signs) were treated as separators, so different names collapsed to the same tokens.
  it('does not tie names that differ only in a combining mark outside the accent range', () => {
    expect(compareNames('Ana कि', 'Ana कु')).toBe('differs')
  })
})

describe('name rule on separate fields', () => {
  const rec = { first_name: 'Juan Carlos', middle_name: 'Santos', last_name: 'Cruz', suffix: null }
  // Failure caught: a different surname passing, a middle-only difference warning, or the same two given names split across boxes warning.
  it('differs only on the first or last name', () => {
    expect(compareNames({ ...rec, last_name: 'Reyes' }, rec)).toBe('differs')
    expect(compareNames({ ...rec, middle_name: 'Lim' }, rec)).toBe('same-first-last')
    expect(compareNames({ ...rec, middle_name: 'S' }, rec)).toBe('same')
    expect(compareNames({ first_name: 'Juan', middle_name: 'Carlos', last_name: 'Cruz' }, { ...rec, middle_name: null })).toBe('same')
    expect(compareNames('Juan Carlos Cruz', rec)).toBe('same-first-last')
    expect(compareNames({ first_name: '', last_name: '' }, rec)).toBe('unknown')
  })

  // Failure caught: two people whose words are the same but sit in different boxes getting a "matches" tick on an identity check.
  it('does not tie the same words when the surname or first name differs', () => {
    const typed = { first_name: 'Ana', middle_name: 'Cruz', last_name: 'Santos' }
    expect(compareNames(typed, { first_name: 'Ana', middle_name: 'Santos', last_name: 'Cruz' })).toBe('differs')
    expect(compareNames(typed, { first_name: 'Cruz', middle_name: 'Ana', last_name: 'Santos' })).toBe('differs')
  })
})

describe('row reason and tenure', () => {
  // Failure caught: a supervisor's row blaming the name, so the admin looks for the wrong problem.
  it('gives one reason, supervisor or SA first', () => {
    const typed = { first_name: 'Ana', last_name: 'Reyes' }
    const match = { first_name: 'Ana', last_name: 'Cruz', employee_type: 'sa', linked_login_count: 1 }
    expect(linkReason(match, typed, true)).toBe('supervisor_or_sa')
    expect(linkReason({ ...match, employee_type: 'guard' }, typed, true)).toBe('has_login')
    expect(linkReason({ ...match, employee_type: 'guard', linked_login_count: 0 }, typed, true)).toBe('name_differs')
    expect(linkReason(undefined, typed, true)).toBe('code_not_found')
  })

  // Failure caught: a tenure printed for someone with no start date or one that has not started.
  it('never invents a tenure', () => {
    expect(tenureText(null, '2026-12-30')).toBe('No start date on record')
    expect(tenureText('2027-01-05', '2026-12-30')).toBe('Starts Jan 5, 2027')
  })
})

describe('usedInLastWeek', () => {
  // Failure caught: a login used this week shown as idle (or a week-old one as in use) because the day was cut at UTC midnight, not Manila's.
  it.each<[string, string | null, boolean]>([
    ['the first Manila moment six days back', '2027-01-01T16:00:00Z', true],
    ['one second earlier, the seventh day back', '2027-01-01T15:59:59Z', false],
    ['today', '2027-01-08T01:00:00Z', true],
    ['never recorded', null, false],
  ])('%s', (_label, lastSeenAt, used) => {
    expect(usedInLastWeek(lastSeenAt, '2027-01-08')).toBe(used)
  })
})
