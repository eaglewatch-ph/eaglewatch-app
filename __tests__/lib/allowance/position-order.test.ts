import { describe, it, expect } from 'vitest'
import {
  positionRank,
  POSITION_ORDER,
  ON_DAR_POSITIONS,
  ON_SITE_COMMAND_POSITIONS,
  SUPPORT_POSITIONS,
  POSITION_SHORT,
} from '@/lib/allowance/types'
import type { AllowanceRow, Position, SupervisorAssignment, TierRow } from '@/lib/allowance/types'
import { computeAllowanceRow } from '@/lib/allowance/compute-pure'

describe('positionRank — canonical order DC → ADC → Supervisor → Reliever → SM → CCTV → SA', () => {
  it('orders the seven known positions correctly', () => {
    const shuffled: Position[] = [
      'Security Assistant',
      'CCTV',
      'Safety Marshal',
      'Supervisor Reliever',
      'Detachment Commander',
      'Supervisor',
      'Assistant Detachment Commander',
    ]
    const sorted = [...shuffled].sort((a, b) => positionRank(a) - positionRank(b))
    expect(sorted).toEqual([
      'Detachment Commander',
      'Assistant Detachment Commander',
      'Supervisor',
      'Supervisor Reliever',
      'Safety Marshal',
      'CCTV',
      'Security Assistant',
    ])
  })

  it('places Supervisor between ADC and Supervisor Reliever', () => {
    expect(positionRank('Assistant Detachment Commander'))
      .toBeLessThan(positionRank('Supervisor'))
    expect(positionRank('Supervisor'))
      .toBeLessThan(positionRank('Supervisor Reliever'))
  })

  it('sorts unknown / null positions last', () => {
    expect(positionRank('Roving Inspector')).toBe(POSITION_ORDER.length)
    expect(positionRank(null)).toBe(POSITION_ORDER.length)
    expect(positionRank(undefined)).toBe(POSITION_ORDER.length)
    expect(positionRank('Detachment Commander')).toBeLessThan(positionRank(null))
  })
})

describe('Supervisor position — registration', () => {
  it('is DAR-counted (occupies an on-duty supervisory slot)', () => {
    expect(ON_DAR_POSITIONS.has('Supervisor')).toBe(true)
  })
  it('has a short code', () => {
    expect(POSITION_SHORT['Supervisor']).toBe('SPV')
  })
})

describe('ON_SITE_COMMAND_POSITIONS — the guard-facing "who to report to" list', () => {
  it('is exactly the chain of command, highest-ranking first', () => {
    expect([...ON_SITE_COMMAND_POSITIONS]).toEqual([
      'Detachment Commander',
      'Assistant Detachment Commander',
      'Supervisor',
      'Supervisor Reliever',
    ])
  })

  it('includes Supervisor — omitting it blanked the guard "where to report" card', () => {
    expect(ON_SITE_COMMAND_POSITIONS).toContain('Supervisor')
  })

  it('excludes Safety Marshal and Security Assistant', () => {
    expect(ON_SITE_COMMAND_POSITIONS).not.toContain('Safety Marshal')
    expect(ON_SITE_COMMAND_POSITIONS).not.toContain('Security Assistant')
  })

  it('stays sorted by positionRank (it is derived from POSITION_ORDER)', () => {
    const ranks = ON_SITE_COMMAND_POSITIONS.map((p) => positionRank(p))
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))
    expect(ranks).not.toContain(POSITION_ORDER.length)   // no unknown values
  })

  it('picks the Supervisor over a Reliever when no DC/ADC is assigned', () => {
    // The exact shape the where-to-report / training loaders sort: rows come
    // back from PostgREST unordered, the highest-ranking one wins.
    const rows = [
      { position: 'Supervisor Reliever' },
      { position: 'Supervisor' },
    ]
    const picked = [...rows].sort((a, b) => positionRank(a.position) - positionRank(b.position))[0]
    expect(picked.position).toBe('Supervisor')
  })
})

describe('Supervisor allowance — tiered, own-shift (default math path)', () => {
  const TIERS: TierRow[] = [
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 4,  amount: 600,  per_guard_addl: 100 },
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 7,  amount: 1000, per_guard_addl: 100 },
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 11, amount: 2000, per_guard_addl: 100 },
  ]

  it('handled = own-shift count − self − same-shift on-DAR siblings; standard from tier', () => {
    const siblings: SupervisorAssignment[] = [
      { employee_id: 'spv',  position: 'Supervisor',         shift: 'DS' },
      { employee_id: 'sicd', position: 'Supervisor Reliever', shift: 'DS' },
      { employee_id: 'adc',  position: 'Assistant Detachment Commander', shift: 'NS' },
    ]
    const result = computeAllowanceRow({
      self: siblings[0],
      siblings,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'spv', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // DS scope: 10 − 1 (self) − 1 (SIC DS) = 8 → tier ≥7 = 1000
    expect(result.handled).toBe(8)
    expect(result.standard).toBe('1000')
  })

  it('a Supervisor reduces a DC’s handled count (proves it is on-DAR)', () => {
    const siblings: SupervisorAssignment[] = [
      { employee_id: 'dc',  position: 'Detachment Commander', shift: 'DS' },
      { employee_id: 'spv', position: 'Supervisor',           shift: 'DS' },
    ]
    const dc = computeAllowanceRow({
      self: siblings[0],
      siblings,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // Total 20 − 1 (self) − 1 (Supervisor, now on-DAR) = 18
    expect(dc.handled).toBe(18)
  })
})

describe('Support roles (Safety Marshal, CCTV) — registration', () => {
  const SUPPORT: Position[] = ['Safety Marshal', 'CCTV']

  it('holds exactly Safety Marshal and CCTV', () => {
    expect([...SUPPORT_POSITIONS].sort()).toEqual([...SUPPORT].sort())
  })

  it.each(SUPPORT)('%s is NOT on DAR — it must not erode anyone else’s Handled count', (p) => {
    expect(ON_DAR_POSITIONS.has(p)).toBe(false)
  })

  it.each(SUPPORT)('%s is NOT an on-site command contact', (p) => {
    expect(ON_SITE_COMMAND_POSITIONS).not.toContain(p)
  })

  it('has short codes', () => {
    expect(POSITION_SHORT['Safety Marshal']).toBe('SM')
    expect(POSITION_SHORT['CCTV']).toBe('CCTV')
  })

  it('ranks below the whole chain of command but above Security Assistant', () => {
    for (const p of SUPPORT) {
      expect(positionRank('Supervisor Reliever')).toBeLessThan(positionRank(p))
      expect(positionRank(p)).toBeLessThan(positionRank('Security Assistant'))
    }
  })
})

describe('Support-role allowance — custom per detachment, never tiered', () => {
  const TIERS: TierRow[] = [
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 4,  amount: 600,  per_guard_addl: 100 },
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 7,  amount: 1000, per_guard_addl: 100 },
    { version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 11, amount: 2000, per_guard_addl: 100 },
  ]
  const SUPPORT: Position[] = ['Safety Marshal', 'CCTV']

  const runSupport = (position: Position, stored: Partial<AllowanceRow> = {}) => {
    const siblings: SupervisorAssignment[] = [
      { employee_id: 'sup',  position, shift: 'DS' },
      { employee_id: 'sicd', position: 'Supervisor Reliever', shift: 'DS' },
      { employee_id: 'adc',  position: 'Assistant Detachment Commander', shift: 'NS' },
    ]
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
    })
  }

  it.each(SUPPORT)('%s has no Handled count — a fixed post supervises nobody', (p) => {
    expect(runSupport(p).handled).toBeNull()
  })

  it.each(SUPPORT)('%s gets NO tier-derived Standard (would have been 1000 on this headcount)', (p) => {
    expect(runSupport(p).standard).toBeNull()
  })

  it.each(SUPPORT)('%s takes its Standard from the custom per-detachment amount', (p) => {
    const result = runSupport(p, { standard_override: '1750' })
    expect(result.standard).toBe('1750')
    expect(result.handled).toBeNull()   // still no headcount basis
  })

  it('grades Excess / Lacking against the custom amount like any other row', () => {
    const result = runSupport('CCTV', {
      standard_override: '1500',
      client_subsidized: '1000',
      agency_subsidized: '300',
    })
    expect(result.total_actual).toBe(1300)
    expect(result.excess_lacking).toBe(-200)
  })

  it('the same custom amount can differ per detachment — nothing is derived', () => {
    expect(runSupport('CCTV', { standard_override: '1200' }).standard).toBe('1200')
    expect(runSupport('CCTV', { standard_override: '2400' }).standard).toBe('2400')
  })

  it.each(SUPPORT)('%s ignores count_override — there is no count to override', (p) => {
    expect(runSupport(p, { count_override: 7 }).handled).toBeNull()
    expect(runSupport(p, { count_override: 7 }).standard).toBeNull()
  })

  it.each(SUPPORT)('%s does NOT reduce a DC’s handled count', (p) => {
    const siblings: SupervisorAssignment[] = [
      { employee_id: 'dc',  position: 'Detachment Commander', shift: 'DS' },
      { employee_id: 'sup', position: p,                      shift: 'DS' },
    ]
    const dc = computeAllowanceRow({
      self: siblings[0],
      siblings,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'dc', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // Total 20 − 1 (self) − 0 (support roles are not on-DAR) = 19.
    // The identical case with a Supervisor instead gives 18 — see above.
    expect(dc.handled).toBe(19)
  })

  it.each(SUPPORT)('%s does NOT reduce a same-shift Supervisor’s handled count', (p) => {
    const without: SupervisorAssignment[] = [
      { employee_id: 'spv', position: 'Supervisor', shift: 'DS' },
    ]
    const withSupport: SupervisorAssignment[] = [
      ...without,
      { employee_id: 'sup', position: p, shift: 'DS' },
    ]
    const run = (siblings: SupervisorAssignment[]) => computeAllowanceRow({
      self: siblings[0],
      siblings,
      headcount: { ds_count: 10, ns_count: 10 },
      tiers: TIERS,
      stored: { detachment_id: 'd1', employee_id: 'spv', client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null },
    })
    // Adding the support role must leave the Supervisor's figures byte-identical —
    // this is the whole point of keeping them out of ON_DAR_POSITIONS.
    expect(run(withSupport).handled).toBe(run(without).handled)
    expect(run(withSupport).standard).toBe(run(without).standard)
    expect(run(without).handled).toBe(9)
  })
})
