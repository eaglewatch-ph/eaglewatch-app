import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  read: { data: { logo_url: null }, error: null } as { data: unknown; error: null | { code?: string; message: string } },
  updateResult: { error: null, status: 204 } as { error: null | { code?: string; message: string }; status: number },
  adminThrow: null as unknown, readThrow: null as unknown, updateThrow: null as unknown,
  gate: { ok: true } as { ok: boolean; error?: string },
  updates: 0, breadcrumb: vi.fn(), revalidate: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.adminThrow) throw h.adminThrow }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => h.gate) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: () => ({ remove: async () => ({ error: null }) }) } }),
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { if (h.readThrow) throw h.readThrow; return h.read } }) }),
      update: () => ({ eq: async () => { h.updates += 1; if (h.updateThrow) throw h.updateThrow; return h.updateResult } }),
    }),
  }),
}))

import { removeClientLogo } from '../actions'

const REFUSED = 'Could not remove the logo — try again.'
const UNCERTAIN = 'Remove failed — check your connection and try again. It may already be removed.'
const FAILED = 'Remove failed — check your connection and try again.'
const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })

beforeEach(() => {
  h.read = { data: { logo_url: null }, error: null }
  h.updateResult = { error: null, status: 204 }
  h.adminThrow = null; h.readThrow = null; h.updateThrow = null; h.gate = { ok: true }; h.updates = 0
  h.breadcrumb.mockReset(); h.revalidate.mockReset()
})

describe('removeClientLogo — returned errors never carry raw database text', () => {
  it('the lookup failing → fixed sentence (a read wrote nothing: no uncertain flag), code-only breadcrumb', async () => {
    h.read = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const res = await removeClientLogo('c1')
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(h.updates).toBe(0)
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', '57014'))
  })
  it('the update refused (definite) → fixed sentence, no uncertain flag, no revalidate', async () => {
    h.updateResult = { error: { code: '42501', message: 'new row violates row-level security policy for table "clients"' }, status: 403 }
    const res = await removeClientLogo('c1')
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', '42501'))
  })
  it('a deliberate P0001 raise keeps its message', async () => {
    h.updateResult = { error: { code: 'P0001', message: 'This client logo is locked by a signed contract.' }, status: 400 }
    expect(await removeClientLogo('c1')).toEqual({ error: 'This client logo is locked by a signed contract.' })
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503],
    ['a server-shutdown code (57P01)', { code: '57P01', message: 'terminating connection due to administrator command' }, 503],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503],
  ])('the update with %s → UNCERTAIN: maybe-removed sentence + uncertain:true, raw absent, no revalidate ran', async (_n, error, status) => {
    h.updateResult = { error, status }
    const res = await removeClientLogo('c1')
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(JSON.stringify(res)).not.toContain(error.message)
    expect(h.revalidate).not.toHaveBeenCalled()
  })
  it('Client not found is unchanged (no write); success is { ok: true } and revalidates the four logo surfaces (incl. the showcase preview)', async () => {
    h.read = { data: null, error: null }
    expect(await removeClientLogo('c1')).toEqual({ error: 'Client not found' })
    expect(h.updates).toBe(0)
    h.read = { data: { logo_url: null }, error: null }
    expect(await removeClientLogo('c1')).toEqual({ ok: true })
    expect(h.revalidate).toHaveBeenCalledTimes(4)
    expect(h.revalidate).toHaveBeenCalledWith('/dashboard/admin/showcase/preview')
  })
  it('a section-edit gate that RETURNS a refusal is passed on unchanged, no write', async () => {
    h.gate = { ok: false, error: 'Read-only access for your classification' }
    expect(await removeClientLogo('c1')).toEqual({ error: 'Read-only access for your classification' })
    expect(h.updates).toBe(0)
  })
})

describe('removeClientLogo — an exception inside the action (R7)', () => {
  it('requireAdmin throwing "Forbidden: admin role required" → the permission sentence, nothing written', async () => {
    h.adminThrow = new Error('Forbidden: admin role required')
    expect(await removeClientLogo('c1')).toEqual({ error: "You don't have permission to do that." })
    expect(h.updates).toBe(0)
  })
  it('a NEXT_REDIRECT is rethrown', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.adminThrow = redirect
    await expect(removeClientLogo('c1')).rejects.toBe(redirect)
  })
  it('thrown BEFORE the update is issued (the lookup) → fixed sentence, no uncertain, raw absent', async () => {
    h.readThrow = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    const res = await removeClientLogo('c1')
    expect(res).toEqual({ error: FAILED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED')
    expect(h.updates).toBe(0)
  })
  it('thrown AT the update (the request rejects) → UNCERTAIN', async () => {
    h.updateThrow = new Error('socket hang up')
    expect(await removeClientLogo('c1')).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.updates).toBe(1)
  })
})
