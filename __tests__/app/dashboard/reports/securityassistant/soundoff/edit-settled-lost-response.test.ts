// FU-10 (Codex C1), caller level: the admin Edit of an SA sound-off must REFUSE when the window reads lose their
// response ({ data: null, error: null, status: 0 }), and write nothing. Since the sound-off guards the reads are the canonical row set
// the duty engine judges (guard-prepare); a lost response must never read as "no sound-offs" and let the RPC run.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
const readSaPeriods = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
const lostAdmin = vi.hoisted(() => {
  // every chained call returns the chain; awaiting it resolves a LOST response
  const chain: Record<string, unknown> = new Proxy({}, {
    get: (_t, prop) => (prop === 'then'
      ? (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null, status: 0 }).then(res)
      : () => chain),
  })
  return { from: () => chain, rpc }
})

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => lostAdmin }))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'sa1',
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'u1', isAdmin: true } }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' } },
}))
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  readSaPeriods,
}))

import { updateSASoundoff } from '@/app/dashboard/reports/securityassistant/soundoff/actions'

const RECORD = { id: 'r1', submitted_by: 'u1', status: 'on_duty', sa_id: 'sa1', type: 'start', submitted_at: '2026-05-10T03:00:00Z' }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  readSaPeriods.mockReset().mockResolvedValue({
    ok: true,
    periods: [{ id: 'p1', period_code: '0926', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 1 }],
  })
  fake = fakeSupabase({
    tables: {
      sa_soundoffs: { select: { data: RECORD }, update: { error: null } },
      profiles: { select: { data: { status: 'active', roles: ['super_admin'] } } },
    },
  })
})

it('an admin Edit refuses (couldn\'t check) when the settled-window read loses its response, and writes nothing', async () => {
  const fd = new FormData()
  fd.set('id', 'r1')
  fd.set('entry_type', 'start')
  fd.set('shift', 'DS')
  fd.set('version', 'v-1')
  const res = await updateSASoundoff({}, fd)
  expect(res).toEqual({ error: expect.stringMatching(/Couldn.t read this SA|Sound-offs changed/) })
  expect(rpc).not.toHaveBeenCalled()
  expect(fake.calls.filter((c) => c.table === 'sa_soundoffs' && c.op === 'update')).toHaveLength(0)
})
