import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, rpcCalls, type Filters } from '@/lib/mcdo-stores/__tests__/fake-admin'

const mocks = vi.hoisted(() => ({
  admin: null as unknown,
  gate: vi.fn(),
  roles: ['supervisor'] as string[],
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => h({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => undefined, AUDIT_ACTIONS: { mcdo_store: { update: 'u' } } }))
vi.mock('@/lib/mcdo-stores/constants', () => ({ MCDO_CLIENT_ID: 'client-mcdo', EAGLEWATCH_AGENCY: 'Eaglewatch' }))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: mocks.roles } }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin }))

import { updateMcdoStore } from '../actions'

// The action refuses ids that are not uuids before it reaches the database (isUuid).
const S1 = '51515151-0000-4000-8000-000000000001'
const D1 = 'd1d1d1d1-0000-4000-8000-000000000001'
const D2 = 'd2d2d2d2-0000-4000-8000-000000000002'

// The store save is ONE mcdo_save_store call (migration 20261127100000): it reports the link the store had before (prior_detachment_id) and the
// one it has now; the action then reads the persisted row back. `before` / `after` are those two links.
function storeAdmin(before: string | null, after: string | null) {
  return makeFakeAdmin({
    single: (t: string, _f: Filters) => {
      if (t === 'mcdo_stores') return { data: { detachment_id: after, agency: null }, error: null }
      return { data: null, error: null }
    },
    rpc: (fn: string) => fn === 'mcdo_save_store'
      ? { data: { status: 'ok', agency: null, detachment_id: after, prior_detachment_id: before, agency_changed: false }, error: null }
      : { data: 0, error: null },
  })
}
// Only the re-check calls: the save RPC is the store write itself.
const invalidations = (a: unknown) => rpcCalls(a as ReturnType<typeof makeFakeAdmin>).filter((c) => c.fn === 'invalidate_mcdo_sends')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.roles = ['supervisor']
  mocks.gate.mockResolvedValue({ ok: true })
})

describe('updateMcdoStore leaves the re-check of held sends to mcdo_save_store', () => {
  // mcdo_save_store re-decides the touched posts inside its own transaction under the app.mcdo_store_edit marker (the held ai_failed reports of the other
  // stores of a roving post survive). A second invalidate_mcdo_sends from the action runs without the marker and resets them (#2524, R1-B1).
  it('no store edit calls invalidate_mcdo_sends after the save (failure caught: store A\'s held ai_failed report reset after saving store B through the Stores page)', async () => {
    const D3 = 'd3d3d3d3-0000-4000-8000-000000000003'
    const list = (t: string) => (t === 'mcdo_roving_stores' ? { data: [{ detachment_id: D3 }], error: null } : { data: [], error: null })
    for (const [before, after, input] of [
      [D1, D1, { id: S1, patch: { rgm_email: 'rgm+synthetic@example.test' } }],
      [D1, D1, { id: S1, patch: { region: 'NCR', pc: 'PC 1' } }],
      [null, D2, { id: S1, patch: {}, detachmentId: D2, expectedDetachmentId: null }],
      [D2, null, { id: S1, patch: {}, detachmentId: null, expectedDetachmentId: D2 }],
      [D1, D2, { id: S1, patch: {}, detachmentId: D2, expectedDetachmentId: D1 }],
    ] as const) {
      mocks.admin = storeAdmin(before, after)
      expect(await updateMcdoStore(input)).toMatchObject({ ok: true })
      expect(invalidations(mocks.admin)).toEqual([])
    }
    // a roving post that lists the saved store
    mocks.admin = makeFakeAdmin({
      single: (t: string) => (t === 'mcdo_stores' ? { data: { detachment_id: null, agency: null }, error: null } : { data: null, error: null }),
      list,
      rpc: (fn: string) => fn === 'mcdo_save_store'
        ? { data: { status: 'ok', agency: null, detachment_id: null, prior_detachment_id: null, agency_changed: false }, error: null }
        : { data: 0, error: null },
    })
    expect(await updateMcdoStore({ id: S1, patch: { pc: 'PC 9' } })).toMatchObject({ ok: true })
    expect(invalidations(mocks.admin)).toEqual([])
  })
})

describe('updateMcdoStore', () => {
  it('authorization is unchanged: no permission or read-only admin → error, no RPC, no write', async () => {
    mocks.admin = storeAdmin(D1, D1)
    const a = mocks.admin as ReturnType<typeof makeFakeAdmin>
    mocks.roles = ['sa']
    expect(await updateMcdoStore({ id: S1, patch: { rgm_name: 'x' } })).toHaveProperty('error')
    mocks.roles = ['supervisor']
    mocks.gate.mockResolvedValue({ ok: false, error: 'read-only' })
    expect(await updateMcdoStore({ id: S1, patch: { rgm_name: 'x' } })).toEqual({ error: 'read-only' })
    expect(a.calls).toEqual([])
  })

  it('a rejected save (nothing to update) does not invalidate', async () => {
    mocks.admin = storeAdmin(D1, D1)
    expect(await updateMcdoStore({ id: S1, patch: {} })).toEqual({ error: 'Nothing to update.' })
    expect(invalidations(mocks.admin)).toEqual([])
  })
})
