import { describe, it, expect } from 'vitest'
import { shouldFirePeriodDigest, buildPeriodDigestMessage, hasPeriodActivity } from '@/lib/sa-payroll/period-digest'

describe('shouldFirePeriodDigest', () => {
  const period = { id: 'p1', period_code: 'B2-2026-06B', start_date: '2026-06-16', end_date: '2026-06-30' }
  it('fires when the ended period is newer than the cursor', () => {
    expect(shouldFirePeriodDigest(period, '')).toBe(true)
    expect(shouldFirePeriodDigest(period, '2026-06-15')).toBe(true)
  })
  it('does NOT fire twice for the same period (cursor == end_date)', () => {
    expect(shouldFirePeriodDigest(period, '2026-06-30')).toBe(false)
  })
  it('does NOT fire for a period older than the cursor (out-of-order safety)', () => {
    expect(shouldFirePeriodDigest(period, '2026-07-15')).toBe(false)
  })
  it('no ended period → no fire', () => {
    expect(shouldFirePeriodDigest(null, '')).toBe(false)
  })
})

describe('buildPeriodDigestMessage', () => {
  const row = (name: string, over: Partial<{ workedMins: number; otMins: number; idlePct: number; dayOffCount: number; coverupCount: number; openDutyCount: number }> = {}) => ({
    name,
    kpis: { workedMins: 5760, otMins: 120, idlePct: 25, dayOffCount: 2, coverupCount: 0, openDutyCount: 0, ...over },
  })
  it('summarizes per-SA lines and flags incomplete duties in the title', () => {
    const { title, body } = buildPeriodDigestMessage('B2-2026-06B', [row('Ana Cruz'), row('Ben Diaz', { openDutyCount: 2 })])
    expect(title).toBe('SA payroll period B2-2026-06B closed — 2 SAs, 2 incomplete duties')
    // formatMins(5760) => "96h" (h=96, r=0 → no "0m" suffix), formatMins(120) => "2h" — see lib/sa-payroll/format.ts.
    expect(body).toContain('Ana Cruz — worked 96h, OT 2h, idle 25%, day-offs 2, cover-ups 0')
    expect(body).toContain('Ben Diaz')
    expect(body).toContain('2 open')
  })
  it('adds "N correction requests waiting" before the footer; singular for 1', () => {
    const { body } = buildPeriodDigestMessage('0926', [row('Ana Cruz')], [], 3)
    expect(body).toContain('3 correction requests waiting')
    expect(body.indexOf('3 correction requests waiting')).toBeLessThan(body.indexOf('Open the SA payroll stats page'))
    expect(buildPeriodDigestMessage('0926', [row('Ana Cruz')], [], 1).body).toContain('1 correction request waiting')
    expect(buildPeriodDigestMessage('0926', [row('Ana Cruz')], [], 1).body).not.toContain('1 correction requests')
  })
  it('omits the line when none are waiting AND when the count is unknown (null): never "0 waiting"', () => {
    for (const n of [0, null, undefined]) {
      expect(buildPeriodDigestMessage('0926', [row('Ana Cruz')], [], n as number | null).body).not.toMatch(/correction request/)
    }
    // the 3-argument call (every existing caller) is byte-identical to before
    expect(buildPeriodDigestMessage('0926', [row('Ana Cruz')], []).body).toBe(buildPeriodDigestMessage('0926', [row('Ana Cruz')], [], null).body)
  })
  it('clean close (no incomplete) gets the plain title', () => {
    const { title } = buildPeriodDigestMessage('B2-2026-06B', [row('Ana Cruz')])
    expect(title).toBe('SA payroll period B2-2026-06B closed — 1 SA')
  })
})

describe('hasPeriodActivity', () => {
  const kpis = (over: Partial<{ workedMins: number; otMins: number; idlePct: number; dayOffCount: number; coverupCount: number; openDutyCount: number }> = {}) => ({
    workedMins: 0, otMins: 0, idlePct: 0, dayOffCount: 0, coverupCount: 0, openDutyCount: 0, ...over,
  })
  it('is false for null (no ledger for the period)', () => {
    expect(hasPeriodActivity(null)).toBe(false)
  })
  it('is false when every activity counter is zero', () => {
    expect(hasPeriodActivity(kpis())).toBe(false)
  })
  it('is true when any single activity counter is positive', () => {
    expect(hasPeriodActivity(kpis({ workedMins: 30 }))).toBe(true)
    expect(hasPeriodActivity(kpis({ otMins: 15 }))).toBe(true)
    expect(hasPeriodActivity(kpis({ dayOffCount: 1 }))).toBe(true)
    expect(hasPeriodActivity(kpis({ coverupCount: 1 }))).toBe(true)
    expect(hasPeriodActivity(kpis({ openDutyCount: 1 }))).toBe(true)
  })
  it('ignores idlePct — idleness is not activity', () => {
    expect(hasPeriodActivity(kpis({ idlePct: 100 }))).toBe(false)
  })
})
