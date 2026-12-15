// #2096: submitGuardSoundoff is an offline replay handler ('guard-soundoff'). Its employees lookup used to drop the read error, so a
// transient failure answered "No … record found" (permanent on replay). A failed read is now "could not verify" (retryAfter);
// a genuine no-link keeps its message.
import { describe, it, expect, vi } from 'vitest'

let employeesRes: { data: unknown; error: unknown; status?: number } = { data: null, error: null }
// The employee_type list the lookup filtered on (null = no .in('employee_type', …) was applied).
let typeFilter: string[] | null = null

// Every filter returns the chain; the terminals resolve the scripted employees answer.
const chain = (): unknown => new Proxy({}, {
  get: (_t, prop) => {
    if (prop === 'in') return (col: string, vals: string[]) => { if (col === 'employee_type') typeFilter = vals; return chain() }
    return prop === 'maybeSingle' || prop === 'single' ? async () => employeesRes : () => chain()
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

const fd = () => { const f = new FormData(); f.set('type', 'start'); return f }

describe('submitGuardSoundoff: employee-link read failure', () => {
  it('a linked supervisor (employee_type supervisor) is not refused as "not linked"', async () => {
    typeFilter = null
    employeesRes = { data: { id: 'sup-1', detachment_id: null }, error: null, status: 200 }
    await submitGuardSoundoff({}, fd())
    // The lookup must admit supervisor rows: otherwise a linked Detachment Commander is told to ask an admin to link their account.
    expect(typeFilter).toContain('supervisor')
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
