// Batch C (own-site sound-off edit / void): the rights every sound-off write entry point enforces, end to end through the
// real actions + edit-lock + staff-write-access with an in-memory sound-off table.
//   • a covering supervisor EDITS inside the window (anchored date) and never deletes;
//   • an SA edits / deletes at their own sites (own ∪ head), not at another site, and not when the anchoring Start or a
//     re-anchored neighbour sits at a site that is not theirs;
//   • a row staff FILED for a guard stops being theirs when they leave the site (and lose the roles): every path refuses;
//   • one fixed refusal for "not found" and "no right"; History delete by an own-site SA keeps the period lock on the
//     anchored cell AND on a neighbour cell; updateGuardSoundoff admits admin / own report only and errors on a zero-row write.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Filter } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake
let adminFake: Fake

const requireSAScope = vi.hoisted(() => vi.fn())
const getOwnSiteDetachmentIds = vi.hoisted(() => vi.fn())
const periodLockState = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const gate = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate, rateLimitError: () => ({ error: 'rate limited' }) }))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'edit', day_off_blocked: 'b', delete: 'd', soft_delete: 'soft_delete' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState,
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['schedule_change', 'forgot', 'incorrect_soundoff_data', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds,
}))

import {
  editGuardSoundoffWithReason, deleteGuardSoundoffSilent, deleteGuardSoundoff, updateGuardSoundoff,
} from '../actions'

const A = 'det-a' // the caller's own site
const B = 'det-b' // a covered site
const X = 'det-x' // a site that is nothing to do with the caller
const REFUSED = "You can't change this sound-off."
const OTHER_SITE = "This sound-off can't be deleted from here: removing it would also change this guard's records at another site. Ask an admin to delete it."
const LIST = '/dashboard/reports/guard/soundoff'

type Row = {
  id: string; guard_id: string; type: 'start' | 'end'; detachment_id: string | null
  submitted_at: string; submitted_by: string; filed_on_behalf: boolean; deleted_at: null
}
const row = (id: string, type: 'start' | 'end', detachment_id: string, submitted_at: string, over: Partial<Row> = {}): Row => ({
  id, guard_id: 'g1', type, detachment_id, submitted_at, submitted_by: 'guard-user', filed_on_behalf: false, deleted_at: null, ...over,
})
// PHT = UTC+8. A day shift 12:00 PHT is 04:00Z.
const START_B = row('st-b', 'start', B, '2026-09-22T04:00:00Z')
const START_A = row('st-a', 'start', A, '2026-09-22T04:00:00Z')

let rows: Row[] = []
const iso = (v: unknown) => Date.parse(String(v))
// Interprets the filter chain the actions use: by id; the window; the latest earlier Start / End; the closing-End probe.
const soundoffTable = (filters: Filter[]) => {
  let out = rows.filter((r) => r.deleted_at === null)
  for (const [fn, col, val] of filters) {
    const c = col as keyof Row
    if (fn === 'eq') out = out.filter((r) => r[c] === val)
    else if (fn === 'in') out = out.filter((r) => (val as unknown[]).includes(r[c]))
    else if (fn === 'gt') out = out.filter((r) => iso(r[c]) > iso(val))
    else if (fn === 'gte') out = out.filter((r) => iso(r[c]) >= iso(val))
    else if (fn === 'lt') out = out.filter((r) => iso(r[c]) < iso(val))
    else if (fn === 'lte') out = out.filter((r) => iso(r[c]) <= iso(val))
  }
  if (filters.some((f) => f[0] === 'eq' && f[1] === 'id')) return { data: out[0] ?? null, error: null }
  out = [...out].sort((a, b) => iso(a.submitted_at) - iso(b.submitted_at))
  if (filters.some((f) => f[0] === 'lt') && !filters.some((f) => f[0] === 'gt' || f[0] === 'gte')) out = out.reverse().slice(0, 1)
  return { data: out, error: null }
}

// viewer_covers answers from the caller's coverage windows [detachment, from, until].
let windows: Array<[string, string, string]> = []

type Caller = { id: string; roles: string[]; own: string[]; active?: boolean }
function act(caller: Caller) {
  const { id, roles, own } = caller
  session = fakeSupabase({
    user: { id },
    tables: { profiles: { select: { data: { roles, status: caller.active === false ? 'inactive' : 'active' } } } },
    rpc: {
      viewer_covers: (args) => {
        const a = args as { p_detachment_id: string; p_date: string }
        return { data: windows.some(([d, f, u]) => d === a.p_detachment_id && f <= a.p_date && a.p_date <= u), error: null }
      },
    },
  })
  adminFake = fakeSupabase({ tables: {
    guard_soundoffs: { select: soundoffTable, update: { data: [{ id: 'x' }], error: null } },
    dtr_entries: { select: { data: [], error: null }, update: { data: null, error: null } },
  } })
  getOwnSiteDetachmentIds.mockResolvedValue(own)
  requireSAScope.mockResolvedValue({
    error: null, supabase: session.client, user: { id }, isAdmin: roles.includes('admin'), roles,
  })
}

const SUPERVISOR: Caller = { id: 'sup-1', roles: ['sa', 'supervisor'], own: [A] }
const SA: Caller = { id: 'sa-1', roles: ['sa'], own: [A] }

const edit = (id: string) => editLoaded({
  soundoffId: id, hoursRendered: 8, shift: 'DS', reasonCode: 'incorrect_soundoff_data', reasonDetail: null,
}, '/p')
const writes = () => adminFake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')
const closedCells = (...cells: string[]) =>
  periodLockState.mockImplementation(async (_c: unknown, det: string, date: string) => (cells.includes(`${det}|${date}`) ? 'closed' : 'open'))
const redirectOf = async (p: Promise<unknown>) => String(((await p.catch((e) => e)) as { digest?: string }).digest)

beforeEach(() => {
  rows = []
  windows = []
  requireSAScope.mockReset()
  getOwnSiteDetachmentIds.mockReset()
  periodLockState.mockReset()
  periodLockState.mockResolvedValue('open')
  requireSectionEdit.mockReset()
  requireSectionEdit.mockResolvedValue({ ok: true })
  gate.mockReset()
  gate.mockResolvedValue({ allowed: true })
})

describe('covering supervisor — EDIT only, anchored date inside the window', () => {
  it('edits a row at the covered site inside the window (the session asks viewer_covers with the anchored date)', async () => {
    rows = [START_B]; windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(await edit('st-b')).toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
    expect(session.rpcCalls).toContainEqual({ fn: 'viewer_covers', args: { p_detachment_id: B, p_date: '2026-09-22' } })
  })

  it('refuses the day after the window, writing nothing', async () => {
    rows = [START_B]; windows = [[B, '2026-09-18', '2026-09-21']]
    act(SUPERVISOR)
    expect(await edit('st-b')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
  })

  it('an End filed the morning after the last cover day, anchored to an in-window Start, is editable', async () => {
    const start = row('st-n', 'start', B, '2026-09-24T10:00:00Z') // 18:00 PHT 09-24
    const end = row('en-n', 'end', B, '2026-09-24T22:00:00Z') //   06:00 PHT 09-25
    rows = [start, end]; windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(await edit('en-n')).toEqual({ ok: true })
  })

  it('an End anchored to a Start at ANOTHER site is refused even when the End\'s own site and date are covered (R3-1)', async () => {
    rows = [row('st-x', 'start', X, '2026-09-22T04:00:00Z'), row('en-b', 'end', B, '2026-09-22T12:00:00Z')]
    windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(await edit('en-b')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
  })

  it('an orphan End: in window -> editable, out of window -> refused (R3-8)', async () => {
    rows = [row('en-o', 'end', B, '2026-09-22T12:00:00Z')]
    windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(await edit('en-o')).toEqual({ ok: true })
    windows = [[B, '2026-09-01', '2026-09-10']]
    act(SUPERVISOR)
    expect(await edit('en-o')).toEqual({ error: REFUSED })
  })

  it('a coverer who is not a supervisor, and an anchor read failure, are refused', async () => {
    rows = [START_B]; windows = [[B, '2026-09-20', '2026-09-24']]
    act(SA)
    expect(await edit('st-b')).toEqual({ error: REFUSED })
    act(SUPERVISOR)
    // every sound-off read except the target by id fails: the End's anchor cannot be resolved
    rows = [row('en-f', 'end', B, '2026-09-22T12:00:00Z')]
    adminFake = fakeSupabase({ tables: { guard_soundoffs: {
      select: (f) => (f.some((x) => x[0] === 'eq' && x[1] === 'id') ? { data: rows[0], error: null } : { data: null, error: { message: 'down' } }),
      update: { data: [{ id: 'x' }], error: null },
    } } })
    expect(await edit('en-f')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
  })

  it('NEVER deletes: deleteGuardSoundoffSilent and the History delete both refuse a covering supervisor, in window', async () => {
    rows = [START_B]; windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(await deleteGuardSoundoffSilent('st-b', '/p')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
    await expect(deleteGuardSoundoff('st-b')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)
  })
})

describe('own site — edit and delete', () => {
  it('an SA at the row\'s own site (not the reporter) edits and silently deletes', async () => {
    rows = [START_A]
    act(SA)
    expect(await edit('st-a')).toEqual({ ok: true })
    expect(await deleteGuardSoundoffSilent('st-a', '/p')).toEqual({ ok: true })
  })

  it('another site\'s SA is refused on every staff path, writing nothing', async () => {
    rows = [row('st-x', 'start', X, '2026-09-22T04:00:00Z')]
    act(SA)
    expect(await edit('st-x')).toEqual({ error: REFUSED })
    expect(await deleteGuardSoundoffSilent('st-x', '/p')).toEqual({ error: REFUSED })
    await expect(deleteGuardSoundoff('st-x')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)
  })

  it('an End at an own site anchored to a Start at a site that is not theirs: refused (R3-1)', async () => {
    rows = [row('st-x', 'start', X, '2026-09-22T04:00:00Z'), row('en-a', 'end', A, '2026-09-22T12:00:00Z')]
    act(SA)
    expect(await edit('en-a')).toEqual({ error: REFUSED })
    expect(await deleteGuardSoundoffSilent('en-a', '/p')).toEqual({ error: REFUSED })
    expect(writes()).toHaveLength(0)
  })

  it('deleting a boundary Start that would re-anchor an End at ANOTHER site is refused (R3-1)', async () => {
    // Start at A (own) on 09-22; its End, filed at X (not theirs), anchors to it. Deleting the Start would rewrite X's cell.
    rows = [START_A, row('en-x', 'end', X, '2026-09-23T04:00:00Z')]
    act(SA)
    // R1-F2: an own-site SA may EDIT the row, so the refusal is explained (flash redirect / fixed sentence), not the generic one.
    expect(await deleteGuardSoundoffSilent('st-a', '/p')).toEqual({ error: OTHER_SITE })
    expect(await redirectOf(deleteGuardSoundoff('st-a'))).toBe(`NEXT_REDIRECT;${LIST}?flash=soundoff_delete_other_site`)
    expect(await redirectOf(deleteGuardSoundoff('st-a', '/dashboard/reports/guard/soundoff/new?x=1'))).toBe('NEXT_REDIRECT;/dashboard/reports/guard/soundoff/new?x=1&flash=soundoff_delete_other_site')
    expect(writes()).toHaveLength(0)
    // ... while the same delete with the End at an own site is fine
    rows = [START_A, row('en-a', 'end', A, '2026-09-23T04:00:00Z')]
    act(SA)
    expect(await deleteGuardSoundoffSilent('st-a', '/p')).toEqual({ ok: true })
  })

  // R1-B2: the soft-delete trigger rebuilds every cell within +-2 days, not only the ones whose anchor moves, and a rebuild drops the
  // cell's confirmation. Monday's End at A is deleted while the guard has a Tuesday Start/End at B: Tuesday's anchor does not move,
  // yet its B cell is rebuilt.
  it('deleting Monday\'s End at A while the guard has a Tuesday sound-off at B (anchor unmoved) is refused', async () => {
    const monStart = row('st-mon', 'start', A, '2026-09-21T04:00:00Z')
    const monEnd = row('en-mon', 'end', A, '2026-09-21T12:00:00Z')
    const tue = [row('st-tue', 'start', B, '2026-09-22T04:00:00Z'), row('en-tue', 'end', B, '2026-09-22T12:00:00Z')]
    rows = [monStart, monEnd, ...tue]
    act(SA)
    expect(await deleteGuardSoundoffSilent('en-mon', '/p')).toEqual({ error: OTHER_SITE })
    expect(await redirectOf(deleteGuardSoundoff('en-mon'))).toBe(`NEXT_REDIRECT;${LIST}?flash=soundoff_delete_other_site`)
    expect(writes()).toHaveLength(0)
    // editing it stays allowed (an edit re-derives only its own anchored date)
    expect(await edit('en-mon')).toEqual({ ok: true })
    // the same delete when Tuesday is at an own site goes through
    rows = [monStart, monEnd, row('st-tue', 'start', A, '2026-09-22T04:00:00Z'), row('en-tue', 'end', A, '2026-09-22T12:00:00Z')]
    act(SA)
    expect(await deleteGuardSoundoffSilent('en-mon', '/p')).toEqual({ ok: true })
  })

  it('the existing DTR cell of the date at another site (a cell no sound-off row explains) also refuses the delete', async () => {
    rows = [row('st-mon', 'start', A, '2026-09-21T04:00:00Z'), row('en-mon', 'end', A, '2026-09-21T12:00:00Z')]
    act(SA)
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: soundoffTable, update: { data: [{ id: 'x' }], error: null } },
      dtr_entries: { select: { data: [{ detachment_id: B, work_date: '2026-09-21' }], error: null }, update: { data: null, error: null } },
    } })
    expect(await deleteGuardSoundoffSilent('en-mon', '/p')).toEqual({ error: OTHER_SITE })
    expect(writes()).toHaveLength(0)
  })

  // R2-F1: a delete refused because the neighbourhood could not be READ is a retryable "couldn't check", never "another site".
  it('the neighbourhood read failing is reported as unknown (try again), not as another site', async () => {
    rows = [row('st-a', 'start', A, '2026-09-22T04:00:00Z')]
    act(SA)
    // the dtr_entries read (part of the delete's cell set) errors; every row is at an own site
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: soundoffTable, update: { data: [{ id: 'x' }], error: null } },
      dtr_entries: { select: { data: null, error: { message: 'boom' } } },
    } })
    expect(await deleteGuardSoundoffSilent('st-a', '/p')).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(await redirectOf(deleteGuardSoundoff('st-a'))).toBe(`NEXT_REDIRECT;${LIST}?flash=soundoff_period_unknown`)
    expect(writes()).toHaveLength(0)
  })

  it('a head-client site counts (own ∪ head)', async () => {
    rows = [row('st-h', 'start', X, '2026-09-22T04:00:00Z')]
    act({ ...SA, own: [A, X] })
    expect(await edit('st-h')).toEqual({ ok: true })
  })
})

describe('rows staff filed FOR a guard (filed_on_behalf) — no submitter bypass after leaving the site', () => {
  // The SA filed this at B; they no longer serve B, and (second block) lost the staff roles too.
  const filed = row('st-f', 'start', B, '2026-09-22T04:00:00Z', { submitted_by: 'sa-1', filed_on_behalf: true })

  it('edit-with-reason, silent delete, History delete and the guard form all refuse', async () => {
    rows = [filed]
    act({ ...SA, own: [A] })
    expect(await edit('st-f')).toEqual({ error: REFUSED })
    expect(await deleteGuardSoundoffSilent('st-f', '/p')).toEqual({ error: REFUSED })
    await expect(deleteGuardSoundoff('st-f')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)

    // the guard form (session UPDATE): the record is visible to the session, but it is not an own report
    session = fakeSupabase({
      user: { id: 'sa-1' },
      tables: {
        guard_soundoffs: { select: { data: { ...filed, type: 'start' } }, update: { data: [{ id: 'st-f' }], error: null } },
        profiles: { select: { data: { roles: ['sa'], status: 'active' } } },
      },
    })
    const fd = new FormData(); fd.set('id', 'st-f'); fd.set('type', 'start')
    expect(await updateGuardSoundoff({}, fd)).toEqual({ error: 'You do not have permission to edit this sound-off.' })
    expect(session.calls.filter((c) => c.op === 'update')).toHaveLength(0)
  })

  it('the filer loses the site AND the staff roles (still active): every path still refuses', async () => {
    rows = [filed]
    act({ id: 'sa-1', roles: ['guard'], own: [A] })
    await expect(deleteGuardSoundoff('st-f')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)
    // requireSAScope itself refuses a roleless caller on the staff actions
    requireSAScope.mockResolvedValue({ error: 'Not authorised', supabase: session.client, user: null, isAdmin: false, roles: [] })
    expect(await edit('st-f')).toEqual({ error: 'Not authorised' })
    expect(await deleteGuardSoundoffSilent('st-f', '/p')).toEqual({ error: 'Not authorised' })
  })

  it('an inactive profile gets no right at all, not even over its own report', async () => {
    rows = [row('st-own', 'start', A, '2026-09-22T04:00:00Z', { submitted_by: 'sa-1' })]
    act({ id: 'sa-1', roles: ['sa'], own: [A], active: false })
    await expect(deleteGuardSoundoff('st-own')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)
  })

  it('a plain guard\'s own report is still theirs (History delete)', async () => {
    rows = [row('st-g', 'start', A, '2026-09-22T04:00:00Z', { submitted_by: 'guard-1' })]
    act({ id: 'guard-1', roles: ['guard'], own: [] })
    expect(await redirectOf(deleteGuardSoundoff('st-g'))).toBe(`NEXT_REDIRECT;${LIST}?flash=deleted`)
    expect(writes()).toHaveLength(1)
  })
})

describe('one fixed refusal (R3-7)', () => {
  it('"not found" and "no right" read the same on every staff action', async () => {
    rows = [row('st-x', 'start', X, '2026-09-22T04:00:00Z')]
    act(SA)
    for (const id of ['st-x', 'does-not-exist']) {
      expect(await edit(id)).toEqual({ error: REFUSED })
      expect(await deleteGuardSoundoffSilent(id, '/p')).toEqual({ error: REFUSED })
      await expect(deleteGuardSoundoff(id)).rejects.toThrow(REFUSED)
    }
  })

  it('a coverer\'s in-window row the session cannot read (RLS) is judged by the service-role read, not "not found"', async () => {
    // The session fake never sees guard_soundoffs at all; the right still resolves from the service-role read.
    rows = [START_B]; windows = [[B, '2026-09-20', '2026-09-24']]
    act(SUPERVISOR)
    expect(session.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0)
    expect(await edit('st-b')).toEqual({ ok: true })
    expect(session.calls.filter((c) => c.table === 'guard_soundoffs')).toHaveLength(0)
  })
})

describe('History delete (deleteGuardSoundoff) by an own-site SA', () => {
  it('deletes at the own site and lands on ?flash=deleted', async () => {
    rows = [START_A]
    act(SA)
    expect(await redirectOf(deleteGuardSoundoff('st-a'))).toBe(`NEXT_REDIRECT;${LIST}?flash=deleted`)
    expect(writes()).toHaveLength(1)
  })

  it('is still blocked by a closed period on the anchored cell', async () => {
    rows = [START_A]
    closedCells(`${A}|2026-09-22`)
    act(SA)
    expect(await redirectOf(deleteGuardSoundoff('st-a'))).toBe(`NEXT_REDIRECT;${LIST}?flash=soundoff_period_closed`)
    expect(writes()).toHaveLength(0)
  })

  it('is still blocked by a closed period on a neighbour cell the delete re-anchors', async () => {
    // Deleting the Start turns its End into an orphan on 09-23 (a closed period).
    rows = [START_A, row('en-a', 'end', A, '2026-09-23T04:00:00Z')]
    closedCells(`${A}|2026-09-23`)
    act(SA)
    expect(await redirectOf(deleteGuardSoundoff('st-a'))).toBe(`NEXT_REDIRECT;${LIST}?flash=soundoff_period_closed`)
    expect(writes()).toHaveLength(0)
  })

  it('carries the staff gates of its twin: requireSAScope, requireSectionEdit and the dtr_edit rate limit (R3-6)', async () => {
    rows = [START_A]
    act(SA)
    requireSAScope.mockResolvedValue({ error: 'Not authorised', supabase: session.client, user: null, isAdmin: false, roles: [] })
    await expect(deleteGuardSoundoff('st-a')).rejects.toThrow(REFUSED)
    act(SA)
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Section blocked' })
    await expect(deleteGuardSoundoff('st-a')).rejects.toThrow('Section blocked')
    act(SA)
    requireSectionEdit.mockResolvedValue({ ok: true })
    gate.mockResolvedValue({ allowed: false })
    await expect(deleteGuardSoundoff('st-a')).rejects.toThrow('rate limited')
    expect(writes()).toHaveLength(0)
    expect(gate).toHaveBeenCalledWith('dtr_edit', 'user:sa-1', expect.anything())
  })

  it('R1-F2: an admin whose classification may not edit reports-guard is refused before any write (the gate used to reach only the own-site right)', async () => {
    rows = [START_A]
    act({ id: 'adm-1', roles: ['admin'], own: [] })
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(deleteGuardSoundoff('st-a')).rejects.toThrow('Read-only access for your classification')
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-guard')
    expect(adminFake.rpcCalls).toEqual([])
    expect(writes()).toHaveLength(0)
  })

  it('a role-stripped user with a lingering site assignment gets nothing (R3-6)', async () => {
    rows = [START_A]
    act({ id: 'sa-1', roles: ['guard'], own: [A] })
    await expect(deleteGuardSoundoff('st-a')).rejects.toThrow(REFUSED)
    expect(writes()).toHaveLength(0)
  })
})

describe('updateGuardSoundoff (guard form) — admin / own report only, honest write count (R3-4)', () => {
  const own = { id: 'so-1', guard_id: 'g1', submitted_by: 'u1', filed_on_behalf: false, type: 'start', detachment_id: null, submitted_at: '2026-09-10T10:00:00.000Z' }
  const form = () => { const fd = new FormData(); fd.set('id', 'so-1'); fd.set('type', 'start'); fd.set('shift', 'DS'); fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', ''); fd.set('expected_type', 'start'); return fd }
  const setup = (record: unknown, updated: unknown, roles: string[] = ['guard']) => {
    session = fakeSupabase({
      user: { id: 'u1' },
      tables: {
        guard_soundoffs: { select: { data: record } },
        profiles: { select: { data: { roles, status: 'active' } } },
      },
    })
    // The write is edit_guard_soundoff_locked on the SERVICE ROLE (#2355): `updated` scripts what that commit matched.
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: { data: [], error: null }, update: { data: updated, error: null } } } })
  }

  it('a zero-row write is an error, never a silent success', async () => {
    setup(own, [])
    const res = await updateGuardSoundoff({}, form())
    expect(res.error).toMatch(/wasn't saved/i)
    expect(session.calls.filter((c) => c.op === 'update')).toHaveLength(0)
    expect(adminFake.calls.filter((c) => c.op === 'update')).toHaveLength(1)
  })

  // The gap this PR closes: updateGuardSoundoff judged no period lock for an own report, so a guard could re-point or re-time their
  // own sound-off inside a closed payroll period. It now refuses (invariant 8) before any write.
  it('a non-admin\'s own-report edit inside a closed payroll period is refused and writes nothing', async () => {
    periodLockState.mockImplementation(async (_c: unknown, det: string, date: string) => (det === A && date === '2026-09-10' ? 'closed' : 'open'))
    setup({ ...own, detachment_id: A }, [{ id: 'so-1' }])
    const fd = form()
    fd.set('expected_detachment_id', A) // the row sits at store A
    expect(await updateGuardSoundoff({}, fd)).toEqual({ error: 'Payroll period is closed. Ask an admin to reopen it.' })
    expect(adminFake.rpcCalls).toEqual([])
  })

  it('selects the id back on the write', async () => {
    setup(own, [{ id: 'so-1' }])
    await expect(updateGuardSoundoff({}, form())).rejects.toThrow('NEXT_REDIRECT')
  })

  it('refuses a staff member with an own-SITE right: the guard form is admin / own report only', async () => {
    setup({ ...own, submitted_by: 'someone-else', detachment_id: A }, [{ id: 'so-1' }], ['sa', 'supervisor'])
    expect(await updateGuardSoundoff({}, form())).toEqual({ error: 'You do not have permission to edit this sound-off.' })
    expect(session.calls.filter((c) => c.op === 'update')).toHaveLength(0)
  })

  it('refuses a row the caller filed on behalf of a guard', async () => {
    setup({ ...own, filed_on_behalf: true }, [{ id: 'so-1' }])
    expect(await updateGuardSoundoff({}, form())).toEqual({ error: 'You do not have permission to edit this sound-off.' })
  })
})

// R7-B2: a form-facing edit needs the baseline the form loaded; these fixtures send the shift / hours the target row holds.
function editLoaded(input: Parameters<typeof editGuardSoundoffWithReason>[0], path: string) {
  return editGuardSoundoffWithReason({ expected: (() => { const r = rows.find((x) => x.id === input.soundoffId); return { shift: (r as { shift?: string | null } | undefined)?.shift ?? null, hours: (r as { hours_rendered?: number | null } | undefined)?.hours_rendered ?? null } })(), ...input }, path)
}
