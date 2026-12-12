// The hand-edited DTR writes (edit, add, delete, confirm, unconfirm, bulk confirm) and the absence of a second flag recompute after them.
// A deadlock (40P01) rolls the one request back whole, so each write repeats just that request; a deadlock that outlives
// every try shows the fixed busy copy (never "deadlock detected"); the flags are refreshed by the AFTER trigger in the write's own
// transaction (edit, add and delete alike), so no write makes a second recompute call or carries a stale-flags warning.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase, type Result } from '@/lib/soundoff/__tests__/fake-supabase'
import { dtrRowRevision } from '@/lib/dmc/build-day-cell'
import { DEADLOCK_BUSY_TEXT } from '@/lib/dar/db-error'

type Fake = ReturnType<typeof fakeSupabase>
let fake: Fake
let isAdminFlag = false
const getSaActionableDetachmentIds = vi.hoisted(() => vi.fn())
const audit = vi.hoisted(() => vi.fn())
const revalidate = vi.hoisted(() => vi.fn())

vi.mock('next/cache', () => ({ revalidatePath: revalidate }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: audit,
  AUDIT_ACTIONS: { dtr: { entry: { confirm: 'c', unconfirm: 'u', edit: 'e', create: 'n', delete: 'd' }, bulk: {} } },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fake.client, hasAdminClient: () => true }))
vi.mock('@/lib/dmc/dar-site-guard', () => ({
  darOwnedRefusal: async () => null,
  darOwnedText: () => 'dar-owned',
  isDarOwnedError: () => false,
}))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr-scope')>()),
  requireSAScope: async () => ({ error: null, supabase: fake.client, user: { id: 'sa-1' }, isAdmin: isAdminFlag }),
  getSaActionableDetachmentIds,
  periodLockState: async () => ({ kind: 'open' }),
  periodLockStateInRange: async () => ({ kind: 'open' }),
  periodLockMessage: () => null,
}))

import {
  editDtrEntry, createDtrEntry, deleteDtrEntry, confirmDtrEntry, unconfirmDtrEntry, confirmDtrEntries, unconfirmDtrEntries,
} from '../dtr-actions'

const OWN = 'det-own'
const DATE = '2026-11-10'
const DEAD: Result = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
const OK: Result = { data: [{ id: 'e1', detachment_id: OWN, work_date: DATE }], error: null }

/** An rpc script that answers each call in turn (the last answer repeats), recording how often it ran. */
function recomputeScript(answers: Result[]) {
  let n = 0
  return { fn: () => answers[Math.min(n++, answers.length - 1)], get calls() { return n } }
}

function setup(tables: Record<string, Parameters<typeof fakeSupabase>[0]['tables'][string]>, recompute: Result[] = [{ data: null, error: null }]) {
  const rc = recomputeScript(recompute)
  fake = fakeSupabase({
    tables: { dtr_entries: { select: { data: { id: 'e1', detachment_id: OWN, work_date: DATE } }, ...tables.dtr_entries } },
    rpc: { recompute_dtr_flags: rc.fn },
  })
  return rc
}
const updates = () => fake.calls.filter((c) => c.table === 'dtr_entries' && c.op === 'update')

const EDIT = { entryId: 'e1', hoursRendered: 8, status: 'present' as const, reasonCode: 'no_soundoff_submitted' as never, reasonDetail: null, shift: 'DS' as const }
// canonical (lowercase) uuids: createDtrEntry refuses anything else; the letters matter for the uppercase-spelling case below
const G_OWN = 'abcdef01-0000-4000-8000-00000000000a'
const G_OTHER = 'abcdef01-0000-4000-8000-00000000000b'
const G_ALIAS = 'abcdef01-0000-4000-8000-00000000000c'
const CREATE = { guardId: G_OTHER, detachmentId: OWN, workDate: DATE, hoursRendered: 8, shift: 'DS' as const }

beforeEach(() => {
  isAdminFlag = false
  audit.mockReset(); audit.mockResolvedValue(undefined)
  revalidate.mockReset()
  getSaActionableDetachmentIds.mockReset()
  getSaActionableDetachmentIds.mockResolvedValue([OWN])
  vi.spyOn(Math, 'random').mockReturnValue(0) // the shortest backoff
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

describe('a deadlock on the one write request', () => {
  // FAILS IF a hand edit that lost a deadlock is shown "deadlock detected" although repeating the rolled-back request succeeds (main: no retry).
  it('edit: first try 40P01, second succeeds -> saved, audited once (the trigger refreshes the flags)', async () => {
    const rc = setup({ dtr_entries: { update: [DEAD, OK] } })
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ ok: true })
    expect(updates()).toHaveLength(2)
    expect(rc.calls).toBe(0)
    expect(audit).toHaveBeenCalledTimes(1)
  })

  // FAILS IF a retried hand edit overwrites a correction another user committed while the first try waited (the update matched on id + site only).
  it('edit: every try (the repeat too) is pinned to the revision that was read, so a newer correction matches nothing', async () => {
    const row = {
      id: 'e1', detachment_id: OWN, work_date: DATE, status: 'present', hours_rendered: 8, hours_worked: 8, time_in: null, time_out: null,
      manually_edited_at: '2026-11-10T01:00:00+00:00', confirmed_at: '2026-11-10T02:00:00+00:00',
    }
    setup({ dtr_entries: { select: { data: row }, update: [DEAD, { data: [], error: null }] } })
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ error: expect.stringContaining('changed while you were editing') })
    expect(updates()).toHaveLength(2)
    for (const u of updates()) {
      expect(u.filters).toEqual(expect.arrayContaining([
        ['eq', 'id', 'e1'], ['eq', 'detachment_id', OWN], ['eq', 'status', 'present'], ['eq', 'hours_rendered', 8], ['eq', 'hours_worked', 8],
        ['is', 'time_in', null], ['is', 'time_out', null],
        ['eq', 'manually_edited_at', '2026-11-10T01:00:00+00:00'], ['eq', 'confirmed_at', '2026-11-10T02:00:00+00:00'],
      ]))
    }
    expect(audit).not.toHaveBeenCalled()
  })

  // FAILS IF the user is shown the raw database text when every try lost (main: error.message verbatim).
  it('edit: every try 40P01 -> the fixed busy copy, nothing recomputed or audited', async () => {
    const rc = setup({ dtr_entries: { update: [DEAD] } })
    const res = await editDtrEntry(EDIT, '/p')
    expect(res).toEqual({ error: DEADLOCK_BUSY_TEXT })
    expect(JSON.stringify(res)).not.toMatch(/deadlock detected/i)
    expect(updates()).toHaveLength(3)
    expect(rc.calls).toBe(0)
    expect(audit).not.toHaveBeenCalled()
  })

  // FAILS IF a hand-added entry that lost a deadlock errors out (main: no retry).
  it('create: first try 40P01, second succeeds -> saved', async () => {
    const rc = setup({ dtr_entries: { insert: [DEAD, { data: null, error: null }] } })
    expect(await createDtrEntry(CREATE, '/p')).toEqual({ ok: true })
    expect(fake.calls.filter((c) => c.op === 'insert')).toHaveLength(2)
    expect(rc.calls).toBe(0)
  })

  it('create: every try 40P01 -> the fixed busy copy', async () => {
    setup({ dtr_entries: { insert: [DEAD] } })
    expect(await createDtrEntry(CREATE, '/p')).toEqual({ error: DEADLOCK_BUSY_TEXT })
  })

  // FAILS IF the DELETE request itself is not repeated, or the repeat is not pinned to the site and date that passed the checks.
  it('delete: first try 40P01, second deletes -> no recompute call, pinned to id + site + date + the revision read', async () => {
    const row = {
      detachment_id: OWN, work_date: DATE, status: 'present', hours_rendered: 8, hours_worked: 8, time_in: null, time_out: null,
      manually_edited_at: null, confirmed_at: null,
    }
    const rc = setup({ dtr_entries: { select: { data: row }, delete: [DEAD, OK] } })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ ok: true })
    const dels = fake.calls.filter((c) => c.op === 'delete')
    expect(dels).toHaveLength(2)
    for (const d of dels) {
      expect(d.filters).toEqual(expect.arrayContaining([
        ['eq', 'id', 'e1'], ['eq', 'work_date', DATE], ['eq', 'detachment_id', OWN],
        ['eq', 'status', 'present'], ['eq', 'hours_rendered', 8], ['is', 'manually_edited_at', null], ['is', 'confirmed_at', null],
      ]))
    }
    expect(rc.calls).toBe(0)
  })

  // FAILS IF a delete that removed NO row (a denied row RLS hides, or a cell moved meanwhile) is reported as deleted (main: no read-back).
  it('delete: 0 rows removed -> an error, no recompute, no audit', async () => {
    const rc = setup({ dtr_entries: { delete: { data: [], error: null } } })
    const res = await deleteDtrEntry('e1', '/p')
    expect(res).toEqual({ error: expect.stringContaining('changed while you were deleting') })
    expect(rc.calls).toBe(0)
  })

  it('unconfirm: first try 40P01, second succeeds, both pinned to the confirmation that was read', async () => {
    setup({ dtr_entries: { select: { data: { detachment_id: OWN, work_date: DATE, confirmed_at: '2026-11-10T02:00:00+00:00' } }, update: [DEAD, OK] } })
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ ok: true })
    expect(updates()).toHaveLength(2)
    for (const u of updates()) expect(u.filters).toEqual(expect.arrayContaining([['eq', 'id', 'e1'], ['eq', 'confirmed_at', '2026-11-10T02:00:00+00:00']]))
    expect(audit).toHaveBeenCalledTimes(1)
  })

  // FAILS IF an unconfirm that matched no row (the entry was deleted, RLS hides it, or a newer confirmation replaced the one read) is reported and audited as done.
  it('unconfirm: 0 rows changed -> the changed-record error, no audit, no revalidate', async () => {
    setup({ dtr_entries: { select: { data: { detachment_id: OWN, work_date: DATE, confirmed_at: '2026-11-10T02:00:00+00:00' } }, update: { data: [], error: null } } })
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ error: expect.stringContaining('changed after you opened it') })
    expect(audit).not.toHaveBeenCalled()
    expect(revalidate).not.toHaveBeenCalled()
  })

  // FAILS IF a second unconfirm of an entry that is already unconfirmed writes again and audits a transition that never happened (an UPDATE that assigns the stored values still returns the row).
  it('unconfirm: already unconfirmed -> ok with no write, no audit', async () => {
    setup({ dtr_entries: { select: { data: { detachment_id: OWN, work_date: DATE, confirmed_at: null } }, update: OK } })
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ ok: true })
    expect(updates()).toHaveLength(0)
    expect(audit).not.toHaveBeenCalled()
  })

  it('confirm: first try 40P01, second succeeds, audited once', async () => {
    const row = {
      detachment_id: OWN, store_id: null, status: 'present', time_in: null, time_out: null, hours_rendered: 8, hours_worked: 8,
      manually_edited_at: null, updated_at: '2026-11-10T01:00:00.123456+00:00', work_date: DATE, confirmed_at: null,
    }
    setup({ dtr_entries: { select: { data: row }, update: [DEAD, OK] } })
    const shown = { detachmentId: OWN, storeId: null, status: 'present', timeIn: null, timeOut: null, hours: 8, editedAt: null, rev: dtrRowRevision(row.updated_at) }
    expect(await confirmDtrEntry('e1', '/p', shown)).toEqual({ ok: true })
    expect(updates()).toHaveLength(2)
    expect(audit).toHaveBeenCalledTimes(1)
  })

  // FAILS IF a bulk confirm repeats the WHOLE run (double count) or drops the chunks already committed when a later chunk loses a deadlock.
  it('bulk confirm: only the failed chunk is repeated and the count of the committed chunks is kept', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    const ids = Array.from({ length: 51 }, (_, i) => `det-${i}`) // 2 chunks (50 + 1)
    const fifty: Result = { data: Array.from({ length: 50 }, (_, i) => ({ id: `r${i}` })), error: null }
    setup({ dtr_entries: { update: [fifty, DEAD, { data: [{ id: 'z' }], error: null }] } })
    expect(await confirmDtrEntries(ids, DATE, DATE, '/p')).toEqual({ confirmed: 51 })
    expect(updates()).toHaveLength(3)
  })

  it('bulk confirm: a chunk that loses every try -> busy copy, and the count already committed is returned and audited', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    const ids = Array.from({ length: 51 }, (_, i) => `det-${i}`)
    const fifty: Result = { data: Array.from({ length: 50 }, (_, i) => ({ id: `r${i}` })), error: null }
    setup({ dtr_entries: { update: [fifty, DEAD] } })
    const res = await confirmDtrEntries(ids, DATE, DATE, '/p')
    expect(res).toEqual({ error: DEADLOCK_BUSY_TEXT, confirmed: 50 })
    expect(audit).toHaveBeenCalledTimes(1)
  })
})

describe('the flag recompute', () => {
  const DEAD_RC = [DEAD]
  // FAILS IF a hand edit or add tells the user the flags are stale (or re-runs the recompute) although the AFTER trigger refreshed them in the write's own
  // transaction: a failing second RPC must not turn a complete save into a false "not refreshed" warning.
  it('edit and create: no second recompute, plain success even when the recompute RPC would fail', async () => {
    const rc = setup({ dtr_entries: { update: [OK], insert: { data: null, error: null } } }, DEAD_RC)
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ ok: true })
    expect(await createDtrEntry(CREATE, '/p')).toEqual({ ok: true })
    expect(rc.calls).toBe(0)
    expect(audit).toHaveBeenCalledTimes(1)
    expect(revalidate).toHaveBeenCalledWith('/p')
  })

  // FAILS IF a hand delete calls recompute_dtr_flags again (the AFTER DELETE trigger already refreshed or queued the day) and so shows a false
  // "flags not refreshed" warning when that extra RPC fails.
  it('delete: no second recompute and plain success, even when the recompute RPC would fail', async () => {
    const rc = setup({ dtr_entries: { delete: OK } }, DEAD_RC)
    const res = await deleteDtrEntry('e1', '/p')
    expect(res).toEqual({ ok: true })
    expect(rc.calls).toBe(0)
    expect(revalidate).toHaveBeenCalledWith('/p')
  })
})

// B7: the baseline for lib/dtr-actions.ts counts raw-message sites, so the helper itself must redact.
describe('a write error that is not a deadlock', () => {
  // FAILS IF a constraint message (an invalid guard foreign key) reaches the screen verbatim (the helper returned e.message).
  it('create: a 23503 shows the fixed fallback, not the database text; a business rule (P0001) keeps its sentence', async () => {
    setup({ dtr_entries: { insert: { data: null, error: { code: '23503', message: 'insert or update on table "dtr_entries" violates foreign key constraint "dtr_entries_guard_id_fkey"' } } } })
    const res = await createDtrEntry(CREATE, '/p')
    expect(res).toEqual({ error: 'Could not save. Please try again.' })
    expect(JSON.stringify(res)).not.toMatch(/foreign key|dtr_entries/)
    setup({ dtr_entries: { insert: { data: null, error: { code: 'P0001', message: 'Payroll period is closed for this date.' } } } })
    expect(await createDtrEntry(CREATE, '/p')).toEqual({ error: 'Payroll period is closed for this date.' })
  })
})

// EW #3259: a non-admin may not add, edit, confirm or unconfirm a cell on an employee record they own (user_id or alias). The app refuses before any write.
describe('own time record (#3259)', () => {
  const REFUSED = "You can't add, change or confirm hours on your own time record. Ask a colleague or an admin to do it."
  const LOOKUP = "Couldn't check whether this is your own time record. Please try again."
  const UPDATED = '2026-11-10T00:00:00.123456+00:00'
  const cell = (guardId: string) => ({
    id: 'e1', guard_id: guardId, detachment_id: OWN, store_id: null, status: 'present', time_in: null, time_out: null, hours_rendered: 8, hours_worked: 8,
    manually_edited_at: null, updated_at: UPDATED, work_date: DATE, confirmed_at: null,
  })
  const SHOWN = { detachmentId: OWN, storeId: null, status: 'present', timeIn: null, timeOut: null, hours: 8, editedAt: null, rev: dtrRowRevision(UPDATED) }
  /** The caller owns employee `g-own` (employees lookup), the cell under test belongs to `cellGuard`. */
  function setupOwn(cellGuard: string, employees: Result = { data: [{ id: G_OWN }], error: null }, write: Result = OK) {
    fake = fakeSupabase({ tables: { dtr_entries: { select: { data: cell(cellGuard) }, update: write, insert: { data: null, error: null } }, employees: { select: employees } } })
  }
  const writes = () => fake.calls.filter((c) => c.table === 'dtr_entries' && (c.op === 'update' || c.op === 'insert'))

  // FAILS IF a signed-in SA adds hours to their own time record through createDtrEntry (the guard check is missing or runs after the insert).
  it('create on an own guard id is refused with no insert; the same SA can add for another guard', async () => {
    setupOwn(G_OTHER)
    expect(await createDtrEntry({ ...CREATE, guardId: G_OWN }, '/p')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
    expect(await createDtrEntry({ ...CREATE, guardId: G_OTHER }, '/p')).toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
  })

  // FAILS IF an SA edits the hours on their own cell (editDtrEntry reads no guard_id, or checks it after the update).
  it('edit of an own cell is refused with no update; another guard\'s cell is edited', async () => {
    setupOwn(G_OWN)
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
    setupOwn(G_OTHER)
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
  })

  // FAILS IF an SA adds hours to their own record by spelling the guard id differently: Postgres reads the uppercase uuid as the same employee, a string compare on the own set does not.
  it('create refuses an uppercase spelling of an own guard id, and a non-uuid, with no insert', async () => {
    setupOwn(G_OTHER)
    expect(await createDtrEntry({ ...CREATE, guardId: G_OWN.toUpperCase() }, '/p')).toEqual({ error: REFUSED })
    expect(await createDtrEntry({ ...CREATE, guardId: 'not-a-uuid' }, '/p')).toEqual({ error: "That guard record isn't valid. Reload the page and try again." })
    expect(writes()).toHaveLength(0)
  })

  // FAILS IF an SA deletes their own cell (dropping a colleague's hand-correction stamp so the self-filed source can re-derive it), or the delete rule blocks every delete.
  it('delete of an own cell is refused with no delete; another guard\'s cell is deleted; the database refusal shows the same sentence', async () => {
    const deletes = () => fake.calls.filter((c) => c.table === 'dtr_entries' && c.op === 'delete')
    setupOwn(G_OWN)
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ error: REFUSED })
    expect(deletes()).toHaveLength(0)
    fake = fakeSupabase({ tables: { dtr_entries: { select: { data: cell(G_OTHER) }, delete: OK }, employees: { select: { data: [{ id: G_OWN }], error: null } } } })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ ok: true })
    expect(deletes()).toHaveLength(1)
    fake = fakeSupabase({ tables: { dtr_entries: { select: { data: cell(G_OTHER) }, delete: { data: null, error: { code: '42501', message: 'dtr_own_record_refused' } } }, employees: { select: { data: [], error: null } } } })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ error: REFUSED })
  })

  // FAILS IF an SA confirms or unconfirms their own cell (the confirmer approving their own hours).
  it('confirm and unconfirm of an own cell are refused with no update', async () => {
    setupOwn(G_OWN)
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ error: REFUSED })
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
  })

  // FAILS IF the admin tier is blocked on an own record (the exemption is lost) or pays an employees lookup it does not need.
  it('the admin tier edits an own-employee cell and never looks the employees up', async () => {
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    setupOwn(G_OWN)
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ ok: true })
    expect(fake.calls.filter((c) => c.table === 'employees')).toHaveLength(0)
  })

  // FAILS IF an unreadable own-employee lookup is treated as "owns nothing" and the write goes through.
  it('an own-lookup failure fails closed on every single-cell writer', async () => {
    setupOwn(G_OTHER, { data: null, error: { message: 'x' } })
    expect(await createDtrEntry(CREATE, '/p')).toEqual({ error: LOOKUP })
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ error: LOOKUP })
    expect(await confirmDtrEntry('e1', '/p', SHOWN)).toEqual({ error: LOOKUP })
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ error: LOOKUP })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ error: LOOKUP })
    expect(writes()).toHaveLength(0)
  })

  // FAILS IF an account linked between the app check and the write shows the database sentence (or the generic save error) instead of the refusal.
  it('the database refusal (dtr_own_record_refused) shows the same sentence', async () => {
    setupOwn(G_OTHER, { data: [], error: null }, { data: null, error: { code: '42501', message: 'dtr_own_record_refused' } })
    expect(await editDtrEntry(EDIT, '/p')).toEqual({ error: REFUSED })
  })

  // FAILS IF a non-admin's bulk confirm includes their own cells (the database would then fail the whole chunk), or an admin's is narrowed.
  it('bulk confirm / unconfirm exclude the caller\'s own guard ids for a non-admin, and not for an admin', async () => {
    setupOwn(G_OTHER, { data: [{ id: G_OWN }, { id: G_ALIAS }], error: null })
    await confirmDtrEntries([OWN], DATE, DATE, '/p')
    await unconfirmDtrEntries([OWN], DATE, DATE, '/p')
    expect(updates()).toHaveLength(2)
    for (const u of updates()) expect(u.filters).toContainEqual(['not', 'guard_id', 'in', `(${G_OWN},${G_ALIAS})`])
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    setupOwn(G_OTHER, { data: [{ id: G_OWN }], error: null })
    await confirmDtrEntries([OWN], DATE, DATE, '/p')
    expect(updates()).toHaveLength(1)
    expect(updates()[0].filters.some((f) => f[1] === 'guard_id')).toBe(false)
  })

  // FAILS IF a non-admin who owns no employee record gets an empty `not in ()` filter (a PostgREST syntax error that fails the bulk confirm).
  it('bulk confirm adds no exclusion when the caller owns no employee record', async () => {
    setupOwn(G_OTHER, { data: [], error: null })
    await confirmDtrEntries([OWN], DATE, DATE, '/p')
    expect(updates()[0].filters.some((f) => f[1] === 'guard_id')).toBe(false)
  })

  // FAILS IF a non-admin's bulk confirm / unconfirm reports a plain success while their own cells were silently left out (the count and the message are missing),
  // or an admin / a caller with nothing left out gets a message, or a failed count turns a done confirm into an error.
  it('bulk confirm / unconfirm say how many own cells were left out, only for a non-admin with some', async () => {
    const withCount = (count: number | null, error: unknown = null) => {
      fake = fakeSupabase({ tables: { dtr_entries: { select: { data: null, count, error } as Result, update: OK }, employees: { select: { data: [{ id: G_OWN }], error: null } } } })
    }
    const counts = () => fake.calls.filter((c) => c.table === 'dtr_entries' && c.op === 'select')
    withCount(3)
    expect(await confirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ confirmed: 1, message: '3 of your own cells were left out. Ask a colleague or an admin to confirm them.' })
    expect(counts()[0].filters).toEqual(expect.arrayContaining([['in', 'detachment_id', [OWN]], ['in', 'guard_id', [G_OWN]], ['is', 'confirmed_at', null]]))
    withCount(1)
    expect(await unconfirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ unconfirmed: 1, message: '1 of your own cell was left out. Ask a colleague or an admin to unconfirm it.' })
    expect(counts()[0].filters).toContainEqual(['not', 'confirmed_at', 'is', null])
    withCount(0)
    expect(await confirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ confirmed: 1 })
    withCount(null, { message: 'x' })
    expect(await confirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ confirmed: 1 })
    isAdminFlag = true
    getSaActionableDetachmentIds.mockResolvedValue(null)
    withCount(3)
    expect(await confirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ confirmed: 1 })
    expect(counts()).toHaveLength(0)
  })

  // FAILS IF a failed own-lookup lets a bulk write run (it must write nothing and say try again).
  it('bulk confirm fails closed on an own-lookup failure', async () => {
    setupOwn(G_OTHER, { data: null, error: { message: 'x' } })
    expect(await confirmDtrEntries([OWN], DATE, DATE, '/p')).toEqual({ error: LOOKUP, confirmed: 0 })
    expect(updates()).toHaveLength(0)
  })
})
