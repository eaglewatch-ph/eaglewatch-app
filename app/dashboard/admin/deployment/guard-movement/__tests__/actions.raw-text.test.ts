import { beforeEach, describe, expect, it, vi } from 'vitest'

// The guard-movement actions must never hand database / PostgREST text back to the screen (hard rules h34 / h14): the AO-style filing's
// has_blocking_tag check and deleteMovementReport return fixed copy, and the code goes to a constant-message console.error.
const SECRET = 'relation "secret_table" does not exist'

const m = vi.hoisted(() => ({
  blockRpc: { data: null as unknown, error: { message: 'relation "secret_table" does not exist', code: '42P01' } as unknown },
  deleteResult: { data: null as unknown, error: { message: 'relation "secret_table" does not exist', code: '23503' } as unknown, status: 409 as number },
  deleted: false,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  directWrites: [] as string[],
  updateResult: { data: null as unknown, error: null as unknown, status: 200 as number },
  extendResult: { data: 'extended' as unknown, error: null as unknown, status: 200 as number },
  rereadResult: { data: null as unknown, error: null as unknown },
  preRead: { data: null as unknown, error: null as unknown },
  audit: vi.fn(async (..._a: unknown[]) => undefined),
  reval: vi.fn((..._a: unknown[]) => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => m.reval(...a) }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isSuperAdmin: true })), canViewSection: vi.fn(), canEditSection: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => m.blockRpc }) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => m.audit(...a),
  AUDIT_ACTIONS: { movement: { delete: 'movement.delete', update: 'movement.update', borrowed_extend: 'movement.borrowed_extend' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    // The edit and delete writes are the two database functions (#2900); a direct table write is recorded so a test can prove none happens.
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpcCalls.push({ name, args })
      if (name === 'gm_delete_movement') { m.deleted = true; return m.deleteResult }
      if (name === 'gm_extend_borrowed_return') return m.extendResult
      return m.updateResult
    },
    from: (table: string) => {
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => Promise.resolve({ data: { status: 'active', roles: ['admin'] }, error: null }).then(res)
          }
          if (prop === 'update' || prop === 'delete' || prop === 'insert' || prop === 'upsert') return () => { m.directWrites.push(`${table}.${String(prop)}`); return o }
          if (prop === 'maybeSingle') {
            return () => {
              // The caller's own profiles row: the admin gate reads roles with status, and only an 'active' profile acts on them.
              if (table === 'profiles') return Promise.resolve({ data: { roles: ['admin'], status: 'active' }, error: null })
              // A read after the delete rpc is the settle re-read.
              if (m.deleted) return Promise.resolve(m.rereadResult)
              return Promise.resolve(m.preRead)
            }
          }
          return () => o
        },
      })
      return o
    },
  }),
}))

import { createAOLikeMovement, deleteMovementReport, extendBorrowedReturn, updateMovementReport, updateMovementTypedFields, updateReviewerNotes } from '../actions'
import { BLOCKING_TAG_CHECK_FAILED } from '@/lib/movements/status-transitions'

const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

const DEFAULT_PRE_READ = {
  roles: ['admin'], status: 'on_duty', movement_type: 'assignment_order', review_status: 'pending',
  detachment_id: 'd1', submitted_by: 'u1', notes: 'n', photo_urls: ['a', 'b'],
}

beforeEach(() => {
  consoleError.mockClear()
  m.deleted = false; m.rpcCalls.length = 0; m.directWrites.length = 0
  m.audit.mockClear(); m.reval.mockClear()
  m.updateResult = { data: null, error: null, status: 200 }
  m.rereadResult = { data: null, error: null }
  m.extendResult = { data: 'extended', error: null, status: 200 }
  m.preRead = { data: { ...(DEFAULT_PRE_READ as object) }, error: null }
  m.deleteResult = { data: null, error: { message: 'relation "secret_table" does not exist', code: '23503' }, status: 409 }
})

function typedForm() {
  const f = new FormData()
  f.set('id', 'mv-1'); f.set('detachmentId', 'd1'); f.set('notes', 'hello')
  return f
}
function reportForm() {
  const f = new FormData()
  for (const [k, v] of Object.entries({ id: 'mv-1', movement_type: 'assignment_order', detachment_id: 'd1', effective_date: '2026-11-05' })) f.set(k, v)
  return f
}
const edits: Array<[string, () => Promise<{ ok: boolean; error?: string; uncertain?: true }>]> = [
  ['updateMovementTypedFields', () => updateMovementTypedFields(typedForm())],
  ['updateMovementReport', () => updateMovementReport(reportForm())],
]

function aoForm() {
  const f = new FormData()
  for (const [k, v] of Object.entries({
    guardId: 'g1', detachmentId: 'd1', movementType: 'assignment_order', reportDate: '2026-10-09', reportTime: '08:00', shift: 'DS',
  })) f.set(k, v)
  return f
}

describe('guard-movement actions never return database text', () => {
  it('createAOLikeMovement: a failed has_blocking_tag check returns the fixed copy and logs a constant message with the code', async () => {
    const res = await createAOLikeMovement(aoForm())
    expect(res).toEqual({ ok: false, error: BLOCKING_TAG_CHECK_FAILED })
    expect(JSON.stringify(res)).not.toContain(SECRET)
    expect(consoleError).toHaveBeenCalledWith('[movements] blocking-tag check failed', { guardId: 'g1', code: '42P01' })
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(SECRET)
  })

  it('deleteMovementReport: a failed delete returns a fixed sentence and logs a constant message with the code', async () => {
    const res = await deleteMovementReport('mv-1')
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res)).not.toContain(SECRET)
    expect(res).toEqual({ ok: false, error: 'Could not delete the movement report — nothing was changed. Try again.' })
    expect(consoleError).toHaveBeenCalledWith('[movements] delete failed', { movementId: 'mv-1', code: '23503' })
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(SECRET)
  })

  // #2014 R2-B1: postgrest-js resolves a dropped connection / gateway 5xx as { error: { code: '' }, status: 0 | 5xx }; the DELETE may have
  // committed, so the copy must not promise nothing changed, and the result is flagged uncertain so the client repaints once.
  it.each([
    ['a lost response (status 0, no code)', { message: SECRET, code: '' }, 0],
    ['a gateway 5xx with no code', { message: SECRET, code: '' }, 502],
    ['a connection-class code', { message: SECRET, code: '08006' }, 503],
  ])('deleteMovementReport: %s returns outcome-unknown copy, flagged uncertain', async (_n, error, status) => {
    m.deleteResult = { data: null, error, status }
    // The settle re-read cannot answer either (#2124): the outcome stays unknown.
    m.rereadResult = { data: null, error: { message: SECRET, code: '' } }
    const res = await deleteMovementReport('mv-1')
    expect(res).toEqual({
      ok: false,
      uncertain: true,
      error: "We couldn't confirm the movement report was deleted. Refresh the page to check before trying again.",
    })
    expect(JSON.stringify(res)).not.toContain(SECRET)
    expect(JSON.stringify(res)).not.toMatch(/nothing was changed/)
    expect(consoleError).toHaveBeenCalledWith('[movements] delete failed', { movementId: 'mv-1', code: error.code })
  })

  // #2124: a lost response is settled by re-reading the row.
  describe('deleteMovementReport settles a lost response', () => {
    const lost = { data: null, error: { message: SECRET, code: '' }, status: 0 }

    it('row gone: treated as deleted, audited with the lost_response marker, revalidated only when opted in', async () => {
      m.deleteResult = lost
      const res = await deleteMovementReport('mv-1', { revalidate: true })
      expect(res).toEqual({ ok: true })
      expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
        action: 'movement.delete', resourceId: 'mv-1', metadata: { photo_count: 2, confirmed_after: 'lost_response' },
      }))
      expect(m.reval).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement')
    })

    it('row gone, no opt-in: no revalidate', async () => {
      m.deleteResult = lost
      expect(await deleteMovementReport('mv-1')).toEqual({ ok: true })
      expect(m.reval).not.toHaveBeenCalled()
      expect(m.audit).toHaveBeenCalledTimes(1)
    })

    // R1-F1: "gone" is only our delete when the pre-read saw the row.
    it('pre-read succeeded and found no row: already deleted / no access, not ours (no audit, no revalidate)', async () => {
      m.deleteResult = lost
      m.preRead = { data: null, error: null }
      expect(await deleteMovementReport('mv-1', { revalidate: true })).toEqual({
        ok: false, error: 'That movement report was already deleted or you no longer have access to it. Refresh the page.',
      })
      expect(m.audit).not.toHaveBeenCalled()
      expect(m.reval).not.toHaveBeenCalled()
    })

    it('pre-read errored: the outcome stays uncertain, nothing is inferred from the re-read', async () => {
      m.deleteResult = lost
      m.preRead = { data: null, error: { message: SECRET, code: '' } }
      const res = await deleteMovementReport('mv-1', { revalidate: true })
      expect(res).toEqual({
        ok: false,
        uncertain: true,
        error: "We couldn't confirm the movement report was deleted. Refresh the page to check before trying again.",
      })
      expect(m.audit).not.toHaveBeenCalled()
      expect(m.reval).not.toHaveBeenCalled()
    })

    it('pre-read saw the row and the re-read finds it gone: ours, with the marker and its photo_count', async () => {
      m.deleteResult = lost
      expect(await deleteMovementReport('mv-1')).toEqual({ ok: true })
      expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { photo_count: 2, confirmed_after: 'lost_response' } }))
    })

    // R1-B1: a re-read that still finds the row does not prove the DELETE failed (it may be in flight behind a lock).
    it('row still there: the delete may still be in flight, so outcome-unknown copy flagged uncertain and no audit', async () => {
      m.deleteResult = lost
      m.rereadResult = { data: { id: 'mv-1' }, error: null }
      const res = await deleteMovementReport('mv-1', { revalidate: true })
      expect(res).toEqual({
        ok: false,
        uncertain: true,
        error: "We couldn't confirm the movement report was deleted. Refresh the page to check before trying again.",
      })
      expect(JSON.stringify(res)).not.toMatch(/nothing was changed/)
      expect(m.audit).not.toHaveBeenCalled()
      expect(m.reval).not.toHaveBeenCalled()
    })

    it('a definite refusal is not settled as a delete even when the re-read would say gone', async () => {
      m.rereadResult = { data: null, error: null }
      expect((await deleteMovementReport('mv-1')).ok).toBe(false)
      expect(m.audit).not.toHaveBeenCalled()
    })
  })
})

describe('the three edit actions never return database text (#2108)', () => {
  const dbError = (code: string, message: string) => ({ code, message: `${message} ${SECRET}`, details: SECRET })

  it.each(edits)('%s: a CHECK refusal returns a fixed sentence, not the constraint text', async (_n, run) => {
    m.updateResult = { data: null, error: dbError('23514', 'violates check constraint "guard_movement_reports_desirable_check"'), status: 400 }
    const res = await run()
    expect(res.ok).toBe(false)
    expect(res.uncertain).toBeUndefined()
    expect(res.error).toMatch(/nothing was changed/)
    expect(JSON.stringify(res)).not.toMatch(/secret_table|_check|guard_movement_reports/)
    expect(consoleError).toHaveBeenCalledWith('[movements] edit failed', { movementId: 'mv-1', code: '23514' })
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(SECRET)
  })

  it.each(edits)('%s: a NOT NULL refusal names the field in user words', async (_n, run) => {
    m.updateResult = { data: null, error: dbError('23502', 'null value in column "detachment_id" violates not-null constraint'), status: 400 }
    const res = await run()
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/detachment is required/i)
    expect(JSON.stringify(res)).not.toMatch(/detachment_id|secret_table/)
  })

  it.each(edits)('%s: a lost response (status 0) is outcome-unknown copy flagged uncertain', async (_n, run) => {
    m.updateResult = { data: null, error: { message: SECRET, code: '' }, status: 0 }
    const res = await run()
    expect(res).toEqual({ ok: false, uncertain: true, error: "We couldn't confirm your changes were saved. Refresh the page to check before saving again." })
    expect(JSON.stringify(res)).not.toContain(SECRET)
  })

  it.each(edits)('%s: success is unchanged', async (_n, run) => {
    expect(await run()).toEqual({ ok: true })
  })

  it('updateReviewerNotes: a refused save returns the fixed remarks copy; a lost response is uncertain; success revalidates', async () => {
    m.updateResult = { data: null, error: dbError('XX000', 'boom'), status: 500 }
    expect(await updateReviewerNotes('mv-1', 'x')).toEqual({ ok: false, error: 'Could not save the remarks — nothing was changed. Try again.' })
    m.updateResult = { data: null, error: { message: SECRET, code: '' }, status: 0 }
    expect(await updateReviewerNotes('mv-1', 'x')).toEqual({
      ok: false, uncertain: true, error: "We couldn't confirm your remarks were saved. Refresh the page to check before saving again.",
    })
    expect(m.reval).not.toHaveBeenCalled()
    m.updateResult = { data: null, error: null, status: 200 }
    expect(await updateReviewerNotes('mv-1', 'x')).toEqual({ ok: true })
    expect(m.reval).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement')
  })
})

// The edit and delete writes moved from direct table writes to database functions (#2900 PR 1).
describe('the edit writes go through gm_edit_movement', () => {
  // Failure caught: the app still sending updated_at / edited_by in the patch. The function's positive allowlist refuses both
  // (22023 forbidden_key), so every legitimate edit would fail; and a direct table write would bypass its Deployment-edit check.
  it.each(edits)('%s: one gm_edit_movement call with the edited columns only, no direct table write', async (_n, run) => {
    expect(await run()).toEqual({ ok: true })
    expect(m.directWrites).toEqual([])
    expect(m.rpcCalls).toHaveLength(1)
    expect(m.rpcCalls[0].name).toBe('gm_edit_movement')
    expect(m.rpcCalls[0].args.p_id).toBe('mv-1')
    const patch = m.rpcCalls[0].args.p_patch as Record<string, unknown>
    expect(patch).not.toHaveProperty('updated_at')
    expect(patch).not.toHaveProperty('edited_by')
    expect(Object.keys(patch).length).toBeGreaterThan(0)
  })

  it('updateReviewerNotes sends only reviewer_notes', async () => {
    expect(await updateReviewerNotes('mv-1', 'x')).toEqual({ ok: true })
    expect(m.rpcCalls).toEqual([{ name: 'gm_edit_movement', args: { p_id: 'mv-1', p_patch: { reviewer_notes: 'x' } } }])
    expect(m.directWrites).toEqual([])
  })

  it('the audit event lists exactly the patched columns', async () => {
    await updateMovementReport(reportForm())
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { changed: ['movement_type', 'detachment_id', 'effective_date', 'expected_return', 'notes', 'reviewer_notes', 'exit_sub_reason', 'desirable', 'may_reapply'] },
    }))
  })

  // Failure caught: the function drops an exit_sub_reason it will not change on a void row (the row was cancelled between the action's read and the
  // call), yet the audit still lists it as changed. The audit takes the reply's `changed`.
  it('the audit lists the columns the function reports, not the keys sent', async () => {
    m.updateResult = { data: { status: 'updated', changed: ['detachment_id', 'effective_date', 'expected_return', 'movement_type', 'notes', 'reviewer_notes'], dropped: ['exit_sub_reason'] }, error: null, status: 200 }
    expect(await updateMovementReport(reportForm())).toEqual({ ok: true })
    const meta = (m.audit.mock.calls[0][0] as { metadata: { changed: string[] } }).metadata
    expect(meta.changed).not.toContain('exit_sub_reason')
    expect(meta.changed).toContain('notes')
  })

  // Failure caught (R2-B3): an exit-reason-only edit of a row cancelled between the action's read and the function's lock is dropped by the
  // function, yet the editor showed "Saved". The reply's `dropped` reaches the editor as a fixed sentence (uncertain: the panel repaints once).
  it('updateMovementTypedFields: a key the function dropped is reported, not shown as saved', async () => {
    m.preRead = { data: { ...(DEFAULT_PRE_READ as object), movement_type: 'resigned' }, error: null }
    m.updateResult = { data: { status: 'updated', changed: [], dropped: ['exit_sub_reason'] }, error: null, status: 200 }
    const f = new FormData()
    f.set('id', 'mv-1'); f.set('exitSubReason', 'personal')
    const res = await updateMovementTypedFields(f)
    expect(res).toEqual({ ok: false, uncertain: true, error: expect.stringContaining('exit reason was not saved') })
    expect(m.audit.mock.calls[0][0]).toEqual(expect.objectContaining({ metadata: { changed: [] } }))
  })

  // Failure caught (R3-B2): an awol_confirmed row already cancelled when the action reads it had its exit-reason fields stripped by the action itself,
  // so the function saw nothing to drop and the editor showed "Saved". The fields go to the function, which compares them with the stored value.
  it('updateMovementTypedFields: an awol_confirmed row cancelled before the read sends its exit reason on and reports the drop', async () => {
    m.preRead = { data: { ...(DEFAULT_PRE_READ as object), movement_type: 'awol_confirmed', review_status: 'cancelled' }, error: null }
    m.updateResult = { data: { status: 'updated', changed: ['notes'], dropped: ['exit_sub_reason'] }, error: null, status: 200 }
    const f = new FormData()
    f.set('id', 'mv-1'); f.set('notes', 'hello'); f.set('exitSubReason', 'personal')
    const res = await updateMovementTypedFields(f)
    expect(res).toEqual({ ok: false, uncertain: true, error: expect.stringContaining('exit reason was not saved') })
    expect(m.rpcCalls[0].args.p_patch).toEqual(expect.objectContaining({ exit_sub_reason: 'personal', notes: 'hello' }))
  })
})

// Failure caught: a refusal the database function names (void row, impossible type, deleted row) shown as the generic "Try again", or its text leaking.
describe('deleteMovementReport maps the gm_delete_movement statuses to fixed sentences', () => {
  const reply = (data: unknown) => { m.deleteResult = { data, error: null, status: 200 } }

  it('deleted: ok, one audit with the photo count, through the rpc only', async () => {
    reply({ status: 'deleted', photo_urls: ['a', 'b', 'c'] })
    expect(await deleteMovementReport('mv-1')).toEqual({ ok: true })
    expect(m.rpcCalls).toEqual([{ name: 'gm_delete_movement', args: { p_id: 'mv-1' } }])
    expect(m.directWrites).toEqual([])
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: { photo_count: 3 } }))
  })

  it.each([
    ['provenance_unverified', 'This movement report is held for a super-admin check and cannot be deleted yet. A super admin can clear it under Guard Movement → Held movements.'],
    ['referenced', 'This movement report is still referenced by another record, so it cannot be deleted.'],
    ['not_found', 'That movement report was already deleted or you no longer have access to it. Refresh the page.'],
  ])('%s: its own fixed sentence, no audit, no revalidate', async (status, error) => {
    reply({ status })
    expect(await deleteMovementReport('mv-1', { revalidate: true })).toEqual({ ok: false, error })
    expect(m.audit).not.toHaveBeenCalled()
    expect(m.reval).not.toHaveBeenCalled()
  })

  it('an unrecognised reply is a refusal, never a success', async () => {
    reply({ status: 'something_new' })
    const res = await deleteMovementReport('mv-1')
    expect(res).toEqual({ ok: false, error: 'Could not delete the movement report — nothing was changed. Try again.' })
    expect(m.audit).not.toHaveBeenCalled()
  })
})

// G10: the old extend ignored the write's result, so a refused or lost write still audited and answered ok.
describe('extendBorrowedReturn checks the gm_extend_borrowed_return result', () => {
  const BORROWED = { roles: ['admin'], status: 'on_duty', review_status: 'borrowed', returned_at: null, expected_return: '2026-12-01' }
  function extendForm() {
    const f = new FormData()
    f.set('movementId', 'mv-1'); f.set('expectedReturn', '2026-12-10')
    return f
  }
  beforeEach(() => { m.preRead = { data: { ...BORROWED }, error: null } })

  it('extended: ok, one audit, rpc called with the new date', async () => {
    expect(await extendBorrowedReturn(extendForm())).toEqual({ ok: true })
    expect(m.rpcCalls).toEqual([{ name: 'gm_extend_borrowed_return', args: { p_id: 'mv-1', p_new: '2026-12-10' } }])
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.directWrites).toEqual([])
  })

  it.each([
    ['not_later', 'New return date must be later than the current return date.'],
    ['not_active', 'Loan is not active.'],
    ['not_found', 'That loan no longer exists or you no longer have access to it. Refresh the page.'],
    ['surprise', 'Could not extend the return date — nothing was changed. Try again.'],
  ])('%s: refused with its sentence, no audit', async (data, error) => {
    m.extendResult = { data, error: null, status: 200 }
    expect(await extendBorrowedReturn(extendForm())).toEqual({ ok: false, error })
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('an rpc error: fixed text without the database message, no audit; a lost response does not claim nothing changed', async () => {
    m.extendResult = { data: null, error: { code: '55000', message: SECRET }, status: 400 }
    expect(await extendBorrowedReturn(extendForm())).toEqual({ ok: false, error: 'Could not extend the return date — nothing was changed. Try again.' })
    m.extendResult = { data: null, error: { code: '42501', message: SECRET }, status: 403 }
    expect(await extendBorrowedReturn(extendForm())).toEqual({ ok: false, error: 'You do not have permission to extend this loan.' })
    m.extendResult = { data: null, error: { code: '', message: SECRET }, status: 0 }
    const lost = await extendBorrowedReturn(extendForm())
    expect(lost.ok).toBe(false)
    expect(JSON.stringify(lost)).not.toMatch(/nothing was changed|secret_table/)
    expect(m.audit).not.toHaveBeenCalled()
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(SECRET)
  })
})
