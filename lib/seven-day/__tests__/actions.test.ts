import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  createClient: vi.fn(),
  audit: vi.fn(),
  revalidatePath: vi.fn(),
  loadById: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({
  assertSectionView: async () => ({}),
  requireSectionEdit: async () => ({ ok: true, access: {} }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => ['admin'] }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'slow down' }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: mocks.audit }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('../load', () => ({ loadSevenDayById: mocks.loadById }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))

import { decideAdvance, decideSevenDay, submitSevenDay } from '../actions'

const DAY = '11111111-1111-4111-8111-111111111111'
const GUARD = '22222222-2222-4222-8222-222222222222'
const REASON = 'Reliever did not report, no other guard was free.'

function client(answer: { data?: unknown; error?: { code: string } | null }) {
  mocks.rpc.mockResolvedValue({ data: answer.data ?? null, error: answer.error ?? null })
  return {
    rpc: mocks.rpc,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { guard_id: GUARD }, error: null }) }) }) }),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.createClient.mockImplementation(async () => client({ data: [{ id: DAY, status: 'for_approval', version: 2 }] }))
  mocks.loadById.mockResolvedValue({ ok: true, data: null })
})

describe('write error words', () => {
  // A wrong code-to-text mapping would show an approver the wrong instruction (or a stack) after a refused write.
  it.each([
    ['42501', "You can't do this for this case."],
    ['P0403', 'You submitted this reason — another approver must decide.'],
    ['P0002', 'This case is no longer available. Refresh and try again.'],
    ['P0409', 'This case changed since you opened it. Refresh and try again.'],
    ['22023', 'Reason must be 10–1000 characters.'],
    ['XX000', 'Could not save. Try again.'],
  ])('maps %s to its fixed sentence', async (code, text) => {
    mocks.createClient.mockImplementation(async () => client({ error: { code } }))
    expect(await decideSevenDay([DAY], [1], 'approved', null)).toEqual({ error: text })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('input checks before the database', () => {
  // A short or blank reason must be refused here, not cost a round trip (and never be saved by a database that is later loosened).
  it.each(['', '         ', 'too short'])('blocks the reason %j before the RPC', async (text) => {
    const r = await submitSevenDay([DAY], [1], 'other', text)
    expect(r).toEqual({ error: 'Reason must be 10–1000 characters.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('blocks a return with no note before the RPC', async () => {
    const r = await decideSevenDay([DAY], [1], 'returned', '  short ')
    expect(r).toEqual({ error: 'Note must be 10–1000 characters.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('blocks a reject of an advance request with no note before the RPC', async () => {
    const r = await decideAdvance(DAY, 1, 'rejected', null)
    expect(r).toEqual({ error: 'Note must be 10–1000 characters.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('NEXT_REDIRECT', () => {
  // Swallowing a redirect into "Could not save" would trap a signed-out user on a form that can never save.
  it('passes through instead of becoming an error result', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    mocks.createClient.mockRejectedValue(redirect)
    await expect(submitSevenDay([DAY], [1], 'other', REASON)).rejects.toBe(redirect)
  })
})

describe('audit', () => {
  // The audit table is read by many people: a reason or a return note typed by an SA must never be copied into it.
  it('carries ids and enums only, never the reason text', async () => {
    const r = await submitSevenDay([DAY], [1], 'no_reliever', REASON)
    expect(r).toEqual({ ok: true, data: [{ id: DAY, status: 'for_approval', version: 2, day: null }] })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    const payload = JSON.stringify(mocks.audit.mock.calls[0][0])
    expect(payload).not.toContain(REASON)
    expect(payload).not.toContain('Reliever')
    expect(payload).toContain(DAY)
  })

  it('records a decision without its note', async () => {
    const note = 'Please name the reliever who was absent.'
    await decideSevenDay([DAY], [1], 'returned', note)
    expect(JSON.stringify(mocks.audit.mock.calls[0][0])).not.toContain(note)
    expect(mocks.rpc).toHaveBeenCalledWith('seven_day_decide', expect.objectContaining({ p_outcome: 'returned', p_note: note }))
  })
})

describe('pages refreshed after a write', () => {
  // Without it, Back to the approvals list shows the decided case still waiting (Next 16 keeps the old data).
  it('includes the approvals list', async () => {
    await decideSevenDay([DAY], [1], 'approved', null)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/seven-day-approvals')
  })
})

describe('the day re-read after a write', () => {
  const approved = { id: DAY, version: 3, status: 'approved', current_decision: { decided_by_name: 'Approver Uno' } }
  beforeEach(() => {
    mocks.createClient.mockImplementation(async () => client({ data: [{ id: DAY, status: 'approved', version: 3 }] }))
  })

  // Without the re-read the queue paints only status + version, and Copy right after Approve names no approver.
  it('returns each row with the reloaded day of the same version', async () => {
    mocks.loadById.mockResolvedValue({ ok: true, data: { days: [{ id: 'other', version: 9 }, approved] } })
    const r = await decideSevenDay([DAY], [2], 'approved', null)
    expect(r).toEqual({ ok: true, data: [{ id: DAY, status: 'approved', version: 3, day: approved }] })
    expect(mocks.loadById).toHaveBeenCalledWith(DAY)
  })

  it('gives the day null when the reload saw a different version', async () => {
    mocks.loadById.mockResolvedValue({ ok: true, data: { days: [{ ...approved, version: 4 }] } })
    const r = await decideSevenDay([DAY], [2], 'approved', null)
    expect(r).toEqual({ ok: true, data: [{ id: DAY, status: 'approved', version: 3, day: null }] })
  })

  // A saved decision must never be reported as an error because only the extra read did not work.
  it.each([
    ['an error answer', () => mocks.loadById.mockResolvedValue({ error: 'could not load' })],
    ['a throw', () => mocks.loadById.mockRejectedValue(new Error('boom'))],
  ])('still answers ok with day null when the reload gives %s', async (_n, setup) => {
    setup()
    const r = await decideSevenDay([DAY], [2], 'approved', null)
    expect(r).toEqual({ ok: true, data: [{ id: DAY, status: 'approved', version: 3, day: null }] })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('does the same for a submit', async () => {
    mocks.loadById.mockResolvedValue({ ok: true, data: { days: [approved] } })
    const r = await submitSevenDay([DAY], [2], 'no_reliever', REASON)
    expect(r).toEqual({ ok: true, data: [{ id: DAY, status: 'approved', version: 3, day: approved }] })
  })

  it('rethrows a redirect from the reload', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    mocks.loadById.mockRejectedValue(redirect)
    await expect(decideSevenDay([DAY], [2], 'approved', null)).rejects.toBe(redirect)
  })
})
