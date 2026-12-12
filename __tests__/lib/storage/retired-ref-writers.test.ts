import { describe, expect, it, vi, beforeEach } from 'vitest'

// Part R wiring: a writer whose reference points at an object the nightly cleanup already retired gets SQLSTATE EW410 from the
// database. Each representative writer must turn it into the FIXED sentence (never the exception text).

const t = vi.hoisted(() => ({ dbError: null as unknown, updateSeen: [] as unknown[] }))
const EW410 = { code: 'EW410', message: 'storage_ref_retired' }
const FIXED = 'This photo was removed before the report was saved. Please take the photo again.'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: { ias: { attachExplanation: 'x', create: 'y' } } }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'u1' })),
  requireAdmin: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ insert: async () => ({ error: t.dbError }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    // ownership pre-check (movement_document_ref_owned_by): the caller owns the file, so the write reaches the database
    rpc: async () => ({ data: true, error: null }),
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) q[m] = () => q
      q.maybeSingle = async () => ({ data: { id: 'ias-1', voided_at: null } })
      q.update = (v: unknown) => { t.updateSeen.push(v); return { eq: async () => ({ error: t.dbError }) } }
      return q
    },
  }),
}))

import { fileThirdDayUpdate } from '@/app/dashboard/admin/deployment/guard-movement/forms/rbtd/decision-support-actions'
import { setIasGuardExplanation } from '@/app/dashboard/admin/discipline-cases/actions'

beforeEach(() => { t.dbError = null; t.updateSeen = [] })

describe('3rd-day update (leave_3rd_day_status.attachment_url)', () => {
  const input = {
    guardId: 'g1', parentMovementId: 'm1', reportDate: '2026-10-19', conditionUpdate: null, contactedBy: null,
    leaveType: 'sick' as const, attachmentUrl: 'photos/leave-3rd/a.jpg',
  }
  it('EW410 -> the fixed "take the photo again" text, not the exception text', async () => {
    t.dbError = EW410
    const res = await fileThirdDayUpdate(input)
    expect(res).toEqual({ ok: false, error: FIXED })
  })
  it('an unrelated database error keeps its existing shape', async () => {
    t.dbError = { code: '23503', message: 'fk violated' }
    expect(await fileThirdDayUpdate(input)).toEqual({ ok: false, error: 'fk violated' })
  })
})

describe('IAS guard explanation (ias_records.guard_explanation_url)', () => {
  it('EW410 -> the fixed text', async () => {
    t.dbError = EW410
    const res = await setIasGuardExplanation({ iasId: 'ias-1', url: 'movement-documents/ias/u1/1-e.jpg' })
    expect(res).toEqual({ ok: false, error: FIXED })
  })
  it('success still returns ok', async () => {
    expect(await setIasGuardExplanation({ iasId: 'ias-1', url: 'movement-documents/ias/u1/1-e.jpg' })).toEqual({ ok: true })
  })
})
