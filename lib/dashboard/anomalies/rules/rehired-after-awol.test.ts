// lib/dashboard/anomalies/rules/rehired-after-awol.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/awol/rehire-flag', async () => {
  const actual = await vi.importActual<typeof import('@/lib/awol/rehire-flag')>('@/lib/awol/rehire-flag')
  return {
    ...actual,
    listFlaggedEmployeeIds: vi.fn(),
  }
})
import { listFlaggedEmployeeIds } from '@/lib/awol/rehire-flag'
import { computeUnclearedRehires, rehiredAfterAwolRule } from './rehired-after-awol'

describe('rehiredAfterAwolRule.compute — fail-loud on query error', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns UNAVAILABLE (not a false all-clear) when the flagged-id fetch throws', async () => {
    ;(listFlaggedEmployeeIds as any).mockRejectedValue(new Error('transient query error'))
    const res = await rehiredAfterAwolRule.compute({} as any)
    expect(res.unavailable).toBe(true)
    expect(res.severity).toBe('ok')
    expect(res.count).toBe(0)
  })
})

describe('computeUnclearedRehires', () => {
  const employees = [
    { id: 'a', full_name: 'Alpha', guard_code: 'G1', status: 'on_duty' },
    { id: 'b', full_name: 'Bravo', guard_code: 'G2', status: 'new_guard' },
    { id: 'c', full_name: 'Charlie', guard_code: 'G3', status: 'awol_permanent' },
    { id: 'd', full_name: 'Delta', guard_code: 'G4', status: 'resigned' },
  ]
  it('keeps flagged non-terminal guards without a clearance tag', () => {
    const out = computeUnclearedRehires(employees, new Set(['a', 'b', 'c', 'd']), new Set())
    expect(out.map((e) => e.id).sort()).toEqual(['a', 'b']) // c/d terminal
  })
  it('tier-I statuses (new_guard) count as back-in-play', () => {
    const out = computeUnclearedRehires(employees, new Set(['b']), new Set())
    expect(out.map((e) => e.id)).toEqual(['b'])
  })
  it('any clearance tag (even resolved) removes the guard', () => {
    const out = computeUnclearedRehires(employees, new Set(['a', 'b']), new Set(['a']))
    expect(out.map((e) => e.id)).toEqual(['b'])
  })
  it('empty flagged set → empty', () => {
    expect(computeUnclearedRehires(employees, new Set(), new Set())).toEqual([])
  })
})
