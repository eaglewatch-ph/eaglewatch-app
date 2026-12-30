// The bulk invite send writes a typed-in address to the profile after the invite has gone out.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { saved, onFile, send, gateResult } = vi.hoisted(() => ({ saved: vi.fn(), onFile: vi.fn(), send: vi.fn(), gateResult: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: gateResult }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: onFile }) }) }),
  createAdminClientAs: () => ({ from: () => ({ update: () => ({ eq: saved }) }) }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/training/invite-send', () => ({ sendTrainingInviteEmail: send }))
vi.mock('@/lib/training/bulk-invite-candidates', () => ({ getBulkInviteCandidates: vi.fn() }))

import { sendBulkTrainingInvites } from '../bulk-invite-actions'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  saved.mockReset()
  send.mockReset().mockResolvedValue({ ok: true })
  gateResult.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true } })
  onFile.mockResolvedValue({ data: [{ id: 'g1', email: 'old@example.test' }], error: null })
})
afterEach(() => { vi.restoreAllMocks() })

describe('sendBulkTrainingInvites: the profile address', () => {
  // The failure caught: the typed address is lost without a word while the row reads as a clean "sent".
  it('still counts the invite as sent and says the new address was not saved', async () => {
    saved.mockResolvedValue({ error: { message: 'denied' } })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'new@example.test', guardName: 'Sample Guard' }])
    expect(r).toEqual({
      ok: true,
      results: [{ employeeId: 'g1', email: 'new@example.test', ok: true, note: 'The new address was not saved on the profile.' }],
    })
  })

  // The failure caught: the who-already-has-a-login read fails and the batch is e-mailed blind, to people who may have a login.
  it('sends nothing and writes no profile when the employee read did not load', async () => {
    onFile.mockResolvedValue({ data: null, error: { message: 'timeout' } })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'new@example.test', guardName: 'Sample Guard' }])
    expect(r).toEqual({ ok: false, error: 'Could not check who already has a login, so nothing was sent. Please try again.' })
    expect(send).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
  })
})

describe('sendBulkTrainingInvites: an address changed since the list loaded', () => {
  // The failure caught: HR corrects an address, and the stale list e-mails the old one and writes it back.
  it.each([
    ['the address the list showed', 'old@example.test', 'old@example.test'],
    ['a typed address', 'typed@example.test', null],
  ])('sends and saves nothing for %s', async (_what, email, expectedEmail) => {
    onFile.mockResolvedValue({ data: [{ id: 'g1', email: 'corrected@example.test' }], error: null })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email, expectedEmail, guardName: 'Sample Guard' }])
    expect(r).toMatchObject({ ok: true, results: [{ employeeId: 'g1', ok: false }] })
    expect(send).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
  })

  // The failure caught: a correction made while the batch is sending is overwritten by the typed address.
  it('saves a typed address only over the address it replaced', async () => {
    const select = vi.fn(async () => ({ data: [], error: null }))
    const is = vi.fn(() => ({ select }))
    saved.mockReturnValue({ is })
    onFile.mockResolvedValue({ data: [{ id: 'g1', email: null }], error: null })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'typed@example.test', expectedEmail: null, guardName: 'Sample Guard' }])
    expect(is).toHaveBeenCalledWith('email', null)
    expect(r).toMatchObject({ ok: true, results: [{ ok: true, note: 'The new address was not saved on the profile.' }] })
  })
})

describe('sendBulkTrainingInvites: a record that could not be checked', () => {
  const target = [{ employeeId: 'g1', email: 'new@example.test', guardName: 'Sample Guard' }]

  // The failure caught: a network failure answers { data: null, error: null } and the whole batch is e-mailed blind.
  it.each([
    ['no reply from the server', { data: null, error: null, status: 0 }],
    ['no rows at all', { data: null, error: null, status: 200 }],
  ])('sends nothing on %s', async (_what, reply) => {
    onFile.mockResolvedValue(reply)
    const r = await sendBulkTrainingInvites(target)
    expect(r.ok).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
  })

  // The failure caught: somebody the lookup did not return is e-mailed with their login state unknown.
  it('does not send to a target the read did not return', async () => {
    const r = await sendBulkTrainingInvites([...target, { employeeId: 'gone', email: 'gone@example.test', guardName: 'Sample Gone' }])
    expect(r).toMatchObject({ ok: true, results: [{ employeeId: 'g1', ok: true }, { employeeId: 'gone', ok: false }] })
    expect(send.mock.calls.map(([a]) => a.employeeId)).toEqual(['g1'])
  })
})

describe('sendBulkTrainingInvites: a target that already has a login', () => {
  // The failure caught: someone who got a login after the page loaded is still e-mailed (and can end up with a second account).
  it('refuses that target only and sends the rest', async () => {
    onFile.mockResolvedValue({
      data: [
        { id: 'g1', email: 'one@example.test', user_id: 'login-1', linked_user_ids: null },
        { id: 'g2', email: 'two@example.test', user_id: null, linked_user_ids: ['login-2'] },
        { id: 'g3', email: 'three@example.test', user_id: null, linked_user_ids: [null] },
      ],
      error: null,
    })
    const r = await sendBulkTrainingInvites([
      { employeeId: 'g1', email: 'one@example.test', guardName: 'Sample One' },
      { employeeId: 'g2', email: 'two@example.test', guardName: 'Sample Two' },
      { employeeId: 'g3', email: 'three@example.test', guardName: 'Sample Three' },
    ])
    expect(r).toEqual({
      ok: true,
      results: [
        { employeeId: 'g1', email: 'one@example.test', ok: false, error: 'This person already has a login now.' },
        { employeeId: 'g2', email: 'two@example.test', ok: false, error: 'This person already has a login now.' },
        { employeeId: 'g3', email: 'three@example.test', ok: true },
      ],
    })
    expect(send.mock.calls.map(([a]) => a.employeeId)).toEqual(['g3'])
    expect(saved).not.toHaveBeenCalled()
  })
})

describe('sendBulkTrainingInvites: who may send', () => {
  const target = [{ employeeId: 'g1', email: 'old@example.test', guardName: 'Sample Guard' }]

  // The failure caught: the action is called directly by someone without Training edit (or a non-admin) and e-mails go out.
  it.each([
    ['without training edit', { ok: false, error: 'Read-only access for your classification' }],
    ['who is not an admin', { ok: true, access: { isAdmin: false } }],
  ])('refuses a caller %s', async (_who, answer) => {
    gateResult.mockResolvedValue(answer)
    const r = await sendBulkTrainingInvites(target)
    expect(r.ok).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(gateResult).toHaveBeenCalledWith('training')
  })
})
