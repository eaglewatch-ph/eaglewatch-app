import { describe, it, expect } from 'vitest'
import {
  buildAwolIasDraft,
  canFileDisciplineCase,
  AWOL_DEVIATION,
  AWOL_OFFENSE,
} from './discipline-narrative'

const baseCase = {
  id: 'case-1',
  employee_id: 'emp-1',
  detachment_id: 'det-1',
  last_duty_date: '2026-06-01',
  reason: 'plain' as const,
  reason_clause: null,
  confirmed_at: '2026-06-10T02:00:00Z',
  closed_at: null,
  outcome: null,
}
const names = { guardFullName: 'Juan Dela Cruz', guardCode: '12345', detachmentName: 'Store 149 EDSA ' }

describe('buildAwolIasDraft', () => {
  it('permanent case with 4 letters: full narrative + declaration line', () => {
    const d = buildAwolIasDraft({
      awolCase: { ...baseCase, closed_at: '2026-07-14T04:00:00Z', outcome: 'permanent' },
      ...names,
      sentNotices: [
        { sequence: 1, date_sent: '2026-06-15' },
        { sequence: 2, date_sent: '2026-06-22' },
        { sequence: 3, date_sent: '2026-06-29' },
        { sequence: 4, date_sent: '2026-07-06' },
      ],
    })
    expect(d.guard_id).toBe('emp-1')
    expect(d.detachment_id).toBe('det-1')
    expect(d.deviation).toBe(AWOL_DEVIATION)
    expect(d.offense).toBe(AWOL_OFFENSE)
    expect(d.incident_who).toBe('Juan Dela Cruz (12345)')
    expect(d.incident_where).toBe('Store 149 EDSA') // trimmed
    expect(d.incident_when).toBe('2026-06-01T00:00:00+08:00')
    expect(d.incident_what).toContain('Rendered last duty on June 1, 2026 at Store 149 EDSA')
    expect(d.incident_what).toContain('1st on June 15, 2026')
    expect(d.incident_what).toContain('4th on July 6, 2026')
    expect(d.incident_what).toContain('No response received.')
    expect(d.incident_what).toContain('Declared permanent AWOL effective July 14, 2026.')
    // Section B numbers + Section C stay unset (facts only — Officer decides)
    expect(d.demerits_offense).toBeUndefined()
    expect(d.penalty_days).toBeUndefined()
    expect(d.action_taken).toBeUndefined()
  })

  it('mid-pipeline case with 2 letters: no declaration line', () => {
    const d = buildAwolIasDraft({
      awolCase: baseCase,
      ...names,
      sentNotices: [
        { sequence: 1, date_sent: '2026-06-15' },
        { sequence: 2, date_sent: '2026-06-22' },
      ],
    })
    expect(d.incident_what).toContain('2nd on June 22, 2026')
    expect(d.incident_what).not.toContain('Declared permanent')
  })

  it('confirmed with 0 letters: says none mailed yet', () => {
    const d = buildAwolIasDraft({ awolCase: baseCase, ...names, sentNotices: [] })
    expect(d.incident_what).toContain('No AWOL notice letters have been mailed yet.')
    expect(d.incident_what).not.toContain('No response received')
  })

  it('sorts letters by sequence and drops blank date_sent', () => {
    const d = buildAwolIasDraft({
      awolCase: baseCase,
      ...names,
      sentNotices: [
        { sequence: 2, date_sent: '2026-06-22' },
        { sequence: 1, date_sent: '2026-06-15' },
        { sequence: 3, date_sent: '' },
      ],
    })
    const what = d.incident_what ?? ''
    expect(what.indexOf('1st on')).toBeLessThan(what.indexOf('2nd on'))
    expect(what).not.toContain('3rd on')
  })

  it('null last_duty_date: fallback sentence + incident_when from confirmed_at', () => {
    const d = buildAwolIasDraft({
      awolCase: { ...baseCase, last_duty_date: null },
      ...names,
      sentNotices: [],
    })
    expect(d.incident_what).toContain('last duty date not on record')
    expect(d.incident_when).toBe('2026-06-10T02:00:00Z')
  })

  it('reason variants drive the clause + why line', () => {
    const sick = buildAwolIasDraft({
      awolCase: { ...baseCase, reason: 'sick_leave' }, ...names, sentNotices: [],
    })
    expect(sick.incident_what).toContain('after your sick leave,')
    expect(sick.incident_why).toContain('after sick leave')

    const emergency = buildAwolIasDraft({
      awolCase: { ...baseCase, reason: 'emergency_leave' }, ...names, sentNotices: [],
    })
    expect(emergency.incident_why).toContain('after emergency leave')

    const clause = buildAwolIasDraft({
      awolCase: { ...baseCase, reason_clause: 'after your suspension' }, ...names, sentNotices: [],
    })
    expect(clause.incident_what).toContain('after your suspension')
    expect(clause.incident_why).toContain('after your suspension')
  })

  it('no guard code: plain name; null detachment_id preserved', () => {
    const d = buildAwolIasDraft({
      awolCase: { ...baseCase, detachment_id: null },
      guardFullName: 'Juan Dela Cruz', guardCode: null, detachmentName: '[Unknown detachment]',
      sentNotices: [],
    })
    expect(d.incident_who).toBe('Juan Dela Cruz')
    expect(d.detachment_id).toBeNull()
  })
})

describe('canFileDisciplineCase', () => {
  const open = { confirmed_at: '2026-06-10T02:00:00Z', closed_at: null, outcome: null, hasLinkedIas: false }
  it('open confirmed case → eligible', () => {
    expect(canFileDisciplineCase(open)).toEqual({ ok: true })
  })
  it('unconfirmed → not_confirmed', () => {
    expect(canFileDisciplineCase({ ...open, confirmed_at: null }))
      .toEqual({ ok: false, reason: 'not_confirmed' })
  })
  it('already linked → already_filed (checked before anything else)', () => {
    expect(canFileDisciplineCase({ ...open, confirmed_at: null, hasLinkedIas: true }))
      .toEqual({ ok: false, reason: 'already_filed' })
  })
  it('closed permanent → eligible (catch-up path)', () => {
    expect(canFileDisciplineCase({ ...open, closed_at: '2026-07-14T04:00:00Z', outcome: 'permanent' }))
      .toEqual({ ok: true })
  })
  it('closed returned/cleared → closed_not_permanent', () => {
    expect(canFileDisciplineCase({ ...open, closed_at: '2026-07-14T04:00:00Z', outcome: 'returned' }))
      .toEqual({ ok: false, reason: 'closed_not_permanent' })
    expect(canFileDisciplineCase({ ...open, closed_at: '2026-07-14T04:00:00Z', outcome: 'cleared' }))
      .toEqual({ ok: false, reason: 'closed_not_permanent' })
  })
})
