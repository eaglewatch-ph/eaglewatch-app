import { beforeEach, describe, expect, it, vi } from 'vitest'

// 3b-1 B8: "Materialize now" on a transfer whose target store has closed. materialize_one_request raises EWT02; the admin sees the fixed
// sentence built from the parsed DETAIL, never the raw message, and nothing else runs (no notification).

const m = vi.hoisted(() => ({
  rpcError: null as Record<string, unknown> | null,
  fanOut: vi.fn(async (..._a: unknown[]) => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/guard-requests/status-transitions', () => ({ transitionStatus: vi.fn() }))
vi.mock('@/lib/guard-requests/notifications', () => ({ fanOutNotifications: (...a: unknown[]) => m.fanOut(...a) }))
vi.mock('@/lib/guard-requests/actions', () => ({ cancelRequest: vi.fn() }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<Record<string, unknown>>()), todayPHT: () => '2026-11-14' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    rpc: async () => ({ data: null, error: m.rpcError }),
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({
          data: table === 'guard_requests'
            ? { id: 'r1', status: 'approved', start_date: '2026-11-10', end_date: null, materialized_movement_id: null, request_type: 'transfer', subject_guard_id: 'g1', filing_supervisor_id: 's1', detachment_id: 'home' }
            : { status: 'on_duty' },
          error: null,
        }),
      }
      return q
    },
  }),
}))

import { GUARD_RECORD_BUSY_MESSAGE, STORE_RECORD_BUSY_MESSAGE } from '@/lib/movements/commit-messages'
import { REQUEST_CHANGED_MESSAGE } from '@/lib/guard-requests/materialize-errors'
import { materializeNow } from '../actions'

beforeEach(() => { m.rpcError = null; m.fanOut.mockClear() })

describe('materializeNow, closed target store (EWT02)', () => {
  it('maps EWT02 to the fixed sentence from the DETAIL, not the raw message, and fires no notification', async () => {
    m.rpcError = {
      code: 'EWT02',
      message: 'Cannot materialize a transfer request: the target store Alpha Mall closed on 2026-11-01. internal wording',
      details: JSON.stringify({ detachment_id: 'd1', detachment_name: 'Alpha Mall', end_date: '2026-11-01' }),
    }
    const r = await materializeNow({ request_id: 'r1' })
    expect(r).toEqual({ ok: false, error: "Alpha Mall, which closed on November 1, 2026, can't take this guard. Cancel this request and file a new transfer to an open store." })
    expect(JSON.stringify(r)).not.toContain('internal wording')
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('an EWT02 with no usable DETAIL still gets the fixed generic sentence', async () => {
    m.rpcError = { code: 'EWT02', message: 'raw', details: null }
    const r = await materializeNow({ request_id: 'r1' })
    expect(r).toMatchObject({ ok: false })
    expect((r as { error: string }).error).toContain('Cancel this request and file a new transfer to an open store.')
    expect((r as { error: string }).error).not.toContain('raw')
  })

  it.each(['55P03', '40P01', '40001', '57014'])('a rolled-back %s (store lock busy) shows the fixed busy sentence, never the database text, and fires no notification', async (code) => {
    m.rpcError = { code, message: 'canceling statement due to lock timeout' }
    const r = await materializeNow({ request_id: 'r1' })
    expect(r).toEqual({ ok: false, error: GUARD_RECORD_BUSY_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('lock timeout')
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('EWT04 (the target store row stayed locked) shows the store-busy sentence, never the database text, and fires no notification', async () => {
    m.rpcError = { code: 'EWT04', message: 'Cannot materialize request r1: the target store d1 is busy (its record is locked by another change)' }
    const r = await materializeNow({ request_id: 'r1' })
    expect(r).toEqual({ ok: false, error: STORE_RECORD_BUSY_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('d1')
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('EWT03 (the request changed while the call waited) shows the fixed reload sentence and fires no notification', async () => {
    m.rpcError = { code: 'EWT03', message: 'Cannot materialize request r1: it changed while waiting (status cancelled, materialized false)' }
    const r = await materializeNow({ request_id: 'r1' })
    expect(r).toEqual({ ok: false, error: REQUEST_CHANGED_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('status cancelled')
    expect(m.fanOut).not.toHaveBeenCalled()
  })

  it('a different error keeps today\'s behaviour (its own message)', async () => {
    m.rpcError = { code: 'P0001', message: 'Request not found: r1' }
    expect(await materializeNow({ request_id: 'r1' })).toEqual({ ok: false, error: 'Request not found: r1' })
  })
})
