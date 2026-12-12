// lib/employees/document-reminder-sweep.test.ts
import { describe, it, expect, vi } from 'vitest'
import { runSweepWithDeps, toSweepRecords, type SweepDeps, type SweepRecord } from './document-reminder-sweep'

// One record already crossing its 30-day tier (not yet stamped).
const rec = (over: Partial<SweepRecord & { meta: any }> = {}) => ({
  id: 'r1', employee_id: 'e1', detachment_id: 'det-1',
  // expiry_date is 20 days after `today` below — this crosses only the 30-day
  // tier (not 60), matching this fixture's "already crossing its 30-day tier"
  // intent (crossedReminderTiers fires every tier with d<=tier, so a 60 entry
  // here would double-fire simultaneously with 30 given d=20).
  expiry_date: '2026-08-10', reminded_thresholds: [], reminder_days: [30, 7],
  meta: { label: 'SBR License', name: 'Juan Cruz', userId: 'u1', linkedUserIds: [] },
  ...over,
})

function makeDeps(over: Partial<SweepDeps> = {}): SweepDeps {
  return {
    today: '2026-07-21',
    loadRecords: vi.fn(async () => [rec()] as any),
    detachmentNames: vi.fn(async () => new Map([['det-1', 'Alpha Site']])),
    notifyAdminsDigest: vi.fn(async () => {}),
    notifySupervisorDigest: vi.fn(async () => {}),
    isPersonalDisabled: vi.fn(async () => false),
    insertPersonalCopies: vi.fn(async () => {}),
    stampThresholds: vi.fn(async () => {}),
    ...over,
  }
}

describe('runSweepWithDeps ordering contract', () => {
  it('sends the admin digest BEFORE stamping any record', async () => {
    const order: string[] = []
    const deps = makeDeps({
      notifyAdminsDigest: vi.fn(async () => { order.push('digest') }),
      stampThresholds: vi.fn(async () => { order.push('stamp') }),
    })
    await runSweepWithDeps(deps)
    expect(order).toEqual(['digest', 'stamp'])
  })

  it('a digest-phase throw aborts with ZERO stamps (clean retry next day)', async () => {
    const deps = makeDeps({ notifyAdminsDigest: vi.fn(async () => { throw new Error('resend down') }) })
    await expect(runSweepWithDeps(deps)).rejects.toThrow('resend down')
    expect(deps.stampThresholds).not.toHaveBeenCalled()
    expect(deps.insertPersonalCopies).not.toHaveBeenCalled()
  })

  it('a registry-disabled personal kind still stamps (no backlog to flood on re-enable)', async () => {
    const deps = makeDeps({ isPersonalDisabled: vi.fn(async () => true) })
    const res = await runSweepWithDeps(deps)
    expect(deps.insertPersonalCopies).not.toHaveBeenCalled()
    expect(deps.stampThresholds).toHaveBeenCalledWith('r1', [30])
    expect(res.fired).toBe(1)
  })

  it('a per-record failure leaves that record unstamped but others stamped', async () => {
    const deps = makeDeps({
      loadRecords: vi.fn(async () => [rec(), rec({ id: 'r2', employee_id: 'e2' })] as any),
      stampThresholds: vi.fn(async (id: string) => { if (id === 'r1') throw new Error('boom') }),
    })
    const res = await runSweepWithDeps(deps)
    expect(res.errors).toBe(1)
    expect(deps.stampThresholds).toHaveBeenCalledWith('r2', [30])
  })

  it('zero crossings → no digest, no supervisor digest', async () => {
    const deps = makeDeps({ loadRecords: vi.fn(async () => [rec({ expiry_date: '2027-01-01' })] as any) })
    await runSweepWithDeps(deps)
    expect(deps.notifyAdminsDigest).not.toHaveBeenCalled()
    expect(deps.notifySupervisorDigest).not.toHaveBeenCalled()
  })
})

// The security licence is owned by the licence notice sweep (lib/doc201/licence-notice-sweep.ts): a dated security_license record must never
// reach this sweep, whichever tier it would cross, while every other document type is read exactly as before.
describe('toSweepRecords — security_license is left to the licence notice sweep', () => {
  const dbRow = (id: string, key: string, status = 'active') => ({
    id, employee_id: 'e-' + id, expiry_date: '2026-08-10', reminded_thresholds: null,
    document_types: { reminder_days: [30, 7], label: key, key },
    employees: { full_name: 'Test Guard', status, detachment_id: 'det-1', user_id: null, linked_user_ids: null },
  })

  it('drops a dated security_license record and keeps the other document types', () => {
    const out = toSweepRecords([dbRow('a', 'security_license'), dbRow('b', 'nbi_clearance'), dbRow('c', 'drug_test')] as never, new Set())
    expect(out.map((r) => r.id)).toEqual(['b', 'c'])
  })

  it('a security_license record never produces a reminder through the sweep', async () => {
    const deps = makeDeps({
      loadRecords: vi.fn(async () => toSweepRecords([dbRow('a', 'security_license')] as never, new Set())),
    })
    const res = await runSweepWithDeps(deps)
    expect(res.fired).toBe(0)
    expect(deps.notifyAdminsDigest).not.toHaveBeenCalled()
    expect(deps.notifySupervisorDigest).not.toHaveBeenCalled()
    expect(deps.insertPersonalCopies).not.toHaveBeenCalled()
    expect(deps.stampThresholds).not.toHaveBeenCalled()
  })

  it('still drops inactive staff and keeps the record shape for other types', () => {
    const out = toSweepRecords([dbRow('b', 'nbi_clearance'), dbRow('d', 'nbi_clearance', 'resigned')] as never, new Set(['resigned']))
    expect(out).toEqual([{
      id: 'b', employee_id: 'e-b', detachment_id: 'det-1', expiry_date: '2026-08-10', reminded_thresholds: [], reminder_days: [30, 7],
      meta: { label: 'nbi_clearance', name: 'Test Guard', userId: null, linkedUserIds: [] },
    }])
  })
})

describe('toSweepRecords — the resignation letter is not an expiring document (#2607)', () => {
  const dbRow = (id: string, key: string) => ({
    id, employee_id: 'e-' + id, expiry_date: '2026-08-10', reminded_thresholds: null,
    document_types: { reminder_days: [30, 14, 7], label: key, key },
    employees: { full_name: 'Test Guard', status: 'active', detachment_id: 'det-1', user_id: null, linked_user_ids: null },
  })
  it('drops the letter (its last working day would otherwise send an expiry digest line) and keeps the other types', () => {
    const out = toSweepRecords([dbRow('a', 'resignation_letter'), dbRow('b', 'nbi_clearance')] as never, new Set())
    expect(out.map((r) => r.id)).toEqual(['b'])
  })
})
