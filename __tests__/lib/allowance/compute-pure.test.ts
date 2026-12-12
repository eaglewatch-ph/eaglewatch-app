// __tests__/lib/allowance/compute-pure.test.ts
import { describe, it, expect } from 'vitest'
import { computeAllowanceRow } from '@/lib/allowance/compute-pure'
import type { SupervisorAssignment, TierRow } from '@/lib/allowance/types'

const TIERS: TierRow[] = [
  { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 4,   amount: 600,   per_guard_addl: 100 },
  { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 7,   amount: 1000,  per_guard_addl: 100 },
  { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 11,  amount: 2000,  per_guard_addl: 100 },
  { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 21,  amount: 3000,  per_guard_addl: 100 },
]

const WORKED_EXAMPLE_SIBLINGS: SupervisorAssignment[] = [
  { employee_id: 'dc',   position: 'Detachment Commander',          shift: 'DS' },
  { employee_id: 'adc',  position: 'Assistant Detachment Commander', shift: 'NS' },
  { employee_id: 'sicd', position: 'Supervisor Reliever',            shift: 'DS' },
  { employee_id: 'sicn', position: 'Supervisor Reliever',            shift: 'NS' },
  { employee_id: 'sa',   position: 'Security Assistant',             shift: null },
]

describe('computeAllowanceRow — DC scope (worked example from spec)', () => {
  it('DC handled = total − 1 (self) − every other on-DAR supervisor in detachment', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[0],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: '1500', agency_subsidized: '500', count_override: null, standard_override: null },
    })
    // Total = 20, subtract self + ADC + SIC DS + SIC NS = 4 subtractions → 16
    // SA is excluded (not on DAR)
    expect(result.handled).toBe(16)
    expect(result.standard).toBe('2000') // tier ≥11 → 2000
    expect(result.total_actual).toBe(2000)
    expect(result.excess_lacking).toBe(0)
  })
})

describe('computeAllowanceRow — other position scopes', () => {
  it('ADC handled = own-shift count − 1 (self) − same-shift on-DAR siblings', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[1], // ADC NS
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'adc', client_subsidized: '800', agency_subsidized: '200', count_override: null, standard_override: null },
    })
    // NS count 10 − 1 (self) − 1 (SIC NS) = 8 → tier ≥7 → 1000
    expect(result.handled).toBe(8)
    expect(result.standard).toBe('1000')
    expect(result.total_actual).toBe(1000)
    expect(result.excess_lacking).toBe(0)
  })

  it('ADC is NS-scoped by position even with NO shift set (the role IS the night-shift supervisor)', () => {
    const result = computeAllowanceRow({
      self: { employee_id: 'adc', position: 'Assistant Detachment Commander', shift: null },
      siblings: [
        { employee_id: 'adc', position: 'Assistant Detachment Commander', shift: null },
        { employee_id: 'dc',  position: 'Detachment Commander', shift: 'DS' },
      ],
      headcount: { ds_count: 10, ns_count: 8 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'adc', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // NS-scoped regardless of the (unset) shift field: ns 8 − 1 (self) − 0 (DC is DS) = 7 → tier ≥7 → 1000.
    // Must NOT be negative (the old "-5" bug from ownShiftCount=0 when shift is null).
    expect(result.handled).toBe(7)
    expect(result.standard).toBe('1000')
  })

  it('SIC Reliever DS handled = own-shift − 1 (self) − DC (same shift). Standard = Pro-Rated.', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[2], // SIC DS
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sicd', client_subsidized: null, agency_subsidized: 'Pro-Rated', count_override: null, standard_override: null },
    })
    expect(result.handled).toBe(8)              // 10 − 1 − 1 = 8
    expect(result.standard).toBe('Pro-Rated')   // SIC ALWAYS Pro-Rated, never tier
    expect(result.total_actual).toBeNull()
    expect(result.excess_lacking).toBeNull()
  })

  it('SIC Reliever NS handled = own-shift − 1 (self) − ADC (same shift). Standard = Pro-Rated.', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[3], // SIC NS
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sicn', client_subsidized: null, agency_subsidized: 'Pro-Rated', count_override: null, standard_override: null },
    })
    expect(result.handled).toBe(8)
    expect(result.standard).toBe('Pro-Rated')
  })

  it('SA has no handled, no standard, no excess — only actuals', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[4], // SA
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sa', client_subsidized: '500', agency_subsidized: '500', count_override: null, standard_override: null },
    })
    expect(result.handled).toBeNull()
    expect(result.standard).toBeNull()
    expect(result.total_actual).toBe(1000)
    expect(result.excess_lacking).toBeNull() // no Standard to compare against
  })

  it('SA is NOT subtracted from DC handled count', () => {
    // Re-test DC with same SA in siblings — SA must not change handled
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[0],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // 20 − 1 − 3 on-DAR-others = 16. NOT 15 (SA shouldn't count).
    expect(result.handled).toBe(16)
  })

  it('Below tier floor returns null Standard', () => {
    const result = computeAllowanceRow({
      self: { employee_id: 'adc', position: 'Assistant Detachment Commander', shift: 'NS' },
      siblings: [
        { employee_id: 'adc', position: 'Assistant Detachment Commander', shift: 'NS' },
        { employee_id: 'dc',  position: 'Detachment Commander', shift: 'DS' },
      ],
      headcount: { ds_count: 4, ns_count: 4 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'adc', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // NS 4 − 1 (self) − 0 (DC is DS) = 3 → below floor 4
    expect(result.handled).toBe(3)
    expect(result.standard).toBeNull()
  })

  it('count_override replaces computed handled', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[0],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: null, agency_subsidized: null, count_override: 22, standard_override: null },
    })
    expect(result.handled).toBe(22)
    expect(result.standard).toBe('3000') // tier ≥21
  })

  it('standard_override replaces computed standard', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[0],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: '1500', agency_subsidized: '500', count_override: null, standard_override: 'Special' },
    })
    expect(result.standard).toBe('Special')
    expect(result.total_actual).toBe(2000)
    expect(result.excess_lacking).toBeNull() // 'Special' can't parse as number
  })

  it('standard_override = empty string is treated as unset (uses computed/tier standard)', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[0],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: '1500', agency_subsidized: '500', count_override: null, standard_override: '' },
    })
    // Empty string must NOT override the tier-derived standard
    expect(result.standard).toBe('2000')
    expect(result.excess_lacking).toBe(0)
  })
})

describe('computeAllowanceRow — total_actual sums additively (a blank side counts as 0)', () => {
  it('agency-only actual → total = agency (client treated as 0)', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[4], // SA — no standard, isolates the total
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sa', client_subsidized: null, agency_subsidized: '2500', count_override: null, standard_override: null },
    })
    expect(result.total_actual).toBe(2500)
  })

  it('client-only actual → total = client (agency treated as 0)', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[4],
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sa', client_subsidized: '1200', agency_subsidized: null, count_override: null, standard_override: null },
    })
    expect(result.total_actual).toBe(1200)
  })

  it('ADC with agency-only (the real "Bakelo" case) → total = 2500, not blank', () => {
    const result = computeAllowanceRow({
      self: { employee_id: 'adc2', position: 'Assistant Detachment Commander', shift: 'DS' },
      siblings: [
        { employee_id: 'adc2', position: 'Assistant Detachment Commander', shift: 'DS' },
        { employee_id: 'dc',   position: 'Detachment Commander',            shift: 'DS' },
      ],
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'adc2', client_subsidized: null, agency_subsidized: '2500', count_override: null, standard_override: null },
    })
    expect(result.total_actual).toBe(2500)
  })

  it('both actuals blank → total stays null (SIC Relievers still print Pro-Rated)', () => {
    const result = computeAllowanceRow({
      self: WORKED_EXAMPLE_SIBLINGS[2], // SIC Reliever DS
      siblings: WORKED_EXAMPLE_SIBLINGS,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'sicd', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    expect(result.total_actual).toBeNull()
    expect(result.standard).toBe('Pro-Rated')
  })
})
