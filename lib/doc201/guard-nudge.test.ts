import { describe, it, expect } from 'vitest'
import { decideGuardNudges, GUARD_NUDGE_RENUDGE_DAYS, type GuardNudgeRecord } from './guard-nudge'

const TODAY = '2026-08-05'
function rec(over: Partial<GuardNudgeRecord>): GuardNudgeRecord {
  return {
    recordId: 'r1', employeeId: 'e1', docLabel: 'NBI Clearance',
    expiryDate: '2026-07-01', pendingRenewalId: null, lastNudgedAt: null,
    userIds: ['u1'], ...over,
  }
}

describe('decideGuardNudges', () => {
  it('nudges an expired doc never nudged before', () => {
    const out = decideGuardNudges([rec({})], TODAY)
    expect(out.size).toBe(1)
    const n = out.get('e1')!
    expect(n.expiredCount).toBe(1)
    expect(n.expiringCount).toBe(0)
    expect(n.recordIds).toEqual(['r1'])
    expect(n.userIds).toEqual(['u1'])
  })
  it('counts expiring-soon (within 30d) separately', () => {
    const out = decideGuardNudges([rec({ expiryDate: '2026-08-20' })], TODAY)
    expect(out.get('e1')!.expiringCount).toBe(1)
  })
  it('skips ok docs, pending docs, and account-less guards', () => {
    expect(decideGuardNudges([rec({ expiryDate: '2027-01-01' })], TODAY).size).toBe(0)
    expect(decideGuardNudges([rec({ pendingRenewalId: 'sub1' })], TODAY).size).toBe(0)
    expect(decideGuardNudges([rec({ userIds: [] })], TODAY).size).toBe(0)
  })
  it('respects the 14-day re-nudge cadence per record', () => {
    const recent = decideGuardNudges([rec({ lastNudgedAt: '2026-08-01T00:00:00Z' })], TODAY)
    expect(recent.size).toBe(0)
    const stale = decideGuardNudges([rec({ lastNudgedAt: '2026-07-01T00:00:00Z' })], TODAY)
    expect(stale.size).toBe(1)
    expect(GUARD_NUDGE_RENUDGE_DAYS).toBe(14)
  })
  it('aggregates multiple docs into one nudge per guard', () => {
    const out = decideGuardNudges([
      rec({ recordId: 'r1', docLabel: 'NBI Clearance' }),
      rec({ recordId: 'r2', docLabel: 'Drug Test', expiryDate: '2026-08-20' }),
    ], TODAY)
    expect(out.size).toBe(1)
    const n = out.get('e1')!
    expect(n.expiredCount).toBe(1)
    expect(n.expiringCount).toBe(1)
    expect(n.recordIds).toEqual(['r1', 'r2'])
    expect(n.docLabels).toEqual(['NBI Clearance', 'Drug Test'])
  })
  it('a recently-nudged doc does not gate a NEWLY eligible doc, but only eligible records are stamped/counted', () => {
    const out = decideGuardNudges([
      rec({ recordId: 'r1', lastNudgedAt: '2026-08-01T00:00:00Z' }), // cooling down
      rec({ recordId: 'r2', docLabel: 'Drug Test' }),                 // fresh
    ], TODAY)
    const n = out.get('e1')!
    expect(n.recordIds).toEqual(['r2'])
    expect(n.expiredCount).toBe(1)
  })
})

describe('toGuardNudgeRecords — the resignation letter is never nudged (#2607)', () => {
  const row = (id: string, key: string) => ({
    id, employee_id: 'e1', expiry_date: '2026-07-01', pending_renewal_id: null, guard_last_nudged_at: null,
    document_types: { key, label: key }, employees: { status: 'on_duty', user_id: 'u1', linked_user_ids: null },
  })
  it('a letter plus an expired NBI: only the NBI is counted and stamped', async () => {
    const { toGuardNudgeRecords } = await import('./guard-nudge')
    const records = toGuardNudgeRecords([row('letter', 'resignation_letter'), row('nbi', 'nbi_clearance')], new Set())
    const out = decideGuardNudges(records, TODAY)
    expect(out.get('e1')!.recordIds).toEqual(['nbi'])
    expect(out.get('e1')!.expiredCount).toBe(1)
  })
})
