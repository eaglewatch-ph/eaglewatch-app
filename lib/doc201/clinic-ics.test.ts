import { describe, it, expect } from 'vitest'
import { buildClinicIcs, withGuardCohorts } from './clinic-ics'

// guards = distinct guards by earliest due date (the planner's cohort); count/perType = documents falling due that month.
const cohorts = [
  { month: '2026-08', guards: 301, count: 364, perType: { medical_cert: 226, chest_xray: 138 } },
  { month: '2026-09', guards: 0, count: 0, perType: {} },
  { month: '2026-10', guards: 120, count: 120, perType: { chest_xray: 120 } },
]

const DTSTAMP = '2026-08-06T00:00:00.000Z'

describe('buildClinicIcs', () => {
  it('emits a well-formed calendar', () => {
    const ics = buildClinicIcs(cohorts, DTSTAMP)
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true)
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true)
    expect(ics).toContain('VERSION:2.0')
  })

  it('emits one all-day event per month WITH dues, on the 1st', () => {
    const ics = buildClinicIcs(cohorts, DTSTAMP)
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2)   // Sep has zero dues
    expect(ics).toContain('DTSTART;VALUE=DATE:20260801')
    expect(ics).toContain('DTEND;VALUE=DATE:20260802')
    expect(ics).toContain('DTSTART;VALUE=DATE:20261001')
    expect(ics).not.toContain('20260901')
  })

  it('headlines DISTINCT GUARDS (the planner\'s unit) and details the per-document split as documents', () => {
    const ics = buildClinicIcs(cohorts, DTSTAMP)
    const unfolded = ics.replace(/\r\n[ \t]/g, '')
    expect(unfolded).toContain('SUMMARY:APE/Chest PA clinic month — 301 guards due')
    expect(unfolded).not.toContain('364 guards')
    expect(unfolded).toContain('Documents due: APE 226\\, Chest PA 138.')
    expect(unfolded).toContain('One visit per guard')
  })

  it('emits no event for a month whose due documents all belong to guards counted earlier', () => {
    const ics = buildClinicIcs([{ month: '2026-11', guards: 0, count: 5, perType: { chest_xray: 5 } }], DTSTAMP)
    expect(ics).not.toContain('BEGIN:VEVENT')
  })

  it('withGuardCohorts joins the document cohorts to the guard cohorts by month (missing month = 0 guards)', () => {
    const joined = withGuardCohorts(
      [{ month: '2026-08', count: 364, perType: { medical_cert: 226, chest_xray: 138 } }, { month: '2026-09', count: 5, perType: { chest_xray: 5 } }],
      [{ month: '2026-08', count: 301 }],
    )
    expect(joined.map((c) => [c.month, c.guards, c.count])).toEqual([['2026-08', 301, 364], ['2026-09', 0, 5]])
    expect(buildClinicIcs(joined, DTSTAMP).match(/BEGIN:VEVENT/g)).toHaveLength(1)
  })

  it('stamps DTSTAMP in UTC basic format', () => {
    expect(buildClinicIcs(cohorts, DTSTAMP)).toContain('DTSTAMP:20260806T000000Z')
  })

  it('gives every event a stable, unique UID', () => {
    const ics = buildClinicIcs(cohorts, DTSTAMP)
    expect(ics).toContain('UID:clinic-month-2026-08@eaglewatch')
    expect(ics).toContain('UID:clinic-month-2026-10@eaglewatch')
  })

  it('returns a calendar with no events when nothing is due', () => {
    const ics = buildClinicIcs([{ month: '2026-08', guards: 0, count: 0, perType: {} }], DTSTAMP)
    expect(ics).not.toContain('BEGIN:VEVENT')
    expect(ics).toContain('END:VCALENDAR')
  })

  it('folds a long DESCRIPTION rather than emitting an over-length line', () => {
    const ics = buildClinicIcs(cohorts, DTSTAMP)
    for (const line of ics.split('\r\n')) {
      expect(Buffer.from(line, 'utf8').length).toBeLessThanOrEqual(75)
    }
  })

  // A downloaded event outlives the page it came from, so the cohort count has
  // to carry which import it was derived from.
  it('appends the freshness basis to every event DESCRIPTION', () => {
    const basis = 'Basis: APE and Chest PA as of the Aug 5, 2026 import.'
    const ics = buildClinicIcs(cohorts, DTSTAMP, basis)
    // Unfold before asserting — the basis is long enough to be split across
    // continuation lines, which is exactly what folding is for.
    const unfolded = ics.replace(/\r\n[ \t]/g, '')
    expect(unfolded.match(/Basis: APE and Chest PA as of the Aug 5\\, 2026 import\./g)).toHaveLength(2)
    for (const line of ics.split('\r\n')) {
      expect(Buffer.from(line, 'utf8').length).toBeLessThanOrEqual(75)
    }
  })

  it('omits the basis section entirely when none is supplied', () => {
    expect(buildClinicIcs(cohorts, DTSTAMP)).not.toContain('Basis:')
    expect(buildClinicIcs(cohorts, DTSTAMP, null)).not.toContain('Basis:')
  })
})
