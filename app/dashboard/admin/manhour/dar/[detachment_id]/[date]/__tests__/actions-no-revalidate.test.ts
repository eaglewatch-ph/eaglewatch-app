// One render per click: saveDARDraft / submitDAR (DARForm.performSave) and
// recordReliefCoverage (ReliefCoverageDialog -> DARForm onSaved) are each
// followed by router.refresh() on success, so a revalidatePath here rendered the
// DAR page twice. amendDAR has no caller, so it keeps its revalidate.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const revalidatePath = vi.hoisted(() => vi.fn())
const results = vi.hoisted(() => ({ map: {} as Record<string, unknown> }))

function chain(key: string): any {
  const c: any = new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        return (res: any, rej: any) => Promise.resolve(results.map[key] ?? { data: null, error: null }).then(res, rej)
      }
      return () => c
    },
  })
  return c
}
const client = {
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  from: (t: string) => ({
    select: () => chain(`${t}.select`),
    insert: () => chain(`${t}.insert`),
    upsert: () => chain(`${t}.upsert`),
    update: () => chain(`${t}.update`),
    delete: () => chain(`${t}.delete`),
  }),
}

vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client, hasAdminClient: () => true }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'audit.action' }) }),
}))
vi.mock('@/lib/notifications/facts-lookup', () => ({
  lookupEmployeeName: vi.fn().mockResolvedValue('Guard'),
  lookupDetachmentName: vi.fn().mockResolvedValue('Det'),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: () => ({}) }))
vi.mock('@/lib/notifications/coverage-snapshot', () => ({ coverageSnapshot: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/dar/submit-core', () => ({
  performDarSubmit: vi.fn().mockResolvedValue({ ok: true }),
  buildRows: () => [],
  resolveEmployeeId: vi.fn().mockResolvedValue('emp-1'),
}))
vi.mock('@/lib/dar/schedule-plan', () => ({
  loadSchedulePlan: vi.fn().mockResolvedValue(null),
  isFromSchedule: () => false,
}))
vi.mock('@/lib/movements/submit', () => ({
  submitMovement: vi.fn().mockResolvedValue({ ok: true, id: 'mv-1' }),
}))

import { saveDARDraft, submitDAR, recordReliefCoverage } from '../actions'
import { submitMovement } from '@/lib/movements/submit'

const saveInput = { detachmentId: 'd1', workDate: '2026-10-01', rows: [], handover: [], lateReason: null } as any

beforeEach(() => {
  vi.clearAllMocks()
  results.map = {}
})

describe('DAR actions never revalidatePath (callers router.refresh())', () => {
  it('saveDARDraft', async () => {
    results.map['dar_entries.select'] = { count: 0, error: null }
    results.map['dar_entries.upsert'] = { error: null }
    expect(await saveDARDraft(saveInput)).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('submitDAR', async () => {
    expect(await submitDAR(saveInput)).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('recordReliefCoverage', async () => {
    results.map['dar_entries.select'] = {
      data: { id: 'e1', detachment_id: 'd1', work_date: '2026-10-01', post_id: 'p1', shift: 'day' }, error: null,
    }
    results.map['employees.select'] = { data: { detachment_id: 'd2' }, error: null }   // the relief guard's current store (the action derives the source from it)
    const r = await recordReliefCoverage({
      darEntryId: 'e1', reliefGuardId: 'g1', sourcePostId: null,
      reliefDispatchedAt: null, reliefExpectedAt: null, reliefArrivedAt: '2026-10-01T08:00:00+08:00',
      reliefDepartedAt: null, notes: null,
    })
    expect(r).toEqual({ ok: true })
    expect(revalidatePath).not.toHaveBeenCalled()
    // The relief movement it files must not revalidate either (submitMovement
    // defaults to revalidating guard-movement + roster).
    expect(submitMovement).toHaveBeenCalledTimes(1)
    expect(vi.mocked(submitMovement).mock.calls[0][1]).toMatchObject({ revalidate: false, gatedBy: 'manhour', reliefCoverage: expect.any(Object) })
  })
})
