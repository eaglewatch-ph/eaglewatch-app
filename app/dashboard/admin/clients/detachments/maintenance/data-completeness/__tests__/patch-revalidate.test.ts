import { beforeEach, describe, expect, it, vi } from 'vitest'

// patchDetachmentFields({ revalidate }) — the opt-out for a caller that router.refresh()es on
// success (the CI Email Coverage editor). The default keeps both revalidatePath calls: the
// remediation table updates optimistically, has no refresh, and relies on them.

const m = vi.hoisted(() => ({ revalidatePath: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: vi.fn() }))
// The stored values of the patched fields are read by the server's client; the login's client only writes.
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => false,
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { email: null, name: 'Alpha' }, error: null }) }) }) }),
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: async () => ({ ok: true }),
  requireSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { detachment: { data_remediation: 'detachment.data_remediation' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
  }),
}))

import { patchDetachmentFields } from '../actions'

const PAGE = '/dashboard/admin/clients/detachments/maintenance/data-completeness'
const COVERAGE = '/dashboard/admin/reports/ci-email-coverage'

beforeEach(() => { m.revalidatePath.mockClear() })

describe('patchDetachmentFields — revalidate flag', () => {
  it('default: revalidates the data-completeness page AND the coverage report', async () => {
    expect(await patchDetachmentFields('det-1', { email: 'a@b.co' })).toEqual({ ok: true })
    expect(m.revalidatePath.mock.calls.map((c) => c[0]).sort()).toEqual([COVERAGE, PAGE].sort())
  })

  it('{ revalidate: true }: same as the default', async () => {
    expect(await patchDetachmentFields('det-1', { email: 'a@b.co' }, { revalidate: true })).toEqual({ ok: true })
    expect(m.revalidatePath).toHaveBeenCalledTimes(2)
  })

  it('{ revalidate: false }: ok and no revalidatePath at all', async () => {
    expect(await patchDetachmentFields('det-1', { email: 'a@b.co' }, { revalidate: false })).toEqual({ ok: true })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('{}: an empty options object keeps the default', async () => {
    expect(await patchDetachmentFields('det-1', { email: 'a@b.co' }, {})).toEqual({ ok: true })
    expect(m.revalidatePath).toHaveBeenCalledTimes(2)
  })
})
