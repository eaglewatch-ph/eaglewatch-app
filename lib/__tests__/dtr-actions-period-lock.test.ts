// The DMC cell/range write actions refuse non-admins when the payroll period is closed — and now
// FAIL CLOSED when the lock can't be read, with distinct wording ("closed" = ask an admin to reopen,
// "unknown" = try again). Before, the single-cell path used the fail-open isPeriodClosed (an unreadable
// lock meant "open") and a failed range lookup was reported as "Payroll period is closed".
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let fake: Fake
let isAdminFlag = false
const getSaActionableDetachmentIds = vi.hoisted(() => vi.fn())
// The clean-entries confirm also reads the DAR comparison, the caller's own records and today's date.
const loadDarContext = vi.hoisted(() => vi.fn())
const ownIds = vi.hoisted(() => ({ current: [] as string[] }))
vi.mock('@/lib/dmc/dar-context', () => ({ loadDarContext }))
vi.mock('@/lib/sa-payroll/own-employees', () => ({ loadOwnEmployeeIds: async () => ({ ok: true, ids: new Set(ownIds.current) }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-25', getRequestNow: () => Date.parse('2026-09-25T12:00:00+08:00') }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { dtr: { entry: { confirm: 'c', unconfirm: 'u', edit: 'e', create: 'n', delete: 'd' }, bulk: {} } },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fake.client, hasAdminClient: () => true }))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr-scope')>()),
  requireSAScope: async () => ({ error: null, supabase: fake.client, user: { id: 'sa-1' }, isAdmin: isAdminFlag }),
  getSaActionableDetachmentIds,
}))

import { confirmDtrEntry, confirmDtrEntries, confirmCleanDtrEntries } from '../dtr-actions'
import { dtrRowRevision } from '@/lib/dmc/build-day-cell'

const CLOSED = 'Payroll period is closed. Ask an admin to reopen it.'
const UNKNOWN = "Couldn't check the payroll period — try again."
const CHANGED = /changed/i
// the cell as the confirmer's screen showed it (matches setup()'s row)
// #2974: the row revision it showed too (the displayed hours + manually_edited_at), so an Edit Cell in another session that kept the scope still makes the dialog stale
// R1-B1: and the row's updated_at (microsecond token, dtrRowRevision), which advances on every DAR / sound-off / day-off write, so a change that is later reverted still makes the dialog stale
const UPDATED = '2026-09-22T00:00:00.123456+00:00'
const SHOWN = { detachmentId: 'd1', storeId: 's1', status: 'present', timeIn: '2026-09-22T00:00:00+00:00', timeOut: null, hours: 8, editedAt: null, rev: dtrRowRevision(UPDATED) }

type Lock = 'open' | 'closed' | 'periodError' | 'detachmentError' | 'detachmentMissing'
// ranged = the bulk path reads arrays (.in() / .limit(1)); the single-cell path reads one row (.maybeSingle()).
function setup(lock: Lock, ranged = false) {
  fake = fakeSupabase({ tables: {
    dtr_entries: {
      select: { data: { detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: 8, hours_worked: 8, manually_edited_at: null, work_date: '2026-09-22', updated_at: UPDATED, confirmed_at: null } },
      update: { data: [{ id: 'e1' }], error: null },
    },
    detachments: {
      select: lock === 'detachmentError' ? { data: null, error: { message: 'x' } }
        : lock === 'detachmentMissing' ? { data: null }
        : { data: ranged ? [{ id: 'd1', batch_id: 'b1' }] : { id: 'd1', batch_id: 'b1' } },
    },
    payroll_periods: {
      select: lock === 'closed' ? { data: ranged ? [{ id: 'p1' }] : { status: 'closed' } }
        : lock === 'periodError' ? { data: null, error: { message: 'x' } }
        : { data: ranged ? [] : null },
    },
  } })
}
const writes = () => fake.calls.filter((c) => c.table === 'dtr_entries' && c.op === 'update')

beforeEach(() => {
  isAdminFlag = false
  getSaActionableDetachmentIds.mockReset()
  getSaActionableDetachmentIds.mockResolvedValue(['d1'])
})

describe('confirmDtrEntry (single cell) period lock', () => {
  it('open → confirms', async () => {
    setup('open')
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
  })
  it('closed → "closed" wording, no write', async () => {
    setup('closed')
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ error: CLOSED })
    expect(writes()).toHaveLength(0)
  })
  it.each(['periodError', 'detachmentError', 'detachmentMissing'] as const)(
    '%s → fails closed with the "couldn\'t check" wording, no write',
    async (lock) => {
      setup(lock)
      expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ error: UNKNOWN })
      expect(writes()).toHaveLength(0)
    },
  )
  it('an admin is not lock-checked', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    setup('closed')
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ ok: true })
  })
})

// #2763 R3-B2: a Day-Off that replaced the cell between the read and the write moved it to another site / status; confirming it by id alone would record an approval of a duty the confirmer never saw.
describe('confirmDtrEntry (single cell) stale confirmation', () => {
  it('pins the write to the scope it read; no row matched (the cell changed meanwhile) → "changed, reload", not ok', async () => {
    // the update matches nothing: the cell is no longer at the scope it was read at
    fake = fakeSupabase({ tables: {
      dtr_entries: {
        select: { data: { detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: 8, hours_worked: 8, manually_edited_at: null, work_date: '2026-09-22', updated_at: UPDATED, confirmed_at: null } },
        update: { data: [], error: null },
      },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
    const res = await confirmDtrEntry('e1', '/p', SHOWN)
    expect(res.ok).toBeUndefined()
    expect(res.error).toMatch(/changed/i)
    const filters = writes()[0].filters
    expect(filters).toContainEqual(['eq', 'id', 'e1'])
    expect(filters).toContainEqual(['eq', 'detachment_id', 'd1'])
    expect(filters).toContainEqual(['eq', 'store_id', 's1'])
    expect(filters).toContainEqual(['eq', 'status', 'present'])
    expect(filters).toContainEqual(['eq', 'time_in', '2026-09-22T00:00:00+00:00'])
    expect(filters).toContainEqual(['is', 'time_out', null])
    expect(filters).toContainEqual(['eq', 'hours_rendered', 8])
    expect(filters).toContainEqual(['eq', 'hours_worked', 8])
    expect(filters).toContainEqual(['is', 'manually_edited_at', null])
    expect(filters).toContainEqual(['eq', 'updated_at', UPDATED]) // the exact string read, not the revision token the screen carries
  })
  // #2974: a hand-edited cell is pinned to the revision it showed, so an Edit Cell between the read and the write matches nothing
  it('pins the write to the hours and the edit revision shown', async () => {
    const EDITED = '2026-09-22T03:00:00+00:00'
    fake = fakeSupabase({ tables: {
      dtr_entries: {
        select: { data: { detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: null, hours_worked: 12, manually_edited_at: EDITED, work_date: '2026-09-22', updated_at: UPDATED, confirmed_at: null } },
        update: { data: [{ id: 'e1' }], error: null },
      },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
    expect(await confirmDtrEntry('e1', '/p', { ...SHOWN, hours: 12, editedAt: EDITED })).toEqual({ ok: true })
    expect(writes()[0].filters).toContainEqual(['is', 'hours_rendered', null])
    expect(writes()[0].filters).toContainEqual(['eq', 'hours_worked', 12])
    expect(writes()[0].filters).toContainEqual(['eq', 'manually_edited_at', EDITED])
  })
  it('a no-post cell (null detachment) is pinned with IS NULL, not eq(null)', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    fake = fakeSupabase({ tables: {
      dtr_entries: {
        select: { data: { detachment_id: null, store_id: 's1', status: 'day_off', work_date: '2026-09-22', updated_at: UPDATED, confirmed_at: null } },
        update: { data: [{ id: 'e1' }], error: null },
      },
    } })
    expect(await confirmDtrEntry('e1', '/p', { detachmentId: null, storeId: 's1', status: 'day_off', timeIn: null, timeOut: null, hours: null, editedAt: null, rev: dtrRowRevision(UPDATED) })).toEqual({ ok: true })
    expect(writes()[0].filters).toContainEqual(['is', 'detachment_id', null])
  })

  // #2947 R4-B2: the Day-Off replaced the cell BEFORE the click; the action re-reads the replacement, so only the scope the screen showed tells it apart
  it.each([
    // each case is SHOWN with only the field under test changed, so it reaches the comparison it is named for (#2975)
    ['another status', { ...SHOWN, status: 'day_off' }],
    ['another post', { ...SHOWN, detachmentId: 'd2' }],
    ['another store', { ...SHOWN, storeId: 's2' }],
    ['no scope at all', undefined],
    ['a partial scope', { status: 'present' }],
    // #2947 R5-B1: a Day-Off then a new Start at the same post + store restores `present` on the SAME id with a new time_in; the open dialog showed the old shift
    ['a re-filed Start (another time in)', { ...SHOWN, timeIn: '2026-09-22T01:30:00+00:00' }],
    ['a late End (a time out now set)', { ...SHOWN, timeOut: '2026-09-22T12:00:00+00:00' }],
    ['no time in shown', { ...SHOWN, timeIn: undefined }],
    // #2974: Edit Cell saved other hours on the same cell (same scope and times) after the dialog opened
    ['another hours', { ...SHOWN, hours: 12 }],
    ['another revision (edited since)', { ...SHOWN, editedAt: '2026-09-22T05:00:00+00:00' }],
    ['no hours shown', { ...SHOWN, hours: undefined }],
    ['no revision shown', { ...SHOWN, editedAt: undefined }],
    // R1-B1: a DAR amendment changed the times and then restored them: hours / times / edit stamp are identical again, only updated_at moved
    ['a row rewritten and restored (updated_at advanced)', { ...SHOWN, rev: dtrRowRevision(UPDATED)! - 5000 }],
    ['no updated_at revision shown', { ...SHOWN, rev: undefined }],
    ['an updated_at revision that is a string', { ...SHOWN, rev: UPDATED }],
    ['a non-finite updated_at revision', { ...SHOWN, rev: Number.NaN }],
  ])('refuses a confirm whose displayed scope is not the cell now (%s), with no write', async (_n, shown) => {
    setup('open')
    const res = await confirmDtrEntry('e1', '/p', shown as never)
    expect(res.ok).toBeUndefined()
    expect(res.error).toMatch(CHANGED)
    expect(writes()).toHaveLength(0)
  })

  // R2-B1: the dialog showed updated_at .123456; a rewrite in the same millisecond (.123999) that left every shown field equal is another revision, so it is refused, never confirmed
  it('refuses a confirm when the row was rewritten within the same millisecond as the revision shown', async () => {
    fake = fakeSupabase({ tables: {
      dtr_entries: { select: { data: { detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: 8, hours_worked: 8, manually_edited_at: null, work_date: '2026-09-22', updated_at: '2026-09-22T00:00:00.123999+00:00', confirmed_at: null } } },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
    const res = await confirmDtrEntry('e1', '/p', SHOWN)
    expect(res.ok).toBeUndefined()
    expect(res.error).toMatch(CHANGED)
    expect(writes()).toHaveLength(0)
  })

  // #2947 R4-B3: two confirms read the same open cell; the loser must not overwrite confirmed_by / confirmed_at (the audit trigger only logs NULL -> value)
  it('only writes while the cell is still unconfirmed', async () => {
    setup('open')
    await confirmDtrEntry('e1', '/p', SHOWN)
    expect(writes()[0].filters).toContainEqual(['is', 'confirmed_at', null])
  })
  const row = (over: object) => ({ detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: 8, hours_worked: 8, manually_edited_at: null, work_date: '2026-09-22', updated_at: UPDATED, confirmed_at: null, ...over })
  function lostRace(reread: object) {
    fake = fakeSupabase({ tables: {
      dtr_entries: { select: [{ data: row({}) }, { data: row(reread) }], update: { data: [], error: null } },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
  }
  it('lost the race to a confirm of the same cell → ok (the winner stays the actor)', async () => {
    lostRace({ confirmed_at: '2026-09-22T01:00:00Z' })
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ ok: true })
  })
  it('lost the race to a confirm of the same cell that bumped updated_at → still ok (idempotent; updated_at is not compared on the re-read)', async () => {
    lostRace({ confirmed_at: '2026-09-22T01:00:00Z', updated_at: '2026-09-22T01:00:00.5+00:00' })
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ ok: true })
  })
  it('lost the race to a Day-Off that moved the cell → "changed, reload"', async () => {
    lostRace({ confirmed_at: '2026-09-22T01:00:00Z', status: 'day_off' })
    expect((await confirmDtrEntry('e1', '/p', SHOWN)).error).toMatch(CHANGED)
  })
  it('lost the race to an Edit Cell + confirm that changed the hours → "changed, reload"', async () => {
    lostRace({ confirmed_at: '2026-09-22T01:00:00Z', hours_rendered: 12, manually_edited_at: '2026-09-22T00:30:00+00:00' })
    expect((await confirmDtrEntry('e1', '/p', SHOWN)).error).toMatch(CHANGED)
  })
  it('the displayed hours fall back to hours_worked: a change there (hours_rendered still null) is "changed, reload", no write', async () => {
    fake = fakeSupabase({ tables: {
      dtr_entries: { select: { data: row({ hours_rendered: null, hours_worked: 10 }) }, update: { data: [{ id: 'e1' }], error: null } },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
    expect((await confirmDtrEntry('e1', '/p', SHOWN)).error).toMatch(CHANGED)
    expect(writes()).toHaveLength(0)
  })
  // R1-B3: a zero-hour row must not be confirmed by a wrong-typed hours that coerces to the same value ('' and false both Number() to 0)
  it.each([
    ['hours as an empty string', { ...SHOWN, hours: '' }],
    ['hours as false', { ...SHOWN, hours: false }],
    ['hours as a numeric string', { ...SHOWN, hours: '0' }],
  ])('a zero-hour cell refuses %s, with no write', async (_n, shown) => {
    fake = fakeSupabase({ tables: {
      dtr_entries: { select: { data: row({ hours_rendered: 0, hours_worked: 0 }) }, update: { data: [{ id: 'e1' }], error: null } },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: { data: null } },
    } })
    expect((await confirmDtrEntry('e1', '/p', shown as never)).error).toMatch(CHANGED)
    expect(writes()).toHaveLength(0)
  })
  it('no row matched and the cell is still unconfirmed → "changed, reload"', async () => {
    lostRace({})
    expect((await confirmDtrEntry('e1', '/p', SHOWN)).error).toMatch(CHANGED)
  })
})

describe('confirmDtrEntries (range) period lock', () => {
  const run = () => confirmDtrEntries(['d1'], '2026-09-16', '2026-09-30', '/p')
  it('closed → "closed" wording', async () => {
    setup('closed', true)
    const res = await run()
    expect(res).toEqual({ error: CLOSED, confirmed: 0 })
    expect(writes()).toHaveLength(0)
  })
  it.each(['periodError', 'detachmentError', 'detachmentMissing'] as const)(
    '%s → "couldn\'t check" wording, not "closed"',
    async (lock) => {
      setup(lock, true)
      expect(await run()).toEqual({ error: UNKNOWN, confirmed: 0 })
      expect(writes()).toHaveLength(0)
    },
  )
})

// #535: the supervisors' one-step confirm. The request only names rows and the revision shown; everything else is re-decided here.
describe('confirmCleanDtrEntries', () => {
  const PATH = '/dashboard/supervisors-portal/dmc'
  const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const candidate = (n: number, over: object = {}) => ({
    id: uid(n), guard_id: uid(100 + n), detachment_id: 'd1', store_id: 's1', work_date: '2026-09-22', status: 'present',
    time_in: '2026-09-22T00:00:00+00:00' as string | null, time_out: null, hours_rendered: 8, hours_worked: 8, is_extension: false, flag_type: null as string | null,
    source: 'soundoff', manually_edited_at: null as string | null, confirmed_at: null, updated_at: UPDATED, ...over,
  })
  type Row = ReturnType<typeof candidate>
  const darClear = () => ({ ownedByDet: new Map(), ownsFromByDet: new Map(), sessionsByDet: new Map(), resolutionsByKey: new Map(), error: null })
  type Sent = { p_entry_id: string; p_actor: string; p_expected: Record<string, unknown>; p_session: Record<string, unknown> | null }
  // The write is one database function per entry (confirm_clean_dtr_entry); its own checks are proven in scripts/sql-arms.
  function arrange(rows: Row[], over: { rpc?: (id: string) => object | undefined; period?: (date: string) => object } = {}) {
    fake = fakeSupabase({ tables: {
      dtr_entries: { select: { data: rows } },
      detachments: { select: { data: { id: 'd1', batch_id: 'b1' } } },
      payroll_periods: { select: (filters) => over.period?.(String(filters.find((f) => f[1] === 'start_date')![2])) ?? { data: null } },
    }, rpc: { confirm_clean_dtr_entry: (args) => over.rpc?.((args as Sent).p_entry_id) ?? { data: 'confirmed', error: null } } })
  }
  // The request as the grid sends it: the facts each cell showed (by default, the row as it is now).
  const shownOf = (r: Row) => ({
    id: r.id, detachmentId: r.detachment_id, storeId: r.store_id, status: r.status, timeIn: r.time_in, timeOut: r.time_out,
    hours: r.hours_rendered ?? r.hours_worked, editedAt: r.manually_edited_at, rev: dtrRowRevision(UPDATED),
  })
  const run = (rows: Row[]) => confirmCleanDtrEntries({ entries: rows.map(shownOf), path: PATH })
  const sent = () => fake.rpcCalls.filter((c) => c.fn === 'confirm_clean_dtr_entry').map((c) => c.args as Sent)
  const written = () => sent().map((a) => a.p_entry_id)

  beforeEach(() => {
    ownIds.current = []
    loadDarContext.mockReset()
    loadDarContext.mockResolvedValue(darClear())
  })

  // Failure: the button does nothing, or the database is not told what was read, so it cannot refuse a changed cell.
  it('confirms a clean row, sending the values it read', async () => {
    const rows = [candidate(1)]
    arrange(rows)
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 1, skipped: 0 } })
    expect(sent()).toEqual([{
      p_entry_id: uid(1), p_actor: 'sa-1', p_session: null,
      p_expected: { detachment_id: 'd1', store_id: 's1', status: 'present', time_in: '2026-09-22T00:00:00+00:00', time_out: null, hours_rendered: 8, hours_worked: 8, updated_at: UPDATED },
    }])
    expect(writes()).toHaveLength(0)
  })

  // Failure: another supervisor corrects the entry after the dialog opened (editDtrEntry leaves updated_at alone) and the press confirms the correction unseen.
  it('skips a hand correction made after the screen was read', async () => {
    const corrected = candidate(2, { status: 'day_off', hours_rendered: 0, hours_worked: 0, manually_edited_at: '2026-09-22T05:00:00+00:00' })
    arrange([candidate(1), corrected])
    expect(await run([candidate(1), candidate(2)])).toEqual({ ok: true, data: { confirmed: 1, skipped: 1 } })
    expect(written()).toEqual([uid(1)])
  })

  // Failure: a supervisor confirms hours they may not (another site, their own) or nobody has looked at.
  it.each<[string, Partial<Row>]>([
    ['a site outside the caller\'s scope', { detachment_id: 'd9' }],
    ['the caller\'s own record', { guard_id: uid(999) }],
    ['a flagged entry', { flag_type: 'undertime' }],
    ['a row changed since it was shown', { updated_at: '2026-09-22T00:00:01+00:00' }],
    ['a DAR cell with time on duty that is not counted', { source: 'dar', hours_worked: 8.05 }],
    ['today\'s entry', { work_date: '2026-09-25' }],
    ['an entry corrected or added by hand, shown as it is', { time_in: null, hours_worked: 8, manually_edited_at: '2026-09-22T05:00:00+00:00' }],
  ])('skips %s and confirms the rest', async (_name, over) => {
    ownIds.current = [uid(999)]
    const rows = [candidate(1), candidate(2, over)]
    arrange(rows)
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 1, skipped: 1 } })
    expect(written()).toEqual([uid(1)])
  })

  // Failure: one closed date blocks the whole press, or an unreadable lock is taken as open.
  it.each<[string, object, string]>([
    ['closed', { data: { status: 'closed' } }, CLOSED],
    ['unreadable', { data: null, error: { message: 'x' } }, UNKNOWN],
  ])('skips the rows of a %s date; with nothing left it says why and writes nothing', async (_name, locked, text) => {
    const rows = [candidate(1), candidate(2, { work_date: '2026-09-15' })]
    arrange(rows, { period: (date) => (date === '2026-09-15' ? locked : { data: null }) })
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 1, skipped: 1 } })
    expect(written()).toEqual([uid(1)])
    arrange([rows[1]], { period: () => locked })
    expect(await run([rows[1]])).toEqual({ error: text })
    expect(sent()).toHaveLength(0)
  })

  // Failure: a cell whose DAR and sound-off disagree gets confirmed without anyone choosing which hours are right.
  it('skips an open DAR disagreement', async () => {
    const rows = [candidate(1), candidate(2, { source: 'dar' })]
    loadDarContext.mockResolvedValue({
      ...darClear(),
      ownedByDet: new Map([['d1', new Set(['2026-09-22'])]]),
      sessionsByDet: new Map([['d1', [{ guardId: uid(102), workDate: '2026-09-22', detachmentId: 'd1', darClaims: 2 }]]]),
    })
    arrange(rows)
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 1, skipped: 1 } })
    expect(written()).toEqual([uid(1)])
  })

  // Failure: a failed comparison read is taken as "no disagreement".
  it('writes nothing when the DAR comparison could not be read', async () => {
    loadDarContext.mockResolvedValue({ ...darClear(), error: 'x' })
    const rows = [candidate(1)]
    arrange(rows)
    expect(await run(rows)).toEqual({ error: "Couldn't check the DAR comparison — try again." })
    expect(sent()).toHaveLength(0)
  })

  // Failure: an entry the database would not confirm (moved, flagged, or its period closed in the meantime) is reported as confirmed.
  it.each(['changed', 'closed'])('counts an entry the database answers "%s" for as skipped', async (answer) => {
    const rows = [candidate(1), candidate(2)]
    arrange(rows, { rpc: (id) => (id === uid(2) ? { data: answer, error: null } : undefined) })
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 1, skipped: 1 } })
  })

  // Failure: a refused or failed write reads as a success.
  it('says a save failed, and how many landed first', async () => {
    const rows = [candidate(1), candidate(2)]
    arrange(rows, { rpc: (id) => (id === uid(2) ? { data: null, error: { code: '42501', message: 'dtr_own_record_refused' } } : undefined) })
    const res = await run(rows)
    expect(res).toEqual({ error: expect.stringMatching(/^Confirmed 1, then a save failed\. /) })
  })

  // Failure: the database is given another sound-off than the one compared (or none), so a sound-off restored in between is not seen.
  it('sends the sound-off session each cell was compared with', async () => {
    const rows = [candidate(1, { source: 'dar' }), candidate(2, { source: 'dar' })]
    loadDarContext.mockResolvedValue({
      ...darClear(),
      ownedByDet: new Map([['d1', new Set(['2026-09-22'])]]),
      sessionsByDet: new Map([['d1', [{ guardId: uid(101), workDate: '2026-09-22', detachmentId: 'd1', startAt: '2026-09-22T00:00:00+00:00', endAt: null, hours: 8, isDayOff: false, darClaims: 1 }]]]),
    })
    arrange(rows)
    expect(await run(rows)).toEqual({ ok: true, data: { confirmed: 2, skipped: 0 } })
    expect(Object.fromEntries(sent().map((c) => [c.p_entry_id, c.p_session]))).toEqual({
      [uid(1)]: { start_at: '2026-09-22T00:00:00+00:00', end_at: null, is_day_off: false, hours: 8 },
      [uid(2)]: null,
    })
  })
})
