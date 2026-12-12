import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { SYSTEM_FILED_IMPORT_NOTES_REFUSAL } from '@/lib/movements/system-filed'

// Edit and delete of a return the roster import filed (D7h, friendly first line; the database trigger
// is the hard line). Guarded columns (type, detachment) and DELETE are refused with the fixed text;
// notes, effective date and the other free fields stay editable. The writes are the gm_edit_movement / gm_delete_movement rpcs (#2900):
// `updates` holds each edit's patch, `deletes` counts delete calls, and any direct table write fails the test.

const m = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  updates: [] as unknown[],
  deletes: 0,
  direct: [] as string[],
  access: { isSuperAdmin: true, canAct: true } as Record<string, unknown>,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/status-transitions', () => ({ transitionMovement: vi.fn(), statusForMovement: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => m.access), canViewSection: vi.fn(), canEditSection: vi.fn(),
  canActOnAutoFiledResignation: (a: { canAct?: boolean } | null) => !!a?.canAct,
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: { movement: {} } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    storage: { from: () => ({ remove: async () => ({}) }) },
    rpc: async (name: string, args: { p_patch?: unknown }) => {
      if (name === 'gm_edit_movement') { m.updates.push(args.p_patch); return { data: { status: 'updated' }, error: null, status: 200 } }
      if (name === 'gm_delete_movement') { m.deletes++; return { data: { status: 'deleted', photo_urls: [] }, error: null, status: 200 } }
      return { data: null, error: { code: 'XX000' }, status: 500 }
    },
    from: () => {
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(res)
          if (prop === 'update' || prop === 'delete' || prop === 'insert' || prop === 'upsert') return () => { m.direct.push(String(prop)); return o }
          if (prop === 'maybeSingle') return () => Promise.resolve({ data: m.row, error: null })
          return () => o
        },
      })
      return o
    },
  }),
}))

import { deleteMovementReport, updateMovementReport, updateMovementTypedFields, updateReviewerNotes } from '../actions'

const REFUSAL = 'Recorded by the roster import — correct the roster sheet instead.'
const IMPORT_NOTES = 'Auto-filed by roster reseed — sheet moved status on_sick_leave → on_duty'

const importReturn = {
  movement_type: 'assignment_order', review_status: 'acknowledged', detachment_id: 'd1',
  submitted_by: SYSTEM_ACTOR_ID, notes: IMPORT_NOTES,
}

function form(fields: Record<string, string>) {
  const f = new FormData()
  for (const [k, v] of Object.entries(fields)) f.set(k, v)
  return f
}
const fullEdit = (over: Record<string, string> = {}) =>
  form({ id: 'mv1', movement_type: 'assignment_order', detachment_id: 'd1', effective_date: '2026-11-05', expected_return: '', notes: IMPORT_NOTES, reviewer_notes: '', ...over })

beforeEach(() => {
  m.row = { ...importReturn }
  m.updates.length = 0
  m.deletes = 0
  m.direct.length = 0
  m.access = { isSuperAdmin: true, canAct: true }
})

afterEach(() => { expect(m.direct).toEqual([]) })

describe('updateMovementReport on a roster-import return', () => {
  it('refuses a changed detachment', async () => {
    expect(await updateMovementReport(fullEdit({ detachment_id: 'd2' }))).toEqual({ ok: false, error: REFUSAL })
    expect(m.updates).toEqual([])
  })

  it('refuses a changed movement type', async () => {
    expect(await updateMovementReport(fullEdit({ movement_type: 'on_duty_borrowed' }))).toEqual({ ok: false, error: REFUSAL })
    expect(m.updates).toEqual([])
  })

  it('allows a notes edit (guarded values re-sent unchanged)', async () => {
    const r = await updateMovementReport(fullEdit({ notes: `${IMPORT_NOTES} — checked by HR` }))
    expect(r).toEqual({ ok: true })
    expect(m.updates).toHaveLength(1)
  })

  it('refuses a notes edit that removes the roster-import marker from the start, with the fixed text', async () => {
    for (const notes of ['checked by HR', '', `HR: ${IMPORT_NOTES}`]) {
      expect(await updateMovementReport(fullEdit({ notes }))).toEqual({ ok: false, error: SYSTEM_FILED_IMPORT_NOTES_REFUSAL })
    }
    expect(m.updates).toEqual([])
  })

  it('a person\'s own AO may have its notes rewritten freely (control)', async () => {
    m.row = { ...importReturn, submitted_by: 'user-1' }
    expect(await updateMovementReport(fullEdit({ notes: 'rewritten' }))).toEqual({ ok: true })
  })

  it('allows an effective_date edit (re-dating makes the return exact)', async () => {
    const r = await updateMovementReport(fullEdit({ effective_date: '2026-11-04' }))
    expect(r).toEqual({ ok: true })
    expect(m.updates).toHaveLength(1)
  })

  it("the import's out-movement (a leave) can change detachment as before", async () => {
    m.row = { ...importReturn, movement_type: 'on_sick_leave' }
    expect(await updateMovementReport(fullEdit({ movement_type: 'on_sick_leave', detachment_id: 'd2' }))).toEqual({ ok: true })
  })
})

describe('updateMovementTypedFields on a roster-import return', () => {
  it('refuses a changed detachment', async () => {
    expect(await updateMovementTypedFields(form({ id: 'mv1', detachmentId: 'd2' }))).toEqual({ ok: false, error: REFUSAL })
    expect(m.updates).toEqual([])
  })

  it('refuses notes that drop the marker, and leaves notes alone when the form does not send them', async () => {
    expect(await updateMovementTypedFields(form({ id: 'mv1', detachmentId: 'd1', notes: 'checked' }))).toEqual({
      ok: false,
      error: SYSTEM_FILED_IMPORT_NOTES_REFUSAL,
    })
    expect(m.updates).toEqual([])
    expect(await updateMovementTypedFields(form({ id: 'mv1', detachmentId: 'd1', aoShift: 'DS' }))).toEqual({ ok: true })
  })

  it('allows notes and AO fields, and an unchanged detachment', async () => {
    const r = await updateMovementTypedFields(form({ id: 'mv1', detachmentId: 'd1', notes: `${IMPORT_NOTES} — checked`, aoShift: 'DS' }))
    expect(r).toEqual({ ok: true })
    expect(m.updates).toHaveLength(1)
  })
})

describe('deleteMovementReport on a roster-import return', () => {
  it('is refused with the fixed text and deletes nothing', async () => {
    expect(await deleteMovementReport('mv1')).toEqual({ ok: false, error: REFUSAL })
    expect(m.deletes).toBe(0)
  })

  it('a real movement is still deletable (control)', async () => {
    m.row = { ...importReturn, submitted_by: 'user-1' }
    expect(await deleteMovementReport('mv1')).toEqual({ ok: true })
    expect(m.deletes).toBe(1)
  })
})

// An auto-filed Resignation (#2607): Discipline / Deployment staff only. An HR-classified admin must be refused BEFORE any write reaches the
// database (the row guard would refuse too, but the answer must be the fixed sentence and cost no write); delete is refused for everyone.
describe('an auto-filed Resignation (the nightly run)', () => {
  const ACTOR = 'Only Discipline or Deployment staff can act on an auto-filed Resignation.'
  const LOCKED = 'Filed automatically from the resignation letter: only Acknowledge or Cancel apply, and the guard, type and filer stay as filed.'
  const RUN_NOTES = 'Auto-filed: last working day passed (11 Dec 2026) with no Resignation movement. From the resignation letter; Discipline or Deployment to acknowledge.'
  const auto = { movement_type: 'resigned', review_status: 'pending', detachment_id: 'd1', submitted_by: SYSTEM_ACTOR_ID, notes: RUN_NOTES }
  const edit = (over: Record<string, string> = {}) =>
    form({ id: 'mv1', movement_type: 'resigned', detachment_id: 'd1', effective_date: '2026-12-11', expected_return: '', notes: RUN_NOTES, reviewer_notes: '', ...over })
  beforeEach(() => { m.row = { ...auto } })

  it('a viewer who may not act is refused on edit, typed fields and reviewer notes, with no write', async () => {
    m.access = { isSuperAdmin: false, canAct: false }
    expect(await updateMovementReport(edit())).toEqual({ ok: false, error: ACTOR })
    expect(await updateMovementTypedFields(form({ id: 'mv1', notes: RUN_NOTES }))).toEqual({ ok: false, error: ACTOR })
    expect(await updateReviewerNotes('mv1', 'looks fine')).toEqual({ ok: false, error: ACTOR })
    expect(m.updates).toEqual([])
  })

  it('staff who may act can edit the date and site, but never the type, and never drop the run\'s note prefix', async () => {
    expect(await updateMovementReport(edit({ effective_date: '2026-12-10', detachment_id: 'd2' }))).toEqual({ ok: true })
    expect(m.updates).toHaveLength(1)
    expect(await updateMovementReport(edit({ movement_type: 'dismissed' }))).toEqual({ ok: false, error: LOCKED })
    expect(await updateMovementReport(edit({ notes: 'checked' }))).toEqual({ ok: false, error: LOCKED })
    expect(m.updates).toHaveLength(1)
    expect(await updateReviewerNotes('mv1', 'looks fine')).toEqual({ ok: true })
  })

  it('delete is refused for everyone, even a super admin, without a write', async () => {
    expect(await deleteMovementReport('mv1')).toEqual({ ok: false, error: LOCKED })
    expect(m.deletes).toBe(0)
  })

  it('a person\'s Resignation is untouched by all of this (control)', async () => {
    m.row = { ...auto, submitted_by: 'user-1' }
    m.access = { isSuperAdmin: false, canAct: false }
    expect(await updateMovementReport(edit({ notes: 'rewritten' }))).toEqual({ ok: true })
  })
})
