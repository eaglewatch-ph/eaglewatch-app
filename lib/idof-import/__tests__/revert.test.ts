// lib/idof-import/__tests__/revert.test.ts
// revertRun's { error } reaches the import RunsPanel: a raw Postgres message must be replaced by a fixed sentence.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))

import { revertRun } from '../revert'

type DbErr = { code?: string; message: string } | null
let loadResult: { data: unknown; error: DbErr }
// What reads after the first one return, in order (the last one repeats; none = loadResult).
let rereadResults: { data: unknown; error: DbErr }[]
let reads: number
// A delete or un-enrich of this row fails.
let failOnId: string | null
let deletedIds: string[]
let clearedIds: string[]
let deleteError: DbErr
let updateError: DbErr
// Results handed to successive idof_import_runs status updates (last one repeats).
let statusResults: { error: DbErr }[]
let statusCalls: number

const admin = {
  from: (table: string) => {
    if (table === 'idof_import_runs') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              const n = reads++
              return (n && rereadResults[Math.min(n - 1, rereadResults.length - 1)]) || loadResult
            },
          }),
        }),
        update: () => ({
          eq: async () => statusResults[Math.min(statusCalls++, statusResults.length - 1)],
        }),
      }
    }
    return {
      delete: () => ({
        in: async (_col: string, ids: string[]) => { deletedIds.push(...ids); return { error: ids.includes(failOnId!) ? RAW : deleteError } },
      }),
      update: () => ({
        eq: async (_col: string, id: string) => { clearedIds.push(id); return { error: id === failOnId ? RAW : updateError } },
      }),
    }
  },
} as never

const STATUS_FAILED_MSG =
  'The imported rows were removed, but this import could not be marked as reverted. Do not revert it again. Refresh the page, and if it still shows as active, report it.'

const UNFINISHED_MSG =
  'This import was only partly undone, so some of its rows may still be there. Do not revert it again. Refresh the page, check the rows, and report it.'

const RAW = { code: '23503', message: 'update or delete on table "idof_entries" violates foreign key constraint "x_fkey" on table "y"' }

beforeEach(() => {
  loadResult = { data: { id: 'r1', status: 'committed', created_entry_ids: ['e1'], enriched: { e2: ['guard_count'] } }, error: null }
  deleteError = null
  updateError = null
  statusResults = [{ error: null }]
  statusCalls = 0
  rereadResults = []
  reads = 0
  failOnId = null
  deletedIds = []
  clearedIds = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('revertRun — error text', () => {
  it('a raw load error is replaced by the fixed fallback and logged', async () => {
    loadResult = { data: null, error: RAW }
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: 'Could not load the import run. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[idof-import] revert: run load failed', { runId: 'r1', error: RAW })
  })

  it('a raw delete error is replaced by the fixed fallback that keeps the "left revertible" hint', async () => {
    deleteError = RAW
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: 'Could not delete the imported rows — the run was left revertible, try again.' })
  })

  it('a raw un-enrich error is replaced by the fixed fallback', async () => {
    updateError = RAW
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: 'Could not undo the import on a row — the run was left revertible, try again.' })
  })

  // Each un-enrich commits on its own: "try again" would re-null a field filled on the cleared row since.
  it('an un-enrich that fails after another row was cleared on the first pass gives the unfinished result', async () => {
    loadResult = { data: { id: 'r1', status: 'committed', created_entry_ids: ['e1'], enriched: { e2: ['guard_count'], e3: ['guard_count'] } }, error: null }
    failOnId = 'e3'
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({
      error: UNFINISHED_MSG,
      partial: { deleted: 1, cleared: 1, unfinished: true },
    })
    expect(statusCalls).toBe(0)
  })

  // No code = no answer from the database: the clearing may have committed, so a retry could re-null a field filled since.
  it('a first un-enrich that loses its answer gives the unfinished result', async () => {
    updateError = { code: '', message: 'TypeError: fetch failed' }
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({
      error: UNFINISHED_MSG,
      partial: { deleted: 1, cleared: 0, unfinished: true },
    })
    expect(statusCalls).toBe(0)
  })

  it('a P0001 business message still passes through', async () => {
    deleteError = { code: 'P0001', message: 'Entry is locked by payroll.' }
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: 'Entry is locked by payroll.' })
  })

  it('success is unchanged', async () => {
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ ok: true, deleted: 1, cleared: 1 })
  })

  it('the final status update succeeds first time: ok, one update', async () => {
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ ok: true, deleted: 1, cleared: 1 })
    expect(statusCalls).toBe(1)
  })

  it('a failed final status update is retried once and ok when the retry lands', async () => {
    statusResults = [{ error: RAW }, { error: null }]
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ ok: true, deleted: 1, cleared: 1 })
    expect(statusCalls).toBe(2)
  })

  it('a final status update that fails twice returns the fixed message with the counts and logs the raw error', async () => {
    statusResults = [{ error: RAW }]
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({
      error: STATUS_FAILED_MSG,
      partial: { deleted: 1, cleared: 1 },
    })
    expect(statusCalls).toBe(2)
    expect(console.error).toHaveBeenCalledWith('[idof-import] revert: status update failed', { runId: 'r1', error: RAW })
  })
})

// "Hours changed on a date" splits a line and adds the copy to the run; that can commit after the revert has read it.
describe('revertRun — a line split while it runs', () => {
  const grown = { data: { created_entry_ids: ['e1', 'e1-copy'], enriched: { e2: ['guard_count'], 'e2-copy': ['guard_count'] } }, error: null }

  it('reads the run again and takes the copies too, then marks it reverted', async () => {
    rereadResults = [grown]
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ ok: true, deleted: 2, cleared: 2 })
    expect(deletedIds).toEqual(['e1', 'e1-copy'])
    expect(clearedIds).toEqual(['e2', 'e2-copy'])
    expect(statusCalls).toBe(1)
  })

  // Rows are already cleared by now: "try again" would re-null fields filled since.
  it('a second read that fails twice gives the unfinished result and does not mark the run', async () => {
    rereadResults = [{ data: null, error: RAW }]
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: UNFINISHED_MSG, partial: { deleted: 1, cleared: 1, unfinished: true } })
    expect(reads).toBe(3)
    expect(statusCalls).toBe(0)
  })

  it('a second read that fails once and then works ends ok', async () => {
    rereadResults = [{ data: null, error: RAW }, grown]
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ ok: true, deleted: 2, cleared: 2 })
    expect(statusCalls).toBe(1)
  })

  it.each([
    ['delete', 'e1-copy', { deleted: 1, cleared: 1 }],
    ['un-enrich', 'e2-copy', { deleted: 2, cleared: 1 }],
  ])('a failed %s on the second pass gives the unfinished result', async (_write, id, counts) => {
    rereadResults = [grown]
    failOnId = id
    expect(await revertRun(admin, 'r1', 'u1')).toEqual({ error: UNFINISHED_MSG, partial: { ...counts, unfinished: true } })
    expect(statusCalls).toBe(0)
  })
})
