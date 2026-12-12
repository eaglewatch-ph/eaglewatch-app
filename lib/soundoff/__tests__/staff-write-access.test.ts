// soundoffWriteRight: who may edit / void one guard sound-off (plan 2026-11-16 batch C, Task 3 + Revision 3).
import { describe, it, expect, vi } from 'vitest'
import {
  soundoffWriteRight, actionWriteDeps, coversFromWindows, controlsFor, soundoffWriteRights,
  type WriteIdentity, type WriteRow, type WriteDeps,
} from '../staff-write-access'
import { fakeSupabase } from './fake-supabase'

const A = 'det-a' // the caller's own site
const B = 'det-b' // a covered site
const X = 'det-x' // a site the caller has nothing to do with

const staff = (over: Partial<WriteIdentity> = {}): WriteIdentity => ({
  userId: 'sa-1', active: true, roles: ['sa'], ownSiteIds: [A], ...over,
})
const supervisor = (over: Partial<WriteIdentity> = {}) => staff({ roles: ['sa', 'supervisor'], ...over })

const row = (over: Partial<WriteRow> = {}): WriteRow => ({
  id: 'so-1', guard_id: 'g1', type: 'start', detachment_id: A, submitted_at: '2026-09-22T01:00:00Z',
  submitted_by: 'guard-user', filed_on_behalf: false, ...over,
})

const depsOf = (over: Partial<WriteDeps> = {}): WriteDeps => ({
  anchorOf: async (r) => ({ workDate: '2026-09-22', anchorDetachmentId: r.detachment_id }),
  covers: async () => false,
  deleteCells: async () => [],
  ...over,
})

describe('soundoffWriteRight — admin and own report', () => {
  it('admin tier is admin (no reads)', async () => {
    const anchorOf = vi.fn()
    expect(await soundoffWriteRight({ ...staff(), roles: ['department_manager'] }, row(), depsOf({ anchorOf }))).toBe('admin')
    expect(anchorOf).not.toHaveBeenCalled()
  })

  it("a plain guard's own report is own-report, incl. one they filed for another guard themselves", async () => {
    const guard = { userId: 'guard-user', active: true, roles: ['guard'], ownSiteIds: [] }
    expect(await soundoffWriteRight(guard, row(), depsOf())).toBe('own-report')
    expect(await soundoffWriteRight(guard, row({ guard_id: 'someone-else' }), depsOf())).toBe('own-report')
    expect(await soundoffWriteRight(guard, row({ submitted_by: 'other' }), depsOf())).toBeNull()
  })

  it('a staff member\'s own report stays own-report even at a site they left', async () => {
    expect(await soundoffWriteRight(staff({ ownSiteIds: [] }), row({ submitted_by: 'sa-1', detachment_id: X }), depsOf())).toBe('own-report')
  })

  it('a row staff FILED for another guard (filed_on_behalf) is not an own report: after reassignment / role loss nothing remains (R3-3)', async () => {
    const filed = row({ submitted_by: 'sa-1', filed_on_behalf: true, detachment_id: X })
    expect(await soundoffWriteRight(staff({ ownSiteIds: [A] }), filed, depsOf())).toBeNull()
    // lost the site AND the roles (still active): a guard-only profile gets nothing
    expect(await soundoffWriteRight(staff({ roles: ['guard'], ownSiteIds: [] }), filed, depsOf(), 'edit')).toBeNull()
    expect(await soundoffWriteRight(staff({ roles: ['guard'], ownSiteIds: [] }), filed, depsOf(), 'delete')).toBeNull()
  })

  it('an unmarked row (filed_on_behalf unknown) is not an own report: fail closed', async () => {
    expect(await soundoffWriteRight(staff({ roles: ['guard'], ownSiteIds: [] }), row({ submitted_by: 'sa-1', filed_on_behalf: undefined }), depsOf())).toBeNull()
    expect(await soundoffWriteRight(staff({ roles: ['guard'], ownSiteIds: [] }), row({ submitted_by: 'sa-1', filed_on_behalf: null }), depsOf())).toBeNull()
  })

  it('an inactive / unreadable profile gets NO right, not even own-report or admin', async () => {
    expect(await soundoffWriteRight(staff({ active: false, roles: [] }), row({ submitted_by: 'sa-1' }), depsOf())).toBeNull()
    expect(await soundoffWriteRight(staff({ active: false, roles: ['admin'] }), row(), depsOf())).toBeNull()
  })
})

describe('soundoffWriteRight — own site (R3-1, R3-6)', () => {
  it('an active SA at the row\'s own site (not the submitter) is own-site', async () => {
    expect(await soundoffWriteRight(staff(), row(), depsOf())).toBe('own-site')
  })
  it('a head-client detachment counts (own ∪ head)', async () => {
    expect(await soundoffWriteRight(staff({ ownSiteIds: [X, A] }), row({ detachment_id: X }), depsOf())).toBe('own-site')
  })
  it('a store-only assignment (not in the actionable set) reads but does not edit', async () => {
    expect(await soundoffWriteRight(staff({ ownSiteIds: [] }), row(), depsOf())).toBeNull()
  })
  it('another site\'s SA is refused', async () => {
    expect(await soundoffWriteRight(staff(), row({ detachment_id: X }), depsOf())).toBeNull()
  })
  it('a NULL-detachment row has no site right', async () => {
    expect(await soundoffWriteRight(staff(), row({ detachment_id: null }), depsOf())).toBeNull()
  })
  it('a role-stripped user with a lingering assignment gets nothing', async () => {
    expect(await soundoffWriteRight(staff({ roles: ['guard'] }), row(), depsOf())).toBeNull()
  })
  it('an End at an own site anchored to a Start at a site that is not theirs is refused', async () => {
    const d = depsOf({ anchorOf: async () => ({ workDate: '2026-09-21', anchorDetachmentId: X }) })
    expect(await soundoffWriteRight(staff(), row({ type: 'end' }), d)).toBeNull()
  })
  it('an End anchored to a Start at another OWN site is allowed', async () => {
    const d = depsOf({ anchorOf: async () => ({ workDate: '2026-09-21', anchorDetachmentId: 'det-own2' }) })
    expect(await soundoffWriteRight(staff({ ownSiteIds: [A, 'det-own2'] }), row({ type: 'end' }), d)).toBe('own-site')
  })
  it('an unreadable anchor is no right', async () => {
    expect(await soundoffWriteRight(staff(), row(), depsOf({ anchorOf: async () => null }))).toBeNull()
    expect(await soundoffWriteRight(staff(), row(), depsOf({ anchorOf: async () => { throw new Error('boom') } }))).toBeNull()
  })

  it('a DELETE needs every cell the delete rebuilds inside the own sites (boundary Start delete re-anchoring an other-site End: refused)', async () => {
    const deleteCells = async () => [{ detachmentId: X, workDate: '2026-09-23' }]
    expect(await soundoffWriteRight(staff(), row(), depsOf({ deleteCells }), 'delete')).toBeNull()
    expect(await soundoffWriteRight(staff(), row(), depsOf({ deleteCells: async () => [{ detachmentId: A, workDate: '2026-09-23' }] }), 'delete')).toBe('own-site')
    expect(await soundoffWriteRight(staff(), row(), depsOf({ deleteCells: async () => null }), 'delete')).toBeNull()
    expect(await soundoffWriteRight(staff(), row(), depsOf({ deleteCells: undefined }), 'delete')).toBeNull()
  })
})

describe('soundoffWriteRight — cover (edit only)', () => {
  const onB = (over: Partial<WriteRow> = {}) => row({ detachment_id: B, ...over })
  const covered = (windows: Array<[string, string]>) => coversFromWindows(windows.map(([f, u]) => ({ detachment_id: B, covering_from: f, covering_until: u })))
  const inWindow = depsOf({ covers: covered([['2026-09-20', '2026-09-24']]) })

  it('a covering supervisor edits a row anchored inside the window', async () => {
    expect(await soundoffWriteRight(supervisor(), onB(), inWindow)).toBe('cover')
  })
  it('window boundaries are inclusive; one day outside is refused', async () => {
    const at = (d: string) => depsOf({
      anchorOf: async () => ({ workDate: d, anchorDetachmentId: B }),
      covers: covered([['2026-09-20', '2026-09-24']]),
    })
    expect(await soundoffWriteRight(supervisor(), onB(), at('2026-09-20'))).toBe('cover')
    expect(await soundoffWriteRight(supervisor(), onB(), at('2026-09-24'))).toBe('cover')
    expect(await soundoffWriteRight(supervisor(), onB(), at('2026-09-19'))).toBeNull()
    expect(await soundoffWriteRight(supervisor(), onB(), at('2026-09-25'))).toBeNull()
  })
  it('an End filed the morning after the last cover day, anchored to an in-window Start, is editable', async () => {
    const d = depsOf({ anchorOf: async () => ({ workDate: '2026-09-24', anchorDetachmentId: B }), covers: covered([['2026-09-20', '2026-09-24']]) })
    expect(await soundoffWriteRight(supervisor(), onB({ type: 'end', submitted_at: '2026-09-24T22:00:00Z' /* 06:00 PHT on the 25th */ }), d)).toBe('cover')
  })
  it('an End whose Start is outside the window is refused', async () => {
    const d = depsOf({ anchorOf: async () => ({ workDate: '2026-09-19', anchorDetachmentId: B }), covers: covered([['2026-09-20', '2026-09-24']]) })
    expect(await soundoffWriteRight(supervisor(), onB({ type: 'end' }), d)).toBeNull()
  })
  it('an End at B anchored to a Start at another site X is refused (R3-1)', async () => {
    const d = depsOf({ anchorOf: async () => ({ workDate: '2026-09-22', anchorDetachmentId: X }), covers: covered([['2026-09-20', '2026-09-24']]) })
    expect(await soundoffWriteRight(supervisor(), onB({ type: 'end' }), d)).toBeNull()
  })
  it('an orphan End anchors to itself: in window -> cover, out of window -> null (R3-8)', async () => {
    const orphan = (d: string) => depsOf({ anchorOf: async () => ({ workDate: d, anchorDetachmentId: B }), covers: covered([['2026-09-20', '2026-09-24']]) })
    expect(await soundoffWriteRight(supervisor(), onB({ type: 'end' }), orphan('2026-09-22'))).toBe('cover')
    expect(await soundoffWriteRight(supervisor(), onB({ type: 'end' }), orphan('2026-09-30'))).toBeNull()
  })
  it('an anchor READ failure is no right', async () => {
    expect(await soundoffWriteRight(supervisor(), onB(), depsOf({ anchorOf: async () => null, covers: covered([['2026-09-20', '2026-09-24']]) }))).toBeNull()
  })
  it('a coverer who is not a supervisor gets nothing', async () => {
    expect(await soundoffWriteRight(staff(), onB(), inWindow)).toBeNull()
  })
  it('a coverage RPC error is no right', async () => {
    expect(await soundoffWriteRight(supervisor(), onB(), depsOf({ covers: async () => null }))).toBeNull()
  })
  it('a cover DELETE is never allowed (owner 2026-11-16: edit only)', async () => {
    expect(await soundoffWriteRight(supervisor(), onB(), inWindow, 'delete')).toBeNull()
  })
  it('an inactive supervisor with a live coverage window gets nothing', async () => {
    expect(await soundoffWriteRight(supervisor({ active: false, roles: [] }), onB(), inWindow)).toBeNull()
  })
})

describe('actionWriteDeps — the real reads', () => {
  it('viewer_covers is asked with the row\'s detachment and the ANCHORED date; an RPC error is unknown', async () => {
    const session = fakeSupabase({ tables: {}, rpc: { viewer_covers: { data: true, error: null } } })
    const deps = actionWriteDeps(session.client, fakeSupabase({ tables: {} }).client)
    expect(await deps.covers(B, '2026-09-22')).toBe(true)
    expect(session.rpcCalls).toEqual([{ fn: 'viewer_covers', args: { p_detachment_id: B, p_date: '2026-09-22' } }])
    const bad = fakeSupabase({ tables: {}, rpc: { viewer_covers: { data: null, error: { message: 'x' } } } })
    expect(await actionWriteDeps(bad.client, fakeSupabase({ tables: {} }).client).covers(B, '2026-09-22')).toBeNull()
  })

  it('the neighbourhood read failing is unknown (null), never an empty list', async () => {
    const admin = fakeSupabase({ tables: { guard_soundoffs: { select: { data: null, error: { message: 'x' } } } } })
    const deps = actionWriteDeps(fakeSupabase({ tables: {} }).client, admin.client)
    expect(await deps.deleteCells(row(), { workDate: '2026-09-22', anchorDetachmentId: A })).toBeNull()
  })

  it('deleting a boundary Start re-anchors a later End at another site -> that cell is reported', async () => {
    // Start at A on 09-22, its End at X on 09-23 (anchored to the Start): deleting the Start makes the End an orphan on 09-23 at X.
    const rows = [
      { id: 'st', type: 'start', submitted_at: '2026-09-22T00:00:00Z', detachment_id: A },
      { id: 'en', type: 'end', submitted_at: '2026-09-23T04:00:00Z', detachment_id: X },
    ]
    const admin = fakeSupabase({ tables: { guard_soundoffs: { select: { data: rows, error: null } }, dtr_entries: { select: { data: [], error: null } } } })
    const deps = actionWriteDeps(fakeSupabase({ tables: {} }).client, admin.client)
    const cells = await deps.deleteCells(row({ id: 'st', type: 'start', submitted_at: '2026-09-22T00:00:00Z' }), { workDate: '2026-09-22', anchorDetachmentId: A })
    expect(cells).toEqual(expect.arrayContaining([{ detachmentId: X, workDate: '2026-09-23' }]))
    expect(await soundoffWriteRight(staff(), row({ id: 'st', type: 'start', submitted_at: '2026-09-22T00:00:00Z' }), {
      ...depsOf(), deleteCells: deps.deleteCells,
    }, 'delete')).toBeNull()
  })
})

describe('actionWriteDeps.deleteCells — the full neighbourhood the trigger rebuilds (R1-B2)', () => {
  it('a Tuesday cell at another site is reported even though no anchor moves; a DTR-only cell on a touched date too', async () => {
    const rows = [
      { id: 'sm', type: 'start', submitted_at: '2026-09-21T04:00:00Z', detachment_id: A },
      { id: 'em', type: 'end', submitted_at: '2026-09-21T12:00:00Z', detachment_id: A },
      { id: 'st', type: 'start', submitted_at: '2026-09-22T04:00:00Z', detachment_id: X },
      { id: 'et', type: 'end', submitted_at: '2026-09-22T12:00:00Z', detachment_id: X },
    ]
    const admin = fakeSupabase({ tables: {
      guard_soundoffs: { select: { data: rows, error: null } },
      dtr_entries: { select: { data: [{ detachment_id: B, work_date: '2026-09-21' }], error: null } },
    } })
    const deps = actionWriteDeps(fakeSupabase({ tables: {} }).client, admin.client)
    const target = row({ id: 'em', type: 'end', submitted_at: '2026-09-21T12:00:00Z' })
    const cells = await deps.deleteCells(target, { workDate: '2026-09-21', anchorDetachmentId: A })
    expect(cells).toEqual(expect.arrayContaining([
      { detachmentId: X, workDate: '2026-09-22' },
      { detachmentId: B, workDate: '2026-09-21' },
    ]))
    expect(await soundoffWriteRight(staff({ ownSiteIds: [A, B] }), target, { ...depsOf(), deleteCells: deps.deleteCells }, 'delete')).toBeNull()
    expect(await soundoffWriteRight(staff({ ownSiteIds: [A, B, X] }), target, { ...depsOf(), deleteCells: deps.deleteCells }, 'delete')).toBe('own-site')
  })
})

describe('soundoffWriteRights (History page batch) + controlsFor', () => {
  it('computes edit/delete per row; cover rows can edit but not delete', async () => {
    const rows = [
      { ...row({ id: 'own', submitted_by: 'sa-1' }) , id: 'own' },
      { ...row({ id: 'site' }), id: 'site' },
      { ...row({ id: 'cov', detachment_id: B }), id: 'cov' },
      { ...row({ id: 'none', detachment_id: X }), id: 'none' },
    ]
    const covers = coversFromWindows([{ detachment_id: B, covering_from: '2026-09-20', covering_until: '2026-09-24' }])
    const out = await soundoffWriteRights(supervisor(), rows, depsOf({ covers }))
    expect(out.get('own')).toEqual({ edit: 'own-report', delete: 'own-report' })
    expect(out.get('site')).toEqual({ edit: 'own-site', delete: 'own-site' })
    expect(out.get('cov')).toEqual({ edit: 'cover', delete: null })
    expect(out.get('none')).toEqual({ edit: null, delete: null })
    expect(controlsFor('cover')).toEqual({ edit: true, delete: false })
    expect(controlsFor('own-site')).toEqual({ edit: true, delete: true })
    expect(controlsFor(null)).toEqual({ edit: false, delete: false })
  })
})

describe('History page batch — authoritative anchors, not the displayed pairing (R2-6)', () => {
  type DbRow = { id: string; type: string; submitted_at: string; detachment_id: string; guard_id: string; deleted_at: null }
  const db = (rows: DbRow[]) => (filters: Array<[string, ...unknown[]]>) => {
    let out = rows
    for (const [fn, col, val] of filters) {
      const c = col as keyof DbRow
      if (fn === 'eq') out = out.filter((r) => r[c] === val)
      if (fn === 'gt') out = out.filter((r) => Date.parse(r[c] as string) > Date.parse(val as string))
      if (fn === 'lt') out = out.filter((r) => Date.parse(r[c] as string) < Date.parse(val as string))
    }
    out = [...out].sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at)) // latest Start first
    return { data: out, error: null }
  }
  const dbRow = (id: string, type: string, at: string, det = B): DbRow => ({ id, type, submitted_at: at, detachment_id: det, guard_id: 'g1', deleted_at: null })
  const windowsB = [{ detachment_id: B, covering_from: '2026-09-20', covering_until: '2026-09-24' }]

  async function rightOfEnd(all: DbRow[], end: DbRow) {
    const admin = fakeSupabase({ tables: { guard_soundoffs: { select: db(all) as never } } })
    const deps = { ...actionWriteDeps(fakeSupabase({ tables: {} }).client, admin.client), covers: coversFromWindows(windowsB) }
    // ONLY the End is displayed (its Start was filtered out by the date filter / is on another page)
    const out = await soundoffWriteRights(supervisor(), [{ ...row({ id: end.id, type: 'end', detachment_id: end.detachment_id, submitted_at: end.submitted_at }), id: end.id }], deps)
    return out.get(end.id)
  }

  it('an End whose Start is NOT displayed still gets its cover right from the real Start (in window)', async () => {
    const start = dbRow('st', 'start', '2026-09-24T10:00:00Z') // 18:00 PHT 09-24: last cover day
    const end = dbRow('en', 'end', '2026-09-24T22:00:00Z') //   06:00 PHT 09-25: the morning after the last cover day
    expect(await rightOfEnd([start, end], end)).toEqual({ edit: 'cover', delete: null })
  })

  it('...and none when that real Start is outside the window', async () => {
    const start = dbRow('st', 'start', '2026-09-18T04:00:00Z')
    const end = dbRow('en', 'end', '2026-09-22T04:00:00Z')
    expect(await rightOfEnd([start, end], end)).toEqual({ edit: null, delete: null })
  })

  it('a true orphan End is judged on its own PHT date: in window -> cover (R3-8)', async () => {
    const end = dbRow('en', 'end', '2026-09-22T04:00:00Z')
    expect(await rightOfEnd([end], end)).toEqual({ edit: 'cover', delete: null })
  })

  it('PHT midnight edge: an orphan End at 23:30 PHT on the last day is covered, at 00:30 PHT the next day it is not', async () => {
    const last = dbRow('en1', 'end', '2026-09-24T15:30:00Z') // 23:30 PHT 09-24
    const next = dbRow('en2', 'end', '2026-09-24T16:30:00Z') // 00:30 PHT 09-25 (the UTC date is still 09-24)
    expect((await rightOfEnd([last], last))?.edit).toBe('cover')
    expect((await rightOfEnd([next], next))?.edit).toBeNull()
  })

  it('a Start whose End anchors to a Start at ANOTHER site gets nothing even though both are displayed at B', async () => {
    const start = dbRow('st', 'start', '2026-09-22T04:00:00Z', X)
    const end = dbRow('en', 'end', '2026-09-22T12:00:00Z', B)
    expect(await rightOfEnd([start, end], end)).toEqual({ edit: null, delete: null })
  })
})
