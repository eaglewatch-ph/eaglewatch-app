// R6-B1: ias_records_biometric_source_live_uniq refuses a second live biometric case for one violation. unvoidIas's own "newer active case" check runs in the app and can
// race a new escalation; when the database refuses the reopen (23505) the reviewer must get the same fixed message, never the raw constraint text.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const s: { updateError: unknown; dup: number } = { updateError: null, dup: 0 }
const updates: unknown[] = []

vi.mock('@/lib/admin-rbac/access', () => ({
  requireDisciplineEditor: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
  requireDisciplineViewer: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: {} })) }))
vi.mock('@/lib/reports/filing-gates', () => ({ gateIasIncidentEdit: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(),
  AUDIT_ACTIONS: { ias: { edit: 'e', void: 'v', unvoid: 'u' } },
}))
vi.mock('@/lib/ias/blotter', () => ({ formatBlotterCase: () => 'BC-2026-0001' }))
vi.mock('@/lib/ias/void-cleanup', () => ({ planVoidCleanup: vi.fn() }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({ recordFilingBestEffort: vi.fn(), iasRef: (id: string) => id }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      let op = 'select'
      const q: any = {
        select: () => q,
        update: (patch: unknown) => { op = 'update'; updates.push(patch); return q },
        neq: () => q, is: () => q, eq: () => q,
        maybeSingle: async () => ({ data: { id: 'ias-old', guard_id: 'g1', source_type: 'biometric_violation', incident_when: 'w', voided_at: '2026-12-01T00:00:00Z' }, error: null }),
        then: (res: (v: unknown) => unknown) => Promise.resolve(op === 'update' ? { error: s.updateError } : { count: s.dup, error: null }).then(res),
      }
      return q
    },
  }),
}))

import { unvoidIas } from '../correction-actions'

beforeEach(() => { s.updateError = null; s.dup = 0; updates.length = 0 })

describe('unvoidIas: the live-case unique index', () => {
  it('answers a 23505 from the reopen with the fixed "newer active case" sentence, not the constraint text', async () => {
    s.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "ias_records_biometric_source_live_uniq"' }
    const r = await unvoidIas({ iasId: 'ias-old', reason: 'reopen' })
    expect(r).toEqual({ ok: false, error: 'A newer active case already covers this — resolve that one before un-voiding.' })
  })

  it('still reopens when nothing blocks it', async () => {
    expect(await unvoidIas({ iasId: 'ias-old', reason: 'reopen' })).toEqual({ ok: true })
    expect(updates).toEqual([{ voided_at: null, voided_by: null, void_reason: null }])
  })
})
