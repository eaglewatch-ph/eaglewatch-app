import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  OPEN_RUNS_READ_FAILED, formatIdleDuration, readOpenImportRuns, staleOpenRuns, type OpenImportRun,
} from './open-import-runs'

const NOW = Date.parse('2026-11-05T12:00:00Z')
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()
const run = (idleMin: number): OpenImportRun => ({
  run_id: 'r1', started_at: minutesAgo(idleMin + 30), last_activity_at: minutesAgo(idleMin), idle_since: minutesAgo(idleMin),
})

describe('staleOpenRuns', () => {
  it('5 h 59 min idle is not stale, 6 h 01 min is', () => {
    expect(staleOpenRuns([run(5 * 60 + 59)], NOW)).toHaveLength(0)
    expect(staleOpenRuns([run(6 * 60 + 1)], NOW)).toHaveLength(1)
  })
  it('exactly 6 h is not yet stale (strictly more than 6 h)', () => {
    expect(staleOpenRuns([run(360)], NOW)).toHaveLength(0)
  })
  it('lists the longest-idle run first and ignores an unreadable timestamp', () => {
    const bad = { ...run(0), idle_since: 'not a date' }
    expect(staleOpenRuns([run(400), run(900), bad], NOW).map((r) => r.idle_since)).toEqual([minutesAgo(900), minutesAgo(400)])
  })
})

describe('formatIdleDuration', () => {
  it('reads in plain hours and minutes', () => {
    expect(formatIdleDuration(7 * 3600_000)).toBe('7 h')
    expect(formatIdleDuration(6 * 3600_000 + 5 * 60_000)).toBe('6 h 5 min')
    expect(formatIdleDuration(26 * 3600_000)).toBe('1 day 2 h')
  })
})

describe('readOpenImportRuns', () => {
  afterEach(() => vi.restoreAllMocks())
  const client = (res: { data?: unknown; error?: unknown }) => ({ rpc: vi.fn().mockResolvedValue({ data: res.data ?? null, error: res.error ?? null }) })

  it('maps the RPC rows, falling back to started_at when idle_since is absent', async () => {
    const rows = await readOpenImportRuns(client({ data: [{ id: 'a', started_at: minutesAgo(500), last_activity_at: null }] }))
    expect(rows).toEqual([{ run_id: 'a', started_at: minutesAgo(500), last_activity_at: null, idle_since: minutesAgo(500) }])
  })
  it.each(['PGRST202', '42883'])('a missing function (%s) reads as nothing and logs nothing', async (code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await readOpenImportRuns(client({ error: { code } }))).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
  it('any other RPC error reads as nothing with one constant console warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await readOpenImportRuns(client({ error: { code: '57014', message: 'timeout with personal text' } }))).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe(OPEN_RUNS_READ_FAILED)
  })
  it('a thrown rejection also reads as nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await readOpenImportRuns({ rpc: () => Promise.reject(new Error('boom')) })).toEqual([])
    expect(warn).toHaveBeenCalledWith(OPEN_RUNS_READ_FAILED, expect.anything())
  })
})
