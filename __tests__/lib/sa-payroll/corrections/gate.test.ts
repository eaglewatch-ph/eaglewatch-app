import { describe, it, expect, vi, beforeEach } from 'vitest'

// Only the access SNAPSHOT is mocked. requireAdminSectionEdit, canEditSection and the
// gate under test are all REAL, so the parity table below compares the real action gate
// with the real button-visibility mirror.
const getAdminAccess = vi.fn()
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: (...a: unknown[]) => getAdminAccess(...a),
}))
vi.mock('@/lib/auth', () => ({}))
vi.mock('@/lib/supabase/server', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

let adminAvailable = true
const ADMIN_CLIENT = { tag: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => adminAvailable),
  createAdminClient: vi.fn(() => ADMIN_CLIENT),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own = { ok: true, ids: new Set() }
const loadOwnEmployeeIds = vi.fn(async (..._a: unknown[]) => own)
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
}))

import {
  requireCorrector, requireCorrectorTier, assertNotOwnRecord, correctionControlsVisible,
  CORRECTOR_GATE_LABEL, OWN_RECORD_CORRECTION_ERROR, CORRECTION_UNAVAILABLE_ERROR, CORRECTION_NO_SA_ERROR,
} from '@/lib/sa-payroll/corrections/gate'
import { OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { RATE_LIMITS, USER_MESSAGES } from '@/lib/rate-limit/limits'
import type { AdminAccess } from '@/lib/admin-rbac/access'

const SA = 'emp-sa'
const base = (over: Partial<AdminAccess>): AdminAccess => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  isActive: true, classifications: [], managerClassifications: [], restrictions: new Set(), ...over,
})
const ADMIN = base({ roles: ['admin'], isAdmin: true, classifications: ['sa'] })

beforeEach(() => {
  getAdminAccess.mockReset().mockResolvedValue(ADMIN)
  loadOwnEmployeeIds.mockClear()
  adminAvailable = true
  own = { ok: true, ids: new Set(['emp-me']) }
})

describe('requireCorrectorTier (gate + admin client, no saId)', () => {
  it('a denied gate is returned as is and nothing else is read', async () => {
    getAdminAccess.mockResolvedValue(null)
    expect(await requireCorrectorTier()).toEqual({ ok: false, error: 'Not signed in' })
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('names the thing being corrected for a non-admin', async () => {
    getAdminAccess.mockResolvedValue(base({ roles: ['security_assistant'] }))
    expect(await requireCorrectorTier()).toEqual({ ok: false, error: `Only admins can ${CORRECTOR_GATE_LABEL}` })
  })
  it('no admin client -> unavailable message', async () => {
    adminAvailable = false
    expect(await requireCorrectorTier()).toEqual({ ok: false, error: CORRECTION_UNAVAILABLE_ERROR })
    expect(CORRECTION_UNAVAILABLE_ERROR).toBe('Corrections are unavailable right now — try again later.')
  })
  it('an allowed admin gets the actor id and the service-role client, without any own-record read', async () => {
    expect(await requireCorrectorTier()).toEqual({ ok: true, actorId: 'user-1', admin: ADMIN_CLIENT })
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
})

describe('assertNotOwnRecord', () => {
  const actor = { actorId: 'user-1', admin: ADMIN_CLIENT }
  it('reads the actor\'s own records with the service-role client', async () => {
    expect(await assertNotOwnRecord(actor, 'emp-other')).toEqual({ ok: true })
    expect(loadOwnEmployeeIds).toHaveBeenCalledWith(ADMIN_CLIENT, 'user-1')
  })
  it.each(['', undefined as unknown as string])('an empty/undefined saId fails closed (%j), before any read', async (id) => {
    expect(await assertNotOwnRecord(actor, id)).toEqual({ ok: false, error: CORRECTION_NO_SA_ERROR })
    expect(CORRECTION_NO_SA_ERROR).toBe("Couldn't identify the SA for this sound-off — try again.")
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('own lookup failure fails closed', async () => {
    own = { ok: false }
    expect(await assertNotOwnRecord(actor, 'emp-other')).toEqual({ ok: false, error: OWN_LOOKUP_ERROR })
  })
  it('the actor\'s own record is refused', async () => {
    expect(await assertNotOwnRecord(actor, 'emp-me')).toEqual({ ok: false, error: OWN_RECORD_CORRECTION_ERROR })
    expect(OWN_RECORD_CORRECTION_ERROR).toBe("You can't correct your own sound-offs — another admin has to.")
  })
})

describe('requireCorrector (the composition)', () => {
  it('gate denied -> that error, and loadOwnEmployeeIds is never called', async () => {
    getAdminAccess.mockResolvedValue(base({ roles: ['admin'], isAdmin: true, classifications: ['sa'], restrictions: new Set(['sa:reports-admin:write']) }))
    expect(await requireCorrector(SA)).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('no admin client -> unavailable, no own read', async () => {
    adminAvailable = false
    expect(await requireCorrector(SA)).toEqual({ ok: false, error: CORRECTION_UNAVAILABLE_ERROR })
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })
  it('own lookup {ok:false} -> OWN_LOOKUP_ERROR (fail closed)', async () => {
    own = { ok: false }
    expect(await requireCorrector(SA)).toEqual({ ok: false, error: OWN_LOOKUP_ERROR })
  })
  it('own.ids contains saId -> OWN_RECORD_CORRECTION_ERROR', async () => {
    own = { ok: true, ids: new Set([SA]) }
    expect(await requireCorrector(SA)).toEqual({ ok: false, error: OWN_RECORD_CORRECTION_ERROR })
  })
  it("another SA's id -> ok with actorId and admin client", async () => {
    expect(await requireCorrector(SA)).toEqual({ ok: true, actorId: 'user-1', admin: ADMIN_CLIENT })
  })
})

describe('visibility parity: requireCorrector / split pair vs correctionControlsVisible', () => {
  const rows: { name: string; access: AdminAccess | null; own: Own; expected: boolean }[] = [
    { name: 'super_admin', access: base({ roles: ['admin', 'super_admin'], isAdmin: true, isSuperAdmin: true }), own: { ok: true, ids: new Set() }, expected: true },
    { name: 'department_manager', access: base({ roles: ['admin', 'department_manager'], isAdmin: true, isDepartmentManager: true }), own: { ok: true, ids: new Set() }, expected: true },
    { name: 'admin without a restriction', access: ADMIN, own: { ok: true, ids: new Set() }, expected: true },
    { name: 'admin with reports-admin:write restriction', access: base({ roles: ['admin'], isAdmin: true, classifications: ['sa'], restrictions: new Set(['sa:reports-admin:write']) }), own: { ok: true, ids: new Set() }, expected: false },
    { name: 'admin with reports-admin:all restriction', access: base({ roles: ['admin'], isAdmin: true, classifications: ['sa'], restrictions: new Set(['sa:reports-admin:all']) }), own: { ok: true, ids: new Set() }, expected: false },
    { name: 'admin restricted on sa but also holds an unrestricted classification (hr)', access: base({ roles: ['admin'], isAdmin: true, classifications: ['sa', 'hr'], restrictions: new Set(['sa:reports-admin:write']) }), own: { ok: true, ids: new Set() }, expected: true },
    { name: 'non-admin SA', access: base({ roles: ['security_assistant'] }), own: { ok: true, ids: new Set() }, expected: false },
    { name: 'non-admin with an sa classification (passes canEditSection, is not admin tier)', access: base({ roles: ['supervisor'], classifications: ['sa'] }), own: { ok: true, ids: new Set() }, expected: false },
    { name: 'non-admin supervisor', access: base({ roles: ['supervisor'] }), own: { ok: true, ids: new Set() }, expected: false },
    { name: 'admin whose own record is the SA', access: ADMIN, own: { ok: true, ids: new Set([SA]) }, expected: false },
    { name: 'admin, own lookup failed', access: ADMIN, own: { ok: false }, expected: false },
    { name: 'null access', access: null, own: { ok: true, ids: new Set() }, expected: false },
  ]

  it.each(rows)('$name', async ({ access, own: o, expected }) => {
    getAdminAccess.mockResolvedValue(access)
    own = o
    const composed = await requireCorrector(SA)
    const tier = await requireCorrectorTier()
    const split = tier.ok ? await assertNotOwnRecord(tier, SA) : tier
    const visible = correctionControlsVisible({ access, saId: SA, own: o })
    expect(composed.ok).toBe(visible)
    expect(split.ok).toBe(visible)
    expect(visible).toBe(expected)
  })
})

describe('empty saId parity', () => {
  it('requireCorrector and the mirror both refuse an empty saId', async () => {
    expect((await requireCorrector('')).ok).toBe(false)
    expect(correctionControlsVisible({ access: ADMIN, saId: '', own: { ok: true, ids: new Set() } })).toBe(false)
  })
})

describe('audit kinds and rate limit', () => {
  it('the five correction actions exist, are namespaced and unique', () => {
    const a = AUDIT_ACTIONS.sa_payroll
    const kinds = [a.correction_requested, a.correction_applied, a.correction_rejected, a.correction_cancelled, a.correction_reverted]
    expect(kinds).toEqual([
      'sa_payroll.correction_requested', 'sa_payroll.correction_applied', 'sa_payroll.correction_rejected',
      'sa_payroll.correction_cancelled', 'sa_payroll.correction_reverted',
    ])
    expect(new Set(kinds).size).toBe(5)
  })
  it('every AUDIT_ACTIONS value is unique across the whole registry', () => {
    const all = Object.values(AUDIT_ACTIONS).flatMap((g) => Object.values(g as Record<string, string>))
    expect(new Set(all).size).toBe(all.length)
  })
  it('sa_payroll_correction is 120 per hour (previews count; owner Q3) and has a user message', () => {
    expect(RATE_LIMITS.sa_payroll_correction).toEqual({ limit: 120, windowSeconds: 3600 })
    expect(USER_MESSAGES.sa_payroll_correction).toBe("You've applied many corrections in the last hour. Please wait a moment and try again.")
  })
})
