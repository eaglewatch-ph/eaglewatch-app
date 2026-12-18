// app/dashboard/reports/securityassistant/planet-sports/inspection/__tests__/visit-dates.test.ts
// SP visit dates on submitSAInspectionSP / updateSAInspectionSP (sa_inspections_planet_sports_sp), with the REAL gates and the
// REAL visit-fields rules. The Planet Sports twin has the same file next to its actions; keep them mirrored.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const s: Record<string, unknown> = {}
const inserted: Record<string, unknown>[] = []
const updated: Record<string, unknown>[] = []
// photos-bucket objects removed through the service-role client (the SA's own session has no delete policy on the bucket)
const removed: [string, string[]][] = []
// every [bucket, key] the action uploaded through the SA's own client
const uploads: [string, string][] = []
// every select(...).maybeSingle() read with the .eq filters it carried: the pre-insert probe and the post-conflict read are both scoped to client id + submitter
const reads: [string, unknown][][] = []
// the store-check reads: which tables were read, and the .order() columns the client lookup carried (earliest row by created_at, id)
const storeReads: string[] = []
const clientOrders: string[] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1' })),
  requireSaOrAdmin: vi.fn(),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn(async () => 'sa1'),
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
}))
vi.mock('@/lib/auth-link', () => ({ aliasMatchOr: vi.fn() }))
vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionView: vi.fn(),
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ requireDisciplineEditor: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    storage: { from: (b: string) => ({ remove: async (p: string[]) => { removed.push([b, p]); if (s.removeThrows) throw new Error('boom'); return { error: s.removeError ?? null } } }) },
  })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => (s.limited ? { allowed: false, retryAfter: 42 } : { allowed: true })),
  rateLimitError: vi.fn((r: { retryAfter: number }) => ({ error: 'rate_limit_exceeded', message: 'slow down', retryAfter: r.retryAfter })),
}))
// the REAL idempotency matchers (isDuplicateClientSubmission / isDuplicateVisit): the visit-index branch must key on the real error shape
vi.mock('@/lib/ai-grammar/record-filing', () => ({
  recordFilingFromForm: vi.fn(async () => {}),
  inspectionRef: (t: string, id: string) => `${t}:${id}`,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'active', roles: s.roles ?? ['sa'] }, error: null }) }) }) }
      }
      if (tbl === 'sa_payroll_dmcs') {
        const result = { data: s.dmcs ?? [], error: s.dmcError ?? null }
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'lte', 'gte']) q[m] = () => q
        q.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
        return q
      }
      if (tbl === 'clients' || tbl === 'detachments') {
        storeReads.push(tbl)
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'limit']) q[m] = () => q
        q.order = (c: string) => { clientOrders.push(c); return q }
        q.maybeSingle = async () => tbl === 'clients'
          ? { data: 'client' in s ? s.client : { id: 'c-own' }, error: s.clientError ?? null }
          : { data: 'store' in s ? s.store : { client_id: 'c-own', status: 'single_post' }, error: s.storeError ?? null }
        return q
      }
      return {
        select: () => {
          const filters: [string, unknown][] = []
          const q = {
            eq: (c: string, v: unknown) => { filters.push([c, v]); return q },
            maybeSingle: async () => {
              reads.push([...filters])
              // s.rows: rows visible to this caller (the SELECT policy admits more than the submitter's own); s.racedRows appear only once the insert ran
              const post = inserted.length > 0
              const pool = [...((s.rows as Record<string, unknown>[]) ?? []), ...(post ? ((s.racedRows as Record<string, unknown>[]) ?? []) : [])]
              const hit = pool.find((r) => filters.every(([c, v]) => r[c] === v))
              if (hit) return { data: hit, error: null }
              return post ? { data: s.mine ?? null, error: s.readError ?? null } : { data: s.probeRow ?? null, error: s.probeError ?? null }
            },
            is: () => ({ single: async () => ({ data: s.stored ?? null }) }),
          }
          return q
        },
        insert: (row: Record<string, unknown>) => { inserted.push(row); return Promise.resolve({ error: s.insertError ?? null }) },
        update: (patch: Record<string, unknown>) => {
          updated.push(patch)
          return { eq: () => ({ select: async () => ({ data: [{ id: 'i1' }], error: s.updateError ?? null }) }) }
        },
      }
    },
    storage: { from: (b: string) => ({ upload: async (p: string) => { uploads.push([b, p]); return { error: null } }, getPublicUrl: (p: string) => ({ data: { publicUrl: `https://x.test/storage/v1/object/public/photos/${p}` } }) }) },
  }),
}))

import { revalidatePath } from 'next/cache'
import { MSG_CLIENT_ID_USED, MSG_FILING_CHECK_FAILED, MSG_CLIENT_NOT_SET_UP, MSG_STORE_NOT_OURS_PS, MSG_VISIT_ALREADY_FILED, MSG_VISIT_EDIT_COLLIDES } from '@/lib/sa-inspections/visit-fields'
import { submitSAInspectionSP, updateSAInspectionSP } from '../actions'

const SUCCESS = { digest: expect.stringContaining('?flash=sa_insp_sp_ps_submitted') }
const TOO_OLD_COPY = 'This visit date is more than 7 days ago. Ask an admin to record it.'
const PERIOD_LOCKED_COPY = "This visit date is in a payroll period that's already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then try again. Otherwise ask an admin to record it."

// 2026-11-04 12:00 PHT
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-04T04:00:00Z'))
  for (const k of Object.keys(s)) delete s[k]
  inserted.length = 0; updated.length = 0; reads.length = 0; removed.length = 0; uploads.length = 0; storeReads.length = 0; clientOrders.length = 0
  vi.mocked(revalidatePath).mockClear()
})
afterEach(() => { vi.useRealTimers() })

function fd(fields: Record<string, string>) {
  const f = new FormData()
  f.set('client_submission_id', 'c1')
  f.set('detachment_id', 'd-own')   // a store is required on submit; a test overrides it via fields
  for (const [k, v] of Object.entries(fields)) f.set(k, v)
  return f
}
const DATED = { visit_fields_v: '1', visit_date: '2026-11-04', end_date: '2026-11-04', start_time: '09:00', end_time: '10:00' }
const submit = (fields: Record<string, string>) => submitSAInspectionSP({}, fd(fields))

describe('submitSAInspectionSP (Planet Sports) — visit dates', () => {
  it('a payload WITHOUT visit_fields_v inserts a legacy row (no date keys), even with loose times', async () => {
    await expect(submit({ start_time: '23:00', end_time: '01:00' })).rejects.toMatchObject(SUCCESS)
    expect(inserted).toHaveLength(1)
    expect('visit_date' in inserted[0]).toBe(false)
    expect('end_date' in inserted[0]).toBe(false)
  })

  // Failure caught: an empty store files store_id NULL, outside the visit index, so duplicate dated visits both land.
  it('an empty or whitespace store is refused and inserts nothing', async () => {
    expect(await submit({ ...DATED, detachment_id: '' })).toEqual({ error: expect.stringContaining('Pick a store') })
    expect(await submit({ ...DATED, detachment_id: '   ' })).toEqual({ error: expect.stringContaining('Pick a store') })
    expect(inserted).toHaveLength(0)
  })

  it('a dated payload inserts visit_date and end_date', async () => {
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(inserted[0]).toMatchObject({ visit_date: '2026-11-04', end_date: '2026-11-04', start_time: '09:00', end_time: '10:00' })
  })

  it('an overnight visit (next-day end) is accepted', async () => {
    await expect(submit({ ...DATED, start_time: '23:30', end_date: '2026-11-05', end_time: '00:30' })).rejects.toMatchObject(SUCCESS)
  })

  it.each([
    ['end before start', { end_time: '08:00' }],
    ['end date before visit date', { visit_date: '2026-11-04', end_date: '2026-11-03' }],
    ['only one of the two dates', { end_date: '' }],
    ['both dates missing on a versioned payload', { visit_date: '', end_date: '' }],
    ['a missing time', { end_time: '' }],
    ['longer than 12 hours', { start_time: '06:00', end_time: '19:00', visit_long_confirmed: 'on' }],
    ['a future visit date', { visit_date: '2026-11-05', end_date: '2026-11-05' }],
    ['more than 7 days back', { visit_date: '2026-10-27', end_date: '2026-10-27' }],
    ['over 6 hours without the confirmation', { start_time: '08:00', end_time: '15:00' }],
  ])('refuses %s and inserts nothing', async (_n, over) => {
    const r = await submit({ ...DATED, ...over })
    expect(r).toEqual({ error: expect.any(String) })
    expect(inserted).toHaveLength(0)
  })

  it('a visit older than 7 days gets the too-old copy, with no Withdraw wording (withdrawing would not help)', async () => {
    const r = await submit({ ...DATED, visit_date: '2026-10-27', end_date: '2026-10-27' })
    expect(r).toEqual({ error: TOO_OLD_COPY })
    expect(JSON.stringify(r)).not.toContain('Withdraw')
    expect(inserted).toHaveLength(0)
  })

  it('7 days back is the inclusive edge', async () => {
    await expect(submit({ ...DATED, visit_date: '2026-10-28', end_date: '2026-10-28' })).rejects.toMatchObject(SUCCESS)
  })

  it('over 6 hours WITH the confirmation is accepted', async () => {
    await expect(submit({ ...DATED, start_time: '08:00', end_time: '15:00', visit_long_confirmed: 'on' })).rejects.toMatchObject(SUCCESS)
  })

  it.each([
    [{ review_status: 'approved', submitted_at: '2026-11-01T00:00:00Z' }],
    [{ review_status: 'pending', submitted_at: '2026-11-01T00:00:00Z' }],
  ])('a submitted/approved DMC for the period refuses a non-admin with the fixed copy and no retryAfter: %j', async (dmc) => {
    s.dmcs = [dmc]
    expect(await submit(DATED)).toEqual({ error: PERIOD_LOCKED_COPY })
    expect(inserted).toHaveLength(0)
  })

  it('a draft or denied DMC does not block', async () => {
    s.dmcs = [{ review_status: 'pending', submitted_at: null }, { review_status: 'denied', submitted_at: '2026-11-01T00:00:00Z' }]
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
  })

  // Failure caught (#2424): a queued offline item dropped for good when the payroll-period lookup briefly fails
  // (no retryAfter = the replay treats it as a permanent refusal).
  it('a DMC lookup error refuses (fail closed) and is retryable', async () => {
    s.dmcError = { message: 'boom' }
    const r = await submit(DATED)
    expect(r).toEqual({ error: 'Could not check the payroll period right now. Please try again.', retryAfter: 30 })
    expect(inserted).toHaveLength(0)
  })

  // Failure caught: a queued item turned into a permanent failure by a rate-limit refill wait.
  it('a refused rate limit carries retryAfter so the offline replay waits instead of failing', async () => {
    s.limited = true
    expect(await submit(DATED)).toEqual({ error: 'slow down', code: 'rate_limit_exceeded', retryAfter: 42 })
    expect(inserted).toHaveLength(0)
  })

  it('an admin skips the window and the lock check', async () => {
    s.roles = ['admin']; s.dmcs = [{ review_status: 'approved', submitted_at: '2026-11-01T00:00:00Z' }]
    await expect(submit({ ...DATED, visit_date: '2026-09-01', end_date: '2026-09-01' })).rejects.toMatchObject(SUCCESS)
    expect(inserted).toHaveLength(1)
  })

  it('an admin still gets span validation (and no future dates)', async () => {
    s.roles = ['admin']
    expect(await submit({ ...DATED, end_time: '08:00' })).toEqual({ error: expect.any(String) })
    expect(await submit({ ...DATED, visit_date: '2026-11-05', end_date: '2026-11-05' })).toEqual({ error: expect.any(String) })
    expect(inserted).toHaveLength(0)
  })

  it('maps the guard trigger refusals (42501 / 23514) to fixed copy, never the raw text', async () => {
    s.insertError = { code: '42501', message: 'This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.' }
    expect(await submit(DATED)).toEqual({ error: PERIOD_LOCKED_COPY })
    s.insertError = { code: '42501', message: 'This visit date is more than 7 days ago. Ask an admin to record it.' }
    expect(await submit(DATED)).toEqual({ error: TOO_OLD_COPY })
    s.insertError = { code: '23514', message: 'A store visit cannot be dated in the future.' }
    expect(await submit(DATED)).toEqual({ error: "A visit date can't be in the future." })
  })

  // Failure caught (#2458/#2429): a retry under a NEW client id (the SA edited the form after a lost response) filing a second live
  // copy, or the visit index's 23505 raw text / a false success reaching the SA. Pre-insert probe misses (new id), then the index fires.
  const VISIT_INDEX_23505 = { code: '23505', message: 'duplicate key value violates unique constraint "uq_sa_inspections_planet_sports_sp_sa_visit_once"', details: 'Key (sa_id, store_id, visit_date, start_time, end_time)=(...) already exists.' }
  it('the visit index refusing a retry under another client id: "already filed", no retryAfter, no redirect, nothing revalidated', async () => {
    s.insertError = VISIT_INDEX_23505
    const r = await submit(DATED)
    expect(r).toEqual({ error: MSG_VISIT_ALREADY_FILED })
    expect(r).not.toHaveProperty('retryAfter')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  // Failure caught: the post-conflict read matching a row that merely is VISIBLE to the caller (the SELECT policy also admits linked
  // accounts / supervisors / admins) and answering success for a filing that never saved. The canned harness returns null either
  // way, so assert the filter ARGUMENTS.
  it('the post-conflict read is scoped to this client id AND the submitter, after a probe miss', async () => {
    s.insertError = VISIT_INDEX_23505
    await submit(DATED)
    expect(reads).toEqual([
      [['client_submission_id', 'c1'], ['submitted_by', 'u1']],
      [['client_submission_id', 'c1'], ['submitted_by', 'u1']],
    ])
  })

  it('the visit index firing against this very submission (own row found) is a success redirect', async () => {
    s.insertError = VISIT_INDEX_23505; s.mine = { id: 'i1' }
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(revalidatePath).toHaveBeenCalled()
  })

  // Failure caught: a row filed by SOMEONE ELSE (visible through the wider SELECT policy) holding this client id short-circuiting the
  // probe to the success redirect, so a queued offline item clears though this caller's filing never saved.
  it('a visible row filed by someone else with the same client id does not short-circuit: this filing is inserted', async () => {
    s.rows = [{ id: 'x1', client_submission_id: 'c1', submitted_by: 'someone-else' }]
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(inserted).toHaveLength(1)
  })
  it('this caller\'s own row with the same client id is a replay: success redirect, nothing inserted', async () => {
    s.rows = [{ id: 'i1', client_submission_id: 'c1', submitted_by: 'u1' }]
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(inserted).toHaveLength(0)
  })

  // Failure caught: a client-id unique conflict against another submitter's row (it appeared after the probe) redirecting to success.
  const CLIENT_ID_23505 = { code: '23505', message: 'duplicate key value violates unique constraint "x_client_submission_id_key"', details: 'Key (client_submission_id)=(c1) already exists.' }
  it('a client-id unique conflict for another submitter\'s row: permanent refusal, no retryAfter, no redirect, nothing revalidated', async () => {
    s.insertError = CLIENT_ID_23505; s.racedRows = [{ id: 'x1', client_submission_id: 'c1', submitted_by: 'someone-else' }]
    const r = await submit(DATED)
    expect(r).toEqual({ error: MSG_CLIENT_ID_USED })
    expect(r).not.toHaveProperty('retryAfter')
    expect(revalidatePath).not.toHaveBeenCalled()
  })
  it('a client-id unique conflict for this caller\'s own row is a success redirect', async () => {
    s.insertError = CLIENT_ID_23505; s.racedRows = [{ id: 'i1', client_submission_id: 'c1', submitted_by: 'u1' }]
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(revalidatePath).toHaveBeenCalled()
  })
  it('a client-id unique conflict whose own-row read fails is retryable', async () => {
    s.insertError = CLIENT_ID_23505; s.readError = { message: 'boom' }
    expect(await submit(DATED)).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
  })

  // Failure caught: an unreadable answer turning a queued item that may already be saved into a permanent failure.
  it('an unreadable post-conflict answer is retryable', async () => {
    s.insertError = VISIT_INDEX_23505; s.readError = { message: 'boom' }
    expect(await submit(DATED)).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
  })
})

const STORED_DATED = { submitted_by: 'u1', photo_url: null, visit_date: '2026-11-03', end_date: '2026-11-03', start_time: '09:00:00', end_time: '10:00:00' }
const STORED_LEGACY = { submitted_by: 'u1', photo_url: null, visit_date: null, end_date: null, start_time: '09:00:00', end_time: '10:00:00' }
const SAME = { visit_date: '2026-11-03', end_date: '2026-11-03', start_time: '09:00', end_time: '10:00', visit_fields_v: '1' }
const edit = (fields: Record<string, string>) => updateSAInspectionSP('i1', {}, fd(fields))

describe('updateSAInspectionSP (Planet Sports) — visit dates', () => {
  // Failure caught: an edit clears a stored store (store_id NULL, outside the visit index); a row whose store was deleted may re-post empty.
  it('an edit may not clear a stored store, but a row with no store may post an empty one', async () => {
    s.stored = { ...STORED_DATED, store_id: 'd-kept' }
    expect(await edit({ ...SAME, detachment_id: '' })).toEqual({ error: expect.stringContaining('Pick a store') })
    expect(updated).toHaveLength(0)
    s.stored = { ...STORED_DATED, store_id: null }
    expect(await edit({ ...SAME, detachment_id: '' })).toEqual({ success: true })
    expect(updated[0]).toMatchObject({ store_id: null })
  })

  it('SA changing end_time on a dated row is refused', async () => {
    s.stored = STORED_DATED
    expect(await edit({ ...SAME, end_time: '11:00' })).toEqual({ error: 'Only an admin can change the visit date or times.' })
    expect(updated).toHaveLength(0)
  })

  it('SA changing the visit date on a dated row is refused', async () => {
    s.stored = STORED_DATED
    expect(await edit({ ...SAME, visit_date: '2026-11-02', end_date: '2026-11-02' })).toEqual({ error: 'Only an admin can change the visit date or times.' })
  })

  it('SA editing a rating on a dated row (fields re-sent unchanged, HH:MM vs HH:MM:SS) is saved, without writing the dates', async () => {
    s.stored = STORED_DATED
    expect(await edit({ ...SAME, bearing_rating: '4' })).toEqual({ success: true })
    expect(updated[0]).toMatchObject({ bearing_rating: 4 })
    expect('visit_date' in updated[0]).toBe(false)
  })

  it('a dated row edited WITHOUT the fields is refused (never read as clear), for SA and admin', async () => {
    s.stored = STORED_DATED
    expect(await edit({ bearing_rating: '4' })).toEqual({ error: expect.any(String) })
    s.roles = ['admin']
    expect(await edit({ bearing_rating: '4', start_time: '09:00', end_time: '10:00' })).toEqual({ error: expect.any(String) })
    expect(updated).toHaveLength(0)
  })

  it('an admin can change the times and dates of a dated row (validated)', async () => {
    s.stored = STORED_DATED; s.roles = ['admin']
    expect(await edit({ ...SAME, end_time: '11:00' })).toEqual({ success: true })
    expect(updated[0]).toMatchObject({ visit_date: '2026-11-03', end_date: '2026-11-03', end_time: '11:00' })
    expect(await edit({ ...SAME, end_time: '08:00' })).toEqual({ error: expect.any(String) })
  })

  it('an admin extending a dated row past 6 hours needs the confirmation', async () => {
    s.stored = STORED_DATED; s.roles = ['admin']
    expect(await edit({ ...SAME, end_time: '16:00' })).toEqual({ error: expect.any(String) })
    expect(await edit({ ...SAME, end_time: '16:00', visit_long_confirmed: 'on' })).toEqual({ success: true })
  })

  it('SA adding dates to a legacy row is refused; its times stay editable', async () => {
    s.stored = STORED_LEGACY
    expect(await edit({ ...SAME })).toEqual({ error: 'Only an admin can add visit dates to an existing inspection.' })
    expect(updated).toHaveLength(0)
    expect(await edit({ start_time: '08:00', end_time: '09:30' })).toEqual({ success: true })
    expect('visit_date' in updated[0]).toBe(false)
  })

  it('an admin can add dates to a legacy row (becomes dated); with none it stays legacy; one-of-two is refused', async () => {
    s.stored = STORED_LEGACY; s.roles = ['admin']
    expect(await edit({ ...SAME })).toEqual({ success: true })
    expect(updated[0]).toMatchObject({ visit_date: '2026-11-03', end_date: '2026-11-03' })
    expect(await edit({ start_time: '08:00', end_time: '09:00' })).toEqual({ success: true })
    expect('visit_date' in updated[1]).toBe(false)
    expect(await edit({ ...SAME, end_date: '' })).toEqual({ error: expect.any(String) })
  })

  // Failure caught: an admin dates a store-less legacy row with the store left empty; the photo uploads, then the DB trigger refuses with raw text.
  it('an admin dating a legacy row that has no store must pick one, refused before any write; undated it still saves', async () => {
    s.stored = { ...STORED_LEGACY, store_id: null }; s.roles = ['admin']
    expect(await edit({ ...SAME, detachment_id: '' })).toEqual({ error: expect.stringContaining('Pick a store') })
    expect(updated).toHaveLength(0)
    expect(await edit({ start_time: '08:00', end_time: '09:00', detachment_id: '' })).toEqual({ success: true })
  })

  it('maps a guard trigger refusal on update to fixed copy', async () => {
    s.stored = STORED_DATED; s.updateError = { code: '42501', message: 'Only an admin can change the dates or times of a recorded store visit.' }
    expect(await edit({ ...SAME })).toEqual({ error: 'Only an admin can change the visit date or times.' })
  })

  it('maps both date-related guard refusals on update to their own fixed copy', async () => {
    s.stored = STORED_DATED
    s.updateError = { code: '42501', message: 'This visit date is in a payroll period that is already submitted or approved. Ask an admin to record it.' }
    expect(await edit({ ...SAME })).toEqual({ error: PERIOD_LOCKED_COPY })
    s.updateError = { code: '42501', message: 'This visit date is more than 7 days ago. Ask an admin to record it.' }
    expect(await edit({ ...SAME })).toEqual({ error: TOO_OLD_COPY })
  })

  // Failure caught: an admin edit onto a live twin showing the raw 23505 text.
  it('the visit index refusing an admin edit onto a live twin gets the fixed collision copy, never the raw text', async () => {
    s.stored = STORED_DATED; s.roles = ['admin']
    s.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "uq_sa_inspections_planet_sports_sp_sa_visit_once"' }
    expect(await edit({ ...SAME, end_time: '11:00' })).toEqual({ error: MSG_VISIT_EDIT_COLLIDES })
  })

  // Failure caught: the replacement photo is uploaded before the UPDATE; a visit-index refusal leaves that object unreferenced in the public bucket.
  it('a collision after attaching a new photo removes that uploaded object; without a new photo nothing is removed', async () => {
    // a distinct, non-null stored photo: cleanup must never reach it, only the object this call uploaded
    s.stored = { ...STORED_DATED, photo_url: 'https://x.test/storage/v1/object/public/photos/stored/old.jpg' }; s.roles = ['admin']
    s.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "uq_sa_inspections_planet_sports_sp_sa_visit_once"' }
    const withPhoto = fd({ ...SAME, end_time: '11:00' })
    withPhoto.set('photo', new File(['x'], 'p.jpg', { type: 'image/jpeg' }))
    expect(await updateSAInspectionSP('i1', {}, withPhoto)).toEqual({ error: MSG_VISIT_EDIT_COLLIDES })
    expect(removed).toHaveLength(1)
    expect(uploads).toHaveLength(1)
    expect(uploads[0][0]).toBe('photos')
    expect(removed[0]).toEqual(['photos', [uploads[0][1]]])
    expect(removed[0][1]).not.toContain('stored/old.jpg')
    removed.length = 0; uploads.length = 0
    expect(await edit({ ...SAME, end_time: '11:00' })).toEqual({ error: MSG_VISIT_EDIT_COLLIDES })
    expect(removed).toHaveLength(0)
  })

  // Failure caught: a failing cleanup (error or throw) replacing the collision copy the SA should see.
  it('a failed removal still returns the collision refusal and logs a constant message', async () => {
    s.stored = STORED_DATED; s.roles = ['admin']
    s.updateError = { code: '23505', message: 'duplicate key value violates unique constraint "uq_sa_inspections_planet_sports_sp_sa_visit_once"' }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const mode of ['removeError', 'removeThrows']) {
      delete s.removeError; delete s.removeThrows
      s[mode] = mode === 'removeError' ? { message: 'private detail' } : true
      const f = fd({ ...SAME, end_time: '11:00' })
      f.set('photo', new File(['x'], 'p.jpg', { type: 'image/jpeg' }))
      expect(await updateSAInspectionSP('i1', {}, f)).toEqual({ error: MSG_VISIT_EDIT_COLLIDES })
    }
    expect(log).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toContain('private detail')
    log.mockRestore()
  })
})

const NOT_OURS = MSG_STORE_NOT_OURS_PS
const OTHER_CLIENT_STORE = { client_id: 'c-other', status: 'single_post' }
const TRIGGER_NOT_OURS = { code: '23514', message: 'That store does not belong to the client of this inspection.' }
const TRIGGER_NOT_SET_UP = { code: '23514', message: 'The client for this inspection is not set up. Ask an admin to fix it.' }

// The picker lists only Planet Sports stores, but a server action is its own POST endpoint: these catch a hand-built request filing
// another client's store (the pair of visit indexes would then accept the same visit once in each table).
describe("submitSAInspectionSP (Planet Sports) — the store belongs to this form's client", () => {
  it("another client's store is refused with the fixed copy: nothing inserted, nothing uploaded", async () => {
    s.store = OTHER_CLIENT_STORE
    expect(await submit(DATED)).toEqual({ error: NOT_OURS })
    expect(inserted).toHaveLength(0)
    expect(uploads).toHaveLength(0)
  })

  it('a same-client store that is not single_post (operational) is refused', async () => {
    s.store = { client_id: 'c-own', status: 'operational' }
    expect(await submit(DATED)).toEqual({ error: NOT_OURS })
    expect(inserted).toHaveLength(0)
  })

  it('a store the caller cannot see (no row) is refused, never filed', async () => {
    s.store = null
    expect(await submit(DATED)).toEqual({ error: NOT_OURS })
    expect(inserted).toHaveLength(0)
  })

  it('the client is the EARLIEST row of the name (created_at, then id), as the store trigger resolves it', async () => {
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(storeReads.sort()).toEqual(['clients', 'detachments'])
    expect(clientOrders).toEqual(['created_at', 'id'])
  })

  // Failure caught: a transient read failure read as "no client" / "wrong store" and a queued offline item failed for good,
  // or worse a failed read read as a pass.
  it.each([['client', { clientError: { message: 'boom' } }], ['store', { storeError: { message: 'boom' } }]])('a failed %s read is retryable and files nothing', async (_n, over) => {
    Object.assign(s, over)
    expect(await submit(DATED)).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
    expect(inserted).toHaveLength(0)
  })

  // Failure caught: a renamed / missing client row (an admin fix) failing every queued filing permanently; the replay retries only retryAfter results.
  it('no client row: the not-set-up copy, with retryAfter so a queued item survives until an admin fixes the row; nothing inserted', async () => {
    s.client = null
    expect(await submit(DATED)).toEqual({ error: MSG_CLIENT_NOT_SET_UP, retryAfter: 30 })
    expect(inserted).toHaveLength(0)
  })

  // Failure caught (C3): a failed replay probe falling through to the store check, which can refuse a filing that is ALREADY saved
  // (its store moved to another client since), failing the queued item for good.
  it('a failed replay probe is retryable and never reaches the store check; the next attempt finds the saved row and succeeds even though its store is now another client\'s', async () => {
    s.probeError = { message: 'boom' }
    s.store = OTHER_CLIENT_STORE
    expect(await submit(DATED)).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
    expect(storeReads).toEqual([])
    expect(inserted).toHaveLength(0)
    delete s.probeError
    s.probeRow = { id: 'i1' }
    await expect(submit(DATED)).rejects.toMatchObject(SUCCESS)
    expect(storeReads).toEqual([])
    expect(inserted).toHaveLength(0)
  })

  // Failure caught: the trigger's refusal (a store retagged between the read and the insert) reaching the SA as raw database text.
  it('the store trigger refusing the insert gets the fixed copy, never the raw text', async () => {
    s.insertError = TRIGGER_NOT_OURS
    expect(await submit(DATED)).toEqual({ error: NOT_OURS })
    s.insertError = TRIGGER_NOT_SET_UP
    expect(await submit(DATED)).toEqual({ error: MSG_CLIENT_NOT_SET_UP, retryAfter: 30 })
  })
})

describe("updateSAInspectionSP (Planet Sports) — the store belongs to this form's client", () => {
  const withPhoto = (fields: Record<string, string>) => {
    const f = fd(fields)
    f.set('photo', new File(['x'], 'p.jpg', { type: 'image/jpeg' }))
    return f
  }

  // Failure caught: the check running on every edit, so a store later moved to another client locks out an unrelated edit of an old row.
  it('an edit that keeps the stored store skips the client check entirely', async () => {
    s.stored = { ...STORED_DATED, store_id: 'd-own' }
    s.store = OTHER_CLIENT_STORE
    expect(await edit({ ...SAME, bearing_rating: '4' })).toEqual({ success: true })
    expect(storeReads).toEqual([])
  })

  // Failure caught: an edit re-pointing a row at another client's store, or paying for the photo upload before refusing.
  it("an edit changing to another client's store is refused before the photo upload, and nothing is written", async () => {
    s.stored = { ...STORED_DATED, store_id: 'd-old' }
    s.store = OTHER_CLIENT_STORE
    expect(await updateSAInspectionSP('i1', {}, withPhoto({ ...SAME, detachment_id: 'd-new' }))).toEqual({ error: NOT_OURS })
    expect(uploads).toHaveLength(0)
    expect(updated).toHaveLength(0)
  })

  it('an edit changing to an own-client single_post store saves', async () => {
    s.stored = { ...STORED_DATED, store_id: 'd-old' }
    expect(await edit({ ...SAME, detachment_id: 'd-new' })).toEqual({ success: true })
    expect(updated[0]).toMatchObject({ store_id: 'd-new' })
  })

  // Failure caught (C2): the edit dropping the retry metadata, so a transient read failure looks like a permanent refusal.
  it.each([['client', { clientError: { message: 'boom' } }], ['store', { storeError: { message: 'boom' } }]])('a failed %s read on a changed-store edit is retryable: whole refusal returned, no upload, no update', async (_n, over) => {
    s.stored = { ...STORED_DATED, store_id: 'd-old' }
    Object.assign(s, over)
    expect(await updateSAInspectionSP('i1', {}, withPhoto({ ...SAME, detachment_id: 'd-new' }))).toEqual({ error: MSG_FILING_CHECK_FAILED, retryAfter: 30 })
    expect(uploads).toHaveLength(0)
    expect(updated).toHaveLength(0)
  })

  it('no client row on a changed-store edit: the not-set-up copy, no upload, no update', async () => {
    s.stored = { ...STORED_DATED, store_id: 'd-old' }; s.client = null
    expect(await updateSAInspectionSP('i1', {}, withPhoto({ ...SAME, detachment_id: 'd-new' }))).toEqual({ error: MSG_CLIENT_NOT_SET_UP })
    expect(uploads).toHaveLength(0)
    expect(updated).toHaveLength(0)
  })

  // Failure caught (C4): the store passes the action's read but the trigger refuses (retagged in between): raw trigger text shown, and
  // this attempt's new photo left unreferenced in the public bucket. The stored photo must never be touched.
  it.each([[TRIGGER_NOT_OURS, NOT_OURS], [TRIGGER_NOT_SET_UP, MSG_CLIENT_NOT_SET_UP]])('the trigger refusing the UPDATE (%j): fixed copy, this attempt\'s upload removed, the stored photo untouched', async (trigger, copy) => {
    s.stored = { ...STORED_DATED, store_id: 'd-old', photo_url: 'https://x.test/storage/v1/object/public/photos/stored/old.jpg' }
    s.updateError = trigger
    expect(await updateSAInspectionSP('i1', {}, withPhoto({ ...SAME, detachment_id: 'd-new' }))).toEqual({ error: copy })
    expect(uploads).toHaveLength(1)
    expect(removed).toEqual([['photos', [uploads[0][1]]]])
    expect(removed[0][1]).not.toContain('stored/old.jpg')
  })
})
