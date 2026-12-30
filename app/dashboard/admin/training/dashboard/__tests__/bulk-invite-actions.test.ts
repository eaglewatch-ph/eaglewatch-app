// The bulk invite send writes a typed-in address to the profile after the invite has gone out.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { saved, onFile, send, gateResult, fresh, freshInvites } = vi.hoisted(() => ({
  saved: vi.fn(), onFile: vi.fn(), send: vi.fn(), gateResult: vi.fn(), fresh: vi.fn(), freshInvites: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: gateResult }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: (table: string) => ({
    select: () => (table === 'training_invites' ? { eq: freshInvites } : { in: onFile, eq: () => personQuery() }),
  }) }),
  createAdminClientAs: () => ({ from: () => ({ update: () => ({ eq: saved }) }) }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/training/invite-send', () => ({ sendTrainingInviteEmail: send }))
vi.mock('@/lib/training/bulk-invite-candidates', () => ({ getBulkInviteCandidates: vi.fn() }))

import { sendBulkTrainingInvites } from '../bulk-invite-actions'

/** The fresh read of one person, applying the list's status and type filters as the database would. */
function personQuery() {
  let reply = fresh()
  const drop = () => { reply = { ...reply, data: null } }
  const q = {
    not: (column: string, _op: string, list: string) => { if (list.slice(1, -1).split(',').includes(reply.data?.[column])) drop(); return q },
    neq: (column: string, value: string) => { if (reply.data?.[column] === value) drop(); return q },
    maybeSingle: async () => reply,
  }
  return q
}
const listed = { status: 'on_duty', employee_type: 'guard', is_placeholder: false, user_id: null, linked_user_ids: null }
const found = (over: Record<string, unknown> = {}) => ({ data: { ...listed, ...over }, error: null, status: 200 })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  saved.mockReset()
  send.mockReset().mockResolvedValue({ ok: true })
  gateResult.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true } })
  onFile.mockResolvedValue({ data: [{ id: 'g1', email: 'old@example.test' }], error: null })
  fresh.mockReset().mockReturnValue(found())
  freshInvites.mockReset().mockResolvedValue({ data: [], error: null, status: 200 })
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

describe('sendBulkTrainingInvites: a send nobody can vouch for', () => {
  // The failure caught: the unknown-outcome marker is dropped here and both screens go back to saying "Failed".
  it('passes the unknown outcome on to the screen', async () => {
    send.mockResolvedValue({ ok: false, error: 'This operation was aborted', indeterminate: true })
    const r = await sendBulkTrainingInvites([{ employeeId: 'g1', email: 'old@example.test', guardName: 'Sample Guard' }])
    expect(r).toMatchObject({ ok: true, results: [{ ok: false, indeterminate: true }] })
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

describe('sendBulkTrainingInvites: sent from the no-login list, each person is checked again', () => {
  const target = [{ employeeId: 'g1', email: 'old@example.test', guardName: 'Sample Guard' }]
  const fromList = (includeDiscipline = false) => sendBulkTrainingInvites(target, { rules: 'no-login', includeDiscipline })
  const invite = (expires_at: string) => ({ data: [{ consumed_at: null, expires_at }], error: null, status: 200 })
  const refused = (error: string) => ({ ok: true, results: [{ employeeId: 'g1', email: 'old@example.test', ok: false, error }] })

  // The failure caught: someone else invited, offboarded, suspended or moved this person after the page loaded, and they are e-mailed anyway.
  it.each([
    ['was invited meanwhile', () => freshInvites.mockResolvedValue(invite('2999-01-01T00:00:00Z')), 'Already invited, so nothing was sent.'],
    ['left meanwhile', () => fresh.mockReturnValue(found({ status: 'resigned' })), 'This person is no longer on the no-login list, so nothing was sent.'],
    ['moved to the office meanwhile', () => fresh.mockReturnValue(found({ employee_type: 'office' })), 'This person is no longer on the no-login list, so nothing was sent.'],
    ['was suspended meanwhile', () => fresh.mockReturnValue(found({ status: 'suspended' })), 'On a discipline or AWOL status, so nothing was sent.'],
    ['became a supervisor meanwhile', () => fresh.mockReturnValue(found({ employee_type: 'supervisor' })), 'Link in Manage Users after they sign up'],
    ['is now a placeholder record', () => fresh.mockReturnValue(found({ is_placeholder: true })), 'Placeholder record, cannot be invited'],
    ['got a login since the batch started', () => fresh.mockReturnValue(found({ user_id: 'login-1' })), 'This person already has a login now.'],
  ])('does not send to someone who %s', async (_what, arrange, reason) => {
    arrange()
    expect(await fromList()).toEqual(refused(reason))
    expect(send).not.toHaveBeenCalled()
  })

  // The failure caught: an address corrected while the batch is sending, and the invite goes to the old one anyway.
  it.each([
    ['the address the list showed', 'old@example.test'],
    ['a typed address', 'typed@example.test'],
  ])('does not send to %s when the address on file changed since the batch read', async (_what, email) => {
    fresh.mockReturnValue(found({ email: 'corrected@example.test' }))
    const r = await sendBulkTrainingInvites([{ ...target[0], email, expectedEmail: 'old@example.test' }], { rules: 'no-login', includeDiscipline: false })
    expect(r).toMatchObject({ ok: true, results: [{ ok: false, error: 'Their e-mail on file changed after this list loaded, so nothing was sent. Check it and send again.' }] })
    expect(send).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
  })

  // The failure caught: the second check compares with the address being sent to, so every typed address is refused.
  it('sends to a typed address while the address on file is still the one the list showed', async () => {
    saved.mockReturnValue({ eq: () => ({ select: async () => ({ data: [{ id: 'g1' }], error: null }) }) })
    fresh.mockReturnValue(found({ email: ' Old@Example.test ' }))
    const r = await sendBulkTrainingInvites([{ ...target[0], email: 'typed@example.test', expectedEmail: 'old@example.test' }], { rules: 'no-login', includeDiscipline: false })
    expect(r).toEqual({ ok: true, results: [{ employeeId: 'g1', email: 'typed@example.test', ok: true }] })
  })

  // The failure caught: a person the admin deliberately included is refused by the second check.
  it('sends to a suspended person the admin chose to include', async () => {
    fresh.mockReturnValue(found({ status: 'suspended' }))
    expect(await fromList(true)).toMatchObject({ results: [{ ok: true }] })
    expect(send).toHaveBeenCalledTimes(1)
  })

  // The failure caught: the row of a send that definitely failed (expired at once) reads as "already invited" and blocks the retry.
  it('sends again when the earlier invite was expired by a failed send', async () => {
    freshInvites.mockResolvedValue(invite(new Date(Date.now() - 1000).toISOString()))
    expect(await fromList()).toMatchObject({ results: [{ ok: true }] })
  })

  // The failure caught: a lost read reads as "never invited, still here" and the person is e-mailed unchecked.
  it.each([
    ['the person read errors', () => fresh.mockReturnValue({ data: null, error: { message: 'timeout' }, status: 500 })],
    ['the person read gets no reply', () => fresh.mockReturnValue({ data: null, error: null, status: 0 })],
    ['the invite read errors', () => freshInvites.mockResolvedValue({ data: null, error: { message: 'timeout' }, status: 500 })],
    ['the invite read gets no reply', () => freshInvites.mockResolvedValue({ data: null, error: null, status: 0 })],
  ])('does not send when %s', async (_what, arrange) => {
    arrange()
    expect(await fromList()).toEqual(refused('Could not check this person, so nothing was sent. Please try again.'))
    expect(send).not.toHaveBeenCalled()
  })

  // The failure caught: the training pop-up, which states no rules, starts being filtered by the no-login list's.
  it('leaves a send that states no rules as it was', async () => {
    fresh.mockReturnValue(found({ status: 'suspended', employee_type: 'sa' }))
    freshInvites.mockResolvedValue(invite('2999-01-01T00:00:00Z'))
    expect(await sendBulkTrainingInvites(target)).toMatchObject({ results: [{ ok: true }] })
  })
})
