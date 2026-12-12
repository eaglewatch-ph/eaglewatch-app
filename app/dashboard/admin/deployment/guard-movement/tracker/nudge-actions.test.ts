// The nudge goes to the supervisors of the guard's CURRENT site (the contact the tracker row shows), not the
// site the old report was filed at (#3020): a reassigned guard's nudge must not alert the old site.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const notifySupervisors = vi.hoisted(() => vi.fn(async () => undefined))
const insert = vi.hoisted(() => vi.fn(async () => ({ error: null })))
const employeeRow = vi.hoisted(() => ({ current: null as Record<string, unknown> | null, error: null as unknown }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ insert }) }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      const data =
        table === 'guard_movement_reports' ? { id: 'm1', guard_id: 'g1', detachment_id: 'site-a' }
        : table === 'employees' ? employeeRow.current
        : null // overdue_supervisor_nudges: never nudged
      const q: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'order', 'limit']) q[k] = () => q
      q.maybeSingle = async () => ({ data, error: table === 'employees' ? employeeRow.error : null })
      return q
    },
  }),
}))

import { nudgeOverdueSupervisor } from './nudge-actions'

beforeEach(() => {
  notifySupervisors.mockClear()
  insert.mockClear()
  employeeRow.error = null
})

describe('nudgeOverdueSupervisor target site', () => {
  it('fails retryably, notifying and logging nobody, when the current-site read errors (never falls back to the old site)', async () => {
    employeeRow.current = null
    employeeRow.error = { message: 'db down' }
    const res = await nudgeOverdueSupervisor('m1')
    expect(res).toEqual({ error: expect.any(String) })
    expect(notifySupervisors).not.toHaveBeenCalled()
    expect(insert).not.toHaveBeenCalled()
  })

  it('alerts the guard\'s current site and logs it, not the report\'s old site', async () => {
    employeeRow.current = { full_name: 'Test Guard', guard_code: 'G-1', detachment_id: 'site-b' }
    const res = await nudgeOverdueSupervisor('m1')
    expect('ok' in res).toBe(true)
    expect(notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ detachmentId: 'site-b' }))
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ detachment_id: 'site-b' }))
  })

  it('falls back to the report\'s site when the guard has no current site', async () => {
    employeeRow.current = { full_name: 'Test Guard', guard_code: 'G-1', detachment_id: null }
    await nudgeOverdueSupervisor('m1')
    expect(notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ detachmentId: 'site-a' }))
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ detachment_id: 'site-a' }))
  })
})
