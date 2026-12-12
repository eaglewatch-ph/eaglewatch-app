import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2166 / hard rule h19 (kept through #2218): a refused or failed filing / edit-in-place write must never be lost silently. The audit row now
// commits INSIDE guard_request_file / guard_request_transition, so a refused audit row aborts the whole call: the user gets a fixed sentence
// and the log carries a constant message + the SQLSTATE only, never the error's .message (h14).

const m = vi.hoisted(() => ({
  rpcError: { code: '42501', message: 'new row violates row-level security policy SECRET-TEXT' } as { code: string; message: string } | null,
  consoleError: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => ({ isAdmin: true })),
  assertDetachmentAccess: vi.fn(async () => true),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('../notifications', () => ({ fanOutNotifications: vi.fn(async () => undefined), COGUARD_EXCLUDED_STATUS_IN_LIST: '(x)' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'sup-1' } } }) },
    rpc: async (name: string) => (m.rpcError
      ? { data: null, error: m.rpcError, status: 403 }
      : { data: name === 'guard_request_file' ? { id: 'req-1', status: 'pending' } : { status: 'ok' }, error: null, status: 200 }),
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        neq: () => q,
        not: () => q,
        single: async () => (table === 'guard_requests'
          ? { data: { id: 'req-1', status: 'pending', request_type: 'vacation_leave', subject_guard_id: 'g1', filing_supervisor_id: 'sup-1',
              detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-05', reason: 'family' }, error: null }
          : { data: null, error: null }),
        maybeSingle: async () => ({ data: { status: 'on_duty', detachment_id: 'd1' }, error: null }),
        then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
      }
      return q
    },
  }),
}))

import { reviseRequest, submitGuardRequest } from '../actions'
import { REQUEST_NOT_ALLOWED_MESSAGE } from '../status-transitions'

const submitInput = {
  request_type: 'vacation_leave', subject_guard_id: 'g1', detachment_id: 'd1', start_date: '2030-01-01', end_date: '2030-01-05',
  date_submitted: '2029-12-01', reason: 'family', request_letter_url: 'u', supervisor_recommendation: 'yes', supervisor_reason: null, supervisor_remarks: null,
} as const

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
  m.rpcError = { code: '42501', message: 'new row violates row-level security policy SECRET-TEXT' }
})

describe('a refused filing / edit is reported with fixed text and logged by SQLSTATE only', () => {
  it('submitGuardRequest: the refusal is returned as the fixed sentence; the log holds the constant + code, never .message', async () => {
    const r = await submitGuardRequest({ ...submitInput })
    expect(r).toEqual({ ok: false, error: REQUEST_NOT_ALLOWED_MESSAGE })
    expect(JSON.stringify(r)).not.toContain('SECRET-TEXT')
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET-TEXT')
  })

  it('submitGuardRequest: an unrecognised database error logs the constant message + code, never .message', async () => {
    m.rpcError = { code: '23505', message: 'duplicate key SECRET-TEXT' }
    const r = await submitGuardRequest({ ...submitInput })
    expect(r.ok).toBe(false)
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(m.consoleError).toHaveBeenCalledWith('[guard-requests] request write failed', { code: '23505' })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET-TEXT')
  })

  it('submitGuardRequest: no log and ok when the call succeeds', async () => {
    m.rpcError = null
    const r = await submitGuardRequest({ ...submitInput })
    expect(r).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(m.consoleError).not.toHaveBeenCalled()
  })

  it('reviseRequest (pending edit-in-place): the refusal is returned as the fixed sentence, nothing in the log carries .message', async () => {
    const r = await reviseRequest({ request_id: 'req-1', start_date: '2030-01-02', end_date: '2030-01-06', reason: 'family' })
    expect(r).toEqual({ ok: false, error: REQUEST_NOT_ALLOWED_MESSAGE })
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET-TEXT')
  })

  it('reviseRequest: ok and no log when the call succeeds', async () => {
    m.rpcError = null
    const r = await reviseRequest({ request_id: 'req-1', start_date: '2030-01-02', end_date: '2030-01-06', reason: 'family' })
    expect(r).toEqual({ ok: true, data: { id: 'req-1' } })
    expect(m.consoleError).not.toHaveBeenCalled()
  })
})
