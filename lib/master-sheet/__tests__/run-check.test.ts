import { beforeEach, describe, expect, it, vi } from 'vitest'

const readAndSnapshot = vi.fn()
const loadCheckInputs = vi.fn()
const captured: unknown[] = []
vi.mock('@sentry/nextjs', () => ({ captureException: (e: unknown) => captured.push(e) }))
vi.mock('../snapshot', async (orig) => ({ ...(await orig<typeof import('../snapshot')>()), readAndSnapshot: (...a: unknown[]) => readAndSnapshot(...a) }))
vi.mock('../load-inputs', () => ({ loadCheckInputs: () => loadCheckInputs() }))
// A paged read returns the rows its query builder was given for that table (see fake()).
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async (build: () => { __rows?: unknown[] }) => build().__rows ?? [] }))

import { runMasterSheetCheck } from '../run-check'
import { MasterSheetReadError } from '../types'

const EMPTY_INPUTS = { links: [], dets: [], batches: [], idofsByDetachment: new Map() }

function fake(rpcs: Record<string, unknown>, tables: Record<string, unknown[]> = {}) {
  const calls: { name: string; args: unknown }[] = []
  const runUpdates: Record<string, unknown>[] = []
  const sb = {
    rpc: async (name: string, args: unknown) => {
      calls.push({ name, args })
      const r = rpcs[name]
      return r instanceof Error ? { data: null, error: { code: 'XX000', message: r.message } } : { data: r ?? null, error: null }
    },
    from: (table: string) => ({
      select: () => { const q = { eq: () => q, order: () => q, __rows: tables[table] ?? [] }; return q },
      update: (patch: Record<string, unknown>) => { runUpdates.push(patch); const q = { eq: () => q, then: (f: (v: unknown) => unknown) => f({ error: null }) }; return q },
    }),
  }
  return { sb, calls, runUpdates }
}

beforeEach(() => {
  readAndSnapshot.mockReset().mockResolvedValue({ runId: 'run-1', rows: [], problems: [] })
  loadCheckInputs.mockReset().mockResolvedValue(EMPTY_INPUTS)
  captured.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('runMasterSheetCheck', () => {
  // The failure it guards: an empty or half-read check publishing and "resolving" yesterday's open differences.
  it('a failed Google read publishes nothing, so yesterday\'s open differences stay, and the check is marked failed with the read\'s own text and kind', async () => {
    readAndSnapshot.mockRejectedValue(new MasterSheetReadError('sheets-http', 'Google Sheets read failed (503)'))
    const { sb, calls, runUpdates } = fake({ claim_master_sheet_check: 'run-1' })
    await expect(runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).rejects.toThrow()
    expect(calls.map((c) => c.name)).toEqual(['claim_master_sheet_check'])
    expect(runUpdates).toEqual([expect.objectContaining({ check_outcome: 'failed', error_kind: 'sheets-http' })])
  })

  it('an app-side read that fails AFTER a good Google read also publishes nothing', async () => {
    loadCheckInputs.mockRejectedValue(new Error('idof read failed'))
    const { sb, calls, runUpdates } = fake({ claim_master_sheet_check: 'run-1' })
    await expect(runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).rejects.toThrow('idof read failed')
    expect(calls.map((c) => c.name)).toEqual(['claim_master_sheet_check'])
    expect(runUpdates).toEqual([expect.objectContaining({ check_outcome: 'failed', error: 'The check could not finish. Try again.' })])
  })

  it('a check another run already holds is skipped without reading the sheet', async () => {
    const { sb } = fake({ claim_master_sheet_check: null })
    expect(await runMasterSheetCheck(sb, 'manual', 'u1', '2026-11-23')).toEqual({ skipped: true, reason: 'running' })
    expect(readAndSnapshot).not.toHaveBeenCalled()
  })

  it('a publish refused because a newer check already published is skipped, not failed, and does not prune', async () => {
    const { sb, calls, runUpdates } = fake({ claim_master_sheet_check: 'run-1', publish_master_sheet_check: { published: false, skipped: true, reason: 'newer_published' } })
    expect(await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).toEqual({ skipped: true, reason: 'newer_published' })
    expect(calls.map((c) => c.name)).not.toContain('prune_master_sheet_runs')
    expect(runUpdates).toEqual([])
  })

  it('a published check returns its counts and prunes reads older than 30 days (#2507)', async () => {
    const { sb, calls } = fake({ claim_master_sheet_check: 'run-1', publish_master_sheet_check: { published: true, open: 4, resolved: 1 } })
    expect(await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).toEqual({ runId: 'run-1', open: 4, resolved: 1 })
    expect(calls.at(-1)).toEqual({ name: 'prune_master_sheet_runs', args: { p_keep_days: 30 } })
  })
})

describe('runMasterSheetCheck — auto-pair', () => {
  const sheetRow = (rowId: string, name: string) => ({ rowId, name, isLive: true, status: 'operational' })
  // Sheet: Alpha and Bravo each match one detachment by name; "Combo / Two" is a slash row; Charlie has two same-named detachments (ambiguous).
  const tables = {
    master_sheet_rows: [sheetRow('RA', 'Alpha'), sheetRow('RB', 'Bravo'), sheetRow('RS', 'Combo / Two'), sheetRow('RC', 'Charlie')].map((data, i) => ({ row_number: i + 1, data })),
    detachments: ['Alpha', 'Bravo', 'Combo / Two', 'Charlie', 'Charlie'].map((name, i) => ({ id: `d${i + 1}`, name, status: 'operational', parent_detachment_id: null, is_main_office: false })),
  }

  // The failure it guards: pairing AFTER the compare inputs load (the same morning's check would not compare the new sites), or pairing a slash / ambiguous row.
  it('offers exactly the exact suggestions of the read it just made, with the name each was matched on, before the compare inputs load', async () => {
    const order: string[] = []
    loadCheckInputs.mockImplementation(async () => { order.push('load-inputs'); return EMPTY_INPUTS })
    const { sb, calls } = fake({ claim_master_sheet_check: 'run-1', master_sheet_auto_pair: [{ sheet_row_id: 'RA', detachment_id: 'd1' }], publish_master_sheet_check: { published: true, open: 0, resolved: 0 } }, tables)
    const rpc = sb.rpc
    sb.rpc = async (name: string, args: unknown) => { order.push(name); return rpc(name, args) }
    await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')
    expect(calls.find((c) => c.name === 'master_sheet_auto_pair')?.args).toEqual({
      p_run_id: 'run-1',
      p_pairs: [{ sheet_row_id: 'RA', detachment_id: 'd1', detachment_name: 'Alpha' }, { sheet_row_id: 'RB', detachment_id: 'd2', detachment_name: 'Bravo' }],
    })
    expect(order.indexOf('master_sheet_auto_pair')).toBeGreaterThan(-1)
    expect(order.indexOf('master_sheet_auto_pair')).toBeLessThan(order.indexOf('load-inputs'))
  })

  // The failure it guards: a database error in the new step failing the whole morning check, so nothing is compared or published.
  it('an auto-pair RPC error does not fail the check: it still compares and publishes', async () => {
    const { sb, calls, runUpdates } = fake({ claim_master_sheet_check: 'run-1', master_sheet_auto_pair: new Error('boom'), publish_master_sheet_check: { published: true, open: 3, resolved: 0 } }, tables)
    expect(await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).toEqual({ runId: 'run-1', open: 3, resolved: 0 })
    expect(calls.map((c) => c.name)).toContain('publish_master_sheet_check')
    expect(runUpdates).toEqual([])
  })

  it('a thrown error in the auto-pair step does not fail the check either', async () => {
    const { sb } = fake({ claim_master_sheet_check: 'run-1', publish_master_sheet_check: { published: true, open: 0, resolved: 0 } }, tables)
    const rpc = sb.rpc
    sb.rpc = async (name: string, args: unknown) => { if (name === 'master_sheet_auto_pair') throw new Error('network'); return rpc(name, args) }
    expect(await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')).toEqual({ runId: 'run-1', open: 0, resolved: 0 })
  })

  // The failure it guards (#2808): the database call now yields (55P03, nothing written) when a staff edit holds a lock; if that were swallowed like any other error,
  // every busy day would be a silent 0 pairs. It retries after a pause, and when it stays busy it raises ONE constant-message Sentry error; the check still goes on.
  describe('when the database yields to a staff edit (55P03)', () => {
    const busy = { data: null, error: { code: '55P03', message: 'could not obtain lock on relation "public.detachments"' } }
    const run = async (answers: unknown[]) => {
      vi.useFakeTimers()
      const { sb, calls } = fake({ claim_master_sheet_check: 'run-1', publish_master_sheet_check: { published: true, open: 0, resolved: 0 } }, tables)
      const rpc = sb.rpc
      let n = 0
      sb.rpc = async (name: string, args: unknown) => (name === 'master_sheet_auto_pair' ? (calls.push({ name, args }), answers[n++]) : rpc(name, args)) as never
      const p = runMasterSheetCheck(sb, 'cron', null, '2026-11-23')
      await vi.advanceTimersByTimeAsync(7000)
      const result = await p
      vi.useRealTimers()
      return { result, pairCalls: calls.filter((c) => c.name === 'master_sheet_auto_pair').length }
    }

    it('retries twice and, when every attempt yields, reports one constant-message error and still publishes', async () => {
      const { result, pairCalls } = await run([busy, busy, busy])
      expect(pairCalls).toBe(3)
      expect(captured).toHaveLength(1)
      expect((captured[0] as Error).message).toBe('master_sheet_auto_pair yielded to staff edits on every attempt')
      expect(result).toEqual({ runId: 'run-1', open: 0, resolved: 0 })
    })

    it('a retry that gets through reports nothing', async () => {
      const { result, pairCalls } = await run([busy, { data: [{ sheet_row_id: 'RA', detachment_id: 'd1' }], error: null }])
      expect(pairCalls).toBe(2)
      expect(captured).toHaveLength(0)
      expect(result).toEqual({ runId: 'run-1', open: 0, resolved: 0 })
    })
  })

  it('nothing exact means no auto-pair call', async () => {
    const { sb, calls } = fake({ claim_master_sheet_check: 'run-1', publish_master_sheet_check: { published: true, open: 0, resolved: 0 } }, { ...tables, detachments: [] })
    await runMasterSheetCheck(sb, 'cron', null, '2026-11-23')
    expect(calls.map((c) => c.name)).not.toContain('master_sheet_auto_pair')
  })
})
