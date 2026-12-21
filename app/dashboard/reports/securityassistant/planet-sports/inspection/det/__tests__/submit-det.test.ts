// app/dashboard/reports/securityassistant/planet-sports/inspection/det/__tests__/submit-det.test.ts
// submitSAInspectionDet (sa_inspections_planet_sports_det): owner decision 2026-10-06 — a supervisor who
// is not also an SA may not file. Every real SA carries `supervisor` too, so the
// gate is canOpenSoundoffInspection, never "is a supervisor". A refused caller
// writes nothing and (even with a queued replay already on file) gets no success
// redirect.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const calls: string[] = []
// the .eq filters each probe/confirmation read carried (the replay probe is the 1st, the post-conflict read the 2nd)
const probeFilters: [string, unknown][][] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/auth', () => ({
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: s.employeeReadFailed === true ? null : await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: s.employeeReadFailed === true }), findEmployeeIdForUser: vi.fn(async () => (s.employeeId === undefined ? 'sa1' : s.employeeId)),
  requireUser: vi.fn(async () => ({ id: 'u1' })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { calls.push('rate'); return s.gateRefusal ?? { allowed: true } }),
  rateLimitError: vi.fn((r: { retryAfter: number }) => ({ error: 'rate_limit_exceeded', message: 'slow down', retryAfter: r.retryAfter })),
}))
vi.mock('@/lib/supabase/idempotency', async (orig) => await orig())   // the real pure matchers: the 23505 tests below decide on the error's constraint name
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        const result = { data: s.profile === undefined ? { roles: (s.roles as string[]) ?? ['sa'], status: 'active' } : s.profile, error: s.profileError ?? null }
        return { select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }
      }
      if (tbl === 'sa_payroll_dmcs') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {}
        for (const m of ['select', 'eq', 'lte', 'gte']) q[m] = () => q
        q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          calls.push('dmc-read')
          return Promise.resolve({ data: s.dmcError ? null : (s.dmcRows ?? []), error: s.dmcError ?? null }).then(res, rej)
        }
        return q
      }
      return {
        select: () => {
          const filters: [string, unknown][] = []
          const q = {
            eq: (c: string, v: unknown) => { filters.push([c, v]); return q },
            maybeSingle: async () => {
              calls.push('probe'); probeFilters.push([...filters])
              // the 2nd read is the visit-index confirmation read (the 1st is the replay probe at the top)
              if (calls.filter((c) => c === 'probe').length >= 2) {
                // s.confirmRow: a row visible to the caller that honours the read's submitted_by filter (s.confirm is a canned answer that ignores filters)
                if (s.confirmRow !== undefined) {
                  const seen = s.confirmRow as { submitted_by: string }
                  const own = filters.find(([c]) => c === 'submitted_by')
                  return { data: !own || seen.submitted_by === own[1] ? seen : null, error: null }
                }
                if (s.confirm !== undefined) return s.confirm
              }
              // a stored row is visible to this caller (the SELECT policy admits more than the submitter): an UNSCOPED probe sees it whoever filed it
              const row = s.existingRow as { submitted_by?: string } | undefined
              const scope = filters.find(([c]) => c === 'submitted_by')
              return { data: row && (!scope || (row.submitted_by ?? 'u1') === scope[1]) ? row : null }
            },
          }
          return q
        },
        insert: (p: unknown) => { calls.push('insert'); s.payload = p; return Promise.resolve({ error: s.insertError ?? null }) },
      }
    },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: 'https://x' } }) }) },
  }),
}))

import { submitSAInspectionDet } from '../actions'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { MSG_CLIENT_ID_USED, MSG_DATES_REQUIRED, MSG_FILING_CHECK_FAILED, MSG_PERIOD_CHECK_FAILED, MSG_VISIT_ALREADY_FILED, MSG_VISIT_PERIOD_LOCKED, MSG_VISIT_TOO_OLD } from '@/lib/sa-inspections/visit-fields'

const REDIRECT = { digest: expect.stringContaining('NEXT_REDIRECT;replace;') }
function fd(entries: Record<string, string> = {}) {
  const f = new FormData()
  for (const [key, v] of Object.entries(entries)) f.set(key, v)
  return f
}

beforeEach(() => {
  for (const key of Object.keys(s)) delete s[key]
  calls.length = 0; probeFilters.length = 0
})

describe('submitSAInspectionDet (sa_inspections_planet_sports_det) — who may file', () => {
  it.each([[['supervisor']], [['guard', 'supervisor']], [['guard']]])('refuses %j: Not allowed, nothing written, no rate-limit spend', async (roles) => {
    s.roles = roles
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('insert')
    expect(calls).not.toContain('rate')
  })

  it('refuses a pure supervisor even when a replay of this submission is already on file (no success redirect)', async () => {
    s.roles = ['supervisor']
    s.existingRow = { id: 'det-1' }
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({ error: 'Not allowed.' })
  })

  // Catches: a row filed by someone else (visible through the wider SELECT policy) with the same client id short-circuiting this
  // caller's filing to the success redirect, clearing a queued item that never saved.
  it('a visible row filed by someone else with the same client id does not short-circuit: this caller\'s filing is inserted', async () => {
    s.existingRow = { id: 'det-other', submitted_by: 'someone-else' }
    await expect(submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).rejects.toMatchObject(REDIRECT)
    expect(calls).toContain('insert')
  })
  it('this caller\'s own row with the same client id is a replay: success, nothing inserted', async () => {
    s.existingRow = { id: 'det-mine', submitted_by: 'u1' }
    await expect(submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).rejects.toMatchObject(REDIRECT)
    expect(calls).not.toContain('insert')
  })

  // A failed profile READ is "could not verify", not "Not allowed.": the offline replay
  // handler retries only a result carrying retryAfter, so a transient DB error must not
  // drop a real SA's queued submission as permanently failed.
  it('a profile read ERROR is retryable (retryAfter), even with a replay on file; nothing is written', async () => {
    s.profileError = { message: 'db down' }
    s.existingRow = { id: 'det-1' }
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({
      error: 'Could not verify your access right now. Please try again.', retryAfter: 30,
    })
    expect(calls).not.toContain('insert')
    expect(calls).not.toContain('rate')
  })

  it('a MISSING profile row (no error) stays fail-closed: Not allowed', async () => {
    s.profile = null
    expect(await submitSAInspectionDet({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('insert')
  })

  it.each([[['sa']], [['guard', 'supervisor', 'sa']], [['admin']], [['super_admin']], [['department_manager']]])('lets %j file', async (roles) => {
    s.roles = roles
    await expect(submitSAInspectionDet({}, fd())).rejects.toMatchObject(REDIRECT)
    expect(calls).toContain('insert')
  })
})

// #2096: a failed employees READ is "could not verify" (retryAfter, the only result the offline replay handler keeps queued),
// never "no employee linked" (a permanent failure of a queued submission); a genuine no-link keeps its message.
describe('submitSAInspectionDet: employee-link read failure', () => {
  it('a failed employee-link read is retryable, writes nothing and spends no rate limit', async () => {
    s.employeeReadFailed = true
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(calls).not.toContain('insert')
    expect(calls).not.toContain('rate')
  })
  it('a replay already on file still wins over a failed employee-link read (no retry loop for a landed submission)', async () => {
    s.employeeReadFailed = true; s.existingRow = { id: 'det-1' }
    await expect(submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).rejects.toMatchObject(REDIRECT)
  })
  it('a genuine no-link (read succeeded, no employee) keeps the "no employee record" message, without retryAfter', async () => {
    s.employeeId = null
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
})

describe('submit: the typed visit span (visit_fields_v payloads) and legacy queued payloads', () => {
  const day = (back: number) => addDaysPHT(todayPHT(), -back)
  const versioned = (o: Record<string, string> = {}) => fd({
    visit_fields_v: '1', visit_date: day(1), end_date: day(1), time_in: '10:00', time_out: '11:30', time_spent_mins: '5', ...o,
  })
  it('a valid versioned payload inserts the dates and times with time_spent_mins DERIVED from the span (posted value ignored), and no inspection_time', async () => {
    await expect(submitSAInspectionDet({}, versioned())).rejects.toMatchObject(REDIRECT)
    expect(s.payload).toMatchObject({ visit_date: day(1), end_date: day(1), time_in: '10:00', time_out: '11:30', time_spent_mins: 90 })
    expect(Object.keys(s.payload as object)).not.toContain('inspection_time')
  })
  it('an overnight visit is accepted (end_date = visit_date + 1)', async () => {
    await expect(submitSAInspectionDet({}, versioned({ end_date: day(0), time_in: '23:30', time_out: '00:30' }))).rejects.toMatchObject(REDIRECT)
    expect(s.payload).toMatchObject({ time_spent_mins: 60, end_date: day(0) })
  })
  it('a missing date or time, equal times, > 12 h, a future date and (non-admin) 8 days back are refused; nothing is written', async () => {
    for (const [o, msg] of [
      [{ visit_date: '' }, MSG_DATES_REQUIRED], [{ time_in: '' }, MSG_DATES_REQUIRED],
      [{ time_in: '10:00', time_out: '10:00' }, undefined], [{ time_in: '06:00', time_out: '19:00' }, undefined],
      [{ visit_date: day(-1), end_date: day(-1) }, undefined], [{ visit_date: day(8), end_date: day(8) }, MSG_VISIT_TOO_OLD],
    ] as [Record<string, string>, string | undefined][]) {
      calls.length = 0
      const r = await submitSAInspectionDet({}, versioned(o))
      expect(r).toHaveProperty('error')
      if (msg) expect(r).toEqual({ error: msg })
      expect(calls).not.toContain('insert')
    }
  })
  it('an admin may record a visit 8 days back', async () => {
    s.roles = ['super_admin']
    await expect(submitSAInspectionDet({}, versioned({ visit_date: day(8), end_date: day(8) }))).rejects.toMatchObject(REDIRECT)
  })
  it('a > 6 h visit needs the confirmation (versioned only)', async () => {
    const r = await submitSAInspectionDet({}, versioned({ time_in: '08:00', time_out: '15:00' }))
    expect(r).toHaveProperty('error')
    await expect(submitSAInspectionDet({}, versioned({ time_in: '08:00', time_out: '15:00', visit_long_confirmed: 'on' }))).rejects.toMatchObject(REDIRECT)
  })
  it('a same-day visit whose time_out is later than the server clock is ACCEPTED (only the date may not be in the future)', async () => {
    await expect(submitSAInspectionDet({}, versioned({ visit_date: day(0), end_date: day(0), time_in: '23:00', time_out: '23:59' }))).rejects.toMatchObject(REDIRECT)
  })
  it('a locked DMC refuses for good (no retryAfter); a DMC lookup failure is retryable; neither inserts', async () => {
    s.dmcRows = [{ review_status: 'approved', submitted_at: null }]
    expect(await submitSAInspectionDet({}, versioned())).toEqual({ error: MSG_VISIT_PERIOD_LOCKED })
    delete s.dmcRows
    s.dmcError = { message: 'down' }
    expect(await submitSAInspectionDet({}, versioned())).toEqual({ error: MSG_PERIOD_CHECK_FAILED, retryAfter: 30 })
    expect(calls).not.toContain('insert')
  })
  it('a LEGACY payload (no visit_fields_v) is stored undated as posted, with no DMC read and no refusal even for a locked period', async () => {
    s.dmcRows = [{ review_status: 'approved', submitted_at: null }]
    for (const o of [{ time_in: '10:00', time_out: '11:00' }, { time_in: '06:00', time_out: '19:00' }, { time_in: '23:30', time_out: '00:30' }]) {
      calls.length = 0
      await expect(submitSAInspectionDet({}, fd({ ...o, time_spent_mins: '42' }))).rejects.toMatchObject(REDIRECT)
      expect(calls).not.toContain('dmc-read')
      expect(s.payload).toMatchObject({ ...Object.fromEntries(Object.entries(o)), time_spent_mins: 42 })
      expect(Object.keys(s.payload as object)).not.toContain('visit_date')
    }
  })
})

// #2327: the det visit index (uq_<table>_sa_visit_once) refuses a second live copy of one SA's visit. A 23505 on it is NEVER success by
// itself (it can be the SA's own earlier filing), so the action reads this client_submission_id and inspects that read's error.
describe('submit: 23505 on the client_submission_id index vs the visit index', () => {
  const visitErr = { code: '23505', message: 'duplicate key value violates unique constraint "uq_x_sa_visit_once"' }
  const sameIdErr = { code: '23505', message: 'duplicate key value violates unique constraint "x_client_submission_id_key"' }
  const filed = () => submitSAInspectionDet({}, fd({ client_submission_id: 'c-new' }))

  // Catches: a double tap / racing replay of the SAME submission answered with an error.
  it('(a) the client_submission_id index tripping on this caller\'s OWN row is still a success redirect', async () => {
    s.insertError = sameIdErr
    s.confirm = { data: { id: 'det-mine' }, error: null }
    await expect(filed()).rejects.toMatchObject(REDIRECT)
  })
  // Catches: a row visible to the caller but filed by someone else (the SELECT policy also admits linked accounts / supervisors / admins)
  // holding this client id answered as "saved", so a queued item clears though this filing never saved.
  it('(a2) a client-id conflict for another submitter\'s row: permanent refusal, no redirect, no retryAfter', async () => {
    s.insertError = sameIdErr
    s.confirm = { data: null, error: null }
    const r = await filed()
    expect(r).toEqual({ error: MSG_CLIENT_ID_USED })
    expect(r).not.toHaveProperty('retryAfter')
  })
  // Catches: an unreadable answer turned into a permanent failure of a queued item that may already be saved.
  it('(a3) a client-id conflict whose own-row read FAILS is retryable', async () => {
    s.insertError = sameIdErr
    s.confirm = { data: null, error: { message: 'read failed' } }
    expect(await filed()).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
  })
  it('(a4) the replay probe and the post-conflict read are both scoped to this client id AND the submitter', async () => {
    s.insertError = sameIdErr
    s.confirm = { data: { id: 'det-mine' }, error: null }
    await expect(filed()).rejects.toMatchObject(REDIRECT)
    expect(probeFilters).toEqual([
      [['client_submission_id', 'c-new'], ['submitted_by', 'u1']],
      [['client_submission_id', 'c-new'], ['submitted_by', 'u1']],
    ])
  })
  // Catches: the visit index firing first in a race of this submission with itself reported as "already filed" to the SA who just filed it.
  it('(b) the visit index trips and a row with THIS submission id exists: success redirect', async () => {
    s.insertError = visitErr
    s.confirm = { data: { id: 'det-mine' }, error: null }
    await expect(filed()).rejects.toMatchObject(REDIRECT)
  })
  // Catches: the visit-index read losing its submitter filter, so another submitter's row (visible through the wider SELECT policy)
  // holding this client id is taken for this filing and shown as saved.
  it('(b2) the visit index trips and the only visible row with this id is another submitter\'s: already-filed refusal, no redirect, scoped read', async () => {
    s.insertError = visitErr
    s.confirmRow = { id: 'det-other', submitted_by: 'someone-else' }
    const r = await filed()
    expect(r).toEqual({ error: MSG_VISIT_ALREADY_FILED })
    expect(r).not.toHaveProperty('retryAfter')
    expect(probeFilters[1]).toEqual([['client_submission_id', 'c-new'], ['submitted_by', 'u1']])
  })
  it('(b3) the visit index trips and the visible row with this id is the caller\'s own: success redirect', async () => {
    s.insertError = visitErr
    s.confirmRow = { id: 'det-mine', submitted_by: 'u1' }
    await expect(filed()).rejects.toMatchObject(REDIRECT)
  })
  // Catches: an earlier, different filing of the visit shown as success ("saved") when this one was not stored.
  it('(c) the visit index trips for another submission: the fixed already-filed message, no redirect, no retryAfter', async () => {
    s.insertError = visitErr
    s.confirm = { data: null, error: null }
    expect(await filed()).toEqual({ error: MSG_VISIT_ALREADY_FILED })
  })
  // Catches: an unreadable confirmation turned into a permanent failure of a queued item that may already be saved.
  it('(c2) the confirmation read FAILS: retry copy WITH retryAfter (not the permanent already-filed message)', async () => {
    s.insertError = visitErr
    s.confirm = { data: null, error: { message: 'read failed' } }
    expect(await filed()).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
  })
  // Catches: the old "any 23505 is success" bug coming back (the 2026-06-26 inspection_ref outage).
  it('(d) any OTHER 23505 keeps the raw error path', async () => {
    s.insertError = { code: '23505', message: 'duplicate key value violates unique constraint "x_inspection_ref_key"' }
    expect(await filed()).toEqual({ error: 'duplicate key value violates unique constraint "x_inspection_ref_key"' })
  })
  // Catches: a refused caller reaching the insert (or its 23505 branches) at all.
  it('(e) the role gate still refuses first: nothing is inserted or read for confirmation', async () => {
    s.roles = ['supervisor']
    s.insertError = visitErr
    expect(await filed()).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('insert')
  })
})

// #2480: the offline replay handler keeps a queued item only on a result carrying retryAfter, so a refusal at the hourly limit must
// carry it (without it the queued inspection is failed for good), and a DMC-lookup outage must not spend a rate-limit token per retry.
describe('submit: rate-limit refusal and the DMC lookup order (#2480)', () => {
  const day1 = addDaysPHT(todayPHT(), -1)
  const versioned = () => fd({ visit_fields_v: '1', visit_date: day1, end_date: day1, time_in: '10:00', time_out: '11:30', time_spent_mins: '5' })
  // Catches: a queued det inspection failed permanently at the hourly limit (the refusal had no retryAfter).
  it('a refused gate returns the message WITH retryAfter and inserts nothing', async () => {
    s.gateRefusal = { allowed: false, retryAfter: 1800 }
    expect(await submitSAInspectionDet({}, fd({ client_submission_id: 'c1' }))).toEqual({ error: 'slow down', code: 'rate_limit_exceeded', retryAfter: 1800 })
    expect(calls).not.toContain('insert')
  })
  // Catches: every retry during a DMC outage spending a token of the 75/hr bucket before failing on the lookup.
  it('a DMC lookup failure returns retryAfter WITHOUT calling the gate', async () => {
    s.dmcError = { message: 'down' }
    expect(await submitSAInspectionDet({}, versioned())).toEqual({ error: MSG_PERIOD_CHECK_FAILED, retryAfter: 30 })
    expect(calls).toContain('dmc-read')
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })
})
