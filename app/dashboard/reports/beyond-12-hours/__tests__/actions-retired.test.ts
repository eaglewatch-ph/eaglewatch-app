import { beforeEach, describe, expect, it, vi } from 'vitest'

// Guard self-filing is retired: the export stays (an old queued item still calls it) but only answers with the refusal and writes nothing.

const mocks = vi.hoisted(() => ({
  user: { current: { id: 'guard-user' } as { id: string } | null },
  from: vi.fn(),
  rpc: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: mocks.user.current } }) },
    from: mocks.from,
    rpc: mocks.rpc,
  }),
}))

import * as actions from '../actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const MESSAGE = 'Guards no longer file this report. Tell your Supervisor or SIC — they file it in EagleWatch.'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.user.current = { id: 'guard-user' }
})

describe('submitBeyond12Hours (retired)', () => {
  it('answers with the guard message and never touches the database or the page', async () => {
    const fd = new FormData()
    fd.set('report_type', 'beyond_12_hours')
    fd.set('incident_date', '2026-11-14')
    fd.set('client_submission_id', '55555555-5555-4555-8555-555555555555')
    expect(await actions.submitBeyond12Hours({ error: undefined }, fd)).toEqual({ error: MESSAGE })
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
    expect(mocks.redirect).not.toHaveBeenCalled()
  })

  it('a dead session still throws the signed-out error (the queue keeps the item and retries after sign-in)', async () => {
    mocks.user.current = null
    const err = await actions.submitBeyond12Hours({ error: undefined }, new FormData()).then(() => null, (e: unknown) => e)
    expect(isSignedOutRejection(err)).toBe(true)
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('the old acknowledge action is gone (the departments use acknowledgeBeyond12)', () => {
    expect(Object.keys(actions)).toEqual(['submitBeyond12Hours'])
  })
})
