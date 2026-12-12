import { describe, it, expect } from 'vitest'
import {
  readSurvey, isSurveyScheduled, markSurveyScheduled, clearSurvey,
  daysBetweenDateStrings, selectSurveysDue,
} from '../survey'

describe('survey meta helpers', () => {
  const s = { date: '2026-07-01', note: 'gate B', at: '2026-06-21T00:00:00Z', by: 'u1' }

  it('reads valid/missing/malformed', () => {
    expect(readSurvey({ survey: s })).toEqual(s)
    expect(readSurvey({})).toBeNull()
    expect(readSurvey({ survey: { note: 'x' } })).toBeNull()
    expect(isSurveyScheduled({ survey: s })).toBe(true)
  })

  it('markSurveyScheduled sets survey, clears any prior reminder stamp, preserves keys', () => {
    const out = markSurveyScheduled({ status_history: [], survey_reminded_for: '2026-06-01' }, s)
    expect(out.survey).toEqual(s)
    expect(out.survey_reminded_for).toBeUndefined()
    expect(out.status_history).toEqual([])
  })

  it('clearSurvey removes survey + reminder stamp', () => {
    const out = clearSurvey({ survey: s, survey_reminded_for: '2026-07-01', keep: 1 })
    expect(out.survey).toBeUndefined()
    expect(out.survey_reminded_for).toBeUndefined()
    expect(out.keep).toBe(1)
  })

  it('daysBetweenDateStrings is DST-safe and signed', () => {
    expect(daysBetweenDateStrings('2026-07-01', '2026-07-01')).toBe(0)
    expect(daysBetweenDateStrings('2026-07-01', '2026-07-02')).toBe(1)
    expect(daysBetweenDateStrings('2026-07-02', '2026-07-01')).toBe(-1)
    expect(daysBetweenDateStrings('2026-07-31', '2026-08-01')).toBe(1)
  })
})

describe('selectSurveysDue', () => {
  const today = '2026-07-01'
  const mk = (id: string, date: string, remindedFor?: string) => ({
    id, meta: { survey: { date, note: null, at: '', by: null }, ...(remindedFor ? { survey_reminded_for: remindedFor } : {}) },
  })

  it('includes surveys within [today, today+leadDays], excludes past and beyond, sorted soonest-first', () => {
    const rows = [mk('today', '2026-07-01'), mk('tom', '2026-07-02'), mk('past', '2026-06-30'), mk('far', '2026-07-03')]
    const due = selectSurveysDue(rows, { today, leadDays: 1 })
    expect(due.map((d) => d.id)).toEqual(['today', 'tom'])
    expect(due[0].daysUntil).toBe(0)
  })

  it('skips a survey already reminded for that exact date but re-arms on reschedule', () => {
    expect(selectSurveysDue([mk('x', '2026-07-01', '2026-07-01')], { today, leadDays: 1 })).toEqual([])
    expect(selectSurveysDue([mk('x', '2026-07-01', '2026-06-15')], { today, leadDays: 1 }).map((d) => d.id)).toEqual(['x'])
  })

  it('ignores rows without a scheduled survey', () => {
    expect(selectSurveysDue([{ id: 'n', meta: {} }], { today, leadDays: 1 })).toEqual([])
  })
})
