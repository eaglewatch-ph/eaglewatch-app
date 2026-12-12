import { describe, it, expect } from 'vitest'
import cases from './fixtures/det-backfill-cases.json'
import {
  deriveDetVisitFromFiling, detEditAnchor, detEditWindowError, detVisitAsStored, detVisitSpan,
} from '../det-visit'
import {
  MSG_EDIT_PERIOD_LOCKED, MSG_EDIT_TOO_OLD, MSG_PERIOD_CHECK_FAILED, MSG_VISIT_PERIOD_LOCKED, MSG_VISIT_TOO_OLD,
  checkDmcOpenDetailed, readVisitFields, visitDbErrorMessage,
} from '../visit-fields'
import { readVisitFormValues } from '../visit-form'

describe('detVisitSpan', () => {
  it('maps time_in/time_out onto the visit span (overnight keeps the start date)', () => {
    expect(detVisitSpan({ visit_date: '2026-11-04', end_date: '2026-11-05', time_in: '23:30:00', time_out: '00:30:00' }))
      .toMatchObject({ mins: 60, overnight: true, startIso: '2026-11-04T15:30:00.000Z' })
  })
  it('is null when any part is missing', () => {
    const ok = { visit_date: '2026-11-04', end_date: '2026-11-04', time_in: '10:00:00', time_out: '11:00:00' }
    expect(detVisitSpan(ok)).not.toBeNull()
    for (const k of Object.keys(ok) as (keyof typeof ok)[]) expect(detVisitSpan({ ...ok, [k]: null })).toBeNull()
  })
  it('a 13 h span still returns mins (the 12 h cap lives in validateVisitSpan and the CHECK)', () => {
    expect(detVisitSpan({ visit_date: '2026-11-04', end_date: '2026-11-04', time_in: '06:00:00', time_out: '19:00:00' })?.mins).toBe(780)
  })
  it('detVisitAsStored renames the clock columns', () => {
    expect(detVisitAsStored({ visit_date: 'a', end_date: 'b', time_in: 'c', time_out: 'd' }))
      .toEqual({ visit_date: 'a', end_date: 'b', start_time: 'c', end_time: 'd' })
  })
})

describe('deriveDetVisitFromFiling (twin of det_visit_dates_from_filing)', () => {
  for (const c of cases.cases) {
    it(c.name, () => {
      const r = deriveDetVisitFromFiling({ submittedAt: c.submittedAt, time_in: c.time_in, time_out: c.time_out })
      const e = c.expected as { kind: string; reason?: string; visit_date?: string; end_date?: string }
      if (e.kind === 'dated') expect(r).toEqual({ dated: true, visit_date: e.visit_date, end_date: e.end_date })
      else if (e.kind === 'overnight_proposed') {
        expect(r).toEqual({ dated: false, reason: 'overnight_proposed', proposed: { visit_date: e.visit_date, end_date: e.end_date } })
      } else expect(r).toEqual({ dated: false, reason: e.reason })
    })
  }
  it('an overnight row is never dated', () => {
    for (const c of cases.cases) {
      if (c.time_in && c.time_out && c.time_out < c.time_in) {
        expect(deriveDetVisitFromFiling({ submittedAt: c.submittedAt, time_in: c.time_in, time_out: c.time_out }).dated).toBe(false)
      }
    }
  })
})

describe('detEditAnchor / detEditWindowError', () => {
  it('a dated row is judged by its visit date', () => {
    expect(detEditAnchor({ visit_date: '2026-11-03', submitted_at: '2026-11-10T01:00:00Z' })).toBe('2026-11-03')
  })
  it('an undated row is judged by the Manila date it was filed (UTC/Manila day difference)', () => {
    expect(detEditAnchor({ visit_date: null, submitted_at: '2026-11-09T17:30:00Z' })).toBe('2026-11-10')
  })
  it('exactly 7 days back is allowed, 8 is not', () => {
    expect(detEditWindowError('2026-11-10', '2026-11-17')).toBeNull()
    expect(detEditWindowError('2026-11-09', '2026-11-17')).toBe(MSG_EDIT_TOO_OLD)
  })
})

type Rows = { data: unknown; error: unknown }
const dmcClient = (r: Rows) => ({
  from: () => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'lte', 'gte']) q[m] = () => q
    q.then = (res: (v: Rows) => unknown) => Promise.resolve(r).then(res)
    return q
  },
})

describe('checkDmcOpenDetailed', () => {
  it('open / locked / lookup failures', async () => {
    expect(await checkDmcOpenDetailed(dmcClient({ data: [], error: null }), 'sa', '2026-11-10')).toEqual({ kind: 'ok' })
    expect(await checkDmcOpenDetailed(dmcClient({ data: [{ review_status: 'approved', submitted_at: null }], error: null }), 'sa', '2026-11-10'))
      .toEqual({ kind: 'locked', message: MSG_VISIT_PERIOD_LOCKED })
    expect(await checkDmcOpenDetailed(dmcClient({ data: [{ review_status: 'pending', submitted_at: '2026-11-11T00:00:00Z' }], error: null }), 'sa', '2026-11-10'))
      .toMatchObject({ kind: 'locked' })
    expect(await checkDmcOpenDetailed(dmcClient({ data: [{ review_status: 'pending', submitted_at: null }], error: null }), 'sa', '2026-11-10')).toEqual({ kind: 'ok' })
    expect(await checkDmcOpenDetailed(dmcClient({ data: null, error: { message: 'x' } }), 'sa', '2026-11-10'))
      .toEqual({ kind: 'lookup_failed', message: MSG_PERIOD_CHECK_FAILED })
    expect(await checkDmcOpenDetailed(dmcClient({ data: {}, error: null }), 'sa', '2026-11-10')).toMatchObject({ kind: 'lookup_failed' })
    expect(await checkDmcOpenDetailed(dmcClient({ data: [], error: null }), null, '2026-11-10')).toMatchObject({ kind: 'lookup_failed' })
  })
})

describe('field-name parameters', () => {
  it('readVisitFields reads time_in/time_out into the unchanged keys', () => {
    const fd = new FormData()
    fd.set('visit_fields_v', '1'); fd.set('visit_date', '2026-11-04'); fd.set('end_date', '2026-11-04')
    fd.set('time_in', '10:00'); fd.set('time_out', '11:00'); fd.set('start_time', 'ignored')
    expect(readVisitFields(fd, { start: 'time_in', end: 'time_out' })).toMatchObject({ versioned: true, start_time: '10:00', end_time: '11:00' })
    expect(readVisitFields(fd)).toMatchObject({ start_time: 'ignored', end_time: null })
  })
  it('readVisitFormValues takes the names too', () => {
    const els = { namedItem: (n: string) => ({ value: ({ visit_date: 'd', end_date: 'e', time_in: 'a', time_out: 'b' } as Record<string, string>)[n] ?? '' }) }
    expect(readVisitFormValues(els as unknown as HTMLFormControlsCollection, { start: 'time_in', end: 'time_out' }))
      .toMatchObject({ visit_date: 'd', end_date: 'e', start_time: 'a', end_time: 'b' })
  })
})

describe('visitDbErrorMessage (det messages)', () => {
  it('maps det_visit_span_valid', () => {
    expect(visitDbErrorMessage({ code: '23514', message: 'new row violates check constraint "det_visit_span_valid"' }))
      .toBe('The visit dates and times were refused. Check them and try again.')
  })
  it('edit refusals are matched BEFORE the generic payroll-period / 7-day branches', () => {
    expect(visitDbErrorMessage({ code: '42501', message: 'This inspection is more than 7 days old. Ask an admin to change it.' })).toBe(MSG_EDIT_TOO_OLD)
    expect(visitDbErrorMessage({ code: '42501', message: "This inspection is in a payroll period that's already submitted or approved" })).toBe(MSG_EDIT_PERIOD_LOCKED)
    // the generic ones are unchanged
    expect(visitDbErrorMessage({ code: '42501', message: 'This visit date is more than 7 days ago' })).toBe(MSG_VISIT_TOO_OLD)
    expect(visitDbErrorMessage({ code: '42501', message: 'This visit date is in a payroll period that is locked' })).toBe(MSG_VISIT_PERIOD_LOCKED)
  })
})
