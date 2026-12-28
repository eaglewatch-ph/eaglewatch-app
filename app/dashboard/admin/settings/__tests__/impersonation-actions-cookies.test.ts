import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const jar = new Map<string, string>()
  const sets: { name: string; value: string; opts?: { httpOnly?: boolean } }[] = []
  return { filterCalls: [] as unknown[][], profileFilters: [] as unknown[][], profileSelects: [] as unknown[][], profileRows: [] as Array<Record<string, unknown>>, empRows: [] as Array<Record<string, unknown>>, tables: [] as string[], empFilters: [] as unknown[][], lastTable: '', chunkedReads: 0, openRow: null as Record<string, unknown> | null, empRow: null as Record<string, unknown> | null, jar, sets, callerId: 'admin-1' as string | null, callerStatus: 'active', adminTouched: 0, claims: { sub: 'admin-1', session_id: 'sess-1' } as Record<string, unknown> | null }
})

vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => [...h.jar].map(([name, value]) => ({ name, value })),
    get: (n: string) => (h.jar.has(n) ? { name: n, value: h.jar.get(n) } : undefined),
    has: (n: string) => h.jar.has(n),
    set: (name: string, value: string, opts?: { httpOnly?: boolean }) => { h.sets.push({ name, value, opts }); h.jar.set(name, value) },
    delete: (n: string) => { h.jar.delete(n) },
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: h.callerId ? { id: h.callerId, email: 'a@x.ph' } : null } }),
      getClaims: async () => ({ data: h.claims ? { claims: h.claims } : null, error: null }),
      // Stand-in for @supabase/ssr rewriting the session cookie.
      setSession: async () => { h.jar.set('sb-abcdefghij-auth-token', 'forged'); return { error: null } },
    },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { roles: ['super_admin'], status: h.callerStatus } }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => {
  const chain: Record<string, unknown> = {}
  for (const k of ['order', 'limit', 'update']) chain[k] = () => chain
  // Filters are recorded so a test can see which ones the candidate query applied.
  for (const k of ['eq', 'neq', 'is', 'in', 'not', 'or', 'filter', 'match', 'contains']) chain[k] = (...a: unknown[]) => { h.filterCalls.push([k, ...a]); return chain }
  chain.select = (...a: unknown[]) => { h.profileSelects.push(a); return chain }
  chain.maybeSingle = async () => ({ data: h.lastTable === 'admin_impersonations' ? h.openRow : h.lastTable === 'employees' ? h.empRow : null })
  chain.insert = async () => ({})
  return {
    hasAdminClient: () => true,
    createAdminClient: () => (h.adminTouched++, {
      auth: { admin: { getUserById: async () => ({ data: { user: { id: 'target-1', email: 't@x.ph' } }, error: null }) } },
      from: (t: string) => { h.lastTable = t; return chain },
    }),
  }
})
// The paged profile and employee reads are plain loaders; stand them in so the candidate list's shape is what is tested.
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => unknown) => {
    h.filterCalls.length = 0; build()
    h.tables.push(h.lastTable)
    if (h.lastTable === 'employees') { h.empFilters = h.filterCalls.slice(); return h.empRows }
    h.profileFilters = h.filterCalls.slice(); return h.profileRows
  },
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => { h.chunkedReads++; return [] } }))
vi.mock('@/lib/impersonation/jwt', () => ({ signSupabaseJwt: async () => ({ accessToken: 'a', expiresAt: 1 }) }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: async () => undefined }))

import { createChunks } from '@supabase/ssr'
import { authStorageKey, decodeSessionUser } from '@/lib/offline/session-cookie'
import { startImpersonation, stopImpersonation, loadImpersonatableUsers, getActiveImpersonation } from '../impersonation-actions'

const b64 = (n: number) => 'eyJhbGciOiJIUzI1NiJ9'.repeat(Math.ceil(n / 20)).slice(0, n)

beforeEach(() => {
  process.env.SUPABASE_JWT_SECRET = 's'
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://abcdefghij.supabase.co'
  h.jar.clear(); h.sets.length = 0; h.profileSelects.length = 0; h.filterCalls.length = 0; h.profileFilters = []; h.profileRows = []; h.empRows = []; h.tables = []; h.empFilters = []; h.chunkedReads = 0; h.callerId = 'admin-1'; h.callerStatus = 'active'; h.adminTouched = 0; h.openRow = null; h.empRow = null; h.claims = { sub: 'admin-1', session_id: 'sess-1' }
  h.jar.set('sb-abcdefghij-auth-token.0', b64(3180))
  h.jar.set('sb-abcdefghij-auth-token.1', b64(1185))
})

describe('impersonation on staging', () => {
  it('startImpersonation refuses under staging before touching the session, the admin client or any cookie', async () => {
    // Catches: a super admin on the staging copy minting a session as another real person (a stranger's live account data) in one click.
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    try {
      await expect(startImpersonation('target-1')).resolves.toEqual({ ok: false, error: 'Impersonation is off on staging' })
      expect(h.adminTouched).toBe(0)
      expect(h.sets).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('the view-as bar lookup on pages anyone can open', () => {
  // The bar renders on /login and /staging-denied, and the backup cookie is unsigned: anyone can send one.
  const madeUp = () => h.jar.set('eaglewatch_imp_backup', JSON.stringify({ impersonatorId: 'admin-1' }))
  beforeEach(() => {
    h.openRow = { target_user_id: 'target-1', started_at: '2026-01-05T00:00:00Z' }
    h.empRow = { full_name: 'Test Guard One' }
  })

  it('a signed-out visitor with a made-up backup cookie gets null and no service-role read', async () => {
    madeUp()
    h.callerId = null
    expect(await getActiveImpersonation()).toBeNull()
    expect(h.adminTouched).toBe(0)
  })

  it('on staging a backup cookie gets null and no service-role read', async () => {
    // Catches: the staging notice page querying a database that is being restored.
    vi.stubEnv('APP_ENV', 'staging')
    vi.stubEnv('VERCEL_TARGET_ENV', 'staging')
    try {
      madeUp()
      h.callerId = 'target-1'
      expect(await getActiveImpersonation()).toBeNull()
      expect(h.adminTouched).toBe(0)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('a signed-in caller who is not the target gets null and no employee read', async () => {
    // Catches: any signed-in account with a made-up backup cookie reading who is being viewed, and since when.
    madeUp()
    h.callerId = 'someone-else'
    expect(await getActiveImpersonation()).toBeNull()
    // The open row was looked up and nothing after it, so no `employees` read.
    expect(h.lastTable).toBe('admin_impersonations')
  })

  it('the viewed session itself still gets the name', async () => {
    madeUp()
    h.callerId = 'target-1'
    expect(await getActiveImpersonation()).toEqual({ targetUserId: 'target-1', targetName: 'Test Guard One', startedAt: '2026-01-05T00:00:00Z' })
  })
})

describe('view-as backup cookie', () => {
  it('startImpersonation stores the backup in chunks that each fit a browser cookie; stopImpersonation clears them all', async () => {
    await expect(startImpersonation('target-1')).rejects.toThrow('REDIRECT:/dashboard')
    const backup = h.sets.filter((s) => s.name.startsWith('eaglewatch_imp_backup'))
    expect(backup.length).toBeGreaterThanOrEqual(2)
    for (const c of backup) {
      expect(c.name.length + encodeURIComponent(c.value).length).toBeLessThan(4096)
    }

    // The restore side: simulate the target's session, then stop.
    h.jar.set('sb-abcdefghij-auth-token', 'forged')
    h.callerId = 'target-1'
    await expect(stopImpersonation()).rejects.toThrow('REDIRECT:/dashboard/admin/settings?tab=super-admin')
    expect([...h.jar.keys()].filter((n) => n.startsWith('eaglewatch_imp_backup'))).toEqual([])
    // The admin's own chunked auth cookie came back.
    expect(h.jar.get('sb-abcdefghij-auth-token.0')).toBe(b64(3180))
    expect(h.jar.get('sb-abcdefghij-auth-token.1')).toBe(b64(1185))
  })

  it('startImpersonation clears a stale earlier backup chunk before writing the new one', async () => {
    h.jar.set('eaglewatch_imp_backup.7', 'stale')
    await expect(startImpersonation('target-1')).rejects.toThrow('REDIRECT:/dashboard')
    expect(h.jar.has('eaglewatch_imp_backup.7')).toBe(false)
  })
})

describe('Stop view-as leaves the admin signed in for the page too', () => {
  // #409: the session cookies came back httpOnly, so the browser could not read them: the account menu lost the admin's name and badge,
  // offline features closed and the browser Supabase client ran with no session until a token refresh rewrote the cookies.
  it('the restored auth cookies are readable by the page and name the admin; the backup stays httpOnly', async () => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
    const key = authStorageKey(url)
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const session = {
      access_token: `${encode({ alg: 'none' })}.${encode({ sub: 'admin-1' })}.unsigned`,
      refresh_token: 'synthetic',
      user: { id: 'admin-1', user_metadata: { filler: 'x'.repeat(3000) } },
    }
    const chunks = createChunks(key, `base64-${encode(session)}`)
    expect(chunks).toHaveLength(2)
    h.jar.clear()
    for (const c of chunks) h.jar.set(c.name, c.value)

    await expect(startImpersonation('target-1')).rejects.toThrow('REDIRECT:/dashboard')
    h.callerId = 'target-1'
    await expect(stopImpersonation()).rejects.toThrow('REDIRECT:/dashboard/admin/settings?tab=super-admin')

    // What document.cookie shows: every cookie except those last set httpOnly.
    const visible = [...h.jar]
      .filter(([name]) => h.sets.filter((s) => s.name === name).at(-1)?.opts?.httpOnly !== true)
      .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
      .join('; ')
    expect(decodeSessionUser(visible, key)).toEqual({ kind: 'user', id: 'admin-1' })

    const backup = h.sets.filter((s) => s.name.startsWith('eaglewatch_imp_backup'))
    expect(backup.length).toBeGreaterThan(0)
    expect(backup.every((s) => s.opts?.httpOnly === true)).toBe(true)
  })
})

describe('no nested impersonation', () => {
  // Super admin A viewing as super admin B must not start viewing as C: the new token would name B as the impersonator and drop A from
  // the employee edit history (#2746); the backup cookies would also be overwritten with B's forged session, so A could never restore.
  it('startImpersonation is refused while the session already carries an ew_impersonator claim, before any cookie is touched', async () => {
    h.claims = { sub: 'admin-1', session_id: 'sess-1', ew_impersonator: 'a-0' }
    h.jar.set('eaglewatch_imp_backup.0', 'original-backup')
    expect(await startImpersonation('target-1')).toEqual({ ok: false, error: 'Stop the current view-as session before starting another.' })
    expect(h.jar.get('eaglewatch_imp_backup.0')).toBe('original-backup')
    expect(h.sets).toEqual([])
    expect(h.adminTouched).toBe(0)
  })

  // A view-as token signed before #2746 has no ew_impersonator claim and stays valid for an hour; forged view-as tokens never carry a
  // session_id (lib/impersonation/jwt.ts), so a real session is positively identified by it. Without it, a nested start would overwrite
  // the backup cookies and name the first target as the operator.
  it('startImpersonation is refused for a claim set with no session_id (an older view-as token), before any cookie is touched', async () => {
    h.claims = { sub: 'admin-1' }
    h.jar.set('eaglewatch_imp_backup.0', 'original-backup')
    expect(await startImpersonation('target-1')).toEqual({ ok: false, error: 'Stop the current view-as session before starting another.' })
    expect(h.jar.get('eaglewatch_imp_backup.0')).toBe('original-backup')
    expect(h.sets).toEqual([])
    expect(h.adminTouched).toBe(0)
  })
})

describe('a non-active super admin passes no impersonation gate', () => {
  it.each(['inactive', 'pending', 'rejected'])('%s: startImpersonation is refused, no service-role client, no cookie written', async (status) => {
    h.callerStatus = status
    expect(await startImpersonation('target-1')).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
    expect(h.adminTouched).toBe(0)
    expect(h.sets).toEqual([])
  })

  it.each(['inactive', 'pending', 'rejected'])('%s: loadImpersonatableUsers returns nothing and never reads the user list', async (status) => {
    h.callerStatus = status
    expect(await loadImpersonatableUsers()).toEqual([])
    expect(h.adminTouched).toBe(0)
  })
})

describe('the candidate list keeps non-active accounts and says which they are', () => {
  // #2230: the picker lists every account on purpose (owner decision 2026-12-11); without `status` a deactivated guard looks like a live one.
  it('selects status and returns it per row, including Pending / Deactivated / Rejected', async () => {
    h.profileRows = [
      { id: 'u1', email: 'a@x.ph', roles: ['guard'], status: 'active' },
      { id: 'u2', email: 'b@x.ph', roles: ['guard'], status: 'inactive' },
      { id: 'u3', email: 'c@x.ph', roles: ['sa'], status: 'pending' },
      { id: 'u4', email: 'd@x.ph', roles: ['sa'], status: 'rejected' },
    ]
    const list = await loadImpersonatableUsers()
    // Any filter on the candidate query would hide accounts; an `.eq('status', 'active')` here would drop the non-active ones this list keeps.
    expect(h.profileFilters).toEqual([])
    expect(h.profileSelects.some((a) => /\bstatus\b/.test(String(a[0])))).toBe(true)
    expect(list.map((u) => [u.userId, u.status])).toEqual([['u1', 'active'], ['u2', 'inactive'], ['u3', 'pending'], ['u4', 'rejected']])
  })
})

describe('the candidate list reads employees by page, not per profile id', () => {
  // #287: one chunked .in() read per 50 profile ids meant ~100 simultaneous service-role reads for 5,000 accounts; employees is read in pages
  // (user_id not null) and joined in memory, so a name still lands on its account.
  it('pages employees with user_id not null and joins full names in memory, with no per-id chunked read', async () => {
    h.profileRows = [
      { id: 'u1', email: 'a@x.ph', roles: ['guard'], status: 'active' },
      { id: 'u2', email: 'b@x.ph', roles: ['guard'], status: 'active' },
    ]
    h.empRows = [{ user_id: 'u1', full_name: 'Test Guard One', employee_type: 'guard' }]
    const list = await loadImpersonatableUsers()
    expect(h.chunkedReads).toBe(0)
    expect(h.tables).toEqual(['profiles', 'employees'])
    expect(h.empFilters).toContainEqual(['not', 'user_id', 'is', null])
    expect(Object.fromEntries(list.map((u) => [u.userId, [u.fullName, u.employeeType]]))).toEqual({ u1: ['Test Guard One', 'guard'], u2: [null, null] })
  })
})
