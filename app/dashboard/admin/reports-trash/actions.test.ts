// app/dashboard/admin/reports-trash/actions.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

// --- Mocks (must be hoisted above imports) ---

// vi.hoisted ensures this fn is created before the vi.mock factories run
const getAdminAccess = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess }))

// ownerStub drives softDeleteOwned's submitted_by re-read:
// { [id]: submitted_by } — set per test.
let ownerStub: Record<string, string> = {}
// filed_on_behalf per id (guard_soundoffs only; absent = false)
let onBehalfStub: Record<string, boolean> = {}
// guard_id per id (guard_soundoffs only; absent = 'g1')
let guardStub: Record<string, string> = {}
// visit_date per id for the payroll-credited inspection kinds (absent = undated / legacy)
let visitDateStub: Record<string, string | null> = {}
let filedStub: Record<string, { submitted_at: string; time_spent_mins: number | null }> = {}
// purge: a tiny guard_uirs table (null = not modelled). delete().not('deleted_at', 'is', null).in() removes only the trashed rows and answers them ONLY
// through .select(cols); a plain select().in() read still sees the matching live + trashed rows (a purge that trusts it would take a restored report's photos).
// Every storage.remove() path list is recorded.
let purgeTable: Record<string, { deleted_at: string | null; photo_urls: string[]; video_urls?: string[]; cctv_form_url?: string }> | null = null
let storageRemoved: string[][] = []
// retireNow's world: the clean-up switch row, the claim (default: every asked original; no thumbnails exist), how many names the database
// finishes (default: all), and the cleanup log rows written.
let switchReply: { data: unknown; error: unknown } = { data: { enabled: true }, error: null }
let claimCalls: string[][] = []
let claimBuckets: string[] = []
let claimReply: (names: string[]) => { data: string[] | null; error: unknown } = (names) => ({ data: names.filter((n) => !n.endsWith('.thumb.jpg')), error: null })
let finishCount: ((names: string[]) => number) | null = null
let cleanupLog: unknown[] = []
// How storage.remove() answers: ok (one entry per requested path, like storage-js), 'first-only' (the other paths were already gone), a resolved
// { error } (supabase-js returns errors), or a throw.
let storageMode: 'ok' | 'first-only' | 'error' | 'throw' = 'ok'
// Scripted errors for successive purge DELETE statements (one per chunk); empty = no error.
let purgeErrors: unknown[] = []

let lastUpdate: Record<string, unknown> | null = null
// the locked inspection-Trash RPC (trash_own_sa_inspections_guarded): every call is recorded; `rpcReply` overrides its answer
let rpcCalls: { fn: string; args: { p_actor: string; p_table: string; p_ids: string[] } }[] = []
let rpcReply: { data: unknown; error: unknown } | null = null

// Scripted errors for successive update().in() calls (one per chunk); empty = no error.
let updateErrors: unknown[] = []
// ids written one statement at a time (guard_uirs: update(patch).eq('id', id)), in call order
let eqWrites: string[] = []

// Unified admin-client stub. Must serve all call shapes across setDeleted,
// purge, and softDeleteOwned without conflicting.
//
// setDeleted:  .from(t).update(patch).in('id', c)                  → { error: null }
// purge read:  .from(t).select(cols).in('id', c)                   → { data: [] }
// purge del:   .from(t).delete().not(...).in('id', c)              → { error: null }
// owned read:  .from(t).select('id, submitted_by').in('id', c)     → { data: ownerRows }
// owned upd:   .from(t).update(patch).in('id', c).is(...).select('id') → { data: [{id}…], error: null }
//
// Key reconciliation:
//   - update().in() returns { is, error:undefined } — setDeleted destructures
//     `error` and gets undefined (falsy), so it still counts c.length correctly.
//   - select().in(col, ids) returns ownerStub-driven rows (empty when ownerStub={}).
const adminStub = {
  rpc: (fn: string, args: { p_actor: string; p_table: string; p_ids: string[]; p_names?: string[] }) => {
    if (fn === 'storage_retire_claim') { claimCalls.push(args.p_names!); claimBuckets.push((args as { p_bucket?: string }).p_bucket!); return claimReply(args.p_names!) }
    if (fn === 'storage_retire_finish') return { data: finishCount ? finishCount(args.p_names!) : args.p_names!.length, error: null }
    rpcCalls.push({ fn, args })
    return rpcReply ?? { data: { status: 'trashed', count: args.p_ids.length, ids: args.p_ids }, error: null }
  },
  from: (table: string) => {
    // retireNow's two reads / writes, kept apart from the report tables below
    if (table === 'notification_registry') {
      const q: Record<string, unknown> = { select: () => q, eq: () => q, maybeSingle: async () => switchReply }
      return q as never
    }
    if (table === 'storage_cleanup_log') return { insert: async (row: unknown) => { cleanupLog.push(row); return { error: null } } } as never
    return {
      update: (patch: Record<string, unknown>) => {
        lastUpdate = patch
        // Chain: .in(col, ids) → { is(…) → { select(…) → { data, error } } }
        // setDeleted destructures `{ error }` from .in() result — gets undefined (falsy) ✓
        // softDeleteOwned destructures `{ data: updated, error }` from .is().select() ✓
        return {
          eq: (_col: string, id: string) => { eqWrites.push(id); return { error: updateErrors.shift() } },
          in: (_col: string, ids: string[]) => ({
            // For setDeleted backward-compat: error is undefined (falsy) ✓
            error: updateErrors.shift(),
            is: () => ({
              select: () => ({ data: ids.map((id) => ({ id })), error: null }),
            }),
          }),
        }
      },
      delete: () => ({
        // purge: .delete().not(...).in(...) (optionally .select(cols) for the rows actually removed)
        not: () => ({
          in: (_col: string, ids: string[]) => {
            const failure = purgeErrors.shift()
            if (failure) return { error: null, select: () => ({ data: null, error: failure }) }
            if (!purgeTable) return { error: null }
            const gone = ids.filter((id) => purgeTable![id]?.deleted_at)
            const removed = gone.map((id) => ({ id, ...purgeTable![id] }))
            for (const id of gone) delete purgeTable![id]
            // The removed rows are only readable through .select(cols), projected to the columns asked for (like RETURNING): a purge that drops the
            // .select, or narrows it to fewer columns, gets no photo paths back.
            return { error: null, select: (cols: string) => ({ data: removed.map((r) => Object.fromEntries(cols.split(',').map((c) => c.trim()).map((c) => [c, (r as Record<string, unknown>)[c]]))), error: null }) }
          },
        }),
        // legacy direct .delete().in(...) shape (not currently exercised but safe)
        in: () => ({ error: null }),
      }),
      select: (_cols: string) => ({
        // .select(cols).in(col, ids) — returns ownerStub rows for softDeleteOwned;
        // returns [] for purge (ownerStub={} in those tests).
        in: (_col: string, ids: string[]) => {
          // purge: an up-front read of the requested ids sees every matching row, live and trashed alike (so a purge that uses it for media paths is caught)
          if (purgeTable) return { data: ids.filter((id) => purgeTable![id]).map((id) => ({ id, ...purgeTable![id] })), error: null }
          const rows = ids
            .filter((id) => id in ownerStub)
            // sa_id + submitted_at: softDeleteOwned reads them for sound-offs (the
            // submitted-payroll check, covered in submitted-window.test.ts). The guard_* fields serve the guard sound-off kind.
            .map((id) => ({
              id, submitted_by: ownerStub[id], filed_on_behalf: onBehalfStub[id] ?? false, sa_id: 'emp-1',
              ...(filedStub[id] ?? { submitted_at: '2026-05-10T03:00:00Z', time_spent_mins: null }), visit_date: visitDateStub[id] ?? null,
              guard_id: guardStub[id] ?? 'g1', type: 'start', detachment_id: 'd1',
            }))
          // the guard sound-off read also filters `deleted_at is null`
          return { data: rows, error: null, is: () => ({ data: rows, error: null }) }
        },
      }),
    }
  },
  storage: {
    from: () => ({ remove: async (paths: string[]) => {
      storageRemoved.push(paths)
      if (storageMode === 'throw') throw new Error('storage down')
      if (storageMode === 'error') return { data: null, error: { message: 'storage said no' } }
      return { data: (storageMode === 'first-only' ? paths.slice(0, 1) : paths).map((name) => ({ name })), error: null }
    } }),
  },
}

vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => adminStub,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  resolveAuditContext: vi.fn().mockResolvedValue({ actor: { id: 'super-1', role: 'super_admin' }, ip: '203.0.113.9', userAgent: 'vitest-agent' }),
  AUDIT_ACTIONS: {
    uir: {
      soft_delete: 'uir.soft_delete',
      restore: 'uir.restore',
      purge: 'uir.purge',
    },
    critical_incident: {
      soft_delete: 'critical_incident.soft_delete',
      restore: 'critical_incident.restore',
      purge: 'critical_incident.purge',
    },
    // guard-side sound-offs (AUDIT_ACTIONS.soundoff): a partial restore of guard_soundoffs audits through it.
    soundoff: {
      soft_delete: 'soundoff.soft_delete',
      restore: 'soundoff.restore',
      purge: 'soundoff.purge',
    },
    sa_soundoff: {
      soft_delete: 'sa_soundoff.soft_delete',
      restore: 'sa_soundoff.restore',
      purge: 'sa_soundoff.purge',
    },
    sa_inspection: {
      soft_delete: 'sa_inspection.soft_delete',
      restore: 'sa_inspection.restore',
      purge: 'sa_inspection.purge',
    },
    sa_inspection_ps_sp: {
      soft_delete: 'sa_inspection_ps_sp.soft_delete',
      restore: 'sa_inspection_ps_sp.restore',
      purge: 'sa_inspection_ps_sp.purge',
    },
    sa_inspection_det: {
      soft_delete: 'sa_inspection_det.soft_delete',
      restore: 'sa_inspection_det.restore',
      purge: 'sa_inspection_det.purge',
    },
    sa_inspection_ps_det: {
      soft_delete: 'sa_inspection_ps_det.soft_delete',
      restore: 'sa_inspection_ps_det.restore',
      purge: 'sa_inspection_ps_det.purge',
    },
  },
}))

// The submitted-payroll check has its own file (submitted-window.test.ts); by default
// no payroll period is submitted, so ownership behaviour is what is under test. The own-copy
// describe below sets `submittedWindows`.
let submittedWindows: { saId: string; periodCode: string | null; startDate: string; endDate: string }[] = []
vi.mock('@/lib/sa-payroll/submitted-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submitted-window')>()),
  loadSubmittedWindows: async () => ({ ok: true, windows: submittedWindows }),
}))

// FU-2: an admin's sound-off Trash goes through the guarded RPC path (its own suite: admin-trash.test.ts; the wiring:
// submitted-window.test.ts). Here it just reports every row trashed, and the admin has no own employee record.
vi.mock('@/lib/sa-payroll/corrections/admin-trash', () => ({
  adminTrashSoundoffs: async (_a: unknown, _u: string, rows: unknown[]) => ({ ok: true, count: rows.length, movedIds: [] }),
}))
// The actor's OWN sound-offs go through the locked own-Trash RPC (suite: __tests__/lib/sa-payroll/corrections/own-trash.test.ts; the wiring:
// submitted-window.test.ts). Here it just reports every row trashed.
vi.mock('@/lib/sa-payroll/corrections/own-trash', () => ({
  ownTrashSoundoffs: async (_a: unknown, _u: string, rows: { id: string }[]) => ({ ok: true, count: rows.length, movedIds: rows.map((r) => r.id) }),
}))
let ownEmployeeIds = new Set<string>()
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: async () => ({ ok: true, ids: ownEmployeeIds }),
}))

// The locked guard sound-off writes (suite: lib/soundoff/__tests__/locked-write.test.ts): the per-row judgment + RPC are scripted here;
// the bulk pass (runGuardTrashPass) stays real.
const trashGuardSoundoffLocked = vi.hoisted(() => vi.fn())
const restoreGuardSoundoffLocked = vi.hoisted(() => vi.fn())
const wasMovedByActor = vi.hoisted(() => vi.fn())
vi.mock('@/lib/soundoff/locked-write', async (orig) => ({
  ...(await orig<typeof import('@/lib/soundoff/locked-write')>()),
  trashGuardSoundoffLocked, restoreGuardSoundoffLocked, wasMovedByActor,
}))
const loadWriteIdentity = vi.hoisted(() => vi.fn())
vi.mock('@/lib/soundoff/delete-passes', async (orig) => ({ ...(await orig<typeof import('@/lib/soundoff/delete-passes')>()), loadWriteIdentity }))
const requireSAScope = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dtr-scope', async (orig) => ({ ...(await orig<typeof import('@/lib/dtr-scope')>()), requireSAScope }))
const requireSectionEdit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/require')>()), requireSectionEdit }))
const rateGate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate, rateLimitError: () => ({ error: 'rate limited' }) }))

// Stub next/navigation so requireSuperAdmin (redirect) doesn't crash if called
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

// Mocks for softDeleteOwned's caller-identity path:
//   createClient() → { auth: { getUser }, from → select → eq → single }
const getUser = vi.fn()
const profileRoles = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: () => ({ select: () => ({ eq: () => ({ single: profileRoles }) }) }),
  }),
}))

// isAdminRole: true iff roles includes 'admin'
// The rest of lib/roles stays real: lib/auth.ts (real here) takes activeRoles from it.
vi.mock('@/lib/roles', async (orig) => ({
  ...(await orig<typeof import('@/lib/roles')>()),
  isAdminRole: (roles: string[]) => roles.includes('admin'),
}))

// --- Imports (after mocks) ---
import { softDeleteUirs, restoreUirs, purgeUirs, purgeIncidents } from './actions'
import { softDeleteSoundoffs, restoreSoundoffs, restoreGuardSoundoffs, softDeleteGuardSoundoffs } from './actions'
import { dayOffViolation } from '@/lib/soundoff/__tests__/fake-supabase'
import { softDeleteInspectionsPsSp, restoreInspectionsPsSp } from './actions'
import { softDeleteInspectionsDet, restoreInspectionsDet } from './actions'
import { softDeleteInspectionsPsDet, restoreInspectionsPsDet } from './actions'
import { restoreInspections, softDeleteInspections } from './actions'
import { revalidatePath } from 'next/cache'
import { logAuditEvent } from '@/lib/audit-log'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import { ownSubmittedChangeMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

// --- Tests ---

beforeEach(() => {
  lastUpdate = null
  rpcCalls = []
  rpcReply = null
  eqWrites = []
  updateErrors = []
  ownerStub = {}
  visitDateStub = {}
  filedStub = {}
  purgeTable = null
  storageRemoved = []
  purgeErrors = []
  storageMode = 'ok'
  switchReply = { data: { enabled: true }, error: null }
  claimCalls = []
  claimBuckets = []
  claimReply = (names) => ({ data: names.filter((n) => !n.endsWith('.thumb.jpg')), error: null })
  finishCount = null
  cleanupLog = []
  onBehalfStub = {}
  guardStub = {}
  trashGuardSoundoffLocked.mockReset()
  trashGuardSoundoffLocked.mockResolvedValue({ kind: 'moved' })
  restoreGuardSoundoffLocked.mockReset()
  wasMovedByActor.mockReset()
  loadWriteIdentity.mockReset()
  loadWriteIdentity.mockResolvedValue({ userId: 'sa-1', active: true, roles: ['sa', 'supervisor'], ownSiteIds: ['d1'] })
  requireSAScope.mockReset()
  requireSAScope.mockResolvedValue({ error: null, user: { id: 'sa-1' } })
  requireSectionEdit.mockReset()
  requireSectionEdit.mockResolvedValue({ ok: true })
  rateGate.mockReset()
  rateGate.mockResolvedValue({ allowed: true })
  submittedWindows = []
  ownEmployeeIds = new Set<string>()
  getAdminAccess.mockReset()
  getUser.mockReset()
  profileRoles.mockReset()
  vi.mocked(revalidatePath).mockClear()
  vi.mocked(logAuditEvent).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('soft-delete gate (UIR — super-admin only)', () => {
  it('rejects a non-super-admin', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, userId: 'u1' })
    const res = await softDeleteUirs(['a'])
    expect(res).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
  })

  it('soft-deletes for a super-admin (sets deleted_at + deleted_by)', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    const res = await softDeleteUirs(['a', 'b'])
    expect(res).toEqual({ ok: true, count: 2 })
    expect(lastUpdate).toMatchObject({ deleted_by: 'super-1' })
    expect(typeof (lastUpdate as { deleted_at: string }).deleted_at).toBe('string')
  })

  it('writes guard_uirs ONE id per statement, ascending (McDo lock order, R-h(2))', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    const res = await softDeleteUirs(['c', 'a', 'b'])
    expect(res).toEqual({ ok: true, count: 3 })
    expect(eqWrites).toEqual(['a', 'b', 'c'])
  })

  it('a failing statement stops after its wave, audits what was written and shows the fixed text', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    updateErrors = [undefined, { code: 'XX000', message: 'secret detail' }]
    // Unsorted input: the writes run sorted (a, b, c) and b fails, so the audit must name a and c (what was written), never the
    // first two of the caller's order (c, b: b was never written).
    const res = await softDeleteUirs(['c', 'b', 'a'])
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain('secret detail')
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({ metadata: { count: 2, ids: ['a', 'c'], partial: true } }))
  })

  it('restore clears deleted_at + deleted_by', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    await restoreUirs(['a'])
    expect(lastUpdate).toEqual({ deleted_at: null, deleted_by: null })
  })

  it('no-ops on empty ids', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    expect(await softDeleteUirs([])).toEqual({ ok: true, count: 0 })
  })
})

describe('admin/owner soft-delete (sound-offs)', () => {
  it('admin deletes any rows', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status: 'active' } })
    ownerStub = { a: 'someone', b: 'else' }
    expect(await softDeleteSoundoffs(['a', 'b'])).toEqual({ ok: true, count: 2, skipped: 0 })
  })

  it('owner deletes only their own; others skipped', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1', theirs: 'sa-2' }
    expect(await softDeleteSoundoffs(['mine', 'theirs'])).toEqual({ ok: true, count: 1, skipped: 1 })
  })

  it('non-owner non-admin deletes nothing', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-9' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { x: 'sa-2' }
    expect(await softDeleteSoundoffs(['x'])).toEqual({ ok: true, count: 0, skipped: 1 })
  })

  it('not signed in -> error', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await softDeleteSoundoffs(['x'])).toEqual({ ok: false, error: 'Not signed in.' })
  })
})

describe('bulk Trash of guard sound-offs: every row goes through the locked delete (#2355)', () => {
  const asSa = () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa', 'supervisor'], status: 'active' } })
  }
  const asAdmin = () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status: 'active' } })
    loadWriteIdentity.mockResolvedValue({ userId: 'admin-1', active: true, roles: ['admin'], ownSiteIds: [] })
  }
  const outcomes = (byId: Record<string, unknown>) =>
    trashGuardSoundoffLocked.mockImplementation(async ({ row }: { row: { id: string } }) => byId[row.id] ?? { kind: 'moved' })
  const movedOutcome = { kind: 'moved' }
  const refusedBy = (reason: string) => ({ kind: 'refused', reason })

  it('judges and moves every selected row through the locked helper, one call per row, with a per-reason skip breakdown', async () => {
    asSa()
    ownerStub = { mine: 'sa-1', site: 'sa-2', other: 'sa-3', closed: 'sa-1', gone: 'sa-1' }
    outcomes({ site: movedOutcome, other: refusedBy('other-site'), closed: refusedBy('locked'), gone: refusedBy('gone') })
    const res = await softDeleteGuardSoundoffs(['mine', 'site', 'other', 'closed', 'gone', 'missing'])
    expect(trashGuardSoundoffLocked).toHaveBeenCalledTimes(5)
    // R1-B8: for a non-admin 'missing' (no such row / already in Trash) is skipped in the no-right bucket without a call, so the answer is
    // no live / trashed oracle; `gone` stays for a row whose right was established and which the RPC then found moved
    expect(res).toEqual({ ok: true, count: 2, skipped: 4, skippedBy: { noRight: 1, otherSite: 1, locked: 1, notServed: 0, unknown: 0, gone: 1, busy: 0, reportPending: 0 } })
    // R1-B9: the soft_delete audit row of each moved row is written by the RPC in its own transaction (never twice: no app-side row); the request's role / ip / user agent ride in
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
    expect(trashGuardSoundoffLocked.mock.calls[0][0]).toMatchObject({ audit: { role: 'super_admin', ip: '203.0.113.9', userAgent: 'vitest-agent' } })
  })

  it('a guard\'s OWN bulk Trash is now period-locked like the single Delete: a closed-period row is skipped, not moved', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'guard-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['guard'], status: 'active' } })
    ownerStub = { r1: 'guard-1' }
    outcomes({ r1: refusedBy('locked') })
    expect(await softDeleteGuardSoundoffs(['r1'])).toMatchObject({ ok: true, count: 0, skipped: 1, skippedBy: { locked: 1 } })
  })

  it('a non-staff, non-admin caller never sends someone else\'s row to the helper (no right possible)', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'guard-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['guard'], status: 'active' } })
    ownerStub = { mine: 'guard-1', theirs: 'someone' }
    expect(await softDeleteGuardSoundoffs(['mine', 'theirs'])).toMatchObject({ ok: true, count: 1, skipped: 1, skippedBy: { noRight: 1 } })
    expect(trashGuardSoundoffLocked).toHaveBeenCalledTimes(1)
    expect(requireSAScope).not.toHaveBeenCalled()
  })

  it('the staff gates run ONCE per call; a denial skips the rows that needed a site right and still moves the caller\'s own report', async () => {
    asSa()
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'nope' })
    ownerStub = { mine: 'sa-1', a: 'sa-2', b: 'sa-3' }
    expect(await softDeleteGuardSoundoffs(['mine', 'a', 'b'])).toMatchObject({ ok: true, count: 1, skipped: 2, skippedBy: { noRight: 2 } })
    expect(trashGuardSoundoffLocked).toHaveBeenCalledTimes(1)
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)
  })

  it('R1-B5: a row that only turns out to hold the site right on the helper\'s re-judgment runs the staff gates (once); a denial skips it, never fails the pass', async () => {
    asSa()
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'nope' })
    // both rows look like the caller's own (no up-front gates); the helper reports it needs the own-site gates for each
    trashGuardSoundoffLocked.mockImplementation(async ({ authorize }: { authorize?: (r: string) => Promise<void> }) => {
      await authorize?.('own-site')
      return { kind: 'moved' }
    })
    ownerStub = { a: 'sa-1', b: 'sa-1' }
    expect(await softDeleteGuardSoundoffs(['a', 'b'])).toMatchObject({ ok: true, count: 0, skipped: 2, skippedBy: { noRight: 2 } })
    expect(requireSAScope).toHaveBeenCalledTimes(1)
    expect(requireSectionEdit).toHaveBeenCalledTimes(1)
  })

  it('an own row filed on behalf of a guard is not an own report: it needs the staff gates like any site row', async () => {
    asSa()
    requireSAScope.mockResolvedValue({ error: 'Not allowed', user: null })
    ownerStub = { filed: 'sa-1' }
    onBehalfStub = { filed: true }
    expect(await softDeleteGuardSoundoffs(['filed'])).toMatchObject({ ok: true, count: 0, skipped: 1, skippedBy: { noRight: 1 } })
    expect(trashGuardSoundoffLocked).not.toHaveBeenCalled()
  })

  it('an admin deletes any row with no staff gates', async () => {
    asAdmin()
    ownerStub = { a: 'sa-1', b: 'sa-2' }
    onBehalfStub = { a: true }
    expect(await softDeleteGuardSoundoffs(['a', 'b'])).toEqual({ ok: true, count: 2, skipped: 0 })
    expect(requireSAScope).not.toHaveBeenCalled()
  })

  it('R1-B5: an admin whose classification may not edit reports-guard writes nothing (the gate was only ever reached by non-admins)', async () => {
    asAdmin()
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    ownerStub = { a: 'sa-1' }
    expect(await softDeleteGuardSoundoffs(['a'])).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-guard')
    expect(trashGuardSoundoffLocked).not.toHaveBeenCalled()
  })

  it('R1-B8: a non-admin gets the same answer for an id that is not live as for a live row of someone else', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'guard-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['guard'], status: 'active' } })
    ownerStub = { theirs: 'someone' }
    expect(await softDeleteGuardSoundoffs(['theirs'])).toEqual(await softDeleteGuardSoundoffs(['missing']))
  })

  it('R1-P2a: a hard failure audits the rows that REALLY moved (incl. one still in flight) and answers trash_failed', async () => {
    asAdmin()
    ownerStub = { a: 's', b: 's', c: 's' }
    guardStub = { a: 'g1', b: 'g2', c: 'g3' }
    outcomes({ a: { kind: 'failed', moved: false } })
    const res = await softDeleteGuardSoundoffs(['a', 'b', 'c'])
    expect(res).toMatchObject({ ok: false, code: 'trash_failed' })
    // the two rows that really moved were audited by their own transactions; the app writes no summary row that could count them twice
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
    expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/dashboard/reports/guard/soundoff')
  })

  it('a row whose failed write the re-read finds committed is audited as moved', async () => {
    asAdmin()
    ownerStub = { a: 's' }
    outcomes({ a: { kind: 'failed', moved: 'unknown' } })
    wasMovedByActor.mockResolvedValue(true)
    expect(await softDeleteGuardSoundoffs(['a'])).toMatchObject({ ok: false, code: 'trash_failed' })
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })

  it('busy rows (lock timeout / deadlock) are skipped, not a stop', async () => {
    asAdmin()
    ownerStub = { a: 's', b: 's' }
    outcomes({ a: refusedBy('busy') })
    expect(await softDeleteGuardSoundoffs(['a', 'b'])).toMatchObject({ ok: true, count: 1, skipped: 1, skippedBy: { busy: 1 } })
  })
})

describe('own sound-off Trash inside a submitted period: the pre-pass refusal is the SA\'s own copy', () => {
  // The stub row is sa_id 'emp-1', submitted 2026-05-10 03:00Z (11:00 PHT).
  const WINDOW = { saId: 'emp-1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }

  it('a non-admin SA gets the own copy naming the period (Withdraw submission), code payroll_submitted, nothing moved', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1' }
    submittedWindows = [WINDOW]
    const res = await softDeleteSoundoffs(['mine'])
    expect(res).toEqual({ ok: false, error: ownSubmittedChangeMessage('0926'), code: 'payroll_submitted' })
    expect((res as { error: string }).error).toContain('Withdraw submission')
    expect(lastUpdate).toBeNull()
  })

  it('a period without a code is labelled by its date range', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1' }
    submittedWindows = [{ ...WINDOW, periodCode: null }]
    expect(await softDeleteSoundoffs(['mine'])).toMatchObject({
      ok: false, code: 'payroll_submitted', error: ownSubmittedChangeMessage('2026-05-01 – 2026-05-15'),
    })
  })

  it('an admin trashing their OWN row (the guarded admin RPC refuses own_record) gets the own copy too', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status: 'active' } })
    ownerStub = { mine: 'someone' }
    ownEmployeeIds = new Set(['emp-1'])
    submittedWindows = [WINDOW]
    expect(await softDeleteSoundoffs(['mine'])).toEqual({ ok: false, error: ownSubmittedChangeMessage('0926'), code: 'payroll_submitted' })
  })

  it('an admin trashing SOMEONE ELSE\'s row never reaches the pre-pass (the guarded admin path owns that copy)', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status: 'active' } })
    ownerStub = { theirs: 'someone' }
    submittedWindows = [WINDOW]
    expect(await softDeleteSoundoffs(['theirs'])).toEqual({ ok: true, count: 1, skipped: 0 })
  })
})

describe('soft-delete refuses a non-active account (service-role path)', () => {
  it.each([
    ['deactivated', 'inactive'],
    ['pending', 'pending'],
    ['rejected', 'rejected'],
  ])('a %s admin is refused and the service-role client is never touched', async (_label, status) => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status } })
    ownerStub = { a: 'someone', b: 'else' }
    const fromSpy = vi.spyOn(adminStub, 'from')
    expect(await softDeleteSoundoffs(['a', 'b'])).toEqual({ ok: false, error: 'Not allowed.' })
    expect(await softDeleteInspections(['a'])).toEqual({ ok: false, error: 'Not allowed.' })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(lastUpdate).toBeNull()
    fromSpy.mockRestore()
  })

  it('a failed profile read is refused too (fails closed)', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: null })
    expect(await softDeleteSoundoffs(['a'])).toEqual({ ok: false, error: 'Not allowed.' })
  })
})

describe('restore (sound-offs) is super-admin gated', () => {
  it('rejects a non-super-admin', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, userId: 'u1' })
    expect(await restoreSoundoffs(['a'])).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
  })
})

describe('restore (sound-offs) — one-day-off index refusal', () => {
  const FRIENDLY = /already has an active day-off \(Manila time\)\. Restore or delete the other one first/
  const superAdmin = () => getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
  const ok = { kind: 'restored' }

  it('restoreGuardSoundoffs turns the index refusal into the friendly message, not raw Postgres text', async () => {
    superAdmin()
    ownerStub = { a: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue({ kind: 'error', error: dayOffViolation('guard_soundoffs') })
    const res = await restoreGuardSoundoffs(['a'])
    expect(res.ok).toBe(false)
    const error = (res as { error: string }).error
    expect(error).toMatch(FRIENDLY)
    expect(error).not.toMatch(/duplicate key|_one_day_off_per_pht_day|23505/)
    expect(error).not.toMatch(/^Restored/)
  })

  // Catches: a super admin restoring an End on their own record, or the refusal showing the generic "could not restore" text (#170).
  it('restoreGuardSoundoffs answers the own-record sentence when the database refuses an own End, and stops there', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue({ kind: 'own-record-locked' })
    const res = await restoreGuardSoundoffs(['a', 'b'])
    expect(res).toEqual({ ok: false, error: "You can't change your own End of Duty. Ask another SA or admin." })
    expect(restoreGuardSoundoffLocked).toHaveBeenCalledTimes(1)
  })

  // Catches: a Restore that the database refuses for a pending report on a later End showing the generic "could not restore" text, or carrying on with the rest of the batch (#187).
  it('restoreGuardSoundoffs answers the pending-report sentence when a later End has a report waiting, and stops there', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue({ kind: 'report-pending' })
    const res = await restoreGuardSoundoffs(['a', 'b'])
    expect(res).toEqual({ ok: false, error: 'a later End of Duty of this guard has a report waiting for review. Decide that report first, then restore.' })
    expect(restoreGuardSoundoffLocked).toHaveBeenCalledTimes(1)
  })

  // Catches: a trashed Start + End pair restored oldest first, so the Start is judged while its End is still in Trash and meets a later End's pending report (#187 R1-F1).
  it('restoreGuardSoundoffs restores a guard\'s rows newest first: the End before its Start', async () => {
    superAdmin()
    ownerStub = { start: 'x', end: 'x' }
    filedStub = { start: { submitted_at: '2026-06-10T00:00:00Z', time_spent_mins: null }, end: { submitted_at: '2026-06-10T08:00:00Z', time_spent_mins: null } }
    restoreGuardSoundoffLocked.mockResolvedValue(ok)
    const res = await restoreGuardSoundoffs(['start', 'end'])
    expect(res).toMatchObject({ ok: true, count: 2 })
    expect(restoreGuardSoundoffLocked.mock.calls.map((c) => c[2])).toEqual(['end', 'start'])
  })

  it('restoreSoundoffs (SA) does the same', async () => {
    superAdmin()
    updateErrors = [dayOffViolation('sa_soundoffs')]
    const res = await restoreSoundoffs(['a'])
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(FRIENDLY)
  })

  it('guard sound-offs restore ONE row per locked call, guards ascending then newest first, never a chunked UPDATE', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x', c: 'x' }
    guardStub = { a: 'g2', b: 'g1', c: 'g1' }
    restoreGuardSoundoffLocked.mockResolvedValue(ok)
    expect(await restoreGuardSoundoffs(['a', 'b', 'c'])).toEqual({ ok: true, count: 3 })
    expect(restoreGuardSoundoffLocked.mock.calls.map((c) => c[2])).toEqual(['b', 'c', 'a'])
    expect(restoreGuardSoundoffLocked.mock.calls[0][1]).toBe('super-1')
    // R7-B7: the request's ip / user agent ride into the RPC so the in-transaction audit row carries them
    expect(restoreGuardSoundoffLocked.mock.calls[0][3]).toEqual({ ip: '203.0.113.9', userAgent: 'vitest-agent' })
    expect(lastUpdate).toBeNull()
  })

  it('a row already restored meanwhile (gone) is skipped, not an error; a busy guard stops with the retry text; the restores are audited by the RPC, not here (R6-B4)', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x', c: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValueOnce({ kind: 'gone' }).mockResolvedValueOnce(ok).mockResolvedValueOnce({ kind: 'busy' })
    const res = await restoreGuardSoundoffs(['a', 'b', 'c'])
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(/^Restored 1, then stopped: Another change to this guard/)
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
    expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/dashboard/admin/reports-trash')
  })

  it('R1-B11: a Restore past the 40 s budget starts no new row and reports the remainder', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x', c: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue(ok)
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now')
    // the clock reads: start, before a, before b (41 s in: over budget)
    now.mockReturnValueOnce(t0).mockReturnValueOnce(t0).mockReturnValue(t0 + 41_000)
    const res = await restoreGuardSoundoffs(['a', 'b', 'c'])
    now.mockRestore()
    expect(res).toEqual({ ok: true, count: 1, notProcessed: 2 })
    expect(restoreGuardSoundoffLocked).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })

  // Catches: a restore that committed but whose response was lost (an RPC error with nothing acknowledged) leaving the Trash / list pages stale, and the
  // audit being written by the app after the response instead of by the RPC in the restore's transaction (R6-B4).
  it('R6-B4: a failed restore with nothing acknowledged still refreshes the lists, and the app writes no audit row (the RPC did)', async () => {
    superAdmin()
    ownerStub = { a: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue({ kind: 'error', error: { code: '57014', message: 'canceling statement' } })
    const res = await restoreGuardSoundoffs(['a'])
    expect(res).toMatchObject({ ok: false })
    expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/dashboard/reports/guard/soundoff')
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })

  // Catches: a Restore the database refuses as a two-store day showing "Restore failed"; the refusal keeps the "Restored N" prefix.
  it('#2573: a restore refused by the one-store trigger says so and keeps the "Restored N" prefix', async () => {
    superAdmin()
    ownerStub = { a: 'x', b: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValueOnce(ok).mockResolvedValueOnce({ kind: 'one-store', error: { code: 'EWS01', message: 'one_store_clash' } })
    const res = await restoreGuardSoundoffs(['a', 'b'])
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toMatch(/^Restored 1, then stopped: a sound-off in this batch would put the guard at two stores on one day/)
  })

  it('keeps the "Restored N, then stopped" prefix when earlier rows already went through', async () => {
    superAdmin()
    const ids = Array.from({ length: 60 }, (_, i) => 'id' + String(i).padStart(2, '0'))
    ownerStub = Object.fromEntries(ids.map((id) => [id, 'x']))
    let n = 0
    restoreGuardSoundoffLocked.mockImplementation(async () => (++n <= 50 ? ok : { kind: 'error', error: dayOffViolation('guard_soundoffs') }))
    const res = await restoreGuardSoundoffs(ids)
    expect((res as { error: string }).error).toMatch(/^Restored 50, then stopped: a day-off in this batch/)
  })

  it('any other database error becomes fixed copy, never the exception text (rule S / h34) and not the day-off message', async () => {
    superAdmin()
    ownerStub = { a: 'x' }
    restoreGuardSoundoffLocked.mockResolvedValue({ kind: 'error', error: { code: '42501', message: 'permission denied' } })
    const res = await restoreGuardSoundoffs(['a'])
    expect(res).toEqual({ ok: false, error: 'Restore failed — check your connection and try again.' })
    expect(JSON.stringify(res)).not.toContain('permission denied')
  })
})

// #2327: restoring a trashed detachment inspection onto a live visit of the same SA, site, date and times is refused by the visit index.
// Catches: the raw "duplicate key ... uq_..._sa_visit_once" text reaching the admin, or the partial-restore audit being lost.
describe('restore (detachment inspections) — visit index refusal (#2327)', () => {
  const collision = { code: '23505', message: 'duplicate key value violates unique constraint "uq_sa_inspections_det_sa_visit_once"' }
  const COPY = /a visit in this batch duplicates one that is already live or another one in this batch; restore them one at a time, or leave this in Trash\./
  it.each([['McDo det', restoreInspectionsDet], ['PS det', restoreInspectionsPsDet]] as const)('%s: the collision becomes fixed copy, nothing is audited when nothing was restored', async (_l, restore) => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    updateErrors = [collision]
    const res = await restore(['a'])
    expect(res.ok).toBe(false)
    const error = (res as { error: string }).error
    expect(error).toMatch(COPY)
    expect(error).not.toMatch(/duplicate key|_sa_visit_once|23505/)
    expect(error).not.toMatch(/^Restored/)
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })
  it('a collision after earlier chunks keeps the "Restored N, then stopped" prefix and audits the partial count', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    updateErrors = [undefined, collision]
    const ids = Array.from({ length: 60 }, (_, i) => 'id' + i)   // chunks of 50 + 10
    const res = await restoreInspectionsDet(ids)
    expect((res as { error: string }).error).toMatch(/^Restored 50, then stopped: a visit in this batch/)
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logAuditEvent).mock.calls[0][0]).toMatchObject({ action: 'sa_inspection_det.restore', metadata: { count: 50, partial: true } })
  })
})

describe('restore (sound-offs) — settled-period freeze [F7]', () => {
  const settled = { code: 'P0001', message: 'sa_settled_window', details: '2026-10-A' }
  const PERIOD_COPY = 'This day is in payroll period 2026-10-A, which is already submitted — ask a reviewer to send it back, or request a correction.'

  it('maps sa_settled_window to the period copy, never the raw token, and logs no audit when nothing was restored', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    updateErrors = [settled]
    const res = await restoreSoundoffs(['a'])
    expect(res).toEqual({ ok: false, error: PERIOD_COPY })
    expect(JSON.stringify(res)).not.toContain('sa_settled_window')
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })

  it('a stop after chunks already restored still audits what WAS restored (count > 0) and says so', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    updateErrors = [undefined, settled]
    const ids = Array.from({ length: 60 }, (_, i) => 'id' + i)   // chunks of 50 + 10
    const res = await restoreSoundoffs(ids)
    expect(res).toEqual({ ok: false, error: `Restored 50, then stopped: ${PERIOD_COPY}` })
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logAuditEvent).mock.calls[0][0]).toMatchObject({
      action: 'sa_soundoff.restore',
      metadata: { count: 50, ids: ids.slice(0, 50), partial: true },
    })
  })

  it('a successful full restore still audits once with the full count (no partial flag)', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    expect(await restoreSoundoffs(['a', 'b'])).toEqual({ ok: true, count: 2 })
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(logAuditEvent).mock.calls[0][0]).toMatchObject({ metadata: { count: 2, ids: ['a', 'b'] } })
    expect((vi.mocked(logAuditEvent).mock.calls[0][0] as { metadata: object }).metadata).not.toHaveProperty('partial')
  })
})

describe('admin/owner soft-delete (planet-sports SP inspections)', () => {
  it('admin deletes any rows', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'admin-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['admin'], status: 'active' } })
    ownerStub = { a: 'someone', b: 'else' }
    expect(await softDeleteInspectionsPsSp(['a', 'b'])).toEqual({ ok: true, count: 2, skipped: 0 })
  })
  it('owner deletes only their own; others skipped', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1', theirs: 'sa-2' }
    expect(await softDeleteInspectionsPsSp(['mine', 'theirs'])).toEqual({ ok: true, count: 1, skipped: 1 })
  })
  it('restore is super-admin gated', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, userId: 'u1' })
    expect(await restoreInspectionsPsSp(['a'])).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
  })
})

describe('admin/owner soft-delete (other-detachment inspections)', () => {
  it('owner deletes only their own; others skipped', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1', theirs: 'sa-2' }
    expect(await softDeleteInspectionsDet(['mine', 'theirs'])).toEqual({ ok: true, count: 1, skipped: 1 })
  })
  it('restore is super-admin gated', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, userId: 'u1' })
    expect(await restoreInspectionsDet(['a'])).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
  })
})

describe('admin/owner soft-delete (planet-sports other-detachment inspections)', () => {
  it('owner deletes only their own; others skipped', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
    ownerStub = { mine: 'sa-1', theirs: 'sa-2' }
    expect(await softDeleteInspectionsPsDet(['mine', 'theirs'])).toEqual({ ok: true, count: 1, skipped: 1 })
  })
  it('restore is super-admin gated', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: false, userId: 'u1' })
    expect(await restoreInspectionsPsDet(['a'])).toEqual({ ok: false, error: 'Forbidden — Super Admin only.' })
  })
})

// The three inspection list pages moved under the Sound-off & Inspection tabs;
// a restore must refresh THEIR new addresses (a stale list would keep hiding
// the restored row until the next navigation-free reload).
describe('restore refreshes the moved inspection list pages', () => {
  const TRASH_PATH = '/dashboard/admin/reports-trash'
  const cases = [
    ['McDonald\'s inspections', restoreInspections, INSPECTION_LIST_PATH.mcdo],
    ['Planet Sports inspections', restoreInspectionsPsSp, INSPECTION_LIST_PATH.planet_sports],
    ['Planet Sports detachment inspections', restoreInspectionsPsDet, INSPECTION_LIST_PATH.planet_sports_det],
  ] as const

  it.each(cases)('%s -> revalidates the new list path and the trash page', async (_label, restore, listPath) => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'super-1' })
    expect(await restore(['a'])).toEqual({ ok: true, count: 1 })
    const paths = vi.mocked(revalidatePath).mock.calls.map((c) => c[0])
    expect(paths).toEqual([listPath, TRASH_PATH])
  })
})

// Owner decision 2026-10-06: a supervisor who is not also an SA may not delete
// McDonald's / Planet Sports / generic Other-Detachments inspections, even their
// own row. Every real SA also carries `supervisor`, so SAs keep today's rule: own
// rows only. The sound-off kinds are not narrowed.
describe('soft-delete narrowing: supervisors who are not SAs (4 SA inspection kinds)', () => {
  const NARROWED = [
    ["McDonald's SP", softDeleteInspections],
    ['Planet Sports SP', softDeleteInspectionsPsSp],
    ['Planet Sports DET', softDeleteInspectionsPsDet],
    ['Other Detachments (DET)', softDeleteInspectionsDet],
  ] as const
  const signIn = (id: string, roles: string[]) => {
    getUser.mockResolvedValue({ data: { user: { id } } })
    profileRoles.mockResolvedValue({ data: { roles, status: 'active' } })
  }

  describe.each(NARROWED)('%s', (_label, del) => {
    it('refuses a pure supervisor, even for their own row', async () => {
      signIn('sup-1', ['supervisor'])
      ownerStub = { mine: 'sup-1' }
      expect(await del(['mine'])).toEqual({ ok: false, error: 'Not allowed.' })
      expect(lastUpdate).toBeNull()
    })
    it('lets an SA-shaped profile delete its own row and skips the others', async () => {
      signIn('sa-1', ['guard', 'supervisor', 'sa'])
      ownerStub = { mine: 'sa-1', theirs: 'sa-2' }
      expect(await del(['mine', 'theirs'])).toEqual({ ok: true, count: 1, skipped: 1 })
    })
    it('lets the admin tier delete any row', async () => {
      signIn('admin-1', ['admin'])
      ownerStub = { a: 'x', b: 'y' }
      expect(await del(['a', 'b'])).toEqual({ ok: true, count: 2, skipped: 0 })
    })
  })

  it('does not narrow the sound-off kind', async () => {
    signIn('sup-1', ['supervisor'])
    ownerStub = { mine: 'sup-1' }
    expect(await softDeleteSoundoffs(['mine'])).toEqual({ ok: true, count: 1, skipped: 0 })
  })
})

// Fable F1: the inspection kinds credited to SA payroll must not let a NON-admin drop hours from a settled period by trashing a visit.
describe('owner Trash of payroll-credited inspections inside a settled period', () => {
  // The stub row is sa_id 'emp-1', filed 2026-05-10 03:00Z (11:00 PHT); the settled window is 2026-05-01..2026-05-15.
  const WINDOW = { saId: 'emp-1', periodCode: '0926', startDate: '2026-05-01', endDate: '2026-05-15' }
  const asSa = () => {
    getUser.mockResolvedValue({ data: { user: { id: 'sa-1' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['sa'], status: 'active' } })
  }
  const KINDS = [
    ['inspection_det', softDeleteInspectionsDet], ['inspection_ps_det', softDeleteInspectionsPsDet],
    ['inspection (SP)', softDeleteInspections], ['inspection_ps_sp', softDeleteInspectionsPsSp],
  ] as const

  it.each(KINDS)('%s: a DATED visit inside a settled period is refused (period code, code payroll_submitted), nothing is written', async (_k, fn) => {
    asSa(); ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = [WINDOW]
    expect(await fn(['mine'])).toEqual({ ok: false, error: ownSubmittedChangeMessage('0926'), code: 'payroll_submitted' })
    expect(lastUpdate).toBeNull()
  })
  it.each(KINDS)('%s: the same visit in an OPEN period is trashed', async (_k, fn) => {
    asSa(); ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = []
    expect(await fn(['mine'])).toMatchObject({ ok: true, count: 1 })
  })
  it.each(KINDS)('%s: a dated row is keyed on visit_date, not on when it was filed (filed inside the window, visit dated before it: allowed; the reverse: refused)', async (_k, fn) => {
    asSa(); ownerStub = { mine: 'sa-1' }; submittedWindows = [WINDOW]
    visitDateStub = { mine: '2026-04-30' }
    expect(await fn(['mine'])).toMatchObject({ ok: true, count: 1 })
    visitDateStub = { mine: '2026-05-01' }
    expect(await fn(['mine'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
  })
  it('a legacy SP row (no visit_date) is keyed on submitted_at; an undated det row is trashed regardless', async () => {
    asSa(); ownerStub = { mine: 'sa-1' }; submittedWindows = [WINDOW]
    expect(await softDeleteInspections(['mine'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
    expect(await softDeleteInspectionsDet(['mine'])).toMatchObject({ ok: true, count: 1 })
  })
  it.each([['inspection (SP)', softDeleteInspections], ['inspection_ps_sp', softDeleteInspectionsPsSp]] as const)('%s: a legacy row filed just after a period boundary is keyed on its START (filed minus time spent, 60 when missing), as the ledger credits it', async (_k, fn) => {
    // Filed 2026-05-16 00:20 PHT; started 23:20 on the 15th, inside the settled 05-01..05-15 period. Keying on the filing day would let the SA trash it.
    asSa(); ownerStub = { mine: 'sa-1' }; submittedWindows = [WINDOW]
    filedStub = { mine: { submitted_at: '2026-05-15T16:20:00Z', time_spent_mins: 60 } }
    expect(await fn(['mine'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
    filedStub = { mine: { submitted_at: '2026-05-15T16:20:00Z', time_spent_mins: null } }
    expect(await fn(['mine'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
    filedStub = { mine: { submitted_at: '2026-05-15T16:20:00Z', time_spent_mins: 10 } }
    expect(await fn(['mine'])).toMatchObject({ ok: true, count: 1 })
  })
  it.each(KINDS)('%s: the own rows of an SA are moved by the locked RPC (table + own ids + actor), never by a plain UPDATE', async (_k, fn) => {
    // Failure caught: the plain service-role UPDATE holds no per-SA payroll lock and the det guard exempts service_role, so a Trash could
    // race the SA's own Submit and drop an inspection a submitted payroll was built from.
    asSa(); ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = []
    expect(await fn(['mine'])).toMatchObject({ ok: true, count: 1 })
    expect(rpcCalls).toHaveLength(1)
    expect(rpcCalls[0]).toMatchObject({ fn: 'trash_own_sa_inspections_guarded', args: { p_actor: 'sa-1', p_ids: ['mine'] } })
    expect(lastUpdate).toBeNull()
  })
  it.each(KINDS)('%s: a settled period found by the RPC under the lock (the Submit landed after the pre-check) refuses with the period', async (_k, fn) => {
    asSa(); ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = []
    rpcReply = { data: { status: 'submitted_window', periods: ['0926'] }, error: null }
    expect(await fn(['mine'])).toEqual({ ok: false, error: ownSubmittedChangeMessage('0926'), code: 'payroll_submitted' })
    expect(lastUpdate).toBeNull()
  })
  it('an RPC error or an unknown reply fails closed (payroll_unknown), nothing reported moved', async () => {
    asSa(); ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = []
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpcReply = { data: null, error: { message: 'boom' } }
    expect(await softDeleteInspectionsDet(['mine'])).toMatchObject({ ok: false, code: 'payroll_unknown' })
    rpcReply = { data: { status: 'something_else' }, error: null }
    expect(await softDeleteInspectionsDet(['mine'])).toMatchObject({ ok: false, code: 'payroll_unknown' })
    err.mockRestore()
  })
  it('an admin is not routed through the RPC (admins are exempt from the lock)', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'adm' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['super_admin', 'admin'], status: 'active' } })
    ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }
    expect(await softDeleteInspectionsDet(['mine'])).toMatchObject({ ok: true, count: 1 })
    expect(rpcCalls).toHaveLength(0)
  })
  it('one locked row in a mixed batch refuses the whole batch', async () => {
    asSa(); ownerStub = { a: 'sa-1', b: 'sa-1' }; visitDateStub = { a: '2026-04-20', b: '2026-05-12' }; submittedWindows = [WINDOW]
    lastUpdate = null
    expect(await softDeleteInspectionsDet(['a', 'b'])).toMatchObject({ ok: false, code: 'payroll_submitted' })
    expect(lastUpdate).toBeNull()
  })
  it('an admin is exempt (no window read)', async () => {
    getUser.mockResolvedValue({ data: { user: { id: 'adm' } } })
    profileRoles.mockResolvedValue({ data: { roles: ['super_admin', 'admin'], status: 'active' } })
    ownerStub = { mine: 'sa-1' }; visitDateStub = { mine: '2026-05-12' }; submittedWindows = [WINDOW]
    expect(await softDeleteInspectionsDet(['mine'])).toMatchObject({ ok: true, count: 1 })
  })
})

describe('purge (UIR) — storage cleanup and the count follow the rows actually deleted (#2853)', () => {
  // Failure caught: a stale Trash tab names a report that was restored meanwhile. The purge only deletes trashed rows, but the media read took every
  // requested id, so the restored (live) report's photos were removed from storage and the toast / audit count claimed it was purged too.
  it('a purge naming one trashed and one live report removes only the trashed report\'s photos and counts 1', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = {
      trashed: { deleted_at: '2026-05-02T00:00:00Z', photo_urls: ['trashed/a.jpg'] },
      live: { deleted_at: null, photo_urls: ['live/b.jpg'] },
    }
    expect(await purgeUirs(['trashed', 'live'])).toEqual({ ok: true, count: 1 })
    expect(storageRemoved.flat()).toEqual(['trashed/a.jpg'])
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({ action: 'uir.purge', metadata: expect.objectContaining({ count: 1, ids: ['trashed'], media_removed: 1 }) }))
    expect(purgeTable.live).toBeDefined()
  })
})

describe('purge (UIR) — a chunk that fails part-way still cleans up what the earlier chunks deleted', () => {
  // Failure caught: purge of 60 reports (chunks of 50) where chunk 2 errors. Chunk 1's rows are already hard-deleted, but the old early return skipped the
  // storage cleanup (orphaned photos), the purge audit and the Trash revalidate, and showed the database's raw error text to the user.
  const ids = Array.from({ length: 60 }, (_, i) => `r${i}`)
  const trashed = () => Object.fromEntries(ids.map((id) => [id, { deleted_at: '2026-05-02T00:00:00Z', photo_urls: [`${id}/a.jpg`] }]))

  it('a failure on chunk 2 removes chunk 1\'s photos, audits it as partial, revalidates, and shows fixed text', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = trashed()
    purgeErrors = [null, { code: '57014', message: 'boom secret' }]
    const res = await purgeUirs(ids)
    expect(res.ok).toBe(false)
    const error = (res as { error: string }).error
    expect(error).toContain('Deleted 50 permanently, then stopped: ')
    expect(error).not.toContain('boom secret')
    expect(storageRemoved.flat()).toEqual(ids.slice(0, 50).map((id) => `${id}/a.jpg`))
    // A claim holds its lock slots for the whole call, so a guard's save waits behind a big one: at most 20 names each.
    expect(claimCalls.map((c) => c.length)).toEqual([20, 20, 20, 20, 20])
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({
      action: 'uir.purge',
      metadata: expect.objectContaining({ count: 50, ids: ids.slice(0, 50), media_removed: 50, partial: true }),
    }))
    expect(vi.mocked(revalidatePath)).toHaveBeenCalledWith('/dashboard/admin/reports-trash')
    expect(console.error).toHaveBeenCalledWith('[reports-trash] purge failed', { kind: 'uir', code: '57014' })
  })

  // Failure caught: supabase-js resolves storage errors instead of throwing, so the audit counted every requested path as removed (media_removed: 50)
  // while the bucket still held all of them, and the deleted rows no longer name the paths to retry.
  it.each(['error', 'throw'] as const)('storage cleanup that %s is not audited as removed: media_removed 0, media_failed 50', async (mode) => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = trashed()
    purgeErrors = [null, { code: '57014', message: 'boom secret' }]
    storageMode = mode
    const res = await purgeUirs(ids)
    expect(res.ok).toBe(false)
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({
      action: 'uir.purge',
      metadata: expect.objectContaining({ count: 50, partial: true, media_removed: 0, media_failed: 50, media_deferred: 0 }),
    }))
  })

  // Failure caught: a photo the database kept claimed (storage did not delete it) is audited as removed.
  it('a photo the database did not finish is audited as failed: media_removed 1, media_failed 1', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = { r0: { deleted_at: '2026-05-02T00:00:00Z', photo_urls: ['r0/a.jpg', 'r0/b.jpg'] } }
    storageMode = 'first-only'
    finishCount = () => 1
    expect(await purgeUirs(['r0'])).toEqual({ ok: true, count: 1 })
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({
      action: 'uir.purge',
      metadata: expect.objectContaining({ count: 1, media_removed: 1, media_failed: 1, media_deferred: 0 }),
    }))
  })

  it('a failure on the first chunk touches no storage, writes no audit, and shows fixed text', async () => {
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = trashed()
    purgeErrors = [{ code: '57014', message: 'boom secret' }]
    const res = await purgeUirs(ids)
    expect(res).toEqual({ ok: false, error: 'Delete failed — check your connection and try again.' })
    expect(storageRemoved).toEqual([])
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })
})

describe('purge: photos are removed only through the retirement claim', () => {
  const trashedRow = (photo_urls: string[], more: { video_urls?: string[]; cctv_form_url?: string } = {}) => ({ deleted_at: '2026-05-02T00:00:00Z', photo_urls, ...more })
  const audited = (metadata: Record<string, unknown>) =>
    expect(vi.mocked(logAuditEvent)).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining(metadata) }))
  beforeEach(() => {
    vi.mocked(logAuditEvent).mockClear()
    getAdminAccess.mockResolvedValue({ isSuperAdmin: true, userId: 'u1' })
    purgeTable = { r0: trashedRow(['uir/a.jpg', 'uir/b.jpg']) }
  })

  // Failure caught: the purge of one report removes a photo another report still shows (the claim refuses it and the purge removes it anyway).
  it('a photo the claim did not return (still in use elsewhere) is never removed: it is deferred', async () => {
    claimReply = () => ({ data: ['uir/a.jpg'], error: null })
    expect(await purgeUirs(['r0'])).toEqual({ ok: true, count: 1 })
    expect(storageRemoved).toEqual([['uir/a.jpg']])
    audited({ media_removed: 1, media_failed: 0, media_deferred: 1 })
    expect(cleanupLog).toEqual([{ folder: 'trash/uir', deleted_count: 1, deleted_bytes: null }])   // size unknown, not zero
  })

  // Failure caught: the owner's off switch (or a switch that cannot be read) does not stop the purge from removing files.
  it.each([
    ['off', { data: { enabled: false }, error: null }],
    ['missing', { data: null, error: null }],
    ['unreadable', { data: null, error: { message: 'boom' } }],
  ] as const)('switch %s: the rows are purged, nothing is claimed or removed, all deferred', async (_label, reply) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    switchReply = reply
    expect(await purgeUirs(['r0'])).toEqual({ ok: true, count: 1 })
    expect(claimCalls).toEqual([])
    expect(storageRemoved).toEqual([])
    audited({ media_removed: 0, media_failed: 0, media_deferred: 2 })
    err.mockRestore()
  })

  // Failure caught: a claim the database refuses or cancels fails the purge (rows already deleted, the admin told it did not work).
  it('a claim error leaves the purge successful and removes nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    claimReply = () => ({ data: null, error: { code: '57014', message: 'canceled' } })
    expect(await purgeUirs(['r0'])).toEqual({ ok: true, count: 1 })
    expect(storageRemoved).toEqual([])
    audited({ media_removed: 0, media_failed: 0, media_deferred: 2 })
    err.mockRestore()
  })

  // Failure caught: a large purge keeps claiming until the action times out, so the admin sees a failure for rows already deleted.
  it('no new claim starts once the 10 s budget is spent: the rest is deferred, never removed', async () => {
    purgeTable = { r0: trashedRow(Array.from({ length: 25 }, (_, i) => `uir/${i}.jpg`)) }
    let t = 1_000_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => t)
    claimReply = (names) => { t += 11_000; return { data: names.filter((n) => !n.endsWith('.thumb.jpg')), error: null } }
    expect(await purgeUirs(['r0'])).toEqual({ ok: true, count: 1 })
    clock.mockRestore()
    expect(claimCalls).toHaveLength(1)
    expect(storageRemoved.flat()).toHaveLength(10)
    audited({ media_removed: 10, media_failed: 0, media_deferred: 15 })
  })

  // Failure caught: a video of a purged incident is never cleaned up, is claimed as a photo (or with thumbnail names), or a photo stored as an app link is skipped.
  it('an incident purge claims its photos and, in the videos bucket, its videos', async () => {
    purgeTable = {
      c0: trashedRow(['/media/photos/incidents/u/p.jpg'], {
        video_urls: ['incidents/video/u/v.mp4', 'https://x.supabase.co/storage/v1/object/public/videos/incidents/video/u/w.mp4'],
        cctv_form_url: 'https://x.supabase.co/storage/v1/object/public/photos/incidents/cctv/u/f.jpg',
      }),
    }
    expect(await purgeIncidents(['c0'])).toEqual({ ok: true, count: 1 })
    expect(storageRemoved).toEqual([['incidents/u/p.jpg', 'incidents/cctv/u/f.jpg'], ['incidents/video/u/v.mp4', 'incidents/video/u/w.mp4']])
    expect(claimBuckets).toEqual(['photos', 'videos'])
    expect(claimCalls[1]).toEqual(['incidents/video/u/v.mp4', 'incidents/video/u/w.mp4'])
    audited({ media_removed: 4, media_failed: 0, media_deferred: 0 })
    expect(cleanupLog).toContainEqual({ folder: 'trash/videos/incidents', deleted_count: 2, deleted_bytes: null })
  })

  // Failure caught: a video another incident still names is removed because the purge removes what it asked for, not what the claim returned.
  it('a video the claim did not return stays and is deferred', async () => {
    purgeTable = { c0: trashedRow([], { video_urls: ['incidents/video/u/v.mp4'] }) }
    claimReply = () => ({ data: [], error: null })
    expect(await purgeIncidents(['c0'])).toEqual({ ok: true, count: 1 })
    expect(claimBuckets).toEqual(['videos'])
    expect(storageRemoved).toEqual([])
    audited({ media_removed: 0, media_failed: 0, media_deferred: 1 })
  })
})
