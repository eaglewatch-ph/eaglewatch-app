import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildRunRecord, recordAutoCloseRun, loadLastAutoCloseRun, lastRunText } from '../auto-close-record'
import type { AutoCloseRunResult } from '../auto-close-run'

afterEach(() => vi.restoreAllMocks())
const run = (over: Partial<AutoCloseRunResult> = {}): AutoCloseRunResult => ({ closed: 2, heldAtCommit: { guards_posted: 1 }, heldAtScan: { grace: 2, guards_posted: 1 }, reconciled: 0, errors: 0, degraded: false, ...over })
const insertSb = (result: { error?: unknown } | 'throw') => {
  const insert = vi.fn(async () => { if (result === 'throw') throw new Error('boom secret'); return { error: result.error ?? null } })
  return { sb: { from: vi.fn(() => ({ insert })) } as unknown as SupabaseClient, insert }
}
const readSb = (res: { data?: unknown; error?: unknown }) => ({
  from: () => ({ select: () => ({ order: () => ({ order: () => ({ limit: async () => ({ data: res.data ?? null, error: res.error ?? null }) }) }) }) }),
}) as unknown as SupabaseClient

describe('buildRunRecord', () => {
  it('merges scan and commit holds per reason and counts them', () => {
    expect(buildRunRecord('2026-11-14', run())).toEqual({
      run_date: '2026-11-14', closed_count: 2, held_count: 4, held_by_reason: { grace: 2, guards_posted: 2 }, failures: 0, skipped: null, degraded: false,
    })
  })
  it('a switched-off run records skipped = disabled; the kill-switch state is not lost', () => {
    expect(buildRunRecord('2026-11-14', run({ skipped: 'disabled', closed: 0 }))).toMatchObject({ skipped: 'disabled', closed_count: 0 })
  })
})

describe('recordAutoCloseRun never fails the run', () => {
  it('inserts one row', async () => {
    const { sb, insert } = insertSb({})
    await recordAutoCloseRun(sb, '2026-11-14', run())
    expect(insert).toHaveBeenCalledTimes(1)
  })
  it('a failed insert is logged with a constant message and swallowed', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = insertSb({ error: { code: 'XX000', message: 'secret detail' } })
    await expect(recordAutoCloseRun(sb, '2026-11-14', run())).resolves.toBeUndefined()
    expect(err.mock.calls[0][0]).toBe('[auto-close] run record failed')
  })
  it('a thrown insert is swallowed too', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = insertSb('throw')
    await expect(recordAutoCloseRun(sb, '2026-11-14', run())).resolves.toBeUndefined()
  })
  it('a missing table is a quiet warning; a not_installed run is not recorded at all', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await recordAutoCloseRun(insertSb({ error: { code: '42P01' } }).sb, '2026-11-14', run())
    expect(warn).toHaveBeenCalledTimes(1)
    const { sb, insert } = insertSb({})
    await recordAutoCloseRun(sb, '2026-11-14', run({ skipped: 'not_installed' }))
    expect(insert).not.toHaveBeenCalled()
  })
})

describe('the admin line', () => {
  const row = { run_date: '2026-11-14', closed_count: 3, held_count: 5, skipped: null, degraded: false }
  it('"Last night: N closed, M held" for a run that judged today or yesterday', async () => {
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [row] })), '2026-11-14')).toBe('Last night: 3 closed, 5 held')
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [row] })), '2026-11-15')).toBe('Last night: 3 closed, 5 held')
  })
  it('an older run names its date; switched off and errors are said', async () => {
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [row] })), '2026-11-20')).toBe('Last run (Nov 14, 2026): 3 closed, 5 held')
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [{ ...row, skipped: 'disabled' }] })), '2026-11-14')).toContain('switched off')
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [{ ...row, degraded: true }] })), '2026-11-14')).toContain('finished with errors')
  })
  it('no row, a missing table: "No run recorded yet"; a read error says so', async () => {
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ data: [] })), '2026-11-14')).toBe('No run recorded yet')
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ error: { code: '42P01' } })), '2026-11-14')).toBe('No run recorded yet')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(lastRunText(await loadLastAutoCloseRun(readSb({ error: { code: 'XX000' } })), '2026-11-14')).toMatch(/Couldn't read/)
  })
})
