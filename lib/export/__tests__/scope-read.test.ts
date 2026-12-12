import { describe, it, expect } from 'vitest'
import { loadViewerRoles, ScopeReadError } from '@/lib/export/scope-read'

// A deactivated / pending / rejected profile keeps its stored roles, so the export scope must not read them as the
// viewer's roles: it gets exactly what a role-less viewer gets. A failed read still throws (never "no roles").
function supabaseWith(res: { data: unknown; error?: { message: string } | null; status?: number }) {
  return { from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ error: null, ...res }) }) }) }) }
}

describe('loadViewerRoles', () => {
  it('returns the stored roles of an active profile', async () => {
    const sb = supabaseWith({ data: { roles: ['sa', 'supervisor'], status: 'active' } })
    expect(await loadViewerRoles(sb, 'u1')).toEqual(['sa', 'supervisor'])
  })
  it.each([['inactive'], ['pending'], ['rejected']])('returns no roles for a %s profile that still stores admin-tier roles', async (status) => {
    const sb = supabaseWith({ data: { roles: ['admin', 'super_admin', 'department_manager'], status } })
    expect(await loadViewerRoles(sb, 'u1')).toEqual([])
  })
  it('returns no roles for a missing profile row', async () => {
    expect(await loadViewerRoles(supabaseWith({ data: null }), 'u1')).toEqual([])
  })
  it('a failed profile read still throws, distinct from "no roles"', async () => {
    const sb = supabaseWith({ data: null, error: { message: 'down' } })
    await expect(loadViewerRoles(sb, 'u1')).rejects.toBeInstanceOf(ScopeReadError)
  })
})
