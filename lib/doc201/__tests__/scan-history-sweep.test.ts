import { beforeEach, describe, expect, it, vi } from 'vitest'

// The daily scan-history sweep: pending rows (remove the object if still present, then finish), missing rows (begin 'missing' then
// finish), a storage error tolerated per row.

vi.mock('server-only', () => ({}))
import { runScanHistorySweep } from '../scan-history-sweep'

const h = vi.hoisted(() => ({
  candidates: [] as any[],
  begin: {} as Record<number, any>,
  finish: {} as Record<number, any>,
  removeError: {} as Record<string, any>,
  calls: [] as Array<{ fn: string; args: any }>,
  removed: [] as Array<{ bucket: string; paths: string[] }>,
}))

function sb() {
  return {
    rpc: vi.fn(async (fn: string, args: any) => {
      h.calls.push({ fn, args })
      if (fn === 'doc201_scan_history_sweep_candidates') return { data: h.candidates }
      if (fn === 'doc201_scan_history_purge_begin') return { data: h.begin[args.p_history_id] ?? { status: 'pending' } }
      if (fn === 'doc201_scan_history_purge_finish') return { data: h.finish[args.p_history_id] ?? { status: 'purged' } }
      return { data: null }
    }),
    storage: {
      from: (bucket: string) => ({
        remove: async (paths: string[]) => { h.removed.push({ bucket, paths }); return { error: h.removeError[paths[0]] ?? null } },
      }),
    },
  }
}
const row = (over: Partial<any> = {}) => ({
  history_id: 1, kind: 'pending', file_path: 'emp/a.jpg', bucket: 'employee-documents', object_exists: true, purge_reason: 'manual', ...over,
})
const fnCalls = (fn: string) => h.calls.filter((c) => c.fn === fn)

beforeEach(() => {
  h.candidates = []; h.begin = {}; h.finish = {}; h.removeError = {}; h.calls = []; h.removed = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('runScanHistorySweep', () => {
  it('pending row whose object still exists: remove it, then finish (null actor)', async () => {
    h.candidates = [row()]
    const r = await runScanHistorySweep(sb())
    expect(h.removed).toEqual([{ bucket: 'employee-documents', paths: ['emp/a.jpg'] }])
    expect(fnCalls('doc201_scan_history_purge_finish')[0].args).toEqual({ p_history_id: 1, p_actor: null })
    // R1-B1: the eligibility check is re-run (with the request's own reason) before the delete
    expect(fnCalls('doc201_scan_history_purge_begin').map((c) => c.args)).toEqual([{ p_history_id: 1, p_actor: null, p_reason: 'manual' }])
    expect(r).toMatchObject({ scanCandidates: 1, scanPurged: 1, scanErrors: 0 })
  })

  it('R1-B1: a pending row whose path a record points at since is NOT deleted or stamped', async () => {
    h.candidates = [row({ purge_reason: 'retention' })]
    h.begin[1] = { status: 'live_reference' }
    const r = await runScanHistorySweep(sb())
    expect(fnCalls('doc201_scan_history_purge_begin')[0].args.p_reason).toBe('retention')
    expect(h.removed).toHaveLength(0)
    expect(fnCalls('doc201_scan_history_purge_finish')).toHaveLength(0)
    expect(r).toMatchObject({ scanPurged: 0, scanSkipped: 1, scanErrors: 0 })
  })

  it('pending row whose object is already gone: just stamp (no storage call)', async () => {
    h.candidates = [row({ object_exists: false })]
    await runScanHistorySweep(sb())
    expect(h.removed).toHaveLength(0)
    expect(fnCalls('doc201_scan_history_purge_finish')).toHaveLength(1)
  })

  it("missing row: begin with reason 'missing' and a null actor, then finish", async () => {
    h.candidates = [row({ kind: 'missing', object_exists: false, purge_reason: 'missing' })]
    const r = await runScanHistorySweep(sb())
    expect(fnCalls('doc201_scan_history_purge_begin')[0].args).toEqual({ p_history_id: 1, p_actor: null, p_reason: 'missing' })
    expect(h.removed).toHaveLength(0)
    expect(fnCalls('doc201_scan_history_purge_finish')).toHaveLength(1)
    expect(r.scanPurged).toBe(1)
  })

  it('missing row refused by begin (live reference / object exists): not stamped, skipped', async () => {
    h.candidates = [row({ kind: 'missing', object_exists: false })]
    h.begin[1] = { status: 'live_reference' }
    const r = await runScanHistorySweep(sb())
    expect(fnCalls('doc201_scan_history_purge_finish')).toHaveLength(0)
    expect(r).toMatchObject({ scanPurged: 0, scanSkipped: 1, scanErrors: 0 })
  })

  it('a storage error on one row is tolerated: it is not stamped and the next row still runs', async () => {
    h.candidates = [row({ history_id: 1, file_path: 'emp/bad.jpg' }), row({ history_id: 2, file_path: 'emp/ok.jpg' })]
    h.removeError['emp/bad.jpg'] = { message: 'denied' }
    const r = await runScanHistorySweep(sb())
    expect(fnCalls('doc201_scan_history_purge_finish').map((c) => c.args.p_history_id)).toEqual([2])
    expect(r).toMatchObject({ scanPurged: 1, scanErrors: 1 })
  })

  it('finish refusing (object still in storage) is skipped, not stamped as purged', async () => {
    h.candidates = [row()]
    h.finish[1] = { status: 'object_exists' }
    const r = await runScanHistorySweep(sb())
    expect(r).toMatchObject({ scanPurged: 0, scanSkipped: 1 })
  })

  it('never touches another bucket or a path that escapes the folder', async () => {
    h.candidates = [row({ history_id: 1, bucket: 'other' }), row({ history_id: 2, file_path: '../x.jpg' }), row({ history_id: 3, file_path: null })]
    const r = await runScanHistorySweep(sb())
    expect(h.removed).toHaveLength(0)
    expect(r.scanSkipped).toBe(3)
  })

  it('a failing candidates read throws (the run fails loudly)', async () => {
    const bad = { rpc: async () => ({ error: { code: 'x' } }), storage: { from: () => ({}) } }
    await expect(runScanHistorySweep(bad)).rejects.toThrow()
  })
})
