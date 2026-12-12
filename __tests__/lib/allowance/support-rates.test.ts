import { describe, it, expect } from 'vitest'
import { resolveSupportRates, SUPPORT_RATE_KEYS } from '@/lib/allowance/support-rates'
import { computeAllowanceRow } from '@/lib/allowance/compute-pure'
import type { AllowanceRow, Position, SupervisorAssignment, TierRow } from '@/lib/allowance/types'

describe('resolveSupportRates — app_settings → house rates', () => {
  it('reads a rate per support position', () => {
    const rates = resolveSupportRates([
      { key: SUPPORT_RATE_KEYS['Safety Marshal'], value: '1500' },
      { key: SUPPORT_RATE_KEYS['CCTV'], value: '1200' },
    ])
    expect(rates).toEqual({ 'Safety Marshal': '1500', 'CCTV': '1200' })
  })

  it('treats blank / whitespace / missing as NOT SET, so the cell reads unset not ₱0.00', () => {
    const rates = resolveSupportRates([
      { key: SUPPORT_RATE_KEYS['Safety Marshal'], value: '   ' },
      { key: SUPPORT_RATE_KEYS['CCTV'], value: null },
    ])
    expect(rates['Safety Marshal']).toBeUndefined()
    expect(rates['CCTV']).toBeUndefined()
  })

  it('ignores unrelated settings rows', () => {
    expect(resolveSupportRates([{ key: 'something.else', value: '999' }])).toEqual({})
  })

  it('has a distinct key per support position', () => {
    const keys = Object.values(SUPPORT_RATE_KEYS)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('Support-role Standard — house rate vs per-detachment override', () => {
  const TIERS: TierRow[] = [
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 4, amount: 600, per_guard_addl: 100 },
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 7, amount: 1000, per_guard_addl: 100 },
  ]

  const run = (
    position: Position,
    stored: Partial<AllowanceRow>,
    supportRates: Partial<Record<Position, string>> = {},
  ) => {
    const siblings: SupervisorAssignment[] = [{ employee_id: 'sup', position, shift: 'DS' }]
    return computeAllowanceRow({
      self: siblings[0],
      siblings,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: {
        detachment_id: 'd1', employee_id: 'sup',
        client_subsidized: null, agency_subsidized: null,
        count_override: null, standard_override: null,
        ...stored,
      },
      supportRates,
    })
  }

  it('falls back to the house rate when no per-detachment amount is set', () => {
    expect(run('Safety Marshal', {}, { 'Safety Marshal': '1500' }).standard).toBe('1500')
  })

  it('a per-detachment override BEATS the house rate', () => {
    const r = run('CCTV', { standard_override: '2000' }, { 'CCTV': '1200' })
    expect(r.standard).toBe('2000')
  })

  it('is blank when neither a house rate nor an override exists', () => {
    expect(run('CCTV', {}).standard).toBeNull()
  })

  it('applies the rate for the matching role only', () => {
    // A Safety Marshal rate must not leak onto a CCTV row.
    expect(run('CCTV', {}, { 'Safety Marshal': '1500' }).standard).toBeNull()
  })

  it('never gives a supervisory position a support rate', () => {
    // Supervisor stays tier-derived off its own headcount (10 − 1 = 9 → 1000),
    // regardless of what support rates are configured.
    const r = run('Supervisor', {}, { 'Safety Marshal': '1500', 'CCTV': '1200' })
    expect(r.standard).toBe('1000')
    expect(r.handled).toBe(9)
  })

  it('grades Excess / Lacking against the house rate', () => {
    const r = run(
      'Safety Marshal',
      { client_subsidized: '1000', agency_subsidized: '200' },
      { 'Safety Marshal': '1500' },
    )
    expect(r.total_actual).toBe(1200)
    expect(r.excess_lacking).toBe(-300)
  })
})
