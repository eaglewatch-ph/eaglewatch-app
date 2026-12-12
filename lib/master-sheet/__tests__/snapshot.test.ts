import { afterEach, describe, expect, it, vi } from 'vitest'

const fetchJobSpecsValues = vi.fn()
vi.mock('../google', () => ({ fetchJobSpecsValues: () => fetchJobSpecsValues() }))

const parseJobSpecs = vi.fn()
vi.mock('../parse', () => ({ parseJobSpecs: (v: unknown) => parseJobSpecs(v) }))

import { readAndSnapshot } from '../snapshot'
import { MasterSheetReadError } from '../types'

// A minimal service-role client: records every run update that matched. The run row starts 'running'; a filter on a column it no longer
// matches (the claim was taken over) updates nothing, as in Postgres. `fail_master_sheet_read` behaves as the SQL function: ONE step that moves a
// 'running' run to failed and drops its rows; on any other outcome it changes nothing. `deletes` counts direct row deletes from the worker (none are expected).
//   lostOkResponse: the 'ok' write commits in Postgres but its response never arrives (the call rejects).
//   okInFlight: the 'ok' write times out while still uncommitted (the run still reads 'running'), and the failure call errors too.
function fakeClient(opts: { lostOkResponse?: boolean; okInFlight?: boolean } = {}) {
  const deletes: string[] = []
  const updates: Record<string, unknown>[] = []
  const state = { rowsDeleted: false }
  const run: { outcome: string; error_kind: string | null } = { outcome: 'running', error_kind: null }
  const chain = (table: string) => ({
    insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'run-1' }, error: null }) }), then: (ok: (v: unknown) => void) => ok({ error: null }) }),
    update: (patch: Record<string, unknown>) => {
      const filters: Record<string, unknown> = {}
      const q = {
        eq: (k: string, v: unknown) => { filters[k] = v; return q },
        select: async () => {
          if (opts.okInFlight && patch.outcome === 'ok') throw new TypeError('request timed out')
          const matched = Object.entries(filters).every(([k, v]) => k === 'id' || (run as Record<string, unknown>)[k] === v)
          if (matched) { updates.push(patch); Object.assign(run, patch) }
          if (opts.lostOkResponse && patch.outcome === 'ok' && matched) throw new TypeError('fetch failed')
          return { data: matched ? [{ id: 'run-1' }] : [], error: null }
        },
      }
      return q
    },
    delete: () => ({ eq: async () => { deletes.push(table); return { error: null } } }),
  })
  const rpc = async (name: string, args: { p_run_id: string; p_error: string; p_kind: string }) => {
    if (name !== 'fail_master_sheet_read') throw new Error('unexpected rpc ' + name)
    if (opts.okInFlight) return { data: null, error: { code: '57014' } }
    const matched = run.outcome === 'running'
    if (matched) { updates.push({ outcome: 'failed', error: args.p_error, error_kind: args.p_kind }); Object.assign(run, { outcome: 'failed', error_kind: args.p_kind }); state.rowsDeleted = true }
    return { data: matched, error: null }
  }
  return { sb: { from: (t: string) => chain(t), rpc }, updates, run, deletes, state }
}

afterEach(() => vi.restoreAllMocks())

describe('readAndSnapshot failure record (#2576)', () => {
  it('a read that fails for a non-access reason saves its fixed kind, logs one constant line with the run id and the Error, and keeps the staff text', async () => {
    const err = new MasterSheetReadError('range-mismatch', 'Google returned a different range than requested')
    fetchJobSpecsValues.mockRejectedValue(err)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, updates, deletes, state } = fakeClient()
    await expect(readAndSnapshot(sb, 'manual', null)).rejects.toBe(err)
    expect(state.rowsDeleted).toBe(true) // a genuine failure still drops the partial rows, in the same step that fails the run
    expect(deletes).toEqual([])
    expect(updates).toEqual([expect.objectContaining({ outcome: 'failed', error_kind: 'range-mismatch', error: 'Could not read the sheet (Google did not answer as expected). Try again.' })])
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('[master-sheet] sheet read failed', { runId: 'run-1', kind: 'range-mismatch', error: err })
  })

  it('an error nobody classified is saved as "unknown", not dropped', async () => {
    fetchJobSpecsValues.mockRejectedValue(new TypeError('fetch failed'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, updates } = fakeClient()
    await expect(readAndSnapshot(sb, 'manual', null)).rejects.toThrow()
    expect(updates[0]).toMatchObject({ error_kind: 'unknown' })
  })

  // A check whose claim was taken over (the takeover marked its run failed and deleted its rows) must not mark its partial snapshot 'ok' when it finishes late.
  it('a read finishing after its claim was taken over does not become an ok read', async () => {
    const { sb, updates, run, deletes, state } = fakeClient()
    fetchJobSpecsValues.mockImplementation(async () => { run.outcome = 'failed'; run.error_kind = 'abandoned'; return [] })
    parseJobSpecs.mockReturnValue({ rows: [], problems: [] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readAndSnapshot(sb, 'cron', null, { runId: 'run-1' })).rejects.toThrow('Could not finish the sheet read')
    expect(run.outcome).toBe('failed')
    expect(updates.some((u) => u.outcome === 'ok')).toBe(false)
    // the late worker's own failure write must not replace the takeover's record (kind 'abandoned' + its time-limit text)
    expect(run.error_kind).toBe('abandoned')
    expect(updates).toEqual([])
    // the takeover already failed the run and deleted its rows (a batch after that is refused by the rows trigger): nothing left for the worker to delete
    expect(state.rowsDeleted).toBe(false)
    expect(deletes).toEqual([])
  })

  // The 'ok' write committed but its response was lost: the run is 'ok', so its saved rows must stay (an ok run with no rows would pair against an empty sheet).
  it('a lost response to the ok write keeps the run ok and does not delete its rows', async () => {
    const { sb, run, deletes, state } = fakeClient({ lostOkResponse: true })
    fetchJobSpecsValues.mockResolvedValue([])
    parseJobSpecs.mockReturnValue({ rows: [], problems: [] })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readAndSnapshot(sb, 'cron', null, { runId: 'run-1' })).rejects.toThrow('fetch failed')
    expect(run.outcome).toBe('ok')
    expect(state.rowsDeleted).toBe(false)
    expect(deletes).toEqual([])
  })

  // The 'ok' write is still running in Postgres when the worker gives up and the failure call fails as well: a re-read would still say 'running'. Deleting then
  // would leave the 'ok' that commits afterwards with no rows; the takeover / prune sweep drops a read left 'running', rows included.
  it('an ok write still in flight whose failure call also fails deletes nothing and leaves the run alone', async () => {
    const { sb, run, deletes, state } = fakeClient({ okInFlight: true })
    fetchJobSpecsValues.mockResolvedValue([])
    parseJobSpecs.mockReturnValue({ rows: [], problems: [] })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(readAndSnapshot(sb, 'cron', null, { runId: 'run-1' })).rejects.toThrow('request timed out')
    // the failed fail-call is not swallowed: one constant line with the run id and the error code (never its text)
    expect(log).toHaveBeenCalledWith('[master-sheet] could not fail the read', { runId: 'run-1', code: '57014' })
    expect(log).toHaveBeenCalledTimes(2)
    expect(run.outcome).toBe('running')
    expect(state.rowsDeleted).toBe(false)
    expect(deletes).toEqual([])
  })
})
