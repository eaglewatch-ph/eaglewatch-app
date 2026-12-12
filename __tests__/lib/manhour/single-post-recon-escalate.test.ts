import { describe, it, expect } from 'vitest'
import {
  ESCALATABLE_FLAGS,
  groupEscalatable,
  prefillIASFromSinglePost,
  formatDateList,
} from '@/lib/manhour/single-post-recon-escalate'
import type { Discrepancy } from '@/lib/manhour/single-post-recon'

function disc(p: Partial<Discrepancy>): Discrepancy {
  return {
    detachment_id: 'det1', detachment_name: 'Post A', client_name: 'Client X',
    guard_id: 'g1', guard_name: 'Juan Dela Cruz', work_date: '2026-06-03', shift: 'DS',
    flag: 'unbacked_dtr', severity: 'high', detail: 'd', soundoffId: null,
    photoPath: null, latitude: null, longitude: null, ...p,
  }
}

describe('ESCALATABLE_FLAGS', () => {
  it('is exactly the 4 guard-fault integrity flags', () => {
    expect([...ESCALATABLE_FLAGS].sort()).toEqual(
      ['day_off_conflict', 'duplicate_soundoff', 'tamper_risk', 'unbacked_dtr'])
  })
})

describe('groupEscalatable', () => {
  it('groups by (guard, flag) and keeps only escalatable flags', () => {
    const groups = groupEscalatable([
      disc({ guard_id: 'g1', flag: 'unbacked_dtr', work_date: '2026-06-03' }),
      disc({ guard_id: 'g1', flag: 'unbacked_dtr', work_date: '2026-06-05' }),
      disc({ guard_id: 'g1', flag: 'tamper_risk', work_date: '2026-06-03', soundoffId: 's1', photoPath: null, latitude: null, longitude: null }),
      disc({ guard_id: 'g1', flag: 'mismatch' }),       // not escalatable -> dropped
      disc({ guard_id: 'g2', flag: 'day_off_conflict', work_date: '2026-06-07' }),
    ])
    expect(groups).toHaveLength(3)
    const g1unbacked = groups.find((g) => g.guard_id === 'g1' && g.flag_code === 'unbacked_dtr')!
    expect(g1unbacked.dates.map((d) => d.work_date).sort()).toEqual(['2026-06-03', '2026-06-05'])
    expect(g1unbacked.severity).toBe('high')
  })

  it('sorts dates ascending and carries evidence per date', () => {
    const groups = groupEscalatable([
      disc({ flag: 'tamper_risk', work_date: '2026-06-05', soundoffId: 's2', photoPath: 'p.jpg', latitude: 14.5, longitude: 120.9 }),
      disc({ flag: 'tamper_risk', work_date: '2026-06-03', soundoffId: 's1', photoPath: null, latitude: null, longitude: null }),
    ])
    expect(groups[0].dates.map((d) => d.work_date)).toEqual(['2026-06-03', '2026-06-05'])
    expect(groups[0].dates[1].photoPath).toBe('p.jpg')
  })
})

describe('formatDateList', () => {
  it('formats sorted dates with a trailing year', () => {
    expect(formatDateList(['2026-06-05', '2026-06-03', '2026-06-01'])).toBe('Jun 1, Jun 3, Jun 5 2026')
  })
  it('returns empty string for no dates', () => {
    expect(formatDateList([])).toBe('')
  })
})

describe('prefillIASFromSinglePost', () => {
  const group = {
    guard_id: 'g1', guard_name: 'Juan Dela Cruz', detachment_id: 'det1', detachment_name: 'Post A',
    flag_code: 'unbacked_dtr' as const, severity: 'high' as const,
    dates: [
      { work_date: '2026-06-03', shift: 'DS' as const, detail: 'x', soundoffId: null, photoPath: null, latitude: null, longitude: null },
      { work_date: '2026-06-05', shift: 'DS' as const, detail: 'x', soundoffId: null, photoPath: null, latitude: null, longitude: null },
    ],
  }

  it('builds a draft with flag-specific deviation + dated narrative + earliest incident_when', () => {
    const draft = prefillIASFromSinglePost({ group, workDates: ['2026-06-03', '2026-06-05'] })
    expect(draft.guard_id).toBe('g1')
    expect(draft.detachment_id).toBe('det1')
    expect(draft.deviation).toBe('Billing Integrity — No Sound-off Backing')
    expect(draft.incident_who).toBe('Juan Dela Cruz')
    expect(draft.incident_where).toBe('Post A')
    expect(draft.incident_when).toBe('2026-06-03T00:00:00+08:00')
    expect(draft.incident_what).toContain('Jun 3, Jun 5 2026')
    expect(draft.incident_why).toContain('To be filled')
  })

  it('honors a narrative override and a trimmed date subset', () => {
    const draft = prefillIASFromSinglePost({ group, workDates: ['2026-06-05'], narrativeOverride: 'Custom text.' })
    expect(draft.incident_what).toBe('Custom text.')
    expect(draft.incident_when).toBe('2026-06-05T00:00:00+08:00')
  })
})
