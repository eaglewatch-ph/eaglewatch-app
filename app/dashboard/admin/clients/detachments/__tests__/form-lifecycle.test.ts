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
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }) }))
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
          select: () => ({ eq: () => ({ single: async () => ({ data: mocks.current.value, error: null }) }) }),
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
      if (table === 'detachment_supervisors') return { select: () => ({ eq: async () => mocks.supRows() }) }
      if (table === 'employees') return { select: () => ({ in: async () => ({ data: [{ id: 'sup-1', status: 'on_duty' }], error: null }) }) }
      throw new Error(`unexpected table ${table}`)
    },
  })),
}))

import { createDetachment, updateDetachment } from '../actions'
import { TERMINATION_COPY as C } from '@/lib/detachments/termination'
import { POOL_COPY } from '@/lib/detachments/pool-copy'

const ID = 'det-1'
const fdOf = (o: Record<string, string>) => {
  const f = new FormData()
  const base: Record<string, string> = { name: 'Alpha', area: 'NCR', city: 'Manila', batch_id: 'batch-1', status: 'operational', start_date: '', end_date: '', ...o }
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
// The supervisor path only runs when the Supervisors tab posted its roster marker (#3487).
const withRoster = (f: FormData) => { f.set('supervisors_loaded', '1'); return f }
const row = (over: Record<string, unknown> = {}) => ({
  name: 'Alpha', client_id: null, status: 'operational', start_date: null, end_date: null,
  contact_number: null, dmc_signatory_phone: null, geocode_source: 'manual', ...over,
})
const rpcSaved = () => ({ data: [{ batch_id: 'b1', outcome: 'saved' }], error: null })
const lifecycleCall = () => mocks.rpc.mock.calls.filter((c) => c[0] === 'save_detachment_lifecycle')

beforeEach(() => {
  vi.clearAllMocks()
  mocks.gate.mockResolvedValue({ ok: true })
  mocks.update.mockResolvedValue({ data: [{ id: ID }], error: null })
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
    expect(r).toEqual({ ok: true })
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
    expect(r).toEqual({ ok: true, lifecycle: { status: 'terminated', startDate: null, endDate: '2026-10-01' } })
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

  // Failure caught: an unrelated save from the checkbox form turning a stored No into "same as client" (or logging a change nobody made).
  it('unticked requirement boxes leave a stored No out of the write and the audit, and clear only a stored Yes', async () => {
    mocks.current.value = row({ iot_required: false, lady_guard_required: false })
    await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', initial_status: 'operational' }))
    const kept = mocks.update.mock.calls[0][0] as Record<string, unknown>
    const fields = () => mocks.audit.mock.calls.flatMap((c) => (c[0] as { metadata: { fields: string[] } }).metadata.fields)
    for (const k of ['iot_required', 'lady_guard_required']) {
      expect(k in kept).toBe(false)
      expect(fields()).not.toContain(k)
    }
    mocks.current.value = row({ iot_required: true, lady_guard_required: true })
    await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', initial_status: 'operational' }))
    expect(mocks.update.mock.calls[1][0]).toMatchObject({ iot_required: null, lady_guard_required: null })
    expect(fields()).toEqual(expect.arrayContaining(['iot_required', 'lady_guard_required']))
  })

  // Failure caught: a save whose pre-update read failed leaving an unticked stored Yes in place and still saying it saved.
  it('a detachment that cannot be read before the save writes nothing and says so', async () => {
    mocks.current.value = null
    const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', initial_status: 'operational' }))
    expect(r).toEqual({ error: 'Could not read this detachment, so nothing was saved. Reload and try again.' })
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a No saved between the read and this write (a sheet import) replaced by "same as client".
  it('clearing a stored Yes writes only while it is still Yes, and reports a save that found it changed', async () => {
    mocks.current.value = row({ iot_required: true })
    mocks.update.mockResolvedValue({ data: [], error: null })
    const r = await updateDetachment(ID, {}, fdOf({ name: 'Alpha 2', initial_status: 'operational' }))
    expect(r).toEqual({ error: 'A requirement on this store was changed since — reload and try again.' })
    expect(mocks.updateFilters).toHaveBeenCalledWith('iot_required', true)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('terminating without a date asks for one and writes nothing', async () => {
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', initial_status: 'operational' }))
    expect(r).toEqual({ error: C.needDate })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('terminating with a date saves the triple through the RPC, then the field update', async () => {
    const r = await updateDetachment(ID, {}, fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational' }))
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({
      p_id: ID, p_status: 'terminated', p_end_date: '2026-10-01',
      p_expected_status: 'operational', p_expected_start_date: null, p_expected_end_date: null,
    }))
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(r).toEqual({ ok: true, lifecycle: { status: 'terminated', startDate: null, endDate: '2026-10-01' } })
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
    mocks.update.mockResolvedValue({ error: null })
    mocks.supRows.mockResolvedValue({ data: [], error: null })
    mocks.rpc.mockResolvedValue(rpcSaved())
    mocks.current.value = row({ status: 'terminated' })
    const r = await updateDetachment(ID, {}, fdOf({ status: 'operational', initial_status: 'terminated', initial_start_date: '', initial_end_date: '' }))
    expect(r.error).toBeUndefined()
    expect(mocks.rpc).toHaveBeenCalledWith('save_detachment_lifecycle', expect.objectContaining({ p_reopen: null }))
  })

  describe('partial failure after the lifecycle was committed', () => {
    const committed = { status: 'terminated', startDate: null, endDate: '2026-10-01' }
    const first = () => fdOf({ status: 'terminated', end_date: '2026-10-01', initial_status: 'operational' })
    const retry = (extra: Record<string, string> = {}) => fdOf({
      status: 'terminated', end_date: '2026-10-01', initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-10-01', ...extra,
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
      expect(r2).toEqual({ ok: true })
    })

    it('a second failure still carries the committed triple, and the third call with that baseline succeeds', async () => {
      mocks.update.mockResolvedValueOnce({ error: { message: 'boom' } }).mockResolvedValueOnce({ error: { message: 'boom again' } })
      await updateDetachment(ID, {}, first())
      mocks.current.value = row({ status: 'terminated', end_date: '2026-10-01' })
      const r2 = await updateDetachment(ID, {}, retry())
      // unchanged vs the baseline: the lifecycle was not re-saved, so a plain error here is a plain field-update failure
      expect(r2.error).toBe('boom again')
      const r3 = await updateDetachment(ID, {}, retry())
      expect(r3).toEqual({ ok: true })
      expect(lifecycleCall()).toHaveLength(1)
    })

    it('a second failure on a call that DID save the lifecycle still carries it', async () => {
      mocks.update.mockResolvedValue({ error: { message: 'down' } })
      const a = await updateDetachment(ID, {}, first())
      expect(a.lifecycle).toEqual(committed)
      mocks.current.value = row({ status: 'terminated', end_date: '2026-10-01' })
      const b = await updateDetachment(ID, {}, fdOf({ status: 'operational', reopen: 'mistake',
        initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-10-01' }))
      expect(b.error).toMatch(/^The status and dates were saved, but the other changes were not: /)
      expect(b.lifecycle).toEqual({ status: 'operational', startDate: null, endDate: null })
    })

    it('supervisor verification failure after a saved lifecycle returns the lifecycle too', async () => {
      mocks.supRows.mockResolvedValue({ data: null, error: { message: 'x' } })
      const r = await updateDetachment(ID, {}, withRoster(first()))
      expect(r.error).toMatch(/could not be verified/)
      expect(r.lifecycle).toEqual(committed)
    })

    it('supervisor sync failure after a saved lifecycle returns the lifecycle too', async () => {
      mocks.rpc.mockImplementation(async (fn: string) =>
        fn === 'save_detachment_lifecycle' ? rpcSaved() : { data: null, error: { message: 'sync down' } })
      const r = await updateDetachment(ID, {}, withRoster(first()))
      expect(r.error).toMatch(/Could not save supervisor assignments/)
      expect(r.lifecycle).toEqual(committed)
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
  const reactivateWithMain = () => fdOf({ status: 'operational', parent_detachment_id: MAIN, reopen: 'reopened', reopened_on: '2026-10-01',
    initial_status: 'terminated', initial_start_date: '', initial_end_date: '2026-09-01' })
  const auditOf = () => mocks.audit.mock.calls.map((c) => c[0] as { action: string; metadata: { fields: string[]; changes: { field: string; before: unknown; after: unknown }[] } })
  beforeEach(() => { mocks.current.value = row({ status: 'terminated', end_date: '2026-09-01' }) })

  it('saves the main/sub link BEFORE the lifecycle step, so reactivate + reparent in one edit works', async () => {
    const calls: string[] = []
    mocks.update.mockImplementation(async (payload: Record<string, unknown>) => { calls.push(`update:${Object.keys(payload).join(',')}`); return { error: null } })
    mocks.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'save_detachment_lifecycle') { calls.push('lifecycle'); return rpcSaved() }
      return { data: null, error: null }
    })
    const r = await updateDetachment(ID, {}, reactivateWithMain())
    expect(r.error).toBeUndefined()
    expect(calls[0]).toBe('update:parent_detachment_id,is_main_office')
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
    mocks.update.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { message: 'boom' } })
    const res = await updateDetachment(ID, {}, fdOf({ status: 'operational', parent_detachment_id: MAIN,
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }))
    expect(res.error).toBe('The main/sub link was saved, but the other changes were not: boom')
    expect(lifecycleCall()).toHaveLength(0)
  })

  it('link AND lifecycle saved, then the field update fails: the error names both and carries the committed triple', async () => {
    mocks.update.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { message: 'boom' } })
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
    expect(mocks.update.mock.calls[0][0]).toEqual({ parent_detachment_id: null, is_main_office: true })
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
