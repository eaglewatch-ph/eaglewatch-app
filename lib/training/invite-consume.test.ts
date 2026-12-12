import { describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ result: { data: null as unknown, error: null as unknown } }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: async () => m.result }) }))

import { consumeTrainingInvite } from './invite-consume'

// Catches (R5-B1): the redemption RPC refuses a self sign-up login with outcome self_signup; if the app mapped it to the generic 'error' (or
// to 'linked') the sign-in pages could not tell the person why nothing happened, or would send them on as linked.
describe('consumeTrainingInvite', () => {
  it('maps the self_signup refusal to account_exists', async () => {
    m.result = { data: { outcome: 'self_signup', employee_id: null, invite_employee_id: 'emp-1' }, error: null }
    expect(await consumeTrainingInvite('token')).toBe('account_exists')
  })
  it('still maps linked and unknown outcomes as before', async () => {
    m.result = { data: { outcome: 'linked', employee_id: 'emp-1', invite_employee_id: 'emp-1' }, error: null }
    expect(await consumeTrainingInvite('token')).toBe('linked')
    m.result = { data: { outcome: 'name_mismatch', employee_id: null }, error: null }
    expect(await consumeTrainingInvite('token')).toBe('error')
  })
})
