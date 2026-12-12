import { describe, it, expect, vi, beforeEach } from 'vitest'

const findEmployeeIdForUser = vi.fn()
// authorizeDmcSubmit uses the throwing resolver: a swallowed read error must not look like "no SA record".
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserOrThrow: (...a: unknown[]) => findEmployeeIdForUser(...a) }))
const requireAdminSectionEdit = vi.fn()
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => requireAdminSectionEdit(...a) }))

import { authorizeDmcSubmit, DMC_AUTHORITY_UNCONFIRMED } from '@/lib/sa-payroll/dmc-write-authority'

function supabaseWithRoles(roles: string[] | null, status = 'active') {
  return {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: roles ? { roles, status } : null, error: null })) })),
      })),
    })),
  }
}
const SA_ROLES = ['guard', 'supervisor', 'sa'] // the real default for every SA account

describe('authorizeDmcSubmit', () => {
  beforeEach(() => { findEmployeeIdForUser.mockReset(); requireAdminSectionEdit.mockReset() })

  it('lets an SA (real role array, supervisor bit included) submit its own DMC', async () => {
    findEmployeeIdForUser.mockResolvedValue('emp-1')
    const r = await authorizeDmcSubmit(supabaseWithRoles(SA_ROLES) as never, 'user-1', 'emp-1')
    expect(r).toEqual({ ok: true, elevated: false })
    expect(requireAdminSectionEdit).not.toHaveBeenCalled()
  })

  it("refuses an SA submitting another SA's DMC even though it carries the supervisor role", async () => {
    findEmployeeIdForUser.mockResolvedValue('emp-1')
    const r = await authorizeDmcSubmit(supabaseWithRoles(SA_ROLES) as never, 'user-1', 'emp-2')
    expect(r).toEqual({ ok: false, reason: 'not_own', error: 'You can only submit your own payroll.' })
  })

  it('refuses a field supervisor with no SA record', async () => {
    findEmployeeIdForUser.mockResolvedValue(null)
    const r = await authorizeDmcSubmit(supabaseWithRoles(['guard', 'supervisor']) as never, 'user-4', 'emp-1')
    expect(r).toEqual({ ok: false, reason: 'no_sa_record', error: 'No Security Assistant record is linked to your account.' })
  })

  it('lets an admin with reports-admin edit submit on behalf of another SA', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: {} })
    findEmployeeIdForUser.mockResolvedValue(null)
    const r = await authorizeDmcSubmit(supabaseWithRoles(['admin']) as never, 'user-9', 'emp-1')
    expect(r).toEqual({ ok: true, elevated: true })
    expect(requireAdminSectionEdit).toHaveBeenCalledWith('reports-admin', expect.any(String))
  })

  it.each([['super_admin'], ['department_manager']])('a %s-only profile (no legacy "admin" bit) reaches the reports-admin gate', async (role) => {
    findEmployeeIdForUser.mockResolvedValue(null)
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: {} })
    const r = await authorizeDmcSubmit(supabaseWithRoles([role]) as never, 'user-9', 'emp-1')
    expect(requireAdminSectionEdit).toHaveBeenCalledWith('reports-admin', expect.any(String))
    expect(r).toEqual({ ok: true, elevated: true })
  })

  it('a super_admin-only profile is still refused when the gate denies it', async () => {
    findEmployeeIdForUser.mockResolvedValue(null)
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'no' })
    const r = await authorizeDmcSubmit(supabaseWithRoles(['super_admin']) as never, 'user-9', 'emp-1')
    expect(r).toEqual({ ok: false, reason: 'not_authorised', error: 'Not authorised to submit SA payroll.' })
  })

  it('treats an admin submitting their OWN DMC as the owner (allowed, not elevated)', async () => {
    findEmployeeIdForUser.mockResolvedValue('emp-7')
    const r = await authorizeDmcSubmit(supabaseWithRoles(['sa', 'admin']) as never, 'user-7', 'emp-7')
    expect(r).toEqual({ ok: true, elevated: false })
  })

  // A deactivated / pending / rejected profile keeps its stored roles: refused exactly like a role-less one.
  it.each([['inactive'], ['pending'], ['rejected']])('a %s admin-tier profile is not elevated: it gets the role-less answer and never reaches the admin gate', async (status) => {
    for (const role of ['admin', 'super_admin', 'department_manager']) {
      findEmployeeIdForUser.mockResolvedValue('emp-1')
      const r = await authorizeDmcSubmit(supabaseWithRoles([role], status) as never, 'user-9', 'emp-2')
      expect(r).toEqual({ ok: false, reason: 'not_own', error: 'You can only submit your own payroll.' })
      findEmployeeIdForUser.mockResolvedValue(null)
      expect(await authorizeDmcSubmit(supabaseWithRoles([role], status) as never, 'user-9', 'emp-2'))
        .toEqual({ ok: false, reason: 'no_sa_record', error: 'No Security Assistant record is linked to your account.' })
    }
    expect(requireAdminSectionEdit).not.toHaveBeenCalled()
  })

  it('refuses an admin whose classification denies reports-admin edit', async () => {
    findEmployeeIdForUser.mockResolvedValue(null)
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const r = await authorizeDmcSubmit(supabaseWithRoles(['admin']) as never, 'user-9', 'emp-1')
    expect(r).toEqual({ ok: false, reason: 'not_authorised', error: 'Not authorised to submit SA payroll.' })
  })

  it.each([
    ['a status-0 network failure', { data: null, error: null, status: 0 }],
    ['a returned error', { data: null, error: { message: 'x' }, status: 500 }],
  ])('a profile read that fails (%s) is "could not confirm", never read as a profile with no roles', async (_n, res) => {
    findEmployeeIdForUser.mockResolvedValue(null)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => res }) }) }) }
    const r = await authorizeDmcSubmit(sb as never, 'user-9', 'emp-1')
    expect(logged).toHaveBeenCalledWith('[sa-payroll] dmc authority profile read failed', expect.anything())
    logged.mockRestore()
    expect(r).toEqual({ ok: false, reason: 'unconfirmed', error: expect.stringMatching(/could not confirm/i) })
    expect(requireAdminSectionEdit).not.toHaveBeenCalled()
  })

  it('an employees read error fails closed: unconfirmed, never elevated, admin gate and profile read never reached', async () => {
    findEmployeeIdForUser.mockRejectedValue(new Error('connection reset secret-detail'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = supabaseWithRoles(['admin'])
    const r = await authorizeDmcSubmit(sb as never, 'user-9', 'emp-1')
    const loggedText = JSON.stringify(logged.mock.calls)
    logged.mockRestore()
    expect(r).toEqual({ ok: false, reason: 'unconfirmed', error: DMC_AUTHORITY_UNCONFIRMED })
    expect(requireAdminSectionEdit).not.toHaveBeenCalled()
    expect(sb.from).not.toHaveBeenCalled()
    expect(loggedText).not.toContain('secret-detail') // constant text only (h14)
  })
})
