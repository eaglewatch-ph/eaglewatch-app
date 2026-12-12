import { describe, it, expect, vi, beforeEach } from 'vitest'
import { findTierCrossings } from '@/lib/allowance/tier-crossing'

const write = vi.fn()
vi.mock('@/lib/allowance/compute', () => ({ computeAllowanceForWrite: (id: string) => write(id) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (a: unknown) => notifyAdmins(a) }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: () => ({}) }))

import { formatAllowance } from '@/lib/allowance/format'
import { snapshotStandards, notifyAfterIDOFWrite } from '@/lib/allowance/tier-crossing-orchestrator'

const r = (det: string, emp: string, standard: string | null, pool: unknown = null) => ({ detachment_id: det, employee_id: emp, full_name: `N ${emp}`, standard, pool })
let phase: 'before' | 'after'
beforeEach(() => {
  vi.clearAllMocks(); phase = 'before'
  write.mockImplementation(async (id: string) => id === 'sub'
    ? { mainId: 'main', mainName: 'Omega Main', rows: [r('sub', 'dc', null, { kind: 'counted-on-main' }), r('sub', 'other', '600'), r('main', 'dc', phase === 'before' ? '2000' : '3000')] }
    : { mainId: null, mainName: null, rows: [r(id, 'x', phase === 'before' ? '600' : '1000')] })
})

describe('findTierCrossings keys by (detachment, person)', () => {
  it('the same person on two detachments does not collide', () => {
    const before = [{ detachment_id: 'main', employee_id: 'dc', full_name: 'D', standard: '2000' }, { detachment_id: 'sub', employee_id: 'dc', full_name: 'D', standard: '600' }]
    const after = [{ detachment_id: 'main', employee_id: 'dc', full_name: 'D', standard: '3000' }, { detachment_id: 'sub', employee_id: 'dc', full_name: 'D', standard: '600' }]
    expect(findTierCrossings(before, after)).toEqual([{ detachment_id: 'main', employee_id: 'dc', full_name: 'D', old_standard: '2000', new_standard: '3000' }])
  })
})

describe('tier-crossing hooks on a pool', () => {
  it('an IDOF write on a SUB re-checks the MAIN\'s supervisors from one load per snapshot and notifies when one crosses', async () => {
    const before = await snapshotStandards({}, 'sub')
    expect(write).toHaveBeenCalledTimes(1)
    expect(before.find((s) => s.detachment_id === 'sub' && s.employee_id === 'dc')).toBeUndefined()   // counted-on-main rows carry no Standard
    phase = 'after'
    await notifyAfterIDOFWrite({}, 'sub', before, { op: 'update', detachmentName: 'Sub Site' })
    expect(write).toHaveBeenCalledTimes(2)
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const arg = notifyAdmins.mock.calls[0][0]
    expect(arg.payload.crossings).toEqual([expect.objectContaining({ employee_id: 'dc', detachment_id: 'main', old_standard: '2000', new_standard: '3000' })])
    expect(arg.body).toContain('Omega Main')
  })
  it('an unpooled detachment behaves as before: a plain bullet without a detachment suffix', async () => {
    const before = await snapshotStandards({}, 'solo')
    phase = 'after'
    await notifyAfterIDOFWrite({}, 'solo', before, { op: 'create', detachmentName: 'Solo' })
    // Exact text: one plain bullet, no detachment suffix, no pool clause.
    expect(notifyAdmins.mock.calls[0][0].body).toBe(
      '1 supervisor crossed a tier because the headcount changed. Review the Supervisors tab — stored Client / Agency amounts are unchanged, ' +
      `so Excess / Lacking has shifted by the difference.\n• N x: ${formatAllowance('600')} → ${formatAllowance('1000')}`,
    )
  })
  it('a failed load degrades to "no snapshot" and logs, never breaking the IDOF save', async () => {
    write.mockRejectedValue(new Error('down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await snapshotStandards({}, 'sub')).toEqual([])
    expect(spy).toHaveBeenCalled(); spy.mockRestore()
  })
})
