import { describe, it, expect, vi, beforeEach } from 'vitest'

// verifyDmcIntegrity downloads the signed PDF with the service-role client (RLS bypass), so the section gate alone is
// not enough: canViewSection also admits a profile with admin_classifications but no admin role.
const h = vi.hoisted(() => ({
  doc: null as null | { signed_pdf_path: string | null; signed_pdf_sha256: string | null },
  sessionFrom: vi.fn(),
  createAdmin: vi.fn(),
  download: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  view: true,
}))

function docQuery() {
  const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: h.doc, error: null }) }
  return q
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: h.sessionFrom }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => {
    h.createAdmin()
    return { storage: { from: () => ({ download: h.download }) } }
  },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockMessage: vi.fn(), periodLockState: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn() }))
vi.mock('@/lib/dmc/render', () => ({
  buildDmcProps: vi.fn(), renderDmcBuffer: vi.fn(), renderBeyondTwelveBuffer: vi.fn(), renderBundleBuffer: vi.fn(),
}))
vi.mock('@/lib/dmc/line-items', () => ({ toLineItems: vi.fn(() => []) }))
vi.mock('@/lib/dmc/snapshot', () => ({ toDmcSnapshot: vi.fn(() => ({})), propsForStoredDoc: vi.fn() }))
vi.mock('@/lib/dmc/supplement', () => ({ refreshBeyondSupplement: vi.fn() }))
vi.mock('@/lib/dmc/drift-check', () => ({ runDmcDriftCheck: vi.fn() }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { previewDmc, verifyDmcIntegrity } from '@/app/dashboard/admin/manhour/dmc/actions'

const ADMIN = { isAdmin: true }
const NON_ADMIN_WITH_SECTION = { isAdmin: false }
const BYTES = Buffer.from('synthetic signed pdf bytes')

beforeEach(async () => {
  vi.clearAllMocks()
  const { createHash } = await import('node:crypto')
  h.doc = { signed_pdf_path: 'p/doc.pdf', signed_pdf_sha256: createHash('sha256').update(BYTES).digest('hex') }
  h.getAdminAccess.mockResolvedValue(ADMIN)
  h.view = true
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
  h.sessionFrom.mockImplementation(() => docQuery())
  h.download.mockResolvedValue({ data: new Blob([BYTES]), error: null })
})

describe('verifyDmcIntegrity', () => {
  it('lets an admin with DMC view verify the signed PDF through the service-role client', async () => {
    expect(await verifyDmcIntegrity('doc-1')).toEqual({ ok: true, match: true })
    expect(h.canViewSection).toHaveBeenCalledWith(ADMIN, 'manhour-dmc')
    expect(h.createAdmin).toHaveBeenCalledTimes(1)
    expect(h.download).toHaveBeenCalledWith('p/doc.pdf')
  })

  it('refuses a non-admin who only holds the section via classifications: no admin client, no download', async () => {
    h.getAdminAccess.mockResolvedValue(NON_ADMIN_WITH_SECTION)
    expect(await verifyDmcIntegrity('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.download).not.toHaveBeenCalled()
    expect(h.sessionFrom).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller and an admin without section access', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect(await verifyDmcIntegrity('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    h.getAdminAccess.mockResolvedValue(ADMIN)
    h.view = false
    expect(await verifyDmcIntegrity('doc-1')).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.download).not.toHaveBeenCalled()
  })
})

describe('previewDmc: the shared section gate also requires the admin role', () => {
  // The failure caught: canViewSection admits a profile that holds admin_classifications but no admin role (an SA kept an unrestricted
  // 'manhour' classification); the shared canViewDmc gate alone then let it render a payroll / billing PDF for its assigned detachment,
  // although the admin layout refuses that account (#3175 R3-B3).
  it('refuses a classified non-admin before anything is read or rendered', async () => {
    h.getAdminAccess.mockResolvedValue(NON_ADMIN_WITH_SECTION)
    const r = await previewDmc({ detachmentId: 'd1', clientName: 'C', periodCode: '2026-09B', periodStart: '2026-09-16', periodEnd: '2026-09-30', periodType: 'payroll' })
    expect(r).toEqual({ ok: false, error: 'Forbidden' })
    expect(h.sessionFrom).not.toHaveBeenCalled()
  })
})
