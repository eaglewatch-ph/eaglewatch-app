import { describe, it, expect } from 'vitest'
import { filedDaysAfterIncident, isFiledLate, captureFiledAtIso, parseFiledAt, lateFilingMarker, nextDayIncidentSuggestion } from './late-filing'

describe('filedDaysAfterIncident', () => {
  it('same Manila day = 0, next day = 1, two days = 2', () => {
    expect(filedDaysAfterIncident('2026-11-10T02:00:00Z', '2026-11-10T09:00:00Z')).toBe(0)
    expect(filedDaysAfterIncident('2026-11-10T02:00:00Z', '2026-11-11T09:00:00Z')).toBe(1)
    expect(filedDaysAfterIncident('2026-11-10T02:00:00Z', '2026-11-12T09:00:00Z')).toBe(2)
  })
  it('counts Manila midnight, not UTC midnight (16:00Z is 00:00 the next day in Manila)', () => {
    // incident 23:30 Manila on the 10th; filed 00:10 Manila on the 11th = next Manila day, only ~40 minutes later
    expect(filedDaysAfterIncident('2026-11-10T15:30:00Z', '2026-11-10T16:10:00Z')).toBe(1)
    // 15:59:59Z is still the 10th in Manila; 16:00:00Z is the 11th
    expect(filedDaysAfterIncident('2026-11-10T00:00:00Z', '2026-11-10T15:59:59Z')).toBe(0)
    expect(filedDaysAfterIncident('2026-11-10T00:00:00Z', '2026-11-10T16:00:00Z')).toBe(1)
  })
  it('missing or invalid input gives null', () => {
    expect(filedDaysAfterIncident(null, '2026-11-10T02:00:00Z')).toBeNull()
    expect(filedDaysAfterIncident('2026-11-10T02:00:00Z', undefined)).toBeNull()
    expect(filedDaysAfterIncident('not a date', '2026-11-10T02:00:00Z')).toBeNull()
    expect(filedDaysAfterIncident('2026-11-10T02:00:00Z', '')).toBeNull()
  })
  it('an offline replay: filed_at on day 0, created_at on day 3 ⇒ judged on filed_at (callers coalesce filed_at ?? created_at)', () => {
    const incident = '2026-11-10T02:00:00Z'
    const filedAt = '2026-11-10T05:00:00Z'
    const createdAt = '2026-11-13T05:00:00Z'
    const preChange = null as string | null
    expect(isFiledLate(filedDaysAfterIncident(incident, filedAt ?? createdAt))).toBe(false)
    expect(isFiledLate(filedDaysAfterIncident(incident, preChange ?? createdAt))).toBe(true) // a pre-change row has only created_at
  })
})

describe('isFiledLate', () => {
  it('only more than one day after is late; null is never late', () => {
    expect(isFiledLate(0)).toBe(false)
    expect(isFiledLate(1)).toBe(false)
    expect(isFiledLate(2)).toBe(true)
    expect(isFiledLate(null)).toBe(false)
    expect(isFiledLate(-1)).toBe(false)
  })
})

describe('captureFiledAtIso', () => {
  it('applies the confirmed offset when known, none otherwise', () => {
    expect(captureFiledAtIso(Date.UTC(2026, 10, 13, 1, 0, 0), null)).toBe('2026-11-13T01:00:00.000Z')
    expect(captureFiledAtIso(Date.UTC(2026, 10, 13, 1, 0, 0), 60_000)).toBe('2026-11-13T01:01:00.000Z')
  })
})

describe('parseFiledAt', () => {
  it('accepts ISO instants that name their zone and normalises them', () => {
    expect(parseFiledAt('2026-11-13T01:00:00.000Z')).toBe('2026-11-13T01:00:00.000Z')
    expect(parseFiledAt('2026-11-13T09:00:00+08:00')).toBe('2026-11-13T01:00:00.000Z')
  })
  it('rejects garbage, zone-less values, impossible dates and non-strings', () => {
    for (const bad of ['', 'yesterday', '2026-11-13T09:00', '2026-13-45T09:00:00Z', '2026-02-30T09:00:00Z', null, undefined, 42, {}]) {
      expect(parseFiledAt(bad)).toBeNull()
    }
  })
})

describe('lateFilingMarker', () => {
  // Incident 2026-11-10 20:00 Manila (12:00Z).
  const incident = '2026-11-10T12:00:00Z'

  it('on time by filed_at and received the same day: no marker', () => {
    expect(lateFilingMarker(incident, '2026-11-10T14:00:00Z', '2026-11-10T14:00:05Z')).toBeNull()
  })

  it('filed late by filed_at: late, with the received gap', () => {
    expect(lateFilingMarker(incident, '2026-11-13T02:00:00Z', '2026-11-14T02:00:00Z'))
      .toEqual({ kind: 'late', filedDays: 3, receivedDays: 4, usedServerTime: false })
  })

  it('offline replay: filed on time, received 3 days later: synced-late, never silent', () => {
    expect(lateFilingMarker(incident, '2026-11-10T14:00:00Z', '2026-11-13T05:00:00Z'))
      .toEqual({ kind: 'synced-late', filedDays: 0, receivedDays: 3 })
  })

  it('a backdated filed_at cannot hide a late receipt', () => {
    // The client claims the incident minute; the server got it 5 days later.
    expect(lateFilingMarker(incident, incident, '2026-11-15T03:00:00Z')?.kind).toBe('synced-late')
  })

  it('received the next Manila day is still on time: no marker', () => {
    expect(lateFilingMarker(incident, '2026-11-10T14:00:00Z', '2026-11-11T15:00:00Z')).toBeNull()
  })

  it('pre-column rows (no filed_at) are judged on created_at and say so', () => {
    expect(lateFilingMarker(incident, null, '2026-11-13T02:00:00Z'))
      .toEqual({ kind: 'late', filedDays: 3, receivedDays: 3, usedServerTime: true })
    expect(lateFilingMarker(incident, null, '2026-11-11T02:00:00Z')).toBeNull()
  })

  it('missing or invalid instants: no marker', () => {
    expect(lateFilingMarker(null, '2026-11-13T02:00:00Z', '2026-11-13T02:00:00Z')).toBeNull()
    expect(lateFilingMarker(incident, 'not-a-date', null)).toBeNull()
  })
})

describe('nextDayIncidentSuggestion', () => {
  // Typed 2026-11-10 02:00 Manila = 2026-11-09T18:00Z.
  const typed = '2026-11-10T02:00'
  const filedAfter = (hours: number, minutes: number) =>
    new Date(Date.UTC(2026, 10, 9, 18) + (hours * 60 + minutes) * 60_000).toISOString()

  it('asks only from 23 h 50 min to 25 h 30 min after the typed time', () => {
    // failure caught: ordinary reports (same night, or genuinely days late) being questioned, or the slip being missed
    expect(nextDayIncidentSuggestion(typed, filedAfter(23, 49))).toBeNull()
    expect(nextDayIncidentSuggestion(typed, filedAfter(23, 50))).toBe('2026-11-11T02:00')
    expect(nextDayIncidentSuggestion(typed, filedAfter(25, 30))).toBe('2026-11-11T02:00')
    expect(nextDayIncidentSuggestion(typed, filedAfter(25, 31))).toBeNull()
    expect(nextDayIncidentSuggestion(typed, filedAfter(1, 0))).toBeNull()
    expect(nextDayIncidentSuggestion(typed, filedAfter(48, 0))).toBeNull()
  })

  it('moves to the next PHT day across a month end, keeping the clock time', () => {
    // failure caught: an impossible date such as 2026-11-31, or the day shifted in UTC (00:30 PHT is the previous UTC day)
    expect(nextDayIncidentSuggestion('2026-11-30T00:30', '2026-11-30T17:00:00Z')).toBe('2026-12-01T00:30')
  })

  it('blank, time-less or invalid input gives null', () => {
    // failure caught: a question showing "Invalid Date", or a throw inside the submit handler
    const filed = filedAfter(24, 0)
    expect(nextDayIncidentSuggestion('', filed)).toBeNull()
    expect(nextDayIncidentSuggestion('2026-11-10', filed)).toBeNull()
    expect(nextDayIncidentSuggestion('not a date', filed)).toBeNull()
    expect(nextDayIncidentSuggestion(typed, '')).toBeNull()
    expect(nextDayIncidentSuggestion(typed, 'not a date')).toBeNull()
  })
})
