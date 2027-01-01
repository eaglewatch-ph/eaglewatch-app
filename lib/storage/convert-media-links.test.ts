// The link conversion rewrites rows, so these tests pin WHEN it may write: each case names the production failure it catches.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))

import { LAST_RUN_KEY, runMediaLinkJob, RUN_CLAIM_KEY } from './convert-media-links'

const NOW = Date.parse('2027-03-01T19:00:00Z')
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()
const WRITES = ['media_link_cleanup_snapshot', 'media_link_cleanup_lists_clear', 'media_links_convert_batch', 'media_links_restore_batch']
const SCOPE = [
  { ord: 2, table_name: 'guard_soundoffs', column_name: 'photo_url', is_array: false, bucket: 'photos' },
  { ord: 1, table_name: 'detachments', column_name: 'photo_url', is_array: false, bucket: 'photos' },
]
const counts = { app_form: 0, old_form: 0, unreadable: 0, drops_name: 0, no_file: 0, in_ledger: 0 }
const report = (over: Record<string, unknown> = {}) => ({
  columns: [{ ord: 1, table: 'detachments', column: 'photo_url', in_scope: true, ...counts, hosts: {} }],
  totals: counts,
  out_of_scope_old_form: 0,
  backup_rows: 0,
  lists: { before: null, after: null },
  ...over,
})
const page = (over: Record<string, unknown> = {}) => ({
  converted: 0, restored: 0, skipped_locked: 0, left_unreadable: 0, edited_since: 0, last_id: null, more: false, ...over,
})

interface World {
  conversion?: boolean
  restore?: boolean
  /** The clean-up's switch row; null = no row. Default: off for an hour. */
  cleanup?: { enabled: boolean; updated_at: string } | null
  cleanupError?: boolean
  report?: unknown
  /** Answer of each batch call, in call order; the last one repeats. */
  pages?: Array<Record<string, unknown> | 'error'>
  /** Milliseconds the clock moves during each batch call, in call order (default 0). */
  batchMs?: number[]
  claimHeld?: boolean
  lastRunError?: boolean
  /** Runs while batch call `i` is in the database: somebody changes a switch row in Settings. */
  duringBatch?: (i: number, switches: Record<string, unknown>) => void
}

function world(w: World = {}) {
  const clock = { t: NOW }
  const rpc: Array<{ fn: string; args: Record<string, unknown> }> = []
  const settings = new Map<string, string>()
  if (w.claimHeld) settings.set(RUN_CLAIM_KEY, `${new Date().toISOString()} other-run`)
  let claimWrites = 0
  let batches = 0
  const switches: Record<string, unknown> = {
    'storage.media_link_conversion': { enabled: w.conversion === true },
    'storage.media_link_restore': { enabled: w.restore === true },
    'storage.orphan_cleanup': w.cleanup === undefined ? { enabled: false, updated_at: minutesAgo(60) } : w.cleanup,
  }
  const sb = {
    from: (table: string) => {
      const filters: Record<string, string> = {}
      let patch: string | null = null
      const chain = {
        select: () => {
          if (patch === null) return chain
          const hit = settings.get(filters.key) === filters.value
          if (hit) settings.set(filters.key, patch)
          return Promise.resolve({ data: hit ? [{ key: filters.key }] : [], error: null })
        },
        eq: (col: string, value: string) => { filters[col] = value; return chain },
        update: (row: { value: string }) => { claimWrites++; patch = row.value; return chain },
        upsert: async (row: { key: string; value: string }) => {
          if (row.key === LAST_RUN_KEY) {
            if (w.lastRunError) return { error: { code: '57014', message: 'x' } }
            settings.set(row.key, row.value)
            return { error: null }
          }
          claimWrites++
          if (!settings.has(row.key)) settings.set(row.key, row.value)
          return { error: null }
        },
        maybeSingle: async () => {
          if (table === 'app_settings') return { data: { value: settings.get(filters.key) }, error: null }
          if (filters.key === 'storage.orphan_cleanup' && w.cleanupError) return { data: null, error: { message: 'x' } }
          return { data: switches[filters.key], error: null }
        },
      }
      return chain
    },
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      rpc.push({ fn, args })
      if (fn === 'media_links_conversion_report') return { data: w.report ?? report(), error: null }
      if (fn === 'media_link_conversion_scope') return { data: SCOPE, error: null }
      if (fn === 'media_link_cleanup_snapshot' || fn === 'media_link_cleanup_lists_clear') return { data: 3, error: null }
      const i = batches++
      clock.t += w.batchMs?.[i] ?? 0
      w.duringBatch?.(i, switches)
      const answer = w.pages?.[Math.min(i, w.pages.length - 1)] ?? page()
      return answer === 'error' ? { data: null, error: { code: '57014', message: 'x' } } : { data: answer, error: null }
    },
  }
  const sleep = vi.fn(async () => {})
  return {
    run: () => runMediaLinkJob(sb, { now: () => clock.t, sleep, runId: 'run-1' }),
    sleep,
    writes: () => rpc.filter((c) => WRITES.includes(c.fn)),
    batches: () => rpc.filter((c) => c.fn.endsWith('_batch')).map((c) => c.args),
    lists: () => rpc.filter((c) => c.fn === 'media_link_cleanup_snapshot').map((c) => c.args.p_label),
    names: () => rpc.map((c) => c.fn),
    claimWrites: () => claimWrites,
    claim: () => settings.get(RUN_CLAIM_KEY),
    lastRun: () => JSON.parse(settings.get(LAST_RUN_KEY) ?? 'null'),
  }
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('media link job: when nothing may be written', () => {
  // Failure: a job nobody switched on rewrites rows.
  it('both switches off: only the report is read, a healthy skip', async () => {
    const w = world()
    const out = await w.run()
    expect(out).toMatchObject({ skipped: true, mode: 'report' })
    expect(out.degraded).toBeUndefined()
    expect(w.names()).toEqual(['media_links_conversion_report'])
    expect(w.claimWrites()).toBe(0)
  })

  // Failure: the counts of a report-only run are seen by nobody, or a failed note of them reports the finished run as failed.
  it('the answer of a run is kept to read later; failing to keep it does not fail the run', async () => {
    const w = world()
    const out = await w.run()
    expect(w.lastRun()).toMatchObject({ at: expect.any(String), mode: 'report', report: out.report })
    expect(await world({ lastRunError: true }).run()).toMatchObject({ skipped: true, mode: 'report' })
  })

  // Failure: a conversion and its way back run against each other.
  it('both switches on: nothing is done and the run says why', async () => {
    const w = world({ conversion: true, restore: true })
    expect(await w.run()).toMatchObject({ skipped: true, degraded: true, reason: expect.stringContaining('both on') })
    expect(w.writes()).toEqual([])
    expect(w.claimWrites()).toBe(0)
  })

  // Failure: files are deleted for good while (or just after) the clean-up could still be running against rows being rewritten.
  it.each([
    ['still on', { enabled: true, updated_at: minutesAgo(60) }, 'still on', true],
    ['switch row gone', null, 'missing', true],
    ['off for 9 minutes only', { enabled: false, updated_at: minutesAgo(9) }, 'less than 10 minutes', undefined],
  ])('clean-up %s: neither mode writes anything', async (_name, cleanup, why, degraded) => {
    for (const mode of [{ conversion: true }, { restore: true }]) {
      const w = world({ ...mode, cleanup })
      const out = await w.run()
      expect(out).toMatchObject({ skipped: true, reason: expect.stringContaining(why) })
      expect(out.degraded).toBe(degraded)
      expect(w.writes()).toEqual([])
      expect(w.claimWrites()).toBe(0)
    }
  })

  // Failure: a switch that could not be read is taken for "off".
  it('a clean-up switch that cannot be read fails the run, nothing written', async () => {
    const w = world({ conversion: true, cleanupError: true })
    await expect(w.run()).rejects.toThrow('could not be read')
    expect(w.writes()).toEqual([])
  })

  // Failure: the job reports a finished conversion while a column it never touches still holds the old form.
  it('an old form outside the covered columns: nothing written, and the claim is given back', async () => {
    const w = world({ conversion: true, report: report({ out_of_scope_old_form: 2 }) })
    expect(await w.run()).toMatchObject({ skipped: true, degraded: true, reason: expect.stringContaining('does not cover') })
    expect(w.writes()).toEqual([])
    expect(w.claim()).toBe('')
  })

  // Failure: two overlapping runs both take the same file list, and one of them fails every time.
  it('another run holds the claim: nothing written', async () => {
    const w = world({ conversion: true, claimHeld: true })
    expect(await w.run()).toMatchObject({ skipped: true, reason: expect.stringContaining('Another run') })
    expect(w.writes()).toEqual([])
  })

  // Failure: a renamed field reads as "not taken" or as "0 converted", so the 'after' list is taken with nothing converted.
  it('an answer in an unexpected shape fails the run', async () => {
    const noLists = world({ conversion: true, report: report({ lists: {} }) })
    await expect(noLists.run()).rejects.toThrow('shape')
    expect(noLists.writes()).toEqual([])
    const renamed = world({ conversion: true, pages: [{ done: 500, skipped_locked: 0, last_id: null, more: false }] })
    await expect(renamed.run()).rejects.toThrow('shape')
    expect(renamed.lists()).toEqual(['before'])
  })
})

describe('media link job: conversion', () => {
  // Failure: rows are rewritten before the "before" list exists, or the big table runs before the small canaries.
  it("takes the 'before' list first, then converts in scope order, page by page, with no 'after' list yet", async () => {
    const w = world({ conversion: true, pages: [page({ converted: 500, last_id: 'id-500', more: true }), page({ converted: 7 }), page({ converted: 1 })] })
    expect(await w.run()).toMatchObject({ converted: 508, before_list: 3, after_list: null, truncated: false })
    expect(w.names().indexOf('media_link_cleanup_snapshot')).toBeLessThan(w.names().indexOf('media_links_convert_batch'))
    expect(w.batches().map((a) => [a.p_table, a.p_after, a.p_limit, a.p_run_id])).toEqual([
      ['detachments', null, 500, 'run-1'],
      ['detachments', 'id-500', 500, 'run-1'],
      ['guard_soundoffs', null, 500, 'run-1'],
    ])
    expect(w.sleep.mock.calls).toEqual([[250], [250]])
    expect(w.lists()).toEqual(['before'])
  })

  // Failure: a second 'before' is refused by the database, so every run after the first one fails.
  it("a pass that converts 0 and skips 0 takes the 'after' list, without retaking 'before'", async () => {
    const w = world({ conversion: true, report: report({ lists: { before: 9, after: null } }) })
    expect(await w.run()).toMatchObject({ converted: 0, before_list: null, after_list: 3 })
    expect(w.lists()).toEqual(['after'])
  })

  // Failure: the 'after' list (the proof that the job is done) is taken while rows are still unconverted.
  it("no 'after' list when a row was locked or the time budget ended the pass", async () => {
    const taken = report({ lists: { before: 9, after: null } })
    const locked = world({ conversion: true, report: taken, pages: [page({ skipped_locked: 1 }), page()] })
    expect(await locked.run()).toMatchObject({ skipped_locked: 1, after_list: null })
    expect(locked.lists()).toEqual([])
    const slow = world({ conversion: true, report: taken, batchMs: [240_000] })
    expect(await slow.run()).toMatchObject({ truncated: true, after_list: null })
    expect(slow.batches()).toHaveLength(1)
    expect(slow.lists()).toEqual([])
  })

  // Failure: the job goes on rewriting (or fails on a taken list) after the two lists that are compared were both taken.
  it("once the 'after' list is taken it only reports", async () => {
    const w = world({ conversion: true, report: report({ lists: { before: 9, after: 9 } }) })
    expect(await w.run()).toMatchObject({ skipped: true, reason: expect.stringContaining('finished') })
    expect(w.writes()).toEqual([])
  })

  // Failure: a heavy table keeps running into the database's 8 s limit at full batch size.
  it('halves the batch after each slow one, never below 50', async () => {
    const more = (n: number) => page({ converted: 1, last_id: `id-${n}`, more: true })
    const w = world({ conversion: true, pages: [more(1), more(2), more(3), more(4), more(5), page()], batchMs: [2001, 2001, 2001, 2001, 2001] })
    await w.run()
    expect(w.batches().map((a) => a.p_limit)).toEqual([500, 250, 125, 62, 50, 50, 50])
  })

  // Failure: a refused batch is passed over, the run counts as good and later batches keep writing.
  it('the first failed batch stops the run, which fails and says what was already done', async () => {
    const w = world({ conversion: true, pages: [page({ converted: 40 }), 'error'] })
    await expect(w.run()).rejects.toThrow('Stopped at guard_soundoffs.photo_url after 40 row(s) converted')
    expect(w.batches()).toHaveLength(2)
    expect(w.lists()).toEqual(['before'])
    expect(w.claim()).toBe('')
  })

  // Failure: after a stopped run the saved note still shows an earlier run's counts, or a failed note hides why the run stopped.
  it('a stopped run leaves a failed note and still fails with its own error', async () => {
    const stopped = 'Stopped at guard_soundoffs.photo_url after 40 row(s) converted in this run: media_links_convert_batch failed (database code 57014).'
    const w = world({ conversion: true, pages: [page({ converted: 40 }), 'error'] })
    await expect(w.run()).rejects.toThrow(stopped)
    expect(w.lastRun()).toEqual({ at: expect.any(String), failed: true, reason: stopped })
    const unsaved = world({ conversion: true, lastRunError: true, pages: [page({ converted: 40 }), 'error'] })
    await expect(unsaved.run()).rejects.toThrow(stopped)
  })
})

describe('media link job: the way back', () => {
  // Failure: the file lists are thrown away while rows are still waiting to be restored.
  it('clears the lists only after a full pass that restores 0 and skips 0', async () => {
    const taken = report({ lists: { before: 9, after: 9 } })
    for (const pages of [[page({ restored: 2 }), page()], [page({ skipped_locked: 1 }), page()]]) {
      const w = world({ restore: true, report: taken, pages })
      expect(await w.run()).toMatchObject({ mode: 'restore', lists_cleared: null })
      expect(w.names()).not.toContain('media_link_cleanup_lists_clear')
    }
    const done = world({ restore: true, report: taken, pages: [page({ edited_since: 1 }), page()] })
    expect(await done.run()).toMatchObject({ mode: 'restore', restored: 0, edited_since: 1, lists_cleared: 3 })
    expect(done.batches().map((a) => 'p_run_id' in a)).toEqual([false, false])
    expect(done.lists()).toEqual([])
  })
})

describe('media link job: a switch changed during a run', () => {
  const morePages = page({ converted: 1, restored: 1, last_id: 'id-1', more: true })
  const set = (key: string, row: unknown) => (_i: number, switches: Record<string, unknown>) => { switches[key] = row }

  // Failure: the owner turns the switch off (or starts the undo) and the run goes on writing batches.
  it.each([
    ['the conversion switch went off', 'storage.media_link_conversion', { enabled: false }, undefined],
    ['the restore switch went on', 'storage.media_link_restore', { enabled: true }, true],
  ])('%s: no further batch', async (_name, key, row, degraded) => {
    const w = world({ conversion: true, pages: [morePages], duringBatch: set(key, row) })
    const out = await w.run()
    expect(out).toMatchObject({ converted: 1, truncated: false, after_list: null, reason: expect.any(String) })
    expect(out.degraded).toBe(degraded)
    expect(w.batches()).toHaveLength(1)
    expect(w.claim()).toBe('')
  })

  // Failure: the clean-up comes on and links go on being rewritten while files are deleted for good.
  it.each([{ conversion: true }, { restore: true }])('the clean-up came on (%o): no further batch', async (mode) => {
    const cleanupOn = set('storage.orphan_cleanup', { enabled: true, updated_at: minutesAgo(0) })
    const w = world({ ...mode, pages: [morePages], duringBatch: cleanupOn })
    expect(await w.run()).toMatchObject({ degraded: true, reason: expect.stringContaining('still on') })
    expect(w.batches()).toHaveLength(1)
  })

  // Failure: a run that has to stop still takes the 'after' list, or throws the two lists away.
  it("a switch changed during the last batch: no 'after' list, no clearing", async () => {
    const onLast = (key: string) => (i: number, switches: Record<string, unknown>) => {
      if (i === 1) switches[key] = { enabled: false }
    }
    const convert = world({ conversion: true, duringBatch: onLast('storage.media_link_conversion') })
    expect(await convert.run()).toMatchObject({ after_list: null })
    expect(convert.lists()).toEqual(['before'])
    const restore = world({ restore: true, report: report({ lists: { before: 9, after: 9 } }), duringBatch: onLast('storage.media_link_restore') })
    expect(await restore.run()).toMatchObject({ lists_cleared: null })
    expect(restore.names()).not.toContain('media_link_cleanup_lists_clear')
  })

  // Failure: a half-done undo leaves links in the old form and the "finished" conversion reports healthy.
  it("'after' list taken but links in the old form again: degraded, nothing written", async () => {
    const column = { ord: 1, table: 'detachments', column: 'photo_url', in_scope: true, ...counts, old_form: 4, unreadable: 5, hosts: {} }
    const w = world({ conversion: true, report: report({ columns: [column], lists: { before: 9, after: 9 } }) })
    expect(await w.run()).toMatchObject({ skipped: true, degraded: true, reason: expect.stringContaining('4 link(s)') })
    expect(w.writes()).toEqual([])
  })
})
