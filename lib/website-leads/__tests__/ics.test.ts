import { describe, it, expect } from 'vitest'
import { icsEscape, ymdToIcsDate, nextDayIcsDate, icsStamp, foldLine } from '@/lib/ics/rfc5545'
import { buildSurveyIcs } from '../ics'

describe('foldLine', () => {
  it('leaves short lines unchanged', () => {
    expect(foldLine('SUMMARY:short')).toBe('SUMMARY:short')
  })
  it('folds long lines at <=75 octets with CRLF+space continuation', () => {
    const long = 'DESCRIPTION:' + 'x'.repeat(200)
    const folded = foldLine(long)
    expect(folded).toContain('\r\n ')
    for (const seg of folded.split('\r\n ')) expect(Buffer.from(seg, 'utf8').length).toBeLessThanOrEqual(75)
  })
})

describe('ics primitives', () => {
  it('escapes RFC5545 specials', () => {
    expect(icsEscape('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne')
  })
  it('converts ymd and computes the exclusive all-day end (month boundary)', () => {
    expect(ymdToIcsDate('2026-07-01')).toBe('20260701')
    expect(nextDayIcsDate('2026-07-31')).toBe('20260801')
  })
  it('formats an ISO timestamp as a UTC ICS stamp', () => {
    expect(icsStamp('2026-06-21T01:02:03.456Z')).toBe('20260621T010203Z')
  })
})

describe('buildSurveyIcs', () => {
  const ics = buildSurveyIcs({
    uid: 'survey-1@eaglewatch', date: '2026-07-01',
    summary: 'Site survey — Acme, Inc.', description: 'gate B; ask for guard',
    location: 'EDSA cor. Ayala', dtstamp: '2026-06-21T00:00:00.000Z',
  })
  it('is a well-formed all-day VEVENT with CRLF lines', () => {
    expect(ics).toContain('BEGIN:VCALENDAR')
    expect(ics).toContain('BEGIN:VEVENT')
    expect(ics).toContain('UID:survey-1@eaglewatch')
    expect(ics).toContain('DTSTAMP:20260621T000000Z')
    expect(ics).toContain('DTSTART;VALUE=DATE:20260701')
    expect(ics).toContain('DTEND;VALUE=DATE:20260702')
    expect(ics).toContain('SUMMARY:Site survey — Acme\\, Inc.')
    expect(ics).toContain('LOCATION:EDSA cor. Ayala')
    expect(ics).toContain('END:VEVENT')
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true)
    expect(ics.split('\r\n').length).toBeGreaterThan(8)
  })
  it('omits optional lines when absent', () => {
    const min = buildSurveyIcs({ uid: 'u', date: '2026-07-01', summary: 'x', dtstamp: '2026-06-21T00:00:00Z' })
    expect(min).not.toContain('DESCRIPTION:')
    expect(min).not.toContain('LOCATION:')
  })
})
