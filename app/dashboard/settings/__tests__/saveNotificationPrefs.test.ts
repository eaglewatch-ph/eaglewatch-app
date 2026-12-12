// app/dashboard/settings/__tests__/saveNotificationPrefs.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const write = vi.fn() // every column set the action writes, whether through UPDATE (row exists) or INSERT (first row)
const getUser = vi.fn()
const fromSpy = vi.fn() // every table the action touches (a refused call touches none)
const cookieState = vi.hoisted(() => ({ impersonating: false }))
vi.mock('next/headers', () => ({ cookies: async () => ({ has: () => cookieState.impersonating }) }))
const OK_PROFILE = async () => ({ data: { status: 'active', roles: ['sa'] }, error: null })
const NO_PREFS_ROW = async () => ({ data: null, error: null })
const NO_ROWS = async () => ({ data: [], error: null })
const state = { profile: OK_PROFILE as () => Promise<unknown>, stored: NO_PREFS_ROW as () => Promise<unknown>, registry: NO_PREFS_ROW as () => Promise<unknown>, view: NO_ROWS as () => Promise<unknown> } // registry: the owner digest's notification_registry row; view: the owner-digest rows this login can still see in v_notification_center

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: (table: string) => (fromSpy(table), table) === 'profiles'
      ? { select: () => ({ eq: () => ({ maybeSingle: () => state.profile() }) }) }
      : table === 'v_notification_center'
        ? { select: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ limit: () => state.view() }) }) }) }) }
      : table === 'notification_registry'
        ? { select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: () => state.registry() }) }) }) }
        : {
            select: () => ({ eq: () => ({ maybeSingle: () => state.stored() }) }),
            update: (cols: unknown) => { const chain = { eq: () => chain, select: () => write(cols) }; return chain },
            insert: (cols: unknown) => write(cols),
          },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
const invalidateBellCache = vi.fn()
vi.mock('@/lib/notifications/bell-cache', () => ({ invalidateBellCache: (id: string) => invalidateBellCache(id) }))

import { saveNotificationPrefs } from '../actions'

const SAVE_FAILED = 'Could not save — check your connection and try again.'

beforeEach(() => {
  state.profile = OK_PROFILE
  state.stored = NO_PREFS_ROW
  state.registry = NO_PREFS_ROW
  state.view = NO_ROWS
  fromSpy.mockReset()
  cookieState.impersonating = false
  invalidateBellCache.mockReset()
  write.mockReset().mockResolvedValue({ error: null, data: [{ user_id: 'u1' }] })
  getUser.mockReset().mockResolvedValue({ data: { user: { id: 'u1' } } })
})

describe('saveNotificationPrefs', () => {
  it('an SA login keeps its three SA kinds and drops the admin-only digest and unknown keys', async () => {
    const res = await saveNotificationPrefs('u1', {
      prefs: {
        'sa_payroll.open_duty_nudge': false,
        'sa_payroll.unsubmitted_nudge': true,
        'sa_payroll.correction_decided': false,
        'sa_payroll.period_digest': true,
        'not.a.kind': false,
      },
      channelEmail: true,
      phoneNumber: null,
    })
    expect(res).toEqual({ ok: true })
    const row = write.mock.calls[0][0]
    expect(row.prefs).toEqual({
      'sa_payroll.open_duty_nudge': false,
      'sa_payroll.unsubmitted_nudge': true,
      'sa_payroll.correction_decided': false,
    })
  })

  it('an admin-tier login keeps the period digest and drops the SA nudges', async () => {
    state.profile = async () => ({ data: { status: 'active', roles: ['admin', 'super_admin'] }, error: null })
    await saveNotificationPrefs('u1', {
      prefs: { 'sa_payroll.period_digest': false, 'sa_payroll.open_duty_nudge': false },
      channelEmail: true,
      phoneNumber: null,
    })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.period_digest': false })
  })

  it('a super admin who is also an in-scope department manager can opt out of both Deployment statistics weekly emails (and back in), and an SA cannot set them', async () => {
    state.profile = async () => ({ data: { status: 'active', roles: ['super_admin', 'department_manager'], manager_classifications: ['hr'] }, error: null })
    await saveNotificationPrefs('u1', {
      prefs: { 'deployment_stats.weekly_digest': false, 'deployment_stats.weekly_digest_department': true },
      channelEmail: true,
      phoneNumber: null,
    })
    expect(write.mock.calls[0][0].prefs).toEqual({
      'deployment_stats.weekly_digest': false,
      'deployment_stats.weekly_digest_department': true,
    })
    write.mockClear()
    state.profile = OK_PROFILE // an SA
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({})
  })

  it('owner digest with in_app ON: a plain admin-tier login can switch it off and on; a non-admin still cannot', async () => {
    state.registry = async () => ({ data: { channels: ['email', 'in_app'] }, error: null })
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': false })
    write.mockClear()
    state.profile = OK_PROFILE // an SA
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({})
  })

  it('owner digest with in_app OFF (or no registry row): a plain admin\'s value is not accepted and the stored one is kept', async () => {
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': true } }, error: null })
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    for (const registry of [{ data: { channels: ['email'] }, error: null }, { data: null, error: null }]) {
      write.mockClear()
      state.registry = async () => registry
      await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
      expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': true })
    }
  })

  it('owner digest, in_app OFF but the admin can still see an owner-digest row in the notification center: the switch stays, a new value is accepted (#1859)', async () => {
    state.registry = async () => ({ data: { channels: ['email'] }, error: null })
    state.view = async () => ({ data: [{ id: 'n1' }], error: null })
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': true } }, error: null })
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': false })
  })

  it('owner digest, in_app OFF, no visible row, but a STORED opt-out: the admin can undo it (#1859)', async () => {
    state.registry = async () => ({ data: { channels: ['email'] }, error: null })
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': false } }, error: null })
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': true }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': true })
  })

  it('owner digest, in_app OFF, no visible row and no opt-out: a crafted value is refused and the stored one kept (#1859)', async () => {
    state.registry = async () => ({ data: { channels: ['email'] }, error: null })
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': true } }, error: null })
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': true })
  })

  it('a visible owner-digest row never gives a non-admin the switch (#1859)', async () => {
    state.view = async () => ({ data: [{ id: 'n1' }], error: null })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': false }, channelEmail: true, phoneNumber: null }) // an SA
    expect(write.mock.calls[0][0].prefs).toEqual({})
  })

  it('a hidden weekly digest switch cannot be changed by a crafted call: plain admin, super admin without a department, out-of-scope manager', async () => {
    const both = { 'deployment_stats.weekly_digest': false, 'deployment_stats.weekly_digest_department': false }
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': true } }, error: null })
    const cases: [string, Record<string, unknown>, Record<string, boolean>][] = [
      ['plain admin', { roles: ['admin'], status: 'active' }, { 'deployment_stats.weekly_digest': true }],
      ['super admin, not a manager', { roles: ['admin', 'super_admin'], status: 'active', manager_classifications: [] }, { 'deployment_stats.weekly_digest': false }],
      ['manager, out-of-scope classification', { roles: ['admin', 'department_manager'], status: 'active', manager_classifications: ['not_a_scope'] }, { 'deployment_stats.weekly_digest': true }],
    ]
    for (const [name, profile, expected] of cases) {
      write.mockClear()
      state.profile = async () => ({ data: profile, error: null })
      await saveNotificationPrefs('u1', { prefs: both, channelEmail: true, phoneNumber: null })
      expect(write.mock.calls[0][0].prefs, name).toEqual(expected)
    }
  })

  it('preserves a stored switch outside the audience (a role change never re-enables it)', async () => {
    state.stored = async () => ({ data: { prefs: { 'sa_payroll.period_digest': false } }, error: null })
    await saveNotificationPrefs('u1', {
      prefs: { 'sa_payroll.period_digest': true, 'sa_payroll.open_duty_nudge': false },
      channelEmail: true,
      phoneNumber: null,
    })
    const prefs = write.mock.calls[0][0].prefs
    expect(prefs['sa_payroll.period_digest']).toBe(false)
    expect(prefs['sa_payroll.open_duty_nudge']).toBe(false)
  })

  it('a login with only a retired role can save any known optional kind', async () => {
    state.profile = async () => ({ data: { status: 'active', roles: ['discipline_officer'] }, error: null })
    await saveNotificationPrefs('u1', {
      prefs: { 'sa_payroll.period_digest': false, 'sa_payroll.open_duty_nudge': false },
      channelEmail: true,
      phoneNumber: null,
    })
    expect(write.mock.calls[0][0].prefs).toEqual({
      'sa_payroll.period_digest': false,
      'sa_payroll.open_duty_nudge': false,
    })
  })

  it('a MISSING preferences row is a normal answer: the save goes ahead', async () => {
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false }, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: true })
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.open_duty_nudge': false })
  })
})

const FAILS: [string, () => Promise<unknown>][] = [
  ['a returned error', async () => ({ data: null, error: { code: 'XX000', message: 'boom-secret' } })],
  ['a status-0 network failure', async () => ({ data: null, error: { message: 'fetch failed' }, status: 0 })],
  ['status 0 without an error object', async () => ({ data: null, error: null, status: 0 })],
  ['a rejected request', async () => { throw new Error('boom-secret') }],
]

describe.each([['the profiles (roles) read', 'profile'], ['the stored-preferences read', 'stored'], ['the owner digest registry read', 'registry'], ['the owner-digest rows read (v_notification_center)', 'view']] as const)('a failed %s', (_n, which) => {
  it.each(FAILS)('%s: refuses, no write', async (_f, fail) => {
    state[which] = fail
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false }, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(write).not.toHaveBeenCalled()
    expect(invalidateBellCache).not.toHaveBeenCalled()
    expect(JSON.stringify(spy.mock.calls)).not.toContain('boom-secret')
    spy.mockRestore()
  })
})

describe('saveNotificationPrefs refusals', () => {
  it('a profile read that finds NO row (not an error) is refused too: the audience cannot be established', async () => {
    state.profile = async () => ({ data: null, error: null })
    const res = await saveNotificationPrefs('u1', { prefs: {}, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(write).not.toHaveBeenCalled()
  })

  it('a failed profile read does NOT widen the audience to everything (the [] roles => all audiences trap)', async () => {
    state.profile = FAILS[0][1]
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.period_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it.each(['inactive', 'pending', 'rejected'])('a %s profile is refused: activeRolesOf gives [] and [] would mean every audience, so nothing is written', async (status) => {
    state.profile = async () => ({ data: { status, roles: ['guard'] }, error: null })
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.period_digest': false, 'sa_payroll.open_duty_nudge': false }, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(write).not.toHaveBeenCalled()
    expect(invalidateBellCache).not.toHaveBeenCalled()
  })
})

describe('saveNotificationPrefs merge with the stored prefs (#1876)', () => {
  it('an allowed kind the client did not send keeps its stored opt-out', async () => {
    state.profile = async () => ({ data: { status: 'active', roles: ['admin', 'super_admin'] }, error: null })
    state.stored = async () => ({ data: { prefs: { 'deployment_stats.weekly_digest': false, 'sa_payroll.period_digest': true } }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.period_digest': false }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'deployment_stats.weekly_digest': false, 'sa_payroll.period_digest': false })
  })

  it('a sent allowed kind overwrites the stored value', async () => {
    state.stored = async () => ({ data: { prefs: { 'sa_payroll.open_duty_nudge': false } }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': true }, channelEmail: true, phoneNumber: null })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.open_duty_nudge': true })
  })

  it('an outside-audience kind keeps its stored value and ignores a sent one; non-boolean and unknown stored keys are dropped', async () => {
    state.stored = async () => ({ data: { prefs: { 'sa_payroll.period_digest': false, 'sa_payroll.open_duty_nudge': 'no', 'not.a.kind': false } }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.period_digest': true }, channelEmail: true, phoneNumber: null }) // an SA is outside the period digest audience
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.period_digest': false })
  })
})

describe('saveNotificationPrefs failure copy', () => {
  it('never returns the database error text', async () => {
    write.mockResolvedValueOnce({ error: { message: 'duplicate key value violates unique constraint "x"' } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await saveNotificationPrefs('u1', { prefs: {}, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(invalidateBellCache).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('saveNotificationPrefs bell cache', () => {
  it('a successful save drops the caller\'s cached bell once, so a switched-off notice leaves the bell at once', async () => {
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false }, channelEmail: true, phoneNumber: null })
    expect(res).toEqual({ ok: true })
    expect(invalidateBellCache).toHaveBeenCalledTimes(1)
    expect(invalidateBellCache).toHaveBeenCalledWith('u1')
  })

  it('a refused save (failed read) leaves the cache alone', async () => {
    state.stored = FAILS[0][1]
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveNotificationPrefs('u1', { prefs: {}, channelEmail: true, phoneNumber: null })
    expect(invalidateBellCache).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('a write error leaves the cache alone', async () => {
    write.mockResolvedValueOnce({ error: { message: 'x' } })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveNotificationPrefs('u1', { prefs: {}, channelEmail: true, phoneNumber: null })
    expect(invalidateBellCache).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('saveNotificationPrefs concurrent writers and partial input', () => {
  it('a write that lands between our read and our write is not lost: the retry merges onto the NEWER stored row', async () => {
    const reads = [
      { data: { prefs: {}, channel_email: true, phone_number: null, updated_at: 'v1' }, error: null },
      { data: { prefs: { 'sa_payroll.unsubmitted_nudge': false }, channel_email: true, phone_number: null, updated_at: 'v2' }, error: null }, // another tab / an unsubscribe link
    ]
    state.stored = async () => reads.shift() ?? reads[0]
    write.mockResolvedValueOnce({ error: null, data: [] }) // 0 rows matched: someone wrote after v1
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false } })
    expect(res).toEqual({ ok: true })
    expect(write).toHaveBeenCalledTimes(2)
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.open_duty_nudge': false })
    expect(write.mock.calls[1][0].prefs).toEqual({ 'sa_payroll.unsubmitted_nudge': false, 'sa_payroll.open_duty_nudge': false })
    expect(invalidateBellCache).toHaveBeenCalledTimes(1)
  })

  it('the owner-digest audience is judged on the FRESH stored row inside each attempt', async () => {
    state.profile = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
    state.registry = async () => ({ data: { channels: ['email'] }, error: null })
    const reads = [
      { data: { prefs: {}, updated_at: 'v1' }, error: null }, // no opt-out yet: a plain admin has no switch, a crafted value is refused
      { data: { prefs: { 'deployment_stats.weekly_digest': false }, updated_at: 'v2' }, error: null }, // opt-out landed: the admin may undo it
    ]
    state.stored = async () => reads.shift() ?? reads[0]
    write.mockResolvedValueOnce({ error: null, data: [] })
    await saveNotificationPrefs('u1', { prefs: { 'deployment_stats.weekly_digest': true } })
    expect(write.mock.calls[0][0].prefs).toEqual({})
    expect(write.mock.calls[1][0].prefs).toEqual({ 'deployment_stats.weekly_digest': true })
  })

  it('conflicts on every attempt give the save-failed text and leave the bell cache alone', async () => {
    state.stored = async () => ({ data: { prefs: {}, updated_at: 'v1' }, error: null })
    write.mockResolvedValue({ error: null, data: [] })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false } })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(write).toHaveBeenCalledTimes(3)
    expect(invalidateBellCache).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('an omitted channelEmail / phoneNumber keeps the stored values (they are not written at all)', async () => {
    state.stored = async () => ({ data: { prefs: {}, channel_email: false, phone_number: '0917 000 0000', updated_at: 'v1' }, error: null })
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false } })
    const cols = write.mock.calls[0][0]
    expect(cols).not.toHaveProperty('channel_email')
    expect(cols).not.toHaveProperty('phone_number')
  })

  it('a sent channelEmail / phoneNumber is written, and a sent null phone clears it', async () => {
    state.stored = async () => ({ data: { prefs: {}, channel_email: true, phone_number: '0917', updated_at: 'v1' }, error: null })
    await saveNotificationPrefs('u1', { prefs: {}, channelEmail: false, phoneNumber: null })
    expect(write.mock.calls[0][0]).toMatchObject({ channel_email: false, phone_number: null })
    write.mockClear()
    await saveNotificationPrefs('u1', { prefs: {}, phoneNumber: '  0918 111  ' })
    expect(write.mock.calls[0][0]).toMatchObject({ phone_number: '0918 111' })
    expect(write.mock.calls[0][0]).not.toHaveProperty('channel_email')
  })

  it('a first-ever row takes today\'s defaults for what was not sent: email on, no phone', async () => {
    await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false } })
    expect(write.mock.calls[0][0]).toMatchObject({ user_id: 'u1', channel_email: true, phone_number: null })
  })

  it('an omitted prefs map changes no switch', async () => {
    state.stored = async () => ({ data: { prefs: { 'sa_payroll.open_duty_nudge': false }, updated_at: 'v1' }, error: null })
    const res = await saveNotificationPrefs('u1', { channelEmail: false })
    expect(res).toEqual({ ok: true })
    expect(write.mock.calls[0][0].prefs).toEqual({ 'sa_payroll.open_duty_nudge': false })
  })
})

describe('saveNotificationPrefs — own-row guard (viewing as someone else)', () => {
  const REFUSED_WHILE_VIEWING = 'Not saved while viewing as someone else'

  it('refuses while impersonating: guard text, no read, no write, no cache drop', async () => {
    cookieState.impersonating = true
    const res = await saveNotificationPrefs('u1', { prefs: { 'sa_payroll.open_duty_nudge': false }, channelEmail: false })
    expect(res).toEqual({ ok: false, error: REFUSED_WHILE_VIEWING })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(invalidateBellCache).not.toHaveBeenCalled()
  })

  it('refuses when the form was mounted for another user than the signed-in one', async () => {
    const res = await saveNotificationPrefs('someone-else', { channelEmail: false })
    expect(res).toEqual({ ok: false, error: 'Signed-in user changed' })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })

  it('signed out: refuses with Not authenticated and touches nothing', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await saveNotificationPrefs('u1', { channelEmail: false })).toEqual({ ok: false, error: 'Not authenticated' })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  })
})
