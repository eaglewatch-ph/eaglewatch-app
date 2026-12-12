import { describe, it, expect, vi, beforeEach } from 'vitest'

// getAdminAccess must grant nothing to a profile that is not 'active' (a deactivated admin whose session and
// middleware's 60s profile cookie are still warm). The DB refuses such an actor via is_active_user(); this is the
// app half of the same rule.

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const profile = vi.hoisted(() => ({ current: null as Record<string, unknown> | null, readFailed: false }))
const restrictionReads = vi.hoisted(() => ({ n: 0 }))

vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'u1' }),
  getMyProfile: async () => profile.current,
  getMyProfileRead: async () => ({ profile: profile.current, readFailed: profile.readFailed }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: async () => {
        restrictionReads.n++
        return { data: [{ classification: 'accounting', section_key: 'reports-admin', restricted_action: 'write' }] }
      },
    }),
  }),
}))

import { getAdminAccess, canViewSection, canEditSection } from '@/lib/admin-rbac/access'

function adminProfile(status: string, roles = ['admin']) {
  return { id: 'u1', full_name: 'A', email: 'a@x', roles, admin_classifications: ['operations'], manager_classifications: ['operations'], status }
}

beforeEach(() => {
  profile.current = null
  profile.readFailed = false
  restrictionReads.n = 0
})

describe('getAdminAccess — profile status', () => {
  it('an active admin keeps roles and classifications', async () => {
    profile.current = adminProfile('active')
    const access = await getAdminAccess()
    expect(access?.isAdmin).toBe(true)
    expect(access?.classifications).toEqual(['operations'])
    expect(canEditSection(access, 'reports-admin')).toBe(true)
  })

  it.each(['inactive', 'pending', 'rejected'])('a %s admin gets no roles, classifications or section access', async (status) => {
    profile.current = adminProfile(status)
    const access = await getAdminAccess()
    expect(access).not.toBeNull()             // still "a session": callers read null as signed out
    expect(access?.roles).toEqual([])
    expect(access?.isAdmin).toBe(false)
    expect(access?.classifications).toEqual([])
    expect(access?.managerClassifications).toEqual([])
    expect(canViewSection(access, 'reports-admin')).toBe(false)
    expect(canEditSection(access, 'reports-admin')).toBe(false)
  })

  it('an inactive super admin does not bypass classification', async () => {
    profile.current = adminProfile('inactive', ['admin', 'super_admin'])
    const access = await getAdminAccess()
    expect(access?.isSuperAdmin).toBe(false)
    expect(canViewSection(access, 'anything')).toBe(false)
  })

  it('a profile with no status (missing column) is treated as not active', async () => {
    profile.current = { ...adminProfile('active'), status: undefined }
    expect((await getAdminAccess())?.isAdmin).toBe(false)
  })
})

// The section gates (require.ts) pass a non-admin straight through because the action's own role gate authorizes
// them. An inactive session's roles are [] so it looks exactly like a non-admin — it must be refused first.
const redirectMock = vi.hoisted(() => vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }))
vi.mock('next/navigation', () => ({ redirect: redirectMock }))

import {
  requireSectionEdit, requireSectionView, assertSectionView, requireAdminSectionEdit,
  passesSectionView, requireSectionViewPage, INACTIVE_ACCOUNT_ERROR, PROFILE_READ_RETRY,
} from '@/lib/admin-rbac/require'

describe('section gates — inactive session', () => {
  const rolesCases: Array<[string, string[]]> = [
    ['admin', ['admin']],
    ['super_admin', ['admin', 'super_admin']],
    ['plain supervisor', ['supervisor']],
  ]
  const cases = ['inactive', 'pending', 'rejected'].flatMap((status) =>
    rolesCases.map(([label, roles]) => [status, label, roles] as const),
  )

  it('exposes isActive on the snapshot', async () => {
    profile.current = adminProfile('active')
    expect((await getAdminAccess())?.isActive).toBe(true)
    profile.current = adminProfile('inactive')
    expect((await getAdminAccess())?.isActive).toBe(false)
  })

  it.each(cases)('a %s %s is refused by every section gate', async (status, _label, roles) => {
    profile.current = adminProfile(status, roles)
    const edit = await requireSectionEdit('reports-admin')
    expect(edit).toEqual({ ok: false, error: INACTIVE_ACCOUNT_ERROR })
    expect(await requireSectionView('reports-admin')).toEqual({ ok: false, error: INACTIVE_ACCOUNT_ERROR })
    expect(await requireAdminSectionEdit('reports-admin', 'do things')).toEqual({ ok: false, error: INACTIVE_ACCOUNT_ERROR })
    await expect(assertSectionView('reports-admin')).rejects.toThrow(INACTIVE_ACCOUNT_ERROR)
    const access = await getAdminAccess()
    expect(passesSectionView(access!, 'reports-admin')).toBe(false)
    await expect(requireSectionViewPage('reports-admin')).rejects.toThrow('REDIRECT:/pending')
    expect(redirectMock).toHaveBeenLastCalledWith('/pending')
  })

  it('an ACTIVE non-admin still passes the edit and view gates (regression guard)', async () => {
    profile.current = adminProfile('active', ['supervisor'])
    expect((await requireSectionEdit('reports-admin')).ok).toBe(true)
    expect((await requireSectionView('reports-admin')).ok).toBe(true)
    expect(passesSectionView((await getAdminAccess())!, 'reports-admin')).toBe(true)
  })

  it('a genuinely inactive account does not carry the read-failure flag', async () => {
    profile.current = adminProfile('inactive')
    expect((await getAdminAccess())?.profileReadFailed).toBe(false)
  })
})

// A profile read that ERRORED (transient) leaves no profile, which looks like a non-active account to the gates above.
// It must still fail closed, but be reported as retryable (retryAfter, no 'not active' wording): filing-gates already
// treats a failed role read that way, and the offline replay handler retries only a result carrying retryAfter.
describe('section gates — failed profile read', () => {
  beforeEach(() => {
    profile.current = null
    profile.readFailed = true
  })

  it('the snapshot fails closed and flags the failed read', async () => {
    const access = await getAdminAccess()
    expect(access).not.toBeNull()
    expect(access).toMatchObject({ isActive: false, isAdmin: false, roles: [], profileReadFailed: true })
    expect(passesSectionView(access!, 'reports-admin')).toBe(false)
  })

  it('requireSectionEdit and requireAdminSectionEdit return the retryable result, not the inactive message', async () => {
    const edit = await requireSectionEdit('reports-admin')
    expect(edit).toEqual({ ok: false, ...PROFILE_READ_RETRY })
    expect(edit).toMatchObject({ retryAfter: expect.any(Number) })
    expect((edit as { error: string }).error).not.toBe(INACTIVE_ACCOUNT_ERROR)
    expect(await requireAdminSectionEdit('reports-admin', 'do things')).toEqual({ ok: false, ...PROFILE_READ_RETRY })
  })

  it('requireSectionView returns the retryable result, and assertSectionView throws it without a Forbidden prefix', async () => {
    const view = await requireSectionView('reports-admin')
    expect(view).toEqual({ ok: false, ...PROFILE_READ_RETRY })
    expect((view as { error: string }).error).not.toBe(INACTIVE_ACCOUNT_ERROR)
    await expect(assertSectionView('reports-admin')).rejects.toThrow(PROFILE_READ_RETRY.error)
    await expect(assertSectionView('reports-admin')).rejects.not.toThrow(/Forbidden/)
  })

  it('requireSectionViewPage throws (error boundary) instead of sending the user to /pending', async () => {
    redirectMock.mockClear()
    await expect(requireSectionViewPage('reports-admin')).rejects.toThrow(PROFILE_READ_RETRY.error)
    expect(redirectMock).not.toHaveBeenCalled()
  })

  it('a missing row with NO read error (signed in, no profile) stays the refused-account path', async () => {
    profile.readFailed = false
    expect(await requireSectionEdit('reports-admin')).toEqual({ ok: false, error: INACTIVE_ACCOUNT_ERROR })
    await expect(requireSectionViewPage('reports-admin')).rejects.toThrow('REDIRECT:/pending')
  })
})
