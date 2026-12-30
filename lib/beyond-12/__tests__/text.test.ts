import { describe, expect, it } from 'vitest'
import { BEYOND_12_TEMPLATE_BODY, BEYOND_12_TEMPLATE_EXAMPLE, UNMANNED_TEMPLATE_LINES } from '../template'
import { buildBeyond12Text, buildReportText, buildUnmannedText } from '../text'
import type { Beyond12Report } from '../types'

const BLANK: Beyond12Report = {
  report_type: 'beyond_12_hours',
  stage: 'initial',
  guard_id: null,
  guard_name: null,
  detachment_name: null,
  incident_date: '2026-11-14',
  shift: null,
  post_assigned: null,
  reason: null,
  regular_end_at: null,
  time_out_at: null,
  recalled_guard_id: null,
  recalled_guard_name: null,
  recalled_at: null,
  recalled_time_in_at: null,
  recalled_duty_end_at: null,
  unmanned_from_at: null,
  hazard_pay: null,
  reported_by_name: null,
  no_guard_recalled: false,
}

// The guide's night-shift example (synthetic names). Times are PHT on 2026-11-15; 0700H = 2026-11-14T23:00Z.
const GUIDE_EXAMPLE: Beyond12Report = {
  ...BLANK,
  stage: 'final',
  guard_name: 'SG Mendoza, Paolo',
  detachment_name: 'Test Detachment Alpha',
  reason: 'AWOL of SG Cruz, Ramon',
  shift: 'night',
  post_assigned: 'EDSA Peri. Roving (Sierra-3)',
  regular_end_at: '2026-11-14T23:00:00Z',
  time_out_at: '2026-11-14T23:34:00Z',
  recalled_guard_name: 'SG Garcia, Leo',
  recalled_at: '2026-11-14T23:16:00Z',
  recalled_time_in_at: '2026-11-14T23:34:00Z',
  recalled_duty_end_at: '2026-11-15T11:00:00Z',
  hazard_pay: true,
  reported_by_name: 'Test Supervisor',
}

const labelOf = (line: string): string => {
  const bare = line.replace(/\[[^\]]*\]/g, '').trim()
  const i = bare.indexOf(':')
  return i === -1 ? bare : bare.slice(0, i)
}

describe('buildBeyond12Text', () => {
  it('matches the guide example line for line (Where / When / Reported by are the only filled blanks)', () => {
    const lines = buildBeyond12Text(GUIDE_EXAMPLE).split('\n')
    const expected = BEYOND_12_TEMPLATE_EXAMPLE.map((l) => {
      if (l === 'Where:') return 'Where: Test Detachment Alpha'
      if (l === 'When:') return 'When: November 14, 2026'
      if (l === 'Reported by:') return 'Reported by: Test Supervisor'
      return l
    })
    expect(lines).toEqual(expected)
  })

  it('night shift across midnight prints Time Extended: 34 min and No. of Hours Duty: 11 hrs 26 min', () => {
    const text = buildBeyond12Text(GUIDE_EXAMPLE)
    expect(text).toContain('Time Extended: 34 min')
    expect(text).toContain('No. of Hours Duty: 11 hrs 26 min')
  })

  it('every label of the guide template appears in the built text in the same order (drift guard)', () => {
    const built = buildBeyond12Text(GUIDE_EXAMPLE).split('\n').map(labelOf)
    const template = BEYOND_12_TEMPLATE_BODY.map(labelOf)
    // line 0 is the header, whose "[Report: INITIAL|FINAL]" placeholder becomes the stage word
    expect(template[0]).toBe('BEYOND 12 HOURS REPORT ()')
    expect(built[0]).toBe('BEYOND 12 HOURS REPORT (FINAL)')
    expect(built.slice(1)).toEqual(template.slice(1))
  })

  it('an Initial with only guard / date / reason prints the INITIAL header and To follow for the rest', () => {
    const text = buildBeyond12Text({ ...BLANK, guard_name: 'SG Mendoza, Paolo', reason: 'AWOL of SG Cruz, Ramon' })
    const lines = text.split('\n')
    expect(lines[0]).toBe('BEYOND 12 HOURS REPORT (INITIAL)')
    expect(lines).toContain("Recalled Guard's Name: To follow")
    expect(lines).toContain('Who: SG Mendoza, Paolo')
    expect(lines).toContain('When: November 14, 2026')
    expect(lines).toContain('Why: AWOL of SG Cruz, Ramon')
    expect(lines).toContain('Where: To follow')
    expect(lines).toContain('Time Extended: To follow')
    expect(lines).toContain('No. of Hours Duty: To follow')
    expect(lines).toContain('Eligible for Hazard Pay: To follow')
    expect(lines).toContain('Shift: To follow')
    expect(lines).toContain('Reported by: To follow')
  })

  it('prints No for hazard pay false, Day shift for day, and To follow for a negative span', () => {
    const text = buildBeyond12Text({
      ...GUIDE_EXAMPLE,
      hazard_pay: false,
      shift: 'day',
      time_out_at: '2026-11-14T22:00:00Z', // before the regular end
    })
    expect(text).toContain('Eligible for Hazard Pay: No')
    expect(text).toContain('Shift: Day shift')
    expect(text).toContain('Time Extended: To follow')
  })

  it('a Final with no recalled guard says so and gives the reason; an Initial still says To follow (#524)', () => {
    const none = { ...GUIDE_EXAMPLE, recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, reason: 'Client asked the guard to stay' }
    const lines = buildBeyond12Text(none).split('\n')
    expect(lines.slice(lines.indexOf('B. Recalled Guard'), lines.indexOf('C. Extending (Outgoing) Guard'))).toEqual([
      'B. Recalled Guard', 'No guard was recalled', 'Eligible for Hazard Pay: Yes',
    ])
    expect(lines).toContain('Why: Client asked the guard to stay')
    expect(buildBeyond12Text({ ...none, stage: 'initial' })).toContain("Recalled Guard's Name: To follow")
  })

  // FAILS IF an Initial answered "No guard was recalled" still tells Post Deployment / Manhour the recalled guard is to follow
  it('an Initial saved as "No guard was recalled" says so and prints no recall lines (#564)', () => {
    const lines = buildBeyond12Text({
      ...GUIDE_EXAMPLE, stage: 'initial', no_guard_recalled: true, reason: 'Client asked the guard to stay',
      recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null,
    }).split('\n')
    expect(lines.slice(lines.indexOf('B. Recalled Guard'), lines.indexOf('C. Extending (Outgoing) Guard'))).toEqual([
      'B. Recalled Guard', 'No guard was recalled', 'Eligible for Hazard Pay: Yes',
    ])
  })

  it('treats blank strings as unknown', () => {
    expect(buildBeyond12Text({ ...GUIDE_EXAMPLE, post_assigned: '   ' })).toContain('Post Assigned: To follow')
  })
})

describe('buildUnmannedText', () => {
  const UNMANNED: Beyond12Report = {
    ...BLANK,
    report_type: 'unmanned_post',
    stage: 'final',
    guard_name: 'SG Cruz, Ramon',
    detachment_name: 'Test Detachment Alpha',
    reason: 'AWOL',
    post_assigned: 'Gate 2',
    unmanned_from_at: '2026-11-14T15:00:00Z', // 2300H 11-14
    recalled_guard_name: 'SG Garcia, Leo',
    recalled_time_in_at: '2026-11-14T17:30:00Z', // 0130H 11-15
    reported_by_name: 'Test Supervisor',
  }

  it('prints the covered span across midnight', () => {
    expect(buildUnmannedText(UNMANNED).split('\n')).toEqual([
      'UNMANNED POST REPORT (FINAL)',
      'What: Unmanned post',
      'Who: SG Cruz, Ramon',
      'Where: Test Detachment Alpha',
      'When: November 14, 2026',
      'Why: AWOL',
      'Post: Gate 2',
      'Unmanned From: 2300H',
      'Covering Guard: SG Garcia, Leo',
      'Covered At: 0130H',
      'Hours Unmanned: 2 hrs 30 min',
      'Reported by: Test Supervisor',
    ])
  })

  it('every label of UNMANNED_TEMPLATE_LINES appears in order (drift guard)', () => {
    const built = buildUnmannedText(UNMANNED).split('\n').map(labelOf)
    const template = UNMANNED_TEMPLATE_LINES.map(labelOf)
    expect(built.slice(1)).toEqual(template.slice(1))
  })

  it('a Final with no covering guard prints Covering Guard: None and Hours Unmanned: To follow', () => {
    const text = buildUnmannedText({ ...UNMANNED, recalled_guard_name: null, recalled_time_in_at: null })
    expect(text).toContain('Covering Guard: None')
    expect(text).toContain('Hours Unmanned: To follow')
    expect(text).toContain('Covered At: To follow')
  })

  it('a Final whose covering guard is set but unnamed says To follow, not None', () => {
    const text = buildUnmannedText({ ...UNMANNED, recalled_guard_id: '00000000-0000-4000-8000-000000000001', recalled_guard_name: null })
    expect(text).toContain('Covering Guard: To follow')
    expect(text).not.toContain('Covering Guard: None')
  })

  it('an Initial with no covering guard yet says To follow, not None', () => {
    const text = buildUnmannedText({ ...UNMANNED, stage: 'initial', recalled_guard_name: null, recalled_time_in_at: null })
    expect(text.split('\n')[0]).toBe('UNMANNED POST REPORT (INITIAL)')
    expect(text).toContain('Covering Guard: To follow')
  })
})

describe('buildReportText', () => {
  it('dispatches on report_type', () => {
    expect(buildReportText(GUIDE_EXAMPLE).startsWith('BEYOND 12 HOURS REPORT')).toBe(true)
    expect(buildReportText({ ...GUIDE_EXAMPLE, report_type: 'unmanned_post' }).startsWith('UNMANNED POST REPORT')).toBe(true)
  })
})
