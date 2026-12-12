// softDeleteSoundoffs vs a submitted payroll period (SA payroll PR 1): a
// non-admin may not Trash a sound-off inside a period they already submitted,
// and the check fails CLOSED (unreadable rows, missing sa_id/submitted_at, or an
// unreadable window all refuse). Other kinds are not checked. FU-2: an ADMIN's
// Trash of someone else's sound-off goes through the guarded RPC (adminTrashSoundoffs,
// refuses a settled period for admins too); an admin's OWN record follows the SA rule.
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Row = { id: string; submitted_by: string; sa_id?: string | null; submitted_at?: string | null }
let rows: Row[] = []
let readError: unknown = null
let updates: { table: string; ids: string[] }[] = []
let updateError: { message: string } | null = null
let selectCols: string[] = []
let rpcCalls: { fn: string; args: { p_table: string; p_ids: string[] } }[] = []

const adminStub = {
  rpc: (fn: string, args: { p_table: string; p_ids: string[] }) => { rpcCalls.push({ fn, args }); return { data: { status: 'trashed', count: args.p_ids.length, ids: args.p_ids }, error: null } },
  from: (table: string) => ({
    select: (cols: string) => ({
      in: (_col: string, ids: string[]) => {
        selectCols.push(cols)
        return { data: readError ? null : rows.filter((r) => ids.includes(r.id)), error: readError }
      },
    }),
    update: () => ({
      in: (_col: string, ids: string[]) => ({
        is: () => ({
          select: () => { updates.push({ table, ids }); return updateError ? { data: null, error: updateError } : { data: ids.map((id) => ({ id })), error: null } },
        }),
      }),
    }),
  }),
}
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => adminStub }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
const logAuditEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock('@/lib/audit-log', () => {
  const ev = { soft_delete: 's', restore: 'r', purge: 'p' }
  return {
    logAuditEvent,
    AUDIT_ACTIONS: {
      uir: ev, critical_incident: ev, sa_soundoff: ev, guard_soundoff: ev, sa_inspection: ev,
      sa_inspection_ps_sp: ev, sa_inspection_det: ev, sa_inspection_ps_det: ev,
    },
  }
})
const getUser = vi.fn()
const profileRoles = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: () => ({ select: () => ({ eq: () => ({ single: profileRoles }) }) }),
  }),
}))
// The rest of lib/roles stays real: lib/auth.ts (real here) takes activeRoles from it.
vi.mock('@/lib/roles', async (orig) => ({
  ...(await orig<typeof import('@/lib/roles')>()),
  isAdminRole: (roles: string[]) => roles.includes('admin'),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn() }))
const loadSubmittedWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/submitted-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submitted-window')>()),
  loadSubmittedWindows,
}))

const adminTrashSoundoffs = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/corrections/admin-trash', () => ({ adminTrashSoundoffs }))
const ownTrashSoundoffs = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/corrections/own-trash', () => ({ ownTrashSoundoffs }))
const loadOwnEmployeeIds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds,
}))
import { revalidatePath } from 'next/cache'
import { softDeleteSoundoffs, softDeleteInspections } from './actions'
import { SUBMITTED_WINDOW_UNKNOWN } from '@/lib/sa-payroll/submitted-window'

const SUBMITTED = [{ saId: 'sa1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }]
const INSIDE = { sa_id: 'sa1', submitted_at: '2026-05-10T03:00:00Z' }
const OUTSIDE = { sa_id: 'sa1', submitted_at: '2026-05-20T03:00:00Z' }

function as(userId: string, roles: string[]) {
  getUser.mockResolvedValue({ data: { user: { id: userId } } })
  profileRoles.mockResolvedValue({ data: { roles, status: 'active' } })
}

beforeEach(() => {
  rows = []
  readError = null
  updateError = null
  logAuditEvent.mockClear()
  updates = []
  rpcCalls = []
  selectCols = []
  getUser.mockReset()
  profileRoles.mockReset()
  loadSubmittedWindows.mockReset()
  adminTrashSoundoffs.mockReset().mockImplementation(async (_a: unknown, _u: string, r: { id: string }[]) => ({ ok: true, count: r.length, movedIds: r.map((x) => x.id) }))
  ownTrashSoundoffs.mockReset().mockImplementation(async (_a: unknown, _u: string, r: { id: string }[]) => ({ ok: true, count: r.length, movedIds: r.map((x) => x.id) }))
  loadOwnEmployeeIds.mockReset().mockResolvedValue({ ok: true, ids: new Set<string>() })
  vi.mocked(revalidatePath).mockClear()
})

describe('softDeleteSoundoffs — submitted payroll period', () => {
  it('refuses a non-admin owner whose sound-off is inside a submitted window; nothing is written', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...INSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    const res = await softDeleteSoundoffs(['a'])
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/already submitted/), code: 'payroll_submitted' })
    expect(updates).toHaveLength(0)
  })

  it('is all-or-nothing: one submitted row in a bulk Trash blocks the whole batch', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }, { id: 'b', submitted_by: 'sa-u', ...INSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    expect(await softDeleteSoundoffs(['a', 'b'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
    expect(updates).toHaveLength(0)
  })

  it('reads sa_id and submitted_at for sound-offs', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    await softDeleteSoundoffs(['a'])
    expect(selectCols).toEqual(['id, submitted_by, sa_id, submitted_at'])
  })

  it('a sound-off outside every submitted window Trashes normally', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: true, count: 1, skipped: 0 })
    // the actor's own sound-off goes through the locked own-Trash RPC path, never a plain service-role UPDATE of sa_soundoffs
    expect(ownTrashSoundoffs).toHaveBeenCalledWith(expect.anything(), 'sa-u', [{ id: 'a', ...OUTSIDE }])
    expect(updates).toEqual([])
  })

  it('rows the caller does not own are skipped, not checked', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'someone-else', ...INSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: true, count: 0, skipped: 1 })
    expect(loadSubmittedWindows).not.toHaveBeenCalled()
  })

  it('FAIL CLOSED: an unreadable window refuses a non-admin; nothing is written', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...INSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: false })
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
    expect(updates).toHaveLength(0)
  })

  it('FAIL CLOSED: a failed sound-off read refuses a non-admin', async () => {
    as('sa-u', ['sa'])
    readError = { message: 'boom' }
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
    expect(updates).toHaveLength(0)
  })

  it('FAIL CLOSED: an owned row with no sa_id refuses a non-admin', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', sa_id: null, submitted_at: '2026-05-10T03:00:00Z' }]
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
    expect(loadSubmittedWindows).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('FAIL CLOSED: an owned row with no submitted_at refuses a non-admin', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', sa_id: 'sa1', submitted_at: null }]
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
    expect(updates).toHaveLength(0)
  })

  it('a missing row is skipped (nothing to Trash), never treated as clear', async () => {
    as('sa-u', ['sa'])
    rows = []
    expect(await softDeleteSoundoffs(['ghost'])).toEqual({ ok: true, count: 0, skipped: 1 })
    expect(updates).toHaveLength(0)
  })

  it('SA own rules unchanged: a non-admin never reaches the guarded admin path', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
    loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: true, count: 1, skipped: 0 })
    expect(adminTrashSoundoffs).not.toHaveBeenCalled()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })

  describe('own Trash through the guarded RPC (sound-off guards)', () => {
    it('an ENGINE refusal is returned as would_break_duty with the kinds and fixed text; nothing else is written', async () => {
      as('sa-u', ['sa'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
      ownTrashSoundoffs.mockResolvedValue({ ok: false, code: 'would_break_duty', error: 'This change would leave an End of Duty with no Start.', kinds: ['orphan_end'], trashed: 0, movedIds: [] })
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: 'This change would leave an End of Duty with no Start.', code: 'would_break_duty', kinds: ['orphan_end'] })
      expect(updates).toEqual([])
    })

    it('a settled-period refusal under the lock carries its codes; rows an earlier SA already moved are audited as a partial run', async () => {
      as('sa-u', ['sa'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
      ownTrashSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_submitted', error: 'x', periods: ['0926'], trashed: 1, movedIds: ['z'] })
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: 'x', code: 'payroll_submitted', periods: ['0926'] })
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ ids: ['z'], partial: true }) }))
    })

    it('inspections go through the locked inspection RPC (not the own sound-off RPC, not a plain update)', async () => {
      as('sa-u', ['sa'])
      rows = [{ id: 'i1', submitted_by: 'sa-u' }]
      expect(await softDeleteInspections(['i1'])).toEqual({ ok: true, count: 1, skipped: 0 })
      expect(ownTrashSoundoffs).not.toHaveBeenCalled()
      expect(updates).toEqual([])
      expect(rpcCalls).toEqual([{ fn: 'trash_own_sa_inspections_guarded', args: expect.objectContaining({ p_table: 'sa_inspections_sp', p_ids: ['i1'] }) }])
    })
  })

  describe('admin (FU-2)', () => {
    it('Trashes someone else\'s sound-off through the guarded path: no plain write, no Manila-window read', async () => {
      as('admin-1', ['admin'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: true, count: 1, skipped: 0 })
      expect(adminTrashSoundoffs).toHaveBeenCalledWith(expect.anything(), 'admin-1', [{ id: 'a', ...OUTSIDE }])
      expect(updates).toHaveLength(0)
      expect(loadSubmittedWindows).not.toHaveBeenCalled()
    })

    it('a settled-period refusal is returned with its code, fixed text and periods; nothing is written', async () => {
      as('admin-1', ['admin'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...INSIDE }]
      adminTrashSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_submitted', error: 'Period 0926 is already submitted — send it back first.', periods: ['0926'], trashed: 0, movedIds: [] })
      expect(await softDeleteSoundoffs(['a'])).toEqual({
        ok: false, code: 'payroll_submitted', error: 'Period 0926 is already submitted — send it back first.', periods: ['0926'],
      })
      expect(updates).toHaveLength(0)
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('a refusal after some rows already moved refreshes the lists AND audits what really moved (partial)', async () => {
      as('admin-1', ['admin'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }, { id: 'b', submitted_by: 'sa-u', sa_id: 'sa2', submitted_at: '2026-05-20T03:00:00Z' }]
      adminTrashSoundoffs.mockResolvedValue({ ok: false, code: 'trash_failed', error: 'x', trashed: 1, movedIds: ['a'] })
      expect(await softDeleteSoundoffs(['a', 'b'])).toMatchObject({ ok: false, code: 'trash_failed' })
      expect(revalidatePath).toHaveBeenCalled()
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
      expect(logAuditEvent.mock.calls[0][0].metadata).toMatchObject({ count: 1, ids: ['a'], guarded: 1, partial: true })
    })

    it('a refusal that moved nothing writes no audit row and no refresh', async () => {
      as('admin-1', ['admin'])
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
      adminTrashSoundoffs.mockResolvedValue({ ok: false, code: 'payroll_submitted', error: 'x', trashed: 0, movedIds: [] })
      await softDeleteSoundoffs(['a'])
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('the own-Trash path failing AFTER guarded rows moved audits the real moved rows (partial), refreshes, and answers with fixed text', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['mine']) })
      rows = [
        { id: 'a', submitted_by: 'sa-u', ...OUTSIDE },
        { id: 'b', submitted_by: 'admin-1', sa_id: 'mine', submitted_at: '2026-05-20T03:00:00Z' },
      ]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: [] })
      ownTrashSoundoffs.mockResolvedValue({ ok: false, code: 'trash_failed', error: 'Sound-offs changed — re-check and try again.', trashed: 0, movedIds: [] })
      const res = await softDeleteSoundoffs(['a', 'b'])
      expect(res).toEqual({ ok: false, code: 'trash_failed', error: 'Sound-offs changed — re-check and try again.' })
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
      expect(logAuditEvent.mock.calls[0][0].metadata).toMatchObject({ count: 1, ids: ['a'], guarded: 1, partial: true })
      expect(revalidatePath).toHaveBeenCalled()
    })

    it('a failed plain update (a non-sound-off kind) with nothing moved yet: fixed text (Rule S), no audit, no refresh', async () => {
      as('admin-1', ['admin']) // an admin's inspection Trash is the plain update (the non-admin one is the locked RPC)
      rows = [{ id: 'a', submitted_by: 'sa-u' }]
      updateError = { message: 'secret internals' }
      const res = await softDeleteInspections(['a'])
      expect(res).toMatchObject({ ok: false, code: 'trash_failed' })
      expect(JSON.stringify(res)).not.toContain('secret internals')
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it('an admin\'s OWN record follows the SA rule: refused inside a submitted window, guarded path never used', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['sa1']) })
      rows = [{ id: 'a', submitted_by: 'admin-1', ...INSIDE }]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
      expect(await softDeleteSoundoffs(['a'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
      expect(updates).toHaveLength(0)
    })

    it('an admin\'s OWN record outside every submitted window Trashes through the own-Trash RPC path (the admin RPC would refuse own_record)', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['sa1']) })
      rows = [{ id: 'a', submitted_by: 'admin-1', ...OUTSIDE }]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: SUBMITTED })
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: true, count: 1, skipped: 0 })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
      expect(ownTrashSoundoffs).toHaveBeenCalledWith(expect.anything(), 'admin-1', [{ id: 'a', ...OUTSIDE }])
      expect(updates).toEqual([])
    })

    it('a mixed Trash splits by record: someone else\'s via the guarded admin path, the admin\'s own via the own-Trash RPC path', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['mine']) })
      rows = [
        { id: 'a', submitted_by: 'sa-u', ...OUTSIDE },
        { id: 'b', submitted_by: 'admin-1', sa_id: 'mine', submitted_at: '2026-05-20T03:00:00Z' },
      ]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: [] })
      expect(await softDeleteSoundoffs(['a', 'b'])).toEqual({ ok: true, count: 2, skipped: 0 })
      expect(adminTrashSoundoffs).toHaveBeenCalledWith(expect.anything(), 'admin-1', [{ id: 'a', ...OUTSIDE }])
      expect(ownTrashSoundoffs).toHaveBeenCalledWith(expect.anything(), 'admin-1', [{ id: 'b', sa_id: 'mine', submitted_at: '2026-05-20T03:00:00Z' }])
      expect(updates).toEqual([])
    })

    it('all-or-nothing across both paths: an own row inside a submitted window blocks the guarded rows too', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['mine']) })
      rows = [
        { id: 'a', submitted_by: 'sa-u', ...OUTSIDE },
        { id: 'b', submitted_by: 'admin-1', sa_id: 'mine', submitted_at: '2026-05-10T03:00:00Z' },
      ]
      loadSubmittedWindows.mockResolvedValue({ ok: true, windows: [{ saId: 'mine', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }] })
      expect(await softDeleteSoundoffs(['a', 'b'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
      expect(updates).toHaveLength(0)
    })

    it('FAIL CLOSED: an unreadable own-record lookup refuses; nothing is written', async () => {
      as('admin-1', ['admin'])
      loadOwnEmployeeIds.mockResolvedValue({ ok: false })
      rows = [{ id: 'a', submitted_by: 'sa-u', ...OUTSIDE }]
      expect(await softDeleteSoundoffs(['a'])).toMatchObject({ ok: false, code: 'trash_failed' })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
      expect(updates).toHaveLength(0)
    })

    it('FAIL CLOSED: a failed sound-off read refuses an admin too', async () => {
      as('admin-1', ['admin'])
      readError = { message: 'boom' }
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
    })

    it('FAIL CLOSED: a row with no sa_id / submitted_at refuses an admin (cannot attribute it to an SA)', async () => {
      as('admin-1', ['admin'])
      rows = [{ id: 'a', submitted_by: 'sa-u', sa_id: null, submitted_at: '2026-05-10T03:00:00Z' }]
      expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: SUBMITTED_WINDOW_UNKNOWN, code: 'payroll_unknown' })
      expect(adminTrashSoundoffs).not.toHaveBeenCalled()
    })
  })
})

describe('softDeleteInspections — not a sound-off', () => {
  // Fable F1 (det visit dates): the inspection kinds now read the payroll columns for a NON-admin; a row with no creditable day
  // (no sa_id) has nothing to check, so no window is loaded for it. The refusal arms are in actions.test.ts.
  it('reads the payroll columns, and a row with no creditable day triggers no window read', async () => {
    as('sa-u', ['sa'])
    rows = [{ id: 'a', submitted_by: 'sa-u' }]
    expect(await softDeleteInspections(['a'])).toEqual({ ok: true, count: 1, skipped: 0 })
    expect(loadSubmittedWindows).not.toHaveBeenCalled()
    expect(selectCols).toEqual(['id, submitted_by, sa_id, submitted_at, visit_date, time_spent_mins'])
  })
})
