import { describe, it, expect } from 'vitest'
import { EMPLOYEE_TIERS, tierForStatus, statusesForTier, aggregateTierCounts, type EmployeeTierId } from './tiers'

describe('EMPLOYEE_TIERS', () => {
  it('has the 4 tiers in display order with terminal last + collapsed', () => {
    expect(EMPLOYEE_TIERS.map((t) => t.id)).toEqual(['in_process', 'active', 'temp_inactive', 'perm_inactive'])
    expect(EMPLOYEE_TIERS.find((t) => t.id === 'perm_inactive')!.terminal).toBe(true)
  })
})

describe('tierForStatus', () => {
  it('maps representative statuses to the right tier', () => {
    expect(tierForStatus('new_guard')).toBe('in_process')
    expect(tierForStatus('on_duty')).toBe('active')
    expect(tierForStatus('borrowed')).toBe('active')
    expect(tierForStatus('issued_assignment_order')).toBe('active')
    expect(tierForStatus('on_vacation_leave')).toBe('temp_inactive')
    expect(tierForStatus('suspended')).toBe('temp_inactive')
    expect(tierForStatus('reserve')).toBe('temp_inactive')
    expect(tierForStatus('resigned')).toBe('perm_inactive')
    expect(tierForStatus('deceased')).toBe('perm_inactive')
  })
  it('returns null for an unknown status', () => {
    expect(tierForStatus('not_a_status')).toBeNull()
  })
})

describe('statusesForTier', () => {
  it('round-trips: every status in a tier maps back to it', () => {
    for (const tier of EMPLOYEE_TIERS) {
      for (const s of statusesForTier(tier.id)) {
        expect(tierForStatus(s)).toBe(tier.id)
      }
    }
  })
})

describe('aggregateTierCounts', () => {
  it('sums per-status counts into tier totals (unknown statuses ignored)', () => {
    const counts = aggregateTierCounts([
      { status: 'on_duty', total: 1846 },
      { status: 'new_guard', total: 5 },
      { status: 'for_interview', total: 19 },
      { status: 'resigned', total: 4384 },
      { status: 'deceased', total: 34 },
      { status: 'mystery', total: 99 },
    ])
    expect(counts.in_process).toBe(24)
    expect(counts.active).toBe(1846)
    expect(counts.perm_inactive).toBe(4418)
    expect(counts.temp_inactive).toBe(0)
  })
})
