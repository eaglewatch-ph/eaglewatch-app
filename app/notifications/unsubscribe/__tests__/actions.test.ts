// app/notifications/unsubscribe/__tests__/actions.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const REDIRECT = 'NEXT_REDIRECT:'
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(REDIRECT + url) } }))
vi.mock('@/lib/notifications/unsubscribe-tokens', () => ({
  UNSUBSCRIBE_ALL: 'all',
  verifyUnsubscribeToken: () => state.decoded,
}))

const state = {
  decoded: { userId: 'u1', kind: 'sa_payroll.open_duty_nudge' } as { userId: string; kind: string },
  read: (async () => ({ data: null, error: null })) as () => Promise<unknown>,
}
const write = vi.fn()
const upsert = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: () => state.read() }) }),
      update: (cols: unknown) => {
        write(cols)
        const chain = { eq: () => chain, select: async () => ({ data: [{ user_id: 'u1' }], error: null }) }
        return chain
      },
      insert: async (cols: unknown) => { write(cols); return { error: null } },
      upsert,
    }),
  }),
}))

import { performUnsubscribe } from '../actions'

async function run(): Promise<string> {
  const fd = new FormData()
  fd.set('token', 'tok')
  try { await performUnsubscribe(fd) } catch (e) { return (e as Error).message.replace(REDIRECT, '') }
  throw new Error('expected a redirect')
}

beforeEach(() => {
  write.mockReset()
  upsert.mockReset().mockResolvedValue({ error: null })
  state.decoded = { userId: 'u1', kind: 'sa_payroll.open_duty_nudge' }
  state.read = async () => ({ data: null, error: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('performUnsubscribe', () => {
  it('a failed read of the stored prefs writes NOTHING and lands on the error page (no other opt-out is wiped)', async () => {
    for (const fail of [
      async () => ({ data: null, error: { message: 'boom-secret' } }),
      async () => ({ data: null, error: null, status: 0 }),
      async () => { throw new Error('boom-secret') },
    ]) {
      state.read = fail
      const url = await run()
      expect(url).toContain('err=write')
      expect(url).not.toContain('done=1')
    }
    expect(write).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('boom-secret')
  })

  it('merges the unsubscribed kind onto the stored prefs and keeps every other opt-out', async () => {
    state.read = async () => ({
      data: { prefs: { 'sa_payroll.period_digest': false }, channel_email: false, phone_number: '0917', updated_at: 'v1' },
      error: null,
    })
    const url = await run()
    expect(url).toContain('done=1')
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.period_digest': false, 'sa_payroll.open_duty_nudge': false })
    expect(write.mock.calls[0][0]).not.toHaveProperty('channel_email')
  })

  it('a first-ever row is created with just the unsubscribed kind', async () => {
    const url = await run()
    expect(url).toContain('done=1')
    expect(write.mock.calls[0][0]).toMatchObject({ user_id: 'u1', prefs: { 'sa_payroll.open_duty_nudge': false } })
  })
})
