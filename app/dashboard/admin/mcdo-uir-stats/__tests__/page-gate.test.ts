import { describe, expect, it, vi, beforeEach } from 'vitest'

// R3-B3: the Overview attention list's buttons must be live only when BOTH edit gates the server actions check pass.
const access = vi.hoisted(() => ({ value: null as unknown }))
const editable = vi.hoisted(() => ({ sections: new Set<string>() }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => access.value,
  canViewSection: () => true,
  canEditSection: (_a: unknown, section: string) => editable.sections.has(section),
}))

import { gateMcdoPage } from '../page-gate'

beforeEach(() => { access.value = { isAdmin: true }; editable.sections = new Set() })

describe('gateMcdoPage canEditAttention', () => {
  it('reports-admin edit + reports-sa read-only: the page edits, the attention list does not (its actions would throw Forbidden)', async () => {
    editable.sections = new Set(['reports-admin'])
    expect(await gateMcdoPage()).toMatchObject({ ok: true, canEdit: true, canEditAttention: false })
  })

  it('both sections editable: the attention list is live', async () => {
    editable.sections = new Set(['reports-admin', 'reports-sa'])
    expect(await gateMcdoPage()).toMatchObject({ ok: true, canEdit: true, canEditAttention: true })
  })

  it('reports-sa edit alone does not enable it (the page gate is reports-admin)', async () => {
    editable.sections = new Set(['reports-sa'])
    expect(await gateMcdoPage()).toMatchObject({ ok: true, canEdit: false, canEditAttention: false })
  })
})
