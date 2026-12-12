// #2096: the exam actions' currentEmployee — a failed employees read is "could not verify", not "no training profile is linked".
import { describe, it, expect, vi } from 'vitest'

let employeeLink: 'failed' | 'none' = 'failed'
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({})) }))
vi.mock('@/lib/auth', () => ({
  findEmployeeIdForUserRead: async () => ({ employeeId: null, readFailed: employeeLink === 'failed' }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'limited' })) }))

import { startExamAttempt } from '../actions'

describe('exam currentEmployee: employee-link read failure', () => {
  it('a failed read is the retryable message', async () => {
    employeeLink = 'failed'
    expect(await startExamAttempt('x1')).toEqual({ ok: false, error: 'Could not verify your account right now. Please try again.' })
  })
  it('a genuine no-link keeps its message', async () => {
    employeeLink = 'none'
    expect(await startExamAttempt('x1')).toEqual({ ok: false, error: 'No training profile is linked to your account.' })
  })
})
