import { beforeEach, describe, expect, it, vi } from 'vitest'

// The atomic keep/delete decision lives in SQL (soundoff_delete_quick_repeats,
// tested against real Postgres); these tests pin the action around it: who may
// call it, what it sends, and that every deletion's audit row is awaited.

let roles: string[] = ['super_admin']
let soundoffRows: Array<{ id: string; submitted_at: string; type: string }> = []
const sessionUpdates: Array<{ id: string; patch: Record<string, unknown> }> = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'me' } } }) },
    from: (table: string) => table === 'profiles'
      ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { roles, status: 'active' } }) }) }) }
      : {
          select: () => ({ in: async () => ({ data: soundoffRows, error: null }) }),
          update: (patch: Record<string, unknown>) => ({ eq: async (_c: string, id: string) => { sessionUpdates.push({ id, patch }); return { error: null } } }),
        },
  }),
}))

const rpc = vi.fn()
// The SA-side actions read the rows they are about to delete (padded settled-period pre-filter, settled-guard.test.ts); here no period is settled.
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    rpc,
    from: () => ({ select: () => ({ in: () => ({ is: async () => ({ data: [{ id: 'a1', sa_id: 'sa1', submitted_at: '2026-05-10T01:00:00Z', type: 'start', status: 'on_duty', shift: 'DS' }], error: null }) }) }) }),
  }),
}))
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: async () => ({ ok: true, periods: [] }) }))
vi.mock('@/lib/sa-payroll/corrections/settled-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/corrections/settled-window')>()),
  settledPeriodsForInstants: async () => ({ ok: true, codes: [] }),
}))

// the duty-engine pre-check for SA deletes (duplicate-trash-engine.test.ts proves it); here it passes
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: async () => ({ ok: true, fingerprint: 'fp', ts: [] }) }))

// The guard branch of tagAsStartEnd commits through the locked edit RPC (#2355; suite: lib/soundoff/__tests__/locked-write.test.ts).
const editLocked = vi.hoisted(() => vi.fn())
vi.mock('@/lib/soundoff/locked-write', async (orig) => ({
  ...(await orig<typeof import('@/lib/soundoff/locked-write')>()),
  editGuardSoundoffLocked: editLocked,
  readLiveRow: async (_a: unknown, id: string) => ({ kind: 'row', row: { id, guard_id: 'g1', type: 'start', detachment_id: 'd1', submitted_at: '2026-05-16T12:00:00Z', submitted_by: 'u', filed_on_behalf: false } }),
}))
vi.mock('@/lib/soundoff/edit-lock', async (orig) => ({
  ...(await orig<typeof import('@/lib/soundoff/edit-lock')>()),
  loadGuardStartEndRows: async () => soundoffRows.map((r) => ({ ...r, detachment_id: 'd1' })),
}))

const audited: string[] = []
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { soundoff_duplicate: { resolve: 'soundoff_duplicate.resolve' } },
  // Resolves on a later tick: an un-awaited call would not have landed yet.
  logAuditEvent: (e: { resourceId: string }) => new Promise<void>((r) => setTimeout(() => { audited.push(e.resourceId); r() }, 5)),
}))
// The page is refreshed by the client (router.refresh, so the sidebar badge
// moves too); an action-side revalidatePath would render it a second time.
const revalidatePath = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))

import { deleteQuickRepeats, keepEarliestDeleteRest, resolveDuplicate, tagAsStartEnd } from '../actions'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

beforeEach(() => {
  rpc.mockReset(); editLocked.mockReset().mockResolvedValue({ status: 'ok' }); revalidatePath.mockReset(); audited.length = 0; sessionUpdates.length = 0; roles = ['super_admin']
})

describe('deleteQuickRepeats', () => {
  it('refuses anyone but a super admin, before touching the database', async () => {
    roles = ['admin']
    expect(await deleteQuickRepeats({ deleteIds: [A] })).toEqual({ ok: false, error: 'Forbidden — Super Admin only' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('rejects malformed ids instead of passing them to SQL', async () => {
    expect((await deleteQuickRepeats({ deleteIds: ['not-a-uuid'] })).ok).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('hands the de-duplicated ids, the actor and the 60 s window to the atomic SQL function', async () => {
    rpc.mockResolvedValue({ data: [{ source: 'guard', deleted_id: B, kept_id: A }], error: null })
    const res = await deleteQuickRepeats({ deleteIds: [B, B, A] })
    expect(rpc).toHaveBeenCalledWith('soundoff_delete_quick_repeats', { p_delete_ids: [B, A], p_actor: 'me', p_max_gap_seconds: 60 })
    expect(res).toEqual({ ok: true, deleted: 1, skipped: 1 })
  })

  it('awaits every audit row before returning', async () => {
    rpc.mockResolvedValue({ data: [{ source: 'guard', deleted_id: B, kept_id: A }, { source: 'sa', deleted_id: A, kept_id: B }], error: null })
    await deleteQuickRepeats({ deleteIds: [A, B] })
    expect(audited.sort()).toEqual([A, B].sort())
  })

  it('reports a DB failure without claiming anything was deleted', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    const res = await deleteQuickRepeats({ deleteIds: [A] })
    expect(res.ok).toBe(false)
    expect(audited).toEqual([])
  })
})

describe('tagAsStartEnd', () => {
  it('refuses two Ends — they usually close two different shifts', async () => {
    soundoffRows = [
      { id: A, submitted_at: '2026-05-25T17:28:52Z', type: 'end' },
      { id: B, submitted_at: '2026-05-26T12:17:57Z', type: 'end' },
    ]
    const res = await tagAsStartEnd({ source: 'sa', earlierId: A, laterId: B })
    expect(res.ok).toBe(false)
    expect(sessionUpdates).toEqual([])
  })

  it('still converts two Starts, and awaits its audit row', async () => {
    soundoffRows = [
      { id: A, submitted_at: '2026-05-16T00:00:00Z', type: 'start' },
      { id: B, submitted_at: '2026-05-16T12:00:00Z', type: 'start' },
    ]
    const res = await tagAsStartEnd({ source: 'guard', earlierId: A, laterId: B })
    expect(res).toEqual({ ok: true })
    // ONE locked edit: the later Start becomes an End with its hours (the earlier row is already a Start)
    expect(editLocked).toHaveBeenCalledTimes(1)
    expect(editLocked.mock.calls[0][1]).toMatchObject({ actorId: 'me', right: 'super-admin', row: { id: B }, patch: { type: 'end', hours_rendered: 12 } })
    expect(sessionUpdates).toEqual([])
    expect(audited).toEqual([`${A}+${B}`])
  })
})

describe('resolveDuplicate', () => {
  it('deletes through the locking SQL function and audits', async () => {
    rpc.mockResolvedValue({ data: 'deleted', error: null })
    expect(await resolveDuplicate({ source: 'sa', deleteId: A })).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledWith('soundoff_delete_duplicate_copy', { p_source: 'sa', p_id: A, p_actor: 'me' })
    expect(audited).toEqual([A])
  })

  it('refuses to delete the last remaining copy, with no audit row', async () => {
    rpc.mockResolvedValue({ data: 'last_copy', error: null })
    const res = await resolveDuplicate({ source: 'guard', deleteId: A })
    expect(res.ok).toBe(false)
    expect(res).toMatchObject({ error: expect.stringMatching(/only copy left/) })
    expect(audited).toEqual([])
  })

  it('reports an already-deleted row as not found', async () => {
    rpc.mockResolvedValue({ data: 'not_found', error: null })
    expect((await resolveDuplicate({ source: 'guard', deleteId: A })).ok).toBe(false)
  })

  // Catches: the duplicate tool deleting a guard's own End (no refusal copy) or showing a raw status (#170).
  it('answers the own-record sentence when the database refuses an End on the signed-in person\'s own record, with no audit row', async () => {
    rpc.mockResolvedValue({ data: 'own_record_locked', error: null })
    expect(await resolveDuplicate({ source: 'guard', deleteId: A })).toEqual({ ok: false, error: "You can't change your own End of Duty. Ask another SA or admin." })
    expect(audited).toEqual([])
  })

  it('refuses a non-super-admin before calling the database', async () => {
    roles = ['admin']
    expect((await resolveDuplicate({ source: 'guard', deleteId: A })).ok).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('keepEarliestDeleteRest', () => {
  const C = '33333333-3333-4333-8333-333333333333'

  it('refuses a non-super-admin before calling the database', async () => {
    roles = ['admin']
    expect((await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })).ok).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('never sends the keeper as a delete id, and rejects malformed ids', async () => {
    expect((await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: ['nope'] })).ok).toBe(false)
    expect((await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [A] })).ok).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('deletes through the locking SQL function, one awaited audit row per deletion', async () => {
    rpc.mockResolvedValue({ data: { status: 'ok', kept_id: A, deleted_ids: [B], skipped_edited_ids: [C] }, error: null })
    const res = await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B, B, C, A] })
    expect(rpc).toHaveBeenCalledWith('soundoff_keep_earliest_delete_rest', { p_source: 'guard', p_keep_id: A, p_delete_ids: [B, C], p_actor: 'me' })
    expect(res).toEqual({ ok: true, deletedIds: [B], skippedEditedIds: [C], skippedOtherIds: [] })
    expect(audited).toEqual([B])
  })

  it('reports ids the SQL neither deleted nor skipped as edited (changed since load)', async () => {
    rpc.mockResolvedValue({ data: { status: 'ok', kept_id: A, deleted_ids: [B], skipped_edited_ids: [] }, error: null })
    expect(await keepEarliestDeleteRest({ source: 'sa', keepId: A, deleteIds: [B, C] }))
      .toMatchObject({ ok: true, skippedOtherIds: [C] })
  })

  it.each(['changed', 'not_found'])('deletes nothing and audits nothing when the group %s', async (status) => {
    rpc.mockResolvedValue({ data: { status }, error: null })
    const res = await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })
    expect(res.ok).toBe(false)
    expect(res).toMatchObject({ error: expect.stringMatching(/nothing was deleted/) })
    expect(audited).toEqual([])
  })

  // Catches: "keep earliest" falling to the generic "try again" (a retry never helps) when the group holds the actor's own End (#170).
  it('answers the own-record sentence and audits nothing when the group holds an End on the actor\'s own record', async () => {
    rpc.mockResolvedValue({ data: { status: 'own_record_locked' }, error: null })
    expect(await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })).toEqual({ ok: false, error: "You can't change your own End of Duty. Ask another SA or admin." })
    expect(audited).toEqual([])
  })

  it('reports a DB failure without claiming anything was deleted', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect((await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })).ok).toBe(false)
    expect(audited).toEqual([])
  })
})

describe('successful writes leave the re-render to the client', () => {
  // router.refresh() in DuplicatePairCard / QuickRepeatsBar renders page +
  // layout (so the sidebar badge moves); a revalidatePath here would render
  // the page a second time on every click.
  it('no action revalidates the page itself', async () => {
    rpc.mockResolvedValueOnce({ data: 'deleted', error: null })
    expect((await resolveDuplicate({ source: 'guard', deleteId: A })).ok).toBe(true)
    rpc.mockResolvedValueOnce({ data: [{ source: 'guard', deleted_id: B, kept_id: A }], error: null })
    expect((await deleteQuickRepeats({ deleteIds: [B] })).ok).toBe(true)
    rpc.mockResolvedValueOnce({ data: { status: 'ok', kept_id: A, deleted_ids: [B], skipped_edited_ids: [] }, error: null })
    expect((await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })).ok).toBe(true)
    soundoffRows = [
      { id: A, submitted_at: '2026-05-16T00:00:00Z', type: 'start' },
      { id: B, submitted_at: '2026-05-16T12:00:00Z', type: 'start' },
    ]
    expect((await tagAsStartEnd({ source: 'guard', earlierId: A, laterId: B })).ok).toBe(true)
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// A deadlock (40P01) rolls the one RPC back whole, so each duplicate-cleanup RPC repeats just that call; the audit rows follow once.
describe('a deadlock on the duplicate-cleanup RPCs', () => {
  const DEADLOCK = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
  beforeEach(() => { vi.spyOn(Math, 'random').mockReturnValue(0); vi.spyOn(console, 'warn').mockImplementation(() => {}) })

  // FAILS IF a delete that lost a deadlock shows "nothing was changed" although the repeat would delete (main: no retry).
  it('quick repeats: first try 40P01, second deletes -> ok, two RPC calls, ONE audit row', async () => {
    rpc.mockResolvedValueOnce(DEADLOCK).mockResolvedValueOnce({ data: [{ source: 'guard', deleted_id: B, kept_id: A }], error: null })
    expect(await deleteQuickRepeats({ deleteIds: [B] })).toEqual({ ok: true, deleted: 1, skipped: 0 })
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(audited).toEqual([B])
  })

  it('delete one copy: first try 40P01, second deletes -> ok, ONE audit row', async () => {
    rpc.mockResolvedValueOnce(DEADLOCK).mockResolvedValueOnce({ data: 'ok', error: null })
    expect(await resolveDuplicate({ source: 'guard', deleteId: B })).toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('keep earliest: first try 40P01, second deletes -> ok', async () => {
    rpc.mockResolvedValueOnce(DEADLOCK).mockResolvedValueOnce({ data: { status: 'ok', deleted_ids: [B], skipped_edited_ids: [] }, error: null })
    const res = await keepEarliestDeleteRest({ source: 'guard', keepId: A, deleteIds: [B] })
    expect(res).toMatchObject({ ok: true, deletedIds: [B] })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  // FAILS IF a deadlock is retried without bound or its raw text reaches the page.
  it('every try 40P01 -> the fixed "nothing was changed" copy after exactly 3 calls', async () => {
    rpc.mockResolvedValue(DEADLOCK)
    const res = await deleteQuickRepeats({ deleteIds: [B] })
    expect(res).toEqual({ ok: false, error: expect.stringContaining('nothing was changed') })
    expect(JSON.stringify(res)).not.toMatch(/deadlock detected/i)
    expect(rpc).toHaveBeenCalledTimes(3)
  })
})
