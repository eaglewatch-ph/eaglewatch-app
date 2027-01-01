// A photo from an earlier sound-off was filed again on the next one (30 End -> next-Start reuses in
// 90 days): the server refuses a start/end whose photo_url this guard already used on a live
// sound-off in the last 8 days. A replay of the same client_submission_id stays a success no-op.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type TableScript } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })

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
vi.mock('@/lib/dtr-scope', () => ({
  requireSAScope: vi.fn(),
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds: async () => null,
}))

import { submitGuardSoundoff } from '../actions'

// The one-store-per-day check (lib/soundoff/one-store-per-day) reads: window start/end rows,
// latest Start before it, latest End before it, day-offs — all empty here.
const NO_OTHER_STORE_READS = [{ data: [] }, { data: [] }, { data: [] }, { data: [] }]

const REFUSAL = 'This photo was already used for an earlier sound-off — take a new photo.'
const PHOTO = 'https://x.supabase.co/storage/v1/object/public/photos/guard-soundoffs/u1/a.jpg'

// guard_soundoffs selects in call order for a START: [replay lookup],
// duplicate check (the open-start lookup is the my_open_start rpc, unscripted = no open Start), the one-store-per-day reads, then the photo-reuse lookup (always LAST). The fake ignores filters, so a
// test scripts what the DB would return and asserts the filters the query carried.
function setup(photoReuseRow: unknown, withSubmissionId = false, replay: unknown = null) {
  const selects: unknown[] = []
  if (withSubmissionId) selects.push({ data: replay })
  selects.push({ data: null }, ...NO_OTHER_STORE_READS, { data: photoReuseRow ? [{ ...(photoReuseRow as object), photo_url: PHOTO }] : [] })
  const tables: Record<string, TableScript> = {
    employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
    detachments: { select: { data: { status: 'active' } } },
    guard_soundoffs: { select: selects as never, insert: { data: { id: 'new-1' }, error: null } },
  }
  fake = fakeSupabase({ tables })
}

function form(type: string, over: Record<string, string> = {}) {
  const fd = new FormData()
  fd.set('type', type)
  fd.set('detachment_id', 'd1')
  if (type !== 'day_off') { fd.set('shift', 'DS'); fd.set('photo_url', PHOTO) }
  if (type === 'end') fd.set('expected_start_id', 's1') // a live page names the Start it ends
  for (const [k, v] of Object.entries(over)) fd.set(k, v)
  return fd
}
const inserts = () => fake.calls.filter((c) => c.op === 'insert')
const lastSelect = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'select').at(-1)!

beforeEach(() => { fake = fakeSupabase({ tables: {} }) })

describe('submitGuardSoundoff — reused photo', () => {
  it('refuses a start whose photo this guard already used, and inserts nothing', async () => {
    setup({ id: 'old-1' })
    expect(await submitGuardSoundoff({}, form('start'))).toEqual({ error: REFUSAL })
    expect(inserts()).toHaveLength(0)
  })

  it('looks only at this guard\'s live rows with this photo from the last 8 days', async () => {
    setup(null)
    const before = Date.now()
    expect(await submitGuardSoundoff({}, form('start'))).toEqual({ ok: true })
    const f = lastSelect().filters
    expect(f).toContainEqual(['eq', 'guard_id', 'g1'])
    expect(f).toContainEqual(['like', 'photo_url', '%a.jpg'])
    expect(f).toContainEqual(['is', 'deleted_at', null])
    const gt = f.find((x) => x[0] === 'gt' && x[1] === 'submitted_at')!
    const cutoff = Date.parse(gt[2] as string)
    expect(before - cutoff).toBeGreaterThanOrEqual(8 * 86_400_000 - 1000)
    expect(before - cutoff).toBeLessThan(8 * 86_400_000 + 60_000)
    expect(inserts()).toHaveLength(1)
  })

  it('refuses an end that reuses a photo too', async () => {
    const start = { id: 's1', submitted_at: '2026-10-01T00:00:00Z', shift: 'DS', detachment_id: 'd1' }
    fake = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
        detachments: { select: { data: { status: 'active' } } },
        // duplicate check, one-store reads, photo-reuse lookup (the open Start is the my_open_start rpc)
        guard_soundoffs: { select: [{ data: null }, ...NO_OTHER_STORE_READS, { data: [{ id: 'old-1', photo_url: PHOTO }] }], insert: { data: { id: 'n' }, error: null } },
      },
      rpc: { my_open_start: { data: [start] } },
    })
    const res = await submitGuardSoundoff({}, form('end', { confirm_micro_shift: '1', hours_rendered: '12' }))
    expect(res).toEqual({ error: REFUSAL })
    expect(inserts()).toHaveLength(0)
  })

  it('a replay of an already-filed client_submission_id stays ok even though the photo matches', async () => {
    setup({ id: 'old-1' }, true, { id: 'same-submission' })
    expect(await submitGuardSoundoff({}, form('start', { client_submission_id: 'cs-1' }))).toEqual({ ok: true })
    expect(inserts()).toHaveLength(0)
  })

  it('allows the photo when no live matching row exists (earlier row deleted / older than 8 days / other guard)', async () => {
    // The query pins deleted_at, the 8-day cutoff and guard_id (asserted above); with none left it files.
    setup(null)
    expect(await submitGuardSoundoff({}, form('start'))).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })

  it('does not look up photos for a day_off', async () => {
    fake = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: [{ data: [] }, { data: null }, ...NO_OTHER_STORE_READS, { data: [{ id: 'old-1', photo_url: PHOTO }] }], insert: { data: { id: 'n' }, error: null } },
      },
    })
    expect(await submitGuardSoundoff({}, form('day_off'))).toEqual({ ok: true })
    expect(fake.calls.some((c) => c.filters.some((f) => f[1] === 'photo_url'))).toBe(false)
  })
})

// #2450: the form caps hours at 0.5-24 but the server parseFloat-ed whatever was posted, so a hand-posted 99999 reached numeric(5,2)
// (a "numeric field overflow" 500 on the insert) and "abc" silently filed an End with no hours at all.
describe('submitGuardSoundoff — hours_rendered range', () => {
  const HOURS_ERROR = 'Hours rendered must be a number between 0.5 and 24.'
  const START = { id: 's1', submitted_at: '2026-10-01T00:00:00Z', shift: 'DS', detachment_id: 'd1' }
  const endWith = (hours?: string) => {
    fake = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }], insert: { data: { id: 'n' }, error: null } },
      },
      rpc: { my_open_start: { data: [START] } },
    })
    return submitGuardSoundoff({}, form('end', { confirm_micro_shift: '1', ...(hours === undefined ? {} : { hours_rendered: hours }) }))
  }

  it.each(['99999', '1536', '24.5', '0', '0.4', '-3', 'abc', 'Infinity', 'NaN', '', '  ', '12oops'])('refuses an End with hours_rendered %j and inserts nothing', async (hours) => {
    expect(await endWith(hours)).toEqual({ error: HOURS_ERROR })
    expect(inserts()).toHaveLength(0)
  })

  // An End filed with no hours stored NULL hours_rendered, which the DTR then derived from the raw Start-to-End gap.
  it('refuses an End that omits hours_rendered entirely and inserts nothing', async () => {
    expect(await endWith(undefined)).toEqual({ error: HOURS_ERROR })
    expect(inserts()).toHaveLength(0)
  })
})

// #3310: the extension / undertime report was only filed when the form posted a reason, so an End whose hours need a report was saved
// with none when a stale or offline form never asked. The server now judges the hours BEFORE the End is written.
describe('submitGuardSoundoff — an End whose hours need a report (#3310)', () => {
  const START = { id: 's1', submitted_at: '2026-10-01T00:00:00Z', shift: 'DS', detachment_id: 'd1' }
  const NOT_ASKED = 'Your hours need a duty extension or undertime report, but this End of Duty form did not ask for one (it may be out of date). Your End of Duty was not saved. Please reopen the End of Duty form and file it again.'
  const BLANK = 'Please write the reason for your duty extension or undertime.'
  const BUSY = 'The system was busy and your sound-off was not saved. Please try again.'
  // The End's insert returns end_report_by_db (the column 20270126110100 adds; true = the trigger judged this End). Unscripted it is true, so only the no-marker tests write a report here.
  const endWith = (rpc: unknown, over: Record<string, string> = {}, extra: { insert?: { data: unknown; error: unknown }; tables?: Record<string, TableScript> } = {}) => {
    fake = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'd1' }] } },
        detachments: { select: { data: { status: 'active' } } },
        guard_soundoffs: { select: [{ data: null }, ...NO_OTHER_STORE_READS, { data: null }], insert: extra.insert ?? { data: { id: 'n', end_report_by_db: true }, error: null } },
        ...extra.tables,
      },
      rpc: { my_open_start: { data: [START] }, prescribed_hours_for_shift: rpc as never },
    })
    return submitGuardSoundoff({}, form('end', { confirm_micro_shift: '1', ...over }))
  }
  const tableInserts = (t: string) => inserts().filter((c) => c.table === t)

  it('refuses a due extension that came with no reason, and writes nothing', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14' })).toEqual({ error: NOT_ASKED })
    expect(inserts()).toHaveLength(0)
  })

  // R1-F1: the form asked (the field was posted) but holds only spaces: told to write it, never sent to reopen a form that would behave the same.
  it('asks for the reason when a posted undertime reason is only spaces, and writes nothing', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '10', undertime_reason: '   ' })).toEqual({ error: BLANK })
    expect(inserts()).toHaveLength(0)
  })

  it('asks for the reason when a posted extension reason is only spaces, and writes nothing', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: ' ' })).toEqual({ error: BLANK })
    expect(inserts()).toHaveLength(0)
  })

  // A database without 20270126110100: the insert's row carries no end_report_by_db, so the action is the only writer and files the report itself as before the trigger.
  const NO_MARKER = { data: { id: 'n' }, error: null }
  it('files the End and its report when the reason came and the row carries no end_report_by_db (the other field carries across)', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14', undertime_reason: 'Relief was late' }, { insert: NO_MARKER })).toEqual({ ok: true })
    expect(tableInserts('guard_soundoffs')).toHaveLength(1)
    const [report] = tableInserts('duty_extensions')
    expect(report.payload).toMatchObject({ soundoff_id: 'n', reason: 'Relief was late', prescribed_hours: 12, extension_hours: 2, work_date: '2026-10-01' })
    expect(fake.rpcCalls.filter((c) => c.fn === 'prescribed_hours_for_shift')).toHaveLength(1)
  })

  // R4-B2: with no trigger the action is the only writer; a failed claim insert must reach the guard, never ok:true with the claim missing.
  it('tells the guard the claim was not saved when the row carries no end_report_by_db and the claim insert fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = { duty_extensions: { insert: { data: null, error: { code: '57014', message: 'timeout' } } } }
    const res = await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' }, { insert: NO_MARKER, tables: broken })
    expect(res).toEqual({ error: expect.stringContaining('claim was not') })
    err.mockRestore()
  })

  // R1-B1 / R1-B2 / R1-B3: the report rides with the End in the x-ew-end-report header (base64 of UTF-8 JSON); the database files it in the End's own statement.
  const endInsert = () => fake.calls.find((c) => c.table === 'guard_soundoffs' && c.op === 'insert')!
  it('sends the report with the End in the x-ew-end-report header when one is due, and not when none is', async () => {
    await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Hinintay ang reliever, Ñ', relief_arrived: 'yes' })
    const sent = endInsert().headers?.['x-ew-end-report']
    expect(JSON.parse(Buffer.from(sent as string, 'base64').toString('utf8'))).toEqual({ reason: 'Hinintay ang reliever, Ñ', relief: 'yes' })
    await endWith({ data: 12 }, { hours_rendered: '12' })
    expect(endInsert().headers?.['x-ew-end-report']).toBeUndefined()
  })

  it('answers the missing-report copy when the database refuses a due End with EWR03 end_report_missing (the form was out of date)', async () => {
    const insert = { data: null, error: { code: 'EWR03', message: 'end_report_missing' } }
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' }, { insert })).toEqual({ error: NOT_ASKED })
  })

  it('shows fixed copy, never the raw error, when the database could not file the report with the End (EWR03 end_report_failed)', async () => {
    const insert = { data: null, error: { code: 'EWR03', message: 'end_report_failed' } }
    const res = await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' }, { insert })
    expect(res).toEqual({ error: expect.stringContaining('could not be filed') })
    expect(JSON.stringify(res)).not.toContain('end_report_failed')
  })

  // R4-B1: end_report_by_db = true is exact per row (the column default and the trigger commit together): the trigger judged THIS End, so the action writes nothing anywhere, even when the trigger judged that no claim was due or filed the other kind.
  it('writes no report when the End row says the database judged it (end_report_by_db = true)', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' })).toEqual({ ok: true })
    expect(tableInserts('duty_extensions')).toHaveLength(0)
    expect(tableInserts('undertime_reports')).toHaveLength(0)
  })

  // R5-S1: the fakes hand back end_report_by_db whatever is asked for, so only the projection proves it: with `.select('id')` a database that has the trigger returns no marker and the action files a second claim next to the trigger's.
  it("asks the End insert to return every column ('*'), so the row carries end_report_by_db", async () => {
    await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' })
    expect(inserts().find((c) => c.table === 'guard_soundoffs')?.returning).toBe('*')
  })

  it('treats a null end_report_by_db (an End from before the trigger) like an absent one and files the claim', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'Late relief' }, { insert: { data: { id: 'n', end_report_by_db: null }, error: null } })).toEqual({ ok: true })
    expect(tableInserts('duty_extensions')).toHaveLength(1)
  })

  // R2-B3: an over-long reason used to be cut silently (and answered "saved"); now it is refused before anything is written.
  it('refuses a reason over 1000 characters with fixed copy and writes nothing; 1000 exactly is accepted', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: 'x'.repeat(1001) })).toEqual({ error: 'Your reason is too long. Please keep it under 1000 characters.' })
    expect(inserts()).toHaveLength(0)
    expect(await endWith({ data: 12 }, { hours_rendered: '14', extension_reason: ` ${'x'.repeat(1000)} ` })).toEqual({ ok: true })
    expect(tableInserts('guard_soundoffs')).toHaveLength(1)
  })

  it('files a plain End when the hours match the prescribed hours', async () => {
    expect(await endWith({ data: 12 }, { hours_rendered: '12' })).toEqual({ ok: true })
    expect(tableInserts('guard_soundoffs')).toHaveLength(1)
    expect(tableInserts('duty_extensions')).toHaveLength(0)
  })

  it('fails closed with the busy answer when the prescribed-hours read errors, and writes nothing', async () => {
    expect(await endWith({ data: null, error: { message: 'boom' } }, { hours_rendered: '14' })).toEqual({ error: BUSY, retryAfter: 30 })
    expect(inserts()).toHaveLength(0)
  })
})
