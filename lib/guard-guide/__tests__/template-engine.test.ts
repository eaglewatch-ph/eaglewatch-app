import { describe, expect, it } from 'vitest'
import {
  emptyFields,
  fieldInputKind,
  initialValues,
  parseTemplate,
  renderFilled,
  resolveRecipient,
  type GuardProfile,
} from '../template-engine'
import { CONTACTS } from '../contacts'

const NOW = new Date('2026-11-06T07:05:00+08:00')

describe('cleanLabel (through parseTemplate)', () => {
  it('uses the text after a plain " - " as the label', () => {
    const p = parseTemplate("1) Texted 5 W's at least 2 hrs before duty - Time texted Supervisor:")
    expect(p.fields.map((f) => f.label)).toEqual(['Time texted Supervisor'])
  })

  it('still accepts the long dash', () => {
    const p = parseTemplate("1) Texted 5 W's — Time texted Supervisor:")
    expect(p.fields.map((f) => f.label)).toEqual(['Time texted Supervisor'])
  })

  it('leaves a label without a separator alone', () => {
    expect(parseTemplate('Total Regular:').fields[0].label).toBe('Total Regular')
  })
})

describe('autofill', () => {
  it('fills "Supervisor / SIC" with the reader full name', () => {
    const p = parseTemplate('Supervisor / SIC:')
    const profile: GuardProfile = { fullName: 'Test Guard One' }
    const values = initialValues(p, profile, NOW)
    expect(values[p.fields[0].id]).toBe('Test Guard One')
    expect(p.fields[0].autofill).toBe('fullName')
  })
})

describe('autofill of a choice (prefix)', () => {
  const profile = { fullName: 'Test Guard One', surname: 'One', prefix: 'LG' as const }
  const now = new Date(Date.UTC(2026, 10, 5, 23, 5))

  it('pre-selects the prefix only beside an autofilled name', () => {
    const p = parseTemplate('[Prefix: SG|LG] [Surname] arrived')
    expect(p.fields[0].autofill).toBe('prefix')
    expect(initialValues(p, profile, now)[p.fields[0].id]).toBe('LG')
    expect(renderFilled(p, initialValues(p, profile, now))).toBe('LG One arrived')
    const other = parseTemplate('[Prefix: SG|LG] [Surname, First name]')
    expect(other.fields[0].autofill).toBeUndefined()
  })

  it('leaves the choice empty when the profile has no prefix or the prefix is not an option', () => {
    const p = parseTemplate('[Prefix: SG|LG] [Surname] arrived')
    expect(initialValues(p, { surname: 'One' }, now)[p.fields[0].id]).toBe('')
    const odd = parseTemplate('[Prefix: Mr|Ms] [Surname] arrived')
    expect(initialValues(odd, profile, now)[odd.fields[0].id]).toBe('')
  })
})

describe('fieldInputKind', () => {
  it.each(['Why', 'What', 'Reason', 'Other Details', 'How you are today', 'Violation Observed', 'Supervisor Recommendation'])(
    '%s is a multi-line box',
    (label) => expect(fieldInputKind(label)).toBe('textarea'),
  )
  it.each(['Time', 'Total Regular', 'Total Reliever', 'No. of Guards', 'Contact No.'])(
    '%s gets the number keypad',
    (label) => expect(fieldInputKind(label)).toBe('numeric'),
  )
  it.each([
    'Guard Name',
    'Time texted Supervisor',
    'Time Recalled by Supervisor',
    'Time In',
    'Time Out',
    'Time Extended',
    'Time of Duty',
    'Start Time',
    'Total Time Needed',
    'Total Cost',
    'No. of Hours Duty',
    'Clinic Contact No.',
  ])('keeps the letter keyboard for "%s" (H, date, "34 min", "To follow", decimals)', (label) =>
    expect(fieldInputKind(label)).toBe('text'),
  )
})

describe('renderFilled: a typed H after an H-suffixed token', () => {
  const p = parseTemplate('SG [Surname] arrived at [Time]H')
  const [surname, time] = p.fields
  it('does not double the H', () => {
    expect(renderFilled(p, { [surname.id]: 'Cruz', [time.id]: '0700H' })).toBe('SG Cruz arrived at 0700H')
    expect(renderFilled(p, { [surname.id]: 'Cruz', [time.id]: '0700 h' })).toBe('SG Cruz arrived at 0700H')
  })
  it('leaves a plain value alone', () => {
    expect(renderFilled(p, { [surname.id]: 'Cruz', [time.id]: '0700' })).toBe('SG Cruz arrived at 0700H')
  })
  it('does not strip a trailing h from other words', () => {
    expect(renderFilled(p, { [surname.id]: 'Hugh', [time.id]: '0700' })).toBe('SG Hugh arrived at 0700H')
  })
  it('counts an unfilled token as empty', () => {
    expect(emptyFields(p, {})).toHaveLength(2)
  })
})

describe('resolveRecipient with a saved directory', () => {
  it('uses the directory entry\'s phone, not the bundled one (a reader must show the number it was saved with)', () => {
    const real = CONTACTS.find((c) => c.group === 'department')!
    const saved = { ...real, phones: [{ display: '0900 111 2222', e164: '+639001112222' }] }
    expect(resolveRecipient(real.id, {}, [saved]).phone?.e164).toBe('+639001112222')
    expect(resolveRecipient(real.id, {}, CONTACTS).phone?.e164).toBe(real.phones[0].e164)
    expect(resolveRecipient(real.id, {}).phone).toBeUndefined() // no directory given: nothing is looked up in a bundled one
  })
})
