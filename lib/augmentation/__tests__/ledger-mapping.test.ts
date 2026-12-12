// lib/augmentation/__tests__/ledger-mapping.test.ts
import { describe, it, expect } from 'vitest'
import { reportToIdofRow } from '../ledger-mapping'

const base = {
  id: 'r1', detachment_id: 'd1', submitted_by: 'u1',
  report_date: '2026-07-20', end_date: '2026-07-26',
  shift: 'day' as const, hours: 12, guards_count: 1,
  report_kind: 'augmentation' as const,
  augmenting_guard_name: 'DELA CRUZ, Juan', reason: 'Covered sick colleague for the week',
}

describe('reportToIdofRow', () => {
  it('maps a day-shift augmentation to increase + all-7 DS counts', () => {
    const row = reportToIdofRow(base)
    expect(row.post_type).toBe('temporary')
    expect(row.request_type).toBe('increase')
    expect(row.shift).toBe('day')
    expect(row.start_date).toBe('2026-07-20')
    expect(row.end_date).toBe('2026-07-26')
    expect(row.hours_per_day).toBe(12)
    expect(row.mon_ds_count).toBe(1); expect(row.sun_ds_count).toBe(1)
    expect(row.mon_ns_count).toBe(0)
    expect(row.mon_count).toBe(1)
    expect(row.augmentation_report_id).toBe('r1')
    expect(row.import_source).toBeNull()
    expect(row.remarks).toContain('DELA CRUZ, Juan')
  })
  it('maps a night-shift report to NS counts', () => {
    const row = reportToIdofRow({ ...base, shift: 'night' })
    expect(row.shift).toBe('night')
    expect(row.mon_ns_count).toBe(1); expect(row.mon_ds_count).toBe(0)
  })
  it('maps a temporary_reduction to request_type=decrease with guards_count', () => {
    const row = reportToIdofRow({ ...base, report_kind: 'temporary_reduction', guards_count: 2 })
    expect(row.request_type).toBe('decrease')
    expect(row.mon_ds_count).toBe(2)
  })
  it('defaults hours_per_day to 12 when hours is null', () => {
    expect(reportToIdofRow({ ...base, hours: null }).hours_per_day).toBe(12)
  })

  // 20260925100000 — post_assignment mirrors approve_augmentation_report's
  // own fallback (COALESCE(NULLIF(btrim(tenant_name), ''), 'General')).
  it('names post_assignment after a trimmed tenant when set', () => {
    expect(reportToIdofRow({ ...base, tenant_name: '  BDO  ' }).post_assignment).toBe('BDO')
  })
  it('falls back to General when tenant_name is absent', () => {
    expect(reportToIdofRow(base).post_assignment).toBe('General')
  })
  it('falls back to General when tenant_name is blank/whitespace', () => {
    expect(reportToIdofRow({ ...base, tenant_name: '   ' }).post_assignment).toBe('General')
  })
})
