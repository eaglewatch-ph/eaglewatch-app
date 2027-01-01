// The sound-off duty guards added after JO Ruperto's split duty (2026-10-07):
// a Start filed minutes after an End asks first, and an edit records what it
// actually changed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { fakeWith, so, uid } from '@/__tests__/lib/sa-payroll/corrections/fake-admin'

let fake = fakeSupabase({ tables: {} })
const audit = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const softDelete = vi.hoisted(() => vi.fn())
const adminGate = vi.hoisted(() => vi.fn())
const mergeAdmin = vi.hoisted(() => ({ client: null as unknown, rpc: vi.fn() }))

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'sa1',
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: audit,
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' }, sa_soundoff: { merge_split_duty: 'm' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: softDelete }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: adminGate }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => mergeAdmin.client }))
// updateSASoundoff's canonical read + engine verdict has its own suites (guard-prepare.test.ts, edit-guarded.test.ts); here the verdict is "fine".
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: async () => ({ ok: true, fingerprint: 'fp', ts: [] }) }))
vi.mock('@/lib/sa-payroll/submitted-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submitted-window')>()),
  loadSubmittedWindows: async () => ({ ok: true, windows: [] }),
}))

import { mergeSplitSaDuty, submitSASoundoff, updateSASoundoff } from '../actions'

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

function startForm(confirm = false) {
  const fd = new FormData()
  fd.set('entry_type', 'start')
  fd.set('shift', 'DS')
  fd.set('photo_url', 'https://example.test/p.jpg')
  fd.set('latitude', '15.8')
  fd.set('longitude', '120.4')
  if (confirm) fd.set('confirm_quick_restart', '1')
  return fd
}

// sa_soundoffs selects: latest Start, the End after it (findOpenSaStart), then
// the duplicate check; insert succeeds.
function setupClosedDuty(endMinutesAgo: number) {
  const start = { id: 's1', submitted_at: minutesAgo(600), shift: 'DS' }
  const end = { id: 'e1', submitted_at: minutesAgo(endMinutesAgo), shift: 'DS' }
  fake = fakeSupabase({
    tables: { sa_soundoffs: { select: [{ data: start }, { data: end }, { data: null }], insert: { error: null } } },
  })
  return end
}

beforeEach(() => {
  audit.mockClear()
  softDelete.mockReset()
  mergeAdmin.rpc.mockReset()
  adminGate.mockReset().mockResolvedValue({ ok: true, access: { userId: 'admin1', isAdmin: true } })
})

describe('submitSASoundoff — Start minutes after an End', () => {
  it('asks first instead of starting a second duty (no insert)', async () => {
    const end = setupClosedDuty(1)
    const res = await submitSASoundoff({}, startForm())
    expect(res).toEqual({ quick_restart: { id: 'e1', submitted_at: end.submitted_at, shift: 'DS', minutes: 1 } })
    expect(fake.calls.some((c) => c.op === 'insert')).toBe(false)
  })

  it('files the Start once the SA confirms', async () => {
    setupClosedDuty(1)
    await expect(submitSASoundoff({}, startForm(true))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
    expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(1)
  })

  it('does not ask once the window has passed', async () => {
    setupClosedDuty(16)
    await expect(submitSASoundoff({}, startForm())).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
  })
})

// #761: queued sound-offs that arrive late.
describe('submitSASoundoff — queued, sent later', () => {
  afterEach(() => { vi.useRealTimers() })

  // Catches: midnight passing between the lateness check and the insert (whose time is the database's), so yesterday's Start is filed on the new day.
  it('stops a Start when midnight passes between the first check and the insert', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-09-30T23:59:59+08:00'), toFake: ['Date'] })
    const nothing = () => { vi.setSystemTime(new Date('2026-10-01T00:00:02+08:00')); return { data: null } }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: nothing, insert: { error: null } } } })
    const fd = startForm()
    fd.set('saved_ms_ago', String(4 * 3_600_000))
    expect(await submitSASoundoff({}, fd)).toMatchObject({ late: true, error: expect.stringMatching(/Sep 30, 2026.*was not recorded/) })
    expect(fake.calls.some((c) => c.op === 'insert')).toBe(false)
  })

  // Catches: the database dating a queued Start at the insert, after midnight, although its day was checked before that.
  it('files a queued Start at the instant its day was checked; an online filing keeps the database time', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-09-30T20:00:00+08:00'), toFake: ['Date'] })
    const empty = () => fakeSupabase({ tables: { sa_soundoffs: { select: { data: null }, insert: { error: null } } } })
    const inserted = () => (fake.calls.find((c) => c.op === 'insert')?.payload ?? {}) as { submitted_at?: string }
    const filed = { digest: expect.stringContaining('sa_soundoff_submitted') }
    fake = empty()
    const queued = startForm()
    queued.set('saved_ms_ago', '3000')
    await expect(submitSASoundoff({}, queued)).rejects.toMatchObject(filed)
    expect(inserted().submitted_at).toBe('2026-09-30T12:00:00.000Z')
    fake = empty()
    await expect(submitSASoundoff({}, startForm())).rejects.toMatchObject(filed)
    expect(inserted()).not.toHaveProperty('submitted_at')
  })

  // Catches: a stalled request, whose time the database refuses as too old, failing the queued Start for good.
  it('keeps a queued Start whose filing time the database refused as too old', async () => {
    const error = { code: '42501', message: "A sound-off's time is set when it is filed; only a payroll correction can change it." }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: { data: null }, insert: { error } } } })
    const fd = startForm()
    fd.set('saved_ms_ago', '3000')
    expect((await submitSASoundoff({}, fd)).retryAfter).toBeGreaterThan(0)
  })

  // Catches: the End queued behind a stopped Start being told its duty is "already ended" by an older duty's End, or to file a Start now.
  it('keeps already_ended for a queued End only when the closing End was filed after it was saved', async () => {
    const endForm = (savedMinutesAgo: number | null) => {
      const fd = new FormData()
      fd.set('entry_type', 'end')
      if (savedMinutesAgo !== null) fd.set('saved_ms_ago', String(savedMinutesAgo * 60_000))
      return fd
    }
    setupClosedDuty(120) // that End is older than this one: it closed an earlier duty
    const older = await submitSASoundoff({}, endForm(60))
    expect(older.already_ended).toBeUndefined()
    expect(older.error).toMatch(/tell head office.*Do not file a new Start/)
    setupClosedDuty(30)
    expect((await submitSASoundoff({}, endForm(60))).already_ended).toMatchObject({ id: 'e1' })
    setupClosedDuty(120)
    expect((await submitSASoundoff({}, endForm(null))).already_ended).toMatchObject({ id: 'e1' })
  })
})

// #761: a queued End saved before the day of a duty's Start cannot be that duty's End.
describe('submitSASoundoff — a queued End against a later duty', () => {
  // Saved Monday 5 PM (Manila), sent Tuesday 6 PM.
  beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-05-05T18:00:00+08:00'), toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })
  const mondayEnd = () => {
    const fd = new FormData()
    fd.set('entry_type', 'end')
    fd.set('photo_url', 'https://example.test/p.jpg')
    fd.set('saved_ms_ago', String(25 * 3_600_000))
    return fd
  }
  const tuesdayDuty = (end: unknown) => {
    const start = { id: 's2', submitted_at: '2026-05-05T08:00:00+08:00', shift: 'DS' }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: [{ data: start }, { data: end }, { data: null }], insert: { error: null } } } })
  }

  // Catches: Monday's End closing the Start filed on Tuesday, which changes Tuesday's paid hours.
  it('leaves a Start filed on a later day open', async () => {
    tuesdayDuty(null)
    expect((await submitSASoundoff({}, mondayEnd())).confirm_start).toMatchObject({ id: 's2' })
    expect(fake.calls.some((c) => c.op === 'insert')).toBe(false)
  })

  // Catches: Monday's missing duty reported as "already ended" because Tuesday's duty has an End, so it gets discarded.
  it('is not told that a later duty was its own', async () => {
    tuesdayDuty({ id: 'e2', submitted_at: '2026-05-05T17:00:00+08:00', shift: 'DS' })
    const res = await submitSASoundoff({}, mondayEnd())
    expect(res.already_ended).toBeUndefined()
    expect(res.error).toMatch(/tell head office.*Do not file a new Start/)
  })
})

// #761 / #789: a queued End saved before the latest Start was filed is that Start's End only when something says so.
describe('submitSASoundoff — which Start a queued End may close', () => {
  // Filed at 8 AM; it is now 9 AM (Manila), so an End saved 3 hours ago was saved at 6 AM.
  beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-05-05T09:00:00+08:00'), toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })
  const end = (hoursAgo: number, extra: Record<string, string> = {}) => {
    const fd = new FormData()
    fd.set('entry_type', 'end')
    fd.set('photo_url', 'https://example.test/p.jpg')
    fd.set('saved_ms_ago', String(hoursAgo * 3_600_000))
    for (const [k, v] of Object.entries(extra)) fd.set(k, v)
    return fd
  }
  const openDuty = (startedAt = '2026-05-05T08:00:00+08:00') => {
    const start = { id: 's3', submitted_at: startedAt, shift: 'NS', client_submission_id: 'cs-start' }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: [{ data: start }, { data: null }], insert: { error: null } } } })
  }
  const online = (extra: Record<string, string> = {}) => {
    const fd = end(0, extra)
    fd.delete('saved_ms_ago')
    return fd
  }
  // The question, with the Start's date and time for a page that cannot show it.
  const asked = { confirm_start: { id: 's3', submitted_at: '2026-05-05T08:00:00+08:00' }, error: expect.stringMatching(/started on May 5, 2026.*8:00\s?AM.*open this page again/) }
  const inserted = () => fake.calls.some((c) => c.op === 'insert')

  // Catches: a night End saved at 6 AM closing the Start filed at 8 AM, which records a short duty as the SA's hours.
  it.each<[string, number, Record<string, string>]>([
    ['saved before it, with no proof', 3, { queued_start_submission: '' }],
    ['saved on an earlier day, by an older app that notes nothing', 10, {}],
    ['computed 1 minute after it (the save time reads a little late)', 59 / 60, { queued_start_submission: '' }],
    ['saved before it, queued after another Start', 3, { queued_start_submission: 'cs-other' }],
    ['with an unknown save time (phone clock moved back)', -2, { queued_start_submission: '' }],
    ['saved before it the same day, with nothing noted (unreadable queue or older app)', 3, {}],
  ])('asks, and writes nothing, for an End %s', async (_case, hoursAgo, extra) => {
    openDuty()
    expect(await submitSASoundoff({}, end(hoursAgo, extra))).toEqual(asked)
    expect(inserted()).toBe(false)
  })

  // Catches: a page opened offline (it names no Start) ending, once back online, a Start that replaced the one it showed.
  it('asks for an online End naming no Start, and files it once the answer names the Start', async () => {
    openDuty()
    expect(await submitSASoundoff({}, online())).toEqual(asked)
    expect(inserted()).toBe(false)
    openDuty()
    await expect(submitSASoundoff({}, online({ expected_start_id: 's3' }))).rejects.toMatchObject({ digest: expect.stringContaining('sa_soundoff_submitted') })
    expect(inserted()).toBe(true)
    // Without it the database lets this End close a Start that replaced the open one between the check and the insert.
    expect(fake.calls.find((c) => c.op === 'insert')?.headers).toEqual({ 'x-ew-expected-start': 's3' })
  })

  // Catches: a staff backfill's noon stamp read as its filing time, so a night's End saved at 1 PM closes it unasked.
  it('asks for an End saved after a Start backfilled by staff at noon', async () => {
    openDuty('2026-05-04T12:00:00+08:00')
    expect((await submitSASoundoff({}, end(20, { queued_start_submission: '' }))).confirm_start).toMatchObject({ id: 's3' })
    expect(inserted()).toBe(false)
  })

  // Catches: an End proven to be this duty's, but with an unknown save time, told "no open Start" when its duty was already ended.
  it('says already ended for a proven End whose save time is unknown', async () => {
    const start = { id: 's3', submitted_at: '2026-05-05T08:00:00+08:00', shift: 'NS', client_submission_id: 'cs-start' }
    const closed = { id: 'e3', submitted_at: '2026-05-05T08:30:00+08:00', shift: 'NS' }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: [{ data: start }, { data: closed }], insert: { error: null } } } })
    expect((await submitSASoundoff({}, end(-2, { expected_start_id: 's3' }))).already_ended).toMatchObject({ id: 'e3' })
    expect(inserted()).toBe(false)
  })

  // Catches: an unproven End with an unknown save time, from an older app, told another duty's End was its own, so it gets discarded.
  it('does not say already ended for an unproven End whose save time is unknown', async () => {
    const start = { id: 's3', submitted_at: '2026-05-05T08:00:00+08:00', shift: 'NS', client_submission_id: 'cs-start' }
    const closed = { id: 'e3', submitted_at: '2026-05-05T08:30:00+08:00', shift: 'NS' }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: [{ data: start }, { data: closed }], insert: { error: null } } } })
    const res = await submitSASoundoff({}, end(-2))
    expect(res.already_ended).toBeUndefined()
    expect(res.error).toMatch(/tell head office.*Do not file a new Start/)
    expect(inserted()).toBe(false)
  })

  // Catches: a 6 AM End told it is the 7 PM End of a duty started that evening, so the SA discards the only record of it.
  it('does not say already ended for an End saved before that whole duty, with nothing noted', async () => {
    const start = { id: 's4', submitted_at: '2026-05-04T18:00:00+08:00', shift: 'NS', client_submission_id: 'cs-start' }
    const closed = { id: 'e4', submitted_at: '2026-05-04T19:00:00+08:00', shift: 'NS' }
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: [{ data: start }, { data: closed }], insert: { error: null } } } })
    const res = await submitSASoundoff({}, end(27)) // saved May 4, 6 AM
    expect(res.already_ended).toBeUndefined()
    expect(res.error).toMatch(/tell head office.*Do not file a new Start/)
    expect(inserted()).toBe(false)
  })

  // Catches: a form opened for a Start since closed elsewhere, ending the replacement Start and changing its paid hours.
  it('writes nothing for a queued End whose form named another Start', async () => {
    openDuty()
    expect(await submitSASoundoff({}, end(50 / 60, { queued_start_submission: '', expected_start_id: 's-old' }))).toMatchObject({ late: true, error: expect.stringMatching(/Do not file a new Start/) })
    expect(inserted()).toBe(false)
  })

  // Catches: the same stale form sent with signal, ending the replacement Start.
  it('writes nothing for an online End whose form named another Start', async () => {
    openDuty()
    const fd = end(0, { expected_start_id: 's-old' })
    fd.delete('saved_ms_ago')
    expect((await submitSASoundoff({}, fd)).error).toMatch(/open Start of Duty changed/)
    expect(inserted()).toBe(false)
  })

  // Catches: the proof rule refusing a genuine End (the duty stays open and the SA's hours are not recorded).
  it.each<[string, number, Record<string, string>]>([
    ['of the Start queued before it on the phone (stamped when it was sent)', 3, { queued_start_submission: 'cs-start' }],
    ['saved after a Start filed online', 0, {}],
    ['saved 10 minutes after the Start, with no queued Start on the phone', 50 / 60, { queued_start_submission: '' }],
    ['naming the open Start, although the save time reads a day early', 27, { expected_start_id: 's3' }],
    ['naming the open Start, with the phone clock moved back', -2, { expected_start_id: 's3' }],
    ['of the Start queued before it, although the form named an earlier one', 3, { queued_start_submission: 'cs-start', expected_start_id: 's-old' }],
  ])('files an End %s', async (_case, hoursAgo, extra) => {
    openDuty()
    await expect(submitSASoundoff({}, end(hoursAgo, extra))).rejects.toMatchObject({ digest: expect.stringContaining('sa_soundoff_submitted') })
    expect(inserted()).toBe(true)
  })
})

describe('updateSASoundoff — the audit row says what changed', () => {
  // The write is the service-role RPC edit_sa_soundoff_guarded; `saved` is the STORED row it returns as `after` (null = echo the submitted values).
  function setupEdit(saved: Record<string, unknown> | null = null) {
    fake = fakeSupabase({
      tables: {
        sa_soundoffs: {
          select: {
            data: {
              id: 'r1', submitted_by: 'u1', status: 'on_duty', sa_id: 'sa1', type: 'start',
              submitted_at: minutesAgo(60), shift: 'DS', cities: ['Tarlac'],
            },
          },
        },
        profiles: { select: { data: { roles: [] } } },
      },
    })
    mergeAdmin.client = {
      // loadOwnEmployeeIds: the user is employee sa1
      from: () => ({ select: () => ({ or: async () => ({ data: [{ id: 'sa1' }], error: null }) }) }),
      rpc: async () => ({ data: { status: 'edited', windows: [], before: {}, ...(saved ? { after: saved } : { after: undefined }) }, error: null }),
    }
  }

  it('logs only the changed fields, with before and after', async () => {
    setupEdit()
    const fd = new FormData()
    fd.set('id', 'r1')
    fd.set('version', 'v-1')
    fd.set('entry_type', 'end')
    fd.set('shift', 'DS')
    fd.append('cities', 'Tarlac')
    await expect(updateSASoundoff({}, fd)).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'e',
      resourceId: 'r1',
      metadata: { sa: true, changed: ['type'], before: { type: 'start' }, after: { type: 'end' } },
    }))
  })

  it('diffs against the stored row (the trigger canonicalised the city), not the submitted one', async () => {
    setupEdit({ status: 'on_duty', type: 'start', shift: 'DS', cities: ['Tarlac'] })
    const fd = new FormData()
    fd.set('id', 'r1')
    fd.set('version', 'v-1')
    fd.set('entry_type', 'start')
    fd.set('shift', 'DS')
    fd.append('cities', 'Tarlac City') // an alias the trigger maps back to Tarlac
    await expect(updateSASoundoff({}, fd)).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(audit.mock.calls[0][0].metadata).toEqual({ sa: true, changed: [], before: {}, after: {} })
  })

  it('logs an empty change list for a save that changed nothing', async () => {
    setupEdit()
    const fd = new FormData()
    fd.set('id', 'r1')
    fd.set('version', 'v-1')
    fd.set('entry_type', 'start')
    fd.set('shift', 'DS')
    fd.append('cities', 'Tarlac')
    await expect(updateSASoundoff({}, fd)).rejects.toMatchObject({ digest: expect.stringContaining('flash=saved') })
    expect(audit.mock.calls[0][0].metadata).toEqual({ sa: true, changed: [], before: {}, after: {} })
  })
})

describe('mergeSplitSaDuty', () => {
  // The 10-07 shape in a seeded period (May 2026): Start, End, Start 25 s later, End. The write is the guarded RPC (all-or-nothing),
  // faked here; the full behaviour matrix (windows, fingerprint, ambiguity, strict reads) is in
  // __tests__/app/dashboard/reports/securityassistant/soundoff/merge-split-duty.test.ts.
  const S1 = () => so(1, 'start', '2026-05-05T21:58:43Z')
  const E1 = () => so(2, 'end', '2026-05-06T07:09:06Z')
  const S2 = () => so(3, 'start', '2026-05-06T07:09:31Z')
  const E2 = () => so(4, 'end', '2026-05-06T10:24:03Z')
  type Row = Record<string, unknown>
  function setupTimeline(rows: Row[] = [S1(), E1(), S2(), E2()], commit: (rows: Row[], ids: string[]) => void = (rs, ids) => { for (const r of rs) if (ids.includes(r.id as string)) { r.deleted_at = 'x'; r.deleted_by = 'admin1' } }) {
    const admin = fakeWith(rows, { tables: { employees: [] } })
    mergeAdmin.rpc.mockImplementation(async (_fn: string, a: { p_ids: string[] }) => {
      commit(rows, a.p_ids)
      return { data: { status: 'trashed', count: a.p_ids.length, windows: [{ start: '2026-05-01', end: '2026-05-15' }] }, error: null }
    })
    mergeAdmin.client = { ...(admin.client as object), rpc: mergeAdmin.rpc }
    return admin
  }

  it('trashes the End between and the second Start through the guarded RPC, and audits the merge', async () => {
    setupTimeline()
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ ok: true, merged: 2 })
    expect(mergeAdmin.rpc).toHaveBeenCalledTimes(1)
    expect(mergeAdmin.rpc.mock.calls[0][0]).toBe('trash_sa_soundoffs_guarded')
    expect(mergeAdmin.rpc.mock.calls[0][1]).toMatchObject({ p_ids: [uid(2), uid(3)] })
    expect(softDelete).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'm',
      resourceId: uid(3),
      metadata: expect.objectContaining({ trashed_ids: [uid(2), uid(3)], trashed: 2, previous_start_id: uid(1), merged_end_id: uid(4), verified: true }),
    }))
  })

  it('refuses a non-admin before reading anything', async () => {
    adminGate.mockResolvedValue({ ok: false, error: 'Only admins can merge duties' })
    const admin = setupTimeline()
    expect(await mergeSplitSaDuty(uid(3))).toEqual({ error: 'Only admins can merge duties' })
    expect(admin.requests).toHaveLength(0)
    expect(mergeAdmin.rpc).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it('refuses when the plan does not allow it (gap too long) and trashes nothing', async () => {
    setupTimeline([S1(), E1(), so(3, 'start', '2026-05-06T09:30:00Z'), E2()])
    const res = await mergeSplitSaDuty(uid(3))
    expect(res).toMatchObject({ error: expect.stringMatching(/more than 60 minutes/) })
    expect(mergeAdmin.rpc).not.toHaveBeenCalled()
  })

  it('does not claim success when the read-back shows a different pairing (a concurrent change)', async () => {
    // someone trashed the earlier Start meanwhile: E2 now closes nothing
    setupTimeline(undefined, (rs, ids) => {
      for (const r of rs) if (ids.includes(r.id as string)) { r.deleted_at = 'x'; r.deleted_by = 'admin1' }
      rs.find((r) => r.id === uid(1))!.deleted_at = 'y'
    })
    expect(await mergeSplitSaDuty(uid(3))).toMatchObject({ error: expect.stringMatching(/changed at the same time/) })
    expect(audit.mock.calls[0][0].metadata.verified).toBe(false)
  })
})
