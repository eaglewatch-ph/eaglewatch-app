// lib/dashboard/health/__tests__/compliance-scorecard.test.ts
import { describe, it, expect } from 'vitest'
import { buildScorecard, countEnrolledSubmitters } from '../cards/compliance-scorecard'

const kpi = (kpi_key: string, day: string, value: number | null) => ({ kpi_key, day, value })

describe('buildScorecard', () => {
  it('computes live DAR pct and combined score (mean of available pcts)', () => {
    const data = buildScorecard({
      enrolledCount: 30,
      submittedDetachments: 24,
      kpiRows: [kpi('soundoff_compliance_pct_mcdo_ps', '2026-06-09', 90)],
      openIasCount: 3,
      pendingViolationsCount: 7,
      today: '2026-06-10',
    })
    const dar = data.metrics.find(m => m.key === 'dar')!
    expect(dar.pct).toBe(80)
    expect(dar.detail).toBe('24/30 detachments')
    const soundoff = data.metrics.find(m => m.key === 'soundoff')!
    expect(soundoff.pct).toBe(90)
    expect(soundoff.detail).toBe('guards started vs authorised posts')
    expect(data.combinedScore).toBe(85)
    expect(data.openIasCount).toBe(3)
    expect(data.pendingViolationsCount).toBe(7)
  })
  it('null metrics are excluded from the combined score', () => {
    const data = buildScorecard({
      enrolledCount: 0, submittedDetachments: 0, kpiRows: [],
      openIasCount: 0, pendingViolationsCount: 0, today: '2026-06-10',
    })
    expect(data.metrics.find(m => m.key === 'dar')!.pct).toBeNull()
    expect(data.combinedScore).toBeNull()
  })
  it('countEnrolledSubmitters ignores submitters outside the enrolled set', () => {
    expect(countEnrolledSubmitters(
      [{ detachment_id: 'a' }, { detachment_id: 'a' }, { detachment_id: 'x' }],
      new Set(['a', 'b']),
    )).toBe(1)
  })
  it('builds 7-day sparklines oldest-first with nulls for missing days', () => {
    const data = buildScorecard({
      enrolledCount: 10, submittedDetachments: 5,
      kpiRows: [
        kpi('dar_compliance_pct', '2026-06-08', 40),
        kpi('dar_compliance_pct', '2026-06-09', 60),
        kpi('soundoff_compliance_pct_mcdo_ps', '2026-06-09', 90),
      ],
      openIasCount: 0, pendingViolationsCount: 0, today: '2026-06-10',
    })
    const dar = data.metrics.find(m => m.key === 'dar')!
    expect(dar.sparkline).toHaveLength(7) // 2026-06-04 … 2026-06-10
    expect(dar.sparkline[4]).toBe(40)
    expect(dar.sparkline[5]).toBe(60)
    expect(dar.sparkline[6]).toBeNull() // today's pg_cron runs 23:55 PHT
  })
})
