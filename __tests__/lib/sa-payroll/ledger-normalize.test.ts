import { describe, it, expect, vi } from 'vitest'
import {
  normalizeSoundoffRows,
  normalizeActivityRows,
  normalizeCoverupRows,
  clientToBucket,
} from '@/lib/sa-payroll/ledger-loader'

describe('normalizeSoundoffRows', () => {
  it('maps raw rows to SoundoffInput with null-safe shift', () => {
    expect(normalizeSoundoffRows([
      { submitted_at: '2026-06-16T22:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' },
      { submitted_at: '2026-06-17T10:00:00Z', type: 'end', status: 'on_duty', shift: undefined },
    ])).toEqual([
      { submittedAt: '2026-06-16T22:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' },
      { submittedAt: '2026-06-17T10:00:00Z', type: 'end', status: 'on_duty', shift: null },
    ])
  })
})

const DETV = { visit_date: '2026-06-17', end_date: '2026-06-17', time_in: '13:00:00', time_out: '13:25:00' }

describe('normalizeActivityRows', () => {
  it('SP inspection becomes a [submitted_at − time_spent, submitted_at] span with real minutes', () => {
    const out = normalizeActivityRows({
      sp: [{ submitted_at: '2026-06-17T04:30:00.000Z', time_spent_mins: 20, detachments: { clients: { name: "McDonald's PH" } } }],
      det: [], other: [], incidents: [],
    })
    expect(out).toEqual([{
      kind: 'inspection_sp', bucket: 'mcdo',
      startAt: '2026-06-17T04:10:00.000Z', endAt: '2026-06-17T04:30:00.000Z',
    }])
  })
  it('SP inspection missing time_spent_mins defaults to 60', () => {
    const [a] = normalizeActivityRows({
      sp: [{ submitted_at: '2026-06-17T04:30:00.000Z', time_spent_mins: null, detachments: { clients: { name: 'Planet Sports' } } }],
      det: [], other: [], incidents: [],
    })
    expect(a.bucket).toBe('operation')
    expect(a.startAt).toBe('2026-06-17T03:30:00.000Z')
  })
  it('DET inspection is the typed visit span (PHT -> UTC), credited from visit_date + time_in', () => {
    const out = normalizeActivityRows({
      sp: [], other: [], incidents: [],
      det: [{ ...DETV, detachments: { clients: { name: "McDonald's PH" } } }],
    })
    expect(out).toEqual([{ kind: 'inspection_det', bucket: 'mcdo', startAt: '2026-06-17T05:00:00.000Z', endAt: '2026-06-17T05:25:00.000Z' }])
  })
  it('an UNDATED det row (even with time_in/out and time_spent_mins) earns nothing', () => {
    const out = normalizeActivityRows({
      sp: [], other: [], incidents: [],
      det: [{ visit_date: null, end_date: null, time_in: '13:00:00', time_out: '13:25:00', time_spent_mins: 25, detachments: { clients: { name: "McDonald's PH" } } }],
    })
    expect(out).toEqual([])
  })
  it('other activity converts PHT wall time (incl. overnight end_date) to UTC ISO', () => {
    const out = normalizeActivityRows({
      sp: [], det: [], incidents: [],
      other: [{ activity_date: '2026-06-17', end_date: '2026-06-18', time_in: '22:00', time_out: '02:00', detachment_id: null, detachments: null }],
    })
    expect(out).toEqual([{
      kind: 'other_activity', bucket: 'admin',
      startAt: '2026-06-17T14:00:00.000Z', endAt: '2026-06-17T18:00:00.000Z',
    }])
  })
  it('incident is a point event bucketed by detachment', () => {
    const out = normalizeActivityRows({
      sp: [], det: [], other: [],
      incidents: [{ incident_date: '2026-06-17T06:00:00Z', detachment_id: 'd1', detachments: { clients: { name: 'Planet Sports' } } }],
    })
    expect(out).toEqual([{ kind: 'incident', bucket: 'operation', startAt: '2026-06-17T06:00:00Z', endAt: null }])
  })
})

describe('normalizeCoverupRows', () => {
  const base = {
    id: 'dtr1', work_date: '2026-06-17', time_in: '2026-06-16T22:00:00Z', time_out: '2026-06-17T10:00:00Z',
    hours_worked: 12, shift: 'NS', status: 'present',
    detachments: { name: 'McDo Bamban', clients: { name: "McDonald's PH" } },
  }
  it('maps a rendered guard duty row with a client-specific deep link', () => {
    const [c] = normalizeCoverupRows([base])
    expect(c.dtrEntryId).toBe('dtr1')
    expect(c.hoursWorked).toBe(12)
    expect(c.deepLink).toContain('/dashboard/reports/securityassistant/mcdonalds/dtr')
    expect(c.deepLink).toContain('periodStart=2026-06-17')
  })
  it('skips absent/day_off/leave placeholder rows and rows with no time and no hours', () => {
    expect(normalizeCoverupRows([
      { ...base, status: 'absent' },
      { ...base, status: 'day_off' },
      { ...base, status: 'leave' },
      { ...base, time_in: null, time_out: null, hours_worked: 0 },
    ])).toEqual([])
  })
})

describe('clientToBucket', () => {
  it('is unchanged: mcdo / operation / admin', () => {
    expect(clientToBucket("McDonald's PH", true)).toBe('mcdo')
    expect(clientToBucket('Planet Sports', true)).toBe('operation')
    expect(clientToBucket(null, false)).toBe('admin')
  })
})

describe('time_spent_mins on point events (PR 3: own minutes win over the credit)', () => {
  it('DET inspection span comes from time_in/time_out, NOT from time_spent_mins (which may disagree)', () => {
    const acts = normalizeActivityRows({
      sp: [], other: [], incidents: [],
      det: [{ visit_date: '2026-07-02', end_date: '2026-07-02', time_in: '10:00:00', time_out: '10:25:00', time_spent_mins: 999, detachments: { clients: { name: 'McDonald’s' } } }],
    })
    expect(acts).toHaveLength(1)
    expect(acts[0].endAt).toBe('2026-07-02T02:25:00.000Z')
  })
  it('a DET row whose span will not parse is skipped with a console.error, never credited', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const acts = normalizeActivityRows({
      sp: [], other: [], incidents: [],
      det: [{ id: 'x', visit_date: '2026-07-02', end_date: '2026-07-02', time_in: '11:00:00', time_out: '10:00:00', detachments: null }],
    })
    expect(acts).toEqual([])
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
  it('critical incident with time_spent_mins becomes a real interval', () => {
    const acts = normalizeActivityRows({
      sp: [], det: [], other: [],
      incidents: [{ incident_date: '2026-07-02T03:00:00Z', time_spent_mins: 90, detachment_id: null, detachments: null }],
    })
    expect(acts[0].endAt).toBe('2026-07-02T04:30:00.000Z')
  })
  it('zero / negative / garbage time_spent_mins falls back to the credit (endAt null)', () => {
    for (const bad of [0, -5, 'abc'] as unknown[]) {
      const acts = normalizeActivityRows({
        sp: [], det: [], other: [],
        incidents: [{ incident_date: '2026-07-02T03:00:00Z', time_spent_mins: bad, detachment_id: null, detachments: null }],
      })
      expect(acts[0].endAt).toBeNull()
    }
  })
})

describe('normalizeActivityRows - dated SP visits', () => {
  const dated = (o: Record<string, unknown>) => ({
    id: 'sp-d', submitted_at: '2026-06-21T03:00:00.000Z', time_spent_mins: 15,
    detachments: { clients: { name: "McDonald's PH" } },
    visit_date: '2026-06-17', end_date: '2026-06-17', start_time: '10:00:00', end_time: '11:30:00', ...o,
  })
  const run = (sp: any[]) => normalizeActivityRows({ sp, det: [], other: [], incidents: [] })

  it('a dated visit submitted 4 days late is credited at its typed span (not submit time or time_spent_mins)', () => {
    expect(run([dated({})])).toEqual([{
      kind: 'inspection_sp', bucket: 'mcdo',
      startAt: '2026-06-17T02:00:00.000Z', endAt: '2026-06-17T03:30:00.000Z',
    }])
  })
  it('an overnight dated visit spans both dates (credit attribution is the engine start-date rule)', () => {
    const [a] = run([dated({ end_date: '2026-06-18', start_time: '23:30', end_time: '00:30' })])
    expect(a.startAt).toBe('2026-06-17T15:30:00.000Z')
    expect(a.endAt).toBe('2026-06-17T16:30:00.000Z')
  })
  it('a legacy row (visit_date null) keeps [submitted_at - time_spent_mins, submitted_at], whatever the time columns say', () => {
    const [a] = run([dated({ visit_date: null, end_date: null, submitted_at: '2026-06-17T04:30:00.000Z', time_spent_mins: 20 })])
    expect(a.startAt).toBe('2026-06-17T04:10:00.000Z')
    expect(a.endAt).toBe('2026-06-17T04:30:00.000Z')
  })
  it('fail closed: a dated row with an invalid span is SKIPPED (never credited at submit time) and logged with a constant message', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = run([dated({ id: 'bad-1', start_time: null }), dated({ id: 'bad-2', end_date: '2026-06-16' }), dated({ id: 'good' })])
    expect(out).toHaveLength(1)
    expect(out[0].startAt).toBe('2026-06-17T02:00:00.000Z')
    expect(err).toHaveBeenCalledTimes(2)
    expect(err).toHaveBeenNthCalledWith(1, '[sa-payroll] dated SP inspection has an invalid visit span - skipped', { id: 'bad-1', table: 'sa_inspections_sp' })
    expect(err).toHaveBeenNthCalledWith(2, '[sa-payroll] dated SP inspection has an invalid visit span - skipped', { id: 'bad-2', table: 'sa_inspections_sp' })
    err.mockRestore()
  })
})
