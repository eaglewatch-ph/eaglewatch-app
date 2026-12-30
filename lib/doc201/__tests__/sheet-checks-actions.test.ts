import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  documentEdit: vi.fn(), sectionEdit: vi.fn(), rpc: vi.fn(), line: vi.fn(), audit: vi.fn(), revalidate: vi.fn(),
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: vi.fn(), canViewSection: vi.fn(), getAdminAccess: vi.fn() }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: m.documentEdit }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: m.sectionEdit }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: m.audit }))
vi.mock('@/lib/doc201/revalidate-pages', () => ({ revalidateDoc201CopyPages: m.revalidate }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: m.rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: m.line }) }) }) }),
}))

import { acceptSheetDate, keepAppDate } from '../sheet-checks-actions'

const accept = { checkId: 7, generation: '96000000-0000-4000-8000-000000000001', sheetExpiry: '2027-03-01' }

beforeEach(() => {
  vi.clearAllMocks()
  m.documentEdit.mockResolvedValue({ ok: true, userId: 'user-1' })
  m.sectionEdit.mockResolvedValue({ ok: true })
  m.line.mockResolvedValue({ data: { employee_id: 'emp-1', sheet_expiry: '2027-03-01', closed_at: null }, error: null })
  m.audit.mockResolvedValue(undefined)
})

describe('settling a tracker sheet difference', () => {
  it('a caller without edit rights on the page is refused and nothing is called', async () => {
    m.sectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await acceptSheetDate(accept)).toEqual({ error: 'Read-only access for your classification' })
    expect(await keepAppDate({ checkId: 7 })).toEqual({ error: 'Read-only access for your classification' })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a stale answer says nothing was saved, with no audit entry', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'stale' }, error: null, status: 200 })
    const res = await acceptSheetDate(accept)
    expect(res).toEqual({ error: expect.stringContaining('changed in the app since the list was loaded, so nothing was saved') })
    expect(m.audit).not.toHaveBeenCalled()
    expect(m.revalidate).not.toHaveBeenCalled()
  })

  // The function writes the line's own date: unless it gets the date shown, a newer upload's date would be written unseen.
  it('a sheet date that moved since the list was shown is not written', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'sheet_moved' }, error: null, status: 200 })
    expect(await acceptSheetDate(accept)).toEqual({ error: expect.stringContaining('A newer upload changed the sheet date') })
    expect(m.rpc).toHaveBeenCalledWith('doc201_sheet_check_accept', expect.objectContaining({ p_expected_sheet_expiry: '2027-03-01' }))
    expect(m.audit).not.toHaveBeenCalled()
  })
})
