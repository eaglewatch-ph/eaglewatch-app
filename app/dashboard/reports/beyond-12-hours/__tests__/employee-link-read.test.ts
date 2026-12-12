// #2096 made submitBeyond12Hours' guard lookup retryable on a failed read. Guard self-filing is now retired (supervisors file the
// report; see actions-retired.test.ts), so the action no longer reads the employee link at all: whatever that read would return, an
// old queued item gets the same final refusal, never "No Guard record" and never a retry loop.
import { describe, it, expect, vi } from 'vitest'

let employeesRes: { data: unknown; error: unknown; status?: number } = { data: null, error: null }
const from = vi.fn()

const chain = (): unknown => new Proxy({}, {
  get: (_t, prop) => (prop === 'maybeSingle' || prop === 'single' ? async () => employeesRes : () => chain()),
})

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (...args: unknown[]) => { from(...args); return chain() },
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))

import { submitBeyond12Hours } from '../actions'

const RETIRED = { error: 'Guards no longer file this report. Tell your Supervisor or SIC — they file it in EagleWatch.' }

describe('submitBeyond12Hours (retired): no employee-link read', () => {
  it.each([
    ['a Supabase error on the guard read', { data: null, error: { message: 'db down', code: '57P01' } }],
    ['a dead connection (status 0)', { data: null, error: null, status: 0 }],
    ['PGRST116 (no or ambiguous guard row)', { data: null, error: { message: '0 rows', code: 'PGRST116' } }],
  ])('%s: the final refusal, without reading employees', async (_label, res) => {
    employeesRes = res
    from.mockClear()
    expect(await submitBeyond12Hours({}, new FormData())).toEqual(RETIRED)
    expect(from).not.toHaveBeenCalled()
  })
})
