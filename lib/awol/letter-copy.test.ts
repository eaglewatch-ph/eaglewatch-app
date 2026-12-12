// lib/awol/letter-copy.test.ts
// Assertions grounded on the official AWOLNOTICE 07-06-26 examples so the
// generated wording stays byte-identical to what the office actually mails.
import { describe, it, expect } from 'vitest'
import {
  reasonMiddleClause,
  bodySentence,
  priorLetterLines,
  reportSentence,
  ordinalShort,
  PRIOR_LETTERS_LEAD,
} from './letter-copy'

describe('reasonMiddleClause', () => {
  it('plain → "after which"', () => {
    expect(reasonMiddleClause('plain')).toBe('after which')
  })
  it('sick leave', () => {
    expect(reasonMiddleClause('sick_leave')).toBe('after your sick leave,')
  })
  it('emergency leave', () => {
    expect(reasonMiddleClause('emergency_leave')).toBe('after your emergency leave,')
  })
  it('reason_clause override wins and is trimmed', () => {
    expect(reasonMiddleClause('plain', '  after your suspension ')).toBe('after your suspension')
    expect(reasonMiddleClause('sick_leave', 'after your vacation leave,')).toBe('after your vacation leave,')
  })
  it('blank reason_clause falls back to the reason', () => {
    expect(reasonMiddleClause('sick_leave', '   ')).toBe('after your sick leave,')
  })
})

describe('bodySentence', () => {
  it('matches the plain official example (Guya, Puvomi F.)', () => {
    expect(
      bodySentence({ lastDutyDate: 'June 16, 2026', detachmentName: 'Accenture Cybergate Two', reason: 'plain' }),
    ).toBe(
      'You rendered your last duty on June 16, 2026 at Accenture Cybergate Two after which you no longer showed up in this office nor filed any vacation leave or resignation.',
    )
  })
  it('matches the emergency-leave example (Noyale, Gurano S.)', () => {
    expect(
      bodySentence({ lastDutyDate: 'May 28, 2026', detachmentName: "Mcdonald`s Store 143.", reason: 'emergency_leave' }),
    ).toBe(
      "You rendered your last duty on May 28, 2026 at Mcdonald`s Store 143. after your emergency leave, you no longer showed up in this office nor filed any vacation leave or resignation.",
    )
  })
  it('trims stray trailing spaces in detachment names', () => {
    const s = bodySentence({ lastDutyDate: 'June 22, 2026', detachmentName: 'Ingrid Operation  ', reason: 'plain' })
    expect(s).toContain('at Ingrid Operation after which')
  })
})

describe('priorLetterLines', () => {
  it('2nd notice lists only the 1st letter', () => {
    expect(priorLetterLines([{ sequence: 1, date: 'July 1, 2026' }])).toEqual(['1st Letter : July 1, 2026'])
  })
  it('4th notice lists 1st/2nd/3rd, sorted by sequence', () => {
    expect(
      priorLetterLines([
        { sequence: 3, date: 'July 1, 2026' },
        { sequence: 1, date: 'June 16, 2026' },
        { sequence: 2, date: 'June 23, 2026' },
      ]),
    ).toEqual(['1st Letter : June 16, 2026', '2nd Letter : June 23, 2026', '3rd Letter : July 1, 2026'])
  })
  it('drops entries with no date and labels by real sequence, not index', () => {
    expect(
      priorLetterLines([
        { sequence: 1, date: '' },
        { sequence: 2, date: 'June 23, 2026' },
      ]),
    ).toEqual(['2nd Letter : June 23, 2026'])
  })
})

describe('reportSentence', () => {
  it('includes the AO control number when present', () => {
    expect(reportSentence('Accenture Cybergate Two', '23-09-29-14')).toBe(
      'You are hereby instructed to report to this office as soon as possible for your assignment in Accenture Cybergate Two and claim your assignment order control number: 23-09-29-14',
    )
  })
  it('drops the AO tail when the control number is missing', () => {
    expect(reportSentence('Store 154', null)).toBe(
      'You are hereby instructed to report to this office as soon as possible for your assignment in Store 154',
    )
    expect(reportSentence('Store 154', '   ')).toBe(
      'You are hereby instructed to report to this office as soon as possible for your assignment in Store 154',
    )
  })
})

describe('ordinalShort', () => {
  it('maps 1–4 and falls back past 4', () => {
    expect([1, 2, 3, 4].map(ordinalShort)).toEqual(['1st', '2nd', '3rd', '4th'])
    expect(ordinalShort(5)).toBe('5th')
  })
})

describe('PRIOR_LETTERS_LEAD', () => {
  it('matches the official lead-in', () => {
    expect(PRIOR_LETTERS_LEAD).toBe('The Eaglewatch Office had already sent the following:')
  })
})
