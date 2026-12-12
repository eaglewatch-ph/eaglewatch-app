import { describe, it, expect, vi, beforeEach } from 'vitest'

// The REAL canEditSection and correctionControlsVisible; mocked: the access-snapshot loader's dependencies, the own-record lookup
// and the service-role env.
vi.mock('@/lib/auth', () => ({}))
vi.mock('@/lib/supabase/server', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
let adminAvailable = true
const ADMIN_CLIENT = { tag: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => ADMIN_CLIENT) }))
type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own
const loadOwnEmployeeIds = vi.fn(async (..._a: unknown[]) => own)
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
}))

import { loadCorrectionControls } from '@/lib/sa-payroll/corrections/controls'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const base = (over: Partial<AdminAccess>): AdminAccess => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  isActive: true, classifications: [], managerClassifications: [], restrictions: new Set(), ...over,
})
const CORRECTOR = base({ roles: ['admin'], isAdmin: true, classifications: ['sa'] })

beforeEach(() => {
  adminAvailable = true
  own = { ok: true, ids: new Set(['sa-me']) }
  loadOwnEmployeeIds.mockClear()
})

describe('loadCorrectionControls', () => {
  it('a corrector: true for every SA except their own record, with ONE own-record read for all of them', async () => {
    expect(await loadCorrectionControls(CORRECTOR, ['sa-1', 'sa-2', 'sa-me', 'sa-1'])).toEqual({ 'sa-1': true, 'sa-2': true, 'sa-me': false })
    expect(loadOwnEmployeeIds).toHaveBeenCalledTimes(1)
    expect(loadOwnEmployeeIds).toHaveBeenCalledWith(ADMIN_CLIENT, 'user-1')
  })
  it('FAILS CLOSED when the own-record lookup fails: every SA false', async () => {
    own = { ok: false }
    expect(await loadCorrectionControls(CORRECTOR, ['sa-1', 'sa-2'])).toEqual({ 'sa-1': false, 'sa-2': false })
  })
  it('FAILS CLOSED with no service-role client: every SA false and no lookup', async () => {
    adminAvailable = false
    expect(await loadCorrectionControls(CORRECTOR, ['sa-1'])).toEqual({ 'sa-1': false })
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('a viewer who cannot pass anyway (view-only restriction, non-admin, null) is all false with no read', async () => {
    const viewOnly = base({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    for (const a of [viewOnly, base({ roles: ['sa'] }), null]) {
      expect(await loadCorrectionControls(a, ['sa-1'])).toEqual({ 'sa-1': false })
    }
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('no SA ids: nothing to decide, nothing read', async () => {
    expect(await loadCorrectionControls(CORRECTOR, [])).toEqual({})
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
})
