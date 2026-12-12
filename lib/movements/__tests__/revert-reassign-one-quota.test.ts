import { beforeEach, describe, expect, it, vi } from 'vitest'

// R1-B1 (#2139): "Reassign to an open store" spends the movement_submit token ONCE across the pre-check and step (b), in BOTH twins
// (Guard Request and Guard Movement). The bucket is stateful like consume_rate_limit (every gate call spends a token); the real
// quota-reservation module runs, and the stand-in submitMovement redeems through the SAME gateMovementSubmit the real one calls
// (submit-quota-reservation.test.ts runs the real submitMovement and proves it does).

const m = vi.hoisted(() => ({
  limit: 300,
  used: 0,
  names: [] as string[],
  reverts: 0,
  submits: 0,
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async (name: string) => {
    m.names.push(name)
    if (name !== 'movement_submit') return { allowed: true }
    m.used += 1
    return { allowed: m.used <= m.limit }
  },
  rateLimitError: () => ({ message: 'Too many requests, try again later.' }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/guard-requests/actions', () => ({
  cancelRequest: vi.fn(async () => { m.reverts += 1; return { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_duty' } }),
  unapproveRequest: vi.fn(async () => { m.reverts += 1; return { ok: true, data: { id: 'req-1' }, restoredWithoutStore: true, restoredStatus: 'on_duty' } }),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => {
  const step = () => vi.fn(async () => { m.reverts += 1; return { ok: true, restoredWithoutStore: true, restoredStatus: 'on_duty' } })
  return { cancelMovement: step(), resubmitMovement: step(), withdrawMovement: step(), returnBorrowedMovement: step() }
})
vi.mock('@/lib/movements/licence-gate', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/licence-gate')>()),
  precheckLicencePosting: vi.fn(async () => ({ ok: true, check: { mode: 'enforce', posting: false, state: 'valid', date: null, canOverride: true, blocked: false, enforced: true } })),
}))
vi.mock('@/lib/movements/submit', async () => {
  const { gateMovementSubmit } = await import('@/lib/movements/quota-reservation')
  return {
    submitMovement: vi.fn(async (_fd: FormData, o: { quotaReservation?: unknown }) => {
      const q = await gateMovementSubmit('admin-1', o.quotaReservation)
      if (!q.ok) return { ok: false, error: q.error }
      m.submits += 1
      return { ok: true, id: 'mv-new', isDuplicate: false }
    }),
  }
})
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          if (table === 'detachments') return { data: { id: 'd-open', name: 'Open Mall', status: 'operational' }, error: null }
          if (table === 'guard_requests') return { data: { id: 'req-1', subject_guard_id: 'g-1' }, error: null }
          if (table === 'guard_movement_reports') return { data: { id: 'mv-1', guard_id: 'g-1' }, error: null }
          return { data: { detachment_id: null, status: 'on_duty' }, error: null }   // the guard row after step (a): store-less, on duty (the guard-request path takes the status from step (a)'s reply, #3116 R3)
        },
      }
      return q
    },
  }),
}))

import { revertRequestAndReassign } from '@/lib/guard-requests/revert-reassign-actions'
import { revertMovementAndReassign } from '../revert-reassign-actions'

const twins = [
  ['Guard Request', () => revertRequestAndReassign({ request_id: 'req-1', kind: 'cancel', reason: null, detachmentId: 'd-open' })],
  ['Guard Movement', () => revertMovementAndReassign({ movementId: 'mv-1', kind: 'cancel', fromStatus: 'acknowledged', reason: null, detachmentId: 'd-open' })],
] as const

beforeEach(() => {
  m.limit = 300; m.used = 0; m.names = []; m.reverts = 0; m.submits = 0
})

describe.each(twins)('%s revert + reassign: ONE movement_submit token', (_name, run) => {
  it('spends exactly one movement_submit token across the pre-check and step (b)', async () => {
    expect(await run()).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.names.filter((n) => n === 'movement_submit')).toHaveLength(1)
    expect(m.used).toBe(1)
  })

  it('the LAST slot: the pre-check takes it, the revert commits AND step (b) still files (no 301st spend)', async () => {
    m.used = m.limit - 1
    expect(await run()).toMatchObject({ ok: true, outcome: 'reassigned' })
    expect(m.reverts).toBe(1)
    expect(m.submits).toBe(1)
    expect(m.used).toBe(m.limit)
  })

  it('exhausted: the whole two-step is refused up front, nothing reverted, nothing filed', async () => {
    m.used = m.limit
    expect(await run()).toEqual({ ok: false, error: 'Too many requests, try again later.' })
    expect(m.reverts).toBe(0)
    expect(m.submits).toBe(0)
  })
})
