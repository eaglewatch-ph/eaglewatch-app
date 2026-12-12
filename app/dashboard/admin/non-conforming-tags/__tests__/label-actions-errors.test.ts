import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Management actions for non_conforming_tag_labels speak the Task 1 database
// rules: locked system labels, case-insensitive uniqueness, tag FK.
const requireAdmin = vi.fn()
const requireSectionEdit = vi.fn()
const audit = vi.fn()
const authUser = vi.fn()
const rate = vi.fn()
const writeResult = vi.fn()
const ops: Array<[string, ...unknown[]]> = []
let currentLabel: string | null = 'Old name'
let preReadError: { code: string; message: string } | null = null

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: () => requireAdmin(), getAuthUser: () => authUser() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ REHIRE_CLEARANCE_LABEL: 'x', resolveRehireLabelId: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => audit(...a),
  AUDIT_ACTIONS: { nct_label: { create: 'nct_label.create', rename: 'nct_label.rename', delete: 'nct_label.delete' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      // awaited directly, or chained .select('id').single() to read the new row's id
      insert: (v: unknown) => {
        ops.push(['insert', v])
        return Object.assign(Promise.resolve(writeResult()), { select: () => ({ single: () => Promise.resolve(writeResult()) }) })
      },
      update: (v: unknown) => ({ eq: (_c: string, id: string) => { ops.push(['update', v, id]); return Promise.resolve(writeResult()) } }),
      delete: () => ({ eq: (_c: string, id: string) => { ops.push(['delete', id]); return Promise.resolve(writeResult()) } }),
      select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: preReadError || currentLabel === null ? null : { label: currentLabel }, error: preReadError }) }) }),
    }),
  }),
}))

import { createLabel, updateLabel, deleteLabel, updateNonConformingTag } from '../actions'
import { NCT_LABEL_LOCKED_MESSAGE } from '../label-errors'

const LOCKED = { code: 'P0001', message: 'nct_label_locked' }

// Restored in afterEach so a failing assertion cannot leak the spy into the next test.
let spy: ReturnType<typeof vi.spyOn>
afterEach(() => spy?.mockRestore())

beforeEach(() => {
  vi.clearAllMocks()
  ops.length = 0
  currentLabel = 'Old name'
  preReadError = null
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true })
  authUser.mockResolvedValue({ id: 'u1' })
  rate.mockResolvedValue({ allowed: true })
  writeResult.mockReturnValue({ error: null, data: { id: 'new-1' } })
})

describe('label actions: new database rules', () => {
  it('createLabel with a unique violation returns the duplicate copy', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'duplicate key value violates unique constraint' } })
    expect(await createLabel({ label: 'Late' })).toEqual({ error: 'A label with that name already exists.' })
    expect(audit).not.toHaveBeenCalled()
  })

  it('createLabel stores the normalised label and logs nct_label.create', async () => {
    expect(await createLabel({ label: '  Late   arrival  ', sort_order: 3 })).toEqual({ ok: true })
    expect(ops).toEqual([['insert', { label: 'Late arrival', sort_order: 3 }]])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'nct_label.create', metadata: expect.objectContaining({ label: 'Late arrival' }) }))
  })

  it('createLabel audit row carries the new label id as resourceId (T-31)', async () => {
    writeResult.mockReturnValue({ error: null, data: { id: 'new-77' } })
    await createLabel({ label: 'Late' })
    expect(audit).toHaveBeenCalledWith({ action: 'nct_label.create', resourceType: 'nct_label', resourceId: 'new-77', metadata: { label: 'Late' } })
  })

  it('createLabel and updateLabel refuse a 301-code-point label without writing; empty is refused too', async () => {
    const long = '😀'.repeat(301)   // 301 code points, 602 UTF-16 units
    const tooLong = { error: 'Keep it to 300 characters or fewer.' }
    expect(await createLabel({ label: long })).toEqual(tooLong)
    expect(await updateLabel({ id: 'l1', label: long })).toEqual(tooLong)
    expect(await createLabel({ label: '   ' })).toEqual({ error: 'Enter a name.' })
    expect(await updateLabel({ id: 'l1', label: '   ' })).toEqual({ error: 'Enter a name.' })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('updateLabel on a system label returns the locked message', async () => {
    writeResult.mockReturnValue({ error: LOCKED })
    expect(await updateLabel({ id: 'l1', label: 'Renamed' })).toEqual({ error: NCT_LABEL_LOCKED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })

  it('updateLabel({ active: false }) on a keyed label passes and logs nothing', async () => {
    expect(await updateLabel({ id: 'l1', active: false })).toEqual({ ok: true })
    expect(ops).toEqual([['update', { active: false }, 'l1']])
    expect(audit).not.toHaveBeenCalled()
  })

  it('updateLabel stores the normalised label and logs nct_label.rename with from/to', async () => {
    expect(await updateLabel({ id: 'l1', label: '  New   name ' })).toEqual({ ok: true })
    expect(ops).toEqual([['update', { label: 'New name' }, 'l1']])
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'nct_label.rename', resourceId: 'l1', metadata: expect.objectContaining({ from: 'Old name', to: 'New name' }),
    }))
  })

  it('updateLabel with a unique violation returns the duplicate copy', async () => {
    writeResult.mockReturnValue({ error: { code: '23505', message: 'dup' } })
    expect(await updateLabel({ id: 'l1', label: 'Other' })).toEqual({ error: 'A label with that name already exists.' })
  })

  it('deleteLabel on a system label returns the locked message', async () => {
    writeResult.mockReturnValue({ error: LOCKED })
    expect(await deleteLabel('l1')).toEqual({ error: NCT_LABEL_LOCKED_MESSAGE })
    expect(audit).not.toHaveBeenCalled()
  })

  it('deleteLabel with tags referencing it keeps the Disable-it copy', async () => {
    writeResult.mockReturnValue({ error: { code: '23503', message: 'fk' } })
    expect(await deleteLabel('l1')).toEqual({ error: 'Cannot delete: tags reference this label. Disable it instead.' })
  })

  it('deleteLabel logs nct_label.delete with the label name', async () => {
    expect(await deleteLabel('l1')).toEqual({ ok: true })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'nct_label.delete', resourceId: 'l1', metadata: expect.objectContaining({ label: 'Old name' }),
    }))
  })

  // ── T-9: raw database text never reaches the user ──
  it('an unmapped database error on create/update/delete shows generic copy and logs only the error code', async () => {
    const raw = { code: '57014', message: 'canceling statement due to statement timeout' }
    writeResult.mockReturnValue({ error: raw })
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const generic = { error: 'Couldn’t save the label — try again.' }
    expect(await createLabel({ label: 'Late' })).toEqual(generic)
    expect(await updateLabel({ id: 'l1', label: 'Other' })).toEqual(generic)
    expect(await deleteLabel('l1')).toEqual(generic)
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '57014' })
  })

  // ── T-29: a failed pre-read is neither "no change" nor a null label ──
  it('updateLabel: if the current label cannot be read, the rename still saves but logs NO audit row, and the error is logged', async () => {
    preReadError = { code: '08006', message: 'connection reset' }
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await updateLabel({ id: 'l1', label: 'New name' })).toEqual({ ok: true })
    expect(ops).toEqual([['update', { label: 'New name' }, 'l1']])
    expect(audit).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '08006' })
  })

  it('deleteLabel: if the current label cannot be read, the delete still runs but logs NO { label: null } audit row', async () => {
    preReadError = { code: '08006', message: 'connection reset' }
    spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await deleteLabel('l1')).toEqual({ ok: true })
    expect(ops).toEqual([['delete', 'l1']])
    expect(audit).not.toHaveBeenCalled()
    expect(spy).toHaveBeenCalledWith(expect.any(String), { code: '08006' })
  })

  // ── T-30 / T-34: deleting a label that is already gone ──
  it('deleteLabel of an id that no longer exists deletes nothing, logs nothing, and says to reload', async () => {
    currentLabel = null
    expect(await deleteLabel('gone')).toEqual({ error: 'That label was already removed — reload the page.' })
    expect(ops).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  // ── T-34: the tag form's own blank-label guard ──
  it('updateNonConformingTag refuses a whitespace-only label_id with "Label is required" and writes nothing', async () => {
    const fd = new FormData()
    fd.set('label_id', '   ')
    expect(await updateNonConformingTag('t1', {}, fd)).toEqual({ error: 'Label is required' })
    expect(ops).toEqual([])
  })

  // ── Rate limit: every plain label write spends one unit of the per-user limit, after the auth checks ──
  describe('rate limit', () => {
    const SLOW = { error: 'slow down (default_server_action)' }
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['createLabel', () => createLabel({ label: 'Late' })],
      ['updateLabel', () => updateLabel({ id: 'l1', label: 'New name' })],
      ['deleteLabel', () => deleteLabel('l1')],
    ]
    it.each(calls)('%s: a limited call returns the rate-limit copy and writes nothing', async (_n, call) => {
      rate.mockResolvedValue({ allowed: false, retryAfter: 5 })
      expect(await call()).toEqual(SLOW)
      expect(ops).toEqual([])
      expect(audit).not.toHaveBeenCalled()
    })
    it.each(calls)('%s: an allowed call is charged once against the signed-in user', async (_n, call) => {
      await call()
      expect(rate).toHaveBeenCalledTimes(1)
      expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
    })
    it.each(calls)('%s: a Forbidden denial still throws through the catch and is not charged', async (_n, call) => {
      requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
      expect(await call()).toEqual({ error: 'Forbidden: admin role required' })
      expect(rate).not.toHaveBeenCalled()
    })
    it.each(calls)('%s: a refused section gate is not charged', async (_n, call) => {
      requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
      expect(await call()).toEqual({ error: 'Read-only access' })
      expect(rate).not.toHaveBeenCalled()
    })
    it('no signed-in user is refused before the rate limit', async () => {
      authUser.mockResolvedValue(null)
      expect(await createLabel({ label: 'Late' })).toEqual({ error: 'Not authenticated' })
      expect(rate).not.toHaveBeenCalled()
      expect(ops).toEqual([])
    })
  })
})
