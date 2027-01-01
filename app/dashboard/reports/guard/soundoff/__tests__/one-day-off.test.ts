// Behavioural coverage for the one-day-off-per-Manila-day index (migration
// 20260928190000): what each guard-side write path DOES when Postgres refuses
// a write with 23505. day-off-rule.test.ts only reads source text.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ONE_STORE_DB_REFUSAL, ONE_STORE_DB_REFUSAL_SELF } from '@/lib/soundoff/one-store-per-day'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'
import {
  fakeSupabase, dayOffViolation, clientSubmissionViolation, type Result, type TableScript,
} from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
const requireSAScope = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds: async () => null,
}))

import { submitGuardSoundoff, updateGuardSoundoff, createGuardSoundoffAsSA } from '../actions'

// The one-store-per-day check (lib/soundoff/one-store-per-day) reads: window start/end rows,
// latest Start before it, latest End before it, day-offs — all empty here.
const NO_OTHER_STORE_READS = [{ data: [] }, { data: [] }, { data: [] }, { data: [] }]

// The open-Start read is ONE my_open_start rpc (#3240); a sequence answers it call by call (the last one repeats): [] = no open Start, [row] = open.
const openStartSeq = (...answers: Array<unknown[] | { error: unknown }>) => {
  let i = 0
  return () => {
    const a = answers[Math.min(i++, answers.length - 1)]
    return Array.isArray(a) ? { data: a, error: null } : { data: null, error: a.error }
  }
}

const EXISTING = { id: 'existing-1', type: 'day_off', shift: null, submitted_at: '2026-09-30T01:00:00Z' }

function submitTables(insertErr: unknown, refetch: unknown): Record<string, TableScript> {
  return {
    employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
    detachments: { select: { data: { status: 'active' } } },
    guard_soundoffs: {
      // 1: client_submission_id lookup (only when the form sends one),
      // 2: worked-rows (day_off block), 3: pre-insert duplicate check, then the one-store reads,
      // then the re-read after the refused insert.
      select: [{ data: null }, { data: [] }, { data: null }, ...NO_OTHER_STORE_READS, { data: refetch }],
      insert: { data: null, error: insertErr },
    },
  }
}

function dayOffForm(withSubmissionId = false) {
  const fd = new FormData()
  fd.set('type', 'day_off')
  fd.set('detachment_id', 'd1')
  if (withSubmissionId) fd.set('client_submission_id', 'cs-1')
  return fd
}

// With a client_submission_id the first select is the replay lookup; without
// it that select never happens, so drop it from the queue.
function useSubmit(insertErr: unknown, refetch: unknown, withSubmissionId: boolean) {
  const tables = submitTables(insertErr, refetch)
  if (!withSubmissionId) (tables.guard_soundoffs.select as unknown[]).shift()
  fake = fakeSupabase({ tables })
}

beforeEach(() => { fake = fakeSupabase({ tables: {} }); requireSAScope.mockReset() })

describe('submitGuardSoundoff — day-off refused by the one-day-off index', () => {
  it('returns { duplicate } (not ok) when the existing day-off is found', async () => {
    useSubmit(dayOffViolation('guard_soundoffs'), EXISTING, false)
    const res = await submitGuardSoundoff({}, dayOffForm())
    expect(res).toEqual({ duplicate: EXISTING })
    expect(res.ok).toBeUndefined()
  })

  it('returns the friendly day-off message when the existing row cannot be found', async () => {
    useSubmit(dayOffViolation('guard_soundoffs'), null, false)
    const res = await submitGuardSoundoff({}, dayOffForm())
    expect(res).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })

  it('still treats a client_submission_id 23505 as a replay (ok) — the two are distinguished', async () => {
    useSubmit(clientSubmissionViolation('guard_soundoffs'), EXISTING, true)
    const res = await submitGuardSoundoff({}, dayOffForm(true))
    expect(res).toEqual({ ok: true })
  })

  it('surfaces an unrelated Postgres error verbatim, never as ok or the day-off message', async () => {
    useSubmit({ code: '23503', message: 'fk violation' }, null, false)
    expect(await submitGuardSoundoff({}, dayOffForm())).toEqual({ error: 'fk violation' })
  })
})

describe('updateGuardSoundoff — day-off refused by the index', () => {
  function editForm() {
    const fd = new FormData()
    fd.set('id', 'r1')
    fd.set('type', 'day_off')
    fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', ''); fd.set('expected_type', 'day_off')
    return fd
  }
  function setup(updateErr: unknown) {
    fake = fakeSupabase({
      tables: {
        guard_soundoffs: {
          // the row by id (`.single()`), and an empty neighbourhood for the guard's start/end window read
          select: (filters) => (filters.some((f) => f[0] === 'eq' && f[1] === 'id')
            ? { data: { id: 'r1', submitted_by: 'u1', filed_on_behalf: false, type: 'day_off', guard_id: 'g1', detachment_id: null, submitted_at: '2026-09-30T04:00:00.000Z' } }
            : { data: [], error: null }),
          // the write is edit_guard_soundoff_locked (service role): the index refusal arrives as the RPC's error
          update: { data: [{ id: 'r1' }], error: updateErr },
        },
        profiles: { select: { data: { roles: [], status: 'active' } } },
      },
    })
  }

  it('maps the index refusal to ONE_DAY_OFF_MESSAGE, not the raw Postgres text', async () => {
    setup(dayOffViolation('guard_soundoffs'))
    expect(await updateGuardSoundoff({}, editForm())).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })

  it('any other error becomes the fixed copy, never the exception text', async () => {
    setup({ code: '42501', message: 'permission denied' })
    expect(await updateGuardSoundoff({}, editForm())).toEqual({ error: 'Could not save the edit. Try again.' })
  })
})

describe('the database one-store refusal (#2573) on the insert writers', () => {
  const ews01 = { code: 'EWS01', message: 'one_store_clash', details: '2026-11-02' }
  // Catches: a two-store day only the database sees (the guard cannot read the SA-filed row) surfacing as the raw trigger text or "Could not save".
  it('submitGuardSoundoff: EWS01 -> the guard\'s own sentence', async () => {
    useSubmit(ews01, null, false)
    const res = await submitGuardSoundoff({}, dayOffForm())
    expect(res).toEqual({ error: ONE_STORE_DB_REFUSAL_SELF })
  })
  it('createGuardSoundoffAsSA: EWS01 -> the staff sentence', async () => {
    fake = fakeSupabase({
      tables: {
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { error: ews01 } },
      },
    })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
    const res = await createGuardSoundoffAsSA({ guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start', shift: 'DS', hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null }, '/x')
    expect(res).toEqual({ error: ONE_STORE_DB_REFUSAL })
  })
})

describe('createGuardSoundoffAsSA', () => {
  const base = {
    guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start' as 'start' | 'end',
    shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
  }
  function scope() {
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
  }

  it('refuses a type other than start/end at runtime (day_off cannot be backfilled here)', async () => {
    fake = fakeSupabase({ tables: {} })
    scope()
    const res = await createGuardSoundoffAsSA({ ...base, type: 'day_off' as never }, '/x')
    expect(res).toEqual({ error: 'Only Start or End can be backfilled here.' })
    expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(0)
  })

  it('still files a valid start', async () => {
    fake = fakeSupabase({
      tables: { detachments: { select: { data: { status: 'active' } } }, guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { data: { id: 'n1' } } } },
    })
    scope()
    expect(await createGuardSoundoffAsSA(base, '/x')).toEqual({ ok: true })
  })

  // A server action's arguments can carry NaN, which fails every < / > comparison and used to file an End with NULL hours.
  it.each([NaN, null, -1, 48.5, Infinity])('refuses an End with hours %s and writes nothing', async (hoursRendered) => {
    fake = fakeSupabase({ tables: {} })
    scope()
    const res = await createGuardSoundoffAsSA({ ...base, type: 'end', hoursRendered } as never, '/x')
    expect(res).toEqual({ error: 'Hours must be between 0 and 48.' })
    expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(0)
  })

  // #2695: an SA backfilling an End on their OWN employee record was stored as their own report at up to 48 h; the 0.5-24 filing range now follows whose hours.
  describe('End hours above 24 follow whose hours they are', () => {
    // #170: the admin tier's own record is refused before the hours are judged (it used to reach the 0.5-24 range check of #2695).
    const OWN_ERROR = "You can't backfill your own sound-off. Ask another SA or an admin."
    const endAt = (hoursRendered: number) => ({ ...base, type: 'end' as const, hoursRendered })
    const tables = (employees: unknown): Record<string, TableScript> => ({
      employees: { select: employees as never },
      detachments: { select: { data: { status: 'active' } } },
      guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { data: { id: 'n1' } } },
    })
    it('refuses the caller\'s OWN End at 30 h with the own-record refusal and writes nothing (guard g1 is one of the caller\'s employee records)', async () => {
      fake = fakeSupabase({ tables: tables({ data: [{ id: 'g1' }], error: null }) })
      scope()
      expect(await createGuardSoundoffAsSA(endAt(30), '/x')).toEqual({ error: OWN_ERROR })
      expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(0)
    })
    it('accepts a COLLEAGUE\'s End at 30 h (the caller\'s own record is another employee)', async () => {
      fake = fakeSupabase({ tables: tables({ data: [{ id: 'sa-own-employee' }], error: null }) })
      scope()
      expect(await createGuardSoundoffAsSA(endAt(30), '/x')).toEqual({ ok: true })
      expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(1)
    })
    // Catches: the admin exemption of #3224 coming back for in-range hours (an admin filing an End on their own record at 24 h).
    it('refuses the caller\'s own End at 24 h too, an admin included: nobody back-fills their own record', async () => {
      fake = fakeSupabase({ tables: tables({ data: [{ id: 'g1' }], error: null }) })
      scope()
      expect(await createGuardSoundoffAsSA(endAt(24), '/x')).toEqual({ error: OWN_ERROR })
      expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(0)
    })
    it('fails closed when the caller\'s own employee records cannot be read', async () => {
      fake = fakeSupabase({ tables: tables({ data: null, error: { message: 'boom' } }) })
      scope()
      expect(await createGuardSoundoffAsSA(endAt(30), '/x')).toEqual({ error: 'Could not check whose hours these are — try again.' })
      expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(0)
    })
  })

  it('maps an index refusal to ONE_DAY_OFF_MESSAGE', async () => {
    fake = fakeSupabase({
      tables: {
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { error: dayOffViolation('guard_soundoffs') } },
      },
    })
    scope()
    expect(await createGuardSoundoffAsSA(base, '/x')).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })
})

// A deadlock (40P01) rolls the ONE insert request back whole, so each filing path repeats just that request. The audit row, the
// photo upload and the follow-on reads stay outside the retry, so they happen once however many tries the insert took.
describe('a deadlock on the one insert request', () => {
  const DEADLOCK = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
  const BUSY = 'The system was busy and your sound-off was not saved. Please try again.'
  const sa = { guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start' as const, shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null }
  const inserts = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
  beforeEach(async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { logAuditEvent } = await import('@/lib/audit-log')
    vi.mocked(logAuditEvent).mockClear()
  })
  afterEach(() => vi.restoreAllMocks())

  function saTables(insert: unknown): Record<string, TableScript> {
    return { detachments: { select: { data: { status: 'active' } } }, guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: insert as never } }
  }
  function scope() { requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true }) }

  // FAILS IF an SA-filed sound-off that lost a deadlock shows "deadlock detected" (main: one request, no retry) or is audited per try.
  it('SA-filed: first try 40P01, second files it -> ok, two insert requests, ONE audit row', async () => {
    fake = fakeSupabase({ tables: saTables([DEADLOCK, { data: { id: 'n1' } }]) }); scope()
    expect(await createGuardSoundoffAsSA(sa, '/x')).toEqual({ ok: true })
    expect(inserts()).toHaveLength(2)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })

  // FAILS IF the SA is shown the raw database text when every try lost.
  it('SA-filed: every try 40P01 -> the fixed busy copy, no audit', async () => {
    fake = fakeSupabase({ tables: saTables(DEADLOCK) }); scope()
    const res = await createGuardSoundoffAsSA(sa, '/x')
    expect(res).toEqual({ error: BUSY })
    expect(inserts()).toHaveLength(3)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // FAILS IF an ONLINE guard submit (the form calls the action directly; only a queued one is replayed by the offline handler) is told
  // "busy" although repeating the idempotent insert (client_submission_id) succeeds.
  it('guard submit: first try 40P01, second files it -> ok, ONE audit row', async () => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables })
    expect(await submitGuardSoundoff({}, dayOffForm(true))).toEqual({ ok: true })
    expect(inserts()).toHaveLength(2)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })

  it('guard submit: every try 40P01 -> the busy answer the offline queue keeps (retryAfter 30), never the raw text', async () => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.insert = DEADLOCK
    fake = fakeSupabase({ tables })
    expect(await submitGuardSoundoff({}, dayOffForm(true))).toEqual({ error: BUSY, retryAfter: 30 })
    expect(inserts()).toHaveLength(3)
  })

  // FAILS IF a Day-Off whose first insert deadlocked just before Manila midnight is repeated after midnight: the insert takes now() from the database, so
  // the repeat would file it against the NEXT Manila day.
  it('guard submit: the Manila date changed while the first try waited -> the repeat is refused with the busy copy, one insert only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-30T15:59:59Z')) // 23:59:59 Manila
    try {
      const tables = submitTables(null, null)
      let n = 0
      tables.guard_soundoffs.insert = (() => { if (n++ === 0) { vi.setSystemTime(new Date('2026-09-30T16:00:01Z')); return DEADLOCK } return { data: { id: 'n1' }, error: null } }) as never
      fake = fakeSupabase({ tables })
      expect(await submitGuardSoundoff({}, dayOffForm(true))).toEqual({ error: BUSY, retryAfter: 30 })
      expect(inserts()).toHaveLength(1)
      const { logAuditEvent } = await import('@/lib/audit-log')
      expect(logAuditEvent).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  // FAILS IF the repeat files a second entry for the shift/day another submission (a different client_submission_id) committed during the backoff:
  // the first try's duplicate check was a read made before that commit.
  it('guard submit: a duplicate that landed during the backoff is answered as a duplicate, not inserted again', async () => {
    const tables = submitTables(null, EXISTING) // the last scripted read (the duplicate re-check) finds the other row
    ;(tables.guard_soundoffs.select as unknown[]).shift() // no client_submission_id on this form
    ;(tables.guard_soundoffs.select as unknown[]).splice(-1, 0, { data: [] }) // the repeat's worked-row re-check (nothing worked) comes before the duplicate re-check
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables })
    expect(await submitGuardSoundoff({}, dayOffForm())).toEqual({ duplicate: EXISTING })
    expect(inserts()).toHaveLength(1)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // FAILS IF a Start that lost its first insert is filed again after another Start for the same guard opened a shift meanwhile (two live Starts).
  it('guard submit (Start): an open Start that appeared during the backoff is answered as the open session, not inserted again', async () => {
    const OPEN = { id: 'st-1', submitted_at: '2026-09-30T01:00:00Z', shift: 'DS', detachment_id: null }
    const tables = submitTables(null, null)
    // table reads in order: duplicate check, 4 one-store reads, photo reuse. my_open_start: none at first, then the re-check finds the Start that appeared
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables, rpc: { my_open_start: openStartSeq([], [OPEN]) } })
    const fd = new FormData()
    fd.set('type', 'start'); fd.set('shift', 'DS'); fd.set('detachment_id', 'd1'); fd.set('photo_url', 'https://x/p.jpg')
    expect(await submitGuardSoundoff({}, fd)).toEqual({ open_session: { ...OPEN, detachment_name: null } })
    expect(inserts()).toHaveLength(1)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  const startForm = (type: 'start' | 'end') => {
    const fd = new FormData()
    fd.set('type', type); fd.set('shift', 'DS'); fd.set('detachment_id', 'd1'); fd.set('photo_url', 'https://x/p.jpg')
    if (type === 'end') { fd.set('hours_rendered', '8'); fd.set('expected_start_id', 'st-1') } // a live page names the Start it ends
    return fd
  }
  const OPEN_START_CHANGED = 'Your open Start of Duty changed while this End of Duty was being sent, so it was not saved. Please check your shift and file your End of Duty again.'
  const LATER_START_BY_STAFF = 'A later Start of Duty was filed for you by staff, so this End of Duty was not saved. Ask your SA or supervisor to fix your shift before you file your End of Duty.'
  const OPEN_FROM_YESTERDAY = { id: 'st-1', submitted_at: '2026-09-29T01:00:00Z', shift: 'DS', detachment_id: null }

  // FAILS IF a retried End is filed after its Start was trashed during the backoff: nothing is left to close, yet the End is written (and reported against yesterday's cached Start).
  it('guard submit (End): the open Start was trashed during the backoff -> the "no open Start" answer, not inserted again', async () => {
    const tables = submitTables(null, null)
    // table reads in order: duplicate check, 4 one-store reads, photo reuse. my_open_start: the Start is open at first, then the repeat's re-read finds it gone
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables, rpc: { my_open_start: openStartSeq([OPEN_FROM_YESTERDAY], []) } })
    expect(await submitGuardSoundoff({}, startForm('end'))).toEqual({ error: 'No open Start of Duty to close. File a Start of Duty first.' })
    expect(inserts()).toHaveLength(1)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // FAILS IF the re-check before a retried End answers a replaced Start as retryable: the queued End would be replayed onto the replacement Start with the first Start's hours and photo.
  it('guard submit (End): another Start took the place of the open Start during the backoff -> the non-retryable "re-file" answer, not inserted again', async () => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables, rpc: { my_open_start: openStartSeq([OPEN_FROM_YESTERDAY], [{ ...OPEN_FROM_YESTERDAY, id: 'st-2' }]) } })
    const res = await submitGuardSoundoff({}, startForm('end'))
    expect(res).toEqual({ error: OPEN_START_CHANGED })
    expect(res).not.toHaveProperty('retryAfter')
    expect(inserts()).toHaveLength(1)
  })

  // FAILS IF a failed latest-Start lookup is read as "no open Start": an End then tells the guard to file a Start while one is open, and a Start is filed on top of it.
  it('guard submit: a failed open-Start lookup is the retryable busy answer for an End and for a Start, nothing written', async () => {
    for (const type of ['end', 'start'] as const) {
      const tables = submitTables(null, null)
      fake = fakeSupabase({ tables, rpc: { my_open_start: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } } })
      expect(await submitGuardSoundoff({}, startForm(type))).toEqual({ error: BUSY, retryAfter: 30 })
      expect(inserts()).toHaveLength(0)
    }
  })

  // FAILS IF an errored my_open_start answer is read for its data: a failed read that still carries a row would show the guard a session that may already be over.
  it('guard submit (Start): a my_open_start answer that errors -> busy, even when it carries a row, not the open-session answer', async () => {
    const tables = submitTables(null, null)
    fake = fakeSupabase({ tables, rpc: { my_open_start: () => ({ data: [OPEN_FROM_YESTERDAY], error: { code: '57014', message: 'timeout' } }) } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ error: BUSY, retryAfter: 30 })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF a Day-Off whose first insert deadlocked is repeated after a worked Start landed during the backoff: the one-Day-Off index cannot see the Start, so the guard gets "ok" for a day that stays worked.
  it('guard submit (Day-Off): a worked Start landed during the backoff -> refused with the worked-day sentence, not inserted again', async () => {
    const tables = submitTables(null, null)
    ;(tables.guard_soundoffs.select as unknown[]).shift() // no client_submission_id on this form
    const worked = [{ type: 'start', submitted_at: new Date().toISOString() }]
    ;(tables.guard_soundoffs.select as unknown[]).splice(-1, 1, { data: worked }) // the repeat's worked-row re-check finds it
    tables.guard_soundoffs.insert = [DEADLOCK, { data: { id: 'n1' }, error: null }]
    fake = fakeSupabase({ tables })
    expect(await submitGuardSoundoff({}, dayOffForm())).toEqual({ error: expect.stringContaining('already filed a Start or End of Duty for today') })
    expect(inserts()).toHaveLength(1)
  })

  // FAILS IF a Start that lost the race to another Start at the database (EWS02 from the guard lock check) is shown the raw trigger text instead of the open session it collided with.
  it('guard submit (Start): the database refuses a second open Start (EWS02) -> the open session answer', async () => {
    const OPEN = { id: 'st-2', submitted_at: '2026-09-30T01:00:00Z', shift: 'DS', detachment_id: null }
    const tables = submitTables(null, null)
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = { data: null, error: { code: 'EWS02', message: 'open_start_exists' } }
    fake = fakeSupabase({ tables, rpc: { my_open_start: openStartSeq([], [OPEN]) } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ open_session: { ...OPEN, detachment_name: null } })
  })

  // FAILS IF the app reads the open Start under the guard's own RLS again (a linked login then cannot see the other login's open Start, #3240) instead of asking my_open_start about THIS guard.
  it('guard submit (Start): the open Start is read by the my_open_start rpc for this guard, whichever login filed it', async () => {
    const tables = submitTables(null, null)
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [OPEN_FROM_YESTERDAY], error: null } } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ open_session: { ...OPEN_FROM_YESTERDAY, detachment_name: null } })
    expect(fake.rpcCalls.filter((c) => c.fn === 'my_open_start')).toEqual([{ fn: 'my_open_start', args: { p_guard: 'g1' } }])
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF an End (or its queued replay, after a retryable refusal) is saved onto a Start other than the one its form was rendered against: the original hours and photo would close a replacement Start.
  it('guard submit (End): the form names a Start that is not the open one -> the non-retryable "re-file" answer, nothing inserted; a matching id is the header sent', async () => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = { data: { id: 'n1' }, error: null }
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [{ ...OPEN_FROM_YESTERDAY, id: 'st-2' }], error: null }, prescribed_hours_for_shift: { data: 8, error: null } } })
    const stale = startForm('end'); stale.set('expected_start_id', 'st-1')
    const res = await submitGuardSoundoff({}, stale)
    expect(res).toEqual({ error: OPEN_START_CHANGED })
    expect(res).not.toHaveProperty('retryAfter')
    expect(inserts()).toHaveLength(0)
    const same = startForm('end'); same.set('expected_start_id', 'st-2')
    expect(await submitGuardSoundoff({}, same)).toEqual({ ok: true })
    expect(inserts()[0].headers).toEqual({ 'x-ew-expected-start': 'st-2' })
  })

  // FAILS IF the End insert stops naming the Start it was judged against: the database then cannot refuse an End whose Start was replaced between the app's read and the insert (#3241).
  it('guard submit (End): the insert carries the x-ew-expected-start header with the open Start the checks judged it against', async () => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = { data: { id: 'n1' }, error: null }
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [OPEN_FROM_YESTERDAY], error: null }, prescribed_hours_for_shift: { data: 8, error: null } } })
    expect(await submitGuardSoundoff({}, startForm('end'))).toEqual({ ok: true })
    expect(inserts()[0].headers).toEqual({ 'x-ew-expected-start': 'st-1' })
  })

  // FAILS IF the database's EWS03 refusals reach the guard as the raw trigger text, or a changed Start (open_start_changed) / a later staff Start is answered retryable: the offline handler would replay the
  // queued End (the first Start's hours and photo) onto the replacement Start; end_not_after_start is the one retryable refusal (the retry takes a fresh stamp).
  it.each([
    ['no_open_start', { error: 'No open Start of Duty to close. File a Start of Duty first.' }],
    ['open_start_changed', { error: OPEN_START_CHANGED }],
    ['end_not_after_start', { error: BUSY, retryAfter: 30 }],
    ['later_start_by_staff', { error: LATER_START_BY_STAFF }],
  ])('guard submit (End): the database refuses the End (EWS03 %s) -> fixed copy, never the raw text, nothing audited', async (message, expected) => {
    const tables = submitTables(null, null)
    tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
    tables.guard_soundoffs.insert = { data: null, error: { code: 'EWS03', message } }
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [OPEN_FROM_YESTERDAY], error: null } } })
    expect(await submitGuardSoundoff({}, startForm('end'))).toEqual(expected)
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // #3554 (guard_soundoffs_replace_day, EWS04): a second own Start on a work date that already has an End.
  const END_ID = '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f'
  const START_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
  const VERSION = 'abcdef0123456789abcdef0123456789' // the database's digest of the End's hours and edit time
  const TOKEN = `${END_ID},${START_ID}@${VERSION}`
  const SECOND_START_TABLES = (insertErr: unknown, endRead: unknown, startRead: unknown, dupReads: unknown[] = [{ data: null }]) => {
    const tables = submitTables(null, null)
    // table reads in order: duplicate check (a candidate is followed by its "closed by an End" read), 4 one-store reads, photo reuse, then (after the refused insert) the End by id and the Start by id
    tables.guard_soundoffs.select = [...(dupReads as never[]), ...NO_OTHER_STORE_READS, { data: null }, endRead as never, startRead as never]
    tables.guard_soundoffs.insert = { data: insertErr ? null : { id: 'n1' }, error: insertErr }
    return tables
  }
  const END_ROW = { id: END_ID, submitted_at: '2026-09-30T10:00:00Z', hours_rendered: '8.00' }
  const STINT_START = { submitted_at: '2026-09-30T02:00:00Z' }

  // FAILS IF a guard filing a second Start on an ended day is never shown what would be erased (the form needs the first stint's times and hours), or the dialog carries no `error` (a queued replay would then be treated as success or retried instead of failing with fixed copy).
  it('guard submit (Start): EWS04 end_replace_day_confirm -> the first stint to confirm, read for THIS guard by the End id, plus fixed copy', async () => {
    const tables = SECOND_START_TABLES({ code: 'EWS04', message: 'end_replace_day_confirm', details: TOKEN }, { data: END_ROW }, { data: STINT_START })
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
    const res = await submitGuardSoundoff({}, startForm('start'))
    expect(res).toEqual({
      error: 'You already ended duty today. Confirm to replace your first duty.',
      replace_day: { token: TOKEN, start_at: STINT_START.submitted_at, end_at: END_ROW.submitted_at, hours: 8 },
    })
    expect(inserts()[0].headers).toBeUndefined()
    const endRead = fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').find((c) => c.filters.some((f) => f[0] === 'eq' && f[1] === 'id' && f[2] === END_ID))
    expect(endRead?.filters).toEqual(expect.arrayContaining([['eq', 'guard_id', 'g1'], ['eq', 'type', 'end'], ['is', 'deleted_at', null]]))
    const startRead = fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').find((c) => c.filters.some((f) => f[0] === 'eq' && f[1] === 'id' && f[2] === START_ID))
    expect(startRead?.filters).toEqual(expect.arrayContaining([['eq', 'guard_id', 'g1'], ['eq', 'type', 'start'], ['is', 'deleted_at', null]]))
    const { logAuditEvent } = await import('@/lib/audit-log')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // FAILS IF an unreadable first stint still opens the dialog (the guard would confirm an erase blind) or shows raw text; the answer must be fixed, retryable copy with no replace_day.
  it.each([
    ['the End read fails', { data: null, error: { code: '57014', message: 'timeout' } }, { data: STINT_START }],
    ['the End is gone', { data: null }, { data: STINT_START }],
    ['the Start read fails', { data: END_ROW }, { data: null, error: { code: '57014', message: 'timeout' } }],
    ['the Start is gone', { data: END_ROW }, { data: null }],
  ])('guard submit (Start): EWS04 confirm but %s -> fixed busy copy, no dialog', async (_n, endRead, startRead) => {
    const tables = SECOND_START_TABLES({ code: 'EWS04', message: 'end_replace_day_confirm', details: TOKEN }, endRead, startRead)
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ error: BUSY, retryAfter: 30 })
  })

  // FAILS IF day_already_ended (window passed, a report linked, a staff-filed End) shows the raw trigger text or offers an erase it cannot grant, or, when the blocking duty cannot be read, says anything but the fixed copy.
  it('guard submit (Start): EWS04 day_already_ended, nothing readable -> the fixed "ask your SA to file this Start" copy, no dialog', async () => {
    const tables = SECOND_START_TABLES({ code: 'EWS04', message: 'day_already_ended' }, { data: null }, { data: null })
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ error: 'You already ended duty today. Ask your SA to file this Start for you.' })
  })

  // #205: a late night-shift Start at 01:47 Manila ended at 07:00; at 17:59 the same day the guard's own Start is refused. FAILS IF the guard is still not told WHICH duty blocks them (the fixed copy names no times) when it can be read.
  const DUTY_END = { id: END_ID, submitted_at: '2026-09-29T23:00:00Z' } // 07:00 Manila, 30 Sep
  const DUTY_START = { submitted_at: '2026-09-29T17:47:00Z' } // 01:47 Manila, 30 Sep
  const day205 = async (endsRead: unknown, startRead: unknown, betweenRead: unknown = { data: [] }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-30T09:59:00Z')) // 17:59 Manila
    try {
      const tables = SECOND_START_TABLES({ code: 'EWS04', message: 'day_already_ended' }, endsRead, startRead)
      ;(tables.guard_soundoffs.select as unknown[]).push(betweenRead)
      fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
      return await submitGuardSoundoff({}, startForm('start'))
    } finally { vi.useRealTimers() }
  }
  it('guard submit (Start): EWS04 day_already_ended with the guard\'s own End and Start of today readable -> names both times, reads pinned to this guard', async () => {
    expect(await day205({ data: [DUTY_END] }, { data: DUTY_START })).toEqual({ error: 'You already had a duty today, 01:47 AM to 07:00 AM. Ask your SA to file this Start for you.' })
    const reads = fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').slice(-3)
    for (const r of reads) expect(r.filters).toEqual(expect.arrayContaining([['eq', 'guard_id', 'g1'], ['is', 'deleted_at', null]]))
  })

  // FAILS IF a duty that is not clearly today's blocking one is named anyway: a Start on an earlier Manila date, another End between the pair, or a failed read must all fall back to the fixed copy (never a wrong time, never an error).
  it.each([
    ['the Start is on an earlier Manila date', { data: [DUTY_END] }, { data: { submitted_at: '2026-09-29T10:00:00Z' } }, { data: [] }],
    ['another End sits between the Start and the End', { data: [DUTY_END] }, { data: DUTY_START }, { data: [{ id: 'other-end' }] }],
    ['the Ends read fails', { data: null, error: { code: '57014', message: 'timeout' } }, { data: DUTY_START }, { data: [] }],
    ['the Start read fails', { data: [DUTY_END] }, { data: null, error: { code: '57014', message: 'timeout' } }, { data: [] }],
    ['the End is a staff backfill stamped at the noon anchor', { data: [{ id: END_ID, submitted_at: '2026-09-30T04:00:00Z' }] }, { data: { submitted_at: '2026-09-29T17:47:00Z' } }, { data: [] }],
    ['the Start is a staff backfill stamped at the noon anchor', { data: [DUTY_END] }, { data: { submitted_at: '2026-09-30T04:00:00Z' } }, { data: [] }],
    ['the End was filed by staff (its time was never recorded)', { data: [{ ...DUTY_END, filed_on_behalf: true }] }, { data: DUTY_START }, { data: [] }],
    ['the between read fails', { data: [DUTY_END] }, { data: DUTY_START }, { data: null, error: { code: '57014', message: 'timeout' } }],
  ])('guard submit (Start): EWS04 day_already_ended but %s -> the fixed copy', async (_n, endsRead, startRead, betweenRead) => {
    expect(await day205(endsRead, startRead, betweenRead)).toEqual({ error: 'You already ended duty today. Ask your SA to file this Start for you.' })
  })

  // FAILS IF a first duty under six hours at the same post and shift (Start, End, then a second Start) is answered as an "already filed" duplicate: the database's confirm (EWS04) is never reached, the dialog's
  // Delete & refile is refused, and an offline replay reads the duplicate as saved though the new Start never was.
  it('guard submit (Start): a Start closed by an End is not a duplicate: the second Start reaches the database and its confirm dialog', async () => {
    const CLOSED = { id: 'st-closed', type: 'start', shift: 'DS', submitted_at: '2026-09-30T00:00:00Z' }
    const tables = SECOND_START_TABLES({ code: 'EWS04', message: 'end_replace_day_confirm', details: TOKEN }, { data: END_ROW }, { data: STINT_START }, [{ data: CLOSED }, { data: { id: END_ID } }])
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
    const res = await submitGuardSoundoff({}, startForm('start'))
    expect(res.duplicate).toBeUndefined()
    expect(res.replace_day?.token).toBe(TOKEN)
    expect(inserts()).toHaveLength(1)
  })

  // FAILS IF the closed-duty exemption swallows a real duplicate filing: a Start at the same post and shift with no End after it (a staff-filed one the open-Start read ignores) is still the duplicate card.
  it('guard submit (Start): a Start with no End after it is still a duplicate filing', async () => {
    const OPEN_DUP = { id: 'st-dup', type: 'start', shift: 'DS', submitted_at: '2026-09-30T00:00:00Z' }
    const tables = SECOND_START_TABLES(null, { data: null }, { data: null }, [{ data: OPEN_DUP }, { data: null }])
    fake = fakeSupabase({ tables, rpc: { my_open_start: { data: [], error: null } } })
    expect(await submitGuardSoundoff({}, startForm('start'))).toEqual({ duplicate: OPEN_DUP })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF the confirmation never reaches the database (the dialog's Confirm would loop forever), or an unvalidated value is sent as the header (and a typo reads as a confirmation).
  it('guard submit (Start): confirm_replace_day sends x-ew-replace-day only for the uuid(s) of the End and its Start, and never on an End', async () => {
    const send = async (type: 'start' | 'end', value: string) => {
      const tables = submitTables(null, null)
      tables.guard_soundoffs.select = [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }]
      tables.guard_soundoffs.insert = { data: { id: 'n1' }, error: null }
      fake = fakeSupabase({ tables, rpc: { my_open_start: type === 'end' ? { data: [OPEN_FROM_YESTERDAY], error: null } : { data: [], error: null }, prescribed_hours_for_shift: { data: 8, error: null } } })
      const fd = startForm(type); fd.set('confirm_replace_day', value)
      expect(await submitGuardSoundoff({}, fd)).toEqual({ ok: true })
      return inserts()[0].headers
    }
    expect(await send('start', `${END_ID.toUpperCase()}@${VERSION}`)).toEqual({ 'x-ew-replace-day': `${END_ID}@${VERSION}` })
    expect(await send('start', `${END_ID.toUpperCase()},${START_ID}@${VERSION.toUpperCase()}`)).toEqual({ 'x-ew-replace-day': TOKEN })
    expect(await send('start', END_ID)).toBeUndefined() // a token without the End's version is not a confirmation
    expect(await send('start', `${END_ID},${START_ID}`)).toBeUndefined()
    expect(await send('start', `${END_ID},not-a-uuid@${VERSION}`)).toBeUndefined()
    expect(await send('start', `${END_ID},${START_ID},${START_ID}@${VERSION}`)).toBeUndefined()
    expect(await send('start', 'not-a-uuid')).toBeUndefined()
    expect(await send('end', `${END_ID}@${VERSION}`)).toEqual({ 'x-ew-expected-start': 'st-1' })
  })

  // FAILS IF the admin tier can still back-fill on its OWN record (the #3224 exemption, removed by #170) or the check stops failing closed; the allow case proves it does not simply refuse everyone.
  it('createGuardSoundoffAsSA: an admin backfilling a colleague\'s record is still allowed, and an unreadable own set fails closed', async () => {
    const run = async (employees: unknown) => {
      fake = fakeSupabase({
        tables: {
          employees: { select: employees as never },
          detachments: { select: { data: { status: 'active' } } },
          guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { data: { id: 'n1' }, error: null } },
        },
      })
      requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
      return await createGuardSoundoffAsSA({ guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start', shift: 'DS', hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null }, '/x')
    }
    expect(await run({ data: [{ id: 'someone-else' }], error: null })).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
    expect(await run({ data: null, error: { code: '57014', message: 'timeout' } })).toEqual({ error: expect.stringContaining('try again') })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF the staff backfill writer shows an admin-tier / non-exempt caller the raw trigger text open_start_exists when the open-Start check refuses their Start.
  it('createGuardSoundoffAsSA: EWS02 -> the fixed staff sentence, never open_start_exists', async () => {
    fake = fakeSupabase({
      tables: {
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { error: { code: 'EWS02', message: 'open_start_exists' } } },
      },
    })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
    const res = await createGuardSoundoffAsSA({ guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start', shift: 'DS', hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null }, '/x')
    expect(res).toEqual({ error: 'You already have an open Start of Duty of your own. File its End first.' })
  })

  // FAILS IF a filing whose stamp went stale in a stalled request (the database's one-minute window, #3224) shows the guard the raw trigger text, or is not retryable: the offline queue would record a permanent failure.
  it('guard submit: the database refuses a stale own filing time (soundoff_filing_time_refused) -> the busy answer with a retry, never the raw text', async () => {
    useSubmit({ code: '42501', message: 'soundoff_filing_time_refused' }, null, false)
    expect(await submitGuardSoundoff({}, dayOffForm())).toEqual({
      error: 'The system was busy and your sound-off was not saved. Please try again.', retryAfter: 30,
    })
  })

  const BACKFILL_INPUT = { guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-30', type: 'start' as const, shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null }
  const SELF_BACKFILL = "You can't backfill your own sound-off. Ask another SA or an admin."

  // FAILS IF a non-admin SA backfilling a record they own (owner D2) gets as far as a write attempt, or sees a raw database error.
  it('createGuardSoundoffAsSA (D2): a non-admin on their own guard record is refused before any write', async () => {
    fake = fakeSupabase({ tables: { employees: { select: { data: [{ id: 'g1' }] } }, guard_soundoffs: { select: NO_OTHER_STORE_READS as never } } })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: false })
    expect(await createGuardSoundoffAsSA(BACKFILL_INPUT, '/x')).toEqual({ error: SELF_BACKFILL })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF an unreadable own-record set lets the backfill through as "not yours" (the check must fail closed).
  it('createGuardSoundoffAsSA (D2): an unreadable own-record lookup fails closed, nothing written', async () => {
    fake = fakeSupabase({ tables: { employees: { select: { data: null, error: { message: 'boom' } } } } })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: false })
    expect(await createGuardSoundoffAsSA(BACKFILL_INPUT, '/x')).toEqual({ error: 'Could not check whose hours these are — try again.' })
    expect(inserts()).toHaveLength(0)
  })

  // FAILS IF the database's own-filing refusal (a request that slips past the app check) reaches the SA as the raw trigger text.
  it('createGuardSoundoffAsSA: the database refusal soundoff_self_backfill_refused shows the same sentence, never the raw text', async () => {
    fake = fakeSupabase({
      tables: {
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: NO_OTHER_STORE_READS as never, insert: { error: { code: '42501', message: 'soundoff_self_backfill_refused' } } },
      },
    })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
    expect(await createGuardSoundoffAsSA(BACKFILL_INPUT, '/x')).toEqual({ error: SELF_BACKFILL })
  })

  // FAILS IF the insert leaves the filing time to the database clock: midnight passing between the last read and the insert files the sound-off on the NEXT Manila day.
  it('guard submit: the filing time is stamped by the action on the validated Manila date, never left to the database clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-30T15:59:30Z'))
    try {
      const tables = submitTables(null, null)
      tables.guard_soundoffs.insert = { data: { id: 'n1' }, error: null }
      fake = fakeSupabase({ tables })
      expect(await submitGuardSoundoff({}, dayOffForm(true))).toEqual({ ok: true })
      const row = (inserts()[0] as unknown as { payload?: Record<string, unknown>; values?: Record<string, unknown> })
      expect(JSON.stringify(row)).toContain('2026-09-30T15:59:30.000Z')
    } finally { vi.useRealTimers() }
  })
})

// #761: a queued Start / Day-Off that arrives on a later Manila day is stopped, never recorded on the day it arrives.
describe('submitGuardSoundoff — sent on a later day than it was saved', () => {
  const HOUR = 3_600_000
  const late = (type: string, hoursAgo: number) => {
    const fd = dayOffForm(true)
    fd.set('type', type)
    fd.set('saved_ms_ago', String(hoursAgo * HOUR))
    return fd
  }
  const inserted = () => fake.calls.some((c) => c.op === 'insert')
  // Thursday 1 Oct 2026, 9:00 AM Manila.
  beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-10-01T09:00:00+08:00'), toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })

  it.each(['start', 'day_off'])('refuses a %s saved the evening before, names when it was saved, and writes nothing', async (type) => {
    useSubmit(null, null, true)
    const res = await submitGuardSoundoff({}, late(type, 12)) // 9 PM the day before
    expect(res.error).toMatch(/Sep 30, 2026.*9:00\s?PM/)
    expect(res.error).toMatch(/ask your SA/i)
    expect(res.retryAfter).toBeUndefined()
    expect(inserted()).toBe(false)
  })

  it('files a Day-Off saved earlier the same day', async () => {
    useSubmit(null, null, true)
    expect(await submitGuardSoundoff({}, late('day_off', 8))).toEqual({ ok: true })
    expect(inserted()).toBe(true)
  })

  it('never stops an End: it goes to the day of its Start', async () => {
    const OPEN = { id: 'st-1', submitted_at: '2026-09-30T13:00:00Z', shift: 'DS', detachment_id: null }
    fake = fakeSupabase({ tables: submitTables(null, null), rpc: { my_open_start: openStartSeq([OPEN]) } })
    const res = await submitGuardSoundoff({}, late('end', 12))
    expect(res.error ?? '').not.toMatch(/ask your SA/i)
  })

  it('answers ok when the late submission had already landed', async () => {
    fake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: { id: 'landed' } } } } })
    expect(await submitGuardSoundoff({}, late('start', 12))).toEqual({ ok: true })
  })

  it('stays queued when it cannot tell whether the late submission had landed', async () => {
    fake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: null, error: { message: 'timeout', code: '57014' } } } } })
    const res = await submitGuardSoundoff({}, late('start', 12))
    expect(res.retryAfter).toBeGreaterThan(0)
    expect(inserted()).toBe(false)
  })

  // Catches: midnight passing between the lateness check and the insert, so yesterday's entry is filed on the new day.
  it('stops a Day-Off when midnight passes between the first check and the insert', async () => {
    vi.setSystemTime(new Date('2026-09-30T23:59:59+08:00'))
    const tables = submitTables(null, null)
    tables.detachments.select = () => { vi.setSystemTime(new Date('2026-10-01T00:00:02+08:00')); return { data: { status: 'active' } } }
    fake = fakeSupabase({ tables })
    const res = await submitGuardSoundoff({}, late('day_off', 4))
    expect(res).toMatchObject({ late: true, error: expect.stringMatching(/Sep 30, 2026.*was not recorded/) })
    expect(inserted()).toBe(false)
  })

  // Catches: time in transit, a fast phone or a small clock correction moving yesterday's save onto today (a save time is only known to a minute).
  it.each([
    ['day_off', 'saved 23:59:58 on a phone 10 s fast', '00:00:05', 3_000],
    ['start', 'saved 23:59:50 on a phone set back 40 s before sending', '00:00:05', -25_000],
    // The clock correction and a slow request add up: together more than a minute.
    ['day_off', 'saved 23:59:59 on a phone 55 s fast, on a slow link', '00:01:14', 10_000],
  ])('refuses a %s near midnight: %s', async (type, _case, receivedAt, ageMs) => {
    vi.setSystemTime(new Date(`2026-10-01T${receivedAt}+08:00`))
    const fd = late(type, 0)
    fd.set('saved_ms_ago', String(ageMs))
    useSubmit(null, null, true)
    const res = await submitGuardSoundoff({}, fd)
    expect(res).toMatchObject({ late: true, error: expect.stringMatching(/saved close to midnight.*file it again now.*ask your SA/) })
    expect(inserted()).toBe(false)
  })

  it('files a Day-Off saved just after midnight and sent at once', async () => {
    vi.setSystemTime(new Date('2026-10-01T00:10:00+08:00'))
    useSubmit(null, null, true)
    expect(await submitGuardSoundoff({}, late('day_off', 0))).toEqual({ ok: true })
  })

  // Catches: the End of a stopped Start closing a Start filed on a later day (which changes that duty's paid hours),
  // with the replay confirming the short-shift question by itself.
  it('never lets a queued End close a Start from a later day than it was saved', async () => {
    const OPEN = { id: 'st-2', submitted_at: '2026-10-01T00:55:00Z', shift: 'DS', detachment_id: null } // 8:55 AM today
    fake = fakeSupabase({ tables: submitTables(null, null), rpc: { my_open_start: openStartSeq([OPEN]) } })
    const res = await submitGuardSoundoff({}, late('end', 12)) // saved 9 PM the day before
    expect(res.confirm_start).toMatchObject({ id: 'st-2' })
    expect(res.micro_shift).toBeUndefined()
    expect(inserted()).toBe(false)
  })

  // Catches: a phone clock corrected backwards turning an entry from an earlier day into a fresh filing.
  it('stops a Start whose save day cannot be told because the phone\'s clock moved back', async () => {
    useSubmit(null, null, true)
    const res = await submitGuardSoundoff({}, late('start', -2))
    expect(res.error).toMatch(/clock changed.*file it again now.*ask your SA/i)
    expect(inserted()).toBe(false)
  })

  // Catches: the End queued behind a stopped Start telling the guard to file a Start now, which records the duty on the wrong day.
  it('tells a queued End with no open Start not to file a new Start; an online End keeps its answer', async () => {
    useSubmit(null, null, true)
    const queued = await submitGuardSoundoff({}, late('end', 1))
    expect(queued.error).toMatch(/ask your SA to file the Start and End.*Do not file a new Start/)
    useSubmit(null, null, true)
    const online = late('end', 1)
    online.delete('saved_ms_ago')
    expect((await submitGuardSoundoff({}, online)).error).toMatch(/File a Start of Duty first/)
  })
})

// #761 / #789: a queued End saved before the open Start was filed is that Start's End only when something says so.
describe('submitGuardSoundoff — which Start a queued End may close', () => {
  const HOUR = 3_600_000
  // Filed at 8 AM; it is now 9 AM (Manila), so an End saved 3 hours ago was saved at 6 AM.
  const OPEN = { id: 'st-3', submitted_at: '2026-10-01T00:00:00Z', shift: 'NS', detachment_id: null }
  beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-10-01T09:00:00+08:00'), toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })
  const end = (hoursAgo: number, extra: Record<string, string> = {}) => {
    const fd = dayOffForm(true)
    fd.set('type', 'end')
    fd.set('hours_rendered', '8')
    fd.set('photo_url', 'https://x/p.jpg')
    fd.set('saved_ms_ago', String(hoursAgo * HOUR))
    for (const [k, v] of Object.entries(extra)) fd.set(k, v)
    return fd
  }
  // The open Start's own submission id is 'cs-start'.
  const openDuty = (startRead: Result = { data: { client_submission_id: 'cs-start' } }, startedAt = OPEN.submitted_at) => {
    const tables = submitTables(null, null)
    // The other reads keep their order: replay lookup, duplicate check, then the one-store reads.
    const others = [{ data: null }, { data: null }, ...NO_OTHER_STORE_READS]
    tables.guard_soundoffs.select = (filters) => (filters.some((f) => f[1] === 'id' && f[2] === OPEN.id) ? startRead : others.shift() ?? { data: null })
    tables.guard_soundoffs.insert = { data: { id: 'n1' }, error: null }
    fake = fakeSupabase({ tables, rpc: { my_open_start: openStartSeq([{ ...OPEN, submitted_at: startedAt }]) } })
  }
  const inserted = () => fake.calls.some((c) => c.op === 'insert' && c.table === 'guard_soundoffs')
  const online = (extra: Record<string, string> = {}) => {
    const fd = end(0, extra)
    fd.delete('saved_ms_ago')
    return fd
  }
  // The question, with the Start's date and time for a page that cannot show it.
  const asked = { confirm_start: { id: 'st-3', submitted_at: OPEN.submitted_at }, error: expect.stringMatching(/started on Oct 1, 2026.*8:00\s?AM.*open this page again/) }

  // Catches: a night End saved at 6 AM closing the Start somebody filed at 8 AM, which records a short duty as the guard's hours.
  it.each<[string, number, Record<string, string>]>([
    ['saved before it, with no proof', 3, { queued_start_submission: '' }],
    ['saved on an earlier day, by an older app that notes nothing', 10, {}],
    ['computed 1 minute after it (the save time reads a little late)', 59 / 60, { queued_start_submission: '' }],
    ['saved before it, queued after another Start', 3, { queued_start_submission: 'cs-other' }],
    ['with an unknown save time (phone clock moved back)', -2, { queued_start_submission: '' }],
    ['saved before it the same day, with nothing noted (unreadable queue or older app)', 3, {}],
  ])('asks, and writes nothing, for an End %s', async (_case, hoursAgo, extra) => {
    openDuty()
    const res = await submitGuardSoundoff({}, end(hoursAgo, extra))
    expect(res).toEqual(asked)
    expect(inserted()).toBe(false)
  })

  // Catches: a page that names no Start (opened offline, or before the Start was filed) ending whatever Start is open now.
  it('asks for an online End naming no Start, and files it once the answer names the Start', async () => {
    openDuty()
    expect(await submitGuardSoundoff({}, online())).toEqual(asked)
    expect(inserted()).toBe(false)
    openDuty()
    expect(await submitGuardSoundoff({}, online({ expected_start_id: 'st-3' }))).toEqual({ ok: true })
    expect(inserted()).toBe(true)
  })

  // Catches: a staff backfill's noon stamp read as its filing time, so a night's End saved at 1 PM closes it unasked.
  it('asks for an End saved after a Start backfilled by staff at noon', async () => {
    openDuty(undefined, '2026-09-30T04:00:00Z')
    expect((await submitGuardSoundoff({}, end(20, { queued_start_submission: '' }))).confirm_start).toMatchObject({ id: 'st-3' })
    expect(inserted()).toBe(false)
  })

  // Catches: the proof rule refusing a genuine End (the duty stays open and the guard's hours are not recorded).
  it.each<[string, number, Record<string, string>]>([
    ['of the Start queued before it on the phone (stamped when it was sent)', 3, { queued_start_submission: 'cs-start' }],
    ['saved after a Start filed online', 0, {}],
    ['saved 10 minutes after the Start, with no queued Start on the phone', 50 / 60, { queued_start_submission: '' }],
    ['of the Start queued before it, although the form named an earlier one', 3, { queued_start_submission: 'cs-start', expected_start_id: 'st-old' }],
    ['naming the open Start, although the save time reads a day early', 27, { expected_start_id: 'st-3' }],
    ['naming the open Start, with the phone clock moved back', -2, { expected_start_id: 'st-3' }],
    ['of the Start queued before it, with the phone clock moved back', -2, { queued_start_submission: 'cs-start' }],
  ])('files an End %s', async (_case, hoursAgo, extra) => {
    openDuty()
    const res = await submitGuardSoundoff({}, end(hoursAgo, extra))
    expect(res).toEqual({ ok: true })
    // The database refuses an End whose header names any other Start than the open one.
    expect(fake.calls.find((c) => c.op === 'insert')?.headers?.['x-ew-expected-start']).toBe('st-3')
  })

  // Catches: a database time-out on the proof read failing a genuine queued End for good.
  it('stays queued when the open Start cannot be read for the proof', async () => {
    openDuty({ data: null, error: { code: '57014', message: 'timeout' } })
    const res = await submitGuardSoundoff({}, end(3, { queued_start_submission: 'cs-start' }))
    expect(res.retryAfter).toBeGreaterThan(0)
    expect(inserted()).toBe(false)
  })
})
