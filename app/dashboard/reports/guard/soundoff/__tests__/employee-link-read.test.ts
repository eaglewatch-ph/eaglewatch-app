// #2096: submitGuardSoundoff is an offline replay handler ('guard-soundoff'). Its employees lookup used to drop the read error, so a
// transient failure answered "No … record found" (permanent on replay). A failed read is now "could not verify" (retryAfter);
// a genuine no-link keeps its message.
import { describe, it, expect, vi } from 'vitest'

let employeesRes: { data: unknown; error: unknown; status?: number } = { data: null, error: null }
// The employee_type list the lookup filtered on (null = no .in('employee_type', …) was applied).
let typeFilter: string[] | null = null
const openStartGuards: string[] = []

// Every filter returns the chain. The terminals resolve the scripted employees answer: awaiting the chain yields every
// scripted row; maybeSingle/single yield the first one (what .limit(1) over the ordered rows returns).
const chain = (): unknown => new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'in') return (col: string, vals: string[]) => { if (col === 'employee_type') typeFilter = vals; return chain() }
    if (prop === 'then') return (res: (v: unknown) => void) => res(employeesRes)
    if (prop === 'maybeSingle' || prop === 'single') {
      return async () => ({ ...employeesRes, data: Array.isArray(employeesRes.data) ? (employeesRes.data[0] ?? null) : employeesRes.data })
    }
    return () => chain()
  },
})

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => chain(),
    // my_open_start: records which employee row the action filed under; the open Start ends the submit early.
    rpc: async (_fn: string, args: { p_guard: string }) => {
      openStartGuards.push(args.p_guard)
      return { data: [{ id: 's1', submitted_at: '2026-12-15T00:00:00.000Z', shift: 'DS', detachment_id: null }], error: null }
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => chain() }), hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', () => ({
  requireSAScope: vi.fn(),
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds: async () => null,
}))

import { submitGuardSoundoff } from '../actions'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'

const fd = () => { const f = new FormData(); f.set('type', 'start'); return f }

describe('submitGuardSoundoff: employee-link read failure', () => {
  it('a linked supervisor (employee_type supervisor) is not refused as "not linked"', async () => {
    typeFilter = null
    employeesRes = { data: [{ id: 'sup-1', detachment_id: null, user_id: 'u1', employee_type: 'supervisor' }], error: null, status: 200 }
    await submitGuardSoundoff({}, fd())
    // The lookup must admit supervisor rows: otherwise a linked Detachment Commander is told to ask an admin to link their account.
    expect(typeFilter).toContain('supervisor')
  })
  it('a login primary on a supervisor row and an alias on a guard row files under the supervisor row', async () => {
    openStartGuards.length = 0
    // Rows arrive in type order (guard first), as the query's ORDER BY gives them; the login owns only the supervisor row.
    employeesRes = {
      data: [
        { id: 'guard-row', detachment_id: null, user_id: 'someone-else', employee_type: 'guard' },
        { id: 'sup-row', detachment_id: null, user_id: 'u1', employee_type: 'supervisor' },
      ],
      error: null, status: 200,
    }
    const f = fd(); f.set('detachment_id', 'det-1')
    await submitGuardSoundoff({}, f)
    // The form page and offline identity resolve the primary row first; the action must too, or a Start is filed against another person's row.
    expect(openStartGuards).toEqual(['sup-row'])
  })
  it('an alias on two eligible rows with no own row is refused as ambiguous, never filed on either', async () => {
    openStartGuards.length = 0
    employeesRes = {
      data: [
        { id: 'guard-row', detachment_id: null, user_id: 'p1', employee_type: 'guard' },
        { id: 'sup-row', detachment_id: null, user_id: 'p2', employee_type: 'supervisor' },
      ],
      error: null, status: 200,
    }
    const f = fd(); f.set('detachment_id', 'det-1')
    const res = await submitGuardSoundoff({}, f)
    // Offline identity seeds no employee for this login; the action must not pick a row the form page and the offline form would not.
    expect(res).toEqual({ error: 'More than one employee record linked to your account. Ask an admin to fix the duplicate links.' })
    expect(isAccountNotLinkedError((res as { error: string }).error)).toBe(true)
    expect(openStartGuards).toEqual([])
  })
  it('a Supabase error on the employees read is retryable, not "No employee record linked"', async () => {
    employeesRes = { data: null, error: { message: 'db down', code: '57P01' } }
    expect(await submitGuardSoundoff({}, fd())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
  })
  it('a dead connection (status 0) is retryable', async () => {
    employeesRes = { data: null, error: null, status: 0 }
    expect(await submitGuardSoundoff({}, fd())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
  })
  it('a genuine no-link keeps its message, without retryAfter', async () => {
    employeesRes = { data: null, error: null, status: 200 }
    expect(await submitGuardSoundoff({}, fd())).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
})
