import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  createClient: vi.fn(),
  audit: vi.fn(),
  revalidatePath: vi.fn(),
  loadById: vi.fn(),
  roles: vi.fn(),
  access: vi.fn(),
  gate: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({
  assertSectionView: async () => ({}),
  requireSectionEdit: async () => ({ ok: true, access: {} }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: mocks.roles }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: mocks.access }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: mocks.gate,
  rateLimitError: () => ({ message: 'slow down' }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: mocks.audit }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('../load', () => ({ loadSevenDayById: mocks.loadById }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))

import { approveSevenDayCases, decideAdvance, decideSevenDay, resubmitAdvance, returnSevenDayCases, submitAdvance, submitSevenDayCases } from '../actions'

const DAY = '11111111-1111-4111-8111-111111111111'
const GUARD = '22222222-2222-4222-8222-222222222222'
const REASON = 'Reliever did not report, no other guard was free.'

/** One case of one day, for the tests that are about something else. */
const fileOne = (preset: string, text: string, version = 1) => submitSevenDayCases([{ ids: [DAY], versions: [version], preset, text }])

function client(answer: { data?: unknown; error?: { code: string } | null }) {
  mocks.rpc.mockResolvedValue({ data: answer.data ?? null, error: answer.error ?? null })
  return {
    rpc: mocks.rpc,
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { guard_id: GUARD }, error: null }) }),
        in: async () => ({ data: [{ guard_id: GUARD }], error: null }),
      }),
    }),
  }
}

const adminAccess = (...restrictions: string[]) => ({ isSuperAdmin: false, isDepartmentManager: false, classifications: ['hr'], restrictions: new Set(restrictions) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.roles.mockResolvedValue(['admin'])
  mocks.access.mockResolvedValue(adminAccess())
  mocks.gate.mockResolvedValue({ allowed: true })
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
    const r = await fileOne('other', text)
    expect(r).toEqual({ error: 'Nothing was sent. Reason must be 10–1000 characters.' })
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
    await expect(fileOne('other', REASON)).rejects.toBe(redirect)
  })
})

describe('audit', () => {
  // The audit table is read by many people: a reason or a return note typed by an SA must never be copied into it.
  it('carries ids and enums only, never the reason text', async () => {
    const r = await fileOne('no_reliever', REASON)
    expect(r).toEqual({ ok: true, data: [{ outcome: 'filed', rows: [{ id: DAY, status: 'for_approval', version: 2 }] }] })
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

  // A filing answered with another status is not a filing: the SA must check the list.
  it('cannot confirm a filing answered as approved', async () => {
    const r = await fileOne('no_reliever', REASON, 2)
    expect(r).toEqual({ ok: true, data: [{ outcome: 'unknown' }] })
  })

  it('rethrows a redirect from the reload', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    mocks.loadById.mockRejectedValue(redirect)
    await expect(decideSevenDay([DAY], [2], 'approved', null)).rejects.toBe(redirect)
  })
})

describe('bulk approve', () => {
  const [A, B, C] = ['a', 'b', 'c'].map((x) => `${x.repeat(8)}-1111-4111-8111-111111111111`)
  const one = (id: string, version = 1) => ({ ids: [id], versions: [version] })
  const saved = (id: string, version = 2, status = 'approved') => ({ data: [{ id, status, version }], error: null })
  const LIST = '/dashboard/reports/securityassistant/seven-day-approvals'
  const listRefreshes = () => mocks.revalidatePath.mock.calls.filter(([p]) => p === LIST).length

  /** Queues one database answer per case, in order. */
  function answers(...list: unknown[]) {
    mocks.rpc.mockReset()
    mocks.createClient.mockImplementation(async () => client({}))
    for (const a of list) {
      if (a instanceof Error) mocks.rpc.mockRejectedValueOnce(a)
      else mocks.rpc.mockResolvedValueOnce(a)
    }
  }

  // authorize() lets SAs through, so without the approver gate an SA (or an admin who may only read) reaches the database.
  it.each([
    ['an SA', ['sa'], adminAccess()],
    ['an admin without edit', ['admin'], adminAccess('hr:reports-sa:write')],
  ])('refuses %s before the input check, the rate limit and the database', async (_n, roles, access) => {
    mocks.roles.mockResolvedValue(roles)
    mocks.access.mockResolvedValue(access)
    await expect(approveSevenDayCases([one(A)])).rejects.toThrow('Forbidden')
    await expect(approveSevenDayCases([])).rejects.toThrow('Forbidden')
    expect(mocks.gate).not.toHaveBeenCalled()
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  // The same day in two cases would be approved once and then reported as changed; over the cap the run outlasts the request.
  it.each([
    ['no case', []],
    ['the same day twice', [one(A), one(A)]],
    ['51 cases', Array.from({ length: 51 }, (_, i) => one(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`))],
  ])('approves nothing for %s', async (_n, cases) => {
    expect(await approveSevenDayCases(cases)).toEqual({ error: 'Nothing was approved.' })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  // Reported wrongly, an approver believes a refused case is approved (or repeats one that is).
  it('reports each case, goes on past a refusal, and refreshes once for all', async () => {
    answers(saved(A), { data: null, error: { code: 'P0409' } }, saved(C, 4))
    const r = await approveSevenDayCases([one(A), one(B), one(C, 3)])
    expect(r).toEqual({ ok: true, data: [
      { outcome: 'approved', rows: [{ id: A, status: 'approved', version: 2 }] },
      { outcome: 'refused', error: 'Changed since you ticked it. Check it and tick it again.' },
      { outcome: 'approved', rows: [{ id: C, status: 'approved', version: 4 }] },
    ] })
    expect(mocks.rpc).toHaveBeenNthCalledWith(3, 'seven_day_decide', { p_duty_ids: [C], p_expected_versions: [3], p_outcome: 'approved', p_note: null })
    expect(mocks.gate).toHaveBeenCalledTimes(1)
    expect(mocks.audit.mock.calls.map(([e]) => e.resourceId)).toEqual([A, C])
    expect(listRefreshes()).toBe(1)
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/dashboard/employees/${GUARD}/deviations`)
  })

  // The database answers in lowercase: matched as typed, a saved approval reads as unknown and gets no audit row.
  it('takes an id in capitals as the same day', async () => {
    answers(saved(A))
    expect(await approveSevenDayCases([one(A.toUpperCase())])).toMatchObject({ data: [{ outcome: 'approved' }] })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('stops at a 42501, which would refuse every other case too', async () => {
    answers({ data: null, error: { code: '42501' } })
    expect(await approveSevenDayCases([one(A), one(B)])).toEqual({ ok: true, data: [
      { outcome: 'refused', error: "You can't do this for this case." },
      { outcome: 'not_tried' },
    ] })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  // Any of these may have been saved: called approved it can be a case nobody approved, called not approved the approver repeats it.
  it.each([
    ['a lost answer', { data: null, error: { code: '' } }],
    ['a throw', new Error('boom')],
    ['an empty answer', { data: null, error: null }],
    ['no row', { data: [], error: null }],
    ['another day', saved(B)],
    ['another version', saved(A, 3)],
    ['another status', saved(A, 2, 'for_approval')],
  ])('says unknown for %s and tries no further case', async (_n, answer) => {
    answers(answer, saved(B))
    expect(await approveSevenDayCases([one(A), one(B)])).toEqual({ ok: true, data: [{ outcome: 'unknown' }, { outcome: 'not_tried' }] })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(listRefreshes()).toBe(1)
  })

  // A redirect turned into "unknown" would leave a signed-out approver on a page that can never save.
  it('passes a redirect through', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    answers(redirect)
    await expect(approveSevenDayCases([one(A)])).rejects.toBe(redirect)
  })
})

describe('bulk return', () => {
  const [A, B, C] = ['a', 'b', 'c'].map((x) => `${x.repeat(8)}-1111-4111-8111-111111111111`)
  const one = (id: string) => ({ ids: [id], versions: [1] })
  const returned = (id: string) => ({ data: [{ id, status: 'returned', version: 2 }], error: null })
  const refused = (code: string) => ({ data: null, error: { code } })
  const NOTE = 'Please name the reliever who was absent.'

  /** Queues one database answer per case, in order. */
  function answers(...list: unknown[]) {
    mocks.rpc.mockReset()
    mocks.createClient.mockImplementation(async () => client({}))
    for (const a of list) mocks.rpc.mockResolvedValueOnce(a)
  }

  // Without the approver gate an SA could send back the cases they filed, with a note of their own.
  it('refuses an SA and writes nothing', async () => {
    mocks.roles.mockResolvedValue(['sa'])
    await expect(returnSevenDayCases([one(A)], NOTE)).rejects.toThrow('Forbidden')
    expect(mocks.createClient).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Sent on, a blank or short note leaves the SA with returned cases and no word on what is missing.
  it('writes nothing for a note under 10 characters', async () => {
    expect(await returnSevenDayCases([one(A)], '  too short   ')).toEqual({ error: 'Nothing was returned. Note must be 10–1000 characters.' })
    expect(mocks.gate).not.toHaveBeenCalled()
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  // A case sent without the note or as another decision, or one refusal blocking the rest; and the note copied into the audit table.
  it('returns each case with the one note, goes on past a refusal, and keeps the note out of the audit rows', async () => {
    answers(returned(A), refused('P0409'), returned(C))
    expect(await returnSevenDayCases([one(A), one(B), one(C)], ` ${NOTE} `)).toEqual({ ok: true, data: [
      { outcome: 'returned', rows: [{ id: A, status: 'returned', version: 2 }] },
      { outcome: 'refused', error: 'Changed since you ticked it. Check it and tick it again.' },
      { outcome: 'returned', rows: [{ id: C, status: 'returned', version: 2 }] },
    ] })
    expect(mocks.rpc.mock.calls).toEqual([A, B, C].map((id) => ['seven_day_decide', { p_duty_ids: [id], p_expected_versions: [1], p_outcome: 'returned', p_note: NOTE }]))
    expect(mocks.audit.mock.calls.map(([e]) => [e.resourceId, e.metadata.outcome])).toEqual([[A, 'returned'], [C, 'returned']])
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('reliever')
  })

  // A 42501 is about the approver: going on would send every other case to the same refusal.
  it('stops at a 42501', async () => {
    answers(refused('42501'), returned(B))
    expect(await returnSevenDayCases([one(A), one(B)], NOTE)).toMatchObject({ data: [{ outcome: 'refused' }, { outcome: 'not_tried' }] })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })
})

describe('bulk filing', () => {
  const [A, B, C] = ['a', 'b', 'c'].map((x) => `${x.repeat(8)}-1111-4111-8111-111111111111`)
  const one = (id: string, preset = 'no_reliever', text = REASON, version = 1) => ({ ids: [id], versions: [version], preset, text })
  const saved = (id: string, version = 2, status = 'for_approval') => ({ data: [{ id, status, version }], error: null })
  const refused = (code: string) => ({ data: null, error: { code } })
  const filed = (id: string, version = 2) => ({ outcome: 'filed', rows: [{ id, status: 'for_approval', version }] })

  /** Queues one database answer per case, in order. */
  function answers(...list: unknown[]) {
    mocks.rpc.mockReset()
    mocks.createClient.mockImplementation(async () => client({}))
    for (const a of list) mocks.rpc.mockResolvedValueOnce(a)
  }
  beforeEach(() => mocks.roles.mockResolvedValue(['sa']))

  // Sent with another reason, or as null, the database refuses the call or an old database has no such function; a junk value would be stored or thrown.
  it('sends the reliever answer only when there is one for "no reliever", and refuses a value that is not one', async () => {
    answers(saved(A), saved(B), saved(C))
    await submitSevenDayCases([{ ...one(A), asked: false }, { ...one(B), asked: null }, { ...one(C, 'other'), asked: true }])
    expect(mocks.rpc.mock.calls.map(([, args]) => args.p_reliever_asked)).toEqual([false, undefined, undefined])
    expect(mocks.rpc.mock.calls.map(([, args]) => 'p_reliever_asked' in args)).toEqual([true, false, false])

    for (const [send, preset, asked] of [[submitAdvance, 'no_reliever', true], [submitAdvance, 'emergency', true]] as const) {
      answers({ data: null, error: { code: 'P0409' } })
      await send(A, '2027-03-05', preset, REASON, asked)
      expect('p_reliever_asked' in mocks.rpc.mock.calls[0][1]).toBe(preset === 'no_reliever')
    }
    answers({ data: null, error: { code: 'P0409' } })
    await resubmitAdvance(A, 1, 'no_reliever', REASON, false)
    expect(mocks.rpc).toHaveBeenCalledWith('seven_day_advance_resubmit', expect.objectContaining({ p_reliever_asked: false }))

    answers()
    const bad = 'yes' as unknown as boolean
    for (const result of [
      await submitSevenDayCases([{ ...one(A), asked: bad }]),
      await submitAdvance(A, '2027-03-05', 'no_reliever', REASON, bad),
      await resubmitAdvance(A, 1, 'no_reliever', REASON, bad),
    ]) expect(result).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Answers out of order would name the wrong guard as not sent.
  it('keeps each case answer in the order sent and goes on past a refusal', async () => {
    answers(saved(A), refused('P0409'), saved(C, 4))
    const r = await submitSevenDayCases([one(A), one(B), one(C, 'other', REASON, 3)])
    expect(r).toEqual({ ok: true, data: [
      filed(A),
      { outcome: 'refused', error: 'Changed since you opened it, or already sent. Check it in the list.' },
      filed(C, 4),
    ] })
    expect(mocks.rpc).toHaveBeenNthCalledWith(3, 'seven_day_submit', { p_duty_ids: [C], p_expected_versions: [3], p_reason_preset: 'other', p_reason_text: REASON })
    expect(mocks.gate).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath.mock.calls.filter(([p]) => p === '/dashboard/reports/securityassistant/mcdonalds/seven-day-duty')).toHaveLength(1)
  })

  // Called filed, a case nobody filed disappears from the SA's mind while it still waits.
  it.each([
    ['an empty answer', { data: null, error: null }],
    ['no row', { data: [], error: null }],
    ['another status', saved(A, 2, 'pending_sa')],
    ['another version', saved(A, 3)],
  ])('says unknown for %s and tries no further case', async (_n, answer) => {
    answers(answer, saved(B))
    expect(await submitSevenDayCases([one(A), one(B)])).toEqual({ ok: true, data: [{ outcome: 'unknown' }, { outcome: 'not_tried' }] })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).toHaveBeenCalled()
  })

  // Stopping there, one guard moved to another SA would block every other reason of the send.
  it('files the next case after a 42501', async () => {
    answers(refused('42501'), saved(B))
    expect(await submitSevenDayCases([one(A), one(B)])).toEqual({ ok: true, data: [
      { outcome: 'refused', error: "You can't file a reason for this case." }, filed(B),
    ] })
  })

  it('refuses a caller with neither role before the database', async () => {
    mocks.roles.mockResolvedValue(['supervisor'])
    await expect(submitSevenDayCases([one(A)])).rejects.toThrow('Forbidden')
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  // The database wants 10 characters: with only a reason picked, an empty text would be refused every time.
  it('stores the label when only a reason was picked, also for an advance request', async () => {
    answers(saved(A), { data: [{ id: B, status: 'for_approval', version: 1, expected_date: '2027-03-07' }], error: null })
    await submitSevenDayCases([one(A, 'client_request', '')])
    expect(mocks.rpc).toHaveBeenLastCalledWith('seven_day_submit', expect.objectContaining({ p_reason_text: 'Client request' }))
    await submitAdvance(GUARD, '2027-03-05', 'client_request', '')
    expect(mocks.rpc).toHaveBeenLastCalledWith('seven_day_advance_submit', expect.objectContaining({ p_reason_text: 'Client request' }))
  })

  it('writes one audit row per filed case, without the reason text', async () => {
    answers(saved(A), saved(B))
    await submitSevenDayCases([one(A), one(B)])
    expect(mocks.audit.mock.calls.map(([e]) => e.resourceId)).toEqual([A, B])
    const payload = JSON.stringify(mocks.audit.mock.calls)
    expect(payload).not.toContain('Reliever')
    expect(payload).toContain('no_reliever')
  })

  // Sent twice in one run, the second would be reported as changed for a day this very send filed.
  it.each([
    ['the same day in two cases', [one(A), one(A)], 'Nothing was sent.'],
    ['one reason that needs typing without it', [one(A), one(B, 'emergency', '')], 'Nothing was sent. Reason must be 10–1000 characters.'],
  ])('sends nothing for %s', async (_n, cases, error) => {
    expect(await submitSevenDayCases(cases)).toEqual({ error })
    expect(mocks.createClient).not.toHaveBeenCalled()
  })
})
