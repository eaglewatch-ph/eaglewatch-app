// Owner decision 2026-10-01: the SA Payroll Approval queue, the DMC detail page
// and the Compliance, Open duties and Corrections pages — plus the SA incomplete duties drill page under
// /dashboard/admin/anomalies (same real gate, because its drift read uses the service role) — are ADMIN-ONLY. A non-admin (every SA and field
// supervisor carries the `supervisor` role) is sent to their own SA payroll
// page; an admin whose classification cannot VIEW reports-admin keeps the
// "Not authorised." treatment.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const redirect = vi.fn((url: string) => { throw new Error(`NEXT_REDIRECT:${url}`) })
vi.mock('next/navigation', () => ({
  redirect: (u: string) => redirect(u),
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('next/link', () => ({ default: () => null }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

// Pre-fix the pages read the role straight off `profiles`; keep that path alive
// (a supervisor / an admin) so the test fails on the BEHAVIOUR, not on a crash.
let legacyRoles: string[] = ['supervisor']
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'user-1' })),
  requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })),
}))
const chain: any = new Proxy(function () {}, {
  get: (_t, p) => {
    if (p === 'then') return undefined
    if (p === 'single' || p === 'maybeSingle') return async () => ({ data: { roles: legacyRoles }, error: null })
    return () => chain
  },
  apply: () => chain,
})
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: () => chain, auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } })) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => false), createAdminClient: vi.fn(() => ({ from: () => chain })) }))

import QueuePage from '@/app/dashboard/reports/admin/sa-payroll/page'
import DetailPage from '@/app/dashboard/reports/admin/sa-payroll/[id]/page'
import CompliancePage from '@/app/dashboard/reports/admin/sa-payroll/compliance/page'
import OpenDutiesPage from '@/app/dashboard/reports/admin/sa-payroll/open-duties/page'
import CorrectionsPage from '@/app/dashboard/reports/admin/sa-payroll/corrections/page'
import SaIncompleteDutiesDrillPage from '@/app/dashboard/admin/anomalies/sa-incomplete-duties/page'

const SA_PAGE = '/dashboard/reports/securityassistant/payroll'

const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(), ...o,
})

const pages: [string, () => Promise<unknown>][] = [
  ['queue', () => QueuePage({ searchParams: Promise.resolve({}) })],
  ['detail', () => DetailPage({ params: Promise.resolve({ id: 'dmc-1' }) })],
  ['compliance', () => CompliancePage({ searchParams: Promise.resolve({}) })],
  ['open-duties', () => OpenDutiesPage({ searchParams: Promise.resolve({}) })],
  ['corrections', () => CorrectionsPage({ searchParams: Promise.resolve({}) })],
  ['sa-incomplete-duties drill', () => SaIncompleteDutiesDrillPage({ searchParams: Promise.resolve({}) })],
]

describe('SA payroll pages are admin-only', () => {
  beforeEach(() => { redirect.mockClear(); legacyRoles = ['supervisor'] })

  for (const [name, render] of pages) {
    it(`${name}: a non-admin supervisor is redirected to their own SA payroll page`, async () => {
      access = mk({ roles: ['supervisor'], isAdmin: false })
      legacyRoles = ['supervisor']
      await expect(render()).rejects.toThrow(`NEXT_REDIRECT:${SA_PAGE}`)
      expect(redirect).toHaveBeenCalledWith(SA_PAGE)
    })

    it(`${name}: an SA carrying supervisor + security_assistant is redirected too`, async () => {
      access = mk({ roles: ['security_assistant', 'supervisor'], isAdmin: false })
      legacyRoles = ['security_assistant', 'supervisor']
      await expect(render()).rejects.toThrow(`NEXT_REDIRECT:${SA_PAGE}`)
    })

    it(`${name}: an admin whose classification is denied reports-admin sees "Not authorised." (no redirect)`, async () => {
      access = mk({
        roles: ['admin'], isAdmin: true, classifications: ['accounting'],
        restrictions: new Set(['accounting:reports-admin:all']),
      })
      legacyRoles = ['admin']
      const out = JSON.stringify(await render())
      expect(redirect).not.toHaveBeenCalled()
      expect(out).toContain('Not authorised.')
    })

    it(`${name}: a signed-out visitor goes to /login`, async () => {
      access = null
      await expect(render()).rejects.toThrow('NEXT_REDIRECT:/login')
    })
  }
})
