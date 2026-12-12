// fileIasFromDeviation: one IAS case per deviation (source_type 'deviation_action'), with link reconciliation shared by all paths.
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Res = { data?: unknown; error?: unknown }
const h = vi.hoisted(() => ({
  gate: vi.fn(), rpc: vi.fn(), audit: vi.fn(), script: {} as Record<string, Res[]>, calls: [] as string[],
}))
vi.mock('@/lib/admin-rbac/access', () => ({ requireDisciplineEditor: h.gate }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: h.audit, AUDIT_ACTIONS: { ias: { create: 'ias.create' } } }))
vi.mock('@/lib/storage/retired-ref-error', () => ({ retiredRefMessage: () => null }))
// Each key is `${table}.${op}`; a queue consumed in call order (the last repeats).
function next(key: string): Res {
  h.calls.push(key)
  const q = h.script[key] ?? [{ data: null, error: null }]
  return q.length > 1 ? q.shift()! : q[0]
}
const chain = (key: string): any => {
  const c: any = new Proxy(() => {}, {
    get: (_t, p) => {
      if (p === 'then') return (res: any, rej: any) => Promise.resolve(next(key)).then(res, rej)
      return () => c
    },
  })
  return c
}
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => chain(`${table}.select`),
      insert: () => chain(`${table}.insert`),
      update: () => chain(`${table}.update`),
    }),
    rpc: (fn: string) => { h.calls.push(`rpc.${fn}`); return Promise.resolve(h.rpc(fn)) },
  }),
}))

import { fileIasFromDeviation } from '../actions'

const DEV = {
  id: 'dev-1', action_type: 'for_discipline', ias_record_id: null, guard_id: 'g1', detachment_id: 'd1', deviation_kind: 'Late',
  deviation_category: 'attendance', reason: 'x', submitted_at: '2026-06-01T01:00:00Z',
  employees: { full_name: 'Juan', status: 'active' }, detachments: { name: 'SM' },
}
const set = (o: Record<string, Res[]>) => { h.script = { 'deviation_actions.select': [{ data: DEV }], ...o } }
const minted = () => h.calls.includes('rpc.next_ias_blotter_no')

beforeEach(() => {
  h.calls = []; h.script = {}
  h.gate.mockReset().mockResolvedValue({ ok: true, access: { userId: 'u1' } })
  h.rpc.mockReset().mockReturnValue({ data: 17, error: null })
  h.audit.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('fileIasFromDeviation', () => {
  it('creates the case once, audits creation and links', async () => {
    set({ 'ias_records.select': [{ data: null }], 'ias_records.insert': [{ data: { id: 'ias-1' } }], 'deviation_actions.update': [{ data: [{ id: 'dev-1' }] }] })
    expect(await fileIasFromDeviation({ deviationActionId: 'dev-1' })).toEqual({ ok: true, id: 'ias-1' })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(h.audit.mock.calls[0][0].metadata.from_deviation_action).toBe('dev-1')
  })

  it('existing row for (deviation_action, dev.id): mints nothing, reconciles the link, returns its id (no audit)', async () => {
    set({ 'ias_records.select': [{ data: { id: 'ias-1' } }], 'deviation_actions.update': [{ data: [{ id: 'dev-1' }] }] })
    expect(await fileIasFromDeviation({ deviationActionId: 'dev-1' })).toEqual({ ok: true, id: 'ias-1' })
    expect(minted()).toBe(false)
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('retry_after_link_failure_repairs_link_without_minting', async () => {
    set({
      'ias_records.select': [{ data: null }, { data: { id: 'ias-1' } }],
      'ias_records.insert': [{ data: { id: 'ias-1' } }],
      // first call: the link update errors, read-back shows no link; second call: the update works
      'deviation_actions.update': [{ data: null, error: { message: 'secret' } }, { data: [{ id: 'dev-1' }] }],
      'deviation_actions.select': [{ data: DEV }, { data: { ias_record_id: null } }, { data: DEV }],
    })
    const first = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(first).toEqual({ ok: false, error: 'IAS filed but not linked — try again.' })
    expect(JSON.stringify(first)).not.toContain('secret')
    expect(h.audit).toHaveBeenCalledTimes(1) // creation audited even though the link failed
    h.rpc.mockClear(); h.calls = []
    const second = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(second).toEqual({ ok: true, id: 'ias-1' })
    expect(minted()).toBe(false)
    expect(h.audit).toHaveBeenCalledTimes(1) // adoption never audits
  })

  it('conflicting_link_is_reported_not_overwritten', async () => {
    set({
      'ias_records.select': [{ data: { id: 'ias-1' } }],
      'deviation_actions.update': [{ data: [] }],
      'deviation_actions.select': [{ data: DEV }, { data: { ias_record_id: 'ias-OTHER' } }],
    })
    const res = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toContain('different IAS case')
    expect(h.calls.filter((c) => c === 'deviation_actions.update')).toHaveLength(1)
  })

  it('a zero-row update whose read-back equals ours is success', async () => {
    set({
      'ias_records.select': [{ data: { id: 'ias-1' } }],
      'deviation_actions.update': [{ data: [] }],
      'deviation_actions.select': [{ data: DEV }, { data: { ias_record_id: 'ias-1' } }],
    })
    expect(await fileIasFromDeviation({ deviationActionId: 'dev-1' })).toEqual({ ok: true, id: 'ias-1' })
  })

  it('a pre-read error is a fixed message and no blotter is minted', async () => {
    set({ 'ias_records.select': [{ data: null, error: { message: 'secret' } }] })
    const res = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(res).toEqual({ ok: false, error: "Couldn't check for an existing IAS — try again." })
    expect(minted()).toBe(false)
  })

  it.each([
    ['a permanent-out guard', { ...DEV, employees: { full_name: 'Juan', status: 'resigned' } }],
    ['no guard', { ...DEV, guard_id: null }],
    ['a deviation not flagged for discipline', { ...DEV, action_type: 'coaching' }],
  ])('refuses %s', async (_n, dev) => {
    h.script = { 'deviation_actions.select': [{ data: dev }] }
    expect(await fileIasFromDeviation({ deviationActionId: 'dev-1' })).toMatchObject({ ok: false })
    expect(minted()).toBe(false)
  })

  it('an insert 23505 re-reads, adopts the winner, reconciles, and mints no second row or audit', async () => {
    set({
      'ias_records.select': [{ data: null }, { data: { id: 'ias-WIN' } }],
      'ias_records.insert': [{ data: null, error: { code: '23505', message: 'dup' } }],
      'deviation_actions.update': [{ data: [{ id: 'dev-1' }] }],
    })
    expect(await fileIasFromDeviation({ deviationActionId: 'dev-1' })).toEqual({ ok: true, id: 'ias-WIN' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('an unexpected throw shows fixed copy (never the exception text) and logs a constant message', async () => {
    h.gate.mockRejectedValueOnce(new Error('secret detail'))
    const res = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(res).toEqual({ ok: false, error: "Couldn't file the IAS — try again." })
    expect(console.error).toHaveBeenCalledWith('[ias] file from deviation failed', expect.objectContaining({ recordId: 'dev-1' }))
  })

  it('a non-23505 insert failure logs the consumed blotter gap with a constant message and shows fixed copy', async () => {
    set({ 'ias_records.select': [{ data: null }], 'ias_records.insert': [{ data: null, error: { code: 'XX000', message: 'secret' } }] })
    const res = await fileIasFromDeviation({ deviationActionId: 'dev-1' })
    expect(JSON.stringify(res)).not.toContain('secret')
    expect(console.error).toHaveBeenCalledWith('[ias] deviation IAS insert failed; blotter number unused', expect.objectContaining({ recordId: 'dev-1' }))
  })
})
