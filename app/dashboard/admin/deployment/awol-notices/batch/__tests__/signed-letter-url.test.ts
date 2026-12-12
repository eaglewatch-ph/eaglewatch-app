import { describe, it, expect, vi, beforeEach } from 'vitest'

// getSignedLetterUrl mints a signed URL with the service-role client. canViewSection also admits a profile with
// admin_classifications but no admin role, so the action must additionally require the admin tier.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSignedUrl: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  view: true,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    h.createAdmin()
    return { storage: { from: () => ({ createSignedUrl: h.createSignedUrl }) } }
  },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { awol: {} } }))
vi.mock('@/lib/awol/batch-due', () => ({ computeWhoIsDue: vi.fn(), getMondayOfWeek: vi.fn() }))
vi.mock('@/lib/awol/batch-queries', () => ({ loadDueItems: vi.fn() }))
vi.mock('@/lib/awol/letter-generate', () => ({ generateAndStoreLetter: vi.fn() }))
vi.mock('@/lib/awol/transmittal-generate', () => ({ generateAndStoreTransmittal: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/awol/deadline', () => ({ approvalDeadline: vi.fn() }))
vi.mock('@/lib/awol/discipline-link', () => ({ createIasFromAwolCase: vi.fn() }))

import { getSignedLetterUrl } from '@/app/dashboard/admin/deployment/awol-notices/batch/actions'

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue({ isAdmin: true })
  h.view = true
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
  h.createSignedUrl.mockResolvedValue({ data: { signedUrl: 'https://signed.example.test/letter' } })
})

describe('getSignedLetterUrl', () => {
  it('returns a signed URL to an admin with deployment view', async () => {
    expect(await getSignedLetterUrl('letters/a.pdf')).toBe('https://signed.example.test/letter')
    expect(h.canViewSection).toHaveBeenCalledWith({ isAdmin: true }, 'deployment')
    expect(h.createSignedUrl).toHaveBeenCalledWith('letters/a.pdf', 600)
  })

  it('returns null for a non-admin who holds deployment via classifications: no admin client is built', async () => {
    h.getAdminAccess.mockResolvedValue({ isAdmin: false })
    expect(await getSignedLetterUrl('letters/a.pdf')).toBeNull()
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSignedUrl).not.toHaveBeenCalled()
  })

  it('returns null for a signed-out caller, an admin without section access, and an empty path', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect(await getSignedLetterUrl('letters/a.pdf')).toBeNull()
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.view = false
    expect(await getSignedLetterUrl('letters/a.pdf')).toBeNull()
    expect(await getSignedLetterUrl('')).toBeNull()
    expect(h.createAdmin).not.toHaveBeenCalled()
  })
})
