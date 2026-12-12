import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  auth: { ok: true, access: { userId: 'admin-1', isAdmin: true } } as unknown,
  allowed: true,
  rpc: vi.fn(async (..._a: unknown[]) => ({ data: 'rebuilt' as unknown, error: null as unknown })),
  revalidate: vi.fn(),
  audit: vi.fn(async (..._a: unknown[]) => {}),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => h.auth }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: h.allowed }), rateLimitError: () => ({ message: 'Too many requests' }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: h.audit }))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidate }))

import { rebuildMonthList } from './month-list-actions'

beforeEach(() => {
  h.auth = { ok: true, access: { userId: 'admin-1', isAdmin: true } }
  h.allowed = true
  h.rpc.mockReset()
  h.rpc.mockResolvedValue({ data: 'rebuilt', error: null })
  h.revalidate.mockClear()
  h.audit.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('rebuildMonthList', () => {
  it('a viewer is denied and the service-role function is never called [catches: any section viewer rewriting a saved list]', async () => {
    h.auth = { ok: false, error: 'Only admins can rebuild a month-end list' }
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: false, error: 'Only admins can rebuild a month-end list' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.revalidate).not.toHaveBeenCalled()
  })

  it('an editor calls the function with the month start and the server-side user id, then revalidates', async () => {
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: true, result: 'rebuilt' })
    expect(h.rpc).toHaveBeenCalledWith('doc201_rebuild_expired_items', { p_month: '2026-11-01', p_actor: 'admin-1' })
    expect(h.revalidate).toHaveBeenCalledWith('/dashboard/admin/deployment/expiring-files')
  })

  it.each(['not_unavailable', 'still_mismatch', 'busy'])('passes the %s result through unchanged, so "busy" is never shown as success', async (result) => {
    h.rpc.mockResolvedValue({ data: result, error: null })
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: true, result })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('an RPC error, or an answer that is not one of the four results, is a fixed-text failure (no exception text)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'secret detail' } })
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: false, error: 'Could not rebuild the list — try again.' })
    h.rpc.mockResolvedValue({ data: 'weird', error: null })
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: false, error: 'Could not rebuild the list — try again.' })
  })

  it('a malformed or pre-list month never reaches the database', async () => {
    for (const bad of ['2026-13', 'abc', '2026-1', '2026-10', '2026-11-01']) {
      expect(await rebuildMonthList(bad)).toEqual({ ok: false, error: 'Unknown month.' })
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a rate-limited editor is refused before the call', async () => {
    h.allowed = false
    expect(await rebuildMonthList('2026-11')).toEqual({ ok: false, error: 'Too many requests' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
})
