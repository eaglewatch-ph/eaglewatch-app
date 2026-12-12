// lib/dar/shortfall-notify.test.ts
//
// The DAR shortfall alert must go through the service-role client (the
// `authenticated_insert` policy it used to ride on is dropped by
// 20261012100100), must read the insert's `.error` (supabase-js returns errors,
// it does not throw), and must never fail the DAR.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const state = vi.hoisted(() => ({
  hasAdmin: true,
  insert: vi.fn(),
  from: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => state.hasAdmin,
  createAdminClient: () => ({ from: state.from }),
}))

import { insertSupervisorShortfallNotifications } from './shortfall-notify'

const payload = { work_date: '2026-10-12', ds_authorized: 3, ds_rendered: 2 }

describe('insertSupervisorShortfallNotifications', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    state.hasAdmin = true
    state.insert = vi.fn(async () => ({ error: null }))
    state.from = vi.fn(() => ({ insert: state.insert }))
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => { errSpy.mockRestore() })

  it('inserts one dar.idof_shortfall row per recipient through the admin client', async () => {
    await insertSupervisorShortfallNotifications(new Set(['u1', 'u2']), payload)
    expect(state.from).toHaveBeenCalledWith('notifications')
    expect(state.insert).toHaveBeenCalledWith([
      { recipient_id: 'u1', kind: 'dar.idof_shortfall', payload },
      { recipient_id: 'u2', kind: 'dar.idof_shortfall', payload },
    ])
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('logs an error RESULT with a constant first argument and does not throw', async () => {
    state.insert = vi.fn(async () => ({ error: { code: '42501', message: 'permission denied for table notifications' } }))
    state.from = vi.fn(() => ({ insert: state.insert }))
    await expect(insertSupervisorShortfallNotifications(['u1'], payload)).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalledTimes(1)
    const [first, second] = errSpy.mock.calls[0]
    expect(first).toBe('[dar/shortfall-notify] insert failed')
    expect(second).toMatchObject({ code: '42501' })
  })

  it('swallows a thrown client error (fire-and-forget)', async () => {
    state.from = vi.fn(() => { throw new Error('boom') })
    await expect(insertSupervisorShortfallNotifications(['u1'], payload)).resolves.toBeUndefined()
    expect(errSpy).toHaveBeenCalledTimes(1)
  })

  it('logs and skips when the service-role client is not configured', async () => {
    state.hasAdmin = false
    await insertSupervisorShortfallNotifications(['u1'], payload)
    expect(state.from).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledTimes(1)
  })

  it('does nothing for an empty recipient set', async () => {
    await insertSupervisorShortfallNotifications(new Set<string>(), payload)
    expect(state.from).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()
  })
})
