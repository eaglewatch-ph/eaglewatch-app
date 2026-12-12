import { beforeEach, describe, expect, it, vi } from 'vitest'

// The expired-licence duty block in the Guard Request server actions (plan 2026-11-17-licence-duty-block, Task 5): approving a transfer for an
// expired / no-date person, and "Materialize now" refused by the trigger. Each case names the production failure it catches.
const m = vi.hoisted(() => ({
  precheck: { mode: 'enforce', posting: true, state: 'expired', licence_expiry_date: '2026-03-05', can_override: true } as Record<string, unknown> | null,
  precheckError: null as Record<string, unknown> | null,
  rpcError: null as Record<string, unknown> | null,
  transition: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, requestId: 'r1' })),
  rpcCalls: [] as string[],
  reqStatus: 'pending',
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/guard-requests/status-transitions', () => ({ transitionStatus: (...a: unknown[]) => m.transition(...a) }))
vi.mock('@/lib/guard-requests/notifications', () => ({ fanOutNotifications: vi.fn(async () => undefined) }))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: vi.fn() }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<Record<string, unknown>>()), todayPHT: () => '2026-11-14' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    rpc: async (fn: string) => {
      m.rpcCalls.push(fn)
      if (fn === 'licence_posting_precheck') return { data: m.precheck, error: m.precheckError }
      return { data: null, error: m.rpcError }
    },
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: { status: 'on_duty' }, error: null }),
        single: async () => ({
          data: table === 'guard_requests'
            ? { id: 'r1', status: m.reqStatus, start_date: '2026-11-10', end_date: null, materialized_movement_id: null, request_type: 'transfer', subject_guard_id: 'g1', filing_supervisor_id: 's1', detachment_id: 'home', admin_note: null }
            : { status: 'on_duty' },
          error: null,
        }),
      }
      return q
    },
  }),
}))

import { approveRequest, materializeNow } from '../actions'

const expected = { start_date: '2026-11-10', end_date: null, reason: null }
const approve = (extra: Record<string, unknown> = {}) =>
  approveRequest({ request_id: 'r1', admin_assigned_detachment_id: 'dest', expected, ...extra } as never)

beforeEach(() => {
  m.precheck = { mode: 'enforce', posting: true, state: 'expired', licence_expiry_date: '2026-03-05', can_override: true }
  m.precheckError = null
  m.rpcError = null
  m.rpcCalls.length = 0
  m.reqStatus = 'pending'
  m.transition.mockClear()
})

describe('approveRequest: transfer of an expired person', () => {
  it('a Deployment editor is asked first (nothing approved) and the reply carries the box flag [an editor never offered the override]', async () => {
    const r = await approve()
    expect(r).toMatchObject({ ok: false, licenceBlocked: { unprovable: false, state: 'expired', date: '2026-03-05', canOverride: true } })
    expect((r as { error: string }).error).toContain('Licence expired on 5 Mar 2026')
    expect(m.transition).not.toHaveBeenCalled()
  })

  it('the reason is forwarded to guard_request_transition (trimmed) and the action never writes an override itself [a TS-only authority]', async () => {
    const r = await approve({ licenceOverrideReason: '  renewal filed  ' })
    expect(r).toMatchObject({ ok: true })
    expect(m.transition).toHaveBeenCalledTimes(1)
    expect(m.transition.mock.calls[0][0]).toMatchObject({ toStatus: 'approved', licenceOverrideReason: 'renewal filed' })
    expect(m.rpcCalls).not.toContain('licence_request_override_set')
  })

  it('a non-editor approves without any prompt or reason (the nightly run blocks and notices) [an approval refused by a friendly check the database does not make]', async () => {
    m.precheck = { ...m.precheck, can_override: false }
    expect(await approve()).toMatchObject({ ok: true })
    expect((m.transition.mock.calls[0][0] as Record<string, unknown>).licenceOverrideReason).toBeUndefined()
  })

  it('"approve without override" skips the prompt and sends no reason; report mode and a failed pre-check never block an approval', async () => {
    expect(await approve({ skipLicenceOverride: true })).toMatchObject({ ok: true })
    m.precheck = { ...m.precheck, mode: 'report' }
    expect(await approve()).toMatchObject({ ok: true })
    m.precheck = null
    m.precheckError = { code: '57014' }
    expect(await approve()).toMatchObject({ ok: true })
    expect(m.transition).toHaveBeenCalledTimes(3)
  })
})

describe('materializeNow: EWL01 from the trigger', () => {
  it('maps the trigger\'s fixed sentence, never other database text [raw message reaching the admin]', async () => {
    m.reqStatus = 'approved'
    m.rpcError = { code: 'EWL01', message: 'Licence expired on 5 Mar 2026' }
    expect(await materializeNow({ request_id: 'r1' })).toEqual({ ok: false, error: 'Licence expired on 5 Mar 2026' })
    m.rpcError = { code: 'EWL01', message: 'internal detail: employees row abc' }
    const r = await materializeNow({ request_id: 'r1' })
    expect((r as { error: string }).error).not.toContain('internal detail')
    expect((r as { error: string }).error).toContain('security licence')
  })
})
