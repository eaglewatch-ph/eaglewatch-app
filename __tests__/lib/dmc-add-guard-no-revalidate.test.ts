import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// DtrPivotTable (directly, or via AddGuardToDmcModal's onChanged) router.refresh()es
// after these actions, so none may revalidatePath (a second full render of the pivot).

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  upsertError: null as null | { message: string },
  rpcResult: { data: [{ guard_id: 'g', outcome: 'inserted' }], error: null } as { data: unknown; error: null | { message: string; code?: string } },
}))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/dmc/dar-site-guard', () => ({ darWholePeriodRefusal: vi.fn(async () => null) }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockMessage: vi.fn(() => null), periodLockState: vi.fn(async () => 'open'), getSaActionableDetachmentIds: vi.fn(async () => null) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => mocks.rpcResult }),
}))
function makeClient() {
  // status / end_date: the detachments row addGuardToDmc reads for its served-in-period check (an active store)
  const row = { roles: ['admin'], id: 'emp-9', detachment_id: 'det-1', period_end: '2026-06-15', status: 'operational', end_date: null }
  // The caller's own profiles row: the role gate reads roles together with status, and only an 'active' profile acts on them.
  const profileRow = { roles: ['admin'], status: 'active' }
  const make = (data: unknown) => {
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'limit', 'is', 'ilike', 'order']) q[m] = () => q
    q.upsert = () => ({ then: (r: (v: unknown) => unknown) => r({ error: mocks.upsertError }) })
    q.single = async () => ({ data, error: null })
    q.maybeSingle = async () => ({ data, error: null })
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [data], error: null })
    return q
  }
  return { auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, from: (table: string) => make(table === 'profiles' ? profileRow : row), rpc: async () => ({ data: true, error: null }) }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))

import { addGuardToDmc, addFreeTextGuardToDmc, removeAddedGuard } from '@/lib/dmc-add-guard'

describe('DMC add/remove guard — single render per click', () => {
  beforeEach(() => {
    mocks.revalidatePath.mockClear(); mocks.upsertError = null
    mocks.rpcResult = { data: [{ guard_id: 'g', outcome: 'inserted' }], error: null }
  })

  it('no action reaches revalidatePath (structural)', () => {
    const m = analyzeFile('lib/dmc-add-guard.ts')
    for (const a of ['addGuardToDmc', 'addFreeTextGuardToDmc', 'removeAddedGuard']) expect(m.reaches(a, 'revalidatePath'), a).toBe(false)
  })
  it('addGuardToDmc succeeds without revalidating', async () => {
    expect(await addGuardToDmc('det-1', 'g-1', '2026-06-01', '2026-06-15')).toEqual({ success: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('addFreeTextGuardToDmc succeeds without revalidating', async () => {
    expect(await addFreeTextGuardToDmc({ detachmentId: 'det-1', displayName: 'Juan Dela Cruz', periodStart: '2026-06-01', periodEnd: '2026-06-15' }))
      .toEqual({ success: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('addFreeTextGuardToDmc: an RPC error → { error, partial: true } (the roster link is inside the RPC)', async () => {
    mocks.rpcResult = { data: null, error: { message: 'boom', code: 'XX000' } }
    expect(await addFreeTextGuardToDmc({ detachmentId: 'det-1', displayName: 'Juan Dela Cruz', periodStart: '2026-06-01', periodEnd: '2026-06-15' }))
      .toEqual({ error: 'Could not add the guard right now — try again.', partial: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
  it('addGuardToDmc upsert failure is a plain error, not partial (nothing was written)', async () => {
    mocks.upsertError = { message: 'boom' }
    expect(await addGuardToDmc('det-1', 'g-1', '2026-06-01', '2026-06-15')).toEqual({ error: 'boom' })
  })
  it('removeAddedGuard succeeds without revalidating', async () => {
    expect(await removeAddedGuard('added-1')).toEqual({ success: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
