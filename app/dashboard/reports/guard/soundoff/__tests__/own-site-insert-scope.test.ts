// Item 31 app side: the SA backfill checks its detachment against the DB helper viewer_scope_detachment_ids() (the same set the
// guard_soundoffs INSERT policy uses, incl. the sa_store_assignments arm), and the DB trigger refusals map to fixed copy.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
let adminFake = fakeSupabase({ tables: {} })
const requireSAScope = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))

import { createGuardSoundoffAsSA, updateGuardSoundoff } from '../actions'

const input = {
  guardId: 'g1', detachmentId: 'd-store-assigned', workDate: '2026-10-12', type: 'start' as 'start' | 'end',
  shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
}
const inserts = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
const loader = [{ data: [] }, { data: [] }, { data: [] }, { data: [] }]

function use(opts: { scope: unknown; isAdmin?: boolean; insert?: { data?: unknown; error?: unknown } }) {
  fake = fakeSupabase({
    user: { id: 'sa-1' },
    tables: {
      detachments: { select: { data: { status: 'active' } } },
      guard_soundoffs: { insert: opts.insert ?? { data: { id: 'n1' } } },
    },
    rpc: { viewer_scope_detachment_ids: opts.scope as never },
  })
  // The period-lock reads (service role): an empty neighbourhood, no DTR cells → open.
  adminFake = fakeSupabase({ tables: {
    guard_soundoffs: { select: [{ data: [], error: null }, { data: [], error: null }] },
    dtr_entries: { select: { data: [], error: null } },
  } })
  requireSAScope.mockReset()
  requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'sa-1' }, isAdmin: opts.isAdmin ?? false })
}

describe('createGuardSoundoffAsSA — own-site set from viewer_scope_detachment_ids', () => {
  it('refuses a detachment outside the rpc set', async () => {
    use({ scope: { data: ['d-other'], error: null } })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Detachment is outside your scope.')
    expect(inserts()).toHaveLength(0)
  })

  it('refuses everything when the rpc fails (fail closed)', async () => {
    use({ scope: { data: null, error: { message: 'boom' } } })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Detachment is outside your scope.')
    expect(inserts()).toHaveLength(0)
  })

  it('accepts a detachment only the rpc returns (the sa_store_assignments arm)', async () => {
    use({ scope: { data: ['d-store-assigned'], error: null } })
    expect(await createGuardSoundoffAsSA(input, '/x')).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })

  it('an admin needs no rpc', async () => {
    use({ scope: { data: [], error: null }, isAdmin: true })
    expect(await createGuardSoundoffAsSA(input, '/x')).toEqual({ ok: true })
    expect(fake.rpcCalls.filter((c) => c.fn === 'viewer_scope_detachment_ids')).toHaveLength(0)
  })

  it('maps the DB backstop soundoff_period_closed to the standard lock copy, never the raw text', async () => {
    use({
      scope: { data: ['d-store-assigned'], error: null },
      insert: { data: null, error: { code: 'P0001', message: 'soundoff_period_closed' } },
    })
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toBe('Payroll period is closed. Ask an admin to reopen it.')
  })
})

describe('updateGuardSoundoff — a refused re-point shows fixed copy', () => {
  it('maps soundoff_guard_change_refused (42501) to "You can only file sound-offs for yourself."', async () => {
    const record = { id: 'so-a', submitted_by: 'u1', filed_on_behalf: false, type: 'start', guard_id: 'g1', submitted_at: '2026-10-12T10:00:00.000Z' }
    fake = fakeSupabase({
      user: { id: 'u1' },
      tables: {
        guard_soundoffs: {
          select: [{ data: record }, ...loader] as never,
          update: { data: null, error: { code: '42501', message: 'soundoff_guard_change_refused' } },
        },
        profiles: { select: { data: { roles: [], status: 'active' } } },
        detachments: { select: [{ data: { status: 'active' } }, { data: [{ id: 'dA', name: 'A' }] }] },
      },
    })
    // #2355: the write is edit_guard_soundoff_locked on the service role, so the refusal arrives as the RPC's error.
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: { data: [], error: null },
      update: { data: null, error: { code: '42501', message: 'soundoff_guard_change_refused' } },
    } } })
    const fd = new FormData()
    fd.set('id', 'so-a'); fd.set('type', 'start'); fd.set('shift', 'NS'); fd.set('detachment_id', 'dA')
    fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', ''); fd.set('expected_type', 'start')
    const res = await updateGuardSoundoff({}, fd)
    expect(res.error).toBe('You can only file sound-offs for yourself.')
  })
})
