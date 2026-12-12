import { describe, expect, it } from 'vitest'
import { incidentPht } from '../incident-time'

const FILED = '2026-11-04T01:00:00Z' // 09:00 PHT on 11-04

describe('incidentPht', () => {
  it('reads the PHT day and 12-hour time of the stored instant (23:30 PHT)', () => {
    const r = incidentPht('2026-11-03T15:30:00Z', null, FILED)
    expect(r).toMatchObject({ day: '2026-11-03', time: '11:30 PM', whenProse: null, suspect: false })
  })

  it('rolls to the next PHT day just after midnight (00:15 PHT)', () => {
    const r = incidentPht('2026-11-03T16:15:00Z', null, '2026-11-05T01:00:00Z')
    expect(r).toMatchObject({ day: '2026-11-04', time: '12:15 AM' })
  })

  it('takes the time from a datetime-local when_text and leaves no prose', () => {
    const r = incidentPht('2026-11-03T04:00:00Z', '2026-11-03T20:15', FILED)
    expect(r).toMatchObject({ day: '2026-11-03', time: '8:15 PM', whenProse: null })
  })

  it('keeps free-text when_text as prose and takes the time from the instant', () => {
    const r = incidentPht('2026-11-03T12:15:00Z', '  sa likod  ', FILED)
    expect(r).toMatchObject({ day: '2026-11-03', time: '8:15 PM', whenProse: 'sa likod' })
  })

  it('treats a blank when_text as no prose', () => {
    expect(incidentPht('2026-11-03T12:15:00Z', '   ', FILED).whenProse).toBeNull()
  })

  it('renders noon and 12 PM-1 PM correctly', () => {
    expect(incidentPht('2026-11-03T04:00:00Z', null, FILED).time).toBe('12:00 PM')
    expect(incidentPht('2026-11-03T05:05:00Z', null, FILED).time).toBe('1:05 PM')
  })

  it('has no time for a date-only incident', () => {
    const r = incidentPht('2026-11-03', null, FILED)
    expect(r).toMatchObject({ day: '2026-11-03', time: null })
  })

  it('flags an incident on a later PHT day than the filing day as suspect (D19)', () => {
    // filed 2026-11-03 21:00 PHT; incident 2026-11-04 08:00 PHT
    const r = incidentPht('2026-11-04T00:00:00Z', null, '2026-11-03T13:00:00Z')
    expect(r.suspect).toBe(true)
  })

  it('does not flag a later time on the same PHT day (D19)', () => {
    // filed 10:00 PHT; incident 10:40 PHT same day
    const r = incidentPht('2026-11-03T02:40:00Z', null, '2026-11-03T02:00:00Z')
    expect(r.suspect).toBe(false)
  })

  it('compares PHT days, not UTC days (filing 23:30 PHT, incident 00:15 PHT next day)', () => {
    const r = incidentPht('2026-11-03T16:15:00Z', null, '2026-11-03T15:30:00Z')
    expect(r.suspect).toBe(true)
  })

  it('does not flag an earlier incident', () => {
    expect(incidentPht('2026-10-01T02:00:00Z', null, FILED).suspect).toBe(false)
  })
})
