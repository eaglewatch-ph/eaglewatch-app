import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  gate: vi.fn(),
  audit: vi.fn(),
  supRows: vi.fn(),
  geocode: vi.fn(),
  screening: vi.fn(),
  current: { value: null as Record<string, unknown> | null },
  screeningTable: vi.fn(),
  updateFilters: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: mocks.gate,
  requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'admin' } }),
}))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: async () => [], notifyAfterIDOFWrite: vi.fn() }))
// The stored row, contact fields included, is read with the server's client.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async () => ({ data: [], error: null }),
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      return { select: () => ({ eq: () => ({ single: async () => ({ data: mocks.current.value, error: null }) }) }) }
    },
  }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { detachment: { update: 'du', status_update: 'su', bulk_status: 'bs', bulk_status_undo: 'bsu', bulk_min_years: 'bm' } },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-07', getRequestNow: () => Date.parse('2026-10-07T04:00:00Z') }))
vi.mock('@/lib/detachments/resolve-location', () => ({ resolveLocation: mocks.geocode }))
vi.mock('@/lib/screening/data', () => ({ upsertScreeningCriteriaFromForm: mocks.screening }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    rpc: mocks.rpc,
    auth: { getUser: async () => ({ data: { user: { id: 'admin' } } }) },
    from: (table: string) => {
      if (table === 'detachments') {
        return {
          // The stored row is not served here: a pre-save read on this client fails the save.
          select: () => ({ eq: () => ({ single: async () => ({ data: null, error: { message: 'unexpected read of detachments on the login client' } }) }) }),
          // Chainable like the real builder: the write runs when it is awaited.
          update: (payload: unknown) => {
            const write = {
              eq: (column: string, value: unknown) => { mocks.updateFilters(column, value); return write },
              select: () => write,
              then: (done: (r: unknown) => unknown, failed: (e: unknown) => unknown) => Promise.resolve(mocks.update(payload)).then(done, failed),
            }
            return write
          },
          insert: (payload: unknown) => ({ select: () => ({ single: async () => mocks.insert(payload) }) }),
        }
      }
      if (table === 'screening_criteria') return mocks.screeningTable()
      if (table === 'detachment_supervisors') return { select: () => ({ eq: async () => mocks.supRows() }) }
      if (table === 'employees') return { select: () => ({ in: async () => ({ data: [{ id: 'sup-1', status: 'on_duty' }], error: null }) }) }
      throw new Error(`unexpected table ${table}`)
    },
  })),
}))

import { createDetachment, updateDetachment } from '../actions'
import { TERMINATION_COPY as C } from '@/lib/detachments/termination'
import { POOL_COPY } from '@/lib/detachments/pool-copy'
import type { RequirementValues } from '@/lib/client-requirements/fields'
import { readRequirementValues } from '@/lib/client-requirements/parse'
import { openedFormValues } from '@/lib/detachments/opened-values'

const ID = 'det-1'
// The requirement values an edit form opened with, and the all-blank answer a save returns for a row that stores none.
const openedWith = (over: Partial<RequirementValues> = {}) => JSON.stringify({ ...NONE_STORED, ...over })
const NONE_STORED: RequirementValues = readRequirementValues(() => null)
// The edit form's post: every control sends what it opened with (the stored row as it was then) unless `o` changes it.
const fdOf = (o: Record<string, string>, openedRow: Record<string, unknown> | null = mocks.current.value) => {
  const f = new FormData()
  const opened = openedFormValues(openedRow ?? row(), null)
  const base: Record<string, string> = { ...opened, detachment_opened: JSON.stringify(opened), status: 'operational', start_date: '', end_date: '', requirements_opened: openedWith(), ...o }
  for (const [k, v] of Object.entries(base)) f.set(k, v)
  return f
}
// A first manhours line and one supervisor, which createDetachment requires for an active store.
const SETUP: Record<string, string> = {
  first_line_post_type: 'permanent', first_line_start_date: '2026-01-05', first_line_mon_ds_count: '1',
  supervisor_ids: 'sup-1', supervisor_positions: 'Supervisor',
}
// An active create also needs the two required tabs filled.
const newFd = (o: Record<string, string>) => {
  const f = fdOf(o)
  for (const [k, v] of Object.entries(SETUP)) f.set(k, v)
  return f
}
const row = (over: Record<string, unknown> = {}) => ({
  name: 'Alpha', area: 'NCR', city: 'Manila', batch_id: 'batch-1', client_id: null, status: 'operational', start_date: null, end_date: null,
  contact_number: null, dmc_signatory_phone: null, geocode_source: 'manual', ...over,
})
const rpcSaved = () => ({ data: [{ batch_id: 'b1', outcome: 'saved' }], error: null })
const lifecycleCall = () => mocks.rpc.mock.calls.filter((c) => c[0] === 'save_detachment_lifecycle')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.gate.mockResolvedValue({ ok: true })
  mocks.update.mockReset().mockResolvedValue({ data: [{ id: ID }], error: null })
  mocks.insert.mockResolvedValue({ data: { id: 'new-1' }, error: null })
  mocks.supRows.mockResolvedValue({ data: [], error: null })
  mocks.screening.mockResolvedValue(undefined)
  mocks.geocode.mockResolvedValue({ lat: null, lng: null })
  mocks.current.value = row()
  mocks.rpc.mockImplementation(async (fn: string) =>
    fn === 'save_detachment_lifecycle' ? rpcSaved() : { data: null, error: null })
})

describe('updateDetachment lifecycle (P5)', () => {
  it('Review Focus 2: legacy undated terminated store, name-only edit: no RPC, no lifecycle keys written', async () => {
    mocks.current.value = row({ status: 'terminated' })
    const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', status: 'terminated',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '' }))
    expect(r).toEqual({ ok: true, requirements: NONE_STORED, saved: ['name'] })
    expect(lifecycleCall()).toHaveLength(0)
    expect(mocks.update).toHaveBeenCalledTimes(1)
    const payload = mocks.update.mock.calls[0][0] as Record<string, unknown>
    expect(payload.name).toBe('Alpha 2')
    for (const k of ['status', 'start_date', 'end_date']) expect(k in payload).toBe(false)
  })

  it('legacy undated terminated store gains its FIRST date: the RPC runs with the (terminated, NULL, NULL) expected triple', async () => {
    mocks.current.value = row({ status: 'terminated' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '' }))
    expect(lifecycleCall()).toHaveLength(1)
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_id: ID, p_status: 'terminated', p_end_date: '2026-10-01', p_reopen: null,
      p_expected_status: 'terminated', p_expected_start_date: null, p_expected_end_date: null,
    }))
    expect(r).toEqual({ ok: true, lifecycle: { status: 'terminated', startDate: null, endDate: '2026-10-01' }, requirements: NONE_STORED })
  })

  it('a start-date-only edit calls the RPC with the new start and the status/end it already had', async () => {
    const r = await updateDetachment(ID, {}, fdOf({ status: 'operational', start_date: '2026-05-01',
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
    expect(lifecycleCall()).toHaveLength(1)
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_status: 'operational', p_start_date: '2026-05-01', p_end_date: null,
      p_expected_status: 'operational', p_expected_start_date: null, p_expected_end_date: null,
    }))
    // (an active store without CI recipients also returns an unrelated warning — only ok + lifecycle matter here)
    expect(r).toMatchObject({ ok: true, lifecycle: { status: 'operational', startDate: '2026-05-01', endDate: null } })
  })

  it('M8: a start-date-only edit on a legacy row whose stored end date is after today is NOT refused over that untouched date', async () => {
    mocks.current.value = row({ status: 'terminated', end_date: '2026-12-01' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-12-01', start_date: '2026-05-01',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-12-01' }))
    expect(r.error).toBeUndefined()
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_start_date: '2026-05-01', p_end_date: '2026-12-01', p_expected_end_date: '2026-12-01',
    }))
  })

  it('M8 bite: CHANGING the end date to a future day is still refused', async () => {
    mocks.current.value = row({ status: 'terminated', end_date: '2026-09-01' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-12-01',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-09-01' }))
    expect(r).toEqual({ error: C.future })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  describe('field-diff audit (M1)', () => {
    const auditChanges = () => {
      const call = mocks.audit.mock.calls.find((c) => (c[0] as { action: string }).action === 'du')
      return (call?.[0] as { metadata: { fields: string[]; changes: { field: string; before: unknown; after: unknown }[] } } | undefined)?.metadata
    }
    it('an untouched lifecycle triple that another admin moved meanwhile is NOT logged as a change this save made', async () => {
      // The form was loaded (and posts back) operational; meanwhile another admin made it single_post.
      mocks.current.value = row({ status: 'single_post' })
      const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', status: 'operational',
        initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
      expect(r.error).toBeUndefined()
      expect(lifecycleCall()).toHaveLength(0)
      // (the fixture row is sparse, so other form defaults show up too — only the lifecycle keys matter here)
      const fields = auditChanges()?.fields ?? []
      expect(fields).toContain('name')
      for (const k of ['status', 'start_date', 'end_date']) expect(fields).not.toContain(k)
    })
    it('a committed lifecycle change is logged with the committed triple (status + end date)', async () => {
      const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational' }))
      expect(r.ok).toBe(true)
      const m = auditChanges()
      expect(m?.fields).toEqual(expect.arrayContaining(['end_date', 'status']))
      expect(m?.fields).not.toContain('start_date')
      expect(m?.changes.find((c) => c.field === 'status')).toMatchObject({ before: 'operational', after: 'terminated' })
      expect(m?.changes.find((c) => c.field === 'end_date')).toMatchObject({ before: null, after: '2026-10-01' })
    })
  })

  // Failure caught: a save whose pre-update read failed writing and saying it saved without knowing what was stored.
  it('a detachment that cannot be read before the save writes nothing and says so', async () => {
    mocks.current.value = null
    const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', initial_status: 'operational' }))
    expect(r).toEqual({ error: 'Could not read this detachment, so nothing was saved. Reload and try again.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('terminating without a date asks for one and writes nothing', async () => {
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', initial_status: 'operational' }))
    expect(r).toEqual({ error: C.needDate })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('terminating with a date saves the triple through the RPC, then the field update', async () => {
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational', remarks: 'note' }))
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_id: ID, p_status: 'terminated', p_end_date: '2026-10-01',
      p_expected_status: 'operational', p_expected_start_date: null, p_expected_end_date: null,
    }))
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(r).toEqual({ ok: true, lifecycle: { status: 'terminated', startDate: null, endDate: '2026-10-01' }, requirements: NONE_STORED, saved: ['remarks'] })
  })

  it('stale: refuses with the changed-since copy and does not run the field update', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: [{ batch_id: null, outcome: 'stale' }], error: null })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational' }))
    expect(r).toEqual({ error: C.stale })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('reactivating a dated store without a choice asks for one; with a choice passes it to the RPC', async () => {
    mocks.current.value = row({ status: 'terminated', end_date: '2026-09-01' })
    const initial = { initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-09-01' }
    const none = await updateDetachment(ID, {}, fdOf({ status: 'operational', ...initial }))
    expect(none).toEqual({ error: C.useReactivate })
    expect(mocks.rpc).not.toHaveBeenCalled()
    const r = await updateDetachment(ID, {}, fdOf({ status: 'operational', reopen: 'reopened', reopened_on: '2026-10-01', ...initial }))
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_status: 'operational', p_end_date: null, p_reopen: 'reopened', p_reopened_on: '2026-10-01', p_expected_end_date: '2026-09-01',
    }))
    expect(r.ok).toBe(true)
  })

  it('a mistake choice is passed through and a legacy undated reactivation needs no choice', async () => {
    mocks.current.value = row({ status: 'terminated', end_date: '2026-09-01' })
    await updateDetachment(ID, {}, fdOf({ status: 'single_post', reopen: 'mistake',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-09-01' }))
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({ p_reopen: 'mistake', p_reopened_on: null }))
    vi.clearAllMocks()
    mocks.gate.mockResolvedValue({ ok: true })
    mocks.update.mockResolvedValue({ data: [{ id: ID }], error: null })
    mocks.supRows.mockResolvedValue({ data: [], error: null })
    mocks.rpc.mockResolvedValue(rpcSaved())
    mocks.current.value = row({ status: 'terminated' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'operational', initial_status: 'terminated', initial_start_date: '', initial_end_date: '' }))
    expect(r.error).toBeUndefined()
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({ p_reopen: null }))
  })

  describe('partial failure after the lifecycle was committed', () => {
    const committed = { status: 'terminated', startDate: null, endDate: '2026-10-01' }
    // `remarks` gives each post something for the field update to write.
    const first = () => fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational', remarks: 'note' })
    const retry = (extra: Record<string, string> = {}) => fdOf({
      status: 'terminated', end_date: '2026-10-01', initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-10-01', remarks: 'note', ...extra,
    })

    it('field update fails: error names the partial save and carries the committed triple; the retry only runs the field update', async () => {
      mocks.update.mockResolvedValueOnce({ error: { message: 'boom' } })
      const r1 = await updateDetachment(ID, {}, first())
      expect(r1.error).toBe('The status and dates were saved, but the other changes were not: boom')
      expect(r1.lifecycle).toEqual(committed)
      mocks.current.value = row({ status: 'terminated', end_date: '2026-10-01' })
      mocks.rpc.mockClear()
      const r2 = await updateDetachment(ID, {}, retry({ name: 'Alpha fixed' }))
      expect(lifecycleCall()).toHaveLength(0)
      expect(r2).toEqual({ ok: true, requirements: NONE_STORED, saved: ['name', 'remarks'] })
    })

    it('a second failure still carries the committed triple, and the third call with that baseline succeeds', async () => {
      mocks.update.mockResolvedValueOnce({ error: { message: 'boom' } }).mockResolvedValueOnce({ error: { message: 'boom again' } })
      await updateDetachment(ID, {}, first())
      mocks.current.value = row({ status: 'terminated', end_date: '2026-10-01' })
      const r2 = await updateDetachment(ID, {}, retry())
      // unchanged vs the baseline: the lifecycle was not re-saved, so a plain error here is a plain field-update failure
      expect(r2.error).toBe('boom again')
      const r3 = await updateDetachment(ID, {}, retry())
      expect(r3).toEqual({ ok: true, requirements: NONE_STORED, saved: ['remarks'] })
      expect(lifecycleCall()).toHaveLength(1)
    })

    it('a second failure on a call that DID save the lifecycle still carries it', async () => {
      mocks.update.mockResolvedValue({ error: { message: 'down' } })
      const a = await updateDetachment(ID, {}, first())
      expect(a.lifecycle).toEqual(committed)
      mocks.current.value = row({ status: 'terminated', end_date: '2026-10-01' })
      const b = await updateDetachment(ID, {}, fdOf({ status: 'operational', reopen: 'mistake', remarks: 'note',
        initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-10-01' }))
      expect(b.error).toMatch(/^The status and dates were saved, but the other changes were not: /)
      expect(b.lifecycle).toEqual({ status: 'operational', startDate: null, endDate: null })
    })

    it('screening failure after a saved lifecycle returns the lifecycle too', async () => {
      mocks.screening.mockRejectedValueOnce(new Error('nope'))
      const r = await updateDetachment(ID, {}, first())
      expect(r.error).toMatch(/screening criteria could not be saved/)
      expect(r.lifecycle).toEqual(committed)
    })

    it('a warning return after a saved lifecycle returns the lifecycle too', async () => {
      const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational',
        email: 'ops@x.test' }))
      expect(r.ok).toBe(true)
      expect(r.lifecycle).toEqual(committed)
    })
  })

  it('an RPC error is mapped to user copy, not raw Postgres text', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: 'duplicate key value violates unique constraint "x"' } })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational' }))
    expect(r).toEqual({ error: C.generic })
    expect(mocks.update).not.toHaveBeenCalled()
  })
})

describe('main/sub link step (Task 16, spec 5.3)', () => {
  const MAIN = 'main-1'
  // A terminated sub WITH an end date: reactivating it needs a reopen choice (validateReopen runs), and the same save moves it under MAIN.
  const reactivateWithMain = () => fdOf({ status: 'operational', parent_detachment_id: MAIN, reopen: 'reopened', reopened_on: '2026-10-01', remarks: 'note',
    initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-09-01' })
  const auditOf = () => mocks.audit.mock.calls.map((c) => c[0] as { action: string; metadata: { fields: string[]; changes: { field: string; before: unknown; after: unknown }[] } })
  beforeEach(() => { mocks.current.value = row({ status: 'terminated', end_date: '2026-09-01' }) })

  it('saves the main/sub link BEFORE the lifecycle step, so reactivate + reparent in one edit works', async () => {
    const calls: string[] = []
    mocks.update.mockImplementation(async (payload: Record<string, unknown>) => { calls.push(`update:${Object.keys(payload).join(',')}`); return { data: [{ id: ID }], error: null } })
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'save_detachment_lifecycle') { calls.push('lifecycle'); return rpcSaved() }
      return { data: null, error: null }
    })
    const r = await updateDetachment(ID, {}, reactivateWithMain())
    expect(r.error).toBeUndefined()
    expect(calls[0]).toBe('update:parent_detachment_id')
    expect(calls[1]).toBe('lifecycle')
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_status: 'operational', p_end_date: null, p_reopen: 'reopened', p_reopened_on: '2026-10-01', p_expected_end_date: '2026-09-01',
    }))
    // the later field update must not write the link again
    const later = mocks.update.mock.calls[1][0] as Record<string, unknown>
    expect('parent_detachment_id' in later).toBe(false)
    expect('is_main_office' in later).toBe(false)
  })

  it('reports which part saved when the lifecycle step is refused after the link saved', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: POOL_COPY.parentNotLive } })
    const res = await updateDetachment(ID, {}, reactivateWithMain())
    expect(res.error).toBe(`The main/sub link was saved, but the status and dates were not: ${POOL_COPY.parentNotLive}`)
  })

  it('partial save: the committed link is audited exactly once, the refused lifecycle change is not', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { message: POOL_COPY.parentNotLive } })
    await updateDetachment(ID, {}, reactivateWithMain())
    const audits = auditOf()
    expect(audits).toHaveLength(1)
    expect(audits[0].action).toBe('du')
    expect(audits[0].metadata.changes).toEqual([{ field: 'parent_detachment_id', before: null, after: MAIN }])
    expect(audits[0].metadata.fields).toEqual(['parent_detachment_id'])
  })

  it('a trigger refusal of the link itself is shown (allowlisted) and nothing else is saved', async () => {
    mocks.update.mockResolvedValueOnce({ error: { message: POOL_COPY.clientArea } })
    const res = await updateDetachment(ID, {}, reactivateWithMain())
    expect(res.error).toBe(POOL_COPY.clientArea)
    expect(lifecycleCall()).toHaveLength(0)
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('link saved, lifecycle unchanged, then the field update fails: the error names the saved link', async () => {
    mocks.current.value = row({ status: 'operational' })
    mocks.update.mockResolvedValueOnce({ data: [{ id: ID }], error: null }).mockResolvedValueOnce({ error: { message: 'boom' } })
    const res = await updateDetachment(ID, {}, fdOf({ status: 'operational', parent_detachment_id: MAIN, remarks: 'note',
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
    expect(res.error).toBe('The main/sub link was saved, but the other changes were not: boom')
    expect(lifecycleCall()).toHaveLength(0)
  })

  it('link AND lifecycle saved, then the field update fails: the error names both and carries the committed triple', async () => {
    mocks.update.mockResolvedValueOnce({ data: [{ id: ID }], error: null }).mockResolvedValueOnce({ error: { message: 'boom' } })
    const res = await updateDetachment(ID, {}, reactivateWithMain())
    expect(res.error).toBe('The main/sub link and status and dates were saved, but the other changes were not: boom')
    expect(res.lifecycle).toEqual({ status: 'operational', startDate: null, endDate: null })
  })

  it('raw Postgres text from the link write never reaches the screen', async () => {
    mocks.update.mockResolvedValueOnce({ error: { message: 'insert or update violates foreign key constraint "x"' } })
    const res = await updateDetachment(ID, {}, reactivateWithMain())
    expect(res.error).toBe(C.generic)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('an unchanged link runs no link step; the later field-diff audit never lists the link keys', async () => {
    mocks.current.value = row({ status: 'operational', parent_detachment_id: MAIN, is_main_office: false })
    const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', status: 'operational', parent_detachment_id: MAIN,
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
    expect(r.error).toBeUndefined()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    for (const a of auditOf()) {
      expect(a.metadata.fields).not.toContain('parent_detachment_id')
      expect(a.metadata.fields).not.toContain('is_main_office')
    }
  })

  it('marking a detachment as the main office is saved by the link step and audited as is_main_office false to true', async () => {
    mocks.current.value = row({ status: 'operational' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'operational', is_main_office: 'on',
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
    expect(r.error).toBeUndefined()
    expect(mocks.update.mock.calls[0][0]).toEqual({ is_main_office: true })
    expect(auditOf()[0].metadata.changes).toEqual([{ field: 'is_main_office', before: false, after: true }])
  })

  it('createDetachment inserts both link fields', async () => {
    await createDetachment({}, newFd({ parent_detachment_id: MAIN, is_main_office: 'on' }))
    const p = mocks.insert.mock.calls[0][0] as Record<string, unknown>
    expect(p.parent_detachment_id).toBe(MAIN)
    expect(p.is_main_office).toBe(true)
  })
})

describe('createDetachment lifecycle (P5)', () => {
  it('terminated without an end date asks for one and inserts nothing', async () => {
    const r = await createDetachment({}, newFd({ status: 'terminated' }))
    expect(r).toEqual({ error: C.needDate })
    expect(mocks.insert).not.toHaveBeenCalled()
  })
  it('M10: an invalid termination date is refused BEFORE the geocode (no Google call spent); a valid one still geocodes', async () => {
    expect(await createDetachment({}, newFd({ status: 'terminated' }))).toEqual({ error: C.needDate })
    expect(await createDetachment({}, newFd({ status: 'terminated', end_date: '2026-10-08' }))).toEqual({ error: C.future })
    expect(await createDetachment({}, newFd({ status: 'terminated', end_date: '2026-02-30' }))).toEqual({ error: C.notReal })
    expect(mocks.geocode).not.toHaveBeenCalled()
    await createDetachment({}, newFd({ status: 'terminated', end_date: '2026-10-01' }))
    expect(mocks.geocode).toHaveBeenCalledTimes(1)
  })
  it('an active status drops a stray end date', async () => {
    await createDetachment({}, newFd({ status: 'operational', end_date: '2026-10-01' }))
    expect(mocks.insert).toHaveBeenCalledTimes(1)
    expect((mocks.insert.mock.calls[0][0] as Record<string, unknown>).end_date).toBeNull()
  })
  it('a terminated create with a valid date inserts it', async () => {
    await createDetachment({}, newFd({ status: 'terminated', end_date: '2026-10-01' }))
    expect((mocks.insert.mock.calls[0][0] as Record<string, unknown>).end_date).toBe('2026-10-01')
  })
  it('maps our trigger copy, keeps a raw message for unrelated failures', async () => {
    mocks.insert.mockResolvedValueOnce({ data: null, error: { message: C.future } })
    expect(await createDetachment({}, newFd({ status: 'terminated', end_date: '2026-10-01' }))).toEqual({ error: C.future })
    mocks.insert.mockResolvedValueOnce({ data: null, error: { message: 'value too long for type character varying(5)' } })
    expect(await createDetachment({}, newFd({}))).toEqual({ error: 'value too long for type character varying(5)' })
  })
})

describe('updateDetachment client requirements', () => {
  const written = () => mocks.update.mock.calls[0][0] as Record<string, unknown>
  const audited = () => mocks.audit.mock.calls.flatMap((c) => (c[0] as { metadata: { fields: string[] } }).metadata.fields)
  const edit = (o: Record<string, string>) => updateDetachment(ID, {}, fdOf({ initial_status: 'operational', ...o }))

  // Failure caught: a form opened before another editor's switch to "follow" (or before their new value) writing its old copy back.
  it('writes and audits only the units the editor changed', async () => {
    mocks.current.value = row({ ojt_days: null, height_req: "5'4", lady_guard_required: null, iot_required: false })
    const r = await edit({ name: 'Alpha 2', remarks: 'note', ojt_days: '3',
      requirements_opened: openedWith({ ojt_days: 3, lady_guard_required: true, lg_height_req: "5'3" }),
      lady_guard_required: 'true', lg_height_req: "5'3" })
    expect(r.error).toBeUndefined()
    for (const column of ['ojt_days', 'height_req', 'lady_guard_required', 'lg_height_req', 'iot_required']) {
      expect(column in written()).toBe(false)
      expect(audited()).not.toContain(column)
    }
    expect(written()).toMatchObject({ remarks: 'note' })
  })

  // Failure caught: a page loaded before the deploy (checkboxes, no baseline) saving blanks over every stored requirement.
  it('refuses a post without the opened-with values and writes nothing', async () => {
    const fd = fdOf({ name: 'Alpha 2', initial_status: 'operational' })
    fd.delete('requirements_opened')
    expect(await updateDetachment(ID, {}, fd)).toEqual({ error: 'This page is out of date. Reload it and save again.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: the stored 45325 blocking every other edit of that site; or a new out-of-range number reaching the database.
  it('an untouched stored 45325 saves, a new 61 is refused', async () => {
    mocks.current.value = row({ ojt_days: 45325 })
    const kept = await edit({ name: 'Alpha 2', ojt_days: '45325', requirements_opened: openedWith({ ojt_days: 45325 }) })
    expect(kept.ok).toBe(true)
    expect('ojt_days' in written()).toBe(false)
    mocks.update.mockClear()
    const r = await edit({ ojt_days: '61', requirements_opened: openedWith({ ojt_days: 45325 }) })
    expect(r).toEqual({ error: 'OJT days must be a whole number from 0 to 60.' })
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // Failure caught: only one of flag and height written, leaving a height under a No.
  it('lady guard and its height are written together', async () => {
    mocks.current.value = row({ lady_guard_required: true, lg_height_req: "5'3" })
    await edit({ lady_guard_required: 'false', requirements_opened: openedWith({ lady_guard_required: true, lg_height_req: "5'3" }) })
    expect(written()).toMatchObject({ lady_guard_required: false, lg_height_req: null })
    expect(audited()).toEqual(expect.arrayContaining(['lady_guard_required', 'lg_height_req']))
  })

  // Failure caught: the form's "opened with" not moving after a save (also a partial one), so a change back reads as untouched.
  it('returns the stored values after a full save and after a partial one', async () => {
    mocks.update.mockResolvedValueOnce({ data: [{ ojt_days: 5, uniform_type: 'Type A' }], error: null })
    const saved = await edit({ ojt_days: '5', uniform_type: 'type a' })
    expect(saved.requirements).toEqual({ ...NONE_STORED, ojt_days: 5, uniform_type: 'Type A' })

    mocks.current.value = row({ ojt_days: 5 })
    mocks.update.mockResolvedValueOnce({ data: [{ id: ID }], error: null }).mockResolvedValueOnce({ data: null, error: { message: 'boom' } })
    const partial = await edit({ parent_detachment_id: 'main-1', ojt_days: '3', requirements_opened: openedWith({ ojt_days: 5 }) })
    expect(partial.error).toMatch(/link was saved/)
    expect(partial.requirements).toEqual({ ...NONE_STORED, ojt_days: 5 })
  })

  // Failure caught: a new site given 61 OJT days, or a blank unit inserted as a value instead of "same as client".
  it('createDetachment checks every unit and inserts blanks as unset', async () => {
    expect(await createDetachment({}, newFd({ ojt_days: '61' }))).toEqual({ error: 'OJT days must be a whole number from 0 to 60.' })
    expect(mocks.insert).not.toHaveBeenCalled()
    await createDetachment({}, newFd({ ojt_days: '', iot_required: 'false' }))
    const p = mocks.insert.mock.calls[0][0] as Record<string, unknown>
    expect([p.ojt_days, p.iot_required, p.lady_guard_required, p.uniform_type]).toEqual([null, false, null, null])
    expect('final_interview_done' in p).toBe(false)
  })
})

describe('updateDetachment writes only what the editor changed (#675)', () => {
  const written = () => mocks.update.mock.calls[0][0] as Record<string, unknown>
  const audited = () => mocks.audit.mock.calls.flatMap((c) => (c[0] as { metadata: { fields: string[] } }).metadata.fields)
  const edit = (o: Record<string, string>, openedRow?: Record<string, unknown>) =>
    updateDetachment(ID, {}, fdOf({ initial_status: 'operational', ...o }, openedRow))

  // Failure caught: a form opened before another editor's save writing its old company, contact number and address back.
  it('an old form saving one field leaves the values someone else saved meanwhile', async () => {
    const then = row({ client_id: 'client-old', contact_number: '09000000001', address_1: '1 Old St.' })
    mocks.current.value = row({ client_id: 'client-new', contact_number: '09000000002', address_1: '2 New St.' })
    const r = await edit({ remarks: 'note' }, then)
    expect(r.error).toBeUndefined()
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(written()).toEqual({ remarks: 'note' })
    expect(audited()).toEqual(['remarks'])
    expect(r.saved).toEqual(['remarks'])
  })

  // Failure caught: a stored value in an older shape read as edited (the control sends it back differently) and rewritten.
  it('an untouched value in a legacy shape is not written', async () => {
    mocks.current.value = row({ contact_number: '0900 000 0003', shift_cutoff_time: '06:00:00', reliever_ratio: null, city: 'MANILA', remarks: 'one\ntwo' })
    const r = await edit({ name: 'Alpha 2', shift_cutoff_time: '06:00', city: 'Manila', remarks: 'one\r\ntwo' })
    expect(r.error).toBeUndefined()
    expect(written()).toEqual({ name: 'Alpha 2' })
  })

  // Failure caught: emptying a field reading as "untouched", so the old value stays.
  it('a field cleared on purpose is written as null', async () => {
    mocks.current.value = row({ primary_contact: 'Synthetic Contact', remarks: 'old' })
    await edit({ primary_contact: '' })
    expect(written()).toEqual({ primary_contact: null })
  })

  // Failure caught: an old form re-geocoding (and moving the pin) over an address someone else corrected.
  it('re-geocodes only when this editor changed the location', async () => {
    const then = row({ address_1: '1 Old St.', geocode_source: 'google' })
    mocks.current.value = row({ address_1: '2 New St.', geocode_source: 'google' })
    await edit({ remarks: 'note' }, then)
    expect(mocks.geocode).not.toHaveBeenCalled()
    mocks.update.mockClear()
    mocks.geocode.mockResolvedValueOnce({ lat: 1, lng: 2, precision: 'rooftop', source: 'places', query: 'q' })
    await edit({ address_2: 'Brgy. Sample' }, then)
    expect(mocks.geocode).toHaveBeenCalledWith({ name: 'Alpha', address_1: '2 New St.', city: 'Manila', area: 'NCR' })
    expect(written()).toMatchObject({ address_2: 'Brgy. Sample', latitude: 1, longitude: 2, geocode_stale: false })
    expect('address_1' in written()).toBe(false)
  })

  // Failure caught: a page loaded before the deploy (no opened-with values) still writing every field.
  it('refuses a post without the opened-with values and writes nothing', async () => {
    const fd = fdOf({ name: 'Alpha 2', initial_status: 'operational' })
    fd.delete('detachment_opened')
    expect(await updateDetachment(ID, {}, fd)).toEqual({ error: 'This page is out of date. Reload it and save again.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.screening).not.toHaveBeenCalled()
  })

  // Failure caught: a save with nothing to write sending an empty update, or skipping the steps after it.
  it('with nothing changed it sends no update and still succeeds', async () => {
    mocks.current.value = row({ client_email_recipients: ['ops@example.com'] })
    const r = await edit({})
    expect(r).toEqual({ ok: true, requirements: NONE_STORED })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a partial save not telling the form what it committed, so a change back reads as untouched.
  it('a partial save reports the committed link columns only', async () => {
    mocks.update.mockResolvedValueOnce({ data: [{ id: ID }], error: null }).mockResolvedValueOnce({ data: null, error: { message: 'boom' } })
    const r = await edit({ parent_detachment_id: 'main-1', remarks: 'note' })
    expect(r.error).toMatch(/link was saved/)
    expect(r.saved).toEqual(['parent_detachment_id'])
  })

  describe('screening criteria', () => {
    const stored = { id: 'sc-1', min_age: 21, max_age: 45, min_height_cm: 167.64, min_education: 'College Graduate' }
    const writes: { op: string; row?: Record<string, unknown> }[] = []
    let current: Record<string, unknown> | null = stored
    // Another editor saving between this save's own steps.
    let meanwhile: ((step: 'read' | 'update' | 'insert' | 'delete') => void) | null = null
    const onlyAge = { ...stored, max_age: null, min_height_cm: null, min_education: null }
    // The real writer against a one-row table.
    const useRealScreening = async () => {
      const actual = await vi.importActual<typeof import('@/lib/screening/data')>('@/lib/screening/data')
      mocks.screening.mockImplementation(actual.upsertScreeningCriteriaFromForm)
      // A write runs when it is awaited, against the row as it is then.
      const query = (run: (onlyIfNull: string[]) => unknown) => {
        const onlyIfNull: string[] = []
        const q = {
          eq: () => q, select: () => q, is: (column: string) => { onlyIfNull.push(column); return q },
          then: (done: (r: unknown) => unknown, failed: (e: unknown) => unknown) => Promise.resolve(run(onlyIfNull)).then(done, failed),
        }
        return q
      }
      mocks.screeningTable.mockImplementation(() => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => { const data = current; meanwhile?.('read'); return { data, error: null } } }) }),
        update: (r: Record<string, unknown>) => query(() => {
          meanwhile?.('update')
          writes.push({ op: 'update', row: r })
          if (current) current = { ...current, ...r }
          return { data: current ? [current] : [], error: null }
        }),
        insert: async (r: Record<string, unknown>) => {
          meanwhile?.('insert')
          if (current) return { error: { code: '23505', message: 'duplicate key' } }
          writes.push({ op: 'insert', row: r })
          current = r
          return { error: null }
        },
        delete: () => query((onlyIfNull) => {
          meanwhile?.('delete')
          writes.push({ op: 'delete' })
          if (current && onlyIfNull.every((c) => current![c] == null)) current = null
          return { error: null }
        }),
      }))
    }
    // The form as it opened, with the stored criteria filled in.
    const screenFd = (o: Record<string, string>, opened: object | null = stored) => {
      const values = openedFormValues(row(), opened)
      const f = fdOf({ initial_status: 'operational', ...o })
      for (const [k, v] of Object.entries(values)) if (k.startsWith('screen_')) f.set(k, o[k] ?? v)
      f.set('detachment_opened', JSON.stringify(values))
      return f
    }
    beforeEach(async () => { writes.length = 0; current = stored; meanwhile = null; await useRealScreening() })

    // Failure caught: an old form putting its blank (or older) criteria over the ones someone else saved.
    it('untouched criteria are not written at all', async () => {
      const r = await updateDetachment(ID, {}, screenFd({ remarks: 'note' }, null))
      expect(r.error).toBeUndefined()
      expect(writes).toEqual([])
    })

    it('one changed field is written; the other stored values survive', async () => {
      const r = await updateDetachment(ID, {}, screenFd({ screen_max_age: '50' }, { ...stored, min_age: 18 }))
      expect(r.error).toBeUndefined()
      expect(writes).toHaveLength(1)
      expect(writes[0].op).toBe('update')
      expect(Object.keys(writes[0].row!).sort()).toEqual(['detachment_id', 'max_age', 'updated_at'])
      expect(writes[0].row!.max_age).toBe(50)
      expect(r.saved).toEqual(['max_age'])
    })

    // Failure caught: clearing your one field deleting a row that still holds someone else's criteria.
    it('deletes the row only when nothing is left in it', async () => {
      await updateDetachment(ID, {}, screenFd({ screen_min_age: '' }, onlyAge))
      expect(writes.map((w) => w.op)).toEqual(['update'])
      writes.length = 0
      current = onlyAge
      await updateDetachment(ID, {}, screenFd({ screen_min_age: '' }, onlyAge))
      expect(writes.map((w) => w.op)).toEqual(['update', 'delete'])
      expect(current).toBeNull()
    })

    // Failure caught: the delete deciding on an earlier read and taking a criterion another editor has just added with it.
    it('keeps a criterion another editor adds while the last one is being cleared', async () => {
      current = onlyAge
      meanwhile = (step) => { if (step === 'delete') current = { ...current, min_education: 'College Graduate' } }
      const r = await updateDetachment(ID, {}, screenFd({ screen_min_age: '' }, onlyAge))
      expect(r.error).toBeUndefined()
      expect(current).toMatchObject({ min_age: null, min_education: 'College Graduate' })
    })

    // Failure caught: a row another editor removed during this save coming back with the values read before the removal.
    it('writes only its own field into a row removed during the save', async () => {
      meanwhile = (step) => { if (step === 'read' || step === 'update') { current = null; meanwhile = null } }
      const r = await updateDetachment(ID, {}, screenFd({ screen_max_age: '50' }))
      expect(r.error).toBeUndefined()
      expect(Object.keys(current!).sort()).toEqual(['detachment_id', 'max_age', 'updated_at'])
    })

    // Failure caught: two editors adding the first criteria at once, and the second one's save failing on the duplicate row.
    it('adds its field to a row another editor creates during the save', async () => {
      current = null
      meanwhile = (step) => { if (step === 'insert') { current = { min_education: 'College Graduate' }; meanwhile = null } }
      const r = await updateDetachment(ID, {}, screenFd({ screen_max_age: '50' }, null))
      expect(r.error).toBeUndefined()
      expect(current).toMatchObject({ max_age: 50, min_education: 'College Graduate' })
    })

    // Failure caught: that row being removed again before the retry, and a criterion that was never stored reported as saved.
    it('reports a field that found no row on the retry', async () => {
      current = null
      meanwhile = (step) => {
        if (step !== 'insert') return
        current = { min_education: 'College Graduate' }
        meanwhile = (next) => { if (next === 'update') current = null }
      }
      const r = await updateDetachment(ID, {}, screenFd({ screen_max_age: '50' }, null))
      expect(r.error).toMatch(/screening criteria could not be saved/)
      expect(r.saved ?? []).not.toContain('max_age')
    })
  })

  // Failure caught: the uploader keeping its finished URL, so a later save of the same form writes that photo back over a
  // newer one someone else uploaded.
  it('a photo this form already saved is not written again; a newly uploaded one is', async () => {
    const first = 'https://example.com/first.jpg'
    const r = await edit({ photo_url: first })
    expect(written()).toEqual({ photo_url: first })
    expect(r.saved).toEqual(['photo_url'])
    const detachment_opened = JSON.stringify({ ...openedFormValues(row(), null), photo_url: first })
    mocks.update.mockClear()
    await edit({ detachment_opened, photo_url: first, remarks: 'note' })
    expect(written()).toEqual({ remarks: 'note' })
    mocks.update.mockClear()
    await edit({ detachment_opened, photo_url: 'https://example.com/second.jpg' })
    expect(written()).toEqual({ photo_url: 'https://example.com/second.jpg' })
  })

  // Failure caught: an update that matched no row (removed meanwhile) reported and audited as saved, moving the form's baseline.
  it.each([
    ['the field update', { remarks: 'note' }],
    ['the main/sub link', { parent_detachment_id: 'main-1' }],
  ] as [string, Record<string, string>][])('%s matching no row is an error: nothing is reported saved or audited', async (_step, change) => {
    mocks.update.mockResolvedValueOnce({ data: [], error: null })
    const r = await edit(change)
    expect(r.error).toBe('The detachment was not updated: it may have been removed, or your access changed. Reload and try again.')
    expect(r.ok).toBeUndefined()
    expect(r.saved).toBeUndefined()
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
