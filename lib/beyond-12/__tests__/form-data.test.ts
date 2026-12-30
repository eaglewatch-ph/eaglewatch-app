import { describe, expect, it } from 'vitest'
import { toReportPayload } from '../form-data'

function form(values: Record<string, string>): FormData {
  const fd = new FormData()
  for (const [k, v] of Object.entries(values)) fd.set(k, v)
  return fd
}

// The guide's worked example, a night shift across midnight (Review Focus 1): the shift ran 11-14 evening to 11-15 07:00.
const NIGHT = {
  report_type: 'beyond_12_hours',
  incident_date: '2026-11-14',
  guard_id: 'guard-1',
  shift: 'night',
  post_assigned: 'EDSA Peri. Roving (Sierra-3)',
  reason: 'AWOL of another guard',
  recalled_guard_id: 'guard-2',
  hazard_pay: 'yes',
  reported_by_name: 'Synthetic Supervisor',
  regular_end_date: '2026-11-15', regular_end_time: '07:00',
  recalled_at_date: '2026-11-15', recalled_at_time: '07:16',
  recalled_time_in_date: '2026-11-15', recalled_time_in_time: '07:34',
  time_out_date: '2026-11-15', time_out_time: '07:34',
  recalled_duty_end_date: '2026-11-15', recalled_duty_end_time: '19:00',
}

describe('toReportPayload', () => {
  it('turns the night example into PHT instants on the submitted days', () => {
    const p = toReportPayload(form(NIGHT))
    expect(p).toMatchObject({
      report_type: 'beyond_12_hours',
      incident_date: '2026-11-14',
      guard_id: 'guard-1',
      shift: 'night',
      recalled_guard_id: 'guard-2',
      hazard_pay: true,
      regular_end_at: '2026-11-14T23:00:00.000Z', // 07:00 PHT on 11-15
    })
    expect(p.recalled_at).toBe('2026-11-14T23:16:00.000Z')
    expect(p.recalled_time_in_at).toBe('2026-11-14T23:34:00.000Z')
    expect(p.time_out_at).toBe('2026-11-14T23:34:00.000Z')
    expect(p.recalled_duty_end_at).toBe('2026-11-15T11:00:00.000Z')
  })

  it('keeps the dates exactly as submitted (no rolling: a 06:50 recall before a 07:00 end stays on its day)', () => {
    const p = toReportPayload(form({ ...NIGHT, recalled_at_time: '06:50' }))
    expect(p.recalled_at).toBe('2026-11-14T22:50:00.000Z')
    // an explicit wrong date is stored as typed: the database refuses it, the form never "fixes" it
    const wrong = toReportPayload(form({ ...NIGHT, time_out_date: '2026-11-14' }))
    expect(wrong.time_out_at).toBe('2026-11-13T23:34:00.000Z')
  })

  it('maps hazard_pay yes/no/blank to true/false/null', () => {
    expect(toReportPayload(form({ hazard_pay: 'yes' })).hazard_pay).toBe(true)
    expect(toReportPayload(form({ hazard_pay: 'no' })).hazard_pay).toBe(false)
    expect(toReportPayload(form({ hazard_pay: '' })).hazard_pay).toBeNull()
    expect(toReportPayload(form({})).hazard_pay).toBeNull()
  })

  it('maps blank, missing and half-filled clock fields to null', () => {
    const p = toReportPayload(form({ ...NIGHT, time_out_time: '', recalled_at_date: '', unmanned_from_time: '23:00' }))
    expect(p.time_out_at).toBeNull() // date but no time
    expect(p.recalled_at).toBeNull() // time but no date
    expect(p.unmanned_from_at).toBeNull() // time, no date
    expect(p.recalled_duty_end_at).not.toBeNull()
  })

  it('sends null for blank text and trims the rest', () => {
    const p = toReportPayload(form({ report_type: 'unmanned_post', reason: '  ', post_assigned: ' Gate 2 ', recalled_guard_id: '' }))
    expect(p.reason).toBeNull()
    expect(p.post_assigned).toBe('Gate 2')
    expect(p.recalled_guard_id).toBeNull()
    expect(p.shift).toBeNull()
  })

  it('reads an Unmanned Post: unmanned from and the covering guard at the time they took the post', () => {
    const p = toReportPayload(form({
      report_type: 'unmanned_post', incident_date: '2026-11-14', guard_id: 'g1', post_assigned: 'Gate 2',
      unmanned_from_date: '2026-11-14', unmanned_from_time: '23:00',
      recalled_time_in_date: '2026-11-15', recalled_time_in_time: '01:00', recalled_guard_id: 'g2',
    }))
    expect(p.unmanned_from_at).toBe('2026-11-14T15:00:00.000Z')
    expect(p.recalled_time_in_at).toBe('2026-11-14T17:00:00.000Z')
    expect(p.regular_end_at).toBeNull()
  })

  it('accepts a time with seconds and ignores a malformed one', () => {
    expect(toReportPayload(form({ time_out_date: '2026-11-15', time_out_time: '07:34:00' })).time_out_at).toBe('2026-11-14T23:34:00.000Z')
    expect(toReportPayload(form({ time_out_date: '2026-11-15', time_out_time: 'later' })).time_out_at).toBeNull()
  })

  it('"no guard was recalled" sends every recalled field as null and keeps the reason (#524)', () => {
    const p = toReportPayload(form({ ...NIGHT, guard_recalled: 'no' }))
    expect(p).toMatchObject({ recalled_guard_id: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, reason: NIGHT.reason })
    expect(p.time_out_at).not.toBeNull()
    expect(toReportPayload(form({ ...NIGHT, guard_recalled: 'yes' })).recalled_guard_id).toBe('guard-2')
  })

  // FAILS IF the "No" answer is not sent (lost on Save as Initial), or an Unmanned Post carries it
  it('sends the "No" answer itself, only for a Beyond 12 report (#564)', () => {
    expect(toReportPayload(form({ ...NIGHT, guard_recalled: 'no' })).no_guard_recalled).toBe(true)
    expect(toReportPayload(form({ ...NIGHT, guard_recalled: 'yes' })).no_guard_recalled).toBe(false)
    expect(toReportPayload(form({ ...NIGHT, report_type: 'unmanned_post', guard_recalled: 'no' })).no_guard_recalled).toBe(false)
  })

  it('never carries keys the database owns', () => {
    const p = toReportPayload(form({ ...NIGHT, stage: 'final', deployment_ack_at: '2026-11-15T00:00:00Z', submitted_by: 'x', review_status: 'acknowledged' }))
    for (const k of ['stage', 'deployment_ack_at', 'submitted_by', 'review_status', 'filed_via']) expect(p).not.toHaveProperty(k)
  })
})
