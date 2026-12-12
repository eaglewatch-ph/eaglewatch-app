import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// Route handlers skip the segment layout. requireAdminSection admits a profile with admin_classifications but no admin
// role, and the IDOF history/yearly CSV and the augmentation evidence PDF read through the service-role client
// (RLS bypass), so each must also require the admin tier.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSession: vi.fn(),
  requireAdminSection: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('next/navigation', () => ({ redirect: h.redirect }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => {
    h.createAdmin()
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    h.createSession()
    throw new Error('stop: past the gate')
  },
}))

import { GET as idofExport } from '../export/route'
import { GET as augmentationPdf } from '../augmentation/[id]/export-pdf/route'

const redirectError = (to: string) =>
  Object.assign(new Error(`NEXT_REDIRECT:${to}`), { digest: `NEXT_REDIRECT;replace;${to};307;` })

beforeEach(() => {
  vi.clearAllMocks()
  h.redirect.mockImplementation((to: string) => {
    throw redirectError(to)
  })
})

const CASES = [
  ['idof export', 'clients', () => idofExport(new NextRequest('http://localhost/export?year=2026'))],
  [
    'augmentation export-pdf',
    'reports-admin',
    () => augmentationPdf(new Request('http://localhost/pdf'), { params: Promise.resolve({ id: 'r1' }) }),
  ],
] as const

describe.each(CASES)('%s route', (_name, section, run) => {
  it('redirects a classified non-admin to /dashboard before any client is constructed', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false })
    await expect(run()).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin gets past the gate and reaches the service-role client', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const outcome = await run().then((r) => r.status, (e: Error) => e.message)
    expect(outcome).not.toContain('NEXT_REDIRECT')
    expect(h.requireAdminSection).toHaveBeenCalledWith(section)
    expect(h.createAdmin).toHaveBeenCalled()
  })
})
